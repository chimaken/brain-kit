import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { startInferenceRelay, startProviderRelay } from "@schlessera/brain-host-runtime/internal";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createSessionCatalog, type SessionCatalog } from "../src/ws/session-catalog";
import { makeBridge } from "../src/ws/bridge";
import { WsHost } from "../src/ws/host";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { makeFakeBackend } from "./helpers/fake-backend";
import { prepareTurnEgress } from "../src/brain/turn-egress";
import * as probe from "./fixtures/relay-binding-probe";
import type { AdmissionSafetySnapshot } from "../../ui-sdk/src/server/admission-safety";
import type { SqliteWriter } from "../src/db/write-worker";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";

for (const kind of ["inference", "provider"] as const)
  for (const releaseAt of [0, 2, 3])
    test(`${kind} joins own session binding at safety read ${releaseAt}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "odysseus-binding-probe-"));
      const db = createUiDb(join(root, "ui.db")),
        writer = openSqliteWriter(db),
        writes = createGovernanceWrites(db, writer);
      const store = createActivityStore(db, { writer: "odysseus" });
      const catalog = createSessionCatalog(() => db, undefined, undefined, {
        writer,
        governance: writes,
        pricing: { resolve: () => null },
        store,
      });
      const host = new WsHost({
        brainPath: root,
        catalog,
        registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
        isPrincipalAuthorized: () => true,
        activity: {
          store,
          stream: createActivityStream(store),
          governanceDb: db,
          governanceWrites: writes,
        },
      });
      const authorization = host.coordinator.openAuthorization({
        principalId: "odysseus",
        valid: true,
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
      const controller = new AbortController();
      const turn = {
        turnId: "voyage",
        requestId: "voyage-request",
        principalId: "odysseus",
        authorization,
        sessionId: null,
        startedAt: Date.now(),
        abortController: controller,
        queue: [],
      } as unknown as import("../src/ws/turns").RunningTurn;
      const channel = writer.channel(probe, undefined);
      await channel.ready;
      const gate = new Int32Array(new SharedArrayBuffer(4)),
        entered = new Int32Array(new SharedArrayBuffer(4)),
        done = new Int32Array(new SharedArrayBuffer(4));
      const release = () => {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
      };
      let held: Promise<unknown> | undefined,
        marked: Promise<unknown> | undefined,
        requests = 0;
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          requests++;
          return Response.json({ content: [] });
        },
      });
      let proxy: Awaited<ReturnType<typeof prepareTurnEgress>> | undefined;
      let relay:
        | ReturnType<typeof startInferenceRelay>
        | ReturnType<typeof startProviderRelay>
        | undefined;
      const samples: unknown[] = [];
      try {
        await writes.safetyBegin({
          turnId: "voyage",
          bindingId: crypto.randomUUID(),
          sessionId: null,
          principalId: "odysseus",
          backendId: "claude",
          at: 0,
        });
        await writes.safetyReady("voyage", "claude", 1);
        const bridge = await makeBridge(host, turn, {
          backendId: "claude",
          promptText: "Plan the return to Ithaca.",
        });
        const safety = bridge.admissionSafety!;
        const original = safety.read.bind(safety);
        safety.read = () => {
          if (samples.length + 1 === releaseAt) {
            release();
            expect(
              Atomics.wait(done, 0, 0, watchdogMs(5000)),
              "BINDING_WRITER_COMMITTED_WITHOUT_EVENT_LOOP_PROGRESS",
            ).not.toBe("timed-out");
          }
          const value = original();
          samples.push({ ...value });
          return value;
        };
        proxy = await prepareTurnEgress({
          policy: resolveGovernancePolicy({ schema_version: 1 }),
          bridge,
          controller,
          turnId: "voyage",
          sessionId: () => turn.sessionId,
          model: () => null,
          profile: "governed",
          origin: "interactive",
          governanceDb: db,
          governanceWrites: writes,
          record: (event) => writes.record(event),
        });
        held = channel.call("hold", gate, entered);
        if (Atomics.load(entered, 0) === 0)
          await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
        expect(Atomics.load(entered, 0)).toBe(1);
        bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
        marked = channel.call("committed", done);
        expect(turn.sessionId, "REAL_EMISSION_ANNOUNCES_SESSION_BEFORE_BINDING_COMMITS").toBe(
          "ithaca",
        );
        if (releaseAt === 0) {
          release();
          await catalog.settled!();
          await marked;
        }
        const enteredAdmission = Promise.withResolvers<void>();
        const observeOperation = (
          operation: ReturnType<NonNullable<typeof proxy>["inference"]>,
        ) => ({
          ...operation,
          admit() {
            enteredAdmission.resolve();
            return operation.admit();
          },
        });
        relay =
          kind === "inference"
            ? startInferenceRelay({
                upstream: upstream.url.origin,
                routes: ["/v1/messages"],
                credentials: { "x-api-key": "odysseus-offline-only-key" },
                egress: {
                  remainingBytes: () => proxy!.remainingBytes(),
                  inference: (...args) => observeOperation(proxy!.inference(...args)),
                },
              })
            : startProviderRelay({
                origins: new Map([["ODYSSEUS_RELAY_KEY", [upstream.url.origin]]]),
                credential: () => "odysseus-offline-only-key",
                egress: {
                  remainingBytes: () => proxy!.remainingBytes(),
                  relayed: (...args) => observeOperation(proxy!.relayed(...args)),
                },
              });
        const responsePending = new Promise<{ status: number; body: string }>((resolve, reject) => {
          const outgoing = request(
            {
              socketPath: relay!.socketPath,
              path: "/v1/messages",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-brain-provider": "anthropic",
                "x-brain-provider-key": "ODYSSEUS_RELAY_KEY",
                "x-brain-provider-origin": upstream.url.origin,
              },
            },
            (incoming) => {
              const chunks: Buffer[] = [];
              incoming.on("data", (chunk) => chunks.push(chunk));
              incoming.on("error", reject);
              incoming.on("end", () =>
                resolve({ status: incoming.statusCode!, body: Buffer.concat(chunks).toString() }),
              );
            },
          );
          outgoing.on("error", reject);
          outgoing.end(JSON.stringify({ model: "odysseus", messages: [] }));
        });
        await enteredAdmission.promise;
        // A fixed host waits before its first read. The baseline reaches the
        // controlled second/third read first, during the same microtask drain.
        await new Promise<void>((resolve) =>
          setImmediate(() => {
            release();
            resolve();
          }),
        );
        const response = await responsePending;
        await proxy.settled();
        const egress = db
          .query(
            "SELECT json_extract(payload,'$.outcome') outcome,json_extract(payload,'$.reason') reason FROM governance_events WHERE kind='egress_connection'",
          )
          .all();
        expect(response.status, "HEALTHY_OWN_BINDING_JOINS_BEFORE_INFERENCE_SNAPSHOT").toBe(200);
        expect(requests, "EXACTLY_ONE_PROVIDER_DISPATCH_AFTER_OWN_BINDING").toBe(1);
        expect(egress, "HEALTHY_BINDING_HAS_ONE_COMPLETED_EGRESS").toEqual([
          { outcome: "completed", reason: null },
        ]);
      } finally {
        release();
        await held?.catch(() => {});
        await marked?.catch(() => {});
        await relay?.stop();
        proxy?.stop();
        await proxy?.settled();
        upstream.stop(true);
        authorization.release();
        await catalog.settled!();
        host.close();
        await writer.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

/**
 * A worker's own proxied connection, not a relay (#3763): one turn's host, its
 * bridge and its turn proxy, with the catalog's writes optionally passing
 * through `stall`, which may hold one of them in this process.
 */
async function workerBindingFixture(
  stall?: (name: string, args: unknown[]) => Promise<void> | undefined,
  shape?: (catalog: SessionCatalog) => SessionCatalog,
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-binding-worker-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  const catalogWriter: SqliteWriter = !stall
    ? writer
    : {
        offloop: writer.offloop,
        idle: () => writer.idle(),
        close: () => writer.close(),
        channel(module, options, revive) {
          const real = writer.channel(module, options, revive);
          return {
            ...real,
            call(name, ...args) {
              const held = stall(name, args);
              return held ? held.then(() => real.call(name, ...args)) : real.call(name, ...args);
            },
          };
        },
      };
  const store = createActivityStore(db, { writer: "odysseus" });
  const created = createSessionCatalog(() => db, undefined, undefined, {
    writer: catalogWriter,
    governance: writes,
    pricing: { resolve: () => null },
    store,
  });
  const catalog = shape ? shape(created) : created;
  // Called by the turn's authority check. Read 0 means the connection is
  // waiting in its pre-snapshot settlement step, not in a safety read.
  const observed = {
    authorityChecks: 0,
    onFirstCheckBeforeAnyRead: undefined as (() => void) | undefined,
    reads: undefined as number | undefined,
  };
  const host = new WsHost({
    brainPath: root,
    catalog,
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
    isPrincipalAuthorized: () => {
      if (observed.reads === 0 && observed.onFirstCheckBeforeAnyRead) {
        const first = observed.onFirstCheckBeforeAnyRead;
        observed.onFirstCheckBeforeAnyRead = undefined;
        first();
      }
      return true;
    },
    activity: {
      store,
      stream: createActivityStream(store),
      governanceDb: db,
      governanceWrites: writes,
    },
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const controller = new AbortController();
  const turn = {
    turnId: "voyage",
    requestId: "voyage-request",
    principalId: "odysseus",
    authorization,
    sessionId: null,
    startedAt: Date.now(),
    abortController: controller,
    queue: [],
  } as unknown as import("../src/ws/turns").RunningTurn;
  const channel = writer.channel(probe, undefined);
  await channel.ready;
  let requests = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return new Response("Ithaca");
    },
  });
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("voyage", "claude", 1);
  const bridge = await makeBridge(host, turn, {
    backendId: "claude",
    promptText: "Check the harbour.",
  });
  const proxy = await prepareTurnEgress({
    policy: resolveGovernancePolicy({ schema_version: 1 }),
    bridge,
    controller,
    turnId: "voyage",
    sessionId: () => turn.sessionId,
    model: () => null,
    profile: "governed",
    origin: "interactive",
    governanceDb: db,
    governanceWrites: writes,
    record: (event) => writes.record(event),
  });
  /** A worker's curl through the turn proxy: an absolute-form HTTP request on its socket. */
  const curl = () =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: proxy.socketPath,
          path: `${upstream.url.origin}/harbour`,
          method: "GET",
          headers: { host: upstream.url.host },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk) => chunks.push(chunk));
          incoming.on("error", reject);
          incoming.on("end", () =>
            resolve({ status: incoming.statusCode!, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  const egress = () =>
    db
      .query(
        "SELECT json_extract(payload,'$.outcome') outcome,json_extract(payload,'$.reason') reason FROM governance_events WHERE kind='egress_connection'",
      )
      .all();
  const close = async () => {
    proxy.stop();
    await proxy.settled();
    upstream.stop(true);
    authorization.release();
    await created.settled!();
    host.close();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return {
    db,
    catalog,
    turn,
    bridge,
    proxy,
    channel,
    observed,
    curl,
    egress,
    requests: () => requests,
    close,
  };
}

// The new chat's binding commits while the connection is being admitted. Its
// first snapshot must already carry that binding, or the scope changes under
// it and the clean session's allowed request is refused as `safety_changed`.
for (const releaseAt of [0, 1, 2, 3])
  test(`a worker connection joins its own session binding at safety read ${releaseAt} (#3763)`, async () => {
    const f = await workerBindingFixture();
    const gate = new Int32Array(new SharedArrayBuffer(4)),
      entered = new Int32Array(new SharedArrayBuffer(4)),
      done = new Int32Array(new SharedArrayBuffer(4));
    const release = () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    };
    let held: Promise<unknown> | undefined, marked: Promise<unknown> | undefined;
    try {
      const safety = f.bridge.admissionSafety!,
        original = safety.read.bind(safety);
      // Counted from the connection's arrival: read 1 is its admission snapshot.
      safety.read = (...args) => {
        if (f.observed.reads !== undefined && ++f.observed.reads === releaseAt) {
          release();
          expect(
            Atomics.wait(done, 0, 0, watchdogMs(5000)),
            "BINDING_WRITER_COMMITTED_WITHOUT_EVENT_LOOP_PROGRESS",
          ).not.toBe("timed-out");
        }
        return original(...args);
      };
      held = f.channel.call("hold", gate, entered);
      if (Atomics.load(entered, 0) === 0)
        await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
      expect(Atomics.load(entered, 0)).toBe(1);
      f.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
      marked = f.channel.call("committed", done);
      expect(f.turn.sessionId, "REAL_EMISSION_ANNOUNCES_SESSION_BEFORE_BINDING_COMMITS").toBe(
        "ithaca",
      );
      if (releaseAt === 0) {
        release();
        await f.catalog.settled!();
        await marked;
      }
      // The barrier is the proxy's own: a host that settles first checks its
      // turn's authority before any safety read, and only then is the writer
      // released. A host that snapshots first reaches the controlled read.
      f.observed.onFirstCheckBeforeAnyRead = () => setImmediate(release);
      f.observed.reads = 0;
      const response = await f.curl();
      await f.proxy.settled();
      expect(
        { status: response.status, body: response.body, egress: f.egress() },
        "WORKER_CONNECTION_JOINS_OWN_BINDING_BEFORE_SNAPSHOT",
      ).toEqual({ status: 200, body: "Ithaca", egress: [{ outcome: "completed", reason: null }] });
      expect(f.requests(), "EXACTLY_ONE_UPSTREAM_REQUEST_AFTER_OWN_BINDING").toBe(1);
    } finally {
      release();
      await held?.catch(() => {});
      await marked?.catch(() => {});
      await f.close();
    }
  });

