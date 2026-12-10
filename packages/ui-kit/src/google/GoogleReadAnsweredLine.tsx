import { useId, useState, type CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font } from "../tokens.js";
import {
  box,
  choiceLabel,
  firstLine,
  GoogleMessage,
  note,
  OPERATION,
  type GoogleReadOperation,
  type GoogleReadRequest,
} from "./GoogleReadApprovalCard.js";
import { CAPS, Field, META } from "./shared.js";

/**
 * Google's read requests that Brain answered without a card (#5215; the
 * 2026-12-02 session-grant amendment of ruling 8): the read card's quieter
 * sibling.
 *
 * Google asks before every mail read. While the owner's "Allow for this
 * session" grant holds, the host answers Google's requests for that
 * operation with Allow once, and once a search has run it answers that
 * search's own thread reads the same way. A change does too, for the reads it
 * repeats after its card and for its draft's read-back (#5517). Google's elicitation guide still
 * wants every request shown, so each one the host answered is a line here.
 * Presentational only: no store, no fetch, no grouping.
 *
 * - **One line per request, or one for a run of them** from one call
 *   ("Google asked to read 3 threads: allowed for this session"). The line
 *   says what answered: the session grant, or the search or change the reads
 *   belong to.
 *   Pass a run only when the records name the same call; a consumer that
 *   cannot tell passes one entry per line.
 * - **Its details are Google's dialog as the payload carries it**, inert as
 *   on the card: each request's message (bold and line breaks only, a link
 *   or an image stays text, every hidden character drawn as its marker,
 *   three lines then "Show all"), its question, the choices it offered and
 *   the one Brain sent.
 * - **A grant's line ends that grant**: one press, one call. A search's or a
 *   change's own reads have no grant to end, so their line has no control.
 * - **An answer that never left is withheld** (#5576): Brain chose Allow
 *   once, then the request that carried it was stopped before it reached
 *   Google. The line says "withheld" where it would say what answered, in red,
 *   and its details say Google never received it, with the host's cause.
 */

/** One request the host answered without a card. Every string in `request` but `operation`, `tool` and `choices` is untrusted. */
export interface GoogleReadAnsweredEntry {
  /** The answered record's id. */
  id: string;
  request: GoogleReadRequest;
  /** Google's value Brain chose: Allow once. */
  choice: string;
  /**
   * The answer never left (#5576): the request that carried it was stopped
   * before it reached Google. `reason` is the host's own reason token, drawn as written.
   */
  withheld?: { reason: string };
}

/**
 * Where a grant stands, as the consumer knows it: still live (it can be
 * ended), being ended, ended (by the owner, or because it lapsed), or not
 * known (the list has not answered).
 */
export type GoogleReadGrantState = "live" | "ending" | "ended" | "unknown";

/** What answered the requests: the session's grant for the operation, or the search or change they belong to. */
export type GoogleReadAnsweredBy =
  | { kind: "grant"; grant: GoogleReadGrantState }
  | { kind: "search" }
  | { kind: "write" };

export interface GoogleReadAnsweredLineProps {
  /** The answered requests, oldest first: one, or a run that names one call, all for one tool. */
  entries: readonly GoogleReadAnsweredEntry[];
  answeredBy: GoogleReadAnsweredBy;
  /** Ends the grant that answered. Offered only for a live grant; a search's or a change's reads have none. */
  onEndGrant?: () => void;
}

/** Google's tool to the operation it reads: a search's own thread reads carry the search's operation and `get_thread`. */
const BY_TOOL: Record<string, GoogleReadOperation> = {
  search_threads: "gmail.search",
  get_thread: "gmail.thread.get",
  get_message: "gmail.message.get",
  get_draft: "gmail.draft.get",
  list_labels: "gmail.labels.list",
};

/** What the request reads, by its tool where the kit knows it. */
const readOperation = (request: GoogleReadRequest): GoogleReadOperation =>
  BY_TOOL[request.tool] ?? request.operation;

/** "read a thread", "read 3 threads", "search your mail 2 times". */
function askWords(operation: GoogleReadOperation, n: number): string {
  const times = n === 1 ? "" : ` ${n} times`;
  switch (operation) {
    case "gmail.search":
      return `search your mail${times}`;
    case "gmail.thread.get":
      return n === 1 ? "read a thread" : `read ${n} threads`;
    case "gmail.message.get":
      return n === 1 ? "read an email" : `read ${n} emails`;
    case "gmail.draft.get":
      return n === 1 ? "read a draft" : `read ${n} drafts`;
    case "gmail.labels.list":
      return `list your labels${times}`;
  }
}

