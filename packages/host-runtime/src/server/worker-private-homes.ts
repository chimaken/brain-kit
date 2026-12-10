/**
 * Named private homes no worker view may show (#5540): the directories a host
 * masks at boot because each holds a credential (the Google homes), named so
 * a refusal can say which one without its path. A host registers them per
 * brain, with the operator settings whose paths a worker may bind, and the
 * launcher checks every bind of every launch against the homes every brain in
 * the process registered (#5565; `workerCommand`, `worker-launcher.ts`): a
 * bind source that is a home, or lies inside one, refuses the launch, as does
 * a bind that reaches a home now behind a symbolic link, at its registered
 * place or wherever it now resolves (#5580), and a bind that holds a home
 * when the server cannot look at the bind's source or at the home, judged
 * where a link it passes leads as far as the server can follow it (#5589). In
 * an agent or maintenance view, a bind that holds a home gets the home's mask
 * laid inside it unless the finished mount table already hides the home
 * there; a Git transport's bind refuses instead, since a mask could change
 * what the transport does, and so does a separate-identity bind whose home
 * lies behind a directory that identity may not search on a filesystem the
 * server does not credit, where that identity could not lay the mask
 * (#5589). The check reads the finished mount plan, so it
 * covers whatever a backend, an injected backend registry or a later envelope
 * adds, and refuses only what a launch would actually bind.
 */
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statfsSync,
  statSync,
  type Stats,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, relative } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import { type MountRow, resolveMount } from "./namespace-qualification.js";
import { kernelRealpath } from "./worker-private-state.js";

