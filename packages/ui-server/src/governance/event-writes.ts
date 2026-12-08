/**
 * Governance event writes off the event loop (#2850). The hosted server's
 * app connection never commits a governance event itself: each one is
 * validated where it is raised, then committed on the `ui.db` write worker at
 * `synchronous=FULL`, in submission order with the journal's and Activity's
 * writes. An event the journal records inside its own transaction stays
 * there (`brain/journal-store.ts`).
 */
import {
  retainSafetyLoss,
  safetyQueue,
  notifySafetyChanged,
  type NonDeliveryCandidate,
  type SafetyLocalRecoveryState,
  type SafetyRecoveryRunner,
} from "./safety-queue.js";
import {
  prepareSafetyReview,
  commitSafetyReview,
  type SafetyReviewBody,
  type SafetyReviewer,
  type SafetyReviewReceipt,
} from "./safety-reviews.js";
import {
  beginSafetyCollection,
  acknowledgeSafety,
  endSafetyCollection,
  safetyProjection,
  safetyProjectionWithOverlay,
  safetyPendingInScope,
  safetyLostInScope,
  reserveSafetyWrite,
  releaseSafetyWrite,
  openSafetyObligation,
  dischargeSafetyObligation,
  ensureSafetyEventCollection,
  recordSafetyFailure,
  recoverSafetyRecording,
  migrateSafetyHistory,
  logSafetyRecording,
  safetyRecordingStatus,
  boundedCauseText,
  causeClass,
  isObligationLost,
  SafetyObligationLost,
  SafetyCapacityExhausted,
  SafetyRecordingUnavailable,
  SafetyUnavailable,
  type SafetyCapacityScope,
  type SafetyCollectionInput,
  type SafetyProjection,
  type SafetyFailureSite,
  type SafetyRecovery,
  type SafetyRecoveryTrigger,
  type SafetyRecordingStatus,
} from "./safety-store.js";
import type { Database } from "bun:sqlite";
import { assertLive, ChatRetiredError } from "../ws/chat-lifecycle.js";

import {
  appWritePhase,
  procedureCaller,
  readSnapshot,
  registerWireErrors,
  SqliteWriterClosed,
  type SqliteWriter,
} from "../db/write-worker.js";
import { replaySteeringEvents } from "../brain/journal-governance.js";
import {
  bindTurnEvents,
  governanceEventRow,
  insertGovernanceEvent,
  type GovernanceEventInput,
  type GovernanceEventRow,
} from "./events.js";
import { recordTurnRoadblocks, type RoadblockAttribution, type TurnTrace } from "./roadblocks.js";
import { sessionTaint, type SessionTaint } from "./session-taint.js";

export const url = import.meta.url;

/** Worker side: every procedure is one of the synchronous writers, run on the write connection. */
registerWireErrors({
  SafetyUnavailable: (error) => new SafetyUnavailable(error.message),
  SafetyCapacityExhausted: (error) =>
    new SafetyCapacityExhausted(
      error.message,
      (error.fields.scope as SafetyCapacityScope) ?? "brain",
    ),
  ChatRetiredError: () => new ChatRetiredError(),
});

