import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent, Model } from "@earendil-works/pi-ai";
import type {
  BackendBridge,
  BackendVersionRequirements,
  AutonomousTurnOptions,
  ClientEnvironment,
  ConfirmPatternSource,
  WriteLock,
} from "@schlessera/brain-ui-sdk/server";

import type { TurnContext } from "./turn-context.js";

/**
 * The slice of pi's AgentSession this backend drives — also the injection
 * surface for the cross-backend contract tests (no live model needed).
 */
export interface PiSessionLike {
  readonly reportsPromptPrefix?: boolean;
  /** Native assembly state; absent in older injected sessions means unknown coverage. */
  readonly systemPrompt?: string;
  readonly agent?: {
    state: { tools: ReadonlyArray<{ name: string; description: string; parameters: unknown }> };
  };

  /** Production worker's actual admitted resumed-state observation; absent in older doubles. */
  readonly stateRoom?: import("@schlessera/brain-ui-sdk/protocol").StateRoomObservation;
  readonly sessionId: string;
  /** Native effort surface; optional only for older injected test sessions. */
  readonly model?: Model<any>;
  readonly thinkingLevel?: ThinkingLevel;
  getAvailableThinkingLevels?(): ThinkingLevel[];
  setThinkingLevel?(level: ThinkingLevel, options?: { persist?: boolean }): void;
  subscribe(listener: (ev: AgentSessionEvent) => void): () => void;
  /**
   * `streamingBehavior` selects how a message sent WHILE the session is already
   * streaming is queued: "followUp" waits for the running turn to finish its
   * tool calls (queue-within-turn — used by followUp()), "steer" interrupts.
   * Omitted for the initial turn (the session is idle).
   */
  prompt(
    text: string,
    opts?: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" },
  ): Promise<unknown>;
  abort(): Promise<void>;
  getSessionStats(): { cost: number };
  dispose(): void;
}

/**
 * The per-session curated toolset and its mutable turn holder. Passed to the
 * @internal sessionFactory so injected fake sessions can exercise the real
 * per-session tool binding (the tools close over `turnContext`).
 */
export interface SessionToolkit {
  tools: ToolDefinition[];
  turnContext: TurnContext;
}

/**
 * @internal Test seam — replaces createAgentSession-based session acquisition.
 * The optional `toolkit` is the per-session curated toolset the real path wires
 * into createAgentSession; fakes may ignore it or use it to run the real tools.
 */
export interface PiSessionFactory {
  newSession(profileId?: string, toolkit?: SessionToolkit): Promise<PiSessionLike>;
  openSession(sessionId: string, toolkit?: SessionToolkit): Promise<PiSessionLike>;
}

/**
 * Minimal host-injected log seam. A callback rather than a logger object so
 * this package carries no telemetry dependency — the ui-server registry adapts
 * its own structured logger to this shape and passes it through.
 */
export type BackendLogFn = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  attrs?: Record<string, string | number | boolean>,
) => void;

export interface PiProfile {
  /** Opaque profile id surfaced to the client (travels the wire as providerId). */
  id: string;
  label: string;
  /** pi provider id, e.g. "anthropic", "openai", "google", "openrouter". */
  vendor?: string;
  /** pi model id within the vendor, e.g. "claude-sonnet-4-6". */
  model: string;
  /**
   * Reasoning default re-read on every turn, including resumed sessions.
   * Absent = pi's default ("medium"); a per-turn override does not replace it.
   */
  thinkingLevel?: ThinkingLevel;
}

