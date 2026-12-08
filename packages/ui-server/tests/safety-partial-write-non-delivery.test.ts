/** Partial-write non-delivery settlement, synchronous per-ID latch, and controlled-clock hook sync (#4514, #4940). */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createUiDb } from "../src/db/client";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { SafetyHistory } from "../src/governance/safety-history";
import { SafetyRecordingUnavailable } from "../src/governance/safety-store";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { createPermissionGate } from "../../ui-backend-pi/src/permission-gate";
import { createTurnContext } from "../../ui-backend-pi/src/turn-context";
import { createPiWorkerRpcDispatcher } from "../../ui-backend-pi/src/worker-rpc";
import { safetyHistoryFixture } from "./helpers/safety-history-fixture";

type Fixture = Awaited<ReturnType<typeof safetyHistoryFixture>>;

const PINNED_CLOCK = new Date("2026-07-12T12:00:00.000Z").getTime();

afterEach(() => {
  setSystemTime();
});

/**
 * Deterministic timer controller for `setTimeout`/`clearTimeout` + `setSystemTime`.
 * Restores complete property descriptors on exit so a regressed wall-clock
 * timeout inside `safetyEnd` fires synchronously when `advance(ms)` passes it (#4940).
 */
function installControlledTimers(startMs: number) {
  let now = startMs;
  setSystemTime(now);
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  const setDesc = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const clearDesc = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    writable: true,
    value: ((fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      const id = nextId++;
      tasks.set(id, {
        due: now + Math.max(0, Number(delay) || 0),
        fn: () => fn(...args),
      });
      return {
        id,
        unref() {
          return this;
        },
        ref() {
          return this;
        },
      } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    writable: true,
    value: ((handle: unknown) => {
      const id = typeof handle === "number" ? handle : (handle as { id?: number } | null)?.id;
      if (typeof id === "number") tasks.delete(id);
    }) as typeof clearTimeout,
  });
  return {
    advance(ms: number) {
      now += ms;
      setSystemTime(now);
      for (;;) {
        let earliestId: number | undefined;
        let earliestDue = Infinity;
        for (const [id, task] of tasks) {
          if (task.due <= now && task.due < earliestDue) {
            earliestDue = task.due;
            earliestId = id;
          }
        }
        if (earliestId === undefined) break;
        const task = tasks.get(earliestId)!;
        tasks.delete(earliestId);
        task.fn();
      }
    },
    restore() {
      if (setDesc) Object.defineProperty(globalThis, "setTimeout", setDesc);
      if (clearDesc) Object.defineProperty(globalThis, "clearTimeout", clearDesc);
    },
  };
}

function installObligationFailure(f: Fixture) {
  f.db.exec(
    "CREATE TRIGGER odysseus_fail_obligation BEFORE INSERT ON safety_obligations BEGIN SELECT RAISE(ABORT, 'Odysseus harbour storage busy'); END;",
  );
}

function clearObligationFailure(f: Fixture) {
  f.db.exec("DROP TRIGGER IF EXISTS odysseus_fail_obligation;");
}

function reviewBody(f: Fixture, occurrenceId: string) {
  const state = f.writes.safety(null, "ithaca");
  return {
    version: 1 as const,
    session: state.session!,
    occurrenceId,
    expectedEvidenceRevision: state.evidenceRevision,
    verdict: "safe" as const,
  };
}

