import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { Button } from "../primitives/Button.js";
import { guardApprovalActivation } from "../internal/approval-activation.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font, token } from "../tokens.js";
import { revealInvisibles } from "./reveal-invisibles.js";
import { accessibleName, CAPS, Field, META, When, type GmailDate } from "./shared.js";

/**
 * Google's approval of one read, answered by the owner (#5208; ruling 8 and
 * its session-grant amendment, card design D1–D7).
 *
 * Google's Gmail MCP server asks before every mail read and returns nothing
 * without an answer. The host relays each request as a `google` permission
 * card (#4207); this is that card. Presentational only: no store, no fetch.
 *
 * - **Brain's question is the title** (D1). Google's message sits under it,
 *   labelled as Google's description, inert: bold and line breaks only, a
 *   link or an image stays text, every hidden character is drawn as its
 *   marker, and past three lines it folds behind "Show all" (D2, D3).
 * - **A thread or message read names its mail** (#5268), between the title
 *   and Google's message: the subject, the sender and the date that this
 *   chat's own earlier results gave, inert, whatever Google's message says.
 *   When the host reports `not_returned`, it says the mail is not from those
 *   results and names nothing; for `unavailable`, it says it can't name it.
 * - **Every choice Google offers, in Google's order, one tap each** (D6).
 *   A known value takes Brain's label, which says in words what an Always
 *   choice covers for this operation (D5); any other shows Google's label,
 *   inert, or its raw value. Brain's own "Allow for this session" sits right
 *   after "Allow once", only where Google offers Allow once and the host
 *   says the grant can be recorded.
 * - **The rest of Google's request is collapsed** (D4): its question, each
 *   choice's raw value beside Google's label, the tool name and the ids.
 * - **Answered, it is one line** (D7), with the whole card behind it. A
 *   card settled elsewhere, or closed unanswered, says so and names no choice.
 */

/** The read operations the host relays (`GOOGLE_READ_OPERATIONS`). */
export type GoogleReadOperation =
  | "gmail.search"
  | "gmail.thread.get"
  | "gmail.message.get"
  | "gmail.draft.get"
  | "gmail.labels.list";

/** One read request, as the host's payload carries it. Every string but `operation`, `tool` and `choices` is untrusted. */
export interface GoogleReadRequest {
  operation: GoogleReadOperation;
  /** Google's tool name, shown only in the collapsed request. */
  tool: string;
  arguments: {
    query?: string;
    pageSize?: number;
    threadId?: string;
    messageId?: string;
    draftId?: string;
    messageFormat?: string;
  };
  argumentsTruncated?: boolean;
  /** Google's choice values, in Google's order. */
  choices: readonly string[];
  /** Google's label for each choice, index for index. */
  labels?: readonly string[];
  labelsTruncated?: readonly boolean[];
  /** Google's description of the action. */
  message?: string;
  messageTruncated?: boolean;
  /** Google's confirmation question. */
  question?: string;
  questionTruncated?: boolean;
  /** The host can record Brain's session grant for this request. */
  sessionGrant: boolean;
}

/** How a card closed without an answer from this screen. */
export type GoogleReadClosure = "answered" | "expired" | "ended" | "revoked" | "unlisted";

/** What the owner chose: Google's value, and whether Brain also keeps it for the session. */
export interface GoogleReadAnswer {
  choice: string;
  forSession?: boolean;
}

/**
 * The mail a thread or message read is for, as Brain recorded it from this
 * chat's own earlier results (#5268), or `known: false` with why it is not
 * named: `not_returned`, Brain's record of those results has no entry for
 * the id and no gap, or `unavailable`, that record has a gap or cannot be
 * read (`GOOGLE_READ_ITEM_UNKNOWN_REASONS` states the one residual). `subject`
 * and `sender` (the display name) are
 * untrusted; `null` is not given. The date arrives formatted: the kit never
 * computes a time.
 */
export type GoogleReadItem =
  | {
      known: true;
      subject: string | null;
      subjectTruncated?: boolean;
      sender: string | null;
      senderTruncated?: boolean;
      date: GmailDate | null;
    }
  | { known: false; reason: "not_returned" | "unavailable" };

