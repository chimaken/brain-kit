/** Native immutable execution views, acquired before synchronous worker spawn. */
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NativeCheckpoint } from "./native-brain-manager-protocol.js";
import type { createNativeBrainManagerClient } from "./native-brain-manager-client.js";

export interface WorkerStartupStorage {
  readonly root: string;
  retain(): void;
  release(): void | Promise<void>;
  readonly cleanupPid?: number;
}

export interface WorkerStartupView {
  readonly brain: string;
  readonly root: string;
  readonly storage: WorkerStartupStorage;
  /** Drop this reference. The final reference awaits native deletion; failures retain broker recovery intent. */
  cleanup(): void | Promise<void>;
}

type NativeClient = ReturnType<typeof createNativeBrainManagerClient>;
type NativeViewManager = Pick<NativeClient, "checkpoint" | "release"> &
  Partial<
    Pick<
      NativeClient,
      "prepareStage" | "inspectStage" | "releaseStage" | "prepareTurnTree" | "releaseTurnTree"
    >
  >;
const nativeInputs = new WeakMap<
  WorkerStartupView,
  { checkpoint: NativeCheckpoint; manager: NativeViewManager }
>();
/** Trusted acquisition metadata; no request-supplied manager or checkpoint is accepted. */
export function nativeWorkerStartupInput(view: WorkerStartupView) {
  if (releasedViews.has(view)) throw new Error("native startup checkpoint owner is closed");
  const input = nativeInputs.get(view);
  if (!input?.manager.prepareStage || !input.manager.inspectStage || !input.manager.releaseStage)
    throw new Error(
      "Native output requires a manager-acquired immutable startup view and configured stage operations.",
    );
  return input as { checkpoint: NativeCheckpoint; manager: NativeClient };
}
const releasedViews = new WeakSet<WorkerStartupView>();
/**
 * Whether the configured native manager acquired this live view with its stage
 * operations: the managed native storage the turn egress relay requires.
 */
export function isManagedWorkerStartupView(view: WorkerStartupView | undefined): boolean {
  if (!view || releasedViews.has(view)) return false;
  const input = nativeInputs.get(view);
  return Boolean(
    input?.manager.prepareStage && input.manager.inspectStage && input.manager.releaseStage,
  );
}
/**
 * The manager that acquired a live managed view, for placing the turn's data
 * tree on the same volume (#2911); undefined for an unmanaged view. A managed
 * view whose manager cannot place one is refused, never given a full copy.
 */
export function nativeTurnTreeManager(
  view: WorkerStartupView,
): Pick<NativeClient, "prepareTurnTree" | "releaseTurnTree"> | undefined {
  // Read the acquisition itself: only a view the manager acquired has one.
  const manager = releasedViews.has(view) ? undefined : nativeInputs.get(view)?.manager;
  if (!manager?.prepareStage || !manager.inspectStage || !manager.releaseStage) return undefined;
  if (!manager.prepareTurnTree || !manager.releaseTurnTree)
    throw new Error(
      "The native manager that acquired this startup view cannot place a turn data tree on the managed volume; no full-copy fallback runs.",
    );
  return manager as Pick<NativeClient, "prepareTurnTree" | "releaseTurnTree">;
}
/** Why a governed or strict turn whose startup view is not on managed native storage is refused (#3314). */
export const UNMANAGED_TURN_STORAGE =
  "Governed and strict turns need a startup view the native manager acquired on managed native storage, where the turn egress relay runs; this turn's view is not one, so it is refused.";
/**
 * Refuse a governed or strict turn's view unless it is managed: every such turn
 * runs on the turn egress proxy and the host inference relay, and none runs
 * without them (#1665, #3314).
 */
export function assertManagedTurnStartupView(view: WorkerStartupView | undefined): void {
  if (!isManagedWorkerStartupView(view)) throw new Error(UNMANAGED_TURN_STORAGE);
}
const nativeRoots = new Set<string>();
const nativeBrains = new Map<
  string,
  { dev: bigint; ino: bigint; fsid: string; sourceUuid: string }
>();

/** Private acquisition attestation, never an exemption for an arbitrary Btrfs directory. */
export function hasNativeBrainBoundary(brain: string): boolean {
  const owned = nativeBrains.get(brain);
  if (!owned) return false;
  try {
    const current = lstatSync(brain, { bigint: true });
    // Btrfs roots reserve inode 256 and getattr supplies the root's unique anon_dev.
    if (
      current.isDirectory() &&
      current.ino === 256n &&
      current.ino === owned.ino &&
      current.dev === owned.dev &&
      statfsSync(brain).type === 0x9123683e
    )
      return true;
  } catch {
    /* A missing/replaced/unreadable root loses its attestation. */
  }
  nativeBrains.delete(brain);
  return false;
}

/**
 * Whether the brain has the managed native storage shape: a Btrfs subvolume
 * root named `brain`. For status only; a turn relies on its acquired view.
 */
export function hasManagedNativeStorage(brainPath: string): boolean {
  try {
    const brain = realpathSync(brainPath),
      info = lstatSync(brain, { bigint: true });
    return (
      brain === join(dirname(brain), "brain") &&
      info.isDirectory() &&
      info.ino === 256n &&
      statfsSync(brain).type === 0x9123683e
    );
  } catch {
    return false;
  }
}

