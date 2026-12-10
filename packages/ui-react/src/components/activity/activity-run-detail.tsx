import { TurnTiming } from "./turn-timing.js";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight } from "../icons.js";
import { useShallow } from "zustand/react/shallow";
import { isFailureOutcome, type ActivitySpan } from "@schlessera/brain-ui-sdk/protocol";
import {
  Disclosure,
  IconButton,
  StatusDot,
  TraceSteps,
  type TraceStep,
} from "@schlessera/brain-ui-kit";

import { ApiRequestError, type ActivityRunRollup } from "../../lib/api-client.js";
import {
  useActivityStore,
  narrativeEventsFor,
  runEvents,
  runSpans,
} from "../../stores/activity-store.js";
import { useBrainApi, useBrainUiRoot, useRootStore } from "../../root-context.js";
import { RunOrbit, openRecordedAgent, useOrbitAgents } from "./run-orbit.js";
import { cn } from "../../lib/utils.js";
import { CopyButton } from "../chat/copy-button.js";
import { formatRelativeTime } from "../chat/tool-views.js";
import { formatDuration } from "../../lib/duration.js";
import {
  SpanEventBlock,
  SpanPayload,
  SpanStatusDot,
  formatEffectiveCost,
  formatSpanUsage,
  spanToolLabel,
} from "./span-bits.js";
import { RunLanes } from "./run-lanes.js";
import { RunRollupReceipt } from "./activity-views.js";
import { ReportButton, reportButtonName, type ActivityReportRequest } from "./activity-report.js";
import { rollupReportRun, type ReportRecord, type ReportRun } from "../../lib/activity-report.js";

/**
 * Chat-less run detail (cron runs; pruned runs show their rollup) — the full
 * view of one run: its rollup header, the span tree with per-span usage,
 * attributes and recorded events, and a raw-trace escape hatch for anything
 * the rendered view does not have an opinion about.
 *
 * `embedded` is the D4 desktop pane: the Actions list sits beside this view
 * from `laptop:` up, so the back chevron only renders below that width, and
 * from `wide:` the span tree moves out to the page's evidence rail
 * (`RunTraceSteps`) — the same store slice, fetched once here.
 */
