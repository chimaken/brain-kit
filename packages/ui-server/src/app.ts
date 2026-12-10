import { createGoogleApprovalRoutes } from "./routes/google-approvals.js";
import {
  googleBrainId,
  googleLedgerPath,
  openGoogleLedger,
} from "@schlessera/brain-common/internal/google-ledger";
import { createGoogleAllowances } from "./google/allowances.js";
import { credentialedIndexRefresh } from "./brain/credentialed-index-refresh.js";
import { indexFailureLog } from "./brain/index-failure.js";
import {
  recordMaintenanceReceipt,
  startupReleaseFailure,
} from "./brain/host-maintenance-receipts.js";
import {
  createNativeStartupReleases,
  setNativeStartupReleases,
} from "./brain/native-startup-releases.js";
import type { IndexUpdateReceipt } from "./brain/index-update-receipt.js";
import { CombinedSafetyReviews } from "./governance/combined-safety-reviews.js";
import { createReferenceOwnerContinuity } from "./brain/reference-owner-resolution.js";
import { createTrustSettings } from "./brain/trust-settings.js";
import { createTrustSettingsRoutes } from "./routes/trust-settings.js";
import { createTrustGitHubIdentity } from "./brain/trust-github-identity.js";
import { SafetyHistory } from "./governance/safety-history.js";
import { createSessionSafetyRoutes } from "./routes/session-safety.js";
import { createNetworkGrantRoutes } from "./routes/network-grants.js";
import { createOwnerSafetyReviewRoutes } from "./routes/owner-safety-review.js";
import { OwnerSafetyReviews } from "./governance/owner-safety-reviews.js";
import { occurrence } from "./governance/occurrence.js";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { STORAGE_SETTLEMENT_MS } from "./db/settlement.js";
import { guardSqliteCleanup } from "./db/write-worker.js";
import { createAppDisposal } from "./app-disposal.js";
import { createStorageHistory } from "./storage/history-store.js";
import { aggregateCollection } from "./storage/history-model.js";
import { createSharedStorageScan } from "./storage/shared-scan.js";
import { createStorageNotifier } from "./storage/notify.js";
import { createStorageGuidance } from "./storage/guidance.js";
import { createStorageSampling } from "./storage/sampling.js";
import storagePackage from "../package.json" with { type: "json" };
import { createStorageRemoval } from "./storage/removal.js";
import { createStorageRemovalRoutes } from "./routes/storage-removal.js";
import { createStorageMaintenance } from "./storage/maintenance.js";
import { createStorageMaintenanceRoutes } from "./routes/storage-maintenance.js";
import { createStorageCoordinator } from "./storage/coordinator.js";
import { createStorageRoutes } from "./routes/storage.js";
import type { StorageStore } from "./storage/collect.js";
import { createPolicyProposals } from "./brain/policy-proposal.js";
import { createAgentPolicyRoutes } from "./routes/agent-policy.js";
import { createPolicyProposalRoutes } from "./routes/policy-proposals.js";
import { createTurnBudgets } from "./brain/turn-budgets.js";
import { maintenanceProviderMeter } from "./brain/provider-meter.js";
import { createTrackRoutes } from "./routes/tracks.js";
import {
  createAccountPartitionKeys,
  deriveAccountPartitionKey,
} from "./middleware/account-partition.js";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Database } from "bun:sqlite";
import { cors } from "hono/cors";
import { serveStatic } from "hono/bun";
import { dirname, isAbsolute, join, resolve } from "path";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { createTurnScope } from "./brain/turn-scope.js";
import {
  onUnqualifiedLaunch,
  prepareNativeWorkerStartupView,
  unqualifiedLaunches,
  type WorkerPrivateStateEvent,
} from "@schlessera/brain-host-runtime/internal";
import { createCodeChangeHistory } from "./brain/code-change-history.js";
import { createTurnJournal } from "./brain/turn-journal.js";
import { createJournalRoutes } from "./routes/journal.js";
import { createTurnReverts } from "./brain/turn-revert.js";
import { createTurnRevertRoutes } from "./routes/turn-revert.js";
import { createGoogleCredential } from "./google/credential.js";
import { createGoogleStateWrites, isDraftSendLocked } from "./google/state-writes.js";
import { initializeGoogleWrites } from "./google/startup.js";
import { createGoogleToolsHost, googlePrincipalKind } from "./google/host.js";
import { createGmailWriteFactories } from "./google/gmail-writes.js";
import { governancePolicyReaderFor } from "./brain/governance-policy.js";
import { createGoogleReadGrants } from "./google/read-grants.js";
import {
  createGoogleReadApprovals,
  type GoogleReadApprovalStorage,
} from "./google/read-approvals.js";
import { createGoogleReadGrantRoutes } from "./routes/google-read-grants.js";
import { createGoogleDisconnectRoutes } from "./routes/google-disconnect.js";
import { createGoogleDisconnect, googleWritePurgeSteps } from "./google/disconnect.js";
import { createGoogleDisconnectStore } from "./google/disconnect-store.js";
import { createGoogleNotePrints } from "./google/note-prints.js";
import { createGoogleNoteGuard } from "./google/note-guard.js";
import { createGoogleTrainingConfirmations } from "./google/training-confirmations.js";
import {
  createGoogleHistoryAdmission,
  createGoogleTrainingGate,
  googleVoiceConfirmed,
} from "./google/training.js";
import { createGoogleTrainingConfirmationRoutes } from "./routes/google-training-confirmations.js";
import { createGoogleSettingsRoutes } from "./routes/google-settings.js";
import { createGoogleEndpointCheck, createGooglePolicyEdits } from "./google/settings.js";
import { createGoogleDetailRoutes } from "./routes/google-details.js";
import { createGoogleUndoRoutes } from "./routes/google-undo.js";
import { createGoogleInverseReader } from "./google/undo.js";
import { googleHostLayout, googleWorkerMasks } from "./google/home.js";
import {
  ambientExecConfig,
  apifyLedgerPath,
  apifyTokenSource,
  computeConfigForDbPath,
  githubToolsTokenSource,
  googleHostEnv,
  referenceCredentialValues,
  resolveComputeConfig,
  resolveServerConfig,
  resolveWebSearchEnv,
  subprocessEnv,
  type ServerConfig,
} from "./config/env.js";
import { createHostWebTools } from "./web-tools/host.js";
import {
  APIFY_AUTHORITY_SETTING,
  apifyBrainId,
  createApifyAuthority,
  governanceApifyPolicy,
  openApifyLedger,
  type ApifyLedger,
} from "@schlessera/brain-apify/internal";
import { createApifyRoutes } from "./routes/apify.js";
import { createApifyHost } from "./apify/host.js";
import { createGithubToolsHost } from "./github/host.js";
import { createGithubDetails } from "./github/details.js";
import { chatOwnedBy, resolveChat } from "./ws/chat-lifecycle.js";
import { createGithubDetailRoutes } from "./routes/github-details.js";
import { createApifyPolicyEdits } from "./apify/settings.js";
import { apifyBudgetSource } from "./apify/budget-liability.js";
import { declaredContentRenderers } from "./brain/content-renderers.js";
import { createHealthRoutes, createStatusRoutes } from "./routes/health.js";
import { createSubscriptionMonitor } from "./agent/subscription.js";
import {
  probeWorkerHostRecorded,
  probeWorkerHostRecordedAsync,
  ROOT_SERVER_WARNING,
  serverRunsAsRoot,
} from "./agent/worker-host.js";
import type { WorkerHostMode } from "./activity/runtime-status.js";
import { resolveWebSearchConfigPath } from "@schlessera/brain-ui-sdk/internal";
import {
  createNativeBrainManagerClient,
  PROVIDER_CACHE_FILES,
  workerLimitsStatus,
  type WorkerHostProbe,
} from "@schlessera/brain-host-runtime/internal";
import type { WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainRoutes } from "./routes/brain.js";
import { createOwnerPolicyReviews, OwnerPolicyReviewError } from "./brain/owner-policy-reviews.js";
import { createSessionProfiles } from "./ws/session-profiles.js";
import { createSessionProfileRoutes } from "./routes/session-profiles.js";
import { createSessionRoutes } from "./routes/sessions.js";
import { createChatDeletionRoutes } from "./routes/chat-deletions.js";
import { createChatDeletion } from "./ws/chat-deletion.js";
import { createDraftRoutes } from "./routes/drafts.js";
import { createMarkupRoutes } from "./routes/markup.js";
import { createSessionRecoveryRoutes } from "./routes/session-recovery.js";
import { supportsSessionRecovery } from "./ws/recovery.js";
import { createDraftWrites } from "./drafts/writes.js";
import { createAttachmentRoutes } from "./attachments/routes.js";
import { createAttachmentReadRoutes } from "./routes/attachment-reads.js";
import {
  ATTACHMENT_SWEEP_INTERVAL_MS,
  reconcileAttachments,
  sweepAttachments,
} from "./attachments/sweep.js";
import {
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TOTAL_BYTES,
} from "@schlessera/brain-ui-sdk/protocol";
import { createActivityRoutes } from "./routes/activity.js";
import { createGovernanceRoutes } from "./routes/governance.js";
import { createTranscriptionRoutes } from "./routes/transcriptions.js";
import { createTranscriptionWrites } from "./voice/transcription-writes.js";
import { createSettingsWrites } from "./db/settings-writes.js";
import { createSpeechProviderRegistry } from "./voice/speech-providers.js";
import { createVoiceRoutes } from "./routes/voice.js";
import { createVoicePersonaRoutes } from "./routes/voice-personas.js";
import { createLivePersonaService } from "./voice/personas.js";
import { createFilesRoutes, HTML_PREVIEW_CSP, HTML_PREVIEW_PATH } from "./routes/files.js";
import { createInboxIntake } from "./inbox/intake.js";
import { createQueueRoutes } from "./routes/queue.js";
import { createScheduleRoutes } from "./routes/schedules.js";
import { createScheduleService, gitCheckIgnored } from "./schedules/service.js";
import { createShareRoutes, shareTargetFallbackRoutes } from "./routes/share.js";
import { createRenderRoutes, type AppRenderer } from "./routes/render.js";
import { createProviderRoutes } from "./routes/providers.js";
import { createModelRoutes } from "./routes/models.js";
import { createPiAuthRoutes } from "./routes/pi-auth.js";
import { createWebSearchRoutes } from "./routes/web-search.js";
import { createToolPermissionRoutes } from "./routes/tool-permissions.js";
import { createSkillRoutes } from "./routes/skills.js";
import { createGeoRoutes } from "./routes/geo.js";
import { createGraphRoutes } from "./routes/graph.js";
import { createCoreQueryAccess } from "./core-queries.js";
import {
  resolveAuthMode,
  assertAuthConfig,
  authGuard,
  createLoginRateLimiter,
  authRoutes,
  isWsAuthorized,
  type AuthMode,
  type AuthRuntime,
} from "./middleware/auth.js";
import {
  createPasskeyChallenges,
  passkeyPublicRoutes,
  passkeyManagementRoutes,
  passwordLoginDisabled,
  assertPasskeyConfig,
  type PasskeyContext,
} from "./middleware/passkeys.js";
import { principalManagementRoutes } from "./middleware/principals.js";
import { createModuleRoutes } from "./routes/modules.js";
import { createUiDb } from "./db/client.js";
import { scheduledJobsPrincipal } from "./cron/activity.js";
import { markAppPhase, openSqliteWriter, procedureCaller } from "./db/write-worker.js";
import * as governedTurnWrites from "./brain/governed-turn-writes.js";
import { accountWrites, registerAccountWrites } from "./db/account-writes.js";
import { registerPrincipalWrites } from "./db/principal-writes.js";
import { JOURNAL_SCHEMA, journalDatabasePath } from "./db/journal-database.js";
import { createInboxBridgeTools } from "./inbox/bridge-tools.js";
import { createInboxStore } from "./inbox/store.js";
import { registerInboxWrites } from "./inbox/write-runtime.js";
import { createHygieneReview } from "./inbox/hygiene-review.js";
import { createMediaEffects } from "./inbox/media-effects.js";
import { createHygieneReviewRoutes } from "./routes/hygiene-review.js";
import { createInboxStream } from "./inbox/stream.js";
import {
  isUsablePrincipal,
  prunePrincipals,
  resolvePrincipal,
  type Principal,
} from "./db/principals.js";
import {
  getAutoAllowedTools,
  getBillingOverrides,
  getCustomOpenRouterModels,
  getDefaultModelId,
  getHiddenModelIds,
  getLiveDefaultProvider,
  getSetting,
  setSetting,
  getThinkingOverrides,
} from "./db/settings.js";
import { createActivityRuntime } from "./activity/runtime.js";
import type { InboxQueueItem } from "@schlessera/brain-ui-sdk/protocol";
import { createInboxRuntime } from "./inbox/runtime.js";
import { createInboxDispatcher, type InboxDispatcher } from "./inbox/dispatcher.js";
import { createInboxOperationEnvelope } from "./inbox/envelope.js";
import {
  INBOX_DISPATCH_FIXTURE,
  type InboxDispatchFixtureOptions,
} from "./inbox/dispatch-fixture.js";
import { assertInboxRecoveryReady } from "./inbox/recovery-gate.js";
import { createInboxPokeAuth, createInternalRoutes } from "./routes/internal.js";
import { readSyncRuntime } from "./activity/sync-runtime.js";
import { createModelPricing } from "./pricing/model-pricing.js";
import { createPushRoutes } from "./routes/push.js";
import {
  assertBackendResolvable,
  probeBackendRuntimes,
  createBackendRegistry,
  validateBackendVersionRequirements,
  loadBackendInternal,
  type BackendRegistry,
} from "./agent/backend.js";
import { createBrainClient, probeBrainCliVersion, requeueWhenBusy } from "./brain/client.js";
import { boundaryPlanner } from "./brain/application.js";
import { createIndexBatch } from "./brain/index-batch.js";
import { INDEX_READ_ROUTES, indexReadBarrier } from "./routes/index-barrier.js";
import { createHostExecution } from "./brain/host-execution.js";
import { ensureIndexDirectory, retireLegacyIndex } from "./brain/index-directory.js";
import { createGovernedTurns } from "./brain/governed-turn.js";
import { createProviderExposures } from "./brain/provider-exposure.js";
import type {
  BackendVersionRequirements,
  ExecWrapperConfig,
  LiveConversationProvider,
  SpeechProvider,
} from "@schlessera/brain-ui-sdk/server";
import { createKeyedLock, validateVersionMinimum } from "@schlessera/brain-ui-sdk/server";
import { createCronScheduler } from "./cron/scheduler.js";
import { createScratchPins } from "./cron/scratch-pins.js";
import { startScratchPrune } from "./cron/scratch-prune.js";
import { WsHost } from "./ws/host.js";
import { handoffInherits } from "./ws/handoff-links.js";
import { createWsUpgrade, websocket } from "./ws/connection.js";
import { createSessionCatalog } from "./ws/session-catalog.js";
import { createJevClient, createTurnClassifier } from "./classification/index.js";
import { createLabeller, type LabellerOptions } from "./labels/labeller.js";
import type { KeytermSettings } from "./voice/keyterm-builder.js";
import { createObservability, type Observability } from "./observability/index.js";
import { isSameOriginRequest, originPolicy } from "./middleware/origin.js";
import type { AppEnv } from "./app-env.js";

import { createNativeBrainLeaseManager } from "./brain/native-brain-leases.js";
import { registerReferenceWrites } from "./brain/reference-writes.js";
import { createReferenceSources } from "./brain/reference-source.js";
import { createGitHubReferenceAccess } from "./brain/github-reference-access.js";
import { createReferenceTools } from "./brain/reference-tools.js";
import { createReferenceReads } from "./brain/reference-read.js";
import { createComputeHost, readHostedComputeConfig } from "./brain/compute-host.js";
import { createReferenceTransport } from "./brain/reference-transport.js";
import { createReferenceWorktreeHygiene } from "./brain/reference-worktree-hygiene.js";
import {
  createReferenceWorktrees,
  forgetReferenceWorktreeCheckpoint,
  recordReferenceWorktreeCheckpoint,
  referenceWorktreeDependents,
  referenceWorktreeOwner,
} from "./brain/reference-worktrees.js";
import {
  assertOperationalStateOutsideBrain,
  operationalStateMasks,
  privateStateLayout,
} from "./brain/operational-state.js";

export type { AppRenderer };

/** Explicit host minima for independently resolved content and backend runtimes. */
export interface HostVersionRequirements {
  brainCli?: string;
  backends?: Readonly<Record<string, BackendVersionRequirements>>;
}

