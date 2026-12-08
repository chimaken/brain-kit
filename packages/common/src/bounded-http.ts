/**
 * Bounded HTTP I/O for the first-party packages that fetch (#4768, #5252).
 *
 * `readBoundedBody` counts bytes as the stream delivers them, refuses the
 * chunk that takes the total past the limit without waiting for the rest,
 * and cancels the stream on every exit, so a refused body stops arriving
 * rather than being drained. An abort signal stops the read the same way.
 * Decoding is the caller's policy: scrape's text helpers and robots.txt
 * decode leniently, as `Response.text()` does.
 *
 * `fetchBounded` sends one request and reads its whole body under one
 * deadline, which covers the headers and every byte of the body, and one
 * byte cap. It is for a caller that wants the answer in memory; scrape's
 * `ScrapeClient` keeps its own retries, redirects and address policy and
 * uses the reader directly.
 *
 * Packages that cannot depend on this one carry their own copy of the read
 * loop: geo (no workspace dependencies), compute-boat (the compute-provider
 * worked example depends on nothing but zod) and module-travel's route
 * download, which reads the body after its own redirect check.
 */

/** A body that was refused because it grew past its byte limit. */
export class BodyTooLargeError extends Error {
  constructor(
    readonly what: string,
    readonly maxBytes: number,
  ) {
    super(`${what} exceeds ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/** An exchange that did not finish, headers and body, within its deadline. */
export class DeadlineExceededError extends Error {
  constructor(
    readonly what: string,
    readonly timeoutMs: number,
  ) {
    super(`${what} not complete within ${timeoutMs} ms`);
    this.name = "DeadlineExceededError";
  }
}

/**
 * Refuses a byte bound that is not a whole number of bytes, zero or more
 * (#4963). `bytes > maxBytes` is never true for `NaN` or `Infinity`, which
 * would read the whole body, so each entry point checks its option once,
 * before any request, and names it.
 */
export function checkMaxBytes(maxBytes: number, option: string): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError(`${option} must be a whole number of bytes, 0 or more; got ${maxBytes}`);
}

/** Read at most `maxBytes` of `response`'s body, refusing a longer one. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  options: { signal?: AbortSignal; what?: string } = {},
): Promise<Uint8Array> {
  const { signal, what = "response body" } = options;
  signal?.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const stop = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new BodyTooLargeError(what, maxBytes);
      chunks.push(chunk.value);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await reader.cancel().catch(() => {});
  }
  const buffer = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

/** A bounded body decoded as UTF-8 the way `Response.text()` decodes it. */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  options: { signal?: AbortSignal; what?: string } = {},
): Promise<string> {
  return new TextDecoder().decode(await readBoundedBody(response, maxBytes, options));
}

export interface BoundedFetchOptions {
  /** Milliseconds for the whole exchange: the request, its headers and its body. */
  timeoutMs: number;
  /** The most body bytes read, on any status; a longer body is refused as it arrives. */
  maxBytes: number;
  /** The transport, such as a provider relay. Defaults to the global `fetch`. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Names the exchange in errors. Default `"response"`. */
  what?: string;
}

/** A response read whole within its bounds. */
export interface BoundedResponse {
  status: number;
  statusText: string;
  ok: boolean;
  headers: Headers;
  url: string;
  body: Uint8Array;
}

/**
 * Send one request and read its body, all within `timeoutMs` and
 * `maxBytes`. A late or oversized answer is cancelled, which closes its
 * connection, and rejects with `DeadlineExceededError` or
 * `BodyTooLargeError`. `init.signal` still cancels the exchange with its own
 * reason. Redirects follow `init.redirect`.
 */
export async function fetchBounded(
  url: string | URL,
  init: RequestInit,
  options: BoundedFetchOptions,
): Promise<BoundedResponse> {
  const { timeoutMs, maxBytes, what = "response" } = options;
  checkMaxBytes(maxBytes, "maxBytes");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive number of milliseconds; got ${timeoutMs}`);
  }
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DeadlineExceededError(what, timeoutMs)),
    timeoutMs,
  );
  const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  try {
    const response = await (options.fetch ?? fetch)(url, { ...init, signal });
    const body = await readBoundedBody(response, maxBytes, { signal, what: `${what} body` });
    const { status, statusText, ok, headers } = response;
    return { status, statusText, ok, headers, url: response.url || String(url), body };
  } catch (error) {
    if (deadline.signal.aborted && !init.signal?.aborted) throw deadline.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
