/**
 * #4206: the host's Google masks under a separate worker identity, run by
 * `google-credential.test.ts` in a namespace of its own: `/opt` is a fresh
 * tmpfs and this process is its root (uid 0 maps to the test's own user), so
 * the original layouts lie outside every host mask (`HOST_MASKS`) and the
 * launcher's widening runs for real, with no second user. Credentialed and
 * synchronous maintenance run as the server, so the identity helper is only qualified,
 * never run. The parent-repository case uses a private `/root` tmpfs so its
 * homes fold into a host mask before Git binds their parent back. Prints one JSON line.
 */
import { chmodSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_TOKEN_FILE } from "@schlessera/brain-common/internal/google-token";
import { gitResult } from "../../../core/tests/git-fixture.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { brainGitSync, runMaintenanceWorker } from "../../../host-runtime/src/server/maintenance-worker.js";
import { parseMountinfo, WORKER_NAMESPACE_SEAL } from "../../../host-runtime/src/server/namespace-qualification.js";
import { workerCommand, type WorkerLaunch } from "../../../host-runtime/src/server/worker-launcher.js";
import { privateHomeMasks, registerWorkerPrivateHomes, WorkerPrivateHomeError, type WorkerFilesystemReads } from "../../../host-runtime/src/server/worker-private-homes.js";
import { unqualifiedLaunches, workerPrivateStateProviders, type WorkerPrivateStateEvent } from "../../../host-runtime/src/server/worker-private-state.js";
import { createFixtureWorkerStartupView } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createHostBoundary } from "../../src/brain/host-boundary.js";
import { operationalStateMasks } from "../../src/brain/operational-state.js";
import { checkGoogleHome, googleHomeAreas, googleHostLayout, googleWorkerMasks } from "../../src/google/home.js";

const dbPath = "/opt/state/ui.db";
// Odysseus's brain and Google home sit under a server-owned 0700 directory
// the worker identity cannot pass, and so does the standalone default home in
// his server's HOME; Ithaca's are all under searchable directories.
const directories: [path: string, mode: number][] = [
  ["/opt/odysseus", 0o700], ["/opt/odysseus/brain", 0o755], ["/opt/odysseus/google-home", 0o700],
  ["/opt/ithaca", 0o755], ["/opt/ithaca/brain", 0o755], ["/opt/ithaca/google-home", 0o700],
  ["/opt/odysseus-server-home", 0o755], ["/opt/odysseus-server-home/.local", 0o700], ["/opt/odysseus-server-home/.local/share/brain/google", 0o700],
  ["/opt/ithaca-server-home", 0o755], ["/opt/ithaca-server-home/.local", 0o755], ["/opt/ithaca-server-home/.local/share", 0o755],
  ["/opt/ithaca-server-home/.local/share/brain", 0o755], ["/opt/ithaca-server-home/.local/share/brain/google", 0o700],
  ["/opt/state", 0o755],
  // #5589 review F2: Penelope's home alone lies behind a server-owned 0700 directory; her brain and HOME lie apart.
  ["/opt/penelope", 0o700], ["/opt/penelope/google-home", 0o700], ["/opt/penelope-brain", 0o755], ["/opt/penelope-server-home", 0o755],
  ...(process.argv[2] === "parent" ? [
    ["/root/odysseus", 0o700], ["/root/odysseus/brain", 0o755], ["/root/odysseus/brain/.brain/scratch", 0o755], ["/root/odysseus/google-home", 0o700],
    ["/root/odysseus/.local/share/brain/google", 0o700], ["/root/odysseus/private-state", 0o700], ["/root/odysseus/native-private", 0o700],
  ] as [string, number][] : []),
];
for (const [path, mode] of directories) { mkdirSync(path, { recursive: true }); chmodSync(path, mode); }

/** Credentialed plan; without exact masks, also the historical separate-identity mask-widening control (not an identity launch). */
function plan(brain: string, serverHome: string, maskPaths: readonly string[], exactMaskPaths?: readonly string[]) {
  try {
    const argv = workerCommand({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
      maintenance: { network: false, credentials: true, home: { path: serverHome }, readPaths: [process.execPath], maskPaths, ...(exactMaskPaths ? { exactMaskPaths } : {}) } });
    return { ok: true as const, tmpfs: argv.flatMap((arg, index) => arg === "--tmpfs" ? [argv[index + 1]!] : []) };
  } catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
}

