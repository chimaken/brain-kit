import { expect, test } from "bun:test";
import { scheduledJobsPrincipal } from "../src/cron/activity.js";
import { getSetting, setSetting } from "../src/db/settings.js";
import { httpContractApp } from "./helpers/http-contract-app.js";
import { seedServingDb } from "./helpers/serving-seed.js";

test("a serving app connection refuses a write at SQLite, whatever code makes it (#5262)", async () => {
  const t = await httpContractApp();
  try {
    expect(
      t.app.db.query("PRAGMA query_only").get(),
      "APP_CONNECTION_QUERY_ONLY_WHILE_SERVING",
    ).toEqual({ query_only: 1 });
    // A hosted path that still committed on the app connection, as before #2850.
    expect(
      () => setSetting(t.app.db, "odysseus.guard.probe", { harbor: "Ithaca" }),
      "SERVING_WRITE_FAILS_AT_SQLITE",
    ).toThrow("readonly");
    expect(getSetting<unknown>(t.app.db, "odysseus.guard.probe", null)).toBeNull();
    // Reads, and the app's own writes on its worker, go on as before.
    expect((await t.fetch("/api/health")).status).toBe(200);
  } finally {
    await t.close();
  }
});

test("a test seeds a serving app through seedServingDb, which restores the read-only connection", async () => {
  const t = await httpContractApp();
  try {
    seedServingDb(t.app.db, () =>
      t.app.db
        .query(
          "INSERT INTO settings (key, value, updated_at) VALUES ('odysseus.fixture', '\"Penelope\"', 0)",
        )
        .run(),
    );
    expect(getSetting<unknown>(t.app.db, "odysseus.fixture", null), "SERVING_SEED_LANDED").toBe(
      "Penelope",
    );
    expect(t.app.db.query("PRAGMA query_only").get(), "SERVING_SEED_RESTORES_QUERY_ONLY").toEqual({
      query_only: 1,
    });
    expect(() =>
      seedServingDb(t.app.db, () => {
        throw new Error("raft capsized");
      }),
    ).toThrow("raft capsized");
    expect(
      t.app.db.query("PRAGMA query_only").get(),
      "SERVING_SEED_RESTORES_AFTER_A_THROW",
    ).toEqual({ query_only: 1 });
  } finally {
    await t.close();
  }
});

test("the scheduled-jobs principal is created while the app boots, so the journal's idle scrub only reads it (#5262)", async () => {
  const t = await httpContractApp();
  try {
    const stored = t.app.db
      .query("SELECT id FROM principals WHERE kind = 'system' AND label = 'Scheduled jobs'")
      .all() as { id: string }[];
    expect(stored.length, "SCHEDULED_JOBS_PRINCIPAL_CREATED_AT_BOOT").toBe(1);
    // What the scrub's cron span resolves while the app serves, on the read-only connection.
    expect(scheduledJobsPrincipal(t.app.db).id, "SCHEDULED_JOBS_PRINCIPAL_READ_WHILE_SERVING").toBe(
      stored[0]!.id,
    );
  } finally {
    await t.close();
  }
});

test("the schedule root is recorded on the write worker while the app boots, so boot reconciliation runs (#5262)", async () => {
  const t = await httpContractApp();
  try {
    expect(
      t.app.db.query("SELECT COUNT(*) AS n FROM schedule_root").get(),
      "SCHEDULE_ROOT_RECORDED_AT_BOOT",
    ).toEqual({ n: 1 });
  } finally {
    await t.close();
  }
});

test("the app connection is read-only from the moment its write worker opens, not only once it serves (#5262)", async () => {
  const t = await httpContractApp();
  try {
    // The turn journal, built mid-boot, installs its escape-guard triggers only
    // on a connection that can still write: none means it was read-only then.
    expect(
      t.app.db.query("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE type = 'trigger'").get(),
      "READ_ONLY_BEFORE_THE_JOURNAL_IS_BUILT",
    ).toEqual({ n: 0 });
  } finally {
    await t.close();
  }
});
