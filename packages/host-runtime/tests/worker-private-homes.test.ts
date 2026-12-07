/**
 * Named private homes in the launcher's mount plan (#5540, #5565): a host
 * registers the homes it masked at boot, by name, and the operator settings
 * whose paths a worker may bind; every launch in the process is checked
 * against the homes every brain registered. A finished mount plan that binds
 * a home, or a path inside one, refuses the launch, naming the setting (or
 * the bind's role) and the home, never a path, as does a bind that holds a
 * home now a symbolic link, or holds one in a Git transport; any other bind
 * that holds a home gets the home's mask inside it unless the table already
 * hides the home there.
 * Plans only: `workerCommand` is the argv bubblewrap would run, so a bind it
 * lists is in the worker's view.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { dlopen, ptr, read } from "bun:ffi";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { workerCommand, type WorkerLaunch } from "../src/server/worker-launcher.js";
import { privateHomeMasks, registerWorkerPrivateHomes, workerPrivateHomeRefusal, WorkerPrivateHomeError } from "../src/server/worker-private-homes.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";

const ROOT = resolve(import.meta.dir, "../../..");
const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** An access ACL as `setfacl` would write it, set through the kernel's own attribute: `setfacl` is not on every host. */
type Acl = { users?: [uid: number, perm: number][]; groups?: [gid: number, perm: number][]; mask: number };
const libc = dlopen("libc.so.6", {
  lsetxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
});
/** Sets `acl` on `path` (owner rwx, owning group and others nothing): 0, or the kernel's error number. */
function setAcl(path: string, acl: Acl): number {
  const named = (tag: number, entries: [number, number][] = []) =>
    [...entries].sort(([a], [b]) => a - b).map(([id, perm]): [number, number, number] => [tag, perm, id]);
  const none = 0xffffffff;
  const entries: [tag: number, perm: number, id: number][] = [
    [0x01, 0o7, none], ...named(0x02, acl.users), [0x04, 0, none], ...named(0x08, acl.groups), [0x10, acl.mask, none], [0x20, 0, none],
  ];
  const value = Buffer.alloc(4 + 8 * entries.length);
  value.writeUInt32LE(2, 0);
  entries.forEach(([tag, perm, id], at) => { value.writeUInt16LE(tag, 4 + 8 * at); value.writeUInt16LE(perm, 6 + 8 * at); value.writeUInt32LE(id, 8 + 8 * at); });
  const set = libc.symbols.lsetxattr(ptr(Buffer.from(`${path}\0`)), ptr(Buffer.from("system.posix_acl_access\0")), ptr(value), value.length, 0);
  return set === 0 ? 0 : read.i32(libc.symbols.__errno_location()!, 0);
}
/**
 * The one uid and gid an ACL here may name: the test runner's user namespace
 * maps only its own, and the kernel refuses an entry for an id it cannot map.
 */
const MAPPED_UID = process.getuid!(), MAPPED_GID = process.getgid!();
/** Why the ACL cases cannot run here, or nothing: they need a filesystem that keeps an access ACL under the checkout. */
const NO_ACL = (() => {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const probe = mkdtempSync(join(ROOT, "tmp/odysseus-acl-probe-"));
  try {
    const error = setAcl(probe, { users: [[MAPPED_UID, 0o1]], mask: 0o1 });
    return error ? `the filesystem under the checkout keeps no access ACL (errno ${error})` : undefined;
  } finally { rmSync(probe, { recursive: true, force: true }); }
})();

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

/** A governed agent worker whose backend added `readPaths` to its sandbox, under the home's mask unless `maskPaths` says otherwise. */
const agent = (f: Layout, readPaths: string[], maskPaths: string[] = [f.home]): WorkerLaunch => ({
  brainPath: f.brain, command: [process.execPath, "--version"], env: { PATH: "/usr/bin:/bin" },
  sandbox: { brain: f.brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath, ...readPaths], maskPaths },
});
/** A Git transport worker: an empty root, no host mask. */
const transport = (f: Layout, writePaths: string[], readPaths: string[] = []): WorkerLaunch => ({
  brainPath: f.brain, command: ["/usr/bin/git", "--version"], env: { PATH: "/usr/bin:/bin" },
  transport: { mirror: f.mirror, readPaths, writePaths },
});
/**
 * A restricted agent worker: an empty root, its explicit read paths and its
 * inference relay, a private directory holding the server's socket (in the
 * system temp area: a socket's path is short).
 */
function restricted(f: Layout, readPaths: string[]): WorkerLaunch {
  const relay = mkdtempSync(join(tmpdir(), "odysseus-relay-")); chmodSync(relay, 0o700);
  const server = Bun.serve({ unix: join(relay, "relay.sock"), fetch: () => new Response("ithaca") });
  chmodSync(join(relay, "relay.sock"), 0o600);
  cleanups.push(() => { server.stop(true); rmSync(relay, { recursive: true, force: true }); });
  return { brainPath: f.brain, command: [process.execPath, "--version"], env: { PATH: "/usr/bin:/bin" },
    restricted: { readPaths: [process.execPath, ...readPaths], inferenceDir: relay } };
}

