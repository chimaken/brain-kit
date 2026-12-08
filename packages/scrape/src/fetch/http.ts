/**
 * The polite HTTP client every adapter fetches through.
 *
 * This is `module-jobs/src/http.ts` grown up. The retry/backoff/`Retry-After`
 * logic came over as-is because it was already right; what changed is what
 * surrounds it:
 *
 * - the per-host clock is an injected `RateLimiter` instead of a module-level
 *   Map shared by every caller in the process,
 * - robots.txt is fetched, cached and enforced before the request goes out,
 *   with `Crawl-delay` raising the host's rate-limit floor,
 * - the default User-Agent identifies this package instead of impersonating
 *   Chrome.
 *
 * A `ScrapeClient` is an object you construct and own. Two clients against two
 * sites do not throttle each other, and a test constructs one with a fake
 * clock and a fake robots fetcher and touches no network at all.
 */
import { DEFAULT_USER_AGENT } from "../config/env.js";
import {
  BodyTooLargeError,
  checkMaxBytes,
  readBoundedText,
} from "@schlessera/brain-common/internal/bounded-http";
import { RateLimiter, hostOf } from "../politeness/rate-limit.js";
import { RobotsCache } from "../politeness/robots.js";
import { checkPublicUrl, fetchPinned } from "../politeness/address.js";
import type { AddressLookup, AddressPolicy, ResolvedAddress } from "../politeness/address.js";
import { clearToFetch } from "../politeness/policy.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;
/** Cap on how long a `Retry-After` may park a request. */
const MAX_RETRY_AFTER_MS = 60_000;
/** The fetch standard's redirect limit. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface ScrapeClientOptions {
  /** Sent on every request, and matched against robots.txt groups. */
  userAgent?: string;
  /** Minimum ms between requests to the same host. */
  defaultDelayMs?: number;
  /** Enforce robots.txt. Default true; see the robots module header. */
  respectRobots?: boolean;
  rateLimiter?: RateLimiter;
  /**
   * Shares a robots cache. A supplied cache keeps its own User-Agent and
   * address policy; with `addressPolicy: "public-only"` it must have been
   * built with the same policy, or the constructor throws.
   */
  robots?: RobotsCache;
  /**
   * Which addresses requests may reach. Default `"any"`. `"public-only"`
   * is for a caller fetching a URL a user supplied: it refuses non-public
   * addresses on the initial request, every redirect hop and the robots.txt
   * fetch, whatever `respectRobots` is, and connects to the address it
   * checked (see the README for the proxy path).
   */
  addressPolicy?: AddressPolicy;
  /** Resolver for `"public-only"` checks. Defaults to the system resolver. */
  lookup?: AddressLookup;
}

export interface FetchOptions {
  /** Proxy URL; forces the curl path (see `fetchThroughProxy`). */
  proxy?: string;
  /**
   * Milliseconds one attempt may take; default 30 seconds. For `getJson`,
   * `getPage` and `getText` the final attempt's deadline also covers reading
   * its body, the body of a non-2xx response included: a body still arriving
   * then is cancelled and the call rejects, with no retry. `get` returns its
   * `Response` before the body is read, and that body has no deadline.
   */
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  headers?: Record<string, string>;
  /** Minimum ms since the last request to this host, for this call. */
  delayMs?: number;
  /** Override the client's User-Agent for this site. */
  userAgent?: string;
  /**
   * Proceed even when robots.txt disallows the URL. The per-site escape hatch
   * — for a host you operate, or one you have written permission for. It is a
   * per-call decision on purpose: there is no way to set it once and forget
   * which sites it applies to.
   */
  allowDisallowed?: boolean;
  /**
   * The most bytes `getJson`, `getPage` and `getText` read of a response body
   * for this call, the body of a non-2xx response included. A longer body is
   * refused as it streams in, and the request fails. Unset reads the whole
   * body. `get` returns its `Response` unread and unbounded either way. A
   * whole number of bytes, `0` or more: anything else (`NaN`, `Infinity`, a
   * negative or fractional value) is refused with a `RangeError` before any
   * request is made.
   */
  maxBytes?: number;
}

