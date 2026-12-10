import { useRef } from "react";
import { Button, GoogleNoteBodyCard, GoogleReadApprovalCard, GoogleTrainingWarningCard, type GoogleReadItem } from "@schlessera/brain-ui-kit";
import { GOOGLE_NOTE_BODY_ALLOW, GOOGLE_NOTE_BODY_SCHEMA, GOOGLE_READ_APPROVAL_SCHEMA, GOOGLE_TRAINING_PROCEED, GOOGLE_TRAINING_WARNING_SCHEMA,
  type GoogleReadApproval as GoogleReadApprovalPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import { awaitsDecision, type ToolCall } from "../../stores/chat-store.js";
import { focusAfterDecision } from "../../lib/single-key.js";
import { GOOGLE_NOTE_DONT_WRITE, GOOGLE_TRAINING_DONT_SEND, type GoogleReadChoice } from "../../lib/tool-approval.js";
import { useActiveChatTainted } from "./chat-policy.js";
import { gmailDate } from "./renderers/gmail-mapping.js";

/**
 * The mail the host named for a thread or message read (#5268), in the kit's
 * terms: its strings passed on as written, for the kit to show inert, and its
 * instant formatted for the reader, with the time, as a message header is.
 */
export function googleReadItem(item: GoogleReadApprovalPayload["item"]): GoogleReadItem | undefined {
  if (!item) return undefined;
  if (!item.known) return { known: false, reason: item.reason };
  return { ...item, date: gmailDate(item.date, { time: true }) };
}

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
  const training = GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(toolCall.input);
  const note = GOOGLE_NOTE_BODY_SCHEMA.safeParse(toolCall.input);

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

  // How a card closed without an answer from here: a restored card's host fact
  // (D52 §4 R3) when it says more than "unlisted", else the host's resolution,
  // else nothing claimed (a voice-held card, or no record of why).
  const recovered = toolCall.readOnly && toolCall.readOnly !== "unlisted" ? toolCall.readOnly : undefined;
  const closed = toolCall.googleAnswer || pending ? undefined : recovered ?? toolCall.googleClosed ?? "unlisted";

  // Brain's training warning (#5127): Proceed or Don't send, then one line.
  if (training.success) {
    const choice = toolCall.googleAnswer?.choice;
    const answer = choice === GOOGLE_TRAINING_PROCEED ? "proceed" as const : choice === GOOGLE_TRAINING_DONT_SEND ? "decline" as const : undefined;
    return (
      <div ref={card} data-approval-card={pending ? "" : undefined} data-google-training-row="" data-tool-use-id={toolCall.id} tabIndex={-1} className="rounded-[14px] outline-none">
        <GoogleTrainingWarningCard
          recipient={training.data.recipient}
          account={training.data.account}
          answer={answer}
          closed={answer ? undefined : closed}
          onAnswer={pending && onApproval ? (chosen) => send(chosen === "proceed", { choice: chosen === "proceed" ? GOOGLE_TRAINING_PROCEED : GOOGLE_TRAINING_DONT_SEND }) : undefined}
        />
      </div>
    );
  }

  // Brain's note card (#5126): the write it asks about, Write it once or Don't write, then one line.
  if (note.success) {
    const choice = toolCall.googleAnswer?.choice;
    const answer = choice === GOOGLE_NOTE_BODY_ALLOW ? "write" as const : choice === GOOGLE_NOTE_DONT_WRITE ? "decline" as const : undefined;
    return (
      <div ref={card} data-approval-card={pending ? "" : undefined} data-google-note-row="" data-tool-use-id={toolCall.id} tabIndex={-1} className="rounded-[14px] outline-none">
        <GoogleNoteBodyCard
          check={note.data.check}
          path={note.data.path}
          words={note.data.words}
          preview={note.data.preview}
          omitted={note.data.omitted}
          answer={answer}
          closed={answer ? undefined : closed}
          onAnswer={pending && onApproval ? (chosen) => send(chosen === "write", { choice: chosen === "write" ? GOOGLE_NOTE_BODY_ALLOW : GOOGLE_NOTE_DONT_WRITE }) : undefined}
        />
      </div>
    );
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

  return (
    <div ref={card} data-approval-card={pending ? "" : undefined} data-google-read-row="" data-tool-use-id={toolCall.id} tabIndex={-1} className="rounded-[14px] outline-none">
      <GoogleReadApprovalCard
        request={request.data}
        item={googleReadItem(request.data.item)}
        tainted={tainted}
        answer={toolCall.googleAnswer}
        closed={closed}
        onAnswer={pending && onApproval ? (answer) => send(true, answer) : undefined}
      />
    </div>
  );
}
