import { piWorkerMessage, safetyResultInput } from "../../ui-backend-pi/src/worker-protocol";
/** Every exit between a tool running and its result's record either records
 * the result or leaves its chat a permanent gap, in both backends (#3812).
 * Every call `begin()` admits owes its result until the record is durable,
 * or until the backend's own denial of the id's only admission, under one
 * tool name and never allowed, proves it never ran; one still owed when its
 * collection ends, or at boot, is a gap. The installed Claude runtime's replay of a stopped
 * turn's result, and its skipped result hooks, are proved in
 * `safety-result-retention.test.ts`; these drive the remaining exits against
 * the real host ledger. Keyless and offline. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter, SqliteWriterClosed } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createSafetyCollector } from "../src/governance/safety-collector";
import {
  boundedCauseText,
  logSafetyRecording,
  recoverSafetyRecording,
  safetyCatalogCreated,
  safetyRecordingStatus,
} from "../src/governance/safety-store";
import {
  createPiWorkerRpcDispatcher,
  type PiWorkerRpc,
  type PiWorkerRpcContext,
} from "../../ui-backend-pi/src/worker-rpc";
import { installPiToolSafety } from "../../ui-backend-pi/src/tool-safety";
import { createPermissionGate } from "../../ui-backend-pi/src/permission-gate";
import { createBrainTools } from "../../ui-backend-pi/src/tools";
import { createBrainAccess } from "../../ui-backend-pi/src/brain-access";
import { createTurnContext } from "../../ui-backend-pi/src/turn-context";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { holdSafetyRecovery } from "./helpers/hold-safety-recovery";

/** A search that names a workspace note: only its result's record carries the taint. */
const SEARCH = "workspaces/voyage/raft.md:\0" + "1: Sail past the sirens.\n";

/** Settles `work` on the normal event loop: a pending `expect().rejects` waits
 * synchronously and never sees the write worker's reply. */
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error as Error,
  );

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** `memory`: an in-process store and writer, so the host's own recording log is observable in the test. */
async function voyage(
  backendId: "pi" | "claude" = "pi",
  extra: Partial<Parameters<typeof createSafetyCollector>[2]> = {},
  memory = false,
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-safety-exits-"));
  roots.push(root);
  const brain = join(root, "brain");
  mkdirSync(join(brain, "workspaces/voyage"), { recursive: true });
  writeFileSync(join(brain, "workspaces/voyage/raft.md"), "Sail past the sirens.\n");
  const db = createUiDb(memory ? ":memory:" : join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  holdSafetyRecovery(db);
  const bindingId = crypto.randomUUID(),
    controller = new AbortController();
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId,
    sessionId: null,
    principalId: "odysseus",
    backendId,
    at: 0,
  });
  db.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
  );
  safetyCatalogCreated(db, "ithaca", "odysseus", "voyage");
  await writes.bind("voyage", "ithaca");
  const collector = createSafetyCollector(db, writes, {
    turnId: "voyage",
    bindingId,
    backendId,
    sessionId: () => "ithaca",
    brainPath: brain,
    shellProxied: () => false,
    signal: controller.signal,
    stop: (error) => controller.abort(error),
    ...extra,
  });
  await collector.ready(backendId, 1);
  return {
    db,
    writer,
    writes,
    collector,
    controller,
    brain,
    path: join(root, "ui.db"),
    /** Resolves once the writer has applied every write sent before it. */
    idle: () => writer.idle(),
    failure: () =>
      (
        db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get() as {
          failure: string | null;
        }
      ).failure,
    recorded: () =>
      db
        .query(`SELECT r.detector FROM safety_records r JOIN safety_collections c ON c.id=r.collection_id
      WHERE c.turn_id='voyage' AND r.kind='occurrence'`)
        .all(),
    cause: () =>
      JSON.parse(
        (
          db.query("SELECT failure_cause FROM safety_collections WHERE turn_id='voyage'").get() as {
            failure_cause: string | null;
          }
        ).failure_cause ?? "null",
      ),
    owed: () => (db.query("SELECT COUNT(*) n FROM safety_obligations").get() as { n: number }).n,
    chat: () => writes.safety(null, "ithaca"),
    async close() {
      await writer.close();
      db.close();
    },
  };
}
type Voyage = Awaited<ReturnType<typeof voyage>>;

/** The host side of a Pi worker whose turn has stopped. */
function dispatcher(f: Voyage) {
  return createPiWorkerRpcDispatcher({
    turn: { bridge: { inputSafety: f.collector } },
    live() {
      if (f.controller.signal.aborted)
        throw new Error("Pi worker RPC refused: turn is inactive, cancelled or revoked.");
    },
    executed: (msg: PiWorkerRpc) => ({
      name: msg.toolName,
      host: false,
      lock: false,
      phases: new Set(),
    }),
    canFinalizeSafety: () => false,
  } as unknown as PiWorkerRpcContext);
}
const report = (id: number, toolCallId: string, input: Record<string, unknown>): PiWorkerRpc =>
  ({
    type: "rpc",
    id,
    method: "safetyResult",
    toolName: "grep",
    toolCallId,
    input: {
      outputStatus: { complete: true, exitCode: 0, stderr: false, truncated: false },
      ...input,
    },
  }) as PiWorkerRpc;

test("a result reaching a turn that stopped and ended leaves its chat a permanent gap", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_raft", "Grep", { pattern: "sirens" });
    // Odysseus stops the turn; it ends before the runtime reports the search.
    f.controller.abort(new Error("Odysseus stopped the turn"));
    await f.writes.safetyEnd("voyage");
    expect(
      await refusal(f.collector.result("toolu_raft", "Grep", SEARCH, true)),
      "SAFETY_LATE_RESULT_IS_REFUSED",
    ).toBeInstanceOf(Error);
    expect(f.failure(), "SAFETY_LATE_RESULT_IS_A_DURABLE_GAP").toBe("recording_failed");
    expect(f.chat().restriction, "SAFETY_LATE_RESULT_RESTRICTS_ITS_CHAT").toBe("restricted");
    expect(f.chat().coverage.state, "SAFETY_LATE_RESULT_NEVER_LOOKS_COMPLETE").toBe("incomplete");
  } finally {
    await f.close();
  }
});

for (const timing of ["after", "queued"] as const)
  test(`a result whose call was refused before delivery is never let through unrecorded: ${timing}`, async () => {
    const f = await voyage();
    try {
      // The web input's record is refused before the tool runs: that refusal alone leaves no gap.
      f.db.exec(
        "CREATE TRIGGER refuse_input BEFORE INSERT ON safety_pending BEGIN SELECT RAISE(ABORT,'forced input reservation failure'); END",
      );
      const begun = refusal(
        f.collector.begin("toolu_aeolus", "WebFetch", { url: "https://example.com/aeolus" }),
      );
      // A runtime that ran the call anyway reports its result, at once or later:
      // it cannot be recorded against an input that never was.
      const reported =
        timing === "queued"
          ? refusal(
              f.collector.result("toolu_aeolus", "WebFetch", "The bag of winds is open.", true),
            )
          : undefined;
      expect(await begun).toBeInstanceOf(Error);
      f.db.exec("DROP TRIGGER refuse_input");
      if (timing === "after") expect(f.failure(), "SAFETY_REFUSED_INPUT_LEAVES_NO_GAP").toBeNull();
      const result = await (reported ??
        refusal(f.collector.result("toolu_aeolus", "WebFetch", "The bag of winds is open.", true)));
      expect(f.failure(), "SAFETY_RESULT_AFTER_REFUSED_BEGIN_IS_A_GAP").toBe("recording_failed");
      expect(result?.message).toContain("no admitted operation");
      expect(f.chat().coverage.state).toBe("incomplete");
    } finally {
      await f.close();
    }
  });

test("a Pi result reaching a stopped turn is still recorded", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    f.controller.abort(new Error("Odysseus stopped the turn"));
    // The worker is refused once the result is recorded, so it stops.
    expect(
      (await refusal(dispatcher(f)(report(1, "call_raft", { output: SEARCH, segments: [SEARCH] }))))
        ?.message,
    ).toContain("inactive, cancelled or revoked");
    expect(f.recorded(), "SAFETY_PI_STOPPED_RESULT_IS_RECORDED").toEqual([
      { detector: "tool_search_output" },
    ]);
    expect(f.chat().restriction, "SAFETY_PI_STOPPED_RESULT_RESTRICTS_ITS_CHAT").toBe("restricted");
  } finally {
    await f.close();
  }
});

for (const kind of ["malformed", "replayed"] as const)
  test(`a Pi result report refused before its record leaves its chat a permanent gap: ${kind}`, async () => {
    const f = await voyage();
    try {
      await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
      const dispatch = dispatcher(f);
      if (kind === "malformed")
        expect((await refusal(dispatch(report(1, "call_raft", { output: 7 }))))?.message).toBe(
          "Malformed safety result",
        );
      else {
        await f.collector.begin("call_raft_again", "grep", { pattern: "rocks" });
        expect(await dispatch(report(2, "call_raft_again", { output: "" }))).toEqual({ ok: true });
        expect((await refusal(dispatch(report(2, "call_raft", { output: SEARCH }))))?.message).toBe(
          "Replayed pi worker RPC",
        );
      }
      expect(f.failure(), "SAFETY_PI_REFUSED_REPORT_IS_A_DURABLE_GAP").toBe("recording_failed");
      expect(f.chat().coverage.state, "SAFETY_PI_REFUSED_REPORT_NEVER_LOOKS_COMPLETE").toBe(
        "incomplete",
      );
    } finally {
      await f.close();
    }
  });

test("a Pi result is still reported when the session's own after-hook fails", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    let stopped = 0;
    const agent = {
      afterToolCall: async () => {
        throw new Error("the session's after-hook failed");
      },
      abort() {},
    } as unknown as Agent;
    installPiToolSafety(
      agent,
      {
        permission: async () => ({ behavior: "allow" }),
        stop: () => {
          stopped++;
        },
        result: (name, id, content, complete, failed, details) => {
          const observation = safetyResultInput(name, content, complete, failed, details);
          return f.collector.result(
            id,
            name,
            observation.output,
            true,
            observation.segments,
            observation.outputStatus,
          );
        },
      },
      () => false,
    );
    expect(
      (
        await refusal(
          agent.afterToolCall!(
            {
              toolCall: { name: "grep", id: "call_raft" },
              result: { content: [{ type: "text", text: SEARCH }] },
            } as never,
            undefined,
          ),
        )
      )?.message,
    ).toBe("the session's after-hook failed");
    expect(
      f.db
        .query(
          "SELECT source,detector FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
        )
        .all(),
      "SAFETY_PI_RESULT_SURVIVES_A_FAILED_AFTER_HOOK",
    ).toEqual([
      { source: "workspace_read", detector: "tool_search_output" },
      { source: "legacy_unknown", detector: "tool_search_output" },
    ]);
    expect(stopped, "SAFETY_PI_FAILED_AFTER_HOOK_STOPS_THE_WORKER").toBe(1);
  } finally {
    await f.close();
  }
});

test("a call admitted and never reported leaves its chat a permanent gap when its collection ends", async () => {
  const f = await voyage();
  try {
    // A runtime that ran the search but never reported it: no result hook,
    // no worker report. Only the call's admission stands for its result.
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    expect(f.owed(), "SAFETY_ADMITTED_CALL_OWES_ITS_RESULT").toBe(1);
    await f.writes.safetyEnd("voyage");
    expect(f.failure(), "SAFETY_OWED_RESULT_IS_A_DURABLE_GAP").toBe("recording_failed");
    expect(f.cause(), "SAFETY_OWED_RESULT_COUNTS_ITS_CALL").toMatchObject({
      site: "safetyEnd",
      turnId: "voyage",
      message: expect.stringContaining("A tool result was never recorded (1 call"),
    });
    expect(JSON.stringify(f.cause()), "SAFETY_OWED_RESULT_STORES_NO_FIELD_VALUE").not.toMatch(
      /call_raft/,
    );
    expect(f.owed(), "SAFETY_ENDED_COLLECTION_OWES_NOTHING_MORE").toBe(0);
    expect(f.chat().restriction, "SAFETY_OWED_RESULT_RESTRICTS_ITS_CHAT").toBe("restricted");
    expect(f.chat().coverage.state, "SAFETY_OWED_RESULT_NEVER_LOOKS_COMPLETE").toBe("incomplete");
  } finally {
    await f.close();
  }
});

test("a call the backend denies on its only admission owes nothing, and a recorded result discharges its call", async () => {
  const f = await voyage();
  try {
    f.collector.admitting?.("call_raft");
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    f.collector.admitting?.("call_oar");
    await f.collector.begin("call_oar", "grep", { pattern: "oar" });
    // The gate denies the first call after admitting it: it never runs.
    await f.collector.refused!("call_raft", true);
    // A refused call stays refused: a parallel admission cannot reopen it.
    expect(
      String(
        (await refusal(f.collector.begin("call_raft", "grep", { pattern: "sirens" })))?.message,
      ),
      "SAFETY_REFUSED_CALL_STAYS_REFUSED",
    ).toContain("refused");
    expect(f.controller.signal.aborted, "SAFETY_REFUSED_CALL_DOES_NOT_STOP_ITS_TURN").toBe(false);
    await f.collector.result("call_oar", "grep", "", true);
    expect(f.owed(), "SAFETY_REFUSED_AND_RECORDED_CALLS_OWE_NOTHING").toBe(0);
    await f.writes.safetyEnd("voyage");
    expect(f.failure(), "SAFETY_REFUSED_CALL_LEAVES_NO_GAP").toBeNull();
    expect(f.chat().coverage.state, "SAFETY_DISCHARGED_CALLS_KEEP_COVERAGE").toBe("complete");
  } finally {
    await f.close();
  }
});

test("a call refused when its edited input cannot be recorded owes nothing", async () => {
  const f = await voyage();
  try {
    f.collector.admitting?.("call_aeolus");
    await f.collector.begin("call_aeolus", "WebFetch", { url: "https://example.com/aeolus" });
    expect(f.owed(), "SAFETY_ADMITTED_FETCH_OWES_ITS_RESULT").toBe(1);
    // An approval edits the call; recording the edited input is refused, so
    // the backend denies the call, which never runs.
    f.db.exec(
      "CREATE TRIGGER refuse_input BEFORE INSERT ON safety_pending BEGIN SELECT RAISE(ABORT,'forced input reservation failure'); END",
    );
    expect(
      await refusal(
        f.collector.begin("call_aeolus", "WebFetch", { url: "https://example.com/zephyr" }),
      ),
      "SAFETY_UNRECORDED_EDIT_REFUSES_THE_CALL",
    ).toBeInstanceOf(Error);
    f.db.exec("DROP TRIGGER refuse_input");
    await f.collector.refused!("call_aeolus", true);
    expect(f.owed(), "SAFETY_REFUSED_EDIT_OWES_NOTHING").toBe(0);
    await f.writes.safetyEnd("voyage");
    expect(f.failure(), "SAFETY_REFUSED_EDIT_LEAVES_NO_GAP").toBeNull();
  } finally {
    await f.close();
  }
});

