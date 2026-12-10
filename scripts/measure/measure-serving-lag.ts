// Measures how long the serving event loop of a real ui-server blocks, and on
// what, under HTTP, WebSocket and write-worker load with and without fsync
// contention on the database's filesystem (#5261).
//
// It boots `createApp` with the repository's keyless fixtures (fake brain CLI,
// scripted backend, offline native-storage fixture), serves it on loopback and
// runs three phases of `--seconds` each:
//
//   idle        the app serving with no clients: background pollers only;
//   load        a driver subprocess runs `--clients` WebSocket conversations
//               (each turn commits catalog, Activity and journal rows on the
//               write worker; each socket also watches the Activity index and
//               the inbox queue, which start their pollers) and, beside it,
//               a loop of HTTP reads and a draft save every 50 ms, plus a
//               100 ms `/api/health` prober;
//   load+fsync  the same under fsync contention: `--writers` subprocesses
//               each write `--fsync-mib` MiB and fsync it in a loop next to the
//               database (the `dd … conv=fsync` contention of
//               docs/decisions/sqlite-write-worker.md), and every write-worker
//               transaction that changed rows holds its turn `--commit-stall-ms`
//               longer after it commits.
//
// The stall is the simulation. A fast local disk absorbs the writers (a FULL
// commit stays well under a millisecond on NVMe), while the hosts that
// motivated the write worker measured 230-730 ms per commit under the same
// writers. The stall reproduces that commit time on any disk: it is preloaded
// into the write worker's thread only (a `Worker` `preload`), waits inside the
// worker's turn exactly where its fsync would, and so parks every app
// transaction that `takeTurns` makes wait. 0 turns it off. A side process
// times a real WAL `synchronous=FULL` commit next to the database every 50 ms
// in each phase (`fullCommitMs`), so a run states what the writers themselves
// did to the filesystem.
//
// Per phase it reports, for the main thread only:
//   - every `Atomics.wait` (the `takeTurns` write turn), merged into blocked
//     acquisitions, with p50/p95/max and the calling sites;
//   - event-loop lag: a 10 ms timer's drift, with percentiles and a
//     histogram. Not `monitorEventLoopDelay`: in Bun 1.4.4 disabling any one
//     monitor stops every other in the process, and the app enables and
//     disables its own for each turn (`delaySampler`,
//     packages/ui-server/src/activity/admission-load.ts);
//   - the synchronous work that overlapped each stall over 20 ms, by kind:
//     timer callbacks (by the site that scheduled them), SQLite statements and
//     transactions (by SQL), sync filesystem calls, HTTP handlers and
//     WebSocket messages; plus totals for every kind.
//
// All instrumentation lives here, installed before the app loads: it wraps
// `Atomics.wait`, the timer functions, `node:fs` *Sync functions and
// `bun:sqlite`'s Database methods on the main thread only, and adds the
// commit stall to the write worker. Nothing ships in the product. The write
// worker's own thread is otherwise not instrumented.
//
// Keyless and offline: no API key, loopback only. Run it inside the offline
// test container or directly:
//
//   bun scripts/measure/measure-serving-lag.ts [--seconds 20] [--clients 3] [--writers 3] \
//     [--fsync-mib 8] [--commit-stall-ms 250] [--dir <parent for the state directory>] \
//     [--out report.json]
//
// `--dir` chooses the filesystem under contention (default: the OS temp dir).
// The driver mode (`--driver <url>`) is internal.

import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const number = (name: string, fallback: number) => {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`--${name} must be a non-negative number`);
  return value;
};

const percentile = (sorted: readonly number[], p: number) =>
  sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
    : 0;
const ms = (value: number) => Math.round(value * 100) / 100;
const summary = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: ms(percentile(sorted, 50)),
    p95: ms(percentile(sorted, 95)),
    max: ms(sorted.at(-1) ?? 0),
  };
};

if (flag("driver")) await drive(flag("driver")!, number("seconds", 20), number("clients", 3));
else await measure();

// ---------------------------------------------------------------- driver