// The connection joins only its own turn's announced binding (#3763 r1): a
// catalog write another turn submits after it, and that stalls, is not part
// of it and never delays or refuses this connection.
test("a worker connection whose own binding committed does not wait for another turn's later catalog write (#3763)", async () => {
  const stalled = Promise.withResolvers<void>();
  const f = await workerBindingFixture((name, args) =>
    name === "upsertSession" && (args[0] as { id?: string }).id === "penelope-loom"
      ? stalled.promise
      : undefined,
  );
  try {
    f.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
    // Another turn's catalog write, submitted after this announcement, stalls.
    f.catalog.persistSessionStub("penelope-loom", "Weave the shroud.", null, "claude");
    // This turn's own binding commits: a marker after it on the same writer settles.
    const done = new Int32Array(new SharedArrayBuffer(4));
    await f.channel.call("committed", done);
    expect(
      f.db
        .query(
          "SELECT 1 n FROM safety_collections c JOIN safety_sessions s ON s.session_id=c.session_id WHERE c.turn_id='voyage' AND c.session_id='ithaca'",
        )
        .get(),
      "OWN_BINDING_COMMITTED",
    ).toEqual({ n: 1 });
    const response = await f.curl();
    await f.proxy.settled();
    expect(
      f.db.query("SELECT 1 FROM sessions WHERE id='penelope-loom'").get(),
      "OTHER_TURN_WRITE_STILL_STALLED",
    ).toBeNull();
    // The old catalog-wide wait followed the stalled write to its 10 s bound and refused (503).
    expect(
      { status: response.status, body: response.body, egress: f.egress() },
      "OTHER_TURN_STALL_NEVER_REFUSES_THIS_CONNECTION",
    ).toEqual({ status: 200, body: "Ithaca", egress: [{ outcome: "completed", reason: null }] });
  } finally {
    stalled.resolve();
    await f.close();
  }
});

