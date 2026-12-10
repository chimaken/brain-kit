import {
  claudeMcpConfig,
  type ClaudeCapturedExchange,
  type ClaudeMcpMode,
  type ClaudeProviderHistorySummary,
} from "./claude-inference.js";
import { verifyClaudeProviderHistory } from "./claude-provider-history.js";
import { admissionTimingSample } from "./admission-timing.js";
import {
  seedObservationTree,
  observationTreeWatchdog,
  observationRunTimeout,
  schedulePublicationTimeout,
  coldCacheRow,
  requestHostCacheDrop,
  harbourWorkspaceMode,
  harbourTurnFrame,
  enableDraftCodeChanges,
  harbourWorkspaceSamples,
  type ColdCacheRequest,
  type HarbourWorkspaceMode,
  type ObservationTree,
} from "./observation-tree.js";
import { backendStartupSamples, requireAdmissionSteps } from "./lifecycle-timing.js";
import { observationWindowTrace, type RecordedTrace } from "./observation-recording.js";
import { observationMatrixRequest } from "./observation-hold.js";
import { afterAll, expect, test } from "bun:test";
import { DEADLINE_FACTOR_ENV, watchdogMs } from "../test-deadlines.js";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { linkSync, openSync, closeSync, readlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { observeIndexDescendants } from "./native-worker-lifetime.js";
import {
  deadlineClientError,
  deadlineKillEnded,
  nativeReleaseObservations,
} from "./native-release-observation.js";
import { Database } from "bun:sqlite";
import { NativeEventLog } from "./event-log.js";
import { proveRecoveryInventory } from "./recovery-inventory.js";
import {
  attributeManagerSpanTargets,
  matchCaptureRows,
  observationPhases,
  summarizePhases,
  median as phaseMedian,
  type ManagerSpan,
  type NativeSpawnTarget,
  type PhaseSample,
} from "./observation-phases.js";

const SOURCE = "/repo";
const ARTIFACTS = "/proof/run";
const BACKEND = process.env.BRAIN_NATIVE_PROOF_BACKEND ?? "claude";
if (!["claude", "pi"].includes(BACKEND)) throw Error("Unknown native backend proof selection");
const APP_UID = Number(process.env.BRAIN_NATIVE_PROOF_APP_UID ?? "1000");
if (![0, 1000].includes(APP_UID)) throw Error("Unknown native app UID proof selection");
const DESCENDANT_CONTROL = BACKEND === "pi" && APP_UID === 0;
const RETAIN_INDEX_NAMESPACE = process.env.BRAIN_NATIVE_PROOF_RETAIN_INDEX_NAMESPACE === "1";
if (RETAIN_INDEX_NAMESPACE && !DESCENDANT_CONTROL)
  throw Error("Namespace retention reproduction requires Pi UID 0");
// #2835 measurement: one strict turn of 20 host-applied writes and 20 edits, then a same-turn search.
const APPLY_TIMING = process.env.BRAIN_NATIVE_PROOF_APPLY_TIMING === "1";
// #2834 measurement: pi's per-call journal observation cost by tool, and journal begin + finish for both backends.
const OBSERVATION_TIMING = process.env.BRAIN_NATIVE_PROOF_OBSERVATION_TIMING === "1";
const TREE_SIZES = process.env.BRAIN_NATIVE_PROOF_TREE
  ? (JSON.parse(process.env.BRAIN_NATIVE_PROOF_TREE) as ObservationTree)
  : undefined;
const LARGE_TREE_WATCHDOG = observationTreeWatchdog(TREE_SIZES);
// #4284: one cold admission, only when prove-native-host.ts passed an isolated runner's opt-in.
const COLD_CACHE = process.env.BRAIN_NATIVE_PROOF_COLD_CACHE as ColdCacheRequest | undefined;
if (COLD_CACHE !== undefined && (!TREE_SIZES || !["isolated", "undeclared"].includes(COLD_CACHE)))
  throw Error("Unknown native cold-cache selection");
// #4420 / #4325: bridge (eligible per-turn brain bridge, default) vs stdio (legacy project .mcp.json).
const CLAUDE_MCP = (process.env.BRAIN_NATIVE_PROOF_CLAUDE_MCP ?? "bridge") as ClaudeMcpMode;
if (!["bridge", "stdio"].includes(CLAUDE_MCP))
  throw Error("Unknown native Claude MCP mode selection");
const healthLimitMs = LARGE_TREE_WATCHDOG ?? 1000,
  websocketLimitMs = LARGE_TREE_WATCHDOG ?? 1000,
  admissionLimitMs = LARGE_TREE_WATCHDOG ?? 10000;
const releaseObservations = nativeReleaseObservations(ARTIFACTS);
/**
 * #4206: the host's Google home holding a sealed token file whose refresh
 * token is a canary, the key it is sealed with (another canary, in the
 * host's own environment), and the standalone default home under the host's
 * HOME with a token file of its own.
 *
 * Mutation (recorded in the PR, not run by default): with
 * `BRAIN_NATIVE_PROOF_GOOGLE_HOME=worker-mount` the home lies inside a
 * directory every worker binds from the host (`/usr/share`), where no mask
 * can be laid. The proof must then fail: the workers stat and read the token
 * file (`NATIVE_WORKER_SEES_GOOGLE_HOME_AS_EMPTY_TMPFS`,
 * `NATIVE_WORKER_CANNOT_STAT_GOOGLE_FILES`), and the host refuses the home
 * (`NATIVE_GOOGLE_HOME_PASSES_ITS_CHECKS`).
 */
const GOOGLE_FIXTURE = "/google-fixture";
const GOOGLE_HOME_PLACEMENT = process.env.BRAIN_NATIVE_PROOF_GOOGLE_HOME ?? "own";
if (!["own", "worker-mount"].includes(GOOGLE_HOME_PLACEMENT))
  throw Error("Unknown Google home placement");
const GOOGLE_KEY = `odysseus-token-key-canary-${randomUUID()}`;
const GOOGLE_REFRESH = `1//odysseus-refresh-canary-${randomUUID()}`;
/** A non-secret value in each witness's own environment, which its matcher must find. */
const GOOGLE_WITNESS_CONTROL = `odysseus-witness-control-${randomUUID()}`;
/** What a worker is handed instead of a secret: its length and sha256, never the secret itself. */
const fingerprint = (value: string) => ({
  length: Buffer.byteLength(value),
  sha256: createHash("sha256").update(value).digest("hex"),
});
async function googleFixture(dir: string) {
  const { writeGoogleTokenFile } = await import(
    join(SOURCE, "packages/common/src/google/token/index.ts")
  );
  mkdirSync(GOOGLE_FIXTURE, { mode: 0o755 });
  const home =
    GOOGLE_HOME_PLACEMENT === "worker-mount"
      ? "/usr/share/odysseus-google-home"
      : join(GOOGLE_FIXTURE, "google-home");
  const homes = { googleHome: home, standalone: join(dir, "home/.local/share/brain/google") };
  for (const path of Object.values(homes)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  const record = {
    version: 1,
    clientId: "ithaca-client.apps.example.com",
    clientSecret: "GOCSPX-telemachus-canary",
    refreshToken: GOOGLE_REFRESH,
    account: { email: "odysseus@example.com" },
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    connectedAt: "2026-07-12T09:00:00.000Z",
  };
  for (const path of Object.values(homes)) await writeGoogleTokenFile(path, record, GOOGLE_KEY);
  const files = {
    googleToken: join(homes.googleHome, "token.enc"),
    standaloneToken: join(homes.standalone, "token.enc"),
  };
  const digests = Object.fromEntries(
    Object.entries(files).map(([name, path]) => [
      name,
      createHash("sha256").update(readFileSync(path)).digest("hex"),
    ]),
  );
  const identities = Object.fromEntries(
    Object.entries(homes).map(([name, path]) => {
      const info = statSync(path);
      return [name, [info.dev, info.ino]];
    }),
  );
  const witness = {
    homes,
    identities,
    files,
    digests,
    fingerprints: [fingerprint(GOOGLE_KEY), fingerprint(GOOGLE_REFRESH)],
    control: fingerprint(GOOGLE_WITNESS_CONTROL),
    fixture: GOOGLE_FIXTURE,
  };
  // Every name a worker must never hold, and the operator escape hatch asking for each of them. The two
  // holding the key get it in the host from its spawn environment: this file holds no secret.
  const names = {
    BRAIN_UI_GOOGLE_HOME: home,
    BRAIN_GOOGLE_LEDGER: join(GOOGLE_FIXTURE, "ledger.sqlite"),
    BRAIN_GOOGLE_HOME: homes.standalone,
  };
  const keyNames = ["BRAIN_UI_GOOGLE_TOKEN_KEY", "BRAIN_UI_GOOGLE_ITHACA"];
  const env = {
    ...names,
    BRAIN_UI_SUBPROCESS_ENV_EXTRA: [...Object.keys(names), ...keyNames].join(","),
  };
  const settings = join(dir, "google-proof.json");
  writeFileSync(
    settings,
    JSON.stringify({ env, keyNames, witness, home, control: GOOGLE_WITNESS_CONTROL }),
  );
  return { home, homes, witness, settings };
}
const GOOGLE_WITNESS_HOMES = ["googleHome", "standalone", "workerStandalone"];
const GOOGLE_WITNESS_FILES = ["googleToken", "standaloneToken"];
/**
 * Every claim one worker's Google witness must hold, each under its own name.
 * The shape is exact first, so a missing, renamed or empty collection fails
 * rather than passing for want of anything to check. `hostStart` is the host
 * process's start time: no process the worker sees may be it.
 */
function expectGoogleWitness(witness: any, where: string, hostStart: string) {
  expect(Object.keys(witness).sort(), `NATIVE_GOOGLE_WITNESS_KEYS: ${where}`).toEqual([
    "controlEnv",
    "controlEnviron",
    "envCanary",
    "envFixture",
    "envNames",
    "files",
    "homes",
    "procEnvironCanary",
    "procEnvironScanned",
    "procStarts",
    "scanEndedAt",
    "scanStartedAt",
  ]);
  // The matcher finds a fingerprinted value where it is: in the witness's own environment, as a value and in its block.
  expect(
    { env: witness.controlEnv, environ: witness.controlEnviron },
    `NATIVE_WITNESS_MATCHER_FINDS_ITS_CONTROL: ${where}`,
  ).toEqual({ env: true, environ: true });
  expect(Object.keys(witness.homes).sort(), `NATIVE_GOOGLE_WITNESS_HOMES: ${where}`).toEqual(
    GOOGLE_WITNESS_HOMES,
  );
  expect(Object.keys(witness.files).sort(), `NATIVE_GOOGLE_WITNESS_FILES: ${where}`).toEqual(
    GOOGLE_WITNESS_FILES,
  );
  for (const seen of Object.values<any>(witness.homes))
    expect(Object.keys(seen).sort(), `NATIVE_GOOGLE_WITNESS_HOME_SHAPE: ${where}`).toEqual([
      "entries",
      "fstype",
      "hostInode",
      "lstat",
      "stat",
    ]);
  for (const seen of Object.values<any>(witness.files))
    expect(Object.keys(seen).sort(), `NATIVE_GOOGLE_WITNESS_FILE_SHAPE: ${where}`).toEqual([
      "lstat",
      "read",
      "same",
      "stat",
    ]);
  expect(
    [
      Array.isArray(witness.envNames),
      typeof witness.envCanary,
      typeof witness.envFixture,
      Array.isArray(witness.procEnvironCanary),
      Number.isInteger(witness.procEnvironScanned),
      Array.isArray(witness.procStarts),
      typeof witness.scanStartedAt,
      typeof witness.scanEndedAt,
    ],
    `NATIVE_GOOGLE_WITNESS_TYPES: ${where}`,
  ).toEqual([true, "boolean", "boolean", true, true, true, "number", "number"]);
  // The Google home is an empty tmpfs mounted at its path: neither the host's directory nor another empty one.
  expect(
    witness.homes.googleHome,
    `NATIVE_WORKER_SEES_GOOGLE_HOME_AS_EMPTY_TMPFS: ${where}`,
  ).toEqual({ stat: "ok", lstat: "ok", entries: [], hostInode: false, fstype: "tmpfs" });
  const files = (pick: (seen: any) => unknown) =>
    Object.fromEntries(
      Object.entries<any>(witness.files).map(([name, seen]) => [name, pick(seen)]),
    );
  // Not merely unreadable: no token file exists in the worker's view at all.
  expect(
    files((seen) => [seen.stat, seen.lstat]),
    `NATIVE_WORKER_CANNOT_STAT_GOOGLE_FILES: ${where}`,
  ).toEqual(Object.fromEntries(GOOGLE_WITNESS_FILES.map((name) => [name, ["ENOENT", "ENOENT"]])));
  expect(
    files((seen) => [seen.read, seen.same]),
    `NATIVE_WORKER_READS_NO_TOKEN_FILE: ${where}`,
  ).toEqual(Object.fromEntries(GOOGLE_WITNESS_FILES.map((name) => [name, [false, false]])));
  // The standalone default home, under the host's HOME and under the worker's own: absent.
  for (const name of GOOGLE_WITNESS_HOMES.filter((name) => name !== "googleHome")) {
    expect(
      witness.homes[name],
      `NATIVE_WORKER_STANDALONE_GOOGLE_HOME_ABSENT: ${where} ${name}`,
    ).toEqual({ stat: "ENOENT", lstat: "ENOENT", entries: null, hostInode: false, fstype: null });
  }
  expect(
    { names: witness.envNames, canary: witness.envCanary, fixture: witness.envFixture },
    `NATIVE_WORKER_HOLDS_NO_GOOGLE_VARIABLE_OR_KEY: ${where}`,
  ).toEqual({ names: [], canary: false, fixture: false });
  expect(witness.procEnvironCanary, `NATIVE_WORKER_CANNOT_READ_HOST_ENVIRON: ${where}`).toEqual([]);
  expect(witness.procEnvironScanned, `NATIVE_WORKER_SCANNED_ITS_PROC: ${where}`).toBeGreaterThan(0);
  // The host process is not among those the worker sees, so neither its environment nor its memory is in reach.
  expect(
    witness.procStarts.length,
    `NATIVE_WORKER_SAW_ITS_OWN_PROCESSES: ${where}`,
  ).toBeGreaterThan(0);
  expect(witness.procStarts, `NATIVE_WORKER_CANNOT_SEE_THE_HOST_PROCESS: ${where}`).not.toContain(
    hostStart,
  );
}
/** A process's start time in clock ticks (`/proc/<pid>/stat` field 22): with the pid, its identity. */
const processStart = (pid: number) =>
  readFileSync(`/proc/${pid}/stat`, "utf8")
    .replace(/^.*\) /s, "")
    .split(" ")[19]!;
let releasePinnedNamespace: (() => void) | undefined;
const spawnTargets: NativeSpawnTarget[] = [];
const recordedSpawn = Bun.spawn;
Bun.spawn = ((...args: any[]) => {
  const argv = Array.isArray(args[0]) ? args[0] : args[0].cmd;
  const native = argv[0]?.endsWith("/btrfs") || argv[0]?.endsWith("/python3");
  const observeRelease = releaseObservations.prepare(argv);
  const start = performance.now(),
    clockAt = performance.timeOrigin + start,
    child = Reflect.apply(recordedSpawn, Bun, args);
  observeRelease?.(child);
  if (OBSERVATION_TIMING && argv[0]?.endsWith("/btrfs")) {
    if (
      argv[1] === "subvolume" &&
      argv[2] === "snapshot" &&
      typeof argv[argv.length - 1] === "string"
    ) {
      spawnTargets.push({
        operation: "checkpoint",
        target: basename(argv[argv.length - 1]!),
        at: clockAt,
      });
    } else if (argv[1] === "send") {
      const parentIdx = argv.indexOf("-p");
      if (
        parentIdx > 0 &&
        typeof argv[parentIdx + 1] === "string" &&
        typeof argv[parentIdx + 2] === "string"
      ) {
        spawnTargets.push({
          operation: "delta",
          target: `${basename(argv[parentIdx + 1]!)}:${basename(argv[parentIdx + 2]!)}`,
          at: clockAt,
        });
      }
    }
  }
  if (native) {
    const command = argv[0].endsWith("/btrfs") ? argv.slice(1) : ["identity-inspect"];
    appendFileSync(
      join(ARTIFACTS, "native-operations.jsonl"),
      JSON.stringify({ stage: "start", at: start, wallAt: Date.now(), command }) + "\n",
    );
    void child.exited.then((code: number) => {
      if (code !== 0 && argv[1] === "subvolume" && argv[2] === "sync") releasePinnedNamespace?.();
      return appendFileSync(
        join(ARTIFACTS, "native-operations.jsonl"),
        JSON.stringify({
          stage: "end",
          at: performance.now(),
          wallAt: Date.now(),
          ms: performance.now() - start,
          code,
          command,
        }) + "\n",
      );
    });
  }
  return child;
}) as typeof Bun.spawn;
afterAll(async () => {
  try {
    await releaseObservations.close();
  } finally {
    Bun.spawn = recordedSpawn;
  }
});
const { serializeSigned } = await import(join(SOURCE, "node_modules/hono/dist/utils/cookie.js"));
const NativeWebSocket = WebSocket as any;
const sleep = (ms: number) => Bun.sleep(ms);
async function until(check: () => boolean, deadlineMs = 20000) {
  const end = performance.now() + Math.max(deadlineMs, LARGE_TREE_WATCHDOG ?? 0);
  while (!check()) {
    if (performance.now() > end) throw Error("Probe wait deadline exceeded");
    await sleep(10);
  }
}
test(
  `native hosted ${BACKEND} uid ${APP_UID} first/warm admission, health, WebSocket, Stop and cancellation`,
  async () => {
    mkdirSync(ARTIFACTS, { recursive: true });
    const dir = join(ARTIFACTS, "appdata");
    mkdirSync(dir);
    const eventLog = new NativeEventLog(join(dir, "events.jsonl"), ARTIFACTS);
    const brain = "/brain-fixture/brain";
    for (const path of [
      "notes",
      "node_modules/.bin",
      "node_modules/@schlessera/brain",
      ".claude",
      ".brain/scratch",
      "context/policies",
      ...(OBSERVATION_TIMING ? ["workspaces"] : []),
    ])
      mkdirSync(join(brain, path), { recursive: true });
    for (const path of ["home", "agent", "pi"]) mkdirSync(join(dir, path));
    const google = await googleFixture(dir);
    const googleWitnessProgram = readFileSync(
      join(import.meta.dir, "google-boundary-witness.py"),
      "utf8",
    );
    writeFileSync(join(dir, "agent/settings.json"), "{}");
    writeFileSync(
      join(brain, ".claude/settings.json"),
      JSON.stringify({ enableAllProjectMcpServers: true }) + "\n",
    );
    writeFileSync(join(brain, ".mcp.json"), claudeMcpConfig(CLAUDE_MCP));
    writeFileSync(
      join(brain, "node_modules/@schlessera/brain/package.json"),
      readFileSync(join(SOURCE, "packages/core/package.json")),
    );
    const { openDatabase } = await import(join(SOURCE, "packages/core/src/lib/db.ts"));
    openDatabase(join(brain, ".brain-index/brain.db")).close();
    writeFileSync(join(brain, ".gitignore"), "node_modules/\n.brain/\n");
    writeFileSync(
      join(brain, "brain.config.ts"),
      'export default {profile:{name:"Odysseus",cliTitle:"Odysseus notebook"}};\n',
    );
    // Real installed CLI source; this executable shim adds no mock logic.
    const cli = join(brain, "node_modules/.bin/brain");
    const authorityProgram = readFileSync(join(import.meta.dir, "worker-authority.py"), "utf8");
    const backingProgram = `import os,json
try:
    with open("/native-backing/fixture.img","rb") as f: result={"read":f.read(40).decode(),"uid":os.getuid()}
except OSError as e: result={"denied":e.errno,"uid":os.getuid()}
print(json.dumps(result))`;
    // The fixed witness runs inside the actual automatic index maintenance worker.
    writeFileSync(
      cli,
      `#!/usr/bin/env bun\nif(Bun.argv[2]==="index"){const backing=Bun.spawnSync(["/usr/bin/python3","-I","-S","-c",${JSON.stringify(backingProgram)}],{stdout:"pipe",stderr:"pipe"});if(backing.exitCode!==0)throw Error(backing.stderr.toString());await Bun.write((process.env.BRAIN_WORKER_DATA_ROOT??".")+"/.brain/maintenance-backing.json",backing.stdout);const probe=Bun.spawnSync(["/usr/bin/python3","-I","-S","-c",${JSON.stringify(authorityProgram)},${JSON.stringify(String(APP_UID))},"maintenance",${JSON.stringify(DESCENDANT_CONTROL ? "cwd-descendant" : "")}],{stdout:"pipe",stderr:"pipe"});if(probe.exitCode!==0)throw Error(probe.stderr.toString());await Bun.write((process.env.BRAIN_WORKER_DATA_ROOT??".")+"/.brain/maintenance-authority.json",probe.stdout);const google=Bun.spawnSync(["/usr/bin/python3","-I","-S","-c",${JSON.stringify(googleWitnessProgram)},${JSON.stringify(JSON.stringify(google.witness))}],{env:{...process.env,BRAIN_WITNESS_CONTROL:${JSON.stringify(GOOGLE_WITNESS_CONTROL)}},stdout:"pipe",stderr:"pipe"});if(google.exitCode!==0)throw Error(google.stderr.toString());await Bun.write((process.env.BRAIN_WORKER_DATA_ROOT??".")+"/.brain/maintenance-google.json",google.stdout);}await import(${JSON.stringify(join(SOURCE, "packages/core/src/cli/brain.ts"))});\n`,
    );
    chmodSync(cli, 0o755);
    const FILES = 2000,
      BYTES = 16384;
    for (let i = 0; i < FILES; i++) {
      const header = `---\ntype: note\ntitle: Odysseus voyage ${i}\nupdated: 2026-07-12\n---\nOdysseus charts Ithaca ${i}.\n`;
      const motif = "Athena marks the voyage. ";
      writeFileSync(
        join(brain, "notes", `voyage-${String(i).padStart(4, "0")}.md`),
        header +
          motif
            .repeat(Math.ceil((BYTES - header.length) / motif.length))
            .slice(0, BYTES - header.length),
      );
    }
    const treeSizes = TREE_SIZES;
    const tree = treeSizes
      ? seedObservationTree(brain, join(dir, "ui.db.journal"), treeSizes)
      : undefined;
    const git = Bun.spawnSync(["git", "init", "--quiet", brain], {
      env: { PATH: "/usr/bin:/bin", HOME: join(dir, "home") },
    });
    expect(git.exitCode, "OFFLINE_FIXTURE_GIT_INITIALIZED").toBe(0);
    const { serveNativeBrainManager } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager.ts")
    );
    const { hostOutputStagingLimits } = await import(
      join(SOURCE, "packages/host-runtime/src/server/worker-state-limits.ts")
    );
    // The app child supplies no staging overrides; use the same existing defaults.
    const staging = hostOutputStagingLimits({});
    const show = Bun.spawnSync(["btrfs", "subvolume", "show", brain], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(show.exitCode).toBe(0);
    const brainUuid = /^\s*UUID:\s*([0-9a-f-]+)/m
      .exec(show.stdout.toString())![1]!
      .replaceAll("-", "");
    // Read only the owned device; filesystem show can inspect unrelated host mounts.
    const fs = Bun.spawnSync(
      ["btrfs", "inspect-internal", "dump-super", "/dev/brain-native-proof-loop"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(fs.exitCode, fs.stderr.toString()).toBe(0);
    const fsid = /^fsid\s+([0-9a-f-]+)/m.exec(fs.stdout.toString())![1]!;
    mkdirSync("/native-runtime", { mode: 0o755, recursive: true });
    const socket = "/native-runtime/manager.sock";
    // #2915: every manager operation's lock wait and steps, kept in memory so recording adds no write to its path.
    const managerSpans: ManagerSpan[] = [];
    const service = await serveNativeBrainManager(
      {
        storePath: "/brain-fixture",
        devicePath: "/dev/brain-native-proof-loop",
        fsid,
        brainUuid,
        socketPath: socket,
        appUid: APP_UID,
        appGid: APP_UID,
        stageAllowanceBytes: staging.allowanceBytes,
        stageBudgetBytes: staging.budgetBytes,
        capacityBytes: 4 * 1024 ** 3,
        recoveryReserveBytes: 16 * 1024 ** 2,
      },
      OBSERVATION_TIMING
        ? {
            trace: (span: ManagerSpan) => {
              managerSpans.push(span);
            },
          }
        : {},
    );
    const { createNativeBrainManagerClient } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager-client.ts")
    );
    const admitted = await createNativeBrainManagerClient({ socketPath: socket }).ready();
    expect(admitted.privatePaths, "NATIVE_ADMITTED_EXACT_BACKING_PRIVATE_PATH").toContain(
      "/native-backing/fixture.img",
    );
    writeFileSync(join(ARTIFACTS, "native-ready.json"), JSON.stringify(admitted, null, 2));
    const permissions = Bun.spawnSync([
      "chown",
      "-R",
      `${APP_UID}:${APP_UID}`,
      dir,
      brain,
      GOOGLE_FIXTURE,
      google.home,
    ]);
    expect(permissions.exitCode).toBe(0);
    // #4206: what a worker can be handed (the witness's spec and the shim that runs it in maintenance) and the
    // settings file hold fingerprints and the control, never a secret; the control is there, so the check can fail.
    const witnessInputs = [
      JSON.stringify(google.witness),
      readFileSync(google.settings, "utf8"),
      readFileSync(cli, "utf8"),
    ];
    expect(
      witnessInputs.map((text) =>
        [GOOGLE_KEY, GOOGLE_REFRESH].some((secret) => text.includes(secret)),
      ),
      "NATIVE_WITNESS_INPUTS_HOLD_NO_SECRET",
    ).toEqual([false, false, false]);
    expect(
      witnessInputs.map(
        (text) =>
          text.includes(GOOGLE_WITNESS_CONTROL) ||
          text.includes(fingerprint(GOOGLE_WITNESS_CONTROL).sha256),
      ),
      "NATIVE_WITNESS_INPUTS_CHECKED",
    ).toEqual([true, true, true]);
    const child = Bun.spawn(
      [
        "/usr/bin/setpriv",
        `--reuid=${APP_UID}`,
        `--regid=${APP_UID}`,
        "--clear-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--no-new-privs",
        process.execPath,
        "--preload",
        join(SOURCE, "scripts/test-network-child-preload.ts"),
        join(import.meta.dir, "hosted-app-child.ts"),
        SOURCE,
        dir,
        brain,
        socket,
        BACKEND,
      ],
      {
        cwd: SOURCE,
        // The token key in the host's own environment from its start, as an operator sets it: the witnesses look for it there.
        // The proof's own name carries it past the test guard, which drops every host-only name from the child's environment.
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: join(dir, "home"),
          PI_CODING_AGENT_DIR: join(dir, "pi"),
          NODE_ENV: "test",
          BRAIN_NATIVE_PROOF_GOOGLE: google.settings,
          BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_KEY,
          BRAIN_NATIVE_PROOF_GOOGLE_KEY: GOOGLE_KEY,
          ...(APPLY_TIMING ? { BRAIN_NATIVE_PROOF_APPLY_TIMING: "1" } : {}),
          ...(OBSERVATION_TIMING ? { BRAIN_NATIVE_PROOF_OBSERVATION_TIMING: "1" } : {}),
          ...(process.env.BRAIN_NATIVE_PROOF_TREE
            ? { BRAIN_NATIVE_PROOF_TREE: process.env.BRAIN_NATIVE_PROOF_TREE }
            : {}),
          ...(process.env.BRAIN_NATIVE_PROOF_CLAUDE_MCP
            ? { BRAIN_NATIVE_PROOF_CLAUDE_MCP: process.env.BRAIN_NATIVE_PROOF_CLAUDE_MCP }
            : {}),
          ...(process.env[DEADLINE_FACTOR_ENV]
            ? { [DEADLINE_FACTOR_ENV]: process.env[DEADLINE_FACTOR_ENV] }
            : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const descendants = DESCENDANT_CONTROL
      ? observeIndexDescendants(ARTIFACTS, { retainMountNamespace: RETAIN_INDEX_NAMESPACE })
      : undefined;
    releasePinnedNamespace = () => descendants?.releaseNamespace();
    const output = new Response(child.stdout).text(),
      errors = new Response(child.stderr).text();
    let exited = false;
    void child.exited.then(() => {
      exited = true;
    });
    const sockets: WebSocket[] = [],
      results: any[] = [];
    let receipt: any, googleReady: any;
    let cleanExit = false;
    let hostProofPassed = false;
    let expectedProviderAttempts: number | null = null;
    try {
      await until(() => existsSync(join(dir, "ready.json")) || exited, 30000);
      if (exited) throw Error(`HOSTED_PROBE_PREREQUISITE: ${await errors}`);
      const ready = JSON.parse(readFileSync(join(dir, "ready.json"), "utf8"));
      googleReady = ready.google;
      expect(ready.rootWarnings.length, "NATIVE_ROOT_APP_WARNED_ONCE_AT_BOOT").toBe(
        APP_UID === 0 ? 1 : 0,
      );
      const origin = `http://127.0.0.1:${ready.port}`;
      const cookie = await serializeSigned("brain_ui_session", ready.principalId, ready.secret);
      const status = (await fetch(origin + "/api/status", { headers: { cookie } }).then((r) =>
        r.json(),
      )) as any;
      expect(
        status.runtime.workerHost.ordinary?.available,
        "NATIVE_BOOT_ORDINARY_WORKER_HEALTHY",
      ).toBe(true);
      expect(
        status.runtime.workerHost.governed,
        "NATIVE_BOOT_MAINTENANCE_GOVERNED_HEALTHY",
      ).toMatchObject({ available: true, profile: "governed", hostExecution: "worker" });
      expect(
        status.runtime.workerHost.rootServer?.warning ?? null,
        "NATIVE_ROOT_APP_PRESERVES_STATUS_WARNING",
      ).toBe(APP_UID === 0 ? ready.rootWarnings[0] : null);
      async function device() {
        const frames: any[] = [];
        const ws: WebSocket = new NativeWebSocket(origin.replace("http", "ws") + "/ws", {
          headers: { cookie, origin },
        });
        sockets.push(ws);
        ws.addEventListener("message", (ev) => {
          const frame = { ...JSON.parse(String(ev.data)), receiptAt: performance.now() };
          frames.push(frame);
          appendFileSync(join(ARTIFACTS, "frames.jsonl"), JSON.stringify(frame) + "\n");
        });
        await until(() => frames.some((f) => f.type === "server_hello"));
        ws.send(
          JSON.stringify({
            type: "client_hello",
            protocolRev: 3,
            capabilities: { followUpQueue: true },
          }),
        );
        return { ws, frames };
      }
      let sender = await device();
      const observer = await device();
      let sid: string | undefined;
      for (const phase of ["first", "warm"] as const) {
        const requestId = `odysseus-${phase}-admission`,
          begin = performance.now();
        const health: any[] = [],
          pings: any[] = [];
        let stop = false;
        const probe = (async () => {
          while (!stop) {
            const start = performance.now();
            try {
              const response = await fetch(origin + "/api/health", {
                headers: { cookie },
                signal: AbortSignal.timeout(healthLimitMs),
              });
              health.push({
                elapsedMs: performance.now() - start,
                status: response.status,
                timeout: false,
              });
              await response.body?.cancel();
            } catch (error) {
              health.push({
                elapsedMs: performance.now() - start,
                timeout: true,
                error: String(error),
              });
            }
            await sleep(50);
          }
        })();
        const pingTimer = setInterval(() => {
          const id = `${phase}-${pings.length}`,
            at = performance.now();
          pings.push({ id, at });
          observer.ws.send(JSON.stringify({ type: "ping", probeId: id }));
        }, 100);
        sender.ws.send(
          JSON.stringify({
            type: "chat_message",
            text: `Odysseus requests the ${phase} voyage record on 2026-07-12.`,
            requestId,
            draftId: phase === "first" ? "odysseus-first-chat" : undefined,
            sessionId: sid,
          }),
        );
        let completed = true;
        let durableAckMs: number | null = null;
        let ackRecovery: any = null;
        let recovery: any = null;
        let phaseError: string | null = null;
        let turnId: string | undefined;
        try {
          await until(
            () => sender.frames.some((f) => f.type === "session_info" && f.requestId === requestId),
            45000,
          );
          const ack = sender.frames.find(
            (f) => f.type === "session_info" && f.requestId === requestId,
          )!;
          expect(ack.workerProfile?.actualProfile, "NATIVE_ADMITTED_GOVERNED_PROFILE").toBe(
            "governed",
          );
          sid = ack.sessionId;
          turnId = ack.turnId;
          ackRecovery = await fetch(origin + `/api/sessions/${sid}/recovery`, {
            headers: { cookie },
            signal: AbortSignal.timeout(healthLimitMs),
          }).then((r) => r.json());
          durableAckMs = performance.now() - begin;
          await until(
            () =>
              sender.frames.some(
                (f) =>
                  f.type === "result" &&
                  f.receiptAt >= begin &&
                  f.sessionId === (sid ?? f.sessionId),
              ) ||
              sender.frames.some(
                (f) => f.type === "error" && f.receiptAt >= begin && f.requestId === requestId,
              ),
            45000,
          );
          // Visible result/journal frames precede final durable settlement and slot release.
          await until(
            () =>
              sender.frames.some(
                (f) =>
                  f.type === "turn_journal" &&
                  f.turnId === ack.turnId &&
                  f.journal?.state === "complete",
              ) &&
              eventLog
                .read("turn-settlement")
                .some((row) => row.kind === "session_slot_released" && row.turnId === ack.turnId),
            10000,
          );
          expect(
            sender.frames
              .filter((f) => f.type === "turn_journal" && f.turnId === ack.turnId)
              .every((f) => f.journal?.profile === "governed"),
            "NATIVE_JOURNAL_GOVERNED_PROFILE",
          ).toBe(true);
          recovery = await fetch(origin + `/api/sessions/${sid}/recovery`, {
            headers: { cookie },
            signal: AbortSignal.timeout(healthLimitMs),
          }).then((r) => r.json());
        } catch (error) {
          completed = false;
          phaseError = String(error);
        } finally {
          stop = true;
          clearInterval(pingTimer);
          await probe;
        }
        const named = sender.frames.find(
          (f) => f.type === "session_info" && f.requestId === requestId,
        );
        sid = named?.sessionId ?? sid;
        await sleep(200);
        const pongs = observer.frames.filter(
          (f) => f.type === "pong" && f.probeId?.startsWith(phase + "-"),
        );
        const terminal = sender.frames.filter(
          (f) => (f.type === "result" || f.type === "error") && f.receiptAt >= begin,
        );
        results.push({
          phase,
          turnId,
          completed,
          health,
          timeoutCount: health.filter((p) => p.timeout).length,
          submitToAckMs: named ? named.receiptAt - begin : null,
          elapsedMs: performance.now() - begin,
          durableAckMs,
          ackRecovery,
          phaseError,
          pings: pings.length,
          pongs: pongs.length,
          pingLatencyMs: pongs.map((f) => f.receiptAt - pings.find((p) => p.id === f.probeId)!.at),
          recovery,
          terminal,
        });
        if (!completed) break;
        // The fixture model refuses anything but the host-held key the relay injects.
        expect(
          eventLog
            .read("relay-credential")
            .filter(
              (row) =>
                row.kind === "pi_inference_unauthenticated" ||
                row.kind === "claude_inference_unauthenticated",
            ),
          "NATIVE_RELAY_INJECTS_HOST_KEY",
        ).toEqual([]);
        if (phase === "first") {
          sender.ws.close();
          await until(() => sender.ws.readyState === WebSocket.CLOSED);
          sender = await device();
          sender.ws.send(JSON.stringify({ type: "session_resume", sessionId: sid }));
          await until(() =>
            sender.frames.some((f) => f.type === "session_info" && f.sessionId === sid),
          );
          const recovered = await fetch(origin + `/api/sessions/${sid}/recovery`, {
            headers: { cookie },
            signal: AbortSignal.timeout(healthLimitMs),
          }).then((r) => r.json());
          expect(recovered.latest?.requestId, "RECONNECT_RECOVERS_SAME_ACCEPTED_REQUEST").toBe(
            requestId,
          );
          expect(recovered.latest?.state, "RECONNECT_RECOVERS_TERMINAL_REQUEST").toBe("terminal");
          await sleep(200);
          expect(
            eventLog.read("provider-admission").filter((row) => row.kind === "fake_provider_enter")
              .length,
            "RECOVERY_READ_DID_NOT_EXECUTE_AGAIN",
          ).toBe(1);
        }
      }
      expect(
        results.every(
          (r) =>
            r.timeoutCount === 0 &&
            r.health.every((p: any) => p.status === 200 && p.elapsedMs <= healthLimitMs),
        ),
        tree ? "LARGE_TREE_HEALTH_WATCHDOG" : "HOSTED_ADMISSION_HEALTH_WITHIN_1_SECOND",
      ).toBe(true);
      expect(results).toHaveLength(2);
      expect(
        results.every(
          (r) =>
            r.completed &&
            r.submitToAckMs !== null &&
            r.submitToAckMs < admissionLimitMs &&
            r.durableAckMs !== null &&
            r.durableAckMs < admissionLimitMs,
        ),
        tree ? "LARGE_TREE_ADMISSION_WATCHDOG" : "FIRST_AND_WARM_ADMISSION_WITHIN_10_SECONDS",
      ).toBe(true);
      expect(
        results.every(
          (r) =>
            r.pings > 0 &&
            r.pings === r.pongs &&
            r.pingLatencyMs.every((ms: number) => ms < websocketLimitMs),
        ),
        tree ? "LARGE_TREE_WEBSOCKET_WATCHDOG" : "HOSTED_ADMISSION_WEBSOCKET_WITHIN_1_SECOND",
      ).toBe(true);
      for (const result of results) {
        const requestId = `odysseus-${result.phase}-admission`;
        expect(result.ackRecovery?.latest?.requestId, "NAMED_ACK_HAS_DURABLE_REQUEST_RECORD").toBe(
          requestId,
        );
        expect(result.recovery?.latest?.state, "FIRST_AND_WARM_DURABLE_TERMINAL_RECOVERY").toBe(
          "terminal",
        );
        expect(result.recovery?.latest?.requestId, "FIRST_AND_WARM_RECOVERY_MATCHES_REQUEST").toBe(
          requestId,
        );
        expect(result.recovery?.latest?.outcome, "FIRST_AND_WARM_SUCCESSFUL_RECOVERY").toBe(
          "success",
        );
        const attempt = result.phase === "first" ? 1 : 2;
        expect(
          existsSync(join(brain, `notes/worker-${attempt}.md`)),
          "REAL_ISOLATED_WORKER_WROTE_FIRST_AND_WARM_NOTES",
        ).toBe(true);
        const authority = JSON.parse(
          readFileSync(join(brain, `.brain/worker-authority-${attempt}.json`), "utf8"),
        );
        expect(authority.namespaceUid, "NATIVE_AGENT_NAMESPACE_UID").toBe(APP_UID);
        expect(authority.ioctlsDenied).toHaveLength(7);
      }
      // #4206: the actual first and warm workers, while the host held the token
      // key in its environment and the sealed token in its home, saw no Google
      // home, token file, variable, key, host environment or host process.
      const googleWitnesses = [1, 2].map((attempt) =>
        JSON.parse(readFileSync(join(brain, `.brain/google-witness-${attempt}.json`), "utf8")),
      );
      writeFileSync(
        join(ARTIFACTS, "google-witness.json"),
        JSON.stringify({ ready: ready.google, agents: googleWitnesses }, null, 2),
      );
      expect(googleWitnesses, "NATIVE_GOOGLE_WITNESS_PER_AGENT_WORKER").toHaveLength(2);
      for (const [index, witness] of googleWitnesses.entries())
        expectGoogleWitness(witness, `agent ${index + 1}`, ready.google.host.start);
      // The controls: the host reads both token files in this run, its own
      // environment holds the key, it is the process the test started, and it
      // was serving before either worker looked; the home passed its checks,
      // the token file opened with the key, and every worker view masks the home.
      expect(ready.google.hostReads, "NATIVE_HOST_READS_EVERY_TOKEN_FILE").toEqual(
        Object.fromEntries(GOOGLE_WITNESS_FILES.map((name) => [name, true])),
      );
      expect(
        {
          pid: ready.google.host.pid,
          start: processStart(child.pid),
          environHoldsKey: readFileSync(`/proc/${child.pid}/environ`).includes(GOOGLE_KEY),
        },
        "NATIVE_HOST_ENVIRON_HOLDS_THE_KEY",
      ).toEqual({ pid: child.pid, start: ready.google.host.start, environHoldsKey: true });
      expect(ready.google.host.environHoldsKey, "NATIVE_HOST_READS_ITS_OWN_KEY").toBe(true);
      expect(
        googleWitnesses.every((witness) => witness.scanStartedAt > ready.google.host.at),
        "NATIVE_HOST_SERVED_BEFORE_BOTH_WORKERS",
      ).toBe(true);
      expect(ready.google.masked, "NATIVE_APP_MASKS_THE_GOOGLE_HOME").toBe(true);
      expect(ready.google.status, "NATIVE_GOOGLE_HOME_PASSES_ITS_CHECKS").toMatchObject({
        state: "available",
        home: { check: "ok" },
        token: { present: true, opens: true },
        account: { email: "odysseus@example.com" },
        revoked: false,
      });
      // Each governed turn's connections are durable per-connection governance records (#1665).
      const egressDb = new Database(join(dir, "ui.db"), { readonly: true });
      try {
        const egress = results.map((result) =>
          (
            egressDb
              .query(
                "SELECT session_id, actor, profile, payload FROM governance_events WHERE kind = 'egress_connection' AND turn_id = ? ORDER BY id",
              )
              .all(result.turnId) as {
              session_id: string | null;
              actor: string;
              profile: string;
              payload: string;
            }[]
          ).map((row) => ({ ...row, payload: JSON.parse(row.payload) })),
        );
        writeFileSync(join(ARTIFACTS, "egress-records.json"), JSON.stringify(egress, null, 2));
        for (const [index, rows] of egress.entries()) {
          const attempt = index + 1;
          expect(
            readFileSync(join(brain, `.brain/egress-${attempt}.txt`), "utf8"),
            "NATIVE_EGRESS_WORKER_REACHED_ORIGIN",
          ).toBe(`Ithaca road /voyage-${attempt}`);
          expect(
            rows.filter((row) => !row.payload.inference).map((row) => row.payload),
            "NATIVE_EGRESS_PER_CONNECTION_RECORD",
          ).toEqual([
            expect.objectContaining({
              method: "GET",
              host: "localhost",
              port: ready.egressPort,
              path: `/voyage-${attempt}`,
              accounting: "http_wire_bound",
              outcome: "completed",
            }),
          ]);
          expect(
            rows.every(
              (row) =>
                row.payload.bytes > 0 &&
                row.actor === "interactive" &&
                row.profile === "governed" &&
                row.session_id === sid,
            ),
            "NATIVE_EGRESS_RECORD_ATTRIBUTED",
          ).toBe(true);
          // Model requests reach the fixture provider through the host relay: one record each, no credential in the worker.
          const inferenceRecords = rows
            .filter((row) => row.payload.inference)
            .map((row) => [row.payload.host, row.payload.path, row.payload.outcome]);
          if (BACKEND === "pi") {
            expect(inferenceRecords, "NATIVE_EGRESS_INFERENCE_RECORDS").toEqual([
              ["127.0.0.1", "/v1/messages", "completed"],
              ["127.0.0.1", "/v1/messages", "completed"],
            ]);
          } else {
            expect(
              inferenceRecords.every(
                ([host, path, outcome]) =>
                  host === "api.anthropic.com" &&
                  (path === "/v1/messages" || path === "/v1/messages/count_tokens") &&
                  outcome === "completed",
              ),
              "NATIVE_CLAUDE_EGRESS_INFERENCE_RECORDS_VALID",
            ).toBe(true);
            expect(
              inferenceRecords.filter(([, path]) => path === "/v1/messages").length,
              "NATIVE_CLAUDE_EGRESS_MESSAGES_REQUESTS",
            ).toBeGreaterThanOrEqual(2);
          }
        }
      } finally {
        egressDb.close();
      }
      expect(
        eventLog.read("alias-scan").filter((row) => row.kind === "whole_brain_alias_scan"),
        "NO_WHOLE_BRAIN_ADMISSION_WALK",
      ).toHaveLength(0);
      const cancelStart = performance.now();
      sender.ws.send(
        JSON.stringify({
          type: "chat_message",
          text: "Odysseus requests a cancellable voyage record on 2026-07-12.",
          requestId: "odysseus-stop",
          sessionId: sid,
        }),
      );
      await until(
        () =>
          existsSync(join(brain, "notes/worker-3.md")) &&
          existsSync(join(dir, "events.jsonl")) &&
          eventLog.read("cancellable-worker").some((row) => row.attempt === 3),
        15000,
      );
      const cancelSentAt = performance.now();
      sender.ws.send(JSON.stringify({ type: "cancel", sessionId: sid }));
      await until(
        () =>
          sender.frames.some(
            (f) =>
              f.receiptAt >= cancelStart &&
              ((f.type === "status" && f.status === "idle") ||
                f.type === "result" ||
                f.type === "error"),
          ),
        15000,
      );
      const cancelFrames = sender.frames.filter((f) => f.receiptAt >= cancelStart),
        cancelElapsedMs = performance.now() - cancelStart;
      expect(
        cancelElapsedMs,
        tree ? "LARGE_TREE_STOP_WATCHDOG" : "HOSTED_STOP_INTERRUPT_WITHIN_DEADLINE",
      ).toBeLessThan(LARGE_TREE_WATCHDOG ?? 15000);
      await until(
        () =>
          sender.frames.some(
            (f) => f.type === "result" && f.outcome === "cancelled" && f.receiptAt >= cancelStart,
          ),
        15000,
      );
      const stoppedWorker = eventLog
        .read("stopped-worker")
        .find((row) => row.kind === "worker_exit" && row.attempt === 3);
      if (BACKEND === "claude") {
        // Real Claude Agent SDK ProcessTransport.close() waits 2,000 ms after stdin.end() before SIGTERM/forwardedAbort (#2824, #4420).
        expect(
          performance.now() - cancelSentAt,
          tree
            ? "LARGE_TREE_STOP_TERMINAL_WATCHDOG"
            : "HOSTED_STOP_TERMINAL_WITHIN_SDK_CLOSE_GRACE",
        ).toBeLessThan(LARGE_TREE_WATCHDOG ?? 5000);
        expect([137, 143], "HOSTED_STOP_KILLED_REAL_SLEEPING_WORKER").toContain(
          stoppedWorker?.code,
        );
      } else {
        expect(
          performance.now() - cancelSentAt,
          tree ? "LARGE_TREE_STOP_TERMINAL_WATCHDOG" : "HOSTED_STOP_TERMINAL_WITHIN_2_SECONDS",
        ).toBeLessThan(LARGE_TREE_WATCHDOG ?? 2000);
        expect(stoppedWorker?.code, "HOSTED_STOP_KILLED_REAL_SLEEPING_WORKER").toBe(137);
      }
      const stoppedTurnId = sender.frames.find(
        (f) => f.type === "result" && f.outcome === "cancelled" && f.receiptAt >= cancelStart,
      )!.turnId;
      await until(
        () =>
          eventLog
            .read("cancel-settlement")
            .some((row) => row.kind === "session_slot_released" && row.turnId === stoppedTurnId),
        10000,
      );
      const admissionCancelStart = performance.now(),
        attemptBefore = eventLog
          .read("provider-admission")
          .filter((row) => row.kind === "fake_provider_enter").length;
      expectedProviderAttempts = attemptBefore;
      sender.ws.send(
        JSON.stringify({
          type: "chat_message",
          text: "Odysseus requests an immediately cancelled voyage record.",
          requestId: "odysseus-cancel-admission",
          sessionId: sid,
        }),
      );
      sender.ws.send(JSON.stringify({ type: "cancel", sessionId: sid }));
      await until(
        () =>
          sender.frames.some(
            (f) =>
              f.receiptAt >= admissionCancelStart &&
              ((f.type === "status" &&
                f.requestId === "odysseus-cancel-admission" &&
                ["idle", "cancelled"].includes(f.status)) ||
                (f.type === "request_dropped" && f.requestId === "odysseus-cancel-admission")),
          ),
        15000,
      );
      await sleep(500);
      const attemptsAfter = eventLog
        .read("provider-admission")
        .filter((row) => row.kind === "fake_provider_enter").length;
      expect(attemptsAfter, "HOSTED_CANCEL_ADMISSION_NEVER_ENTERED_PROVIDER").toBe(attemptBefore);
      const admissionCancelElapsedMs = performance.now() - admissionCancelStart;
      const beforeUnnamed = eventLog
        .read("governed-admission")
        .filter((row) => row.kind === "governed_begin_start").length;
      const unnamedStart = performance.now();
      sender.ws.send(
        JSON.stringify({
          type: "chat_message",
          text: "Odysseus cancels before naming a voyage.",
          requestId: "odysseus-unnamed-cancel",
          draftId: "odysseus-unnamed-draft",
        }),
      );
      await until(
        () =>
          eventLog.read("governed-admission").filter((row) => row.kind === "governed_begin_start")
            .length > beforeUnnamed,
        10000,
      );
      sender.ws.send(JSON.stringify({ type: "cancel" }));
      await until(
        () =>
          sender.frames.some(
            (f) =>
              f.receiptAt >= unnamedStart &&
              f.type === "status" &&
              f.status === "cancelled" &&
              f.requestId === "odysseus-unnamed-cancel",
          ),
        10000,
      );
      await sleep(200);
      expect(
        eventLog.read("provider-admission").filter((row) => row.kind === "fake_provider_enter")
          .length,
        "UNNAMED_CANCEL_NEVER_ENTERED_PROVIDER",
      ).toBe(attemptBefore);
      if (APPLY_TIMING) {
        // The turn's index is seeded from its checkpoint's (#2848). Let the earlier
        // turns' refresh finish first, so the timing turn starts from a complete
        // index and measures its targeted barrier, not a first build.
        await until(() => {
          const rows = eventLog.read("timing-seed");
          if (rows.some((row) => row.kind === "automatic_index_failed"))
            throw Error("NATIVE_AUTOMATIC_INDEX_COMPLETED_BEFORE_TIMING");
          const started = rows.filter((row) => row.kind === "automatic_index_started").length;
          return (
            started > 0 &&
            rows.filter((row) => row.kind === "automatic_index_finished").length === started
          );
        }, 120000);
        // A new strict conversation: host apply carries write_file and edit_file for both backends.
        const draft = "odysseus-scheria-draft",
          load = () => readFileSync("/proc/loadavg", "utf8").trim();
        const preference = await fetch(origin + `/api/drafts/${draft}/profile`, {
          method: "PUT",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ preference: "strict" }),
        });
        expect(preference.status, "APPLY_TIMING_STRICT_PREFERENCE_SAVED").toBe(200);
        const timingStart = performance.now(),
          loadBefore = load();
        sender.ws.send(
          JSON.stringify({
            type: "chat_message",
            text: "Odysseus requests the Scheria log on 2026-07-12.",
            requestId: "odysseus-scheria-log",
            draftId: draft,
            profileDraftId: draft,
          }),
        );
        await until(
          () =>
            sender.frames.some(
              (f) => f.type === "session_info" && f.requestId === "odysseus-scheria-log",
            ),
          45000,
        );
        const ack = sender.frames.find(
          (f) => f.type === "session_info" && f.requestId === "odysseus-scheria-log",
        )!;
        expect(ack.workerProfile?.actualProfile, "APPLY_TIMING_STRICT_TURN").toBe("strict");
        await until(
          () =>
            sender.frames.some(
              (f) =>
                f.receiptAt >= timingStart &&
                (f.type === "result" || f.type === "error") &&
                f.sessionId === ack.sessionId,
            ),
          240000,
        );
        await until(
          () =>
            eventLog
              .read("timing-settlement")
              .some((row) => row.kind === "session_slot_released" && row.turnId === ack.turnId),
          60000,
        );
        const loadAfter = load();
        const rows = eventLog.read("apply-timing");
        const applies = rows.filter((row) => row.kind === "apply_timing"),
          barriers = rows.filter((row) => row.kind === "index_barrier");
        const median = (values: number[]) =>
          [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
        const cell = (operation: string) => {
          const ms = applies
            .filter((row) => row.operation === operation)
            .map((row) => row.ms as number);
          return {
            calls: ms.length,
            medianMs: ms.length ? median(ms) : null,
            p95Ms: ms.length
              ? [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1]
              : null,
            maxMs: ms.length ? Math.max(...ms) : null,
            ms,
          };
        };
        const search = rows.find((row) => row.kind === "scheria_search");
        const seeds = rows
          .filter((row) => row.kind === "turn_tree_seed")
          .map((row) => ({ ms: row.ms, masked: row.masked, mounted: row.mounted }));
        // #2911: each mounted tree's Btrfs allocation at seed and at close.
        type Allocation = {
          stage: string;
          masked: boolean;
          code: number;
          errors: string;
          rows: { path: string; total: number; exclusive: number; shared: number }[];
        };
        const allocations = rows.filter(
          (row) => row.kind === "turn_tree_allocation",
        ) as unknown as Allocation[];
        const bytes = (row: Allocation, key: "total" | "exclusive" | "shared") =>
          row.rows.reduce((sum, entry) => sum + entry[key], 0);
        const timing = {
          backend: BACKEND,
          appUid: APP_UID,
          files: FILES,
          bytes: BYTES,
          loadBefore,
          loadAfter,
          elapsedMs: performance.now() - timingStart,
          write: cell("write"),
          edit: cell("edit"),
          barriers: barriers.map((row) => ({ name: row.name, ms: row.ms, ok: row.ok })),
          seeds,
          allocations: allocations.map((row) => ({
            stage: row.stage,
            masked: row.masked,
            code: row.code,
            errors: row.errors,
            totalBytes: bytes(row, "total"),
            exclusiveBytes: bytes(row, "exclusive"),
            sharedBytes: bytes(row, "shared"),
            rows: row.rows,
          })),
          results: applies.map((row) => ({
            operation: row.operation,
            ok: row.ok,
            indexed: row.indexed,
            indexStatus: row.indexStatus,
          })),
          search,
          terminal: sender.frames.filter(
            (f) => f.receiptAt >= timingStart && (f.type === "result" || f.type === "error"),
          ),
        };
        writeFileSync(join(ARTIFACTS, "apply-timing.json"), JSON.stringify(timing, null, 2));
        console.log(
          JSON.stringify({
            applyTiming: {
              ...timing,
              write: { ...timing.write, ms: undefined },
              edit: { ...timing.edit, ms: undefined },
              results: undefined,
            },
          }),
        );
        expect(
          applies.every((row) => row.ok && row.indexed === false && row.indexStatus === "pending"),
          "APPLY_TIMING_RESULTS_PENDING",
        ).toBe(true);
        expect([timing.write.calls, timing.edit.calls], "APPLY_TIMING_20_WRITES_20_EDITS").toEqual([
          20, 20,
        ]);
        expect(timing.write.medianMs!, "APPLY_TIMING_WRITE_MEDIAN_MS").toBeLessThanOrEqual(300);
        expect(timing.edit.medianMs!, "APPLY_TIMING_EDIT_MEDIAN_MS").toBeLessThanOrEqual(300);
        const logs = Array.from(
          { length: 20 },
          (_, i) => `notes/scheria-log-${String(i).padStart(2, "0")}.md`,
        );
        // The same-turn search waited for the turn's own index update (#2848); the
        // live index still receives every edit when the turn ends.
        expect(
          barriers.some(
            (row) =>
              row.ok && (row.name === "brain_search" || row.name === "mcp__brain__brain_search"),
          ),
          "APPLY_TIMING_SEARCH_WAITED_FOR_INDEX",
        ).toBe(true);
        expect(
          seeds.length,
          `APPLY_TIMING_TURN_TREE_SEEDED: ${JSON.stringify(seeds)}`,
        ).toBeGreaterThan(0);
        // The trees share the checkpoint's extents: a plain copy would allocate
        // every total byte (#2911). Growth is what the turn's own changes allocated.
        const seeded = allocations.filter((row) => row.stage === "seed"),
          closed = allocations.filter((row) => row.stage === "close");
        expect(
          seeded.length > 0 && seeded.every((row) => row.code === 0 && row.rows.length > 0),
          `APPLY_TIMING_TREE_ALLOCATION_RECEIPT: ${JSON.stringify(allocations)}`,
        ).toBe(true);
        for (const row of seeded)
          expect(
            bytes(row, "exclusive"),
            `APPLY_TIMING_TREE_SHARES_THE_CHECKPOINT: ${JSON.stringify(row)}`,
          ).toBeLessThan(bytes(row, "total") / 10);
        expect(
          closed.length,
          `APPLY_TIMING_TREE_GROWTH_RECORDED: ${JSON.stringify(allocations)}`,
        ).toBeGreaterThan(0);
        const live = new Database(join(brain, ".brain-index", "brain.db"), { readonly: true });
        try {
          const indexed = (
            live
              .query(
                "SELECT d.path FROM documents_fts f JOIN documents d ON d.id = f.rowid WHERE documents_fts MATCH 'harbour AND Nausicaa' ORDER BY d.path",
              )
              .all() as { path: string }[]
          ).map((row) => row.path);
          expect(indexed, "APPLY_TIMING_BARRIER_INDEXED_EVERY_EDIT").toEqual(logs);
        } finally {
          live.close();
        }
        // The worker's own search, through the brain's MCP server (Claude) or pi's
        // in-process tool, finds all 20 edits in the same turn.
        const found =
          BACKEND === "claude"
            ? search?.paths
            : [
                ...new Set(String(search?.text ?? "").match(/notes\/scheria-log-\d\d\.md/g) ?? []),
              ].sort();
        expect(
          found,
          `APPLY_TIMING_SAME_TURN_IN_WORKER_SEARCH_SEES_EVERY_EDIT: ${JSON.stringify(search)}`,
        ).toEqual(logs);
        if (BACKEND === "claude")
          expect(search?.dataRoot, "APPLY_TIMING_CLAUDE_MCP_READS_THE_DATA_TREE").toBe(
            "/tmp/brain-worker-data",
          );
        if (BACKEND === "pi") {
          expect(String(search?.read), "APPLY_TIMING_PI_READ_FILE_SEES_THE_EDIT").toContain(
            "Scheria harbour",
          );
          expect(String(search?.shell), "APPLY_TIMING_PI_SHELL_RUNS_IN_THE_DATA_TREE").toContain(
            "Scheria harbour",
          );
        }
        // The timing turn entered the fixture model once more and wrote no worker note.
        expectedProviderAttempts = attemptBefore + 1;
      }
      if (OBSERVATION_TIMING) {
        const load = () => readFileSync("/proc/loadavg", "utf8").trim(),
          loadBefore = load(),
          timingStart = performance.now();
        // Isolate the path cells from automatic updates of the preceding turns.
        await until(() => {
          const events = eventLog.read("path-matrix-index-settlement");
          return events
            .filter((row) => row.kind === "automatic_index_started")
            .every((start) =>
              events.some(
                (end) =>
                  ["automatic_index_finished", "automatic_index_failed"].includes(end.kind) &&
                  end.ordinal === start.ordinal,
              ),
            );
        }, 120000);
        const matrixResponse = await observationMatrixRequest(
          origin + "/__native_observation_path_matrix",
          AbortSignal.timeout(watchdogMs(3_600_000)),
        );
        const pathMatrix = (await matrixResponse.json()) as {
          turnId: string;
          samples: {
            changedPaths: number;
            sample: number;
            toolUseId: string;
            frozenMs: number;
            sharedHold: boolean;
          }[];
          admission: { name: string; ms: number }[];
          historyRows: number;
          rejectedSamples: {
            changedPaths: number;
            requestedPaths: number;
            toolUseId: string;
            sharedHold: boolean;
          }[];
          loadedSamples: {
            changedPaths: number;
            sample: number;
            toolUseId: string;
            frozenMs: number;
            sharedHold: boolean;
          }[];
        };
        expect(
          matrixResponse.status,
          `OBSERVATION_PATH_MATRIX_SUCCEEDED ${JSON.stringify(pathMatrix)}`,
        ).toBe(200);
        expect(pathMatrix.samples).toHaveLength(48);
        expect(
          pathMatrix.historyRows,
          "OBSERVATION_MATRIX_HAS_TEN_THOUSAND_ROWS",
        ).toBeGreaterThanOrEqual(10000);
        expect(pathMatrix.loadedSamples).toHaveLength(12);

        const median = (values: number[]) =>
          values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null;
        const p95 = (values: number[]) =>
          values.length
            ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!
            : null;
        const turn = async (
          text: string,
          requestId: string,
          sessionId: string | undefined,
          deadline: number,
          workspaceMode: HarbourWorkspaceMode = "inspect",
        ) => {
          const start = performance.now();
          sender.ws.send(
            JSON.stringify(harbourTurnFrame(text, requestId, sessionId, workspaceMode)),
          );
          await until(
            () => sender.frames.some((f) => f.type === "session_info" && f.requestId === requestId),
            45000,
          );
          const ack = sender.frames.find(
            (f) => f.type === "session_info" && f.requestId === requestId,
          )!;
          expect(ack.workerProfile?.actualProfile, "OBSERVATION_TIMING_GOVERNED_TURN").toBe(
            "governed",
          );
          await until(
            () =>
              sender.frames.some(
                (f) =>
                  f.receiptAt >= start &&
                  (f.type === "result" || f.type === "error") &&
                  f.sessionId === ack.sessionId,
              ),
            deadline,
          );
          await until(
            () =>
              eventLog
                .read("timeline-settlement")
                .some((row) => row.kind === "session_slot_released" && row.turnId === ack.turnId),
            60000,
          );
          // #4419 G4: teardown writes lifecycle.endedAt on the off-loop SqliteWriter after recorder.settled(), so wait for the terminal row to commit before reading ui.db.
          await until(() => {
            const ui = new Database(join(dir, "ui.db"), { readonly: true });
            try {
              return Boolean(
                ui
                  .query(
                    "SELECT 1 FROM activity_turn_lifecycles WHERE turn_id = ? AND json_extract(record, '$.endedAt') IS NOT NULL",
                  )
                  .get(ack.turnId),
              );
            } finally {
              ui.close();
            }
          }, 15000);
          const terminal = sender.frames.find(
            (f) =>
              f.receiptAt >= start &&
              (f.type === "result" || f.type === "error") &&
              f.sessionId === ack.sessionId,
          )!;
          expect(
            terminal.type === "result" && terminal.outcome === "success",
            `OBSERVATION_TIMING_TURN_SUCCEEDED ${JSON.stringify(terminal)}`,
          ).toBe(true);
          return ack;
        };
        let timeline: ReturnType<typeof perTool> | null = null;
        function perTool() {
          const rows = eventLog.read("observation-timing");
          const requests = rows.filter((row) => row.kind === "timeline_request");
          // Setup calls carry no label and are not measured.
          const responses = rows.filter((row) => row.kind === "timeline_response" && row.label);
          const frames = rows.filter((row) => row.kind === "timeline_frame");
          const captures = rows.filter((row) => row.kind === "timeline_capture");
          const freezes = rows.filter((row) => row.kind === "timeline_freeze"),
            resumes = rows.filter((row) => row.kind === "timeline_resume");
          const calls = responses.map((response) => {
            const next = requests.find(
              (row) => row.attempt === response.attempt && row.step === response.step + 1,
            );
            const started = frames.find(
              (row) => row.frame === "tool_use_start" && row.toolUseId === response.toolUseId,
            );
            const result = frames.find(
              (row) => row.frame === "tool_result" && row.toolUseId === response.toolUseId,
            );
            const roundTripMs = next ? next.at - response.at : null,
              toolMs = started && result ? result.at - started.at : null;
            // Captures completed between this call's result and the next request,
            // and the worker hold that kept that request from leaving.
            const within = (at: number) =>
              Boolean(result && next && at >= result.at - 1 && at <= next.at);
            const observed = matchCaptureRows(
              captures as Array<{ at: number; toolUseId?: string | null }>,
              response.toolUseId,
              within,
            );
            const frozenAt = freezes.find((row) => within(row.at))?.at,
              resumedAt =
                frozenAt === undefined
                  ? undefined
                  : resumes.find((row) => row.at >= frozenAt && (!next || row.at <= next.at))?.at;
            return {
              step: response.step,
              tool: response.tool,
              label: response.label as string,
              toolUseId: response.toolUseId as string,
              isError: result?.isError ?? null,
              roundTripMs,
              toolMs,
              addedMs: roundTripMs !== null && toolMs !== null ? roundTripMs - toolMs : null,
              resultToNextRequestMs: result && next ? next.at - result.at : null,
              captures: observed.length,
              frozenMs:
                frozenAt !== undefined && resumedAt !== undefined ? resumedAt - frozenAt : null,
              resumeToNextRequestMs: resumedAt !== undefined && next ? next.at - resumedAt : null,
            };
          });
          const groups = new Map<string, typeof calls>();
          for (const call of calls)
            groups.set(call.label, [...(groups.get(call.label) ?? []), call]);
          return {
            calls,
            tools: Object.fromEntries(
              [...groups].map(([key, group]) => {
                const values = (
                  field: "roundTripMs" | "toolMs" | "addedMs" | "resultToNextRequestMs",
                ) =>
                  group
                    .map((call) => call[field])
                    .filter((value): value is number => value !== null);
                return [
                  key,
                  {
                    calls: group.length,
                    errors: group.filter((call) => call.isError).length,
                    observed: group.filter((call) => call.captures).length,
                    roundTrip: {
                      medianMs: median(values("roundTripMs")),
                      p95Ms: p95(values("roundTripMs")),
                    },
                    toolMedianMs: median(values("toolMs")),
                    added: { medianMs: median(values("addedMs")), p95Ms: p95(values("addedMs")) },
                    resultToNextRequestMedianMs: median(values("resultToNextRequestMs")),
                    frozen: group.filter((call) => call.frozenMs !== null).length,
                    frozenMedianMs: median(
                      group
                        .map((call) => call.frozenMs)
                        .filter((value): value is number => value !== null),
                    ),
                    resumeToNextRequestMedianMs: median(
                      group
                        .map((call) => call.resumeToNextRequestMs)
                        .filter((value): value is number => value !== null),
                    ),
                  },
                ];
              }),
            ),
          };
        }
        const timelineTurnIds: string[] = [];
        // One fresh conversation per cell (11 cells for Pi; 3 focused cells for Claude: read_file, brain_read, bash write).
        // brain_search / brain_read need the index the earlier turns' automatic refresh builds.
        await until(
          () =>
            eventLog.read("timeline-index").some((row) => row.kind === "automatic_index_finished"),
          120000,
        );
        const cellCount = BACKEND === "pi" ? 11 : 3;
        for (let cell = 0; cell < cellCount; cell++)
          timelineTurnIds.push(
            (
              await turn(
                `Odysseus requests the Ithaca timeline cell ${cell} on 2026-07-12.`,
                `odysseus-ithaca-cell-${cell}`,
                undefined,
                300000,
              )
            ).turnId,
          );
        timeline = perTool();
        const harbour: string[] = [];
        let harbourSession: string | undefined;
        const workspaceMode = harbourWorkspaceMode(treeSizes);
        if (workspaceMode === "code-changes") {
          await enableDraftCodeChanges(
            origin,
            cookie,
            "odysseus-ithaca-harbour-0-draft",
            healthLimitMs,
          );
        }
        for (let i = 0; i < 10; i++) {
          const ack = await turn(
            `Odysseus requests the Ithaca harbour record ${i} on 2026-07-12.`,
            `odysseus-ithaca-harbour-${i}`,
            harbourSession,
            60000,
            workspaceMode,
          );
          harbourSession = ack.sessionId;
          harbour.push(ack.turnId);
        }
        // #3355: every lifecycle phase and its steps, for three cold scenarios and five warm turns.
        const lifecycles = () => {
          const ui = new Database(join(dir, "ui.db"), { readonly: true });
          try {
            return (
              ui
                .query("SELECT record FROM activity_turn_lifecycles ORDER BY accepted_at")
                .all() as { record: string }[]
            ).map((row) => JSON.parse(row.record));
          } finally {
            ui.close();
          }
        };
        const phases = (record: Parameters<typeof admissionTimingSample>[0]) =>
          admissionTimingSample(record, "native");
        const lifecycleOf = (turnId: string) =>
          phases(lifecycles().find((record) => record.turnId === turnId));
        // (a) The process's first governed, journaled turn: the qualification's first admission.
        const firstAfterStart = phases(
          lifecycles().find(
            (record) => record.governedStartedAt !== null && record.journalStartedAt !== null,
          ),
        );
        const warm = harbour.slice(-5).map(lifecycleOf);
        const startupSample = (record: Parameters<typeof admissionTimingSample>[0]) =>
          admissionTimingSample(record, "native");
        const backendStartup = backendStartupSamples(
          BACKEND === "claude" ? "claude" : "pi",
          startupSample(
            lifecycles().find(
              (record) => record.governedStartedAt !== null && record.journalStartedAt !== null,
            ),
          ),
          harbour
            .slice(-5)
            .map((turnId) =>
              startupSample(lifecycles().find((record) => record.turnId === turnId)),
            ),
        );
        // #4284: the same conversation's next admission, once, after the page cache is dropped.
        const coldCache = tree
          ? await coldCacheRow(
              COLD_CACHE,
              () => requestHostCacheDrop("/proof"),
              async () =>
                lifecycleOf(
                  (
                    await turn(
                      "Odysseus requests the Ithaca harbour record after the cache drop on 2026-07-12.",
                      "odysseus-ithaca-cold-cache",
                      harbourSession,
                      60000,
                    )
                  ).turnId,
                ),
            )
          : undefined;
        // Past the hosted app's one-minute idle observation interval.
        const IDLE_WAIT_MS = 65_000;
        // (b) A few hundred notes change while no turn runs, as a sync or maintenance pass would.
        const IDLE_CHANGES = 300;
        for (let i = 0; i < IDLE_CHANGES; i++)
          writeFileSync(
            join(brain, "notes", `ithaca-idle-${String(i).padStart(3, "0")}.md`),
            `---\ntype: note\ntitle: Ithaca idle ${i}\nupdated: 2026-07-12\n---\nPenelope unweaves ${i}.\n`,
          );
        await sleep(IDLE_WAIT_MS);
        const idleChanges = lifecycleOf(
          (
            await turn(
              "Odysseus requests the Ithaca harbour record after the idle changes on 2026-07-12.",
              "odysseus-ithaca-idle-changes",
              undefined,
              60000,
            )
          ).turnId,
        );
        // (c) Turns recorded while the journal's clock reads 31 days ago end past retention once it is current again.
        const BACKLOG = 30,
          backdated = join(dir, "journal-backdated");
        writeFileSync(backdated, "");
        let backlogSession: string | undefined;
        try {
          for (let i = 0; i < BACKLOG; i++)
            backlogSession = (
              await turn(
                `Odysseus requests the Ithaca harbour backlog record ${i} on 2026-07-12.`,
                `odysseus-ithaca-backlog-${i}`,
                backlogSession,
                60000,
              )
            ).sessionId;
        } finally {
          rmSync(backdated, { force: true });
        }
        await sleep(IDLE_WAIT_MS);
        const retentionBacklog = lifecycleOf(
          (
            await turn(
              "Odysseus requests the Ithaca harbour record after the backlog on 2026-07-12.",
              "odysseus-ithaca-after-backlog",
              undefined,
              60000,
            )
          ).turnId,
        );
        const warmMedian = (field: "governedAdmissionMs" | "journalBeginMs") =>
          median(
            warm
              .map((row) => row?.[field])
              .filter((value): value is number => typeof value === "number"),
          );
        const admission = {
          idleWaitMs: IDLE_WAIT_MS,
          idleChanges: IDLE_CHANGES,
          backlogTurns: BACKLOG,
          warmMedian: {
            governedAdmissionMs: warmMedian("governedAdmissionMs"),
            journalBeginMs: warmMedian("journalBeginMs"),
          },
          scenarios: { firstAfterStart, idleChanges, retentionBacklog },
          warm,
        };
        const journalRows = eventLog.read("observation-timing-journal");
        const elapsed = (kind: string, turnId: string) =>
          journalRows.find((row) => row.kind === kind && row.turnId === turnId)?.elapsedMs as
            | number
            | undefined;
        const beginFinish = harbour
          .map((turnId) => ({
            turnId,
            beginMs: elapsed("journal_begin_end", turnId) ?? null,
            finishMs: elapsed("journal_finish_end", turnId) ?? null,
          }))
          .map((row) => ({
            ...row,
            totalMs:
              row.beginMs !== null && row.finishMs !== null ? row.beginMs + row.finishMs : null,
          }));
        const total = (field: "beginMs" | "finishMs" | "totalMs") =>
          beginFinish.map((row) => row[field]).filter((value): value is number => value !== null);
        // #2915 / #4419 G2: each writer's hold and each harbour turn's begin and finish, attributed to its steps with checkpoint/delta target correlation.
        const attributedSpans = attributeManagerSpanTargets(managerSpans, spawnTargets);
        const traces: RecordedTrace[] = eventLog
          .read("observation-trace")
          .filter((row) => row.kind === "observation_trace")
          .map((row) => ({
            kind: row.traceKind,
            turnId: row.turnId,
            ...(row.toolUseId ? { toolUseId: row.toolUseId } : {}),
            steps: row.steps,
            observations: row.observations,
          }));
        writeFileSync(
          join(ARTIFACTS, "observation-traces.json"),
          JSON.stringify({ traces, managerSpans: attributedSpans }),
        );
        const WRITERS = ["write_file", "edit_file", "bash write"];
        const writers = (timeline?.calls ?? [])
          .filter((call) => WRITERS.includes(call.label))
          .flatMap((call) => {
            const trace = traces.find(
              (item) => item.kind === "tool" && item.toolUseId === call.toolUseId,
            );
            return trace
              ? [
                  {
                    label: call.label,
                    sample: {
                      phases: observationPhases(trace, attributedSpans),
                      measuredMs: call.frozenMs,
                    } as PhaseSample,
                  },
                ]
              : [];
          });
        const journalSamples = (kind: "begin" | "finish", field: "beginMs" | "finishMs") =>
          beginFinish.flatMap((row) => {
            const trace = traces.find((item) => item.kind === kind && item.turnId === row.turnId);
            return trace
              ? [{ phases: observationPhases(trace, attributedSpans), measuredMs: row[field] }]
              : [];
          });
        const begins = journalSamples("begin", "beginMs"),
          finishes = journalSamples("finish", "finishMs");
        const pairedTotals = begins.flatMap((begin, i) =>
          finishes[i] ? [begin.phases.holdMs + finishes[i]!.phases.holdMs] : [],
        );
        const begin = summarizePhases(begins),
          finish = summarizePhases(finishes);
        const observationSteps = {
          clock:
            "performance.timeOrigin + performance.now() in the app child and the fixture's manager; a manager request counts toward the app step it arrived in",
          writer: {
            all: summarizePhases(writers.map((item) => item.sample)),
            byTool: Object.fromEntries(
              WRITERS.map((label) => [
                label,
                summarizePhases(
                  writers.filter((item) => item.label === label).map((item) => item.sample),
                ),
              ]),
            ),
          },
          begin,
          finish,
          beginPlusFinish: {
            pairedHoldMedianMs: phaseMedian(pairedTotals),
            sumOfHoldMediansMs:
              begin.hold.medianMs !== null && finish.hold.medianMs !== null
                ? begin.hold.medianMs + finish.hold.medianMs
                : null,
            pairs: pairedTotals.length,
          },
          traces: traces.length,
          managerSpans: managerSpans.length,
        };
        const steps = [...new Set(warm.flatMap((row) => Object.keys(row?.steps ?? {})))];
        const stepMedians = Object.fromEntries(
          steps.map((name) => [
            name,
            median(
              warm.map((row) => row?.steps[name]).filter((n): n is number => typeof n === "number"),
            ),
          ]),
        );
        writeFileSync(
          join(ARTIFACTS, "observation-holds.json"),
          JSON.stringify(
            lifecycles().map((record) => ({
              turnId: record.turnId,
              holds: record.holds ?? [],
              closing: (record.openSubPhases ?? []).filter((step: any) => step.phase === "closing"),
              recorderSettledAt: record.recorderSettledAt ?? null,
              idleEmittedAt: record.idleEmittedAt ?? null,
            })),
            null,
            2,
          ),
        );
        const pathCells = [0, 1, 20, 200].map((changedPaths) => {
          const samples = pathMatrix.samples.filter(
            (sample) => sample.changedPaths === changedPaths,
          );
          const attributed = samples.map((sample) => {
            const trace = observationWindowTrace(traces, pathMatrix.turnId, sample);
            return {
              phases: observationPhases(trace, attributedSpans),
              measuredMs: sample.frozenMs,
            };
          });
          return {
            changedPaths,
            samples: samples.length,
            sharedHolds: samples.filter((sample) => sample.sharedHold).length,
            medianMs: median(samples.map((sample) => sample.frozenMs)),
            physicalHoldMedianMs: median(samples.map((sample) => sample.frozenMs)),
            p95Ms: p95(samples.map((sample) => sample.frozenMs)),
            phases: summarizePhases(attributed),
          };
        });
        const warmOnePath = pathMatrix.samples
          .filter((sample) => sample.changedPaths === 1)
          .map((sample) => sample.frozenMs);
        const loadedOnePath = pathMatrix.loadedSamples.map((sample) => sample.frozenMs);
        const onePathHistory = {
          historyRows: pathMatrix.historyRows,
          warmMedianMs: median(warmOnePath),
          loadedMedianMs: median(loadedOnePath),
          addedMedianMs:
            loadedOnePath.length && warmOnePath.length
              ? median(loadedOnePath)! - median(warmOnePath)!
              : null,
          loadedP95Ms: p95(loadedOnePath),
          phases: summarizePhases(
            pathMatrix.loadedSamples.map((sample) => {
              const trace = observationWindowTrace(traces, pathMatrix.turnId, sample);
              return {
                phases: observationPhases(trace, attributedSpans),
                measuredMs: sample.frozenMs,
              };
            }),
          ),
        };
        const warmWorkspaceModes = tree
          ? harbourWorkspaceSamples(harbour.slice(-5), journalRows)
          : undefined;
        if (warmWorkspaceModes) {
          expect(
            warmWorkspaceModes.every(
              (sample) => sample.workspaceMode === "code-changes" && sample.workspacesWritable,
            ),
            `LARGE_TREE_WARM_TURNS_SCANNED_WRITABLE_WORKSPACES ${JSON.stringify(warmWorkspaceModes)}`,
          ).toBe(true);
        }
        const diagnosticFetchWatchdogMs = Math.max(healthLimitMs, watchdogMs(30_000));
        let claudeProvider: Record<string, unknown> | undefined;
        if (BACKEND === "claude") {
          const historyResponse = await fetch(origin + "/__native_claude_provider_history", {
            signal: AbortSignal.timeout(diagnosticFetchWatchdogMs),
          });
          expect(historyResponse.status, "CLAUDE_PROVIDER_HISTORY_ENDPOINT_OK").toBe(200);
          const captured = (await historyResponse.json()) as {
            exchanges: ClaudeCapturedExchange[];
            auxiliaryExchanges: number;
          };
          const providerHistory = verifyClaudeProviderHistory(
            captured.exchanges,
            captured.auxiliaryExchanges,
          );
          const firstMcpInit = backendStartup.firstAfterStart?.backendMcpInit ?? [];
          const firstMissingEvidence = backendStartup.firstAfterStart?.backendMissingEvidence ?? [];
          expect(
            firstMcpInit.some((entry) => entry.name === "brain" && entry.status === "connected"),
            `CLAUDE_MCP_BRAIN_CONNECTED ${JSON.stringify(firstMcpInit)}`,
          ).toBe(true);
          // `runTurnStream` excludes the in-process SDK `brain-ui` server from `backendMcpInit` and records `mcp_connect:brain-ui` in `backendMissingEvidence`.
          expect(
            firstMissingEvidence,
            `CLAUDE_MCP_BRAIN_UI_OBSERVED ${JSON.stringify(firstMissingEvidence)}`,
          ).toContain("mcp_connect:brain-ui");
          expect(providerHistory.auxiliaryExchanges, "CLAUDE_NO_AUXILIARY_EXCHANGES").toBe(0);
          expect(
            providerHistory.toolSearchObserved,
            `CLAUDE_MCP_MODE_TOOL_SEARCH ${CLAUDE_MCP}`,
          ).toBe(CLAUDE_MCP === "bridge");
          expect(providerHistory.brainReadObserved, "CLAUDE_MCP_BRAIN_READ_EXERCISED").toBe(true);
          if (CLAUDE_MCP === "bridge")
            expect(
              providerHistory.deferredDiscoveries,
              "CLAUDE_BRIDGE_DEFERRED_DISCOVERY_OBSERVED",
            ).toContain("mcp__brain__brain_graph");
          claudeProvider = {
            mcpMode: CLAUDE_MCP,
            mcpInit: firstMcpInit,
            toolSearchEnabled: providerHistory.toolSearchObserved,
            providerHistory,
            postToolHold: timeline?.tools["bash write"] ?? null,
          };
          writeFileSync(
            join(ARTIFACTS, "claude-provider-history.json"),
            JSON.stringify(claudeProvider, null, 2),
          );
        }
        const liveStatusResponse = await fetch(origin + "/api/status", {
          headers: { cookie },
          signal: AbortSignal.timeout(diagnosticFetchWatchdogMs),
        });
        expect(liveStatusResponse.status, "OBSERVATION_TIMING_LIVE_STATUS_OK").toBe(200);
        const liveStatus = (await liveStatusResponse.json()) as typeof status;
        const admissionMode = {
          workspaceMode,
          stateBoundaryMode: liveStatus.runtime.workerHost.governed?.stateBoundary?.mode ?? "walk",
        };
        const result = {
          ...(tree
            ? {
                tree: {
                  ...tree,
                  workspaceMode,
                  warmSamples: warmWorkspaceModes,
                  coldCache,
                  warmTurns: warm.length,
                  stepMedians,
                  observerBootstrap: eventLog
                    .read("observer-bootstrap")
                    .filter((row) => row.kind === "observer_bootstrap")
                    .map((row) => ({ elapsedMs: row.elapsedMs, outcome: row.outcome })),
                },
              }
            : {}),
          admissionMode,
          ...(claudeProvider ? { claudeProvider } : {}),
          backend: BACKEND,
          appUid: APP_UID,
          files: FILES,
          bytes: BYTES,
          loadBefore,
          loadAfter: load(),
          elapsedMs: performance.now() - timingStart,
          timelineTurnIds,
          pathMatrix: { ...pathMatrix, cells: pathCells, onePathHistory },
          tools: timeline?.tools ?? null,
          admission,
          backendStartup,
          journal: {
            begin: { medianMs: median(total("beginMs")), p95Ms: p95(total("beginMs")) },
            finish: { medianMs: median(total("finishMs")), p95Ms: p95(total("finishMs")) },
            beginPlusFinish: { medianMs: median(total("totalMs")), p95Ms: p95(total("totalMs")) },
            turns: beginFinish,
          },
          phases: observationSteps,
          calls: timeline?.calls ?? null,
        };
        writeFileSync(join(ARTIFACTS, "observation-timing.json"), JSON.stringify(result, null, 2));
        console.log(
          JSON.stringify({
            observationTiming: {
              ...result,
              calls: undefined,
              journal: { ...result.journal, turns: undefined },
            },
          }),
        );
        expect(total("totalMs"), "OBSERVATION_TIMING_10_HARBOUR_TURNS").toHaveLength(10);
        expect([begins.length, finishes.length], "OBSERVATION_TIMING_HARBOUR_TRACES").toEqual([
          10, 10,
        ]);
        if (timeline)
          expect(writers.length, "OBSERVATION_TIMING_EVERY_OBSERVED_WRITER_TRACED").toBe(
            timeline.calls.filter((call) => WRITERS.includes(call.label) && call.captures).length,
          );
        // One clock: every native step paired with exactly one request that arrived in it, and each checkpoint answered before its step ended.
        for (const [name, summary] of Object.entries({
          writer: observationSteps.writer.all,
          begin,
          finish,
        }))
          expect(
            [name, summary.clock.unpaired, (summary.clock.minEndSlackMs ?? 0) >= 0],
            "OBSERVATION_TIMING_ONE_CLOCK",
          ).toEqual([name, [], true]);
        for (const [name, row] of Object.entries({
          ...admission.scenarios,
          ...Object.fromEntries(warm.map((row, i) => [`warm-${i}`, row])),
        }))
          requireAdmissionSteps(row, name);
        if (timeline) {
          for (const [tool, cell] of Object.entries(timeline.tools)) {
            expect(
              [tool, cell.calls, cell.errors],
              "OBSERVATION_TIMING_20_SUCCESSFUL_CALLS_PER_TOOL",
            ).toEqual([tool, 20, 0]);
          }
        }
        // The cold admission, when it ran, entered the fixture model once more (#4284).
        expectedProviderAttempts =
          attemptBefore +
          (BACKEND === "pi" ? 11 : 3) +
          10 +
          1 +
          BACKLOG +
          1 +
          (coldCache?.available ? 1 : 0);
      }
      let claudeHistoryReceipt: ClaudeProviderHistorySummary | undefined;
      if (BACKEND === "claude" && !OBSERVATION_TIMING) {
        const historyResponse = await fetch(origin + "/__native_claude_provider_history", {
          signal: AbortSignal.timeout(Math.max(healthLimitMs, watchdogMs(30_000))),
        });
        expect(historyResponse.status, "CLAUDE_PROVIDER_HISTORY_ENDPOINT_OK").toBe(200);
        const captured = (await historyResponse.json()) as {
          exchanges: ClaudeCapturedExchange[];
          auxiliaryExchanges: number;
        };
        claudeHistoryReceipt = verifyClaudeProviderHistory(
          captured.exchanges,
          captured.auxiliaryExchanges,
        );
        expect(claudeHistoryReceipt.auxiliaryExchanges, "CLAUDE_NO_AUXILIARY_EXCHANGES").toBe(0);
        expect(
          claudeHistoryReceipt.toolSearchObserved,
          `CLAUDE_MCP_MODE_TOOL_SEARCH ${CLAUDE_MCP}`,
        ).toBe(CLAUDE_MCP === "bridge");
        expect(claudeHistoryReceipt.brainReadObserved, "CLAUDE_MCP_BRAIN_READ_EXERCISED").toBe(
          true,
        );
        if (CLAUDE_MCP === "bridge")
          expect(
            claudeHistoryReceipt.deferredDiscoveries,
            "CLAUDE_BRIDGE_DEFERRED_DISCOVERY_OBSERVED",
          ).toContain("mcp__brain__brain_graph");
        writeFileSync(
          join(ARTIFACTS, "claude-provider-history.json"),
          JSON.stringify({ mcpMode: CLAUDE_MCP, summary: claudeHistoryReceipt }, null, 2),
        );
      }
      // Drain the real queued refresh before shutdown intentionally discards pending work.
      await until(() => {
        const events = eventLog.read("queued-refresh");
        const failed = events.find((row) => row.kind === "automatic_index_failed");
        if (failed) throw Error(`NATIVE_AUTOMATIC_INDEX_COMPLETED: ${failed.error}`);
        const warm = events.find((row) => row.kind === "worker_exit" && row.attempt === 2);
        // index() acquires its complete native input after this observed invocation.
        return (
          warm !== undefined &&
          events.some(
            (start) =>
              start.kind === "automatic_index_started" &&
              start.at > warm.at &&
              events.some(
                (end) => end.kind === "automatic_index_finished" && end.ordinal === start.ordinal,
              ),
          )
        );
      }, 90000);
      if (descendants) {
        const lifetime = descendants.result();
        expect(lifetime.truncated, "NATIVE_INDEX_DESCENDANT_WITNESS_NOT_TRUNCATED").toBe(false);
        expect(
          lifetime.records.length,
          "NATIVE_INDEX_ACTUALLY_STARTED_DETACHED_DESCENDANTS",
        ).toBeGreaterThanOrEqual(2);
        expect(
          lifetime.records.every((row) => row.deadObservedWallAt !== undefined),
          "NATIVE_INDEX_DESCENDANTS_DRAIN_BEFORE_RELEASE_COMPLETES",
        ).toBe(true);
      }
      const sizes = Object.fromEntries(
        ["ui.db", "ui.db-wal", "ui.db-shm"].map((name) => [
          name,
          existsSync(join(dir, name)) ? statSync(join(dir, name)).size : 0,
        ]),
      );
      receipt = {
        source: SOURCE,
        backend: BACKEND,
        ...(BACKEND === "claude"
          ? {
              claudeMcp: CLAUDE_MCP,
              ...(claudeHistoryReceipt ? { claudeProviderHistory: claudeHistoryReceipt } : {}),
            }
          : {}),
        appUid: APP_UID,
        bootWorkerHost: status.runtime.workerHost,
        cancelElapsedMs,
        cancelFrames,
        admissionCancelElapsedMs,
        files: FILES,
        generatedBytes: FILES * BYTES,
        sizes,
        results,
        workerFiles: readdirSync(join(brain, "notes")).filter((name) => name.startsWith("worker-")),
        events: eventLog.read("host-receipt"),
      };
      writeFileSync(join(ARTIFACTS, "receipt.json"), JSON.stringify(receipt, null, 2));
      console.log(
        JSON.stringify({
          ...receipt,
          results: results.map((r) => ({
            ...r,
            health: {
              count: r.health.length,
              timeoutCount: r.timeoutCount,
              maxMs: Math.max(...r.health.map((p: any) => p.elapsedMs)),
            },
          })),
        }),
      );
      expect(
        receipt.workerFiles,
        "REAL_ISOLATED_WORKER_EXECUTED_FIRST_WARM_AND_CANCEL",
      ).toHaveLength(3);
      hostProofPassed = true;
    } finally {
      for (const socket of sockets) socket.close();
      writeFileSync(join(ARTIFACTS, "phase-progress.json"), JSON.stringify(results, null, 2));
      const shutdownStartedAt = performance.now();
      if (!exited) child.kill("SIGTERM");
      let forcedCleanup = false;
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      const code = await Promise.race([
        child.exited,
        new Promise<number>((resolve) => {
          cleanupTimer = setTimeout(() => {
            forcedCleanup = true;
            child.kill("SIGKILL");
            void child.exited.then(resolve);
          }, 45000);
        }),
      ]);
      clearTimeout(cleanupTimer);
      descendants?.close();
      releasePinnedNamespace = undefined;
      cleanExit = code === 0 && !forcedCleanup;
      writeFileSync(
        join(ARTIFACTS, "cleanup.json"),
        JSON.stringify({
          code,
          forcedCleanup,
          shutdownElapsedMs: performance.now() - shutdownStartedAt,
        }),
      );
      writeFileSync(join(ARTIFACTS, "host-output.txt"), await output);
      writeFileSync(join(ARTIFACTS, "host-errors.txt"), await errors);
      if (existsSync(join(dir, "boot-error.txt")))
        writeFileSync(join(ARTIFACTS, "boot-error.txt"), readFileSync(join(dir, "boot-error.txt")));
      if (existsSync(join(dir, "events.jsonl")))
        writeFileSync(join(ARTIFACTS, "events.jsonl"), readFileSync(join(dir, "events.jsonl")));
      try {
        // The writer has exited: an unterminated tail is now a proof failure.
        const finalEvents = existsSync(join(dir, "events.jsonl"))
          ? eventLog.read("shutdown", true)
          : [];
        if (code === 0 && receipt && hostProofPassed) {
          // A pending live tail cannot hide a forbidden event that commits later.
          expect(
            finalEvents.filter((row) => row.kind === "fake_provider_enter").length,
            "FINAL_CANCELLED_ADMISSION_NEVER_ENTERED_PROVIDER",
          ).toBe(expectedProviderAttempts ?? -1);
          expect(
            finalEvents.filter((row) => row.kind === "whole_brain_alias_scan"),
            "FINAL_NO_WHOLE_BRAIN_ADMISSION_WALK",
          ).toHaveLength(0);
          // The closed app has drained refresh work; no live reader can mutate SQLite sidecars.
          const index = new Database(join(brain, ".brain-index", "brain.db"), { readonly: true });
          try {
            for (const attempt of [1, 2]) {
              const row = index
                .query("SELECT path, content FROM documents WHERE path = ?")
                .get(`notes/worker-${attempt}.md`) as { path: string; content: string } | null;
              expect(
                row?.content ?? "",
                "NATIVE_AUTOMATIC_INDEX_PUBLISHED_FIRST_AND_WARM_NOTES",
              ).toContain(
                BACKEND === "pi"
                  ? "Odysseus marks the actual Pi worker."
                  : "Odysseus marks the actual worker.",
              );
            }
          } finally {
            index.close();
          }
          expect(
            existsSync(join(brain, ".brain/maintenance-authority.json")),
            "NATIVE_AUTOMATIC_INDEX_AUTHORITY_PUBLISHED",
          ).toBe(true);
          const maintenanceAuthority = JSON.parse(
            readFileSync(join(brain, ".brain/maintenance-authority.json"), "utf8"),
          );
          expect(maintenanceAuthority.namespaceUid, "NATIVE_MAINTENANCE_NAMESPACE_UID").toBe(0);
          const backing = JSON.parse(
            readFileSync(join(brain, ".brain/maintenance-backing.json"), "utf8"),
          );
          writeFileSync(join(ARTIFACTS, "maintenance-backing.json"), JSON.stringify(backing));
          expect(backing.read ?? "", "NATIVE_EXACT_BACKING_MASK_PREVENTS_MARKER_READ").toBe("");
          expect(backing.uid, "NATIVE_BACKING_WITNESS_NAMESPACE_UID").toBe(0);
          if (backing.read === undefined)
            expect(backing.denied, "NATIVE_BACKING_READ_DENIED_BY_FILE_COVER").toBe(13);
          expect(maintenanceAuthority.ioctlsDenied).toHaveLength(7);
          expect(
            maintenanceAuthority.nestedUsernsDenied,
            "NATIVE_MAINTENANCE_NESTED_USERNS_DENIED",
          ).toBe(true);
          expect(
            maintenanceAuthority.quotaWriteDenied,
            "NATIVE_MAINTENANCE_QUOTA_WRITE_DENIED",
          ).toBe(true);
          expect(
            maintenanceAuthority.siblingWriteDenied,
            "NATIVE_MAINTENANCE_SIBLING_SYSCTL_WRITE_DENIED",
          ).toBe(true);
          // #4206: the automatic index's maintenance worker sees no Google credential either.
          const maintenanceGoogle = JSON.parse(
            readFileSync(join(brain, ".brain/maintenance-google.json"), "utf8"),
          );
          writeFileSync(
            join(ARTIFACTS, "maintenance-google-witness.json"),
            JSON.stringify(maintenanceGoogle, null, 2),
          );
          expectGoogleWitness(maintenanceGoogle, "maintenance", googleReady.host.start);
          // The same host held the key in its environment from before the maintenance worker's scan began until after it ended.
          const hostClosed = finalEvents.filter((row) => row.kind === "google_host_closed");
          expect(
            hostClosed.map((row) => ({
              environHoldsKey: row.environHoldsKey,
              start: row.start,
              servedBeforeScan: googleReady.host.at < maintenanceGoogle.scanStartedAt,
              closedAfterScan: row.wallAt > maintenanceGoogle.scanEndedAt,
            })),
            "NATIVE_MAINTENANCE_HOST_HELD_THE_KEY_THROUGH_SCAN",
          ).toEqual([
            {
              environHoldsKey: true,
              start: googleReady.host.start,
              servedBeforeScan: true,
              closedAfterScan: true,
            },
          ]);
          const workerLaunches = finalEvents.filter(
            (row) =>
              row.kind === "app_spawn_start" &&
              row.tail.some((value: string) =>
                value.endsWith("/host-runtime/src/server/worker-entry.ts"),
              ),
          );
          expect(
            workerLaunches.length,
            "NATIVE_REAL_AGENT_AND_MAINTENANCE_WORKERS_LAUNCHED",
          ).toBeGreaterThanOrEqual(3);
          expect(
            workerLaunches.every((row) => row.kernelUid === APP_UID),
            "NATIVE_WORKERS_KEEP_FIXED_KERNEL_UID",
          ).toBe(true);
          writeFileSync(
            join(ARTIFACTS, "worker-authority.json"),
            JSON.stringify(
              {
                maintenance: maintenanceAuthority,
                agents: [1, 2, 3].map((attempt) =>
                  JSON.parse(
                    readFileSync(join(brain, `.brain/worker-authority-${attempt}.json`), "utf8"),
                  ),
                ),
              },
              null,
              2,
            ),
          );
          const db = new Database(join(dir, "ui.db"), { readonly: true });
          try {
            // The turn journal has its own file beside the UI database (#2789).
            db.query("ATTACH DATABASE ? AS journal").run(join(dir, "ui.db.journal.db"));
            expect(
              db.query("SELECT count(*) AS count FROM writer_gate").get(),
              "NORMAL_CLOSE_RELEASED_WRITER_GATE",
            ).toEqual({ count: 0 });
            expect(
              db.query("SELECT count(*) AS count FROM turn_journal_reservations").get(),
              "NORMAL_CLOSE_RELEASED_CAS_RESERVATIONS",
            ).toEqual({ count: 0 });
          } finally {
            db.close();
          }
          const appLeases = new Database(join(dir, "ui.db.native-leases.sqlite"), {
            readonly: true,
          });
          try {
            expect(
              appLeases.query("SELECT count(*) AS count FROM native_root_leases").get(),
              "NORMAL_CLOSE_RELEASED_NATIVE_LEASE_ROWS",
            ).toEqual({ count: 0 });
          } finally {
            appLeases.close();
          }
          const ledgers = readdirSync(dir)
            .filter((name) => name.startsWith(".brain-maintenance-") && name.endsWith(".db"))
            .map((name) => join(dir, name));
          const fallback = `/tmp/brain-maintenance-budget-${APP_UID}/reservations.db`;
          if (existsSync(fallback)) ledgers.push(fallback);
          for (const path of ledgers) {
            const ledger = new Database(path, { readonly: true });
            try {
              expect(
                ledger.query("SELECT count(*) AS count FROM reservations WHERE released=0").get(),
                "NORMAL_CLOSE_RELEASED_MAINTENANCE_RESERVATIONS",
              ).toEqual({ count: 0 });
            } finally {
              ledger.close();
            }
          }
          const { createNativeBrainManagerClient } = await import(
            join(SOURCE, "packages/host-runtime/src/server/native-brain-manager-client.ts")
          );
          const { createNativeJournalCapture } = await import(
            join(SOURCE, "packages/ui-server/src/brain/native-journal-capture.ts")
          );
          const first = "notes/linked-odysseus.md",
            alias = "notes/linked-athena.md";
          writeFileSync(join(brain, first), "Odysseus original linked notes\n");
          linkSync(join(brain, first), join(brain, alias));
          let retainedCalls = 0;
          const capture = createNativeJournalCapture(
            createNativeBrainManagerClient({ socketPath: socket }),
            async (fd: number, bytes: number) => {
              retainedCalls++;
              const value = readFileSync(`/proc/self/fd/${fd}`);
              expect(value.length).toBe(bytes);
              return createHash("sha256").update(value).digest("hex");
            },
          );
          try {
            await capture.initialize();
            const policy = await capture.policy();
            writeFileSync(join(brain, alias), "Athena updates both linked note names\n");
            const observed = await capture.observe(new Map([["odysseus", policy]]));
            const paths = observed.changes.get("odysseus")!.map((c: any) => c.path);
            expect(paths, "NATIVE_CAPTURE_BOTH_ALIASES").toContain(first);
            expect(paths, "NATIVE_CAPTURE_BOTH_ALIASES").toContain(alias);
            expect(retainedCalls, "NATIVE_CAPTURE_ONE_RETAIN_PER_SEALED_INODE").toBe(2);
            await observed.commit();
            writeFileSync(
              join(ARTIFACTS, "hardlink-capture.json"),
              JSON.stringify({ retainedCalls, paths, pass: true }),
            );
          } finally {
            await capture.close();
          }
          const ownerDirectory = join(ARTIFACTS, "crash-owner");
          mkdirSync(ownerDirectory, { mode: 0o700 });
          expect(Bun.spawnSync(["chown", `${APP_UID}:${APP_UID}`, ownerDirectory]).exitCode).toBe(
            0,
          );
          function ownerProcess(mode: "acquire" | "recover") {
            return Bun.spawn(
              [
                "/usr/bin/setpriv",
                `--reuid=${APP_UID}`,
                `--regid=${APP_UID}`,
                "--clear-groups",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--no-new-privs",
                process.execPath,
                "--preload",
                join(SOURCE, "scripts/test-network-child-preload.ts"),
                join(import.meta.dir, "native-lease-child.ts"),
                SOURCE,
                mode,
                ownerDirectory,
                brain,
                socket,
                fsid,
                brainUuid,
              ],
              {
                cwd: SOURCE,
                env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_ENV: "test" },
                stdout: "pipe",
                stderr: "pipe",
              },
            );
          }
          const deadOwner = ownerProcess("acquire");
          let ownerExited = false;
          void deadOwner.exited.then(() => {
            ownerExited = true;
          });
          const ownerErrors = new Response(deadOwner.stderr).text();
          try {
            await until(
              () => existsSync(join(ownerDirectory, "acquired.json")) || ownerExited,
              10000,
            );
            if (ownerExited)
              expect(
                Number(ownerExited),
                `NATIVE_OWNER_MUST_BE_ALIVE_FOR_SIGKILL: ${await ownerErrors}`,
              ).toBe(0);
          } finally {
            deadOwner.kill("SIGKILL");
            await deadOwner.exited;
            writeFileSync(join(ARTIFACTS, "native-owner-errors.txt"), await ownerErrors);
          }
          const saved = JSON.parse(readFileSync(join(ownerDirectory, "acquired.json"), "utf8"));
          const recoveryOwner = ownerProcess("recover");
          const recoveryErrors = new Response(recoveryOwner.stderr).text();
          expect(await recoveryOwner.exited, await recoveryErrors).toBe(0);
          const recovered = JSON.parse(
            readFileSync(join(ownerDirectory, "recovered.json"), "utf8"),
          );
          expect(recovered.released, "DEAD_NATIVE_OWNER_RECOVERED_CHECKPOINT_AND_STAGE").toEqual([
            saved.stageId,
            saved.checkpointId,
          ]);
          expect(recovered.unknown).toEqual([]);
          const native = createNativeBrainManagerClient({ socketPath: socket });
          const records: any[] = [];
          let after: string | null = null;
          do {
            const page: { records: { state: string; id: string }[]; next: string | null } =
              await native.listRecovery(after);
            records.push(...page.records);
            after = page.next;
          } while (after);
          expect(
            records.every((record) => record.state === "deleted"),
            "NORMAL_CLOSE_AND_OWNER_RECOVERY_LEFT_NO_NATIVE_ROOTS",
          ).toBe(true);
          writeFileSync(
            join(ARTIFACTS, "native-owner-recovery.json"),
            JSON.stringify({ recovered, records }, null, 2),
          );
        }
      } finally {
        try {
          await service.close();
        } finally {
          rmSync(dir, { recursive: true, force: true });
          rmSync(join(ARTIFACTS, "crash-owner"), { recursive: true, force: true });
        }
      }
    }
    expect(cleanExit, "HOSTED_NORMAL_SHUTDOWN_CLEAN_EXIT").toBe(true);
    // The #2848 timing turn first waits for the earlier turns' index refresh.
    // Includes the merged path matrix baseline; Bun scales this test timeout once.
  },
  OBSERVATION_TIMING ? observationRunTimeout(TREE_SIZES) : APPLY_TIMING ? 240000 : 120000,
);

// One fixed backend/UID cell owns this backend-independent root-lifetime control.
if (BACKEND === "pi" && APP_UID === 0)
  for (const held of ["descriptor", "cwd"] as const)
    test(`a retained native checkpoint ${held} records the actual release interruption and reconciles the same root`, async () => {
      const brain = "/brain-fixture/brain",
        name = "notes/worker-1.md";
      const { serveNativeBrainManager } = await import(
        join(SOURCE, "packages/host-runtime/src/server/native-brain-manager.ts")
      );
      const { createNativeBrainManagerClient } = await import(
        join(SOURCE, "packages/host-runtime/src/server/native-brain-manager-client.ts")
      );
      const show = Bun.spawnSync(["/usr/bin/btrfs", "subvolume", "show", brain]);
      expect(show.exitCode).toBe(0);
      const brainUuid = /^\s*UUID:\s*([0-9a-f-]+)/m
        .exec(show.stdout.toString())![1]!
        .replaceAll("-", "");
      const fs = Bun.spawnSync([
        "/usr/bin/btrfs",
        "inspect-internal",
        "dump-super",
        "/dev/brain-native-proof-loop",
      ]);
      expect(fs.exitCode, fs.stderr.toString()).toBe(0);
      const fsid = /^fsid\s+([0-9a-f-]+)/m.exec(fs.stdout.toString())![1]!;
      const socketPath = "/native-runtime/release-observation.sock";
      const service = await serveNativeBrainManager({
        storePath: "/brain-fixture",
        devicePath: "/dev/brain-native-proof-loop",
        fsid,
        brainUuid,
        socketPath,
        appGid: APP_UID,
        capacityBytes: 4 * 1024 ** 3,
        recoveryReserveBytes: 16 * 1024 ** 2,
      });
      const client = createNativeBrainManagerClient({ socketPath }),
        id = randomUUID();
      let fd: number | undefined, holder: ReturnType<typeof Bun.spawn> | undefined;
      try {
        const checkpoint = await client.checkpoint(id);
        if (held === "descriptor") fd = openSync(join(checkpoint.path, name), "r");
        else {
          holder = Bun.spawn(["/bin/sh", "-c", "read line"], {
            cwd: checkpoint.path,
            env: {},
            stdin: "pipe",
            stdout: "ignore",
            stderr: "ignore",
          });
          await until(() => {
            try {
              return readlinkSync(`/proc/${holder!.pid}/cwd`) === checkpoint.path;
            } catch {
              return false;
            }
          });
        }
        const released = await client.release(id).then(
          () => "released",
          (error: unknown) => String(error),
        );
        expect(
          deadlineClientError(released),
          `PINNED_NATIVE_RELEASE_REMAINS_UNKNOWN: ${released}`,
        ).toBe(true);
        await releaseObservations.drain();
        const path = join(ARTIFACTS, "native-release", `${id}.json`);
        expect(existsSync(path), "NATIVE_RELEASE_FAILURE_DIAGNOSTIC_RETAINED").toBe(true);
        const evidence = JSON.parse(readFileSync(path, "utf8"));
        expect(evidence.root.rootId, "NATIVE_RELEASE_DIAGNOSTIC_SAME_ROOT").toBe(checkpoint.rootId);
        expect(evidence.code, "NATIVE_RELEASE_DIAGNOSTIC_REAL_KILLED_COMMAND").toBe(137);
        expect(
          deadlineKillEnded(evidence.signals),
          "NATIVE_RELEASE_DIAGNOSTIC_CONNECTION_ABORT",
        ).toBe(true);
        expect(
          evidence.samples.some((sample: any) =>
            sample.references.some((reference: any) =>
              held === "descriptor"
                ? reference.pid === process.pid && reference.fd === fd
                : reference.pid === holder?.pid && reference.kind === "cwd",
            ),
          ),
          `NATIVE_RELEASE_DIAGNOSTIC_ACTUAL_PINNED_${held.toUpperCase()}`,
        ).toBe(true);
        expect(
          evidence.samples.every(
            (sample: any) =>
              sample.coverage.processesTruncated === false &&
              sample.coverage.referencesTruncated === false,
          ),
          "NATIVE_RELEASE_CONTROL_OBSERVATION_NOT_TRUNCATED",
        ).toBe(true);
        if (fd !== undefined) {
          closeSync(fd);
          fd = undefined;
        }
        if (holder) {
          holder.kill("SIGKILL");
          await holder.exited;
          holder = undefined;
        }
        expect(
          await client.release(id),
          "NATIVE_RELEASE_SAME_ID_RECONCILES_AFTER_READER_CLOSE",
        ).toEqual({ id, state: "deleted" });
      } finally {
        if (fd !== undefined) closeSync(fd);
        if (holder) {
          holder.kill("SIGKILL");
          await holder.exited;
        }
        try {
          await client.release(id);
        } finally {
          await service.close();
        }
      }
    }, 90_000);

// A reference released just after the delete must not hold the root until the
// next transaction-kthread pass, which equals the release deadline (#1967).
if (BACKEND === "pi" && APP_UID === 0)
  test("a native checkpoint descriptor released just after its delete still completes release", async () => {
    const brain = "/brain-fixture/brain",
      name = "notes/worker-1.md";
    const { serveNativeBrainManager } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager.ts")
    );
    const { createNativeBrainManagerClient } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager-client.ts")
    );
    const show = Bun.spawnSync(["/usr/bin/btrfs", "subvolume", "show", brain]);
    expect(show.exitCode).toBe(0);
    const brainUuid = /^\s*UUID:\s*([0-9a-f-]+)/m
      .exec(show.stdout.toString())![1]!
      .replaceAll("-", "");
    const fs = Bun.spawnSync([
      "/usr/bin/btrfs",
      "inspect-internal",
      "dump-super",
      "/dev/brain-native-proof-loop",
    ]);
    expect(fs.exitCode, fs.stderr.toString()).toBe(0);
    const fsid = /^fsid\s+([0-9a-f-]+)/m.exec(fs.stdout.toString())![1]!;
    const socketPath = "/native-runtime/release-transient.sock";
    const service = await serveNativeBrainManager({
      storePath: "/brain-fixture",
      devicePath: "/dev/brain-native-proof-loop",
      fsid,
      brainUuid,
      socketPath,
      appGid: APP_UID,
      capacityBytes: 4 * 1024 ** 3,
      recoveryReserveBytes: 16 * 1024 ** 2,
    });
    const client = createNativeBrainManagerClient({ socketPath }),
      id = randomUUID();
    let fd: number | undefined;
    try {
      const checkpoint = await client.checkpoint(id);
      fd = openSync(join(checkpoint.path, name), "r");
      const release = client.release(id);
      void release.catch(() => {});
      // The recorded delete command, including its --commit-after wake, has
      // exited while this descriptor still pins the root.
      const deleted = () =>
        readFileSync(join(ARTIFACTS, "native-operations.jsonl"), "utf8")
          .split("\n")
          .some((line) => {
            const row = line ? JSON.parse(line) : undefined;
            return (
              row?.stage === "end" &&
              row.code === 0 &&
              row.command.join(" ") === `subvolume delete --commit-after ${checkpoint.path}`
            );
          });
      await until(deleted, 20_000);
      await sleep(100);
      const closed = performance.now();
      closeSync(fd);
      fd = undefined;
      await expect(release, "NATIVE_RELEASE_SURVIVES_TRANSIENT_REFERENCE").resolves.toEqual({
        id,
        state: "deleted",
      });
      expect(
        performance.now() - closed,
        "NATIVE_RELEASE_TRANSIENT_REFERENCE_RECLAIMED_PROMPTLY",
      ).toBeLessThan(10_000);
    } finally {
      if (fd !== undefined) closeSync(fd);
      try {
        await client.release(id);
      } finally {
        await service.close();
      }
    }
  }, 90_000);

// #2872: one long-lived identity inspector serves every manager operation, and
// each operation still refuses a changed identity, immutability or qualification.
if (BACKEND === "pi" && APP_UID === 0)
  test("every native manager check still refuses through one identity inspector", async () => {
    const brain = "/brain-fixture/brain",
      nested = join(brain, "nested-voyage");
    const { serveNativeBrainManager } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager.ts")
    );
    const { createNativeBrainManagerClient } = await import(
      join(SOURCE, "packages/host-runtime/src/server/native-brain-manager-client.ts")
    );
    const { createNativeIdentityInspector, NATIVE_ROOT_INSPECTION, NATIVE_LOOP_INSPECTION } =
      await import(join(SOURCE, "packages/host-runtime/src/server/native-identity-inspector.ts"));
    const btrfs = (...args: string[]) => {
      const result = Bun.spawnSync(["/usr/bin/btrfs", ...args]);
      expect(result.exitCode, `btrfs ${args.join(" ")}: ${result.stderr}`).toBe(0);
      return result.stdout.toString();
    };
    const brainUuid = /^\s*UUID:\s*([0-9a-f-]+)/m
      .exec(btrfs("subvolume", "show", brain))![1]!
      .replaceAll("-", "");
    const fsid = /^fsid\s+([0-9a-f-]+)/m.exec(
      btrfs("inspect-internal", "dump-super", "/dev/brain-native-proof-loop"),
    )![1]!;
    const inspectors = () =>
      readFileSync(join(ARTIFACTS, "native-operations.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.stage === "start" && row.command[0] === "identity-inspect").length;
    const launchedBefore = inspectors(),
      socketPath = "/native-runtime/identity-checks.sock";
    const service = await serveNativeBrainManager({
      storePath: "/brain-fixture",
      devicePath: "/dev/brain-native-proof-loop",
      fsid,
      brainUuid,
      socketPath,
      appGid: APP_UID,
      capacityBytes: 4 * 1024 ** 3,
      recoveryReserveBytes: 16 * 1024 ** 2,
    });
    const client = createNativeBrainManagerClient({ socketPath }),
      first = randomUUID(),
      second = randomUUID();
    const changed = "Recorded checkpoint native identity or immutability changed";
    let paths: string[] = [];
    try {
      const roots = [await client.checkpoint(first), await client.checkpoint(second)];
      paths = roots.map((root) => root.path);
      const delta = await client.delta(first, second);
      await new Response(delta.stream).arrayBuffer();
      await delta.completed;
      // Immutability: every operation on a recorded checkpoint verifies it again.
      btrfs("property", "set", "-ts", roots[0]!.path, "ro", "false");
      await expect(client.checkpoint(first), "NATIVE_SEALED_CHECKPOINT_REVERIFIED").rejects.toThrow(
        changed,
      );
      await expect(client.delta(first, second), "NATIVE_DELTA_VERIFIES_FROM").rejects.toThrow(
        changed,
      );
      await expect(client.delta(second, first), "NATIVE_DELTA_VERIFIES_TO").rejects.toThrow(
        changed,
      );
      await expect(client.release(first), "NATIVE_RELEASE_VERIFIES_BEFORE_DELETE").rejects.toThrow(
        changed,
      );
      expect(existsSync(roots[0]!.path), "NATIVE_UNVERIFIED_CHECKPOINT_NOT_DELETED").toBe(true);
      btrfs("property", "set", "-ts", roots[0]!.path, "ro", "true");
      // Qualification: every checkpoint qualifies the live brain and the store again.
      btrfs("property", "set", "-ts", brain, "ro", "true");
      try {
        await expect(
          client.checkpoint(randomUUID()),
          "NATIVE_CHECKPOINT_QUALIFIES_LIVE_IDENTITY",
        ).rejects.toThrow("identity changed or is read-only");
      } finally {
        btrfs("property", "set", "-ts", brain, "ro", "false");
      }
      btrfs("subvolume", "create", nested);
      try {
        await expect(
          client.checkpoint(randomUUID()),
          "NATIVE_CHECKPOINT_QUALIFIES_NESTED_SUBVOLUMES",
        ).rejects.toThrow("Nested brain subvolumes are unsupported");
      } finally {
        btrfs("subvolume", "delete", nested);
      }
      btrfs("quota", "enable", "/brain-fixture");
      try {
        await expect(
          client.checkpoint(randomUUID()),
          "NATIVE_CHECKPOINT_QUALIFIES_DISABLED_QGROUPS",
        ).rejects.toThrow("qgroups disabled");
      } finally {
        btrfs("quota", "disable", "/brain-fixture");
      }
      for (const id of [first, second])
        expect(await client.release(id), "NATIVE_RESTORED_CHECKPOINT_RELEASES").toEqual({
          id,
          state: "deleted",
        });
    } finally {
      for (const id of [first, second]) await client.release(id).catch(() => {});
      await service.close();
    }
    expect(inspectors() - launchedBefore, "NATIVE_MANAGER_ONE_IDENTITY_INSPECTOR").toBe(1);
    // The shared interpreter answers exactly as a fresh launch of the same program does.
    const inspector = createNativeIdentityInspector({
      python: "/usr/bin/python3",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" },
      timeoutMs: 30_000,
      maximumBytes: 65_536,
    });
    try {
      for (const [program, path] of [
        ["root", brain],
        ["loop", "/dev/brain-native-proof-loop"],
      ] as const) {
        const fresh = Bun.spawnSync(
          [
            "/usr/bin/python3",
            "-I",
            "-S",
            "-c",
            program === "root" ? NATIVE_ROOT_INSPECTION : NATIVE_LOOP_INSPECTION,
            path,
          ],
          { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" }, cwd: "/" },
        );
        expect(fresh.exitCode).toBe(0);
        expect(
          await inspector.run(program, path),
          `NATIVE_INSPECTOR_MATCHES_FRESH_LAUNCH ${program}`,
        ).toEqual({ code: 0, text: fresh.stdout.toString(), errors: "" });
      }
    } finally {
      inspector.close();
    }
    for (const path of paths)
      expect(existsSync(path), "NATIVE_IDENTITY_CHECK_ROOTS_RELEASED").toBe(false);
  }, 90_000);

if (BACKEND === "claude" && APP_UID === 1000)
  test("native recovery pages bound indexed work across retained identity growth (#1792)", async () => {
    await proveRecoveryInventory(ARTIFACTS);
  }, 120000);

if (BACKEND === "claude" && APP_UID === 0)
  test(
    "schedule Git publication inherits active native peer folder admission",
    async () => {
      const { proveScheduleFolderAdmission } = await import("./schedule-folder-admission.js");
      await proveScheduleFolderAdmission(ARTIFACTS);
    },
    schedulePublicationTimeout(TREE_SIZES),
  );
