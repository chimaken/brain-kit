/**
 * Cross-process geo admission (Re-ruling 8, #5252; see
 * docs/decisions/geo-admission-lock.md).
 *
 * The lock is an empty SQLite database held with `BEGIN IMMEDIATE`, as core's
 * compute lock is. The kernel's advisory record lock under it is released
 * when its process dies, however it dies, so a crashed owner never wedges
 * admission and a live owner is never mistaken for a dead one: no PID record,
 * no lease timer, no stale-file removal. The file holds no data and is never
 * unlinked, so every waiter addresses the same inode.
 *
 * The server export loads under Node as well as Bun, so the driver is chosen
 * when the first lock is taken: `bun:sqlite` under Bun, `node:sqlite` under
 * Node. Both drive SQLite's own file locking, so a Bun process and a Node
 * process exclude each other.
 */

/** A held admission lock. `release` is idempotent. */
export interface AdmissionLock {
  release(): void;
}

interface LockConnection {
  exec(sql: string): unknown;
  close(): void;
}

let driver: Promise<(path: string) => LockConnection> | undefined;

function connect(): Promise<(path: string) => LockConnection> {
  driver ??=
    typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
      ? import("bun:sqlite").then(
          ({ Database }) =>
            (path: string) =>
              new Database(path, { create: true }),
        )
      : import("node:sqlite").then(
          ({ DatabaseSync }) =>
            (path: string) =>
              new DatabaseSync(path),
        );
  return driver;
}

/** `SQLITE_BUSY` (5) or `SQLITE_LOCKED` (6), as either driver reports it. */
function isBusy(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    errcode === 5 ||
    errcode === 6 ||
    /database is locked/i.test(String((error as Error)?.message))
  );
}

/** Take the lock at `path` if no other connection holds it; `undefined` when one does. */
export async function tryAdmissionLock(path: string): Promise<AdmissionLock | undefined> {
  const db = (await connect())(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if (isBusy(error)) return undefined;
    throw error;
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Closing releases the lock either way. */
      } finally {
        db.close();
      }
    },
  };
}
