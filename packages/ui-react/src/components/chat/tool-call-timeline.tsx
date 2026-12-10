import { googleSendRefusal } from "./google-mail-approval.js";
import { PolicyChangeCard } from "./policy-change-card.js";
import {
  GoogleReadApproval,
  isGoogleReadRequest,
  type ApprovalHandler,
} from "./google-read-approval.js";
import { ToolSafetyIndicator } from "./safety-indicator.js";
import { useBrainUiRoot } from "../../root-context.js";
import { TextButton } from "@schlessera/brain-ui-kit";
import { memo, useMemo, useState, useEffect, useRef, type CSSProperties } from "react";
import { Check, X, Layers, ChevronDown, ChevronRight, FileText } from "../icons.js";
import { awaitsDecision, useChatStore, type ToolCall } from "../../stores/chat-store.js";
import { restoredApprovalWord } from "../../lib/restored-approvals.js";
import { cn } from "../../lib/utils.js";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import {
  ClampedPre,
  getToolLabel,
  getTouchedFile,
  formatTokenCount,
  PlainInputView,
} from "./tool-views.js";
import { formatDuration } from "../../lib/duration.js";
import { fallbackRenderer, registerBuiltinRenderers, GENERIC_RENDERER } from "./renderers/index.js";
import type { ToolRenderer, ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { linkToolView } from "./renderers/payload-cache.js";
import { useShallow } from "zustand/react/shallow";
import { ToolPermissionCard } from "./tool-permission-card.js";
import { ToolRendererBoundary } from "./tool-renderer-boundary.js";
import { RefusedPressFocus } from "../../lib/refused-press-focus.js";
import { useActivityStore, spanForTool, childSpans } from "../../stores/activity-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useNow } from "../../hooks/use-now.js";
import { SpanStatusDot } from "../activity/span-bits.js";
import { CopyButton, EnclosingCopyControl } from "./copy-button.js";
import { clockTime } from "../../lib/format-time.js";

// Sessions that predate backend stamping (old servers, cleared stores) scope
// to the shipped default backend.
const DEFAULT_BACKEND_ID = "claude";

/** Backend owning the session in view, scoping renderer resolution. */
function useBackendId(): string {
  return useChatStore(
    (s) => (s.activeSessionId ? s.backendIds[s.activeSessionId] : undefined) ?? DEFAULT_BACKEND_ID,
  );
}

/** The collapsed summary row. Under a coarse pointer a safety mark reaches
 * 8px past its paint (#5243), so a row carrying one keeps 8px clear of the
 * answer text above and below it. */
const SUMMARY_ROW =
  "flex min-w-0 items-center any-pointer-coarse:has-[[data-safety-indicator]]:py-[8px]";

export function ToolCallTimeline({
  toolCalls,
  onApproval,
  live = false,
  turnId,
}: {
  toolCalls: ToolCall[];
  onApproval: ApprovalHandler;
  /** Parent message still streaming — keep the timeline open while work runs. */
  live?: boolean;
  turnId?: string;
}) {
  // Resolution happens below during this render, before effects can run.
  const root = useBrainUiRoot();
  registerBuiltinRenderers(root.renderers);

  // Collapse the whole run to a summary row once the turn is over. History
  // messages mount collapsed; a live timeline collapses when streaming ends.
  const [collapsed, setCollapsed] = useState(!live);
  const backendId = useBackendId();
  const prevLive = useRef(live);
  useEffect(() => {
    if (prevLive.current && !live) setCollapsed(true);
    prevLive.current = live;
  }, [live]);

  if (toolCalls.length === 0) return null;

  // A restored card the host closed (#1072) stays open too: it is read-only,
  // and says why, so it must not fold into the summary row.
  const hasPending = toolCalls.some(
    (t) => t.policyChange || awaitsDecision(t) || (t.restored && t.readOnly),
  );
  const effectiveCollapsed = collapsed && !hasPending && !live;

  if (effectiveCollapsed) {
    return (
      <div className={SUMMARY_ROW}>
        <TimelineSummaryRow
          toolCalls={toolCalls}
          backendId={backendId}
          onExpand={() => setCollapsed(false)}
        />
        <ToolSafetyIndicator turnId={turnId} toolCalls={toolCalls} />
      </div>
    );
  }

  return (
    <div>
      {!live && !hasPending && (
        <TextButton
          tone="meta"
          label="Hide steps"
          glyph={<ChevronDown />}
          onClick={() => setCollapsed(true)}
          style={{ marginBottom: 4 }}
        />
      )}
      <div className="relative ml-1 border-l-2 border-border/40 pl-4 space-y-1.5">
        {toolCalls.map((tool, index) => (
          <ToolCallEntry
            key={
              toolCalls.findIndex((t) => t.id === tool.id) === index
                ? `id:${tool.id}`
                : `repeat:${index}:${tool.id}`
            }
            toolCall={tool}
            backendId={backendId}
            onApproval={onApproval}
            turnId={turnId}
          />
        ))}
      </div>
    </div>
  );
}

/** Flat message slots keep a card mounted when recovered text splits its run. */
export function ToolCallTimelineCell({
  toolCalls,
  toolIndex,
  onApproval,
  live,
  collapsed,
  onExpand,
  onCollapse,
  turnId,
}: {
  toolCalls: ToolCall[];
  toolIndex: number;
  onApproval: ApprovalHandler;
  live: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onCollapse: () => void;
  turnId?: string;
}) {
  const root = useBrainUiRoot();
  registerBuiltinRenderers(root.renderers);
  const backendId = useBackendId();
  const hasPending = toolCalls.some(
    (t) => t.policyChange || awaitsDecision(t) || (t.restored && t.readOnly),
  );
  const effectiveCollapsed = collapsed && !hasPending && !live;
  const first = toolIndex === 0;
  return (
    <div
      hidden={effectiveCollapsed && !first}
      style={{
        marginTop: first ? undefined : 0,
        marginBottom: toolIndex === toolCalls.length - 1 ? undefined : 0,
      }}
    >
      {first && effectiveCollapsed && (
        <div className={SUMMARY_ROW}>
          <TimelineSummaryRow toolCalls={toolCalls} backendId={backendId} onExpand={onExpand} />
          <ToolSafetyIndicator turnId={turnId} toolCalls={toolCalls} />
        </div>
      )}
      {first && !effectiveCollapsed && !live && !hasPending && (
        <TextButton
          tone="meta"
          label="Hide steps"
          glyph={<ChevronDown />}
          onClick={onCollapse}
          style={{ marginBottom: 4 }}
        />
      )}
      <div
        hidden={effectiveCollapsed}
        className="relative ml-1 border-l-2 border-border/40 pl-4"
        style={{ paddingTop: first ? undefined : 6 }}
      >
        <ToolCallEntry
          toolCall={toolCalls[toolIndex]!}
          backendId={backendId}
          onApproval={onApproval}
          turnId={turnId}
        />
      </div>
    </div>
  );
}

function TimelineSummaryRow({
  toolCalls,
  backendId,
  onExpand,
}: {
  toolCalls: ToolCall[];
  backendId: string;
  onExpand: () => void;
}) {
  const root = useBrainUiRoot();
  const steps = toolCalls.length;
  const files = new Set(
    toolCalls
      .map((t) => {
        // Outside any row boundary: a throwing renderer must not take the
        // summary row down with it.
        try {
          return root.renderers.resolve(t, backendId)?.touchedFile?.(t) ?? getTouchedFile(t);
        } catch {
          return getTouchedFile(t);
        }
      })
      .filter(Boolean),
  ).size;
  const errors = toolCalls.filter((t) => t.isError).length;
  const started = Math.min(...toolCalls.map((t) => t.startedAt ?? Infinity));
  const ended = Math.max(...toolCalls.map((t) => t.endedAt ?? -Infinity));
  const duration =
    Number.isFinite(started) && ended > started ? formatDuration(ended - started) : null;

  return (
    <button
      // raw-button: row — two-tone timeline summary with failure count and duration
      style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
      type="button"
      onClick={onExpand}
      className="bk-row flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground/70 transition-colors hover:text-foreground"
    >
      <Layers className="h-3.5 w-3.5 shrink-0" />
      <span className="font-[family-name:var(--font-mono)]">
        {steps} step{steps === 1 ? "" : "s"}
        {files > 0 && ` · ${files} file${files === 1 ? "" : "s"} touched`}
        {duration && ` · ${duration}`}
      </span>
      {errors > 0 && (
        <span className="font-[family-name:var(--font-mono)] text-destructive">
          · {errors} failed
        </span>
      )}
      <ChevronRight className="h-3 w-3 shrink-0" />
    </button>
  );
}

type EntryProps = {
  toolCall: ToolCall;
  backendId: string;
  onApproval: ApprovalHandler;
  turnId?: string;
};

/**
 * Memoized (#4748): the store keeps a tool call's object identity until that
 * call changes, and the other props are stable, so a frame that only grows
 * the answer's text re-renders no completed row.
 */
const ToolCallEntry = memo(function ToolCallEntry(props: EntryProps) {
  const { toolCall } = props;
  // Above the boundary: a caught throw remounts the row, and the row a user
  // just opened should stay open in its generic view.
  const [expanded, setExpanded] = useState(toolCall.status === "pending_approval");
  const prevStatus = useRef(toolCall.status);

  useEffect(() => {
    if (toolCall.status === "pending_approval" && prevStatus.current !== "pending_approval") {
      setExpanded(true);
    } else if (
      prevStatus.current === "pending_approval" &&
      toolCall.status !== "pending_approval"
    ) {
      setExpanded(false);
    }
    prevStatus.current = toolCall.status;
  }, [toolCall.status]);

  // The row owns focus recovery for its approval card (#5579): when the host makes a read card a
  // mail card or the reverse, the row draws another component, and only the row outlives the swap.
  return (
    <RefusedPressFocus>
      <ToolRendererBoundary toolCall={toolCall}>
        {(failed) => (
          <ToolCallEntryView
            {...props}
            fallback={failed}
            expanded={expanded}
            setExpanded={setExpanded}
          />
        )}
      </ToolRendererBoundary>
    </RefusedPressFocus>
  );
});

/** A resolution inside the error fallback, where a throwing predicate must not escape. */
/**
 * A call of a Google tool (#5560): raised for a Google approval, or named as
 * one, which is how a row restored from history still says so. Its input can
 * carry words taken from mail, and this app may not read its shape at all, so
 * it is drawn as plain text (`PlainInputView`), never read for file paths.
 */
function googleRow(toolCall: ToolCall): boolean {
  const bare = toolCall.name.startsWith("mcp__")
    ? toolCall.name.split("__").at(-1)!
    : toolCall.name;
  return toolCall.approvalKind === "google" || bare.startsWith("brain_google_");
}

function resolveQuietly(
  renderers: ToolRendererRegistry,
  toolCall: ToolCall,
  backendId: string,
): ToolRenderer | null {
  try {
    return renderers.resolve(toolCall, backendId);
  } catch {
    return null;
  }
}

function ToolCallEntryView({
  toolCall,
  backendId,
  onApproval,
  fallback,
  expanded,
  setExpanded,
  turnId,
}: EntryProps & {
  fallback: boolean;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  const root = useBrainUiRoot();
  // One clock for live and reloaded views: when the activity stream carries
  // this call's span, its server-stamped timing wins over the client stamps
  // (which don't exist at all for history-loaded messages). Selecting the
  // span itself (a stable reference) rather than a derived timing object
  // keeps every other entry from re-rendering on every activity delta.
  const span = useActivityStore((s) => spanForTool(s, toolCall.id));
  // Memoized with its source, so a re-render that changed nothing hands the
  // renderer the same object; linked, so a payload parsed for the header is
  // the one the expanded output reads from the store object.
  const timed: ToolCall = useMemo(
    () =>
      span
        ? linkToolView(
            {
              ...toolCall,
              startedAt: span.waitUntil ?? span.startedAt,
              ...(span.endedAt !== undefined ? { endedAt: span.endedAt } : {}),
            },
            toolCall,
          )
        : toolCall,
    [toolCall, span],
  );
  const ownCall = useMemo(() => [toolCall], [toolCall]);
  // Resolve the renderer for this tool (backend-scoped exact -> global exact ->
  // shape-sniffing predicate). Falls back to the generic renderer. After a
  // renderer failed, a renderer with `copyText` keeps its shown text instead.
  const renderer: ToolRenderer = fallback
    ? fallbackRenderer(resolveQuietly(root.renderers, toolCall, backendId))
    : (root.renderers.resolve(toolCall, backendId) ?? GENERIC_RENDERER);
  const Icon = renderer.icon ?? FileText;
  const label =
    typeof renderer.label === "function"
      ? renderer.label(toolCall)
      : (renderer.label ?? getToolLabel(toolCall.name));
  const isPending = awaitsDecision(toolCall);
  const reducedMotion = useReducedMotion();
  // A visible permission control must stay put during a native touch (#1217).
  // Height animation moves its target even when React keeps the same node.
  const animateDetails = !isPending && !reducedMotion;
  // A restored card the host no longer lists as pending (#1072, D52 §4 R3):
  // read-only, with the host fact that closed it. Nothing on it can reply.
  const closed = toolCall.restored ? toolCall.readOnly : undefined;
  const closedWord = restoredApprovalWord(closed);
  const summary = renderer.summary?.(timed) ?? null;
  const meta = renderer.meta?.(timed) ?? null;
  const Input = renderer.Input;
  const Output = renderer.Output;
  const googleRefusal = googleSendRefusal(toolCall);

  // A coarse pointer's 8px mark reach (#5243) needs 8px clear of the card
  // below and the step above; nothing is added when there is no mark.
  if (toolCall.policyChange)
    return (
      <div data-tool-call={toolCall.id}>
        <div className="any-pointer-coarse:has-[[data-safety-indicator]]:py-[8px]">
          <ToolSafetyIndicator turnId={turnId} toolCalls={ownCall} />
        </div>
        <PolicyChangeCard toolCall={toolCall} onApproval={onApproval} />
      </div>
    );
  // Google's approval of a read is its own row (#5208): no tool ran under this id, and no result follows.
  if (toolCall.approvalKind === "google" && isGoogleReadRequest(toolCall.input))
    return (
      <div data-tool-call={toolCall.id}>
        <GoogleReadApproval toolCall={toolCall} onApproval={onApproval} />
      </div>
    );
  return (
    <div className="relative" data-tool-call={toolCall.id}>
      {/* Header row. Under a coarse pointer a safety mark reaches 8px past
          its 28px paint (#5243). Below it, 8px of padding: what follows may
          be the next cell's rail, which owns the gap. Above it, 8px less the
          step gap above (at least 2px), so the reach stops at the step
          above, and two marked steps meet at no less than 16px. */}
      <div className="flex min-w-0 items-center any-pointer-coarse:has-[[data-safety-indicator]]:pt-[max(2px,calc(8px_-_0.375rem))] any-pointer-coarse:has-[[data-safety-indicator]]:pb-[8px]">
        {/* The dot's anchor: exactly the button's box, but not the button, so
          the dot stays a passive mark with no press state. `w-full` sizes it
          as the button was sized on its own: capped at the row, never below
          contents that fit. */}
        <div className="relative w-full">
          {/* Timeline dot: a bare mark with no content, so it takes the MARK
          weight — a fill sits at 1.3-1.8:1 on paper at any diameter.
          Anchored to the header button's box, not the entry (#5242): the
          row centres the button when a taller sibling grows it, and the
          dot must stay on the first text line. The button top-aligns its
          parts, each centred on one line (1lh), so the first line always
          starts at the padding: 0.375rem padding + 0.5lh - half the
          0.625rem dot. `text-xs` gives the dot the button's line height. */}
          <span
            aria-hidden="true"
            data-timeline-dot=""
            className={cn(
              "absolute -left-[21px] text-xs top-[calc(0.375rem_+_0.5lh_-_0.3125rem)] h-2.5 w-2.5 rounded-full border-2 border-background",
              toolCall.status === "streaming" && "bg-primary-mark animate-pulse",
              isPending && "bg-primary-mark",
              toolCall.status === "approved" && "bg-accent-mark",
              toolCall.status === "denied" && "bg-destructive-mark",
              toolCall.status === "complete" &&
                (toolCall.isError ? "bg-destructive-mark" : "bg-accent-mark"),
              (!["streaming", "pending_approval", "approved", "denied", "complete"].includes(
                toolCall.status,
              ) ||
                (toolCall.status === "pending_approval" && !isPending)) &&
                "bg-muted-foreground",
            )}
            style={isPending ? { animation: "breathe 2s ease-in-out infinite" } : undefined}
          />
          <button
            // raw-button: row — tool header with icon, mono label and summary
            style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
            onClick={() => setExpanded(!expanded)}
            className={cn(
              "bk-row flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
              toolCall.isError
                ? "text-destructive/80 hover:text-destructive"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {/* The bare icon, as before, centred on the first line by its top
            margin: (line - 0.875rem icon) / 2. No wrapper, so an icon that
            draws nothing or hides itself takes no gap. */}
            <Icon className="mt-[calc((1lh_-_0.875rem)_/_2)] h-3.5 w-3.5 shrink-0" />
            <span
              className={cn(
                "font-[family-name:var(--font-mono)] font-medium",
                toolCall.approvalKind === "google" && "min-w-0 break-all",
              )}
            >
              {label}
            </span>
            {summary && (
              <span
                className={cn(
                  "truncate",
                  toolCall.isError ? "text-destructive/60" : "text-muted-foreground/70",
                )}
              >
                {summary}
              </span>
            )}
            <span className="ml-auto flex min-h-[1lh] shrink-0 items-center gap-2">
              {/* R3 (D52 §4): the host handed this pending card back after a
              reload; it is the original request, not a new one. */}
              {(isPending || closed) && toolCall.restored && (
                <span
                  data-restored-approval=""
                  className="rounded-full border border-border-subtle px-1.5 py-px font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
                >
                  restored
                </span>
              )}
              {meta && (
                <span className="font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/50">
                  {meta}
                </span>
              )}
              {/* A closed card's word replaces "Approval needed": it needs nothing. */}
              {!(closed && toolCall.status === "pending_approval") &&
                !toolCall.voicePermission?.word && (
                  <StatusIndicator status={toolCall.status} isError={toolCall.isError} />
                )}
            </span>
          </button>
        </div>
        <ToolSafetyIndicator turnId={turnId} toolCalls={ownCall} />
      </div>

      {/* Why a restored card is read-only (D52 §4 R3), on its own line so the
          words wrap at a phone's width instead of leaving the header row. */}
      {closedWord && (
        <p
          data-restored-closure={closed}
          className="pb-1 pl-[30px] pr-2 font-[family-name:var(--font-mono)] text-[11px] text-muted-foreground"
        >
          {closedWord}
        </p>
      )}

      {toolCall.voicePermission?.word && (
        <p data-voice-permission-receipt="" className="px-2 text-xs text-foreground">
          {toolCall.voicePermission.word}
          {toolCall.voicePermission.heardAt && (
            <span> · heard “brain, stop” · {clockTime(toolCall.voicePermission.heardAt)}</span>
          )}
        </p>
      )}

      {/* Live subagent state for tool fan-outs, fed by the activity stream. */}
      {renderer.subagentRows && <SubagentEntryRows agentToolUseId={toolCall.id} />}

      {/* Expandable detail */}
      <AnimatePresence>
        {expanded && (
          <motion.div
            initial={animateDetails ? { height: 0, opacity: 0 } : false}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: animateDetails ? 0.2 : 0, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <div
              className={cn(
                "mt-1 space-y-2",
                !isPending && "rounded-lg p-3 border border-border-subtle bg-surface",
              )}
            >
              {/* Tool input. A Google row's is raw input nothing on this side vouches for, so once it
                  settles it stays plain text, as its approval card drew it (#5560). */}
              {!isPending &&
                Input &&
                (googleRow(toolCall) ? (
                  <PlainInputView input={toolCall.input} />
                ) : (
                  <Input tool={toolCall} />
                ))}

              {isPending && (
                <ToolPermissionCard
                  toolCall={toolCall}
                  backendId={backendId}
                  onApproval={onApproval}
                  renderer={fallback ? GENERIC_RENDERER : undefined}
                />
              )}

              {/* Tool output */}
              {toolCall.output && Output && (
                <div className="relative">
                  <span className="absolute right-1 top-1 z-10 flex">
                    <CopyButton
                      label="Copy output"
                      getText={() =>
                        googleRefusal ?? renderer.copyText?.(toolCall) ?? toolCall.output!
                      }
                      size="sm"
                      tone="overlay"
                    />
                  </span>
                  <EnclosingCopyControl>
                    {googleRefusal ? (
                      <ClampedPre text={googleRefusal} isError />
                    ) : (
                      <Output tool={toolCall} />
                    )}
                  </EnclosingCopyControl>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Compact live status of one Agent fan-out: what the subagent is, its state,
 * elapsed time and step count — with a tap opening the drill-in view. Data
 * comes from the activity stream (session subscription); on a host without
 * activity recording this renders nothing and the entry stays as before.
 */
function SubagentEntryRows({ agentToolUseId }: { agentToolUseId: string }) {
  const span = useActivityStore((s) => spanForTool(s, agentToolUseId));
  const stepCount = useActivityStore(useShallow((s) => childSpans(s, agentToolUseId).length));
  const pushSubagentView = useUIStore((s) => s.pushSubagentView);
  const now = useNow();
  if (!span || span.kind !== "subagent") return null;

  const description = span.subagent?.description ?? "subagent";
  const tokens = span.subagent?.totalTokens ?? null;
  const elapsed = formatDuration((span.endedAt ?? now) - span.startedAt);

  return (
    <button
      // raw-button: row — subagent entry with status dot, description and mono metadata
      style={{ "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties}
      type="button"
      onClick={() => pushSubagentView(agentToolUseId)}
      className="bk-row ml-6 flex w-[calc(100%-1.5rem)] items-center gap-2 rounded-md px-2 py-1 text-[11px] text-muted-foreground/80 transition-colors hover:text-foreground"
    >
      <SpanStatusDot span={span} />
      <span className="truncate">{description}</span>
      <span className="ml-auto shrink-0 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/50">
        {stepCount > 0 && `${stepCount} step${stepCount === 1 ? "" : "s"} · `}
        {tokens !== null && `${formatTokenCount(tokens)} tok · `}
        {elapsed}
      </span>
      <ChevronRight className="h-3 w-3 shrink-0" />
    </button>
  );
}

function StatusIndicator({ status, isError }: { status: ToolCall["status"]; isError?: boolean }) {
  switch (status) {
    case "streaming":
      return (
        <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary-mark" />
      );
    case "pending_approval":
      return (
        <span className="rounded bg-primary-fill/20 px-1.5 py-0.5 text-[10px] font-medium text-primary">
          Approval needed
        </span>
      );
    case "approved":
      return <Check className="h-3 w-3 text-accent" />;
    case "denied":
      return <X className="h-3 w-3 text-destructive" />;
    case "complete":
      return isError ? (
        <X className="h-3 w-3 text-destructive" />
      ) : (
        <Check className="h-3 w-3 text-muted-foreground/50" />
      );
  }
}
