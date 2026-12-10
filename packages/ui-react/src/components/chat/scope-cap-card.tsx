/** Server scope decisions reuse the in-turn ask-user card; no text/model grant path. */
import { AskUserCard, Button } from "@schlessera/brain-ui-kit";
import type { ScopeCapReceipt } from "@schlessera/brain-ui-sdk/protocol";
import { useEffect, useRef, useState } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";

const scopeLimitName: Record<ScopeCapReceipt["dimension"], string> = {
  files_changed: "File limit",
  minutes: "Time limit",
  tool_calls: "Tool-call limit",
  turn_bytes: "Write allowance",
  free_space_floor: "Free-space floor",
};
export function scopeNumber(dimension: ScopeCapReceipt["dimension"], value: number): string {
  return dimension === "turn_bytes" || dimension === "free_space_floor"
    ? `${value.toLocaleString("en-US")} bytes`
    : dimension === "minutes"
      ? `${value} min`
      : `${value.toLocaleString("en-US")} ${dimension === "tool_calls" ? "tool calls" : "distinct paths"}`;
}
export function scopeReceiptText(receipt: ScopeCapReceipt): string {
  const state =
    receipt.state === "continued"
      ? `continued · limit ${scopeNumber(receipt.dimension, receipt.newCap!)} for this turn`
      : receipt.state === "ended_before_answer"
        ? "the turn ended before an answer"
        : receipt.state === "paused"
          ? "turn paused"
          : "turn stopped";
  if (receipt.measurement === "unknown") return `Index capacity measurement unknown · ${state}`;
  return `${receipt.result === "index_capacity" ? "Index capacity" : scopeLimitName[receipt.dimension]} reached at ${scopeNumber(receipt.dimension, receipt.count)} · ${state}`;
}
export function ScopeCapCard({
  receipt,
  turnId,
  sessionId,
  blockedBy,
}: {
  receipt: ScopeCapReceipt;
  turnId: string;
  sessionId: string;
  blockedBy?: ScopeCapReceipt;
}) {
  const root = useBrainUiRoot();
  const activeSession = useChatStore((state) => state.activeSessionId);
  const delivery = useChatStore((state) => state.scopeDecisionReceipts[receipt.eventId]);
  const connected = useConnectionStore((state) => state.wsStatus === "connected");
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [activatedAt, setActivatedAt] = useState<{
      receipt: ScopeCapReceipt;
      paused: boolean;
      blockedBy: ScopeCapReceipt | undefined;
    } | null>(null),
    [submissionId, setSubmissionId] = useState<string | undefined>(undefined),
    [lastAction, setLastAction] = useState<"continue" | "stop">("stop"),
    [focusSeq, setFocusSeq] = useState(0);
  const row = useRef<HTMLParagraphElement>(null),
    live = useRef<HTMLSpanElement>(null);
  const paused = receipt.state === "paused";
  const canContinue = receipt.newCap !== undefined && !blockedBy;
  const staleContinue = lastAction === "continue" && !canContinue;
  // Counts may refresh without another alert; changed eligibility must replace
  // an earlier announcement that Continue was available for this same event.
  const announceKey = JSON.stringify([receipt.eventId, paused, canContinue, receipt.reason]);
  const defaultAnnouncement = paused
    ? `Turn paused: ${scopeReceiptText(receipt)}. ${canContinue ? "Continue or stop." : (receipt.reason ?? "Stop only.")}`
    : scopeReceiptText(receipt);
  const [announcement, setAnnouncement] = useState(defaultAnnouncement);
  const [prevAnnounceKey, setPrevAnnounceKey] = useState(announceKey);
  if (prevAnnounceKey !== announceKey) {
    setPrevAnnounceKey(announceKey);
    setAnnouncement(defaultAnnouncement);
  }
  if (
    activatedAt !== null &&
    (activatedAt.receipt !== receipt ||
      activatedAt.paused !== paused ||
      activatedAt.blockedBy !== blockedBy) &&
    (!paused || Boolean(blockedBy))
  ) {
    setPending(false);
    setAnnouncement(scopeReceiptText(receipt));
    setActivatedAt(null);
    setFocusSeq((n) => n + 1);
  }
  const [prevDelivery, setPrevDelivery] = useState<{
    delivery: typeof delivery;
    turnId: string;
    sessionId: string;
    staleContinue: boolean;
  } | null>(null);
  const matchingDelivery =
    delivery &&
    delivery.submissionId === submissionId &&
    delivery.turnId === turnId &&
    delivery.sessionId === sessionId
      ? delivery
      : null;
  if (
    matchingDelivery &&
    (prevDelivery?.delivery !== matchingDelivery ||
      prevDelivery.turnId !== turnId ||
      prevDelivery.sessionId !== sessionId ||
      prevDelivery.staleContinue !== staleContinue)
  ) {
    setPrevDelivery({ delivery: matchingDelivery, turnId, sessionId, staleContinue });
    setPending(false);
    if (["refused", "failed"].includes(matchingDelivery.state))
      setError(
        matchingDelivery.reason ??
          "The host could not confirm the action. Check status before trying again.",
      );
    else if (matchingDelivery.state === "pending")
      setError(
        staleContinue
          ? "The turn is still paused. Continuation is unavailable; choose Stop here."
          : "The turn is still paused. Your previous action was not accepted; try it again manually.",
      );
    else if (matchingDelivery.state === "answered_elsewhere")
      setAnnouncement("This scope limit was answered from another device.");
  }
  useEffect(() => {
    const node = live.current;
    if (node && node.textContent !== announcement) node.textContent = announcement;
  }, [announcement]);
  useEffect(() => {
    if (focusSeq > 0 && root.stores.chat.getState().activeSessionId === sessionId) {
      row.current?.focus();
    }
  }, [focusSeq, root, sessionId]);
  function send(next: "continue" | "stop" | "readback") {
    if (!connected || root.stores.chat.getState().activeSessionId !== sessionId) return;
    if (next === "continue" && !canContinue) return;
    let nextSubmission = submissionId;
    if (next !== "readback" && next !== lastAction) nextSubmission = undefined;
    if (!nextSubmission) nextSubmission = crypto.randomUUID();
    setSubmissionId(nextSubmission);
    if (next !== "readback") {
      setActivatedAt({ receipt, paused, blockedBy });
      setLastAction(next);
    }
    setError(null);
    setPending(true);
    if (
      !root.connection.send({
        type: "scope_decision",
        sessionId,
        turnId,
        eventId: receipt.eventId,
        submissionId: nextSubmission,
        action: next,
      })
    ) {
      setPending(false);
      setError("The action was not sent. Reconnect, then check status manually.");
    }
  }
  const reason =
    activeSession !== sessionId
      ? "Open this chat to answer its limit."
      : !connected
        ? "Needs the host to answer · the turn stays paused."
        : pending
          ? "Waiting for the host's receipt. If it is lost, check status manually."
          : error;
  const disabled = !connected || activeSession !== sessionId || pending;
  return (
    <div className="brain-scope-card min-w-0 break-words" data-scope-event={receipt.eventId}>
      <span ref={live} className="sr-only" role="status" aria-live="polite" />
      {paused ? (
        <>
          {blockedBy && (
            <p ref={row} tabIndex={-1} data-scope-receipt={receipt.eventId} className="text-sm">
              {blockedBy.dimension === "free_space_floor"
                ? "The free-space floor now requires Stop only."
                : "Another independent scope limit must be answered first."}
            </p>
          )}
          <AskUserCard
            id={receipt.eventId}
            tone="amber"
            prompt={pending ? "Continuing or stopping…" : "▲ Turn paused"}
            question={`${receipt.measurement === "unknown" ? "This turn's index size could not be measured." : receipt.dimension === "free_space_floor" ? "This turn reached the brain's free-space floor." : `This turn reached its ${receipt.result === "index_capacity" ? "index capacity" : scopeLimitName[receipt.dimension].toLowerCase()}.`} Observed: ${receipt.measurement === "unknown" ? "unknown" : scopeNumber(receipt.dimension, receipt.count)}. Limit: ${scopeNumber(receipt.dimension, receipt.cap)}. ${receipt.frozen ? "Nothing in the worker is running while it waits." : "A frozen worker was not confirmed."}${receipt.measurement !== "unknown" && receipt.overshoot > 0 ? ` Observed overshoot: ${scopeNumber(receipt.dimension, receipt.overshoot)}.` : ""}${receipt.reason ? ` ${receipt.reason}` : ""} Partial work and observed journal versions remain.`}
            showActions={false}
            options={[
              ...(!canContinue
                ? []
                : [
                    {
                      title: "Continue",
                      subtitle: `Raises ${receipt.result === "index_capacity" ? "the index ceiling" : "this limit"} to exactly ${scopeNumber(receipt.dimension, receipt.newCap!)} for this turn only.${receipt.result === "index_capacity" ? " The content write allowance is unchanged." : " Your policy is unchanged."}`,
                      disabled: disabled || !!error,
                      onClick: () => send("continue"),
                    },
                  ]),
              {
                title: "Stop here",
                subtitle: blockedBy
                  ? "Ends this turn without waiting for the other limit. Partial work remains."
                  : !canContinue
                    ? "This limit allows Stop only. Partial work remains."
                    : "Ends this turn. Partial work remains.",
                disabled,
                onClick: () => send("stop"),
              },
            ]}
          />
          {reason && <p className="mt-2 text-sm">{reason}</p>}
          {(pending || error) && (
            <Button
              label="Check status"
              disabled={!connected || activeSession !== sessionId}
              reach
              onClick={() => send("readback")}
            />
          )}
          {error && !pending && connected && !staleContinue && (
            <Button
              label={`Try ${lastAction === "continue" ? "Continue" : "Stop"} again`}
              disabled={activeSession !== sessionId}
              reach
              onClick={() => send(lastAction)}
            />
          )}
        </>
      ) : (
        <p
          ref={row}
          tabIndex={-1}
          data-scope-receipt={receipt.eventId}
          className="text-sm break-words"
        >
          {scopeReceiptText(receipt)}
          {receipt.reason ? `. ${receipt.reason}` : ""}
        </p>
      )}
    </div>
  );
}
