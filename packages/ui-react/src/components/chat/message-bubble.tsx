import type { ApprovalHandler } from "./google-read-approval.js";
import { ConversationTaskContext } from "../voice/conversation-outputs.js";
import type { TranscriptRange } from "../../lib/transcript-timeline.js";
import { AttachmentRow } from "@schlessera/brain-ui-kit";
import { attachmentRowProps, trackRowProps } from "../../lib/track-attachment.js";
import { HandoffCard } from "./handoff-links.js";
import { AskUserFormExchangeCard } from "./ask-user-form-card.js";
import type {
  AskUserFormAnswers,
  AttachmentFile,
  AttachmentReadEntry,
} from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { memo, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type {
  ChatMessage,
  ToolCall,
  MessagePart,
  AskUserExchange,
} from "../../stores/chat-store.js";
import type { AskUserAnnotation } from "@schlessera/brain-ui-sdk/protocol";
import { ToolCallTimelineCell } from "./tool-call-timeline.js";
import { GoogleReadAnsweredTurn } from "./google-read-answered.js";
import { TurnStatus } from "./turn-status.js";
import { awaitsDecision } from "../../stores/chat-store.js";
import { MarkdownContent } from "./markdown-content.js";
import { linkifyPaths } from "./brain-markdown.js";
import { AskUserCard } from "./ask-user-card.js";
import { AskUserRankExchangeCard } from "./ask-user-rank-card.js";
import { AskUserListExchangeCard } from "./ask-user-list-card.js";
import { isAskExchangeTool, isShowBlockTool } from "../../lib/tool-names.js";
import { StatsAnswer } from "./stats/stats-answer.js";
import { LocalExchangeNote } from "./local-exchange-note.js";
import { BlockCard } from "./tool-cards/block-card.js";
import { AnswerSuggestions } from "./answer-suggestions.js";
import { SHOW_BLOCK_CONTRACT, type ShowBlockPayload } from "@schlessera/brain-ui-sdk/client";
import { cachedToolPayload } from "./renderers/payload-cache.js";
import { motion, useReducedMotion } from "framer-motion";
import { buildMessageShareOptions } from "./message-share.js";
import { ShareMenu } from "../share/share-menu.js";
import { ZoomableImage } from "../images/zoomable-image.js";
import { AttachmentCount, ThinkingBlock, TurnHeader, UserTurn } from "./transcript-turn.js";
import { TurnError } from "./turn-error.js";
import { TurnNotice } from "./turn-notice.js";
import { AnswerDeliveryStatus } from "./answer-delivery-status.js";
import { TurnJournal } from "./turn-journal.js";
import { answerAsMessage, UNCONFIRMED_RECORD, withSubmittedAnswer } from "./answer-text.js";
import { isRefusedAdmission, type AnswerPayload } from "../../lib/answer-delivery/types.js";
import { useChatStore } from "../../stores/chat-store.js";
import { clockTime } from "../../lib/format-time.js";

/**
 * One message in the transcript.
 *
 * Memoized, and the memo is load-bearing rather than a micro-optimisation: the
 * chat store replaces only the message it touches, so every OTHER message keeps
 * its object identity across a store write. Without the memo, one streamed
 * token re-rendered — and re-parsed the markdown of — the whole conversation.
 *
 * The contract that keeps it working: every callback prop must be stable.
 * ChatPage wraps all three in useCallback for exactly this reason.
 *
 * This is the container (S7): it reads the message, groups its parts and
 * routes the tool timelines, ask cards and markdown; the frame — header,
 * user bubble, thinking disclosure, the streaming dot — is
 * `transcript-turn.tsx`, on the kit.
 */
const NO_READS: Record<string, AttachmentReadEntry[]> = {};
const NO_FILE_READS: AttachmentReadEntry[] = [];

/**
 * A sent message's composer originals (#3155), each with what the agent read
 * of it. Reads are the host's records for the session in view (#3589); until
 * they arrive, or on a host without them, the rows claim nothing about
 * reading. Its own subscription, so a read re-renders only these rows.
 */
function SentFiles({ files }: { files: AttachmentFile[] }) {
  const root = useBrainUiRoot();
  const sessionId = useStore(root.stores.chat, (s) => s.activeSessionId);
  const reads = useStore(root.stores.attachmentReads, (s) =>
    s.supported && sessionId && s.loaded[sessionId] ? (s.reads[sessionId] ?? NO_READS) : null,
  );
  return (
    <div className="grid gap-2" data-sent-files="">
      {files.map((file) => (
        <AttachmentRow
          key={file.fileId}
          {...attachmentRowProps(file, reads ? (reads[file.fileId] ?? NO_FILE_READS) : undefined)}
        />
      ))}
    </div>
  );
}

export const MessageBubble = memo(function MessageBubble({
  message,
  onToolApproval,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
  closing = false,
  latestTurn = closing,
  anchor,
  journalVisible = true,
  arrival,
  taskSessionId,
  onRevealTask,
}: {
  message: ChatMessage;
  /**
   * Exact host request/result navigation for a voice-context row: the
   * session the task row reads, and the owning transcript's reveal (#4752).
   * A primitive and a stable callback, never an element, so the memo holds.
   */
  taskSessionId?: string | null;
  onRevealTask?: (key: string) => void;
  arrival?: TranscriptRange;
  /** Its place in the transcript, which a reload keeps (#1014): where the reader was is restored by it. */
  anchor?: string;
  journalVisible?: boolean;
  onToolApproval: ApprovalHandler;
  onAskUserSubmit: (
    requestId: string,
    answers: Record<string, string>,
    annotations?: Record<string, AskUserAnnotation>,
  ) => void;
  onAskUserCancel: (requestId: string) => void;
  /** A dismissed question asked again answers by composer message. */
  onAskUserReask?: (text: string) => void;
  /** An `ask_user_rank` answered: every item id in order. */
  onAskUserFormSubmit?: (
    requestId: string,
    answers: AskUserFormAnswers,
    visibleNodes: string[],
  ) => void;
  onAskUserRankSubmit?: (requestId: string, order: string[], unchanged: boolean) => void;
  /** An `ask_user_list` answered: answers and notes keyed by item id. */
  onAskUserListSubmit: (
    requestId: string,
    answers: Record<string, string>,
    notes?: Record<string, string>,
  ) => void;
  /**
   * This is the session's last message, so it may carry the answer's
   * closing row (#40). False for every other message, so the memo holds.
   */
  closing?: boolean;
  /** Latest original turn eligibility, independent of the closing answer row. */
  latestTurn?: boolean;
}) {
  const root = useBrainUiRoot();
  const isUser = message.role === "user";
  // Dictated or reviewed voice text came in by voice; its source survives replay.
  const spoken =
    isUser && (message.source === "voice-dictate" || message.source === "voice-conversation");
  const reducedMotion = useReducedMotion();
  const shellStartedAt = useShellStartedAt(message);

  return (
    <motion.div
      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className="py-4"
      data-transcript-anchor={anchor}
    >
      <TurnHeader
        who={
          isUser
            ? message.source === "voice-context"
              ? "Conversation task"
              : "You"
            : root.config.assistantName
        }
        when={
          message.turnShell
            ? shellStartedAt !== null
              ? clockTime(shellStartedAt)
              : undefined
            : clockTime(message.timestamp)
        }
        effort={
          isUser && message.thinkingLevel !== undefined
            ? message.effectiveThinkingLevel === undefined
              ? `effort ${message.thinkingLevel} requested`
              : message.effectiveThinkingLevel === message.thinkingLevel
                ? `effort ${message.thinkingLevel}`
                : `effort ${message.thinkingLevel} → ${message.effectiveThinkingLevel} (backend)`
            : undefined
        }
        tone={isUser ? (message.source === "voice-context" ? "neutral" : "user") : "brain"}
      />

      {/* Content */}
      {isUser && message.source === "handoff" ? (
        <HandoffCard content={message.content} />
      ) : isUser && message.source === "voice-context" ? (
        <ConversationTaskContext
          message={message}
          sessionId={taskSessionId}
          onReveal={onRevealTask}
        />
      ) : isUser ? (
        <UserTurn spoken={spoken}>
          {spoken && message.content && (
            <span className="chat-message-body whitespace-pre-wrap">
              {linkifyPaths(message.content)}
            </span>
          )}
          <UserAttachments message={message} />
          {!!message.files?.length && (
            <div className="grid gap-2">
              {message.files.map((file) => (
                <AttachmentRow key={file.path} {...trackRowProps(file)} />
              ))}
            </div>
          )}
          {!!message.attachmentFiles?.length && <SentFiles files={message.attachmentFiles} />}
          {!spoken && message.content && (
            <div className="chat-message-body text-sm leading-relaxed text-foreground whitespace-pre-wrap">
              {linkifyPaths(message.content)}
            </div>
          )}
        </UserTurn>
      ) : (
        <AssistantContent
          message={message}
          arrival={arrival}
          onToolApproval={onToolApproval}
          onAskUserSubmit={onAskUserSubmit}
          onAskUserCancel={onAskUserCancel}
          onAskUserReask={onAskUserReask}
          onAskUserListSubmit={onAskUserListSubmit}
          onAskUserRankSubmit={onAskUserRankSubmit}
          onAskUserFormSubmit={onAskUserFormSubmit}
          closing={closing}
          latestTurn={latestTurn}
        />
      )}
      {/* Google reads the host answered without a card, at the end of their turn (#5215). */}
      {journalVisible && !isUser && (
        <GoogleReadAnsweredTurn turnId={message.turnId ?? message.streamTurnId} />
      )}
      {journalVisible && !isUser && !message.localExchange && (
        <TurnJournal
          turnId={message.turnId ?? message.streamTurnId}
          summary={message.journal}
          live={message.journalLive}
        />
      )}
    </motion.div>
  );
});

/**
 * User-message image attachments. Live messages render real thumbnails from
 * their local object URLs; resumed-from-history messages carry only a count,
 * so they get a neutral "N image(s)" chip instead.
 */
function UserAttachments({ message }: { message: ChatMessage }) {
  if (message.attachments && message.attachments.length > 0) {
    return (
      <div className="flex flex-wrap gap-2">
        {message.attachments.map((a, i) => (
          // Zoomable: the thumbnail is an object-cover crop, so the full frame
          // is not even visible until it opens.
          <ZoomableImage
            key={i}
            src={a.previewUrl}
            alt="Attached image"
            toolbar={false}
            className="h-20 w-20 cursor-zoom-in rounded-lg border border-border/60 object-cover"
          />
        ))}
      </div>
    );
  }

  if (message.attachmentCount && message.attachmentCount > 0) {
    return <AttachmentCount count={message.attachmentCount} />;
  }

  return null;
}

/**
 * Render groups: consecutive `tool` parts collapse into one timeline run so
 * back-to-back tool calls share a single visual timeline, while thinking and
 * text stay interleaved in true chronological order.
 */
type PartGroup =
  | { kind: "thinking"; text: string; isLast: boolean }
  | { kind: "text"; text: string; isLast: boolean; isLastText: boolean; textIndex: number }
  | { kind: "tools"; toolCalls: ToolCall[]; isLast: boolean }
  | { kind: "askUser"; exchange: AskUserExchange; isLast: boolean }
  | { kind: "block"; payload: ShowBlockPayload; isLast: boolean };

/**
 * Pair each ask tool part with its exchange. By request id first: the
 * exchange's id IS the tool call's id on both backends (#910), and matching by
 * position put a live card under the wrong call whenever the order differed.
 * By position only for an exchange whose id names no tool call here (an
 * older host's minted id), so nothing that has a call is taken out of turn.
 * Whatever is left renders trailing, so a prompt is never lost.
 */
export function matchAskExchanges(
  parts: MessagePart[],
  toolCalls: ToolCall[],
  askUserExchanges: AskUserExchange[] | undefined,
): { byPart: Map<number, AskUserExchange>; unmatched: AskUserExchange[] } {
  const exchanges = askUserExchanges ?? [];
  const byPart = new Map<number, AskUserExchange>();
  const askParts: Array<{ index: number; id: string }> = [];
  parts.forEach((part, index) => {
    if (part.kind !== "tool") return;
    const tool = toolCalls[part.toolIndex];
    if (tool && isAskExchangeTool(tool.name)) askParts.push({ index, id: tool.id });
  });
  const callIds = new Set(askParts.map((p) => p.id));
  const used = new Set<AskUserExchange>();
  for (const { index, id } of askParts) {
    const exchange = exchanges.find((e) => !used.has(e) && e.requestId === id);
    if (exchange) {
      used.add(exchange);
      byPart.set(index, exchange);
    }
  }
  for (const { index } of askParts) {
    if (byPart.has(index)) continue;
    const exchange = exchanges.find((e) => !used.has(e) && !callIds.has(e.requestId));
    if (!exchange) continue;
    used.add(exchange);
    byPart.set(index, exchange);
  }
  return { byPart, unmatched: exchanges.filter((e) => !used.has(e)) };
}

function groupParts(
  parts: MessagePart[],
  toolCalls: ToolCall[],
  askUserExchanges: AskUserExchange[] | undefined,
): PartGroup[] {
  const groups: PartGroup[] = [];
  // ask_user tool parts don't join the tool timeline — each maps to its
  // exchange and renders as its own AskUserCard at that chronological spot,
  // so it collapses and scrolls away like the surrounding events.
  const { byPart } = matchAskExchanges(parts, toolCalls, askUserExchanges);
  let partIndex = -1;
  // Ordinal among TEXT parts: classified blocks (D42) are anchored to it.
  let textSeen = 0;
  for (const part of parts) {
    partIndex++;
    if (part.kind === "tool") {
      const tool = toolCalls[part.toolIndex];
      if (!tool) continue;
      if (isAskExchangeTool(tool.name)) {
        const exchange = byPart.get(partIndex);
        // The exchange may not have arrived yet mid-stream — skip until it does.
        if (exchange) {
          groups.push({ kind: "askUser", exchange, isLast: false });
        }
        continue;
      }
      if (isShowBlockTool(tool.name)) {
        // A block is part of the answer, not a step in the trace (D41): it
        // renders inline where it was called. Until the echo arrives, and
        // when it does not parse (a rejected call, an older server), the
        // call stays in the timeline, where its bound fallback states why.
        // Cached per tool-call object (#4749), so an unchanged call is the
        // same payload on every render and its memoized card bails out.
        const payload = cachedToolPayload(SHOW_BLOCK_CONTRACT, tool);
        // Suggestions are the one exception (D50): not part of the answer
        // but an offer after it, drawn in the closing row, so their call
        // position draws nothing — neither a block nor a trace step.
        if (payload?.block.kind === "suggestions") continue;
        if (payload) {
          groups.push({ kind: "block", payload, isLast: false });
          continue;
        }
      }
      const last = groups[groups.length - 1];
      if (last?.kind === "tools") {
        last.toolCalls.push(tool);
      } else {
        groups.push({ kind: "tools", toolCalls: [tool], isLast: false });
      }
    } else if (part.text.trim()) {
      if (part.kind === "text") {
        groups.push({
          kind: "text",
          text: part.text,
          isLast: false,
          isLastText: false,
          textIndex: textSeen++,
        });
      } else {
        groups.push({ kind: "thinking", text: part.text, isLast: false });
      }
    } else if (part.kind === "text") {
      // An all-whitespace text part still counts toward the ordinal.
      textSeen++;
    }
  }
  const last = groups[groups.length - 1];
  if (last) last.isLast = true;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g.kind === "text") {
      g.isLastText = true;
      break;
    }
  }
  return groups;
}

