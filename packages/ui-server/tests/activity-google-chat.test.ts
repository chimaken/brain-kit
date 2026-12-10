/**
 * A chat that holds Google data keeps no free model text in Activity, and a
 * roadblock never takes text from a Google tool's output (#5537, Decision
 * D1–D2). Each backend's frames run through its real adapter (Claude's
 * `StreamAdapter`, pi's `mapPiEvent`) into the real recorder and a real ui.db
 * Activity store; every Activity table is then searched for a marker a Gmail
 * result carried, which a subagent echoed, the model copied into its `Agent`
 * (pi: `subagent`) calls, and the runtime's terminal failure repeated.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { StreamAdapter } from "../../ui-backend-claude/src/stream-adapter.js";
import { mapPiEvent } from "../../ui-backend-pi/src/event-adapter.js";
import { createTurnFailureTracker } from "../../ui-backend-pi/src/turn-failure.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import { createRuntimeStatus } from "../src/activity/runtime-status.js";
import { createActivityStore, rowToRunRollup, type RunRollupDbRow } from "../src/activity/store.js";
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
const SUBAGENT_REASON =
  "The subagent returned an error. Activity keeps no model text in a chat that holds Google data.";
/** The reason a run whose runtime reported a failure records in such a chat, as the contract states it. */
const RUN_REASON =
  "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data.";
/** The runtime's own failure text, as each backend's terminal result carries it. */
const RUN_FAILURE = {
  claude: `The run failed on ${MARKER}`,
  pi: `500 The run failed on ${MARKER}`,
};
const CLAUDE_GMAIL = "mcp__brain-ui__brain_google_gmail_read";
const GMAIL_RESULT = JSON.stringify({
  ok: true,
  tool: "brain_google_gmail_read",
  result: {
    kind: "thread",
    view: "content",
    thread: {
      thread_id: "19a0c3d2e4f50a01",
      untrusted: { from: "penelope@example.com", subject: MARKER },
    },
  },
});

/** Every Activity table, and which of them hold `marker` anywhere in any column. */
function markerHits(db: Db, marker: string): { tables: string[]; hits: string[] } {
  const tables = (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'activity%' OR name = 'notification_intents') ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  const hits: string[] = [];
  for (const table of tables)
    if (JSON.stringify(db.query(`SELECT * FROM "${table}"`).all()).includes(marker))
      hits.push(table);
  return { tables, hits };
}

function eventsOf(db: Db, spanId: string): Array<{ type: string; payload: unknown }> {
  return (
    db
      .query(
        "SELECT event_type, payload FROM activity_events WHERE span_id = ? ORDER BY event_index",
      )
      .all(spanId) as Array<{ event_type: string; payload: string }>
  ).map((row) => ({
    type: row.event_type,
    payload: (JSON.parse(row.payload) as { v: unknown }).v,
  }));
}

const withheld = (text: string) => ({ withheld: "google", bytes: Buffer.byteLength(text, "utf8") });

function mark(db: Db, sessionId = SESSION) {
  db.query("INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)").run(
    sessionId,
    "odysseus@example.com",
    Date.parse("2026-07-12T09:05:00Z"),
  );
}

/**
 * One turn as each backend reports it. Claude: an `Agent` call whose subagent
 * (in `first_call`, after reading the hall thread) echoes the marker in its
 * transcript, summary and result, then a second `Agent` call that fails. pi:
 * (in `first_call`, a Gmail read) two `subagent` calls, the second failing.
 * Text written before the chat's first Google call carries no marker in
 * `first_call`: nothing from Google could be in it yet.
 */
