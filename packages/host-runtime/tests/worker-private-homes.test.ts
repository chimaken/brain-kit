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
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { workerCommand, type WorkerLaunch } from "../src/server/worker-launcher.js";
import {
  privateHomeMasks,
  registerWorkerPrivateHomes,
  workerPrivateHomeRefusal,
  WorkerPrivateHomeError,
} from "../src/server/worker-private-homes.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";

const ROOT = resolve(import.meta.dir, "../../..");
const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** An access ACL as `setfacl` would write it, set through the kernel's own attribute: `setfacl` is not on every host. */
type Acl = {
  users?: [uid: number, perm: number][];
  groups?: [gid: number, perm: number][];
  mask: number;
};
const libc = dlopen("libc.so.6", {
  lsetxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
});
/** Sets `acl` on `path` (owner rwx, owning group and others nothing): 0, or the kernel's error number. */
function setAcl(path: string, acl: Acl): number {
  const named = (tag: number, entries: [number, number][] = []) =>
    [...entries]
      .sort(([a], [b]) => a - b)
      .map(([id, perm]): [number, number, number] => [tag, perm, id]);
  const none = 0xffffffff;
  const entries: [tag: number, perm: number, id: number][] = [
    [0x01, 0o7, none],
    ...named(0x02, acl.users),
    [0x04, 0, none],
    ...named(0x08, acl.groups),
    [0x10, acl.mask, none],
    [0x20, 0, none],
  ];
  const value = Buffer.alloc(4 + 8 * entries.length);
  value.writeUInt32LE(2, 0);
  entries.forEach(([tag, perm, id], at) => {
    value.writeUInt16LE(tag, 4 + 8 * at);
    value.writeUInt16LE(perm, 6 + 8 * at);
    value.writeUInt32LE(id, 8 + 8 * at);
  });
  const set = libc.symbols.lsetxattr(
    ptr(Buffer.from(`${path}\0`)),
    ptr(Buffer.from("system.posix_acl_access\0")),
    ptr(value),
    value.length,
    0,
  );
  return set === 0 ? 0 : read.i32(libc.symbols.__errno_location()!, 0);
}
/**
 * The one uid and gid an ACL here may name: the test runner's user namespace
 * maps only its own, and the kernel refuses an entry for an id it cannot map.
 */
const MAPPED_UID = process.getuid!(),
  MAPPED_GID = process.getgid!();
/** Why the ACL cases cannot run here, or nothing: they need a filesystem that keeps an access ACL under the checkout. */
const NO_ACL = (() => {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const probe = mkdtempSync(join(ROOT, "tmp/odysseus-acl-probe-"));
  try {
    const error = setAcl(probe, { users: [[MAPPED_UID, 0o1]], mask: 0o1 });
    return error
      ? `the filesystem under the checkout keeps no access ACL (errno ${error})`
      : undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/** What `stat` of `path` gives this process: `found`, or its error code. */
function statCode(path: string): string {
  try {
    statSync(path);
    return "found";
  } catch (error) {
    return String((error as NodeJS.ErrnoException).code);
  }
}
/**
 * Why a path this process may not look at cannot be made here, or nothing: a
 * process that bypasses permission checks (root, or one holding
 * `CAP_DAC_OVERRIDE` or `CAP_DAC_READ_SEARCH` over the checkout's files)
 * looks below a directory whose mode denies it search (#5589 review F17).
 */
const NO_EACCES = (() => {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const probe = mkdtempSync(join(ROOT, "tmp/odysseus-eacces-probe-")),
    locked = join(probe, "locked");
  mkdirSync(join(locked, "inner"), { recursive: true });
  chmodSync(locked, 0o000);
  try {
    const code = statCode(join(locked, "inner"));
    return code === "EACCES"
      ? undefined
      : code === "found"
        ? "this process bypasses permission checks: it looks below a directory whose mode denies it search"
        : `looking below a directory whose mode denies search fails with ${code}, not EACCES`;
  } finally {
    chmodSync(locked, 0o700);
    rmSync(probe, { recursive: true, force: true });
  }
})();
const EACCES_NOTE = NO_EACCES ? ` (skipped: ${NO_EACCES})` : "";

/**
 * A brain and, apart from it, a vault holding a Google home with a token file
 * and a sea chart. It lies under the repository's own tmp directory, below
 * the `/home` host mask, so a read path is bound back over it.
 */
function layout() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-private-homes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"),
    vault = join(root, "vault"),
    home = join(vault, "google-home"),
    token = join(home, "token.enc");
  mkdirSync(brain);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(token, "Odysseus's fixture credential", { mode: 0o600 });
  writeFileSync(join(vault, "chart.md"), "The way home to Ithaca.\n");
  const mirror = join(root, "mirror.git");
  mkdirSync(mirror);
  return { root, brain, vault, home, token, mirror };
}
type Layout = ReturnType<typeof layout>;

function register(f: Layout, settings: { setting: string; path: string }[] = []) {
  const dispose = registerWorkerPrivateHomes(f.brain, {
    homes: [{ path: f.home, name: CONFIGURED }],
    settings,
  });
  cleanups.push(dispose);
  return dispose;
}

/** A governed agent worker whose backend added `readPaths` to its sandbox, under the home's mask unless `maskPaths` says otherwise. */
const agent = (f: Layout, readPaths: string[], maskPaths: string[] = [f.home]): WorkerLaunch => ({
  brainPath: f.brain,
  command: [process.execPath, "--version"],
  env: { PATH: "/usr/bin:/bin" },
  sandbox: {
    brain: f.brain,
    profile: "governed",
    restricted: false,
    areas: [],
    scratchAliasesRemoved: [],
    readPaths: [process.execPath, ...readPaths],
    maskPaths,
  },
});
/** A Git transport worker: an empty root, no host mask. */
const transport = (f: Layout, writePaths: string[], readPaths: string[] = []): WorkerLaunch => ({
  brainPath: f.brain,
  command: ["/usr/bin/git", "--version"],
  env: { PATH: "/usr/bin:/bin" },
  transport: { mirror: f.mirror, readPaths, writePaths },
});
/**
 * A restricted agent worker: an empty root, its explicit read paths and its
 * inference relay, a private directory holding the server's socket (in the
 * system temp area: a socket's path is short).
 */
function restricted(f: Layout, readPaths: string[]): WorkerLaunch {
  const relay = mkdtempSync(join(tmpdir(), "odysseus-relay-"));
  chmodSync(relay, 0o700);
  const server = Bun.serve({
    unix: join(relay, "relay.sock"),
    fetch: () => new Response("ithaca"),
  });
  chmodSync(join(relay, "relay.sock"), 0o600);
  cleanups.push(() => {
    server.stop(true);
    rmSync(relay, { recursive: true, force: true });
  });
  return {
    brainPath: f.brain,
    command: [process.execPath, "--version"],
    env: { PATH: "/usr/bin:/bin" },
    restricted: { readPaths: [process.execPath, ...readPaths], inferenceDir: relay },
  };
}

function plan(input: WorkerLaunch): { argv?: string[]; error?: unknown } {
  try {
    return { argv: workerCommand(input) };
  } catch (error) {
    return { error };
  }
}
/** Every bind source in a plan that is the home or lies inside it: what the worker would see of it. */
function homeBinds(argv: readonly string[] | undefined, f: Layout): string[] {
  return (argv ?? []).flatMap((arg, at) =>
    ["--bind", "--ro-bind", "--bind-try", "--ro-bind-try"].includes(arg) &&
    isWithin(f.home, realpathSync(argv![at + 1]!))
      ? [argv![at + 1]!]
      : [],
  );
}
const refusal = (outcome: { error?: unknown }) =>
  outcome.error instanceof Error ? outcome.error.message : `planned: ${String(outcome.error)}`;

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
    if (
      [
        "--bind",
        "--ro-bind",
        "--bind-try",
        "--ro-bind-try",
        "--dev-bind",
        "--dev-bind-try",
      ].includes(plan[at]!)
    ) {
      mounts.push({
        at,
        source: plan[at + 1]!,
        target: plan[at + 2]!,
        mounted: !plan[at]!.endsWith("-try") || existsSync(plan[at + 1]!),
      });
      at += 2;
    } else if (["--tmpfs", "--proc", "--dev", "--mqueue"].includes(plan[at]!)) {
      mounts.push({ at, target: plan[at + 1]!, mounted: true });
      at += 1;
    }
  }
  return mounts.flatMap((mount) => {
    if (mount.source === undefined || !mount.mounted) return [];
    let source = mount.source;
    try {
      source = realpathSync(source);
    } catch {
      /* as written */
    }
    return homes.flatMap((home) => {
      if (isWithin(home, source)) return [`${mount.source} is or lies inside ${home}`];
      if (!isWithin(source, home, { trailingSeparator: "boundary" })) return [];
      const place = join(mount.target, relative(source, home));
      return mounts.some(
        (later) =>
          later.at > mount.at &&
          later.mounted &&
          isWithin(later.target, place, { trailingSeparator: "boundary" }),
      )
        ? []
        : [`${mount.source} shows ${home} at ${place}`];
    });
  });
}
/** The argv position of the first `option source target` triple, or -1. */
const bindAt = (argv: readonly string[], option: string, source: string, target = source) =>
  argv.findIndex((arg, at) => arg === option && argv[at + 1] === source && argv[at + 2] === target);
/** Whether a read-only empty tmpfs is laid at `place` after position `after`. */
const maskedAfter = (argv: readonly string[], place: string, after: number) =>
  argv.some(
    (arg, at) =>
      at > after &&
      arg === "--tmpfs" &&
      argv[at + 1] === place &&
      argv[at + 2] === "--remount-ro" &&
      argv[at + 3] === place,
  );

