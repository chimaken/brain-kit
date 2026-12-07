/**
 * Named private homes no worker view may show (#5540): the directories a host
 * masks at boot because each holds a credential (the Google homes), named so
 * a refusal can say which one without its path. A host registers them per
 * brain, with the operator settings whose paths a worker may bind, and the
 * launcher checks every bind of every launch against the homes every brain in
 * the process registered (#5565; `workerCommand`, `worker-launcher.ts`): a
 * bind source that is a home, or lies inside one, refuses the launch, and a
 * bind that holds one gets the home's mask laid inside it unless the finished
 * mount table already hides the home there. The check reads the finished
 * mount plan, so it covers whatever a backend, an injected backend registry
 * or a later envelope adds, and refuses only what a launch would actually bind.
 */
import { lstatSync, realpathSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import { kernelRealpath } from "./worker-private-state.js";

/** A private home as the host masked it at boot, with the name a refusal gives it instead of its path. */
export interface WorkerPrivateHome {
  /** Canonical, as boot masked it; compared as it stands, so a home moved since boot still counts. */
  readonly path: string;
  readonly name: string;
}

/** An operator setting whose path a worker may bind, so a refusal names the setting. */
export interface WorkerHomeSetting {
  readonly setting: string;
  readonly path: string;
}

/** What one host registers for a brain. */
export interface WorkerPrivateHomes {
  readonly homes: readonly WorkerPrivateHome[];
  readonly settings?: readonly WorkerHomeSetting[];
}

/** Brain -> registrations. One registry per process, whichever copy of this package a caller loaded. */
const REGISTRY = Symbol.for("@schlessera/brain-ui-sdk/worker-private-homes-registry");
const registry: Map<string, Set<WorkerPrivateHomes>> = ((globalThis as Record<symbol, unknown>)[
  REGISTRY
] ??= new Map()) as Map<string, Set<WorkerPrivateHomes>>;

const brainKey = (brain: string): string => {
  try {
    return kernelRealpath(brain);
  } catch {
    return normalize(brain);
  }
};

/** Register the private homes of one brain's host; returns its disposer. */
export function registerWorkerPrivateHomes(brain: string, homes: WorkerPrivateHomes): () => void {
  const key = brainKey(brain);
  const set = registry.get(key) ?? new Set<WorkerPrivateHomes>();
  set.add(homes);
  registry.set(key, set);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    set.delete(homes);
    if (!set.size && registry.get(key) === set) registry.delete(key);
  };
}

/**
 * The homes a launch for `brain` is checked against, and the settings its
 * refusal may name. Every brain's workers share this process and the host's
 * filesystem, so the homes are those every brain in the process registered
 * (#5565), the brain's own first; the settings stay the brain's own.
 */
export function workerPrivateHomes(brain: string): {
  homes: WorkerPrivateHome[];
  settings: WorkerHomeSetting[];
} {
  const key = brainKey(brain);
  const own = [...(registry.get(key) ?? [])];
  const homes = new Map<string, WorkerPrivateHome>();
  for (const entry of [
    ...own,
    ...[...registry].flatMap(([other, set]) => (other === key ? [] : [...set])),
  ])
    for (const home of entry.homes) if (!homes.has(home.path)) homes.set(home.path, home);
  return {
    homes: [...homes.values()],
    settings: own.flatMap((entry) => entry.settings ?? []),
  };
}

/** What a bind is, for a refusal that cannot name a setting. */
export const WORKER_BIND_ROLES = {
  bound: "A path this worker binds",
  transportMirror: "The Git transport's mirror",
  transportRemote: "The brain's local Git remote",
  transportRead: "A path the Git transport reads",
} as const;

/** The refusal's text: the setting or role and the home's name, never a path. */
function refusalMessage(subject: string, home: string, setting: boolean): string {
  return (
    `${subject} is ${home}, or a path inside it: ` +
    "a worker would see that home, so this launch did not start. " +
    `${setting ? `Point ${subject} at a path apart from it` : "Move that path apart from it"}; the next launch is checked again.`
  );
}

/** A launch refused because it would bind a named private home (#5540). Never a `WorkerHostError`: the host is fine. */
export class WorkerPrivateHomeError extends BackendRequestError {
  constructor(
    /** The setting, or the bind's role when no setting names it. */
    readonly subject: string,
    /** The home's name. */
    readonly home: string,
    setting: boolean,
  ) {
    super(refusalMessage(subject, home, setting));
    this.name = "WorkerPrivateHomeError";
  }
}

