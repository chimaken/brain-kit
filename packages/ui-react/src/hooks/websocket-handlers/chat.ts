import {
  FIRST_PARTY_FAILURE_CLASSES,
  HOST_TIMEOUT_OUTCOME_DETAIL,
  hostStopFromOutcomeDetail,
} from "@schlessera/brain-ui-sdk/protocol";
import { hostStopToolOutput } from "../../lib/host-stop.js";
import { unownedReplyIndex } from "../../stores/chat-slices/turn-reply.js";
import {
  ASK_USER_FORM_INPUT_SCHEMA,
  GOOGLE_READ_ANSWERED_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { askUserFormSpec, askUserFormPayload } from "@schlessera/brain-ui-sdk/internal/client";
import type { ChatMessage, ToolCall, AskUserExchange } from "../../stores/chat-store.js";
import type {
  AskUserListSpec,
  AskUserRankSpec,
  AskUserFormSpec,
  AskUserQuestion,
  ServerMessage,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  isAskUserFormTool,
  isAskUserListTool,
  isAskUserRankTool,
  isAskUserTool,
} from "../../lib/tool-names.js";
import { replayedStatsSections } from "../../lib/stats/context-text.js";
import type { ServerMessageHandlerMap } from "./types.js";

type ChatFrame =
  | "text_delta"
  | "thinking_delta"
  | "tool_use_start"
  | "tool_input_delta"
  | "tool_use_complete"
  | "tool_approval_request"
  | "google_read_answered"
  | "tool_result"
  | "ask_user_request"
  | "ask_user_list_request"
  | "ask_user_rank_request"
  | "ask_user_form_request"
  | "result"
  | "retry_receipt"
  | "ask_answer_receipt"
  | "message_blocks"
  | "message_links"
  | "turn_journal"
  | "usage"
  | "local_exchange_result"
  | "session_history"
  | "status";

let historyMessageCounter = 0;
function historyId() {
  return `hist-${++historyMessageCounter}-${Date.now()}`;
}

function convertHistoryMessage(msg: SessionHistoryMessage): ChatMessage {
  // Fallback for history without chronological parts: synthesize the legacy
  // grouped order (thinking, tools, text).
  const parts = msg.parts ?? [
    ...(msg.thinking ? [{ kind: "thinking", text: msg.thinking } as const] : []),
    ...msg.toolCalls.map((_, i) => ({ kind: "tool", toolIndex: i }) as const),
    ...(msg.content ? [{ kind: "text", text: msg.content } as const] : []),
  ];
  const askUserExchanges = reconstructAskUserExchanges(msg.toolCalls);
  return {
    id: historyId(),
    role: msg.role,
    content: msg.content,
    thinking: msg.thinking,
    toolCalls: msg.toolCalls.map((tc): ToolCall => ({
      id: tc.id,
      name: tc.name,
      input: tc.input,
      inputJson: JSON.stringify(tc.input, null, 2),
      output: tc.output,
      isError: tc.isError,
      status: "complete",
      ...(tc.policyChange ? { policyChange: tc.policyChange } : {}),
    })),
    parts,
    isStreaming: false,
    timestamp: Date.now(),
    ...(askUserExchanges ? { askUserExchanges } : {}),
    ...(msg.files?.length ? { files: msg.files } : {}),
    ...(msg.attachmentFiles?.length ? { attachmentFiles: msg.attachmentFiles } : {}),
    ...(msg.attachmentCount ? { attachmentCount: msg.attachmentCount } : {}),
    ...(msg.blocks && msg.blocks.length > 0 ? { blocks: msg.blocks } : {}),
    // Absent means typed: an older host never sends it, and a newer one
    // leaves it off typed messages.
    ...(msg.role === "user" ? { source: msg.source ?? "typed" } : {}),
    ...(msg.role === "user" && msg.thinkingLevel !== undefined
      ? { thinkingLevel: msg.thinkingLevel, effectiveThinkingLevel: msg.effectiveThinkingLevel }
      : {}),
    ...localAnswerFields(msg),
    // The host-proven turn this answer ended (#964); never guessed.
    ...(msg.role === "assistant" && msg.turnId ? { turnId: msg.turnId } : {}),
    ...(msg.role === "assistant" && msg.journal ? { journal: msg.journal } : {}),
    // The failure that ended the turn (#575), drawn as it was live.
    ...(msg.role === "assistant" && msg.failure
      ? { failure: msg.failure, retryOfTurnId: msg.retryOfTurnId }
      : {}),
    // The runtime's own note that the turn stopped (#3356): a status, never
    // the agent's words, and never a fresh alert on replay.
    ...(msg.role === "assistant" && msg.runtimeNotice && !msg.failure
      ? { runtimeNotice: { cause: msg.runtimeNotice.cause } }
      : {}),
  };
}

/**
 * What a failed turn shows when its terminal frame names no failure: an
 * older host, or a turn that stopped for a reason other than the provider.
 * Never nothing — an error outcome with an empty row is the bug (#191).
 */
function unreportedFailure(outcomeDetail: string | undefined): TurnFailure {
  return {
    errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown,
    message: outcomeDetail
      ? `The turn ended with an error (${outcomeDetail}).`
      : "The turn ended with an error.",
  };
}

/**
 * A replayed local exchange's answer (#582), drawn as it was live. An answer
 * for a command this client does not know, or one it cannot read, replays
 * as the empty assistant message it is on the wire.
 */
function localAnswerFields(msg: SessionHistoryMessage): Partial<ChatMessage> {
  const local = msg.role === "assistant" ? msg.localAnswer : undefined;
  if (!local || local.command !== "stats") return {};
  const sections = replayedStatsSections(local.answer);
  if (!sections) return {};
  return {
    statsAnswer: sections,
    localExchange: {
      id: local.exchangeId,
      command: local.command,
      prompt: "",
      answer: local.answer,
      context: "",
      saved: "saved",
    },
  };
}

/**
 * Rebuild ask_user exchanges from a resumed message's tool calls.
 *
 * The persisted tool output is `{answers, annotations}` (Claude) or the bare
 * answers map (pi). Neither carries whether the answer was chosen from the
 * options or typed into the composer (`AskUserExchange.typed`), nor when it
 * was given, so a resumed exchange comes back as a plain `answered` one with
 * no time. Carrying `typed` would mean widening the `ask_user` response —
 * a `CONTRACT:` change — not guessing here.
 */
function isBareAnswersMap(v: unknown): v is Record<string, string> {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string")
  );
}

