import { TurnTiming } from "./turn-timing.js";
import { HygieneFinding, HygieneReviewStrip, useHygieneReview } from "./hygiene-review.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { Activity as ActivityIcon, RefreshCw } from "../icons.js";
import type {
  ActivitySpan,
  InboxActionItem,
  InboxQueueItem,
  SystemStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import { useInboxStore, pendingDecisionCount } from "../../stores/inbox-store.js";
import {
  DECISION_CARD,
  DecisionCard,
  DecisionDetail,
  FULL_CARDS,
  NoteCard,
  OutcomeRow,
  ThreadHeader,
  useStableOrder,
  type DecisionContext,
} from "./durable-actions.js";
import { QueueItemReceipt, QueueView, useQueueCounts } from "./queue-view.js";
import { formatWhen, groupDecisions, priorityTerms } from "./inbox-model.js";
import { Button, IconButton, ListRow, TextButton, Disclosure } from "@schlessera/brain-ui-kit";

import type { ActivityIntent, ActivityRollups, ActivityRunSummary } from "../../lib/api-client.js";
import { useActivityStore } from "../../stores/activity-store.js";
import { useChatStore, pendingApprovals, type ToolCall } from "../../stores/chat-store.js";
import { EmptyState, FilterRow, InlineToast, Label } from "@schlessera/brain-ui-kit";
import { cn } from "../../lib/utils.js";
import { ApprovalCard, approvalOutcome } from "./approval-card.js";
import {
  currentApproval,
  googleChoiceAllows,
  type GoogleReadChoice,
} from "../../lib/tool-approval.js";
import { useActiveChatTainted } from "../chat/chat-policy.js";
import { useUIStore } from "../../stores/ui-store.js";
import { formatRelativeTime } from "../chat/tool-views.js";
import { RollupCards } from "./activity-rollups.js";
import { ApifyActivity } from "./apify-activity.js";
import { LiveRow, RunRow } from "./activity-run-list.js";
import { RunDetail, RunTraceSteps } from "./activity-run-detail.js";
import { IntentCard } from "./activity-views.js";
import { focusAfterDecision, isEditableTarget, singleKey } from "../../lib/single-key.js";
import { useFinePointer } from "../../hooks/use-fine-pointer.js";
import { PushToggle } from "./push-toggle.js";
import { ActivityReportSheet, type ActivityReportRequest } from "./activity-report.js";
import { SettingsPanel } from "../settings/settings-panel.js";
import { useDestinationPress } from "../../hooks/use-destination-press.js";
import { focusFirst, scrollToStart } from "../../lib/destination-start.js";

/**
 * The Actions surface (D37): one queue, three lenses — `needs you` (pending
 * approvals from every transcript, then the inbox), `running` (live runs),
 * `done` (history and the rollups). "What needs me" and "what has been
 * happening" are two lenses on one queue, so the rail has one destination
 * and this page has a filter. Deliberately not a residence: a session run
 * deep-links back into its chat, a subagent into the drill-in stack; only a
 * cron run (which has no chat around it) details here.
 *
 * Live rows ride the index-view activity subscription while this surface is
 * open; history and rollups come from the REST activity API. The hash stays
 * `#/activity` — the route is a contract with push notifications.
 *
 * Panes (D4): below `laptop:` the run detail replaces the queue, as on the
 * phone. From `laptop:` the queue is a 360px list column beside the detail
 * pane, and from `wide:` a 300px evidence rail on the right carries the
 * run's trace and the last decision's receipt. Each pane scrolls on its own.
 * The detail is one element at every width — the list hides under it below
 * `laptop:` — so a deep link selects the same run everywhere.
 */
export type ActionsLens = "needs-you" | "running" | "done";
export function ActivityPage() {
  const root = useBrainUiRoot();
  const hygiene = useHygieneReview();
  const hygieneDesktop = useMediaQuery("(min-width: 900px)");
  const api = root.api;
  const request = useRef(0);
  const supported = useActivityStore((s) => s.supported);
  const connectionEpoch = useActivityStore((s) => s.connectionEpoch);
  const liveSpans = useActivityStore((s) => s.spans);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const openSettings = useUIStore((s) => s.openSettings);
  const settingsPanelOpen = useUIStore((s) => s.settingsPanelOpen);
  const setSettingsPanelOpen = useUIStore((s) => s.setSettingsPanelOpen);
  const setActiveSession = useChatStore((s) => s.setActiveSession);
  const streamedLifecycles = useActivityStore((s) => s.lifecycles);
  const [runs, setRuns] = useState<{
    live: ActivityRunSummary[];
    history: ActivityRunSummary[];
    lifecycles?: import("@schlessera/brain-ui-sdk/protocol").ActivityTurnLifecycle[];
  } | null>(null);
  const [rollups, setRollups] = useState<ActivityRollups | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [pricingStale, setPricingStale] = useState(false);
  /** `/api/status`'s software identity for bug reports; null until loaded or when refused. */
  const [software, setSoftware] = useState<SystemStatus["software"] | null>(null);
  const [report, setReport] = useState<ActivityReportRequest | null>(null);

  const inbox = useActivityStore((s) => s.inbox);
  // Its wrappers are new on every call, so a shallow selection of them
  // re-renders without end. Their keys and tool objects are selected flat,
  // equal on every frame that changes no approval, and paired again here (#4750).
  const approvalKeys = useChatStore(useShallow((s) => pendingApprovals(s).map((a) => a.key)));
  const approvalTools = useChatStore(useShallow((s) => pendingApprovals(s).map((a) => a.tool)));
  const approvals = useMemo(
    () => approvalTools.map((tool, i) => ({ key: approvalKeys[i]!, tool })),
    [approvalKeys, approvalTools],
  );
  const resolveToolApproval = useChatStore((s) => s.resolveToolApproval);
  // Safety facts are held for the open chat only: a Google card from another chat claims no taint (#5208).
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const activeTainted = useActiveChatTainted();
  /**
   * The lens the reader picked, or — until they pick one — the one that has
   * something in it: what needs you, else what is running, else what is
   * done. A page that opens on an empty "needs you" when a run is live would
   * be reassurance in the wrong place.
   */
  const [picked, setLens] = useState<ActionsLens | null>(null);
  /**
   * The receipt for the last DECISION — Allowed, Always allowed, Denied —
   * shown above the `EmptyState` that replaces a drained section (D37) and
   * in the evidence rail: a keyboard user is told "that is done" instead of
   * being dropped at the document top. A decision earns a toast by the
   * sixth pass's own criterion (§4: "a toast is for effects you can take
   * back or that happen out of sight"): its effect happens in the run, out
   * of sight, and the card leaving says nothing about what the run did
   * with the answer.
   *
   * A DISMISSAL sets no receipt. Acknowledging an inbox item is neither —
   * it cannot be taken back (the activity API has no un-acknowledge) and
   * the row vanishing under the cursor is the whole effect. An `InlineToast`
   * whose point is Undo, shipped without Undo, "teaches that the kit's
   * receipts are decorative"; so until un-acknowledge exists, dismissal is
   * silent and the row leaving the list is the receipt. Grow un-acknowledge
   * and the toast returns with its Undo.
   */
  const [receipt, setReceipt] = useState<{ text: string; target: string; effect: string } | null>(
    null,
  );
  const [drained, setDrained] = useState(false);
  const pendingNetworkReceipts = useRef(new Map<string, { target: string }>());
  // A Google answer's toast is withdrawn if the host says the card had already closed (#5208).
  const googleReceipt = useRef<{ toolUseId: string; target: string } | null>(null);
  const googleWithdrawn = useChatStore((s) => {
    const id = googleReceipt.current?.toolUseId;
    if (!id) return undefined;
    for (const chat of [...Object.values(s.buffers), ...(s.draft ? [s.draft] : [])]) {
      for (const message of chat.messages) {
        const tool = message.toolCalls.find((t) => t.id === id);
        if (tool) return tool.googleAnswer ? undefined : tool.googleClosed;
      }
    }
    return undefined;
  });
  useEffect(() => {
    const pending = googleReceipt.current;
    if (!pending || !googleWithdrawn) return;
    googleReceipt.current = null;
    setReceipt({
      text:
        googleWithdrawn === "expired"
          ? "Ended without an answer"
          : googleWithdrawn === "answered"
            ? "Answered on another device"
            : "No longer waiting",
      target: pending.target,
      effect: "google_read",
    });
  }, [googleWithdrawn]);
  const networkReceipts = useChatStore(
    useShallow((s) =>
      [...Object.values(s.buffers), ...(s.draft ? [s.draft] : [])].flatMap(
        (b) => b.networkReceipts ?? [],
      ),
    ),
  );
  useEffect(() => {
    if (pendingNetworkReceipts.current.size === 0) return;
    for (const item of networkReceipts) {
      const pending = pendingNetworkReceipts.current.get(item.toolUseId);
      if (!pending) continue;
      pendingNetworkReceipts.current.delete(item.toolUseId);
      const text =
        item.reason ??
        (item.state === "granted"
          ? item.scope === "once"
            ? "Allowed once"
            : item.scope === "session"
              ? "Allowed all sites for this chat"
              : `Allowed ${item.originLabel} for this chat`
          : item.state === "unknown"
            ? "This request had already closed — nothing ran"
            : item.state === "withdrawn"
              ? `Withdrawn · ${item.originLabel}`
              : `Expired · ${item.originLabel}`);
      setReceipt({
        text,
        target: pending.target,
        effect: item.state === "granted" ? "Confirmed by host" : "Nothing ran",
      });
      setDrained(inbox.length + approvals.length === 0);
    }
  }, [networkReceipts, inbox.length, approvals.length]);
  const loadInbox = useActivityStore((s) => s.loadInbox);
  const acknowledgeIntent = useActivityStore((s) => s.acknowledgeIntent);
  const acknowledgeAllIntents = useActivityStore((s) => s.acknowledgeAllIntents);

  // Durable Actions and the Queue (#684): one mirror, fed by the stream.
  const inboxSupported = useInboxStore((s) => s.supported);
  const inboxOnline = useInboxStore((s) => s.online);
  const inboxAsOf = useInboxStore((s) => s.asOf);
  const inboxItems = useInboxStore((s) => s.items);
  const inboxThreads = useInboxStore((s) => s.threads);
  const inFlight = useInboxStore((s) => s.inFlight);
  const outcomes = useInboxStore((s) => s.outcomes);
  const clearReceipts = useInboxStore((s) => s.clearReceipts);
  const decisionCount = useInboxStore(pendingDecisionCount);
  const queueCounts = useQueueCounts();
  const [detailActionId, setDetailActionId] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueFocus, setQueueFocus] = useState<string | null>(null);
  const [queueReceiptId, setQueueReceiptId] = useState<string | null>(null);
  /** The decision whose confirmation should move focus (D37 §6). */
  const awaitingFocus = useRef<string | null>(null);
  const handledResumeFocus = useRef(0);
  const actions = useMemo(
    () => Object.values(inboxItems).filter((i): i is InboxActionItem => i.queue === "actions"),
    [inboxItems],
  );
  const openDecisions = useMemo(
    () => actions.filter((a) => a.type !== "fyi" && !a.hygiene && a.status === "pending"),
    [actions],
  );
  const snoozedDecisions = useMemo(
    () => actions.filter((a) => a.type !== "fyi" && !a.hygiene && a.status === "snoozed"),
    [actions],
  );
  const notes = useMemo(
    () =>
      actions
        .filter((a) => a.type === "fyi" && a.status === "pending")
        .sort((a, b) => b.createdAt - a.createdAt),
    [actions],
  );
  const blockedBy = useMemo(() => {
    const map = new Map<string, InboxQueueItem>();
    for (const item of Object.values(inboxItems)) {
      if (item.queue === "queue" && item.status === "blocked" && item.blockedByItemId)
        map.set(item.blockedByItemId, item);
    }
    return map;
  }, [inboxItems]);
  const now = Date.now();
  const sortedOpen = useMemo(
    () => groupDecisions(openDecisions, inboxThreads, now).flatMap((g) => g.items.map((i) => i.id)),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `now` moves every render; the score's age term changes by days, so recompute only when the records change.
    [openDecisions, inboxThreads],
  );
  // Rows that replace a card in place: an answer's outcome, including a
  // confirmed snooze, whose card has moved under Later.
  const receiptIds = Object.keys(outcomes).filter((id) => {
    // Hide the matching row even if its terminal Action has left the mirror.
    // The authoritative receipt and Done note stay in the inbox store.
    if (
      hygiene.read.review.status === "paused" &&
      hygiene.read.review.pauseReason?.retiredActionId === id
    )
      return false;
    // Other hygiene receipts retain their existing dedicated presentation.
    if (
      (inboxItems[id]?.queue === "actions" && (inboxItems[id] as InboxActionItem).hygiene) ||
      inboxItems[id]?.queue === "queue" ||
      openDecisions.some((d) => d.id === id)
    )
      return false;
    const o = outcomes[id];
    return (
      !snoozedDecisions.some((d) => d.id === id) ||
      (o?.kind === "receipt" && o.status === "snoozed")
    );
  });
  const busy = Object.keys(inFlight).length > 0;
  const stable = useStableOrder(sortedOpen, receiptIds, busy);
  const rankOf = new Map(
    stable.order.filter((id) => openDecisions.some((d) => d.id === id)).map((id, i) => [id, i + 1]),
  );
  function decisionContext(item: InboxActionItem, compact: boolean): DecisionContext {
    return {
      thread: inboxThreads[item.threadId],
      blocked: blockedBy.get(item.id) ?? null,
      rank: rankOf.get(item.id) ?? 0,
      total: decisionCount,
      compact,
    };
  }

  const refresh = useCallback(() => {
    const token = ++request.current;
    const current = () => token === request.current;
    setError(null);
    api
      .activityRuns({ limit: 100 })
      .then((runs) => {
        if (current()) setRuns(runs);
      })
      .catch((err) => {
        if (current()) setError(err instanceof Error ? err.message : String(err));
      });
    api
      .activityRollups(7)
      .then((rollups) => {
        if (current()) setRollups(rollups);
      })
      .catch(() => {});
    // A stale table is only a warning while refreshes are failing. Older
    // servers have no pricing route, so a rejection remains a quiet state.
    api
      .pricingState()
      .then((s) => {
        if (current()) setPricingStale(Boolean(s.stale && s.error));
      })
      .catch(() => {
        if (current()) setPricingStale(false);
      });
    // Read here, never when a report opens: a report names the server's
    // release and commit only when this authorized read already succeeded.
    api
      .status()
      .then((s) => {
        if (!current()) return;
        const sw = s.software;
        setSoftware(
          sw && typeof sw.release === "string" && typeof sw.sourceCommit === "string" ? sw : null,
        );
      })
      .catch(() => {
        if (current()) setSoftware(null);
      });
    void loadInbox();
  }, [api, loadInbox]);

  useEffect(() => {
    setRuns(null);
    setRollups(null);
    setError(null);
    setPricingStale(false);
    setSoftware(null);
    setReport(null);
    seenLive.current.clear();
    promoted.current.clear();
    setDetailRunId(null);
  }, [root]);

  // Reconnects heal the REST snapshot and establish a new subscription.
  // Cleanup also invalidates responses from the old root or request generation.
  useEffect(() => {
    refresh();
    if (supported) root.connection.send({ type: "activity_subscribe", view: "index" });
    const invalidate = () => {
      request.current++;
    };
    return () => {
      invalidate();
      if (supported) root.connection.send({ type: "activity_unsubscribe", view: "index" });
    };
  }, [supported, connectionEpoch, root, refresh]);

  // Deep-link consumer: `#/activity/<runId>` (the push notification landing
  // spot — the shell routes it here but leaves the hash intact) opens that
  // run's detail. Opening/closing detail writes the hash back via
  // history.replaceState so the link stays shareable without history spam.
  useEffect(() => {
    const applyHash = () => {
      const match = /^#\/activity\/(.+)$/.exec(window.location.hash);
      if (match) setDetailRunId(decodeURIComponent(match[1]!));
    };
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  function showDetail(runId: string | null) {
    setDetailRunId(runId);
    const target = runId ? `#/activity/${encodeURIComponent(runId)}` : "#/activity";
    if (window.location.hash !== target) {
      // window-qualified: `history` is the run list in this scope.
      window.history.replaceState(null, "", target);
    }
  }

  // Live open roots from the stream override/extend the REST snapshot.
  const liveRoots = useMemo(() => {
    const roots: ActivitySpan[] = [];
    for (const byId of Object.values(liveSpans)) {
      for (const span of Object.values(byId)) {
        if (!span.parentSpanId && span.outcome === undefined) roots.push(span);
      }
    }
    return roots.sort((a, b) => b.startedAt - a.startedAt);
  }, [liveSpans]);

  // A run seen running on this page that has since ended moves to history
  // with its streamed outcome, so a failure offers Send bug report without a
  // reload. Older terminal runs the mirror holds for other views are not
  // promoted: only the ones this page watched end.
  const seenLive = useRef(new Set<string>());
  for (const r of liveRoots) seenLive.current.add(r.runId);
  for (const r of runs?.live ?? []) seenLive.current.add(r.runId);
  // Kept apart from the bounded mirror, which may evict a finished run's
  // spans before the next REST refresh lists it.
  const promoted = useRef(new Map<string, ActivityRunSummary>());
  // Once REST history lists a run it owns the row; the run is forgotten
  // here, so it cannot reappear after leaving the REST window.
  for (const r of runs?.history ?? []) {
    seenLive.current.delete(r.runId);
    promoted.current.delete(r.runId);
  }
  for (const runId of seenLive.current) {
    const root = Object.values(liveSpans[runId] ?? {}).find((s) => !s.parentSpanId);
    if (root && root.outcome !== undefined && root.outcome !== null) {
      promoted.current.set(
        runId,
        settledSummary(
          root,
          runs?.live.find((r) => r.runId === runId),
        ),
      );
    }
  }
  // Bounded like the mirror: only the newest pending promotions are kept.
  if (promoted.current.size > MAX_PROMOTED) {
    const oldest = [...promoted.current.values()].sort((x, y) => x.startedAt - y.startedAt);
    for (const row of oldest.slice(0, promoted.current.size - MAX_PROMOTED)) {
      promoted.current.delete(row.runId);
      seenLive.current.delete(row.runId);
    }
  }
  const settled = promoted.current;

  const liveRunIds = new Set(liveRoots.map((r) => r.runId));
  const restLive = (runs?.live ?? []).filter(
    (r) => !liveRunIds.has(r.runId) && !settled.has(r.runId),
  );
  const restHistory = (runs?.history ?? []).filter((r) => !liveRunIds.has(r.runId));
  const known = new Set([...restHistory.map((r) => r.runId)]);
  const ended = [...settled.values()].filter(
    (row) => !known.has(row.runId) && !liveRunIds.has(row.runId),
  );
  // Newest first, as the API orders history; a promoted run that started
  // before rows already listed takes its place among them, not the top.
  const history = [...ended, ...restHistory].sort((a, b) => b.startedAt - a.startedAt);

  function openRun(row: {
    runId: string;
    origin: string;
    sessionId?: string | null;
    running?: boolean;
  }) {
    if (row.origin === "session" && row.sessionId) {
      // Chat is the residence — a session run opens its session.
      setActiveSession(row.sessionId);
      setActiveView("chat");
      return;
    }
    showDetail(row.runId);
  }

  /** An inbox tap routes like any run row: chat for session runs, detail otherwise. */
  function openIntent(intent: ActivityIntent) {
    const liveRoot = liveRoots.find((r) => r.runId === intent.runId);
    if (liveRoot) {
      openRun({ runId: liveRoot.runId, origin: liveRoot.origin, sessionId: liveRoot.sessionId });
      return;
    }
    const known = [...(runs?.live ?? []), ...(runs?.history ?? [])].find(
      (r) => r.runId === intent.runId,
    );
    if (known) {
      openRun(known);
    } else {
      showDetail(intent.runId);
    }
  }

  const keys = useUIStore((s) => s.singleKeyShortcuts);
  // The keys bind on `keys` alone; they are PRINTED only while a mouse or
  // trackpad is present (#86, #100), like the approval card's caps. A
  // touch-only tablet past `laptop:` would otherwise read keys it cannot fire.
  const finePointer = useFinePointer();
  const printKeys = keys && finePointer;
  const INTENT_CARD = '[data-intent-card] > [role="button"]';
  /**
   * `j` / `k` move inside the focused list and `d` dismisses the focused
   * card (D36): all three act only while a card in this list holds focus,
   * and the footer prints them. After a dismiss, focus goes to the next
   * card, else the previous, else the page heading.
   */
  function onInboxKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!keys) return;
    const key = singleKey(event);
    if (key !== "j" && key !== "k" && key !== "d") return;
    const cards = [...event.currentTarget.querySelectorAll<HTMLElement>(INTENT_CARD)];
    const here = cards.findIndex((card) => card.contains(event.target as Node));
    if (here === -1) return;
    event.preventDefault();
    if (key === "d") {
      const intent = inbox[here];
      focusAfterDecision(cards[here]!, INTENT_CARD, "[data-needs-you-heading]");
      if (intent) dismiss(intent);
      return;
    }
    cards[(here + (key === "j" ? 1 : -1) + cards.length) % cards.length]?.focus();
  }

  /** Silent by rule (see `receipt`): the row leaving is the receipt. `drained`
   * still flips so the empty state's heading takes focus after the last one. */
  function dismiss(intent: ActivityIntent) {
    setDrained(inbox.length + approvals.length <= 1);
    void acknowledgeIntent(intent.id);
  }
  function dismissAll() {
    setDrained(approvals.length === 0);
    void acknowledgeAllIntents();
  }
  function decideApproval(
    key: string | null,
    drawn: ToolCall,
    approved: boolean,
    asked?: boolean,
    networkScope?: import("@schlessera/brain-ui-sdk/protocol").NetworkApprovalScope,
    google?: GoogleReadChoice | boolean,
  ): boolean {
    // The request as it stands now, never the render's copy, read as the chat's reply path reads it
    // (#5560): a press that lands after its card settled, while its answer is on its way, or after the
    // host made it another request decides nothing.
    const tool = currentApproval(root.stores.chat.getState(), key, drawn);
    if (!tool) return false;
    const toolUseId = tool.id;
    const { receipt, frame } = approvalOutcome(
      tool,
      toolUseId,
      approved,
      asked,
      networkScope,
      google,
    );
    if (!frame) return false;
    // Network approvals are host-owned (#4967): mark Sending… and wait for tool_resolution.
    if (tool.approvalNetwork || tool.approvalOrigin) {
      const chatState = root.stores.chat.getState();
      chatState.markNetworkApprovalSending(key, toolUseId, networkScope);
      if (!root.connection.send(frame)) {
        chatState.resetNetworkApprovalSending(key, toolUseId);
        return false;
      }
      pendingNetworkReceipts.current.set(toolUseId, { target: receipt.target });
      return true;
    }
    // A refused send keeps the card open and produces no decision receipt.
    if (!root.connection.send(frame)) return false;
    googleReceipt.current =
      tool.approvalKind === "google" && typeof google === "object"
        ? { toolUseId, target: receipt.target }
        : null;
    setReceipt(receipt);
    setDrained(inbox.length + approvals.length <= 1);
    resolveToolApproval(
      key,
      toolUseId,
      typeof google === "object" ? googleChoiceAllows(google.choice) : approved,
      typeof google === "object" ? google : undefined,
    );
    return true;
  }
  /**
   * The badge's one number (#684): live approvals plus open, non-FYI durable
   * decisions — the rail, the bar, the chip and the heading all print it.
   * Run notices are facts with their own count and do not join it.
   */
  const needsYouCount = decisionCount + approvals.length;
  // A receipt of your own answer is held by the toast above the empty state;
  // any other outcome (resolved elsewhere, not applied) keeps its row.
  const foreignOutcome = receiptIds.some((id) => {
    const o = outcomes[id];
    return !(o?.kind === "receipt" && o.by === "you");
  });
  const hasNeedsYou =
    needsYouCount > 0 ||
    inbox.length > 0 ||
    snoozedDecisions.length > 0 ||
    foreignOutcome ||
    hygiene.read.review.status !== "idle";
  const runningCount = liveRoots.length + restLive.length;
  const lens: ActionsLens =
    picked ?? (hasNeedsYou || drained ? "needs-you" : runningCount > 0 ? "running" : "done");

  // A receipt lasts until the next disposition elsewhere, or leaving the lens.
  // Only the reader leaving the lens counts: an automatic lens change (the
  // last decision just went) must not swallow the receipt it produced.
  function pickLens(next: ActionsLens) {
    if (next !== lens) clearReceipts();
    setLens(next);
  }
  useEffect(
    () => () => {
      clearReceipts();
    },
    [clearReceipts],
  );

  /**
   * Focus follows CONFIRMATION, not the tap (D37 §6): the next card, else the
   * previous, else the empty state's heading. A refusal moves focus to the
   * card's own alert instead, so the reader hears why nothing changed.
   */
  useEffect(() => {
    const id = awaitingFocus.current;
    if (!id) return;
    const outcome = outcomes[id];
    if (!outcome) return;
    awaitingFocus.current = null;
    // The pane the answer was given in: its detail, or the list.
    const pane = id === detailActionId ? "[data-decision-detail]" : "[data-decision-list]";
    if (outcome.kind === "not-applied" || outcome.kind === "not-received") {
      document
        .querySelector<HTMLElement>(
          `${pane} [data-decision-id="${CSS.escape(id)}"] [data-decision-alert]`,
        )
        ?.focus();
      return;
    }
    if (outcome.kind === "receipt" && outcome.by === "you" && outcome.text) {
      setReceipt({
        text: outcome.text.split(" · ")[0]!,
        target:
          outcome.text.split(" · ").slice(1).join(" · ") ||
          (inboxItems[id] as InboxActionItem | undefined)?.payload.title ||
          "",
        effect:
          outcome.status === "resolved"
            ? "inbox_resolve"
            : outcome.status === "snoozed"
              ? "inbox_snooze"
              : "dismiss",
      });
    }
    if (id === detailActionId) {
      // Decided from its detail: the detail now says what happened.
      // Keep the lens on what was just answered, and focus what the detail
      // now shows: its outcome, or the card itself when it is still open
      // (snoozed decisions can still be answered).
      setDrained(true);
      requestAnimationFrame(() =>
        (
          document.querySelector<HTMLElement>("[data-decision-detail-status]") ??
          document.querySelector<HTMLElement>("[data-decision-detail] [data-decision-card]")
        )?.focus(),
      );
      return;
    }
    const list = document.querySelector("[data-decision-list]");
    const row = list?.querySelector(`[data-decision-receipt="${CSS.escape(id)}"]`);
    const cards = list ? [...list.querySelectorAll<HTMLElement>(DECISION_CARD)] : [];
    const after = row
      ? cards.find((c) => row.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)
      : undefined;
    const before = row
      ? [...cards]
          .reverse()
          .find((c) => row.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_PRECEDING)
      : undefined;
    // No card left: the receipt row itself (the last one was snoozed into
    // Later), else the empty state's heading.
    const target = after ?? before ?? cards[0] ?? (row as HTMLElement | null | undefined);
    if (target) target.focus();
    else setDrained(true);
  }, [outcomes, inboxItems, detailActionId]);

  // A queue item that left the stream cannot stay selected: below `laptop:`
  // its empty pane would hide the Queue with no way back.
  useEffect(() => {
    if (queueReceiptId && !inboxItems[queueReceiptId]) setQueueReceiptId(null);
  }, [queueReceiptId, inboxItems]);

  function onDecided(itemId: string) {
    awaitingFocus.current = itemId;
    setDrained(false);
  }
  function openQueue(focusId: string | null) {
    setQueueFocus(focusId);
    setQueueReceiptId(null);
    // Below `laptop:` a selected detail hides the list column the Queue
    // replaces; release it so the Queue is what shows.
    setDetailActionId(null);
    setQueueOpen(true);
  }
  function closeQueue() {
    setQueueOpen(false);
    setQueueFocus(null);
  }
  function openAction(id: string) {
    setDetailActionId(id);
    setQueueReceiptId(null);
    showDetail(null);
  }
  function closeAction() {
    const id = detailActionId;
    setDetailActionId(null);
    // The list's card, open or snoozed in Later; never the closing detail's.
    if (id)
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            `[aria-label="Actions queue"] [data-decision-id="${CSS.escape(id)}"]`,
          )
          ?.focus(),
      );
  }
  /** A blocked Queue row's link: back to the decision it waits on, focused. */
  function queueToAction(id: string) {
    closeQueue();
    setLens("needs-you");
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(
        `[data-decision-list] [data-decision-id="${CSS.escape(id)}"]`,
      );
      if (card) card.focus();
      else openAction(id);
    });
  }
  function openQueueItem(item: InboxQueueItem) {
    setDetailActionId(null);
    if (item.runId) {
      setQueueReceiptId(null);
      showDetail(item.runId);
    } else {
      showDetail(null);
      setQueueReceiptId(item.id);
    }
  }
  /** j / k across durable cards, full and compact alike (D36). */
  function onDecisionKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!keys) return;
    const key = singleKey(event);
    if (key !== "j" && key !== "k") return;
    const cards = [...event.currentTarget.querySelectorAll<HTMLElement>(DECISION_CARD)];
    const here = cards.findIndex((card) => card.contains(event.target as Node));
    if (here === -1) return;
    event.preventDefault();
    cards[(here + (key === "j" ? 1 : -1) + cards.length) % cards.length]?.focus();
  }
  const openDetail = detailRunId !== null || detailActionId !== null || queueReceiptId !== null;

  // Pressing Actions while it is shown (D52 N3). Every column it draws goes
  // to its top: the list, the detail, and the evidence rail. Nothing closes.
  // From `laptop:` focus goes to the selected row in the list; below it, an
  // open detail stays open and its heading takes focus. Otherwise, and when
  // the selection is not in the list, the list's heading does.
  const pageRef = useRef<HTMLDivElement>(null);
  useDestinationPress("activity", ({ keyboard }) => {
    const page = pageRef.current;
    if (!page) return;
    scrollToStart(page);
    const el = (sel: string) => page.querySelector<HTMLElement>(sel);
    // Every match, so a copy that is not drawn (a closed Later) is skipped.
    const all = (sel: string) => [...page.querySelectorAll<HTMLElement>(sel)];
    const list = '[aria-label="Actions queue"]';
    const heading = el(`${list} [data-destination-heading]`);
    if (window.matchMedia("(min-width: 900px)").matches) {
      focusFirst(
        [
          ...all(`${list} [aria-current="true"]`),
          // Open decisions and snoozed ones in Later alike.
          ...(detailActionId
            ? all(`${list} [data-decision-id="${CSS.escape(detailActionId)}"]`)
            : []),
          ...(queueReceiptId
            ? all(`${list} [data-queue-row="${CSS.escape(queueReceiptId)}"] [role="button"]`)
            : []),
          // A Queue item with a run opens that run, so its row is found by it.
          ...(detailRunId
            ? Object.values(inboxItems)
                .filter((item) => item.queue === "queue" && item.runId === detailRunId)
                .flatMap((item) =>
                  all(`${list} [data-queue-row="${CSS.escape(item.id)}"] [role="button"]`),
                )
            : []),
          heading,
        ],
        keyboard,
      );
    } else {
      focusFirst(
        [openDetail ? el("[data-actions-detail] [data-destination-heading]") : null, heading],
        keyboard,
      );
    }
  });
  useEffect(() => {
    if (
      !detailActionId ||
      !inboxItems[detailActionId] ||
      inboxItems[detailActionId]?.queue !== "actions" ||
      !(inboxItems[detailActionId] as InboxActionItem).hygiene
    )
      return;
    if (
      hygiene.read.review.status === "paused" &&
      hygiene.read.review.pauseReason?.retiredActionId === detailActionId
    ) {
      setDetailActionId(null);
      return;
    }
    const next = hygiene.read.review.pendingActionId;
    // REST can name the replacement before its inbox delta. Keep the current
    // detail until the replacement exists, rather than opening a missing item.
    if (next && next !== detailActionId && inboxItems[next]?.queue === "actions")
      setDetailActionId(next);
    else if (hygiene.read.review.status === "complete") setDetailActionId(null);
  }, [
    hygiene.read.review.pendingActionId,
    hygiene.read.review.status,
    hygiene.read.review.pauseReason,
    detailActionId,
    inboxItems,
  ]);
  // Keyed on whether the open detail is a hygiene item, not on the whole
  // inbox: a detail whose item arrives after it opened still gets focus, and
  // an unrelated inbox change never takes it again (#5265).
  const detailIsHygiene =
    !!detailActionId && !!(inboxItems[detailActionId] as InboxActionItem | undefined)?.hygiene;
  useEffect(() => {
    if (detailIsHygiene)
      requestAnimationFrame(() => {
        if (
          !document.activeElement ||
          !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)
        )
          pageRef.current
            ?.querySelector<HTMLElement>("[data-hygiene-detail] [data-hygiene-title]")
            ?.focus();
      });
  }, [detailActionId, detailIsHygiene]);
  useEffect(() => {
    if (hygiene.resumeFocus <= handledResumeFocus.current) return;
    const id = hygiene.read.review.pendingActionId;
    if (!id || inboxItems[id]?.queue !== "actions") return;
    handledResumeFocus.current = hygiene.resumeFocus;
    if (hygieneDesktop && !isEditableTarget(document.activeElement)) setDetailActionId(id);
  }, [hygiene.resumeFocus, hygiene.read.review.pendingActionId, hygieneDesktop, inboxItems]);
  const queueReceiptItem = queueReceiptId ? inboxItems[queueReceiptId] : undefined;
  const detailAction = detailActionId ? inboxItems[detailActionId] : undefined;
  const nextBack = snoozedDecisions.reduce<number | null>(
    (min, d) =>
      d.waitUntil !== undefined && (min === null || d.waitUntil < min) ? d.waitUntil : min,
    null,
  );

  return (
    <div ref={pageRef} className="flex h-full min-h-0 flex-1 flex-col laptop:flex-row">
      {/* Hosted here like GraphPage does: the chat page (the usual host) is
          hidden while this view is active, so the staleness deep-link below
          needs its own panel mount. */}
      <SettingsPanel open={settingsPanelOpen} onClose={() => setSettingsPanelOpen(false)} />
      {/* The list column. Below `laptop:` it is the whole page and an open
          detail replaces it; from `laptop:` it is 360px beside the detail. */}
      <section
        aria-label="Actions queue"
        className={cn(
          "@container/activity min-h-0 flex-col overflow-y-auto laptop:flex laptop:w-[360px] laptop:flex-none laptop:border-r laptop:border-border-subtle",
          openDetail ? "hidden" : "flex flex-1",
        )}
      >
        {queueOpen ? (
          <QueueView
            focusId={queueFocus}
            onBack={closeQueue}
            onOpenAction={queueToAction}
            onOpenItem={openQueueItem}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-3">
              <ActivityIcon className="h-4 w-4 text-muted-foreground" />
              <h1
                className="text-sm font-medium outline-none"
                tabIndex={-1}
                data-activity-heading=""
                data-destination-heading=""
              >
                Actions
              </h1>
              {pricingStale && (
                <span className="order-last flex basis-full @[480px]/activity:order-none @[480px]/activity:ml-auto @[480px]/activity:basis-auto">
                  <Button
                    tone="suggest"
                    size="sm"
                    icon="attention"
                    label="Pricing stale"
                    ariaLabel="Pricing refresh is failing — costs may use stale rates. Open Settings"
                    block={false}
                    reach
                    onClick={() => openSettings("models")}
                  />
                </span>
              )}
              <div
                className={cn(
                  "flex items-center gap-2",
                  pricingStale ? "ml-auto @[480px]/activity:ml-0" : "ml-auto",
                )}
              >
                <PushToggle />
              </div>
              {inboxSupported && (
                <TextButton
                  tone="meta"
                  label={`Queue · ${queueCounts.total} ▸`}
                  ariaLabel={`Open the queue, ${queueCounts.total} items`}
                  onClick={() => openQueue(null)}
                />
              )}
              <IconButton size="sm" name="Refresh" glyph={<RefreshCw />} onClick={refresh} />
            </div>

            <div className="mx-auto w-full max-w-3xl space-y-6 p-4 laptop:max-w-none">
              {error && (
                <p className="text-xs text-destructive">Could not load activity: {error}</p>
              )}

              <FilterRow
                items={[
                  { label: `needs you ${needsYouCount}`, onClick: () => pickLens("needs-you") },
                  { label: `running ${runningCount}`, onClick: () => pickLens("running") },
                  {
                    label: `done ${history.length + actions.filter((a) => a.hygiene?.outcome?.status === "fixed" || a.hygiene?.outcome?.status === "not_detected").length}`,
                    onClick: () => pickLens("done"),
                  },
                ]}
                active={lens === "needs-you" ? 0 : lens === "running" ? 1 : 2}
              />

              {inboxSupported && !inboxOnline && (
                <p
                  role="status"
                  className="rounded-md border border-border-subtle px-3 py-2 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
                  data-inbox-offline=""
                >
                  Reconnecting · showing state as of{" "}
                  {inboxAsOf ? formatWhen(inboxAsOf) : "the last connection"}
                </p>
              )}

              {lens === "needs-you" && (
                <section aria-labelledby="needs-you-heading">
                  <HygieneReviewStrip
                    controller={hygiene}
                    showEnd={!hygieneDesktop}
                    showBlocker={!hygieneDesktop}
                    onOpen={() => {
                      if (hygiene.action) openAction(hygiene.action.id);
                    }}
                  />
                  {hygiene.action && ["active", "paused"].includes(hygiene.read.review.status) ? (
                    <div className="my-3">
                      <HygieneFinding
                        key={hygiene.action.id}
                        item={hygiene.action}
                        controller={hygiene}
                        compact={hygieneDesktop}
                        onOpen={() => openAction(hygiene.action!.id)}
                      />
                    </div>
                  ) : null}
                  <div className="mb-2 flex items-center gap-2">
                    <h2
                      id="needs-you-heading"
                      className="text-xs font-medium uppercase tracking-wide text-muted-foreground outline-none"
                      tabIndex={-1}
                      data-needs-you-heading=""
                    >
                      Needs you
                    </h2>
                    <span
                      className="font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
                      data-needs-you-count=""
                    >
                      {decisionCount >= 50
                        ? `${needsYouCount} · ${decisionCount} of 60`
                        : needsYouCount}
                    </span>
                  </div>
                  {!hasNeedsYou ? (
                    <div className="flex flex-col gap-3">
                      {receipt && (
                        <InlineToast
                          text={receipt.text}
                          target={receipt.target}
                          effect={receipt.effect}
                          tone="teal"
                          undoLabel=""
                        />
                      )}
                      {/* A drained section becomes the empty state, and its heading
                      takes focus after the last decision (D37) — never the
                      document top. */}
                      <EmptyState variant="caught_up" meta="" focusTitle={drained} />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {receipt && receiptIds.length > 0 && (
                        <InlineToast
                          text={receipt.text}
                          target={receipt.target}
                          effect={receipt.effect}
                          tone="teal"
                          undoLabel=""
                        />
                      )}
                      {approvals.length > 0 && (
                        <div className="space-y-2">
                          {approvals.map(({ key, tool }) => (
                            <ApprovalCard
                              key={tool.id}
                              tool={tool}
                              origin={key ? `session ${key.slice(0, 8)}` : "this conversation"}
                              tainted={key !== null && key === activeSessionId && activeTainted}
                              keys={keys}
                              onDecide={(approved, always, networkScope, google) =>
                                decideApproval(key, tool, approved, always, networkScope, google)
                              }
                            />
                          ))}
                        </div>
                      )}
                      {(stable.order.length > 0 || stable.fresh > 0) && (
                        <div
                          className="flex flex-col gap-2"
                          data-decision-list=""
                          onKeyDown={onDecisionKeyDown}
                        >
                          {stable.fresh > 0 && (
                            <div data-decision-fresh="">
                              <Button
                                tone="quiet"
                                size="sm"
                                center
                                label={`${stable.fresh} new · show`}
                                reach
                                onClick={stable.show}
                              />
                            </div>
                          )}
                          {stable.order.map((id, i) => {
                            const item = inboxItems[id];
                            if (!item || item.queue !== "actions") {
                              return outcomes[id] ? (
                                <div
                                  key={id}
                                  data-decision-receipt={id}
                                  className="rounded-[12px] border border-border-subtle px-3 py-2 text-xs text-muted-foreground"
                                  role="status"
                                >
                                  No longer listed
                                </div>
                              ) : null;
                            }
                            const prev = i > 0 ? inboxItems[stable.order[i - 1]!] : undefined;
                            const header = !prev || prev.threadId !== item.threadId;
                            const count = openDecisions.filter(
                              (d) => d.threadId === item.threadId,
                            ).length;
                            const outcome = outcomes[id];
                            const rank = rankOf.get(id) ?? 0;
                            return (
                              <div key={id} className="flex flex-col gap-2">
                                {header && (
                                  <ThreadHeader
                                    thread={inboxThreads[item.threadId]}
                                    count={count}
                                  />
                                )}
                                {item.status === "pending" ? (
                                  <DecisionCard
                                    item={item}
                                    context={decisionContext(item, rank > FULL_CARDS)}
                                    keys={keys}
                                    onDetails={() => openAction(id)}
                                    onQueue={(q) => openQueue(q)}
                                    onDecided={onDecided}
                                  />
                                ) : outcome ? (
                                  <OutcomeRow
                                    item={item}
                                    outcome={outcome}
                                    onQueue={() => openQueue(null)}
                                  />
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {inbox.length > 0 && (
                        <section aria-labelledby="notices-heading" className="flex flex-col gap-2">
                          <div className="flex items-center">
                            <h3
                              id="notices-heading"
                              className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                            >
                              Notices · {inbox.length}
                            </h3>
                            <TextButton
                              tone="meta"
                              label="Dismiss all"
                              style={{ marginLeft: "auto" }}
                              onClick={dismissAll}
                            />
                          </div>
                          <div className="space-y-2" onKeyDown={onInboxKeyDown}>
                            {inbox.map((intent) => (
                              <div key={intent.id} data-intent-card="">
                                <IntentCard
                                  intent={intent}
                                  when={formatRelativeTime(intent.createdAt)}
                                  keyHint={printKeys}
                                  onOpen={() => {
                                    void acknowledgeIntent(intent.id);
                                    openIntent(intent);
                                  }}
                                  onDismiss={() => dismiss(intent)}
                                />
                              </div>
                            ))}
                          </div>
                        </section>
                      )}
                      {snoozedDecisions.length > 0 && (
                        <div data-later-section="">
                          <Disclosure
                            label={`Later · ${snoozedDecisions.length}${nextBack !== null ? ` · next back ${formatWhen(nextBack)}` : ""}`}
                          >
                            <div className="flex flex-col gap-2" onKeyDown={onDecisionKeyDown}>
                              {snoozedDecisions.map((item) => (
                                <DecisionCard
                                  key={item.id}
                                  item={item}
                                  context={decisionContext(item, false)}
                                  keys={keys}
                                  onDetails={() => openAction(item.id)}
                                  onQueue={(q) => openQueue(q)}
                                  onDecided={onDecided}
                                />
                              ))}
                            </div>
                          </Disclosure>
                        </div>
                      )}
                      {printKeys &&
                        (stable.order.length > 0 || inbox.length > 0 || approvals.length > 0) && (
                          <p className="mt-1.5 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/70 laptop:hidden">
                            {stable.order.length > 0
                              ? "j / k move · a approve · d dismiss · s later · ⏎ details"
                              : `j / k move · d dismiss · ⏎ open${approvals.length > 0 ? " · a allow" : ""}`}
                          </p>
                        )}
                    </div>
                  )}
                </section>
              )}

              {(lens === "running" || lens === "done") &&
                Object.values({
                  ...Object.fromEntries(
                    (runs?.lifecycles ?? []).map((item) => [item.turnId, item]),
                  ),
                  ...streamedLifecycles,
                })
                  .filter(
                    (item) =>
                      !item.backendRunId &&
                      (lens === "running" ? item.endedAt === null : item.endedAt !== null),
                  )
                  .map((item) => (
                    <section key={item.turnId} aria-label="Turn lifecycle">
                      <TurnTiming lifecycle={item} />
                    </section>
                  ))}
              {lens === "running" && (
                <section>
                  <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Running now
                  </h2>
                  {liveRoots.length === 0 && restLive.length === 0 ? (
                    <p className="text-xs text-muted-foreground/70">Nothing is running.</p>
                  ) : (
                    <div className="space-y-1">
                      {liveRoots.map((span) => (
                        <LiveRow
                          key={span.runId}
                          span={span}
                          selected={span.runId === detailRunId}
                          onOpen={openRun}
                        />
                      ))}
                      {restLive.map((run) => (
                        <RunRow
                          key={run.runId}
                          run={run}
                          selected={run.runId === detailRunId}
                          onOpen={openRun}
                        />
                      ))}
                    </div>
                  )}
                  {inboxSupported && (
                    <div className="mt-3 [&>.bk-row]:min-h-11" data-running-queue="">
                      <ListRow
                        variant="card"
                        mono
                        chevron
                        title={`Queue: ${queueCounts.ready} ready · ${queueCounts.blocked} blocked · ${queueCounts.failed} failed`}
                        name={`Queue: ${queueCounts.ready} ready · ${queueCounts.blocked} blocked · ${queueCounts.failed} failed`}
                        onClick={() => openQueue(null)}
                      />
                    </div>
                  )}
                </section>
              )}
              {lens === "running" && <ApifyActivity only="unresolved" />}

              {lens === "done" && (
                <>
                  {actions
                    .filter(
                      (a) =>
                        a.hygiene?.outcome?.status === "fixed" ||
                        a.hygiene?.outcome?.status === "not_detected",
                    )
                    .map((a) => (
                      <div
                        key={a.id}
                        role="status"
                        className="rounded-[10px] border border-[var(--bk-teal-ink)] p-3 text-xs"
                        data-hygiene-fixed=""
                      >
                        {a.hygiene?.finding.category === "managed-worktree"
                          ? "No longer needs review"
                          : `Fixed · re-checked · Finding no longer detected in ${a.payload.detail}`}
                      </div>
                    ))}
                  {notes.length > 0 && (
                    <section aria-labelledby="notes-heading" className="flex flex-col gap-2">
                      <h2
                        id="notes-heading"
                        className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
                      >
                        Notes · {notes.length}
                      </h2>
                      {notes.map((note) => (
                        <NoteCard key={note.id} item={note} />
                      ))}
                    </section>
                  )}
                  {rollups && <RollupCards rollups={rollups} />}
                  <ApifyActivity only="today" />
                  <section>
                    <h2
                      className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground outline-none"
                      tabIndex={-1}
                      data-history-heading=""
                    >
                      History
                    </h2>
                    {history.length === 0 ? (
                      <p className="text-xs text-muted-foreground/70">No recorded runs yet.</p>
                    ) : (
                      <div className="space-y-1">
                        {history.map((run) => (
                          <RunRow
                            key={run.runId}
                            run={run}
                            selected={run.runId === detailRunId}
                            onOpen={openRun}
                            onReport={(row) =>
                              setReport({ runId: row.runId, run: row, from: "row" })
                            }
                          />
                        ))}
                      </div>
                    )}
                  </section>
                </>
              )}
            </div>
            {/* The column's footer (D4): the printed keys, pinned under the list
            from `laptop:`. Only while the keys can fire — they act inside the
            inbox list — so a lens without cards advertises nothing, and
            only with a fine pointer (#100). */}
            {printKeys && lens === "needs-you" && inbox.length > 0 && (
              <p className="sticky bottom-0 mt-auto hidden border-t border-border-subtle bg-background px-4 py-2 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground/70 laptop:block">
                j / k move · d dismiss
              </p>
            )}
          </>
        )}
      </section>

      {/* The detail pane. Below `laptop:` it shows only with a selection and
          takes the whole page; from `laptop:` it is always there, holding the
          selected run or the prompt to pick one. */}
      <div
        className={cn(
          "min-h-0 min-w-0 flex-1 flex-col",
          openDetail ? "flex" : "hidden laptop:flex",
        )}
        data-actions-detail=""
      >
        {detailRunId ? (
          <RunDetail
            runId={detailRunId}
            onBack={() => showDetail(null)}
            embedded
            onReport={setReport}
          />
        ) : detailActionId && detailAction?.queue === "actions" && detailAction.hygiene ? (
          <div data-hygiene-detail="" className="overflow-y-auto p-4">
            <TextButton label="Back to Actions" onClick={closeAction} />
            <HygieneFinding key={detailAction.id} item={detailAction} controller={hygiene} />
          </div>
        ) : detailActionId ? (
          <DecisionDetail
            item={detailAction?.queue === "actions" ? detailAction : undefined}
            context={
              detailAction?.queue === "actions" ? decisionContext(detailAction, false) : null
            }
            why={
              detailAction?.queue === "actions"
                ? priorityTerms(inboxThreads[detailAction.threadId], detailAction, now)
                : ""
            }
            onBack={closeAction}
            onQueue={(q) => openQueue(q)}
            onDecided={onDecided}
          />
        ) : hygieneDesktop && ["complete", "blocked"].includes(hygiene.read.review.status) ? (
          <div className="max-w-2xl overflow-y-auto p-4">
            <HygieneReviewStrip
              controller={hygiene}
              showStart={false}
              onOpen={() => {
                if (hygiene.action) openAction(hygiene.action.id);
              }}
            />
          </div>
        ) : queueReceiptItem?.queue === "queue" ? (
          <QueueItemReceipt item={queueReceiptItem} onBack={() => setQueueReceiptId(null)} />
        ) : (
          <div className="flex h-full items-center justify-center overflow-y-auto p-4">
            <EmptyState
              variant="quiet"
              title="Pick a run"
              body="Its trace, attempts and what it was holding show here."
              meta=""
              minHeight={0}
            />
          </div>
        )}
      </div>

      {report && (
        <ActivityReportSheet request={report} server={software} onClose={() => setReport(null)} />
      )}

      {/* The evidence rail, `wide:` only: the run's trace as a record, and
          the receipt for the last decision made on this page. */}
      {detailRunId && (
        <aside
          aria-label="Run evidence"
          className="hidden min-h-0 w-[300px] shrink-0 flex-col gap-4 overflow-y-auto border-l border-border-subtle bg-surface p-4 wide:flex"
        >
          <div className="flex flex-col gap-2">
            <Label text="Trace" icon="steps" meta="this run" />
            <RunTraceSteps runId={detailRunId} />
          </div>
          {receipt && (
            <div className="flex flex-col gap-2">
              <Label text="Last decision" icon="resolved" />
              <InlineToast
                text={receipt.text}
                target={receipt.target}
                effect={receipt.effect}
                tone="teal"
                undoLabel=""
              />
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

/** How many watched-and-ended runs wait for a REST refresh at most. */
const MAX_PROMOTED = 50;

/** A run this page watched end, as a history row until the next REST refresh. */
function settledSummary(
  root: ActivitySpan,
  rest: ActivityRunSummary | undefined,
): ActivityRunSummary {
  const endedAt = root.endedAt ?? null;
  return {
    ...(rest ?? {
      name: root.name,
      sessionId: root.sessionId ?? null,
      jobName: root.jobName ?? null,
      costUsd: null,
      failureReason: null,
      detailPruned: false,
    }),
    runId: root.runId,
    origin: root.origin,
    startedAt: rest?.startedAt ?? root.startedAt,
    endedAt,
    outcome: root.outcome ?? null,
    running: false,
    durationMs: endedAt !== null ? endedAt - root.startedAt : null,
    failureReason: rest?.failureReason ?? root.outcomeReason ?? null,
  };
}