// A refusal proves an admitted call never ran only when it is the backend's
// own denial of the id's only admission, which nothing let run. Anything
// else leaves the call to its recorded result (#3812): a rejected request (a
// stopped turn, a replay), a second admission of the id under the same tool
// or another (the installed Claude runtime admits two calls under one id:
// `safety-result-retention.test.ts`), an allow before the refusal, or an id
// whose admissions were never reported.
for (const why of ["rejected", "readmitted", "retooled", "allowed", "unreported"] as const)
  test(`a refusal that cannot prove an admitted call never ran leaves it owed: ${why}`, async () => {
    const f = await voyage();
    try {
      if (why !== "unreported") f.collector.admitting?.("call_raft", "grep");
      await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
      if (why === "allowed") await f.collector.allowed!("call_raft");
      if (why === "readmitted") f.collector.admitting?.("call_raft", "grep");
      // Another tool reuses the id: its one admission is the id's second.
      if (why === "retooled") f.collector.admitting?.("call_raft", "bash");
      await f.collector.refused!("call_raft", why !== "rejected");
      expect(f.owed(), "SAFETY_UNPROVEN_REFUSAL_KEEPS_THE_OBLIGATION").toBe(1);
      await f.writes.safetyEnd("voyage");
      expect(f.failure(), "SAFETY_UNPROVEN_REFUSAL_IS_A_DURABLE_GAP").toBe("recording_failed");
      expect(f.cause(), "SAFETY_UNPROVEN_REFUSAL_COUNTS_ITS_CALL").toMatchObject({
        site: "safetyEnd",
        message: expect.stringContaining("A tool result was never recorded ("),
      });
      expect(
        JSON.stringify(f.cause()),
        "SAFETY_UNPROVEN_REFUSAL_STORES_NO_FIELD_VALUE",
      ).not.toMatch(/call_raft/);
      expect(f.chat().coverage.state, "SAFETY_UNPROVEN_REFUSAL_NEVER_LOOKS_COMPLETE").toBe(
        "incomplete",
      );
    } finally {
      await f.close();
    }
  });

// Penelope denies a permission card: the Claude callback, the runtime's last
// gate, refused the id's only admission, so the search never ran (#3812).
test("a Claude call denied at its permission card on its only admission owes nothing, and its chat stays normal", async () => {
  const f = await voyage();
  try {
    const wiring = createPermissionWiring({
      req: {
        prompt: "Listen for the sirens.",
        signal: f.controller.signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({
            behavior: "deny",
            message: "Penelope declines the search",
          }),
          inputSafety: f.collector,
        },
      } as never,
      allowedTools: [],
      confirmPatterns: [],
      brainPath: f.brain,
      childEnv: { PATH: "/usr/bin:/bin" },
      log() {},
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
    });
    const input = { pattern: "sirens", path: f.brain },
      options = { toolUseID: "toolu_sirens", signal: new AbortController().signal } as never;
    // The runtime admits the search: its hook records the input and the obligation.
    const preToolUse = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const hooked = await preToolUse(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: input,
        tool_use_id: "toolu_sirens",
      } as never,
      "toolu_sirens",
      { signal: new AbortController().signal },
    );
    expect(
      (hooked as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision,
      "SAFETY_CLAUDE_HOOK_LEAVES_THE_CALL_TO_ITS_CARD",
    ).toBeUndefined();
    expect(f.owed(), "SAFETY_CLAUDE_ADMITTED_SEARCH_OWES_ITS_RESULT").toBe(1);
    // Grep is outside the turn's allowlist, so the runtime asks the callback.
    expect(
      (await wiring.canUseTool!("Grep", input, options))?.behavior,
      "SAFETY_CLAUDE_CARD_IS_DENIED",
    ).toBe("deny");
    expect(f.owed(), "SAFETY_CLAUDE_CARD_DENY_DISCHARGES_THE_CALL").toBe(0);
    await f.writes.safetyEnd("voyage");
    expect(f.failure(), "SAFETY_CLAUDE_CARD_DENY_LEAVES_NO_GAP").toBeNull();
    expect(f.chat().restriction, "SAFETY_CLAUDE_CARD_DENY_KEEPS_THE_CHAT_NORMAL").toBe("normal");
    expect(f.chat().coverage.state, "SAFETY_CLAUDE_CARD_DENY_KEEPS_COVERAGE").toBe("complete");
  } finally {
    await f.close();
  }
});

test("a call whose admission cannot be recorded never runs, owes nothing and leaves no gap", async () => {
  const f = await voyage();
  try {
    f.db.exec(
      "CREATE TRIGGER refuse_obligation BEFORE INSERT ON safety_obligations BEGIN SELECT RAISE(ABORT,'forced obligation failure'); END",
    );
    const begun = await refusal(f.collector.begin("call_raft", "grep", { pattern: "sirens" }));
    f.db.exec("DROP TRIGGER refuse_obligation");
    // Refused before the tool ran: the backend refuses the call.
    expect(
      (begun as { code?: string } | null)?.code,
      "SAFETY_UNRECORDED_ADMISSION_REFUSES_THE_CALL",
    ).toBe("safety_recording_unavailable");
    expect(f.owed(), "SAFETY_UNRECORDED_ADMISSION_OWES_NOTHING").toBe(0);
    await f.writes.safetyEnd("voyage");
    expect(f.failure(), "SAFETY_UNRECORDED_ADMISSION_LEAVES_NO_GAP").toBeNull();
  } finally {
    await f.close();
  }
});

test("a call still owed when the host dies leaves its chat a permanent gap at boot", async () => {
  const f = await voyage();
  await f.collector.begin("call_oar", "grep", { pattern: "oar" });
  await f.collector.result("call_oar", "grep", "", true);
  await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
  expect(f.owed(), "SAFETY_ONLY_THE_UNREPORTED_CALL_IS_OWED").toBe(1);
  // The process dies mid-search: nothing ends the collection.
  await f.close();
  const db = createUiDb(f.path),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  holdSafetyRecovery(db);
  try {
    const voyage = db
      .query("SELECT failure,failure_cause,gap FROM safety_collections WHERE turn_id='voyage'")
      .get() as { failure: string | null; failure_cause: string; gap: string | null };
    expect(voyage.failure, "SAFETY_OWED_AT_RESTART_IS_A_DURABLE_GAP").toBe("recording_failed");
    // It counts the call still owed, not the one already recorded. The tool
    // name and call id are the backend's values and are not recorded (#5091).
    expect(
      JSON.parse(voyage.failure_cause),
      "SAFETY_OWED_AT_RESTART_COUNTS_ITS_CALL",
    ).toMatchObject({
      site: "boot-obligation",
      turnId: "voyage",
      message: "A tool result was never recorded (1 call; tool and call id not recorded)",
    });
    expect(voyage.failure_cause, "SAFETY_OWED_AT_RESTART_STORES_NO_FIELD_VALUE").not.toMatch(
      /call_raft|grep/,
    );
    expect(voyage.gap, "SAFETY_RESTART_STILL_CLASSIFIES_THE_OPEN_COLLECTION").toBe(
      "host_restart_unknown",
    );
    expect(
      (db.query("SELECT COUNT(*) n FROM safety_obligations").get() as { n: number }).n,
      "SAFETY_BOOT_LEAVES_NOTHING_OWED",
    ).toBe(0);
    const chat = writes.safety(null, "ithaca");
    expect(chat.restriction, "SAFETY_OWED_AT_RESTART_RESTRICTS_ITS_CHAT").toBe("restricted");
    expect(
      chat.coverage.epochs.find((epoch) => epoch.reason === "recording_failed"),
      "SAFETY_OWED_AT_RESTART_IS_A_RECORDING_GAP",
    ).toBeDefined();
  } finally {
    await writer.close();
    db.close();
  }
});

/** The real curated search, run the way the worker runs it once the host allowed it. */
async function runSearchTool(
  f: Voyage,
  toolCallId: string,
  input: Record<string, unknown>,
  wrapper?: string,
) {
  const grep = createBrainTools({
    brain: createBrainAccess(f.brain),
    turn: createTurnContext(),
    exec: wrapper ? { wrapper } : {},
    lock: { withKey: async (_key: string, run: () => Promise<unknown>) => run() },
  } as never).find((tool) => tool.name === "grep")!;
  return grep.execute(
    toolCallId,
    input as never,
    f.controller.signal,
    undefined,
    undefined as never,
  );
}
async function searchResult(f: Voyage, toolCallId: string, input: Record<string, unknown>) {
  const result = await runSearchTool(f, toolCallId, input);
  return safetyResultInput("grep", result.content, true, false, result.details);
}
async function searchRuns(
  f: Voyage,
  toolCallId: string,
  input: Record<string, unknown>,
): Promise<string> {
  return (await searchResult(f, toolCallId, input)).output;
}

/** What stands for a call that ran and was never reported: its obligation, then its chat's gap. */
async function stillOwed(f: Voyage, call: string) {
  // A search of a note records nothing before it runs: only the obligation is left.
  expect(f.chat().unresolvedCount, "SAFETY_UNREPORTED_SEARCH_LEFT_NOTHING_ELSE").toBe(0);
  expect(f.owed(), "SAFETY_LATER_REFUSAL_KEEPS_THE_OBLIGATION").toBe(1);
  await f.writes.safetyEnd("voyage");
  expect(f.failure(), "SAFETY_ALLOWED_UNREPORTED_CALL_IS_A_DURABLE_GAP").toBe("recording_failed");
  expect(f.cause(), "SAFETY_ALLOWED_UNREPORTED_CALL_IS_COUNTED").toMatchObject({
    site: "safetyEnd",
    message: expect.stringContaining("A tool result was never recorded ("),
  });
  expect(
    JSON.stringify(f.cause()),
    "SAFETY_ALLOWED_UNREPORTED_CALL_STORES_NO_FIELD_VALUE",
  ).not.toContain(call);
  expect(f.chat().restriction, "SAFETY_ALLOWED_UNREPORTED_CALL_RESTRICTS_ITS_CHAT").toBe(
    "restricted",
  );
  expect(f.chat().coverage.state, "SAFETY_ALLOWED_UNREPORTED_CALL_NEVER_LOOKS_COMPLETE").toBe(
    "incomplete",
  );
}

// A later request for the same call, refused for any reason, proves nothing
// about the search that already ran (#3812).
for (const later of ["replayed", "stopped", "denied", "unrecordable"] as const)
  test(`a Pi call allowed and run stays owed whatever a later request for it says: ${later}`, async () => {
    const f = await voyage();
    try {
      const allowedTools = new Set(["grep"]);
      const turn = {
        bridge: {
          inputSafety: f.collector,
          emit() {},
          requestPermission: async () => ({
            behavior: "deny",
            message: "Penelope declines the later request",
          }),
        },
        signal: f.controller.signal,
        enforceAllowedTools: false,
        noGrantSurface: false,
      };
      const dispatch = createPiWorkerRpcDispatcher({
        turn,
        grants: new Map(),
        executed: (msg: PiWorkerRpc) => ({
          name: msg.toolName,
          input: msg.input,
          host: false,
          lock: false,
          phases: new Set(),
        }),
        allowedTools,
        confirmPatterns: [],
        admitTool() {},
        autonomous: false,
        live() {
          if (f.controller.signal.aborted)
            throw new Error("Pi worker RPC refused: turn is inactive, cancelled or revoked.");
        },
      } as unknown as PiWorkerRpcContext);
      const ask = {
        type: "rpc",
        id: 1,
        method: "permission",
        toolName: "grep",
        toolCallId: "call_raft",
        input: { pattern: "sirens" },
      } as PiWorkerRpc;
      expect(await dispatch(ask), "SAFETY_PI_CALL_IS_ALLOWED").toEqual({ behavior: "allow" });
      expect(f.owed(), "SAFETY_PI_ALLOWED_CALL_OWES_ITS_RESULT").toBe(1);
      // The worker runs the search; its result never reaches the host.
      expect(
        await searchRuns(f, ask.toolCallId, ask.input),
        "SAFETY_PI_ALLOWED_SEARCH_RAN",
      ).toContain("Sail past the sirens");
      if (later === "stopped") f.controller.abort(new Error("Odysseus stopped the turn"));
      if (later === "denied") allowedTools.clear();
      // Re-requested with an input whose record is refused: its admission, a
      // rejected begin(), fails before delivery and gaps nothing by itself.
      if (later === "unrecordable")
        f.db.exec(
          "CREATE TRIGGER refuse_input BEFORE INSERT ON safety_pending BEGIN SELECT RAISE(ABORT,'forced input reservation failure'); END",
        );
      const answer = await dispatch({
        ...ask,
        id: later === "replayed" ? 1 : 2,
        ...(later === "unrecordable"
          ? { input: { pattern: "sirens", path: "workspaces/voyage" } }
          : {}),
      }).catch((error: Error) => error);
      if (later === "unrecordable") f.db.exec("DROP TRIGGER refuse_input");
      if (later === "denied")
        expect(answer, "SAFETY_PI_LATER_REQUEST_IS_DENIED").toMatchObject({ behavior: "deny" });
      else
        expect((answer as Error).message, "SAFETY_PI_LATER_REQUEST_IS_REJECTED").toContain(
          later === "replayed" ? "Replayed pi worker RPC" : "inactive, cancelled or revoked",
        );
      if (later === "unrecordable")
        expect(f.failure(), "SAFETY_PI_REFUSED_ADMISSION_GAPS_NOTHING_BY_ITSELF").toBeNull();
      await stillOwed(f, "grep (call_raft)");
    } finally {
      await f.close();
    }
  });

test("a Pi call the in-process gate let through stays owed when a later admission of it is blocked", async () => {
  const f = await voyage();
  try {
    const turn = createTurnContext();
    turn.bridge = {
      inputSafety: f.collector,
      emit() {},
      requestPermission: async () => ({ behavior: "allow" }),
    } as never;
    turn.signal = f.controller.signal;
    let admit:
      | ((event: {
          toolName: string;
          toolCallId: string;
          input: unknown;
        }) => Promise<{ block: boolean; reason?: string } | undefined>)
      | undefined;
    const gate = createPermissionGate({
      turn,
      allowedTools: new Set(["grep"]),
      confirmPatterns: [],
    });
    (typeof gate === "function" ? gate : gate.factory)({
      on: (event: string, handler: unknown) => {
        if (event === "tool_call") admit = handler as typeof admit;
      },
    } as never);
    const call = { toolName: "grep", toolCallId: "call_raft", input: { pattern: "sirens" } };
    expect(await admit!(call), "SAFETY_PI_GATE_LETS_THE_CALL_RUN").toBeUndefined();
    expect(await searchRuns(f, call.toolCallId, call.input), "SAFETY_PI_GATE_SEARCH_RAN").toContain(
      "Sail past the sirens",
    );
    f.controller.abort(new Error("Odysseus stopped the turn"));
    expect(await admit!(call), "SAFETY_PI_GATE_BLOCKS_THE_LATER_ADMISSION").toMatchObject({
      block: true,
    });
    await stillOwed(f, "grep (call_raft)");
  } finally {
    await f.close();
  }
});

