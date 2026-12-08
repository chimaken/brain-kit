import { expect, test } from "bun:test";
import { StreamAdapter } from "../../ui-backend-claude/src/stream-adapter";
import {
  inputTaintSource,
  outputTaintSignals,
  searchOutputContext,
} from "../src/activity/ingestion-taint";
import { createTurnRecorder } from "../src/activity/recorder";
import { createActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { queryGovernanceEvents, recordGovernanceEvent } from "../src/governance/events";

const brain = "/srv/odysseus/brain";
/** The sources a search's output reports, as the turn extractor reads them. */
const outputSources = (tool: string, output: string, brainPath: string) =>
  outputTaintSignals(tool, output, brainPath, undefined, searchOutputContext(tool, {})).map(
    (signal) => signal.source,
  );

test("unqualified managed reference and worktree file reads retain ordinary workspace restrictions", () => {
  for (const path of [
    "/tmp/brain-reference/public/ithaca/README.md",
    "/tmp/brain-reference/private/loom/README.md",
    "/tmp/brain-worktrees/ithaca/README.md",
    "/tmp/brain-reference/public/ithaca/../loom/README.md",
  ]) {
    expect(
      inputTaintSource("Read", { file_path: path }, brain),
      "REFERENCE_PATH_IS_NOT_A_TRUST_EXEMPTION",
    ).toBe("workspace_read");
    expect(inputTaintSource("read_file", { path }, brain)).toBe("workspace_read");
    expect(outputSources("grep", `${path}:1: Odysseus`, brain)).toEqual([
      "workspace_read",
      "legacy_unknown",
    ]);
  }
  expect(
    inputTaintSource("Read", { file_path: "/tmp/brain-reference-other/README.md" }, brain),
  ).toBeNull();
});

test("web, external MCP and untrusted-area reads are taint sources on both backends", () => {
  for (const [tool, input, source] of [
    ["WebFetch", { url: "https://ithaca.invalid" }, "web_fetch"],
    ["WebSearch", { query: "Ithaca" }, "web_search"],
    ["fetch_content", { url: "https://ithaca.invalid" }, "web_fetch"],
    ["web_search", { query: "Ithaca" }, "web_search"],
    // Pi's host-owned stored-content read and source check return external pages too (#3685).
    ["get_search_content", { responseId: "wr_ithaca" }, "web_fetch"],
    ["source_check", { claim: "The raft reached Ithaca" }, "web_search"],
    ["mcp__mail__read_message", { id: "7" }, "mcp_document"],
    ["mcp__brain-uix__get", {}, "mcp_document"],
    ["Read", { file_path: `${brain}/.brain-ui/inbox/share-1/notice.md` }, "staged_share"],
    ["read_file", { path: ".brain-ui/inbox/share-1/notice.md" }, "staged_share"],
    [
      "Read",
      {
        file_path: `${brain}/.brain-ui/attachments/00000000-0000-4000-8000-000000000001/ithaca-permit.pdf`,
      },
      "chat_attachment",
    ],
    [
      "read_file",
      { path: ".brain-ui/attachments/00000000-0000-4000-8000-000000000001/crew-list.txt" },
      "chat_attachment",
    ],
    [
      "Grep",
      { pattern: "Ithaca", path: "/srv/elsewhere/.brain-ui/attachments" },
      "chat_attachment",
    ],
    ["Read", { file_path: `${brain}/workspaces/voyage/README.md` }, "workspace_read"],
    [
      "Read",
      { file_path: "/tmp/brain-worker-areas/workspaces/voyage/README.md" },
      "workspace_read",
    ],
    ["Grep", { pattern: "Ithaca", path: "workspaces" }, "workspace_read"],
    ["grep", { pattern: "Ithaca", path: "./workspaces/voyage" }, "workspace_read"],
    ["Edit", { file_path: `${brain}/workspaces/voyage/a.md` }, "workspace_read"],
    ["Bash", { command: "curl https://example.org" }, "fetching_command"],
    // Equivalent spellings cannot hide an area.
    ["Read", { file_path: "/srv/odysseus/./brain/workspaces/a.md" }, "workspace_read"],
    ["Read", { file_path: `${brain}/../brain/workspaces/a.md` }, "workspace_read"],
    ["Read", { file_path: "../brain/workspaces/a.md" }, "workspace_read"],
    ["Read", { file_path: "/tmp/./brain-worker-areas/workspaces/a.md" }, "workspace_read"],
    // A view whose root the host cannot name counts any area segment.
    ["Read", { file_path: "/home/odysseus/view/workspaces/a.md" }, "workspace_read"],
    // brain-kit's own readers are not external documents, but still read areas.
    ["brain_read_base", { path: "workspaces/voyage/README.md" }, "workspace_read"],
    ["mcp__brain-ui__brain_read_base", { path: "workspaces/voyage/README.md" }, "workspace_read"],
    ["mcp__brain__brain_read", { path: ".brain-ui/inbox/share-1/notice.md" }, "staged_share"],
  ] as const)
    expect(inputTaintSource(tool, input, brain), `G6_SOURCE_${tool}`).toBe(source);
  for (const [tool, input] of [
    ["mcp__brain__brain_search", { query: "Ithaca" }],
    ["mcp__brain-ui__brain_update", {}],
    ["Read", { file_path: `${brain}/notes/ithaca.md` }],
    ["Read", { file_path: `${brain}/workspaces-notes/a.md` }],
    ["Read", { file_path: `${brain}/workspaces/../notes/a.md` }],
    ["Read", { file_path: `${brain}/notes/workspaces/a.md` }],
    ["Write", { file_path: `${brain}/workspaces/voyage/a.md` }],
    ["Grep", { pattern: "Ithaca" }],
    ["Bash", { command: "ls -la" }],
  ] as const)
    expect(
      inputTaintSource(tool, input, brain),
      `G6_CLEAN_${tool}_${JSON.stringify(input)}`,
    ).toBeNull();
});

test("a brain whose own path contains an area name does not taint its ordinary reads", () => {
  const nested = "/home/odysseus/workspaces/brain";
  expect(
    inputTaintSource("Read", { file_path: `${nested}/notes/a.md` }, nested),
    "G6_BRAIN_PATH_NOT_AN_AREA",
  ).toBeNull();
  expect(inputTaintSource("Read", { file_path: `${nested}/workspaces/a.md` }, nested)).toBe(
    "workspace_read",
  );
  expect(outputSources("Grep", `${nested}/notes/a.md`, nested)).toEqual(["legacy_unknown"]);
});

test("a search from an ancestor directory taints only when its output names an untrusted-area file", () => {
  expect(
    outputSources(
      "Grep",
      JSON.stringify({
        numFiles: 2,
        filenames: [`${brain}/notes/a.md`, `${brain}/workspaces/voyage/b.md`],
      }),
      brain,
    ),
    "G6_GREP_OUTPUT_WORKSPACE",
  ).toEqual(["workspace_read"]);
  expect(
    outputSources("grep", "notes/a.md:3: Ithaca\n.brain-ui/inbox/share-1/n.md:1: Ithaca", brain),
  ).toEqual(["staged_share", "legacy_unknown"]);
  expect(outputSources("Glob", `${brain}/notes/a.md`, brain)).toEqual(["legacy_unknown"]);
  expect(
    outputSources("Read", "workspaces/voyage/b.md", brain),
    "G6_OUTPUT_ONLY_FOR_SEARCH",
  ).toEqual([]);
});

test("the real recorder keeps independent sources and excludes a denied fetch", () => {
  const db = createUiDb(":memory:");
  const sessionId = "odysseus-web-session";
  db.query(
    "INSERT INTO sessions (id,title,created_at,last_active_at) VALUES (?, 'Voyage', 1, 1)",
  ).run(sessionId);
  const recorder = createTurnRecorder(
    {
      store: createActivityStore(db, { writer: "test" }),
      governanceDb: db,
      brainPath: brain,
      governance: (event) => {
        recordGovernanceEvent(db, event);
      },
    },
    { turnId: "odysseus-web", sessionId, profile: "governed" },
  );
  const call = (
    id: string,
    toolName: string,
    input: Record<string, unknown>,
    output: string,
    denied = false,
  ) => {
    recorder.observeFrame({ type: "tool_use_start", sessionId, toolUseId: id, toolName });
    recorder.observeFrame({ type: "tool_use_complete", sessionId, toolUseId: id, toolName, input });
    if (denied) recorder.onApprovalDecision(id, "deny", "tool");
    recorder.observeFrame({
      type: "tool_result",
      sessionId,
      toolUseId: id,
      output,
      isError: denied,
    });
  };
  const events = () => queryGovernanceEvents(db, { sessionId, kinds: ["taint"], limit: 10 });
  try {
    call("denied", "WebFetch", { url: "https://ithaca.invalid" }, "Denied", true);
    call("clean", "Grep", { pattern: "Ithaca" }, `${brain}/notes/a.md`);
    expect(
      events().map((event) => event.payload.source),
      "G6_DISPLAY_ONLY_SEARCH_IS_UNKNOWN",
    ).toEqual(["legacy_unknown"]);
    call("search", "Grep", { pattern: "Ithaca" }, `${brain}/workspaces/voyage/a.md`);
    call("fetch", "WebFetch", { url: "https://ithaca.invalid" }, "A fictional harbour notice.");
    expect(
      events().map((event) => [event.payload.source, event.payload.tool, event.payload.detail]),
      "G6_RECORDER_EVERY_TOOL_SOURCE",
    ).toEqual([
      ["legacy_unknown", "Grep", null],
      ["workspace_read", "Grep", null],
      ["legacy_unknown", "Grep", null],
      ["web_fetch", "WebFetch", null],
    ]);
    recorder.finish("success");
  } finally {
    db.close();
  }
});

test("a taint that cannot be persisted stops the turn instead of leaving outward rules loose", () => {
  const db = createUiDb(":memory:");
  const sessionId = "odysseus-failure-session";
  db.query(
    "INSERT INTO sessions (id,title,created_at,last_active_at) VALUES (?, 'Voyage', 1, 1)",
  ).run(sessionId);
  const aborted: Error[] = [];
  const recorder = createTurnRecorder(
    {
      store: createActivityStore(db, { writer: "test" }),
      governanceDb: db,
      brainPath: brain,
      governance: () => {
        throw new Error("fixture governance write failure");
      },
      abort: (error) => aborted.push(error),
    },
    { turnId: "odysseus-failure", sessionId, profile: "governed" },
  );
  try {
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId,
      toolUseId: "fetch",
      toolName: "WebFetch",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId,
      toolUseId: "fetch",
      toolName: "WebFetch",
      input: { url: "https://ithaca.invalid" },
    });
    expect(aborted).toHaveLength(0);
    recorder.observeFrame({
      type: "tool_result",
      sessionId,
      toolUseId: "fetch",
      output: "A fictional harbour notice.",
      isError: false,
    });
    expect(
      aborted.map((error) => error.message),
      "G6_TAINT_FAILURE_STOPS_TURN",
    ).toEqual(["Untrusted input could not be recorded; the turn was stopped."]);
    recorder.finish("error");
  } finally {
    db.close();
  }
});

