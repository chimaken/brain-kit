import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { createTurnRecorder } from "../src/activity/recorder.js";
import { runActivityQuery } from "../src/activity/query.js";
import { createUiDb } from "../src/db/client.js";
import { ACTIVITY_SQL } from "../src/activity/sql.js";
import { queryPlan, recordStatements } from "./helpers/statement-recorder.js";
import { readLifecycleReceipts, seedLifecycleReceipts } from "./helpers/lifecycle-receipts.js";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle.js";
import {
  createActivityStore,
  rowToRunRollup,
  type RunRollupDbRow,
  type ActivityStore,
  type RollupPricing,
} from "../src/activity/store.js";
import type { PricingRoute } from "@schlessera/brain-ui-sdk/protocol";
import type { PricingRates } from "../src/pricing/model-pricing.js";

function freshStore(writer?: string): { store: ActivityStore; db: ReturnType<typeof createUiDb> } {
  const db = createUiDb(":memory:");
  return { store: createActivityStore(db, { writer }), db };
}

function startTurn(store: ActivityStore, runId = "run-1", sessionId = "sess-1") {
  return store.startSpan({
    spanId: `${runId}-root`,
    runId,
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId,
  });
}

describe("activity store: spans and ordering", () => {
  test("span tree round-trips with per-run seq ordering", () => {
    const { store } = freshStore();
    startTurn(store);
    store.startSpan({
      spanId: "tool-1",
      runId: "run-1",
      parentSpanId: "run-1-root",
      name: "execute_tool Read",
      kind: "tool",
      origin: "session",
      sessionId: "sess-1",
    });
    store.endSpan("tool-1", { outcome: "success" });
    store.endSpan("run-1-root", {
      outcome: "success",
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01, model: "claude-fable-5" },
    });

    const snap = store.snapshotRun("run-1")!;
    expect(snap.spans.map((s) => s.spanId)).toEqual(["run-1-root", "tool-1"]);
    expect(snap.highWaterSeq).toBe(4); // two starts + two ends
    expect(snap.spans[1]!.parentSpanId).toBe("run-1-root");
    expect(snap.spans[0]!.usage.costUsd).toBe(0.01);

    const changes = store.changesSince(0);
    expect(changes.map((c) => c.seq)).toEqual([1, 2, 3, 4]);
    expect(new Set(changes.map((c) => c.changeId)).size).toBe(4);
  });

  test("terminal state is write-once", () => {
    const { store } = freshStore();
    startTurn(store);
    expect(store.endSpan("run-1-root", { outcome: "error", reason: "boom" })).toBe(true);
    expect(store.endSpan("run-1-root", { outcome: "success" })).toBe(false);
    expect(store.getSpan("run-1-root")!.outcome).toBe("error");
    expect(store.patchSpan("run-1-root", { usage: { costUsd: 1 } })).toBe(false);
  });

  test("denied is a distinct outcome, wait boundary recorded", () => {
    const { store } = freshStore();
    startTurn(store);
    store.startSpan({
      spanId: "tool-1",
      runId: "run-1",
      parentSpanId: "run-1-root",
      name: "execute_tool Bash",
      kind: "tool",
      origin: "session",
    });
    const waitUntil = 1_800_000_000_000;
    store.patchSpan("tool-1", { waitUntil });
    store.endSpan("tool-1", { outcome: "denied", reason: "user declined" });
    const span = store.getSpan("tool-1")!;
    expect(span.outcome).toBe("denied");
    expect(span.waitUntil).toBe(waitUntil);
  });

  test("cascade close cancels open children with reason", () => {
    const { store } = freshStore();
    startTurn(store);
    store.startSpan({
      spanId: "sub-1",
      runId: "run-1",
      parentSpanId: "run-1-root",
      name: "invoke_agent subagent",
      kind: "subagent",
      origin: "session",
    });
    store.startSpan({
      spanId: "sub-1-tool",
      runId: "run-1",
      parentSpanId: "sub-1",
      name: "execute_tool Read",
      kind: "tool",
      origin: "session",
    });
    const closed = store.cascadeClose("run-1", "cancelled", "turn aborted");
    expect(closed).toBe(3);
    for (const id of ["run-1-root", "sub-1", "sub-1-tool"]) {
      const s = store.getSpan(id)!;
      expect(s.outcome).toBe("cancelled");
      expect(s.outcomeReason).toBe("turn aborted");
    }
  });

  test("events are append-only, indexed, and capped with the truncated flag", () => {
    const { store } = freshStore();
    startTurn(store);
    store.appendEvent("run-1-root", "text", "hello");
    const big = "x".repeat(16_384 + 100);
    const capped = store.appendEvent("run-1-root", "text", big)!;
    expect(capped.eventIndex).toBe(1);
    expect(capped.truncated).toBe(true);
    expect(capped.payload).toBe("x".repeat(16_384));
    expect(store.appendEvent("nonexistent", "text", "x")).toBeNull();

    const snap = store.snapshotRun("run-1")!;
    expect(snap.events).toHaveLength(2);
    expect(snap.events.map((e) => e.eventIndex)).toEqual([0, 1]);
  });

  test("snapshot pins high-water seq and global cursor consistently", () => {
    const { store } = freshStore();
    startTurn(store, "run-a");
    startTurn(store, "run-b");
    const snap = store.snapshotRun("run-a")!;
    expect(snap.highWaterSeq).toBe(1); // run-a has one write
    expect(snap.changeCursor).toBe(2); // globally two writes happened
    const later = store.changesSince(snap.changeCursor);
    expect(later).toHaveLength(0);
  });
});