describe("named private homes in a launch's mount plan", () => {
  test("a read path inside a registered home refuses the launch, naming the setting and the home, never a path", () => {
    const f = layout();
    // The control: unregistered, the plan binds the token file back over the home's own mask.
    expect(
      homeBinds(plan(agent(f, [f.token])).argv, f),
      "UNREGISTERED_PLAN_BINDS_THE_HOME_CONTROL",
    ).toEqual([f.token]);
    register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: f.token }]);
    const refused = plan(agent(f, [f.token]));
    expect(refused.error, "HOME_BIND_REFUSED").toBeInstanceOf(WorkerPrivateHomeError);
    expect(refusal(refused), "HOME_BIND_REFUSAL_NAMES_THE_SETTING_AND_THE_HOME").toContain(
      `BRAIN_UI_EXEC_WRAPPER is ${CONFIGURED}, or a path inside it`,
    );
    expect(refusal(refused), "HOME_BIND_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
  });

  test("a read path reached through a link into the home, or a setting naming the home itself, is refused too", () => {
    const f = layout();
    const link = join(f.root, "wrapper-link");
    symlinkSync(f.token, link);
    register(f, [{ setting: "BRAIN_UI_EXEC_KILLER", path: link }]);
    expect(refusal(plan(agent(f, [link]))), "LINKED_HOME_BIND_REFUSED").toContain(
      `BRAIN_UI_EXEC_KILLER is ${CONFIGURED}, or a path inside it`,
    );
    // No setting explains a bind of the home's own directory: it is named by its role.
    const unnamed = layout();
    register(unnamed);
    expect(
      refusal(plan(agent(unnamed, [unnamed.home]))),
      "UNNAMED_HOME_BIND_REFUSED_BY_ITS_ROLE",
    ).toContain(`A path this worker binds is ${CONFIGURED}, or a path inside it`);
  });

  test("in a masked view, a read path holding the home is bound, and the home's mask is laid again inside it", () => {
    const f = layout();
    register(f);
    const planned = plan(agent(f, [f.vault]));
    expect(planned.error, "HOLDING_READ_PATH_PLANNED").toBeUndefined();
    const argv = planned.argv!;
    const bound = argv.findIndex((arg, at) => arg === "--ro-bind" && argv[at + 1] === f.vault);
    expect(bound, "HOLDING_READ_PATH_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(
      argv.findIndex((arg, at) => at > bound && arg === "--tmpfs" && argv[at + 1] === f.home),
      "HOME_MASK_LAID_AGAIN_INSIDE_IT",
    ).toBeGreaterThan(bound);
  });

  test("a Git transport masks nothing and gets no mask: a local remote or mirror that is, lies inside or holds the home is refused by its role", () => {
    const f = layout();
    expect(
      homeBinds(plan(transport(f, [f.home])).argv, f),
      "UNREGISTERED_TRANSPORT_BINDS_THE_HOME_CONTROL",
    ).toEqual([f.home]);
    expect(
      shownHomes(plan(transport(f, [f.vault])).argv, [f.home]),
      "UNREGISTERED_TRANSPORT_SHOWS_THE_HOME_IT_HOLDS_CONTROL",
    ).toEqual([`${f.vault} shows ${f.home} at ${f.home}`]);
    register(f);
    for (const remote of [f.home, join(f.home, "remote.git")]) {
      mkdirSync(remote, { recursive: true });
      const refused = plan(transport(f, [remote]));
      expect(
        refused.error,
        `TRANSPORT_HOME_BIND_REFUSED: ${remote === f.home ? "home" : "inside"}`,
      ).toBeInstanceOf(WorkerPrivateHomeError);
      expect(refusal(refused), "TRANSPORT_REFUSAL_NAMES_THE_REMOTE_AND_THE_HOME").toContain(
        `The brain's local Git remote is ${CONFIGURED}, or a path inside it`,
      );
      expect(refusal(refused), "TRANSPORT_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
    }
    // #5565 review F8: a mask inside the remote could hide its hooks or storage and change what the push does, so it is refused, as #5540 did.
    const holding = plan(transport(f, [f.vault]));
    expect(holding.error, "TRANSPORT_REMOTE_HOLDING_THE_HOME_REFUSED").toBeInstanceOf(
      WorkerPrivateHomeError,
    );
    expect(refusal(holding), "TRANSPORT_HOLDING_REFUSAL_NAMES_THE_REMOTE_AND_THE_HOME").toContain(
      `The brain's local Git remote holds ${CONFIGURED}: the Git transport would see that home`,
    );
    expect(refusal(holding), "TRANSPORT_HOLDING_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
    expect(
      workerPrivateHomeRefusal(f.brain, refusal(holding)),
      "TRANSPORT_HOLDING_REFUSAL_RECOGNIZED",
    ).toEqual({ subject: "The brain's local Git remote", home: CONFIGURED });
    const mirrored = plan(transport({ ...f, mirror: f.vault }, []));
    expect(refusal(mirrored), "TRANSPORT_MIRROR_HOLDING_THE_HOME_REFUSED").toContain(
      `The Git transport's mirror holds ${CONFIGURED}`,
    );
    // A remote apart from the home is planned as before.
    const apart = join(f.root, "remote.git");
    mkdirSync(apart);
    expect(
      plan(transport(f, [apart])).error,
      "TRANSPORT_REMOTE_APART_FROM_THE_HOME_PLANNED",
    ).toBeUndefined();
  });

  test("a refusal is recognized by its brain from its exact message, and the disposer ends it", () => {
    const f = layout(),
      other = layout();
    const dispose = register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: f.token }]);
    const refused = plan(agent(f, [f.token])).error as WorkerPrivateHomeError;
    expect(refused, "REFUSAL_TO_RECOGNIZE").toBeInstanceOf(WorkerPrivateHomeError);
    expect(
      workerPrivateHomeRefusal(f.brain, refused.message),
      "REFUSAL_RECOGNIZED_FROM_ITS_MESSAGE",
    ).toEqual({ subject: "BRAIN_UI_EXEC_WRAPPER", home: CONFIGURED });
    expect(
      workerPrivateHomeRefusal(other.brain, refused.message),
      "REFUSAL_NOT_RECOGNIZED_FOR_ANOTHER_BRAIN",
    ).toBeUndefined();
    expect(
      workerPrivateHomeRefusal(f.brain, `${refused.message} `),
      "ONLY_AN_EXACT_MESSAGE_IS_RECOGNIZED",
    ).toBeUndefined();
    // Nothing is kept: once the host disposes its registration, the same plan binds the home again.
    dispose();
    expect(
      homeBinds(plan(agent(f, [f.token])).argv, f),
      "DISPOSED_REGISTRATION_CHECKS_NOTHING",
    ).toEqual([f.token]);
    expect(dirname(f.token)).toBe(f.home);
  });
});

/** A credential-free maintenance worker (the sync worker's envelope) whose host storage `writeDirectories` is bound writable, under the home's mask. */
const maintenance = (
  f: Layout,
  writeDirectories: string[],
  maskPaths: string[] = [f.home],
): WorkerLaunch => ({
  brainPath: f.brain,
  command: [process.execPath, "--version"],
  env: { PATH: "/usr/bin:/bin" },
  maintenance: {
    network: false,
    credentials: false,
    readPaths: [process.execPath],
    maskPaths,
    writeDirectories,
  },
});

/** Every launch below is planned twice: registered and not. The same argv means the check added nothing. */
function samePlan(
  f: Layout,
  input: () => WorkerLaunch,
): { registered: string[] | string; unregistered: string[] | string } {
  const outcome = () => {
    const planned = plan(input());
    return planned.argv ?? refusal(planned);
  };
  const unregistered = outcome();
  const dispose = register(f);
  const registered = outcome();
  dispose();
  return { registered, unregistered };
}

