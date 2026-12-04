/**
 * Type declarations of the host runtime that the SDK's own types name
 * (#5256). The Linux worker sandbox, maintenance worker, egress proxy, relays
 * and native storage service ship in `@schlessera/brain-host-runtime`, which
 * builds on this SDK; the `@internal` and `@experimental` fields of public SDK
 * types (`BackendTurnRequest`, `BackendModuleContext`) still name these
 * shapes, so the declarations live here and the host runtime re-exports them
 * under their old names. Types only, apart from `WORKER_AREAS`, which
 * `WorkerAreaName` is derived from.
 */
import {
  BRAIN_SCRATCH_DIR,
  BRAIN_WORKSPACES_DIR,
} from "@schlessera/brain-common/internal/worker-areas";
import type { InferenceUsage } from "./inference-usage.js";

// From the host runtime's outward-policy module.

export interface WorkerOutwardRule {
  readonly command: string;
  readonly remotes: readonly string[];
  readonly index: number;
}

/** The first untrusted input the host recorded for the session (G6). */
export interface WorkerSessionTaint {
  readonly eventId: number;
  readonly source: string;
}

// From the host runtime's egress-operation module.

export interface EgressOperationTerminal {
  outcome: "completed" | "denied" | "failed" | "cancelled";
  reason?: string;
  dispatched: boolean;
}

// From the host runtime's egress-proxy module.

export type EgressFailureReason =
  | "budget"
  | "safety_changed"
  | "policy_denied"
  | "unavailable"
  | "cancelled";

export type EgressChargeFailure = { ok: false; reason: EgressFailureReason };

export type EgressChargeResult = { ok: true } | EgressChargeFailure;

export type InferenceTimingMark =
  | "admitMs"
  | "bodyMs"
  | "credentialMs"
  | "dispatchMs"
  | "headersMs"
  | "firstChunkMs";

/**
 * What a refused connection tells the tool that made it (#3430, #3431). curl,
 * git and `egress-connect` print the status line, so it carries the reason;
 * HTTP clients also get it as the body. `cause` uses `egress_denial`'s reason
 * words, plus `outward_not_approved`. No request content, header or credential
 * appears in either.
 */
export interface EgressRefusal {
  cause:
    | "denied_host"
    | "not_allowlisted"
    | "byte_cap"
    | "taint_allowlist"
    | "outward_not_approved"
    | "private_destination"
    | "destination_port"
    | "call_not_admitted"
    | "safety_changed"
    | "egress_unavailable"
    | "recording_gap";
  message: string;
}

// From the host runtime's worker-sandbox module.

/**
 * The real host home stays read-only; XDG variables name private directories in
 * turn temp. There is no per-turn home overlay: bubblewrap keeps an overlay's
 * writes on the host side, outside the worker's size-limited `/tmp` (#1703).
 */
export type WorkerHome = { mode: "xdg" };

/** One writable area: bound read-write, or named with why it is not. `missing`: the directory does not exist. */
export type WorkerMount =
  | { writable: true; path: string }
  | { writable: false; reason: string; missing?: true; readOnlyPath?: string };

/**
 * The named writable areas a worker may receive inside the read-only brain.
 * A caller chooses which ones a worker gets (`prepareWorkerSandbox`'s `areas`);
 * the launcher binds exactly the writable ones and the note describes them.
 */
export const WORKER_AREAS = {
  scratch: BRAIN_SCRATCH_DIR,
  workspaces: BRAIN_WORKSPACES_DIR,
} as const;

export type WorkerAreaName = keyof typeof WORKER_AREAS;

export interface WorkerArea {
  readonly name: WorkerAreaName;
  /** Repo-relative directory the area was resolved at; the note names the area by this path. */
  readonly rel: string;
  readonly mount: WorkerMount;
}

/**
 * What a provider-restricted turn cannot reach (#1668, G2). Each folder is an
 * empty read-only tmpfs, the brain's `.git` is hidden, and `.brain-index/` is
 * the host-prepared private directory: a filtered, writable index built from
 * the masked view, so it never held the masked documents.
 */
