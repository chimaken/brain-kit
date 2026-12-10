import { piToolAvailabilityRefusal } from "./permission-gate.js";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { BackendBusyError } from "@schlessera/brain-ui-sdk/server";

import {
  INTERACTIVE_SESSION_CAPS,
  capsOf,
  type BackendLogFn,
  type PiSessionLike,
  type SessionEnv,
} from "./backend-options.js";
import type { SessionRuntime } from "./session-runtime.js";
import type { TurnContext } from "./turn-context.js";

/**
 * Max pi AgentSessions kept resident in memory. Beyond this, IDLE (not running)
 * sessions are disposed least-recently-used-first at the end of a turn; their
 * transcripts stay on disk and reopen on the next resume. Running sessions are
 * never evicted.
 */
const MAX_IN_MEMORY_SESSIONS = 5;
const BACKEND_ID = "pi";

/** One resident session: its pi runtime, its per-session tool plumbing, liveness. */
interface SessionEntry {
  /** One attempt, disposed at completion and never retained for resume/follow-up. */
  ephemeral?: boolean;
  session: PiSessionLike;
  turnContext: TurnContext;
  /** True while a turn targeting this session is in flight (per-session busy). */
  running: boolean;
}

export interface SessionPool {
  sessions: Map<string, SessionEntry>;
  acquire(req: StartTurnRequest): Promise<{ entry: SessionEntry; isNew: boolean }>;
  finish(entry: SessionEntry): void;
}

