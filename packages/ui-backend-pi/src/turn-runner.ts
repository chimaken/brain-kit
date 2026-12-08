import { promptPrefixFingerprint } from "@schlessera/brain-ui-sdk/server";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  ChatImageAttachment,
  ServerMessage,
  StartTurnRequest,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/server";
import {
  assertTurnPosture,
  autonomousYieldLatch,
  BackendRequestError,
  FastOutputUnavailableError,
  usageTokenCount,
} from "@schlessera/brain-ui-sdk/server";
import { WorkerResourceLimitError } from "@schlessera/brain-host-runtime/internal";
import type { SessionRetirement } from "@schlessera/brain-host-runtime/internal";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import { resolveThinkingLevel } from "@schlessera/brain-ui-sdk/server";
import type { CreatePiBackendOptions } from "./backend-options.js";
import { configuredProfiles, resolveModelSpec } from "./profiles.js";

import { mapPiEvent } from "./event-adapter.js";
import type { SessionPool } from "./session-pool.js";
import {
  createTurnFailureTracker,
  failureFromPiError,
  type TurnFailureTracker,
} from "./turn-failure.js";
import {
  createUsageAccumulator,
  snapshotCost,
  turnCost,
  type TurnUsageAccumulator,
} from "./usage.js";

import { PiInputSafetyUnavailableError, SessionTooLargeError } from "./worker-protocol.js";

const BACKEND_ID = "pi";

