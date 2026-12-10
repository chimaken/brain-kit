/**
 * Migration 114 (#4217): `google_inverses` gains the undo's two states
 * (`undoing`, `undone`) without changing 111, which an existing database has
 * already applied. A database as it stood before 114, with inverses in every
 * state 111 allowed, upgrades with every row, index, key and check kept.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const MIGRATION = "114_google_inverse_undo_states.sql";
const DAY = 86_400_000;
const AT = Date.now();

/** `google_inverses` and its index exactly as 111 creates them: the table every existing database has. */
function tableOf111(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../migrations/111_google_session_state.sql"),
    "utf8",
  );
  const table =
    /CREATE TABLE google_inverses \([\s\S]*?\n\);\nCREATE INDEX google_inverses_expiry ON google_inverses\(expires_at\);/.exec(
      sql,
    );
  if (!table) throw new Error("111 no longer creates google_inverses as this test expects");
  return table[0];
}

/** One inverse row in a state 111 allowed. */
const row = (
  session: string,
  id: string,
  state: "prepared" | "confirmed" | "unknown",
  operation: string,
  snapshot: Uint8Array | null,
  expires = AT + 6 * DAY,
) => ({
  session_id: session,
  inverse_id: id,
  call_id: `call-${id}`,
  turn_id: `turn-${id}`,
  principal_id: "odysseus",
  brain_id: "brain",
  account_identity: "odysseus@example.com",
  operation,
  decision_event_id: id.length * 7,
  state,
  inverse_json: JSON.stringify({
    kind: operation === "gmail.modify" ? "gmail.modify" : "gmail.draft.restore",
    note: `the loom ${id}`,
  }),
  precondition_json: JSON.stringify({ fingerprint: `${id}`.padEnd(8, "0") }),
  snapshot,
  created_at: AT - DAY,
  expires_at: expires,
});
const ROWS = [
  row("ithaca", "inv-prepared", "prepared", "gmail.modify", null),
  row(
    "ithaca",
    "inv-confirmed",
    "confirmed",
    "gmail.draft.save",
    new TextEncoder().encode(
      JSON.stringify({
        to: ["penelope@example.com"],
        cc: [],
        bcc: [],
        subject: "Ithaca",
        body: "The ship is ready.",
      }),
    ),
  ),
  row("ithaca", "inv-unknown", "unknown", "gmail.modify", null, AT - DAY + 1),
  row(
    "ogygia",
    "inv-trash",
    "confirmed",
    "gmail.trash",
    new Uint8Array([0, 1, 2, 255]),
    AT - DAY + 30 * DAY,
  ),
];
const COLUMNS = Object.keys(ROWS[0]!);

const rows = (db: Database) =>
  db
    .query(`SELECT ${COLUMNS.join(",")} FROM google_inverses ORDER BY session_id, inverse_id`)
    .all();
/** Every index of the table, the implicit ones of its keys included, with each one's columns. */
const indexes = (db: Database) =>
  (
    db
      .query(
        "SELECT name, \"unique\", origin, partial FROM pragma_index_list('google_inverses') ORDER BY origin, name",
      )
      .all() as { name: string; unique: number; origin: string; partial: number }[]
  ).map((index) => ({
    ...index,
    // SQLite names the implicit ones after the table it built them for: compared by what they are, not by that name.
    name: index.origin === "c" ? index.name : index.origin,
    columns: (
      db.query(`SELECT name FROM pragma_index_info('${index.name}') ORDER BY seqno`).all() as {
        name: string;
      }[]
    ).map((column) => column.name),
  }));
const declaredIndexes = (db: Database) =>
  db
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='google_inverses' AND sql IS NOT NULL ORDER BY name",
    )
    .all();
const triggers = (db: Database) =>
  db
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type IN ('trigger','view') AND sql LIKE '%google_inverses%' ORDER BY name",
    )
    .all();
const foreignKeys = (db: Database) =>
  db
    .query(
      'SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(\'google_inverses\')',
    )
    .all();
const columns = (db: Database) =>
  db
    .query(
      "SELECT name, type, \"notnull\", pk FROM pragma_table_info('google_inverses') ORDER BY cid",
    )
    .all();
/** Whether the statement is refused, leaving nothing changed. */
function refused(db: Database, sql: string, ...args: (string | number | null)[]): boolean {
  db.exec("SAVEPOINT probe");
  try {
    db.query(sql).run(...args);
    return false;
  } catch {
    return true;
  } finally {
    db.exec("ROLLBACK TO probe; RELEASE probe");
  }
}

