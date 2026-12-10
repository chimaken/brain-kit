import { StorageSettlementIndeterminate, withinStorageBudget } from "../db/settlement.js";
import { DialogueJournal } from "./dialogue.js";
import type { DialogueOwner } from "./dialogue-storage.js";
import { type AskUserFormLimits } from "@schlessera/brain-ui-sdk/tool-contracts";
import { resolveAskUserFormLimits } from "@schlessera/brain-ui-sdk/internal/client";
import {
  CHAT_DELETION_CAPABILITY,
  FOLLOW_UP_QUEUE_CAPABILITY,
  NETWORK_GRANTS_CAPABILITY,
  type ServerMessage,
  type ServerSessionQueue,
} from "@schlessera/brain-ui-sdk/protocol";
import { listActiveNetworkGrants, resolveSessionOwner } from "../governance/network-grants.js";
import {
  safetyProjectionWithOverlay,
  sessionHistoryGeneration,
  unresolvedTaintClasses,
} from "../governance/safety-store.js";
import { sameAccount } from "../middleware/account-partition.js";
import { assertLive, ChatRetiredError, type RetiredChatIdentities } from "./chat-lifecycle.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { TurnClassifier } from "../classification/classify-turn.js";
import { ClientSet, sendTo, type WSContext } from "./clients.js";
import { followUpView, TurnCoordinator, type FollowUpQueueChange } from "./turns.js";
import type { SessionCatalog } from "./session-catalog.js";
import type { BackendRegistry } from "../agent/backend.js";
import { createSilentObservability, type Observability } from "../observability/index.js";
import { FrameRateLimiter } from "./rate-limit.js";
import type { AwaitableActivityStore } from "../activity/store.js";
import type { ActivityStream } from "../activity/stream.js";
import type { AwaitablePushSender } from "../activity/push-sender.js";
import type { RuntimeStatus } from "../activity/runtime-status.js";
import type { GovernanceEventInput } from "../governance/events.js";
import { notifySafetyChanged, safetyQueue } from "../governance/safety-queue.js";
import type { Principal } from "../db/principals.js";
import type { createInboxBridgeTools } from "../inbox/bridge-tools.js";
import type { InboxStream } from "../inbox/stream.js";
import type { AwaitableDraftStore } from "../drafts/store.js";
import { stripLegacyBudgetNotes } from "./legacy-budget-notes.js";
import { spliceLocalExchanges, stripLocalContext } from "./local-exchanges.js";
import { FailureReplay } from "./turn-failures.js";
import type { AgentBackend, LiveConversationProvider } from "@schlessera/brain-ui-sdk/server";
import { createKeyedLock, type KeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createLiveProviderRegistry, type LiveProviderRegistry } from "../voice/live-providers.js";
import { ConversationHost } from "./conversation.js";
import { turnLogAttributes, type TurnLogContext } from "./limits.js";
import type { Labeller } from "../labels/labeller.js";
import { createPillLabels, type PillLabels } from "../labels/pill-labels.js";
import type { ApplicationPlanner } from "../brain/application.js";
import type { LivePersonaService } from "../voice/personas.js";

/** The activity record and its live stream, when the host records activity. */
export interface ActivityRuntime {
  buildRevision?: string;
  store: AwaitableActivityStore;
  stream: ActivityStream;
  /** Push bindings invalidated through the same principal-revocation boundary. */
  pushSender?: Pick<AwaitablePushSender, "unbindPrincipal">;
  /** Read seam for the agent-facing query tool (bridge.queryActivity). */
  query?: (
    query: import("@schlessera/brain-ui-sdk/server").ActivityQuery,
  ) => Record<string, unknown>;
  /** Where each turn's runtime report and auth failures are kept for /api/status. */
  runtime?: Pick<RuntimeStatus, "observe" | "authFailure"> &
    Partial<Pick<RuntimeStatus, "subscriptionProven" | "recordWorkerHost">>;
  /** The governance-event writer (#1651) the turn recorders emit through. A returned promise is its commit (#2850). */
  governance?: (input: GovernanceEventInput) => unknown;
  /** The server database each turn's roadblocks are classified against and its taint read from (#1671); absent records none. */
  governanceDb?: import("bun:sqlite").Database;
  /** Where governance rows commit: the write worker, off the event loop (#2850). Absent: on `governanceDb`. */
  governanceWrites?: import("../governance/event-writes.js").GovernanceWrites;
}

/** Host-side turn timeout. The backend no longer times out — the host owns it. */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/** Default cap on concurrently RUNNING sessions (MAX_CONCURRENT_SESSIONS). */
const DEFAULT_MAX_CONCURRENT_SESSIONS = 3;
const AUTHORIZATION_EXPIRY_SWEEP_MS = 1_000;
const SESSION_EXPIRED_CLOSE_CODE = 1008;
const SESSION_EXPIRED_CLOSE_REASON = "Session expired";

export {
  MAX_SESSION_QUEUE,
  QUEUE_MAX_BYTES,
  QUEUE_WARN_BYTES,
  turnLogAttributes,
  type TurnLogContext,
} from "./limits.js";

