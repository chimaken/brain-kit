import { claudePromptContext } from "./prompt-context.js";
import { textOfParts } from "@schlessera/brain-ui-sdk/server";
import { stripHostContextFromTitle } from "./host-context-title.js";
import { sessionReplay } from "@schlessera/brain-ui-sdk/server";
import { dirname } from "node:path";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import {
  listSessions as sdkListSessions,
  getSessionMessages as sdkGetSessionMessages,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RuntimeNotice,
  ChatSession,
  MessagePart,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk";
import { subscriptionAuthAction } from "@schlessera/brain-ui-sdk";
import type { SessionRetirement } from "@schlessera/brain-host-runtime/internal";
import {
  listArchivedSessions,
  restoreArchivedSession,
  transcriptPaths,
} from "./transcript-archive.js";
import { isSessionId } from "./worker-state.js";
import { hostRefusal } from "./host-refusal.js";
import { usageLimitText } from "./usage-limit.js";
import { statusFromText } from "./stream-adapter.js";
import { taskNotificationMessages } from "./task-notification-history.js";

/**
 * Session list + transcript reader backed by the Claude Agent SDK's native
 * JSONL persistence (no separate transcript store — the SDK is the source of
 * truth). The SDK functions are injectable so the normalization logic can be
 * unit-tested against recorded transcripts.
 */
export interface HistoryDeps {
  brainPath: string;
  /** @internal Isolated native storage for offline tests. */
  env?: Record<string, string | undefined>;
  listSessionsFn?: typeof sdkListSessions;
  getSessionMessagesFn?: typeof sdkGetSessionMessages;
  /** Explicitly retired sessions (#3229): never listed, read or restored. */
  retirement?: Pick<SessionRetirement, "filter" | "hold" | "isRetired">;
}

export interface History {
  listSessions(): Promise<ChatSession[]>;
  getHistory(sessionId: string): Promise<SessionHistoryMessage[]>;
}

export function createHistory(deps: HistoryDeps): History {
  const listSessionsFn = deps.listSessionsFn ?? sdkListSessions;
  const getSessionMessagesFn = deps.getSessionMessagesFn ?? sdkGetSessionMessages;
  const dir = deps.brainPath;

  async function listSessions(): Promise<ChatSession[]> {
    let sdkSessions: Awaited<ReturnType<typeof sdkListSessions>>;
    try {
      sdkSessions = await listSessionsFn({ dir });
    } catch {
      sdkSessions = [];
    }

    // Hide automation-initiated sessions (e.g. a `sync` job) from the human
    // conversation list.
    const humanSessions = sdkSessions.filter((s) => {
      const prompt = s.firstPrompt?.trim().toLowerCase() ?? "";
      if (prompt === "/sync" || prompt === "sync") return false;
      return true;
    });

    const live = humanSessions.map((s) => ({
      id: s.sessionId,
      title:
        s.customTitle ||
        s.summary ||
        (s.firstPrompt ? stripHostContextFromTitle(s.firstPrompt) : null) ||
        null,
      createdAt: s.createdAt || s.lastModified,
      lastActiveAt: s.lastModified,
      totalCostUsd: 0,
      numTurns: 0,
    }));
    const ids = new Set(sdkSessions.map((s) => s.sessionId));
    // Archive trouble degrades to the live list, as SDK trouble does above.
    let archived: ReturnType<typeof listArchivedSessions> = [];
    try {
      archived = listArchivedSessions(deps);
    } catch (error) {
      console.warn("Claude transcript archive listing failed", error);
    }
    const listed = [
      ...live,
      ...archived
        .filter((s) => !ids.has(s.id))
        .map((s) => ({
          ...s,
          totalCostUsd: 0,
          numTurns: 0,
        })),
    ];
    // After the awaits: a session retired while the SDK listed is not listed.
    return deps.retirement ? deps.retirement.filter(listed) : listed;
  }

  async function getHistory(sessionId: string): Promise<SessionHistoryMessage[]> {
    // A retired chat reads as an unknown one, and its archive is never restored.
    if (deps.retirement?.isRetired(sessionId)) return [];
    // A removal waits for this read; the read never publishes what it found once retired.
    const release =
      deps.retirement && isSessionId(sessionId) ? deps.retirement.hold(sessionId) : undefined;
    try {
      if (isSessionId(sessionId)) restoreArchivedSession(sessionId, deps);
      const root = dirname(dirname(transcriptPaths(dir, deps.env).live));
      const history = await buildSessionHistory(
        sessionId,
        getSessionMessagesFn,
        dir,
        deps.env,
        sessionReplay(root, dir, sessionId).texts(),
      );
      return deps.retirement?.isRetired(sessionId) ? [] : history;
    } finally {
      release?.();
    }
  }

  return { listSessions, getHistory };
}

/**
 * Read a Claude Agent SDK session transcript (JSONL) and fold it into the
 * structured, replay-friendly {@link SessionHistoryMessage} shape the client
 * renders: consecutive same-role entries are merged, tool results are matched
 * to their tool_use blocks, and thinking/text/tool segments keep chronological
 * order via `parts`. Throws if the transcript can't be read.
 */
export async function buildSessionHistory(
  sessionId: string,
  getSessionMessagesFn: typeof sdkGetSessionMessages,
  dir: string,
  env?: Record<string, string | undefined>,
  displayText: (id: string, part: number, text: string) => string = (_id, _part, text) => text,
): Promise<SessionHistoryMessage[]> {
  const history = await getSessionMessagesFn(sessionId, { dir });
  const taskNotices = taskNotificationMessages(dir, sessionId, env);

  // Build a tool result lookup from user messages (tool_result blocks)
  const toolResults = new Map<unknown, { output: string; isError: boolean }>();
  for (const entry of history) {
    if (entry.type !== "user") continue;
    const content = messageContent(entry);
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isBlock(block)) continue;
      if (block.type === "tool_result" && block.tool_use_id) {
        // Replay joins the blocks as the live stream did (stream-adapter.ts).
        const output = Array.isArray(block.content)
          ? textOfParts(block.content, "\n")
          : typeof block.content === "string"
            ? block.content
            : "";
        toolResults.set(block.tool_use_id, {
          output,
          isError: (block.is_error ?? false) as boolean,
        });
      }
    }
  }

  const context = claudePromptContext(dir, sessionId);
  // One prompt-context read per history read, taken at the first user entry (#4859).
  let userText: ((providerId: string, wire: string) => string) | undefined;
  const messages: SessionHistoryMessage[] = [];

  for (const entry of history) {
    const content = messageContent(entry);

    if (entry.type === "user") {
      // Runtime notifications have their own native entries, even when they
      // appear prepended to a prompt after consecutive-user folding below.
      if (taskNotices.get(entry.uuid) === JSON.stringify(entry.message)) continue;
      const wire = Array.isArray(content)
        ? textOfParts(content, "")
        : typeof content === "string"
          ? content
          : "";
      const text = (userText ??= context.userTexts())(
        String((entry as { uuid?: unknown }).uuid ?? ""),
        wire,
      );
      const attachmentCount = Array.isArray(content)
        ? content.filter((b) => isBlock(b) && b.type === "image").length
        : 0;
      if (!text && attachmentCount === 0) continue;

      // Merge with previous user message if consecutive
      const last = messages[messages.length - 1];
      if (last?.role === "user") {
        if (text) {
          last.content += last.content ? "\n\n" + text : text;
        }
        if (attachmentCount > 0) {
          last.attachmentCount = (last.attachmentCount ?? 0) + attachmentCount;
        }
      } else {
        messages.push({
          role: "user",
          content: text,
          toolCalls: [],
          ...(attachmentCount > 0 ? { attachmentCount } : {}),
        });
      }
    }

    if (entry.type === "assistant" && Array.isArray(content)) {
      // The runtime's own API-error message: the failure that ended the
      // turn, not something the model said. It lands on the assistant
      // message it ended, after any partial answer, as the live frame did.
      const failure = apiErrorFailure((entry as { message?: unknown }).message, content);
      if (failure) {
        const last = messages[messages.length - 1];
        if (last?.role === "assistant") {
          last.failure = failure;
        } else {
          messages.push({ role: "assistant", content: "", toolCalls: [], parts: [], failure });
        }
        continue;
      }
      // The runtime's own note that a turn stopped: a status for that turn,
      // not something the model said (#3356). Like a failure, it lands on the
      // assistant message it ended, after any partial answer, and the same
      // notice observed again there is shown once.
      const notice = runtimeNotice((entry as { message?: unknown }).message, content);
      if (notice) {
        const last = messages[messages.length - 1];
        if (last?.role === "assistant") {
          // A failure is the fuller account of the same stop, and an aborted
          // request says more than an unspecified notice.
          if (!last.failure && last.runtimeNotice?.cause !== "aborted") last.runtimeNotice = notice;
        } else {
          messages.push({
            role: "assistant",
            content: "",
            toolCalls: [],
            parts: [],
            runtimeNotice: notice,
          });
        }
        continue;
      }
      let text = "";
      let thinking = "";
      const toolCalls: Array<{
        id: string;
        name: string;
        input: Record<string, unknown>;
        output?: string;
        isError?: boolean;
      }> = [];
      // Chronological segments: blocks arrive in true order within each
      // assistant entry (thinking/text/tool_use interleaved).
      const parts: MessagePart[] = [];
      const pushText = (kind: "thinking" | "text", t: string) => {
        const lastPart = parts[parts.length - 1];
        if (lastPart && lastPart.kind === kind) {
          lastPart.text += t;
        } else {
          parts.push({ kind, text: t });
        }
      };

      // A block that is not an object is skipped; indices stay the transcript's own.
      for (const [index, block] of content.entries()) {
        if (!isBlock(block)) continue;
        if (block.type === "thinking" && block.thinking) {
          thinking += block.thinking as string;
          pushText("thinking", block.thinking as string);
        }
        if (block.type === "text" && block.text) {
          const displayed = displayText(entry.uuid, index, block.text as string);
          text += displayed;
          pushText("text", displayed);
        }
        if (block.type === "tool_use") {
          const result = toolResults.get(block.id);
          parts.push({ kind: "tool", toolIndex: toolCalls.length });
          toolCalls.push({
            id: block.id as string,
            name: block.name as string,
            input: (block.input ?? {}) as Record<string, unknown>,
            output: result?.output,
            isError: result?.isError,
          });
        }
      }

      // Merge with previous assistant message if consecutive
      const last = messages[messages.length - 1];
      if (last?.role === "assistant") {
        if (text) last.content += (last.content ? "\n\n" : "") + text;
        if (thinking) last.thinking = (last.thinking ? last.thinking + "\n\n" : "") + thinking;
        const offset = last.toolCalls.length;
        last.parts = [
          ...(last.parts ?? []),
          ...parts.map((p) => (p.kind === "tool" ? { ...p, toolIndex: p.toolIndex + offset } : p)),
        ];
        last.toolCalls.push(...toolCalls);
      } else {
        messages.push({
          role: "assistant",
          content: text,
          thinking: thinking || undefined,
          toolCalls,
          parts,
        });
      }
    }
  }

  return messages;
}

