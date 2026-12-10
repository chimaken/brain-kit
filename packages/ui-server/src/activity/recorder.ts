import { changedPrefix, validFirstRequest, validPrefix } from "./cache-diagnostics.js";
/**
 * Per-turn span derivation: the host-side half of activity recording.
 *
 * The host already sees everything a baseline trace needs — the frames it
 * relays (tool starts/results, the terminal result), its own approval flow
 * (wait time, denials), and the turn lifecycle it owns (timeout, cancel).
 * A `TurnRecorder` turns that stream into spans, so EVERY backend gets a
 * full activity tree with zero backend work; the bridge's activity side
 * channel enriches with what only the backend sees (subagent lifecycle,
 * usage, transcripts).
 *
 * Terminal-write precedence (the write-once race): enrichment arrives on the
 * same ordered call path as frames, and the recorder buffers the result
 * frame's outcome/usage rather than closing the root span on sight. The ONE
 * terminal write for the root happens in `finish()` — after the backend's
 * startTurn resolved, when everything that could refine the outcome has
 * drained. Frame-derived outcome is the fallback, never a competing writer.
 *
 * Activity failures are observational. Safety recording failures stop the
 * producer and retain a restrictive host failure instead of dropping input.
 */
import { hostStopFromOutcomeDetail, type HostStopCause } from "@schlessera/brain-ui-sdk/protocol";
import type {
  BackendActivityEvent,
  ServerMessage,
  TurnUsage,
} from "@schlessera/brain-ui-sdk/server";
import {
  FIRST_PARTY_FAILURE_CLASSES,
  SPAN_OP_EXECUTE_TOOL,
  SPAN_OP_INVOKE_AGENT,
  SPAN_TOOL_NAME_PREFIX,
  type ApprovalChannel,
  type BillingMode,
  type PricingRoute,
} from "@schlessera/brain-ui-sdk/protocol";
import type { Logger } from "@opentelemetry/api-logs";
import type { Database } from "bun:sqlite";

import type { GovernanceEventInput, GovernanceProfile } from "../governance/events.js";
import type { TracedCall, UsageSample } from "../governance/roadblocks.js";
import { createGovernanceWrites, type GovernanceWrites } from "../governance/event-writes.js";
import { occurrence } from "../governance/occurrence.js";
import { recordFirstTaint } from "../governance/session-taint.js";

import { redactCredentials, type RuntimeStatus } from "./runtime-status.js";
import {
  inputTaintSignals,
  outputTaintSignals,
  searchOutputContext,
  type IngestionSignal,
  type MarkedLookup,
} from "./ingestion-taint.js";
import { isMarkedUntrusted } from "../files/untrusted-marks.js";
import {
  MAX_PROVIDER_UNAVAILABLE_PER_TURN,
  providerUnavailablePayloads,
} from "../governance/provider-unavailable.js";
import type { AwaitableActivityStore, SpanOutcome, SpanUsage } from "./store.js";
import { orderedWrites } from "./ordered-writes.js";
import {
  GOOGLE_CHAT_RUN_ERROR_REASON,
  GOOGLE_CHAT_SUBAGENT_ERROR_REASON,
  GOOGLE_TOOL_ERROR_REASON,
  googleInputRecord,
  googleOutputRecord,
  googleTextRecord,
  isGoogleActivityTool,
  isSubagentActivityTool,
} from "./google-spans.js";
import { googleChatMarked, googleMarkUnreadable } from "../google/authority.js";
import { HOST_STOP_REASONS } from "../ws/host-stop.js";

export interface TurnRecorderDeps {
  store: AwaitableActivityStore;
  /** Where the runtime a turn reported, and its auth failures, are kept for /api/status. */
  runtime?: Pick<RuntimeStatus, "observe" | "authFailure"> &
    Partial<Pick<RuntimeStatus, "subscriptionProven" | "recordWorkerHost">>;
  /** Called after any committed write so the live stream can pump. */
  onWrite?: () => void;
  log?: Logger;
  /**
   * The governance-event writer (#1651). Absent: interventions stay span
   * events only. A returned promise is the commit (#2850): `settled()` waits
   * for it.
   */
  governance?: (input: GovernanceEventInput) => unknown;
  /**
   * The server database the turn's roadblocks are classified against and
   * recorded in at finish (#1671): it reads the turn's other governance
   * events as well as writing. Absent records none.
   */
  governanceDb?: Database;
  /**
   * Where the turn's taint and roadblocks commit (#2850): the hosted server's
   * write worker. Absent, they commit on `governanceDb` itself.
   */
  governanceWrites?: GovernanceWrites;
  /** The brain's host path, so an absolute file-tool path resolves to the area it reads (G6). */
  brainPath?: string;
  /** Stops the turn when its untrusted-input taint cannot be persisted: outward rules must not stay loose. */
  abort?(error: Error): void;
  /**
   * The cause the host itself stopped this turn for, if it did (#4565). Only
   * the host attests one: a frame's own `hostStop` is never read here.
   */
  hostStop?(): HostStopCause | undefined;
  /**
   * Whether a chat holds Google data no mark of its own records yet: a
   * handoff destination whose link no write has recorded (`handoffInherits`,
   * `../ws/handoff-links.ts`). A throw counts as yes.
   */
  inherited?(sessionId: string): boolean;
}

/** Automatic expiry metadata carried into Activity spans (#1763). */
export interface ApprovalExpiryDetail {
  outcome: "timeout" | "cancelled";
  cause: "safety_changed" | "turn_ended" | "grant_storage_failed" | "operation_cancelled";
  reason: string;
}