/** The load: runs in its own process so its client work never lands on the measured loop. */
async function drive(base: string, seconds: number, clients: number) {
  const { PROTOCOL_REV } = await import("@schlessera/brain-ui-sdk/protocol");
  const deadline = Date.now() + seconds * 1000;
  const latencies = new Map<string, number[]>();
  const statuses = new Map<string, Record<number, number>>();
  const record = (label: string, started: number, status: number) => {
    (latencies.get(label) ?? latencies.set(label, []).get(label)!).push(
      performance.now() - started,
    );
    const counts = statuses.get(label) ?? statuses.set(label, {}).get(label)!;
    counts[status] = (counts[status] ?? 0) + 1;
  };
  const origin = base;
  const call = async (label: string, path: string, init: RequestInit = {}) => {
    const started = performance.now();
    try {
      const response = await fetch(base + path, { ...init, headers: { origin, ...init.headers } });
      const body = await response.text();
      record(label, started, response.status);
      return { status: response.status, body };
    } catch {
      record(label, started, 0);
      return { status: 0, body: "" };
    }
  };
  const health = (async () => {
    while (Date.now() < deadline) {
      await call("GET /api/health", "/api/health");
      await Bun.sleep(100);
    }
  })();
  const conversation = async (client: number) => {
    const ws = new (WebSocket as unknown as {
      new (url: string, o: { headers: Record<string, string> }): WebSocket;
    })(base.replace(/^http/, "ws") + "/ws", { headers: { origin } });
    const waiters = new Set<(frame: { type: string; sessionId?: string }) => void>();
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data));
      for (const waiter of waiters) waiter(frame);
    });
    const next = (
      match: (frame: { type: string; sessionId?: string }) => boolean,
      timeoutMs: number,
    ) =>
      new Promise<{ type: string; sessionId?: string } | undefined>((done) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          done(undefined);
        }, timeoutMs);
        const waiter = (frame: { type: string; sessionId?: string }) => {
          if (match(frame)) {
            clearTimeout(timer);
            waiters.delete(waiter);
            done(frame);
          }
        };
        waiters.add(waiter);
      });
    const hello = next((frame) => frame.type === "server_hello", 10_000);
    await new Promise<void>((done, fail) => {
      ws.addEventListener("open", () => done());
      ws.addEventListener("error", () => fail(new Error("driver WebSocket failed")));
    });
    if (!(await hello)) throw new Error("driver: no server_hello");
    ws.send(JSON.stringify({ type: "client_hello", protocolRev: PROTOCOL_REV, capabilities: {} }));
    // A watching client: the Activity index (1.5 s poller) and the inbox queue (100 ms poller).
    ws.send(JSON.stringify({ type: "activity_subscribe", view: "index" }));
    ws.send(JSON.stringify({ type: "inbox_subscribe", view: "queue" }));
    // Each client owns one conversation: the scripted backend names it from
    // the prompt, so this client tells its frames from everyone else's.
    const own = `ogygia-${Date.now()}-${client}`;
    let sessionId: string | undefined,
      revision = 0,
      turn = 0;
    const draft = `odysseus-draft-${client}-${Date.now()}`;
    // Turns and HTTP run side by side, so reads keep arriving while the write
    // worker commits, which is when a read could wait for its turn.
    const turns = async () => {
      while (Date.now() < deadline) {
        const started = performance.now();
        const requestId = crypto.randomUUID();
        const done = next(
          (frame) =>
            (frame.type === "result" && frame.sessionId === own) ||
            (frame.type === "error" && (frame as { requestId?: string }).requestId === requestId),
          30_000,
        );
        ws.send(
          JSON.stringify({
            type: "chat_message",
            text: `[${own}] Log the crossing from Ogygia, entry ${++turn}.`,
            requestId,
            ...(sessionId ? { sessionId } : {}),
          }),
        );
        const frame = (await done) as
          | { type: string; sessionId?: string; code?: string }
          | undefined;
        if (frame?.type === "result") sessionId = own;
        // The session takes its next message as a new turn only once its
        // teardown has sent `status: idle`; before that it would queue it.
        const idle =
          frame?.type === "result" &&
          (await next(
            (f) =>
              f.type === "status" &&
              (f as { status?: string }).status === "idle" &&
              f.sessionId === sessionId,
            30_000,
          ));
        record(
          `WS turn ${frame ? (frame.type === "error" ? `error ${frame.code ?? ""}`.trim() : idle ? "idle" : "result, no idle") : "timeout"}`,
          started,
          idle ? 200 : 0,
        );
        // A refused turn is counted and retried after a pause, never in a tight loop.
        if (!idle) await Bun.sleep(250);
      }
    };
    const reads = async () => {
      while (Date.now() < deadline) {
        await call("GET /api/sessions", "/api/sessions");
        await call("GET /api/activity/runs", "/api/activity/runs");
        await call("GET /api/activity/inbox", "/api/activity/inbox");
        if (sessionId) await call("GET /api/sessions/:id", `/api/sessions/${sessionId}`);
        const saved = await call("PUT /api/drafts/:id", `/api/drafts/${draft}`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "if-match": String(revision),
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            sessionId: null,
            attachmentIds: [],
            fileIds: [],
            text: `Supplies for the raft, revision ${revision + 1}.`,
          }),
        });
        if (saved.status === 200)
          revision = (JSON.parse(saved.body) as { revision?: number }).revision ?? revision + 1;
        await call("GET /api/drafts", "/api/drafts");
        await Bun.sleep(50);
      }
    };
    await Promise.all([turns(), reads()]);
    ws.close();
  };
  await Promise.all([health, ...Array.from({ length: clients }, (_, i) => conversation(i))]);
  const report = Object.fromEntries(
    [...latencies].map(([label, values]) => [
      label,
      { ...summary(values), statuses: statuses.get(label) },
    ]),
  );
  process.stdout.write(JSON.stringify(report) + "\n");
}