describe("a bind that holds a registered home (#5565)", () => {
  test("a full-view read bind holding a home no mask covers gets the home's mask inside it, under every name it binds", () => {
    const f = layout();
    const alias = join(f.root, "vault-link");
    symlinkSync(f.vault, alias);
    // The control: unregistered, the plan binds the vault back with the home in it, under both names.
    expect(
      shownHomes(plan(agent(f, [alias], [])).argv, [f.home]),
      "UNREGISTERED_PARENT_READ_BIND_SHOWS_THE_HOME_CONTROL",
    ).toEqual([
      `${f.vault} shows ${f.home} at ${f.home}`,
      `${f.vault} shows ${f.home} at ${join(alias, "google-home")}`,
    ]);
    register(f);
    const planned = plan(agent(f, [alias], []));
    expect(planned.error, "PARENT_READ_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!;
    const bound = bindAt(argv, "--ro-bind", f.vault),
      aliased = bindAt(argv, "--ro-bind", f.vault, alias);
    expect(
      [bound, aliased].every((at) => at > -1),
      "PARENT_READ_BIND_BOUND_UNDER_BOTH_NAMES_CONTROL",
    ).toBe(true);
    expect(maskedAfter(argv, f.home, bound), "HOME_MASKED_INSIDE_A_PARENT_READ_BIND").toBe(true);
    expect(
      maskedAfter(argv, join(alias, "google-home"), aliased),
      "HOME_MASKED_INSIDE_A_PARENT_READ_BIND_ALIAS",
    ).toBe(true);
    expect(shownHomes(argv, [f.home]), "FULL_VIEW_PLAN_SHOWS_NO_HOME").toEqual([]);
  });

  test("a maintenance write bind holding a home gets the home's mask inside it, after the bind that the host mask preceded", () => {
    const f = layout();
    expect(
      shownHomes(plan(maintenance(f, [f.vault])).argv, [f.home]),
      "UNREGISTERED_MAINTENANCE_WRITE_BIND_SHOWS_THE_HOME_CONTROL",
    ).toEqual([`${f.vault} shows ${f.home} at ${f.home}`]);
    register(f);
    const planned = plan(maintenance(f, [f.vault]));
    expect(planned.error, "MAINTENANCE_WRITE_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!,
      bound = bindAt(argv, "--bind", f.vault);
    expect(bound, "MAINTENANCE_WRITE_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argv, f.home, bound), "HOME_MASKED_INSIDE_A_MAINTENANCE_WRITE_BIND").toBe(
      true,
    );
    expect(shownHomes(argv, [f.home]), "MAINTENANCE_PLAN_SHOWS_NO_HOME").toEqual([]);
  });

  test("a home replaced by a file since boot is covered by a file mask inside a bind that holds it", () => {
    const f = layout();
    rmSync(f.home, { recursive: true });
    writeFileSync(f.home, "Odysseus's misplaced credential");
    register(f);
    const planned = plan(agent(f, [f.vault], []));
    expect(planned.error, "PARENT_BIND_OF_A_FILE_HOME_PLANNED").toBeUndefined();
    const argv = planned.argv!,
      bound = bindAt(argv, "--ro-bind", f.vault);
    expect(
      argv.some(
        (arg, at) =>
          at > bound &&
          arg === "--ro-bind" &&
          argv[at + 1] === "/dev/null" &&
          argv[at + 2] === f.home,
      ),
      "FILE_HOME_COVERED_BY_A_FILE_MASK",
    ).toBe(true);
  });

  test("every launch whose table already hides the home plans exactly as before: the initial root bind, a re-laid mask, the host mask", () => {
    const f = layout();
    // The root bind holds every home; the boot mask (or the /home host mask) covers it.
    const root = samePlan(f, () => agent(f, []));
    expect(
      Array.isArray(root.registered) && bindAt(root.registered, "--ro-bind", "/") > -1,
      "ROOT_BIND_PLANNED_CONTROL",
    ).toBe(true);
    expect(root.registered, "ROOT_BIND_PLAN_UNCHANGED").toEqual(root.unregistered);
    // A read path holding the home, where the launcher already lays the home's mask again inside it.
    const relaid = samePlan(f, () => agent(f, [f.vault]));
    expect(relaid.registered, "RELAID_MASK_PLAN_UNCHANGED").toEqual(relaid.unregistered);
    // Maintenance as the server: the home's exact mask, then nothing binds over it.
    const exact = samePlan(f, () => ({
      ...maintenance(f, []),
      maintenance: { ...maintenance(f, []).maintenance!, exactMaskPaths: [f.home] },
    }));
    expect(exact.registered, "SERVER_MAINTENANCE_PLAN_UNCHANGED").toEqual(exact.unregistered);
  });
});

describe("a registered home that is now a symbolic link (#5565)", () => {
  /** The home moved aside within its vault, a relative link left at its registered place. */
  function linkHome(f: Layout) {
    const moved = join(f.vault, "moved-home");
    renameSync(f.home, moved);
    symlinkSync("moved-home", f.home);
    return () => {
      rmSync(f.home);
      renameSync(moved, f.home);
    };
  }
  const LINKED = `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one: a worker could see whatever the link points to`;

  const launches: [name: string, input: (f: Layout) => WorkerLaunch, subject: string][] = [
    ["agent root bind", (f) => agent(f, [], []), "A path this worker binds"],
    ["agent root bind under the boot mask", (f) => agent(f, []), "A path this worker binds"],
    ["agent read path", (f) => agent(f, [f.vault], []), "A path this worker binds"],
    ["maintenance write bind", (f) => maintenance(f, [f.vault], []), "A path this worker binds"],
    [
      "maintenance write bind under the boot mask",
      (f) => maintenance(f, [f.vault]),
      "A path this worker binds",
    ],
    ["transport remote", (f) => transport(f, [f.vault]), "The brain's local Git remote"],
  ];
  for (const [name, input, subject] of launches)
    test(`a launch whose bind holds the link's place refuses, by the bind's role and the home, never a path: ${name}`, () => {
      const f = layout();
      const wrapper = join(f.root, "odysseus-wrapper");
      writeFileSync(wrapper, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
      register(f, [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: wrapper }]);
      const restore = linkHome(f);
      const refused = plan(input(f));
      expect(refused.error, `LINKED_HOME_REFUSED: ${name}`).toBeInstanceOf(WorkerPrivateHomeError);
      // The root holds every setting's path too; it names none of them.
      expect(
        refusal(refused),
        `LINKED_HOME_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME: ${name}`,
      ).toContain(`${subject} ${LINKED}`);
      expect(refusal(refused), `LINKED_HOME_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(
        f.root,
      );
      expect(
        workerPrivateHomeRefusal(f.brain, refusal(refused)),
        `LINKED_HOME_REFUSAL_RECOGNIZED: ${name}`,
      ).toEqual({ subject, home: CONFIGURED });
      // Nothing is kept, and the link was the cause: with the home back in place, an agent or
      // maintenance launch plans, and the transport refuses it as held.
      restore();
      const inPlace = plan(input(f));
      if (name.startsWith("transport"))
        expect(refusal(inPlace), `RESTORED_HOME_REFUSED_AS_HELD: ${name}`).toContain(
          `holds ${CONFIGURED}: the Git transport`,
        );
      else expect(inPlace.error, `RESTORED_HOME_PLANS_AGAIN: ${name}`).toBeUndefined();
    });

  test("only a launch whose bind holds the link's place refuses: a transport apart from it plans", () => {
    const f = layout();
    register(f);
    linkHome(f);
    const apart = join(f.root, "remote.git");
    mkdirSync(apart);
    expect(
      plan(transport(f, [apart])).error,
      "LINKED_HOME_LEAVES_A_TRANSPORT_APART_PLANNED",
    ).toBeUndefined();
  });
});

describe("a registered home moved behind a symbolic link, judged where it now resolves (#5580)", () => {
  type Displaced = { moved: string; restore: () => void };
  /** The home moved aside within its vault, a relative link left at its registered place: `moved` is the home's new place. */
  function linkHome(f: Layout): Displaced {
    const moved = join(f.vault, "moved-home");
    renameSync(f.home, moved);
    symlinkSync("moved-home", f.home);
    return {
      moved,
      restore: () => {
        rmSync(f.home);
        renameSync(moved, f.home);
      },
    };
  }
  /**
   * The vault, the home's parent, moved aside, a relative link left in its
   * place: the home is still a directory at its registered path, through the
   * link. `moved` is the vault's new place, holding the home.
   */
  function linkParent(f: Layout): Displaced {
    const moved = join(f.root, "vault-moved");
    renameSync(f.vault, moved);
    symlinkSync("vault-moved", f.vault);
    return {
      moved,
      restore: () => {
        rmSync(f.vault);
        renameSync(moved, f.vault);
      },
    };
  }
  const REACHES = `reaches ${CONFIGURED}, which is now a symbolic link or is reached through one: a worker could see whatever the link points to`;
  const BOUND = "A path this worker binds";

  // Each launch shows the home's content wherever the link now leads it; the planners canonicalize these paths first.
  const launches: [
    name: string,
    displace: (f: Layout) => Displaced,
    input: (f: Layout, d: Displaced) => WorkerLaunch,
    subject: string,
  ][] = [
    [
      "moved home, restricted read path naming its registered place",
      linkHome,
      (f) => restricted(f, [f.home]),
      BOUND,
    ],
    [
      "moved home, restricted read path at its new place",
      linkHome,
      (f, d) => restricted(f, [d.moved]),
      BOUND,
    ],
    [
      "moved home, transport read path naming its registered place",
      linkHome,
      (f) => transport(f, [], [f.home]),
      "A path the Git transport reads",
    ],
    [
      "moved home, transport remote at its new place",
      linkHome,
      (f, d) => transport(f, [d.moved]),
      "The brain's local Git remote",
    ],
    [
      "moved home, agent read path at its new place",
      linkHome,
      (f, d) => agent(f, [d.moved], []),
      BOUND,
    ],
    [
      "moved home, maintenance write bind at its new place",
      linkHome,
      (f, d) => maintenance(f, [d.moved], []),
      BOUND,
    ],
    ["linked parent, agent root bind", linkParent, (f) => agent(f, [], []), BOUND],
    ["linked parent, agent root bind under the boot mask", linkParent, (f) => agent(f, []), BOUND],
    [
      "linked parent, agent read path at the resolved parent",
      linkParent,
      (f, d) => agent(f, [d.moved], []),
      BOUND,
    ],
    [
      "linked parent, maintenance write bind at the resolved parent",
      linkParent,
      (f, d) => maintenance(f, [d.moved], []),
      BOUND,
    ],
    [
      "linked parent, restricted read path at the resolved parent",
      linkParent,
      (f, d) => restricted(f, [d.moved]),
      BOUND,
    ],
    [
      "linked parent, restricted read path naming the home's registered place",
      linkParent,
      (f) => restricted(f, [f.home]),
      BOUND,
    ],
    [
      "linked parent, transport remote at the resolved parent",
      linkParent,
      (f, d) => transport(f, [d.moved]),
      "The brain's local Git remote",
    ],
  ];
  for (const [name, displace, input, subject] of launches)
    test(`a launch that reaches the home where it now resolves refuses, by the bind's role and the home, never a path: ${name}`, () => {
      const f = layout();
      const dispose = register(f);
      const d = displace(f);
      const refused = plan(input(f, d));
      expect(refused.error, `DISPLACED_HOME_REFUSED: ${name}`).toBeInstanceOf(
        WorkerPrivateHomeError,
      );
      expect(
        refusal(refused),
        `DISPLACED_HOME_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME: ${name}`,
      ).toContain(`${subject} ${REACHES}`);
      expect(refusal(refused), `DISPLACED_HOME_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(
        f.root,
      );
      expect(
        workerPrivateHomeRefusal(f.brain, refusal(refused)),
        `DISPLACED_HOME_REFUSAL_RECOGNIZED: ${name}`,
      ).toEqual({ subject, home: CONFIGURED });
      // The control: unregistered, the same launch plans, so the home was its only cause.
      dispose();
      expect(
        plan(input(f, d)).error,
        `DISPLACED_HOME_LAUNCH_PLANS_UNREGISTERED_CONTROL: ${name}`,
      ).toBeUndefined();
    });

  test("a launch apart from the home and from where it now resolves plans, and with the parent back in place the launch is judged as before", () => {
    const f = layout();
    register(f);
    const d = linkParent(f);
    const apart = join(f.root, "remote.git");
    mkdirSync(apart);
    expect(
      plan(transport(f, [apart])).error,
      "DISPLACED_HOME_LEAVES_A_TRANSPORT_APART_PLANNED",
    ).toBeUndefined();
    expect(
      plan(restricted(f, [f.mirror])).error,
      "DISPLACED_HOME_LEAVES_A_RESTRICTED_READ_APART_PLANNED",
    ).toBeUndefined();
    // Nothing is kept: the vault back in place, its bind is masked again, and the agent's root bind plans.
    d.restore();
    expect(plan(agent(f, [], [])).error, "RESTORED_PARENT_ROOT_BIND_PLANS_AGAIN").toBeUndefined();
    expect(
      refusal(plan(transport(f, [f.vault]))),
      "RESTORED_PARENT_REMOTE_REFUSED_AS_HELD",
    ).toContain(`holds ${CONFIGURED}: the Git transport`);
  });
});

describe("an optional bind in a finished plan (#5565)", () => {
  test("a --*-try bind whose source is missing is never laid, so it covers no home's place; one whose source exists does", () => {
    const f = layout();
    register(f);
    const missing = join(f.root, "missing"),
      present = join(f.root, "present");
    mkdirSync(present);
    const parent = ["--ro-bind", f.vault, "/ithaca"],
      mask = ["--tmpfs", "/ithaca/google-home", "--remount-ro", "/ithaca/google-home"];
    expect(privateHomeMasks(f.brain, parent), "PARENT_BIND_ALONE_MASKED_CONTROL").toEqual(mask);
    for (const option of ["--ro-bind-try", "--bind-try", "--dev-bind-try"]) {
      expect(
        privateHomeMasks(f.brain, [...parent, option, missing, "/ithaca"]),
        `MISSING_TRY_BIND_COVERS_NOTHING: ${option}`,
      ).toEqual(mask);
      expect(
        privateHomeMasks(f.brain, [...parent, option, present, "/ithaca"]),
        `PRESENT_TRY_BIND_COVERS_THE_PLACE_CONTROL: ${option}`,
      ).toEqual([]);
    }
    // The test's own oracle reads a plan the same way.
    expect(
      shownHomes([...parent, "--ro-bind-try", missing, "/ithaca"], [f.home]),
      "ORACLE_MISSING_TRY_BIND_COVERS_NOTHING",
    ).toEqual([`${f.vault} shows ${f.home} at /ithaca/google-home`]);
    expect(
      shownHomes([...parent, "--ro-bind-try", present, "/ithaca"], [f.home]),
      "ORACLE_PRESENT_TRY_BIND_COVERS_CONTROL",
    ).toEqual([]);
  });

  test("a --*-try bind whose missing source lies inside a home refuses nothing; one whose source is there is judged (#5580)", () => {
    const f = layout();
    register(f);
    const missing = join(f.home, "missing");
    for (const option of ["--ro-bind-try", "--bind-try", "--dev-bind-try"]) {
      // bubblewrap skips it, so it shows nothing.
      expect(
        outcome(f, [option, missing, "/ithaca"]),
        `MISSING_TRY_SOURCE_INSIDE_A_HOME_TAKES_NO_PART: ${option}`,
      ).toEqual([]);
      // The control: one whose source is there is the home's.
      expect(
        outcome(f, [option, f.token, "/ithaca"]),
        `PRESENT_TRY_SOURCE_INSIDE_A_HOME_REFUSED_CONTROL: ${option}`,
      ).toBe("refused: is");
    }
  });

  (NO_EACCES ? test.skip : test)(
    `a --*-try bind whose source this process may not look at, inside a home, is judged: another identity might find it there (#5580, #5589)${EACCES_NOTE}`,
    () => {
      const f = layout();
      register(f);
      const locked = join(f.home, "locked"),
        inner = join(locked, "inner");
      mkdirSync(inner, { recursive: true });
      chmodSync(locked, 0o000);
      cleanups.push(() => chmodSync(locked, 0o700));
      // #5589 review F17: a process that may look at it would refuse it as present; only EACCES proves this case.
      expect(statCode(inner), "UNREADABLE_TRY_SOURCE_STAT_FAILS_WITH_EACCES_PREREQUISITE").toBe(
        "EACCES",
      );
      for (const option of ["--ro-bind-try", "--bind-try", "--dev-bind-try"])
        expect(
          outcome(f, [option, inner, "/ithaca"]),
          `UNREADABLE_TRY_SOURCE_INSIDE_A_HOME_REFUSED: ${option}`,
        ).toBe("refused: is");
    },
  );
});

/** What `privateHomeMasks` makes of `mounts`: the masks it adds, or the reason it refuses. */
function outcome(
  f: Layout,
  mounts: string[],
  options: Parameters<typeof privateHomeMasks>[2] = {},
): string[] | string {
  try {
    return privateHomeMasks(f.brain, mounts, options);
  } catch (error) {
    return error instanceof WorkerPrivateHomeError ? `refused: ${error.reason}` : String(error);
  }
}

describe("a bind or a home the server cannot look at (#5589)", () => {
  const BINDS = ["--ro-bind-try", "--bind-try", "--dev-bind-try", "--ro-bind", "--bind"];
  const HOME_MASK = ["--tmpfs", "/ithaca/google-home", "--remount-ro", "/ithaca/google-home"];
  const UNCERTAIN = `holds ${CONFIGURED}, and the server could not look at that path or at the home: a worker might see the home`;

  /**
   * A bind whose path, as written, holds the home, though the server cannot
   * look at its source: `<vault>/<blocked>/..` names the vault, but the
   * kernel passes `<blocked>` to get there, so what a worker would see is
   * whatever another identity finds. The plan is checked as `workerCommand`
   * checks it, every bind option alike.
   */
  function uncertainBind(f: Layout, blocked: string, code: string, label: string) {
    const source = `${blocked}/..`;
    expect(statCode(source), `${label}_SOURCE_STAT_FAILS_WITH_${code}_PREREQUISITE`).toBe(code);
    // The control: the same bind, spelled so the server can look at it, gets the home's mask.
    expect(
      outcome(f, ["--ro-bind", f.vault, "/ithaca"]),
      `${label}_READABLE_SPELLING_MASKED_CONTROL`,
    ).toEqual(HOME_MASK);
    for (const option of BINDS) {
      expect(
        outcome(f, [option, source, "/ithaca"]),
        `UNCERTAIN_BIND_HOLDING_A_HOME_REFUSED: ${label} ${option}`,
      ).toBe("refused: uncertain");
      // Whatever mounts follow: nothing establishes what the bind shows.
      expect(
        outcome(f, [option, source, "/ithaca", "--tmpfs", "/ithaca/google-home"]),
        `UNCERTAIN_BIND_REFUSED_WHATEVER_MOUNTS_FOLLOW: ${label} ${option}`,
      ).toBe("refused: uncertain");
    }
    return source;
  }

  (NO_EACCES ? test.skip : test)(
    `a bind whose source this process may not look at refuses when its path holds a home, optional or not, naming its role and the home, never a path${EACCES_NOTE}`,
    () => {
      const f = layout();
      register(f);
      const locked = join(f.vault, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      cleanups.push(() => chmodSync(locked, 0o700));
      const source = uncertainBind(f, locked, "EACCES", "UNREADABLE");
      let refused: unknown;
      try {
        privateHomeMasks(f.brain, ["--ro-bind-try", source, "/ithaca"]);
      } catch (error) {
        refused = error;
      }
      expect(refused, "UNCERTAIN_BIND_REFUSAL_IS_A_PRIVATE_HOME_ERROR").toBeInstanceOf(
        WorkerPrivateHomeError,
      );
      const message = (refused as Error).message;
      expect(message, "UNCERTAIN_BIND_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME").toContain(
        `A path this worker binds ${UNCERTAIN}`,
      );
      expect(message, "UNCERTAIN_BIND_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
      expect(
        workerPrivateHomeRefusal(f.brain, message),
        "UNCERTAIN_BIND_REFUSAL_RECOGNIZED",
      ).toEqual({ subject: "A path this worker binds", home: CONFIGURED });
      // The control: an uncertain bind whose path holds no home, and lies inside none, refuses nothing.
      const elsewhere = join(f.root, "harbour"),
        blocked = join(elsewhere, "locked");
      mkdirSync(blocked, { recursive: true });
      chmodSync(blocked, 0o000);
      cleanups.push(() => chmodSync(blocked, 0o700));
      expect(
        statCode(`${blocked}/..`),
        "APART_UNCERTAIN_BIND_STAT_FAILS_WITH_EACCES_PREREQUISITE",
      ).toBe("EACCES");
      for (const option of BINDS)
        expect(
          outcome(f, [option, `${blocked}/..`, "/ithaca"]),
          `UNCERTAIN_BIND_APART_FROM_EVERY_HOME_PLANNED_CONTROL: ${option}`,
        ).toEqual([]);
    },
  );

  test("a bind whose source the server cannot examine for any reason but a missing one refuses when its path holds a home: a loop, whoever runs the test", () => {
    const f = layout();
    register(f);
    const loop = join(f.vault, "loop");
    symlinkSync("loop", loop);
    uncertainBind(f, loop, "ELOOP", "LOOPING");
  });

  /**
   * #5589 review F1: a bind through a symbolic link the server cannot follow
   * all the way. Its path as written holds no home, but where the link leads,
   * as far as the server can follow it, does: `alias` leads into a vault
   * inside a keep the server can no longer search, holding a second home, and
   * `detour` passes that keep and comes back to the first home's vault. Each
   * is judged where it leads too, every bind option alike; `inward` leads
   * inside a home; `aside` leads into the keep but near no home, and plans.
   */
  (NO_EACCES ? test.skip : test)(
    `a bind through a link the server cannot follow all the way is judged where the link leads, as far as the server can follow it${EACCES_NOTE}`,
    () => {
      const f = layout();
      const STANDALONE = "the standalone `brain google` home under the server's HOME";
      const keep = join(f.root, "keep"),
        sealed = join(keep, "vault", "google-home");
      mkdirSync(sealed, { recursive: true, mode: 0o700 });
      mkdirSync(join(keep, "elsewhere"));
      const alias = join(f.root, "alias"),
        detour = join(f.root, "detour"),
        inward = join(f.root, "inward"),
        aside = join(f.root, "aside");
      symlinkSync("keep/vault", alias);
      symlinkSync("keep/../vault", detour);
      symlinkSync("keep/../vault/google-home/token.enc", inward);
      symlinkSync("keep/elsewhere", aside);
      cleanups.push(
        registerWorkerPrivateHomes(f.brain, {
          homes: [
            { path: f.home, name: CONFIGURED },
            { path: sealed, name: STANDALONE },
          ],
          settings: [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: alias }],
        }),
      );
      // The controls: while the server can follow them, each link is judged where it leads.
      expect(
        outcome(f, ["--ro-bind", alias, "/ithaca"]),
        "LINKED_BIND_FOLLOWED_ALL_THE_WAY_MASKED_CONTROL: alias",
      ).toEqual(HOME_MASK);
      expect(
        outcome(f, ["--ro-bind", detour, "/ithaca"]),
        "LINKED_BIND_FOLLOWED_ALL_THE_WAY_MASKED_CONTROL: detour",
      ).toEqual(HOME_MASK);
      chmodSync(keep, 0o000);
      cleanups.push(() => chmodSync(keep, 0o755));
      for (const link of [alias, detour, inward, aside])
        expect(
          statCode(link),
          `LINKED_BIND_STAT_FAILS_WITH_EACCES_PREREQUISITE: ${relative(f.root, link)}`,
        ).toBe("EACCES");
      for (const option of [...BINDS, "--dev-bind"]) {
        for (const link of [alias, detour]) {
          expect(
            outcome(f, [option, link, "/ithaca"]),
            `PARTIAL_RESOLUTION_HOLDING_A_HOME_REFUSED: ${relative(f.root, link)} ${option}`,
          ).toBe("refused: uncertain");
          expect(
            outcome(f, [option, link, "/ithaca", "--tmpfs", "/ithaca/google-home"]),
            `PARTIAL_RESOLUTION_REFUSED_WHATEVER_MOUNTS_FOLLOW: ${relative(f.root, link)} ${option}`,
          ).toBe("refused: uncertain");
        }
        expect(
          outcome(f, [option, inward, "/ithaca"]),
          `PARTIAL_RESOLUTION_INSIDE_A_HOME_REFUSED: ${option}`,
        ).toBe("refused: is");
        // The control: a link that leads into the keep, near no home, refuses nothing.
        expect(
          outcome(f, [option, aside, "/ithaca"]),
          `UNRELATED_PARTIAL_RESOLUTION_PLANNED_CONTROL: ${option}`,
        ).toEqual([]);
      }
      const refused = (source: string) => {
        try {
          privateHomeMasks(f.brain, ["--ro-bind", source, "/ithaca"]);
          return "";
        } catch (error) {
          return (error as Error).message;
        }
      };
      // A setting names the link it points at; any other bind names its role.
      expect(refused(alias), "PARTIAL_RESOLUTION_REFUSAL_NAMES_THE_SETTING_AND_THE_HOME").toContain(
        `BRAIN_UI_EXEC_WRAPPER holds ${STANDALONE}, and the server could not look at that path or at the home`,
      );
      expect(refused(detour), "PARTIAL_RESOLUTION_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME").toContain(
        `A path this worker binds ${UNCERTAIN}`,
      );
      for (const link of [alias, detour]) {
        expect(
          refused(link),
          `PARTIAL_RESOLUTION_REFUSAL_NEVER_NAMES_A_PATH: ${relative(f.root, link)}`,
        ).not.toContain(f.root);
        expect(
          workerPrivateHomeRefusal(f.brain, refused(link)),
          `PARTIAL_RESOLUTION_REFUSAL_RECOGNIZED: ${relative(f.root, link)}`,
        ).not.toBeUndefined();
      }
    },
  );

  (NO_EACCES ? test.skip : test)(
    `a home the server can no longer look at refuses every launch with a bind that holds its place, whatever mounts follow, and plans again once the server can look${EACCES_NOTE}`,
    () => {
      const f = layout();
      register(f);
      const apart = join(f.root, "remote.git");
      mkdirSync(apart);
      // The controls: while the server can look at it, a parent bind is masked and the root bind plans.
      expect(
        outcome(f, ["--ro-bind", f.vault, "/ithaca"]),
        "EXAMINED_HOME_HELD_BY_A_BIND_MASKED_CONTROL",
      ).toEqual(HOME_MASK);
      expect(plan(agent(f, [])).error, "EXAMINED_HOME_ROOT_BIND_PLANS_CONTROL").toBeUndefined();
      chmodSync(f.vault, 0o000);
      cleanups.push(() => chmodSync(f.vault, 0o755));
      expect(statCode(f.home), "UNCERTAIN_HOME_STAT_FAILS_WITH_EACCES_PREREQUISITE").toBe("EACCES");
      for (const option of BINDS)
        expect(
          outcome(f, [option, f.vault, "/ithaca"]),
          `UNCERTAIN_HOME_HELD_BY_A_BIND_REFUSED: ${option}`,
        ).toBe("refused: uncertain");
      // The root bind under the boot mask: a mask at its place establishes nothing, as the server cannot tell what is there.
      const refused = plan(agent(f, []));
      expect(refused.error, "UNCERTAIN_HOME_ROOT_BIND_REFUSED").toBeInstanceOf(
        WorkerPrivateHomeError,
      );
      expect(refusal(refused), "UNCERTAIN_HOME_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME").toContain(
        `A path this worker binds ${UNCERTAIN}`,
      );
      expect(refusal(refused), "UNCERTAIN_HOME_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(f.root);
      expect(
        workerPrivateHomeRefusal(f.brain, refusal(refused)),
        "UNCERTAIN_HOME_REFUSAL_RECOGNIZED",
      ).toEqual({ subject: "A path this worker binds", home: CONFIGURED });
      // Only a launch that may hold it refuses, and nothing is kept.
      expect(
        plan(transport(f, [apart])).error,
        "UNCERTAIN_HOME_LEAVES_A_TRANSPORT_APART_PLANNED",
      ).toBeUndefined();
      chmodSync(f.vault, 0o755);
      expect(plan(agent(f, [])).error, "UNCERTAIN_HOME_EXAMINED_AGAIN_PLANS").toBeUndefined();
    },
  );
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
    writeFileSync(helper, "#!/bin/sh\nexit 1\n");
    chmodSync(helper, 0o755);
    const result = Bun.spawnSync(
      [
        Bun.which("bwrap")!,
        "--unshare-user",
        "--uid",
        "0",
        "--gid",
        "0",
        "--unshare-net",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/opt",
        "--tmpfs",
        "/tmp",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "0",
        "--setenv",
        "BRAIN_UI_WORKER_IDENTITY_HELPER",
        helper,
        "--",
        process.execPath,
        "--no-install",
        "--config=/dev/null",
        "--no-env-file",
        join(import.meta.dir, "fixtures/private-homes-identity.ts"),
      ],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: watchdogMs(60_000),
      },
    );
    expect(result.exitCode, `IDENTITY_FIXTURE_RAN: ${result.stderr.toString()}`).toBe(0);
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
      uid: number;
      keep: string;
      shelf: string;
      home: string;
      agentRoot: Pair;
      separateShelf: Pair;
      separateKeep: Pair;
      serverKeep: Pair;
    } & Record<
      | "foreignVerified"
      | "foreignUnverified"
      | "foreignWorkerOwns"
      | "foreignGroupSearches"
      | "foreignOthersSearch",
      Pair
    >;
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
    expect(
      maskedAfter(
        argvOf(seen.separateShelf.unregistered, "UNREGISTERED_DESCENDANT_PLANNED"),
        seen.home,
        -1,
      ),
      "UNREGISTERED_DESCENDANT_BIND_SHOWS_THE_HOME_CONTROL",
    ).toBe(false);
    expect(
      maskedAfter(argv, seen.home, bound),
      "SEPARATE_IDENTITY_DESCENDANT_BIND_MASKS_THE_HOME",
    ).toBe(true);
  }, 90_000);

  test("the root bind and a bind that keeps the keep plan exactly as before, the home behind a directory that identity cannot pass; the server's keep bind is masked", () => {
    const seen = identityPlans();
    for (const name of ["agentRoot", "separateKeep"] as const) {
      const registered = argvOf(seen[name].registered, `SEPARATE_IDENTITY_PLANNED: ${name}`);
      expect(registered, `SEPARATE_IDENTITY_PLAN_UNCHANGED_BEHIND_THE_KEEP: ${name}`).toEqual(
        argvOf(seen[name].unregistered, `UNREGISTERED_PLANNED: ${name}`),
      );
    }
    expect(
      bindAt(argvOf(seen.agentRoot.registered, "ROOT_BIND_PLANNED"), "--ro-bind", "/"),
      "SEPARATE_IDENTITY_ROOT_BIND_CONTROL",
    ).toBeGreaterThan(-1);
    // The server passes its own keep: as the server, the same bind gets the home's mask.
    const server = argvOf(seen.serverKeep.registered, "SERVER_KEEP_BIND_PLANNED");
    const bound = bindAt(server, "--bind", seen.keep);
    expect(bound, "SERVER_KEEP_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(server, seen.home, bound), "SERVER_IDENTITY_KEEP_BIND_MASKS_THE_HOME").toBe(
      true,
    );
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
   * that uid. `filesystem` declares each directory's `statfs(2)` type,
   * `device` its filesystem's device as `stat(2)` reports it (`major:minor`)
   * and `mountinfo` the mount table, as the launcher reads them; `masks` is
   * the masks the plan adds, or `refused: <reason>`.
   */
  function keepMasks(
    acl: Acl | undefined,
    options: {
      foreign?: boolean;
      workerUid?: number;
      mode?: number;
      keepName?: string;
      filesystem?: (path: string, keep: string) => number;
      device?: (path: string, keep: string) => string;
      mountinfo?: (keep: string) => string;
    },
  ) {
    const f = layout();
    const keep = join(f.root, options.keepName ?? "keep"),
      home = join(keep, "shelf", "google-home");
    mkdirSync(home, { recursive: true });
    chmodSync(keep, options.mode ?? 0o710);
    expect(acl ? setAcl(keep, acl) : 0, "KEEP_ACL_SET").toBe(0);
    cleanups.push(
      registerWorkerPrivateHomes(f.brain, { homes: [{ path: home, name: CONFIGURED }] }),
    );
    const { getuid, getgid } = process;
    if (options.foreign) process.getuid = () => 4242;
    process.getgid = () => 4243;
    const { filesystem, device, mountinfo } = options;
    let masks: string[] | string, message: string | undefined;
    try {
      masks = privateHomeMasks(f.brain, ["--ro-bind", keep, "/ithaca"], {
        separateIdentity: true,
        ...(options.workerUid === undefined ? {} : { workerUid: options.workerUid }),
        ...(filesystem ? { statfs: (path: string) => ({ type: filesystem(path, keep) }) } : {}),
        ...(device ? { stat: (path: string) => ({ dev: makedev(device(path, keep)) }) } : {}),
        ...(mountinfo ? { mountinfo: () => mountinfo(keep) } : {}),
      });
    } catch (error) {
      masks = error instanceof WorkerPrivateHomeError ? `refused: ${error.reason}` : String(error);
      message = (error as Error).message;
    } finally {
      process.getuid = getuid;
      process.getgid = getgid;
    }
    return { mode: lstatSync(keep).mode & 0o7777, masks, message, brain: f.brain, root: f.root };
  }
  const KEEP_HOME_MASK = [
    "--tmpfs",
    "/ithaca/shelf/google-home",
    "--remount-ro",
    "/ithaca/shelf/google-home",
  ];
  const ACL_NOTE = NO_ACL ? ` (ACL case skipped: ${NO_ACL})` : "";
  /** A verified worker uid no entry here names. */
  const OTHER_UID = 4245;

  test(`another user's keep, which a verified worker uid neither owns nor may search, is a barrier: the root bind plans exactly as before; with an ACL whose grant may reach that uid, the home's mask is laid${ACL_NOTE}`, () => {
    const seen = identityPlans();
    const credited = argvOf(seen.foreignVerified.registered, "FOREIGN_KEEP_PLANNED");
    expect(bindAt(credited, "--ro-bind", "/"), "FOREIGN_KEEP_ROOT_BIND_CONTROL").toBeGreaterThan(
      -1,
    );
    expect(
      maskedAfter(
        argvOf(seen.foreignVerified.unregistered, "UNREGISTERED_FOREIGN_KEEP_PLANNED"),
        seen.home,
        -1,
      ),
      "UNREGISTERED_FOREIGN_KEEP_SHOWS_NO_MASK_CONTROL",
    ).toBe(false);
    // As boot left the home unmasked behind that directory.
    expect(credited, "FOREIGN_BARRIER_CREDITED_AGAINST_THE_VERIFIED_WORKER").toEqual(
      argvOf(seen.foreignVerified.unregistered, "UNREGISTERED_FOREIGN_KEEP_PLANNED"),
    );
    // #5580: the same mode bits, 0710, can be an ACL's mask standing for a grant the mode bits do not show.
    expect(
      keepMasks(undefined, { foreign: true, workerUid: OTHER_UID }).masks,
      "FOREIGN_KEEP_WITHOUT_AN_ACL_IS_A_BARRIER_CONTROL",
    ).toEqual([]);
    if (NO_ACL) return;
    // A named group's grant: no probe verified the identity's groups, so it may be one of them.
    const granted = keepMasks(
      { groups: [[MAPPED_GID, 0o1]], mask: 0o1 },
      { foreign: true, workerUid: OTHER_UID },
    );
    expect(granted.mode, "FOREIGN_KEEP_ACL_MASK_READS_AS_THE_GROUP_BITS_CONTROL").toBe(0o710);
    expect(granted.masks, "FOREIGN_BARRIER_ACL_GRANT_KEEPS_THE_MASK").toEqual(KEEP_HOME_MASK);
    // The control: a grant to the keep's own owner only reaches no one else.
    expect(
      keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, { foreign: true, workerUid: OTHER_UID })
        .masks,
      "FOREIGN_KEEP_ACL_GRANTING_ONLY_ITS_OWNER_IS_A_BARRIER_CONTROL",
    ).toEqual([]);
  }, 90_000);

  (NO_ACL ? test.skip : test)(
    `a server-owned keep counts as a barrier only where its ACL also denies the identity search${ACL_NOTE}`,
    () => {
      // The control: no ACL, so its mode bits (0710, a group the identity is not in) tell the whole story.
      expect(
        keepMasks(undefined, { workerUid: MAPPED_UID }).masks,
        "SERVER_KEEP_WITHOUT_AN_ACL_IS_A_BARRIER_CONTROL",
      ).toEqual([]);
      // The identity's own uid named with search: `user:<worker>:--x`, `mask::--x`.
      const granted = keepMasks(
        { users: [[MAPPED_UID, 0o1]], mask: 0o1 },
        { workerUid: MAPPED_UID },
      );
      expect(granted.mode, "SERVER_KEEP_ACL_MASK_READS_AS_THE_GROUP_BITS_CONTROL").toBe(0o710);
      expect(granted.masks, "SERVER_KEEP_ACL_GRANTING_THE_WORKER_KEEPS_THE_MASK").toEqual(
        KEEP_HOME_MASK,
      );
      // With no verified uid, any named user's grant may be the identity's; a named group's may be one of its groups.
      expect(
        keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, {}).masks,
        "SERVER_KEEP_ACL_GRANTING_A_NAMED_USER_UNVERIFIED_KEEPS_THE_MASK",
      ).toEqual(KEEP_HOME_MASK);
      expect(
        keepMasks({ groups: [[MAPPED_GID, 0o1]], mask: 0o1 }, { workerUid: OTHER_UID }).masks,
        "SERVER_KEEP_ACL_GRANTING_A_NAMED_GROUP_KEEPS_THE_MASK",
      ).toEqual(KEEP_HOME_MASK);
      // The controls: a grant to another user only, or the identity's own entry without search (it decides, whatever groups grant), keeps the barrier.
      expect(
        keepMasks({ users: [[MAPPED_UID, 0o1]], mask: 0o1 }, { workerUid: OTHER_UID }).masks,
        "SERVER_KEEP_ACL_GRANTING_ANOTHER_USER_IS_A_BARRIER_CONTROL",
      ).toEqual([]);
      expect(
        keepMasks(
          { users: [[MAPPED_UID, 0o4]], groups: [[MAPPED_GID, 0o1]], mask: 0o5 },
          { workerUid: MAPPED_UID },
        ).masks,
        "SERVER_KEEP_ACL_DENYING_THE_WORKER_IS_A_BARRIER_CONTROL",
      ).toEqual([]);
    },
  );

  /**
   * `statfs(2)` magic numbers (`f_type`): the filesystems whose kernel driver
   * enforces POSIX mode bits and access ACLs itself, as the man page lists them
   * from the kernel's `include/uapi/linux/magic.h`, and ZFS, whose
   * `ZFS_SUPER_MAGIC` OpenZFS defines out of tree; and others whose driver
   * does not, FUSE among them unless its mount has `default_permissions`.
   */
  const POSIX_FILESYSTEMS = {
    ext4: 0xef53,
    xfs: 0x58465342,
    btrfs: 0x9123683e,
    tmpfs: 0x01021994,
    f2fs: 0xf2f52010,
    overlayfs: 0x794c7630,
  };
  const FUSE = 0x65735546;
  /** OpenZFS's `ZFS_SUPER_MAGIC`: credited only by its dataset's ACL type, as the mount table shows it (#5612). */
  const ZFS = 0x2fc12fc1;
  const OTHER_FILESYSTEMS = {
    fuse: FUSE,
    nfs: 0x6969,
    cifs: 0xff534d42,
    smb2: 0xfe534d42,
    v9fs: 0x01021997,
    unknown: 0x0d15ea5e,
  };
  const UNVERIFIED = `holds ${CONFIGURED}, behind a directory the worker identity may not search, on a filesystem the server cannot verify enforces that`;

  test("a keep counts as a barrier only on a filesystem whose kernel enforces its mode bits and ACLs; anywhere else, or where that cannot be read, the identity that lays the home's mask may not pass it, so the launch refuses (#5589 review F2)", () => {
    for (const [kind, options] of [
      ["server-owned", { workerUid: MAPPED_UID }],
      ["foreign", { foreign: true, workerUid: OTHER_UID }],
    ] as const) {
      for (const [name, type] of Object.entries(POSIX_FILESYSTEMS))
        expect(
          keepMasks(undefined, { ...options, filesystem: () => type }).masks,
          `KEEP_ON_A_CREDITED_FILESYSTEM_IS_A_BARRIER: ${kind} ${name}`,
        ).toEqual([]);
      for (const [name, type] of Object.entries(OTHER_FILESYSTEMS)) {
        // The worker identity lays the mask itself, through the keep: never a mask bubblewrap may be unable to install.
        expect(
          keepMasks(undefined, { ...options, filesystem: () => type }).masks,
          `KEEP_ON_AN_UNCREDITED_FILESYSTEM_REFUSES_THE_LAUNCH: ${kind} ${name}`,
        ).toBe("refused: unverified_barrier");
        // Without a group-class search bit no ACL is read, but the mode bits still assume the kernel enforces them.
        expect(
          keepMasks(undefined, { ...options, mode: 0o700, filesystem: () => type }).masks,
          `KEEP_WITHOUT_A_GROUP_SEARCH_BIT_ON_AN_UNCREDITED_FILESYSTEM_REFUSES: ${kind} ${name}`,
        ).toBe("refused: unverified_barrier");
        // The control: a keep the identity may search, on the same filesystem, is no barrier, and the identity lays the mask through it.
        expect(
          keepMasks(undefined, { ...options, mode: 0o711, filesystem: () => type }).masks,
          `PASSABLE_KEEP_ON_AN_UNCREDITED_FILESYSTEM_MASKED_CONTROL: ${kind} ${name}`,
        ).toEqual(KEEP_HOME_MASK);
      }
      expect(
        keepMasks(undefined, { ...options, mode: 0o700, filesystem: () => POSIX_FILESYSTEMS.ext4 })
          .masks,
        `KEEP_WITHOUT_A_GROUP_SEARCH_BIT_ON_A_POSIX_FILESYSTEM_IS_A_BARRIER_CONTROL: ${kind}`,
      ).toEqual([]);
      const unreadable = () => {
        throw Object.assign(new Error("EIO: i/o error, statfs"), { code: "EIO" });
      };
      expect(
        keepMasks(undefined, { ...options, filesystem: unreadable }).masks,
        `KEEP_WHOSE_FILESYSTEM_CANNOT_BE_READ_REFUSES: ${kind}`,
      ).toBe("refused: unverified_barrier");
      // The keep's own filesystem decides: the directory the identity cannot search.
      const fuseAt = (at: "keep" | "below") => (path: string, keep: string) =>
        (path === keep) === (at === "keep") ? OTHER_FILESYSTEMS.fuse : POSIX_FILESYSTEMS.ext4;
      expect(
        keepMasks(undefined, { ...options, filesystem: fuseAt("keep") }).masks,
        `KEEP_ITSELF_UNCREDITED_REFUSES: ${kind}`,
      ).toBe("refused: unverified_barrier");
      expect(
        keepMasks(undefined, { ...options, filesystem: fuseAt("below") }).masks,
        `ONLY_THE_KEEPS_OWN_FILESYSTEM_DECIDES_CONTROL: ${kind}`,
      ).toEqual([]);
    }
    const refused = keepMasks(undefined, { workerUid: MAPPED_UID, filesystem: () => FUSE });
    expect(refused.message, "UNVERIFIED_BARRIER_REFUSAL_NAMES_THE_ROLE_AND_THE_HOME").toContain(
      `A path this worker binds ${UNVERIFIED}`,
    );
    expect(refused.message, "UNVERIFIED_BARRIER_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(
      refused.root,
    );
    expect(
      workerPrivateHomeRefusal(refused.brain, refused.message ?? ""),
      "UNVERIFIED_BARRIER_REFUSAL_RECOGNIZED",
    ).toEqual({ subject: "A path this worker binds", home: CONFIGURED });
  });

  /**
   * `st_dev` for a device the mount table writes as `major:minor`, encoded as
   * glibc's `makedev(3)` encodes it: the launcher decodes what `stat(2)`
   * reports for a directory to find the mount table's rows of its filesystem.
   */
  function makedev(device: string): bigint {
    const [major, minor] = device.split(":").map(BigInt) as [bigint, bigint];
    return (
      (minor & 0xffn) |
      ((major & 0xfffn) << 8n) |
      ((minor & ~0xffn) << 12n) |
      ((major & ~0xfffn) << 32n)
    );
  }
  /**
   * A mount-table line as `/proc/self/mountinfo` writes one: its mount id, the
   * id of the mount it sits on (a mount stacked on another at one place sits
   * on that one), the device `stat(2)` reports for its filesystem's files,
   * the mount point escaped, then the filesystem's type and its super
   * options. By default it is one mount on the root mount ({@link ROOT_LINE}).
   */
  const mountLine = (
    point: string,
    superOptions: string,
    fstype = "fuse.odysseus",
    mountOptions = "rw,nosuid,nodev,relatime",
    {
      id = 101,
      parent = 29,
      device = "0:77",
    }: { id?: number; parent?: number; device?: string } = {},
  ) =>
    `${id} ${parent} ${device} / ${point.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)} ${mountOptions} shared:9 - ${fstype} odysseus ${superOptions}`;
  const ROOT_LINE = "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw";
  /** Every order of a table's rows: the kernel lists mounts as it pleases, so no order may decide which one holds a directory. A test asserts each order's masks, in this order. */
  const orders = <T>(rows: readonly T[]): T[][] =>
    rows.length <= 1
      ? [[...rows]]
      : rows.flatMap((row, at) =>
          orders([...rows.slice(0, at), ...rows.slice(at + 1)]).map((rest) => [row, ...rest]),
        );
  /** One table a test lists: its label, its rows besides the root mount, the keep's device, and more `keepMasks` options. */
  type MountCase = readonly [
    label: string,
    lines: (keep: string) => string[],
    device?: string,
    options?: { keepName?: string },
  ];
  /**
   * `keepMasks` options for each order of a table: the root mount, then
   * `lines`, with the keep's filesystem on `device`.
   */
  const tables = <O extends object>(
    options: O,
    filesystem: number,
    lines: (keep: string) => string[],
    device = "0:77",
  ) =>
    orders(lines("/ithaca")).map((_, order) => ({
      ...options,
      filesystem: () => filesystem,
      device: () => device,
      mountinfo: (keep: string) => [ROOT_LINE, ...orders(lines(keep))[order]!].join("\n"),
    }));

  describe("a FUSE keep counts as a barrier only where the mount that holds it, as the mount table shows it, has default_permissions: the kernel then checks mode bits itself (#5589 review F2, #5612 review F1)", () => {
    const fuse = { workerUid: MAPPED_UID };
    const line = (
      point: string,
      superOptions: string,
      at: { id?: number; parent?: number; device?: string } = {},
    ) => mountLine(point, superOptions, "fuse.odysseus", undefined, at);
    for (const [label, lines, device, options] of [
      [
        "FUSE_KEEP_WITH_DEFAULT_PERMISSIONS_IS_A_BARRIER",
        (keep: string) => [line(keep, "rw,user_id=0,group_id=0,default_permissions,allow_other")],
      ],
      [
        "FUSE_MOUNT_ABOVE_THE_KEEP_WITH_DEFAULT_PERMISSIONS_IS_A_BARRIER",
        (keep: string) => [line(dirname(keep), "rw,default_permissions")],
      ],
      [
        "FUSEBLK_KEEP_WITH_DEFAULT_PERMISSIONS_IS_A_BARRIER",
        (keep: string) => [mountLine(keep, "rw,default_permissions", "fuseblk")],
      ],
      [
        "FUSE_KEEP_WITH_AN_ESCAPED_MOUNT_POINT_IS_A_BARRIER",
        (keep: string) => [line(keep, "rw,default_permissions")],
        undefined,
        { keepName: "odysseus keep" },
      ],
      // Mounted over one another at one place, the mount on top sits on the one below it, and holds the keep.
      [
        "FUSE_KEEP_WITH_IT_ON_THE_TOP_MOUNT_IS_A_BARRIER",
        (keep: string) => [
          line(keep, "rw", { id: 101, device: "0:77" }),
          line(keep, "rw,default_permissions", { id: 102, parent: 101, device: "0:78" }),
        ],
        "0:78",
      ],
      // Anonymous devices past minor 255 keep their high minor bits above the major in `st_dev`.
      [
        "FUSE_KEEP_ON_A_DEVICE_PAST_MINOR_255_IS_A_BARRIER",
        (keep: string) => [line(keep, "rw,default_permissions", { device: "0:345" })],
        "0:345",
      ],
    ] as MountCase[])
      test(label, () => {
        const each = tables(fuse, FUSE, lines, device);
        expect(
          each.map((table) => keepMasks(undefined, { ...table, ...options }).masks),
          label,
        ).toEqual(each.map(() => []));
      });
    for (const [label, lines, device] of [
      [
        "FUSE_KEEP_WITHOUT_DEFAULT_PERMISSIONS_REFUSES",
        (keep: string) => [line(keep, "rw,user_id=0,group_id=0,allow_other")],
      ],
      [
        "FUSE_KEEP_WITH_IT_ONLY_AMONG_ITS_MOUNT_OPTIONS_REFUSES",
        (keep: string) => [mountLine(keep, "rw", "fuse.odysseus", "rw,default_permissions")],
      ],
      [
        "FUSE_KEEP_WHOSE_MOUNT_IS_NOT_LISTED_REFUSES",
        (keep: string) => [line(join(dirname(keep), "brain"), "rw,default_permissions")],
      ],
      [
        "FUSE_KEEP_WHOSE_LISTED_MOUNT_IS_NOT_FUSE_REFUSES",
        (keep: string) => [mountLine(keep, "rw,default_permissions", "ext4")],
      ],
      [
        "FUSE_KEEP_WITHOUT_IT_ON_THE_TOP_MOUNT_REFUSES",
        (keep: string) => [
          line(keep, "rw,default_permissions", { id: 101, device: "0:77" }),
          line(keep, "rw", { id: 102, parent: 101, device: "0:78" }),
        ],
        "0:78",
      ],
      [
        "FUSE_KEEP_WHOSE_NEAREST_MOUNT_LACKS_IT_REFUSES",
        (keep: string) => [
          line(dirname(keep), "rw,default_permissions", { id: 101, device: "0:76" }),
          line(keep, "rw", { id: 102, parent: 101, device: "0:77" }),
        ],
      ],
      // 345 keeps its low byte, 89, below the major: a decode that dropped the high minor bits would match them.
      [
        "FUSE_KEEP_ON_ANOTHER_DEVICE_THAN_THE_MOUNT_REFUSES",
        (keep: string) => [line(keep, "rw,default_permissions", { device: "0:345" })],
        "0:89",
      ],
    ] as MountCase[])
      test(label, () => {
        const each = tables(fuse, FUSE, lines, device);
        expect(
          each.map((table) => keepMasks(undefined, table).masks),
          label,
        ).toEqual(each.map(() => "refused: unverified_barrier"));
      });
    test("FUSE_KEEP_WHOSE_MOUNT_TABLE_CANNOT_BE_READ_REFUSES", () => {
      const unreadable = () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/proc/self/mountinfo'"), {
          code: "EACCES",
        });
      };
      expect(
        keepMasks(undefined, { ...fuse, filesystem: () => FUSE, mountinfo: unreadable }).masks,
        "FUSE_KEEP_WHOSE_MOUNT_TABLE_CANNOT_BE_READ_REFUSES",
      ).toBe("refused: unverified_barrier");
    });
  });

  describe("a ZFS keep counts as a barrier only where the dataset that holds it, as the mount table's super options show it, keeps exactly one ACL type, POSIX or none: an NFSv4 ACL, which the POSIX ACL read sees as no ACL, an unknown or a second type refuses, as does a mount the rows do not determine (#5612, review F1 and F2)", () => {
    for (const [kind, options] of [
      ["server-owned", { workerUid: MAPPED_UID }],
      ["foreign", { foreign: true, workerUid: OTHER_UID }],
    ] as const) {
      const dataset = (
        point: string,
        superOptions: string,
        at: { id?: number; parent?: number; device?: string } = {},
        fstype = "zfs",
      ) => mountLine(point, superOptions, fstype, undefined, at);
      for (const [label, lines, device] of [
        [
          "ZFS_KEEP_WITH_POSIX_ACLS_IS_A_BARRIER",
          (keep: string) => [dataset(keep, "rw,xattr,posixacl,casesensitive")],
        ],
        [
          "ZFS_KEEP_WITHOUT_ACLS_IS_A_BARRIER",
          (keep: string) => [dataset(keep, "rw,xattr,noacl,casesensitive")],
        ],
        [
          "ZFS_DATASET_ABOVE_THE_KEEP_WITH_POSIX_ACLS_IS_A_BARRIER",
          (keep: string) => [dataset(dirname(keep), "rw,xattr,posixacl")],
        ],
        [
          "ZFS_KEEP_WITH_ACLTYPE_POSIX_IS_A_BARRIER",
          (keep: string) => [dataset(keep, "rw,acltype=posix")],
        ],
        [
          "ZFS_KEEP_WITH_ONE_ACL_TYPE_SPELLED_TWICE_IS_A_BARRIER",
          (keep: string) => [dataset(keep, "rw,posixacl,acltype=posixacl")],
        ],
        // Mounted over one another at one place, the dataset on top sits on the one below it, and holds the keep.
        [
          "ZFS_KEEP_WITH_POSIX_ACLS_ON_THE_TOP_MOUNT_IS_A_BARRIER",
          (keep: string) => [
            dataset(keep, "rw,nfs4acl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,posixacl", { id: 102, parent: 101, device: "0:51" }),
          ],
          "0:51",
        ],
        // A dataset mounted over a directory above the keep hides one mounted at the keep earlier: the keep lies on the later one.
        [
          "ZFS_NFSV4_CHILD_HIDDEN_BY_A_POSIX_OVERMOUNT_OF_ITS_ANCESTOR_IS_A_BARRIER",
          (keep: string) => [
            dataset(keep, "rw,nfs4acl", { id: 101, device: "0:50" }),
            dataset(dirname(keep), "rw,posixacl", { id: 102, device: "0:51" }),
          ],
          "0:51",
        ],
        // `mount --bind` of the keep's dataset over itself: two rows of one filesystem, one on top of the other.
        [
          "ZFS_KEEP_ON_A_BIND_STACK_OF_ITS_OWN_DATASET_IS_A_BARRIER",
          (keep: string) => [
            dataset(keep, "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,posixacl", { id: 102, parent: 101, device: "0:50" }),
          ],
          "0:50",
        ],
        // A host's own table lists namespace files, whose root is no path.
        [
          "ZFS_KEEP_BESIDE_A_NAMESPACE_FILE_ROW_IS_A_BARRIER",
          (keep: string) => [
            dataset(keep, "rw,posixacl"),
            "151 29 0:4 mnt:[4026532230] /run/odysseus/ns rw shared:9 - nsfs nsfs rw",
          ],
        ],
      ] as MountCase[])
        test(`${label}: ${kind}`, () => {
          const each = tables(options, ZFS, lines, device);
          expect(
            each.map((table) => keepMasks(undefined, table).masks),
            `${label}: ${kind}`,
          ).toEqual(each.map(() => []));
        });
      for (const [label, lines, device] of [
        [
          "ZFS_KEEP_WITH_NFSV4_ACLS_REFUSES",
          (keep: string) => [dataset(keep, "rw,xattr,nfs4acl,casesensitive")],
        ],
        [
          "ZFS_KEEP_WITH_ACLTYPE_NFSV4_REFUSES",
          (keep: string) => [dataset(keep, "rw,acltype=nfsv4")],
        ],
        [
          "ZFS_KEEP_WITH_AN_UNKNOWN_ACLTYPE_REFUSES",
          (keep: string) => [dataset(keep, "rw,acltype=odysseus")],
        ],
        [
          "ZFS_KEEP_WITH_DISAGREEING_ACL_TYPES_REFUSES",
          (keep: string) => [dataset(keep, "rw,posixacl,nfs4acl")],
        ],
        // Two types the launcher would each credit alone still disagree: which one the dataset keeps is unknown.
        [
          "ZFS_KEEP_WITH_POSIX_AND_NO_ACL_TYPES_REFUSES",
          (keep: string) => [dataset(keep, "rw,xattr,posixacl,noacl")],
        ],
        [
          "ZFS_KEEP_WITH_ACLTYPE_OFF_AND_POSIX_ACLS_REFUSES",
          (keep: string) => [dataset(keep, "rw,acltype=off,posixacl")],
        ],
        [
          "ZFS_KEEP_WITH_NO_ACL_TYPE_LISTED_REFUSES",
          (keep: string) => [dataset(keep, "rw,xattr,casesensitive")],
        ],
        [
          "ZFS_KEEP_WITH_IT_ONLY_AMONG_ITS_MOUNT_OPTIONS_REFUSES",
          (keep: string) => [mountLine(keep, "rw,xattr", "zfs", "rw,posixacl")],
        ],
        [
          "ZFS_KEEP_WHOSE_MOUNT_IS_NOT_LISTED_REFUSES",
          (keep: string) => [dataset(join(dirname(keep), "brain"), "rw,posixacl")],
        ],
        [
          "ZFS_KEEP_WHOSE_LISTED_MOUNT_IS_NOT_ZFS_REFUSES",
          (keep: string) => [dataset(keep, "rw,posixacl", {}, "ext4")],
        ],
        [
          "ZFS_KEEP_WITH_NFSV4_ACLS_ON_THE_TOP_MOUNT_REFUSES",
          (keep: string) => [
            dataset(keep, "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,nfs4acl", { id: 102, parent: 101, device: "0:51" }),
          ],
          "0:51",
        ],
        [
          "ZFS_KEEP_WHOSE_NEAREST_DATASET_KEEPS_NFSV4_ACLS_REFUSES",
          (keep: string) => [
            dataset(dirname(keep), "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,nfs4acl", { id: 102, parent: 101, device: "0:51" }),
          ],
          "0:51",
        ],
        // The review's topology (F1): the POSIX dataset at the keep is still listed, but an NFSv4 dataset mounted over a directory above it hides it, and holds the keep.
        [
          "ZFS_POSIX_CHILD_HIDDEN_BY_AN_NFSV4_OVERMOUNT_OF_ITS_ANCESTOR_REFUSES",
          (keep: string) => [
            dataset(keep, "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(dirname(keep), "rw,nfs4acl", { id: 102, device: "0:51" }),
          ],
          "0:51",
        ],
        // The keep's filesystem is on no mount the table shows at or above it: the dataset above it is not where it lies.
        [
          "ZFS_KEEP_WHOSE_DEVICE_ITS_VISIBLE_MOUNT_DOES_NOT_CARRY_REFUSES",
          (keep: string) => [dataset(dirname(keep), "rw,posixacl", { device: "0:50" })],
          "0:99",
        ],
        // The keep's device is that of a dataset another sits on top of: the table and the kernel disagree on where it lies.
        [
          "ZFS_KEEP_WHOSE_DEVICE_IS_ONLY_ON_A_BURIED_MOUNT_REFUSES",
          (keep: string) => [
            dataset(keep, "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,nfs4acl", { id: 102, parent: 101, device: "0:51" }),
          ],
          "0:50",
        ],
        // Two mounts on one parent at one place: neither sits on the other, so the rows do not say which holds the keep.
        [
          "ZFS_KEEP_ON_TWO_MOUNTS_OF_ONE_PARENT_AT_ONE_PLACE_REFUSES",
          (keep: string) => [
            dataset(keep, "rw,posixacl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,posixacl", { id: 102, device: "0:50" }),
          ],
          "0:50",
        ],
        // A filesystem's super options are its own, the same on every mount of it: rows of the keep's device that disagree are not what the kernel says.
        [
          "ZFS_KEEP_WHOSE_DEVICE_ROWS_DISAGREE_REFUSES",
          (keep: string) => [
            dataset(keep, "rw,nfs4acl", { id: 101, device: "0:50" }),
            dataset(keep, "rw,posixacl", { id: 102, parent: 101, device: "0:50" }),
          ],
          "0:50",
        ],
        [
          "ZFS_KEEP_IN_A_TABLE_WITH_A_ROW_IT_CANNOT_READ_REFUSES",
          (keep: string) => [dataset(keep, "rw,posixacl"), "151 29 0:4 odysseus"],
        ],
      ] as MountCase[])
        test(`${label}: ${kind}`, () => {
          const each = tables(options, ZFS, lines, device);
          expect(
            each.map((table) => keepMasks(undefined, table).masks),
            `${label}: ${kind}`,
          ).toEqual(each.map(() => "refused: unverified_barrier"));
        });
      test(`ZFS_KEEP_WHOSE_MOUNT_TABLE_OR_DEVICE_CANNOT_BE_READ_REFUSES: ${kind}`, () => {
        const unreadable = (what: string) => () => {
          throw Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: "EACCES" });
        };
        const [listed] = tables(options, ZFS, (keep) => [dataset(keep, "rw,posixacl")]);
        expect(
          keepMasks(undefined, { ...listed!, mountinfo: unreadable("open '/proc/self/mountinfo'") })
            .masks,
          `ZFS_KEEP_WHOSE_MOUNT_TABLE_CANNOT_BE_READ_REFUSES: ${kind}`,
        ).toBe("refused: unverified_barrier");
        expect(
          keepMasks(undefined, { ...listed!, device: unreadable("stat") }).masks,
          `ZFS_KEEP_WHOSE_DEVICE_CANNOT_BE_READ_REFUSES: ${kind}`,
        ).toBe("refused: unverified_barrier");
      });
      // The control: a keep the identity may search on an NFSv4 dataset is no barrier, and the identity lays the mask through it.
      test(`PASSABLE_KEEP_ON_AN_NFSV4_DATASET_MASKED_CONTROL: ${kind}`, () => {
        const [nfsv4] = tables(options, ZFS, (keep) => [dataset(keep, "rw,nfs4acl")]);
        expect(
          keepMasks(undefined, { ...nfsv4!, mode: 0o711 }).masks,
          `PASSABLE_KEEP_ON_AN_NFSV4_DATASET_MASKED_CONTROL: ${kind}`,
        ).toEqual(KEEP_HOME_MASK);
      });
    }
  });

  // Otherwise nothing proves the worker cannot pass another user's keep, and the home's mask is laid.
  for (const [name, label, why] of [
    [
      "foreignUnverified",
      "FOREIGN_BARRIER_UNVERIFIED_KEEPS_THE_MASK",
      "no probe verified the worker's uid",
    ],
    [
      "foreignWorkerOwns",
      "FOREIGN_BARRIER_THE_WORKER_OWNS_KEEPS_THE_MASK",
      "the worker's uid owns it",
    ],
    [
      "foreignGroupSearches",
      "FOREIGN_BARRIER_ITS_GROUP_SEARCHES_KEEPS_THE_MASK",
      "its group is the shared group, with a search bit",
    ],
    [
      "foreignOthersSearch",
      "FOREIGN_BARRIER_OTHERS_SEARCH_KEEPS_THE_MASK",
      "others have a search bit",
    ],
  ] as const)
    test(`another user's keep is no barrier when ${why}: the home's mask is laid inside the root bind`, () => {
      const seen = identityPlans(),
        argv = argvOf(seen[name].registered, `FOREIGN_KEEP_PLANNED: ${name}`);
      expect(maskedAfter(argv, seen.home, bindAt(argv, "--ro-bind", "/")), label).toBe(true);
    }, 90_000);
});