export function createPiTurnRunner(
  pool: SessionPool,
  options: CreatePiBackendOptions,
  retirement?: Pick<SessionRetirement, "hold">,
): (req: StartTurnRequest) => Promise<void> {
  // Explicit chat deletion (#3229): a retired chat refuses resume as an unknown
  // one, and a removal waits until this turn's last native write has landed.
  return async function startTurn(req: StartTurnRequest): Promise<void> {
    const holds: Array<() => void> = [];
    if (req.sessionId !== undefined && retirement) holds.push(retirement.hold(req.sessionId));
    try {
      await runTurn(req, (sessionId) => {
        if (retirement && sessionId !== req.sessionId) holds.push(retirement.hold(sessionId));
      });
    } finally {
      for (const release of holds.splice(0)) release();
    }
  };

  async function runTurn(
    req: StartTurnRequest,
    holdSession: (sessionId: string) => void,
  ): Promise<void> {
    const startedAt = Date.now();
    // pi has none of the runtime shortcuts the pairing guards against, but the
    // declaration is refused here too so it means the same on both backends.
    assertTurnPosture(req, !options.sessionFactory, !options.sessionFactory);
    // pi declares no voice tool posture. Running a voice turn on its ordinary
    // allowlist would be the silent widening the posture exists to prevent.
    if (req.posture === "voice") {
      throw new BackendRequestError(
        "The pi backend declares no voice tool posture; a voice turn cannot run on it.",
      );
    }
    // pi has no fast output mode (#4310); a fast session never runs at standard speed.
    if (req.outputSpeed === "fast")
      throw new FastOutputUnavailableError("the pi backend has no fast output mode");
    // acquire() claims the session (per-session busy) and validates caller
    // input. Caller errors reject before frames; a session size refusal uses
    // the same classified terminal failure as an overflow during the turn.
    let acquired: Awaited<ReturnType<SessionPool["acquire"]>>;
    try {
      acquired = await pool.acquire(req);
    } catch (error) {
      // Only explicit detector loss requests the host loss notice. Busy,
      // caller and cancellation refusals preserve their existing outcomes.
      // Startup carries this signal one-way: its worker cannot await an RPC
      // answer while the input loop is awaiting initialization.
      if (!options.sessionFactory && error instanceof PiInputSafetyUnavailableError)
        await req.bridge.inputSafety?.unavailable?.();
      refuseAcquisition(req, startedAt, error);
      return;
    }
    const { entry, isNew } = acquired;
    // Only a successfully initialized worker can acknowledge this epoch.
    try {
      if (!options.sessionFactory) await req.bridge.inputSafety?.ready("pi", 1);
    } catch (error) {
      try {
        await entry.session.abort();
      } finally {
        pool.finish(entry);
      }
      throw error;
    }
    const { session, turnContext } = entry;
    const sessionId = session.sessionId;
    try {
      holdSession(sessionId);
    } catch (error) {
      pool.finish(entry);
      throw error;
    }
    // Scope every frame this turn emits to its session so a multiplexed client
    // can demux concurrent sessions. Follow-up frames flow through this same
    // emit (the subscription below stays live for the whole turn).
    const emit = (msg: ServerMessage) =>
      req.bridge.emit(
        scopeFrame(
          msg.type === "result" &&
            session.stateRoom &&
            !["worker_state_busy", "session_too_large", "worker_state_exceeded"].includes(
              msg.failure?.errorClass ?? "",
            )
            ? { ...msg, stateRoom: session.stateRoom }
            : msg,
          sessionId,
        ),
      );

    // Bind this session's tool plumbing to the current turn's bridge/signal.
    turnContext.posture = req.posture;
    turnContext.maintenance = options.maintenance;
    turnContext.commandPolicy = req.autonomous ? undefined : req.workerSandbox?.commandPolicy;
    turnContext.bridge = req.bridge;
    const toolController = new AbortController();
    if (req.signal.aborted) toolController.abort();
    turnContext.signal = toolController.signal;
    const pendingMutations = new Set<Promise<unknown>>();
    turnContext.pendingMutations = pendingMutations;
    turnContext.enforceAllowedTools = req.enforceAllowedTools === true;
    turnContext.noGrantSurface = req.noGrantSurface === true;
    turnContext.turnId = req.turnId;
    turnContext.autonomous = req.autonomous
      ? {
          ...req.autonomous,
          onYield: req.autonomous.onYield
            ? autonomousYieldLatch({
                onYield: req.autonomous.onYield,
                aborted: () => req.signal.aborted,
                emit,
                abort: () => {
                  cancelled = true;
                  toolController.abort();
                  void session.abort().catch(() => {});
                },
              })
            : undefined,
        }
      : undefined;
    // Everything from here on runs inside the try: a throw from subscribe() or
    // the first emit() would otherwise leave entry.running stuck true, bricking
    // this session id (later turns reject busy and eviction skips it).
    let unsubscribe: () => void = () => {};
    // Latch cancellation when it happens. A post-hoc signal.aborted check would
    // mislabel a completed turn aborted afterward and discard a paid answer.
    let cancelled = req.signal.aborted;
    const onAbort = () => {
      cancelled = true;
      toolController.abort();
      // The awaited prompt/abort path owns any teardown refusal.
      void session.abort().catch(() => {});
    };
    const costBefore = snapshotCost(session);
    const usage = createUsageAccumulator();
    const completedUsage = createUsageAccumulator();
    const failures = createTurnFailureTracker();
    let failed = false;
    let thrown: TurnFailure | null = null;

    try {
      // Always reset from the current profile, even for an in-memory resume.
      // Pre-resolve downward: pi's own unsupported-level clamp can raise effort.
      const profile =
        req.profileId || !session.model
          ? resolveModelSpec(options, req.profileId)
          : configuredProfiles(options)?.find(
              (candidate) =>
                candidate.model === session.model?.id &&
                candidate.vendor === session.model?.provider,
            );
      const defaultLevel = profile?.thinkingLevel ?? "medium";
      const levels = session.getAvailableThinkingLevels?.();
      const effort = levels
        ? resolveThinkingLevel(req.thinkingLevel ?? defaultLevel, levels)
        : undefined;
      if (effort !== undefined) session.setThinkingLevel?.(effort, { persist: false });
      if (!req.signal.aborted) {
        req.signal.addEventListener("abort", onAbort, { once: true });
      }
      unsubscribe = session.subscribe(
        makeEventHandler(emit, usage, failures, observeAssistantAnswers(req, completedUsage)),
      );
      // Runtime session identity is authoritative, including resumed sessions.
      if (!req.autonomous && session.model?.id) {
        try {
          req.bridge.activity?.({ kind: "main_model", model: session.model.id, sessionId });
        } catch {
          /* Observability must not fail the observed turn. */
        }
      }
      // session_info must precede any content frames for a new session.
      if (req.autonomous) {
        try {
          req.bridge.activity?.({
            kind: "autonomous_identity",
            runtimeSessionId: sessionId,
            backendId: BACKEND_ID,
            ...(req.profileId ? { profileId: req.profileId } : {}),
          });
        } catch {
          /* Observability must not fail the observed turn. */
        }
      } else
        emit({
          type: "session_info",
          sessionId,
          isNew,
          backendId: BACKEND_ID,
          ...(req.profileId ? { providerId: req.profileId } : {}),
          ...(req.thinkingLevel !== undefined
            ? {
                thinkingLevel: req.thinkingLevel,
                ...(session.thinkingLevel !== undefined
                  ? { effectiveThinkingLevel: session.thinkingLevel }
                  : {}),
              }
            : {}),
        });
      // An already-aborted signal never fires "abort", and aborting a session
      // that has not been prompted does not cancel a LATER prompt — so never
      // start one. Prompting anyway would hang until the model finished,
      // leaking the concurrency slot for the whole turn.
      if (!req.signal.aborted) {
        const images = toImages(req);
        emit({ type: "status", status: "thinking" });

        if (!req.autonomous && !session.reportsPromptPrefix) {
          try {
            req.bridge.activity?.({
              kind: "prompt_prefix",
              resumed: !isNew,
              prefix: promptPrefixFingerprint({
                tools: session.agent?.state.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                })),
                system: session.systemPrompt,
                model: session.model?.id,
                thinking: session.thinkingLevel,
                gitStatusIncluded: null,
              }),
            });
          } catch {
            /* Observability must not fail the observed turn. */
          }
        }
        await session.prompt(req.prompt, images.length > 0 ? { images } : undefined);
      } else {
        await session.abort();
      }
    } catch (err) {
      // Runtime failure (no model/auth, provider unreachable) → diagnostic
      // error frame, then a terminal result with outcome "error". The promise
      // RESOLVES. A host abort also surfaces as a throw — that is cancellation,
      // not an error; the abort path below owns it.
      failed = true;
      if (!cancelled) {
        emit({ type: "error", code: "agent_error", message: errorMessage(err) });
        // A worker a host limit ended keeps that class and the limit's name (#1660).
        thrown =
          err instanceof SessionTooLargeError || err instanceof WorkerResourceLimitError
            ? { errorClass: err.errorClass, message: err.message }
            : failureFromPiError(errorMessage(err));
      }
    } finally {
      // An SDK abort can finish prompt() before a subprocess/tool body exits.
      // Retain session/lock ownership until our actual mutation bodies drain.
      toolController.abort();
      await Promise.allSettled([...pendingMutations]);
      unsubscribe();
      req.signal.removeEventListener("abort", onAbort);
      turnContext.posture = undefined;
      turnContext.maintenance = undefined;
      turnContext.commandPolicy = undefined;
      turnContext.bridge = null;
      turnContext.signal = null;
      turnContext.autonomous = undefined;
      turnContext.pendingMutations = undefined;
      turnContext.enforceAllowedTools = false;
      turnContext.noGrantSurface = false;
      turnContext.turnId = undefined;
      // Now that this session is idle, drop cold sessions above the cap.
      pool.finish(entry);
    }

    emitTurnTerminal(emit, {
      sessionId,
      startedAt,
      cancelled,
      failed,
      thrown,
      failures,
      usage,
      costBefore,
      session,
    });
  }
}