// ---------------------------------------------------------------- measured process

type Kind = "atomics" | "timer" | "sqlite" | "transaction" | "fs" | "http" | "ws";
interface Span {
  start: number;
  end: number;
  kind: Kind;
  label: string;
}

async function measure() {
  const seconds = number("seconds", 20),
    clients = number("clients", 3),
    writers = number("writers", 3),
    fsyncMib = number("fsync-mib", 8),
    stallMs = number("commit-stall-ms", 250);
  const original = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    wait: Atomics.wait,
  };

  // Spans of 1 ms or more, kept for stall attribution; every span feeds totals.
  let spans: Span[] = [];
  let totals = new Map<
    string,
    { kind: Kind; label: string; durations: number[]; sites: Map<string, number> }
  >();
  let waits: Array<{ start: number; end: number; site: string }> = [];
  const stackOf = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    return stack;
  };
  // The nearest product frame outside the write-worker plumbing and this script.
  const site = (stack = stackOf()) => {
    for (const line of stack.split("\n").slice(1)) {
      const match = line.match(/at (?:(.*?) \()?(\/[^()]+?):(\d+):\d+\)?$/);
      if (
        !match ||
        /\/db\/write-worker\.ts|measure-serving-lag\.ts/.test(match[2]!) ||
        !/\/packages\/[^/]+\/src\//.test(match[2]!)
      )
        continue;
      return `${relative(root, match[2]!)}:${match[3]}${match[1] ? ` ${match[1]}` : ""}`;
    }
    // No product frame (an async continuation, or a runtime internal): name
    // the first frame outside this script instead.
    const first = stack
      .split("\n")
      .slice(1)
      .map((line) => line.trim().replace(/^at /, ""))
      .find((line) => !line.includes("measure-serving-lag.ts"));
    return `(no product frame: ${first ? first.replace(root + "/", "") : "none"})`;
  };
  const note = (kind: Kind, label: string, start: number, where?: string) => {
    const end = performance.now(),
      duration = end - start;
    const key = `${kind}\t${label}`;
    const total =
      totals.get(key) ??
      totals.set(key, { kind, label, durations: [], sites: new Map() }).get(key)!;
    total.durations.push(duration);
    if (duration >= 1) spans.push({ start, end, kind, label });
    // A call site for every slow call and for the first 20 of each label.
    const at = where ?? (duration >= 5 || total.durations.length <= 20 ? site() : undefined);
    if (at) total.sites.set(at, (total.sites.get(at) ?? 0) + 1);
  };

  // takeTurns' turn on this thread: each attempt to take it (a compareExchange
  // of FREE to APP on its two-slot turn), and each Atomics.wait it then makes.
  let turns = new Map<string, { taken: number; refused: number }>();
  // Set when takeTurns has just taken the turn, consumed by the SQLite call it
  // guards. Stacks cannot tell: JSC elides tail-call frames such as readSnapshot's.
  let turnTaken = false;
  const consumeTurn = () => {
    const taken = turnTaken;
    turnTaken = false;
    return taken ? " (turn)" : "";
  };
  const compareExchange = Atomics.compareExchange;
  Atomics.compareExchange = ((...args: unknown[]) => {
    const result = Reflect.apply(compareExchange, Atomics, args) as unknown;
    const [array, index, expected, replacement] = args;
    if (
      array instanceof Int32Array &&
      array.length === 2 &&
      index === 0 &&
      expected === 0 &&
      replacement === 1
    ) {
      const where = site(),
        entry = turns.get(where) ?? turns.set(where, { taken: 0, refused: 0 }).get(where)!;
      if (result === 0) {
        entry.taken++;
        turnTaken = true;
      } else entry.refused++;
    }
    return result;
  }) as typeof Atomics.compareExchange;
  Atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
    const start = performance.now();
    try {
      return Reflect.apply(original.wait, Atomics, args);
    } finally {
      waits.push({ start, end: performance.now(), site: site() });
    }
  }) as typeof Atomics.wait;

  // Timer callbacks, labelled by the product site that scheduled them.
  for (const name of ["setTimeout", "setInterval"] as const) {
    const schedule = globalThis[name] as (...args: unknown[]) => unknown;
    (globalThis as Record<string, unknown>)[name] = (callback: unknown, ...rest: unknown[]) => {
      if (typeof callback !== "function") return schedule(callback, ...rest);
      const where = site();
      const label = `${name} ${where}`;
      return schedule(
        function (this: unknown, ...args: unknown[]) {
          const start = performance.now();
          try {
            return Reflect.apply(callback, this, args);
          } finally {
            note("timer", label, start, where);
          }
        },
        ...rest,
      );
    };
  }

  // Synchronous filesystem calls.
  const fs = createRequire(import.meta.url)("node:fs") as Record<string, unknown>;
  for (const name of Object.keys(fs).filter(
    (key) => key.endsWith("Sync") && typeof fs[key] === "function",
  )) {
    const call = fs[name] as (...args: unknown[]) => unknown;
    fs[name] = function (this: unknown, ...args: unknown[]) {
      const start = performance.now();
      try {
        return Reflect.apply(call, this, args);
      } finally {
        note("fs", name, start);
      }
    };
  }

  // bun:sqlite on this thread: statements by SQL, outermost transactions by their kind.
  const { Database } = await import("bun:sqlite");
  const proto = Database.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const fileOf = (db: unknown) =>
    (db as { filename?: string }).filename?.split("/").at(-1) || ":memory:";
  const sqlLabel = (sql: unknown) => String(sql).replace(/\s+/g, " ").trim().slice(0, 90);
  const wrapped = new WeakSet<object>();
  for (const make of ["query", "prepare"] as const) {
    const create = proto[make]!;
    proto[make] = function (this: unknown, sql: unknown, ...rest: unknown[]) {
      const statement = Reflect.apply(create, this, [sql, ...rest]) as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      if (statement && !wrapped.has(statement)) {
        wrapped.add(statement);
        const label = `${fileOf(this)} ${sqlLabel(sql)}`;
        for (const step of ["run", "get", "all", "values"]) {
          const run = statement[step]!;
          Object.defineProperty(statement, step, {
            configurable: true,
            writable: true,
            value: (...args: unknown[]) => {
              const start = performance.now(),
                turn = consumeTurn();
              try {
                return Reflect.apply(run, statement, args);
              } finally {
                note("sqlite", label + turn, start);
              }
            },
          });
        }
      }
      return statement;
    };
  }
  for (const name of ["run", "exec"] as const) {
    const run = proto[name]!;
    proto[name] = function (this: unknown, sql: unknown, ...rest: unknown[]) {
      const start = performance.now(),
        turn = consumeTurn();
      try {
        return Reflect.apply(run, this, [sql, ...rest]);
      } finally {
        note("sqlite", `${fileOf(this)} ${sqlLabel(sql)}${turn}`, start);
      }
    };
  }
  const transaction = proto.transaction!;
  proto.transaction = function (this: { inTransaction: boolean }, body: unknown) {
    const modes = Reflect.apply(transaction, this, [body]) as Record<
      string,
      (...args: unknown[]) => unknown
    > &
      ((...args: unknown[]) => unknown);
    const timed =
      (mode: string, run: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) => {
        if (this.inTransaction) return run(...args);
        // "(turn)": takeTurns guarded it; readSnapshot (#5130) takes no turn.
        const start = performance.now(),
          turn = consumeTurn(),
          where = site();
        try {
          return run(...args);
        } finally {
          note("transaction", `${fileOf(this)} ${mode}${turn}`, start, where);
        }
      };
    return Object.assign(timed("default", modes), {
      deferred: timed("deferred", modes.deferred!),
      immediate: timed("immediate", modes.immediate!),
      exclusive: timed("exclusive", modes.exclusive!),
    });
  };

  // ---- the app, with the repository's keyless fixtures
  const { installFakeBrain } =
    await import("../../packages/ui-server/tests/helpers/fake-brain-cli.ts");
  const { createNativeAppFixture } =
    await import("../../packages/ui-server/tests/helpers/native-app-fixture.ts");
  const { testServerConfig } =
    await import("../../packages/ui-server/tests/helpers/test-config.ts");
  const { makeFakeBackend, resultFrame } =
    await import("../../packages/ui-server/tests/helpers/fake-backend.ts");
  const { createApp } = await import("../../packages/ui-server/src/app.ts");
  const { createStaticBackendRegistry } =
    await import("../../packages/ui-server/src/agent/backend.ts");
  const { createRecordingObservability } =
    await import("../../packages/ui-server/src/observability/index.ts");

  const parent = resolve(flag("dir") ?? tmpdir());
  mkdirSync(parent, { recursive: true });
  const state = mkdtempSync(join(parent, "serving-lag-"));
  const brainPath = join(state, "brain");
  mkdirSync(join(brainPath, "notes"), { recursive: true });
  writeFileSync(join(brainPath, "notes", "ogygia.md"), "# Ogygia\n\nOdysseus builds a raft.\n");
  installFakeBrain(brainPath, {
    body: `if (args[0] === "module" && args[1] === "list") console.log(JSON.stringify({enabled:[],available:[]}));
else if (args[0] === "stats") console.log(JSON.stringify({documents:1,embeddings:null}));
else console.log("[]");`,
  });
  const native = createNativeAppFixture(brainPath);

  // The simulated fsync: preloaded into the write worker's thread only. It
  // rereads the phase's stall from `stallFile` at most every 200 ms.
  const stallFile = join(state, "commit-stall-ms"),
    preload = join(state, "commit-stall.ts");
  writeFileSync(stallFile, "0");
  writeFileSync(
    preload,
    `import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
const pause = new Int32Array(new SharedArrayBuffer(4));
let stall = 0, read = 0;
const current = () => { const now = performance.now(); if (now - read > 200) { read = now; stall = Number(readFileSync(${JSON.stringify(stallFile)}, "utf8")) || 0; } return stall; };
const transaction = Database.prototype.transaction;
Database.prototype.transaction = function (body) {
  const db = this, modes = transaction.call(this, body);
  const changes = db.query("SELECT total_changes() AS n");
  const timed = run => (...args) => {
    if (db.inTransaction) return run(...args);
    const before = changes.get().n, value = run(...args);
    if (changes.get().n !== before && current() > 0) Atomics.wait(pause, 0, 0, current());
    return value;
  };
  return Object.assign(timed(modes), { deferred: timed(modes.deferred), immediate: timed(modes.immediate), exclusive: timed(modes.exclusive) });
};
`,
  );
  const BaseWorker = globalThis.Worker;
  globalThis.Worker = class extends BaseWorker {
    constructor(url: string | URL, options: WorkerOptions = {}) {
      super(
        url,
        String(url).includes("write-worker-thread")
          ? ({ ...options, preload: [preload] } as WorkerOptions)
          : options,
      );
    }
  } as typeof Worker;
  let sessions = 0;
  const backend = makeFakeBackend({
    id: "fixture",
    async startTurn(request) {
      const sessionId =
        request.sessionId ??
        request.prompt.match(/\[(ogygia-[\d-]+)\]/)?.[1] ??
        `ogygia-${++sessions}`;
      request.bridge.emit({ type: "session_info", sessionId, isNew: !request.sessionId });
      for (let i = 0; i < 8; i++) {
        request.bridge.emit({
          type: "text_delta",
          sessionId,
          text: `The raft holds, league ${i + 1}. `,
        });
        await Bun.sleep(2);
      }
      request.bridge.emit(resultFrame(sessionId));
    },
  });
  const app = await createApp({
    // One conversation per client, all running at once: the production default is 3.
    config: testServerConfig(
      { brain: brainPath, db: join(state, "ui.db") },
      { VOICE_PROVIDER: "webspeech", MAX_CONCURRENT_SESSIONS: String(clients), ...native.env },
    ),
    observability: createRecordingObservability(),
    registry: createStaticBackendRegistry([backend]),
  });
  await app.wsHost.scratchPrune?.();

  // HTTP and WebSocket handlers, synchronous part only.
  const route = (url: string) =>
    new URL(url).pathname.replace(
      /\/(ogygia-[\d-]+|odysseus-draft-[\d-]+|[0-9a-f-]{36})(?=\/|$)/g,
      "/:id",
    );
  const websocket = {
    ...app.websocket,
    message(ws: unknown, message: unknown) {
      const start = performance.now();
      let label = "message";
      try {
        label = String((JSON.parse(String(message)) as { type?: unknown }).type);
      } catch {
        /* binary or not JSON */
      }
      try {
        return Reflect.apply(app.websocket.message, app.websocket, [ws, message]);
      } finally {
        note("ws", label, start);
      }
    },
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    websocket: websocket as typeof app.websocket,
    fetch(request: Request, srv: Parameters<typeof app.fetch>[1]) {
      const start = performance.now();
      try {
        return app.fetch(request, srv);
      } finally {
        note("http", `${request.method} ${route(request.url)}`, start);
      }
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  // ---- lag sampling
  const interval = 10;
  let drift: number[] = [],
    stalls: Array<{ at: number; lag: number }> = [];
  let last = performance.now();
  const sampler = original.setInterval(() => {
    const now = performance.now(),
      lag = Math.max(0, now - last - interval);
    drift.push(lag);
    if (lag > 20) stalls.push({ at: now, lag });
    last = now;
  }, interval);

  const fsyncWriter = `const fs = require("node:fs"); const buf = Buffer.alloc(1 << 20, 7);
for (;;) { const fd = fs.openSync(process.env.FSYNC_PATH, "w"); for (let i = 0; i < ${fsyncMib}; i++) fs.writeSync(fd, buf); fs.fsyncSync(fd); fs.closeSync(fd); }`;
  // What a FULL commit costs on this filesystem right now: the contention the write worker sees.
  const commitProbe = `const { Database } = require("bun:sqlite"); const db = new Database(process.env.COMMIT_PATH, { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS t (v TEXT)");
const insert = db.query("INSERT INTO t VALUES (?)"); const times = [];
process.on("SIGTERM", () => { times.sort((a, b) => a - b); const at = p => times[Math.min(times.length - 1, Math.ceil(p / 100 * times.length) - 1)] ?? 0;
  const r = v => Math.round(v * 100) / 100; console.log(JSON.stringify({ count: times.length, p50: r(at(50)), p95: r(at(95)), max: r(times.at(-1) ?? 0) })); process.exit(0); });
const tick = () => { const t = performance.now(); insert.run("raft"); times.push(performance.now() - t); setTimeout(tick, 50); }; tick();`;
  const buckets = [1, 5, 10, 25, 50, 100, 250, 500, 1000, Infinity];
  const phases: Record<string, unknown> = {};
  for (const phase of ["idle", "load", "load+fsync"] as const) {
    const contention =
      phase === "load+fsync"
        ? Array.from({ length: writers }, (_, i) =>
            Bun.spawn([process.execPath, "-e", fsyncWriter], {
              env: { ...process.env, FSYNC_PATH: join(state, `fsync-${i}.bin`) },
              stdout: "ignore",
              stderr: "inherit",
            }),
          )
        : [];
    if (contention.length) await Bun.sleep(1000);
    spans = [];
    totals = new Map();
    waits = [];
    turns = new Map();
    drift = [];
    stalls = [];
    last = performance.now();
    writeFileSync(stallFile, String(phase === "load+fsync" ? stallMs : 0));
    const commits = Bun.spawn([process.execPath, "-e", commitProbe], {
      env: {
        ...process.env,
        COMMIT_PATH: join(state, `commit-probe-${phase.replace("+", "-")}.db`),
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const started = performance.now();
    let driver: Record<string, unknown> | null = null;
    if (phase === "idle") await Bun.sleep(seconds * 1000);
    else {
      const child = Bun.spawn(
        [
          process.execPath,
          import.meta.path,
          "--driver",
          base,
          "--seconds",
          String(seconds),
          "--clients",
          String(clients),
        ],
        { cwd: root, stdout: "pipe", stderr: "inherit" },
      );
      const output = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error(`driver exited ${child.exitCode}`);
      driver = JSON.parse(output.trim().split("\n").at(-1)!);
    }
    const elapsed = performance.now() - started;
    commits.kill("SIGTERM");
    const commitLatency = JSON.parse(
      (await new Response(commits.stdout).text()).trim() || "null",
    ) as unknown;
    for (const writer of contention) writer.kill();
    await Promise.all(contention.map((writer) => writer.exited));

    // Blocked acquisitions: consecutive 50 ms waits for one turn merge into one.
    const acquisitions: Array<{ ms: number; site: string }> = [];
    for (const wait of waits) {
      const previous = acquisitions.at(-1) as
        | { ms: number; site: string; end?: number }
        | undefined;
      if (previous && previous.site === wait.site && wait.start - (previous.end ?? 0) < 1) {
        previous.ms += wait.end - wait.start;
        previous.end = wait.end;
      } else
        acquisitions.push(
          Object.assign({ ms: wait.end - wait.start, site: wait.site }, { end: wait.end }),
        );
    }
    const bySite = new Map<string, number[]>();
    for (const acquisition of acquisitions)
      (
        bySite.get(acquisition.site) ?? bySite.set(acquisition.site, []).get(acquisition.site)!
      ).push(acquisition.ms);

    // Stall attribution: synchronous spans overlapping each stall window.
    const blame = new Map<string, { kind: Kind; label: string; ms: number; stalls: number }>();
    for (const stall of stalls) {
      const from = stall.at - interval - stall.lag;
      for (const span of spans) {
        const overlap = Math.min(span.end, stall.at) - Math.max(span.start, from);
        if (overlap <= 0) continue;
        const key = `${span.kind}\t${span.label}`;
        const entry =
          blame.get(key) ??
          blame.set(key, { kind: span.kind, label: span.label, ms: 0, stalls: 0 }).get(key)!;
        entry.ms += overlap;
        entry.stalls++;
      }
    }
    for (const wait of waits)
      for (const stall of stalls) {
        const overlap =
          Math.min(wait.end, stall.at) - Math.max(wait.start, stall.at - interval - stall.lag);
        if (overlap <= 0) continue;
        const key = `atomics\t${wait.site}`;
        const entry =
          blame.get(key) ??
          blame.set(key, { kind: "atomics", label: wait.site, ms: 0, stalls: 0 }).get(key)!;
        entry.ms += overlap;
        entry.stalls++;
      }
    const kinds: Kind[] = ["atomics", "timer", "sqlite", "transaction", "fs", "http", "ws"];
    const counts = buckets.map((upper, i) => ({
      upTo: upper === Infinity ? "more" : `${upper} ms`,
      samples: drift.filter((lag) => lag >= (buckets[i - 1] ?? 0) && lag < upper).length,
    }));
    phases[phase] = {
      seconds: ms(elapsed / 1000),
      takeTurns: {
        taken: [...turns.values()].reduce((sum, t) => sum + t.taken, 0),
        refused: [...turns.values()].reduce((sum, t) => sum + t.refused, 0),
        sites: [...turns]
          .map(([where, t]) => ({ site: where, ...t }))
          .sort((a, b) => b.taken - a.taken)
          .slice(0, 15),
      },
      atomicsWait: {
        calls: waits.length,
        totalMs: ms(waits.reduce((sum, wait) => sum + wait.end - wait.start, 0)),
        acquisitions: summary(acquisitions.map((a) => a.ms)),
        sites: [...bySite]
          .map(([where, values]) => ({
            site: where,
            ...summary(values),
            totalMs: ms(values.reduce((a, b) => a + b, 0)),
          }))
          .sort((a, b) => b.totalMs - a.totalMs)
          .slice(0, 15),
      },
      fullCommitMs: commitLatency,
      eventLoop: {
        timerDrift: { ...summary(drift), histogram: counts },
        stallsOver20ms: {
          count: stalls.length,
          totalMs: ms(stalls.reduce((sum, stall) => sum + stall.lag, 0)),
          max: ms(Math.max(0, ...stalls.map((s) => s.lag))),
        },
      },
      stallContributors: Object.fromEntries(
        kinds.map((kind) => [
          kind,
          [...blame.values()]
            .filter((e) => e.kind === kind)
            .sort((a, b) => b.ms - a.ms)
            .slice(0, 8)
            .map((e) => ({ label: e.label, overlapMs: ms(e.ms), stalls: e.stalls })),
        ]),
      ),
      syncTotals: Object.fromEntries(
        kinds
          .filter((kind) => kind !== "atomics")
          .map((kind) => [
            kind,
            [...totals.values()]
              .filter((t) => t.kind === kind)
              .map((t) => ({
                label: t.label,
                ...summary(t.durations),
                totalMs: ms(t.durations.reduce((a, b) => a + b, 0)),
                sites: [...t.sites]
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 3)
                  .map(([where, n]) => `${n}x ${where}`),
              }))
              .sort((a, b) => b.totalMs - a.totalMs)
              .slice(0, 10),
          ]),
      ),
      driver,
    };
    console.error(
      `[serving-lag] ${phase}: ${waits.length} Atomics.wait calls, drift p95 ${ms(
        percentile(
          [...drift].sort((a, b) => a - b),
          95,
        ),
      )} ms, ${stalls.length} stalls over 20 ms${driver ? `, driver ${JSON.stringify(Object.fromEntries(Object.entries(driver).map(([k, v]) => [k, (v as { count: number }).count])))}` : ""}`,
    );
  }
  clearInterval(sampler);
  const report = {
    tool: "scripts/measure/measure-serving-lag.ts",
    bun: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    options: {
      seconds,
      clients,
      writers,
      fsyncMib,
      commitStallMs: stallMs,
      filesystem: flag("dir") ? "--dir" : "os temp dir",
    },
    phases,
  };
  const out = flag("out");
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  // The stall ends before shutdown, so the writes still queued drain at disk speed.
  writeFileSync(stallFile, "0");
  server.stop(true);
  try {
    await app.close();
  } finally {
    await native.close();
    rmSync(state, { recursive: true, force: true });
  }
  process.exit(0);
}
