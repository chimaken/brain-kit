/** Explicit host-owned housekeeping; durable identities never imply exactly-once filesystem effects. */
import type { Database } from "bun:sqlite";
import { procedureCaller, registerWireError, type SqliteWriter } from "../db/write-worker.js";
import * as maintenanceWrites from "./maintenance-writes.js";
import { realpathSync } from "node:fs";
import type {
  StorageMaintenanceKind,
  StorageMaintenanceItem,
  StorageMaintenanceObservation,
  StorageMaintenanceReceipt,
  StorageMaintenanceRequest,
  StorageMaintenanceRow,
  StorageSnapshot,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  BrainMaintenanceError,
  BrainMaintenanceUnavailable,
  type BrainClient,
} from "../brain/client.js";
import type { HostBoundary } from "../brain/host-boundary.js";
import { processAlive, SELF } from "../brain/process-identity.js";
import { ScratchPruneSuspended, type ScratchPruner } from "../cron/scratch-prune.js";
import type { createInboxRuntime } from "../inbox/runtime.js";
import { StorageUnavailable, type StorageCoordinator } from "./coordinator.js";
import { STORAGE_MAINTENANCE_LIMITS } from "./maintenance-limits.js";

registerWireError(
  "StorageUnavailable",
  (error) =>
    new StorageUnavailable(error.fields.status as StorageUnavailable["status"], error.message),
);

const runningHere = new Map<string, number>();
const descriptors = [
  {
    id: "pack-git",
    label: "Pack Git objects",
    owner: "core",
    scope: ["git"],
    effect: "Pack local objects and refs; history and reflogs remain.",
  },
  {
    id: "prune-scratch",
    label: "Prune eligible scratch",
    owner: "core",
    scope: ["scratch"],
    effect: "Apply existing age/size policy; retained answer pins remain.",
  },
  {
    id: "cleanup-staging",
    label: "Settled share staging cleanup",
    owner: "inbox",
    scope: ["staging"],
    effect: "Clean only owner-approved settled staging; live work and recovery remain protected.",
  },
] as const;
const NOTES: Record<StorageMaintenanceKind, string> = {
  "pack-git":
    "Temporary worker/output space is admitted by its existing owner. Packing may hold old and new packs together; required bytes depend on the workload and are not reserved.",
  "prune-scratch":
    "Removes scratch files older than seven days, then the oldest until scratch is under 1,073,741,824 bytes; pinned answers are kept. Refreshing pins and the worker's temporary output need a little writable space, admitted by their existing owners; nothing is reserved.",
  "cleanup-staging":
    "Cleanup receipts and the operational database need writable capacity. Recovery is never discarded to make room.",
};
type Row = {
  id: string;
  principal_id: string;
  operation: StorageMaintenanceKind;
  state: StorageMaintenanceReceipt["state"];
  pid: number;
  pid_start: string;
  receipt: string;
};
const emptyOutcome = (): NonNullable<StorageMaintenanceReceipt["outcome"]> => ({
  items: [],
  truncated: false,
  removed: null,
  failed: null,
  deferred: null,
  packed: null,
  pinnedFiles: null,
  pinnedBytes: null,
  overageBytes: null,
  suspended: false,
});
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const path = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 16384 &&
  value.startsWith(".brain/scratch/") &&
  !value.split("/").some((part) => !part || part === "..") &&
  !value.includes("\0");
