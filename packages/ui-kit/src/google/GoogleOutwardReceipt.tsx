import { googleOperationWords } from "./GoogleJournalCalls.js";
import { GoogleUndoControl, type GoogleCallUndo } from "./GoogleUndoControl.js";

/** One irreversible Google receipt among the journal's outward actions (#4216, #4217). */
export interface GoogleOutwardReceiptProps {
  /** The Google operation id (`gmail.draft.send`). */
  operation: string;
  /** The receipt's target: a draft or message id, the operation id, or null when unresolved. */
  target: string | null;
  decision: "policy_allowed" | "approved" | "declined" | "refused";
  /**
   * The receipt's recorded undo, when the host lists one (#4217): an update
   * of a draft Brain did not create is irreversible on its card, yet keeps
   * the draft's earlier text. Shown only with `onUndo`.
   */
  undo?: GoogleCallUndo;
  /** Runs one undo; see `GoogleUndoControl`. */
  onUndo?: (inverseId: string) => Promise<void>;
}

const DECISION_WORDS: Readonly<Record<GoogleOutwardReceiptProps["decision"], string>> = {
  policy_allowed: "Allowed by policy",
  approved: "Approved",
  declined: "Declined",
  refused: "Refused",
};

/**
 * The outward section's sentence for its one exception (#4217), shown while a
 * Google receipt in it carries an undo: the section otherwise says external
 * actions cannot be undone.
 */
export const GOOGLE_OUTWARD_UNDO_NOTE =
  "The exception is a Gmail draft save that replaced a draft's text: Undo puts the earlier text back in Gmail, once, within seven days.";

/**
 * A Google receipt in the journal's outward actions, drawn inside the host's
 * list item: the operation in the reversible list's words, the decision, and
 * a target that says something new in the kit's mono (left out when it is
 * the operation id; "Destination unresolved" when unknown). With `onUndo` and
 * an `undo`, the row offers Undo, or says why not, in the same column and
 * words as a reversible row (`GoogleUndoControl`); inside the journal's
 * `GoogleUndoScope` it holds with every other Undo there.
 */
export function GoogleOutwardReceipt({
  operation,
  target,
  decision,
  undo,
  onUndo,
}: GoogleOutwardReceiptProps) {
  const words = googleOperationWords(operation);
  return (
    <>
      <span data-google-outward-row="">
        {words.text}
        {words.mono !== undefined ? (
          <>
            {" "}
            <span className="bk-google-mono-id" data-google-operation-id="">
              {words.mono}
            </span>
          </>
        ) : null}
        {" · "}
        {DECISION_WORDS[decision]}
        {target === null ? (
          " · Destination unresolved"
        ) : target !== operation ? (
          <>
            {" "}
            ·{" "}
            <span className="bk-google-mono-id" data-google-journal-target="">
              {target}
            </span>
          </>
        ) : null}
      </span>
      {undo && onUndo ? (
        <GoogleUndoControl undo={undo} operationWords={words.text} onUndo={onUndo} />
      ) : null}
    </>
  );
}
