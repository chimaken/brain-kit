/** Host-recorded facts for one turn; absent counts and prices are never zero. */
export interface TurnJournalSummary {
  /** Retained configuration-identification coverage; absent legacy data is not complete. */
  configurationCoverage?: "incomplete" | "complete" | "unknown";
  /**
   * The hash of the turn's untraced configuration-input set (#3257), present
   * only when that set is nonempty. Equal hashes are equal sets, so it compares
   * with `ConfigurationCoverageRead.hash` without fetching details.
   */
  configurationCoverageSet?: string;
  scope?: TurnScopeSummary;
  state: "recording" | "complete" | "partial" | "expired" | "unknown" | "unrecorded";
  /** Distinct observed paths of every kind, index and ignored entries included. */
  changedFiles: number | null;
  steeringFiles: number | null;
  /**
   * Distinct paths with a retained, reviewable change: content, steering,
   * policy or workspace. Metadata-only index, ignored and `other` entries are
   * excluded. A partial journal reports the paths observed so far. `null` or
   * absent (summaries recorded before this field) is unknown, never zero.
   */
  keptFiles?: number | null;
  costUsd: number | null;
  costIsEstimate: boolean | null;
  profile: "strict" | "governed" | null;
  actor: "interactive" | "voice" | "user" | null;
  kind?: "turn" | "revert";
  sourceTurnId?: string;
  model: string | null;
  policyHash: string | null;
  sharedAttribution: boolean;
  observedAt: number | null;
  /** List-price inference budget facts; effective costUsd above remains billing-aware. */
  budget?: import("./turn-budgets.js").TurnBudgetReceipt;
}

export interface JournalVersion {
  kind: "file" | "symlink" | "other";
  mode: number;
  bytes: number;
  hash?: string;
  target?: string;
  ignored: boolean;
  /**
   * Recorded by path, size and mode only, never by content: its bytes were not
   * retained and it cannot be read or restored. Set for the brain's disposable
   * index family (`.brain-index/`: the database, its sidecars and the
   * embeddings lock database), which `brain index --force` rebuilds from
   * Markdown. An intentional observation state, not a failed capture. Such a
   * version has no `hash` and no symlink `target`.
   */
  metadataOnly?: true;
  /**
   * Opaque host change stamp of a metadata-only version, so equal sizes still
   * show distinct changes. Not a content identity; absent on versions recorded
   * before 0.44.0.
   */
  stamp?: string;
}

export interface JournalObservationReference {
  turnId: string;
  sequence: number;
  side: "after";
}
export type TurnHistoryAction = "revert" | "restore" | "keep_version" | "keep_both";
export interface ConflictVersionSelection {
  path: string;
  version: JournalObservationReference;
  otherVersion?: JournalObservationReference;
  expected: JournalObservationReference;
}
export interface TurnRevertRequest {
  id: string;
  path?: string;
  action?: TurnHistoryAction;
  version?: JournalObservationReference;
  otherVersion?: JournalObservationReference;
  expected?: JournalObservationReference;
}

export interface TurnJournalChange {
  sequence: number;
  path: string;
  /**
   * `claude_memory` identifies external persisted notes; their path is a logical `claude-memory://<note.md>` identity, never a host pathname.
   * `reference_worktree` identifies a managed reference worktree edit; its path is a logical `reference-worktree://<worktree id>/<path>` identity.
   */
  scope: string;
  class: "content" | "steering" | "policy";
  actor: "agent" | "user";
  before: JournalVersion | null;
  after: JournalVersion | null;
  overlappingTurnIds: string[];
  /** Effective restriction at this observation; unknown coverage may have no source event. Historical attribution is unchanged. */
  tainted?: true;
  taintSourceEventId?: number;
  /** At least two distinct retained after-versions observed in one shared window. */
  conflict?: { versions: JournalObservationReference[]; latest: JournalObservationReference };
}

/** An admission receipt, not a claim that the external action completed. */
export interface JournalOutwardAction {
  google?: { callId: string; operation: string; effect: "irreversible" };
  id: number;
  at: number;
  tool: string;
  /** `compute_run` (additive, #3108): an approved or refused external compute job start. */
  action:
    | "git_push"
    | "gh_write"
    | "mcp_tool"
    | "http_write"
    | "outward_host_connect"
    | "compute_run"
    | "google_write";
  target: string | null;
  decision: "policy_allowed" | "approved" | "declined" | "refused";
  historyRewrite: boolean;
  /** Restoring local files cannot undo an external action. */
  revertible: false;
}

