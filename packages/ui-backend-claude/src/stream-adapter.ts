import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describeRetry, textOfParts, usageTokenCount } from "@schlessera/brain-ui-sdk/server";
import type {
  BackendActivityEvent,
  ServerMessage,
  TurnFailure,
  TurnRetry,
} from "@schlessera/brain-ui-sdk/server";
import { subscriptionAuthAction } from "@schlessera/brain-ui-sdk/server";
import { usageLimitText } from "./usage-limit.js";
import { hostRefusal } from "./host-refusal.js";
import { AUTH_ERROR_CLASSES } from "./subscription.js";
import { usageFromResult, CompletedResponseUsage } from "./usage.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseToolProgress(msg: unknown): { toolName: string; elapsedSeconds?: number } | null {
  if (!isRecord(msg) || msg.type !== "tool_progress") return null;
  if (typeof msg.tool_name !== "string" || msg.tool_name.trim().length === 0) return null;
  const elapsed =
    typeof msg.elapsed_time_seconds === "number" &&
    Number.isFinite(msg.elapsed_time_seconds) &&
    msg.elapsed_time_seconds >= 0
      ? msg.elapsed_time_seconds
      : undefined;
  return { toolName: msg.tool_name, ...(elapsed !== undefined ? { elapsedSeconds: elapsed } : {}) };
}

/**
 * Stateful adapter that converts Claude SDK streaming messages to our
 * WebSocket protocol messages, and reports activity enrichment (subagent
 * lifecycle, usage, transcript excerpts) through the optional side channel.
 *
 * Must be instantiated per-turn because it tracks state across streaming
 * events (e.g., which tool_use block is currently streaming).
 *
 * Subagent handling: messages produced inside a subagent carry
 * `parent_tool_use_id` (the Agent call that spawned it). Their TOOL activity
 * becomes normal tool frames tagged with `parentToolUseId` so clients nest
 * them; their TEXT (forwarded when `forwardSubagentText` is on) never becomes
 * chat `text_delta` frames — it goes to the activity side channel only, so a
 * chatty fan-out cannot flood the main transcript. Subagent partial stream
 * events are suppressed entirely.
 */
export class StreamAdapter {
  /** ID of the top-level tool_use block currently being streamed */
  private currentToolUseId: string = "";
  /**
   * The top-level API error the runtime reported as an assistant message
   * (#575). It carries the class; the turn's `result` carries the status and
   * decides whether the turn failed.
   */
  private apiError: TurnFailure | null = null;
  private usageLimitStop = false;
  private retryAttempts = 0;
  private resetsAt: number | undefined;
  private readonly completedUsage = new CompletedResponseUsage();
  private firstMainRequest = false;

  constructor(
    private readonly onActivity?: (event: BackendActivityEvent) => void,
    private readonly options: StreamAdapterOptions = {},
  ) {}

  private report(event: BackendActivityEvent) {
    try {
      this.onActivity?.(event);
    } catch {
      // Observability must not break the observed turn.
    }
  }