// `submitted()` joins every catalog write submitted before it, a governance
// event included: a reader that awaits it then sees the event (#5115).
test("submitted() settles only after a governance event recorded through the catalog commits (#5115)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-catalog-submitted-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db, { writer: "odysseus" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    governance: writes,
    pricing: { resolve: () => null },
    store,
  });
  const channel = writer.channel(probe, undefined);
  await channel.ready;
  const gate = new Int32Array(new SharedArrayBuffer(4)),
    entered = new Int32Array(new SharedArrayBuffer(4));
  const release = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  let held: Promise<unknown> | undefined;
  try {
    // The writer is held, so nothing submitted below can commit before release.
    held = channel.call("hold", gate, entered);
    if (Atomics.load(entered, 0) === 0)
      await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
    expect(Atomics.load(entered, 0)).toBe(1);
    catalog.recordGovernanceEvent!({
      kind: "outward_action",
      turnId: "voyage",
      sessionId: null,
      actor: "interactive",
      model: null,
      profile: "governed",
      payload: {
        tool: "Bash",
        input: JSON.stringify({ command: "git push https://github.com/odysseus/voyage.git main" }),
        inputTruncated: false,
        action: "git_push",
        target: "github.com/odysseus/voyage.git",
        historyRewrite: false,
        tainted: false,
        decision: "policy_allowed",
        rule: { list: "outward.allow", index: 0, pattern: "^git push " },
      },
    });
    const submitted = catalog.submitted!();
    setImmediate(release);
    await submitted;
    expect(
      db.query("SELECT kind FROM governance_events WHERE turn_id='voyage'").all(),
      "SUBMITTED_JOINS_GOVERNANCE_EVENT",
    ).toEqual([{ kind: "outward_action" }]);
  } finally {
    release();
    await held?.catch(() => {});
    await catalog.settled!();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A governance write that answers on its own path before an earlier catalog
// write still held on the writer (here a recorder that refuses at once, as a
// full queue does) never makes `submitted()` report that earlier write as
// settled: the tail joins, it is not the latest only (#5115).
test("submitted() still waits for an earlier catalog write when a later governance write settles first (#5115)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-catalog-join-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  const store = createActivityStore(db, { writer: "odysseus" });
  const writes = createGovernanceWrites(db, writer);
  const answersFirst: typeof writes = {
    ...writes,
    record: async () => ({ id: 0, recorded: false }),
  };
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    governance: answersFirst,
    pricing: { resolve: () => null },
    store,
  });
  const channel = writer.channel(probe, undefined);
  await channel.ready;
  const gate = new Int32Array(new SharedArrayBuffer(4)),
    entered = new Int32Array(new SharedArrayBuffer(4));
  const release = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  let held: Promise<unknown> | undefined;
  try {
    held = channel.call("hold", gate, entered);
    if (Atomics.load(entered, 0) === 0)
      await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
    expect(Atomics.load(entered, 0)).toBe(1);
    catalog.persistSessionStub("ithaca", "Sail home.", null, "claude");
    catalog.recordGovernanceEvent!({
      kind: "outward_action",
      turnId: "voyage",
      sessionId: null,
      actor: "interactive",
      model: null,
      profile: "governed",
      payload: {
        tool: "Bash",
        input: JSON.stringify({ command: "git push https://github.com/odysseus/voyage.git main" }),
        inputTruncated: false,
        action: "git_push",
        target: "github.com/odysseus/voyage.git",
        historyRewrite: false,
        tainted: false,
        decision: "policy_allowed",
        rule: { list: "outward.allow", index: 0, pattern: "^git push " },
      },
    });
    const submitted = catalog.submitted!();
    setImmediate(release);
    await submitted;
    expect(
      db.query("SELECT id FROM sessions WHERE id='ithaca'").get(),
      "SUBMITTED_JOINS_EARLIER_CATALOG_WRITE",
    ).toEqual({ id: "ithaca" });
  } finally {
    release();
    await held?.catch(() => {});
    await catalog.settled!();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A governance event refused synchronously at capacity still starts its
// chat's failure write. That write is on the catalog tail, so `submitted()`
// waits for it, here with the writer held until after the call (#5115).
test("submitted() waits for the failure write a capacity-refused governance event starts (#5115)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-catalog-capacity-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',0,0)").run();
  const store = createActivityStore(db, { writer: "odysseus" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    governance: writes,
    pricing: { resolve: () => null },
    store,
  });
  const channel = writer.channel(probe, undefined);
  await channel.ready;
  const gate = new Int32Array(new SharedArrayBuffer(4)),
    entered = new Int32Array(new SharedArrayBuffer(4));
  const release = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  const taint = (key: string) => ({
    kind: "taint" as const,
    turnId: "voyage",
    sessionId: "ithaca",
    actor: "interactive" as const,
    model: null,
    profile: "governed" as const,
    dedupeKey: key,
    payload: { source: "web_fetch" as const, tool: "WebFetch", detail: null },
  });
  let held: Promise<unknown> | undefined;
  const queued: Promise<unknown>[] = [];
  try {
    await writes.safetyBegin({
      turnId: "voyage",
      bindingId: crypto.randomUUID(),
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: 0,
    });
    held = channel.call("hold", gate, entered);
    if (Atomics.load(entered, 0) === 0)
      await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
    expect(Atomics.load(entered, 0)).toBe(1);
    // The chat's pending queue is full, outside the catalog's own writes.
    for (let i = 0; i < 256; i++) {
      const write = writes.firstTaint(taint(`queued-${i}`));
      queued.push(write);
      void write.catch(() => {});
    }
    catalog.recordGovernanceEvent!(taint("overflow"));
    const submitted = catalog.submitted!();
    setImmediate(release);
    await submitted;
    expect(
      db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
      "SUBMITTED_JOINS_REFUSAL_FAILURE_WRITE",
    ).toEqual({ failure: "capacity" });
  } finally {
    release();
    await held?.catch(() => {});
    await Promise.allSettled(queued);
    await catalog.settled!();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A catalog with neither `submitted()` nor `settled()` gives the host nothing
// to wait on. On a host that records safety, admission still fails closed:
// the connection is refused until its turn's binding has committed (#5115).
test("a catalog with neither submitted() nor settled() admits a worker connection only once its binding has committed (#5115)", async () => {
  const f = await workerBindingFixture(undefined, (catalog) => ({
    ...catalog,
    submitted: undefined,
    settled: undefined,
  }));
  const gate = new Int32Array(new SharedArrayBuffer(4)),
    entered = new Int32Array(new SharedArrayBuffer(4)),
    done = new Int32Array(new SharedArrayBuffer(4));
  const release = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  let held: Promise<unknown> | undefined;
  try {
    held = f.channel.call("hold", gate, entered);
    if (Atomics.load(entered, 0) === 0)
      await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
    f.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
    const marked = f.channel.call("committed", done);
    const refused = await f.curl();
    expect(refused.status, "UNBOUND_TURN_IS_REFUSED_WITHOUT_A_CATALOG_WAIT").toBe(503);
    release();
    await marked;
    const admitted = await f.curl();
    await f.proxy.settled();
    expect({ status: admitted.status, egress: f.egress() }, "BOUND_TURN_IS_ADMITTED").toEqual({
      status: 200,
      egress: [
        { outcome: "denied", reason: "session_binding_unavailable" },
        { outcome: "completed", reason: null },
      ],
    });
  } finally {
    release();
    await held?.catch(() => {});
    await f.close();
  }
});

async function adverseFixture(kind: "inference" | "provider", finalWait = false) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-binding-adverse-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db, { writer: "odysseus" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    governance: writes,
    pricing: { resolve: () => null },
    store,
  });
  let authorized = true,
    requests = 0;
  const host = new WsHost({
    brainPath: root,
    catalog,
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
    isPrincipalAuthorized: () => authorized,
    activity: {
      store,
      stream: createActivityStream(store),
      governanceDb: db,
      governanceWrites: writes,
    },
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const controller = new AbortController();
  const turn = {
    turnId: "voyage",
    requestId: "voyage-request",
    principalId: "odysseus",
    authorization,
    sessionId: null,
    startedAt: Date.now(),
    abortController: controller,
    queue: [],
  } as unknown as import("../src/ws/turns").RunningTurn;
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("voyage", "claude", 1);
  await writes.safetyBegin({
    turnId: "other-voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("other-voyage", "claude", 1);
  const bridge = await makeBridge(host, turn, {
    backendId: "claude",
    promptText: "Plan the return to Ithaca.",
  });
  const reads: AdmissionSafetySnapshot[] = [],
    read = bridge.admissionSafety!.read.bind(bridge.admissionSafety);
  bridge.admissionSafety!.read = () => {
    const value = read();
    reads.push(value);
    return value;
  };
  const channel = writer.channel(probe, undefined);
  await channel.ready;
  const pending: Promise<unknown>[] = [],
    releases: (() => void)[] = [];
  const hold = async () => {
    const gate = new Int32Array(new SharedArrayBuffer(4)),
      entered = new Int32Array(new SharedArrayBuffer(4));
    const release = () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    };
    releases.push(release);
    const committed = channel.call("hold", gate, entered);
    pending.push(committed);
    void committed.catch(() => {});
    if (!Atomics.load(entered, 0)) await Atomics.waitAsync(entered, 0, 0, watchdogMs(5000)).value;
    expect(Atomics.load(entered, 0), "ADVERSE_FIXTURE_HOLDS_REAL_FULL_WRITER").toBe(1);
    return { release, committed };
  };
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return Response.json({ content: [] });
    },
  });
  const proxy = await prepareTurnEgress({
    policy: resolveGovernancePolicy({ schema_version: 1 }),
    bridge,
    controller,
    turnId: "voyage",
    sessionId: () => turn.sessionId,
    model: () => null,
    profile: "governed",
    origin: "interactive",
    governanceDb: db,
    governanceWrites: writes,
    record: (event) => writes.record(event),
  });
  const enteredAdmission = Promise.withResolvers<void>(),
    finalReached = Promise.withResolvers<void>(),
    releaseFinal = Promise.withResolvers<void>();
  const observeOperation = (operation: ReturnType<typeof proxy.inference>) => ({
    ...operation,
    admit() {
      enteredAdmission.resolve();
      return operation.admit();
    },
  });
  let providerAdmissions = 0;
  const relay =
    kind === "inference"
      ? startInferenceRelay({
          upstream: upstream.url.origin,
          routes: ["/v1/messages"],
          credentials: async () => {
            if (finalWait) {
              finalReached.resolve();
              await releaseFinal.promise;
            }
            return { "x-api-key": "odysseus-offline-only-key" };
          },
          egress: {
            remainingBytes: () => proxy!.remainingBytes(),
            inference: (...args) => observeOperation(proxy.inference(...args)),
          },
        })
      : startProviderRelay({
          origins: new Map([["ODYSSEUS_RELAY_KEY", [upstream.url.origin]]]),
          credential: () => "odysseus-offline-only-key",
          admit: async () => {
            if (++providerAdmissions === 2 && finalWait) {
              finalReached.resolve();
              await releaseFinal.promise;
            }
            return { allowed: true };
          },
          egress: {
            remainingBytes: () => proxy!.remainingBytes(),
            relayed: (...args) => observeOperation(proxy.relayed(...args)),
          },
        });
  return {
    db,
    writer,
    writes,
    turn,
    bridge,
    catalog,
    controller,
    reads,
    proxy,
    hold,
    host,
    enteredAdmission: enteredAdmission.promise,
    finalReached: finalReached.promise,
    releaseFinal: releaseFinal.resolve,
    revoke() {
      authorized = false;
    },
    requests: () => requests,
    track(work: Promise<unknown>) {
      pending.push(work);
      void work.catch(() => {});
    },
    announce() {
      bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
    },
    send() {
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const body = JSON.stringify({ model: "odysseus", messages: [] });
        const outgoing = request(
          {
            socketPath: relay.socketPath,
            path: "/v1/messages",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
              "x-brain-provider": "anthropic",
              "x-brain-provider-key": "ODYSSEUS_RELAY_KEY",
              "x-brain-provider-origin": upstream.url.origin,
            },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk) => chunks.push(chunk));
            incoming.on("error", reject);
            incoming.on("end", () =>
              resolve({ status: incoming.statusCode!, body: Buffer.concat(chunks).toString() }),
            );
          },
        );
        outgoing.on("error", reject);
        outgoing.end(body);
      });
    },
    async close() {
      for (const release of releases) release();
      releaseFinal.resolve();
      await Promise.allSettled(pending);
      await relay.stop();
      proxy.stop();
      await proxy.settled();
      upstream.stop(true);
      authorization.release();
      await catalog.settled!();
      host.close();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const kind of ["inference", "provider"] as const) {
  for (const mode of ["cancelled", "authority-revoked", "catalog-failed", "deadline"] as const) {
    test(`${kind} refuses ${mode} while its own announced binding is pending`, async () => {
      const f = await adverseFixture(kind),
        clock = Object.getOwnPropertyDescriptor(Date, "now")!,
        now = Date.now;
      try {
        if (mode === "catalog-failed")
          f.db.exec(
            "CREATE TRIGGER refuse_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'Odysseus catalog unavailable'); END",
          );
        const held = await f.hold();
        f.announce();
        const response = f.send();
        await f.enteredAdmission;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.reads, "NO_ADMISSION_SNAPSHOT_BEFORE_OWN_BINDING_SETTLES").toHaveLength(0);
        expect(f.requests()).toBe(0);
        if (mode === "cancelled") f.controller.abort();
        else if (mode === "authority-revoked") f.revoke();
        else if (mode === "deadline")
          Object.defineProperty(Date, "now", { ...clock, value: () => now() + 10001 });
        else held.release();
        const result = await response;
        // A revoked authority is403; an actually failed or unsettled binding stays503.
        expect(result.status, "FAILED_BINDING_NEVER_DISPATCHES").toBe(
          mode === "cancelled" ? 499 : mode === "authority-revoked" ? 403 : 503,
        );
        if (kind === "inference")
          expect(JSON.parse(result.body).error.message).toBe(
            mode === "cancelled"
              ? "Inference request cancelled"
              : "Inference network admission refused",
          );
        else
          expect(result.body).toContain(
            mode === "cancelled"
              ? "cancelled"
              : mode === "authority-revoked"
                ? "safety_changed"
                : "unavailable",
          );
        expect(f.requests(), "FAILED_BINDING_HAS_ZERO_PROVIDER_REQUESTS").toBe(0);
        expect(f.reads, "FAILED_BINDING_NEVER_MINTS_ADMISSION_AUTHORITY").toHaveLength(0);
      } finally {
        Object.defineProperty(Date, "now", clock);
        await f.close();
      }
    });
  }

  test(`${kind} refuses an independent input that stays pending past the admission deadline`, async () => {
    const f = await adverseFixture(kind);
    try {
      f.announce();
      await f.catalog.settled!();
      const held = await f.hold();
      f.track(
        f.writes.firstTaint({
          kind: "taint",
          turnId: "voyage",
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: null,
          payload: { source: "web_fetch", tool: "WebFetch", detail: "Odysseus harbour notice" },
        }),
      );
      expect(f.writes.recordingAvailable("voyage", "ithaca")).toBe(false);
      const result = await f.send();
      expect(result.status).toBe(403);
      if (kind === "inference")
        expect(JSON.parse(result.body).error.message).toBe("Inference network admission refused");
      else expect(result.body).toContain("safety");
      expect(f.requests(), "INDEPENDENT_PENDING_INPUT_NEVER_REACHES_PROVIDER").toBe(0);
      expect(f.reads.some((value) => !value.recordingAvailable)).toBe(true);
      held.release();
    } finally {
      await f.close();
    }
  });

  test(`${kind} resumes when independent evidence submitted at its final admission settles`, async () => {
    const f = await adverseFixture(kind, true);
    try {
      f.announce();
      await f.catalog.settled!();
      const response = f.send();
      await f.finalReached;
      const held = await f.hold();
      f.track(
        f.writes.firstTaint({
          kind: "taint",
          turnId: "voyage",
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: null,
          payload: { source: "web_fetch", tool: "WebFetch", detail: "Odysseus harbour notice" },
        }),
      );
      f.releaseFinal();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.requests()).toBe(0);
      held.release();
      expect((await response).status, "SETTLED_RELAY_DISPATCH").toBe(200);
      expect(f.requests()).toBe(1);
    } finally {
      await f.close();
    }
  });

  for (const mode of [
    "recording-loss",
    "own-recording-loss",
    "authority-revoked",
    "changed-scope",
  ] as const) {
    test(`${kind} preserves the final ${mode} fence after initial binding admission`, async () => {
      const f = await adverseFixture(kind, true);
      try {
        f.announce();
        await f.catalog.settled!();
        const response = f.send();
        await f.finalReached;
        expect(
          f.reads.length,
          "INITIAL_ADMISSION_SUCCEEDED_BEFORE_FINAL_WAIT",
        ).toBeGreaterThanOrEqual(3);
        expect(f.requests()).toBe(0);
        if (mode === "recording-loss") {
          // A loss with no collection cannot be attributed to one chat, so
          // it genuinely restricts the brain (#3812), including this turn.
          await f.writes.safetyFail("untracked-voyage");
          expect(f.writes.recordingStatus().latched, "SHARED_RECORDER_LOSS_IS_BRAIN_WIDE").toBe(
            true,
          );
          expect(f.writes.recordingAvailable("voyage", "ithaca")).toBe(false);
        } else if (mode === "own-recording-loss") {
          await f.writes.safetyFail("voyage");
          expect(f.writes.recordingStatus().latched, "OWN_CHAT_LOSS_DOES_NOT_LATCH_THE_BRAIN").toBe(
            false,
          );
          expect(f.writes.recordingAvailable("voyage", "ithaca")).toBe(false);
        } else if (mode === "authority-revoked") f.revoke();
        else {
          f.bridge.emit({ type: "session_info", sessionId: "troy", isNew: true });
          await f.catalog.settled!();
        }
        f.releaseFinal();
        expect((await response).status).toBe(mode === "own-recording-loss" ? 503 : 403);
        expect(f.requests(), "FINAL_SAFETY_CHANGE_NEVER_REACHES_PROVIDER").toBe(0);
        await f.proxy.settled();
        if (mode === "changed-scope") {
          // A contradictory backend announcement also makes its egress
          // attribution invalid. The existing recorder must stop the turn
          // rather than invent a binding for this terminal denial.
          expect(f.proxy.recordingFailure()).toBeDefined();
          expect(f.controller.signal.aborted).toBe(true);
        } else {
          const reason = mode === "own-recording-loss" ? "egress_unavailable" : "safety_changed";
          expect(
            f.db
              .query(
                "SELECT json_extract(payload,'$.reason') reason FROM governance_events WHERE kind='egress_connection'",
              )
              .all(),
          ).toEqual([{ reason }]);
        }
      } finally {
        await f.close();
      }
    });
  }

  test(`${kind} another chat's recording loss leaves admitted healthy dispatch usable`, async () => {
    const f = await adverseFixture(kind, true);
    try {
      f.announce();
      await f.catalog.settled!();
      const other: typeof f.turn = {
        ...f.turn,
        turnId: "other-voyage",
        requestId: "other-request",
        sessionId: null,
        abortController: new AbortController(),
        queue: [],
      };
      const peer = await makeBridge(f.host, other, {
        backendId: "claude",
        promptText: "Nestor checks the harbour.",
      });
      peer.emit({ type: "session_info", sessionId: "sparta", isNew: true });
      await f.catalog.settled!();
      expect(other.sessionId, "INDEPENDENT_CHAT_HAS_ITS_OWN_DURABLE_BINDING").toBe("sparta");
      expect(f.writes.safety("other-voyage", "sparta").restriction).toBe("normal");
      const response = f.send();
      await f.finalReached;
      expect(f.requests()).toBe(0);
      await f.writes.safetyFail("other-voyage");
      expect(f.writes.recordingStatus().latched, "OTHER_CHAT_LOSS_DOES_NOT_LATCH_THE_BRAIN").toBe(
        false,
      );
      expect(f.writes.safety("other-voyage", "sparta").restriction).toBe("restricted");
      expect(f.writes.recordingAvailable("other-voyage", "sparta")).toBe(false);
      expect(
        f.writes.recordingAvailable("voyage", "ithaca"),
        "HEALTHY_CHAT_KEEPS_ITS_RECORDER",
      ).toBe(true);
      f.releaseFinal();
      expect((await response).status, "OTHER_CHAT_LOSS_DOES_NOT_REFUSE_HEALTHY_DISPATCH").toBe(200);
      expect(f.requests(), "HEALTHY_CHAT_DISPATCHES_ONCE_WITHOUT_RETRY").toBe(1);
    } finally {
      await f.close();
    }
  });
}

