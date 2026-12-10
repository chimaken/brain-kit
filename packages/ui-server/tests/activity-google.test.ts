/**
 * Activity keeps no Google tool input or output and keeps a Google tool span
 * at most 30 days (#5125). Calls run through the real recorder into a real
 * ui.db Activity store; every Activity table is then searched for the
 * marker strings the call's input and output carried.
 */
import { describe, expect, test } from "bun:test";
import { GOOGLE_TOOL_NAMES } from "@schlessera/brain-common/internal/google-operations";

import { createTurnRecorder } from "../src/activity/recorder.js";
import {
  createActivityStore,
  rowToRunRollup,
  type ActivityStore,
  type RunRollupDbRow,
} from "../src/activity/store.js";
import {
  GOOGLE_TOOL_ERROR_REASON,
  GOOGLE_TOOL_SPAN_NAMES,
  isGoogleActivityTool,
} from "../src/activity/google-spans.js";
import { createUiDb } from "../src/db/client.js";

type Db = ReturnType<typeof createUiDb>;

const DAY = 24 * 60 * 60 * 1000;
/** The Claude backend's names for the host bridge tools (mcp.md, "Host Gmail tools"). */
const CLAUDE = (name: string) => `mcp__brain-ui__${name}`;

function fresh(): { db: Db; store: ActivityStore } {
  const db = createUiDb(":memory:");
  return { db, store: createActivityStore(db, { writer: "test" }) };
}

/** One tool call as a backend reports it: start, complete input, result. */
function call(
  recorder: ReturnType<typeof createTurnRecorder>,
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>,
  output: string,
  isError: boolean,
  frames: { complete?: boolean } = {},
) {
  recorder.observeFrame({ type: "tool_use_start", toolUseId, toolName });
  if (frames.complete !== false)
    recorder.observeFrame({ type: "tool_use_complete", toolUseId, toolName, input });
  recorder.observeFrame({ type: "tool_result", toolUseId, output, isError });
}

/** Every Activity table, and which of them hold each marker anywhere in any column. */
function markerHits(db: Db, markers: readonly string[]): { tables: string[]; hits: string[] } {
  const tables = (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'activity%' OR name = 'notification_intents') ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  const hits: string[] = [];
  for (const table of tables) {
    const text = JSON.stringify(db.query(`SELECT * FROM "${table}"`).all());
    for (const marker of markers) if (text.includes(marker)) hits.push(`${table}:${marker}`);
  }
  return { tables, hits };
}

function eventsOf(db: Db, spanId: string): Array<{ event_type: string; payload: unknown }> {
  return (
    db
      .query(
        "SELECT event_type, payload FROM activity_events WHERE span_id = ? ORDER BY event_index",
      )
      .all(spanId) as Array<{ event_type: string; payload: string }>
  ).map((row) => ({
    event_type: row.event_type,
    payload: (JSON.parse(row.payload) as { v: unknown }).v,
  }));
}

describe("Google tool names in Activity", () => {
  test("every catalog tool is a Google tool under both backends' names, and nothing else is", () => {
    for (const name of GOOGLE_TOOL_NAMES) {
      expect(isGoogleActivityTool(name), `GOOGLE_NAME_PI ${name}`).toBe(true);
      expect(isGoogleActivityTool(CLAUDE(name)), `GOOGLE_NAME_CLAUDE ${name}`).toBe(true);
      expect(isGoogleActivityTool(`mcp__brain__${name}`), `GOOGLE_NAME_OTHER_SERVER ${name}`).toBe(
        false,
      );
      expect(isGoogleActivityTool(`${name}_extra`), `GOOGLE_NAME_SUFFIX ${name}`).toBe(false);
    }
    expect(isGoogleActivityTool("Read"), "GOOGLE_NAME_NATIVE").toBe(false);
    expect(isGoogleActivityTool(CLAUDE("brain_github_read")), "GOOGLE_NAME_GITHUB").toBe(false);
    expect(new Set(GOOGLE_TOOL_SPAN_NAMES).size, "GOOGLE_SPAN_NAMES_BOTH_FORMS").toBe(
      GOOGLE_TOOL_NAMES.length * 2,
    );
  });
});

