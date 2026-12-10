import {
  observationPrincipalTtlSeconds,
  traceObserverBootstrap,
  type ObservationTree,
} from "./observation-tree.js";
import { recordingCursors, recordedWindows } from "./observation-recording.js";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { seedServingDb } from "../../packages/ui-server/tests/helpers/serving-seed.ts";

const [source, dir, brain, socket, selectedBackend = "claude"] = process.argv.slice(2);
const dbPath = join(dir!, "ui.db");
const firstImportStartedAt = performance.now();
const { createApp } = await import(join(source!, "packages/ui-server/src/app.ts"));
const { resolveServerConfig } = await import(join(source!, "packages/ui-server/src/config/env.ts"));
const { createStaticBackendRegistry } = await import(
  join(source!, "packages/ui-server/src/agent/backend.ts")
);
const { createRecordingObservability } = await import(
  join(source!, "packages/ui-server/src/observability/index.ts")
);
const { createPrincipal } = await import(join(source!, "packages/ui-server/src/db/principals.ts"));
const { createPiBackend } = await import(join(source!, "packages/ui-backend-pi/src/backend.ts"));
const { startPiNativeInference } = await import("./pi-inference.js");
const { startClaudeNativeInference, claudeIthacaCells, CLAUDE_HOST_KEY, CLAUDE_PRODUCTION_MODEL } =
  await import("./claude-inference.js");
const { createClaudeBackend } = await import(
  join(source!, "packages/ui-backend-claude/src/backend.ts")
);
const { workerCommand } = await import(
  join(source!, "packages/host-runtime/src/server/worker-launcher.ts")
);
const { maintenanceLaunch } = await import(
  join(source!, "packages/host-runtime/src/server/maintenance-worker.ts")
);
const { googleCovers } = await import("./google-witness-expectation.js");
const SECRET = "odysseus-probe-cookie-secret-0123456789";
// #4206: the host's Google settings and the operator extra asking for them,
// set here because the test guard drops every inherited host-only name from
// this process's environment (the key stays in its environment block, where
// the parent started it); and the witness each actual worker runs. The
// settings file holds no secret: the key comes from this process's own spawn
// environment, under the proof's own name, which is then dropped.
const googleProof = JSON.parse(readFileSync(process.env.BRAIN_NATIVE_PROOF_GOOGLE!, "utf8")) as {
  env: Record<string, string>;
  keyNames: string[];
  witness: { files: Record<string, string>; digests: Record<string, string> };
  home: string;
  control: string;
};
const googleKey = process.env.BRAIN_NATIVE_PROOF_GOOGLE_KEY!;
delete process.env.BRAIN_NATIVE_PROOF_GOOGLE_KEY;
Object.assign(
  process.env,
  googleProof.env,
  Object.fromEntries(googleProof.keyNames.map((name) => [name, googleKey])),
);
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const googleWitnessProgram = readFileSync(
  join(import.meta.dir, "google-boundary-witness.py"),
  "utf8",
);
const googleCommand = (attempt: number) =>
  `BRAIN_WITNESS_CONTROL=${shellQuote(googleProof.control)} /usr/bin/python3 -I -S -c ${shellQuote(googleWitnessProgram)} ${shellQuote(JSON.stringify(googleProof.witness))} > .brain/google-witness-${attempt}.json`;
const event = (kind: string, data: object = {}) =>
  appendFileSync(
    join(dir!, "events.jsonl"),
    JSON.stringify({ kind, at: performance.now(), wallAt: Date.now(), ...data }) + "\n",
  );
