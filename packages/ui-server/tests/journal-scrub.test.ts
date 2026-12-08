import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import * as journalStore from "../src/brain/journal-store.js";
import { createJournalAccounting } from "../src/brain/journal-accounting.js";
import { createJournalObjects } from "../src/brain/journal-objects.js";
import { SELF } from "../src/brain/writer-gate.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-scrub-")),
    path = join(root, "ui.db"),
    objects = join(root, "objects"),
    db = createUiDb(path);
  // Fixtures seed reserved rows directly, so explicitly admit their optional schema.
  createJournalAccounting(db, path).ensureScrubQuarantine();
  const store = journalStore.setup(db, { dbPath: path, objectsRoot: objects }) as unknown as {
    statements(list: journalStore.JournalStatement[]): number[];
    reserve(bytes: number, hash: string): string;
    collectObjects(): void;
    scrubObjects(): import("../src/brain/journal-scrub.js").JournalScrubResult;
    usage(): number;
    close(): void;
  };
  return {
    root,
    path,
    objects,
    db,
    store,
    close() {
      store.close!();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("scrub quarantines only verified unaccounted files, retaining rows, references and live reservations", () => {
  const f = fixture();
  try {
    for (const text of ["orphan", "present", "pending", "reserved"])
      writeFileSync(join(f.objects, sha(text)), text);
    f.store.statements!([
      {
        sql: "INSERT INTO turn_journal_objects VALUES (?,7,'present'),(?,7,'pending')",
        params: [sha("present"), sha("pending")],
      },
    ]);
    f.store.reserve!(8, sha("reserved"));
    writeFileSync(join(f.objects, sha("bad")), "corrupt");
    const result = f.store.scrubObjects!();
    expect(result, "SCRUB_ORPHAN_QUARANTINE").toMatchObject({
      unaccounted: 2,
      unaccountedBytes: 13,
      quarantined: 1,
      quarantinedBytes: 6,
      corrupt: 1,
      corruptBytes: 7,
    });
    expect(existsSync(join(f.objects, sha("orphan")))).toBe(false);
    expect(existsSync(join(join(f.objects, "quarantine"), sha("orphan")))).toBe(true);
    for (const text of ["present", "pending", "reserved"])
      expect(existsSync(join(f.objects, sha(text)))).toBe(true);
    expect(existsSync(join(f.objects, sha("bad"))), "SCRUB_NEVER_REMOVES_CORRUPT").toBe(true);
    expect(
      f.db.query("SELECT sum(bytes) AS bytes FROM turn_journal_scrub_quarantine").get(),
    ).toEqual({ bytes: 6 });
    expect(createJournalAccounting(f.db, f.path).usage()).toBeGreaterThan(6);
  } finally {
    f.close();
  }
});
test("scrub durably skips while a turn holds the journal and resumes after it ends", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    f.store.statements!([
      {
        sql: "INSERT INTO turn_journal_turns (turn_id,actor,profile,started_at,state) VALUES ('voyage','interactive','governed',1,'recording')",
      },
    ]);
    expect(f.store.scrubObjects!(), "SCRUB_BUSY_SKIP").toMatchObject({
      state: "skipped",
      reason: "journal_busy",
      listed: 0,
    });
    expect(existsSync(join(f.objects, sha("orphan")))).toBe(true);
    f.store.statements!([{ sql: "UPDATE turn_journal_turns SET ended_at=2" }]);
    expect(f.store.scrubObjects!()).toMatchObject({ state: "complete", quarantined: 1 });
  } finally {
    f.close();
  }
});
test("a file published before a failed row commit is protected by its reservation, then recovered", async () => {
  const f = fixture();
  try {
    const accounting = createJournalAccounting(f.db, f.path);
    const objects = createJournalObjects(f.objects, {
      async reserve(bytes, hash) {
        const held = await accounting.reserve(bytes, hash);
        return {
          id: held.id,
          finish() {
            throw Error("interrupted after file before row");
          },
          cancel: () => held.cancel(),
        };
      },
    });
    try {
      await expect(objects.putBytes(Buffer.from("interrupted"))).rejects.toThrow(
        "interrupted after file before row",
      );
    } finally {
      objects.close();
    }
    expect(f.store.scrubObjects!()).toMatchObject({ unaccounted: 0, quarantined: 0 });
    // A real restart sees a positively dead producer; the existing recovery
    // converts its already-published verified object to accounted present state.
    f.store.statements!([
      { sql: "UPDATE turn_journal_reservations SET pid=?,pid_start='0'", params: [SELF.pid] },
    ]);
    const recovered = createJournalObjects(f.objects, accounting);
    try {
      accounting.recover(recovered);
    } finally {
      recovered.close();
    }
    expect(f.store.scrubObjects!()).toMatchObject({ unaccounted: 0, quarantined: 0 });
    expect(
      f.db.query("SELECT state FROM turn_journal_objects WHERE hash=?").get(sha("interrupted")),
    ).toEqual({ state: "present" });
  } finally {
    f.close();
  }
});
test("scrub lists at most 64 entries and resumes the next batch", () => {
  const f = fixture();
  try {
    for (let n = 0; n < 140; n++) writeFileSync(join(f.objects, sha(`Ithaca ${n}`)), `Ithaca ${n}`);
    let total = 0;
    for (let n = 0; n < 6; n++) {
      const result = f.store.scrubObjects!() as { listed: number; quarantined: number };
      expect(result.listed).toBeLessThanOrEqual(64);
      total += result.quarantined;
    }
    expect(total, "SCRUB_RESUMES_TO_COMPLETION").toBe(140);
  } finally {
    f.close();
  }
});

