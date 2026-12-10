/**
 * #5507: the server's journal scrub attributes its runs to the scheduled-jobs
 * principal without writing the app connection, which is read-only once the
 * write worker opens (#5262). A missing or relabelled principal is resolved
 * through the write worker; a principal that cannot be resolved is logged.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { JOURNAL_SCHEMA, journalDatabasePath } from "../src/db/journal-database.js";
import { markAppPhase, openSqliteWriter } from "../src/db/write-worker.js";
import { registerPrincipalWrites } from "../src/db/principal-writes.js";
import { scheduledJobsPrincipal } from "../src/cron/activity.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";

/** A journal wired the way `createApp` wires it, on a connection that is read-only from the moment its worker opens. */
async function hosted() {
  const root = mkdtempSync(join(tmpdir(), "journal-scrub-principal-odysseus-")),
    brain = join(root, "brain"),
    path = join(root, "ui.db");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes", "ithaca.md"), "# Ithaca\n");
  const native = createNativeJournalFixture(brain, root);
  const db = createUiDb(path);
  // Boot creates the principal before the worker opens, as createApp does.
  const booted = scheduledJobsPrincipal(db);
  const writer = openSqliteWriter(db, {
    attach: [{ schema: JOURNAL_SCHEMA, path: journalDatabasePath(path) }],
  });
  registerPrincipalWrites(db, writer);
  markAppPhase(db, "boot", { queryOnly: true });
  const logs: { severityText?: string; body?: unknown; attributes?: Record<string, unknown> }[] =
    [];
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: path,
    objectsRoot: join(root, "objects"),
    writer,
    log: {
      emit: (record: (typeof logs)[number]) => {
        logs.push(record);
      },
    } as never,
  });
  await journal.ready;
  const principals = () =>
    db.query("SELECT id, label, revoked_at FROM principals WHERE kind = 'system'").all() as {
      id: string;
      label: string;
      revoked_at: number | null;
    }[];
  const scrubSpans = () =>
    db
      .query(
        "SELECT principal_id FROM activity_spans WHERE job_name = 'journal-scrub' AND parent_span_id IS NULL",
      )
      .all() as { principal_id: string }[];
  return {
    db,
    booted,
    journal,
    logs,
    principals,
    scrubSpans,
    async close() {
      await journal.close();
      await writer.close();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a scrub after the principal was deleted while serving creates it again through the write worker and records its run (#5507)", async () => {
  const f = await hosted();
  try {
    seedServingDb(f.db, (db) => db.query("DELETE FROM principals WHERE id = ?").run(f.booted.id));
    expect(f.principals()).toEqual([]);
    // An explicit pass: nothing here depends on when an idle scrub would run.
    await f.journal.maintain();
    expect(
      f.principals().map((row) => row.label),
      "SCRUB_RECREATES_THE_PRINCIPAL_THROUGH_THE_WORKER",
    ).toEqual(["Scheduled jobs"]);
    expect(
      f.scrubSpans().map((span) => span.principal_id),
      "SCRUB_RECORDS_ITS_RUN",
    ).toEqual([f.principals()[0]!.id]);
    expect(f.db.query("PRAGMA query_only").get(), "APP_CONNECTION_STAYED_READ_ONLY").toEqual({
      query_only: 1,
    });
  } finally {
    await f.close();
  }
});

test("a relabelled principal is put right through the write worker, and a current one is only read (#5507)", async () => {
  const f = await hosted();
  try {
    seedServingDb(f.db, (db) =>
      db.query("UPDATE principals SET label = 'Suitors' WHERE id = ?").run(f.booted.id),
    );
    await f.journal.maintain();
    expect(
      f.principals().map((row) => row.label),
      "SCRUB_RELABELS_THROUGH_THE_WORKER",
    ).toEqual(["Scheduled jobs"]);
    await f.journal.maintain();
    expect(
      f.scrubSpans().map((span) => span.principal_id),
      "BOTH_PASSES_RECORDED",
    ).toEqual([f.booted.id, f.booted.id]);
  } finally {
    await f.close();
  }
});

test("a principal the scrub cannot resolve is logged with its cause, not swallowed (#5507)", async () => {
  const f = await hosted();
  try {
    // A revoked system row cannot be resolved; nothing may silently replace it.
    seedServingDb(f.db, (db) =>
      db.query("UPDATE principals SET revoked_at = ? WHERE id = ?").run(Date.now(), f.booted.id),
    );
    await f.journal.maintain();
    expect(f.scrubSpans(), "NO_RUN_WITHOUT_A_PRINCIPAL").toEqual([]);
    const failure = f.logs.find((record) => record.body === "Journal maintenance scrub failed");
    expect(failure?.attributes, "SCRUB_PRINCIPAL_FAILURE_LOGGED").toMatchObject({
      site: "journal.scrub.principal",
      message: expect.stringContaining("Corrupt system principal"),
    });
  } finally {
    await f.close();
  }
});