for (const kind of ["inference", "provider"] as const)
  test(`${kind} own-binding deadline leaves another healthy turn usable`, async () => {
    const f = await adverseFixture(kind),
      clock = Object.getOwnPropertyDescriptor(Date, "now")!,
      now = Date.now;
    let peer: Awaited<ReturnType<typeof prepareTurnEgress>> | undefined;
    let relay:
      | ReturnType<typeof startInferenceRelay>
      | ReturnType<typeof startProviderRelay>
      | undefined;
    let requests = 0;
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return Response.json({ content: [] });
      },
    });
    try {
      const held = await f.hold();
      f.announce();
      const refused = f.send();
      await f.enteredAdmission;
      await new Promise<void>((resolve) => setImmediate(resolve));
      Object.defineProperty(Date, "now", { ...clock, value: () => now() + 10001 });
      expect((await refused).status, "OWN_BINDING_DEADLINE_REFUSES_ONLY_ITS_REQUEST").toBe(503);
      Object.defineProperty(Date, "now", clock);
      held.release();
      await held.committed;
      await f.catalog.settled!();
      await f.proxy.settled();
      const controller = new AbortController();
      const turn = {
        ...f.turn,
        turnId: "other-voyage",
        requestId: "pylos-request",
        sessionId: null,
        abortController: controller,
        queue: [],
      };
      const bridge = await makeBridge(f.host, turn, {
        backendId: "claude",
        promptText: "Nestor reads the harbour notice.",
      });
      bridge.emit({ type: "session_info", sessionId: "pylos", isNew: true });
      await f.catalog.settled!();
      peer = await prepareTurnEgress({
        policy: resolveGovernancePolicy({ schema_version: 1 }),
        bridge,
        controller,
        turnId: turn.turnId,
        sessionId: () => turn.sessionId,
        model: () => null,
        profile: "governed",
        origin: "interactive",
        governanceDb: f.db,
        governanceWrites: f.writes,
        record: (event) => f.writes.record(event),
      });
      relay =
        kind === "inference"
          ? startInferenceRelay({
              upstream: origin.url.origin,
              routes: ["/v1/messages"],
              credentials: { "x-api-key": "odysseus-offline-only-key" },
              egress: peer,
            })
          : startProviderRelay({
              origins: new Map([["ODYSSEUS_RELAY_KEY", [origin.url.origin]]]),
              credential: () => "odysseus-offline-only-key",
              egress: peer,
            });
      const status = await new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ model: "odysseus", messages: [] });
        const outgoing = request(
          {
            socketPath: relay!.socketPath,
            path: "/v1/messages",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
              "x-brain-provider": "anthropic",
              "x-brain-provider-key": "ODYSSEUS_RELAY_KEY",
              "x-brain-provider-origin": origin.url.origin,
            },
          },
          (incoming) => {
            incoming.resume();
            incoming.on("error", reject);
            incoming.on("end", () => resolve(incoming.statusCode!));
          },
        );
        outgoing.on("error", reject);
        outgoing.end(body);
      });
      expect(status, "OWN_BINDING_DEADLINE_DOES_NOT_LATCH_ANOTHER_TURN").toBe(200);
      expect(requests, "HEALTHY_PEER_DISPATCHES_ONCE_WITHOUT_RETRY").toBe(1);
      expect(f.requests(), "EXPIRED_REQUEST_WAS_NEVER_RETRIED").toBe(0);
    } finally {
      Object.defineProperty(Date, "now", clock);
      await relay?.stop();
      peer?.stop();
      await peer?.settled();
      origin.stop(true);
      await f.close();
    }
  });