export function setup(db: Database) {
  const retired = (turnId: string) =>
    !!db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(turnId);
  // Writes the failure at the narrowest scope that takes it and tells the app
  // side which one did, on the error itself: `chat`, `brain`, or `unrecorded`.
  const contain = (
    error: unknown,
    turnId: string | null,
    site: SafetyFailureSite,
    sessionId: string | null = null,
  ) => {
    let scope: string;
    try {
      scope = recordSafetyFailure(db, turnId, error, site, sessionId);
    } catch {
      scope = "unrecorded";
    }
    if (error instanceof Error)
      try {
        Object.defineProperty(error, "safetyScope", {
          value: scope,
          enumerable: true,
          configurable: true,
        });
      } catch {
        /* frozen: treated as unrecorded */
      }
  };
  return {
    safetyPrepareReview: (body: SafetyReviewBody, actor: SafetyReviewer) =>
      prepareSafetyReview(db, body, actor),
    safetyCommitReview: (
      id: string,
      body: SafetyReviewBody,
      actor: SafetyReviewer,
      pending: boolean,
      failed: boolean = false,
    ) => commitSafetyReview(db, id, body, actor, pending, failed),
    record: (row: GovernanceEventRow) => {
      try {
        return insertGovernanceEvent(db, row);
      } catch (error) {
        if (
          !(error instanceof ChatRetiredError) &&
          (row.kind === "taint" || row.kind === "taint_exposure")
        )
          contain(error, row.turnId, "record", row.sessionId);
        throw error;
      }
    },
    // A failed begin is before any delivery: it refuses that turn alone and
    // latches nothing (#3812). The app side names the retryable refusal.
    safetyBegin: (input: SafetyCollectionInput) => beginSafetyCollection(db, input),
    safetyReady: (turnId: string, backendId: string, version: number) =>
      acknowledgeSafety(db, turnId, backendId, version),
    safetyOblige: (turnId: string, id: string, toolUseId: string, tool: string) =>
      openSafetyObligation(db, turnId, id, toolUseId, tool),
    safetyDischarge: (turnId: string, id: string, neverDelivered?: readonly string[]) =>
      dischargeSafetyObligation(db, turnId, id, neverDelivered),
    safetyEnd: (
      turnId: string,
      loss = false,
      toolReuse: string | null = null,
      neverDelivered?: readonly NonDeliveryCandidate[],
    ) => {
      // Never seal an apparently complete epoch if its loss notice rolled
      // back. A failed retry leaves it open for restart classification.
      if (loss && !retired(turnId))
        recordSafetyFailure(
          db,
          turnId,
          new SafetyUnavailable("Safety evidence was lost before its collection ended"),
          "safetyEnd",
        );
      endSafetyCollection(
        db,
        turnId,
        toolReuse,
        loss || retired(turnId) ? undefined : neverDelivered,
      );
    },
    safetyFail: (
      turnId: string | null,
      cause?: { name: string; message: string; stack?: string; obligationLost?: boolean },
    ) => {
      if (turnId && retired(turnId)) return null;
      // Only the host's own brand, carried across the wire, rebuilds a lost-obligation refusal (#5103).
      const error = cause
        ? Object.assign(
            cause.obligationLost === true
              ? new SafetyObligationLost(cause.message)
              : new Error(cause.message),
            {
              name: cause.obligationLost === true ? "SafetyObligationLost" : cause.name,
              stack: cause.stack,
            },
          )
        : new SafetyUnavailable("A safety producer failed; its evidence may be lost");
      return recordSafetyFailure(db, turnId, error, "safetyFail");
    },
    // A reservation precedes its event. When the producer holds its input
    // until the event commits, a refused reservation delivered nothing.
    safetyReserve: (row: GovernanceEventRow, id: string, bytes: number, beforeDelivery = false) => {
      try {
        const turnId = ensureSafetyEventCollection(db, row);
        reserveSafetyWrite(
          db,
          turnId,
          id,
          bytes,
          row.kind === "taint_exposure" ? JSON.parse(row.payload).occurrenceId : undefined,
        );
      } catch (error) {
        if (!(error instanceof ChatRetiredError) && !beforeDelivery)
          contain(error, row.turnId, "safetyReserve", row.sessionId);
        throw error;
      }
    },
    // `discharge`: the obligation of the call whose result this row completes.
    // It goes in the row's own transaction, so no end or restart finds the
    // record durable and the call still owed (#3812).
    safetyCommit: (row: GovernanceEventRow, id: string, discharge: string | null = null) => {
      try {
        return db
          .transaction(() => {
            assertLive(db, [["session", row.sessionId]]);
            if (
              row.turnId &&
              db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(row.turnId)
            )
              throw new ChatRetiredError();
            if (!db.query("SELECT 1 FROM safety_pending WHERE id=?").get(id))
              throw new SafetyUnavailable("Safety reservation absent");
            releaseSafetyWrite(db, id);
            const stored = insertGovernanceEvent(db, row, true);
            if (discharge === null) return stored;
            if (!row.turnId) throw new SafetyUnavailable("Safety discharge requires its turn");
            dischargeSafetyObligation(db, row.turnId, discharge);
            return { ...stored, discharged: true };
          })
          .immediate();
      } catch (error) {
        if (!(error instanceof ChatRetiredError))
          contain(error, row.turnId, "safetyCommit", row.sessionId);
        throw error;
      }
    },
    bind: (turnId: string, sessionId: string) => bindTurnEvents(db, turnId, sessionId),
    // Classification reads the turn's earlier events on the same connection,
    // after every event submitted before it has committed.
    roadblocks: (attribution: RoadblockAttribution, trace: TurnTrace) =>
      recordTurnRoadblocks(db, attribution, trace),
    replaySteering: () => replaySteeringEvents(db),
    safetyMigrateHistory: () => migrateSafetyHistory(db),
    safetyRecover: (
      options: { trigger?: SafetyRecoveryTrigger; actor?: string },
      localState: SafetyLocalRecoveryState,
    ) => recoverSafetyRecording(db, { ...options, localState, log: false }),
  };
}

