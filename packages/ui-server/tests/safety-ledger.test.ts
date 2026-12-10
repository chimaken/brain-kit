import { expectRejection } from "./helpers/expect-rejection";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createSafetyCollector } from "../src/governance/safety-collector";
import {
  safetyCatalogCreated,
  safetyProjection,
  safetyRecords,
  pruneSafetyDetail,
} from "../src/governance/safety-store";
import { governanceEventRow } from "../src/governance/events";
import * as procedures from "../src/governance/event-writes";
import * as decisions from "./fixtures/safety-decision-seed";
import { openDialogue, bindDialogue } from "../src/ws/dialogue-storage";
import { until } from "../../../tests/helpers/until";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-safety-ledger-")),
    path = join(root, "ui.db");
  const db = createUiDb(path),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  return {
    root,
    path,
    db,
    writer,
    writes,
    async close() {
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
async function fresh(
  f: ReturnType<typeof fixture>,
  turnId = "voyage",
  sessionId = "ithaca",
  backendId = "claude",
) {
  const bindingId = crypto.randomUUID();
  await f.writes.safetyBegin({
    turnId,
    bindingId,
    sessionId: null,
    principalId: "odysseus",
    backendId,
    at: 0,
  });
  f.db
    .query("INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES(?,0,0,?)")
    .run(sessionId, backendId);
  f.db
    .query(
      "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES(?,'odysseus',0)",
    )
    .run(sessionId);
  safetyCatalogCreated(f.db, sessionId, "odysseus", turnId);
  await f.writes.bind(turnId, sessionId);
  const collector = createSafetyCollector(f.db, f.writes, {
    turnId,
    bindingId,
    sessionId: () => sessionId,
    backendId,
    signal: new AbortController().signal,
    shellProxied: () => true,
    brainPath: "/srv/ithaca",
  });
  await collector.ready(backendId, 1);
  return { bindingId, collector };
}
const triggers = (f: ReturnType<typeof fixture>, sid = "ithaca") =>
  safetyRecords(f.db, sid).filter((r) => r.kind === "occurrence");

test("durable pending capacity is shared by a session and its adopted provisional collection", async () => {
  const f = fixture();
  try {
    await fresh(f);
    openDialogue(f.db, {
      conversationId: "target-voice",
      principalId: "odysseus",
      epoch: 1,
      providerId: "voice",
      sessionId: "ithaca",
    });
    const scout = openDialogue(f.db, {
      conversationId: "scout-voice",
      principalId: "odysseus",
      epoch: 1,
      providerId: "voice",
    });
    await f.writes.safetyBegin({
      turnId: "scout",
      bindingId: "scout-binding",
      sessionId: null,
      principalId: "odysseus",
      historyOwnerId: scout.id,
      backendId: "claude",
      at: 0,
    });
    bindDialogue(f.db, "scout-voice", "odysseus", "ithaca");
    const calls = f.writer.channel(procedures, undefined);
    const row = (turnId: string) =>
      governanceEventRow({
        kind: "taint",
        turnId,
        sessionId: turnId === "voyage" ? "ithaca" : null,
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null },
      });
    for (let n = 0; n < 256; n++)
      await calls.call("safetyReserve", row(n % 2 ? "voyage" : "scout"), `reserved-${n}`, 100);
    expect(f.writes.safety("voyage", "ithaca").pendingCount).toBe(256);
    await expectRejection(
      calls.call("safetyReserve", row("scout"), "overflow", 100),
      "Safety pending capacity exhausted",
      "ADOPTED_COLLECTION_SHARES_PENDING_LIMIT",
    );
    expect(f.db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: 256 });
  } finally {
    await f.close();
  }
});

test("complete durable aggregate retains B/C after a committed decision for A, independently of pruned pages", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    expect(
      f.writes.safety("voyage", "ithaca").restriction,
      "SAFETY_NEW_CONNECTED_COLLECTION_CAN_BE_NORMAL",
    ).toBe("normal");
    for (const id of ["A", "B", "C"]) {
      await collector.begin(id, "WebFetch", { url: "https://ithaca.invalid/notice" });
      await collector.result(id, "WebFetch", "Ithaca", true);
    }
    const [a, b, c] = triggers(f),
      seed = f.writer.channel(decisions, undefined);
    await seed.call("seed", a!.id, "ithaca");
    const remaining = f.writes.safety("voyage", "ithaca");
    expect(remaining.unresolvedCount, "SAFETY_REMAINING_TRIGGER_RESTRICTION").toBe(2);
    expect(remaining.restriction, "SAFETY_REMAINING_TRIGGER_RESTRICTION").toBe("restricted");
    expect(remaining.earliestUnresolvedId).toBe(b!.id);
    pruneSafetyDetail(f.db, Number.MAX_SAFE_INTEGER);
    expect(safetyRecords(f.db, "ithaca", 1)[0]?.detailPruned).toBe(true);
    expect(
      f.writes.safety(null, "ithaca").unresolvedCount,
      "SAFETY_DETAIL_PRUNING_NEVER_CLEARS",
    ).toBe(2);
    await seed.call("seed", b!.id, "ithaca");
    expect(f.writes.safety(null, "ithaca").unresolvedCount).toBe(1);
    await seed.call("seed", c!.id, "ithaca");
    expect(f.writes.safety(null, "ithaca").restriction).toBe("normal");
  } finally {
    await f.close();
  }
});

