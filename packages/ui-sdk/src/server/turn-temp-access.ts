/**
 * The turn-temp walker behind the `turn_temp` bridge tool (#1703), and the
 * descriptor-anchored path helpers it and the host's sandbox share. The
 * worker's `/tmp` is reached only through the descriptor the host holds
 * (`TurnTempAccess`); every component is opened from it without following a
 * link and without crossing into another mount. The host runtime's promotion,
 * pressure and limit rules live in `@schlessera/brain-host-runtime`
 * (`packages/host-runtime/src/server/worker-turn-temp.ts`).
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import { posix } from "node:path";
import { rewriteLinkDestinations } from "../markdown-links.js";

/** Directory entries are opened without following a final symlink, and only as directories. */
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** A path resolved through an open directory descriptor, so a rename or symlink swap of an ancestor cannot redirect it. */
export function at(fd: number, name: Buffer | string): Buffer {
  return Buffer.concat([
    Buffer.from(`/proc/self/fd/${fd}/`),
    typeof name === "string" ? Buffer.from(name) : name,
  ]);
}

/** Opens `path` (absolute, or anchored by `at`) as a directory; the caller closes it. */
export function openDirectory(path: string | Buffer): number {
  return openSync(path, DIRECTORY_FLAGS);
}

/** The worker's own path of its turn temp. */
export const TURN_TEMP_ROOT = "/tmp";
/** A link longer than this is not examined. */
export const LINK_MAX_CHARS = 2000;

/** Whether `path` is `dir` or lies below it. */
export const within = (dir: string, path: string) =>
  isWithin(dir, path, { trailingSeparator: "boundary" });

/**
 * A server-side path that opens the directory a held descriptor names.
 * `/proc/self/fd/N` itself is a link, which an `O_NOFOLLOW` open refuses;
 * its `.` is the directory.
 */
export const directoryPath = (root: string) => (root.endsWith("/.") ? root : `${root}/.`);

export const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/**
 * The worker path a link destination names, with any query or fragment kept
 * apart, or null when it is not an absolute local path. `$BRAIN_WORKER_SCRATCH`
 * is expanded to `scratch`.
 */