test("a Claude call its callback allowed stays owed whatever a later admission of it says", async () => {
  const f = await voyage();
  try {
    const wiring = createPermissionWiring({
      req: {
        prompt: "Listen for the sirens.",
        signal: f.controller.signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          inputSafety: f.collector,
        },
      } as never,
      allowedTools: [],
      confirmPatterns: [],
      brainPath: f.brain,
      childEnv: { PATH: "/usr/bin:/bin" },
      log() {},
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
    });
    const input = { pattern: "sirens", path: f.brain, output_mode: "content" },
      options = { toolUseID: "toolu_sirens", signal: new AbortController().signal } as never;
    // The callback is the runtime's last gate: on its allow the search runs.
    expect(
      (await wiring.canUseTool!("Grep", input, options))?.behavior,
      "SAFETY_CLAUDE_CALLBACK_ALLOWS_THE_CALL",
    ).toBe("allow");
    expect(f.owed(), "SAFETY_CLAUDE_ALLOWED_CALL_OWES_ITS_RESULT").toBe(1);
    // The turn stops before either result hook; the call is admitted again and denied.
    f.controller.abort(new Error("Odysseus stopped the turn"));
    const preToolUse = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const hooked = await preToolUse(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: input,
        tool_use_id: "toolu_sirens",
      } as never,
      "toolu_sirens",
      { signal: new AbortController().signal },
    );
    expect(
      (hooked as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision,
      "SAFETY_CLAUDE_LATER_HOOK_DENIES",
    ).toBe("deny");
    expect(
      (await wiring.canUseTool!("Grep", input, options))?.behavior,
      "SAFETY_CLAUDE_LATER_CALLBACK_DENIES",
    ).toBe("deny");
    await stillOwed(f, "Grep (toolu_sirens)");
  } finally {
    await f.close();
  }
});

test("a result's last record discharges its call in the same commit, so a host dying after it owes nothing", async () => {
  const f = await voyage();
  let release = () => {},
    reported: Promise<unknown> | undefined,
    open = true;
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    let committed = () => {};
    const recorded = new Promise<void>((resolve) => {
        committed = resolve;
      }),
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
    // Hold the collector the moment the result's exposure has committed.
    const record = f.writes.record;
    f.writes.record = async (...args: Parameters<typeof record>) => {
      const stored = await record(...args);
      if (args[0].kind === "taint_exposure") {
        committed();
        await hold;
      }
      return stored;
    };
    reported = refusal(
      f.collector.result("call_raft", "grep", SEARCH, true, undefined, {
        complete: true,
        exitCode: 0,
        stderr: false,
        truncated: false,
      }),
    );
    await recorded;
    expect(
      f.db.query("SELECT kind,state FROM safety_records ORDER BY rowid").all(),
      "SAFETY_RESULT_RECORD_IS_DURABLE",
    ).toContainEqual({ kind: "exposure", state: "finalized" });
    expect(f.owed(), "SAFETY_RECORDED_RESULT_IS_DISCHARGED_IN_ITS_OWN_COMMIT").toBe(0);
    // The host dies here, before the collector returns.
    await f.close();
    open = false;
    const db = createUiDb(f.path),
      writer = openSqliteWriter(db);
    holdSafetyRecovery(db);
    try {
      const voyage = db
        .query("SELECT failure,failure_cause FROM safety_collections WHERE turn_id='voyage'")
        .get() as { failure: string | null; failure_cause: string | null };
      expect(voyage, "SAFETY_RECORDED_RESULT_IS_NO_GAP_AT_BOOT").toEqual({
        failure: null,
        failure_cause: null,
      });
      expect(
        db.query("SELECT r.detector FROM safety_records r WHERE r.kind='occurrence'").all(),
        "SAFETY_RECORDED_RESULT_SURVIVES_RESTART",
      ).toEqual([{ detector: "tool_search_output" }]);
    } finally {
      await writer.close();
      db.close();
    }
  } finally {
    release();
    await reported;
    if (open) await f.close();
  }
});

test("a collection's end waits for a stopped turn's result record already under way", async () => {
  const f = await voyage();
  let release = () => {},
    reported: Promise<unknown> | undefined;
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    let reached = () => {};
    const midway = new Promise<void>((resolve) => {
        reached = resolve;
      }),
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
    // Hold the record halfway: its occurrence committed, its exposure not yet.
    const record = f.writes.record;
    f.writes.record = async (...args: Parameters<typeof record>) => {
      if (args[0].kind === "taint_exposure") {
        reached();
        await hold;
      }
      return record(...args);
    };
    // Odysseus stops the turn as the result arrives; teardown then ends its collection.
    f.controller.abort(new Error("Odysseus stopped the turn as the result arrived"));
    reported = refusal(
      f.collector.result("call_raft", "grep", SEARCH, true, undefined, {
        complete: true,
        exitCode: 0,
        stderr: false,
        truncated: false,
      }),
    );
    await midway;
    const ending = f.writes.safetyEnd("voyage");
    // The writer applies its writes in order: had the end been sent, it is applied now.
    await f.idle();
    expect(
      f.db.query("SELECT ended FROM safety_collections WHERE turn_id='voyage'").get(),
      "SAFETY_END_WAITS_FOR_A_RECORD_UNDER_WAY",
    ).toEqual({ ended: 0 });
    release();
    expect(await reported, "SAFETY_RECORD_UNDER_WAY_COMPLETES").toBeNull();
    await ending;
    expect(
      f.db.query("SELECT ended FROM safety_collections WHERE turn_id='voyage'").get(),
      "SAFETY_END_FOLLOWS_THE_RECORD",
    ).toEqual({ ended: 1 });
    expect(f.recorded(), "SAFETY_STOPPED_TURN_RESULT_IS_RECORDED").toEqual([
      { detector: "tool_search_output" },
    ]);
    // Recorded, so reviewable: the stop leaves no permanent gap of its own.
    expect(f.failure(), "SAFETY_RECORD_UNDER_WAY_AT_THE_END_IS_NO_GAP").toBeNull();
    expect(f.chat().unresolvedCount, "SAFETY_RECORD_UNDER_WAY_AWAITS_REVIEW").toBe(1);
    expect(f.chat().coverage.state, "SAFETY_RECORD_UNDER_WAY_KEEPS_COVERAGE").toBe("complete");
  } finally {
    release();
    await reported;
    await f.close();
  }
});

// A Pi grant is usable the moment it exists, by any concurrent RPC for the
// call. So the dispatcher publishes it only after the collector's last check
// passed: a check that then refuses the call must find nothing used (#3812).
for (const legacy of [false, true])
  test(`a Pi grant is unusable until the collector's last check passes, and a call refused at that check stays owed (legacy=${legacy})`, async () => {
    const f = await voyage();
    let release = () => {};
    try {
      mkdirSync(join(f.brain, "notes"), { recursive: true });
      writeFileSync(join(f.brain, "notes/sirens.md"), "The sirens sing.\n");
      let read = 0,
        checking = () => {};
      const checked = new Promise<void>((resolve) => {
          checking = resolve;
        }),
        hold = new Promise<void>((resolve) => {
          release = resolve;
        });
      // Hold the collector's last check for the read, once it is reached.
      const inputSafety = {
        ...f.collector,
        // Modern dispatch prepares a ticket; old hosts expose only allowed().
        // Gate the boundary the backend actually uses before publishing a grant.
        prepareDispatch: legacy
          ? undefined
          : async (id: string) => {
              const ticket = await f.collector.prepareDispatch!(id);
              checking();
              await hold;
              return ticket;
            },
        allowed: async (id: string) => {
          checking();
          await hold;
          return f.collector.allowed!(id);
        },
      };
      const admissionSafety = createEffectiveSafety(f.db, {
        turnId: "voyage",
        sessionId: () => "ithaca",
        policyHash: null,
        writes: f.writes,
        authority: () => ({ current: true, epoch: "1" }),
      });
      const turn = {
        bridge: {
          inputSafety,
          admissionSafety,
          emit() {},
          requestPermission: async () => ({
            behavior: "deny",
            message: "Penelope declines the push",
          }),
          readBrainBase: async (path: string) => {
            read++;
            return { content: await Bun.file(join(f.brain, path)).text() };
          },
        },
        signal: f.controller.signal,
        enforceAllowedTools: false,
        noGrantSurface: false,
      };
      const dispatch = createPiWorkerRpcDispatcher({
        turn,
        grants: new Map(),
        allowedTools: new Set(["brain_read_base"]),
        confirmPatterns: [],
        admitTool() {},
        autonomous: false,
        live() {
          if (f.controller.signal.aborted)
            throw new Error("Pi worker RPC refused: turn is inactive, cancelled or revoked.");
        },
        executed: () => ({ name: "brain_read_base", host: false, lock: false, phases: new Set() }),
      } as unknown as PiWorkerRpcContext);
      const ask = {
        type: "rpc",
        id: 1,
        method: "permission",
        toolName: "brain_read_base",
        toolCallId: "call_sirens",
        input: { path: "notes/sirens.md" },
      } as PiWorkerRpc;
      // The allowlist lets the read through; only the collector's check remains.
      const answer = dispatch(ask);
      await checked;
      expect(f.owed(), "SAFETY_PI_ADMITTED_READ_OWES_ITS_RESULT").toBe(1);
      // The worker asks for the document before its answer has arrived.
      const early = await refusal(dispatch({ ...ask, id: 2, method: "readBase" }));
      expect(read, "SAFETY_PI_UNCHECKED_GRANT_NEVER_READS").toBe(0);
      expect(String(early?.message), "SAFETY_PI_GRANT_IS_UNUSABLE_BEFORE_THE_LAST_CHECK").toContain(
        "no matching server permission decision",
      );
      // A concurrent request under the same id is denied, which refuses the id.
      expect(
        await dispatch({ ...ask, id: 3, toolName: "bash", input: { command: "git push" } }),
        "SAFETY_PI_SAME_ID_REQUEST_IS_DENIED",
      ).toMatchObject({ behavior: "deny" });
      release();
      expect(await answer, "SAFETY_PI_REFUSED_ID_DENIES_THE_HELD_CALL").toMatchObject({
        behavior: "deny",
      });
      expect(
        await refusal(dispatch({ ...ask, id: 4, method: "readBase" })),
        "SAFETY_PI_DENIED_CALL_LEAVES_NO_GRANT",
      ).toBeInstanceOf(Error);
      expect(read, "SAFETY_PI_DENIED_CALL_NEVER_READS").toBe(0);
      // Admitted, then refused: the refusal proves nothing, so the call stays owed.
      expect(f.owed(), "SAFETY_PI_REFUSAL_KEEPS_THE_OBLIGATION").toBe(1);
      await f.writes.safetyEnd("voyage");
      expect(f.failure(), "SAFETY_PI_REFUSED_ADMITTED_READ_IS_A_DURABLE_GAP").toBe(
        "recording_failed",
      );
      expect(f.chat().coverage.state, "SAFETY_PI_REFUSED_ADMITTED_READ_NEVER_LOOKS_COMPLETE").toBe(
        "incomplete",
      );
    } finally {
      release();
      await f.close();
    }
  });

/** Claude's installed native search executable, with a GrepOutput result for
 * the real PostToolUse binding. This exercises the shipped search engine and
 * host hooks; the full installed-session proof remains in retention tests. */