export interface TurnRecorder {
  /** Settles once every write this recorder has submitted has committed or failed. */
  settled(): Promise<void>;
  setMainModel(model: string): void;
  /**
   * The billing class the run is priced by, once the turn's inference relay
   * reported the class of what it sends (#5574): written on the root span,
   * which the rollup prices from; undefined leaves it unclassified. Ignored
   * once the turn has finished.
   */
  setBillingMode(mode: BillingMode | undefined): void;
  setWorkerProfile(profile: GovernanceProfile): void;
  /**
   * The turn's worker reaches the network only through the turn egress proxy,
   * whose admitted connections record their own taint (G6, #3429). Its shell
   * calls then no longer pass through the command classifier.
   */
  setEgressProxied(): void;
  setSafetyHooked(): void;
  /** The run id (one run per turn). */
  readonly runId: string;
  observeFrame(msg: ServerMessage): void;
  observeActivity(event: BackendActivityEvent): void;
  /** Successful server checkpoint followed by a normal backend unwind. */
  recordAutonomousStop(): void;
  /** Record that this turn's principal was revoked while work kept running. */
  recordPrincipalRevocation(principalId: string): void;
  /**
   * The host is marking the turn's chat as holding Google data (#5124) while
   * the turn runs: Activity keeps no model text from now on (#5537), whether
   * or not a Google tool frame ever names the call that caused it.
   */
  markGoogleChat(): void;
  /**
   * Whether the turn's chat holds Google data now (#5537): its mark or an
   * inherited chat's, read at this call (one that cannot be read counts), the
   * host marking it while the turn runs, or a Google call of the turn's own.
   * What the host keeps outside Activity from the backend's own text follows
   * it (#5612 items 7 and 8, part A2's review F1).
   */
  holdsGoogleData(): boolean;
  /** Record a live follow-up that joined this already-running turn. */
  recordFollowUp(principalId: string): void;
  /** Record who cancelled this turn or an interactive prompt within it. */
  recordCancellation(principalId: string, kind?: "turn" | "ask_user"): void;
  /** Record who answered an ask-user interaction. */
  recordAskUserResponse(principalId: string): void;
  /** Server-authored effect/refusal receipt; worker claims never supply this event. */
  recordApplication?(
    result: import("@schlessera/brain-ui-sdk/server").BrainApplicationResult,
  ): string | void;
  /** A deferred index outcome for an application this turn recorded (#2835). */
  recordApplicationIndex?(
    outcome: import("../brain/application.js").BrainApplicationIndexOutcome,
  ): void;
  /**
   * An approval decision or automatic expiry arrived for a gated tool call.
   * `channel` is how a user decision arrived; `expiry` carries the host cause
   * when `decision === "expire"` (#1763).
   */
  onApprovalDecision(
    toolUseId: string,
    decision: "allow" | "always_allow" | "deny" | "expire",
    requestKind: "tool" | "command" | "policy" | "actor" | "google",
    principalId?: string,
    channel?: ApprovalChannel,
    expiry?: ApprovalExpiryDetail,
  ): void;
  /**
   * Close the turn: merge the buffered result enrichment into the root's
   * single terminal write, cascade-cancel anything left open, roll up.
   */
  /** Host budget stop outranks the runtime cancellation it caused. */
  recordBudgetStop(reason: string, errorClass?: "budget_exceeded" | "budget_unavailable"): void;
  /** An explicit host failure reason wins over a backend result's message. */
  finish(disposition: "success" | "error" | "cancelled" | "timeout", reason?: string): void;
}