export function RunDetail({
  runId,
  onBack,
  embedded = false,
  onReport,
}: {
  runId: string;
  onBack: () => void;
  embedded?: boolean;
  /** Send bug report, offered only while the run's outcome is a failure (#598). */
  onReport?: (request: ActivityReportRequest) => void;
}) {
  const api = useBrainApi();
  const activitySupported = useRootStore("activity", (s) => s.supported);
  const streamed = useActivityStore(useShallow((s) => runSpans(s, runId)));
  const lifecycle = useActivityStore((s) => s.lifecycles[runId]);
  const events = useActivityStore(useShallow((s) => runEvents(s, runId)));
  const uiRoot = useBrainUiRoot();
  const agents = useOrbitAgents(streamed);
  const list = useRef<HTMLDivElement>(null);
  const applySnapshot = useActivityStore((s) => s.applySnapshot);
  const [pruned, setPruned] = useState<object | null>(null);
  const [rollup, setRollup] = useState<ActivityRunRollup | null>(null);
  // "not-found" is a 404; any other failure is a record this view could not read.
  const [missing, setMissing] = useState<false | "not-found" | "unreadable">(false);
  const [rawOpen, setRawOpen] = useState(false);

  const [prevFetch, setPrevFetch] = useState({ runId, api });
  const detailStale = prevFetch.runId !== runId || prevFetch.api !== api;
  if (detailStale) {
    setPrevFetch({ runId, api });
    setPruned(null);
    setRollup(null);
    setMissing(false);
    setRawOpen(false);
  }
  const activePruned = detailStale ? null : pruned;
  const activeRollup = detailStale ? null : rollup;
  const activeMissing = detailStale ? false : missing;
  const activeRawOpen = detailStale ? false : rawOpen;

  useEffect(() => {
    let active = true;
    api
      // Payload bodies are excluded from run detail by default; this view's
      // rows expand to them, so opt in.
      .activityRun(runId, { includePayloads: true })
      .then((detail) => {
        if (!active) return;
        if (detail.rollup) setRollup(detail.rollup);
        if (detail.lifecycle)
          applySnapshot({
            type: "activity_snapshot",
            view: "run",
            runId,
            spans: [],
            events: [],
            lifecycles: [detail.lifecycle],
            highWaterSeq: { [detail.lifecycle.lifecycleId]: detail.lifecycleSeq ?? 0 },
          });
        if (detail.detailPruned) {
          setPruned(detail.rollup ?? {});
        } else if (detail.spans) {
          applySnapshot({
            type: "activity_snapshot",
            view: "run",
            runId,
            spans: detail.spans,
            lifecycles: detail.lifecycle ? [detail.lifecycle] : [],
            events: detail.events ?? [],
            highWaterSeq: {
              [runId]: detail.highWaterSeq ?? 0,
              ...(detail.lifecycle
                ? { [detail.lifecycle.lifecycleId]: detail.lifecycleSeq ?? 0 }
                : {}),
            },
          });
        }
      })
      .catch((err) => {
        if (active)
          setMissing(
            err instanceof ApiRequestError && err.status === 404 ? "not-found" : "unreadable",
          );
      });
    return () => {
      active = false;
    };
  }, [runId, applySnapshot, api]);

  const root = streamed.find((s) => !s.parentSpanId);
  const hasOrbit = activitySupported && !activePruned && !activeMissing && agents.length >= 2;
  const openAgent = (id: string) => {
    const span = streamed.find((item) => item.spanId === id);
    if (span) openRecordedAgent(uiRoot, span, root?.sessionId);
  };
  const title = activeRollup?.jobName ?? activeRollup?.name ?? (root ? spanToolLabel(root) : runId);
  // The root carries the run's usage for backend-recorded turns; a run whose
  // usage only exists on children (the span-sink shape) sums them instead.
  // Never both, so nothing is double-counted.
  const totalUsage = useMemo(() => {
    if (root?.usage) return formatSpanUsage(root);
    const children = streamed.filter((s) => s.parentSpanId && s.usage);
    if (children.length === 0) return null;
    const sum = children.reduce(
      (acc, s) => ({
        inputTokens: acc.inputTokens + (s.usage?.inputTokens ?? 0),
        outputTokens: acc.outputTokens + (s.usage?.outputTokens ?? 0),
        cacheReadTokens: acc.cacheReadTokens + (s.usage?.cacheReadTokens ?? 0),
        cacheCreationTokens: acc.cacheCreationTokens + (s.usage?.cacheCreationTokens ?? 0),
      }),
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    );
    return formatSpanUsage({ ...children[0]!, usage: { ...sum, model: undefined } });
  }, [root, streamed]);
  // The live stream's outcome wins over the fetched rollup: a run that fails
  // while this view is open offers the report without a reload.
  const outcome = root?.outcome ?? activeRollup?.outcome ?? null;
  const failed = isFailureOutcome(outcome);
  const reportRun: ReportRun | null = !failed
    ? null
    : activeRollup
      ? { ...rollupReportRun(activeRollup, Boolean(activePruned)), outcome }
      : root
        ? {
            origin: root.origin,
            outcome,
            durationMs: root.endedAt !== undefined ? root.endedAt - root.startedAt : null,
            failureReason: root.outcomeReason ?? null,
            jobName: root.jobName ?? null,
            detailPruned: false,
          }
        : null;
  // Only settled facts are handed over. The mirror can lag the record (a
  // snapshot older than a streamed delta is refused, and children may not be
  // streamed at all), so for a retained run the sheet reads the record itself
  // when it opens, after the failure, rather than freezing a partial mirror.
  const record: ReportRecord | undefined = activePruned
    ? { state: "pruned" }
    : activeMissing === "not-found"
      ? { state: "not-found" }
      : undefined;
  // Announce once, and only for a run this view watched fail.
  // Reset during render, before this render's observation, so a run already
  // running on the first render still counts as watched.
  const isRunning = !failed && outcome === null && Boolean(root || activeRollup);
  const [watch, setWatch] = useState(() => ({
    runId,
    sawRunning: isRunning,
    announced: false,
  }));
  let currentWatch = watch;
  if (currentWatch.runId !== runId) {
    currentWatch = { runId, sawRunning: isRunning, announced: false };
    setWatch(currentWatch);
  } else {
    const nextSawRunning = currentWatch.sawRunning || isRunning;
    const nextAnnounced = currentWatch.announced || (failed && nextSawRunning);
    if (nextSawRunning !== currentWatch.sawRunning || nextAnnounced !== currentWatch.announced) {
      currentWatch = { runId, sawRunning: nextSawRunning, announced: nextAnnounced };
      setWatch(currentWatch);
    }
  }
  const announced = currentWatch.announced;

  // Serialised once per render and only while open: the <pre> shows it and
  // the copy button hands over the same string.
  const rawTrace = activeRawOpen
    ? JSON.stringify({ runId, rollup: activeRollup, spans: streamed, events }, null, 2)
    : "";

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <span className={cn(embedded && "laptop:hidden")}>
          <IconButton size="sm" name="Back" glyph={<ArrowLeft />} onClick={onBack} />
        </span>
        <div className="min-w-0 flex-1">
          <h1
            className="truncate text-sm font-medium outline-none"
            tabIndex={-1}
            data-run-detail-heading=""
            data-destination-heading=""
          >
            {title}
          </h1>
          <p className="truncate font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/60">
            {runId}
          </p>
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl space-y-1 p-4">
        {activeMissing && <p className="text-xs text-muted-foreground">Unknown run.</p>}
        <TurnTiming lifecycle={lifecycle} />
        {activeRollup && (
          <RunRollupReceipt
            origin={activeRollup.origin}
            outcome={activeRollup.outcome}
            when={formatRelativeTime(activeRollup.startedAt)}
            duration={
              activeRollup.durationMs !== null
                ? `Backend: ${formatDuration(activeRollup.durationMs)}`
                : null
            }
            listCost={formatEffectiveCost(activeRollup.costUsd)}
            effectiveCost={formatEffectiveCost(
              activeRollup.effectiveCostUsd,
              activeRollup.pricingEstimate,
              activeRollup.billingMode,
            )}
            billing={
              activeRollup.billingMode
                ? activeRollup.billingMode === "api"
                  ? "API billed"
                  : "subscription billed"
                : null
            }
            estimated={Boolean(activeRollup.pricingEstimate)}
            usage={totalUsage}
            failureReason={activeRollup.failureReason}
          />
        )}
        {reportRun && onReport && (
          <div className="pb-3 pt-1">
            <ReportButton
              runId={runId}
              placement="detail"
              name={reportButtonName(
                title,
                outcome!,
                startedAtLabel(activeRollup?.startedAt ?? root?.startedAt),
              )}
              onClick={() => onReport({ runId, run: reportRun, record, from: "detail" })}
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              Opens a review first. Nothing is sent until you choose to.
            </p>
          </div>
        )}
        <p role="status" className="bk-sr-only">
          {announced ? "Run failed. Send bug report is available." : ""}
        </p>
        {activePruned && (
          <div className="rounded-lg border border-border-subtle bg-surface p-3 text-xs text-muted-foreground">
            Trace pruned · this run's rollup is kept.
            <div className="group/copy relative mt-2">
              <pre className="overflow-x-auto pr-9 text-[11px]">
                {JSON.stringify(activePruned, null, 2)}
              </pre>
              <CopyButton
                label="Copy rollup"
                getText={() => JSON.stringify(activePruned, null, 2)}
              />
            </div>
          </div>
        )}
        {hasOrbit && (
          <RunOrbit
            agents={agents}
            onOpen={openAgent}
            onOverflow={() => {
              list.current?.scrollIntoView({ block: "start" });
              list.current?.focus();
            }}
          />
        )}
        {!activePruned && !activeMissing && activitySupported && (
          <RunLanes spans={streamed} liveRun={Boolean(root || activeRollup) && outcome === null} />
        )}
        <div
          ref={list}
          data-run-span-list=""
          tabIndex={hasOrbit ? -1 : undefined}
          aria-label={hasOrbit ? "Recorded agent spans" : undefined}
          className={cn("space-y-1", embedded && !hasOrbit && "wide:hidden")}
        >
          {streamed.map((span) => (
            <DetailSpanRow
              key={span.spanId}
              span={span}
              depth={depthOf(span, streamed)}
              agent={hasOrbit ? agents.find((agent) => agent.id === span.spanId) : undefined}
              onOpen={openAgent}
            />
          ))}
        </div>
        {!activePruned && !activeMissing && streamed.length === 0 && (
          <p className="text-xs text-muted-foreground">No spans recorded for this run.</p>
        )}
        {/* The escape hatch: whatever the rendered tree has no opinion about
            is still readable here, so the view is never LESS than the trace. */}
        {streamed.length > 0 && (
          // Evidence: the summary says what is hidden and how much (#3253).
          <div className="pt-3" data-evidence-disclosure="">
            <Disclosure
              icon="steps"
              label={`Raw trace · ${streamed.length} ${streamed.length === 1 ? "span" : "spans"}`}
              open={activeRawOpen}
              onOpenChange={setRawOpen}
            >
              <div className="group/copy relative">
                <pre className="max-h-[60vh] overflow-auto rounded-lg border border-border-subtle bg-surface p-2 pr-9 font-[family-name:var(--font-mono)] text-[10px] leading-relaxed text-muted-foreground">
                  {rawTrace}
                </pre>
                <CopyButton label="Copy raw trace" getText={() => rawTrace} />
              </div>
            </Disclosure>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The run's trace as the kit's list timeline, for the D4 evidence rail. Reads
 * the store slice `RunDetail` filled — no second fetch — and stays a record:
 * the rail's steps do not expand, the escape hatch for that is the detail's
 * raw trace.
 */
export function RunTraceSteps({ runId }: { runId: string }) {
  const streamed = useActivityStore(useShallow((s) => runSpans(s, runId)));
  const steps = useMemo<TraceStep[]>(
    () =>
      streamed.map((span) => ({
        state: traceState(span),
        tool: spanToolLabel(span),
        text: span.outcomeReason ?? (span.kind !== "tool" ? span.kind : undefined),
        time:
          span.endedAt !== undefined
            ? formatDuration(span.endedAt - (span.waitUntil ?? span.startedAt))
            : undefined,
      })),
    [streamed],
  );
  if (steps.length === 0) {
    return <p className="text-xs text-muted-foreground/70">No spans recorded for this run.</p>;
  }
  return <TraceSteps variant="list" steps={steps} />;
}

/** Same boundary `toolState` draws for the run cards: open is active, a
 * failure outcome is failed and any other non-success outcome (cancelled,
 * skipped) is skipped. */
function traceState(span: ActivitySpan): TraceStep["state"] {
  if (span.outcome === undefined || span.outcome === null) return "active";
  if (span.outcome === "success") return "done";
  return isFailureOutcome(span.outcome) ? "failed" : "skipped";
}

/**
 * One span tree row. EVERY span expands — a tool span to its recorded payload
 * (AE7), any span to its usage, attributes and recorded events. The uniform
 * affordance is the point: a cron root or a turn root used to be a dead dot
 * with a duration, which is strictly less than the trace it was summarizing.
 */
/** A run's start as a relative label; one with no recorded start reads as starting now, as before. */
function startedAtLabel(startedAt: number | undefined): string {
  return startedAt === undefined ? "just now" : formatRelativeTime(startedAt);
}

function DetailSpanRow({
  span,
  depth,
  agent,
  onOpen,
}: {
  span: ActivitySpan;
  depth: number;
  agent?: import("@schlessera/brain-ui-kit").OrbitAgent;
  onOpen: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const usage = formatSpanUsage(span);
  // Approval wait is not execution — same boundary the subagent drill-in uses.
  const duration =
    span.endedAt !== undefined
      ? formatDuration(span.endedAt - (span.waitUntil ?? span.startedAt))
      : "…";
  return (
    <div style={{ paddingLeft: `${depth * 16}px` }}>
      {agent && (
        <button
          /* raw-button: kit — composite agent row (status, meta, chevron) already uses bk-control */ type="button"
          data-agent-list-row={agent.id}
          aria-label={`Open ${agent.name} · ${agent.meta ?? agent.state}`}
          className="bk-control flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 text-left text-xs text-foreground"
          onClick={() => onOpen(agent.id)}
        >
          <StatusDot
            tone={
              agent.state === "running"
                ? "amber"
                : agent.state === "failed"
                  ? "red"
                  : agent.state === "stopped"
                    ? "neutral"
                    : "teal"
            }
            pulse={agent.state === "running" || agent.state === "waiting"}
          />
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            {agent.name}
            <span className="block text-muted-foreground">{agent.meta ?? agent.state}</span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0" />
        </button>
      )}
      <div
        className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground"
        onClick={() => setExpanded((v) => !v)}
      >
        <SpanStatusDot span={span} />
        <span className="truncate font-[family-name:var(--font-mono)]">{spanToolLabel(span)}</span>
        {span.kind !== "tool" && (
          <span className="shrink-0 rounded bg-surface-raised px-1 text-[9px] uppercase text-muted-foreground/70">
            {span.kind}
          </span>
        )}
        {span.outcome && span.outcome !== "success" && (
          <span className="text-[10px] uppercase">{span.outcome}</span>
        )}
        {span.outcomeReason && (
          <span className="truncate text-[10px] text-muted-foreground/60">
            {span.outcomeReason}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/50">
          {usage && <span className="hidden sm:inline">{usage}</span>}
          <span>{duration}</span>
        </span>
        <ChevronRight
          className={cn("h-3 w-3 shrink-0 transition-transform", expanded && "rotate-90")}
        />
      </div>
      {expanded && <DetailSpanBody span={span} usage={usage} />}
    </div>
  );
}

/** Everything recorded against one span, under its row. */
function DetailSpanBody({ span, usage }: { span: ActivitySpan; usage: string | null }) {
  const narrative = useActivityStore(useShallow((s) => narrativeEventsFor(s, span.spanId)));
  const attrs = Object.entries(span.attrs ?? {});
  return (
    <div className="mb-1 ml-1 space-y-1.5 border-l border-border-subtle pl-2 pt-1">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 px-2 text-[10px] text-muted-foreground/70">
        <span>started {new Date(span.startedAt).toLocaleString()}</span>
        {span.waitUntil !== undefined && (
          <span>approval wait {formatDuration(span.waitUntil - span.startedAt)}</span>
        )}
        {usage && <span className="font-[family-name:var(--font-mono)]">{usage}</span>}
        {span.usage?.costUsd !== undefined && (
          <span className="font-[family-name:var(--font-mono)]">
            {formatEffectiveCost(span.usage.costUsd)} list
          </span>
        )}
      </div>
      {span.subagent?.summary && (
        <p className="px-2 text-[11px] text-muted-foreground">{span.subagent.summary}</p>
      )}
      {attrs.length > 0 && (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-2 gap-y-0.5 px-2 text-[10px]">
          {attrs.map(([key, value]) => (
            <Fragment key={key}>
              <dt className="truncate font-[family-name:var(--font-mono)] text-muted-foreground/60">
                {key}
              </dt>
              <dd className="min-w-0 break-words font-[family-name:var(--font-mono)] text-muted-foreground">
                {typeof value === "string" ? value : JSON.stringify(value)}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {narrative.length > 0 && (
        <div className="space-y-1.5 px-2">
          {narrative.map((event) => (
            <SpanEventBlock key={`${event.spanId}:${event.eventIndex}`} event={event} />
          ))}
        </div>
      )}
      {span.kind === "tool" && <SpanPayload spanId={span.spanId} />}
      {span.kind !== "tool" && narrative.length === 0 && attrs.length === 0 && (
        <p className="px-2 text-[11px] text-muted-foreground/60">
          Nothing else recorded for this step.
        </p>
      )}
    </div>
  );
}

function depthOf(span: ActivitySpan, all: ActivitySpan[]): number {
  let depth = 0;
  let current: ActivitySpan | undefined = span;
  while (current?.parentSpanId) {
    depth += 1;
    current = all.find((s) => s.spanId === current!.parentSpanId);
    if (depth > 6) break;
  }
  return depth;
}
