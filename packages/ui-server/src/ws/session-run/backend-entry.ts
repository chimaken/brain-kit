import { linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sameAuthority } from "@schlessera/brain-ui-sdk/internal";
import { type AdmissionSafetySnapshot } from "@schlessera/brain-ui-sdk/server";
import {
  PROVIDER_RELAY_KEYS_NAME,
  PROVIDER_RELAY_SOCKET_NAME,
  egressWorkerReadPaths,
  heldCustomProviderKeys,
  startProviderRelay,
  workerProfile,
  type ProviderRelayReceipt,
} from "@schlessera/brain-host-runtime/internal";
import { protectedPaths } from "@schlessera/brain-common/internal/protected-paths";
import { FIRST_PARTY_RECIPIENT_ORIGINS } from "../../brain/provider-recipients.js";
import type { BackendBridge, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { ReferenceRecordingError } from "../../brain/reference-acquisition.js";
import { prepareTurnEgress } from "../../brain/turn-egress.js";
import { turnExtractionJudge } from "../../brain/turn-extraction-judge.js";
import {
  BudgetExceeded,
  BudgetUnavailable,
  inferenceBudgetContext,
  inferenceBudgetLimits,
} from "../../brain/turn-budgets.js";
import { createSafetyCollector } from "../../governance/safety-collector.js";
import { sessionTaint } from "../../governance/session-taint.js";
import { withChatFiles } from "../../attachments/context.js";
import {
  googleTurnOf,
  makeBridge,
  settleTurnIndex,
  hasPendingTurnIndex,
  setGoogleInferenceGate,
} from "../bridge.js";
import type { GoogleInferenceGate } from "../bridge-capabilities/context.js";
import { withLocalContext } from "../local-exchanges.js";
import { acceptRequest } from "../recovery.js";
import type { WsHost } from "../host.js";
import {
  isBillingMode,
  type BillingMode,
  type LocalExchange,
} from "@schlessera/brain-ui-sdk/protocol";
import type { GoogleTrainingModelRecipient } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleToolsTurn } from "../../google/host.js";
import { heldProfile, isRelayed, type GovernedAdmission } from "./admission.js";
import type { TurnBudget } from "./budget.js";
import { relayPricedBilling, type RunBilling } from "./billing.js";
import type { TurnRun } from "./types.js";
import { stopTurnForHost } from "../host-stop.js";
import { googleChatMarked } from "../../google/authority.js";
import { handoffInherits } from "../handoff-links.js";

/**
 * Record a new conversation's local exchanges against the session its first
 * turn created, and tell every client whether each one is kept: the client
 * that ran them holds them in a draft that has just become this session.
 */
export function recordDraftExchanges(
  host: WsHost,
  sessionId: string,
  exchanges: readonly LocalExchange[],
): void {
  for (const exchange of exchanges) {
    // Each is answered once it is stored (#2850).
    void (
      host.catalog.recordLocalExchange?.(sessionId, exchange, true) ?? Promise.resolve(false)
    ).then((saved) =>
      host.sendToClients({
        type: "local_exchange_result",
        sessionId,
        exchangeId: exchange.id,
        saved,
        ...(saved ? {} : { reason: "The server could not store it." }),
      }),
    );
  }
}

/** The message's source, recorded in the order the backend receives its text, which is the order replay counts identical texts in. */
function recordSource(run: TurnRun, sessionId: string): void {
  const { text, source, thinkingLevel, files, attachmentFiles } = run.current;
  run.host.catalog.recordMessageSource?.(sessionId, text, source ?? "typed", {
    thinkingLevel,
    turnId: run.turn.turnId,
    files,
    ...(attachmentFiles?.length ? { attachmentFiles } : {}),
  });
}

/**
 * Build the turn's prompt and its event bridge. A resumed session records the
 * message source now; a new one does once session_info names it. Locally
 * answered commands the agent has not seen yet ride on this prompt (#582),
 * taken past the last admission await, so an exchange is only marked carried
 * by a prompt that is actually handed over. The source is recorded for the
 * user's text alone, which is what replay matches once the context is
 * stripped again.
 */
