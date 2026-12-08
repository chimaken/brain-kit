import { expect, test } from "bun:test";
import { expectRejection } from "./helpers/expect-rejection.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createClaudeWorkerState } from "../../ui-backend-claude/src/worker-state.js";
import { createStateLedger } from "../../host-runtime/src/server/worker-state-budget.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { createUiDb } from "../src/db/client.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { journalStatement } from "../src/brain/journal-store.js";
import { createTurnReverts } from "../src/brain/turn-revert.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { recordGovernanceEvent, queryGovernanceEvents } from "../src/governance/events.js";

function fixture(capBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-memory-history-")),
    brain = join(root, "brain"),
    saved = join(root, "config"),
    path = join(root, "ui.db");
  mkdirSync(brain);
  mkdirSync(saved);
  const project = `projects/${brain.replace(/[^a-zA-Z0-9]/g, "-")}`,
    memory = join(saved, project, "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "voyage.md"), Buffer.from([65, 13, 10, 255]), { mode: 0o600 });
  const native = createNativeJournalFixture(brain, root),
    db = createUiDb(path);
  let journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: path,
    objectsRoot: join(root, "objects"),
    capBytes,
  });
  db.query(
    "INSERT INTO sessions (id,title,created_at,last_active_at) VALUES ('ithaca','Homeward',1,1)",
  ).run();
  const states: ReturnType<typeof createClaudeWorkerState>[] = [];
  function worker(id: string) {
    const state = createClaudeWorkerState(
      brain,
      { CLAUDE_CONFIG_DIR: saved },
      { ledger: createStateLedger() },
    );
    states.push(state);
    const temporary = join(root, id);
    mkdirSync(temporary);
    state.populate(temporary);
    return {
      state,
      temporary,
      notes: join(temporary, project, "memory"),
      persist() {
        return state.persist(temporary, undefined, (change, save) =>
          journal.persistClaudeMemory(id, change, save),
        );
      },
    };
  }
  const begin = (id: string) =>
    journal.begin(
      id,
      {
        sessionId: "ithaca",
        actor: "interactive",
        model: "odysseus-model",
        profile: "governed",
        policyHash: "recorded-policy",
      },
      () => {},
    );
  const reverts = () =>
    createTurnReverts(db, {
      brainPath: brain,
      journal,
      gate: createWriterGate(db, brain, { pollMs: 1 }),
      lock: createKeyedLock(),
      isAuthorized: (id) => id === "odysseus",
      refresh() {},
    });
  return {
    root,
    brain,
    saved,
    memory,
    db,
    get journal() {
      return journal;
    },
    worker,
    begin,
    reverts,
    async reopen() {
      await journal.close();
      journal = createTurnJournal(db, {
        nativeManager: native.manager,
        brainPath: brain,
        dbPath: path,
        objectsRoot: join(root, "objects"),
        capBytes,
      });
      await journal.ready;
    },
    async close() {
      for (const state of states) state.release();
      await journal.close();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("real populate/persist retains created and replaced external notes with taint, replay and user revert/Undo", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    recordGovernanceEvent(f.db, {
      kind: "taint",
      sessionId: "ithaca",
      turnId: "return",
      actor: "interactive",
      model: "odysseus-model",
      profile: "governed",
      payload: {
        source: "user_marked",
        tool: "fixture",
        detail: "Recorded untrusted voyage report",
      },
    });
    const w = f.worker("return"),
      after = Buffer.from([66, 10, 0, 255]);
    writeFileSync(join(w.notes, "voyage.md"), after);
    writeFileSync(join(w.notes, "athena.md"), "Counsel\r\n");
    writeFileSync(join(f.brain, "content.md"), "Unrelated content\n");
    await w.persist();
    await f.journal.finish("return");
    await f.reopen();
    const details = f.journal.details("ithaca", "return")!;
    const notes = details.changes.filter((c) => c.scope === "claude_memory");
    expect(notes.length, "MEMORY_REAL_PERSIST_REACHES_RETAINED_JOURNAL").toBe(2);
    expect(details.summary).toMatchObject({
      state: "complete",
      changedFiles: 3,
      steeringFiles: 2,
      model: "odysseus-model",
      profile: "governed",
    });
    expect(
      notes.filter((c) => !(c.class === "steering" && c.tainted && c.taintSourceEventId)),
    ).toEqual([]);
    expect(notes.find((c) => c.path.endsWith("athena.md"))?.before).toBeNull();
    const replaced = notes.find((c) => c.path.endsWith("voyage.md"))!;
    expect(f.journal.version("ithaca", "return", replaced.sequence, "before")!.bytes(32)).toEqual(
      Buffer.from([65, 13, 10, 255]),
    );
    expect(f.journal.version("ithaca", "return", replaced.sequence, "after")!.bytes(32)).toEqual(
      after,
    );
    expect(
      queryGovernanceEvents(f.db, {
        sessionId: "ithaca",
        turnId: "return",
        kinds: ["steering_change"],
        limit: 100,
      }).length,
    ).toBe(2);
    expect(JSON.stringify(details)).not.toContain(f.saved);
    expect(f.journal.details("other", "return")).toBeNull();
    const r = f.reverts();
    await expectRejection(
      r.start("odysseus", "ithaca", "return", {
        id: "memory_forged_0001",
        path: join(f.memory, "voyage.md"),
      }),
      "No retained eligible paths",
    );
    await expectRejection(r.start("agent", "ithaca", "return", { id: "memory_agent_0001" }));
    const receipt = await r.start("odysseus", "ithaca", "return", {
      id: "memory_revert_0001",
      path: replaced.path,
    });
    await r.idle(receipt.id);
    expect(
      r.receipt(receipt.id, "odysseus", "ithaca", "return")?.state,
      "MEMORY_REVERT_SUCCEEDS_FROM_PRIVATE_RETAINED_MAPPING",
    ).toBe("complete");
    expect(readFileSync(join(f.memory, "voyage.md"))).toEqual(Buffer.from([65, 13, 10, 255]));
    expect(readFileSync(join(f.brain, "content.md"), "utf8")).toBe("Unrelated content\n");
    const undo = await r.start("odysseus", "ithaca", receipt.journalTurnId, {
      id: "memory_undo_00001",
    });
    await r.idle(undo.id);
    expect(readFileSync(join(f.memory, "voyage.md"))).toEqual(after);
    const created = await r.start("odysseus", "ithaca", "return", {
      id: "memory_create_revert",
      path: "claude-memory://athena.md",
    });
    await r.idle(created.id);
    expect(existsSync(join(f.memory, "athena.md"))).toBe(false);
    const undoCreated = await r.start("odysseus", "ithaca", created.journalTurnId, {
      id: "memory_creation_undo",
    });
    await r.idle(undoCreated.id);
    const whole = await r.start("odysseus", "ithaca", "return", { id: "memory_whole_turn" });
    await r.idle(whole.id);
    expect(
      r.receipt(whole.id, "odysseus", "ithaca", "return")?.state,
      "MEMORY_WHOLE_TURN_RECOVERS_CONTENT_AND_EXTERNAL_NOTES",
    ).toBe("complete");
    expect(readFileSync(join(f.memory, "voyage.md"))).toEqual(Buffer.from([65, 13, 10, 255]));
    expect(existsSync(join(f.memory, "athena.md"))).toBe(false);
    expect(existsSync(join(f.brain, "content.md"))).toBe(false);
    await r.close();
  } finally {
    await f.close();
  }
});