event("first_import_complete", { elapsedMs: performance.now() - firstImportStartedAt });
// Observe real index completion, including guarded publication, without changing the call.
const { spyOn } = await import("bun:test");
const brainClients = await import(join(source!, "packages/ui-server/src/brain/client.ts"));
// The app keeps its host execution boundary private; capture the instance it
// creates so the receipt proof drives the production boundary.
const hostExecutions = await import(
  join(source!, "packages/ui-server/src/brain/host-execution.ts")
);
const createHostExecution = hostExecutions.createHostExecution;
let hostExecution: ReturnType<typeof createHostExecution> | undefined;
spyOn(hostExecutions, "createHostExecution").mockImplementation(
  (...args: Parameters<typeof createHostExecution>) =>
    (hostExecution = createHostExecution(...args)),
);
const createBrainClient = brainClients.createBrainClient;
let indexOrdinal = 0;
spyOn(brainClients, "createBrainClient").mockImplementation(
  (...args: Parameters<typeof createBrainClient>) => {
    const brainClient = createBrainClient(...args),
      index = brainClient.index.bind(brainClient);
    brainClient.index = async (...values: Parameters<typeof index>) => {
      const ordinal = ++indexOrdinal;
      event("automatic_index_started", { ordinal });
      try {
        const result = await index(...values);
        event("automatic_index_finished", { ordinal });
        return result;
      } catch (error) {
        event("automatic_index_failed", { ordinal, error: String(error) });
        throw error;
      }
    };
    return brainClient;
  },
);
// #2835: time every host apply at the bridge entry (journal idle wait included)
// and every index barrier, without changing either call.
const APPLY_TIMING = process.env.BRAIN_NATIVE_PROOF_APPLY_TIMING === "1";
if (APPLY_TIMING) {
  // #2848: how long admission takes to copy the turn's data tree and seed its index.
  const trees = await import(join(source!, "packages/ui-server/src/brain/turn-data-tree.ts"));
  const createTurnDataTree = trees.createTurnDataTree;
  // #2911: the tree's actual allocation on the managed volume, as Btrfs counts
  // it, once seeded and again when the turn closes it: total (a plain copy's
  // bytes), exclusive (allocated for this tree alone) and shared within it.
  const allocation = async (
    stage: string,
    tree: { mount?: { root: string }; index: string },
    masked: boolean,
  ) => {
    if (!tree.mount) return;
    // A masked turn's private index is outside the volume.
    const paths = masked ? [tree.mount.root] : [tree.mount.root, tree.index];
    await Bun.spawn(["sync", "-f", tree.mount.root], { stdout: "ignore", stderr: "ignore" }).exited;
    const run = Bun.spawn(["/usr/bin/btrfs", "filesystem", "du", "-s", "--raw", ...paths], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, errors, code] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    const rows = out
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => {
        const [total, exclusive, shared, ...name] = line.trim().split(/\s+/);
        return {
          path: name.join(" "),
          total: Number(total),
          exclusive: Number(exclusive),
          shared: Number(shared),
        };
      });
    event("turn_tree_allocation", { stage, masked, code, errors: errors.slice(-400), rows });
  };
  spyOn(trees, "createTurnDataTree").mockImplementation(
    async (...args: Parameters<typeof createTurnDataTree>) => {
      const start = performance.now();
      const tree = await createTurnDataTree(...args);
      const masked = Boolean((args[0] as { masks?: unknown }).masks);
      event("turn_tree_seed", {
        ms: performance.now() - start,
        masked,
        mounted: Boolean(tree.mount),
      });
      await allocation("seed", tree, masked);
      const close = tree.close;
      tree.close = async () => {
        await allocation("close", tree, masked);
        return close.call(tree);
      };
      return tree;
    },
  );
  const bridges = await import(join(source!, "packages/ui-server/src/ws/bridge.ts"));
  const makeBridge = bridges.makeBridge;
  spyOn(bridges, "makeBridge").mockImplementation(
    async (...args: Parameters<typeof makeBridge>) => {
      const bridge = await makeBridge(...args),
        apply = bridge.applyBrain,
        awaitIndex = bridge.awaitIndex;
      if (apply)
        bridge.applyBrain = async (input: any) => {
          const start = performance.now();
          const result = await apply(input);
          event("apply_timing", {
            operation: input.operation,
            path: input.path,
            ms: performance.now() - start,
            ok: result.ok,
            indexed: result.indexed,
            indexStatus: result.indexStatus ?? null,
          });
          return result;
        };
      if (awaitIndex)
        bridge.awaitIndex = async (name: string, input?: Record<string, unknown>) => {
          const start = performance.now();
          try {
            await awaitIndex(name, input);
            event("index_barrier", { name, ms: performance.now() - start, ok: true });
          } catch (error) {
            event("index_barrier", {
              name,
              ms: performance.now() - start,
              ok: false,
              error: String(error),
            });
            throw error;
          }
        };
      return bridge;
    },
  );
}
// #2834: time every tool frame and every journal observation, without changing either.
const OBSERVATION_TIMING = process.env.BRAIN_NATIVE_PROOF_OBSERVATION_TIMING === "1";
if (OBSERVATION_TIMING) {
  let openNativeStep:
    | { name: string; startedAt: number; endedAt: number | null; target?: string }
    | undefined;
  const captures = await import(
    join(source!, "packages/ui-server/src/brain/native-journal-capture.ts")
  );
  const createCapture = captures.createNativeJournalCapture;
  type TracedManager = {
    checkpoint(id: string, signal?: AbortSignal): unknown;
    delta(from: string, to: string, signal?: AbortSignal): unknown;
  };
  spyOn(captures, "createNativeJournalCapture").mockImplementation(
    (...args: Parameters<typeof createCapture>) => {
      const manager = args[0] as TracedManager;
      // #4419 G2: stamp the exact checkpoint/delta target onto the open journal trace step.
      const tracedManager = Object.assign(Object.create(manager), {
        checkpoint(id: string, signal?: AbortSignal) {
          if (openNativeStep?.name === "observe_checkpoint") openNativeStep.target = id;
          return manager.checkpoint(id, signal);
        },
        delta(from: string, to: string, signal?: AbortSignal) {
          if (openNativeStep?.name === "observe_delta") openNativeStep.target = `${from}:${to}`;
          return manager.delta(from, to, signal);
        },
      });
      const capture = createCapture(
        tracedManager,
        ...(args.slice(1) as [any, any?, any?, any?, any?]),
      );
      capture.initialize = traceObserverBootstrap(capture.initialize.bind(capture), (span) =>
        event("observer_bootstrap", span),
      );
      return capture;
    },
  );
  // #3355 retention backlog: while the test holds this file, the journal's own
  // clock reads 31 days earlier, so the turns it records end past retention.
  const journals = await import(join(source!, "packages/ui-server/src/brain/turn-journal.ts"));
  const createTurnJournal = journals.createTurnJournal,
    backdated = join(dir!, "journal-backdated");
  // #2915: every step of every held observation, on the clock the fixture's manager stamps its spans with.
  const clock = () => performance.timeOrigin + performance.now();
  const observationTrace =
    (db: Parameters<typeof recordingCursors>[0]) =>
    (traceKind: string, turnId: string | null, toolUseId?: string) => {
      const observations: ReturnType<typeof recordedWindows> = [];
      const steps: { name: string; startedAt: number; endedAt: number | null; target?: string }[] =
        [];
      return (name: string) => {
        const before = name === "observe_record" ? recordingCursors(db) : undefined;
        const step: { name: string; startedAt: number; endedAt: number | null; target?: string } = {
          name,
          startedAt: clock(),
          endedAt: null,
        };
        steps.push(step);
        if (name === "observe_checkpoint" || name === "observe_delta") openNativeStep = step;
        return () => {
          step.endedAt = clock();
          if (openNativeStep === step) openNativeStep = undefined;
          if (before)
            observations.push(...recordedWindows(db, before, step.startedAt, step.endedAt));
          if (name === "hold")
            event("observation_trace", {
              traceKind,
              turnId,
              toolUseId: toolUseId ?? null,
              steps,
              observations,
            });
        };
      };
    };
  spyOn(journals, "createTurnJournal").mockImplementation(
    (...args: Parameters<typeof createTurnJournal>) =>
      createTurnJournal(args[0], {
        ...(args[1] as object),
        now: () => Date.now() - (existsSync(backdated) ? 31 * 24 * 60 * 60 * 1000 : 0),
        observationTrace: observationTrace(args[0] as Parameters<typeof recordingCursors>[0]),
      }),
  );
  const bridges = await import(join(source!, "packages/ui-server/src/ws/bridge.ts"));
  const makeBridge = bridges.makeBridge;
  spyOn(bridges, "makeBridge").mockImplementation(
    async (...args: Parameters<typeof makeBridge>) => {
      const bridge = await makeBridge(...args),
        emit = bridge.emit;
      bridge.emit = (message: any) => {
        if (message.type === "tool_use_start" || message.type === "tool_result")
          event("timeline_frame", {
            frame: message.type,
            toolUseId: message.toolUseId,
            toolName: message.toolName ?? null,
            isError: message.isError ?? null,
            at: performance.now(),
          });
        return emit(message);
      };
      return bridge;
    },
  );
}
const ITHACA_CALLS = 20,
  ITHACA_DOC = "notes/voyage-0007.md";
