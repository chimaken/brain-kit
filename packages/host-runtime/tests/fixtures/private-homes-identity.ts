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
 *
 * The keep is also judged as another user's directory (#5565 review F10):
 * there the server runs as uid 4242, so the keep this process (uid 0) made is
 * root's, as a server that is not root sees root's 0700 directory; and a
 * probe verified the worker identity's uid, or none did.
 */
import { spyOn } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as launcher from "../../src/server/worker-launcher.js";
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

/**
 * The governed agent launch's root bind, with the keep at `mode` owned by
 * another user: this server runs as uid 4242 here. `workerUid` is the uid a
 * probe verified for the worker identity, or none.
 */
function foreignKeep(mode: number, workerUid?: number) {
  const getuid = process.getuid;
  process.getuid = () => 4242;
  const verified = workerUid === undefined ? undefined
    : spyOn(launcher, "verifiedWorkerIdentity").mockReturnValue({ identity: "separate_uid", workerUid });
  chmodSync(keep, mode);
  try { return both(agent); } finally { chmodSync(keep, 0o700); verified?.mockRestore(); process.getuid = getuid; }
}

console.log(JSON.stringify({
  uid: process.getuid?.(), keep, shelf, home,
  agentRoot: both(agent),
  separateShelf: both(() => maintenance(shelf, true)),
  separateKeep: both(() => maintenance(keep, true)),
  serverKeep: both(() => maintenance(keep, false)),
  foreignVerified: foreignKeep(0o700, 1001),
  foreignUnverified: foreignKeep(0o700),
  foreignWorkerOwns: foreignKeep(0o700, 0),
  foreignGroupSearches: foreignKeep(0o710, 1001),
  foreignOthersSearch: foreignKeep(0o701, 1001),
}));