/**
 * Hands the final attempt's deadline from `get` to the helper that reads its
 * body, so `timeoutMs` bounds the body as well as the headers (#1817). `get`
 * fills it only when a helper passed one: its own `Response` stays unread and
 * unbounded. A subclass that overrides `get` and forwards its options keeps it.
 */
const BODY_DEADLINE = Symbol("bodyDeadline");
interface BodyDeadline {
  signal?: AbortSignal;
  timeoutMs?: number;
  clear?: () => void;
}
type HelperOptions = FetchOptions & { [BODY_DEADLINE]?: BodyDeadline };

/** A text body, and the URL the response was actually served from. */
export interface FetchedPage {
  body: string;
  /**
   * Where the body came from, after redirects have been followed.
   *
   * A caller that only reads the body cannot tell a healthy 200 from a domain
   * that now redirects somewhere else entirely and answers 200 there — which
   * is a real failure mode, not a hypothetical: module-jobs had a board whose
   * domain started 301ing to a different job site, and it went on reporting
   * successful, empty scrapes. This is the one thing that distinguishes them.
   *
   * `ScrapeClient` follows redirects itself, so this is the last hop's URL
   * on both the native and the proxy path. Falls back to the requested URL
   * only for a `get` that reports none, such as a test double.
   */
  url: string;
}

/** Parse a `Retry-After` (seconds or HTTP-date) to ms, capped. Null if unusable. */
export function parseRetryAfterMs(header: string | null | undefined): number | null {
  if (!header) return null;
  let ms: number;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    ms = seconds * 1000;
  } else {
    const date = Date.parse(header);
    if (Number.isNaN(date)) return null;
    ms = date - Date.now();
  }
  if (ms <= 0) return null;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** Exponential backoff with jitter, so a fleet of retries does not sync up. */
function backoffMs(base: number, attempt: number): number {
  return base * 2 ** attempt + Math.random() * 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Maximum headroom above `maxBytes` for curl's `\n%{http_code}\n%{redirect_url}` trailer. */
const CURL_TRAILER_ALLOWANCE_BYTES = 8 * 1024;
/** curl exit code for CURLE_FILESIZE_EXCEEDED (`--max-filesize`). */
const CURL_EXIT_FILESIZE_EXCEEDED = 63;

function assertHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}": ${url}`);
  }
  return parsed;
}

/**
 * Fetch through a proxy by shelling out to curl.
 *
 * Bun's `fetch` ignores `HTTP_PROXY`, and there is no per-request proxy
 * option, so a proxied request has to leave the runtime. Response headers are
 * not captured on this path — `-w` gives us the status and the redirect
 * target and nothing else — so a proxied 429 backs off on the exponential
 * schedule rather than on `Retry-After`.
 *
 * curl does not follow redirects here (no `-L`): `ScrapeClient.get` follows
 * them itself, so each hop is checked against robots.txt and paced. For the
 * same reason `--globoff` is set: without it curl expands `[1-3]` or `{a,b}`
 * in a URL into several requests, none of which robots.txt or the limiter
 * saw.
 */