function plan(input: WorkerLaunch): { argv?: string[]; error?: unknown } {
  try { return { argv: workerCommand(input) }; } catch (error) { return { error }; }
}
/** Every bind source in a plan that is the home or lies inside it: what the worker would see of it. */
function homeBinds(argv: readonly string[] | undefined, f: Layout): string[] {
  return (argv ?? []).flatMap((arg, at) => ["--bind", "--ro-bind", "--bind-try", "--ro-bind-try"].includes(arg)
    && isWithin(f.home, realpathSync(argv![at + 1]!)) ? [argv![at + 1]!] : []);
}
const refusal = (outcome: { error?: unknown }) => outcome.error instanceof Error ? outcome.error.message : `planned: ${String(outcome.error)}`;

/**
 * Where the worker would see a home, read off a finished plan the way
 * bubblewrap lays it: a bind whose source is the home or lies inside it, and
 * a bind whose source holds it, at the home's place inside that bind, unless
 * a later mount lands on that place or a directory above it (a later bind is
 * read the same way on its own). bubblewrap skips a `--*-try` bind whose
 * source is missing: it shows and covers nothing.
 */
function shownHomes(argv: readonly string[] | undefined, homes: readonly string[]): string[] {
  const mounts: { at: number; source?: string; target: string; mounted: boolean }[] = [];
  const plan = argv ?? [];
  for (let at = 0; at < plan.length; at++) {
    if (["--bind", "--ro-bind", "--bind-try", "--ro-bind-try", "--dev-bind", "--dev-bind-try"].includes(plan[at]!)) {
      mounts.push({ at, source: plan[at + 1]!, target: plan[at + 2]!, mounted: !plan[at]!.endsWith("-try") || existsSync(plan[at + 1]!) }); at += 2;
    } else if (["--tmpfs", "--proc", "--dev", "--mqueue"].includes(plan[at]!)) { mounts.push({ at, target: plan[at + 1]!, mounted: true }); at += 1; }
  }
  return mounts.flatMap(mount => {
    if (mount.source === undefined || !mount.mounted) return [];
    let source = mount.source;
    try { source = realpathSync(source); } catch { /* as written */ }
    return homes.flatMap(home => {
      if (isWithin(home, source)) return [`${mount.source} is or lies inside ${home}`];
      if (!isWithin(source, home, { trailingSeparator: "boundary" })) return [];
      const place = join(mount.target, relative(source, home));
      return mounts.some(later => later.at > mount.at && later.mounted && isWithin(later.target, place, { trailingSeparator: "boundary" })) ? [] : [`${mount.source} shows ${home} at ${place}`];
    });
  });
}
/** The argv position of the first `option source target` triple, or -1. */
const bindAt = (argv: readonly string[], option: string, source: string, target = source) =>
  argv.findIndex((arg, at) => arg === option && argv[at + 1] === source && argv[at + 2] === target);