test("peer persistence refuses only the stale note, retains successful notes and a stale reviewed revert preserves peer bytes", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    const stale = f.worker("return");
    await f.begin("athena");
    const peer = f.worker("athena");
    writeFileSync(join(peer.notes, "voyage.md"), "Peer counsel\n");
    await peer.persist();
    await f.journal.finish("athena");
    writeFileSync(join(stale.notes, "voyage.md"), "Stale counsel\n");
    writeFileSync(join(stale.notes, "telemachus.md"), "Independent\n");
    await expectRejection(stale.persist(), "changed concurrently");
    await f.journal.finish("return");
    expect(
      readFileSync(join(f.memory, "voyage.md"), "utf8"),
      "MEMORY_PEER_PERSIST_IS_NEVER_OVERWRITTEN",
    ).toBe("Peer counsel\n");
    expect(readFileSync(join(f.memory, "telemachus.md"), "utf8")).toBe("Independent\n");
    expect(f.journal.details("ithaca", "return")?.summary.state).toBe("partial");
    expect(f.journal.details("ithaca", "return")?.changes.map((c) => c.path)).not.toContain(
      "claude-memory://voyage.md",
    );
    const partialReverts = f.reverts();
    expect(
      partialReverts
        .plan("ithaca", "return")
        .paths.find((item) => item.path === "claude-memory://telemachus.md")?.state,
      "MEMORY_PARTIAL_SAVE_RETAINS_KNOWN_SUCCESSFUL_RECOVERY",
    ).toBe("eligible");
    await partialReverts.close();
    writeFileSync(join(f.memory, "voyage.md"), "Later peer\n");
    const r = f.reverts(),
      receipt = await r.start("odysseus", "ithaca", "athena", {
        id: "memory_stale_0001",
        path: "claude-memory://voyage.md",
      });
    await r.idle(receipt.id);
    expect(
      r.receipt(receipt.id, "odysseus", "ithaca", "athena")?.paths[0]?.state,
      "MEMORY_STALE_REVERT_PRESERVES_LATER_SAVE",
    ).toBe("conflict");
    expect(readFileSync(join(f.memory, "voyage.md"), "utf8")).toBe("Later peer\n");
    await r.close();
  } finally {
    await f.close();
  }
});