/**
 * #5565: a launch planned before and after the brain's host registers the
 * homes boot named. Today's launches, laid with boot's own masks, plan the
 * same argv: the check adds no mask a separate identity could not lay.
 */
function unchanged(brain: string, homes: Parameters<typeof registerWorkerPrivateHomes>[1]["homes"], input: () => WorkerLaunch) {
  const planned = () => { try { return { argv: workerCommand(input()) }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; } };
  const before = planned();
  const dispose = registerWorkerPrivateHomes(brain, { homes });
  let after: ReturnType<typeof planned>;
  try { after = planned(); } finally { dispose(); }
  return { ok: "argv" in after, same: JSON.stringify(after) === JSON.stringify(before), ...("error" in after ? { error: after.error } : {}) };
}

/**
 * Boot for a brain under `root` (or at `brain`), its home and the server's
 * HOME. `reads` declares how a directory's filesystem reads, as a test may
 * (`WorkerFilesystemReads`); the namespace's own otherwise.
 */
function boot(root: string, serverHome: string, options: { brain?: string; reads?: WorkerFilesystemReads } = {}) {
  const brain = options.brain ?? join(root, "brain"), home = join(root, "google-home");
  const layout = googleHostLayout({ brainPath: brain, dbPath, serverHome });
  const masks = googleWorkerMasks(home, layout, { hold: true, ...options.reads });
  // What the app hands every maintenance worker: its operational state's masks, then the Google masks.
  const list = [...operationalStateMasks({ brainPath: brain, dbPath, privateStatePaths: [] }), ...masks.paths];
  return { brain, serverHome, layout, masks, result: {
    home, standalone: join(serverHome, ".local/share/brain/google"), masks: masks.paths, unreachable: masks.home.unreachable === true, held: typeof masks.home.descriptor === "number",
    check: checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home, ...options.reads }),
    plan: plan(brain, serverHome, [...new Set([...list, ...masks.serverPaths])], masks.serverPaths),
    // Preserve the old widening-control argv byte-for-byte, using only the separate identity's list.
    separatePlan: plan(brain, serverHome, list),
    // The control: the same list with the home's mask, which the launcher must widen over the brain.
    control: plan(brain, serverHome, [...list, home]),
    registered: {
      // An agent worker runs as the separate identity, with the separate identity's list.
      agent: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: list } })),
      // Credential-free maintenance the helper runs, with the same list.
      separateMaintenance: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths: list, separateIdentity: true } })),
      // Credentialed maintenance runs as the server, with the exact masks.
      serverMaintenance: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        maintenance: { network: false, credentials: true, home: { path: serverHome }, readPaths: [process.execPath], maskPaths: [...new Set([...list, ...masks.serverPaths])], exactMaskPaths: masks.serverPaths } })),
    },
  } };
}

