import { afterAll, beforeAll, expect, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { startEgressProxy, type EgressRecord } from "../src/server/egress-proxy.js";
import { startInferenceRelay, type InferenceRelayEvent } from "../src/server/inference-relay.js";
import { startProviderRelay, type ProviderRelayRefusal } from "../src/server/provider-relay.js";

let upstream: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ usage: { input_tokens: 3, output_tokens: 2 } }),
  });
});
afterAll(() => upstream.stop(true));

function postSocket(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
  body = "{}",
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payload = Buffer.from(body);
    const req = httpRequest(
      {
        socketPath,
        method: "POST",
        path,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("#5136: rejecting pendingRecording() before request body read fails closed in provider and inference relays", async () => {
  const rows: EgressRecord[] = [];
  const refusals: ProviderRelayRefusal[] = [];
  const inferenceEvents: InferenceRelayEvent[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let rejectOnNextPostAdmit = false;
  let admittedCount = 0;
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    maxBytes: 1024 * 1024,
    outwardHosts: [],
    observe: (row) => rows.push(row),
    admitted: () => {
      admittedCount++;
      rejectOnNextPostAdmit = true;
    },
    admissionSafety: {
      read: () => ({
        evidenceRevision: "1",
        trustRevision: "1",
        authorityEpoch: "1",
        scope: "ithaca",
        policyHash: null,
        restricted: false,
        recordingAvailable: true,
        authorityCurrent: true,
      }),
      subscribe: () => () => {},
      *pendingRecording() {
        if (rejectOnNextPostAdmit) {
          rejectOnNextPostAdmit = false;
          yield Promise.reject(new Error("Odysseus recorder rejected after admit"));
        }
      },
    },
  });
  const providerRelay = startProviderRelay({
    egress: proxy,
    credential: () => "odysseus-key",
    origins: new Map([["ANTHROPIC_API_KEY", [upstream.url.origin]]]),
    refused: (r) => refusals.push(r),
  });
  const inferenceRelay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ["/v1/messages"],
    credentials: { "x-api-key": "odysseus-key" },
    egress: proxy,
    observe: (e) => inferenceEvents.push(e),
  });
  try {
    const providerAnswer = await postSocket(
      providerRelay.socketPath,
      "/v1/messages",
      {
        "x-brain-provider": "anthropic",
        "x-brain-provider-key": "ANTHROPIC_API_KEY",
        "x-brain-provider-origin": upstream.url.origin,
      },
      JSON.stringify({ model: "claude-haiku-4-5-20251001", messages: [] }),
    );
    expect(providerAnswer.status, "PROVIDER_REJECTING_PENDING_RECORDING_IS_503").toBe(503);
    expect(refusals.at(-1)).toMatchObject({ reason: "egress_refused", status: 503 });
    expect(rows.at(-1), "PROVIDER_OPERATION_FINISHED").toMatchObject({
      outcome: "denied",
      reason: "egress_unavailable",
    });

    const inferenceAnswer = await postSocket(
      inferenceRelay.socketPath,
      "/v1/messages",
      {},
      JSON.stringify({ model: "claude-haiku-4-5-20251001", messages: [] }),
    );
    expect(inferenceAnswer.status, "INFERENCE_REJECTING_PENDING_RECORDING_IS_503").toBe(503);
    expect(inferenceEvents.at(-1)).toMatchObject({
      outcome: "refused",
      status: 503,
      denialReason: "egress_unavailable",
    });
    expect(rows.at(-1), "INFERENCE_OPERATION_FINISHED").toMatchObject({
      outcome: "denied",
      reason: "egress_unavailable",
    });

    expect(admittedCount).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled, "NO_UNHANDLED_REJECTION").toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await providerRelay.stop();
    inferenceRelay.stop();
    proxy.stop();
  }
});

test("#5136: guardedStream clears queued state and reports failure without unhandled rejections when wait rejects or handle throws", async () => {
  const mod = (await import("../src/server/egress-proxy.js")) as Record<string, unknown>;
  expect(typeof mod.guardedStream, "GUARDED_STREAM_EXPORTED_FOR_DIRECT_TEST").toBe("function");
  const guardedStream = mod.guardedStream as (
    source: { pause(): unknown; resume(): unknown },
    wait: () => Iterable<Promise<void>>,
    onFailure?: (error: unknown) => void,
  ) => {
    on: <Args extends unknown[]>(
      handle: (...args: Args) => void,
    ) => (...args: Args) => Promise<void>;
    resume: () => void;
    afterQueued: (handle: () => void) => () => void;
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let pauses = 0,
      resumes = 0;
    const failures: unknown[] = [];
    let failNext = true;
    const guarded = guardedStream(
      {
        pause: () => {
          pauses++;
        },
        resume: () => {
          resumes++;
        },
      },
      function* () {
        if (failNext) {
          failNext = false;
          yield Promise.reject(new Error("wait rejected"));
        }
      },
      (err) => failures.push(err),
    );
    let delivered = 0;
    await guarded.on(() => {
      delivered++;
    })();
    expect(pauses).toBe(1);
    expect(delivered, "REJECTED_WAIT_NEVER_DELIVERS").toBe(0);
    expect(failures).toHaveLength(1);
    // Queued state must be cleared so resume() is not permanently stuck.
    guarded.resume();
    expect(resumes, "QUEUED_STATE_CLEARED_AFTER_WAIT_REJECTION").toBe(1);

    // Synchronous throw inside handle must invoke onFailure rather than escaping as an unhandled rejection.
    const throwFailures: unknown[] = [];
    const guarded2 = guardedStream(
      { pause: () => {}, resume: () => {} },
      function* () {},
      (err) => throwFailures.push(err),
    );
    await guarded2.on(() => {
      throw new Error("sync handle boom");
    })();
    expect(throwFailures).toHaveLength(1);

    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled, "NO_UNHANDLED_REJECTION_FROM_GUARDED_STREAM").toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