export function linkTarget(raw: string, scratch: string): { path: string; suffix: string } | null {
  let link = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  const cut = link.search(/[?#]/);
  const suffix = cut === -1 ? "" : link.slice(cut);
  if (cut !== -1) link = link.slice(0, cut);
  if (/^file:\/\//i.test(link)) link = link.slice("file://".length);
  try {
    link = decodeURIComponent(link);
  } catch {
    /* Not percent-encoded: keep it as written. */
  }
  link = link.replace(/^\$(?:\{BRAIN_WORKER_SCRATCH\}|BRAIN_WORKER_SCRATCH)(?=\/|$)/, scratch);
  if (!link.startsWith("/") || link.includes("\0")) return null;
  return { path: posix.normalize(link), suffix };
}

/** The turn-temp paths (worker paths below `/tmp`) that `text` links. */
export function linkedTurnTempPaths(text: string, scratch: string): Set<string> {
  const linked = new Set<string>();
  rewriteLinkDestinations(text, (destination) => {
    if (destination.length <= LINK_MAX_CHARS) {
      const target = linkTarget(destination, scratch);
      if (target && within(TURN_TEMP_ROOT, target.path) && target.path !== TURN_TEMP_ROOT)
        linked.add(target.path);
    }
    return destination;
  });
  return linked;
}

/** How many entries a usage or purge walk visits before it stops. */
export const TURN_TEMP_WALK_LIMIT = 100_000;
/** How many of the largest entries `usage` lists. */
const LARGEST = 10;

/** The live worker's turn temp, as the `turn_temp` tool reaches it (#1703). */
export interface TurnTempAccess {
  /** A server-side path to the worker's `/tmp` while one runs: the held descriptor's root. */
  root(): string | undefined;
  /** The allowance the worker's `/tmp` was mounted with. */
  allowanceBytes: number;
  /** The worker's `$BRAIN_WORKER_SCRATCH`. */
  scratch: string;
  /** Worker paths below `/tmp` that are not turn temp and are never purged (runtime state). */
  exclude: readonly string[];
  /** Worker directories below `/tmp` that a purge empties but keeps: `$BRAIN_WORKER_SCRATCH`, the XDG directories. */
  keep: readonly string[];
  /** This turn's answer text so far; the files it links are promoted at turn end. */
  linkedText(): string;
}

export interface TurnTempSpace {
  usedBytes: number;
  limitBytes: number;
  freeBytes: number;
}

/** Space in the worker's `/tmp`, read from its own filesystem. */
export function turnTempSpace(root: string, allowanceBytes: number): TurnTempSpace {
  const fs = statfsSync(directoryPath(root));
  return {
    usedBytes: Math.max(0, (fs.blocks - fs.bfree) * fs.bsize),
    limitBytes: allowanceBytes,
    freeBytes: fs.bavail * fs.bsize,
  };
}

export interface TurnTempEntry {
  path: string;
  bytes: number;
  type: "file" | "directory";
}

const NO_WORKER = "No worker is running for this turn, so it has no turn temp.";

/** The names in a held directory, or none when it cannot be read. */
function names(dir: number): string[] {
  try {
    return readdirSync(at(dir, ".")).map(String).sort();
  } catch {
    return [];
  }
}

/**
 * `usage`: bytes used, the limit, and the largest files and directories. The
 * walk opens every directory from its parent's descriptor without following a
 * link and stays on the turn-temp mount.
 */
export function turnTempUsage(
  access: TurnTempAccess,
): TurnTempSpace & { largest: TurnTempEntry[]; truncated: boolean } {
  const root = access.root();
  if (!root) throw new Error(NO_WORKER);
  const space = turnTempSpace(root, access.allowanceBytes);
  const entries: TurnTempEntry[] = [];
  let left = TURN_TEMP_WALK_LIMIT;
  const visit = (dir: number, device: number, path: string): number => {
    let total = 0;
    for (const name of names(dir)) {
      if (left-- <= 0) break;
      const child = `${path}/${name}`;
      if (access.exclude.some((excluded) => within(excluded, child))) continue;
      const info = lstatSync(at(dir, name), { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isDirectory()) {
        entries.push({ path: child, bytes: info.size, type: "file" });
        total += info.size;
        continue;
      }
      let sub: number;
      try {
        sub = openDirectory(at(dir, name));
      } catch {
        continue;
      }
      try {
        if (fstatSync(sub).dev !== device) continue;
        const bytes = visit(sub, device, child);
        entries.push({ path: child, bytes, type: "directory" });
        total += bytes;
      } finally {
        closeSync(sub);
      }
    }
    return total;
  };
  const dir = openDirectory(directoryPath(root));
  try {
    visit(dir, fstatSync(dir).dev, TURN_TEMP_ROOT);
  } finally {
    closeSync(dir);
  }
  const largest = entries
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
    .slice(0, LARGEST);
  return { ...space, largest, truncated: left <= 0 };
}

export type TurnTempPurgeSkip =
  | "linked"
  | "outside"
  | "not_turn_temp"
  | "missing"
  | "symlink_in_path"
  | "io_error";

export interface TurnTempPurgeResult {
  /** The entry walk reached its bound; another purge is needed for remaining paths. */
  truncated: boolean;
  /** What was removed, by worker path, with the bytes each held. */
  removed: TurnTempEntry[];
  /** What was not removed, and why. A linked file is promoted at turn end. */
  skipped: Array<{ path: string; reason: TurnTempPurgeSkip }>;
  freedBytes: number;
  space: TurnTempSpace;
}

/**
 * The worker path a `turn_temp` path names, relative to the turn-temp root,
 * or null when it names anything outside it or the root itself. `/tmp/…`
 * and `$BRAIN_WORKER_SCRATCH/…` are accepted as spellings of the same place.
 */
export function turnTempPath(requested: string, scratch: string): string | null {
  let path = requested.trim();
  if (!path || path.includes("\0")) return null;
  path = path.replace(/^\$(?:\{BRAIN_WORKER_SCRATCH\}|BRAIN_WORKER_SCRATCH)(?=\/|$)/, scratch);
  if (path.startsWith("/")) {
    if (!within(TURN_TEMP_ROOT, path)) return null;
    path = path.slice(TURN_TEMP_ROOT.length);
  }
  const segments = path.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || segments.includes("..")) return null;
  return `${TURN_TEMP_ROOT}/${segments.join("/")}`;
}

/**
 * `purge`: removes the named turn-temp paths, or everything in turn temp.
 * Every component is opened from the held root without following a link, no
 * directory on another mount is entered, and a removal unlinks the name
 * itself: a link is removed, never what it points at. A file this turn's
 * answer links is skipped and reported unless `force` names it (or a
 * directory holding it); `all` never forces. The directories bubblewrap made
 * for the worker (`keep`) are emptied, not removed.
 */
export function purgeTurnTemp(
  access: TurnTempAccess,
  request: { paths?: readonly string[]; all?: boolean; force?: boolean },
): TurnTempPurgeResult {
  const root = access.root();
  if (!root) throw new Error(NO_WORKER);
  const linked = linkedTurnTempPaths(access.linkedText(), access.scratch);
  const removed: TurnTempEntry[] = [];
  const skipped: TurnTempPurgeResult["skipped"] = [];
  const excluded = (path: string) => access.exclude.some((dir) => within(dir, path));
  /** A directory that is, or holds, one bubblewrap made for the worker. */
  const kept = (path: string) => access.keep.some((dir) => within(path, dir));
  let left = TURN_TEMP_WALK_LIMIT;
  let truncated = false;

  /** Removes `name` in `dir`, worker path `path`; whether it is gone. */
  const remove = (
    dir: number,
    device: number,
    name: string,
    path: string,
    force: boolean,
  ): boolean => {
    // Runtime state below /tmp is not turn temp; its ancestors stay too.
    if (left-- <= 0) {
      truncated = true;
      return false;
    }
    if (excluded(path)) return false;
    const info = lstatSync(at(dir, name), { throwIfNoEntry: false });
    if (!info) return true;
    if (!info.isDirectory()) {
      if (!force && linked.has(path)) {
        skipped.push({ path, reason: "linked" });
        return false;
      }
      try {
        unlinkSync(at(dir, name));
      } catch (error) {
        if (errno(error) === "ENOENT") return true;
        skipped.push({ path, reason: "io_error" });
        return false;
      }
      removed.push({ path, bytes: info.size, type: "file" });
      return true;
    }
    let sub: number;
    try {
      sub = openDirectory(at(dir, name));
    } catch {
      skipped.push({ path, reason: "io_error" });
      return false;
    }
    let empty = true;
    try {
      // A mount below turn temp (runtime state) is not turn temp.
      if (fstatSync(sub).dev !== device) {
        skipped.push({ path, reason: "not_turn_temp" });
        return false;
      }
      for (const child of names(sub))
        if (!remove(sub, device, child, `${path}/${child}`, force)) empty = false;
    } finally {
      closeSync(sub);
    }
    if (!empty || kept(path)) return false;
    try {
      rmdirSync(at(dir, name));
    } catch (error) {
      if (errno(error) === "ENOENT") return true;
      skipped.push({ path, reason: "io_error" });
      return false;
    }
    removed.push({ path, bytes: 0, type: "directory" });
    return true;
  };

  const before = turnTempSpace(root, access.allowanceBytes);
  const rootFd = openDirectory(directoryPath(root));
  try {
    const device = fstatSync(rootFd).dev;
    if (request.all) {
      for (const name of names(rootFd))
        remove(rootFd, device, name, `${TURN_TEMP_ROOT}/${name}`, false);
    } else {
      for (const requested of request.paths ?? []) {
        const path = turnTempPath(requested, access.scratch);
        if (!path) {
          skipped.push({ path: requested, reason: "outside" });
          continue;
        }
        if (excluded(path)) {
          skipped.push({ path, reason: "not_turn_temp" });
          continue;
        }
        const segments = path.slice(TURN_TEMP_ROOT.length + 1).split("/");
        let dir = rootFd,
          failed: TurnTempPurgeSkip | undefined;
        try {
          for (const segment of segments.slice(0, -1)) {
            let next: number;
            try {
              next = openDirectory(at(dir, segment));
            } catch (error) {
              const code = errno(error);
              failed =
                code === "ENOENT"
                  ? "missing"
                  : code === "ELOOP" || code === "ENOTDIR"
                    ? "symlink_in_path"
                    : "io_error";
              break;
            }
            if (dir !== rootFd) closeSync(dir);
            dir = next;
            if (fstatSync(dir).dev !== device) {
              failed = "not_turn_temp";
              break;
            }
          }
          const name = segments.at(-1)!;
          if (!failed && !lstatSync(at(dir, name), { throwIfNoEntry: false })) failed = "missing";
          if (failed) skipped.push({ path, reason: failed });
          else remove(dir, device, name, path, Boolean(request.force));
        } finally {
          if (dir !== rootFd) closeSync(dir);
        }
      }
    }
  } finally {
    closeSync(rootFd);
  }
  const space = turnTempSpace(root, access.allowanceBytes);
  return {
    removed,
    skipped,
    truncated,
    freedBytes: Math.max(0, before.usedBytes - space.usedBytes),
    space,
  };
}