test("a collected external compute job's output is a taint source on both backends (#3108)", () => {
  expect(
    inputTaintSource("mcp__brain-ui__brain_compute_collect", { job: "cj_ithaca" }, brain),
    "COMPUTE_OUTPUT_TAINTS_CLAUDE",
  ).toBe("compute_output");
  expect(
    inputTaintSource("brain_compute_collect", { job: "cj_ithaca" }, brain),
    "COMPUTE_OUTPUT_TAINTS_PI",
  ).toBe("compute_output");
  // Status, plan and the other compute tools return host records, not remote output.
  for (const tool of [
    "brain_compute_status",
    "mcp__brain-ui__brain_compute_run",
    "brain_compute_health",
  ])
    expect(inputTaintSource(tool, { job: "cj_ithaca" }, brain)).toBeNull();
  const db = createUiDb(":memory:");
  try {
    recordGovernanceEvent(db, {
      kind: "taint",
      payload: { source: "compute_output", tool: "brain_compute_collect", detail: null },
      sessionId: "sess-ithaca",
      turnId: "t-1",
      actor: "interactive",
      model: null,
      profile: null,
    });
    expect(
      queryGovernanceEvents(db, { turnId: "t-1", kinds: ["taint"], limit: 5 }).map(
        (event) => event.payload,
      ),
      "COMPUTE_OUTPUT_TAINT_RECORDED",
    ).toEqual([{ source: "compute_output", tool: "brain_compute_collect", detail: null }]);
  } finally {
    db.close();
  }
});