export interface WsHostOptions {
  /** @internal Live trust publication input; no matching or publication authority. */
  originTrust?: import("../brain/origin-trust.js").OriginTrust;
  /** @internal Live trust publication revision and invalidation. */
  safetyTrust?: import("../governance/effective-safety.js").LiveTrustRevision;
  /** @internal Concrete read-only host evidence reader. */
  safetyHistory?: import("../governance/safety-history.js").SafetyHistory;
  /** @internal Live password-mode owner review capability; no model tool. */
  ownerSafetyReviews?: import("../governance/owner-safety-reviews.js").OwnerSafetyReviews;
  /** @internal Concrete user history service mounted by this host, not agent authority. */
  turnReverts?: import("../brain/turn-revert.js").TurnReverts;
  /** @internal The brain/git lock the host shares, when the app built a service that needs it first. */
  workerLock?: KeyedLock;
  /** @internal Trusted server-state placement for the existing identity probe. */
  identitySentinelDirectory?: string;
  /** @internal Host-owned observed changes; absent histories remain unrecorded. */
  scope?: import("../brain/turn-scope.js").TurnScope;
  /** @internal Host-owned observed changes; absent histories remain unrecorded. */
  journal?: import("../brain/turn-journal.js").TurnJournal;
  /** @internal Hosted worker admission/reconciliation, supplied by createApp. */
  policyProposals?: import("../brain/policy-proposal.js").PolicyProposals;
  governedTurns?: import("../brain/governed-turn.js").GovernedTurns;
  /**
   * @internal The host's Jev client for the extraction judge (#4089), shared by
   * every turn so its breaker is. Absent: a turn whose policy turns the judge
   * on leaves the ambiguous band on the card.
   */
  extractionJudge?: import("../classification/jev-client.js").JevClient;
  /**
   * @internal Managed reference worktrees (#2430). Each governed or strict turn
   * gets its own worker generation only when `referenceWorktreeAccess` is set,
   * which the app sets with the supported worktree tools (#2432).
   */
  referenceWorktrees?: import("../brain/reference-worktrees.js").ReferenceWorktrees;
  /** @internal */
  referenceWorktreeAccess?: boolean;
  /** @internal The agent tools over reference source and worktrees (#2432); used only with `referenceWorktreeAccess`. */
  referenceTools?: import("../brain/reference-tools.js").ReferenceTools;
  /** @internal Hosted external compute (#3108). */
  computeTools?: import("../brain/compute-host.js").ComputeHost;
  /** @internal The Apify operations (#3162): interactive turns of both backends call them through the bridge. */
  apify?: import("../apify/host.js").ApifyHost;
  /** @internal The host-owned web tools (#3685): Pi's governed and strict interactive turns forward their calls here. */
  webTools?: import("../web-tools/broker.js").WebBroker;
  /** @internal The host GitHub tools (#3797): interactive turns of both backends call them through the bridge. */
  githubTools?: import("../github/host.js").GithubToolsHost;
  /** @internal The host's Google credential and availability probe (#4206), for the Google tools. */
  google?: import("../google/credential.js").GoogleCredential;
  /** @internal Commit-confirmed Google state; no catalog fallback. */
  googleState?: ReturnType<typeof import("../google/state-writes.js").createGoogleStateWrites>;
  /** @internal The host Gmail tools: interactive turns call them through the bridge. */
  googleTools?: import("../google/host.js").GoogleToolsHost;
  /**
   * Whether a principal owns the host's Google account, and so may answer a
   * Google card, a denial included. Absent: the turn's own principal answers
   * its Google cards, whatever their input parses as (#5479).
   */
  googleOwner?: (principal: Principal) => boolean;
  googleReadGrants?: import("../google/read-grants.js").GoogleReadGrants;
  /** The Google note rule (#5126): every brain write in a chat that read mail passes it. */
  googleNoteGuard?: import("../google/note-guard.js").GoogleNoteGuard;
  /**
   * @internal Whether a voice provider may receive a chat's Google results (#5127): the owner's training
   * confirmation for it and `account`, one the chat's marker names (#5547), or without one the policy's Google
   * account. Absent or throwing: no, and the text is withheld.
   */
  googleVoiceConfirmed?: (providerId: string, account?: string) => boolean;
  /**
   * @internal The one check before any model receives a chat's history (#5547): the Google accounts whose data
   * each chat holds, and whether a turn's recipient may receive them. Absent: no chat is known to hold any.
   */
  googleHistory?: import("../google/training.js").GoogleHistoryAdmission;
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  /** @internal Concrete authenticated session preference store, supplied by createApp. */
  sessionProfiles?: import("./session-profiles.js").SessionProfiles;
  /** @internal Concrete list-price inference control. */
  budgets?: import("../brain/turn-budgets.js").TurnBudgets;
  /** @internal BRAIN_UI_CLI_PROVIDER_ORIGINS, parsed: extra recipients for the CLI provider relay (#1673). */
  cliProviderOrigins?: ReadonlyMap<string, readonly string[]>;
  /** Concrete contained staging root for track attachments; absent refuses the new path. */
  brainPath?: string;
  /** @internal Where the application route evaluates the brain's own code (#1648). */
  applicationPlanner?: ApplicationPlanner;
  /** @internal The host's deferred index updates after applications, shared by every reader (#2835). */
  indexBatch?: import("../brain/index-batch.js").IndexBatch;
  askUserFormLimits?: Partial<AskUserFormLimits>;
  /** Backend registry resolving profiles/sessions to agent backends. */
  registry: BackendRegistry;
  /**
   * Session persistence seam (SQLite catalog in production).
   * @internal Supplied by createApp (#1053).
   */
  catalog: SessionCatalog;
  /**
   * The classification pass over finished turns (D42). Absent means no pass:
   * answers render as markdown, which is also what every failure of the pass
   * means.
   * @internal Supplied by createApp (#1053).
   */
  classifier?: TurnClassifier | null;
  /**
   * The pill labeller (#1004). Absent or disabled means no labels: pills
   * print their fallbacks, and nothing else changes.
   */
  labeller?: Labeller | null;
  /**
   * The scratch prune a bridge tool runs after writing into the scratch area
   * (#310): the host's own periodic pass, so the policy stays in core's CLI.
   * Absent means bridge tools do not prune.
   */
  scratchPrune?: () => Promise<void>;
  /** Display name used in connection/status copy. */
  appName?: string;
  /** Per-turn timeout in ms (default 10 minutes). */
  turnTimeoutMs?: number;
  /**
   * Cap on concurrent RUNNING sessions. Each running turn is roughly one CLI
   * subprocess, so this bounds memory/CPU. A function so an embedder can make
   * it dynamic; createApp passes the resolved config value.
   */
  maxConcurrentSessions?: () => number;
  /**
   * Where this coordinator reports. Injected rather than reached for, so two
   * apps in one process report separately and a test can assert on what the
   * socket layer actually said. Defaults to silence: an embedder that never
   * passes one gets no output, not a surprise stream on stdout.
   */
  observability?: Observability;
  /**
   * Inbound frame metering policy, per connection. Omitted (or a rate of 0)
   * means no metering — which is what a test wants, and what an embedder
   * fronting the socket with its own limiter wants.
   */
  wsRate?: { ratePerSecond: number; burst: number };
  /** Maximum WebSocket connections accepted by this host (default 32). */
  wsMaxConnections?: number;
  /**
   * Final synchronous check before a resolved principal becomes discoverable
   * to in-memory revocation. Production re-reads the principal row here; a
   * host without durable authentication (including focused tests) accepts the
   * already-resolved principal.
   */
  isPrincipalValid?: (principal: Principal) => boolean;
  isPrincipalAuthorized?: (principalId: string) => boolean;
  /**
   * Activity recording (span store + live stream). Optional: a host without
   * one records nothing and never sends activity frames — which is also what
   * most existing tests want.
   * @internal Supplied by createApp (#1053).
   */
  activity?: ActivityRuntime;
  /**
   * The concrete durable stream; absent on hosts without durable inbox support.
   * @internal Supplied by createApp (#1053).
   */
  inbox?: InboxStream;
  /** @internal Supplied by createApp (#1053). */
  inboxTools?: ReturnType<typeof createInboxBridgeTools>;
  /**
   * The user's remembered "always allow" tool grants. Optional: a host
   * without one never auto-answers and never persists an `always` approval —
   * every card stays per-use (what existing tests expect).
   * @internal Supplied by createApp (#1053).
   */
  toolPermissions?: ToolPermissions;
  /**
   * Live-conversation provider (#957). Absent means the host does not
   * advertise `liveConversation` and refuses every `conversation_*` frame.
   * @experimental Part of the LiveConversationProvider seam until 1.0.
   */
  conversationProvider?: LiveConversationProvider;
  /**
   * Several live-conversation providers (#3616); exclusive with
   * `conversationProvider`, which means a list of one.
   * @experimental Part of the LiveConversationProvider seam until 1.0.
   */
  conversationProviders?: LiveConversationProvider[];
  /** Must name a registered live-conversation provider (#3616). */
  defaultConversationProviderId?: string;
  /**
   * The saved brain-wide live-service default (#3616), read at each hello and
   * Start. Absent reads as nothing saved.
   * @internal Supplied by createApp.
   */
  liveDefaultProvider?: () => string | null;
  /**
   * Live-conversation personas (#3617). Absent: every Start uses Standard and
   * hello carries no `livePersona`.
   * @internal Supplied by createApp.
   */
  livePersonas?: LivePersonaService;
  /**
   * Host draft storage (#979). Present: `server_hello` advertises
   * `sessionDrafts` and an accepted `chat_message.draftRef` consumes its
   * revision. Absent: drafts are neither advertised nor touched.
   * @internal Supplied by createApp (#1053).
   */
  drafts?: AwaitableDraftStore;
  /**
   * Composer file bounds (#3153). Present, with `drafts`: the host mounted
   * `POST /api/drafts/:draftId/files` and `server_hello` advertises
   * `composerFiles`. Absent: no composer file is offered or accepted.
   * @internal Supplied by createApp.
   */
  attachmentLimits?: import("@schlessera/brain-ui-sdk/protocol").AttachmentLimits;
}

