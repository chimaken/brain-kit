/**
 * Live activity streaming: view-scoped subscriptions, snapshot-then-delta.
 *
 * All emission is change-log driven — one code path for the server's own
 * writes and a foreign writer's (the cron wrapper). A write on this process
 * calls `pump()` directly (near-zero latency); foreign writes are picked up
 * by a fast poll interval that runs ONLY while at least one subscription is
 * live. The pump reads `changesSince(cursor)` and fans each committed change
 * out as an `activity_delta` to matching subscribers, so ordering is the
 * change log's and a delta can never precede its commit (persist-then-emit).
 *
 * The subscribe handler answers with a snapshot whose per-run high-water seq
 * and its consistent floor come from the store's read transaction. Floors
 * account for pending pump changes. Clipped lifecycle records receive private
 * repair deltas without changing the shared cursor. Legacy chunks retain
 * their complete authoritative scope map.
 *
 * This is deliberately the only place broadcast is per-connection filtered;
 * every other frame keeps the host's broadcast-to-all semantics.
 */
import {
  SPAN_TOOL_NAME_PREFIX,
  type ActivityRunRollup,
  type ActivitySpan,
  type ActivitySpanEvent,
  type ClientActivitySubscribe,
  type ClientActivityUnsubscribe,
  type ServerActivityDelta,
  type ServerActivitySnapshot,
} from "@schlessera/brain-ui-sdk/protocol";
import type { Logger } from "@opentelemetry/api-logs";

import type { WSContext } from "../ws/clients.js";
import { sendTo } from "../ws/clients.js";
import { shrinkForReplication } from "../ws/shrink.js";
import type {
  ActivityChange,
  AwaitableActivityStore,
  RunRollupRow,
  SpanEventRow,
  SpanRow,
} from "./store.js";

/** Events per snapshot frame — keeps each frame far below the WS size cap. */
const SNAPSHOT_EVENT_CHUNK = 100;
/** Spans per snapshot frame, same rationale. */
const SNAPSHOT_SPAN_CHUNK = 100;
/** Fast-poll cadence while subscriptions exist (foreign-writer liveness). */
const POLL_INTERVAL_MS = 1500;
/**
 * Ended runs whose session stays memoized: a run's last deltas (a cascade
 * closing its children, a late event) follow its root's end. Older ended
 * runs are forgotten; a live run is never forgotten while anyone listens.
 */
export const ENDED_RUN_SESSIONS = 256;

const TOOL_NAME_PREFIX = SPAN_TOOL_NAME_PREFIX;

/**
 * An external compute job's run id prefix (#3108). Its spans carry origin
 * `compute`, which only clients declaring the activity compute capability
 * parse; every other connection never sees the run at all.
 */
export const COMPUTE_RUN_PREFIX = "compute:";
const isComputeRun = (runId: string) => runId.startsWith(COMPUTE_RUN_PREFIX);

interface Subscription {
  view: "index" | "session" | "run";
  sessionId?: string;
  runId?: string;
}

/** Store row → wire span. Lifts the typed fields the protocol promotes
 *  (toolName, subagent enrichment) out of the naming/attr conventions. */
export function toWireSpan(span: SpanRow): ActivitySpan {
  const isToolLike = span.kind === "tool" || span.kind === "subagent";
  const toolName =
    span.kind === "subagent" && span.name.startsWith(`${TOOL_NAME_PREFIX}Agent`)
      ? "Agent"
      : isToolLike && span.name.startsWith(TOOL_NAME_PREFIX)
        ? span.name.slice(TOOL_NAME_PREFIX.length)
        : isToolLike
          ? span.name
          : undefined;
  const subagent = span.kind === "subagent" ? subagentOf(span.attrs) : undefined;
  return {
    spanId: span.spanId,
    runId: span.runId,
    parentSpanId: span.parentSpanId ?? undefined,
    name: span.name,
    ...(toolName !== undefined ? { toolName } : {}),
    kind: span.kind,
    origin: span.origin,
    sessionId: span.sessionId ?? undefined,
    jobName: span.jobName ?? undefined,
    principalId: span.principalId ?? undefined,
    startedAt: span.startedAt,
    waitUntil: span.waitUntil ?? undefined,
    endedAt: span.endedAt ?? undefined,
    outcome: span.outcome ?? undefined,
    outcomeReason: span.outcomeReason ?? undefined,
    usage: hasUsage(span) ? { ...span.usage } : undefined,
    ...(subagent ? { subagent } : {}),
    attrs: Object.keys(span.attrs).length > 0 ? span.attrs : undefined,
  };
}