export function createSessionPool(
  runtime: SessionRuntime,
  retainSessions = true,
  log?: BackendLogFn,
): SessionPool {
  // Resident sessions, keyed by pi sessionId. Insertion order is the LRU order:
  // reused sessions are re-inserted at the tail, eviction drops the head.
  const sessions = new Map<string, SessionEntry>();

  /**
   * Resolve the session for this turn and claim it (entry.running = true). A
   * matching in-memory session is reused (and touched for LRU); an unknown
   * running session raises a per-session BackendBusyError; an unknown resume id
   * or bad profile raises BackendRequestError (both before anything is emitted).
   */
  async function acquire(req: StartTurnRequest): Promise<{ entry: SessionEntry; isNew: boolean }> {
    req.signal.throwIfAborted();
    const currentTurn: TurnContext = {
      bridge: req.bridge,
      signal: req.signal,
      posture: req.posture,
      autonomous: req.autonomous,
      enforceAllowedTools: req.enforceAllowedTools === true,
      noGrantSurface: req.noGrantSurface === true,
    };
    const available = (name: string) => piToolAvailabilityRefusal(currentTurn, name) === undefined;
    const env: SessionEnv = {
      startupTiming: req.startupTiming,
      workerSignal: req.signal,
      cleanupActivity: req.bridge.activity,
      sessionBudgetLimits: req.sessionBudgetLimits,
      budgetContext: req.budgetContext,
      ...(req.workerStartupView ? { workerStartupView: req.workerStartupView } : {}),
      ...(req.workerStarted ? { workerStarted: req.workerStarted } : {}),
      ...(req.toolExecution ? { toolExecution: req.toolExecution } : {}),
      ...(req.inferenceRelayOrigin && !req.autonomous
        ? { inferenceRelayOrigin: req.inferenceRelayOrigin }
        : {}),
      ...(req.workerSandbox ? { workerSandbox: req.workerSandbox } : {}),
      ...(req.workerProviderMasks ? { workerProviderMasks: req.workerProviderMasks } : {}),
      ...(req.workerDataTree ? { workerDataTree: req.workerDataTree } : {}),
      ...(req.workerLock ? { workerLock: req.workerLock } : {}),
      ...(req.autonomous ? { autonomous: req.autonomous } : {}),
      ...(req.client ? { client: req.client } : {}),
      // An autonomous roster never lists compute (#3108), Apify (#3162), attachment reads (#3154), the web tools (#3685), GitHub (#3797) or Gmail (#4207).
      caps: req.autonomous
        ? {
            ...capsOf(req.bridge),
            policyChange: false,
            turnTemp: false,
            compute: false,
            apify: false,
            attachments: false,
            web: false,
            github: false,
            google: false,
          }
        : { ...INTERACTIVE_SESSION_CAPS },
      currentSurface: req.autonomous
        ? undefined
        : {
            posture: req.posture ?? "default",
            noGrantSurface: req.noGrantSurface === true,
            inbox: {
              list: available("inbox_list"),
              get: available("inbox_get"),
              add: available("inbox_add"),
              resolveAction: available("resolve_action"),
              completeShare: available("complete_share"),
            },
          },
      currentCaps: req.autonomous
        ? undefined
        : {
            askUser: available("ask_user"),
            askUserList: available("ask_user_list"),
            askUserRank: available("ask_user_rank"),
            askUserForm: available("ask_user_form"),
            location: available("get_current_location"),
            activity: available("query_activity"),
            inbox: available("inbox_list"),
            mask: available("request_image_mask"),
            markup: available("request_image_markup"),
            policyChange: available("propose_policy_change"),
            turnTemp: true,
            reference: available("reference_source"),
            compute: available("brain_compute_run"),
            apify: available("brain_apify_discover"),
            attachments: available("read_attachment"),
            web: available("web_search"),
            github: available("brain_github_issue_read"),
            google: available("brain_google_gmail_search"),
          },
      ...(req.turnBudgetMs ? { turnBudgetMs: req.turnBudgetMs } : {}),
    };
    if (req.sessionId) {
      const existing = sessions.get(req.sessionId);
      if (existing) {
        if (existing.running) throw new BackendBusyError(BACKEND_ID, req.sessionId);
        existing.running = true;
        touch(req.sessionId);
        return { entry: existing, isNew: false };
      }
      // Not resident — reopen the transcript from disk.
      const opened = await runtime.openSession(req.sessionId, env);
      if (req.signal.aborted) await cancelAcquiredSession(opened.session, req.signal);
      // A concurrent turn for the same id may have registered it while we opened.
      const raced = sessions.get(req.sessionId);
      if (raced) {
        // Decide busy or reuse, and claim a reused entry, before any await (#3488).
        const busy = raced.running;
        if (!busy) {
          raced.running = true;
          touch(req.sessionId);
        }
        await releaseLosingSession(opened.session, req.sessionId);
        if (busy) throw new BackendBusyError(BACKEND_ID, req.sessionId);
        return { entry: raced, isNew: false };
      }
      const entry: SessionEntry = { ...opened, running: true };
      sessions.set(entry.session.sessionId, entry);
      return { entry, isNew: false };
    }

    const created = await runtime.newSession(req.profileId, env);
    if (req.signal.aborted) await cancelAcquiredSession(created.session, req.signal);
    if (req.autonomous)
      return { entry: { ...created, running: true, ephemeral: true }, isNew: true };
    const existing = sessions.get(created.session.sessionId);
    if (existing) {
      // The runtime handed back an id we already track. In production pi ids are
      // unique so this never fires; the injected fake reuses ids, and either way
      // we must not clobber a running turn — surface per-session busy and drop
      // the duplicate.
      disposeSession(created.session);
      if (existing.running) {
        throw new BackendBusyError(BACKEND_ID, created.session.sessionId);
      }
      existing.running = true;
      touch(created.session.sessionId);
      return { entry: existing, isNew: false };
    }
    const entry: SessionEntry = { ...created, running: true };
    sessions.set(entry.session.sessionId, entry);
    return { entry, isNew: true };
  }

  /** Move a reused session to the LRU tail so eviction favours colder sessions. */
  function touch(sessionId: string): void {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    sessions.set(sessionId, entry);
  }

  /** Dispose idle (not running) sessions, LRU-first, until back under the cap. */
  function evictIdle(): void {
    if (sessions.size <= MAX_IN_MEMORY_SESSIONS) return;
    for (const [id, entry] of sessions) {
      if (sessions.size <= MAX_IN_MEMORY_SESSIONS) break;
      if (entry.running) continue;
      disposeSession(entry.session);
      sessions.delete(id);
    }
  }

  /**
   * The losing duplicate still owns its worker until the shared inactive abort
   * confirms or refuses exit, turn-temp close and stdio release (#3488). A
   * refusal is reported and cannot replace the race's outcome; the worker's
   * abort stays retryable.
   */
  async function releaseLosingSession(session: PiSessionLike, sessionId: string): Promise<void> {
    try {
      await session.abort();
    } catch (error) {
      try {
        log?.(
          "warn",
          `Pi duplicate-resume worker cleanup was not confirmed after it lost the session race: ${String(error)}`,
          { sessionId },
        );
      } catch {
        /* Reporting cannot replace the race's outcome. */
      }
    } finally {
      disposeSession(session);
    }
  }

  return {
    sessions,
    acquire,
    finish(entry) {
      entry.running = false;
      if (entry.ephemeral) {
        disposeSession(entry.session);
        return;
      }
      if (!retainSessions) {
        sessions.delete(entry.session.sessionId);
        disposeSession(entry.session);
        return;
      }
      evictIdle();
    },
  };
}

/** A late acquisition still owns its worker until abort confirms or refuses cleanup. */
async function cancelAcquiredSession(session: PiSessionLike, signal: AbortSignal): Promise<void> {
  try {
    await session.abort();
  } finally {
    disposeSession(session);
    // Cleanup refusal cannot replace the host's accepted cancellation.
    signal.throwIfAborted();
  }
}

function disposeSession(session: PiSessionLike): void {
  try {
    session.dispose();
  } catch {
    // Best effort.
  }
}
