/**
 * Failing-first regression tests for #5153:
 * - `migrateVecSchema()` must re-check schema metadata inside a `BEGIN IMMEDIATE`
 *   transaction so a concurrent connection that already migrated does not have
 *   its newly built `vec_chunks` table dropped by a stale pre-transaction read.
 * - `prepareVectorStore()` (`indexer/vectors.ts`) must not drop `vec_chunks`
 *   outside the migration transaction.
 * - Ordinary DB opens + `migrateVecSchema()` during an active `acquireEmbeddingLock`
 *   run must still succeed without throwing `EmbeddingRunActiveError`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { getMeta, migrateVecSchema, openDatabase, setMeta, vecTableExists } from "../src/lib/db";
import { acquireEmbeddingLock } from "../src/lib/indexer/embedding-lock";
import { prepareVectorStore } from "../src/lib/indexer/vectors";
import type { IndexRun } from "../src/lib/indexer/types";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { vecAvailable } from "./vec-fixture";

const DIM = 16;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

async function stageLegacyDb(missingMeta: string[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-vec-race-"));
  temps.push(dir);
  const dbPath = join(dir, ".brain-index", "brain.db");
  const db = openDatabase(dbPath, { embeddingDimensions: DIM });
  expect(await migrateVecSchema(db, DIM)).toBe(true);
  db.run(
    "INSERT INTO documents(id,path,title,type,status,created,updated,content,indexed_at) VALUES (1,'notes/ithaca.md','Ithaca','note','active','2026-07-12','2026-07-12','Harbour','2026-07-12')",
  );
  db.run(
    "INSERT INTO chunks(id,document_id,chunk_index,heading,content,token_estimate) VALUES (1,1,0,'','Harbour',1)",
  );
  db.run("INSERT INTO vec_chunks(chunk_id,embedding,is_archived,doc_type) VALUES (1,?,0,'note')", [
    new Uint8Array(new Float32Array(DIM).fill(0.5).buffer),
  ]);
  setMeta(db, "embedding_model", "gemini-embedding-2-preview");
  setMeta(db, "embedding_dimensions", String(DIM));
  for (const key of missingMeta) {
    db.run("DELETE FROM index_metadata WHERE key = ?", [key]);
  }
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return dbPath;
}

function vectorCount(db: Database): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM vec_chunks").get() as { n: number }).n;
}

describe.skipIf(!vecAvailable)("migrateVecSchema concurrency and atomicity (#5153)", () => {
  test("a stale pre-transaction meta read does not drop vectors rebuilt by a concurrent migrator", async () => {
    // Pre-warm sqlite-vec import so parent reaches migrateVecSchema immediately after LOCKED.
    await import("sqlite-vec");
    const dbPath = await stageLegacyDb(["vec_distance_metric", "vec_schema"]);
    const triggerFile = join(dbPath, "..", "go");

    // Child process holds BEGIN IMMEDIATE, waits for parent to start migrateVecSchema,
    // then finishes the v2 cosine migration, inserts sentinel chunk_id=42, and commits.
    const helperCode = `
      import { existsSync } from "fs";
      import { Database } from "bun:sqlite";
      import { load } from "sqlite-vec";

      const db = new Database(${JSON.stringify(dbPath)});
      db.run("PRAGMA busy_timeout=5000");
      load(db);
      db.run("BEGIN IMMEDIATE");
      console.log("LOCKED");
      const deadline = Date.now() + 4000;
      while (!existsSync(${JSON.stringify(triggerFile)}) && Date.now() < deadline) {
        Bun.sleepSync(10);
      }
      // Give the parent a brief moment to hit getMeta() / BEGIN IMMEDIATE against this lock.
      Bun.sleepSync(150);
      db.run("DROP TABLE IF EXISTS vec_chunks");
      db.run("INSERT OR REPLACE INTO index_metadata(key, value) VALUES ('vec_distance_metric', 'cosine')");
      db.run(\`CREATE VIRTUAL TABLE vec_chunks USING vec0(
        chunk_id INTEGER PRIMARY KEY,
        embedding float[${DIM}] distance_metric=cosine,
        is_archived INTEGER,
        doc_type TEXT
      )\`);
      db.run("INSERT INTO vec_chunks(chunk_id, embedding, is_archived, doc_type) VALUES (42, ?, 0, 'note')", [
        new Uint8Array(new Float32Array(${DIM}).fill(0.75).buffer),
      ]);
      db.run("INSERT OR REPLACE INTO index_metadata(key, value) VALUES ('vec_schema', 'v2-metadata')");
      db.run("COMMIT");
      db.close();
    `;

    const parentDb = openDatabase(dbPath, { embeddingDimensions: DIM });
    try {
      const child = Bun.spawn([process.execPath, "-e", helperCode], {
        cwd: resolve("."),
        stdout: "pipe",
        stderr: "pipe",
      });

      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      while (!seen.includes("LOCKED")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      expect(seen).toContain("LOCKED");

      // Signal child to commit shortly, then immediately race into migrateVecSchema.
      writeFileSync(triggerFile, "go");
      expect(await migrateVecSchema(parentDb, DIM)).toBe(true);
      const childExit = await child.exited;
      const childErr = await new Response(child.stderr).text();
      expect(childExit, childErr).toBe(0);

      // The sentinel vector built by the concurrent migrator MUST still exist.
      const rows = parentDb
        .prepare("SELECT chunk_id FROM vec_chunks ORDER BY chunk_id")
        .all() as Array<{ chunk_id: number }>;
      expect(rows).toEqual([{ chunk_id: 42 }]);
      expect(getMeta(parentDb, "vec_distance_metric")).toBe("cosine");
      expect(getMeta(parentDb, "vec_schema")).toBe("v2-metadata");
    } finally {
      parentDb.close();
    }
  });

  test("prepareVectorStore does not leave vec_chunks dropped when recreation fails", async () => {
    const dbPath = await stageLegacyDb([]);
    const db = openDatabase(dbPath, { embeddingDimensions: DIM });
    try {
      expect(await migrateVecSchema(db, DIM)).toBe(true);
      expect(vectorCount(db)).toBe(1);

      const run = {
        db,
        root: join(dbPath, "..", ".."),
        taxonomy: buildTaxonomy({}),
        force: true,
        report: () => {},
        warn: () => {},
      } as unknown as IndexRun;

      // 99999 exceeds sqlite-vec's 8192 hard cap so CREATE VIRTUAL TABLE fails.
      const ok = await prepareVectorStore(run, {
        id: "bad-width-provider",
        dimensions: 99_999,
        embed: async () => [],
        embedQuery: async () => new Float32Array(0),
      });
      expect(ok).toBe(false);
      expect(vecTableExists(db)).toBe(true);
      expect(vectorCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("ordinary DB opens and migrateVecSchema succeed during an active acquireEmbeddingLock run", async () => {
    const dbPath = await stageLegacyDb(["vec_distance_metric", "vec_schema"]);
    const holder = openDatabase(dbPath, { embeddingDimensions: DIM });
    const release = acquireEmbeddingLock(holder);
    try {
      const other = openDatabase(dbPath, { embeddingDimensions: DIM });
      try {
        expect(await migrateVecSchema(other, DIM)).toBe(true);
        expect(getMeta(other, "vec_distance_metric")).toBe("cosine");
        expect(getMeta(other, "vec_schema")).toBe("v2-metadata");
      } finally {
        other.close();
      }
    } finally {
      release();
      holder.close();
    }
  });
});