function runTurn(
  backend: Backend,
  chat: Chat,
  db: Db,
  options: { sessionAtStart?: boolean; sessionInfo?: boolean } = {},
) {
  const store = createActivityStore(db, { writer: "test" });
  if (chat === "marked") mark(db);
  const recorder = createTurnRecorder(
    { store, governanceDb: db },
    { turnId: "voyage", sessionId: options.sessionAtStart === false ? null : SESSION },
  );
  // A backend names the session at the turn's start whether or not the host knew it.
  if (options.sessionInfo !== false)
    recorder.observeFrame({ type: "session_info", sessionId: SESSION, isNew: false });
  const adapter = new StreamAdapter((event) => recorder.observeActivity(event));
  const emit = (message: unknown) => {
    for (const frame of backend === "pi"
      ? mapPiEvent(message as never)
      : adapter.adapt(message as never))
      recorder.observeFrame(frame);
  };
  const early = chat === "first_call" ? "" : ` ${MARKER}`;
  const input = {
    hall:
      backend === "claude"
        ? {
            description: "Read the hall thread",
            prompt: `Read the hall thread and quote it.${early}`,
            subagent_type: "general-purpose",
          }
        : { agent: "scout", task: `Quote the hall thread: ${MARKER}` },
    reply:
      backend === "claude"
        ? {
            description: "Draft a reply",
            prompt: `Answer Penelope: ${MARKER}`,
            subagent_type: "general-purpose",
          }
        : { agent: "scout", task: `Answer Penelope: ${MARKER}` },
  };
  if (backend === "claude") {
    const agent = (id: string, args: Record<string, unknown>) => {
      emit({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id, name: "Agent", input: {} },
        },
      });
      emit({
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id, name: "Agent", input: args }] },
      });
    };
    agent("toolu_agent_hall", input.hall);
    emit({
      type: "system",
      subtype: "task_started",
      tool_use_id: "toolu_agent_hall",
      task_id: "task-hall",
      subagent_type: "general-purpose",
      description: `Read the hall thread${early}`,
    });
    if (chat === "first_call") {
      emit({
        type: "assistant",
        parent_tool_use_id: "toolu_agent_hall",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_gmail",
              name: CLAUDE_GMAIL,
              input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" },
            },
          ],
        },
      });
      emit({
        type: "user",
        parent_tool_use_id: "toolu_agent_hall",
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_gmail", content: GMAIL_RESULT }],
        },
      });
    }
    emit({
      type: "assistant",
      parent_tool_use_id: "toolu_agent_hall",
      message: { content: [{ type: "text", text: `Penelope writes: ${MARKER}` }] },
    });
    emit({
      type: "user",
      parent_tool_use_id: "toolu_agent_hall",
      message: { content: [{ type: "text", text: `Quote it once more: ${MARKER}` }] },
    });
    emit({
      type: "system",
      subtype: "task_notification",
      tool_use_id: "toolu_agent_hall",
      task_id: "task-hall",
      status: "completed",
      summary: `Found the hall thread: ${MARKER}`,
      usage: { total_tokens: 1200, tool_uses: 1, duration_ms: 900 },
    });
    emit({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_agent_hall",
            content: [{ type: "text", text: `The hall thread says ${MARKER}` }],
          },
        ],
      },
    });
    agent("toolu_agent_reply", input.reply);
    emit({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_agent_reply",
            content: `The reply failed on ${MARKER}`,
            is_error: true,
          },
        ],
      },
    });
  } else {
    const call = (
      id: string,
      toolName: string,
      args: Record<string, unknown>,
      output: string,
      isError: boolean,
    ) => {
      emit({ type: "tool_execution_start", toolCallId: id, toolName, args });
      emit({
        type: "tool_execution_end",
        toolCallId: id,
        toolName,
        result: { content: [{ type: "text", text: output }] },
        isError,
      });
    };
    if (chat === "first_call")
      call(
        "pi-gmail",
        "brain_google_gmail_read",
        { target: "thread", id: "19a0c3d2e4f50a01", view: "content" },
        GMAIL_RESULT,
        false,
      );
    call("toolu_agent_hall", "subagent", input.hall, `The hall thread says ${MARKER}`, false);
    call("toolu_agent_reply", "subagent", input.reply, `The reply failed on ${MARKER}`, true);
  }
  failedResult(backend, recorder, emit);
  // No host reason: the run's reason is the runtime's, and its rollup takes the root's.
  recorder.finish("error");
  return { store, recorder, input };
}

/**
 * The runtime ends the turn on a failure whose text repeats the mail: Claude's `success` result with `is_error`
 * through its adapter, and pi's terminal result built from the tracker that follows its last assistant answer.
 */
function failedResult(
  backend: Backend,
  recorder: ReturnType<typeof createTurnRecorder>,
  emit: (message: unknown) => void,
) {
  if (backend === "claude") {
    emit({
      type: "result",
      subtype: "success",
      is_error: true,
      result: RUN_FAILURE.claude,
      session_id: SESSION,
      duration_ms: 1,
      num_turns: 1,
    });
    return;
  }
  const failures = createTurnFailureTracker();
  failures.observe({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: RUN_FAILURE.pi },
  } as never);
  recorder.observeFrame({
    type: "result",
    sessionId: SESSION,
    outcome: "error",
    isError: true,
    durationMs: 1,
    numTurns: 1,
    failure: failures.failure()!,
  });
}