export interface GovernanceWrites {
  /** Host-only persistence; callers must establish live owner authority. No route or capability is enabled here. */
  safetyPrepareReview(body: SafetyReviewBody, actor: SafetyReviewer): Promise<SafetyReviewReceipt>;
  safetyCommitReview(
    id: string,
    body: SafetyReviewBody,
    actor: SafetyReviewer,
  ): Promise<SafetyReviewReceipt>;
  /** Refuses with `SafetyRecordingUnavailable` when the collection cannot commit; nothing is latched. */
  safetyBegin(input: SafetyCollectionInput): Promise<string>;
  safetyReady(turnId: string, backendId: string, version: number): Promise<void>;
  /** A tool call admitted before it runs owes its result's record from now
   * until `safetyDischarge`; still owed when its collection ends, or at boot,
   * it leaves its chat a permanent gap (#3812). Refuses with
   * `SafetyRecordingUnavailable`: the call has not run, and the backend
   * refuses it. */
  safetyOblige(
    turnId: string,
    obligationId: string,
    toolUseId: string,
    tool: string,
  ): Promise<void>;
  /** The call's result is durably recorded, or the backend's own denial of
   * the only admission under its id, never allowed, proves it never ran. A
   * failure leaves the obligation, and so the gap. */
  safetyDischarge(
    turnId: string,
    obligationId: string,
    neverDelivered?: readonly string[],
  ): Promise<void>;
  /** Ends the turn's collection once its result records under way settle. */
  safetyEnd(turnId: string): Promise<void>;
  /** Marks the turn's chat failed (`cause` is error text only); the brain only when that cannot commit. */
  safetyFail(turnId: string, cause?: unknown): Promise<void>;
  safety(
    turnId: string | null,
    sessionId: string | null,
    excludedPending?: readonly string[],
  ): SafetyProjection;
  /** Input recording must be settled and healthy before any provider delivery. */
  recordingAvailable(
    turnId: string | null,
    sessionId: string | null,
    excludedPending?: readonly string[],
  ): boolean;

  /**
   * Validates now, throwing `GovernanceEventError` as the synchronous writer
   * did; the returned promise settles once the row commits, or with the
   * database failure. `discharge`: on a tool result's last record, the
   * obligation of the call it completes, discharged in the same transaction;
   * `discharged` confirms that it was (#3812).
   */
  record(
    input: GovernanceEventInput,
    options?: { discharge?: string },
  ): Promise<{ id: number; recorded: boolean; discharged?: boolean }>;
  /** Stores every distinct occurrence; only the exact host key deduplicates. Historical internal method name. */
  /** `beforeDelivery`: a tool's input, recorded before the tool runs, which
   * the producer holds until this settles; a refused reservation delivered
   * nothing and refuses only the turn. Never for a result: its bytes already
   * exist and a runtime may keep them in its session (#3812). */
  firstTaint(
    input: GovernanceEventInput<"taint">,
    options?: { beforeDelivery?: boolean },
  ): Promise<boolean>;
  /** The brain-wide recorder state the owner sees on `/api/status` (#3810). */
  recordingStatus(): SafetyRecordingStatus;
  /** Owner fallback for automatic recovery, with the strict quiescence precondition. */
  recoverRecording(actor: string): Promise<SafetyRecovery>;
  /**
   * The session's first taint (G6) as admission must see it: the committed
   * one, else one submitted and not yet committed. A pending taint has no row
   * id yet (`eventId` 0). Only committed individual verdicts can resolve
   * retained evidence; failed recording remains restrictive.
   */
  taint(turnId: string | null, sessionId: string | null): SessionTaint | null;
  /** Attaches a turn's session-less events to its session once its catalog row exists. */
  bind(turnId: string, sessionId: string): Promise<number>;
  /** Classifies a finished turn against its committed events and stores its roadblocks. */
  roadblocks(attribution: RoadblockAttribution, trace: TurnTrace): Promise<number>;
  /** Records any `steering_change` event a journal steering change lacks (#2789). */
  replaySteering(): Promise<number>;
}

/** How long a collection's end waits for its turn's result records under
 * way. Each settles with its writes; the bound only keeps a stuck one from
 * holding the turn's teardown. */
const SAFETY_END_RECORD_WAIT_MS = 10_000;

/** The app side: every write commits on `writer` when there is one, else on `db` at once. */
/**
 * The one strict parser for a record reply (#4351). Every caller reads
 * replies through `acceptRecordReply`, which adds the turn's gap state: the
 * hosted writer's `firstTaint`, the legacy recorder adapter, turn egress's
 * audit check and the tool-result collector (#5038). `durable`: true, a commit, or a
 * replay with a positive id that keeps its evidence. `loss`: exactly
 * {id:0, recorded:false}, which only a gapped turn tolerates. `none`: no
 * reply at all (undefined), a legacy recorder's void. Anything else, bare
 * false, a partial or mistyped shape, or an error reply, throws.
 */