/** The remembered per-tool auto-allow store the ws layer consults. */
export interface ToolPermissions {
  /** Whether requests for this tool are answered "allow" without a card. */
  isAutoAllowed(toolName: string): boolean;
  /** Remember this tool as always allowed. */
  add(toolName: string): void | Promise<void>;
}

/**
 * Grant snapshots of a change no client has been sent yet, with and without
 * an earlier grant clients were told and may still show. No grant list
 * encodes to either, so the next sync publishes the session.
 */
const UNTOLD_GRANTS = "",
  UNPUBLISHED_TOLD_GRANTS = "told";

/**
 * Everything one WebSocket coordinator instance owns: turn state, the session
 * catalog, the backend registry, the attached client sockets, branding copy,
 * and the frame senders. Handlers receive this host explicitly — there is no
 * module-level default host, so two apps coexist without sharing state.
 *
 * An embedder meets it as `BrainUiApp.wsHost`, which `createApp` constructs.
 * Its supported surface is the resolved configuration (`brainPath`,
 * `askUserFormLimits`, `appName`, `turnTimeoutMs`, `maxConcurrentSessions`,
 * `observability`), the backend `registry` and `close()`. Every member tagged
 * `@internal` is wiring for the package's own connection, dispatch and route
 * modules (#1053; docs/decisions/public-export-boundary.md).
 */
export class WsHost {
  /** @internal Live trust revision supplied by the concrete host publisher. */
  originTrust?: import("../brain/origin-trust.js").OriginTrust;
  /** @internal Live trust publication revision and invalidation. */
  safetyTrust?: import("../governance/effective-safety.js").LiveTrustRevision;
  /** @internal Concrete user history service mounted by this host, not agent authority. */
  readonly turnReverts?: import("../brain/turn-revert.js").TurnReverts;
  /** Explicit local chat deletion (#3230); present when the host answers `POST /api/chat-deletions`. */
  chatDeletion?: import("./chat-deletion.js").ChatDeletion;
  /** @internal Concrete host-owned scope observation and process control. */
  readonly scope?: import("../brain/turn-scope.js").TurnScope;
  readonly journal?: import("../brain/turn-journal.js").TurnJournal;
  /** @internal Shared across adapters, native tools, curated applications and index refresh. */
  readonly workerLock: KeyedLock;
  /** @internal Trusted server-state placement, revalidated at each turn. */
  readonly identitySentinelDirectory?: string;
  readonly brainPath?: string;
  /** @internal Host wiring (#1648). */
  readonly applicationPlanner?: ApplicationPlanner;
  /** @internal Host wiring (#2835). */
  readonly indexBatch?: import("../brain/index-batch.js").IndexBatch;
  /** @internal Hosted worker admission/reconciliation. */
  readonly policyProposals?: import("../brain/policy-proposal.js").PolicyProposals;
  readonly governedTurns?: import("../brain/governed-turn.js").GovernedTurns;
  /** @internal The extraction judge's Jev client (#4089). */
  readonly extractionJudge?: import("../classification/jev-client.js").JevClient;
  /** @internal Managed worktree lifecycle and the open worker generation of each running turn (#2430). */
  readonly referenceWorktrees?: import("../brain/reference-worktrees.js").ReferenceWorktrees;
  /** @internal Whether governed and strict turns open worker generations (#2432 enables it). */
  readonly referenceWorktreeAccess: boolean;
  /** @internal The agent tools over reference source and worktrees (#2432), present only with `referenceWorktreeAccess`. */
  readonly referenceTools?: import("../brain/reference-tools.js").ReferenceTools;
  /** @internal Hosted external compute (#3108). */
  readonly computeTools?: import("../brain/compute-host.js").ComputeHost;
  /** @internal The Apify operations (#3162). */
  readonly apify?: import("../apify/host.js").ApifyHost;
  /** @internal The host-owned web tools (#3685). */
  readonly webTools?: import("../web-tools/broker.js").WebBroker;
  /** @internal The host GitHub tools (#3797). */
  readonly githubTools?: import("../github/host.js").GithubToolsHost;
  /** @internal The host's Google credential and availability probe (#4206). */
  readonly google?: import("../google/credential.js").GoogleCredential;
  /** @internal Commit-confirmed Google state; no catalog fallback. */
  readonly googleState?: ReturnType<
    typeof import("../google/state-writes.js").createGoogleStateWrites
  >;
  /** @internal The host Gmail tools. */
  readonly googleTools?: import("../google/host.js").GoogleToolsHost;
  readonly googleOwner?: (principal: Principal) => boolean;
  readonly googleReadGrants?: import("../google/read-grants.js").GoogleReadGrants;
  readonly googleNoteGuard?: import("../google/note-guard.js").GoogleNoteGuard;
  /** @internal Whether a voice provider may receive a chat's Google results from an account (#5127, #5547). */
  readonly googleVoiceConfirmed?: (providerId: string, account?: string) => boolean;
  /** @internal The one check before any model receives a chat's history (#5547). */
  readonly googleHistory?: import("../google/training.js").GoogleHistoryAdmission;
  /** @internal The open worker generation of each running turn. */
  readonly referenceWorktreeGenerations: Map<
    string,
    import("../brain/reference-worktrees.js").ReferenceWorktreeGeneration
  > = new Map();
  readonly maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  /** @internal Host-owned confirmed preferences; no replaceable policy authority. */
  readonly sessionProfiles?: import("./session-profiles.js").SessionProfiles;
  /** @internal Host-owned inference accounting, not a replaceable budget provider. */
  readonly budgets?: import("../brain/turn-budgets.js").TurnBudgets;
  readonly cliProviderOrigins?: ReadonlyMap<string, readonly string[]>;
  /** @internal Host wiring (#1053). */
  readonly failureReplay: FailureReplay;
  readonly askUserFormLimits: AskUserFormLimits;
  /** @internal Turn bookkeeping shared with the package's own connection and dispatch modules. */
  readonly coordinator: TurnCoordinator;
  /** @internal Keep native leases/state open until cancelled runners settle. */
  readonly turnTasks = new Set<Promise<void>>();
  #closing = false;
  /** @internal Application shutdown refuses new runners; set once by `beginClosing`. */
  get closing(): boolean {
    return this.#closing;
  }
  /** @internal Receipt order is compared only within this host's session queues. */
  nextSendOrder = 0;
  /** @internal Host wiring (#1053). */
  readonly clients: ClientSet;
  readonly registry: BackendRegistry;
  /** @internal Host wiring (#1053). */
  catalog: SessionCatalog;
  appName: string;
  turnTimeoutMs: number;
  maxConcurrentSessions: () => number;
  readonly observability: Observability;
  /** @internal Host wiring (#1053). */
  readonly wsRate: { ratePerSecond: number; burst: number } | null;
  /** @internal Host wiring (#1053). */
  readonly isPrincipalValid: (principal: Principal) => boolean;
  readonly isPrincipalAuthorized: (principalId: string) => boolean;
  /** @internal Host wiring (#1053). */
  readonly activity: ActivityRuntime | null;
  /** @internal Host wiring (#1053). */
  readonly inbox: InboxStream | null;
  /** @internal Host wiring (#1053). */
  readonly inboxTools: ReturnType<typeof createInboxBridgeTools> | null;
  /** @internal Host wiring (#1053). */
  readonly drafts: AwaitableDraftStore | null;
  /** @internal Host wiring (#3153). */
  readonly attachmentLimits: import("@schlessera/brain-ui-sdk/protocol").AttachmentLimits | null;
  /** @internal Host wiring (#1053). */
  readonly toolPermissions: ToolPermissions | null;
  /**
   * Live-conversation orchestration, when a provider is registered.
   * @internal Host wiring (#1053).
   */
  readonly conversations: ConversationHost | null;
  /** Registered live services, fixed at construction (#3616). */
  readonly liveProviders: LiveProviderRegistry;
  /** @internal Host wiring (#1053). */
  readonly classifier: TurnClassifier | null;
  /**
   * Where pill labels are asked for (#1004); null when the host labels nothing.
   * @internal Host wiring (#1053).
   */
  readonly labels: PillLabels | null;
  /** @internal Host wiring (#1053). */
  readonly scratchPrune?: () => Promise<void>;
  /**
   * Scoped instruments, resolved once — `[ws]` is the existing log prefix.
   * @internal Host wiring (#1053).
   */
  readonly log: ReturnType<Observability["logger"]>;
  private readonly framesDropped: ReturnType<ReturnType<Observability["meter"]>["createCounter"]>;
  private readonly turnsStarted: ReturnType<ReturnType<Observability["meter"]>["createCounter"]>;
  private readonly turnsCompleted: ReturnType<ReturnType<Observability["meter"]>["createCounter"]>;
  private readonly turnsFailed: ReturnType<ReturnType<Observability["meter"]>["createCounter"]>;
  private readonly wsErrors: ReturnType<ReturnType<Observability["meter"]>["createCounter"]>;
  private readonly connectionsRefused: ReturnType<
    ReturnType<Observability["meter"]>["createCounter"]
  >;
  private readonly authorizationExpiryTimer: ReturnType<typeof setInterval>;
  /** Only outstanding reads are retained; no transcript or per-session cache. */
  readonly dialogue: DialogueJournal;
  /** @internal Concrete read-only host evidence reader. */
  readonly safetyHistory?: import("../governance/safety-history.js").SafetyHistory;
  /** @internal Browser-only individual verdict service. */
  readonly ownerSafetyReviews?: import("../governance/owner-safety-reviews.js").OwnerSafetyReviews;
  private readonly historyReads = new Set<{
    sessionId: string;
    changed: boolean;
    resultTurnId?: string;
  }>();
  private readonly trackedGrantSessions = new Set<string>();
  private readonly lastGrantSnapshots = new Map<string, string>();
  private readonly releaseSafetyGrantsListener?: () => void;

