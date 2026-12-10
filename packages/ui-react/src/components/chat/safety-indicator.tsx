import { useMemo, useState } from "react";
import { useStore } from "zustand";
import { Icon, IconButton } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import { activeChat, useChatStore, type ToolCall } from "../../stores/chat-store.js";
import { entryEvidence, type SafetyEvidence } from "../../lib/safety-evidence.js";
import { unresolvedInput, useChatPolicyPanel } from "./chat-policy.js";
import { turnToolIndex } from "./turn-tool-index.js";

/**
 * A tool step's safety mark (D59 D3): amber while any of its inputs waits for
 * review, a check once every one is accepted, trusted or refused. A tap opens
 * the chat policy panel at that step's inputs; the panel is the one place
 * they are reviewed.
 *
 * The host's tool identity AND turn identity must match the rendered entry.
 * The runtime can reuse one tool-use ID for several calls in a turn (#4513),
 * so attribution and placement look at every call of the turn: the input
 * shows once, at the turn's first drawn step under its ID.
 */
export function ToolSafetyIndicator({
  turnId,
  toolCalls,
}: {
  turnId?: string;
  toolCalls: readonly ToolCall[];
}) {
  const root = useBrainUiRoot(),
    records = useStore(root.stores.safety, (s) => s.records);
  const messages = useChatStore((s) => activeChat(s).messages);
  const turn = turnId ? turnToolIndex(messages).get(turnId) : undefined;
  // O(1) per call: shown here unless another drawn step under its ID comes first.
  const ids = useMemo(
    () =>
      toolCalls
        .filter((tool) => !turn?.drawn.has(tool) || turn.firstStep.get(tool.id) === tool)
        .map((tool) => tool.id),
    [turn, toolCalls],
  );
  const entries = useMemo(() => entryEvidence(records, turnId, ids), [records, turnId, ids]);
  return <SafetyMark entries={entries} />;
}

function SafetyMark({ entries: currentEntries }: { entries: SafetyEvidence[] }) {
  const root = useBrainUiRoot(),
    sessionId = useChatStore((s) => s.activeSessionId),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const supported = useStore(root.stores.safety, (s) => s.supported),
    readReason = useStore(root.stores.safety, (s) => s.reason);
  const readStatus = useStore(root.stores.safety, (s) => s.status),
    historyScopeKey = useStore(root.stores.safety, (s) => s.historyScopeKey);
  const panel = useChatPolicyPanel();
  const scope = `${sessionId}\0${root.authLock.epoch()}\0${historyScopeKey}`;
  const allowed =
    auth === "active" &&
    supported &&
    (readStatus !== "unavailable" || readReason === "disconnected");
  // Once a complete read is held, only another complete read replaces it: a
  // refresh's first page can hold an input without the verdict on a later
  // page. Before then, each page is the best evidence there is. The held read
  // is state, adjusted during render, so a render React discards never
  // becomes it (#5265); a new scope or a disallowed read drops it.
  const [held, setHeld] = useState<{ scope: string; entries: SafetyEvidence[] } | null>(null);
  // Matched by content: a streamed flush rebuilds the array, not its entries, and must not set state.
  const same = (a: readonly SafetyEvidence[], b: readonly SafetyEvidence[]) =>
    a === b || (a.length === b.length && a.every((e, i) => e === b[i]));
  const holding = !allowed
    ? null
    : readStatus === "ready"
      ? held?.scope === scope && same(held.entries, currentEntries)
        ? held
        : { scope, entries: currentEntries }
      : held?.scope === scope
        ? held
        : null;
  if (holding !== held) setHeld(holding);
  const entries = allowed
    ? readStatus === "ready" || !holding
      ? currentEntries
      : holding.entries
    : [];
  if (!entries.length || auth !== "active") return null;
  // An open input keeps the amber shield-alert (D59 D3), pruned detail or not.
  const unresolved = entries.filter(unresolvedInput).length;
  const inputs = (n: number) => `${n} input${n === 1 ? "" : "s"}`;
  const resolvedWords = entries.every((e) => e.occurrence.admission?.trusted)
    ? "trusted at admission"
    : entries.every((e) => e.exposure === "not_delivered")
      ? "refused before delivery"
      : entries.every((e) => e.decision)
        ? "accepted by you"
        : "accepted, trusted or refused";
  const name = `${unresolved ? `${inputs(unresolved)} to review${entries.length > unresolved ? ` of ${entries.length}` : ""}` : `${entries.length === 1 ? "Input" : inputs(entries.length)} ${resolvedWords}`} · Opens chat policy`;
  const color = unresolved ? "var(--bk-amber-ink)" : undefined;
  // A 28px mark that reaches 44px under a coarse pointer (#5243), so a step
  // with a mark stays as tall as its header row. The coarse 8px margin keeps
  // the reach off the header button beside it; in px, as the reach is.
  return (
    <span
      data-safety-indicator
      data-unresolved={unresolved > 0}
      data-occurrences={entries.map((e) => e.occurrence.id).join(" ")}
      className="relative inline-flex shrink-0 items-center any-pointer-coarse:ms-[8px]"
    >
      <IconButton
        name={name}
        size="sm"
        reach
        glyph={<Icon icon={unresolved ? "policy" : "secure"} size={14} color={color} />}
        haspopup="dialog"
        disabled={!panel}
        onClick={() => panel?.openAt(entries.map((e) => e.occurrence.id))}
      />
      {entries.length > 1 && (
        <span
          className="pointer-events-none absolute right-0 top-0 font-mono text-[10px]"
          aria-hidden="true"
        >
          {unresolved || entries.length}
        </span>
      )}
    </span>
  );
}