describe("a chat that holds Google data keeps no model text in Activity (#5537 D1)", () => {
  for (const backend of ["claude", "pi"] as const)
    for (const chat of ["marked", "first_call"] as const) {
      test(`${backend}, ${chat === "marked" ? "a chat marked before the turn" : "a turn that makes the chat's first Google call"}: the marker reaches no Activity table`, async () => {
        const db = createUiDb(":memory:");
        try {
          const { store, recorder, input } = runTurn(backend, chat, db);
          await recorder.settled();
          const { tables, hits } = markerHits(db, MARKER);
          expect(tables, "ACTIVITY_TABLES_SEARCHED").toEqual(
            expect.arrayContaining([
              "activity_changes",
              "activity_events",
              "activity_run_rollups",
              "activity_spans",
              "activity_turn_lifecycles",
            ]),
          );
          expect(hits, `GOOGLE_CHAT_NO_MODEL_TEXT ${backend} ${chat}`).toEqual([]);

          // The subagent call's input, written before the chat's first Google call, is recorded as before; after it, only its size.
          const hallInput = JSON.stringify(input.hall);
          const hall = eventsOf(db, "toolu_agent_hall");
          expect(
            hall.find((event) => event.type === "tool_input")?.payload,
            "SUBAGENT_INPUT",
          ).toEqual(
            chat === "first_call" && backend === "claude" ? hallInput : withheld(hallInput),
          );
          expect(
            hall.find((event) => event.type === "tool_output")?.payload,
            "SUBAGENT_OUTPUT_WITHHELD",
          ).toEqual(withheld(`The hall thread says ${MARKER}`));
          expect(
            eventsOf(db, "toolu_agent_reply").map((event) => event.payload),
            "FAILED_SUBAGENT_EVENTS_WITHHELD",
          ).toEqual([
            withheld(JSON.stringify(input.reply)),
            withheld(`The reply failed on ${MARKER}`),
          ]);
          expect(store.getSpan("toolu_agent_reply"), "FAILED_SUBAGENT_FIXED_REASON").toMatchObject({
            outcome: "error",
            outcomeReason: SUBAGENT_REASON,
          });
          // The runtime's failure text is withheld from the root, so the rollup, which takes the root's reason, keeps the fixed one.
          expect(
            store.getSpan("voyage:turn"),
            `ROOT_FIXED_REASON ${backend} ${chat}`,
          ).toMatchObject({ outcome: "error", outcomeReason: RUN_REASON });
          const rollup = rowToRunRollup(
            db
              .query("SELECT * FROM activity_run_rollups WHERE run_id = 'voyage'")
              .get() as RunRollupDbRow,
          );
          expect(rollup.failureReason, `ROLLUP_FIXED_REASON ${backend} ${chat}`).toBe(RUN_REASON);
          if (backend === "claude") {
            expect(
              hall.filter((event) => event.type.startsWith("transcript_")),
              "TRANSCRIPTS_WITHHELD",
            ).toEqual([
              { type: "transcript_assistant", payload: withheld(`Penelope writes: ${MARKER}`) },
              { type: "transcript_user", payload: withheld(`Quote it once more: ${MARKER}`) },
            ]);
            expect(
              store.getSpan("toolu_agent_hall")?.attrs,
              "SUBAGENT_ATTRS_WITHHELD",
            ).toMatchObject({
              "subagent.type": "general-purpose",
              "subagent.description":
                chat === "first_call"
                  ? "Read the hall thread"
                  : withheld(`Read the hall thread ${MARKER}`),
              "subagent.summary": withheld(`Found the hall thread: ${MARKER}`),
            });
          }
        } finally {
          db.close();
        }
      });
    }

  for (const backend of ["claude", "pi"] as const)
    test(`${backend}, a chat with no Google data: the same frames are recorded as before`, async () => {
      const db = createUiDb(":memory:");
      try {
        const { store, recorder, input } = runTurn(backend, "none", db);
        await recorder.settled();
        expect(markerHits(db, MARKER).hits, `CONTROL_KEEPS_MODEL_TEXT ${backend}`).toEqual([
          "activity_events",
          "activity_run_rollups",
          "activity_spans",
        ]);
        expect(
          eventsOf(db, "toolu_agent_reply").map((event) => event.payload),
          "CONTROL_SUBAGENT_EVENTS",
        ).toEqual([JSON.stringify(input.reply), `The reply failed on ${MARKER}`]);
        expect(store.getSpan("toolu_agent_reply")?.outcomeReason, "CONTROL_SUBAGENT_REASON").toBe(
          `The reply failed on ${MARKER}`,
        );
        expect(store.getSpan("voyage:turn")?.outcomeReason, `CONTROL_ROOT_REASON ${backend}`).toBe(
          RUN_FAILURE[backend],
        );
        expect(
          rowToRunRollup(
            db
              .query("SELECT * FROM activity_run_rollups WHERE run_id = 'voyage'")
              .get() as RunRollupDbRow,
          ).failureReason,
          `CONTROL_ROLLUP_REASON ${backend}`,
        ).toBe(RUN_FAILURE[backend]);
        if (backend === "claude") {
          expect(
            eventsOf(db, "toolu_agent_hall")
              .filter((event) => event.type.startsWith("transcript_"))
              .map((event) => event.payload),
            "CONTROL_TRANSCRIPTS",
          ).toEqual([`Penelope writes: ${MARKER}`, `Quote it once more: ${MARKER}`]);
          expect(store.getSpan("toolu_agent_hall")?.attrs, "CONTROL_SUBAGENT_ATTRS").toMatchObject({
            "subagent.description": `Read the hall thread ${MARKER}`,
            "subagent.summary": `Found the hall thread: ${MARKER}`,
          });
        }
      } finally {
        db.close();
      }
    });

  test("the mark is read once per turn, when the turn's chat is known, and never per frame", async () => {
    for (const sessionAtStart of [true, false]) {
      const db = createUiDb(":memory:");
      const query = spyOn(db, "query");
      try {
        const { recorder } = runTurn("claude", "marked", db, { sessionAtStart });
        await recorder.settled();
        const reads = query.mock.calls.filter(
          ([sql]) =>
            String(sql).includes("google_chat_markers") && !String(sql).startsWith("INSERT"),
        );
        expect(reads.length, `GOOGLE_CHAT_MARK_READ_ONCE session at start: ${sessionAtStart}`).toBe(
          1,
        );
        expect(
          markerHits(db, MARKER).hits,
          `GOOGLE_CHAT_MARK_READ_AT_SESSION session at start: ${sessionAtStart}`,
        ).toEqual([]);
      } finally {
        query.mockRestore();
        db.close();
      }
    }
  });

  // A Google call that only one of its frames names still makes the chat hold Google data from that call on (#5125's either-frame rule).
  for (const [label, frames] of [
    [
      "a Google start frame whose complete frame never arrived",
      [{ type: "tool_use_start", toolUseId: "toolu_gmail", toolName: CLAUDE_GMAIL }],
    ],
    [
      "another tool's start frame with a Google complete frame",
      [
        { type: "tool_use_start", toolUseId: "toolu_gmail", toolName: "TodoWrite" },
        {
          type: "tool_use_complete",
          toolUseId: "toolu_gmail",
          toolName: "brain_google_gmail_read",
          input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" },
        },
      ],
    ],
  ] as const)
    test(`${label} withholds the subagent text after it`, async () => {
      const db = createUiDb(":memory:");
      try {
        const store = createActivityStore(db, { writer: "test" });
        const recorder = createTurnRecorder(
          { store, governanceDb: db },
          { turnId: "voyage", sessionId: SESSION },
        );
        for (const frame of frames) recorder.observeFrame(frame as never);
        recorder.observeFrame({
          type: "tool_result",
          toolUseId: "toolu_gmail",
          output: GMAIL_RESULT,
          isError: false,
        });
        recorder.observeFrame({
          type: "tool_use_start",
          toolUseId: "toolu_agent_hall",
          toolName: "Agent",
        });
        recorder.observeFrame({
          type: "tool_use_complete",
          toolUseId: "toolu_agent_hall",
          toolName: "Agent",
          input: { prompt: `Quote ${MARKER}` },
        });
        recorder.observeActivity({
          kind: "subagent_transcript",
          toolUseId: "toolu_agent_hall",
          role: "assistant",
          text: `Penelope writes: ${MARKER}`,
        });
        recorder.observeFrame({
          type: "tool_result",
          toolUseId: "toolu_agent_hall",
          output: `The hall thread says ${MARKER}`,
          isError: false,
        });
        recorder.finish("success");
        await recorder.settled();
        expect(markerHits(db, MARKER).hits, `GOOGLE_CHAT_EITHER_FRAME_WITHHOLDS ${label}`).toEqual(
          [],
        );
      } finally {
        db.close();
      }
    });

  test("a mark that cannot be read withholds as if the chat held Google data, and keeps its cause where the owner reads it", async () => {
    const db = createUiDb(":memory:");
    try {
      db.exec("DROP TABLE google_chat_markers");
      const before = Date.now();
      const { recorder } = runTurn("claude", "none", db);
      await recorder.settled();
      // The governance record (GET /api/governance/events): which read failed, for which chat and turn, when, and why.
      const causes = (
        db
          .query(
            "SELECT turn_id, at, actor, payload FROM governance_events WHERE kind = 'google_mark_unreadable'",
          )
          .all() as Array<{ turn_id: string; at: number; actor: string; payload: string }>
      ).map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown }));
      expect(causes, "GOOGLE_MARK_UNREADABLE_RECORDED activity").toEqual([
        {
          turn_id: "voyage",
          at: expect.any(Number),
          actor: "interactive",
          payload: {
            read: "activity_turn",
            sessionId: SESSION,
            errorClass: expect.stringMatching(/^SQLiteError/),
            message: expect.stringContaining("google_chat_markers"),
          },
        },
      ]);
      expect(
        causes[0]!.at >= before && causes[0]!.at <= Date.now(),
        "GOOGLE_MARK_UNREADABLE_TIME activity",
      ).toBe(true);
      expect(markerHits(db, MARKER).hits, "GOOGLE_CHAT_UNREADABLE_MARK_WITHHOLDS").toEqual([]);
    } finally {
      db.close();
    }
  });

  // The run's end closes every span still open (the cascade): with the host's account, never the runtime's text.
  for (const backend of ["claude", "pi"] as const)
    test(`${backend}: a subagent span still open when a failed run ends keeps no runtime failure text`, async () => {
      const db = createUiDb(":memory:");
      try {
        mark(db);
        const store = createActivityStore(db, { writer: "test" });
        const recorder = createTurnRecorder(
          { store, governanceDb: db },
          { turnId: "voyage", sessionId: SESSION },
        );
        recorder.observeFrame({ type: "session_info", sessionId: SESSION, isNew: false });
        const adapter = new StreamAdapter((event) => recorder.observeActivity(event));
        recorder.observeFrame({
          type: "tool_use_start",
          toolUseId: "toolu_agent_open",
          toolName: backend === "claude" ? "Agent" : "subagent",
        });
        failedResult(backend, recorder, (message) => {
          for (const frame of adapter.adapt(message as never)) recorder.observeFrame(frame);
        });
        recorder.finish("error");
        await recorder.settled();
        expect(markerHits(db, MARKER).hits, `CASCADE_NO_RUNTIME_TEXT ${backend}`).toEqual([]);
        expect(store.getSpan("toolu_agent_open"), `CASCADE_HOST_ACCOUNT ${backend}`).toMatchObject({
          outcome: "cancelled",
          outcomeReason: "turn error",
        });
      } finally {
        db.close();
      }
    });

  // The runtime's failure text reaches Activity by a second root path: the auth failure event Claude's adapter reports
  // before its terminal result carries the same text (#5537 review F1).
  test("an auth failure's runtime text reaches no Activity table in a chat that holds Google data; its class is kept", async () => {
    const text = `Invalid API key while answering ${MARKER}`;
    for (const chat of ["marked", "none"] as const) {
      const db = createUiDb(":memory:");
      try {
        if (chat === "marked") mark(db);
        const store = createActivityStore(db, { writer: "test" });
        const recorder = createTurnRecorder(
          { store, governanceDb: db },
          { turnId: "voyage", sessionId: SESSION },
        );
        recorder.observeFrame({ type: "session_info", sessionId: SESSION, isNew: false });
        const adapter = new StreamAdapter((event) => recorder.observeActivity(event));
        const emit = (message: unknown) => {
          for (const frame of adapter.adapt(message as never)) recorder.observeFrame(frame);
        };
        emit({
          type: "assistant",
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: { content: [{ type: "text", text }] },
        });
        emit({
          type: "result",
          subtype: "success",
          is_error: true,
          result: text,
          session_id: SESSION,
          duration_ms: 1,
          num_turns: 1,
        });
        recorder.finish("error");
        await recorder.settled();
        const auth = eventsOf(db, "voyage:turn")
          .filter((event) => event.type === "auth_failure")
          .map((event) => event.payload);
        if (chat === "marked") {
          expect(markerHits(db, MARKER).hits, "AUTH_FAILURE_TEXT_WITHHELD").toEqual([]);
          expect(auth, "AUTH_FAILURE_CLASS_KEPT").toEqual([
            { errorClass: "authentication_failed" },
          ]);
          expect(
            store.getSpan("voyage:turn")?.outcomeReason,
            "AUTH_FAILURE_ROOT_FIXED_REASON",
          ).toBe(RUN_REASON);
        } else {
          expect(auth, "CONTROL_AUTH_FAILURE_TEXT").toEqual([
            { errorClass: "authentication_failed", message: text },
          ]);
        }
      } finally {
        db.close();
      }
    }
  });

  test("a chat whose mark reads cleanly records no unreadable cause", async () => {
    for (const chat of ["marked", "none"] as const) {
      const db = createUiDb(":memory:");
      try {
        const { recorder } = runTurn("claude", chat, db);
        await recorder.settled();
        expect(
          db
            .query(
              "SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'google_mark_unreadable'",
            )
            .get(),
          `GOOGLE_MARK_READABLE_RECORDS_NOTHING ${chat}`,
        ).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    }
  });
});

