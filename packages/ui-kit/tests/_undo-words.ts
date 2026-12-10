/**
 * What a journal row without a live Undo says, by the host's reason (#4217),
 * written out here rather than read from the kit's dictionary
 * (`GOOGLE_UNDO_WORDS`), so a changed or removed entry fails the tests that
 * pin it (#5599). The happy-dom tests and the stories' plays read this copy.
 */
import type { GoogleUndoReason } from "../src/google/GoogleUndoControl.js";

export const UNDO_REASON_WORDS: readonly (readonly [GoogleUndoReason, string])[] = [
  ["undo_running", "Undo running…"],
  ["undone", "Undone"],
  ["undone_partly", "Partly undone. Gmail stopped it before every message was restored."],
  ["outcome_unknown", "No undo: whether this change happened is unknown. Check it in Gmail."],
  ["undo_outcome_unknown", "An undo may have run. Check it in Gmail; it will not run again."],
  ["expired", "Undo expired after seven days."],
  ["write_in_progress", "Undo is available once this change settles."],
  ["draft_cannot_be_deleted", "No undo: Gmail gives Brain no way to delete a draft."],
  ["undo_would_clear", "No undo: Gmail cannot empty a field this update filled."],
  ["snapshot_not_restorable", "No undo: Gmail would not take the earlier draft back."],
  ["nothing_to_undo", "Nothing to undo: Gmail already held this change."],
  ["record_unreadable", "No undo: its record cannot be read."],
];

/** One reason's pinned words. */
export const undoWords = (reason: GoogleUndoReason): string =>
  UNDO_REASON_WORDS.find(([pinned]) => pinned === reason)?.[1] ?? `no words pinned for ${reason}`;