function scratchOutcome(raw: string): NonNullable<StorageMaintenanceReceipt["outcome"]> {
  const value = JSON.parse(raw);
  if (
    value.action !== "prune" ||
    !Array.isArray(value.removed) ||
    !Array.isArray(value.failed) ||
    !count(value.bytes) ||
    !count(value.files) ||
    !count(value.pinned?.files) ||
    !count(value.pinned?.bytes) ||
    !count(value.overageBytes) ||
    value.removed.some((item: { path?: unknown }) => !path(item.path)) ||
    value.failed.some((item: { path?: unknown }) => !path(item.path))
  )
    throw Error("scratch_report_unavailable");
  const items: StorageMaintenanceItem[] = [
    ...value.removed.map((item: { path: string }) => ({
      id: item.path,
      state: "cleaned" as const,
      reason: null,
    })),
    ...value.failed.map((item: { path: string }) => ({
      id: item.path,
      state: "failed" as const,
      reason: "owner_removal_failed",
    })),
  ];
  return {
    ...emptyOutcome(),
    removed: value.removed.length,
    failed: value.failed.length,
    pinnedFiles: value.pinned.files,
    pinnedBytes: value.pinned.bytes,
    overageBytes: value.overageBytes,
    suspended: !!value.pinError,
    items: items.slice(0, 200),
    truncated: items.length > 200,
  };
}
export function storageObservation(
  snapshot: StorageSnapshot | null,
  scope: readonly string[],
): StorageMaintenanceObservation | null {
  if (!snapshot) return null;
  const stores = snapshot.roots
    .filter((root) => scope.includes(root.category))
    .map((root) => ({
      ...root,
      label: root.label.slice(0, 80),
      reason: root.reason?.slice(0, 160) ?? null,
    }));
  const ids = new Set(stores.map((root) => root.id));
  return {
    observedAt: snapshot.observedAt,
    coverage: stores.length
      ? stores.every((root) => root.coverage === "complete")
        ? "complete"
        : "partial"
      : "unknown",
    basis: snapshot.basis,
    stores,
    capacities: snapshot.capacities
      .filter((capacity) => capacity.rootIds.some((id) => ids.has(id)))
      .map((capacity) => ({ ...capacity, reason: capacity.reason?.slice(0, 160) ?? null })),
    attribution: "concurrent-writers-possible",
  };
}
function storageMaintenance(
  db: Database,
  options: {
    writer?: SqliteWriter;
    brainPath: string;
    storage: StorageCoordinator;
    brain: Pick<BrainClient, "storagePack">;
    scratch: ScratchPruner;
    inbox: Pick<ReturnType<typeof createInboxRuntime>, "cleanup">;
    boundary: Pick<HostBoundary, "status">;
    authorized(principal: string): boolean;
  },
) {
  const brain = realpathSync(options.brainPath),
    active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  let closed = false;
  function retainRunning(id: string) {
    const key = `${brain}:${id}`;
    runningHere.set(key, (runningHere.get(key) ?? 0) + 1);
    return () => {
      const count = runningHere.get(key)!;
      if (count === 1) runningHere.delete(key);
      else runningHere.set(key, count - 1);
    };
  }
  const authorize = (principal: string) => {
    if (!options.authorized(principal))
      throw new StorageUnavailable(403, "Storage maintenance requires current human-owner access.");
  };
  const available = (kind: StorageMaintenanceKind) =>
    kind === "cleanup-staging"
      ? !!options.inbox.cleanup
      : options.boundary.status().hostExecution === "worker" &&
        options.boundary.status().available &&
        (kind !== "pack-git" || !!options.brain.storagePack);
  // A row's headroom is its static disclosure. Only a pack-git receipt carries
  // a figure: core's conservative preflight need, reported by that run.
  const headroom = (kind: StorageMaintenanceKind): StorageMaintenanceReceipt["headroom"] => ({
    requiredBytes: null,
    packingRequiredBytes: null,
    reservation: false,
    note: NOTES[kind],
  });
  const select = (id: string) =>
    db
      .query("SELECT * FROM storage_maintenance_operations WHERE id=? AND brain=?")
      .get(id, brain) as Row | null;
  const procedures = maintenanceWrites.setup(db, { brain, self: SELF }, options.authorized);
  const call = options.writer
    ? procedureCaller(db, maintenanceWrites, { brain, self: SELF }, options.writer)
    : null;
  // Inline callers keep synchronous returns and throws; hosted callers continue
  // only after each receipt commits.
  function after<T, R>(value: T | Promise<T>, next: (value: T) => R): R | Promise<Awaited<R>> {
    return value instanceof Promise ? (value.then(next) as Promise<Awaited<R>>) : next(value);
  }
  function write(receipt: StorageMaintenanceReceipt, strict = false) {
    if (!call) {
      procedures.write(receipt, strict);
      return;
    }
    return call("write", receipt, strict).then((outcome) => {
      // encoded() trims the same in-memory outcome as inline writes did,
      // including the shallow copy used for the intermediate running receipt.
      if (receipt.outcome && outcome) Object.assign(receipt.outcome, outcome);
    });
  }
  function reconciled(row: Row): StorageMaintenanceReceipt | Promise<StorageMaintenanceReceipt> {
    const receipt = JSON.parse(row.receipt) as StorageMaintenanceReceipt;
    // Receipts recorded before #4540 carry no figure; an absent one is unknown.
    // A note describes the kind, not the run, so other kinds read their own
    // (earlier receipts stored the packing note on every non-staging kind).
    receipt.headroom = {
      ...receipt.headroom,
      packingRequiredBytes: count(receipt.headroom?.packingRequiredBytes)
        ? receipt.headroom.packingRequiredBytes
        : null,
      ...(receipt.operation !== "pack-git" && receipt.operation in NOTES
        ? { note: NOTES[receipt.operation] }
        : {}),
    };
    if (
      ["waiting", "running"].includes(row.state) &&
      (!processAlive(row.pid, row.pid_start) ||
        (row.pid === SELF.pid &&
          row.pid_start === SELF.start &&
          !runningHere.has(`${brain}:${row.id}`)))
    ) {
      receipt.state = row.state === "waiting" ? "refused" : "unknown";
      receipt.reason =
        row.state === "waiting" ? "interrupted_before_owner" : "interrupted_owner_outcome_unknown";
      receipt.completedAt = Date.now();
      // Inbox owns replay of its existing durable cleanup work. This request never re-dispatches it.
      if (row.operation === "cleanup-staging")
        for (const item of receipt.outcome?.items ?? []) {
          const owner = db.query("SELECT status FROM inbox_items WHERE id=?").get(item.id) as {
            status: string;
          } | null;
          if (item.state === "running" && owner?.status === "done") item.state = "cleaned";
        }
      try {
        const pending = write(receipt);
        if (pending instanceof Promise)
          return pending.then(
            () => receipt,
            () => receipt,
          );
      } catch {
        /* Existing durable intent remains; readback still describes uncertainty. */
      }
    }
    return receipt;
  }
  function recover() {
    const pending = (
      db
        .query(
          "SELECT * FROM storage_maintenance_operations WHERE brain=? AND state IN ('waiting','running')",
        )
        .all(brain) as Row[]
    ).map(reconciled);
    if (call) return Promise.all(pending).then(() => {});
  }
  function receipt(principal: string, id: string) {
    authorize(principal);
    const row = select(id);
    if (!row || row.principal_id !== principal)
      throw new StorageUnavailable(404, "Maintenance receipt unavailable.");
    return reconciled(row);
  }
  async function execute(
    principal: string,
    result: StorageMaintenanceReceipt,
    controller: AbortController,
  ) {
    let ownerStarted = false;
    const assertAuthorized = () => {
      controller.signal.throwIfAborted();
      authorize(principal);
    };
    const timer = setTimeout(() => controller.abort(), STORAGE_MAINTENANCE_LIMITS.milliseconds);
    const revocation = setInterval(() => {
      try {
        if (
          !options.authorized(principal) ||
          (
            db
              .query("SELECT cancel_requested FROM storage_maintenance_operations WHERE id=?")
              .get(result.id) as { cancel_requested: number } | null
          )?.cancel_requested
        )
          controller.abort();
      } catch {
        controller.abort();
      }
    }, 100);
    revocation.unref?.();
    try {
      assertAuthorized();
      if (!available(result.operation)) {
        result.state = "refused";
        result.reason = "owner_unavailable";
        return;
      }
      result.before = storageObservation(
        await options.storage.measure(principal, controller.signal),
        result.scope,
      );
      assertAuthorized();
      if (
        result.operation === "pack-git" &&
        result.before?.capacities.some((value) => value.available === 0)
      ) {
        result.state = "refused";
        result.reason = "no_space";
        return;
      }
      result.state = "running";
      result.startedAt = Date.now();
      result.outcome = emptyOutcome();
      const intent = write(result);
      if (intent instanceof Promise) {
        await intent;
        assertAuthorized();
      }
      ownerStarted = true;
      if (result.operation === "pack-git") {
        const value = (await options.brain.storagePack!({
          signal: controller.signal,
          assertAuthorized,
          bounded: true,
        })) as {
          schema_version?: number;
          action?: string;
          state?: string;
          packed?: unknown;
          reason?: string;
          headroom?: { packingRequiredBytes?: unknown } | null;
        };
        if (
          value.schema_version !== 1 ||
          value.action !== "pack" ||
          !["complete", "partial", "refused"].includes(value.state ?? "") ||
          (value.packed !== null && !count(value.packed))
        )
          throw Error("packing_report_unavailable");
        result.outcome.packed = value.packed as number | null;
        // Core's figure passes through unchanged; a missing or malformed one stays unknown, never 0.
        const required = value.headroom?.packingRequiredBytes;
        result.headroom = {
          ...result.headroom,
          packingRequiredBytes: count(required) ? required : null,
        };
        result.state = value.state as "complete" | "partial" | "refused";
        result.reason =
          value.reason === "no_space"
            ? "no_space"
            : result.state === "complete"
              ? null
              : "git_maintenance_incomplete";
        // The existing core owner reports its worker result. It does not identify
        // a host mount or distinguish byte/inode exhaustion, so neither do we.
        if (value.reason === "no_space" || value.state === "complete")
          options.storage.ownerWrite(
            "unavailable:Native checkpoints and output",
            "git-packing",
            "unknown",
            value.reason === "no_space" ? "no-space" : "success",
          );
      } else if (result.operation === "prune-scratch") {
        let raw: string;
        try {
          raw = await options.scratch.run({
            signal: controller.signal,
            assertAuthorized,
            bounded: true,
          });
        } catch (error) {
          if (!(error instanceof BrainMaintenanceError) || error.exitCode !== 2) throw error;
          raw = error.stdout;
        }
        result.outcome = scratchOutcome(raw);
        result.state = result.outcome.suspended
          ? result.outcome.removed
            ? "partial"
            : "refused"
          : result.outcome.failed
            ? "partial"
            : "complete";
        result.reason = result.outcome.suspended
          ? "pins_unavailable"
          : result.outcome.overageBytes
            ? "pinned_overage"
            : result.outcome.failed
              ? "owner_removal_failed"
              : null;
      } else {
        const value = await options.inbox.cleanup!({
          signal: controller.signal,
          assertAuthorized,
          onItem(item) {
            const previous = result.outcome!.items.find((value) => value.id === item.id);
            if (previous) Object.assign(previous, item);
            else result.outcome!.items.push(item);
            return write(result, true); // Item intent is durable before the owner removes its staging.
          },
        });
        result.outcome = {
          ...emptyOutcome(),
          items: value.items,
          removed: value.cleaned,
          failed: value.failed,
          deferred: value.deferred,
          truncated: value.truncated,
        };
        result.state = value.cancelled
          ? value.cleaned
            ? "partial"
            : "cancelled"
          : value.failed
            ? "partial"
            : "complete";
        result.reason = value.cancelled
          ? "cancelled"
          : value.failed
            ? "cleanup_incomplete"
            : value.deferred
              ? "live_or_unsettled_items_retained"
              : null;
      }
    } catch (error) {
      result.state =
        error instanceof BrainMaintenanceUnavailable || error instanceof ScratchPruneSuspended
          ? "refused"
          : ownerStarted
            ? "unknown"
            : controller.signal.aborted
              ? "cancelled"
              : "refused";
      result.reason =
        error instanceof ScratchPruneSuspended
          ? "pins_refresh_incomplete"
          : error instanceof BrainMaintenanceUnavailable
            ? error.reason
            : ownerStarted
              ? "owner_outcome_unknown"
              : controller.signal.aborted
                ? "cancelled_or_revoked"
                : "owner_unavailable";
      if (error instanceof ScratchPruneSuspended && result.outcome) result.outcome.suspended = true;
    } finally {
      clearTimeout(timer);
      clearInterval(revocation);
      try {
        await write(ownerStarted ? { ...result, state: "running" } : result);
      } catch {
        /* Retain the previously committed intent. */
      }
      // A cancelled write can still have committed effects. Its fresh observation is independent.
      if (result.startedAt && options.authorized(principal) && !closed) {
        const after = new AbortController(),
          deadline = setTimeout(() => after.abort(), 36_000);
        try {
          result.after = storageObservation(
            await options.storage.measure(principal, after.signal),
            result.scope,
          );
        } catch {
          result.after = null;
        } finally {
          clearTimeout(deadline);
        }
      }
      result.completedAt = Date.now();
      try {
        await write(result);
      } catch {
        /* Preserve running intent; readback reconciles to unknown, never retries. */
      }
    }
  }
  const api = {
    list(principal: string) {
      authorize(principal);
      return after(recover(), () => {
        const operations = descriptors.map((value) => {
          const latest = db
            .query(
              "SELECT * FROM storage_maintenance_operations WHERE brain=? AND principal_id=? AND operation=? ORDER BY requested_at DESC,rowid DESC LIMIT 1",
            )
            .get(brain, principal, value.id) as Row | null;
          return after(latest ? reconciled(latest) : null, (latest) => ({
            ...value,
            scope: [...value.scope],
            available: available(value.id),
            reason: available(value.id) ? null : "owner_unavailable",
            headroom: headroom(value.id),
            latest,
          }));
        });
        return after(
          call ? Promise.all(operations) : (operations as StorageMaintenanceRow[]),
          (operations) => ({ limits: STORAGE_MAINTENANCE_LIMITS, operations }),
        );
      });
    },
    start(principal: string, request: StorageMaintenanceRequest) {
      authorize(principal);
      if (closed) throw new StorageUnavailable(503, "Maintenance is shutting down.");
      if (
        !/^[a-zA-Z0-9_-]{16,96}$/.test(request.id) ||
        !descriptors.some((value) => value.id === request.operation)
      )
        throw new StorageUnavailable(400, "Invalid maintenance operation.");
      return after(recover(), () => {
        const existing = select(request.id);
        if (existing) {
          if (existing.principal_id !== principal || existing.operation !== request.operation)
            throw new StorageUnavailable(409, "Operation identity belongs to another request.");
          return reconciled(existing);
        }
        const descriptor = descriptors.find((value) => value.id === request.operation)!;
        const result: StorageMaintenanceReceipt = {
          id: request.id,
          operation: request.operation,
          owner: descriptor.owner,
          scope: [...descriptor.scope],
          requestedAt: Date.now(),
          startedAt: null,
          completedAt: null,
          state: "waiting",
          reason: null,
          headroom: headroom(request.operation),
          before: null,
          after: null,
          outcome: null,
        };
        // A reader on this process must not reconcile an insert awaiting its reply
        // as an interrupted operation. Remove this marker if admission fails.
        const releaseRunning = retainRunning(result.id);
        let inserted: void | Promise<void>;
        try {
          inserted = call ? call("start", principal, result) : procedures.start(principal, result);
        } catch (error) {
          releaseRunning();
          throw error;
        }
        if (inserted instanceof Promise)
          inserted = inserted.catch((error) => {
            releaseRunning();
            throw error;
          });
        return after(inserted, () => {
          const controller = new AbortController();
          if (closed) controller.abort();
          const pending = Promise.resolve()
            .then(() => execute(principal, result, controller))
            .finally(() => {
              active.delete(result.id);
              releaseRunning();
            });
          active.set(result.id, { controller, promise: pending });
          return receipt(principal, result.id);
        });
      });
    },
    receipt,
    cancel(principal: string, id: string) {
      return after(receipt(principal, id), (result) => {
        const pending = ["waiting", "running"].includes(result.state)
          ? call
            ? call("cancel", principal, id)
            : procedures.cancel(principal, id)
          : undefined;
        return after(pending, () => {
          active.get(id)?.controller.abort();
          return result;
        });
      });
    },
    async idle() {
      await Promise.allSettled([...active.values()].map((value) => value.promise));
    },
    async close() {
      closed = true;
      for (const value of active.values()) value.controller.abort();
      await Promise.allSettled([...active.values()].map((value) => value.promise));
    },
  };
  // Serialize route admission/readback across asynchronous commits. The owner
  // itself runs outside this queue, and every read waits for submitted writes.
  let pending = Promise.resolve();
  const ordered =
    <A extends unknown[], R>(work: (...args: A) => R) =>
    (...args: A): R | Promise<Awaited<R>> => {
      if (!call) return work(...args);
      const result = pending.then(async () => {
        await options.writer!.idle();
        return work(...args);
      });
      pending = result.then(
        () => {},
        () => {},
      );
      return result as Promise<Awaited<R>>;
    };
  return {
    ...api,
    list: ordered(api.list),
    start: ordered(api.start),
    receipt: ordered(api.receipt),
    cancel: ordered(api.cancel),
    async idle() {
      if (call) await pending;
      await api.idle();
    },
    async close() {
      closed = true;
      if (call) await pending;
      await api.close();
    },
  };
}
type MaintenanceOptions = Parameters<typeof storageMaintenance>[1];
export type StorageMaintenance = ReturnType<typeof storageMaintenance>;
type InlineMaintenance = Omit<StorageMaintenance, "list" | "start" | "receipt" | "cancel"> & {
  [K in "list" | "start" | "receipt" | "cancel"]: (
    ...args: Parameters<StorageMaintenance[K]>
  ) => Awaited<ReturnType<StorageMaintenance[K]>>;
};
export function createStorageMaintenance(
  db: Database,
  options: MaintenanceOptions & { writer?: undefined },
): InlineMaintenance;
export function createStorageMaintenance(
  db: Database,
  options: MaintenanceOptions,
): StorageMaintenance;
export function createStorageMaintenance(
  db: Database,
  options: MaintenanceOptions,
): StorageMaintenance {
  return storageMaintenance(db, options);
}