export async function openTurnBridge(
  run: TurnRun,
  admission: GovernedAdmission,
  budget: TurnBudget | undefined,
): Promise<{ prompt: string; bridge: BackendBridge }> {
  const {
    host,
    slot,
    turn,
    backend,
    current,
    recorder,
    failureRecording,
    billing,
    held,
    origin,
    profileId,
    resumeId,
  } = run;
  const { initial } = slot;
  const { text, files, attachmentFiles, work } = current;
  const governedHold = held.governedHold;
  if (resumeId && !current.refusedFollowUp) recordSource(run, resumeId);
  const drafted = slot.draftExchanges;
  slot.draftExchanges = [];
  const prompt =
    initial.replayPrompt !== undefined && turn.turnId === slot.firstTurnId
      ? initial.replayPrompt
      : withLocalContext(withChatFiles(text, files, attachmentFiles), [
          ...drafted,
          ...(current.refusedFollowUp?.exchanges ?? []),
          ...(resumeId ? (host.catalog.takePendingLocalExchanges?.(resumeId) ?? []) : []),
        ]);
  turn.retryPrompt = prompt;
  const { preference } = admission;
  const bridge = await makeBridge(host, turn, {
    promptText: text,
    backendId: backend.id,
    recorder,
    // Only a new conversation waits for its name; a resumed one has it.
    onSessionNamed: resumeId
      ? undefined
      : (sid) => {
          // A new conversation is accepted the moment it has a name,
          // and its turn is already running (#964).
          const revision = acceptRequest(host, sid, turn.requestId, backend.id);
          turn.revision = revision;
          if (revision !== undefined && turn.startedAt !== undefined) {
            host.catalog.dispatchWork?.(sid, revision, turn.turnId, backend.id, turn.startedAt);
          }
          void host.governedTurns?.bindSession(turn.turnId, sid).catch(() => {
            /* Its exposures stay unbound: a later turn treats the session as unrecorded. */
          });
          recordSource(run, sid);
          recordDraftExchanges(host, sid, drafted);
          initial.handoffHooks?.onNamed(sid);
        },
    // A terminal failure is recorded against the session it ended.
    onTerminalFailure: failureRecording.observe,
    // History read after the result waits for the turn's boundary (#3155).
    onTurnResult: failureRecording.resulted,
    // A follow-up's pill label is its turn's request label (#1004).
    promptLabel: () => current.label,
    applicationPolicy: backend.brainApplicationPolicy?.({
      profileId,
      ...(work?.posture === "voice"
        ? { posture: "voice", noGrantSurface: true, enforceAllowedTools: true }
        : {}),
    }),
    protectedPaths: governedHold
      ? [
          ...protectedPaths(governedHold.policy.policy),
          ...(host.journal?.restrictedCheckouts(turn.turnId) ?? []),
        ]
      : undefined,
    workspaceReadOnly: governedHold
      ? !governedHold.sandbox.areas.some(
          (area) => area.name === "workspaces" && (area.mount.writable || area.mount.missing),
        )
      : undefined,
    workerProfile: governedHold
      ? {
          origin,
          actualProfile: heldProfile(run),
          ...(initial.profileDraftId && !resumeId && preference
            ? { draftId: initial.profileDraftId, preference }
            : {}),
        }
      : undefined,
    onUsage: budget?.observeUsage,
    // Read as each result is accounted, so a class the turn's relay reported prices it (#5574).
    pricingContext: {
      get billingMode() {
        return turnBilling(run)?.billingMode;
      },
      get pricingRoute() {
        return billing?.pricingRoute;
      },
      get outputSpeed() {
        return billing?.outputSpeed;
      },
    },
    mainModel: {
      current: () => run.mainModel,
      bind: (model) => {
        if (
          host.journal &&
          governedHold &&
          !host.journal.bindModel(run.turnId, turn.sessionId, model)
        )
          return;
        run.mainModel = model;
        recorder?.setMainModel(model);
      },
    },
    providerMasks: governedHold?.sandbox.providerMasks
      ? {
          folders: governedHold.sandbox.providerMasks.folders,
          policy: governedHold.policy,
          ...(governedHold.typeFolders ? { typeFolders: governedHold.typeFolders } : {}),
          ...(governedHold.sandbox.inferenceRecipient
            ? { recipient: governedHold.sandbox.inferenceRecipient.name }
            : {}),
        }
      : undefined,
    turnData: governedHold?.dataTree
      ? {
          tree: governedHold.dataTree,
          ...(governedHold.startupView ? { view: governedHold.startupView.root } : {}),
        }
      : undefined,
    governance: governedHold
      ? {
          policy: governedHold.policy,
          ...(governedHold.typeFolders ? { typeFolders: governedHold.typeFolders } : {}),
        }
      : undefined,
    // The model provider a Google result would reach (#5127, #5550), read at each Google call, with its generation and changes.
    trainingRecipient: {
      read: () => trainingRecipient(run),
      unclassified: () => run.held.relay?.reported?.billing === null,
      generation: () => relayReports(run).generation,
      watch: (listener) => {
        const { listeners } = relayReports(run);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  });
  const safetyWrites = host.activity?.governanceWrites,
    safetyDb = host.activity?.governanceDb;
  if (safetyWrites && safetyDb) {
    const bindingId = crypto.randomUUID();
    // A handoff carries source context only on its first unresumed turn.
    const handoffSource =
      !resumeId && turn.turnId === slot.firstTurnId
        ? initial.handoffHooks?.sourceSessionId
        : undefined;
    await safetyWrites.safetyBegin({
      bindingId,
      turnId: turn.turnId,
      principalId: turn.principalId ?? null,
      sessionId: resumeId ?? null,
      historyOwnerId: initial.historyOwnerId,
      backendId: backend.id,
      sourceSessionId: handoffSource,
      policyHash: governedHold?.policy.hash ?? null,
      at: Date.now(),
    });
    bridge.inputSafety = createSafetyCollector(safetyDb, safetyWrites, {
      bindingId,
      turnId: turn.turnId,
      backendId: backend.id,
      sessionId: () => turn.sessionId ?? null,
      actor: origin,
      brainPath: host.brainPath,
      shellProxied: () => !!held.turnEgress,
      signal: run.abortController.signal,
      stop: (error) =>
        stopTurnForHost(host, turn, run.turnId, run.abortController, "safety_recording", error),
      onReady: () => recorder?.setSafetyHooked(),
      policyHash: governedHold?.policy.hash ?? null,
      ...(governedHold?.startupView && workerProfile(governedHold.sandbox) !== "governed"
        ? (() => {
            const profile =
              workerProfile(governedHold.sandbox) === "restricted"
                ? ("restricted" as const)
                : ("strict" as const);
            return {
              workerView: {
                profile,
                brainPath: host.brainPath ?? governedHold.sandbox.brain,
                checkpointRoot: governedHold.startupView.root,
                ...(governedHold.sandbox.providerMasks
                  ? { providerMasks: governedHold.sandbox.providerMasks }
                  : {}),
                ...(governedHold.dataTree ? { indexMutable: true } : {}),
                // Restricted workers launch with backend-derived `restricted.readPaths`
                // and no host `maskPaths`; omit both here so paths outside the brain
                // stay "unknown". Strict workers include `egressWorkerReadPaths()`
                // alongside `sandbox.readPaths`.
                ...(profile === "strict"
                  ? {
                      ...(governedHold.sandbox.maskPaths
                        ? { maskPaths: governedHold.sandbox.maskPaths }
                        : {}),
                      ...(governedHold.sandbox.readPaths
                        ? {
                            readPaths: [
                              ...governedHold.sandbox.readPaths,
                              ...egressWorkerReadPaths(),
                            ],
                          }
                        : {}),
                    }
                  : {}),
              },
            };
          })()
        : {}),
      referenceReads: host.referenceTools,
    });
  }
  // A failed update is already on each application's Activity record,
  // and its paths stay queued for the next reader; the turn still ends.
  held.settleIndex = async () => {
    const indexSettle = {
      queuedPaths: 0,
      updates: 0,
      firstAlreadyRunning: false,
      updateMs: 0,
      lastOutcome: null,
    };
    const pending = hasPendingTurnIndex(bridge);
    const end = run.lifecycle?.timer("closing", { pending })("index_settle");
    const observed = () => end?.annotate?.({ indexSettle: { ...indexSettle } });
    if (!pending) observed();
    try {
      await settleTurnIndex(
        bridge,
        end ? { turnId: turn.turnId, stats: indexSettle, observed } : undefined,
      );
      end?.();
    } catch {
      /* Failed flush remains queued; the step stays unended. */
    }
  };
  const fallback = governedHold?.sandbox.fallbackReason;
  if (fallback) {
    const match = /Error: (.+?) is (?:a )?(symlink|hardlinked)/.exec(fallback);
    if (match || fallback.includes("another mount"))
      host.activity?.governance?.({
        kind: "strict_fallback",
        payload: {
          path: match?.[1] ?? ".",
          reason: match?.[2] === "symlink" ? "symlink" : match ? "hardlink" : "mount_point",
        },
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        actor: origin,
        model: run.mainModel,
        profile: "strict",
      });
  }
  return { prompt, bridge };
}

/**
 * The model provider a Google result would reach (#5127, #5550): the backend,
 * and the one origin its host inference relay reported forwarding to with the
 * billing class of what it sends there (#5573). Both come from that one
 * report of what the turn actually sends to, never from a profile: a resumed
 * pi session runs its saved model, whatever the pin. Null until the relay
 * reports, for good once two reports disagree, and while the relay's
 * credential has no class (#5573), so a turn that is not on the relay, or
 * whose credential's class cannot be told, sends no Google result. The
 * vendor name is display only.
 */
function trainingRecipient(run: TurnRun): GoogleTrainingModelRecipient | null {
  const reported = run.held.relay?.reported;
  if (!reported || reported.billing === null) return null;
  const { origin, billing } = reported;
  return {
    kind: "model",
    backend: run.backend.id,
    origin,
    billing,
    vendor: Object.hasOwn(FIRST_PARTY_RECIPIENT_ORIGINS, origin)
      ? FIRST_PARTY_RECIPIENT_ORIGINS[origin]!
      : null,
  };
}

/**
 * The billing the turn is priced by (#5574): its profile's until its relay
 * reports, then the class of the credential the relay sends
 * (`relayPricedBilling`), the same report that names its training recipient.
 */
function turnBilling(run: TurnRun): RunBilling {
  return relayPricedBilling(run.billing, run.held.relay?.reported);
}

/** The turn's relay reports, created with the first reader. */
function relayReports(run: TurnRun): NonNullable<TurnRun["held"]["relay"]> {
  return (run.held.relay ??= { reported: undefined, generation: 0, listeners: new Set() });
}

/**
 * Record the relay's report: the first one stands, and a different later one,
 * or one that is not an origin and a billing class (or null for a credential
 * with no class, #5573), leaves the turn with none for good. Each change
 * moves the generation and tells every listener, so an open training warning
 * is withdrawn and a pending admission lapses (#5550), and reprices the run
 * (#5574).
 */
function relayReported(run: TurnRun, origin: unknown, billing: unknown): void {
  const relay = relayReports(run);
  const valid =
    typeof origin === "string" && (billing === null || isBillingMode(billing))
      ? { origin, billing }
      : null;
  const current = relay.reported;
  const next =
    current === undefined
      ? valid
      : current && valid && current.origin === valid.origin && current.billing === valid.billing
        ? current
        : null;
  if (next === current) return;
  relay.reported = next;
  relay.generation++;
  // The run is priced by what the relay sends, not the profile the turn names (#5574).
  run.recorder?.setBillingMode(turnBilling(run)?.billingMode);
  for (const listener of [...relay.listeners]) {
    try {
      listener();
    } catch {
      /* One listener never stops another. */
    }
  }
}

/**
 * The chats whose history this turn's model requests carry (#5547): its own,
 * read at each request so a new chat counts once it is named, and on a
 * handoff's first turn the source, whose summary its prompt holds.
 */
function historySessions(run: TurnRun): string[] {
  const { turn, slot, resumeId } = run;
  const source =
    !resumeId && turn.turnId === slot.firstTurnId
      ? slot.initial.handoffHooks?.sourceSessionId
      : undefined;
  return [
    ...new Set(
      [turn.sessionId ?? resumeId, source].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
}

/**
 * Whether any of `sessions` holds Google data now (#5612 item 23, part A2's
 * review F6): its marks, read from the server database and the training
 * host's marker reader where the host has them, or what a handoff
 * destination inherited while no write recorded its link. A host with no
 * reader cannot say, which counts as holding them. Throws when unreadable.
 */
function holdsGoogleData(host: WsHost, sessions: readonly string[]): boolean {
  const db = host.activity?.governanceDb,
    history = host.googleHistory;
  return sessions.some(
    (sessionId) =>
      (!db && !history) ||
      (db !== undefined && googleChatMarked(db, sessionId)) ||
      (history !== undefined && history.accounts(sessionId).length > 0) ||
      handoffInherits(host, sessionId).length > 0,
  );
}

/**
 * The turn the training gate decides its inference under (#5547): the
 * bridge's own Google turn, the one each Gmail call runs under, or for a
 * backend without the host Google tools a turn that names no recipient.
 */
function historyTurn(run: TurnRun, bridge: BackendBridge): GoogleToolsTurn {
  const own = googleTurnOf(bridge)?.();
  if (own) return own;
  const { turn, abortController, origin } = run;
  return {
    turnId: turn.turnId,
    principalId: turn.principalId ?? "",
    sessionId: () => turn.sessionId ?? run.resumeId ?? null,
    signal: abortController.signal,
    posture: origin,
    policy: () => null,
    routing: async () => "recipient_unproven" as const,
    tainted: () => true,
    trainingRecipient: () => null,
  };
}

/** Why a turn did not start: its chat holds Google results that no recipient this host can name may receive (#5547). */
export class GoogleHistoryRefused extends Error {
  constructor(reason: string) {
    super(
      `This chat holds Google results, and this turn's model provider cannot be named or is not confirmed to receive them, so nothing was sent to it (${reason}).`,
    );
    this.name = "GoogleHistoryRefused";
  }
}

/**
 * A turn no relay carries sends its chat's history to a model provider the
 * host cannot name (#5547), so a chat that holds Google results refuses it
 * before it starts. One whose chat holds none starts as before.
 */
async function refuseUnrelayedGoogleHistory(run: TurnRun, bridge: BackendBridge): Promise<void> {
  const history = run.host.googleHistory;
  if (!history) return;
  const refusal = await history.admit(historyTurn(run, bridge), historySessions(run));
  if (refusal) throw new GoogleHistoryRefused(refusal.reason ?? refusal.code);
}

/**
 * A governed or strict Claude or pi turn gets its own proxy and the host
 * inference relay (#1665). Admission already refused a turn whose startup
 * view is not on managed native storage (#3314). The CLI's
 * paid providers reach the network only through this relay, which holds
 * their keys, shares the turn's egress admission and meters each request on
 * the turn (#1673).
 */
export async function prepareRelayedEgress(
  run: TurnRun,
  bridge: BackendBridge,
  budget: TurnBudget | undefined,
): Promise<void> {
  const { host, turn, backend, abortController, held, stops, origin, recorder } = run;
  const governedHold = held.governedHold;
  const relayed = isRelayed(backend);
  if (governedHold?.sandbox.inferenceRecipient && !relayed)
    throw new Error(
      "This turn's provider folders were admitted for a recipient its inference relay cannot enforce; retry the turn.",
    );
  if (!governedHold || !relayed) return refuseUnrelayedGoogleHistory(run, bridge);
  const governance = host.activity?.governance,
    governanceWrites = host.activity?.governanceWrites;
  const inferenceGate = host.googleHistory
    ? googleHistoryGate(run, bridge, host.googleHistory)
    : undefined;
  // The turn every relayed attempt and judge call is metered on, fixed now: a late report never lands on a later turn.
  const relayTurnId = turn.turnId;
  const observeAttempt = (attempt: ProviderRelayReceipt) => {
    if (!host.budgets) return;
    try {
      budget!.write(
        host.budgets.observeProvider(relayTurnId, attempt).then((result) => {
          if (!result || stops.budget || abortController.signal.aborted || turn.cancelled) return;
          // A crossed block refuses each further relayed request (ruling D3 on
          // #1673); the agent's next completed response, which sees the same
          // scopes, stops the turn as any usage over a block does.
          budget!.warn(result.warnings);
        }),
      );
    } catch {
      if (!stops.budget) budget!.unavailable();
    }
  };
  // The extraction judge (#4089), present only while the policy turns it on.
  const extractionJudge = turnExtractionJudge({
    client: host.extractionJudge,
    policy: governedHold.policy.policy,
    turnId: relayTurnId,
    sessionId: () => turn.sessionId ?? null,
    ...(host.governedTurns ? { exposures: (ids) => host.governedTurns!.exposures(ids) } : {}),
    ...(governedHold.typeFolders ? { typeFolders: governedHold.typeFolders } : {}),
    budgets: host.budgets,
    observe: observeAttempt,
    // The chats whose history this turn carries, as its inference check reads them (#5612 item 23), whatever the
    // host's training host (part A2's review F6).
    googleData: () => holdsGoogleData(host, historySessions(run)),
    stopped: () =>
      abortController.signal.aborted
        ? "The turn was stopped."
        : ((stops.budget as Error | undefined)?.message ?? null),
  });
  await host.originTrust?.refresh?.(abortController.signal);
  abortController.signal.throwIfAborted();
  held.turnEgress = await prepareTurnEgress({
    policy: governedHold.policy.policy,
    bridge,
    controller: abortController,
    stop: (error) =>
      stopTurnForHost(host, turn, run.turnId, abortController, "egress_record", error),
    turnId: turn.turnId,
    sessionId: () => turn.sessionId ?? null,
    model: () => run.mainModel,
    networkRefusal: (toolUseId) => host.coordinator.networkRefusal(turn.turnId, toolUseId),
    settleSiblings: (predicate, scope, reason, excludeToolUseId, grantedClasses) =>
      host.coordinator.settleSiblingNetworkApprovals(
        turn.sessionId ?? null,
        turn.turnId,
        excludeToolUseId,
        predicate,
        scope,
        reason,
        grantedClasses,
      ),
    onGrantsChanged: (sessionId) => host.broadcastNetworkGrants(sessionId),
    emitStandingReceipt: ({ connectionId, scope, reason }) => {
      host.sendToCapable("toolResolution", {
        type: "tool_resolution",
        toolUseId: `grant:${connectionId}`,
        outcome: "granted",
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        turnId: turn.turnId,
        networkScope: scope,
        grantedByGrant: true,
        reason,
      });
    },
    trust: host.originTrust,
    profile: heldProfile(run),
    origin,
    policyHash: governedHold.policy.hash,
    brainPath: host.brainPath,
    // A record's commit failure stops the turn, as a synchronous one did (#2850).
    ...(governanceWrites
      ? {
          record: (event: Parameters<typeof governanceWrites.record>[0]) =>
            governanceWrites.record(event),
          governanceWrites,
        }
      : governance
        ? { record: (event: Parameters<typeof governance>[0]) => governance(event) }
        : {}),
    ...(host.activity?.governanceDb ? { governanceDb: host.activity.governanceDb } : {}),
    ...(extractionJudge ? { extractionJudge } : {}),
    // Before each model request (#5547): the Google results the chat already holds reach the turn's recipient only
    // under a confirmation for each account, asked for on screen first; the request is refused otherwise.
    ...(inferenceGate ? { inferenceAdmission: inferenceGate } : {}),
  });
  // The worker reaches the network only through this proxy, which taints on
  // its first admitted connection: shell commands no longer pass through the
  // command classifier (#3429).
  recorder?.setEgressProxied();
  const egress = held.turnEgress,
    hold = governedHold;
  // The same check binds every relay this turn lends its model to (#5547 review F3): pi's web search included.
  if (inferenceGate) setGoogleInferenceGate(bridge, inferenceGate);
  const safety = bridge.admissionSafety,
    signal = abortController.signal;
  const recorderCurrent = () =>
    !signal.aborted &&
    (!governanceWrites || governanceWrites.recordingAvailable(turn.turnId, turn.sessionId ?? null));
  const recordingMessage = "Input recording is unavailable; the turn was stopped.";
  const unavailable = {
    allowed: false as const,
    cause: "egress_unavailable" as const,
    message: recordingMessage,
  };
  const changedMessage = "Safety or authority changed before admission.";
  // Keep the final read in the caller's continuation. The budget check may
  // run before a metered operation exists, and may itself wait for SQLite.
  function* pendingRecording(
    before: AdmissionSafetySnapshot | undefined,
    callerSignal: AbortSignal = signal,
  ) {
    yield* safety?.pendingRecording?.(before, callerSignal) ?? [];
  }
  const recordingRefusal = (before?: AdmissionSafetySnapshot) => {
    const now = safety?.read();
    if (
      now &&
      (!sameAuthority(now, before) ||
        (!now.recordingAvailable && now.operationRecordingAvailable === true))
    )
      return { allowed: false as const, cause: "safety_changed" as const, message: changedMessage };
    if (!recorderCurrent() || (now && !now.recordingAvailable))
      return {
        allowed: false as const,
        ...(now ? { cause: "egress_unavailable" as const } : {}),
        message: recordingMessage,
      };
    return null;
  };
  if (held.referenceTurn)
    host.referenceTools?.attachEgress(turn.turnId, turn.principalId!, {
      egress,
      *pendingRecording(callerSignal) {
        let refusal;
        try {
          const before = safety?.read();
          if (!before || before.recordingAvailable) return;
          yield* pendingRecording(
            before,
            callerSignal ? AbortSignal.any([signal, callerSignal]) : signal,
          );
          refusal = recordingRefusal(before);
        } catch {
          refusal = unavailable;
        }
        if (refusal) throw new ReferenceRecordingError(refusal.message);
      },
      current() {
        try {
          return !recordingRefusal();
        } catch {
          return false;
        }
      },
    });
  held.providerRelay = startProviderRelay({
    egress,
    ...(host.cliProviderOrigins ? { origins: host.cliProviderOrigins } : {}),
    admit: async () => {
      try {
        const before = safety?.read();
        for (const wait of pendingRecording(before)) await wait;
        const initial = recordingRefusal(before);
        if (initial) return initial;
        if (stops.budget) return { allowed: false, message: stops.budget.message };
        if (!host.budgets) return { allowed: true };
        let blocked;
        try {
          blocked = await host.budgets.providerAdmission(relayTurnId, hold.policy.policy);
        } catch {
          return { allowed: false, message: new BudgetUnavailable().message };
        }
        for (const wait of pendingRecording(before)) await wait;
        const final = recordingRefusal(before);
        if (final) return final;
        const stopped = stops.budget as Error | undefined;
        if (stopped) return { allowed: false, message: stopped.message };
        return blocked
          ? { allowed: false, message: new BudgetExceeded(blocked, "mid_turn").message }
          : { allowed: true };
      } catch {
        return unavailable;
      }
    },
    observe: observeAttempt,
  });
  linkSync(held.providerRelay.socketPath, join(egress.dir, PROVIDER_RELAY_SOCKET_NAME));
  const customKeys = heldCustomProviderKeys(host.cliProviderOrigins);
  if (customKeys.length)
    writeFileSync(join(egress.dir, PROVIDER_RELAY_KEYS_NAME), `${customKeys.join("\n")}\n`, {
      mode: 0o640,
    });
}

/**
 * The relay's per-request check (#5547): the chats' markers read and decided again for each model request, and
 * again, synchronously, at its dispatch (#5547 review F4).
 */
function googleHistoryGate(
  run: TurnRun,
  bridge: BackendBridge,
  history: NonNullable<TurnRun["host"]["googleHistory"]>,
): GoogleInferenceGate {
  const turn = historyTurn(run, bridge);
  const reason = (refusal: { code: string; reason: string | null } | null) =>
    refusal ? (refusal.reason ?? refusal.code) : null;
  return {
    admit: async () => reason(await history.admit(turn, historySessions(run))),
    holds: () => reason(history.holds(turn, historySessions(run))),
  };
}

/** The request the backend's startTurn receives for this admitted turn. */
export function turnRequest(run: TurnRun, prompt: string, bridge: BackendBridge): StartTurnRequest {
  const {
    host,
    turn,
    current,
    abortController,
    held,
    workerIdentity,
    turnId: scopeTurnId,
    profileId,
    resumeId,
  } = run;
  const { attachments, client, thinkingLevel, work } = current;
  const { governedHold, turnEgress, worktreeGeneration, referenceViews } = held;
  // The session's recorded untrusted input, read live by outward admission and the note (G6).
  const governanceDb = host.activity?.governanceDb;
  const commandPolicy =
    governedHold?.sandbox.commandPolicy && governanceDb
      ? {
          ...governedHold.sandbox.commandPolicy,
          // A taint submitted to the write worker counts before it commits (#2850).
          taint: () =>
            host.activity?.governanceWrites
              ? host.activity.governanceWrites.taint(turn.turnId, turn.sessionId ?? null)
              : sessionTaint(governanceDb, turn.turnId, turn.sessionId ?? null),
        }
      : governedHold?.sandbox.commandPolicy;
  return {
    applicationAuthority: "server",
    startupTiming: run.lifecycle?.startupTiming,
    ...(host.journal && governedHold
      ? {
          persistClaudeMemory: (change, save) =>
            host.journal!.persistClaudeMemory(turn.turnId, change, save),
        }
      : {}),
    ...(governedHold?.startupView ? { workerStartupView: governedHold.startupView } : {}),
    ...(host.scope && governedHold
      ? { workerStarted: (worker) => host.scope!.workerStarted(scopeTurnId, worker) }
      : {}),
    ...(host.journal && governedHold
      ? {
          toolExecution: (toolUseId, path) =>
            host.journal!.toolExecuted(scopeTurnId, toolUseId, path),
        }
      : {}),
    // Only a turn the host prepared a relay's egress for can have one to report (#5550).
    ...(turnEgress
      ? {
          inferenceRelayOrigin: (origin: string, billing: BillingMode | null) =>
            relayReported(run, origin, billing),
        }
      : {}),
    ...(governedHold
      ? {
          workerSandbox: {
            ...governedHold.sandbox,
            ...(commandPolicy ? { commandPolicy } : {}),
            ...(turnEgress ? { egress: turnEgress } : {}),
            ...(worktreeGeneration ? { worktrees: { source: worktreeGeneration.path } } : {}),
            ...(referenceViews ? { references: referenceViews } : {}),
            noteFacts: {
              ...governedHold.sandbox.noteFacts,
              ...(workerIdentity ? { identity: workerIdentity } : {}),
              history: {
                journal: Boolean(
                  host.journal && host.journal.summary(turn.turnId).state === "recording",
                ),
                userRevert: Boolean(
                  host.turnReverts &&
                  host.journal &&
                  host.journal.summary(turn.turnId).state === "recording" &&
                  work?.posture !== "voice",
                ),
              },
            },
          },
          workerLock: host.workerLock,
        }
      : {}),
    prompt,
    ...(host.budgets && governedHold
      ? {
          maxBudgetUsd: host.budgets.remaining(turn.turnId),
          sessionBudgetLimits: inferenceBudgetLimits(host.budgets.receipt(turn.turnId)),
          budgetContext: inferenceBudgetContext(host.budgets.receipt(turn.turnId)),
        }
      : {}),
    attachments,
    sessionId: resumeId,
    profileId,
    // The session's stored speed, the same on every turn of it (#4310).
    ...(turn.outputSpeed ? { outputSpeed: turn.outputSpeed } : {}),
    signal: abortController.signal,
    // The budget this very timer enforces, so the backend can put the
    // real number in front of the model instead of it finding the cap
    // mid-flight.
    turnBudgetMs: host.turnTimeoutMs,
    bridge: turnEgress?.bridge ?? bridge,
    turnId: turn.turnId,
    ...(client ? { client } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    // A new turn started by voice runs the voice posture: the backend's
    // named voice allowlist, enforced, with no surface that could grant
    // a card (docs/decisions/voice-permission.md). A backend without a
    // voice posture refuses the turn. A follow-up joining an ordinary
    // turn never gets here, so that turn keeps its posture.
    ...(work?.posture === "voice"
      ? { posture: "voice" as const, enforceAllowedTools: true, noGrantSurface: true }
      : {}),
  };
}
