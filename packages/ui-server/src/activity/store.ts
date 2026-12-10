import { pricingForSpeed } from "../pricing/fast-output.js";
import { stoppedTime } from "./stopped-time.js";
import {
  clientTurnTimingSchema,
  MAX_CLIENT_TURN_RECEIPT_BYTES,
} from "@schlessera/brain-ui-sdk/schemas";
import type { ActivityTurnLifecycle } from "@schlessera/brain-ui-sdk/protocol";
import { lastLifecycleObservation, lifecycleTiming } from "./turn-lifecycle.js";
import { settleInboxBudgetRun } from "../inbox/budget.js";
/**
 * The activity store: the canonical record of agent activity (migration 007).
 *
 * Every unit of agent work — a turn, a tool call, a subagent run, a cron run —
 * is a span row forming a tree per run. Spans are written AT START (a
 * non-terminal row exists while the work runs — that is what makes
 * glance-checks, stuck-run detection, and "what is running?" queries
 * possible) and updated to a write-once terminal outcome.
 *
 * Ordering has two primitives, both minted here inside the write transaction:
 *
 * - `seq` is per-run monotonic and totally orders every delta-visible write
 *   within a run. A snapshot carries the run's high-water seq; a client
 *   discards deltas at or below it. Deltas are derived from committed rows —
 *   persist-then-emit — so the stream can never show what the store does not
 *   hold.
 * - `change_id` (AUTOINCREMENT rowid of activity_changes) is the GLOBAL
 *   cursor. It exists because per-run seq cannot discover a run the poller
 *   has never seen: a foreign writer's brand-new root span is visible only
 *   as "a change with a higher change_id than my cursor".
 *
 * Every write runs under an IMMEDIATE transaction: two processes write this
 * database (server + cron wrapper), and a deferred transaction losing the
 * upgrade race throws SQLITE_BUSY instead of waiting. `createUiDb` sets
 * `busy_timeout` so immediate transactions queue rather than throw.
 *
 * Nothing in here may ever fail the work being observed: callers that
 * instrument live turns wrap calls in try/catch and drop on error
 * (observability must not break the observed) — but the STORE itself throws
 * on programmer error, because a silent half-written record is worse than a
 * loud one.
 */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import { readSnapshot as sqliteReadSnapshot } from "../db/write-worker.js";
import {
  isBillingMode,
  isFailureOutcome,
  isPricingRoute,
  type BillingMode,
  type PricingRoute,
} from "@schlessera/brain-ui-sdk/protocol";

import { resolveStandalonePricingConfig } from "../config/env.js";
import { createModelPricing, type PricingRates } from "../pricing/model-pricing.js";
import type { PrincipalKind } from "../db/principals.js";
import { ACTIVITY_SQL } from "./sql.js";
import {
  GOOGLE_SPAN_PRUNE_BATCH,
  GOOGLE_SPAN_RETENTION_MS,
  GOOGLE_TOOL_SPAN_NAMES,
  isGoogleToolSpan,
} from "./google-spans.js";

export const SPAN_OUTCOMES = [
  "success",
  "error",
  "timeout",
  "cancelled",
  "denied",
  "interrupted",
] as const;
export type SpanOutcome = (typeof SPAN_OUTCOMES)[number];

export type SpanKind = "turn" | "tool" | "subagent" | "cron";
export type SpanOrigin = "session" | "cron" | "autonomous" | "compute";

function isPrincipalKind(value: unknown): value is PrincipalKind {
  return value === "owner" || value === "agent" || value === "ambient" || value === "system";
}

/** Token usage as spans carry it — OTel GenAI attribute semantics. */
export interface SpanUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  model?: string;
}

export interface SpanRow {
  spanId: string;
  runId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  origin: SpanOrigin;
  sessionId: string | null;
  jobName: string | null;
  principalId: string | null;
  attrs: Record<string, unknown>;
  startedAt: number;
  waitUntil: number | null;
  endedAt: number | null;
  outcome: SpanOutcome | null;
  outcomeReason: string | null;
  usage: SpanUsage;
  writer: string;
  lastHeartbeatAt: number | null;
}

export interface SpanEventRow {
  spanId: string;
  eventIndex: number;
  ts: number;
  eventType: string;
  payload: unknown;
  truncated: boolean;
}

/** One `activity_run_rollups` row, snake→camel. */
export interface RunRollupRow {
  runId: string;
  origin: SpanOrigin;
  name: string;
  sessionId: string | null;
  jobName: string | null;
  principalId: string | null;
  principalLabel: string | null;
  principalKind: PrincipalKind | null;
  startedAt: number;
  endedAt: number | null;
  outcome: SpanOutcome | null;
  durationMs: number | null;
  spanCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: number | null;
  /**
   * What the run actually cost, frozen at first computation (migration 010):
   * 0 for subscription-billed work regardless of tokens, priced usage for
   * api-billed. NULL = unknown, 0 = genuinely free.
   */
  effectiveCostUsd: number | null;
  /** Billing classification behind `effectiveCostUsd`; NULL = unknown. */
  billingMode: BillingMode | null;
  /** True when the effective cost was computed from estimated rates. */
  pricingEstimate: boolean | null;
  failureReason: string | null;
  detailPruned: boolean;
}

/**
 * The raw SQLite rows the mappers below read, column for column. Text
 * columns a CHECK or the writer constrains keep their union here, as they
 * did behind the old `any`; a mapper still validates what it cannot trust.
 */
export interface SpanDbRow {
  span_id: string;
  run_id: string;
  parent_span_id: string | null;
  name: string;
  kind: SpanKind;
  origin: SpanOrigin;
  session_id: string | null;
  job_name: string | null;
  attrs: string | null;
  started_at: number;
  wait_until: number | null;
  ended_at: number | null;
  outcome: SpanOutcome | null;
  outcome_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  model: string | null;
  writer: string;
  last_heartbeat_at: number | null;
  principal_id: string | null;
}

/** One `activity_events` row. */
export interface SpanEventDbRow {
  span_id: string;
  event_index: number;
  ts: number;
  event_type: string;
  payload: string | null;
}

/** One `activity_run_rollups` row. */
export interface RunRollupDbRow {
  run_id: string;
  origin: SpanOrigin;
  name: string;
  session_id: string | null;
  job_name: string | null;
  started_at: number;
  ended_at: number | null;
  outcome: SpanOutcome | null;
  duration_ms: number | null;
  span_count: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  failure_reason: string | null;
  detail_pruned: number;
  effective_cost_usd: number | null;
  billing_mode: string | null;
  pricing_estimate: number | null;
  principal_id: string | null;
  principal_label: string | null;
  principal_kind: string | null;
}

/** The `activity_changes` columns a change query selects beside its span or event. */
export interface ChangeDbRow {
  change_id: number;
  run_id: string;
  seq: number;
}

/** The one snake→camel mapper for rollup rows — every reader shares it. */
export function rowToRunRollup(r: RunRollupDbRow): RunRollupRow {
  return {
    runId: r.run_id,
    origin: r.origin,
    name: r.name,
    sessionId: r.session_id,
    jobName: r.job_name,
    principalId: r.principal_id ?? null,
    principalLabel: r.principal_label ?? null,
    principalKind: isPrincipalKind(r.principal_kind) ? r.principal_kind : null,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    outcome: r.outcome,
    durationMs: r.duration_ms,
    spanCount: r.span_count,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    costUsd: r.cost_usd,
    effectiveCostUsd: r.effective_cost_usd ?? null,
    // Migration 010 CHECKs this column, but a row written around them (older
    // binary, manual edit) must degrade to unknown, never to a wrong mode.
    billingMode: isBillingMode(r.billing_mode) ? r.billing_mode : null,
    pricingEstimate: r.pricing_estimate == null ? null : r.pricing_estimate === 1,
    failureReason: r.failure_reason,
    detailPruned: r.detail_pruned === 1,
  };
}

