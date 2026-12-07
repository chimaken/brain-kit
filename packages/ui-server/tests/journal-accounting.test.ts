import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import {
  createJournalAccounting,
  JournalStorageUnavailable,
} from "../src/brain/journal-accounting.js";
import { createJournalObjects, JournalCapacityError } from "../src/brain/journal-objects.js";

test("the aggregate cap charges actual SQLite journal pages, WAL capacity and in-flight bytes before admission", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-ledger-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path, { capBytes: 1024 * 1024 });
  try {
    ledger.write(() =>
      db
        .query(
          "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state,summary) VALUES ('odysseus','interactive','governed',0,'complete',?)",
        )
        .run("Ithaca".repeat(20_000)),
    );
    expect(ledger.usage(), "JOURNAL_SQLITE_PHYSICAL_METADATA_CHARGED").toBeGreaterThan(120_000);
    expect(
      () => ledger.reserve(1024 * 1024, "a".repeat(64)),
      "JOURNAL_CAP_REFUSES_BEFORE_INFLIGHT_WRITE",
    ).toThrow(JournalCapacityError);
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
    expect(ledger.usage()).toBeLessThanOrEqual(1024 * 1024);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a real Activity writer winning between checkpoint and BEGIN is detected before the journal operation and retried", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-race-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    other = createUiDb(path);
  db.exec("CREATE TABLE fixture_activity (value TEXT)");
  let checkpointed = 0,
    changed = 0;
  const ledger = createJournalAccounting(db, path, {
    afterCheckpoint() {
      if (checkpointed++ === 0)
        other.query("INSERT INTO fixture_activity VALUES (?)").run("Athena observed the plan.");
    },
  });
  try {
    ledger.write(() => {
      changed++;
      db.query(
        "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state) VALUES ('odysseus','interactive','governed',0,'active')",
      ).run();
    });
    expect(checkpointed, "JOURNAL_CHECKPOINT_BEGIN_RACE_RETRIED").toBe(2);
    expect(changed, "JOURNAL_RACE_MUTATION_RUNS_ONCE").toBe(1);
    expect(other.query("SELECT value FROM fixture_activity").all()).toEqual([
      { value: "Athena observed the plan." },
    ]);
  } finally {
    other.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reader-pinned WAL refuses a journal mutation with a named unavailable outcome", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-reader-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    reader = createUiDb(path);
  db.exec("PRAGMA busy_timeout=10;CREATE TABLE fixture_activity (value TEXT)");
  db.query("INSERT INTO fixture_activity VALUES (?)").run("Ithaca");
  db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
  reader.exec("BEGIN");
  reader.query("SELECT * FROM fixture_activity").all();
  db.query("INSERT INTO fixture_activity VALUES (?)").run("Athena");
  let changed = false;
  const ledger = createJournalAccounting(db, path);
  try {
    expect(
      () =>
        ledger.write(() => {
          changed = true;
        }),
      "JOURNAL_READER_PIN_REFUSES_BEFORE_MUTATION",
    ).toThrow(JournalStorageUnavailable);
    expect(changed).toBe(false);
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
  } finally {
    reader.exec("ROLLBACK");
    reader.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const secureDelete of [0, 1])
  test(`physical page and WAL accounting covers deletion with secure_delete=${secureDelete}`, () => {
    const root = mkdtempSync(join(tmpdir(), "journal-pages-odysseus-")),
      path = join(root, "ui.db");
    const db = createUiDb(path),
      ledger = createJournalAccounting(db, path);
    db.exec(`PRAGMA secure_delete=${secureDelete}`);
    try {
      ledger.write(() =>
        db
          .query(
            "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state,summary) VALUES ('odysseus','interactive','governed',0,'complete',?)",
          )
          .run("Ithaca".repeat(50_000)),
      );
      const before = ledger.usage();
      ledger.write(() =>
        db
          .query(
            "UPDATE turn_journal_turns SET summary='Journal detail expired' WHERE turn_id='odysseus'",
          )
          .run(),
      );
      const allocation = db
        .query("SELECT wal_reserved FROM turn_journal_allocation WHERE id=1")
        .get() as { wal_reserved: number };
      expect(
        allocation.wal_reserved,
        "JOURNAL_WAL_COMMIT_WITHIN_RESERVED_BYTES",
      ).toBeGreaterThanOrEqual(statSync(path + "-wal").size);
      expect(ledger.usage(), "JOURNAL_FREED_METADATA_PAGES_REMAIN_CHARGED").toBeGreaterThanOrEqual(
        before - 2 * 4096,
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test("already charged free journal pages can hold new metadata without a second reservation for the same pages", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-reuse-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path);
  try {
    ledger.write(() =>
      db
        .query(
          "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state,summary) VALUES ('odysseus','interactive','governed',0,'complete',?)",
        )
        .run("Ithaca".repeat(50_000)),
    );
    ledger.write(() =>
      db
        .query(
          "UPDATE turn_journal_turns SET summary='Journal detail expired' WHERE turn_id='odysseus'",
        )
        .run(),
    );
    const charged = ledger.usage(),
      bounded = createJournalAccounting(db, path, { capBytes: charged });
    bounded.write(() =>
      db
        .query(
          "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state,summary) VALUES ('athena','interactive','governed',1,'active',?)",
        )
        .run("Ithaca".repeat(50_000)),
    );
    expect(bounded.usage(), "JOURNAL_REUSES_CHARGED_FREE_PAGES").toBeLessThanOrEqual(charged);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an external SQLite vacuum relocates ownership without charging pages beyond the physical database extent", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-vacuum-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path);
  try {
    ledger.write(() =>
      db
        .query(
          "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state,summary) VALUES ('odysseus','interactive','governed',0,'complete',?)",
        )
        .run("Ithaca".repeat(50_000)),
    );
    ledger.write(() =>
      db
        .query(
          "UPDATE turn_journal_turns SET summary='Journal detail expired' WHERE turn_id='odysseus'",
        )
        .run(),
    );
    const before = ledger.usage();
    // Fixture-owned operator action only: the implementation does not run VACUUM.
    db.exec("VACUUM");
    db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
    const reopened = createJournalAccounting(db, path);
    expect(reopened.usage(), "JOURNAL_VACUUM_DROPS_NONEXISTENT_PAGE_DEBT").toBeLessThan(before / 2);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an actual writer crash after object publication keeps bytes charged and recovery preserves the valid object", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-crash-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path);
  const modules = [
    "../src/db/client.ts",
    "../src/brain/journal-accounting.ts",
    "../src/brain/journal-objects.ts",
  ].map((path) => new URL(path, import.meta.url).pathname);
  const child = `
    import {createUiDb} from ${JSON.stringify(modules[0])};
    import {createJournalAccounting} from ${JSON.stringify(modules[1])};
    import {createJournalObjects} from ${JSON.stringify(modules[2])};
    import {openSync,writeFileSync} from "node:fs";
    const root=process.argv[1],db=createUiDb(root+"/ui.db"),ledger=createJournalAccounting(db,root+"/ui.db");
    const objects=createJournalObjects(root+"/objects",{reserve(bytes,hash){const real=ledger.reserve(bytes,hash);return {...real,finish(){throw new Error("Fixture interruption after publication")}}}});
    writeFileSync(root+"/source","Ithaca");
    try{await objects.putFileAsync(openSync(root+"/source","r"),6)}catch(error){if(!String(error).includes("Fixture interruption"))throw error}
    writeFileSync(root+"/committed","yes");
    process.kill(process.pid,"SIGKILL");
  `;
  let objects: ReturnType<typeof createJournalObjects> | undefined;
  try {
    const crashed = Bun.spawnSync([process.execPath, "--no-env-file", "-e", child, root], {
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(crashed.exitCode, crashed.stderr.toString()).toBeNull();
    expect(crashed.signalCode).toBe("SIGKILL");
    expect(readFileSync(join(root, "committed"), "utf8")).toBe("yes");
    const pending = db.query("SELECT hash,bytes FROM turn_journal_reservations").get() as {
      hash: string;
      bytes: number;
    };
    expect(pending.bytes, "JOURNAL_CRASH_RETAINS_INFLIGHT_CHARGE").toBe(6);
    const ledger = createJournalAccounting(db, path);
    objects = createJournalObjects(join(root, "objects"), ledger);
    expect(objects.read(pending.hash, 6)).toEqual(Buffer.from("Ithaca"));
    const before = ledger.usage();
    ledger.recover(objects);
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
    expect(
      db.query("SELECT bytes,state FROM turn_journal_objects WHERE hash=?").get(pending.hash),
    ).toEqual({ bytes: 6, state: "present" });
    expect(ledger.usage()).toBeLessThanOrEqual(before);
    expect(objects.read(pending.hash, 6), "JOURNAL_RECOVERY_PRESERVES_PUBLISHED_BYTES").toEqual(
      Buffer.from("Ithaca"),
    );
  } finally {
    objects?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("private reader temporary bytes share the aggregate cap and cancellation releases their finite charge", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-private-reader-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path, { capBytes: 1024 * 1024 });
  try {
    const reservation = ledger.reserveTemporary(600_000);
    expect(
      db.query("SELECT bytes,hash,kind FROM turn_journal_reservations").get(),
      "PRIVATE_READER_NO_FAKE_HASH",
    ).toEqual({ bytes: 600_000, hash: null, kind: "temporary" });
    expect(() => ledger.reserveTemporary(600_000), "PRIVATE_READER_AGGREGATE_CAP").toThrow(
      JournalCapacityError,
    );
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 1 });
    const charged = ledger.usage();
    reservation.release();
    reservation.release();
    expect(ledger.usage(), "PRIVATE_READER_CANCEL_RETURNS_CHARGE").toBeLessThanOrEqual(
      charged - 600_000,
    );
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a killed private reader owner leaves a recoverable reservation without claiming a content object", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-private-reader-crash-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path);
  const client = new URL("../src/db/client.ts", import.meta.url).pathname;
  const accounting = new URL("../src/brain/journal-accounting.ts", import.meta.url).pathname;
  try {
    const child = `import {createUiDb} from ${JSON.stringify(client)};import {createJournalAccounting} from ${JSON.stringify(accounting)};
      const db=createUiDb(process.argv[1]);createJournalAccounting(db,process.argv[1]).reserveTemporary(12345);process.kill(process.pid,"SIGKILL");`;
    const crashed = Bun.spawnSync([process.execPath, "--no-env-file", "-e", child, path], {
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(crashed.signalCode, crashed.stderr.toString()).toBe("SIGKILL");
    const pending = db.query("SELECT id,bytes,hash,kind FROM turn_journal_reservations").get() as {
      id: string;
      bytes: number;
      hash: null;
      kind: string;
    };
    expect(pending).toMatchObject({ bytes: 12345, hash: null, kind: "temporary" });
    const discarded: string[] = [],
      ledger = createJournalAccounting(db, path);
    ledger.recover({
      has() {
        throw Error("Temporary bytes cannot name a content object");
      },
      verify() {
        throw Error("Temporary bytes have no content hash");
      },
      discardPending(id) {
        discarded.push(id);
      },
    });
    expect(discarded, "PRIVATE_READER_CRASH_DISCARDS_ONLY_OWNED_PENDING").toEqual([pending.id]);
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM turn_journal_objects").get()).toEqual({ n: 0 });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const ledgerState of ["present", "pending"] as const)
  for (const absent of [false, true])
    test(`a ${absent ? "missing" : "corrupt"} published interrupted object is quarantined without poisoning other history: ${ledgerState}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "journal-quarantine-odysseus-")),
        path = join(root, "ui.db");
      const db = createUiDb(path),
        ledger = createJournalAccounting(db, path),
        objects = createJournalObjects(join(root, "objects"), ledger);
      try {
        const bad = await objects.putBytes(Buffer.from("Odysseus")),
          good = await objects.putBytes(Buffer.from("Athena"));
        ledger.write(() => {
          for (const [id, hash, bytes] of [
            ["odysseus", bad, 8],
            ["penelope", bad, 8],
            ["athena", good, 6],
          ] as const) {
            db.query(
              "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,ended_at,state) VALUES (?,'interactive','governed',0,1,'complete')",
            ).run(id);
            db.query("INSERT INTO turn_journal_object_refs VALUES (?,?)").run(id, hash);
            db.query(
              "INSERT INTO turn_journal_changes (turn_id,sequence,path,scope,before_json) VALUES (?,1,?,'brain',?)",
            ).run(id, `notes/${id}.md`, JSON.stringify({ kind: "file", hash, bytes }));
          }
          db.query("UPDATE turn_journal_objects SET state=? WHERE hash=?").run(ledgerState, bad);
          db.query(
            "INSERT INTO turn_journal_reservations (id,bytes,pid,pid_start,created_at,hash) VALUES (?,8,?,'gone',0,?)",
          ).run(crypto.randomUUID(), process.pid, bad);
        });
        if (absent) rmSync(join(root, "objects", bad));
        else writeFileSync(join(root, "objects", bad), "damaged!");
        expect(
          () => ledger.recover(objects),
          "JOURNAL_CORRUPT_OBJECT_DOES_NOT_REFUSE_BOOT",
        ).not.toThrow();
        expect(
          db.query("SELECT hash FROM turn_journal_object_quarantine").all(),
          "PUBLISHED_ABSENT_OR_CORRUPT_BYTES_STILL_QUARANTINE",
        ).toEqual([{ hash: bad }]);
        expect(db.query("SELECT * FROM turn_journal_reservations").all()).toEqual([]);
        expect(
          db.query("SELECT turn_id,state FROM turn_journal_turns ORDER BY turn_id").all(),
        ).toEqual([
          { turn_id: "athena", state: "complete" },
          { turn_id: "odysseus", state: "partial" },
          { turn_id: "penelope", state: "partial" },
        ]);

        expect(() => ledger.openRead(bad), "JOURNAL_QUARANTINE_DENIES_RESTORE").toThrow(
          "quarantined",
        );
        const lease = ledger.openRead(good);
        expect(objects.read(good, 6), "JOURNAL_UNRELATED_VERSION_RESTORES").toEqual(
          Buffer.from("Athena"),
        );
        ledger.releaseRead(lease);
        expect(
          db.query("SELECT bytes,state FROM turn_journal_objects WHERE hash=?").get(bad),
          "JOURNAL_QUARANTINE_BYTES_STAY_CHARGED",
        ).toEqual({ bytes: 8, state: "present" });
        ledger.write(() => {
          db.query(
            "UPDATE turn_journal_turns SET ended_at=NULL,state='recording',pid=?,pid_start=? WHERE turn_id='penelope'",
          ).run(process.pid, "live");
          db.query(
            "INSERT INTO turn_journal_reservations (id,bytes,pid,pid_start,created_at,hash) VALUES (?,8,?,'gone',0,?)",
          ).run(crypto.randomUUID(), process.pid, bad);
        });
        ledger.recover(objects);
        expect(
          db.query("SELECT state FROM turn_journal_turns WHERE turn_id='penelope'").get(),
          "QUARANTINE_PRESERVES_OPEN_TURN_LIFECYCLE",
        ).toEqual({ state: "recording" });
        expect(db.query("SELECT count(*) AS n FROM turn_journal_object_quarantine").get()).toEqual({
          n: 1,
        });
      } finally {
        objects.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

for (const operation of ["has", "verify"] as const)
  for (const code of ["EMFILE", "EIO", "EACCES"])
    test(`journal recovery retries unresolved ${operation} ${code} without inventing corruption`, async () => {
      const root = mkdtempSync(join(tmpdir(), "journal-unresolved-")),
        path = join(root, "ui.db");
      const db = createUiDb(path),
        ledger = createJournalAccounting(db, path),
        objects = createJournalObjects(join(root, "objects"), ledger);
      try {
        const hash = await objects.putBytes(Buffer.from("Odysseus"));
        ledger.write(() => {
          db.query("UPDATE turn_journal_objects SET state='pending' WHERE hash=?").run(hash);
          db.query(
            "INSERT INTO turn_journal_reservations (id,bytes,pid,pid_start,created_at,hash) VALUES (?,8,?,'gone',0,?)",
          ).run(crypto.randomUUID(), process.pid, hash);
        });
        const before = ledger.usage();
        const report = ledger.recover({
          ...objects,
          [operation]() {
            throw Object.assign(new Error(code), { code });
          },
        });
        expect(report, "JOURNAL_UNRESOLVED_REPORT").toEqual({
          unresolvedRecords: 1,
          firstCause: {
            reservationId: expect.any(String),
            hash,
            at: expect.any(Number),
            errorClass: "Error",
            message: code,
            site: "journal-accounting.recover",
          },
        });
        const reopened = createJournalAccounting(db, path);
        expect(
          reopened.recover({
            ...objects,
            [operation]() {
              throw Error("later error");
            },
          }),
          "JOURNAL_FIRST_CAUSE_SURVIVES_REOPEN",
        ).toEqual(report);
        expect(
          db.query("SELECT hash FROM turn_journal_object_quarantine").all(),
          "JOURNAL_IO_ERROR_IS_NOT_CORRUPTION",
        ).toEqual([]);
        expect(db.query("SELECT state FROM turn_journal_objects WHERE hash=?").get(hash)).toEqual({
          state: "pending",
        });
        expect(
          db.query("SELECT bytes FROM turn_journal_reservations").all(),
          "JOURNAL_UNRESOLVED_CHARGE_RETAINED",
        ).toEqual([{ bytes: 8 }]);
        expect(ledger.usage()).toBeGreaterThanOrEqual(before);
        expect(ledger.recover(objects), "JOURNAL_RESOLVED_REPORT_CLEARS").toEqual({
          unresolvedRecords: 0,
          firstCause: null,
        });
        expect(db.query("SELECT * FROM turn_journal_reservations").all()).toEqual([]);
        expect(db.query("SELECT state FROM turn_journal_objects WHERE hash=?").get(hash)).toEqual({
          state: "present",
        });
      } finally {
        objects.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

test("a refused diagnostic write still reports unresolved recovery without blocking healthy records", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-diagnostic-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path);
  const bad = "a".repeat(64),
    good = "b".repeat(64);
  try {
    ledger.write(() => {
      for (const [id, hash] of [
        ["odysseus", bad],
        ["athena", good],
      ]) {
        db.query("INSERT INTO turn_journal_objects VALUES (?,8,'pending')").run(hash!);
        db.query(
          "INSERT INTO turn_journal_reservations (id,bytes,pid,pid_start,created_at,hash) VALUES (?,8,?,'gone',0,?)",
        ).run(id!, process.pid, hash!);
      }
      db.exec(
        "CREATE TEMP TRIGGER refuse_diagnostic BEFORE UPDATE OF recovery_failure ON turn_journal_reservations BEGIN SELECT RAISE(ABORT,'diagnostic unavailable'); END",
      );
    });
    const objects = {
      has(hash: string) {
        if (hash === bad) throw Error("EACCES");
        return true;
      },
      verify() {
        return true;
      },
      discardPending() {},
    };
    const report = ledger.recover(objects);
    expect(report, "JOURNAL_DIAGNOSTIC_FAILURE_STILL_VISIBLE").toMatchObject({
      unresolvedRecords: 1,
      firstCause: { hash: bad, message: "EACCES" },
    });
    expect(
      db.query("SELECT hash FROM turn_journal_reservations").all(),
      "JOURNAL_IO_FAILURE_LEAVES_HEALTHY_RECOVERY_USABLE",
    ).toEqual([{ hash: bad }]);
    expect(db.query("SELECT state FROM turn_journal_objects WHERE hash=?").get(good)).toEqual({
      state: "present",
    });
    db.exec("DROP TRIGGER refuse_diagnostic");
    ledger.recover(objects);
    expect(
      JSON.parse(
        (
          db.query("SELECT recovery_failure FROM turn_journal_reservations").get() as {
            recovery_failure: string;
          }
        ).recovery_failure,
      ),
    ).toMatchObject({ hash: bad, message: "EACCES" });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a damaged stored recovery cause is replaced by the current cause instead of refusing recovery", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-damaged-cause-odysseus-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    ledger = createJournalAccounting(db, path);
  const bad = "c".repeat(64);
  try {
    for (const stored of ["{not json", "null"]) {
      ledger.write(() => {
        db.query("DELETE FROM turn_journal_reservations").run();
        db.query("DELETE FROM turn_journal_objects").run();
        db.query("INSERT INTO turn_journal_objects VALUES (?,8,'pending')").run(bad);
        db.query(
          "INSERT INTO turn_journal_reservations (id,bytes,pid,pid_start,created_at,hash,recovery_failure) VALUES ('ithaca',8,?,'gone',0,?,?)",
        ).run(process.pid, bad, stored);
      });
      const objects = {
        has() {
          throw Error("EIO");
        },
        verify() {
          return true;
        },
        discardPending() {},
      };
      const report = ledger.recover(objects);
      expect(report, `JOURNAL_DAMAGED_CAUSE_DOES_NOT_REFUSE_BOOT_${stored}`).toMatchObject({
        unresolvedRecords: 1,
        firstCause: { hash: bad, message: "EIO" },
      });
      expect(
        db.query("SELECT bytes FROM turn_journal_reservations").get(),
        "JOURNAL_DAMAGED_CAUSE_KEEPS_CHARGE",
      ).toEqual({ bytes: 8 });
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const kind of ["copy", "temporary"])
  test(`pending-file fsync failure in ${kind} recovery is local, durable and retryable`, async () => {
    const fs = await import("node:fs"),
      { spyOn } = await import("bun:test");
    const root = mkdtempSync(join(tmpdir(), "odysseus-recovery-sync-")),
      db = createUiDb(":memory:"),
      ledger = createJournalAccounting(db, ":memory:"),
      objects = createJournalObjects(join(root, "objects"), ledger);
    try {
      const hash = "a".repeat(64),
        held = kind === "copy" ? await ledger.reserve(8, hash) : ledger.reserveTemporary(8);
      ledger.write(() =>
        db.query("UPDATE turn_journal_reservations SET pid_start='gone' WHERE id=?").run(held.id!),
      );
      writeFileSync(join(root, "objects", `pending-${held.id}`), "Odysseus");
      const sync = spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw Error("Ithaca recovery directory sync refused");
      });
      let report!: ReturnType<typeof ledger.recover>;
      try {
        expect(() => {
          report = ledger.recover(objects);
        }, "RECOVERY_SYNC_FAILURE_IS_LOCAL").not.toThrow();
        expect(report, "RECOVERY_SYNC_FAILURE_IS_LOCAL").toMatchObject({
          unresolvedRecords: 1,
          firstCause: {
            reservationId: held.id,
            errorClass: "Error",
            message: "Ithaca recovery directory sync refused",
            hash: kind === "copy" ? hash : "",
          },
        });
        const row = db
          .query("SELECT recovery_failure FROM turn_journal_reservations WHERE id=?")
          .get(held.id!) as { recovery_failure: string };
        expect(JSON.parse(row.recovery_failure), "RECOVERY_SYNC_CAUSE_IS_DURABLE").toEqual(
          report.firstCause,
        );
        const other = await ledger.reserve(2, "b".repeat(64));
        other.cancel();
        expect(ledger.recover(objects), "RECOVERY_RETRIES_MISSING_PENDING_BARRIER").toEqual(report);
      } finally {
        sync.mockRestore();
      }
      expect(ledger.recover(objects), "RECOVERY_SYNC_TRANSIENT_RESOLVES").toEqual({
        unresolvedRecords: 0,
        firstCause: null,
      });
    } finally {
      objects.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

test("recovery removes the dead producer's pending hardlink before validating the published inode", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-recovery-hardlink-")),
    path = join(root, "ui.db"),
    db = createUiDb(path);
  const modules = ["../src/db/client.ts", "../src/brain/journal-accounting.ts"].map(
    (path) => new URL(path, import.meta.url).pathname,
  );
  const child = `
 import {createUiDb} from ${JSON.stringify(modules[0])};import {createJournalAccounting} from ${JSON.stringify(modules[1])};
 import {createHash} from "node:crypto";import {mkdirSync,writeFileSync,linkSync,openSync,fsyncSync,closeSync} from "node:fs";
 const root=process.argv[1],db=createUiDb(root+"/ui.db"),ledger=createJournalAccounting(db,root+"/ui.db");
 const bytes=Buffer.from("Ithaca"),hash=createHash("sha256").update(bytes).digest("hex"),held=ledger.reserve(bytes.length,hash);
 mkdirSync(root+"/objects",{mode:0o700});const pending=root+"/objects/pending-"+held.id;
 writeFileSync(pending,bytes);const fd=openSync(pending,"r");fsyncSync(fd);closeSync(fd);
 linkSync(pending,root+"/objects/"+hash);
 // This is the publication crash window: durable charge and two names for
 // one valid inode, before the normal pending unlink and finish transaction.
 process.kill(process.pid,"SIGKILL");`;
  let objects: ReturnType<typeof createJournalObjects> | undefined;
  try {
    const killed = Bun.spawnSync([process.execPath, "--no-env-file", "-e", child, root], {
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(killed.signalCode, killed.stderr.toString()).toBe("SIGKILL");
    const row = db.query("SELECT id,hash FROM turn_journal_reservations").get() as {
      id: string;
      hash: string;
    };
    expect(statSync(join(root, "objects", row.hash)).nlink).toBe(2);
    const ledger = createJournalAccounting(db, path);
    objects = createJournalObjects(join(root, "objects"), ledger);
    expect(ledger.recover(objects), "RECOVERY_PENDING_ALIAS_RESOLVES").toEqual({
      unresolvedRecords: 0,
      firstCause: null,
    });
    expect(statSync(join(root, "objects", row.hash)).nlink).toBe(1);
    expect(db.query("SELECT count(*) AS n FROM turn_journal_reservations").get()).toEqual({ n: 0 });
    expect(objects.read(row.hash, 6), "RECOVERY_HARDLINK_WINDOW_PRESERVES_BYTES").toEqual(
      Buffer.from("Ithaca"),
    );
  } finally {
    objects?.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery releases a dead over-cap copy charge and intent pins before boot", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-recovery-charge-")),
    path = join(root, "ui.db"),
    db = createUiDb(path);
  const original = createJournalAccounting(db, path),
    store = createJournalObjects(join(root, "objects"), original),
    hash = "a".repeat(64),
    bytes = 4 * 1024 * 1024;
  const brain = join(root, "brain");
  mkdirSync(brain);
  const { createNativeJournalFixture } = await import("./helpers/native-journal-fixture.js"),
    { createTurnJournal } = await import("../src/brain/turn-journal.js");
  const native = createNativeJournalFixture(brain, root);
  let journal: ReturnType<typeof createTurnJournal> | undefined;
  try {
    original.write(() =>
      db
        .query(
          "INSERT INTO turn_journal_turns(turn_id,actor,profile,started_at,state,pid,pid_start) VALUES ('voyage','interactive','governed',0,'recording',2147483647,'dead')",
        )
        .run(),
    );
    original.reserveBatch([{ hash, bytes, turnIds: ["voyage"] }]);
    original.write(() =>
      db.query("UPDATE turn_journal_reservations SET pid=2147483647,pid_start='dead'").run(),
    );
    const bounded = createJournalAccounting(db, path, {
      capBytes: original.usage() - bytes + 512 * 1024,
    });
    expect(() => bounded.write(() => {}), "DEAD_RESERVATION_ALONE_EXCEEDS_CURRENT_CAP").toThrow(
      JournalCapacityError,
    );
    journal = createTurnJournal(db, {
      brainPath: brain,
      dbPath: path,
      objectsRoot: join(root, "objects"),
      capBytes: original.usage() - bytes + 512 * 1024,
      nativeManager: native.manager,
    });
    await expect(
      journal.ready,
      "INTENT_ONLY_OVER_CAP_RESERVATION_CANNOT_BLOCK_BOOT",
    ).resolves.toBeUndefined();
    expect(bounded.recover(store), "DEAD_COPY_RECOVERY_RELEASES_CHARGE_ATOMICALLY").toEqual({
      unresolvedRecords: 0,
      firstCause: null,
    });
    expect(
      db.query("SELECT count(*) AS n FROM turn_journal_object_refs").get(),
      "UNPUBLISHED_INTENT_PINS_ARE_RELEASED_ATOMICALLY",
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT count(*) AS n FROM turn_journal_object_quarantine").get(),
      "UNPUBLISHED_OVER_CAP_INTENT_IS_NOT_CORRUPTION",
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT count(*) AS n FROM turn_journal_reservations").get(),
      "DEAD_COPY_CHARGE_REMOVED",
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT count(*) AS n FROM turn_journal_objects WHERE hash=?").get(hash),
    ).toEqual({ n: 0 });
  } finally {
    await journal?.close();
    await native.close();
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("late admitted conflict guards protect a main connection that was already open", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-late-conflict-")),
    path = join(root, "ui.db"),
    main = createUiDb(path),
    other = createUiDb(path);
  const readerLedger = createJournalAccounting(main, path),
    writer = createJournalAccounting(other, path);
  try {
    readerLedger.write(() =>
      main
        .query(
          "INSERT INTO turn_journal_turns(turn_id,actor,profile,started_at,state) VALUES ('voyage','interactive','governed',0,'recording')",
        )
        .run(),
    );
    expect(() =>
      createJournalAccounting(other, path, { capBytes: 0 }).ensureConflictTables(),
    ).toThrow(JournalCapacityError);
    expect(
      main
        .query("SELECT 1 FROM journal.sqlite_schema WHERE name='turn_journal_path_conflicts'")
        .get(),
    ).toBeNull();
    expect(writer.ensureConflictTables()).toBe(true);
    const insert = () =>
      main
        .query("INSERT INTO turn_journal_path_conflicts VALUES ('voyage','notes/ithaca.md',1)")
        .run();
    expect(insert, "LATE_CONFLICT_TABLE_REJECTS_UNACCOUNTED_MAIN_INSERT").toThrow(
      "outside capacity accounting",
    );
    writer.write(() =>
      other
        .query("INSERT INTO turn_journal_path_conflicts VALUES ('voyage','notes/ithaca.md',1)")
        .run(),
    );
    expect(
      () => main.query("UPDATE turn_journal_path_conflicts SET first_sequence=2").run(),
      "LATE_CONFLICT_TABLE_REJECTS_UNACCOUNTED_MAIN_UPDATE",
    ).toThrow("outside capacity accounting");
    expect(
      () => main.query("DELETE FROM turn_journal_path_conflicts").run(),
      "LATE_CONFLICT_TABLE_REJECTS_UNACCOUNTED_MAIN_DELETE",
    ).toThrow("outside capacity accounting");
    expect(main.query("SELECT first_sequence FROM turn_journal_path_conflicts").get()).toEqual({
      first_sequence: 1,
    });
  } finally {
    other.close();
    main.close();
    rmSync(root, { recursive: true, force: true });
  }
});