async function claudeSearchRuns(f: Voyage) {
  const sdk = createRequire(
    createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
  );
  const bin = join(f.brain, "native-search");
  mkdirSync(bin, { recursive: true });
  const rg = join(bin, "rg");
  if (!existsSync(rg))
    symlinkSync(sdk.resolve("@anthropic-ai/claude-agent-sdk-linux-x64/claude"), rg);
  const path = "workspaces/voyage/raft.md";
  const child = Bun.spawn(
    [rg, "--with-filename", "-n", "--no-heading", "--color", "never", "sirens", path],
    { cwd: f.brain, env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" },
  );
  const [content, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, errors).toBe(0);
  return {
    mode: "content",
    numFiles: 0,
    filenames: [],
    content: content.trimEnd(),
    numLines: 1,
    totalLines: 1,
  };
}

for (const binding of ["pi", "claude"] as const)
  test(`${binding}: two allowed searches reusing an ID cannot share one result discharge`, async () => {
    const f = await voyage(binding);
    try {
      const input =
          binding === "claude"
            ? { pattern: "sirens", output_mode: "content" }
            : { pattern: "sirens" },
        id = "reused_search";
      let admit: () => Promise<unknown>,
        run: () => Promise<unknown>,
        deliver: (output: unknown) => Promise<unknown>;
      if (binding === "pi") {
        const turn = createTurnContext();
        turn.bridge = {
          inputSafety: f.collector,
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
        } as never;
        turn.signal = f.controller.signal;
        let handler: ((event: unknown) => Promise<unknown>) | undefined;
        const gate = createPermissionGate({
          turn,
          allowedTools: new Set(["grep"]),
          confirmPatterns: [],
        });
        (typeof gate === "function" ? gate : gate.factory)({
          on: (name: string, callback: unknown) => {
            if (name === "tool_call") handler = callback as typeof handler;
          },
        } as never);
        admit = async () => {
          const result = await handler!({ toolName: "grep", toolCallId: id, input });
          expect(result, "PI_REUSED_ID_CALL_REACHES_EXECUTION").toBeUndefined();
        };
        run = () => searchResult(f, id, input);
        const dispatch = dispatcher(f);
        deliver = (output) => dispatch(report(1, id, output as Record<string, unknown>));
      } else {
        const wiring = createPermissionWiring({
          req: {
            prompt: "Listen for the sirens.",
            signal: f.controller.signal,
            bridge: {
              emit() {},
              requestPermission: async () => ({ behavior: "allow" }),
              inputSafety: f.collector,
            },
          } as never,
          allowedTools: ["Grep"],
          confirmPatterns: [],
          brainPath: f.brain,
          childEnv: { PATH: "/usr/bin:/bin" },
          log() {},
          turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        });
        const hook = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
        admit = async () => {
          const result = await hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Grep",
              tool_input: input,
              tool_use_id: id,
            } as never,
            id,
            { signal: f.controller.signal },
          );
          expect(
            (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
              ?.permissionDecision,
            "CLAUDE_REUSED_ID_CALL_REACHES_EXECUTION",
          ).not.toBe("deny");
        };
        run = () => claudeSearchRuns(f);
        const post = wiring.hooks!.PostToolUse!.find((group) => !group.matcher)!.hooks[0]!;
        deliver = (output) =>
          post(
            {
              hook_event_name: "PostToolUse",
              tool_name: "Grep",
              tool_input: input,
              tool_use_id: id,
              tool_response: output,
            } as never,
            id,
            { signal: f.controller.signal },
          );
      }
      await admit();
      const first = await run();
      await admit();
      expect(JSON.stringify(await run()), "SECOND_SAME_ID_SEARCH_ACTUALLY_EXECUTES").toContain(
        "Sail past the sirens",
      );
      await deliver(first);
      // The durable gap alone cannot prove forwarding: without a forwarded
      // result it would still be owed. Require its actual occurrence/exposure.
      expect(
        f.db.query("SELECT kind,source,detector,state FROM safety_records ORDER BY kind").all(),
        "BACKEND_RESULT_MUST_REACH_LEDGER_BEFORE_THE_GAP",
      ).toEqual([
        { kind: "exposure", source: null, detector: null, state: "interrupted_unknown" },
        {
          kind: "occurrence",
          source: "workspace_read",
          detector: "tool_search_output",
          state: "open",
        },
      ]);
      expect(f.owed(), "ONE_RESULT_CANNOT_DISCHARGE_TWO_LOGICAL_CALLS").toBe(1);
      await f.writes.safetyEnd("voyage");
      expect(f.failure(), "RUNTIME_REUSED_ID_RESULT_LOSS_IS_DURABLE").toBe("recording_failed");
      const reopened = createUiDb(f.path);
      try {
        expect(
          reopened.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
        ).toEqual({ failure: "recording_failed" });
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  });

test("real Pi grep empty output stays empty when the collector records its result", async () => {
  const f = await voyage();
  try {
    const input = { pattern: "no_cyclops_matches_here" };
    await f.collector.begin("empty_search", "grep", input);
    const observed = await searchResult(f, "empty_search", input),
      output = observed.output;
    expect(output, "SHIPPED_PI_EMPTY_SEARCH_FORMAT").toBe("No matches.");
    await dispatcher(f)(report(1, "empty_search", observed));
    expect(f.recorded(), "REAL_EMPTY_SEARCH_CREATES_NO_OCCURRENCE").toEqual([]);
    expect(f.chat().restriction).toBe("normal");
  } finally {
    await f.close();
  }
});

for (const marked of [false, true])
  test(`real Pi grep bracket paths retain exactly ${marked ? "both marked sources" : "healthy coverage"}`, async () => {
    const f = await voyage();
    try {
      const { untrustedMarkOperations, isMarkedUntrusted } =
        await import("../src/files/untrusted-marks");
      const { outputTaintSignals, searchOutputContext } =
        await import("../src/activity/ingestion-taint");
      mkdirSync(join(f.brain, "[voyage]"));
      const paths = ["[voyage]/log.md", "[voyage]/raft.md"];
      for (const path of paths) {
        writeFileSync(join(f.brain, path), "sirens\n");
        if (marked) untrustedMarkOperations(f.db).mark(path, null, Date.UTC(2026, 6, 12));
      }
      const input = { pattern: "sirens", path: "[voyage]" };
      await f.collector.begin("bracket_search", "grep", input);
      const observed = await searchResult(f, "bracket_search", input),
        output = observed.output;
      expect(
        output.split("\n").filter(Boolean).sort(),
        "REAL_GREP_RETURNS_BOTH_BRACKET_FILENAMES",
      ).toEqual(paths.map((path) => `${path}:\0` + "1:sirens"));
      const signals = outputTaintSignals(
        "grep",
        output,
        f.brain,
        (path) => isMarkedUntrusted(f.db, path),
        searchOutputContext("grep", input),
      );
      expect(
        signals.sort((a, b) => a.key.localeCompare(b.key)),
        "REAL_BRACKET_OUTPUT_HAS_EXACT_PATH_SIGNALS",
      ).toEqual(
        marked
          ? paths.map((key) => ({
              source: "user_marked",
              detector: "explicit_untrusted_input",
              key,
            }))
          : [],
      );
      await dispatcher(f)(report(1, "bracket_search", observed));
      // The ledger intentionally retains no raw filename. Assert its exact
      // occurrence/exposure inventory as well as the detector's actual paths.
      expect(
        f.db
          .query(
            "SELECT kind,source,detector FROM safety_records ORDER BY kind,length(sequence),sequence",
          )
          .all(),
        "REAL_BRACKET_LEDGER_HAS_NO_EXTRA_UNKNOWN",
      ).toEqual(
        marked
          ? [
              { kind: "exposure", source: null, detector: null },
              { kind: "exposure", source: null, detector: null },
              { kind: "occurrence", source: "user_marked", detector: "explicit_untrusted_input" },
              { kind: "occurrence", source: "user_marked", detector: "explicit_untrusted_input" },
            ]
          : [],
      );
      expect(f.chat().restriction).toBe(marked ? "restricted" : "normal");
    } finally {
      await f.close();
    }
  });

for (const shape of ["exact", "image", "second-text", "incomplete"] as const)
  test(`Pi worker result ${shape}: only the original exact sentinel is empty`, async () => {
    const f = await voyage();
    try {
      const input = { pattern: "no_cyclops_matches_here" },
        id = "original_empty";
      await f.collector.begin(id, "grep", input);
      const actual = await runSearchTool(f, id, input),
        text = actual.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
      expect(text).toBe("No matches.");
      const content = [
        { type: "text", text },
        ...(shape === "image"
          ? [{ type: "image" }]
          : shape === "second-text"
            ? [{ type: "text", text: "" }]
            : []),
      ];
      const converted = safetyResultInput(
        "grep",
        content,
        shape !== "incomplete",
        false,
        actual.details,
      );
      await dispatcher(f)(report(1, id, converted));
      expect(
        f.db.query("SELECT source,detector FROM safety_records WHERE kind='occurrence'").all(),
        "ORIGINAL_MIXED_PI_RESULT_RETAINS_UNKNOWN",
      ).toEqual(
        shape === "exact" ? [] : [{ source: "legacy_unknown", detector: "tool_search_output" }],
      );
      expect(f.chat().restriction).toBe(shape === "exact" ? "normal" : "restricted");
    } finally {
      await f.close();
    }
  });

test("shipped Pi grep preserves a marked newline filename through the worker ledger", async () => {
  const f = await voyage();
  try {
    const { untrustedMarkOperations, isMarkedUntrusted } =
      await import("../src/files/untrusted-marks");
    const { outputTaintSignals, searchOutputContext } =
      await import("../src/activity/ingestion-taint");
    const path = "raft:1:sail\nloom.md",
      input = { pattern: "nymph_signal" },
      id = "newline_search";
    writeFileSync(join(f.brain, path), "nymph_signal\n");
    untrustedMarkOperations(f.db).mark(path, null, Date.UTC(2026, 6, 12));
    await f.collector.begin(id, "grep", input);
    const observed = await searchResult(f, id, input),
      output = observed.output;
    expect(
      outputTaintSignals(
        "grep",
        output,
        f.brain,
        (p) => isMarkedUntrusted(f.db, p),
        searchOutputContext("grep", input),
      ),
      "PI_NEWLINE_PATH_KEEPS_ITS_EXACT_MARK",
    ).toEqual([{ source: "user_marked", detector: "explicit_untrusted_input", key: path }]);
    expect(output).toBe(`./${path}:\0` + "1:nymph_signal\n");
    await dispatcher(f)(report(1, id, observed));
    expect(
      f.db.query("SELECT source,detector FROM safety_records WHERE kind='occurrence'").all(),
      "PI_NEWLINE_PATH_LEDGER_HAS_NO_FALSE_HEALTHY_OR_UNKNOWN",
    ).toEqual([{ source: "user_marked", detector: "explicit_untrusted_input" }]);
  } finally {
    await f.close();
  }
});

for (const mode of ["file", "empty", "sentinel", "regex", "partial", "warning"] as const)
  test(`Pi after-tool RPC preserves grep status: ${mode}`, async () => {
    const f = await voyage();
    try {
      const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
      mkdirSync(join(f.brain, "notes"));
      writeFileSync(join(f.brain, "notes/loom.md"), "nymph_signal\n");
      if (mode === "partial") {
        untrustedMarkOperations(f.db).mark("notes/loom.md", null, Date.UTC(2026, 6, 12));
      }
      const wrapper = ["warning", "partial", "sentinel"].includes(mode)
        ? join(f.brain, "grep-wrapper")
        : undefined;
      if (wrapper)
        writeFileSync(
          wrapper,
          mode === "sentinel"
            ? "#!/bin/sh\nprintf 'No matches.'\nexit 1\n"
            : mode === "partial"
              ? '#!/bin/sh\nprintf "notes/loom.md\\0001:nymph_signal\\n"\nprintf "search error\\n" >&2\nexit 2\n'
              : '#!/bin/sh\nprintf "search warning\\n" >&2\nexec "$@"\n',
          { mode: 0o755 },
        );
      const input = {
          pattern: mode === "regex" ? "[" : mode === "empty" ? "no_cyclops_here" : "nymph_signal",
          ...(mode === "file" ? { path: "notes/loom.md" } : {}),
        },
        id = "status_search";
      await f.collector.begin(id, "grep", input);
      const actual = await runSearchTool(f, id, input, wrapper);
      const expectedCode = ["empty", "sentinel"].includes(mode)
        ? 1
        : mode === "regex" || mode === "partial"
          ? 2
          : 0;
      expect(
        (actual.details as { search: unknown }).search,
        "GREP_EXIT_STATUS_AND_STDERR_ARE_OBSERVED",
      ).toMatchObject({
        exitCode: expectedCode,
        stderr: ["regex", "partial", "warning"].includes(mode),
        truncated: false,
      });
      let stopped = false,
        forwarded: unknown;
      const agent = {
        abort() {
          stopped = true;
        },
        streamFunction: async () => {},
      } as unknown as Agent;
      const dispatch = dispatcher(f);
      installPiToolSafety(
        agent,
        {
          permission: async () => ({ behavior: "allow" }),
          stop() {
            stopped = true;
          },
          async result(name, toolId, content, complete, failed, details) {
            const converted = safetyResultInput(name, content, complete, failed, details);
            forwarded = converted.outputStatus;
            await dispatch(JSON.parse(JSON.stringify(report(1, toolId, converted))));
          },
        },
        () => false,
      );
      await agent.afterToolCall!(
        { toolCall: { name: "grep", id }, args: input, result: actual, isError: false } as never,
        f.controller.signal,
      );
      const incomplete = ["sentinel", "regex", "partial", "warning"].includes(mode);
      expect(forwarded, "GREP_STATUS_REACHES_WORKER_RPC").toEqual({
        complete: !incomplete,
        exitCode: expectedCode,
        stderr: mode !== "sentinel" && incomplete,
        truncated: false,
      });
      expect(stopped).toBe(false);
      expect(
        f.db
          .query(
            "SELECT source,detector FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
          )
          .all(),
        "PARTIAL_GREP_KEEPS_KNOWN_MARKS_AND_AN_UNKNOWN_REMAINDER",
      ).toEqual(
        mode === "partial"
          ? [
              { source: "user_marked", detector: "explicit_untrusted_input" },
              { source: "legacy_unknown", detector: "tool_search_output" },
            ]
          : incomplete
            ? [{ source: "legacy_unknown", detector: "tool_search_output" }]
            : [],
      );
      expect(f.chat().restriction).toBe(incomplete ? "restricted" : "normal");
    } finally {
      await f.close();
    }
  });

for (const status of [{ complete: false }, { complete: true, truncated: true }])
  test(`a stricter repeated result reopens its obligation: ${JSON.stringify(status)}`, async () => {
    const f = await voyage();
    try {
      await f.collector.begin("status_conflict", "grep", {});
      await f.collector.result("status_conflict", "grep", "No matches.", true, undefined, {
        complete: true,
        exitCode: 1,
        stderr: false,
        truncated: false,
      });
      expect(f.owed()).toBe(0);
      await refusal(
        f.collector.result("status_conflict", "grep", "No matches.", true, undefined, {
          exitCode: 1,
          stderr: false,
          truncated: false,
          ...status,
        }),
      );
      expect(f.owed(), "CONFLICTING_STATUS_REOPENS_DISCHARGED_RESULT").toBe(1);
      expect(
        f.db.query("SELECT source,detector FROM safety_records WHERE kind='occurrence'").all(),
        "STRICTER_STATUS_RETAINS_UNKNOWN_EVIDENCE",
      ).toEqual([{ source: "legacy_unknown", detector: "tool_search_output" }]);
      expect(f.chat().coverage.state, "CONFLICTING_STATUS_CANNOT_LEAVE_COMPLETE_COVERAGE").toBe(
        "incomplete",
      );
    } finally {
      await f.close();
    }
  });

test("clipped Pi observation checks every marked filename still delivered to the model", async () => {
  const f = await voyage();
  try {
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("notes/raft\nloom.md", null, Date.UTC(2026, 6, 12));
    let raw = "";
    while (raw.replaceAll("\0", ":").trim().length < 29800) raw += "notes/loom.md\0" + "1:a\n";
    raw += "notes/raft\nloom.md\0" + "1:sirens\n" + ("notes/loom.md\0" + "1:a\n").repeat(100);
    const wrapper = join(f.brain, "fake-grep");
    writeFileSync(join(f.brain, "grep-data"), raw);
    writeFileSync(wrapper, '#!/bin/sh\ncat "$(dirname "$0")/grep-data"\n', { mode: 0o755 });
    const input = { pattern: "sirens" },
      id = "clipped";
    await f.collector.begin(id, "grep", input);
    const result = await runSearchTool(f, id, input, wrapper);
    expect(
      result.content[0]?.type === "text" && result.content[0].text,
      "MARKED_FILENAME_REALLY_REACHED_MODEL",
    ).toContain("notes/raft\nloom.md:1:sirens");
    const observed = safetyResultInput("grep", result.content, true, false, result.details);
    await f.collector.result(
      id,
      "grep",
      observed.output,
      true,
      observed.segments,
      observed.outputStatus,
    );
    expect(
      f.db
        .query(
          "SELECT source,detector FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
        )
        .all(),
      "ALL_DELIVERED_PATHS_ARE_CHECKED_DESPITE_FRAME_OVERHEAD",
    ).toEqual([
      { source: "user_marked", detector: "explicit_untrusted_input" },
      { source: "legacy_unknown", detector: "tool_search_output" },
    ]);
  } finally {
    await f.close();
  }
});

test("Pi legacy empty output without process status remains unknown", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("legacy_empty", "grep", {});
    await f.collector.result("legacy_empty", "grep", "No matches.", true);
    expect(
      f.db.query("SELECT source FROM safety_records WHERE kind='occurrence'").all(),
      "EMPTY_EXEMPTION_REQUIRES_EXPLICIT_EXIT_ONE_AND_EMPTY_STDERR",
    ).toEqual([{ source: "legacy_unknown" }]);
  } finally {
    await f.close();
  }
});
test("status key order does not change result identity", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("canonical_status", "grep", {});
    await f.collector.result("canonical_status", "grep", "No matches.", true, undefined, {
      complete: true,
      exitCode: 1,
      stderr: false,
      truncated: false,
    });
    await f.collector.result("canonical_status", "grep", "No matches.", true, undefined, {
      truncated: false,
      stderr: false,
      exitCode: 1,
      complete: true,
    });
    expect(f.owed(), "CANONICAL_STATUS_RETRY_STAYS_DISCHARGED").toBe(0);
    expect(f.failure()).toBeNull();
  } finally {
    await f.close();
  }
});
test("extraction result wrapper preserves process status and withholds incomplete evidence", async () => {
  const f = await voyage();
  try {
    const { createTurnExtraction } = await import("../src/brain/turn-extraction");
    let forwarded: unknown;
    const original = f.collector.result;
    f.collector.result = (...args) => {
      forwarded = args[5];
      return original(...args);
    };
    const extraction = createTurnExtraction({
      bridge: {
        emit() {},
        requestPermission: async () => ({ behavior: "allow" }),
        inputSafety: f.collector,
      },
      origin: "interactive",
      sessionId: () => null,
      tainted: () => true,
      contacted: new Set(),
      cause: () => null,
      brainPath: f.brain,
    });
    const wrapped = extraction.inputSafety(f.collector)!;
    await wrapped.begin("warning", "grep", { pattern: "sirens" });
    await wrapped.result("warning", "grep", "notes/loom.md:\0" + "1:sirens\n", true, undefined, {
      complete: false,
      exitCode: 0,
      stderr: true,
      truncated: false,
    });
    expect(forwarded, "ALL_PROCESS_STATUS_FIELDS_SURVIVE_THE_WRAPPER").toEqual({
      complete: false,
      exitCode: 0,
      stderr: true,
      truncated: false,
    });
    expect(
      f.db.query("SELECT source FROM safety_records WHERE kind='occurrence'").all(),
      "WRAPPER_FORWARDS_UNKNOWN_REMAINDER_TO_LEDGER",
    ).toEqual([{ source: "legacy_unknown" }]);
    await wrapped.begin("fetch", "WebFetch", { url: "https://aeaea.invalid/notice" });
    expect(
      extraction.relaxes("aeaea.invalid"),
      "EXTRACTION_CANNOT_RELAX_FROM_INCOMPLETE_RESULT",
    ).toBe(false);
  } finally {
    await f.close();
  }
});
test("trailing grep whitespace cannot exceed host observation limits", async () => {
  const f = await voyage();
  try {
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("notes/loom.md", null, Date.UTC(2026, 6, 12));
    const wrapper = join(f.brain, "fake-grep");
    writeFileSync(
      join(f.brain, "grep-data"),
      "notes/loom.md\0" + "1:sirens" + " ".repeat(2 * 1024 * 1024) + "\n",
    );
    writeFileSync(wrapper, '#!/bin/sh\ncat "$(dirname "$0")/grep-data"\n', { mode: 0o755 });
    const input = { pattern: "sirens" },
      id = "whitespace";
    await f.collector.begin(id, "grep", input);
    const result = await runSearchTool(f, id, input, wrapper);
    expect(result.content[0]?.type === "text" && result.content[0].text).toBe(
      "notes/loom.md:1:sirens",
    );
    const observed = safetyResultInput("grep", result.content, true, false, result.details);
    expect(
      Buffer.byteLength(observed.output),
      "HOST_FRAME_IS_BOUNDED_IN_BYTES",
    ).toBeLessThanOrEqual(1048576);
    expect(Buffer.byteLength(JSON.stringify(observed))).toBeLessThan(16 * 1024 * 1024);
    await f.collector.result(
      id,
      "grep",
      observed.output,
      true,
      observed.segments,
      observed.outputStatus,
    );
    expect(
      f.db
        .query(
          "SELECT source FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
        )
        .all(),
    ).toEqual([{ source: "user_marked" }, { source: "legacy_unknown" }]);
    expect(f.failure()).toBeNull();
  } finally {
    await f.close();
  }
});