/** The classified blocks anchored to the n-th text part, or nothing. */
function blocksFor(message: ChatMessage, textIndex: number, source = message.blocks) {
  if (!source || source.length === 0) return undefined;
  const own = source.filter((b) => b.partIndex === textIndex);
  return own.length ? own : undefined;
}

function AssistantContent({
  message,
  arrival,
  onToolApproval,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
  closing,
  latestTurn,
}: {
  message: ChatMessage;
  arrival?: TranscriptRange;
  onToolApproval: ApprovalHandler;
  onAskUserSubmit: (
    requestId: string,
    answers: Record<string, string>,
    annotations?: Record<string, AskUserAnnotation>,
  ) => void;
  onAskUserCancel: (requestId: string) => void;
  /** A dismissed question asked again answers by composer message. */
  onAskUserReask?: (text: string) => void;
  /** An `ask_user_rank` answered: every item id in order. */
  onAskUserFormSubmit?: (
    requestId: string,
    answers: AskUserFormAnswers,
    visibleNodes: string[],
  ) => void;
  onAskUserRankSubmit?: (requestId: string, order: string[], unchanged: boolean) => void;
  /** An `ask_user_list` answered: answers and notes keyed by item id. */
  onAskUserListSubmit: (
    requestId: string,
    answers: Record<string, string>,
    notes?: Record<string, string>,
  ) => void;
  closing: boolean;
  latestTurn: boolean;
}) {
  const root = useBrainUiRoot();
  const semanticMessage = arrival?.source ?? message;
  const [expandedTools, setExpandedTools] = useState<Set<string>>(() => new Set());
  const previousLive = useRef(message.isStreaming);
  useEffect(() => {
    if (previousLive.current && !message.isStreaming) setExpandedTools(new Set());
    previousLive.current = message.isStreaming;
  }, [message.isStreaming]);
  const showShare =
    !message.isStreaming &&
    !!message.content &&
    message.content.trim().length > 0 &&
    (!arrival || arrival.end >= message.content.length);
  const shareOptions = showShare
    ? buildMessageShareOptions(root, {
        message: semanticMessage,
      })
    : [];

  const groups = groupParts(message.parts, message.toolCalls, message.askUserExchanges);

  const lastGroup = groups.at(-1);
  const approval =
    lastGroup?.kind === "tools" ? lastGroup.toolCalls.find(awaitsDecision) : undefined;

  // Safety net: an exchange without a matching tool part — e.g. a stream that
  // missed the tool_use_start — would otherwise vanish, stranding an
  // unanswerable prompt. Render those trailing so a prompt is never lost.
  const unmatchedExchanges = matchAskExchanges(
    message.parts,
    message.toolCalls,
    message.askUserExchanges,
  ).unmatched;

  // One exchange, one card, selected by its requested answer shape, with the
  // delivery of a submitted answer under it (#910).
  const renderExchange = (ex: AskUserExchange, key: string | number) => (
    <DeliveredExchange
      key={key}
      exchange={ex}
      onAskUserSubmit={onAskUserSubmit}
      onAskUserCancel={onAskUserCancel}
      onAskUserReask={onAskUserReask}
      onAskUserListSubmit={onAskUserListSubmit}
      onAskUserRankSubmit={onAskUserRankSubmit}
      onAskUserFormSubmit={onAskUserFormSubmit}
    />
  );

  // The runtime can reuse one tool-use ID for several calls (#4513); a later
  // call under it gets its own key, so neither card replaces the other.
  const toolKeys = new Map<string, number>();
  // Its own prefix keeps a repeat apart from a real ID such as `x:1`.
  const toolKey = (id: string) => {
    const n = toolKeys.get(id) ?? 0;
    toolKeys.set(id, n + 1);
    return n ? `tool-repeat:${n}:${id}` : `tool:${id}`;
  };

  return (
    <div className="space-y-3">
      {message.statsAnswer ? <StatsAnswer sections={message.statsAnswer} /> : null}
      {message.localExchange ? <LocalExchangeNote exchange={message.localExchange} /> : null}
      {groups.flatMap((group, i) => {
        switch (group.kind) {
          case "thinking":
            return (
              <ThinkingSection
                key={i}
                content={group.text}
                isStreaming={message.isStreaming && group.isLast}
              />
            );
          case "tools": {
            const setExpanded = (expanded: boolean) =>
              setExpandedTools((previous) => {
                const next = new Set(previous);
                for (const tool of group.toolCalls) {
                  if (expanded) next.add(tool.id);
                  else next.delete(tool.id);
                }
                return next;
              });
            return group.toolCalls.map((tool, toolIndex) => (
              <ToolCallTimelineCell
                key={toolKey(tool.id)}
                toolCalls={group.toolCalls}
                turnId={message.turnId ?? message.streamTurnId}
                toolIndex={toolIndex}
                onApproval={onToolApproval}
                live={!!message.isStreaming}
                collapsed={!group.toolCalls.some((t) => expandedTools.has(t.id))}
                onExpand={() => setExpanded(true)}
                onCollapse={() => setExpanded(false)}
              />
            ));
          }
          case "block":
            return <BlockCard key={i} {...group.payload} />;
          case "askUser":
            return renderExchange(group.exchange, i);
          case "text": {
            const offset = message.parts
              .filter((p) => p.kind === "text")
              .slice(0, group.textIndex)
              .reduce((n, p) => n + p.text.length, 0);
            const range = arrival
              ? { start: arrival.start - offset, end: arrival.end - offset }
              : undefined;
            if (range && (range.end <= 0 || range.start >= group.text.length)) return [];
            // Only the final arrival carries actions. Every format receives the
            // complete source answer, independently of these display groups.
            return group.isLastText ? (
              <div key={i} className="group relative">
                {/* The share menu is deliberately OUTSIDE the skip-render
                    wrapper: content-visibility implies paint containment,
                    which would clip a dropdown that opens past the box. */}
                <div className="chat-message-body">
                  <MarkdownContent
                    content={group.text}
                    blocks={blocksFor(message, group.textIndex, arrival?.blocks)}
                    range={range}
                    streaming={message.isStreaming && group.isLast}
                  />
                </div>
                {showShare && shareOptions.length > 0 && (
                  <div className="mt-1 flex justify-end opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <ShareMenu options={shareOptions} title="Share message" />
                  </div>
                )}
              </div>
            ) : (
              <div key={i} className="chat-message-body">
                <MarkdownContent
                  content={group.text}
                  blocks={blocksFor(message, group.textIndex, arrival?.blocks)}
                  range={range}
                  streaming={message.isStreaming && group.isLast}
                />
              </div>
            );
          }
        }
      })}

      {unmatchedExchanges.map((ex) => renderExchange(ex, ex.requestId))}

      {/* The failure that ended the turn (#575), after whatever it answered
          first, live and on replay alike. */}
      {message.failure && !message.isStreaming ? (
        <TurnError message={message} latest={latestTurn} />
      ) : null}

      {/* How the turn stopped, when no failure says so (#3356): a status
          after its content, never the agent's words. */}
      {message.runtimeNotice &&
      (!message.failure || message.runtimeNotice.cause === "host_stop") &&
      !message.isStreaming ? (
        <TurnNotice message={message} />
      ) : null}

      {(message.isStreaming || approval?.restored) &&
        (message.retry ? (
          <TurnStatus message={message} mode="retry" />
        ) : approval ? (
          <TurnStatus
            message={message}
            mode="approval"
            target={approval.name}
            restored={approval.restored}
            turnId={approval.approvalTurnId}
          />
        ) : groups.length === 0 && unmatchedExchanges.length === 0 ? (
          <TurnStatus message={message} mode="thinking" />
        ) : null)}

      {/* One closing row per answer (D37 §8, D50): the follow-ups the model
          offered, after everything else, until the next user message. */}
      {closing && <AnswerSuggestions message={semanticMessage} />}
    </div>
  );
}