test("real upgrade classifies old sessions both with and without first-taint rows", async () => {
  const f = fixture();
  await f.writer.close();
  try {
    f.db.exec("PRAGMA foreign_keys=OFF");
    // A database from before 081 also predates the Google state (099-101), whose
    // views and triggers read the safety tables, so it goes and replays too.
    for (const type of ["trigger", "view", "index", "table"]) {
      const google = f.db
        .query("SELECT name FROM sqlite_master WHERE type=? AND name LIKE 'google_%'")
        .all(type) as { name: string }[];
      for (const { name } of google) f.db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
    }
    f.db
      .query(
        "DELETE FROM _migrations WHERE filename IN ('111_google_session_state.sql','112_google_allowance_invalidation.sql','113_google_restriction_continuity.sql')",
      )
      .run();
    const triggers = f.db
      .query("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'safety_%'")
      .all() as { name: string }[];
    for (const { name } of triggers) f.db.exec(`DROP TRIGGER ${name}`);
    const tables = f.db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'safety_%'")
      .all() as { name: string }[];
    for (const { name } of tables) f.db.exec(`DROP TABLE ${name}`);
    // 085, 089 and 104 extend the safety tables 081 recreates, so they replay
    // with them; 089's column on dialogue_owners goes too.
    f.db.exec("ALTER TABLE dialogue_owners DROP COLUMN principal_account");
    f.db
      .query(
        "DELETE FROM _migrations WHERE filename IN ('081_session_safety.sql','085_safety_recording_containment.sql','089_safety_durable_account.sql','104_safety_tool_reuse.sql')",
      )
      .run();
    f.db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('legacy-clean',0,0),('legacy-tainted',0,0); INSERT INTO dialogue_owners(id,principal_id,session_id,generation,coverage,created_at) VALUES('legacy-provisional','odysseus',NULL,1,'complete',0)",
    );
    f.db
      .query(
        "INSERT INTO governance_events(session_id,turn_id,at,kind,schema_version,actor,payload) VALUES('legacy-tainted','old-turn',0,'taint',1,'interactive',?)",
      )
      .run(JSON.stringify({ source: "web_fetch", tool: "WebFetch", detail: null }));
    f.db.close();
    const restored = createUiDb(f.path),
      replayWriter = openSqliteWriter(restored),
      replayWrites = createGovernanceWrites(restored, replayWriter);
    try {
      const clean = safetyProjection(restored, null, "legacy-clean"),
        tainted = safetyProjection(restored, null, "legacy-tainted");
      expect(clean.restriction, "SAFETY_LEGACY_NO_ROW_IS_NOT_CLEAN").toBe("restricted");
      expect(clean.coverage.state).toBe("incomplete");
      expect(clean.unresolvedCount).toBe(0);
      expect(tainted.unresolvedCount, "SAFETY_LEGACY_ROW_MIGRATES_AS_ONE_KNOWN_EVENT").toBe(1);
      expect(tainted.coverage.state).toBe("incomplete");
      expect(tainted.coverage.epochs.some((e) => e.reason === "missing_historical_signals")).toBe(
        true,
      );
      await replayWrites.safetyBegin({
        turnId: "legacy-provisional-resume",
        bindingId: crypto.randomUUID(),
        historyOwnerId: "legacy-provisional",
        principalId: "odysseus",
        sessionId: null,
        backendId: "claude",
        at: 1,
      });
      await replayWrites.safetyReady("legacy-provisional-resume", "claude", 1);
      expect(
        replayWrites.safety("legacy-provisional-resume", null).coverage.state,
        "SAFETY_LEGACY_PROVISIONAL_NO_ROW_IS_NOT_CLEAN",
      ).toBe("incomplete");
    } finally {
      await replayWriter.close();
      restored.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an admitted reservation survives real writer restart as a permanent gap on its chat; a new chat runs", async () => {
  const f = fixture();
  try {
    await fresh(f);
    const row = governanceEventRow({
      kind: "taint",
      turnId: "voyage",
      sessionId: "ithaca",
      actor: "interactive",
      model: null,
      profile: null,
      payload: { source: "web_fetch", tool: "WebFetch", detail: null },
    });
    const channel = f.writer.channel(procedures, undefined);
    await channel.call("safetyReserve", row, "pending-restart", 128);
    expect(f.writes.safety(null, "ithaca").pendingCount).toBe(1);
    await f.writer.close();
    f.db.close();
    const db = createUiDb(f.path),
      writer = openSqliteWriter(db),
      writes = createGovernanceWrites(db, writer);
    try {
      const state = writes.safety(null, "ithaca");
      expect(state.restriction, "SAFETY_PENDING_RESTART_NEVER_APPEARS_NORMAL").toBe("restricted");
      // Boot resolves the reservation itself (#3812): the gap is durable, the latch is not.
      expect(
        state.coverage.epochs.map((e) => e.reason),
        "SAFETY_PENDING_RESTART_KEEPS_A_PERMANENT_GAP",
      ).toContain("host_restart_unknown");
      expect(db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: 0 });
      expect(
        db.query("SELECT failed FROM safety_meta").get(),
        "SAFETY_PENDING_RESTART_RECOVERS_AT_BOOT",
      ).toEqual({ failed: 0 });
      await writes.safetyBegin({
        turnId: "new-chat",
        bindingId: crypto.randomUUID(),
        sessionId: null,
        principalId: "odysseus",
        backendId: "claude",
        at: 1,
      });
      await writes.safetyReady("new-chat", "claude", 1);
      expect(
        writes.safety("new-chat", null).restriction,
        "SAFETY_PENDING_RESTART_LEAVES_NEW_CHATS_NORMAL",
      ).toBe("normal");
    } finally {
      await writer.close();
      db.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("brain row capacity refuses before delivery, keeps the emergency cell, and refuses another chat", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    f.db.query("UPDATE safety_meta SET used_rows=999999").run();
    const refused = await collector
      .begin("overflow", "WebFetch", { url: "https://ithaca.invalid" })
      .then(
        () => null,
        (error) => error,
      );
    expect(String(refused), "SAFETY_CAPACITY_REFUSAL").toContain("capacity");
    // Nothing was delivered, so nothing latched: the emergency cell stays allocated for a real loss notice.
    expect(
      f.db.query("SELECT length(padding) n FROM safety_emergency_reserve").get(),
      "SAFETY_EMERGENCY_CELL_PREALLOCATED",
    ).toEqual({ n: 65536 });
    expect(f.db.query("SELECT failed FROM safety_meta").get()).toEqual({ failed: 0 });
    const another = createGovernanceWrites(f.db, f.writer);
    // A full brain still refuses every new chat: starting one never bypasses capacity.
    await expectRejection(
      another.safetyBegin({
        turnId: "new-chat",
        bindingId: crypto.randomUUID(),
        sessionId: null,
        principalId: "odysseus",
        backendId: "claude",
        at: 1,
      }),
      "capacity",
    );
  } finally {
    await f.close();
  }
});

test("backend change and resume retain epochs; inherited fork restrictions and coverage never reset", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await collector.begin("notice", "WebFetch", { url: "https://ithaca.invalid" });
    await collector.result("notice", "WebFetch", "Ithaca", true);
    await f.writes.safetyEnd("voyage");
    const id = crypto.randomUUID();
    await f.writes.safetyBegin({
      turnId: "resumed",
      bindingId: id,
      sessionId: "ithaca",
      principalId: "odysseus",
      backendId: "pi",
      at: 1,
    });
    expect(f.writes.safety(null, "ithaca").coverage.state).toBe("incomplete");
    await f.writes.safetyReady("resumed", "pi", 1);
    expect(f.writes.safety(null, "ithaca").coverage.epochs.map((e) => e.backendId)).toEqual([
      "claude",
      "pi",
    ]);
    expect(f.writes.safety(null, "ithaca").coverage.epochs[1]?.reason).toBe(
      "backend_history_not_reconstructed",
    );
    await f.writes.safetyBegin({
      turnId: "fork",
      bindingId: crypto.randomUUID(),
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      sourceSessionId: "ithaca",
      at: 2,
    });
    expect(
      f.writes.safety("fork", null).unresolvedCount,
      "SAFETY_FORK_INHERITS_UNRESOLVED_CONTEXT",
    ).toBe(1);
    expect(f.writes.safety("fork", null).restriction).toBe("restricted");
    await f.writes.safetyReady("fork", "claude", 1);
    expect(
      f.writes.safety("fork", null).coverage.state,
      "SAFETY_FORK_ACK_CANNOT_RECONSTRUCT_NATIVE_HISTORY",
    ).toBe("incomplete");
  } finally {
    await f.close();
  }
});

test("a later durable occurrence cannot disappear from the remaining-restriction aggregate", async () => {
  const f = fixture();
  try {
    const { bindingId } = await fresh(f);
    const { occurrence } = await import("../src/governance/occurrence");
    for (const call of ["A", "B", "C"]) {
      const item = occurrence(bindingId, "tool_web_input", call, "finalized");
      await f.writes.firstTaint({
        kind: "taint",
        turnId: "voyage",
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null, occurrence: item },
      });
    }
    const first = triggers(f)[0]!;
    await f.writer.channel(decisions, undefined).call("seed", first.id, "ithaca");
    const projection = f.writes.safety(null, "ithaca");
    expect(projection.unresolvedCount, "SAFETY_DROPPED_LATER_OCCURRENCE_REMAINS_RESTRICTED").toBe(
      2,
    );
    expect(projection.restriction, "SAFETY_DROPPED_LATER_OCCURRENCE_REMAINS_RESTRICTED").toBe(
      "restricted",
    );
  } finally {
    await f.close();
  }
});

test("provisional retirement refuses null-session late callbacks even after private safety detail removal", async () => {
  const f = fixture();
  try {
    const { createPrincipal } = await import("../src/db/principals"),
      { retireChat } = await import("../src/ws/chat-lifecycle");
    const { cleanChatStore } = await import("../src/ws/chat-store-cleanup");
    const principal = createPrincipal(f.db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 60,
    });
    f.db
      .query(
        "INSERT INTO dialogue_owners(id,principal_id,session_id,generation,coverage,created_at) VALUES('provisional',?,NULL,1,'complete',0)",
      )
      .run(principal.id);
    await f.writes.safetyBegin({
      turnId: "provisional-turn",
      bindingId: crypto.randomUUID(),
      historyOwnerId: "provisional",
      principalId: principal.id,
      sessionId: null,
      backendId: "claude",
      at: 0,
    });
    await f.writes.firstTaint({
      kind: "taint",
      turnId: "provisional-turn",
      sessionId: null,
      actor: "interactive",
      model: null,
      profile: null,
      payload: { source: "web_fetch", tool: "WebFetch", detail: null },
    });
    const retired = retireChat(f.db, {
      operationId: "retire-provisional",
      principalId: principal.id,
      target: { ownerId: "provisional" },
      expected: { backendId: null, generation: 1 },
      removableBackends: [],
      at: Date.now(),
    });
    expect(retired.status).toBe("retired");
    if (retired.status !== "retired") throw new Error("Expected retirement");
    cleanChatStore(f.db, retired.lifecycleId, "projections", Date.now());
    expect(
      f.db.query("SELECT COUNT(*) n FROM safety_records").get(),
      "SAFETY_PRIVATE_DETAIL_REMOVED",
    ).toEqual({ n: 0 });
    await f.writer.close();
    const replay = createUiDb(f.path),
      replayWriter = openSqliteWriter(replay),
      replayWrites = createGovernanceWrites(replay, replayWriter);
    try {
      expect(
        replay.query("SELECT COUNT(*) n FROM safety_records").get(),
        "SAFETY_RESTART_NEVER_REIMPORTS_RETIRED_PRIVATE_EVIDENCE",
      ).toEqual({ n: 0 });
      await expectRejection(
        replayWrites.firstTaint({
          kind: "taint",
          turnId: "provisional-turn",
          sessionId: null,
          actor: "interactive",
          model: null,
          profile: null,
          payload: { source: "web_fetch", tool: "WebFetch", detail: null },
        }),
        "retired",
      );
      expect(
        replay.query("SELECT failed FROM safety_meta").get(),
        "SAFETY_RETIRED_CALLBACK_CANNOT_DISABLE_ANOTHER_CHAT",
      ).toEqual({ failed: 0 });
      await replayWrites.safetyBegin({
        turnId: "another-chat",
        bindingId: crypto.randomUUID(),
        principalId: principal.id,
        sessionId: null,
        backendId: "claude",
        at: 1,
      });
    } finally {
      await replayWriter.close();
      replay.close();
    }
  } finally {
    await f.close();
  }
});

