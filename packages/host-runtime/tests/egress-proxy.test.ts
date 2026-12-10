import { expect, test, spyOn } from "bun:test";
import { until } from "../../../tests/helpers/until";
import * as nodeHttp from "node:http";
import * as nodeNet from "node:net";
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { existsSync } from "node:fs";
import {
  startEgressProxy,
  type EgressRecord,
  type EgressProxyOptions,
} from "../src/server/egress-proxy.js";

const defaults = (records: EgressRecord[]): EgressProxyOptions => ({
  mode: "record",
  allow: [],
  deny: [],
  maxBytes: 1024,
  outwardHosts: [],
  observe: (value) => records.push(value),
});
function get(
  socketPath: string,
  target: string,
  method = "GET",
  body?: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: target,
        method,
        headers: {
          ...extraHeaders,
          ...(body ? { "content-length": Buffer.byteLength(body) } : {}),
        },
      },
      (response) => {
        let text = "";
        response.on("data", (bytes) => (text += bytes));
        response.on("end", () => resolve({ status: response.statusCode!, body: text }));
        response.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
/**
 * The proxy records an HTTP exchange when its server response closes, which
 * can land after the client has read the whole body: wait for the record.
 */
async function recorded(records: EgressRecord[], count: number) {
  await until(() => records.length >= count, `${count} egress records`, 5_000);
}
function tunnel(socketPath: string, target: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let text = "";
    socket.on("connect", () =>
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${body}`),
    );
    socket.on("data", (data) => {
      text += data;
      if (text.includes("403") || text.endsWith(body.toUpperCase())) socket.end();
    });
    socket.on("end", () => resolve(text));
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
}

test("CONNECT delivers the origin's final bytes and FIN after a pending evidence write", async () => {
  const peer = Promise.withResolvers<nodeNet.Socket>(),
    waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<void>();
  const origin = createServer((socket) => {
    peer.resolve(socket);
    socket.once("close", () => closed.resolve());
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as nodeNet.AddressInfo).port;
  let held = false;
  const records: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    admissionSafety: {
      read: () => ({
        scope: "voyage",
        evidenceRevision: "1",
        trustRevision: "0",
        authorityEpoch: "0",
        policyHash: null,
        authorityCurrent: true,
        operationRecordingAvailable: true,
        restricted: false,
        recordingAvailable: !held,
      }),
      subscribe: () => () => {},
      *pendingRecording() {
        if (held) {
          waiting.resolve();
          yield release.promise;
        }
      },
    },
  });
  const worker = connect(proxy.socketPath);
  const established = Promise.withResolvers<void>(),
    ended = Promise.withResolvers<void>();
  let wire = "";
  worker.on("data", (chunk) => {
    wire += chunk;
    if (wire.includes("\r\n\r\n")) established.resolve();
  });
  worker.once("close", () => ended.resolve());
  try {
    worker.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    await established.promise;
    const upstream = await peer.promise;
    held = true;
    upstream.end("Return to Ithaca.");
    await waiting.promise;
    // The origin closes while its final data is held in the proxy.
    await closed.promise;
    held = false;
    release.resolve();
    await ended.promise;
    expect(wire.split("\r\n\r\n")[1], "HELD_CONNECT_FINAL_BYTES_REACH_WORKER").toBe(
      "Return to Ithaca.",
    );
  } finally {
    held = false;
    release.resolve();
    worker.destroy();
    proxy.stop();
    await proxy.settled();
    await new Promise<void>((resolve) => origin.close(() => resolve()));
  }
});

test("invalid byte ceilings are rejected before creating a proxy", async () => {
  for (const maxBytes of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      startEgressProxy({ ...defaults([]), maxBytes }),
      `INVALID_EGRESS_BYTE_CEILING_${maxBytes}`,
    ).rejects.toThrow("Egress maxBytes must be a finite nonnegative integer");
  }
});

test("real Unix HTTP proxy forwards cleartext and records only path and payload accounting", async () => {
  const records: EgressRecord[] = [];
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Ithaca") });
  const proxy = await startEgressProxy(defaults(records));
  try {
    expect(await get(proxy.socketPath, `${origin.url}voyage?private=excluded`)).toEqual({
      status: 200,
      body: "Ithaca",
    });
    await recorded(records, 1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      method: "GET",
      host: "127.0.0.1",
      port: origin.port,
      path: "/voyage",
      accounting: "http_wire_bound",
      outcome: "completed",
    });
    expect(records[0]!.bytes).toBeGreaterThan(6);
    expect(JSON.stringify(records)).not.toContain("private");
  } finally {
    proxy.stop();
    origin.stop(true);
  }
  expect(existsSync(proxy.dir)).toBe(false);
});
test("query and header bytes cannot bypass the turn ceiling", async () => {
  let calls = 0;
  const records: EgressRecord[] = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("raft");
    },
  });
  const proxy = await startEgressProxy({ ...defaults(records), maxBytes: 512 });
  try {
    expect(
      (await get(proxy.socketPath, `${origin.url}?notes=${"x".repeat(1024)}`)).status,
      "EGRESS_QUERY_BYTES_CHARGED_BEFORE_CONTACT",
    ).toBe(403);
    expect(
      (
        await get(proxy.socketPath, origin.url.href, "GET", undefined, {
          "x-odysseus-note": "x".repeat(1024),
        })
      ).status,
      "EGRESS_HEADER_BYTES_CHARGED_BEFORE_CONTACT",
    ).toBe(403);
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({ outcome: "denied", reason: "max_bytes_per_turn" });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("destination deny precedes allow and denied HTTP never reaches an upstream", async () => {
  let calls = 0;
  const records: EgressRecord[] = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    mode: "allowlist",
    allow: ["127.0.0.1"],
    deny: ["127.0.0.1"],
  });
  try {
    expect((await get(proxy.socketPath, origin.url.href)).status, "EGRESS_DENY_PRECEDENCE").toBe(
      403,
    );
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({
      outcome: "denied",
      reason: "destination_not_allowed",
      bytes: 0,
    });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("allowlist omission refuses before any upstream request", async () => {
  let calls = 0;
  const records: EgressRecord[] = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    mode: "allowlist",
    allow: ["example.org"],
  });
  try {
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_ALLOWLIST_REFUSES_UNLISTED_HOST",
    ).toBe(403);
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({ outcome: "denied", reason: "destination_not_allowed" });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("cleartext writes to outward hosts require approval and an oversized response is cut off", async () => {
  const records: EgressRecord[] = [];
  let calls = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Odysseus repairs the raft".repeat(100));
    },
  });
  const refused = await startEgressProxy({ ...defaults(records), outwardHosts: ["127.0.0.1"] });
  try {
    expect(
      (await get(refused.socketPath, origin.url.href, "POST", "voyage")).status,
      "EGRESS_OUTWARD_POST_REQUIRES_APPROVAL",
    ).toBe(403);
    expect(calls, "EGRESS_OUTWARD_POST_REFUSED_BEFORE_CONTACT").toBe(0);
    expect(records[0]).toMatchObject({
      method: "POST",
      outcome: "denied",
      reason: "outward_not_approved",
    });
  } finally {
    refused.stop();
  }
  const bounded = await startEgressProxy({ ...defaults(records), maxBytes: 1024 });
  try {
    expect(
      (await get(bounded.socketPath, origin.url.href)).status,
      "EGRESS_OVERSIZED_RESPONSE_REFUSED",
    ).toBe(403);
    expect(calls).toBe(1);
    expect(bounded.usedBytes(), "EGRESS_PAYLOAD_NEVER_EXCEEDS_CAP").toBeLessThanOrEqual(1024);
    expect(records.at(-1)).toMatchObject({ outcome: "denied", reason: "max_bytes_per_turn" });
  } finally {
    bounded.stop();
    origin.stop(true);
  }
});
test("POST outside outward hosts reaches the origin without approval and records charged bytes only", async () => {
  const records: EgressRecord[] = [];
  let calls = 0,
    approvals = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls++;
      expect(request.method).toBe("POST");
      expect(await request.text()).toBe("Odysseus payload");
      expect(request.headers.get("authorization")).toBe("Bearer odysseus-fictional-secret");
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 4096,
    approveOutward: async () => {
      approvals++;
      return false;
    },
  });
  try {
    expect(
      await get(
        proxy.socketPath,
        `${origin.url}voyage?private=odysseus-query`,
        "POST",
        "Odysseus payload",
        { authorization: "Bearer odysseus-fictional-secret" },
      ),
      "EGRESS_OUTSIDE_OUTWARD_POST_FORWARDED",
    ).toEqual({ status: 200, body: "Ithaca" });
    await recorded(records, 1);
    expect(calls).toBe(1);
    expect(approvals).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      method: "POST",
      host: "127.0.0.1",
      port: origin.port,
      path: "/voyage",
      outcome: "completed",
      accounting: "http_wire_bound",
    });
    expect(records[0]!.bytes).toBeGreaterThan(Buffer.byteLength("Odysseus payloadIthaca"));
    expect(proxy.usedBytes()).toBe(records[0]!.bytes);
    for (const secret of [
      "Odysseus payload",
      "odysseus-fictional-secret",
      "odysseus-query",
      "authorization",
    ])
      expect(JSON.stringify(records)).not.toContain(secret);
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("outside-list POST still obeys destination denial and the shared turn byte ceiling", async () => {
  let calls = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("raft");
    },
  });
  try {
    for (const restrictions of [
      { deny: ["127.0.0.1"] },
      { mode: "allowlist" as const, allow: ["example.org"] },
    ]) {
      const records: EgressRecord[] = [];
      const proxy = await startEgressProxy({ ...defaults(records), ...restrictions });
      try {
        expect((await get(proxy.socketPath, origin.url.href, "POST", "voyage")).status).toBe(403);
        expect(calls).toBe(0);
        expect(records[0]).toMatchObject({
          method: "POST",
          outcome: "denied",
          reason: "destination_not_allowed",
          bytes: 0,
        });
      } finally {
        proxy.stop();
      }
    }
    const records: EgressRecord[] = [];
    const proxy = await startEgressProxy({ ...defaults(records), maxBytes: 512 });
    try {
      expect((await get(proxy.socketPath, origin.url.href, "POST", "voyage")).status).toBe(200);
      const charged = proxy.usedBytes();
      expect(charged).toBeGreaterThan(0);
      const refused = await get(proxy.socketPath, origin.url.href, "POST", "voyage").catch(
        (error) => {
          // A body that exhausts the cap closes its already-started stream.
          expect(error.code).toBe("ECONNRESET");
          return { status: 0 };
        },
      );
      expect([0, 403], "EGRESS_OUTSIDE_POST_SHARED_CAP").toContain(refused.status);
      expect(proxy.usedBytes()).toBeGreaterThanOrEqual(charged);
      expect(proxy.usedBytes()).toBeLessThanOrEqual(512);
      expect(records.at(-1)).toMatchObject({
        method: "POST",
        outcome: "denied",
        reason: "max_bytes_per_turn",
      });
    } finally {
      proxy.stop();
    }
  } finally {
    origin.stop(true);
  }
});
test("outward POST waits for approval and pending HTTP approval cancels before origin contact", async () => {
  let calls = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  try {
    for (const cancelled of [false, true]) {
      const records: EgressRecord[] = [],
        controller = new AbortController();
      let allow: ((value: boolean) => void) | undefined, approvalSignal: AbortSignal | undefined;
      const proxy = await startEgressProxy({
        ...defaults(records),
        signal: controller.signal,
        outwardHosts: ["127.0.0.1"],
        approveOutward: async (_destination, signal) => {
          approvalSignal = signal;
          return new Promise<boolean>((resolve) => {
            allow = resolve;
          });
        },
      });
      const before = calls;
      const pending = get(proxy.socketPath, origin.url.href, "POST", "voyage").catch(() => ({
        status: 0,
        body: "closed",
      }));
      try {
        await until(() => allow !== undefined, "outward approval callback", 1_000);
        expect(allow).toBeDefined();
        expect(calls).toBe(before);
        if (cancelled) {
          controller.abort();
          expect((await pending).status).not.toBe(200);
          expect(approvalSignal!.aborted).toBe(true);
          expect(calls).toBe(before);
        } else {
          allow!(true);
          expect(await pending).toEqual({ status: 200, body: "Ithaca" });
          expect(calls).toBe(before + 1);
        }
      } finally {
        controller.abort();
        proxy.stop();
        await pending;
      }
    }
  } finally {
    origin.stop(true);
  }
});
test("CONNECT opaque bytes require outward approval and retain bidirectional accounting", async () => {
  const records: EgressRecord[] = [];
  let approved = false,
    calls = 0;
  const recorded = Promise.withResolvers<void>();
  const origin = createServer((socket) => {
    calls++;
    socket.on("data", (bytes) => socket.end(bytes.toString().toUpperCase()));
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as { port: number }).port;
  const proxy = await startEgressProxy({
    ...defaults(records),
    outwardHosts: ["127.0.0.1"],
    approveOutward: async () => approved,
    observe: (record) => {
      records.push(record);
      if (records.length === 2) recorded.resolve();
    },
  });
  try {
    expect(await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "raft")).toContain("403");
    expect(calls).toBe(0);
    approved = true;
    expect(await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "raft")).toContain("RAFT");
    // The client can receive its payload before the proxy's close callback records completion.
    await recorded.promise;
    expect(records[1]).toMatchObject({ method: "CONNECT", bytes: 8, outcome: "completed" });
    expect(records[1]).not.toHaveProperty("path");
  } finally {
    proxy.stop();
    origin.close();
  }
});
test("an outward port asks before contact on any host and invalid ports are refused", async () => {
  for (const port of [0, 65536, 1.5, NaN]) {
    await expect(
      startEgressProxy({ ...defaults([]), outwardPorts: [port] }),
      `EGRESS_INVALID_OUTWARD_PORT_${port}`,
    ).rejects.toThrow("Invalid outward port");
  }
  const records: EgressRecord[] = [];
  let approved = false,
    calls = 0,
    asked = 0;
  const origin = createServer((socket) => {
    calls++;
    socket.on("data", (bytes) => socket.end(bytes.toString().toUpperCase()));
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as { port: number }).port;
  const proxy = await startEgressProxy({
    ...defaults(records),
    outwardPorts: [port],
    approveOutward: async () => {
      asked++;
      return approved;
    },
  });
  try {
    expect(
      await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "letter"),
      "EGRESS_OUTWARD_PORT_REQUIRES_APPROVAL",
    ).toContain("403");
    expect(calls, "EGRESS_OUTWARD_PORT_REFUSED_BEFORE_CONTACT").toBe(0);
    expect(records[0]).toMatchObject({
      method: "CONNECT",
      port,
      outcome: "denied",
      reason: "outward_not_approved",
    });
    approved = true;
    expect(await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "letter")).toContain("LETTER");
    expect(asked).toBe(2);
  } finally {
    proxy.stop();
    origin.close();
  }
});
test("per-turn payload ceiling is shared across requests and a pending approval cancels closed", async () => {
  const records: EgressRecord[] = [];
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("raft") });
  const proxy = await startEgressProxy({ ...defaults(records), maxBytes: 512 });
  try {
    expect((await get(proxy.socketPath, origin.url.href)).body).toBe("raft");
    let status = 200;
    for (let index = 0; index < 8 && status !== 403; index++)
      status = (await get(proxy.socketPath, origin.url.href)).status;
    expect(status, "EGRESS_AGGREGATE_BYTE_LIMIT").toBe(403);
    expect(proxy.usedBytes()).toBeLessThanOrEqual(512);
    expect(records.at(-1)).toMatchObject({ outcome: "denied", reason: "max_bytes_per_turn" });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
  const controller = new AbortController();
  let approvalSignal: AbortSignal | undefined;
  const pending = await startEgressProxy({
    ...defaults(records),
    signal: controller.signal,
    outwardHosts: ["127.0.0.1"],
    approveOutward: async (_destination, signal) => {
      approvalSignal = signal;
      return new Promise<boolean>(() => {});
    },
  });
  const result = tunnel(pending.socketPath, "127.0.0.1:443", "raft").catch(() => "closed");
  try {
    await until(() => approvalSignal !== undefined, "outward approval signal", 1_000);
    expect(approvalSignal).toBeDefined();
    controller.abort();
    await result;
    expect(approvalSignal!.aborted).toBe(true);
    expect(existsSync(pending.dir)).toBe(false);
  } finally {
    pending.stop();
  }
});

test("turn stop synchronously records each active HTTP connection exactly once", async () => {
  const records: EgressRecord[] = [];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      entered();
      await held;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy(defaults(records));
  const pending = get(proxy.socketPath, origin.url.href).catch(() => undefined);
  try {
    await started;
    expect(records).toHaveLength(0);
    proxy.stop();
    expect(records, "STOP_FINALIZES_HTTP_BEFORE_RETURN").toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "cancelled", reason: "turn_cancelled" });
    release();
    await pending;
    expect(records).toHaveLength(1);
  } finally {
    release();
    proxy.stop();
    await pending;
    origin.stop(true);
  }
});

test("turn stop synchronously records an active CONNECT exactly once", async () => {
  const records: EgressRecord[] = [],
    peers = new Set<import("node:net").Socket>();
  const origin = createServer((socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const proxy = await startEgressProxy(defaults(records));
  const client = connect(proxy.socketPath),
    closed = new Promise<void>((resolve) => client.once("close", resolve));
  client.on("error", () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      client.once("error", reject);
      client.once("connect", () =>
        client.write(
          `CONNECT 127.0.0.1:${(origin.address() as { port: number }).port} HTTP/1.1\r\n\r\n`,
        ),
      );
      client.once("data", (bytes) =>
        bytes.toString().includes("200") ? resolve() : reject(Error("CONNECT was refused")),
      );
    });
    proxy.stop();
    expect(records, "STOP_FINALIZES_CONNECT_BEFORE_RETURN").toHaveLength(1);
    expect(records[0]).toMatchObject({
      method: "CONNECT",
      outcome: "cancelled",
      reason: "turn_cancelled",
    });
    await closed;
    expect(records).toHaveLength(1);
  } finally {
    proxy.stop();
    client.destroy();
    for (const peer of peers) peer.destroy();
    origin.close();
    await closed;
  }
});
test("a tainted turn reaches only taint-allowed or already contacted hosts; the inference and provider relays are exempt", async () => {
  let calls = 0;
  const records: EgressRecord[] = [],
    admitted: Array<{ host: string; inference: boolean; provider: boolean }> = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  let tainted = false;
  const contacted = new Set<string>(),
    allow: string[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 65536,
    taint: { allow, tainted: () => tainted, contacted: (host) => contacted.has(host) },
    admitted: (destination) =>
      admitted.push({
        host: destination.host,
        inference: destination.inference,
        provider: destination.provider,
      }),
  });
  try {
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_CLEAN_TURN_UNCHANGED",
    ).toBe(200);
    expect(admitted, "EGRESS_ADMISSION_REPORTED").toEqual([
      { host: "127.0.0.1", inference: false, provider: false },
    ]);
    tainted = true;
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_TAINT_REFUSES_UNLISTED_HOST",
    ).toBe(403);
    expect(calls).toBe(1);
    expect(records.at(-1)).toMatchObject({
      outcome: "denied",
      reason: "taint_not_allowed",
      bytes: 0,
    });
    expect(
      await tunnel(proxy.socketPath, `127.0.0.1:${origin.port}`, ""),
      "EGRESS_TAINT_REFUSES_TUNNEL",
    ).toContain("403");
    // The relay's own admission is never narrowed.
    const relay = proxy.inference(
      "POST",
      new URL(`${origin.url.href}v1/messages`),
      new AbortController().signal,
    );
    expect(await relay.admit(), "EGRESS_TAINT_EXEMPTS_INFERENCE").toBe(true);
    relay.finish("completed");
    // So is a validated provider-relay operation (#3246); it is reported as one, never as inference.
    const provider = proxy.relayed(
      "POST",
      new URL(`${origin.url.href}v1beta/models/gemini-2.5-flash:generateContent`),
      new AbortController().signal,
    );
    expect(await provider.admit(), "EGRESS_TAINT_EXEMPTS_PROVIDER_RELAY").toBe(true);
    provider.finish("completed");
    expect(admitted.at(-1), "EGRESS_PROVIDER_ADMISSION_REPORTED").toEqual({
      host: "127.0.0.1",
      inference: false,
      provider: true,
    });
    expect(records.at(-1)?.inference, "EGRESS_PROVIDER_RECORD_NOT_INFERENCE").toBeUndefined();
    expect(records.at(-1)?.provider, "EGRESS_PROVIDER_RECORD_MARKED").toBe(true);
    // Worker and inference records never carry the provider tag.
    expect(
      records.slice(0, -1).map((record) => [record.inference, record.provider]),
      "EGRESS_ONLY_PROVIDER_RECORD_MARKED",
    ).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [true, undefined],
    ]);
    contacted.add("127.0.0.1");
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_TAINT_KEEPS_CONTACTED_HOST",
    ).toBe(200);
    contacted.clear();
    allow.push("127.0.0.1");
    expect((await get(proxy.socketPath, origin.url.href)).status, "EGRESS_TAINT_ALLOW_LIST").toBe(
      200,
    );
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("a narrowed destination asks through taint.approve before refusing; a failed or absent approval refuses (#3430)", async () => {
  let calls = 0;
  const records: EgressRecord[] = [],
    asked: Array<{
      host: string;
      port: number;
      method: string;
      protocol: string;
      managedReference: boolean;
    }> = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  let answer: () => Promise<boolean> = async () => true;
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 65536,
    taint: {
      allow: [],
      tainted: () => true,
      contacted: () => false,
      approve: async (destination) => {
        asked.push(destination);
        return answer();
      },
    },
  });
  try {
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_TAINT_APPROVED_ADMITS",
    ).toBe(200);
    expect(asked, "EGRESS_TAINT_APPROVE_NAMES_DESTINATION").toEqual([
      {
        host: "127.0.0.1",
        port: origin.port!,
        method: "GET",
        protocol: "http:",
        managedReference: false,
      },
    ]);
    answer = async () => {
      throw new Error("Scylla");
    };
    const refused = await get(proxy.socketPath, origin.url.href);
    expect(refused.status, "EGRESS_TAINT_FAILED_APPROVAL_REFUSES").toBe(403);
    expect(refused.body, "EGRESS_TAINT_UNKNOWN_REASON").toContain("could not confirm approval");
    expect(records.at(-1)).toMatchObject({
      outcome: "denied",
      reason: "network_approval_unconfirmed",
      bytes: 0,
    });
    // The relay's own admission is never narrowed, so never asked about.
    const relay = proxy.inference(
      "POST",
      new URL(`${origin.url.href}v1/messages`),
      new AbortController().signal,
    );
    expect(await relay.admit()).toBe(true);
    relay.finish("completed");
    expect(asked, "EGRESS_TAINT_INFERENCE_NOT_ASKED").toHaveLength(2);
    expect(calls).toBe(1);
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("taint narrowing never overrides deny or the ordinary allowlist, and its patterns are validated", async () => {
  const records: EgressRecord[] = [];
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Ithaca") });
  const proxy = await startEgressProxy({
    ...defaults(records),
    mode: "allowlist",
    allow: ["example.org"],
    taint: { allow: ["127.0.0.1"], tainted: () => true, contacted: () => true },
  });
  try {
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "EGRESS_TAINT_IS_NARROWING_ONLY",
    ).toBe(403);
    expect(records[0]).toMatchObject({ reason: "destination_not_allowed" });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
  for (const host of ["bad host", "[::1", "::1]"])
    await expect(
      startEgressProxy({
        ...defaults([]),
        taint: { allow: [host], tainted: () => true, contacted: () => false },
      }),
    ).rejects.toThrow("Invalid egress host pattern");
});

test("each refusal tells the tool why in its status line and body (#3431)", async () => {
  let calls = 0;
  const records: EgressRecord[] = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response("Ithaca");
    },
  });
  // The status line is what `curl -v` prints for a refused CONNECT, and what `egress-connect` reports.
  const status = (head: string) => head.slice(0, head.indexOf("\r\n"));
  const target = `127.0.0.1:${origin.port}`;
  try {
    const capped = await startEgressProxy({ ...defaults(records), maxBytes: 0 });
    try {
      expect(status(await tunnel(capped.socketPath, target, "")), "EGRESS_REFUSAL_BYTE_CAP").toBe(
        "HTTP/1.1 403 Forbidden - turn network byte limit reached",
      );
      expect((await get(capped.socketPath, origin.url.href)).body).toContain(
        "egress.max_bytes_per_turn",
      );
    } finally {
      capped.stop();
    }
    const outward = await startEgressProxy({
      ...defaults(records),
      outwardHosts: ["127.0.0.1"],
      approveOutward: async () => false,
    });
    try {
      const head = await tunnel(outward.socketPath, target, "");
      expect(status(head), "EGRESS_REFUSAL_OUTWARD").toBe(
        "HTTP/1.1 403 Forbidden - outward connection not approved",
      );
      expect(head).toContain(
        "Blocked: a connection to 127.0.0.1 acts outside the brain in the user's name, and it was not approved.",
      );
    } finally {
      outward.stop();
    }
    // Without a taint cause the message still names taint, without inventing a source.
    const tainted = await startEgressProxy({
      ...defaults(records),
      taint: {
        allow: [],
        tainted: () => true,
        contacted: () => false,
        cause: () => {
          throw new Error("unreadable");
        },
      },
    });
    try {
      const head = await tunnel(tainted.socketPath, target, "");
      expect(status(head), "EGRESS_REFUSAL_TAINT").toBe(
        "HTTP/1.1 403 Forbidden - untrusted session, host not allowed",
      );
      expect(head, "EGRESS_REFUSAL_TAINT_WITHOUT_CAUSE").toContain(
        "Blocked: this session read untrusted content, and 127.0.0.1 is not on its taint allow-list",
      );
    } finally {
      tainted.stop();
    }
    expect(calls).toBe(0);
  } finally {
    origin.stop(true);
  }
});

test("review: invalidation between TCP dispatch and connect closes both real tunnel sockets", async () => {
  const { Socket } = await import("node:net");
  const { spyOn } = await import("bun:test");
  let accepted: InstanceType<typeof Socket> | undefined, release!: () => void, entered!: () => void;
  const reached = new Promise<void>((r) => {
    entered = r;
  });
  let serverClosed!: () => void;
  const upstreamClosed = new Promise<void>((r) => {
    serverClosed = r;
  });
  const server = createServer((socket) => {
    accepted = socket;
    socket.once("close", serverClosed);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const original = Socket.prototype.emit;
  const event = spyOn(Socket.prototype, "emit").mockImplementation(function (
    this: InstanceType<typeof Socket>,
    name: string | symbol,
    ...args: any[]
  ) {
    if (name === "connect" && this.remotePort === port) {
      release = () => {
        original.call(this, name, ...args);
      };
      entered();
      return true;
    }
    return original.call(this, name, ...args);
  });
  let current = true;
  const proxy = await startEgressProxy({ ...defaults([]), inputCurrent: () => current });
  const client = connect(proxy.socketPath);
  const outcome = new Promise<string>((r) => {
    client.once("data", (b) => r(b.toString()));
    client.once("close", () => r("closed"));
  });
  client.on("error", () => {});
  client.once("connect", () =>
    client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`),
  );
  try {
    await reached;
    current = false;
    proxy.invalidateInputs();
    release();
    expect(await outcome, "CANCELLED_CONNECT_NEVER_RETURNS_200").toBe("closed");
    await upstreamClosed;
    expect(accepted?.destroyed).toBe(true);
  } finally {
    event.mockRestore();
    client.destroy();
    accepted?.destroy();
    proxy.stop();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("review2: one successful real tunnel notifies committed exactly once", async () => {
  let serverSocket: import("node:net").Socket | undefined;
  const server = createServer((s) => {
    serverSocket = s;
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  let commits = 0;
  const proxy = await startEgressProxy({
    ...defaults([]),
    committed: () => {
      commits++;
    },
  });
  try {
    expect(
      await new Promise<number>((resolve, reject) => {
        const client = connect(proxy.socketPath);
        client.on("error", reject);
        client.once("connect", () =>
          client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`),
        );
        client.once("data", (b) => {
          resolve(Number(/^HTTP\/1.1 (\d+)/.exec(b.toString())?.[1]));
          client.destroy();
        });
      }),
    ).toBe(200);
    expect(commits, "TUNNEL_COMMIT_NOTIFICATION_IS_EXACTLY_ONCE").toBe(1);
    const op = proxy.relayed(
      "GET",
      new URL(`http://127.0.0.1:${port}/`),
      new AbortController().signal,
    );
    expect(await op.admit()).toBe(true);
    expect(op.dispatch(() => {})).toEqual({ ok: true });
    expect(op.dispatch(() => {})).toEqual({ ok: true });
    expect(commits, "RELAY_RECHECKS_DO_NOT_REPEAT_COMMIT_NOTIFICATION").toBe(2);
    op.finish("completed");
  } finally {
    proxy.stop();
    serverSocket?.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("review4: bracketed IPv6 keeps canonical trust identity and dials a checked IP", async () => {
  const server = createServer((socket) =>
    socket.on("data", (b) => socket.write(b.toString().toUpperCase())),
  );
  await new Promise<void>((r) => server.listen(0, "::1", r));
  const port = (server.address() as { port: number }).port;
  const records: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    destinations: {
      ports: [port],
      allowRanges: ["::1/128"],
      lookup: async () => {
        throw new Error("IPv6 literals must bypass DNS");
      },
    },
  });
  try {
    expect(
      await tunnel(proxy.socketPath, `[::1]:${port}`, "ithaca"),
      "CHECKED_IPV6_TUNNEL_REACHES_LOOPBACK",
    ).toContain("ITHACA");
    await recorded(records, 1);
    expect(records[0]).toMatchObject({ host: "::1", port, outcome: "completed" });
    for (const bad of [
      "::1:443",
      "[::1]",
      "[::1]:0",
      "[::1]:65536",
      "[::1]:443/path",
      "[::1%25lo]:443",
    ])
      expect(
        await tunnel(proxy.socketPath, bad, ""),
        "MALFORMED_TUNNEL_REMAINS_BAD_REQUEST",
      ).toContain("400 Bad Request");
  } finally {
    proxy.stop();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

for (const approval of [false, true])
  for (const body of [false, true])
    test(`review6: delayed HTTP ${body ? "write" : "end"} fences stale ${approval ? "card" : "recipient rule"}`, async () => {
      let hits = 0,
        current = true,
        revision = "1",
        entered!: () => void;
      const committed = new Promise<void>((r) => {
        entered = r;
      });
      const origin = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          hits++;
          return new Response("Ithaca");
        },
      });
      const proxy = await startEgressProxy({
        ...defaults([]),
        preparing: () => entered(),
        taint: {
          allow: [],
          tainted: () => true,
          contacted: () => false,
          recipient: () => !approval && current,
          approvalRevision: () => revision,
          approve: async () => approval,
        },
      });
      const client = connect(proxy.socketPath);
      client.on("error", () => {});
      const closed = new Promise<void>((r) => client.once("close", () => r()));
      client.on("data", () => client.end());
      try {
        client.write(
          `POST ${origin.url.href} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`,
        );
        await committed;
        current = false;
        revision = "2";
        client.write(body ? "4\r\nraft\r\n0\r\n\r\n" : "0\r\n\r\n");
        await closed;
        expect(hits, "DELAYED_HTTP_NEVER_SENDS_UNDER_WITHDRAWN_AUTHORITY").toBe(0);
      } finally {
        client.destroy();
        proxy.stop();
        origin.stop(true);
      }
    });

for (const outward of [false, true])
  test(`review6: canonical IPv6 honors ${outward ? "outward approval" : "deny"} policies`, async () => {
    let asks = 0;
    const records: EgressRecord[] = [];
    const server = createServer((socket) =>
      socket.on("data", (b) => socket.write(b.toString().toUpperCase())),
    );
    await new Promise<void>((r) => server.listen(0, "::1", r));
    const port = (server.address() as { port: number }).port;
    const proxy = await startEgressProxy({
      ...defaults(records),
      ...(outward
        ? {
            outwardHosts: ["0:0:0:0:0:0:0:1"],
            approveOutward: async () => {
              asks++;
              return false;
            },
          }
        : { deny: ["::1"] }),
    });
    try {
      expect(
        await tunnel(proxy.socketPath, `[::1]:${port}`, "ithaca"),
        "CANONICAL_IPV6_NEVER_BYPASSES_HOST_POLICY",
      ).toContain("403");
      expect(asks).toBe(outward ? 1 : 0);
      expect(records[0]?.host, "IPV6_RECEIPTS_USE_CANONICAL_BARE_HOST").toBe("::1");
    } finally {
      proxy.stop();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

for (const approval of [false, true])
  test(`review6: tunnel chunks fence a withdrawn ${approval ? "card" : "recipient rule"}`, async () => {
    let bytes = 0,
      current = true,
      revision = "1",
      closed!: () => void;
    const upstreamClosed = new Promise<void>((r) => {
      closed = r;
    });
    const server = createServer((socket) => {
      socket.on("data", (b) => {
        bytes += b.length;
        socket.end();
      });
      socket.once("close", closed);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const proxy = await startEgressProxy({
      ...defaults([]),
      taint: {
        allow: [],
        tainted: () => true,
        contacted: () => false,
        recipient: () => !approval && current,
        approvalRevision: () => revision,
        approve: async () => approval,
      },
    });
    const client = connect(proxy.socketPath);
    client.on("error", () => {});
    const ended = new Promise<void>((r) => client.once("close", () => r()));
    try {
      const ready = new Promise<void>((r) =>
        client.once("data", (b) => {
          expect(b.toString()).toContain("200 Connection Established");
          r();
        }),
      );
      client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      await ready;
      current = false;
      revision = "2";
      client.write("ithaca");
      await ended;
      await upstreamClosed;
      expect(bytes, "TUNNEL_CHUNKS_NEVER_BYPASS_RECIPIENT_OR_CARD_FENCE").toBe(0);
    } finally {
      client.destroy();
      proxy.stop();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

test("review7: absent approvals never read approval history during a real HTTP exchange", async () => {
  let reads = 0;
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Ithaca") });
  const proxy = await startEgressProxy({
    ...defaults([]),
    taint: {
      allow: [],
      tainted: () => false,
      contacted: () => false,
      approvalRevision: () => {
        reads++;
        return "1";
      },
    },
  });
  try {
    expect((await get(proxy.socketPath, origin.url.href)).status).toBe(200);
    expect(reads, "ABSENT_APPROVAL_NEVER_READS_REVISION").toBe(0);
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});

for (const pinned of [false, true])
  test(`review9: absolute DNS authority survives ${pinned ? "checked resolution" : "unbound dialing"}`, async () => {
    const { Socket } = await import("node:net");
    const { spyOn } = await import("bun:test");
    const server = createServer((socket) =>
      socket.on("data", (b) => socket.write(b.toString().toUpperCase())),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const seen: string[] = [],
      records: EgressRecord[] = [];
    const original = Socket.prototype.connect;
    const spy = spyOn(Socket.prototype, "connect").mockImplementation(function (
      this: InstanceType<typeof Socket>,
      ...args: any[]
    ) {
      const values = Array.isArray(args[0]) ? args[0] : args,
        options = values[0];
      if (!pinned && options && typeof options === "object" && options.port === port) {
        seen.push(options.host);
        values[0] = { ...options, host: "127.0.0.1" };
        return Reflect.apply(original, this, args);
      }
      return Reflect.apply(original, this, args);
    });
    const proxy = await startEgressProxy({
      ...defaults(records),
      ...(pinned
        ? {
            destinations: {
              ports: [port],
              allowRanges: ["127.0.0.0/8"],
              lookup: async (host: string) => {
                seen.push(host);
                return [{ address: "127.0.0.1", family: 4 }];
              },
            },
          }
        : {}),
    });
    try {
      expect(await tunnel(proxy.socketPath, `ithaca.example.org.:${port}`, "ithaca")).toContain(
        "ITHACA",
      );
      expect(seen, "ABSOLUTE_DNS_AUTHORITY_NEVER_LOSES_ITS_DOT").toEqual(["ithaca.example.org."]);
      await recorded(records, 1);
      expect(records[0]?.host).toBe("ithaca.example.org");
    } finally {
      spy.mockRestore();
      proxy.stop();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

for (const over of [false, true])
  test(`review13: real HTTP end ${over ? "refuses one byte over" : "completes at"} the exact cap`, async () => {
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("Ithaca"),
    });
    const measured: EgressRecord[] = [],
      sample = await startEgressProxy({ ...defaults(measured), maxBytes: 4096 });
    try {
      await get(sample.socketPath, origin.url.href);
      await recorded(measured, 1);
      const cap = measured[0]!.bytes,
        records: EgressRecord[] = [];
      const proxy = await startEgressProxy({ ...defaults(records), maxBytes: cap - Number(over) });
      try {
        const result = await get(proxy.socketPath, origin.url.href).catch(() => null);
        await recorded(records, 1);
        if (over) {
          expect(result?.body).not.toBe("Ithaca");
          expect(records[0]).toMatchObject({ outcome: "denied", reason: "max_bytes_per_turn" });
        } else {
          expect(result, "HTTP_EXACT_CAP_END_COMPLETES").toEqual({ status: 200, body: "Ithaca" });
          expect(records[0]).toMatchObject({ outcome: "completed", bytes: cap });
        }
      } finally {
        proxy.stop();
      }
    } finally {
      sample.stop();
      origin.stop(true);
    }
  });

for (const over of [false, true])
  test(`review13: real tunnel close ${over ? "refuses one byte over" : "completes at"} the exact cap`, async () => {
    const payload = "Ithaca",
      records: EgressRecord[] = [];
    const origin = createServer((socket) => socket.end(payload));
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    const port = (origin.address() as { port: number }).port;
    const proxy = await startEgressProxy({
      ...defaults(records),
      maxBytes: Buffer.byteLength(payload) - Number(over),
    });
    const client = connect(proxy.socketPath);
    let text = "";
    try {
      await new Promise<void>((resolve, reject) => {
        client.on("error", reject);
        client.on("data", (bytes) => {
          text += bytes;
        });
        client.once("connect", () =>
          client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
        );
        client.once("end", () => client.end());
        client.once("close", () => resolve());
      });
      await recorded(records, 1);
      if (over) {
        expect(text).not.toContain(payload);
        expect(records[0]).toMatchObject({ outcome: "denied", reason: "max_bytes_per_turn" });
      } else {
        expect(text, "TUNNEL_EXACT_CAP_CLOSE_COMPLETES").toContain(payload);
        expect(records[0]).toMatchObject({ outcome: "completed", bytes: payload.length });
      }
    } finally {
      client.destroy();
      proxy.stop();
      await new Promise<void>((resolve) => origin.close(() => resolve()));
    }
  });

test("review14: oversized HTTP headers never publish a contacted-host grant", async () => {
  let dispatched = 0,
    hits = 0;
  const records: EgressRecord[] = [];
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 128,
    committed: () => {
      dispatched++;
    },
  });
  try {
    expect(
      (
        await get(proxy.socketPath, origin.url.href, "GET", undefined, {
          "x-odysseus": "x".repeat(1024),
        })
      ).status,
    ).toBe(403);
    expect(dispatched, "NO_CONTACTED_GRANT_BEFORE_HEADER_BUDGET_PASSES").toBe(0);
    expect(hits).toBe(0);
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});

for (const method of ["GET", "CONNECT"])
  test(`review14: initial recording loss is unavailable for ${method}`, async () => {
    const records: EgressRecord[] = [];
    const proxy = await startEgressProxy({
      ...defaults(records),
      admissionSafety: {
        read: () => ({
          evidenceRevision: "1",
          trustRevision: "1",
          authorityEpoch: "1",
          scope: "ithaca",
          policyHash: null,
          restricted: false,
          recordingAvailable: false,
          authorityCurrent: true,
        }),
        subscribe: () => () => {},
      },
    });
    try {
      const status =
        method === "GET"
          ? (await get(proxy.socketPath, "http://127.0.0.1:443/")).status
          : Number(
              /^HTTP\/1.1 (\d+)/.exec(await tunnel(proxy.socketPath, "127.0.0.1:443", ""))?.[1],
            );
      expect(status, "INITIAL_RECORDING_LOSS_USES_SAME_503_CLASS").toBe(503);
      expect(records[0]).toMatchObject({ outcome: "denied", reason: "egress_unavailable" });
    } finally {
      proxy.stop();
    }
  });

test("an unreadable snapshot after sibling settlement records unavailable and refuses before dispatch", async () => {
  const records: EgressRecord[] = [],
    waiting = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let unreadable = false,
    hits = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    admissionSafety: {
      read() {
        if (unreadable) throw new Error("The safety snapshot is unavailable");
        return {
          evidenceRevision: "1",
          trustRevision: "1",
          authorityEpoch: "1",
          scope: "ithaca",
          policyHash: null,
          restricted: true,
          recordingAvailable: false,
          recordingPending: true,
          operationRecordingAvailable: true,
          authorityCurrent: true,
        };
      },
      subscribe: () => () => {},
      *pendingRecording() {
        waiting.resolve();
        yield release.promise;
      },
    },
  });
  try {
    const reply = get(proxy.socketPath, origin.url.href);
    await Promise.race([waiting.promise, reply]);
    unreadable = true;
    release.resolve();
    const result = await reply;
    expect(records, "UNREADABLE_SETTLED_SNAPSHOT_RETAINS_RECORDING_CAUSE").toMatchObject([
      { dispatched: false, outcome: "denied", reason: "egress_unavailable" },
    ]);
    expect(result.status).toBe(503);
    expect(hits).toBe(0);
  } finally {
    release.resolve();
    proxy.stop();
    origin.stop(true);
  }
});

test("review14: charged preparation does not commit until final dispatch", async () => {
  let commits = 0;
  const records: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    committed: () => {
      commits++;
    },
  });
  try {
    const op = proxy.relayed("POST", new URL("http://127.0.0.1/"), new AbortController().signal);
    expect(await op.admit()).toBe(true);
    expect(op.charge(8)).toEqual({ ok: true });
    expect(commits, "CHARGING_IS_NOT_DISPATCH").toBe(0);
    op.finish("denied", "invalid_request");
    expect(records[0]).toMatchObject({ bytes: 8, dispatched: false });
    const sent = proxy.relayed("POST", new URL("http://127.0.0.1/"), new AbortController().signal);
    expect(await sent.admit()).toBe(true);
    expect(sent.charge(8)).toEqual({ ok: true });
    expect(sent.dispatch(() => {})).toEqual({ ok: true });
    expect(sent.dispatch(() => {})).toEqual({ ok: true });
    expect(commits).toBe(1);
    sent.finish("completed");
    expect(records[1]).toMatchObject({ dispatched: true });
  } finally {
    proxy.stop();
  }
});

test("review16: exhausted budget during approval cannot start an empty-head CONNECT", async () => {
  let entered!: () => void,
    release!: () => void,
    accepted = 0,
    commits = 0;
  const reached = new Promise<void>((r) => {
      entered = r;
    }),
    held = new Promise<void>((r) => {
      release = r;
    });
  const records: EgressRecord[] = [];
  const origin = createServer((s) => {
    accepted++;
    s.end();
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  const port = (origin.address() as { port: number }).port;
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 8,
    outwardHosts: ["127.0.0.1"],
    approveOutward: async () => {
      entered();
      await held;
      return true;
    },
    committed: (d) => {
      if (!d.inference) commits++;
    },
  });
  try {
    const pending = tunnel(proxy.socketPath, `127.0.0.1:${port}`, "");
    await reached;
    const other = proxy.inference(
      "POST",
      new URL("https://api.example.org/"),
      new AbortController().signal,
    );
    expect(await other.admit()).toBe(true);
    expect(other.dispatch(() => {})).toEqual({ ok: true });
    expect(other.charge(8)).toEqual({ ok: true });
    other.finish("completed");
    release();
    expect(await pending, "NEW_CONNECT_NEEDS_POSITIVE_REMAINING_BUDGET").toContain("403");
    expect(accepted).toBe(0);
    expect(commits).toBe(0);
  } finally {
    release();
    proxy.stop();
    await new Promise<void>((r) => origin.close(() => r()));
  }
});

test("review16: close during real CONNECT DNS wait never starts the admitted effect", async () => {
  let entered!: () => void,
    release!: () => void,
    effects = 0;
  const reached = new Promise<void>((r) => {
      entered = r;
    }),
    held = new Promise<void>((r) => {
      release = r;
    });
  const records: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    destinations: {
      ports: [443],
      allowRanges: ["127.0.0.0/8"],
      lookup: async () => {
        entered();
        await held;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    },
    admitted: async () => {
      effects++;
    },
  });
  const client = connect(proxy.socketPath);
  client.on("error", () => {});
  try {
    client.once("connect", () =>
      client.write("CONNECT ithaca.example.org:443 HTTP/1.1\r\nHost: ithaca.example.org\r\n\r\n"),
    );
    await reached;
    client.destroy();
    await recorded(records, 1);
    release();
    await Bun.sleep(20);
    expect(effects, "FINISHED_DNS_CONTINUATION_NEVER_CREATES_INPUT").toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "cancelled", dispatched: false });
  } finally {
    release();
    client.destroy();
    proxy.stop();
  }
});

for (const unavailable of [false, true])
  test(`review23: HTTP construction is behind final fence (unavailable ${unavailable})`, async () => {
    let current = true,
      accepted = 0,
      grants = 0;
    const records: EgressRecord[] = [];
    const origin = createServer((socket) => {
      accepted++;
      socket.end();
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const port = (origin.address() as { port: number }).port;
    const proxy = await startEgressProxy({
      ...defaults(records),
      preparing: () => {
        current = false;
      },
      committed: () => {
        grants++;
      },
      admissionSafety: {
        read: () => ({
          evidenceRevision: "1",
          trustRevision: "1",
          authorityEpoch: "1",
          scope: "ithaca",
          policyHash: null,
          restricted: false,
          recordingAvailable: unavailable ? current : true,
          authorityCurrent: unavailable ? true : current,
        }),
        subscribe: () => () => {},
      },
    });
    try {
      const answer = await get(proxy.socketPath, `http://127.0.0.1:${port}/`);
      expect(answer.status, "CONNECTION_CONSTRUCTION_REQUIRES_THE_FINAL_FENCE").toBe(
        unavailable ? 503 : 403,
      );
      expect(accepted, "REFUSED_HTTP_NEVER_OPENS_AN_UPSTREAM_SOCKET").toBe(0);
      expect(grants).toBe(0);
      expect(records[0]).toMatchObject({ dispatched: false, outcome: "denied" });
    } finally {
      proxy.stop();
      await new Promise<void>((r) => origin.close(() => r()));
    }
  });

test("review23: HTTP connection attempt is recorded while client body is pending", async () => {
  let entered!: () => void,
    grants = 0;
  const accepted = new Promise<void>((r) => {
    entered = r;
  });
  const sockets: import("node:net").Socket[] = [];
  const origin = createServer((s) => {
    sockets.push(s);
    s.on("error", () => {});
    entered();
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  const port = (origin.address() as { port: number }).port;
  const records: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    ...defaults(records),
    committed: () => {
      grants++;
    },
  });
  const client = request({
    socketPath: proxy.socketPath,
    path: `http://127.0.0.1:${port}/`,
    method: "POST",
    headers: { "content-length": "4" },
  });
  client.on("error", () => {});
  try {
    client.flushHeaders();
    await accepted;
    expect(grants, "CONNECTION_ATTEMPT_IS_ALREADY_A_DISPATCH_FACT").toBe(1);
    client.destroy();
    await recorded(records, 1);
    expect(records[0]).toMatchObject({ dispatched: true });
  } finally {
    client.destroy();
    proxy.stop();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => origin.close(() => r()));
  }
});

for (const opaque of [false, true])
  test(`review24: received ${opaque ? "CONNECT" : "HTTP"} overflow consumes remaining allowance`, async () => {
    const records: EgressRecord[] = [];
    const origin = createServer((socket) => {
      socket.on("error", () => {});
      if (opaque) socket.end("Ithaca ".repeat(2048));
      else
        socket.once("data", () =>
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 14336\r\n\r\n" + "Ithaca ".repeat(2048)),
        );
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const port = (origin.address() as { port: number }).port;
    const proxy = await startEgressProxy({ ...defaults(records), maxBytes: 4096 });
    try {
      if (opaque) await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "");
      else await get(proxy.socketPath, `http://127.0.0.1:${port}/`).catch(() => undefined);
      await recorded(records, 1);
      expect(proxy.remainingBytes(), "RECEIVED_PROXY_BYTES_CANNOT_LEAVE_LATER_ALLOWANCE").toBe(0);
      expect(records[0]).toMatchObject({ outcome: "denied", failureReason: "budget", bytes: 4096 });
    } finally {
      proxy.stop();
      await new Promise<void>((r) => origin.close(() => r()));
    }
  });

for (const opaque of [false, true])
  for (const synchronous of [false, true])
    test(`review25: proxy ${opaque ? "CONNECT" : "HTTP"} ${synchronous ? "sync throw" : "async refusal"} is 502`, async () => {
      const reserved = createServer();
      await new Promise<void>((r) => reserved.listen(0, "127.0.0.1", r));
      const port = (reserved.address() as { port: number }).port;
      await new Promise<void>((r) => reserved.close(() => r()));
      const records: EgressRecord[] = [];
      const proxy = await startEgressProxy(defaults(records));
      const originalHttp = nodeHttp.request,
        originalConnect = nodeNet.connect;
      const mocked = synchronous
        ? opaque
          ? spyOn(nodeNet, "connect").mockImplementation(((...args: unknown[]) => {
              if (
                typeof args[0] === "object" &&
                args[0] !== null &&
                "port" in args[0] &&
                Number(args[0].port) === port
              )
                throw new Error("Odysseus dial unavailable");
              return Reflect.apply(originalConnect, nodeNet, args);
            }) as typeof nodeNet.connect)
          : spyOn(nodeHttp, "request").mockImplementation(((
              ...args: Parameters<typeof nodeHttp.request>
            ) => {
              if (args[0] instanceof URL && Number(args[0].port) === port)
                throw new Error("Odysseus HTTP unavailable");
              return Reflect.apply(originalHttp, nodeHttp, args);
            }) as typeof nodeHttp.request)
        : undefined;
      try {
        const status = opaque
          ? Number(
              /^HTTP\/1.1 (\d+)/.exec(
                await tunnel(proxy.socketPath, `127.0.0.1:${port}`, "").catch(() => ""),
              )?.[1] ?? 0,
            )
          : (await get(proxy.socketPath, `http://127.0.0.1:${port}/`).catch(() => ({ status: 0 })))
              .status;
        expect(status, "PROXY_SYNC_AND_ASYNC_TRANSPORT_FAILURE_ARE_502").toBe(502);
        await recorded(records, 1);
        expect(records[0]).toMatchObject({
          outcome: "failed",
          reason: "upstream_unreachable",
          dispatched: !synchronous,
        });
      } finally {
        mocked?.mockRestore();
        proxy.stop();
      }
    });

for (const opaque of [false, true])
  test(`review27: failed ${opaque ? "CONNECT" : "HTTP"} construction grants no future recipient permission`, async () => {
    const origin = createServer();
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    const port = (origin.address() as { port: number }).port;
    const records: EgressRecord[] = [],
      contacted = new Set<string>();
    let tainted = false,
      cards = 0;
    const proxy = await startEgressProxy({
      ...defaults(records),
      committed: (d) => {
        contacted.add(d.host);
      },
      taint: {
        allow: [],
        tainted: () => tainted,
        contacted: (host) => contacted.has(host),
        approve: async () => {
          cards++;
          return false;
        },
      },
    });
    const originalHttp = nodeHttp.request,
      originalConnect = nodeNet.connect;
    const mocked = opaque
      ? spyOn(nodeNet, "connect").mockImplementation(((...args: unknown[]) => {
          if (
            typeof args[0] === "object" &&
            args[0] !== null &&
            "port" in args[0] &&
            Number(args[0].port) === port
          )
            throw new Error("Odysseus dial cannot start");
          return Reflect.apply(originalConnect, nodeNet, args);
        }) as typeof nodeNet.connect)
      : spyOn(nodeHttp, "request").mockImplementation(((
          ...args: Parameters<typeof nodeHttp.request>
        ) => {
          if (args[0] instanceof URL && Number(args[0].port) === port)
            throw new Error("Odysseus HTTP cannot start");
          return Reflect.apply(originalHttp, nodeHttp, args);
        }) as typeof nodeHttp.request);
    const attempt = async () =>
      opaque
        ? Number(
            /^HTTP\/1.1 (\d+)/.exec(await tunnel(proxy.socketPath, `127.0.0.1:${port}`, ""))?.[1] ??
              0,
          )
        : (await get(proxy.socketPath, `http://127.0.0.1:${port}/`)).status;
    try {
      expect(await attempt()).toBe(502);
      expect(contacted.size, "CONSTRUCTOR_THROW_NEVER_CREATES_CONTACTED_GRANT").toBe(0);
      expect(records[0]).toMatchObject({
        outcome: "failed",
        reason: "upstream_unreachable",
        dispatched: false,
      });
      tainted = true;
      expect(await attempt(), "LATER_RESTRICTED_REQUEST_STILL_NEEDS_NETWORK_CARD").toBe(403);
      expect(cards).toBe(1);
      expect(contacted.size).toBe(0);
    } finally {
      mocked.mockRestore();
      proxy.stop();
      await new Promise<void>((r) => origin.close(() => r()));
    }
  });

test("a superseded Network card reports a byte budget spent by a concurrent connection", async () => {
  const records: EgressRecord[] = [];
  const shown = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<"superseded">();
  const safety = {
    evidenceRevision: "one",
    trustRevision: "trust",
    authorityEpoch: "epoch",
    scope: "voyage",
    policyHash: null,
    restricted: true,
    recordingAvailable: true,
    authorityCurrent: true,
  };
  const proxy = await startEgressProxy({
    ...defaults(records),
    maxBytes: 8,
    admissionSafety: { read: () => ({ ...safety }), subscribe: () => () => {} },
    taint: {
      allow: [],
      tainted: () => true,
      contacted: () => false,
      approve: async () => {
        shown.resolve();
        return answer.promise;
      },
    },
  });
  const signal = new AbortController().signal;
  try {
    const pending = get(proxy.socketPath, "http://127.0.0.1/harbour");
    await Promise.race([
      shown.promise,
      pending.then(() => {
        throw new Error("Request ended before its approval card");
      }),
    ]);
    const concurrent = proxy.inference("POST", new URL("https://pylos.example/"), signal);
    expect(await concurrent.admit()).toBe(true);
    expect(concurrent.charge(8)).toEqual({ ok: true });
    concurrent.finish("completed");
    safety.evidenceRevision = "two";
    answer.resolve("superseded");
    expect((await pending).status).toBe(403);
    expect(records.at(-1)).toMatchObject({ reason: "max_bytes_per_turn", dispatched: false });
  } finally {
    answer.resolve("superseded");
    proxy.stop();
  }
});

// #4351: the proxy itself reads `recordingGap()` before any approval callback
// and again at dispatch for every card-approved kind, whatever the host's
// callback answers, and names each refusal `recording_gap`.
for (const kind of ["network", "outward"] as const)
  for (const when of ["before the card", "after the answer"] as const)
    test(`a recording gap ${when} refuses a ${kind} card-approved connection as recording_gap`, async () => {
      const records: EgressRecord[] = [];
      let gap = when === "before the card",
        asks = 0,
        hits = 0;
      const origin = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          hits++;
          return new Response("Ithaca");
        },
      });
      const approve = async () => {
        asks++;
        return true as const;
      };
      const proxy = await startEgressProxy({
        ...defaults(records),
        recordingGap: () => gap,
        // The answer is already in; the gap appears in the last step before dispatch.
        admitted: () => {
          if (when === "after the answer") gap = true;
        },
        ...(kind === "outward"
          ? { outwardHosts: ["127.0.0.1"], approveOutward: approve }
          : { taint: { allow: [], tainted: () => true, contacted: () => false, approve } }),
      });
      try {
        const response = await get(proxy.socketPath, origin.url.href);
        await recorded(records, 1);
        expect(response.status).toBe(403);
        expect(hits).toBe(0);
        expect(
          asks,
          when === "before the card"
            ? "GAP_RAISES_NO_CARD_WHATEVER_THE_HOST_ANSWERS"
            : "THE_CARD_WAS_ANSWERED",
        ).toBe(when === "before the card" ? 0 : 1);
        expect(
          records.at(-1),
          when === "before the card"
            ? "GAP_REFUSAL_IS_NAMED"
            : "GAP_AFTER_THE_ANSWER_REFUSES_AT_DISPATCH",
        ).toMatchObject({ outcome: "denied", reason: "recording_gap", dispatched: false });
      } finally {
        proxy.stop();
        origin.stop(true);
      }
    });
test("a recording gap leaves an outward destination that needs no card connected", async () => {
  const records: EgressRecord[] = [];
  let asks = 0,
    hits = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    recordingGap: () => true,
    outwardHosts: ["127.0.0.1"],
    outwardCovered: () => true,
    approveOutward: async () => {
      asks++;
      return true;
    },
  });
  try {
    expect(
      (await get(proxy.socketPath, origin.url.href)).status,
      "COVERED_OUTWARD_NEEDS_NO_CARD_AND_CONNECTS",
    ).toBe(200);
    expect(asks).toBe(0);
    expect(hits).toBe(1);
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
for (const gapped of [true, false])
  test(`covered outward traffic that loses its cover before dispatch is refused (${gapped ? "gapped: recording_gap" : "not gapped: a fresh decision"})`, async () => {
    const records: EgressRecord[] = [];
    let covered = true,
      asks = 0,
      hits = 0;
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return new Response("Ithaca");
      },
    });
    const proxy = await startEgressProxy({
      ...defaults(records),
      recordingGap: () => gapped,
      outwardHosts: ["127.0.0.1"],
      outwardCovered: () => covered,
      approveOutward: async () => {
        asks++;
        return true;
      },
      // The covering call ends in the last step before dispatch.
      admitted: () => {
        covered = false;
      },
    });
    try {
      expect(
        (await get(proxy.socketPath, origin.url.href)).status,
        "COVER_LOST_BEFORE_DISPATCH_NEVER_DISPATCHES",
      ).toBe(403);
      await recorded(records, 1);
      expect(hits).toBe(0);
      expect(asks).toBe(0);
      expect(records.at(-1), "COVER_LOST_BEFORE_DISPATCH_IS_REFUSED").toMatchObject({
        reason: gapped ? "recording_gap" : "safety_changed",
        dispatched: false,
      });
    } finally {
      proxy.stop();
      origin.stop(true);
    }
  });
// #4351: the gap and cover checks come before any card's evidence marker is read.
for (const kind of ["covered outward", "gapped Network card"] as const)
  test(`a throwing card marker reader leaves a ${kind} connection to its own rule`, async () => {
    const records: EgressRecord[] = [];
    let hits = 0;
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return new Response("Ithaca");
      },
    });
    const marker = () => {
      throw new Error("Odysseus marker unreadable");
    };
    const proxy = await startEgressProxy({
      ...defaults(records),
      recordingGap: () => kind === "gapped Network card",
      ...(kind === "covered outward"
        ? {
            outwardHosts: ["127.0.0.1"],
            outwardCovered: () => true,
            approveOutward: async () => true,
            taint: {
              allow: ["127.0.0.1"],
              tainted: () => true,
              contacted: () => false,
              approvalRevision: marker,
            },
          }
        : {
            taint: {
              allow: [],
              tainted: () => true,
              contacted: () => false,
              approvalRevision: marker,
              approve: async () => true,
            },
          }),
    });
    try {
      const status = (await get(proxy.socketPath, origin.url.href)).status;
      await recorded(records, 1);
      if (kind === "covered outward") {
        expect(status, "COVERED_OUTWARD_NEVER_READS_A_CARD_MARKER").toBe(200);
        expect(hits).toBe(1);
      } else {
        expect(records.at(-1), "GAP_REFUSAL_PRECEDES_THE_MARKER_READ").toMatchObject({
          reason: "recording_gap",
          dispatched: false,
        });
        expect(hits).toBe(0);
      }
    } finally {
      proxy.stop();
      origin.stop(true);
    }
  });
test("a gapped turn names the refusal when a standing rule is withdrawn before dispatch", async () => {
  const records: EgressRecord[] = [];
  let rule = true,
    hits = 0,
    asks = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    recordingGap: () => true,
    taint: {
      allow: [],
      tainted: () => true,
      contacted: () => false,
      approve: async () => {
        asks++;
        return true;
      },
      recipient: () =>
        rule
          ? {
              ruleId: "ithaca",
              policyHash: "a".repeat(64),
              trustRevision: "1",
              collectionRevision: "1",
              instance: "1",
            }
          : false,
    },
    // The rule is withdrawn in the last step before dispatch: the destination now needs a card.
    admitted: () => {
      rule = false;
    },
  });
  try {
    expect((await get(proxy.socketPath, origin.url.href)).status).toBe(403);
    await recorded(records, 1);
    expect(hits).toBe(0);
    expect(asks).toBe(0);
    expect(records.at(-1), "WITHDRAWN_RULE_ON_A_GAPPED_TURN_IS_A_GAP_REFUSAL").toMatchObject({
      reason: "recording_gap",
      dispatched: false,
    });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
test("a gapped turn names its refusal before a replacement card's snapshot is read", async () => {
  const records: EgressRecord[] = [];
  let narrowing = false,
    hits = 0;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response("Ithaca");
    },
  });
  const proxy = await startEgressProxy({
    ...defaults(records),
    recordingGap: () => true,
    // Admission reads pass; once narrowing starts, the snapshot read throws.
    admissionSafety: {
      read: () => {
        if (narrowing) throw new Error("Odysseus snapshot unreadable");
        return {
          scope: "voyage",
          evidenceRevision: "1",
          trustRevision: "0",
          authorityEpoch: "0",
          policyHash: null,
          authorityCurrent: true,
          restricted: false,
          recordingAvailable: true,
        };
      },
      subscribe: () => () => {},
    },
    taint: {
      allow: [],
      tainted: () => {
        narrowing = true;
        return true;
      },
      contacted: () => false,
      approve: async () => true,
    },
  });
  try {
    const response = await get(proxy.socketPath, origin.url.href);
    await recorded(records, 1);
    expect(response.status, "GAPPED_TURN_STAYS_403_WHEN_THE_SNAPSHOT_THROWS").toBe(403);
    expect(hits).toBe(0);
    expect(records.at(-1)).toMatchObject({ reason: "recording_gap", dispatched: false });
  } finally {
    proxy.stop();
    origin.stop(true);
  }
});