describe("Activity keeps no Google tool input or output", () => {
  const cases = [
    {
      label: "a pi search that returns",
      toolName: "brain_google_gmail_search",
      isError: false,
      input: (marker: string) => ({ query: `from:penelope ${marker}`, view: "content" }),
      operation: "gmail.search",
    },
    {
      label: "a Claude read that fails",
      toolName: CLAUDE("brain_google_gmail_read"),
      isError: true,
      input: (marker: string) => ({ target: "thread", id: marker, view: "content" }),
      operation: null,
    },
    {
      label: "a Claude draft that returns",
      toolName: CLAUDE("brain_google_gmail_draft"),
      isError: false,
      input: (marker: string) => ({
        action: "create",
        to: ["penelope@example.com"],
        subject: "The loom",
        body: `Unweave it tonight. ${marker}`,
      }),
      operation: "gmail.draft.save",
    },
  ] as const;

  for (const scenario of cases) {
    test(`${scenario.label}: no marker reaches any Activity table`, () => {
      const { db, store } = fresh();
      try {
        const inputMarker = "ODYSSEUSINPUTMARKER7c1e";
        const outputMarker = "ODYSSEUSOUTPUTMARKER9f42";
        const input = scenario.input(inputMarker);
        const output = scenario.isError
          ? JSON.stringify({
              ok: false,
              tool: "brain_google_gmail_read",
              error: {
                code: "upstream_error",
                reason: null,
                message: `Read failed: ${outputMarker}`,
              },
            })
          : JSON.stringify({
              ok: true,
              tool: "brain_google_gmail_search",
              result: {
                kind: "search",
                view: "content",
                threads: [
                  {
                    thread_id: "19a0c3d2e4f50a01",
                    untrusted: { from: "penelope@example.com", subject: outputMarker },
                  },
                ],
              },
            });
        const recorder = createTurnRecorder(
          { store },
          { turnId: "voyage", sessionId: "ithaca-session" },
        );
        recorder.observeFrame({ type: "session_info", sessionId: "ithaca-session", isNew: true });
        call(recorder, "toolu_loom", scenario.toolName, input, output, scenario.isError);
        // No host reason: the run's rollup could take one only from a span.
        recorder.finish("error");

        const { tables, hits } = markerHits(db, [inputMarker, outputMarker]);
        expect(tables, "ACTIVITY_TABLES_SEARCHED").toEqual(
          expect.arrayContaining([
            "activity_changes",
            "activity_events",
            "activity_run_rollups",
            "activity_spans",
            "activity_turn_lifecycles",
          ]),
        );
        expect(hits, "GOOGLE_PAYLOAD_NEVER_STORED").toEqual([]);

        expect(eventsOf(db, "toolu_loom"), "GOOGLE_EVENTS_ARE_RECORDS").toEqual([
          {
            event_type: "tool_input",
            payload: {
              withheld: "google",
              operation: scenario.operation,
              bytes: Buffer.byteLength(JSON.stringify(input)),
            },
          },
          {
            event_type: "tool_output",
            payload: { withheld: "google", bytes: Buffer.byteLength(output) },
          },
        ]);
        expect(store.getSpan("toolu_loom"), "GOOGLE_SPAN_OUTCOME").toMatchObject(
          scenario.isError
            ? { outcome: "error", outcomeReason: GOOGLE_TOOL_ERROR_REASON }
            : { outcome: "success", outcomeReason: null },
        );
        const rollup = rowToRunRollup(
          db
            .query("SELECT * FROM activity_run_rollups WHERE run_id = 'voyage'")
            .get() as RunRollupDbRow,
        );
        expect(rollup.failureReason, "ROLLUP_NO_GOOGLE_REASON").toBeNull();
      } finally {
        db.close();
      }
    });
  }

  test("a Google result whose complete frame never arrived still records no output", () => {
    const { db, store } = fresh();
    try {
      const outputMarker = "ODYSSEUSOUTPUTMARKERb03d";
      const recorder = createTurnRecorder(
        { store },
        { turnId: "voyage", sessionId: "ithaca-session" },
      );
      call(
        recorder,
        "toolu_loom",
        CLAUDE("brain_google_gmail_search"),
        {},
        `Search failed: ${outputMarker}`,
        true,
        { complete: false },
      );
      recorder.finish("error");
      expect(markerHits(db, [outputMarker]).hits, "GOOGLE_OUTPUT_WITHOUT_COMPLETE").toEqual([]);
      expect(eventsOf(db, "toolu_loom")).toEqual([
        {
          event_type: "tool_output",
          payload: {
            withheld: "google",
            bytes: Buffer.byteLength(`Search failed: ${outputMarker}`),
          },
        },
      ]);
    } finally {
      db.close();
    }
  });

  for (const [label, startName, completeName] of [
    [
      "a Google start frame with another tool's complete frame",
      CLAUDE("brain_google_gmail_read"),
      "TodoWrite",
    ],
    [
      "another tool's start frame with a Google complete frame",
      "TodoWrite",
      "brain_google_gmail_read",
    ],
  ] as const)
    test(`${label} still records neither the input nor the output`, () => {
      const { db, store } = fresh();
      try {
        const inputMarker = "ODYSSEUSINPUTMARKER7f1d";
        const outputMarker = "ODYSSEUSOUTPUTMARKER4c9e";
        const recorder = createTurnRecorder(
          { store },
          { turnId: "voyage", sessionId: "ithaca-session" },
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
          input: { todos: [{ content: inputMarker }] },
        });
        recorder.observeFrame({
          type: "tool_result",
          toolUseId: "toolu_loom",
          output: `Refused: ${outputMarker}`,
          isError: true,
        });
        recorder.finish("error");
        expect(
          markerHits(db, [inputMarker, outputMarker]).hits,
          "GOOGLE_NAME_IN_EITHER_FRAME_WITHHOLDS",
        ).toEqual([]);
      } finally {
        db.close();
      }
    });

  test("another tool's input and output are still recorded, so the search can find a marker", () => {
    const { db, store } = fresh();
    try {
      const inputMarker = "ODYSSEUSINPUTMARKER2a5b";
      const outputMarker = "ODYSSEUSOUTPUTMARKER6e8c";
      const recorder = createTurnRecorder(
        { store },
        { turnId: "voyage", sessionId: "ithaca-session" },
      );
      call(
        recorder,
        "toolu_todo",
        "TodoWrite",
        { todos: [{ content: inputMarker }] },
        `Refused: ${outputMarker}`,
        true,
      );
      recorder.finish("error");
      expect(markerHits(db, [inputMarker, outputMarker]).hits, "NON_GOOGLE_PAYLOAD_KEPT").toEqual(
        expect.arrayContaining([
          `activity_events:${inputMarker}`,
          `activity_events:${outputMarker}`,
          `activity_spans:${outputMarker}`,
          `activity_run_rollups:${outputMarker}`,
        ]),
      );
    } finally {
      db.close();
    }
  });

  test("a run's rollup takes its failure reason from another failed span, never a Google one", () => {
    const { db, store } = fresh();
    try {
      const recorder = createTurnRecorder(
        { store },
        { turnId: "voyage", sessionId: "ithaca-session" },
      );
      call(
        recorder,
        "toolu_loom",
        CLAUDE("brain_google_gmail_search"),
        { query: "from:penelope" },
        "Search failed.",
        true,
      );
      call(recorder, "toolu_todo", "TodoWrite", { todos: [] }, "The list was refused.", true);
      recorder.finish("error");
      expect(store.getSpan("toolu_loom")?.outcomeReason).toBe(GOOGLE_TOOL_ERROR_REASON);
      const rollup = rowToRunRollup(
        db
          .query("SELECT * FROM activity_run_rollups WHERE run_id = 'voyage'")
          .get() as RunRollupDbRow,
      );
      expect(rollup.failureReason, "ROLLUP_SKIPS_GOOGLE_SPAN").toBe("The list was refused.");
    } finally {
      db.close();
    }
  });
});

