/**
 * A chat that holds Google data keeps no free model text in Activity, and a
 * roadblock never takes text from a Google tool's output (#5537, Decision
 * D1–D2). Each backend's frames run through its real adapter (Claude's
 * `StreamAdapter`, pi's `mapPiEvent`) into the real recorder and a real ui.db
 * Activity store; every Activity table is then searched for a marker a Gmail
 * result carried, which a subagent echoed and the model copied into its
 * `Agent` (pi: `subagent`) calls.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { StreamAdapter } from "../../ui-backend-claude/src/stream-adapter.js";
import { mapPiEvent } from "../../ui-backend-pi/src/event-adapter.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import { createActivityStore, rowToRunRollup } from "../src/activity/store.js";
import { createUiDb } from "../src/db/client.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { classifyRoadblocks, type TracedCall } from "../src/governance/roadblocks.js";

type Db = ReturnType<typeof createUiDb>;
type Backend = "claude" | "pi";
/** The chat before the turn: marked as holding Google data, unmarked with the turn making its first Google call, or neither. */
type Chat = "marked" | "first_call" | "none";

/** Text a Gmail result carried: the hall thread's subject. */
const MARKER = "ODYSSEUSMAILMARKER5e3a";
const SESSION = "ithaca-session";
/** The reason a failed subagent call records in a chat that holds Google data, as the contract states it. */
const SUBAGENT_REASON = "The subagent returned an error. Activity keeps no model text in a chat that holds Google data.";
const CLAUDE_GMAIL = "mcp__brain-ui__brain_google_gmail_read";
const GMAIL_RESULT = JSON.stringify({ ok: true, tool: "brain_google_gmail_read", result: { kind: "thread", view: "content",
  thread: { thread_id: "19a0c3d2e4f50a01", untrusted: { from: "penelope@example.com", subject: MARKER } } } });

/** Every Activity table, and which of them hold `marker` anywhere in any column. */
function markerHits(db: Db, marker: string): { tables: string[]; hits: string[] } {
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'activity%' OR name = 'notification_intents') ORDER BY name")
    .all() as Array<{ name: string }>).map(row => row.name);
  const hits: string[] = [];
  for (const table of tables) if (JSON.stringify(db.query(`SELECT * FROM "${table}"`).all()).includes(marker)) hits.push(table);
  return { tables, hits };
}

function eventsOf(db: Db, spanId: string): Array<{ type: string; payload: unknown }> {
  return (db.query("SELECT event_type, payload FROM activity_events WHERE span_id = ? ORDER BY event_index").all(spanId) as Array<{ event_type: string; payload: string }>)
    .map(row => ({ type: row.event_type, payload: (JSON.parse(row.payload) as { v: unknown }).v }));
}

const withheld = (text: string) => ({ withheld: "google", bytes: Buffer.byteLength(text, "utf8") });

function mark(db: Db, sessionId = SESSION) {
  db.query("INSERT INTO google_chat_markers (session_id, marked_at) VALUES (?, ?)").run(sessionId, Date.parse("2026-07-12T09:05:00Z"));
}

/**
 * One turn as each backend reports it. Claude: an `Agent` call whose subagent
 * (in `first_call`, after reading the hall thread) echoes the marker in its
 * transcript, summary and result, then a second `Agent` call that fails. pi:
 * (in `first_call`, a Gmail read) two `subagent` calls, the second failing.
 * Text written before the chat's first Google call carries no marker in
 * `first_call`: nothing from Google could be in it yet.
 */
