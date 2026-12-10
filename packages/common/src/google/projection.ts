/**
 * Projections from codec records to the results a Google read returns
 * (plan §6, "What structured means, exactly").
 *
 * **Structured** results are built field by field, never by copying a
 * record, and every value in them passed one validator from a closed set:
 *
 * - a Gmail message, thread or draft id, or a label id, matching its shape
 *   (system labels from the closed list only);
 * - a label name from the account's label list, escaped and capped
 *   ({@link escapeGmailLabelName});
 * - an RFC 3339 timestamp; a non-negative integer; a size bucket; a boolean;
 *   a closed enum (label type);
 * - a host-minted cursor ({@link isGoogleHostCursor}); minting is the host's;
 * - Gmail's web link to a message ({@link isGmailWebLink}): Gmail's own
 *   origin, URL characters only, and no address in any encoding. Unlike the
 *   other fields it is left out, not null, when it fails, so a message
 *   without one reads the same whether it was read before the field existed
 *   or since.
 *
 * A value that fails its validator is dropped (null, or left out of a list),
 * never passed through. An item whose own id fails is left out whole. No
 * header, address, name, subject, snippet, body or attachment name can reach
 * a structured result.
 *
 * **Content** results add, under one `untrusted` key per item, the text a
 * third party wrote: from, to, cc, bcc, reply-to, subject, date header,
 * snippet, the text body and attachment metadata, bounded and truncated as
 * plan §9 says. A content result taints the session (`google_result`) before
 * it returns; that is the host's job, not this module's.
 *
 * Neither projection enforces `hidden_labels`: the host filters records
 * before projecting them.
 */
import { GMAIL_LIMITS } from "./catalog.js";
import {
  gmailLabelKind,
  isGmailDraftId,
  isGmailMessageId,
  isGmailThreadId,
  isGoogleHostCursor,
  isKnownGmailLabelId,
} from "./ids.js";
import type { McpDraft, McpLabel, McpMessage, McpSearchPage, McpThread } from "./mcp/codecs.js";
type SearchThread = McpSearchPage["threads"][number];

// --------------------------------------------------------------- validators

/** Size buckets (plan §4): the exact size is sender-controlled, so only its order of magnitude is structured. */
export const GMAIL_SIZE_BUCKETS = [
  "under_10kb",
  "under_100kb",
  "under_1mb",
  "1mb_or_more",
] as const;
export type GmailSizeBucket = (typeof GMAIL_SIZE_BUCKETS)[number];

/** A safe integer of zero or more. */
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The bucket of a size in bytes (10 KiB, 100 KiB, 1 MiB boundaries), or null when it is not a size. */
export function gmailSizeBucket(bytes: unknown): GmailSizeBucket | null {
  if (!isNonNegativeInteger(bytes)) return null;
  if (bytes < 10 * 1024) return "under_10kb";
  if (bytes < 100 * 1024) return "under_100kb";
  if (bytes < 1024 * 1024) return "under_1mb";
  return "1mb_or_more";
}

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

/** An RFC 3339 date-time with a real calendar date, upper-case `T` and `Z`, and no leap second. */
export function isRfc3339Timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = RFC3339.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  if (match[8] !== "Z" && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false;
  return true;
}

/**
 * Characters a label name cannot show as themselves: controls (`Cc`), format
 * characters (`Cf`: the bidirectional controls, zero-width characters and
 * tags), surrogates, unassigned code points, line and paragraph separators,
 * every other default-ignorable code point, and the backslash, so that an
 * escape is never ambiguous.
 */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\\]/gu;

/** The longest escaped name: 225 code points, each at most `\u{10FFFF}` (ten characters). */
export const GMAIL_LABEL_NAME_ESCAPED_MAX = GMAIL_LIMITS.labelNameChars * 10;

