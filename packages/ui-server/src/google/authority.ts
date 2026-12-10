/**
 * Two questions about the host's Google data that code outside the tools host
 * (`./host.ts`) asks, kept here because neither loads Google transport or
 * token code: who the Google owner is, and whether a chat holds Google data.
 * The write worker asks both at the commit of a chat deletion a Google
 * disconnect started (#5553, `retireChat`,
 * `packages/ui-server/src/ws/chat-lifecycle.ts`), and the Activity recorder
 * asks the second once per turn (#5537, `createTurnRecorder`,
 * `packages/ui-server/src/activity/recorder.ts`). Each keeps why a mark could
 * not be read as the same governance event (`googleMarkUnreadable`).
 */
import type { Database } from "bun:sqlite";
import type { GooglePrincipalKind } from "@schlessera/brain-common/internal/google-operations";
import type {
  GovernanceActor,
  GovernanceEventInput,
  GovernanceProfile,
} from "../governance/events.js";
import type { AuthMode } from "../middleware/auth.js";
import { isUsablePrincipal, type Principal } from "../db/principals.js";
import { accountScope } from "../middleware/account-partition.js";

/**
 * Who a principal is to the Google tools (Q9: the owner only): the owner
 * account as the account partition knows it, an owner login or the ambient
 * principal where the auth mode makes it the owner (no auth, Tailscale). A
 * proxy's upstream users are each their own account, and a delegated agent
 * or a system principal is no owner. A missing, revoked or expired principal
 * is nobody.
 */
export function googlePrincipalKind(
  principal: Principal | null | undefined,
  authMode: AuthMode,
  at: number,
): GooglePrincipalKind {
  if (!principal || !isUsablePrincipal(principal, at)) return "none";
  return accountScope(principal, authMode) === "owner" ? "owner" : "not_owner";
}

/**
 * Whether a chat is marked as holding Google data (#5124,
 * `google_chat_markers`). Throws when the marks cannot be read: the caller
 * decides what an unknown means.
 */
export function googleChatMarked(db: Database, sessionId: string): boolean {
  return db.query("SELECT 1 FROM google_chat_markers WHERE session_id = ?").get(sessionId) !== null;
}

/** Which read of a chat's mark failed: a turn's Activity recorder, or a Google disconnect's chat deletion at commit. */
type GoogleMarkRead = "activity_turn" | "chat_deletion";

/**
 * The governance event that keeps why a chat's mark could not be read
 * (`google_mark_unreadable`, #5537, #5553): which read, the chat, when (the
 * event's time) and the error's class and message. The reader has already
 * restricted the chat as one holding Google data; this makes the cause durable
 * where the owner reads it (`GET /api/governance/events`).
 */
export function googleMarkUnreadable(
  read: GoogleMarkRead,
  sessionId: string,
  error: unknown,
  attribution: { turnId: string | null; actor: GovernanceActor; profile: GovernanceProfile | null },
): GovernanceEventInput<"google_mark_unreadable"> {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  const errorClass =
    `${name}${typeof code === "string" ? `:${code}` : ""}`.slice(0, 64) || "unknown";
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  // The attribution's session id is bounded more tightly than a chat id: a longer one still names its chat in the payload.
  return {
    kind: "google_mark_unreadable",
    payload: { read, sessionId, errorClass, message },
    sessionId: sessionId.length <= 200 ? sessionId : null,
    turnId: attribution.turnId,
    actor: attribution.actor,
    model: null,
    profile: attribution.profile,
  };
}
