/** Concrete host-only protocol. No request accepts host paths, commands, caller-selected UIDs or mount authority. */
import { z } from "zod";

/** Worst-case JSON escaping of the longest accepted metadata path plus fixed identities. */
export const NATIVE_REQUEST_BYTES = 512 * 1024;

export const nativeCheckpointId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
/** One published entry in a view: a plain lowercase name that can never be a root identity or a hidden or relative entry. */
export const nativePoolName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._@+-]{0,127}$/)
  .refine((name) => !nativeCheckpointId.safeParse(name).success);
export const nativeManagerRequest = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("ready") }).strict(),
  z.object({ operation: z.literal("checkpoint"), id: nativeCheckpointId }).strict(),
  z.object({ operation: z.literal("release"), id: nativeCheckpointId }).strict(),
  z
    .object({ operation: z.literal("delta"), from: nativeCheckpointId, to: nativeCheckpointId })
    .strict(),
  z.object({ operation: z.literal("listRecovery"), after: nativeCheckpointId.nullable() }).strict(),
  z
    .object({
      operation: z.literal("prepareStage"),
      id: nativeCheckpointId,
      checkpointId: nativeCheckpointId,
      allowanceBytes: z.number().int().positive(),
    })
    .strict(),
  z.object({ operation: z.literal("attestStage"), id: nativeCheckpointId }).strict(),
  z.object({ operation: z.literal("inspectStage"), id: nativeCheckpointId }).strict(),
  z.object({ operation: z.literal("releaseStage"), id: nativeCheckpointId }).strict(),
  z
    .object({
      operation: z.literal("readCheckpoint"),
      id: nativeCheckpointId,
      action: z.enum(["file", "stat", "list"]),
      path: z
        .string()
        .max(65535)
        .refine(
          (path) =>
            !path.startsWith("/") &&
            !path.includes("\0") &&
            (!path ||
              (path.split("/").length <= 32768 &&
                path.split("/").every((part) => part && part !== "." && part !== ".."))),
        ),
      maximum: z.number().int().nonnegative(),
    })
    .strict()
    .refine(
      (request) =>
        request.action === "stat" ||
        (request.path.length <= 4096 && request.path.split("/").length <= 256),
    ),
  z
    .object({
      operation: z.literal("readStage"),
      id: nativeCheckpointId,
      action: z.enum(["file", "stat", "list"]),
      path: z
        .string()
        .max(65535)
        .refine(
          (path) =>
            !path.startsWith("/") &&
            !path.includes("\0") &&
            (!path ||
              (path.split("/").length <= 32768 &&
                path.split("/").every((part) => part && part !== "." && part !== ".."))),
        ),
      maximum: z.number().int().nonnegative(),
    })
    .strict()
    .refine(
      (request) =>
        request.action === "stat" ||
        (request.path.length <= 4096 && request.path.split("/").length <= 256),
    ),
  z.object({ operation: z.literal("cancelCheckpointRead"), id: nativeCheckpointId }).strict(),
  // Turn data trees (#2911): one app-owned directory per turn on the managed
  // volume, outside the live brain and every checkpoint. The manager alone
  // chooses its path and removes it; the allowance is its admission charge.
  z
    .object({
      operation: z.literal("prepareTurnTree"),
      id: nativeCheckpointId,
      allowanceBytes: z.number().int().positive(),
    })
    .strict(),
  z.object({ operation: z.literal("releaseTurnTree"), id: nativeCheckpointId }).strict(),
  // Reference pool (#2428). Identities are caller-generated UUIDs; the manager
  // alone chooses paths, qgroups and limits within its configured allowance.
  z.object({ operation: z.literal("poolStatus") }).strict(),
  // Read-only residual-growth status (#3515) over the same observation and owner charges.
  z.object({ operation: z.literal("poolGrowth") }).strict(),
  z
    .object({
      operation: z.literal("poolCreate"),
      id: nativeCheckpointId,
      purpose: z.enum(["source", "worktree", "staging"]),
      from: nativeCheckpointId.nullable(),
      allowanceBytes: z.number().int().positive(),
      permanentWithdrawal: z.literal(true).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("poolSeal"), id: nativeCheckpointId }).strict(),
  z.object({ operation: z.literal("poolRelease"), id: nativeCheckpointId }).strict(),
  z
    .object({ operation: z.literal("listPoolRecovery"), after: nativeCheckpointId.nullable() })
    .strict(),
  // Reference publication (#2429). A view is one caller-generated sharing
  // domain; the manager owns its directory and swaps one name atomically.
  z
    .object({
      operation: z.literal("poolPublish"),
      id: nativeCheckpointId,
      view: nativeCheckpointId,
      name: nativePoolName,
      expectedRoots: z.array(nativeCheckpointId.nullable()).min(1).max(2).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("poolUnpublish"),
      view: nativeCheckpointId,
      name: nativePoolName,
    })
    .strict(),
  // A view's directory, opened before its first publication so a worker can bind it (#2432).
  z.object({ operation: z.literal("poolView"), view: nativeCheckpointId }).strict(),
  z.object({ operation: z.literal("poolWithdraw"), id: nativeCheckpointId }).strict(),
  // Managed worktrees (#2430). A checkpoint is a read-only snapshot of one
  // writable worktree; deltas and fixed worker-UID reads stay inside one
  // worktree's checkpoints. An access directory is one caller-generated worker
  // generation; the manager alone moves a worktree root into or out of it.
  z
    .object({
      operation: z.literal("poolCheckpoint"),
      id: nativeCheckpointId,
      from: nativeCheckpointId,
    })
    .strict(),
  z
    .object({ operation: z.literal("poolDelta"), from: nativeCheckpointId, to: nativeCheckpointId })
    .strict(),
  z
    .object({
      operation: z.literal("poolReadCheckpoint"),
      id: nativeCheckpointId,
      action: z.enum(["file", "stat", "list"]),
      path: z
        .string()
        .max(65535)
        .refine(
          (path) =>
            !path.startsWith("/") &&
            !path.includes("\0") &&
            (!path ||
              (path.split("/").length <= 32768 &&
                path.split("/").every((part) => part && part !== "." && part !== ".."))),
        ),
      maximum: z.number().int().nonnegative(),
    })
    .strict()
    .refine(
      (request) =>
        request.action === "stat" ||
        (request.path.length <= 4096 && request.path.split("/").length <= 256),
    ),
  z.object({ operation: z.literal("poolAccessOpen"), access: nativeCheckpointId }).strict(),
  z
    .object({
      operation: z.literal("poolAccess"),
      id: nativeCheckpointId,
      access: nativeCheckpointId,
    })
    .strict(),
  z
    .object({
      operation: z.literal("poolPark"),
      id: nativeCheckpointId,
      expectedAccess: nativeCheckpointId.optional(),
    })
    .strict(),
  z.object({ operation: z.literal("poolAccessClose"), access: nativeCheckpointId }).strict(),
]);
export type NativeManagerRequest = z.infer<typeof nativeManagerRequest>;
export type NativeManagerErrorCode =
  | "unsupported"
  | "capacity"
  | "unavailable"
  | "unknown"
  | "released"
  | "invalid";
