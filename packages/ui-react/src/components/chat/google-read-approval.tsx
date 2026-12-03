import { useRef } from "react";
import { Button, GoogleReadApprovalCard } from "@schlessera/brain-ui-kit";
import { GOOGLE_READ_APPROVAL_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import { awaitsDecision, type ToolCall } from "../../stores/chat-store.js";
import { focusAfterDecision } from "../../lib/single-key.js";
import type { GoogleReadChoice } from "../../lib/tool-approval.js";
import { useActiveChatTainted } from "./chat-policy.js";

/** A card's answer callback: the ordinary three arguments, and a Google read card's choice. `false` means nothing was sent. */
export type ApprovalHandler = (toolUseId: string, approved: boolean, always?: boolean, google?: GoogleReadChoice) => unknown;

/**
 * Google's approval of a read, in the transcript (#5208, #4207): the kit
 * card while it waits, answered with exactly the owner's choice, then its
 * one line. The host raises it under its own id, so it never shares a row
 * with the tool call that caused it, and no result ever follows it.
 */
export function GoogleReadApproval({ toolCall, onApproval }: { toolCall: ToolCall; onApproval?: ApprovalHandler }) {
  const tainted = useActiveChatTainted();
  const card = useRef<HTMLDivElement>(null);
  const decision = useRef({ id: toolCall.id, revision: toolCall.approvalRevision, sent: false });
  if (decision.current.id !== toolCall.id || decision.current.revision !== toolCall.approvalRevision) {
    decision.current = { id: toolCall.id, revision: toolCall.approvalRevision, sent: false };
  }
  const pending = awaitsDecision(toolCall);
  const request = GOOGLE_READ_APPROVAL_SCHEMA.safeParse(toolCall.input);

  function send(approved: boolean, google?: GoogleReadChoice) {
    if (!onApproval || decision.current.sent) return;
    decision.current.sent = true;
    const focused = document.activeElement;
    if (card.current) focusAfterDecision(card.current, "[data-approval-card]", "textarea[data-composer]");
    if (onApproval(toolCall.id, approved, undefined, google) === false) {
      decision.current.sent = false;
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
    }
  }

  if (!request.success) {
    // The host checks the payload before it raises the card, so this is a
    // client that cannot read it. It still lets the owner refuse.
    if (!pending) return null;
    return (
      <div ref={card} data-approval-card data-tool-use-id={toolCall.id} tabIndex={-1} className="rounded-md border border-border-subtle p-3 text-sm outline-none">
        <p className="mb-2 text-muted-foreground">Google asked to approve a mail read that this app cannot show.</p>
        <Button label="Don't allow" tone="danger" size="md" center block={false} style={{ minHeight: 44, minWidth: 96 }}
          onClick={onApproval ? () => send(false) : undefined} />
      </div>
    );
  }

  // How a card closed without an answer from here: a restored card's host fact
  // (D52 §4 R3), a live card's resolution, or, for a card that can no longer be
  // answered for a reason not recorded (a voice-held card), nothing claimed.
  const closed = toolCall.googleAnswer || pending ? undefined
    : toolCall.readOnly ?? toolCall.googleClosed ?? (toolCall.status === "pending_approval" ? "unlisted" : toolCall.status === "approved" ? "answered" : "ended");
  return (
    <div ref={card} data-approval-card={pending ? "" : undefined} data-google-read-row="" data-tool-use-id={toolCall.id} tabIndex={-1} className="rounded-[14px] outline-none">
      <GoogleReadApprovalCard
        request={request.data}
        tainted={tainted}
        answer={toolCall.googleAnswer}
        closed={closed}
        onAnswer={pending && onApproval ? (answer) => send(true, answer) : undefined}
      />
    </div>
  );
}