test("explicit recording recovery keeps old gaps restricted and re-arms capacity for future collection", async () => {
  const f = fixture();
  try {
    await fresh(f);
    const { recoverSafetyRecording } = await import("../src/governance/safety-store");
    expect(() => recoverSafetyRecording(f.db)).toThrow("Stop all safety producers");
    await f.writes.safetyFail("voyage");
    await f.writes.safetyEnd("voyage");
    recoverSafetyRecording(f.db);
    expect(
      f.writes.safety(null, "ithaca").restriction,
      "SAFETY_RECOVERY_NEVER_CLEARS_HISTORY",
    ).toBe("restricted");
    expect(f.db.query("SELECT length(padding) n FROM safety_emergency_reserve").get()).toEqual({
      n: 65536,
    });
    await createGovernanceWrites(f.db, f.writer).safetyBegin({
      turnId: "after-recovery",
      bindingId: crypto.randomUUID(),
      principalId: "odysseus",
      sessionId: null,
      backendId: "claude",
      at: 1,
    });
  } finally {
    await f.close();
  }
});

test("unbound ceilings refuse overflow without removing unresolved evidence", async () => {
  const f = fixture();
  try {
    await f.writes.safetyBegin({
      turnId: "unbound-first",
      bindingId: crypto.randomUUID(),
      principalId: "odysseus",
      sessionId: null,
      backendId: "claude",
      at: 0,
    });
    await f.writes.firstTaint({
      kind: "taint",
      turnId: "unbound-first",
      sessionId: null,
      actor: "interactive",
      model: null,
      profile: null,
      payload: { source: "web_fetch", tool: "WebFetch", detail: null },
    });
    f.db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1023)
 INSERT INTO safety_collections(id,turn_id,backend_id,started_at,ended,gap,start_revision)
 SELECT 'retained_'||x,'unbound_'||x,'unknown',0,1,'missing_historical_signals','0' FROM n`);
    await expectRejection(
      f.writes.safetyBegin({
        turnId: "overflow",
        bindingId: crypto.randomUUID(),
        principalId: "odysseus",
        sessionId: null,
        backendId: "claude",
        at: 1,
      }),
      "coverage capacity",
    );
    expect(f.writes.safety("unbound-first", null).unresolvedCount).toBe(1);
    expect(f.writes.safety("unbound-first", null).restriction).toBe("restricted");
  } finally {
    await f.close();
  }
});

test("external result segments and multi-URL input keep distinct admission facts", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await collector.begin("pages", "fetch_content", {
      urls: ["https://ithaca.invalid/a", "https://troy.invalid/b"],
    });
    await collector.result("pages", "fetch_content", "A\nB", true, ["A", "B"]);
    await collector.begin("compute", "brain_compute_collect", { job: "voyage" });
    await collector.result("compute", "brain_compute_collect", "A\nB", true, ["A", "B"]);
    const records = triggers(f);
    expect(records.length, "SAFETY_EVERY_EXTERNAL_SEGMENT_RECORDED").toBe(6);
    expect(
      records.every(
        (r) =>
          (r.payload as { occurrence: { admission: { trusted: boolean } } }).occurrence.admission
            .trusted === false,
      ),
    ).toBe(true);
    expect(f.writes.safety(null, "ithaca").unresolvedCount).toBe(6);
  } finally {
    await f.close();
  }
});

test("an edited admission and a newly added explicit mark cannot borrow a prior clean input", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await collector.begin("read", "Read", { file_path: "notes/voyage.md" });
    await collector.begin("read", "Read", { file_path: "workspaces/voyage/map.md" });
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("workspaces/voyage/map.md", null, 0);
    await collector.begin("read", "Read", { file_path: "workspaces/voyage/map.md" });
    await collector.result("read", "Read", "Ithaca", true);
    expect(triggers(f).map((r) => (r.payload as { source: string }).source)).toEqual([
      "workspace_read",
      "user_marked",
    ]);
    await expectRejection(
      collector.begin("read", "Read", { file_path: "workspaces/voyage/map.md" }),
      "already completed",
    );
  } finally {
    await f.close();
  }
});

test("parallel hook deliveries share the same host occurrence and wait for one result commit", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await Promise.all(
      Array.from({ length: 8 }, () =>
        collector.begin("parallel", "Read", { file_path: "workspaces/voyage/map.md" }),
      ),
    );
    expect(triggers(f), "SAFETY_PARALLEL_IDENTICAL_ADMISSION_DEDUPLICATES").toHaveLength(1);
    await Promise.all(
      Array.from({ length: 8 }, () => collector.result("parallel", "Read", "Ithaca", true)),
    );
    expect(safetyRecords(f.db, "ithaca").filter((r) => r.kind === "exposure")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a typed first-turn owner can retire before session_info and cannot create a session afterwards", async () => {
  const f = fixture();
  try {
    const { createPrincipal } = await import("../src/db/principals"),
      { retireChat } = await import("../src/ws/chat-lifecycle");
    const { createSessionCatalog } = await import("../src/ws/session-catalog");
    const principal = createPrincipal(f.db, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 60,
      }),
      bindingId = crypto.randomUUID();
    await f.writes.safetyBegin({
      turnId: "typed-before-name",
      bindingId,
      principalId: principal.id,
      sessionId: null,
      backendId: "claude",
      at: 0,
    });
    const retired = retireChat(f.db, {
      operationId: "retire-before-name",
      principalId: principal.id,
      target: { ownerId: bindingId },
      expected: { backendId: null, generation: 1 },
      removableBackends: [],
      at: Date.now(),
    });
    expect(retired.status, "SAFETY_TYPED_PROVISIONAL_HAS_REAL_OWNER").toBe("retired");
    const catalog = createSessionCatalog(() => f.db);
    catalog.persistSessionStub(
      "late-session",
      "Voyage",
      null,
      "claude",
      principal.id,
      "typed-before-name",
    );
    expect(
      f.db.query("SELECT 1 FROM sessions WHERE id='late-session'").get(),
      "SAFETY_RETIRED_PROVISIONAL_CANNOT_CREATE_SESSION",
    ).toBeNull();
    await expectRejection(f.writes.bind("typed-before-name", "late-session"), "retired");
  } finally {
    await f.close();
  }
});

test("reserved terminal evidence commits at a full brain ledger while new ingestion is refused", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await collector.begin("retained", "WebFetch", { url: "https://ithaca.invalid" });
    f.db.exec("UPDATE safety_meta SET used_rows=1000000-scope_rows");
    await expectRejection(
      f.writes.safetyBegin({
        turnId: "overflow-scope",
        bindingId: crypto.randomUUID(),
        sessionId: null,
        principalId: "odysseus",
        backendId: "claude",
        at: 1,
      }),
      "capacity",
    );
    await collector.result("retained", "WebFetch", "Ithaca", true);
    expect(
      safetyRecords(f.db, "ithaca").filter((r) => r.kind === "exposure"),
      "SAFETY_TERMINAL_USES_PRE_RESERVED_CAPACITY",
    ).toMatchObject([{ state: "finalized" }]);
    expect(f.writes.safety(null, "ithaca").restriction).toBe("restricted");
  } finally {
    await f.close();
  }
});

test("byte exhaustion and revision exhaustion refuse an exposure before delivery without latching", async () => {
  for (const exhausted of ["bytes", "revision"]) {
    const f = fixture();
    try {
      const { collector } = await fresh(f);
      if (exhausted === "bytes")
        f.db.exec("UPDATE safety_meta SET used_bytes=536870912-scope_bytes");
      else f.db.exec("UPDATE safety_meta SET revision='18446744073709551615'");
      await expectRejection(
        collector.begin("refused", "WebFetch", { url: "https://ithaca.invalid" }),
        exhausted === "bytes" ? "capacity" : "revision exhausted",
      );
      expect(triggers(f), "SAFETY_OVERFLOW_REFUSES_BEFORE_DELIVERY").toHaveLength(0);
      expect(
        f.db.query("SELECT failed FROM safety_meta").get(),
        "SAFETY_PRE_DELIVERY_OVERFLOW_NEVER_LATCHES",
      ).toEqual({ failed: 0 });
      if (exhausted === "revision")
        expect(f.writes.safety(null, "ithaca").evidenceRevision).toBe("18446744073709551615");
    } finally {
      await f.close();
    }
  }
});

test("imported and legacy provisional histories remain unknown after new detector acknowledgements", async () => {
  const f = fixture();
  try {
    f.db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('imported',0,0,'pi')",
    );
    await f.writes.safetyBegin({
      turnId: "import-resume",
      bindingId: crypto.randomUUID(),
      sessionId: "imported",
      principalId: null,
      backendId: "pi",
      at: 0,
    });
    await f.writes.safetyReady("import-resume", "pi", 1);
    expect(
      f.writes.safety(null, "imported").coverage.state,
      "SAFETY_IMPORT_ACK_CANNOT_RECONSTRUCT_HISTORY",
    ).toBe("incomplete");
    expect(f.writes.safety(null, "imported").restriction).toBe("restricted");
  } finally {
    await f.close();
  }
});

test("detector overflow retains bounded known paths plus an unknown remainder", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    await collector.begin("many", "Grep", { path: "notes" });
    const output = JSON.stringify({
      numFiles: 257,
      filenames: Array.from({ length: 257 }, (_, i) => `workspaces/voyage/map-${i}.md`),
    });
    await collector.result("many", "Grep", output, true);
    const recorded = f.db
      .query("SELECT source FROM safety_records WHERE kind='occurrence'")
      .all() as { source: string }[];
    expect(recorded.filter((row) => row.source === "workspace_read")).toHaveLength(255);
    expect(recorded.filter((row) => row.source === "legacy_unknown")).toHaveLength(1);
    expect(f.writes.safety(null, "ithaca").restriction).toBe("restricted");
    expect(
      f.writes.safety(null, "ithaca").reasons,
      "DETECTOR_LIMIT_IS_UNKNOWN_NOT_RECORDING_LOSS",
    ).not.toContain("recording_failed");
  } finally {
    await f.close();
  }
});

test("Claude delivery hooks await real SQLite commits before tool contact and result delivery, and refuse recorder loss", async () => {
  const f = fixture();
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Ithaca") });
  try {
    const { collector } = await fresh(f);
    const { createPermissionWiring } = await import("../../ui-backend-claude/src/permission-hooks");
    const probe = await import("./fixtures/write-worker-probe");
    const wiring = createPermissionWiring({
      req: {
        prompt: "Return to Ithaca.",
        signal: new AbortController().signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          inputSafety: collector,
        },
      },
      allowedTools: ["WebFetch"],
      confirmPatterns: [],
      brainPath: f.root,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      childEnv: {},
      log() {},
    });
    const hold = f.writer.channel(probe, { table: "odysseus_log" });
    await hold.ready;
    const slow = hold.call("slow", "Ithaca", 200);
    let contacted = false;
    const pre = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const admitting = pre(
      {
        hook_event_name: "PreToolUse",
        tool_use_id: "actual-hook",
        tool_name: "WebFetch",
        tool_input: { url: origin.url.href },
      } as never,
      undefined,
      { signal: new AbortController().signal },
    ).then(() => {
      contacted = true;
      // Contact itself checks the order: the admission must have committed first.
      const pending = f.writes.safety(null, "ithaca").pendingCount;
      if (pending)
        throw new Error(
          `SAFETY_BACKEND_CONTACT_WAITS_FOR_DURABLE_ADMISSION: contacted with ${pending} pending`,
        );
      return fetch(origin.url);
    });
    // The hook's admission write is submitted while the 200 ms hold still runs;
    // one macrotask then runs every continuation that does not wait for it.
    await until(
      () => f.writes.safety(null, "ithaca").pendingCount >= 1,
      "hook admission pending",
      5_000,
    ).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.writes.safety(null, "ithaca").pendingCount).toBe(1);
    expect(contacted, "SAFETY_BACKEND_CONTACT_WAITS_FOR_DURABLE_ADMISSION").toBe(false);
    // The worker answers in submission order on one port: when the hold answers,
    // the admission queued behind it has not, so contact must still wait.
    await slow;
    expect(contacted, "SAFETY_BACKEND_CONTACT_WAITS_FOR_DURABLE_ADMISSION").toBe(false);
    const response = await admitting;
    await slow;
    const post = wiring.hooks!.PostToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    await post(
      {
        hook_event_name: "PostToolUse",
        tool_use_id: "actual-hook",
        tool_name: "WebFetch",
        tool_response: await response.text(),
      } as never,
      undefined,
      { signal: new AbortController().signal },
    );
    expect(
      safetyRecords(f.db, "ithaca").filter((r) => r.kind === "exposure"),
      "SAFETY_RESULT_HOOK_DURABLE_BEFORE_DELIVERY",
    ).toMatchObject([{ state: "finalized" }]);
    f.db.exec("UPDATE safety_meta SET used_bytes=536870912-scope_bytes");
    const refused = await pre(
      {
        hook_event_name: "PreToolUse",
        tool_use_id: "failed-hook",
        tool_name: "WebFetch",
        tool_input: { url: origin.url.href },
      } as never,
      undefined,
      { signal: new AbortController().signal },
    );
    expect(refused, "SAFETY_BACKEND_REFUSES_UNRECORDED_INPUT").toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  } finally {
    origin.stop(true);
    await f.close();
  }
});

test("independent SQLite connections share the durable pending ceiling; the failure fences only its chat", async () => {
  const f = fixture();
  const { Database } = await import("bun:sqlite");
  let peer: InstanceType<typeof Database> | undefined,
    peerWriter: ReturnType<typeof openSqliteWriter> | undefined;
  try {
    const { bindingId } = await fresh(f);
    f.db
      .query(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<255)
 INSERT INTO safety_pending SELECT 'prior_'||x,?,100,4,7000 FROM n`)
      .run(bindingId);
    peer = new Database(f.path);
    peer.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    peerWriter = openSqliteWriter(peer);
    const one = f.writer.channel(procedures, undefined),
      two = peerWriter.channel(procedures, undefined);
    const row = governanceEventRow({
      kind: "taint",
      turnId: "voyage",
      sessionId: "ithaca",
      actor: "interactive",
      model: null,
      profile: null,
      payload: { source: "web_fetch", tool: "WebFetch", detail: null },
    });
    const results = await Promise.allSettled([
      one.call("safetyReserve", row, "race-a", 100),
      two.call("safetyReserve", row, "race-b", 100),
    ]);
    expect(
      results.map((r) => r.status).sort(),
      "SAFETY_CROSS_CONNECTION_CAPACITY_SERIALIZES",
    ).toEqual(["fulfilled", "rejected"]);
    expect(f.db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: 256 });
    expect(createGovernanceWrites(peer, peerWriter).safety(null, "ithaca").restriction).toBe(
      "restricted",
    );
    // The refused reservation's own durable failure, not the 256 pending rows, fences the chat.
    expect(
      f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
      "SAFETY_CROSS_CONNECTION_FAILURE_IS_DURABLE_CAPACITY",
    ).toEqual({ failure: "capacity" });
    expect(
      createGovernanceWrites(peer, peerWriter).recordingAvailable("voyage", "ithaca"),
      "SAFETY_CROSS_CONNECTION_FAILURE_STOPS_ITS_PRODUCER",
    ).toBe(false);
    const peerWrites = createGovernanceWrites(peer, peerWriter);
    await peerWrites.safetyBegin({
      turnId: "other",
      bindingId: crypto.randomUUID(),
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: 1,
    });
    expect(
      peerWrites.recordingAvailable("other", null),
      "SAFETY_CROSS_CONNECTION_FAILURE_LEAVES_OTHER_CHATS",
    ).toBe(true);
  } finally {
    await peerWriter?.close();
    peer?.close();
    await f.close();
  }
});