for (const filename of ["notes/voyage:2:home.md", "notes/voyage\rhome.md"])
  test(`the display recorder uses real Claude adapter filename text: ${JSON.stringify(filename)}`, async () => {
    const db = createUiDb(":memory:");
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    const sessionId = "odysseus-colon-search";
    db.query("INSERT INTO sessions(id,title,created_at,last_active_at) VALUES(?,'Voyage',0,0)").run(
      sessionId,
    );
    untrustedMarkOperations(db).mark(filename, null, Date.UTC(2026, 6, 12));
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(db, { writer: "test" }),
        governanceDb: db,
        brainPath: brain,
        governance: (event) => {
          recordGovernanceEvent(db, event);
        },
      },
      { turnId: "colon-search", sessionId, profile: "governed" },
    );
    try {
      recorder.observeFrame({
        type: "tool_use_start",
        sessionId,
        toolUseId: "colon_grep",
        toolName: "Grep",
      });
      recorder.observeFrame({
        type: "tool_use_complete",
        sessionId,
        toolUseId: "colon_grep",
        toolName: "Grep",
        input: { path: ".", pattern: "sirens", output_mode: "files_with_matches" },
      });
      recorder.observeFrame({
        type: "tool_result",
        sessionId,
        toolUseId: "colon_grep",
        isError: false,
        output: new StreamAdapter()
          .adapt({
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "colon_grep",
                  content: [{ type: "text", text: filename }],
                },
              ],
            },
          } as never)
          .find((frame) => frame.type === "tool_result")!.output,
      });
      expect(
        queryGovernanceEvents(db, { sessionId, kinds: ["taint"], limit: 10 })
          .map((e) => e.payload.source)
          .sort(),
        "RECORDER_PRESERVES_ADMITTED_SEARCH_FORMAT",
      ).toEqual(["legacy_unknown", "user_marked"]);
    } finally {
      recorder.finish("success");
      db.close();
    }
  });

