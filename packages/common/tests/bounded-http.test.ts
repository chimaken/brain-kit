/**
 * `fetchBounded` (#5252): one deadline over headers and body, one byte cap,
 * against a real loopback server. The server records whether the client
 * cancelled its body, which is what closes the connection.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { BodyTooLargeError, DeadlineExceededError, fetchBounded } from "../src/bounded-http.js";

const TIMEOUT_MS = 200;
/** A held body ends by itself after this long, so an unbounded reader resolves instead of hanging. */
const RELEASE_MS = 3_000;

type Served = { cancelled: boolean; finished: boolean; settled: Promise<void> };
let served: Served[] = [];
let server: ReturnType<typeof Bun.serve>;
let origin = "";

/** `first` at once, then `rest` only after RELEASE_MS unless cancelled first. */
function held(first: Uint8Array, rest: Uint8Array): ReadableStream<Uint8Array> {
  let settle!: () => void;
  const record: Served = {
    cancelled: false,
    finished: false,
    settled: new Promise<void>((resolve) => {
      settle = resolve;
    }),
  };
  served.push(record);
  let release!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sentFirst = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(first);
        return;
      }
      await Promise.race([cancelled, Bun.sleep(RELEASE_MS)]);
      if (record.cancelled) return;
      controller.enqueue(rest);
      record.finished = true;
      controller.close();
      settle();
    },
    cancel() {
      record.cancelled = true;
      release();
      settle();
    },
  });
}

beforeEach(() => {
  served = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/ok") return new Response('{"ok":true}', { headers: { "x-test": "1" } });
      if (path === "/stall")
        return new Response(
          held(new TextEncoder().encode('{"a":'), new TextEncoder().encode("1}")),
        );
      if (path === "/stall-404")
        return new Response(held(new TextEncoder().encode("{"), new TextEncoder().encode("}")), {
          status: 404,
        });
      if (path === "/large") return new Response(held(new Uint8Array(2048), new Uint8Array(1024)));
      if (path === "/no-headers") {
        await Bun.sleep(RELEASE_MS);
        return new Response("late");
      }
      return new Response("missing", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});
afterEach(() => {
  server.stop(true);
});

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: Error) => `${error.name}: ${error.message}`,
  );

describe("fetchBounded (#5252)", () => {
  test("reads a whole answer within its bounds", async () => {
    const response = await fetchBounded(`${origin}/ok`, {}, { timeoutMs: 5_000, maxBytes: 1024 });
    expect([
      response.status,
      response.ok,
      response.headers.get("x-test"),
      new TextDecoder().decode(response.body),
    ]).toEqual([200, true, "1", '{"ok":true}']);
  });

  test("a body that stalls after its first chunk is cancelled at the deadline", async () => {
    const started = performance.now();
    expect(
      await outcome(fetchBounded(`${origin}/stall`, {}, { timeoutMs: TIMEOUT_MS, maxBytes: 1024 })),
      "STALLED_BODY_TIMES_OUT",
    ).toBe(`DeadlineExceededError: response not complete within ${TIMEOUT_MS} ms`);
    expect(performance.now() - started, "STALLED_BODY_STOPS_BEFORE_RELEASE").toBeLessThan(
      RELEASE_MS,
    );
    await served[0]!.settled;
    expect(
      { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
      "STALLED_BODY_CANCELLED",
    ).toEqual({ cancelled: true, finished: false });
  });

  test("a non-2xx body is read within the same deadline", async () => {
    expect(
      await outcome(
        fetchBounded(
          `${origin}/stall-404`,
          {},
          { timeoutMs: TIMEOUT_MS, maxBytes: 1024, what: "Probe" },
        ),
      ),
      "STALLED_ERROR_BODY_TIMES_OUT",
    ).toBe(`DeadlineExceededError: Probe not complete within ${TIMEOUT_MS} ms`);
    await served[0]!.settled;
    expect(served[0]!.cancelled, "STALLED_ERROR_BODY_CANCELLED").toBe(true);
  });

  test("headers that never arrive hit the same deadline", async () => {
    expect(
      await outcome(
        fetchBounded(`${origin}/no-headers`, {}, { timeoutMs: TIMEOUT_MS, maxBytes: 1024 }),
      ),
    ).toBe(`DeadlineExceededError: response not complete within ${TIMEOUT_MS} ms`);
  });

  test("a body past maxBytes is refused as it arrives and cancelled", async () => {
    const error = await fetchBounded(
      `${origin}/large`,
      {},
      { timeoutMs: 5_000, maxBytes: 1500 },
    ).catch((e: unknown) => e);
    expect(error, "OVERSIZED_BODY_REFUSED").toBeInstanceOf(BodyTooLargeError);
    expect((error as Error).message).toBe("response body exceeds 1500 bytes");
    await served[0]!.settled;
    expect(
      { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
      "OVERSIZED_BODY_CANCELLED",
    ).toEqual({ cancelled: true, finished: false });
  });

  test("the caller's own signal cancels with its own reason, not as a deadline", async () => {
    const caller = new AbortController();
    setTimeout(() => caller.abort(new Error("caller stopped")), 50);
    const error = await fetchBounded(
      `${origin}/stall`,
      { signal: caller.signal },
      { timeoutMs: 5_000, maxBytes: 1024 },
    ).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DeadlineExceededError);
    expect((error as Error).message).toBe("caller stopped");
  });

  test("a transport whose body ignores the signal is still cancelled at the deadline", async () => {
    let cancelled = false;
    const transport = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([123]));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    expect(
      await outcome(
        fetchBounded(
          "https://example.test/",
          {},
          { timeoutMs: TIMEOUT_MS, maxBytes: 1024, fetch: transport },
        ),
      ),
    ).toBe(`DeadlineExceededError: response not complete within ${TIMEOUT_MS} ms`);
    expect(cancelled, "DETACHED_BODY_CANCELLED").toBe(true);
  });

  test.each([NaN, Infinity, -1, 1.5])(
    "maxBytes %p is refused before any request",
    async (bound) => {
      let sent = false;
      const transport = async () => {
        sent = true;
        return new Response("");
      };
      expect(
        await outcome(
          fetchBounded(`${origin}/ok`, {}, { timeoutMs: 1_000, maxBytes: bound, fetch: transport }),
        ),
      ).toBe(`RangeError: maxBytes must be a whole number of bytes, 0 or more; got ${bound}`);
      expect(sent).toBe(false);
    },
  );

  test.each([0, -1, NaN, Infinity])(
    "timeoutMs %p is refused before any request",
    async (timeoutMs) => {
      expect(await outcome(fetchBounded(`${origin}/ok`, {}, { timeoutMs, maxBytes: 1 }))).toBe(
        `RangeError: timeoutMs must be a positive number of milliseconds; got ${timeoutMs}`,
      );
    },
  );
});
