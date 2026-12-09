import { journalMetadataOnlyPath } from "./native-journal-policy.js";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { nativeStartupReleases } from "./native-startup-releases.js";
import { isJournalSteeringPath } from "./journal-steering.js";
/** One metadata index and rolling sealed roots; no initial content capture. */
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, lstat, readdir, readlink, type FileHandle } from "node:fs/promises";
import { parseNativeBrainDelta } from "@schlessera/brain-host-runtime/internal";
import type { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { nativeJournalPermissionDenied } from "./native-journal-read.js";
import type { PhaseTimer } from "../activity/turn-lifecycle.js";

/** Structural subset of the concrete private native manager/client. */
export interface NativeJournalCheckpoint {
  id: string;
  path: string;
  uuid: string;
  transaction: string;
  readOnly: true;
}
export interface NativeJournalManager {
  checkpoint(id: string, signal?: AbortSignal): Promise<NativeJournalCheckpoint>;
  delta(
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<{
    stream: ReadableStream<Uint8Array>;
    completed: Promise<{ exitCode: 0; bytes: number }>;
  }>;
  /**
   * Also called for an identity whose `checkpoint` was refused. A manager
   * that refused it before recording any lease acknowledges that nothing
   * remains to release (#3528); otherwise the observer keeps the identity.
   */
  release(id: string, signal?: AbortSignal): Promise<unknown>;
  readCheckpoint?: ReturnType<typeof createNativeBrainManagerClient>["readCheckpoint"];
  statCheckpoint?: ReturnType<typeof createNativeBrainManagerClient>["statCheckpoint"];
  listCheckpoint?: ReturnType<typeof createNativeBrainManagerClient>["listCheckpoint"];
}
export interface NativeJournalMetadata {
  path: string;
  kind: "directory" | "file" | "symlink" | "other";
  mode: number;
  bytes: number;
  stamp: string;
  inode: string;
  target?: string;
}
export interface NativeJournalChange {
  path: string;
  before: NativeJournalMetadata | null;
  after: NativeJournalMetadata | null;
}
export interface NativeJournalUnreadable {
  path: string;
  bytes: number | null;
  mode?: number;
  kind?: NativeJournalMetadata["kind"];
  reason: "worker_reader_unavailable" | "retained_object_corrupt";
  ms: number;
}
export class NativeJournalObservationError extends Error {
  readonly reason = "native_journal_observation_unavailable";
}

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const at = (fd: number, name: string) => `/proc/self/fd/${fd}/${name}`;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const unavailable = (message: string): never => {
  throw new NativeJournalObservationError(message);
};
const missing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function rawText(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return unavailable("Native metadata contains a non-UTF-8 name or link target.");
  }
}
function metadata(path: string, info: BigIntStats, target?: string): NativeJournalMetadata {
  const bytes = Number(info.size);
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    unavailable("Native metadata size exceeds its exact representation.");
  return Object.freeze({
    path,
    kind: info.isDirectory()
      ? "directory"
      : info.isFile()
        ? "file"
        : info.isSymbolicLink()
          ? "symlink"
          : "other",
    // st_dev identifies a mounted checkpoint, not this brain's inode lineage.
    mode: Number(info.mode & 0o7777n),
    bytes,
    inode: `${info.ino}`,
    stamp: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    ...(target !== undefined ? { target } : {}),
  });
}

function outerPrefixes(paths: Set<string>): string[] {
  if (paths.has("")) return [""];
  return [...paths].filter((path) => {
    const parts = path.split("/");
    let ancestor = "";
    for (const part of parts.slice(0, -1)) {
      ancestor = ancestor ? `${ancestor}/${part}` : part;
      if (paths.has(ancestor)) return false;
    }
    return true;
  });
}

class MetadataIndex {
  indexBytes = 0;
  readonly entries = new Map<string, NativeJournalMetadata>();
  readonly children = new Map<string, Set<string>>();
  readonly inodes = new Map<string, Set<string>>();
  readonly workspacePaths = new Set<string>();
  readonly ignoreInputs = new Map<string, NativeJournalMetadata>();
  readonly steeringInputs = new Map<string, NativeJournalMetadata>();
  remove(path: string): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    if (entry.kind === "file" && journalMetadataOnlyPath(path)) this.indexBytes -= entry.bytes;
    this.entries.delete(path);
    this.workspacePaths.delete(path);
    this.ignoreInputs.delete(path);
    this.steeringInputs.delete(path);
    const directory = parent(path),
      children = this.children.get(directory);
    children?.delete(path);
    if (!children?.size) this.children.delete(directory);
    const names = this.inodes.get(entry.inode);
    names?.delete(path);
    if (!names?.size) this.inodes.delete(entry.inode);
  }
  put(entry: NativeJournalMetadata): void {
    this.remove(entry.path);
    this.entries.set(entry.path, entry);
    if (entry.kind === "file" && journalMetadataOnlyPath(entry.path))
      this.indexBytes += entry.bytes;
    if (isWithin("workspaces", entry.path)) this.workspacePaths.add(entry.path);
    if (entry.path.split("/").at(-1) === ".gitignore") this.ignoreInputs.set(entry.path, entry);
    if (isJournalSteeringPath(entry.path)) this.steeringInputs.set(entry.path, entry);
    const directory = parent(entry.path),
      children = this.children.get(directory) ?? new Set<string>();
    children.add(entry.path);
    this.children.set(directory, children);
    const names = this.inodes.get(entry.inode) ?? new Set<string>();
    names.add(entry.path);
    this.inodes.set(entry.inode, names);
  }
  *descendants(path: string): Generator<string> {
    for (const child of this.children.get(path) ?? []) {
      yield child;
      if (this.entries.get(child)?.kind === "directory") yield* this.descendants(child);
    }
  }
}