const ithacaNote = (i: number) =>
  `---\ntype: note\ntitle: Ithaca timeline ${i}\nupdated: 2026-07-12\n---\nTelemachus writes ${i}.\n`;
const ithacaPath = (prefix: string, i: number) =>
  `notes/ithaca-${prefix}-${String(i).padStart(2, "0")}.md`;
/**
 * One fresh conversation per cell, so the request history stays short: the
 * cell's unmeasured setup calls, then 20 calls of its tool, one per request.
 * The reads after a writer or after `bash` run in the same worker as it.
 */
type Step = [name: string, input: object];
const ithacaCells = (): {
  label: string;
  setup: Step[];
  tool: string;
  input: (i: number) => object;
}[] => [
  { label: "read_file", setup: [], tool: "read_file", input: () => ({ path: ITHACA_DOC }) },
  {
    label: "brain_read_base",
    setup: [],
    tool: "brain_read_base",
    input: () => ({ path: ITHACA_DOC }),
  },
  {
    label: "query_activity",
    setup: [],
    tool: "query_activity",
    input: () => ({ scope: "recent" }),
  },
  { label: "inbox_list", setup: [], tool: "inbox_list", input: () => ({ view: "queue" }) },
  {
    label: "brain_search",
    setup: [],
    tool: "brain_search",
    input: () => ({ query: "Ithaca voyage", limit: 5 }),
  },
  {
    label: "write_file",
    setup: [],
    tool: "write_file",
    input: (i) => ({ path: ithacaPath("timeline", i), content: ithacaNote(i) }),
  },
  {
    label: "edit_file",
    setup: [],
    tool: "edit_file",
    input: (i) => ({ path: ithacaPath("timeline", i), old_string: "writes", new_string: "edits" }),
  },
  {
    label: "bash read",
    setup: [],
    tool: "bash",
    input: () => ({ command: `cat ${ITHACA_DOC} > /dev/null` }),
  },
  {
    label: "bash write",
    setup: [],
    tool: "bash",
    input: (i) => ({ command: `echo Penelope ${i} > ${ithacaPath("bash", i)}` }),
  },
  {
    label: "read_file after write_file",
    setup: [["write_file", { path: ithacaPath("after", 0), content: ithacaNote(0) }]],
    tool: "read_file",
    input: () => ({ path: ITHACA_DOC }),
  },
  {
    label: "read_file after bash",
    setup: [["bash", { command: `cat ${ITHACA_DOC} > /dev/null` }]],
    tool: "read_file",
    input: () => ({ path: ITHACA_DOC }),
  },
];
const ithacaSteps = () =>
  ithacaCells().map((cell) => ({
    label: cell.label,
    steps: [
      ...cell.setup.map(([name, input]): [string, object, string | null] => [name, input, null]),
      ...Array.from({ length: ITHACA_CALLS }, (_, i): [string, object, string | null] => [
        cell.tool,
        cell.input(i),
        cell.label,
      ]),
    ],
  }));
