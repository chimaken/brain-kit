import { expect, spyOn, test } from "bun:test";
import { expectRejection } from "./helpers/expect-rejection.js";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import {
  guardSqliteCleanup,
  markAppPhase,
  openSqliteWriter,
  procedureCaller,
  readSnapshot,
  registerWireError,
  trackedCaller,
  type ProcedureCall,
} from "../src/db/write-worker.js";
import { StorageSettlementIndeterminate } from "../src/db/settlement.js";
import { storageDeadlineClock } from "./helpers/storage-deadline-clock.js";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { createInboxStore } from "../src/inbox/store.js";
import * as probe from "./fixtures/write-worker-probe.js";

/** A flag a held probe procedure sets once it runs, and a promise for that moment. */
function entry() {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  return {
    flag,
    async entered() {
      const waiting = Atomics.waitAsync(flag, 0, 0);
      if (waiting.async) await waiting.value;
    },
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "write-worker-odysseus-")),
    path = join(root, "ui.db"),
    db = createUiDb(path),
    writer = openSqliteWriter(db);
  const log = (table = "odysseus_log") =>
    (db.query(`SELECT label FROM ${table} ORDER BY n`).all() as { label: string }[]).map(
      (row) => row.label,
    );
  return {
    root,
    path,
    db,
    writer,
    log,
    async close() {
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a file database commits on the write worker while the event loop keeps running", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    expect(f.writer.offloop, "WRITE_WORKER_OFFLOOP_FOR_FILES").toBe(true);
    let last = performance.now(),
      worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 5);
    try {
      expect(await voyage.call("slow", "Ithaca", 400)).toBe(1);
    } finally {
      clearInterval(timer);
    }
    // An inline commit holds the loop for the whole 400 ms; the worker's leaves it free.
    expect(worst, "WRITE_WORKER_COMMIT_LEAVES_EVENT_LOOP").toBeLessThan(300);
    expect(f.log()).toEqual(["Ithaca"]);
  } finally {
    await f.close();
  }
});

test("every write-worker commit runs at synchronous=FULL and a lowered commit is refused before it lands", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    expect(await voyage.call("level"), "WRITE_WORKER_CONNECTION_FULL").toBe(2);
    await voyage.call("log", "Troy");
    await expectRejection(
      voyage.call("lowered", "Calypso"),
      "SQLITE_WRITE_BELOW_FULL",
      "WRITE_WORKER_REFUSES_TRANSACTION_BELOW_FULL",
    );
    expect(f.log(), "WRITE_WORKER_REFUSED_COMMIT_ROLLED_BACK").toEqual(["Troy"]);
    await expectRejection(
      voyage.call("loweredAutocommit", "Circe"),
      "SQLITE_WRITE_BELOW_FULL",
      "WRITE_WORKER_REPORTS_AUTOCOMMIT_BELOW_FULL",
    );
    expect(await voyage.call("level"), "WRITE_WORKER_RESTORES_FULL").toBe(2);
    await voyage.call("log", "Ithaca");
    expect(f.log().at(-1)).toBe("Ithaca");
  } finally {
    await f.close();
  }
});

test("writes reach the database in submission order across channels, and refusals keep their fields", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" }),
      crew = f.writer.channel(probe, { table: "odysseus_log" });
    // Nothing is awaited: the first call holds the worker while the rest queue.
    const submitted: string[] = [],
      calls: Promise<unknown>[] = [voyage.call("slow", "Troy", 100)];
    submitted.push("Troy");
    for (let index = 0; index < 60; index++) {
      const label = `${index % 2 ? "crew" : "voyage"}-${index}`;
      submitted.push(label);
      calls.push((index % 2 ? crew : voyage).call("log", label));
    }
    await Promise.all(calls);
    expect(f.log(), "WRITE_WORKER_SUBMISSION_ORDER").toEqual(submitted);
    const refusal = (await expectRejection(
      voyage.call("refuse", "Penelope waits"),
      "Penelope waits",
    )) as Error & { reason?: string };
    expect(refusal.reason, "WRITE_WORKER_REFUSAL_FIELDS").toBe("odysseus_refused");
  } finally {
    await f.close();
  }
});