export function parseRecordReply(result: unknown): "durable" | "loss" | "none" {
  if (result === undefined) return "none";
  if (result === true) return "durable";
  if (result !== null && typeof result === "object" && !("error" in result)) {
    const { id, recorded } = result as { id?: unknown; recorded?: unknown };
    if (
      typeof recorded === "boolean" &&
      typeof id === "number" &&
      Number.isSafeInteger(id) &&
      id >= 0
    )
      return recorded || id > 0 ? "durable" : "loss";
  }
  throw new Error("Malformed recording acknowledgment");
}
/**
 * A turn's recording gap, read from its collection (#4351): `restricted_begin`
 * is exactly 0 or 1; any other stored value, or a read that fails, is
 * unknown (undefined). No collection is no gap.
 */
export function readRecordingGap(db: Database, turnId: string): boolean | undefined {
  try {
    const row = db
      .query("SELECT restricted_begin FROM safety_collections WHERE turn_id=?")
      .get(turnId) as { restricted_begin: unknown } | null;
    return !row
      ? false
      : row.restricted_begin === 1
        ? true
        : row.restricted_begin === 0
          ? false
          : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The one helper every record-reply caller uses (#5038): `parseRecordReply`
 * under the turn's gap state. A tolerated loss passes only where `gapped`
 * holds, no reply only where `voidAllowed` holds (a legacy recorder);
 * anything else throws.
 */
export function acceptRecordReply(
  result: unknown,
  context: { gapped: boolean; voidAllowed?: boolean },
): "durable" | "loss" | "none" {
  const reply = parseRecordReply(result);
  if (reply === "loss" && !context.gapped)
    throw new Error("Recording loss acknowledged outside a recording gap");
  if (reply === "none" && context.voidAllowed !== true)
    throw new Error("Malformed recording acknowledgment");
  return reply;
}
/**
 * A record refused synchronously can still start a write of its own, its
 * chat's failure. That write's settlement (never rejecting) stays with the
 * thrown error, so a caller tracking its writes can wait for it (#5115).
 */
const refusalWrites = new WeakMap<object, Promise<void>>();
function refusedWithWrite(error: Error, write: Promise<unknown>): Error {
  refusalWrites.set(
    error,
    write.then(
      () => {},
      () => {},
    ),
  );
  return error;
}
/** The write a synchronously refused record started, if any (#5115). */
export function refusalSettlement(error: unknown): Promise<void> | undefined {
  return typeof error === "object" && error !== null ? refusalWrites.get(error) : undefined;
}
export function createGovernanceWrites(db: Database, writer?: SqliteWriter): GovernanceWrites {
  const invoke = procedureCaller(db, { url, setup }, undefined, writer);
  const shared = safetyQueue(db),
    pendingTaints = shared.pending;
  const recoveryRunner: SafetyRecoveryRunner = {
    offloop: Boolean(writer?.offloop),
    migrate: () => invoke("safetyMigrateHistory"),
    recover: (options, localState) => invoke("safetyRecover", options, localState),
  };
  if (writer !== undefined || !shared.recovery.run) shared.recovery.run = recoveryRunner;
  const snapshot = <T>(read: () => T): T => readSnapshot(db, read);
  const pendingInScope = (
    turnId: string | null,
    sessionId: string | null,
    excludedPending: readonly string[] = [],
  ) => safetyPendingInScope(db, turnId, sessionId, excludedPending);
  const lostInScope = (turnId: string | null, sessionId: string | null) =>
    safetyLostInScope(db, turnId, sessionId);
  const brainFailed = () =>
    shared.failed ||
    !!(
      db.query("SELECT failed FROM safety_meta WHERE singleton=1").get() as {
        failed: number;
      } | null
    )?.failed;
  // A turn begun restricted carries a permanent gap before any delivery:
  // nothing it loses can make its chat look complete, so it keeps running.
  const covered = (turnId: string | null) =>
    turnId !== null &&
    !!db
      .query("SELECT 1 FROM safety_collections WHERE turn_id=? AND restricted_begin=1")
      .get(turnId);
  const retired = (turnId: string) =>
    !!db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(turnId);
  const sessionOfTurn = (turnId: string | null): string | undefined => {
    if (turnId === null) return undefined;
    try {
      return (
        (
          db.query("SELECT session_id FROM safety_collections WHERE turn_id=?").get(turnId) as {
            session_id: string | null;
          } | null
        )?.session_id ?? undefined
      );
    } catch {
      return undefined;
    }
  };
  const sessionHint = (name: string, args: readonly unknown[]): string | undefined => {
    if (name === "record" || name === "safetyReserve" || name === "safetyCommit")
      return (args[0] as GovernanceEventRow).sessionId ?? undefined;
    if (name === "safetyBegin") return (args[0] as SafetyCollectionInput).sessionId ?? undefined;
    if (name === "safetyPrepareReview") return (args[0] as SafetyReviewBody).session.sessionId;
    if (name === "safetyCommitReview") return (args[1] as SafetyReviewBody).session.sessionId;
    if (name === "bind") return args[1] as string;
    if (
      name === "safetyReady" ||
      name === "safetyOblige" ||
      name === "safetyDischarge" ||
      name === "safetyEnd"
    )
      return sessionOfTurn(args[0] as string);
    return undefined;
  };
  const scopedNotify = (sessionId?: string) => {
    let target = sessionId;
    try {
      if (brainFailed()) target = undefined;
    } catch {
      target = undefined;
    }
    notifySafetyChanged(db, target);
  };
  // Any worker write can latch the brain (a failed end, a commit, a peer):
  // whichever does, recovery is scheduled from here.
  const watchLatch = () => {
    try {
      if (!shared.recovery.timer && brainFailed()) scheduleSafetyRecovery(db);
    } catch {
      /* A closed or broken store schedules nothing. */
    }
  };
  const call: typeof invoke = (name, ...args) => {
    shared.inflight++;
    return invoke(name, ...args).finally(() => {
      shared.inflight--;
      watchLatch();
      scopedNotify(sessionHint(name, args));
    });
  };
  const retainedForBrain = (turnId: string | null, notice: unknown, cause?: unknown) => {
    const original = cause ?? notice;
    // The class and message pass the sink like every stored cause (#5091).
    const errorClass = causeClass(original);
    const message = boundedCauseText(
        original instanceof Error ? original.message : String(original),
      ),
      at = Date.now();
    // A lost obligation's refusal stays pinned however many losses come after it (#5091).
    const pinned =
      errorClass === "SafetyObligationLost"
        ? (shared.lossCause?.pinned ?? { errorClass, message, at })
        : shared.lossCause?.pinned;
    shared.lossCause = shared.lossCause
      ? { ...shared.lossCause, count: shared.lossCause.count + 1, ...(pinned ? { pinned } : {}) }
      : {
          errorClass,
          message,
          site: "retained",
          turnId,
          at,
          count: 1,
          ...(pinned ? { pinned } : {}),
        };
    retainSafetyLoss(db, turnId, true);
    scheduleSafetyRecovery(db);
    logSafetyRecording("safety recording retained in process for the brain", {
      "safety.scope": "brain",
      "safety.reason": "recording_failed",
      "safety.site": "retained",
      "safety.turn_id": turnId,
      "error.message": notice instanceof Error ? notice.message : String(notice),
    });
  };
  const safetyFail = (turnId: string | null, cause?: unknown): Promise<void> => {
    const counted = !turnId || !retired(turnId);
    // A turn with no collection has no chat to carry the fact: the brain does.
    if (counted)
      retainSafetyLoss(
        db,
        turnId,
        turnId !== null &&
          !db.query("SELECT 1 FROM safety_collections WHERE turn_id=?").get(turnId),
      );
    const wire =
      cause instanceof Error
        ? {
            name:
              cause.constructor?.name && cause.constructor.name !== "Error"
                ? cause.constructor.name
                : cause.name,
            message: cause.message,
            stack: cause.stack,
            obligationLost: isObligationLost(cause),
          }
        : cause === undefined
          ? undefined
          : { name: "Error", message: String(cause) };
    return call("safetyFail", turnId, wire).then(
      (scope) => {
        // The chat now carries the durable fact; its in-process copy is redundant.
        if (scope === "chat" && turnId) {
          shared.lostTurns.delete(turnId);
          shared.lostTurnEpochs.delete(turnId);
        }
        if (scope === "brain") scheduleSafetyRecovery(db);
        scopedNotify(scope === "chat" ? sessionOfTurn(turnId) : undefined);
      },
      (notice) => {
        // Neither the chat nor the brain fact committed: the store cannot take
        // a write. Restrict the brain in-process until recovery commits one.
        if (counted) retainedForBrain(turnId, notice, cause);
        throw notice;
      },
    );
  };
  const contained = (error: unknown, turnId: string | null) => {
    const scope = (error as { safetyScope?: string } | null)?.safetyScope;
    if (scope === "chat") return;
    if (scope === "brain") {
      scheduleSafetyRecovery(db);
      return;
    }
    retainedForBrain(turnId, error);
  };
  const record = (
    input: GovernanceEventInput,
    options: { beforeDelivery?: boolean; discharge?: string } = {},
  ): Promise<{ id: number; recorded: boolean; discharged?: boolean }> => {
    const row = governanceEventRow(input);
    if (input.kind !== "taint" && input.kind !== "taint_exposure") return call("record", row);
    const restricted = covered(row.turnId);
    // A stopped producer stays stopped: its chat, or the brain, holds the failure.
    if (
      !restricted &&
      input.kind !== "taint_exposure" &&
      (brainFailed() ||
        (row.turnId !== null &&
          (shared.lostTurns.has(row.turnId) ||
            !!db
              .query(
                "SELECT 1 FROM safety_collections WHERE turn_id=? AND failure IS NOT NULL AND ended=0",
              )
              .get(row.turnId))))
    ) {
      // A producer that holds its input delivered nothing. Any other may
      // already have: its chat keeps the loss before this refusal returns.
      if (options.beforeDelivery) throw new SafetyRecordingUnavailable(brainFailed());
      const refused = new Error("Safety occurrence writer requires recovery");
      throw refusedWithWrite(refused, safetyFail(row.turnId, refused));
    }
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1024;
    const session = snapshot(() =>
      row.turnId === null && row.sessionId === null
        ? [...pendingTaints].filter((p) => p.turnId === null && p.sessionId === null)
        : pendingInScope(row.turnId, row.sessionId),
    );
    if (
      pendingTaints.size >= 4096 ||
      shared.bytes + bytes > 16777216 ||
      session.length >= 256 ||
      session.reduce((sum, p) => sum + p.bytes, 0) + bytes > 1048576
    ) {
      throw refusedWithWrite(
        new Error("Safety occurrence write capacity exceeded; ingestion must stop"),
        safetyFail(
          row.turnId,
          new SafetyCapacityExhausted("Safety occurrence write capacity exceeded", "turn"),
        ),
      );
    }
    const reservation = crypto.randomUUID();
    const payload = JSON.parse(row.payload);
    const pending = {
      id: reservation,
      occurrenceId:
        input.kind === "taint" ? (payload.occurrence?.id ?? null) : (payload.occurrenceId ?? null),
      turnId: row.turnId,
      sessionId: row.sessionId,
      source:
        input.kind === "taint" ? (input as GovernanceEventInput<"taint">).payload.source : null,
      bytes,
    };

    pendingTaints.add(pending);
    shared.bytes += bytes;
    scopedNotify(row.sessionId ?? undefined);
    let reserved = false;
    const stored = call("safetyReserve", row, reservation, bytes, !!options.beforeDelivery).then(
      () => {
        reserved = true;
        return call("safetyCommit", row, reservation, options.discharge ?? null);
      },
    );
    return stored
      .catch((error) => {
        if ((error as { code?: string })?.code === "chat_retired") throw error;
        // Already permanently gapped before delivery: this loss changes nothing.
        if (restricted) {
          logSafetyRecording("safety evidence not recorded for a restricted turn", {
            "safety.scope": "turn",
            "safety.turn_id": row.turnId,
            "error.message": error instanceof Error ? error.message : String(error),
          });
          return { id: 0, recorded: false };
        }
        if (!reserved && options.beforeDelivery)
          throw new SafetyRecordingUnavailable(brainFailed(), error);
        contained(error, row.turnId);
        throw error;
      })
      .finally(() => {
        pendingTaints.delete(pending);
        shared.bytes -= bytes;
        scopedNotify(row.sessionId ?? undefined);
      });
  };
  watchLatch();
  return {
    record,
    safetyPrepareReview: (body, actor) => call("safetyPrepareReview", body, actor),
    safetyCommitReview(id, body, actor) {
      let pending = true;
      try {
        pending = snapshot(
          () =>
            pendingInScope(null, body.session.sessionId).length > 0 ||
            lostInScope(null, body.session.sessionId),
        );
      } catch (error) {
        if (!(error instanceof ChatRetiredError)) throw error;
      }
      // Retirement is an explicit worker-side receipt, including on retry.
      return call("safetyCommitReview", id, body, actor, pending, shared.failed);
    },
    async safetyBegin(input) {
      const paused = brainFailed();
      try {
        return await call("safetyBegin", { ...input, restricted: paused });
      } catch (error) {
        if ((error as { code?: string })?.code === "chat_retired") throw error;
        // Before any delivery: refuse this turn alone, retryable, latch nothing.
        const refusal = new SafetyRecordingUnavailable(paused || brainFailed(), error);
        logSafetyRecording("safety recording refused one turn before delivery", {
          "safety.scope": "turn",
          "safety.site": "safetyBegin",
          "safety.turn_id": input.turnId,
          "safety.paused": refusal.paused ? 1 : 0,
          "error.class": error instanceof Error ? (error.constructor?.name ?? error.name) : "Error",
          "error.message": error instanceof Error ? error.message : String(error),
        });
        throw refusal;
      }
    },
    safetyReady: (turnId, backendId, version) => call("safetyReady", turnId, backendId, version),
    async safetyOblige(turnId, obligationId, toolUseId, tool) {
      try {
        await call("safetyOblige", turnId, obligationId, toolUseId, tool);
      } catch (error) {
        if ((error as { code?: string })?.code === "chat_retired") throw error;
        // Before the call runs: the backend refuses it, and nothing latches.
        logSafetyRecording("safety recording refused one tool call before it ran", {
          "safety.scope": "turn",
          "safety.site": "safetyOblige",
          "safety.turn_id": turnId,
          "error.class": error instanceof Error ? (error.constructor?.name ?? error.name) : "Error",
          "error.message": error instanceof Error ? error.message : String(error),
        });
        throw new SafetyRecordingUnavailable(brainFailed(), error);
      }
    },
    safetyDischarge: (turnId, obligationId, neverDelivered) =>
      call("safetyDischarge", turnId, obligationId, neverDelivered),
    async safetyEnd(turnId) {
      // Tool results, refusals, losses, and active admission hooks already
      // under way settle first (#3812, #4514, #4940). Bounded by one watchdog
      // so a stuck hook or write cannot hang turn teardown; if the watchdog
      // fires, partial-write non-delivery fails closed and stays unresolved.
      let timedOut = false;
      if (shared.recording.get(turnId)?.size || shared.nonDelivery.get(turnId)?.pendingHooks.size) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, SAFETY_END_RECORD_WAIT_MS);
          (timer as { unref?: () => void }).unref?.();
        });
        try {
          while (!timedOut) {
            const batch = [
              ...(shared.recording.get(turnId) ?? []),
              ...(shared.nonDelivery.get(turnId)?.pendingHooks ?? []),
            ];
            if (!batch.length) break;
            await Promise.race([Promise.allSettled(batch), timeout]);
          }
        } finally {
          clearTimeout(timer);
        }
      }
      // The turn's tool-name tracker is written once, by this end's own
      // UPDATE (#4513). It stays served from memory until that commits; a
      // failed end leaves it, and the collection open, for the restart.
      const tracker = shared.attribution.get(turnId);
      const nonDelivery = shared.nonDelivery.get(turnId);
      const finalized = nonDelivery?.finalize(timedOut);
      if (tracker) {
        tracker.closed = true;
        tracker.ending = true;
      }
      if (nonDelivery) nonDelivery.ending = true;
      try {
        await call(
          "safetyEnd",
          turnId,
          shared.unscopedLoss || shared.lostTurns.has(turnId) || Boolean(finalized?.lost),
          tracker ? (tracker.all ? '["*"]' : JSON.stringify([...tracker.reused])) : null,
          finalized?.candidates.length ? finalized.candidates : undefined,
        );
      } finally {
        if (tracker) tracker.ending = false;
        if (nonDelivery) nonDelivery.ending = false;
      }
      shared.attribution.delete(turnId);
      shared.nonDelivery.delete(turnId);
    },
    safetyFail,
    safety: (turnId, sessionId, excludedPending = []) =>
      safetyProjectionWithOverlay(db, turnId, sessionId, excludedPending),
    recordingAvailable(turnId, sessionId, excludedPending = []) {
      return snapshot(() => {
        if (covered(turnId)) return true;
        if (
          shared.failed ||
          lostInScope(turnId, sessionId) ||
          pendingInScope(turnId, sessionId).some((p) => !excludedPending.includes(p.id))
        )
          return false;
        const state = safetyProjection(db, turnId, sessionId, excludedPending);
        return !state.reasons.some((reason) =>
          ["recording_failed", "recording_pending", "capacity"].includes(reason),
        );
      });
    },
    // A replay keeps its durable evidence end to end (#4351).
    // The reply is judged under the gap of the turn it was submitted for,
    // captured now: the caller may reuse its input object (#5077).
    firstTaint: (input, options) => {
      const turnId = input.turnId;
      return record(input, options).then(
        (result) =>
          acceptRecordReply(result, {
            gapped: turnId !== null && readRecordingGap(db, turnId) === true,
          }) === "durable",
      );
    },
    taint(turnId, sessionId) {
      return snapshot(() => {
        if (shared.failed || lostInScope(turnId, sessionId))
          return { eventId: 0, source: "legacy_unknown" };
        const committed = sessionTaint(db, turnId, sessionId);
        if (committed && committed.eventId > 0) return committed;
        const pending = pendingInScope(turnId, sessionId).find((p) => p.source !== null);
        if (pending) return { eventId: 0, source: pending.source! };
        return committed;
      });
    },
    bind: async (turnId, sessionId) => {
      const bound = await call("bind", turnId, sessionId);
      for (const pending of pendingTaints)
        if (pending.turnId === turnId) pending.sessionId = sessionId;
      return bound;
    },
    roadblocks: (attribution, trace) => call("roadblocks", attribution, trace),
    replaySteering: () => call("replaySteering"),
    recordingStatus: () => safetyRecordingStatus(db),
    recoverRecording(actor) {
      const runner = writer ? recoveryRunner : (shared.recovery.run ?? recoveryRunner);
      if (
        appWritePhase(db) === "serving" &&
        db.filename &&
        db.filename !== ":memory:" &&
        !runner.offloop
      )
        return Promise.reject(
          new SafetyUnavailable("Safety write worker is unavailable for serving-phase recovery"),
        );
      return runWorkerSafetyRecovery(db, runner, { trigger: "owner", actor });
    },
  };
}