function reconstructAskUserExchanges(
  toolCalls: SessionHistoryMessage["toolCalls"],
): AskUserExchange[] | undefined {
  const exchanges: AskUserExchange[] = [];
  for (const tc of toolCalls) {
    if (isAskUserFormTool(tc.name)) {
      exchanges.push(reconstructFormExchange(tc));
      continue;
    }
    if (isAskUserRankTool(tc.name)) {
      exchanges.push(reconstructRankExchange(tc));
      continue;
    }
    if (isAskUserListTool(tc.name)) {
      exchanges.push(reconstructListExchange(tc));
      continue;
    }
    if (!isAskUserTool(tc.name)) continue;
    const questions = (tc.input?.questions as AskUserQuestion[]) ?? [];
    const exchange: AskUserExchange = { requestId: tc.id, questions };
    if (tc.output) {
      try {
        const payload = JSON.parse(tc.output) as {
          answers?: Record<string, string>;
          annotations?: AskUserExchange["annotations"];
        };
        if (payload && typeof payload === "object" && payload.answers) {
          exchange.answers = payload.answers;
          exchange.annotations = payload.annotations;
        } else if (isBareAnswersMap(payload)) {
          // The pi backend persists the bare answers map, without the
          // `{answers}` envelope the Claude tool writes.
          exchange.answers = payload;
        }
      } catch {
        // Non-JSON output means the question was dismissed or errored out.
        exchange.cancelled = true;
      }
    }
    if (tc.isError && !exchange.answers) exchange.cancelled = true;
    exchanges.push(exchange);
  }
  return exchanges.length ? exchanges : undefined;
}