/** Qualified credentialed maintenance plus the synchronous boundary path, which retains its unqualified walk. */
async function qualified(booted: ReturnType<typeof boot>, synchronous = false, parentRepository = false) {
  const { brain, serverHome, masks } = booted;
  const stateFile = parentRepository ? join(serverHome, "private-state/ui.db") : dbPath;
  const privateDirectory = join(serverHome, "private-state"), privateFile = join(serverHome, "native-loop.img");
  const nativeDirectory = join(serverHome, "native-private");
  writeFileSync(stateFile, "Penelope's private state");
  if (parentRepository) {
    writeFileSync(join(nativeDirectory, "checkpoint"), "Telemachus's private checkpoint");
    writeFileSync(privateFile, "Telemachus's private backing file");
  }
  const home = booted.result.home, token = join(home, GOOGLE_TOKEN_FILE);
  const standalone = booted.result.standalone, standaloneToken = join(standalone, GOOGLE_TOKEN_FILE);
  writeFileSync(token, "Odysseus's fixture credential", { mode: 0o600 });
  writeFileSync(standaloneToken, "Penelope's fixture credential", { mode: 0o600 });
  const hostHome = statSync(home), hostStandalone = statSync(standalone);
  const events: WorkerPrivateStateEvent[] = [];
  const boundary = createHostBoundary({ brainPath: brain, dbPath: stateFile, home: serverHome,
    nativeMaskPaths: [...masks.paths, ...(parentRepository ? [nativeDirectory, privateFile] : [])], serverMaskPaths: masks.serverPaths, history: () => true, privateStateEvents: event => events.push(event) });
  let startupView: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
  const before = unqualifiedLaunches().count;
  try {
    startupView = createFixtureWorkerStartupView(brain);
    const input = { ...boundary.maintenance, brainPath: brain, startupView,
      credentials: true, network: false, home: serverHome, env: { PATH: "/usr/bin:/bin" }, timeoutMs: watchdogMs(20_000),
      command: [process.execPath, "--no-install", "-e", `
        const fs = require("node:fs");
        const home = ${JSON.stringify(home)}, token = ${JSON.stringify(token)};
        const standalone = ${JSON.stringify(standalone)}, standaloneToken = ${JSON.stringify(standaloneToken)};
        const outcome = (operation, path) => { try { operation(path); return "ok"; } catch (error) { return error.code; } };
        const view = (path, device, inode) => {
          let info = null, entries = null;
          const stat = outcome(path => { info = fs.statSync(path); }, path);
          outcome(path => { entries = fs.readdirSync(path); }, path);
          return { stat, lstat: outcome(fs.lstatSync, path), entries,
            hostInode: info === null ? null : info.dev === device && info.ino === inode };
        };
        const capabilities = Object.fromEntries([...fs.readFileSync("/proc/self/status", "utf8").matchAll(/^(Cap(?:Inh|Prm|Eff|Bnd|Amb)):\\s*(\\w+)$/gm)].map(match => [match[1], match[2]]));
        console.log(JSON.stringify({ complete: "Odysseus reaches Ithaca", capabilities,
          table: fs.readFileSync("/proc/self/mountinfo", "utf8"),
          home: view(home, ${hostHome.dev}, ${hostHome.ino}),
          standalone: view(standalone, ${hostStandalone.dev}, ${hostStandalone.ino}),
          token: { stat: outcome(fs.statSync, token), lstat: outcome(fs.lstatSync, token) },
          standaloneToken: { stat: outcome(fs.statSync, standaloneToken), lstat: outcome(fs.lstatSync, standaloneToken) } }));
      `] };
    let result;
    if (parentRepository) {
      const gitExecutable = Bun.which("git")!;
      const init = gitResult(serverHome, "init", "-q");
      if (init.code !== 0) throw Error(init.stderr);
      // A real scratch query must still find its parent repository and ignore rule.
      writeFileSync(join(serverHome, ".gitignore"), "brain/.brain/scratch/\n");
      const privateInfo = statSync(privateDirectory), nativeInfo = statSync(nativeDirectory);
      const sink = "/opt/odysseus-observation.json", witness = "/opt/odysseus-mask-witness.ts";
      writeFileSync(sink, "");
      const errors = "/opt/odysseus-errors.txt"; writeFileSync(errors, "");
      // Only the fixture observation and error sinks are writable. The Git alias runs
      // inside brainGitSteps' namespace, after its automatic parent bind-back.
      const program = input.command.at(-1)!
        .replace('console.log(JSON.stringify({ complete:', 'fs.writeFileSync(' + JSON.stringify(sink) + ', JSON.stringify({ complete:')
        .replace('table: fs.readFileSync', `scratchExitCode: Bun.spawnSync([${JSON.stringify(gitExecutable)}, "-C", ${JSON.stringify(brain)}, "-c", ${JSON.stringify("safe.directory=" + serverHome)}, "check-ignore", "-q", "--no-index", "--", ".brain/scratch"], { stdout: "pipe", stderr: "pipe" }).exitCode,
          privateDirectory: view(${JSON.stringify(privateDirectory)}, ${privateInfo.dev}, ${privateInfo.ino}),
          nativeDirectory: view(${JSON.stringify(nativeDirectory)}, ${nativeInfo.dev}, ${nativeInfo.ino}),
          privateFile: (() => { try { return fs.readFileSync(${JSON.stringify(privateFile)}, "utf8"); } catch (error) { return error.code; } })(), table: fs.readFileSync`);
      writeFileSync(witness, program);
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const maintenance = { ...boundary.maintenance, startupView, writeFiles: [sink, errors] };
      const exitCode = brainGitSync(brain, ["-c", `alias.ithaca-mask-witness=!${quote(process.execPath)} --no-install --config=/dev/null --no-env-file ${quote(witness)} 2>${quote(errors)}`, "ithaca-mask-witness"], maintenance);
      result = { exitCode, stdout: readFileSync(sink, "utf8"), stderr: readFileSync(errors, "utf8") };
    } else result = synchronous
      ? await boundary.runSync({ argv: input.command, env: input.env, credentials: false, purpose: "Odysseus checks scratch", startupView, timeoutMs: input.timeoutMs })
      : await runMaintenanceWorker(input);
    if (result.exitCode === 0) {
      const payload = JSON.parse(result.stdout);
      const rows = parseMountinfo(payload.table);
      payload.sealed = rows?.some(row => row.point === WORKER_NAMESPACE_SEAL) === true;
      payload.home.fstype = rows?.find(row => row.point === home)?.fstype ?? null;
      payload.standalone.fstype = rows?.find(row => row.point === standalone)?.fstype ?? null;
      delete payload.table;
      result.stdout = JSON.stringify(payload);
    }
    return { ...result, registered: workerPrivateStateProviders(brain).length,
      unqualified: unqualifiedLaunches().count - before, events };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), events };
  } finally { startupView?.cleanup(); boundary.disposePrivateState?.(); }
}

