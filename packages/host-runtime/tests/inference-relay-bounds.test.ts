/**
 * The inference relay's host-memory and secrecy bounds, at parity with the
 * provider relay (#5250): concurrent requests, aggregate held request bytes,
 * the upload deadline, credential scrubbing, an unawaited dispatch and a
 * startup failure. Real relay sockets in front of loopback fixtures.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { request } from "node:http";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  INFERENCE_REQUEST_UPLOAD_MS,
  MAX_INFERENCE_BUFFERED_BYTES,
  MAX_INFERENCE_CONCURRENT_REQUESTS,
  startInferenceRelay,
  type InferenceRelay,
  type InferenceRelayEvent,
} from "../src/server/inference-relay";
import { startProviderRelay } from "../src/server/provider-relay";
import { until } from "../../../tests/helpers/until";

const KEY = "sk-odysseus-server-held-0123456789";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function upstreamServer(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch });
  cleanups.push(() => {
    void server.stop(true);
  });
  return server;
}
function relayTo(
  origin: string,
  extra: Partial<Parameters<typeof startInferenceRelay>[0]> = {},
): InferenceRelay {
  const relay = startInferenceRelay({
    upstream: origin,
    routes: ANTHROPIC_INFERENCE_ROUTES,
    credentials: { "x-api-key": KEY },
    ...extra,
  });
  cleanups.push(() => relay.stop());
  return relay;
}
type Answer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};
/** Whether `pending` has settled yet, read synchronously. */
function settles(pending: Promise<unknown>): () => boolean {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}
function send(
  socketPath: string,
  body: string | Buffer = "{}",
  headers: Record<string, string | number> = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": Buffer.byteLength(body), ...headers },
      },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
          .on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("more concurrent inference requests than the cap are refused as busy, and a finished stream frees its place", async () => {
  let open = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(() => {
    open++;
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
          await gate;
          controller.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, { observe: (event) => events.push(event) });
  try {
    const inflight = Array.from({ length: MAX_INFERENCE_CONCURRENT_REQUESTS }, () =>
      send(relay.socketPath),
    );
    await until(
      () => open === MAX_INFERENCE_CONCURRENT_REQUESTS,
      () => `${open} streams open`,
    );
    const pending = send(relay.socketPath),
      settled = settles(pending);
    await until(
      () => settled() || open > MAX_INFERENCE_CONCURRENT_REQUESTS,
      "the over-cap request to settle or reach upstream",
    );
    expect(open, "INFERENCE_RELAY_CAPS_CONCURRENT_REQUESTS").toBe(
      MAX_INFERENCE_CONCURRENT_REQUESTS,
    );
    const busy = await pending;
    expect(busy.status).toBe(503);
    expect(JSON.parse(busy.body).error).toEqual({
      type: "brain_inference_refused",
      message: "Inference relay busy",
    });
    // Forwarded events of the streams already open may land after it under load.
    expect(events.filter((event) => event.outcome === "refused")).toMatchObject([
      { status: 503, denialReason: "relay_busy" },
    ]);
    release();
    for (const answer of await Promise.all(inflight)) expect(answer.status).toBe(200);
    expect((await send(relay.socketPath)).status, "FINISHED_STREAMS_FREE_THEIR_PLACES").toBe(200);
  } finally {
    release();
  }
});

test("request bytes held across requests are capped in aggregate before anything is forwarded", async () => {
  let forwarded = 0,
    resolved = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(async (request) => {
    await request.arrayBuffer();
    forwarded++;
    return Response.json({ ok: true });
  });
  // Credentials resolve after the whole body is held, so each request keeps its bytes until the gate opens.
  const relay = relayTo(upstream.url.origin, {
    credentials: async () => {
      resolved++;
      await gate;
      return { "x-api-key": KEY };
    },
  });
  const body = Buffer.alloc(MAX_INFERENCE_BUFFERED_BYTES / 2 - 1024 * 1024, 0x61);
  try {
    const held = [send(relay.socketPath, body), send(relay.socketPath, body)];
    await until(() => resolved === 2, "two bodies held", 30_000);
    const pending = send(relay.socketPath, body),
      settled = settles(pending);
    await until(
      () => settled() || resolved > 2,
      "the over-cap body to settle or resolve credentials",
      30_000,
    );
    expect(resolved, "INFERENCE_RELAY_CAPS_AGGREGATE_HELD_BYTES").toBe(2);
    expect((await pending).status).toBe(503);
    release();
    for (const answer of await Promise.all(held)) expect(answer.status).toBe(200);
    expect(forwarded).toBe(2);
    expect(
      (await send(relay.socketPath, body)).status,
      "FORWARDED_BODIES_RELEASE_THEIR_BYTES",
    ).toBe(200);
  } finally {
    release();
  }
}, 60_000);

test("a request body that does not arrive before the upload deadline is refused with 408", async () => {
  const upstream = upstreamServer(() => Response.json({ ok: true }));
  const deadline = new AbortController(),
    timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === INFERENCE_REQUEST_UPLOAD_MS ? deadline.signal : timeout(ms),
  );
  cleanups.push(() => spy.mockRestore());
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, { observe: (event) => events.push(event) });
  const answer = new Promise<Answer>((resolve, reject) => {
    const req = request(
      {
        socketPath: relay.socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": 1024 },
      },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.write('{"model":');
  });
  await until(
    () => spy.mock.calls.some(([ms]) => ms === INFERENCE_REQUEST_UPLOAD_MS),
    "the upload deadline to start",
  );
  deadline.abort();
  const late = await answer;
  expect(late.status, "INFERENCE_UPLOAD_DEADLINE_REFUSES").toBe(408);
  expect(JSON.parse(late.body).error.message).toBe("Inference request body did not arrive in time");
  expect(events.at(-1)).toMatchObject({
    outcome: "refused",
    status: 408,
    denialReason: "upload_timeout",
  });
});

