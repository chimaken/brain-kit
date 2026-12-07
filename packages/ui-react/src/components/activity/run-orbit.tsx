import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AgentOrbit, type OrbitAgent } from "@schlessera/brain-ui-kit";
import { isFailureOutcome, type ActivitySpan } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import { awaitsDecision } from "../../stores/chat-store.js";
import { formatDuration } from "../../lib/duration.js";

/** Map recorded dispositions; a radius carries no completion estimate. */
export function orbitAgent(span: ActivitySpan, waiting: boolean): OrbitAgent {
  const outcome = span.outcome;
  const state =
    outcome !== undefined
      ? outcome === "success"
        ? "done"
        : isFailureOutcome(outcome)
          ? "failed"
          : "stopped"
      : waiting
        ? "waiting"
        : "running";
  const duration =
    span.endedAt !== undefined &&
    Number.isFinite(span.endedAt - span.startedAt) &&
    span.endedAt >= span.startedAt
      ? formatDuration(span.endedAt - span.startedAt)
      : undefined;
  return {
    id: span.spanId,
    name: span.subagent?.type || "agent",
    state,
    meta:
      outcome !== undefined
        ? [outcome, duration].filter(Boolean).join(" · ")
        : waiting
          ? "needs approval"
          : undefined,
  };
}
export function openRecordedAgent(
  root: ReturnType<typeof useBrainUiRoot>,
  span: ActivitySpan,
  runSession?: string,
) {
  const session = span.sessionId ?? runSession;
  if (session) root.stores.chat.getState().setActiveSession(session);
  root.stores.ui.getState().setActiveView("chat");
  root.stores.ui.getState().pushSubagentView(span.spanId);
}
/** Approvals must belong to this run and its recorded chat, not the foreground chat. */
export function useOrbitAgents(spans: ActivitySpan[]) {
  const runSession = spans.find((span) => !span.parentSpanId)?.sessionId;
  // The pending tool ids of each run session, as flat `session\0toolId`
  // strings: equal on every frame that changes no approval (#4750).
  const waitingIds = useRootStore(
    "chat",
    useShallow((s) =>
      [...new Set(spans.map((span) => span.sessionId ?? runSession))].flatMap((session) => {
        if (!session) return [];
        const buffer = s.buffers[session];
        if (!buffer) return [];
        return [
          ...buffer.messages.flatMap((message) =>
            message.toolCalls.filter(awaitsDecision).map((tool) => `${session}\0${tool.id}`),
          ),
          ...(buffer.networkApprovals ?? [])
            .filter((item) => !item.readOnly)
            .map((item) => `${session}\0${item.toolUseId}`),
        ];
      }),
    ),
  );
  return useMemo(() => {
    const parent = new Map(spans.map((span) => [span.spanId, span]));
    const pending = new Map<string, Set<string>>();
    for (const entry of waitingIds) {
      const cut = entry.indexOf("\0");
      const session = entry.slice(0, cut);
      pending.set(session, (pending.get(session) ?? new Set()).add(entry.slice(cut + 1)));
    }
    return spans
      .filter((span) => span.kind === "subagent" && span.parentSpanId)
      .sort(
        (a, b) =>
          a.startedAt - b.startedAt || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0),
      )
      .map((span) => {
        const session = span.sessionId ?? runSession;
        const waiting = [...(session ? (pending.get(session) ?? []) : [])].some((id) => {
          const visited = new Set<string>();
          let item = parent.get(id);
          while (item && !visited.has(item.spanId)) {
            if (item.parentSpanId === span.spanId) return true;
            visited.add(item.spanId);
            item = item.parentSpanId ? parent.get(item.parentSpanId) : undefined;
          }
          return false;
        });
        return orbitAgent(span, waiting);
      });
  }, [spans, runSession, waitingIds]);
}
export function RunOrbit({
  agents,
  onOpen,
  onOverflow,
}: {
  agents: OrbitAgent[];
  onOpen: (id: string) => void;
  onOverflow: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = container.current;
    if (!node) return;
    const measure = () => setWidth(Math.floor(node.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const compact = width < 480;
  return (
    <div ref={container} data-run-orbit="" className="w-full py-3">
      <AgentOrbit
        agents={agents}
        coreMeta={`${agents.length} agents`}
        compact={compact}
        width={compact ? Math.min(width || 280, 280) : 340}
        height={compact ? 236 : 284}
        onOpen={onOpen}
        onOverflow={onOverflow}
      />
    </div>
  );
}
