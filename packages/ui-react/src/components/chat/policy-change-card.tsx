import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApprovalCard,
  Button,
  Callout,
  DiffBlock,
  Disclosure,
  Overlay,
} from "@schlessera/brain-ui-kit";
import type { PolicyChangeReview } from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainApi, useBrainUiRoot } from "../../root-context.js";
import { useChatStore, type ToolCall } from "../../stores/chat-store.js";
import { rememberFileEntry } from "../../lib/file-entry-focus.js";
import { TURN_END_WORDS } from "../../voice/conversation-permissions.js";

/** A policy approval retains the host's receipt in the same transcript slot. */
export function PolicyChangeCard({
  toolCall,
  onApproval,
}: {
  toolCall: ToolCall;
  onApproval?: (drawn: ToolCall, approved: boolean, always?: boolean) => unknown;
}) {
  const root = useBrainUiRoot(),
    api = useBrainApi();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const initial = toolCall.policyChange!;
  const [review, setReview] = useState(initial),
    [verified, setVerified] = useState(false),
    [busy, setBusy] = useState(() => initial.state === "writing"),
    [sentState, setSentState] = useState(false);
  const [reader, setReader] = useState(false),
    [readError, setReadError] = useState("");
  const receipt = useRef<HTMLDivElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    trigger = useRef<HTMLElement | null>(null);
  const explicit = useRef(false),
    generation = useRef(0),
    sent = useRef(false);
  const [owner] = useState(() => ({ sessionId, epoch: root.authLock.epoch() }));
  const current = useCallback(
    () =>
      owner.sessionId === root.stores.chat.getState().activeSessionId &&
      owner.epoch === root.authLock.epoch(),
    [owner, root],
  );
  const terminal = (value: PolicyChangeReview) =>
    !["pending", "writing", "unknown"].includes(value.state);
  const [prevSync, setPrevSync] = useState({
    root,
    policyChange: toolCall.policyChange,
  });
  if (prevSync.root !== root || prevSync.policyChange !== toolCall.policyChange) {
    setPrevSync({ root, policyChange: toolCall.policyChange });
    if (
      toolCall.policyChange &&
      owner.sessionId === sessionId &&
      owner.epoch === root.authLock.epoch()
    ) {
      setReview(toolCall.policyChange);
      if (toolCall.policyChange.state === "writing") setBusy(true);
      else if (terminal(toolCall.policyChange) || toolCall.policyChange.state === "unknown")
        setBusy(false);
    }
  }
  const applyProposal = useCallback(
    (next: PolicyChangeReview, token: number) => {
      if (!current() || token !== generation.current) return;
      if (next.turnId !== initial.turnId || next.requestId !== initial.requestId) {
        setReadError(
          "Could not read this request's receipt. Check again reads the same request; it never repeats the write.",
        );
        if (sent.current) {
          setReview((value) => ({ ...value, state: "unknown" }));
          setBusy(false);
        }
        return;
      }
      setReadError("");
      setVerified(true);
      if (sent.current && next.state === "pending") {
        setReview({
          ...next,
          state: "unknown",
          message:
            "The host has not confirmed this answer. Check again reads the same request; it never repeats the write.",
        });
      } else setReview(next);
      if (next.state === "writing") setBusy(true);
      else if (terminal(next) || next.state === "unknown") setBusy(false);
    },
    [current, initial.requestId, initial.turnId],
  );
  const handleProposalError = useCallback(
    (token: number) => {
      if (!current() || token !== generation.current) return;
      setReadError(
        "Could not read this request's receipt. Check again reads the same request; it never repeats the write.",
      );
      if (sent.current) {
        setReview((value) => ({ ...value, state: "unknown" }));
        setBusy(false);
      }
    },
    [current],
  );
  const check = useCallback(() => {
    const token = ++generation.current;
    setReadError("");
    void api.policyProposal(initial.turnId, initial.requestId, owner.sessionId).then(
      (next) => applyProposal(next, token),
      () => handleProposalError(token),
    );
  }, [api, applyProposal, handleProposalError, initial.requestId, initial.turnId, owner.sessionId]);
  useEffect(() => {
    const token = ++generation.current;
    void api.policyProposal(initial.turnId, initial.requestId, owner.sessionId).then(
      (next) => applyProposal(next, token),
      () => handleProposalError(token),
    );
    const invalidate = () => {
      generation.current++;
    };
    return invalidate;
  }, [api, applyProposal, handleProposalError, initial.requestId, initial.turnId, owner.sessionId]);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => {
      if (current()) {
        setReview((value) => ({
          ...value,
          state: "unknown",
          message: "Didn't hear back. Check again reads this request; it never repeats the write.",
        }));
        setBusy(false);
      }
    }, 10_000);
    return () => clearTimeout(timer);
  }, [busy, current]);
  useLayoutEffect(() => {
    if (explicit.current && (busy || review.state !== "pending")) {
      explicit.current = false;
      receipt.current?.focus({ preventScroll: true });
    }
  }, [busy, review.state]);
  const voiceLocked = toolCall.voicePermission && toolCall.voicePermission.phase !== "pending";
  // The card's own receipt outranks a permission receipt that says less than
  // it (#4629); every other receipt still says what happened: a voice refusal,
  // a posture denial, the host's expiry reason, a grant that overtook a
  // spoken stop. The host's settled review outranks an on-screen decision;
  // until it arrives, the decision is newer than an answer still in flight.
  // The client's turn-end guess ("no answer before the turn ended") is wrong
  // once this card answered, or once the host's review proves an answer:
  // only "declined" can also mean nobody answered.
  const permission = toolCall.voicePermission;
  const settled = ["updated", "declined", "stale", "invalid", "refused"].includes(review.state);
  const screenDecision =
    !!permission &&
    ((permission.phase === "granted" && !permission.heardAt) ||
      (permission.phase === "denied" && !permission.byVoice && !permission.postureDenied));
  const turnEndGuess =
    !!permission && permission.phase === "expired" && TURN_END_WORDS.includes(permission.word);
  const superseded =
    (screenDecision && settled) ||
    (turnEndGuess &&
      (sentState ? busy || review.state !== "pending" : settled && review.state !== "declined"));
  const voiceReceipt = voiceLocked && !superseded;
  function decide(approved: boolean) {
    if (
      voiceLocked ||
      !verified ||
      !current() ||
      busy ||
      sent.current ||
      review.state !== "pending" ||
      !onApproval
    )
      return;
    sent.current = true;
    // The answer names the request this card drew: the reply path sends nothing once the host made it another (#5560).
    if (onApproval(toolCall, approved) === false) {
      sent.current = false;
      return;
    }
    setSentState(true);
    explicit.current = true;
    setBusy(true);
    setReader(false);
    setReview((value) => ({
      ...value,
      state: "writing",
      message: approved ? "Writing the policy…" : "Recording the decline…",
    }));
  }
  const openFile = (opener: HTMLElement, keyboard: boolean) => {
    if (!current()) return;
    rememberFileEntry(root, opener, keyboard);
    root.stores.ui.getState().openPanel("files");
    void root.stores.file.getState().openFile(review.path);
  };
  const diffs = (
    <>
      <p className="text-xs">
        Changed sections:{" "}
        {review.sections.length ? review.sections.join(", ") : "frontmatter values unchanged"}.
      </p>
      <div className="max-h-80 min-w-0 overflow-auto">
        {review.frontmatterDiff ? (
          <DiffBlock tinted variant="inset" text={review.frontmatterDiff} />
        ) : (
          <p className="text-xs">Frontmatter bytes unchanged.</p>
        )}
      </div>
      <p className="text-xs">
        {review.bodyChanged ? "Body text changed." : "Body text unchanged."}
      </p>
      {review.bodyChanged && (
        <div className="[&_[role=button]]:min-h-11">
          <Disclosure label="Read body diff">
            <div className="max-h-80 min-w-0 overflow-auto">
              <DiffBlock tinted variant="inset" text={review.bodyDiff} />
            </div>
          </Disclosure>
        </div>
      )}
    </>
  );
  const pending = review.state === "pending" && !busy && !voiceLocked;
  return (
    <div
      data-policy-change
      data-policy-state={review.state}
      className="min-w-0 space-y-2 text-foreground"
      style={{ overflowWrap: "anywhere" }}
    >
      {pending ? (
        <div data-approval-card role="group" aria-label="Policy change proposed">
          <ApprovalCard
            tool="Policy change proposed"
            target={review.path}
            badge="Review policy"
            wrapHeader
            wrapActions
            diff=""
            risk=""
            allowLabel="Approve and write"
            denyLabel="Decline"
            onAllow={verified && !readError ? () => decide(true) : undefined}
            onDeny={verified && !readError ? () => decide(false) : undefined}
          >
            <p className="text-xs text-muted-foreground">Agent rationale</p>
            <blockquote className="text-sm">“{review.rationale}”</blockquote>
            <p className="font-mono text-xs">Exact base: {review.baseHash ?? "no policy file"}</p>
            {!verified ? (
              <p className="text-xs" role="status">
                Reading the complete proposal…
              </p>
            ) : (
              diffs
            )}
            {review.warnings.map((warning) => (
              <Callout key={warning} tone="gold" text={warning} />
            ))}
            {readError && <Callout tone="gold" text={readError} />}
            <Button
              label="Read full policy diff"
              tone="quiet"
              size="md"
              reach
              style={{ marginBlock: 8 }}
              onClick={() => {
                trigger.current = document.activeElement as HTMLElement;
                setReader(true);
              }}
            />
            {readError && (
              <Button
                label="Check again"
                tone="quiet"
                size="md"
                reach
                onClick={() => void check()}
              />
            )}
          </ApprovalCard>
          <span className="sr-only" role="status">
            Policy change proposed. Review before approving.
          </span>
        </div>
      ) : (
        <div
          ref={receipt}
          tabIndex={-1}
          data-policy-receipt
          className="rounded-md border border-border-subtle p-3 outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <p role="status" className="text-sm">
            {voiceReceipt
              ? toolCall.voicePermission?.word
              : busy
                ? review.message
                : readError || review.message}
          </p>
          <p className="font-mono text-xs">
            {review.state === "updated"
              ? `${review.baseHash ?? "defaults"} → ${review.proposedHash}`
              : `Based on ${review.baseHash ?? "no policy file"}`}
          </p>
          {review.state === "updated" && (
            <Button
              label="View policy"
              tone="quiet"
              size="md"
              reach
              onClick={() => {
                const opener = document.activeElement;
                if (opener instanceof HTMLElement)
                  openFile(opener, opener.matches(":focus-visible"));
              }}
            />
          )}
          {!busy && (review.state === "unknown" || readError) && (
            <Button
              label="Check again"
              tone="quiet"
              size="md"
              reach
              onClick={() => {
                explicit.current = true;
                void check();
              }}
            />
          )}
        </div>
      )}
      <Overlay
        open={reader}
        onClose={() => setReader(false)}
        variant="dialog"
        title="Policy diff"
        size="lg"
        initialFocus={heading}
        returnFocus={() => (trigger.current?.isConnected ? trigger.current : receipt.current)}
      >
        <h2 ref={heading} tabIndex={-1} className="text-lg">
          Review the exact policy changes
        </h2>
        <p className="font-mono text-xs">Base: {review.baseHash ?? "no policy file"}</p>
        {diffs}
      </Overlay>
    </div>
  );
}