describe("activity store: two writers", () => {
  test("interleaved writers on one file never collide on per-run seq", () => {
    const dir = mkdtempSync(join(tmpdir(), "activity-two-writer-"));
    const path = join(dir, "ui.db");
    const dbA = createUiDb(path);
    const dbB = createUiDb(path);
    try {
      const server = createActivityStore(dbA, { writer: "server" });
      const cron = createActivityStore(dbB, { writer: "cron" });

      startTurn(server, "turn-run");
      cron.startSpan({
        spanId: "cron-root",
        runId: "cron-run",
        name: "cron sync",
        kind: "cron",
        origin: "cron",
        jobName: "sync",
      });
      server.startSpan({
        spanId: "turn-tool",
        runId: "turn-run",
        parentSpanId: "turn-run-root",
        name: "execute_tool Read",
        kind: "tool",
        origin: "session",
      });
      cron.endSpan("cron-root", { outcome: "success" });
      server.endSpan("turn-tool", { outcome: "success" });
      server.endSpan("turn-run-root", { outcome: "success" });

      // The server discovers the cron writer's run purely via the global cursor.
      const all = server.changesSince(0, 100);
      const cronChanges = all.filter((c) => c.runId === "cron-run");
      expect(cronChanges.map((c) => c.seq)).toEqual([1, 2]);
      const turnChanges = all.filter((c) => c.runId === "turn-run");
      expect(turnChanges.map((c) => c.seq)).toEqual([1, 2, 3, 4]);
      // Global cursor strictly increases across both writers.
      const ids = all.map((c) => c.changeId);
      expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    } finally {
      dbA.close();
      dbB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("activity store: rollups and retention", () => {
  test("a successful root clears a recovered child failure from summary and rollup", () => {
    const { store, db } = freshStore();
    try {
      startTurn(store);
      store.startSpan({
        spanId: "failed-tool",
        runId: "run-1",
        parentSpanId: "run-1-root",
        name: "execute_tool Bash",
        kind: "tool",
        origin: "session",
      });
      store.endSpan("failed-tool", { outcome: "error", reason: "loom ledger unavailable" });
      store.endSpan("run-1-root", { outcome: "success" });
      store.rollupRun("run-1");
      expect(store.runRollup!("run-1")!.failureReason).toBeNull();
      const summary = runActivityQuery(db, store, { scope: "recent" });
      expect(summary).toMatchObject({ finished: [{ failureReason: null }] });
      // A pre-fix persisted rollup is repaired by the ordinary upsert, without migration.
      db.query("UPDATE activity_run_rollups SET failure_reason = ? WHERE run_id = ?").run(
        "loom ledger unavailable",
        "run-1",
      );
      store.rollupRun("run-1");
      expect(store.runRollup!("run-1")!.failureReason).toBeNull();
      expect(store.getSpan("failed-tool")!.outcomeReason).toBe("loom ledger unavailable");
    } finally {
      db.close();
    }
  });

  for (const outcome of ["error", "timeout", "interrupted"] as const) {
    test(`${outcome} roots retain the first failed child's reason`, () => {
      const { store, db } = freshStore();
      try {
        startTurn(store);
        store.startSpan({
          spanId: "failed-tool",
          runId: "run-1",
          parentSpanId: "run-1-root",
          name: "execute_tool Bash",
          kind: "tool",
          origin: "session",
        });
        store.endSpan("failed-tool", { outcome: "timeout", reason: "loom ledger unavailable" });
        store.endSpan("run-1-root", { outcome });
        store.rollupRun("run-1");
        expect(store.runRollup!("run-1")!.failureReason).toBe("loom ledger unavailable");
      } finally {
        db.close();
      }
    });
  }

  test("an interrupted root without a failed child retains its fallback reason", () => {
    const { store, db } = freshStore();
    try {
      startTurn(store);
      store.endSpan("run-1-root", { outcome: "interrupted" });
      store.rollupRun("run-1");
      expect(store.runRollup!("run-1")!.failureReason).toBe("interrupted");
    } finally {
      db.close();
    }
  });

  test("rollup aggregates root-span usage only and survives pruning", () => {
    const { store, db } = freshStore();
    startTurn(store);
    store.startSpan({
      spanId: "sub-1",
      runId: "run-1",
      parentSpanId: "run-1-root",
      name: "invoke_agent subagent",
      kind: "subagent",
      origin: "session",
    });
    // Subagent usage present but must NOT be added to the rollup (the root's
    // result-level accounting already includes it).
    store.endSpan("sub-1", { outcome: "success", usage: { inputTokens: 999, costUsd: 5 } });
    store.endSpan("run-1-root", {
      outcome: "success",
      usage: { inputTokens: 1200, outputTokens: 300, costUsd: 1.02 },
    });
    store.rollupRun("run-1");

    const rollup = db
      .query("SELECT * FROM activity_run_rollups WHERE run_id = 'run-1'")
      .get() as any;
    expect(rollup.cost_usd).toBe(1.02);
    expect(rollup.input_tokens).toBe(1200);
    expect(rollup.span_count).toBe(2);
    expect(rollup.detail_pruned).toBe(0);

    // `now` nudged forward: with a 0 window the cutoff is `now` itself, and
    // the run ended this same millisecond.
    const res = store.prune({
      digestFloorAt: Date.now() + 1000,
      detailRetentionMs: 0,
      hardCeilingMs: 0,
      now: Date.now() + 1000,
    });
    expect(res.runsPruned).toBe(1);
    expect(store.snapshotRun("run-1")).toBeNull();
    const after = db
      .query("SELECT * FROM activity_run_rollups WHERE run_id = 'run-1'")
      .get() as any;
    expect(after.detail_pruned).toBe(1);
    expect(after.outcome).toBe("success");
  });

  test("prune never touches runs with open spans, hard ceiling marks coverage gap", () => {
    const { store, db } = freshStore();
    const old = Date.now() - 100 * 24 * 60 * 60 * 1000;
    store.startSpan({
      spanId: "old-root",
      runId: "old-run",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
      startedAt: old,
    });
    store.endSpan("old-root", { outcome: "success", endedAt: old + 60_000 });
    // Prune candidates come from the rollups (every production terminal
    // path writes one); a bare endSpan in a test must roll up itself.
    store.rollupRun("old-run");
    // An eligible old rollup with an open child exercises the pruning guard.
    // A fresh root with no rollup is excluded before that guard can run.
    store.startSpan({
      spanId: "live-run-root",
      runId: "live-run",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      startedAt: old,
    });
    store.endSpan("live-run-root", { outcome: "success", endedAt: old + 60_000 });
    store.startSpan({
      spanId: "live-child",
      runId: "live-run",
      parentSpanId: "live-run-root",
      name: "execute_tool Read",
      kind: "tool",
      origin: "cron",
      startedAt: old + 1_000,
    });
    store.rollupRun("live-run");
    expect(store.getSpan("live-child")!.outcome).toBeNull();

    // Digest floor far in the past (digest broken) — only the ceiling prunes.
    const res = store.prune({
      digestFloorAt: 0,
      detailRetentionMs: 0,
      hardCeilingMs: 90 * 24 * 60 * 60 * 1000,
    });
    expect(store.snapshotRun("live-run")).not.toBeNull();
    expect(res.runsPruned).toBe(1);
    const rollup = db
      .query("SELECT * FROM activity_run_rollups WHERE run_id = 'old-run'")
      .get() as any;
    expect(rollup.detail_pruned).toBe(1);
    expect(rollup.failure_reason).toBe("digest coverage gap");
  });
});

describe("activity store: detail retention window", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1_800_000_000_000; // fixed clock — prune() takes `now`
  const WEEK = 7 * DAY;
  const CEILING = 90 * DAY;

  function seedEnded(store: ActivityStore, runId: string, endedAt: number) {
    store.startSpan({
      spanId: `${runId}-root`,
      runId,
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
      startedAt: endedAt - 60_000,
    });
    store.endSpan(`${runId}-root`, { outcome: "success", endedAt });
    store.rollupRun(runId);
  }

  test("a digest-covered run keeps its detail for the window, loses it after (AE6)", () => {
    const { store } = freshStore();
    seedEnded(store, "nightly", NOW - 5 * DAY);

    // Covered by the morning digest (floor is ahead of the run) — but only
    // five days old, inside the default window: retained.
    let res = store.prune({
      digestFloorAt: NOW,
      detailRetentionMs: WEEK,
      hardCeilingMs: CEILING,
      now: NOW,
    });
    expect(res.runsPruned).toBe(0);
    expect(store.snapshotRun("nightly")).not.toBeNull();

    // Day 8: past the window, still covered — pruned, only the rollup remains.
    res = store.prune({
      digestFloorAt: NOW,
      detailRetentionMs: WEEK,
      hardCeilingMs: CEILING,
      now: NOW + 3 * DAY,
    });
    expect(res.runsPruned).toBe(1);
    expect(store.snapshotRun("nightly")).toBeNull();
  });

  test("covered and older than the window prunes in one pass", () => {
    const { store, db } = freshStore();
    seedEnded(store, "stale", NOW - 10 * DAY);
    const res = store.prune({
      digestFloorAt: NOW,
      detailRetentionMs: WEEK,
      hardCeilingMs: CEILING,
      now: NOW,
    });
    expect(res.runsPruned).toBe(1);
    const rollup = db
      .query("SELECT * FROM activity_run_rollups WHERE run_id = 'stale'")
      .get() as any;
    expect(rollup.detail_pruned).toBe(1);
    // The digest covered it — no coverage-gap marking.
    expect(rollup.failure_reason).toBeNull();
  });

  test("older than the window but not digest-covered stays retained (floor still gates)", () => {
    const { store } = freshStore();
    seedEnded(store, "uncovered", NOW - 10 * DAY);
    // Digest never reached it: floor sits before the run's end.
    const res = store.prune({
      digestFloorAt: NOW - 20 * DAY,
      detailRetentionMs: WEEK,
      hardCeilingMs: CEILING,
      now: NOW,
    });
    expect(res.runsPruned).toBe(0);
    expect(store.snapshotRun("uncovered")).not.toBeNull();
  });

  test("a window larger than the hard ceiling does not block the ceiling", () => {
    const { store, db } = freshStore();
    seedEnded(store, "ancient", NOW - 100 * DAY);
    const res = store.prune({
      digestFloorAt: 0,
      detailRetentionMs: 365 * DAY,
      hardCeilingMs: CEILING,
      now: NOW,
    });
    expect(res.runsPruned).toBe(1);
    const rollup = db
      .query("SELECT * FROM activity_run_rollups WHERE run_id = 'ancient'")
      .get() as any;
    expect(rollup.detail_pruned).toBe(1);
    // Ceiling-pruned without digest coverage — the gap stays visible.
    expect(rollup.failure_reason).toBe("digest coverage gap");
  });

  test("window 0 reproduces the old floor-only behavior", () => {
    const { store } = freshStore();
    seedEnded(store, "fresh", NOW - 60 * 60 * 1000);
    const res = store.prune({
      digestFloorAt: NOW,
      detailRetentionMs: 0,
      hardCeilingMs: CEILING,
      now: NOW,
    });
    expect(res.runsPruned).toBe(1);
    expect(store.snapshotRun("fresh")).toBeNull();
  });
});

describe("activity store: effective cost (migration 010)", () => {
  /** Fake pricing table — never the real service; resolve stays sync + local. */
  function fakePricing(rates: Record<string, Partial<PricingRates>>): RollupPricing {
    return {
      resolve(modelId) {
        const r = rates[modelId];
        if (!r) return null;
        return {
          input: r.input ?? 0,
          output: r.output ?? 0,
          cacheRead: r.cacheRead !== undefined ? r.cacheRead : null,
          cacheWrite: r.cacheWrite !== undefined ? r.cacheWrite : null,
          estimate: r.estimate ?? false,
          source: r.source ?? "litellm",
        };
      },
    };
  }

  function pricedStore(rates: Record<string, Partial<PricingRates>>) {
    const db = createUiDb(":memory:");
    return { db, store: createActivityStore(db, { pricing: fakePricing(rates) }) };
  }

  /** Set/unset env vars for the duration of `fn`, restoring exactly. */
  function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(vars)) {
      saved[key] = process.env[key];
      const value = vars[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  type PerModel = Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    }
  >;

  /** Seed one finished session run and roll it up. */
  function sessionRun(
    store: ActivityStore,
    runId: string,
    opts: {
      billing?: unknown;
      runtime?: string;
      perModel?: PerModel;
      costUsd?: number;
      /** Verbatim `brain.pricing_route` attr — a bad value is a real case. */
      route?: unknown;
    } = {},
  ) {
    store.startSpan({
      spanId: `${runId}-root`,
      runId,
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: "sess-1",
      attrs: {
        ...(opts.billing !== undefined
          ? { "brain.billing_mode": opts.billing, "brain.profile_id": "default" }
          : {}),
        ...(opts.runtime ? { "brain.runtime.name": opts.runtime } : {}),
        ...(opts.route !== undefined ? { "brain.pricing_route": opts.route } : {}),
      },
    });
    store.endSpan(`${runId}-root`, {
      outcome: "success",
      ...(opts.costUsd !== undefined ? { usage: { costUsd: opts.costUsd } } : {}),
      ...(opts.perModel ? { attrs: { "gen_ai.usage.per_model": opts.perModel } } : {}),
    });
    store.rollupRun(runId);
  }

  function rollupOf(db: ReturnType<typeof createUiDb>, runId: string) {
    return db.query("SELECT * FROM activity_run_rollups WHERE run_id = ?").get(runId) as any;
  }

  test("the rollup table carries the three nullable columns (migration applies)", () => {
    const { db } = freshStore();
    const columns = (
      db.query("PRAGMA table_info(activity_run_rollups)").all() as Array<{
        name: string;
        notnull: number;
      }>
    ).filter((c) => ["effective_cost_usd", "billing_mode", "pricing_estimate"].includes(c.name));
    expect(columns.map((c) => c.name).sort()).toEqual([
      "billing_mode",
      "effective_cost_usd",
      "pricing_estimate",
    ]);
    expect(columns.every((c) => c.notnull === 0)).toBe(true);
  });

  test("subscription-billed cache-heavy run rolls up effective $0, list gap-filled (AE1)", () => {
    const { db, store } = pricedStore({
      "claude-sonnet-4-6": { input: 3e-6, output: 15e-6, cacheRead: 3e-7, cacheWrite: 3.75e-6 },
    });
    sessionRun(store, "run-1", {
      billing: "subscription",
      perModel: { "claude-sonnet-4-6": { inputTokens: 500, cacheReadTokens: 2_000_000 } },
    });
    const r = rollupOf(db, "run-1");
    // Effective is $0 — not NULL, not the cache-read price.
    expect(r.effective_cost_usd).toBe(0);
    expect(r.billing_mode).toBe("subscription");
    expect(r.pricing_estimate).toBe(0); // a subscription $0 is exact
    // The backend reported no cost, so list gap-fills from the same token math.
    expect(r.cost_usd).toBeCloseTo(500 * 3e-6 + 2_000_000 * 3e-7, 10);
  });

  test("api-billed run prices per-model usage; the resolver's estimate flag propagates (AE2)", () => {
    // The variant fallback itself lives in ModelPricing.resolve()
    // (model-pricing.test.ts); the fake models that contract — a variant id
    // resolves to base rates flagged estimate — and the store must propagate
    // the flag into the rollup.
    const { db, store } = pricedStore({
      "z-ai/glm-4.7": { input: 1e-6, output: 2e-6, source: "openrouter" },
      "z-ai/glm-4.7:nitro": { input: 1e-6, output: 2e-6, estimate: true, source: "openrouter" },
    });
    sessionRun(store, "run-nitro", {
      billing: "api",
      perModel: { "z-ai/glm-4.7:nitro": { inputTokens: 100_000, outputTokens: 5_000 } },
    });
    const nitro = rollupOf(db, "run-nitro");
    expect(nitro.effective_cost_usd).toBeCloseTo(0.11, 10);
    expect(nitro.billing_mode).toBe("api");
    expect(nitro.pricing_estimate).toBe(1);
    expect(nitro.cost_usd).toBeCloseTo(0.11, 10); // gap-filled list

    // The exact catalog id is NOT an estimate...
    sessionRun(store, "run-exact", {
      billing: "api",
      perModel: { "z-ai/glm-4.7": { inputTokens: 1_000 } },
    });
    expect(rollupOf(db, "run-exact").pricing_estimate).toBe(0);

    // ...but snapshot-sourced rates are.
    const snap = pricedStore({
      "claude-sonnet-4-6": { input: 3e-6, output: 15e-6, estimate: true, source: "snapshot" },
    });
    sessionRun(snap.store, "run-snap", {
      billing: "api",
      perModel: { "claude-sonnet-4-6": { inputTokens: 1_000 } },
    });
    expect(rollupOf(snap.db, "run-snap").pricing_estimate).toBe(1);
  });

  test("a model unknown to pricing rolls up NULL, never $0 (AE3)", () => {
    const { db, store } = pricedStore({});
    sessionRun(store, "run-1", {
      billing: "api",
      perModel: { "mystery-model": { inputTokens: 10_000 } },
    });
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeNull();
    expect(r.pricing_estimate).toBeNull();
    expect(r.billing_mode).toBe("api");
    expect(r.cost_usd).toBeNull();
    // The rollup row is otherwise complete.
    expect(r.outcome).toBe("success");
    expect(r.span_count).toBe(1);
    // rowToRunRollup maps the triple, NULLs staying null (not false/0).
    const mapped = rowToRunRollup(r);
    expect(mapped.effectiveCostUsd).toBeNull();
    expect(mapped.billingMode).toBe("api");
    expect(mapped.pricingEstimate).toBeNull();
  });

  test("a consumed token class with no rate poisons the whole run", () => {
    const rates = { "claude-sonnet-4-6": { input: 3e-6, output: 15e-6 } }; // no cache rates
    const { db, store } = pricedStore(rates);
    sessionRun(store, "run-cached", {
      billing: "api",
      perModel: { "claude-sonnet-4-6": { inputTokens: 100, cacheReadTokens: 50 } },
    });
    // Cache tokens consumed, cache rate unknown: pricing the gap at zero
    // would systematically understate — whole run unknown instead.
    expect(rollupOf(db, "run-cached").effective_cost_usd).toBeNull();

    // The same rate prices a run that consumed no cache.
    sessionRun(store, "run-plain", {
      billing: "api",
      perModel: { "claude-sonnet-4-6": { inputTokens: 100 } },
    });
    expect(rollupOf(db, "run-plain").effective_cost_usd).toBeCloseTo(100 * 3e-6, 12);
  });

  test("backend-reported cost stays authoritative; effective is the priced number", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6, output: 1e-6 } });
    sessionRun(store, "run-1", {
      billing: "api",
      costUsd: 1.23,
      perModel: { m: { inputTokens: 1_000 } },
    });
    const r = rollupOf(db, "run-1");
    expect(r.cost_usd).toBe(1.23); // never overwritten by the computed list price
    expect(r.effective_cost_usd).toBeCloseTo(0.001, 10);
  });

  test("no usage rolls up NULL (denied before inference); zero tokens roll up $0 free", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6, output: 1e-6 } });
    sessionRun(store, "run-denied", { billing: "api" }); // no per-model attr at all
    const denied = rollupOf(db, "run-denied");
    expect(denied.effective_cost_usd).toBeNull();
    expect(denied.pricing_estimate).toBeNull();

    sessionRun(store, "run-zero", {
      billing: "api",
      perModel: { m: { inputTokens: 0, outputTokens: 0 } },
    });
    const zero = rollupOf(db, "run-zero");
    expect(zero.effective_cost_usd).toBe(0);
    expect(zero.pricing_estimate).toBe(0);
  });

  test("the effective triple is frozen across re-rollups (AE5)", () => {
    const db = createUiDb(":memory:");
    const first = createActivityStore(db, { pricing: fakePricing({ m: { input: 1e-6 } }) });
    sessionRun(first, "run-1", { billing: "api", perModel: { m: { inputTokens: 1_000 } } });
    expect(rollupOf(db, "run-1").effective_cost_usd).toBeCloseTo(0.001, 10);

    // A sweep-style re-rollup after a price change (2x) must not reprice.
    const second = createActivityStore(db, { pricing: fakePricing({ m: { input: 2e-6 } }) });
    second.rollupRun("run-1");
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeCloseTo(0.001, 10);
    expect(r.billing_mode).toBe("api");
    expect(r.pricing_estimate).toBe(0);
  });

  test("re-rollup with broken pricing never erases previously computed values", () => {
    const db = createUiDb(":memory:");
    const first = createActivityStore(db, { pricing: fakePricing({ m: { input: 1e-6 } }) });
    sessionRun(first, "run-1", { billing: "api", perModel: { m: { inputTokens: 1_000 } } });
    expect(rollupOf(db, "run-1").cost_usd).toBeCloseTo(0.001, 10); // gap-filled

    // Pricing gone (disabled/cold): NULL must not clobber the stored values.
    const broken = createActivityStore(db, { pricing: fakePricing({}) });
    broken.rollupRun("run-1");
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeCloseTo(0.001, 10);
    expect(r.cost_usd).toBeCloseTo(0.001, 10);
    expect(r.pricing_estimate).toBe(0);
  });

  test("a NULL effective cost may be filled by a later rollup (freeze guards non-NULL only)", () => {
    const db = createUiDb(":memory:");
    const cold = createActivityStore(db, { pricing: fakePricing({}) });
    sessionRun(cold, "run-1", { billing: "api", perModel: { m: { inputTokens: 1_000 } } });
    expect(rollupOf(db, "run-1").effective_cost_usd).toBeNull();

    const warm = createActivityStore(db, { pricing: fakePricing({ m: { input: 1e-6 } }) });
    warm.rollupRun("run-1");
    expect(rollupOf(db, "run-1").effective_cost_usd).toBeCloseTo(0.001, 10);
  });

  // --- route-aware pricing (#57) --------------------------------------------
  //
  // The catalogs share ids at different rates, so the model id alone cannot
  // price a run. These assert the STORE's half of that: it hands the route
  // recorded on the root span to resolve() and uses what comes back. Which
  // rate each route resolves to is model-pricing.test.ts's job.

  /** A pricing double keyed by route, recording every route it was asked for. */
  function routedPricing(
    byRoute: Record<string, Record<string, Partial<PricingRates>>>,
    asked: Array<PricingRoute | undefined> = [],
  ): RollupPricing & { asked: Array<PricingRoute | undefined> } {
    return {
      asked,
      resolve(modelId, route) {
        asked.push(route);
        const r = byRoute[route ?? "(none)"]?.[modelId];
        if (!r) return null;
        return {
          input: r.input ?? 0,
          output: r.output ?? 0,
          cacheRead: r.cacheRead !== undefined ? r.cacheRead : null,
          cacheWrite: r.cacheWrite !== undefined ? r.cacheWrite : null,
          estimate: r.estimate ?? false,
          source: r.source ?? "litellm",
        };
      },
    };
  }

  /** One id, three answers — the collision the issue is about. */
  const SHARED_ID_RATES = {
    openrouter: { shared: { input: 2e-6, source: "openrouter" as const } },
    direct: { shared: { input: 1e-6, source: "litellm" as const } },
    // What resolve() answers when no route was passed: OpenRouter still leads,
    // exactly as it did before routes existed.
    "(none)": { shared: { input: 2e-6, source: "openrouter" as const } },
  };

  test("a run is priced by the route it took, not by model id alone (AC1)", () => {
    const db = createUiDb(":memory:");
    const pricing = routedPricing(SHARED_ID_RATES);
    const store = createActivityStore(db, { pricing });

    sessionRun(store, "run-or", {
      billing: "api",
      route: "openrouter",
      perModel: { shared: { inputTokens: 1_000 } },
    });
    sessionRun(store, "run-direct", {
      billing: "api",
      route: "direct",
      perModel: { shared: { inputTokens: 1_000 } },
    });

    // Same id, same tokens, different endpoint → different money. Pricing the
    // direct run at the resale rate would have doubled it.
    expect(rollupOf(db, "run-or").effective_cost_usd).toBeCloseTo(0.002, 10);
    expect(rollupOf(db, "run-direct").effective_cost_usd).toBeCloseTo(0.001, 10);
    expect(pricing.asked).toEqual(["openrouter", "direct"]);
  });

  test("an unknown route degrades to id-alone pricing, never to unpriced (AC3)", () => {
    const db = createUiDb(":memory:");
    const pricing = routedPricing(SHARED_ID_RATES);
    const store = createActivityStore(db, { pricing });

    // No attr at all (every run recorded before this feature), and a root
    // carrying a value that is not a route (a forged or future attr) — both
    // must resolve, and to the SAME figure the pre-route code produced.
    sessionRun(store, "run-none", {
      billing: "api",
      perModel: { shared: { inputTokens: 1_000 } },
    });
    sessionRun(store, "run-junk", {
      billing: "api",
      route: "vertex-via-carrier-pigeon",
      perModel: { shared: { inputTokens: 1_000 } },
    });

    for (const runId of ["run-none", "run-junk"]) {
      const r = rollupOf(db, runId);
      expect(r.effective_cost_usd).toBeCloseTo(0.002, 10);
      expect(r.pricing_estimate).toBe(0);
    }
    // Not merely "some route" — the unrecognised value is dropped, so the
    // store asks for NO route rather than passing junk through to pricing.
    expect(pricing.asked).toEqual([undefined, undefined]);
  });

  test("a model the route cannot price stays unknown, never $0 (AC4)", () => {
    const db = createUiDb(":memory:");
    // The direct catalog has nothing for this id, and the store must not
    // silently fall back to the other route's rate to produce a number.
    const store = createActivityStore(db, {
      pricing: routedPricing({ openrouter: { shared: { input: 2e-6 } }, direct: {} }),
    });

    sessionRun(store, "run-1", {
      billing: "api",
      route: "direct",
      perModel: { shared: { inputTokens: 1_000 } },
    });

    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeNull();
    expect(r.pricing_estimate).toBeNull();
    expect(r.billing_mode).toBe("api");
    // And it stays unknown on the way out, rather than rendering as zero.
    expect(rowToRunRollup(r).effectiveCostUsd).toBeNull();
  });

  test("route-aware pricing resolves inside the rollup without awaiting (AC2)", () => {
    const db = createUiDb(":memory:");
    // A pricing double that fails the test if anything awaits it: resolve()
    // is the ONLY entry point the rollup may use, and it must answer inline.
    let resolvedInline = false;
    const store = createActivityStore(db, {
      pricing: {
        resolve(modelId, route) {
          resolvedInline = true;
          expect(route).toBe("openrouter");
          return {
            input: 2e-6,
            output: 0,
            cacheRead: null,
            cacheWrite: null,
            estimate: false,
            source: "openrouter",
          };
        },
      },
    });

    // rollupRun is synchronous by contract. If route awareness ever put an
    // await in the write transaction, the row could not be readable on the
    // very next statement, with no microtask having run in between.
    sessionRun(store, "run-1", {
      billing: "api",
      route: "openrouter",
      perModel: { shared: { inputTokens: 1_000 } },
    });
    expect(resolvedInline).toBe(true);
    expect(rollupOf(db, "run-1").effective_cost_usd).toBeCloseTo(0.002, 10);
  });

  test("a gap-filled list cost is frozen across re-rollups, same as the effective triple (AE5)", () => {
    // pi/cron-shaped run: the backend reported no cost, so cost_usd was
    // gap-filled from priced usage. A sweep-style re-rollup under a CHANGED
    // table must not reprice it — first write wins, exactly like the triple.
    const db = createUiDb(":memory:");
    const first = createActivityStore(db, { pricing: fakePricing({ m: { input: 1e-6 } }) });
    sessionRun(first, "run-1", { billing: "api", perModel: { m: { inputTokens: 1_000 } } });
    expect(rollupOf(db, "run-1").cost_usd).toBeCloseTo(0.001, 10);

    const second = createActivityStore(db, { pricing: fakePricing({ m: { input: 2e-6 } }) });
    second.rollupRun("run-1");
    expect(rollupOf(db, "run-1").cost_usd).toBeCloseTo(0.001, 10);
  });

  test("the freeze holds through a cascadeClose rollup followed by a re-rollup", () => {
    // Recorder-style terminal path: an interrupted run's rollup is written by
    // cascadeClose, not rollupRun — the freeze must hold there identically.
    const db = createUiDb(":memory:");
    const first = createActivityStore(db, { pricing: fakePricing({ m: { input: 1e-6 } }) });
    first.startSpan({
      spanId: "run-1-root",
      runId: "run-1",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: "sess-1",
      attrs: { "brain.billing_mode": "api" },
    });
    first.patchSpan("run-1-root", {
      attrs: { "gen_ai.usage.per_model": { m: { inputTokens: 1_000 } } },
    });
    first.cascadeClose("run-1", "interrupted", "server restarted");
    expect(rollupOf(db, "run-1").effective_cost_usd).toBeCloseTo(0.001, 10);

    const second = createActivityStore(db, { pricing: fakePricing({ m: { input: 2e-6 } }) });
    second.rollupRun("run-1");
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeCloseTo(0.001, 10);
    expect(r.cost_usd).toBeCloseTo(0.001, 10);
    expect(r.billing_mode).toBe("api");
  });

  test("a NULL effective slot is never filled under a flipped recorded classification", () => {
    const { db, store } = pricedStore({});
    try {
      store.startSpan({
        spanId: "cron-1-root",
        runId: "cron-1",
        name: "cron sync",
        kind: "cron",
        origin: "cron",
        attrs: { "brain.billing_mode": "api" },
      });
      store.rollupRun("cron-1");
      const first = rollupOf(db, "cron-1");
      expect(first.billing_mode).toBe("api");
      expect(first.effective_cost_usd).toBeNull();
      // New valid evidence contradicts the frozen classification. It cannot
      // fill an API row's unknown effective cost with a subscription zero.
      expect(
        store.patchSpan("cron-1-root", { attrs: { "brain.billing_mode": "subscription" } }),
      ).toBe(true);
      store.rollupRun("cron-1");
      expect(rollupOf(db, "cron-1")).toEqual(first);
    } finally {
      db.close();
    }
  });

  test("a non-finite priced sum rolls up NULL — Infinity can never freeze", () => {
    const { db, store } = pricedStore({ m: { input: Number.MAX_VALUE } });
    sessionRun(store, "run-1", {
      billing: "api",
      perModel: { m: { inputTokens: 1_000_000 } },
    });
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeNull();
    expect(r.pricing_estimate).toBeNull();
    expect(r.cost_usd).toBeNull(); // the gap-fill is equally guarded
  });

  test("rows that predate migration 010 read back a NULL triple through rowToRunRollup", () => {
    // Stepwise upgrade against the REAL migration files: apply everything
    // before 010, insert a rollup row exactly as the pre-feature server
    // wrote it, then apply 010. Proves the ALTERs (with their CHECKs) accept
    // a populated table and that the pre-feature row surfaces the unknown
    // triple, never a guessed classification or $0.
    const migrationsDir = join(import.meta.dir, "../migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const db = new Database(":memory:");
    for (const file of files.filter((f) => f < "010")) {
      db.exec(readFileSync(join(migrationsDir, file), "utf-8"));
    }
    db.query(
      `INSERT INTO activity_run_rollups
         (run_id, origin, name, job_name, started_at, ended_at, outcome,
          duration_ms, span_count, input_tokens, output_tokens, cost_usd, detail_pruned)
       VALUES ('pre', 'cron', 'cron sync', 'sync', 1, 2, 'success', 1, 1, 10, 5, 0.5, 0)`,
    ).run();
    db.query(
      `INSERT INTO activity_spans
         (span_id, run_id, name, kind, origin, started_at, writer)
       VALUES ('pre-root', 'pre', 'invoke_agent', 'turn', 'session', 1, 'old-server')`,
    ).run();
    // A `*.journal.sql` migration changes only the attached journal file
    // (#2789), which this UI-database replay does not open.
    const tenAndLater = files.filter((f) => !(f < "010") && !f.endsWith(".journal.sql"));
    expect(tenAndLater[0]).toBe("010_effective_cost.sql");
    for (const file of tenAndLater) {
      db.exec(readFileSync(join(migrationsDir, file), "utf-8"));
    }

    const mapped = rowToRunRollup(
      db.query("SELECT * FROM activity_run_rollups WHERE run_id = 'pre'").get() as RunRollupDbRow,
    );
    expect(mapped.effectiveCostUsd).toBeNull();
    expect(mapped.billingMode).toBeNull();
    expect(mapped.pricingEstimate).toBeNull();
    expect(mapped.costUsd).toBe(0.5);
    expect(mapped.principalId).toBeNull();
    expect(mapped.principalLabel).toBeNull();
    expect(mapped.principalKind).toBeNull();
    expect(createActivityStore(db).getSpan("pre-root")!.principalId).toBeNull();

    // The CHECKs reject wrong non-NULL values at the door...
    expect(() =>
      db.query("UPDATE activity_run_rollups SET billing_mode = 'free' WHERE run_id = 'pre'").run(),
    ).toThrow();
    expect(() =>
      db.query("UPDATE activity_run_rollups SET pricing_estimate = 2 WHERE run_id = 'pre'").run(),
    ).toThrow();
    db.close();

    // ...and a value that got written around them degrades to null on read.
    expect(
      rowToRunRollup({
        run_id: "x",
        billing_mode: "free",
      } as Partial<RunRollupDbRow> as RunRollupDbRow).billingMode,
    ).toBeNull();
  });

  /** Seed one finished cron run with per-child usage and roll it up. */
  function cronRun(
    store: ActivityStore,
    runId: string,
    children: Array<{ model?: string; inputTokens?: number; outputTokens?: number }>,
    opts: { billing?: unknown; runtime?: string; costUsd?: number } = {},
  ) {
    store.startSpan({
      spanId: `${runId}-root`,
      runId,
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
      attrs: {
        ...(opts.billing !== undefined ? { "brain.billing_mode": opts.billing } : {}),
        ...(opts.runtime ? { "brain.runtime.name": opts.runtime } : {}),
      },
    });
    children.forEach((child, i) => {
      const spanId = `${runId}-child-${i}`;
      store.startSpan({
        spanId,
        runId,
        parentSpanId: `${runId}-root`,
        name: "invoke_agent",
        kind: "turn",
        origin: "cron",
        jobName: "sync",
      });
      const { model, ...tokens } = child;
      store.endSpan(spanId, {
        outcome: "success",
        ...(Object.keys(child).length > 0
          ? { usage: { ...tokens, ...(model ? { model } : {}) } }
          : {}),
      });
    });
    store.endSpan(`${runId}-root`, {
      outcome: "success",
      ...(opts.costUsd !== undefined ? { usage: { costUsd: opts.costUsd } } : {}),
    });
    store.rollupRun(runId);
  }

  const credentialCases = [
    { label: "OAuth only", oauth: "fixture-oauth", key: undefined },
    { label: "API key only", oauth: undefined, key: "fixture-key" },
    { label: "both credentials", oauth: "fixture-oauth", key: "fixture-key" },
    { label: "neither credential", oauth: undefined, key: undefined },
  ];

  for (const credentials of credentialCases) {
    for (const origin of ["cron", "session"] as const) {
      for (const billing of [undefined, "unsupported-billing"] as const) {
        test(`${origin} missing/invalid recorded billing stays unknown with ${credentials.label} (${billing ?? "missing"})`, () => {
          const { db, store } = pricedStore({ m: { input: 1e-6, output: 2e-6 } });
          try {
            withEnv(
              { CLAUDE_CODE_OAUTH_TOKEN: credentials.oauth, ANTHROPIC_API_KEY: credentials.key },
              () => {
                for (const runtime of ["claude", "pi", "other-runner"]) {
                  const runId = `${origin}-${runtime}`;
                  if (origin === "cron") {
                    cronRun(
                      store,
                      runId,
                      [
                        { model: "m", inputTokens: 1_000, outputTokens: 100 },
                        { model: "m", inputTokens: 2_000 },
                      ],
                      { billing, runtime },
                    );
                  } else {
                    sessionRun(store, runId, {
                      billing,
                      runtime,
                      perModel: { m: { inputTokens: 3_000, outputTokens: 100 } },
                    });
                  }
                  const r = rollupOf(db, runId);
                  // Assert the classification first: the old fallback fails here,
                  // rather than letting a different pricing error mask it.
                  expect(r.billing_mode).toBeNull();
                  expect(r.effective_cost_usd).toBeNull();
                  expect(r.pricing_estimate).toBeNull();
                  expect(r.cost_usd).toBeCloseTo(0.0032, 12);
                  const snapshot = store.snapshotRun(runId)!;
                  const tokenSpans = snapshot.spans.filter(
                    (span) => (span.usage.inputTokens ?? 0) > 0,
                  );
                  if (origin === "cron") expect(tokenSpans).toHaveLength(2);
                  else
                    expect(snapshot.spans[0]!.attrs["gen_ai.usage.per_model"]).toEqual({
                      m: { inputTokens: 3_000, outputTokens: 100 },
                    });

                  // Changing server credentials before a later sweep proves no
                  // classification can be invented after the initial rollup.
                  withEnv(
                    { CLAUDE_CODE_OAUTH_TOKEN: "different-oauth", ANTHROPIC_API_KEY: undefined },
                    () => store.rollupRun(runId),
                  );
                  expect(rollupOf(db, runId)).toEqual(r);
                }
              },
            );
          } finally {
            db.close();
          }
        });
      }
    }

    test(`explicit cron/session billing preserves subscription zero and API pricing with ${credentials.label}`, () => {
      const { db, store } = pricedStore({ m: { input: 1e-6, output: 2e-6, estimate: true } });
      try {
        withEnv(
          { CLAUDE_CODE_OAUTH_TOKEN: credentials.oauth, ANTHROPIC_API_KEY: credentials.key },
          () => {
            for (const billing of ["subscription", "api"] as const) {
              cronRun(
                store,
                billing,
                [
                  { model: "m", inputTokens: 1_000, outputTokens: 100 },
                  { model: "m", inputTokens: 2_000 },
                ],
                { billing },
              );
              const r = rollupOf(db, billing);
              expect(r.billing_mode).toBe(billing);
              expect(r.effective_cost_usd).toBeCloseTo(billing === "api" ? 0.0032 : 0, 12);
              expect(r.pricing_estimate).toBe(billing === "api" ? 1 : 0);
              expect(r.cost_usd).toBeCloseTo(0.0032, 12);
              expect(
                store
                  .snapshotRun(billing)!
                  .spans.filter((span) => (span.usage.inputTokens ?? 0) > 0),
              ).toHaveLength(2);
              sessionRun(store, `session-${billing}`, {
                billing,
                perModel: { m: { inputTokens: 3_000, outputTokens: 100 } },
              });
              const session = rollupOf(db, `session-${billing}`);
              expect(session.billing_mode).toBe(billing);
              expect(session.effective_cost_usd).toBeCloseTo(billing === "api" ? 0.0032 : 0, 12);
              expect(session.pricing_estimate).toBe(billing === "api" ? 1 : 0);
            }
          },
        );
      } finally {
        db.close();
      }
    });
  }

  test("unknown cron billing preserves backend-reported list cost", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6 } });
    try {
      cronRun(store, "backend-list", [{ model: "m", inputTokens: 1_000 }], { costUsd: 1.23 });
      const r = rollupOf(db, "backend-list");
      expect(r.billing_mode).toBeNull();
      expect(r.effective_cost_usd).toBeNull();
      expect(r.pricing_estimate).toBeNull();
      expect(r.cost_usd).toBe(1.23);
    } finally {
      db.close();
    }
  });

  test("legacy non-null cron billing and cost stay frozen without recorded billing", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6 } });
    try {
      for (const billing of ["subscription", "api"] as const) {
        cronRun(store, billing, [{ model: "m", inputTokens: 1_000 }]);
        // Seed the rollup that the pre-fix ambient fallback would have left.
        db.query(
          "UPDATE activity_run_rollups SET billing_mode = ?, effective_cost_usd = ?, pricing_estimate = ? WHERE run_id = ?",
        ).run(billing, billing === "api" ? 0.25 : 0, billing === "api" ? 1 : 0, billing);
        const frozen = rollupOf(db, billing);
        for (const credentials of credentialCases) {
          withEnv(
            { CLAUDE_CODE_OAUTH_TOKEN: credentials.oauth, ANTHROPIC_API_KEY: credentials.key },
            () => store.rollupRun(billing),
          );
          expect(rollupOf(db, billing)).toEqual(frozen);
        }
      }
    } finally {
      db.close();
    }
  });

  test("unknown cron slots accept later recorded billing while list cost stays frozen", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6, estimate: true } });
    try {
      for (const billing of ["subscription", "api"] as const) {
        store.startSpan({
          spanId: `${billing}-root`,
          runId: billing,
          name: "cron sync",
          kind: "cron",
          origin: "cron",
        });
        store.startSpan({
          spanId: `${billing}-child`,
          runId: billing,
          parentSpanId: `${billing}-root`,
          name: "invoke_agent",
          kind: "turn",
          origin: "cron",
        });
        store.endSpan(`${billing}-child`, {
          outcome: "success",
          usage: { model: "m", inputTokens: 1_000 },
        });
        store.rollupRun(billing);
        const unknown = rollupOf(db, billing);
        expect(unknown.billing_mode).toBeNull();
        expect(unknown.effective_cost_usd).toBeNull();
        expect(unknown.pricing_estimate).toBeNull();
        expect(unknown.cost_usd).toBeCloseTo(0.001, 12);
        expect(
          store.patchSpan(`${billing}-root`, { attrs: { "brain.billing_mode": billing } }),
        ).toBe(true);
        store.endSpan(`${billing}-root`, { outcome: "success" });
        store.rollupRun(billing);
        const filled = rollupOf(db, billing);
        expect(filled.billing_mode).toBe(billing);
        expect(filled.effective_cost_usd).toBeCloseTo(billing === "api" ? 0.001 : 0, 12);
        expect(filled.pricing_estimate).toBe(billing === "api" ? 1 : 0);
        expect(filled.cost_usd).toBe(unknown.cost_usd);
      }
    } finally {
      db.close();
    }
  });

  test("a cron run with an unpriceable child rolls up NULL (whole-run unknown)", () => {
    const { db, store } = pricedStore({ m: { input: 1e-6, output: 2e-6 } });
    withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: "key" }, () => {
      // One priceable child, one on a model the table lacks.
      cronRun(
        store,
        "cron-mixed",
        [
          { model: "m", inputTokens: 1_000 },
          { model: "mystery", inputTokens: 500 },
        ],
        { billing: "api" },
      );
      // Tokens with no model at all are equally unpriceable.
      cronRun(store, "cron-modelless", [{ inputTokens: 500 }], { billing: "api" });
      // No child usage anywhere: unknown, not free.
      cronRun(store, "cron-silent", [{}], { billing: "api" });
    });
    for (const runId of ["cron-mixed", "cron-modelless", "cron-silent"]) {
      const r = rollupOf(db, runId);
      expect(r.effective_cost_usd).toBeNull();
      expect(r.pricing_estimate).toBeNull();
      expect(r.billing_mode).toBe("api");
    }
  });

  test("a root billing attr beats the process env", () => {
    const { db, store } = pricedStore({});
    withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: undefined }, () => {
      // Env says subscription; the recorder said api at run start — attr wins.
      sessionRun(store, "run-1", { billing: "api" });
    });
    expect(rollupOf(db, "run-1").billing_mode).toBe("api");
  });

  test("pre-feature-shaped runs (no billing attrs, no pricing hit) stay unknown", () => {
    // The default (non-injected) pricing seam is disabled under NODE_ENV=test,
    // so this also exercises the bare createActivityStore(db) path the cron
    // wrapper uses — without touching disk or network.
    const { db, store } = freshStore();
    withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: "key" }, () => {
      sessionRun(store, "run-1", {
        perModel: { "claude-sonnet-4-6": { inputTokens: 1_000 } },
      });
    });
    const r = rollupOf(db, "run-1");
    expect(r.effective_cost_usd).toBeNull();
    expect(r.pricing_estimate).toBeNull();
    expect(r.cost_usd).toBeNull();
  });

  test("a session root without a billing attr stays UNKNOWN — never env-classified", () => {
    // Server credentials cannot establish the billing of a session or cron
    // run. Unknown remains honest instead of freezing a guessed price.
    const db = createUiDb(":memory:");
    const store = createActivityStore(db, {
      pricing: {
        resolve: () => ({
          input: 1e-6,
          output: 2e-6,
          cacheRead: null,
          cacheWrite: null,
          estimate: false,
          source: "litellm" as const,
        }),
      },
    });
    withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_API_KEY: undefined }, () => {
      sessionRun(store, "run-unclassified", {
        perModel: { "claude-sonnet-4-6": { inputTokens: 1_000 } },
      });
    });
    const r = rollupOf(db, "run-unclassified");
    expect(r.billing_mode).toBeNull();
    expect(r.effective_cost_usd).toBeNull();
    expect(r.pricing_estimate).toBeNull();
  });
});