/**
 * Whether `message` is, exactly, a refusal this registry would give for a
 * brain: a backend reports a launch failure as an error frame, or a host
 * relays a thrown one as one, and the frame keeps only the message. Matched
 * against what the registered names compose, so only a message the host
 * itself built is recognized, and it names a setting and a home, never a path.
 */
export function workerPrivateHomeRefusal(
  brain: string,
  message: string,
): { subject: string; home: string } | undefined {
  const { homes, settings } = workerPrivateHomes(brain);
  const subjects: [string, boolean][] = [
    ...settings.map(({ setting }): [string, boolean] => [setting, true]),
    ...Object.values(WORKER_BIND_ROLES).map((role): [string, boolean] => [role, false]),
  ];
  for (const { name } of homes)
    for (const [subject, setting] of subjects)
      if (refusalMessage(subject, name, setting) === message) return { subject, home: name };
  return undefined;
}

/** A path as Bun and as the kernel resolve it, and as written: a bind lands on one of them. */
function resolutions(path: string): string[] {
  const names = new Set([normalize(path)]);
  try {
    names.add(realpathSync(path));
  } catch {
    /* Missing: bubblewrap fails on it; the written name still counts. */
  }
  try {
    names.add(kernelRealpath(path));
  } catch {
    /* As above. */
  }
  return [...names];
}

/** The setting a bound path comes from: the setting's path itself, a directory it names, or a package directory holding it. */
function settingOf(
  sources: readonly string[],
  settings: readonly WorkerHomeSetting[],
): string | undefined {
  const named = settings.map((entry) => ({
    setting: entry.setting,
    paths: resolutions(entry.path),
  }));
  const match = (test: (path: string, source: string) => boolean) =>
    named.find(({ paths }) => paths.some((path) => sources.some((source) => test(path, source))))
      ?.setting;
  return (
    match((path, source) => path === source) ??
    match((path, source) => isWithin(path, source)) ??
    match((path, source) => isWithin(source, path))
  );
}

const BIND_OPTIONS = new Set([
  "--bind",
  "--ro-bind",
  "--bind-try",
  "--ro-bind-try",
  "--dev-bind",
  "--dev-bind-try",
]);
/** Options that mount a fresh filesystem over their one destination. */
const FRESH_MOUNTS = new Set(["--tmpfs", "--proc", "--dev", "--mqueue"]);

/** One mount of a plan: its place in the argv, its host source when it binds one, and where it lands. */
interface PlannedMount {
  at: number;
  source?: string;
  destination: string;
}

/** Every mount of a bubblewrap mount section, in the order bubblewrap lays them. */
function plannedMounts(mounts: readonly string[]): PlannedMount[] {
  const planned: PlannedMount[] = [];
  for (let at = 0; at < mounts.length; at++) {
    const option = mounts[at]!;
    if (BIND_OPTIONS.has(option) && at + 2 < mounts.length) {
      planned.push({ at, source: mounts[at + 1]!, destination: normalize(mounts[at + 2]!) });
      at += 2;
    } else if (FRESH_MOUNTS.has(option) && at + 1 < mounts.length) {
      planned.push({ at, destination: normalize(mounts[at + 1]!) });
      at += 1;
    }
  }
  return planned;
}

/** `path` holds `inside` strictly; `/` holds every other absolute path. */
const holdsStrictly = (path: string, inside: string) =>
  path !== inside && isWithin(path, inside, { trailingSeparator: "boundary" });

/** What a home is now: a directory or another node a mask can cover, or nothing to mask (missing, or a link a worker resolves in its own view). */
function homeNode(path: string): "directory" | "file" | undefined {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return undefined;
    return info.isDirectory() ? "directory" : "file";
  } catch {
    return undefined;
  }
}

/** Whether `path` is the node at `home` itself, not a link to it. */
function sameNode(path: string, home: string): boolean {
  try {
    const shown = lstatSync(path),
      held = lstatSync(home);
    return !shown.isSymbolicLink() && shown.dev === held.dev && shown.ino === held.ino;
  } catch {
    return false;
  }
}

/** The directory bubblewrap binds for a source: the kernel's resolution, as it opens it. */
function boundRoot(source: string): string {
  try {
    return kernelRealpath(source);
  } catch {
    try {
      return realpathSync(source);
    } catch {
      return normalize(source);
    }
  }
}

