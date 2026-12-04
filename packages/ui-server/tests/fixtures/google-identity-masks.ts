/**
 * #4206: the host's Google masks under a separate worker identity, run by
 * `google-credential.test.ts` in a namespace of its own: `/opt` is a fresh
 * tmpfs and this process is its root (uid 0 maps to the test's own user), so
 * the layouts below lie outside every host mask (`HOST_MASKS`) and the
 * launcher's widening runs for real, with no second user. Credentialed and
 * synchronous maintenance run as the server, so the identity helper is only qualified,
 * never run. Prints one JSON line.
 */
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_TOKEN_FILE } from "@schlessera/brain-common/internal/google-token";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { runMaintenanceWorker } from "../../../host-runtime/src/server/maintenance-worker.js";
import { parseMountinfo, WORKER_NAMESPACE_SEAL } from "../../../host-runtime/src/server/namespace-qualification.js";
import { workerCommand } from "../../../host-runtime/src/server/worker-launcher.js";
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

function boot(root: string, serverHome: string) {
  const brain = join(root, "brain"), home = join(root, "google-home");
  const layout = googleHostLayout({ brainPath: brain, dbPath, serverHome });
  const masks = googleWorkerMasks(home, layout, { hold: true });
  // What the app hands every maintenance worker: its operational state's masks, then the Google masks.
  const list = [...operationalStateMasks({ brainPath: brain, dbPath, privateStatePaths: [] }), ...masks.paths];
  return { brain, serverHome, layout, masks, result: {
    home, standalone: join(serverHome, ".local/share/brain/google"), masks: masks.paths, unreachable: masks.home.unreachable === true, held: typeof masks.home.descriptor === "number",
    check: checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home }),
    plan: plan(brain, serverHome, [...new Set([...list, ...masks.serverPaths])], masks.serverPaths),
    // Preserve the old widening-control argv byte-for-byte, using only the separate identity's list.
    separatePlan: plan(brain, serverHome, list),
    // The control: the same list with the home's mask, which the launcher must widen over the brain.
    control: plan(brain, serverHome, [...list, home]),
  } };
}

/** Qualified credentialed maintenance plus the synchronous boundary path, which retains its unqualified walk. */
async function qualified(booted: ReturnType<typeof boot>, synchronous = false) {
  const { brain, serverHome, masks } = booted;
  writeFileSync(dbPath, "Penelope's private state");
  const home = booted.result.home, token = join(home, GOOGLE_TOKEN_FILE);
  const standalone = booted.result.standalone, standaloneToken = join(standalone, GOOGLE_TOKEN_FILE);
  writeFileSync(token, "Odysseus's fixture credential", { mode: 0o600 });
  writeFileSync(standaloneToken, "Penelope's fixture credential", { mode: 0o600 });
  const hostHome = statSync(home), hostStandalone = statSync(standalone);
  const events: WorkerPrivateStateEvent[] = [];
  const boundary = createHostBoundary({ brainPath: brain, dbPath, home: serverHome,
    nativeMaskPaths: masks.paths, serverMaskPaths: masks.serverPaths, history: () => true, privateStateEvents: event => events.push(event) });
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
    const result = synchronous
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
const launch = process.argv[2] ? await qualified(process.argv[2] === "open" ? open : closed, process.argv[2] === "sync") : undefined;
// Opened to the worker identity after boot: the home boot left unmasked is reachable now.
chmodSync("/opt/odysseus", 0o755);
const reopened = checkGoogleHome(closed.result.home, googleHomeAreas(closed.layout), { mask: closed.masks.home });
closed.masks.close(); open.masks.close();
console.log(JSON.stringify({ uid: process.getuid?.(), closed: closed.result, open: open.result, reopened, launch }));
