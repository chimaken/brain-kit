import {
  listArchivedSessions,
  removeClaudeSession,
  retiredDirectory,
  transcriptPaths,
} from "./transcript-archive.js";
import {
  getSessionMessages as sdkGetSessionMessages,
  listSessions as sdkListSessions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentBackend,
  BackendCapabilities,
  ChatSession,
  ProviderInfo,
  SessionHistoryMessage,
  UnavailableProfile,
} from "@schlessera/brain-ui-sdk/server";
import { compileConfirmPatterns, createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { DEFAULT_ALLOWED_TOOLS, VOICE_ALLOWED_TOOLS } from "./tool-policy.js";
import { DEFAULT_CONFIRM_BASH_PATTERNS } from "@schlessera/brain-ui-sdk/server";

import { createHistory } from "./history.js";
import type { BackendLogFn, ClaudeBackendOptions } from "./options.js";
import { resolveClaudeProfiles } from "./options.js";
import {
  createSessionRetirement,
  resolveTurnTempLimits,
  resolveWorkerStateLimits,
} from "@schlessera/brain-host-runtime/internal";
import { projectConversationGuidance } from "@schlessera/brain-ui-sdk/server";
import { isSessionId } from "./worker-state.js";
import { getProfile, listProfiles, listUnavailableProfiles } from "./profiles.js";
import { selectedInferenceUpstream, turnEnv } from "./sdk-options.js";
import { createClaudeTurnRunner } from "./turn-runner.js";
import { assertClaudeSdk, claudeRuntimeRequirements } from "./version-requirements.js";

const BACKEND_ID = "claude";

// Re-exported from their new homes so the package entry files keep
// forwarding these types from here after the factory split.
export type { BackendLogFn, ClaudeBackendOptions } from "./options.js";

/**
 * Build an AgentBackend backed by the Claude Agent SDK. The SDK owns session
 * persistence (native JSONL outside the brain), tool execution, and cost reporting;
 * this wrapper maps its streaming output onto the brain-kit wire protocol and
 * routes permission / ask-user / location round-trips through the host bridge.
 */
export function createClaudeBackend(options: ClaudeBackendOptions): AgentBackend {
  options = {
    ...options,
    ...(options.exec !== undefined ? { exec: { ...options.exec } } : {}),
    ...(options.versionRequirements
      ? { versionRequirements: { ...options.versionRequirements } }
      : {}),
    // One resolved allowance and budget for the backend's lifetime (#1625).
    workerState: resolveWorkerStateLimits({
      ...options.workerState,
      names: { allowance: "workerState.allowanceBytes", budget: "workerState.budgetBytes" },
    }),
    // And for its turn temp (#1703).
    turnTemp: resolveTurnTempLimits({
      ...options.turnTemp,
      names: { allowance: "turnTemp.allowanceBytes", budget: "turnTemp.budgetBytes" },
    }),
  };
  assertClaudeSdk(options.versionRequirements, "backend construction");
  claudeRuntimeRequirements(options.versionRequirements);
  // Resolved per call, not captured: a function source may return more profiles
  // later (discovery refresh). An empty roster falls back to the built-in.
  const resolveProfiles = () => resolveClaudeProfiles(options);
  // Compiled once per backend: the sources are configuration, not per-turn
  // input. `?? DEFAULT` rather than `|| DEFAULT` so an explicit empty array
  // disables confirmation instead of silently restoring the defaults.
  const confirmPatterns = compileConfirmPatterns(
    options.confirmBashPatterns ?? DEFAULT_CONFIRM_BASH_PATTERNS,
    (source, message) =>
      options.log
        ? options.log("warn", "ignoring unparseable confirmBashPatterns entry", {
            source,
            error: message,
          })
        : console.warn(
            `[claude-backend] ignoring unparseable confirmBashPatterns entry ${JSON.stringify(source)}: ${message}`,
          ),
  );
  // Explicit chat deletion (#3229): one durable fence for every native path.
  const retirement = createSessionRetirement({
    directory: () => retiredDirectory(options.brainPath),
    validSessionId: isSessionId,
  });
  const history = createHistory({
    brainPath: options.brainPath,
    retirement,
    listSessionsFn: options.listSessionsFn ?? sdkListSessions,
    getSessionMessagesFn: options.getSessionMessagesFn ?? sdkGetSessionMessages,
  });
  const log: BackendLogFn =
    options.log ??
    ((level, message, attrs) =>
      console[level === "debug" ? "log" : level](`[claude-backend] ${message}`, attrs ?? ""));
  const writeLock = options.writeLock ?? createKeyedLock();
  const { startTurn, followUp, forget } = createClaudeTurnRunner({
    retirement,
    backend: options,
    resolveProfiles,
    confirmPatterns,
    writeLock,
    lockWaitMs: options.lockWaitMs ?? 30_000,
    log,
  });

  const capabilities: BackendCapabilities = {
    autonomous: true,
    // Restricted turns run in the relay-only envelope (autonomous-envelope.ts).
    restrictedAutonomous: true,
    resume: true,
    permissions: true,
    thinking: true,
    attachments: true,
    askUser: true,
    costReporting: true,
    // Each turn is its own `query()` subprocess with per-turn closure state, so
    // turns on different sessions run in parallel; busy-ness is per session.
    concurrentSessions: true,
    // A message sent mid-turn joins the running turn: the turn's input stays
    // open, and Claude Code hands a queued message to the model beside the
    // next tool result, without interrupting the running step (#1003,
    // turn-input.ts).
    followUp: true,
    historyRemoval: true,
    // A fast session is checked against its upstream before start and its
    // runtime's own fast-mode state before prompt release (#4310).
    fastOutput: true,
  };

  return {
    id: BACKEND_ID,
    conversationGuidance: projectConversationGuidance(
      options.systemPromptAppend ?? "",
      "configured systemPromptAppend",
    ),
    capabilities,
    stateRoomAllowanceBytes: resolveWorkerStateLimits(options.workerState ?? {}).allowanceBytes,
    listProfiles(): ProviderInfo[] {
      return listProfiles(resolveProfiles());
    },
    listUnavailableProfiles(): UnavailableProfile[] {
      return listUnavailableProfiles(resolveProfiles());
    },
    brainApplicationPolicy(req) {
      const profile = resolveProfiles().find((p) => p.id === req.profileId) ?? resolveProfiles()[0];
      const allowed = new Set(
        req.autonomous?.allowedTools ??
          (req.posture === "voice" ? VOICE_ALLOWED_TOOLS : undefined) ??
          profile?.allowedTools ??
          options.allowedTools ??
          DEFAULT_ALLOWED_TOOLS,
      );
      const names = {
        add: ["mcp__brain-ui__brain_add", "mcp__brain__brain_add"],
        update: ["mcp__brain-ui__brain_update", "mcp__brain__brain_update"],
        archive: ["mcp__brain-ui__brain_archive", "mcp__brain__brain_archive"],
        write: ["mcp__brain-ui__write_file", "Write"],
        edit: ["mcp__brain-ui__edit_file", "Edit"],
        staged: ["mcp__brain-ui__apply_staged_changes"],
      };
      const autoAllowed = (Object.keys(names) as (keyof typeof names)[]).filter((op) =>
        names[op].some((n) => allowed.has(n)),
      );
      return {
        autoAllowed,
        enforceAllowedTools: req.enforceAllowedTools,
        available:
          req.noGrantSurface || req.autonomous
            ? autoAllowed
            : (Object.keys(names) as (keyof typeof names)[]),
        lock: writeLock,
      };
    },
    async inferenceOrigin(req) {
      // The same profile and route the turn runner selects (#2695).
      const profiles = resolveProfiles();
      const profile =
        req.profileId === undefined ? profiles[0] : getProfile(profiles, req.profileId);
      if (!profile) return undefined;
      try {
        return new URL(selectedInferenceUpstream(turnEnv(profile))).origin;
      } catch {
        return undefined;
      }
    },
    startTurn,
    followUp,
    storageRoots() {
      const paths = transcriptPaths(options.brainPath);
      return [
        { kind: "transcripts", path: paths.live },
        { kind: "archive", path: paths.archive },
      ];
    },
    listSessions(): Promise<ChatSession[]> {
      return history.listSessions();
    },
    getHistory(sessionId: string): Promise<SessionHistoryMessage[]> {
      return history.getHistory(sessionId);
    },
    removeSessionHistory(req) {
      return retirement.remove(req, {
        release: forget,
        remove: (id) => removeClaudeSession(id, { brainPath: options.brainPath }),
        // The installed SDK's own listing, archive included, is the last word.
        async stillListed(id) {
          const listSessionsFn = options.listSessionsFn ?? sdkListSessions;
          const live = await listSessionsFn({ dir: options.brainPath });
          return (
            live.some((session) => session.sessionId === id) ||
            listArchivedSessions({ brainPath: options.brainPath }).some(
              (session) => session.id === id,
            )
          );
        },
      });
    },
  };
}