  constructor(options: WsHostOptions) {
    this.safetyTrust = options.safetyTrust;
    this.originTrust = options.originTrust;
    this.safetyHistory = options.safetyHistory;
    this.ownerSafetyReviews = options.ownerSafetyReviews;
    this.turnReverts = options.turnReverts;
    this.workerLock = options.workerLock ?? createKeyedLock();
    this.journal = options.journal;
    this.policyProposals = options.policyProposals;
    this.scope = options.scope;
    this.brainPath = options.brainPath;
    this.identitySentinelDirectory = options.identitySentinelDirectory;
    this.applicationPlanner = options.applicationPlanner;
    this.indexBatch = options.indexBatch;
    this.governedTurns = options.governedTurns;
    this.extractionJudge = options.extractionJudge;
    this.referenceWorktrees = options.referenceWorktrees;
    this.referenceWorktreeAccess = Boolean(
      options.referenceWorktrees && options.referenceWorktreeAccess,
    );
    if (this.referenceWorktreeAccess) this.referenceTools = options.referenceTools;
    this.computeTools = options.computeTools;
    this.apify = options.apify;
    this.webTools = options.webTools;
    this.githubTools = options.githubTools;
    this.google = options.google;
    this.googleTools = options.googleTools;
    this.googleState = options.googleState;
    this.googleOwner = options.googleOwner;
    this.googleReadGrants = options.googleReadGrants;
    this.googleNoteGuard = options.googleNoteGuard;
    this.googleVoiceConfirmed = options.googleVoiceConfirmed;
    this.googleHistory = options.googleHistory;
    this.maintenance = options.maintenance;
    this.sessionProfiles = options.sessionProfiles;
    this.budgets = options.budgets;
    this.cliProviderOrigins = options.cliProviderOrigins;
    this.askUserFormLimits = resolveAskUserFormLimits(options.askUserFormLimits);
    this.clients = new ClientSet(options.wsMaxConnections, (principalIds) => {
      this.coordinator.invalidateAuthorizations(principalIds);
      if (this.activity?.governanceDb) notifySafetyChanged(this.activity.governanceDb);
    });
    this.registry = options.registry;
    this.catalog = options.catalog;
    this.appName = options.appName ?? "Brain UI";
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrentSessions =
      options.maxConcurrentSessions ?? (() => DEFAULT_MAX_CONCURRENT_SESSIONS);
    this.observability = options.observability ?? createSilentObservability();
    this.log = this.observability.logger("ws");
    this.coordinator = new TurnCoordinator({
      log: this.log,
      // Every settled permission request, by any path, reaches the connections
      // that asked for host outcomes (#957).
      onApprovalSettled: (toolUseId, record) => {
        this.sendToCapable("toolResolution", {
          type: "tool_resolution",
          toolUseId,
          outcome: record.outcome,
          ...(record.sessionId ? { sessionId: record.sessionId } : {}),
          turnId: record.turnId,
          ...(record.channel ? { channel: record.channel } : {}),
          ...(record.reason ? { reason: record.reason } : {}),
          ...(record.expiryCause ? { expiryCause: record.expiryCause } : {}),
          ...(record.networkScope ? { networkScope: record.networkScope } : {}),
          ...(record.grantedByGrant ? { grantedByGrant: true } : {}),
        });
      },
      // Every change to a session's pending follow-ups reaches the connections
      // that asked for the queue (#1002).
      onQueueChanged: (sessionId, change) => {
        this.sendToCapable(FOLLOW_UP_QUEUE_CAPABILITY, this.followUpQueueFrame(sessionId, change));
      },
    });
    this.wsRate = options.wsRate && options.wsRate.ratePerSecond > 0 ? options.wsRate : null;
    this.isPrincipalValid = options.isPrincipalValid ?? (() => true);
    this.isPrincipalAuthorized = options.isPrincipalAuthorized ?? (() => false);
    this.activity = options.activity ?? null;
    this.inbox = options.inbox ?? null;
    this.inboxTools = options.inboxTools ?? null;
    this.drafts = options.drafts ?? null;
    this.attachmentLimits =
      options.drafts && options.attachmentLimits ? options.attachmentLimits : null;
    this.toolPermissions = options.toolPermissions ?? null;
    const live = (this.liveProviders = createLiveProviderRegistry(options));
    const saved = options.liveDefaultProvider ?? (() => null);
    this.conversations =
      live.providers.length > 0
        ? new ConversationHost(this, live, saved, options.livePersonas)
        : null;
    // Retained history reaches every login of its account (#3963), never another account.
    const audience = (owner: DialogueOwner) => (principalId: string) => {
      if (principalId === owner.principal_id) return true;
      try {
        return this.catalog.dialogueAudience?.(owner, principalId) === true;
      } catch {
        return false;
      }
    };
    this.dialogue = new DialogueJournal(
      this.catalog,
      (page, principalId, owner) => {
        this.clients.broadcast(
          { type: "dialogue_history", ...page },
          undefined,
          "sessionDialogue",
          owner ? audience(owner) : principalId,
        );
      },
      (owner, cause, kind) => {
        const finish = this.conversations?.storageFailing(owner.id);
        const message =
          cause === "storage_indeterminate"
            ? "Conversation text persistence could not be confirmed. Voice stopped; history may be incomplete. Restore storage before restarting voice."
            : kind === "backend"
              ? "Original discussion position could not be saved. The complete answer remains in chat history. Check storage before restarting voice."
              : cause === "queue_pressure"
                ? "Conversation text is arriving faster than it can be saved. Voice capture stopped at the pending-write limit. The unsaved tail is unavailable after reload. Let pending writes finish and check storage before restarting voice."
                : "Conversation text could not be saved. The unsaved tail is unavailable after reload. Restore storage before restarting voice.";
        this.clients.broadcast(
          {
            type: "error",
            code:
              cause === "storage_indeterminate"
                ? "DIALOGUE_INDETERMINATE"
                : cause === "queue_pressure"
                  ? "DIALOGUE_PENDING_PRESSURE"
                  : "DIALOGUE_STORAGE",
            historyOwnerId: owner.id,
            ...(owner.session_id ? { sessionId: owner.session_id } : {}),
            message,
          },
          undefined,
          "sessionDialogue",
          audience(owner),
        );
        // The write watchdog already withheld unknown observations for this owner.
        if (cause === "storage_indeterminate") {
          finish?.(message);
          return;
        }
        // Drain already observed text before closing its epoch, preserving the unsaved tail.
        void this.dialogue.settleOwner(owner).then(
          () => finish?.(message),
          (error) => {
            if (!(error instanceof StorageSettlementIndeterminate)) {
              finish?.(message);
              return;
            }
            const unknown =
              "Conversation text persistence could not be confirmed. Voice stopped; history may be incomplete. Restore storage before restarting voice.";
            this.clients.broadcast(
              {
                type: "error",
                code: "DIALOGUE_INDETERMINATE",
                historyOwnerId: owner.id,
                ...(owner.session_id ? { sessionId: owner.session_id } : {}),
                message: unknown,
              },
              undefined,
              "sessionDialogue",
              audience(owner),
            );
            finish?.(unknown);
          },
        );
      },
    );
    this.classifier = options.classifier ?? null;
    this.labels = options.labeller?.enabled
      ? createPillLabels({
          labeller: options.labeller,
          catalog: this.catalog,
          coordinator: this.coordinator,
        })
      : null;
    if (options.scratchPrune) this.scratchPrune = options.scratchPrune;
    this.failureReplay = new FailureReplay(this.catalog, this.log);
    const meter = this.observability.meter("ws");
    this.framesDropped = meter.createCounter("ws.frames.dropped", {
      description: "Inbound frames refused before reaching a handler",
    });
    this.turnsStarted = meter.createCounter("turns.started", {
      description: "Turns handed to a backend",
    });
    this.turnsCompleted = meter.createCounter("turns.completed", {
      description: "Turns whose backend call resolved without throwing",
    });
    this.turnsFailed = meter.createCounter("turns.failed", {
      description: "Turn failures surfaced to the client, by error code",
    });
    this.wsErrors = meter.createCounter("ws.errors", {
      description: "Transport errors reported by the socket layer",
    });
    this.connectionsRefused = meter.createCounter("ws.connections.refused", {
      description: "WebSocket connections refused before admission",
    });
    const grantDb = this.activity?.governanceDb;
    if (grantDb) {
      try {
        const rows = grantDb
          .query<{ session_id: string }, []>(
            "SELECT DISTINCT g.session_id FROM governance_events g INNER JOIN sessions s ON s.id = g.session_id WHERE g.kind = 'network_grant' AND g.session_id IS NOT NULL",
          )
          .all();
        for (const row of rows) {
          try {
            assertLive(grantDb, [["session", row.session_id]]);
            this.trackedGrantSessions.add(row.session_id);
          } catch {
            /* Retired session: do not track or broadcast grants. */
          }
        }
      } catch {
        /* Unmigrated or minimal test db. */
      }
      const onSafetyChanged = (sessionId?: string | null) => {
        this.syncNetworkGrants(sessionId);
      };
      safetyQueue(grantDb).listeners.add(onSafetyChanged);
      this.releaseSafetyGrantsListener = () => {
        safetyQueue(grantDb).listeners.delete(onSafetyChanged);
      };
    }
    this.authorizationExpiryTimer = setInterval(() => {
      this.expireAuthorizationContexts();
      this.safetyHistory?.poll();
      this.syncNetworkGrants();
    }, AUTHORIZATION_EXPIRY_SWEEP_MS);
    this.authorizationExpiryTimer.unref?.();
  }

