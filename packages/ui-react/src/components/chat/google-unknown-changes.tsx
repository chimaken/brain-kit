import { GoogleUnknownChanges } from "@schlessera/brain-ui-kit";
import { useMemo } from "react";
import { completedAllowanceWrites } from "../../lib/google-standing.js";
import { useGoogleUndo } from "../../lib/google-undo.js";
import { useChatStore } from "../../stores/chat-store.js";

/**
 * The open chat's Gmail changes that may have happened (#4217, #5599): every
 * write, or undo of one, whose outcome is unknown, with what it may have
 * touched, drawn once per chat beside its read grants. It is the chat's
 * record, kept past its seven days until the chat is deleted or the account
 * disconnected, so it never depends on a turn journal being open or still
 * kept. It reads the chat's listing of recorded inverses through the record
 * its journals share (`useGoogleUndo`): when the chat opens, after every
 * undo, and when a Gmail write in the chat has its result, since its outcome
 * may be the unknown one. Drawn only when there is a change: a chat with none,
 * a host that offers no undo here, or one whose listing was never read shows
 * nothing. A read that fails later keeps the list it last read.
 */
export function GoogleUnknownChangesPanel() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const writes = useChatStore((s) =>
    s.activeSessionId ? completedAllowanceWrites(s.buffers[s.activeSessionId]?.messages) : 0,
  );
  const view = useGoogleUndo(sessionId, sessionId !== null, writes);
  const changes = useMemo(
    () =>
      (view.listing?.unknown.changes ?? []).map((change) => ({
        id: change.inverseId,
        operation: change.operation,
        cause: change.cause,
        expired: change.expired,
        messageIds: change.messageIds,
        draftIds: change.draftIds,
        unnamedDraft: change.unnamedDraft,
      })),
    [view.listing],
  );
  if (!sessionId || changes.length === 0) return null;
  return (
    <div className="py-2" data-google-unknown-changes-panel="">
      <GoogleUnknownChanges changes={changes} />
    </div>
  );
}