test("display-only grep sentinel never proves complete empty evidence", () => {
  const output = "No matches.";
  const db = createUiDb(":memory:");
  const sessionId = "ithaca-display";
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES(?,0,0)").run(sessionId);
  const recorder = createTurnRecorder(
    {
      store: createActivityStore(db, { writer: "test" }),
      governanceDb: db,
      brainPath: brain,
      governance: (event) => {
        recordGovernanceEvent(db, event);
      },
    },
    { turnId: "voyage-display", sessionId, profile: "governed" },
  );
  try {
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId,
      toolUseId: "display_grep",
      toolName: "grep",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId,
      toolUseId: "display_grep",
      toolName: "grep",
      input: { pattern: "sirens" },
    });
    recorder.observeFrame({
      type: "tool_result",
      sessionId,
      toolUseId: "display_grep",
      output,
      isError: false,
    });
    expect(
      queryGovernanceEvents(db, { sessionId, kinds: ["taint"], limit: 10 }).map(
        (event) => event.payload.source,
      ),
      "DISPLAY_TEXT_CANNOT_VERIFY_ORIGINAL_EMPTY_RESULT",
    ).toEqual(["legacy_unknown"]);
    recorder.finish("success");
  } finally {
    db.close();
  }
});

test("Claude display filenames preserve both workspace and mark evidence independently", async () => {
  const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
  const db = createUiDb(":memory:"),
    sessionId = "voyage-display-workspace";
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES(?,0,0)").run(sessionId);
  untrustedMarkOperations(db).mark("workspaces/voyage/sirens.md", null, Date.UTC(2026, 6, 12));
  const recorder = createTurnRecorder(
    {
      store: createActivityStore(db, { writer: "test" }),
      governanceDb: db,
      brainPath: brain,
      governance: (event) => {
        recordGovernanceEvent(db, event);
      },
    },
    { turnId: "display-workspace", sessionId, profile: "governed" },
  );
  try {
    const frames = new StreamAdapter().adapt({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "workspace_grep",
            content: [{ type: "text", text: "workspaces/voyage/sirens.md" }],
          },
        ],
      },
    } as never);
    expect(
      frames.find((frame) => frame.type === "tool_result")!.output,
      "ACTUAL_ADAPTER_OUTPUT_IS_DISPLAY_TEXT",
    ).toBe("workspaces/voyage/sirens.md");
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId,
      toolUseId: "workspace_grep",
      toolName: "Grep",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId,
      toolUseId: "workspace_grep",
      toolName: "Grep",
      input: { pattern: "sirens", output_mode: "files_with_matches" },
    });
    for (const frame of frames)
      if (frame.type === "tool_result") recorder.observeFrame({ ...frame, sessionId });
    expect(
      queryGovernanceEvents(db, { sessionId, kinds: ["taint"], limit: 10 })
        .map((e) => e.payload.source)
        .sort(),
      "DISPLAY_PATH_RETAINS_ALL_INDEPENDENT_SIGNALS",
    ).toEqual(["legacy_unknown", "user_marked", "workspace_read"]);
  } finally {
    recorder.finish("success");
    db.close();
  }
});