async function prepareReview(f: Fixture, occurrenceId: string) {
  const origin = f.url.replace("ws:", "http:").replace("/ws", "");
  const response = await fetch(`${origin}/api/sessions/ithaca/safety/reviews/prepare`, {
    method: "POST",
    headers: { cookie: f.cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(reviewBody(f, occurrenceId)),
  });
  return { status: response.status, result: await response.json() };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("partial write (occurrence commits, obligation insert fails) settles to zero unresolved after recovery, sole denial, and restart", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const controller = new AbortController();
    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: controller.signal,
    });
    const independent = await f.add("connection", true);
    installObligationFailure(f);

    collector.admitting?.("fetch", "WebFetch");
    let caught: unknown;
    try {
      await collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SafetyRecordingUnavailable);
    // Partial write: the fetch occurrence committed, its obligation did not, and the collection has no gap.
    expect(
      f.db
        .query(
          "SELECT COUNT(*) n FROM safety_records WHERE kind='occurrence' AND source='web_fetch'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(f.db.query("SELECT COUNT(*) n FROM safety_obligations").get()).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
    ).toEqual({ failure: null });
    // Before turn settlement, the partial-write occurrence remains conservatively unresolved.
    expect(f.writes.safety(null, "ithaca").unresolvedCount).toBe(2);

    // Storage recovers, backend records its explicit sole denial, and the turn ends.
    clearObligationFailure(f);
    await collector.refused?.("fetch", true);
    await f.writes.safetyEnd("voyage");

    const liveProjection = f.writes.safety(null, "ithaca");
    expect(
      liveProjection.unresolvedCount,
      "PARTIAL_WRITE_SOLE_DENIAL_CONTRIBUTES_ZERO_UNRESOLVED",
    ).toBe(1);
    expect(liveProjection.earliestUnresolvedId).toBe(independent.id);

    // Verify HTTP history read (both nonDelivery=1 and legacy default) and owner review controls.
    const http = await f.get("?nonDelivery=1");
    expect(http.status).toBe(200);
    const body = (await http.json()) as {
      projection: { unresolvedCount: number; earliestUnresolvedId: string | null };
      records: Array<{
        kind: string;
        id?: string;
        occurrenceId?: string;
        source?: string;
        state?: string;
      }>;
    };
    expect(body.projection.unresolvedCount).toBe(1);
    expect(body.projection.earliestUnresolvedId).toBe(independent.id);
    const fetchOcc = body.records.find((r) => r.kind === "occurrence" && r.source === "web_fetch");
    expect(fetchOcc).toBeDefined();
    expect(body.records).toContainEqual(
      expect.objectContaining({
        kind: "exposure",
        occurrenceId: fetchOcc!.occurrenceId,
        state: "not_delivered",
      }),
    );
    expect(body.records.some((r) => r.kind === "safe_decision")).toBe(false);

    // Review control refuses an owner verdict on the refused non-delivered fetch.
    const review = await prepareReview(f, fetchOcc!.occurrenceId!);
    expect(review.status).toBe(409);
    expect(review.result.receipt.reason).toBe("not_finalized");

    // Restart reader against the same SQLite database and verify full replay parity.
    const restarted = createUiDb(f.path);
    try {
      const history = new SafetyHistory(
        restarted,
        () => true,
        async () => {},
      );
      const page = await history.read(
        f.principal,
        { sessionId: "ithaca" },
        null,
        50,
        true,
        true,
        true,
      );
      expect(page.projection.unresolvedCount).toBe(1);
      expect(page.projection.earliestUnresolvedId).toBe(independent.id);
      expect(page.records.filter((r) => r.kind === "occurrence")).toHaveLength(2);
      expect(page.records.filter((r) => r.kind === "exposure").map((r) => r.state)).toEqual([
        "not_delivered",
      ]);
      expect(page.records.some((r) => r.kind === "safe_decision")).toBe(false);

      const legacy = await history.read(f.principal, { sessionId: "ithaca" });
      expect(legacy.projection.unresolvedCount).toBe(1);
      expect(legacy.records.filter((r) => r.kind === "exposure").map((r) => r.state)).toEqual([
        "interrupted_unknown",
      ]);
    } finally {
      restarted.close();
    }
  } finally {
    await f.close();
  }
});

test("partial write sole denial restores normal restriction when no other input exists", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: new AbortController().signal,
    });
    installObligationFailure(f);
    collector.admitting?.("fetch", "WebFetch");
    await expect(
      collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" }),
    ).rejects.toThrow(SafetyRecordingUnavailable);
    clearObligationFailure(f);
    await collector.refused?.("fetch", true);
    await f.writes.safetyEnd("voyage");

    const projection = f.writes.safety(null, "ithaca");
    expect(projection.unresolvedCount).toBe(0);
    expect(projection.restriction).toBe("normal");
    expect(projection.reasons).toEqual([]);
  } finally {
    await f.close();
  }
});