test("quarantined payload bytes remain charged to the aggregate quota", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-quarantine-charge-")),
    db = createUiDb(":memory:"),
    objects = join(root, "objects");
  const store = journalStore.setup(db, { dbPath: ":memory:", objectsRoot: objects });
  try {
    writeFileSync(join(objects, sha("orphan")), "orphan");
    expect(store.usage!()).toBe(0);
    store.scrubObjects!();
    expect(store.usage!(), "SCRUB_QUARANTINE_BYTES_STAY_CHARGED").toBe(6);
  } finally {
    store.close!();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const recreated of [false, true])
  test(`an interrupted quarantine commit keeps its charge and resumes the already moved file, recreated=${recreated}`, () => {
    const f = fixture();
    try {
      writeFileSync(join(f.objects, sha("orphan")), "orphan");
      f.db.exec(
        "CREATE TEMP TRIGGER interrupt_quarantine BEFORE UPDATE ON journal.turn_journal_scrub_quarantine BEGIN SELECT RAISE(ABORT,'interrupted quarantine commit'); END",
      );
      expect(() => f.store.scrubObjects(), "SCRUB_INTERRUPTED_AFTER_MOVE").toThrow(
        "interrupted quarantine commit",
      );
      expect(
        f.db.query("SELECT bytes,state FROM turn_journal_scrub_quarantine").get(),
        "SCRUB_INTERRUPTED_CHARGE_SURVIVES",
      ).toEqual({ bytes: 6, state: "reserved" });
      expect(existsSync(join(join(f.objects, "quarantine"), sha("orphan")))).toBe(true);
      if (recreated) {
        writeFileSync(join(f.objects, sha("orphan")), "orphan");
        f.store.statements([
          {
            sql: "INSERT INTO turn_journal_objects VALUES (?,6,'present')",
            params: [sha("orphan")],
          },
        ]);
      }
      f.db.exec("DROP TRIGGER interrupt_quarantine");
      expect(f.store.scrubObjects(), "SCRUB_INTERRUPTED_MOVE_RESUMES").toMatchObject({
        quarantined: 1,
        quarantinedBytes: 6,
      });
      expect(
        f.db.query("SELECT bytes,state FROM turn_journal_scrub_quarantine").get(),
        "SCRUB_RECREATED_HASH_KEEPS_QUARANTINE_CHARGE",
      ).toEqual({ bytes: 6, state: "quarantined" });
      if (recreated) expect(existsSync(join(f.objects, sha("orphan")))).toBe(true);
    } finally {
      f.close();
    }
  });

test("a missing interrupted candidate remains charged and reports an unresolved quarantine", () => {
  const f = fixture();
  try {
    f.store.statements([
      {
        sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,6,'reserved')",
        params: [sha("orphan")],
      },
    ]);
    expect(f.store.scrubObjects(), "SCRUB_UNKNOWN_STAYS_PENDING").toMatchObject({
      state: "partial",
      reason: "quarantine_pending",
      pending: 1,
      pendingBytes: 6,
    });
    expect(f.db.query("SELECT bytes FROM turn_journal_scrub_quarantine").get()).toEqual({
      bytes: 6,
    });
  } finally {
    f.close();
  }
});