/**
 * The list request as the card drew it, from the tool call's own input, with
 * the tool's defaults applied. The persisted result carries only the answers
 * (`{answers, skipped, notes?}`), so the input is the one place the items and
 * the scale survive a reload.
 */
function listSpecFromInput(input: Record<string, unknown> | undefined): AskUserListSpec {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const scale = (Array.isArray(input?.scale) ? input.scale : []).filter(record).flatMap((o) => {
    const label = str(o.label);
    const description = str(o.description);
    return label ? [{ label, ...(description ? { description } : {}) }] : [];
  });
  const items = (Array.isArray(input?.items) ? input.items : []).filter(record).flatMap((i) => {
    const id = str(i.id);
    const label = str(i.label);
    const detail = str(i.detail);
    const link = str(i.link);
    return id && label
      ? [{ id, label, ...(detail ? { detail } : {}), ...(link ? { link } : {}) }]
      : [];
  });
  return {
    prompt: str(input?.prompt) ?? "",
    scale,
    items,
    allowSkip: input?.allowSkip !== false,
    notes: input?.notes === true,
  };
}

function reconstructListExchange(tc: SessionHistoryMessage["toolCalls"][number]): AskUserExchange {
  const exchange: AskUserExchange = {
    requestId: tc.id,
    questions: [],
    list: listSpecFromInput(tc.input),
  };
  if (tc.output && !tc.isError) {
    try {
      const payload = JSON.parse(tc.output) as {
        answers?: unknown;
        notes?: unknown;
      };
      if (payload && isBareAnswersMap(payload.answers)) {
        exchange.answers = payload.answers;
        if (isBareAnswersMap(payload.notes)) exchange.notes = payload.notes;
      } else {
        exchange.cancelled = true;
      }
    } catch {
      exchange.cancelled = true;
    }
  } else if (tc.isError) {
    exchange.cancelled = true;
  }
  return exchange;
}

function formSpecFromInput(input: Record<string, unknown> | undefined): AskUserFormSpec {
  const parsed = ASK_USER_FORM_INPUT_SCHEMA.parse(input);
  // A historical request already passed its host configuration. Check structure
  // without imposing this client's defaults on a host's larger valid form.
  return askUserFormSpec(parsed, {
    maxDepth: parsed.nodes.length,
    maxNodes: parsed.nodes.length,
    maxOptions: Math.max(
      2,
      ...parsed.nodes.map((node) =>
        node.kind === "single" || node.kind === "multi"
          ? node.options.length
          : node.kind === "scale"
            ? node.scale.length
            : 0,
      ),
    ),
  });
}
function reconstructFormExchange(tc: SessionHistoryMessage["toolCalls"][number]): AskUserExchange {
  const exchange: AskUserExchange = {
    requestId: tc.id,
    questions: [],
    form: { prompt: "Conditional questions", nodes: [] },
  };
  try {
    exchange.form = formSpecFromInput(tc.input);
    if (tc.output && !tc.isError) {
      const result = askUserFormPayload(exchange.form, JSON.parse(tc.output));
      exchange.formAnswers = result.answers;
      exchange.visibleNodes = result.visibleNodes;
    } else if (tc.isError) exchange.cancelled = true;
    // No output yet: the question is still open, as for the other three
    // kinds, so the host's re-delivery can bind to this card (#910).
  } catch {
    exchange.cancelled = true;
  }
  return exchange;
}

