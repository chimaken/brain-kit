/**
 * The runner applies every unapplied migration in filename order
 * (`runMigrations`, packages/ui-server/src/db/client.ts), so a migration
 * numbered below one that has already shipped runs at different points on a
 * fresh database and on an upgraded one (#5352). The Gmail migrations landed
 * on main after 0.45.1, whose last migration is `SHIPPED_LAST`; each must sort
 * after it, so both databases apply the same files in the same order. Each
 * must also sort after every table it reads, or one of the two databases
 * fails to migrate at all (G1b's chat markers backfill from the read grants'
 * answers and the read items).
 *
 * The runner reads the migrations directory beside its own module. As in
 * db-migration-runner.test.ts, the test copies that module into a temporary
 * package layout and fills its migrations directory with copies of the real
 * files, a set at a time.
 *
 * Keyless and offline.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The last migration 0.45.1 shipped: every database upgraded from it has applied it and everything before it. */
const SHIPPED_LAST = "106_turn_journal_principal.journal.sql";
/** The Gmail migrations, named without their number, none of which 0.45.1 shipped. */
const UNSHIPPED = [
  "google_read_grants.sql",
  "google_read_items.sql",
  "google_session_state.sql",
  "google_allowance_invalidation.sql",
  "google_restriction_continuity.sql",
  "google_inverse_undo_states.sql",
  "google_training_confirmations.sql",
  "google_chat_markers.sql",
];

const MIGRATIONS = join(import.meta.dir, "../migrations");
const all = readdirSync(MIGRATIONS)
  .filter((file) => file.endsWith(".sql"))
  .sort();
const unshipped = all.filter((file) => UNSHIPPED.includes(file.replace(/^\d+_/, "")));
const shipped = all.filter((file) => file <= SHIPPED_LAST && !unshipped.includes(file));

let root: string;
let createUiDb: typeof import("../src/db/client.js").createUiDb;
const fixtureMigrations = () => join(root, "migrations");

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "odysseus-migration-order-"));
  mkdirSync(join(root, "src/db"), { recursive: true });
  for (const file of ["client.ts", "journal-database.ts"])
    copyFileSync(join(import.meta.dir, "../src/db", file), join(root, "src/db", file));
  // The real safety code, which the factory runs after the SQL; only the SQL varies.
  symlinkSync(join(import.meta.dir, "../src/governance"), join(root, "src/governance"));
  mkdirSync(fixtureMigrations());
  ({ createUiDb } = await import(join(root, "src/db/client.ts")));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Copy these real migrations into the fixture's directory. */
function provide(files: readonly string[]): void {
  for (const file of files) copyFileSync(join(MIGRATIONS, file), join(fixtureMigrations(), file));
}

/** Every receipt, in the order the runner wrote it: the UI database's, then the journal file's. */
function receipts(db: Database): { ui: string[]; journal: string[] } {
  const names = (sql: string) =>
    (db.query(sql).all() as { filename: string }[]).map((row) => row.filename);
  return {
    ui: names("SELECT filename FROM _migrations ORDER BY id"),
    journal: names("SELECT filename FROM journal.turn_journal_migrations ORDER BY rowid"),
  };
}

/** Open (and so migrate) the database at `path`, read its receipts and close it; or why it did not migrate. */
function migrate(path: string): { ui: string[]; journal: string[]; error?: string } {
  let db: Database;
  try {
    db = createUiDb(path);
  } catch (error) {
    return { ui: [], journal: [], error: String(error) };
  }
  try {
    return receipts(db);
  } finally {
    db.close();
  }
}

test("the fixture finds every Gmail migration and the shipped set ends at 0.45.1's last migration", () => {
  expect(unshipped.length, "MIGRATION_ORDER_UNSHIPPED_FOUND").toBe(UNSHIPPED.length);
  expect(shipped.at(-1), "MIGRATION_ORDER_SHIPPED_LAST").toBe(SHIPPED_LAST);
});

test("every Gmail migration sorts after 0.45.1's last migration (#5352)", () => {
  expect(
    unshipped.filter((file) => file <= SHIPPED_LAST),
    "MIGRATION_ORDER_UNSHIPPED_AFTER_SHIPPED",
  ).toEqual([]);
});

test("a database upgraded from 0.45.1 and a fresh one apply the same migrations in the same order (#5352)", () => {
  // The upgraded database: first everything 0.45.1 shipped, as a host running it applied it.
  provide(shipped);
  const upgraded = join(root, "upgraded.db");
  const before = migrate(upgraded);
  expect(before.error, "MIGRATION_ORDER_SHIPPED_DATABASE_MIGRATES").toBeUndefined();
  expect([...before.ui, ...before.journal].sort(), "MIGRATION_ORDER_SHIPPED_APPLIED").toEqual(
    shipped,
  );
  // Then the release that adds the rest.
  provide(all.filter((file) => !shipped.includes(file)));
  const after = migrate(upgraded);
  const fresh = migrate(join(root, "fresh.db"));
  // Every migration finds the tables it reads, on both databases.
  expect(after.error, "MIGRATION_ORDER_UPGRADED_DATABASE_MIGRATES").toBeUndefined();
  expect(fresh.error, "MIGRATION_ORDER_FRESH_DATABASE_MIGRATES").toBeUndefined();
  expect([...fresh.ui, ...fresh.journal].sort(), "MIGRATION_ORDER_FRESH_APPLIES_ALL").toEqual(all);
  expect(after.ui, "MIGRATION_ORDER_UI_SAME_ORDER").toEqual(fresh.ui);
  expect(after.journal, "MIGRATION_ORDER_JOURNAL_SAME_ORDER").toEqual(fresh.journal);
});