for (const credential of [{ "x-api-key": KEY }, { authorization: `Bearer ${KEY}` }] as Record<
  string,
  string
>[])
  test(`a credential an upstream echoes never reaches the worker (${Object.keys(credential)[0]})`, async () => {
    const echoed = `{"error":{"message":"invalid key ${KEY}"}}`;
    const upstream = upstreamServer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const bytes = new TextEncoder().encode(echoed),
                split = echoed.indexOf(KEY) + 7;
              controller.enqueue(bytes.subarray(0, split));
              controller.enqueue(bytes.subarray(split));
              controller.close();
            },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
              "x-debug-key": KEY,
              "request-id": "req_ithaca",
            },
          },
        ),
    );
    const relay = relayTo(upstream.url.origin, { credentials: credential });
    const answer = await send(relay.socketPath);
    expect(answer.status).toBe(401);
    expect(answer.body, "INFERENCE_BODY_SCRUBS_A_SPLIT_CREDENTIAL").toBe(
      '{"error":{"message":"invalid key [redacted]"}}',
    );
    expect(
      answer.headers["x-debug-key"],
      "INFERENCE_HEADER_CARRYING_A_CREDENTIAL_IS_DROPPED",
    ).toBeUndefined();
    expect(answer.headers["request-id"]).toBe("req_ithaca");
  });

test("a server-held header the caller proves public is kept in the answer, and is a secret by default (#5284)", async () => {
  const echoed = `{"input":{"overwrite":true}} ${KEY}`;
  const upstream = upstreamServer(
    () => new Response(echoed, { headers: { "x-echo-stream": "true" } }),
  );
  const credentials = { "x-api-key": KEY, "x-stream": "true" };
  const kept = await send(
    relayTo(upstream.url.origin, { credentials, publicHeader: (name) => name === "x-stream" })
      .socketPath,
  );
  expect(kept.body, "INFERENCE_RELAY_KEEPS_A_PUBLIC_HEADER_VALUE").toBe(
    '{"input":{"overwrite":true}} [redacted]',
  );
  expect(kept.headers["x-echo-stream"]).toBe("true");
  const scrubbed = await send(relayTo(upstream.url.origin, { credentials }).socketPath);
  expect(scrubbed.body, "INFERENCE_RELAY_SCRUBS_EVERY_HEADER_BY_DEFAULT").toBe(
    '{"input":{"overwrite":[redacted]}} [redacted]',
  );
  expect(scrubbed.headers["x-echo-stream"]).toBeUndefined();
});