test("contradiction race 1: loss reported while begin() is queued retains unresolved restriction (partial and full write)", async () => {
  for (const mode of ["partial", "full"] as const) {
    const f = await safetyHistoryFixture();
    try {
      const observeGate = deferred();
      const collector = createSafetyCollector(f.db, f.writes, {
        turnId: "voyage",
        bindingId: f.bindingId,
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: new AbortController().signal,
        referenceReads: {
          async observeResult() {
            await observeGate.promise;
          },
        },
      });
      if (mode === "partial") installObligationFailure(f);

      collector.admitting?.("fetch", "WebFetch");
      // begin() is queued in serial(), so operations.get("fetch") does not exist yet.
      const beginning = collector.begin("fetch", "WebFetch", {
        url: "https://ithaca.example/harbour",
      });
      // Loss arrives synchronously while begin() is still queued!
      const losing = collector.lost!(
        "fetch",
        "WebFetch",
        new Error("Odysseus malformed fetch report"),
      );
      await beginning.catch(() => {});
      if (mode === "partial") clearObligationFailure(f);
      // Explicit denial arrives while loss observation is still pending.
      const refusing = collector.refused!("fetch", true);
      observeGate.resolve();
      await Promise.all([losing.catch(() => {}), refusing]);
      await f.writes.safetyEnd("voyage");

      const projection = f.writes.safety(null, "ithaca");
      expect(projection.unresolvedCount, `LOSS_WHILE_BEGIN_QUEUED_STAYS_UNRESOLVED_${mode}`).toBe(
        1,
      );
      expect(projection.restriction).toBe("restricted");

      const restarted = createUiDb(f.path);
      try {
        const page = await new SafetyHistory(
          restarted,
          () => true,
          async () => {},
        ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
        expect(page.projection.unresolvedCount).toBe(1);
        expect(
          page.records.filter((r) => r.kind === "exposure" && r.state === "not_delivered"),
          `NO_NOT_DELIVERED_AFTER_LOSS_${mode}`,
        ).toEqual([]);
      } finally {
        restarted.close();
      }
    } finally {
      await f.close();
    }
  }
});

test("contradiction race 2: finalized result queued behind denial retains unresolved restriction (partial and full write)", async () => {
  for (const mode of ["partial", "full"] as const) {
    const f = await safetyHistoryFixture();
    try {
      const collector = createSafetyCollector(f.db, f.writes, {
        turnId: "voyage",
        bindingId: f.bindingId,
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: new AbortController().signal,
      });
      if (mode === "partial") installObligationFailure(f);

      collector.admitting?.("fetch", "WebFetch");
      if (mode === "partial") {
        await expect(
          collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" }),
        ).rejects.toThrow(SafetyRecordingUnavailable);
        clearObligationFailure(f);
      } else {
        await collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" });
      }

      // Enqueue denial and immediately queue a finalized result behind it before denial settles.
      const refusing = collector.refused!("fetch", true);
      const resulting = collector.result(
        "fetch",
        "WebFetch",
        "Odysseus harbour cargo manifest",
        true,
      );
      await Promise.all([refusing, resulting.catch(() => {})]);
      await f.writes.safetyEnd("voyage");

      const projection = f.writes.safety(null, "ithaca");
      expect(
        projection.unresolvedCount,
        `FINALIZED_RESULT_BEHIND_DENIAL_STAYS_UNRESOLVED_${mode}`,
      ).toBe(1);
      expect(projection.restriction).toBe("restricted");

      const restarted = createUiDb(f.path);
      try {
        const page = await new SafetyHistory(
          restarted,
          () => true,
          async () => {},
        ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
        expect(page.projection.unresolvedCount).toBe(1);
        expect(
          page.records.filter((r) => r.kind === "exposure" && r.state === "not_delivered"),
          `NO_NOT_DELIVERED_WHEN_RESULT_QUEUED_${mode}`,
        ).toEqual([]);
      } finally {
        restarted.close();
      }
    } finally {
      await f.close();
    }
  }
});

test("contradiction race 3: lost reference read waiting for observation commit retains unresolved restriction", async () => {
  for (const mode of ["partial", "full"] as const) {
    for (const lostId of ["fetch", "other_ref_read"] as const) {
      const f = await safetyHistoryFixture();
      try {
        const enteredObserve = deferred();
        const releaseObserve = deferred();
        const collector = createSafetyCollector(f.db, f.writes, {
          turnId: "voyage",
          bindingId: f.bindingId,
          backendId: "claude",
          sessionId: () => "ithaca",
          shellProxied: () => true,
          signal: new AbortController().signal,
          referenceReads: {
            async observeResult(_turnId, _toolCallId, tool) {
              if (tool === "reference_read" || tool === "mcp__brain-ui__reference_read") {
                enteredObserve.resolve();
                await releaseObserve.promise;
              }
            },
          },
        });
        if (mode === "partial") installObligationFailure(f);
        collector.admitting?.("fetch", "WebFetch");
        if (mode === "partial") {
          await expect(
            collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" }),
          ).rejects.toThrow(SafetyRecordingUnavailable);
          clearObligationFailure(f);
        } else {
          await collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" });
        }

        // Start lost reference read and hold it inside observeResult before safetyFail runs.
        const losing = collector.lost!(
          lostId,
          "reference_read",
          new Error("Odysseus lost reference report"),
        );
        await enteredObserve.promise;
        expect(
          f.db.query("SELECT failure FROM safety_collections WHERE turn_id='voyage'").get(),
        ).toEqual({ failure: null });

        // Denial and turn end arrive while observeResult is still waiting to commit.
        await collector.refused!("fetch", true);
        const ending = f.writes.safetyEnd("voyage");
        await f.writer.idle();
        expect(
          f.db.query("SELECT ended FROM safety_collections WHERE turn_id='voyage'").get(),
        ).toEqual({ ended: 0 });

        releaseObserve.resolve();
        await Promise.all([losing.catch(() => {}), ending]);

        const projection = f.writes.safety(null, "ithaca");
        expect(
          projection.unresolvedCount,
          `LOST_REFERENCE_READ_WAITING_OBSERVE_STAYS_UNRESOLVED_${mode}_${lostId}`,
        ).toBe(1);
        expect(projection.restriction).toBe("restricted");

        const restarted = createUiDb(f.path);
        try {
          const page = await new SafetyHistory(
            restarted,
            () => true,
            async () => {},
          ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
          expect(page.projection.unresolvedCount).toBe(1);
          expect(
            page.records.filter((r) => r.kind === "exposure" && r.state === "not_delivered"),
            `NO_NOT_DELIVERED_AFTER_LOST_REFERENCE_READ_${mode}_${lostId}`,
          ).toEqual([]);
        } finally {
          restarted.close();
        }
      } finally {
        await f.close();
      }
    }
  }
});

test("controlled-clock late denial (#4940): safetyEnd synchronizes with held PreToolUse begin() hook past 1s and settles sole denial", async () => {
  setSystemTime(PINNED_CLOCK);
  const f = await safetyHistoryFixture(true, true);
  try {
    const controller = new AbortController();
    const obligeEntered = deferred();
    const releaseOblige = deferred();
    const originalOblige = f.writes.safetyOblige;
    installObligationFailure(f);
    f.writes.safetyOblige = async (...args) => {
      obligeEntered.resolve();
      await releaseOblige.promise;
      return originalOblige(...args);
    };

    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: controller.signal,
      stop: (error) => controller.abort(error),
    });

    const { hooks } = createPermissionWiring({
      req: {
        prompt: "Fetch the Ithaca harbour report",
        signal: controller.signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "deny", message: "Odysseus declines." }),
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

    const preToolUse = hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
    const hookPromise = preToolUse(
      {
        hook_event_name: "PreToolUse",
        tool_name: "WebFetch",
        tool_use_id: "fetch",
        tool_input: { url: "https://ithaca.example/harbour" },
        cwd: f.root,
        session_id: "ithaca",
        transcript_path: "",
      },
      undefined,
      { signal: controller.signal },
    );

    // Wait until firstTaint committed and safetyOblige is held inside the PreToolUse hook.
    await obligeEntered.promise;
    expect(
      f.db
        .query(
          "SELECT COUNT(*) n FROM safety_records WHERE kind='occurrence' AND source='web_fetch'",
        )
        .get(),
    ).toEqual({ n: 1 });

    // Start turn teardown concurrently while the begin() hook is held.
    const timers = installControlledTimers(PINNED_CLOCK);
    try {
      const ending = f.writes.safetyEnd("voyage");
      // Advance controlled timers + clock well past the former 1-second wait.
      timers.advance(2500);
      await f.writer.idle();
      expect(
        f.db.query("SELECT ended FROM safety_collections WHERE turn_id='voyage'").get(),
        "SAFETY_END_WAITS_FOR_PENDING_BEGIN_HOOK",
      ).toEqual({ ended: 0 });

      // Release safetyOblige (hits fail_oblige trigger -> partial write) then recover storage.
      releaseOblige.resolve();
      const hookOutput = await hookPromise;
      expect(hookOutput).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
        },
      });
      // Advance controlled timers + clock again before completing; storage recovers.
      timers.advance(2500);
      clearObligationFailure(f);
      await ending;
    } finally {
      timers.restore();
    }

    expect(
      f.db.query("SELECT ended, failure FROM safety_collections WHERE turn_id='voyage'").get(),
    ).toEqual({ ended: 1, failure: null });
    const projection = f.writes.safety(null, "ithaca");
    expect(projection.unresolvedCount, "CONTROLLED_CLOCK_LATE_DENIAL_SETTLES_NOT_DELIVERED").toBe(
      0,
    );
    expect(projection.restriction).toBe("normal");

    const restarted = createUiDb(f.path);
    try {
      const page = await new SafetyHistory(
        restarted,
        () => true,
        async () => {},
      ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
      expect(page.projection.unresolvedCount).toBe(0);
      expect(page.records.filter((r) => r.kind === "occurrence")).toHaveLength(1);
      expect(page.records.filter((r) => r.kind === "exposure").map((r) => r.state)).toEqual([
        "not_delivered",
      ]);
      expect(page.records.some((r) => r.kind === "safe_decision")).toBe(false);
    } finally {
      restarted.close();
    }
  } finally {
    await f.close();
  }
});