async function fetchThroughProxy(
  url: string,
  proxy: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes?: number,
): Promise<{ status: number; body: Uint8Array; location: string }> {
  assertHttpUrl(url);
  if (maxBytes !== undefined) checkMaxBytes(maxBytes, "FetchOptions.maxBytes");
  const args = [
    "curl",
    "-s",
    "--globoff",
    "-w",
    "\n%{http_code}\n%{redirect_url}",
    "-x",
    proxy,
    "--max-time",
    String(Math.ceil(timeoutMs / 1000)),
    "-A",
    headers["User-Agent"] ?? DEFAULT_USER_AGENT,
  ];
  if (maxBytes !== undefined) {
    args.push("--max-filesize", String(maxBytes));
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "user-agent") continue; // already set via -A
    args.push("-H", `${key}: ${value}`);
  }
  args.push("--", url);

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const streamLimit = maxBytes === undefined ? undefined : maxBytes + CURL_TRAILER_ALLOWANCE_BYTES;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const reader = proc.stdout.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (streamLimit !== undefined && totalBytes > streamLimit) {
        proc.kill?.();
        await reader.cancel().catch(() => {});
        await proc.exited.catch(() => {});
        throw new BodyTooLargeError("response body", maxBytes!);
      }
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    if (exitCode === CURL_EXIT_FILESIZE_EXCEEDED && maxBytes !== undefined) {
      throw new BodyTooLargeError("response body", maxBytes);
    }
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`curl failed (exit ${exitCode}): ${stderr.trim()}`);
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const lastNl = output.lastIndexOf(0x0a);
  const prevNl = lastNl > 0 ? output.lastIndexOf(0x0a, lastNl - 1) : -1;
  if (lastNl < 0 || prevNl < 0) {
    throw new Error(`curl proxy transport error for ${url}: malformed status trailer`);
  }
  const decoder = new TextDecoder();
  const location = decoder.decode(output.subarray(lastNl + 1)).trim();
  const status = Number.parseInt(
    decoder.decode(output.subarray(prevNl + 1, lastNl)).trim() || "0",
    10,
  );
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error(
      `curl proxy transport error for ${url} (HTTP status ${Number.isNaN(status) ? 0 : status})`,
    );
  }
  return { status, body: output.subarray(0, prevNl), location };
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Report `url` as the response's URL, which a constructed `Response` lacks. */
function servedFrom(response: Response, url: string): Response {
  if (response.url !== url)
    Object.defineProperty(response, "url", { value: url, configurable: true });
  return response;
}

/**
 * The headers that may travel to an origin the caller did not ask for: the
 * client's own identity and content negotiation, which are all any caller in
 * this repo sets. Anything else may be a credential for the requested site
 * (`Authorization`, `Cookie`, `Proxy-Authorization`, an `X-Api-Key`), and
 * there is no telling which, so it stays behind. An https-to-http downgrade
 * is always a change of origin, so it is covered too.
 */
const CROSS_ORIGIN_HEADERS = new Set(["user-agent", "accept"]);

function forAnotherOrigin(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => CROSS_ORIGIN_HEADERS.has(key.toLowerCase())),
  );
}

/**
 * Read a helper's body as text, within `maxBytes` when set and within the
 * request's deadline when `get` handed one over. A body still arriving at the
 * deadline is cancelled, which closes its connection.
 */
async function readBody(
  response: Response,
  maxBytes: number | undefined,
  deadline: BodyDeadline,
): Promise<string> {
  const { signal, timeoutMs } = deadline;
  try {
    return await readBoundedText(response, maxBytes ?? Number.POSITIVE_INFINITY, { signal });
  } catch (error) {
    if (signal?.aborted && !(error instanceof BodyTooLargeError)) {
      throw new Error(`response body not read within ${timeoutMs} ms`);
    }
    throw error;
  }
}

/**
 * The error for a non-2xx response, carrying its body as the diagnostic. A
 * body past `maxBytes`, or one still arriving at the request's deadline, is
 * not read further and the error says so in its place.
 */
async function httpFailure(
  response: Response,
  url: string,
  maxBytes: number | undefined,
  deadline: BodyDeadline,
): Promise<Error> {
  let detail: string;
  try {
    detail = await readBody(response, maxBytes, deadline);
  } catch (error) {
    if (!(error instanceof BodyTooLargeError) && !deadline.signal?.aborted) throw error;
    detail = `(${(error as Error).message})`;
  }
  return new Error(`HTTP ${response.status} from ${url}: ${detail}`);
}

export class ScrapeClient {
  readonly userAgent: string;
  private readonly respectRobots: boolean;
  /** Share these owned objects with a browser to coordinate one run's requests. */
  readonly rateLimiter: RateLimiter;
  readonly robots: RobotsCache;
  readonly addressPolicy: AddressPolicy;
  private readonly lookup: AddressLookup | undefined;