/** What the grant covers, in the words the grant list uses. */
export const GRANT_WORDS: Record<GoogleReadOperation, string> = {
  "gmail.search": "searching your mail",
  "gmail.thread.get": "reading threads",
  "gmail.message.get": "reading emails",
  "gmail.draft.get": "reading drafts",
  "gmail.labels.list": "listing your labels",
};

const ANSWERED_BY = {
  grant: "allowed for this session",
  search: "allowed with the search",
  write: "allowed with the change",
} as const;

/** Why Brain answered, or only chose an answer that never left (#5576), by what answered. */
function why(answeredBy: GoogleReadAnsweredBy, verb: "answered" | "chose", words: string): string {
  switch (answeredBy.kind) {
    case "grant":
      return `Brain ${verb} Allow once for you: this chat holds a session grant for ${words}.`;
    case "search":
      return `Brain ${verb} Allow once for you: these reads belong to a search you allowed.`;
    case "write":
      return `Brain ${verb} Allow once for you: these reads belong to a change you allowed.`;
  }
}

const ICON = { grant: "repeat", search: "search", write: "edit" } as const;

/** What the details say when answers never left (#5576): one, all of several, or some of them. */
function withheldNote(held: number, count: number): string {
  if (count === 1) return "Google never received this answer: it was stopped before it left.";
  if (held === count)
    return "Google never received these answers: each was stopped before it left.";
  return held === 1
    ? "Google never received one of these answers: it was stopped before it left."
    : `Google never received ${held} of these answers: each was stopped before it left.`;
}

const row: CSSProperties = { display: "flex", alignItems: "center", gap: 8, minWidth: 0 };
const dd: CSSProperties = {
  margin: 0,
  minWidth: 0,
  font: `400 11px/1.5 ${font.mono}`,
  color: color.inkDim,
};

