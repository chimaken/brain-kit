import type { ClientMessage, NetworkApprovalScope } from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  GOOGLE_NOTE_BODY_ALLOW,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_PROCEED,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { BrainUiRoot } from "../root.js";
import {
  offersAlwaysAllow,
  pendingApprovals,
  type ChatState,
  type PendingNetworkApproval,
  type ToolCall,
} from "../stores/chat-store.js";

/** The owner's answer on a Google read card (#5208): Google's value, and whether Brain keeps it for the session. */
export interface GoogleReadChoice {
  choice: string;
  forSession?: boolean;
}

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
export const googleChoiceAllows = (choice: string): boolean =>
  choice !== "DENY_ONCE" &&
  choice !== GOOGLE_TRAINING_DONT_SEND &&
  choice !== GOOGLE_NOTE_DONT_WRITE;

/**
 * Brain's own `google` cards, rather than Google's read approval: the training
 * warning (#5127) and the note card (#5126). Each takes one value that allows,
 * never for a session, and a denial; this screen records which by `decline`.
 */
function brainGoogleCard(
  tool: Pick<ToolCall, "approvalKind" | "input">,
): { allow: string; decline: string } | null {
  if (tool.approvalKind !== "google") return null;
  if (GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(tool.input).success)
    return { allow: GOOGLE_TRAINING_PROCEED, decline: GOOGLE_TRAINING_DONT_SEND };
  if (GOOGLE_NOTE_BODY_SCHEMA.safeParse(tool.input).success)
    return { allow: GOOGLE_NOTE_BODY_ALLOW, decline: GOOGLE_NOTE_DONT_WRITE };
  return null;
}

/**
 * The one frame a Google read card sends (#5208, #4207): exactly the value
 * the owner chose, which must be one this card offered, as `updatedInput`.
 * Brain's session choice sends Allow once and asks for the grant, and only
 * where the host offered it. Anything else sends nothing: the host would
 * refuse it and raise the card again.
 */
export function googleReadApprovalFrame(
  tool: ToolCall,
  answer: GoogleReadChoice,
): Extract<ClientMessage, { type: "tool_approval" }> | null {
  if (tool.approvalKind !== "google") return null;
  // Brain's own cards (#5127, #5126) answer their one value only, never for the session; the other choice is a denial.
  const brain = brainGoogleCard(tool);
  if (brain) {
    if (answer.choice !== brain.allow || answer.forSession) return null;
    return {
      type: "tool_approval",
      toolUseId: tool.id,
      updatedInput: { choice: brain.allow },
      ...(tool.approvalRevision ? { revision: tool.approvalRevision } : {}),
      ...(tool.approvalTurnId ? { turnId: tool.approvalTurnId } : {}),
      channel: "card",
    };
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

/**
 * Whether two JSON values are the same value (#5560): an object's fields in
 * any order, and a field whose value is `undefined` counted as absent, as it
 * is once sent. A part both sides share compares by reference in one step, so
 * an unchanged input costs nothing however large it is. The walk keeps its own
 * stack, so no depth of nesting can exhaust the call stack. The values are
 * JSON the host sent, so they hold no cycles.
 */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  const pairs: Array<[unknown, unknown]> = [[a, b]];
  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    const [x, y] = pair;
    if (x === y) continue;
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) pairs.push([x[i], y[i]]);
      continue;
    }
    const left = x as Record<string, unknown>,
      right = y as Record<string, unknown>;
    const keys = Object.keys(left).filter((key) => left[key] !== undefined);
    if (keys.length !== Object.keys(right).filter((key) => right[key] !== undefined).length)
      return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      pairs.push([left[key], right[key]]);
    }
  }
  return true;
}

/** What makes a pending approval one request: its tool, its kind, the host's revision and its input. */
type ApprovalRequest = Pick<ToolCall, "name" | "approvalKind" | "approvalRevision" | "input">;

/**
 * Whether the request pending now is the one a card drew (#5560). The host
 * can raise another request under the same id (a new revision, another tool
 * or kind, other input), and a press on the card drawn for the old one must
 * not answer it. A request raised again with the same content is the same
 * request, however its input's fields are ordered (`sameJsonValue`).
 */
export function sameApprovalRequest(current: ApprovalRequest, drawn: ApprovalRequest): boolean {
  return (
    current.name === drawn.name &&
    current.approvalKind === drawn.approvalKind &&
    current.approvalRevision === drawn.approvalRevision &&
    sameJsonValue(current.input, drawn.input)
  );
}

/**
 * The request a card drew, as it stands when the press is sent (#5560): read
 * from the store, never from the render's copy. It is null, and the press
 * sends nothing, when the request is no longer waiting on a decision, when its
 * answer is already on its way, or when the host made it another request
 * (`sameApprovalRequest`). The chat's reply path (`replyToToolApproval`) and
 * the Actions pane (`decideApproval`, packages/ui-react/src/components/activity/activity-page.tsx)
 * both answer through it.
 */
export function currentApproval(
  state: Pick<ChatState, "buffers" | "draft">,
  key: string | null,
  drawn: ToolCall,
): ToolCall | null {
  const tool = pendingApprovals(state).find(
    (pending) => pending.key === key && pending.tool.id === drawn.id,
  )?.tool;
  return tool && !tool.approvalSending && sameApprovalRequest(tool, drawn) ? tool : null;
}

/**
 * A card's reply, sent only to the request the card drew (`drawn`) and only
 * while it is still the one pending (`currentApproval`).
 */