test("an app connection made read-only once its worker opens refuses a read-then-write at once, while the worker commits (#5262)", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    f.db.exec("CREATE TABLE IF NOT EXISTS odysseus_harbour (port TEXT)");
    markAppPhase(f.db, "boot", { queryOnly: true });
    // The worker commits while the app's transaction sits between its read and
    // its write: two writers on one WAL file would fail the write with
    // SQLITE_BUSY_SNAPSHOT, which no busy timeout retries. The app connection
    // is not a writer, so SQLite refuses the write itself.
    const worker = entry(),
      commit = voyage.call("slow", "Aeolus", 150, worker.flag);
    await worker.entered();
    expect(
      () =>
        f.db.transaction(() => {
          f.db.query("SELECT count(*) FROM odysseus_log").get();
          f.db.query("INSERT INTO odysseus_harbour VALUES ('Ithaca')").run();
        })(),
      "READ_ONLY_APP_CONNECTION_REFUSES_THE_WRITE",
    ).toThrow("readonly");
    await commit;
    expect(f.log(), "WORKER_COMMITS_BESIDE_A_READ_ONLY_APP_CONNECTION").toEqual(["Aeolus"]);
    expect(f.db.query("SELECT port FROM odysseus_harbour").all()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("app writes, autocommit or not, fail at SQLite while a worker procedure runs, and none lands (#5262)", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    markAppPhase(f.db, "boot", { queryOnly: true });
    const worker = entry(),
      gap = voyage.call("gap", 300, worker.flag);
    await worker.entered();
    expect(
      () => f.db.query("INSERT INTO odysseus_log (label) VALUES ('Aeolus')").run(),
      "AUTOCOMMIT_STATEMENT_REFUSED",
    ).toThrow("readonly");
    expect(
      () =>
        f.db.transaction(() =>
          f.db.query("INSERT INTO odysseus_log (label) VALUES ('Circe')").run(),
        )(),
      "TRANSACTION_REFUSED",
    ).toThrow("readonly");
    expect(
      () => f.db.run("INSERT INTO odysseus_log (label) VALUES ('Scylla')"),
      "DATABASE_RUN_REFUSED",
    ).toThrow("readonly");
    const [before, after] = await gap;
    expect(after, "NO_APP_WRITE_LANDS_INSIDE_A_WORKER_PROCEDURE").toBe(before);
    expect(f.log()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a read-only app snapshot keeps its deferred mode and never holds the write lock", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    const other = new Database(f.path);
    other.exec("PRAGMA busy_timeout = 0");
    try {
      // Another connection still writes while the app connection reads its snapshot.
      f.db.transaction(() => {
        f.db.query("SELECT count(*) FROM odysseus_log").get();
        other.query("INSERT INTO odysseus_log (label) VALUES ('Penelope')").run();
      })();
      expect(f.log(), "WRITE_WORKER_READ_SNAPSHOT_STAYS_DEFERRED").toEqual(["Penelope"]);
    } finally {
      other.close();
    }
  } finally {
    await f.close();
  }
});

test("an attached database file is owned by the same write connection, at FULL", async () => {
  const root = mkdtempSync(join(tmpdir(), "write-worker-attach-odysseus-")),
    path = join(root, "ui.db"),
    harbourPath = join(root, "harbour.db");
  const db = createUiDb(path);
  db.query("ATTACH DATABASE ? AS harbour").run(harbourPath);
  db.exec("PRAGMA harbour.journal_mode = WAL");
  const writer = openSqliteWriter(db, { attach: [{ schema: "harbour", path: harbourPath }] });
  try {
    const voyage = writer.channel(probe, { table: "harbour.odysseus_log" });
    await voyage.ready;
    expect(await voyage.call("levelOf", "harbour"), "WRITE_WORKER_ATTACHED_FULL").toBe(2);
    await voyage.call("log", "Ithaca");
    const separate = new Database(harbourPath, { readonly: true });
    try {
      expect(
        (separate.query("SELECT label FROM odysseus_log").all() as { label: string }[]).map(
          (row) => row.label,
        ),
        "WRITE_WORKER_COMMITS_ATTACHED_FILE",
      ).toEqual(["Ithaca"]);
    } finally {
      separate.close();
    }
    await expectRejection(
      voyage.call("loweredIn", "harbour", "Calypso"),
      "SQLITE_WRITE_BELOW_FULL",
      "WRITE_WORKER_REFUSES_ATTACHED_BELOW_FULL",
    );
    expect(await voyage.call("levelOf", "harbour"), "WRITE_WORKER_RESTORES_ATTACHED_FULL").toBe(2);
    expect(
      (db.query("SELECT label FROM harbour.odysseus_log").all() as { label: string }[]).map(
        (row) => row.label,
      ),
    ).toEqual(["Ithaca"]);
  } finally {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an in-memory database runs the same procedures inline", async () => {
  const db = new Database(":memory:"),
    writer = openSqliteWriter(db);
  try {
    const voyage = writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    expect(writer.offloop).toBe(false);
    await Promise.all([voyage.call("log", "Aeolus"), voyage.call("log", "Scylla")]);
    expect(
      (db.query("SELECT label FROM odysseus_log ORDER BY n").all() as { label: string }[]).map(
        (row) => row.label,
      ),
    ).toEqual(["Aeolus", "Scylla"]);
  } finally {
    await writer.close();
    db.close();
  }
});

test("an idle write worker does not keep its process alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "write-worker-exit-odysseus-"));
  try {
    const script = join(root, "idle.ts");
    writeFileSync(
      script,
      `import { createUiDb } from ${JSON.stringify(join(import.meta.dir, "../src/db/client.ts"))};
import { openSqliteWriter } from ${JSON.stringify(join(import.meta.dir, "../src/db/write-worker.ts"))};
import * as probe from ${JSON.stringify(join(import.meta.dir, "fixtures/write-worker-probe.ts"))};
const db = createUiDb(${JSON.stringify(join(root, "ui.db"))}), voyage = openSqliteWriter(db).channel(probe, { table: "odysseus_log" });
await voyage.call("log", "Ithaca"); console.log("committed");\n`,
    );
    const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    // Failure maximum: an idle worker lets the child exit at once; the 10 s branch only names a held process.
    const exited = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "running")]);
    if (exited === "running") child.kill();
    expect(exited, "WRITE_WORKER_IDLE_DOES_NOT_HOLD_PROCESS").toBe(0);
    expect(await new Response(child.stdout).text()).toBe("committed\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs every queued microtask and timer callback that is already due. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * The write-tail contract (#4724): `settled()` waits for a write submitted
 * while it waits. `writes` wraps `forward`, whose replies the test settles.
 */
async function settledWaitsForLateWrite(
  writes: (forward: ProcedureCall) => { call: ProcedureCall; settled(): Promise<void> },
) {
  const replies = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let next = 0;
  const tracked = writes((() => replies[next++]!.promise) as ProcedureCall);
  void tracked.call("record", "Ithaca");
  let settled = false;
  const waiting = tracked.settled().then(() => {
    settled = true;
  });
  void tracked.call("record", "Penelope").catch(() => {});
  replies[0]!.resolve();
  await drain();
  expect(settled, "SETTLED_WAITS_FOR_WRITE_SUBMITTED_WHILE_WAITING").toBe(false);
  replies[1]!.reject(new Error("refused"));
  await waiting;
  expect(settled, "SETTLED_ONCE_THE_LATE_WRITE_HAS_SETTLED").toBe(true);
}

test("a tracked caller's settled() waits for every write submitted before it settles, including one submitted while it waits", async () => {
  await settledWaitsForLateWrite((forward) => trackedCaller(forward));
});

test("a tracked caller turns a synchronous throw into a rejected write that does not poison the tail", async () => {
  const tracked = trackedCaller(((_name: string, ..._args: unknown[]) => {
    throw new Error("no write channel for Ithaca");
  }) as ProcedureCall);
  await expectRejection(tracked.call("record", "Ithaca"), "no write channel for Ithaca");
  await tracked.settled();
  await tracked.tail();
});

// The tail is a set of the writes still pending, not a chain of every write
// ever recorded (#5115): one write that stalls while 10,000 others settle,
// rejected ones among them, leaves one outstanding write and a tail that still
// waits for it, never poisoned by a rejection.
test("a stalled write stays the only outstanding one while 10,000 others settle (#5115)", async () => {
  const stall = Promise.withResolvers<void>();
  const writes = trackedCaller(
    <T>(name: string, index?: unknown) =>
      (name === "stall"
        ? stall.promise
        : (index as number) % 7 === 0
          ? Promise.reject(new Error("Scylla took this one"))
          : Promise.resolve()) as Promise<T>,
  );
  const stalled = writes.call("stall");
  const others = Array.from({ length: 10_000 }, (_, index) =>
    writes.call("oar", index).catch(() => {}),
  );
  await Promise.all(others);
  expect(writes.outstanding(), "ONLY_THE_STALLED_WRITE_IS_OUTSTANDING").toBe(1);
  const tail = writes.tail();
  expect(writes.tail(), "TAIL_IS_ONE_PROMISE_UNTIL_THE_NEXT_WRITE").toBe(tail);
  let settled = false;
  void tail.then(() => {
    settled = true;
  });
  await Bun.sleep(0);
  expect(settled, "TAIL_WAITS_FOR_THE_STALLED_WRITE").toBe(false);
  stall.resolve();
  await stalled;
  await tail;
  expect(writes.outstanding(), "NOTHING_OUTSTANDING_ONCE_IT_SETTLES").toBe(0);
});

test("read-only app snapshots do not stall behind a held write-worker turn (#5130)", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    const inbox = createInboxStore(f.db);
    const now = Date.now();
    f.db
      .query(
        "INSERT INTO inbox_threads (id, trust_class, source, status, stakes, created_at, last_seen_at) VALUES ('thread-ithaca', 'trusted', 'cli', 'open', 2, ?, ?)",
      )
      .run(now, now);
    const worker = entry(),
      commit = voyage.call("slow", "Ithaca", 400, worker.flag);
    await worker.entered();
    const started = performance.now();
    const snap = inbox.snapshot();
    const exported = inbox.exportState();
    const projection = inbox.projectionForRun("thread-ithaca");
    const elapsedMs = performance.now() - started;
    await commit;
    expect(snap.cursor).toBe(0);
    expect(exported.inbox_items).toEqual([]);
    expect(projection.thread.id).toBe("thread-ithaca");
    // A 400 ms held worker commit does not stall a read snapshot on the app connection.
    expect(elapsedMs, "READ_ONLY_SNAPSHOT_DOES_NOT_STALL_ON_WORKER_TURN").toBeLessThan(200);
  } finally {
    await f.close();
  }
});