test("a scrubbed stream still delivers each event as it arrives", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
            await gate;
            controller.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const relay = relayTo(upstream.url.origin);
  try {
    let first = "";
    const req = request(
      {
        socketPath: relay.socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": 2 },
      },
      (res) => {
        res.setEncoding("utf8").on("data", (chunk) => {
          first += chunk;
        });
      },
    );
    req.on("error", () => {});
    req.end("{}");
    const whole = "event: message_start\ndata: {}\n\n";
    // The second event waits on the gate, so the first must arrive whole on its own.
    await until(() => first === whole, "the first event").catch(() => {});
    expect(first, "SCRUBBER_HOLDS_NO_EVENT_TAIL").toBe(whole);
  } finally {
    release();
  }
});

test("a dispatch that fails after its send leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  cleanups.push(() => {
    process.off("unhandledRejection", onUnhandled);
  });
  // An upstream that never answers, so the send is still pending when the dispatch fails.
  const upstream = upstreamServer(() => new Promise<Response>(() => {}));
  const controller = new AbortController();
  let outcome: string | undefined;
  const relay = relayTo(upstream.url.origin, {
    egress: {
      inference() {
        return {
          async admit() {
            return true;
          },
          prepare() {
            return { ok: true };
          },
          charge() {
            return { ok: true };
          },
          failure() {
            return undefined;
          },
          dispatch(sendNow: () => void) {
            sendNow();
            controller.abort(new Error("Egress transport could not start"));
            throw new Error("Egress transport could not start");
          },
          signal: controller.signal,
          outcome() {
            return outcome as never;
          },
          reason() {
            return undefined;
          },
          refusal() {
            return undefined;
          },
          finish(value: string) {
            outcome ??= value;
          },
          mark() {},
          observeUsage() {},
        } as never;
      },
    },
  });
  const answer = await send(relay.socketPath);
  expect(answer.status).toBeGreaterThanOrEqual(400);
  await Bun.sleep(50);
  expect(unhandled, "UNAWAITED_DISPATCH_REJECTION_IS_HANDLED").toEqual([]);
});

test.each(["inference", "provider"] as const)(
  "a %s relay whose socket cannot be secured removes its directory",
  (kind) => {
    const made: string[] = [],
      mkdtemp = fs.mkdtempSync.bind(fs) as (prefix: string) => string,
      chmod = fs.chmodSync.bind(fs);
    const dirs = spyOn(fs, "mkdtempSync").mockImplementation(((prefix: string) => {
      const dir = mkdtemp(prefix);
      made.push(dir);
      return dir;
    }) as never);
    const modes = spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
      if (String(path).endsWith("relay.sock"))
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      chmod(path, mode);
    });
    cleanups.push(() => {
      dirs.mockRestore();
      modes.mockRestore();
    });
    const start = () =>
      kind === "inference"
        ? startInferenceRelay({
            upstream: "http://127.0.0.1:9",
            routes: ANTHROPIC_INFERENCE_ROUTES,
            credentials: { "x-api-key": KEY },
          })
        : startProviderRelay({ credential: () => KEY });
    expect(start).toThrow("EPERM");
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0]!), "FAILED_STARTUP_REMOVES_ITS_SOCKET_DIRECTORY").toBe(false);
  },
);

test("the shared scrubber redacts a credential split at every offset and holds only a possible match's start", async () => {
  const { keyScrubber } = await import("../src/server/relay-response");
  const text = new TextEncoder().encode(`Ithaca ${KEY} Troy ${KEY}`),
    decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  for (let split = 0; split <= text.byteLength; split++) {
    const scrub = keyScrubber(KEY);
    const out =
      decode(scrub(text.subarray(0, split), false)) +
      decode(scrub(text.subarray(split), false)) +
      decode(scrub(new Uint8Array(0), true));
    expect(out, `SCRUBBER_REDACTS_SPLIT_AT_${split}`).toBe("Ithaca [redacted] Troy [redacted]");
  }
  const scrub = keyScrubber(KEY);
  expect(
    decode(scrub(new TextEncoder().encode("Ithaca sk-ody"), false)),
    "SCRUBBER_HOLDS_A_KEY_PREFIX",
  ).toBe("Ithaca ");
  expect(
    decode(scrub(new TextEncoder().encode("Troy"), false)),
    "SCRUBBER_RELEASES_A_BROKEN_PREFIX",
  ).toBe("sk-odyTroy");
});
