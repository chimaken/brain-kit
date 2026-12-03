/**
 * Turn temp, the promotion of linked turn-temp files (#1655) and the
 * `turn_temp` tool's usage and purge (#1703).
 *
 * Turn temp is everything a worker may write that dies with the turn: `/tmp`,
 * with `$BRAIN_WORKER_SCRATCH` and the per-turn XDG directories below it. Each
 * worker's `/tmp` is a private tmpfs of exactly its turn-temp allowance,
 * mounted by bubblewrap (`--size`), so one worker filling it touches no other
 * worker and nothing of the host. Only that worker's mount namespace holds the
 * mount; the server keeps a directory descriptor to it from launch
 * (`launchAgentWorker`, `packages/host-runtime/src/server/worker-launcher.ts`), and
 * reads it through that descriptor while the worker runs and after its
 * namespace is gone, until the descriptor is closed
 * (docs/decisions/governed-writable-workers.md, "The three write areas").
 *
 * Everything below the root was written by the worker. Nothing here trusts a
 * name in it: every component is opened from a descriptor the server holds,
 * without following a symlink and without crossing into another mount, and
 * only a regular file with one link is read, with its byte bounds counted
 * while it is copied. The destination is opened the same way below
 * `.brain/scratch/turns/<turnId>/`.
 */
import {
  hasIdentityReadRoot,
  prepareRecoveredWorkerFile,
  recoveredWorkerFile,
} from "./worker-identity-reader.js";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, posix } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  BackendActivityEvent,
  TurnTempPromotionRefusal,
} from "@schlessera/brain-ui-sdk/server";
import { BRAIN_SCRATCH_DIR, type WorkerNoteLimit } from "./worker-sandbox.js";
import { mib } from "./worker-state-limits.js";
import {
  at,
  directoryPath,
  errno,
  LINK_MAX_CHARS,
  linkTarget,
  openDirectory,
  rewriteLinkDestinations,
  TURN_TEMP_ROOT,
  within,
  type TurnTempSpace,
} from "@schlessera/brain-ui-sdk/internal";
// The walker the `turn_temp` bridge tool uses lives in the SDK with that tool
// (#5256); these names keep their home here for the host's own callers.
export {
  linkedTurnTempPaths,
  linkTarget,
  purgeTurnTemp,
  TURN_TEMP_ROOT,
  TURN_TEMP_WALK_LIMIT,
  turnTempPath,
  turnTempSpace,
  turnTempUsage,
  within,
  type TurnTempEntry,
  type TurnTempPurgeResult,
  type TurnTempPurgeSkip,
  type TurnTempSpace,
} from "@schlessera/brain-ui-sdk/internal";
export { type TurnTempAccess } from "@schlessera/brain-ui-sdk/server";

/** Where promoted files go, brain-relative; each turn gets its own directory below it. */
export const PROMOTED_SCRATCH_DIR = `${BRAIN_SCRATCH_DIR}/turns`;
/** A single linked file larger than this stays in turn temp, and its link is left as written. */
export const PROMOTION_FILE_MAX_BYTES = 128 * 1024 * 1024;
/** What one turn may promote in total. */
export const PROMOTION_TURN_MAX_BYTES = 256 * 1024 * 1024;
/** How many files one turn may promote. */
export const PROMOTION_TURN_MAX_FILES = 64;
const COPY_CHUNK = 1024 * 1024;

export type TurnTempPromotionRecord = Extract<
  BackendActivityEvent,
  { kind: "promotion" | "promotion_refused" }
>;

export interface TurnTempPromoterOptions {
  /** The brain the worker ran in. */
  brain: string;
  /**
   * A server-side path to the worker's `/tmp`: the root of the held
   * descriptor (`LaunchedWorker.turnTemp.root`).
   */
  tmp: string;
  /** The host's turn id; names the destination directory. Absent or not a plain id: a fresh one. */
  turnId: string | undefined;
  /** The worker's `$BRAIN_WORKER_SCRATCH`. */
  scratch: string;
  /** Worker paths below `/tmp` that are never turn temp (runtime state). */
  exclude?: readonly string[];
  /** Whether `.brain/scratch/` was usable for this turn; when it was not, nothing is promoted. */
  scratchWritable: boolean;
  limits?: { fileBytes?: number; turnBytes?: number; files?: number };
  /** Test seam: runs once a source's size has been checked, before it is copied. */
  beforeCopy?: (source: string) => void;
}

class Refused extends Error {
  constructor(
    readonly reason: TurnTempPromotionRefusal,
    readonly bytes: number | null = null,
    readonly limitBytes: number | null = null,
  ) {
    super(reason);
  }
}