describe("a roadblock never takes text from a Google tool's output (#5537 D2)", () => {
  /** Error output naming a structural brain area and a network-like code, both text Google's answer carried. */
  const OUTPUT = JSON.stringify({
    ok: false,
    tool: "brain_google_gmail_read",
    error: {
      code: "upstream_error",
      reason: null,
      message: `EACCES: permission denied, open '/ithaca/.brain/${MARKER}.md'; E${MARKER.toUpperCase()} ECONNREFUSED`,
    },
  });
  const T0 = 1_800_000_000_000;
  const traced = (tool: string, extra: Partial<TracedCall> = {}): TracedCall => ({
    toolCallId: "toolu_loom",
    tool,
    input: { target: "thread", id: "19a0c3d2e4f50a01" },
    startedAt: T0,
    endedAt: T0 + 10,
    output: OUTPUT,
    isError: true,
    denied: null,
    ...extra,
  });
  const trace = (calls: TracedCall[]) => ({
    startedAt: T0,
    endedAt: T0 + 100,
    calls,
    usage: [],
    finalUsage: null,
    outcomeDetail: null,
  });

  test("a Google call in either backend's name contributes no denied area and no output text", () => {
    for (const tool of ["brain_google_gmail_read", CLAUDE_GMAIL]) {
      const [episode, ...rest] = classifyRoadblocks(trace([traced(tool)]), []);
      expect(rest, `ROADBLOCK_ONE_EPISODE ${tool}`).toEqual([]);
      expect(
        JSON.stringify(episode).includes(".brain/*") ||
          JSON.stringify(episode).toLowerCase().includes(MARKER.toLowerCase()),
        `ROADBLOCK_GOOGLE_NO_OUTPUT_TEXT ${tool}`,
      ).toBe(false);
      expect(episode, `ROADBLOCK_GOOGLE_TOOL_ERROR ${tool}`).toMatchObject({
        category: "tool_error",
        signature: expect.stringMatching(/\|tool_error error$/),
      });
    }
    // Control: the same output on another tool still names its area, so the check above can fail.
    expect(
      classifyRoadblocks(trace([traced("TodoWrite")]), [])[0],
      "ROADBLOCK_OTHER_TOOL_KEEPS_AREA",
    ).toMatchObject({
      category: "fs_denied",
      signature: expect.stringContaining("EACCES .brain/*"),
    });
  });

  test("through the recorder, a Google call named by either frame stores no roadblock carrying its output", async () => {
    for (const [label, startName, completeName] of [
      ["pi name", "brain_google_gmail_read", "brain_google_gmail_read"],
      ["claude name", CLAUDE_GMAIL, CLAUDE_GMAIL],
      [
        "a Google complete frame after another tool's start",
        "TodoWrite",
        "brain_google_gmail_read",
      ],
    ] as const) {
      const db = createUiDb(":memory:");
      try {
        const store = createActivityStore(db, { writer: "test" });
        const recorder = createTurnRecorder(
          { store, governanceDb: db },
          { turnId: "voyage", sessionId: null },
        );
        recorder.observeFrame({
          type: "tool_use_start",
          toolUseId: "toolu_loom",
          toolName: startName,
        });
        recorder.observeFrame({
          type: "tool_use_complete",
          toolUseId: "toolu_loom",
          toolName: completeName,
          input: { target: "thread", id: "19a0c3d2e4f50a01", view: "content" },
        });
        recorder.observeFrame({
          type: "tool_result",
          toolUseId: "toolu_loom",
          output: OUTPUT,
          isError: true,
        });
        recorder.finish("error");
        await recorder.settled();
        const stored = queryGovernanceEvents(db, {
          turnId: "voyage",
          kinds: ["roadblock"],
          limit: 10,
        }).map((event) => event.payload);
        expect(stored.length, `ROADBLOCK_RECORDED ${label}`).toBe(1);
        const text = JSON.stringify(stored);
        expect(
          text.includes(".brain/*") ||
            text.toLowerCase().includes(MARKER.toLowerCase()) ||
            text.includes("EACCES"),
          `ROADBLOCK_STORED_NO_OUTPUT_TEXT ${label}`,
        ).toBe(false);
        expect(stored[0], `ROADBLOCK_STORED_TOOL_ERROR ${label}`).toMatchObject({
          category: "tool_error",
        });
      } finally {
        db.close();
      }
    }
  });

  // #5537 review F2: in a chat that holds Google data, a subagent's output is withheld from Activity, so it never
  // reaches a roadblock either. Its failure still counts, as the fixed reason its span records.
  test("a subagent's failure in a chat that holds Google data reaches a roadblock only as its fixed reason", async () => {
    /** A failure whose network code, and the rest of it, is text the subagent's answer quoted from the mail. */
    const code = "EODYSSEUSMAILMARKER",
      failure = `${code} ECONNREFUSED: the hall thread says ${MARKER}`;
    const quoted = (text: string) =>
      text.includes(code.toLowerCase()) || text.includes(MARKER.toLowerCase());
    for (const tool of ["Agent", "subagent"])
      for (const chat of ["marked", "none"] as const) {
        const db = createUiDb(":memory:");
        try {
          if (chat === "marked") mark(db);
          const store = createActivityStore(db, { writer: "test" });
          const recorder = createTurnRecorder(
            { store, governanceDb: db },
            { turnId: "voyage", sessionId: SESSION },
          );
          recorder.observeFrame({
            type: "tool_use_start",
            toolUseId: "toolu_agent_reply",
            toolName: tool,
          });
          recorder.observeFrame({
            type: "tool_use_complete",
            toolUseId: "toolu_agent_reply",
            toolName: tool,
            input: { prompt: "Answer Penelope" },
          });
          recorder.observeFrame({
            type: "tool_result",
            toolUseId: "toolu_agent_reply",
            output: failure,
            isError: true,
          });
          recorder.finish("error");
          await recorder.settled();
          const stored = queryGovernanceEvents(db, {
            turnId: "voyage",
            kinds: ["roadblock"],
            limit: 10,
          }).map((event) => event.payload);
          const text = JSON.stringify(stored).toLowerCase();
          if (chat === "marked") {
            expect(quoted(text), `ROADBLOCK_PROTECTED_SUBAGENT_NO_OUTPUT_TEXT ${tool}`).toBe(false);
            expect(stored, `ROADBLOCK_PROTECTED_SUBAGENT_COUNTED ${tool}`).toEqual([
              expect.objectContaining({
                category: "tool_error",
                signature: expect.stringMatching(/\|tool_error error$/),
                failures: [
                  expect.objectContaining({
                    toolCallId: "toolu_agent_reply",
                    category: "tool_error",
                  }),
                ],
              }),
            ]);
          } else {
            // Control: the same failure outside such a chat is classified from its text, so the check above can fail.
            expect(stored, `ROADBLOCK_UNPROTECTED_SUBAGENT_KEEPS_CODE ${tool}`).toEqual([
              expect.objectContaining({ category: "network_refused" }),
            ]);
            expect(quoted(text), `ROADBLOCK_UNPROTECTED_SUBAGENT_TEXT ${tool}`).toBe(true);
          }
        } finally {
          db.close();
        }
      }
  });
});

