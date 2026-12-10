import { GoogleAllowancesPanel } from "./google-allowances.js";
import type {
  SafetyFuturePrepared,
  SafetyHistoryProjection,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  Button,
  ChatPolicyPanel,
  ChatProfileGroup,
  PolicyDisc,
  TextButton,
  chatPolicyTitle,
  type ChatPolicyState,
  type ChatProfileFacts,
} from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";
import type { SafetyState } from "../../stores/safety-state.js";
import { safetyEvidence, type SafetyEvidence } from "../../lib/safety-evidence.js";
import { createSafetyReviewer, type SafetyReviewProgress } from "../../lib/safety-reviewer.js";
import { RESTRICTION_EFFECTS } from "../files/untrusted-marks.js";
import { turnToolIndex } from "./turn-tool-index.js";

/**
 * The chat policy disc and panel (D59). The disc prints the chat's policy
 * state at every width; the panel is the one place its inputs are reviewed.
 * Every review goes through `createSafetyReviewer`, one input at a time:
 * there is no bulk accept (session-safety-reviews.md).
 */

const formatAuthority = ({ host, port }: { host: string; port: number }) =>
  `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;

const SOURCES: Record<SafetyEvidence["occurrence"]["source"], string> = {
  web_fetch: "Web fetch",
  web_search: "Web search",
  staged_share: "Shared input",
  chat_attachment: "Chat attachment",
  workspace_read: "Workspace read",
  mcp_document: "External tool input",
  user_marked: "Marked untrusted",
  fetching_command: "Fetching command",
  unclassified_command: "Unclassified command",
  compute_output: "Compute output",
  apify_result: "Apify result",
  github_result: "GitHub result",
  google_result: "Gmail content",
  egress_connection: "Network input",
  legacy_unknown: "Input with an unknown source",
};

/** An input waiting for review: delivered, not accepted, not trusted at admission. */
export function unresolvedInput(entry: SafetyEvidence) {
  return (
    entry.exposure !== "not_delivered" && !entry.decision && !entry.occurrence.admission?.trusted
  );
}

/** Why the host reports an input's tool as unknown (#4513): it saw several
 * names under its tool-use ID, or could not check every ID of the turn. */
function unknownAttribution(
  flags: readonly { bindingId: string; toolUseIds: readonly string[] | null }[] | undefined,
  entry: SafetyEvidence,
): "id" | "turn" | undefined {
  const id = entry.occurrence.entry?.toolUseId;
  if (!id) return undefined;
  const flag = flags?.find((f) => f.bindingId === entry.occurrence.bindingId);
  return !flag
    ? undefined
    : flag.toolUseIds === null
      ? "turn"
      : flag.toolUseIds.includes(id)
        ? "id"
        : undefined;
}

/**
 * What a restricted chat does (D59 P2), as the host enforces it: recognised
 * outward actions ask first (`prepareOutwardPlan`,
 * `packages/host-runtime/src/server/outward-policy.ts`; a voice turn refuses them,
 * and an opaque script is not one), protected changes
 * are journaled, and the egress proxy admits the untrusted allow-list, hosts
 * this chat already contacted, a source the owner allows sending to while
 * restricted, a connection the owner approves on its Network card, and a host
 * named by a read the extraction check approved, plus the host's inference
 * and provider relays, which never taint (`prepareTurnEgress`,
 * `packages/ui-server/src/brain/turn-egress.ts`).
 */
const CHAT_RESTRICTION_EFFECTS = [
  "Recognised outward actions (visible git pushes, GitHub writes, outward tools, and curl or wget sends) ask you first, even ones your policy allows; in a voice turn they are refused. An opaque script is not recognised as one.",
  RESTRICTION_EFFECTS[1],
  "On turns that run through the egress proxy, web access is limited to the untrusted allow-list, sites this chat already contacted, sources you allow sending to while restricted, connections you approve when asked, hosts named by a read the extraction check approved, and the host's own model-provider relays. Your other web rules still apply.",
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

interface ChatPolicyFacts {
  state: ChatPolicyState;
  /** Inputs waiting for review, from the host's projection (0 when unknown). */
  count: number;
  /** P1: the most important reason, in words. */
  reason: string;
  /** The projection says the chat is restricted (P2 is drawn). */
  restricted: boolean;
  /** S5's Refresh: the read failed for a reason a fresh read can fix. */
  canRefresh: boolean;
  /** A new chat is the way to a separate history. */
  newChatGuidance: boolean;
}

/**
 * S1–S5 from the safety store, with the conditions the transcript's safety
 * summary used: only a complete, healthy, current read with nothing
 * unresolved or pending is normal, and an unknown never becomes normal.
 */
export function deriveChatPolicy(input: {
  allowed: boolean;
  status: SafetyState["status"];
  reason: string | null;
  normal: boolean;
  projection: SafetyHistoryProjection | null;
  openExposure: boolean;
}): ChatPolicyFacts {
  const p = input.allowed ? input.projection : null;
  const count = p?.unresolvedCount ?? 0;
  const restricted = p?.restriction === "restricted";
  const base = { count, restricted, canRefresh: false, newChatGuidance: false };
  if (!input.allowed || !p) {
    const canRefresh =
      input.allowed && input.status === "unavailable" && input.reason !== "disconnected";
    const reason = !input.allowed
      ? "Input safety evidence is unavailable for this chat."
      : input.status === "unavailable" && input.reason === "disconnected"
        ? "Input history will refresh on reconnect."
        : input.status === "unavailable"
          ? "Input safety evidence is unavailable."
          : "Reading input history.";
    return { ...base, state: "unknown", reason, canRefresh };
  }
  if (input.status !== "ready") {
    return {
      ...base,
      state: "unknown",
      canRefresh: input.status === "unavailable" && input.reason !== "disconnected",
      reason:
        input.reason === "disconnected"
          ? `Disconnected · last read · ${plural(count, "unresolved input")}. It will refresh on reconnect.`
          : `Evidence unavailable · last read · ${plural(count, "unresolved input")}.`,
    };
  }
  const partial = p.coverage.epochs.filter((epoch) => epoch.status !== "complete");
  const gap = partial.some(
    (epoch) => epoch.endSequence !== null || epoch.reason !== "missing_detector_acknowledgement",
  );
  const waiting = partial.some(
    (epoch) => epoch.endSequence === null && epoch.reason === "missing_detector_acknowledgement",
  );
  // A failed recorder is the cause of the gap it leaves, so it is the reason shown.
  if (p.reasons.includes("recording_failed"))
    return {
      ...base,
      state: "restricted",
      newChatGuidance: true,
      reason: "Recording is unavailable. Restrictions remain in effect.",
    };
  if (p.coverage.state !== "complete") {
    return gap
      ? {
          ...base,
          state: "restricted",
          newChatGuidance: true,
          reason:
            "Earlier inputs were not fully recorded. Accepting known inputs cannot restore normal policy.",
        }
      : // A recorder that has not acknowledged yet can still start: wait, do not leave.
        waiting
        ? {
            ...base,
            state: "recording",
            reason:
              "Waiting for the host to confirm input recording. This chat stays restricted while it starts.",
          }
        : {
            ...base,
            state: "restricted",
            newChatGuidance: true,
            reason: "The host cannot confirm complete input history. This chat stays restricted.",
          };
  }
  if (p.reasons.includes("capacity"))
    return {
      ...base,
      state: "restricted",
      newChatGuidance: true,
      reason:
        "This chat's input history is too large to track completely. Restrictions remain in effect.",
    };
  // Recording is transient; a restriction that accepting cannot lift outranks it.
  if (p.pendingCount > 0 || input.openExposure)
    return {
      ...base,
      state: "recording",
      reason:
        input.openExposure && !p.pendingCount
          ? p.restriction === "restricted"
            ? "Input is still arriving. This chat stays restricted until delivery is finalized."
            : "Input from a trusted source is still arriving. It is recorded when delivery finishes."
          : "Input is being recorded; new actions remain restricted.",
    };
  if (count > 0)
    return {
      ...base,
      state: "review",
      reason: `${count === 1 ? "One input is" : `${count} inputs are`} waiting for review.`,
    };
  if (input.normal && p.restriction === "normal")
    return {
      ...base,
      state: "normal",
      reason: "Every input in this chat is accepted, trusted or refused.",
    };
  return { ...base, state: "restricted", reason: "The host reports this chat as restricted." };
}

/** The controller the disc, the panel and the step marks share. */
interface ChatPolicyPanelController {
  open: boolean;
  /** Occurrences to focus on open: a step mark's inputs. */
  target: readonly string[] | null;
  openAt(target?: readonly string[]): void;
  close(): void;
}

const ChatPolicyContext = createContext<ChatPolicyPanelController | null>(null);
export const ChatPolicyProvider = ChatPolicyContext.Provider;
/** Null outside Chat: a step mark there opens nothing. */
export function useChatPolicyPanel() {
  return useContext(ChatPolicyContext);
}

export function useChatPolicyController(): ChatPolicyPanelController {
  const [state, setState] = useState<{ open: boolean; target: readonly string[] | null }>({
    open: false,
    target: null,
  });
  const openAt = useCallback(
    (target?: readonly string[]) =>
      setState({ open: true, target: target?.length ? [...target] : null }),
    [],
  );
  // A no-op when already closed: the same state keeps the controller stable.
  const close = useCallback(
    () => setState((s) => (s.open || s.target ? { open: false, target: null } : s)),
    [],
  );
  return useMemo(() => ({ ...state, openAt, close }), [state, openAt, close]);
}

/** The chat's profile facts, published by the composer's one `useSessionProfile` (D59 P5). */
export interface ChatProfileSlot {
  chat: ChatProfileFacts;
  refresh(): void;
}
const ProfileSlotContext = createContext<{
  value: ChatProfileSlot | null;
  publish(value: ChatProfileSlot | null): void;
} | null>(null);
export const ChatProfileSlotProvider = ProfileSlotContext.Provider;
export function useChatProfileSlot() {
  return useContext(ProfileSlotContext);
}

/** The store-derived facts, retained through a refresh within one history scope. */
function useChatPolicyFacts() {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    sessionId = useChatStore((s) => s.activeSessionId),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const scope = `${sessionId}\0${root.authLock.epoch()}\0${state.historyScopeKey}`;
  const allowed =
    auth === "active" &&
    state.supported &&
    (state.status !== "unavailable" || state.reason === "disconnected");
  // A refresh clears records and projection until its first page: keep the
  // last read for this scope, read-only, so rows and marks do not flicker.
  type RetainedPolicy = {
    scope: string;
    entries: SafetyEvidence[];
    projection: SafetyHistoryProjection | null;
    complete: boolean;
  };
  const live = useMemo(() => [...safetyEvidence(state.records).values()], [state.records]);
  const computeRetained = (prev: RetainedPolicy): RetainedPolicy => {
    if (!allowed) {
      if (
        prev.scope === scope &&
        prev.entries.length === 0 &&
        prev.projection === null &&
        !prev.complete
      ) {
        return prev;
      }
      return { scope, entries: [], projection: null, complete: false };
    }
    const base: RetainedPolicy =
      prev.scope !== scope ? { scope, entries: [], projection: null, complete: false } : prev;
    // Once a complete read is held, only another complete read replaces it: a
    // refresh's first page can hold an input without the verdict that resolved
    // it. Before then, each page is the best evidence there is.
    const nextEntries =
      state.status === "ready" ? live : !base.complete && live.length ? live : base.entries;
    const nextComplete = state.status === "ready" ? true : base.complete;
    const nextProjection = state.projection ?? base.projection;
    if (
      base === prev &&
      nextEntries === prev.entries &&
      nextComplete === prev.complete &&
      nextProjection === prev.projection
    ) {
      return prev;
    }
    return {
      scope,
      entries: nextEntries,
      projection: nextProjection,
      complete: nextComplete,
    };
  };
  const [retained, setRetained] = useState<RetainedPolicy>(() =>
    computeRetained({ scope: "", entries: [], projection: null, complete: false }),
  );
  const currentRetained = computeRetained(retained);
  if (currentRetained !== retained) {
    setRetained(currentRetained);
  }
  const entries = allowed ? currentRetained.entries : [];
  const projection = allowed ? (state.projection ?? currentRetained.projection) : null;
  // Any delivery still open is recording, including one trusted at admission,
  // which the host leaves out of the unresolved count.
  // An open exposure in an ended epoch has no delivery left to wait for; its
  // row says delivery could not be confirmed.
  const openEpochs = new Set(
    projection?.coverage.epochs
      .filter((epoch) => epoch.endSequence === null)
      .map((epoch) => epoch.id) ?? [],
  );
  const openExposure = entries.some(
    (e) => e.exposure === "open" && !e.decision && openEpochs.has(e.occurrence.epochId),
  );
  const derived = deriveChatPolicy({
    allowed,
    status: state.status,
    reason: state.reason,
    normal: state.normal,
    projection,
    openExposure,
  });
  // A failed read the owner can retry offers Refresh even though it shows no
  // evidence, as the transcript's summary did; sign-out, retirement and a
  // disconnect recover by themselves.
  // A new chat has no history to read: Refresh would send nothing.
  const canRefresh =
    auth === "active" &&
    state.supported &&
    state.status === "unavailable" &&
    !!sessionId &&
    /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) &&
    !["disconnected", "unauthorized", "retired"].includes(state.reason ?? "");
  const facts = {
    ...derived,
    canRefresh,
    reason:
      canRefresh && !allowed
        ? "Input safety evidence is unavailable. Refresh to read it again."
        : derived.reason,
  };
  return { facts, entries, projection, state, allowed, auth, scope };
}

/**
 * The open chat is restricted (#5208): the host's own taint predicate
 * (`sessionTaint`), read from the last projection this client holds, which
 * a refresh or a disconnect keeps. A card shown in it carries the banner.
 * With no projection at all, nothing is claimed.
 */
export function useActiveChatTainted(): boolean {
  return useChatPolicyFacts().facts.restricted;
}

const byObserved = (a: SafetyEvidence, b: SafetyEvidence) =>
  a.occurrence.observedAt - b.occurrence.observedAt ||
  (BigInt(a.occurrence.sequence) < BigInt(b.occurrence.sequence) ? -1 : 1);

interface ChatPolicyControlProps {
  controller: ChatPolicyPanelController;
  phone: boolean;
  onNewChat(): void;
  /** Whether the input's turn is in this transcript. */
  canShow(turnId: string): boolean;
  /** Reveal and focus the input's step, or its turn when no step is drawn. */
  onShow(turnId: string, occurrenceId: string): void;
  style?: CSSProperties;
}

const EMPTY_OUTCOMES: Readonly<Record<string, SafetyReviewProgress>> = {};

/** The disc, its panel and the one live region that announces a state change. */
export function ChatPolicyControl(p: ChatPolicyControlProps) {
  const root = useBrainUiRoot();
  const { facts, entries, projection, state, allowed, auth, scope } = useChatPolicyFacts();
  const sessionId = useChatStore((s) => s.activeSessionId);
  // Review results outlive their rows: closing the panel or a live verdict
  // unmounts a row while its review is still in flight. Keying by scope ensures
  // a settling reviewer from a previous chat never overwrites the active chat's
  // outcomes and stays visible if the owner returns to that chat (#5142).
  const [outcomes, setOutcomes] = useState<
    Readonly<Record<string, Readonly<Record<string, SafetyReviewProgress>>>>
  >({});
  if (auth !== "active" && scope in outcomes) {
    setOutcomes((current) => {
      if (!(scope in current)) return current;
      const next = { ...current };
      delete next[scope];
      return next;
    });
  }
  const outcomeMap = auth === "active" ? (outcomes[scope] ?? EMPTY_OUTCOMES) : EMPTY_OUTCOMES;
  const reportForScope = useCallback(
    (targetScope: string, id: string, value: SafetyReviewProgress | null) =>
      setOutcomes((current) => {
        const existing = current[targetScope];
        if (value && value.stage !== "review")
          return { ...current, [targetScope]: { ...existing, [id]: value } };
        if (!existing || !(id in existing)) return current;
        const nextScope = { ...existing };
        delete nextScope[id];
        if (Object.keys(nextScope).length === 0) {
          const next = { ...current };
          delete next[targetScope];
          return next;
        }
        return { ...current, [targetScope]: nextScope };
      }),
    [],
  );
  const report = useCallback(
    (id: string, value: SafetyReviewProgress | null) => reportForScope(scope, id, value),
    [reportForScope, scope],
  );
  const profile = useChatProfileSlot()?.value ?? null;
  const strict = profile?.chat.profile === "strict";
  const disc = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    initial = useRef<HTMLElement | null>(null);
  const showing = useRef(false);
  const { open, target } = p.controller;
  useEffect(() => {
    if (open) profile?.refresh();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refresh profile facts only when the policy panel opens, not on every profile object update.
  }, [open]);
  useEffect(() => {
    if (auth !== "active") p.controller.close();
  }, [auth, p.controller]);

  // One polite announcement per settled state: a refresh that passes through
  // "unknown" for a moment says nothing.
  const title = chatPolicyTitle(facts.state, { count: facts.count, strict });
  const [announced, setAnnounced] = useState("");
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = setTimeout(() => setAnnounced(`Chat policy: ${title}`), 700);
    return () => clearTimeout(timer);
  }, [title]);

  const index = turnToolIndex(useChatStore((s) => activeChat(s).messages));
  const unresolved = useMemo(() => entries.filter(unresolvedInput).sort(byObserved), [entries]);
  const resolved = useMemo(
    () => entries.filter((e) => !unresolvedInput(e)).sort(byObserved),
    [entries],
  );
  const attribution = projection?.attributionUnknown,
    attributionLoaded = !!projection;
  const toolName = (entry: SafetyEvidence) =>
    unknownAttribution(attribution, entry)
      ? null
      : !attributionLoaded && entry.occurrence.entry
        ? undefined
        : // The drawn step that carries the mark names the action, as the step popover did (#4513).
          (() => {
            const turn = index.get(entry.occurrence.turnId),
              id = entry.occurrence.entry?.toolUseId;
            return id
              ? (turn?.firstStep.get(id) ?? turn?.calls.find((tool) => tool.id === id))?.name
              : undefined;
          })();

  // Focus after a committed verdict: the next row, or the header when none is
  // left. A live verdict can move the row before the commit's own refresh,
  // which then redraws the rows: the target is kept, and focus restored if
  // that read dropped it, until the refresh after the commit has settled.
  const after = useRef<{
    id: string;
    order: string[];
    tick: number;
    focused: boolean;
    reading: boolean;
  } | null>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    const pending = after.current;
    if (!pending) return;
    if (state.refreshTick > pending.tick && state.status !== "ready") pending.reading = true;
    if (state.status !== "ready" || unresolved.some((e) => e.occurrence.id === pending.id)) return;
    const active = document.activeElement;
    if (!pending.focused || !active || active === document.body || !active.isConnected) {
      const ids = new Set(unresolved.map((e) => e.occurrence.id));
      const next =
        pending.order.slice(pending.order.indexOf(pending.id) + 1).find((id) => ids.has(id)) ??
        unresolved[0]?.occurrence.id;
      const row = next ? rows.current.get(next) : undefined;
      (row?.querySelector<HTMLElement>("[data-accept]") ?? row ?? heading.current)?.focus({
        preventScroll: false,
      });
      pending.focused = true;
    }
    if (pending.reading) after.current = null;
  }, [unresolved, state.status, state.refreshTick]);
  useEffect(() => {
    if (!open) after.current = null;
  }, [open]);

  // Long queues page by 20, as the step popovers did; the accepted history
  // mounts its rows only while it is open.
  const [shown, setShown] = useState(20);
  const [historyShown, setHistoryShown] = useState(20);
  const [acceptedOpen, setAcceptedOpen] = useState(false);
  useEffect(() => {
    if (!open) {
      setShown(20);
      setHistoryShown(20);
      setAcceptedOpen(false);
    }
  }, [open]);
  const targets = new Set(target ?? []);
  const focusUnresolved = unresolved.find((e) => targets.has(e.occurrence.id))?.occurrence.id;
  const focusResolved = focusUnresolved
    ? undefined
    : resolved.find((e) => targets.has(e.occurrence.id))?.occurrence.id;
  const focusId = focusUnresolved ?? focusResolved;
  const register = (id: string) => (node: HTMLElement | null) => {
    if (node) rows.current.set(id, node);
    else rows.current.delete(id);
    if (id === focusId) initial.current = node;
  };
  if (!focusId) initial.current = null;
  // A mark pressed while the panel is already open moves focus to its input.
  const targetKey = target?.join(" ") ?? "";
  const openedWith = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      openedWith.current = null;
      return;
    }
    if (openedWith.current === null) {
      openedWith.current = targetKey;
      return;
    }
    if (openedWith.current === targetKey) return;
    openedWith.current = targetKey;
    const node = initial.current;
    if (node) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: "nearest" });
    }
  }, [open, targetKey]);
  // A target further down keeps the queue open that far, and so does
  // accepting it: the next row stays drawn for focus to move to.
  const focusAt = focusUnresolved
    ? unresolved.findIndex((e) => e.occurrence.id === focusUnresolved)
    : -1;
  useEffect(() => {
    if (focusAt >= 0) setShown((n) => Math.max(n, Math.ceil((focusAt + 1) / 20) * 20));
  }, [focusAt]);
  const visible = unresolved.slice(0, shown);
  const historyAt = focusResolved
    ? resolved.findIndex((e) => e.occurrence.id === focusResolved)
    : -1;
  useEffect(() => {
    if (historyAt >= 0) setHistoryShown((n) => Math.max(n, Math.ceil((historyAt + 1) / 20) * 20));
  }, [historyAt]);
  const historyVisible = resolved.slice(0, Math.max(historyShown, historyAt + 1));
  const historyOpen = acceptedOpen || !!focusResolved;

  const show = (entry: SafetyEvidence) => {
    showing.current = true;
    p.controller.close();
    p.onShow(entry.occurrence.turnId, entry.occurrence.id); // The sheet returns focus in a microtask after it closes; the reveal has focused the input by then.
    setTimeout(() => {
      showing.current = false;
    }, 0);
  };
  const trusted = resolved.filter((e) => e.occurrence.admission?.trusted).length,
    byYou = resolved.filter((e) => e.decision).length,
    refused = resolved.filter((e) => e.exposure === "not_delivered").length;
  const acceptedLine = [
    `${trusted + byYou} accepted`,
    ...(trusted ? [`${trusted} from a trusted source`] : []),
    ...(byYou ? [`${byYou} by you`] : []),
    ...(refused ? [`${refused} refused before delivery`] : []),
  ].join(" · ");
  const live = (
    <p role="status" aria-live="polite" className="sr-only" data-chat-policy-live="">
      {announced}
    </p>
  );
  const wide = useMediaQuery("(min-width: 1280px)");
  const newChatWhere = wide ? "New conversation in Sessions" : "New chat in the chat header";

  return (
    <>
      <PolicyDisc
        ref={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        expanded={open}
        controls="chat-policy-panel"
        onClick={() => (open ? p.controller.close() : p.controller.openAt())}
        style={p.style}
      />
      {/* One live region. While the phone sheet is open the rest of the page is
        inert, so the region moves into the sheet. */}
      {!(open && p.phone) && live}
      <ChatPolicyPanel
        id="chat-policy-panel"
        open={open}
        phone={p.phone}
        anchor={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        headingRef={heading}
        initialFocus={focusId ? initial : undefined}
        returnFocus={() => (showing.current ? null : disc.current)}
        reason={
          <>
            {facts.reason}
            {facts.newChatGuidance ? ` To start with a separate history, use ${newChatWhere}.` : ""}
          </>
        }
        effects={
          facts.restricted ? (
            <>
              <ul
                className="m-0 list-disc space-y-1 py-0 pl-7 pr-2 text-xs text-foreground"
                data-policy-effects=""
              >
                {CHAT_RESTRICTION_EFFECTS.map((effect) => (
                  <li key={effect}>{effect}</li>
                ))}
              </ul>
              {/* What the owner still allowed while restricted: the chat's Gmail allowances (#4212), remounted per chat, owner and restricted interval. */}
              {sessionId && <GoogleAllowancesPanel key={scope} sessionId={sessionId} />}
            </>
          ) : undefined
        }
        review={
          unresolved.length ? (
            <ol className="m-0 list-none p-0" aria-label="Inputs to review">
              {visible.map((entry) => (
                <li key={`${scope}:${entry.occurrence.id}`}>
                  <ReviewRow
                    scope={scope}
                    entry={entry}
                    toolName={toolName(entry)}
                    unattributed={unknownAttribution(attribution, entry)}
                    rowRef={register(entry.occurrence.id)}
                    highlighted={entry.occurrence.id === focusId}
                    canShow={p.canShow(entry.occurrence.turnId)}
                    onShow={() => show(entry)}
                    outcome={outcomeMap[entry.occurrence.id] ?? null}
                    reportForScope={reportForScope}
                    onCommit={() => {
                      after.current = {
                        id: entry.occurrence.id,
                        order: unresolved.map((e) => e.occurrence.id),
                        tick: root.stores.safety.getState().refreshTick,
                        focused: false,
                        reading: false,
                      };
                    }}
                  />
                </li>
              ))}
              {unresolved.length > visible.length && (
                <li>
                  <Button
                    label={`Show more inputs (${unresolved.length - visible.length} remaining)`}
                    tone="quiet"
                    size="sm"
                    onClick={() => setShown(visible.length + 20)}
                  />
                </li>
              )}
            </ol>
          ) : allowed && state.status === "ready" ? (
            <p className="m-0 px-2 text-xs text-muted-foreground">Nothing to review.</p>
          ) : undefined
        }
        accepted={
          resolved.length ? (
            <details
              className="px-2 text-xs"
              open={historyOpen}
              data-policy-accepted=""
              onToggle={(event) => setAcceptedOpen(event.currentTarget.open)}
            >
              <summary className="flex min-h-11 cursor-pointer items-center">
                {acceptedLine}
              </summary>
              {historyOpen && (
                <ol className="m-0 list-none space-y-2 p-0 pb-2">
                  {historyVisible.map((entry) => (
                    <li key={`${scope}:${entry.occurrence.id}`}>
                      <AcceptedRow
                        entry={entry}
                        toolName={toolName(entry)}
                        unattributed={unknownAttribution(attribution, entry)}
                        rowRef={register(entry.occurrence.id)}
                        highlighted={entry.occurrence.id === focusId}
                        canShow={p.canShow(entry.occurrence.turnId)}
                        onShow={() => show(entry)}
                        outcome={outcomeMap[entry.occurrence.id] ?? null}
                        report={report}
                      />
                    </li>
                  ))}
                  {resolved.length > historyVisible.length && (
                    <li>
                      <Button
                        label={`Show more history (${resolved.length - historyVisible.length} remaining)`}
                        tone="quiet"
                        size="sm"
                        onClick={() => setHistoryShown(historyVisible.length + 20)}
                      />
                    </li>
                  )}
                </ol>
              )}
            </details>
          ) : undefined
        }
        chat={profile ? <ChatProfileGroup chat={profile.chat} /> : undefined}
        footer={
          <>
            {open && p.phone && live}
            {facts.state === "restricted" && (
              <Button
                label="Start a new chat"
                tone="primary"
                size="sm"
                onClick={() => {
                  p.controller.close();
                  p.onNewChat();
                }}
              />
            )}
            {facts.canRefresh && (
              <Button
                label="Refresh safety evidence"
                tone="quiet"
                size="sm"
                onClick={state.refresh}
              />
            )}
            <TextButton
              label="Manage trusted sources"
              tone="link"
              onClick={() => {
                p.controller.close();
                root.stores.ui.getState().openSettings("security");
              }}
            />
            <details className="basis-full text-xs text-muted-foreground">
              <summary className="flex min-h-11 cursor-pointer items-center">
                What the record covers
              </summary>
              <p className="m-0 pb-2">
                Coverage describes the host's supported detectors. It does not verify content
                safety. Proxied shell local reads and opaque transport may have no tool attribution.
              </p>
            </details>
          </>
        }
        onClose={() => p.controller.close()}
      />
    </>
  );
}

function NewChatGuidance() {
  const wide = useMediaQuery("(min-width: 1280px)");
  return (
    <>
      To start with a separate history, use{" "}
      {wide ? "New conversation in Sessions" : "New chat in the chat header"}.
    </>
  );
}

function describe(entry: SafetyEvidence, toolName: string | null | undefined) {
  const r = entry.occurrence;
  const destination =
    r.provenance?.kind === "web_origin"
      ? `${r.provenance.origin.scheme}://${formatAuthority(r.provenance.origin)}`
      : r.provenance?.kind === "tunnel_authority"
        ? formatAuthority(r.provenance.authority)
        : null;
  const source = r.detector === "tool_search_output" ? "Local search result" : SOURCES[r.source];
  const action = toolName
    ? ["Grep", "grep", "Glob"].includes(toolName)
      ? `Local search (${toolName})`
      : toolName
    : null;
  return { destination, source, action };
}