export class NativeBrainManagerError extends Error {
  constructor(
    readonly code: NativeManagerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NativeBrainManagerError";
  }
}
export interface NativeCheckpoint {
  id: string;
  /** Fixed live source identity; an app lease must remain bound across service restart. */
  sourceUuid: string;
  /** Host-created sealed root; never supplied by the requester. */
  path: string;
  fsid: string;
  rootId: string;
  /** Raw lowercase UUID as used by the native send parser. */
  uuid: string;
  /** Actual BTRFS_IOC_GET_SUBVOL_INFO ctransid, not otransid/"Gen at creation". */
  transaction: string;
  readOnly: true;
}
export interface NativeManagerReady {
  brainPath: string;
  brainUuid: string;
  brainRootId: string;
  /** Mandatory worker masks. A read-only bind does not prevent Unix socket connection. */
  privatePaths: string[];
  fsid: string;
  capacityBytes: number;
  availableBytes: number;
  recoveryReserveBytes: number;
  reserveAllocatedBytes: number;
  /** Historical unreadable receipts stay fenced and conservatively charged. */
  recovery?: {
    quarantinedIntents: number;
    stagingChargedBytes: number | null;
    stagingRefusal?: string;
    diagnosticsPath: string;
  };
}
export interface NativeRecoveryRecord {
  id: string;
  state: "creating" | "sealed" | "deleting" | "deleted";
  checkpoint?: NativeCheckpoint;
  kind?: "stage" | "tree";
  stage?: NativeStage;
  stageRequest?: { checkpointId: string; checkpointUuid: string; allowanceBytes: number };
  /** A turn data tree's admission charge (#2911). */
  treeRequest?: { allowanceBytes: number };
}
/**
 * A turn's data-tree directory on the managed volume (#2911): created by the
 * manager for the fixed app identity, outside the live brain and every
 * checkpoint, so a copy from a checkpoint into it can share the checkpoint's
 * extents. `allowanceBytes` stays charged against the volume until the
 * manager has removed the directory and observed the filesystem commit.
 */