export interface CreateAppOptions {
  /**
   * @internal Test overrides for hosted external compute (#3108): the
   * configuration reader, core entry, service registry, transport, clock and
   * credential reader. Production reads the brain's configuration as data in
   * a masked worker and imports the optional `@schlessera/brain` peer.
   */
  computeOverrides?: Partial<
    Pick<
      import("./brain/compute-host.js").ComputeHostOptions,
      | "readConfig"
      | "core"
      | "serviceOptions"
      | "driver"
      | "credential"
      | "clock"
      | "workerEnvExtra"
    >
  >;
  /**
   * @internal Test overrides for the host's Google credential (#4206): the
   * OAuth token endpoint's transport. Production calls Google's endpoint.
   */
  googleOverrides?: Pick<import("./google/credential.js").GoogleCredentialOptions, "fetch">;
  /** Tighten ordinary hosted turns to the read-only brain profile. Default: governed. */
  workerProfile?: "governed" | "strict";
  /** @internal `false` starts no host web executor even where pi is configured (#3686). */
  webTools?: false;
  /** @internal A test's loopback MCP server; production uses Google's fixed endpoint. */
  googleMcpFetch?: import("@schlessera/brain-common/internal/google-mcp").McpFetch;
  /** @internal Prepared writes for offline tests; production uses the MCP write factories for modify and draft save (#4213). */
  googlePreparedWrites?: import("./google/write-engine.js").GoogleWriteFactories;
  /** Full SemVer minima composed with package requirements; unknown explicit identities refuse startup. */
  versionRequirements?: HostVersionRequirements;
  /**
   * Fully-resolved configuration. When omitted, `createApp` resolves it from
   * the process environment ONCE, here at the edge. Pass an explicit object
   * (e.g. from `resolveServerConfig(customEnv)`) to vary what
   * `ServerConfig` holds without env mutation.
   *
   * It does not cover everything. Whatever `config` holds, these are still
   * read from the process environment: child-process environments
   * (`subprocessEnv`, at each spawn), the reference, Apify and GitHub-tools
   * credentials (`referenceCredentialValues`, `apifyTokenSource`,
   * `githubToolsTokenSource`, once per app), the Apify ledger path
   * (`apifyLedgerPath`, once per app), the web-search provider keys
   * (`resolveWebSearchEnv`) and the standalone pricing fallback
   * (`resolveStandalonePricingConfig`). Two apps in one process share those.
   */
  config?: ServerConfig;
  /**
   * Directory of a built SPA to serve at `/*` with an index.html fallback.
   * The deployment shell decides whether (and what) to serve — the package
   * has no client build of its own and no NODE_ENV heuristics.
   */
  staticRoot?: string;
  /**
   * A URL path prefix under `staticRoot`, such as `"/assets/"`, whose files
   * the build names by content hash. A file found under it is served as
   * `Cache-Control: public, max-age=31536000, immutable`; every other static
   * response, the `index.html` fallback included, is `no-cache`. It must start
   * and end with `/` and may not be `/` itself. No default: unset, nothing is
   * immutable. No effect without `staticRoot`.
   */
  staticImmutablePrefix?: string;
  /** Display name used in connection/status copy. Default "Brain UI". */
  appName?: string;
  /**
   * SQLite path override; folded into the effective config, so `app.config.dbPath`
   * always names the database actually opened. Falls back to config.dbPath
   * (DB_PATH, ./brain-ui.db).
   */
  dbPath?: string;
  /**
   * PNG/PDF renderer for `POST /api/render`. The deployment owns the actual
   * renderer instance (e.g. @schlessera/brain-render-puppeteer) — without one
   * the route answers 501.
   */
  renderer?: AppRenderer;
  /**
   * External dictation provider, used ahead of automatic built-in discovery.
   * An explicit config.voice.provider must match its id; failures never select
   * another provider. Register a matching AsrClient in the client UI root.
   * @experimental Part of the SpeechProvider seam until 1.0.
   */
  speechProvider?: SpeechProvider;
  /** Additional by-value dictation providers, fixed at construction. */
  speechProviders?: SpeechProvider[];
  /** Must name a registered dictation provider. */
  defaultSpeechProviderId?: string;
  /**
   * Live-conversation provider (#957), registered separately from dictation.
   * Absent: the host does not advertise `liveConversation` and refuses the
   * `conversation_*` frames. Validated at startup; an invalid one throws.
   * @experimental Part of the LiveConversationProvider seam until 1.0.
   */
  conversationProvider?: LiveConversationProvider;
  /**
   * Several live-conversation providers, fixed at construction (#3616).
   * Exclusive with `conversationProvider`, which means a list of one. Startup
   * fails on both options, duplicate ids or an invalid provider. Registration
   * is discovery only, never proof that a provider's key works.
   * @experimental Part of the LiveConversationProvider seam until 1.0.
   */
  conversationProviders?: LiveConversationProvider[];
  /**
   * The host's default live service when nothing is saved in Settings › Voice
   * (#3616). Must name a registered provider, or startup fails.
   */
  defaultConversationProviderId?: string;
  /**
   * The small, fast model that labels working-session and pending follow-up
   * pills with a few words (#1004): any value of core's `CompletionProvider`
   * shape, separate from every session's chat model. Absent, which is the
   * default, labels nothing and pills print the session title or the start of
   * the prompt. When set, the text of every queued follow-up and of every
   * turn's request is sent to this provider, which may be a different vendor
   * from the session's backend. Every call that reaches the provider is a
   * `pill label` Activity run on the session it labels, priced only when the
   * provider reports usage and a model (`completeWithUsage`) and `billing` is
   * set; any other call is unpriced, never $0 (#1083).
   */
  labeller?: LabellerOptions;
  /** Per-turn timeout in ms (default 10 minutes). */
  turnTimeoutMs?: number;
  /** Backend registry override (tests/embedders); default is built from config. */
  registry?: BackendRegistry;
  /**
   * Where this app reports. Defaults to the console consumer; a test passes
   * `createRecordingObservability()` and then asserts on what the server
   * actually said, through the same emission path production uses.
   */
  observability?: Observability;
}

/** What `createApp` hands back to the deployment shell. */
export interface BrainUiApp {
  fetch: Hono["fetch"];
  websocket: typeof websocket;
  /** The configuration this instance runs on (resolved or injected). */
  config: ServerConfig;
  /**
   * The auth mode this instance resolved and validated at boot — so the
   * deployment shell can log it without re-deriving the AuthRuntime that
   * resolveAuthMode needs.
   */
  authMode: AuthMode;
  /**
   * The app's own SQLite handle (sessions, passkeys, settings). Read-only once
   * `createApp` resolves (#5262): the app commits every write on its write
   * worker's connection, and this handle has `PRAGMA query_only = ON`, so a
   * write through it fails at SQLite with `SQLITE_READONLY`. Reads work as
   * before. An in-memory database (`DB_PATH=":memory:"`) has no worker, and
   * its handle stays writable.
   */
  db: Database;
  /** The WebSocket coordinator (turn state, clients, catalog, registry). */
  wsHost: WsHost;
  /** Where this app reports — resolved or injected. */
  observability: Observability;
  /** True while any session has a running turn. */
  isTurnActive(): boolean;
  /** Cancel every running turn (used on shutdown). Returns true if any was. */
  cancelActiveTurns(): boolean;
  /**
   * Refuse new HTTP requests and drain admitted handlers before disposing of
   * their operational state. Stalled request bodies are cancelled on close.
   * Module metadata still waiting for execution admission is cancelled at
   * once. In-flight brain CLI reads, metadata and plain index runs get a 10 s
   * grace period and are then cancelled. Only outstanding native storage waits are bounded
   * by that grace: an indeterminate rejection retains the actual cleanup
   * continuation, writer and reader until genuine settlement. Its cleanup
   * promise observes that continuation; the shell owns physical process exit.
   */
  close(): Promise<void>;
}

/**
 * How long close() lets in-flight brain CLI runs finish before cancelling
 * shared ones (#2473). Long enough for an ordinary follow-up index to finish,
 * short enough to bound shutdown well inside a 30 s hook.
 */
const CLOSE_GRACE_MS = STORAGE_SETTLEMENT_MS;

function isWebSocketUpgradeAttempt(request: Request): boolean {
  const connectionHasUpgrade = request.headers
    .get("connection")
    ?.split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade");
  return (
    request.method === "GET" &&
    connectionHasUpgrade === true &&
    request.headers.get("upgrade")?.trim().toLowerCase() === "websocket" &&
    Boolean(request.headers.get("sec-websocket-key")?.trim())
  );
}