test("readSnapshot refuses writes, rolls back query_only bypasses, preserves WAL snapshot isolation, and supports nesting (#5130)", async () => {
  const f = fixture();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log" });
    await voyage.ready;
    await voyage.call("log", "Troy");

    // 1. Direct write inside readSnapshot throws and leaves the DB unchanged without stalling on the worker.
    const worker = entry(),
      commit = voyage.call("slow", "Ithaca", 400, worker.flag);
    await worker.entered();
    const started = performance.now();
    expect(
      () =>
        readSnapshot(f.db, () => {
          f.db.query("INSERT INTO odysseus_log (label) VALUES ('Sirens')").run();
        }),
      "READ_SNAPSHOT_REFUSES_WRITE",
    ).toThrow(/readonly/i);
    expect(
      performance.now() - started,
      "READ_SNAPSHOT_WRITE_REFUSAL_DOES_NOT_WAIT_ON_WORKER",
    ).toBeLessThan(200);

    // 2. Even toggling PRAGMA query_only = OFF via Database.prototype.exec is caught by total_changes() and rolled back.
    expect(
      () =>
        readSnapshot(f.db, () => {
          Database.prototype.exec.call(f.db, "PRAGMA query_only = OFF");
          Database.prototype.exec.call(f.db, "INSERT INTO odysseus_log (label) VALUES ('Lotus')");
        }),
      "READ_SNAPSHOT_REFUSES_BYPASSED_WRITE",
    ).toThrow(/mutated/i);
    await commit;
    expect(f.log(), "READ_SNAPSHOT_REFUSED_WRITES_NOT_COMMITTED").toEqual(["Troy", "Ithaca"]);

    // 3. Snapshot isolation across a concurrent writer + nested readSnapshot + readSnapshot inside an outer write transaction.
    const other = new Database(f.path);
    other.exec("PRAGMA busy_timeout = 0");
    try {
      const seen = readSnapshot(f.db, () => {
        const first = f.log();
        other.query("INSERT INTO odysseus_log (label) VALUES ('Phaeacia')").run();
        const nested = readSnapshot(f.db, () => f.log());
        return { first, nested };
      });
      expect(seen.first, "READ_SNAPSHOT_SEES_INITIAL_STATE").toEqual(["Troy", "Ithaca"]);
      expect(seen.nested, "NESTED_READ_SNAPSHOT_KEEPS_ISOLATION").toEqual(["Troy", "Ithaca"]);
      expect(f.log(), "CONCURRENT_WRITE_VISIBLE_AFTER_SNAPSHOT").toEqual([
        "Troy",
        "Ithaca",
        "Phaeacia",
      ]);
    } finally {
      other.close();
    }

    // 4. Calling readSnapshot inside an outer writing transaction blocks writes only inside readSnapshot and restores writability after.
    f.db
      .transaction(() => {
        const count = readSnapshot(f.db, () => {
          expect(() =>
            f.db.query("INSERT INTO odysseus_log (label) VALUES ('Charybdis')").run(),
          ).toThrow(/readonly/i);
          return f.log().length;
        });
        expect(count).toBe(3);
        f.db.query("INSERT INTO odysseus_log (label) VALUES ('Ogygia')").run();
      })
      .immediate();
    expect(f.log(), "OUTER_WRITE_TX_REMAINS_WRITABLE_AFTER_READ_SNAPSHOT").toEqual([
      "Troy",
      "Ithaca",
      "Phaeacia",
      "Ogygia",
    ]);
  } finally {
    await f.close();
  }
});