function runTurn(backend: Backend, chat: Chat, db: Db, options: { sessionAtStart?: boolean; sessionInfo?: boolean } = {}) {
  const store = createActivityStore(db, { writer: "test" });
  if (chat === "marked") mark(db);
  const recorder = createTurnRecorder({ store, governanceDb: db }, { turnId: "voyage", sessionId: options.sessionAtStart === false ? null : SESSION });
  // A backend names the session at the turn's start whether or not the host knew it.
  if (options.sessionInfo !== false) recorder.observeFrame({ type: "session_info", sessionId: SESSION, isNew: false });
  const adapter = new StreamAdapter(event => recorder.observeActivity(event));
  const emit = (message: unknown) => {
    for (const frame of backend === "pi" ? mapPiEvent(message as never) : adapter.adapt(message as never)) recorder.observeFrame(frame);
  };
  const early = chat === "first_call" ? "" : ` ${MARKER}`;
  const input = {
    hall: backend === "claude" ? { description: "Read the hall thread", prompt: `Read the hall thread and quote it.${early}`, subagent_type: "general-purpose" }
      : { agent: "scout", task: `Quote the hall thread: ${MARKER}` },
    reply: backend === "claude" ? { description: "Draft a reply", prompt: `Answer Penelope: ${MARKER}`, subagent_type: "general-purpose" }
      : { agent: "scout", task: `Answer Penelope: ${MARKER}` },
  };
  if (backend === "claude") {
    const agent = (id: string, args: Record<string, unknown>) => {
      emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "Agent", input: {} } } });
      emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Agent", input: args }] } });
    };
    agent("toolu_agent_hall", input.hall);
    emit({ type: "system", subtype: "task_started", tool_use_id: "toolu_agent_hall", task_id: "task-hall", subagent_type: "general-purpose",
      description: `Read the hall thread${early}` });
    if (chat === "first_call") {
      emit({ type: "assistant", parent_tool_use_id: "toolu_agent_hall", message: { content: [{ type: "tool_use", id: "toolu_gmail", name: CLAUDE_GMAIL,
        input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" } }] } });
      emit({ type: "user", parent_tool_use_id: "toolu_agent_hall", message: { content: [{ type: "tool_result", tool_use_id: "toolu_gmail", content: GMAIL_RESULT }] } });
    }
    emit({ type: "assistant", parent_tool_use_id: "toolu_agent_hall", message: { content: [{ type: "text", text: `Penelope writes: ${MARKER}` }] } });
    emit({ type: "user", parent_tool_use_id: "toolu_agent_hall", message: { content: [{ type: "text", text: `Quote it once more: ${MARKER}` }] } });
    emit({ type: "system", subtype: "task_notification", tool_use_id: "toolu_agent_hall", task_id: "task-hall", status: "completed",
      summary: `Found the hall thread: ${MARKER}`, usage: { total_tokens: 1200, tool_uses: 1, duration_ms: 900 } });
    emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent_hall",
      content: [{ type: "text", text: `The hall thread says ${MARKER}` }] }] } });
    agent("toolu_agent_reply", input.reply);
    emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent_reply",
      content: `The reply failed on ${MARKER}`, is_error: true }] } });
  } else {
    const call = (id: string, toolName: string, args: Record<string, unknown>, output: string, isError: boolean) => {
      emit({ type: "tool_execution_start", toolCallId: id, toolName, args });
      emit({ type: "tool_execution_end", toolCallId: id, toolName, result: { content: [{ type: "text", text: output }] }, isError });
    };
    if (chat === "first_call") call("pi-gmail", "brain_google_gmail_read", { target: "thread", id: "19a0c3d2e4f50a01", view: "content" }, GMAIL_RESULT, false);
    call("toolu_agent_hall", "subagent", input.hall, `The hall thread says ${MARKER}`, false);
    call("toolu_agent_reply", "subagent", input.reply, `The reply failed on ${MARKER}`, true);
  }
  // No host reason: the run's rollup can take one only from a span.
  recorder.finish("error");
  return { store, recorder, input };
}

