/** A write-worker procedure module for tests (#2814): Odysseus's log, one row per call. */
import {watchdogMs} from "../../../../scripts/test-deadlines";
import type { Database, Statement } from "bun:sqlite";

export const url = import.meta.url;

/** Marks a held procedure as entered: the test awaits `Atomics.waitAsync` on it. */
function enter(entered?: Int32Array) { if (entered) { Atomics.store(entered, 0, 1); Atomics.notify(entered, 0); } }

/** Statements this module never finalizes. */
const unfinalized: Statement[] = [];

/**
 * With `outliveClose`, the writer's close leaves this connection open and
 * holding the write lock: SQLite keeps a closed connection alive while a
 * statement on it is unfinalized, here until the thread exits (#4369).
 */
export function setup(db: Database, options: { table: string; outliveClose?: boolean }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${options.table} (n INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)`);
  const insert = (label: string) => db.query(`INSERT INTO ${options.table} (label) VALUES (?)`).run(label).changes;
  return {
    close() { if (options.outliveClose) { unfinalized.push(db.prepare("SELECT 1")); db.exec("BEGIN IMMEDIATE"); } },
    gate(entered:Int32Array,release:Int32Array){enter(entered);if(Atomics.wait(release,0,0,watchdogMs(10000))==='timed-out')throw new Error('Odysseus gate watchdog expired');},
    log(label: string) { return db.transaction(() => insert(label)).immediate(); },
    /** Holds the commit for `ms`, as a slow fsync would; `entered` is set once it holds the write transaction. */
    slow(label: string, ms: number, entered?: Int32Array) {
      return db.transaction(() => { insert(label); enter(entered); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return 1; }).immediate();
    },
    lowered(label: string) { db.exec("PRAGMA synchronous = NORMAL"); return db.transaction(() => insert(label)).immediate(); },
    loweredAutocommit(label: string) { db.exec("PRAGMA synchronous = NORMAL"); return insert(label); },
    /** Counts the log twice across a held gap, outside any transaction. */
    gap(ms: number, entered?: Int32Array) {
      const count = () => (db.query(`SELECT count(*) AS n FROM ${options.table}`).get() as { n: number }).n;
      const before = count(); enter(entered); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return [before, count()];
    },
    level() { return (db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous; },
    levelOf(schema: string) { return (db.query(`PRAGMA "${schema}".synchronous`).get() as { synchronous: number }).synchronous; },
    loweredIn(schema: string, label: string) { db.exec(`PRAGMA "${schema}".synchronous = NORMAL`); return db.transaction(() => insert(label)).immediate(); },
    refuse(message: string) { throw Object.assign(new Error(message), { reason: "odysseus_refused" }); },
    refuseNamed(message: string) {
      class OdysseusProbeError extends Error {
        readonly reason = "odysseus_refused";
      }
      throw new OdysseusProbeError(message);
    },
  };
}