/**
 * The model name Claude Code gives the messages it writes itself, API errors
 * among them (`W3t` in the 2.1.x CLI). The SDK's transcript reader drops the
 * entry's `isApiErrorMessage` and `error` fields, so this and the text are all
 * a replay has to recognise one by.
 */
const SYNTHETIC_MODEL = "<synthetic>";

/** A transcript content block; anything else in a content array is skipped, never dereferenced. */
function isBlock(block: unknown): block is Record<string, unknown> {
  return typeof block === "object" && block !== null;
}
/** The entry's `message.content`, read without assuming either is an object. */
function messageContent(entry: unknown): unknown {
  const message = (entry as { message?: unknown }).message;
  return typeof message === "object" && message !== null
    ? (message as { content?: unknown }).content
    : undefined;
}

/**
 * How Claude Code words the API errors it writes into a transcript: its
 * "API Error" prefix (also mid-text, after "Failed to authenticate."), and the
 * login and billing texts it writes without one. A synthetic message that
 * matches none of them is not a failure: "No response requested." and an
 * aborted request replay as a runtime notice (`runtimeNotice`), and any other
 * fallback notice replays as text.
 */
const API_ERROR_TEXTS: ReadonlyArray<{ pattern: RegExp; errorClass: string }> = [
  { pattern: /^Not logged in\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed },
  {
    pattern: /^Failed to authenticate\b/,
    errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed,
  },
  { pattern: /^Invalid API key\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed },
  {
    pattern: /^Credit balance is too low\b/,
    errorClass: FIRST_PARTY_FAILURE_CLASSES.billing_error,
  },
  { pattern: /^API Error\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown },
];