export interface CreatePiBackendOptions {
  /** Resolved host wrapper. Explicit {} disables wrapping; omission retains ambient compatibility. */
  exec?: import("@schlessera/brain-ui-sdk/server").ExecWrapperConfig;
  /** Host-only admission for short startup Git queries; absent standalone callers retain private defaults. */
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  /** Full SemVer minimum for the primary SDK; composed with all three manifest constraints. Pi has no separate runtime identity. */
  versionRequirements?: BackendVersionRequirements;
  /** Absolute path to the brain repository (the agent's cwd). */
  brainPath: string;
  /** Default model when no profiles are configured: "vendor/modelId" or "modelId". */
  model?: string;
  /**
   * Selectable model/endpoint profiles. First is the default for new
   * sessions. A FUNCTION is re-read on every use, so the host can apply
   * runtime configuration (e.g. per-model thinking overrides from settings)
   * without rebuilding the backend.
   */
  profiles?: PiProfile[] | (() => PiProfile[]);
  /** Server-owned JSONL outside the brain and its ancestors (aliases refuse).
   * Default: ~/.local/state/brain-kit/pi/<SHA-256 of canonical brain path>/sessions.
   * Move existing transcripts here or configure an external directory to resume them.
   */
  sessionDir?: string;
  /**
   * Load pi extensions (installed pi packages and repo-local extensions).
   * Default FALSE (#3658): only the host's curated tools; installed extensions
   * stay installed and inactive. Skills and context files still load. TRUE
   * opts into discovery, but managed workers refuse any loaded extension or
   * extension loading error: the pinned SDK's extension message injection and
   * final dispatch paths are not qualified for safety collection. This
   * includes web, MCP and subagent extensions. The hosted module refuses such
   * a turn before admission instead (`gateUnsupportedConfiguration`).
   */
  loadExtensions?: boolean;
  /**
   * Optional override for the session-stable chat-surface brief. The first
   * value stays exact across fresh/resumed workers. Current device, sandbox
   * and handler facts use new tail context instead. An empty string omits
   * this brief; it does not suppress current host context.
   */
  systemPromptAppend?: string;
  /**
   * Worker turn temp (#1703): each worker's `/tmp`, which holds
   * `$BRAIN_WORKER_SCRATCH`, the per-turn XDG directories and the worker's
   * session state, is a private tmpfs of `allowanceBytes`, reserved in full
   * against `budgetBytes` before it launches. 256 MiB by default, a positive
   * whole number of 4096-byte pages; `budgetBytes` defaults to the allowance
   * times three. Only trusted host configuration sets these.
   */
  turnTemp?: { allowanceBytes?: number; budgetBytes?: number };
  /**
   * Regex sources; a bash command matching any of them raises a confirmation
   * card before it runs even though bash is auto-allowed. Defaults to the
   * shared DEFAULT_CONFIRM_BASH_PATTERNS. An EMPTY array disables the
   * confirmation entirely — honoured as given, like the Claude backend.
   * Entries are bare regex sources or `{ pattern, effect }`; the effect is
   * what the approval card shows. A nonempty list with no valid regex throws
   * during construction; mixed lists report and skip invalid entries.
   */
  confirmBashPatterns?: readonly ConfirmPatternSource[];
  /**
   * Tool names that run WITHOUT an approval card. Defaults to
   * DEFAULT_PI_ALLOWED_TOOLS (every curated tool except brain_archive, plus
   * the recommended web extension's tools). Any executed tool NOT in this
   * list — e.g. a third-party MCP tool through pi-mcp-adapter — raises an
   * approval card.
   */
  allowedTools?: readonly string[];
  /**
   * LEGACY whole-lock opt-in for authoritative server applications, shared
   * with another server writer. Absent, applications use contention keys.
   * Worker scratch is separate per turn and cannot mutate the brain.
   */
  writeLock?: WriteLock;
  /** Where this backend reports degradations. Absent means silence. */
  log?: BackendLogFn;
  /** @internal Test seam — inject session acquisition (contract tests). */
  sessionFactory?: PiSessionFactory;
}

/** Capability shape shared by the deployment roster and current-handler advisory facts. */
export interface SessionCaps {
  policyChange?: boolean;
  askUser: boolean;
  askUserList: boolean;
  askUserRank: boolean;
  askUserForm?: boolean;
  location: boolean;
  activity: boolean;
  inbox?: boolean;
  mask: boolean;
  /** The host's markup editor and application (#3975); optional for a caller's own caps. */
  markup?: boolean;
  /** The worker's turn temp is reachable through the `turn_temp` tool (#1703); not in an autonomous turn. */
  turnTemp?: boolean;
  /** Shared reference source and managed worktrees (#2432). */
  reference?: boolean;
  /** External compute on the host (#3108); never in an autonomous turn. */
  compute?: boolean;
  /** The fixed Apify operations (#3162); interactive sessions only. */
  apify?: boolean;
  /** On-demand reads of the conversation's composer originals (#3154); interactive sessions only. */
  attachments?: boolean;
  /** The host-owned web tools (#3685); ordinary interactive sessions only, never an autonomous turn. */
  web?: boolean;
  /** The host GitHub read tools (#3797); interactive sessions only, never an autonomous turn. */
  github?: boolean;
  /** The host Gmail tools (#4207); interactive sessions only, never an autonomous turn. */
  google?: boolean;
}