function ThinkingSection({ content, isStreaming }: { content: string; isStreaming: boolean }) {
  const [expanded, setExpanded] = useState(isStreaming);
  // Auto-collapse when the thinking finishes: the blurb is process, not
  // product — the answer below it is what the reader is waiting for. It stays
  // reopenable via the collapsed "Thought for ~N tokens" button.
  const prevStreaming = useRef(isStreaming);
  useEffect(() => {
    if (prevStreaming.current && !isStreaming) setExpanded(false);
    prevStreaming.current = isStreaming;
  }, [isStreaming]);

  return (
    <ThinkingBlock
      content={linkifyPaths(content)}
      chars={content.length}
      streaming={isStreaming}
      open={expanded}
      onOpenChange={setExpanded}
    />
  );
}

/**
 * A turn shell's header time (#1072, D52 §4): the host's `startedAt` for its
 * turn, when the recovery envelope's latest turn is that turn. Otherwise
 * none: the shell was drawn on this page's clock, which is not the turn's.
 */
function useShellStartedAt(message: ChatMessage): number | null {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  return useStore(root.stores.trackers, (s) => {
    if (!message.turnShell || !message.turnId || sessionId === null || s.recoverySupported !== true)
      return null;
    const latest = s.evidence[sessionId]?.latest;
    return latest && latest.turnId === message.turnId ? latest.startedAt : null;
  });
}