test("pending reservations do not starve new orphans and a full batch stays partial", () => {
  const f = fixture();
  try {
    for (let n = 0; n < 64; n++)
      f.store.statements([
        {
          sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,6,'reserved')",
          params: [sha(`missing ${n}`)],
        },
      ]);
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    expect(f.store.scrubObjects(), "SCRUB_PENDING_CANNOT_STARVE_LISTING").toMatchObject({
      quarantined: 1,
      pending: 64,
      state: "partial",
    });
  } finally {
    f.close();
  }
  const g = fixture();
  try {
    for (let n = 0; n < 65; n++) writeFileSync(join(g.objects, sha(`Ithaca ${n}`)), `Ithaca ${n}`);
    expect(g.store.scrubObjects(), "SCRUB_FULL_BATCH_IS_NOT_COMPLETE").toMatchObject({
      state: "partial",
    });
  } finally {
    g.close();
  }
});
test("a recreated unaccounted source is quarantined and charged separately", () => {
  const f = fixture();
  try {
    for (let n = 0; n < 3; n++) {
      writeFileSync(join(f.objects, sha("orphan")), "orphan");
      expect(f.store.scrubObjects(), "SCRUB_RECREATED_ORPHAN_MOVES").toMatchObject({
        quarantined: 1,
        unaccounted: 1,
      });
      expect(
        f.db.query("SELECT sum(bytes) AS bytes FROM turn_journal_scrub_quarantine").get(),
        "SCRUB_EVERY_COPY_CHARGED",
      ).toEqual({ bytes: 6 * (n + 1) });
      expect(existsSync(join(f.objects, sha("orphan")))).toBe(false);
    }
  } finally {
    f.close();
  }
});

test("pending retries and new candidates share one 64-entry work bound", () => {
  const f = fixture();
  try {
    for (let n = 0; n < 64; n++) {
      f.store.statements([
        {
          sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,6,'reserved')",
          params: [sha(`missing ${n}`)],
        },
      ]);
      writeFileSync(join(f.objects, sha(`Ithaca ${n}`)), `Ithaca ${n}`);
    }
    let moved = 0;
    for (let n = 0; n < 4; n++) {
      const result = f.store.scrubObjects();
      expect(result.listed, "SCRUB_RETRIES_SHARE_TOTAL_WORK_BOUND").toBeLessThanOrEqual(32);
      expect(result.quarantined).toBeLessThanOrEqual(32);
      moved += result.quarantined;
    }
    expect(moved, "SCRUB_FAIR_BOUND_STILL_MAKES_PROGRESS").toBe(64);
  } finally {
    f.close();
  }
});

test("a corrupt pending quarantine copy cannot hide a recreated valid source", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    f.db.exec(
      "CREATE TEMP TRIGGER interrupt_copy BEFORE UPDATE ON journal.turn_journal_scrub_quarantine BEGIN SELECT RAISE(ABORT,'copy state interrupted'); END",
    );
    expect(() => f.store.scrubObjects()).toThrow("copy state interrupted");
    f.db.exec("DROP TRIGGER interrupt_copy");
    writeFileSync(join(f.objects, "quarantine", sha("orphan")), "broken");
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    const result = f.store.scrubObjects();
    expect(result, "SCRUB_CORRUPT_COPY_CANNOT_HIDE_RECREATED_SOURCE").toMatchObject({
      unaccounted: 1,
      quarantined: 1,
      pending: 1,
      state: "partial",
    });
    expect(result, "SCRUB_COUNTS_EACH_CORRUPT_COPY_ONCE").toMatchObject({
      corrupt: 1,
      corruptBytes: 6,
    });
    expect(
      f.db.query("SELECT sum(bytes) AS bytes FROM turn_journal_scrub_quarantine").get(),
    ).toEqual({ bytes: 12 });
    expect(existsSync(join(f.objects, sha("orphan")))).toBe(false);
  } finally {
    f.close();
  }
});