export interface NativeTurnTree {
  id: string;
  /** Host-created directory; never supplied by the requester. */
  path: string;
  allowanceBytes: number;
}
export interface NativeStage {
  id: string;
  checkpointId: string;
  checkpointUuid: string;
  sourceUuid: string;
  path: string;
  namespacePid: number;
  namespaceStart: string;
  appUid: number;
  appGid: number;
  allowanceBytes: number;
  rootDevice: string;
  rootInode: string;
}
/**
 * One reference-pool root (#2428). `reserved` and `writable` hold their whole
 * allowance; `sealed`, `deleting` and `deleted` hold measured allocation until
 * an observation proves reclamation (`reclaimed`).
 */
export type NativePoolState =
  | "reserved"
  | "writable"
  | "sealed"
  | "deleting"
  | "deleted"
  | "reclaimed";
export interface NativePoolRootIdentity {
  /** Btrfs root id, UUID and creation generation; together they fence stale identities. */
  rootId: string;
  uuid: string;
  otransid: string;
}
export interface NativePoolRecord {
  id: string;
  /** Present only on opted-in source roots. Once true, publication is permanently refused. */
  publicationRevoked?: boolean;
  /** `checkpoint` (#2430): a read-only snapshot of one writable worktree, created only by `poolCheckpoint`. */
  purpose: "source" | "worktree" | "staging" | "checkpoint";
  /** Pool root this one was snapshotted from (sealed, or the writable worktree of a checkpoint), or null for an empty root. */
  from: string | null;
  allowanceBytes: number;
  state: NativePoolState;
  root: NativePoolRootIdentity | null;
  /** Host path of a live root; never accepted from a requester. */
  path: string | null;
  /** Last reconciled owner charge in bytes (simple-quota referenced plus reservations). */
  ownerBytes: number | null;
  /** Why a create ended without a root, or why deletion still awaits reclamation. */
  reason: string | null;
  /** Reference view (#2429) whose directory holds this sealed root once published, else null. */
  view: string | null;
  /** Access directory (#2430) whose worker generation currently holds this writable worktree, else null. */
  access: string | null;
}
/** Purposes a caller may admit with `poolCreate`; checkpoints come only from `poolCheckpoint`. */
export type NativePoolCreatePurpose = Exclude<NativePoolRecord["purpose"], "checkpoint">;
/** A sealed worktree checkpoint (#2430) with the native send identity its deltas are verified against. */
export interface NativePoolCheckpoint extends NativePoolRecord {
  purpose: "checkpoint";
  state: "sealed";
  /** Actual BTRFS_IOC_GET_SUBVOL_INFO ctransid of the read-only snapshot. */
  transaction: string;
  readOnly: true;
}
/** One open access directory (#2430): bound into its worker generation, never named by a requester as a path. */
export interface NativePoolAccess {
  access: string;
  path: string;
  roots: string[];
}
export interface NativePoolSpace {
  profile: "single" | "dup";
  diskUsed: number;
  diskTotal: number;
  bytesUsed: number;
  bytesReserved: number;
  bytesMayUse: number;
  bytesPinned: number;
}
export interface NativePoolStatus {
  qualified: boolean;
  /** Admission refusal; status and recovery stay usable while it is set. */
  refusal: { code: "unsupported" | "capacity" | "unknown" | "changing"; message: string } | null;
  fsid: string;
  limits: {
    combinedBytes: number;
    operationBytes: number;
    emergencyBytes: number;
    physicalFloorBytes: number;
    maxIdentities: number;
  };
  accounting: {
    basis: "btrfs-space-info-disk-used+simple-quota-owner";
    /** Filesystem generation and the stable double read the numbers came from. */
    observation: { generation: string; enableGeneration: string; reads: number };
    /** Unique physical allocation across data, metadata and system, profile replication included. */
    aggregateBytes: number;
    emergencyAllocatedBytes: number;
    /** aggregateBytes minus emergency allocation: the amount charged to the combined allowance. */
    chargedBytes: number;
    /** Owner-charged bytes summed across pool roots (logical, no profile replication). */
    ownerBytes: number;
    /** Physical allocation not attributed to any pool root: global trees, replication and private state. */
    globalBytes: number;
    spaces: { data: NativePoolSpace; metadata: NativePoolSpace; system: NativePoolSpace };
    /** Physical bytes still promised to reserved and writable roots, after their measured use. */
    pendingBytes: number;
    /** Physical bytes reserved per remaining owner-charged byte under the qualified profiles. */
    reservationFactor: { numerator: number; denominator: number };
    availableBytes: number;
  } | null;
  physical: {
    kind: "dedicated-device" | "sparse-loop";
    deviceBytes: number;
    backingAllocatedBytes: number | null;
    unbackedBytes: number;
    backingAvailableBytes: number | null;
    otherConsumersBytes: number | null;
    /** Backing free space left after the floor, this pool's unbacked bytes and other ledger entries. */
    headroomBytes: number | null;
  } | null;
  counts: Record<NativePoolState, number>;
  identities: number;
}
/**
 * One measured comparison of the residual-growth status (#3515). `basisBytes`
 * is the charge recorded when the chain's cold acquisition was sealed; null
 * means the accounting needed for it is missing, never that it is zero.
 */