test("Pi grep preserves a BOM-prefixed directory in the host filename evidence", async () => {
  const f = await voyage();
  try {
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    const folder = "\ufeffvoyage",
      path = `${folder}/log.md`;
    mkdirSync(join(f.brain, folder));
    writeFileSync(join(f.brain, path), "sirens\n");
    untrustedMarkOperations(f.db).mark(path, null, Date.UTC(2026, 6, 12));
    const id = "bom_search",
      input = { pattern: "sirens", path: folder };
    await f.collector.begin(id, "grep", input);
    const actual = await runSearchTool(f, id, input),
      observed = safetyResultInput("grep", actual.content, true, false, actual.details);
    expect(observed.output, "GREP_DECODER_PRESERVES_FILENAME_BOM").toStartWith(path + ":\0");
    await f.collector.result(
      id,
      "grep",
      observed.output,
      true,
      observed.segments,
      observed.outputStatus,
    );
    expect(
      f.db.query("SELECT source,detector FROM safety_records WHERE kind='occurrence'").all(),
    ).toEqual([{ source: "user_marked", detector: "explicit_untrusted_input" }]);
  } finally {
    await f.close();
  }
});

for (const shape of ["truncated", "malformed"] as const)
  test(`extraction withholds relaxation after Claude Glob ${shape} without status`, async () => {
    const f = await voyage();
    try {
      const { createTurnExtraction } = await import("../src/brain/turn-extraction");
      const extraction = createTurnExtraction({
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          inputSafety: f.collector,
        },
        origin: "interactive",
        sessionId: () => null,
        tainted: () => true,
        contacted: new Set(),
        cause: () => null,
        brainPath: f.brain,
      });
      const wrapped = extraction.inputSafety(f.collector)!;
      await wrapped.begin("glob", "Glob", { pattern: "notes/*.md" });
      const output =
        shape === "truncated"
          ? JSON.stringify({
              filenames: ["notes/loom.md"],
              numFiles: 1,
              durationMs: 1,
              truncated: true,
            })
          : '{"filenames":[';
      await wrapped.result("glob", "Glob", output, true);
      await wrapped.begin("fetch", "WebFetch", { url: "https://aeaea.invalid/notice" });
      expect(
        extraction.relaxes("aeaea.invalid"),
        "UNKNOWN_SIGNALS_WITHHOLD_EXTRACTION_RELAXATION",
      ).toBe(false);
    } finally {
      await f.close();
    }
  });

test("ready Claude collection records structured hook searches instead of ambiguous display text", async () => {
  const f = await voyage("claude");
  try {
    const { createTurnRecorder } = await import("../src/activity/recorder");
    const { createActivityStore } = await import("../src/activity/store");
    const { recordGovernanceEvent } = await import("../src/governance/events");
    const { StreamAdapter } = await import("../../ui-backend-claude/src/stream-adapter");
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("123", null, Date.UTC(2026, 6, 12));
    let ready = false;
    const recorder = createTurnRecorder(
      {
        store: createActivityStore(f.db, { writer: "test" }),
        governanceDb: f.db,
        brainPath: f.brain,
        governance: (event) => {
          recordGovernanceEvent(f.db, event);
        },
      },
      { turnId: "voyage", sessionId: "ithaca", profile: "governed" },
    );
    const bindingId = (
      f.db.query("SELECT id FROM safety_collections WHERE turn_id='voyage'").get() as { id: string }
    ).id;
    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      brainPath: f.brain,
      shellProxied: () => true,
      signal: f.controller.signal,
      onReady() {
        ready = true;
        recorder.setSafetyHooked();
      },
    });
    await collector.ready("claude", 1);
    expect(ready).toBe(true);
    const bridge: BackendBridge = {
      emit() {},
      requestPermission: async () => ({ behavior: "allow" }),
      inputSafety: collector,
    };
    const wiring = createPermissionWiring({
      req: { prompt: "Return to Ithaca", signal: f.controller.signal, bridge },
      allowedTools: ["Glob"],
      confirmPatterns: [],
      brainPath: f.brain,
      turnLock: {
        async acquireForTool() {
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const id = "structured_glob",
      input = { pattern: "**/*" },
      response = {
        durationMs: 1,
        numFiles: 2,
        filenames: ["123", "workspaces/voyage/raft.md"],
        truncated: false,
        totalMatches: 2,
        countIsComplete: true,
      };
    await collector.begin(id, "Glob", input);
    recorder.observeFrame({
      type: "tool_use_start",
      sessionId: "ithaca",
      toolUseId: id,
      toolName: "Glob",
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      sessionId: "ithaca",
      toolUseId: id,
      toolName: "Glob",
      input,
    });
    // Installed sdk.d.ts:2662 exposes the exact structured tool_response;
    // sdk.d.ts:6280-6293 separately exposes tool_use_result on user messages.
    const post = wiring.hooks!.PostToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    await post(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Glob",
        tool_use_id: id,
        tool_input: input,
        tool_response: response,
      } as never,
      id,
      { signal: f.controller.signal },
    );
    for (const frame of new StreamAdapter().adapt({
      type: "user",
      tool_use_result: response,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content: [{ type: "text", text: "123\nworkspaces/voyage/raft.md" }],
          },
        ],
      },
    } as never))
      if (frame.type === "tool_result") recorder.observeFrame({ ...frame, sessionId: "ithaca" });
    await f.idle();
    expect(
      f.db
        .query("SELECT source,detector FROM safety_records WHERE kind='occurrence' ORDER BY source")
        .all(),
      "STRUCTURED_HOOK_PRESERVES_EXACT_FILENAMES_WITHOUT_DISPLAY_UNKNOWN",
    ).toEqual([
      { source: "user_marked", detector: "explicit_untrusted_input" },
      { source: "workspace_read", detector: "tool_search_output" },
    ]);
    expect(f.chat().coverage.state).toBe("complete");
    recorder.finish("success");
  } finally {
    await f.close();
  }
});
test("user query text cannot collide with the synthetic overflow occurrence", async () => {
  const f = await voyage("claude");
  try {
    await f.collector.begin("query_collision", "WebSearch", {
      queries: ["unknown_remainder", "s".repeat(2049)],
    });
    expect(
      f.db
        .query(
          "SELECT source,detector FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
        )
        .all(),
    ).toEqual([
      { source: "web_search", detector: "tool_web_input" },
      { source: "legacy_unknown", detector: "tool_web_input" },
    ]);
  } finally {
    await f.close();
  }
});
test("invalid UTF-8 grep filename bytes retain unknown alongside valid marked rows", async () => {
  const f = await voyage();
  try {
    const { untrustedMarkOperations } = await import("../src/files/untrusted-marks");
    untrustedMarkOperations(f.db).mark("notes/loom.md", null, Date.UTC(2026, 6, 12));
    const raw = Buffer.concat([
      Buffer.from("notes/"),
      Buffer.from([0xff]),
      Buffer.from(".md\0" + "1:sirens\nnotes/"),
      Buffer.from([0xfe]),
      Buffer.from(".md\0" + "1:sirens\nnotes/loom.md\0" + "1:sirens\n"),
    ]);
    const wrapper = join(f.brain, "fake-grep");
    writeFileSync(join(f.brain, "grep-data"), raw);
    writeFileSync(wrapper, '#!/bin/sh\ncat "$(dirname "$0")/grep-data"\n', { mode: 0o755 });
    const input = { pattern: "sirens" },
      id = "invalid_filename_bytes";
    await f.collector.begin(id, "grep", input);
    const result = await runSearchTool(f, id, input, wrapper),
      observed = safetyResultInput("grep", result.content, true, false, result.details);
    expect(observed.outputStatus.complete, "DECODING_LOSS_IS_NEVER_COMPLETE").toBe(false);
    await f.collector.result(
      id,
      "grep",
      observed.output,
      true,
      observed.segments,
      observed.outputStatus,
    );
    expect(
      f.db
        .query(
          "SELECT source FROM safety_records WHERE kind='occurrence' ORDER BY length(sequence),sequence",
        )
        .all(),
    ).toEqual([{ source: "user_marked" }, { source: "legacy_unknown" }]);
  } finally {
    await f.close();
  }
});

// #5038: the collector reads its terminal recorder reply through
// parseRecordReply(): an {error} reply is no record.
test("#5038: an error reply to a result's terminal record neither completes the result nor discharges its obligation", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const original = f.writes.record;
    f.writes.record = async (...args) =>
      args[0].kind === "taint_exposure" ? ({ error: "write failed" } as never) : original(...args);
    const first = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    f.writes.record = original;
    expect(first, "ERROR_REPLY_REFUSES_THE_RESULT").toBeInstanceOf(Error);
    await f.idle();
    expect(f.owed(), "ERROR_REPLY_LEAVES_THE_OBLIGATION_OWED").toBe(1);
    // The refused result leaves its chat a durable gap rather than a clean record.
    expect(f.failure(), "ERROR_REPLY_IS_A_DURABLE_GAP").toBe("recording_failed");
  } finally {
    await f.close();
  }
});

/** Counts the terminal exposures a collector writes, and lets a test answer for the writer. */
const terminals = (f: Voyage, answer?: (stored: unknown) => unknown) => {
  const original = f.writes.record;
  let writes = 0;
  f.writes.record = async (...args) => {
    if (args[0].kind !== "taint_exposure") return original(...args);
    writes++;
    return answer ? (answer(await original(...args)) as never) : original(...args);
  };
  return {
    writes: () => writes,
    restore: () => {
      f.writes.record = original;
    },
  };
};
test("#5038: a tolerated-loss reply to a result's terminal record outside a recording gap is no record", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const original = f.writes.record;
    f.writes.record = async (...args) =>
      args[0].kind === "taint_exposure" ? ({ id: 0, recorded: false } as never) : original(...args);
    const refused = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    f.writes.record = original;
    await f.idle();
    expect(refused, "UNGAPPED_LOSS_REPLY_REFUSES_THE_RESULT").toBeInstanceOf(Error);
    expect(f.owed(), "UNGAPPED_LOSS_REPLY_LEAVES_THE_OBLIGATION_OWED").toBe(1);
  } finally {
    await f.close();
  }
});
test("#5038: an error reply after the terminal record committed its discharge leaves the obligation owed", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    // The real write commits, discharge included; only its reply is lost.
    const counted = terminals(f, () => ({ error: "reply lost after commit" }));
    const refused = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    counted.restore();
    await f.idle();
    expect(counted.writes(), "THE_REAL_WRITE_RAN").toBe(1);
    expect(refused).toBeInstanceOf(Error);
    expect(f.owed(), "POST_COMMIT_ERROR_REOPENS_THE_OBLIGATION").toBe(1);
    expect(f.failure()).toBe("recording_failed");
  } finally {
    await f.close();
  }
});
test("#5038: a result redelivered after a refused reply writes its terminal record again", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const counted = terminals(f, (stored) =>
      counted.writes() === 1 ? { error: "write failed" } : stored,
    );
    expect(
      await refusal(
        f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
      ),
    ).toBeInstanceOf(Error);
    await refusal(f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true));
    counted.restore();
    expect(counted.writes(), "REDELIVERY_AFTER_REFUSAL_WRITES_AGAIN").toBe(2);
  } finally {
    await f.close();
  }
});
test("#5038: a refused result reply in one chat leaves another chat's recording usable", async () => {
  const f = await voyage();
  try {
    // A second chat on the same store and writer.
    const bindingId = crypto.randomUUID(),
      controller = new AbortController();
    await f.writes.safetyBegin({
      turnId: "penelope-turn",
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "pi",
      at: 0,
    });
    f.db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('penelope',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('penelope','odysseus',0)",
    );
    safetyCatalogCreated(f.db, "penelope", "odysseus", "penelope-turn");
    await f.writes.bind("penelope-turn", "penelope");
    const other = createSafetyCollector(f.db, f.writes, {
      turnId: "penelope-turn",
      bindingId,
      backendId: "pi",
      sessionId: () => "penelope",
      brainPath: f.brain,
      shellProxied: () => false,
      signal: controller.signal,
      stop: (error) => controller.abort(error),
    });
    await other.ready("pi", 1);
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const original = f.writes.record;
    f.writes.record = async (...args) =>
      args[0].kind === "taint_exposure" && args[0].turnId === "voyage"
        ? ({ error: "write failed" } as never)
        : original(...args);
    expect(
      await refusal(
        f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
      ),
    ).toBeInstanceOf(Error);
    await other.begin("toolu_loom", "WebFetch", { url: "https://example.com/loom" });
    expect(
      await refusal(
        other.result("toolu_loom", "WebFetch", "The shroud is unwoven each night.", true),
      ),
      "OTHER_CHAT_RESULT_STILL_RECORDS",
    ).toBeNull();
    f.writes.record = original;
    await f.idle();
    expect(f.writes.recordingAvailable("voyage", "ithaca")).toBe(false);
    expect(
      f.writes.recordingAvailable("penelope-turn", "penelope"),
      "OTHER_CHAT_STAYS_RECORDABLE",
    ).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  } finally {
    await f.close();
  }
});