/** A reversible Google admission, never evidence of external completion or available undo. */
export interface JournalGoogleAction {
  id: number;
  at: number;
  callId: string;
  tool: string;
  operation: string;
  effect: "reversible";
  target: string | null;
  tainted: boolean;
  decision: "allowed" | "approved" | "declined" | "refused";
  admission: "policy" | "remembered_approval" | "session_allowance" | null;
  revertible: false;
  undoAvailable: false;
}

/** One checkout's endpoint evidence, retained with its turn, never sent to a provider. */
export interface CodeChangeReceipt {
  checkout: string;
  state: "recording" | "complete" | "partial";
  head_before: { commit: string; ref: string | null };
  head_after: { commit: string; ref: string | null };
  tree_before: string;
  tree_after: string;
  paths: { path: string; kind: "added" | "deleted" | "modified"; untracked: boolean }[];
  bytes: number;
  untracked: number;
  ignore_changed: boolean;
}

export interface TurnJournalDetails {
  codeChanges?: CodeChangeReceipt[];
  turnId: string;
  sessionId: string;
  summary: TurnJournalSummary;
  changes: TurnJournalChange[];
  missing: { path: string; reason: string }[];
  googleActions?: JournalGoogleAction[];
  googleActionsTruncated?: boolean;
  outwardActions?: JournalOutwardAction[];
  /** The details endpoint bounds rows; retained governance records remain queryable. */
  outwardActionsTruncated?: boolean;
}

export interface TurnRevertPath {
  path: string;
  state: "eligible" | "excluded" | "restored" | "conflict" | "failed";
  reason: string | null;
  quarantined: boolean;
}
export interface TurnRevertPlan {
  turnId: string;
  action: "revert" | "restore";
  paths: TurnRevertPath[];
}
export interface TurnRevertReceipt {
  id: string;
  sourceTurnId: string;
  journalTurnId: string;
  state: "waiting" | "applying" | "complete" | "partial" | "failed" | "unknown";
  action: TurnHistoryAction;
  resolution?: ConflictVersionSelection;
  undoAvailable: boolean;
  paths: TurnRevertPath[];
  error: string | null;
}

/** Scope facts come from the host's frozen turn policy and shared journal observations. */
export type ScopeDimension =
  | "files_changed"
  | "minutes"
  | "tool_calls"
  | "turn_bytes"
  | "free_space_floor";
export interface ScopeCapReceipt {
  /** Unknown measurements use the numeric compatibility placeholder zero. */
  measurement?: "unknown";
  /** Separate live-index size cap; dimension keeps the existing byte-cap vocabulary. */
  result?: "index_capacity";
  eventId: string;
  dimension: ScopeDimension;
  count: number;
  cap: number;
  overshoot: number;
  newCap?: number;
  observedAt: number;
  frozen: boolean;
  state: "paused" | "continued" | "stopped" | "voice_stopped" | "ended_before_answer";
  submissionId?: string;
  reason?: string;
}
export interface TurnScopeSummary {
  /** Current generated index-family size, independently bounded without retaining versions. */
  indexBytes?: number | null;
  indexLimitBytes?: number;
  policySource: "policy" | "default";
  limits: Record<Exclude<ScopeDimension, "free_space_floor">, number>;
  hardTimeoutMs: number;
  calls: number;
  minutes: number;
  changedPaths: number | null;
  observedBytes: number | null;
  coverage: "observed_versions" | "partial";
  observedAt: number;
  receipts: ScopeCapReceipt[];
}

/**
 * The brain's current set of configuration inputs steering could not trace
 * (#3257): the set recorded by the most recent complete turn. `unknown` when
 * no complete turn has recorded one, which is not the same as an empty set.
 */
export type ConfigurationCoverageRead =
  | {
      state: "known";
      hash: string;
      paths: string[];
      count: number;
      turnId: string;
      observedAt: number;
    }
  | { state: "unknown" };
