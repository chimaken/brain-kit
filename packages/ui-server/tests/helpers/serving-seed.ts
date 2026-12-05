/**
 * Seeding a serving app's database from a test (#5262). Every product write
 * of a serving app commits on the write worker, and its own connection is to
 * become read-only (`PRAGMA query_only`); a test that sets up rows directly on
 * `app.db` says so here. When the connection is read-only, the helper lifts
 * the flag for exactly its own synchronous block and restores it.
 */
import type { Database } from "bun:sqlite";
import { openSharedUiDb } from "../../src/db/client.js";

export function seedServingDb<T>(db: Database, seed: (db: Database) => T): T {
  const readOnly = (db.query("PRAGMA query_only").get() as { query_only: number }).query_only === 1;
  if (readOnly) db.exec("PRAGMA query_only = OFF");
  try {
    const result = seed(db);
    if (result instanceof Promise) throw new Error("seedServingDb takes a synchronous seed; await anything else outside it.");
    return result;
  } finally { if (readOnly) db.exec("PRAGMA query_only = ON"); }
}

/**
 * A second, writable connection to a serving app's database file, opened as
 * the cron runner opens its own (`openSharedUiDb`: journal attached, busy
 * timeout set), for a test that builds its own component on that database and
 * drives it asynchronously without a write worker. Close it in the test.
 */
export function writableTestConnection(db: Database): Database {
  if (!db.filename || db.filename === ":memory:") throw new Error("writableTestConnection needs a file-backed app database.");
  return openSharedUiDb(db.filename);
}