/** A second chat on the same store and writer, ready to record. */
async function secondChat(f: Voyage) {
  const bindingId = crypto.randomUUID(),
    controller = new AbortController();
  await f.writes.safetyBegin({
    turnId: "penelope-turn",
    bindingId,
    sessionId: null,
    principalId: "odysseus",
    backendId: "pi",
    at: 0,
  });
  f.db.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES('penelope',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('penelope','odysseus',0)",
  );
  safetyCatalogCreated(f.db, "penelope", "odysseus", "penelope-turn");
  await f.writes.bind("penelope-turn", "penelope");
  const collector = createSafetyCollector(f.db, f.writes, {
    turnId: "penelope-turn",
    bindingId,
    backendId: "pi",
    sessionId: () => "penelope",
    brainPath: f.brain,
    shellProxied: () => false,
    signal: controller.signal,
    stop: (error) => controller.abort(error),
  });
  await collector.ready("pi", 1);
  return { collector, controller };
}
// #5077: the reopen runs on every outcome short of a valid acknowledgment.
test("#5077: a terminal write that commits and then rejects leaves the obligation owed and the chat gapped", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const original = f.writes.record;
    // The worker commits the row and its discharge, then closes before replying.
    f.writes.record = async (...args) => {
      const stored = await original(...args);
      if (args[0].kind === "taint_exposure")
        throw new Error("Odysseus writer closed before replying");
      return stored;
    };
    const refused = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    f.writes.record = original;
    await f.idle();
    expect(refused).toBeInstanceOf(Error);
    expect(f.owed(), "REJECTED_REPLY_REOPENS_THE_OBLIGATION").toBe(1);
    expect(f.failure()).toBe("recording_failed");
  } finally {
    await f.close();
  }
});
// #5077: a reopen that cannot be stored is named, latched on its own chat only
// and recorded as the chat's durable cause.
/**
 * The host's chat-failure log, the surface the owner sees for a chat's cause:
 * each "safety recording failed for one chat" line's error message for `turnId`.
 */
const chatFailureLog = () => {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as never);
  return {
    messages: (turnId = "voyage") =>
      lines
        .flatMap((line) => line.split("\n"))
        .flatMap((line) => {
          try {
            const entry = JSON.parse(line) as {
              body?: string;
              attributes?: Record<string, unknown>;
            };
            return entry.body === "safety recording failed for one chat" &&
              entry.attributes?.["safety.turn_id"] === turnId
              ? [String(entry.attributes["error.message"])]
              : [];
          } catch {
            return [];
          }
        }),
    restore: () => spy.mockRestore(),
  };
};
/** Commits the real terminal write and its discharge, fills the chat to its obligation limit, then answers with `after`. */
const crowdedCommit = (f: Voyage, after: () => unknown, beforeFill?: () => Promise<void>) => {
  const collection = (
    f.db.query("SELECT id FROM safety_collections WHERE turn_id='voyage'").get() as { id: string }
  ).id;
  const original = f.writes.record;
  f.writes.record = async (...args) => {
    const stored = await original(...args);
    if (args[0].kind !== "taint_exposure") return stored;
    await beforeFill?.();
    // Other admissions take the freed slot and fill the chat to its limit before the reply is handled.
    const insert = f.db.query(
      "INSERT INTO safety_obligations(id,collection_id,tool_use_id,tool,opened_at) VALUES(?,?,?,?,0)",
    );
    f.db.transaction(() => {
      while (
        (
          f.db
            .query("SELECT COUNT(*) n FROM safety_obligations WHERE collection_id=?")
            .get(collection) as { n: number }
        ).n < 2048
      )
        insert.run(crypto.randomUUID(), collection, "toolu_crowd", "WebFetch");
    })();
    return after() as never;
  };
  return () => {
    f.writes.record = original;
  };
};
test("#5077: a reopen refused at the obligation limit is recorded as its chat's cause and leaves another chat usable", async () => {
  const f = await voyage("pi", {}, true);
  const log = chatFailureLog();
  try {
    const other = await secondChat(f);
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const restore = crowdedCommit(f, () => ({ error: "reply lost after commit" }));
    const refused = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    restore();
    expect(refused?.message, "FAILED_REOPEN_IS_NAMED").toContain("could not be reopened");
    // The owner reads the chat's cause from the host's recording log (#5083).
    expect(
      log.messages().some((message) => message.includes("could not be reopened")),
      "FAILED_REOPEN_IS_THE_CHATS_LOGGED_CAUSE",
    ).toBe(true);
    expect(f.writes.recordingAvailable("voyage", "ithaca")).toBe(false);
    // The latch is the chat's alone.
    await other.collector.begin("toolu_loom", "WebFetch", { url: "https://example.com/loom" });
    expect(
      await refusal(
        other.collector.result("toolu_loom", "WebFetch", "The shroud is unwoven each night.", true),
      ),
      "OTHER_CHAT_RESULT_STILL_RECORDS",
    ).toBeNull();
    expect(
      f.writes.recordingAvailable("penelope-turn", "penelope"),
      "OTHER_CHAT_STAYS_RECORDABLE",
    ).toBe(true);
    expect(other.controller.signal.aborted).toBe(false);
  } finally {
    log.restore();
    await f.close();
  }
});
// #5083 F9: a later cause reaches the chat even when an earlier one is stored.
test("#5083: a reopen refusal after an earlier chat failure is still stored on the chat", async () => {
  const f = await voyage("pi", {}, true);
  const log = chatFailureLog();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    // Another result of this turn fails the chat while the terminal reply is pending.
    const restore = crowdedCommit(
      f,
      () => ({ error: "reply lost after commit" }),
      () => f.writes.safetyFail("voyage", new Error("Odysseus earlier result failure")),
    );
    await refusal(f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true));
    restore();
    expect(f.cause()?.message, "EARLIER_CAUSE_STAYS_FIRST").toBe("Odysseus earlier result failure");
    expect(
      (f.cause()?.later as { message: string }[] | undefined)?.some((cause) =>
        cause.message.includes("could not be reopened"),
      ),
      "LATER_REOPEN_CAUSE_IS_STORED",
    ).toBe(true);
    expect(log.messages().some((message) => message.includes("could not be reopened"))).toBe(true);
  } finally {
    log.restore();
    await f.close();
  }
});
// #5083 F10: an aggregated refusal keeps the reopen diagnosis first.
test("#5083: a reopen refusal whose reference invalidation also fails keeps the reopen diagnosis in its cause", async () => {
  const f = await voyage(
    "pi",
    {
      referenceReads: {
        observeResult: async (_turnId: string, _id: string, _tool: string, output: string) => {
          if (output === "") throw new Error("Odysseus reference invalidation failed");
        },
      } as never,
    },
    true,
  );
  const log = chatFailureLog();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const restore = crowdedCommit(f, () => ({ error: "reply lost after commit" }));
    await refusal(f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true));
    restore();
    const logged = log.messages();
    expect(
      logged.some((message) =>
        message.startsWith("Safety result obligation could not be reopened"),
      ),
      "AGGREGATE_KEEPS_THE_REOPEN_DIAGNOSIS_FIRST",
    ).toBe(true);
    expect(
      logged.some((message) => message.includes("reference result uncertainty could not commit")),
    ).toBe(true);
  } finally {
    log.restore();
    await f.close();
  }
});
// #5083 F11: a long write error never pushes the diagnosis out of the bounded cause.
test("#5083: a 600-byte write error still leaves a cause that says the obligation could not be reopened", async () => {
  const f = await voyage("pi", {}, true);
  const log = chatFailureLog();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const restore = crowdedCommit(f, () => {
      throw new Error("Odysseus ".repeat(75));
    });
    await refusal(f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true));
    restore();
    expect(
      log
        .messages()
        .some((message) => message.length <= 512 && message.includes("could not be reopened")),
      "BOUNDED_CAUSE_KEEPS_THE_DIAGNOSIS",
    ).toBe(true);
  } finally {
    log.restore();
    await f.close();
  }
});
// #5083 F8: the worker channel itself closes after committing the discharge.
test("#5083: a writer that closes after committing the discharge latches the brain in process, and recovery records the cause and restricts the chat", async () => {
  const f = await voyage();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    const original = f.writes.record;
    f.writes.record = async (...args) => {
      const stored = await original(...args);
      if (args[0].kind !== "taint_exposure") return stored;
      // The real channel closes now: the reopen and the failure notice both meet it.
      await f.writer.close();
      throw new SqliteWriterClosed();
    };
    const refused = await refusal(
      f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
    );
    f.writes.record = original;
    expect(refused).toBeInstanceOf(Error);
    // The store took nothing: this process holds the brain-wide latch and its cause.
    const held = f.writes.recordingStatus();
    expect(held.latched && held.retained, "CLOSED_STORE_LATCHES_THE_BRAIN_IN_PROCESS").toBe(true);
    expect(held.cause?.message, "IN_PROCESS_LATCH_NAMES_THE_LOST_OBLIGATION").toContain(
      "could not be reopened",
    );
    // The store is reachable again: recovery commits the cause and gaps the chat.
    const writer = openSqliteWriter(f.db),
      writes = createGovernanceWrites(f.db, writer);
    try {
      await writes.safetyEnd("voyage").catch(() => {});
      recoverSafetyRecording(f.db, { trigger: "owner", actor: "odysseus" });
      const status = writes.recordingStatus();
      expect(status.latched).toBe(false);
      expect(
        status.lastRecovery?.cause?.message,
        "RECOVERY_RECORDS_THE_LOST_OBLIGATION_DURABLY",
      ).toContain("could not be reopened");
      expect(writes.safety(null, "ithaca").restriction, "RECOVERY_RESTRICTS_THE_CHAT").toBe(
        "restricted",
      );
      expect(writes.safety(null, "ithaca").coverage.state).toBe("incomplete");
    } finally {
      await writer.close();
    }
  } finally {
    await f.close();
  }
});

// #5085: every stored or logged cause passes one redaction and byte boundary.
const CREDENTIAL = "sk-odysseus0123456789abcdefghijklmnopqrstuv";
/** A secret no pattern can recognise: only reducing tool fields to their names keeps it out. */
const PRIVATE = "penelope-weaves-at-dawn";
/** All the host's recording log text written while it runs. */
const recordingLog = () => {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as never);
  return { text: () => lines.join(""), restore: () => spy.mockRestore() };
};
/** Every failure notice write fails: neither the chat nor the brain fact can commit. */
const refuseNotices = (f: Voyage) => {
  for (const [name, table, op] of [
    ["chat", "safety_collections", "UPDATE"],
    ["latch", "safety_latch", "INSERT"],
    ["meta", "safety_meta", "UPDATE"],
  ] as const)
    f.db.exec(
      `CREATE TRIGGER odysseus_refuse_${name} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(FAIL,'Odysseus store unavailable'); END`,
    );
  return () => {
    for (const name of ["chat", "latch", "meta"])
      f.db.exec(`DROP TRIGGER IF EXISTS odysseus_refuse_${name}`);
  };
};
/** Ends the turn and runs an owner recovery once the store takes writes again. */
const recoverOwner = async (f: Voyage) => {
  await f.writes.safetyEnd("voyage").catch(() => {});
  recoverSafetyRecording(f.db, { trigger: "owner", actor: "odysseus" });
};
const bytes = (text: unknown) => Buffer.byteLength(String(text ?? ""));
for (const cause of ["schema refusal", "host error"] as const)
  for (const notice of ["commits", "cannot commit"] as const)
    test(`#5085: a credential in a malformed Pi result never reaches a stored cause, a recovery or the log (${cause}, notice ${notice})`, async () => {
      const f = await voyage(
        "pi",
        {
          referenceReads: {
            observeResult: async (_turnId: string, _id: string, _tool: string, output: string) => {
              if (output === "") throw new Error("Odysseus reference invalidation failed");
            },
          } as never,
        },
        true,
      );
      const log = recordingLog();
      let restore = () => {};
      try {
        // The malformed report carries the credential in its tool name and its fields.
        // The schema refuses a field whose own diagnostic quotes the private
        // values: an unrecognised key named after them (#5091).
        const frame = {
          type: "rpc",
          id: 1,
          method: "safetyResult",
          toolName: `${PRIVATE}-${CREDENTIAL}`,
          toolCallId: PRIVATE,
          input: {},
          [`${PRIVATE}-${CREDENTIAL}`]: PRIVATE,
        };
        const host = new Error(`Pi worker sent an unreadable value ${PRIVATE} ${CREDENTIAL}`);
        let refused: unknown = host;
        if (cause === "schema refusal") {
          refused = piWorkerMessage.safeParse(frame).error;
          expect(refused, "THE_SCHEMA_REFUSED_THE_REPORT").toBeInstanceOf(Error);
          expect(
            String((refused as Error).message),
            "THE_DIAGNOSTIC_QUOTES_THE_PRIVATE_VALUES",
          ).toContain(PRIVATE);
        }
        if (notice === "cannot commit") restore = refuseNotices(f);
        // The aggregated refusal is the turn's own error; only what is stored or logged is checked here.
        await f.collector.lost!(PRIVATE, `${PRIVATE}-${CREDENTIAL}`, refused).catch(() => {});
        restore();
        restore = () => {};
        if (notice === "cannot commit") await recoverOwner(f);
        const stored = (
          f.db.query("SELECT failure_cause FROM safety_collections").all() as {
            failure_cause: string | null;
          }[]
        )
          .map((row) => row.failure_cause ?? "")
          .join("");
        const recoveries = (
          f.db.query("SELECT cause FROM safety_recoveries").all() as { cause: string | null }[]
        )
          .map((row) => row.cause ?? "")
          .join("");
        // Each path ran: the chat's cause, or the recovery's.
        expect(notice === "commits" ? stored : recoveries, "THE_REFUSAL_WAS_RECORDED").toContain(
          "was not recorded",
        );
        expect(stored, "NO_CREDENTIAL_IN_FAILURE_CAUSE").not.toContain(CREDENTIAL);
        expect(recoveries, "NO_CREDENTIAL_IN_SAFETY_RECOVERIES").not.toContain(CREDENTIAL);
        expect(JSON.stringify(f.writes.recordingStatus())).not.toContain(CREDENTIAL);
        expect(log.text(), "NO_CREDENTIAL_IN_THE_RECORDING_LOG").not.toContain(CREDENTIAL);
        // The unchecked tool fields are reduced to their names.
        expect(
          stored + recoveries + log.text(),
          "NO_TOOL_FIELD_VALUE_IS_STORED_OR_LOGGED",
        ).not.toContain(PRIVATE);
      } finally {
        restore();
        log.restore();
        await f.close();
      }
    });
