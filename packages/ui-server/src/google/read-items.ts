/**
 * What a chat's own Gmail results named (#5268): the subject, the sender's
 * display name and the date of each thread and message a successful search
 * or read returned to the session, taken from the mail Google answered with,
 * whichever view the model got. A later thread or message read's card names
 * its mail from this record (`read-approvals.ts`), whatever Google's message
 * says.
 *
 * Display data only. It is kept with the chat's state (`read-grants.ts`),
 * bounded like the card's other untrusted text, and never enters a result, so
 * it never reaches the model. Nothing here asks Google, or anything else, to
 * name an item: it reads only what the call already received.
 *
 * The record can say what a result named; it cannot by itself prove an id was
 * never returned, because a write that failed leaves nothing behind. That
 * claim is checked against the chat's own transcript (`transcriptIds`), which
 * the chat's backend keeps outside ui.db (round 3 F5).
 */
import type { McpDraft, McpMessage, McpSearchPage, McpThread } from "@schlessera/brain-common/internal/google-mcp";
import { isRfc3339Timestamp, parseGoogleMailbox } from "@schlessera/brain-common/internal/google-operations";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  BRIDGE_MCP_PREFIX, GMAIL_TOOL_NAMES, GOOGLE_RESULT_SCHEMAS, GOOGLE_READ_APPROVAL_LIMITS as LIMITS, type GmailReadPayload, type GmailSearchPayload,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { GOOGLE_READ_ITEM_LIMITS, type GoogleReadGrants, type GoogleReadItemGapCause, type GoogleReadItemRecord, type GoogleReadNamedItem } from "./read-grants.js";

/** The mail one call's successful Google answers carried, by id. */
export interface GoogleMailSeen {
  /** A thread's listed messages: a search hit's (up to five) or a read thread's. */
  threads: Map<string, readonly McpMessage[]>;
  messages: Map<string, McpMessage>;
}

export const mailSeen = (): GoogleMailSeen => ({ threads: new Map(), messages: new Map() });

/**
 * Keeps what one successful answer carried. The first answer for an id wins:
 * a read's own fetch comes before any label check that reads its thread again.
 */
export function seeMail(seen: GoogleMailSeen, operation: string, value: unknown): void {
  const message = (record: McpMessage) => { if (!seen.messages.has(record.id)) seen.messages.set(record.id, record); };
  const thread = (id: string, messages: readonly McpMessage[]) => { if (!seen.threads.has(id)) seen.threads.set(id, messages); };
  switch (operation) {
    case "gmail.search":
      for (const hit of (value as McpSearchPage).threads) thread(hit.id, hit.messages ?? []);
      break;
    case "gmail.thread.get": {
      const read = value as McpThread;
      thread(read.id, read.messages);
      read.messages.forEach(message);
      break;
    }
    case "gmail.message.get":
      message(value as McpMessage);
      break;
    case "gmail.draft.get": {
      const draft = value as McpDraft;
      if (draft.messageId) message({ ...draft, id: draft.messageId });
      break;
    }
  }
}

/** A safe cut: never a lone surrogate at the end. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** A name as the card may show it: bounded, or null when there is none. */
function bounded(value: string | null | undefined, max: number): { text: string | null; truncated: boolean } {
  if (typeof value !== "string" || value.trim() === "") return { text: null, truncated: false };
  const text = cut(value, max);
  return { text, truncated: text.length < value.length };
}

/** When a message was received: Gmail's internal date, else its RFC 3339 date; null when neither holds. */
function instant(message: McpMessage): string | null {
  const ms = typeof message.internalDate === "string" && /^\d{1,16}$/.test(message.internalDate) ? Number(message.internalDate) : Number.NaN;
  if (Number.isSafeInteger(ms) && ms <= 8_640_000_000_000_000) {
    const iso = new Date(ms).toISOString();
    if (isRfc3339Timestamp(iso)) return iso;
  }
  return typeof message.date === "string" && isRfc3339Timestamp(message.date) ? message.date : null;
}