  /**
   * Process an SDK message and return zero or more ServerMessages.
   */
  adapt(msg: SDKMessage): ServerMessage[] {
    const messages: ServerMessage[] = [];
    const parentToolUseId =
      (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? undefined;

    switch (msg.type) {
      case "stream_event": {
        // Partial streaming for subagent output is suppressed: the chat
        // surface streams the MAIN transcript only; subagent content arrives
        // at block granularity via the activity channel.
        const event = msg.event;
        if (
          !this.options.autonomousUsage &&
          !this.options.freshRuntimeUsage &&
          !parentToolUseId &&
          !this.firstMainRequest &&
          event.type === "message_start"
        ) {
          this.firstMainRequest = true;
          const u = event.message.usage;
          const token = usageTokenCount;
          // Runtime title requests are not root stream events. Model equality
          // cannot establish provenance; child channels are excluded above.
          this.report({
            kind: "first_request_cache",
            usage: {
              inputTokens: token(u.input_tokens),
              cacheReadTokens: token(u.cache_read_input_tokens),
              cacheCreationTokens: token(u.cache_creation_input_tokens),
              source: "claude_root_stream",
              coverage: "provider_reported",
            },
          });
        }

        if (this.options.autonomousUsage) {
          // Queue accounting keeps its existing root-only checkpoint semantics.
          if (!parentToolUseId) {
            const receipt = this.completedUsage.observe(event);
            if (receipt) this.report({ kind: "autonomous_usage", ...receipt });
          }
        } else {
          // Child inference is counted once in the turn's cumulative receipt;
          // its text still never enters the main chat stream.
          const receipt = this.completedUsage.observe(event, parentToolUseId ?? "root");
          if (event.type === "message_stop" && receipt) {
            this.report({ kind: "usage", ...receipt });
            if (!this.options.freshRuntimeUsage)
              this.report({ kind: "claude_session_usage", completed: receipt.usage });
          }
        }
        if (parentToolUseId) break;

        if (event.type === "content_block_start") {
          const block = event.content_block;
          if (block.type === "tool_use") {
            this.currentToolUseId = block.id;
            messages.push({
              type: "tool_use_start",
              toolUseId: block.id,
              toolName: block.name,
            });
          } else if (block.type === "thinking") {
            // Thinking block started - deltas will follow
          } else if (block.type === "text") {
            // Text block started - deltas will follow
          }
        } else if (event.type === "content_block_delta") {
          const delta = event.delta;
          if (delta.type === "text_delta") {
            messages.push({ type: "text_delta", text: delta.text });
          } else if (delta.type === "thinking_delta") {
            messages.push({ type: "thinking_delta", text: delta.thinking });
          } else if (delta.type === "input_json_delta") {
            messages.push({
              type: "tool_input_delta",
              toolUseId: this.currentToolUseId,
              partialJson: delta.partial_json,
            });
          }
        } else if (event.type === "content_block_stop") {
          // Reset tool tracking when a block finishes
          // (next block_start will set a new ID if needed)
        }
        break;
      }

      case "assistant": {
        // An account the runtime could not use: its own failure class, so the
        // host can tell an operator to log in again (#211). The frame the
        // client sees for it is #191's. Only the top-level turn's: a subagent
        // that failed is the parent's to handle, and a parent that completes
        // anyway did not fail.
        const limitText = !parentToolUseId
          ? usageLimitText(msg.message, msg.message.content)
          : null;
        if (limitText) {
          this.usageLimitStop = true;
          this.apiError = this.failure(
            FIRST_PARTY_FAILURE_CLASSES.rate_limit,
            limitText,
            undefined,
          );
        } else if (!parentToolUseId && msg.error) {
          const text = textOfParts(msg.message.content, "").trim();
          if (!hostRefusal(text, statusFromText(text)) && AUTH_ERROR_CLASSES.has(msg.error)) {
            this.report({
              kind: "auth_failure",
              errorClass: msg.error,
              ...(text ? { message: text } : {}),
            });
          }
          // The runtime's API-error message: its text arrives here and never
          // as deltas, so it is kept for the terminal frame rather than
          // streamed as if the model had said it (#575).
          this.apiError = this.failure(msg.error, text || msg.error, statusFromText(text));
        }
        for (const block of msg.message.content) {
          if (block.type === "tool_use") {
            if (parentToolUseId) {
              // Subagent tool call: no partial streaming happened, so the
              // start frame (with linkage) and the complete frame land
              // together. Clients nest by parentToolUseId — the complete
              // carries it too, so an untagged same-name match can never
              // hijack a main-turn streaming tool entry.
              messages.push({
                type: "tool_use_start",
                toolUseId: block.id,
                toolName: block.name,
                parentToolUseId,
              });
            }
            messages.push({
              type: "tool_use_complete",
              toolUseId: block.id,
              toolName: block.name,
              input: block.input as Record<string, unknown>,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
          } else if (block.type === "text" && parentToolUseId && block.text) {
            this.report({
              kind: "subagent_transcript",
              toolUseId: parentToolUseId,
              role: "assistant",
              text: block.text,
            });
          }
        }
        if (!parentToolUseId) {
          messages.push({ type: "status", status: "thinking" });
        }
        break;
      }

      case "user": {
        // User messages in the SDK stream contain tool_result blocks
        // (the output of tools that were executed)
        const rawMessage = (msg as { message?: { content?: unknown } }).message;
        const content = rawMessage?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!isRecord(block)) continue;
            if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
              const output =
                typeof block.content === "string"
                  ? block.content
                  : Array.isArray(block.content)
                    ? textOfParts(block.content, "\n")
                    : String(block.content ?? "");

              messages.push({
                type: "tool_result",
                toolUseId: block.tool_use_id,
                output,
                isError: block.is_error === true,
              });
            } else if (
              block.type === "text" &&
              parentToolUseId &&
              typeof block.text === "string" &&
              block.text
            ) {
              this.report({
                kind: "subagent_transcript",
                toolUseId: parentToolUseId,
                role: "user",
                text: block.text,
              });
            }
          }
        }
        break;
      }

      case "result": {
        if (msg.subtype === "error_max_budget_usd") this.report({ kind: "budget_backstop" });
        // Status BEFORE result: `result` is the turn's terminal frame and
        // must be the last thing a consumer sees for the turn.
        messages.push({ type: "status", status: "idle" });
        // SDK 0.3.293 / CLI 2.1.293 loopback measurement (#2025): result
        // cost and modelUsage include earlier resumed turns; raw `usage`
        // stays per-query. Completed responses include this host turn's root
        // and child calls once, including continuations in the same process.
        const cumulative = usageFromResult(msg);
        const wholeFreshRuntime = this.options.autonomousUsage || this.options.freshRuntimeUsage;
        const usage = wholeFreshRuntime ? cumulative : this.completedUsage.snapshot();
        const costUsd = wholeFreshRuntime ? msg.total_cost_usd : undefined;
        if (!wholeFreshRuntime)
          this.report({
            kind: "claude_session_usage",
            completed: usage,
            cumulative,
            reportedCostUsd: msg.total_cost_usd,
          });
        if (msg.subtype === "success" && !msg.is_error && !this.usageLimitStop) {
          messages.push({
            type: "result",
            sessionId: msg.session_id,
            outcome: "success",
            ...(costUsd !== undefined ? { costUsd } : {}),
            durationMs: msg.duration_ms,
            numTurns: msg.num_turns,
            isError: false,
            ...(usage ? { usage } : {}),
          });
        } else {
          // `success` with `is_error` is how the runtime ends a turn on an
          // API error: the error text is the `result`, the status rides
          // beside it (#191). A synthetic usage-limit stop also fails even
          // when the runtime leaves is_error false (#2032).
          // An error subtype carries a failure only when
          // the runtime reported an API error first.
          const failure =
            msg.subtype === "success"
              ? this.resultFailure(msg.result, msg.api_error_status)
              : this.pendingFailure();
          messages.push({
            type: "result",
            sessionId: msg.session_id,
            outcome: "error",
            durationMs: msg.duration_ms ?? 0,
            numTurns: msg.num_turns ?? 0,
            isError: true,
            outcomeDetail: msg.subtype === "success" ? "api_error" : errorDetail(msg.subtype),
            ...(failure ? { failure } : {}),
            // Real accounting is available on error results too — a failed
            // turn still spent tokens, and hiding that would under-report.
            // Absent stays absent: 0 would claim "free".
            ...(typeof costUsd === "number" ? { costUsd } : {}),
            ...(usage ? { usage } : {}),
          });
        }
        break;
      }

      case "system": {
        if (msg.subtype === "init") {
          if (!parentToolUseId && msg.model)
            this.report({ kind: "main_model", model: msg.model, sessionId: msg.session_id });
          if (!this.options.autonomousUsage && !this.options.freshRuntimeUsage)
            this.report({ kind: "claude_session_usage" });
          messages.push({
            type: "status",
            status: "thinking",
            detail: "Session initialized",
          });
        } else if (msg.subtype === "api_retry") {
          if (!parentToolUseId) this.retryAttempts++;
          // A failed call the runtime is backing off from: without this, a
          // turn waiting out a rate limit looks exactly like a hung one.
          const retry: TurnRetry = {
            attempt: msg.attempt,
            maxAttempts: msg.max_retries,
            delayMs: msg.retry_delay_ms,
            errorClass: msg.error,
            ...(typeof msg.error_status === "number" ? { status: msg.error_status } : {}),
          };
          messages.push({
            type: "status",
            status: "thinking",
            detail: describeRetry(retry),
            retry,
          });
        } else if (msg.subtype === "task_started" && msg.tool_use_id) {
          // Remember task->tool linkage for updates that only carry task_id.
          if (msg.task_id) this.taskTools.set(msg.task_id, msg.tool_use_id);
          this.report({
            kind: "subagent_started",
            toolUseId: msg.tool_use_id,
            taskId: msg.task_id,
            subagentType: msg.subagent_type,
            description: msg.description,
            depth: msg.spawn_depth,
          });
        } else if (msg.subtype === "task_updated" && msg.task_id) {
          const status = msg.patch?.status;
          const toolUseId = this.taskTools.get(msg.task_id);
          if (toolUseId && isSubagentStatus(status)) {
            this.report({ kind: "subagent_status", toolUseId, status });
          }
        } else if (
          (msg.subtype === "task_progress" || msg.subtype === "task_notification") &&
          (msg.tool_use_id || msg.task_id)
        ) {
          const toolUseId = msg.tool_use_id ?? this.taskTools.get(msg.task_id);
          if (toolUseId) {
            this.report({
              kind: "subagent_status",
              toolUseId,
              status:
                msg.subtype === "task_notification" && msg.status === "completed"
                  ? "completed"
                  : "running",
              usage: msg.usage
                ? {
                    totalTokens: msg.usage.total_tokens,
                    toolUses: msg.usage.tool_uses,
                    durationMs: msg.usage.duration_ms,
                  }
                : undefined,
              summary: msg.summary,
            });
          }
        }
        break;
      }

      case "rate_limit_event": {
        // Claude Code 2.1.283 compares this value * 1000 with Date.now():
        // the runtime reports seconds; the wire's timestamp is milliseconds.
        if (!parentToolUseId && msg.rate_limit_info.status === "rejected") {
          const seconds = msg.rate_limit_info.resetsAt;
          this.resetsAt =
            typeof seconds === "number" &&
            Number.isSafeInteger(seconds) &&
            seconds >= 0 &&
            Number.isSafeInteger(seconds * 1000)
              ? seconds * 1000
              : undefined;
        }
        break;
      }

      default: {
        const progress = parseToolProgress(msg);
        if (progress && !parentToolUseId) {
          messages.push({
            type: "status",
            status: "tool_executing",
            detail:
              progress.elapsedSeconds !== undefined
                ? `${progress.toolName}... (${Math.round(progress.elapsedSeconds)}s)`
                : `${progress.toolName}...`,
          });
        }
        break;
      }
    }