test("an existing database with inverses in every 111 state upgrades through 114 with nothing lost, and takes the undo's states", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-inverse-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood before 114: google_inverses exactly as 111 made it, and no receipt for 114.
  const before = createUiDb(path);
  before.exec(`DROP TABLE google_inverses; ${tableOf111()}`);
  before.query("DELETE FROM _migrations WHERE filename=?").run(MIGRATION);
  before.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1),('ogygia',1,1)",
  );
  const insert = before.query(
    `INSERT INTO google_inverses (${COLUMNS.join(",")}) VALUES (${COLUMNS.map(() => "?").join(",")})`,
  );
  for (const item of ROWS)
    insert.run(...(Object.values(item) as (string | number | Uint8Array | null)[]));
  const old = {
    rows: rows(before),
    indexes: indexes(before),
    declared: declaredIndexes(before),
    triggers: triggers(before),
    keys: foreignKeys(before),
    columns: columns(before),
  };
  const oldRefusedUndoing = refused(
    before,
    "UPDATE google_inverses SET state='undoing' WHERE inverse_id='inv-confirmed'",
  );
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(MIGRATION),
    "MIGRATION_114_APPLIED",
  ).toEqual({ n: 1 });
  expect(rows(after), "MIGRATION_114_ROWS_KEPT").toEqual(old.rows);
  expect(old.rows, "every 111 state is in the upgraded database").toHaveLength(ROWS.length);
  expect(indexes(after), "MIGRATION_114_INDEXES_KEPT").toEqual(old.indexes);
  expect(declaredIndexes(after), "MIGRATION_114_EXPIRY_INDEX_KEPT").toEqual(old.declared);
  expect(old.declared, "the expiry index is the one 111 declares").toEqual([
    {
      name: "google_inverses_expiry",
      sql: "CREATE INDEX google_inverses_expiry ON google_inverses(expires_at)",
    },
  ]);
  expect(triggers(after), "MIGRATION_114_TRIGGERS_KEPT").toEqual(old.triggers);
  expect(foreignKeys(after), "MIGRATION_114_FOREIGN_KEY_KEPT").toEqual(old.keys);
  expect(columns(after), "MIGRATION_114_COLUMNS_KEPT").toEqual(old.columns);
  expect(
    after.query("SELECT name FROM sqlite_master WHERE name LIKE 'google_inverses_next%'").all(),
    "MIGRATION_114_NOTHING_LEFT_OVER",
  ).toEqual([]);

  // The undo's states now hold, and nothing else does; 111's other checks still refuse what they refused.
  expect(oldRefusedUndoing, "MIGRATION_114_OLD_TABLE_WAS_NARROW").toBe(true);
  for (const state of ["undoing", "undone"])
    expect(
      refused(after, "UPDATE google_inverses SET state=? WHERE inverse_id='inv-confirmed'", state),
      `MIGRATION_114_STATE_ALLOWED ${state}`,
    ).toBe(false);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET state='undoing_maybe' WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_OTHER_STATE_REFUSED",
  ).toBe(true);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET expires_at=created_at+604800001 WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_EXPIRY_CHECK_KEPT",
  ).toBe(true);
  expect(
    refused(after, "UPDATE google_inverses SET inverse_json='[]' WHERE inverse_id='inv-confirmed'"),
    "MIGRATION_114_JSON_CHECK_KEPT",
  ).toBe(true);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET call_id='call-inv-prepared' WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_UNIQUE_CALL_KEPT",
  ).toBe(true);

  // The undo claims an upgraded inverse, and a chat's deletion still takes its inverses with it.
  expect(
    await createGoogleStateWrites(after).claimInverseUndo(
      "ithaca",
      "inv-confirmed",
      "call-undo-loom",
    ),
    "MIGRATION_114_UNDO_CLAIMS",
  ).toBe(true);
  expect(
    after.query("SELECT state FROM google_inverses WHERE inverse_id='inv-confirmed'").get(),
    "MIGRATION_114_UNDOING_STORED",
  ).toEqual({ state: "undoing" });
  after.exec("DELETE FROM sessions WHERE id='ogygia'");
  expect(
    after.query("SELECT inverse_id FROM google_inverses WHERE session_id='ogygia'").all(),
    "MIGRATION_114_CASCADE_KEPT",
  ).toEqual([]);
});

test("a new database creates google_inverses through 111 and 114 alike", () => {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  expect(
    db
      .query(
        "SELECT filename FROM _migrations WHERE filename IN ('111_google_session_state.sql', ?) ORDER BY filename",
      )
      .all(MIGRATION)
      .map((item) => (item as { filename: string }).filename),
    "MIGRATION_114_FRESH_APPLIED",
  ).toEqual(["111_google_session_state.sql", MIGRATION]);
  expect(declaredIndexes(db), "MIGRATION_114_FRESH_INDEX").toEqual([
    {
      name: "google_inverses_expiry",
      sql: "CREATE INDEX google_inverses_expiry ON google_inverses(expires_at)",
    },
  ]);
  expect(foreignKeys(db), "MIGRATION_114_FRESH_FOREIGN_KEY").toEqual([
    { table: "sessions", from: "session_id", to: "id", on_delete: "CASCADE" },
  ]);
});