  /** Compute active network grants for one session and its owning principal (#3595). */
  private readSessionNetworkGrants(sessionId: string): {
    owner: NonNullable<ReturnType<typeof resolveSessionOwner>>;
    grants: ReturnType<typeof listActiveNetworkGrants>;
  } | null {
    const db = this.activity?.governanceDb;
    if (!db) return null;
    try {
      assertLive(db, [["session", sessionId]]);
      if (!db.query("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) return null;
      const owner = resolveSessionOwner(db, sessionId);
      if (!owner) return null;
      const generation = sessionHistoryGeneration(db, null, sessionId);
      const classes = unresolvedTaintClasses(db, null, sessionId);
      const coverageComplete =
        (
          this.activity?.governanceWrites?.safety(null, sessionId) ??
          safetyProjectionWithOverlay(db, null, sessionId)
        ).coverage.state === "complete";
      const grants = listActiveNetworkGrants(db, sessionId, generation, classes, coverageComplete);
      return { owner, grants };
    } catch {
      return null;
    }
  }

  /**
   * Send active network grants for one session to a single reconnecting/resuming socket (#3595).
   * @internal Host wiring (#3595).
   */
  sendNetworkGrants(ws: WSContext, sessionId: string, principalId: string): void {
    const db = this.activity?.governanceDb;
    if (!db) return;
    const read = this.readSessionNetworkGrants(sessionId);
    if (!read || !sameAccount(db, read.owner, principalId)) return;
    if (read.grants.length > 0) {
      this.trackedGrantSessions.add(sessionId);
      this.lastGrantSnapshots.set(sessionId, JSON.stringify(read.grants));
    }
    this.sendMessage(ws, {
      type: "network_grants",
      sessionId,
      grants: read.grants,
    });
  }

  /** Re-broadcast network grants for tracked sessions whenever taint, coverage or history generation changes (#3595, #5131). */
  private syncNetworkGrants(changedSessionId?: string | null): void {
    if (
      this.trackedGrantSessions.size === 0 ||
      this.#closing ||
      !this.clients.anyDeclares(NETWORK_GRANTS_CAPABILITY)
    )
      return;
    const targets = changedSessionId
      ? this.trackedGrantSessions.has(changedSessionId)
        ? [changedSessionId]
        : []
      : [...this.trackedGrantSessions];
    for (const sessionId of targets) {
      const read = this.readSessionNetworkGrants(sessionId);
      if (!read) {
        this.trackedGrantSessions.delete(sessionId);
        this.lastGrantSnapshots.delete(sessionId);
        continue;
      }
      const encoded = JSON.stringify(read.grants);
      if (this.lastGrantSnapshots.get(sessionId) === encoded) {
        if (read.grants.length === 0) {
          this.trackedGrantSessions.delete(sessionId);
          this.lastGrantSnapshots.delete(sessionId);
        }
        continue;
      }
      this.publishNetworkGrants(sessionId, read, encoded);
    }
  }

  private publishNetworkGrants(
    sessionId: string,
    read: NonNullable<ReturnType<WsHost["readSessionNetworkGrants"]>>,
    encoded: string = JSON.stringify(read.grants),
  ): void {
    const db = this.activity?.governanceDb;
    if (!db) return;
    const { owner, grants } = read;
    if (grants.length > 0) {
      this.trackedGrantSessions.add(sessionId);
      this.lastGrantSnapshots.set(sessionId, encoded);
    } else {
      this.trackedGrantSessions.delete(sessionId);
      this.lastGrantSnapshots.delete(sessionId);
    }
    const msg: ServerMessage = {
      type: "network_grants",
      sessionId,
      grants,
    };
    this.observeHistoryProgress(msg);
    this.clients.broadcast(
      msg,
      () => {
        this.framesDropped.add(1, { reason: "broadcast_send_failed", direction: "outbound" });
      },
      NETWORK_GRANTS_CAPABILITY,
      (principalId) => sameAccount(db, owner, principalId),
    );
  }

  /** Broadcast active network grants for one session to capable clients of that session's account (#3595). */
  broadcastNetworkGrants(sessionId: string): void {
    const db = this.activity?.governanceDb;
    if (!db) return;
    if (!this.clients.anyDeclares(NETWORK_GRANTS_CAPABILITY)) {
      // Nobody can be told now. Keep a session for the next sync only while
      // it has grants to tell, or a told grant to retract (#5263).
      const read = this.readSessionNetworkGrants(sessionId),
        last = this.lastGrantSnapshots.get(sessionId);
      const told = last !== undefined && last !== UNTOLD_GRANTS;
      if (read?.grants.length) {
        this.trackedGrantSessions.add(sessionId);
        this.lastGrantSnapshots.set(sessionId, told ? UNPUBLISHED_TOLD_GRANTS : UNTOLD_GRANTS);
      } else if (!read || !told) {
        this.trackedGrantSessions.delete(sessionId);
        this.lastGrantSnapshots.delete(sessionId);
      }
      return;
    }
    const read = this.readSessionNetworkGrants(sessionId);
    if (!read) {
      this.trackedGrantSessions.delete(sessionId);
      this.lastGrantSnapshots.delete(sessionId);
      return;
    }
    this.publishNetworkGrants(sessionId, read);
  }

  /**
   * A metering bucket for one new connection, or null when metering is off.
   * @internal Host wiring (#1053).
   */
  newRateLimiter(): FrameRateLimiter | null {
    return this.wsRate ? new FrameRateLimiter(this.wsRate) : null;
  }

  /**
   * Record a frame this server refused, and say so.
   *
   * Before this existed, every rejection answered the client and vanished:
   * `parseClientMessage` failures were never logged, so the validation we
   * already shipped had no observability at all. `reason` is a bounded token,
   * never the frame body — the payload is caller-supplied and can be 12 MB.
   * @internal Host wiring (#1053).
   */
  reportDroppedFrame(reason: string, detail?: string): void {
    this.framesDropped.add(1, { reason, direction: "inbound" });
    this.log.emit({
      severityText: "WARN",
      body: "inbound frame rejected",
      attributes: detail ? { reason, detail } : { reason },
    });
  }

  /**
   * Record a socket refused because this process has reached its connection cap.
   * @internal Host wiring (#1053).
   */
  reportRefusedConnection(): void {
    this.connectionsRefused.add(1, { reason: "connection_limit" });
    this.log.emit({
      severityText: "WARN",
      body: "websocket connection refused",
      attributes: {
        reason: "connection_limit",
        "connection.limit": this.clients.maxConnections,
      },
    });
  }

  /**
   * A turn began executing: counted, and logged with its correlation ids.
   * @internal Host wiring (#1053).
   */
  reportTurnStarted(turn: TurnLogContext): void {
    this.turnsStarted.add(1);
    this.log.emit({
      severityText: "INFO",
      body: "turn started",
      attributes: turnLogAttributes(turn),
    });
  }

  /**
   * One line per `session_resume` (#1328), so a client that restored the
   * wrong transcript, or none, can be traced from the host's log: which
   * session, and whether its history was sent (`loaded`, with how many
   * messages), failed to load (`error`), or was withheld because the
   * connection lost its authorization while the history was read (`unauthorized`).
   * @internal Host wiring (#1053).
   */
  reportSessionResume(
    sessionId: string,
    outcome: "loaded" | "error" | "unauthorized",
    detail?: { messages?: number; error?: string },
  ): void {
    this.log.emit({
      severityText: outcome === "error" ? "WARN" : "INFO",
      body: "session resume",
      attributes: {
        "session.id": sessionId,
        outcome,
        ...(detail?.messages !== undefined ? { "history.messages": detail.messages } : {}),
        ...(detail?.error !== undefined ? { error: detail.error } : {}),
      },
    });
  }

  /**
   * Replayed history with its classified blocks joined on (D42); unchanged without a classifier.
   * @internal Host wiring (#1053).
   */
  attachMessageBlocks(
    sessionId: string,
    messages: SessionHistoryMessage[],
  ): SessionHistoryMessage[] {
    return this.classifier ? this.classifier.attach(sessionId, messages) : messages;
  }

  /**
   * Publish a history only if no turn started or ended while it was read.
   * A backend may sample before awaiting, so delivery time cannot establish
   * freshness (#1917). Retry one overlapping read; continued change reports
   * the ordinary load error instead of replacing newly delivered messages.
   * `publish` runs synchronously under the check, including the replay's
   * final status: returning the messages would open another async race.
   * @internal Shared by explicit resume and snapshot-on-connect.
   */
  async publishHistory(
    sessionId: string,
    backend: AgentBackend,
    authorized: () => boolean,
    publish: (messages: SessionHistoryMessage[]) => void,
  ): Promise<boolean> {
    const turn = this.coordinator.bySession.get(sessionId);
    const read = {
      sessionId,
      changed: false,
      resultTurnId: turn?.lastResult ? turn.turnId : undefined,
    };
    this.historyReads.add(read);
    const attempt = async (): Promise<"published" | "changed" | "unauthorized"> => {
      await this.failureReplay.wait(sessionId);
      if (!authorized()) return "unauthorized";
      // Changes before sampling are already part of this attempt's history.
      read.changed = false;
      const messages = await backend.getHistory(sessionId);
      if (!authorized()) return "unauthorized";
      await this.failureReplay.wait(sessionId);
      // Catalog rows and proposal binds commit off the event loop (#2850):
      // the history is joined onto what was submitted before it was read.
      await this.historySettled();
      if (!authorized()) return "unauthorized";
      if (read.changed) return "changed";
      publish(messages);
      return "published";
    };
    try {
      const first = await attempt();
      if (first !== "changed") return first === "published";
      const second = await attempt();
      if (second === "changed")
        throw new Error("Session changed while its history was loading. Try again.");
      return second === "published";
    } finally {
      this.historyReads.delete(read);
    }
  }

  /** Live transcript transitions invalidate only reads of their own session. */
  private observeHistoryProgress(msg: ServerMessage): void {
    const terminal =
      msg.type === "result" ||
      (msg.type === "status" && (msg.status === "idle" || msg.status === "cancelled"));
    if (!terminal && msg.type !== "session_info" && !(msg.type === "session_queue" && msg.started))
      return;
    const sessionId = "sessionId" in msg ? msg.sessionId : undefined;
    if (!sessionId) return;
    const turnId = "turnId" in msg ? msg.turnId : undefined;
    for (const read of this.historyReads) {
      if (read.sessionId !== sessionId) continue;
      // The backend result and host cleanup report the same terminal. The
      // latter must not invalidate a reread begun after the former. A
      // cancelled status can precede its result, which still invalidates.
      if (msg.type === "status" && terminal && turnId && read.resultTurnId === turnId) continue;
      read.changed = true;
      if (msg.type === "result") read.resultTurnId = turnId;
    }
  }

  /**
   * Settles once every catalog write and proposal bind submitted before it
   * has settled (#2850). Await it before `prepareHistory`.
   * @internal Host wiring.
   */
  async historySettled(): Promise<void> {
    await withinStorageBudget(
      Promise.all([
        this.dialogue.settled(),
        this.catalog.settled?.(),
        this.policyProposals?.settled(),
        this.classifier?.settled?.(),
      ]),
      "History settlement",
    );
  }

  /**
   * Replayed history as the host sends it: each observed turn's id on the
   * answer that ended it (#964), the context blocks of locally
   * answered commands stripped from the prompts that carried them, each user
   * message's recorded source joined on, with or without a classifier, then
   * its classified blocks, and last the local exchanges put back in place
   * (#582). The exchanges go in last so the source join still counts only
   * the messages the backend replayed. A session without exchanges replays
   * exactly as it did before they existed.
   * @internal Host wiring (#1053).
   */
  prepareHistory(
    sessionId: string,
    messages: SessionHistoryMessage[],
    strictSources = false,
  ): SessionHistoryMessage[] {
    // The last synchronous step before any history is published (#3230):
    // a chat retired while its native history was read publishes nothing.
    if (this.catalog.chatRetired?.({ sessionId })) throw new ChatRetiredError();
    // Turn ids first: boundaries were observed on the backend's own messages.
    messages = this.catalog.attachTurnBoundaries?.(sessionId, messages) ?? messages;
    if (this.journal) {
      // One batched read per kind for the whole chat, not one per turn (#4800).
      const turnIds = messages.flatMap((message) =>
        message.role === "assistant" && message.turnId ? [message.turnId] : [],
      );
      const summaries = this.journal.summaries(turnIds),
        receipts = this.budgets?.savedReceipts(turnIds);
      messages = messages.map((message) => {
        if (message.role !== "assistant" || !message.turnId) return message;
        const budget = receipts?.get(message.turnId);
        return {
          ...message,
          journal: { ...summaries.get(message.turnId)!, ...(budget ? { budget } : {}) },
        };
      });
    }
    messages = this.policyProposals?.attachHistory(sessionId, messages) ?? messages;
    messages = this.catalog.attachTurnFailures?.(sessionId, messages) ?? messages;
    const exchanges = this.catalog.loadLocalExchanges?.(sessionId) ?? [];
    const { messages: stripped, carriers } = stripLocalContext(
      stripLegacyBudgetNotes(messages),
      exchanges,
    );
    const withSources =
      this.catalog.attachMessageSources?.(sessionId, stripped, strictSources) ?? stripped;
    const joined = spliceLocalExchanges(
      this.attachMessageBlocks(sessionId, withSources),
      exchanges,
      carriers,
    );
    return this.catalog.attachRetryRequest?.(sessionId, joined) ?? joined;
  }

  /**
   * Effect-owning work on a chat refuses its deletion (#3230): a running or
   * starting turn, queued follow-ups, or unsettled live-conversation tasks.
   * The owner stops or reconciles them first; deletion never cancels them.
   * @internal Host wiring.
   */
  chatBusy(identities: RetiredChatIdentities): boolean {
    for (const sessionId of identities.sessions) {
      if (
        this.coordinator.bySession.has(sessionId) ||
        this.coordinator.startingBySession.has(sessionId) ||
        this.coordinator.pendingFollowUps(sessionId).length > 0
      )
        return true;
    }
    return this.conversations?.busy(identities) ?? false;
  }

  /**
   * A chat was retired (#3230): end its live conversation epochs and tell the
   * owner's capable clients to drop their projections of it. Readers already
   * refuse it, so a client that never learns this still cannot read it.
   * @internal Host wiring.
   */
  chatRetired(
    principalId: string,
    retirement: { identities: RetiredChatIdentities; generation: number },
  ): void {
    for (const retiredSessionId of retirement.identities.sessions) {
      this.trackedGrantSessions.delete(retiredSessionId);
      this.lastGrantSnapshots.delete(retiredSessionId);
    }
    this.safetyHistory?.retire(
      retirement.identities.sessions,
      retirement.identities.dialogueOwners,
    );
    this.conversations?.retire(retirement.identities);
    const sessionId = retirement.identities.sessions[0];
    this.clients.broadcast(
      {
        type: "chat_retired",
        ...(sessionId ? { sessionId } : {}),
        historyOwnerIds: [...retirement.identities.dialogueOwners],
        generation: retirement.generation,
      },
      undefined,
      CHAT_DELETION_CAPABILITY,
      principalId,
    );
  }

  /**
   * A turn's backend call resolved: counted, and logged with its duration.
   * @internal Host wiring (#1053).
   */
  reportTurnCompleted(turn: TurnLogContext, durationMs: number): void {
    this.turnsCompleted.add(1);
    this.log.emit({
      severityText: "INFO",
      body: "turn completed",
      attributes: { ...turnLogAttributes(turn), "duration.ms": durationMs },
    });
  }

  /**
   * Record a turn failure the client is being told about. Before this existed
   * every such failure was an error FRAME only — visible on one phone screen,
   * absent from the server's own record.
   *
   * `code` is the bounded error-frame code (it feeds a counter attribute);
   * `error` is the thrown message and rides only on the log record — never a
   * caller-supplied frame body, per the reportDroppedFrame model.
   * @internal Host wiring (#1053).
   */
  reportTurnFailed(code: string, turn: TurnLogContext, error?: string): void {
    this.turnsFailed.add(1, { code });
    this.log.emit({
      // A busy session is the client racing itself; everything else is a
      // failure the operator should see.
      severityText: code === "SESSION_BUSY" ? "WARN" : "ERROR",
      body: "turn failed",
      attributes: {
        code,
        ...turnLogAttributes(turn),
        ...(error ? { error } : {}),
      },
    });
  }

  /**
   * Record a socket that closed abnormally. This is the transport-error signal
   * available on Bun: hono's Bun adapter dispatches only open/message/close
   * (never WSEvents.onError, and Bun's ServerWebSocket has no error callback),
   * so a transport failure surfaces as a close with an abnormal code.
   * @internal Host wiring (#1053).
   */
  reportAbnormalClose(code: number): void {
    this.wsErrors.add(1, { "close.code": code });
    this.log.emit({
      severityText: "WARN",
      body: "websocket closed abnormally",
      attributes: { "close.code": code },
    });
  }

  /**
   * Fan a frame out to every attached client (size-bounded per frame).
   * @internal Host wiring (#1053).
   */
  sendToClients(msg: ServerMessage): void {
    this.observeHistoryProgress(msg);
    if (!this.closing) this.dialogue.backend(msg);
    this.clients.broadcast(msg, () => {
      // Outbound counterpart of reportDroppedFrame: the peer never saw this
      // frame. Counted only — a dead socket would otherwise WARN per frame
      // until its onClose prunes it.
      this.framesDropped.add(1, {
        reason: "broadcast_send_failed",
        direction: "outbound",
      });
    });
  }

  /**
   * A session's pending follow-ups, whole, with what just changed (#1002).
   * @internal Host wiring (#1053).
   */
  followUpQueueFrame(sessionId: string, change: FollowUpQueueChange = {}): ServerSessionQueue {
    // A reason can be a backend's routing error; the SDK refuses the whole
    // frame over one longer than 500 characters.
    const why = change.dropped?.reason ?? "";
    const reason = why.length > 500 ? `${why.slice(0, 499)}…` : why;
    const dropped = change.dropped?.entries
      .map((entry) => ({
        id: entry.followUpId ?? "",
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
        reason,
      }))
      .filter((entry) => entry.id);
    return {
      type: "session_queue",
      sessionId,
      followUps: this.coordinator
        .pendingFollowUps(sessionId)
        .map(followUpView)
        .filter((view) => view.id),
      ...(change.started?.entry.followUpId
        ? { started: { ...followUpView(change.started.entry), turnId: change.started.turnId } }
        : {}),
      ...(dropped?.length ? { dropped } : {}),
    };
  }

  /**
   * Fan a negotiated frame out to the clients that declared `capability`.
   * @internal Host wiring (#1053).
   */
  sendToCapable(capability: string, msg: ServerMessage): void {
    this.observeHistoryProgress(msg);
    this.clients.broadcast(
      msg,
      () => {
        this.framesDropped.add(1, { reason: "broadcast_send_failed", direction: "outbound" });
      },
      capability,
    );
  }

  /**
   * Apply principal-store revocation to every in-memory authority boundary.
   * Running turns are marked but deliberately not aborted.
   * @internal Host wiring (#1053).
   */
  revokePrincipals(
    principalIds: readonly string[],
    code: number,
    reason: string,
  ): void | Promise<void> {
    this.safetyHistory?.revoke(principalIds);
    const revoked = new Set(principalIds);
    if (revoked.size === 0) return;
    const affectedRunning = this.coordinator.revokePrincipals(revoked);
    if (this.activity?.governanceDb) notifySafetyChanged(this.activity.governanceDb);
    const unbinding: Promise<number>[] = [];
    for (const principalId of revoked) {
      this.clients.closeFor(principalId, code, reason);
      this.activity?.stream.dropFor(principalId);
      this.inbox?.dropFor(principalId);
      const unbound = this.activity?.pushSender?.unbindPrincipal(principalId);
      if (unbound instanceof Promise) unbinding.push(unbound);
    }
    for (const turn of affectedRunning) {
      turn.recorder?.recordPrincipalRevocation(turn.principalId);
    }
    if (unbinding.length) return Promise.all(unbinding).then(() => {});
  }

  /**
   * Route expiry through the same full boundary as explicit revocation.
   * @internal Host wiring (#1053).
   */
  expireAuthorizationContexts(now: number = Date.now()): void {
    const expired = new Set<string>();
    this.coordinator.collectExpiredPrincipalIds(now, expired);
    const revoked = this.revokePrincipals(
      [...expired],
      SESSION_EXPIRED_CLOSE_CODE,
      SESSION_EXPIRED_CLOSE_REASON,
    );
    if (revoked instanceof Promise)
      void revoked.catch((error) =>
        this.log.emit({
          severityText: "WARN",
          body: "expired principal push unbind failed",
          attributes: { error: error instanceof Error ? error.message : String(error) },
        }),
      );
  }

  /**
   * Refuse new runners from now on. Application shutdown calls it first, so
   * nothing starts while the rest of the app drains.
   * @internal Host wiring (#2515).
   */
  beginClosing(): void {
    this.#closing = true;
  }

  /** Stop host-owned timers during application/test teardown. */
  close(): Promise<void> {
    this.beginClosing();
    this.releaseSafetyGrantsListener?.();
    this.coordinator.cancelAll("Server shutting down");
    clearInterval(this.authorizationExpiryTimer);
    this.safetyHistory?.close();
    this.scope?.close();
    this.inbox?.close();
    this.conversations?.closeAll();
    return this.dialogue.settledWithinBudget(true);
  }

  /**
   * Send a frame to one specific socket (size-bounded).
   * @internal Host wiring (#1053).
   */
  sendMessage(ws: WSContext, msg: ServerMessage): void {
    sendTo(ws, msg);
  }
}