test("interruption after memory commit retains staged versions and reports unconfirmed persistence after reopen", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    const w = f.worker("return");
    writeFileSync(join(w.notes, "voyage.md"), "Saved before interruption\n");
    await expectRejection(
      w.state.persist(w.temporary, undefined, (change, save) =>
        f.journal.persistClaudeMemory("return", change, () => {
          save();
          throw Error("interrupted finalization");
        }),
      ),
      "interrupted finalization",
    );
    // Model abrupt owner loss before the exception handler could finalize the
    // turn. The staged receipt and raw file are the already-durable facts;
    // successor initialization must not infer whether the save committed.
    await f.journal.writeOperation([
      journalStatement(
        "UPDATE turn_journal_turns SET state='recording',missing='[]',failure='',pid=2147483647,pid_start='',ended_at=NULL WHERE turn_id='return'",
      ),
    ]);
    await f.reopen();
    const details = f.journal.details("ithaca", "return")!;
    expect(details.summary.state).toBe("partial");
    expect(details.summary.changedFiles, "MEMORY_RESTART_UNCONFIRMED_COUNT_IS_UNKNOWN").toBeNull();
    expect(details.changes).toEqual([]);
    expect(details.missing, "MEMORY_UNCONFIRMED_SAVE_NEVER_CLAIMS_COMPLETE_HISTORY").toContainEqual(
      { path: "claude-memory://voyage.md", reason: "memory_persistence_unconfirmed" },
    );
    expect(readFileSync(join(f.memory, "voyage.md"), "utf8")).toBe("Saved before interruption\n");
    expect(
      f.db.query("SELECT count(*) AS n FROM turn_journal_object_refs WHERE turn_id='return'").get(),
      "MEMORY_UNCONFIRMED_RAW_VERSIONS_REMAIN_PINNED",
    ).toEqual({ n: 2 });
  } finally {
    await f.close();
  }
});

test("memory staging overflow refuses before publication and cannot promise a retained successful change", async () => {
  const f = fixture(1024 * 1024);
  try {
    await f.begin("return");
    const w = f.worker("return");
    writeFileSync(join(w.notes, "voyage.md"), Buffer.alloc(2 * 1024 * 1024, 65));
    await expectRejection(w.persist());
    await f.journal.finish("return");
    expect(
      readFileSync(join(f.memory, "voyage.md")),
      "MEMORY_CAPACITY_REFUSES_BEFORE_SAVED_BYTES_CHANGE",
    ).toEqual(Buffer.from([65, 13, 10, 255]));
    expect(f.journal.details("ithaca", "return")?.changes).toEqual([]);
    expect(f.journal.details("ithaca", "return")?.summary.state).toBe("partial");
  } finally {
    await f.close();
  }
});

test("changed saved-store identity refuses user memory recovery while keeping its replacement untouched", async () => {
  const { renameSync } = await import("node:fs");
  const f = fixture();
  try {
    await f.begin("return");
    const w = f.worker("return");
    writeFileSync(join(w.notes, "voyage.md"), "Saved by turn\n");
    await w.persist();
    await f.journal.finish("return");
    renameSync(f.memory, `${f.memory}-held`);
    mkdirSync(f.memory);
    writeFileSync(join(f.memory, "voyage.md"), "Replacement store\n");
    const r = f.reverts(),
      receipt = await r.start("odysseus", "ithaca", "return", {
        id: "memory_store_0001",
        path: "claude-memory://voyage.md",
      });
    await r.idle(receipt.id);
    expect(
      r.receipt(receipt.id, "odysseus", "ithaca", "return")?.paths[0]?.state,
      "MEMORY_STORE_IDENTITY_FENCES_REPLACEMENT",
    ).toBe("conflict");
    expect(readFileSync(join(f.memory, "voyage.md"), "utf8")).toBe("Replacement store\n");
    await r.close();
  } finally {
    await f.close();
  }
});