/**
 * Sum-of-KNOWNS over effective costs: unknown (NULL) rows contribute nothing
 * to the sum and are counted instead, so no aggregate can pass an unknown off
 * as $0 (AE3). One definition for every reader that folds rollup rows.
 */
export function sumEffectiveCost(rows: Array<{ effectiveCostUsd: number | null }>): {
  effectiveCostUsd: number;
  unpricedRuns: number;
} {
  let effectiveCostUsd = 0;
  let unpricedRuns = 0;
  for (const row of rows) {
    if (row.effectiveCostUsd === null) unpricedRuns += 1;
    else effectiveCostUsd += row.effectiveCostUsd;
  }
  return { effectiveCostUsd, unpricedRuns };
}

/**
 * What a set of rollup rows adds up to. Both cost sums are sum-of-KNOWNS,
 * and the two axes are counted SEPARATELY because they are independently
 * nullable: a subscription-billed run with no backend-reported cost has a
 * known effective cost of $0 and an unknown list price. The runs excluded
 * from the effective sum ride along as `unpricedRuns`, those excluded from
 * the list-price sum as `unpricedListCostRuns` (AE3).
 */
export interface RollupSummary {
  runs: number;
  failures: number;
  costUsd: number;
  effectiveCostUsd: number;
  unpricedRuns: number;
  /** Rows whose `costUsd` is unknown — the list-price axis' own counter. */
  unpricedListCostRuns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * The one fold over a window of rollups — the query_activity `rollups`
 * scope and the runtime stats channel both read through it, so a window
 * adds up the same way wherever it is asked for.
 */
export function summarizeRollups(rows: RunRollupRow[]): RollupSummary {
  const effective = sumEffectiveCost(rows);
  return {
    runs: rows.length,
    failures: rows.filter((r) => isFailureOutcome(r.outcome)).length,
    costUsd: rows.reduce((a, r) => a + (r.costUsd ?? 0), 0),
    effectiveCostUsd: effective.effectiveCostUsd,
    unpricedRuns: effective.unpricedRuns,
    unpricedListCostRuns: rows.filter((r) => r.costUsd === null).length,
    inputTokens: rows.reduce((a, r) => a + (r.inputTokens ?? 0), 0),
    outputTokens: rows.reduce((a, r) => a + (r.outputTokens ?? 0), 0),
    cacheReadTokens: rows.reduce((a, r) => a + (r.cacheReadTokens ?? 0), 0),
    cacheCreationTokens: rows.reduce((a, r) => a + (r.cacheCreationTokens ?? 0), 0),
  };
}

/** One committed write, as the delta stream sees it. */
export type ActivityChange =
  | { changeId: number; runId: string; seq: number; kind: "span"; span: SpanRow }
  | { changeId: number; runId: string; seq: number; kind: "event"; event: SpanEventRow };

export interface StartSpanInput {
  spanId: string;
  runId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  origin: SpanOrigin;
  sessionId?: string;
  jobName?: string;
  principalId?: string;
  attrs?: Record<string, unknown>;
  startedAt?: number;
}

export interface EndSpanInput {
  outcome: SpanOutcome;
  reason?: string;
  endedAt?: number;
  usage?: SpanUsage;
  attrs?: Record<string, unknown>;
}

export interface RunSnapshot {
  runId: string;
  spans: SpanRow[];
  events: SpanEventRow[];
  /** Full per-run high-water sequence from the same read transaction. */
  highWaterSeq: number;
  /** Global cursor at the same moment, for pinning a poller baseline. */
  changeCursor: number;
}

/** Days a finished run keeps its span detail before the digest-covered prune may take it (#4683). */
export const ACTIVITY_DETAIL_RETENTION_DAYS = 7;

export interface PruneOptions {
  /** Spans of runs that ended before this are prunable (digest floor).
   *  Absolute epoch ms, not an offset. */
  digestFloorAt: number;
  /** Minimum age (ms since ended) a run must reach before the digest floor
   *  may prune its detail. 0 reproduces floor-only pruning. The hard
   *  ceiling ignores it, and so does a Google tool span, pruned at
   *  `GOOGLE_SPAN_RETENTION_MS` whatever this says (#5125). */
  detailRetentionMs: number;
  /** Runs older than this are pruned REGARDLESS of the digest floor. */
  hardCeilingMs: number;
  now?: number;
  /** Max runs pruned per call — pruning is batched so writers are not starved. */
  batch?: number;
}

/** A single event payload is capped so no delta can approach the WS frame cap. */
export const MAX_EVENT_PAYLOAD_BYTES = 16_384;

export interface ActivityStore {
  writeLifecycle(record: ActivityTurnLifecycle, principalId?: string): void;
  writeClientReceipt?(
    turnId: string,
    principalId: string,
    timing: import("@schlessera/brain-ui-sdk/protocol").ClientTurnTiming,
  ): boolean;
  lifecycleChangesSince(
    cursor: number,
    limit?: number,
  ): Array<{
    changeId: number;
    runId: string;
    seq: number;
    kind: "lifecycle";
    lifecycle: ActivityTurnLifecycle;
  }>;
  lifecycle(turnId: string): ActivityTurnLifecycle | null;
  /** A lifecycle and its snapshot floor from one SQLite read transaction. */
  lifecycleSnapshot?(
    turnId: string,
  ): { lifecycle: ActivityTurnLifecycle; highWaterSeq: number } | null;
  lifecycles(sessionId?: string, limit?: number): ActivityTurnLifecycle[];
  /** Joined lifecycle data and its sequence from one read transaction. */
  snapshotLifecycles?(scope: { turnId?: string; sessionId?: string; limit?: number }): {
    lifecycles: ActivityTurnLifecycle[];
    highWaterSeq: Record<string, number>;
  };