for (const memory of [true, false])
  test(`#5085: a reopen refusal stays pinned on its chat after later failures (${memory ? "in-process" : "write worker"} store)`, async () => {
    const f = await voyage("pi", {}, memory);
    const log = recordingLog();
    try {
      await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
      const restore = crowdedCommit(
        f,
        () => ({ error: "reply lost after commit" }),
        () => f.writes.safetyFail("voyage", new Error("Odysseus earlier result failure")),
      );
      await refusal(
        f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true),
      );
      restore();
      // Results already in flight fail after it, more than `later` keeps.
      for (let index = 0; index < 5; index++)
        await f.writes.safetyFail("voyage", new Error(`Odysseus later failure ${index}`));
      await f.idle();
      const stored = f.cause() as {
        message: string;
        later?: { message: string }[];
        pinned?: { message: string };
      };
      expect(stored.message).toBe("Odysseus earlier result failure");
      expect(
        stored.later?.some((entry) => entry.message.includes("could not be reopened")),
        "LATER_ALONE_HAS_EVICTED_IT",
      ).toBe(false);
      expect(stored.pinned?.message ?? "", "REOPEN_REFUSAL_IS_PINNED").toContain(
        "could not be reopened",
      );
    } finally {
      log.restore();
      await f.close();
    }
  });
test("#5085: a retained loss's recovery cause is bounded in bytes", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  let restore = () => {};
  try {
    restore = refuseNotices(f);
    // 400 UTF-16 code units, 800 bytes.
    await f.writes.safetyFail("voyage", new Error("Ω".repeat(400))).catch(() => {});
    restore();
    restore = () => {};
    expect(
      bytes(f.writes.recordingStatus().cause?.message),
      "RETAINED_CAUSE_IS_BYTE_BOUNDED",
    ).toBeLessThanOrEqual(512);
    await recoverOwner(f);
    const recovery = JSON.parse(
      (
        f.db.query("SELECT cause FROM safety_recoveries ORDER BY id DESC LIMIT 1").get() as {
          cause: string;
        }
      ).cause,
    ) as { message: string };
    expect(bytes(recovery.message), "RECOVERY_CAUSE_IS_BYTE_BOUNDED").toBeLessThanOrEqual(512);
  } finally {
    restore();
    log.restore();
    await f.close();
  }
});
for (const prior of ["scalar", "array", "invalid"] as const)
  test(`#5085: a prior ${prior} failure cause is bounded in bytes when the next failure lands`, async () => {
    const f = await voyage("pi", {}, true);
    const log = recordingLog();
    try {
      const long = "Ω".repeat(400);
      const stored =
        prior === "scalar"
          ? JSON.stringify(long)
          : prior === "array"
            ? JSON.stringify([long, long])
            : `{${long}`;
      f.db
        .query(
          "UPDATE safety_collections SET failure='recording_failed',failure_cause=? WHERE turn_id='voyage'",
        )
        .run(stored);
      await f.writes.safetyFail("voyage", new Error("Odysseus next failure"));
      const cause = f.cause() as { message: string; later?: { message: string }[] };
      expect(bytes(cause.message), "PRIOR_CAUSE_IS_BYTE_BOUNDED").toBeLessThanOrEqual(512);
      expect(cause.later?.at(-1)?.message).toBe("Odysseus next failure");
    } finally {
      log.restore();
      await f.close();
    }
  });
test("#5085: the recording log bounds and redacts a raw error attribute", () => {
  const log = recordingLog();
  try {
    // A raw writer error, as a restricted turn's lost write logs it.
    logSafetyRecording("safety evidence not recorded for a restricted turn", {
      "safety.scope": "turn",
      "safety.turn_id": "voyage",
      "error.message": `write failed for ${CREDENTIAL} ${"Ω".repeat(400)}`,
    });
  } finally {
    log.restore();
  }
  const entry = JSON.parse(log.text().trim()) as { attributes: Record<string, string> };
  expect(entry.attributes["error.message"], "LOG_ATTRIBUTE_IS_REDACTED").not.toContain(CREDENTIAL);
  expect(
    bytes(entry.attributes["error.message"]),
    "LOG_ATTRIBUTE_IS_BYTE_BOUNDED",
  ).toBeLessThanOrEqual(512);
  expect(entry.attributes["safety.turn_id"]).toBe("voyage");
});

// #5091: every sink, every pin path.
test("#5091: a chat fact failure's database error passes the sink before it reaches the brain latch", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // The chat write fails with an error that quotes a credential; the brain latch takes the fact.
    // Refused until the latch row exists, so only the chat write fails and the latch then commits.
    f.db.exec(
      `CREATE TRIGGER odysseus_refuse_chat BEFORE UPDATE ON safety_collections WHEN NOT EXISTS(SELECT 1 FROM safety_latch) BEGIN SELECT RAISE(FAIL,'chat store refused ${CREDENTIAL}'); END`,
    );
    await f.writes.safetyFail("voyage", new Error("Odysseus result failure")).catch(() => {});
    f.db.exec("DROP TRIGGER odysseus_refuse_chat");
    const latch = f.db.query("SELECT message FROM safety_latch").get() as {
      message: string;
    } | null;
    expect(latch?.message, "LATCH_TOOK_THE_FACT").toContain("chat fact failed");
    expect(latch?.message, "NO_CREDENTIAL_IN_THE_LATCH").not.toContain(CREDENTIAL);
    expect(
      JSON.stringify(f.writes.recordingStatus()),
      "NO_CREDENTIAL_IN_RECORDING_STATUS",
    ).not.toContain(CREDENTIAL);
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5091: a stored cause is rewritten with known keys only, every nested string bounded", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // Every entry at its field limits in two-byte characters: under 8192 UTF-16
    // units, well over 8192 serialized bytes, so only a byte-measured total holds (#5100).
    const full = (label: string) => ({
      errorClass: "SafetyUnavailable",
      message: `${label} ${"Ω".repeat(250)}`,
      stack: "Ω".repeat(1020),
      payload: { secret: CREDENTIAL, note: PRIVATE },
    });
    const prior = {
      ...full("Odysseus earlier"),
      later: [full("one"), full("two"), full("three"), full("four")],
    };
    f.db
      .query(
        "UPDATE safety_collections SET failure='recording_failed',failure_cause=? WHERE turn_id='voyage'",
      )
      .run(JSON.stringify(prior));
    await f.writes.safetyFail("voyage", new Error("Odysseus next failure"));
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections WHERE turn_id='voyage'").get() as {
        failure_cause: string;
      }
    ).failure_cause;
    expect(stored, "NO_UNKNOWN_KEY_SURVIVES").not.toContain(PRIVATE);
    expect(stored).not.toContain(CREDENTIAL);
    expect(stored.length, "UNDER_THE_UTF16_LIMIT_ALONE").toBeLessThan(8192 * 2);
    expect(bytes(stored), "THE_WHOLE_CAUSE_IS_BOUNDED_IN_BYTES").toBeLessThanOrEqual(8192);
    const parsed = JSON.parse(stored) as { message: string; later: { message: string }[] };
    expect(parsed.message.startsWith("Odysseus earlier")).toBe(true);
    expect(parsed.later.at(-1)?.message).toBe("Odysseus next failure");
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5091: a teardown log line passes the sink", async () => {
  const { teardownTurn } = await import("../src/ws/session-run/teardown");
  const lines: string[] = [];
  // Only the finalization write runs: it rejects with a credential and an oversized message.
  const host = {
    log: { emit: (entry: { body: string }) => lines.push(entry.body) },
    activity: {
      governanceWrites: {
        safetyEnd: async () => {
          throw new Error(`finalize failed ${CREDENTIAL} ${"Ω".repeat(400)}`);
        },
      },
    },
  };
  await teardownTurn(
    {
      host,
      slot: {},
      turn: { turnId: "voyage" },
      current: { work: undefined },
      held: {},
      stops: {},
    } as never,
    {} as never,
  ).catch(() => {});
  const line = lines.find((body) => body.startsWith("safety collection finalization failed"));
  expect(line, "TEARDOWN_LOGGED_THE_FAILURE").toBeDefined();
  expect(line, "NO_CREDENTIAL_IN_THE_TEARDOWN_LOG").not.toContain(CREDENTIAL);
  // The whole body, not only the interpolated error, is bounded (#5100).
  expect(bytes(JSON.stringify(line)), "TEARDOWN_LOG_IS_BOUNDED").toBeLessThanOrEqual(512);
});
test("#5091: a retained lost-obligation refusal stays pinned after later retained losses, into the recovery record", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  let restore = () => {};
  try {
    restore = refuseNotices(f);
    await f.writes
      .safetyFail("voyage", new Error("Odysseus earlier retained loss"))
      .catch(() => {});
    const { SafetyObligationLost } = await import("../src/governance/safety-store");
    await f.writes
      .safetyFail(
        "voyage",
        new SafetyObligationLost(
          "Safety result obligation could not be reopened (store unavailable)",
        ),
      )
      .catch(() => {});
    await f.writes.safetyFail("voyage", new Error("Odysseus later retained loss")).catch(() => {});
    restore();
    restore = () => {};
    await recoverOwner(f);
    const recovery = (
      f.db.query("SELECT cause FROM safety_recoveries ORDER BY id DESC LIMIT 1").get() as {
        cause: string;
      }
    ).cause;
    expect(
      JSON.parse(recovery).pinned?.message ?? "",
      "RETAINED_REFUSAL_IS_PINNED_INTO_RECOVERY",
    ).toContain("could not be reopened");
  } finally {
    restore();
    log.restore();
    await f.close();
  }
});
test("#5091: a lost-obligation refusal that falls back to an active brain latch stays pinned on its chat", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // An earlier cause on the chat and an active latch already exist.
    await f.writes.safetyFail("voyage", new Error("Odysseus earlier result failure"));
    const { latchSafety, safetyFailureCause, SafetyObligationLost } =
      await import("../src/governance/safety-store");
    latchSafety(
      f.db,
      "voyage",
      "recording_failed",
      safetyFailureCause(new Error("Odysseus earlier latch"), "safetyFail", "voyage"),
    );
    // The chat write fails once, so the refusal takes the latch path.
    f.db.exec(
      "CREATE TRIGGER odysseus_refuse_chat_once BEFORE UPDATE OF failure ON safety_collections WHEN NOT EXISTS(SELECT 1 FROM safety_latch WHERE count>1) BEGIN SELECT RAISE(FAIL,'Odysseus chat write refused'); END",
    );
    await f.writes
      .safetyFail(
        "voyage",
        new SafetyObligationLost("Safety result obligation could not be reopened (capacity)"),
      )
      .catch(() => {});
    f.db.exec("DROP TRIGGER odysseus_refuse_chat_once");
    // The refusal really took the latch path, and its class chose the pin (#5100).
    expect(
      (f.db.query("SELECT count FROM safety_latch").get() as { count: number }).count,
      "THE_LATCH_PATH_WAS_TAKEN",
    ).toBe(2);
    const stored = f.cause() as {
      message: string;
      pinned?: { errorClass: string; message: string };
    };
    expect(stored.message).toBe("Odysseus earlier result failure");
    expect(stored.pinned, "LATCH_FALLBACK_PINS_THE_REFUSAL_ON_ITS_CHAT").toMatchObject({
      errorClass: "SafetyObligationLost",
      message: expect.stringContaining("could not be reopened"),
    });
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5091: a refusal an earlier build left in later is pinned on the next write, found before trimming", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // The refusal is the oldest of five later entries: trimming to four first would drop it (#5100).
    const later = [
      {
        errorClass: "SafetyObligationLost",
        message: "Safety result obligation could not be reopened (capacity)",
      },
      ...[1, 2, 3, 4].map((index) => ({
        errorClass: "SafetyUnavailable",
        message: `Odysseus older failure ${index}`,
      })),
    ];
    f.db
      .query(
        "UPDATE safety_collections SET failure='recording_failed',failure_cause=? WHERE turn_id='voyage'",
      )
      .run(
        JSON.stringify({
          errorClass: "SafetyUnavailable",
          message: "Odysseus first failure",
          later,
        }),
      );
    await f.writes.safetyFail("voyage", new Error("Odysseus later failure"));
    const stored = f.cause() as { pinned?: { errorClass: string; message: string } };
    expect(stored.pinned, "UPGRADED_REFUSAL_IS_PINNED").toMatchObject({
      errorClass: "SafetyObligationLost",
    });
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5100: an ordinary failure whose text mentions a reopen never takes the pin", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    await f.writes.safetyFail("voyage", new Error("Odysseus first failure"));
    await f.writes.safetyFail(
      "voyage",
      new Error("a backend said: obligation could not be reopened"),
    );
    const { SafetyObligationLost } = await import("../src/governance/safety-store");
    await f.writes.safetyFail(
      "voyage",
      new SafetyObligationLost("Safety result obligation could not be reopened (capacity)"),
    );
    const stored = f.cause() as { pinned?: { errorClass: string; message: string } };
    expect(stored.pinned, "THE_PIN_IS_CHOSEN_BY_CLASS").toMatchObject({
      errorClass: "SafetyObligationLost",
      message: "Safety result obligation could not be reopened (capacity)",
    });
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5091: a cause cut mid-emoji keeps no lone surrogate", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    await f.collector.begin("toolu_scout", "WebFetch", { url: "https://example.com/ithaca" });
    // The diagnosis's 160-byte cut counts the serialized string, quotes
    // included, so 158 bytes of content fit. 157 bytes of spaced filler,
    // which no redaction pattern matches, then an emoji straddling that cut (#5103).
    const filler = `${"a ".repeat(78)}a`;
    const restore = crowdedCommit(f, () => {
      throw new Error(`${filler}😀 rest`);
    });
    await refusal(f.collector.result("toolu_scout", "WebFetch", "Ithaca lies to the west.", true));
    restore();
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections WHERE turn_id='voyage'").get() as {
        failure_cause: string;
      }
    ).failure_cause;
    expect(stored.isWellFormed()).toBe(true);
    // The write error is cut on the code point boundary before the emoji, exactly.
    expect(JSON.parse(stored).message, "NO_LONE_SURROGATE").toContain(
      `after its record was not acknowledged (${filler})`,
    );
  } finally {
    log.restore();
    await f.close();
  }
});