/** A private home as the host masked it at boot, with the name a refusal gives it instead of its path. */
interface WorkerPrivateHome {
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
interface WorkerPrivateHomes {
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

/**
 * Why a bind refuses its launch: it is a home or lies inside one (`is`); it
 * holds one in a Git transport, where a mask would change what the transport
 * does (`holds`, #5565); it reaches a home that is now a symbolic link or
 * lies below one, whose confidentiality nothing establishes (`linked`, #5565,
 * #5580); or it holds one where the server could not look at the bind's
 * source or at the home, so nothing establishes what a worker would see
 * (`uncertain`, #5589); or, run as the separate worker identity, it holds one
 * behind a directory that identity may not search, on a filesystem the
 * server does not credit with enforcing that, so that identity may be unable
 * to lay the home's mask and nothing else establishes it is kept out
 * (`unverified_barrier`, #5589).
 */
type RefusalReason = "is" | "holds" | "linked" | "uncertain" | "unverified_barrier";
const REFUSAL_REASONS: readonly RefusalReason[] = [
  "is",
  "holds",
  "linked",
  "uncertain",
  "unverified_barrier",
];

/** The refusal's text: the setting or role and the home's name, never a path. */
function refusalMessage(
  subject: string,
  home: string,
  setting: boolean,
  reason: RefusalReason,
): string {
  const apart = setting
    ? `Point ${subject} at a path apart from it`
    : "Move that path apart from it";
  if (reason === "linked")
    return (
      `${subject} reaches ${home}, which is now a symbolic link or is reached through one: ` +
      "a worker could see whatever the link points to, so this launch did not start. " +
      "Put a directory back in place of the link; the next launch is checked again."
    );
  if (reason === "uncertain")
    return (
      `${subject} holds ${home}, and the server could not look at that path or at the home: ` +
      "a worker might see the home, so this launch did not start. " +
      `${apart}, or let the server look at both again; the next launch is checked again.`
    );
  if (reason === "unverified_barrier")
    return (
      `${subject} holds ${home}, behind a directory the worker identity may not search, on a filesystem the server cannot verify enforces that: ` +
      "the worker identity lays the home's mask and may not get past that directory to lay it, and without the mask a worker might see the home, so this launch did not start. " +
      `${apart}, or keep the home on a filesystem whose kernel enforces its permissions; the next launch is checked again.`
    );
  return reason === "holds"
    ? `${subject} holds ${home}: ` +
        "the Git transport would see that home, and masking it could change what the transport does, so this launch did not start. " +
        `${apart}; the next launch is checked again.`
    : `${subject} is ${home}, or a path inside it: ` +
        "a worker would see that home, so this launch did not start. " +
        `${apart}; the next launch is checked again.`;
}

/** A launch refused because it would bind a named private home (#5540). Never a `WorkerHostError`: the host is fine. */
export class WorkerPrivateHomeError extends BackendRequestError {
  constructor(
    /** The setting, or the bind's role when no setting names it. */
    readonly subject: string,
    /** The home's name. */
    readonly home: string,
    setting: boolean,
    /** Why the bind refuses: it is the home or lies inside it, unless it says otherwise (#5565). */
    readonly reason: RefusalReason = "is",
  ) {
    super(refusalMessage(subject, home, setting, reason));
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
      for (const reason of REFUSAL_REASONS)
        if (refusalMessage(subject, name, setting, reason) === message)
          return { subject, home: name };
  return undefined;
}

/**
 * A path as Bun and as the kernel resolve it, and as written: a bind lands on
 * one of them. One neither resolves all the way counts where it leads as far
 * as the server can follow it, too (`partialResolution`, #5589).
 */
function resolutions(path: string): string[] {
  const names = new Set([normalize(path)]);
  let resolved = false;
  try {
    names.add(realpathSync(path));
    resolved = true;
  } catch {
    /* Missing: bubblewrap fails on it; the written name still counts. */
  }
  try {
    names.add(kernelRealpath(path));
    resolved = true;
  } catch {
    /* As above. */
  }
  const partial = resolved ? undefined : partialResolution(path);
  if (partial) names.add(partial);
  return [...names];
}

/** The most symbolic links Linux follows resolving one path (`MAXSYMLINKS`). */
const MAX_LINKS = 40;

/**
 * Where `path` leads as far as the server can follow it (#5589 review F1):
 * each component looked at in turn, every symbolic link replaced by its
 * target, up to the first component the server cannot examine (`EACCES`,
 * too many links), then the rest as written. A link that leads through a
 * place the server may not search is judged where it leads, not only by its
 * own name: another identity may pass that place. Nothing when a component
 * is missing for everyone (`ENOENT`, `ENOTDIR`): bubblewrap skips or fails on
 * it.
 */
function partialResolution(path: string): string | undefined {
  const parts = (target: string) => target.split("/").filter((part) => part && part !== ".");
  const rest = parts(path);
  let resolved = "/",
    links = 0;
  while (rest.length) {
    const part = rest.shift()!;
    // `..` asks the kernel to search the directory it leaves.
    const probe = part === ".." ? `${resolved === "/" ? "" : resolved}/..` : join(resolved, part);
    let info: Stats;
    try {
      info = lstatSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? undefined : join(resolved, part, ...rest);
    }
    if (part === "..") {
      resolved = dirname(resolved);
      continue;
    }
    if (!info.isSymbolicLink()) {
      resolved = probe;
      continue;
    }
    let target: string;
    try {
      if (++links > MAX_LINKS) throw new Error("ELOOP");
      target = readlinkSync(probe);
    } catch {
      return join(resolved, part, ...rest);
    }
    if (target.startsWith("/")) resolved = "/";
    rest.unshift(...parts(target));
  }
  return resolved;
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

/**
 * One mount of a plan: its place in the argv, its host source when it binds
 * one, where it lands, and what is known of whether bubblewrap lays it and of
 * what it shows. `laid`: it lands, or the launch fails, so a later mount over
 * a place is known to replace what is there: a bind that is not optional, or
 * a `--*-try` bind whose source is there. `skipped`: a `--*-try` bind whose
 * source is missing, whoever looks, which bubblewrap skips (#5580).
 * `uncertain`: the server could not look at its source for another reason
 * (#5589), so what it shows is unknown; an optional one is neither laid nor
 * skipped.
 */
interface PlannedMount {
  at: number;
  source?: string;
  destination: string;
  laid: boolean;
  skipped: boolean;
  uncertain: boolean;
}

/**
 * Whether a bind source is there, followed as bubblewrap's stat follows it:
 * missing (`ENOENT`, `ENOTDIR`) for every identity alike, and unknown for any
 * other error, such as `EACCES` where this process may not look but another
 * identity might.
 */
function sourceFound(source: string): boolean | undefined {
  try {
    statSync(source);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
  }
}

/** Every mount of a bubblewrap mount section, in the order bubblewrap lays them. */
function plannedMounts(mounts: readonly string[]): PlannedMount[] {
  const planned: PlannedMount[] = [];
  for (let at = 0; at < mounts.length; at++) {
    const option = mounts[at]!;
    if (BIND_OPTIONS.has(option) && at + 2 < mounts.length) {
      const source = mounts[at + 1]!;
      // As bubblewrap decides at mount time, by the source it follows; the plan is read just before.
      const found = sourceFound(source),
        optional = option.endsWith("-try");
      planned.push({
        at,
        source,
        destination: normalize(mounts[at + 2]!),
        laid: !optional || found === true,
        skipped: optional && found === false,
        uncertain: found === undefined,
      });
      at += 2;
    } else if (FRESH_MOUNTS.has(option) && at + 1 < mounts.length) {
      planned.push({
        at,
        destination: normalize(mounts[at + 1]!),
        laid: true,
        skipped: false,
        uncertain: false,
      });
      at += 1;
    }
  }
  return planned;
}

/** `path` holds `inside` strictly; `/` holds every other absolute path. */
const holdsStrictly = (path: string, inside: string) =>
  path !== inside && isWithin(path, inside, { trailingSeparator: "boundary" });

/** `root` is `path` or holds it; `/` holds every absolute path. */
const overlaps = (root: string, path: string) =>
  isWithin(root, path, { trailingSeparator: "boundary" });

/**
 * What a home is now. `linked`: its path passes through a symbolic link, the
 * home itself or a directory above it replaced since boot (#5580), so what a
 * worker sees there is wherever the link points: `resolved` holds the
 * registered path and every name it now resolves to, and no mask at either
 * establishes anything. `uncertain`: the server can no longer look along its
 * path (`EACCES`, or any error but a missing component), so whether it is
 * there, or now passes through a link, is unknown (#5589). Otherwise the node
 * a mask can cover there, or nothing at all (missing, for every identity).
 */
type HomeState =
  | { linked: true; resolved: string[] }
  | { linked: false; uncertain: true; node?: undefined }
  | { linked: false; uncertain?: false; node?: "directory" | "file" };
function homeState(path: string): HomeState {
  let at = "/",
    info: Stats | undefined;
  for (const part of path.split("/").filter(Boolean)) {
    at = join(at, part);
    try {
      info = lstatSync(at);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR"
        ? { linked: false }
        : { linked: false, uncertain: true };
    }
    if (info.isSymbolicLink()) return { linked: true, resolved: resolutions(path) };
  }
  if (!info) return { linked: false };
  return { linked: false, node: info.isDirectory() ? "directory" : "file" };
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
 * What keeps the separate worker identity from a home, on the path from a
 * bind's root down to it (`below` the root), the root included. Inside the
 * bind each directory keeps its owner and mode, so one that identity cannot
 * search keeps the home out of its reach. A directory above the bind's root
 * does not count: the bind restores the path below it without it.
 *
 * - A server-owned directory denies it search with no search bit for the
 *   server's shared group or for others, as `workerMaskCover`
 *   (`worker-launcher.ts`) judges an ancestor.
 * - Another user's directory denies it only against the verified worker uid
 *   (`workerUid`, from `verifiedWorkerIdentity`): that uid is not its owner,
 *   its group is not the shared group (the only one the identity keeps) with
 *   a search bit, and others have no search bit. Without a verified uid,
 *   nothing proves who could pass it.
 *
 * Either way the mode bits must tell the whole story: where an access ACL
 * could grant the identity search, that ACL decides (`aclDenies`, #5580).
 * Such a directory is a `barrier` only on a filesystem whose kernel enforces
 * both (`kernelEnforcesPermissions`, #5589); on any other it is `unverified`:
 * the identity may or may not pass it. Nothing (`undefined`) when no
 * directory denies it.
 */
function searchBarrier(
  root: string,
  below: string,
  workerUid: number | undefined,
  reads: WorkerFilesystemReads,
): "barrier" | "unverified" | undefined {
  const serverUid = process.getuid?.(),
    sharedGid = process.getgid?.();
  const parts = below.split("/").filter(Boolean);
  let unverified = false;
  for (let depth = 0; depth < parts.length; depth++) {
    try {
      const path = join(root, ...parts.slice(0, depth)),
        info = lstatSync(path);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      let denies: boolean;
      if (info.uid === serverUid) {
        const searchable = info.gid === sharedGid ? info.mode & 0o010 : info.mode & 0o001;
        denies = !searchable && aclDenies(path, info, sharedGid, workerUid);
      } else {
        if (workerUid === undefined || info.uid === workerUid) continue;
        const groupSearches = info.gid === sharedGid && info.mode & 0o010;
        denies =
          !groupSearches && !(info.mode & 0o001) && aclDenies(path, info, sharedGid, workerUid);
      }
      if (!denies) continue;
      if (kernelEnforcesPermissions(path, reads)) return "barrier";
      unverified = true;
    } catch {
      /* Unknown: proves no barrier. */
    }
  }
  return unverified ? "unverified" : undefined;
}

/**
 * How the filesystem a directory lies on is read (#5589): `statfs`, as
 * `statfs(2)`, whose `type` is its `f_type`; `stat`, as `stat(2)`, whose
 * `dev` is the device of the directory's own filesystem; `mountinfo`, the
 * process's mount table as `/proc/self/mountinfo` gives it, for the super
 * options of the FUSE mount or ZFS dataset that holds the directory (#5612).
 * Each is the host's own unless a test declares another.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export interface WorkerFilesystemReads {
  readonly statfs?: (path: string) => { readonly type: number | bigint };
  readonly stat?: (path: string) => { readonly dev: number | bigint };
  readonly mountinfo?: () => string;
}

/**
 * The filesystems whose kernel driver enforces POSIX mode bits and access
 * ACLs itself (#5589), by the magic number `statfs(2)` reports in `f_type`:
 * those the `statfs(2)` man page lists, from the kernel's
 * `include/uapi/linux/magic.h`.
 */
const POSIX_PERMISSION_FILESYSTEMS = new Set([
  0xef53, // EXT2_SUPER_MAGIC, EXT3_SUPER_MAGIC, EXT4_SUPER_MAGIC
  0x58465342, // XFS_SUPER_MAGIC
  0x9123683e, // BTRFS_SUPER_MAGIC
  0x01021994, // TMPFS_MAGIC
  0xf2f52010, // F2FS_SUPER_MAGIC
  0x794c7630, // OVERLAYFS_SUPER_MAGIC
]);
/** `FUSE_SUPER_MAGIC`, for every FUSE mount: credited only with `default_permissions`. */
const FUSE_SUPER_MAGIC = 0x65735546;
/**
 * OpenZFS's own `ZFS_SUPER_MAGIC`: ZFS is out of tree, so neither the man page
 * nor the kernel lists it. Credited only where its dataset's ACL type is known
 * to be POSIX or none ({@link zfsAclTypeCredited}, #5612).
 */
const ZFS_SUPER_MAGIC = 0x2fc12fc1;

/**
 * Whether the kernel itself decides who may search `path` from its mode bits
 * and access ACL (#5589): only then do they say what the worker identity can
 * do. Elsewhere something else may decide (a FUSE daemon without
 * `default_permissions`, an NFS or CIFS server, a 9p host, a ZFS dataset's
 * NFSv4 ACL that the POSIX ACL read cannot see), and a filesystem whose type
 * cannot be read proves nothing. The launcher credits a barrier
 * (`privateHomeMasks`) and boot leaves a Google home unmasked behind one
 * (`googleHomeMask`, `packages/ui-server/src/google/home.ts`) by this one
 * rule.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export function kernelEnforcesPermissions(
  path: string,
  reads: WorkerFilesystemReads = {},
): boolean {
  let type: number;
  try {
    type = Number((reads.statfs ?? statfsSync)(path).type);
  } catch {
    return false;
  }
  if (POSIX_PERMISSION_FILESYSTEMS.has(type)) return true;
  if (type !== FUSE_SUPER_MAGIC && type !== ZFS_SUPER_MAGIC) return false;
  const credits = (mount: MountRow) => {
    const options = mount.superOptions.split(",");
    // Only with `default_permissions` does the kernel check a FUSE mount's mode bits itself; without it the daemon decides.
    return type === FUSE_SUPER_MAGIC
      ? /^fuse(?:blk)?(?:\.|$)/.test(mount.fstype) && options.includes("default_permissions")
      : mount.fstype === "zfs" && zfsAclTypeCredited(options);
  };
  const held = directoryMount(path, reads);
  // A filesystem's super options are its own, the same on every mount of it: rows of its device that disagree are not what the kernel says.
  return held !== null && credits(held.mount) && held.sameDevice.every(credits);
}

const mountTable = () => readFileSync("/proc/self/mountinfo", "utf8");

/** A field as the mount table writes it: a space, tab, newline or backslash as a backslash and three octal digits. */
const mountPoint = (written: string) =>
  written.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** `st_dev` as the mount table writes a device, `major:minor`, decoded as glibc's `major(3)` and `minor(3)` decode it. */
function deviceNumbers(dev: number | bigint): string {
  const value = BigInt(dev);
  const major = ((value >> 8n) & 0xfffn) | ((value >> 32n) & 0xfffff000n),
    minor = (value & 0xffn) | ((value >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

/**
 * The host's mount table as rows (#5612 review F1), for the kernel's walk
 * through it (`resolveMount`, `namespace-qualification.ts`). Lenient where
 * a worker's table is judged strictly (`parseMountinfo`): a host lists rows
 * such as a namespace file's (`nsfs`), whose root is no path. Null when a
 * row's ids, device, mount point or type cannot be read: a table read in
 * part does not say which mount holds a directory.
 */
function hostMountRows(table: string): MountRow[] | null {
  const rows: MountRow[] = [];
  for (const line of table.split("\n")) {
    if (!line) continue;
    // ID, parent, device, root, mount point, mount options, optional fields, `-`, type, source, super options.
    const fields = line.split(" "),
      separator = fields.indexOf("-", 6);
    const [id = "", parent = "", sb = "", root = "", point = "", options = ""] = fields;
    if (
      separator < 0 ||
      separator + 3 >= fields.length ||
      !/^\d+$/.test(id) ||
      !/^\d+$/.test(parent) ||
      !/^\d+:\d+$/.test(sb) ||
      !point.startsWith("/")
    )
      return null;
    rows.push({
      id: Number(id),
      parent: Number(parent),
      sb,
      root: mountPoint(root),
      point: mountPoint(point),
      options: options.split(","),
      fstype: fields[separator + 1]!,
      source: mountPoint(fields[separator + 2]!),
      superOptions: fields.slice(separator + 3).join(" "),
    });
  }
  return rows;
}

/**
 * The mount that holds `path` (#5612 review F1), as the kernel's walk
 * through the mount table reaches it by mount and parent ids
 * (`resolveMount`): a mount stacked on another at one place sits on it, and a
 * mount over a directory above an earlier one hides that one, though both
 * stay listed. It must be a mount of the directory's own filesystem, the
 * device `stat(2)` reports for it, which the table writes as `major:minor`;
 * `sameDevice` holds every row of that device at or above the directory. Null
 * when the path, its device or the table cannot be read, when the rows do not
 * determine one mount (two mounts on one parent at one place, a deleted mount
 * point, a parent cycle, no single root), or when the mount the walk reaches
 * is not of the directory's device: the table and the kernel disagree. Null
 * proves nothing.
 */
function directoryMount(
  path: string,
  reads: WorkerFilesystemReads,
): { mount: MountRow; sameDevice: MountRow[] } | null {
  let real: string, device: string, rows: MountRow[] | null;
  try {
    real = kernelRealpath(path);
    device = deviceNumbers((reads.stat ?? ((at) => statSync(at, { bigint: true })))(path).dev);
    rows = hostMountRows((reads.mountinfo ?? mountTable)());
  } catch {
    return null;
  }
  if (!rows) return null;
  const walk = resolveMount(rows, real);
  if ("ambiguous" in walk) return null;
  if (walk.row.sb !== device) return null;
  return {
    mount: walk.row,
    sameDevice: rows.filter((row) => row.sb === device && overlaps(row.point, real)),
  };
}

/**
 * The ACL types a ZFS dataset's super options may name that leave the kernel
 * deciding from mode bits and a POSIX ACL the launcher can read (#5612):
 * OpenZFS on Linux writes `posixacl` for `acltype=posix` and `noacl` for none.
 * The `acltype=` spellings name the same two types.
 */
const ZFS_ACL_TYPES = new Map<string, "posix" | "off">([
  ["posixacl", "posix"],
  ["acltype=posix", "posix"],
  ["acltype=posixacl", "posix"],
  ["noacl", "off"],
  ["acltype=off", "off"],
  ["acltype=noacl", "off"],
]);

/** The ACL type a ZFS super option names, if it names one: POSIX, none (`off`), NFSv4, or a type the launcher does not know. */
const zfsAclType = (option: string) =>
  ZFS_ACL_TYPES.get(option) ??
  (/nfsv?4/.test(option) ? "nfsv4" : option.startsWith("acltype=") ? "unknown" : undefined);

/**
 * Whether a ZFS dataset's super options show its ACL type to be POSIX or
 * none (#5612): exactly one type, named once or in several spellings. An
 * NFSv4 type (`nfs4acl`, `acltype=nfsv4`) keeps ACL entries the POSIX ACL
 * read sees as no ACL at all, so an entry granting the worker identity
 * search would be missed; any other `acltype=` value leaves the type
 * unknown; and two types, even POSIX and none (`posixacl,noacl`), leave
 * unknown which one the dataset keeps (review F2). None named proves
 * nothing either. None of these is credited.
 */
function zfsAclTypeCredited(options: readonly string[]): boolean {
  const types = new Set(options.map(zfsAclType).filter((type) => type !== undefined));
  return types.size === 1 && (types.has("posix") || types.has("off"));
}

/**
 * Whether a directory whose mode bits deny the worker identity search denies
 * it under its access ACL too (#5580). With no group-class search bit, no ACL
 * entry grants search: that bit is the ACL's mask. With it, the bit may be a
 * mask standing for a named user's or group's grant, so the ACL itself
 * decides; a directory without one keeps its mode bits' answer, and one
 * whose ACL cannot be read proves nothing.
 */
function aclDenies(
  path: string,
  info: Stats,
  sharedGid: number | undefined,
  workerUid: number | undefined,
): boolean {
  if (!(info.mode & 0o010)) return true;
  const acl = accessAcl(path);
  return (
    acl === null || (acl !== undefined && aclDeniesSearch(acl, info.gid, sharedGid, workerUid))
  );
}

/** An access ACL's entry as the kernel stores it (`system.posix_acl_access`). */
interface AclEntry {
  tag: number;
  perm: number;
  id: number;
}
const ACL_USER_OBJ = 0x01,
  ACL_USER = 0x02,
  ACL_GROUP_OBJ = 0x04,
  ACL_GROUP = 0x08,
  ACL_MASK = 0x10,
  ACL_OTHER = 0x20;

/**
 * Whether an access ACL denies the worker identity search, as the kernel
 * judges it for a process that does not own the directory: its own named
 * entry, when a probe verified its uid (with none verified, any named user's
 * grant may be its own); else the group class, where the owning group counts
 * when it is the shared group and a named group's grant counts whichever
 * group it names, since no probe verified the identity's groups; else others.
 * An entry of a kind the kernel does not define proves nothing.
 */
function aclDeniesSearch(
  acl: readonly AclEntry[],
  gid: number,
  sharedGid: number | undefined,
  workerUid: number | undefined,
): boolean {
  const known = [ACL_USER_OBJ, ACL_USER, ACL_GROUP_OBJ, ACL_GROUP, ACL_MASK, ACL_OTHER];
  if (acl.some((entry) => !known.includes(entry.tag))) return false;
  const mask = acl.find((entry) => entry.tag === ACL_MASK)?.perm ?? 0o7;
  const grants = (entry: AclEntry) => Boolean(entry.perm & mask & 0o1);
  const users = acl.filter((entry) => entry.tag === ACL_USER);
  const own = users.find((entry) => entry.id === workerUid);
  if (own) return !grants(own);
  if (workerUid === undefined && users.some(grants)) return false;
  const named = acl.filter((entry) => entry.tag === ACL_GROUP);
  if (named.some(grants)) return false;
  const groups = [
    ...named.filter((entry) => entry.id === sharedGid),
    ...acl.filter((entry) => entry.tag === ACL_GROUP_OBJ && gid === sharedGid),
  ];
  if (groups.length) return !groups.some(grants);
  const other = acl.find((entry) => entry.tag === ACL_OTHER);
  return other !== undefined && !(other.perm & 0o1);
}

/** The errors that mean a node keeps no access ACL beyond its mode bits: `ENODATA`, and `EOPNOTSUPP` for a filesystem that keeps none. */
const NO_ACL = new Set([61, 95]);
/** Room for every entry a filesystem keeps in one attribute block. */
const ACL_BYTES = 4096;
let readAcl: ((path: string) => AclEntry[] | null | undefined) | undefined;

/**
 * The access ACL `path` itself carries (a link is not followed), entry by
 * entry: `null` when it carries none beyond its mode bits, `undefined` when
 * it cannot be read, so nothing is known. Node consumers import the package
 * without evaluating `bun:ffi`; there nothing is known of any ACL.
 */
function accessAcl(path: string): AclEntry[] | null | undefined {
  if (!readAcl) {
    readAcl = () => undefined;
    if (process.platform === "linux" && process.versions.bun) {
      try {
        const { dlopen, ptr, read } = createRequire(import.meta.url)(
          "bun:ffi",
        ) as typeof import("bun:ffi");
        const api = dlopen("libc.so.6", {
          lgetxattr: { args: ["ptr", "ptr", "ptr", "u64"], returns: "i64" },
          __errno_location: { args: [], returns: "ptr" },
        });
        const name = Buffer.from("system.posix_acl_access\0");
        readAcl = (file) => {
          const value = Buffer.alloc(ACL_BYTES);
          const size = Number(
            api.symbols.lgetxattr(ptr(Buffer.from(`${file}\0`)), ptr(name), ptr(value), ACL_BYTES),
          );
          if (size < 0)
            return NO_ACL.has(read.i32(api.symbols.__errno_location()!, 0)) ? null : undefined;
          // The kernel's layout: a version 2 header, then 8-byte entries.
          if (size < 4 || (size - 4) % 8 || value.readUInt32LE(0) !== 2) return undefined;
          return Array.from({ length: (size - 4) / 8 }, (_, at) => ({
            tag: value.readUInt16LE(4 + 8 * at),
            perm: value.readUInt16LE(6 + 8 * at),
            id: value.readUInt32LE(8 + 8 * at),
          }));
        };
      } catch {
        /* No libc or FFI: nothing is known of any ACL. */
      }
    }
  }
  return readAcl(path);
}

/**
 * The private homes in a launch's finished mount plan (#5540, #5565), as the
 * masks it still needs. `mounts` is the bubblewrap mount section, before any
 * variable or the command; the masks this returns go after it, before the
 * namespace seal.
 *
 * - A `--*-try` bind whose source is missing is never laid: it refuses
 *   nothing, holds nothing and replaces nothing (#5580).
 * - A bind whose source the server could not look at, for any reason but a
 *   missing source, is uncertain: what it shows is unknown, so one whose path,
 *   as written or as far as it resolves, holds a home's place or where that
 *   home now resolves refuses the launch, whatever mounts follow, and an
 *   optional one replaces nothing (#5589). As far as it resolves includes a
 *   link it passes that the server cannot follow all the way: it is judged
 *   where the link leads up to the first component the server cannot
 *   examine, the rest as written (`partialResolution`), like any other name
 *   it resolves to. A home the server can no longer look at is uncertain too:
 *   every bind that holds its place refuses, as no mask there establishes
 *   what is behind it.
 * - A bind source that is a registered home, or lies inside one, refuses the
 *   launch: laying the home's mask again over it would leave the bound path
 *   empty.
 * - A home whose path now passes through a symbolic link (the home itself, or
 *   a directory above it) refuses every launch with a bind that is, lies
 *   inside or holds its registered place or any name it now resolves to,
 *   whatever mounts follow: the link shows what it points to, and masking
 *   that target could hide anything (#5565, #5580). Every bind is judged by
 *   what it resolves to, so a path a caller canonicalized before planning is
 *   judged as well.
 * - A bind source that holds a home puts the home at a place inside the
 *   worker. A later mount over that place, or over a directory above it,
 *   replaces what the bind shows there: a mask hides it, and a later bind is
 *   checked as a bind of its own. Otherwise the home's mask is laid at that
 *   place after every other mount, in an agent or maintenance view.
 * - `transport`: a Git transport's view gets no mask from this check. A mask
 *   inside a local remote or the mirror could hide its hooks or storage and
 *   change what the push does, so a bind there that holds a home the plan
 *   leaves in view refuses the launch, as #5540 did.
 * - `separateIdentity`: the launch runs as the separate worker identity. A
 *   bind that keeps a directory that identity cannot search between its root
 *   and the home leaves the home behind it, as boot does for a home it left
 *   unmasked; a bind below that directory gets the mask. `workerUid` is that
 *   identity's verified uid, when a probe established it: only against it
 *   does another user's directory count, and an access ACL that could grant
 *   it search decides for any directory (`searchBarrier`). Such a directory
 *   counts only on a filesystem whose kernel enforces its mode bits and ACL
 *   itself (`kernelEnforcesPermissions`; `statfs` and `mountinfo` read a
 *   directory's filesystem, the host's own unless a test declares another).
 *   On any other the launch refuses (`unverified_barrier`): bubblewrap runs
 *   as that identity (the identity helper drops to it before it starts
 *   bubblewrap), and lays the mask through that directory, which stands on
 *   the mask's path inside the bind, so where the kernel does enforce it the
 *   mask cannot be laid, and where it does not the home needs it.
 *
 * `roles` names a bind by the source the caller knows it as, for a refusal
 * no setting explains.
 */
export function privateHomeMasks(
  brain: string,
  mounts: readonly string[],
  options: {
    separateIdentity?: boolean;
    workerUid?: number;
    transport?: boolean;
    roles?: ReadonlyMap<string, string>;
  } & WorkerFilesystemReads = {},
): string[] {
  const { homes, settings } = workerPrivateHomes(brain);
  if (!homes.length) return [];
  const planned = plannedMounts(mounts);
  // Every bind bubblewrap may lay: one it skips shows nothing, so it refuses nothing (#5580).
  const binds = planned.flatMap((mount) =>
    mount.source === undefined || mount.skipped
      ? []
      : [{ ...mount, sources: resolutions(mount.source) }],
  );
  function refuse(bind: (typeof binds)[number], home: string, reason: RefusalReason): never {
    const setting = settingOf(bind.sources, settings);
    const role = bind.sources.map((source) => options.roles?.get(source)).find(Boolean);
    throw new WorkerPrivateHomeError(
      setting ?? role ?? WORKER_BIND_ROLES.bound,
      home,
      Boolean(setting),
      reason,
    );
  }
  const states = homes.map((home) => ({ ...home, state: homeState(home.path) }));
  for (const bind of binds)
    for (const { path, name, state } of states) {
      if (!state.linked) {
        if (bind.sources.some((source) => isWithin(path, source))) refuse(bind, name, "is");
        // Whatever mounts follow: what the bind shows, or what is at the home's place, is unknown (#5589).
        if (
          (bind.uncertain || state.uncertain) &&
          bind.sources.some((source) => holdsStrictly(source, path))
        )
          refuse(bind, name, "uncertain");
        continue;
      }
      // Whatever mounts follow: a mask at the link's place lands on its target, and one at the target hides whatever the link points to.
      if (
        state.resolved.some((place) =>
          bind.sources.some((source) => overlaps(place, source) || overlaps(source, place)),
        )
      )
        refuse(bind, name, "linked");
    }
  const present = states.flatMap(({ state, ...home }) =>
    !state.linked && state.node ? [{ ...home, node: state.node }] : [],
  );
  const masks = new Map<string, "directory" | "file">();
  for (const bind of binds) {
    if (!bind.laid) continue;
    const holding = present.filter((home) =>
      bind.sources.some((source) => holdsStrictly(source, home.path)),
    );
    if (!holding.length) continue;
    const root = boundRoot(bind.source!);
    for (const home of holding) {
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
              later.laid &&
              isWithin(later.destination, place, { trailingSeparator: "boundary" }),
          )
        )
          continue;
        if (options.separateIdentity) {
          const behind = searchBarrier(root, below, options.workerUid, options);
          if (behind === "barrier") continue;
          // Neither the mask nor its absence is known to keep that identity out (#5589 review F2).
          if (behind === "unverified") refuse(bind, home.name, "unverified_barrier");
        }
        if (options.transport) refuse(bind, home.name, "holds");
        masks.set(place, home.node);
      }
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
