import { createContext, useContext, type CSSProperties, type ReactNode } from "react";

import { Button } from "../primitives/Button.js";
import { accent, color } from "../tokens.js";
import { RequestScope, useRequestHold } from "./shared.js";

/** Why a recorded change offers no Undo now, as the host lists it (#4217). */
export type GoogleUndoReason =
  | "undo_running"
  | "undone"
  | "undone_partly"
  | "outcome_unknown"
  | "undo_outcome_unknown"
  | "expired"
  | "write_in_progress"
  | "draft_cannot_be_deleted"
  | "undo_would_clear"
  | "snapshot_not_restorable"
  | "nothing_to_undo"
  | "record_unreadable";

/** One recorded change's undo, as the host lists it (#4217). */
export interface GoogleCallUndo {
  /** The recorded inverse the Undo request names. */
  inverseId: string;
  /** Whether Undo runs now: the host's word, never computed here. */
  available: boolean;
  /** Why not, when it does not. */
  reason: GoogleUndoReason | null;
  /** The last Undo's refusal on this screen: the host's explanation, shown under the row. */
  refusal?: string | null;
}

/** What a row without a live Undo says instead, by the host's reason. */
export const GOOGLE_UNDO_WORDS: Readonly<Record<GoogleUndoReason, string>> = Object.freeze({
  undo_running: "Undo running…",
  undone: "Undone",
  undone_partly: "Partly undone. Gmail stopped it before every message was restored.",
  outcome_unknown: "No undo: whether this change happened is unknown. Check it in Gmail.",
  undo_outcome_unknown: "An undo may have run. Check it in Gmail; it will not run again.",
  expired: "Undo expired after seven days.",
  write_in_progress: "Undo is available once this change settles.",
  draft_cannot_be_deleted: "No undo: Gmail gives Brain no way to delete a draft.",
  undo_would_clear: "No undo: Gmail cannot empty a field this update filled.",
  snapshot_not_restorable: "No undo: Gmail would not take the earlier draft back.",
  nothing_to_undo: "Nothing to undo: Gmail already held this change.",
  record_unreadable: "No undo: its record cannot be read.",
});

/** The words the running Undo reads, and its scope's status region says once. */
const RUNNING = "Undoing…";

type UndoHold = ReturnType<typeof useRequestHold<string>>;
const UndoHoldContext = createContext<UndoHold | null>(null);

/** The surrounding `GoogleUndoScope`'s hold, or null outside one. */
export function useGoogleUndoScope(): UndoHold | null {
  return useContext(UndoHoldContext);
}

export interface GoogleUndoScopeProps {
  children: ReactNode;
  /** The spacing the surrounding layout gives its children, which the busy subtree takes over. Default 0. */
  gap?: number;
}

/**
 * One undo at a time across everything inside it (#4217): the turn journal's
 * reversible calls and its Google outward receipts share one request hold
 * (`useRequestHold`) and one status region (`RequestScope`). A gesture on any
 * Undo inside calls the host once, and every Undo inside then holds,
 * focusable and announced as unavailable, until the promise it returned
 * settles; the scope's status region says Undoing… once. A
 * `GoogleJournalCalls` outside any scope keeps a scope of its own.
 */
export function GoogleUndoScope({ children, gap = 0 }: GoogleUndoScopeProps) {
  const hold = useRequestHold<string>();
  return (
    <UndoHoldContext.Provider value={hold}>
      <RequestScope running={hold.held !== null ? RUNNING : null} gap={gap}>
        {children}
      </RequestScope>
    </UndoHoldContext.Provider>
  );
}

export interface GoogleUndoControlProps {
  /** The change's undo, as the host lists it. */
  undo: GoogleCallUndo;
  /**
   * The change's operation words, as `googleOperationWords` gives them
   * ("Gmail label change"): the Undo is named "Undo this Gmail label change".
   */
  operationWords: string;
  /** Runs this undo; the Undo holds until the promise settles, fulfilled or rejected. */
  onUndo: (inverseId: string) => Promise<void>;
}

// A host may set `word-break: break-all` on a row so its ids and URLs wrap; the undo's own
// words wrap between words whatever the row sets, and only an unbroken run wraps anywhere.
const UNDO_LINE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
  marginTop: 4,
  minWidth: 0,
  wordBreak: "normal",
  overflowWrap: "anywhere",
};
const REFUSAL: CSSProperties = {
  display: "block",
  marginTop: 4,
  color: accent.gold.ink,
  wordBreak: "normal",
  overflowWrap: "anywhere",
};

/**
 * The Undo line under one journal row (#4217): Undo while the host says the
 * undo is live (44px under a coarse pointer, named for its operation), and
 * otherwise the host's reason in muted words. A refusal the host passed back
 * is drawn under it, as worded. Inside a `GoogleUndoScope` it shares the
 * scope's hold, so one undo runs at a time across every list in the scope;
 * outside one it holds only itself.
 */
export function GoogleUndoControl({ undo, operationWords, onUndo }: GoogleUndoControlProps) {
  const scope = useGoogleUndoScope();
  const own = useRequestHold<string>();
  const request = scope ?? own;
  return (
    <>
      <span
        data-google-undo={undo.available ? "available" : (undo.reason ?? "unavailable")}
        style={UNDO_LINE}
      >
        {undo.available ? (
          <Button
            label={request.held === undo.inverseId ? RUNNING : "Undo"}
            ariaLabel={`Undo this ${operationWords}`}
            ariaDisabled={request.held !== null}
            tone="ghost"
            size="sm"
            block={false}
            reach
            onClick={() => {
              request.hold(undo.inverseId, () => onUndo(undo.inverseId));
            }}
          />
        ) : (
          <span data-google-undo-state="" style={{ color: color.inkMute }}>
            {undo.reason ? GOOGLE_UNDO_WORDS[undo.reason] : "No undo."}
          </span>
        )}
      </span>
      {undo.refusal ? (
        <span data-google-undo-refusal="" style={REFUSAL}>
          {undo.refusal}
        </span>
      ) : null}
    </>
  );
}