async function runWorkerSafetyRecovery(
  db: Database,
  runner: SafetyRecoveryRunner,
  options: { trigger: SafetyRecoveryTrigger; actor: string },
): Promise<SafetyRecovery> {
  const local = safetyQueue(db),
    brainEpoch = local.brainLossEpoch;
  const capturedTurnEpochs = new Map<string, number>();
  for (const turnId of local.lostTurns)
    capturedTurnEpochs.set(turnId, local.lostTurnEpochs.get(turnId) ?? 0);
  const localState: SafetyLocalRecoveryState = {
    failed: local.failed,
    latchRevision: local.latchRevision,
    lostTurns: [...capturedTurnEpochs.keys()],
    unscopedLoss: local.unscopedLoss,
    lossCause: local.lossCause,
    pendingTurns: [...local.pending].map((p) => p.turnId),
    inflight: local.inflight,
  };
  if (options.trigger !== "automatic" && (localState.pendingTurns.length || localState.inflight))
    throw new SafetyUnavailable("Stop all safety producers before recovery");
  const result = (await runner.recover(options, localState)) as SafetyRecovery;
  if (result.recovered) {
    // Clear each turn whose durable gap this recovery committed; preserve any turn whose loss arrived concurrently (#5135).
    for (const [turnId, capturedEpoch] of capturedTurnEpochs) {
      if ((local.lostTurnEpochs.get(turnId) ?? 0) === capturedEpoch) {
        local.lostTurns.delete(turnId);
        local.lostTurnEpochs.delete(turnId);
      }
    }
    if (local.brainLossEpoch === brainEpoch) {
      local.failed = false;
      local.latchRevision = null;
      local.unscopedLoss = false;
      local.lossCause = null;
    } else if (local.failed) {
      scheduleSafetyRecovery(db);
    }
    const c = result.cause;
    logSafetyRecording("safety recording recovered for the brain", {
      "safety.scope": "brain",
      "safety.trigger": result.trigger,
      "safety.actor": result.actor,
      "safety.gapped": result.gapped,
      "safety.reason": c?.reason ?? null,
      "safety.site": c?.site ?? null,
      "error.class": c?.errorClass ?? null,
      "error.message": c?.message ?? null,
    });
  }
  notifySafetyChanged(db);
  return result;
}