export function createTurnRecorder(
  deps: TurnRecorderDeps,
  turn: {
    lifecycle?: ReturnType<typeof import("./turn-lifecycle.js").createTurnLifecycle>;
    turnId: string;
    sessionId: string | null;
    /** The RESOLVED inference profile this turn runs on (post pin-drop fallback). */
    profileId?: string;
    /** Billing classification of that profile, resolved at run start (U3). */
    billingMode?: BillingMode;
    /** Which pricing catalog that profile bills through, resolved with it. */
    pricingRoute?: PricingRoute;
    /** A fast session's run (#4310): the host's catalog has no fast rates, so it never prices one. */
    outputSpeed?: "fast";
    /** Principal that initiated this turn; absent means unattributed. */
    principalId?: string;
    /** Server-selected; autonomous attempts never acquire an interactive session. */
    origin?: "session" | "autonomous";
    /** A session turn's posture, for governance attribution. Absent: interactive. */
    posture?: "voice";
    /**
     * The root span's name, when the run is not a conversation turn: the
     * handoff preparation summary (#61) is a run on its source session that
     * Activity names for what it was. Absent means an ordinary turn.
     */
    name?: string;
    /** The worker profile the turn ran under, when the host knows it. */
    profile?: GovernanceProfile | null;
    /**
     * Chats whose Google data the turn's chat holds before any mark of its
     * own says so (#5547): a handoff destination's source on its first turn,
     * whose summary its prompt carries. Their marks count as the chat's.
     */
    inherits?: readonly string[];
  },
): TurnRecorder {
  const { onWrite: wrote, log, runtime } = deps;
  const runId = turn.turnId;
  const rootSpanId = `${runId}:turn`;
  let sessionId = turn.sessionId ?? undefined;
  let rootStarted = false;
  let finished = false;
  /** Buffered terminal enrichment from the result frame. */
  let resultOutcome: SpanOutcome | null = null;
  let resultFailureReason: string | undefined;
  let resultUsage: SpanUsage | undefined;
  let mainModel: string | null = null;
  let resultAttrs: Record<string, unknown> | undefined;
  let completedUsage: TurnUsage | undefined;
  let firstRequestRecorded = false;
  let prefixRecorded = false;
  let atToolBoundary = false;
  let autonomousStop = false;
  let budgetStop:
    | { reason: string; errorClass: "budget_exceeded" | "budget_unavailable" }
    | undefined;
  let principalRevocationRecorded = false;
  /** An auth failure was reported: whatever the result frame claims, the run failed. */
  let authFailed = false;
  // What the run's profile requires, once the runtime has reported it: an auth
  // failure on a profile with its own credential is not the subscription's (#254).
  let observedPolicy: BillingMode | undefined;
  // What the run actually billed, as the runtime observed it.
  let observedBilling: string | undefined;
  // What the roadblock classifier reads at finish (#1671): every call as the
  // host saw it, live usage, and how the backend ended the turn.
  const startedAt = Date.now();
  const calls = new Map<string, TracedCall>();
  // Classify the complete original input, independently of the bounded
  // roadblock trace. Record only after a result, when content was ingested.
  let safetyHooked = false;
  const collectionEpoch = crypto.randomUUID();
  const ingestions = new Map<
    string,
    {
      signals: IngestionSignal[];
      tool: string;
      operationId: string;
      searchContext: ReturnType<typeof searchOutputContext>;
    }
  >();
  const usageSamples: UsageSample[] = [];
  let outcomeDetail: string | null = null;
  let cancelledAt: number | null = null;
  let cancelledCallIds: string[] = [];
  let roadblocksRecorded = false;
  let providerUnavailableRecorded = 0;
  /** Set once the turn's egress proxy is up; its connection taint replaces the shell classifier (#3429). */
  let shellProxied = false;
  // Google tool calls (#5125): the result frame names no tool, so the call's
  // id is kept from its start, which opens its span. Activity keeps none of
  // their input or output.
  const googleCalls = new Set<string>();
  // A chat that holds Google data keeps no free model text in Activity
  // (#5537). Whether it does is decided whenever the run is about to keep
  // backend text, from the state then (#5612 part A2's review F1): its mark
  // (#5124), an inherited chat's (`turn.inherits`), or a link that still owes
  // one (`deps.inherited`); the host marking the chat while the turn runs
  // (`markGoogleChat`) or a Google call of the turn's own. Once it does, it
  // does for the rest of the run. A mark that cannot be read counts as one:
  // withholding only narrows this turn's record, and the read's cause is kept
  // (`unreadableMark`, below). Text kept before the chat held any Google data
  // stays: it cannot quote what the chat did not hold.
  let googleChat = false;
  const inherits = turn.inherits ?? [];
  const holdsGoogle = (): boolean => {
    if (googleChat) return true;
    for (const session of sessionId ? [sessionId, ...inherits] : inherits) {
      try {
        if (
          (deps.governanceDb && googleChatMarked(deps.governanceDb, session)) ||
          deps.inherited?.(session) === true
        ) {
          googleChat = true;
          return true;
        }
      } catch (error) {
        googleChat = true;
        unreadableMark(session, error);
        return true;
      }
    }
    return false;
  };
  // Calls that start a subagent: in such a chat, their input, output and failure reason are model text.
  const subagentCalls = new Set<string>();
  const modelText = (text: string) => (holdsGoogle() ? googleTextRecord(text) : text);
  const traceCall = (toolUseId: string, toolName?: string): TracedCall | undefined => {
    let call = calls.get(toolUseId);
    if (!call && toolName && calls.size < MAX_TRACED_CALLS) {
      call = {
        toolCallId: toolUseId,
        tool: toolName,
        startedAt: Date.now(),
        endedAt: null,
        output: null,
        isError: false,
        denied: null,
      };
      calls.set(toolUseId, call);
    }
    return call;
  };
  const traceDenial = (toolUseId: string, reason: string | null) => {
    const call = calls.get(toolUseId);
    if (!call || call.denied || call.expired || call.output !== null) return;
    call.denied = { reason };
    call.endedAt = Date.now();
  };
  const traceExpiry = (toolUseId: string, cause: string, reason: string) => {
    const call = calls.get(toolUseId);
    if (!call || call.denied || call.expired || call.output !== null) return;
    call.expired = { cause, reason };
    call.endedAt = Date.now();
  };

  const dropped = (err: unknown) => {
    log?.emit({
      severityText: "WARN",
      body: "activity recording failed; dropping",
      attributes: { error: err instanceof Error ? err.message : String(err) },
    });
  };
  const guard = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      dropped(err);
    }
  };
  // The hosted store commits off the event loop (#2814): this turn's writes
  // stay in call order, and the live stream pumps only after they commit.
  const writes = orderedWrites(deps.store, dropped);
  const store = writes.store;
  const onWrite = wrote ? () => writes.after(wrote) : undefined;
  // Governance rows are submitted when raised, so a later classification sees
  // them; `settled()` also waits for their commits (#2850).
  const governanceWrites =
    deps.governanceWrites ??
    (deps.governanceDb ? createGovernanceWrites(deps.governanceDb) : undefined);
  // Without a write worker the taint commits through `governance`, at once, as it always did.
  const governanceDb = deps.governanceDb,
    record = deps.governance;
  const firstTaint = deps.governanceWrites
    ? (input: GovernanceEventInput<"taint">) => deps.governanceWrites!.firstTaint(input)
    : governanceDb && record
      ? (input: GovernanceEventInput<"taint">) => {
          recordFirstTaint(governanceDb, input, record);
          return Promise.resolve();
        }
      : undefined;
  // A file the user marked untrusted (#2673), read when the call completes. A
  // lookup that fails counts as marked: erring towards taint only tightens rules.
  const marked: MarkedLookup | undefined = governanceDb
    ? (path) => {
        try {
          return isMarkedUntrusted(governanceDb, path);
        } catch (error) {
          log?.emit({
            severityText: "WARN",
            body: `untrusted mark lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          return true;
        }
      }
    : undefined;
  const govern = (input: GovernanceEventInput) => {
    const committed = deps.governance?.(input);
    if (committed instanceof Promise) writes.after(() => committed);
  };
  /**
   * Why the chat's mark could not be read (#5537 review F3): one structured
   * log line, and the `google_mark_unreadable` governance event, which names
   * the read, the chat, the turn and the time, where the owner reads it. A
   * record that fails is logged; the turn keeps withholding either way.
   */
  function unreadableMark(session: string, error: unknown) {
    const event = googleMarkUnreadable("activity_turn", session, error, {
      turnId: runId,
      actor: turn.origin === "autonomous" ? "autonomous" : (turn.posture ?? "interactive"),
      profile: turn.profile ?? null,
    });
    log?.emit({
      severityText: "WARN",
      body: "Google chat mark unreadable; Activity keeps no model text for this turn",
      attributes: {
        "session.id": session,
        "turn.id": runId,
        "google.mark.read": "activity_turn",
        "error.class": event.payload.errorClass,
        error: event.payload.message,
      },
    });
    const unrecorded = (failure: unknown) =>
      log?.emit({
        severityText: "WARN",
        body: `Google chat mark failure not recorded: ${failure instanceof Error ? failure.message : String(failure)}`,
        attributes: { "session.id": session, "turn.id": runId },
      });
    if (!governanceWrites) return;
    try {
      const committed = governanceWrites.record(event).then(() => {}, unrecorded);
      writes.after(() => committed);
    } catch (failure) {
      unrecorded(failure);
    }
  }
  // Read here, once the writers it records through exist.
  holdsGoogle();

  function ensureRoot() {
    if (rootStarted) return;
    turn.lifecycle?.firstFrame(null);
    rootStarted = true;
    store.startSpan({
      spanId: rootSpanId,
      runId,
      name: turn.name ?? SPAN_OP_INVOKE_AGENT,
      kind: "turn",
      origin: turn.origin ?? "session",
      sessionId,
      principalId: turn.principalId,
      // Profile, billing and pricing route ride the ROOT span so the rollup
      // can price the run without any registry or env lookup of its own (a
      // root missing a valid billing attr stays unclassified; a root missing
      // the route prices by model id alone). Server credentials cannot prove
      // the billing or endpoint of the run, so neither field is inferred
      // from the environment.
      attrs: {
        "gen_ai.operation.name": SPAN_OP_INVOKE_AGENT,
        ...(turn.profileId ? { "brain.profile_id": turn.profileId } : {}),
        ...(turn.billingMode ? { "brain.billing_mode": turn.billingMode } : {}),
        ...(turn.pricingRoute ? { "brain.pricing_route": turn.pricingRoute } : {}),
        ...(turn.outputSpeed ? { "brain.output_speed": turn.outputSpeed } : {}),
      },
    });
    turn.lifecycle?.linkBackend(runId);
    onWrite?.();
  }

  function usageFromTurnUsage(usage: TurnUsage): SpanUsage {
    const models = usage.perModel ? Object.keys(usage.perModel) : [];
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      model: models.length === 1 ? models[0] : undefined,
    };
  }

  return {
    settled: () => writes.settled(),
    setMainModel(model) {
      if (!finished) mainModel = model;
    },
    setBillingMode(mode) {
      if (finished || turn.billingMode === mode) return;
      turn.billingMode = mode;
      // A root not yet started takes it when it starts.
      if (!rootStarted) return;
      guard(() => {
        store.patchSpan(rootSpanId, { attrs: { "brain.billing_mode": mode } });
        onWrite?.();
      });
    },
    setWorkerProfile(profile) {
      turn.profile = profile;
    },
    setEgressProxied() {
      shellProxied = true;
    },
    setSafetyHooked() {
      safetyHooked = true;
    },
    runId,

    observeFrame(msg) {
      guard(() => {
        if (finished) return;
        turn.lifecycle?.firstFrame(rootStarted ? runId : null);
        switch (msg.type) {
          case "session_info": {
            if (sessionId && sessionId !== msg.sessionId) return;
            sessionId = msg.sessionId;
            holdsGoogle();
            turn.lifecycle?.bindSession(msg.sessionId);
            ensureRoot();
            // The root may have been opened before the session had a name.
            store.patchSpan(rootSpanId, {
              sessionId: msg.sessionId,
              attrs: { "session.id": msg.sessionId },
            });
            onWrite?.();
            break;
          }
          case "tool_use_start": {
            traceCall(msg.toolUseId, msg.toolName);
            if (isGoogleActivityTool(msg.toolName)) {
              googleCalls.add(msg.toolUseId);
              googleChat = true;
            }
            if (isSubagentActivityTool(msg.toolName)) subagentCalls.add(msg.toolUseId);
            ensureRoot();
            const isSubagent = msg.toolName === "Agent";
            store.startSpan({
              spanId: msg.toolUseId,
              runId,
              parentSpanId: msg.parentToolUseId ?? rootSpanId,
              name: `${SPAN_TOOL_NAME_PREFIX}${msg.toolName}`,
              kind: isSubagent ? "subagent" : "tool",
              origin: turn.origin ?? "session",
              sessionId,
              attrs: {
                "gen_ai.operation.name": isSubagent ? SPAN_OP_INVOKE_AGENT : SPAN_OP_EXECUTE_TOOL,
                "gen_ai.tool.name": msg.toolName,
              },
            });
            onWrite?.();
            break;
          }
          case "tool_approval_request": {
            // The span exists (tool_use_start preceded it). Nothing to write:
            // startedAt already marks the wait's beginning; the grant stamps
            // the wait/execution boundary.
            break;
          }
          case "tool_use_complete": {
            // Exact repeated frames cannot mint another operation after its result.
            if (
              calls.get(msg.toolUseId)?.output !== null &&
              calls.get(msg.toolUseId)?.output !== undefined
            )
              break;
            if (ingestions.has(msg.toolUseId)) break;
            if (
              !safetyHooked &&
              turn.origin !== "autonomous" &&
              (ingestions.size >= 256 ||
                (calls.size >= MAX_TRACED_CALLS && !calls.has(msg.toolUseId)))
            ) {
              deps.abort?.(
                new Error("Safety tool collection capacity exceeded; the turn was stopped."),
              );
              break;
            }
            if (!safetyHooked && turn.origin !== "autonomous") {
              try {
                const searchContext = searchOutputContext(msg.toolName, msg.input);
                if (
                  msg.toolName === "Grep" &&
                  (!msg.input || typeof msg.input !== "object" || !("output_mode" in msg.input))
                )
                  searchContext.outputMode = "legacy";
                ingestions.set(msg.toolUseId, {
                  signals: inputTaintSignals(
                    msg.toolName,
                    msg.input,
                    deps.brainPath,
                    marked,
                    shellProxied,
                  ),
                  tool: msg.toolName,
                  operationId: crypto.randomUUID(),
                  searchContext,
                });
              } catch {
                deps.abort?.(new Error("Safety input detection failed; the turn was stopped."));
                if (governanceWrites) writes.after(() => governanceWrites.safetyFail(runId));
              }
            }
            const traced = traceCall(msg.toolUseId, msg.toolName);
            if (traced) traced.input = boundedInput(msg.input);
            // The complete input object in one frame — tool_input_delta
            // frames stay ignored, no accumulation needed. Recorded as a
            // span event so the Activity drill-in can expand the call (R14).
            // A Google tool's input is Google content: only its record is kept.
            // Either frame naming a Google tool makes the call one, so a
            // complete frame that disagrees with its start withholds both.
            const google = isGoogleActivityTool(msg.toolName) || googleCalls.has(msg.toolUseId);
            if (google) {
              googleCalls.add(msg.toolUseId);
              googleChat = true;
            }
            // The roadblock classifier reads no Google output (#5537), whichever frame named the tool.
            if (google && traced) traced.google = true;
            // A subagent call's input is the task the model wrote, which can quote Google data (#5537).
            const subagent =
              isSubagentActivityTool(msg.toolName) || subagentCalls.has(msg.toolUseId);
            if (subagent) subagentCalls.add(msg.toolUseId);
            const input = safeStringify(msg.input);
            store.appendEvent(
              msg.toolUseId,
              "tool_input",
              google
                ? googleInputRecord(msg.toolName, msg.input, input)
                : subagent
                  ? modelText(input)
                  : input,
              undefined,
              PAYLOAD_EVENT_CAP,
            );
            onWrite?.();
            break;
          }
          case "tool_result": {
            // After the tool returns, the runtime may start another request
            // before any response header/message_start is visible to us.
            atToolBoundary = false;
            const traced = calls.get(msg.toolUseId);
            const ingestion = ingestions.get(msg.toolUseId);
            ingestions.delete(msg.toolUseId);
            let signals: IngestionSignal[] = [];
            if (!safetyHooked && ingestion) {
              // Display bytes cannot verify a backend's original result parts or
              // establish a supported complete empty search result.
              try {
                signals = [
                  ...ingestion.signals,
                  ...outputTaintSignals(ingestion.tool, msg.output, deps.brainPath, marked, {
                    ...ingestion.searchContext,
                    displayOnly: true,
                  }),
                ];
              } catch {
                deps.abort?.(new Error("Safety result detection failed; the turn was stopped."));
                if (governanceWrites) writes.after(() => governanceWrites.safetyFail(runId));
              }
            }
            if (
              !safetyHooked &&
              ingestion &&
              signals.length &&
              !traced?.denied &&
              !traced?.expired &&
              firstTaint &&
              deps.governance
            ) {
              const untracked = (error: unknown) => {
                log?.emit({
                  severityText: "WARN",
                  body: `taint not recorded: ${error instanceof Error ? error.message : String(error)}`,
                });
                deps.abort?.(
                  new Error("Untrusted input could not be recorded; the turn was stopped."),
                );
              };
              try {
                for (const signal of signals) {
                  const observed = occurrence(
                    collectionEpoch,
                    signal.detector,
                    ingestion.operationId,
                  );
                  const committed = firstTaint({
                    kind: "taint",
                    payload: {
                      source: signal.source,
                      tool: ingestion.tool,
                      detail: null,
                      occurrence: observed,
                    },
                    sessionId: sessionId ?? null,
                    turnId: runId,
                    actor: turn.posture ?? "interactive",
                    model: mainModel,
                    profile: turn.profile ?? null,
                  }).then(() => {}, untracked);
                  writes.after(() => committed);
                }
              } catch (error) {
                untracked(error);
              }
            }
            // A `brain` command in the worker that needed a withheld provider key (#1666).
            if (
              turn.origin !== "autonomous" &&
              deps.governance &&
              !traced?.denied &&
              !traced?.expired &&
              providerUnavailableRecorded < MAX_PROVIDER_UNAVAILABLE_PER_TURN
            ) {
              for (const payload of providerUnavailablePayloads(
                traced?.tool ?? ingestion?.tool ?? "tool",
                traced?.input,
                msg.output,
              )) {
                if (providerUnavailableRecorded >= MAX_PROVIDER_UNAVAILABLE_PER_TURN) break;
                providerUnavailableRecorded++;
                try {
                  govern({
                    kind: "provider_unavailable",
                    payload,
                    sessionId: sessionId ?? null,
                    turnId: runId,
                    actor: turn.posture ?? "interactive",
                    model: mainModel,
                    profile: turn.profile ?? null,
                  });
                } catch (error) {
                  log?.emit({
                    severityText: "WARN",
                    body: `governance event not recorded: ${error instanceof Error ? error.message : String(error)}`,
                  });
                }
              }
            }
            // In a chat that holds Google data, a subagent's answer is model text that can quote it (#5537).
            const withheldSubagent = subagentCalls.has(msg.toolUseId) && holdsGoogle();
            if (traced && traced.output === null && !traced.denied && !traced.expired) {
              // The roadblock classifier reads such a subagent's fixed reason, never its answer (#5537 review F2):
              // a failure still counts, and names no area or code the answer held.
              traced.output = withheldSubagent
                ? msg.isError
                  ? GOOGLE_CHAT_SUBAGENT_ERROR_REASON
                  : ""
                : headAndTail(msg.output);
              traced.isError = msg.isError;
              traced.endedAt = Date.now();
            }
            // endSpan is write-once: a span already closed (a denial landed
            // the outcome first) rejects this as a no-op, and an unknown
            // span id is equally a no-op — no bookkeeping set needed.
            const outcome: SpanOutcome = msg.isError ? "error" : "success";
            const interrupted = msg.isError ? deps.hostStop?.() : undefined;
            // A Google tool's output, error output included, is Google content (#5125).
            const google = googleCalls.has(msg.toolUseId);
            store.endSpan(msg.toolUseId, {
              outcome,
              // A tool the host cut short records the host's stop, not the
              // runtime's text, which reads as the user refusing it (#4565).
              reason:
                outcome === "error"
                  ? interrupted
                    ? HOST_STOP_REASONS[interrupted]
                    : google
                      ? GOOGLE_TOOL_ERROR_REASON
                      : withheldSubagent
                        ? GOOGLE_CHAT_SUBAGENT_ERROR_REASON
                        : clip(msg.output, 500)
                  : undefined,
            });
            // Error output rides along too — a failed call's output is what
            // the drill-in needs most. appendEvent no-ops on unknown spans.
            // A tool the host cut short shows the host's account here too.
            store.appendEvent(
              msg.toolUseId,
              "tool_output",
              google
                ? googleOutputRecord(msg.output)
                : interrupted
                  ? HOST_STOP_REASONS[interrupted]
                  : withheldSubagent
                    ? googleTextRecord(msg.output)
                    : msg.output,
              undefined,
              PAYLOAD_EVENT_CAP,
            );
            onWrite?.();
            break;
          }
          case "result": {
            // Buffered — the single terminal write happens in finish().
            resultOutcome =
              msg.outcome === "success"
                ? "success"
                : msg.outcome === "cancelled"
                  ? "cancelled"
                  : msg.outcomeDetail === "max_turns" || msg.outcomeDetail === "max_budget"
                    ? "timeout"
                    : "error";
            resultFailureReason = msg.failure?.message;
            // Only the host attests a host stop (#4565): a frame's own
            // `host_stop:` detail without one is dropped.
            const detail =
              hostStopFromOutcomeDetail(msg.outcomeDetail) !== undefined && !deps.hostStop?.()
                ? undefined
                : msg.outcomeDetail;
            outcomeDetail = detail ?? null;
            if (msg.usage) resultUsage = usageFromTurnUsage(msg.usage);
            if (typeof msg.costUsd === "number") {
              resultUsage = { ...(resultUsage ?? {}), costUsd: msg.costUsd };
            }
            resultAttrs = {
              ...(detail ? { "outcome.detail": detail } : {}),
              ...(msg.usage?.perModel ? { "gen_ai.usage.per_model": msg.usage.perModel } : {}),
            };
            break;
          }
          default:
            break;
        }
      });
    },

    observeActivity(event) {
      guard(() => {
        // Cleanup owns a reservation after its turn ends. Its receipt still
        // belongs to this run; it never changes the run's terminal outcome.
        if (event.kind === "worker_cleanup") {
          ensureRoot();
          store.appendEvent(rootSpanId, "worker_cleanup", event);
          log?.emit({
            severityText: event.state === "retrying" ? "WARN" : "INFO",
            body: "Worker cleanup reconciliation",
            attributes: { turnId: runId, ...event },
          });
          onWrite?.();
          return;
        }
        if (finished) return;
        switch (event.kind) {
          case "prompt_prefix": {
            if (
              prefixRecorded ||
              turn.origin === "autonomous" ||
              typeof event.resumed !== "boolean" ||
              !validPrefix(event.prefix)
            )
              break;
            ensureRoot();
            prefixRecorded = true;
            // The prior root is read in this turn's write order, once its own root has committed.
            const session = sessionId;
            writes.after(() => {
              const prior = session ? deps.store.previousSessionRoot?.(rootSpanId, session) : null;
              return deps.store.patchSpan(rootSpanId, {
                attrs: {
                  "brain.cache.prefix": {
                    tools: event.prefix.tools,
                    system: event.prefix.system,
                    model: event.prefix.model,
                    thinking: event.prefix.thinking,
                    gitStatusIncluded: event.prefix.gitStatusIncluded,
                    coverage: event.prefix.coverage,
                  },
                  "brain.cache.resumed": event.resumed,
                  "brain.cache.changed": event.resumed
                    ? changedPrefix(
                        event.prefix,
                        prior?.attrs["brain.cache.prefix"] as typeof event.prefix | undefined,
                      )
                    : "unknown",
                },
              });
            });
            onWrite?.();
            break;
          }
          case "first_request_cache": {
            if (
              firstRequestRecorded ||
              turn.origin === "autonomous" ||
              !validFirstRequest(event.usage)
            )
              break;
            ensureRoot();
            firstRequestRecorded = true;
            const u = event.usage;
            store.patchSpan(rootSpanId, {
              attrs: {
                "brain.cache.first_request": {
                  inputTokens: u.inputTokens,
                  cacheReadTokens: u.cacheReadTokens,
                  cacheCreationTokens: u.cacheCreationTokens,
                  source: u.source,
                  coverage: u.coverage,
                },
              },
            });
            onWrite?.();
            break;
          }
          case "usage":
          case "autonomous_usage": {
            if (event.kind === "autonomous_usage" && turn.origin !== "autonomous") break;
            completedUsage = structuredClone(event.usage);
            atToolBoundary = event.atToolBoundary;
            usageSamples.push({
              at: Date.now(),
              tokens: totalTokens(event.usage),
              costUsd: event.usage.costUsd ?? null,
            });
            break;
          }
          case "autonomous_identity": {
            ensureRoot();
            store.patchSpan(rootSpanId, {
              attrs: {
                "brain.runtime.session_id": event.runtimeSessionId,
                "brain.backend_id": event.backendId,
              },
            });
            onWrite?.();
            break;
          }
          // A subagent's description, summary and transcript are model text: a chat that holds Google data keeps their size only (#5537).
          case "subagent_started": {
            store.patchSpan(event.toolUseId, {
              attrs: {
                "subagent.type": event.subagentType,
                "subagent.description":
                  event.description === undefined ? undefined : modelText(event.description),
              },
            });
            onWrite?.();
            break;
          }
          case "subagent_status": {
            const attrs = {
              ...(event.usage ? { "subagent.total_tokens": event.usage.totalTokens } : {}),
              ...(event.summary ? { "subagent.summary": modelText(event.summary) } : {}),
            };
            if (Object.keys(attrs).length > 0) {
              store.patchSpan(event.toolUseId, { attrs });
              onWrite?.();
            }
            break;
          }
          case "subagent_transcript": {
            store.appendEvent(event.toolUseId, `transcript_${event.role}`, modelText(event.text));
            onWrite?.();
            break;
          }
          case "runtime_observed": {
            if (event.runtime) turn.lifecycle?.runtimeVersion(event.runtime.version);
            // Observed next to the classification on the root: what ran, the
            // credential it selected, and whether that honours the profile.
            ensureRoot();
            store.patchSpan(rootSpanId, {
              attrs: {
                ...(event.runtime
                  ? {
                      "brain.runtime.name": event.runtime.name,
                      "brain.runtime.version": event.runtime.version,
                    }
                  : {}),
                ...(event.sdk
                  ? { "brain.sdk.name": event.sdk.name, "brain.sdk.version": event.sdk.version }
                  : {}),
                ...(event.measured !== undefined
                  ? { "brain.runtime.measured": event.measured }
                  : {}),
                ...(event.credential ? { "brain.credential": event.credential } : {}),
                "brain.billing_observed": event.billing,
                ...(event.policy ? { "brain.billing_policy": event.policy } : {}),
                ...(event.policyViolation
                  ? { "brain.billing_policy_violation": event.policyViolation }
                  : {}),
              },
            });
            if (event.policyViolation) {
              store.appendEvent(rootSpanId, "billing_policy_violation", {
                policy: event.policy,
                observed: event.billing,
                reason: event.policyViolation,
              });
            }
            runtime?.observe(event, runId);
            observedPolicy = event.policy;
            observedBilling = event.billing;
            onWrite?.();
            break;
          }
          case "auth_failure": {
            authFailed = true;
            const withheld = holdsGoogle();
            ensureRoot();
            store.patchSpan(rootSpanId, { attrs: { "brain.failure_class": event.errorClass } });
            store.appendEvent(rootSpanId, "auth_failure", {
              errorClass: event.errorClass,
              // The runtime's text, which its failed result repeats: a chat that holds Google data keeps its class only (#5537 review F1).
              ...(event.message && !withheld ? { message: redactCredentials(event.message) } : {}),
            });
            // /api/status keeps it outside Activity, where any signed-in principal reads it: a chat that holds Google
            // data leaves it the class only, too (#5612 item 9).
            runtime?.authFailure(
              withheld ? { kind: event.kind, errorClass: event.errorClass } : event,
              runId,
              observedPolicy,
            );
            onWrite?.();
            break;
          }
          case "outward_action":
          case "policy_block":
          case "policy_confirm": {
            ensureRoot();
            // Only the host attests a host stop (#4565): a backend's own
            // `host_stopped` without one is a confirmation that never ran.
            const payload =
              event.kind === "policy_confirm" &&
              event.payload.decision === "host_stopped" &&
              !deps.hostStop?.()
                ? { ...event.payload, decision: "declined" as const }
                : event.payload;
            store.appendEvent(rootSpanId, event.kind, payload);
            try {
              govern({
                kind: event.kind,
                payload,
                sessionId: sessionId ?? null,
                turnId: runId,
                actor:
                  turn.origin === "autonomous" ? "autonomous" : (turn.posture ?? "interactive"),
                model: turn.origin === "autonomous" ? (resultUsage?.model ?? null) : mainModel,
                profile: turn.profile ?? (turn.origin === "autonomous" ? "restricted" : null),
              });
            } catch (error) {
              log?.emit({
                severityText: "WARN",
                body: `governance event not recorded: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
            onWrite?.();
            break;
          }
          case "resource_limit": {
            // A host resource limit stopped a step or the whole worker
            // (#1660): on the run's root span, and as a governance event
            // (#1651) kept with the session after span detail is pruned.
            ensureRoot();
            store.appendEvent(rootSpanId, "worker_resource_limit", {
              limits: event.limits,
              fatal: event.fatal,
            });
            if (event.fatal) {
              store.patchSpan(rootSpanId, {
                attrs: { "brain.failure_class": FIRST_PARTY_FAILURE_CLASSES.worker_resource_limit },
              });
            }
            if (deps.governance && event.limits.length) {
              try {
                govern({
                  kind: "resource_limit",
                  payload: { limits: event.limits.slice(0, 20), fatal: event.fatal },
                  sessionId: sessionId ?? null,
                  turnId: runId,
                  actor:
                    turn.origin === "autonomous" ? "autonomous" : (turn.posture ?? "interactive"),
                  model: null,
                  profile: turn.profile ?? (turn.origin === "autonomous" ? "restricted" : null),
                });
              } catch (error) {
                // A refused record must not break the turn it describes.
                log?.emit({
                  severityText: "WARN",
                  body: `governance event not recorded: ${error instanceof Error ? error.message : String(error)}`,
                });
              }
            }
            onWrite?.();
            break;
          }
          case "permission_denied": {
            // The same landing a user's denial gets in requestPermission: the
            // outcome is written now, so the backend's later error tool_result
            // is a write-once no-op and the span reads as denied rather than
            // as a call that failed. The request never reached the host, so
            // there is no principal and no approval_decision event.
            traceDenial(event.toolUseId, event.reason ?? null);
            store.appendEvent(event.toolUseId, "approval_decision", {
              decision: "deny",
              requestKind: event.requestKind,
            });
            store.endSpan(event.toolUseId, {
              outcome: "denied",
              reason: event.reason,
            });
            onWrite?.();
            break;
          }
        }
      });
    },

    markGoogleChat() {
      googleChat = true;
    },
    holdsGoogleData: holdsGoogle,

    recordPrincipalRevocation(principalId) {
      guard(() => {
        if (finished || principalRevocationRecorded) return;
        if (turn.lifecycle && !rootStarted) {
          turn.lifecycle.recordHostEvent("principal_revoked", principalId);
          principalRevocationRecorded = true;
          return;
        }
        ensureRoot();
        store.appendEvent(rootSpanId, "principal_revoked", { principalId });
        principalRevocationRecorded = true;
        onWrite?.();
      });
    },

    recordFollowUp(principalId) {
      guard(() => {
        if (finished) return;
        if (turn.lifecycle && !rootStarted) {
          turn.lifecycle.recordHostEvent("follow_up", principalId);
          return;
        }
        ensureRoot();
        store.appendEvent(rootSpanId, "follow_up", { principalId });
        onWrite?.();
      });
    },

    recordCancellation(principalId, kind = "turn") {
      guard(() => {
        if (finished) return;
        if (turn.lifecycle && !rootStarted) {
          turn.lifecycle.recordCancellation(principalId, kind);
          return;
        }
        ensureRoot();
        if (kind === "turn" && cancelledAt === null) {
          cancelledAt = Date.now();
          cancelledCallIds = [...calls.values()]
            .filter((call) => call.endedAt === null)
            .map((call) => call.toolCallId);
        }
        store.appendEvent(rootSpanId, `${kind}_cancelled`, { principalId });
        onWrite?.();
      });
    },

    recordApplication(result) {
      let recordedId: string | undefined;
      guard(() => {
        if (finished) return;
        ensureRoot();
        const applicationId = crypto.randomUUID();
        // Each exact effect stays below the store's per-event cap, even for a
        // 32-file application with maximum-length targets.
        for (const change of result.changes)
          store.appendEvent(rootSpanId, "brain_application_change", { applicationId, ...change });
        store.appendEvent(rootSpanId, "brain_application", {
          applicationId,
          ok: result.ok,
          code: result.code,
          message: result.message,
          indexed: result.indexed,
          ...(result.indexStatus ? { indexStatus: result.indexStatus } : {}),
          changeCount: result.changes.length,
        });
        recordedId = applicationId;
        onWrite?.();
      });
      return recordedId;
    },

    recordApplicationIndex(outcome) {
      guard(() => {
        if (finished) return;
        ensureRoot();
        // Appended after the application it follows; that record is never rewritten.
        store.appendEvent(rootSpanId, "brain_application_index", {
          ...(outcome.applicationId ? { applicationId: outcome.applicationId } : {}),
          indexed: outcome.indexed,
          ...(outcome.indexError ? { indexError: outcome.indexError.slice(0, 2000) } : {}),
          changeCount: outcome.changes.length,
        });
        onWrite?.();
      });
    },

    recordAskUserResponse(principalId) {
      guard(() => {
        if (finished) return;
        ensureRoot();
        store.appendEvent(rootSpanId, "ask_user_response", { principalId });
        onWrite?.();
      });
    },

    onApprovalDecision(toolUseId, decision, requestKind, principalId, channel, expiry) {
      guard(() => {
        if (decision === "expire") {
          const cause = expiry?.cause ?? "turn_ended";
          const reason = clip(expiry?.reason || "Approval expired", 500);
          const outcome = expiry?.outcome ?? "cancelled";
          // Automatic settlement has no responding principal: record an expiry
          // event and close the span with the truthful cause (#1763). Write-once
          // endSpan prevents a later backend error frame from overwriting it.
          store.appendEvent(toolUseId, "approval_expired", {
            requestKind,
            cause,
            reason,
          });
          traceExpiry(toolUseId, cause, reason);
          store.endSpan(toolUseId, { outcome, reason });
          onWrite?.();
          return;
        }
        if (principalId) {
          // One tool can raise several approval requests. The span-level actor
          // remains the latest responder for compact views, while this
          // append-only event preserves every decision and actor in order.
          // The channel rides beside them only when the client named one, so
          // a decision without it is stored exactly as it always was.
          store.appendEvent(toolUseId, "approval_decision", {
            principalId,
            decision,
            requestKind,
            ...(channel ? { channel } : {}),
          });
          store.patchSpan(toolUseId, { principalId });
        }
        if (decision !== "deny") {
          // Everything before this moment was approval wait, not execution.
          store.patchSpan(toolUseId, { waitUntil: Date.now() });
        } else {
          // The denied outcome lands now — write-once makes the backend's
          // later error tool_result a no-op on this span.
          traceDenial(toolUseId, "user declined");
          store.endSpan(toolUseId, { outcome: "denied", reason: "user declined" });
        }
        onWrite?.();
      });
    },

    recordAutonomousStop() {
      autonomousStop = true;
    },
    recordBudgetStop(reason, errorClass = "budget_exceeded") {
      budgetStop = { reason, errorClass };
    },

    finish(disposition, reason) {
      guard(() => {
        if (finished) return;
        finished = true;
        if (turn.lifecycle && !rootStarted) return;
        ensureRoot();
        // Merged precedence: the buffered result enrichment refines the
        // host's own disposition; the host wins only where the backend said
        // nothing, or explicitly supplies its own failure. Cancellation/timeout
        // are host-owned facts and always win.
        // An auth failure is a failed run even where the runtime's own result
        // frame reports success (the SDK does, with is_error set; #191).
        const outcome: SpanOutcome =
          disposition === "cancelled" || disposition === "timeout"
            ? disposition
            : budgetStop || authFailed || (disposition === "error" && reason !== undefined)
              ? "error"
              : (resultOutcome ?? disposition);
        // A successful autonomous checkpoint can use completed responses;
        // crashes retain its conservative reservation. Ordinary turn errors
        // still retain measured usage when the runtime omits a final receipt.
        if (
          completedUsage &&
          ((autonomousStop && disposition === "cancelled") ||
            (turn.origin !== "autonomous" && disposition === "error"))
        ) {
          const reportedCost = resultUsage?.costUsd;
          resultUsage = usageFromTurnUsage(completedUsage);
          resultAttrs = {
            ...resultAttrs,
            "gen_ai.usage.per_model": completedUsage.perModel,
            "brain.usage.completed_responses": true,
            "brain.usage.at_tool_boundary": atToolBoundary,
            ...(reportedCost != null ? { "brain.usage.reported_cost_usd": reportedCost } : {}),
          };
        }
        const endedAt = Date.now();
        // The host's own reasons are kept as they are. The runtime's result text can repeat what the model read,
        // so a chat that holds Google data keeps a fixed reason in its place (#5537 review F1); the rollup takes the root's.
        const failureReason =
          reason ??
          budgetStop?.reason ??
          (resultFailureReason !== undefined && holdsGoogle()
            ? GOOGLE_CHAT_RUN_ERROR_REASON
            : resultFailureReason);
        store.endSpan(rootSpanId, {
          outcome,
          endedAt,
          usage: resultUsage,
          attrs: {
            ...resultAttrs,
            ...(budgetStop ? { "brain.failure.class": budgetStop.errorClass } : {}),
          },
          ...((outcome === "error" || outcome === "timeout") && failureReason !== undefined
            ? { reason: clip(failureReason, 500) }
            : {}),
        });
        // Anything still open died with the turn.
        // A host-owned reason names why the turn's open work ended, too.
        store.cascadeClose(
          runId,
          "cancelled",
          reason !== undefined ? clip(reason, 500) : `turn ${outcome}`,
        );
        store.rollupRun(runId);
        // Kept now, not only when the status is next read (#254).
        if (outcome === "success" && observedBilling === "subscription") {
          const committed = runtime?.subscriptionProven?.(endedAt);
          if (committed instanceof Promise) writes.after(() => committed);
        }
        onWrite?.();
      });
      // Separately guarded: a classification or storage failure loses the
      // roadblock records, never the turn's own Activity write above.
      if (governanceWrites && !roadblocksRecorded) {
        roadblocksRecorded = true;
        guard(() => {
          // Submitted now, so it classifies exactly the events raised before finish.
          const recorded = governanceWrites.roadblocks(
            {
              turnId: runId,
              sessionId: sessionId ?? null,
              actor: turn.origin === "autonomous" ? "autonomous" : (turn.posture ?? "interactive"),
              model: turn.origin === "autonomous" ? (resultUsage?.model ?? null) : mainModel,
              profile: turn.profile ?? (turn.origin === "autonomous" ? "restricted" : null),
            },
            {
              startedAt,
              endedAt: Date.now(),
              calls: [...calls.values()],
              usage: usageSamples,
              finalUsage:
                turn.origin !== "autonomous" && completedUsage
                  ? { tokens: totalTokens(completedUsage), costUsd: completedUsage.costUsd ?? null }
                  : resultUsage
                    ? { tokens: totalTokens(resultUsage), costUsd: resultUsage.costUsd ?? null }
                    : null,
              outcomeDetail,
              cancelledAt,
              cancelledCallIds,
            },
          );
          writes.after(() => recorded);
        });
      }
    },
  };
}

