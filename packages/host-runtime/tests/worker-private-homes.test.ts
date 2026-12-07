/**
 * Named private homes in the launcher's mount plan (#5540): a host registers
 * the homes it masked at boot, by name, and the operator settings whose paths
 * a worker may bind; every launch for that brain is refused when its finished
 * mount plan binds a home, or a path inside one, and, in a view that masks
 * nothing, a path that holds one. The refusal names the setting (or the
 * bind's role) and the home, never a path. Plans only: `workerCommand` is the
 * argv bubblewrap would run, so a bind it lists is in the worker's view.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { workerCommand, type WorkerLaunch } from "../src/server/worker-launcher.js";
import { registerWorkerPrivateHomes, workerPrivateHomeRefusal, WorkerPrivateHomeError } from "../src/server/worker-private-homes.js";

const ROOT = resolve(import.meta.dir, "../../..");
const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/**
 * A brain and, apart from it, a vault holding a Google home with a token file
 * and a sea chart. It lies under the repository's own tmp directory, below
 * the `/home` host mask, so a read path is bound back over it.
 */
function layout() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-private-homes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"), vault = join(root, "vault"), home = join(vault, "google-home"), token = join(home, "token.enc");
  mkdirSync(brain); mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(token, "Odysseus's fixture credential", { mode: 0o600 });
  writeFileSync(join(vault, "chart.md"), "The way home to Ithaca.\n");
  const mirror = join(root, "mirror.git"); mkdirSync(mirror);
  return { root, brain, vault, home, token, mirror };
}
type Layout = ReturnType<typeof layout>;

function register(f: Layout, settings: { setting: string; path: string }[] = []) {
  const dispose = registerWorkerPrivateHomes(f.brain, { homes: [{ path: f.home, name: CONFIGURED }], settings });
  cleanups.push(dispose);
  return dispose;
}

/** A governed agent worker whose backend added `readPaths` to its sandbox, under the home's mask. */
const agent = (f: Layout, readPaths: string[]): WorkerLaunch => ({
  brainPath: f.brain, command: [process.execPath, "--version"], env: { PATH: "/usr/bin:/bin" },
  sandbox: { brain: f.brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath, ...readPaths], maskPaths: [f.home] },
});
/** A Git transport worker: an empty root, no host mask. */
const transport = (f: Layout, writePaths: string[]): WorkerLaunch => ({
  brainPath: f.brain, command: ["/usr/bin/git", "--version"], env: { PATH: "/usr/bin:/bin" },
  transport: { mirror: f.mirror, readPaths: [], writePaths },
});

function plan(input: WorkerLaunch): { argv?: string[]; error?: unknown } {
  try { return { argv: workerCommand(input) }; } catch (error) { return { error }; }
}
/** Every bind source in a plan that is the home or lies inside it: what the worker would see of it. */
function homeBinds(argv: readonly string[] | undefined, f: Layout): string[] {
  return (argv ?? []).flatMap((arg, at) => ["--bind", "--ro-bind", "--bind-try", "--ro-bind-try"].includes(arg)
    && isWithin(f.home, realpathSync(argv![at + 1]!)) ? [argv![at + 1]!] : []);
}
const refusal = (outcome: { error?: unknown }) => outcome.error instanceof Error ? outcome.error.message : `planned: ${String(outcome.error)}`;