/**
 * Promotes the files an answer links in turn temp. `rewrite` copies each
 * linked file once, whatever the number of links to it, and returns the text
 * with those links pointing at the copies; `records` is what happened to each
 * linked file, in order.
 */
export function createTurnTempPromoter(options: TurnTempPromoterOptions) {
  const brain = realpathSync(options.brain);
  // The id names a directory: anything but a plain id (or none, from an older
  // host) gets a fresh one, so the copies still have a directory of their own.
  const turnId =
    options.turnId && /^[A-Za-z0-9_-]{1,128}$/.test(options.turnId) ? options.turnId : randomUUID();
  const fileMax = options.limits?.fileBytes ?? PROMOTION_FILE_MAX_BYTES;
  const turnMax = options.limits?.turnBytes ?? PROMOTION_TURN_MAX_BYTES;
  const filesMax = options.limits?.files ?? PROMOTION_TURN_MAX_FILES;
  const records: TurnTempPromotionRecord[] = [];
  /** Worker path to its promotion record, or null once refused. */
  const done = new Map<string, Extract<TurnTempPromotionRecord, { kind: "promotion" }> | null>();
  const used = new Set<string>();
  let total = 0,
    promoted = 0;
  const recoveryRefusals = new Map<string, Refused>();

  /** The host directory and segments a worker path is stored under, or null when it is not turn temp. */
  function locate(path: string): { base: string; segments: string[] } | null {
    if (
      within(brain, path) ||
      options.exclude?.some((dir) => within(dir, path)) ||
      !within(TURN_TEMP_ROOT, path)
    )
      return null;
    return {
      base: directoryPath(options.tmp),
      segments: path.slice(TURN_TEMP_ROOT.length).split("/").filter(Boolean),
    };
  }

  /**
   * Opens the source read-only through descriptors anchored at `base`. The
   * opens decide: a symlink anywhere fails them (`O_NOFOLLOW`), a directory
   * on another mount (runtime state below `/tmp`) is not turn temp, and only
   * a regular file with one link is returned. `lstat` only names a refusal.
   */
  function openSource(base: string, segments: string[]): number {
    if (!segments.length) throw new Refused("not_regular_file");
    const why = (dir: number, name: string, error: unknown): Refused => {
      const code = errno(error);
      if (code === "ELOOP") return new Refused("symlink");
      if (code === "ENOENT") return new Refused("missing");
      if (code === "ENOTDIR")
        return new Refused(
          lstatSync(at(dir, name), { throwIfNoEntry: false })?.isSymbolicLink()
            ? "symlink"
            : "missing",
        );
      if (code === "ENXIO" || code === "EISDIR") return new Refused("not_regular_file");
      return new Refused("io_error");
    };
    let dir = openDirectory(base);
    const device = fstatSync(dir).dev;
    try {
      for (const segment of segments.slice(0, -1)) {
        let next: number;
        try {
          next = openDirectory(at(dir, segment));
        } catch (error) {
          throw why(dir, segment, error);
        }
        closeSync(dir);
        dir = next;
        if (fstatSync(dir).dev !== device) throw new Refused("missing");
      }
      const name = segments.at(-1)!;
      let fd: number;
      try {
        fd = openSync(
          at(dir, name),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
      } catch (error) {
        throw why(dir, name, error);
      }
      const opened = fstatSync(fd);
      if (!opened.isFile()) {
        closeSync(fd);
        throw new Refused("not_regular_file");
      }
      if (opened.dev !== device) {
        closeSync(fd);
        throw new Refused("missing");
      }
      if (opened.nlink !== 1) {
        closeSync(fd);
        throw new Refused("multiple_links", opened.size, null);
      }
      return fd;
    } finally {
      closeSync(dir);
    }
  }

  /** `.brain/scratch/turns/<turnId>/`, every directory opened from the brain's descriptor without following a link. */
  function openDestination(): number {
    let dir = openDirectory(brain);
    try {
      for (const segment of [...PROMOTED_SCRATCH_DIR.split("/"), turnId]) {
        let next: number;
        try {
          next = openDirectory(at(dir, segment));
        } catch (error) {
          if (errno(error) !== "ENOENT") throw new Refused("io_error");
          try {
            mkdirSync(at(dir, segment), { mode: 0o755 });
            next = openDirectory(at(dir, segment));
          } catch {
            throw new Refused("io_error");
          }
        }
        closeSync(dir);
        dir = next;
      }
      return dir;
    } catch (error) {
      closeSync(dir);
      throw error;
    }
  }

  /** A name the reader's file links accept, unique in this turn's directory. */
  function destinationName(dir: number, source: string): { fd: number; name: string } {
    const raw = posix.basename(source);
    const dot = raw.lastIndexOf(".");
    const clean = (value: string) =>
      value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[.-]+|-+$/g, "");
    const extension = dot > 0 ? clean(raw.slice(dot + 1)).slice(0, 8) : "";
    const stem = (clean(dot > 0 ? raw.slice(0, dot) : raw) || "file").slice(0, 100);
    for (let n = 1; n <= 100; n++) {
      const name = `${stem}${n === 1 ? "" : `-${n}`}${extension ? `.${extension}` : ""}`;
      if (used.has(name)) continue;
      try {
        const fd = openSync(
          at(dir, name),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o644,
        );
        used.add(name);
        return { fd, name };
      } catch (error) {
        if (errno(error) !== "EEXIST") throw new Refused("io_error");
      }
    }
    throw new Refused("io_error");
  }

  /** Copies the linked file, counting both bounds as it reads. Returns the destination, brain-relative. */
  function promote(
    path: string,
    base: string,
    segments: string[],
  ): { destination: string; bytes: number } {
    if (!options.scratchWritable) throw new Refused("scratch_unavailable");
    if (promoted >= filesMax) throw new Refused("turn_too_large");
    const recoveryRefusal = recoveryRefusals.get(path);
    if (recoveryRefusal) throw recoveryRefusal;
    let source: number | undefined, recovered: Buffer | undefined;
    try {
      source = openSource(base, segments);
    } catch (error) {
      if (!hasIdentityReadRoot(base.endsWith("/.") ? base.slice(0, -2) : base)) throw error;
      // Only the broker's registered retained mount can authorize this fallback.
      // The fixed reader repeats alias/type/device/bound checks as the worker UID.
      recovered = recoveredWorkerFile(join(base, ...segments), Math.min(fileMax, turnMax - total));
      if (recovered === undefined) throw error;
    }
    let dir: number | undefined,
      out: { fd: number; name: string } | undefined,
      copied = 0,
      complete = false;
    try {
      const size = recovered?.length ?? fstatSync(source!).size;
      if (size > fileMax) throw new Refused("file_too_large", size, fileMax);
      if (total + size > turnMax) throw new Refused("turn_too_large", size, turnMax);
      options.beforeCopy?.(path);
      dir = openDestination();
      out = destinationName(dir, path);
      const buffer = Buffer.allocUnsafe(COPY_CHUNK);
      for (;;) {
        let read: number;
        try {
          if (recovered) {
            read = Math.min(buffer.length, recovered.length - copied);
            recovered.copy(buffer, 0, copied, copied + read);
          } else read = readSync(source!, buffer, 0, buffer.length, null);
        } catch {
          throw new Refused("io_error", copied);
        }
        if (read === 0) break;
        copied += read;
        if (copied > fileMax) throw new Refused("file_too_large", copied, fileMax);
        if (total + copied > turnMax) throw new Refused("turn_too_large", copied, turnMax);
        for (let offset = 0; offset < read;) {
          try {
            offset += writeSync(out.fd, buffer, offset, read - offset);
          } catch {
            throw new Refused("io_error", copied);
          }
        }
      }
      complete = true;
      total += copied;
      promoted++;
      return { destination: `${PROMOTED_SCRATCH_DIR}/${turnId}/${out.name}`, bytes: copied };
    } finally {
      if (source !== undefined) closeSync(source);
      if (out) {
        closeSync(out.fd);
        if (!complete)
          try {
            unlinkSync(at(dir!, out.name));
          } catch {
            /* The refusal stands either way. */
          }
      }
      if (dir !== undefined) closeSync(dir);
    }
  }

  function link(original: string): string {
    if (original.length > LINK_MAX_CHARS) return original;
    const resolved = linkTarget(original, options.scratch);
    if (!resolved) return original;
    const located = locate(resolved.path);
    if (!located) return original;
    if (done.has(resolved.path)) {
      const record = done.get(resolved.path);
      if (!record) return original;
      const rewritten = `${record.destination}${resolved.suffix}`;
      // Another way of writing a link to a file already copied: the live
      // view must rewrite it too (#1698).
      if (
        original !== record.originalLink &&
        !record.aliases?.some((alias) => alias.originalLink === original)
      ) {
        (record.aliases ??= []).push({ originalLink: original, rewrittenLink: rewritten });
      }
      return rewritten;
    }
    try {
      const { destination, bytes } = promote(resolved.path, located.base, located.segments);
      const rewritten = `${destination}${resolved.suffix}`;
      const record = {
        kind: "promotion" as const,
        source: resolved.path,
        destination,
        bytes,
        originalLink: original,
        rewrittenLink: rewritten,
      };
      done.set(resolved.path, record);
      records.push(record);
      return rewritten;
    } catch (error) {
      done.set(resolved.path, null);
      const refusal = error instanceof Refused ? error : new Refused("io_error");
      records.push({
        kind: "promotion_refused",
        source: resolved.path,
        originalLink: original,
        reason: refusal.reason,
        bytes: refusal.bytes,
        limitBytes: refusal.limitBytes,
      });
      return original;
    }
  }

  return {
    records,
    async prepareRecovery(text: string, signal?: AbortSignal): Promise<void> {
      if (!hasIdentityReadRoot(options.tmp)) return;
      const paths = new Map<string, { base: string; segments: string[] }>();
      rewriteLinkDestinations(text, (original) => {
        if (original.length <= LINK_MAX_CHARS) {
          const target = linkTarget(original, options.scratch),
            located = target && locate(target.path);
          if (target && located) paths.set(target.path, located);
        }
        return original;
      });
      let retained = 0,
        prepared = 0;
      for (const [path, { base, segments }] of paths) {
        signal?.throwIfAborted();
        if (prepared >= filesMax) {
          recoveryRefusals.set(path, new Refused("turn_too_large"));
          continue;
        }
        try {
          retained +=
            (await prepareRecoveredWorkerFile(
              join(base, ...segments),
              Math.min(fileMax, turnMax - retained),
              signal,
            )) ?? 0;
          prepared++;
        } catch {
          signal?.throwIfAborted();
          // rewrite() records the ordinary named refusal. Failed recovery
          // must not suppress other unrelated linked-file results.
          recoveryRefusals.set(path, new Refused("io_error"));
        }
      }
    },
    rewrite(text: string): string {
      return rewriteLinkDestinations(text, link);
    },
  };
}