test("typed procedureCaller checks procedure names/args at compile time and revives registered domain errors centrally (#5133)", async () => {
  class RegisteredProbeError extends Error {
    constructor(
      readonly reason: string,
      message: string,
    ) {
      super(message);
    }
  }
  registerWireError(
    "OdysseusProbeError",
    (wire) => new RegisteredProbeError(String(wire.fields.reason ?? ""), wire.message),
  );

  const f = fixture();
  try {
    const call = procedureCaller(f.db, probe, { table: "odysseus_log" }, f.writer);
    // Valid typed calls infer exact return types from probe.setup().
    const logged: number = await call("log", "Ithaca");
    expect(logged).toBe(1);
    const level: number = await call("level");
    expect(level).toBe(2);

    // Compile-time checks: misspelled names and wrong argument types must fail tsc --noEmit.
    const compileChecks = async () => {
      // @ts-expect-error misspelled procedure name
      await call("logg", "Ithaca");
      // @ts-expect-error wrong argument type (number instead of string)
      await call("log", 42);
      // @ts-expect-error missing required argument
      await call("log");
      // @ts-expect-error return type mismatch (log returns number, not string)
      const wrong: string = await call("log", "Ithaca");
      return wrong;
    };
    void compileChecks;

    // Centralized wire error registry revives registered errors with exact class and fields
    // without passing a per-channel revive callback.
    const revived = (await expectRejection(
      call("refuseNamed", "Scylla blocks the strait"),
      RegisteredProbeError,
      "CENTRAL_CODEC_REVIVES_CLASS",
    )) as RegisteredProbeError;
    expect(revived.reason, "CENTRAL_CODEC_PRESERVES_FIELDS").toBe("odysseus_refused");
    expect(revived.message).toBe("Scylla blocks the strait");
  } finally {
    await f.close();
  }
});