test("controlled-clock late denial controls: contradictory result, reused ID, and non-denial refusal stay restricted", async () => {
  for (const variant of ["contradictory_result", "reused_id", "non_denial_refusal"] as const) {
    setSystemTime(PINNED_CLOCK);
    const f = await safetyHistoryFixture();
    try {
      const controller = new AbortController();
      const obligeEntered = deferred();
      const releaseOblige = deferred();
      const originalOblige = f.writes.safetyOblige;
      installObligationFailure(f);
      f.writes.safetyOblige = async (...args) => {
        obligeEntered.resolve();
        await releaseOblige.promise;
        return originalOblige(...args);
      };

      const collector = createSafetyCollector(f.db, f.writes, {
        turnId: "voyage",
        bindingId: f.bindingId,
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: controller.signal,
        stop: (error) => controller.abort(error),
      });

      const { hooks } = createPermissionWiring({
        req: {
          prompt: "Fetch the Ithaca harbour report",
          signal: controller.signal,
          bridge: {
            emit() {},
            requestPermission: async () => ({ behavior: "deny", message: "Odysseus declines." }),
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

      const preToolUse = hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
      const hookPromise = preToolUse(
        {
          hook_event_name: "PreToolUse",
          tool_name: "WebFetch",
          tool_use_id: "fetch",
          tool_input: { url: "https://ithaca.example/harbour" },
          cwd: f.root,
          session_id: "ithaca",
          transcript_path: "",
        },
        undefined,
        { signal: controller.signal },
      );

      await obligeEntered.promise;
      const timers = installControlledTimers(PINNED_CLOCK);
      try {
        const ending = f.writes.safetyEnd("voyage");
        timers.advance(2500);

        let extra: Promise<unknown> = Promise.resolve();
        if (variant === "contradictory_result") {
          extra = collector
            .result("fetch", "WebFetch", "Odysseus unexpected fetch body", true)
            .catch(() => {});
        } else if (variant === "reused_id") {
          collector.admitting?.("fetch", "WebFetch");
        } else {
          extra = collector.refused!("fetch", false);
        }

        releaseOblige.resolve();
        await hookPromise;
        clearObligationFailure(f);
        await Promise.all([extra, ending]);
      } finally {
        timers.restore();
      }

      const projection = f.writes.safety(null, "ithaca");
      expect(
        projection.unresolvedCount,
        `CONTROLLED_CLOCK_CONTROL_STAYS_UNRESOLVED_${variant}`,
      ).toBe(1);
      expect(projection.restriction).toBe("restricted");

      const restarted = createUiDb(f.path);
      try {
        const page = await new SafetyHistory(
          restarted,
          () => true,
          async () => {},
        ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
        expect(page.projection.unresolvedCount).toBe(1);
        expect(
          page.records.filter((r) => r.kind === "exposure" && r.state === "not_delivered"),
          `NO_NOT_DELIVERED_CONTROL_${variant}`,
        ).toEqual([]);
      } finally {
        restarted.close();
      }
    } finally {
      await f.close();
    }
  }
});

test("Pi permission gate synchronizes held partial-write begin() hook with safetyEnd", async () => {
  setSystemTime(PINNED_CLOCK);
  const f = await safetyHistoryFixture();
  try {
    const controller = new AbortController();
    const obligeEntered = deferred();
    const releaseOblige = deferred();
    const originalOblige = f.writes.safetyOblige;
    installObligationFailure(f);
    f.writes.safetyOblige = async (...args) => {
      obligeEntered.resolve();
      await releaseOblige.promise;
      return originalOblige(...args);
    };

    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "pi",
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: controller.signal,
      stop: (error) => controller.abort(error),
    });

    let toolCallHandler: ((event: any) => Promise<any>) | undefined;
    const gate = createPermissionGate({
      turn: {
        ...createTurnContext(),
        signal: controller.signal,
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "deny", message: "Odysseus declines." }),
          inputSafety: collector,
        },
      },
      allowedTools: new Set(["WebFetch"]),
      confirmPatterns: [],
    });
    const register = typeof gate === "function" ? gate : gate.factory;
    register({
      on(name: string, fn: (event: any) => Promise<any>) {
        if (name === "tool_call") toolCallHandler = fn;
      },
    } as never);

    const hookPromise = toolCallHandler!({
      toolCallId: "fetch",
      toolName: "WebFetch",
      input: { url: "https://ithaca.example/harbour" },
    });

    await obligeEntered.promise;
    const timers = installControlledTimers(PINNED_CLOCK);
    try {
      const ending = f.writes.safetyEnd("voyage");
      timers.advance(2500);
      await f.writer.idle();
      expect(
        f.db.query("SELECT ended FROM safety_collections WHERE turn_id='voyage'").get(),
      ).toEqual({ ended: 0 });

      releaseOblige.resolve();
      const answer = await hookPromise;
      expect(answer).toMatchObject({ block: true });
      clearObligationFailure(f);
      await ending;
    } finally {
      timers.restore();
    }

    expect(f.writes.safety(null, "ithaca").unresolvedCount).toBe(0);
    expect(f.writes.safety(null, "ithaca").restriction).toBe("normal");
  } finally {
    await f.close();
  }
});