/** Calls traced per turn for roadblock classification; later calls are not classified. */
const MAX_TRACED_CALLS = 2000;

/**
 * What the classifier needs of a tool input, bounded: the command or target
 * and enough text to tell a retry from a new attempt, never a whole written
 * file held until turn end.
 */
function boundedInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input ?? {})
    .sort()
    .slice(0, 16)) {
    const value = input[key];
    const text =
      typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean"
          ? value
          : safeStringify(value);
    // A command keeps its head and tail, where its program and its output
    // target (`> /tmp/x`) are; other text keeps enough to tell attempts apart.
    out[key] =
      typeof text !== "string"
        ? text
        : key === "command" && text.length > 5120
          ? `${text.slice(0, 4096)}\n${text.slice(-1024)}`
          : key !== "command" && text.length > 1024
            ? text.slice(0, 1024)
            : text;
  }
  return out;
}

/** Enough of a result to classify it: errors print early, exit lines print last. */
function headAndTail(text: string): string {
  return text.length > 6144 ? `${text.slice(0, 4096)}\n...\n${text.slice(-2048)}` : text;
}

/** All tokens of the usage, or null when it reported none. */
function totalTokens(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}): number | null {
  const parts = [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheCreationTokens,
  ];
  return parts.every((n) => n === undefined)
    ? null
    : parts.reduce<number>((sum, n) => sum + (n ?? 0), 0);
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** Cap for recorded tool input/output payload events — roomier than the
 *  500-char outcome-reason clip, still far under the store's 16 KB event cap.
 *  Passed to appendEvent, whose clipping sets the wire `truncated` flag. */
const PAYLOAD_EVENT_CAP = 4096;

/** Tool inputs are arbitrary values: serialization must never take the turn
 *  down with it (BigInt members throw; a toJSON can return undefined). */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
