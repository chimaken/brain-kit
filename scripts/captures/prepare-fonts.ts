import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { sha256 } from "./hash.ts";
import { readFontLock, verifyFontCache } from "./fonts.ts";

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 15_000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export interface PrepareFontCacheOptions {
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

function parseRetryAfterMs(header: string | null, maxDelayMs: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(maxDelayMs, Math.max(0, Math.ceil(seconds * 1000)));
}

function isTransientNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  const name = typeof record.name === "string" ? record.name : "";
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : "";
  if (code === "UnexpectedRedirect" || /redirect/i.test(message)) return false;
  if (/non-loopback|offline|invalid url/i.test(message)) return false;
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (TRANSIENT_ERROR_CODES.has(code)) return true;
  if (
    error instanceof TypeError &&
    /(?:fetch|network|socket|connection|unable to connect|timed out)/i.test(message)
  )
    return true;
  return (
    record.cause !== undefined && record.cause !== error && isTransientNetworkError(record.cause)
  );
}

async function downloadFontInput(
  entry: { url: string; file: string },
  options: Required<PrepareFontCacheOptions>,
): Promise<Uint8Array> {
  const { fetch: fetchImpl, sleep: sleepImpl, maxAttempts, baseDelayMs, maxDelayMs } = options;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(entry.url, {
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (attempt < maxAttempts && isTransientNetworkError(error)) {
        await sleepImpl(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)));
        continue;
      }
      throw error;
    }
    if (!response.ok) {
      if (attempt < maxAttempts && RETRYABLE_STATUSES.has(response.status)) {
        const delayMs =
          parseRetryAfterMs(response.headers.get("retry-after"), maxDelayMs) ??
          Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        await response.body?.cancel().catch(() => {});
        await sleepImpl(delayMs);
        continue;
      }
      throw new Error(`Could not prepare ${entry.file}: HTTP ${response.status}`);
    }
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (attempt < maxAttempts && isTransientNetworkError(error)) {
        await sleepImpl(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Could not prepare ${entry.file}: exhausted retries`);
}

/** Preparation may download public pinned inputs; generation calls only verifyFontCache. */
export async function prepareFontCache(
  root: string,
  cache: string,
  options: PrepareFontCacheOptions = {},
): Promise<void> {
  const { lock } = await readFontLock(root);
  const resolvedOptions: Required<PrepareFontCacheOptions> = {
    fetch: options.fetch ?? fetch,
    sleep: options.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))),
    maxAttempts: Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
    baseDelayMs: Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS),
    maxDelayMs: Math.max(0, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS),
  };
  for (const entry of [...lock.assets, ...lock.licenses]) {
    const target = resolve(cache, entry.file);
    let existing: Uint8Array | undefined;
    try {
      existing = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (existing) {
      if (existing.length !== entry.bytes || sha256(existing) !== entry.sha256)
        throw new Error(`Pinned font input checksum mismatch: ${entry.file}`);
      continue;
    }
    const bytes = await downloadFontInput(entry, resolvedOptions);
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256)
      throw new Error(`Downloaded font input checksum mismatch: ${entry.file}`);
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.partial`;
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  await verifyFontCache(root, cache);
}
