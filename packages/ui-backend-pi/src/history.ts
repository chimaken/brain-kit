import { sessionPromptContext, sessionReplay } from "@schlessera/brain-ui-sdk/server";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
/**
 * Session listing + history normalization for the pi backend.
 *
 * pi persists conversations as append-only JSONL trees (SessionManager). The
 * backend owns those raw transcripts; here we normalize the *active branch*
 * (leaf → root) into the wire protocol's SessionHistoryMessage[] at read time.
 *
 * pi's message model keeps tool calls inside the assistant message and tool
 * results as separate `toolResult` messages; the wire shape instead nests each
 * tool call (with its output) under the assistant message, so we thread results
 * back onto the assistant tool call they belong to.
 */

import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";

import type {
  ChatSession,
  MessagePart,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/server";
import { textOfParts } from "@schlessera/brain-ui-sdk/server";

import { failureFromPiError } from "./turn-failure.js";
import { isPiSessionId, piSessionHeader } from "./session-storage.js";
import type { SessionRetirement } from "@schlessera/brain-host-runtime/internal";

/** List the pi sessions rooted at this brain repo, newest activity first. */
export async function listPiSessions(
  cwd: string,
  sessionDir?: string,
  retirement?: Pick<SessionRetirement, "isRetired">,
): Promise<ChatSession[]> {
  const infos = await SessionManager.list(cwd, sessionDir);
  // After the await: a session retired while pi listed is not listed (#3229).
  const sessions = infos
    .filter((info) => !retirement?.isRetired(info.id))
    .map((info) => ({
      id: info.id,
      title: info.name ?? firstLine(info.firstMessage) ?? null,
      createdAt: info.created.getTime(),
      lastActiveAt: info.modified.getTime(),
      // Cost/turn aggregates are the host's responsibility (brain-ui keeps a
      // sessions metadata table); computing them here would mean loading every
      // transcript on every list. Left at 0 — see getHistory for per-session cost.
      totalCostUsd: 0,
      numTurns: 0,
    }));
  return sessions.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
}

/**
 * Normalize one session's active branch into SessionHistoryMessage[].
 * Returns [] for an unknown sessionId (the host renders an empty transcript).
 */
export async function getPiHistory(
  cwd: string,
  sessionId: string,
  sessionDir?: string,
  retirement?: Pick<SessionRetirement, "hold" | "isRetired">,
): Promise<SessionHistoryMessage[]> {
  // A retired chat reads as an unknown one (#3229). A removal waits for this
  // read, which never publishes what it found once the chat is retired.
  if (retirement?.isRetired(sessionId)) return [];
  const release = retirement && isPiSessionId(sessionId) ? retirement.hold(sessionId) : undefined;
  try {
    const history = await readPiHistory(cwd, sessionId, sessionDir);
    return retirement?.isRetired(sessionId) ? [] : history;
  } finally {
    release?.();
  }
}

/**
 * The server-owned fixed name `<sessionDir>/<id>.jsonl`, when it is a plain
 * file whose header names this session in this brain (#4858). Anything else
 * takes the listing path, which also finds older SDK-managed names.
 */
function fixedNameTranscript(
  cwd: string,
  sessionId: string,
  sessionDir: string | undefined,
): { path: string } | undefined {
  if (!sessionDir || !isPiSessionId(sessionId)) return undefined;
  const path = join(sessionDir, `${sessionId}.jsonl`),
    header = piSessionHeader(path);
  return header?.type === "session" && header.id === sessionId && header.cwd === cwd
    ? { path }
    : undefined;
}

/**
 * A transcript's active branch, loaded without writing it (#4866).
 * `SessionManager.open` rewrites an older-version transcript in its migrated
 * form, an empty one with a new header, and a torn last line with a newline. A
 * history read migrates in memory instead, so opening a chat never changes the
 * bytes its next resumed turn starts from. A non-empty file that is not a pi
 * session is still refused by `open`, which refuses it before any write.
 */
function transcriptBranch(
  path: string,
  sessionDir: string | undefined,
  cwd: string,
): SessionEntry[] {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (content === "") return [];
  const entries = parseSessionEntries(content),
    header = entries[0];
  if (header?.type !== "session" || typeof header.id !== "string")
    return SessionManager.open(path, sessionDir).getBranch();
  return SessionManager.inMemory(cwd, undefined, entries).getBranch();
}

async function readPiHistory(
  cwd: string,
  sessionId: string,
  sessionDir?: string,
): Promise<SessionHistoryMessage[]> {
  const info =
    fixedNameTranscript(cwd, sessionId, sessionDir) ??
    (await SessionManager.list(cwd, sessionDir)).find((i) => i.id === sessionId);
  if (!info && !sessionDir) return [];

  // A committed direct effect may be the session's only retained history.
  // Reading host metadata must not manufacture a provider transcript to find it.
  // getBranch() returns the active path root → leaf (chronological order).
  const branch = info ? transcriptBranch(info.path, sessionDir, cwd) : [];
  const omitted = retriedAttempts(branch);
  const context = sessionDir ? sessionPromptContext(sessionDir, cwd, sessionId) : undefined;
  // One prompt-context read per history read, taken at the first user message (#4859).
  let userText: ((providerId: string, wire: string) => string) | undefined;
  const display = sessionReplay(sessionDir ?? dirname(info!.path), cwd, sessionId);
  const displayText = display.texts();
  const messages: AgentMessage[] = [];
  const anchors = new Map<string, number>();
  let visible = -1;
  for (const entry of branch) {
    if (entry.type === "message" && !omitted.has(entry.id)) {
      const message = structuredClone(entry.message);
      if (context && message.role === "user") {
        const content = message.content;
        const wire = typeof content === "string" ? content : textOfParts(content, "");
        const text = (userText ??= context.userTexts())(entry.id, wire);
        message.content =
          typeof content === "string"
            ? text
            : [{ type: "text", text }, ...content.filter((part) => part.type !== "text")];
      }
      if (message.role === "assistant")
        message.content.forEach((part, index) => {
          if (part.type === "text") part.text = displayText(entry.id, index, part.text);
        });
      messages.push(message);
      if (message.role === "user" || message.role === "assistant") visible++;
      anchors.set(entry.id, visible);
    }
  }
  const history = normalizeMessages(messages);
  const extra: Array<{ after: number; receipt: ReturnType<typeof display.receipts>[number] }> = [];
  for (const receipt of display.receipts()) {
    const call = receipt.anchor
      ? history[anchors.get(receipt.anchor) ?? -1]?.toolCalls.find((call) => call.id === receipt.id)
      : undefined;
    if (call) {
      call.output = receipt.output;
      call.isError = receipt.isError;
    } else if (receipt.anchor == null) extra.push({ after: -1, receipt });
    else if (anchors.has(receipt.anchor))
      extra.push({ after: anchors.get(receipt.anchor)!, receipt });
  }
  // Insert in reverse chronology so native positions keep their meaning.
  for (const { after, receipt } of extra.sort((a, b) => a.after - b.after).reverse())
    history.splice(after + 1, 0, {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: receipt.id,
          name: receipt.name,
          input: receipt.input,
          output: receipt.output,
          isError: receipt.isError,
        },
      ],
      parts: [{ kind: "tool", toolIndex: 0 }],
    });
  return history;
}