/**
 * Whether a directory on the path from a bind's root down to a home (`below`
 * the root), the root included, is one the separate worker identity cannot
 * search: server-owned, with no search bit for the server's shared group or
 * for others, as `workerMaskCover` (`worker-launcher.ts`) judges an ancestor.
 * Inside the bind that directory keeps its owner and mode, so the home stays
 * out of that identity's reach. A barrier above the bind's root does not
 * count: the bind restores the path below it without it.
 */
function searchBarrier(root: string, below: string): boolean {
  const serverUid = process.getuid?.(),
    sharedGid = process.getgid?.();
  const parts = below.split("/").filter(Boolean);
  for (let depth = 0; depth < parts.length; depth++) {
    try {
      const info = lstatSync(join(root, ...parts.slice(0, depth)));
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== serverUid) continue;
      const searchable = info.gid === sharedGid ? info.mode & 0o010 : info.mode & 0o001;
      if (!searchable) return true;
    } catch {
      /* Unknown: proves no barrier. */
    }
  }
  return false;
}

/**
 * The private homes in a launch's finished mount plan (#5540, #5565), as the
 * masks it still needs. `mounts` is the bubblewrap mount section, before any
 * variable or the command; the masks this returns go after it, before the
 * namespace seal.
 *
 * - A bind source that is a registered home, or lies inside one, refuses the
 *   launch: laying the home's mask again over it would leave the bound path
 *   empty.
 * - A bind source that holds a home puts the home at a place inside the
 *   worker. A later mount over that place, or over a directory above it,
 *   replaces what the bind shows there: a mask hides it, and a later bind is
 *   checked as a bind of its own. Otherwise the home's mask is laid at that
 *   place, whatever the envelope, after every other mount.
 * - `separateIdentity`: the launch runs as the separate worker identity. A
 *   bind that keeps a directory that identity cannot search between its root
 *   and the home leaves the home behind it, as boot does for a home it left
 *   unmasked; a bind below that directory gets the mask.
 *
 * `roles` names a bind by the source the caller knows it as, for a refusal
 * no setting explains.
 */
export function privateHomeMasks(
  brain: string,
  mounts: readonly string[],
  options: { separateIdentity?: boolean; roles?: ReadonlyMap<string, string> } = {},
): string[] {
  const { homes, settings } = workerPrivateHomes(brain);
  if (!homes.length) return [];
  const planned = plannedMounts(mounts);
  const binds = planned.flatMap((mount) =>
    mount.source === undefined ? [] : [{ ...mount, sources: resolutions(mount.source) }],
  );
  for (const bind of binds)
    for (const home of homes) {
      if (!bind.sources.some((source) => isWithin(home.path, source))) continue;
      const setting = settingOf(bind.sources, settings);
      const role = bind.sources.map((source) => options.roles?.get(source)).find(Boolean);
      throw new WorkerPrivateHomeError(
        setting ?? role ?? WORKER_BIND_ROLES.bound,
        home.name,
        Boolean(setting),
      );
    }
  const masks = new Map<string, "directory" | "file">();
  const present = homes.flatMap((home) => {
    const node = homeNode(home.path);
    return node ? [{ path: home.path, node }] : [];
  });
  for (const bind of binds) {
    const holding = present.filter((home) =>
      bind.sources.some((source) => holdsStrictly(source, home.path)),
    );
    if (!holding.length) continue;
    const root = boundRoot(bind.source!);
    for (const home of holding)
      for (const source of bind.sources) {
        if (!holdsStrictly(source, home.path)) continue;
        const below = relative(source, home.path);
        // What the bind shows at the home's place is the home itself, not a link or another node.
        if (!sameNode(join(root, below), home.path)) continue;
        const place = join(bind.destination, below);
        if (masks.has(place)) continue;
        if (
          planned.some(
            (later) =>
              later.at > bind.at &&
              isWithin(later.destination, place, { trailingSeparator: "boundary" }),
          )
        )
          continue;
        if (options.separateIdentity && searchBarrier(root, below)) continue;
        masks.set(place, home.node);
      }
  }
  // Deeper places first, so no mask needs a mountpoint inside an empty read-only one.
  return [...masks]
    .sort(([a], [b]) => b.split("/").length - a.split("/").length)
    .flatMap(([place, node]) =>
      node === "directory"
        ? ["--tmpfs", place, "--remount-ro", place]
        : ["--ro-bind", "/dev/null", place],
    );
}