/**
 * One ask card and, once an answer was submitted, where that answer stands.
 *
 * The answer stays visible in every delivery state (design §3). A card
 * rebuilt from history after a reload knows only the question; the queue
 * still holds what the user submitted, so the card shows that, read-only.
 * When nothing was admitted (the queue was full, or this device could not
 * save it) the card stays editable, with its draft intact.
 */
function DeliveredExchange({
  exchange,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
}: {
  exchange: AskUserExchange;
  onAskUserSubmit: (
    requestId: string,
    answers: Record<string, string>,
    annotations?: Record<string, AskUserAnnotation>,
  ) => void;
  onAskUserCancel: (requestId: string) => void;
  onAskUserReask?: (text: string) => void;
  onAskUserFormSubmit?: (
    requestId: string,
    answers: AskUserFormAnswers,
    visibleNodes: string[],
  ) => void;
  onAskUserRankSubmit?: (requestId: string, order: string[], unchanged: boolean) => void;
  onAskUserListSubmit: (
    requestId: string,
    answers: Record<string, string>,
    notes?: Record<string, string>,
  ) => void;
}) {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const delivery = useChatStore((s) => s.deliveries[exchange.requestId]);
  // A question its turn ended before anything was submitted (#3356). Its
  // card stays the editable question, so a draft in progress survives, but
  // no answer can reach the ended request: Submit keeps the answer on this
  // card as Not delivered, and only the footer's explicit Send as message
  // sends it, as a new chat message. Dismiss closes it here; the host has
  // nothing left to cancel.
  const [endedDismissed, setEndedDismissed] = useState(false);
  const ended =
    exchange.terminal === true &&
    !endedDismissed &&
    (!delivery || isRefusedAdmission(delivery.state));
  const endedBy =
    exchange.endedBy === "timeout"
      ? "timed out"
      : exchange.endedBy === "host_stop"
        ? "was stopped by the host"
        : "ended";
  const keep = (payload: AnswerPayload) => {
    const at = Date.now();
    root.stores.chat.getState().setDelivery(exchange.requestId, {
      requestId: exchange.requestId,
      submissionId: "",
      sessionId,
      state: "closed",
      reason: "ended",
      payload,
      submittedAt: at,
      settledAt: at,
      focus: true,
    });
  };
  const submitAsk = ended
    ? (
        _: string,
        answers: Record<string, string>,
        annotations?: Record<string, AskUserAnnotation>,
      ) => keep({ kind: "ask_user", answers, ...(annotations ? { annotations } : {}) })
    : onAskUserSubmit;
  const submitList = ended
    ? (_: string, answers: Record<string, string>, notes?: Record<string, string>) =>
        keep({ kind: "ask_user_list", answers, ...(notes ? { notes } : {}) })
    : onAskUserListSubmit;
  const submitRank = ended
    ? (_: string, order: string[], unchanged: boolean) =>
        keep({ kind: "ask_user_rank", order, unchanged })
    : onAskUserRankSubmit;
  const submitForm = ended
    ? (_: string, answers: AskUserFormAnswers, visibleNodes: string[]) =>
        keep({ kind: "ask_user_form", answers, visibleNodes })
    : onAskUserFormSubmit;
  const cancel = ended ? () => setEndedDismissed(true) : onAskUserCancel;
  const endedPrompt = ended
    ? `The turn ${endedBy} before you answered · Submit keeps your answer here to send as a new message`
    : undefined;
  const lapsedNote = exchange.terminal ? `no longer waiting · the turn ${endedBy}` : undefined;
  // While saving, or when nothing was admitted, the editable card stays
  // mounted with its draft; otherwise it shows the submitted answer.
  const shown = delivery && delivery.state !== "saving" && !isRefusedAdmission(delivery.state);
  const base = ended ? { ...exchange, cancelled: undefined } : exchange;
  const ex = shown ? withSubmittedAnswer(base, delivery) : base;
  // A recorded answer the host has not confirmed must not read "Answered".
  const record = shown && delivery.state !== "answered" ? UNCONFIRMED_RECORD : undefined;
  const card = ex.form ? (
    <AskUserFormExchangeCard
      record={record}
      requestId={ex.requestId}
      form={ex.form}
      answers={ex.formAnswers}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitForm}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : ex.rank ? (
    <AskUserRankExchangeCard
      record={record}
      requestId={ex.requestId}
      rank={ex.rank}
      order={ex.order}
      unchanged={ex.unchanged}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitRank}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : ex.list ? (
    <AskUserListExchangeCard
      record={record}
      requestId={ex.requestId}
      list={ex.list}
      answered={ex.answers}
      notes={ex.notes}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitList}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : (
    <AskUserCard
      record={record}
      requestId={ex.requestId}
      questions={ex.questions}
      answered={ex.answers}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      typed={ex.typed}
      answeredAt={ex.answeredAt}
      onSubmit={submitAsk}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  );
  // A question still waiting for its answer: nothing submitted, or nothing
  // admitted, and not dismissed. A press of Chat focuses its first control
  // (D52 N3).
  const waiting =
    (!delivery || isRefusedAdmission(delivery.state)) &&
    !exchange.cancelled &&
    exchange.answers === undefined &&
    exchange.order === undefined &&
    exchange.formAnswers === undefined;
  // One wrapper whether or not a delivery exists: a card that moved into a
  // new parent when its footer appeared would remount, and a refused
  // answer's draft would be lost with it.
  return (
    <div data-ask-waiting={waiting ? "" : undefined} data-ask-ended={ended ? "" : undefined}>
      {card}
      {delivery ? (
        <AnswerDeliveryStatus
          delivery={delivery}
          answerText={() => answerAsMessage(exchange, delivery.payload)}
          onSendAsMessage={onAskUserReask}
        />
      ) : null}
    </div>
  );
}
