/**
 * Unit coverage for the two halves `initVecSupport` was split into:
 * `loadVecSupport` (read, writes nothing) and `migrateVecSchema` (write,
 * destructive). The user-visible proof that a read path no longer destroys
 * vectors lives in vec-read-path.test.ts; this file pins the primitives.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  getMeta,
  loadVecSupport,
  migrateVecSchema,
  openDatabase,
  setMeta,
  storedVectorWidth,
} from "../src/lib/db";
import { compactVectors, needsCompaction, readVectorSlots } from "../src/lib/indexer";
// Same optional-extension policy as indexer.test.ts; one shared probe.
import { loadVec, vecAvailable } from "./vec-fixture";

const DIM = 16;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A file-backed brain.db carrying one vector, with the WAL folded in. */
async function stage(pending: string[] = []): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "brain-vec-support-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, ".brain-index", "brain.db");

  const db = openDatabase(dbPath, { embeddingDimensions: DIM });
  expect(await migrateVecSchema(db, DIM)).toBe(true);
  db.run(
    "INSERT INTO documents(id,path,title,type,status,created,updated,content,indexed_at) VALUES (1,'notes/1.md','Doc','note','active','2026-01-01','2026-01-01','topic','2026-01-01')",
  );
  db.run(
    "INSERT INTO chunks(id,document_id,chunk_index,heading,content,token_estimate) VALUES (1,1,0,'','topic',1)",
  );
  db.run("INSERT INTO vec_chunks(chunk_id,embedding,is_archived,doc_type) VALUES (1,?,0,'note')", [
    new Uint8Array(new Float32Array(DIM).fill(0.25).buffer),
  ]);
  setMeta(db, "embedding_dimensions", String(DIM));
  for (const key of pending) db.run("DELETE FROM index_metadata WHERE key = ?", [key]);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return dbPath;
}

function count(db: Database): number {
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM vec_chunks").get() as { n: number }).n;
  } catch {
    return -1;
  }
}

describe.skipIf(!vecAvailable)("loadVecSupport", () => {
  test("makes stored vectors readable without touching a pending migration", async () => {
    const dbPath = await stage(["vec_distance_metric"]);
    for (const db of [
      openDatabase(dbPath, { readonly: true }),
      openDatabase(dbPath, { embeddingDimensions: DIM }),
      // A configured width that differs from the stored one used to be enough
      // to recreate the table at the wrong width.
      openDatabase(dbPath, { embeddingDimensions: DIM * 2 }),
    ]) {
      expect(await loadVecSupport(db)).toEqual({ ok: true });
      expect(count(db)).toBe(1);
      expect(getMeta(db, "vec_distance_metric")).toBeNull();
      db.close();
    }
  });

  test("reports a brain that has never been embedded as no-vector-table", async () => {
    const dbPath = await stage();
    const writer = openDatabase(dbPath, { embeddingDimensions: DIM });
    await loadVecSupport(writer); // dropping a vec0 table needs the extension
    writer.run("DROP TABLE IF EXISTS vec_chunks");
    writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    writer.close();

    const db = openDatabase(dbPath, { readonly: true });
    expect(await loadVecSupport(db)).toEqual({ ok: false, reason: "no-vector-table" });
    db.close();
  });
});

describe.skipIf(!vecAvailable)("migrateVecSchema", () => {
  test("brings a pre-cosine index up to cosine and v2-metadata", async () => {
    const dbPath = await stage(["vec_distance_metric", "vec_schema"]);
    const db = openDatabase(dbPath, { embeddingDimensions: DIM });

    expect(await migrateVecSchema(db, DIM)).toBe(true);

    expect(getMeta(db, "vec_distance_metric")).toBe("cosine");
    expect(getMeta(db, "vec_schema")).toBe("v2-metadata");
    db.close();
  });

  test("a width the stored vectors are not in fails loudly and keeps them", async () => {
    // The v2 migration copies existing vectors into the rebuilt table. At a
    // width they are not in, every copy throws — and the block used to eat
    // that, leaving the store empty, `vec_schema` unset, and returning true.
    const dbPath = await stage(["vec_schema"]);
    const db = openDatabase(dbPath, { embeddingDimensions: DIM });

    expect(await migrateVecSchema(db, DIM * 2)).toBe(false);

    expect(count(db)).toBe(1);
    expect(getMeta(db, "vec_schema")).toBeNull();
    db.close();
  });
});