/** What one session's system prompt and toolset are conditioned on. */
export interface SessionEnv {
  /** Host-only startup observations, removed before worker serialization. */
  startupTiming?: import("@schlessera/brain-ui-sdk/server").StartTurnRequest["startupTiming"];
  /** Host-only cleanup diagnostics, captured before worker initialization. */
  cleanupActivity?: BackendBridge["activity"];
  /** Internal static limits and current actionable budget context. */
  sessionBudgetLimits?: string;
  budgetContext?: string;
  /** Trusted host acquisition cancellation; removed before worker serialization. */
  workerSignal?: AbortSignal;
  workerStartupView?: import("@schlessera/brain-host-runtime/internal").WorkerStartupView;
  workerStarted?: import("@schlessera/brain-ui-sdk/server").StartTurnRequest["workerStarted"];
  /** Host-only per-call execution evidence (#2834); never serialized into a worker. */
  toolExecution?: import("@schlessera/brain-ui-sdk/server").StartTurnRequest["toolExecution"];
  /** Host-only report of the origin the turn's inference relay forwards to (#5550); never serialized into a worker. */
  inferenceRelayOrigin?: import("@schlessera/brain-ui-sdk/server").StartTurnRequest["inferenceRelayOrigin"];
  workerSandbox?: import("@schlessera/brain-host-runtime/internal").WorkerSandbox;
  /** Host-admitted provider masks for the restricted envelope; never serialized into a worker. */
  workerProviderMasks?: import("@schlessera/brain-host-runtime/internal").WorkerProviderMasks;
  /** Host-prepared turn data tree for the restricted envelope (#2848); never serialized into a worker. */
  workerDataTree?: import("@schlessera/brain-host-runtime/internal").WorkerDataTree;
  workerLock?: import("@schlessera/brain-ui-sdk/server").KeyedLock;
  autonomous?: AutonomousTurnOptions;
  client?: ClientEnvironment;
  /** Deployment-owned advertised roster; never live handler authority. */
  caps: SessionCaps;
  /** Current handler availability, separate from the stable advertised roster. */
  currentCaps?: SessionCaps;
  /** Advisory current-turn posture; never tool authority. */
  currentSurface?: {
    posture: string;
    noGrantSurface: boolean;
    inbox?: {
      list: boolean;
      get: boolean;
      add: boolean;
      resolveAction: boolean;
      completeShare: boolean;
    };
  };
  turnBudgetMs?: number;
}

export function capsOf(bridge: BackendBridge): SessionCaps {
  return {
    policyChange: Boolean(bridge.proposePolicyChange),
    askUser: Boolean(bridge.askUser),
    askUserList: Boolean(bridge.askUserList),
    askUserRank: Boolean(bridge.askUserRank),
    askUserForm: Boolean(bridge.askUserForm),
    location: Boolean(bridge.getLocation),
    activity: Boolean(bridge.queryActivity),
    inbox: Boolean(bridge.inboxList),
    mask: Boolean(bridge.requestMask),
    markup: Boolean(bridge.requestImageMarkup),
    reference: Boolean(bridge.referenceAccess),
    compute: Boolean(bridge.compute),
    apify: Boolean(bridge.apify),
    attachments: Boolean(bridge.readAttachment),
    web: Boolean(bridge.webAccess),
    github: Boolean(bridge.github),
    google: Boolean(bridge.google),
  };
}

/** Deployment-owned tools exist even when this turn has no matching handler. */
export const INTERACTIVE_SESSION_CAPS: Readonly<SessionCaps> = Object.freeze({
  policyChange: true,
  askUser: true,
  askUserList: true,
  askUserRank: true,
  askUserForm: true,
  location: true,
  activity: true,
  inbox: true,
  mask: true,
  markup: true,
  turnTemp: true,
  reference: true,
  compute: true,
  apify: true,
  attachments: true,
  web: true,
  github: true,
  google: true,
});
