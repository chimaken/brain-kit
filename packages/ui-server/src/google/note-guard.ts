/**
 * The Google note rule's gate on a write (#5126; ruling 7, Nov 30 Q12): the
 * host's answer to a backend's `googleNoteRule` and to a server application,
 * on both backends. What it checks is `./note-rule.ts`; what it reads is the
 * chat's record (`./note-prints.ts`).
 *
 * Per write, in order:
 *
 * 1. A chat with no Google content result goes on exactly as before: one
 *    indexed lookup, and nothing else is read.
 * 2. A record that cannot be read refuses this write only, with nothing
 *    written; the next write reads it again.
 * 3. What never enters a note (raw headers, Gmail metadata, a Gmail id
 *    outside the source line, a source line that is not valid) refuses with
 *    the guidance. No card can allow it.
 * 4. A write that repeats a mail from this chat, {@link GOOGLE_NOTE_RUN_WORDS}
 *    or more words in a row, goes on only when the owner allows it on the
 *    note card, raised only on an interactive turn of the owner's while one
 *    of the owner's screens is connected. Allowing writes that exact content
 *    once: the backend runs the call as given, and a later write asks again.
 *    Don't write, a card that closes unanswered, voice (which never grants),
 *    any turn no owner can see now and a shell command (which a card cannot
 *    show) refuse with the guidance.
 */
import { randomUUID } from "node:crypto";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { GOOGLE_NOTE_BODY_ANSWER_SCHEMA, GOOGLE_NOTE_BODY_SCHEMA, GOOGLE_NOTE_LIMITS } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GooglePrincipalKind } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_NOTE_GUIDANCE, GOOGLE_NOTE_RUN_WORDS, judgeNoteWrite, noteWriteTexts, type NoteRecord } from "./note-rule.js";

/** The turn a write belongs to, bound by the host. */
export interface GoogleNoteTurn {
  readonly principalId: string;
  readonly sessionId: () => string | null;
  readonly posture: "interactive" | "voice";
  readonly requestPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  readonly isCurrent: () => boolean;
  /** The principals with a client connected now, where a card could be shown. */
  readonly connectedPrincipals: () => readonly string[];
}

export interface GoogleNoteGuard {
  /** Null: the write goes on as given. A string: the refusal the model is told. Never throws. */
  check(turn: GoogleNoteTurn, write: { toolUseId: string; toolName: string; input: unknown }): Promise<string | null>;
}

const NOTHING = "Nothing was written.";
const UNREADABLE = `The host could not read this chat's record of its Gmail results, so it cannot tell whether this write copies a mail. ${NOTHING} Try again.`;
const copied = (words: number) => `This write repeats ${words} words of a mail from this chat word for word, ${GOOGLE_NOTE_RUN_WORDS} or more in a row.`;
const REFUSED = {
  declined: (words: number) => `${copied(words)} The owner chose not to write it. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  unanswered: (words: number) => `${copied(words)} Only the owner can allow that, and the card closed without an answer. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  voice: (words: number) => `${copied(words)} Only the owner can allow that, on screen, and voice cannot. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  unattended: (words: number) => `${copied(words)} Only the owner can allow that, on a card, and no screen of theirs can show one now. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  shell: (words: number) => `${copied(words)} A shell command cannot carry a whole mail; to keep one, write the note with a file write tool, where the owner can allow it. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
};

export function createGoogleNoteGuard(options: {
  store: { active(chat: string): boolean; load(chat: string): NoteRecord };
  principal(principalId: string): GooglePrincipalKind;
  /** Where a failure is recorded; a failing report changes nothing. */
  report?: (message: string) => void;
}): GoogleNoteGuard {
  const report = (message: string) => { try { options.report?.(message); } catch { /* Dropped. */ } };
  const owner = (principalId: string) => { try { return options.principal(principalId) === "owner"; } catch { return false; } };
  const current = (turn: GoogleNoteTurn) => { try { return turn.isCurrent() && owner(turn.principalId); } catch { return false; } };
  const ownerSurface = (turn: GoogleNoteTurn) => { try { return turn.connectedPrincipals().some(owner); } catch { return false; } };

  async function check(turn: GoogleNoteTurn, write: { toolUseId: string; toolName: string; input: unknown }): Promise<string | null> {
    const what = noteWriteTexts(write.toolName, write.input);
    if (!what || what.texts.length === 0) return null;
    let chat: string | null;
    try { chat = turn.sessionId(); } catch { chat = null; }
    // A turn with no chat yet has had no result to copy.
    if (!chat) return null;
    let record: NoteRecord;
    try {
      if (!options.store.active(chat)) return null;
      record = options.store.load(chat);
    } catch (error) {
      report(`The Google note rule could not read chat ${chat}'s record (${error instanceof Error ? error.name : typeof error}); the write was refused.`);
      return UNREADABLE;
    }
    const verdict = judgeNoteWrite(what.texts, record);
    if (verdict.kind === "clean") return null;
    if (verdict.kind === "refuse") return verdict.message;
    const { words } = verdict;
    if (!what.card) return REFUSED.shell(words);
    // Voice never grants, and a card nobody can see would only wait.
    if (turn.posture !== "interactive") return REFUSED.voice(words);
    if (!turn.requestPermission || !current(turn) || !ownerSurface(turn)) return REFUSED.unattended(words);
    const path = what.path && what.path.length <= GOOGLE_NOTE_LIMITS.pathChars ? what.path : null;
    let decision: PermissionDecision | null;
    try {
      decision = await turn.requestPermission({ kind: "google", toolUseId: `google-note-${randomUUID()}`, sourceToolUseId: write.toolUseId,
        toolName: write.toolName, input: GOOGLE_NOTE_BODY_SCHEMA.parse({ request: "note_body", path, words }),
        description: "Write a whole mail into your brain?" });
    } catch { decision = null; }
    if (!decision) return REFUSED.unanswered(words);
    if (decision.behavior === "deny") return decision.userDenied ? REFUSED.declined(words) : REFUSED.unanswered(words);
    // Only the card's one value, once, from the owner who still holds the turn.
    if (!GOOGLE_NOTE_BODY_ANSWER_SCHEMA.safeParse(decision.updatedInput).success || decision.forSession || decision.always || !current(turn)) return REFUSED.unanswered(words);
    return null;
  }

  return {
    async check(turn, write) {
      try { return await check(turn, write); }
      catch (error) {
        report(`The Google note rule failed unexpectedly (${error instanceof Error ? error.name : typeof error}); the write was refused.`);
        return UNREADABLE;
      }
    },
  };
}
