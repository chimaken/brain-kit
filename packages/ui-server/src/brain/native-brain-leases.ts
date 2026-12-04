/** Concrete native-root ownership across app/cron crashes, separate from UI database creation. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  NativeBrainManagerError,
  REFERENCE_POOL_CHECKPOINT_BYTES,
  type createNativeBrainManagerClient,
  type NativePoolRecord,
} from "@schlessera/brain-host-runtime/internal";
import { processAlive, SELF } from "./writer-gate.js";
import { openSqliteWriter, type SqliteWriter } from "../db/write-worker.js";
import * as nativeLeaseStore from "./native-lease-store.js";

type Client = ReturnType<typeof createNativeBrainManagerClient>;
type PoolLease = {
  id: string;
  purpose: "source" | "worktree" | "staging" | "checkpoint";
  from_id: string | null;
  allowance: number;
  state: "creating" | "held" | "releasing";
};
type Lease = {
  id: string;
  kind: "checkpoint" | "stage" | "tree";
  checkpoint_uuid: string | null;
  stage_lower_id: string | null;
  stage_allowance: number | null;
  owner_pid: number;
  owner_start: string;
  owner_generation: string;
  owner_boot: string;
  owner_pid_namespace: string;
  state: "creating" | "sealed" | "deleting";
};

export async function createNativeBrainLeaseManager(
  raw: Client,
  options: {
    statePath: string;
    brainPath: string;
    fsid: string;
    brainUuid: string;
  },
): Promise<{
  client: Client;
  /** Concrete SQLite owner observed by app shutdown; close() retains its cleanup ownership. */
  readonly writer: SqliteWriter;
  /** Reference pool roots are durable app state: dead-owner recovery never deletes them. */
  recoverDeadOwners(): Promise<{
    released: string[];
    retainedLive: number;
    retainedUnverifiable: number;
    unknown: string[];
    retainedPool: number;
  }>;
  close(): Promise<void>;
}> {
  if (
    !isAbsolute(options.statePath) ||
    options.statePath.includes("\0") ||
    options.statePath.split("/").includes("..")
  )
    throw Error("Native root leases require one fixed absolute persistent state path.");
  const brain = realpathSync(options.brainPath),
    parent = dirname(options.statePath);
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    pidNamespace = String(statSync("/proc/self/ns/pid", { bigint: true }).ino);
  // NSpid starts at the mounted procfs PID view. An ancestor's procfs would
  // make processAlive(pid,start) inspect a different task with the same number.
  const procIds = /^NSpid:\s*([^\n]+)$/m
    .exec(readFileSync("/proc/self/status", "utf8"))?.[1]
    ?.trim()
    .split(/\s+/);
  if (procIds?.length !== 1 || procIds[0] !== String(process.pid))
    throw Error(
      "Native lease recovery requires procfs mounted for this process's own PID namespace.",
    );
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(boot) ||
    !SELF.start ||
    !/^[1-9][0-9]*$/.test(pidNamespace)
  )
    throw Error("Native lease recovery requires verified Linux boot and PID-namespace identities.");
  if (isWithin(brain, options.statePath))
    throw Error("Native root lease state must remain outside the brain.");
  let ancestor = parent;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const futureParent = join(realpathSync(ancestor), relative(ancestor, parent));
  if (isWithin(brain, futureParent))
    throw Error(
      "Native root lease state is redirected into the brain; no directory may be created there.",
    );
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentInfo = lstatSync(parent),
    actualParent = realpathSync(parent);
  if (
    isWithin(brain, actualParent) ||
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    (parentInfo.mode & 0o022) !== 0 ||
    ![0, process.geteuid!()].includes(parentInfo.uid)
  )
    throw Error("Native root leases require a protected app-state directory outside the brain.");
  if (!existsSync(options.statePath)) {
    const fd = openSync(
      options.statePath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(fd);
  }
  const info = lstatSync(options.statePath);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.uid !== process.geteuid!() ||
    info.mode & 0o077
  )
    throw Error("Native root lease state must be one protected app-owned file.");
  const db = new Database(options.statePath);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    if (
      (db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode !== "wal" ||
      (db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous !== 2
    )
      throw Error(
        "Native lease state requires durable SQLite WAL/FULL mode before any manager request.",
      );
    db.exec(`CREATE TABLE IF NOT EXISTS native_lease_store (id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,brain TEXT NOT NULL,fsid TEXT NOT NULL,brain_uuid TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_pool_leases (id TEXT PRIMARY KEY,purpose TEXT NOT NULL CHECK(purpose IN ('source','worktree','staging','checkpoint')),from_id TEXT,allowance INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('creating','held','releasing')));
      CREATE TABLE IF NOT EXISTS native_root_leases (id TEXT PRIMARY KEY,owner_pid INTEGER NOT NULL,owner_start TEXT NOT NULL,owner_generation TEXT NOT NULL,owner_boot TEXT NOT NULL,owner_pid_namespace TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('creating','sealed','deleting')),kind TEXT NOT NULL DEFAULT 'checkpoint' CHECK(kind IN ('checkpoint','stage','tree')),checkpoint_uuid TEXT,stage_lower_id TEXT,stage_allowance INTEGER);`);
    // Pool leases recorded before worktree checkpoints (#2430) keep every row; only the purpose check widens.
    if (
      !(
        db
          .query("SELECT sql FROM sqlite_master WHERE type='table' AND name='native_pool_leases'")
          .get() as { sql: string }
      ).sql.includes("'checkpoint'")
    )
      db.transaction(() =>
        db.exec(`ALTER TABLE native_pool_leases RENAME TO native_pool_leases_v1;
        CREATE TABLE native_pool_leases (id TEXT PRIMARY KEY,purpose TEXT NOT NULL CHECK(purpose IN ('source','worktree','staging','checkpoint')),from_id TEXT,allowance INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('creating','held','releasing')));
        INSERT INTO native_pool_leases SELECT id,purpose,from_id,allowance,state FROM native_pool_leases_v1;
        DROP TABLE native_pool_leases_v1;`),
      ).immediate();
    // Earlier records in this same new feature are checkpoint leases.
    if (
      !(db.query("PRAGMA table_info(native_root_leases)").all() as { name: string }[]).some(
        (column) => column.name === "kind",
      )
    )
      db.exec(
        "ALTER TABLE native_root_leases ADD COLUMN kind TEXT NOT NULL DEFAULT 'checkpoint' CHECK(kind IN ('checkpoint','stage'))",
      );
    for (const [name, type] of [
      ["checkpoint_uuid", "TEXT"],
      ["stage_lower_id", "TEXT"],
      ["stage_allowance", "INTEGER"],
    ] as const)
      if (
        !(db.query("PRAGMA table_info(native_root_leases)").all() as { name: string }[]).some(
          (column) => column.name === name,
        )
      )
        db.exec(`ALTER TABLE native_root_leases ADD COLUMN ${name} ${type}`);
    // Leases recorded before turn trees (#2911) keep every row; only the kind check widens.
    if (
      !(
        db
          .query("SELECT sql FROM sqlite_master WHERE type='table' AND name='native_root_leases'")
          .get() as { sql: string }
      ).sql.includes("'tree'")
    )
      db.transaction(() =>
        db.exec(`ALTER TABLE native_root_leases RENAME TO native_root_leases_v1;
        CREATE TABLE native_root_leases (id TEXT PRIMARY KEY,owner_pid INTEGER NOT NULL,owner_start TEXT NOT NULL,owner_generation TEXT NOT NULL,owner_boot TEXT NOT NULL,owner_pid_namespace TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('creating','sealed','deleting')),kind TEXT NOT NULL DEFAULT 'checkpoint' CHECK(kind IN ('checkpoint','stage','tree')),checkpoint_uuid TEXT,stage_lower_id TEXT,stage_allowance INTEGER);
        INSERT INTO native_root_leases SELECT id,owner_pid,owner_start,owner_generation,owner_boot,owner_pid_namespace,state,kind,checkpoint_uuid,stage_lower_id,stage_allowance FROM native_root_leases_v1;
        DROP TABLE native_root_leases_v1;`),
      ).immediate();
    const bind = db.transaction(() => {
      const old = db.query("SELECT * FROM native_lease_store WHERE id=1").get() as {
        version: number;
        brain: string;
        fsid: string;
        brain_uuid: string;
      } | null;
      if (
        old &&
        (old.version !== 1 ||
          old.brain !== brain ||
          old.fsid !== options.fsid ||
          old.brain_uuid !== options.brainUuid)
      )
        throw Error(
          "Native root lease state belongs to another managed brain; no recovery is authorized.",
        );
      if (!old)
        db.query("INSERT INTO native_lease_store VALUES (1,1,?,?,?)").run(
          brain,
          options.fsid,
          options.brainUuid,
        );
    });
    bind.immediate();
    // WAL FULL syncs committed contents. Explicit directory sync also makes
    // this newly created state path and every mkdir-created ancestor durable;
    // unlike SQLite's portability-oriented directory sync, failures refuse RPC.
    const existingAncestor = realpathSync(ancestor);
    for (let directory = actualParent; ; directory = dirname(directory)) {
      const fd = openSync(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (directory === existingAncestor) break;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const generation = randomUUID();
  // Every durable intent commits on the write worker, off the event loop (#2814).
  const writer = openSqliteWriter(db);
  const leases = writer.channel(nativeLeaseStore, { generation, boot, pidNamespace });
  try {
    await leases.ready;
  } catch (error) {
    await writer.close();
    db.close();
    throw error;
  }
  const run = (sql: string, ...params: SQLQueryBindings[]) => leases.call("run", sql, params);
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  function operation<T>(run: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(Error("Native root lease owner is closed."));
    const result = run();
    pending.add(result);
    void result.finally(() => pending.delete(result)).catch(() => {});
    return result;
  }
  const row = (id: string) =>
    db.query("SELECT * FROM native_root_leases WHERE id=?").get(id) as Lease | null;
  const poolRow = (id: string) =>
    db.query("SELECT * FROM native_pool_leases WHERE id=?").get(id) as PoolLease | null;
  const heldCheckpoint = (id: string) => {
    const lease = poolRow(id);
    if (lease?.purpose !== "checkpoint" || lease.state !== "held")
      throw new NativeBrainManagerError(
        "unknown",
        "Worktree checkpoint reads require this app's held checkpoint.",
      );
  };
  const live = (lease: Lease): boolean | null =>
    lease.owner_boot !== boot
      ? false
      : lease.owner_pid_namespace !== pidNamespace
        ? null
        : processAlive(lease.owner_pid, lease.owner_start);
  const mine = (lease: Lease) =>
    lease.owner_pid === SELF.pid &&
    lease.owner_start === SELF.start &&
    lease.owner_generation === generation &&
    lease.owner_boot === boot &&
    lease.owner_pid_namespace === pidNamespace;
  async function releaseOwned(
    lease: Lease,
    signal?: AbortSignal,
  ): Promise<{ id: string; state: "deleted" }> {
    // This intent must survive a lost delete reply, and never uses admission's aborted signal.
    await run("UPDATE native_root_leases SET state='deleting' WHERE id=?", lease.id);
    if (
      lease.kind === "checkpoint" &&
      db
        .query("SELECT 1 FROM native_root_leases WHERE kind='stage' AND stage_lower_id=? LIMIT 1")
        .get(lease.id)
    )
      throw new NativeBrainManagerError(
        "unknown",
        "A retained native stage still depends on this checkpoint; reconcile stage deletion first.",
      );
    const result = await (lease.kind === "stage"
      ? raw.releaseStage(lease.id, signal)
      : lease.kind === "tree"
        ? raw.releaseTurnTree(lease.id, signal)
        : raw.release(lease.id, signal));
    if (result.id !== lease.id || result.state !== "deleted")
      throw new NativeBrainManagerError(
        "unknown",
        "Native lease deletion receipt is unreadable; retain and reconcile the same identity.",
      );
    await run(
      "DELETE FROM native_root_leases WHERE id=? AND owner_pid=? AND owner_start=? AND owner_generation=?",
      lease.id,
      lease.owner_pid,
      lease.owner_start,
      lease.owner_generation,
    );
    return result;
  }
  const client: Client = {
    ...raw,
    checkpoint(id, signal) {
      return operation(async () => {
        signal?.throwIfAborted();
        await leases.call("checkpointIntent", id);
        const checkpoint = await raw.checkpoint(id, signal);
        if (
          checkpoint.id !== id ||
          checkpoint.fsid !== options.fsid ||
          checkpoint.sourceUuid !== options.brainUuid
        )
          throw new NativeBrainManagerError(
            "unknown",
            "Native checkpoint reply does not match its durable lease identity.",
          );
        await run(
          "UPDATE native_root_leases SET state='sealed',checkpoint_uuid=? WHERE id=? AND owner_pid=? AND owner_start=? AND owner_generation=? AND state='creating'",
          checkpoint.uuid,
          id,
          SELF.pid,
          SELF.start,
          generation,
        );
        return checkpoint;
      });
    },
    delta(from, to, signal) {
      return operation(async () => {
        for (const id of [from, to]) {
          const lease = row(id);
          if (!lease || lease.kind !== "checkpoint" || !mine(lease) || lease.state !== "sealed")
            throw new NativeBrainManagerError(
              "unknown",
              "Native delta requires this owner's retained sealed checkpoint leases.",
            );
        }
        return raw.delta(from, to, signal);
      });
    },
    inspectStage(id, signal) {
      return operation(async () => {
        const lease = row(id);
        if (!lease || lease.kind !== "stage" || !mine(lease) || lease.state !== "sealed")
          throw new NativeBrainManagerError(
            "unknown",
            "Stage inspection requires this owner's retained prepared stage lease.",
          );
        return raw.inspectStage(id, signal);
      });
    },
    prepareStage(id, checkpointId, allowanceBytes, signal) {
      return operation(async () => {
        signal?.throwIfAborted();
        const lowerUuid = await leases.call("stageIntent", id, checkpointId, allowanceBytes);
        const stage = await raw.prepareStage(id, checkpointId, allowanceBytes, signal);
        if (
          stage.id !== id ||
          stage.checkpointId !== checkpointId ||
          stage.checkpointUuid !== lowerUuid ||
          stage.sourceUuid !== options.brainUuid ||
          stage.allowanceBytes !== allowanceBytes
        )
          throw new NativeBrainManagerError(
            "unknown",
            "Native stage reply does not match its durable lease identity.",
          );
        await run(
          "UPDATE native_root_leases SET state='sealed' WHERE id=? AND owner_pid=? AND owner_start=? AND owner_generation=? AND state='creating'",
          id,
          SELF.pid,
          SELF.start,
          generation,
        );
        return stage;
      });
    },
    releaseStage(id, signal) {
      return operation(async () => {
        const lease = row(id);
        if (!lease || lease.kind !== "stage")
          throw new NativeBrainManagerError(
            "unknown",
            "This native stage has no recorded lease; arbitrary broker stages cannot be deleted.",
          );
        if (!mine(lease) && lease.state !== "deleting" && live(lease) !== false)
          throw new NativeBrainManagerError(
            "unknown",
            "This native stage is still pinned by another live app or cron owner.",
          );
        return releaseOwned(lease, signal);
      });
    },
    prepareTurnTree(id, allowanceBytes, signal) {
      return operation(async () => {
        signal?.throwIfAborted();
        await leases.call("treeIntent", id, allowanceBytes);
        const tree = await raw.prepareTurnTree(id, allowanceBytes, signal);
        if (
          tree.id !== id ||
          tree.allowanceBytes !== allowanceBytes ||
          tree.path !== join(dirname(brain), ".brain-native", "trees", id)
        )
          throw new NativeBrainManagerError(
            "unknown",
            "Native turn-tree reply does not match its durable lease identity.",
          );
        await run(
          "UPDATE native_root_leases SET state='sealed' WHERE id=? AND owner_pid=? AND owner_start=? AND owner_generation=? AND state='creating'",
          id,
          SELF.pid,
          SELF.start,
          generation,
        );
        return tree;
      });
    },
    releaseTurnTree(id, signal) {
      return operation(async () => {
        const lease = row(id);
        if (!lease || lease.kind !== "tree")
          throw new NativeBrainManagerError(
            "unknown",
            "This turn tree has no recorded lease; arbitrary broker trees cannot be deleted.",
          );
        if (!mine(lease) && lease.state !== "deleting" && live(lease) !== false)
          throw new NativeBrainManagerError(
            "unknown",
            "This turn tree is still held by another live app or cron owner.",
          );
        return releaseOwned(lease, signal);
      });
    },
    poolCreate(id, purpose, from, allowanceBytes, signal, permanentWithdrawal) {
      return operation(async () => {
        signal?.throwIfAborted();
        await leases.call("poolIntent", id, purpose, from, allowanceBytes);
        const record = await raw.poolCreate(
          id,
          purpose,
          from,
          allowanceBytes,
          signal,
          permanentWithdrawal,
        );
        if (
          record.id !== id ||
          record.purpose !== purpose ||
          record.from !== from ||
          record.allowanceBytes !== allowanceBytes ||
          !["writable", "sealed"].includes(record.state) ||
          (permanentWithdrawal && record.publicationRevoked !== false)
        )
          throw new NativeBrainManagerError(
            "unknown",
            "Reference pool reply does not match its durable lease identity.",
          );
        await run("UPDATE native_pool_leases SET state='held' WHERE id=? AND state='creating'", id);
        return record;
      });
    },
    poolSeal(id, signal) {
      return operation(async () => {
        if (poolRow(id)?.state !== "held")
          throw new NativeBrainManagerError(
            "unknown",
            "Only this app's held reference pool root can be sealed.",
          );
        return raw.poolSeal(id, signal);
      });
    },
    poolPublish(id, view, name, signal, expectedRoots) {
      return operation(async () => {
        if (poolRow(id)?.state !== "held")
          throw new NativeBrainManagerError(
            "unknown",
            "Only this app's held reference pool root can be published.",
          );
        const record = await raw.poolPublish(id, view, name, signal, expectedRoots);
        if (record.id !== id || record.view !== view || record.state !== "sealed")
          throw new NativeBrainManagerError(
            "unknown",
            "Reference publication reply does not match its durable lease identity.",
          );
        return record;
      });
    },
    poolUnpublish(view, name, signal) {
      return operation(() => raw.poolUnpublish(view, name, signal));
    },
    poolView(view, signal) {
      return operation(async () => {
        const opened = await raw.poolView(view, signal);
        if (opened.view !== view)
          throw new NativeBrainManagerError(
            "unknown",
            "Reference view reply does not match the requested view.",
          );
        return opened;
      });
    },
    poolCheckpoint(id, from, signal) {
      return operation(async () => {
        // A concurrent release of this identity must not acknowledge it while this call can still record a lease.
        unleased.delete(id);
        try {
          signal?.throwIfAborted();
          // A worktree whose release never committed is assessable again (#2431).
          await settleRelease(from, signal);
        } catch (error) {
          // Refused before any lease of this identity was recorded (#3528).
          if (!poolRow(id)) unleased.set(id, from);
          throw error;
        }
        await leases.call("poolCheckpointIntent", id, from, REFERENCE_POOL_CHECKPOINT_BYTES);
        const record = await raw.poolCheckpoint(id, from, signal);
        if (
          record.id !== id ||
          record.purpose !== "checkpoint" ||
          record.from !== from ||
          record.state !== "sealed" ||
          record.readOnly !== true
        )
          throw new NativeBrainManagerError(
            "unknown",
            "Reference pool checkpoint reply does not match its durable lease identity.",
          );
        await run("UPDATE native_pool_leases SET state='held' WHERE id=? AND state='creating'", id);
        return record;
      });
    },
    poolDelta(from, to, signal) {
      return operation(async () => {
        for (const id of [from, to]) {
          const lease = poolRow(id);
          if (lease?.purpose !== "checkpoint" || lease.state !== "held")
            throw new NativeBrainManagerError(
              "unknown",
              "A worktree delta requires this app's held checkpoints.",
            );
        }
        return raw.poolDelta(from, to, signal);
      });
    },
    poolReadCheckpoint(id, path, maximum, workerUid, signal) {
      return operation(async () => {
        heldCheckpoint(id);
        return raw.poolReadCheckpoint(id, path, maximum, workerUid, signal);
      });
    },
    poolStatCheckpoint(id, path, workerUid, signal) {
      return operation(async () => {
        heldCheckpoint(id);
        return raw.poolStatCheckpoint(id, path, workerUid, signal);
      });
    },
    poolListCheckpoint(id, path, workerUid, signal) {
      return operation(async () => {
        heldCheckpoint(id);
        return raw.poolListCheckpoint(id, path, workerUid, signal);
      });
    },
    poolAccess(id, access, signal) {
      return operation(async () => {
        if (poolRow(id)?.purpose !== "worktree" || poolRow(id)?.state !== "held")
          throw new NativeBrainManagerError(
            "unknown",
            "Only this app's held worktree can be made accessible.",
          );
        return raw.poolAccess(id, access, signal);
      });
    },
    poolPark(id, signal, expectedAccess) {
      return operation(async () => {
        if (poolRow(id)?.purpose !== "worktree" || poolRow(id)?.state !== "held")
          throw new NativeBrainManagerError(
            "unknown",
            "Only this app's held worktree can be parked.",
          );
        return raw.poolPark(id, signal, expectedAccess);
      });
    },
    poolAccessOpen(access, signal) {
      return operation(() => raw.poolAccessOpen(access, signal));
    },
    poolAccessClose(access, signal) {
      return operation(() => raw.poolAccessClose(access, signal));
    },
    poolWithdraw(id, signal) {
      return operation(async () => {
        if (poolRow(id)?.state !== "held")
          throw new NativeBrainManagerError(
            "unknown",
            "Only this app's held reference pool root can be withdrawn.",
          );
        return raw.poolWithdraw(id, signal);
      });
    },
    poolRelease(id, signal) {
      return operation(async () => {
        const lease = poolRow(id);
        if (!lease) {
          // Nothing was created for a checkpoint this owner refused before its
          // lease: the caller's cleanup ends without asking the pool to delete anything.
          const from = unleased.get(id);
          if (from !== undefined && unleased.delete(id))
            return {
              id,
              purpose: "checkpoint",
              from,
              allowanceBytes: REFERENCE_POOL_CHECKPOINT_BYTES,
              state: "deleted",
              root: null,
              path: null,
              ownerBytes: null,
              reason:
                "The checkpoint was refused before its lease was recorded; no root was created.",
              view: null,
              access: null,
            };
          throw new NativeBrainManagerError(
            "unknown",
            "This reference pool identity has no recorded app lease; arbitrary pool roots cannot be deleted.",
          );
        }
        if (
          db
            .query("SELECT 1 FROM native_pool_leases WHERE from_id=? AND state='creating' LIMIT 1")
            .get(id)
        )
          throw new NativeBrainManagerError(
            "unavailable",
            "A reference snapshot is still being created from this root.",
          );
        // Survives a lost reply; a retry continues the same identity's release.
        await run("UPDATE native_pool_leases SET state='releasing' WHERE id=?", id);
        let record: NativePoolRecord;
        releases.set(id, (releases.get(id) ?? 0) + 1);
        try {
          record = await raw.poolRelease(id, signal);
        } catch (error) {
          await settleRelease(id, undefined, 1).catch(() => {});
          throw error;
        } finally {
          releases.set(id, releases.get(id)! - 1);
          if (!releases.get(id)) releases.delete(id);
        }
        if (record.id !== id || !["deleted", "reclaimed"].includes(record.state))
          throw new NativeBrainManagerError(
            "unknown",
            "Reference pool release receipt is unreadable; retain and reconcile the same identity.",
          );
        await run("DELETE FROM native_pool_leases WHERE id=? AND state='releasing'", id);
        return record;
      });
    },
    release(id, signal) {
      return operation(async () => {
        const lease = row(id);
        if (!lease || lease.kind !== "checkpoint")
          throw new NativeBrainManagerError(
            "unknown",
            "This native root has no recorded checkpoint lease; arbitrary broker roots cannot be deleted.",
          );
        if (!mine(lease) && lease.state !== "deleting" && live(lease) !== false)
          throw new NativeBrainManagerError(
            "unknown",
            "This native root is still pinned by another live app or cron owner.",
          );
        return releaseOwned(lease, signal);
      });
    },
  };
  /**
   * Checkpoint identities, and their worktree, that this owner refused before
   * recording any lease (#3528). Their caller still holds the identity, and
   * one release of each acknowledges that no root exists. Any other identity
   * without a lease stays undeletable.
   */
  const unleased = new Map<string, string>();
  /** Releases in flight per pool identity in this owner; a settled intent never overrides a newer one. */
  const releases = new Map<string, number>();
  async function poolRecord(id: string, signal?: AbortSignal): Promise<NativePoolRecord | null> {
    for (let after: string | null = null; ;) {
      const page = await raw.listPoolRecovery(after, signal);
      const found = page.records.find((record) => record.id === id);
      if (found || !page.next) return found ?? null;
      after = page.next;
    }
  }
  /**
   * A release intent whose root the pool still holds writable or sealed never
   * committed: the manager runs requests in order and records deletion before
   * it deletes. The lease is held again, so the root stays assessable; any
   * other outcome keeps the intent for a retry to finish.
   */
  async function settleRelease(id: string, signal?: AbortSignal, own = 0) {
    if (poolRow(id)?.state !== "releasing" || (releases.get(id) ?? 0) !== own) return;
    const record = await poolRecord(id, signal);
    // Another release of this identity may have started while the pool answered; its intent stands.
    if ((releases.get(id) ?? 0) !== own) return;
    if (record && (record.state === "writable" || record.state === "sealed"))
      await run("UPDATE native_pool_leases SET state='held' WHERE id=? AND state='releasing'", id);
  }
  async function recoverDeadOwners(): Promise<{
    released: string[];
    retainedLive: number;
    retainedUnverifiable: number;
    unknown: string[];
    retainedPool: number;
  }> {
    return operation(async () => {
      const result = {
        released: [] as string[],
        retainedLive: 0,
        retainedUnverifiable: 0,
        unknown: [] as string[],
        retainedPool: (
          db.query("SELECT COUNT(*) AS count FROM native_pool_leases").get() as { count: number }
        ).count,
      };
      const leases = db
        .query("SELECT * FROM native_root_leases ORDER BY (kind='stage') DESC,id")
        .all() as Lease[];
      for (const lease of leases) {
        // A deleting intent already certifies final-pin release, even if the
        // owner's process remains alive after a lost reply or closed instance.
        if (lease.state !== "deleting") {
          const owner = live(lease);
          if (owner === null) {
            result.retainedUnverifiable++;
            continue;
          }
          if (owner) {
            result.retainedLive++;
            continue;
          }
        }
        try {
          await releaseOwned(lease);
          result.released.push(lease.id);
        } catch {
          result.unknown.push(lease.id);
        }
      }
      return result;
    });
  }
  let closing: Promise<void> | undefined;
  return {
    client,
    writer,
    recoverDeadOwners,
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        await Promise.allSettled([...pending]);
        const failures: unknown[] = [];
        try {
          const owned = db
            .query(
              "SELECT * FROM native_root_leases WHERE owner_pid=? AND owner_start=? AND owner_generation=? ORDER BY (kind='stage') DESC,id",
            )
            .all(SELF.pid, SELF.start, generation) as Lease[];
          for (const lease of owned) {
            try {
              await releaseOwned(lease);
            } catch (error) {
              failures.push(error);
            }
          }
        } finally {
          await writer.close();
          db.close();
        }
        if (failures.length)
          throw new AggregateError(
            failures,
            "Native lease close retains unknown root outcomes for later owner recovery.",
          );
      })();
      return closing;
    },
  };
}