export interface WorkerProviderMasks {
  /**
   * Literal repo-relative provider folder roots the turn's recipient may not
   * see, masked when present in the worker's view. Empty when a proven
   * recipient is allowed every provider folder (#2695).
   */
  readonly folders: readonly string[];
  /**
   * Absolute host directory mounted over `.brain-index/`, with `.git` hidden.
   * Present exactly when `folders` is not empty: a turn allowed every provider
   * folder keeps the real index and its history. Read-only to the turn's
   * agent: the host keeps it current with the turn's own applications (#2846).
   */
  readonly index?: string;
  /**
   * When present, the only brain-relative paths of the view the worker sees,
   * each read-only; the rest of the brain is an empty tmpfs. The taxonomy
   * worker sees only the policy's protected paths, so no code a governed turn
   * can write decides which folders a type selector masks (#2699).
   */
  readonly visible?: readonly string[];
  /** @internal Only the host's own index builds write it. */
  readonly indexWritable?: boolean;
}

/**
 * A strict turn's data tree (#2848): host directories outside the brain,
 * mounted read-only at `WORKER_DATA_ROOT` with `index` over its
 * `.brain-index/`. Brain tools use it as their data root while configuration
 * keeps loading from the frozen startup view at the brain path.
 */
export interface WorkerDataTree {
  /** Absolute host directory: the startup documents and this turn's committed applications. */
  readonly root: string;
  /** Absolute host directory holding the turn's search index. */
  readonly index: string;
  /** @internal Only the host's index updater writes the index. */
  readonly indexWritable?: boolean;
  /** Present for a turn under provider rules: folders absent from `root`, each also masked there. */
  readonly masked?: readonly string[];
}

/** The proven inference recipient a turn's provider folders were judged against (#2695). */
export interface WorkerInferenceRecipient {
  /** The provider policy name, e.g. `anthropic`. */
  readonly name: string;
  /** The exact origin the name was proven from; the turn's relay reaches no other. */
  readonly origin: string;
}

export interface WorkerSandbox {
  /** Frozen host scope policy; absent for autonomous turns. */
  readonly scopePolicy?: {
    max_files_changed: number;
    max_minutes: number;
    max_tool_calls: number;
    max_bytes_written: number;
  };
  /** Frozen host command rules from this turn's admitted policy, absent for autonomous turns. */
  readonly commandPolicy?: WorkerCommandPolicy;
  /** @internal Concrete host-prepared turn transport; never selected by client/project input. */
  readonly egress?: WorkerEgress;
  /** @internal Advisory facts resolved by the admitting host, never a model grant. */
  readonly noteFacts?: WorkerNoteFacts;
  /** Canonical brain path the layout was resolved for. */
  readonly brain: string;
  /** Frozen at admission; changing a saved preference never changes this turn. */
  readonly codeChanges?: boolean;
  readonly restricted: boolean;
  /** Resolved filesystem profile. Omitted legacy layouts are strict. */
  readonly profile?: WorkerProfile;
  /** Why a requested governed turn had to use the stronger strict profile. */
  readonly fallbackReason?: string;
  /** Protected mounts and their ancestors, resolved before the start manifest. */
  readonly protection?: WorkerProtection;
  /** Frozen topology plan for host publication; does not grant access to provider-restricted data. */
  readonly retainedFolders?: readonly string[];
  /** @internal Host-prepared provider data masks for a turn under provider folder rules (#1668, #2695). */
  readonly providerMasks?: WorkerProviderMasks;
  /** @internal The proven recipient admission unmasked provider folders for; absent while none is proven (#2695). */
  readonly inferenceRecipient?: WorkerInferenceRecipient;
  /** @internal The turn's data tree, for every turn that does not run on the live brain (#2848). */
  readonly dataTree?: WorkerDataTree;
  /** Runtime paths to restore below the host masks, read-only. */
  readonly readPaths?: readonly string[];
  /** Host-private operational state, hidden in addition to the standard masks. */
  readonly maskPaths?: readonly string[];
  /** The areas resolved for this worker, in mount order. Empty in a restricted turn. */
  readonly areas: readonly WorkerArea[];
  /** Repo-relative scratch names unlinked because their file had a name outside scratch. */
  readonly scratchAliasesRemoved: readonly string[];
  /** Absent in a restricted turn, whose home is its runtime state. */
  readonly home?: WorkerHome;
  /**
   * @internal The turn's managed worktree generation (#2430): one root-owned
   * pool directory, bound whole at `WORKER_WORKTREE_ROOT`. The host moves a
   * granted worktree into it and parks it out again; the worker never names it.
   */
  readonly worktrees?: { readonly source: string };
  /**
   * @internal Shared reference source views (#2432): the pool's root-owned
   * view directories of the public domain and of this turn's principal,
   * bound whole and read-only under `WORKER_REFERENCE_ROOT`, so a refresh
   * appears on the worker's next lookup.
   */
  readonly references?: { readonly public?: string; readonly private?: string };
}