// #5612 item 9: the runtime's auth failure message is kept for /api/status, which every signed-in principal reads
// outside the chat. In a chat that holds Google data the status keeps the failure's class, never the runtime's text.
describe("the runtime status keeps no auth failure text from a chat that holds Google data (#5612 item 9)", () => {
  for (const chat of ["marked", "unreadable", "none"] as const)
    test(`an auth failure in a ${chat} chat`, async () => {
      const db = createUiDb(":memory:");
      try {
        if (chat === "marked") mark(db);
        // A mark that cannot be read counts as one (#5537): the status withholds as it would for a marked chat.
        if (chat === "unreadable")
          db.run("ALTER TABLE google_chat_markers RENAME TO google_chat_markers_moved");
        const runtime = createRuntimeStatus();
        const recorder = createTurnRecorder(
          { store: createActivityStore(db, { writer: "test" }), governanceDb: db, runtime },
          { turnId: "voyage", sessionId: SESSION },
        );
        recorder.observeActivity({
          kind: "auth_failure",
          errorClass: "authentication_failed",
          message: `The login was refused while reading ${MARKER}`,
        });
        recorder.finish("error");
        await recorder.settled();
        const kept = [runtime.snapshot().lastAuthFailure, runtime.subscriptionAuthFailure()];
        expect(
          kept.map((failure) => failure?.errorClass),
          `RUNTIME_STATUS_KEEPS_CLASS ${chat}`,
        ).toEqual(["authentication_failed", "authentication_failed"]);
        expect(
          JSON.stringify(kept).includes(MARKER),
          `RUNTIME_STATUS_AUTH_TEXT_WITHHELD_IN_GOOGLE_CHAT ${chat}`,
        ).toBe(chat === "none");
      } finally {
        db.close();
      }
    });
});

