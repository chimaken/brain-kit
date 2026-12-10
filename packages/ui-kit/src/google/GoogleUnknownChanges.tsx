import type { CSSProperties } from "react";

import { color } from "../tokens.js";
import { googleOperationWords } from "./GoogleJournalCalls.js";

/**
 * A Gmail change whose outcome is unknown (#4217, #5577), as the host lists
 * it: a write, or an undo of one, whose request may have run but whose answer
 * was lost. It has no undo; it is the record of what may have changed, kept
 * past its seven days until its chat is deleted or the account disconnected.
 */
export interface GoogleUnknownChange {
  /** Row key: the recorded inverse. */
  id: string;
  operation: string;
  /** `write`: the change itself; `undo`: an undo of it may have run. */
  cause: "write" | "undo";
  /** Past its seven days: kept as the record. */
  expired: boolean;
  messageIds: readonly string[];
  draftIds: readonly string[];
  /** A new draft Gmail may hold without having named it to Brain. */
  unnamedDraft: boolean;
}

export interface GoogleUnknownChangesProps {
  changes: readonly GoogleUnknownChange[];
  /** Heading level. Defaults to 3, matching the journal's other sections. */
  headingLevel?: 2 | 3 | 4;
}

/** The messages and drafts one change may have touched, the unnamed draft included. */
export const googleUnknownCount = (change: GoogleUnknownChange) =>
  change.messageIds.length + change.draftIds.length + (change.unnamedDraft ? 1 : 0);

const counted = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const LINE: CSSProperties = { display: "block", color: color.inkMute };
const IDS: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "2px 8px",
  margin: "4px 0 0",
  padding: 0,
  listStyle: "none",
  minWidth: 0,
};

/**
 * The journal's list of Gmail changes that may have happened (#4217): every
 * change whose outcome is unknown, with the messages and drafts it may have
 * touched and their count, so the owner can check them in Gmail. Nothing in
 * it offers Undo. Renders nothing when there are none. Inherits the
 * surrounding journal's type, as the reversible calls do.
 */
export function GoogleUnknownChanges({ changes, headingLevel = 3 }: GoogleUnknownChangesProps) {
  if (changes.length === 0) return null;
  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  const total = changes.reduce((sum, change) => sum + googleUnknownCount(change), 0);
  return (
    <section data-google-unknown-changes="" style={{ minWidth: 0 }}>
      <Heading style={{ margin: 0, fontSize: "inherit", fontWeight: 500 }}>
        Gmail changes that may have happened
      </Heading>
      <p style={{ margin: "8px 0 0" }} data-google-unknown-count={total}>
        {counted(total, "message or draft", "messages or drafts")} may have changed. Brain could not
        confirm these changes, so they have no undo: check them in Gmail.
      </p>
      <ul role="list" className="bk-google-journal-list">
        {changes.map((change) => {
          const words = googleOperationWords(change.operation);
          const n = googleUnknownCount(change);
          return (
            <li key={change.id} data-google-unknown-change={change.cause}>
              <span data-google-unknown-row="">
                {change.cause === "undo" ? "Undo of a " : ""}
                {words.text}
                {words.mono !== undefined ? (
                  <>
                    {" "}
                    <span className="bk-google-mono-id">{words.mono}</span>
                  </>
                ) : null}
                {" · "}
                {change.cause === "undo" ? "may have run" : "may have happened"}
                {" · "}
                {counted(n, "item", "items")}
              </span>
              {change.messageIds.length + change.draftIds.length > 0 ? (
                <ul role="list" aria-label="Messages and drafts" style={IDS}>
                  {change.messageIds.map((id) => (
                    <li key={`m${id}`}>
                      <span className="bk-google-mono-id" data-google-unknown-message="">
                        {id}
                      </span>
                    </li>
                  ))}
                  {change.draftIds.map((id) => (
                    <li key={`d${id}`}>
                      draft{" "}
                      <span className="bk-google-mono-id" data-google-unknown-draft="">
                        {id}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {change.unnamedDraft ? (
                <span style={LINE} data-google-unknown-unnamed="">
                  A new draft Gmail did not name to Brain may exist.
                </span>
              ) : null}
              {change.expired ? (
                <span style={LINE} data-google-unknown-expired="">
                  Kept past its seven days as the record of what may have changed.
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
