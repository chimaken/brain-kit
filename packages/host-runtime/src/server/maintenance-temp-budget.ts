/** Cross-process admission for maintenance temporary storage (#1708). */
import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { parseProcStat, type ProcStat } from "./proc-identity.js";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WorkerStateError } from "./worker-state-budget.js";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/internal/failure-classes";
import {
  mib,
  resolveMaintenanceTempLimits,
  type WorkerStateLimits,
} from "./worker-state-limits.js";
// Declared in the SDK, whose public types name them (#5256).
import type { MaintenanceTempDomain } from "@schlessera/brain-ui-sdk/internal";
export type { MaintenanceTempDomain } from "@schlessera/brain-ui-sdk/internal";

interface Identity {
  pid: number;
  start: string;
  boot: string;
  namespace: string;
}
interface Entry {
  id: string;
  bytes: number;
  owner: string;
  worker: string | null;
  released: number;
  kind?: string | null;
}
/**
 * What a reservation is for, recorded with it so a busy refusal names its
 * holders (#3461). A label only: no path, brain or process identity.
 */
export type MaintenanceTempKind = "index" | "scratch_query" | "git" | "sync" | "probe" | "command";
const KIND_LABELS: Record<MaintenanceTempKind, string> = {
  index: "index",
  scratch_query: "scratch query",
  git: "git",
  sync: "sync",
  probe: "probe",
  command: "command",
};
const kindLabel = (kind: string | null | undefined) =>
  kind && Object.hasOwn(KIND_LABELS, kind)
    ? KIND_LABELS[kind as MaintenanceTempKind]
    : "unlabelled";
export interface MaintenanceTempReservation {
  readonly id: string;
  readonly directory: string;
  readonly statePath?: string;
  /** The bootstrap attaches its own PID before exec; no repository code has run. */
  release(): void;
}

