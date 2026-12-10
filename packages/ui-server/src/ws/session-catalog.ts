import {
  dialogueOwner,
  ownerRecord,
  readDialogue,
  hasUnretainedVoice,
  type PendingDialogueEpoch,
  type ActiveDialogueEpoch,
  type DialogueOpen,
  type DialogueAppend,
  type DialogueOwner,
  type DialogueTarget,
} from "./dialogue-storage.js";
import { sameAccount } from "../middleware/account-partition.js";
import {
  createActivityStore,
  priceUsage,
  type ActivityStore,
  type AwaitableActivityStore,
  type RollupPricing,
} from "../activity/store.js";
import type { ActivityPricingConfig } from "../activity/store-writes.js";
import { createModelPricing } from "../pricing/model-pricing.js";
import { resolveStandalonePricingConfig } from "../config/env.js";
import type { ClaudeUsageEvidence } from "./claude-usage-accounting.js";
import type { BillingMode, OutputSpeed, PricingRoute } from "@schlessera/brain-ui-sdk/protocol";
import { isOutputSpeed } from "@schlessera/brain-ui-sdk/protocol";
import { pricingForSpeed } from "../pricing/fast-output.js";
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import type {
  ClientChatMessage,
  TurnFailure,
  ServerRetryReceipt,
  LocalExchange,
  MessageSource,
  ServerResultMessage,
  SessionHistoryMessage,
  ThinkingLevel,
  StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { stateRoomObservationSchema } from "@schlessera/brain-ui-sdk/schemas";

import { attachMessageSources } from "./message-sources.js";
import { loadLocalExchanges, type LocalExchangeRecord } from "./local-exchanges.js";

import { loadConversation } from "./conversation-storage.js";
import type { HostChatStore } from "./chat-store-cleanup.js";
import {
  authorizedToRetire,
  chatRetirement,
  retirableBy,
  isRetired,
  resolveChat,
  unfinishedChatRetirements,
  type ChatRetirementStatus,
  type ChatStore,
  type ChatStoreOutcome,
  type ChatTarget,
  type RetireChatInput,
  type RetireChatResult,
  type RetiredChatIdentities,
} from "./chat-lifecycle.js";
import * as retries from "./retry-requests.js";
import * as work from "./session-work.js";
import { attachTurnFailures, type RecordedTurnFailure } from "./turn-failures.js";
import * as writes from "./session-catalog-writes.js";
import type { HandoffProvenance } from "./session-catalog-writes.js";
import {
  procedureCaller,
  trackedCaller,
  trackPendingEffect,
  type ProcedureCall,
  type SqliteWriter,
} from "../db/write-worker.js";
import type { GovernanceEventInput } from "../governance/events.js";
import {
  createGovernanceWrites,
  refusalSettlement,
  type GovernanceWrites,
} from "../governance/event-writes.js";

/**
 * Persistence seam for session ownership + accounting. The ws coordinator only
 * talks to this interface — swapping the store means implementing its
 * methods, not editing the turn loop.
 */
export interface SessionCatalog {
  /** Host identity persistence, never an executable replay queue. */
  dialogueOwnerForConversation?(conversationId: string, principalId: string): DialogueOwner | null;
  dialogueOwnerForId?(ownerId: string, principalId: string): DialogueOwner | null;
  dialogueOwnerForSession?(sessionId: string): DialogueOwner | null;
  /** Whether `principalId` may receive this owner's retained history: a login of its account (#3963). */
  dialogueAudience?(owner: DialogueOwner, principalId: string): boolean;
  dialogueClose?(
    conversationId: string,
    principalId: string,
    epoch: number,
    partial: boolean,
  ): Promise<void>;
  dialogueOpen?(input: DialogueOpen): Promise<DialogueOwner>;
  dialogueAppend?(
    input: DialogueAppend,
  ): Promise<import("@schlessera/brain-ui-sdk/protocol").DialogueRecord>;
  dialogueBind?(
    conversationId: string,
    principalId: string,
    sessionId: string,
  ): Promise<DialogueOwner | null>;
  dialogueRead?(
    principalId: string,
    target: DialogueTarget,
  ): Promise<import("@schlessera/brain-ui-sdk/protocol").DialoguePage | null>;
  /**
   * Retire one chat's identities permanently (#3228). `busy` is the host's
   * judgement of live effect holders over the chat's current identity set,
   * asked at submission after ownership is known; a busy chat refuses before
   * retirement. Authority, ownership, generation and adoption are decided
   * again in the serialized writer. Removes no content and never reports a
   * completed deletion by itself.
   */
  retireChat?(
    input: RetireChatInput,
    busy: (identities: RetiredChatIdentities) => boolean,
  ): Promise<RetireChatResult>;
  /** A retirement's non-content outcome for its owner, or null. */
  chatRetirement?(operationId: string, principalId: string): Promise<RetireChatResult | null>;
  /** A selected store owner's cleanup report under the retirement's intent. */
  recordChatCleanup?(
    lifecycleId: string,
    store: ChatStore,
    outcome: Exclude<ChatStoreOutcome, "pending">,
  ): Promise<ChatRetirementStatus>;
  /** A host store removes its copies of a retired chat and records the read-back outcome (#3230). */
  cleanChatStore?(lifecycleId: string, store: HostChatStore): Promise<ChatRetirementStatus>;
  /** Retirements some selected store has not confirmed yet, for restart reconciliation (#3230). */
  unfinishedChatRetirements?(): Promise<ReturnType<typeof unfinishedChatRetirements>>;
  /** Whether a chat identity is retired. Readers treat a retired chat as absent. */
  chatRetired?(target: ChatTarget | { conversationId: string }): boolean;
  saveConversationEpoch?(
    state: import("./conversation-storage.js").StoredConversationEpoch,
  ): Promise<void>;
  saveConversationTask?(
    principalId: string,
    receipt: import("@schlessera/brain-ui-sdk/protocol").ConversationWorkReceipt,
    facts?: string,
  ): Promise<void>;
  loadConversation?(
    id: string,
    principalId: string,
  ): Promise<import("./conversation-storage.js").StoredConversation | null>;
  /** Claude cumulative totals are evidence only; returns this turn's priced
   * completed responses and retains newly measured unstreamed usage once. */
  accountClaudeUsage?(
    sessionId: string,
    backendId: string,
    turnId: string,
    evidence: ClaudeUsageEvidence,
    resumed: boolean,
    context?: {
      billingMode?: BillingMode;
      pricingRoute?: PricingRoute;
      principalId?: string;
      outputSpeed?: "fast";
    },
  ): number | undefined;

  recordStateRoom?(sessionId: string, observation: StateRoomObservation): void;
  readStateRoom?(sessionId: string): StateRoomObservation | undefined;
  /** Scratch links in backend-persisted answers, before next-turn pruning. */
  recordScratchPins?(
    sessionId: string,
    backendId: string,
    messages: SessionHistoryMessage[],
  ): boolean | void | Promise<boolean | void>;
  /** Observed terminal metadata at its backend-normalized assistant position. */
  recordTurnFailure?(
    sessionId: string,
    backendId: string,
    record: RecordedTurnFailure,
  ): boolean | void | Promise<boolean | void>;
  attachTurnFailures?(
    sessionId: string,
    messages: SessionHistoryMessage[],
  ): SessionHistoryMessage[];
  /**
   * Settles once every catalog write submitted before it has settled
   * (#2850): a reader that joins committed rows onto history awaits it.
   */
  settled?(): Promise<void>;
  /**
   * Settles once every catalog write submitted before this call has settled
   * (committed, failed or not recorded: no row is promised), its governance
   * events, bindings and requested retirements included (#5115), and never
   * follows a write submitted after it (#3763). An earlier write that stalls
   * still holds it; only later writes are excluded.
   */
  submitted?(): Promise<void>;
  /**
   * Record an accepted request and return its revision (#964), or null when
   * none could be assigned. `settled` hears whether it was stored. Never
   * throws: acceptance must not fail a turn.
   */
  acceptWork?(
    sessionId: string,
    requestId: string | null,
    backendId: string | null,
    settled?: (stored: boolean) => void,
  ): number | null;
  /** Record the turn that runs the request accepted at `revision`. */
  dispatchWork?(
    sessionId: string,
    revision: number,
    turnId: string,
    backendId: string,
    startedAt: number,
  ): void;
  /** The latest accepted request, or null. Throws when the read fails. */
  latestWork?(sessionId: string): work.AcceptedWork | null;
  /** Whether the catalog holds a row for this session. Throws when the read fails. */
  hasSession?(sessionId: string): boolean;
  /** Observed position of a finished turn's last answer (#964). */
  recordTurnBoundary?(
    sessionId: string,
    backendId: string,
    boundary: work.TurnBoundary,
  ): boolean | void | Promise<boolean | void>;
  /** Replayed history with host-proven turn ids joined onto the answers that ended each turn. */
  attachTurnBoundaries?(
    sessionId: string,
    messages: SessionHistoryMessage[],
  ): SessionHistoryMessage[];
  /** The provider/profile a stored session is pinned to, or null. */
  getStoredProviderId(sessionId: string): string | null;
  /** The speed a session started with; null predates the choice (#4310). */
  getStoredOutputSpeed?(sessionId: string): OutputSpeed | null;
  saveRetryRequest?(
    sessionId: string,
    turnId: string,
    principalId: string,
    request: ClientChatMessage,
    prompt: string,
    failure: TurnFailure,
  ): boolean;
  clearRetryRequest?(sessionId: string): void;
  /** Required to advertise Retry for file-backed requests; reads precede reservation. */
  peekRetry?(sessionId: string): retries.RetainedRetry | null;
  /** @internal How many sessions' in-process retry state is held (#5263). */
  retryStateSessions?(): number;
  reserveRetry?(
    sessionId: string,
    failedTurnId: string,
    requestId: string,
    principalId: string,
    expectedPrompt?: string,
  ): Promise<{ receipt: ServerRetryReceipt; request?: ClientChatMessage; prompt?: string }>;
  refuseRetry?(
    sessionId: string,
    requestId: string,
    principalId: string,
    message: string,
  ): Promise<ServerRetryReceipt>;
  retryReceipt?(sessionId: string, requestId: string, principalId: string): ServerRetryReceipt;
  attachRetryRequest?(
    sessionId: string,
    messages: SessionHistoryMessage[],
  ): SessionHistoryMessage[];
  /** The backend that owns a stored session, or null for legacy/unknown rows. */
  getStoredBackendId(sessionId: string): string | null;
  /**
   * Persist session ownership as soon as `session_info` names the session,
   * with zero cost/turn deltas — the terminal `result` adds the accounting.
   * Without this, a failed or cancelled first turn left the transcript
   * unowned.
   */
  persistSessionStub(
    sessionId: string,
    promptText: string,
    providerId: string | null,
    backendId: string,
    /**
     * The authenticated principal whose typed request created the session
     * (#3337). Recorded as its content-free owner binding only when this call
     * creates the session's row; omitted for resumes and host work.
     */
    ownerPrincipalId?: string,
    creatorTurnId?: string,
    /** A new session's speed (#4310), in the same write as its row; the first stored speed is kept. */
    outputSpeed?: OutputSpeed,
  ): void;
  /** Persist session accounting on the terminal `result` frame. */
  persistSession(
    msg: ServerResultMessage,
    promptText: string,
    providerId: string | null,
    backendId: string,
  ): void;
  /**
   * Record how a user message was produced, at the moment its text is handed
   * to the backend for a known session, so replay can say so again. Optional
   * so a catalog written before it still type-checks; without it every
   * replayed message reads as typed.
   */
  recordMessageSource?(
    sessionId: string,
    text: string,
    source: MessageSource,
    effort?: {
      thinkingLevel?: ThinkingLevel;
      turnId: string;
      files?: import("@schlessera/brain-ui-sdk/protocol").SharedFileMeta[];
      attachmentFiles?: import("../attachments/context.js").MessageAttachment[];
    },
  ): void;
  recordEffectiveThinkingLevel?(sessionId: string, turnId: string, level: ThinkingLevel): void;
  /** Replayed history with each user message's recorded source joined on. */
  attachMessageSources?(
    sessionId: string,
    messages: SessionHistoryMessage[],
    strict?: boolean,
  ): SessionHistoryMessage[];
  /**
   * Keep a locally answered command (`/stats`) as part of the session
   * (#582). `delivered` means the prompt carrying its context is being
   * handed over now. Returns whether it is stored. Optional like the source
   * seam: without it the exchange stays on the client that ran it.
   */
  recordLocalExchange?(
    sessionId: string,
    exchange: LocalExchange,
    delivered: boolean,
  ): Promise<boolean>;
  /** The exchanges no prompt has carried yet, marked as carried by the one being handed over. */
  takePendingLocalExchanges?(sessionId: string): LocalExchange[];
  /** Every exchange recorded for the session, for replay. */
  loadLocalExchanges?(sessionId: string): LocalExchangeRecord[];
  /**
   * Link a handoff destination to its source and its client-minted key
   * (#61), with what it inherited when the handoff started (#5547, #5126).
   * Called once `session_info` names the destination. Settles false when it
   * could not be stored.
   */
  recordHandoff?(
    sessionId: string,
    handoffId: string,
    sourceSessionId: string,
    sourceTurns: number | null,
    inherited: HandoffProvenance,
  ): Promise<boolean>;
  /** What a handoff from `sourceSessionId` inherits now: its Google marks and note record. Throws when unreadable. */
  handoffProvenance?(sourceSessionId: string): HandoffProvenance;
  /**
   * Whether `sessionId` is a handoff destination (its first message's
   * recorded source) that no write linked to its source and that holds no
   * mark for an account the host did not record (#5612 part A2's review F2):
   * how one is found again after a restart. Throws when unreadable.
   */
  unlinkedHandoff?(sessionId: string): boolean;
  /** Mark such a destination as holding Google data from an unknown account. Settles false when not stored. */
  recordUnknownHandoff?(sessionId: string): Promise<boolean>;
  /** The destination already created for a handoff key, or null. */
  findHandoff?(handoffId: string): string | null;
  /**
   * Add a run's cost to a session's total without counting a turn: the
   * handoff preparation summary (#61) is spent on its source session but is
   * not a turn of its conversation. Unknown cost adds nothing.
   */
  addSessionCost?(sessionId: string, costUsd: number): void;
  /**
   * The pill label stored for a session (#1004) and the hash of the text it
   * was written from, or null. Never throws: a failed read is no label.
   */
  sessionLabel?(sessionId: string): { label: string; source: string } | null;
  /** Store a session's pill label and its source hash; a missing row stores nothing. */
  saveSessionLabel?(sessionId: string, label: string, source: string): void;
  /**
   * Attach the turn's governance events recorded before its session had a
   * catalog row (#1651). Called once `session_info` has persisted the row.
   * Never throws.
   */
  bindGovernanceEvents?(turnId: string, sessionId: string): void;
  /**
   * Keep one governance event (#1651) with the session history. An invalid
   * event or a failed write is logged, never thrown: a record must not fail
   * the turn it describes.
   */
  recordGovernanceEvent?(event: GovernanceEventInput): void;
}

/** SQLite-backed catalog over the app's own database (injected by createApp). */
export function createSessionCatalog(
  db: () => Database,
  log?: Logger,
  scratchPins?: {
    record(sessionId: string, backendId: string, messages: SessionHistoryMessage[]): void;
  },
  accounting?: {
    pricing: RollupPricing;
    store: AwaitableActivityStore;
    governance?: Pick<GovernanceWrites, "record" | "bind">;
    /** Where catalog rows commit: the app's write worker (#2850). Absent, they commit on `db` at once. */
    writer?: SqliteWriter;
    pricingConfig?: ActivityPricingConfig;
  },
): SessionCatalog {
  let accountingDeps = accounting;
  // Governance rows commit on the write worker when the app has one (#2850).
  let governanceWrites = accounting?.governance;
  const governance = () => (governanceWrites ??= createGovernanceWrites(db()));
  const getAccounting = () =>
    (accountingDeps ??= (() => {
      const pricing = createModelPricing(resolveStandalonePricingConfig());
      return { pricing, store: createActivityStore(db(), { pricing }) };
    })());
  // Persistence stays non-throwing — losing one accounting row must not kill
  // the turn — but never silent: a full disk or locked database would
  // otherwise drop every session record with nothing anywhere.
  const reportWriteFailure = (sessionId: string, err: unknown): void => {
    log?.emit({
      severityText: "WARN",
      body: "session persistence failed",
      attributes: {
        "session.id": sessionId,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  };

  // Every catalog write is one procedure call, committed in submission order
  // (#2850), or a governance write recorded onto the same tail. The tail
  // settles once every write recorded so far has settled (#5115).
  type CatalogProcedures = ReturnType<typeof writes.setup>;
  let caller: ProcedureCall<CatalogProcedures> | undefined;
  // Built on the first write; a throw while building it rejects that write.
  const written = trackedCaller<ProcedureCall<CatalogProcedures>>((name, ...args) =>
    (caller ??= procedureCaller(
      db(),
      { url: writes.url, setup: writes.setup },
      accounting?.writer
        ? {
            activity: {
              writer: accounting.store.writer,
              ...(accounting.pricingConfig ? { pricing: accounting.pricingConfig } : {}),
            },
          }
        : {
            local: () => ({
              store: getAccounting().store as ActivityStore,
              pricing: getAccounting().pricing,
            }),
          },
      accounting?.writer,
    ))(name, ...args),
  );
  const settle = written.record,
    submit = written.call;

  // Settle every earlier submission first, so this preflight judges the set
  // the writer will see; the writer still decides atomically. Its own call is
  // registered on the tail by `retireChat`, after this captured it.
  const retireChatAfterEarlierWrites = async (
    input: RetireChatInput,
    busy: (identities: RetiredChatIdentities) => boolean,
  ): Promise<RetireChatResult> => {
    await written.tail();
    // The current clock, after the wait above: never the request's stamp.
    if (!authorizedToRetire(db(), input, Date.now()))
      return { status: "refused", reason: "unauthorized" };
    const preview = resolveChat(db(), input.target);
    // Not retirable, or a mark it could not read: the writer decides at commit, and keeps an unreadable mark's cause.
    if ("refused" in preview || retirableBy(db(), preview, input) !== true)
      return submit("retireChat", input);
    if (busy(preview.identities)) return { status: "refused", reason: "busy" };
    const result = await submit("retireChat", input);
    if (result.status === "retired") {
      const owners = new Set(result.identities.dialogueOwners),
        conversations = new Set(result.identities.conversations);
      for (const [id, scope] of activeDialogueEpochs)
        if (conversations.has(id) || owners.has(scope.owner.id)) activeDialogueEpochs.delete(id);
    }
    return result;
  };

  // The effects of writes submitted and not yet settled, per session, in
  // submission order. A synchronous read on the turn path answers from the
  // committed row with these applied, so a write is visible from its
  // submission, as it was when it committed inline. Each effect goes when its
  // own write settles: a failed one stops counting at once.
  type RowEffect =
    | { upsert: { providerId: string | null; backendId: string | null; outputSpeed?: OutputSpeed } }
    | { label: { label: string; source: string } };
  const rowEffects = new Map<string, RowEffect[]>();
  const pendingExchanges = new Map<string, LocalExchange[]>();
  const takenExchanges = new Map<string, Set<string>>();
  const pendingWork = new Map<
    string,
    Array<(row: work.AcceptedWork | null) => work.AcceptedWork | null>
  >();
  const committedRow = (sessionId: string) =>
    db()
      .query("SELECT provider_id AS providerId, backend_id AS backendId FROM sessions WHERE id = ?")
      .get(sessionId) as { providerId: string | null; backendId: string | null } | null;
  /** The latest non-null value a pending upsert gives (its COALESCE), else none. */
  const pendingValue = (sessionId: string, key: "providerId" | "backendId"): string | null => {
    const effects = rowEffects.get(sessionId) ?? [];
    for (let index = effects.length - 1; index >= 0; index--) {
      const effect = effects[index]!;
      if ("upsert" in effect && effect.upsert[key] !== null) return effect.upsert[key];
    }
    return null;
  };
  /** The committed speed, else the first pending one: the write's COALESCE keeps the first stored. */
  const storedOutputSpeed = (sessionId: string): OutputSpeed | null => {
    const row = db()
      .query("SELECT output_speed AS speed FROM sessions WHERE id = ?")
      .get(sessionId) as { speed: string | null } | null;
    const speed = row?.speed;
    if (isOutputSpeed(speed)) return speed;
    for (const effect of rowEffects.get(sessionId) ?? [])
      if ("upsert" in effect && effect.upsert.outputSpeed) return effect.upsert.outputSpeed;
    return null;
  };
  const pendingRow = (sessionId: string) =>
    (rowEffects.get(sessionId) ?? []).some((effect) => "upsert" in effect);
  const storedBackendId = (sessionId: string) =>
    pendingValue(sessionId, "backendId") ?? committedRow(sessionId)?.backendId ?? null;
  const hasRow = (sessionId: string) =>
    pendingRow(sessionId) ||
    db().query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId) !== null;
  const upsert = (
    sessionId: string,
    promptText: string,
    providerId: string | null,
    backendId: string,
    costUsd: number,
    turns: number,
    ownerPrincipalId?: string,
    creatorTurnId?: string,
    outputSpeed?: OutputSpeed,
  ) => {
    const row: writes.SessionRow = {
      id: sessionId,
      title: promptText.slice(0, 100),
      at: Date.now(),
      costUsd,
      turns,
      providerId,
      backendId,
      ...(ownerPrincipalId ? { ownerPrincipalId, creatorTurnId } : {}),
      ...(outputSpeed ? { outputSpeed } : {}),
    };
    return trackPendingEffect(
      rowEffects,
      sessionId,
      { upsert: { providerId, backendId, ...(outputSpeed ? { outputSpeed } : {}) } },
      submit("upsertSession", row),
    );
  };
  /** Highest revision issued per session; it never goes down, so a failed acceptance's revision is never reused. */
  const issued = new Map<string, number>();
  const latestWork = (sessionId: string): work.AcceptedWork | null => {
    let row = work.latestWork(db(), sessionId);
    for (const effect of pendingWork.get(sessionId) ?? []) row = effect(row);
    return row;
  };
  // Invalidation counts at submission, even if its worker DELETE fails.
  // Only a new successfully retained request in this generation can reset it.
  const activeDialogueEpochs = new Map<string, ActiveDialogueEpoch>();
  const pendingDialogueEpochs = new Set<PendingDialogueEpoch & { closed: boolean }>();
  const retryGenerations = new Map<string, number>();
  const invalidatedRetries = new Set<string>();
  // What each session's retry writes still have in flight (#5263). A
  // generation matters only to a save that captured it, and an invalidation
  // only until a clear's DELETE has landed with no save behind it, so both
  // are forgotten once nothing is in flight. A failed clear stays invalidated.
  const retrySaves = new Map<string, number>(),
    retryClears = new Map<string, number>();
  const failedRetryClears = new Set<string>();
  const count = (counts: Map<string, number>, sessionId: string, by: number) => {
    const next = (counts.get(sessionId) ?? 0) + by;
    if (next > 0) counts.set(sessionId, next);
    else counts.delete(sessionId);
  };
  const settleRetryState = (sessionId: string) => {
    if (retrySaves.has(sessionId)) return;
    retryGenerations.delete(sessionId);
    if (!retryClears.has(sessionId) && !failedRetryClears.has(sessionId))
      invalidatedRetries.delete(sessionId);
  };
  const live = (owner: DialogueOwner | null) =>
    owner && !isRetired(db(), "dialogue_owner", owner.id) ? owner : null;
  return {
    dialogueOwnerForConversation: (conversationId, principalId) => {
      if (isRetired(db(), "conversation", conversationId)) return null;
      const row = db()
        .query("SELECT owner_id FROM dialogue_conversations WHERE id=?")
        .get(conversationId) as { owner_id: string } | null;
      return row ? live(dialogueOwner(db(), { ownerId: row.owner_id }, principalId)) : null;
    },
    dialogueAudience: (owner, principalId) => sameAccount(db(), ownerRecord(owner), principalId),
    dialogueOwnerForId: (ownerId, principalId) =>
      isRetired(db(), "dialogue_owner", ownerId)
        ? null
        : live(dialogueOwner(db(), { ownerId }, principalId)),
    dialogueOwnerForSession: (sessionId) => {
      if (isRetired(db(), "session", sessionId)) return null;
      const row = db()
        .query("SELECT principal_id FROM dialogue_owners WHERE session_id=?")
        .get(sessionId) as { principal_id: string } | null;
      return row ? live(dialogueOwner(db(), { sessionId }, row.principal_id)) : null;
    },
    retireChat(input, busy) {
      // Registered as a write at the call, before any await, so a caller that
      // then awaits `submitted()` or `settled()` waits for it (#5115).
      const retired = retireChatAfterEarlierWrites(input, busy);
      settle(retired);
      return retired;
    },
    async chatRetirement(operationId, principalId) {
      await written.tail();
      return chatRetirement(db(), operationId, principalId);
    },
    recordChatCleanup: (lifecycleId, store, outcome) =>
      submit("chatCleanup", lifecycleId, store, outcome, Date.now()),
    cleanChatStore: (lifecycleId, store) =>
      submit("chatStoreCleanup", lifecycleId, store, Date.now()),
    async unfinishedChatRetirements() {
      await written.tail();
      return unfinishedChatRetirements(db());
    },
    chatRetired: (target) =>
      "conversationId" in target
        ? isRetired(db(), "conversation", target.conversationId)
        : "sessionId" in target
          ? isRetired(db(), "session", target.sessionId)
          : isRetired(db(), "dialogue_owner", target.ownerId),
    dialogueClose: (conversationId, principalId, epoch, partial) => {
      for (const scope of pendingDialogueEpochs)
        if (
          scope.input.conversationId === conversationId &&
          scope.input.principalId === principalId &&
          scope.input.epoch === epoch
        )
          scope.closed = true;
      const active = activeDialogueEpochs.get(conversationId);
      // The epoch's own login, not the history owner's attribution (#3963).
      if (active?.epoch === epoch && active.principalId === principalId)
        activeDialogueEpochs.delete(conversationId);
      return submit("dialogueClose", conversationId, principalId, epoch, partial);
    },
    dialogueOpen: async (input) => {
      const known = db()
        .query("SELECT owner_id,epoch FROM dialogue_conversations WHERE id=?")
        .get(input.conversationId) as { owner_id: string; epoch: number } | null;
      const prior = dialogueOwner(
        db(),
        known
          ? { ownerId: known.owner_id }
          : input.historyOwnerId
            ? { ownerId: input.historyOwnerId }
            : { sessionId: input.sessionId },
        input.principalId,
      );
      const scope = {
        input: { ...input },
        generation: prior?.generation ?? 1,
        ...(prior ? { ownerId: prior.id } : {}),
        ...(known ? { previousEpoch: known.epoch } : {}),
        closed: false,
      };
      // Reserve before submission: a later open can reach the worker before
      // this one's acknowledgement registers its successful active identity.
      const pending = [...pendingDialogueEpochs]
        .filter((scope) => !scope.closed)
        .map((scope) => ({
          input: scope.input,
          generation: scope.generation,
          ownerId: scope.ownerId,
          previousEpoch: scope.previousEpoch,
        }));
      pendingDialogueEpochs.add(scope);
      const live = new Map(
        [...activeDialogueEpochs].map(([id, scope]) => [
          id,
          { epoch: scope.epoch, principalId: scope.principalId, owner: { ...scope.owner } },
        ]),
      );
      try {
        const owner = await submit("dialogueOpen", input, live, pending);
        if (
          !scope.closed &&
          (activeDialogueEpochs.get(input.conversationId)?.epoch ?? 0) <= input.epoch
        )
          activeDialogueEpochs.set(input.conversationId, {
            owner,
            epoch: input.epoch,
            principalId: input.principalId,
          });
        return owner;
      } finally {
        pendingDialogueEpochs.delete(scope);
      }
    },
    dialogueAppend: (input) => submit("dialogueAppend", input),
    dialogueBind: async (conversationId, principalId, sessionId) => {
      // The owner the conversation names before adoption. Read it before the
      // bind, which retires that owner's id behind an alias.
      const previousId =
        activeDialogueEpochs.get(conversationId)?.owner.id ??
        (
          db()
            .query("SELECT owner_id FROM dialogue_conversations WHERE id=?")
            .get(conversationId) as { owner_id: string } | null
        )?.owner_id;
      const owner = await submit("dialogueBind", conversationId, principalId, sessionId);
      if (!owner || previousId === undefined) return owner;
      // Pending callbacks still hold these objects across adoption. Replacing
      // them would hide their genuine failure behind a fresh healthy owner.
      // The adoption already moved every live scope of the previous owner, so
      // each takes the canonical identity in place, whichever login opened it
      // and whichever login bound it (#3963): its liveness is the durable
      // owner's, and its epoch authority stays its own principal.
      let shared: DialogueOwner | undefined;
      for (const scope of activeDialogueEpochs.values())
        if (scope.owner.id === previousId) {
          const partial = scope.owner.coverage === "partial";
          Object.assign(scope.owner, owner);
          if (partial) scope.owner.coverage = "partial";
          shared ??= scope.owner;
        }
      return activeDialogueEpochs.get(conversationId)?.owner ?? shared ?? owner;
    },
    async dialogueRead(principalId, target) {
      await written.tail();
      const page = readDialogue(db(), principalId, target, activeDialogueEpochs);
      if (
        page ||
        !target.sessionId ||
        isRetired(db(), "session", target.sessionId) ||
        !hasUnretainedVoice(db(), principalId, target.sessionId)
      )
        return page;
      return {
        ownerId: target.sessionId,
        sessionId: target.sessionId,
        generation: 1,
        through: 0,
        records: [],
        coverage: "legacy",
      };
    },
    saveConversationEpoch: (state) => submit("conversationEpoch", state),
    saveConversationTask: (principalId, receipt, facts) =>
      submit("conversationTask", principalId, receipt, facts),
    async loadConversation(id, principalId) {
      await written.tail();
      return loadConversation(db(), id, principalId);
    },
    settled: written.settled,
    submitted: () => written.tail(),
    accountClaudeUsage(sessionId, backendId, turnId, evidence, resumed, context) {
      let mainCost: number | undefined;
      try {
        const { pricing } = getAccounting();
        // A fast session's turn is priced at its fast rate, never a standard one (#4310).
        mainCost = evidence.completed?.perModel
          ? priceUsage(
              evidence.completed.perModel,
              pricingForSpeed(pricing, context?.outputSpeed),
              context?.pricingRoute,
            )?.costUsd
          : undefined;
        submit("claudeUsage", sessionId, backendId, turnId, evidence, resumed, context).catch(
          (error) => reportWriteFailure(sessionId, error),
        );
      } catch (error) {
        reportWriteFailure(sessionId, error);
      }
      return mainCost;
    },
    recordStateRoom(sessionId, observation) {
      try {
        const parsed = stateRoomObservationSchema.parse(observation);
        submit("stateRoom", sessionId, parsed).catch((error) =>
          reportWriteFailure(sessionId, error),
        );
      } catch (error) {
        reportWriteFailure(sessionId, error);
      }
    },
    readStateRoom(sessionId) {
      try {
        const row = db()
          .query("SELECT observation FROM session_state_room WHERE session_id = ?")
          .get(sessionId) as { observation: string } | null;
        return row ? stateRoomObservationSchema.parse(JSON.parse(row.observation)) : undefined;
      } catch (error) {
        reportWriteFailure(sessionId, error);
        return undefined;
      }
    },
    recordScratchPins(sessionId, backendId, messages) {
      try {
        scratchPins?.record(sessionId, backendId, messages);
        return true;
      } catch (err) {
        reportWriteFailure(sessionId, err);
        return false;
      }
    },
    recordTurnFailure(sessionId, backendId, record) {
      return submit("turnFailure", sessionId, backendId, record).then(
        (stored) => stored === true,
        (err) => {
          reportWriteFailure(sessionId, err);
          return false;
        },
      );
    },
    attachTurnFailures(sessionId, messages) {
      try {
        const backendId = storedBackendId(sessionId);
        return backendId ? attachTurnFailures(db(), sessionId, backendId, messages) : messages;
      } catch (err) {
        reportWriteFailure(sessionId, err);
        return messages;
      }
    },
    saveRetryRequest(sessionId, turnId, principalId, request, prompt, failure) {
      const generation = retryGenerations.get(sessionId) ?? 0;
      const save = () =>
        submit("saveRetryRequest", sessionId, turnId, principalId, request, prompt, failure).then(
          () => {
            if ((retryGenerations.get(sessionId) ?? 0) === generation) {
              invalidatedRetries.delete(sessionId);
              failedRetryClears.delete(sessionId);
            }
          },
        );
      // Keep the pending session row ahead of its retry, and do not retain a
      // deferred failure if an accepted input invalidated it meanwhile.
      count(retrySaves, sessionId, 1);
      const stored = (
        pendingRow(sessionId)
          ? written.tail().then(() => {
              if ((retryGenerations.get(sessionId) ?? 0) === generation) return save();
            })
          : save()
      ).finally(() => {
        count(retrySaves, sessionId, -1);
        settleRetryState(sessionId);
      });
      settle(stored);
      stored.catch((err) => reportWriteFailure(sessionId, err));
      return true;
    },
    clearRetryRequest(sessionId) {
      retryGenerations.set(sessionId, (retryGenerations.get(sessionId) ?? 0) + 1);
      invalidatedRetries.add(sessionId);
      count(retryClears, sessionId, 1);
      submit("clearRetryRequest", sessionId)
        .then(
          () => {
            failedRetryClears.delete(sessionId);
          },
          (err) => {
            failedRetryClears.add(sessionId);
            reportWriteFailure(sessionId, err);
          },
        )
        .finally(() => {
          count(retryClears, sessionId, -1);
          settleRetryState(sessionId);
        });
    },
    peekRetry(sessionId) {
      return invalidatedRetries.has(sessionId) ? null : retries.retained(db(), sessionId);
    },
    retryStateSessions: () =>
      new Set([
        ...retryGenerations.keys(),
        ...invalidatedRetries,
        ...retrySaves.keys(),
        ...retryClears.keys(),
        ...failedRetryClears,
      ]).size,
    reserveRetry(sessionId, turnId, requestId, principalId, expectedPrompt) {
      return submit("reserveRetry", sessionId, turnId, requestId, principalId, expectedPrompt);
    },
    refuseRetry(sessionId, requestId, principalId, message) {
      return submit("refuseRetry", sessionId, requestId, principalId, message);
    },
    retryReceipt(sessionId, requestId, principalId) {
      return retries.retryReceipt(db(), sessionId, requestId, principalId);
    },
    attachRetryRequest(sessionId, messages) {
      try {
        return invalidatedRetries.has(sessionId)
          ? messages
          : retries.attachRetryRequest(db(), sessionId, messages);
      } catch (err) {
        reportWriteFailure(sessionId, err);
        return messages;
      }
    },
    acceptWork(sessionId, requestId, backendId, settled) {
      let revision: number;
      let latest: work.AcceptedWork | null;
      const at = Date.now();
      try {
        latest = latestWork(sessionId);
        revision = Math.max(issued.get(sessionId) ?? 0, latest?.revision ?? 0) + 1;
      } catch (err) {
        reportWriteFailure(sessionId, err);
        return null;
      }
      issued.set(sessionId, revision);
      // The statement's own effect: the upsert keeps the stored backend when none is given.
      trackPendingEffect(
        pendingWork,
        sessionId,
        (row: work.AcceptedWork | null) => ({
          revision,
          requestId,
          turnId: null,
          backendId: backendId ?? row?.backendId ?? null,
          acceptedAt: at,
          startedAt: null,
        }),
        submit("acceptWork", sessionId, { revision, requestId, backendId, at }),
      ).then(
        () => settled?.(true),
        (err) => {
          reportWriteFailure(sessionId, err);
          settled?.(false);
        },
      );
      return revision;
    },
    dispatchWork(sessionId, revision, turnId, backendId, startedAt) {
      // The statement's own effect: only the latest acceptance, not yet dispatched, takes the turn.
      trackPendingEffect(
        pendingWork,
        sessionId,
        (row: work.AcceptedWork | null) =>
          row && row.revision === revision && row.turnId === null
            ? { ...row, turnId, startedAt, backendId: row.backendId ?? backendId }
            : row,
        submit("dispatchWork", sessionId, { revision, turnId, backendId, startedAt }),
      ).catch((err) => reportWriteFailure(sessionId, err));
    },
    latestWork,
    hasSession: hasRow,
    recordTurnBoundary(sessionId, backendId, boundary) {
      return submit("turnBoundary", sessionId, backendId, boundary).then(
        (stored) => stored === true,
        (err) => {
          reportWriteFailure(sessionId, err);
          return false;
        },
      );
    },
    attachTurnBoundaries(sessionId, messages) {
      try {
        const backendId = storedBackendId(sessionId);
        return backendId
          ? work.attachTurnBoundaries(db(), sessionId, backendId, messages)
          : messages;
      } catch (err) {
        // Without the boundaries a replay carries no turn ids, which is
        // what it carried before they existed: unproven, never wrong.
        reportWriteFailure(sessionId, err);
        return messages;
      }
    },
    getStoredProviderId(sessionId) {
      return pendingValue(sessionId, "providerId") ?? committedRow(sessionId)?.providerId ?? null;
    },

    getStoredOutputSpeed: storedOutputSpeed,

    getStoredBackendId: storedBackendId,

    persistSessionStub(
      sessionId,
      promptText,
      providerId,
      backendId,
      ownerPrincipalId,
      creatorTurnId,
      outputSpeed,
    ) {
      upsert(
        sessionId,
        promptText,
        providerId,
        backendId,
        0,
        0,
        ownerPrincipalId,
        creatorTurnId,
        outputSpeed,
      ).catch((err) => reportWriteFailure(sessionId, err));
    },

    persistSession(msg, promptText, providerId, backendId) {
      // costUsd is optional (rev 2): absent = unknown, accounted as 0.
      upsert(
        msg.sessionId,
        promptText,
        providerId,
        backendId,
        msg.costUsd ?? 0,
        msg.numTurns,
      ).catch((err) => reportWriteFailure(msg.sessionId, err));
    },

    recordMessageSource(sessionId, text, source, effort) {
      // Its clock is taken now; its ordinal where it commits, in order.
      submit("messageSource", sessionId, text, source, effort, Date.now()).catch((err) =>
        reportWriteFailure(sessionId, err),
      );
    },

    recordEffectiveThinkingLevel(sessionId, turnId, level) {
      submit("effectiveThinkingLevel", sessionId, turnId, level).catch((err) =>
        reportWriteFailure(sessionId, err),
      );
    },

    // Settles once stored (#2850). Until then a pending exchange is still
    // taken by the next prompt handed over, as when it committed inline.
    recordLocalExchange(sessionId, exchange, delivered) {
      const done = submit("localExchange", sessionId, exchange, delivered, Date.now());
      if (!delivered) trackPendingEffect(pendingExchanges, sessionId, exchange, done);
      return done.then(
        () => true,
        (err: unknown) => {
          reportWriteFailure(sessionId, err);
          return false;
        },
      );
    },

    // Taken where the prompt is handed over, at once: the committed pending
    // exchanges and those still committing, less any another prompt has
    // already taken. Exactly these are then marked carried, after their
    // records, on the write worker.
    takePendingLocalExchanges(sessionId) {
      try {
        const claimed = takenExchanges.get(sessionId) ?? new Set<string>();
        const seen = new Set<string>();
        const taken: LocalExchange[] = [];
        for (const record of loadLocalExchanges(db(), sessionId)) {
          if (record.delivered || claimed.has(record.id) || seen.has(record.id)) continue;
          seen.add(record.id);
          const { seq: _seq, delivered: _delivered, ...exchange } = record;
          taken.push(exchange);
        }
        for (const exchange of pendingExchanges.get(sessionId) ?? []) {
          if (claimed.has(exchange.id) || seen.has(exchange.id)) continue;
          seen.add(exchange.id);
          taken.push(exchange);
        }
        if (!taken.length) return [];
        const ids = taken.map((exchange) => exchange.id);
        for (const id of ids) claimed.add(id);
        takenExchanges.set(sessionId, claimed);
        void submit("exchangesDelivered", sessionId, ids, Date.now())
          .catch((err) => reportWriteFailure(sessionId, err))
          .finally(() => {
            for (const id of ids) claimed.delete(id);
            if (!claimed.size && takenExchanges.get(sessionId) === claimed)
              takenExchanges.delete(sessionId);
          });
        return taken;
      } catch (err) {
        // The prompt still goes out, without the figures: losing the turn
        // over them would be worse than the agent not seeing them.
        reportWriteFailure(sessionId, err);
        return [];
      }
    },

    loadLocalExchanges(sessionId) {
      try {
        return loadLocalExchanges(db(), sessionId);
      } catch (err) {
        log?.emit({
          severityText: "WARN",
          body: "local exchanges could not be joined onto history",
          attributes: {
            "session.id": sessionId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
        return [];
      }
    },

    recordHandoff(sessionId, handoffId, sourceSessionId, sourceTurns, inherited) {
      return submit("handoff", sessionId, handoffId, sourceSessionId, sourceTurns, inherited).catch(
        (err: unknown) => {
          reportWriteFailure(sessionId, err);
          return false;
        },
      );
    },

    handoffProvenance(sourceSessionId) {
      const marks = (
        db()
          .query(
            "SELECT account, marked_at AS markedAt FROM google_chat_markers WHERE session_id = ? ORDER BY account",
          )
          .all(sourceSessionId) as { account: string; markedAt: number }[]
      ).map((row) => ({ account: row.account, markedAt: row.markedAt }));
      const prints = (
        db()
          .query(
            "SELECT kind, key, windows, recorded_at AS recordedAt FROM google_note_prints WHERE session_id = ? ORDER BY kind, key",
          )
          .all(sourceSessionId) as {
          kind: string;
          key: string;
          windows: Uint8Array | null;
          recordedAt: number;
        }[]
      ).map((row) => ({
        kind: row.kind,
        key: row.key,
        windows: row.windows,
        recordedAt: row.recordedAt,
      }));
      return { marks, prints };
    },

    unlinkedHandoff(sessionId) {
      const row = db()
        .query(
          `SELECT EXISTS (SELECT 1 FROM message_sources WHERE session_id = ?1 AND source = 'handoff')
            AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND handoff_from IS NOT NULL) AS unlinked`,
        )
        .get(sessionId) as { unlinked: number };
      if (row.unlinked !== 1) return false;
      // Already marked for an unknown account: nothing is owed. A mark that cannot be read leaves it owed.
      try {
        return (
          db()
            .query("SELECT 1 FROM google_chat_markers WHERE session_id = ? AND account = ''")
            .get(sessionId) === null
        );
      } catch {
        return true;
      }
    },

    recordUnknownHandoff(sessionId) {
      return submit("inheritUnknown", sessionId, Date.now()).catch((err: unknown) => {
        reportWriteFailure(sessionId, err);
        return false;
      });
    },

    findHandoff(handoffId) {
      const row = db().query("SELECT id FROM sessions WHERE handoff_id = ?").get(handoffId) as {
        id: string;
      } | null;
      return row?.id ?? null;
    },

    sessionLabel(sessionId) {
      try {
        // A label lands only on a row that exists by the time it commits.
        const pending = [...(rowEffects.get(sessionId) ?? [])]
          .reverse()
          .find((effect) => "label" in effect);
        if (pending && "label" in pending && hasRow(sessionId)) return pending.label;
        const row = db()
          .query("SELECT label, label_source AS source FROM sessions WHERE id = ?")
          .get(sessionId) as { label: string | null; source: string | null } | null;
        return row?.label && row.source ? { label: row.label, source: row.source } : null;
      } catch {
        return null;
      }
    },

    saveSessionLabel(sessionId, label, source) {
      trackPendingEffect(
        rowEffects,
        sessionId,
        { label: { label, source } },
        submit("label", sessionId, label, source),
      ).catch((err) => reportWriteFailure(sessionId, err));
    },

    bindGovernanceEvents(turnId, sessionId) {
      try {
        const bound = governance().bind(turnId, sessionId);
        settle(bound);
        void bound.catch((err: unknown) => reportWriteFailure(sessionId, err));
      } catch (err) {
        reportWriteFailure(sessionId, err);
      }
    },

    recordGovernanceEvent(event) {
      const notRecorded = (err: unknown) => {
        log?.emit({
          severityText: "WARN",
          body: "governance event not recorded",
          attributes: {
            "governance.kind": String(event.kind),
            ...(event.sessionId ? { "session.id": event.sessionId } : {}),
            ...(event.turnId ? { "turn.id": event.turnId } : {}),
            error: err instanceof Error ? err.message : String(err),
          },
        });
      };
      // On the tail, as every catalog write is: `submitted()` and `settled()` join it (#5115).
      try {
        const recorded = governance().record(event);
        settle(recorded);
        recorded.catch(notRecorded);
      } catch (err) {
        // A synchronous refusal can still have started its chat's failure write.
        const started = refusalSettlement(err);
        if (started) settle(started);
        notRecorded(err);
      }
    },

    addSessionCost(sessionId, costUsd) {
      if (!Number.isFinite(costUsd) || costUsd <= 0) return;
      submit("addCost", sessionId, costUsd).catch((err) => reportWriteFailure(sessionId, err));
    },

    attachMessageSources(sessionId, messages, strict = false) {
      try {
        return attachMessageSources(
          db(),
          sessionId,
          messages,
          strict,
          strict ? (latestWork(sessionId)?.turnId ?? undefined) : undefined,
        );
      } catch (err) {
        if (strict) throw err;
        // A replay without sources renders every message as typed, which is
        // what it rendered before sources were kept; losing the history over
        // it would not be.
        log?.emit({
          severityText: "WARN",
          body: "message sources could not be joined onto history",
          attributes: {
            "session.id": sessionId,
            error: err instanceof Error ? err.message : String(err),
          },
        });
        return messages;
      }
    },
  };
}