const closed = boot("/opt/odysseus", "/opt/odysseus-server-home"), open = boot("/opt/ithaca", "/opt/ithaca-server-home");

/**
 * #5589 review F2: boot and the launcher judge a barrier by one rule. A
 * directory the worker identity cannot search hides a home only on a
 * filesystem whose kernel enforces its mode bits; `uncreditedAt` declares
 * one directory a FUSE mount without `default_permissions`, where it does
 * not, the rest as the namespace reads them. The planner's answer for the
 * root bind of an agent launch is read the same way, at the place boot left.
 */
const FUSE_SUPER_MAGIC = 0x65735546;
const uncreditedAt = (directory: string): WorkerFilesystemReads => ({
  statfs: path => ({ type: path === directory ? FUSE_SUPER_MAGIC : statfsSync(path).type }), mountinfo: () => "" });
function rootBindPlan(brain: string, home: string, name: string, reads: WorkerFilesystemReads = {}) {
  const dispose = registerWorkerPrivateHomes(brain, { homes: [{ path: home, name }] });
  try { return privateHomeMasks(brain, ["--ro-bind", "/", "/"], { separateIdentity: true, ...reads }); }
  catch (error) { return error instanceof WorkerPrivateHomeError ? `refused: ${error.reason}` : String(error); }
  finally { dispose(); }
}
const penelope = process.argv[2] ? undefined : (() => {
  const brain = "/opt/penelope-brain", serverHome = "/opt/penelope-server-home", reads = uncreditedAt("/opt/penelope");
  const credited = boot("/opt/penelope", serverHome, { brain }), uncredited = boot("/opt/penelope", serverHome, { brain, reads });
  // Odysseus's home behind an uncredited directory that also holds his brain: no mask there is safe to lay.
  const overBrain = boot("/opt/odysseus", "/opt/odysseus-server-home", { reads: uncreditedAt("/opt/odysseus") });
  const home = credited.result.home, name = credited.masks.homes[0]?.name ?? "";
  const overReads = uncreditedAt("/opt/odysseus");
  const result = {
    credited: credited.result, uncredited: uncredited.result, overBrain: overBrain.result,
    planner: { credited: rootBindPlan(brain, home, name), uncredited: rootBindPlan(brain, home, name, reads),
      // #5612: the root bind that holds Odysseus's home behind the uncredited directory, which boot could not mask.
      overBrain: rootBindPlan(overBrain.brain, overBrain.result.home, overBrain.masks.homes[0]?.name ?? "", overReads) },
    // Boot found the barrier credited; it is no longer: the check refuses as the launcher does.
    restated: checkGoogleHome(home, googleHomeAreas(credited.layout), { mask: credited.masks.home, ...reads }),
    // #5612: the same for the directory that also holds the brain, where no mask is safe to lay.
    restatedOverBrain: checkGoogleHome(closed.result.home, googleHomeAreas(closed.layout), { mask: closed.masks.home, ...overReads }),
  };
  credited.masks.close(); uncredited.masks.close(); overBrain.masks.close();
  return result;
})();
const parent = process.argv[2] === "parent" ? boot("/root/odysseus", "/root/odysseus") : undefined;
const launch = parent ? await qualified(parent, false, true) : process.argv[2] ? await qualified(process.argv[2] === "open" ? open : closed, process.argv[2] === "sync") : undefined;
// Opened to the worker identity after boot: the home boot left unmasked is reachable now.
chmodSync("/opt/odysseus", 0o755);
const reopened = checkGoogleHome(closed.result.home, googleHomeAreas(closed.layout), { mask: closed.masks.home });
closed.masks.close(); open.masks.close(); parent?.masks.close();
console.log(JSON.stringify({ uid: process.getuid?.(), closed: closed.result, open: open.result, reopened, launch, penelope }));