const SCHERIA_LOGS = 20;
const scheriaPath = (i: number) => `notes/scheria-log-${String(i).padStart(2, "0")}.md`;
const scheriaContent = (i: number) =>
  `---\ntype: note\ntitle: Scheria log ${i}\nupdated: 2026-07-12\n---\nNausicaa finds Odysseus on the Scheria shore, log ${i}.\n`;
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
let agentWorkerCount = 0;
const tracedSpawn = Bun.spawn;
Bun.spawn = ((...args: any[]) => {
  const argv = Array.isArray(args[0]) ? args[0] : args[0].cmd,
    start = performance.now(),
    child = Reflect.apply(tracedSpawn, Bun, args);
  const tail = argv.slice(-8);
  const options = Array.isArray(args[0]) ? args[1] : args[0];
  let workerAttempt: number | undefined;
  let workerBackend: string | undefined;
  if (options?.env?.BRAIN_WORKER_LAUNCH) {
    const launch = JSON.parse(options.env.BRAIN_WORKER_LAUNCH) as { command?: string[] };
    if (launch.command?.some((part) => part.endsWith("/ui-backend-pi/src/worker-entry.ts"))) {
      workerAttempt = ++agentWorkerCount;
      workerBackend = "pi";
      event("worker_start", { attempt: workerAttempt, pid: child.pid, backend: workerBackend });
    } else if (launch.command?.some((part) => part.endsWith("/claude"))) {
      workerAttempt = ++agentWorkerCount;
      workerBackend = "claude";
      event("worker_start", { attempt: workerAttempt, pid: child.pid, backend: workerBackend });
    }
  }
  event("app_spawn_start", {
    pid: child.pid,
    tail,
    kernelUid: Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))![1]),
  });
  void child.exited.then((code: number) => {
    event("app_spawn_end", { pid: child.pid, tail, code, elapsedMs: performance.now() - start });
    if (workerAttempt)
      event("worker_exit", {
        attempt: workerAttempt,
        code,
        pid: child.pid,
        backend: workerBackend,
      });
  });
  return child;
}) as typeof Bun.spawn;
const observability = createRecordingObservability();
const authorityProgram = readFileSync(join(import.meta.dir, "worker-authority.py"), "utf8");
const authorityCommand = `/usr/bin/python3 -I -S -c '${authorityProgram.replaceAll("'", "'\\''")}' ${process.getuid!()}`;
// A fixture origin each worker reaches through its turn proxy: one recorded connection per turn.
const egressOrigin = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    event("egress_origin_request", { path });
    return new Response(`Ithaca road ${path}`);
  },
});
// "localhost", not 127.0.0.1: only the proxy resolves it, whatever the worker exempts.
// Then the Google witness (#4206), in the same actual worker on both backends.
const egressCommand = (attempt: number) =>
  `/usr/bin/python3 -I -S -c 'import sys,urllib.request;sys.stdout.write(urllib.request.urlopen(sys.argv[1],timeout=5).read().decode())' http://localhost:${egressOrigin.port}/voyage-${attempt} > .brain/egress-${attempt}.txt && ${googleCommand(attempt)}`;
