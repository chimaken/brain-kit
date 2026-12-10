import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { egressWorkerReadPaths } from "@schlessera/brain-host-runtime/internal";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { StreamAdapter } from "../../ui-backend-claude/src/stream-adapter";
import {
  inputTaintSource,
  outputTaintSignals,
  searchOutputContext,
} from "../src/activity/ingestion-taint";
import { createTurnRecorder } from "../src/activity/recorder";
import { createActivityStore } from "../src/activity/store";
import { createWorkerViewResolver } from "../src/activity/worker-view";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { markKey, untrustedMarkOperations } from "../src/files/untrusted-marks";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { queryGovernanceEvents, recordGovernanceEvent } from "../src/governance/events";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { safetyCatalogCreated, safetyRecords } from "../src/governance/safety-store";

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

test("filename-less single-file Grep row with one apparent candidate retains unknown (#4347, #4943)", async () => {
  const clockRow = JSON.stringify({
    mode: "content",
    numFiles: 0,
    filenames: [],
    content: "1:Departure at 09:30:00",
    numLines: 1,
    totalLines: 1,
  });
  expect(
    outputTaintSignals(
      "Grep",
      clockRow,
      brain,
      () => false,
      searchOutputContext("Grep", { path: "notes/troy.md", output_mode: "content" }),
    ).map((signal) => signal.source),
    "SINGLE_FILE_APPARENT_CANDIDATE_STAYS_UNKNOWN",
  ).toEqual(["legacy_unknown"]);

  const root = mkdtempSync(join(tmpdir(), "brain-grep-single-"));
  const checkpoint = join(root, "checkpoint");
  mkdirSync(join(checkpoint, "notes"), { recursive: true });
  writeFileSync(join(checkpoint, "notes/troy.txt"), "Departure at 09:30:00\n");
  writeFileSync(join(checkpoint, "notes/ithaca.md"), "sirens\n");
  const db = createUiDb(":memory:");
  try {
    const writes = createGovernanceWrites(db);
    const bindingId = crypto.randomUUID();
    await writes.safetyBegin({
      turnId: "voyage-single",
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: Date.UTC(2026, 6, 12),
    });
    db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
    );
    safetyCatalogCreated(db, "ithaca", "odysseus", "voyage-single");
    await writes.bind("voyage-single", "ithaca");
    const collector = createSafetyCollector(db, writes, {
      turnId: "voyage-single",
      bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      brainPath: root,
      grepCheckpoint: { root: checkpoint, masked: [] },
      shellProxied: () => true,
      signal: new AbortController().signal,
    });
    collector.admitting?.("single_clock", "Grep");
    await collector.begin("single_clock", "Grep", {
      path: join(root, "notes/troy.txt"),
      pattern: "09:30",
      output_mode: "content",
    });
    await collector.result("single_clock", "Grep", clockRow, true);
    expect(
      writes.safety(null, "ithaca").unresolvedCount,
      "COLLECTOR_SINGLE_FILE_CLOCK_ROW_IS_UNKNOWN",
    ).toBe(1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("structured Grep content retains a synthetically marked joined filename without breaking ordinary matches (#4347, #4608)", () => {
  const joinedName = "raft:1:sail\nloom.md";
  // Product marks still reject colon-bearing paths; this regression uses an explicitly synthetic lookup.
  expect(markKey(joinedName), "PRODUCT_MARK_KEY_STILL_REJECTS_COLON").toBeNull();
  const syntheticMarked = (path: string) => path === joinedName;
  const joinedOutput = JSON.stringify({
    mode: "content",
    numFiles: 0,
    filenames: [],
    content: `${joinedName}:2:sirens`,
    numLines: 2,
    totalLines: 2,
  });
  const signals = outputTaintSignals(
    "Grep",
    joinedOutput,
    brain,
    syntheticMarked,
    searchOutputContext("Grep", { output_mode: "content" }),
  );
  expect(
    signals.map((signal) => [signal.source, signal.key]).sort(),
    "STRUCTURED_JOINED_FILENAME_RETAINS_MARK_AND_UNKNOWN",
  ).toEqual([
    ["legacy_unknown", "unknown_remainder"],
    ["user_marked", joinedName],
  ]);

  const ordinaryOutput = JSON.stringify({
    mode: "content",
    numFiles: 0,
    filenames: [],
    content: "notes/loom.md:1:sirens\nnotes/raft.md:2:sirens",
    numLines: 2,
    totalLines: 2,
  });
  expect(
    outputTaintSignals(
      "Grep",
      ordinaryOutput,
      brain,
      syntheticMarked,
      searchOutputContext("Grep", { output_mode: "content" }),
    ),
    "ORDINARY_DIRECTORY_MATCHES_STAY_HEALTHY",
  ).toEqual([]);
});

test("strict checkpoint certifies a unique clock-time Grep row and colon-number path (#4347)", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-grep-cert-"));
  const checkpoint = join(root, "checkpoint");
  mkdirSync(join(checkpoint, "notes"), { recursive: true });
  mkdirSync(join(checkpoint, "workspaces/voyage"), { recursive: true });
  writeFileSync(join(checkpoint, "notes/voyage.md"), "Departure at 09:30:00 from Ithaca\n");
  writeFileSync(join(checkpoint, "workspaces/voyage/log:2:home.md"), "sirens\n");
  const db = createUiDb(":memory:");
  try {
    const writes = createGovernanceWrites(db);
    const bindingId = crypto.randomUUID();
    await writes.safetyBegin({
      turnId: "voyage-cert",
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: Date.UTC(2026, 6, 12),
    });
    db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
    );
    safetyCatalogCreated(db, "ithaca", "odysseus", "voyage-cert");
    await writes.bind("voyage-cert", "ithaca");
    const collector = createSafetyCollector(db, writes, {
      turnId: "voyage-cert",
      bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      brainPath: root,
      grepCheckpoint: { root: checkpoint, masked: [] },
      shellProxied: () => true,
      signal: new AbortController().signal,
    });
    const absNote = join(root, "notes/voyage.md");
    collector.admitting?.("clock_abs", "Grep");
    await collector.begin("clock_abs", "Grep", {
      path: root,
      pattern: "09:30",
      output_mode: "content",
    });
    await collector.result(
      "clock_abs",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: `${absNote}:12:Departure at 09:30:00 from Ithaca`,
        numLines: 1,
        totalLines: 1,
      }),
      true,
    );
    expect(
      writes.safety(null, "ithaca").unresolvedCount,
      "PROVEN_CLOCK_TIME_ROW_CLEARS_UNKNOWN",
    ).toBe(0);

    const absColon = join(root, "workspaces/voyage/log:2:home.md");
    collector.admitting?.("colon_abs", "Grep");
    await collector.begin("colon_abs", "Grep", {
      path: root,
      pattern: "sirens",
      output_mode: "content",
    });
    await collector.result(
      "colon_abs",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: `${absColon}:7:sirens`,
        numLines: 1,
        totalLines: 1,
      }),
      true,
    );
    expect(
      queryGovernanceEvents(db, { sessionId: "ithaca", kinds: ["taint"], limit: 10 }).map(
        (event) => event.payload.source,
      ),
      "PROVEN_COLON_PATH_ATTRIBUTED_WITHOUT_UNKNOWN",
    ).toEqual(["workspace_read"]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("G1/G2/G3: single host view resolver enforces cwd, stable checkpoint, masks, private index, readPaths, restricted profile and symlinks (#4347)", () => {
  const root = mkdtempSync(join(tmpdir(), "brain-view-g3-"));
  const checkpoint = join(root, "checkpoint");
  const privateIndex = join(root, "private-index");
  const runtimeDir = dirname(import.meta.dir);
  const secretDir = import.meta.dir;
  const brainDir = "/srv/odysseus/brain";
  mkdirSync(join(checkpoint, "notes"), { recursive: true });
  mkdirSync(join(checkpoint, "private"), { recursive: true });
  mkdirSync(join(checkpoint, ".git"), { recursive: true });
  mkdirSync(join(checkpoint, ".brain-index"), { recursive: true });
  mkdirSync(join(checkpoint, ".brain-cache"), { recursive: true });
  mkdirSync(privateIndex, { recursive: true });
  writeFileSync(join(checkpoint, "notes/voyage.md"), "Departure at 09:30:00\n");
  writeFileSync(join(checkpoint, "notes/hidden.md"), "Unlisted note\n");
  writeFileSync(join(checkpoint, "private/diary.md"), "Masked folder note\n");
  writeFileSync(join(checkpoint, ".git/config"), "[core]\n");
  writeFileSync(join(checkpoint, ".brain-index/host-only.md"), "Underlying index file\n");
  writeFileSync(join(checkpoint, ".brain-cache/chunks.json"), "{}\n");
  writeFileSync(join(checkpoint, ".context-cache.jsonl"), "{}\n");
  writeFileSync(join(checkpoint, ".env"), "SECRET=odysseus\n");
  writeFileSync(join(privateIndex, "catalog.md"), "Private index entry\n");
  symlinkSync("notes", join(checkpoint, "notes-link"));
  symlinkSync("/tmp", join(checkpoint, "escape-link"));

  try {
    // G2: governed workers see the live brain and never get a stable view resolver.
    expect(
      createWorkerViewResolver({
        profile: "governed" as never,
        brainPath: brainDir,
        checkpointRoot: checkpoint,
      }),
      "G2_GOVERNED_HAS_NO_STABLE_VIEW",
    ).toBeUndefined();

    // G3: strict worker with provider masks, private index, hidden .git, empty .brain-cache, readPaths and maskPaths.
    const strictView = createWorkerViewResolver({
      profile: "strict",
      brainPath: brainDir,
      checkpointRoot: checkpoint,
      providerMasks: {
        folders: ["private"],
        visible: ["notes/voyage.md"],
        index: privateIndex,
      },
      readPaths: [runtimeDir],
      maskPaths: [secretDir],
    })!;
    expect(strictView).toBeDefined();

    // G1: relative paths require a reported cwd.
    expect(strictView.resolve("notes/voyage.md").kind, "G1_MISSING_CWD_IS_UNKNOWN").toBe("unknown");
    expect(strictView.resolve("notes/voyage.md", brainDir).kind, "G1_REPORTED_CWD_RESOLVES").toBe(
      "file",
    );
    expect(
      strictView.resolve("voyage.md", `${brainDir}/notes`).kind,
      "G1_SUBDIR_CWD_RESOLVES",
    ).toBe("file");

    // G3: provider visible allowlist & folder masks.
    expect(
      strictView.resolve("notes/hidden.md", brainDir).kind,
      "G3_VISIBLE_ALLOWLIST_HIDES_UNLISTED",
    ).toBe("absent");
    expect(
      strictView.resolve("private/diary.md", brainDir).kind,
      "G3_PROVIDER_FOLDER_MASK_HIDES_CHILDREN",
    ).toBe("absent");
    expect(strictView.resolve("private", brainDir).kind).toBe("directory");

    // G3: private index over .brain-index, hidden .git, empty .brain-cache, legacy cache and .env.
    expect(
      strictView.resolve(".brain-index/host-only.md", brainDir).kind,
      "G3_PRIVATE_INDEX_HIDES_UNDERLYING_HOST_FILE",
    ).toBe("absent");
    expect(
      strictView.resolve(".brain-index/catalog.md", brainDir).kind,
      "G3_PRIVATE_INDEX_SERVES_PRIVATE_ENTRY",
    ).toBe("file");
    expect(strictView.resolve(".git/config", brainDir).kind, "G3_HIDDEN_GIT_HIDES_CHILDREN").toBe(
      "absent",
    );
    expect(
      strictView.resolve(".brain-cache/chunks.json", brainDir).kind,
      "G3_EMPTY_BRAIN_CACHE_HIDES_CHILDREN",
    ).toBe("absent");
    expect(strictView.resolve(".context-cache.jsonl", brainDir).kind).toBe("other");
    expect(strictView.resolve(".env", brainDir).kind).toBe("other");

    // G2: mutable private index stays unknown for entries beneath .brain-index.
    const mutableIndexView = createWorkerViewResolver({
      profile: "strict",
      brainPath: brainDir,
      checkpointRoot: checkpoint,
      providerMasks: { folders: ["private"], index: privateIndex },
      indexMutable: true,
    })!;
    expect(
      mutableIndexView.resolve(".brain-index/catalog.md", brainDir).kind,
      "G2_MUTABLE_PRIVATE_INDEX_IS_UNKNOWN",
    ).toBe("unknown");

    // G3: readPaths, nested maskPaths, HOST_MASKS and symlinks (no pre-normalization past symlinks).
    expect(
      strictView.resolve(join(runtimeDir, "package.json")).kind,
      "G3_READ_PATH_IS_UNKNOWN",
    ).toBe("unknown");
    expect(
      strictView.resolve(join(secretDir, "ingestion-taint.test.ts")).kind,
      "G3_NESTED_MASK_IS_ABSENT",
    ).toBe("absent");
    expect(strictView.resolve("/home/odysseus/unmounted.md").kind, "G3_HOST_MASK_IS_ABSENT").toBe(
      "absent",
    );
    // On a full checkpoint (without visible allowlist), symlinks stay unknown and are never normalized past `..`.
    const plainStrictView = createWorkerViewResolver({
      profile: "strict",
      brainPath: brainDir,
      checkpointRoot: checkpoint,
    })!;
    expect(
      plainStrictView.resolve("notes-link/../notes/voyage.md", brainDir).kind,
      "G3_SYMLINK_BEFORE_DOTDOT_IS_UNKNOWN",
    ).toBe("unknown");
    expect(
      plainStrictView.resolve("escape-link/anything", brainDir).kind,
      "G3_OUTSIDE_SYMLINK_IS_UNKNOWN",
    ).toBe("unknown");

    // G3: restricted profile starts from an empty root and always hides .git.
    const restrictedView = createWorkerViewResolver({
      profile: "restricted",
      brainPath: brainDir,
      checkpointRoot: checkpoint,
      readPaths: [runtimeDir],
    })!;
    expect(
      restrictedView.resolve("/opt/not-mounted/spec.md").kind,
      "G3_RESTRICTED_UNMOUNTED_IS_ABSENT",
    ).toBe("absent");
    expect(
      restrictedView.resolve(join(runtimeDir, "package.json")).kind,
      "G3_RESTRICTED_READ_PATH_IS_UNKNOWN",
    ).toBe("unknown");
    expect(restrictedView.resolve(".git/config", brainDir).kind, "G3_RESTRICTED_HIDES_GIT").toBe(
      "absent",
    );
    expect(restrictedView.resolve("notes/voyage.md", brainDir).kind).toBe("file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ambiguity and independent marked-candidate collection are both enforced across parser and collector (#4347)", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-grep-ambig-"));
  const checkpoint = join(root, "checkpoint");
  mkdirSync(join(checkpoint, "notes"), { recursive: true });
  // Both candidates exist in notes/, while only one exists at the brain root (G1 subdirectory check).
  writeFileSync(join(checkpoint, "voyage"), "root file\n");
  writeFileSync(join(checkpoint, "notes/voyage"), "ambiguous prefix\n");
  writeFileSync(join(checkpoint, "notes/voyage:2:home.md"), "sirens\n");
  writeFileSync(join(checkpoint, "notes/clock.md"), "Departure at 09:30:00\n");

  const resolver = createWorkerViewResolver({
    profile: "strict",
    brainPath: root,
    checkpointRoot: checkpoint,
  })!;
  const subdir = join(root, "notes");

  // Parser-level: ambiguous row with BOTH candidates marked preserves EVERY marked candidate + unknown.
  const bothMarked = (path: string) => path === "notes/voyage" || path === "notes/voyage:2:home.md";
  const ambigSignals = outputTaintSignals(
    "Grep",
    JSON.stringify({
      mode: "content",
      numFiles: 0,
      filenames: [],
      content: "voyage:2:home.md:7:sirens",
      numLines: 1,
      totalLines: 1,
    }),
    root,
    bothMarked,
    {
      ...searchOutputContext("Grep", { output_mode: "content" }),
      cwd: subdir,
      resolvePath: (candidate) => resolver.resolve(candidate, subdir),
    },
  );
  expect(
    ambigSignals.map((signal) => [signal.source, signal.key]).sort(),
    "AMBIGUOUS_ROW_RETAINS_UNKNOWN_AND_ALL_MARKED_CANDIDATES",
  ).toEqual([
    ["legacy_unknown", "unknown_remainder"],
    ["user_marked", "notes/voyage"],
    ["user_marked", "notes/voyage:2:home.md"],
  ]);

  // Real collector + real Claude permission hooks threading cwd (G1) vs governed live view (G2).
  const db = createUiDb(":memory:");
  try {
    const writes = createGovernanceWrites(db);
    const openSession = async (turnId: string, sessionId: string, strict: boolean) => {
      const bindingId = crypto.randomUUID();
      await writes.safetyBegin({
        turnId,
        bindingId,
        sessionId: null,
        principalId: "odysseus",
        backendId: "claude",
        at: Date.UTC(2026, 6, 12),
      });
      db.exec(
        `INSERT INTO sessions(id,created_at,last_active_at) VALUES('${sessionId}',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('${sessionId}','odysseus',0)`,
      );
      safetyCatalogCreated(db, sessionId, "odysseus", turnId);
      await writes.bind(turnId, sessionId);
      return createSafetyCollector(db, writes, {
        turnId,
        bindingId,
        backendId: "claude",
        sessionId: () => sessionId,
        brainPath: root,
        ...(strict
          ? {
              workerView: {
                profile: "strict" as const,
                brainPath: root,
                checkpointRoot: checkpoint,
              },
            }
          : {}),
        shellProxied: () => true,
        signal: new AbortController().signal,
      });
    };

    // Strict worker through real Claude PreToolUse + PostToolUse hooks with subdirectory cwd.
    const strictCollector = await openSession("voyage-strict", "ithaca-strict", true);
    const wiring = createPermissionWiring({
      req: {
        prompt: "Search notes.",
        signal: new AbortController().signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          inputSafety: strictCollector,
        },
      },
      allowedTools: ["Grep"],
      confirmPatterns: [],
      brainPath: root,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      childEnv: { PATH: "/usr/bin:/bin" },
      log() {},
    });
    const pre = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const post = wiring.hooks!.PostToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const runHookedGrep = async (
      toolUseId: string,
      input: Record<string, unknown>,
      response: Record<string, unknown>,
      preCwd?: string,
      postCwd?: string,
    ) => {
      await pre(
        {
          hook_event_name: "PreToolUse",
          session_id: "ithaca-strict",
          transcript_path: join(root, "transcript.jsonl"),
          cwd: preCwd ?? "",
          tool_name: "Grep",
          tool_input: input,
          tool_use_id: toolUseId,
        } as never,
        toolUseId,
        { signal: new AbortController().signal },
      );
      await post(
        {
          hook_event_name: "PostToolUse",
          session_id: "ithaca-strict",
          transcript_path: join(root, "transcript.jsonl"),
          cwd: postCwd ?? "",
          tool_name: "Grep",
          tool_input: input,
          tool_response: response,
          tool_use_id: toolUseId,
        } as never,
        toolUseId,
        { signal: new AbortController().signal },
      );
    };

    // Unique clock-time row in subdir cwd resolves with 0 unknown.
    await runHookedGrep(
      "hook_clock_ok",
      { pattern: "09:30", output_mode: "content" },
      {
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      },
      subdir,
      subdir,
    );
    expect(
      writes.safety(null, "ithaca-strict").unresolvedCount,
      "HOOKED_SUBDIR_CWD_CERTIFIES_CLOCK_ROW",
    ).toBe(0);

    // Missing cwd cannot certify relative candidate (G1).
    await runHookedGrep(
      "hook_missing_cwd",
      { pattern: "09:30", output_mode: "content" },
      {
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      },
      "",
      "",
    );
    expect(
      writes.safety(null, "ithaca-strict").unresolvedCount,
      "G1_MISSING_HOOK_CWD_RETAINS_UNKNOWN",
    ).toBe(1);

    // Conflicting cwd between PreToolUse and PostToolUse cannot certify (G1).
    await runHookedGrep(
      "hook_conflict_cwd",
      { pattern: "09:30", output_mode: "content" },
      {
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      },
      subdir,
      root,
    );
    expect(
      writes.safety(null, "ithaca-strict").unresolvedCount,
      "G1_CONFLICTING_HOOK_CWD_RETAINS_UNKNOWN",
    ).toBe(2);

    // Both candidates exist in subdir (even though only 1 exists at brain root): stays unknown + keeps mark!
    untrustedMarkOperations(db).mark("notes/voyage", null, Date.UTC(2026, 6, 12));
    await runHookedGrep(
      "hook_ambig_subdir",
      { pattern: "sirens", output_mode: "content" },
      {
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "voyage:2:home.md:7:sirens",
        numLines: 1,
        totalLines: 1,
      },
      subdir,
      subdir,
    );
    expect(
      queryGovernanceEvents(db, {
        sessionId: "ithaca-strict",
        kinds: ["taint"],
        limit: 20,
      }).filter((event) => event.payload.source === "user_marked"),
      "AMBIGUOUS_COLLECTOR_ROW_PRESERVES_MARK",
    ).toHaveLength(1);
    expect(
      writes.safety(null, "ithaca-strict").unresolvedCount,
      "G1_SUBDIR_AMBIGUITY_NOT_CLEARED_BY_BRAIN_ROOT",
    ).toBe(4);

    // Governed worker (G2: live brain, no workerView) retains unknown for the exact same clock-time row.
    const governedCollector = await openSession("voyage-governed", "ithaca-governed", false);
    governedCollector.admitting?.("gov_clock", "Grep");
    await governedCollector.begin(
      "gov_clock",
      "Grep",
      { pattern: "09:30", output_mode: "content" },
      { cwd: subdir },
    );
    await governedCollector.result(
      "gov_clock",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      }),
      true,
      undefined,
      undefined,
      { cwd: subdir },
    );
    expect(
      writes.safety(null, "ithaca-governed").unresolvedCount,
      "G2_GOVERNED_LIVE_VIEW_RETAINS_UNKNOWN",
    ).toBe(1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("symlink brainPath, mask/readPath precedence, reused toolUseId, and conflicting cwd fail closed (#4347)", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-grep-r1-"));
  const realBrain = join(root, "real-brain");
  const symlinkBrain = join(root, "brain-link");
  const checkpoint = join(root, "checkpoint");
  // Use real non-/tmp host directories so Region 3 mask/readPath precedence is exercised (not /tmp tmpfs).
  const restoredReadPath = dirname(import.meta.dir);
  const maskedParent = dirname(restoredReadPath);
  const nestedPrivateMask = join(restoredReadPath, "tests");
  const db = createUiDb(join(root, "ui.sqlite"));
  try {
    mkdirSync(join(realBrain, "notes"), { recursive: true });
    symlinkSync(realBrain, symlinkBrain);
    mkdirSync(join(checkpoint, "notes"), { recursive: true });
    writeFileSync(join(checkpoint, "notes/clock.md"), "Departure at 09:30:00\n");
    writeFileSync(join(checkpoint, "notes/marked.md"), "sirens\n");

    // 1. maskPaths vs readPaths precedence (strict & restricted) + egressWorkerReadPaths().
    const strictPrecedence = createWorkerViewResolver({
      profile: "strict",
      brainPath: realBrain,
      checkpointRoot: checkpoint,
      maskPaths: [maskedParent, nestedPrivateMask],
      readPaths: [restoredReadPath, ...egressWorkerReadPaths()],
    })!;
    expect(
      strictPrecedence.resolve(restoredReadPath).kind,
      "LIVE_READ_PATH_DIR_NEVER_CERTIFIED_AS_DIRECTORY",
    ).toBe("unknown");
    expect(
      strictPrecedence.resolve(`${restoredReadPath}/../unmounted-sibling/secret.md`).kind,
      "OUTSIDE_BRAIN_DOTDOT_NEVER_FOLDS_TO_ABSENT",
    ).toBe("unknown");
    expect(
      strictPrecedence.resolve(join(restoredReadPath, "package.json")).kind,
      "READ_PATH_UNDER_MASK_PARENT_IS_UNKNOWN",
    ).toBe("unknown");
    expect(
      strictPrecedence.resolve(join(maskedParent, "unmounted-sibling/secret.md")).kind,
      "SIBLING_UNDER_MASK_PARENT_IS_ABSENT",
    ).toBe("absent");
    expect(
      strictPrecedence.resolve(join(nestedPrivateMask, "ingestion-taint.test.ts")).kind,
      "STRICTLY_NESTED_MASK_INSIDE_READ_PATH_IS_ABSENT",
    ).toBe("absent");
    expect(
      strictPrecedence.resolve(egressWorkerReadPaths()[0]!).kind,
      "EGRESS_READ_PATH_IS_UNKNOWN",
    ).toBe("unknown");
    // Without explicit readPaths, strict fails closed to unknown under maskPaths too.
    const strictNoReadPaths = createWorkerViewResolver({
      profile: "strict",
      brainPath: realBrain,
      checkpointRoot: checkpoint,
      maskPaths: [maskedParent],
    })!;
    expect(
      strictNoReadPaths.resolve(join(maskedParent, "unmounted-sibling/secret.md")).kind,
      "STRICT_WITHOUT_READ_PATHS_FAILS_CLOSED",
    ).toBe("unknown");
    // Restricted never mounts host maskPaths (neither mask nor ancestor becomes directory).
    const restrictedWithMasks = createWorkerViewResolver({
      profile: "restricted",
      brainPath: realBrain,
      checkpointRoot: checkpoint,
      maskPaths: [maskedParent],
      readPaths: [restoredReadPath],
    })!;
    expect(
      restrictedWithMasks.resolve(join(maskedParent, "unmounted-sibling/secret.md")).kind,
      "RESTRICTED_IGNORES_HOST_MASK_PATHS",
    ).toBe("absent");
    const restrictedNoReadPaths = createWorkerViewResolver({
      profile: "restricted",
      brainPath: realBrain,
      checkpointRoot: checkpoint,
      maskPaths: [maskedParent],
    })!;
    expect(
      restrictedNoReadPaths.resolve(maskedParent).kind,
      "RESTRICTED_WITHOUT_READ_PATHS_IS_UNKNOWN_NOT_DIRECTORY",
    ).toBe("unknown");

    // Real collector checks for symlink brainPath, reused toolUseId, and conflicting cwd.
    const writes = createGovernanceWrites(db);
    await writes.safetyBegin({
      bindingId: "bind-r1",
      turnId: "turn-r1",
      principalId: "odysseus",
      sessionId: null,
      backendId: "claude",
      at: Date.UTC(2026, 6, 12),
    });
    db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca-r1',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca-r1','odysseus',0)",
    );
    safetyCatalogCreated(db, "ithaca-r1", "odysseus", "turn-r1");
    await writes.bind("turn-r1", "ithaca-r1");
    untrustedMarkOperations(db).mark("notes/clock.md", null, Date.UTC(2026, 6, 12));
    untrustedMarkOperations(db).mark("notes/marked.md", null, Date.UTC(2026, 6, 12));

    const collector = createSafetyCollector(db, writes, {
      bindingId: "bind-r1",
      turnId: "turn-r1",
      backendId: "claude",
      sessionId: () => "ithaca-r1",
      actor: "interactive",
      brainPath: symlinkBrain,
      shellProxied: () => false,
      signal: new AbortController().signal,
      workerView: {
        profile: "strict",
        brainPath: symlinkBrain,
        checkpointRoot: checkpoint,
        readPaths: [],
      },
    });

    const canonicalNotes = join(realpathSync(realBrain), "notes");
    // 2. Symlink brainPath + canonical cwd still emits user_marked when certifying clock-time row.
    collector.admitting?.("symlink_clock", "Grep");
    await collector.begin(
      "symlink_clock",
      "Grep",
      { pattern: "09:30", output_mode: "content" },
      { cwd: canonicalNotes },
    );
    await collector.result(
      "symlink_clock",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      }),
      true,
      undefined,
      undefined,
      { cwd: canonicalNotes },
    );
    const eventToolUseId = (event: { payload: Record<string, unknown> }) =>
      (event.payload.occurrence as { entry?: { toolUseId?: string } } | undefined)?.entry
        ?.toolUseId;
    const symlinkEvents = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 50,
    }).filter((event) => eventToolUseId(event) === "symlink_clock");
    expect(
      symlinkEvents.map((e) => e.payload.source),
      "SYMLINK_BRAIN_PRESERVES_USER_MARKED_ON_CERTIFIED_ROW",
    ).toEqual(["user_marked"]);

    // 3. Second admitting() reusing toolUseId after begin() prevents certification and retains unknown.
    collector.admitting?.("reused_after_begin", "Grep");
    await collector.begin(
      "reused_after_begin",
      "Grep",
      { pattern: "09:30", output_mode: "content" },
      { cwd: canonicalNotes },
    );
    collector.admitting?.("reused_after_begin", "Grep");
    await collector.result(
      "reused_after_begin",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      }),
      true,
      undefined,
      undefined,
      { cwd: canonicalNotes },
    );
    const reusedSources = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 50,
    })
      .filter((event) => eventToolUseId(event) === "reused_after_begin")
      .map((e) => e.payload.source)
      .sort();
    expect(reusedSources, "REUSED_TOOL_USE_ID_AFTER_BEGIN_RETAINS_UNKNOWN").toContain(
      "legacy_unknown",
    );

    // 3b. Untracked call (no admitting() recorded, e.g. past 2000-entry cap) cannot certify.
    await collector.begin(
      "untracked_clock",
      "Grep",
      { pattern: "09:30", output_mode: "content" },
      { cwd: canonicalNotes },
    );
    await collector.result(
      "untracked_clock",
      "Grep",
      JSON.stringify({
        mode: "content",
        numFiles: 0,
        filenames: [],
        content: "clock.md:1:Departure at 09:30:00",
        numLines: 1,
        totalLines: 1,
      }),
      true,
      undefined,
      undefined,
      { cwd: canonicalNotes },
    );
    const untrackedSources = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 100,
    })
      .filter((event) => eventToolUseId(event) === "untracked_clock")
      .map((e) => e.payload.source)
      .sort();
    expect(untrackedSources, "UNTRACKED_TOOL_USE_ID_RETAINS_UNKNOWN").toContain("legacy_unknown");

    // 4. Conflicting cwd on 1-candidate relative content (valid numFiles: 0), files_with_matches, and count retains unknown + subdir mark.
    for (const [id, input, output] of [
      [
        "conflict_content",
        { pattern: "sirens", output_mode: "content" },
        {
          mode: "content",
          numFiles: 0,
          filenames: [],
          content: "marked.md:1:sirens",
          numLines: 1,
          totalLines: 1,
        },
      ],
      [
        "conflict_files",
        { pattern: "sirens", output_mode: "files_with_matches" },
        {
          mode: "files_with_matches",
          numFiles: 1,
          filenames: ["marked.md"],
        },
      ],
      [
        "conflict_count",
        { pattern: "sirens", output_mode: "count" },
        {
          mode: "count",
          numFiles: 1,
          filenames: [],
          content: "marked.md:1",
          numMatches: 1,
        },
      ],
    ] as const) {
      collector.admitting?.(id, "Grep");
      await collector.begin(id, "Grep", input, { cwd: canonicalNotes });
      await collector.result(id, "Grep", JSON.stringify(output), true, undefined, undefined, {
        cwd: realpathSync(realBrain),
      });
      const sources = queryGovernanceEvents(db, {
        sessionId: "ithaca-r1",
        kinds: ["taint"],
        limit: 100,
      })
        .filter((event) => eventToolUseId(event) === id)
        .map((e) => e.payload.source)
        .sort();
      expect(sources, `CWD_CONFLICT_RETAINS_UNKNOWN_AND_SUBDIR_MARK_${id}`).toEqual([
        "legacy_unknown",
        "user_marked",
      ]);
    }

    // 5. Result-time cwd arrival / conflict re-evaluates relative Read inputTaintSignals.
    collector.admitting?.("read_result_cwd_conflict", "Read");
    await collector.begin(
      "read_result_cwd_conflict",
      "Read",
      { file_path: "marked.md" },
      { cwd: canonicalNotes },
    );
    await collector.result(
      "read_result_cwd_conflict",
      "Read",
      "sirens",
      true,
      undefined,
      undefined,
      { cwd: realpathSync(realBrain) },
    );
    const readConflictSources = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 100,
    })
      .filter((event) => eventToolUseId(event) === "read_result_cwd_conflict")
      .map((e) => e.payload.source)
      .sort();
    expect(readConflictSources, "READ_RESULT_CWD_CONFLICT_RECORDS_UNKNOWN_AND_MARK").toEqual([
      "legacy_unknown",
      "user_marked",
    ]);

    // 6. searchOutputContext never folds "symlink/.." to "." (explicitPath stays true).
    expect(
      searchOutputContext("Grep", { path: "symlink/..", output_mode: "content" }, "claude")
        .explicitPath,
      "SYMLINK_DOTDOT_PATH_STAYS_EXPLICIT",
    ).toBe(true);
    expect(
      searchOutputContext("Grep", { path: ".", output_mode: "content" }, "claude").explicitPath,
    ).toBe(false);

    // 7. Second begin() with an absolute input and new cwd re-evaluates prior relative op.inputs[0].
    collector.admitting?.("begin_twice_cwd_conflict", "Read");
    await collector.begin("begin_twice_cwd_conflict", "Read", { file_path: "marked.md" });
    await collector.begin(
      "begin_twice_cwd_conflict",
      "Read",
      { file_path: join(realpathSync(realBrain), "notes/plain.md") },
      { cwd: canonicalNotes },
    );
    const beginTwiceSources = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 100,
    })
      .filter((event) => eventToolUseId(event) === "begin_twice_cwd_conflict")
      .map((e) => e.payload.source)
      .sort();
    expect(beginTwiceSources, "SECOND_BEGIN_NEW_CWD_REEVALUATES_PRIOR_RELATIVE_INPUT").toEqual([
      "user_marked",
    ]);

    // 8. Duplicate result() with identical output bytes but a conflicting cwd is NOT skipped.
    // Unmarked file so first result has 0 occurrences; second conflicting-cwd result records legacy_unknown
    // and fails closed on the turn.
    writeFileSync(join(checkpoint, "notes/plain.md"), "harbor\n");
    collector.admitting?.("dup_result_cwd_conflict", "Grep");
    await collector.begin(
      "dup_result_cwd_conflict",
      "Grep",
      { pattern: "harbor", output_mode: "content" },
      { cwd: canonicalNotes },
    );
    const dupOutput = JSON.stringify({
      mode: "content",
      numFiles: 0,
      filenames: [],
      content: "plain.md:1:harbor",
      numLines: 1,
      totalLines: 1,
    });
    await collector.result(
      "dup_result_cwd_conflict",
      "Grep",
      dupOutput,
      true,
      undefined,
      undefined,
      { cwd: canonicalNotes },
    );
    await expect(
      collector.result("dup_result_cwd_conflict", "Grep", dupOutput, true, undefined, undefined, {
        cwd: realpathSync(realBrain),
      }),
    ).rejects.toThrow("Conflicting safety result delivery");
    const dupConflictSources = queryGovernanceEvents(db, {
      sessionId: "ithaca-r1",
      kinds: ["taint"],
      limit: 100,
    })
      .filter((event) => eventToolUseId(event) === "dup_result_cwd_conflict")
      .map((e) => e.payload.source)
      .sort();
    expect(dupConflictSources, "DUPLICATE_RESULT_CONFLICTING_CWD_RECORDS_UNKNOWN").toEqual([
      "legacy_unknown",
    ]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("unhooked empty Grep and Glob display results retain unknown coverage in the real recorder and ledger (#4619)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-empty-display-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const at = Date.UTC(2026, 6, 12);
  const initSession = async (sessionId: string, turnId: string, backendId = "claude") => {
    const bindingId = crypto.randomUUID();
    await writes.safetyBegin({
      turnId,
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId,
      at,
    });
    db.query("INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES(?,?,?,?)").run(
      sessionId,
      at,
      at,
      backendId,
    );
    db.query(
      "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES(?,'odysseus',?)",
    ).run(sessionId, at);
    safetyCatalogCreated(db, sessionId, "odysseus", turnId);
    await writes.bind(turnId, sessionId);
  };
  const occurrences = (sessionId: string) =>
    safetyRecords(db, sessionId)
      .filter((record) => record.kind === "occurrence")
      .map((record) => ({
        source: (record.payload as { source: string }).source,
        tool: (record.payload as { tool: string }).tool,
        detector: (record.payload as { occurrence?: { detector: string } }).occurrence?.detector,
      }));
  try {
    // Clean sibling chat stays normal while unhooked chats record unknown coverage.
    await initSession("ithaca-clean", "turn-clean");
    await writes.safetyReady("turn-clean", "claude", 1);
    await writes.safetyEnd("turn-clean");

    // 1. Empty display-only Glob and Grep (every mode + empty content block shapes + whitespace).
    const cases: Array<{
      id: string;
      toolName: "Glob" | "Grep" | "grep";
      input: Record<string, unknown>;
      content: unknown;
      backendId?: string;
    }> = [
      { id: "empty_glob_text", toolName: "Glob", input: { pattern: "**/*.md" }, content: "" },
      { id: "empty_glob_parts", toolName: "Glob", input: { pattern: "notes/*.md" }, content: [] },
      {
        id: "whitespace_glob",
        toolName: "Glob",
        input: { pattern: "notes/*.md" },
        content: [{ type: "text", text: " \n " }],
      },
      { id: "empty_grep_legacy", toolName: "Grep", input: { pattern: "sirens" }, content: "" },
      {
        id: "empty_grep_files",
        toolName: "Grep",
        input: { pattern: "sirens", output_mode: "files_with_matches" },
        content: [{ type: "text", text: "" }],
      },
      {
        id: "empty_grep_content",
        toolName: "Grep",
        input: { pattern: "sirens", output_mode: "content" },
        content: [],
      },
      {
        id: "empty_grep_count",
        toolName: "Grep",
        input: { pattern: "sirens", output_mode: "count" },
        content: "",
      },
      {
        id: "empty_pi_grep",
        toolName: "grep",
        input: { pattern: "sirens" },
        content: "",
        backendId: "pi",
      },
      {
        id: "nul_pi_grep_display",
        toolName: "grep",
        input: { pattern: "sirens" },
        content: "notes/troy.md:\x001:Ithaca\n",
        backendId: "pi",
      },
    ];

    for (const c of cases) {
      const sessionId = `ithaca-${c.id}`;
      const turnId = `turn-${c.id}`;
      await initSession(sessionId, turnId, c.backendId ?? "claude");
      const aborted: Error[] = [];
      const recorder = createTurnRecorder(
        {
          store: createActivityStore(db, { writer: "test" }),
          governanceDb: db,
          governanceWrites: writes,
          governance: (event) => writes.record(event),
          brainPath: brain,
          abort: (error) => aborted.push(error),
        },
        { turnId, sessionId, profile: "governed" },
      );
      recorder.observeFrame({
        type: "tool_use_start",
        sessionId,
        toolUseId: c.id,
        toolName: c.toolName,
      });
      recorder.observeFrame({
        type: "tool_use_complete",
        sessionId,
        toolUseId: c.id,
        toolName: c.toolName,
        input: c.input,
      });
      const adapted = new StreamAdapter().adapt({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: c.id, content: c.content }],
        },
      } as never);
      const resultFrame = adapted.find((frame) => frame.type === "tool_result")!;
      recorder.observeFrame({ ...resultFrame, sessionId });
      await recorder.settled();
      expect(aborted, `NO_ABORT_${c.id}`).toEqual([]);
      expect(occurrences(sessionId), `EMPTY_DISPLAY_RETAINS_UNKNOWN_${c.id}`).toEqual([
        { source: "legacy_unknown", tool: c.toolName, detector: "tool_search_output" },
      ]);
      expect(
        writes.safety(null, sessionId).restriction,
        `EMPTY_DISPLAY_RESTRICTS_CHAT_${c.id}`,
      ).toBe("restricted");
      recorder.finish("success");
      await recorder.settled();
    }

    // Sibling chat remains unaffected (proportionate containment).
    expect(writes.safety(null, "ithaca-clean").restriction).toBe("normal");
    expect(writes.safety(null, "ithaca-clean").coverage.state).toBe("complete");

    // 2. Independent input signals, marks, duplicate-result handling, denied call, and finite bounds.
    await initSession("ithaca-signals", "turn-signals");
    untrustedMarkOperations(db).mark("workspaces/voyage/sirens.md", null, at);
    const aborted: Error[] = [];
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(db, { writer: "test" }),
        governanceDb: db,
        governanceWrites: writes,
        governance: (event) => writes.record(event),
        brainPath: brain,
        abort: (error) => aborted.push(error),
      },
      { turnId: "turn-signals", sessionId: "ithaca-signals", profile: "governed" },
    );

    // Denied empty Grep records nothing.
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId: "ithaca-signals",
      toolUseId: "denied_grep",
      toolName: "Grep",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId: "ithaca-signals",
      toolUseId: "denied_grep",
      toolName: "Grep",
      input: { pattern: "sirens" },
    });
    recorder.onApprovalDecision("denied_grep", "deny", "tool");
    recorder.observeFrame({
      type: "tool_result",
      sessionId: "ithaca-signals",
      toolUseId: "denied_grep",
      output: "",
      isError: true,
    });
    await recorder.settled();
    expect(occurrences("ithaca-signals"), "DENIED_EMPTY_GREP_RECORDS_NOTHING").toEqual([]);

    // Empty display Grep on a marked workspace path retains input signals + output unknown independently.
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      toolName: "Grep",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      toolName: "Grep",
      input: { path: "workspaces/voyage/sirens.md", pattern: "sirens" },
    });
    recorder.observeFrame({
      type: "tool_result",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      output: "",
      isError: false,
    });
    // Duplicate tool_result and repeated tool_use_complete after empty result must not duplicate occurrences.
    recorder.observeFrame({
      type: "tool_result",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      output: "",
      isError: false,
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      toolName: "Grep",
      input: { path: "workspaces/voyage/sirens.md", pattern: "sirens" },
    });
    recorder.observeFrame({
      type: "tool_result",
      sessionId: "ithaca-signals",
      toolUseId: "marked_empty_grep",
      output: "",
      isError: false,
    });
    await recorder.settled();
    expect(aborted).toEqual([]);
    expect(
      occurrences("ithaca-signals").sort((a, b) => a.source.localeCompare(b.source)),
      "EMPTY_DISPLAY_PRESERVES_INDEPENDENT_INPUT_MARK_AND_DEDUPES",
    ).toEqual([
      { source: "legacy_unknown", tool: "Grep", detector: "tool_search_output" },
      { source: "user_marked", tool: "Grep", detector: "explicit_untrusted_input" },
      { source: "workspace_read", tool: "Grep", detector: "tool_file_input" },
    ]);

    // Finite bounds: 256 marked display rows cap at 256 total signals with legacy_unknown retained.
    const cappedPaths = Array.from({ length: 256 }, (_, i) => `notes/bound-${i}.md`);
    const cappedSignals = outputTaintSignals("Glob", cappedPaths.join("\n"), brain, () => true, {
      displayOnly: true,
      backendId: "claude",
    });
    expect(cappedSignals, "DISPLAY_FINITE_BOUND_CAP_256").toHaveLength(256);
    expect(
      cappedSignals.filter((signal) => signal.source === "legacy_unknown"),
      "DISPLAY_FINITE_BOUND_RETAINS_UNKNOWN",
    ).toHaveLength(1);

    recorder.finish("success");
    await recorder.settled();
  } finally {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ready structured collection disables empty display fallback and keeps complete structured empty searches clean (#4619)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-hooked-empty-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const at = Date.UTC(2026, 6, 12);
  const sessionId = "ithaca-hooked";
  const turnId = "turn-hooked";
  const bindingId = crypto.randomUUID();
  const controller = new AbortController();
  try {
    await writes.safetyBegin({
      turnId,
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at,
    });
    db.query(
      "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES(?,?,?,'claude')",
    ).run(sessionId, at, at);
    db.query(
      "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES(?,'odysseus',?)",
    ).run(sessionId, at);
    safetyCatalogCreated(db, sessionId, "odysseus", turnId);
    await writes.bind(turnId, sessionId);

    let ready = false;
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(db, { writer: "test" }),
        governanceDb: db,
        governanceWrites: writes,
        governance: (event) => writes.record(event),
        brainPath: brain,
      },
      { turnId, sessionId, profile: "governed" },
    );
    const collector = createSafetyCollector(db, writes, {
      turnId,
      bindingId,
      backendId: "claude",
      sessionId: () => sessionId,
      brainPath: brain,
      shellProxied: () => true,
      signal: controller.signal,
      onReady() {
        ready = true;
        recorder.setSafetyHooked();
      },
    });
    await collector.ready("claude", 1);
    expect(ready).toBe(true);

    const wiring = createPermissionWiring({
      req: {
        prompt: "Search Ithaca notes",
        signal: controller.signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          inputSafety: collector,
        },
      },
      allowedTools: ["Glob", "Grep"],
      confirmPatterns: [],
      brainPath: brain,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const post = wiring.hooks!.PostToolUse!.find((group) => !group.matcher)!.hooks[0]!;

    const structuredEmptyCases: Array<{
      id: string;
      toolName: "Glob" | "Grep";
      input: Record<string, unknown>;
      response: Record<string, unknown>;
    }> = [
      {
        id: "structured_empty_glob",
        toolName: "Glob",
        input: { pattern: "notes/missing-*.md" },
        response: { durationMs: 1, numFiles: 0, filenames: [], truncated: false },
      },
      {
        id: "structured_empty_grep_files",
        toolName: "Grep",
        input: { pattern: "polyphemus", output_mode: "files_with_matches" },
        response: { mode: "files_with_matches", numFiles: 0, filenames: [] },
      },
      {
        id: "structured_empty_grep_content",
        toolName: "Grep",
        input: { pattern: "polyphemus", output_mode: "content" },
        response: {
          mode: "content",
          numFiles: 0,
          filenames: [],
          content: "",
          numLines: 0,
          totalLines: 0,
        },
      },
      {
        id: "structured_empty_grep_count",
        toolName: "Grep",
        input: { pattern: "polyphemus", output_mode: "count" },
        response: {
          mode: "count",
          numFiles: 0,
          filenames: [],
          content: "",
          numMatches: 0,
        },
      },
    ];

    for (const c of structuredEmptyCases) {
      collector.admitting?.(c.id, c.toolName);
      await collector.begin(c.id, c.toolName, c.input);
      recorder.observeFrame({
        type: "tool_use_start",
        sessionId,
        toolUseId: c.id,
        toolName: c.toolName,
      });
      recorder.observeFrame({
        type: "tool_use_complete",
        sessionId,
        toolUseId: c.id,
        toolName: c.toolName,
        input: c.input,
      });
      await post(
        {
          hook_event_name: "PostToolUse",
          tool_name: c.toolName,
          tool_use_id: c.id,
          tool_input: c.input,
          tool_response: c.response,
        } as never,
        c.id,
        { signal: controller.signal },
      );
      for (const frame of new StreamAdapter().adapt({
        type: "user",
        tool_use_result: c.response,
        message: {
          content: [{ type: "tool_result", tool_use_id: c.id, content: "" }],
        },
      } as never)) {
        if (frame.type === "tool_result") recorder.observeFrame({ ...frame, sessionId });
      }
    }

    await writes.safetyEnd(turnId);
    await recorder.settled();
    expect(
      safetyRecords(db, sessionId).filter((record) => record.kind === "occurrence"),
      "HOOKED_STRUCTURED_EMPTY_SEARCHES_REMAIN_CLEAN",
    ).toEqual([]);
    expect(writes.safety(null, sessionId).restriction).toBe("normal");
    expect(writes.safety(null, sessionId).coverage.state).toBe("complete");
    recorder.finish("success");
    await recorder.settled();
  } finally {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