/**
 * The resolved worker profile: `strict` keeps the brain read-only, `governed`
 * makes it writable except its resolved protected paths, and `restricted` is
 * the autonomous envelope. The note describes the same resolved layout.
 */
export type WorkerProfile = "governed" | "strict" | "restricted";

export interface ProtectedWorkerPath {
  readonly rel: string;
  readonly reason: string;
  readonly mode: "read_only" | "mask_file" | "mask_directory" | "absent";
}

export interface WorkerProtection {
  readonly paths: readonly ProtectedWorkerPath[];
  readonly ancestors: readonly string[];
}

/**
 * One limit that applies to this worker: its resolved value and what hitting
 * it looks like. Each owner renders its own from the input that enforces it,
 * such as the worker-state allowance (#1625) and the resource limits (#1660);
 * the note states them as given and invents none.
 */
export interface WorkerNoteLimit {
  /** What is limited, such as "Runtime state". */
  readonly name: string;
  /** The resolved value, such as "64 MiB". */
  readonly value: string;
  /** What the agent sees when it hits the limit, and what to do instead. */
  readonly onHit: string;
}

/** Facts resolved outside the mount list that the note states with it. */
export interface WorkerNoteFacts {
  /** Historical qualification only; never mount or write authority. */
  readonly legacyWorkspaces?: WorkerMount;
  /** Actual successful host qualification, never a configured helper path alone. */
  readonly identity?: { readonly kind: "separate_uid"; readonly workerUid: number };
  readonly limits?: readonly WorkerNoteLimit[];
  /** Only actual host services and this admitted observation window supply these facts. */
  readonly history?: { readonly journal: boolean; readonly userRevert: boolean };
  readonly hardTimeoutMs?: number;
  /** Set only by a backend that actually routed this worker through its turn proxy. */
  readonly egress?: boolean;
  /**
   * The provider keys the worker keeps (#1666): its own unrelayed inference
   * credentials and any the operator admits, as `workerProviderCredentials`
   * reports for its launch. Names only. Absent or empty: it holds none.
   */
  readonly providerKeys?: readonly string[];
}

// From the host runtime's worker-state-limits module.

export interface WorkerStateLimits {
  /** Each worker's private runtime-state tmpfs, reserved in full before launch. */
  allowanceBytes: number;
  /** What all running workers' allowances may add up to. */
  budgetBytes: number;
}

// From the host runtime's maintenance-temp-budget module.

/** Internal trusted operational-state identity, never repository-selected. */
export interface MaintenanceTempDomain {
  statePath: string;
}

// From the host runtime's worker-startup-view module.

export interface WorkerStartupStorage {
  readonly root: string;
  retain(): void;
  release(): void | Promise<void>;
  readonly cleanupPid?: number;
}

export interface WorkerStartupView {
  readonly brain: string;
  readonly root: string;
  readonly storage: WorkerStartupStorage;
  /** Drop this reference. The final reference awaits native deletion; failures retain broker recovery intent. */
  cleanup(): void | Promise<void>;
}

// From the host runtime's maintenance-worker module.

/** Trusted helper configuration shared by hosted startup and short Git checks. */
export interface MaintenanceHost {
  /** @internal Fixed hosted scratch reader; acquires and releases its own native input lease. */
  scratchIgnoreQuery?(
    signal?: AbortSignal,
  ): Promise<Pick<MaintenanceResult, "exitCode" | "killed">>;
  /** @internal A host-prepared immutable input lease, acquired before a synchronous reader. */
  startupView?: WorkerStartupView;
  tempLimits?: WorkerStateLimits;
  tempDomain?: MaintenanceTempDomain;
  maskPaths?: readonly string[];
  /** @internal Additional exact masks for maintenance running as the server identity. */
  serverMaskPaths?: readonly string[];
  /** @internal How long an awaited scratch check waits for a busy budget; default `SCRATCH_ADMISSION_WAIT_MS` (#4079). */
  admissionWaitMs?: number;
}

