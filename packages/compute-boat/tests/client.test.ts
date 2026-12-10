/**
 * The transport reads an error answer only up to a bound: a vendor error is
 * a small JSON envelope, and a runaway body must not be held in memory.
 */

import { describe, expect, test } from "bun:test";

import { call, JSON_BODY_MAX_BYTES } from "../src/client";

const BOUND = 64 * 1024;
import { createRedactor } from "../src/redact";
import { KEY } from "./helpers/context";

function streaming(status: number, total: number) {
  let pulled = 0;
  const chunk = new Uint8Array(16 * 1024).fill(0x61);
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= total) return controller.close();
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
      { status, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  return { fetchFn, pulled: () => pulled };
}

describe("error bodies", () => {
  test("an error answer is read only up to the bound", async () => {
    const { fetchFn, pulled } = streaming(400, 32 * 1024 * 1024);
    const ctx = {
      instanceId: "boat-small",
      options: {},
      secret: KEY,
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      fetch: fetchFn,
      log: { debug() {}, warn() {} },
    };
    const r = await call(
      ctx,
      { method: "GET", path: "/limits", label: "GET /limits", retry: "none" },
      createRedactor(KEY),
      { now: Date.now, sleep: async () => {} },
    );
    expect(r.last.kind === "response" && r.last.status).toBe(400);
    expect(r.last.kind === "response" && r.last.body).toBeUndefined();
    expect(pulled()).toBeLessThanOrEqual(BOUND + 64 * 1024);
  });
});

describe("successful answers are bounded too (#5252)", () => {
  const MIB = 1024 * 1024;
  /** A held body ends by itself after this long, so an unbounded reader resolves instead of hanging. */
  const RELEASE_MS = 3_000;
  const deps = { now: Date.now, sleep: async () => {} };
  const spec = {
    method: "GET",
    path: "/sandboxes/sbx-ithaca",
    label: "GET /sandboxes/{id}",
    retry: "none",
  } as const;

  type Served = { bytes: number; cancelled: boolean; finished: boolean; settled: Promise<void> };
  function body(
    chunks: Uint8Array[],
    holdAfterFirst: boolean,
    served: Served[],
  ): ReadableStream<Uint8Array> {
    let settle!: () => void;
    const record: Served = {
      bytes: 0,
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
    let index = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (holdAfterFirst && index === 1) await Promise.race([cancelled, Bun.sleep(RELEASE_MS)]);
        if (record.cancelled) return;
        const next = chunks[index++];
        if (!next) {
          record.finished = true;
          controller.close();
          settle();
          return;
        }
        record.bytes += next.byteLength;
        controller.enqueue(next);
      },
      cancel() {
        record.cancelled = true;
        release();
        settle();
      },
    });
  }

  function context(fetchFn: typeof fetch, signal = new AbortController().signal) {
    return {
      instanceId: "boat-small",
      options: {},
      secret: KEY,
      signal,
      deadline: Date.now() + 60_000,
      fetch: fetchFn,
      log: { debug() {}, warn() {} },
    };
  }

  test("a 2xx answer past the JSON bound is a failed read on a loopback server, cancelled before its end", async () => {
    const served: Served[] = [];
    const chunk = new TextEncoder().encode("a".repeat(MIB));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          body(
            Array.from({ length: 64 }, () => chunk),
            false,
            served,
          ),
          { headers: { "content-type": "application/json" } },
        ),
    });
    try {
      const loopback = ((url: string, init: RequestInit) =>
        fetch(
          `http://127.0.0.1:${server.port}${new URL(url).pathname}`,
          init,
        )) as unknown as typeof fetch;
      const r = await call(context(loopback), spec, createRedactor(KEY), deps);
      expect(r.last, "OVERSIZED_SUCCESS_IS_A_FAILED_READ").toEqual({
        kind: "transport",
        sent: true,
        reason: `GET /sandboxes/{id}: reading the answer failed: the answer exceeds ${JSON_BODY_MAX_BYTES} bytes`,
      });
      await served[0]!.settled;
      expect(
        { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
        "OVERSIZED_SUCCESS_CANCELLED",
      ).toEqual({ cancelled: true, finished: false });
      expect(served[0]!.bytes, "OVERSIZED_SUCCESS_STOPS_NEAR_THE_BOUND").toBeLessThan(
        JSON_BODY_MAX_BYTES + 8 * MIB,
      );
    } finally {
      server.stop(true);
    }
  });

  test("a 2xx answer that stalls on a loopback server ends with the call's signal", async () => {
    const served: Served[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          body(
            [new TextEncoder().encode('{"id":'), new TextEncoder().encode('"sbx-ithaca"}')],
            true,
            served,
          ),
        ),
    });
    try {
      const loopback = ((url: string, init: RequestInit) =>
        fetch(
          `http://127.0.0.1:${server.port}${new URL(url).pathname}`,
          init,
        )) as unknown as typeof fetch;
      const started = performance.now();
      const r = await call(
        context(loopback, AbortSignal.timeout(200)),
        spec,
        createRedactor(KEY),
        deps,
      );
      expect(r.last.kind, "STALLED_SUCCESS_FAILS").toBe("transport");
      expect(performance.now() - started, "STALLED_SUCCESS_ENDS_BEFORE_RELEASE").toBeLessThan(
        RELEASE_MS,
      );
      await served[0]!.settled;
      expect(
        { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
        "STALLED_SUCCESS_CANCELLED",
      ).toEqual({ cancelled: true, finished: false });
    } finally {
      server.stop(true);
    }
  });

  test("a transport whose body ignores the signal still cannot hold the call past it", async () => {
    const served: Served[] = [];
    const detached = (async () =>
      new Response(
        body(
          [new TextEncoder().encode('{"id":'), new TextEncoder().encode('"sbx-ithaca"}')],
          true,
          served,
        ),
      )) as unknown as typeof fetch;
    const started = performance.now();
    const r = await call(
      context(detached, AbortSignal.timeout(200)),
      spec,
      createRedactor(KEY),
      deps,
    );
    expect(r.last.kind, "DETACHED_STALL_FAILS_AT_THE_SIGNAL").toBe("transport");
    expect(performance.now() - started, "DETACHED_STALL_ENDS_BEFORE_RELEASE").toBeLessThan(
      RELEASE_MS,
    );
    expect(
      { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
      "DETACHED_STALL_CANCELLED",
    ).toEqual({ cancelled: true, finished: false });
  });

  test("a 2xx answer within the bound is parsed as before", async () => {
    const r = await call(
      context((async () => new Response('{"id":"sbx-ithaca"}')) as unknown as typeof fetch),
      spec,
      createRedactor(KEY),
      deps,
    );
    expect(r.last.kind === "response" && r.last.body).toEqual({ id: "sbx-ithaca" });
  });
});