test("endSafetyCollection never appends not_delivered rows to retired turns, retired chats, or stale generations (#4514)", async () => {
  for (const mode of ["retired_turn", "retired_chat", "stale_generation"] as const) {
    const f = await safetyHistoryFixture();
    try {
      const controller = new AbortController();
      installObligationFailure(f);
      const collector = createSafetyCollector(f.db, f.writes, {
        turnId: "voyage",
        bindingId: f.bindingId,
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: controller.signal,
        stop: (error) => controller.abort(error),
      });
      collector.admitting?.("fetch", "WebFetch");
      await expect(
        collector.begin("fetch", "WebFetch", { url: "https://ithaca.example/harbour" }),
      ).rejects.toBeInstanceOf(SafetyRecordingUnavailable);
      await collector.refused!("fetch", true);
      clearObligationFailure(f);

      if (mode === "retired_turn" || mode === "retired_chat") {
        f.db
          .query(
            "INSERT INTO chat_lifecycles(id, kind, principal_id, backend_id, generation, operation_id, retired_at) VALUES('lc-ithaca', 'session', ?, 'claude', 2, 'op-ithaca', ?)",
          )
          .run(f.principal.id, PINNED_CLOCK);
        if (mode === "retired_turn") {
          f.db
            .query(
              "INSERT INTO safety_retired_turns(turn_id, lifecycle_id) VALUES('voyage', 'lc-ithaca')",
            )
            .run();
        } else {
          f.db
            .query(
              "INSERT INTO chat_retired_identities(kind, id, lifecycle_id) VALUES('session', 'ithaca', 'lc-ithaca')",
            )
            .run();
        }
      } else {
        const ownerId = "odysseus-owner";
        f.db
          .query(
            "INSERT INTO dialogue_owners(id, principal_id, session_id, generation, coverage, created_at) VALUES(?, ?, 'ithaca', 1, 'complete', ?)",
          )
          .run(ownerId, f.principal.id, PINNED_CLOCK);
        f.db
          .query(
            "UPDATE safety_collections SET history_owner_id=?, generation='1' WHERE turn_id='voyage'",
          )
          .run(ownerId);
        f.db.query("UPDATE dialogue_owners SET generation = 2 WHERE id=?").run(ownerId);
      }

      await f.writes.safetyEnd("voyage");
      expect(
        f.db.query("SELECT COUNT(*) n FROM safety_records WHERE kind='exposure'").get(),
        `NO_NOT_DELIVERED_ON_${mode}`,
      ).toEqual({ n: 0 });
    } finally {
      await f.close();
    }
  }
});