/**
 * Settles a failed acquisition: a cancellation or a classified size or
 * turn-temp refusal emits its terminal frame; anything else is rethrown.
 */
function refuseAcquisition(req: StartTurnRequest, startedAt: number, error: unknown): void {
  // Acquisition now observes cancellation while preparing native inputs.
  // Keep the existing terminal contract when no session was acquired.
  if (
    req.signal.aborted &&
    (error === req.signal.reason || (error instanceof DOMException && error.name === "AbortError"))
  ) {
    if (req.sessionId)
      req.bridge.emit({
        type: "result",
        sessionId: req.sessionId,
        outcome: "cancelled",
        isError: false,
        durationMs: Date.now() - startedAt,
        numTurns: 0,
      });
    else
      req.bridge.emit({
        type: "error",
        code: "agent_error",
        message: "The turn was cancelled before a session was acquired.",
      });
    return;
  }
  // A busy turn-temp budget (#1703) refuses the same way, with Retry.
  // By class: the process ledger may come from another copy of the SDK.
  const busy =
    (error as { errorClass?: unknown } | null)?.errorClass ===
    FIRST_PARTY_FAILURE_CLASSES.worker_state_busy;
  if (!(error instanceof SessionTooLargeError || busy)) throw error;
  const failure = {
    errorClass: (error as { errorClass: string }).errorClass,
    message: (error as Error).message,
  };
  if (req.sessionId) {
    req.bridge.emit({
      type: "result",
      sessionId: req.sessionId,
      outcome: "error",
      isError: true,
      durationMs: Date.now() - startedAt,
      numTurns: 0,
      failure,
    });
  } else req.bridge.emit({ type: "error", code: "agent_error", message: failure.message, failure });
}