for (const replayPhase of [1, 2])
  test(`accounting replay in phase ${replayPhase} preserves the frozen batch and counters`, async () => {
    const { createJournalScrub } = await import("../src/brain/journal-scrub.js"),
      f = fixture();
    let writeCalls = 0;
    const rollback = Symbol("accounted rollback"),
      accounting = createJournalAccounting(f.db, f.path);
    const scrub = createJournalScrub(f.db, f.objects, {
      ...accounting,
      write: (operation) => {
        if (++writeCalls === replayPhase) {
          try {
            accounting.write(() => {
              operation();
              throw rollback;
            });
          } catch (error) {
            if (error !== rollback) throw error;
          }
        }
        return accounting.write(operation);
      },
    });
    try {
      for (let n = 0; n < 65; n++)
        writeFileSync(join(f.objects, sha(`Ithaca ${n}`)), `Ithaca ${n}`);
      const first = scrub.run();
      expect(first.quarantined, "SCRUB_ACCOUNTING_REPLAY_MOVES_COMMITTED_BATCH").toBeGreaterThan(0);
      expect(first.unaccounted, "SCRUB_REPLAY_COUNTS_ONLY_COMMITTED_BATCH").toBe(first.quarantined);
      let total = first.quarantined;
      for (let n = 0; n < 3; n++) total += scrub.run().quarantined;
      expect(total, "SCRUB_REPLAY_DOES_NOT_LOSE_CURSOR_ENTRIES").toBe(65);
    } finally {
      scrub.close();
      f.close();
    }
  });

test("interrupted quarantine sync is retried until both directories are durable", () => {
  const f = fixture(),
    sync = fs.fsyncSync;
  let barriers = 0;
  writeFileSync(join(f.objects, sha("orphan")), "orphan");
  const fault = spyOn(fs, "fsyncSync").mockImplementation((_fd) => {
    barriers++;
    throw Error("Ithaca directory sync refused");
  });
  try {
    for (let n = 0; n < 2; n++) {
      expect(() => f.store.scrubObjects(), "SCRUB_SYNC_RETRY_REFUSES_SUCCESS").toThrow(
        "Ithaca directory sync refused",
      );
      expect(f.db.query("SELECT state FROM turn_journal_scrub_quarantine").get()).toEqual({
        state: "reserved",
      });
    }
    expect(barriers, "SCRUB_RETRIES_MOVED_TARGET_SYNC").toBe(2);
    fault.mockRestore();
    const retried = spyOn(fs, "fsyncSync").mockImplementation(sync);
    try {
      expect(f.store.scrubObjects()).toMatchObject({ quarantined: 1, pending: 0 });
      expect(retried).toHaveBeenCalledTimes(2);
    } finally {
      retried.mockRestore();
    }
  } finally {
    fault.mockRestore();
    f.close();
  }
});
test("malformed persisted hashes and nonregular entries cannot escape or starve valid orphans", () => {
  const f = fixture();
  try {
    fs.mkdirSync(join(f.objects, sha("directory")));
    fs.symlinkSync(f.root, join(f.objects, sha("link")));
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    for (const name of ["../../outside", sha("orphan") + "/../../outside"])
      f.store.statements([
        {
          sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,6,'reserved')",
          params: [name],
        },
      ]);
    const open = spyOn(fs, "openSync"),
      stat = spyOn(fs, "lstatSync");
    try {
      let result: ReturnType<typeof f.store.scrubObjects> | undefined, failure: unknown;
      try {
        result = f.store.scrubObjects();
      } catch (error) {
        failure = error;
      }
      expect(
        [...open.mock.calls, ...stat.mock.calls].some(([path]) => String(path).includes("../")),
        "SCRUB_VALIDATES_BEFORE_PATH_USE",
      ).toBe(false);
      expect(failure, "SCRUB_BAD_ENTRY_IS_LOCAL").toBeUndefined();
      expect(result, "SCRUB_BAD_ENTRY_IS_LOCAL").toMatchObject({
        quarantined: 1,
        pending: 2,
        corrupt: 4,
        state: "partial",
      });
    } finally {
      open.mockRestore();
      stat.mockRestore();
    }
  } finally {
    f.close();
  }
});
test("collection retries a failed unlink directory barrier before deleting its charge", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    f.store.statements([
      { sql: "INSERT INTO turn_journal_objects VALUES (?,6,'present')", params: [sha("orphan")] },
    ]);
    const sync = fs.fsyncSync,
      fault = spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw Error("Ithaca unlink sync refused");
      });
    try {
      for (let n = 0; n < 2; n++) {
        expect(() => f.store.collectObjects(), "UNLINK_RETRY_STILL_SYNCS").toThrow(
          "Ithaca unlink sync refused",
        );
        expect(
          f.db.query("SELECT state FROM turn_journal_objects WHERE hash=?").get(sha("orphan")),
          "UNSYNCED_UNLINK_RETAINS_ROW",
        ).toEqual({ state: "present" });
      }
      expect(existsSync(join(f.objects, sha("orphan")))).toBe(false);
      fault.mockRestore();
      const observed = spyOn(fs, "fsyncSync").mockImplementation(sync);
      try {
        f.store.collectObjects();
        expect(observed).toHaveBeenCalledTimes(1);
        expect(
          f.db.query("SELECT 1 FROM turn_journal_objects WHERE hash=?").get(sha("orphan")),
        ).toBeNull();
      } finally {
        observed.mockRestore();
      }
    } finally {
      fault.mockRestore();
    }
  } finally {
    f.close();
  }
});