test("uninspectable native copy-out marks external memory unavailable before any per-note save callback", async () => {
  const { symlinkSync } = await import("node:fs");
  const f = fixture();
  try {
    await f.begin("return");
    const w = f.worker("return");
    symlinkSync(join(f.memory, "voyage.md"), join(w.notes, "untrusted.md"));
    await expectRejection(w.persist());
    await f.journal.finish("return");
    const details = f.journal.details("ithaca", "return")!;
    expect(details.summary.state, "MEMORY_PRECALLBACK_FAILURE_IS_PARTIAL").toBe("partial");
    expect(details.summary.changedFiles).toBeNull();
    expect(details.missing).toContainEqual({
      path: "claude-memory://",
      reason: "memory_persistence_unconfirmed",
    });
    expect(details.changes).toEqual([]);
    expect(readFileSync(join(f.memory, "voyage.md"))).toEqual(Buffer.from([65, 13, 10, 255]));
  } finally {
    await f.close();
  }
});

// Journal commits run off the event loop (#2814): persistence a caller does
// not await still completes its record before the turn it belongs to ends.
test("a memory save in flight when its turn finishes is recorded before the turn ends", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    const w = f.worker("return");
    writeFileSync(join(w.notes, "voyage.md"), "Athena remembers the crossing.\n");
    const saving = w.persist();
    await f.journal.finish("return");
    await saving;
    const details = f.journal.details("ithaca", "return")!;
    expect(details.summary, "MEMORY_SAVE_IN_FLIGHT_RECORDED_BEFORE_FINISH").toMatchObject({
      state: "complete",
      changedFiles: 1,
      steeringFiles: 1,
    });
    expect(details.changes.map((change) => change.path)).toEqual(["claude-memory://voyage.md"]);
    expect(details.missing).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a memory save requested after its turn's finish is refused before it saves", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    const w = f.worker("return");
    writeFileSync(join(w.notes, "voyage.md"), "Too late for the crossing.\n");
    const finishing = f.journal.finish("return"),
      late = w.persist();
    await finishing;
    await expectRejection(late, "memory persistence requires an active turn");
    expect(
      readFileSync(join(f.memory, "voyage.md")),
      "MEMORY_LATE_SAVE_REFUSED_BEFORE_SAVED_BYTES_CHANGE",
    ).toEqual(Buffer.from([65, 13, 10, 255]));
    expect(f.journal.details("ithaca", "return")!.changes).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a memory record made while an observation of its turn commits takes the next free sequence", async () => {
  const { lstatSync } = await import("node:fs");
  const f = fixture();
  try {
    await f.begin("return");
    await f.begin("athena");
    writeFileSync(join(f.brain, "harbour.md"), "Ithaca in sight\n");
    const info = lstatSync(f.memory),
      target = {
        directory: f.memory,
        device: String(info.dev),
        inode: String(info.ino),
        note: "counsel.md",
      };
    let recorded: Promise<void> | undefined;
    // Turns are observed one after another: while "athena"'s observation is
    // committing, record its memory note behind a commit submitted first.
    const stop = f.journal.onObservation((turnId) => {
      if (turnId === "return" && !recorded)
        recorded = f.journal
          .writeOperation([])
          .then(() =>
            f.journal.recordClaudeMemory(
              "athena",
              "claude-memory://counsel.md",
              target,
              null,
              null,
            ),
          );
    });
    await f.journal.observe();
    await recorded;
    stop();
    await f.journal.finish("return");
    await f.journal.finish("athena");
    const sequences = f.journal
      .details("ithaca", "athena")!
      .changes.map((change) => [change.path, change.sequence]);
    expect(sequences, "MEMORY_RECORD_NEVER_REUSES_AN_OBSERVED_SEQUENCE").toEqual([
      ["harbour.md", 1],
      ["claude-memory://counsel.md", 2],
    ]);
  } finally {
    await f.close();
  }
});

test("a private memory version pins only its owner beside an unrelated active turn", async () => {
  const f = fixture();
  try {
    await f.begin("return");
    await f.begin("peer");
    const worker = f.worker("return");
    writeFileSync(join(worker.notes, "voyage.md"), "Athena guides Odysseus.");
    await worker.persist();
    const pins = f.db
      .query(
        "SELECT DISTINCT turn_id FROM turn_journal_object_refs WHERE hash IN (SELECT json_extract(after_json,'$.hash') FROM turn_journal_changes WHERE turn_id='return' AND scope='claude_memory') ORDER BY turn_id",
      )
      .all();
    expect(pins, "PRIVATE_MEMORY_PINS_ONLY_ITS_OWNER").toEqual([{ turn_id: "return" }]);
    expect(
      f.journal
        .details("ithaca", "peer")!
        .changes.filter((change) => change.scope === "claude_memory"),
    ).toEqual([]);
  } finally {
    await f.close();
  }
});