    return messages;
  }

  /** task_id -> spawning Agent tool_use_id, learned from task_started. */
  private taskTools = new Map<string, string>();

  /**
   * The API error the runtime reported before its stream ended, for a turn
   * whose terminal frame the runner has to build itself (no `result` came).
   */
  pendingFailure(): TurnFailure | null {
    return this.apiError ? this.observedFailure(this.apiError) : null;
  }

  /**
   * The failure a `success` result with `is_error` reports: the class from
   * the API-error message that preceded it, when one did; the status from
   * the result, which is the only place the runtime states it.
   */
  private resultFailure(
    text: string | undefined,
    apiStatus: number | null | undefined,
  ): TurnFailure {
    const status = typeof apiStatus === "number" ? apiStatus : this.apiError?.status;
    const message = this.apiError?.message ?? (text?.trim() || "The model call failed.");
    return this.observedFailure(
      this.failure(
        this.apiError?.errorClass ?? FIRST_PARTY_FAILURE_CLASSES.unknown,
        message,
        status,
      ),
    );
  }

  private observedFailure(failure: TurnFailure): TurnFailure {
    return {
      ...failure,
      ...(this.retryAttempts > 0 ? { attempts: this.retryAttempts } : {}),
      ...(this.resetsAt !== undefined ? { resetsAt: this.resetsAt } : {}),
    };
  }

  private failure(errorClass: string, message: string, status: number | undefined): TurnFailure {
    const refused = hostRefusal(message, status, this.options.hostRefusalReason?.());
    if (refused) return refused;
    return {
      errorClass,
      ...(status !== undefined ? { status } : {}),
      message,
      // Only a subscription turn's auth failure gets the #254 instruction: a
      // profile billing its own key failed on that key, not the subscription.
      ...(this.options.subscriptionAuth && AUTH_ERROR_CLASSES.has(errorClass)
        ? { authAction: subscriptionAuthAction(errorClass) }
        : {}),
    };
  }
}