test("governed Pi worker RPC settles sole-admission partial-write fetch denial after stop aborts turn.signal (#4514)", async () => {
  const f = await safetyHistoryFixture();
  try {
    const controller = new AbortController();
    installObligationFailure(f);
    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "pi",
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: controller.signal,
      stop: (error) => controller.abort(error),
    });

    const turn = {
      ...createTurnContext(),
      signal: controller.signal,
      bridge: {
        emit() {},
        requestPermission: async () => ({
          behavior: "deny" as const,
          message: "Odysseus declines.",
        }),
        inputSafety: collector,
      },
    };
    const dispatch = createPiWorkerRpcDispatcher({
      brainPath: f.root,
      turn,
      allowedTools: new Set(["WebFetch"]),
      confirmPatterns: [],
      grants: new Map(),
      releases: new Map(),
      workerLock: undefined,
      admitTool() {},
      executed() {
        return { admitted: false, ran: false };
      },
      autonomous: false,
      sandbox: { profile: "governed" },
      workerSandbox: undefined,
      observeFile() {
        return null;
      },
      nativeVersions: new Map(),
      relayed: false,
      agentDir: f.root,
      agentFiles: {},
      live: () => {
        if (controller.signal.aborted)
          throw new Error("Pi worker RPC refused: turn is inactive, cancelled or revoked.");
      },
    } as never);

    const rejected = await dispatch({
      type: "rpc",
      id: 1,
      method: "permission",
      toolCallId: "fetch",
      toolName: "WebFetch",
      input: { url: "https://ithaca.example/harbour" },
    }).catch((error: Error) => error);
    expect((rejected as Error).message, "PI_WORKER_RPC_REJECTS_AFTER_STOP_ABORT").toContain(
      "inactive, cancelled or revoked",
    );
    expect(controller.signal.aborted).toBe(true);

    clearObligationFailure(f);
    await f.writes.safetyEnd("voyage");

    const projection = f.writes.safety(null, "ithaca");
    expect(projection.unresolvedCount, "PI_WORKER_PARTIAL_WRITE_DENIAL_SETTLES_NOT_DELIVERED").toBe(
      0,
    );
    expect(projection.restriction).toBe("normal");

    const restarted = createUiDb(f.path);
    try {
      const page = await new SafetyHistory(
        restarted,
        () => true,
        async () => {},
      ).read(f.principal, { sessionId: "ithaca" }, null, 50, true, true, true);
      expect(page.projection.unresolvedCount).toBe(0);
      expect(page.records.filter((r) => r.kind === "occurrence")).toHaveLength(1);
      expect(page.records.filter((r) => r.kind === "exposure").map((r) => r.state)).toEqual([
        "not_delivered",
      ]);
    } finally {
      restarted.close();
    }
  } finally {
    await f.close();
  }
});