// #5612 part A2's review F1: the recorder decides whether the chat holds Google data when it is about to keep backend
// text, not once when the turn starts. A mark that becomes unreadable, or one that commits after the chat is named,
// withholds; a handoff destination counts its source's marks before its own commit. Text kept before the chat held
// any Google data stays: it cannot quote what the chat did not hold.
describe("the recorder decides from the chat's state when it keeps backend text (#5612 A2 review F1)", () => {
  const authFailure = (recorder: ReturnType<typeof createTurnRecorder>) =>
    recorder.observeActivity({
      kind: "auth_failure",
      errorClass: "authentication_failed",
      message: `The login was refused while reading ${MARKER}`,
    });
  const status = (runtime: ReturnType<typeof createRuntimeStatus>) =>
    JSON.stringify([runtime.snapshot().lastAuthFailure, runtime.subscriptionAuthFailure()]);

  for (const mode of ["unreadable mid-turn", "marked after naming", "handoff source"] as const)
    test(`an auth failure once the chat holds Google data (${mode})`, async () => {
      const db = createUiDb(":memory:");
      try {
        const runtime = createRuntimeStatus();
        const destination = mode === "handoff source";
        if (destination) mark(db, "ithaca-source");
        const recorder = createTurnRecorder(
          { store: createActivityStore(db, { writer: "test" }), governanceDb: db, runtime },
          {
            turnId: "voyage",
            sessionId: destination ? null : SESSION,
            ...(destination ? { inherits: ["ithaca-source"] } : {}),
          },
        );
        if (destination)
          recorder.observeFrame({ type: "session_info", sessionId: SESSION, isNew: true });
        expect(recorder.holdsGoogleData(), `F1_STARTS ${mode}`).toBe(destination);
        if (mode === "unreadable mid-turn")
          db.run("ALTER TABLE google_chat_markers RENAME TO google_chat_markers_moved");
        if (mode === "marked after naming") mark(db);
        authFailure(recorder);
        expect(recorder.holdsGoogleData(), `F1_HOLDS_FROM_CURRENT_STATE ${mode}`).toBe(true);
        recorder.observeFrame({
          type: "result",
          sessionId: SESSION,
          durationMs: 1,
          numTurns: 1,
          isError: true,
          outcome: "error",
          failure: { errorClass: "server_error", message: `The run failed on ${MARKER}` },
        });
        recorder.finish("error");
        await recorder.settled();
        expect(markerHits(db, MARKER).hits, `F1_ACTIVITY_KEEPS_NO_TEXT ${mode}`).toEqual([]);
        expect(status(runtime).includes("authentication_failed"), `F1_KEEPS_CLASS ${mode}`).toBe(
          true,
        );
        expect(status(runtime).includes(MARKER), `F1_STATUS_TEXT_WITHHELD ${mode}`).toBe(false);
        if (mode === "unreadable mid-turn")
          expect(
            queryGovernanceEvents(db, { kinds: ["google_mark_unreadable"], limit: 10 }).map(
              (event) => (event.payload as { sessionId: string }).sessionId,
            ),
            "F1_UNREADABLE_MID_TURN_RECORDED",
          ).toEqual([SESSION]);
      } finally {
        db.close();
      }
    });

  test("a run's failure once the chat is marked mid-turn keeps the fixed reason", async () => {
    const db = createUiDb(":memory:");
    try {
      const recorder = createTurnRecorder(
        { store: createActivityStore(db, { writer: "test" }), governanceDb: db },
        { turnId: "voyage", sessionId: SESSION },
      );
      mark(db);
      recorder.observeFrame({
        type: "result",
        sessionId: SESSION,
        durationMs: 1,
        numTurns: 1,
        isError: true,
        outcome: "error",
        failure: { errorClass: "server_error", message: `The run failed on ${MARKER}` },
      });
      recorder.finish("error");
      await recorder.settled();
      expect(markerHits(db, MARKER).hits, "F1_FINISH_DECIDES_FROM_CURRENT_STATE").toEqual([]);
    } finally {
      db.close();
    }
  });

  test("an auth failure kept before the chat held Google data keeps its text", async () => {
    const db = createUiDb(":memory:");
    try {
      const runtime = createRuntimeStatus();
      const recorder = createTurnRecorder(
        { store: createActivityStore(db, { writer: "test" }), governanceDb: db, runtime },
        { turnId: "voyage", sessionId: SESSION },
      );
      authFailure(recorder);
      mark(db);
      recorder.finish("error");
      await recorder.settled();
      expect(status(runtime).includes(MARKER), "F1_TEXT_BEFORE_GOOGLE_DATA_KEPT").toBe(true);
      expect(recorder.holdsGoogleData(), "F1_HOLDS_ONCE_MARKED").toBe(true);
    } finally {
      db.close();
    }
  });
});