test("late session binding persists once and refuses reassignment or terminal writes", () => {
  const { store, db } = freshStore();
  try {
    store.startSpan({
      spanId: "early-root",
      runId: "early",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
    });
    startTurn(store, "other", "athena-session");
    expect(store.patchSpan("early-root", { sessionId: "ithaca-session" })).toBe(true);
    expect(store.getSpan("early-root")?.sessionId, "LATE_SESSION_PERSISTED").toBe("ithaca-session");
    expect(store.patchSpan("early-root", { sessionId: "ithaca-session" })).toBe(true);
    expect(
      store.patchSpan("early-root", { sessionId: "other-session", attrs: { unexpected: true } }),
      "SESSION_IDENTITY_WRITE_ONCE",
    ).toBe(false);
    expect(store.getSpan("early-root")?.attrs.unexpected).toBeUndefined();
    store.endSpan("early-root", { outcome: "success" });
    store.rollupRun("early");
    expect(store.patchSpan("early-root", { sessionId: "other-session" })).toBe(false);
    expect(
      db.query("SELECT session_id FROM activity_run_rollups WHERE run_id='early'").get(),
    ).toEqual({ session_id: "ithaca-session" });
    expect(
      db.query("SELECT span_id FROM activity_spans WHERE session_id='ithaca-session'").all(),
    ).toEqual([{ span_id: "early-root" }]);
    expect(store.getSpan("other-root")?.sessionId).toBe("athena-session");
  } finally {
    db.close();
  }
});