  constructor(options: ScrapeClientOptions = {}) {
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.respectRobots = options.respectRobots ?? true;
    this.rateLimiter =
      options.rateLimiter ?? new RateLimiter({ defaultDelayMs: options.defaultDelayMs });
    this.addressPolicy = options.addressPolicy ?? "any";
    this.lookup = options.lookup;
    if (
      options.robots &&
      this.addressPolicy === "public-only" &&
      options.robots.addressPolicy !== "public-only"
    ) {
      throw new TypeError(
        `ScrapeClient addressPolicy "public-only" needs a robots cache built with the same policy; the supplied one is "${options.robots.addressPolicy}".`,
      );
    }
    this.robots =
      options.robots ??
      new RobotsCache({
        userAgent: this.userAgent,
        addressPolicy: this.addressPolicy,
        lookup: this.lookup,
      });
  }

  /**
   * Check robots.txt and wait out the host's rate limit.
   *
   * Returns the delay it acquired the limiter with, so a retry of the same
   * URL is paced the same way without fetching robots.txt again; throws
   * `RobotsDisallowedError` when the URL is off limits. `Crawl-delay` is
   * folded in as a floor here rather than at the limiter, because it is a
   * property of the site's rules and not of the caller's configuration.
   */
  private async clearToFetch(url: string, opts: FetchOptions): Promise<number> {
    return clearToFetch(
      url,
      {
        robots: this.robots,
        rateLimiter: this.rateLimiter,
        userAgent: this.userAgent,
        respectRobots: this.respectRobots,
      },
      opts,
    );
  }