function rankSpecFromInput(input: Record<string, unknown> | undefined): AskUserRankSpec {
  const list = listSpecFromInput(input);
  const cutoff = typeof input?.cutoff === "number" ? input.cutoff : undefined;
  return { prompt: list.prompt, items: list.items, ...(cutoff !== undefined ? { cutoff } : {}) };
}
function reconstructRankExchange(tc: SessionHistoryMessage["toolCalls"][number]): AskUserExchange {
  const rank = rankSpecFromInput(tc.input);
  const exchange: AskUserExchange = { requestId: tc.id, questions: [], rank };
  if (tc.output && !tc.isError) {
    try {
      const payload = JSON.parse(tc.output);
      const ids = rank.items.map((item) => item.id);
      if (
        !Array.isArray(payload.order) ||
        payload.order.length !== ids.length ||
        new Set(payload.order).size !== ids.length ||
        payload.order.some((item: unknown) => typeof item !== "string" || !ids.includes(item)) ||
        typeof payload.unchanged !== "boolean"
      )
        throw new Error("Invalid rank result");
      exchange.order = payload.order;
      exchange.unchanged = ids.every((item, index) => item === payload.order[index]);
    } catch {
      exchange.cancelled = true;
    }
  } else if (tc.isError) exchange.cancelled = true;
  return exchange;
}

/** Map a frame to the run-state its session should show in the session list. */
export function runStateForFrame(msg: ServerMessage): "streaming" | "queued" | "idle" {
  if (msg.type === "result" || msg.type === "error") return "idle";
  if (msg.type === "status") {
    if (msg.status === "queued") return "queued";
    if (msg.status === "idle" || msg.status === "cancelled") return "idle";
  }
  return "streaming";
}