/** Output staging accepts only a checkpoint whose native owner is still held. */
export function isNativeWorkerStartupRoot(root: string): boolean {
  return nativeRoots.has(root);
}

/** Synchronous callers must receive a view acquired by their trusted async host context. */
export function createWorkerStartupView(
  _brain: string,
  _options: { omitGit?: boolean; storage?: WorkerStartupStorage } = {},
): never {
  throw new Error(
    "Immutable worker inputs require an asynchronously prepared native managed-storage checkpoint; full-copy startup fallback is unavailable. Prepare and pass startupView before spawning.",
  );
}

/** A separate reference for one execution consumer; the supplied owner keeps its reference. */
export function retainWorkerStartupView(view: WorkerStartupView): WorkerStartupView {
  if (releasedViews.has(view)) throw new Error("native startup checkpoint owner is closed");
  view.storage.retain();
  let released = false,
    completion: Promise<void> | undefined;
  const retained: WorkerStartupView = {
    ...view,
    cleanup() {
      if (!released) {
        released = true;
        releasedViews.add(retained);
      }
      return (completion ??= Promise.resolve(view.storage.release()).catch((error: unknown) => {
        completion = undefined;
        throw error;
      }));
    },
  };
  const native = nativeInputs.get(view);
  if (native) nativeInputs.set(retained, native);
  return retained;
}

/**
 * Acquire a complete RO view from the one configured trusted manager. No discovery,
 * filesystem scan, byte-copy fallback or repository execution occurs here.
 * The owner keeps this view only for the approved turn/maintenance input lifetime.
 * Give each worker retainWorkerStartupView(view), await its exited promise, then
 * await the owner's cleanup. A lost RPC releases/reconciles the same identity.
 */
export async function prepareNativeWorkerStartupView(
  brainPath: string,
  manager: NativeViewManager,
  signal?: AbortSignal,
): Promise<WorkerStartupView> {
  signal?.throwIfAborted();
  const brain = realpathSync(brainPath),
    id = randomUUID();
  if (statfsSync(brain).type !== 0x9123683e || brain !== join(dirname(brain), "brain")) {
    throw new Error(
      "Immutable worker inputs require the configured native Btrfs managed brain; full-copy fallback is unavailable.",
    );
  }
  const expected = join(dirname(brain), ".brain-native", "checkpoints", id);
  const sourceIdentity = lstatSync(brain, { bigint: true });
  let checkpoint: NativeCheckpoint;
  try {
    checkpoint = await manager.checkpoint(id, signal);
    signal?.throwIfAborted();
    if (
      checkpoint.id !== id ||
      checkpoint.path !== expected ||
      checkpoint.readOnly !== true ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(checkpoint.fsid) ||
      !/^[0-9a-f]{32}$/.test(checkpoint.sourceUuid) ||
      !/^[0-9a-f]{32}$/.test(checkpoint.uuid) ||
      !/^[1-9][0-9]*$/.test(checkpoint.rootId) ||
      !/^[1-9][0-9]*$/.test(checkpoint.transaction) ||
      !lstatSync(expected).isDirectory() ||
      statfsSync(expected).type !== 0x9123683e
    ) {
      throw new Error(
        "Native manager did not return the expected complete immutable checkpoint identity.",
      );
    }
    const current = lstatSync(brain, { bigint: true });
    if (current.dev !== sourceIdentity.dev || current.ino !== sourceIdentity.ino)
      throw new Error("The managed brain root changed while preparing its immutable checkpoint.");
    if (current.isDirectory() && current.ino === 256n) {
      // The fixed manager qualified the whole live subvolume before snapshotting.
      // This boundary outlives the checkpoint; no descriptor or snapshot is retained.
      nativeBrains.set(brain, {
        dev: current.dev,
        ino: current.ino,
        fsid: checkpoint.fsid,
        sourceUuid: checkpoint.sourceUuid,
      });
    }
  } catch (error) {
    // Never use an aborted signal for ownership cleanup. Same-ID operations are
    // serialized by the broker, including a checkpoint whose reply was lost.
    try {
      await manager.release(id);
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        `Native startup checkpoint ${id} has an unknown outcome; reconcile its durable manager intent.`,
      );
    }
    throw error;
  }
  let refs = 0,
    closing = false,
    deletion: Promise<void> | undefined;
  nativeRoots.add(expected);
  const storage: WorkerStartupStorage = {
    root: expected,
    retain() {
      if (closing) throw new Error("native startup checkpoint is closed");
      refs++;
    },
    release() {
      if (!closing) {
        if (--refs > 0) return;
        closing = true;
        nativeRoots.delete(expected);
      }
      // A refused deletion retries the same identity without dropping a
      // second reference or admitting another consumer of this closed view.
      return (deletion ??= manager
        .release(id)
        .then(() => {})
        .catch((error: unknown) => {
          deletion = undefined;
          throw error;
        }));
    },
  };
  const owner: WorkerStartupView = { brain, root: expected, storage, cleanup() {} };
  nativeInputs.set(owner, { checkpoint, manager });
  return retainWorkerStartupView(owner);
}