export async function createApp(options: CreateAppOptions = {}): Promise<BrainUiApp> {
  const immutablePrefix = options.staticImmutablePrefix;
  if (
    immutablePrefix !== undefined &&
    (immutablePrefix === "/" || !immutablePrefix.startsWith("/") || !immutablePrefix.endsWith("/"))
  ) {
    throw new TypeError(
      `staticImmutablePrefix must start and end with "/" and name a directory below the root; got ${JSON.stringify(immutablePrefix)}.`,
    );
  }
  // The edge: ambient environment becomes explicit configuration exactly once.
  // options.dbPath folds into the config here, so the handle's `config` and
  // the database actually opened can never disagree.
  const resolved = options.config ?? resolveServerConfig();
  // Checked against undefined, not truthiness: SQLite treats "" as a valid
  // anonymous temporary database, and an explicit empty override must not
  // silently fall back to the resolved path.
  // The exec wrapper is a privilege boundary, so a configuration built before
  // `ServerConfig.exec` existed keeps the ambient one instead of spawning
  // unwrapped. Resolved here, once; every spawn below uses `config.exec`.
  const config: ServerConfig & { exec: ExecWrapperConfig } = {
    ...resolved,
    // A compute state directory derived from the resolved DB_PATH follows the
    // folded path, like every other path derived from it below (#4821), and
    // the handle reports the settings compute uses (#4904).
    ...(options.dbPath !== undefined
      ? {
          dbPath: options.dbPath,
          compute: resolved.compute
            ? computeConfigForDbPath(resolved.compute, resolved.dbPath, options.dbPath)
            : resolveComputeConfig({}, options.dbPath),
        }
      : {}),
    exec: resolved.exec ?? ambientExecConfig(),
  };
  const speechProviders = createSpeechProviderRegistry(config.voice, options);
  // First thing built, because everything below may want to report — including
  // the auth validation that can refuse to boot and the migration runner.
  const observability =
    options.observability ?? createObservability({ minSeverity: config.logLevel });
  if (!config.nativeBrain)
    throw new Error(
      "Hosted workers require managed Btrfs storage. Configure the native brain manager and BRAIN_UI_NATIVE_BRAIN_SOCKET; full-copy fallback is unsupported.",
    );
  const nativeClient = createNativeBrainManagerClient(config.nativeBrain);
  const nativeReady = await nativeClient.ready();
  if (realpathSync(config.brainPath) !== nativeReady.brainPath)
    throw new Error(
      "The native storage manager serves a different brain. Correct the configured managed brain path before starting hosted workers.",
    );
  const ephemeralJournal = config.dbPath === "" || config.dbPath === ":memory:";
  if (ephemeralJournal && !config.nativeBrain.leasePath)
    throw new Error(
      "An ephemeral UI database requires BRAIN_UI_NATIVE_BRAIN_LEASE_PATH outside the brain for durable native checkpoint ownership.",
    );
  const computeSettings = config.compute ?? resolveComputeConfig({}, config.dbPath);
  const layout = privateStateLayout({
    dbPath: config.dbPath,
    nativeLeasePath: config.nativeBrain.leasePath,
    pokeTokenFile: config.inbox?.pokeTokenFile,
    compute: computeSettings,
    ...(ephemeralJournal
      ? { ephemeralJournalRoot: mkdtempSync(join(tmpdir(), "brain-ui-journal-")) }
      : {}),
  });
  const { nativeLeasePath, privateStatePaths } = layout,
    journalRoot = layout.journalRoot!;
  const storageCacheRoot = `${journalRoot}.storage-cache`;
  const webExecutorRoot = `${journalRoot}.web-executor`;
  // Hosted compute is off for an ephemeral database: it has no durable place
  // for the state directory. The directory is created here, not by the layout.
  if (layout.computeStateDir) mkdirSync(layout.computeStateDir, { recursive: true, mode: 0o700 });
  // The manager verifies its fixed topology and root-private state. These are
  // exact masks, not app-owned directories to enumerate or mask by parent.
  // The Google home (#4206) is one too: the configured home as it resolves at
  // boot, held open so a directory put in its place is told from it, and the
  // default homes under the server's HOME, each only where a mask is safe for
  // every launcher and a worker can reach it; never a reason to refuse the boot or a launch.
  const googleEnv = googleHostEnv(config.dbPath);
  const googleBrain = googleBrainId(config.brainPath);
  if (googleEnv.ledgerPath && isAbsolute(googleEnv.ledgerPath)) {
    privateStatePaths.push({ setting: "BRAIN_GOOGLE_LEDGER", path: googleEnv.ledgerPath });
    privateStatePaths.push(
      { setting: "Google ledger WAL", path: googleEnv.ledgerPath + "-wal" },
      { setting: "Google ledger SHM", path: googleEnv.ledgerPath + "-shm" },
    );
  }
  // The CLI's environment is the one a hosted sync's SSH transport gets: its HOME and agent socket.
  const cliEnv = subprocessEnv("brainCli");
  const googleLayout = googleHostLayout({
    brainPath: config.brainPath,
    dbPath: config.dbPath,
    serverHome: cliEnv.HOME,
    transportEnv: cliEnv,
  });
  const googleMasks = googleWorkerMasks(googleEnv.home, googleLayout, { hold: true });
  const nativeMaskPaths = [...nativeReady.privatePaths, ...googleMasks.paths];
  // Pi's agent directory, as the pi backend reads it, holds the npm resources a pi worker binds (#5540).
  const piAgentDir = resolveWebSearchEnv().PI_CODING_AGENT_DIR;
  try {
    assertOperationalStateOutsideBrain({
      brainPath: config.brainPath,
      dbPath: config.dbPath,
      privateStatePaths,
    });
  } catch (error) {
    googleMasks.close();
    if (ephemeralJournal) rmSync(journalRoot, { recursive: true, force: true });
    observability.logger("brain").emit({
      severityText: "ERROR",
      body: (error as Error).message,
      attributes: { "boot.refusal": (error as Error).name },
    });
    throw error;
  }
  const nativeLeases = await createNativeBrainLeaseManager(nativeClient, {
    statePath: nativeLeasePath,
    brainPath: nativeReady.brainPath,
    fsid: nativeReady.fsid,
    brainUuid: nativeReady.brainUuid,
  }).catch((error) => {
    googleMasks.close();
    if (ephemeralJournal) rmSync(journalRoot, { recursive: true, force: true });
    throw error;
  });
  // One disposer stack for a failed start and close() (#2514).
  const disposal = createAppDisposal();
  // The Google masks (#4206) are released last, once every worker that could see under them has ended.
  disposal.own("google-masks", () => googleMasks.close());
  disposal.own("native-leases", () => nativeLeases.close());
  // An ephemeral journal's siblings go with it, once their users have drained.
  if (ephemeralJournal)
    disposal.own("ephemeral-state", () => {
      for (const root of [journalRoot, storageCacheRoot, webExecutorRoot])
        rmSync(root, { recursive: true, force: true });
    });
  // Aborted when disposal begins: cancels module metadata still waiting for
  // admission (#2457). Aborted when its short grace period ends: cancels
  // in-flight shared CLI runs, admitted metadata included, so they cannot
  // hold close open (#2473).
  const closeBegun = new AbortController(),
    shutdown = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  disposal.own("cancellation", () => {
    closeBegun.abort(new Error("Server shutting down"));
    grace = setTimeout(() => shutdown.abort(new Error("Server shutting down")), CLOSE_GRACE_MS);
  });
  disposal.own("grace", () => clearTimeout(grace));
  try {
    const ownerContinuity = await createReferenceOwnerContinuity(config.brainPath, nativeReady);
    disposal.own("owner-continuity", () => ownerContinuity.close());
    const nativeRecovery = await nativeLeases.recoverDeadOwners();
    if (nativeRecovery.unknown.length || nativeRecovery.retainedUnverifiable)
      observability.logger("brain").emit({
        severityText: "WARN",
        body: `Native storage recovery retained ${nativeRecovery.unknown.length + nativeRecovery.retainedUnverifiable} unresolved checkpoint ownership record(s). Reconcile the native storage service before reclaiming their capacity.`,
      });
    const nativeManager = nativeLeases.client;
    const probeState = { dbPath: config.dbPath, privateStatePaths };
    // Select from already validated host state; helper/configuration failures
    // remain recorded probe refusals rather than a new boot failure.
    const identitySentinelDirectory = dirname(
      resolve(config.dbPath && config.dbPath !== ":memory:" ? config.dbPath : nativeLeasePath),
    );
    const auth: AuthRuntime = { ...config.auth, host: config.host };

    const app = new Hono<AppEnv>();
    const authLog = observability.logger("auth");
    const authMode = resolveAuthMode(auth, authLog);
    // Validate inside the factory, not the bin entry: every consumer of the app
    // (a deployment bin, tests, another embedder) gets the same refuse-to-boot
    // guarantee on an unsafe auth configuration.
    assertAuthConfig(authMode, auth, authLog);
    assertPasskeyConfig(config.webauthn);
    const suppliedRequirements = options.versionRequirements;
    if (
      suppliedRequirements !== undefined &&
      (!suppliedRequirements ||
        typeof suppliedRequirements !== "object" ||
        Array.isArray(suppliedRequirements))
    ) {
      throw new Error(
        "Invalid host versionRequirements during startup: supply a brainCli/backends object.",
      );
    }
    for (const key of Object.keys(suppliedRequirements ?? {})) {
      if (key !== "brainCli" && key !== "backends")
        throw new Error(
          `Invalid host versionRequirements.${key} during startup: use brainCli or backends minima.`,
        );
    }
    const brainCliMinimum =
      suppliedRequirements && Object.hasOwn(suppliedRequirements, "brainCli")
        ? validateVersionMinimum(
            suppliedRequirements.brainCli,
            "host versionRequirements.brainCli",
            "brain CLI during startup",
          )
        : undefined;
    const backendRequirements = validateBackendVersionRequirements(
      config.agent,
      suppliedRequirements?.backends,
    );
    if (options.registry && Object.keys(backendRequirements ?? {}).length > 0) {
      throw new Error(
        `Cannot verify host versionRequirements.backends during startup through an injected registry: detected identities unknown; declarations ${JSON.stringify(backendRequirements)}. Use the descriptor-backed default registry, or omit explicit backend requirements.`,
      );
    }
    // The default must work. A secondary package/runtime failure removes only
    // that backend; the same exclusion reaches lazy registry construction.
    const unavailableBackends = options.registry ? [] : assertBackendResolvable(config.agent);
    const runtimeProbes = options.registry
      ? []
      : await probeBackendRuntimes(
          config.agent,
          config.brainPath,
          observability.logger("agent"),
          undefined,
          backendRequirements,
          config.exec,
          unavailableBackends,
        );

    // Per-instance state: the app's own database, the brain CLI wrapper, the
    // backend registry, and the WebSocket host. No module-level singletons —
    // two apps with different configuration coexist in one process.
    //
    // The host execution boundary (#1648) comes first: before anything
    // evaluates the brain (the CLI version probe below runs the brain's own
    // CLI), every governed turn a dead server left mid-turn is reconciled, and
    // whatever protected file it created is quarantined.
    const brainLog = observability.logger("brain");
    // The boundary reads the latest ordinary worker host probe the server
    // recorded; before the activity runtime exists, the boot probe below is
    // taken here, once, and recorded with the others.
    let runtimeStatus: { snapshot(): { workerHost?: WorkerHostStatus } } | undefined;
    let bootOrdinary: WorkerHostProbe | undefined;
    // Claude workers also need their private runtime-state tmpfs (#1625).
    const workerStateBytes =
      (config.agent.backend ?? "claude") === "claude" ? config.agent.workerStateBytes : undefined;
    // Every worker has the same admitted private turn-temp allowance (#1703).
    const turnTempBytes = config.agent.turnTempBytes;
    const latestOrdinary = (): WorkerHostProbe => {
      const recorded = runtimeStatus?.snapshot().workerHost?.ordinary;
      if (recorded)
        return recorded.available
          ? {
              ok: true,
              ...(recorded.identity
                ? { identity: recorded.identity, workerUid: recorded.workerUid }
                : {}),
            }
          : { ok: false, requirement: recorded.requirement };
      return (bootOrdinary ??= probeWorkerHostRecorded(
        config.brainPath,
        "ordinary",
        undefined,
        "boot",
        workerStateBytes,
        turnTempBytes,
        probeState,
      ));
    };
    // Credentialed maintenance reaches the CLI's providers through a metered
    // relay where the host has managed native storage (#1673); the budgets it
    // charges are created below.
    let relayBudgets: ReturnType<typeof createTurnBudgets> | undefined;
    const providerRelay = nativeManager
      ? maintenanceProviderMeter({
          brainPath: config.brainPath,
          ...(config.cliProviderOrigins ? { origins: config.cliProviderOrigins } : {}),
          budgets: () => relayBudgets,
          report: (message) => brainLog.emit({ severityText: "WARN", body: message }),
        })
      : undefined;
    // Bound once Activity exists: the durable record of a refused launch (#4301).
    // Events before Activity exists are kept and recorded once it does (F9).
    const bootPrivateStateEvents: { event: WorkerPrivateStateEvent; at: number }[] = [];
    let onPrivateStateEvent: (event: WorkerPrivateStateEvent, at?: number) => void = (event) => {
      bootPrivateStateEvents.push({ event, at: Date.now() });
    };
    const hostExecution = createHostExecution({
      nativeManager,
      nativeMaskPaths,
      serverMaskPaths: googleMasks.serverPaths,
      googleHomes: googleMasks.homes,
      // The settings an agent worker binds besides the exec helpers, named in a refusal of a bind that would show a Google home (#5540).
      boundSettings: [
        ...(config.agent.claudeCodePath
          ? [{ setting: "CLAUDE_CODE_PATH", path: config.agent.claudeCodePath }]
          : []),
        ...(piAgentDir ? [{ setting: "PI_CODING_AGENT_DIR", path: piAgentDir }] : []),
      ],
      ...(providerRelay ? { providerRelay } : {}),
      profile: options.workerProfile,
      brainPath: config.brainPath,
      dbPath: config.dbPath,
      exec: config.exec,
      maintenanceTemp: config.maintenanceTemp,
      privateStatePaths,
      ...(subprocessEnv("brainCli").HOME ? { home: subprocessEnv("brainCli").HOME! } : {}),
      log: brainLog,
      workerHost: latestOrdinary,
      privateStateEvents: (event) => onPrivateStateEvent(event),
    });
    disposal.own("host-execution", () => hostExecution.release());
    // Gate releases commit off the event loop (#2850): every one lands first.
    disposal.own("execution-gate", async () => {
      await hostExecution.gate()?.settled();
    });
    // A masked launch for a brain with no registered layout runs unqualified, never silently (#4301 Q1 ruling).
    // One WARN per site and brain: synchronous maintenance is never qualified and runs often (#4301 path O5).
    const loggedUnqualified = new Set<string>();
    const stopUnqualifiedLog = onUnqualifiedLaunch((launch) =>
      loggedUnqualified.has(`${launch.site} ${launch.brain}`)
        ? undefined
        : (loggedUnqualified.add(`${launch.site} ${launch.brain}`),
          brainLog.emit({
            severityText: "WARN",
            body: `a masked ${launch.site} launch skipped private-state qualification: ${launch.site === "synchronous-maintenance" ? `synchronous maintenance is not qualified and walks instead (brain ${launch.brain})` : `no private-state layout is registered for brain ${launch.brain} in this process`}`,
            attributes: { "launch.site": launch.site, "launch.brain": launch.brain },
          })),
    );
    disposal.own("unqualified-log", stopUnqualifiedLog);
    const boundary = hostExecution.boundary;
    const reconciled = (results: ReturnType<typeof hostExecution.attach>) => {
      for (const result of results) {
        brainLog.emit({
          severityText: "WARN",
          body:
            `reconciled governed turn ${result.turnId} after an unclean stop: ` +
            `quarantined ${result.quarantined.length} protected path(s)${result.failed.length ? `, ${result.failed.length} could not be moved` : ""}`,
          attributes: { "turn.id": result.turnId },
        });
      }
    };
    // Only an existing database can hold a manifest, and a refused boot below
    // must still leave no new database behind.
    reconciled(hostExecution.reconcileExisting());
    await boundary.prepare();
    // An exposure refuses no boot: the version check is then repeated before any later execution (#4301).
    const probeVersion = (gate?: "shared" | "none", signal?: AbortSignal) =>
      probeBrainCliVersion(config.brainPath, brainLog, {
        exec: config.exec,
        minimumVersion: brainCliMinimum,
        boundary,
        ...(gate ? { gate } : {}),
        ...(signal ? { signal } : {}),
      });
    if ((await probeVersion())?.deferred)
      boundary.deferPreflight?.(
        async (gate, signal) => (await probeVersion(gate, signal))?.deferred,
      );
    // The CLI now keeps its index in .brain-index/. Delete the root-level copy
    // an earlier release left (it holds document bodies a provider-restricted
    // turn must not read); the index is rebuilt below, never moved (#1668).
    const legacyIndex = retireLegacyIndex(config.brainPath);
    const legacyCaches = PROVIDER_CACHE_FILES.filter((name) =>
      lstatSync(join(config.brainPath, name), { throwIfNoEntry: false })?.isFile(),
    );
    // The server, not a worker identity under its own umask in a staged view,
    // creates the index directory, with the brain root's mode, so every later
    // maintenance or turn worker can create SQLite sidecars in it.
    try {
      ensureIndexDirectory(config.brainPath);
    } catch (error) {
      brainLog.emit({
        severityText: "WARN",
        body: `the index directory could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (legacyIndex.removed.length || legacyIndex.kept.length)
      brainLog.emit({
        severityText: "WARN",
        body:
          `the search index moved to .brain-index/: removed the old root-level ${legacyIndex.removed.join(", ") || "files"}` +
          (legacyIndex.kept.length
            ? `; ${legacyIndex.kept.join(", ")} ${legacyIndex.kept.length === 1 ? "is a directory" : "are directories"} and must be removed by hand`
            : ""),
      });
    // Provision the independently authorized runtime file before opening handles.
    const inboxPokeAuth = createInboxPokeAuth(config.inbox?.pokeTokenFile ?? null);
    const dbLog = observability.logger("db");
    const db = createUiDb(config.dbPath, { log: dbLog });
    disposal.own("db", () => db.close());
    // The app connection writes only until the write worker opens (#5262), so
    // these boot writes come first. A database with a restore still pending is
    // refused before any of them: the restore compares it with its image.
    assertInboxRecoveryReady(db);
    prunePrincipals(db, Date.now());
    // The journal's idle scrub attributes its runs to this principal.
    scheduledJobsPrincipal(db);
    const storedBackendFailures = getSetting<typeof unavailableBackends>(
      db,
      "boot.backendFailures",
      [],
    );
    // Diagnostics cannot turn a malformed historical setting into a new boot gate.
    const lastBackendFailures = Array.isArray(storedBackendFailures)
      ? storedBackendFailures.filter(
          (entry) =>
            entry &&
            ["claude", "pi"].includes(entry.backendId) &&
            ["resolution", "runtime"].includes(entry.phase) &&
            ["assertBackendResolvable", "probeBackendRuntimes"].includes(entry.site) &&
            typeof entry.message === "string" &&
            typeof entry.errorClass === "string" &&
            typeof entry.at === "string",
        )
      : [];
    for (const failure of unavailableBackends) {
      const previous = lastBackendFailures.findIndex(
        (entry) => entry.backendId === failure.backendId,
      );
      if (previous < 0) lastBackendFailures.push(failure);
      else lastBackendFailures[previous] = failure;
      observability.logger("agent").emit({
        severityText: "WARN",
        body: `Backend ${failure.backendId} unavailable: ${failure.message}`,
        attributes: {
          "backend.id": failure.backendId,
          "boot.phase": failure.phase,
          "boot.site": failure.site,
          "error.type": failure.errorClass,
          "boot.at": failure.at,
          "boot.scope": "backend",
        },
      });
    }
    if (unavailableBackends.length) setSetting(db, "boot.backendFailures", lastBackendFailures);
    const backendAvailability = {
      unavailable: unavailableBackends,
      lastFailures: lastBackendFailures,
    };
    // Journal and Activity commits run on this worker's connection, off the event loop (#2814).
    // It owns the journal's own file too (#2789), attached as it is here.
    // The inbox dispatch fixture (below) runs the disabled autonomous
    // dispatcher, whose writes still commit on this connection; its app
    // commits every write here instead, so this connection is the file's only
    // writer while it serves (#5262).
    const dispatchFixture = (options as InboxDispatchFixtureOptions)[INBOX_DISPATCH_FIXTURE];
    const writer = openSqliteWriter(db, {
      attach: [{ schema: JOURNAL_SCHEMA, path: journalDatabasePath(config.dbPath) }],
      inline: Boolean(dispatchFixture),
    });
    disposal.own("writer", () => writer.close());
    // From here every write commits on the worker, and SQLite refuses any other
    // on this connection (#5262): the app connection and the worker never write
    // the same WAL file at once. An inline writer (in memory, or the inbox
    // dispatch fixture's) commits on this connection, which stays writable.
    markAppPhase(db, "boot", { queryOnly: writer.offloop });
    // Authentication's per-request principal writes commit on it too (#2850).
    registerPrincipalWrites(db, writer);
    registerAccountWrites(db, writer);
    registerInboxWrites(db, writer);
    registerReferenceWrites(db, writer);
    reconciled(hostExecution.attach(db, writer));
    // Shared reference source (#2429) runs only where the native manager owns a reference pool.
    const referencePoolConfigured = await nativeManager.poolStatus().then(
      () => true,
      () => false,
    );
    const referenceCredentials = referenceCredentialValues();
    const referenceTransport = createReferenceTransport({
      brainPath: config.brainPath,
      ...(config.maintenanceTemp ? { tempLimits: config.maintenanceTemp } : {}),
      ...(config.dbPath && config.dbPath !== ":memory:"
        ? { tempDomain: { statePath: resolve(config.dbPath) } }
        : {}),
    });
    const githubReferenceAccess = createGitHubReferenceAccess({
      db,
      brain: nativeReady.brainUuid,
      credentials: referenceCredentials,
      transport: referenceTransport,
    });
    const referenceSources = referencePoolConfigured
      ? createReferenceSources({
          db,
          pool: nativeManager,
          brain: nativeReady.brainUuid,
          credentials: referenceCredentials,
          transport: referenceTransport,
          github: githubReferenceAccess,
          ...(config.referenceSource ? { limits: config.referenceSource } : {}),
          log: brainLog,
          // Managed worktrees (#2430) keep the source roots they were snapshotted from.
          dependents: (rootId) => referenceWorktreeDependents(db, rootId),
        })
      : undefined;
    // Worktree lifecycle (#2430); every grant is covered by the turn journal first.
    const referenceWorktrees = referenceSources
      ? createReferenceWorktrees({
          db,
          pool: nativeManager,
          sources: referenceSources,
          log: brainLog,
          // Every grant is covered by the turn journal first; the journal exists once a turn can run.
          coverage: (input, signal) =>
            journal.attachWorktree(input.turnId, input.worktreeId, signal),
          released: (input) => journal.releaseWorktree(input.turnId, input.worktreeId),
        })
      : undefined;
    if (referenceSources) {
      disposal.own("reference-sources", () => referenceSources.close(shutdown.signal));
      const recovered = await referenceSources
        .recover()
        .catch((error: Error) => ({ released: [], retained: [error.message] }));
      if (recovered.retained.length)
        brainLog.emit({
          severityText: "WARN",
          body: `Reference source recovery retained ${recovered.retained.length} unresolved pool root(s).`,
        });
    }
    // The agent tools (#2432) reach both services only through the turn's own access.
    const referenceTools = referenceSources
      ? createReferenceTools({
          sources: referenceSources,
          ...(referenceWorktrees ? { worktrees: referenceWorktrees } : {}),
          reads: createReferenceReads({
            db,
            ownerRoot: ownerContinuity.root,
            ownerPolicy: () => trustSettings.ownerPolicy(),
            brain: nativeReady.brainUuid,
            sources: referenceSources,
            pool: nativeManager,
            transport: referenceTransport,
          }),
          log: brainLog,
        })
      : undefined;
    if (referenceWorktrees) {
      disposal.own("reference-worktrees", () => referenceWorktrees.close());
      const recovered = await referenceWorktrees
        .recover()
        .catch((error: Error) => ({ discarded: [], closed: [], retained: [error.message] }));
      if (recovered.retained.length)
        brainLog.emit({
          severityText: "WARN",
          body: `Managed worktree recovery retained ${recovered.retained.length} unresolved worktree or generation record(s).`,
        });
    }
    assertInboxRecoveryReady(db);
    // One package-local pricing instance, shared by admission and Activity.
    // Refresh warms in the background; resolve() is synchronous and rollups
    // never wait on the network.
    const pricing = createModelPricing({
      brainPath: config.brainPath,
      enabled: config.pricing.enabled,
      ttlMs: config.pricing.ttlMs,
    });
    void pricing.ensureFresh();
    // Recovery/heartbeat only. Production dispatch stays gated (#689 ruling):
    // no config, environment or default constructs a dispatcher. Only the
    // repository's fixture host, through a symbol no package entry exports,
    // wires the production engine to prove its lifecycle.
    if (dispatchFixture && !config.inbox?.budget)
      throw new Error("The dispatch fixture requires an inbox budget");
    const inboxBudget = config.inbox?.budget
      ? { config: config.inbox.budget, pricing, maxAutonomousRuns: config.inbox.maxAutonomousRuns }
      : undefined;
    let dispatcher: InboxDispatcher | undefined;
    const engine = dispatchFixture
      ? {
          route: (signal: AbortSignal) =>
            dispatcher ? dispatcher.route(signal) : Promise.resolve(),
          claimable: (item: InboxQueueItem) => dispatcher?.claimable(item) ?? false,
          operation: (item: InboxQueueItem) => {
            if (!dispatcher) throw new Error("Dispatcher is not ready");
            return dispatcher.operation(item);
          },
          dispatch: (item: InboxQueueItem, signal: AbortSignal) =>
            dispatcher
              ? dispatcher.dispatch(item, signal)
              : Promise.reject(new Error("Dispatcher is not ready")),
        }
      : {};
    const inbox = createInboxRuntime(db, {
      log: observability.logger("inbox"),
      brainRoot: config.brainPath,
      budget: inboxBudget,
      now: dispatchFixture?.now,
      afterCleanupRemove: dispatchFixture?.afterCleanupRemove,
      ...engine,
    });
    disposal.own("inbox", () => inbox.close());
    const intake = createInboxIntake(db, config.brainPath, observability.logger("inbox"));
    disposal.own("intake", () => intake.close());
    await inbox.ready;
    await intake.recover();
    const brain = createBrainClient({
      brainPath: config.brainPath,
      exec: config.exec,
      minimumVersion: brainCliMinimum,
      log: brainLog,
      boundary,
      closing: closeBegun.signal,
      shutdown: shutdown.signal,
    });
    // After a curated application, a credential-free worker indexed the change
    // without provider keys (#1648). The credentialed reindex that fills in its
    // vectors waits for the writer gate; one at a time, and one more if more
    // changes arrived meanwhile.
    // A refresh cancelled by close(), or still pending for maintenance
    // admission when close() begins (#3461), is not a failure; every other
    // error still reports.
    const keyedReindex = credentialedIndexRefresh({
      index: () => brain.index(requeueWhenBusy({})),
      receipt: (receipt, turns) => indexReceipt(receipt, turns),
      cancellation: [closeBegun.signal, shutdown.signal],
      report: (error) =>
        brainLog.emit({
          severityText: "WARN",
          body: indexFailureLog("the keyed reindex after an application failed", error),
        }),
    });
    disposal.own("keyed-reindex", () => keyedReindex.idle());
    // A migrating brain rebuilds its index in the new directory once, at boot,
    // and that run moves root-level generated-text caches into `.brain-cache/`
    // (#2725): it keeps their lines, so the index run does the move, not the host.
    if (legacyIndex.removed.length || legacyCaches.length) keyedReindex();
    const applicationPlanner = boundaryPlanner(boundary);
    // Applications return after their Markdown commits; the paths they changed
    // are indexed together before the next read that needs them (#2835).
    const indexReceipt = async (receipt: IndexUpdateReceipt, turnIds: string[]) => {
      await Promise.all(
        turnIds.map((turnId) =>
          recordMaintenanceReceipt(
            activity.store,
            turnId,
            "index_update",
            receipt,
            (
              db.query("SELECT session_id FROM turn_journal_turns WHERE turn_id=?").get(turnId) as {
                session_id: string | null;
              } | null
            )?.session_id ?? undefined,
          ).catch((error) =>
            brainLog.emit({
              severityText: "ERROR",
              body: `Index receipt could not be recorded: ${String(error)}`,
            }),
          ),
        ),
      );
    };
    const indexBatch = createIndexBatch({
      index: (paths) => applicationPlanner.index(config.brainPath, undefined, paths),
      receipt: indexReceipt,
      cancellation: [closeBegun.signal, shutdown.signal],
      afterIndex: keyedReindex,
    });
    disposal.own("index-batch", () => indexBatch.idle());
    // Managed worktree findings (#2431) reuse core's hygiene rules; without core there is no review to join.
    const hygieneCore = referenceWorktrees
      ? await import("@schlessera/brain/internal").catch(() => undefined)
      : undefined;
    const worktreeHygiene =
      referenceWorktrees && hygieneCore
        ? createReferenceWorktreeHygiene({
            db,
            worktrees: referenceWorktrees,
            core: async () => hygieneCore,
            brainPath: config.brainPath,
          })
        : undefined;
    const hygieneReview = createHygieneReview(db, {
      brain,
      timeZone: config.inbox?.budget?.timeZone,
      ...(worktreeHygiene ? { worktrees: worktreeHygiene } : {}),
      // Exact-operation approval stays fail-closed unless the gated engine runs.
      ...(dispatchFixture ? { allowedOperations: createInboxOperationEnvelope(db) } : {}),
    });
    await hygieneReview.recover();

    // Activity record: span store + live stream + notifications + lifecycle
    // sweeps, owned by the runtime (see activity/runtime.ts).
    const settingsWrites = createSettingsWrites(db, writer, dbLog);
    // Persona Markdown lives in the brain; the selection in the settings store (#3617).
    const livePersonas = createLivePersonaService({
      brainPath: config.brainPath,
      db,
      settingsWrites,
      providers: () =>
        options.conversationProviders ??
        (options.conversationProvider ? [options.conversationProvider] : []),
    });
    const activity = createActivityRuntime(db, {
      settingsWrites,
      log: observability.logger("activity"),
      pricing,
      writer,
      pricingConfig: {
        brainPath: config.brainPath,
        enabled: config.pricing.enabled,
        ttlMs: config.pricing.ttlMs,
      },
    });
    onPrivateStateEvent = (event, at = Date.now()) => {
      if (event.kind !== "refused" || event.reason !== "private_state_exposed" || !event.exposure)
        return;
      activity.runtime.recordPrivateStateExposure({
        at,
        reason: "private_state_exposed",
        setting: event.exposure.setting,
        path: event.exposure.name,
        row: event.exposure.row,
        scope: "launch",
      });
    };
    for (const { event, at } of bootPrivateStateEvents.splice(0)) onPrivateStateEvent(event, at);
    disposal.own("activity", () => activity.close());
    activity.runtime.setBoot(runtimeProbes);
    const cron = createCronScheduler({ db });
    const registry =
      options.registry ??
      createBackendRegistry({
        exec: config.exec,
        maintenance: boundary.maintenance,
        versionRequirements: backendRequirements,
        unavailableBackends,
        brainPath: config.brainPath,
        agent: config.agent,
        getHiddenModelIds: () => getHiddenModelIds(db, dbLog),
        getDefaultModelId: () => getDefaultModelId(db, dbLog),
        getCustomOpenRouterModels: () => getCustomOpenRouterModels(db, dbLog),
        getThinkingOverrides: () => getThinkingOverrides(db, dbLog),
        getBillingOverrides: () => getBillingOverrides(db, dbLog),
        log: observability.logger("agent"),
      });
    const scratchPins = createScratchPins(config.brainPath, registry);
    disposal.own("scratch-pins", () => scratchPins.close());
    const scratchPrune = startScratchPrune({
      brain,
      pins: scratchPins,
      governance: activity.governanceWrites,
      log: observability.logger("cron"),
    });
    disposal.own("scratch-prune", () => scratchPrune.close());
    // The subscription token (#254): boot warnings now, the expiry check daily,
    // and what /api/status says about it.
    const subscription = createSubscriptionMonitor({
      settingsWrites,
      config: config.subscription,
      log: observability.logger("agent"),
      db,
      lastTurnFailure: () => activity.runtime.subscriptionAuthFailure(),
      modelSource: () => registry.getModelSource(),
    });
    disposal.own("subscription", () => subscription.close());
    // The classification pass (D42): always constructed so persisted blocks
    // replay, calling out only when a key is configured.
    const classifier = createTurnClassifier({
      jev: createJevClient({
        apiKey: config.classification.apiKey,
        log: observability.logger("classification"),
      }),
      db: () => db,
      log: observability.logger("classification"),
      meter: observability.meter("classification"),
      writer,
    });
    // Per-session composer drafts (#979): the UI's operational database, one
    // namespace for this host, shared by its principals.
    const drafts = createDraftWrites(
      db,
      { attachmentPoolBytes: config.attachmentPoolBytes },
      writer,
    );
    // Composer originals (#3153): one instance id per process, so reservations
    // an earlier process left are discarded at boot. Reconciliation and sweep
    // start after `trustSettings.snapshot()` so creating `.brain-ui/` cannot
    // race the boot policy-ancestry fence.
    const attachmentInstanceId = crypto.randomUUID();
    const turnMaskPaths = [
      ...operationalStateMasks({
        brainPath: config.brainPath,
        dbPath: config.dbPath,
        privateStatePaths,
      }),
      ...nativeMaskPaths,
    ];
    const governedRecords = procedureCaller(db, governedTurnWrites, undefined, writer);
    setNativeStartupReleases(
      nativeManager,
      createNativeStartupReleases(async (result) => {
        await recordMaintenanceReceipt(
          activity.store,
          result.turnId,
          "startup_checkpoint_release",
          result,
        ).catch((error) =>
          brainLog.emit({
            severityText: "ERROR",
            body: `Checkpoint release result could not be recorded: ${String(error)}`,
          }),
        );
        if (result.outcome === "retry") {
          brainLog.emit({
            severityText: "WARN",
            body: `Startup checkpoint ${result.checkpointId} release failed; retrying`,
            attributes: { cause: result.cause ?? "unknown" },
          });
          await Promise.resolve(
            settingsWrites.setSetting("journal.cleanup.lastFailure", startupReleaseFailure(result)),
          ).catch(() => {});
        }
      }),
    );
    const governedTurns = createGovernedTurns({
      nativeManager,
      brainPath: config.brainPath,
      execution: hostExecution,
      profile: options.workerProfile ?? "governed",
      // Admission records commit on the write worker before the turn goes on (#2850).
      recordPolicy: (turnId, origin, profile, policy) =>
        governedRecords(
          "recordPolicy",
          turnId,
          origin,
          profile,
          policy.hash,
          policy.source,
          JSON.stringify(policy.policy),
          JSON.stringify(policy.errors),
          Date.now(),
        ),
      maskPaths: turnMaskPaths,
      index: (lock) => brain.index(requeueWhenBusy({ lock })),
      report: (message) => brainLog.emit({ severityText: "WARN", body: message }),
      indexCancellation: [closeBegun.signal, shutdown.signal],
      indexReceipt,
      exposures: createProviderExposures(db, writer),
      ...(config.providerRecipientOrigins
        ? { recipientOrigins: config.providerRecipientOrigins }
        : {}),
      indexBatch,
    });
    disposal.own("governed-turns", () => governedTurns.close());
    // Budget writes commit on the write worker (#2850).
    // Apify (#3162, #3307): one ledger opener for the run service and the turn budgets. Until a run was ever
    // recorded there is no file and no liability, and reading the budgets never creates one.
    const apifyLedgerFile = apifyLedgerPath(config.dbPath);
    let apifyLedger: ApifyLedger | undefined;
    const openApifyLedgerOnce = (): ApifyLedger =>
      (apifyLedger ??= openApifyLedger(apifyLedgerFile));
    const apifyLiability = apifyBudgetSource(openApifyLedgerOnce, apifyBrainId(config.brainPath));
    const budgets = createTurnBudgets(db, pricing, Date.now, writer, (scope, now) =>
      apifyLedger || existsSync(apifyLedgerFile)
        ? apifyLiability(scope, now)
        : { turn_usd: 0, session_usd: 0, day_usd: 0 },
    );
    relayBudgets = budgets;
    // Catalog rows, and the profile rows and proposal binds that reference
    // them, commit on the write worker (#2850).
    const catalog = createSessionCatalog(() => db, dbLog, scratchPins, {
      pricing,
      store: activity.store,
      governance: activity.governanceWrites,
      writer,
      pricingConfig: {
        brainPath: config.brainPath,
        enabled: config.pricing.enabled,
        ttlMs: config.pricing.ttlMs,
      },
    });
    const sessionProfiles = createSessionProfiles(
      db,
      governedTurns,
      budgets,
      { hardTimeoutMs: () => host.turnTimeoutMs },
      { writer, catalog },
    );
    // Idle passes keep the observer initialized and current, and expire old
    // turns, off the next admission's path (#3355).
    const journal = createTurnJournal(db, {
      codeChanges: {
        prepare: (signal) =>
          prepareNativeWorkerStartupView(config.brainPath, nativeManager, signal),
        maintenance: {
          ...(config.maintenanceTemp ? { tempLimits: config.maintenanceTemp } : {}),
          ...(config.dbPath !== ":memory:"
            ? { tempDomain: { statePath: resolve(config.dbPath) } }
            : {}),
          maskPaths: turnMaskPaths,
          serverMaskPaths: googleMasks.serverPaths,
        },
      },
      nativeManager,
      brainPath: config.brainPath,
      dbPath: config.dbPath,
      objectsRoot: journalRoot,
      writer,
      idleObservationMs: 60_000,
      log: brainLog,
      ...(referencePoolConfigured
        ? {
            referencePool: nativeManager,
            referenceCheckpoints: (() => {
              const owner = referenceWorktreeOwner();
              return {
                record: (id: string, worktreeId: string) =>
                  recordReferenceWorktreeCheckpoint(db, owner, id, worktreeId),
                forget: (id: string) => forgetReferenceWorktreeCheckpoint(db, id),
              };
            })(),
          }
        : {}),
      changed(turnId, sessionId, summary) {
        host.clients.broadcast({
          type: "turn_journal",
          sessionId,
          turnId,
          journal: {
            ...summary,
            ...(host.budgets?.saved(turnId) ? { budget: host.budgets.saved(turnId) } : {}),
          },
        });
      },
    });
    disposal.own("journal", () => journal.close());
    // Startup recovery commits, or refuses boot, before any turn can run.
    await journal.ready;
    const policyProposals = createPolicyProposals({
      afterPublication: () => trustSettings.refreshLocked(),
      root: config.brainPath,
      db,
      writer,
      lock: { withLock: (key, fn, admission) => host.workerLock.withLock(key, fn, admission) },
      observeUserPolicy: (turnId, write) => journal.observeUserPolicy(turnId, write),
      recordEvent: (review, turn) =>
        activity.governanceWrites.record({
          kind: "policy_change",
          actor: "user",
          turnId: turn.turnId,
          sessionId: turn.sessionId(),
          model: null,
          profile: null,
          payload: {
            requestId: review.requestId,
            baseHash: review.baseHash,
            proposedHash: review.proposedHash,
            sections: review.sections,
            outcome: "updated",
          },
          dedupeKey: `${turn.turnId}:${review.requestId}`,
        }),
    });
    const scope = createTurnScope(db, {
      brainPath: config.brainPath,
      journal,
      writer,
      governance: activity.governanceWrites,
      log: brainLog,
      connected: () => host.clients.hasClients(),
      changed(turnId, sessionId) {
        host.clients.broadcast({
          type: "turn_journal",
          sessionId,
          turnId,
          journal: {
            ...journal.summary(turnId),
            ...(host.budgets?.saved(turnId) ? { budget: host.budgets.saved(turnId) } : {}),
          },
        });
      },
    });
    // Built before the host it is handed to, so the two share one worker lock.
    const workerLock = createKeyedLock();
    const codeHistory = createCodeChangeHistory(db, {
      brainPath: config.brainPath,
      journal,
      gate: hostExecution.gate()!,
      lock: workerLock,
      boundary,
      nativeManager,
      maintenance: {
        ...(config.maintenanceTemp ? { tempLimits: config.maintenanceTemp } : {}),
        ...(config.dbPath !== ":memory:"
          ? { tempDomain: { statePath: resolve(config.dbPath) } }
          : {}),
        maskPaths: turnMaskPaths,
        serverMaskPaths: googleMasks.serverPaths,
      },
      ...(referenceWorktrees ? { worktrees: referenceWorktrees } : {}),
      isAuthorized(id) {
        const principal = resolvePrincipal(db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
    });
    disposal.own("code-history", () => codeHistory.settled());
    const reverts = createTurnReverts(db, {
      brainPath: config.brainPath,
      journal,
      gate: hostExecution.gate()!,
      lock: workerLock,
      governance: activity.governanceWrites,
      isAuthorized(id) {
        const principal = resolvePrincipal(db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
      refresh(turnId) {
        host.governedTurns?.refresh(host.workerLock, turnId);
      },
    });
    const computeHost = createComputeHost({
      db,
      writer,
      brainPath: config.brainPath,
      stateDir: computeSettings.stateDir,
      stateMasked:
        layout.computeStateDir !== undefined &&
        turnMaskPaths.includes(realpathSync(layout.computeStateDir)),
      keys: computeSettings.keys,
      workerEnvExtra: computeSettings.workerEnvExtra,
      readConfig: (ctx) =>
        readHostedComputeConfig({
          brainPath: config.brainPath,
          nativeManager,
          maskPaths: turnMaskPaths,
          policy: ctx.policy,
          signal: AbortSignal.timeout(60_000),
        }),
      budgets,
      activity,
      log: brainLog,
      ...options.computeOverrides,
    });
    // Hosted compute jobs outlive turns; those without remote expiry are cancelled (R7).
    disposal.own("compute", () => computeHost.close());
    // Apify (#3159): off unless the governance policy enables it; the token never leaves the host.
    const apify = createApifyAuthority({
      policy: governanceApifyPolicy(config.brainPath),
      token: apifyTokenSource(),
      store: {
        read: () => getSetting<unknown>(db, APIFY_AUTHORITY_SETTING, null),
        write: (record) => settingsWrites.setSetting(APIFY_AUTHORITY_SETTING, record),
      },
    });
    // Apify operations (#3162): one ledger the CLI and MCP can share, inference
    // spend from the turn budgets, G2 exposures from governed turns and the
    // session's G6 taint recorded before any remote text reaches a turn.
    const apifyHost = createApifyHost({
      brainPath: config.brainPath,
      ledgerPath: apifyLedgerFile,
      ledger: openApifyLedgerOnce,
      authority: apify,
      // Inference alone: Apify's own liability is counted from the ledger, so neither side counts it twice.
      inference: budgets.inferenceSpend,
      exposures: (sessionIds) => governedTurns.exposures(sessionIds),
      untrusted: async (turn, event) => {
        // The host has acquired this bounded catalog/result page and withholds
        // its bytes until the independent remote-input occurrence commits.
        const collection = db
          .query("SELECT id,policy_hash FROM safety_collections WHERE turn_id=?")
          .get(turn.turnId) as { id: string; policy_hash: string | null } | null;
        const observed = occurrence(
          collection?.id ?? crypto.randomUUID(),
          "compute_input",
          null,
          "finalized",
        );
        observed.admission = {
          trusted: false,
          policyHash: collection?.policy_hash ?? null,
          trustRevision: "0",
        };
        await activity.governanceWrites.firstTaint({
          kind: "taint",
          payload: {
            source: "apify_result",
            tool: `brain_apify_${event.operation}`,
            detail: event.detail.slice(0, 200),
            occurrence: observed,
          },
          sessionId: turn.sessionId(),
          turnId: turn.turnId,
          actor: "interactive",
          model: null,
          profile: null,
        });
      },
      report: (message) => brainLog.emit({ severityText: "WARN", body: message }),
    });
    // Settle, time out and clean up open runs now and periodically; a no-op until a ledger exists.
    const stopApifyReconciler = apifyHost.startReconciler();
    // Host GitHub tools (#3797): the dedicated credential only, never GITHUB_TOKEN.
    // The session's G6 taint commits before any GitHub text reaches a turn.
    // One closure for the tools and the detail pages below: one read per app.
    const githubToolsToken = githubToolsTokenSource();
    const githubTools = createGithubToolsHost({
      token: githubToolsToken,
      untrusted: async (turn, event) => {
        const collection = db
          .query("SELECT id,policy_hash FROM safety_collections WHERE turn_id=?")
          .get(turn.turnId) as { id: string; policy_hash: string | null } | null;
        const observed = occurrence(
          collection?.id ?? crypto.randomUUID(),
          "compute_input",
          null,
          "finalized",
        );
        observed.admission = {
          trusted: false,
          policyHash: collection?.policy_hash ?? null,
          trustRevision: "0",
        };
        await activity.governanceWrites.firstTaint({
          kind: "taint",
          payload: {
            source: "github_result",
            tool: event.tool,
            detail: event.detail.slice(0, 200),
            occurrence: observed,
          },
          sessionId: turn.sessionId(),
          turnId: turn.turnId,
          actor: "interactive",
          model: null,
          profile: null,
        });
      },
      report: (message) => brainLog.emit({ severityText: "WARN", body: message }),
    });
    disposal.own("apify", () => {
      stopApifyReconciler();
      apifyHost.close();
      apifyLedger?.close();
      apifyLedger = undefined;
    });
    // The host's Google credential (#4206): the home, the key and the token
    // file are checked at first use, and one that fails a check makes Google
    // unavailable with its reason, never this boot. Its masks are in
    // nativeMaskPaths and the maintenance-only serverMaskPaths above.
    const google = createGoogleCredential({
      env: googleEnv,
      layout: googleLayout,
      masks: googleMasks,
      ...options.googleOverrides,
      report: (message, { severity, state, reason }) =>
        brainLog.emit({
          severityText: severity,
          body: message,
          attributes: { "google.state": state, ...(reason ? { "google.reason": reason } : {}) },
        }),
    });
    // Host Gmail tools (#4207): the owner only, under the turn's frozen policy.
    // The owner is the owner account as the account partition knows it: an
    // owner login, or the ambient principal where the auth mode makes it the
    // owner (no auth, Tailscale); a proxy's upstream users are each their own
    // account and never the owner of the host's Google credential. The
    // session's G6 taint commits before any content view reaches a turn, and a
    // record that is not made withholds it; a structured view records nothing.
    const googleEpoch = crypto.randomUUID();
    const googleState = createGoogleStateWrites(db, writer);
    const googleAllowances = createGoogleAllowances(db, writer);
    const googleStartup = await initializeGoogleWrites(
      googleState,
      (message) => brainLog.emit({ severityText: "WARN", body: message }),
      () => googleAllowances.clearOldEpochs(googleEpoch),
    );
    disposal.own("google-startup", () => googleStartup.close());
    const openCurrentGoogleLedger = () => {
      if (!googleEnv.ledgerPath)
        throw new Error(
          "Google standing approvals require an explicit absolute ledger path with an in-memory database",
        );
      return openGoogleLedger(googleLedgerPath(googleEnv.ledgerPath, config.brainPath));
    };
    const googleReadGrants = createGoogleReadGrants(db, writer, (body) =>
      brainLog.emit({ severityText: "WARN", body }),
    );
    // The admitted policy's `google` block and hash from one read, so a grant is checked against the policy a read decides with.
    const googlePolicy = () => {
      const loaded = governancePolicyReaderFor(config.brainPath).load();
      return { google: loaded.policy.google, hash: loaded.hash ?? "missing" };
    };
    const googlePolicyHash = () => googlePolicy().hash;
    const googleOwner = (principal: Principal) =>
      googlePrincipalKind(resolvePrincipal(db, principal.id), authMode, Date.now()) === "owner";
    // Old epochs are unusable even if cleanup fails; the next read reconciles again.
    await googleReadGrants.clearOldEpochs(googleEpoch).catch(() =>
      brainLog.emit({
        severityText: "WARN",
        body: "Old Google read grants could not be removed; old epochs remain unusable.",
      }),
    );
    const googleReadStorage: GoogleReadApprovalStorage = {
      store: googleReadGrants,
      brainId: googleBrain,
      hostEpoch: googleEpoch,
      policyHash: googlePolicyHash,
      answered: (answer) =>
        host.clients.broadcast(
          {
            type: "google_read_answered",
            sessionId: answer.sessionId,
            turnId: answer.turnId,
            answer,
          },
          undefined,
          undefined,
          (principalId) => {
            const principal = resolvePrincipal(db, principalId),
              chat = resolveChat(db, { sessionId: answer.sessionId });
            return (
              !!principal &&
              googleOwner(principal) &&
              !("refused" in chat) &&
              chatOwnedBy(db, chat, principalId)
            );
          },
        ),
    };
    const googleReadContext = createGoogleReadApprovals({
      credential: google,
      principal: (id) => googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()),
      storage: googleReadStorage,
      now: Date.now,
      report: (body) => brainLog.emit({ severityText: "WARN", body }),
    });
    // The owner's "does not train on my data" confirmations (#5127): a Google result reaches a turn's model
    // provider, or a voice provider, only under one for that recipient and the policy's account.
    const googleTraining = createGoogleTrainingConfirmations(db, writer, (body) =>
      brainLog.emit({ severityText: "WARN", body }),
    );
    const googleTrainingGate = createGoogleTrainingGate({
      store: googleTraining,
      brainId: googleBrain,
      now: Date.now,
      principal: (id) => googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()),
      report: (body) => brainLog.emit({ severityText: "WARN", body }),
    });
    // Each chat a Google result reaches is marked first, per account (#5124, #5547), so disconnect finds it and a later
    // model or voice provider is admitted per account; a chat that cannot be marked gets no result.
    const googleDisconnectStore = createGoogleDisconnectStore(db, writer);
    // The note rule (#5126): each Google result's content-free record for its chat, and the gate every brain write passes in a chat that read mail.
    const googleNotePrints = createGoogleNotePrints(db, writer);
    const googleNoteGuard = createGoogleNoteGuard({
      store: googleNotePrints,
      principal: (id) => googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()),
      report: (body) => brainLog.emit({ severityText: "WARN", body }),
    });
    const googleTools = createGoogleToolsHost({
      writes: {
        brainId: googleBrain,
        hostEpoch: googleEpoch,
        ledger: openCurrentGoogleLedger,
        allowances: googleAllowances,
        resolveAccount: (account) => google.resolveAccount(account),
        currentPolicyHash: googlePolicyHash,
        state: googleState,
        ready: googleStartup.ready,
        currentPolicy: () => governancePolicyReaderFor(config.brainPath).load().policy.google,
        isDraftLocked: (account, draft, epoch, now) =>
          isDraftSendLocked(db, googleBrain, account, draft, epoch, now),
        // Every Gmail write runs over Google's MCP write tools; a send's digest goes through the ledger (#4214).
        preparedWrites:
          options.googlePreparedWrites ??
          createGmailWriteFactories({ db, brainId: googleBrain, ledger: openCurrentGoogleLedger }),
      },
      inverses: createGoogleInverseReader(db),
      readApprovals: googleReadStorage,
      training: googleTrainingGate,
      credential: google,
      fetch: options.googleMcpFetch,
      principal: (id) => googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()),
      marked: async (turn, account) => {
        const sessionId = turn.sessionId();
        if (!sessionId) throw new Error("The chat has no session to mark yet.");
        await googleDisconnectStore.mark(sessionId, account, Date.now());
      },
      covered: async (turn) => {
        const sessionId = turn.sessionId();
        if (!sessionId) throw new Error("The chat has no session to cover for its note check yet.");
        await googleNotePrints.cover(sessionId, Date.now());
      },
      noted: async (turn, prints) => {
        const sessionId = turn.sessionId();
        if (!sessionId)
          throw new Error("The chat has no session to record for its note check yet.");
        return googleNotePrints.record(sessionId, prints, Date.now());
      },
      untrusted: async (turn, event) => {
        const collection = db
          .query("SELECT id,policy_hash FROM safety_collections WHERE turn_id=?")
          .get(turn.turnId) as { id: string; policy_hash: string | null } | null;
        const observed = occurrence(
          collection?.id ?? crypto.randomUUID(),
          "compute_input",
          null,
          "finalized",
        );
        observed.admission = {
          trusted: false,
          policyHash: collection?.policy_hash ?? null,
          trustRevision: "0",
        };
        const recorded = await activity.governanceWrites.firstTaint({
          kind: "taint",
          payload: {
            source: "google_result",
            tool: event.tool,
            detail: event.detail.slice(0, 200),
            occurrence: observed,
          },
          sessionId: turn.sessionId(),
          turnId: turn.turnId,
          actor: turn.posture,
          model: null,
          profile: null,
        });
        // A fresh occurrence the store did not keep (a restricted turn's lost record) is no record: the content is withheld.
        if (!recorded) throw new Error("The google_result taint was not recorded.");
      },
      audit: async (scope, event) => {
        await activity.governanceWrites.record({
          kind: "google_call",
          payload: event,
          sessionId: scope.sessionId,
          turnId: scope.turnId,
          actor: scope.actor,
          model: null,
          profile: null,
        });
      },
      // A disconnect withdraws the Google cards its cancelled calls still wait on (#5124).
      withdrawCard: (toolUseId, reason) =>
        host.coordinator.expireApproval(
          toolUseId,
          reason,
          "operation_cancelled",
          (pending) => pending.request.kind === "google",
        ),
      report: (message) => brainLog.emit({ severityText: "WARN", body: message }),
    });
    disposal.own("google-tools", () => googleTools.close?.());
    // The one check before any model receives a chat's history (#5547): the Google results it already holds reach a
    // turn's recipient only under a confirmation for each account its marker names; a refusal is audited like a call's.
    const googleHistory = createGoogleHistoryAdmission({
      gate: googleTrainingGate,
      // A handoff destination also holds what its unrecorded link inherited, so deleting the source mid-turn cannot
      // admit the destination's later requests without those accounts (#5612).
      accounts: (sessionId) => [
        ...googleDisconnectStore.accounts(sessionId),
        ...handoffInherits(host, sessionId),
      ],
      audit: async (scope, event) => {
        await activity.governanceWrites.record({
          kind: "google_call",
          payload: event,
          sessionId: scope.sessionId,
          turnId: scope.turnId,
          actor: scope.actor,
          model: null,
          profile: null,
        });
      },
      report: (body) => brainLog.emit({ severityText: "WARN", body }),
    });
    const safetyHistory = new SafetyHistory(
      db,
      (principal) => {
        const current = resolvePrincipal(db, principal.id);
        return !!current && isUsablePrincipal(current, Date.now());
      },
      () => writer.idle(),
    );
    const accountSeed = await accountWrites(db).partitionSeed();
    const accountKeys = createAccountPartitionKeys(db, config.brainPath, authMode, accountSeed);
    const ownerSafetyReviews = new OwnerSafetyReviews(
      db,
      activity.governanceWrites,
      authMode,
      deriveAccountPartitionKey(accountSeed, realpathSync(config.brainPath), "owner"),
    );
    // The host-owned web tools (#3686): the broker over the trusted Pi
    // executor, wherever the pi backend is configured and available. Without
    // it the four tools stay listed and are refused before they run.
    let webTools: import("./web-tools/broker.js").WebBroker | undefined;
    const piUsable =
      (Boolean(config.agent.piProfilesJson) || (config.agent.backend || "claude") === "pi") &&
      !unavailableBackends.some((failure) => failure.backendId === "pi");
    if (piUsable && options.webTools !== false) {
      const webLog = observability.logger("web");
      try {
        const module = (await loadBackendInternal(
          "pi",
        )) as import("./web-tools/host.js").PiWebExecutorModule;
        const webEnv = resolveWebSearchEnv();
        webTools = createHostWebTools({
          module,
          root: webExecutorRoot,
          hostConfigPath: () => resolveWebSearchConfigPath(webEnv),
          env: webEnv,
          runtime: process.execPath,
          path: subprocessEnv("brainCli").PATH ?? "/usr/bin:/bin",
          // Refused connections are worth an owner's look; the rest is routine. Host, port and reason only.
          onEgress: (record) => {
            if (record.outcome === "denied")
              webLog.emit({
                severityText: "WARN",
                body: `web executor connection refused: ${record.reason ?? "denied"}`,
                attributes: {
                  "web.egress.host": record.host,
                  "web.egress.port": record.port,
                  "web.egress.reason": record.reason ?? "denied",
                },
              });
          },
          onPrepared: (removed) => {
            if (removed.length)
              webLog.emit({
                severityText: "INFO",
                body: `web executor configuration: turned off or removed ${removed.join(", ")}`,
              });
          },
          onReceipt: (receipt) => {
            if (receipt.kind === "executor")
              webLog.emit({
                severityText:
                  receipt.exit.exited && receipt.exit.cleaned !== false ? "INFO" : "WARN",
                body: `web executor session ended: ${receipt.exit.reason}`,
                attributes: {
                  "web.calls": receipt.calls,
                  "web.exit_code": receipt.exit.code ?? -1,
                  "web.exited": receipt.exit.exited,
                  "web.cleaned": receipt.exit.cleaned ?? true,
                },
              });
          },
        });
        disposal.own("web-tools", () => webTools?.close());
      } catch (error) {
        webLog.emit({
          severityText: "WARN",
          body: `Pi web tools are unavailable on this host: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    const host = new WsHost({
      ...(webTools ? { webTools } : {}),
      safetyHistory,
      ownerSafetyReviews,
      turnReverts: reverts,
      workerLock,
      computeTools: computeHost,
      identitySentinelDirectory,
      scope,
      policyProposals,
      journal,
      governedTurns,
      ...(referenceWorktrees ? { referenceWorktrees, referenceWorktreeAccess: true } : {}),
      ...(referenceTools ? { referenceTools } : {}),
      apify: apifyHost,
      githubTools,
      google,
      googleTools,
      googleState,
      googleOwner,
      googleReadGrants,
      googleNoteGuard,
      googleHistory,
      // Per account (#5547): one the chat's marker names, or without one the policy's.
      googleVoiceConfirmed: (providerId, named) => {
        let account: string | null | undefined = named;
        if (account === undefined)
          try {
            account = governancePolicyReaderFor(config.brainPath).load().policy.google?.account;
          } catch {
            account = null;
          }
        return googleVoiceConfirmed(googleTraining, googleBrain, providerId, account);
      },
      sessionProfiles,
      maintenance: boundary.maintenance,
      budgets,
      ...(config.cliProviderOrigins ? { cliProviderOrigins: config.cliProviderOrigins } : {}),
      applicationPlanner,
      indexBatch,
      drafts,
      attachmentLimits: {
        maxFiles: ATTACHMENT_MAX_FILES,
        maxFileBytes: ATTACHMENT_MAX_FILE_BYTES,
        maxTotalBytes: ATTACHMENT_MAX_TOTAL_BYTES,
        poolBytes: config.attachmentPoolBytes,
      },
      brainPath: config.brainPath,
      registry,
      observability,
      catalog,
      // Exact-operation approvals remain fail-closed until the full-v1 engine
      // wires current server authority. Dismiss/cancel/snooze need no grant.
      inboxTools: createInboxBridgeTools(db, intake, hygieneReview.resolver, config.brainPath),
      inbox: createInboxStream(
        createInboxStore(db),
        db,
        observability.logger("inbox"),
        hygieneReview.resolver,
      ),
      classifier,
      // The extraction judge's own client (#4089): one request per call, no
      // retry, its usage and answering model read for the meter and the pin.
      extractionJudge: createJevClient({
        apiKey: config.classification.apiKey,
        log: observability.logger("extraction-judge"),
        production: true,
      }),
      labeller: createLabeller({
        options: options.labeller ?? null,
        log: observability.logger("labels"),
        meter: observability.meter("labels"),
        activity: { store: activity.store, onWrite: () => activity.stream.pump() },
      }),
      scratchPrune: () => scratchPrune.tick(),
      ...(options.conversationProvider !== undefined
        ? { conversationProvider: options.conversationProvider }
        : {}),
      ...(options.conversationProviders !== undefined
        ? { conversationProviders: options.conversationProviders }
        : {}),
      ...(options.defaultConversationProviderId !== undefined
        ? { defaultConversationProviderId: options.defaultConversationProviderId }
        : {}),
      liveDefaultProvider: () => getLiveDefaultProvider(db).defaultProvider,
      ...(options.conversationProvider !== undefined || options.conversationProviders !== undefined
        ? { livePersonas }
        : {}),
      ...(options.appName ? { appName: options.appName } : {}),
      // Explicit option wins; then the env-resolved config; then the host default.
      ...((options.turnTimeoutMs ?? config.turnTimeoutMs)
        ? { turnTimeoutMs: (options.turnTimeoutMs ?? config.turnTimeoutMs)! }
        : {}),
      maxConcurrentSessions: () => config.maxConcurrentSessions,
      askUserFormLimits: config.askUserFormLimits,
      wsRate: config.wsRate,
      wsMaxConnections: config.wsMaxConnections,
      isPrincipalAuthorized: (id) => {
        const current = resolvePrincipal(db, id);
        return current !== null && isUsablePrincipal(current, Date.now());
      },
      isPrincipalValid: (principal) => {
        const current = resolvePrincipal(db, principal.id);
        return current !== null && isUsablePrincipal(current, Date.now());
      },
      toolPermissions: {
        isAutoAllowed: (toolName) => getAutoAllowedTools(db, dbLog).includes(toolName),
        add: (toolName) => settingsWrites.addAutoAllowedTool(toolName),
      },
      activity: {
        buildRevision: config.buildRevision,
        store: activity.store,
        stream: activity.stream,
        pushSender: activity.pushSender,
        query: activity.query,
        runtime: activity.runtime,
        governance: activity.governance,
        governanceDb: db,
        governanceWrites: activity.governanceWrites,
      },
    });
    // Refuse new requests immediately; every remaining owner drains even when a
    // native deletion reply is unknown and its durable row stays.
    disposal.own("closing", () => host.beginClosing());
    // Cancel turn work before joining HTTP handlers that may be waiting for its
    // locks. Keep operational state alive until admitted dispatch ends.
    disposal.own("turns", () => {
      host.coordinator.cancelAll("Server shutting down");
    });
    disposal.own("host", () => host.close());
    // The public close deadline never releases a still-owned storage borrower.
    disposal.own("dialogue", () => host.dialogue.settled(true));
    disposal.own("turn-tasks", async () => {
      await Promise.allSettled([...host.turnTasks]);
    });
    // Every unsettled hosted compute job is reattached before any turn can run (#3108).
    await computeHost.recover();
    // A retired conversation's compute jobs are cancelled with it.
    const retireChat = catalog.retireChat?.bind(catalog);
    if (retireChat)
      catalog.retireChat = async (input, busy) => {
        const result = await retireChat(input, busy);
        if (result.status === "retired")
          for (const sessionId of result.identities.sessions) {
            void computeHost.cancelSession(sessionId).catch((error) =>
              brainLog.emit({
                severityText: "WARN",
                body: `compute jobs of a retired conversation were not cancelled: ${String(error)}`,
              }),
            );
          }
        return result;
      };
    if (dispatchFixture && inboxBudget)
      dispatcher = createInboxDispatcher(db, {
        identitySentinelDirectory,
        brainRoot: config.brainPath,
        nativeManager,
        privateIndex: {
          maskPaths: turnMaskPaths,
          preflight: (signal) => boundary.awaitPreflight?.(signal) ?? Promise.resolve(),
        },
        applicationPlanner: host.applicationPlanner,
        indexBatch,
        select: () => dispatchFixture.select(registry),
        budget: inboxBudget,
        fetch: dispatchFixture.fetch,
        now: dispatchFixture.now,
        yieldAfterMs: config.inbox?.yieldAfterMs,
        classification: {
          apiKey: dispatchFixture.classificationKey ?? config.classification.apiKey,
        },
        store: activity.store,
        runtime: activity.runtime,
        governanceWrites: activity.governanceWrites,
        onWrite: () => activity.stream.pump(),
        log: observability.logger("inbox"),
      });
    // The agent worker boundary, probed now (#1632) so the server knows at boot
    // whether this host can run a turn, and says so in the log, on /api/status
    // and in the client. Unlike a missing runtime, a failure does not refuse
    // the boot: everything but agent turns still works. Nor does it decide any
    // turn: each one runs its own probe, which re-records the outcome. The
    // restricted envelope only matters while autonomous work can run.
    const workerHostModes: WorkerHostMode[] = dispatcher
      ? ["ordinary", "restricted"]
      : ["ordinary"];
    // Claude workers also need their private runtime-state tmpfs (#1625).
    for (const mode of workerHostModes) {
      // The ordinary boot probe may already have run for the host boundary.
      if (mode === "ordinary" && bootOrdinary) {
        activity.runtime.recordWorkerHost(mode, bootOrdinary, "boot");
        activity.runtime.recordWorkerLimits(workerLimitsStatus());
      } else
        probeWorkerHostRecorded(
          config.brainPath,
          mode,
          activity.runtime,
          "boot",
          workerStateBytes,
          turnTempBytes,
          probeState,
        );
    }
    runtimeStatus = activity.runtime;
    // Whether governed can run, and where the brain's own code is evaluated
    // (#1648): stated in the log and on /api/status, decided by the same
    // boundary that routes every evaluation.
    activity.runtime.recordGoverned(boundary.status());
    // A root-run server still boots (#1629, #1638), but its workers keep root's
    // reads and Unix-socket reach: warned once here, and kept on the status.
    if (serverRunsAsRoot()) activity.runtime.recordRootServer(ROOT_SERVER_WARNING);
    // Scheduled-task definitions and ledger (#914). Storage only: no dispatcher
    // is wired, so every task reports dispatch_disabled until #915/#689.
    const scheduleOrigins = config.schedules?.inferenceOrigins ?? null;
    const schedules = createScheduleService(
      db,
      {
        brainRoot: config.brainPath,
        gitIgnored: gitCheckIgnored(config.brainPath, boundary),
        executionPolicy: async () => {
          if (scheduleOrigins === null) return null;
          // The backend that owns the preferred profile, as a turn would resolve it.
          const profileId = await registry.getPreferredProfileId();
          const backendId =
            profileId === null
              ? await registry.getDefaultBackendId()
              : (await registry.getBackendForProfile(profileId))?.id;
          return backendId ? { backendId, profileId, inferenceOrigins: scheduleOrigins } : null;
        },
      },
      writer,
    );
    try {
      await schedules.ready;
    } catch {
      observability.logger("schedules").emit({
        severityText: "WARN",
        body: "schedule journal reconciliation failed; journals retained",
      });
    }
    const wsUpgrade = createWsUpgrade(host);
    // One instrument for every way a login can fail — passkey ceremonies and
    // password logins land in the same series, split by attributes.
    const authFailures = observability.meter("auth").createCounter("auth.failures", {
      description: "Failed authentication ceremonies, by reason",
    });
    const rateLimiter = createLoginRateLimiter();
    const passkeyCtx: PasskeyContext = {
      rateLimiter,
      challenges: createPasskeyChallenges(),
      db,
      revoker: host,
      webauthn: config.webauthn,
      auth,
      allowedOrigins: config.allowedOrigins,
      log: observability.logger("passkeys"),
      failures: authFailures,
    };
    // One lazily resolved core query access per app: the graph view and the
    // voice vocabulary share its single resolution of the optional peer.
    const coreQueries = createCoreQueryAccess({ log: observability.logger("core-queries") });
    const keyterms: KeytermSettings = {
      brainPath: config.brainPath,
      cacheDir: config.voice.cacheDir,
      limit: config.voice.keytermLimit,
      log: observability.logger("voice"),
      queries: coreQueries,
    };

    // Request logging through the observability layer, so BRAIN_UI_LOG_LEVEL
    // governs it like every other emission (hono's logger() wrote raw console
    // lines no threshold or consumer swap could touch). Path only — never the
    // query string or body. /api/health is skipped: the Docker healthcheck
    // polls it and would drown everything else out.
    const httpLog = observability.logger("http");
    app.use("*", async (c, next) => {
      if (c.req.path === "/api/health") return next();
      const startedAt = Date.now();
      await next();
      const principal = c.get("principal");
      httpLog.emit({
        severityText: "INFO",
        body: "request",
        attributes: {
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          "duration.ms": Date.now() - startedAt,
          ...(principal
            ? {
                "auth.principal.id": principal.id,
                "auth.principal.label": principal.label,
              }
            : {}),
        },
      });
    });

    // A genuine WebSocket upgrade must remain free of response-header middleware:
    // its browser authentication happens inside the route handler below. A plain
    // HTTP request to /ws is not exempt. Every HTTP response is denied framing,
    // while a route-specific CSP (the raw file response) is preserved and
    // supplies its own frame-ancestors directive. The one exception is a
    // successful interactive HTML preview (#1084): it carries the sandboxing
    // CSP with `frame-ancestors 'self'`, so the file viewer may frame it.
    app.use("*", async (c, next) => {
      if (c.req.path === "/ws" && isWebSocketUpgradeAttempt(c.req.raw)) return next();
      await next();
      const sandboxedPreview =
        c.req.path === HTML_PREVIEW_PATH &&
        c.res.headers.get("Content-Security-Policy") === HTML_PREVIEW_CSP;
      c.header("X-Frame-Options", sandboxedPreview ? "SAMEORIGIN" : "DENY");
      if (!c.res.headers.has("Content-Security-Policy")) {
        c.header("Content-Security-Policy", "frame-ancestors 'none'");
      }
    });

    // The origin boundary precedes every API route, including the public login
    // and passkey POSTs registered below. Hono composes middleware in registration
    // order, so moving this next to the auth guard would leave those routes out.
    // WEBAUTHN_ORIGINS stays ceremony-scoped rather than widening every API.
    const allowedOrigins = config.allowedOrigins;
    app.use(
      "/api/*",
      originPolicy(allowedOrigins, auth.trustProxy, {
        pathPrefix: "/api/auth/passkey/",
        origins: config.webauthn.origins,
      }),
    );

    // CORS is only needed for a SPLIT topology where the client is served from a
    // different origin than the API. ALLOWED_ORIGINS is a comma-separated
    // allowlist; empty/unset means same-origin (the default), so the CORS
    // middleware is skipped entirely.
    if (allowedOrigins.length > 0) {
      app.use(
        "/api/*",
        cors({
          origin: allowedOrigins,
          allowMethods: ["GET", "POST", "PUT", "DELETE"],
          // If-Match and Idempotency-Key carry draft revisions and receipts (#979).
          allowHeaders: [
            "Content-Type",
            "If-Match",
            "Idempotency-Key",
            "Content-SHA256",
            "Speech-Provider",
          ],
          credentials: true,
        }),
      );
    }

    // Public routes, registered BEFORE the auth guard: only the minimal liveness
    // probe and the login/logout routes are reachable without a session.
    // /api/status is intentionally NOT here — it leaks the git SHA, cron errors,
    // and a session oracle, so it lives behind the guard below.
    app.route(
      "/api",
      createHealthRoutes({
        db,
        degradedReasons: () => (unavailableBackends.length ? ["backend_unavailable"] : []),
      }),
    );
    // Not under /api, and not behind the guard: this is where a system share
    // lands when no service worker was around to intercept it. See the route.
    app.route("/", shareTargetFallbackRoutes);
    app.route(
      "/api",
      authRoutes(authMode, auth, {
        rateLimiter,
        db,
        revoker: host,
        passwordDisabled: (c) => passwordLoginDisabled(c, passkeyCtx),
        log: authLog,
        failures: authFailures,
      }),
    );
    app.route("/api", passkeyPublicRoutes(authMode, passkeyCtx));
    app.route("/api", createInternalRoutes({ auth: inboxPokeAuth, runtime: inbox }));

    // Auth guard for every other /api/* route. The probe below is intentionally
    // behind it: an unauthenticated client gets 401 (password/proxy) or 403
    // (tailscale) from /api/vpn-check and shows the login / VPN screen.
    app.use("/api/*", authGuard(authMode, auth, db));
    // The account partition key rides on the probe every client already makes
    // before it mounts anything (#1014): an agent principal gets none.
    app.get("/api/vpn-check", (c) => {
      const accountKey = accountKeys(c.get("principal"));
      return c.json(accountKey ? { vpn: true, accountKey } : { vpn: true });
    });
    // Passkey registration/management: after the guard, so a session is required
    // by mount position (the public assertion routes are registered above).
    app.route("/api", passkeyManagementRoutes(authMode, passkeyCtx));
    app.route("/api", createHygieneReviewRoutes(hygieneReview));
    // Principal management: also after the guard. Its router adds the narrower
    // owner-only check after authentication has resolved the caller principal.
    app.route(
      "/api",
      principalManagementRoutes(authMode, auth, {
        db,
        revoker: host,
        log: authLog,
        brain: nativeReady.brainUuid,
        referenceAuthorityRevoked: (input) => {
          void referenceSources?.revoke(input).catch((error: Error) =>
            authLog.emit({
              severityText: "WARN",
              body: `reference revocation cleanup failed: ${error.message}`,
            }),
          );
        },
      }),
    );
    app.route(
      "/api",
      createStatusRoutes({
        getJournalRecovery: () => journal.recoveryStatus(),
        getJournalCleanup: () => journal.cleanupStatus(),
        sourceCommit: config.sourceCommit,
        getBackendAvailability: () => backendAvailability,
        getNativeRecovery: () => nativeReady.recovery,
        getContentRenderers: async (signal) =>
          brain.modules
            ? declaredContentRenderers((await brain.modules({ signal })).enabled)
            : undefined,
        getCronStatus: () => cron.getCronStatus(),
        isTurnActive: () => host.coordinator.isTurnActive(),
        // Undefined when the injected consumer cannot be read back (a real OTel
        // SDK exports elsewhere), in which case the field is simply absent.
        getMetrics: () => observability.metrics?.snapshot(),
        // Chat's runtime beside what scheduled syncs ran (#290). A failed read
        // leaves the sync half out rather than failing the status.
        getRuntime: () => {
          const recorded = activity.runtime.snapshot();
          // Launch-qualification diagnostics are live, not the copy recorded at boot or recheck (#4301 F8).
          const live = boundary.privateStateStatus?.(),
            governed = recorded.workerHost?.governed;
          const current =
            !live || !governed
              ? governed
              : live.refusal
                ? (({ profile: _profile, profileFallback: _fallback, ...rest }) => ({
                    ...rest,
                    available: false as const,
                    ...live.refusal!,
                    stateBoundary: live.stateBoundary,
                  }))(governed as typeof governed & { profileFallback?: string })
                : governed.available === false && governed.reason === "private_state_exposed"
                  ? { ...boundary.status(), stateBoundary: live.stateBoundary }
                  : { ...governed, stateBoundary: live.stateBoundary };
          const skipped = unqualifiedLaunches();
          const snapshot = {
            ...recorded,
            ...(current && recorded.workerHost
              ? { workerHost: { ...recorded.workerHost, governed: current } }
              : {}),
            ...(skipped.count ? { unqualifiedLaunches: skipped } : {}),
            compute: computeHost.status(),
          };
          try {
            return { ...snapshot, sync: readSyncRuntime(db) };
          } catch {
            return snapshot;
          }
        },
        getSubscription: () => subscription.status(),
        // "Check again" (#1632): the boot probes, re-run now and recorded.
        checkWorkerHost: async () => {
          for (const mode of workerHostModes)
            await probeWorkerHostRecordedAsync(
              config.brainPath,
              mode,
              activity.runtime,
              "check",
              workerStateBytes,
              turnTempBytes,
              probeState,
            );
          await boundary.prepare();
          activity.runtime.recordGoverned(boundary.status());
          return activity.runtime.snapshot().workerHost ?? {};
        },
        getSafetyRecording: () => activity.governanceWrites.recordingStatus(),
        recoverSafetyRecording: (actor) => activity.governanceWrites.recoverRecording(actor),
        getGoogle: async (principalId) => {
          if (
            googlePrincipalKind(resolvePrincipal(db, principalId), authMode, Date.now()) !== "owner"
          )
            return undefined;
          const status = await google.status();
          return {
            state: status.state,
            reason: status.reason,
            revocation: status.revocation ?? null,
            disconnect: status.disconnect ?? null,
          };
        },
      }),
    );
    // Host readers of the index wait for application updates queued before them (#2835).
    for (const path of INDEX_READ_ROUTES) app.use(path, indexReadBarrier(indexBatch));
    // A sync's incoming policy change (#4256) is reviewed through the existing
    // policy proposals, the only policy writer, in a user journal window.
    const policyOwner = (id: string) => {
      const principal = resolvePrincipal(db, id);
      return (
        !!principal &&
        ["owner", "ambient"].includes(principal.kind) &&
        isUsablePrincipal(principal, Date.now())
      );
    };
    const syncPolicyReviews = createOwnerPolicyReviews({
      root: config.brainPath,
      proposals: policyProposals,
      journal,
      authorized: policyOwner,
      turnPrefix: "sync-policy",
      requestPrefix: "sync",
      fail: (status, code, message) => new OwnerPolicyReviewError(status, code, message),
    });
    disposal.own("sync-policy-reviews", () => syncPolicyReviews.close());
    app.route(
      "/api",
      createBrainRoutes({
        syncingRoots: new Map(),
        activity: activity.store,
        policyReviews: syncPolicyReviews,
        brain,
        brainPath: config.brainPath,
        exec: config.exec,
        keyterms,
        brainCliMinimum,
        log: brainLog,
        boundary,
      }),
    );
    app.route("/api", createSessionProfileRoutes(sessionProfiles));
    app.route(
      "/api",
      createSessionRoutes({
        registry,
        db,
        googleReadAnswers: (id, principalId) => {
          const principal = principalId ? resolvePrincipal(db, principalId) : null;
          const chat = resolveChat(db, { sessionId: id });
          return principal &&
            googleOwner(principal) &&
            !("refused" in chat) &&
            chatOwnedBy(db, chat, principal.id)
            ? googleReadGrants.answers(id)
            : [];
        },
        labels: host.labels !== null,
        prepareHistory: (id, messages) => host.prepareHistory(id, messages),
        settled: () => host.historySettled(),
        retired: (target) => host.catalog.chatRetired?.(target) === true,
      }),
    );
    // GitHub detail pages and avatars for the chat components (#3796): display
    // data under the tools' dedicated credential, never provider context.
    app.route(
      "/api",
      createGithubDetailRoutes({
        details: createGithubDetails({ token: githubToolsToken }),
        principalValid: (principal) => host.isPrincipalValid(principal),
        owns: (principal, sessionId) => {
          const chat = resolveChat(db, { sessionId });
          return !("refused" in chat) && chatOwnedBy(db, chat, principal.id);
        },
        retired: (sessionId) => host.catalog.chatRetired?.({ sessionId }) === true,
        history: async (sessionId) => {
          const stored = db
            .query("SELECT backend_id AS backendId FROM sessions WHERE id = ?")
            .get(sessionId) as { backendId: string | null } | null;
          return (await registry.getBackendForSession(stored?.backendId ?? null)).getHistory(
            sessionId,
          );
        },
        settled: () => host.historySettled(),
      }),
    );
    // The Gmail display route (#4207): a returned message's full body for the
    // owner, decided again under the brain's current policy, never provider context.
    app.route(
      "/api",
      createGoogleDetailRoutes({
        tools: googleTools,
        policy: googlePolicy,
        principalValid: (principal) => host.isPrincipalValid(principal),
        owns: (principal, sessionId) => {
          const chat = resolveChat(db, { sessionId });
          return !("refused" in chat) && chatOwnedBy(db, chat, principal.id);
        },
        retired: (sessionId) => host.catalog.chatRetired?.({ sessionId }) === true,
        history: async (sessionId) => {
          const stored = db
            .query("SELECT backend_id AS backendId FROM sessions WHERE id = ?")
            .get(sessionId) as { backendId: string | null } | null;
          return (await registry.getBackendForSession(stored?.backendId ?? null)).getHistory(
            sessionId,
          );
        },
        settled: () => host.historySettled(),
      }),
    );
    app.route(
      "/api",
      createGoogleApprovalRoutes({
        brainId: googleBrain,
        hostEpoch: googleEpoch,
        ledger: openCurrentGoogleLedger,
        allowances: googleAllowances,
        policyHash: googlePolicyHash,
        authorized: (id) =>
          googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner",
        owns: (id, sessionId) => {
          const chat = resolveChat(db, { sessionId });
          return !("refused" in chat) && chatOwnedBy(db, chat, id);
        },
        tainted: (sessionId) => !!activity.governanceWrites.taint(null, sessionId),
      }),
    );
    // The owner's undo of a reversible Gmail write from the journal (#4217), through the host's own transport.
    app.route(
      "/api",
      createGoogleUndoRoutes({
        undo: () => googleTools.undo,
        authorized: (id) =>
          googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner",
        owns: (id, sessionId) => {
          const chat = resolveChat(db, { sessionId });
          return (
            !("refused" in chat) &&
            chatOwnedBy(db, chat, id) &&
            !host.catalog.chatRetired?.({ sessionId })
          );
        },
      }),
    );
    app.route(
      "/api",
      createGoogleTrainingConfirmationRoutes({
        brainId: googleBrain,
        store: googleTraining,
        authorized: (id) =>
          googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner",
        // Settings gives a voice provider's confirmation (#4218): only for a verified connection to the policy's account.
        voice: {
          account: () => governancePolicyReaderFor(config.brainPath).load().policy.google?.account,
          status: (account) => google.status(account),
        },
      }),
    );
    // Settings › Google (#4218): the owner's read, the endpoint check, and policy edits through the existing review.
    const googleSettingsOwner = (id: string) =>
      googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner";
    const googlePolicyEdits = createGooglePolicyEdits({
      root: config.brainPath,
      proposals: policyProposals,
      journal,
      authorized: googleSettingsOwner,
    });
    disposal.own("google-policy-edits", () => googlePolicyEdits.close());
    app.route(
      "/api",
      createGoogleSettingsRoutes({
        brainPath: config.brainPath,
        credential: google,
        // The check runs as one of the tools host's flights, under its disconnect fence, and stops when shutdown begins.
        endpoints: createGoogleEndpointCheck({
          credential: google,
          admission: googleTools,
          shutdown: closeBegun.signal,
          ...(options.googleMcpFetch ? { fetch: options.googleMcpFetch } : {}),
        }),
        edits: googlePolicyEdits,
        voiceProviders: () => host.liveProviders.providers.map((provider) => provider.id),
        authorized: googleSettingsOwner,
      }),
    );
    app.route(
      "/api",
      createGoogleReadGrantRoutes({
        brainId: googleBrain,
        store: googleReadGrants,
        authorized: (id) =>
          googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner",
        owns: (id, sessionId) => {
          const chat = resolveChat(db, { sessionId });
          return (
            !("refused" in chat) &&
            chatOwnedBy(db, chat, id) &&
            !host.catalog.chatRetired?.({ sessionId })
          );
        },
        context: (principalId, sessionId) =>
          googleReadContext.context({
            principalId,
            sessionId: () => sessionId,
            policy: () => governancePolicyReaderFor(config.brainPath).load().policy.google,
            policyHash: googlePolicyHash,
          }),
      }),
    );
    // Explicit local chat deletion (#3230), on a catalog that can retire chats.
    if (host.catalog.retireChat && host.catalog.cleanChatStore) {
      const chatDeletion = (host.chatDeletion = createChatDeletion({
        catalog: host.catalog,
        backends: () => registry.getBackends(),
        busy: (identities) => host.chatBusy(identities),
        retired: (principalId, retirement) => host.chatRetired(principalId, retirement),
      }));
      app.route(
        "/api",
        createChatDeletionRoutes({
          deletion: chatDeletion,
          principalValid: (principal) => host.isPrincipalValid(principal),
        }),
      );
      // A deletion an earlier process left unfinished resumes under its own operation.
      void chatDeletion.reconcile().catch((err) =>
        brainLog.emit({
          severityText: "WARN",
          body: "chat deletion reconciliation failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        }),
      );
    }
    // The owner's Google disconnect (#5124): revoke, remove the token, purge the host stores, delete the marked chats not kept.
    // G2's write stores and the host's ledger go too, for the account (#5128).
    app.route(
      "/api",
      createGoogleDisconnectRoutes({
        authorized: (id) =>
          googlePrincipalKind(resolvePrincipal(db, id), authMode, Date.now()) === "owner",
        disconnect: createGoogleDisconnect({
          db,
          store: googleDisconnectStore,
          credential: google,
          tools: googleTools,
          authMode,
          steps: googleWritePurgeSteps({
            store: googleDisconnectStore,
            ledger: googleEnv.ledgerPath ? openCurrentGoogleLedger : null,
          }),
          ...(host.chatDeletion ? { deletion: host.chatDeletion } : {}),
          report: (body) => brainLog.emit({ severityText: "WARN", body }),
        }),
      }),
    );
    app.route("/api", createJournalRoutes({ journal, codeHistory }));
    const storageHistory = createStorageHistory(db, config.brainPath, { writer });
    disposal.own("storage-history-flush", async () => {
      await storageHistory.flush();
    });
    disposal.own("storage-history", () => storageHistory.close());
    const storageAuthorized = (id: string) => {
      const principal = resolvePrincipal(db, id);
      return (
        !!principal &&
        ["owner", "ambient"].includes(principal.kind) &&
        isUsablePrincipal(principal, Date.now())
      );
    };
    const storageShared = createSharedStorageScan(
      db,
      config.brainPath,
      storageCacheRoot,
      storageAuthorized,
      writer,
    );
    const storageNotices = createStorageNotifier(db, storageHistory, writer);
    const storageStores: StorageStore[] = [
      {
        path: journalRoot,
        label: "Retained file history",
        category: "journal",
        owner: "app",
        recursive: true,
      },
      {
        path: storageCacheRoot,
        label: "Storage shared scan cache",
        category: "temporary",
        owner: "app",
        recursive: true,
        optional: true,
      },
    ];
    for (const [path, label] of [
      [config.dbPath, "Operational database"],
      [nativeLeasePath, "Native lease database"],
    ] as const) {
      if (!path || path === ":memory:") continue;
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        storageStores.push({
          path: resolve(path + suffix),
          label: label + suffix,
          category: "database",
          owner: "app",
          recursive: false,
          optional: suffix !== "",
        });
    }
    // The journal's metadata has its own file since #2789; it is retained file history, like its objects.
    if (!ephemeralJournal)
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        storageStores.push({
          path: journalDatabasePath(config.dbPath) + suffix,
          label: "Retained file history database" + suffix,
          category: "journal",
          owner: "app",
          recursive: false,
          optional: suffix !== "",
        });
      }
    for (const [index, path] of (config.storage?.backupRoots ?? []).entries())
      storageStores.push({
        path,
        label: `Backup store ${index + 1}`,
        category: "backup",
        owner: "operator",
        recursive: true,
      });
    const storage = createStorageCoordinator({
      salt: storageHistory.salt,
      shared: storageShared,
      onCollection(value, source) {
        storageHistory.offer(aggregateCollection(value, source, storagePackage.version));
      },
      onFailure(at) {
        storageHistory.failure(at);
      },
      onWrite(report) {
        storageHistory.ownerWrite(report);
      },
      brainPath: config.brainPath,
      stores: storageStores,
      gitRoots: [...(config.storage?.gitRoots ?? [])],
      authorized(id) {
        const principal = resolvePrincipal(db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
      unavailable: [
        {
          label: "Native checkpoints and output",
          category: "native",
          owner: "app",
          reason: "shared-native-allocation-unavailable",
        },
        {
          label: "Live temporary stores",
          category: "temporary",
          owner: "app",
          reason: "private-runtime-usage-unavailable",
        },
      ],
      storesNow() {
        const stores: StorageStore[] = [],
          unavailable: Array<{
            label: string;
            category: "transcripts";
            owner: "app";
            reason: string;
          }> = [];
        const quarantine = hostExecution.quarantinePath();
        if (quarantine)
          stores.push({
            path: quarantine,
            label: "Quarantined changes",
            category: "journal",
            owner: "app",
            recursive: true,
            optional: true,
          });
        const backends = registry.peekBackends?.();
        if (!backends)
          unavailable.push({
            label: "Backend transcripts",
            category: "transcripts",
            owner: "app",
            reason: "backend-owner-not-initialized",
          });
        for (const backend of backends ?? []) {
          if (!backend.storageRoots) {
            unavailable.push({
              label: `${backend.id} transcripts`,
              category: "transcripts",
              owner: "app",
              reason: "backend-storage-unsupported",
            });
            continue;
          }
          try {
            for (const location of backend.storageRoots())
              stores.push({
                path: location.path,
                label: `${backend.id} ${location.kind}`,
                category: "transcripts",
                owner: "app",
                recursive: true,
                optional: true,
              });
          } catch {
            unavailable.push({
              label: `${backend.id} transcripts`,
              category: "transcripts",
              owner: "app",
              reason: "backend-roots-unavailable",
            });
          }
        }
        return { stores, unavailable };
      },
    });
    disposal.own("storage", () => storage.close());
    const storageGuidance = createStorageGuidance(db, storageHistory, storage, storageNotices);
    const storageSampling = createStorageSampling(
      db,
      storage,
      storageHistory,
      storageShared,
      storageNotices,
      activity.pushSender,
    );
    disposal.own("storage-sampling", () => storageSampling.close());
    app.route("/api", createStorageRoutes(storage, storageGuidance));
    const storageMaintenance = createStorageMaintenance(db, {
      writer,
      brainPath: config.brainPath,
      storage,
      brain,
      scratch: scratchPrune,
      inbox,
      boundary,
      authorized(id) {
        const principal = resolvePrincipal(db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
    });
    disposal.own("storage-maintenance", () => storageMaintenance.close());
    app.route("/api", createStorageMaintenanceRoutes(storageMaintenance));

    const storageRemoval = createStorageRemoval(db, {
      brainPath: config.brainPath,
      retainedRoot: journalRoot,
      boundary,
      journal,
      gate: hostExecution.gate()!,
      lock: host.workerLock,
      storage,
      protectedPaths: [
        ...storageStores.map((store) => store.path),
        ...(config.storage?.gitRoots ?? []),
      ]
        .filter((path) => isWithin(config.brainPath, path))
        .map((path) => (path === config.brainPath ? "." : path.slice(config.brainPath.length + 1))),
      authorized(id) {
        const principal = resolvePrincipal(db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
    });
    disposal.own("storage-removal", () => storageRemoval.close());
    app.route("/api", createStorageRemovalRoutes(storageRemoval));

    disposal.own("reverts", () => reverts.close());
    // Media review effects (#2781) capture in this same journal under the same
    // writer gate. Once attached, an effect a restart interrupted is compensated.
    const mediaGate = hostExecution.gate();
    if (mediaGate && brain.hygiene) {
      const hygieneCli = brain.hygiene.bind(brain);
      hygieneReview.attachMedia(
        createMediaEffects(db, {
          brainPath: config.brainPath,
          journal,
          gate: mediaGate,
          lock: host.workerLock,
          cli: (args) => hygieneCli(args),
          authorized(id) {
            const principal = resolvePrincipal(db, id);
            return (
              !!principal &&
              ["owner", "ambient"].includes(principal.kind) &&
              isUsablePrincipal(principal, Date.now())
            );
          },
        }),
      );
      await hygieneReview.recover();
    }
    app.route("/api", createTurnRevertRoutes(reverts));
    // Only where server_hello advertises it: elsewhere the route is absent,
    // which a client reads as a host too old to answer (#964).
    if (supportsSessionRecovery(host)) app.route("/api", createSessionRecoveryRoutes(host));
    app.route(
      "/api",
      createSessionSafetyRoutes(safetyHistory, (principal) => host.isPrincipalValid(principal)),
    );
    app.route(
      "/api",
      createNetworkGrantRoutes({
        db,
        governanceWrites: activity.governanceWrites,
        isPrincipalValid: (principal) => host.isPrincipalValid(principal),
        onGrantsChanged: (sessionId) => host.broadcastNetworkGrants(sessionId),
      }),
    );

    app.route("/api", createPolicyProposalRoutes(host));
    app.route(
      "/api",
      createAgentPolicyRoutes(host, () => activity.runtime.snapshot().workerHost?.limits ?? null),
    );
    app.route("/api", createDraftRoutes(drafts));
    // The markup layer's own bounded upload (#3975): too large for a socket frame.
    app.route("/api", createMarkupRoutes(host.coordinator));
    app.route(
      "/api",
      createAttachmentRoutes({
        brainRoot: config.brainPath,
        store: drafts,
        instanceId: attachmentInstanceId,
      }),
    );
    // Only where server_hello advertises attachmentReads (#3589).
    if (host.attachmentLimits) app.route("/api", createAttachmentReadRoutes(host));
    // Behind the guard by mount position, like /api/status: the activity
    // record leaks strictly more (session activity, errors, spend).
    app.route(
      "/api",
      createActivityRoutes({
        db,
        settingsWrites,
        store: activity.store,
        notifier: activity.notifier,
        actionNotices: activity.actionNotices,
      }),
    );
    app.route(
      "/api",
      createPushRoutes({ sender: activity.pushSender, notices: activity.actionNotices }),
    );
    app.route(
      "/api",
      createVoiceRoutes({ voice: config.voice, keyterms, speechProviders, db, settingsWrites }),
    );
    app.route(
      "/api",
      createVoicePersonaRoutes(livePersonas, {
        read: () => getLiveDefaultProvider(db),
        save: (revision, id) => settingsWrites.saveLiveDefaultProvider(revision, id),
        known: (id) => host.liveProviders.get(id) !== undefined,
        changed: () => host.conversations?.broadcastSettings(),
      }),
    );
    const transcriptions = createTranscriptionWrites(
      db,
      { brainPath: config.brainPath, authMode },
      writer,
    );
    app.route(
      "/api",
      createTranscriptionRoutes({ store: transcriptions, keyterms, speechProviders, db }),
    );
    app.route(
      "/api",
      createFilesRoutes({
        brainRoot: config.brainPath,
        log: observability.logger("files"),
        marks: { db, writer },
      }),
    );
    app.route("/api", createQueueRoutes(intake));
    app.route("/api", createScheduleRoutes(schedules));
    app.route("/api", createTrackRoutes(config.brainPath, drafts));
    app.route(
      "/api",
      createShareRoutes({
        brainRoot: config.brainPath,
        intake,
        allowedOrigins,
        trustProxy: auth.trustProxy,
        log: observability.logger("share"),
      }),
    );
    app.route("/api", createRenderRoutes(options.renderer, observability.logger("render"), brain));
    app.route("/api", createProviderRoutes({ registry }));
    app.route(
      "/api",
      createModelRoutes({
        registry,
        db,
        settingsWrites,
        pricing,
        log: observability.logger("models"),
      }),
    );
    // A backend excluded at boot never executes, including its auth and extension services (#3817).
    const piExcluded = () => unavailableBackends.some((failure) => failure.backendId === "pi");
    app.route("/api", createPiAuthRoutes({ agent: config.agent, excluded: piExcluded }));
    app.route("/api", createWebSearchRoutes({ agent: config.agent, excluded: piExcluded }));
    const trustSettings = createTrustSettings({
      root: config.brainPath,
      ownerRoot: ownerContinuity.root,
      db,
      writer,
      lock: workerLock,
      originEnforcement: true,
      github: createTrustGitHubIdentity({ root: config.brainPath, access: githubReferenceAccess }),
      authority: (id) => {
        if (authMode !== "password") return null;
        const p = resolvePrincipal(db, id);
        return p?.kind === "owner" &&
          ["password", "passkey"].includes(p.authMethod) &&
          isUsablePrincipal(p, Date.now())
          ? JSON.stringify([p.id, p.authMethod, p.credentialId, p.createdAt, p.expiresAt])
          : null;
      },
      observe: (id, publish) => journal.observeSettingsPolicy(id, publish),
    });
    disposal.own("trust-settings", () => trustSettings.close());
    ownerSafetyReviews.enableFutureRules(trustSettings);
    app.route(
      "/api",
      createOwnerSafetyReviewRoutes(
        ownerSafetyReviews,
        auth.trustProxy,
        new CombinedSafetyReviews(db, ownerSafetyReviews, trustSettings),
      ),
    );
    await trustSettings.snapshot();
    const attachmentLog = observability.logger("attachments");
    const attachmentsReady = reconcileAttachments(
      config.brainPath,
      drafts,
      attachmentInstanceId,
      attachmentLog,
    )
      .then(() => sweepAttachments(config.brainPath, drafts, attachmentLog))
      .catch((error) =>
        attachmentLog.emit({
          severityText: "ERROR",
          body: "attachment reconciliation failed; nothing was deleted",
          attributes: { error: error instanceof Error ? error.message : String(error) },
        }),
      );
    let attachmentSweepRun: Promise<unknown> = attachmentsReady;
    const attachmentSweep = setInterval(() => {
      attachmentSweepRun = attachmentSweepRun
        .then(() => sweepAttachments(config.brainPath, drafts, attachmentLog))
        .catch((error) =>
          attachmentLog.emit({
            severityText: "ERROR",
            body: "attachment sweep failed; nothing was deleted",
            attributes: { error: error instanceof Error ? error.message : String(error) },
          }),
        );
    }, ATTACHMENT_SWEEP_INTERVAL_MS);
    attachmentSweep.unref?.();
    const stopAttachmentSweep = async () => {
      clearInterval(attachmentSweep);
      await attachmentSweepRun;
    };
    disposal.own("attachment-sweep", stopAttachmentSweep);
    host.originTrust = trustSettings.live;
    host.safetyTrust = trustSettings.live;
    app.route(
      "/api",
      createTrustSettingsRoutes({ settings: trustSettings, trustProxy: auth.trustProxy }),
    );
    const apifyOwner = (id: string) => {
      const principal = resolvePrincipal(db, id);
      return (
        !!principal &&
        ["owner", "ambient"].includes(principal.kind) &&
        isUsablePrincipal(principal, Date.now())
      );
    };
    // Settings edits (#3163) go through the existing policy proposals, the only policy writer, in a user journal window.
    const apifyEdits = createApifyPolicyEdits({
      root: config.brainPath,
      proposals: policyProposals,
      journal,
      authorized: apifyOwner,
    });
    disposal.own("apify-edits", () => apifyEdits.close());
    app.route(
      "/api",
      createApifyRoutes({
        authority: apify,
        authorized: apifyOwner,
        brainPath: config.brainPath,
        edits: apifyEdits,
        actorApprovals: (principalId) => apifyHost.actorApprovals(principalId),
        revokeActor: (principalId, actor_id) => apifyHost.revokeActor(principalId, actor_id),
        spend: {
          ledgerPath: apifyLedgerFile,
          ledger: openApifyLedgerOnce,
          runs: apifyHost.runs,
          brain_id: apifyHost.brain_id,
        },
        reconcile: () => apifyHost.reconcile(),
      }),
    );
    app.route("/api", createToolPermissionRoutes({ db, settingsWrites, log: dbLog }));
    app.route("/api", createModuleRoutes(brain));
    app.route("/api", createGovernanceRoutes({ db }));
    app.route(
      "/api",
      createSkillRoutes({
        brainPath: config.brainPath,
        syncSkills: () => brain.skillsSync(),
        log: observability.logger("skills"),
      }),
    );
    app.route(
      "/api",
      createGraphRoutes({
        brainRoot: config.brainPath,
        log: observability.logger("graph"),
        queries: coreQueries,
      }),
    );

    app.route(
      "/api",
      createGeoRoutes({ config: config.coastline, log: observability.logger("geo") }),
    );

    // WebSocket endpoint. Browsers can't set headers on the WS handshake, so the
    // upgrade authenticates via the session cookie (or IP/proxy header) INSIDE
    // the handler — no header-modifying middleware may sit on a genuine upgrade.
    app.get("/ws", async (c, next) => {
      if (!isSameOriginRequest(c, allowedOrigins, auth.trustProxy)) {
        return c.json({ error: "Cross-origin WebSocket rejected" }, 403);
      }
      const principal = await isWsAuthorized(c, authMode, auth, db);
      if (!principal) {
        return c.json({ error: "Authentication required" }, 401);
      }
      c.set("principal", principal);
      if (!host.clients.hasCapacity()) {
        host.reportRefusedConnection();
        return c.text("WebSocket connection limit reached", 503);
      }
      if (!isWebSocketUpgradeAttempt(c.req.raw)) {
        return c.json({ error: "WebSocket upgrade required" }, 400);
      }
      return wsUpgrade(c, next);
    });

    // Static files: the deployment shell passes its built client explicitly.
    if (options.staticRoot) {
      const staticRoot = options.staticRoot;
      // Only a file that exists gets a policy; a build's hashed directory may
      // be cached for good, everything else is revalidated (#4815).
      app.use(
        "/*",
        serveStatic({
          root: staticRoot,
          precompressed: true,
          onFound: (_path, c) => {
            c.header(
              "Cache-Control",
              immutablePrefix !== undefined && c.req.path.startsWith(immutablePrefix)
                ? "public, max-age=31536000, immutable"
                : "no-cache",
            );
          },
        }),
      );

      // SPA fallback, served directly rather than through serveStatic({ path }).
      //
      // That helper resolves its path the same way it resolves `root` — against
      // the process working directory — so `join(staticRoot, "index.html")`
      // only lands correctly when `staticRoot` is itself cwd-relative. It is in
      // the shipped layout, which is why this went unnoticed; an embedder
      // passing an absolute directory, or a process that changed cwd, got a
      // fallback that silently 404ed every deep link. Reading the file
      // ourselves removes the ambiguity for both cases.
      const indexPath = join(staticRoot, "index.html");
      app.get("*", async (c) => {
        const file = Bun.file(indexPath);
        if (!(await file.exists())) return c.notFound();
        return new Response(file, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
        });
      });
    }

    const httpRequests = new Map<Promise<void>, () => void>();
    const fetch: Hono["fetch"] = (request, env, executionCtx) => {
      if (host.closing)
        return Response.json(
          { error: "Server shutting down" },
          {
            status: 503,
            headers: {
              "Cache-Control": "no-store",
              "X-Frame-Options": "DENY",
              "Content-Security-Policy": "frame-ancestors 'none'",
            },
          },
        );
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let cancelBody = (_reason: unknown) => {};
      let removeAbort = () => {};
      // Hono's JSON, multipart and bounded raw readers otherwise can wait on an
      // unfinished client body forever. Own the reader only when it is pulled;
      // shutdown errors its consumer immediately and does not await an arbitrary
      // producer's cancel promise. Normal bytes, metadata and route caps remain.
      if (request.body && !request.bodyUsed && !request.body.locked) {
        const original = request,
          body = request.body;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let ended = false;
        let interruptCancel!: () => void;
        const interrupted = new Promise<void>((resolve) => {
          interruptCancel = resolve;
        });
        const cancelSource = (reason: unknown) =>
          reader ? reader.cancel(reason) : body.cancel(reason);
        cancelBody = (reason) => {
          // A route may already be awaiting producer cancellation after its own
          // byte cap. Shutdown must release that wait as well as active reads.
          interruptCancel();
          if (ended) return;
          ended = true;
          controller.error(reason);
          void cancelSource(reason).catch(() => {});
        };
        const readable = new ReadableStream<Uint8Array>(
          {
            start(value) {
              controller = value;
            },
            async pull() {
              try {
                reader ??= body.getReader();
                const chunk = await reader.read();
                if (ended) return;
                if (chunk.done) {
                  ended = true;
                  controller.close();
                  reader.releaseLock();
                } else controller.enqueue(chunk.value);
              } catch (error) {
                cancelBody(error);
              }
            },
            cancel(reason) {
              if (!ended) {
                ended = true;
                return Promise.race([cancelSource(reason), interrupted]);
              }
            },
          },
          { highWaterMark: 0 },
        );
        request = new Request(original, { method: original.method, body: readable });
        const disconnected = () => cancelBody(original.signal.reason);
        original.signal.addEventListener("abort", disconnected, { once: true });
        removeAbort = () => original.signal.removeEventListener("abort", disconnected);
        if (original.signal.aborted) disconnected();
      }
      const complete = () => {
        removeAbort();
        httpRequests.delete(pending);
        finish();
      };
      httpRequests.set(pending, () =>
        cancelBody(new HTTPException(503, { message: "Server shutting down" })),
      );
      try {
        return Promise.resolve(app.fetch(request, env, executionCtx)).finally(complete);
      } catch (error) {
        complete();
        throw error;
      }
    };
    // In-flight bodies are cancelled at once; their handlers join after turn work is cancelled.
    disposal.own("request-bodies", () => {
      for (const cancelBody of httpRequests.values()) cancelBody();
    });
    disposal.own("requests", async () => {
      await Promise.allSettled([...httpRequests.keys()]);
    });
    let closing: Promise<void> | undefined;
    markAppPhase(db, "serving");
    return {
      fetch,
      websocket,
      config,
      authMode,
      db,
      wsHost: host,
      observability,
      isTurnActive: () => host.coordinator.isTurnActive(),
      cancelActiveTurns: () => host.coordinator.cancelAll("Server shutting down"),
      close: () =>
        (closing ??= guardSqliteCleanup(
          [writer, nativeLeases.writer],
          (async () => {
            const failures = await disposal.dispose();
            if (failures.length === 1) throw failures[0];
            if (failures.length)
              throw new AggregateError(
                failures,
                "Application shutdown retained failed cleanup outcomes.",
              );
          })(),
        )),
    };
  } catch (error) {
    const failures = await disposal.dispose();
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Application boot failed and retained failed cleanup outcomes.",
      );
    throw error;
  }
}