  readonly writer: string;
  startSpan(input: StartSpanInput): SpanRow;
  /**
   * Terminal write. Write-once: returns false (and writes nothing) if the
   * span is already terminal or unknown. Merged-outcome precedence lives in
   * the CALLER (the host merges reporter enrichment before its single
   * terminal write); the store just enforces once-ness.
   */
  endSpan(spanId: string, input: EndSpanInput): boolean;
  /** Non-terminal field updates (usage enrichment, wait boundary, attrs). */
  patchSpan(
    spanId: string,
    patch: {
      /** Bind an unnamed active span once; a different established identity is refused. */
      sessionId?: string;
      principalId?: string;
      attrs?: Record<string, unknown>;
      usage?: SpanUsage;
      waitUntil?: number;
    },
  ): boolean;
  /**
   * Append one event; null (nothing written) for an unknown span. `cap`
   * lowers the payload size cap for this call — the store's 16 KB invariant
   * is the ceiling regardless. A capped payload is clipped and flagged
   * `truncated`.
   */
  appendEvent(
    spanId: string,
    eventType: string,
    payload: unknown,
    ts?: number,
    cap?: number,
  ): SpanEventRow | null;
  /** External writers touch their root span so staleness is heartbeat-age based. */
  heartbeat(spanId: string, at?: number): void;
  /** Close every open span of a run as `outcome` (children first), reason on all. */
  cascadeClose(runId: string, outcome: SpanOutcome, reason: string): number;
  /** Boot sweep: close THIS writer's leftover open spans as interrupted. */
  sweepOwnOrphans(): number;
  /** Close open spans whose root heartbeat (or own writer liveness) went stale. */
  sweepStale(staleAfterMs: number, now?: number): number;
  /** Open root spans running longer than the threshold — the watchdog signal. */
  findStuck(thresholdMs: number, now?: number): SpanRow[];
  changesSince(changeCursor: number, limit?: number): ActivityChange[];
  /**
   * Changes past the cursor whose span is a TERMINAL ROOT — the notifier's
   * detection query, filtered and joined SQL-side. One row per span (the
   * highest change_id it appears under).
   */
  terminalRootChangesSince(
    changeCursor: number,
    limit?: number,
  ): Array<{ changeId: number; span: SpanRow }>;
  latestChangeCursor(): number;
  snapshotRun(runId: string, rootOnly?: boolean): RunSnapshot | null;
  /** The run's high-water seq — what a full snapshot carries, without the reads. */
  runHighWaterSeq(runId: string): number;
  getSpan(spanId: string): SpanRow | null;
  /** Immediately preceding retained conversation root, not an older convenient baseline. */
  previousSessionRoot?(spanId: string, sessionId: string): SpanRow | null;
  openRootSpans(): SpanRow[];
  /**
   * The run's rollup row, or null. Rollups are written at the terminal and
   * survive detail pruning, so this is the run's terminal proof (#964).
   */
  runRollup?(runId: string): RunRollupRow | null;
  /** Upsert the run's rollup row from current span state (call on terminal). */
  rollupRun(runId: string): void;
  prune(options: PruneOptions): { runsPruned: number; spansDeleted: number };
}

type Awaitable<T> = T | Promise<T>;
/** The writes a store may commit off the event loop (#2814). */
export type ActivityWriteMethod =
  | "writeClientReceipt"
  | "writeLifecycle"
  | "startSpan"
  | "endSpan"
  | "patchSpan"
  | "appendEvent"
  | "heartbeat"
  | "cascadeClose"
  | "sweepOwnOrphans"
  | "sweepStale"
  | "rollupRun"
  | "prune";

/**
 * The store as the hosted server holds it. Reads are synchronous on the
 * caller's connection; a write's result may be a promise, because the server
 * commits standalone writes in its write worker, off the event loop
 * (`createOffloopActivityStore`). Each write is atomic, and writes commit in
 * call order. An `ActivityStore` is one whose writes all commit before they
 * return.
 */
export type AwaitableActivityStore = Omit<ActivityStore, ActivityWriteMethod> & {
  [K in Exclude<ActivityWriteMethod, "writeClientReceipt">]: (
    ...args: Parameters<ActivityStore[K]>
  ) => Awaitable<ReturnType<ActivityStore[K]>>;
} & {
  writeClientReceipt?: (
    ...args: Parameters<NonNullable<ActivityStore["writeClientReceipt"]>>
  ) => Awaitable<ReturnType<NonNullable<ActivityStore["writeClientReceipt"]>>>;
};

/**
 * The pricing dependency rollups price through. `resolve` MUST be synchronous
 * — it is called inside the rollup write transaction, which never awaits.
 */
export interface RollupPricing {
  resolve(modelId: string, route?: PricingRoute): PricingRates | null;
}

export interface CreateActivityStoreOptions {
  /** Process identity stamped on every span this store writes. */
  writer?: string;
  /**
   * Pricing seam for rollup-time effective cost. Defaults to an env-derived
   * `createModelPricing` instance (the `$BRAIN_PATH` cache and the bundled
   * snapshot are both synchronous reads), constructed on first rollup — so
   * the cron wrapper's bare `createActivityStore(db)` prices identically to
   * the server with no wiring of its own. Tests inject a fake to stay
   * network- and disk-free (the default is also disabled under NODE_ENV=test,
   * mirroring the discovery flag's default).
   */
  pricing?: RollupPricing;
  /** Optional structured logger for boot-sweep quarantine notices (#5132). */
  log?: Logger;
}

/** Closing steps whose work may confirm after the terminal (#4520). */
const LATE_CLOSING_STEPS = new Set(["failure_recording"]);

/**
 * The stored closing steps with each unended late step's end filled from
 * `record`, or undefined when nothing new ends. Nothing else may change.
 */
function lateClosingEnds(
  previous: ActivityTurnLifecycle,
  record: ActivityTurnLifecycle,
): ActivityTurnLifecycle["openSubPhases"] {
  let filled = false;
  // Repeated steps keep their order, so the nth stored occurrence pairs with
  // the nth incoming one; one confirmation never ends a sibling's step.
  const occurrence = (steps: ActivityTurnLifecycle["openSubPhases"], name: string) =>
    (steps ?? []).filter((step) => step.phase === "closing" && step.name === name);
  const seen = new Map<string, number>();
  const steps = previous.openSubPhases?.map((step) => {
    if (step.phase !== "closing" || !LATE_CLOSING_STEPS.has(step.name)) return step;
    const index = seen.get(step.name) ?? 0;
    seen.set(step.name, index + 1);
    if (step.endedAt !== null) return step;
    const other = occurrence(record.openSubPhases, step.name)[index];
    const ended = other?.startedAt === step.startedAt ? other.endedAt : undefined;
    if (typeof ended !== "number" || !Number.isFinite(ended) || ended < step.startedAt) return step;
    filled = true;
    return { ...step, endedAt: ended };
  });
  return filled ? steps : undefined;
}

export function createActivityStore(
  db: Database,
  options: CreateActivityStoreOptions = {},
): ActivityStore {
  const writer = options.writer ?? `pid:${process.pid}:${Date.now()}`;

  // Lazy so a store that never rolls up (span-only paths, most tests)
  // touches neither the env nor the disk. The env reads live in
  // config/env.ts — the one chokepoint the env-access gate allows. Every
  // wrapper whose transaction can reach rollupRunInTx calls this BEFORE
  // entering `inWrite`, so the SQLite write lock never covers the two
  // synchronous JSON reads construction costs.
  let pricing: RollupPricing | undefined = options.pricing;
  const getPricing = (): RollupPricing =>
    (pricing ??= createModelPricing(resolveStandalonePricingConfig()));

  // bun:sqlite transactions: `.immediate` takes the write lock up front, so a
  // concurrent writer waits (busy_timeout) instead of failing mid-upgrade.
  const inWrite = <T>(fn: () => T): T => db.transaction(fn).immediate();
  // Read-only WAL snapshots bypass the app writer turn (#5130).
  const readSnapshot = <T>(read: () => T): T => sqliteReadSnapshot(db, read);

  function nextSeq(runId: string): number {
    const row = db.query(ACTIVITY_SQL.nextSeq).get(runId) as { hi: number };
    return row.hi + 1;
  }

  function logChange(runId: string, seq: number, spanId: string, eventIndex?: number) {
    db.query(ACTIVITY_SQL.insertChange).run(runId, seq, spanId, eventIndex ?? null);
  }

  function rowToSpan(r: SpanDbRow): SpanRow {
    return {
      spanId: r.span_id,
      runId: r.run_id,
      parentSpanId: r.parent_span_id,
      name: r.name,
      kind: r.kind,
      origin: r.origin,
      sessionId: r.session_id,
      jobName: r.job_name,
      principalId: r.principal_id ?? null,
      attrs: safeParse(r.attrs) ?? {},
      startedAt: r.started_at,
      waitUntil: r.wait_until,
      endedAt: r.ended_at,
      outcome: r.outcome,
      outcomeReason: r.outcome_reason,
      usage: {
        inputTokens: r.input_tokens ?? undefined,
        outputTokens: r.output_tokens ?? undefined,
        cacheReadTokens: r.cache_read_tokens ?? undefined,
        cacheCreationTokens: r.cache_creation_tokens ?? undefined,
        costUsd: r.cost_usd ?? undefined,
        model: r.model ?? undefined,
      },
      writer: r.writer,
      lastHeartbeatAt: r.last_heartbeat_at,
    };
  }

  function rowToEvent(r: SpanEventDbRow): SpanEventRow {
    const parsed = safeParse(r.payload) as { v?: unknown; truncated?: boolean } | undefined;
    return {
      spanId: r.span_id,
      eventIndex: r.event_index,
      ts: r.ts,
      eventType: r.event_type,
      payload: parsed?.v,
      truncated: parsed?.truncated === true,
    };
  }

  function getSpanRaw(spanId: string): SpanRow | null {
    const r = db.query(ACTIVITY_SQL.spanById).get(spanId) as SpanDbRow | null;
    return r ? rowToSpan(r) : null;
  }

  function runHighWaterSeqRaw(runId: string): number {
    const row = db.query(ACTIVITY_SQL.nextSeq).get(runId) as { hi: number };
    return row.hi;
  }

  function endSpanInTx(spanId: string, input: EndSpanInput): boolean {
    const existing = db.query(ACTIVITY_SQL.spanStateById).get(spanId) as {
      run_id: string;
      outcome: string | null;
      attrs: string | null;
      session_id: string | null;
    } | null;
    if (!existing || existing.outcome !== null) return false;

    const endedAt = input.endedAt ?? Date.now();
    const attrs = input.attrs
      ? JSON.stringify({ ...(safeParse(existing.attrs) ?? {}), ...input.attrs })
      : existing.attrs;
    const u = input.usage ?? {};
    db.query(ACTIVITY_SQL.endSpan).run(
      input.outcome,
      input.reason ?? null,
      endedAt,
      attrs,
      u.inputTokens ?? null,
      u.outputTokens ?? null,
      u.cacheReadTokens ?? null,
      u.cacheCreationTokens ?? null,
      u.costUsd ?? null,
      u.model ?? null,
      spanId,
    );
    logChange(existing.run_id, nextSeq(existing.run_id), spanId);
    return true;
  }

  /** Close every open span of the run (children first) and roll it up. */
  function closeRunInTx(runId: string, outcome: SpanOutcome, reason: string): number {
    const open = db.query(ACTIVITY_SQL.openSpansByRun).all(runId) as Array<{ span_id: string }>;
    let closed = 0;
    for (const { span_id } of open) {
      if (endSpanInTx(span_id, { outcome, reason })) closed++;
    }
    if (closed > 0) rollupRunInTx(runId);
    return closed;
  }

  function rollupRunInTx(runId: string) {
    const rows = db.query(ACTIVITY_SQL.spansByRun).all(runId) as SpanDbRow[];
    const spans = rows.map(rowToSpan);
    if (spans.length === 0) return;
    const root = spans.find((s) => s.parentSpanId === null) ?? spans[0]!;
    // Aggregation scope: ROOT spans only. Result-level accounting (the
    // SDK's modelUsage) already includes subagent consumption — summing the
    // tree would double-count every fan-out. Verified empirically (plan U3
    // smoke test).
    // A Google tool span's reason is a Google failure pattern, kept at most
    // GOOGLE_SPAN_RETENTION_MS; the rollup is kept forever, so it never
    // takes its reason from one (#5125).
    const failure =
      root.outcome === "success"
        ? null
        : (spans.find(
            (s) =>
              (s.outcome === "error" || s.outcome === "timeout") &&
              s.outcomeReason != null &&
              !isGoogleToolSpan(s),
          )?.outcomeReason ?? (root.outcome === "interrupted" ? "interrupted" : null));

    // Only a valid root-span attribute establishes this run's billing.
    // Server credentials and runtime identity cannot prove what a child
    // used. Missing/invalid evidence stays unknown for every run origin.
    const attrBilling = root.attrs["brain.billing_mode"];
    const billingMode: BillingMode | null = isBillingMode(attrBilling) ? attrBilling : null;

    // List-price math runs regardless of billing mode: it gap-fills a
    // missing backend cost_usd (pi without snapshots, cron) AND provides the
    // api-billed effective number. resolve() is synchronous by contract —
    // nothing here may await inside the write transaction.
    // The route the run's inference actually took, recorded on the root span
    // at run start from its resolved profile. As with billing there is NO
    // ambient fallback: this process's environment says nothing about which
    // endpoint some other backend's turn went out on, and a wrong route would
    // freeze the wrong catalog's rate into the rollup. Absent means pricing
    // resolves by model id alone — what every run did before routes existed.
    const attrRoute = root.attrs["brain.pricing_route"];
    const pricingRoute = isPricingRoute(attrRoute) ? attrRoute : undefined;

    const usage = usageForPricing(root, spans);
    // A fast run (#4310) is priced at its fast rate, never from the
    // catalog's standard rates, and is real spend on every billing mode.
    const fast = root.attrs["brain.output_speed"] === "fast";
    const priced =
      usage.kind === "usage"
        ? priceUsage(
            usage.byModel,
            pricingForSpeed(getPricing(), fast ? "fast" : undefined),
            pricingRoute,
          )
        : null;

    // Effective-cost semantics (NULL = unknown, 0 = genuinely free):
    // subscription → 0 regardless of tokens (AE1); api → the priced sum —
    // 0 when the run verifiably consumed nothing, NULL when usage was never
    // recorded (denied before inference) or any contributing model/rate is
    // missing. The estimate flag qualifies the effective number, so it is
    // NULL exactly when that is, and 0 for a subscription $0 (exact, not
    // estimated).
    // An unclassified run (missing/invalid billing attr) prices as unknown:
    // no subscription-zero, no api pricing.
    const effectiveCostUsd =
      billingMode === null
        ? null
        : billingMode === "subscription" && !fast
          ? 0
          : (priced?.costUsd ?? null);
    const pricingEstimate =
      billingMode === null
        ? null
        : billingMode === "subscription" && !fast
          ? 0
          : priced
            ? priced.estimate
              ? 1
              : 0
            : null;
    const costUsd = root.usage.costUsd ?? priced?.costUsd ?? null;
    const principal = root.principalId
      ? (db.query("SELECT label, kind FROM principals WHERE id = ?").get(root.principalId) as {
          label: string;
          kind: PrincipalKind;
        } | null)
      : null;

    db.query(
      ACTIVITY_SQL.upsertRollup,
      // Every cost column is FROZEN at first non-NULL write (AE5): a re-rollup
      // after a pricing refresh must not silently reprice history — only a
      // still-NULL slot may be filled by a later computation. cost_usd gets
      // the plain first-write-wins COALESCE (the terminal endSpan already
      // merged the backend's authoritative number before the first rollup).
      // The effective/estimate pair additionally requires the LATER fill to
      // agree with the frozen classification: billing_mode is first-write-wins,
      // and a slot left NULL under one classification must never be filled by
      // a number computed under a different one (a subscription $0 landing on
      // an api-classified row would fabricate a cross-classified price).
    ).run(
      runId,
      root.origin,
      root.name,
      root.sessionId,
      root.jobName,
      root.principalId,
      principal?.label ?? null,
      principal?.kind ?? null,
      root.startedAt,
      root.endedAt,
      root.outcome,
      root.endedAt !== null ? root.endedAt - root.startedAt : null,
      spans.length,
      root.usage.inputTokens ?? null,
      root.usage.outputTokens ?? null,
      root.usage.cacheReadTokens ?? null,
      root.usage.cacheCreationTokens ?? null,
      costUsd,
      effectiveCostUsd,
      billingMode,
      pricingEstimate,
      failure,
    );
    if (root.endedAt !== null) settleInboxBudgetRun(db, runId, "settled", Date.now(), getPricing());
  }

  /** The client receipt, read in the lifecycle's own statement and capped in SQL; its one placeholder binds the cap. */
  const CLIENT_RECEIPT = `CAST(substr(CAST(k.receipt AS BLOB), 1, ?) AS TEXT) AS receipt, length(CAST(k.receipt AS BLOB)) AS receiptBytes`;
  const RECEIPT_CAP = MAX_CLIENT_TURN_RECEIPT_BYTES + 1;
  const withClient = (
    record: ActivityTurnLifecycle,
    row: { receipt: string | null; receiptBytes: number | null },
  ): ActivityTurnLifecycle => {
    const { clientTiming: _timing, clientTimingUnavailable: _unavailable, ...hostRecord } = record;
    const host = lifecycleTiming(hostRecord);
    if (row.receipt === null) return host;
    if (row.receiptBytes === null || row.receiptBytes > MAX_CLIENT_TURN_RECEIPT_BYTES)
      return { ...host, clientTimingUnavailable: "invalid_receipt" };
    try {
      const timing = clientTurnTimingSchema.safeParse(JSON.parse(row.receipt));
      if (timing.success) return { ...host, clientTiming: timing.data };
    } catch {
      /* Retain the corrupt row; only its optional measurement is unavailable. */
    }
    return { ...host, clientTimingUnavailable: "invalid_receipt" };
  };
  type JoinedRow = { record: string; receipt: string | null; receiptBytes: number | null };
  const lifecycle = (id: string): ActivityTurnLifecycle | null => {
    const read = () => {
      const row = db
        .query(`SELECT l.record, ${CLIENT_RECEIPT} FROM activity_turn_lifecycles l LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
        WHERE l.turn_id = ?`)
        .get(RECEIPT_CAP, id) as JoinedRow | null;
      return row ? withClient(JSON.parse(row.record), row) : null;
    };
    return readSnapshot(read);
  };
  const lifecycles = (sessionId?: string, limit = 100): ActivityTurnLifecycle[] => {
    const read = () => {
      const rows =
        sessionId === undefined
          ? db
              .query(`SELECT l.record, ${CLIENT_RECEIPT} FROM activity_turn_lifecycles l LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
          ORDER BY l.accepted_at DESC LIMIT ?`)
              .all(RECEIPT_CAP, limit)
          : db
              .query(`SELECT l.record, ${CLIENT_RECEIPT} FROM activity_turn_lifecycles l LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
          WHERE l.session_id = ? ORDER BY l.accepted_at DESC LIMIT ?`)
              .all(RECEIPT_CAP, sessionId, limit);
      return (rows as JoinedRow[]).map((row) => withClient(JSON.parse(row.record), row));
    };
    return readSnapshot(read);
  };
  return {
    writer,
    previousSessionRoot(spanId, sessionId) {
      // The session is the root's column or, while that is NULL, its attribute: one indexed lookup each, newest wins.
      const row = db
        .query(`SELECT * FROM activity_spans WHERE rowid IN (
          SELECT rowid FROM (SELECT rowid FROM activity_spans WHERE parent_span_id IS NULL AND session_id = ?
            AND origin = 'session' AND name = 'invoke_agent' AND rowid < (SELECT rowid FROM activity_spans WHERE span_id = ?)
            ORDER BY rowid DESC LIMIT 1)
          UNION ALL
          SELECT rowid FROM (SELECT rowid FROM activity_spans WHERE parent_span_id IS NULL AND session_id IS NULL AND json_valid(attrs) AND json_extract(attrs, '$."session.id"') = ?
            AND origin = 'session' AND name = 'invoke_agent' AND rowid < (SELECT rowid FROM activity_spans WHERE span_id = ?)
            ORDER BY rowid DESC LIMIT 1))
        ORDER BY rowid DESC LIMIT 1`)
        .get(sessionId, spanId, sessionId, spanId) as SpanDbRow | null;
      if (!row) return null;
      const prior = rowToSpan(row);
      // A pruned newer turn is a gap, never permission to compare an older
      // convenient prefix. Equal timestamps conservatively remain unknown.
      const gap = db
        .query(`SELECT 1 FROM activity_run_rollups WHERE session_id = ? AND name = 'invoke_agent'
        AND detail_pruned = 1 AND started_at >= ? AND started_at <=
          (SELECT started_at FROM activity_spans WHERE span_id = ?) LIMIT 1`)
        .get(sessionId, prior.startedAt, spanId);
      return gap ? null : prior;
    },
    lifecycle,
    lifecycleSnapshot(turnId) {
      return readSnapshot(() => {
        const record = lifecycle(turnId);
        return record
          ? { lifecycle: record, highWaterSeq: runHighWaterSeqRaw(record.lifecycleId) }
          : null;
      });
    },
    lifecycles,
    snapshotLifecycles(scope) {
      return readSnapshot(() => {
        const records = scope.turnId
          ? [lifecycle(scope.turnId)].filter(
              (record): record is ActivityTurnLifecycle => record !== null,
            )
          : lifecycles(scope.sessionId, scope.limit);
        // Every returned run's high water in one grouped read; a run with no change row stays 0, as `nextSeq` reads it.
        const highWater = new Map(
          (
            db
              .query(
                "SELECT run_id, MAX(seq) AS hi FROM activity_changes WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id",
              )
              .all(JSON.stringify(records.map((record) => record.lifecycleId))) as Array<{
              run_id: string;
              hi: number;
            }>
          ).map((row) => [row.run_id, row.hi]),
        );
        return {
          lifecycles: records,
          highWaterSeq: Object.fromEntries(
            records.map((record) => [record.lifecycleId, highWater.get(record.lifecycleId) ?? 0]),
          ),
        };
      });
    },
    lifecycleChangesSince(cursor, limit = 500) {
      return readSnapshot(() => {
        const rows = db
          .query(`SELECT c.change_id,c.run_id,c.seq,l.record,${CLIENT_RECEIPT} FROM activity_changes c
          JOIN activity_turn_lifecycles l ON l.turn_id = substr(c.run_id, 11) AND c.span_id = c.run_id
          LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
          WHERE c.change_id > ? ORDER BY c.change_id LIMIT ?`)
          .all(RECEIPT_CAP, cursor, limit) as Array<ChangeDbRow & JoinedRow>;
        return rows.map((r) => ({
          changeId: r.change_id,
          runId: r.run_id,
          seq: r.seq,
          kind: "lifecycle" as const,
          lifecycle: withClient(JSON.parse(r.record), r),
        }));
      });
    },
    writeClientReceipt(turnId, principalId, timing) {
      // Strict projection at the storage boundary too: callers cannot smuggle
      // host fields through a cast. First accepted report wins atomically.
      const parsed = clientTurnTimingSchema.safeParse(timing);
      if (!parsed.success) return false;
      return inWrite(() => {
        const changed = db
          .query(`UPDATE activity_turn_clients SET receipt = ?
          WHERE turn_id = ? AND principal_id = ? AND receipt IS NULL
          AND EXISTS (SELECT 1 FROM activity_turn_lifecycles WHERE turn_id = ? AND ended_at IS NOT NULL)`)
          .run(JSON.stringify(parsed.data), turnId, principalId, turnId).changes;
        if (!changed) return false;
        const id = `lifecycle:${turnId}`;
        logChange(id, nextSeq(id), id);
        return true;
      });
    },
    writeLifecycle(record, principalId) {
      inWrite(() => {
        const existing = db
          .query("SELECT ended_at FROM activity_turn_lifecycles WHERE turn_id = ?")
          .get(record.turnId) as { ended_at: number | null } | null;
        const previous = (() => {
          if (!existing) return null;
          try {
            const parsed = lifecycle(record.turnId);
            // If SQLite says the row is still open, a corrupt JSON payload claiming endedAt != null must not block closing/quarantine (#5132).
            if (existing.ended_at === null && parsed?.endedAt != null) return null;
            return parsed;
          } catch {
            // Allow quarantine to close an unparseable open row; never silently overwrite a terminal one (#5132).
            if (existing.ended_at === null) return null;
            throw new Error(
              `Malformed terminal activity lifecycle record for turn ${record.turnId}`,
            );
          }
        })();
        // A terminal stays immutable. Only its two trailing host receipts and
        // a late-confirmed closing step (#4520) may fill an unknown timestamp;
        // an orphan sweep cannot be reopened.
        if (previous?.endedAt != null) {
          if (
            previous.outcome === "interrupted" ||
            previous.endedAt !== record.endedAt ||
            previous.outcome !== record.outcome
          )
            return;
          const lateEnds = lateClosingEnds(previous, record);
          if (
            !(previous.recorderSettledAt == null && record.recorderSettledAt != null) &&
            !(previous.idleEmittedAt == null && record.idleEmittedAt != null) &&
            !lateEnds
          )
            return;
          // Fill only what is new; a stored receipt keeps its value and presence.
          record = {
            ...previous,
            ...(previous.recorderSettledAt == null && record.recorderSettledAt != null
              ? { recorderSettledAt: record.recorderSettledAt }
              : {}),
            ...(previous.idleEmittedAt == null && record.idleEmittedAt != null
              ? { idleEmittedAt: record.idleEmittedAt }
              : {}),
            ...(lateEnds ? { openSubPhases: lateEnds } : {}),
          };
        }
        // Client data is never part of the completed host envelope.
        const {
          clientTiming: _clientTiming,
          clientTimingUnavailable: _unavailable,
          ...hostRecord
        } = record;
        if (hostRecord.endedAt !== null && previous?.endedAt == null && hostRecord.holds) {
          hostRecord.stoppedTime = stoppedTime(hostRecord.holds);
        }
        const value = lifecycleTiming(hostRecord);
        db.query(`INSERT INTO activity_turn_lifecycles VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(turn_id) DO UPDATE SET session_id=excluded.session_id, ended_at=excluded.ended_at, record=excluded.record`).run(
          value.turnId,
          value.sessionId,
          value.acceptedAt,
          value.endedAt,
          JSON.stringify(value),
        );
        if (principalId)
          db.query(
            "INSERT INTO activity_turn_clients (turn_id, principal_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
          ).run(value.turnId, principalId);
        logChange(value.lifecycleId, nextSeq(value.lifecycleId), value.lifecycleId);
      });
    },

    startSpan(input) {
      return inWrite(() => {
        const startedAt = input.startedAt ?? Date.now();
        db.query(ACTIVITY_SQL.insertSpan).run(
          input.spanId,
          input.runId,
          input.parentSpanId ?? null,
          input.name,
          input.kind,
          input.origin,
          input.sessionId ?? null,
          input.jobName ?? null,
          input.principalId ?? null,
          input.attrs ? JSON.stringify(input.attrs) : null,
          startedAt,
          writer,
          input.parentSpanId ? null : startedAt,
        );
        logChange(input.runId, nextSeq(input.runId), input.spanId);
        return getSpanRaw(input.spanId)!;
      });
    },

    endSpan(spanId, input) {
      return inWrite(() => endSpanInTx(spanId, input));
    },

    patchSpan(spanId, patch) {
      return inWrite(() => {
        const existing = db.query(ACTIVITY_SQL.spanStateById).get(spanId) as {
          run_id: string;
          outcome: string | null;
          attrs: string | null;
          session_id: string | null;
        } | null;
        if (!existing || existing.outcome !== null) return false;
        if (
          patch.sessionId !== undefined &&
          (typeof patch.sessionId !== "string" ||
            !patch.sessionId ||
            (existing.session_id !== null && existing.session_id !== patch.sessionId))
        )
          return false;
        const attrs = patch.attrs
          ? JSON.stringify({ ...(safeParse(existing.attrs) ?? {}), ...patch.attrs })
          : existing.attrs;
        const u = patch.usage ?? {};
        db.query(ACTIVITY_SQL.patchSpan).run(
          patch.sessionId ?? null,
          patch.principalId ?? null,
          attrs,
          patch.waitUntil ?? null,
          u.inputTokens ?? null,
          u.outputTokens ?? null,
          u.cacheReadTokens ?? null,
          u.cacheCreationTokens ?? null,
          u.costUsd ?? null,
          u.model ?? null,
          spanId,
        );
        logChange(existing.run_id, nextSeq(existing.run_id), spanId);
        return true;
      });
    },

    appendEvent(spanId, eventType, payload, ts, cap) {
      return inWrite(() => {
        const span = db.query(ACTIVITY_SQL.spanRunById).get(spanId) as { run_id: string } | null;
        if (!span) return null;
        const next = db.query(ACTIVITY_SQL.nextEventIndex).get(spanId) as { idx: number };
        const stored = capPayload(payload, cap);
        const at = ts ?? Date.now();
        db.query(ACTIVITY_SQL.insertEvent).run(
          spanId,
          next.idx,
          at,
          eventType,
          JSON.stringify(stored),
        );
        logChange(span.run_id, nextSeq(span.run_id), spanId, next.idx);
        // Built from the values just written — no read-back needed.
        return {
          spanId,
          eventIndex: next.idx,
          ts: at,
          eventType,
          payload: stored.v,
          truncated: stored.truncated === true,
        };
      });
    },

    heartbeat(spanId, at) {
      inWrite(() => {
        // Deliberately NOT change-logged: a heartbeat is liveness metadata,
        // not activity the client needs a delta for.
        db.query(ACTIVITY_SQL.heartbeat).run(at ?? Date.now(), spanId);
      });
    },

    cascadeClose(runId, outcome, reason) {
      getPricing(); // construct outside the write lock; rollup reuses it
      return inWrite(() => closeRunInTx(runId, outcome, reason));
    },

    sweepOwnOrphans() {
      // "Own" means this PROCESS IDENTITY's rows from a previous life. The
      // writer stamp includes the start time, so rows written by the
      // current instance never match a fresh store's sweep... but a boot
      // sweep runs before any spans are written, so sweeping by pid-prefix
      // alone would be wrong across pid reuse. Sweep session and autonomous
      // open spans instead: only THIS server writes those spans, and at
      // boot none of ours can legitimately be open.
      //
      // Candidates are read OUTSIDE the write transaction — the common case
      // finds nothing and must not take the exclusive lock for it. The close
      // loop re-checks open-ness inside the transaction (endSpanInTx is
      // write-once), so a race just skips.
      const open = db.query(ACTIVITY_SQL.openSessionRuns).all() as Array<{ run_id: string }>;
      // Same single-server recovery ownership as session spans, including
      // admission-only records with no backend root to discover. Contain any
      // single malformed historical row so remaining orphans still sweep (#5132).
      const envelopes = db
        .query(
          "SELECT turn_id, session_id, accepted_at, record FROM activity_turn_lifecycles WHERE ended_at IS NULL",
        )
        .all() as {
        turn_id: string;
        session_id: string | null;
        accepted_at: number;
        record: string;
      }[];
      const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === "object" && value !== null && !Array.isArray(value);
      const isObjectArray = (value: unknown): boolean =>
        value === undefined || (Array.isArray(value) && value.every(isRecord));
      for (const row of envelopes) {
        let swept = false;
        try {
          const parsed: unknown = JSON.parse(row.record);
          if (
            isRecord(parsed) &&
            parsed.turnId === row.turn_id &&
            typeof parsed.lifecycleId === "string" &&
            typeof parsed.acceptedAt === "number" &&
            Number.isFinite(parsed.acceptedAt) &&
            (parsed.sessionId === null || typeof parsed.sessionId === "string") &&
            isObjectArray(parsed.holds) &&
            isObjectArray(parsed.hostEvents) &&
            isObjectArray(parsed.subPhases) &&
            isObjectArray(parsed.openSubPhases) &&
            (parsed.backendMissingEvidence === undefined ||
              Array.isArray(parsed.backendMissingEvidence))
          ) {
            const record = parsed as unknown as ActivityTurnLifecycle;
            const endedAt = lastLifecycleObservation(record);
            if (typeof endedAt === "number" && Number.isFinite(endedAt)) {
              this.writeLifecycle({
                ...record,
                endedAt,
                outcome: "interrupted",
                reason: "server restarted",
              });
              swept = true;
            }
          }
        } catch {
          /* quarantined below */
        }
        if (!swept) {
          this.writeLifecycle({
            recorderSettledAt: null,
            idleEmittedAt: null,
            holds: [],
            hostEvents: [],
            skippedPhases: [],
            lifecycleId: `lifecycle:${row.turn_id}`,
            turnId: row.turn_id,
            sessionId: row.session_id,
            backendRunId: null,
            acceptedAt: row.accepted_at,
            dequeuedAt: null,
            governedStartedAt: null,
            governedAcquiredAt: null,
            budgetStartedAt: null,
            budgetAdmittedAt: null,
            journalStartedAt: null,
            journalBeganAt: null,
            backendInvokedAt: null,
            firstRelayRequestAt: null,
            backendMissingEvidence: [],
            backendEvidenceOmitted: 0,
            firstFrameAt: null,
            failureObservedAt: null,
            endedAt: row.accepted_at,
            outcome: "interrupted",
            reason: "lifecycle_record_malformed",
            totalElapsedMs: null,
            timeToFirstFrameMs: null,
            queueWaitMs: null,
            governedAdmissionMs: null,
            budgetAdmissionMs: null,
            journalBeginMs: null,
            backendStartupMs: null,
            subPhases: [],
            openSubPhases: [],
          });
          options.log?.emit({
            severityText: "WARN",
            body: "Malformed activity lifecycle record quarantined during orphan sweep",
            attributes: { "turn.id": row.turn_id, "error.type": "lifecycle_record_malformed" },
          });
        }
      }
      if (open.length === 0) return envelopes.length;
      getPricing(); // construct outside the write lock; rollup reuses it
      return inWrite(() => {
        let closed = 0;
        for (const { run_id } of open) {
          closed += closeRunInTx(run_id, "interrupted", "server restarted");
        }
        return closed;
      });
    },

    sweepStale(staleAfterMs, now) {
      const cutoff = (now ?? Date.now()) - staleAfterMs;
      // Staleness is judged on ROOT heartbeat age — never span age — so a
      // legitimately long, quiet run with a live writer is never killed.
      // Candidate read outside the write transaction, same as sweepOwnOrphans.
      const staleRoots = db.query(ACTIVITY_SQL.staleRoots).all(writer, cutoff) as Array<{
        span_id: string;
        run_id: string;
      }>;
      if (staleRoots.length === 0) return 0;
      getPricing(); // construct outside the write lock; rollup reuses it
      return inWrite(() => {
        let closed = 0;
        for (const { run_id } of staleRoots) {
          closed += closeRunInTx(run_id, "interrupted", "writer went silent");
        }
        return closed;
      });
    },

    findStuck(thresholdMs, now) {
      const cutoff = (now ?? Date.now()) - thresholdMs;
      return (db.query(ACTIVITY_SQL.stuckRoots).all(cutoff) as SpanDbRow[]).map(rowToSpan);
    },

    changesSince(changeCursor, limit = 500) {
      // Set-based: one join per change kind instead of a lookup per row. A
      // change whose span/event row was pruned drops out via the join, same
      // as the old per-row miss.
      const spanRows = db.query(ACTIVITY_SQL.spanChanges).all(changeCursor, limit) as Array<
        ChangeDbRow & SpanDbRow
      >;
      const eventRows = db.query(ACTIVITY_SQL.eventChanges).all(changeCursor, limit) as Array<
        ChangeDbRow & SpanEventDbRow
      >;
      const changes: ActivityChange[] = [
        ...spanRows.map((r): ActivityChange => ({
          changeId: r.change_id,
          runId: r.run_id,
          seq: r.seq,
          kind: "span",
          span: rowToSpan(r),
        })),
        ...eventRows.map((r): ActivityChange => ({
          changeId: r.change_id,
          runId: r.run_id,
          seq: r.seq,
          kind: "event",
          event: rowToEvent(r),
        })),
      ];
      changes.sort((a, b) => a.changeId - b.changeId);
      return changes.length > limit ? changes.slice(0, limit) : changes;
    },

    terminalRootChangesSince(changeCursor, limit = 500) {
      const rows = db.query(ACTIVITY_SQL.terminalRootChanges).all(changeCursor, limit) as Array<
        ChangeDbRow & SpanDbRow
      >;
      return rows.map((r) => ({ changeId: r.change_id, span: rowToSpan(r) }));
    },

    latestChangeCursor() {
      const row = db.query(ACTIVITY_SQL.latestChangeCursor).get() as { hi: number };
      return row.hi;
    },

    snapshotRun(runId, rootOnly = false) {
      // A read transaction so spans, events, high-water seq, and the global
      // cursor are one consistent picture — the poller baseline is pinned to
      // exactly this moment (no gap between snapshot and first delta).
      return readSnapshot(() => {
        const spans = (
          db
            .query(
              rootOnly
                ? "SELECT * FROM activity_spans WHERE run_id = ? AND parent_span_id IS NULL AND outcome IS NULL"
                : ACTIVITY_SQL.spansByRun,
            )
            .all(runId) as SpanDbRow[]
        ).map(rowToSpan);
        if (spans.length === 0) return null;
        const events = rootOnly
          ? []
          : (db.query(ACTIVITY_SQL.eventsByRun).all(runId) as SpanEventDbRow[]).map(rowToEvent);
        const cursor = db.query(ACTIVITY_SQL.latestChangeCursor).get() as { hi: number };
        return {
          runId,
          spans,
          events,
          highWaterSeq: runHighWaterSeqRaw(runId),
          changeCursor: cursor.hi,
        };
      });
    },

    runHighWaterSeq: runHighWaterSeqRaw,

    getSpan: getSpanRaw,

    openRootSpans() {
      return (db.query(ACTIVITY_SQL.openRootSpans).all() as SpanDbRow[]).map(rowToSpan);
    },

    runRollup(runId) {
      const row = db
        .query("SELECT * FROM activity_run_rollups WHERE run_id = ?")
        .get(runId) as RunRollupDbRow | null;
      return row ? rowToRunRollup(row) : null;
    },

    rollupRun(runId) {
      getPricing(); // construct outside the write lock; rollup reuses it
      inWrite(() => rollupRunInTx(runId));
    },

    prune(options) {
      const now = options.now ?? Date.now();
      const batch = options.batch ?? 50;
      // The digest floor gates pruning, but a dead digest job must not freeze
      // it forever: the hard ceiling prunes regardless (marking the rollup so
      // the coverage gap is visible). The floor alone is NOT enough: it meant
      // "safe to prune once summarized", but drill-in debugging is a second
      // reader of detail with a different clock — nightly cron runs end
      // before the morning digest, day sessions after, so floor-only pruning
      // took cron span trees within the hour while sessions kept theirs (it
      // looked cron-specific; it was clock skew). The retention cutoff ANDs
      // with the floor so covered runs still keep detail for a minimum window.
      const floor = Math.max(options.digestFloorAt, 0);
      const retentionCutoff = now - options.detailRetentionMs;
      const ceiling = now - options.hardCeilingMs;
      return inWrite(() => {
        // Candidates come from the rollups (they exist for every finished
        // run — that terminal write is what made the run prunable), guarded
        // against any run that still has an open span.
        const candidates = db
          .query(ACTIVITY_SQL.pruneCandidates)
          .all(floor, retentionCutoff, ceiling, batch) as Array<{ run_id: string; ended: number }>;
        let spansDeleted = 0;
        for (const { run_id, ended } of candidates) {
          db.query(ACTIVITY_SQL.markDetailPruned).run(run_id);
          if (ended >= floor) {
            // Pruned by the hard ceiling alone — the digest never covered
            // this run; make the coverage gap visible on the rollup.
            db.query(ACTIVITY_SQL.markDigestCoverageGap).run(run_id);
          }
          db.query(ACTIVITY_SQL.deleteEventsByRun).run(run_id);
          const res = db.query(ACTIVITY_SQL.deleteSpansByRun).run(run_id);
          spansDeleted += res.changes;
          db.query(ACTIVITY_SQL.deleteChangesByRun).run(run_id);
        }
        // A Google tool span and its events go once they are this old,
        // whatever the retention and the digest floor (#5125). The rest of
        // the run keeps its own retention.
        const google = db
          .query(ACTIVITY_SQL.googleSpansStartedBefore)
          .all(
            now - GOOGLE_SPAN_RETENTION_MS,
            JSON.stringify(GOOGLE_TOOL_SPAN_NAMES),
            GOOGLE_SPAN_PRUNE_BATCH,
          ) as Array<{ span_id: string }>;
        if (google.length > 0) {
          const ids = JSON.stringify(google.map((row) => row.span_id));
          db.query(ACTIVITY_SQL.deleteEventsBySpanIds).run(ids);
          spansDeleted += db.query(ACTIVITY_SQL.deleteSpansBySpanIds).run(ids).changes;
        }
        // The change log only serves live polling; rows this deep in the past
        // are unreachable by any live cursor. Keep runs with open spans.
        db.query(ACTIVITY_SQL.compactChanges).run();
        return { runsPruned: candidates.length, spansDeleted };
      });
    },
  };
}

/** Per-model token counts, as priced; absent fields count as zero consumed. */
interface PricedTokens {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

type PricingUsage =
  /** Nothing recorded at all (denied before inference, pre-feature spans) → unknown. */
  | { kind: "none" }
  /** Usage exists but cannot be attributed to a model → whole run unknown. */
  | { kind: "unpriceable" }
  | { kind: "usage"; byModel: Record<string, PricedTokens> };

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The usage a run is priced from. Session runs carry the SDK's per-model
 * breakdown as a root attr (result-level accounting, subagents included —
 * the same root-only scope the token rollup uses). Cron runs have no root
 * aggregate: the wrapper's children carry the usage, summed per model here
 * — the sanctioned origin-scoped exception to root-only aggregation, safe
 * because sink children are not double-counted in their root.
 */
function usageForPricing(root: SpanRow, spans: SpanRow[]): PricingUsage {
  if (root.origin === "cron") {
    // Null-prototype: model ids are foreign strings — an id like "__proto__"
    // must be an ordinary key, never a prototype write.
    const byModel: Record<string, PricedTokens> = Object.create(null);
    let sawUsage = false;
    for (const span of spans) {
      if (span.spanId === root.spanId) continue;
      const u = span.usage;
      if (
        u.inputTokens == null &&
        u.outputTokens == null &&
        u.cacheReadTokens == null &&
        u.cacheCreationTokens == null
      ) {
        continue; // no inference on this span (tool spans etc.) — not "unknown"
      }
      sawUsage = true;
      // Tokens without a model cannot be priced at any rate — guessing one
      // would silently misprice, so the whole run goes unknown.
      if (!u.model) return { kind: "unpriceable" };
      const agg = (byModel[u.model] ??= {});
      agg.inputTokens = (agg.inputTokens ?? 0) + (u.inputTokens ?? 0);
      agg.outputTokens = (agg.outputTokens ?? 0) + (u.outputTokens ?? 0);
      agg.cacheReadTokens = (agg.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
      agg.cacheCreationTokens = (agg.cacheCreationTokens ?? 0) + (u.cacheCreationTokens ?? 0);
    }
    return sawUsage ? { kind: "usage", byModel } : { kind: "none" };
  }
  const perModel = root.attrs["gen_ai.usage.per_model"];
  if (typeof perModel !== "object" || perModel === null || Array.isArray(perModel)) {
    return { kind: "none" };
  }
  const byModel: Record<string, PricedTokens> = Object.create(null);
  for (const [model, value] of Object.entries(perModel as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    byModel[model] = {
      inputTokens: tokenCount(v.inputTokens) ?? 0,
      outputTokens: tokenCount(v.outputTokens) ?? 0,
      cacheReadTokens: tokenCount(v.cacheReadTokens) ?? 0,
      cacheCreationTokens: tokenCount(v.cacheCreationTokens) ?? 0,
    };
  }
  return Object.keys(byModel).length > 0 ? { kind: "usage", byModel } : { kind: "none" };
}

/**
 * Price one run's per-model usage at list rates. Null = unknown: an
 * unresolvable model with consumed tokens, or a consumed token class with no
 * rate, poisons the WHOLE run — cache reads dominate Claude usage, so
 * partial pricing would systematically understate (the binding
 * missing-cache-rate decision). A model with zero consumption contributes
 * nothing and needs no rate. `route` picks the catalog the run was billed
 * through, since ids shared by both carry different rates; omitting it prices
 * by model id alone. Variant/route/snapshot fallbacks are the pricing
 * service's job (`resolve()`); the store only propagates the estimate flag.
 */
/** @internal Shared list-price calculation for retained rollups and live budgets. */
export function priceUsage(
  byModel: Record<string, PricedTokens>,
  pricing: RollupPricing,
  route?: PricingRoute,
): { costUsd: number; estimate: boolean } | null {
  let costUsd = 0;
  let estimate = false;
  for (const [model, tokens] of Object.entries(byModel)) {
    const classes: Array<[count: number, rate: (r: PricingRates) => number | null]> = [
      [tokens.inputTokens ?? 0, (r) => r.input],
      [tokens.outputTokens ?? 0, (r) => r.output],
      [tokens.cacheReadTokens ?? 0, (r) => r.cacheRead],
      [tokens.cacheCreationTokens ?? 0, (r) => r.cacheWrite],
    ];
    if (!classes.some(([count]) => count > 0)) continue;
    const rates = pricing.resolve(model, route);
    if (!rates) return null;
    for (const [count, rateOf] of classes) {
      if (count <= 0) continue;
      const perToken = rateOf(rates);
      if (perToken === null) return null;
      costUsd += count * perToken;
    }
    if (rates.estimate) estimate = true;
  }
  // A non-finite sum (overflowed or poisoned rates) must surface as unknown —
  // once frozen into the rollup it would render as an exact number forever.
  return Number.isFinite(costUsd) ? { costUsd, estimate } : null;
}

function safeParse(text: string | null): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Cap a payload's serialized size; a clipped payload carries the `truncated`
 *  flag (which rides the wire), so no in-text marker is stored. */
function capPayload(payload: unknown, cap?: number): { v: unknown; truncated?: boolean } {
  const limit = Math.min(cap ?? MAX_EVENT_PAYLOAD_BYTES, MAX_EVENT_PAYLOAD_BYTES);
  const json = JSON.stringify(payload ?? null);
  if (json.length <= limit) return { v: payload ?? null };
  if (typeof payload === "string") {
    return { v: payload.slice(0, limit), truncated: true };
  }
  return { v: json.slice(0, limit), truncated: true };
}