test("128 retained epochs fence a 129th resume without dropping earlier facts", async () => {
  const f = fixture();
  try {
    const { bindingId } = await fresh(f);
    await f.writes.safetyEnd("voyage");
    f.db
      .query(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<127)
 INSERT INTO safety_collections(id,turn_id,session_id,history_owner_id,generation,backend_id,started_at,ended,acknowledged,start_revision,end_revision)
 SELECT 'epoch_'||x,'turn_'||x,session_id,history_owner_id,generation,'claude',0,1,acknowledged,'0','0' FROM n,safety_collections WHERE id=?`)
      .run(bindingId);
    await expectRejection(
      f.writes.safetyBegin({
        turnId: "too-many",
        bindingId: crypto.randomUUID(),
        sessionId: "ithaca",
        principalId: "odysseus",
        backendId: "pi",
        at: 1,
      }),
      "coverage capacity",
    );
    expect(f.writes.safety(null, "ithaca").coverage.epochs).toHaveLength(128);
    expect(
      f.db.query("SELECT failed FROM safety_meta").get(),
      "SAFETY_EPOCH_CAPACITY_REFUSES_ONLY_THE_TURN",
    ).toEqual({ failed: 0 });
  } finally {
    await f.close();
  }
});

test("a clean search input cannot suppress mixed JSON paths, an explicit mark or a truncated remainder", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("notes/voyage.md", null, 0);
    await collector.begin("mixed", "Grep", { path: "notes" });
    await collector.result(
      "mixed",
      "Grep",
      JSON.stringify({
        numFiles: 2,
        filenames: ["workspaces/voyage/map.md", "notes/voyage.md"],
        totalFiles: 3,
      }),
      true,
    );
    expect(
      triggers(f).map((r) => (r.payload as { source: string }).source),
      "SAFETY_CLEAN_INPUT_CANNOT_HIDE_UNTRUSTED_JSON_OUTPUT",
    ).toEqual(["workspace_read", "user_marked", "legacy_unknown"]);
  } finally {
    await f.close();
  }
});

test("a display recorder retains unknown without aborting when an input path exceeds its bound", async () => {
  const f = fixture();
  try {
    await fresh(f);
    const { createTurnRecorder } = await import("../src/activity/recorder"),
      { createActivityStore } = await import("../src/activity/store");
    let stopped: Error | undefined;
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(f.db, { writer: "test" }),
        governanceDb: f.db,
        governanceWrites: f.writes,
        governance: (event) => f.writes.record(event),
        abort: (error) => {
          stopped = error;
        },
      },
      { turnId: "display-limit", sessionId: "ithaca", profile: "governed" },
    );
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId: "ithaca",
      toolUseId: "too-long",
      toolName: "Read",
      input: { file_path: `workspaces/${"x".repeat(1024)}.md` },
    });
    recorder.observeFrame({
      type: "tool_result",
      sessionId: "ithaca",
      toolUseId: "too-long",
      output: "",
      isError: false,
    });
    await recorder.settled();
    expect(stopped, "UNPARSEABLE_INPUT_DOES_NOT_ABORT_THE_TURN").toBeUndefined();
    expect(
      triggers(f).some((row) => (row.payload as { source: string }).source === "legacy_unknown"),
    ).toBe(true);
    expect(f.writes.safety(null, "ithaca").restriction).toBe("restricted");
    recorder.finish("success");
  } finally {
    await f.close();
  }
});

test("an imported provisional alias binds its actual owner and generation without inventing complete past coverage", async () => {
  const f = fixture();
  try {
    f.db.exec(
      "INSERT INTO dialogue_owners(id,principal_id,session_id,generation,coverage,created_at) VALUES('canonical-owner','odysseus',NULL,9,'complete',0); INSERT INTO dialogue_aliases VALUES('native-alias','canonical-owner')",
    );
    const bindingId = crypto.randomUUID();
    await f.writes.safetyBegin({
      turnId: "adopt-import",
      bindingId,
      historyOwnerId: "native-alias",
      principalId: "odysseus",
      sessionId: null,
      backendId: "claude",
      at: 1,
    });
    f.db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('adopted',0,0,'claude'); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('adopted','odysseus',0); UPDATE dialogue_owners SET session_id='adopted' WHERE id='canonical-owner'",
    );
    safetyCatalogCreated(f.db, "adopted", "odysseus", "adopt-import");
    await f.writes.bind("adopt-import", "adopted");
    await f.writes.safetyReady("adopt-import", "claude", 1);
    const state = f.writes.safety(null, "adopted");
    expect(state.session, "SAFETY_BINDING_USES_CANONICAL_HISTORY_OWNER_AND_GENERATION").toEqual({
      sessionId: "adopted",
      historyOwnerId: "canonical-owner",
      historyGeneration: "9",
    });
    expect(state.coverage.state, "SAFETY_IMPORTED_PROVISIONAL_HISTORY_CANNOT_BECOME_CLEAN").toBe(
      "incomplete",
    );
    f.db.exec("UPDATE dialogue_owners SET generation=10 WHERE id='canonical-owner'");
    await expectRejection(
      f.writes.firstTaint({
        kind: "taint",
        turnId: "adopt-import",
        sessionId: "adopted",
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null },
      }),
      "generation changed",
    );
    expect(safetyRecords(f.db, "adopted")).toHaveLength(0);
  } finally {
    await f.close();
  }
});

for (const excerpt of [
  "Odysseus omitted the mast.",
  "Odysseus repairs the truncated mast.\n... results truncated ...",
])
  test(`search path signals survive excerpt ${excerpt.split(".")[0]}`, async () => {
    const f = fixture();
    try {
      const { collector } = await fresh(f);
      const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
      untrustedMarkOperations(f.db).mark("workspaces/voyage/raft.md", null, 0);
      await collector.begin("excerpt", "Grep", { path: "notes", output_mode: "content" });
      await collector.result(
        "excerpt",
        "Grep",
        JSON.stringify({
          numFiles: 0,
          filenames: [],
          content: `workspaces/voyage/raft.md:1: ${excerpt}`,
        }),
        true,
      );
      const sources = triggers(f).map((r) => (r.payload as { source: string }).source);
      expect(sources, "SAFETY_EXCERPT_NEVER_SUPPRESSES_PATH_SIGNALS").toEqual(
        expect.arrayContaining(["workspace_read", "user_marked"]),
      );
      if (excerpt.includes("...")) expect(sources).toContain("legacy_unknown");
    } finally {
      await f.close();
    }
  });

for (const boundary of ["rows", "bytes"] as const)
  for (const admission of ["collection", "catalog"] as const)
    test(`independent connections reserve versus ${admission} respects ${boundary}`, async () => {
      const f = fixture();
      const { Database } = await import("bun:sqlite");
      let peer: InstanceType<typeof Database> | undefined,
        peerWriter: ReturnType<typeof openSqliteWriter> | undefined;
      try {
        await fresh(f);
        const row = governanceEventRow({
          kind: "taint",
          turnId: "voyage",
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: null,
          payload: { source: "web_fetch", tool: "WebFetch", detail: null },
        });
        await f.writer
          .channel(procedures, undefined)
          .call("safetyReserve", row, "outstanding", 100);
        if (boundary === "rows") f.db.exec("UPDATE safety_meta SET used_rows=1000000-scope_rows-5");
        else f.db.exec("UPDATE safety_meta SET used_bytes=536870912-scope_bytes-8292");
        peer = new Database(f.path);
        peer.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
        peerWriter = openSqliteWriter(peer);
        const writes = createGovernanceWrites(peer, peerWriter);
        const admit = async (n: number) => {
          if (admission === "collection")
            return writes.safetyBegin({
              turnId: `scope-${n}`,
              bindingId: crypto.randomUUID(),
              sessionId: null,
              principalId: "odysseus",
              backendId: "claude",
              at: 1,
            });
          peer!
            .query("INSERT INTO sessions(id,created_at,last_active_at) VALUES(?,0,0)")
            .run(`catalog-${n}`);
        };
        const results = await Promise.allSettled([admit(1), admit(2)]);
        expect(
          results.map((r) => r.status).sort(),
          "SAFETY_PENDING_AND_SCOPE_SHARE_CAPACITY",
        ).toEqual(["fulfilled", "rejected"]);
        const sum = f.db
          .query(`SELECT used_rows+scope_rows+(SELECT SUM(rows) FROM safety_pending) rows,
 used_bytes+scope_bytes+(SELECT SUM(reserved_bytes) FROM safety_pending) bytes FROM safety_meta`)
          .get() as { rows: number; bytes: number };
        expect(sum.rows).toBeLessThanOrEqual(1000000);
        expect(sum.bytes).toBeLessThanOrEqual(536870912);
        expect(writes.safety("voyage", "ithaca").restriction).toBe("restricted");
        expect(f.db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: 1 });
        await f.writes.safetyEnd("voyage");
        await writes.safetyEnd("scope-1");
        const { recoverSafetyRecording } = await import("../src/governance/safety-store");
        recoverSafetyRecording(f.db);
        expect(
          f.writes.safety(null, "ithaca").restriction,
          "SAFETY_SCOPE_RECOVERY_RETAINS_UNRESOLVED_GAP",
        ).toBe("restricted");
        await f.writes.safetyBegin({
          turnId: "after-scope-recovery",
          bindingId: crypto.randomUUID(),
          sessionId: null,
          principalId: "odysseus",
          backendId: "claude",
          at: 2,
        });
      } finally {
        await peerWriter?.close();
        peer?.close();
        await f.close();
      }
    });

test("a genuine failed event commit fences its chat permanently and leaves the brain usable", async () => {
  const f = fixture();
  try {
    await fresh(f);
    // The deferred FK is checked by COMMIT, after safetyCommit has inserted
    // its evidence and consumed the reservation inside the real worker.
    f.db.exec(
      "CREATE TABLE safety_commit_probe(occurrence_id TEXT REFERENCES safety_records(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fail_safety_commit AFTER INSERT ON safety_records BEGIN INSERT INTO safety_commit_probe VALUES('missing-raft-occurrence'); END",
    );
    await expectRejection(
      f.writes.firstTaint({
        kind: "taint",
        turnId: "voyage",
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null },
      }),
      "FOREIGN KEY constraint failed",
    );
    expect(f.db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: 1 });
    expect(
      f.db.query("SELECT COUNT(*) n FROM safety_records").get(),
      "SAFETY_FAILED_COMMIT_ROLLS_BACK_EVIDENCE_AND_CONSUMPTION",
    ).toEqual({ n: 0 });
    expect(f.db.query("SELECT COUNT(*) n FROM safety_commit_probe").get()).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT failed FROM safety_meta").get(),
      "SAFETY_FAILED_COMMIT_NEVER_LATCHES_THE_BRAIN",
    ).toEqual({ failed: 0 });
    expect(
      f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
      "SAFETY_FAILED_COMMIT_FENCES_ITS_CHAT",
    ).toEqual({ failure: "recording_failed" });
    for (const writes of [f.writes, createGovernanceWrites(f.db, f.writer)])
      expect(
        writes.recordingAvailable("voyage", "ithaca"),
        "SAFETY_FAILED_COMMIT_STOPS_ITS_PRODUCER",
      ).toBe(false);
    f.db.exec("DROP TRIGGER fail_safety_commit");
    await f.writes.safetyEnd("voyage");
    const freshFacade = createGovernanceWrites(f.db, f.writer);
    for (const [index, writes] of [f.writes, freshFacade].entries()) {
      const turnId = `recovered-${index}`;
      await writes.safetyBegin({
        turnId,
        bindingId: crypto.randomUUID(),
        sessionId: "ithaca",
        principalId: "odysseus",
        backendId: "claude",
        at: 1,
      });
      await writes.safetyReady(turnId, "claude", 1);
      expect(
        writes.recordingAvailable(turnId, "ithaca"),
        "SAFETY_FAILED_COMMIT_CHAT_RUNS_RESTRICTED",
      ).toBe(true);
      expect(
        writes.safety(turnId, "ithaca").coverage.state,
        "SAFETY_FAILED_COMMIT_NEVER_RECONSTRUCTS_LOST_INPUT",
      ).toBe("incomplete");
      expect(writes.safety(turnId, "ithaca").reasons).not.toContain("recording_failed");
      await writes.firstTaint({
        kind: "taint",
        turnId,
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null },
      });
    }
    expect(
      f.writes.safety(null, "ithaca").restriction,
      "SAFETY_FAILED_COMMIT_GAP_IS_PERMANENT",
    ).toBe("restricted");
  } finally {
    await f.close();
  }
});

for (const boundary of ["count", "bytes"] as const)
  for (const race of [false, true])
    test(`binding enforces the merged session pending ${boundary} ceiling${race ? " across independent connections" : ""}`, async () => {
      const f = fixture();
      let peer: import("bun:sqlite").Database | undefined,
        peerWriter: ReturnType<typeof openSqliteWriter> | undefined;
      try {
        const channel = f.writer.channel(procedures, undefined);
        const count = boundary === "count" ? 129 : 128,
          bytes = boundary === "count" ? 100 : 4100;
        for (const turnId of ["left", "right"]) {
          await f.writes.safetyBegin({
            turnId,
            bindingId: crypto.randomUUID(),
            sessionId: null,
            principalId: "odysseus",
            backendId: "claude",
            at: 1,
          });
          const row = governanceEventRow({
            kind: "taint",
            turnId,
            sessionId: null,
            actor: "interactive",
            model: null,
            profile: null,
            payload: { source: "web_fetch", tool: "WebFetch", detail: null },
          });
          for (let i = 0; i < count; i++)
            await channel.call("safetyReserve", row, `${turnId}-${i}`, bytes);
        }
        f.db.exec(
          "INSERT INTO sessions(id,created_at,last_active_at) VALUES('merged',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('merged','odysseus',0)",
        );
        let result: unknown;
        if (race) {
          const { Database } = await import("bun:sqlite");
          peer = new Database(f.path);
          peer.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
          peerWriter = openSqliteWriter(peer);
          const results = await Promise.allSettled([
            f.writes.bind("left", "merged"),
            createGovernanceWrites(peer, peerWriter).bind("right", "merged"),
          ]);
          expect(
            results.map((r) => r.status).sort(),
            "SAFETY_BINDING_PENDING_CEILING_IS_ATOMIC",
          ).toEqual(["fulfilled", "rejected"]);
          result = (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
        } else {
          await f.writes.bind("left", "merged");
          result = await f.writes.bind("right", "merged").then(
            () => null,
            (error) => error,
          );
        }
        expect(String(result), "SAFETY_BINDING_NEVER_MERGES_PAST_PENDING_CEILING").toContain(
          "pending capacity",
        );
        expect(f.writes.safety(null, "merged").pendingCount).toBe(count);
        expect(
          f.db
            .query(
              "SELECT COUNT(*) n FROM safety_collections WHERE turn_id IN ('left','right') AND session_id IS NULL",
            )
            .get(),
        ).toEqual({ n: 1 });
        expect(f.db.query("SELECT COUNT(*) n FROM safety_pending").get()).toEqual({ n: count * 2 });
      } finally {
        await peerWriter?.close();
        peer?.close();
        await f.close();
      }
    });

for (const mode of ["provisional-nine", "typed-resume"] as const)
  test(`real emission before adoption preserves canonical safety identity: ${mode}`, async () => {
    const f = fixture();
    const { WsHost } = await import("../src/ws/host"),
      { createSessionCatalog } = await import("../src/ws/session-catalog"),
      { createStaticBackendRegistry } = await import("../src/agent/backend"),
      { makeFakeBackend } = await import("./helpers/fake-backend"),
      { createBridgeContext } = await import("../src/ws/bridge-capabilities/context"),
      { createEmission, createTurnTranscript } =
        await import("../src/ws/bridge-capabilities/emission");
    const { createActivityStore } = await import("../src/activity/store");
    const catalog = createSessionCatalog(() => f.db, undefined, undefined, {
      writer: f.writer,
      governance: f.writes,
      pricing: { resolve: () => null },
      store: createActivityStore(f.db, { writer: "odysseus" }),
    });
    const host = new WsHost({
      brainPath: f.root,
      catalog,
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
      isPrincipalAuthorized: () => true,
    });
    const turnId = "emission-turn",
      bindingId = crypto.randomUUID();
    const authorization = host.coordinator.openAuthorization({
      principalId: "odysseus",
      valid: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    try {
      let expectedOwner: string = bindingId;
      if (mode === "provisional-nine") {
        f.db.exec(
          "INSERT INTO dialogue_owners(id,principal_id,session_id,generation,coverage,created_at) VALUES('canonical-nine','odysseus',NULL,9,'complete',0)",
        );
        await host.dialogue.open({
          conversationId: "voice-source",
          principalId: "odysseus",
          epoch: 1,
          providerId: "odyssey",
          historyOwnerId: "canonical-nine",
        });
        host.dialogue.adoptTurn(turnId, "canonical-nine", "odysseus");
        expectedOwner = "canonical-nine";
      }
      await f.writes.safetyBegin({
        turnId,
        bindingId,
        sessionId: null,
        principalId: "odysseus",
        historyOwnerId: mode === "provisional-nine" ? expectedOwner : undefined,
        backendId: "claude",
        at: 1,
      });
      const turn = {
        turnId,
        requestId: "emission-request",
        principalId: "odysseus",
        authorization,
        sessionId: null,
        abortController: new AbortController(),
        queue: [],
      } as unknown as import("../src/ws/turns").RunningTurn;
      const ctx = createBridgeContext(host, turn, {
        promptText: "Odysseus repairs the raft.",
        backendId: "claude",
      });
      createEmission(ctx, createTurnTranscript(ctx), {
        promptText: "Odysseus repairs the raft.",
      }).emit({ type: "session_info", sessionId: "emitted", isNew: true });
      await host.dialogue.settled(true);
      await catalog.settled!();
      await f.writer.idle();
      await f.writes.safetyReady(turnId, "claude", 1);
      const bindingBefore = f.db.query("SELECT * FROM safety_bindings WHERE turn_id=?").get(turnId);
      expect(bindingBefore, "SAFETY_EMISSION_BINDING_COMMITTED_BEFORE_RESUME").not.toBeNull();
      if (mode === "typed-resume") {
        await host.dialogue.open({
          conversationId: "typed-dialogue",
          principalId: "odysseus",
          epoch: 1,
          providerId: "odyssey",
          sessionId: "emitted",
        });
        expectedOwner = catalog.dialogueOwnerForSession!("emitted")!.id;
        await f.writes.safetyEnd(turnId);
        await f.writes.safetyBegin({
          turnId: "resumed-emission",
          bindingId: crypto.randomUUID(),
          sessionId: "emitted",
          principalId: "odysseus",
          backendId: "claude",
          at: 2,
        });
        await f.writes.safetyReady("resumed-emission", "claude", 1);
      }
      expect(
        f.db.query("SELECT * FROM safety_bindings WHERE turn_id=?").get(turnId),
        "SAFETY_CANONICAL_BINDING_NEVER_REWRITES_PROVENANCE",
      ).toEqual(bindingBefore);
      const projection = f.writes.safety(null, "emitted");
      expect(projection.session, "SAFETY_HOST_EMISSION_USES_ACTUAL_CANONICAL_IDENTITY").toEqual({
        sessionId: "emitted",
        historyOwnerId: expectedOwner,
        historyGeneration: mode === "provisional-nine" ? "9" : "1",
      });
      if (mode === "provisional-nine") expect(projection.coverage.state).toBe("incomplete");
      await f.writes.firstTaint({
        kind: "taint",
        turnId: mode === "typed-resume" ? "resumed-emission" : turnId,
        sessionId: "emitted",
        actor: "interactive",
        model: null,
        profile: null,
        payload: { source: "web_fetch", tool: "WebFetch", detail: null },
      });
      expect(f.db.query("SELECT failed FROM safety_meta").get()).toEqual({ failed: 0 });
    } finally {
      authorization.release();
      await host.dialogue.settled();
      await catalog.settled!();
      host.close();
      await f.close();
    }
  });

for (const boundary of ["rows", "bytes"] as const)
  for (const admission of ["collection", "catalog"] as const)
    test(`concurrent reserve versus ${admission} atomically shares ${boundary} across real connections`, async () => {
      const f = fixture();
      const { Database } = await import("bun:sqlite"),
        catalogProcedures = await import("../src/ws/session-catalog-writes");
      let peer: InstanceType<typeof Database> | undefined,
        peerWriter: ReturnType<typeof openSqliteWriter> | undefined;
      try {
        await fresh(f);
        if (boundary === "rows") f.db.exec("UPDATE safety_meta SET used_rows=1000000-scope_rows-4");
        else f.db.exec("UPDATE safety_meta SET used_bytes=536870912-scope_bytes-6244");
        peer = new Database(f.path);
        peer.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
        peerWriter = openSqliteWriter(peer);
        const row = governanceEventRow({
          kind: "taint",
          turnId: "voyage",
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: null,
          payload: { source: "web_fetch", tool: "WebFetch", detail: null },
        });
        const reserve = f.writer.channel(procedures, undefined);
        const scopeChannel =
          admission === "collection"
            ? { kind: "collection" as const, channel: peerWriter.channel(procedures, undefined) }
            : {
                kind: "catalog" as const,
                channel: peerWriter.channel(catalogProcedures, undefined),
              };
        await Promise.all([reserve.ready, scopeChannel.channel.ready]);
        const results = await Promise.allSettled([
          reserve.call("safetyReserve", row, "racing-reservation", 100),
          scopeChannel.kind === "collection"
            ? scopeChannel.channel.call("safetyBegin", {
                turnId: "racing-scope",
                bindingId: crypto.randomUUID(),
                sessionId: null,
                principalId: "odysseus",
                backendId: "claude",
                at: 1,
              })
            : scopeChannel.channel.call("upsertSession", {
                id: "racing-catalog",
                title: "Voyage",
                at: 1,
                costUsd: 0,
                turns: 0,
                providerId: null,
                backendId: "claude",
              }),
        ]);
        expect(
          results.map((r) => r.status).sort(),
          "SAFETY_CONCURRENT_RESERVE_AND_SCOPE_SERIALIZE",
        ).toEqual(["fulfilled", "rejected"]);
        const sum = f.db
          .query(`SELECT used_rows+scope_rows+COALESCE((SELECT SUM(rows) FROM safety_pending),0) rows,
 used_bytes+scope_bytes+COALESCE((SELECT SUM(reserved_bytes) FROM safety_pending),0) bytes FROM safety_meta`)
          .get() as { rows: number; bytes: number };
        expect(sum.rows).toBeLessThanOrEqual(1000000);
        expect(sum.bytes).toBeLessThanOrEqual(536870912);
        expect(f.writes.safety("voyage", "ithaca").restriction).toBe("restricted");
      } finally {
        await peerWriter?.close();
        peer?.close();
        await f.close();
      }
    });

test("google audit variants and action receipts leave safety unchanged across reopen and legacy migration", async () => {
  const f = fixture();
  try {
    await fresh(f);
    const before = f.writes.safety("voyage", "ithaca");
    const beforeRecords = safetyRecords(f.db, "ithaca");
    expect(before.restriction).toBe("normal");
    const meta = {
      sessionId: "ithaca",
      turnId: "voyage",
      actor: "interactive" as const,
      model: null,
      profile: "governed" as const,
    };
    for (const view of ["structured", "content", null] as const) {
      for (const outcome of ["returned", "refused"] as const)
        await f.writes.record({
          ...meta,
          kind: "google_call",
          payload: {
            tool: "gmail_read",
            operation: "gmail.read",
            view,
            outcome,
            code: null,
            reason: null,
            callId: `call-${view}-${outcome}`,
            effect: "read",
            target: null,
            decision: outcome === "returned" ? "allowed" : "refused",
            admission: outcome === "returned" ? "policy" : null,
            decisionEventId: null,
          },
        });
    }
    await f.writes.record({
      ...meta,
      kind: "google_call",
      payload: {
        tool: "gmail_send",
        operation: "gmail.draft.send",
        view: null,
        outcome: "returned",
        code: null,
        reason: null,
        callId: "send",
        effect: "irreversible",
        decision: "approved",
        admission: null,
        target: "r123",
        decisionEventId: null,
      },
    });
    await f.writes.record({
      ...meta,
      kind: "google_reversible_action",
      payload: {
        callId: "modify",
        tool: "gmail_modify",
        operation: "gmail.modify",
        effect: "reversible",
        target: "abcdef123",
        tainted: false,
        decision: "approved",
        admission: null,
        inverseId: "inverse",
      },
    });
    await f.writes.record({
      ...meta,
      kind: "outward_action",
      payload: {
        tool: "gmail_send",
        input: "r123",
        inputTruncated: false,
        action: "google_write",
        google: { callId: "send", operation: "gmail.draft.send", effect: "irreversible" },
        target: "r123",
        historyRewrite: false,
        tainted: false,
        decision: "approved",
        rule: null,
      },
    });
    expect(f.writes.safety("voyage", "ithaca"), "GOOGLE_RECEIPTS_MUST_NOT_CHANGE_SAFETY").toEqual(
      before,
    );
    expect(safetyRecords(f.db, "ithaca"), "GOOGLE_RECEIPTS_MUST_NOT_ADD_SAFETY_RECORDS").toEqual(
      beforeRecords,
    );
    await f.writes.safetyEnd("voyage");
    const sealed = f.writes.safety(null, "ithaca");
    await f.writer.close();
    f.db.close();
    const reopened = createUiDb(f.path),
      writer = openSqliteWriter(reopened),
      writes = createGovernanceWrites(reopened, writer);
    try {
      const { migrateSafetyHistory } = await import("../src/governance/safety-store.js");
      migrateSafetyHistory(reopened);
      expect(
        writes.safety(null, "ithaca"),
        "GOOGLE_RECEIPTS_MUST_NOT_CHANGE_SAFETY_ON_REOPEN",
      ).toEqual(sealed);
      expect(safetyRecords(reopened, "ithaca")).toEqual(beforeRecords);
      // A new observation has no ended turn binding; the sealed turn must stay sealed.
      await writes.record({
        ...meta,
        turnId: null,
        kind: "taint",
        payload: {
          source: "google_result",
          tool: "gmail_read",
          detail: "Odysseus reads a letter.",
        },
      });
      expect(
        writes.safety(null, "ithaca").unresolvedCount,
        "REAL_GOOGLE_RESULT_IS_SAFETY_EVIDENCE",
      ).toBe(1);
      expect(writes.safety(null, "ithaca").restriction).toBe("restricted");
    } finally {
      await writer.close();
      reopened.close();
    }
  } finally {
    await f.close();
  }
});

test("concurrent same-tool admissions cannot let one result discharge an interrupted reused ID", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    for (const url of ["https://example.com/odyssey", "https://example.com/loom"]) {
      collector.admitting!("reused_fetch", "WebFetch");
      await collector.begin("reused_fetch", "WebFetch", { url });
      await collector.allowed!("reused_fetch");
    }
    await collector.result("reused_fetch", "WebFetch", "Odysseus retained the first notice.", true);
    await f.writes.safetyEnd("voyage");
    expect(
      f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
      "REUSED_ID_INTERRUPTED_CALL_REMAINS_A_DURABLE_GAP",
    ).toEqual({ failure: "recording_failed" });
    expect(f.writes.safety(null, "ithaca").coverage.state).toBe("incomplete");
    const exposures = safetyRecords(f.db, "ithaca").filter((r) => r.kind === "exposure");
    expect(
      exposures.every(
        (r) => r.kind === "exposure" && (r.payload as { state: string }).state !== "finalized",
      ),
      "AMBIGUOUS_RESULT_CANNOT_FINALIZE_REUSED_ID_EXPOSURES",
    ).toBe(true);
  } finally {
    await f.close();
  }
});

test("structured Glob paths preserve a marked colon filename", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("notes/voyage:home.md", null, Date.UTC(2026, 6, 12));
    await collector.begin("colon_glob", "Glob", { path: "." });
    await collector.result(
      "colon_glob",
      "Glob",
      JSON.stringify({
        durationMs: 1,
        numFiles: 1,
        filenames: ["notes/voyage:home.md"],
        truncated: false,
      }),
      true,
    );
    expect(
      triggers(f).map((r) => (r.payload as { source: string }).source),
      "STRUCTURED_COLON_PATH_RETAINS_EXPLICIT_MARK",
    ).toContain("user_marked");
  } finally {
    await f.close();
  }
});

test("the Pi grep known empty result does not manufacture unknown input", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f, "voyage", "ithaca", "pi");
    await collector.begin("empty_grep", "grep", { path: ".", pattern: "sirens" });
    await collector.result("empty_grep", "grep", "No matches.", true, undefined, {
      complete: true,
      exitCode: 1,
      stderr: false,
      truncated: false,
    });
    expect(triggers(f), "PI_EMPTY_GREP_CREATES_NO_SPURIOUS_TRIGGER").toHaveLength(0);
    expect(f.writes.safety(null, "ithaca").restriction).toBe("normal");
  } finally {
    await f.close();
  }
});

test("one logical admission retains input revisions without inventing concurrent calls", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f);
    collector.admitting!("revised_fetch", "WebFetch");
    await collector.begin("revised_fetch", "WebFetch", { url: "https://example.com/odyssey" });
    await collector.begin("revised_fetch", "WebFetch", { url: "https://example.com/loom" });
    await collector.result(
      "revised_fetch",
      "WebFetch",
      "Odysseus retained the revised notice.",
      true,
    );
    expect(f.db.query("SELECT COUNT(*) n FROM safety_obligations").get()).toEqual({ n: 0 });
    const exposures = safetyRecords(f.db, "ithaca").filter((r) => r.kind === "exposure");
    expect(exposures).toHaveLength(2);
    expect(exposures.every((r) => (r.payload as { state: string }).state === "finalized")).toBe(
      true,
    );
    await f.writes.safetyEnd("voyage");
    expect(f.writes.safety(null, "ithaca").coverage.state).toBe("complete");
  } finally {
    await f.close();
  }
});

for (const [name, tool, output, expected] of [
  [
    "three overlapping delimiters",
    "grep",
    "notes/voyage:2:7:9:sirens",
    ["user_marked", "user_marked", "legacy_unknown"],
  ],
  ["zero line number", "grep", "notes/voyage:0:sirens", ["legacy_unknown"]],
  [
    "padded wrapped Pi sentinel",
    "grep",
    JSON.stringify([{ type: "text", text: " No matches. " }]),
    ["legacy_unknown"],
  ],
  [
    "multiple Pi text blocks",
    "grep",
    JSON.stringify([
      { type: "text", text: "No matches." },
      { type: "text", text: "" },
    ]),
    ["legacy_unknown"],
  ],
  [
    "truncated Pi empty metadata",
    "grep",
    JSON.stringify({ content: [{ type: "text", text: "No matches." }], truncated: true }),
    ["legacy_unknown"],
  ],
  ["empty numeric candidate", "grep", ":2:7:sirens", ["user_marked", "legacy_unknown"]],
  [
    "overlapping numeric delimiters",
    "grep",
    "notes/voyage:2:7:sirens",
    ["user_marked", "legacy_unknown"],
  ],
  [
    "Glob text content colon",
    "Glob",
    JSON.stringify([{ type: "text", text: "notes/voyage:2:home.md" }]),
    ["legacy_unknown"],
  ],
  ["clipped plain Glob path", "Glob", "notes/voy...", ["legacy_unknown"]],
  [
    "clipped structured Glob text",
    "Glob",
    JSON.stringify([{ type: "text", text: "notes/voy..." }]),
    ["legacy_unknown"],
  ],
  ["padded Pi empty sentinel", "grep", " No matches. ", ["legacy_unknown"]],
  [
    "mixed Pi match and empty sentinel",
    "grep",
    "notes/voyage.md:1: sirens\nNo matches.",
    ["legacy_unknown"],
  ],
  [
    "wrapped mixed Pi match and empty sentinel",
    "grep",
    JSON.stringify([{ type: "text", text: "notes/voyage.md:1: sirens\nNo matches." }]),
    ["legacy_unknown"],
  ],
  [
    "structured numeric colon",
    "Glob",
    JSON.stringify({
      durationMs: 1,
      numFiles: 1,
      filenames: ["notes/voyage:2:home.md"],
      truncated: false,
    }),
    ["user_marked"],
  ],
  [
    "structured spaced colon",
    "Glob",
    JSON.stringify({
      durationMs: 1,
      numFiles: 1,
      filenames: ["notes/voyage home:map.md"],
      truncated: false,
    }),
    ["user_marked"],
  ],
  [
    "plain colon grep",
    "grep",
    "notes/voyage:home.md:7: Odysseus",
    ["user_marked", "legacy_unknown"],
  ],
  [
    "ambiguous numeric colon",
    "grep",
    "notes/voyage:2:home.md:7: Odysseus",
    ["user_marked", "legacy_unknown"],
  ],
  ["malformed structured path", "Glob", JSON.stringify({ filenames: [123] }), ["legacy_unknown"]],
  ["unsupported empty wording", "Grep", "No matches.", ["legacy_unknown"]],
  ["empty plus malformed remainder", "grep", "No matches.\nunknown remainder", ["legacy_unknown"]],
] as const)
  test(`search evidence format: ${name}`, async () => {
    const f = fixture();
    try {
      const { collector } = await fresh(f, "voyage", "ithaca", tool === "grep" ? "pi" : "claude");
      const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
      for (const path of [
        ":2",
        "notes/voyage:home.md",
        "notes/voyage:2",
        "notes/voyage:2:7",
        "notes/voyage:2:home.md",
        "notes/voyage home:map.md",
      ])
        untrustedMarkOperations(f.db).mark(path, null, Date.UTC(2026, 6, 12));
      await collector.begin("format_search", tool, { path: ".", output_mode: "content" });
      await collector.result("format_search", tool, output, true);
      expect(
        triggers(f).map((r) => (r.payload as { source: string }).source),
        "EXACT_PATH_OR_UNKNOWN_REMAINDER_IS_RETAINED",
      ).toEqual([...expected]);
    } finally {
      await f.close();
    }
  });

for (const [name, backend, tool, mode, output, expected] of [
  [
    "Claude filename mode",
    "claude",
    "Grep",
    "files_with_matches",
    JSON.stringify({ numFiles: 1, filenames: ["notes/voyage:2:home.md"] }),
    ["user_marked"],
  ],
  [
    "Claude count mode",
    "claude",
    "Grep",
    "count",
    JSON.stringify({
      mode: "count",
      numFiles: 1,
      filenames: [],
      content: "notes/voyage:2:7",
      numMatches: 7,
    }),
    ["user_marked"],
  ],
  [
    "invalid Claude mode",
    "claude",
    "Grep",
    "unsupported",
    "notes/voyage:2:7:sirens",
    ["legacy_unknown"],
  ],
  [
    "Pi sentinel cannot cross backend",
    "claude",
    "grep",
    "content",
    "No matches.",
    ["legacy_unknown"],
  ],
] as const)
  test(`search parser identity: ${name}`, async () => {
    const f = fixture();
    try {
      const { collector } = await fresh(f, "voyage", "ithaca", backend);
      const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
      for (const path of ["notes/voyage:2", "notes/voyage:2:home.md"])
        untrustedMarkOperations(f.db).mark(path, null, Date.UTC(2026, 6, 12));
      await collector.begin("mode_search", tool, { path: ".", output_mode: mode });
      await collector.result("mode_search", tool, output, true);
      expect(
        triggers(f).map((r) => (r.payload as { source: string }).source),
        "PARSER_FOLLOWS_ADMITTED_TOOL_AND_MODE",
      ).toEqual([...expected]);
    } finally {
      await f.close();
    }
  });

test("Pi empty output never suppresses an independent untrusted input signal", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f, "voyage", "ithaca", "pi");
    await collector.begin("empty_workspace", "grep", { path: "workspaces", pattern: "sirens" });
    await collector.result("empty_workspace", "grep", "No matches.", true, undefined, {
      complete: true,
      exitCode: 1,
      stderr: false,
      truncated: false,
    });
    expect(triggers(f).map((r) => (r.payload as { source: string }).source)).toEqual([
      "workspace_read",
    ]);
  } finally {
    await f.close();
  }
});

test("excessive grep delimiter ambiguity records an unknown remainder without a recording gap", async () => {
  const f = fixture();
  try {
    const { collector } = await fresh(f, "voyage", "ithaca", "pi");
    await collector.begin("bounded_search", "grep", { path: ".", pattern: "sirens" });
    await collector.result(
      "bounded_search",
      "grep",
      `notes/voyage${":1".repeat(300)}:sirens`,
      true,
    );
    expect(triggers(f).map((row) => (row.payload as { source: string }).source)).toEqual([
      "legacy_unknown",
    ]);
    expect(
      f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
    ).toEqual({ failure: null });
    expect(f.writes.safety(null, "ithaca").restriction).toBe("restricted");
  } finally {
    await f.close();
  }
});