/** The share of the turn-temp allowance past which the agent is warned once (#1703). */
export const TURN_TEMP_WARN_RATIO = 0.8;
/**
 * What to tell the agent about its turn temp after a step (#1703): once when
 * it passes `TURN_TEMP_WARN_RATIO` of the allowance, and once each time it
 * fills up. Computed from the allowance the worker's `/tmp` is mounted with.
 * `tool` is the `turn_temp` tool's name as the agent sees it.
 */
export function createTurnTempPressure(allowanceBytes: number, tool: string) {
  let warned = false,
    full = false;
  return (space: Pick<TurnTempSpace, "usedBytes" | "freeBytes">): string | undefined => {
    if (space.freeBytes < 4096) {
      if (full) return undefined;
      full = warned = true;
      return turnTempFullMessage(allowanceBytes, tool);
    }
    full = false;
    const fill = space.usedBytes / allowanceBytes;
    if (warned || fill < TURN_TEMP_WARN_RATIO) return undefined;
    warned = true;
    return (
      `Turn temp is ${Math.floor(fill * 100)}% full: ${mib(space.usedBytes)} of its ${mib(allowanceBytes)} allowance ` +
      "(`/tmp`, `$BRAIN_WORKER_SCRATCH` and the XDG directories). When it is full, writes there fail with `ENOSPC`. " +
      `Call \`${tool}\` with \`action: "usage"\` to see what is large, then \`action: "purge"\` to free what you no longer need; ` +
      "files your answer already links are kept and promoted at turn end."
    );
  };
}