/**
 * The failed answers pi retried. pi keeps a failed attempt in the transcript
 * and omits it from the model's context with a `context_edit` whose
 * replacement is null (`_omitRecoveryAttempt`, pi-coding-agent 0.87.1). The
 * user saw the turn go on, so the replay does not show a failure for it.
 * Only a failed answer is skipped: nothing else this edit reaches is hidden.
 */
export function retriedAttempts(branch: ReadonlyArray<SessionEntry>): Set<string> {
  const edited = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && entry.replacement === null) edited.add(entry.targetId);
  }
  const omitted = new Set<string>();
  for (const entry of branch) {
    if (
      entry.type === "message" &&
      edited.has(entry.id) &&
      "role" in entry.message &&
      entry.message.role === "assistant" &&
      entry.message.stopReason === "error"
    ) {
      omitted.add(entry.id);
    }
  }
  return omitted;
}

/** Exported for unit tests: pure AgentMessage[] → SessionHistoryMessage[]. */
export function normalizeMessages(messages: AgentMessage[]): SessionHistoryMessage[] {
  const out: SessionHistoryMessage[] = [];
  // toolCallId → the toolCalls entry to backfill when its result arrives.
  const toolLoc = new Map<string, SessionHistoryMessage["toolCalls"][number]>();

  for (const msg of messages) {
    switch (msg.role) {
      case "user": {
        out.push(normalizeUser(msg as UserMessage));
        break;
      }
      case "assistant": {
        out.push(normalizeAssistant(msg as AssistantMessage, toolLoc));
        break;
      }
      case "toolResult": {
        const r = msg as ToolResultMessage;
        const call = toolLoc.get(r.toolCallId);
        if (call) {
          call.output = textOf(r.content);
          call.isError = r.isError;
        }
        break;
      }
      default:
        // bashExecution / custom / branchSummary / compactionSummary — not
        // conversation turns in the wire model. `parts` is additive; these are
        // deliberately flattened out.
        break;
    }
  }
  return out;
}