export interface GoogleReadApprovalCardProps {
  request: GoogleReadRequest;
  /** The mail a thread or message read is for (#5268). Any other operation draws none. */
  item?: GoogleReadItem;
  /** The chat has read input its owner did not write. */
  tainted?: boolean;
  /** Present once answered here: the card collapses to one line (D7). */
  answer?: GoogleReadAnswer;
  /**
   * Settled without an answer from this screen: answered on another device
   * (`answered`), expired with nobody's answer, as the host confirmed
   * (`expired`), or, in a restored card's words (D52 §4 R3), ended with its
   * turn, which does not say whether anyone answered (`ended`), no longer
   * the owner's to answer (`revoked`), or no longer waiting for a reason not
   * yet known (`unlisted`). The choice is not known, so the line names
   * none. `answer` wins.
   */
  closed?: GoogleReadClosure;
  /** Absent: the choices are drawn but cannot be tapped. */
  onAnswer?: (answer: GoogleReadAnswer) => void;
}

export const OPERATION: Record<
  GoogleReadOperation,
  { question: string; short: string; any: string; one: string }
> = {
  "gmail.search": {
    question: "Search your mail?",
    short: "Mail search",
    any: "Always allow searching your mail",
    one: "Always allow this search",
  },
  "gmail.thread.get": {
    question: "Read this email thread?",
    short: "Read thread",
    any: "Always allow reading any thread",
    one: "Always allow this thread",
  },
  "gmail.message.get": {
    question: "Read this email?",
    short: "Read email",
    any: "Always allow reading any email",
    one: "Always allow this email",
  },
  "gmail.draft.get": {
    question: "Read this draft?",
    short: "Read draft",
    any: "Always allow reading any draft",
    one: "Always allow this draft",
  },
  "gmail.labels.list": {
    question: "List your mail labels?",
    short: "List labels",
    any: "Always allow listing your labels",
    one: "Always allow this label list",
  },
};

/**
 * What a pending read card is called (#5579): its group's accessible name, and
 * the name a host gives the focus target it wraps the card in, so focus that
 * comes back to the card after a redraw is announced as the card.
 */
export function googleReadCardName(operation: GoogleReadOperation): string {
  return `Google asks: ${OPERATION[operation].question}`;
}

/** The six values Google's elicitation guide documents. */
const ALWAYS = new Set([
  "ALLOW_TOOL_ALWAYS",
  "ALLOW_RESOURCE_ALWAYS",
  "ALLOW_OWNER_ALWAYS",
  "ALLOW_AUDIENCE_ALWAYS",
]);

/** Brain's label for a value it knows, in words that state its scope (D5); `null` for any other. */
function knownChoiceLabel(operation: GoogleReadOperation, choice: string): string | null {
  const words = OPERATION[operation];
  switch (choice) {
    case "ALLOW_ONCE":
      return "Allow once";
    case "DENY_ONCE":
      return "Don't allow";
    case "ALLOW_TOOL_ALWAYS":
      return words.any;
    case "ALLOW_RESOURCE_ALWAYS":
      return words.one;
    case "ALLOW_OWNER_ALWAYS":
      return "Always allow this owner's items";
    case "ALLOW_AUDIENCE_ALWAYS":
      return "Always allow for this audience";
    default:
      return null;
  }
}

/** A choice as drawn: Brain's label, Google's label, or the raw value. */
export function choiceLabel(
  request: GoogleReadRequest,
  index: number,
): { text: string; known: boolean } {
  const value = request.choices[index]!;
  const known = knownChoiceLabel(request.operation, value);
  if (known) return { text: known, known: true };
  const google = request.labels?.[index];
  return { text: google !== undefined && google !== "" ? google : value, known: false };
}

const CLOSED_WORDS: Record<GoogleReadClosure, string> = {
  answered: "Answered on another device",
  expired: "Ended without an answer",
  ended: "Ended with the turn",
  revoked: "No longer yours to answer",
  unlisted: "No longer waiting",
};

/**
 * The answered line's first words (D7): the choice, with an Always choice's
 * scope ("Always allowed this thread"), or `null` for a value Brain does not
 * know, whose line quotes Google's own label instead.
 */
function answeredWords(
  request: GoogleReadRequest,
  answer: GoogleReadAnswer | GoogleReadClosure,
): string | null {
  if (typeof answer === "string") return CLOSED_WORDS[answer];
  if (answer.forSession) return "Allowed for this session";
  if (answer.choice === "ALLOW_ONCE") return "Allowed once";
  if (answer.choice === "DENY_ONCE") return "Not allowed";
  const known = knownChoiceLabel(request.operation, answer.choice);
  return known?.startsWith("Always allow ")
    ? `Always allowed ${known.slice("Always allow ".length)}`
    : null;
}