/** Takes the write lock on a fresh connection without waiting: SQLite's refusal, or null once the lock is free. */
function writeLockRefusal(path: string): string | null {
  const raw = new Database(path);
  try {
    raw.exec("PRAGMA busy_timeout = 0");
    raw.exec("BEGIN IMMEDIATE");
    raw.exec("ROLLBACK");
    return null;
  } catch (error) {
    return String(error);
  } finally {
    raw.close();
  }
}

/** Holds back every worker's real terminate until `exit()`, as a thread still in fsync exits late. */
function lateThreadExit() {
  const terminate = Worker.prototype.terminate,
    descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "terminate")!;
  const held: (() => void)[] = [],
    requested = Promise.withResolvers<void>();
  const spy = spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
    held.push(() => Reflect.apply(terminate, this, []));
    requested.resolve();
  });
  const exit = () => {
    for (const run of held.splice(0)) run();
  };
  return {
    requested: requested.promise,
    exit,
    restore() {
      exit();
      spy.mockRestore();
      Object.defineProperty(Worker.prototype, "terminate", descriptor);
    },
  };
}

test("every writer close() settles only once its connection has released the database file (#4369)", async () => {
  const f = fixture(),
    late = lateThreadExit();
  try {
    const voyage = f.writer.channel(probe, { table: "odysseus_log", outliveClose: true });
    await voyage.ready;
    await voyage.call("log", "Ithaca");
    const first = f.writer.close().then(() => writeLockRefusal(f.path));
    await late.requested;
    // The worker has replied; its connection outlived the close and the thread has not exited.
    expect(writeLockRefusal(f.path), "FORCED_CONNECTION_OUTLIVES_ITS_CLOSE").toContain(
      "database is locked",
    );
    const second = f.writer.close().then(() => writeLockRefusal(f.path));
    // A close() that does not wait for the thread settles now, while the lock is still held.
    await drain();
    late.exit();
    expect(await first, "WRITER_CLOSE_SETTLES_AFTER_CONNECTION_RELEASE").toBeNull();
    expect(await second, "EVERY_WRITER_CLOSE_CALLER_WAITS_FOR_RELEASE").toBeNull();
  } finally {
    late.restore();
    await f.close();
  }
});

