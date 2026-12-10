/**
 * One OAuth refresh against Google's token endpoint (#4206; plan §8,
 * "Identity, tokens and revocation"): a form POST with the stored refresh
 * token and client, answered with a short-lived access token. Google
 * returns no new refresh token on a refresh (#5122 SQ9); when it ever does,
 * the caller writes it back.
 *
 * `invalid_grant` is a refused refresh: access was revoked, or the grant
 * otherwise ended, and only a new connect brings it back. Any other OAuth
 * error keeps its own reason and is not revocation. A network failure, a
 * timeout, a 429 or a 5xx is `refresh_unavailable`: nothing about the grant
 * is known, and the next call tries again. Never throws, and no answer
 * carries a secret.
 */
import type { GoogleTokenRecord } from "./envelope.js";

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
/** The bound on one refresh, including reading its answer. */
export const GOOGLE_REFRESH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type GoogleTokenFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The OAuth errors of RFC 6749 §5.2 other than `invalid_grant`, each its own reason. */
export const GOOGLE_OAUTH_ERRORS = [
  "invalid_request",
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
] as const;
export type GoogleRefreshFailure =
  | "revoked"
  | `oauth_${(typeof GOOGLE_OAUTH_ERRORS)[number]}`
  | "oauth_error"
  | "refresh_unavailable"
  | "refresh_malformed";
export const GOOGLE_REFRESH_FAILURES: readonly GoogleRefreshFailure[] = Object.freeze([
  "revoked",
  ...GOOGLE_OAUTH_ERRORS.map((error) => `oauth_${error}` as const),
  "oauth_error",
  "refresh_unavailable",
  "refresh_malformed",
]);

export type GoogleRefreshed =
  | { ok: true; accessToken: string; expiresInMs: number; refreshToken: string | null }
  | { ok: false; reason: GoogleRefreshFailure };

export interface GoogleRefreshOptions {
  /** The token endpoint's transport. Default the global fetch; a test injects a fake. */
  fetch?: GoogleTokenFetch;
  timeoutMs?: number;
  /** Ends the request early (disconnect forgets a refresh in flight, #5571): it answers `refresh_unavailable`. */
  signal?: AbortSignal;
}

/** A bearer token as it may go into an Authorization header: visible ASCII, no space. */
const BEARER = /^[\x21-\x7e]+$/;

async function bodyJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) return undefined;
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) return undefined;
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    ) as unknown;
  } catch {
    return undefined;
  }
}

const field = (body: unknown, name: string): unknown =>
  body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)[name]
    : undefined;

/** Refreshes once. The record's refresh token is only sent, never changed. */
export async function refreshGoogleAccessToken(
  record: Pick<GoogleTokenRecord, "clientId" | "clientSecret" | "refreshToken">,
  options: GoogleRefreshOptions = {},
): Promise<GoogleRefreshed> {
  const timeout = options.timeoutMs ?? GOOGLE_REFRESH_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647)
    return { ok: false, reason: "refresh_unavailable" };
  const form = new URLSearchParams({ grant_type: "refresh_token", client_id: record.clientId });
  if (record.clientSecret !== undefined) form.set("client_secret", record.clientSecret);
  form.set("refresh_token", record.refreshToken);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const stop = () => controller.abort();
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener("abort", stop, { once: true });
  let response: Response | undefined;
  try {
    if (controller.signal.aborted) return { ok: false, reason: "refresh_unavailable" };
    response = await (options.fetch ?? globalThis.fetch)(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    const { status } = response;
    if (status === 429 || status >= 500) return { ok: false, reason: "refresh_unavailable" };
    const body = await bodyJson(response);
    if (controller.signal.aborted) return { ok: false, reason: "refresh_unavailable" };
    if (status >= 200 && status < 300) {
      const accessToken = field(body, "access_token"),
        expiresIn = field(body, "expires_in");
      const tokenType = field(body, "token_type"),
        refreshToken = field(body, "refresh_token");
      if (
        typeof accessToken !== "string" ||
        !BEARER.test(accessToken) ||
        typeof expiresIn !== "number" ||
        !Number.isSafeInteger(expiresIn) ||
        expiresIn <= 0 ||
        (tokenType !== undefined &&
          (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")) ||
        (refreshToken !== undefined &&
          (typeof refreshToken !== "string" || refreshToken.length === 0))
      ) {
        return { ok: false, reason: "refresh_malformed" };
      }
      return {
        ok: true,
        accessToken,
        expiresInMs: expiresIn * 1000,
        refreshToken: refreshToken ?? null,
      };
    }
    const error = field(body, "error");
    if (error === "invalid_grant") return { ok: false, reason: "revoked" };
    return {
      ok: false,
      reason: (GOOGLE_OAUTH_ERRORS as readonly unknown[]).includes(error)
        ? `oauth_${error as (typeof GOOGLE_OAUTH_ERRORS)[number]}`
        : "oauth_error",
    };
  } catch {
    return { ok: false, reason: "refresh_unavailable" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    controller.abort();
    void response?.body?.cancel().catch(() => {});
  }
}
