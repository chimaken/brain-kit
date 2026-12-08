/**
 * @schlessera/brain-backend-pi — the OSS-default AgentBackend, built on the upstream
 * pi coding-agent SDK (@earendil-works/pi-coding-agent).
 *
 * pi's built-in read/bash/edit/write tools are disabled (`noTools: "builtin"`)
 * and replaced with a curated, brain-repo-scoped tool set (see tools.ts).
 * The installed session, resource loader and tools run inside an isolated
 * per-turn worker. A tool_call gate requests server-owned permission decisions;
 * curated writes and bridge effects are authorized again on the server.
 * Conversations are server-owned SessionManager JSONL trees; native events
 * cross bounded protocol pipes before being translated to wire frames.
 *
 * Auth/model credentials come from pi's own mechanisms (env vars / `pi` auth
 * storage under the agent dir) — this backend does not manage keys.
 */
import { join } from "path";
import {
  isPiSessionId,
  piRetiredDirectory,
  piSessionDirectory,
  removePiSession,
} from "./session-storage.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSessionRetirement } from "@schlessera/brain-host-runtime/internal";
import { projectConversationGuidance } from "@schlessera/brain-ui-sdk/server";
import { PI_PIPE_MAX_BYTES } from "./worker-protocol.js";
import type {
  AgentBackend,
  BackendCapabilities,
  ChatSession,
  FollowUpRequest,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/server";
import {
  BackendRequestError,
  compileConfirmPatterns,
  createKeyedLock,
} from "@schlessera/brain-ui-sdk/server";
import { DEFAULT_CONFIRM_BASH_PATTERNS } from "@schlessera/brain-ui-sdk/server";
import { assertPiSdks } from "./version-requirements.js";

import type { CreatePiBackendOptions } from "./backend-options.js";
import { createBrainAccess } from "./brain-access.js";
import { listPiSessions, getPiHistory } from "./history.js";
import { listPiProfiles } from "./profiles.js";
import { createSessionPool } from "./session-pool.js";
import { createSessionResources } from "./session-resources.js";
import { createSessionRuntime } from "./session-runtime.js";
import { DEFAULT_PI_ALLOWED_TOOLS, toolLockFromKeyed, toolLockFromWriteLock } from "./tools.js";
import { createPiTurnRunner, toImages } from "./turn-runner.js";
import { discoversPiExtensions } from "./extension-inspection.js";
import { piInferenceOrigin } from "./worker-session.js";

export const PI_BACKEND_ID = "pi";

// Re-exports preserve the package index surface.
export type {
  BackendLogFn,
  CreatePiBackendOptions,
  PiProfile,
  PiSessionFactory,
  PiSessionLike,
  SessionToolkit,
} from "./backend-options.js";

const CAPABILITIES: BackendCapabilities = {
  resume: true,
  permissions: true,
  thinking: true,
  attachments: true,
  askUser: true,
  costReporting: true,
  // Turns on different sessions run in parallel; mid-turn user messages are
  // injected into the running turn via followUp() (native pi queue-within-turn).
  concurrentSessions: true,
  followUp: true,
  historyRemoval: true,
};

export function createPiBackend(options: CreatePiBackendOptions): AgentBackend {
  options = {
    ...options,
    ...(options.exec !== undefined ? { exec: { ...options.exec } } : {}),
    ...(options.versionRequirements
      ? { versionRequirements: { ...options.versionRequirements } }
      : {}),
  };
  assertPiSdks(options.versionRequirements, "backend construction");
  const brainPath = options.brainPath;
  const sessionDir = options.sessionFactory
    ? (options.sessionDir ?? join(brainPath, ".brain-kit-ui", "sessions"))
    : piSessionDirectory(brainPath, options.sessionDir);
  const allowedTools: ReadonlySet<string> = new Set(
    options.allowedTools ?? DEFAULT_PI_ALLOWED_TOOLS,
  );
  const confirmPatterns = compileConfirmPatterns(
    options.confirmBashPatterns ?? DEFAULT_CONFIRM_BASH_PATTERNS,
    (source, message) =>
      options.log?.("error", "invalid confirm pattern; it will never match", {
        pattern: source,
        error: message,
      }),
  );
  const brain = createBrainAccess(brainPath);
  // Shared across all sessions: read paths are parallel-safe (per-call handles,
  // busy_timeout on the write path); mutations serialize per contention key
  // (git staging, brain-docs reindex, per-file writes) so independent work —
  // including parallel sibling tool calls in one assistant message — actually
  // runs in parallel. An injected legacy WriteLock opts back into whole-lock
  // serialization (a deployment sharing one mutex with another writer).
  const applicationLock = createKeyedLock();
  const lock = options.writeLock
    ? toolLockFromWriteLock(options.writeLock)
    : toolLockFromKeyed(applicationLock);
  const resources = createSessionResources({
    backend: options,
    brain,
    lock,
    allowedTools,
    confirmPatterns,
    // Curated tools by default (#3658): managed collection refuses every
    // loaded extension, so discovery is an explicit opt-in.
    loadExtensions: discoversPiExtensions(options),
  });
  const runtime = createSessionRuntime({ backend: options, sessionDir, resources });
  const pool = createSessionPool(runtime, Boolean(options.sessionFactory), options.log);
  // Explicit chat deletion (#3229): one durable fence for every native path.
  const retirement = createSessionRetirement({
    directory: () => piRetiredDirectory(sessionDir),
    validSessionId: isPiSessionId,
  });
  const startTurn = createPiTurnRunner(pool, options, retirement);

  return {
    id: PI_BACKEND_ID,
    conversationGuidance: projectConversationGuidance(
      options.systemPromptAppend ?? "",
      "configured systemPromptAppend",
    ),
    capabilities: {
      ...CAPABILITIES,
      autonomous: !options.sessionFactory,
      restrictedAutonomous: !options.sessionFactory,
    },
    ...(!options.sessionFactory ? { stateRoomAllowanceBytes: PI_PIPE_MAX_BYTES } : {}),
    listProfiles: () => listPiProfiles(options),
    // `listUnavailableProfiles` is deliberately omitted (#1044): pi lists every
    // configured profile and checks its credential when a session starts, so
    // it never leaves a configured profile out and has none to report.
    brainApplicationPolicy(req) {
      const allowed = new Set(req.autonomous?.allowedTools ?? [...allowedTools]);
      const names = {
        add: "brain_add",
        update: "brain_update",
        archive: "brain_archive",
        write: "write_file",
        edit: "edit_file",
        staged: "apply_staged_changes",
      };
      const autoAllowed = (Object.keys(names) as (keyof typeof names)[]).filter((op) =>
        allowed.has(names[op]),
      );
      return {
        autoAllowed,
        enforceAllowedTools: req.enforceAllowedTools,
        available:
          req.noGrantSurface || req.autonomous
            ? autoAllowed
            : (Object.keys(names) as (keyof typeof names)[]),
        lock: { withLock: (key, fn, admission) => lock.withKey(key, fn, admission) },
      };
    },
    // Only the worker path has a host inference relay to prove a recipient (#2695).
    ...(!options.sessionFactory
      ? {
          inferenceOrigin: async (req: { profileId?: string; sessionId?: string }) =>
            req.sessionId !== undefined && retirement.isRetired(req.sessionId)
              ? undefined
              : piInferenceOrigin(options, sessionDir, req),
        }
      : {}),
    startTurn,
    async followUp(req: FollowUpRequest): Promise<void> {
      // Follow-up only lands in a RUNNING turn; the host queues it as the
      // session's next turn otherwise.
      const entry = retirement.isRetired(req.sessionId)
        ? undefined
        : pool.sessions.get(req.sessionId);
      if (!entry || !entry.running) {
        throw new BackendRequestError(
          `No running turn for session ${req.sessionId} to deliver a follow-up to.`,
        );
      }
      const images = toImages(req);
      // Injected into the live turn: pi's "followUp" queues the message within
      // the turn (delivered after the current assistant step + tool calls),
      // whereas "steer" would interrupt. Frames keep flowing through the
      // running turn's subscription/emit — no new subscription here.
      await entry.session.prompt(req.prompt, {
        streamingBehavior: "followUp",
        ...(images.length > 0 ? { images } : {}),
      });
    },
    storageRoots() {
      return [{ kind: "transcripts", path: sessionDir }];
    },
    listSessions(): Promise<ChatSession[]> {
      return listPiSessions(brainPath, sessionDir, retirement);
    },
    getHistory(sessionId: string): Promise<SessionHistoryMessage[]> {
      return getPiHistory(brainPath, sessionId, sessionDir, retirement);
    },
    removeSessionHistory(req) {
      return retirement.remove(req, {
        // Every turn has drained: a resident session is idle, so its runtime copy goes too.
        release(id) {
          const entry = pool.sessions.get(id);
          if (entry) {
            pool.sessions.delete(id);
            try {
              entry.session.dispose();
            } catch {
              /* Best effort, as eviction. */
            }
          }
          runtime.forget?.(id);
        },
        remove: (id) => removePiSession(sessionDir, brainPath, id),
        // The installed SessionManager's own listing is the last word.
        stillListed: async (id) =>
          (await SessionManager.list(brainPath, sessionDir)).some((info) => info.id === id),
      });
    },
  };
}