test("pending-file cleanup retries its directory barrier and retains the reservation on a sync failure", async () => {
  const f = fixture(),
    accounting = createJournalAccounting(f.db, f.path),
    objects = createJournalObjects(f.objects, accounting);
  const sync = fs.fsyncSync;
  let count = 0;
  const link = spyOn(fs, "linkSync").mockImplementation(() => {
    throw Error("Ithaca link refused");
  });
  const fault = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (++count >= 3) throw Error("Ithaca cleanup sync refused");
    sync(fd);
  });
  try {
    await expect(objects.putBytes(Buffer.from("orphan"))).rejects.toThrow(
      "Ithaca cleanup sync refused",
    );
    const row = f.db.query("SELECT id FROM turn_journal_reservations").get() as { id: string };
    expect(row, "UNSYNCED_PENDING_UNLINK_RETAINS_RESERVATION").not.toBeNull();
    expect(() => objects.discardPending(row.id), "PENDING_UNLINK_RETRY_STILL_SYNCS").toThrow(
      "Ithaca cleanup sync refused",
    );
  } finally {
    fault.mockRestore();
    link.mockRestore();
    objects.close();
    f.close();
  }
});

test("a malformed reservation size cannot poison verified sibling moves", () => {
  const f = fixture();
  try {
    for (const text of ["wrong-size", "orphan"]) writeFileSync(join(f.objects, sha(text)), text);
    f.store.statements([
      {
        sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,99,'reserved')",
        params: [sha("wrong-size")],
      },
    ]);
    expect(f.store.scrubObjects(), "SCRUB_BAD_RESERVATION_IS_LOCAL").toMatchObject({
      quarantined: 1,
      pending: 1,
      corrupt: 1,
      state: "partial",
    });
    expect(existsSync(join(f.objects, sha("wrong-size")))).toBe(true);
    expect(existsSync(join(f.objects, "quarantine", sha("orphan")))).toBe(true);
  } finally {
    f.close();
  }
});

