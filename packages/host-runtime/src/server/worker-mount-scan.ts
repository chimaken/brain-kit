/**
 * The read-only half of the worker sandbox's mount checks (#1626): whether
 * `<brain>/workspaces` may be bound, and the link walk behind it and behind
 * scratch. `resolveWorkspacesMount` runs in a fresh Bun process when a backend
 * asks for the historical workspace note (`prepareWorkerSandboxSteps`,
 * `packages/host-runtime/src/server/worker-launcher.ts`), so this module is
 * that process's whole load set (#5307): it imports no SDK barrel and nothing
 * that reaches the launcher. `worker-sandbox.ts` re-exports what it held here.
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  BRAIN_WORKSPACES_DIR,
  WORKSPACES_READ_ONLY_REASON,
} from "@schlessera/brain-common/internal/worker-areas";
import type { WorkerMount } from "@schlessera/brain-ui-sdk/internal";

/**
 * The SDK's descriptor-anchored helpers (`at`, `openDirectory`,
 * `packages/ui-sdk/src/server/turn-temp-access.ts`), repeated here because
 * the SDK offers them only through its whole `/internal` barrel (#5307).
 */
function at(fd: number, name: Buffer | string): Buffer {
  return Buffer.concat([
    Buffer.from(`/proc/self/fd/${fd}/`),
    typeof name === "string" ? Buffer.from(name) : name,
  ]);
}
function openDirectory(path: string | Buffer): number {
  return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

/** Directory entries one walk may visit before the mount counts as unverified. */
export const WORKER_MOUNT_SCAN_LIMIT = 200_000;

function decode(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)),
  );
}

/** Mount points at or below `dir`, from the server's own mount table. */
export function mountPointsUnder(dir: string): string[] {
  if (process.platform !== "linux") return [];
  return readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => line.split(" ")[4])
    .filter((mount): mount is string => Boolean(mount))
    .map(decode)
    .filter((mount) => isWithin(dir, mount));
}

/**
 * The real directory `<brain>/<rel>`, every segment checked with `lstat`.
 * `create` makes missing segments (never through a link); otherwise a missing
 * directory is `null`. A link or non-directory anywhere is a refusal string.
 */
export function realBrainDirectory(
  brain: string,
  rel: string,
  create: boolean,
): string | null | { refused: string } {
  let path = brain;
  for (const segment of rel.split("/")) {
    path = join(path, segment);
    let info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return null;
      try {
        mkdirSync(path, { mode: 0o755 });
      } catch (error) {
        return {
          refused: `${relative(brain, path)} could not be created (${(error as NodeJS.ErrnoException).code ?? error})`,
        };
      }
      info = lstatSync(path);
    }
    if (info.isSymbolicLink()) return { refused: `${relative(brain, path)} is a symlink` };
    if (!info.isDirectory()) return { refused: `${relative(brain, path)} is not a directory` };
  }
  if (realpathSync(path) !== path) return { refused: `${rel} does not resolve to itself` };
  return path;
}

/** One offending name, as raw bytes below the walked directory, with the inode the walk counted. */
export interface ScannedAlias {
  /** Repo-relative path for logs and the note (bytes that are not UTF-8 shown as U+FFFD). */
  readonly rel: string;
  /** The path's segments below the walked directory, exactly as the directory holds them. */
  readonly segments: readonly Buffer[];
  /** `dev:ino` of the file the walk counted. */
  readonly inode: string;
}

export interface AliasScan {
  /** Repo-relative paths of regular files whose inode also has a name outside the walked directory. */
  outside: string[];
  /** The same files, addressable for a removal. */
  aliases: ScannedAlias[];
  /** A directory inside is the brain root itself (a bind or loop the walk must not trust). */
  brainInside: boolean;
  /** The walk stopped at the entry limit. */
  overLimit: boolean;
  /** Why the walk could not see everything (an unreadable directory, a tree changing under it); the area is unverified. */
  unverified?: string;
}

/** Deeper nesting than this is not walked; the area counts as unverified. */
const SCAN_DEPTH_LIMIT = 256;
/** A walk that saw the tree change is repeated this many times before the area counts as unverified. */
const SCAN_ATTEMPTS = 3;