describe("a chat that holds Google data keeps no model text in Activity (#5537 D1)", () => {
  for (const backend of ["claude", "pi"] as const) for (const chat of ["marked", "first_call"] as const) {
    test(`${backend}, ${chat === "marked" ? "a chat marked before the turn" : "a turn that makes the chat's first Google call"}: the marker reaches no Activity table`, async () => {
      const db = createUiDb(":memory:");
      try {
        const { store, recorder, input } = runTurn(backend, chat, db);
        await recorder.settled();
        const { tables, hits } = markerHits(db, MARKER);
        expect(tables, "ACTIVITY_TABLES_SEARCHED").toEqual(expect.arrayContaining(
          ["activity_changes", "activity_events", "activity_run_rollups", "activity_spans", "activity_turn_lifecycles"]));
        expect(hits, `GOOGLE_CHAT_NO_MODEL_TEXT ${backend} ${chat}`).toEqual([]);

        // The subagent call's input, written before the chat's first Google call, is recorded as before; after it, only its size.
        const hallInput = JSON.stringify(input.hall);
        const hall = eventsOf(db, "toolu_agent_hall");
        expect(hall.find(event => event.type === "tool_input")?.payload, "SUBAGENT_INPUT")
          .toEqual(chat === "first_call" && backend === "claude" ? hallInput : withheld(hallInput));
        expect(hall.find(event => event.type === "tool_output")?.payload, "SUBAGENT_OUTPUT_WITHHELD").toEqual(withheld(`The hall thread says ${MARKER}`));
        expect(eventsOf(db, "toolu_agent_reply").map(event => event.payload), "FAILED_SUBAGENT_EVENTS_WITHHELD").toEqual([
          withheld(JSON.stringify(input.reply)), withheld(`The reply failed on ${MARKER}`)]);
        expect(store.getSpan("toolu_agent_reply"), "FAILED_SUBAGENT_FIXED_REASON").toMatchObject({ outcome: "error", outcomeReason: SUBAGENT_REASON });
        const rollup = rowToRunRollup(db.query("SELECT * FROM activity_run_rollups WHERE run_id = 'voyage'").get());
        expect(rollup.failureReason, "ROLLUP_FIXED_REASON").toBe(SUBAGENT_REASON);
        if (backend === "claude") {
          expect(hall.filter(event => event.type.startsWith("transcript_")), "TRANSCRIPTS_WITHHELD").toEqual([
            { type: "transcript_assistant", payload: withheld(`Penelope writes: ${MARKER}`) },
            { type: "transcript_user", payload: withheld(`Quote it once more: ${MARKER}`) }]);
          expect(store.getSpan("toolu_agent_hall")?.attrs, "SUBAGENT_ATTRS_WITHHELD").toMatchObject({
            "subagent.type": "general-purpose",
            "subagent.description": chat === "first_call" ? "Read the hall thread" : withheld(`Read the hall thread ${MARKER}`),
            "subagent.summary": withheld(`Found the hall thread: ${MARKER}`),
          });
        }
      } finally { db.close(); }
    });
  }

  for (const backend of ["claude", "pi"] as const) test(`${backend}, a chat with no Google data: the same frames are recorded as before`, async () => {
    const db = createUiDb(":memory:");
    try {
      const { store, recorder, input } = runTurn(backend, "none", db);
      await recorder.settled();
      expect(markerHits(db, MARKER).hits, `CONTROL_KEEPS_MODEL_TEXT ${backend}`).toEqual(["activity_events", "activity_run_rollups", "activity_spans"]);
      expect(eventsOf(db, "toolu_agent_reply").map(event => event.payload), "CONTROL_SUBAGENT_EVENTS").toEqual([
        JSON.stringify(input.reply), `The reply failed on ${MARKER}`]);
      expect(store.getSpan("toolu_agent_reply")?.outcomeReason, "CONTROL_SUBAGENT_REASON").toBe(`The reply failed on ${MARKER}`);
      if (backend === "claude") {
        expect(eventsOf(db, "toolu_agent_hall").filter(event => event.type.startsWith("transcript_")).map(event => event.payload), "CONTROL_TRANSCRIPTS")
          .toEqual([`Penelope writes: ${MARKER}`, `Quote it once more: ${MARKER}`]);
        expect(store.getSpan("toolu_agent_hall")?.attrs, "CONTROL_SUBAGENT_ATTRS").toMatchObject({
          "subagent.description": `Read the hall thread ${MARKER}`, "subagent.summary": `Found the hall thread: ${MARKER}` });
      }
    } finally { db.close(); }
  });

  test("the mark is read once per turn, when the turn's chat is known, and never per frame", async () => {
    for (const sessionAtStart of [true, false]) {
      const db = createUiDb(":memory:");
      const query = spyOn(db, "query");
      try {
        const { recorder } = runTurn("claude", "marked", db, { sessionAtStart });
        await recorder.settled();
        const reads = query.mock.calls.filter(([sql]) => String(sql).includes("google_chat_markers") && !String(sql).startsWith("INSERT"));
        expect(reads.length, `GOOGLE_CHAT_MARK_READ_ONCE session at start: ${sessionAtStart}`).toBe(1);
        expect(markerHits(db, MARKER).hits, `GOOGLE_CHAT_MARK_READ_AT_SESSION session at start: ${sessionAtStart}`).toEqual([]);
      } finally { query.mockRestore(); db.close(); }
    }
  });

  // A Google call that only one of its frames names still makes the chat hold Google data from that call on (#5125's either-frame rule).
  for (const [label, frames] of [
    ["a Google start frame whose complete frame never arrived", [{ type: "tool_use_start", toolUseId: "toolu_gmail", toolName: CLAUDE_GMAIL }]],
    ["another tool's start frame with a Google complete frame", [{ type: "tool_use_start", toolUseId: "toolu_gmail", toolName: "TodoWrite" },
      { type: "tool_use_complete", toolUseId: "toolu_gmail", toolName: "brain_google_gmail_read", input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" } }]],
  ] as const) test(`${label} withholds the subagent text after it`, async () => {
    const db = createUiDb(":memory:");
    try {
      const store = createActivityStore(db, { writer: "test" });
      const recorder = createTurnRecorder({ store, governanceDb: db }, { turnId: "voyage", sessionId: SESSION });
      for (const frame of frames) recorder.observeFrame(frame as never);
      recorder.observeFrame({ type: "tool_result", toolUseId: "toolu_gmail", output: GMAIL_RESULT, isError: false });
      recorder.observeFrame({ type: "tool_use_start", toolUseId: "toolu_agent_hall", toolName: "Agent" });
      recorder.observeFrame({ type: "tool_use_complete", toolUseId: "toolu_agent_hall", toolName: "Agent", input: { prompt: `Quote ${MARKER}` } });
      recorder.observeActivity({ kind: "subagent_transcript", toolUseId: "toolu_agent_hall", role: "assistant", text: `Penelope writes: ${MARKER}` });
      recorder.observeFrame({ type: "tool_result", toolUseId: "toolu_agent_hall", output: `The hall thread says ${MARKER}`, isError: false });
      recorder.finish("success");
      await recorder.settled();
      expect(markerHits(db, MARKER).hits, `GOOGLE_CHAT_EITHER_FRAME_WITHHOLDS ${label}`).toEqual([]);
    } finally { db.close(); }
  });

  test("a mark that cannot be read withholds as if the chat held Google data", async () => {
    const db = createUiDb(":memory:");
    try {
      db.exec("DROP TABLE google_chat_markers");
      const { recorder } = runTurn("claude", "none", db);
      await recorder.settled();
      expect(markerHits(db, MARKER).hits, "GOOGLE_CHAT_UNREADABLE_MARK_WITHHOLDS").toEqual([]);
    } finally { db.close(); }
  });
});

describe("a roadblock never takes text from a Google tool's output (#5537 D2)", () => {
  /** Error output naming a structural brain area and a network-like code, both text Google's answer carried. */
  const OUTPUT = JSON.stringify({ ok: false, tool: "brain_google_gmail_read", error: { code: "upstream_error", reason: null,
    message: `EACCES: permission denied, open '/ithaca/.brain/${MARKER}.md'; E${MARKER.toUpperCase()} ECONNREFUSED` } });
  const T0 = 1_800_000_000_000;
  const traced = (tool: string, extra: Partial<TracedCall> = {}): TracedCall => ({ toolCallId: "toolu_loom", tool, input: { target: "thread", id: "19a0c3d2e4f50a01" },
    startedAt: T0, endedAt: T0 + 10, output: OUTPUT, isError: true, denied: null, ...extra });
  const trace = (calls: TracedCall[]) => ({ startedAt: T0, endedAt: T0 + 100, calls, usage: [], finalUsage: null, outcomeDetail: null });

  test("a Google call in either backend's name contributes no denied area and no output text", () => {
    for (const tool of ["brain_google_gmail_read", CLAUDE_GMAIL]) {
      const [episode, ...rest] = classifyRoadblocks(trace([traced(tool)]), []);
      expect(rest, `ROADBLOCK_ONE_EPISODE ${tool}`).toEqual([]);
      expect(JSON.stringify(episode).includes(".brain/*") || JSON.stringify(episode).toLowerCase().includes(MARKER.toLowerCase()), `ROADBLOCK_GOOGLE_NO_OUTPUT_TEXT ${tool}`).toBe(false);
      expect(episode, `ROADBLOCK_GOOGLE_TOOL_ERROR ${tool}`).toMatchObject({ category: "tool_error", signature: expect.stringMatching(/\|tool_error error$/) });
    }
    // Control: the same output on another tool still names its area, so the check above can fail.
    expect(classifyRoadblocks(trace([traced("TodoWrite")]), [])[0], "ROADBLOCK_OTHER_TOOL_KEEPS_AREA").toMatchObject({ category: "fs_denied", signature: expect.stringContaining("EACCES .brain/*") });
  });

  test("through the recorder, a Google call named by either frame stores no roadblock carrying its output", async () => {
    for (const [label, startName, completeName] of [["pi name", "brain_google_gmail_read", "brain_google_gmail_read"], ["claude name", CLAUDE_GMAIL, CLAUDE_GMAIL],
      ["a Google complete frame after another tool's start", "TodoWrite", "brain_google_gmail_read"]] as const) {
      const db = createUiDb(":memory:");
      try {
        const store = createActivityStore(db, { writer: "test" });
        const recorder = createTurnRecorder({ store, governanceDb: db }, { turnId: "voyage", sessionId: null });
        recorder.observeFrame({ type: "tool_use_start", toolUseId: "toolu_loom", toolName: startName });
        recorder.observeFrame({ type: "tool_use_complete", toolUseId: "toolu_loom", toolName: completeName, input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" } });
        recorder.observeFrame({ type: "tool_result", toolUseId: "toolu_loom", output: OUTPUT, isError: true });
        recorder.finish("error");
        await recorder.settled();
        const stored = queryGovernanceEvents(db, { turnId: "voyage", kinds: ["roadblock"], limit: 10 }).map(event => event.payload);
        expect(stored.length, `ROADBLOCK_RECORDED ${label}`).toBe(1);
        const text = JSON.stringify(stored);
        expect(text.includes(".brain/*") || text.toLowerCase().includes(MARKER.toLowerCase()) || text.includes("EACCES"), `ROADBLOCK_STORED_NO_OUTPUT_TEXT ${label}`).toBe(false);
        expect(stored[0], `ROADBLOCK_STORED_TOOL_ERROR ${label}`).toMatchObject({ category: "tool_error" });
      } finally { db.close(); }
    }
  });
});
