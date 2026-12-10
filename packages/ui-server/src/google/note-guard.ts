/**
 * The Google note rule's gate on a write (#5126; ruling 7, Nov 30 Q12): the
 * host's answer to a backend's `googleNoteRule` and to a server application,
 * on both backends. What it checks is `./note-rule.ts`; what it reads is the
 * chat's record (`./note-prints.ts`).
 *
 * Per write, in order:
 *
 * 1. A chat with no Google data goes on exactly as before: one statement of
 *    primary-key lookups, and nothing else is read. So does a chat whose
 *    record covers it and holds no content result.
 * 2. A record that cannot be read refuses this write only, with nothing
 *    written; the next write reads it again.
 * 3. A chat whose coverage is unknown (review F4): marked as holding Google
 *    data with no record, a record with a damaged row, or a gap migration 110
 *    marked. The gap is recorded on the chat and logged once; it is never
 *    read as "no mail".
 * 4. What never enters a note (raw headers, Gmail metadata as a field, a
 *    Gmail id outside the source line, a source line that is not valid)
 *    refuses with the guidance. No card can allow it.
 * 5. A write that repeats a mail from this chat, {@link GOOGLE_NOTE_RUN_WORDS}
 *    or more words in a row, or, where coverage is unknown, any write that
 *    adds that many words, goes on only when the owner allows it on the note
 *    card, raised only on an interactive turn of the owner's while one of the
 *    owner's screens is connected. The card shows the exact write (review
 *    F6). Allowing writes that exact content once: the consent binds to the
 *    call and the input it was raised for (review F2), so the same call
 *    asked again with that input goes on, any other input is asked about on
 *    its own, and a later write asks again. Don't write, a card that closes
 *    unanswered, voice (which never grants), any turn no owner can see now
 *    and a shell command (which a card cannot show) refuse with the guidance.
 */
import { randomUUID } from "node:crypto";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import {
  GOOGLE_NOTE_BODY_ANSWER_SCHEMA,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_NOTE_LIMITS,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GooglePrincipalKind } from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_NOTE_GUIDANCE,
  GOOGLE_NOTE_RUN_WORDS,
  judgeNoteWrite,
  notePreview,
  noteWords,
  noteWriteTexts,
  type NoteRecord,
} from "./note-rule.js";
import type { GoogleNoteGapCause, GoogleNoteState } from "./note-prints.js";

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
  check(
    turn: GoogleNoteTurn,
    write: { toolUseId: string; toolName: string; input: unknown },
  ): Promise<string | null>;
}

/** What the gate reads of a chat's record (`./note-prints.ts`). */
interface GoogleNoteStore {
  state(chat: string): GoogleNoteState;
  load(chat: string): NoteRecord & { malformed: boolean };
  /** Records why the chat's coverage is unknown; rejects when it cannot. */
  markGap(chat: string, cause: GoogleNoteGapCause): Promise<void>;
}

const NOTHING = "Nothing was written.";
const UNREADABLE = `The host could not read this chat's record of its Gmail results, so it cannot tell whether this write copies a mail. ${NOTHING} Try again.`;
/** Why the card was raised, as the refusal tells the model. */
const COPIED = (words: number) =>
  `This write repeats ${words} words of a mail from this chat word for word, ${GOOGLE_NOTE_RUN_WORDS} or more in a row.`;
const UNCHECKED = (words: number) =>
  `Brain cannot check this write of ${words} words against the mail this chat read: its record of the chat's Gmail results is incomplete.`;
