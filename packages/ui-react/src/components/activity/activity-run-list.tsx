import { turnTimingText } from "./turn-timing.js";
import { useShallow } from "zustand/react/shallow";
import { isFailureOutcome, type ActivitySpan } from "@schlessera/brain-ui-sdk/protocol";

import type { ActivityRunSummary } from "../../lib/api-client.js";
import { useNow } from "../../hooks/use-now.js";
import { useActivityStore } from "../../stores/activity-store.js";
import { formatRelativeTime } from "../chat/tool-views.js";
import { formatDuration } from "../../lib/duration.js";
import { HistoryRow, LiveRunCard, toolState } from "./activity-views.js";
import { runCostText, spanToolLabel } from "./span-bits.js";
import { ReportButton, reportButtonName } from "./activity-report.js";

/**
 * The containers (S7) for the Activity index's rows: `LiveRow` subscribes to
 * a running run's child spans and renders a `LiveRunCard`; `RunRow` is a
 * recorded run rendered as a `HistoryRow`. The views are in
 * `activity-views.tsx`.
 */
export function LiveRow({
  span,
  selected,
  onOpen,
}: {
  span: ActivitySpan;
  selected?: boolean;
  onOpen: (row: { runId: string; origin: string; sessionId?: string | null }) => void;
}) {
  const children = useActivityStore(
    useShallow((s) => Object.values(s.spans[span.runId] ?? {}).filter((x) => x.parentSpanId)),
  );
  const lifecycle = useActivityStore((s) => s.lifecycles[span.runId]);
  const now = useNow();
  const current = children.filter((c) => c.outcome === undefined).at(-1);
  return (
    <div>
      <LiveRunCard
        name={span.jobName ?? span.name}
        // A span-only run (plain cron job) has no current step — name+elapsed
        // is its whole live story.
        current={current ? spanToolLabel(current) : null}
        elapsed={`Backend: ${formatDuration(now - span.startedAt)}`}
        tools={children.map((c) => ({ label: spanToolLabel(c), state: toolState(c.outcome) }))}
        selected={selected}
        onOpen={() => onOpen({ runId: span.runId, origin: span.origin, sessionId: span.sessionId })}
      />
      <p className="px-3 pb-2 text-xs text-muted-foreground">{turnTimingText(lifecycle)}</p>
    </div>
  );
}

export function RunRow({
  run,
  selected,
  onOpen,
  onReport,
}: {
  run: ActivityRunSummary;
  /** The run the detail shows (D52 N3). */
  selected?: boolean;
  onOpen: (row: ActivityRunSummary) => void;
  /** Send bug report, offered only for a failed run (#598). */
  onReport?: (row: ActivityRunSummary) => void;
}) {
  // Effective cost only — list price lives on the Spend card and the detail
  // view. "—" is unknown, never $0.00 (AE3); a pre-pricing server that never
  // sent the field keeps the original list-cost span instead (see runCostText).
  const lifecycle = useActivityStore((s) => s.lifecycles[run.runId]) ?? run.lifecycle;
  const cost = runCostText(run);
  const when = formatRelativeTime(run.startedAt);
  const meta = [
    cost,
    run.durationMs !== null ? `Backend: ${formatDuration(run.durationMs)}` : null,
    when,
  ]
    .filter((s): s is string => Boolean(s))
    .join(" · ");
  const name = run.jobName ?? run.name;
  const row = (
    <div>
      <HistoryRow
        name={name}
        cron={run.origin === "cron"}
        outcome={run.outcome}
        meta={meta}
        selected={selected}
        onOpen={() => onOpen(run)}
      />
      <p className="px-3 pb-2 text-xs text-muted-foreground">{turnTimingText(lifecycle)}</p>
    </div>
  );
  if (!onReport || !isFailureOutcome(run.outcome)) return row;
  // Siblings, never nested: the row keeps its own navigation and target.
  return (
    <div className="flex items-stretch gap-2" data-failed-run={run.runId}>
      <div className="min-w-0 flex-1">{row}</div>
      <ReportButton
        runId={run.runId}
        placement="row"
        name={reportButtonName(name, run.outcome!, when)}
        onClick={() => onReport(run)}
      />
    </div>
  );
}