/**
 * Automatic recovery of the brain-wide recorder (#3812). Needs no judgment:
 * it commits the permanent gaps and clears the latch through the write worker
 * (#5135), so it keeps trying, backing off to once a minute, and never stops
 * at a retry count or falls back to serving-phase app writes.
 */
export function scheduleSafetyRecovery(db: Database): void {
  const queue = safetyQueue(db),
    state = queue.recovery;
  if (state.timer) return;
  if (state.inFlight) {
    state.reschedule = true;
    return;
  }
  const delay = Math.min(60000, 250 * 2 ** Math.min(state.attempt, 8));
  state.timer = setTimeout(() => {
    state.timer = null;
    state.inFlight = true;
    state.reschedule = false;
    void attemptSafetyRecovery(db).then(
      (done) => {
        state.inFlight = false;
        if (!done) {
          state.attempt++;
          scheduleSafetyRecovery(db);
        } else {
          state.attempt = 0;
          if (state.reschedule) {
            state.reschedule = false;
            scheduleSafetyRecovery(db);
          }
        }
      },
      () => {
        state.inFlight = false;
        state.attempt++;
        scheduleSafetyRecovery(db);
      },
    );
  }, delay);
  (state.timer as { unref?: () => void }).unref?.();
}
/** One automatic attempt through the write worker. True once nothing brain-wide remains to recover. */
export async function attemptSafetyRecovery(db: Database): Promise<boolean> {
  const queue = safetyQueue(db);
  try {
    const failed =
      queue.failed ||
      !!(
        db.query("SELECT failed FROM safety_meta WHERE singleton=1").get() as {
          failed: number;
        } | null
      )?.failed;
    if (!failed) return true;
    const runner = queue.recovery.run;
    if (
      !runner ||
      (appWritePhase(db) === "serving" &&
        db.filename &&
        db.filename !== ":memory:" &&
        !runner.offloop)
    )
      return false;
    // A legacy row without its record or its gap must not be cleared over.
    if (!(await runner.migrate())) return false;
    await runWorkerSafetyRecovery(db, runner, { trigger: "automatic", actor: "host" });
    const stillFailed =
      queue.failed ||
      !!(
        db.query("SELECT failed FROM safety_meta WHERE singleton=1").get() as {
          failed: number;
        } | null
      )?.failed;
    return !stillFailed;
  } catch (error) {
    // A closed database or explicitly closed writer ends this host's attempts; anything else is retried.
    if (
      error instanceof SqliteWriterClosed &&
      error.message === "The SQLite write worker is closed."
    )
      return true;
    return error instanceof Error && /closed database|Cannot use a closed/i.test(error.message);
  }
}
