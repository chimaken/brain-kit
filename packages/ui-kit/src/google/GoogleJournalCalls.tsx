import type { CSSProperties } from "react";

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

/** One reversible call's undo, as the host lists it (#4217). */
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

const INTRO =
  "These record each decision, not that Google applied it. Brain recorded how to reverse each admitted change, but restoring local files does not reverse them.";

// Ids take `.bk-google-mono-id` from components.css, which the journal's outward
// receipts share; a ui-react host loads that file and no kit inline style.
const NOTE: CSSProperties = { margin: "8px 0 0", color: color.inkMute };
const UNDO_LINE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
  marginTop: 4,
  minWidth: 0,
};
const REFUSAL: CSSProperties = {
  display: "block",
  marginTop: 4,
  color: accent.gold.ink,
  overflowWrap: "anywhere",
};

/**
 * Reversible admission receipts, inheriting the surrounding journal's type.
 *
 * With `onUndo` (#4217), a row whose call has a live undo offers Undo, and
 * one without says why in the host's terms (undone, expired, unknown, a draft
 * Gmail cannot delete). One undo at a time (`useRequestHold`): a gesture
 * calls `onUndo` once, and every Undo then holds, focusable and announced as
 * unavailable, until the promise it returned settles; the one running reads
 * Undoing…, and the list's status region says so once. A refusal the host
 * passes back is shown under its row, as the host worded it.
 */
export function GoogleJournalCalls({
  calls,
  truncated,
  headingLevel = 3,
  onUndo,
}: GoogleJournalCallsProps) {
  const request = useRequestHold<string>();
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
              <span
                data-google-undo={undo.available ? "available" : (undo.reason ?? "unavailable")}
                style={UNDO_LINE}
              >
                {undo.available ? (
                  <Button
                    label={request.held === undo.inverseId ? "Undoing…" : "Undo"}
                    ariaLabel={`Undo this ${words.text}`}
                    ariaDisabled={request.held !== null}
                    tone="ghost"
                    size="sm"
                    block={false}
                    reach
                    onClick={() => {
                      request.hold(undo.inverseId, () => onUndo!(undo.inverseId));
                    }}
                  />
                ) : (
                  <span data-google-undo-state="" style={{ color: color.inkMute }}>
                    {undo.reason ? GOOGLE_UNDO_WORDS[undo.reason] : "No undo."}
                  </span>
                )}
              </span>
            ) : null}
            {undo?.refusal ? (
              <span data-google-undo-refusal="" style={REFUSAL}>
                {undo.refusal}
              </span>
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
          <RequestScope running={request.held !== null ? "Undoing…" : null} gap={0}>
            {list}
          </RequestScope>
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
