/** Connection-local ingestion state shared by every facade and host recovery. */
import type { Database } from "bun:sqlite";
import type { SessionTaint } from "./session-taint.js";
type PendingSafety = {
  id: string;
  occurrenceId: string | null;
  turnId: string | null;
  sessionId: string | null;
  source: SessionTaint["source"] | null;
  bytes: number;
};
/** One turn's tool names per tool-use ID, as its collector observed them
 * (#4513). `names`: the first name, or null once a second differed.
 * `reused`: those IDs (at most 8). `all`: it could not track every ID.
 * `closed`: its end began, so it observes nothing more. `ending`: that end
 * is committing. Display-only, memory-only. */
type ToolAttributionTracker = {
  names: Map<string, string | null>;
  reused: Set<string>;
  all: boolean;
  closed: boolean;
  ending?: boolean;
};
/** One partial-write fetch candidate settled atomically by `endSafetyCollection` (#4514). */
export type NonDeliveryCandidate = {
  operationId: string;
  occurrences: readonly string[];
};
/** Per-turn hook synchronization and partial-write non-delivery decision state (#4514, #4940). */
export type TurnNonDeliveryState = {
  pendingHooks: Set<Promise<void>>;
  ending?: boolean;
  finalize(timedOut: boolean): {
    candidates: NonDeliveryCandidate[];
    lost: boolean;
  };
};
/** First cause of a loss only this process holds, kept for the recovery audit. */
export interface SafetyLossCause {
  errorClass: string;
  message: string;
  site: string;
  turnId: string | null;
  at: number;
  count: number;
  /** A lost obligation's refusal among the retained losses, never replaced by a later one (#5091). */
  pinned?: { errorClass: string; message: string; at: number };
}
/** Serializable snapshot of connection-local ingestion state passed to the write worker during recovery (#5135). */
export interface SafetyLocalRecoveryState {
  failed: boolean;
  latchRevision: string | null;
  lostTurns: string[];
  unscopedLoss: boolean;
  lossCause: SafetyLossCause | null;
  pendingTurns: (string | null)[];
  inflight: number;
}
export interface SafetyRecoveryRunner {
  offloop: boolean;
  migrate(): Promise<boolean>;
  recover(
    options: { trigger?: "boot" | "automatic" | "owner"; actor?: string },
    localState: SafetyLocalRecoveryState,
  ): Promise<unknown>;
}
const queues = new WeakMap<
  Database,
  {
    generation: bigint;
    lossEpoch: number;
    brainLossEpoch: number;
    pending: Set<PendingSafety>;
    bytes: number;
    failed: boolean;
    inflight: number;

    /** The safety revision when this process latched in memory; null when unreadable. */
    latchRevision: string | null;
    lostTurns: Set<string>;
    lostTurnEpochs: Map<string, number>;
    unscopedLoss: boolean;
    listeners: Set<(sessionId?: string | null) => void>;
    recovery: {
      timer: ReturnType<typeof setTimeout> | null;
      attempt: number;
      inFlight: boolean;
      reschedule: boolean;
      run?: SafetyRecoveryRunner;
    };
    /** First cause of a loss only this process holds, kept for the recovery audit. */
    lossCause: SafetyLossCause | null;
    /** Each turn's tool-result records under way; its collection's end waits for them. */
    recording: Map<string, Set<Promise<void>>>;
    /** Each open turn's tool-name tracker (#4513); its end writes it once. */
    attribution: Map<string, ToolAttributionTracker>;
    /** Each open turn's active admission hooks and partial-write non-delivery finalizer (#4514, #4940). */
    nonDelivery: Map<string, TurnNonDeliveryState>;
  }
>();
export function safetyQueue(db: Database) {
  let queue = queues.get(db);
  if (!queue) {
    queue = {
      generation: 0n,
      lossEpoch: 0,
      brainLossEpoch: 0,
      pending: new Set(),
      bytes: 0,
      failed: false,
      inflight: 0,
      latchRevision: null,
      lostTurns: new Set(),
      lostTurnEpochs: new Map(),
      unscopedLoss: false,
      listeners: new Set(),
      recovery: { timer: null, attempt: 0, inFlight: false, reschedule: false },
      lossCause: null,
      recording: new Map(),
      attribution: new Map(),
      nonDelivery: new Map(),
    };
    queues.set(db, queue);
  }
  return queue;
}

/** Constant-size cache identity across local writes, FULL writers and local pending/loss overlays. */
export function safetyReadVersion(db: Database): string {
  const row = db
    .query("SELECT revision,total_changes() AS changes FROM safety_meta WHERE singleton=1")
    .get() as { revision: string; changes: number };
  const external = db.query("PRAGMA data_version").get() as { data_version: number };
  return JSON.stringify([
    row.revision,
    row.changes,
    external.data_version,
    db.inTransaction,
    safetyQueue(db).generation.toString(),
  ]);
}
export function notifySafetyChanged(db: Database, sessionId?: string | null): void {
  safetyQueue(db).generation++;
  for (const listener of [...safetyQueue(db).listeners]) {
    try {
      listener(sessionId);
    } catch {
      /* The synchronous dispatch read still fails closed. */
    }
  }
}

/** Bounded, fail-closed fallback while a durable failure notice is not yet
 * committed. A known turn restricts only its own chat. Unscoped/overflow loss,
 * or a notice that could not commit at all (`brainWide`), restricts the brain
 * until automatic recovery commits conservative gaps for every affected epoch. */
export function retainSafetyLoss(db: Database, turnId: string | null, brainWide = false): void {
  const queue = safetyQueue(db),
    was = queue.failed;
  const epoch = ++queue.lossEpoch;
  if (turnId === null || (!queue.lostTurns.has(turnId) && queue.lostTurns.size >= 4096)) {
    queue.unscopedLoss = true;
    queue.failed = true;
    queue.brainLossEpoch = epoch;
  } else {
    queue.lostTurns.add(turnId);
    queue.lostTurnEpochs.set(turnId, epoch);
  }
  if (brainWide) {
    queue.failed = true;
    queue.brainLossEpoch = epoch;
  }
  // Unreadable: recovery then treats every open producer as predating it.
  if (queue.failed && !was) {
    try {
      queue.latchRevision =
        (
          db.query("SELECT revision FROM safety_meta WHERE singleton=1").get() as {
            revision: string;
          } | null
        )?.revision ?? null;
    } catch {
      queue.latchRevision = null;
    }
  }
  let sessionId: string | undefined;
  if (!queue.failed && !queue.unscopedLoss && turnId !== null) {
    try {
      sessionId =
        (
          db.query("SELECT session_id FROM safety_collections WHERE turn_id=?").get(turnId) as {
            session_id: string | null;
          } | null
        )?.session_id ?? undefined;
    } catch {
      sessionId = undefined;
    }
  }
  notifySafetyChanged(db, sessionId);
}