/** What Claude Code writes when a request is aborted: a cancellation. */
const ABORTED_TEXT = /^API Error: Request was aborted\.?$/;

/**
 * What Claude Code writes into a transcript, under its own synthetic model,
 * when a turn stops without an answer the model gave. Both strings are the
 * installed CLI's own constants: "No response requested." is the reply it
 * synthesises for an interrupted conversation it resumes, and "API Error:
 * Request was aborted." is what it records for an aborted request. Only the
 * second establishes anything about the cause, and neither says who stopped
 * the turn.
 */
const RUNTIME_NOTICES: ReadonlyArray<{ text: string; cause: RuntimeNotice["cause"] }> = [
  { text: "No response requested.", cause: "unspecified" },
  { text: "API Error: Request was aborted.", cause: "aborted" },
];

/**
 * The runtime notice a replayed synthetic message records, or null for any
 * other message. Provenance first: the same words from the model, or from
 * the user, are theirs and replay as text.
 */
export function runtimeNotice(message: unknown, content: unknown[]): RuntimeNotice | null {
  if ((message as { model?: unknown } | null)?.model !== SYNTHETIC_MODEL) return null;
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.length === 0 || !blocks.every((block) => isBlock(block) && block.type === "text"))
    return null;
  const text = blocks
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("")
    .trim();
  const bare = text.replace(/\.$/, "");
  const known = RUNTIME_NOTICES.find((notice) => notice.text.replace(/\.$/, "") === bare);
  return known ? { cause: known.cause, message: text } : null;
}