for (const mode of ["content", "count"] as const)
  test(`Claude fallback recorder retains a mark from a long ${mode} row without abort`, async () => {
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    const db = createUiDb(":memory:"),
      sessionId = "voyage-long-display",
      aborted: Error[] = [];
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES(?,0,0)").run(sessionId);
    untrustedMarkOperations(db).mark("notes/loom.md", null, Date.UTC(2026, 6, 12));
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(db, { writer: "test" }),
        governanceDb: db,
        brainPath: brain,
        governance: (event) => {
          recordGovernanceEvent(db, event);
        },
        abort: (error) => aborted.push(error),
      },
      { turnId: "long-display", sessionId, profile: "governed" },
    );
    try {
      const text =
        mode === "content"
          ? `notes/loom.md:7:${"s".repeat(1100)}`
          : `notes/loom.md:${"7".repeat(1100)}`;
      recorder.observeFrame({
        type: "tool_use_start",
        sessionId,
        toolUseId: "long_grep",
        toolName: "Grep",
      });
      recorder.observeFrame({
        type: "tool_use_complete",
        sessionId,
        toolUseId: "long_grep",
        toolName: "Grep",
        input: { pattern: "sirens", output_mode: mode },
      });
      for (const frame of new StreamAdapter().adapt({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "long_grep", content: [{ type: "text", text }] },
          ],
        },
      } as never))
        if (frame.type === "tool_result") recorder.observeFrame({ ...frame, sessionId });
      expect(aborted, "LONG_MATCH_TEXT_IS_NOT_A_FATAL_FILENAME").toEqual([]);
      expect(
        queryGovernanceEvents(db, { sessionId, kinds: ["taint"], limit: 10 })
          .map((event) => event.payload.source)
          .sort(),
        "LONG_ROW_PRESERVES_MARK_AND_UNKNOWN",
      ).toEqual(["legacy_unknown", "user_marked"]);
    } finally {
      recorder.finish("success");
      db.close();
    }
  });
