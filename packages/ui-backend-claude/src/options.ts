import {
  getSessionMessages as sdkGetSessionMessages,
  listSessions as sdkListSessions,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  BackendVersionRequirements,
  ConfirmPatternSource,
  KeyedLock,
} from "@schlessera/brain-ui-sdk/server";

import { DEFAULT_PROFILES, type InferenceProfile } from "./profiles.js";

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

export interface ClaudeBackendOptions {
  /** Resolved host wrapper. Explicit {} disables wrapping; omission retains ambient compatibility. */
  exec?: import("@schlessera/brain-ui-sdk/server").ExecWrapperConfig;
  /** Host-only admission for short startup Git queries; absent standalone callers retain private defaults. */
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  /** Full SemVer minima, composed with the package's SDK range. Runtime checks precede prompt release on start and resume. */
  versionRequirements?: BackendVersionRequirements;
  /** Working directory for the agent — the brain repo the model operates on. */
  brainPath: string;
  /**
   * Path to the native `claude` executable. The Agent SDK can't always
   * auto-discover it; pass it explicitly when it isn't on PATH. Omitted =
   * let the SDK locate it.
   */
  claudeCodePath?: string;
  /**
   * Inference profiles this backend can run. Defaults to
   * {@link DEFAULT_PROFILES}.
   *
   * Pass a FUNCTION when the roster can change while the process runs (model
   * discovery, host-side settings). It is called on every `listProfiles()` and
   * every turn, so a newly discovered model is selectable without a restart —
   * an array is captured once and cannot grow.
   */
  profiles?: InferenceProfile[] | (() => InferenceProfile[]);
  /**
   * Reserved. The host owns turn timeouts via the StartTurnRequest signal (see
   * the startTurn contract), so this is accepted for forward-compatibility but
   * NOT enforced here.
   */
  defaultTimeoutMs?: number;
  /** Backend-wide tool allowlist; a profile's own `allowedTools` overrides it. */
  allowedTools?: string[];
  /**
   * Regex sources; a Bash command matching any of them raises a confirmation
   * card before it runs. Defaults to the shared confirm patterns. An EMPTY
   * array disables the confirmation entirely — which is a real choice, not a
   * misconfiguration, so it is honoured as given. A nonempty list with no valid
   * regex throws during construction; mixed lists report and skip invalid ones.
   *
   * Each entry is a bare regex source or `{ pattern, effect }`, where `effect`
   * says in words what a matching command does and becomes what the approval
   * card shows. A bare source still works; its card falls back to a generic
   * sentence.
   *
   * Configurable because "destructive" is deployment-specific: a published
   * package can ship `rm -rf`, but it cannot know which of YOUR commands are
   * the ones worth stopping on.
   */
  confirmBashPatterns?: readonly ConfirmPatternSource[];
  /**
   * Where this backend reports degradations. Absent, it falls back to
   * `console.warn` so a standalone consumer still sees them.
   */
  log?: BackendLogFn;
  /**
   * Optional override for the chat-surface brief retained once per session.
   * The default describes static UI/execution facts; current device, sandbox
   * and handler facts arrive only in owned new tail context. The first value
   * stays exact across resumed workers. Repo-specific instructions belong
   * in CLAUDE.md, which the SDK loads. An empty string omits this brief;
   * current host context still uses the new user message.
   */
  systemPromptAppend?: string;
  /**
   * Serializes contending tool executions across every session this backend
   * runs — per target file for path-declaring tools, repo-wide for git
   * staging/history commands, one shared key for the brain document tools
   * (see `lockKeyForTool`). Defaults to a fresh per-instance lock; inject a
   * shared one to coordinate with other writers of the same repo (or to
   * observe it in tests).
   */
  writeLock?: KeyedLock;
  /**
   * How long a tool call may WAIT for its lock before it is denied with a
   * retryable reason, in ms. Must stay comfortably under the CLI's hook
   * timeout (60s): a waiter that stalls past that is refused by the CLI
   * itself with "PreToolUse hook did not respond before its timeout" — a
   * message the model misreads as something being wrong with the call.
   * Default 30s. Zero or negative disables the bound (never advisable).
   */
  lockWaitMs?: number;
  /**
   * Worker runtime state (#1625). `allowanceBytes` is each worker's private
   * tmpfs, reserved in full against `budgetBytes` before it launches: 64 MiB
   * by default, a positive whole number of 4096-byte pages. `budgetBytes`
   * defaults to the allowance times three, the host's default session cap; a
   * host passes its own. Invalid values throw during construction. Only
   * trusted host configuration sets these, never brain content.
   */
  workerState?: { allowanceBytes?: number; budgetBytes?: number };
  /**
   * Worker turn temp (#1703): each worker's `/tmp`, which holds
   * `$BRAIN_WORKER_SCRATCH` and the per-turn XDG directories, is a private
   * tmpfs of `allowanceBytes`, reserved in full against `budgetBytes` together
   * with runtime state before it launches. 256 MiB by default, a positive
   * whole number of 4096-byte pages; `budgetBytes` defaults to the allowance
   * times three. Invalid values throw during construction. Only trusted host
   * configuration sets these, never brain content.
   */
  turnTemp?: { allowanceBytes?: number; budgetBytes?: number };
  /** @internal Test seam — inject the SDK `query` function. Defaults to the real one. */
  queryFn?: typeof query;
  /** @internal Test seam — inject the SDK `listSessions` reader. */
  listSessionsFn?: typeof sdkListSessions;
  /** @internal Test seam — inject the SDK `getSessionMessages` reader. */
  getSessionMessagesFn?: typeof sdkGetSessionMessages;
}

export function resolveClaudeProfiles(options: ClaudeBackendOptions): InferenceProfile[] {
  const source = options.profiles;
  const list = typeof source === "function" ? source() : source;
  return list && list.length > 0 ? list : DEFAULT_PROFILES;
}
