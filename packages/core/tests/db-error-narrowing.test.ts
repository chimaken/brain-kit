/**
 * Index metadata reads fall back only for a missing table (#5249); corruption,
 * a busy database and I/O errors propagate. Before, `getSchemaVersion` read
 * any failure as version 0 (a full migration replay) and `getMeta` as null,
 * which makes `migrateVecSchema` drop `vec_chunks`; the v2 copy read any
 * failure of the old table as "nothing to copy" and dropped it too.
 *
 * The SQLite failures are raised at `Database.prepare`, the call every read
 * here goes through, with the code and message SQLite gives them; staging real
 * page corruption cannot target one statement.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { getMeta, migrateVecSchema, openDatabase, setMeta } from "../src/lib/db";

const temps: string[] = [];
const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-narrowing-"));
  temps.push(dir);
  return dir;
}

function sqliteError(code: "SQLITE_CORRUPT" | "SQLITE_BUSY", message: string): Error {
  return Object.assign(new Error(message), { name: "SQLiteError", code });
}
const CORRUPT = () => sqliteError("SQLITE_CORRUPT", "database disk image is malformed");
const BUSY = () => sqliteError("SQLITE_BUSY", "database is locked");

/** Make `db.prepare` throw `error()` for every statement whose SQL matches. */
function failPrepare(db: Database, match: RegExp, error: () => Error): void {
  const real = db.prepare.bind(db);
  const spy = spyOn(db, "prepare").mockImplementation(((sql: string, ...rest: unknown[]) => {
    if (match.test(sql)) throw error();
    return (real as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof db.prepare);
  restores.push(() => spy.mockRestore());
}

const VECTOR = new Uint8Array(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer);

/** A file-backed index with sqlite-vec at width 4 and one stored vector. */
async function indexWithVector(): Promise<{ path: string; db: Database }> {
  const path = join(tempDir(), "brain.db");
  const db = openDatabase(path, { embeddingDimensions: 4 });
  expect(await migrateVecSchema(db, 4), "VEC_AVAILABLE").toBe(true);
  db.run(
    "INSERT INTO vec_chunks(chunk_id, embedding, is_archived, doc_type) VALUES (1, ?, 0, 'note')",
    [VECTOR],
  );
  return { path, db };
}

function vectorRows(path: string): number {
  const reader = new Database(path, { readonly: true });
  try {
    const { load } = require("sqlite-vec") as { load: (db: Database) => void };
    load(reader);
    return (reader.prepare("SELECT COUNT(*) AS n FROM vec_chunks").get() as { n: number }).n;
  } finally {
    reader.close();
  }
}

test("getMeta is null only for a missing index_metadata table", () => {
  const db = new Database(":memory:");
  try {
    expect(getMeta(db, "vec_schema"), "NO_TABLE_IS_NULL").toBeNull();
    db.run("CREATE TABLE index_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    setMeta(db, "vec_schema", "v2-metadata");
    failPrepare(db, /FROM index_metadata/, CORRUPT);
    expect(() => getMeta(db, "vec_schema"), "GET_META_CORRUPT_PROPAGATES").toThrow(
      "database disk image is malformed",
    );
  } finally {
    db.close();
  }
});

test("a busy or corrupt metadata read never drops vec_chunks", async () => {
  for (const error of [BUSY, CORRUPT]) {
    const { path, db } = await indexWithVector();
    let migrated: boolean;
    try {
      failPrepare(db, /FROM index_metadata WHERE key = \?/, error);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      restores.push(() => warn.mockRestore());
      migrated = await migrateVecSchema(db, 4);
      restores.pop()!();
      restores.pop()!();
    } finally {
      db.close();
    }
    expect(vectorRows(path), `VEC_CHUNKS_KEPT_${error().message}`).toBe(1);
    expect(migrated, `MIGRATE_REFUSES_${error().message}`).toBe(false);
  }
});

test("a corrupt read of the old vectors aborts the v2 copy instead of dropping them", async () => {
  const { path, db } = await indexWithVector();
  let migrated: boolean;
  try {
    // A pre-v2 index: the copy path runs and reads the old table first.
    db.run("DELETE FROM index_metadata WHERE key = 'vec_schema'");
    failPrepare(db, /FROM vec_chunks vc/, CORRUPT);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restores.push(() => warn.mockRestore());
    migrated = await migrateVecSchema(db, 4);
  } finally {
    db.close();
  }
  expect(vectorRows(path), "V2_COPY_KEPT_VECTORS").toBe(1);
  expect(migrated, "V2_COPY_REFUSES").toBe(false);
});

test("a corrupt schema_version read fails the open instead of replaying every migration", () => {
  const path = join(tempDir(), "brain.db");
  openDatabase(path).close();
  const real = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    sql: string,
    ...rest: unknown[]
  ) {
    if (/key = 'schema_version'/.test(sql)) throw CORRUPT();
    return (real as (...args: unknown[]) => unknown).call(this, sql, ...rest);
  } as typeof Database.prototype.prepare);
  restores.push(() => spy.mockRestore());
  expect(() => openDatabase(path), "SCHEMA_VERSION_CORRUPT_PROPAGATES").toThrow(
    "database disk image is malformed",
  );
});