export interface StreamAdapterOptions {
  /** Host-only denial cause; never added to provider history. */
  hostRefusalReason?: () => string | undefined;
  /** A fresh nonpersistent helper has no resumed history in its terminal totals. */
  freshRuntimeUsage?: boolean;
  /** Restricted autonomous accounting; no additional client frames. */
  autonomousUsage?: boolean;
  /**
   * The turn runs on the Claude subscription, so an auth failure carries the
   * subscription's `authAction` (#254).
   */
  subscriptionAuth?: boolean;
}

/**
 * The HTTP status an API-error text states, as the runtime words it: "API
 * Error: 400 …". Nothing else is read as a status.
 */
export function statusFromText(text: string): number | undefined {
  const match = /\bAPI Error: ([1-5]\d\d)\b/.exec(text);
  return match ? Number(match[1]) : undefined;
}

function isSubagentStatus(
  status: unknown,
): status is "running" | "completed" | "failed" | "killed" | "paused" {
  return (
    status === "running" ||
    status === "completed" ||
    status === "failed" ||
    status === "killed" ||
    status === "paused"
  );
}

/** Map an SDK error subtype to the advisory `outcomeDetail` wire field. */
function errorDetail(subtype: string): string {
  switch (subtype) {
    case "error_max_turns":
      return "max_turns";
    case "error_max_budget_usd":
      return "max_budget";
    case "error_max_structured_output_retries":
      return "structured_output_retries";
    default:
      return "execution";
  }
}