/**
 * The sender's display name (#4201 Q15 allows it; the address is not one):
 * the name in a `Name <address>` sender, else Google's display name for the
 * sender's address. Null when neither gives one.
 */
function senderName(message: McpMessage): string | null {
  const sender = typeof message.sender === "string" ? message.sender.trim() : "";
  if (sender === "") return null;
  const parsed = parseGoogleMailbox(sender);
  if (parsed.ok && parsed.mailbox.display_name?.trim()) return parsed.mailbox.display_name;
  const address = (parsed.ok ? parsed.mailbox.address : sender).toLowerCase();
  const entry = message.addressDisplayNames?.find(name => name.emailAddress.trim().toLowerCase() === address && name.displayName?.trim());
  return entry?.displayName ?? null;
}

/** A thread is named by its newest listed message, as a content search row is; with no dates, by the last one listed. */
function newest(messages: readonly McpMessage[]): McpMessage | undefined {
  let found: McpMessage | undefined;
  let latest = -Infinity;
  for (const message of messages) {
    const when = instant(message);
    const at = when === null ? Number.NaN : Date.parse(when);
    if (Number.isFinite(at) && at >= latest) { found = message; latest = at; }
  }
  return found ?? messages.at(-1);
}

function named(message: McpMessage | undefined): GoogleReadNamedItem {
  if (!message) return { known: true, subject: null, sender: null, date: null };
  const subject = bounded(message.subject, LIMITS.subjectChars);
  const sender = bounded(senderName(message), LIMITS.senderChars);
  return {
    known: true,
    subject: subject.text, ...(subject.truncated ? { subjectTruncated: true } : {}),
    sender: sender.text, ...(sender.truncated ? { senderTruncated: true } : {}),
    date: instant(message),
  };
}

/**
 * Each thread and message a successful result returned, named from what the
 * call received. Only ids the result itself carries: a search names its
 * threads, a thread read the thread and its messages, a message or draft read
 * its message. The label list names nothing. A result longer than a chat's
 * bound keeps the thread and its first messages, and says how many it cut, so
 * storage marks the gap in the transaction that keeps the rest (round 3 F4).
 */
export function itemsOf(result: GmailSearchPayload | GmailReadPayload, seen: GoogleMailSeen): { records: GoogleReadItemRecord[]; cut: number } {
  const records: GoogleReadItemRecord[] = [];
  const thread = (id: string) => records.push({ kind: "thread", id, item: named(newest(seen.threads.get(id) ?? [])) });
  const message = (id: string) => records.push({ kind: "message", id, item: named(seen.messages.get(id)) });
  switch (result.kind) {
    case "search": for (const hit of result.threads) thread(hit.thread_id); break;
    case "thread": thread(result.thread_id); for (const item of result.messages) message(item.message_id); break;
    case "message": message(result.message.message_id); break;
    case "draft": if (result.message) message(result.message.message_id); break;
    case "labels": break;
  }
  const kept = records.slice(0, GOOGLE_READ_ITEM_LIMITS.perSession);
  return { records: kept, cut: records.length - kept.length };
}

/** An error's class and code, never its message, which could quote mail. */
export function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return `${name}${typeof code === "string" ? `:${code}` : ""}`.slice(0, 64);
}

/**
 * The chats whose record of their results may lack a name (#5268 review F1),
 * so a later card there says Brain can't name the mail instead of claiming it
 * never came from the chat. The gap is written with the chat's state
 * (`markItemGap`); while that write fails, the host holds it in memory and
 * writes it again on the chat's next call or card. Only those chats are held,
 * one entry each, until their write lands.
 */