const inference =
  selectedBackend === "pi"
    ? startPiNativeInference(
        join(dir!, "pi"),
        event,
        authorityCommand,
        egressCommand,
        APPLY_TIMING
          ? { count: SCHERIA_LOGS, path: scheriaPath, content: scheriaContent, sha256 }
          : undefined,
        OBSERVATION_TIMING ? { cells: ithacaSteps() } : undefined,
      )
    : undefined;
const claudeInference =
  selectedBackend === "claude"
    ? startClaudeNativeInference({
        event,
        authorityCommand,
        egressCommand,
        timing: APPLY_TIMING
          ? { count: SCHERIA_LOGS, path: scheriaPath, content: scheriaContent, sha256 }
          : undefined,
        timeline: OBSERVATION_TIMING ? { cells: claudeIthacaCells(brain!) } : undefined,
      })
    : undefined;
if (inference) process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = inference.origin;
const CLAUDE_MCP = process.env.BRAIN_NATIVE_PROOF_CLAUDE_MCP === "stdio" ? "stdio" : "bridge";
const backend = inference
  ? createPiBackend({
      brainPath: brain!,
      model: inference.model,
      loadExtensions: false,
      log(level: string, message: string) {
        event("backend_log", { level, message });
      },
    })
  : createClaudeBackend({
      brainPath: brain,
      profiles: [
        {
          id: "odysseus-offline",
          label: "Odysseus offline",
          billing: "api",
          model: CLAUDE_PRODUCTION_MODEL,
          requiredEnvKeys: [],
          // A fictional key: on managed storage the host relay holds it, never the worker.
          buildEnv: () => ({
            PATH: "/usr/local/bin:/usr/bin:/bin",
            HOME: join(dir!, "home"),
            CLAUDE_CONFIG_DIR: join(dir!, "agent"),
            ANTHROPIC_API_KEY: CLAUDE_HOST_KEY,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            // #4420: legacy stdio comparison waits for `.mcp.json` startup before the first request,
            // matching `provider-request-shape-probe.ts` so stdio startup cost is measured deterministically.
            ...(CLAUDE_MCP === "stdio" ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
          }),
        },
      ],
      listSessionsFn: async () => [],
      getSessionMessagesFn: async () => [],
      log(level: string, message: string, attrs?: Record<string, unknown>) {
        event("backend_log", { level, message, ...(attrs ? { attrs } : {}) });
      },
    });
let app: any, server: any, googleReady: any;
/** A process's start time in clock ticks (`/proc/<pid>/stat` field 22): with the pid, its identity. */
const processStart = (pid: number) =>
  readFileSync(`/proc/${pid}/stat`, "utf8")
    .replace(/^.*\) /s, "")
    .split(" ")[19]!;