/** What the record says about where an input came from, for review and history alike. */
function SourceFacts({ entry, toolName }: { entry: SafetyEvidence; toolName?: string | null }) {
  const r = entry.occurrence;
  const searchSource =
    r.source === "workspace_read"
      ? "Source · A matched path is in the workspace. Its external origin was not verified."
      : r.source === "user_marked"
        ? "Source · A matched path is marked untrusted."
        : r.source === "legacy_unknown"
          ? "The host could not identify the source of every returned match."
          : `Source · ${SOURCES[r.source]}`;
  return (
    <>
      {r.source === "egress_connection" && toolName === undefined && (
        <p className="m-0">
          The proxy saw this connection. It could not identify which tool opened it.
        </p>
      )}
      {!r.provenance && entry.exposure !== "not_delivered" && (
        <p className="m-0">
          {r.detector === "tool_search_output"
            ? searchSource
            : "The host did not record a verified origin for this input."}
        </p>
      )}
    </>
  );
}

function When({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time>;
}

function RowShell({
  id,
  rowRef,
  highlighted,
  children,
}: {
  id: string;
  rowRef: (node: HTMLElement | null) => void;
  highlighted: boolean;
  children: ReactNode;
}) {
  return (
    <section
      ref={rowRef}
      tabIndex={-1}
      data-safety-trigger={id}
      data-highlighted={highlighted || undefined}
      className={`min-w-0 space-y-1 rounded-md px-2 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring ${highlighted ? "bg-[var(--bk-surface-tint-amber)]" : ""}`}
      style={{ overflowWrap: "anywhere" }}
    >
      {children}
    </section>
  );
}

function AcceptedRow({
  entry,
  toolName,
  unattributed,
  rowRef,
  highlighted,
  canShow,
  onShow,
  outcome,
  report,
}: {
  entry: SafetyEvidence;
  toolName?: string | null;
  unattributed?: "id" | "turn";
  rowRef: (node: HTMLElement | null) => void;
  highlighted: boolean;
  canShow: boolean;
  onShow(): void;
  outcome: SafetyReviewProgress | null;
  report(id: string, value: SafetyReviewProgress | null): void;
}) {
  const root = useBrainUiRoot();
  // Refresh is offered only when a read can run; offline it would clear the result and read nothing.
  const readable = useStore(root.stores.safety, (s) => s.status === "ready");
  const r = entry.occurrence,
    { source, destination, action } = describe(entry, toolName);
  const savedRule = useFutureRuleStatus(r.id, r.detector === "proxy_input" && !!r.provenance);
  return (
    <RowShell id={r.id} rowRef={rowRef} highlighted={highlighted}>
      <p className="m-0 text-foreground">
        {source}
        {destination ? ` · ${destination}` : ""}
      </p>
      <p className="m-0 text-muted-foreground">
        Observed · <When at={r.observedAt} />
        {action ? ` · ${action}` : ""}
      </p>
      {toolName === null && (
        <p className="m-0">
          {unattributed === "turn"
            ? "Action · Unknown. The host could not verify that only one tool used this call ID in this turn."
            : "Action · Unknown. The host saw more than one tool use this call ID, so none of them is proven to be the source of this input."}
        </p>
      )}
      <SourceFacts entry={entry} toolName={toolName} />
      {savedRule && (
        <p className="m-0" role="status">
          {savedRule}
        </p>
      )}
      {entry.exposure === "not_delivered" ? (
        <p className="m-0">
          Fetch refused before delivery. The fetch never ran; it stays in history and needs no
          review.
        </p>
      ) : r.admission?.trusted ? (
        <p className="m-0">
          Trusted at admission · source rule {r.admission.ruleId} · trust revision{" "}
          {r.admission.trustRevision}. This historical decision grants no current recipient
          permission.
        </p>
      ) : entry.decision ? (
        <p className="m-0">
          Accepted by you · <When at={entry.decision.observedAt} />
        </p>
      ) : null}
      {r.detailPruned && (
        <p className="m-0">
          Some source detail has expired. The input and any decision remain recorded.
        </p>
      )}
      {/* The live verdict does not say which request recorded it: a review whose
        own result is unknown or refused says so here. */}
      {outcome && outcome.stage !== "committed" && (
        <p className="m-0" role="status">
          {outcome.message}
        </p>
      )}
      {outcome &&
        (outcome.stage === "unknown" ||
          outcome.stage === "refused" ||
          outcome.stage === "partial") &&
        readable && (
          <Button
            label="Refresh safety evidence"
            tone="quiet"
            size="sm"
            onClick={() => {
              report(r.id, null);
              root.stores.safety.getState().refresh();
            }}
          />
        )}
      {canShow && (
        <TextButton
          label="Show in chat"
          tone="meta"
          ariaLabel={`Show ${source} in chat`}
          onClick={onShow}
        />
      )}
    </RowShell>
  );
}

/** The saved future rule's publication and current presence, re-read on window focus. */
function useFutureRuleStatus(occurrenceId: string, applies: boolean) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const [savedRule, setSavedRule] = useState<string | null>(null);
  const session = state.identity && "sessionId" in state.identity ? state.identity : null;
  const readable = state.status === "ready" && !!session,
    owner = state.capabilities?.review === true && auth === "active";
  const sessionKey = JSON.stringify(session);
  const r = { id: occurrenceId };
  const enabled =
    applies && readable && owner && Boolean(state.capabilities?.originRules) && Boolean(session);
  if (!enabled && savedRule !== null) {
    setSavedRule(null);
  }
  useEffect(() => {
    if (!enabled || !session) {
      return;
    }
    const controller = new AbortController();
    let sequence = 0;
    const read = () => {
      const request = ++sequence;
      void root.api
        .safetyFutureStatus({ version: 1, session, occurrenceId: r.id }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted || request !== sequence) return;
          if (!result) {
            setSavedRule(null);
            return;
          }
          if (result.occurrenceId !== r.id || JSON.stringify(result.session) !== sessionKey)
            throw new Error("Different future review status");
          const presence = result.rule.currentRule;
          setSavedRule(
            `${result.stage === "prepared" ? "Future rule prepared but not published; fresh review is required. " : result.stage === "partial" ? "Rule publication proved; this operation's acceptance is incomplete. " : result.stage === "unknown" ? "Rule publication is unknown; fresh review is required. " : ""}Future rule: ${presence}.`,
          );
        })
        .catch(() => {
          if (!controller.signal.aborted && request === sequence)
            setSavedRule(
              "Could not verify future rule publication or current presence. Refresh evidence to try again.",
            );
        });
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      controller.abort();
      window.removeEventListener("focus", read);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `session` is tracked structurally via `sessionKey` so identical identities do not restart the fetch.
  }, [root, r.id, enabled, sessionKey, state.revision]);
  return enabled ? savedRule : null;
}