/** Google's dialog for one request, inert: its message, its question, the choices offered and the one sent. */
function Dialog({ entry }: { entry: GoogleReadAnsweredEntry }) {
  const { request } = entry;
  const sent = request.choices.indexOf(entry.choice);
  const sentLabel = sent === -1 ? { text: entry.choice, known: false } : choiceLabel(request, sent);
  const withheld = entry.withheld;
  const ids: [string, string | undefined][] = [
    ["Thread id", request.arguments.threadId],
    ["Message id", request.arguments.messageId],
    ["Draft id", request.arguments.draftId],
  ];
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      data-google-answered-dialog={entry.id}
    >
      {request.message !== undefined && request.message !== "" ? (
        <GoogleMessage text={request.message} truncated={request.messageTruncated} />
      ) : null}
      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr)",
          columnGap: 10,
          rowGap: 6,
          alignItems: "baseline",
        }}
      >
        {request.question !== undefined ? (
          <>
            <dt style={CAPS}>Question</dt>
            <dd
              style={{ ...dd, font: `400 12px/1.5 ${font.body}`, color: color.ink }}
              data-google-answered-question=""
            >
              <Field text={request.question} />
              {request.questionTruncated ? (
                <span style={{ ...META, display: "block" }}>Cut to fit</span>
              ) : null}
            </dd>
          </>
        ) : null}
        {request.arguments.query !== undefined ? (
          <>
            <dt style={CAPS}>Query</dt>
            <dd style={{ ...dd, color: color.ink }}>
              <Field text={request.arguments.query} />
            </dd>
          </>
        ) : null}
        <dt style={CAPS}>Choices</dt>
        <dd style={dd}>
          <ul
            style={{
              margin: 0,
              padding: 0,
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: 2,
            }}
            data-google-answered-choices=""
          >
            {request.choices.map((value, i) => {
              const label = request.labels?.[i];
              return (
                <li
                  key={`${i}-${value}`}
                  style={{ overflowWrap: "anywhere" }}
                  data-sent={i === sent ? "" : undefined}
                >
                  <span style={{ color: color.ink }}>
                    <Field text={value} />
                  </span>
                  {" · "}
                  {label !== undefined && label !== "" ? (
                    <span style={{ fontFamily: font.body }}>
                      <Field text={label} />
                      {request.labelsTruncated?.[i] ? " (cut)" : ""}
                    </span>
                  ) : (
                    <span style={{ fontStyle: "italic" }}>no label</span>
                  )}
                  {i === sent ? (
                    <span
                      style={{
                        color: withheld ? accent.red.ink : accent.teal.ink,
                        fontWeight: 600,
                      }}
                    >
                      {withheld ? " · withheld" : " · sent"}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </dd>
        <dt style={CAPS}>{withheld ? "Withheld" : "Sent"}</dt>
        <dd
          style={{ ...dd, font: `500 12px/1.5 ${font.body}`, color: color.ink }}
          data-google-answered-sent=""
        >
          {sentLabel.known ? sentLabel.text : <Field text={sentLabel.text} />}
        </dd>
        {withheld ? (
          <>
            <dt style={CAPS}>Cause</dt>
            <dd
              style={{ ...dd, color: color.ink, overflowWrap: "anywhere" }}
              data-google-answered-withheld=""
            >
              {withheld.reason}
            </dd>
          </>
        ) : null}
        {ids.map(([name, value]) =>
          value !== undefined ? (
            <div key={name} style={{ display: "contents" }}>
              <dt style={CAPS}>{name}</dt>
              <dd style={dd}>
                <Field text={value} />
              </dd>
            </div>
          ) : null,
        )}
      </dl>
    </div>
  );
}

export function GoogleReadAnsweredLine(p: GoogleReadAnsweredLineProps) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const first = p.entries[0];
  if (!first) return null;
  const operation = readOperation(first.request);
  const count = p.entries.length;
  const summary = count === 1 ? firstLine(first.request.message) : null;
  const grant = p.answeredBy.kind === "grant" ? p.answeredBy.grant : null;
  const words = GRANT_WORDS[operation];
  const endable = grant === "live" || grant === "ending";
  const held = p.entries.filter((entry) => entry.withheld).length;
  const allHeld = held === count;
  const outcome =
    held === 0
      ? ANSWERED_BY[p.answeredBy.kind]
      : allHeld
        ? "withheld"
        : `${ANSWERED_BY[p.answeredBy.kind]}, ${held} withheld`;
  // Brain chose Allow once for each request, and answered Google only where that answer left: a line none of whose answers left says "chose".
  const verb = held > 0 && allHeld ? "chose" : "answered";
  return (
    <div
      style={{ ...box, gap: 8, padding: open ? "0 12px 12px" : "0 12px", borderWidth: 1 }}
      data-google-read-answered=""
      data-answered-by={p.answeredBy.kind}
      data-entries={count}
      data-withheld={held > 0 ? held : undefined}
    >
      <div style={row}>
        <button
          type="button"
          className="bk-row"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          style={{
            ...row,
            flex: 1,
            gap: 7,
            minHeight: 44,
            textAlign: "start",
            font: `500 12px/1.4 ${font.body}`,
            color: color.ink,
            background: "transparent",
            border: 0,
            padding: 0,
            cursor: "pointer",
          }}
          data-google-answered-toggle=""
        >
          <Icon
            icon={held > 0 ? "withdrawn" : ICON[p.answeredBy.kind]}
            size={13}
            color={held > 0 ? accent.red.ink : accent.teal.ink}
          />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            data-google-answered-summary=""
          >
            {`Google asked to ${askWords(operation, count)}: `}
            <span
              style={{ fontWeight: 600, color: held > 0 ? accent.red.ink : undefined }}
              data-google-answered-outcome=""
            >
              {outcome}
            </span>
            {summary ? (
              <>
                {" · "}
                <Field text={summary} />
              </>
            ) : null}
          </span>
          <span
            aria-hidden="true"
            style={{
              flex: "none",
              display: "inline-flex",
              transform: open ? "rotate(90deg)" : undefined,
            }}
          >
            <Icon icon="next" size={11} color={color.inkMute} />
          </span>
        </button>
        {endable && p.onEndGrant ? (
          <Button
            label="End grant"
            ariaLabel={`End this chat's grant for ${words}`}
            tone="ghost"
            size="sm"
            block={false}
            reach
            disabled={grant === "ending"}
            onClick={p.onEndGrant}
            style={{ flex: "none" }}
          />
        ) : grant === "ended" ? (
          <span style={{ ...META, flex: "none" }} data-google-grant-ended="">
            Grant ended
          </span>
        ) : null}
      </div>
      <div
        id={detailsId}
        hidden={!open}
        style={{
          display: open ? "flex" : undefined,
          flexDirection: "column",
          gap: 12,
          minWidth: 0,
        }}
      >
        {open ? (
          <>
            <p style={{ ...note, color: color.inkDim }} data-google-answered-why="">
              {why(p.answeredBy, verb, words)}
            </p>
            {held > 0 ? (
              <p style={{ ...note, color: accent.red.ink }} data-google-answered-withheld-note="">
                {withheldNote(held, count)}
              </p>
            ) : null}
            {count === 1 ? (
              <Dialog entry={first} />
            ) : (
              <ol
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
                data-google-answered-entries=""
              >
                {p.entries.map((entry, i) => (
                  <li
                    key={entry.id}
                    style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
                    data-google-answered-entry={entry.id}
                  >
                    <span
                      style={CAPS}
                    >{`${OPERATION[readOperation(entry.request)].short} ${i + 1} of ${count}`}</span>
                    <Dialog entry={entry} />
                  </li>
                ))}
              </ol>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