function subagentOf(attrs: Record<string, unknown>): ActivitySpan["subagent"] {
  const type = attrs["subagent.type"];
  const description = attrs["subagent.description"];
  const summary = attrs["subagent.summary"];
  const totalTokens = attrs["subagent.total_tokens"];
  const subagent = {
    ...(typeof type === "string" ? { type } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof summary === "string" ? { summary } : {}),
    ...(typeof totalTokens === "number" ? { totalTokens } : {}),
  };
  return Object.keys(subagent).length > 0 ? subagent : undefined;
}

export function toWireEvent(event: SpanEventRow): ActivitySpanEvent {
  return {
    spanId: event.spanId,
    eventIndex: event.eventIndex,
    ts: event.ts,
    eventType: event.eventType,
    payload: event.payload,
    ...(event.truncated ? { truncated: true } : {}),
  };
}

/** Store rollup → wire rollup: nullable columns become omitted-when-null per
 *  the optional wire contract (effectiveCostUsd stays explicit — null means
 *  unknown, and omitting it would let a client mistake unknown for absent). */
export function toWireRollup(r: RunRollupRow): ActivityRunRollup {
  return {
    origin: r.origin,
    name: r.name,
    sessionId: r.sessionId,
    jobName: r.jobName,
    principalId: r.principalId,
    principalLabel: r.principalLabel,
    principalKind: r.principalKind,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    outcome: r.outcome,
    durationMs: r.durationMs,
    spanCount: r.spanCount,
    costUsd: r.costUsd,
    effectiveCostUsd: r.effectiveCostUsd,
    billingMode: r.billingMode ?? undefined,
    pricingEstimate: r.pricingEstimate ?? undefined,
    failureReason: r.failureReason,
  };
}

export interface ActivityStream {
  /** `compute`: the connection declared it parses compute-origin spans (#3108). */
  handleSubscribe(
    ws: WSContext,
    msg: ClientActivitySubscribe,
    principalId: string,
    compute?: boolean,
  ): void;
  handleUnsubscribe(ws: WSContext, msg: ClientActivityUnsubscribe): void;
  /** Forget a closed socket. */
  dropConnection(ws: WSContext): void;
  /** Forget every subscription attached by one revoked principal. */
  dropFor(principalId: string): void;
  /** Drain new committed changes to subscribers. Reentrancy-safe. */
  pump(): void;
  /** Whether any connection currently watches the given session's activity. */
  isWatched(scope: { sessionId?: string; runId?: string }): boolean;
  /** @internal What `isWatched` answers from, as data: the notifier ticks on the write worker (#2850). */
  watched(): import("./notify-writes.js").WatchedScopes;
  /** Number of live subscriptions (all connections). */
  subscriptionCount(): number;
  /** @internal How many runs' sessions are memoized for matching event deltas (#5263). */
  memoizedRuns(): number;
  close(): void;
}

