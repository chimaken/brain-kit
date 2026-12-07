/**
 * `brain stats` counts fall back only for what is genuinely absent (#5249): a
 * table or virtual-table module this connection lacks, and a file that
 * vanished. Before, `tableCounts` left a corrupt or busy table out of its
 * counts and `corpusSize` counted a file it could not stat (EACCES, EIO) as
 * vanished, a smaller total where its contract promises null.
 *
 * The SQLite failure is raised at `Database.prepare`, the call every count
 * goes through, with the code and message SQLite gives it.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../src/lib/db";
import { collectStats } from "../src/lib/stats";
import { buildTaxonomy } from "../src/lib/taxonomy";

const temps: string[] = [];
const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-stats-narrowing-"));
  temps.push(dir);
  return dir;
}

const CORRUPT = () =>
  Object.assign(new Error("database disk image is malformed"), {
    name: "SQLiteError",
    code: "SQLITE_CORRUPT",
  });

/** Make `db.prepare` throw `error()` for every statement whose SQL matches. */
function failPrepare(db: Database, match: RegExp, error: () => Error): void {
  const real = db.prepare.bind(db);
  const spy = spyOn(db, "prepare").mockImplementation(((sql: string, ...rest: unknown[]) => {
    if (match.test(sql)) throw error();
    return (real as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof db.prepare);
  restores.push(() => spy.mockRestore());
}

test("brain stats surfaces a corrupt table instead of leaving it out of the counts", async () => {
  const root = tempDir();
  const db = openDatabase(":memory:");
  try {
    failPrepare(db, /^SELECT COUNT\(\*\) as count FROM "links"$/, CORRUPT);
    await expect(
      collectStats(db, { root, dbPath: ":memory:", taxonomy: buildTaxonomy({}), config: null }),
      "TABLE_COUNT_CORRUPT_PROPAGATES",
    ).rejects.toThrow("database disk image is malformed");
  } finally {
    db.close();
  }
});

test("corpus size is null when a file cannot be weighed, and skips one that vanished", async () => {
  const root = tempDir();
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes", "ithaca.md"), "# Ithaca\n");
  writeFileSync(join(root, "notes", "troy.md"), "# Troy\n");
  const db = openDatabase(":memory:");
  const realStat = fs.statSync;
  let failing: { name: string; code: string } | null = null;
  const spy = spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    if (failing && String(path).endsWith(failing.name))
      throw Object.assign(new Error(failing.code), { code: failing.code });
    return realStat(path, options as never);
  }) as typeof fs.statSync);
  restores.push(() => spy.mockRestore());
  const corpus = async () =>
    (
      await collectStats(db, {
        root,
        dbPath: ":memory:",
        taxonomy: buildTaxonomy({}),
        config: null,
      })
    ).size.corpus;
  try {
    expect(await corpus(), "BASELINE").toEqual({ bytes: 16, files: 2 });
    failing = { name: "troy.md", code: "ENOENT" };
    expect(await corpus(), "VANISHED_FILE_SKIPPED").toEqual({ bytes: 9, files: 1 });
    for (const code of ["EACCES", "EIO"]) {
      failing = { name: "troy.md", code };
      expect(await corpus(), `UNWEIGHABLE_FILE_${code}_IS_NULL`).toBeNull();
    }
  } finally {
    db.close();
  }
});

test("db bytes are null when the write-ahead log cannot be weighed, and the main file alone when there is none", async () => {
  const root = tempDir();
  const dbPath = join(root, "brain.db");
  const db = openDatabase(dbPath);
  const realStat = fs.statSync;
  let walError: string | null = null;
  const spy = spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: unknown) => {
    if (walError && String(path) === `${dbPath}-wal`)
      throw Object.assign(new Error(walError), { code: walError });
    return realStat(path, options as never);
  }) as typeof fs.statSync);
  restores.push(() => spy.mockRestore());
  const bytes = async () =>
    (await collectStats(db, { root, dbPath, taxonomy: buildTaxonomy({}), config: null })).size.db
      .bytes;
  try {
    walError = "ENOENT";
    expect(await bytes(), "NO_WAL_IS_MAIN_FILE").toBe(realStat(dbPath).size);
    walError = "EACCES";
    expect(await bytes(), "UNWEIGHABLE_WAL_IS_NULL").toBeNull();
  } finally {
    db.close();
  }
});