describe("Activity keeps a Google tool span at most 30 days", () => {
  /** A finished run with a Google call under each backend's name and one other call, all `ageDays` old. */
  function seedRun(db: Db, store: ActivityStore, runId: string, ageDays: number) {
    const recorder = createTurnRecorder({ store }, { turnId: runId, sessionId: "ithaca-session" });
    call(
      recorder,
      `${runId}-pi`,
      "brain_google_gmail_search",
      { query: "from:penelope" },
      "{}",
      false,
    );
    call(
      recorder,
      `${runId}-claude`,
      CLAUDE("brain_google_gmail_read"),
      { target: "labels" },
      "{}",
      false,
    );
    call(recorder, `${runId}-todo`, "TodoWrite", { todos: [] }, "Done.", false);
    recorder.finish("success");
    const shift = ageDays * DAY;
    db.query(
      "UPDATE activity_spans SET started_at = started_at - ?, ended_at = ended_at - ? WHERE run_id = ?",
    ).run(shift, shift, runId);
    db.query(
      "UPDATE activity_events SET ts = ts - ? WHERE span_id IN (SELECT span_id FROM activity_spans WHERE run_id = ?)",
    ).run(shift, runId);
    db.query(
      "UPDATE activity_run_rollups SET started_at = started_at - ?, ended_at = ended_at - ? WHERE run_id = ?",
    ).run(shift, shift, runId);
  }
  const spanIds = (db: Db, runId: string) =>
    (
      db
        .query("SELECT span_id FROM activity_spans WHERE run_id = ? ORDER BY span_id")
        .all(runId) as Array<{ span_id: string }>
    ).map((row) => row.span_id);
  const eventSpans = (db: Db, runId: string) => [
    ...new Set(
      (
        db
          .query(
            "SELECT e.span_id FROM activity_events e WHERE e.span_id LIKE ? ORDER BY e.span_id",
          )
          .all(`${runId}%`) as Array<{ span_id: string }>
      ).map((row) => row.span_id),
    ),
  ];

  test("with retention at 90 days, a Google span older than 30 days is pruned and the rest of its run is kept", () => {
    const { db, store } = fresh();
    try {
      seedRun(db, store, "old", 31);
      seedRun(db, store, "recent", 29);
      const now = Date.now();
      const pruned = store.prune({
        digestFloorAt: now,
        detailRetentionMs: 90 * DAY,
        hardCeilingMs: 90 * DAY,
        now,
      });

      expect(
        [store.getSpan("old-todo")?.outcome, store.getSpan("old:turn")?.outcome],
        "NON_GOOGLE_SPAN_KEPT",
      ).toEqual(["success", "success"]);
      expect(spanIds(db, "old"), "GOOGLE_SPAN_PRUNED_AT_30_DAYS").toEqual(["old-todo", "old:turn"]);
      expect(eventSpans(db, "old-"), "GOOGLE_EVENTS_PRUNED").toEqual(["old-todo"]);
      expect(spanIds(db, "recent"), "GOOGLE_SPAN_KEPT_UNDER_30_DAYS").toEqual([
        "recent-claude",
        "recent-pi",
        "recent-todo",
        "recent:turn",
      ]);
      expect(eventSpans(db, "recent-")).toEqual(["recent-claude", "recent-pi", "recent-todo"]);
      expect(pruned, "RUN_DETAIL_RETAINED").toEqual({ runsPruned: 0, spansDeleted: 2 });
      expect(
        rowToRunRollup(
          db
            .query("SELECT * FROM activity_run_rollups WHERE run_id = 'old'")
            .get() as RunRollupDbRow,
        ).detailPruned,
        "ROLLUP_KEEPS_DETAIL_FLAG",
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});