/** Whether this process's own environment block, as the kernel shows it, holds the token key. */
const environHoldsKey = () => readFileSync(`/proc/${process.pid}/environ`).includes(googleKey);
try {
  const treeSizes = process.env.BRAIN_NATIVE_PROOF_TREE
    ? (JSON.parse(process.env.BRAIN_NATIVE_PROOF_TREE) as ObservationTree)
    : undefined;
  const appCreateStartedAt = performance.now();
  app = await createApp({
    config: resolveServerConfig({
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "fixture-hash",
      COOKIE_SECRET: SECRET,
      HOST: "127.0.0.1",
      DB_PATH: dbPath,
      BRAIN_PATH: brain,
      NODE_ENV: "test",
      AGENT_BACKEND: selectedBackend,
      PI_CODING_AGENT_DIR: join(dir!, "pi"),
      BRAIN_UI_MODEL_DISCOVERY: "0",
      BRAIN_UI_PRICING_DISCOVERY: "0",
      BRAIN_UI_COASTLINE: "0",
      BRAIN_UI_TURN_TIMEOUT_MS: OBSERVATION_TIMING ? "900000" : "90000",
      BRAIN_UI_NATIVE_BRAIN_SOCKET: socket,
    }),
    registry: createStaticBackendRegistry([backend], selectedBackend),
    observability,
  });
  // #4414: emit immediately after createApp so app_create_complete measures createApp alone.
  event("app_create_complete", { elapsedMs: performance.now() - appCreateStartedAt });
  const { proveCodeChangeReceipts, shouldProveCodeChangeReceipts } =
    await import("./code-change-receipts.js");
  if (shouldProveCodeChangeReceipts(OBSERVATION_TIMING, treeSizes)) {
    await proveCodeChangeReceipts(
      { db: app.db, journal: app.wsHost.journal, execution: hostExecution },
      event,
    );
  }
  const { spyOn } = await import("bun:test");
  const workerSandbox = await import(
    join(source!, "packages/host-runtime/src/server/worker-sandbox.ts")
  );
  const scan = workerSandbox.scanForOutsideLinks;
  spyOn(workerSandbox, "scanForOutsideLinks").mockImplementation(
    (brain: string, path: string, limit?: number) => {
      if (brain === path) event("whole_brain_alias_scan");
      return scan(brain, path, limit);
    },
  );
  // Observe the actual final slot release, rather than guessing cleanup duration.
  const releaseSlot = app.wsHost.coordinator.running.delete.bind(app.wsHost.coordinator.running);
  app.wsHost.coordinator.running.delete = (turn: any) => {
    const released = releaseSlot(turn);
    event("session_slot_released", { sessionId: turn.sessionId, turnId: turn.turnId });
    return released;
  };
  // Timing wrappers call the original methods unchanged. No admission path is replaced.
  for (const [owner, method, label] of [
    [app.wsHost.governedTurns, "begin", "governed_begin"],
    [app.wsHost.journal, "begin", "journal_begin"],
    [app.wsHost.journal, "finish", "journal_finish"],
  ] as any[]) {
    const original = owner[method].bind(owner);
    owner[method] = (...args: any[]) => {
      const start = performance.now();
      event(`${label}_start`, { turnId: args[0] });
      try {
        const result = original(...args);
        if (result && typeof result.then === "function")
          return result.then(
            (value: any) => {
              if (label === "governed_begin" && value?.end) {
                const end = value.end.bind(value);
                value.end = async () => {
                  const began = performance.now();
                  event("governed_end_start");
                  try {
                    return await end();
                  } finally {
                    event("governed_end_end", { elapsedMs: performance.now() - began });
                  }
                };
              }
              event(`${label}_end`, {
                turnId: args[0],
                elapsedMs: performance.now() - start,
                ...(label === "governed_begin"
                  ? {
                      codeChanges: value?.sandbox?.codeChanges === true,
                      workspacesWritable:
                        value?.sandbox?.areas?.some(
                          (area: any) =>
                            area.name === "workspaces" && area.mount?.writable === true,
                        ) === true,
                    }
                  : {}),
              });
              return value;
            },
            (error: any) => {
              event(`${label}_error`, {
                turnId: args[0],
                elapsedMs: performance.now() - start,
                error: String(error),
              });
              throw error;
            },
          );
        event(`${label}_end`, { turnId: args[0], elapsedMs: performance.now() - start });
        return result;
      } catch (error) {
        event(`${label}_error`, {
          turnId: args[0],
          elapsedMs: performance.now() - start,
          error: String(error),
        });
        throw error;
      }
    };
  }
  if (OBSERVATION_TIMING) {
    const journal = app.wsHost.journal,
      observe = journal.observe.bind(journal),
      ended = journal.toolEnded?.bind(journal);
    journal.observe = async (...args: Parameters<typeof observe>) => {
      const start = performance.now();
      try {
        return await observe(...args);
      } finally {
        event("timeline_observe", { start, ms: performance.now() - start });
      }
    };
    // Every completed capture, periodic and scope-limit ones included, reports here once per active turn (#4419 G3: keep toolUseId).
    journal.onObservation?.((turnId: string, facts?: { observationToolUseId?: string }) =>
      event("timeline_capture", {
        turnId,
        toolUseId: facts?.observationToolUseId ?? null,
        at: performance.now(),
      }),
    );
    if (ended)
      journal.toolEnded = (turnId: string, toolUseId: string) => {
        const start = performance.now(),
          work = ended(turnId, toolUseId);
        void work
          .finally(() =>
            event("timeline_tool_ended", { toolUseId, start, ms: performance.now() - start }),
          )
          .catch(() => {});
        return work;
      };
    // An observation's hold freezes the turn's workers; the next request waits for the resume.
    const scope = app.wsHost.scope,
      workerStarted = scope.workerStarted.bind(scope);
    scope.workerStarted = (turnId: string, worker: any) => {
      const freeze = worker.freeze.bind(worker),
        resume = worker.resume.bind(worker);
      worker.freeze = () => {
        event("timeline_freeze", { at: performance.now() });
        return freeze();
      };
      worker.resume = () => {
        const answer = resume();
        event("timeline_resume", { at: performance.now() });
        return answer;
      };
      return workerStarted(turnId, worker);
    };
  }
  for (const [owner, method, label] of [
    [app.wsHost.governedTurns, "facts", "governed_facts"],
  ] as any[]) {
    if (!owner?.[method]) continue;
    const original = owner[method].bind(owner);
    owner[method] = (...args: any[]) => {
      const start = performance.now();
      event(label + "_start");
      try {
        const answer = original(...args);
        event(label + "_end", { elapsedMs: performance.now() - start });
        return answer;
      } catch (error) {
        event(label + "_error", { error: String(error), elapsedMs: performance.now() - start });
        throw error;
      }
    };
  }
  const replayBegin = app.wsHost.failureReplay.begin.bind(app.wsHost.failureReplay);
  app.wsHost.failureReplay.begin = async (...args: any[]) => {
    const answer = await replayBegin(...args),
      finish = answer.finish.bind(answer);
    answer.finish = async (...values: any[]) => {
      const start = performance.now();
      event("failure_replay_finish_start");
      try {
        return await finish(...values);
      } finally {
        event("failure_replay_finish_end", { elapsedMs: performance.now() - start });
      }
    };
    return answer;
  };
  // #4206: the host holds the token key in its environment and reads the
  // sealed token files; its identity (pid and start time) lets the parent
  // show no worker sees this process.
  const sha256 = (path: string) =>
    new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  googleReady = {
    host: {
      pid: process.pid,
      start: processStart(process.pid),
      environHoldsKey: environHoldsKey(),
      at: Date.now(),
    },
    // The control for every token file: the host reads each one, byte for byte, in this run.
    hostReads: Object.fromEntries(
      Object.entries(googleProof.witness.files).map(([name, path]) => [
        name,
        sha256(path) === googleProof.witness.digests[name],
      ]),
    ),
    masked: (app.wsHost.maintenance?.maskPaths ?? []).includes(googleProof.home),
    // What covers the home in each kind of worker, read from the launcher's own plan for the
    // masks this app hands it: an agent turn's sandbox and a credential-free maintenance command.
    cover: googleCovers(googleProof.home, realpathSync(brain!), app.wsHost.maintenance ?? {}, {
      workerCommand,
      maintenanceLaunch,
    }),
    status: await app.wsHost.google.status(),
  };
  const principal = seedServingDb(app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus admission",
      ttlSeconds: observationPrincipalTtlSeconds(OBSERVATION_TIMING, treeSizes, process.env),
    }),
  );
  let pathMatrix: Promise<unknown> | undefined;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request, server: any) {
      // Fixture-only endpoints; no product route or provider request is added.
      const pathname = new URL(request.url).pathname;
      if (claudeInference && pathname === "/__native_claude_provider_history") {
        return Response.json(claudeInference.capture());
      }
      if (OBSERVATION_TIMING && pathname === "/__native_observation_path_matrix") {
        const { observationPathMatrix } = await import("./observation-path-matrix.js");
        pathMatrix ??= observationPathMatrix(
          brain!,
          app.wsHost.journal,
          app.wsHost.governedTurns,
          event,
          app.wsHost.scope,
          principal.id,
          app.db,
        );
        const { observationMatrixResponse } = await import("./observation-hold.js");
        try {
          return await observationMatrixResponse(request, server, () => pathMatrix!);
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 500 });
        }
      }
      return app.fetch(request, server);
    },
    websocket: app.websocket,
  });
  // Published by rename: the parent polls for ready.json and then parses it.
  writeFileSync(
    join(dir!, "ready.json.tmp"),
    JSON.stringify({
      rootWarnings: observability.logs
        .find({ severity: "WARN" })
        .filter((log: any) => String(log.body).includes("runs as root"))
        .map((log: any) => String(log.body)),
      port: server.port,
      egressPort: egressOrigin.port,
      principalId: principal.id,
      pid: process.pid,
      secret: SECRET,
      dbBytes: statSync(dbPath).size,
      status: app.activity?.runtime?.snapshot?.(),
      google: googleReady,
    }),
  );
  renameSync(join(dir!, "ready.json.tmp"), join(dir!, "ready.json"));
  event("ready", { port: server.port });
  let closing = false;
  process.on("SIGTERM", async () => {
    if (closing) return;
    closing = true;
    // After the app has closed, so every worker, the last automatic index's
    // included, has ended: whether this host still holds the key.
    const hostClosed = () =>
      event("google_host_closed", {
        start: processStart(process.pid),
        environHoldsKey: environHoldsKey(),
      });
    try {
      server.stop(true);
      await pathMatrix;
      await app.close();
      hostClosed();
      inference?.close();
      claudeInference?.close();
      egressOrigin.stop(true);
      event("fixture_warnings", {
        messages: observability.logs
          .records()
          .map((log: any) => ({ severity: log.severityText, body: log.body })),
      });
      event("closed");
      process.exit(0);
    } catch (error) {
      event("close_error", { error: String(error) });
      process.exit(1);
    }
  });
} catch (error) {
  writeFileSync(join(dir!, "boot-error.txt"), String(error));
  console.error(error);
  process.exit(2);
}