export function createItemGaps(store: Pick<GoogleReadGrants, "markItemGap">, report: (message: string) => void, now: () => number) {
  const held = new Map<string, { since: number; cause: GoogleReadItemGapCause; detail: string | null }>();
  async function write(sessionId: string): Promise<void> {
    const gap = held.get(sessionId);
    if (!gap) return;
    try {
      await store.markItemGap(sessionId, gap.since, gap.cause, gap.detail);
      if (held.get(sessionId) === gap) held.delete(sessionId);
    } catch (error) {
      report(`Gmail read cards in chat ${sessionId}: the record's gap (${gap.cause}) could not be saved (${errorClass(error)}); it is held in memory and saved again on the chat's next Gmail call.`);
    }
  }
  return {
    /** Marks the chat incomplete, reports why, and saves the mark. `detail` names a cause that is no error. */
    async mark(sessionId: string, cause: GoogleReadItemGapCause, error: unknown, detail: string = errorClass(error)): Promise<void> {
      if (!held.has(sessionId)) held.set(sessionId, { since: now(), cause, detail });
      report(`Gmail read cards in chat ${sessionId} can no longer say a mail is not from its results: a result's names were not recorded (${cause}, ${detail}).`);
      await write(sessionId);
    },
    /** Whether a gap is held in memory, unsaved, for this chat. */
    held: (sessionId: string) => held.has(sessionId),
    /** Saves a held gap again; a no-op when none is held. */
    retry: (sessionId: string) => write(sessionId),
  };
}
export type GoogleItemGaps = ReturnType<typeof createItemGaps>;

/** A Gmail tool's output as its own envelope, or null when it is not one, whole. */
function readEnvelope(tool: typeof GMAIL_TOOL_NAMES.search | typeof GMAIL_TOOL_NAMES.read, output: unknown): GoogleToolResult | null {
  if (typeof output !== "string" || output.length > 4_000_000) return null;
  try {
    const parsed = GOOGLE_RESULT_SCHEMAS[tool].safeParse(JSON.parse(output));
    return parsed.success ? parsed.data as GoogleToolResult : null;
  } catch { return null; }
}

/** The Gmail tools whose results return ids, as a transcript names them: bare (pi) or under the bridge's MCP prefix (Claude). */
const RESULT_TOOLS = new Map<string, typeof GMAIL_TOOL_NAMES.search | typeof GMAIL_TOOL_NAMES.read>(
  [GMAIL_TOOL_NAMES.search, GMAIL_TOOL_NAMES.read].flatMap(tool => [[tool, tool], [`${BRIDGE_MCP_PREFIX}${tool}`, tool]] as const));

/**
 * The thread and message ids the chat's own transcript shows its successful
 * Gmail results returned (round 3 F5), as `githubSessionScope` reads GitHub's.
 * An error names nothing, and neither does a call with no output yet (the
 * read being approved). A Gmail output that cannot be read whole (cut,
 * edited, too long or not the tool's envelope) leaves `complete` false: it
 * may have returned any id, so nothing can be proven absent.
 */
export function transcriptIds(messages: readonly SessionHistoryMessage[]): { threads: Set<string>; messages: Set<string>; complete: boolean } {
  const ids = { threads: new Set<string>(), messages: new Set<string>(), complete: true };
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      const tool = RESULT_TOOLS.get(call.name);
      if (!tool || call.output === undefined || call.output === null || call.isError === true) continue;
      const envelope = readEnvelope(tool, call.output);
      if (!envelope) { ids.complete = false; continue; }
      if (!envelope.ok) continue;
      const result = envelope.result;
      switch (result.kind) {
        case "search": for (const hit of result.threads) ids.threads.add(hit.thread_id); break;
        case "thread": ids.threads.add(result.thread_id); for (const item of result.messages) ids.messages.add(item.message_id); break;
        case "message": ids.messages.add(result.message.message_id); break;
        case "draft": if (result.message) ids.messages.add(result.message.message_id); break;
        case "labels": break;
      }
    }
  }
  return ids;
}
