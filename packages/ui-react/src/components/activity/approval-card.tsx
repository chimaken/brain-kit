import { googleMailApprovalProps } from "../chat/google-mail-approval.js";
import {
  ActionCard,
  Button,
  GoogleNoteBodyCard,
  GoogleReadApprovalCard,
  GoogleMailApprovalCard,
  GoogleTrainingWarningCard,
  GoogleUnreadableApprovalCard,
  googleApprovalKeys,
} from "@schlessera/brain-ui-kit";
import { googleReadCardName, guardApprovalActivation } from "@schlessera/brain-ui-kit/internal";
import { useRef, type KeyboardEvent } from "react";
import type { ClientMessage, NetworkApprovalScope } from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  GOOGLE_NOTE_BODY_ALLOW,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_PROCEED,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  GOOGLE_NOTE_DONT_WRITE,
  GOOGLE_TRAINING_DONT_SEND,
  googleReadApprovalFrame,
  type GoogleReadChoice,
} from "../../lib/tool-approval.js";
import { offersAlwaysAllow, type ToolCall } from "../../stores/chat-store.js";
import { formatNetworkOriginLabel } from "../../stores/chat-slices/approvals.js";
import { focusAfterDecision, singleKey } from "../../lib/single-key.js";
import { useRefusedPressFocus } from "../../lib/refused-press-focus.js";
import { effectOf, getToolLabel, getToolSummary, PlainInputView } from "../chat/tool-views.js";
import { googleReadItem } from "../chat/google-read-approval.js";
import { KeyCap } from "../layout/key-cap.js";
import { useFinePointer } from "../../hooks/use-fine-pointer.js";

/**
 * A pending tool approval as an Actions-pane card (D37): the transcript copy
 * and this row are the same item in two places, and deciding either
 * resolves both. The kit `ActionCard kind="approval"` carries the bold
 * border that says "a run is stopped on this"; the buttons are the same
 * three the transcript draws, with the same keys — `a` / `d` while the card
 * holds focus, printed on the buttons, and "Always allow" deliberately
 * without one, carrying its `write_policy` effect chip instead. The hint
 * is printed only while a fine pointer is present (#86); the letters follow
 * `keys` alone, so a paired keyboard works even if the pointer query stays coarse.
 *
 * The buttons follow the kit `ApprovalCard`'s rule (seventh drop, ruling 10):
 * Allow takes the remaining width, Deny is content-sized with a 96 x 44 floor
 * so it can never become a sliver, and no even split claims the two answers
 * are equally likely. The title — the tool and its target — is the kit
 * `ActionCard`'s, which wraps; the target is the record and never truncates.
 */
const ALLOW_MOUNT = { flex: "1 1 auto", minWidth: 0, width: "auto" } as const;
const DENY_MOUNT = { flex: "0 0 auto", minWidth: 96, minHeight: 44, width: "auto" } as const;
interface ApprovalCardProps {
  tool: ToolCall;
  /** Where it came from, for the foot line. */
  origin: string;
  keys: boolean;
  /** The card's chat is known to be restricted: a Google read card carries the banner (#5208). */
  tainted?: boolean;
  /** False means the answer was not sent; keep the original control focused. */
  onDecide: (
    approved: boolean,
    always?: boolean,
    networkScope?: NetworkApprovalScope,
    google?: GoogleReadChoice | boolean,
  ) => boolean | void;
}

/** What a Google read card's receipt says (#5208): the answer, not a bare "Allowed". */
function googleReceipt(google: GoogleReadChoice): string {
  if (google.forSession) return "Allowed for this session";
  if (google.choice === "ALLOW_ONCE") return "Allowed once";
  if (google.choice === "DENY_ONCE") return "Not allowed";
  if (google.choice === GOOGLE_TRAINING_PROCEED) return "Confirmed";
  if (google.choice === GOOGLE_NOTE_BODY_ALLOW) return "Written once";
  return google.choice.endsWith("_ALWAYS") ? "Always allowed" : "Answered";
}

const APPROVAL_CARD = "[data-approval-card]";