export interface MaintenanceResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Killed for its deadline or an abort. */
  killed: boolean;
  /** The raw bytes each stream carried, counted before UTF-8 decoding (#5088). */
  stdoutBytes?: number;
  stderrBytes?: number;
}

// The handle a started egress proxy returns (`startEgressProxy`,
// `packages/host-runtime/src/server/egress-proxy.ts`), as the sandbox carries
// it; declared here so `WorkerSandbox` needs nothing from the host runtime.
/** One admitted egress operation: inference, a relayed CLI provider request or a managed acquisition. */
export interface EgressOperationHandle {
  observeUsage: (reported: InferenceUsage) => void;
  mark: (name: InferenceTimingMark) => void;
  charge: (count: number) => EgressChargeResult;
  signal: AbortSignal;
  outcome: () => "failed" | "cancelled" | "denied" | "completed" | undefined;
  refusal: () => EgressRefusal | undefined;
  reason: () => string | undefined;
  failure: () => EgressChargeFailure | undefined;
  admit: () => Promise<boolean>;
  prepare: () => EgressChargeResult;
  dispatch: (send: () => void) => EgressChargeResult;
  finish: (outcome: EgressOperationTerminal["outcome"], reason?: string) => void;
  pendingRecording?: (() => Generator<Promise<void>, void, any>) | undefined;
}

/** A started turn egress proxy. */
export interface WorkerEgress {
  dir: string;
  socketPath: string;
  stop: () => void;
  inferenceInFlight: () => boolean;
  settled(): Promise<void>;
  /** Fence only inputs whose host decision changed; unrelated traffic remains active. */
  invalidateInputs(): void;
  usedBytes: () => number;
  remainingBytes: () => number;
  /** The existing inference relay shares this turn's admission, counter and audit. */
  inference(method: string, target: URL, signal: AbortSignal): EgressOperationHandle;
  /**
   * The CLI provider relay's validated requests (#1673): egress to the
   * provider (G5), with the turn's deny/allow rules, byte ceiling and
   * connection record, sent by the host so the key stays there. Like the
   * inference relay, it neither taints the session nor is narrowed by its
   * taint (G6, #3246); only the relay's own validated routes reach this.
   */
  relayed(method: string, target: URL, signal: AbortSignal): EgressOperationHandle;
  /** Host-only fixed GitHub acquisition channel. No worker header can select it. */
  managedReference(target: URL, signal: AbortSignal): EgressOperationHandle;
}

/** The lifecycle controls of a launched worker that a turn's parent holds (`LaunchedWorker`). */
export interface WorkerLifecycleControl {
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
  /**
   * The same signal without blocking the event loop: a separate-UID worker is
   * signalled through its broker's asynchronous request (#4894 round 5 F1).
   */
  killAsync?(signal?: NodeJS.Signals): Promise<void>;
  /** True means the existing worker control acknowledged the stop; void has no timing confirmation. */
  freeze(): boolean | void;
  /** True means the existing worker control acknowledged the resume; void has no timing confirmation. */
  resume(): boolean | void;
}

// From the host runtime's command-policy module: the frozen host command rules a
// `WorkerSandbox` carries (#1661).
/** @experimental Backend toolkit (#5256); may change before 1.0. */
export interface WorkerCommandRule {
  readonly pattern: string;
  readonly reason?: string;
  /** Original position in the policy file, including skipped invalid entries. */
  readonly index: number;
}
/** @experimental Backend toolkit (#5256); may change before 1.0. */
export interface WorkerCommandPolicy {
  readonly outwardAllow?: readonly WorkerOutwardRule[];
  /**
   * @internal The session's first recorded untrusted input (G6), read live
   * from the host's governance record; null while the session is clean.
   */
  readonly taint?: () => WorkerSessionTaint | null;
  readonly hash: string | null;
  readonly deny: readonly WorkerCommandRule[];
  readonly confirm: readonly WorkerCommandRule[];
}
