import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
const nativeCleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of nativeCleanup.splice(0)) await close();
});
import { workerPrivateStateProviders } from "../../host-runtime/src/server/worker-private-state";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentBackend,
  BackendBridge,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import {
  assertTurnPosture,
  BackendRequestError,
  createKeyedLock,
  requestToolPermission,
} from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal, revokePrincipal } from "../src/db/principals.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityRoutes } from "../src/routes/activity.js";
import { createInboxBudget } from "../src/inbox/budget.js";
import { createInboxStore, InboxStore } from "../src/inbox/store.js";
import { runAutonomousTurn } from "../src/inbox/autonomous-turn.js";
import { ACTIVITY_WRITE_METHODS } from "../src/activity/store-writes.js";
import { boundaryPlanner, type ApplicationPlanner } from "../src/brain/application.js";
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import { WsHost } from "../src/ws/host.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { handleChatMessage } from "../src/ws/run-session.js";
import { testAuthorization } from "./helpers/principal.js";
import * as nativeStartup from "../../host-runtime/src/server/worker-startup-view.js";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import {
  registerWorkerPrivateHomes,
  WorkerPrivateHomeError,
} from "@schlessera/brain-host-runtime/internal";

const { createFixtureHostBoundary } = installNativeHostFixtures();

function setup(
  startTurn: AgentBackend["startTurn"],
  autonomous: boolean | undefined = true,
  options: { dbPath?: string; api?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-autonomous-input-")),
    brainPath = join(root, "brain");
  mkdirSync(brainPath);
  const native = createNativeJournalFixture(brainPath, root);
  nativeCleanup.push(async () => {
    await native.close();
    rmSync(root, { recursive: true, force: true });
  });
  const db = createUiDb(options.dbPath ?? ":memory:");
  const store = createActivityStore(db, { writer: "autonomous-test" });
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const backend: AgentBackend = {
    id: "fixture",
    capabilities: {
      autonomous,
      restrictedAutonomous: autonomous,
      resume: false,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    startTurn,
    listProfiles: () => [],
    listSessions: async () => [],
    getHistory: async () => [],
  };
  const input = {
    turnId: "run",
    principalId: principal.id,
    prompt: "Odysseus fixture",
    allowedTools: ["read"],
    systemPromptAppend: "Server selected instructions",
    signal: new AbortController().signal,
    ...(options.api ? { billingMode: "api" as const } : {}),
  };
  const now = Date.now();
  createInboxStore(db).ingest({
    threadId: "odysseus",
    itemId: "odysseus",
    dedupKey: "odysseus",
    stagingId: "odysseus",
    source: "share",
    stakes: 2,
    expiresAt: now + 86_400_000,
  });
  const budget = createInboxBudget(db, {
    config: {
      spendUsd: 5,
      turns: 100,
      emergencySpendUsd: 0,
      emergencyTurns: 0,
      timeZone: "UTC",
      unpricedUsdPerToken: 0.01,
    },
    pricing: {
      resolve: () => ({
        input: 0.003,
        output: 0.003,
        cacheRead: 0.003,
        cacheWrite: 0.003,
        estimate: false,
        source: "snapshot",
      }),
    },
  });
  budget.claim(
    "odysseus",
    {
      runId: input.turnId,
      principalId: principal.id,
      model: "fixture",
      billingMode: options.api ? "api" : "subscription",
      purpose: "execute",
      ...(options.api
        ? {
            maximumTokens: {
              inputTokens: 1000,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
          }
        : {}),
    },
    now + 600_000,
  );
  return { db, store, principal, backend, input, budget, brainPath, nativeManager: native.client };
}
const permission = { toolUseId: "tool", toolName: "write", input: { path: "notes/harbor.md" } };

test("pre-aborted autonomous native admission settles cancelled without starting the backend", async () => {
  let started = 0;
  const f = setup(async () => {
    started++;
  });
  const controller = new AbortController();
  controller.abort(new Error("Odysseus cancelled"));
  try {
    expect(
      await runAutonomousTurn({ ...f, checkpoint() {} }, { ...f.input, signal: controller.signal }),
      "AUTONOMOUS_PREABORT_NATIVE_ADMISSION_IS_CANCELLED",
    ).toMatchObject({ outcome: "cancelled" });
    expect(started).toBe(0);
    expect(
      f.db.query("SELECT outcome FROM activity_spans WHERE parent_span_id IS NULL").get(),
    ).toEqual({ outcome: "cancelled" });
  } finally {
    f.db.close();
  }
});

test("autonomous backend receives an owned immutable input until it drains", async () => {
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let inputRoot: string | undefined;
  const f = setup(async (request) => {
    inputRoot = request.workerStartupView?.root;
    entered.resolve();
    await finish.promise;
    request.bridge.emit({
      type: "result",
      sessionId: "runtime",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  });
  const running = runAutonomousTurn({ ...f, checkpoint() {} }, f.input);
  try {
    await entered.promise;
    expect(inputRoot, "AUTONOMOUS_NATIVE_INPUT_BEFORE_BACKEND").toBeDefined();
    expect(existsSync(inputRoot!)).toBe(true);
    finish.resolve();
    expect((await running).outcome).toBe("success");
    expect(existsSync(inputRoot!), "AUTONOMOUS_NATIVE_INPUT_RELEASED_AFTER_BACKEND").toBe(false);
  } finally {
    finish.resolve();
    await running.catch(() => {});
    f.db.close();
  }
});

for (const reason of ["cancel", "revoke"] as const)
  test(`autonomous admission rechecks ${reason} after delayed native input`, async () => {
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const controller = new AbortController();
    let started = 0,
      cleaned = false;
    const f = setup(async () => {
      started++;
    });
    const acquire = spyOn(nativeStartup, "prepareNativeWorkerStartupView").mockImplementation(
      async (brain) => {
        entered.resolve();
        await resume.promise;
        const view = createFixtureWorkerStartupView(brain);
        return {
          ...view,
          async cleanup() {
            view.cleanup();
            cleaned = true;
          },
        };
      },
    );
    const running = runAutonomousTurn(
      { ...f, checkpoint() {} },
      { ...f.input, signal: controller.signal },
    );
    void running.catch(() => {});
    try {
      await entered.promise;
      if (reason === "cancel") controller.abort();
      else revokePrincipal(f.db, f.principal.id, Date.now());
      resume.resolve();
      const settled = await running.then(
        (result) => ({ result }),
        (error) => ({ error }),
      );
      expect(started, "AUTONOMOUS_NATIVE_ADMISSION_RECHECKS_AUTHORITY").toBe(0);
      if (reason === "cancel")
        expect(settled, "AUTONOMOUS_NATIVE_CANCEL_SETTLES_CANCELLED").toMatchObject({
          result: { outcome: "cancelled" },
        });
      else expect(settled).toHaveProperty("error");
      expect(cleaned, "AUTONOMOUS_CANCELLED_NATIVE_OWNER_RELEASED").toBe(true);
    } finally {
      resume.resolve();
      await running.catch(() => {});
      acquire.mockRestore();
      f.db.close();
    }
  });

describe("server-selected autonomous turn", () => {
  test("two active autonomous turns stop further claims while the real interactive dispatch still starts", async () => {
    let starts = 0,
      interactiveStarts = 0,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = setup(async (req) => {
      if (req.autonomous) {
        starts++;
        await gate;
      } else {
        interactiveStarts++;
        req.bridge.emit({
          type: "session_info",
          sessionId: "interactive",
          isNew: true,
          backendId: "fixture",
        });
      }
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    f.backend.listProfiles = () => [{ id: "fixture", label: "Fixture" }];
    const store = createInboxStore(f.db),
      now = Date.now();
    for (const id of ["penelope", "telemachus"])
      store.ingest({
        threadId: id,
        itemId: id,
        dedupKey: id,
        stagingId: id,
        source: "share",
        stakes: 2,
        expiresAt: now + 86_400_000,
      });
    expect(
      f.budget.claim(
        "penelope",
        {
          runId: "run-2",
          principalId: f.principal.id,
          model: "fixture",
          billingMode: "subscription",
          purpose: "execute",
        },
        now + 600_000,
      ),
    ).not.toBeNull();
    const first = runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
    const second = runAutonomousTurn(
      { ...f, checkpoint: () => {} },
      { ...f.input, turnId: "run-2" },
    );
    const frames: string[] = [],
      ws = {
        send: (data: string) => {
          frames.push(data);
        },
      };
    const host = new WsHost({
      registry: createStaticBackendRegistry([f.backend], "fixture"),
      catalog: createSessionCatalog(() => f.db),
      maxConcurrentSessions: () => 1,
    });
    host.clients.add(ws, f.principal.id);
    try {
      while (starts < 2) await Bun.sleep(0);
      expect(starts).toBe(2);
      expect(
        f.budget.claim(
          "telemachus",
          {
            runId: "run-3",
            principalId: f.principal.id,
            model: "fixture",
            billingMode: "subscription",
            purpose: "execute",
          },
          now + 600_000,
        ),
      ).toBeNull();
      expect(store.getItem("telemachus")).toMatchObject({ status: "ready", attempts: 0 });
      await handleChatMessage(host, ws, {
        authorization: testAuthorization(f.principal.id),
        text: "Odysseus interactive request",
        attachments: [],
      });
      // The real per-turn host probe is awaited (#2416); the dispatch starts once it answers.
      await until(
        () => interactiveStarts >= 1 || frames.some((frame) => frame.includes("SESSION_LIMIT")),
        "interactive turn dispatch or session limit",
      );
      expect(interactiveStarts).toBe(1);
      expect(frames.filter((frame) => frame.includes("SESSION_LIMIT"))).toEqual([]);
      expect(starts).toBe(2);
    } finally {
      release();
      await Promise.allSettled([first, second]);
      host.close();
      f.db.close();
    }
  });
  test("yield checkpoints before abort and makes work ready only after backend unwind", async () => {
    let statusAtUnwind = "",
      callbacks = 0;
    let signal: AbortSignal | undefined, abortedAtCheckpoint: boolean | undefined;
    const f = setup(async (req) => {
      signal = req.signal;
      req.bridge.emit({ type: "text_delta", text: "Odysseus checkpoint" });
      req.autonomous?.onYield?.("path:harbor");
      callbacks++;
      statusAtUnwind = createInboxStore(f.db).getItem("odysseus")!.status;
      expect(req.signal.aborted).toBe(true);
      expect(createInboxStore(f.db).checkpoints("odysseus")).toHaveLength(1);
      req.autonomous?.onYield?.("path:harbor");
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "cancelled",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    const original = InboxStore.prototype.commit;
    const receipt = spyOn(InboxStore.prototype, "commit").mockImplementation(function (
      this: InboxStore,
      mutations,
    ) {
      if (
        mutations.some(
          (mutation) => mutation.kind === "checkpoint" && mutation.id.startsWith("yield-"),
        )
      )
        abortedAtCheckpoint = signal!.aborted;
      return original.call(this, mutations);
    });
    try {
      await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
      expect(abortedAtCheckpoint).toBe(false);
      expect(callbacks).toBe(1);
      expect(statusAtUnwind).toBe("claimed");
      expect(createInboxStore(f.db).getItem("odysseus")).toMatchObject({
        status: "ready",
        attempts: 1,
      });
      expect(
        createInboxStore(f.db)
          .checkpoints("odysseus")
          .filter((entry) => entry.id.startsWith("yield-")),
      ).toHaveLength(1);
    } finally {
      receipt.mockRestore();
      f.db.close();
    }
  });
  test("repeated yields consume attempts and create exactly one dead-letter Action", async () => {
    const f = setup(async (req) => {
      req.autonomous!.onYield!("path:harbor");
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "cancelled",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const turnId = attempt === 1 ? "run" : `run-${attempt}`;
        if (attempt > 1)
          expect(
            f.budget.claim(
              "odysseus",
              {
                runId: turnId,
                principalId: f.principal.id,
                model: "fixture",
                billingMode: "subscription",
                purpose: "retry",
              },
              Date.now() + 600_000,
            ),
          ).not.toBeNull();
        expect(
          await runAutonomousTurn({ ...f, checkpoint: () => {} }, { ...f.input, turnId }),
        ).toMatchObject({ yielded: true, outcome: "cancelled" });
      }
      const store = createInboxStore(f.db);
      expect(store.getItem("odysseus")).toMatchObject({ status: "failed", attempts: 3 });
      expect(store.snapshot().items.filter((item) => item.queue === "actions")).toHaveLength(1);
      expect(
        f.budget.claim(
          "odysseus",
          {
            runId: "run-4",
            principalId: f.principal.id,
            model: "fixture",
            billingMode: "subscription",
            purpose: "retry",
          },
          Date.now() + 600_000,
        ),
      ).toBeNull();
      expect(f.budget.totals().normal.turns).toBe(3);
    } finally {
      f.db.close();
    }
  });
  test("completed tool receipts survive yield and reach the fresh attempt without granting authority", async () => {
    let attempt = 0;
    const completed = {
      toolName: "write",
      input: { path: "notes/harbor.md", content: "Odysseus" },
    };
    const f = setup(async (req) => {
      attempt++;
      if (attempt === 1) {
        req.bridge.emit({ type: "tool_use_start", toolUseId: "read-1", toolName: "Read" });
        req.bridge.emit({
          type: "tool_use_complete",
          toolUseId: "read-1",
          toolName: "Read",
          input: { file_path: "notes/harbor.md" },
        });
        req.bridge.emit({
          type: "tool_result",
          toolUseId: "read-1",
          output: "Odysseus",
          isError: false,
        });
        req.bridge.emit({
          type: "tool_use_start",
          toolUseId: "write-1",
          toolName: completed.toolName,
        });
        req.bridge.emit({ type: "tool_use_complete", toolUseId: "write-1", ...completed });
        req.bridge.emit({
          type: "tool_result",
          toolUseId: "write-1",
          output: "Written",
          isError: false,
        });
        req.autonomous!.onYield!("path:harbor");
      } else {
        expect(req.autonomous!.completedToolCalls).toEqual([completed]);
        expect(req.autonomous!.allowedTools).toEqual(["read"]);
        req.bridge.emit({
          type: "result",
          sessionId: "runtime",
          outcome: "success",
          isError: false,
          durationMs: 1,
          numTurns: 1,
        });
      }
    });
    try {
      await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
      expect(
        f.budget.claim(
          "odysseus",
          {
            runId: "run-2",
            principalId: f.principal.id,
            model: "fixture",
            billingMode: "subscription",
            purpose: "retry",
          },
          Date.now() + 600_000,
        ),
      ).not.toBeNull();
      await runAutonomousTurn({ ...f, checkpoint: () => {} }, { ...f.input, turnId: "run-2" });
      expect(attempt).toBe(2);
    } finally {
      f.db.close();
    }
  });
  test("a failed yield checkpoint aborts visibly and retains the lease for recovery", async () => {
    const errors: string[] = [];
    const f = setup(async (req) => {
      req.autonomous!.onYield!("path:harbor");
      expect(req.signal.aborted).toBe(true);
    });
    f.db.exec(
      "CREATE TRIGGER fixture_failed_yield BEFORE INSERT ON inbox_checkpoints BEGIN SELECT RAISE(ABORT, 'yield storage failure'); END",
    );
    try {
      expect(
        await runAutonomousTurn(
          {
            ...f,
            checkpoint: () => {},
            emit: (frame) => {
              if (frame.type === "error") errors.push(frame.code);
            },
          },
          f.input,
        ),
      ).toMatchObject({ outcome: "error", yielded: false });
      expect(errors).toContain("AUTONOMOUS_YIELD_FAILED");
      expect(createInboxStore(f.db).getItem("odysseus")).toMatchObject({
        status: "claimed",
        attempts: 1,
      });
      expect(createInboxStore(f.db).checkpoints("odysseus")).toEqual([]);
    } finally {
      f.db.close();
    }
  });
  test("yield settles actual API usage, frees unused reserves and retains completion receipts after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-yield-restart-")),
      dbPath = join(dir, "ui.db");
    let attempt = 0;
    const call = { toolName: "write", input: { path: "notes/harbor.md", content: "Odysseus" } };
    const f = setup(
      async (req) => {
        attempt++;
        if (attempt === 1) {
          req.bridge.emit({ type: "tool_use_start", toolUseId: "write", toolName: "write" });
          req.bridge.emit({ type: "tool_use_complete", toolUseId: "write", ...call });
          req.bridge.emit({
            type: "tool_result",
            toolUseId: "write",
            isError: false,
            output: "Written",
          });
          req.autonomous!.onYield!("path:harbor");
        } else expect(req.autonomous!.completedToolCalls).toEqual([call]);
        req.bridge.emit({
          type: "result",
          sessionId: "runtime",
          outcome: "success",
          isError: false,
          durationMs: 1,
          numTurns: 1,
          costUsd: 0.3,
          usage: {
            inputTokens: 100,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            perModel: {
              fixture: {
                inputTokens: 100,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                costUsd: 0.3,
              },
            },
          },
        });
      },
      true,
      { dbPath, api: true },
    );
    let db = f.db;
    try {
      expect(await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input)).toMatchObject({
        yielded: true,
        outcome: "cancelled",
      });
      expect(
        db
          .query(
            "SELECT status, reserved_cost_usd, observed_cost_usd, charged_cost_usd, charged_turns FROM inbox_budget_reservations WHERE run_id = 'run'",
          )
          .get(),
      ).toEqual({
        status: "settled",
        reserved_cost_usd: 3,
        observed_cost_usd: 0.3,
        charged_cost_usd: 0.3,
        charged_turns: 1,
      });
      db.close();
      db = createUiDb(dbPath);
      expect(createInboxStore(db).getItem("odysseus")).toMatchObject({
        status: "ready",
        attempts: 1,
      });
      expect(createInboxStore(db).checkpoints("odysseus")).toHaveLength(1);
      const budget = createInboxBudget(db, {
        config: {
          spendUsd: 5,
          turns: 100,
          emergencySpendUsd: 0,
          emergencyTurns: 0,
          timeZone: "UTC",
          unpricedUsdPerToken: 0.01,
        },
        pricing: {
          resolve: () => ({
            input: 0.003,
            output: 0.003,
            cacheRead: 0.003,
            cacheWrite: 0.003,
            estimate: false,
            source: "snapshot",
          }),
        },
      });
      expect(budget.totals().normal).toEqual({ cost: 300_000, turns: 1 });
      expect(
        budget.claim(
          "odysseus",
          {
            runId: "run-2",
            principalId: f.principal.id,
            model: "fixture",
            billingMode: "api",
            purpose: "retry",
            maximumTokens: {
              inputTokens: 1000,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
          },
          Date.now() + 600_000,
        ),
      ).not.toBeNull();
      await runAutonomousTurn(
        { ...f, db, store: createActivityStore(db), checkpoint: () => {} },
        { ...f.input, turnId: "run-2" },
      );
      expect(attempt).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const kind of ["escalation", "yield"] as const)
    for (const boundary of [true, false])
      test(`${kind} settles completed API responses with ${boundary ? "no in-flight" : "an uncertain request"} allowance`, async () => {
        const f = setup(
          async (req) => {
            req.bridge.activity?.({
              kind: "autonomous_usage",
              atToolBoundary: boundary,
              usage: {
                inputTokens: 100,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                perModel: {
                  fixture: {
                    inputTokens: 100,
                    outputTokens: 0,
                    cacheReadTokens: 0,
                    cacheCreationTokens: 0,
                  },
                },
              },
            });
            if (kind === "yield") req.autonomous!.onYield!("path:harbor");
            else req.bridge.checkpointPermission!(permission);
            expect(req.signal.aborted).toBe(true);
            // This is Claude's synthesized cancellation: no final usage.
            req.bridge.emit({
              type: "result",
              sessionId: "runtime",
              outcome: "cancelled",
              isError: false,
              durationMs: 1,
              numTurns: 0,
            });
          },
          true,
          { api: true },
        );
        try {
          await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
          expect(
            f.db
              .query(
                "SELECT observed_cost_usd, charged_cost_usd FROM inbox_budget_reservations WHERE run_id = 'run'",
              )
              .get(),
          ).toEqual({ observed_cost_usd: 0.3, charged_cost_usd: boundary ? 0.3 : 3.3 });
        } finally {
          f.db.close();
        }
      });

  test("completed checkpoint receipts never erase a larger backend-reported spend", async () => {
    const f = setup(
      async (req) => {
        req.bridge.activity?.({
          kind: "autonomous_usage",
          atToolBoundary: true,
          usage: {
            perModel: {
              fixture: {
                inputTokens: 100,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
              },
            },
          },
        });
        req.bridge.checkpointPermission!(permission);
        req.bridge.emit({
          type: "result",
          sessionId: "runtime",
          outcome: "cancelled",
          isError: false,
          durationMs: 1,
          numTurns: 0,
          costUsd: 4,
        });
      },
      true,
      { api: true },
    );
    try {
      await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
      expect(
        f.db
          .query(
            "SELECT observed_cost_usd, charged_cost_usd FROM inbox_budget_reservations WHERE run_id = 'run'",
          )
          .get(),
      ).toEqual({ observed_cost_usd: 0.3, charged_cost_usd: 4 });
    } finally {
      f.db.close();
    }
  });

  test("a crash before usage retains the full API reservation", async () => {
    const f = setup(
      async () => {
        throw new Error("fixture runtime crash");
      },
      true,
      { api: true },
    );
    try {
      await expect(runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input)).rejects.toThrow(
        "fixture runtime crash",
      );
      expect(
        f.db
          .query(
            "SELECT observed_cost_usd, charged_cost_usd FROM inbox_budget_reservations WHERE run_id = 'run'",
          )
          .get(),
      ).toEqual({ observed_cost_usd: null, charged_cost_usd: 3 });
    } finally {
      f.db.close();
    }
  });

  test("completed usage cannot release a failed checkpoint or an external cancellation", async () => {
    for (const crash of [true, false]) {
      const controller = new AbortController();
      const f = setup(
        async (req) => {
          req.bridge.activity?.({
            kind: "autonomous_usage",
            atToolBoundary: true,
            usage: {
              perModel: {
                fixture: {
                  inputTokens: 100,
                  outputTokens: 0,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                },
              },
            },
          });
          if (crash) req.bridge.checkpointPermission!(permission);
          else controller.abort();
        },
        true,
        { api: true },
      );
      try {
        const run = runAutonomousTurn(
          {
            ...f,
            checkpoint: () => {
              throw new Error("checkpoint crash");
            },
          },
          { ...f.input, signal: controller.signal },
        );
        if (crash) await expect(run).rejects.toThrow("checkpoint crash");
        else await run;
        expect(
          f.db
            .query(
              "SELECT observed_cost_usd, charged_cost_usd FROM inbox_budget_reservations WHERE run_id = 'run'",
            )
            .get(),
        ).toEqual({ observed_cost_usd: null, charged_cost_usd: 3 });
      } finally {
        f.db.close();
      }
    }
  });

  test("unsupported backends and revoked principals reject before runtime acquisition", async () => {
    let starts = 0;
    const f = setup(async () => {
      starts++;
    }, undefined);
    // setup's default enables the capability; make the absent legacy field explicit.
    delete f.backend.capabilities.autonomous;
    delete f.backend.capabilities.restrictedAutonomous;
    try {
      await expect(
        runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input),
      ).rejects.toBeInstanceOf(BackendRequestError);
      f.backend.capabilities.autonomous = true;
      // An autonomous backend without the restricted envelope is unsupported too (#676).
      await expect(runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input)).rejects.toThrow(
        "cannot run the restricted autonomous envelope",
      );
      f.backend.capabilities.restrictedAutonomous = true;
      revokePrincipal(f.db, f.principal.id, Date.now());
      await expect(
        runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input),
      ).rejects.toBeInstanceOf(BackendRequestError);
      expect(starts).toBe(0);
      expect(f.store.openRootSpans()).toEqual([]);
    } finally {
      f.db.close();
    }
  });
  test("checkpoints once, before abort; callback cannot widen tools or retain a live bridge", async () => {
    let bridge: BackendBridge | undefined;
    const snapshots: unknown[] = [];
    let observedAbort = false;
    let runtimeSignal: AbortSignal | undefined;
    const f = setup(async (req) => {
      runtimeSignal = req.signal;
      bridge = req.bridge;
      expect(Object.isFrozen(req.autonomous!.allowedTools)).toBe(true);
      req.bridge.emit({ type: "text_delta", text: "Odysseus found a harbor." });
      await requestToolPermission(req.bridge, permission, { noGrantSurface: true });
      expect(req.signal.aborted).toBe(true);
      await requestToolPermission(req.bridge, permission, { noGrantSurface: true });
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "cancelled",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    try {
      const result = await runAutonomousTurn(
        {
          ...f,
          checkpoint: (snapshot) => {
            snapshots.push(snapshot);
            observedAbort = runtimeSignal!.aborted;
          },
        },
        f.input,
      );
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({
        stateMd: "Odysseus found a harbor.",
        runId: "run",
        principalId: f.principal.id,
      });
      expect(observedAbort).toBe(false);
      expect(result).toMatchObject({ escalated: true, outcome: "cancelled" });
      bridge!.checkpointPermission!(permission);
      expect(snapshots).toHaveLength(1);
      expect(f.store.openRootSpans()).toEqual([]);
    } finally {
      f.db.close();
    }
  });
  test("checkpoint failure is visible and never becomes a grant or a success", async () => {
    const errors: string[] = [];
    let granted = false;
    const f = setup(async (req) => {
      try {
        const decision = await requestToolPermission(req.bridge, permission, {
          noGrantSurface: true,
        });
        granted = decision.behavior === "allow";
      } catch {
        /* adapter tool error */
      }
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    try {
      const result = await runAutonomousTurn(
        {
          ...f,
          checkpoint: () => {
            throw new Error("Store refused checkpoint");
          },
          emit: (frame) => {
            if (frame.type === "error") errors.push(frame.code);
          },
        },
        f.input,
      );
      expect(granted).toBe(false);
      expect(errors).toContain("AUTONOMOUS_CHECKPOINT_FAILED");
      expect(result).toMatchObject({ outcome: "error", escalated: false });
      expect(f.store.getSpan("run:turn")!.outcome).toBe("error");
    } finally {
      f.db.close();
    }
  });
  test("a checkpoint stays within 4096 UTF-8 bytes with complete code points", async () => {
    let stateMd = "";
    const f = setup(async (req) => {
      req.bridge.emit({ type: "text_delta", text: "⚓".repeat(2000) });
      await requestToolPermission(req.bridge, permission, { noGrantSurface: true });
    });
    try {
      await runAutonomousTurn(
        {
          ...f,
          checkpoint: (snapshot) => {
            stateMd = snapshot.stateMd;
          },
        },
        f.input,
      );
      expect(stateMd.length).toBeGreaterThan(0);
      expect(new TextEncoder().encode(stateMd).length).toBeLessThanOrEqual(4096);
      expect(stateMd).not.toContain("\uFFFD");
    } finally {
      f.db.close();
    }
  });
  test("the declared mode rejects resume, persistence, missing policy and missing capture", () => {
    const bridge: BackendBridge = {
      emit: () => {},
      requestPermission: async () => ({ behavior: "allow" }),
      checkpointPermission: () => {},
    };
    const req: StartTurnRequest = {
      prompt: "fixture",
      signal: new AbortController().signal,
      bridge,
      enforceAllowedTools: true,
      noGrantSurface: true,
      autonomous: {
        origin: "autonomous",
        persistence: "none",
        allowedTools: [],
        systemPromptAppend: "",
      },
    };
    expect(() => assertTurnPosture(req, true)).not.toThrow();
    expect(() => assertTurnPosture(req)).toThrow(BackendRequestError);
    expect(() => assertTurnPosture({ ...req, sessionId: "ordinary-session" }, true)).toThrow(
      BackendRequestError,
    );
    expect(() => assertTurnPosture({ ...req, noGrantSurface: false }, true)).toThrow(
      BackendRequestError,
    );
    expect(() =>
      assertTurnPosture(
        {
          ...req,
          autonomous: { ...req.autonomous!, persistence: "disk" },
        } as unknown as StartTurnRequest,
        true,
      ),
    ).toThrow(BackendRequestError);
    expect(() =>
      assertTurnPosture(
        {
          ...req,
          autonomous: { ...req.autonomous!, allowedTools: undefined },
        } as unknown as StartTurnRequest,
        true,
      ),
    ).toThrow(BackendRequestError);
    expect(() =>
      assertTurnPosture({ ...req, bridge: { ...bridge, checkpointPermission: undefined } }, true),
    ).toThrow(BackendRequestError);
  });
});

test("Activity origin filtering separates live and settled autonomous runs", async () => {
  const f = setup(async () => {});
  try {
    for (const origin of ["session", "cron", "autonomous"] as const) {
      for (const phase of ["live", "settled"] as const) {
        const id = `${origin}-${phase}`;
        f.store.startSpan({
          spanId: id,
          runId: id,
          name: "Odysseus fixture",
          kind: "turn",
          origin,
        });
        if (phase === "settled") {
          f.store.endSpan(id, { outcome: "success" });
          f.store.rollupRun(id);
        }
      }
    }
    expect(f.store.openRootSpans()).toHaveLength(3);
    const response = await createActivityRoutes(f).request("/activity/runs?origin=autonomous");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      live: Array<{ runId: string }>;
      history: Array<{ runId: string }>;
    };
    expect(body.live.map((run) => run.runId)).toEqual(["autonomous-live"]);
    expect(body.history.map((run) => run.runId)).toEqual(["autonomous-settled"]);
  } finally {
    f.db.close();
  }
});

test("Activity origin migration preserves populated spans, events, cursors and indexes", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-autonomous-migration-"));
  const path = join(dir, "ui.sqlite");
  let db = new Database(path);
  try {
    const migrations = join(import.meta.dir, "../migrations");
    db.exec(
      "CREATE TABLE _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL)",
    );
    for (const file of readdirSync(migrations)
      .filter((file) => file.endsWith(".sql") && file < "023_autonomous_activity.sql")
      .sort()) {
      db.exec(readFileSync(join(migrations, file), "utf8"));
      db.query("INSERT INTO _migrations (filename, applied_at) VALUES (?, 1)").run(file);
    }
    const old = createActivityStore(db, { writer: "fixture" });
    old.startSpan({
      spanId: "old",
      runId: "old",
      name: "Old turn",
      kind: "turn",
      origin: "session",
      principalId: "owner",
    });
    old.appendEvent("old", "fixture", { detail: "Odysseus" });
    const before = old.snapshotRun("old")!;
    expect(before.spans).toHaveLength(1);
    expect(before.events).toHaveLength(1);
    db.close();
    db = createUiDb(path);
    const current = createActivityStore(db, { writer: "fixture" });
    expect(current.snapshotRun("old")).toEqual(before);
    current.startSpan({
      spanId: "new",
      runId: "new",
      name: "Autonomous",
      kind: "turn",
      origin: "autonomous",
    });
    expect(current.getSpan("new")!.origin).toBe("autonomous");
    expect(
      db
        .query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='activity_spans'")
        .all(),
    ).toContainEqual({ name: "idx_activity_spans_open" });
    expect(current.sweepOwnOrphans()).toBe(2);
    expect(current.getSpan("new")!.outcome).toBe("interrupted");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing, expired and reused reservations refuse actual backend starts", async () => {
  let starts = 0;
  const f = setup(async (request) => {
    starts++;
    request.bridge.emit({
      type: "result",
      sessionId: "runtime",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  });
  try {
    const unreservedError = await runAutonomousTurn(
      { ...f, checkpoint: () => {} },
      { ...f.input, turnId: "unreserved" },
    ).catch((error) => error);
    expect(starts).toBe(0);
    expect(unreservedError).toBeInstanceOf(BackendRequestError);
    await runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input);
    expect(starts).toBe(1);
    await expect(runAutonomousTurn({ ...f, checkpoint: () => {} }, f.input)).rejects.toBeInstanceOf(
      BackendRequestError,
    );
    expect(starts).toBe(1);
    const s = createInboxStore(f.db);
    s.commit([{ kind: "transition", itemId: "odysseus", expectedVersion: 2, to: "ready" }]);
    f.budget.claim(
      "odysseus",
      {
        runId: "expired",
        principalId: f.principal.id,
        model: "fixture",
        billingMode: "subscription",
        purpose: "retry",
      },
      Date.now() + 600_000,
    );
    s.commit([{ kind: "transition", itemId: "odysseus", expectedVersion: 4, to: "ready" }]);
    await expect(
      runAutonomousTurn({ ...f, checkpoint: () => {} }, { ...f.input, turnId: "expired" }),
    ).rejects.toBeInstanceOf(BackendRequestError);
    expect(starts).toBe(1);
  } finally {
    f.db.close();
  }
});

for (const adapter of ["claude", "pi"] as const)
  test(`${adapter} autonomous inbox scope comes from the admitted item, not another record's run id`, async () => {
    let reached = false;
    const f = setup(async (req) => {
      reached = true;
      const list = await req.bridge.inboxList!({ view: "queue", limit: 50 });
      expect(list.items.map((item) => item.id)).toEqual(["odysseus"]);
      await expect(req.bridge.inboxGet!({ itemId: "penelope" })).rejects.toThrow(
        "outside this turn's scope",
      );
      req.bridge.emit({
        type: "result",
        sessionId: "runtime",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    });
    f.backend.id = adapter;
    const now = Date.now(),
      inbox = createInboxStore(f.db);
    try {
      inbox.ingest({
        threadId: "penelope",
        itemId: "penelope",
        dedupKey: "penelope",
        stagingId: "penelope",
        source: "share",
        stakes: 1,
        expiresAt: now + 86400000,
      });
      inbox.commit([
        {
          kind: "item",
          item: {
            id: "earlier-record",
            dedupKey: "earlier-record",
            threadId: "penelope",
            runId: f.input.turnId,
            queue: "actions",
            type: "fyi",
            status: "pending",
            version: 1,
            createdAt: now,
            updatedAt: now,
            expiresAt: now + 86400000,
            payload: {
              title: "Penelope's harbor update",
              detail: "Activity linkage is not an admission grant.",
            },
            options: [],
          },
        },
      ]);
      // SQLite storage order must not choose authority. The FYI is a valid
      // record linking to activity, but has no admitted budget item.
      f.db.query("UPDATE inbox_items SET rowid = -1 WHERE id = 'earlier-record'").run();
      const allowedTools = ["inbox_list", "inbox_get"].map((name) =>
        adapter === "claude" ? `mcp__brain-ui__${name}` : name,
      );
      await runAutonomousTurn({ ...f, checkpoint() {} }, { ...f.input, allowedTools });
      expect(reached).toBe(true);
    } finally {
      f.db.close();
    }
  });

test("an autonomous application turn releases its own boundary's private-state registration when it ends (#4301)", async () => {
  const proposal = {
    operation: "write" as const,
    path: "notes/ithaca.md",
    content: "---\ntitle: Ithaca\ntype: note\n---\nOdysseus reaches Ithaca.\n",
    expectedBaseHash: null,
  };
  let registered = () => 0,
    during = 0;
  const f = setup(async (req) => {
    during = registered();
    req.bridge.emit({
      type: "result",
      sessionId: "runtime",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  });
  registered = () => workerPrivateStateProviders(f.brainPath).length;
  f.backend.id = "pi";
  f.backend.brainApplicationPolicy = () => ({
    autoAllowed: [],
    available: ["write"],
    lock: createKeyedLock(),
  });
  const before = registered();
  try {
    await runAutonomousTurn(
      { ...f, checkpoint() {} },
      {
        ...f.input,
        allowedTools: ["write_file"],
        application: {
          approved: { toolName: "write_file", input: proposal, targetPath: proposal.path },
        },
      },
    );
    expect(during, "AUTONOMOUS_BOUNDARY_REGISTERED_WHILE_RUNNING").toBe(before + 1);
    expect(registered(), "AUTONOMOUS_BOUNDARY_RELEASED_AT_END").toBe(before);
  } finally {
    f.db.close();
  }
});

test("an autonomous turn runs the boundary's deferred boot check before any CLI launch of its admission (#4301 F37)", async () => {
  const order: string[] = [];
  const f = setup(async (req) => {
    order.push("backend");
    req.bridge.emit({
      type: "result",
      sessionId: "runtime",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  });
  try {
    await runAutonomousTurn(
      {
        ...f,
        privateIndex: {
          maskPaths: [],
          preflight: async () => {
            order.push("preflight");
          },
        },
        checkpoint() {},
      },
      f.input,
    );
    expect(order, "F37_PREFLIGHT_BEFORE_ADMISSION_LAUNCHES").toEqual(["preflight", "backend"]);
  } finally {
    f.db.close();
  }
});

test("an autonomous turn's index outcome commits before the transaction that writes its terminal (#2814, #2835)", async () => {
  const proposal = {
    operation: "write" as const,
    path: "notes/ithaca.md",
    content: "---\ntitle: Ithaca\ntype: note\n---\nOdysseus reaches Ithaca.\n",
    expectedBaseHash: null,
  };
  let applied: unknown;
  const f = setup(async (req) => {
    applied = await req.bridge.applyBrain!(proposal);
    req.bridge.emit({
      type: "result",
      sessionId: "runtime",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  });
  // Activity writes resolve only once committed, as the write worker's do;
  // the index flush holds them, as a commit waiting on fsync would.
  let holding = false;
  const queued: (() => void)[] = [];
  const writes = Object.create(f.store) as typeof f.store;
  for (const name of ACTIVITY_WRITE_METHODS)
    Object.defineProperty(writes, name, {
      value: (...args: unknown[]) => {
        const commit = () =>
          Reflect.apply(f.store[name] as (...values: unknown[]) => unknown, f.store, args);
        if (!holding && !queued.length) return Promise.resolve(commit());
        return new Promise((resolve) => queued.push(() => resolve(commit())));
      },
    });
  const real = boundaryPlanner(createFixtureHostBoundary({ brainPath: f.brainPath }));
  const applicationPlanner: ApplicationPlanner = {
    ...real,
    async index() {
      holding = true;
      throw new Error("maintenance worker timed out");
    },
  };
  f.backend.id = "pi";
  f.backend.brainApplicationPolicy = () => ({
    autoAllowed: [],
    available: ["write"],
    lock: createKeyedLock(),
  });
  try {
    let done = false;
    const running = runAutonomousTurn(
      { ...f, store: writes, applicationPlanner, checkpoint() {} },
      {
        ...f.input,
        allowedTools: ["write_file"],
        application: {
          approved: { toolName: "write_file", input: proposal, targetPath: proposal.path },
        },
      },
    ).finally(() => {
      done = true;
    });
    await until(() => holding, "index maintenance hold entered", 2_000);
    expect(holding).toBe(true);
    await Bun.sleep(100);
    expect(done, "AUTONOMOUS_TERMINAL_WAITS_FOR_INDEX_OUTCOME").toBe(false);
    expect(f.store.getSpan("run:turn")?.outcome ?? null).toBeNull();
    holding = false;
    for (const commit of queued.splice(0)) commit();
    await running;
    expect(applied).toMatchObject({ ok: true, indexStatus: "pending" });
    const events = f.store.snapshotRun("run")!.events.map((event) => event.eventType);
    expect(events.indexOf("brain_application_index")).toBeGreaterThan(
      events.indexOf("brain_application"),
    );
    expect(f.store.getSpan("run:turn")!.outcome).not.toBeNull();
  } finally {
    f.db.close();
  }
});

/**
 * #5540 F4: the launcher refuses a worker launch that would bind a Google
 * home. An autonomous run so refused records that cause durably, as an
 * interactive turn does: on its run record through the recorder's finish, and
 * in one structured log line naming the setting and the home, never a path.
 * pi throws the refusal out of its turn; Claude reports it in an error frame,
 * whose message alone is matched against what the host's own names compose.
 */
describe("an autonomous run the launcher refused for a Google home", () => {
  const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
  function refusedSetup(
    report: (request: StartTurnRequest, refusal: WorkerPrivateHomeError) => Promise<void>,
  ) {
    let refusal!: WorkerPrivateHomeError;
    const f = setup(async (request) => report(request, refusal));
    const home = join(f.brainPath, "..", "google-home");
    mkdirSync(home, { mode: 0o700 });
    const dispose = registerWorkerPrivateHomes(f.brainPath, {
      homes: [{ path: home, name: CONFIGURED }],
      settings: [{ setting: "BRAIN_UI_EXEC_WRAPPER", path: join(home, "token.enc") }],
    });
    refusal = new WorkerPrivateHomeError("BRAIN_UI_EXEC_WRAPPER", CONFIGURED, true);
    const logs: { severityText?: string; body?: unknown; attributes?: Record<string, unknown> }[] =
      [];
    return {
      f,
      home,
      dispose,
      refusal,
      logs,
      log: {
        emit: (record: (typeof logs)[number]) => {
          logs.push(record);
        },
      },
    };
  }
  const recorded = (db: Database) =>
    db
      .query(
        "SELECT outcome, outcome_reason AS reason FROM activity_spans WHERE parent_span_id IS NULL",
      )
      .get();

  for (const [via, report] of [
    [
      "thrown out of the backend's turn (pi)",
      async (_request: StartTurnRequest, refusal: WorkerPrivateHomeError) => {
        throw refusal;
      },
    ],
    [
      "reported in an error frame (Claude)",
      async (request: StartTurnRequest, refusal: WorkerPrivateHomeError) => {
        request.bridge.emit({ type: "error", code: "CLAUDE_ERROR", message: refusal.message });
      },
    ],
  ] as const)
    test(`a refusal ${via} is the run's recorded cause and one structured log line, naming the setting and the home`, async () => {
      const { f, home, dispose, refusal, logs, log } = refusedSetup(report);
      try {
        const settled = await runAutonomousTurn(
          { ...f, log: log as never, checkpoint() {} },
          f.input,
        ).then(
          (result) => result.outcome,
          () => "rejected",
        );
        expect(["error", "rejected"], `AUTONOMOUS_HOME_REFUSAL_FAILS_THE_RUN: ${via}`).toContain(
          settled,
        );
        // Before #5540 F4, the run ended in error with no reason: the recorder ignores error frames.
        expect(recorded(f.db), `AUTONOMOUS_HOME_REFUSAL_RECORDED_ON_THE_RUN: ${via}`).toEqual({
          outcome: "error",
          reason: refusal.message,
        });
        const lines = logs.filter((line) => line.attributes?.reason === "worker_private_home");
        expect(
          lines.map((line) => line.attributes),
          `AUTONOMOUS_HOME_REFUSAL_LOGGED_ONCE: ${via}`,
        ).toEqual([
          {
            reason: "worker_private_home",
            turnId: "run",
            subject: "BRAIN_UI_EXEC_WRAPPER",
            home: CONFIGURED,
          },
        ]);
        expect(
          JSON.stringify(logs),
          `AUTONOMOUS_HOME_REFUSAL_LOG_NEVER_NAMES_A_PATH: ${via}`,
        ).not.toContain(home);
      } finally {
        dispose();
        f.db.close();
      }
    });

  test("an error frame that is not exactly a refusal the host composes is never recorded as the run's cause", async () => {
    const { f, dispose, refusal, logs, log } = refusedSetup(async (request, composed) => {
      request.bridge.emit({
        type: "error",
        code: "CLAUDE_ERROR",
        message: `${composed.message} Odysseus adds a line.`,
      });
    });
    try {
      await runAutonomousTurn({ ...f, log: log as never, checkpoint() {} }, f.input).catch(
        () => {},
      );
      expect(recorded(f.db), "UNRECOGNIZED_ERROR_FRAME_NOT_RECORDED").toEqual({
        outcome: "error",
        reason: null,
      });
      expect(
        logs.filter((line) => line.attributes?.reason === "worker_private_home"),
        "UNRECOGNIZED_ERROR_FRAME_NOT_LOGGED",
      ).toEqual([]);
      expect(refusal.message.length).toBeGreaterThan(0);
    } finally {
      dispose();
      f.db.close();
    }
  });
});