export function createActivityStream(store: AwaitableActivityStore, log?: Logger): ActivityStream {
  const subscriptions = new Map<
    unknown,
    { ws: WSContext; principalId: string; subscriptions: Subscription[]; compute: boolean }
  >();
  let cursor = store.latestChangeCursor();
  let pumping = false;
  let pollHandle: ReturnType<typeof setInterval> | null = null;
  /** runId → sessionId, learned from any span seen; a run's session never
   *  changes, so entries are immutable. Replaces per-event store lookups
   *  when matching event deltas against session-view subscriptions. */
  const runSessions = new Map<string, string>();
  /** Runs whose root span was seen ending, oldest first (#5263). */
  const endedRuns = new Set<string>();

  function noteSpan(span: SpanRow): void {
    if (span.sessionId && !runSessions.has(span.runId)) {
      runSessions.set(span.runId, span.sessionId);
    }
    if (span.parentSpanId === null && span.endedAt !== null && !endedRuns.has(span.runId)) {
      endedRuns.add(span.runId);
      for (const runId of endedRuns) {
        if (endedRuns.size <= ENDED_RUN_SESSIONS) break;
        endedRuns.delete(runId);
        runSessions.delete(runId);
      }
    }
  }

  function subKey(s: Subscription): string {
    return `${s.view}:${s.sessionId ?? ""}:${s.runId ?? ""}`;
  }

  function matches(sub: Subscription, runId: string, span?: SpanRow): boolean {
    if (sub.view === "index") return true;
    if (sub.view === "run") return sub.runId === runId;
    // Session view: match by the span's session when we have it; event-only
    // deltas resolve through the memoized run→session map.
    if (span?.sessionId) return span.sessionId === sub.sessionId;
    return runSessions.get(runId) === sub.sessionId;
  }

  function ensurePolling() {
    if (pollHandle || subscriptions.size === 0) return;
    pollHandle = setInterval(() => pump(), POLL_INTERVAL_MS);
    pollHandle.unref?.();
  }

  function stopPollingIfIdle() {
    if (pollHandle && subscriptions.size === 0) {
      clearInterval(pollHandle);
      pollHandle = null;
    }
  }

  type StreamChange =
    | ActivityChange
    | ReturnType<AwaitableActivityStore["lifecycleChangesSince"]>[number];
  function deltaFrame(change: StreamChange): ServerActivityDelta {
    if (change.kind === "lifecycle")
      return {
        type: "activity_delta",
        runId: change.runId,
        seq: change.seq,
        lifecycle: change.lifecycle,
      };
    return change.kind === "span"
      ? {
          type: "activity_delta",
          runId: change.runId,
          seq: change.seq,
          span: toWireSpan(change.span),
        }
      : {
          type: "activity_delta",
          runId: change.runId,
          seq: change.seq,
          event: toWireEvent(change.event),
        };
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      // Nobody listening: skip the changes entirely, but keep the cursor at
      // the log's head — otherwise the first subscriber's pump would replay
      // history its snapshot already carries (harmless under the client's
      // seq-discard rule, but pure waste). Side effects that must see every
      // change (the notifier) keep their OWN cursor.
      if (subscriptions.size === 0) {
        cursor = store.latestChangeCursor();
        // Unseen changes may end memoized runs; a new session subscriber's
        // snapshot learns every open run of its session again.
        runSessions.clear();
        endedRuns.clear();
        return;
      }
      for (;;) {
        const changes = [
          ...store.changesSince(cursor, 200),
          ...store.lifecycleChangesSince(cursor, 200),
        ]
          .sort((a, b) => a.changeId - b.changeId)
          .slice(0, 200);
        if (changes.length === 0) break;
        for (const change of changes) {
          cursor = change.changeId;
          const span = change.kind === "span" ? change.span : undefined;
          if (span) noteSpan(span);
          const frame = deltaFrame(change);
          for (const entry of subscriptions.values()) {
            if (change.kind !== "lifecycle" && !entry.compute && isComputeRun(change.runId))
              continue;
            if (
              entry.subscriptions.some((s) =>
                change.kind === "lifecycle"
                  ? s.view === "index" ||
                    (s.view === "run"
                      ? s.runId === change.lifecycle.turnId ||
                        s.runId === change.lifecycle.lifecycleId
                      : s.sessionId === change.lifecycle.sessionId)
                  : matches(s, change.runId, span),
              )
            ) {
              sendTo(entry.ws, frame);
            }
          }
        }
        if (changes.length < 200) break;
      }
    } catch (err) {
      log?.emit({
        severityText: "WARN",
        body: "activity pump failed",
        attributes: { error: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      pumping = false;
    }
  }

  function sendSnapshot(ws: WSContext, sub: Subscription, compute: boolean): void {
    let spans: SpanRow[] = [];
    let events: SpanEventRow[] = [];
    const highWater: Record<string, number> = Object.create(null);
    const shown = (runId: string) => compute || !isComputeRun(runId);

    if (sub.view === "run" && sub.runId && shown(sub.runId)) {
      const snap = store.snapshotRun(sub.runId);
      if (snap) {
        spans = snap.spans;
        events = snap.events;
        highWater[snap.runId] = snap.highWaterSeq;
        // No pump-cursor rewind: the pump cursor can only LAG the snapshot
        // read (it never runs ahead of the DB), so unpumped changes are
        // already inside this snapshot's high-water and the client's
        // seq-discard rule absorbs them when the pump catches up.
      }
    } else if (sub.view === "session" && sub.sessionId) {
      for (const root of store.openRootSpans()) {
        if (root.sessionId !== sub.sessionId || !shown(root.runId)) continue;
        const snap = store.snapshotRun(root.runId);
        if (!snap) continue;
        spans = spans.concat(snap.spans);
        events = events.concat(snap.events);
        highWater[snap.runId] = snap.highWaterSeq;
      }
    } else {
      // Candidate discovery has no authority over a later row or floor.
      const seen = new Set<string>();
      for (const root of store.openRootSpans()) {
        if (!shown(root.runId) || seen.has(root.runId)) continue;
        seen.add(root.runId);
        const snap = store.snapshotRun(root.runId, true);
        if (!snap) continue;
        spans.push(
          ...snap.spans.filter((span) => span.parentSpanId === null && span.outcome === null),
        );
        highWater[snap.runId] = snap.highWaterSeq;
      }
      // Snapshot roots can cover changes already passed by the shared pump.
      // Only its pending tail needs a lower floor, so cached live deltas do
      // not make a reconnect reject the current root. Read after the roots
      // to include writes that raced with their consistent snapshots.
      const through = store.latestChangeCursor();
      let after = cursor;
      const pending = new Map<string, number>();
      while (after < through) {
        const changes = store.changesSince(after, 200);
        if (!changes.length) break;
        for (const change of changes) {
          after = change.changeId;
          if (change.changeId <= through)
            pending.set(change.runId, Math.min(pending.get(change.runId) ?? Infinity, change.seq));
        }
        if (changes.length < 200) break;
      }
      for (const [runId, seq] of pending) {
        if (Object.hasOwn(highWater, runId))
          highWater[runId] = Math.min(highWater[runId]!, seq - 1);
      }
    }
    for (const span of spans) noteSpan(span);

    // Keep every lifecycle and floor in the scope in one database view.
    const scoped = store.snapshotLifecycles?.(
      sub.view === "run" && sub.runId
        ? { turnId: sub.runId }
        : sub.view === "session"
          ? { sessionId: sub.sessionId }
          : {},
    );
    const lifecycles = scoped
      ? []
      : sub.view === "run" && sub.runId
        ? [store.lifecycle(sub.runId)].filter((x): x is NonNullable<typeof x> => x !== null)
        : store.lifecycles(sub.view === "session" ? sub.sessionId : undefined);
    if (scoped) Object.assign(highWater, scoped.highWaterSeq);
    const consistent =
      scoped?.lifecycles ??
      lifecycles.flatMap((record) => {
        const snapshot = store.lifecycleSnapshot?.(record.turnId);
        // Legacy reads share no atomic pair: sequence first, then row. A
        // concurrent write can make the row newer, never make its floor newer.
        const seq = snapshot?.highWaterSeq ?? store.runHighWaterSeq(record.lifecycleId);
        const lifecycle = snapshot?.lifecycle ?? store.lifecycle(record.turnId);
        if (!lifecycle) return [];
        highWater[lifecycle.lifecycleId] = seq;
        return [lifecycle];
      });
    const base: Omit<ServerActivitySnapshot, "spans" | "events"> = {
      lifecycles: consistent,
      type: "activity_snapshot",
      view: sub.view,
      ...(sub.sessionId ? { sessionId: sub.sessionId } : {}),
      ...(sub.runId ? { runId: sub.runId } : {}),
      highWaterSeq: highWater,
    };

    // Chunk: first span/event batch in the base frame, then append frames
    // for the rest (the client's applySnapshot merges append frames).
    const wireSpans = spans.map(toWireSpan);
    const frames: ServerActivitySnapshot[] = [
      {
        ...base,
        spans: wireSpans.slice(0, SNAPSHOT_SPAN_CHUNK),
        events: events.slice(0, SNAPSHOT_EVENT_CHUNK).map(toWireEvent),
      },
    ];
    for (let i = SNAPSHOT_SPAN_CHUNK; i < wireSpans.length; i += SNAPSHOT_SPAN_CHUNK) {
      frames.push({
        ...base,
        spans: wireSpans.slice(i, i + SNAPSHOT_SPAN_CHUNK),
        events: [],
        append: true,
      });
    }
    for (let i = SNAPSHOT_EVENT_CHUNK; i < events.length; i += SNAPSHOT_EVENT_CHUNK) {
      frames.push({
        ...base,
        spans: [],
        events: events.slice(i, i + SNAPSHOT_EVENT_CHUNK).map(toWireEvent),
        append: true,
      });
    }
    const sent = frames.map((frame) => shrinkForReplication(frame));
    if (sent.every((frame, index) => frame === frames[index])) {
      for (const frame of sent) sendTo(ws, frame);
      return;
    }
    // Retain main's display shrinking for spans/events. Lifecycle repair is
    // private to this subscriber; the shared pump cursor never moves here.
    const intact = new Set(
      sent.flatMap((frame) => frame.lifecycles ?? []).map((record) => JSON.stringify(record)),
    );
    const repairs = consistent
      .filter((record) => !intact.has(JSON.stringify(record)))
      .map((lifecycle) => ({ lifecycle, seq: highWater[lifecycle.lifecycleId]! }));
    for (const { lifecycle, seq } of repairs)
      highWater[lifecycle.lifecycleId] = Math.max(0, seq - 1);
    for (const frame of sent) sendTo(ws, { ...frame, highWaterSeq: highWater });
    for (const { lifecycle, seq } of repairs)
      sendTo(ws, { type: "activity_delta", runId: lifecycle.lifecycleId, seq, lifecycle });
  }

  return {
    handleSubscribe(ws, msg, principalId, compute = false) {
      // A scoped view without its scope id can never match anything and
      // would only leak an all-runs snapshot shape — ignore it up front.
      if ((msg.view === "session" && !msg.sessionId) || (msg.view === "run" && !msg.runId)) {
        return;
      }
      const sub: Subscription = {
        view: msg.view,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg.runId ? { runId: msg.runId } : {}),
      };
      const identity = ws.raw ?? ws;
      const existing = subscriptions.get(identity);
      const list = existing?.subscriptions ?? [];
      if (!list.some((s) => subKey(s) === subKey(sub))) list.push(sub);
      subscriptions.set(identity, { ws, principalId, subscriptions: list, compute });
      ensurePolling();
      try {
        sendSnapshot(ws, sub, compute);
      } catch (err) {
        log?.emit({
          severityText: "WARN",
          body: "activity snapshot failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    },

    handleUnsubscribe(ws, msg) {
      const identity = ws.raw ?? ws;
      const entry = subscriptions.get(identity);
      if (!entry) return;
      const key = subKey({
        view: msg.view,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg.runId ? { runId: msg.runId } : {}),
      });
      const remaining = entry.subscriptions.filter((s) => subKey(s) !== key);
      if (remaining.length > 0) {
        subscriptions.set(identity, { ...entry, ws, subscriptions: remaining });
      } else subscriptions.delete(identity);
      stopPollingIfIdle();
    },

    dropConnection(ws) {
      subscriptions.delete(ws.raw ?? ws);
      stopPollingIfIdle();
    },

    dropFor(principalId) {
      for (const [identity, entry] of subscriptions) {
        if (entry.principalId === principalId) subscriptions.delete(identity);
      }
      stopPollingIfIdle();
    },

    pump,

    watched() {
      const scopes = { index: false, runs: [] as string[], sessions: [] as string[] };
      for (const entry of subscriptions.values())
        for (const s of entry.subscriptions) {
          if (s.view === "index") scopes.index = true;
          else if (s.view === "run" && s.runId) scopes.runs.push(s.runId);
          else if (s.view === "session" && s.sessionId) scopes.sessions.push(s.sessionId);
        }
      return scopes;
    },

    isWatched(scope) {
      for (const entry of subscriptions.values()) {
        for (const s of entry.subscriptions) {
          if (s.view === "index") return true;
          if (scope.runId && s.view === "run" && s.runId === scope.runId) return true;
          if (scope.sessionId && s.view === "session" && s.sessionId === scope.sessionId)
            return true;
        }
      }
      return false;
    },

    subscriptionCount() {
      let n = 0;
      for (const entry of subscriptions.values()) n += entry.subscriptions.length;
      return n;
    },

    memoizedRuns() {
      return runSessions.size;
    },

    close() {
      if (pollHandle) clearInterval(pollHandle);
      pollHandle = null;
      subscriptions.clear();
      runSessions.clear();
      endedRuns.clear();
    },
  };
}

function hasUsage(span: SpanRow): boolean {
  const u = span.usage;
  return (
    u.inputTokens !== undefined ||
    u.outputTokens !== undefined ||
    u.cacheReadTokens !== undefined ||
    u.cacheCreationTokens !== undefined ||
    u.costUsd !== undefined ||
    u.model !== undefined
  );
}
