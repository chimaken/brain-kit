import type { ClientMessage, NetworkApprovalScope } from "@schlessera/brain-ui-sdk/protocol";
import { GOOGLE_NOTE_BODY_ALLOW, GOOGLE_NOTE_BODY_SCHEMA, GOOGLE_READ_APPROVAL_SCHEMA, GOOGLE_TRAINING_PROCEED, GOOGLE_TRAINING_WARNING_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { BrainUiRoot } from "../root.js";
import { awaitsDecision, offersAlwaysAllow, type PendingNetworkApproval, type ToolCall } from "../stores/chat-store.js";

/** The owner's answer on a Google read card (#5208): Google's value, and whether Brain keeps it for the session. */
export interface GoogleReadChoice { choice: string; forSession?: boolean }

/**
 * Don't send on Brain's training warning (#5127), as this screen records it.
 * Display only: the host receives a `tool_denial`, never this value.
 */
export const GOOGLE_TRAINING_DONT_SEND = "DONT_SEND";

/**
 * Don't write on Brain's note card (#5126), as this screen records it.
 * Display only: the host receives a `tool_denial`, never this value.
 */
export const GOOGLE_NOTE_DONT_WRITE = "DONT_WRITE";

/** Whether a Google card's recorded answer let the call go on: not Google's Don't allow, not the warning's Don't send, not the note card's Don't write. */
export const googleChoiceAllows = (choice: string): boolean => choice !== "DENY_ONCE" && choice !== GOOGLE_TRAINING_DONT_SEND && choice !== GOOGLE_NOTE_DONT_WRITE;

/**
 * Brain's own `google` cards, rather than Google's read approval: the training
 * warning (#5127) and the note card (#5126). Each takes one value that allows,
 * never for a session, and a denial; this screen records which by `decline`.
 */
function brainGoogleCard(tool: Pick<ToolCall, "approvalKind" | "input">): { allow: string; decline: string } | null {
  if (tool.approvalKind !== "google") return null;
  if (GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(tool.input).success) return { allow: GOOGLE_TRAINING_PROCEED, decline: GOOGLE_TRAINING_DONT_SEND };
  if (GOOGLE_NOTE_BODY_SCHEMA.safeParse(tool.input).success) return { allow: GOOGLE_NOTE_BODY_ALLOW, decline: GOOGLE_NOTE_DONT_WRITE };
  return null;
}

/**
 * The one frame a Google read card sends (#5208, #4207): exactly the value
 * the owner chose, which must be one this card offered, as `updatedInput`.
 * Brain's session choice sends Allow once and asks for the grant, and only
 * where the host offered it. Anything else sends nothing: the host would
 * refuse it and raise the card again.
 */
export function googleReadApprovalFrame(tool: ToolCall, answer: GoogleReadChoice): Extract<ClientMessage, { type: "tool_approval" }> | null {
  if (tool.approvalKind !== "google") return null;
  // Brain's own cards (#5127, #5126) answer their one value only, never for the session; the other choice is a denial.
  const brain = brainGoogleCard(tool);
  if (brain) {
    if (answer.choice !== brain.allow || answer.forSession) return null;
    return { type: "tool_approval", toolUseId: tool.id, updatedInput: { choice: brain.allow },
      ...(tool.approvalRevision ? { revision: tool.approvalRevision } : {}), ...(tool.approvalTurnId ? { turnId: tool.approvalTurnId } : {}), channel: "card" };
  }
  const card = GOOGLE_READ_APPROVAL_SCHEMA.safeParse(tool.input);
  if (!card.success || !card.data.choices.includes(answer.choice)) return null;
  if (answer.forSession && (answer.choice !== "ALLOW_ONCE" || !card.data.sessionGrant)) return null;
  return {
    type: "tool_approval",
    toolUseId: tool.id,
    updatedInput: { choice: answer.choice },
    ...(answer.forSession ? { forSession: true } : {}),
    ...(tool.approvalRevision ? { revision: tool.approvalRevision } : {}),
    ...(tool.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
    channel: "card",
  };
}

/** Existing card reply, guarded by the current shared request state. */
export function replyToToolApproval(root: BrainUiRoot, sessionId: string | null,
  send: (message: ClientMessage) => boolean, toolUseId: string, approved: boolean, always?: boolean, google?: GoogleReadChoice) {
  const chat = root.stores.chat.getState();
  const buffer = sessionId === null ? chat.draft : chat.buffers[sessionId];
  const pending = buffer?.messages.flatMap(message => message.toolCalls).find(tool => tool.id === toolUseId);
  if (!pending || !awaitsDecision(pending)) return false;
  // Brain's own cards (#5127, #5126): allowing sends its one value, declining a denial; this screen keeps which.
  const brain = brainGoogleCard(pending);
  if (brain) {
    const frame = approved ? googleReadApprovalFrame(pending, { choice: brain.allow }) : {
      type: "tool_denial" as const, toolUseId, message: "Denied by user",
      ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}), ...(pending.approvalTurnId ? { turnId: pending.approvalTurnId } : {}), channel: "card" as const };
    if (!frame || !send(frame)) return false;
    chat.resolveToolApproval(sessionId, toolUseId, approved, { choice: approved ? brain.allow : brain.decline });
    return true;
  }
  // A Google read card answers with one of its own choices, never a bare allow (#5208).
  if (pending.approvalKind === "google" && approved) {
    const frame = google ? googleReadApprovalFrame(pending, google) : null;
    if (!frame || !send(frame)) return false;
    chat.resolveToolApproval(sessionId, toolUseId, google!.choice !== "DENY_ONCE", google);
    return true;
  }
  const sent = approved
    ? send({
        type: "tool_approval",
        toolUseId,
        ...(always && offersAlwaysAllow(pending) ? { always: true } : {}),
        ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}),
        channel: "card",
      })
    : send({
        type: "tool_denial",
        toolUseId,
        message: "Denied by user",
        ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}),
        channel: "card",
      });
  // Preserve main's refused-send recovery: only accepted dispatch settles locally.
  if (sent) chat.resolveToolApproval(sessionId, toolUseId, approved);
  return sent;
}