test("session_info binds a root opened by an earlier frame", () => {
  const { store, db } = freshStore();
  try {
    const recorder = createTurnRecorder({ store }, { turnId: "early-frame", sessionId: null });
    recorder.observeFrame({ type: "tool_use_start", toolUseId: "wax", toolName: "Bash" });
    expect(store.getSpan("early-frame:turn")?.sessionId).toBeNull();
    recorder.observeFrame({ type: "session_info", sessionId: "ithaca-session", isNew: true });
    recorder.observeFrame({ type: "session_info", sessionId: "other-session", isNew: false });
    recorder.finish("success");
    expect(store.getSpan("early-frame:turn")?.sessionId, "RECORDER_LATE_SESSION_BOUND").toBe(
      "ithaca-session",
    );
    expect(
      db.query("SELECT session_id FROM activity_run_rollups WHERE run_id='early-frame'").get(),
    ).toEqual({ session_id: "ithaca-session" });
  } finally {
    db.close();
  }
});

describe("activity store: a session's previous root span (#4801)", () => {
  const root = (
    store: ActivityStore,
    runId: string,
    session: { column?: string; attribute?: string },
    startedAt: number,
  ) =>
    store.startSpan({
      spanId: `${runId}-root`,
      runId,
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      startedAt,
      ...(session.column ? { sessionId: session.column } : {}),
      ...(session.attribute ? { attrs: { "session.id": session.attribute } } : {}),
    });

  test("the lookup searches the root-span session index, never a backwards walk over every span", () => {
    const { store, db } = freshStore();
    try {
      root(store, "voyage-1", { column: "ithaca" }, 1_000);
      store.startSpan({
        spanId: "voyage-1-tool",
        runId: "voyage-1",
        parentSpanId: "voyage-1-root",
        name: "tool",
        kind: "tool",
        origin: "session",
        startedAt: 1_001,
      });
      root(store, "voyage-2", { column: "ithaca" }, 2_000);
      const recorded = recordStatements(db);
      expect(
        createActivityStore(recorded.db).previousSessionRoot!("voyage-2-root", "ithaca")?.spanId,
      ).toBe("voyage-1-root");
      const lookup = recorded.statements.find(
        (statement) =>
          /FROM activity_spans/.test(statement.sql) && /invoke_agent/.test(statement.sql),
      )!;
      const steps = queryPlan(db, lookup);
      expect(
        steps.some((step) =>
          step.includes("USING INDEX idx_activity_spans_root_session (session_id=? AND rowid<?)"),
        ),
      ).toBe(true);
      expect(
        steps.some((step) =>
          step.includes("USING INDEX idx_activity_spans_root_session_attr (<expr>=? AND rowid<?)"),
        ),
      ).toBe(true);
      expect(
        steps.filter(
          (step) =>
            /^SEARCH activity_spans USING INTEGER PRIMARY KEY \(rowid<\?\)$/.test(step) ||
            /^SCAN activity_spans\b/.test(step),
        ),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("the open-run reads use the unfinished-span index instead of every run's spans", () => {
    const { db } = freshStore();
    try {
      for (const sql of [ACTIVITY_SQL.openSessionRuns, ACTIVITY_SQL.compactChanges]) {
        const steps = queryPlan(db, { sql, params: [] });
        expect({
          sql,
          unfinished: steps.some((step) => step.includes("idx_activity_spans_unfinished")),
          run: steps.some((step) => step.includes("idx_activity_spans_run")),
        }).toEqual({ sql, unfinished: true, run: false });
      }
    } finally {
      db.close();
    }
  });

  test("a root whose session id is only an attribute is still found, and the newer of the two kinds wins", () => {
    const { store, db } = freshStore();
    try {
      root(store, "voyage-1", { column: "ithaca" }, 1_000);
      root(store, "voyage-2", { attribute: "ithaca" }, 2_000);
      root(store, "voyage-3", { column: "ithaca" }, 3_000);
      root(store, "voyage-4", { attribute: "ithaca" }, 4_000);
      root(store, "elsewhere", { attribute: "ogygia" }, 4_500);
      root(store, "voyage-5", { column: "ithaca" }, 5_000);
      expect(
        db.query("SELECT session_id FROM activity_spans WHERE span_id = 'voyage-4-root'").get(),
      ).toEqual({ session_id: null });
      expect(store.previousSessionRoot!("voyage-5-root", "ithaca")?.spanId).toBe("voyage-4-root");
      expect(store.previousSessionRoot!("voyage-4-root", "ithaca")?.spanId).toBe("voyage-3-root");
      expect(store.previousSessionRoot!("voyage-3-root", "ithaca")?.spanId).toBe("voyage-2-root");
      expect(store.previousSessionRoot!("voyage-2-root", "ithaca")?.spanId).toBe("voyage-1-root");
      expect(store.previousSessionRoot!("voyage-1-root", "ithaca")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a root whose attributes are not JSON neither fails the migration nor the lookup", () => {
    const { store, db } = freshStore();
    try {
      for (const index of [
        "idx_activity_spans_root_session",
        "idx_activity_spans_root_session_attr",
        "idx_activity_spans_unfinished",
      ])
        db.run(`DROP INDEX ${index}`);
      db.query(`INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, session_id, attrs, started_at, writer)
        VALUES ('torn-root', 'torn', NULL, 'invoke_agent', 'turn', 'session', NULL, '{"session.id": "ithaca"', 500, 'loom')`).run();
      db.exec(
        readFileSync(
          join(import.meta.dir, "../migrations/101_activity_root_session_lookup.sql"),
          "utf8",
        ),
      );
      // A later root whose attributes are not JSON still inserts once the index exists.
      db.query(`INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, session_id, attrs, started_at, writer)
        VALUES ('torn-again', 'torn-again', NULL, 'invoke_agent', 'turn', 'session', NULL, '{"session.id"', 600, 'loom')`).run();
      root(store, "voyage-1", { attribute: "ithaca" }, 1_000);
      root(store, "voyage-2", { column: "ithaca" }, 2_000);
      expect(store.previousSessionRoot!("voyage-2-root", "ithaca")?.spanId).toBe("voyage-1-root");
      expect(store.previousSessionRoot!("voyage-1-root", "ithaca")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a pruned turn between two retained turns of one session is a gap", () => {
    const { store, db } = freshStore();
    try {
      root(store, "voyage-1", { column: "ithaca" }, 1_000);
      root(store, "voyage-3", { column: "ithaca" }, 3_000);
      expect(store.previousSessionRoot!("voyage-3-root", "ithaca")?.spanId).toBe("voyage-1-root");
      db.query(
        "INSERT INTO activity_run_rollups(run_id,origin,name,session_id,started_at,detail_pruned) VALUES('voyage-2','session','invoke_agent','ithaca',2000,1)",
      ).run();
      expect(store.previousSessionRoot!("voyage-3-root", "ithaca")).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("activity store: lifecycle reads join their client receipts (#4802)", () => {
  test("every lifecycle read returns the records captured before the receipt moved into the statement", () => {
    const { store, db } = freshStore();
    try {
      seedLifecycleReceipts(db, store);
      expect(readLifecycleReceipts(store)).toEqual(
        JSON.parse(
          readFileSync(
            new URL("./fixtures/activity-lifecycle-receipts.golden.json", import.meta.url),
            "utf8",
          ),
        ),
      );
    } finally {
      db.close();
    }
  });

  const seeded = (turns: number) => {
    const { store, db } = freshStore();
    for (let i = 0; i < turns; i++) {
      const at = 1_000 + i * 1_000;
      createTurnLifecycle(
        store,
        `voyage-${i}`,
        "ithaca",
        at,
        () => {},
        () => at + 300,
        "odysseus",
      ).finish("success");
    }
    return {
      db,
      count<T>(read: (store: ActivityStore) => T) {
        const recorded = recordStatements(db),
          value = read(createActivityStore(recorded.db));
        return { value, statements: recorded.statements.length };
      },
    };
  };

  test("a session's lifecycle snapshot runs the same statements for 10 and for 100 lifecycles", () => {
    const [small, large] = [10, 100].map(seeded);
    try {
      const few = small!.count((store) => store.snapshotLifecycles!({ sessionId: "ithaca" })),
        many = large!.count((store) => store.snapshotLifecycles!({ sessionId: "ithaca" }));
      expect([few.value.lifecycles.length, many.value.lifecycles.length]).toEqual([10, 100]);
      expect(Object.values(many.value.highWaterSeq).every((seq) => seq > 0)).toBe(true);
      expect(many.statements).toBe(few.statements);
    } finally {
      small!.db.close();
      large!.db.close();
    }
  });

  test("lifecycle changes run the same statements for 10 and for 100 change rows", () => {
    const [small, large] = [10, 100].map(seeded);
    try {
      const few = small!.count((store) => store.lifecycleChangesSince(0)),
        many = large!.count((store) => store.lifecycleChangesSince(0));
      expect(few.value.length).toBeGreaterThanOrEqual(10);
      expect(many.value.length).toBeGreaterThanOrEqual(100);
      expect(many.statements).toBe(few.statements);
    } finally {
      small!.db.close();
      large!.db.close();
    }
  });
});