test("an oversized orphan does not consume the whole batch quota or starve a smaller sibling", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-scrub-quota-")),
    db = createUiDb(":memory:"),
    objects = join(root, "objects"),
    store = journalStore.setup(db, { dbPath: ":memory:", objectsRoot: objects, capBytes: 8 });
  try {
    for (const text of ["large-orphan", "ok"]) writeFileSync(join(objects, sha(text)), text);
    let result: unknown;
    expect(() => {
      result = store.scrubObjects!();
    }, "SCRUB_QUOTA_IS_PER_CANDIDATE").not.toThrow();
    expect(result, "SCRUB_OVER_QUOTA_ORPHANS_ARE_REPORTED").toMatchObject({
      quarantined: 1,
      capacityBlocked: 1,
      state: "partial",
      unaccounted: 2,
      unaccountedBytes: 14,
    });
    expect(existsSync(join(objects, "quarantine", sha("ok")))).toBe(true);
    expect(existsSync(join(objects, sha("large-orphan")))).toBe(true);
    expect(store.scrubObjects!(), "SCRUB_QUOTA_NEXT_PASS_IS_USABLE").toMatchObject({
      capacityBlocked: 1,
      state: "partial",
      unaccounted: 1,
      unaccountedBytes: 12,
    });
    expect(store.usage!()).toBe(2);
  } finally {
    store.close!();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("a nonregular reserved destination cannot suppress or overwrite a valid second source copy", () => {
  const f = fixture();
  try {
    fs.mkdirSync(join(f.objects, "quarantine"), { mode: 0o700 });
    fs.chmodSync(join(f.objects, "quarantine"), 0o700);
    fs.mkdirSync(join(f.objects, "quarantine", sha("orphan")), { mode: 0o700 });
    f.store.statements([
      {
        sql: "INSERT INTO turn_journal_scrub_quarantine VALUES (?,6,'reserved')",
        params: [sha("orphan")],
      },
    ]);
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    expect(f.store.scrubObjects(), "SCRUB_NONREGULAR_TARGET_DOES_NOT_HIDE_SOURCE").toMatchObject({
      unaccounted: 1,
      quarantined: 1,
      pending: 1,
      corrupt: 1,
    });
    expect(fs.lstatSync(join(f.objects, "quarantine", sha("orphan"))).isDirectory()).toBe(true);
    expect(
      f.db.query("SELECT sum(bytes) AS bytes FROM turn_journal_scrub_quarantine").get(),
    ).toEqual({ bytes: 12 });
  } finally {
    f.close();
  }
});
for (const kind of ["symlink", "hardlink"])
  test(`collection retains unexpected ${kind} objects and their accounting`, () => {
    const f = fixture();
    try {
      const hash = sha("orphan"),
        outside = join(f.root, "chart.txt");
      writeFileSync(outside, "orphan");
      if (kind === "symlink") fs.symlinkSync(outside, join(f.objects, hash));
      else fs.linkSync(outside, join(f.objects, hash));
      f.store.statements([
        { sql: "INSERT INTO turn_journal_objects VALUES (?,6,'present')", params: [hash] },
      ]);
      expect(() => f.store.collectObjects(), "COLLECTION_RETAINS_UNEXPECTED_OBJECT").toThrow(
        kind === "symlink" ? "ELOOP" : "Journal object is not a private regular file",
      );
      expect(fs.lstatSync(join(f.objects, hash))).toBeDefined();
      expect(f.db.query("SELECT bytes FROM turn_journal_objects WHERE hash=?").get(hash)).toEqual({
        bytes: 6,
      });
    } finally {
      f.close();
    }
  });

for (const operation of ["readSync", "openSync", "lstatSync"] as const)
  test(`scrub contains one ${operation} EIO and continues with a healthy sibling`, () => {
    const f = fixture();
    try {
      for (const text of ["orphan", "faulty"]) writeFileSync(join(f.objects, sha(text)), text);
      const actual = fs[operation];
      const fault = spyOn(fs, operation).mockImplementation(((...args: unknown[]) => {
        const path =
          operation === "readSync" ? fs.readlinkSync(`/proc/self/fd/${args[0]}`) : String(args[0]);
        if (path.endsWith(sha("faulty")))
          throw Object.assign(Error("Ithaca read refused"), { code: "EIO" });
        return Reflect.apply(actual, fs, args);
      }) as typeof actual);
      try {
        let result!: ReturnType<typeof f.store.scrubObjects>;
        expect(() => {
          result = f.store.scrubObjects();
        }, "SCRUB_READ_FAILURE_IS_LOCAL").not.toThrow();
        expect(result, "SCRUB_READ_FAILURE_REPORTED").toMatchObject({
          quarantined: 1,
          state: "partial",
          corrupt: 0,
          readFailures: [
            { path: sha("faulty"), errorClass: "Error", message: "Ithaca read refused" },
          ],
        });
        expect(existsSync(join(f.objects, "quarantine", sha("orphan")))).toBe(true);
        expect(existsSync(join(f.objects, sha("faulty")))).toBe(true);
      } finally {
        fault.mockRestore();
      }
      expect(f.store.scrubObjects(), "SCRUB_READ_TRANSIENT_RESOLVES").toMatchObject({
        quarantined: 1,
      });
    } finally {
      f.close();
    }
  });