/**
 * The turn-temp line of the agent's note (#1703), rendered from the resolved
 * allowance through the note's limits seam (#1654), next to the tool that
 * frees it. `tool` is the `turn_temp` tool's name as the agent sees it.
 */
export function turnTempLimit(allowanceBytes: number, tool?: string): WorkerNoteLimit {
  return {
    name: "Turn temp",
    value: mib(allowanceBytes),
    onHit: tool
      ? "`/tmp`, `$BRAIN_WORKER_SCRATCH` and the XDG directories share a private tmpfs of that size. " +
        `You are warned once at ${Math.round(TURN_TEMP_WARN_RATIO * 100)}%; when it is full, writes there fail with \`ENOSPC\`. ` +
        `\`${tool}\` shows what uses it (\`action: "usage"\`) and frees it (\`action: "purge"\`), keeping the files your answer links.`
      : // The restricted envelope has no turn_temp tool.
        "Turn temp is a private tmpfs of that size. When it is full, writes there fail with `ENOSPC`; delete what you no longer need.",
  };
}

/** The out-of-space message: names the limit and the tool that frees it. */
export function turnTempFullMessage(allowanceBytes: number, tool: string): string {
  return (
    `Turn temp is full: its ${mib(allowanceBytes)} allowance (\`/tmp\`, \`$BRAIN_WORKER_SCRATCH\` and the XDG directories) ` +
    "is used up, so writes there fail with `ENOSPC` (`No space left on device`). " +
    `Free space with \`${tool}\`: \`action: "usage"\` lists what is large, \`action: "purge"\` removes what you no longer need. ` +
    "Files your answer already links are kept for promotion; put a large deliverable in persistent scratch instead."
  );
}