/**
 * The failure a replayed synthetic API-error message records, or null for
 * any other message. The class is read from the text only where the text
 * names it; everything else is `unknown`, and the status is only the one the
 * text states.
 */
export function apiErrorFailure(message: unknown, content: unknown[]): TurnFailure | null {
  if ((message as { model?: unknown } | null)?.model !== SYNTHETIC_MODEL) return null;
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (!blocks.every((block) => isBlock(block) && block.type === "text")) return null;
  const text = blocks
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("")
    .trim();
  // A turn the user cancelled is written the same way, and is not a failure.
  if (ABORTED_TEXT.test(text)) return null;
  const limitText = usageLimitText(message, content);
  if (limitText) return { errorClass: FIRST_PARTY_FAILURE_CLASSES.rate_limit, message: limitText };
  const refused = hostRefusal(text, statusFromText(text));
  if (refused) return refused;
  const known = API_ERROR_TEXTS.find(({ pattern }) => pattern.test(text));
  if (!known) return null;
  const status = statusFromText(text);
  // Only the subscription's own wording earns its instruction: an API key
  // rejected on its own profile is not the subscription's to fix.
  const subscription = /\bOAuth\b|\/login\b/.test(text);
  return {
    errorClass: known.errorClass,
    ...(status !== undefined ? { status } : {}),
    message: text,
    ...(subscription && known.errorClass === "authentication_failed"
      ? { authAction: subscriptionAuthAction(known.errorClass) }
      : {}),
  };
}