function normalizeUser(msg: UserMessage): SessionHistoryMessage {
  const content =
    typeof msg.content === "string" ? msg.content : stripImageNotes(textOf(msg.content));
  const attachmentCount =
    typeof msg.content === "string" ? 0 : msg.content.filter((p) => p.type === "image").length;
  return {
    role: "user",
    content,
    toolCalls: [],
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
  };
}

function normalizeAssistant(
  msg: AssistantMessage,
  toolLoc: Map<string, SessionHistoryMessage["toolCalls"][number]>,
): SessionHistoryMessage {
  const toolCalls: SessionHistoryMessage["toolCalls"] = [];
  const parts: MessagePart[] = [];
  let content = "";
  let thinking = "";

  for (const part of msg.content) {
    if (part.type === "text") {
      content += (part as TextContent).text;
      parts.push({ kind: "text", text: (part as TextContent).text });
    } else if (part.type === "thinking") {
      thinking += (part as ThinkingContent).thinking;
      parts.push({ kind: "thinking", text: (part as ThinkingContent).thinking });
    } else if (part.type === "toolCall") {
      const call = part as ToolCall;
      const entry = {
        id: call.id,
        name: call.name,
        input: call.arguments as Record<string, unknown>,
      };
      const toolIndex = toolCalls.length;
      toolCalls.push(entry);
      toolLoc.set(call.id, entry);
      parts.push({ kind: "tool", toolIndex });
    }
  }

  return {
    role: "assistant",
    content,
    ...(thinking ? { thinking } : {}),
    toolCalls,
    parts,
    // The provider failure that ended the turn, as the live result reported
    // it (#575); the partial answer before it stays in `content`.
    ...(msg.stopReason === "error" ? { failure: failureFromPiError(msg.errorMessage) } : {}),
  };
}

/**
 * One note pi writes about an attached image: that it was omitted, converted,
 * or resized (`processImage` and `formatDimensionNote`, pi-coding-agent's
 * `dist/utils/image-process.js`).
 */
const IMAGE_NOTE = String.raw`\[Image(?: omitted: [^\n]*| converted from [^\n]*|: original \d+x\d+, displayed at \d+x\d+\. [^\n]*)\]`;
const TRAILING_IMAGE_NOTES = new RegExp(String.raw`\n\n${IMAGE_NOTE}(?:\n${IMAGE_NOTE})*$`);

/**
 * The user's own text, without the image notes pi appended to it.
 *
 * When `AgentSession.prompt` normalises attached images it appends a note per
 * image it resized, converted or dropped, after a blank line, to the text it
 * stores (pi-coding-agent 0.87.1, `dist/core/agent-session.js`). Those notes
 * are pi telling the model about the image, not anything the user wrote, and
 * the host joins what it kept about a message (its source) by the message's
 * text as sent. Only a trailing run of notes after a blank line is removed.
 */
export function stripImageNotes(text: string): string {
  return text.replace(TRAILING_IMAGE_NOTES, "");
}

/** Join the text parts of a pi content array (images/other parts ignored). */
function textOf(content: (TextContent | ImageContent)[]): string {
  return textOfParts(content, "");
}

function firstLine(text: string | undefined): string | null {
  if (!text) return null;
  const line = text.split("\n")[0]?.trim();
  return line ? line.slice(0, 120) : null;
}
