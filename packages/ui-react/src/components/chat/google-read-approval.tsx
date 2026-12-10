import { useEffect, useRef, type KeyboardEvent } from "react";
import {
  GoogleNoteBodyCard,
  GoogleReadApprovalCard,
  GoogleTrainingWarningCard,
  GoogleUnreadableApprovalCard,
  googleApprovalKeys,
  type GoogleReadItem,
} from "@schlessera/brain-ui-kit";
import { googleReadCardName, googleReadSettledName } from "@schlessera/brain-ui-kit/internal";
import {
  GOOGLE_NOTE_BODY_ALLOW,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_PROCEED,
  GOOGLE_TRAINING_WARNING_SCHEMA,
  type GoogleReadApproval as GoogleReadApprovalPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { awaitsDecision, type ToolCall } from "../../stores/chat-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useFinePointer } from "../../hooks/use-fine-pointer.js";
import { focusAfterDecision, singleKey } from "../../lib/single-key.js";
import { useRefusedPressFocus } from "../../lib/refused-press-focus.js";
import {
  GOOGLE_NOTE_DONT_WRITE,
  GOOGLE_TRAINING_DONT_SEND,
  type GoogleReadChoice,
} from "../../lib/tool-approval.js";
import { useActiveChatTainted } from "./chat-policy.js";
import { gmailDate } from "./renderers/gmail-mapping.js";
import { getToolLabel, PlainInputView } from "./tool-views.js";

/**
 * The mail the host named for a thread or message read (#5268), in the kit's
 * terms: its strings passed on as written, for the kit to show inert, and its
 * instant formatted for the reader, with the time, as a message header is.
 */
export function googleReadItem(
  item: GoogleReadApprovalPayload["item"],
): GoogleReadItem | undefined {
  if (!item) return undefined;
  if (!item.known) return { known: false, reason: item.reason };
  return { ...item, date: gmailDate(item.date, { time: true }) };
}

/**
 * Whether a `google` request is drawn as a read card, by its own shape (#5353):
 * one that parses, or one that names itself a read (`request: "read"`) but
 * that this client cannot read, which gets the read card's refuse-only
 * fallback (#5366). A mail card's strict schema never carries `request`.
 * Brain's own cards, the training warning (#5127) and the note card (#5126),
 * are drawn here too, each as its own card.
 */
export function isGoogleReadRequest(input: unknown): boolean {
  return (
    GOOGLE_READ_APPROVAL_SCHEMA.safeParse(input).success ||
    GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(input).success ||
    GOOGLE_NOTE_BODY_SCHEMA.safeParse(input).success ||
    (typeof input === "object" &&
      input !== null &&
      (input as { request?: unknown }).request === "read")
  );
}

/**
 * A card's answer callback: the request the card drew, the ordinary answer, and a Google read card's
 * choice. `false` means nothing was sent. The reply path answers only that request (#5560).
 */
export type ApprovalHandler = (
  drawn: ToolCall,
  approved: boolean,
  always?: boolean,
  google?: GoogleReadChoice | boolean,
) => unknown;

/**
 * Google's approval of a read, in the transcript (#5208, #4207): the kit
 * card while it waits, answered with exactly the owner's choice, then its
 * one line. The host raises it under its own id, so it never shares a row
 * with the tool call that caused it, and no result ever follows it.
 */
export function GoogleReadApproval({
  toolCall,
  onApproval,
}: {
  toolCall: ToolCall;
  onApproval?: ApprovalHandler;
}) {
  const tainted = useActiveChatTainted();
  const keys = useUIStore((s) => s.singleKeyShortcuts);
  const printKeys = useFinePointer() && keys;
  const card = useRef<HTMLDivElement>(null);
  const keepFocus = useRefusedPressFocus(card);
  const decision = useRef({ id: toolCall.id, revision: toolCall.approvalRevision, sent: false });
  useEffect(() => {
    if (
      decision.current.id !== toolCall.id ||
      decision.current.revision !== toolCall.approvalRevision
    ) {
      decision.current = { id: toolCall.id, revision: toolCall.approvalRevision, sent: false };
    }
  }, [toolCall.id, toolCall.approvalRevision]);
  const pending = awaitsDecision(toolCall);
  const request = GOOGLE_READ_APPROVAL_SCHEMA.safeParse(toolCall.input);
  const training = GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(toolCall.input);
  const note = GOOGLE_NOTE_BODY_SCHEMA.safeParse(toolCall.input);

  function send(approved: boolean, google?: GoogleReadChoice | boolean) {
    if (
      decision.current.id !== toolCall.id ||
      decision.current.revision !== toolCall.approvalRevision
    ) {
      decision.current = { id: toolCall.id, revision: toolCall.approvalRevision, sent: false };
    }
    if (!onApproval || decision.current.sent) return;
    decision.current.sent = true;
    const focused = document.activeElement;
    if (card.current)
      focusAfterDecision(card.current, "[data-approval-card]", "textarea[data-composer]");
    if (onApproval(toolCall, approved, undefined, google) === false) {
      decision.current.sent = false;
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
      keepFocus();
    }
  }

  // How a card closed without an answer from here: a restored card's host fact
  // (D52 §4 R3) when it says more than "unlisted", else the host's resolution,
  // else nothing claimed (a voice-held card, or no record of why).
  const recovered =
    toolCall.readOnly && toolCall.readOnly !== "unlisted" ? toolCall.readOnly : undefined;
  const closed =
    toolCall.googleAnswer || pending
      ? undefined
      : (recovered ?? toolCall.googleClosed ?? "unlisted");

  // Brain's training warning (#5127): Proceed or Don't send, then one line.
  if (training.success) {
    const choice = toolCall.googleAnswer?.choice;
    const answer =
      choice === GOOGLE_TRAINING_PROCEED
        ? ("proceed" as const)
        : choice === GOOGLE_TRAINING_DONT_SEND
          ? ("decline" as const)
          : undefined;
    return (
      <div
        ref={card}
        data-approval-card={pending ? "" : undefined}
        data-google-training-row=""
        data-tool-use-id={toolCall.id}
        tabIndex={-1}
        className="rounded-[14px] outline-none"
      >
        <GoogleTrainingWarningCard
          recipient={training.data.recipient}
          account={training.data.account}
          answer={answer}
          closed={answer ? undefined : closed}
          onAnswer={
            pending && onApproval
              ? (chosen) =>
                  send(chosen === "proceed", {
                    choice:
                      chosen === "proceed" ? GOOGLE_TRAINING_PROCEED : GOOGLE_TRAINING_DONT_SEND,
                  })
              : undefined
          }
        />
      </div>
    );
  }

  // Brain's note card (#5126): the write it asks about, Write it once or Don't write, then one line.
  if (note.success) {
    const choice = toolCall.googleAnswer?.choice;
    const answer =
      choice === GOOGLE_NOTE_BODY_ALLOW
        ? ("write" as const)
        : choice === GOOGLE_NOTE_DONT_WRITE
          ? ("decline" as const)
          : undefined;
    return (
      <div
        ref={card}
        data-approval-card={pending ? "" : undefined}
        data-google-note-row=""
        data-tool-use-id={toolCall.id}
        tabIndex={-1}
        className="rounded-[14px] outline-none"
      >
        <GoogleNoteBodyCard
          check={note.data.check}
          record={note.data.record}
          path={note.data.path}
          words={note.data.words}
          preview={note.data.preview}
          omitted={note.data.omitted}
          answer={answer}
          closed={answer ? undefined : closed}
          onAnswer={
            pending && onApproval
              ? (chosen) =>
                  send(chosen === "write", {
                    choice: chosen === "write" ? GOOGLE_NOTE_BODY_ALLOW : GOOGLE_NOTE_DONT_WRITE,
                  })
              : undefined
          }
        />
      </div>
    );
  }

  if (!request.success) {
    // The host checks the payload before it raises the card, so this is a
    // client that cannot read it (#5483). It draws the kit's card for a Google
    // approval this app cannot read, as a request that does not name itself a
    // read gets (`ToolPermissionCard`): the raw input as plain text (#5560),
    // Don't allow with its printed key, and the restored chip. Its words claim
    // no sender and no cause, and nothing on it allows: `replyToToolApproval`
    // refuses any approval of it, and Don't allow sends one plain denial.
    if (!pending) return null;
    const deny = googleApprovalKeys("irreversible").deny;
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (!keys || singleKey(event) !== deny) return;
      event.preventDefault();
      send(false);
    };
    return (
      <div
        ref={card}
        data-approval-card
        data-tool-use-id={toolCall.id}
        role="group"
        aria-label={`Approval: ${getToolLabel(toolCall.name)}`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        style={{ overflowWrap: "anywhere" }}
      >
        <GoogleUnreadableApprovalCard
          restored={toolCall.restored}
          {...(printKeys ? { shortcuts: { deny } } : {})}
          onDeny={onApproval ? () => send(false) : undefined}
        >
          <PlainInputView input={toolCall.input} />
        </GoogleUnreadableApprovalCard>
      </div>
    );
  }

  const settled = toolCall.googleAnswer ?? closed;
  // Focus can come back here after a refused press (`useRefusedPressFocus`), so it is a group named
  // as the read card is (#5579): while it asks, by its question; once the card settles, by its outcome
  // and what was read (#5588), so the transcript never reads an answered card as still asking.
  return (
    <div
      ref={card}
      data-approval-card={pending ? "" : undefined}
      data-google-read-row=""
      data-tool-use-id={toolCall.id}
      tabIndex={-1}
      className="rounded-[14px] outline-none"
      role="group"
      aria-label={
        settled
          ? googleReadSettledName(request.data, settled)
          : googleReadCardName(request.data.operation)
      }
    >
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