describe("named private homes in a launch's mount plan", () => {
  test("a read path inside a registered home refuses the launch, naming the setting and the home, never a path", () => {
    const f = layout();
    // The control: unregistered, the plan binds the token file back over the home's own mask.
    expect(homeBinds(plan(agent(f, [f.token])).argv, f), "UNREGISTERED_PLAN_BINDS_THE_HOME_CONTROL").toEqual([f.token]);
    register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: f.token }]);
    const refused = plan(agent(f, [f.token]));
    expect(refused.error, "HOME_BIND_REFUSED").toBeInstanceOf(WorkerPrivateHomeError);
    expect(refusal(refused), "HOME_BIND_REFUSAL_NAMES_THE_SETTING_AND_THE_HOME").toContain(`BRAIN_UI_EXEC_WRAPPER is ${CONFIGURED}, or a path inside it`);
    expect(refusal(refused), "HOME_BIND_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
  });

  test("a read path reached through a link into the home, or a setting naming the home itself, is refused too", () => {
    const f = layout();
    const link = join(f.root, "wrapper-link"); symlinkSync(f.token, link);
    register(f, [{ setting: "BRAIN_UI_EXEC_KILLER", path: link }]);
    expect(refusal(plan(agent(f, [link]))), "LINKED_HOME_BIND_REFUSED").toContain(`BRAIN_UI_EXEC_KILLER is ${CONFIGURED}, or a path inside it`);
    // No setting explains a bind of the home's own directory: it is named by its role.
    const unnamed = layout();
    register(unnamed);
    expect(refusal(plan(agent(unnamed, [unnamed.home]))), "UNNAMED_HOME_BIND_REFUSED_BY_ITS_ROLE").toContain(`A path this worker binds is ${CONFIGURED}, or a path inside it`);
  });

  test("in a masked view, a read path holding the home is bound, and the home's mask is laid again inside it", () => {
    const f = layout();
    register(f);
    const planned = plan(agent(f, [f.vault]));
    expect(planned.error, "HOLDING_READ_PATH_PLANNED").toBeUndefined();
    const argv = planned.argv!;
    const bound = argv.findIndex((arg, at) => arg === "--ro-bind" && argv[at + 1] === f.vault);
    expect(bound, "HOLDING_READ_PATH_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(argv.findIndex((arg, at) => at > bound && arg === "--tmpfs" && argv[at + 1] === f.home), "HOME_MASK_LAID_AGAIN_INSIDE_IT").toBeGreaterThan(bound);
  });

  test("a Git transport masks nothing, so a local remote that is, lies inside or holds the home is refused by its role", () => {
    const f = layout();
    expect(homeBinds(plan(transport(f, [f.home])).argv, f), "UNREGISTERED_TRANSPORT_BINDS_THE_HOME_CONTROL").toEqual([f.home]);
    register(f);
    for (const [remote, verb] of [[f.home, "is"], [join(f.home, "remote.git"), "is"], [f.vault, "holds"]] as const) {
      mkdirSync(remote, { recursive: true });
      const refused = plan(transport(f, [remote]));
      expect(refused.error, `TRANSPORT_HOME_BIND_REFUSED: ${verb}`).toBeInstanceOf(WorkerPrivateHomeError);
      expect(refusal(refused), `TRANSPORT_REFUSAL_NAMES_THE_REMOTE_AND_THE_HOME: ${verb}`).toContain(`The brain's local Git remote ${verb} ${CONFIGURED}`);
      expect(refusal(refused), `TRANSPORT_REFUSAL_NEVER_NAMES_A_PATH: ${verb}`).not.toContain(f.root);
    }
    // A remote apart from the home is planned as before.
    const apart = join(f.root, "remote.git"); mkdirSync(apart);
    expect(plan(transport(f, [apart])).error, "TRANSPORT_REMOTE_APART_FROM_THE_HOME_PLANNED").toBeUndefined();
  });

  test("a refusal is recognized by its brain from its exact message, and the disposer ends it", () => {
    const f = layout(), other = layout();
    const dispose = register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: f.token }]);
    const refused = plan(agent(f, [f.token])).error as WorkerPrivateHomeError;
    expect(refused, "REFUSAL_TO_RECOGNIZE").toBeInstanceOf(WorkerPrivateHomeError);
    expect(workerPrivateHomeRefusal(f.brain, refused.message), "REFUSAL_RECOGNIZED_FROM_ITS_MESSAGE").toEqual({ subject: "BRAIN_UI_EXEC_WRAPPER", home: CONFIGURED });
    expect(workerPrivateHomeRefusal(other.brain, refused.message), "REFUSAL_NOT_RECOGNIZED_FOR_ANOTHER_BRAIN").toBeUndefined();
    expect(workerPrivateHomeRefusal(f.brain, `${refused.message} `), "ONLY_AN_EXACT_MESSAGE_IS_RECOGNIZED").toBeUndefined();
    // Nothing is kept: once the host disposes its registration, the same plan binds the home again.
    dispose();
    expect(homeBinds(plan(agent(f, [f.token])).argv, f), "DISPOSED_REGISTRATION_CHECKS_NOTHING").toEqual([f.token]);
    expect(dirname(f.token)).toBe(f.home);
  });
});