/**
 * What a read card is called once it settled (#5588): "Google read approval:",
 * then its outcome in the answered line's own words, then what was read
 * ("Google read approval: allowed once, read thread"). The name a host gives
 * the group it wraps an answered or closed card in, so the transcript reads
 * it as settled, never as still asking. A choice Brain does not know is named
 * by Google's label, as the line quotes it, every hidden character spoken.
 */
export function googleReadSettledName(
  request: GoogleReadRequest,
  settled: GoogleReadAnswer | GoogleReadClosure,
): string {
  const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
  let outcome = answeredWords(request, settled);
  if (outcome === null && typeof settled !== "string") {
    const chosen = request.choices.indexOf(settled.choice);
    outcome = `chose ${accessibleName(chosen === -1 ? settled.choice : choiceLabel(request, chosen).text)}`;
  }
  return `Google read approval: ${lower(outcome ?? "")}, ${lower(OPERATION[request.operation].short)}`;
}

/** The first line of Google's message, with its bold markers dropped: the answered line's summary. */
export function firstLine(message: string | undefined): string | null {
  const line = message
    ?.split(/\r?\n/)
    .find((l) => l.trim() !== "")
    ?.replace(/\*\*/g, "")
    .trim();
  return line ? line : null;
}

/** What a read's item is called, for the operations that name one (#5268). */
const ITEM_NOUN: Partial<Record<GoogleReadOperation, string>> = {
  "gmail.thread.get": "thread",
  "gmail.message.get": "email",
};

const TAINT_LINE =
  "This chat may have read text you didn't write, and that text can steer this read. Allow it only if you asked for it.";
const SESSION_NOTE =
  "Kept by Brain for this chat, up to 24 hours. Google gets Allow once each time.";
const ALWAYS_NOTE =
  "Always choices are saved on your Google account, and Google stops asking for that tool, item or owner.";