/** Whether a read-only empty tmpfs is laid at `place` after position `after`. */
const maskedAfter = (argv: readonly string[], place: string, after: number) =>
  argv.some((arg, at) => at > after && arg === "--tmpfs" && argv[at + 1] === place && argv[at + 2] === "--remount-ro" && argv[at + 3] === place);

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

  test("a Git transport masks nothing and gets no mask: a local remote or mirror that is, lies inside or holds the home is refused by its role", () => {
    const f = layout();
    expect(homeBinds(plan(transport(f, [f.home])).argv, f), "UNREGISTERED_TRANSPORT_BINDS_THE_HOME_CONTROL").toEqual([f.home]);
    expect(shownHomes(plan(transport(f, [f.vault])).argv, [f.home]), "UNREGISTERED_TRANSPORT_SHOWS_THE_HOME_IT_HOLDS_CONTROL").toEqual([`${f.vault} shows ${f.home} at ${f.home}`]);
    register(f);
    for (const remote of [f.home, join(f.home, "remote.git")]) {
      mkdirSync(remote, { recursive: true });
      const refused = plan(transport(f, [remote]));
      expect(refused.error, `TRANSPORT_HOME_BIND_REFUSED: ${remote === f.home ? "home" : "inside"}`).toBeInstanceOf(WorkerPrivateHomeError);
      expect(refusal(refused), "TRANSPORT_REFUSAL_NAMES_THE_REMOTE_AND_THE_HOME").toContain(`The brain's local Git remote is ${CONFIGURED}, or a path inside it`);
      expect(refusal(refused), "TRANSPORT_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
    }
    // #5565 review F8: a mask inside the remote could hide its hooks or storage and change what the push does, so it is refused, as #5540 did.
    const holding = plan(transport(f, [f.vault]));
    expect(holding.error, "TRANSPORT_REMOTE_HOLDING_THE_HOME_REFUSED").toBeInstanceOf(WorkerPrivateHomeError);
    expect(refusal(holding), "TRANSPORT_HOLDING_REFUSAL_NAMES_THE_REMOTE_AND_THE_HOME").toContain(`The brain's local Git remote holds ${CONFIGURED}: the Git transport would see that home`);
    expect(refusal(holding), "TRANSPORT_HOLDING_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
    expect(workerPrivateHomeRefusal(f.brain, refusal(holding)), "TRANSPORT_HOLDING_REFUSAL_RECOGNIZED").toEqual({ subject: "The brain's local Git remote", home: CONFIGURED });
    const mirrored = plan(transport({ ...f, mirror: f.vault }, []));
    expect(refusal(mirrored), "TRANSPORT_MIRROR_HOLDING_THE_HOME_REFUSED").toContain(`The Git transport's mirror holds ${CONFIGURED}`);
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

/** A credential-free maintenance worker (the sync worker's envelope) whose host storage `writeDirectories` is bound writable, under the home's mask. */
const maintenance = (f: Layout, writeDirectories: string[], maskPaths: string[] = [f.home]): WorkerLaunch => ({
  brainPath: f.brain, command: [process.execPath, "--version"], env: { PATH: "/usr/bin:/bin" },
  maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths, writeDirectories },
});

/** Every launch below is planned twice: registered and not. The same argv means the check added nothing. */
function samePlan(f: Layout, input: () => WorkerLaunch): { registered: string[] | string; unregistered: string[] | string } {
  const outcome = () => { const planned = plan(input()); return planned.argv ?? refusal(planned); };
  const unregistered = outcome();
  const dispose = register(f);
  const registered = outcome();
  dispose();
  return { registered, unregistered };
}

describe("a bind that holds a registered home (#5565)", () => {
  test("a full-view read bind holding a home no mask covers gets the home's mask inside it, under every name it binds", () => {
    const f = layout();
    const alias = join(f.root, "vault-link"); symlinkSync(f.vault, alias);
    // The control: unregistered, the plan binds the vault back with the home in it, under both names.
    expect(shownHomes(plan(agent(f, [alias], [])).argv, [f.home]), "UNREGISTERED_PARENT_READ_BIND_SHOWS_THE_HOME_CONTROL")
      .toEqual([`${f.vault} shows ${f.home} at ${f.home}`, `${f.vault} shows ${f.home} at ${join(alias, "google-home")}`]);
    register(f);
    const planned = plan(agent(f, [alias], []));
    expect(planned.error, "PARENT_READ_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!;
    const bound = bindAt(argv, "--ro-bind", f.vault), aliased = bindAt(argv, "--ro-bind", f.vault, alias);
    expect([bound, aliased].every(at => at > -1), "PARENT_READ_BIND_BOUND_UNDER_BOTH_NAMES_CONTROL").toBe(true);
    expect(maskedAfter(argv, f.home, bound), "HOME_MASKED_INSIDE_A_PARENT_READ_BIND").toBe(true);
    expect(maskedAfter(argv, join(alias, "google-home"), aliased), "HOME_MASKED_INSIDE_A_PARENT_READ_BIND_ALIAS").toBe(true);
    expect(shownHomes(argv, [f.home]), "FULL_VIEW_PLAN_SHOWS_NO_HOME").toEqual([]);
  });

  test("a maintenance write bind holding a home gets the home's mask inside it, after the bind that the host mask preceded", () => {
    const f = layout();
    expect(shownHomes(plan(maintenance(f, [f.vault])).argv, [f.home]), "UNREGISTERED_MAINTENANCE_WRITE_BIND_SHOWS_THE_HOME_CONTROL")
      .toEqual([`${f.vault} shows ${f.home} at ${f.home}`]);
    register(f);
    const planned = plan(maintenance(f, [f.vault]));
    expect(planned.error, "MAINTENANCE_WRITE_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!, bound = bindAt(argv, "--bind", f.vault);
    expect(bound, "MAINTENANCE_WRITE_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argv, f.home, bound), "HOME_MASKED_INSIDE_A_MAINTENANCE_WRITE_BIND").toBe(true);
    expect(shownHomes(argv, [f.home]), "MAINTENANCE_PLAN_SHOWS_NO_HOME").toEqual([]);
  });

  test("a home replaced by a file since boot is covered by a file mask inside a bind that holds it", () => {
    const f = layout();
    rmSync(f.home, { recursive: true }); writeFileSync(f.home, "Odysseus's misplaced credential");
    register(f);
    const planned = plan(agent(f, [f.vault], []));
    expect(planned.error, "PARENT_BIND_OF_A_FILE_HOME_PLANNED").toBeUndefined();
    const argv = planned.argv!, bound = bindAt(argv, "--ro-bind", f.vault);
    expect(argv.some((arg, at) => at > bound && arg === "--ro-bind" && argv[at + 1] === "/dev/null" && argv[at + 2] === f.home), "FILE_HOME_COVERED_BY_A_FILE_MASK").toBe(true);
  });

  test("every launch whose table already hides the home plans exactly as before: the initial root bind, a re-laid mask, the host mask", () => {
    const f = layout();
    // The root bind holds every home; the boot mask (or the /home host mask) covers it.
    const root = samePlan(f, () => agent(f, []));
    expect(Array.isArray(root.registered) && bindAt(root.registered, "--ro-bind", "/") > -1, "ROOT_BIND_PLANNED_CONTROL").toBe(true);
    expect(root.registered, "ROOT_BIND_PLAN_UNCHANGED").toEqual(root.unregistered);
    // A read path holding the home, where the launcher already lays the home's mask again inside it.
    const relaid = samePlan(f, () => agent(f, [f.vault]));
    expect(relaid.registered, "RELAID_MASK_PLAN_UNCHANGED").toEqual(relaid.unregistered);
    // Maintenance as the server: the home's exact mask, then nothing binds over it.
    const exact = samePlan(f, () => ({ ...maintenance(f, []), maintenance: { ...maintenance(f, []).maintenance!, exactMaskPaths: [f.home] } }));
    expect(exact.registered, "SERVER_MAINTENANCE_PLAN_UNCHANGED").toEqual(exact.unregistered);
  });
});

describe("a registered home that is now a symbolic link (#5565)", () => {
  /** The home moved aside within its vault, a relative link left at its registered place. */
  function linkHome(f: Layout) {
    const moved = join(f.vault, "moved-home");
    renameSync(f.home, moved); symlinkSync("moved-home", f.home);
    return () => { rmSync(f.home); renameSync(moved, f.home); };
  }
  const LINKED = `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one: a worker could see whatever the link points to`;

  const launches: [name: string, input: (f: Layout) => WorkerLaunch, subject: string][] = [
    ["agent root bind", f => agent(f, [], []), "A path this worker binds"],
    ["agent root bind under the boot mask", f => agent(f, []), "A path this worker binds"],
    ["agent read path", f => agent(f, [f.vault], []), "A path this worker binds"],
    ["maintenance write bind", f => maintenance(f, [f.vault], []), "A path this worker binds"],
    ["maintenance write bind under the boot mask", f => maintenance(f, [f.vault]), "A path this worker binds"],
    ["transport remote", f => transport(f, [f.vault]), "The brain's local Git remote"],
  ];
  for (const [name, input, subject] of launches) test(`a launch whose bind holds the link's place refuses, by the bind's role and the home, never a path: ${name}`, () => {
    const f = layout();
    const wrapper = join(f.root, "odysseus-wrapper"); writeFileSync(wrapper, "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: wrapper }]);
    const restore = linkHome(f);
    const refused = plan(input(f));
    expect(refused.error, `LINKED_HOME_REFUSED: ${name}`).toBeInstanceOf(WorkerPrivateHomeError);
    // The root holds every setting's path too; it names none of them.
    expect(refusal(refused), `LINKED_HOME_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME: ${name}`).toContain(`${subject} ${LINKED}`);
    expect(refusal(refused), `LINKED_HOME_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(f.root);
    expect(workerPrivateHomeRefusal(f.brain, refusal(refused)), `LINKED_HOME_REFUSAL_RECOGNIZED: ${name}`).toEqual({ subject, home: CONFIGURED });
    // Nothing is kept, and the link was the cause: with the home back in place, an agent or
    // maintenance launch plans, and the transport refuses it as held.
    restore();
    const inPlace = plan(input(f));
    if (name.startsWith("transport")) expect(refusal(inPlace), `RESTORED_HOME_REFUSED_AS_HELD: ${name}`).toContain(`holds ${CONFIGURED}: the Git transport`);
    else expect(inPlace.error, `RESTORED_HOME_PLANS_AGAIN: ${name}`).toBeUndefined();
  });

  test("only a launch whose bind holds the link's place refuses: a transport apart from it plans", () => {
    const f = layout();
    register(f);
    linkHome(f);
    const apart = join(f.root, "remote.git"); mkdirSync(apart);
    expect(plan(transport(f, [apart])).error, "LINKED_HOME_LEAVES_A_TRANSPORT_APART_PLANNED").toBeUndefined();
  });
});

describe("a registered home moved behind a symbolic link, judged where it now resolves (#5580)", () => {
  type Displaced = { moved: string; restore: () => void };
  /** The home moved aside within its vault, a relative link left at its registered place: `moved` is the home's new place. */
  function linkHome(f: Layout): Displaced {
    const moved = join(f.vault, "moved-home");
    renameSync(f.home, moved); symlinkSync("moved-home", f.home);
    return { moved, restore: () => { rmSync(f.home); renameSync(moved, f.home); } };
  }
  /**
   * The vault, the home's parent, moved aside, a relative link left in its
   * place: the home is still a directory at its registered path, through the
   * link. `moved` is the vault's new place, holding the home.
   */
  function linkParent(f: Layout): Displaced {
    const moved = join(f.root, "vault-moved");
    renameSync(f.vault, moved); symlinkSync("vault-moved", f.vault);
    return { moved, restore: () => { rmSync(f.vault); renameSync(moved, f.vault); } };
  }
  const REACHES = `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one: a worker could see whatever the link points to`;
  const BOUND = "A path this worker binds";

  // Each launch shows the home's content wherever the link now leads it; the planners canonicalize these paths first.
  const launches: [name: string, displace: (f: Layout) => Displaced, input: (f: Layout, d: Displaced) => WorkerLaunch, subject: string][] = [
    ["moved home, restricted read path naming its registered place", linkHome, f => restricted(f, [f.home]), BOUND],
    ["moved home, restricted read path at its new place", linkHome, (f, d) => restricted(f, [d.moved]), BOUND],
    ["moved home, transport read path naming its registered place", linkHome, f => transport(f, [], [f.home]), "A path the Git transport reads"],
    ["moved home, transport remote at its new place", linkHome, (f, d) => transport(f, [d.moved]), "The brain's local Git remote"],
    ["moved home, agent read path at its new place", linkHome, (f, d) => agent(f, [d.moved], []), BOUND],
    ["moved home, maintenance write bind at its new place", linkHome, (f, d) => maintenance(f, [d.moved], []), BOUND],
    ["linked parent, agent root bind", linkParent, f => agent(f, [], []), BOUND],
    ["linked parent, agent root bind under the boot mask", linkParent, f => agent(f, []), BOUND],
    ["linked parent, agent read path at the resolved parent", linkParent, (f, d) => agent(f, [d.moved], []), BOUND],
    ["linked parent, maintenance write bind at the resolved parent", linkParent, (f, d) => maintenance(f, [d.moved], []), BOUND],
    ["linked parent, restricted read path at the resolved parent", linkParent, (f, d) => restricted(f, [d.moved]), BOUND],
    ["linked parent, restricted read path naming the home's registered place", linkParent, f => restricted(f, [f.home]), BOUND],
    ["linked parent, transport remote at the resolved parent", linkParent, (f, d) => transport(f, [d.moved]), "The brain's local Git remote"],
  ];
  for (const [name, displace, input, subject] of launches) test(`a launch that reaches the home where it now resolves refuses, by the bind's role and the home, never a path: ${name}`, () => {
    const f = layout();
    const dispose = register(f);
    const d = displace(f);
    const refused = plan(input(f, d));
    expect(refused.error, `DISPLACED_HOME_REFUSED: ${name}`).toBeInstanceOf(WorkerPrivateHomeError);
    expect(refusal(refused), `DISPLACED_HOME_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME: ${name}`).toContain(`${subject} ${REACHES}`);
    expect(refusal(refused), `DISPLACED_HOME_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(f.root);
    expect(workerPrivateHomeRefusal(f.brain, refusal(refused)), `DISPLACED_HOME_REFUSAL_RECOGNIZED: ${name}`).toEqual({ subject, home: CONFIGURED });
    // The control: unregistered, the same launch plans, so the home was its only cause.
    dispose();
    expect(plan(input(f, d)).error, `DISPLACED_HOME_LAUNCH_PLANS_UNREGISTERED_CONTROL: ${name}`).toBeUndefined();
  });

  test("a launch apart from the home and from where it now resolves plans, and with the parent back in place the launch is judged as before", () => {
    const f = layout();
    register(f);
    const d = linkParent(f);
    const apart = join(f.root, "remote.git"); mkdirSync(apart);
    expect(plan(transport(f, [apart])).error, "DISPLACED_HOME_LEAVES_A_TRANSPORT_APART_PLANNED").toBeUndefined();
    expect(plan(restricted(f, [f.mirror])).error, "DISPLACED_HOME_LEAVES_A_RESTRICTED_READ_APART_PLANNED").toBeUndefined();
    // Nothing is kept: the vault back in place, its bind is masked again, and the agent's root bind plans.
    d.restore();
    expect(plan(agent(f, [], [])).error, "RESTORED_PARENT_ROOT_BIND_PLANS_AGAIN").toBeUndefined();
    expect(refusal(plan(transport(f, [f.vault]))), "RESTORED_PARENT_REMOTE_REFUSED_AS_HELD").toContain(`holds ${CONFIGURED}: the Git transport`);
  });
});

describe("an optional bind in a finished plan (#5565)", () => {
  test("a --*-try bind whose source is missing is never laid, so it covers no home's place; one whose source exists does", () => {
    const f = layout();
    register(f);
    const missing = join(f.root, "missing"), present = join(f.root, "present"); mkdirSync(present);
    const parent = ["--ro-bind", f.vault, "/ithaca"], mask = ["--tmpfs", "/ithaca/google-home", "--remount-ro", "/ithaca/google-home"];
    expect(privateHomeMasks(f.brain, parent), "PARENT_BIND_ALONE_MASKED_CONTROL").toEqual(mask);
    for (const option of ["--ro-bind-try", "--bind-try", "--dev-bind-try"]) {
      expect(privateHomeMasks(f.brain, [...parent, option, missing, "/ithaca"]), `MISSING_TRY_BIND_COVERS_NOTHING: ${option}`).toEqual(mask);
      expect(privateHomeMasks(f.brain, [...parent, option, present, "/ithaca"]), `PRESENT_TRY_BIND_COVERS_THE_PLACE_CONTROL: ${option}`).toEqual([]);
    }
    // The test's own oracle reads a plan the same way.
    expect(shownHomes([...parent, "--ro-bind-try", missing, "/ithaca"], [f.home]), "ORACLE_MISSING_TRY_BIND_COVERS_NOTHING").toEqual([`${f.vault} shows ${f.home} at /ithaca/google-home`]);
    expect(shownHomes([...parent, "--ro-bind-try", present, "/ithaca"], [f.home]), "ORACLE_PRESENT_TRY_BIND_COVERS_CONTROL").toEqual([]);
  });

  test("a --*-try bind whose missing source lies inside a home refuses nothing; one that may be laid is judged (#5580)", () => {
    const f = layout();
    register(f);
    const missing = join(f.home, "missing"), locked = join(f.home, "locked"), inner = join(locked, "inner");
    mkdirSync(inner, { recursive: true }); chmodSync(locked, 0o000);
    cleanups.push(() => chmodSync(locked, 0o700));
    const outcome = (mounts: string[]) => {
      try { return privateHomeMasks(f.brain, mounts); } catch (error) { return error instanceof WorkerPrivateHomeError ? `refused: ${error.reason}` : String(error); }
    };
    for (const option of ["--ro-bind-try", "--bind-try", "--dev-bind-try"]) {
      // bubblewrap skips it, so it shows nothing.
      expect(outcome([option, missing, "/ithaca"]), `MISSING_TRY_SOURCE_INSIDE_A_HOME_TAKES_NO_PART: ${option}`).toEqual([]);
      // The controls: one whose source is there is the home's, and one this process may not look at might be there for another identity.
      expect(outcome([option, f.token, "/ithaca"]), `PRESENT_TRY_SOURCE_INSIDE_A_HOME_REFUSED_CONTROL: ${option}`).toBe("refused: is");
      expect(outcome([option, inner, "/ithaca"]), `UNREADABLE_TRY_SOURCE_INSIDE_A_HOME_REFUSED: ${option}`).toBe("refused: is");
    }
  });
});

describe("a separate worker identity and a home it cannot reach (#5565)", () => {
  type Planned = { argv: string[] } | { error: string };
  type Pair = { unregistered: Planned; registered: Planned };
  /**
   * The plans of `fixtures/private-homes-identity.ts`, made in a namespace
   * where this test's user is root, so the keep it makes is server-owned and
   * the helper this test makes is root-owned; `/opt` lies outside every host
   * mask, so no host mask hides the home either.
   */
  function identityPlans() {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-identity-homes-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const helper = join(root, "identity-helper");
    writeFileSync(helper, "#!/bin/sh\nexit 1\n"); chmodSync(helper, 0o755);
    const result = Bun.spawnSync([Bun.which("bwrap")!, "--unshare-user", "--uid", "0", "--gid", "0", "--unshare-net", "--die-with-parent",
      "--ro-bind", "/", "/", "--tmpfs", "/opt", "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev",
      "--setenv", "TMPDIR", "/tmp", "--setenv", "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "0", "--setenv", "BRAIN_UI_WORKER_IDENTITY_HELPER", helper,
      "--", process.execPath, "--no-install", "--config=/dev/null", "--no-env-file", join(import.meta.dir, "fixtures/private-homes-identity.ts")],
    { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: watchdogMs(60_000) });
    expect(result.exitCode, `IDENTITY_FIXTURE_RAN: ${result.stderr.toString()}`).toBe(0);
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as
      { uid: number; keep: string; shelf: string; home: string; agentRoot: Pair; separateShelf: Pair; separateKeep: Pair; serverKeep: Pair } &
      Record<"foreignVerified" | "foreignUnverified" | "foreignWorkerOwns" | "foreignGroupSearches" | "foreignOthersSearch", Pair>;
  }
  const argvOf = (planned: Planned, label: string) => {
    expect("argv" in planned ? "planned" : planned.error, label).toBe("planned");
    return "argv" in planned ? planned.argv : [];
  };

  test("a bind below the keep that holds a permissive home gets the home's mask; the permission barrier it skips is not relied on", () => {
    const seen = identityPlans();
    expect(seen.uid, "NAMESPACE_ROOT_IS_THE_SERVER").toBe(0);
    const argv = argvOf(seen.separateShelf.registered, "DESCENDANT_BIND_PLANNED");
    const bound = bindAt(argv, "--bind", seen.shelf);
    expect(bound, "DESCENDANT_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argvOf(seen.separateShelf.unregistered, "UNREGISTERED_DESCENDANT_PLANNED"), seen.home, -1), "UNREGISTERED_DESCENDANT_BIND_SHOWS_THE_HOME_CONTROL").toBe(false);
    expect(maskedAfter(argv, seen.home, bound), "SEPARATE_IDENTITY_DESCENDANT_BIND_MASKS_THE_HOME").toBe(true);
  }, 90_000);

  test("the root bind and a bind that keeps the keep plan exactly as before, the home behind a directory that identity cannot pass; the server's keep bind is masked", () => {
    const seen = identityPlans();
    for (const name of ["agentRoot", "separateKeep"] as const) {
      const registered = argvOf(seen[name].registered, `SEPARATE_IDENTITY_PLANNED: ${name}`);
      expect(registered, `SEPARATE_IDENTITY_PLAN_UNCHANGED_BEHIND_THE_KEEP: ${name}`).toEqual(argvOf(seen[name].unregistered, `UNREGISTERED_PLANNED: ${name}`));
    }
    expect(bindAt(argvOf(seen.agentRoot.registered, "ROOT_BIND_PLANNED"), "--ro-bind", "/"), "SEPARATE_IDENTITY_ROOT_BIND_CONTROL").toBeGreaterThan(-1);
    // The server passes its own keep: as the server, the same bind gets the home's mask.
    const server = argvOf(seen.serverKeep.registered, "SERVER_KEEP_BIND_PLANNED");
    const bound = bindAt(server, "--bind", seen.keep);
    expect(bound, "SERVER_KEEP_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(server, seen.home, bound), "SERVER_IDENTITY_KEEP_BIND_MASKS_THE_HOME").toBe(true);
  }, 90_000);

  /**
   * A keep holding a shelf with an open Google home on it, bound at `/ithaca`
   * by the separate worker identity, checked as `workerCommand` checks it
   * (`privateHomeMasks`), here in the test's own process: the keep's mode
   * bits read 0710, and `acl`, when given, is a real access ACL on it whose
   * mask they show. The shared group is 4243 here, so the keep's own group is
   * not the identity's. With `foreign`, the server runs as uid 4242 here, so
   * the keep this test made is another user's. `workerUid` is the uid a probe
   * verified for the identity, or none. An ACL here may name only the mapped
   * uid and gid, so a grant to the identity's own uid names the mapped uid as
   * that uid.
   */
  function keepMasks(acl: Acl | undefined, options: { foreign?: boolean; workerUid?: number }) {
    const f = layout();
    const keep = join(f.root, "keep"), home = join(keep, "shelf", "google-home");
    mkdirSync(home, { recursive: true }); chmodSync(keep, 0o710);
    expect(acl ? setAcl(keep, acl) : 0, "KEEP_ACL_SET").toBe(0);
    cleanups.push(registerWorkerPrivateHomes(f.brain, { homes: [{ path: home, name: CONFIGURED }] }));
    const { getuid, getgid } = process;
    if (options.foreign) process.getuid = () => 4242;
    process.getgid = () => 4243;
    try {
      return { mode: lstatSync(keep).mode & 0o7777, masks: privateHomeMasks(f.brain, ["--ro-bind", keep, "/ithaca"],
        { separateIdentity: true, ...(options.workerUid === undefined ? {} : { workerUid: options.workerUid }) }) };
    } finally { process.getuid = getuid; process.getgid = getgid; }
  }
  const KEEP_HOME_MASK = ["--tmpfs", "/ithaca/shelf/google-home", "--remount-ro", "/ithaca/shelf/google-home"];
  const ACL_NOTE = NO_ACL ? ` (ACL case skipped: ${NO_ACL})` : "";
  /** A verified worker uid no entry here names. */
  const OTHER_UID = 4245;

  test(`another user's keep, which a verified worker uid neither owns nor may search, is a barrier: the root bind plans exactly as before; with an ACL whose grant may reach that uid, the home's mask is laid${ACL_NOTE}`, () => {
    const seen = identityPlans();
    const credited = argvOf(seen.foreignVerified.registered, "FOREIGN_KEEP_PLANNED");
    expect(bindAt(credited, "--ro-bind", "/"), "FOREIGN_KEEP_ROOT_BIND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argvOf(seen.foreignVerified.unregistered, "UNREGISTERED_FOREIGN_KEEP_PLANNED"), seen.home, -1), "UNREGISTERED_FOREIGN_KEEP_SHOWS_NO_MASK_CONTROL").toBe(false);
    // As boot left the home unmasked behind that directory.
    expect(credited, "FOREIGN_BARRIER_CREDITED_AGAINST_THE_VERIFIED_WORKER").toEqual(argvOf(seen.foreignVerified.unregistered, "UNREGISTERED_FOREIGN_KEEP_PLANNED"));
    // #5580: the same mode bits, 0710, can be an ACL's mask standing for a grant the mode bits do not show.
    expect(keepMasks(undefined, { foreign: true, workerUid: OTHER_UID }).masks, "FOREIGN_KEEP_WITHOUT_AN_ACL_IS_A_BARRIER_CONTROL").toEqual([]);
    if (NO_ACL) return;
    // A named group's grant: no probe verified the identity's groups, so it may be one of them.
    const granted = keepMasks({ groups: [[MAPPED_GID, 0o1]], mask: 0o1 }, { foreign: true, workerUid: OTHER_UID });
    expect(granted.mode, "FOREIGN_KEEP_ACL_MASK_READS_AS_THE_GROUP_BITS_CONTROL").toBe(0o710);
    expect(granted.masks, "FOREIGN_BARRIER_ACL_GRANT_KEEPS_THE_MASK").toEqual(KEEP_HOME_MASK);
    // The control: a grant to the keep's own owner only reaches no one else.
    expect(keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, { foreign: true, workerUid: OTHER_UID }).masks, "FOREIGN_KEEP_ACL_GRANTING_ONLY_ITS_OWNER_IS_A_BARRIER_CONTROL").toEqual([]);
  }, 90_000);

  (NO_ACL ? test.skip : test)(`a server-owned keep counts as a barrier only where its ACL also denies the identity search${ACL_NOTE}`, () => {
    // The control: no ACL, so its mode bits (0710, a group the identity is not in) tell the whole story.
    expect(keepMasks(undefined, { workerUid: MAPPED_UID }).masks, "SERVER_KEEP_WITHOUT_AN_ACL_IS_A_BARRIER_CONTROL").toEqual([]);
    // The identity's own uid named with search: `user:<worker>:--x`, `mask::--x`.
    const granted = keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, { workerUid: MAPPED_UID });
    expect(granted.mode, "SERVER_KEEP_ACL_MASK_READS_AS_THE_GROUP_BITS_CONTROL").toBe(0o710);
    expect(granted.masks, "SERVER_KEEP_ACL_GRANTING_THE_WORKER_KEEPS_THE_MASK").toEqual(KEEP_HOME_MASK);
    // With no verified uid, any named user's grant may be the identity's; a named group's may be one of its groups.
    expect(keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, {}).masks, "SERVER_KEEP_ACL_GRANTING_A_NAMED_USER_UNVERIFIED_KEEPS_THE_MASK").toEqual(KEEP_HOME_MASK);
    expect(keepMasks({ groups: [[MAPPED_GID, 0o1]], mask: 0o1 }, { workerUid: OTHER_UID }).masks, "SERVER_KEEP_ACL_GRANTING_A_NAMED_GROUP_KEEPS_THE_MASK").toEqual(KEEP_HOME_MASK);
    // The controls: a grant to another user only, or the identity's own entry without search (it decides, whatever groups grant), keeps the barrier.
    expect(keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, { workerUid: OTHER_UID }).masks, "SERVER_KEEP_ACL_GRANTING_ANOTHER_USER_IS_A_BARRIER_CONTROL").toEqual([]);
    expect(keepMasks({ users: [[MAPPED_UID, 0o4]], groups: [[MAPPED_GID, 0o1]], mask: 0o5 }, { workerUid: MAPPED_UID }).masks, "SERVER_KEEP_ACL_DENYING_THE_WORKER_IS_A_BARRIER_CONTROL").toEqual([]);
  });

  // Otherwise nothing proves the worker cannot pass another user's keep, and the home's mask is laid.
  for (const [name, label, why] of [
    ["foreignUnverified", "FOREIGN_BARRIER_UNVERIFIED_KEEPS_THE_MASK", "no probe verified the worker's uid"],
    ["foreignWorkerOwns", "FOREIGN_BARRIER_THE_WORKER_OWNS_KEEPS_THE_MASK", "the worker's uid owns it"],
    ["foreignGroupSearches", "FOREIGN_BARRIER_ITS_GROUP_SEARCHES_KEEPS_THE_MASK", "its group is the shared group, with a search bit"],
    ["foreignOthersSearch", "FOREIGN_BARRIER_OTHERS_SEARCH_KEEPS_THE_MASK", "others have a search bit"],
  ] as const) test(`another user's keep is no barrier when ${why}: the home's mask is laid inside the root bind`, () => {
    const seen = identityPlans(), argv = argvOf(seen[name].registered, `FOREIGN_KEEP_PLANNED: ${name}`);
    expect(maskedAfter(argv, seen.home, bindAt(argv, "--ro-bind", "/")), label).toBe(true);
  }, 90_000);
});

describe("every brain's homes in one process (#5565)", () => {
  const STANDALONE = "the standalone `brain google` home under the server's HOME";

  test("a home one brain registered refuses the same bind on another brain's launch, naming the launching brain's setting and that home", () => {
    const ithaca = layout(), sparta = layout();
    // Ithaca registers its home and the wrapper it names; Sparta registers only its own home.
    cleanups.push(registerWorkerPrivateHomes(ithaca.brain, { homes: [{ path: ithaca.home, name: CONFIGURED }], settings: [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: ithaca.token }] }));
    const sparta1 = registerWorkerPrivateHomes(sparta.brain, { homes: [{ path: sparta.home, name: STANDALONE }] });
    cleanups.push(sparta1);
    const refused = plan(agent(sparta, [ithaca.token], [sparta.home]));
    expect(refused.error, "OTHER_BRAINS_HOME_BIND_REFUSED").toBeInstanceOf(WorkerPrivateHomeError);
    // Settings stay per brain: Sparta names no setting for that path, so the refusal names its role.
    expect(refusal(refused), "OTHER_BRAINS_HOME_REFUSAL_NAMES_THE_ROLE_AND_THAT_HOME").toContain(`A path this worker binds is ${CONFIGURED}, or a path inside it`);
    expect(refusal(refused), "OTHER_BRAINS_HOME_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(ithaca.root);
    expect(workerPrivateHomeRefusal(sparta.brain, (refused.error as Error).message), "OTHER_BRAINS_HOME_REFUSAL_RECOGNIZED_FOR_THE_LAUNCHING_BRAIN")
      .toEqual({ subject: "A path this worker binds", home: CONFIGURED });
    // Sparta's own setting for the path names it, never Ithaca's.
    cleanups.push(registerWorkerPrivateHomes(sparta.brain, { homes: [], settings: [{ setting: "BRAIN_UI_EXEC_KILLER", path: ithaca.token }] }));
    expect(refusal(plan(agent(sparta, [ithaca.token], [sparta.home]))), "OTHER_BRAINS_HOME_REFUSAL_NAMES_THE_LAUNCHING_BRAINS_SETTING")
      .toContain(`BRAIN_UI_EXEC_KILLER is ${CONFIGURED}, or a path inside it`);
  });

  test("a bind holding another brain's home gets that home's mask, and once that brain's host disposes its registration nothing is checked for it", () => {
    const ithaca = layout(), sparta = layout();
    const dispose = registerWorkerPrivateHomes(ithaca.brain, { homes: [{ path: ithaca.home, name: CONFIGURED }] });
    cleanups.push(dispose);
    const planned = plan(agent(sparta, [ithaca.vault], []));
    expect(planned.error, "OTHER_BRAINS_PARENT_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!, bound = bindAt(argv, "--ro-bind", ithaca.vault);
    expect(bound, "OTHER_BRAINS_PARENT_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argv, ithaca.home, bound), "OTHER_BRAINS_HOME_MASKED_IN_A_PARENT_BIND").toBe(true);
    dispose();
    expect(homeBinds(plan(agent(sparta, [ithaca.token], [])).argv, ithaca), "DISPOSED_OTHER_BRAINS_HOME_CHECKS_NOTHING").toEqual([ithaca.token]);
  });
});