/** Descriptors and metadata only; even a regular file is never opened/read. */
class RootMetadataReader {
  readonly unreadable = new Map<string, NativeJournalUnreadable>();
  private constructor(
    private readonly root: FileHandle | undefined,
    private readonly signal: AbortSignal,
    private readonly checkpointId: string,
    private readonly manager: NativeJournalManager,
    private readonly workerUid?: () => number | undefined,
    private readonly known: (path: string) => NativeJournalMetadata | undefined = () => undefined,
    private readonly workspaces = true,
    readonly stats = { readEntries: 0, walkedDirectories: 0 },
  ) {}
  static async create(
    root: NativeJournalCheckpoint,
    signal: AbortSignal,
    manager: NativeJournalManager,
    workerUid?: () => number | undefined,
    known?: (path: string) => NativeJournalMetadata | undefined,
    workspaces = true,
  ) {
    signal.throwIfAborted();
    if (root.readOnly !== true) unavailable("Native metadata requires a sealed checkpoint.");
    let descriptor: FileHandle;
    try {
      descriptor = await open(root.path, DIRECTORY);
    } catch (error) {
      if (!nativeJournalPermissionDenied(error) || workerUid?.() === undefined) throw error;
      return new RootMetadataReader(
        undefined,
        signal,
        root.id,
        manager,
        workerUid,
        known,
        workspaces,
      );
    }
    try {
      signal.throwIfAborted();
      return new RootMetadataReader(
        descriptor,
        signal,
        root.id,
        manager,
        workerUid,
        known,
        workspaces,
      );
    } catch (error) {
      await descriptor.close();
      throw error;
    }
  }
  private markUnreadable(path: string, known = this.known(path), ms = 0): undefined {
    this.unreadable.set(path || ".", {
      path: path || ".",
      bytes: known?.bytes ?? null,
      ...(known ? { mode: known.mode, kind: known.kind } : {}),
      reason: "worker_reader_unavailable",
      ms,
    });
    return undefined;
  }
  private async privateStat(
    path: string,
    uid: number,
  ): Promise<NativeJournalMetadata | null | undefined> {
    if (!this.manager.statCheckpoint)
      throw new NativeJournalObservationError(
        "Private checkpoint metadata requires the qualified fixed worker-UID reader.",
      );
    this.stats.readEntries++;
    const started = performance.now();
    try {
      return await this.manager.statCheckpoint(this.checkpointId, path, uid, this.signal);
    } catch (error) {
      if (nativeJournalPermissionDenied(error))
        return this.markUnreadable(
          path,
          this.known(path),
          Math.max(0, Math.round(performance.now() - started)),
        );
      throw error;
    }
  }
  private async child(
    parentFd: number,
    name: string,
    path: string,
    bounded = true,
  ): Promise<NativeJournalMetadata> {
    this.signal.throwIfAborted();
    this.stats.readEntries++;
    const info = await lstat(at(parentFd, name), { bigint: true });
    if (bounded && info.isDirectory() && path.split("/").length > 256)
      unavailable("Native metadata directory depth exceeds the supported bound.");
    const target = info.isSymbolicLink()
      ? rawText(await readlink(at(parentFd, name), { encoding: "buffer" }))
      : undefined;
    this.signal.throwIfAborted();
    return metadata(path, info, target);
  }
  async get(path: string, aliasProbe = false): Promise<NativeJournalMetadata | null | undefined> {
    if (!aliasProbe && !this.workspaces && isWithin("workspaces", path)) return null;
    const parts = path.split("/");
    if (
      !path ||
      parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))
    )
      unavailable("Invalid native metadata path.");
    if (!aliasProbe && parts.length > 257)
      unavailable("Native metadata directory depth exceeds the supported bound.");
    if (!this.root) {
      const uid = this.workerUid?.();
      if (uid === undefined || !this.manager.statCheckpoint)
        throw new NativeJournalObservationError(
          "Private checkpoint metadata requires the qualified fixed worker-UID reader.",
        );
      return this.privateStat(path, uid);
    }
    // A single path probe retains only one parent descriptor, including deep
    // excluded aliases. It never inventories a checkout directory.
    let cursor: FileHandle | undefined;
    try {
      for (const name of parts.slice(0, -1)) {
        this.signal.throwIfAborted();
        const child = await open(at(cursor?.fd ?? this.root.fd, name), DIRECTORY);
        await cursor?.close();
        cursor = child;
      }
      return await this.child(cursor?.fd ?? this.root.fd, parts.at(-1)!, path, !aliasProbe);
    } catch (error) {
      if (missing(error)) return null;
      const uid = nativeJournalPermissionDenied(error) ? this.workerUid?.() : undefined;
      if (uid === undefined) throw error;
      if (!this.manager.statCheckpoint)
        unavailable("Private checkpoint metadata requires the fixed worker-UID reader.");
      return this.privateStat(path, uid);
    } finally {
      await cursor?.close();
    }
  }
  async *walk(path = ""): AsyncGenerator<NativeJournalMetadata> {
    if (!this.workspaces && isWithin("workspaces", path)) return;
    const parts = path ? path.split("/") : [],
      chain: FileHandle[] = [];
    if (!this.root) {
      const uid = this.workerUid?.();
      if (uid === undefined)
        throw new NativeJournalObservationError(
          "Private checkpoint inventory requires a qualified worker identity.",
        );
      yield* this.walkPrivate(path, parts.length, uid);
      return;
    }
    let fd = this.root.fd;
    try {
      try {
        for (const name of parts) {
          this.signal.throwIfAborted();
          const child = await open(at(fd, name), DIRECTORY);
          chain.push(child);
          fd = child.fd;
        }
      } catch (error) {
        const uid = nativeJournalPermissionDenied(error) ? this.workerUid?.() : undefined;
        if (uid === undefined) throw error;
        yield* this.walkPrivate(path, parts.length, uid);
        return;
      }
      yield* this.walkDirectory(fd, path, parts.length);
    } finally {
      for (const child of chain.reverse()) await child.close();
    }
  }
  private async *walkDirectory(
    fd: number,
    path: string,
    depth: number,
  ): AsyncGenerator<NativeJournalMetadata> {
    this.signal.throwIfAborted();
    if (depth > 256) unavailable("Native metadata directory depth exceeds the supported bound.");
    this.stats.walkedDirectories++;
    let names: Buffer[];
    try {
      names = await readdir(at(fd, "."), { encoding: "buffer" });
    } catch (error) {
      const uid = nativeJournalPermissionDenied(error) ? this.workerUid?.() : undefined;
      if (uid === undefined) throw error;
      yield* this.walkPrivate(path, depth, uid, false);
      return;
    }
    for (const bytes of names.sort(Buffer.compare)) {
      const name = rawText(bytes);
      if (!name || name.includes("/") || name.includes("\0") || name === "." || name === "..")
        unavailable("Invalid native directory entry.");
      const rel = path ? `${path}/${name}` : name;
      if (!this.workspaces && isWithin("workspaces", rel)) continue;
      let entry: NativeJournalMetadata;
      try {
        entry = await this.child(fd, name, rel);
      } catch (error) {
        const uid = nativeJournalPermissionDenied(error) ? this.workerUid?.() : undefined;
        if (uid === undefined) throw error;
        yield* this.walkPrivate(path, depth, uid, false);
        return;
      }
      yield entry;
      if (entry.kind === "directory") {
        let child: FileHandle;
        try {
          child = await open(at(fd, name), DIRECTORY);
        } catch (error) {
          const uid = nativeJournalPermissionDenied(error) ? this.workerUid?.() : undefined;
          if (uid === undefined) throw error;
          yield* this.walkPrivate(rel, depth + 1, uid, true, entry);
          continue;
        }
        try {
          yield* this.walkDirectory(child.fd, rel, depth + 1);
        } finally {
          await child.close();
        }
      }
    }
  }
  private async *walkPrivate(
    path: string,
    depth: number,
    uid: number,
    count = true,
    known = this.known(path),
  ): AsyncGenerator<NativeJournalMetadata> {
    this.signal.throwIfAborted();
    if (depth > 256) unavailable("Native metadata directory depth exceeds the supported bound.");
    if (!this.manager.listCheckpoint)
      throw new NativeJournalObservationError(
        "Private checkpoint inventory requires the fixed worker-UID reader.",
      );
    if (count) this.stats.walkedDirectories++;
    let entries: NativeJournalMetadata[];
    const started = performance.now();
    try {
      entries = await this.manager.listCheckpoint(this.checkpointId, path, uid, this.signal);
    } catch (error) {
      if (nativeJournalPermissionDenied(error)) {
        this.markUnreadable(path, known, Math.max(0, Math.round(performance.now() - started)));
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      if (!this.workspaces && isWithin("workspaces", entry.path)) continue;
      this.signal.throwIfAborted();
      this.stats.readEntries++;
      yield entry;
      if (entry.kind === "directory")
        yield* this.walkPrivate(entry.path, depth + 1, uid, true, entry);
    }
  }
  close(): Promise<void> {
    return this.root?.close() ?? Promise.resolve();
  }
}