describe("every brain's homes in one process (#5565)", () => {
  const STANDALONE = "the standalone `brain google` home under the server's HOME";

  test("a home one brain registered refuses the same bind on another brain's launch, naming the launching brain's setting and that home", () => {
    const ithaca = layout(),
      sparta = layout();
    // Ithaca registers its home and the wrapper it names; Sparta registers only its own home.
    cleanups.push(
      registerWorkerPrivateHomes(ithaca.brain, {
        homes: [{ path: ithaca.home, name: CONFIGURED }],
        settings: [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: ithaca.token }],
      }),
    );
    const sparta1 = registerWorkerPrivateHomes(sparta.brain, {
      homes: [{ path: sparta.home, name: STANDALONE }],
    });
    cleanups.push(sparta1);
    const refused = plan(agent(sparta, [ithaca.token], [sparta.home]));
    expect(refused.error, "OTHER_BRAINS_HOME_BIND_REFUSED").toBeInstanceOf(WorkerPrivateHomeError);
    // Settings stay per brain: Sparta names no setting for that path, so the refusal names its role.
    expect(refusal(refused), "OTHER_BRAINS_HOME_REFUSAL_NAMES_THE_ROLE_AND_THAT_HOME").toContain(
      `A path this worker binds is ${CONFIGURED}, or a path inside it`,
    );
    expect(refusal(refused), "OTHER_BRAINS_HOME_REFUSAL_NEVER_NAMES_A_PATH").not.toContain(
      ithaca.root,
    );
    expect(
      workerPrivateHomeRefusal(sparta.brain, (refused.error as Error).message),
      "OTHER_BRAINS_HOME_REFUSAL_RECOGNIZED_FOR_THE_LAUNCHING_BRAIN",
    ).toEqual({ subject: "A path this worker binds", home: CONFIGURED });
    // Sparta's own setting for the path names it, never Ithaca's.
    cleanups.push(
      registerWorkerPrivateHomes(sparta.brain, {
        homes: [],
        settings: [{ setting: "BRAIN_UI_EXEC_KILLER", path: ithaca.token }],
      }),
    );
    expect(
      refusal(plan(agent(sparta, [ithaca.token], [sparta.home]))),
      "OTHER_BRAINS_HOME_REFUSAL_NAMES_THE_LAUNCHING_BRAINS_SETTING",
    ).toContain(`BRAIN_UI_EXEC_KILLER is ${CONFIGURED}, or a path inside it`);
  });

  test("a bind holding another brain's home gets that home's mask, and once that brain's host disposes its registration nothing is checked for it", () => {
    const ithaca = layout(),
      sparta = layout();
    const dispose = registerWorkerPrivateHomes(ithaca.brain, {
      homes: [{ path: ithaca.home, name: CONFIGURED }],
    });
    cleanups.push(dispose);
    const planned = plan(agent(sparta, [ithaca.vault], []));
    expect(planned.error, "OTHER_BRAINS_PARENT_BIND_PLANNED").toBeUndefined();
    const argv = planned.argv!,
      bound = bindAt(argv, "--ro-bind", ithaca.vault);
    expect(bound, "OTHER_BRAINS_PARENT_BIND_BOUND_CONTROL").toBeGreaterThan(-1);
    expect(maskedAfter(argv, ithaca.home, bound), "OTHER_BRAINS_HOME_MASKED_IN_A_PARENT_BIND").toBe(
      true,
    );
    dispose();
    expect(
      homeBinds(plan(agent(sparta, [ithaca.token], [])).argv, ithaca),
      "DISPOSED_OTHER_BRAINS_HOME_CHECKS_NOTHING",
    ).toEqual([ithaca.token]);
  });
});