test("endSafetyCollection isolates non-delivery capacity failures so ended=1 and gapOwedResults still commit (#4514)", async () => {
  const f = await safetyHistoryFixture();
  try {
    const unboundBinding = crypto.randomUUID();
    await f.writes.safetyBegin({
      turnId: "unbound_voyage",
      bindingId: unboundBinding,
      sessionId: null,
      principalId: f.principal.id,
      backendId: "claude",
      at: PINNED_CLOCK,
    });
    await f.writes.safetyReady("unbound_voyage", "claude", 1);
    const controller = new AbortController();
    const collector = createSafetyCollector(f.db, f.writes, {
      turnId: "unbound_voyage",
      bindingId: unboundBinding,
      backendId: "claude",
      sessionId: () => null,
      shellProxied: () => true,
      signal: controller.signal,
      stop: (error) => controller.abort(error),
    });

    // One allowed call that still owes its result (so gapOwedResults must commit at safetyEnd).
    collector.admitting!("owed_call", "WebFetch");
    await collector.begin("owed_call", "WebFetch", { url: "https://ithaca.example/owed" });
    await collector.allowed!("owed_call");

    // One partial-write sole-admission fetch denial that qualifies for non-delivery settlement.
    installObligationFailure(f);
    collector.admitting!("partial_fetch", "WebFetch");
    const beginErr = await collector
      .begin("partial_fetch", "WebFetch", { url: "https://ithaca.example/harbour" })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(beginErr).toBeInstanceOf(Error);
    await collector.refused!("partial_fetch", true);
    clearObligationFailure(f);

    // Exhaust global unbound byte capacity via another turn's safety_pending reservation so
    // appendRecord() inside endSafetyCollection throws SafetyCapacityExhausted.
    const otherCollection = f.db
      .query("SELECT id FROM safety_collections WHERE turn_id='voyage'")
      .get() as { id: string };
    f.db
      .query("INSERT INTO safety_pending VALUES(?,?,?,?,?)")
      .run(crypto.randomUUID(), otherCollection.id, 1024, 4, 9_000_000);

    await f.writes.safetyEnd("unbound_voyage");

    const row = f.db
      .query("SELECT id, ended, failure FROM safety_collections WHERE turn_id='unbound_voyage'")
      .get() as { id: string; ended: number; failure: string | null };
    expect(row.ended, "UNBOUND_CAPACITY_STILL_ENDS_COLLECTION").toBe(1);
    expect(row.failure, "UNBOUND_CAPACITY_STILL_GAPS_OWED_RESULT").toBe("recording_failed");
    expect(
      f.db
        .query(
          "SELECT COUNT(*) n FROM safety_records WHERE collection_id=? AND kind='exposure' AND state='not_delivered'",
        )
        .get(row.id),
      "UNBOUND_CAPACITY_FAILS_CLOSED_ON_NOT_DELIVERED",
    ).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});