/**
 * Observes each assistant answer: the first completed main request reports
 * its cache usage once, and completed answers accumulate the usage receipt.
 */
function observeAssistantAnswers(
  req: StartTurnRequest,
  completedUsage: TurnUsageAccumulator,
): (event: AgentSessionEvent) => void {
  let firstMainRequest = false;
  return (event) => {
    if (event.type !== "message_start" && event.type !== "message_end") return;
    const message = event.message;
    if (message.role !== "assistant") return;
    const completed =
      event.type === "message_end" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error";

    if (completed && !req.autonomous && !firstMainRequest) {
      firstMainRequest = true;
      const token = usageTokenCount;
      try {
        req.bridge.activity?.({
          kind: "first_request_cache",
          usage: {
            inputTokens: token(message.usage?.input),
            cacheReadTokens: token(message.usage?.cacheRead),
            cacheCreationTokens: token(message.usage?.cacheWrite),
            source: "pi_main_message",
            coverage: "runtime_normalized",
          },
        });
      } catch {
        /* Observability must not fail the observed turn. */
      }
    }
    if (completed) completedUsage.observe(event);
    const receipt = completedUsage.toWire();
    if (receipt) {
      if (!req.autonomous && !completed) return;
      try {
        req.bridge.activity?.({
          kind: req.autonomous?.containment === "restricted" ? "autonomous_usage" : "usage",
          usage: receipt,
          atToolBoundary: completed && message.stopReason === "toolUse",
        });
      } catch {
        /* Observability must not fail the observed turn. */
      }
    }
  };
}

/** The turn's closing frames: a cancelled result, or idle and its success or error result. */
function emitTurnTerminal(
  emit: (msg: ServerMessage) => void,
  turn: {
    sessionId: string;
    startedAt: number;
    cancelled: boolean;
    failed: boolean;
    thrown: TurnFailure | null;
    failures: TurnFailureTracker;
    usage: TurnUsageAccumulator;
    costBefore: ReturnType<typeof snapshotCost>;
    session: Parameters<typeof snapshotCost>[0];
  },
): void {
  const { sessionId, startedAt, cancelled, failed, thrown, failures, usage, costBefore, session } =
    turn;
  const costUsd = turnCost(costBefore, snapshotCost(session));
  const wireUsage = usage.toWire();
  if (cancelled) {
    emit({ type: "status", status: "cancelled" });
    emit({
      type: "result",
      sessionId,
      outcome: "cancelled",
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(wireUsage ? { usage: wireUsage } : {}),
      durationMs: Date.now() - startedAt,
      numTurns: 1,
      isError: false,
    });
    return;
  }
  // A provider failure does not throw: prompt() resolves, and the turn's
  // last answer is the error (#575). Its usage is already in `wireUsage`,
  // counted once from its message_end like any other answer.
  const failure = failures.failure(thrown ?? undefined);
  const errored = failed || Boolean(failure);
  // Parity with the claude backend, which emits idle before its terminal
  // result — the two backends must produce interchangeable frame streams.
  emit({ type: "status", status: "idle" });
  emit({
    type: "result",
    sessionId,
    outcome: errored ? "error" : "success",
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(wireUsage ? { usage: wireUsage } : {}),
    durationMs: Date.now() - startedAt,
    numTurns: 1,
    isError: errored,
    ...(failure ? { failure } : {}),
  });
}

/**
 * Stamp `sessionId` on an outgoing frame. Every ServerMessage variant permits a
 * string sessionId (SessionScoped frames make it optional; `result` and
 * `session_info` already require it), so this is safe for all of them.
 */
function scopeFrame(msg: ServerMessage, sessionId: string): ServerMessage {
  return { ...msg, sessionId } as ServerMessage;
}

/** Translate pi AgentSession events into wire-protocol frames. */
function makeEventHandler(
  emit: (msg: ServerMessage) => void,
  usage: TurnUsageAccumulator,
  failures: TurnFailureTracker,
  observeCompleted?: (event: AgentSessionEvent) => void,
) {
  return (event: AgentSessionEvent): void => {
    usage.observe(event);
    observeCompleted?.(event);
    for (const frame of failures.observe(event)) emit(frame);
    for (const frame of mapPiEvent(event)) emit(frame);
  };
}

export function toImages(req: { attachments?: ChatImageAttachment[] }): ImageContent[] {
  if (!req.attachments || req.attachments.length === 0) return [];
  return req.attachments.map((attachment) => ({
    type: "image",
    data: attachment.data,
    mimeType: attachment.mediaType,
  }));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