test("closing a writer whose worker thread already exited settles at once (#4369)", async () => {
  const f = fixture(),
    send = Worker.prototype.postMessage,
    descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage")!;
  let worker: Worker | undefined,
    outcome = "waiting";
  const messages = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    ...args: [message: unknown, options?: StructuredSerializeOptions | Transferable[]]
  ) {
    // oxlint-disable-next-line typescript/no-this-alias -- Retain the writer's actual Worker to stop it from outside.
    worker ??= this;
    return Reflect.apply(send, this, args);
  });
  try {
    await f.writer.channel(probe, { table: "odysseus_log" }).ready;
    messages.mockRestore();
    Object.defineProperty(Worker.prototype, "postMessage", descriptor);
    const exited = new Promise((resolve) =>
      worker!.addEventListener("close", resolve, { once: true }),
    );
    worker!.terminate();
    await exited;
    // Failure maximum: a close() waiting for an exit that already happened never settles.
    outcome = await Promise.race([
      f.writer.close().then(() => "closed"),
      Bun.sleep(watchdogMs(5000)).then(() => "waiting"),
    ]);
    expect(outcome, "CLOSE_AFTER_THREAD_EXIT_SETTLES").toBe("closed");
  } finally {
    messages.mockRestore();
    Object.defineProperty(Worker.prototype, "postMessage", descriptor);
    // A close() that never settles must not hold the test past the assertion that reports it.
    if (outcome === "closed") await f.close();
    else {
      f.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

for (const late of [false, true])
  test(`a cleanup guard bounds a writer close whose thread has not exited late=${late} (#4369)`, async () => {
    const f = fixture(),
      thread = lateThreadExit();
    let clock: ReturnType<typeof storageDeadlineClock> | undefined,
      closing: Promise<void> | undefined;
    try {
      await f.writer.channel(probe, { table: "odysseus_log" }).ready;
      clock = storageDeadlineClock();
      let outcome: unknown;
      closing = f.writer.close();
      const guard = () =>
        guardSqliteCleanup([f.writer], closing!).catch((error) => {
          outcome = error;
        });
      // The late arm installs the guard once close() already waits for the thread.
      let guarded = late ? undefined : guard();
      await thread.requested;
      guarded ??= guard();
      clock.expire();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(outcome, "CLEANUP_GUARD_BOUNDS_WRITER_THREAD_EXIT").toBeInstanceOf(
        StorageSettlementIndeterminate,
      );
      thread.exit();
      await closing;
      await guarded;
    } finally {
      clock?.restore();
      thread.restore();
      await closing;
      await f.close();
    }
  });

test("queued channel registrations prefetch modules while preserving arrival order and failure isolation", async () => {
  const f = fixture();
  try {
    const first = f.writer.channel(probe, { table: "odysseus_log" });
    const missing = f.writer.channel(
      {
        url: new URL("./fixtures/nonexistent-write-worker-module.js", import.meta.url).href,
        setup: () => ({}),
      },
      undefined,
    );
    const second = f.writer.channel(probe, { table: "odysseus_log" });
    const firstWrite = first.call("log", "Ithaca-first");
    const secondWrite = second.call("log", "Ithaca-second");
    await expectRejection(missing.ready, /cannot find|enoent|module/i);
    await Promise.all([first.ready, second.ready, firstWrite, secondWrite]);
    expect(f.log(), "PREFETCHED_CHANNELS_KEEP_ARRIVAL_ORDER").toEqual([
      "Ithaca-first",
      "Ithaca-second",
    ]);
  } finally {
    await f.close();
  }
});