interface NativeJournalObservation {
  beforeRoot: NativeJournalCheckpoint;
  afterRoot: NativeJournalCheckpoint;
  changes: NativeJournalChange[];
  /** Live logical size only; no file versions or retention charge. */
  indexBytes: number | null;
  stats: { readEntries: number; walkedDirectories: number };
  unreadable: NativeJournalUnreadable[];
  /**
   * Invoke only after the caller's raw versions/change refs are durable.
   * Advances the root and hands the previous one to the release owner, which
   * the observation reserved room for before taking its checkpoint.
   */
  commit(): Promise<void>;
  /** Retains the previous rolling root/index; release failure stays retryable. */
  abort(): Promise<void>;
}

/**
 * Previous checkpoints committed observations may leave unreleased (#2872),
 * queued or failed. Each holds the extents of the versions replaced since it
 * was taken, so the bound caps that retained space. An observation takes no
 * checkpoint until there is room for its predecessor.
 */
export const NATIVE_RELEASE_BACKLOG = 2;
/** Retained previous checkpoints: queued or running releases, and failed ones awaiting a retry. */
export interface NativeJournalReleaseAccounting {
  pending: number;
  failed: number;
  /**
   * Upper bound of the file content these checkpoints hold that the live root
   * no longer has: the bytes of every file version replaced or removed since
   * each was taken. Directory and other metadata extents are not counted.
   */
  retainedBytes: number;
}

