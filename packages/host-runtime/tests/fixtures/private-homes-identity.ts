/**
 * #5565: launch plans under a separate worker identity, run by
 * `worker-private-homes.test.ts` in a namespace of its own: `/opt` is a fresh
 * tmpfs outside every host mask (`HOST_MASKS`), and this process is its root
 * (uid 0 maps to the test's own user), so the directories it makes are
 * server-owned and the helper the test made is root-owned. Nothing runs the
 * helper: these are plans only (`workerCommand`). Prints one JSON line.
 *
 * Odysseus keeps his Google home on a shelf inside a keep only the server may
 * search (0700); the shelf and the home itself are open to anyone, the
 * permissive configuration a barrier above the bind would no longer protect.
 * Boot lays no mask for a home the separate identity cannot reach.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerCommand, type WorkerLaunch } from "../../src/server/worker-launcher.js";
import { registerWorkerPrivateHomes } from "../../src/server/worker-private-homes.js";

const brain = "/opt/odysseus/brain", keep = "/opt/odysseus/keep", shelf = join(keep, "shelf"), home = join(shelf, "google-home");
for (const [path, mode] of [["/opt/odysseus", 0o755], [brain, 0o755], [keep, 0o700], [shelf, 0o755], [home, 0o755]] as const) {
  mkdirSync(path, { recursive: true }); chmodSync(path, mode);
}
writeFileSync(join(home, "token.enc"), "Odysseus's fixture credential", { mode: 0o644 });

const command = [process.execPath, "--version"], env = { PATH: "/usr/bin:/bin" };
/** A governed agent worker with none of its homes masked, as boot leaves an unreachable one. */
const agent = (): WorkerLaunch => ({ brainPath: brain, command, env,
  sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: [] } });
/** A credential-free maintenance worker binding `storage` writable, as the separate identity or as the server. */
const maintenance = (storage: string, separateIdentity: boolean): WorkerLaunch => ({ brainPath: brain, command, env,
  maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths: [], writeDirectories: [storage], ...(separateIdentity ? { separateIdentity } : {}) } });

function plan(input: () => WorkerLaunch): { argv: string[] } | { error: string } {
  try { return { argv: workerCommand(input()) }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
/** The same launch planned with no home registered, then with Odysseus's home registered. */
function both(input: () => WorkerLaunch) {
  const unregistered = plan(input);
  const dispose = registerWorkerPrivateHomes(brain, { homes: [{ path: home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" }] });
  try { return { unregistered, registered: plan(input) }; } finally { dispose(); }
}

console.log(JSON.stringify({
  uid: process.getuid?.(), keep, shelf, home,
  agentRoot: both(agent),
  separateShelf: both(() => maintenance(shelf, true)),
  separateKeep: both(() => maintenance(keep, true)),
  serverKeep: both(() => maintenance(keep, false)),
}));