  /**
   * GET with retries, following redirects one hop at a time.
   *
   * Retries 429 and 5xx, honouring `Retry-After` when the response carried
   * one; a 4xx other than 429 is returned as-is, because retrying it will not
   * change the answer.
   *
   * Every hop goes through `clearToFetch`, so a redirect target is held to
   * its own origin's robots.txt and paced for its own host. `allowDisallowed`
   * covers the origin that was asked for and nothing else: a per-call yes for
   * one site is not a yes for wherever it redirects (see
   * docs/decisions/scraping-politeness.md).
   */
  async get(url: string, opts: FetchOptions = {}): Promise<Response> {
    let headers: Record<string, string> = {
      "User-Agent": opts.userAgent ?? this.userAgent,
      Accept: "application/json, text/html, application/xml, */*",
      ...opts.headers,
    };
    const startOrigin = originOf(url);
    let current = url;

    for (let hops = 0; ; hops++) {
      const crossOrigin = originOf(current) !== startOrigin;
      if (crossOrigin) headers = forAnotherOrigin(headers);
      const response = await this.fetchHop(
        current,
        crossOrigin ? { ...opts, allowDisallowed: false } : opts,
        headers,
      );
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.get("location")
        : null;
      if (!location) return servedFrom(response, current);

      await response.body?.cancel().catch(() => {});
      if (hops === MAX_REDIRECTS) {
        throw new Error(`${url} redirected more than ${MAX_REDIRECTS} times`);
      }
      const next = new URL(location, current);
      // Native fetch would refuse these too; following one by hand must not
      // turn a redirect into a read of a local file.
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error(`${current} redirected to unsupported URL ${next.href}`);
      }
      // Credentials in a redirect target are the site choosing what this
      // client authenticates as, possibly somewhere else. Never sent.
      if (next.username || next.password) {
        throw new Error(`${current} redirected to a URL with embedded credentials`);
      }
      current = next.href;
    }
  }

  /** One URL, with its robots.txt check, pacing and retries, not following redirects. */
  private async fetchHop(
    url: string,
    opts: FetchOptions,
    headers: Record<string, string>,
  ): Promise<Response> {
    // Before robots.txt or pacing, so a refused address or non-HTTP(S) URL is never contacted.
    const pinned: ResolvedAddress | null =
      this.addressPolicy === "public-only"
        ? await checkPublicUrl(url, this.lookup)
        : (assertHttpUrl(url), null);
    const delayMs = await this.clearToFetch(url, opts);

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retries = opts.retries ?? DEFAULT_RETRIES;
    const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        // A retry is a request to the host like any other: it waits out the
        // same Crawl-delay and per-host spacing as the first attempt did.
        if (attempt > 0) await this.rateLimiter.acquire(hostOf(url), delayMs);
        if (opts.proxy) {
          const result = await fetchThroughProxy(
            url,
            opts.proxy,
            headers,
            timeoutMs,
            opts.maxBytes,
          );
          if (result.status === 429 || result.status >= 500) {
            // Record the status, so a final-attempt failure throws something
            // specific instead of a generic "failed after N retries".
            lastError = new Error(
              `HTTP ${result.status} from ${url} (after ${attempt + 1} attempts)`,
            );
            if (attempt < retries) {
              await sleep(backoffMs(retryDelayMs, attempt));
              continue;
            }
            break;
          }
          return new Response(result.body as Uint8Array<ArrayBuffer>, {
            status: result.status,
            statusText: result.status === 200 ? "OK" : `HTTP ${result.status}`,
            headers: result.location ? { location: result.location } : undefined,
          });
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          response = await fetchPinned(
            url,
            {
              headers,
              signal: controller.signal,
              redirect: "manual",
            },
            pinned,
          );
        } catch (error) {
          clearTimeout(timer);
          throw error;
        }

        if (response.status === 429 || response.status >= 500) {
          clearTimeout(timer);
          const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
          await response.body?.cancel().catch(() => {});
          lastError = new Error(
            `HTTP ${response.status} from ${url} (after ${attempt + 1} attempts)`,
          );
          if (attempt < retries) {
            await sleep(retryAfter ?? backoffMs(retryDelayMs, attempt));
            continue;
          }
          break;
        }

        // A helper reads this body next: its deadline runs on until it has.
        // A redirect hop's deadline is replaced by the next hop's.
        const deadline = (opts as HelperOptions)[BODY_DEADLINE];
        if (deadline) {
          deadline.clear?.();
          Object.assign(deadline, {
            signal: controller.signal,
            timeoutMs,
            clear: () => clearTimeout(timer),
          });
        } else {
          clearTimeout(timer);
        }
        return response;
      } catch (err) {
        if (err instanceof BodyTooLargeError) throw err;
        lastError = err as Error;
        if (attempt < retries) await sleep(backoffMs(retryDelayMs, attempt));
      }
    }

    throw lastError ?? new Error(`Failed to fetch ${url} after ${retries} retries`);
  }

  /**
   * GET and parse JSON, throwing on a non-2xx. `timeoutMs` bounds the final
   * attempt's headers and body together; a body still arriving at the
   * deadline is cancelled and the call rejects without a retry.
   */
  async getJson<T = unknown>(url: string, opts: FetchOptions = {}): Promise<T> {
    return JSON.parse(
      (
        await this.read(url, {
          ...opts,
          headers: { Accept: "application/json", ...opts.headers },
        })
      ).body,
    ) as T;
  }

  /**
   * GET a text body and the URL it came from, throwing on a non-2xx.
   *
   * The primitive `getText` delegates to, so a test double that overrides one
   * of them covers both rather than leaving the other reaching the network.
   * `timeoutMs` bounds the body as `getJson` describes.
   */
  async getPage(url: string, opts: FetchOptions = {}): Promise<FetchedPage> {
    return this.read(url, opts);
  }

  /** `get`, then the body within `maxBytes` and the final attempt's deadline. */
  private async read(url: string, opts: FetchOptions): Promise<FetchedPage> {
    if (opts.maxBytes !== undefined) checkMaxBytes(opts.maxBytes, "FetchOptions.maxBytes");
    const deadline: BodyDeadline = {};
    const withDeadline: HelperOptions = { ...opts, [BODY_DEADLINE]: deadline };
    try {
      const response = await this.get(url, withDeadline);
      if (!response.ok) throw await httpFailure(response, url, opts.maxBytes, deadline);
      const body = await readBody(response, opts.maxBytes, deadline);
      return { body, url: response.url || url };
    } finally {
      deadline.clear?.();
    }
  }

  /** GET and read the body as text, throwing on a non-2xx. */
  async getText(url: string, opts: FetchOptions = {}): Promise<string> {
    return (await this.getPage(url, opts)).body;
  }
}