/**
 * A label name made safe to show (ruling 5): each unshowable character
 * becomes a visible `\u{XXXX}` escape and a backslash becomes `\\`.
 *
 * The 225-character cap applies **before** escaping, to the name as Gmail
 * stores it, counted in code points: Gmail never mints a longer name, so a
 * longer value is not a label name and is dropped (null), never truncated.
 * An escaped name may therefore be longer than 225 characters, up to
 * {@link GMAIL_LABEL_NAME_ESCAPED_MAX}. An empty name is dropped.
 */
export function escapeGmailLabelName(name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0) return null;
  if ([...name].length > GMAIL_LIMITS.labelNameChars) return null;
  return name.replace(UNSHOWABLE, (char) =>
    char === "\\"
      ? "\\\\"
      : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`,
  );
}

/**
 * Label id to name, from the account's label list. It holds raw names; the
 * projections escape every name they output, so a directory built by hand
 * cannot carry an unescaped one.
 */
export type GmailLabelDirectory = ReadonlyMap<string, string>;

export function gmailLabelDirectory(labels: readonly McpLabel[]): GmailLabelDirectory {
  const directory = new Map<string, string>();
  for (const label of labels) {
    if (isKnownGmailLabelId(label.labelId) && typeof label.name === "string")
      directory.set(label.labelId, label.name);
  }
  return directory;
}

/** Gmail's own web origin: every web link a result carries, and a note's source line accepts, starts with it. */
export const GMAIL_WEB_ORIGIN = "https://mail.google.com/";
/** The longest web link a result carries: the origin and 2,000 more characters, as a note's source line accepts. */
export const GMAIL_WEB_LINK_MAX = GMAIL_WEB_ORIGIN.length + 2000;
/** Gmail's origin, then only URL characters (RFC 3986's unreserved and reserved, and `%`), with no `@`. */
const WEB_LINK = /^https:\/\/mail\.google\.com\/[A-Za-z0-9\-._~:/?#[\]!$&'()*+,;=%]*$/;

/**
 * How often {@link holdsAddress} decodes a text: a text still encoded after
 * that many decodings is read as holding an address. Each decoding peels one
 * layer of every encoding at once, so this is the deepest nesting it reads.
 */
const ADDRESS_DECODINGS = 4;
/**
 * The HTML named references whose character can spell an address or start
 * another encoding: `@`, `&`, `#`, `%`, `\`, `{` and `}`. No other name in
 * the HTML list stands for one of these characters, an ASCII digit or an
 * ASCII letter but `fj` (`&fjlig;`, which spells no encoding), so decoding
 * only these finds every address that decoding all of them finds (the note
 * rule's tests hold this list to the whole HTML list).
 */
const ADDRESS_REFERENCES: Readonly<Record<string, string>> = {
  commat: "@",
  amp: "&",
  AMP: "&",
  num: "#",
  percnt: "%",
  bsol: "\\",
  lcub: "{",
  lbrace: "{",
  rcub: "}",
  rbrace: "}",
};
const ADDRESS_REFERENCE_NAMES = Object.keys(ADDRESS_REFERENCES).sort((a, b) => b.length - a.length);

function addressCodePoint(value: number, raw: string): string {
  return Number.isInteger(value) &&
    value > 0 &&
    value <= 0x10ffff &&
    (value < 0xd800 || value > 0xdfff)
    ? String.fromCodePoint(value)
    : raw;
}

/**
 * One layer of every encoding the Google note rule's normalisation reads
 * (`noteWords`, `packages/ui-server/src/google/note-rule.ts`), peeled at
 * once: JSON and Unicode escapes (`\u0040`, `\u{40}`), a Markdown backslash
 * escape of punctuation, percent-encoding (a run at a time where it is UTF-8,
 * otherwise each ASCII byte of it), decimal and hex character references,
 * closed or not, and the named ones of {@link ADDRESS_REFERENCES}, closed or
 * not.
 */
function decodeAddressLayer(text: string): string {
  return (
    text
      .replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (raw, braced?: string, hex?: string) =>
        addressCodePoint(parseInt(braced ?? hex ?? "", 16), raw),
      )
      .replace(/\\([!-/:-@[-`{-~])/g, "$1")
      .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run.replace(/%[0-7][0-9a-fA-F]/g, (byte) =>
            String.fromCharCode(parseInt(byte.slice(1), 16)),
          );
        }
      })
      // Every digit, as an HTML reader takes them: leading zeros do not end a reference.
      .replace(/&#(?:([0-9]+)|[xX]([0-9a-fA-F]+));?/g, (raw, decimal?: string, hex?: string) =>
        addressCodePoint(decimal ? parseInt(decimal, 10) : parseInt(hex ?? "", 16), raw),
      )
      .replace(/&([A-Za-z][A-Za-z0-9]{1,31});?/g, (raw, name: string) => {
        const closed = raw.endsWith(";");
        const exact = ADDRESS_REFERENCES[name];
        if (exact !== undefined) return exact;
        // An unclosed one, as a reader decodes it: the longest name the list knows wins.
        const known = ADDRESS_REFERENCE_NAMES.find((candidate) => name.startsWith(candidate));
        return known === undefined || closed
          ? raw
          : ADDRESS_REFERENCES[known]! + name.slice(known.length);
      })
  );
}

/**
 * Whether `text` holds an address (#5612): an `@` (or a character that folds
 * to one), plainly or in any encoding the Google note rule's normalisation
 * reads, nested in any order, decoded until nothing more decodes. A text
 * still encoded after {@link ADDRESS_DECODINGS} decodings holds one too: an
 * encoding nested that deep is not something a link or a display name needs.
 * The one judge of both a Gmail web link a result carries
 * ({@link isGmailWebLink}) and a note's source line (`sourceLines`,
 * `packages/ui-server/src/google/note-rule.ts`), so the two never disagree.
 */
export function holdsAddress(text: string): boolean {
  let value = text;
  for (let pass = 0; pass <= ADDRESS_DECODINGS; pass++) {
    if (value.normalize("NFKC").includes("@")) return true;
    const next = decodeAddressLayer(value);
    if (next === value) return false;
    value = next;
  }
  return true;
}

/**
 * Gmail's web link to a message (`viewUrl`), as a result may carry it and a
 * note's source line may end with it (#5126; ruling 7, Nov 30 Q15): Gmail's
 * own origin, URL characters only, every escape well formed, at most
 * {@link GMAIL_WEB_LINK_MAX} characters, and no address in any encoding
 * ({@link holdsAddress}). A link that holds one (a draft's does, and the live
 * shape check of 2026-12-10 saw thread and message links that do) is not a
 * web link Brain passes on.
 */
export function isGmailWebLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length > GMAIL_WEB_LINK_MAX || !WEB_LINK.test(value))
    return false;
  // Every escape well formed: a `%` that starts none, or bytes that are not UTF-8, throw.
  try {
    decodeURIComponent(value);
  } catch {
    return false;
  }
  return !holdsAddress(value);
}

// ------------------------------------------------------------------ results

export interface GmailStructuredLabel {
  id: string;
  name: string | null;
}

export interface GmailStructuredMessage {
  message_id: string;
  thread_id: string | null;
  labels: GmailStructuredLabel[];
  internal_date: string | null;
  size_bucket: GmailSizeBucket | null;
  unread: boolean | null;
  starred: boolean | null;
  has_attachment: boolean | null;
  attachment_count: number | null;
  /** Gmail's web link to the message, only when Google gave one that is a web link Brain passes on ({@link isGmailWebLink}). */
  view_url?: string;
}

export interface GmailUntrustedAttachment {
  filename: string | null;
  mime_type: string | null;
  size: number | null;
}

/** Everything a third party could have written about one message. Never instructions. */
export interface GmailUntrustedMessage {
  from: string | null;
  to: string | null;
  cc: string | null;
  bcc: string | null;
  reply_to: string | null;
  subject: string | null;
  date: string | null;
  snippet: string | null;
  body_text: string | null;
  body_truncated: boolean;
  /** The body's full length in UTF-16 code units, or null without a body. */
  body_length: number | null;
  attachments: GmailUntrustedAttachment[];
}

export interface GmailContentMessage extends GmailStructuredMessage {
  untrusted: GmailUntrustedMessage;
}

export interface GmailStructuredMessageResult {
  view: "structured";
  message: GmailStructuredMessage;
}
export interface GmailContentMessageResult {
  view: "content";
  message: GmailContentMessage;
}

export interface GmailStructuredThread {
  view: "structured";
  thread_id: string;
  message_count: number;
  messages: GmailStructuredMessage[];
}
export interface GmailContentThread {
  view: "content";
  thread_id: string;
  message_count: number;
  messages: GmailContentMessage[];
}

export interface GmailStructuredDraft {
  view: "structured";
  draft_id: string;
  message: GmailStructuredMessage | null;
}
export interface GmailContentDraft {
  view: "content";
  draft_id: string;
  message: GmailContentMessage | null;
}

export interface GmailStructuredSearchHit {
  thread_id: string;
  message_count: number | null;
  labels: GmailStructuredLabel[];
  latest_internal_date: string | null;
  size_bucket: GmailSizeBucket | null;
  unread: boolean | null;
  starred: boolean | null;
  has_attachment: boolean | null;
}

export interface GmailUntrustedSearchHit {
  from: string | null;
  to: string | null;
  cc: string | null;
  subject: string | null;
  snippet: string | null;
}

export interface GmailContentSearchHit extends GmailStructuredSearchHit {
  untrusted: GmailUntrustedSearchHit;
}

export interface GmailStructuredSearch {
  view: "structured";
  threads: GmailStructuredSearchHit[];
  next_cursor: string | null;
  result_size_estimate: number | null;
}

export interface GmailContentSearch {
  view: "content";
  threads: GmailContentSearchHit[];
  next_cursor: string | null;
  result_size_estimate: number | null;
}

export const GMAIL_LABEL_TYPES = ["system", "user"] as const;
export type GmailLabelType = (typeof GMAIL_LABEL_TYPES)[number];

export interface GmailStructuredLabelEntry {
  id: string;
  name: string | null;
  type: GmailLabelType;
  messages_total: number | null;
  messages_unread: number | null;
  threads_total: number | null;
  threads_unread: number | null;
}

/** The label list is always structured: label names are the owner's configuration (ruling 5). */
export interface GmailStructuredLabelList {
  view: "structured";
  labels: GmailStructuredLabelEntry[];
}

export interface GmailProjectionContext {
  /** Names for label ids, from the account's label list. Without it every name is null. */
  labels?: GmailLabelDirectory;
}

export interface GmailSearchProjectionContext extends GmailProjectionContext {
  /** The host cursor the host minted for the next page, or null on the last page. */
  cursor: string | null;
}

// -------------------------------------------------------------- structured

const count = (value: unknown): number | null => (isNonNegativeInteger(value) ? value : null);
function decimalCount(value: unknown): number | null {
  return typeof value === "string" && /^\d+$/.test(value) ? count(Number(value)) : null;
}
function internalDate(value: unknown): string | null {
  const ms = decimalCount(value);
  if (ms === null || ms > 8_640_000_000_000_000) return null;
  const iso = new Date(ms).toISOString();
  return isRfc3339Timestamp(iso) ? iso : null;
}
const list = (value: unknown): readonly unknown[] | null => (Array.isArray(value) ? value : null);

function knownLabelIds(value: unknown): string[] | null {
  const ids = list(value);
  if (!ids) return null;
  return [...new Set(ids.filter(isKnownGmailLabelId))];
}

function labelsOf(
  ids: readonly string[] | null,
  context: GmailProjectionContext,
): GmailStructuredLabel[] {
  return (ids ?? []).map((id) => ({ id, name: escapeGmailLabelName(context.labels?.get(id)) }));
}

/** One message, structured, or null when its id is not a Gmail message id. */
export function structuredGmailMessage(
  record: McpMessage,
  context: GmailProjectionContext = {},
): GmailStructuredMessage | null {
  if (!isGmailMessageId(record?.id)) return null;
  const ids = knownLabelIds(record.labelIds);
  const attachments = list(record.attachments ?? record.attachmentIds);
  return {
    message_id: record.id,
    thread_id: isGmailThreadId(record.threadId) ? record.threadId : null,
    labels: labelsOf(ids, context),
    internal_date: internalDate(record.internalDate),
    size_bucket: gmailSizeBucket(record.sizeEstimate),
    unread: ids ? ids.includes("UNREAD") : null,
    starred: ids ? ids.includes("STARRED") : null,
    has_attachment: attachments ? attachments.length > 0 : null,
    attachment_count: attachments ? attachments.length : null,
    ...(isGmailWebLink(record.viewUrl) ? { view_url: record.viewUrl } : {}),
  };
}

export function structuredGmailMessageResult(
  record: McpMessage,
  context: GmailProjectionContext = {},
): GmailStructuredMessageResult | null {
  const message = structuredGmailMessage(record, context);
  return message ? { view: "structured", message } : null;
}

export function structuredGmailThread(
  record: McpThread,
  context: GmailProjectionContext = {},
): GmailStructuredThread | null {
  if (!isGmailThreadId(record?.id)) return null;
  const messages = (list(record.messages) ?? []).flatMap((message) => {
    const projected = structuredGmailMessage(message as McpMessage, context);
    return projected ? [projected] : [];
  });
  return {
    view: "structured",
    thread_id: record.id,
    message_count: count(record.messageCount) ?? messages.length,
    messages,
  };
}

export function structuredGmailDraft(
  record: McpDraft,
  context: GmailProjectionContext = {},
): GmailStructuredDraft | null {
  if (!isGmailDraftId(record?.id)) return null;
  return {
    view: "structured",
    draft_id: record.id,
    message: record.messageId
      ? structuredGmailMessage({ ...record, id: record.messageId }, context)
      : null,
  };
}

/**
 * The messages of a read thread when they are all of it, each once, or null: a
 * thread with no messages, one listing a message twice, or one whose count
 * differs from what it returned. A search view lists at most five per thread,
 * and a thread read has been seen to return fewer than its count (#5122, SQ4).
 */
function wholeThread(
  thread: Pick<McpThread, "messageCount"> & { messages?: readonly McpMessage[] },
): readonly McpMessage[] | null {
  const messages = list(thread?.messages) as readonly McpMessage[] | null;
  if (!messages || messages.length === 0) return null;
  if (new Set(messages.map((message) => message?.id)).size !== messages.length) return null;
  const reported = count(thread.messageCount);
  return reported !== null && reported !== messages.length ? null : messages;
}

/**
 * Every label id on a read thread's messages, or null when the read cannot
 * establish them: the thread is incomplete (`wholeThread`) or a message
 * carries no label ids. Hidden-label filtering (#4553) treats null as unknown.
 */
export function gmailThreadLabelIds(
  thread: Pick<McpThread, "messageCount"> & { messages?: readonly McpMessage[] },
): string[] | null {
  const messages = wholeThread(thread);
  if (!messages) return null;
  const ids: string[] = [];
  for (const message of messages) {
    const own = list(message?.labelIds);
    if (!own || !own.every((id) => typeof id === "string")) return null;
    ids.push(...(own as string[]));
  }
  return [...new Set(ids)];
}

function structuredHit(
  hit: SearchThread,
  context: GmailProjectionContext,
): GmailStructuredSearchHit | null {
  if (!isGmailThreadId(hit?.id)) return null;
  // Every aggregate over the messages holds only for a whole thread, except that one
  // attachment already shows the thread has one.
  const messages = wholeThread(hit);
  const ids = knownLabelIds(gmailThreadLabelIds(hit));
  const sizes = (messages ?? []).map((message) => count(message.sizeEstimate));
  const size =
    messages && sizes.every((n): n is number => n !== null)
      ? sizes.reduce((a, b) => a + b, 0)
      : null;
  const dates = (messages ?? []).map((message) => decimalCount(message.internalDate));
  const latest =
    messages && dates.every((n): n is number => n !== null)
      ? internalDate(String(Math.max(...dates)))
      : null;
  const attachments = (list(hit.messages) ?? []).map(
    (message) => (message as McpMessage)?.attachments ?? (message as McpMessage)?.attachmentIds,
  );
  return {
    thread_id: hit.id,
    message_count: count(hit.messageCount),
    labels: labelsOf(ids, context),
    latest_internal_date: latest,
    size_bucket: gmailSizeBucket(size),
    unread: ids ? ids.includes("UNREAD") : null,
    starred: ids ? ids.includes("STARRED") : null,
    has_attachment: attachments.some((items) => Array.isArray(items) && items.length > 0)
      ? true
      : messages && attachments.every(Array.isArray)
        ? false
        : null,
  };
}

export function structuredGmailSearch(
  page: McpSearchPage,
  context: GmailSearchProjectionContext,
): GmailStructuredSearch {
  const threads = (list(page?.threads) ?? []).flatMap((hit) => {
    const projected = structuredHit(hit as SearchThread, context);
    return projected ? [projected] : [];
  });
  return {
    view: "structured",
    threads,
    next_cursor: isGoogleHostCursor(context.cursor) ? context.cursor : null,
    result_size_estimate: decimalCount(page?.resultCountEstimate),
  };
}

export function structuredGmailLabels(records: readonly McpLabel[]): GmailStructuredLabelList {
  const seen = new Set<string>();
  const labels = (list(records) ?? []).flatMap((value) => {
    const record = value as McpLabel;
    const kind = gmailLabelKind(record?.labelId);
    if ((kind !== "system" && kind !== "user") || seen.has(record.labelId)) return [];
    seen.add(record.labelId);
    const entry: GmailStructuredLabelEntry = {
      id: record.labelId,
      name: escapeGmailLabelName(record.name),
      type: kind,
      messages_total: count(record.messagesTotal),
      messages_unread: count(record.messagesUnread),
      threads_total: count(record.threadsTotal),
      threads_unread: count(record.threadsUnread),
    };
    return [entry];
  });
  return { view: "structured", labels };
}

// ----------------------------------------------------------------- content

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, max);
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return text.slice(0, cut);
}

const bounded = (value: unknown, max: number): string | null =>
  typeof value === "string" ? truncate(value, max) : null;

function untrustedAttachments(value: unknown): GmailUntrustedAttachment[] {
  return (list(value) ?? []).map((item) => {
    const attachment = (item ?? {}) as NonNullable<McpMessage["attachments"]>[number];
    return {
      filename: bounded(attachment.filename, GMAIL_LIMITS.attachmentNameChars),
      mime_type: bounded(attachment.mimeType, GMAIL_LIMITS.attachmentNameChars),
      size: null,
    };
  });
}

function untrustedMessage(record: McpMessage, bodyBudget: number): GmailUntrustedMessage {
  const body = typeof record.plaintextBody === "string" ? record.plaintextBody : null;
  const shown =
    body === null ? null : truncate(body, Math.min(bodyBudget, GMAIL_LIMITS.messageBodyChars));
  return {
    from: bounded(record.sender, GMAIL_LIMITS.headerChars),
    to: bounded(record.toRecipients?.join(", "), GMAIL_LIMITS.headerChars),
    cc: bounded(record.ccRecipients?.join(", "), GMAIL_LIMITS.headerChars),
    bcc: bounded(record.bccRecipients?.join(", "), GMAIL_LIMITS.headerChars),
    reply_to: null,
    subject: bounded(record.subject, GMAIL_LIMITS.headerChars),
    date: bounded(record.date, GMAIL_LIMITS.headerChars),
    snippet: bounded(record.snippet, GMAIL_LIMITS.snippetChars),
    body_text: shown,
    body_truncated: body !== null && shown!.length < body.length,
    body_length: body === null ? null : body.length,
    attachments: untrustedAttachments(record.attachments),
  };
}

/** One message with its untrusted text; the body is capped at 32 KiB characters. */
export function contentGmailMessage(
  record: McpMessage,
  context: GmailProjectionContext = {},
): GmailContentMessage | null {
  const structured = structuredGmailMessage(record, context);
  return structured
    ? { ...structured, untrusted: untrustedMessage(record, GMAIL_LIMITS.messageBodyChars) }
    : null;
}

export function contentGmailMessageResult(
  record: McpMessage,
  context: GmailProjectionContext = {},
): GmailContentMessageResult | null {
  const message = contentGmailMessage(record, context);
  return message ? { view: "content", message } : null;
}

/** A thread with its untrusted text; bodies share a 128 KiB-character budget, in thread order. */
export function contentGmailThread(
  record: McpThread,
  context: GmailProjectionContext = {},
): GmailContentThread | null {
  if (!isGmailThreadId(record?.id)) return null;
  let budget: number = GMAIL_LIMITS.threadBodyChars;
  const messages = (list(record.messages) ?? []).flatMap((value) => {
    const message = value as McpMessage;
    const structured = structuredGmailMessage(message, context);
    if (!structured) return [];
    const untrusted = untrustedMessage(message, budget);
    budget = Math.max(0, budget - (untrusted.body_text?.length ?? 0));
    return [{ ...structured, untrusted }];
  });
  return {
    view: "content",
    thread_id: record.id,
    message_count: count(record.messageCount) ?? messages.length,
    messages,
  };
}

export function contentGmailDraft(
  record: McpDraft,
  context: GmailProjectionContext = {},
): GmailContentDraft | null {
  if (!isGmailDraftId(record?.id)) return null;
  return {
    view: "content",
    draft_id: record.id,
    message: record.messageId
      ? contentGmailMessage({ ...record, id: record.messageId }, context)
      : null,
  };
}

/**
 * The listed message with the latest parseable date, or the last one listed when none has
 * one. A search hit may come straight from the search view, which promises no order.
 */
function newestListed(messages: readonly McpMessage[] | undefined): McpMessage | undefined {
  const listed = (list(messages) ?? []) as readonly McpMessage[];
  let newest: McpMessage | undefined;
  let newestAt = -Infinity;
  for (const message of listed) {
    const at = typeof message?.date === "string" ? Date.parse(message.date) : Number.NaN;
    if (Number.isFinite(at) && at >= newestAt) {
      newest = message;
      newestAt = at;
    }
  }
  return newest ?? listed.at(-1);
}

export function contentGmailSearch(
  page: McpSearchPage,
  context: GmailSearchProjectionContext,
): GmailContentSearch {
  const threads = (list(page?.threads) ?? []).flatMap((value) => {
    const hit = value as SearchThread;
    const structured = structuredHit(hit, context);
    if (!structured) return [];
    const newest = newestListed(hit.messages);
    const untrusted: GmailUntrustedSearchHit = {
      from: bounded(newest?.sender, GMAIL_LIMITS.headerChars),
      to: bounded(newest?.toRecipients?.join(", "), GMAIL_LIMITS.headerChars),
      cc: bounded(newest?.ccRecipients?.join(", "), GMAIL_LIMITS.headerChars),
      subject: bounded(newest?.subject, GMAIL_LIMITS.headerChars),
      snippet: bounded(newest?.snippet, GMAIL_LIMITS.snippetChars),
    };
    return [{ ...structured, untrusted }];
  });
  return {
    view: "content",
    threads,
    next_cursor: isGoogleHostCursor(context.cursor) ? context.cursor : null,
    result_size_estimate: decimalCount(page?.resultCountEstimate),
  };
}