export function replyToToolApproval(
  root: BrainUiRoot,
  sessionId: string | null,
  send: (message: ClientMessage) => boolean,
  drawn: ToolCall,
  approved: boolean,
  always?: boolean,
  choice?: GoogleReadChoice | boolean,
) {
  const chat = root.stores.chat.getState();
  const pending = currentApproval(chat, sessionId, drawn);
  if (!pending) return false;
  const toolUseId = pending.id;
  // Brain's own cards (#5127, #5126): allowing sends its one value, declining a denial; this screen keeps which.
  const brain = brainGoogleCard(pending);
  if (brain) {
    const frame = approved
      ? googleReadApprovalFrame(pending, { choice: brain.allow })
      : {
          type: "tool_denial" as const,
          toolUseId,
          message: "Denied by user",
          ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}),
          ...(pending.approvalTurnId ? { turnId: pending.approvalTurnId } : {}),
          channel: "card" as const,
        };
    if (!frame || !send(frame)) return false;
    chat.resolveToolApproval(sessionId, toolUseId, approved, {
      choice: approved ? brain.allow : brain.decline,
    });
    return true;
  }
  const google = typeof choice === "object" ? choice : undefined;
  const forSession = typeof choice === "boolean" ? choice : undefined;
  const mail =
    pending.approvalKind === "google" ? GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(pending.input) : null;
  if (
    pending.approvalKind === "google" &&
    google &&
    !GOOGLE_READ_APPROVAL_SCHEMA.safeParse(pending.input).success
  )
    return false;
  // Nothing allows a Google request this client reads as neither a read nor a mail write (#5471).
  // The host refuses any approval of it (`handleToolApproval`, packages/ui-server/src/ws/handlers/tool-permission.ts),
  // so only its denial is sent.
  if (
    approved &&
    mail &&
    !mail.success &&
    !GOOGLE_READ_APPROVAL_SCHEMA.safeParse(pending.input).success
  )
    return false;
  // Revalidate at dispatch against the current request. Invalid, unoffered
  // or conflicting standing choices grant only once.
  const standing =
    mail?.success && mail.data.effect === "reversible" && !(always && forSession)
      ? mail.data.tainted
        ? forSession && mail.data.offers.allow_for_session
          ? { forSession: true as const }
          : {}
        : always && mail.data.offers.allow_always
          ? { always: true as const }
          : {}
      : {};
  // A Google read card answers with one of its own choices, never a bare allow (#5208).
  if (
    pending.approvalKind === "google" &&
    GOOGLE_READ_APPROVAL_SCHEMA.safeParse(pending.input).success &&
    approved
  ) {
    const frame = google ? googleReadApprovalFrame(pending, google) : null;
    if (!frame || !send(frame)) return false;
    chat.resolveToolApproval(sessionId, toolUseId, google!.choice !== "DENY_ONCE", google);
    return true;
  }
  const sent = approved
    ? send({
        type: "tool_approval",
        toolUseId,
        ...(pending.approvalKind === "google"
          ? standing
          : always && offersAlwaysAllow(pending)
            ? { always: true }
            : {}),
        ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}),
        ...(pending.approvalTurnId ? { turnId: pending.approvalTurnId } : {}),
        channel: "card",
      })
    : send({
        type: "tool_denial",
        toolUseId,
        message: "Denied by user",
        ...(pending.approvalRevision ? { revision: pending.approvalRevision } : {}),
        ...(pending.approvalTurnId ? { turnId: pending.approvalTurnId } : {}),
        channel: "card",
      });
  // Preserve main's refused-send recovery: only accepted dispatch settles locally.
  if (sent) chat.resolveToolApproval(sessionId, toolUseId, approved);
  return sent;
}

/** A network approval as a request (`sameApprovalRequest`): its tool, the host's revision and its input. */
function networkRequest(
  item: Pick<PendingNetworkApproval, "toolName" | "revision" | "input">,
): ApprovalRequest {
  return { name: item.toolName, approvalRevision: item.revision, input: item.input };
}

/**
 * Host-owned network approval reply (#4967, #3595): echoes `revision` and
 * optional `networkScope`, marks the card `"sending"` (never optimistically
 * `"approved"`), and settles only when `tool_resolution` arrives from the host.
 * Like a card's reply (#5560), it answers only the request the card drew
 * (`drawn`), as the store holds it now: nothing is sent once that request is
 * gone, read-only, already sending its answer, or another request.
 */
export function replyToNetworkApproval(
  root: BrainUiRoot,
  sessionId: string | null,
  send: (message: ClientMessage) => boolean,
  drawn: Pick<PendingNetworkApproval, "toolUseId" | "toolName" | "revision" | "input">,
  decision:
    | { approved: true; scope?: NetworkApprovalScope }
    | { approved: false; message?: string },
): boolean {
  const chat = root.stores.chat.getState();
  const buffer = sessionId === null ? chat.draft : chat.buffers[sessionId];
  const item = buffer?.networkApprovals?.find((pending) => pending.toolUseId === drawn.toolUseId);
  if (
    !item ||
    item.sending ||
    item.readOnly ||
    !sameApprovalRequest(networkRequest(item), networkRequest(drawn))
  )
    return false;
  const advertised = item.network?.scopes;
  let scope: NetworkApprovalScope | undefined;
  if (decision.approved && decision.scope !== undefined) {
    const valid =
      advertised !== undefined &&
      advertised.includes(decision.scope) &&
      !(item.network?.managedReference && decision.scope !== "once");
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