/** `dir` and raw name segments joined with `/`, without decoding the names. */
function bytePath(dir: string, segments: readonly Buffer[]): Buffer {
  return Buffer.concat([
    Buffer.from(dir),
    ...segments.flatMap((segment) => [Buffer.from("/"), segment]),
  ]);
}

function code(error: unknown): string {
  return String((error as NodeJS.ErrnoException).code ?? error);
}

class Unverified extends Error {
  constructor(
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
  }
}

type DirectoryStamp = {
  segments: Buffer[];
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

/**
 * Walks `dir` and counts the names each regular file's inode has inside it.
 * An inode with more links than names found here has a name elsewhere: links
 * wholly inside the mount (git's local clones, package stores) are harmless
 * and are not reported.
 *
 * A concurrent worker can write the area while the host walks it, so the
 * walk trusts nothing by name. Names are read as raw bytes. Each directory is
 * opened with `O_NOFOLLOW | O_DIRECTORY` through its parent's descriptor and
 * must be the inode `lstat` reported, so a symlink swapped in is never
 * followed. Every directory's change and modification times are taken before
 * it is listed and compared once the walk is done: a rename that moved a name
 * between directories (which could make one inode count twice, or not at
 * all) shows there, as does an entry that vanished. Such a walk is repeated,
 * and after three tries the result is `unverified`. A directory or
 * entry it cannot read (an execute-only directory hides its names, so a link
 * could sit behind it) is `unverified` at once.
 */
export function scanForOutsideLinks(
  brain: string,
  dir: string,
  limit = WORKER_MOUNT_SCAN_LIMIT,
): AliasScan {
  let result: AliasScan | undefined;
  for (let attempt = 1; attempt <= SCAN_ATTEMPTS; attempt++) {
    try {
      return scanOnce(brain, dir, limit);
    } catch (error) {
      if (!(error instanceof Unverified)) throw error;
      result = {
        outside: [],
        aliases: [],
        brainInside: false,
        overLimit: false,
        unverified: error.message,
      };
      if (!error.retry) break;
    }
  }
  return result!;
}

function scanOnce(brain: string, dir: string, limit: number): AliasScan {
  const result: AliasScan = { outside: [], aliases: [], brainInside: false, overLimit: false };
  if (process.platform !== "linux")
    throw new Unverified("the walk needs Linux's /proc/self/fd", false);
  const root = lstatSync(brain, { bigint: true });
  const base = relative(brain, dir);
  const shownPath = (segments: readonly Buffer[]) =>
    [base, ...segments.map((segment) => segment.toString())].join("/");
  const files = new Map<string, { nlink: bigint; paths: Buffer[][] }>();
  const stamps: DirectoryStamp[] = [];
  let seen = 0;
  const walk = (fd: number, segments: Buffer[]): void => {
    if (segments.length > SCAN_DEPTH_LIMIT)
      throw new Unverified(`${shownPath(segments)} is nested too deeply to verify`, false);
    const before = fstatSync(fd, { bigint: true });
    stamps.push({
      segments,
      dev: before.dev,
      ino: before.ino,
      mtimeNs: before.mtimeNs,
      ctimeNs: before.ctimeNs,
    });
    let names: Buffer[];
    try {
      names = readdirSync(at(fd, "."), { encoding: "buffer" });
    } catch (error) {
      throw new Unverified(`${shownPath(segments)} cannot be listed (${code(error)})`, false);
    }
    for (const name of names) {
      if (++seen > limit) {
        result.overLimit = true;
        return;
      }
      const child = [...segments, name];
      let info;
      try {
        info = lstatSync(at(fd, name), { bigint: true });
      } catch (error) {
        throw new Unverified(
          `${shownPath(child)} cannot be inspected (${code(error)})`,
          code(error) === "ENOENT",
        );
      }
      if (info.isDirectory()) {
        if (info.dev === root.dev && info.ino === root.ino) {
          result.brainInside = true;
          continue;
        }
        let childFd: number;
        try {
          childFd = openDirectory(at(fd, name));
        } catch (error) {
          const retry = ["ENOENT", "ELOOP", "ENOTDIR"].includes(code(error));
          throw new Unverified(`${shownPath(child)} cannot be opened (${code(error)})`, retry);
        }
        try {
          const opened = fstatSync(childFd, { bigint: true });
          if (opened.dev !== info.dev || opened.ino !== info.ino)
            throw new Unverified(`${shownPath(child)} changed while it was walked`, true);
          walk(childFd, child);
        } finally {
          closeSync(childFd);
        }
        if (result.overLimit) return;
      } else if (info.isFile() && info.nlink > 1n) {
        const key = `${info.dev}:${info.ino}`;
        const entry = files.get(key) ?? { nlink: info.nlink, paths: [] };
        entry.paths.push(child);
        files.set(key, entry);
      }
    }
  };
  let fd: number;
  try {
    fd = openDirectory(dir);
  } catch (error) {
    throw new Unverified(`${base} cannot be opened (${code(error)})`, false);
  }
  try {
    walk(fd, []);
  } finally {
    closeSync(fd);
  }
  // Every directory must be as it was when it was listed: same inode at the
  // same place, nothing added, removed or renamed in it since.
  for (const stamp of stamps) {
    let now;
    try {
      now = lstatSync(bytePath(dir, stamp.segments), { bigint: true });
    } catch {
      throw new Unverified(`${shownPath(stamp.segments)} changed while it was walked`, true);
    }
    if (
      now.dev !== stamp.dev ||
      now.ino !== stamp.ino ||
      now.mtimeNs !== stamp.mtimeNs ||
      now.ctimeNs !== stamp.ctimeNs
    ) {
      throw new Unverified(`${shownPath(stamp.segments)} changed while it was walked`, true);
    }
  }
  for (const [inode, entry] of files) {
    if (entry.nlink <= BigInt(entry.paths.length)) continue;
    for (const segments of entry.paths) {
      const rel = shownPath(segments);
      result.outside.push(rel);
      result.aliases.push({ rel, segments, inode });
    }
  }
  result.outside.sort();
  result.aliases.sort((a, b) => a.rel.localeCompare(b.rel));
  return result;
}

/** Repo-relative path for a server log line or the note; never an absolute host path. */
export function shown(paths: readonly string[]): string {
  return paths.slice(0, 3).join(", ") + (paths.length > 3 ? ` and ${paths.length - 3} more` : "");
}

/**
 * `<brain>/workspaces` is inspected read-only by default. The session must
 * opt in to code changes before the writable alias scan runs. A writable
 * mount also requires an existing real directory. Core
 * always excludes it from the index, so it holds no authoritative document.
 * Any file in it with a name outside it, a mount below it or a walk past the
 * limit leaves it read-only for the turn.
 */
export function resolveWorkspacesMount(
  brain: string,
  limit = WORKER_MOUNT_SCAN_LIMIT,
  codeChanges = false,
): WorkerMount {
  const dir = realBrainDirectory(brain, BRAIN_WORKSPACES_DIR, false);
  if (dir === null) return { writable: false, reason: "workspaces/ does not exist", missing: true };
  if (typeof dir === "object") return { writable: false, reason: dir.refused };
  if (mountPointsUnder(dir).length)
    return { writable: false, reason: "workspaces/ is or contains a mount point" };
  if (!codeChanges)
    return { writable: false, readOnlyPath: dir, reason: WORKSPACES_READ_ONLY_REASON };
  const scan = scanForOutsideLinks(brain, dir, limit);
  if (scan.overLimit)
    return {
      writable: false,
      readOnlyPath: dir,
      reason: `workspaces/ holds more than ${limit} entries, too many to verify`,
    };
  if (scan.unverified)
    return {
      writable: false,
      readOnlyPath: dir,
      reason: `workspaces/ could not be verified: ${scan.unverified}`,
    };
  if (scan.brainInside)
    return { writable: false, readOnlyPath: dir, reason: "workspaces/ contains the brain itself" };
  if (scan.outside.length)
    return {
      writable: false,
      readOnlyPath: dir,
      reason: `hard-linked to files outside workspaces/: ${shown(scan.outside)}`,
    };
  return { writable: true, path: dir };
}