const REFUSED = {
  declined: (lead: string) =>
    `${lead} The owner chose not to write it. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  unanswered: (lead: string) =>
    `${lead} Only the owner can allow that, and the card closed without an answer. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  voice: (lead: string) =>
    `${lead} Only the owner can allow that, on screen, and voice cannot. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  unattended: (lead: string) =>
    `${lead} Only the owner can allow that, on a card, and no screen of theirs can show one now. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  shell: (lead: string) =>
    `${lead} A shell command cannot carry it; to keep the text, write the note with a file write tool, where the owner can allow it. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
};
const GAP_WORDS: Record<GoogleNoteGapCause, string> = {
  predates_record: "the chat held Google results before the record began",
  record_missing: "the chat is marked as holding Google data but has no record",
  record_malformed: "a row of the record is damaged",
};

/** A key for an input that two equal inputs share, whatever their keys' order. */
function inputKey(value: unknown): string {
  const sorted = (inner: unknown): unknown =>
    Array.isArray(inner)
      ? inner.map(sorted)
      : inner && typeof inner === "object"
        ? Object.fromEntries(
            Object.keys(inner)
              .sort()
              .map((key) => [key, sorted((inner as Record<string, unknown>)[key])]),
          )
        : inner;
  return JSON.stringify(sorted(value)) ?? "";
}

export function createGoogleNoteGuard(options: {
  store: GoogleNoteStore;
  principal(principalId: string): GooglePrincipalKind;
  /** Where a failure is recorded; a failing report changes nothing. */
  report?: (message: string) => void;
}): GoogleNoteGuard {
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  const owner = (principalId: string) => {
    try {
      return options.principal(principalId) === "owner";
    } catch {
      return false;
    }
  };
  const current = (turn: GoogleNoteTurn) => {
    try {
      return turn.isCurrent() && owner(turn.principalId);
    } catch {
      return false;
    }
  };
  const ownerSurface = (turn: GoogleNoteTurn) => {
    try {
      return turn.connectedPrincipals().some(owner);
    } catch {
      return false;
    }
  };
  /** Per turn, each call the owner allowed and the exact input they allowed it for (review F2). */
  const consents = new WeakMap<GoogleNoteTurn, Map<string, string>>();
  /** Chats whose unknown coverage this host has logged: once per chat. */
  const logged = new Set<string>();

  /** Records and logs once why a chat's coverage is unknown; a failure to record it is logged and changes nothing. */
  async function gap(chat: string, cause: GoogleNoteGapCause, recorded: boolean): Promise<void> {
    if (!logged.has(chat)) {
      logged.add(chat);
      report(
        `The Google note rule cannot check writes in chat ${chat} against its mail: ${GAP_WORDS[cause]}. Every write of ${GOOGLE_NOTE_RUN_WORDS} words or more there asks the owner.`,
      );
    }
    if (recorded) return;
    try {
      await options.store.markGap(chat, cause);
    } catch (error) {
      report(
        `The Google note rule could not record chat ${chat}'s unknown coverage (${error instanceof Error ? error.name : typeof error}); the next write records it again.`,
      );
    }
  }

  async function check(
    turn: GoogleNoteTurn,
    write: { toolUseId: string; toolName: string; input: unknown },
  ): Promise<string | null> {
    const what = noteWriteTexts(write.toolName, write.input);
    if (!what || what.texts.length === 0) return null;
    let chat: string | null;
    try {
      chat = turn.sessionId();
    } catch {
      chat = null;
    }
    // A turn with no chat yet has had no result to copy.
    if (!chat) return null;
    let state: GoogleNoteState, record: NoteRecord & { malformed: boolean };
    try {
      state = options.store.state(chat);
      // No Google data, or a covered record with no content result: as before.
      if (!state.gap && !state.content && (state.covered || !state.marked)) return null;
      record = options.store.load(chat);
    } catch (error) {
      report(
        `The Google note rule could not read chat ${chat}'s record (${error instanceof Error ? error.name : typeof error}); the write was refused.`,
      );
      return UNREADABLE;
    }
    // Unknown coverage is never "no mail" (review F4).
    const unknown: GoogleNoteGapCause | null =
      state.gap ??
      (state.marked && !state.covered
        ? "record_missing"
        : record.malformed
          ? "record_malformed"
          : null);
    if (unknown) await gap(chat, unknown, state.gap !== null);
    const verdict = judgeNoteWrite(what.texts, record);
    if (verdict.kind === "refuse") return verdict.message;
    const added = noteWords(what.parts.map((part) => part.text).join("\n")).length;
    const ask =
      verdict.kind === "copy"
        ? { check: "copy" as const, words: verdict.words, lead: COPIED(verdict.words) }
        : unknown && added >= GOOGLE_NOTE_RUN_WORDS
          ? { check: "unverified" as const, words: added, lead: UNCHECKED(added) }
          : null;
    if (!ask) return null;
    if (!what.card) return REFUSED.shell(ask.lead);
    // Voice never grants, and a card nobody can see would only wait.
    if (turn.posture !== "interactive") return REFUSED.voice(ask.lead);
    if (!turn.requestPermission || !current(turn) || !ownerSurface(turn))
      return REFUSED.unattended(ask.lead);
    // The same call, asked again with the input the owner allowed: that consent answers it.
    const key = inputKey(write.input);
    if (consents.get(turn)?.get(write.toolUseId) === key) return null;
    const path = what.path && what.path.length <= GOOGLE_NOTE_LIMITS.pathChars ? what.path : null;
    let decision: PermissionDecision | null;
    try {
      decision = await turn.requestPermission({
        kind: "google",
        toolUseId: `google-note-${randomUUID()}`,
        sourceToolUseId: write.toolUseId,
        toolName: write.toolName,
        input: GOOGLE_NOTE_BODY_SCHEMA.parse({
          request: "note_body",
          check: ask.check,
          path,
          words: ask.words,
          ...notePreview(what),
        }),
        description:
          ask.check === "copy"
            ? "Write a whole mail into your brain?"
            : "Write this into your brain unchecked?",
      });
    } catch {
      decision = null;
    }
    if (!decision) return REFUSED.unanswered(ask.lead);
    if (decision.behavior === "deny")
      return decision.userDenied ? REFUSED.declined(ask.lead) : REFUSED.unanswered(ask.lead);
    // Only the card's one value, once, from the owner who still holds the turn.
    if (
      !GOOGLE_NOTE_BODY_ANSWER_SCHEMA.safeParse(decision.updatedInput).success ||
      decision.forSession ||
      decision.always ||
      !current(turn)
    )
      return REFUSED.unanswered(ask.lead);
    let allowed = consents.get(turn);
    if (!allowed) consents.set(turn, (allowed = new Map()));
    allowed.set(write.toolUseId, key);
    return null;
  }

  return {
    async check(turn, write) {
      try {
        return await check(turn, write);
      } catch (error) {
        report(
          `The Google note rule failed unexpectedly (${error instanceof Error ? error.name : typeof error}); the write was refused.`,
        );
        return UNREADABLE;
      }
    },
  };
}