export const box: CSSProperties = {
  border: `2px solid ${token("surface-border-amber")}`,
  background: token("surface-tint-amber"),
  borderRadius: 14,
  padding: 12,
  boxSizing: "border-box",
  width: "100%",
  display: "flex",
  flexDirection: "column",
  gap: 10,
  minWidth: 0,
};
export const head: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  font: `600 11.5px/1.3 ${font.mono}`,
  color: color.ink,
};
const title: CSSProperties = {
  margin: 0,
  font: `600 15px/1.35 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
export const note: CSSProperties = {
  margin: 0,
  font: `400 11px/1.5 ${font.body}`,
  color: color.inkMute,
};

/**
 * Google's message, inert (D2): `**bold**` and line breaks are the only
 * markup it keeps. Everything else, a link, an image, a tag, stays the text
 * Google sent, and each hidden character is drawn as its marker by `Field`.
 */
function InertMessage({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  return (
    <>
      {lines.map((line, i) => (
        <span key={i} style={{ display: "block", minHeight: "1.7em" }}>
          {line.split(/(\*\*[^*\n]+?\*\*)/g).map((part, j) =>
            part.length > 4 && part.startsWith("**") && part.endsWith("**") ? (
              <strong key={j} style={{ fontWeight: 650 }}>
                <Field text={part.slice(2, -2)} />
              </strong>
            ) : part === "" ? null : (
              <Field key={j} text={part} />
            ),
          )}
        </span>
      ))}
    </>
  );
}

/** Google's description under the title: a quoted block, three lines then "Show all" (D1–D3). */
export function GoogleMessage({ text, truncated }: { text: string; truncated?: boolean }) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [open, text]);
  return (
    <figure
      style={{
        margin: 0,
        borderInlineStart: `3px solid ${accent.purple.mark}`,
        paddingInlineStart: 10,
        display: "flex",
        flexDirection: "column",
        gap: 4,
        minWidth: 0,
      }}
      data-google-message=""
    >
      <figcaption style={CAPS}>Google's description</figcaption>
      <div
        ref={body}
        id={id}
        dir="auto"
        className={open ? undefined : "bk-ut-clamp"}
        data-cut={!open && cut ? "" : undefined}
        data-untrusted-text=""
        style={{
          ...({ "--ut-lines": 3, "--ut-lines-narrow": 3 } as CSSProperties),
          font: `400 12.5px/1.7 ${font.body}`,
          color: color.ink,
          unicodeBidi: "isolate",
          overflowWrap: "anywhere",
          minWidth: 0,
        }}
      >
        <InertMessage text={text} />
      </div>
      {cut || open ? (
        <button
          type="button"
          className="bk-text-btn"
          data-tone="inherit"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          style={{
            alignSelf: "flex-start",
            font: `500 12px/20px ${font.body}`,
            color: color.inkDim,
            textDecoration: "none",
          }}
          data-google-message-toggle=""
        >
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
      {truncated ? <span style={META}>Cut to fit · Google sent more</span> : null}
    </figure>
  );
}

/**
 * The mail a read is for, under Brain's question (#5268). Named, it is a
 * quoted block like Google's description, because the subject and the sender
 * are text someone else wrote: inert through `Field`, captioned with where
 * Brain got them. Not named, it is one plain line in Brain's own words: the
 * not-from-this-chat line for `not_returned`, the incomplete-record line for
 * `unavailable` (`GOOGLE_READ_ITEM_UNKNOWN_REASONS` states the residual).
 */
function Item({ operation, item }: { operation: GoogleReadOperation; item?: GoogleReadItem }) {
  const noun = ITEM_NOUN[operation];
  if (!item || !noun) return null;
  if (!item.known) {
    const sure = item.reason === "not_returned";
    return (
      <p
        style={{ margin: 0, font: `400 12.5px/1.5 ${font.body}`, color: color.inkDim }}
        data-google-item={sure ? "unknown" : "unavailable"}
      >
        {sure
          ? `Not from this chat's results. Brain can't say which ${noun} this is.`
          : `Brain can't name this ${noun}: its record of this chat's results is incomplete.`}
      </p>
    );
  }
  // As a Gmail row says a missing one.
  const absent: CSSProperties = { fontStyle: "italic", fontWeight: 400, color: color.inkMute };
  return (
    <figure
      style={{
        margin: 0,
        borderInlineStart: `3px solid ${accent.purple.mark}`,
        paddingInlineStart: 10,
        display: "flex",
        flexDirection: "column",
        gap: 2,
        minWidth: 0,
      }}
      data-google-item="named"
    >
      <figcaption style={{ ...CAPS, marginBottom: 2 }}>From this chat's results</figcaption>
      <span
        style={{
          font: `600 13px/1.45 ${font.body}`,
          color: color.ink,
          overflowWrap: "anywhere",
          minWidth: 0,
        }}
        data-google-item-subject=""
      >
        {item.subject ? <Field text={item.subject} /> : <span style={absent}>— no subject</span>}
        {item.subjectTruncated ? <span style={META}> (cut)</span> : null}
      </span>
      <span
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          columnGap: 6,
          font: `400 12px/1.5 ${font.body}`,
          color: color.inkDim,
          minWidth: 0,
        }}
        data-google-item-meta=""
      >
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }} data-google-item-sender="">
          {item.sender ? (
            <Field text={item.sender} />
          ) : (
            <span style={absent}>— sender not given</span>
          )}
          {item.senderTruncated ? <span style={META}> (cut)</span> : null}
        </span>
        {item.date ? (
          <>
            <span aria-hidden="true">·</span>
            <When date={item.date} style={META} />
          </>
        ) : null}
      </span>
    </figure>
  );
}

/** The arguments a reader needs to judge the request, inert: a search's query and page size. */
function Arguments({ request }: { request: GoogleReadRequest }) {
  const { query, pageSize } = request.arguments;
  if (query === undefined && pageSize === undefined) return null;
  return (
    <dl
      style={{
        margin: 0,
        display: "grid",
        gridTemplateColumns: "auto minmax(0, 1fr)",
        columnGap: 10,
        rowGap: 4,
        alignItems: "baseline",
      }}
      data-google-arguments=""
    >
      {query !== undefined ? (
        <>
          <dt style={CAPS}>Query</dt>
          <dd
            style={{ margin: 0, font: `400 12px/1.5 ${font.mono}`, color: color.ink, minWidth: 0 }}
          >
            <Field text={query} />
          </dd>
        </>
      ) : null}
      {pageSize !== undefined ? (
        <>
          <dt style={CAPS}>Results</dt>
          <dd style={{ margin: 0, ...META, color: color.inkDim }}>
            Up to {pageSize} {pageSize === 1 ? "thread" : "threads"}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

/** The rest of Google's request, collapsed (D4): its question, each raw value with Google's label, the tool and the ids. */
function GoogleRequest({ request }: { request: GoogleReadRequest }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const ids: [string, string | undefined][] = [
    ["Thread id", request.arguments.threadId],
    ["Message id", request.arguments.messageId],
    ["Draft id", request.arguments.draftId],
    ["Format", request.arguments.messageFormat],
  ];
  const row: CSSProperties = {
    margin: 0,
    minWidth: 0,
    font: `400 11px/1.5 ${font.mono}`,
    color: color.inkDim,
  };
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
      data-google-request=""
    >
      <button
        type="button"
        className="bk-text-btn"
        data-tone="inherit"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        style={{
          alignSelf: "flex-start",
          font: `500 12px/20px ${font.body}`,
          color: color.inkDim,
          textDecoration: "none",
        }}
        data-google-request-toggle=""
      >
        <span
          aria-hidden="true"
          style={{
            display: "inline-flex",
            marginInlineEnd: 6,
            transform: open ? "rotate(90deg)" : undefined,
          }}
        >
          <Icon icon="next" size={11} color={color.inkMute} />
        </span>
        Google's request
      </button>
      <div id={id} hidden={!open} data-google-request-details="">
        {open ? (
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
                <dd style={{ ...row, font: `400 12px/1.5 ${font.body}`, color: color.ink }}>
                  <Field text={request.question} />
                  {request.questionTruncated ? (
                    <span style={{ ...META, display: "block" }}>Cut to fit</span>
                  ) : null}
                </dd>
              </>
            ) : null}
            <dt style={CAPS}>Choices</dt>
            <dd style={row}>
              <ul
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
                data-google-raw-choices=""
              >
                {request.choices.map((value, i) => {
                  const label = request.labels?.[i];
                  return (
                    <li key={`${i}-${value}`} style={{ overflowWrap: "anywhere" }}>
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
                    </li>
                  );
                })}
              </ul>
            </dd>
            <dt style={CAPS}>Tool</dt>
            <dd style={row}>{request.tool}</dd>
            {ids.map(([name, value]) =>
              value !== undefined ? (
                <div key={name} style={{ display: "contents" }}>
                  <dt style={CAPS}>{name}</dt>
                  <dd style={row}>
                    <Field text={value} />
                  </dd>
                </div>
              ) : null,
            )}
            {request.argumentsTruncated ? (
              <>
                <dt style={CAPS}>Note</dt>
                <dd style={row}>Some arguments were cut to fit.</dd>
              </>
            ) : null}
          </dl>
        ) : null}
      </div>
    </div>
  );
}

/** The amber line a card carries in a chat that has read untrusted input. */
function TaintBanner() {
  return (
    <div
      role="note"
      style={{
        display: "flex",
        gap: 7,
        alignItems: "flex-start",
        font: `500 11.5px/1.5 ${font.body}`,
        color: accent.gold.ink,
      }}
      data-google-taint=""
    >
      <span style={{ flex: "none", display: "inline-flex", paddingTop: 2 }}>
        <Icon icon="attention" size={13} color={accent.gold.ink} />
      </span>
      <span>{TAINT_LINE}</span>
    </div>
  );
}

/** What follows Brain's question: the item, Google's description and the inert arguments, shared by the pending card and the answered card's details. */
function Request({
  request,
  item,
  tainted,
  children,
}: {
  request: GoogleReadRequest;
  item?: GoogleReadItem;
  tainted?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      <Item operation={request.operation} item={item} />
      {tainted ? <TaintBanner /> : null}
      {request.message !== undefined && request.message !== "" ? (
        <GoogleMessage text={request.message} truncated={request.messageTruncated} />
      ) : null}
      <Arguments request={request} />
      {children}
      <GoogleRequest request={request} />
    </>
  );
}

/** Every choice, in Google's order, with Brain's session choice right after Allow once (D6). */
function Choices({
  request,
  onAnswer,
}: {
  request: GoogleReadRequest;
  onAnswer?: (answer: GoogleReadAnswer) => void;
}) {
  const session = request.sessionGrant && request.choices.includes("ALLOW_ONCE");
  // The Always note follows the last Always choice, wherever Google put it, as in D1's sketch.
  const lastAlways = request.choices.findLastIndex((value) => ALWAYS.has(value));
  const sessionNote = useId(),
    alwaysNote = useId();
  const pick = (answer: GoogleReadAnswer) => (onAnswer ? () => onAnswer(answer) : undefined);
  // A decision takes a 44px box, as ApprovalCard's do; no `reach`, which is for smaller paint.
  // Google's own label can be long and unbroken: it wraps inside the button.
  const decision: CSSProperties = { minHeight: 44, overflowWrap: "anywhere" };
  const buttons: ReactNode[] = [];
  request.choices.forEach((value, i) => {
    const { text, known } = choiceLabel(request, i);
    const always = ALWAYS.has(value);
    const effect = always ? "Google account" : known ? undefined : "Google's words";
    buttons.push(
      <Button
        key={`${i}-${value}`}
        label={known ? text : revealInvisibles(text)}
        ariaLabel={[known ? text : accessibleName(text), effect].filter(Boolean).join(", ")}
        ariaDescribedBy={always ? alwaysNote : undefined}
        tone={value === "ALLOW_ONCE" ? "primary" : value === "DENY_ONCE" ? "danger" : "ghost"}
        size="md"
        effect={effect}
        style={decision}
        onClick={pick({ choice: value })}
      />,
    );
    if (i === lastAlways)
      buttons.push(
        <p
          key="always-note"
          id={alwaysNote}
          style={{ ...note, paddingInline: 4, marginTop: -5 }}
          data-google-always-note=""
        >
          {ALWAYS_NOTE}
        </p>,
      );
    if (value === "ALLOW_ONCE" && session) {
      buttons.push(
        <div
          key="session"
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
          data-google-session-choice=""
        >
          <Button
            label="Allow for this session"
            ariaLabel="Allow for this session, Brain"
            ariaDescribedBy={sessionNote}
            tone="ghost"
            size="md"
            effect="Brain"
            style={decision}
            onClick={pick({ choice: "ALLOW_ONCE", forSession: true })}
          />
          <p id={sessionNote} style={{ ...note, paddingInline: 4 }}>
            {SESSION_NOTE}
          </p>
        </div>,
      );
    }
  });
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 9 }} data-google-choices="">
      {buttons}
    </div>
  );
}

export function GoogleReadApprovalCard(p: GoogleReadApprovalCardProps) {
  const words = OPERATION[p.request.operation];
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const settled = p.answer ?? p.closed;
  if (settled) {
    const summary = firstLine(p.request.message);
    const chosen = p.answer ? p.request.choices.indexOf(p.answer.choice) : -1;
    const chosenLabel = !p.answer
      ? null
      : p.answer.forSession
        ? { text: "Allow for this session", known: true }
        : chosen === -1
          ? { text: p.answer.choice, known: false }
          : choiceLabel(p.request, chosen);
    const declined = p.answer ? p.answer.choice === "DENY_ONCE" : p.closed !== "answered";
    return (
      <div
        style={{ ...box, gap: 8, padding: open ? 12 : "0 12px", borderWidth: 1 }}
        data-google-read-approval=""
        data-answered=""
      >
        <button
          type="button"
          className="bk-row"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minHeight: 44,
            width: "100%",
            textAlign: "start",
            font: `500 12px/1.4 ${font.body}`,
            color: color.ink,
            background: "transparent",
            border: 0,
            padding: 0,
            cursor: "pointer",
            minWidth: 0,
          }}
          data-google-answered-line=""
        >
          <Icon
            icon={declined ? (p.answer ? "deny" : "withdrawn") : "confirm"}
            size={13}
            color={declined ? (p.answer ? accent.red.ink : color.inkMute) : accent.teal.ink}
          />
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            data-google-answered-text=""
          >
            <span style={{ fontWeight: 600 }}>
              {answeredWords(p.request, settled) ?? (
                <>
                  Chose <Field text={chosenLabel!.text} />
                </>
              )}
            </span>
            {" · "}
            {words.short}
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
        <div
          id={detailsId}
          hidden={!open}
          style={{
            display: open ? "flex" : undefined,
            flexDirection: "column",
            gap: 10,
            minWidth: 0,
          }}
        >
          {open ? (
            <>
              <h3 style={title}>{words.question}</h3>
              <Request request={p.request} item={p.item} tainted={p.tainted}>
                {chosenLabel ? (
                  <p style={{ ...note, color: color.inkDim }} data-google-answer="">
                    You chose:{" "}
                    {chosenLabel.known ? chosenLabel.text : <Field text={chosenLabel.text} />}
                  </p>
                ) : null}
              </Request>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label={googleReadCardName(p.request.operation)}
      style={box}
      data-google-read-approval=""
      onKeyDownCapture={guardApprovalActivation}
    >
      <div style={head}>
        <Icon icon="approval" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Gmail</span>
        <Chip label="Google asks" tone="amber" variant="soft" mono={false} />
      </div>
      <h3 style={title}>{words.question}</h3>
      <Request request={p.request} item={p.item} tainted={p.tainted}>
        <Choices request={p.request} onAnswer={p.onAnswer} />
      </Request>
    </div>
  );
}