/** One input to review, with Accept, the in-place confirmation and Show in chat. */
function ReviewRow({
  scope,
  entry,
  toolName,
  unattributed,
  rowRef,
  highlighted,
  canShow,
  onShow,
  onCommit,
  outcome,
  reportForScope,
}: {
  scope: string;
  entry: SafetyEvidence;
  toolName?: string | null;
  unattributed?: "id" | "turn";
  rowRef: (node: HTMLElement | null) => void;
  highlighted: boolean;
  outcome: SafetyReviewProgress | null;
  reportForScope(targetScope: string, id: string, value: SafetyReviewProgress | null): void;
  canShow: boolean;
  onShow(): void;
  onCommit(): void;
}) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const [confirming, setConfirming] = useState(false),
    [future, setFuture] = useState(false),
    [recipient, setRecipient] = useState(false),
    [prepared, setPrepared] = useState<SafetyFuturePrepared | null>(null);
  const [local, setLocal] = useState<SafetyReviewProgress | null>(null);
  const progress = local ?? outcome;
  const occurrenceId = entry.occurrence.id;
  const setProgress = useCallback(
    (value: SafetyReviewProgress | null) => {
      setLocal(value);
      reportForScope(scope, occurrenceId, value);
    },
    [occurrenceId, reportForScope, scope],
  );
  const reviewer = useRef<ReturnType<typeof createSafetyReviewer> | null>(null);
  const activeScope = useRef(scope);
  const mounted = useRef(true);
  const prepareToken = useRef<symbol | null>(null);
  // A live verdict can move this input to Accepted before the commit response
  // arrives. The reviewer outlives the row until its review settles, reporting
  // exclusively into its captured scope so a later chat's outcomes stay intact.
  useEffect(() => {
    mounted.current = true;
    activeScope.current = scope;
    let unmounted = false,
      busy = false;
    const r = createSafetyReviewer(root, (value) => {
      busy = value.stage === "pending";
      reportForScope(scope, occurrenceId, value);
      if (unmounted) {
        if (!busy) r.dispose();
        return;
      }
      setLocal(value);
    });
    reviewer.current = r;
    return () => {
      unmounted = true;
      mounted.current = false;
      prepareToken.current = null;
      reviewer.current = null;
      if (!busy) r.dispose();
    };
  }, [root, reportForScope, scope, occurrenceId]);
  if (
    (state.status !== "ready" || !state.capabilities?.review || auth !== "active") &&
    confirming
  ) {
    setConfirming(false);
  }
  if (auth !== "active") {
    if (prepared !== null) setPrepared(null);
    if (local !== null) setLocal(null);
  }
  useEffect(() => {
    if (auth !== "active") {
      prepareToken.current = null;
    }
  }, [auth]);
  const r = entry.occurrence,
    session = state.identity && "sessionId" in state.identity ? state.identity : null;
  const readable = state.status === "ready" && !!session,
    owner = state.capabilities?.review === true && auth === "active";
  const savedRule = useFutureRuleStatus(r.id, r.detector === "proxy_input" && !!r.provenance);
  const recordingFailed = state.projection?.reasons.includes("recording_failed");
  const canReview =
    readable &&
    owner &&
    entry.exposure === "finalized" &&
    !entry.decision &&
    !r.admission?.trusted &&
    !state.projection?.pendingCount &&
    !recordingFailed;
  const futureAvailable =
    state.capabilities?.originRules === true && r.detector === "proxy_input" && !!r.provenance;
  const busy = progress?.stage === "pending",
    unknown = progress?.stage === "unknown";
  const { source, destination, action } = describe(entry, toolName);
  const origin = destination ?? "this source";
  const epoch = state.projection?.coverage.epochs.find((epoch) => epoch.id === r.epochId);
  const arriving = entry.exposure === "open" && epoch?.endSequence === null;
  const start = () => {
    prepareToken.current = null;
    setConfirming(true);
    setFuture(false);
    setRecipient(false);
    setPrepared(null);
  };
  return (
    <RowShell id={r.id} rowRef={rowRef} highlighted={highlighted}>
      <p className="m-0 text-foreground">
        {source}
        {destination ? ` · ${destination}` : ""}
      </p>
      <p className="m-0 text-muted-foreground">
        <When at={r.observedAt} />
        {action ? ` · ${action}` : ""}
      </p>
      {toolName === null && (
        <p className="m-0">
          {unattributed === "turn"
            ? "Action · Unknown. The host could not verify that only one tool used this call ID in this turn."
            : "Action · Unknown. The host saw more than one tool use this call ID, so none of them is proven to be the source of this input."}
        </p>
      )}
      <SourceFacts entry={entry} toolName={toolName} />
      {savedRule && (
        <p className="m-0" role="status">
          {savedRule}
        </p>
      )}
      {r.detailPruned && (
        <p className="m-0">
          Some source detail has expired. The input and any decision remain recorded.
        </p>
      )}
      {readable && recordingFailed && (
        <p className="m-0">
          Recording failed. This chat stays restricted. <NewChatGuidance />
        </p>
      )}
      {readable && !recordingFailed && entry.exposure !== "finalized" && (
        <p className="m-0">
          {arriving ? (
            "Input is still arriving. Accept is unavailable until delivery is finalized."
          ) : (
            <>
              Delivery could not be confirmed. This input cannot be accepted. <NewChatGuidance />
            </>
          )}
        </p>
      )}
      {readable && state.capabilities && !owner && (
        <p className="m-0">
          {state.capabilities.readOnlyReason === "owner_required"
            ? "Only the authenticated owner can accept this input."
            : "This host has not enabled safety reviews. The input stays restricted."}
        </p>
      )}
      {!readable && (
        <p className="m-0">
          {state.reason === "disconnected"
            ? "Current evidence is unavailable while disconnected. It will refresh on reconnect."
            : "Current evidence is unavailable or incomplete."}
        </p>
      )}
      {readable &&
        owner &&
        !recordingFailed &&
        entry.exposure === "finalized" &&
        Boolean(state.projection?.pendingCount) && (
          <p className="m-0">
            Input is still being recorded. Accept will be available when recording finishes.
          </p>
        )}
      {!confirming && !progress && (
        <div className="flex flex-wrap items-center gap-x-3">
          {canReview && (
            <TextButton
              label="Accept"
              tone="link"
              ariaLabel={`Accept ${source}${destination ? ` from ${destination}` : ""}`}
              onClick={start}
              data-accept=""
            />
          )}
          {canShow && (
            <TextButton
              label="Show in chat"
              tone="meta"
              ariaLabel={`Show ${source} in chat`}
              onClick={onShow}
            />
          )}
        </div>
      )}
      {confirming && canReview && !progress && (
        <div className="space-y-1" role="group" aria-label="Accept this input">
          <p className="m-0">
            Its content stays in the model's context. This gives no permission to send data.
          </p>
          {futureAvailable && (
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={future}
                onChange={(e) => {
                  setFuture(e.target.checked);
                  if (!e.target.checked) setRecipient(false);
                }}
              />{" "}
              Also trust {origin} from now on
            </label>
          )}
          {future && state.capabilities?.recipientRules && (
            <label className="flex min-h-11 items-center gap-2 pl-6">
              <input
                type="checkbox"
                checked={recipient}
                onChange={(e) => setRecipient(e.target.checked)}
              />{" "}
              Allow sending data while restricted
            </label>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              label={future ? "Review rule" : "Accept this input"}
              size="sm"
              onClick={() => {
                if (future) {
                  const token = Symbol(),
                    prepareScope = scope;
                  prepareToken.current = token;
                  void reviewer.current?.prepareFuture(r.id, recipient).then((p) => {
                    if (
                      mounted.current &&
                      prepareToken.current === token &&
                      activeScope.current === prepareScope
                    )
                      setPrepared(p ?? null);
                  });
                } else {
                  onCommit();
                  void reviewer.current?.markSafe(r.id);
                }
              }}
            />
            <Button
              label="Cancel"
              tone="quiet"
              size="sm"
              onClick={() => {
                prepareToken.current = null;
                setConfirming(false);
              }}
            />
          </div>
        </div>
      )}
      {prepared && progress?.stage === "review" && canReview && (
        <div className="space-y-1" role="group" aria-label="Exact future rule review">
          <p className="m-0">
            Exact target: {origin}. Other inputs keep their own state. Recipient permission:{" "}
            {recipient ? "allow sending data while restricted" : "off"}.
          </p>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{prepared.review.diff}</pre>
          <Button
            label={
              recipient
                ? "Save rule, allow sending while restricted, and accept this input"
                : "Save source rule and accept this input"
            }
            size="sm"
            onClick={() => {
              onCommit();
              void reviewer.current?.commitFuture();
            }}
          />
          <Button
            label="Cancel rule review"
            tone="quiet"
            size="sm"
            onClick={() => {
              prepareToken.current = null;
              reviewer.current?.cancelFuture();
              setPrepared(null);
              setProgress(null);
              setConfirming(false);
            }}
          />
        </div>
      )}
      {progress && (
        <p className="m-0" role="status">
          {progress.message}
        </p>
      )}
      {(unknown || progress?.stage === "refused" || progress?.stage === "partial") &&
        readable &&
        !busy && (
          <Button
            label="Refresh safety evidence"
            tone="quiet"
            size="sm"
            onClick={() => {
              setProgress(null);
              setConfirming(false);
              state.refresh();
            }}
          />
        )}
    </RowShell>
  );
}
