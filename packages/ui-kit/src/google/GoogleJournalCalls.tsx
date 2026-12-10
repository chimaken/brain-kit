import type { CSSProperties } from "react";

import { color } from "../tokens.js";
import {
  GoogleUndoControl,
  GoogleUndoScope,
  useGoogleUndoScope,
  type GoogleCallUndo,
} from "./GoogleUndoControl.js";

export {
  GOOGLE_UNDO_WORDS,
  type GoogleCallUndo,
  type GoogleUndoReason,
} from "./GoogleUndoControl.js";

export interface GoogleJournalCall {
  /** Row key. */
  id: number | string;
  operation: string;
  target: string | null;
  tainted: boolean;
  decision: "allowed" | "approved" | "declined" | "refused";
  admission: "policy" | "remembered_approval" | "session_allowance" | null;
  /** The call's recorded undo, when it has one. Shown only with `onUndo`. */
  undo?: GoogleCallUndo;
}

export interface GoogleJournalCallsProps {
  calls: readonly GoogleJournalCall[];
  /** The host kept only the first rows. */
  truncated?: boolean;
  /** Heading level. Defaults to 3, matching the journal's other sections. */
  headingLevel?: 2 | 3 | 4;
  /**
   * Runs one undo (#4217). Every Undo holds until the promise settles,
   * fulfilled or rejected; the host then draws the outcome through `undo`.
   * Absent: no row offers Undo, and the journal says undo is not available here.
   */
  onUndo?: (inverseId: string) => Promise<void>;
}

/** Words for a Google operation, also used by the journal's outward rows. */
export function googleOperationWords(operation: string): { text: string; mono?: string } {
  switch (operation) {
    case "gmail.modify":
      return { text: "Gmail label change" };
    case "gmail.draft.save":
      return { text: "Gmail draft save" };
    case "gmail.draft.send":
      return { text: "Gmail send" };
    case "gmail.trash":
      return { text: "Gmail trash" };
    default:
      return { text: "Google call", mono: operation };
  }
}

function decisionWords(call: GoogleJournalCall): string {
  switch (call.decision) {
    case "approved":
      return "Approved on its card";
    case "declined":
      return "Declined";
    case "refused":
      return "Refused";
    case "allowed":
      switch (call.admission) {
        case "policy":
          return "Allowed by policy";
        case "remembered_approval":
          return "Allowed by your Google approvals";
        case "session_allowance":
          return "Allowed for this chat";
        default:
          return "Allowed";
      }
  }
}

const INTRO =
  "These record each decision, not that Google applied it. Brain recorded how to reverse each admitted change, but restoring local files does not reverse them.";

// Ids take `.bk-google-mono-id` from components.css, which the journal's outward
// receipts share; a ui-react host loads that file and no kit inline style.
const NOTE: CSSProperties = { margin: "8px 0 0", color: color.inkMute };
/**
 * Reversible admission receipts, inheriting the surrounding journal's type.
 *
 * With `onUndo` (#4217), a row whose call has a live undo offers Undo
 * (`GoogleUndoControl`), and one without says why in the host's terms
 * (undone, expired, unknown, a draft Gmail cannot delete). One undo at a
 * time: a gesture calls `onUndo` once, and every Undo then holds, focusable
 * and announced as unavailable, until the promise it returned settles; the
 * one running reads Undoing…, and one status region says so once. Inside a
 * `GoogleUndoScope` the list shares that scope's hold and status region with
 * every other Undo in it (the journal's outward receipts); alone, it keeps a
 * scope of its own. A refusal the host passes back is shown under its row,
 * as the host worded it.
 */
export function GoogleJournalCalls({
  calls,
  truncated,
  headingLevel = 3,
  onUndo,
}: GoogleJournalCallsProps) {
  const scope = useGoogleUndoScope();
  if (calls.length === 0) return null;
  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  const list = (
    <ul role="list" className="bk-google-journal-list">
      {calls.map((call) => {
        const words = googleOperationWords(call.operation);
        const undo = onUndo ? call.undo : undefined;
        return (
          <li key={call.id}>
            <span data-google-journal-row="">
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
              {decisionWords(call)}
              {call.target !== null && call.target !== call.operation ? (
                <>
                  {" "}
                  ·{" "}
                  <span className="bk-google-mono-id" data-google-journal-target="">
                    {call.target}
                  </span>
                </>
              ) : null}
            </span>
            {call.tainted && (call.decision === "allowed" || call.decision === "approved") ? (
              <span data-google-journal-taint="" style={{ display: "block", color: color.inkMute }}>
                Review recommended: the chat had read text other people wrote.
              </span>
            ) : null}
            {undo ? (
              <GoogleUndoControl undo={undo} operationWords={words.text} onUndo={onUndo!} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
  return (
    <section data-google-journal-calls="" style={{ minWidth: 0 }}>
      <Heading style={{ margin: 0, fontSize: "inherit", fontWeight: 500 }}>
        Reversible Google calls
      </Heading>
      {onUndo ? (
        <>
          <p style={{ margin: "8px 0 0" }}>
            {INTRO} Undo reverses one in Gmail, once, within seven days.
          </p>
          {scope ? list : <GoogleUndoScope>{list}</GoogleUndoScope>}
        </>
      ) : (
        <>
          <p style={{ margin: "8px 0 0" }}>{INTRO} Undo is not available here yet.</p>
          {list}
        </>
      )}
      {truncated ? (
        <p style={NOTE}>
          Showing the first 1,000 reversible Google calls. More remain in the retained governance
          records.
        </p>
      ) : null}
    </section>
  );
}