/**
 * Host-owned network approval reply (#4967, #3595): echoes `revision` and
 * optional `networkScope`, marks the card `"sending"` (never optimistically
 * `"approved"`), and settles only when `tool_resolution` arrives from the host.
 */
export function replyToNetworkApproval(
  root: BrainUiRoot,
  sessionId: string | null,
  send: (message: ClientMessage) => boolean,
  item: Pick<PendingNetworkApproval, "toolUseId" | "turnId" | "revision" | "network" | "sending" | "readOnly">,
  decision: { approved: true; scope?: NetworkApprovalScope } | { approved: false; message?: string }
): boolean {
  if (item.sending || item.readOnly) return false;
  const chat = root.stores.chat.getState();
  const advertised = item.network?.scopes;
  let scope: NetworkApprovalScope | undefined;
  if (decision.approved && decision.scope !== undefined) {
    const valid =
      advertised !== undefined
      && advertised.includes(decision.scope)
      && !(item.network?.managedReference && decision.scope !== "once");
    if (!valid) return false;
    scope = decision.scope;
  }
  chat.markNetworkApprovalSending(sessionId, item.toolUseId, scope);
  const frame: ClientMessage = decision.approved
    ? {
        type: "tool_approval",
        toolUseId: item.toolUseId,
        ...(item.turnId ? { turnId: item.turnId } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        ...(scope ? { networkScope: scope } : {}),
        channel: "card",
      }
    : {
        type: "tool_denial",
        toolUseId: item.toolUseId,
        message: decision.message ?? "Denied by user",
        ...(item.turnId ? { turnId: item.turnId } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        channel: "card",
      };
  const sent = send(frame);
  if (!sent) {
    chat.resetNetworkApprovalSending(sessionId, item.toolUseId);
  }
  return sent;
}