export const chatFrameHandlers = {
  // A Google read the host answered without a card (#5215, #4207): a
  // session-only display record for this chat's transcript, kept once by id.
  // It never joins a message, so nothing sent to the host can carry it.
  google_read_answered: (msg, context) => {
    const answer = GOOGLE_READ_ANSWERED_SCHEMA.safeParse(msg.answer);
    if (!answer.success || answer.data.sessionId !== msg.sessionId) return;
    context.state.addGoogleReadAnswer(context.key, answer.data);
  },
  text_delta: (msg, context) => {
    // Opening the bubble stays immediate — the first token should show a
    // message starting, and every later delta needs isStreaming to be true.
    if (!context.buffer()?.isStreaming) {
      context.state.startAssistantMessage(context.key, context.frameTurnId);
    }
    if (context.frameTurnId) context.state.stampTurn(context.key, context.frameTurnId);
    context.enqueueDelta(context.key, "text", msg.text);
  },
  thinking_delta: (msg, context) => {
    if (!context.buffer()?.isStreaming) {
      context.state.startAssistantMessage(context.key, context.frameTurnId);
    }
    if (context.frameTurnId) context.state.stampTurn(context.key, context.frameTurnId);
    context.enqueueDelta(context.key, "thinking", msg.text);
  },
  tool_use_start: (msg, context) => {
    // A tool call INSIDE a subagent nests under its Agent entry, rendered
    // from the activity stream — putting it in the flat transcript would
    // interleave fan-out work with the main turn's steps.
    if (msg.parentToolUseId) return;
    context.state.startToolCall(context.key, msg.toolUseId, msg.toolName);
    // As a delta does: a tool-only reply still belongs to its turn (#4565).
    if (context.frameTurnId)
      context.state.stampToolTurn(context.key, msg.toolUseId, context.frameTurnId);
  },
  tool_input_delta: (msg, context) => {
    context.state.appendToolInput(context.key, msg.partialJson);
  },
  tool_use_complete: (msg, context) => {
    // Subagent tool calls render nested (activity stream), and the flat
    // store's name-based fallback match must never see them.
    if (msg.parentToolUseId) return;
    context.state.completeToolCall(context.key, msg.toolUseId, msg.toolName, msg.input);
  },
  tool_approval_request: (msg, context) => {
    // The host resends pending approvals after all history chunks (#1259).
    // Finish that replay before restoring its card, so the later running
    // status cannot replace it with history that has no tool entry yet.
    const buf = context.buffer();
    const closed = Boolean(
      buf?.messages.some((message) =>
        message.toolCalls.some(
          (tool) => tool.id === msg.toolUseId && tool.readOnly && tool.readOnly !== "unlisted",
        ),
      ) ||
      buf?.networkApprovals?.some(
        (item) => item.toolUseId === msg.toolUseId && item.readOnly && item.readOnly !== "unlisted",
      ),
    );
    // Keep the store's rejection of answered/ended/revoked cards intact.
    if (!closed) context.state.finishHistoryReplay(context.key, true);
    context.state.requestToolApproval(
      context.key,
      msg.toolUseId,
      msg.toolName,
      msg.input,
      msg.description,
      msg.kind,
      msg.rememberable,
      context.frameTurnId,
      msg.display,
      {
        ...(msg.sourceToolUseId ? { sourceToolUseId: msg.sourceToolUseId } : {}),
        ...(msg.revision ? { revision: msg.revision } : {}),
        ...(msg.origin ? { origin: msg.origin } : {}),
        ...(msg.network ? { network: msg.network } : {}),
      },
    );
  },
  tool_result: (msg, context) => {
    // A tool the host cut short shows the host's stop, not the runtime's
    // refusal text (#4565); the model already received that text as written.
    context.state.setToolResult(
      context.key,
      msg.toolUseId,
      msg.hostStop ? hostStopToolOutput(msg.hostStop) : msg.output,
      msg.isError,
      msg.policyChange,
      msg.hostStop,
    );
    // A subagent's step that caused a session-grant card: the grant list reads again (#5215).
    context.state.noteGoogleGrantCallResult(context.key, msg.toolUseId);
    // Once the agent receives the ask_user tool result, the exchange is
    // complete — drop any leftover ask_user UI state.
    const chat = context.buffer();
    if (
      chat?.askUser?.answers ||
      chat?.askUser?.order ||
      chat?.askUser?.formAnswers ||
      chat?.askUser?.cancelled
    ) {
      context.state.clearAskUser(context.key);
    }
  },
  // The request frame's turn is the binding the answer must carry (#910).
  ask_user_request: (msg, context) => {
    context.state.setAskUserRequest(context.key, msg.requestId, msg.questions, context.frameTurnId);
  },
  ask_user_list_request: (msg, context) => {
    const { prompt, scale, items, allowSkip, notes } = msg;
    context.state.setAskUserListRequest(
      context.key,
      msg.requestId,
      {
        prompt,
        scale,
        items,
        allowSkip,
        notes,
      },
      context.frameTurnId,
    );
  },
  ask_user_rank_request: (msg, context) => {
    const { prompt, items, cutoff } = msg;
    context.state.setAskUserRankRequest(
      context.key,
      msg.requestId,
      { prompt, items, ...(cutoff !== undefined ? { cutoff } : {}) },
      context.frameTurnId,
    );
  },
  ask_user_form_request: (msg, context) => {
    context.state.setAskUserFormRequest(
      context.key,
      msg.requestId,
      formSpecFromInput({ prompt: msg.prompt, nodes: msg.nodes }),
      context.frameTurnId,
    );
  },
  result: (msg, context) => {
    if (
      context.key !== null &&
      msg.stateRoom &&
      !["worker_state_busy", "session_too_large", "worker_state_exceeded"].includes(
        msg.failure?.errorClass ?? "",
      )
    )
      context.state.setStateRoom(context.key, msg.stateRoom);
    // The host's hard turn limit ended it (#3356): the conversation says so,
    // and its open questions say why they closed.
    const timedOut =
      msg.outcome === "cancelled" && msg.outcomeDetail === HOST_TIMEOUT_OUTCOME_DETAIL;
    // The host itself stopped it (#4565): the conversation, and the
    // questions it closed, name that instead of an unexplained end.
    const hostStop =
      msg.outcome === "cancelled" ? hostStopFromOutcomeDetail(msg.outcomeDetail) : undefined;
    // Only a result that names its turn can say why that turn's questions closed.
    context.state.endTurnQuestions(
      context.key,
      context.frameTurnId,
      timedOut
        ? "timeout"
        : hostStop !== undefined && context.frameTurnId
          ? "host_stop"
          : undefined,
    );
    if (timedOut)
      context.state.setTurnNotice(context.key, { cause: "timeout" }, context.frameTurnId);
    if (hostStop !== undefined)
      context.state.setTurnNotice(
        context.key,
        { cause: "host_stop", hostStop },
        context.frameTurnId,
      );
    // A tool the runtime never answered before it stopped shows the host's
    // account, not an empty finished card.
    if (hostStop) {
      // Every message of this turn (a diagnostic, then more text, splits
      // it), or the reply no turn owns yet. Without a turn id on the frame
      // nothing establishes which reply it ends.
      const messages = context.buffer()?.messages ?? [];
      const owned = context.frameTurnId
        ? messages.filter(
            (m) => m.role === "assistant" && (m.turnId ?? m.streamTurnId) === context.frameTurnId,
          )
        : [];
      const fallback =
        owned.length || !context.frameTurnId
          ? -1
          : unownedReplyIndex(messages, context.frameTurnId);
      const replies = owned.length ? owned : fallback === -1 ? [] : [messages[fallback]!];
      for (const tool of replies.flatMap((m) => m.toolCalls)) {
        if (tool.output === undefined && tool.status !== "denied")
          context.state.setToolResult(
            context.key,
            tool.id,
            hostStopToolOutput(hostStop),
            true,
            undefined,
            hostStop,
          );
      }
    }
    context.state.finishAssistantMessage(context.key);
    // An absent outcome is the legacy wire, where `isError` alone decides.
    const failed = msg.outcome === "error" || (msg.outcome === undefined && msg.isError);
    if (failed) {
      // The terminal frame's failure is the fullest account, so it replaces
      // whatever a diagnostic `error` frame recorded first; without one, a
      // failure already shown stands.
      context.state.failAssistantMessage(
        context.key,
        msg.failure ?? unreportedFailure(msg.outcomeDetail),
        context.frameTurnId,
        msg.failure !== undefined,
      );
    }
    if (failed) context.state.setRetryHandle(context.key, msg.retryOfTurnId);
    context.resyncIfNeeded(msg.sessionId);
  },
  // Receipts are connection-wide: they never reach a session's demux.
  retry_receipt: (msg, context) => context.retryReceipt(msg),
  ask_answer_receipt: (msg, context) => context.answerReceipt(msg),
  message_blocks: (msg, context) => {
    // Arrives after `result`, for the turn's own assistant message. An
    // answer never waits on it: the markdown is already on screen, and this
    // only says which spans to draw as blocks (D42). Targeted by the turn
    // the frame belongs to: a queued follow-up may already have opened a
    // newer assistant message by the time the pass returns.
    context.state.setMessageBlocks(context.key, msg.blocks, context.frameTurnId);
  },
  message_links: (msg, context) => {
    // The host saved the turn's answer linking promoted copies (#1698); the
    // streamed text still links turn temp. Any time around the result.
    context.state.rewriteMessageLinks(context.key, msg.links, context.frameTurnId);
  },
  usage: (msg, context) => {
    if (!msg.budget) return;
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const current =
      buffer?.journals?.[msg.turnId] ??
      buffer?.messages.findLast(
        (message) => (message.turnId ?? message.streamTurnId) === msg.turnId,
      )?.journal;
    if (current?.budget && current.budget.observedAt > msg.observedAt) return;
    context.state.setTurnJournal(context.key, msg.turnId, {
      ...(current ?? {
        state: "unrecorded",
        changedFiles: null,
        steeringFiles: null,
        costUsd: null,
        costIsEstimate: null,
        profile: null,
        actor: null,
        model: null,
        policyHash: null,
        sharedAttribution: false,
        observedAt: null,
      }),
      budget: msg.budget,
    });
  },
  turn_journal: (msg, context) => {
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const current =
      buffer?.journals?.[msg.turnId] ??
      buffer?.messages.findLast(
        (message) => (message.turnId ?? message.streamTurnId) === msg.turnId,
      )?.journal;
    const budget =
      current?.budget &&
      (!msg.journal.budget || current.budget.observedAt > msg.journal.budget.observedAt)
        ? current.budget
        : msg.journal.budget;
    context.state.setTurnJournal(context.key, msg.turnId, {
      ...msg.journal,
      ...(budget ? { budget } : {}),
    });
  },
  local_exchange_result: (msg, context) => {
    context.state.markLocalExchange(msg.exchangeId, msg.saved ? "saved" : "unsaved", msg.reason);
  },
  session_history: (msg, context) => {
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const converted = msg.messages.map(convertHistoryMessage).map((message) => {
      if (!message.turnId) return message;
      const old =
        buffer?.journals?.[message.turnId] ??
        buffer?.messages.findLast(
          (prior) => (prior.turnId ?? prior.streamTurnId) === message.turnId,
        )?.journal;
      if (
        !old?.budget ||
        (message.journal?.budget && message.journal.budget.observedAt >= old.budget.observedAt)
      )
        return message;
      return {
        ...message,
        journal: {
          ...(message.journal ?? {
            state: "unrecorded" as const,
            changedFiles: null,
            steeringFiles: null,
            costUsd: null,
            costIsEstimate: null,
            profile: null,
            actor: null,
            model: null,
            policyHash: null,
            sharedAttribution: false,
            observedAt: null,
          }),
          budget: old.budget,
        },
      };
    });
    if (msg.append) {
      context.state.appendMessages(context.key, converted);
    } else {
      // First (replacing) chunk = fresh authoritative transcript. Cancel any
      // pending reconnect resync so we don't redundantly re-fetch it, and
      // mark this session cold-resumed so idle-status handling doesn't loop.
      context.state.setMessages(context.key, converted);
      if (context.key !== null) context.state.setStateRoom(context.key, msg.stateRoom, true);
      context.markHistoryReplaced(context.key);
    }
    if (context.key !== null) context.state.noteHistoryLoaded(context.key);
  },
  status: (msg, context) => {
    // Both a resume and the host's connect snapshot send their scoped status
    // after all history chunks. A queued request is not that answer.
    if (context.frameSessionId && msg.status !== "queued") {
      context.state.finishHistoryReplay(
        context.key,
        msg.status !== "idle" && msg.status !== "cancelled",
      );
    }
    // A model call the runtime is retrying: the turn is alive, and says why
    // it is waiting (#575). Any other progress means the retry is behind it.
    if (msg.status === "thinking" || msg.status === "tool_executing") {
      context.state.setRetry(context.key, msg.retry ?? null);
    }
    // Only finish streaming if this buffer actually started it
    if ((msg.status === "idle" || msg.status === "cancelled") && context.buffer()?.isStreaming) {
      context.state.finishAssistantMessage(context.key);
    }
    // A session that finished while we were offline never delivers its
    // `result` — the idle status on reconnect is the cue to resync. Keyed to
    // THIS frame's session: a background session settling must not consume
    // (or trigger) the active session's pending resync.
    if (msg.status === "idle" || msg.status === "cancelled") {
      context.state.endTurnQuestions(context.key, context.frameTurnId);
      const current = context.stores.chat.getState();
      context.resyncIfNeeded(context.frameSessionId ?? current.activeSessionId);
      // The selected session's history is still unconfirmed (#1328): the
      // host is idle, so no snapshot is coming. Only the active session's
      // own (or an unscoped legacy) idle counts.
      if (!context.frameSessionId || context.frameSessionId === current.activeSessionId) {
        context.restoreIfNeeded(context.frameSessionId ?? null);
      }
    }
  },
} satisfies ServerMessageHandlerMap<ChatFrame>;
