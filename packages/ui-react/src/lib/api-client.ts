import {
  safetyFuturePreparedSchema,
  safetyFutureResultSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import type { SafetyFuturePrepare, SafetyFutureCommit } from "@schlessera/brain-ui-sdk/protocol";
import type { TrustSettingsRead, TrustOperation, TrustChange } from "./trust-settings.js";
import type {
  AgentPolicyRead,
  ApifyPolicyChange,
  ApifyPolicyProposalRead,
  ApifySettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import { POLICY_CHANGE_REVIEW_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import { apiBase } from "./backend.js";
import { readSyncResult } from "./sync-stream.js";
import { classifySessionRecoveryResponse } from "@schlessera/brain-ui-sdk/schemas";
import { safetyReviewResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { SafetyReviewBody } from "@schlessera/brain-ui-sdk/protocol";
import type {
  HygieneReviewRead,
  HygieneReviewCommand,
  HygienePreviewRequest,
  HygienePreviewResponse,
  HygieneWorktreeDetailsRead,
  SessionNetworkGrantsResponse,
  SessionRecoveryResult,
  WorkerHostStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  ContentRendererDeclaration,
  ConfiguredModule,
  ModuleSettingsSnapshot,
  ModuleSettingsMigrationPreview,
} from "@schlessera/brain-ui-sdk";

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: Array<{ path: string; message: string }> = [],
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

type Request = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The errors last thrown while reading the body of a 2xx answer (#5464).
 * Each is thrown on as it is; only its stage is remembered here, so a caller
 * can tell "answered, but the body could not be read" from "no answer", even
 * when both are a `TypeError`. A transport may hand one reason to more than
 * one failure, so the stage is the one it was last thrown from: a request
 * that rejects with it forgets it. A reason that is not an object has no
 * identity to remember, so a body that fails with one reads as no answer.
 */
const bodyFailures = new WeakSet<object>();

/** Whether `error` was last thrown while reading the body of a 2xx answer, by `requestJson` or a `BrainApi` call. */
export function isBodyFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && bodyFailures.has(error);
}

/**
 * The one failure mapping for a REST response: a non-2xx answer throws
 * `ApiRequestError` with its status, the parsed failure body and a message
 * taken from `error`, `reason` or `code`. Network failures pass through
 * unwrapped, so a caller can still tell "unreachable" apart. The headers sent
 * are exactly the ones given.
 */
async function requestResponse(
  request: Request,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let res: Response;
  try {
    res = await request(url, init);
  } catch (error) {
    // No answer: whatever body this reason broke off before, now it is the request's own failure.
    if (typeof error === "object" && error !== null) bodyFailures.delete(error);
    throw error;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiRequestError(
      body?.error || body?.reason || body?.code || `HTTP ${res.status}`,
      res.status,
      body?.errors ?? [],
      body,
    );
  }
  return res;
}

/** The 2xx body as JSON. A failure to read it is thrown unchanged and remembered as a body failure. */
async function readJson<T>(res: Response): Promise<T> {
  try {
    return await res.json();
  } catch (error) {
    if (typeof error === "object" && error !== null) bodyFailures.add(error);
    throw error;
  }
}

/** `requestResponse`, then the 2xx body as JSON. */
export async function requestJson<T>(
  request: Request,
  url: string,
  init?: RequestInit,
): Promise<T> {
  return readJson(await requestResponse(request, url, init));
}
import type {
  VoiceKeytermsResponse,
  VoiceTokenResponse,
  VoiceSessionResponse,
  VoiceSessionRequest,
  VoiceProvidersResponse,
  DictationSettings,
  VoiceLiveSettings,
  VoiceLiveSettingsUpdate,
  LivePersona,
  LivePersonaCreateRequest,
  LivePersonaListResponse,
  LivePersonaUpdateRequest,
  VoiceSettingsResponse,
  PronunciationOverride,
  ProviderInfo,
  UnavailableProfileInfo,
  PasskeySummary,
  BillingMode,
  ModelCatalogResponse,
  ThinkingLevel,
  ActivityRunSummary,
  ActivitySpanOrigin,
  ActivityRunDetail,
  ActivityRollups,
  ActivityDigest,
  ActivityIntent,
  ActivityRuntimeStats,
  ActionDigestState,
} from "@schlessera/brain-ui-sdk/protocol";

// Activity REST types live in the SDK protocol (shared with the server);
// re-exported here so existing importers keep working.
export type {
  ActivityRunSummary,
  ActivityRunDetail,
  ActivityRunRollup,
  ActivityAggregate,
  ActivityRollups,
  ActivityDigest,
  ActivityIntent,
  ActivityRuntimeStats,
  ActionDigestEntry,
  ActionDigestSummary,
  ActionDigestState,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

/**
 * `brain stats --json`, passed through by `GET /api/brain/stats` — the corpus
 * half of /stats (`docs/integration-contract.md`, "brain stats --json").
 * Restated rather than imported: this package may not depend on the CLI's.
 * A figure that could not be measured is `null`, never `0`.
 */
export interface CorpusStats {
  /** Verdicts computed by core from recorded observations, never classified here. */
  trends?: CorpusStatsTrends;
  documents: number;
  byType: Record<string, number>;
  byStatus: Record<string, number>;
  byRelevance: Record<string, number>;
  tags: number;
  links: number;
  brokenLinks: number;
  chunks: number;
  /** Stored vectors; `0` with no vector table, `null` when one could not be counted. */
  embeddings: number | null;
  health: {
    brokenLinkRate: number | null;
    /** `null` when the brain neither embeds nor holds vectors, has no eligible chunks, or the count failed. */
    embeddingCoverage: number | null;
    stale: number;
    orphans: number;
    untagged: number;
    thresholds: { coverageFloor: number; brokenLinkCeiling: number };
  };
  size: {
    corpus: { bytes: number; files: number } | null;
    db: {
      bytes: number | null;
      tables: Record<string, number>;
      vectorSlots: { live: number | null; allocated: number | null };
    };
    freeBytes: number | null;
  };
}

/**
 * `brain stats --history --json`, passed through by
 * `GET /api/brain/stats/history` (additive in 0.40.0): the daily snapshots,
 * oldest first, one array per field, so `dates[i]` names `documents[i]`. A
 * slot is `null` where that snapshot has no figure, never `0`. Only the
 * fields the PWA draws are typed; the rest pass through.
 */
export interface CorpusStatsHistory {
  trends?: CorpusStatsTrends;
  dates: string[];
  documents: (number | null)[];
  health: {
    brokenLinkRate: (number | null)[];
    embeddingCoverage: (number | null)[];
    stale: (number | null)[];
    orphans: (number | null)[];
    untagged: (number | null)[];
  };
}

/** Mirrors the additive core trend contract; the UI has no dependency on core. */
export interface CorpusStatsTrends {
  evaluatedAt: string;
  verdicts: CorpusStatsTrend[];
}
export interface CorpusStatsTrend {
  metric: "embeddingCoverage" | "brokenLinks" | "orphans";
  state: "warning" | "measured-no-warning" | "insufficient" | "stale" | "incomparable";
  baseline: CorpusTrendWindow;
  recent: CorpusTrendWindow;
  latestAt: string | null;
  change: number | null;
  countChange: number | null;
  relativeChange: number | null;
  rule: {
    minimumSamples: number;
    maximumAgeHours: number;
    minimumChange: number;
    minimumCountChange: number | null;
    minimumRelativeChange: number | null;
    currentThreshold: number | null;
  };
  message: string;
}
export interface CorpusTrendWindow {
  start: string;
  end: string;
  dates: string[];
  samples: number;
  median: number | null;
  countMedian: number | null;
  versions: string[];
}

/**
 * One hit from `brain search`. `snippet` carries the CLI's FTS highlight
 * markers (`>>>term<<<`) — render it through `renderSnippet()` in the search
 * panel rather than printing it raw.
 */
/** `GET /api/geo/coastline`: `[lon, lat]` polylines by tier, plus closed land rings. */
export interface CoastlineGeometry {
  coastline: [number, number][][];
  roads: [number, number][][];
  streets: [number, number][][];
  land: [number, number][][];
  detail: "coast" | "roads" | "streets";
  partial: boolean;
  toleranceM: number;
  attribution: string;
}

export interface BrainSearchHit {
  path: string;
  title: string;
  type: string;
  relevance: string;
  score: number;
  snippet: string;
}

export interface BrainSearchResponse {
  results: BrainSearchHit[];
  /** Degraded-mode notices, e.g. vector search unavailable so results are FTS-only. */
  warnings: string[];
}

/**
 * Pricing-table freshness (GET /api/models/pricing) — mirrors the server
 * pricing service's state. The route is additive: an older server 404s, and
 * callers treat the rejection as "no freshness signal, show nothing".
 */
export interface PricingState {
  enabled: boolean;
  /** When a refresh last succeeded (either source); null when none ever has. */
  fetchedAt: number | null;
  /** The current table is older than the TTL (or was never fetched). */
  stale: boolean;
  /** What the table is served from: remote data (cache included) or the bundled snapshot. */
  source: "remote" | "snapshot";
  /** Last refresh failure, if the current table is served despite one. */
  error?: string;
}

/** Backend id + capability flags the client renders behavior from. */
export interface BackendInfo {
  id: string;
  /** Current intrinsic state allowance; absent is unknown, not zero. */
  stateRoomAllowance?: { bytes: number; observedAt: number };
  capabilities: {
    concurrentSessions: boolean;
    followUp: boolean;
    [key: string]: boolean;
  };
}

/** One active browser/device or delegated agent credential. */
export interface PrincipalSummary {
  id: string;
  kind: "owner" | "agent" | "ambient" | "system";
  auth_method: "password" | "passkey" | "delegated" | "ambient";
  label: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number | null;
  is_own: boolean;
}

/** The response to minting an agent. `cookie` is intentionally returned once. */
export interface MintedAgent {
  id: string;
  label: string;
  expiresAt: number;
  cookie: string;
}

/** Auth status of one configured pi provider (mirror of the server view). */
export interface PiAuthProviderStatus {
  providerId: string;
  /** Human label for the credential, e.g. "OpenAI (ChatGPT Plus/Pro)". */
  name: string;
  configured: boolean;
  source?: string;
  /** Whether this provider can be signed in through the UI. */
  oauth: boolean;
}

/** One OAuth device-code login flow (mirror of the server view). */
export interface PiLoginFlow {
  id: string;
  providerId: string;
  status: "pending" | "success" | "error" | "cancelled";
  userCode?: string;
  verificationUri?: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
  error?: string;
  startedAt: number;
}

/** One managed skill row (mirror of the server view). */
export interface SkillEntry {
  name: string;
  description: string;
  /** "builtin" = shipped by brain-kit/modules (read-only); "custom" = the user's. */
  source: "builtin" | "custom";
  enabled: boolean;
  warning?: string;
}

/** One skill with its SKILL.md content. */
export interface SkillDetail extends SkillEntry {
  content: string;
  extraFiles: string[];
}

/** Per-skill result of an archive/GitHub install. */
export interface SkillInstallOutcome {
  name: string;
  status: "installed" | "replaced" | "skipped";
  reason?: string;
  files?: number;
}

/** One toggleable web-search provider (mirror of the server view). */
export interface WebSearchProvider {
  id: string;
  label: string;
  /** In the active chain. */
  enabled: boolean;
  /** Whether this provider accepts an API key. */
  hasKeyField: boolean;
  /** True when a key for it is stored server-side (values never travel). */
  keyConfigured: boolean;
  /** Its key comes from the environment instead — not editable here. */
  keyFromEnv: boolean;
  /** The stored key is a credential command, which the host never runs (#3686). */
  keyIsCommand?: boolean;
  /** True when the provider works without any credential. */
  keyless: boolean;
  /** Qualitative cost note, e.g. "Free tier, rate-limited". */
  costNote: string;
  /** What the provider is good at. */
  blurb: string;
}

/** Web-search configuration for the pi backend's web extension. */
export interface WebSearchConfig {
  /** False when the pi backend is not configured — hide the card. */
  configured: boolean;
  /** The enabled chain, cheapest first. Empty = the extension chooses. */
  order: string[];
  /**
   * Set when a single-provider selection in the config file is overriding the
   * chain (a pre-toggle config, or pi's own /curator command). Until it is
   * cleared, the chain below is not what actually runs.
   */
  overriddenBy: string | null;
  /**
   * Labels of the models these providers reach (the pi profiles). Claude
   * models use Anthropic's own built-in web search and ignore all of this.
   */
  appliesTo: string[];
  providers: WebSearchProvider[];
  /** What the host's web tools do not offer, whatever the config says (#3686). */
  unavailable?: Array<{ id: string; label: string; kind: "deferred" | "excluded" }>;
}

/**
 * A concrete REST client owned by one UI root. The getter is evaluated for
 * EVERY request: a root can be constructed before the shell supplies its
 * configuration without freezing the default URL. Multipart uploads use the
 * same getter and transport as JSON requests.
 */
export function createBrainApi(
  getBase: () => string,
  request: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  function fetchResponse(path: string, init?: RequestInit): Promise<Response> {
    return requestResponse(request, `${getBase()}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...init?.headers,
      },
    });
  }

  async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    return readJson(await fetchResponse(path, init));
  }

  async function safetyReview(
    body: SafetyReviewBody,
    requestId: string | null,
    signal: AbortSignal,
  ) {
    const path = `/sessions/${encodeURIComponent(body.session.sessionId)}/safety/reviews/${requestId === null ? "prepare" : `${encodeURIComponent(requestId)}/commit`}`;
    const res = await request(`${getBase()}${path}`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const value = await res.json(),
      parsed = safetyReviewResponseSchema.safeParse(value);
    if (!parsed.success)
      throw new ApiRequestError(
        typeof value?.reason === "string" ? value.reason : "Safety review unavailable",
        res.status,
      );
    return parsed.data;
  }

  return {
    safetyFutureStatus: async (
      body: {
        version: 1;
        session: import("@schlessera/brain-ui-sdk/protocol").SafetySessionKey;
        occurrenceId: string;
      },
      signal: AbortSignal,
    ) =>
      safetyFutureResultSchema
        .nullable()
        .parse(
          await fetchJson(
            `/sessions/${encodeURIComponent(body.session.sessionId)}/safety/reviews/future/status`,
            { method: "POST", body: JSON.stringify(body), signal },
          ),
        ),
    safetyFuturePrepare: async (body: SafetyFuturePrepare, signal: AbortSignal) =>
      safetyFuturePreparedSchema.parse(
        await fetchJson(
          `/sessions/${encodeURIComponent(body.session.sessionId)}/safety/reviews/future/prepare`,
          { method: "POST", body: JSON.stringify(body), signal },
        ),
      ),
    safetyFutureCommit: async (sessionId: string, body: SafetyFutureCommit, signal: AbortSignal) =>
      safetyFutureResultSchema.parse(
        await fetchJson(`/sessions/${encodeURIComponent(sessionId)}/safety/reviews/future/commit`, {
          method: "POST",
          body: JSON.stringify(body),
          signal,
        }),
      ),
    safetyPrepare: (body: SafetyReviewBody, signal: AbortSignal) =>
      safetyReview(body, null, signal),
    safetyCommit: (requestId: string, body: SafetyReviewBody, signal: AbortSignal) =>
      safetyReview(body, requestId, signal),
    turnJournal: (sessionId: string, turnId: string, signal?: AbortSignal) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").TurnJournalDetails>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal`,
        { signal },
      ),
    codeChangePreview: (
      sessionId: string,
      turnId: string,
      checkout: string,
      signal?: AbortSignal,
    ) =>
      fetchJson<{ inline: boolean; diff?: string; reason?: string }>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal/code/preview?checkout=${encodeURIComponent(checkout)}`,
        { signal },
      ),
    codeChangeRevert: (sessionId: string, turnId: string, checkout: string, id: string) =>
      fetchJson<{
        id: string;
        status: "restored" | "conflict" | "unknown" | "failed";
        expected?: string;
        currentPreview?: { inline: boolean; diff?: string; reason?: string };
        current?: { tree_after: string; paths: { path: string; kind: string }[] };
        error?: string;
      }>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal/code/revert`,
        { method: "POST", body: JSON.stringify({ checkout, id }) },
      ),
    codeChangeRevertStatus: (sessionId: string, turnId: string, id: string) =>
      fetchJson<{
        id: string;
        status: "restored" | "conflict" | "unknown" | "failed";
        expected?: string;
        currentPreview?: { inline: boolean; diff?: string; reason?: string };
        current?: { tree_after: string; paths: { path: string; kind: string }[] };
        error?: string;
      }>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal/code/revert/${encodeURIComponent(id)}`,
      ),
    turnJournalPreview: (
      sessionId: string,
      turnId: string,
      sequence: number,
      signal?: AbortSignal,
    ) =>
      fetchJson<{
        inline: boolean;
        before?: string;
        after?: string;
        reason?: string;
        beforeBytes?: number;
        afterBytes?: number;
      }>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/journal/${sequence}/preview`,
        { signal },
      ),
    trustSettings: (signal?: AbortSignal) =>
      fetchJson<TrustSettingsRead>("/trust-settings", { cache: "no-store", signal }),
    trustPrepare: (
      change: TrustChange,
      expectedTrustRevision: string,
      expectedPolicyHash: string | null,
      signal?: AbortSignal,
    ) =>
      fetchJson<TrustOperation>("/trust-settings/prepare", {
        method: "POST",
        body: JSON.stringify({ version: 1, change, expectedTrustRevision, expectedPolicyHash }),
        signal,
      }),
    trustCommit: (operation: TrustOperation, signal?: AbortSignal) =>
      fetchJson<TrustOperation>("/trust-settings/commit", {
        method: "POST",
        body: JSON.stringify({
          version: 1,
          requestId: operation.receipt.requestId,
          reviewId: operation.review.reviewId,
          reviewedBytesHash: operation.review.reviewedBytesHash,
        }),
        signal,
      }),
    trustReceipt: (requestId: string, signal?: AbortSignal) =>
      fetchJson<TrustOperation>(`/trust-settings/${encodeURIComponent(requestId)}`, {
        cache: "no-store",
        signal,
      }),
    agentPolicy: (signal?: AbortSignal) =>
      fetchJson<AgentPolicyRead>("/agent-policy", {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      }),
    policyProposal: async (
      turnId: string,
      requestId: string,
      sessionId: string | null,
      signal?: AbortSignal,
    ) =>
      POLICY_CHANGE_REVIEW_SCHEMA.parse(
        await fetchJson(
          `/policy-proposals/${encodeURIComponent(turnId)}/${encodeURIComponent(requestId)}${sessionId ? `?session=${encodeURIComponent(sessionId)}` : ""}`,
          { cache: "no-store", ...(signal ? { signal } : {}) },
        ),
      ),
    turnRevertPlan: (
      sessionId: string,
      turnId: string,
      action: "revert" | "restore" = "revert",
      signal?: AbortSignal,
    ) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").TurnRevertPlan>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/revert/plan?action=${action}`,
        { signal },
      ),
    turnRevertLatest: (sessionId: string, turnId: string, signal?: AbortSignal) =>
      fetchJson<{ receipt: import("@schlessera/brain-ui-sdk/protocol").TurnRevertReceipt | null }>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/revert`,
        { signal },
      ),
    turnRevert: (
      sessionId: string,
      turnId: string,
      request: import("@schlessera/brain-ui-sdk/protocol").TurnRevertRequest,
    ) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").TurnRevertReceipt>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/revert`,
        { method: "POST", body: JSON.stringify(request) },
      ),
    turnRevertReceipt: (
      sessionId: string,
      turnId: string,
      operationId: string,
      signal?: AbortSignal,
    ) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").TurnRevertReceipt>(
        `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/revert/${encodeURIComponent(operationId)}`,
        { signal },
      ),
    hygieneReview: () => fetchJson<HygieneReviewRead>("/hygiene/review"),
    hygieneCommand: (operation: HygieneReviewCommand["operation"]) =>
      fetchJson<HygieneReviewRead>("/hygiene/review", {
        method: "POST",
        body: JSON.stringify({ operation }),
      }),
    /**
     * Undo a confirmed media effect from its resolved card (#2782): the
     * response carries `mediaUndo`, the Undo's own receipt.
     */
    hygieneMediaUndo: (journalId: string) =>
      fetchJson<HygieneReviewRead>("/hygiene/review", {
        method: "POST",
        body: JSON.stringify({ operation: "undo-media", journalId }),
      }),
    /**
     * A preview's 200 body: the pending Action plus `requestId`, named
     * `refusals` and, for a media option, `media` (#2782). `signal` aborts only
     * this device's wait; the server aborts its own superseded scan.
     */
    hygienePreview: (request: HygienePreviewRequest, signal?: AbortSignal) =>
      fetchJson<HygienePreviewResponse>("/hygiene/review/preview", {
        method: "POST",
        body: JSON.stringify(request),
        ...(signal ? { signal } : {}),
      }),
    /** The owner-only recorded facts behind a private managed-worktree card (#2734); never cached. */
    hygieneDetails: (itemId: string) =>
      fetchJson<HygieneWorktreeDetailsRead>(
        `/hygiene/review/details/${encodeURIComponent(itemId)}`,
        { cache: "no-store" },
      ),

    health: () => fetchJson<{ status: string; uptime: number; timestamp: string }>("/health"),

    vpnCheck: () => fetchJson<{ vpn: boolean }>("/vpn-check"),

    status: () =>
      fetchJson<{
        /** Absent on an older server; metadata cannot load client code. */
        contentRenderers?: ContentRendererDeclaration[];
        /** Optional for servers predating software identity reporting. */
        software?: { release: string; sourceCommit: string };
        version?: string;
        healthy: boolean;
        uptime: number;
        cronJobs: Array<{
          name: string;
          lastRunAt: number | null;
          lastStatus: string | null;
        }>;
        activeSession: boolean;
        /** Only the worker host is typed here (#1632); see `SystemStatus.runtime`. */
        runtime?: { workerHost?: WorkerHostStatus };
      }>("/status", { cache: "no-store" }),

    /**
     * "Check again" (#1632): the server re-runs its worker host probe and
     * answers with what it recorded. A pass admits nothing; every turn still
     * runs its own probe.
     */
    checkWorkerHost: () => fetchJson<WorkerHostStatus>("/status/worker-host", { method: "POST" }),

    brainSearch: (
      q: string,
      opts?: {
        type?: string;
        tag?: string;
        limit?: number;
        mode?: "fts" | "vector" | "hybrid";
        signal?: AbortSignal;
      },
    ) =>
      // Built with encodeURIComponent rather than URLSearchParams: the latter
      // form-encodes spaces as "+", which not every query parser turns back into
      // a space. %20 is unambiguous.
      fetchJson<BrainSearchResponse>(
        `/brain/search?q=${encodeURIComponent(q)}` +
          (opts?.type ? `&type=${encodeURIComponent(opts.type)}` : "") +
          (opts?.tag ? `&tag=${encodeURIComponent(opts.tag)}` : "") +
          (opts?.limit ? `&limit=${opts.limit}` : "") +
          (opts?.mode ? `&mode=${opts.mode}` : ""),
        { signal: opts?.signal },
      ),

    brainBriefing: () => fetchJson<{ content: string }>("/brain/briefing"),

    /**
     * Map geometry for a view, `[west, south, east, north]` in degrees. The
     * server fetches once per place and caches forever; it answers 200 with
     * empty geometry on any failure, so a caller never has to draw an error
     * where a map should be. `attribution` is non-optional in the answer
     * because the geometry is OpenStreetMap's (ODbL).
     */
    geoCoastline: (
      bbox: [number, number, number, number],
      opts?: { width?: number; signal?: AbortSignal },
    ) =>
      fetchJson<CoastlineGeometry>(
        `/geo/coastline?bbox=${bbox.map((n) => n.toFixed(5)).join(",")}` +
          (opts?.width ? `&width=${Math.round(opts.width)}` : ""),
        { signal: opts?.signal },
      ),

    /**
     * One session's recovery envelope (#964, D52 §6), classified: never
     * throws. Call it only when `server_hello.capabilities.sessionRecovery`
     * is true; the result names why there is no envelope otherwise.
     */
    sessionRecovery: async (
      sessionId: string,
      opts?: { signal?: AbortSignal },
    ): Promise<SessionRecoveryResult> => {
      let res: Response;
      try {
        res = await request(`${getBase()}/sessions/${encodeURIComponent(sessionId)}/recovery`, {
          cache: "no-store",
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
      } catch {
        return { ok: false, reason: "host_unreachable" };
      }
      const body: unknown = await res.json().catch(() => undefined);
      return classifySessionRecoveryResponse(res.status, body);
    },

    brainStats: () => fetchJson<CorpusStats>("/brain/stats"),

    /** The corpus figures over time, for the /stats trends. An older server 404s. */
    brainStatsHistory: () => fetchJson<CorpusStatsHistory>("/brain/stats/history"),

    /** Complete SSE terminal result; a lost stream rejects without retrying the POST. */
    brainSync: async (): Promise<{ success: boolean; message: string }> => {
      let response: Response;
      try {
        response = await fetchResponse("/brain/sync", {
          method: "POST",
          headers: { Accept: "text/event-stream" },
        });
      } catch (cause) {
        if (cause instanceof ApiRequestError) throw cause;
        throw new Error("Sync result incomplete: request failed", { cause });
      }
      return readSyncResult(response);
    },

    brainAdd: (content: string, opts?: { type?: string; title?: string; tags?: string[] }) =>
      fetchJson<{ success: boolean; path?: string; indexed?: boolean; indexError?: string }>(
        "/brain/add",
        {
          method: "POST",
          body: JSON.stringify({ content, ...opts }),
        },
      ),

    brainIndex: () =>
      fetchJson<{ success: boolean }>("/brain/index", {
        method: "POST",
        body: "{}",
      }),

    sessions: (retainedAfter?: string) =>
      fetchJson<{
        unavailableBackends?: string[];
        retainedConversations?: { id: string; created_at: number }[];
        retainedAfter?: string;
        sessions: Array<{
          id: string;
          title: string | null;
          createdAt: number;
          lastActiveAt: number;
          totalCostUsd: number;
          numTurns: number;
          backendId?: string;
          historyOwnerId?: string;
          handoffFrom?: {
            sessionId: string;
            title: string | null;
            backendId?: string;
            afterTurns?: number;
          };
          /** The host's few-word pill label (#1004); trackers fall back to `title`. */
          label?: string;
        }>;
      }>(
        `/sessions?includeRetainedConversations=true${retainedAfter ? `&retainedAfter=${encodeURIComponent(retainedAfter)}` : ""}`,
      ),

    /** Whether a brain-relative path exists and what it is; for handoff references (#61). */
    fileResolve: (path: string) =>
      fetchJson<{ path: string; ancestors: string[]; exists: boolean; type?: "dir" | "file" }>(
        `/files/resolve?path=${encodeURIComponent(path)}`,
      ),

    /** Mint a dictation session for the active speech provider. */
    voiceSession: (signal?: AbortSignal, selection?: VoiceSessionRequest) =>
      fetchJson<VoiceSessionResponse>("/voice/session", {
        method: "POST",
        signal,
        ...(selection !== undefined ? { body: JSON.stringify(selection) } : {}),
      }),

    voiceProviders: () => fetchJson<VoiceProvidersResponse>("/voice/providers"),
    dictationSettings: () => fetchJson<DictationSettings>("/voice/dictation/settings"),
    saveDictationSettings: (settings: DictationSettings) =>
      fetchJson<DictationSettings>("/voice/dictation/settings", {
        method: "PUT",
        headers: { "If-Match": `"${settings.revision}"` },
        body: JSON.stringify({ defaultProvider: settings.defaultProvider, smart: settings.smart }),
      }),

    /** The saved default live-conversation service and its revision (#3616). Never opens a provider. */
    liveSettings: () => fetchJson<VoiceLiveSettings>("/settings/voice", { cache: "no-store" }),
    saveLiveSettings: (update: VoiceLiveSettingsUpdate) =>
      fetchJson<VoiceLiveSettings>("/settings/voice", {
        method: "PUT",
        body: JSON.stringify({
          defaultProvider: update.defaultProvider,
          revision: update.revision,
        }),
      }),
    /** Live-conversation personas (#3617): Standard first, then by name. Never instruction text. */
    livePersonas: () =>
      fetchJson<LivePersonaListResponse>("/voice/personas", { cache: "no-store" }),
    /** One persona with its plain-text instructions. */
    livePersona: (id: string) =>
      fetchJson<LivePersona>(`/voice/personas/${encodeURIComponent(id)}`, { cache: "no-store" }),
    createLivePersona: (request: LivePersonaCreateRequest) =>
      fetchJson<LivePersona>("/voice/personas", { method: "POST", body: JSON.stringify(request) }),
    /** 409 `PERSONA_CHANGED` when `baseRevision` is no longer the file's revision. */
    updateLivePersona: (id: string, request: LivePersonaUpdateRequest) =>
      fetchJson<LivePersona>(`/voice/personas/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(request),
      }),
    deleteLivePersona: async (id: string, baseRevision: string) => {
      await fetchResponse(
        `/voice/personas/${encodeURIComponent(id)}?baseRevision=${encodeURIComponent(baseRevision)}`,
        { method: "DELETE" },
      );
    },
    voiceSettings: () => fetchJson<VoiceSettingsResponse>("/settings/voice", { cache: "no-store" }),
    /** 409 `LIVE_PERSONA_CHANGED` when the selection's revision moved on. */
    saveLivePersonaSelection: (value: string, revision: number) =>
      fetchJson<VoiceSettingsResponse>("/settings/voice", {
        method: "PUT",
        body: JSON.stringify({ persona: { value, revision } }),
      }),

    /** @deprecated use voiceSession(); kept during client transition. */
    voiceToken: () => fetchJson<VoiceTokenResponse>("/voice/token", { method: "POST" }),

    voiceKeyterms: () => fetchJson<VoiceKeytermsResponse>("/voice/keyterms"),

    voiceOverrides: (signal?: AbortSignal) =>
      fetchJson<{ overrides: PronunciationOverride[] }>("/voice/overrides", {
        signal,
      }),

    providers: () =>
      fetchJson<{
        providers: ProviderInfo[];
        backends?: Record<string, BackendInfo>;
        /** Configured but not runnable now (#1044); never a valid providerId. */
        unavailable?: UnavailableProfileInfo[];
      }>("/providers"),

    /** Full model catalog for the settings screen — hidden entries included. */
    models: () => fetchJson<ModelCatalogResponse>("/models"),

    /** Replace the hidden set (full list, not a delta); returns the new catalog. */
    setHiddenModels: (hidden: string[]) =>
      fetchJson<ModelCatalogResponse>("/models/hidden", {
        method: "PUT",
        body: JSON.stringify({ hidden }),
      }),

    /** Replace the billing-override record (full record, not a delta); returns the new catalog. */
    setBillingOverrides: (billing: Record<string, BillingMode>) =>
      fetchJson<ModelCatalogResponse>("/models/billing", {
        method: "PUT",
        body: JSON.stringify({ billing }),
      }),

    /** Pricing-table freshness for the Activity staleness indicator (see `PricingState`). */
    pricingState: () => fetchJson<PricingState>("/models/pricing"),

    /** Auth status of configured pi providers; empty when pi is not in play. */
    piAuthProviders: () => fetchJson<{ providers: PiAuthProviderStatus[] }>("/pi-auth/providers"),

    /** Start an OAuth device-code login; resolves once the user code exists. */
    piAuthStart: (providerId: string) =>
      fetchJson<{ flow: PiLoginFlow }>("/pi-auth/login", {
        method: "POST",
        body: JSON.stringify({ providerId }),
      }),

    /** Poll one login flow. */
    piAuthFlow: (id: string) =>
      fetchJson<{ flow: PiLoginFlow }>(`/pi-auth/login/${encodeURIComponent(id)}`),

    /** Abort a pending login flow. */
    piAuthCancel: (id: string) =>
      fetchJson<{ ok: boolean }>(`/pi-auth/login/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),

    /** Remove the stored credential for a pi provider. */
    piAuthLogout: (providerId: string) =>
      fetchJson<{ ok: boolean }>("/pi-auth/logout", {
        method: "POST",
        body: JSON.stringify({ providerId }),
      }),

    /** Custom + built-in skills, as managed from Settings → Skills. */
    skillsList: () => fetchJson<{ skills: SkillEntry[] }>("/skills"),

    modulesList: () => fetchJson<{ enabled: ConfiguredModule[]; available: unknown[] }>("/modules"),
    moduleSettings: (name: string) =>
      fetchJson<ModuleSettingsSnapshot>(`/modules/${encodeURIComponent(name)}/settings`),
    moduleSettingsPreview: (name: string, values: Record<string, unknown>) =>
      fetchJson<ModuleSettingsSnapshot>(`/modules/${encodeURIComponent(name)}/settings/preview`, {
        method: "POST",
        body: JSON.stringify({ values }),
      }),
    moduleSettingsSave: (name: string, values: Record<string, unknown>, revision: string) =>
      fetchJson<ModuleSettingsSnapshot>(`/modules/${encodeURIComponent(name)}/settings`, {
        method: "PUT",
        headers: { "If-Match": revision },
        body: JSON.stringify({ values }),
      }),
    moduleMigrationPreview: (name: string) =>
      fetchJson<ModuleSettingsMigrationPreview>(
        `/modules/${encodeURIComponent(name)}/migration/preview`,
        { method: "POST", body: "{}" },
      ),
    moduleMigrationApply: (name: string, revision: string) =>
      fetchJson<ModuleSettingsSnapshot>(`/modules/${encodeURIComponent(name)}/migration`, {
        method: "POST",
        headers: { "If-Match": revision },
        body: "{}",
      }),
    moduleState: (name: string, state: "active" | "dormant") =>
      fetchJson<{
        module: string;
        state: "active" | "dormant";
        changed: boolean;
        context: { entered: string[]; left: string[] };
      }>(`/modules/${encodeURIComponent(name)}/state`, {
        method: "POST",
        body: JSON.stringify({ state }),
      }),
    moduleAction: (name: string, id: string) =>
      fetchJson<unknown>(`/modules/${encodeURIComponent(name)}/actions/${encodeURIComponent(id)}`, {
        method: "POST",
        body: "{}",
      }),

    /** One skill's SKILL.md and file list (builtins read-only). */
    skillGet: (name: string) => fetchJson<SkillDetail>(`/skills/${encodeURIComponent(name)}`),

    /** Create a custom skill; runs `brain skills sync` server-side. */
    skillCreate: (name: string, content: string) =>
      fetchJson<{ skill: SkillEntry; warning?: string }>("/skills", {
        method: "POST",
        body: JSON.stringify({ name, content }),
      }),

    /** Replace a custom skill's SKILL.md. */
    skillUpdate: (name: string, content: string) =>
      fetchJson<{ skill: SkillEntry; warning?: string }>(`/skills/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: JSON.stringify({ content }),
      }),

    /** Enable/disable a custom skill (applies to every backend at once). */
    skillSetEnabled: (name: string, enabled: boolean) =>
      fetchJson<{ skill: SkillEntry; warning?: string }>(
        `/skills/${encodeURIComponent(name)}/enabled`,
        { method: "POST", body: JSON.stringify({ enabled }) },
      ),

    /** Delete a custom skill permanently. */
    skillRemove: (name: string) =>
      fetchJson<{ ok: boolean; warning?: string }>(`/skills/${encodeURIComponent(name)}`, {
        method: "DELETE",
      }),

    /** Install skill(s) from an uploaded ZIP archive. */
    skillInstallZip: async (file: File, overwrite: boolean) => {
      const form = new FormData();
      form.append("file", file);
      form.append("overwrite", overwrite ? "true" : "false");
      // Raw fetch: the browser must set the multipart boundary itself.
      const res = await request(`${getBase()}/skills/install/zip`, {
        method: "POST",
        body: form,
      });
      const body = (await res.json().catch(() => null)) as {
        outcomes?: SkillInstallOutcome[];
        warning?: string;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      return body as { outcomes: SkillInstallOutcome[]; warning?: string };
    },

    /** Install skill(s) from a GitHub repository (owner/repo or URL). */
    skillInstallGitHub: (source: string, overwrite: boolean, ref?: string) =>
      fetchJson<{ outcomes: SkillInstallOutcome[]; warning?: string }>("/skills/install/github", {
        method: "POST",
        body: JSON.stringify({ source, overwrite, ...(ref ? { ref } : {}) }),
      }),

    /** Tools remembered as "always allow" (auto-approved without a card). */
    toolPermissions: () => fetchJson<{ tools: string[] }>("/tool-permissions"),

    /** Revoke one remembered tool grant; returns the updated list. */
    toolPermissionRevoke: (tool: string) =>
      fetchJson<{ tools: string[] }>(`/tool-permissions/${encodeURIComponent(tool)}`, {
        method: "DELETE",
      }),

    /**
     * Apify provider state, policy and spend (#3159, #3163): live human owners
     * only. `refresh` re-verifies the token and settles open runs now; a
     * session and turn add that turn's ledger scope.
     */
    apify: (
      options: { refresh?: boolean; session?: string; turn?: string; signal?: AbortSignal } = {},
    ) => {
      const query = new URLSearchParams();
      if (options.refresh) query.set("refresh", "1");
      if (options.session && options.turn) {
        query.set("session", options.session);
        query.set("turn", options.turn);
      }
      return fetchJson<ApifySettingsRead>(`/apify${query.size ? `?${query}` : ""}`, {
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
      }).then((read) => {
        // A server without the #3163 fields (or anything else) has no Apify section to show.
        const value = read as Partial<ApifySettingsRead> | null;
        if (
          !value ||
          typeof value.state !== "string" ||
          !value.policy ||
          typeof value.policy !== "object" ||
          !Array.isArray(value.policy.grants) ||
          !value.spend ||
          typeof value.spend !== "object" ||
          !Array.isArray(value.spend.unresolved)
        )
          throw new ApiRequestError("Apify settings are not available on this server.", 404);
        return read;
      });
    },
    /** Confirm the token's changed account (#3159). */
    apifyActorRevoke: (actor_id: string) =>
      fetchJson<{ revoked: boolean }>("/apify/actors/revoke", {
        method: "POST",
        body: JSON.stringify({ actor_id }),
      }),
    apifyConfirmAccount: (accountId: string) =>
      fetchJson<unknown>("/apify/account", {
        method: "POST",
        body: JSON.stringify({ account_id: accountId }),
      }),
    /** Propose one Apify setting through the existing policy-change review; writes nothing. */
    apifyPolicyPropose: (change: ApifyPolicyChange, baseHash: string | null) =>
      fetchJson<ApifyPolicyProposalRead>("/apify/policy", {
        method: "POST",
        body: JSON.stringify({ change, base_hash: baseHash }),
      }),
    /** The proposing owner's one answer to that exact review. A repeat only reads the recorded outcome. */
    apifyPolicyDecide: async (turnId: string, requestId: string, approve: boolean) =>
      POLICY_CHANGE_REVIEW_SCHEMA.parse(
        await fetchJson(
          `/apify/policy/${encodeURIComponent(turnId)}/${encodeURIComponent(requestId)}`,
          { method: "POST", body: JSON.stringify({ approve }) },
        ),
      ),

    /** Web-search provider config; `configured: false` when pi is not in play. */
    webSearchConfig: () => fetchJson<WebSearchConfig>("/web-search"),

    /**
     * Toggle providers and/or store API keys (null/"" clears a key), or clear a
     * single-provider override. Returns the updated config.
     */
    webSearchUpdate: (update: {
      enabled?: Record<string, boolean>;
      apiKeys?: Record<string, string | null>;
      clearOverride?: boolean;
    }) =>
      fetchJson<WebSearchConfig>("/web-search", {
        method: "PUT",
        body: JSON.stringify(update),
      }),

    /** Replace the reasoning-effort override record (full record, not a delta). */
    setThinkingOverrides: (thinking: Record<string, ThinkingLevel>) =>
      fetchJson<ModelCatalogResponse>("/models/thinking", {
        method: "PUT",
        body: JSON.stringify({ thinking }),
      }),

    /** Set the default model (a profile id, or null for auto); returns the new catalog. */
    setDefaultModel: (defaultId: string | null) =>
      fetchJson<ModelCatalogResponse>("/models/default", {
        method: "PUT",
        body: JSON.stringify({ defaultId }),
      }),

    /** Replace the custom OpenRouter model list (full list, not a delta). */
    setCustomModels: (models: string[]) =>
      fetchJson<ModelCatalogResponse>("/models/custom", {
        method: "PUT",
        body: JSON.stringify({ models }),
      }),

    /** Force a discovery refresh, bypassing the TTL. */
    refreshModels: () => fetchJson<ModelCatalogResponse>("/models/refresh", { method: "POST" }),

    /** Password-mode login. Resolves on success; throws the server error otherwise. */
    login: (password: string) =>
      fetchJson<{ ok: true }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ password }),
      }),

    logout: () => fetchJson<{ ok: true }>("/auth/logout", { method: "POST" }),

    principals: () => fetchJson<{ principals: PrincipalSummary[] }>("/auth/principals"),

    principalMint: (label: string, ttlDays: number) =>
      fetchJson<MintedAgent>("/auth/principals", {
        method: "POST",
        body: JSON.stringify({ label, ttlDays }),
      }),

    principalRevoke: (id: string) =>
      fetchJson<{ ok: true }>(`/auth/principals/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),

    /** Which login methods the server offers (public; drives the login screen). */
    authMethods: () => fetchJson<{ password: boolean; passkey: boolean }>("/auth/methods"),

    passkeyLoginOptions: () =>
      fetchJson<PublicKeyCredentialRequestOptionsJSON>("/auth/passkey/login-options", {
        method: "POST",
        body: "{}",
      }),

    passkeyLoginVerify: (response: AuthenticationResponseJSON) =>
      fetchJson<{ ok: true }>("/auth/passkey/login-verify", {
        method: "POST",
        body: JSON.stringify(response),
      }),

    passkeyRegisterOptions: () =>
      fetchJson<PublicKeyCredentialCreationOptionsJSON>("/auth/passkey/register-options", {
        method: "POST",
        body: "{}",
      }),

    passkeyRegisterVerify: (response: RegistrationResponseJSON, label?: string) =>
      fetchJson<{ ok: true; credential: PasskeySummary | null }>("/auth/passkey/register-verify", {
        method: "POST",
        body: JSON.stringify({ response, label }),
      }),

    passkeyList: () => fetchJson<{ credentials: PasskeySummary[] }>("/auth/passkey/list"),

    passkeyRename: (id: string, label: string) =>
      fetchJson<{ ok: true }>(`/auth/passkey/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ label }),
      }),

    passkeyDelete: (id: string) =>
      fetchJson<{ ok: true }>(`/auth/passkey/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),

    // --- Activity record (read side; live updates ride the WebSocket) ---

    activityRuns: (opts?: {
      origin?: ActivitySpanOrigin;
      job?: string;
      session?: string;
      status?: string;
      limit?: number;
      before?: number;
    }) =>
      fetchJson<{
        live: ActivityRunSummary[];
        history: ActivityRunSummary[];
        lifecycles?: import("@schlessera/brain-ui-sdk/protocol").ActivityTurnLifecycle[];
      }>(
        "/activity/runs?" +
          [
            // This client parses compute-origin runs (#3108), as its WebSocket hello declares.
            "activityCompute=1",
            opts?.origin && `origin=${opts.origin}`,
            opts?.job && `job=${encodeURIComponent(opts.job)}`,
            opts?.session && `session=${encodeURIComponent(opts.session)}`,
            opts?.status && `status=${encodeURIComponent(opts.status)}`,
            opts?.limit && `limit=${opts.limit}`,
            opts?.before && `before=${opts.before}`,
          ]
            .filter(Boolean)
            .join("&"),
      ),

    /**
     * One run's detail. Payload bodies (tool_input/tool_output events) are
     * excluded by default — the session-history fetch only needs span timings —
     * and opted into by the drill-in views via `includePayloads`.
     */
    activityRun: (runId: string, opts?: { includePayloads?: boolean }) =>
      fetchJson<ActivityRunDetail>(
        `/activity/runs/${encodeURIComponent(runId)}?activityCompute=1` +
          (opts?.includePayloads ? "&include=payloads" : ""),
      ),

    /** The runtime half of /stats; `days` is clamped to 1-90 server-side, default 30. */
    activityStats: (days?: number) =>
      fetchJson<ActivityRuntimeStats>(`/activity/stats${days ? `?days=${days}` : ""}`),

    activityRollups: (days?: number) =>
      fetchJson<ActivityRollups>(`/activity/rollups${days ? `?days=${days}` : ""}`),

    activityInbox: () => fetchJson<{ intents: ActivityIntent[] }>("/activity/inbox"),

    activityInboxAck: (id: number) =>
      fetchJson<{ ok: true }>(`/activity/inbox/${id}/ack`, { method: "POST" }),

    activityInboxAckAll: () =>
      fetchJson<{ acknowledged: number }>("/activity/inbox/ack-all", { method: "POST" }),

    /** `actions` is this client context's Actions/FYI contribution; older servers omit it. */
    activityDigest: (clientId?: string) =>
      fetchJson<{
        digest: ActivityDigest | null;
        dismissedAt: number;
        actions?: ActionDigestState;
      }>(`/activity/digest${clientId ? `?client=${encodeURIComponent(clientId)}` : ""}`),

    /**
     * Also dismisses this client context's Actions summaries through
     * `through` (the displayed summary's `generatedAt`) when `clientId` is given.
     */
    activityDigestDismiss: (clientId?: string, through?: number) => {
      const query = new URLSearchParams();
      if (clientId) query.set("client", clientId);
      if (through !== undefined) query.set("through", String(through));
      const suffix = query.toString() ? `?${query}` : "";
      return fetchJson<{ ok: true }>(`/activity/digest/dismiss${suffix}`, { method: "POST" });
    },

    pushPublicKey: () => fetchJson<{ publicKey: string }>("/push/public-key"),

    pushSubscribe: (subscription: unknown, label?: string, timeZone?: string) =>
      fetchJson<{ ok: true }>("/push/subscribe", {
        method: "POST",
        body: JSON.stringify({
          subscription,
          label,
          ...(timeZone !== undefined ? { timeZone } : {}),
        }),
      }),

    /** Refresh this client's reported zone and, when named, its own push endpoint's. */
    pushZone: (timeZone: string, endpoint?: string, clientId?: string) =>
      fetchJson<{ ok: true; timeZone: string | null }>("/push/zone", {
        method: "POST",
        body: JSON.stringify({
          timeZone,
          ...(endpoint !== undefined ? { endpoint } : {}),
          ...(clientId ? { clientId } : {}),
        }),
      }),

    pushUnsubscribe: (endpoint: string) =>
      fetchJson<{ removed: boolean }>("/push/unsubscribe", {
        method: "POST",
        body: JSON.stringify({ endpoint }),
      }),

    /** Active origin/session network grants for one chat session (#3595). */
    listNetworkGrants: (sessionId: string) =>
      fetchJson<SessionNetworkGrantsResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/network-grants`,
      ),

    /** Revoke one active network grant; affects later connections only (#3595). */
    revokeNetworkGrant: (sessionId: string, grantId: string) =>
      fetchJson<{ revoked: boolean; grantId: string }>(
        `/sessions/${encodeURIComponent(sessionId)}/network-grants/${encodeURIComponent(grantId)}`,
        { method: "DELETE" },
      ),

    /**
     * The live Google read grants of one owned chat (#4207, #5215). The answer is
     * not checked here: its one consumer checks whatever a root's api answers (#5394).
     */
    listGoogleReadGrants: (sessionId: string) =>
      fetchJson<{ grants: import("../stores/chat-state.js").GoogleReadGrantRow[] }>(
        `/sessions/${encodeURIComponent(sessionId)}/google/read-grants`,
        { cache: "no-store" },
      ),

    /**
     * One owned chat's recorded Gmail inverses, for the turn journal's Undo
     * (#4217). The answer is not checked here: its one consumer checks it.
     */
    listGoogleInverses: (sessionId: string, signal?: AbortSignal) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").GoogleUndoListing>(
        `/sessions/${encodeURIComponent(sessionId)}/google/inverses`,
        { cache: "no-store", signal },
      ),

    /**
     * Undo one recorded Gmail inverse of one owned chat (#4217). HTTP 200
     * whether it ran or was refused; the answer is not checked here.
     */
    undoGoogleInverse: (sessionId: string, inverseId: string) =>
      fetchJson<import("@schlessera/brain-ui-sdk/protocol").GoogleUndoResult>(
        `/sessions/${encodeURIComponent(sessionId)}/google/inverses/undo`,
        { method: "POST", cache: "no-store", body: JSON.stringify({ inverseId }) },
      ),

    /** End one Google read grant of one owned chat; `ended: false` means it had already lapsed (#4207, #5215). */
    endGoogleReadGrant: (sessionId: string, id: string) =>
      fetchJson<{ ended: boolean }>(
        `/sessions/${encodeURIComponent(sessionId)}/google/read-grants/end`,
        {
          method: "POST",
          body: JSON.stringify({ id }),
        },
      ),
  };
}

export type BrainApi = ReturnType<typeof createBrainApi>;

/** Default application client; configuration remains late-bound. */
export const api = createBrainApi(apiBase);