export interface NativePoolGrowthComparison {
  id: string;
  /** Sealed source this root was snapshotted from. */
  from: string;
  /** Cold acquisition at the root of `from`'s chain: the one with no source. */
  cold: string | null;
  /** The root's owner charge; null when the accounting has no charge for it, never zero. */
  ownerBytes: number | null;
  basisBytes: number | null;
  /** `basisBytes` times the ratio threshold; null when the basis is unavailable. */
  thresholdBytes: number | null;
  state: "available" | "unavailable";
  flagged: boolean;
}
/** Retained sources published under one name (one repository and revision) across views. */
export interface NativePoolGrowthSources {
  name: string;
  /** `ownerBytes` is null when the accounting has no charge for that root, never zero. */
  roots: { id: string; view: string; ownerBytes: number | null }[];
  /** Summed charge; null when any root's charge is missing. */
  ownerBytes: number | null;
  flagged: boolean;
}
export interface NativePoolGrowthFlag {
  kind: "worktree" | "refresh" | "retained-sources";
  /** Root identity, or the publication name for retained sources. */
  subject: string;
  /** Measured charge; null only for a retained-sources count whose summed charge is unknown. */
  observedBytes: number | null;
  /** Byte threshold for a ratio flag; null for the count flag. */
  thresholdBytes: number | null;
  /** The ruled threshold: a ratio, or the retained-source count. */
  threshold: number;
  /** Retained-source count; null for a ratio flag. */
  observedCount: number | null;
}
/**
 * Read-only residual-growth status (#3515). It reports measured owner charges
 * and the ruled thresholds only: never forecast savings or freed capacity.
 */
export interface NativePoolGrowth {
  basis: "btrfs-space-info-disk-used+simple-quota-owner";
  state: "available" | "unavailable";
  /** Why the whole status is unavailable; comparisons and flags are then empty. */
  reason: string | null;
  generation: string | null;
  thresholds: { worktreeRatio: number; refreshRatio: number; retainedSources: number };
  worktrees: NativePoolGrowthComparison[];
  refreshes: NativePoolGrowthComparison[];
  sources: NativePoolGrowthSources[];
  flags: NativePoolGrowthFlag[];
  /** Comparisons and source groups left out to stay within the control bound, unflagged ones first. */
  omitted: number;
}
/** The privileged helper inspects only its bounded upper layer after the worker exits. */
export interface NativeStageChange {
  pathHex: string;
  kind: "entry" | "whiteout" | "opaque";
}
/** Control replies, intents and stage rows retain their independent 64 KiB bound. */
export const NATIVE_CONTROL_BYTES = 64 * 1024;
export const NATIVE_DATA_CHUNK_BYTES = 64 * 1024;
/** Transport work bounds, configurable; neither is a history/object/change quota. */
export const NATIVE_MANAGER_OPERATION_TIMEOUT_MS = 30_000;
export const NATIVE_MANAGER_MAX_DELTA_BYTES = 64 * 1024 * 1024;
/**
 * Kernel allowance of one worktree checkpoint (#2430). A read-only snapshot
 * owns only the tree blocks it allocates at creation; later copy-on-write by
 * the worktree is charged to the worktree.
 */
export const REFERENCE_POOL_CHECKPOINT_BYTES = 1024 * 1024;
/** Five-byte header: type (data=1, completion=2), unsigned big-endian payload length. */
export function nativeManagerFrame(type: 1 | 2, bytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + bytes.byteLength);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, bytes.byteLength);
  frame.set(bytes, 5);
  return frame;
}