/**
 * Caller serializes membership and keeps startup consumers independently leased.
 * `releaseFailed` is told when a previous checkpoint's release fails after its
 * observation committed, outside the caller's hold.
 */
export function createNativeJournalObserver(
  native: NativeJournalManager,
  workerUid?: () => number | undefined,
  releaseFailed?: (error: unknown, checkpointId: string) => void,
  releaseRetryMs = 30_000,
) {
  let inventoryWorkspaces = true;
  let index = new MetadataIndex(),
    root: NativeJournalCheckpoint | undefined;
  let missingInventory = new Map<string, NativeJournalUnreadable>();
  const uncertain = (path: string) => {
    for (const prefix of missingInventory.keys())
      if (prefix === "." || isWithin(prefix, path)) return true;
    return false;
  };
  function* visible(
    entries: IterableIterator<NativeJournalMetadata>,
  ): IterableIterator<NativeJournalMetadata> {
    for (const entry of entries) if (!uncertain(entry.path)) yield entry;
  }
  let initializing: Promise<void> | undefined,
    inFlight: Promise<NativeJournalObservation> | undefined;
  let pending: NativeJournalObservation | undefined,
    closed = false;
  const shutdown = new AbortController(),
    retained = new Set<string>();
  const signalFor = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
  async function checkpoint(signal: AbortSignal) {
    // The lease owner refuses an aborted signal before recording any lease, so
    // an id retained past that refusal could never be released (#3521). Check
    // in the same synchronous step that hands the id to the manager.
    signal.throwIfAborted();
    const id = randomUUID();
    retained.add(id);
    try {
      const answer = await native.checkpoint(id, signal);
      if (answer.id !== id) unavailable("Native checkpoint identity does not match its request.");
      signal.throwIfAborted();
      return answer;
    } catch (error) {
      await release(id).catch(() => {});
      throw error;
    }
  }
  /**
   * A checkpoint's reader closes before the checkpoint is released. The
   * manager deletes the subvolume and waits for its sync, which cannot finish
   * while this process still holds a handle inside it, so an aborted walk
   * would otherwise wait out the manager's whole operation timeout.
   */
  async function closeBeforeRelease(reader: RootMetadataReader | undefined): Promise<void> {
    // The walk's own error is the one to report; a failed close still releases.
    await reader?.close().catch(() => {});
  }
  async function release(checkpoint: NativeJournalCheckpoint | string) {
    const id = typeof checkpoint === "string" ? checkpoint : checkpoint.id;
    await native.release(id);
    retained.delete(id);
  }
  // The cleanup owner of previous checkpoints: one release at a time, in commit
  // order, once the capture that superseded each is recorded (#2872).
  const outstanding = new Map<
    string,
    { bytes: number; state: "pending" | "failed"; error?: unknown; reported?: boolean }
  >();
  let releasing: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  function retryLater(): void {
    if (
      closed ||
      retryTimer ||
      ![...outstanding.values()].some((entry) => entry.state === "failed")
    )
      return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      for (const entry of outstanding.values())
        if (entry.state === "failed") entry.state = "pending";
      releaseNext();
    }, releaseRetryMs);
    retryTimer.unref?.();
  }
  const settledWaiters = new Set<() => void>();
  const queued = () =>
    [...outstanding.values()].filter((entry) => entry.state === "pending").length;
  function failedRelease(id: string, error: unknown): void {
    // A final or uncommitted root can first fail during close. It has no
    // measured replaced bytes, but its lease must stay visible and owned too.
    if (!outstanding.has(id)) outstanding.set(id, { bytes: 0, state: "failed" });
    const entry = outstanding.get(id)!;
    entry.state = "failed";
    entry.error = error;
    if (!entry.reported) {
      entry.reported = true;
      try {
        releaseFailed?.(error, id);
      } catch {
        /* Reporting never blocks the next release. */
      }
    }
  }
  function releaseNext(): void {
    if (releasing) return;
    const next = [...outstanding].find(([, entry]) => entry.state === "pending");
    if (!next) {
      for (const settled of settledWaiters) settled();
      settledWaiters.clear();
      return;
    }
    const [id] = next;
    releasing = release(id)
      .then(
        () => {
          outstanding.delete(id);
        },
        (error) => {
          // The checkpoint stays retained and charged until a retry releases it.
          failedRelease(id, error);
          retryLater();
        },
      )
      .finally(() => {
        releasing = undefined;
        releaseNext();
      });
  }
  function releasesSettled(): Promise<void> {
    if (!queued()) return Promise.resolve();
    return new Promise((settled) => {
      settledWaiters.add(settled);
    });
  }
  /**
   * Room for one more retained checkpoint, made before an observation takes
   * its own: wait for the oldest queued release, or retry the oldest failed
   * one inside the hold, as every release ran before #2872. A retry that fails
   * again refuses the observation, so the bound is never exceeded.
   */
  async function reserveRelease(): Promise<void> {
    while (outstanding.size >= NATIVE_RELEASE_BACKLOG) {
      if (queued()) {
        await releasing;
        continue;
      }
      const [id, entry] = outstanding.entries().next().value!;
      entry.state = "pending";
      releaseNext();
      await releasing;
      if (outstanding.get(id)?.state === "failed") throw entry.error;
    }
  }
  function deferRelease(id: string, bytes: number): void {
    const entry = outstanding.get(id);
    // Repeating a commit retries a failed release, as before; it keeps its slot and charge.
    if (entry) entry.state = "pending";
    else outstanding.set(id, { bytes, state: "pending" });
    releaseNext();
  }
  async function checkpointWithRoom(
    signal: AbortSignal,
    timing?: PhaseTimer,
  ): Promise<NativeJournalCheckpoint> {
    let end = timing?.("observe_checkpoint");
    try {
      for (;;) {
        const releases = nativeStartupReleases(native),
          completed = releases.completed();
        try {
          return await checkpoint(signal);
        } catch (error) {
          if ((error as { code?: string }).code !== "capacity") throw error;
          end?.();
          end = timing?.("observe_reserve");
          const freed = releases.completed() !== completed || (await releases.reclaim(signal));
          end?.();
          end = undefined;
          if (!freed) throw error;
          end = timing?.("observe_checkpoint");
        }
      }
    } finally {
      end?.();
    }
  }
  async function initialize(
    signal?: AbortSignal,
    options: { workspaces?: boolean } = {},
  ): Promise<void> {
    if (closed) unavailable("Native observer is closed.");
    if (root) return;
    if (initializing) return initializing;
    const active = signalFor(signal);
    initializing = (async () => {
      let captured: NativeJournalCheckpoint | undefined, reader: RootMetadataReader | undefined;
      try {
        captured = await checkpointWithRoom(active);
        reader = await RootMetadataReader.create(
          captured,
          active,
          native,
          workerUid,
          undefined,
          options.workspaces !== false,
        );
        const initial = new MetadataIndex();
        for await (const entry of reader.walk()) initial.put(entry);
        active.throwIfAborted();
        inventoryWorkspaces = options.workspaces !== false;
        index = initial;
        root = captured;
        missingInventory = new Map(reader.unreadable);
      } catch (error) {
        await closeBeforeRelease(reader);
        reader = undefined;
        if (captured) await release(captured).catch(() => {});
        throw error;
      } finally {
        await reader?.close();
        initializing = undefined;
      }
    })();
    return initializing;
  }
  // A newly admitted writer needs a baseline from the current sealed root;
  // inspect-only turns never pay for this inventory.
  async function includeWorkspaces(signal?: AbortSignal): Promise<void> {
    if (!root || inventoryWorkspaces) return;
    const active = signalFor(signal),
      reader = await RootMetadataReader.create(root, active, native, workerUid);
    try {
      const workspace = await reader.get("workspaces"),
        entries: NativeJournalMetadata[] = [];
      if (workspace) {
        entries.push(workspace);
        if (workspace.kind === "directory")
          for await (const entry of reader.walk("workspaces")) entries.push(entry);
      }
      active.throwIfAborted();
      for (const entry of entries) index.put(entry);
      for (const [path, value] of reader.unreadable) missingInventory.set(path, value);
      inventoryWorkspaces = true;
    } finally {
      await reader.close();
    }
  }
  async function prepare(
    signal?: AbortSignal,
    timing?: PhaseTimer,
    workspaces = true,
  ): Promise<NativeJournalObservation> {
    await initialize(signal, { workspaces });
    if (workspaces) await includeWorkspaces(signal);
    // The wait for room behind earlier releases (#2915), before any checkpoint.
    let end = timing?.("observe_reserve");
    await reserveRelease();
    end?.();
    const active = signalFor(signal),
      before = root!;
    let after: NativeJournalCheckpoint | undefined, reader: RootMetadataReader | undefined;
    try {
      after = await checkpointWithRoom(active, timing);
      end = timing?.("observe_delta");
      const job = await native.delta(before.id, after.id, active);
      // Observe an early transport failure without an unhandled rejection.
      void job.completed.catch(() => {});
      const paths = new Set<string>(),
        prefixes = new Set<string>();
      const excludedAliases = new Map<string, { path: string; at: number }>();
      const renames: { from: string; to: string }[] = [];
      try {
        for await (const candidate of parseNativeBrainDelta(job.stream, {
          before: { uuid: before.uuid, transaction: BigInt(before.transaction) },
          after: { uuid: after.uuid, transaction: BigInt(after.transaction) },
          signal: active,
        })) {
          for (const path of candidate.paths) {
            if (workspaces || !isWithin("workspaces", path)) paths.add(path);
            else {
              const at = renames.length + (candidate.rename?.to === path ? 1 : 0);
              excludedAliases.set(`${at}:${path}`, { path, at });
            }
          }
          if (candidate.rename) renames.push(candidate.rename);
          if (candidate.rename)
            for (const path of [candidate.rename.from, candidate.rename.to])
              if (workspaces || !isWithin("workspaces", path)) prefixes.add(path);
        }
        const outcome = await job.completed;
        if (outcome.exitCode !== 0) unavailable("Native delta helper did not exit successfully.");
      } catch (error) {
        // Parser abort returns the stream iterator; wait for owner reconciliation
        // before releasing roots the send process could still be reading.
        await job.completed.catch(() => {});
        throw error;
      }
      end?.();
      end = timing?.("observe_metadata");
      // A send update may name only an excluded alias of an ordinary note.
      // Recover its inode from both sealed roots before dropping the namespace.
      let aliasEntries = 0;
      const excludedBefore = new Map<string, NativeJournalMetadata>(),
        excludedAfter = new Map<string, NativeJournalMetadata>();
      if (excludedAliases.size)
        for (const checkpoint of [before, after]) {
          const aliases = await RootMetadataReader.create(checkpoint, active, native, workerUid);
          try {
            for (const { path, at } of excludedAliases.values()) {
              // Each name belongs to its stream operation's namespace, not the
              // final tree. Preserve that point across reused names and cycles.
              let original = path;
              if (checkpoint === before) {
                for (const rename of renames.slice(0, at).reverse())
                  if (isWithin(rename.to, original))
                    original = rename.from + original.slice(rename.to.length);
              } else
                for (const rename of renames.slice(at))
                  if (isWithin(rename.from, original))
                    original = rename.to + original.slice(rename.from.length);
              const entry = await aliases.get(original, true);
              if (entry === undefined)
                unavailable("Excluded alias metadata is unavailable for note attribution.");
              if (entry?.kind === "file")
                (checkpoint === before ? excludedBefore : excludedAfter).set(original, entry);
              if (entry?.kind === "file")
                for (const alias of index.inodes.get(entry.inode) ?? [])
                  if (!isWithin("workspaces", alias)) paths.add(alias);
            }
            aliasEntries += aliases.stats.readEntries;
          } finally {
            await aliases.close();
          }
        }
      const patches = new Map<string, NativeJournalMetadata | null | undefined>();
      reader = await RootMetadataReader.create(
        after,
        active,
        native,
        workerUid,
        (path) => (patches.has(path) ? (patches.get(path) ?? undefined) : index.entries.get(path)),
        workspaces,
      );
      const read = async (path: string) => {
        if (!patches.has(path)) patches.set(path, await reader!.get(path));
        return patches.get(path)!;
      };
      const oldDirectories = new Set<string>(),
        newDirectories = new Set<string>();
      // A newly created directory may be unreadable even though its name and
      // mode are stat-able. Inventory that changed prefix explicitly; a failed
      // child lookup alone cannot establish an empty directory or a deletion.
      for (const path of paths) {
        const parts = path.split("/");
        if (parts.length > 257)
          unavailable("Native metadata directory depth exceeds the supported bound.");
        for (let length = 1; length <= parts.length; length++) {
          const prefix = parts.slice(0, length).join("/");
          if (index.entries.get(prefix)?.kind === "directory") continue;
          const current = await read(prefix);
          if (current?.kind === "directory") {
            newDirectories.add(prefix);
            paths.add(prefix);
          }
        }
      }
      for (const missing of missingInventory.keys()) {
        if (!workspaces && isWithin("workspaces", missing)) continue;
        if (missing === ".") {
          newDirectories.add("");
          oldDirectories.add("");
          continue;
        }
        const current = await read(missing);
        if (current?.kind === "directory") {
          newDirectories.add(missing);
          oldDirectories.add(missing);
          paths.add(missing);
        } else if (current === null && index.entries.get(missing)?.kind === "directory") {
          oldDirectories.add(missing);
          paths.add(missing);
        }
      }
      for (const prefix of prefixes) {
        if (index.entries.get(prefix)?.kind === "directory") oldDirectories.add(prefix);
        if ((await read(prefix))?.kind === "directory") newDirectories.add(prefix);
      }
      for (const prefix of outerPrefixes(oldDirectories))
        for (const path of index.descendants(prefix))
          if (workspaces || !isWithin("workspaces", path)) paths.add(path);
      for (const prefix of outerPrefixes(newDirectories)) {
        for await (const entry of reader.walk(prefix)) {
          paths.add(entry.path);
          patches.set(entry.path, entry);
        }
      }
      // Old aliases plus new candidates cover content emitted via one hardlink.
      // Namespace operations separately supply newly created/moved alias paths.
      for (const path of paths) {
        const previous = index.entries.get(path),
          current = await read(path);
        for (const entry of [previous, current])
          if (entry?.kind === "file") {
            for (const alias of index.inodes.get(entry.inode) ?? [])
              if (workspaces || !isWithin("workspaces", alias)) paths.add(alias);
          }
      }
      active.throwIfAborted();
      end?.();
      const changes: NativeJournalChange[] = [];
      for (const path of paths) {
        const previous = index.entries.get(path) ?? null,
          current = patches.get(path);
        if (current === undefined) continue; // Unknown is not proof of deletion.
        if (previous || current) changes.push({ path, before: previous, after: current });
      }
      let indexBytes: number | null = index.indexBytes;
      for (const change of changes)
        if (journalMetadataOnlyPath(change.path))
          indexBytes +=
            (change.after?.kind === "file" ? change.after.bytes : 0) -
            (change.before?.kind === "file" ? change.before.bytes : 0);
      if (
        [...reader.unreadable.keys()].some(
          (path) => path === "." || path === ".brain-index" || journalMetadataOnlyPath(path),
        )
      )
        indexBytes = null;
      const next = after;
      // Content the previous root alone keeps once this observation commits.
      const replaced = new Map<string, number>();
      const excludedCurrentInodes = new Map(
        [...excludedAfter.values()].map((entry) => [entry.inode, entry]),
      );
      for (const entry of excludedBefore.values())
        if (entry.stamp !== excludedCurrentInodes.get(entry.inode)?.stamp)
          replaced.set(entry.inode, entry.bytes);
      for (const change of changes)
        if (change.before?.kind === "file" && change.before.stamp !== change.after?.stamp)
          replaced.set(change.before.inode, change.before.bytes);
      const replacedBytes = [...replaced.values()].reduce((sum, bytes) => sum + bytes, 0);
      let state: "pending" | "committed" | "aborted" = "pending";
      const observation: NativeJournalObservation = {
        beforeRoot: before,
        afterRoot: next,
        changes,
        indexBytes,
        stats: { ...reader.stats, readEntries: reader.stats.readEntries + aliasEntries },
        unreadable: [...reader.unreadable.values()],
        async commit() {
          if (state === "aborted") unavailable("Native observation was already aborted.");
          if (state === "pending") {
            if (!workspaces && inventoryWorkspaces)
              for (const path of index.workspacePaths) index.remove(path);
            inventoryWorkspaces = workspaces;
            for (const [path, entry] of patches) {
              if (entry) index.put(entry);
              else if (entry === null) index.remove(path);
            }
            missingInventory = new Map(reader!.unreadable);
            root = next;
            state = "committed";
            pending = undefined;
            // Every older retained checkpoint also still holds what this replaced.
            for (const entry of outstanding.values()) entry.bytes += replacedBytes;
          }
          if (retained.has(before.id)) deferRelease(before.id, replacedBytes);
        },
        async abort() {
          if (state === "committed") unavailable("Native observation was already committed.");
          state = "aborted";
          pending = undefined;
          if (retained.has(next.id)) await release(next);
        },
      };
      pending = observation;
      return observation;
    } catch (error) {
      await closeBeforeRelease(reader);
      reader = undefined;
      if (after) await release(after).catch(() => {});
      throw error;
    } finally {
      await reader?.close();
    }
  }
  return {
    initialize,
    includeWorkspaces,
    /** Borrowed until the next committed observation; never an independent lease. */
    currentRoot(): NativeJournalCheckpoint {
      if (closed || !root) return unavailable("Native observer is not initialized or is closed.");
      return root;
    },
    entries(): IterableIterator<NativeJournalMetadata> {
      if (closed) return unavailable("Native observer is closed.");
      return visible(index.entries.values());
    },
    steeringEntries(): IterableIterator<NativeJournalMetadata> {
      if (closed) return unavailable("Native observer is closed.");
      return visible(index.steeringInputs.values());
    },
    ignoreEntries(): IterableIterator<NativeJournalMetadata> {
      if (closed) return unavailable("Native observer is closed.");
      return visible(index.ignoreInputs.values());
    },
    unreadableEntries(): NativeJournalUnreadable[] {
      return [...missingInventory.values()];
    },
    get(path: string): NativeJournalMetadata | undefined {
      if (closed) return unavailable("Native observer is closed.");
      return uncertain(path) ? undefined : index.entries.get(path);
    },
    async observe(
      signal?: AbortSignal,
      timing?: PhaseTimer,
      options: { workspaces?: boolean } = {},
    ): Promise<NativeJournalObservation> {
      if (closed || inFlight || pending)
        unavailable("Native observation must be serialized and reconciled.");
      const operation = prepare(signal, timing, options.workspaces !== false);
      inFlight = operation;
      try {
        return await operation;
      } finally {
        inFlight = undefined;
      }
    },
    /** Accounting of previous checkpoints whose release left the observation. */
    releases(): NativeJournalReleaseAccounting {
      let retainedBytes = 0;
      for (const entry of outstanding.values()) retainedBytes += entry.bytes;
      return { pending: queued(), failed: outstanding.size - queued(), retainedBytes };
    },
    /** Resolves once every queued release has been attempted. */
    releasesSettled,
    /** Drains queued releases, retries failed ones, and reports any checkpoint still retained. */
    async close() {
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      shutdown.abort(new Error("native_observer_closed"));
      await initializing?.catch(() => {});
      await inFlight?.catch(() => {});
      if (pending) await pending.abort().catch(() => {});
      await releasesSettled();
      const errors: unknown[] = [];
      for (const id of retained) {
        try {
          await release(id);
          outstanding.delete(id);
        } catch (error) {
          failedRelease(id, error);
          errors.push(error);
        }
      }
      root = undefined;
      index = new MetadataIndex();
      missingInventory.clear();
      if (errors.length)
        throw new NativeJournalObservationError(
          `${retained.size} native checkpoint(s) remain retained after shutdown: ${[...retained].join(", ")}. ${String(errors[0])}`,
        );
    },
  };
}