describe("storedVectorWidth", () => {
  test("prefers the width the index was built at over the configured one", () => {
    const db = openDatabase(":memory:", { embeddingDimensions: DIM });
    expect(storedVectorWidth(db, 1536)).toBe(DIM);

    db.run("DELETE FROM index_metadata WHERE key = 'embedding_dimensions'");
    expect(storedVectorWidth(db, 1536)).toBe(1536);

    // sqlite-vec caps a vec0 column at 8192, and `Number()` would read the
    // last two of these as 16 and 100. A width that cannot be declared, or
    // that arrived in a spelling core never writes, is not a width.
    for (const junk of [
      "not a number",
      "0",
      "-16",
      "16.5",
      "",
      "8193",
      "99999",
      "0x10",
      "1e2",
      " 16",
      "+16",
    ]) {
      setMeta(db, "embedding_dimensions", junk);
      expect(storedVectorWidth(db, 1536)).toBe(1536);
    }

    setMeta(db, "embedding_dimensions", "8192");
    expect(storedVectorWidth(db, 1536)).toBe(8192);
    db.close();
  });

  test.skipIf(!vecAvailable)("trusts the physical table over the metadata", async () => {
    const dbPath = await stage();
    const db = openDatabase(dbPath, { embeddingDimensions: DIM });

    // `index_metadata` describes the last provider, not necessarily the
    // table. A width that no CREATE could accept must never win over one a
    // CREATE already did.
    setMeta(db, "embedding_dimensions", "99999");
    expect(storedVectorWidth(db, 1536)).toBe(DIM);
    db.close();
  });
});

describe.skipIf(!vecAvailable)("readVectorSlots (#420)", () => {
  test("a table this connection cannot read has unknown slots, never 0", async () => {
    const dbPath = await stage();
    // No extension on this connection. The chunk shadow table is a plain
    // table and would answer; the figure must not come from it regardless.
    const db = new Database(dbPath);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM vec_chunks_chunks").get()).toEqual({ n: 1 });
      expect(readVectorSlots(db)).toEqual({ live: null, allocated: null });
    } finally {
      db.close();
    }
  });

  test("a chunk table in a shape this reader does not know yields null, not a wrong number", async () => {
    const dbPath = await stage();
    // Stands in for a sqlite-vec upgrade that renames the column. vec0
    // refuses the ALTER on a connection it is loaded on, so it is made on a
    // bare one.
    const bare = new Database(dbPath);
    bare.run("ALTER TABLE vec_chunks_chunks RENAME COLUMN size TO slots");
    bare.close();
    const db = new Database(dbPath);
    try {
      await loadVec(db);
      expect(db.prepare("SELECT SUM(slots) AS n FROM vec_chunks_chunks").get()).toEqual({
        n: 1024,
      });
      expect(readVectorSlots(db)).toEqual({ live: 1, allocated: null });
    } finally {
      db.close();
    }
  });

  test("a chunk table that keeps size but renames validity also yields null", async () => {
    const dbPath = await stage();
    // `size` alone still answers a SUM, so only the shape check stands
    // between this table and a figure read from a layout it does not know.
    const bare = new Database(dbPath);
    bare.run("ALTER TABLE vec_chunks_chunks RENAME COLUMN validity TO live_bits");
    bare.close();
    const db = new Database(dbPath);
    try {
      await loadVec(db);
      expect(db.prepare("SELECT SUM(size) AS n FROM vec_chunks_chunks").get()).toEqual({ n: 1024 });
      expect(readVectorSlots(db)).toEqual({ live: 1, allocated: null });
    } finally {
      db.close();
    }
  });

  test("compacting a pre-v2 table keeps its definition and its vectors, and migrates nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-vec-legacy-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, ".brain-index", "brain.db");
    const db = openDatabase(dbPath, { embeddingDimensions: DIM });
    try {
      await loadVec(db);
      // The shape before the v2 migration: no metadata columns.
      db.run(
        `CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY, embedding float[${DIM}])`,
      );
      const insert = db.prepare("INSERT INTO vec_chunks(chunk_id, embedding) VALUES (?, ?)");
      for (let id = 1; id <= 3; id++) insert.run(id, new Float32Array(DIM).fill(id / 10));
      const definition = () =>
        db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_chunks'").get() as {
          sql: string;
        };
      const rows = () =>
        db
          .prepare("SELECT chunk_id, vec_to_json(embedding) AS v FROM vec_chunks ORDER BY chunk_id")
          .all();
      const before = { definition: definition(), rows: rows() };

      let compacted: boolean | undefined;
      expect(() => {
        compacted = compactVectors(db);
      }).not.toThrow();
      expect(compacted).toBe(true);

      expect(definition()).toEqual(before.definition);
      expect(rows()).toEqual(before.rows);
      expect((before.rows as unknown[]).length).toBe(3);
      expect(getMeta(db, "vec_schema")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a brain with no vector table has a known zero of each", () => {
    const db = new Database(":memory:");
    try {
      expect(readVectorSlots(db)).toEqual({ live: 0, allocated: 0 });
    } finally {
      db.close();
    }
  });

  test("one mostly empty internal chunk is not worth compacting", async () => {
    const dbPath = await stage();
    const db = new Database(dbPath);
    try {
      await loadVec(db);
      expect(needsCompaction(db)).toBe(false);
      expect(compactVectors(db)).toBe(true); // an explicit request still runs
      expect(readVectorSlots(db)).toEqual({ live: 1, allocated: 1024 });
    } finally {
      db.close();
    }
  });
});