const directory = () => `/tmp/brain-maintenance-budget-${process.getuid?.() ?? 0}`;
function identity(pid = process.pid): Identity {
  const line = readFileSync(`/proc/${pid}/stat`, "utf8");
  let start: string;
  try {
    start = parseProcStat(line).start;
  } catch {
    throw new Error("maintenance admission requires Linux process start identities");
  }
  return {
    pid,
    start,
    boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    namespace: readlinkSync(`/proc/${pid}/ns/pid`),
  };
}
function alive(value: string): boolean {
  const saved = JSON.parse(value) as Identity;
  try {
    if (saved.boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) return false;
    // A shared ledger must not reinterpret an unrelated PID in another PID
    // namespace as positively dead ownership. Unknown ownership stays held.
    if (saved.namespace !== readlinkSync("/proc/self/ns/pid")) return true;
    const line = readFileSync(`/proc/${saved.pid}/stat`, "utf8");
    let stat: ProcStat;
    try {
      stat = parseProcStat(line);
    } catch {
      throw new Error("maintenance process ownership cannot be verified");
    }
    return stat.state !== "Z" && stat.state !== "X" && stat.start === saved.start;
  } catch (error) {
    // Only positively dead ownership is recovered. Restricted procfs refuses
    // admission instead of forgetting a live command's reservation.
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ESRCH"
    ) {
      // hidepid can conceal a live process as ENOENT. Only the kernel's
      // ESRCH confirms death; a live or inaccessible identity stays held.
      try {
        process.kill(saved.pid, 0);
        return true;
      } catch (signalError) {
        if ((signalError as NodeJS.ErrnoException).code === "ESRCH") return false;
        if ((signalError as NodeJS.ErrnoException).code === "EPERM") return true;
        throw signalError;
      }
    }
    throw error;
  }
}
/** Canonical state identity also works before the UI database is provisioned. */
function sharedState(domain: MaintenanceTempDomain) {
  if (!isAbsolute(domain.statePath) || domain.statePath === ":memory:")
    throw new Error("maintenance shared state must be an absolute host path");
  let statePath: string;
  try {
    statePath = realpathSync(domain.statePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    statePath = join(realpathSync(dirname(domain.statePath)), basename(domain.statePath));
  }
  const parent = dirname(statePath);
  const state = lstatSync(statePath, { throwIfNoEntry: false });
  if (state && !state.isFile())
    throw new Error("maintenance state identity must be a regular host file");
  // Preserve existing operational-state access. No chmod/chown of UI state,
  // no new authority for a caller that cannot already write that state.
  accessSync(
    state ? statePath : parent,
    constants.R_OK | constants.W_OK | (state ? 0 : constants.X_OK),
  );
  const authority = state ?? lstatSync(parent);
  const mode = state ? state.mode & 0o777 : 0o600;
  const id = createHash("sha256").update(statePath).digest("hex").slice(0, 24);
  return { statePath, parent, authority, mode, file: join(parent, `.brain-maintenance-${id}.db`) };
}
/** Validates (creating if needed) the ledger file; returns it with the inode it names now. */
function ledgerFile(
  directoryPath: string,
  domain?: MaintenanceTempDomain,
): { file: string; node: { dev: number; ino: number } } {
  if (domain) {
    const shared = sharedState(domain);
    if (resolve(directoryPath) !== shared.parent)
      throw new Error("maintenance shared ledger directory does not match its state identity");
    const file = shared.file;
    let fd: number | undefined;
    try {
      fd = openSync(
        file,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      );
      // Root follows the existing state's owner; a group-authorized caller
      // keeps its own uid and the existing state's group. Kernel permissions
      // determine access, exactly as they do for the shared UI database.
      fchownSync(fd, process.getuid?.() === 0 ? shared.authority.uid : -1, shared.authority.gid);
      fchmodSync(fd, shared.mode);
    } catch (error) {
      if (fd !== undefined) {
        try {
          unlinkSync(file);
        } catch {
          /* best effort: the error that made the file half-made is the one thrown */
        }
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const node = lstatSync(file);
    if (
      !node.isFile() ||
      node.nlink !== 1 ||
      (node.mode & 0o777 & ~shared.mode) !== 0 ||
      ((node.mode & 0o070) !== 0 && node.gid !== shared.authority.gid)
    ) {
      throw new Error(
        "maintenance shared ledger must preserve existing state access and be an unlinked regular file",
      );
    }
    return { file, node };
  } else {
    mkdirSync(directoryPath, { mode: 0o700, recursive: true });
    const info = lstatSync(directoryPath);
    if (
      !info.isDirectory() ||
      info.uid !== (process.getuid?.() ?? 0) ||
      (info.mode & 0o077) !== 0
    ) {
      throw new Error(
        "maintenance admission requires an owned private directory outside the brain",
      );
    }
    const file = join(directoryPath, "reservations.db");
    try {
      closeSync(
        openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const node = lstatSync(file);
    if (!node.isFile() || node.nlink !== 1 || node.uid !== info.uid || (node.mode & 0o077) !== 0)
      throw new Error("maintenance admission database must be an owned private regular file");
    return { file, node };
  }
}
function connect(file: string): Database {
  // Node consumers may import the SDK/Claude entry without running Bun-only
  // maintenance. Resolve its database only when that runtime actually runs.
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(file, { strict: true });
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, owner TEXT NOT NULL, worker TEXT, released INTEGER NOT NULL DEFAULT 0)",
    );
    // A ledger an earlier release created has no holder kind; its rows and
    // an earlier writer's inserts stay valid with the column absent (#3461).
    const columns = db.query("PRAGMA table_info(reservations)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "kind")) {
      try {
        db.exec("ALTER TABLE reservations ADD COLUMN kind TEXT");
      } catch (error) {
        if (!String(error).includes("duplicate column")) throw error;
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function open(directoryPath: string, domain?: MaintenanceTempDomain): Database {
  return connect(ledgerFile(directoryPath, domain).file);
}
/**
 * The server keeps each validated ledger open, so a reservation or release
 * is one commit, not an open, commit, checkpoint and close (#2789). Each use
 * validates the path again and reopens when it names another file.
 * Reservations bind live processes of this boot only: an OS crash ends every
 * owner, and the next boot prunes their rows by boot identity. So commits
 * need not reach the disk before admission returns (NORMAL); a process crash
 * still loses no committed reservation.
 */
const held = new Map<string, { db: Database; dev: number; ino: number }>();
function ledger(directoryPath: string, domain?: MaintenanceTempDomain): Database {
  const { file, node } = ledgerFile(directoryPath, domain);
  // An open handle outlives a revoked mode; reuse it only while a fresh open could succeed.
  accessSync(file, constants.R_OK | constants.W_OK);
  const cached = held.get(file);
  if (cached && cached.dev === node.dev && cached.ino === node.ino) return cached.db;
  if (cached) {
    held.delete(file);
    cached.db.close();
  }
  const db = connect(file);
  try {
    db.exec("PRAGMA synchronous=NORMAL");
  } catch (error) {
    db.close();
    throw error;
  }
  held.set(file, { db, dev: node.dev, ino: node.ino });
  return db;
}
function prune(db: Database): Entry[] {
  const entries = db.query("SELECT * FROM reservations").all() as Entry[];
  return entries.filter((entry) => {
    const workerAlive = entry.worker !== null && alive(entry.worker);
    if (!workerAlive && (entry.released || !alive(entry.owner))) {
      db.query("DELETE FROM reservations WHERE id = ?").run(entry.id);
      return false;
    }
    return true;
  });
}

/**
 * A maintenance-temp admission refusal: nothing ran. Its message and
 * `holders` name what holds the budget by kind only (#3461), and `freed()`
 * settles once this command's allowance would fit again, so an automatic
 * caller can keep its work pending instead of failing it.
 */
export class MaintenanceTempBusyError extends WorkerStateError {
  constructor(
    message: string,
    readonly holders: readonly string[],
    private readonly capacity: () => boolean,
  ) {
    super(FIRST_PARTY_FAILURE_CLASSES.worker_state_busy, message);
    this.name = "WorkerStateError";
  }
  /** Resolves when the budget can take this allowance again; rejects with the signal's reason. */
  freed(signal?: AbortSignal): Promise<void> {
    return waitFor(this.capacity, signal);
  }
  /**
   * A bounded `freed()` (#4079): true once the allowance would fit again,
   * false when `ms` passes first. Rejects with the signal's reason.
   */
  async freedWithin(ms: number, signal?: AbortSignal): Promise<boolean> {
    const bound = new AbortController();
    const timer = setTimeout(() => bound.abort(), Math.max(0, ms));
    try {
      await this.freed(signal ? AbortSignal.any([signal, bound.signal]) : bound.signal);
      return true;
    } catch (error) {
      if (bound.signal.aborted && !signal?.aborted) return false;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** In-process releases wake waiters at once; another process's release is found by the bounded recheck. */
const releaseWaiters = new Set<() => void>();
const RECHECK_MIN_MS = 250,
  RECHECK_MAX_MS = 2_000;
function waitFor(capacity: () => boolean, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = RECHECK_MIN_MS;
    const finish = (error?: unknown) => {
      releaseWaiters.delete(check);
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (error === undefined) resolve();
      else reject(error);
    };
    const aborted = () => finish(signal!.reason);
    const check = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      let fits: boolean;
      try {
        fits = capacity();
      } catch (error) {
        finish(error);
        return;
      }
      if (fits) {
        finish();
        return;
      }
      timer = setTimeout(check, delay);
      delay = Math.min(delay * 2, RECHECK_MAX_MS);
    };
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener("abort", aborted, { once: true });
    releaseWaiters.add(check);
    check();
  });
}
function holderSummary(entries: readonly Entry[]): string[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const label = kindLabel(entry.kind);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => (count === 1 ? label : `${label} ×${count}`));
}

/** Immediate atomic admission, shared by server, cron and recreated backends. */
export function reserveMaintenanceTemp(
  configured: WorkerStateLimits,
  domain?: MaintenanceTempDomain,
  kind: MaintenanceTempKind = "command",
): MaintenanceTempReservation {
  const limits = resolveMaintenanceTempLimits(configured);
  const shared = domain ? sharedState(domain) : undefined;
  const path = shared?.parent ?? directory();
  const selected = shared ? { statePath: shared.statePath } : undefined;
  const db = ledger(path, selected);
  const id = randomUUID();
  db.transaction(() => {
    const entries = prune(db);
    const held = entries.reduce((total, entry) => total + BigInt(entry.bytes), 0n);
    if (held + BigInt(limits.allowanceBytes) > BigInt(limits.budgetBytes)) {
      const holders = holderSummary(entries);
      throw new MaintenanceTempBusyError(
        `Maintenance temporary storage is busy: this command needs ${mib(limits.allowanceBytes)}, ` +
          `${entries.length} maintenance reservations hold ${mib(Number(held))} of the separate ${mib(limits.budgetBytes)} budget` +
          `${holders.length ? ` (held by: ${holders.join(", ")})` : ""}. ` +
          "Nothing ran. Retry after a maintenance command finishes; no agent runtime state was lost.",
        holders,
        () => {
          const db = ledger(path, selected);
          return db
            .transaction(() => {
              const current = prune(db).reduce((total, entry) => total + BigInt(entry.bytes), 0n);
              return current + BigInt(limits.allowanceBytes) <= BigInt(limits.budgetBytes);
            })
            .immediate();
        },
      );
    }
    db.query("INSERT INTO reservations (id, bytes, owner, kind) VALUES (?, ?, ?, ?)").run(
      id,
      limits.allowanceBytes,
      JSON.stringify(identity()),
      kind,
    );
  }).immediate();
  let released = false;
  return {
    id,
    directory: path,
    ...(selected ?? {}),
    release() {
      if (released) return;
      const db = ledger(path, selected);
      db.transaction(() => {
        db.query("UPDATE reservations SET released = 1 WHERE id = ?").run(id);
        prune(db);
      }).immediate();
      released = true;
      for (const wake of [...releaseWaiters]) wake();
    },
  };
}

/** Trusted bootstrap only: attach before exec, refusing an abandoned admission. */
export function attachMaintenanceTemp(
  reservation: Pick<MaintenanceTempReservation, "id" | "directory" | "statePath">,
): void {
  if (!reservation.statePath && reservation.directory !== directory())
    throw new Error("maintenance admission directory does not match the host identity");
  const db = open(
    reservation.directory,
    reservation.statePath ? { statePath: reservation.statePath } : undefined,
  );
  try {
    db.transaction(() => {
      const entry = db
        .query("SELECT * FROM reservations WHERE id = ?")
        .get(reservation.id) as Entry | null;
      if (!entry || entry.released || entry.worker || !alive(entry.owner))
        throw new Error("maintenance admission no longer belongs to a live launcher");
      db.query("UPDATE reservations SET worker = ? WHERE id = ?").run(
        JSON.stringify(identity()),
        entry.id,
      );
    }).immediate();
  } finally {
    db.close();
  }
}