/** What the printed `a` hint calls the choice `a` makes: the narrowest scope the card offers, or a plain allow. */
const NARROWEST_HINT: Record<NetworkApprovalScope | "none", string> = {
  once: "allow once",
  origin: "allow this site",
  session: "allow all sites",
  none: "allow",
};

/**
 * What a decision on an Actions card prints and sends. The receipt follows
 * what the card was allowed to offer, not the click (#147, #3595): "Always
 * allowed" claims a policy write, and unadvertised network scopes are neither
 * printed nor sent. A card no longer in the list (`tool` undefined) offered nothing.
 */
export function approvalOutcome(
  tool: ToolCall | undefined,
  toolUseId: string,
  approved: boolean,
  asked?: boolean,
  requestedScope?: NetworkApprovalScope,
  google?: GoogleReadChoice | boolean,
): {
  receipt: { text: string; target: string; effect: string };
  frame: Extract<ClientMessage, { type: "tool_approval" | "tool_denial" }> | null;
} {
  // Brain's own cards, the training warning (#5127) and the note card (#5126), are no unreadable cards: their one allowing
  // value answers as a read card's choice does, and Don't send or Don't write is the plain denial below.
  const training =
    tool?.approvalKind === "google" &&
    (GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(tool.input).success ||
      GOOGLE_NOTE_BODY_SCHEMA.safeParse(tool.input).success);
  // A Google read card answers with exactly one of its own choices (#5208); a bare allow sends nothing.
  if (
    approved &&
    tool?.approvalKind === "google" &&
    (training || GOOGLE_READ_APPROVAL_SCHEMA.safeParse(tool.input).success)
  ) {
    const answer = typeof google === "object" ? google : undefined;
    return {
      receipt: {
        text: answer ? googleReceipt(answer) : "Allowed",
        target: tool.name,
        effect: "google_read",
      },
      frame: answer ? googleReadApprovalFrame(tool, answer) : null,
    };
  }
  const mail =
    tool?.approvalKind === "google" &&
    !training &&
    !GOOGLE_READ_APPROVAL_SCHEMA.safeParse(tool.input).success
      ? GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(tool.input)
      : null;
  // A card this client reads as neither shape can still be refused (#5366): its plain
  // denial is the generic one below. Nothing allows it, as the host refuses any approval of it.
  if (tool && mail && (typeof google === "object" || (!mail.success && approved)))
    return {
      receipt: { text: "Not answered", target: tool.name, effect: "google_write" },
      frame: null,
    };
  if (tool && mail?.success) {
    const standing =
      approved && mail.data.effect === "reversible" && !(asked && google === true)
        ? mail.data.tainted
          ? google === true && mail.data.offers.allow_for_session
            ? { forSession: true as const }
            : {}
          : asked && mail.data.offers.allow_always
            ? { always: true as const }
            : {}
        : {};
    return {
      receipt: {
        text: !approved
          ? "Denied"
          : "forSession" in standing
            ? "Allowed for this session"
            : "always" in standing
              ? "Always allowed"
              : "Allowed once",
        target: tool.name,
        effect: "google_write",
      },
      frame: approved
        ? {
            type: "tool_approval",
            toolUseId,
            ...standing,
            channel: "card",
            ...(tool.approvalRevision ? { revision: tool.approvalRevision } : {}),
            ...(tool.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
          }
        : {
            type: "tool_denial",
            toolUseId,
            message: "Denied by user",
            channel: "card",
            ...(tool.approvalRevision ? { revision: tool.approvalRevision } : {}),
            ...(tool.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
          },
    };
  }
  const always = approved && asked === true && tool !== undefined && offersAlwaysAllow(tool);
  const advertisedScopes = tool?.approvalNetwork?.scopes;
  const scopeValid =
    !approved ||
    requestedScope === undefined ||
    (advertisedScopes !== undefined &&
      advertisedScopes.includes(requestedScope) &&
      !(tool?.approvalNetwork?.managedReference && requestedScope !== "once"));
  const networkScope = approved && scopeValid ? requestedScope : undefined;
  const revision = tool?.approvalRevision;
  const targetName =
    tool?.approvalNetwork || tool?.approvalOrigin
      ? formatNetworkOriginLabel(tool.approvalOrigin, tool.approvalNetwork, tool.input)
      : tool
        ? tool.name
        : toolUseId;
  const text = !approved
    ? "Denied"
    : networkScope === "once"
      ? "Allowed once"
      : networkScope === "origin"
        ? `Allowed · ${targetName} · this chat`
        : networkScope === "session"
          ? "Allowed · all sites · this chat"
          : always
            ? "Always allowed"
            : "Allowed";
  return {
    receipt: {
      text,
      target: targetName,
      effect: always
        ? "write_policy"
        : networkScope
          ? `network_${networkScope}`
          : approved
            ? "tool_approval"
            : "tool_denial",
    },
    // Every decision on this surface is made on the card (#113, #4966, #3595).
    // Never downgrade an unadvertised scope into a legacy unscoped approval (#3595).
    frame: !scopeValid
      ? null
      : approved
        ? {
            type: "tool_approval",
            toolUseId,
            ...(always ? { always: true } : {}),
            ...(revision ? { revision } : {}),
            ...(networkScope ? { networkScope } : {}),
            ...(tool?.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
            channel: "card",
          }
        : {
            type: "tool_denial",
            toolUseId,
            message: "Denied by user",
            ...(revision ? { revision } : {}),
            ...(tool?.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
            channel: "card",
          },
  };
}

export function ApprovalCard(p: ApprovalCardProps) {
  const label = getToolLabel(p.tool.name);
  const summary = getToolSummary(p.tool);
  const finePointer = useFinePointer();
  const printKeys = p.keys && finePointer;
  const networkOffer = p.tool.approvalNetwork;
  const networkScopes: readonly NetworkApprovalScope[] | undefined = networkOffer
    ? networkOffer.managedReference
      ? ["once"]
      : networkOffer.scopes.length > 0
        ? networkOffer.scopes
        : undefined
    : undefined;
  const networkLabel =
    networkOffer || p.tool.approvalOrigin
      ? formatNetworkOriginLabel(p.tool.approvalOrigin, networkOffer, p.tool.input)
      : undefined;
  const sending = p.tool.approvalSending === true;
  // Keyboard shortcut `a` stays the narrowest advertised choice: once < origin < session (#3595).
  // The printed hint names this same choice.
  const narrowest: NetworkApprovalScope | undefined = networkScopes?.includes("once")
    ? "once"
    : networkScopes?.includes("origin")
      ? "origin"
      : networkScopes?.includes("session")
        ? "session"
        : undefined;
  const root = useRef<HTMLDivElement>(null);
  const keepFocus = useRefusedPressFocus(root);
  function decide(
    card: HTMLElement | null,
    approved: boolean,
    always?: boolean,
    networkScope?: NetworkApprovalScope,
    google?: GoogleReadChoice | boolean,
  ) {
    if (sending) return;
    const focused = document.activeElement;
    if (card) focusAfterDecision(card, APPROVAL_CARD, "[data-needs-you-heading]");
    if (p.onDecide(approved, always, networkScope, google) === false) {
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
      keepFocus();
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!p.keys || sending) return;
    const key = singleKey(event);
    if (key !== "a" && key !== "d") return;
    event.preventDefault();
    if (key === "a") {
      decide(event.currentTarget, true, undefined, narrowest);
    } else {
      decide(event.currentTarget, false);
    }
  }
  if (p.tool.approvalKind === "google") {
    // Brain's training warning (#5127): the transcript's card, Proceed or Don't send; no single-key answers.
    const training = GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(p.tool.input);
    if (training.success)
      return (
        <div
          data-approval-card=""
          tabIndex={-1}
          className="flex flex-col gap-1 rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <GoogleTrainingWarningCard
            recipient={training.data.recipient}
            account={training.data.account}
            onAnswer={
              sending
                ? undefined
                : (answer) =>
                    decide(cardOf(), answer === "proceed", undefined, undefined, {
                      choice:
                        answer === "proceed" ? GOOGLE_TRAINING_PROCEED : GOOGLE_TRAINING_DONT_SEND,
                    })
            }
          />
          <span className="px-1 text-[11px] text-muted-foreground">{p.origin}</span>
        </div>
      );
    // Brain's note card (#5126): the transcript's card, the write it shows included; Write it once or Don't write; no single-key answers.
    const note = GOOGLE_NOTE_BODY_SCHEMA.safeParse(p.tool.input);
    if (note.success)
      return (
        <div
          data-approval-card=""
          tabIndex={-1}
          className="flex flex-col gap-1 rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <GoogleNoteBodyCard
            check={note.data.check}
            record={note.data.record}
            path={note.data.path}
            words={note.data.words}
            preview={note.data.preview}
            omitted={note.data.omitted}
            onAnswer={
              sending
                ? undefined
                : (answer) =>
                    decide(cardOf(), answer === "write", undefined, undefined, {
                      choice: answer === "write" ? GOOGLE_NOTE_BODY_ALLOW : GOOGLE_NOTE_DONT_WRITE,
                    })
            }
          />
          <span className="px-1 text-[11px] text-muted-foreground">{p.origin}</span>
        </div>
      );
    const request = GOOGLE_READ_APPROVAL_SCHEMA.safeParse(p.tool.input);
    const mail = GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(p.tool.input);
    if (!request.success && !mail.success) {
      // A Google request this client reads as neither a read nor a mail write
      // (#5548) gets the kit card the chat draws for it (#5483): its raw input
      // as plain text (#5560), Don't allow with its printed and bound `d`, and
      // the restored chip. Nothing on it allows, and `approvalOutcome` sends no
      // approval of it: Don't allow sends the chat's one plain denial.
      const deny = googleApprovalKeys("irreversible").deny;
      const onUnreadableKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!p.keys || sending || singleKey(event) !== deny) return;
        event.preventDefault();
        decide(event.currentTarget, false);
      };
      return (
        <div
          ref={root}
          data-approval-card=""
          role="group"
          aria-label={`Approval: ${label}`}
          tabIndex={0}
          onKeyDown={onUnreadableKeyDown}
          className="flex flex-col gap-1 rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          <GoogleUnreadableApprovalCard
            restored={p.tool.restored}
            {...(printKeys ? { shortcuts: { deny } } : {})}
            onDeny={sending ? undefined : () => decide(cardOf(), false)}
          >
            <PlainInputView input={p.tool.input} />
          </GoogleUnreadableApprovalCard>
          <span className="px-1 text-[11px] text-muted-foreground">{p.origin}</span>
        </div>
      );
    }
    // The same card the transcript draws (D37), with every choice Google offers. A read card answers
    // only with Google's choices. A mail card also answers to the keys the chat binds for it
    // (`googleApprovalKeys`), and prints them only where the chat does: with a fine pointer (#5560).
    const mailKeys = mail.success ? googleApprovalKeys(mail.data.effect) : null;
    const onMailKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (!mailKeys || !p.keys || sending) return;
      const key = singleKey(event);
      if (key === null || (key !== mailKeys.allow && key !== mailKeys.deny)) return;
      event.preventDefault();
      decide(event.currentTarget, key === mailKeys.allow);
    };
    // Focus can come back here after a refused press, so it is a group named as the card it holds:
    // the read card's question, or the approval of the mail write's tool (#5579).
    return (
      <div
        ref={root}
        data-approval-card=""
        tabIndex={-1}
        onKeyDown={mailKeys ? onMailKeyDown : undefined}
        role="group"
        aria-label={
          request.success ? googleReadCardName(request.data.operation) : `Approval: ${label}`
        }
        className="flex flex-col gap-1 rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        {request.success ? (
          <GoogleReadApprovalCard
            request={request.data}
            item={googleReadItem(request.data.item)}
            tainted={p.tainted}
            onAnswer={
              sending ? undefined : (answer) => decide(cardOf(), true, undefined, undefined, answer)
            }
          />
        ) : mail.success ? (
          <GoogleMailApprovalCard
            {...googleMailApprovalProps(mail.data)}
            shortcuts={printKeys}
            onAllow={sending ? undefined : () => decide(cardOf(), true)}
            onDeny={sending ? undefined : () => decide(cardOf(), false)}
            {...(!sending &&
            mail.data.effect === "reversible" &&
            (mail.data.tainted ? mail.data.offers.allow_for_session : mail.data.offers.allow_always)
              ? {
                  onStanding: () =>
                    mail.data.tainted
                      ? decide(cardOf(), true, undefined, undefined, true)
                      : decide(cardOf(), true, true),
                }
              : {})}
          />
        ) : null}
        <span className="px-1 text-[11px] text-muted-foreground">{p.origin}</span>
      </div>
    );
  }
  return (
    // Its buttons are the pane's own, so Enter and Space are guarded here, as the kit's approval cards guard theirs (#5560).
    <div
      ref={root}
      data-approval-card=""
      role="group"
      aria-label={`Approval: ${label}`}
      tabIndex={0}
      onKeyDownCapture={guardApprovalActivation}
      onKeyDown={onKeyDown}
      className="rounded-[14px] outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
    >
      <ActionCard
        kind="approval"
        kindLabel={sending ? "Sending…" : "Live approval"}
        title={
          networkLabel ? `Network · ${networkLabel}` : summary ? `${label} · ${summary}` : label
        }
        rightMeta={sending ? "waiting on host" : "blocks a run"}
        rightMetaTone={sending ? "neutral" : "red"}
        {...(effectOf(p.tool) ? { body: effectOf(p.tool) } : {})}
        footMeta={p.origin}
        footDot="amber"
        footPulse={!sending}
        chevron={false}
      >
        <div className="mt-2 flex flex-wrap gap-2">
          {networkScopes ? (
            <>
              {networkScopes.includes("once") && (
                <Button
                  label={sending ? "Sending…" : "Allow once"}
                  icon="confirm"
                  tone="primary"
                  size="sm"
                  center
                  block={false}
                  disabled={sending}
                  style={{ ...ALLOW_MOUNT, minHeight: 44 }}
                  onClick={() => decide(cardOf(), true, undefined, "once")}
                />
              )}
              {!networkOffer?.managedReference && networkScopes.includes("origin") && (
                <Button
                  label={`Allow ${networkLabel} for this chat`}
                  tone="quiet"
                  size="sm"
                  block={false}
                  disabled={sending}
                  style={{
                    minHeight: 44,
                    maxWidth: "100%",
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                    textAlign: "left",
                  }}
                  onClick={() => decide(cardOf(), true, undefined, "origin")}
                />
              )}
              {!networkOffer?.managedReference && networkScopes.includes("session") && (
                <Button
                  label="Allow all sites for this chat"
                  tone="quiet"
                  size="sm"
                  block={false}
                  disabled={sending}
                  style={{ minHeight: 44 }}
                  onClick={() => decide(cardOf(), true, undefined, "session")}
                />
              )}
              <Button
                label="Deny"
                icon="deny"
                tone="danger"
                size="sm"
                center
                block={false}
                disabled={sending}
                style={DENY_MOUNT}
                onClick={() => decide(cardOf(), false)}
              />
            </>
          ) : (
            <>
              <Button
                label={sending ? "Sending…" : "Allow"}
                icon="confirm"
                tone="primary"
                size="sm"
                center
                block={false}
                disabled={sending}
                style={ALLOW_MOUNT}
                onClick={() => decide(cardOf(), true)}
              />
              {offersAlwaysAllow(p.tool) && (
                <Button
                  label="Always allow"
                  effect="write_policy"
                  tone="ghost"
                  size="sm"
                  block={false}
                  disabled={sending}
                  onClick={() => decide(cardOf(), true, true)}
                />
              )}
              <Button
                label="Deny"
                icon="deny"
                tone="danger"
                size="sm"
                center
                block={false}
                disabled={sending}
                style={DENY_MOUNT}
                onClick={() => decide(cardOf(), false)}
              />
            </>
          )}
          {printKeys && (
            <span
              className="ml-auto flex items-center gap-2 text-[10px] text-muted-foreground"
              aria-hidden="true"
            >
              <span>
                {NARROWEST_HINT[narrowest ?? "none"]} <KeyCap>a</KeyCap>
              </span>
              <span>
                deny <KeyCap>d</KeyCap>
              </span>
            </span>
          )}
        </div>
      </ActionCard>
    </div>
  );
  function cardOf(): HTMLElement | null {
    return (document.activeElement as HTMLElement | null)?.closest(APPROVAL_CARD) ?? null;
  }
}