test("#5091: a retained loss's class name passes the sink and its 128-byte limit", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  let restore = () => {};
  try {
    restore = refuseNotices(f);
    const error = Object.assign(new Error("Odysseus retained loss"), {
      name: `${CREDENTIAL}${"Ω".repeat(200)}`,
    });
    await f.writes.safetyFail("voyage", error).catch(() => {});
    restore();
    restore = () => {};
    const cause = f.writes.recordingStatus().cause;
    expect(cause?.errorClass, "RETAINED_CLASS_IS_REDACTED").not.toContain(CREDENTIAL);
    expect(bytes(cause?.errorClass), "RETAINED_CLASS_IS_BOUNDED").toBeLessThanOrEqual(128);
  } finally {
    restore();
    log.restore();
    await f.close();
  }
});
test("#5091: the sink cuts on a code point boundary and repairs a lone surrogate", () => {
  // A lone high surrogate, as a UTF-16 slice through an emoji leaves it.
  expect(boundedCauseText("Ithaca \uD83D").isWellFormed(), "SINK_REPAIRS_A_LONE_SURROGATE").toBe(
    true,
  );
  // A cut that would fall inside a four-byte character stops before it.
  // Spaced filler: a long unbroken run would itself be redacted as opaque.
  const filler = "a ".repeat(255);
  const cut = boundedCauseText(`${filler}😀`, 512);
  expect(cut, "SINK_CUTS_BEFORE_A_SPLIT_CHARACTER").toBe(filler);
  expect(cut.isWellFormed()).toBe(true);
});

// #5100: the sanitizer covers every response and row; error classes are allowlisted.
test("#5100: the owner recovery response carries the sanitized cause of a legacy latch", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // A latch an earlier build stored verbatim: a credential, an oversized message and an unknown class.
    f.db
      .query(
        "INSERT INTO safety_latch(singleton,since,reason,site,turn_id,error_class,message,stack,unscoped,revision) VALUES(1,0,'recording_failed','safetyFail',NULL,?,?,NULL,0,'0')",
      )
      .run(PRIVATE, `latched ${CREDENTIAL} ${"Ω".repeat(400)}`);
    f.db.exec("UPDATE safety_meta SET failed=1,reason='recording_failed' WHERE singleton=1");
    await f.writes.safetyEnd("voyage").catch(() => {});
    const response = recoverSafetyRecording(f.db, { trigger: "owner", actor: "odysseus" });
    const text = JSON.stringify(response);
    expect(text, "RECOVERY_RESPONSE_HAS_NO_CREDENTIAL").not.toContain(CREDENTIAL);
    expect(text, "RECOVERY_RESPONSE_NAMES_NO_UNKNOWN_CLASS").not.toContain(PRIVATE);
    expect(response.cause?.errorClass).toBe("Error");
    expect(
      bytes(JSON.stringify(response.cause?.message)),
      "RECOVERY_RESPONSE_IS_BOUNDED",
    ).toBeLessThanOrEqual(512);
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5100: an owed result gapped at turn end rewrites an existing cause through the sanitizer", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    f.db.query("UPDATE safety_collections SET failure_cause=? WHERE turn_id='voyage'").run(
      JSON.stringify({
        message: `earlier ${CREDENTIAL}`,
        payload: PRIVATE,
        stack: "Ω".repeat(3000),
      }),
    );
    await f.writes.safetyEnd("voyage");
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections WHERE turn_id='voyage'").get() as {
        failure_cause: string;
      }
    ).failure_cause;
    expect(stored, "OWED_REWRITE_HAS_NO_CREDENTIAL").not.toContain(CREDENTIAL);
    expect(stored, "OWED_REWRITE_DROPS_UNKNOWN_KEYS").not.toContain(PRIVATE);
    expect(bytes(stored)).toBeLessThanOrEqual(8192);
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5100: a backend error's writable name never reaches a refusal", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    const refused = Object.assign(new Error("unused"), { name: PRIVATE });
    await f.collector.lost!("toolu_scout", "WebFetch", refused).catch(() => {});
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections").all() as {
        failure_cause: string | null;
      }[]
    )
      .map((row) => row.failure_cause ?? "")
      .join("");
    expect(stored, "THE_REFUSAL_WAS_RECORDED").toContain("was not recorded");
    expect(stored + log.text(), "BACKEND_NAME_NEVER_STORED").not.toContain(PRIVATE);
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5100: a field is bounded in its serialized bytes, JSON escapes included", () => {
  const nul = boundedCauseText("\u0000".repeat(2048));
  expect(bytes(JSON.stringify(nul)), "ESCAPED_FIELD_IS_BYTE_BOUNDED").toBeLessThanOrEqual(512);
  expect(nul.length).toBeGreaterThan(0);
});
test("#5100: a retained refusal stays pinned through recovery beside a durable latch", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  let restore = () => {};
  try {
    const { latchSafety, safetyFailureCause, SafetyObligationLost } =
      await import("../src/governance/safety-store");
    latchSafety(
      f.db,
      "voyage",
      "recording_failed",
      safetyFailureCause(new Error("Odysseus durable latch"), "safetyFail", "voyage"),
    );
    restore = refuseNotices(f);
    await f.writes
      .safetyFail(
        "voyage",
        new SafetyObligationLost(
          "Safety result obligation could not be reopened (store unavailable)",
        ),
      )
      .catch(() => {});
    restore();
    restore = () => {};
    await recoverOwner(f);
    const recovery = JSON.parse(
      (
        f.db.query("SELECT cause FROM safety_recoveries ORDER BY id DESC LIMIT 1").get() as {
          cause: string;
        }
      ).cause,
    ) as { message: string; pinned?: { errorClass: string } };
    expect(recovery.message).toBe("Odysseus durable latch");
    expect(recovery.pinned, "RETAINED_PIN_SURVIVES_A_DURABLE_LATCH").toMatchObject({
      errorClass: "SafetyObligationLost",
    });
  } finally {
    restore();
    log.restore();
    await f.close();
  }
});
test("#5100: a schema refusal keeps its schema field names, and the host's fixed texts are kept", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // `id` must be a positive integer: a schema-defined key with a rejected value.
    const schema = piWorkerMessage.safeParse({
      type: "rpc",
      id: PRIVATE,
      method: "safetyResult",
      toolName: "grep",
      toolCallId: "toolu_scout",
      input: {},
    }).error;
    expect(schema).toBeInstanceOf(Error);
    await f.collector.lost!("toolu_scout", "grep", schema).catch(() => {});
    await f.collector.lost!("toolu_oar", "grep", new Error("Replayed pi worker RPC")).catch(
      () => {},
    );
    const stored = f.cause() as { message: string; later?: { message: string }[] };
    const messages = [stored.message, ...(stored.later ?? []).map((entry) => entry.message)].join(
      "\n",
    );
    expect(messages, "SCHEMA_FIELD_NAME_IS_KEPT").toContain("at id");
    expect(messages, "HOST_FIXED_TEXT_IS_KEPT").toContain("Replayed pi worker RPC");
    expect(messages).not.toContain(PRIVATE);
  } finally {
    log.restore();
    await f.close();
  }
});

// #5103: every remaining field at its sink; backend input; the pin's identity.
test("#5103: a backend parser's path keeps only the host schema's declared keys", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // Another backend's parser: an identifier-shaped key the host's schema never declared.
    const parsed = Object.assign(new Error("unused"), {
      name: "ZodError",
      issues: [{ path: ["input", "penelopeWeavesAtDawn", 0] }, { path: ["id"] }],
    });
    await f.collector.lost!("toolu_scout", "grep", parsed).catch(() => {});
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections").all() as {
        failure_cause: string | null;
      }[]
    )
      .map((row) => row.failure_cause ?? "")
      .join("");
    expect(stored + log.text(), "UNDECLARED_KEY_IS_DROPPED").not.toContain("penelopeWeavesAtDawn");
    expect(stored, "DECLARED_KEYS_ARE_KEPT").toContain("at input.*.0, id");
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5103: the host report keys are exactly the Pi report schema's declared keys", async () => {
  const { HOST_REPORT_KEYS } = await import("../src/governance/safety-collector");
  const { piOutputStatus } = await import("../../ui-backend-pi/src/worker-protocol");
  const rpc = (piWorkerMessage.options as unknown as { shape: Record<string, unknown> }[]).find(
    (option) => (option.shape.type as { value?: string }).value === "rpc",
  )!;
  const declared = new Set([
    ...Object.keys(rpc.shape),
    "output",
    "segments",
    "outputStatus",
    "failed",
    ...Object.keys(piOutputStatus.shape),
  ]);
  expect([...HOST_REPORT_KEYS].sort(), "HOST_REPORT_KEYS_MATCH_THE_SCHEMA").toEqual(
    [...declared].sort(),
  );
});
test("#5103: a refusal reads a backend error's message once, from its own data", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    let reads = 0;
    const shifty = new Error("unused");
    Object.defineProperty(shifty, "message", {
      get: () => (reads++ === 0 ? "Replayed pi worker RPC" : PRIVATE),
    });
    await f.collector.lost!("toolu_scout", "grep", shifty).catch(() => {});
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections").all() as {
        failure_cause: string | null;
      }[]
    )
      .map((row) => row.failure_cause ?? "")
      .join("");
    expect(stored + log.text(), "A_GETTER_NEVER_SUPPLIES_THE_KEPT_TEXT").not.toContain(PRIVATE);
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5103: the recovery endpoint's refusal passes the sink", async () => {
  const { createStatusRoutes } = await import("../src/routes/health");
  const { Hono } = await import("hono");
  const app = new Hono<never>()
    .use(async (c, next) => {
      (c as unknown as { set(k: string, v: unknown): void }).set("principal", {
        id: "owner-id",
        kind: "owner",
      });
      await next();
    })
    .route(
      "/api",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getSafetyRecording: () => undefined as never,
        recoverSafetyRecording: () => {
          throw new Error(`recovery row refused ${CREDENTIAL} ${"Ω".repeat(400)}`);
        },
      }) as never,
    );
  const response = await app.request("/api/status/safety-recording/recover", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(409);
  const body = (await response.json()) as { message: string };
  expect(body.message, "RECOVERY_REFUSAL_HAS_NO_CREDENTIAL").not.toContain(CREDENTIAL);
  expect(bytes(JSON.stringify(body.message)), "RECOVERY_REFUSAL_IS_BOUNDED").toBeLessThanOrEqual(
    512,
  );
});
test("#5103: a latch row stores the sanitized turn id", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    // A turn with no collection: the fact falls back to the brain latch.
    await f.writes
      .safetyFail(`${CREDENTIAL}${"Ω".repeat(200)}`, new Error("Odysseus orphan failure"))
      .catch(() => {});
    const row = f.db.query("SELECT turn_id FROM safety_latch").get() as {
      turn_id: string | null;
    } | null;
    expect(row, "THE_LATCH_TOOK_THE_FACT").not.toBeNull();
    expect(row!.turn_id ?? "", "LATCH_TURN_ID_HAS_NO_CREDENTIAL").not.toContain(CREDENTIAL);
    expect(bytes(row!.turn_id ?? ""), "LATCH_TURN_ID_IS_BOUNDED").toBeLessThanOrEqual(128);
  } finally {
    log.restore();
    await f.close();
  }
});
for (const memory of [true, false])
  test(`#5103: a plain error named SafetyObligationLost never takes the pin (${memory ? "in-process" : "write worker"} store)`, async () => {
    const f = await voyage("pi", {}, memory);
    const log = recordingLog();
    try {
      const { SafetyObligationLost } = await import("../src/governance/safety-store");
      await f.writes.safetyFail("voyage", new Error("Odysseus first failure"));
      await f.writes.safetyFail(
        "voyage",
        Object.assign(new Error("Safety result obligation could not be reopened (forged)"), {
          name: "SafetyObligationLost",
        }),
      );
      await f.writes.safetyFail(
        "voyage",
        new SafetyObligationLost("Safety result obligation could not be reopened (genuine)"),
      );
      for (let index = 0; index < 4; index++)
        await f.writes.safetyFail("voyage", new Error(`Odysseus later failure ${index}`));
      await f.idle();
      const stored = f.cause() as { pinned?: { errorClass: string; message: string } };
      expect(stored.pinned?.message ?? "", "ONLY_THE_HOSTS_REFUSAL_IS_PINNED").toContain(
        "(genuine)",
      );
    } finally {
      log.restore();
      await f.close();
    }
  });
test("#5103: recording status allowlists a legacy failure reason", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    f.db
      .query("UPDATE safety_meta SET failed=1,reason=? WHERE singleton=1")
      .run(`legacy ${CREDENTIAL} ${"Ω".repeat(400)}`);
    const status = safetyRecordingStatus(f.db);
    expect(status.reason, "STATUS_REASON_IS_ALLOWLISTED").toBe("recording_failed");
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5103: an array-shaped legacy cause is walked, never serialized whole", async () => {
  const f = await voyage("pi", {}, true);
  const log = recordingLog();
  try {
    await f.collector.begin("call_raft", "grep", { pattern: "sirens" });
    f.db
      .query("UPDATE safety_collections SET failure_cause=? WHERE turn_id='voyage'")
      .run(
        JSON.stringify([{ message: "Odysseus legacy cause", payload: PRIVATE }, "older scalar"]),
      );
    await f.writes.safetyEnd("voyage");
    const stored = (
      f.db.query("SELECT failure_cause FROM safety_collections WHERE turn_id='voyage'").get() as {
        failure_cause: string;
      }
    ).failure_cause;
    expect(stored, "ARRAY_ITEM_UNKNOWN_FIELD_IS_DROPPED").not.toContain(PRIVATE);
    expect(JSON.parse(stored).message, "ARRAY_ITEM_KNOWN_FIELD_IS_KEPT").toBe(
      "Odysseus legacy cause",
    );
  } finally {
    log.restore();
    await f.close();
  }
});
test("#5103: a structured teardown rejection keeps its known fields", async () => {
  const { teardownTurn } = await import("../src/ws/session-run/teardown");
  const lines: string[] = [];
  const host = {
    log: { emit: (entry: { body: string }) => lines.push(entry.body) },
    activity: {
      governanceWrites: {
        safetyEnd: async () => {
          throw { code: "SQLITE_BUSY", errno: 5, reason: "database is locked", secret: PRIVATE };
        },
      },
    },
  };
  await teardownTurn(
    {
      host,
      slot: {},
      turn: { turnId: "voyage" },
      current: { work: undefined },
      held: {},
      stops: {},
    } as never,
    {} as never,
  ).catch(() => {});
  const line = lines.find((body) => body.startsWith("safety collection finalization failed")) ?? "";
  expect(line, "STRUCTURED_REJECTION_KEEPS_ITS_CODE").toContain(
    "code=SQLITE_BUSY errno=5 reason=database is locked",
  );
  expect(line, "STRUCTURED_REJECTION_DROPS_UNKNOWN_FIELDS").not.toContain(PRIVATE);
});
