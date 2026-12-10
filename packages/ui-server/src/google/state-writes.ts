/** Session-owned Google state. These concrete ui.db procedures settle after commit;
 * neither an audit failure nor an inverse failure changes the safety projection. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  GOOGLE_OPERATIONS,
  GMAIL_DRAFT_ID_PATTERN,
} from "@schlessera/brain-common/internal/google-operations";
import {
  recordGmailModifyChange,
  settledGmailInverse,
  unknownGmailModifyInverse,
} from "@schlessera/brain-common/internal/google-ledger";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import {
  governanceEventRow,
  insertGovernanceEvent,
  type GovernanceEventInput,
} from "../governance/events.js";

const id = z.string().min(1).max(2048);
const clock = z.number().int().nonnegative();
const scope = { sessionId: id, turnId: id, principalId: id, brainId: id };
const sendLockSchema = z
  .strictObject({
    ...scope,
    cardId: id,
    account: id,
    draftId: z.string().regex(GMAIL_DRAFT_ID_PATTERN),
    hostEpoch: id,
    createdAt: clock,
    expiresAt: clock,
  })
  .refine((value) => value.expiresAt > value.createdAt, "lock must expire after creation");
export type GoogleSendLock = z.infer<typeof sendLockSchema>;
/** Storage envelope only. Operation implementations construct and validate concrete
 * inverse/precondition objects. A prepared record never executes, and no unknown one
 * executes what was prepared: an unknown modify keeps only the inverse of the calls
 * it recorded as changed, with the rest in `unknown_message_ids` (#5520). No record
 * executes once its `expires_at` has passed, whatever its state; undo (#4217) refuses
 * it. An unknown one is kept past its expiry as the record of what may have changed
 * (#5577), until its chat is deleted or the account's Google data is purged. */
const inverseSchema = z
  .strictObject({
    ...scope,
    inverseId: z.string().min(1).max(128),
    callId: z.string().min(1).max(128),
    accountIdentity: id,
    operation: z.enum(GOOGLE_OPERATIONS),
    inverse: z.record(z.string(), z.unknown()),
    precondition: z.record(z.string(), z.unknown()),
    snapshot: z.instanceof(Uint8Array).nullable(),
    createdAt: clock,
    expiresAt: clock,
  })
  .refine(
    (value) =>
      value.expiresAt > value.createdAt &&
      value.expiresAt <=
        value.createdAt + (value.operation === "gmail.trash" ? 2_592_000_000 : 604_800_000),
    "inverse lifetime exceeded",
  );
export type GoogleInversePrepared = z.infer<typeof inverseSchema>;
const inverseResultSchema = z.strictObject({ id, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
export type GoogleInverseResult = z.infer<typeof inverseResultSchema>;
const targets = z.array(id).max(25);
/**
 * An undo's outcome as its inverse keeps it (#4217): `done` once Google
 * confirmed it, `unknown` once a request that may have run lost its answer.
 * The targets restored, those left unchanged, and those that may have
 * changed. Ids only: no label names, no draft text.
 */
const settlementSchema = z.strictObject({
  outcome: z.enum(["done", "unknown"]),
  restored: targets,
  unchanged: targets,
  unknown: targets,
  /** The undo reached Google but was stopped before every target was restored. */
  partial: z.boolean(),
});
export type GoogleUndoSettlement = z.infer<typeof settlementSchema>;
/**
 * The undo record an inverse carries under `inverse_json.undo` (#4217): the
 * claiming call, when it started, whether a request may have left
 * (`dispatching`), and, once settled, its outcome. `interrupted`: a process
 * stopped while it ran, after a request may have left.
 */
const undoSchema = z
  .strictObject({
    call_id: id,
    started_at: clock,
    dispatching: z.boolean(),
    at: clock.optional(),
    interrupted: z.boolean().optional(),
  })
  .extend(settlementSchema.partial().shape);
type GoogleUndoRecord = z.infer<typeof undoSchema>;
export type GoogleDecisionEvent =
  | GovernanceEventInput<"outward_action">
  | GovernanceEventInput<"google_reversible_action">;
export const url = import.meta.url;

export function setup(db: Database) {
  const live = (sessionId: string) => {
    id.parse(sessionId);
    assertLive(db, [["session", sessionId]]);
    if (!db.query("SELECT 1 FROM sessions WHERE id=?").get(sessionId))
      throw new Error("Google state requires a persisted session");
  };
  return {
    acquireSendLock: (input: GoogleSendLock): "acquired" | "draft_locked" =>
      db
        .transaction(() => {
          const lock = sendLockSchema.parse(input);
          live(lock.sessionId);
          // Expiry is evaluated on the writer's clock, never on a caller's old card time.
          const now = Date.now();
          if (lock.expiresAt <= now) throw new Error("Google send lock already expired");
          db.query(`DELETE FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=?
        AND (host_epoch<>? OR expires_at<=?)`).run(
            lock.brainId,
            lock.account,
            lock.draftId,
            lock.hostEpoch,
            now,
          );
          const existing = db
            .query(
              "SELECT session_id,card_id FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=?",
            )
            .get(lock.brainId, lock.account, lock.draftId) as {
            session_id: string;
            card_id: string;
          } | null;
          if (existing)
            return existing.session_id === lock.sessionId && existing.card_id === lock.cardId
              ? "acquired"
              : "draft_locked";
          db.query(`INSERT INTO google_send_locks
        (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
            lock.sessionId,
            lock.cardId,
            lock.turnId,
            lock.principalId,
            lock.brainId,
            lock.account,
            lock.draftId,
            lock.hostEpoch,
            lock.createdAt,
            lock.expiresAt,
          );
          return "acquired";
        })
        .immediate(),
    // Owner-matched cleanup also runs for a retired chat, so a card that ends with its chat never leaves a retry loop.
    releaseSendLock: (sessionId: string, cardId: string, requireLive = false): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(cardId);
          if (
            requireLive &&
            !db
              .query(
                "SELECT 1 FROM google_send_locks WHERE session_id=? AND card_id=? AND expires_at>?",
              )
              .get(sessionId, cardId, Date.now())
          )
            throw new Error("Google send card lost its live lock");
          db.query("DELETE FROM google_send_locks WHERE session_id=? AND card_id=?").run(
            sessionId,
            cardId,
          );
        })
        .immediate(),
    // Cleanup is intentionally allowed for retired sessions too, like chat cleanup.
    clearSendLocksAtHostStart: (): void =>
      db
        .transaction(() => {
          db.query("DELETE FROM google_send_locks").run();
        })
        .immediate(),
    commitGoogleDecision: (event: GoogleDecisionEvent, rawInverse: GoogleInversePrepared | null) =>
      db
        .transaction(() => {
          if (
            event.kind !== "google_reversible_action" &&
            !(event.kind === "outward_action" && event.payload.action === "google_write")
          ) {
            throw new Error("Expected a Google decision");
          }
          if (!event.sessionId || !event.turnId)
            throw new Error("Google decision requires session and turn");
          live(event.sessionId);
          const row = governanceEventRow(event);
          const inverse = rawInverse === null ? null : inverseSchema.parse(rawInverse);
          const required =
            event.kind === "google_reversible_action" &&
            ["allowed", "approved"].includes(event.payload.decision);
          const draftSnapshot =
            event.kind === "outward_action" &&
            event.payload.decision === "approved" &&
            event.payload.google?.operation === "gmail.draft.save";
          if ((required && !inverse) || (inverse && !required && !draftSnapshot))
            throw new Error("Google decision inverse mismatch");
          if (
            inverse &&
            (inverse.sessionId !== event.sessionId ||
              inverse.turnId !== event.turnId ||
              (event.kind === "google_reversible_action"
                ? inverse.callId !== event.payload.callId ||
                  inverse.inverseId !== event.payload.inverseId ||
                  inverse.operation !== event.payload.operation
                : inverse.callId !== event.payload.google?.callId ||
                  inverse.operation !== event.payload.google?.operation))
          ) {
            throw new Error("Google inverse attribution mismatch");
          }
          // Even a deduplicated event is not permission to repeat a dispatch.
          const stored = insertGovernanceEvent(db, row);
          if (!stored.recorded) throw new Error("Google decision already committed");
          if (inverse)
            db.query(`INSERT INTO google_inverses
        (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,operation,decision_event_id,state,
         inverse_json,precondition_json,snapshot,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,'prepared',?,?,?,?,?)`).run(
              inverse.sessionId,
              inverse.inverseId,
              inverse.callId,
              inverse.turnId,
              inverse.principalId,
              inverse.brainId,
              inverse.accountIdentity,
              inverse.operation,
              stored.id,
              JSON.stringify(inverse.inverse),
              JSON.stringify(inverse.precondition),
              inverse.snapshot,
              inverse.createdAt,
              inverse.expiresAt,
            );
          return { eventId: stored.id, inverseId: inverse?.inverseId ?? null };
        })
        .immediate(),
    confirmInverse: (sessionId: string, inverseId: string, rawResult?: GoogleInverseResult): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          const result = rawResult === undefined ? null : inverseResultSchema.parse(rawResult);
          if (
            !result &&
            (
              db
                .query("SELECT operation FROM google_inverses WHERE session_id=? AND inverse_id=?")
                .get(sessionId, inverseId) as { operation: string } | null
            )?.operation !== "gmail.modify"
          ) {
            throw new Error(
              "Google create/update confirmation requires its returned identity and fingerprint",
            );
          }
          // A confirmed modify keeps its whole inverse and drops its record of the calls (#5520).
          const changed = db
            .query(`UPDATE google_inverses SET state='confirmed',
        inverse_json=CASE WHEN ? IS NULL THEN json_remove(inverse_json,'$.changed_message_ids') ELSE json_set(inverse_json,'$.result',json(?)) END
        WHERE session_id=? AND inverse_id=? AND state='prepared' AND expires_at>?`)
            .run(
              result === null ? null : JSON.stringify(result),
              JSON.stringify(result),
              sessionId,
              inverseId,
              Date.now(),
            );
          if (changed.changes !== 1) throw new Error("Google inverse is not prepared and live");
        })
        .immediate(),
    /**
     * The state an inverse has now, read back after its confirmation failed
     * (#5592): a confirmation can commit before its reply is lost. Null when
     * there is no such row.
     */
    inverseState: (
      sessionId: string,
      inverseId: string,
    ): "prepared" | "confirmed" | "unknown" | null => {
      id.parse(sessionId);
      id.parse(inverseId);
      return (
        (
          db
            .query("SELECT state FROM google_inverses WHERE session_id=? AND inverse_id=?")
            .get(sessionId, inverseId) as { state: "prepared" | "confirmed" | "unknown" } | null
        )?.state ?? null
      );
    },
    /**
     * A modify that stopped at a failed call (#4213): its inverse becomes the
     * opposite delta on exactly the messages that changed. It is confirmed
     * only when no message is unknown; a failed call that may have run leaves
     * its message in `unknown_message_ids`, and the inverse unknown, kept past
     * its expiry (#5577). Only a prepared, live modify inverse narrows.
     */
    narrowInverse: (
      sessionId: string,
      inverseId: string,
      rawInverse: Record<string, unknown>,
    ): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          const inverse = z.record(z.string(), z.unknown()).parse(rawInverse);
          const row = db
            .query(
              "SELECT operation FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared'",
            )
            .get(sessionId, inverseId) as { operation: string } | null;
          if (row?.operation !== "gmail.modify")
            throw new Error("Only a prepared modify inverse narrows");
          // Anything but an absent or empty list of unknown messages is unresolved.
          const unknown = inverse.unknown_message_ids;
          const resolved =
            unknown === undefined || (Array.isArray(unknown) && unknown.length === 0);
          const changed = db
            .query(
              `UPDATE google_inverses SET state=?, inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared' AND expires_at>?`,
            )
            .run(
              resolved ? "confirmed" : "unknown",
              JSON.stringify(inverse),
              sessionId,
              inverseId,
              Date.now(),
            );
          if (changed.changes !== 1) throw new Error("Google inverse is not prepared and live");
        })
        .immediate(),
    /**
     * A modify's call Google confirmed (#5520): its message is recorded as
     * changed in the prepared inverse before the next call goes. Only the next
     * planned message of a prepared, live modify inverse records.
     */
    recordInverseChange: (sessionId: string, inverseId: string, messageId: string): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(messageId);
          const row = db
            .query(
              "SELECT inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared' AND operation='gmail.modify' AND expires_at>?",
            )
            .get(sessionId, inverseId, Date.now()) as { inverse_json: string } | null;
          if (!row) throw new Error("Only a prepared, live modify inverse records a change");
          db.query(
            "UPDATE google_inverses SET inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared'",
          ).run(
            JSON.stringify(recordGmailModifyChange(JSON.parse(row.inverse_json), messageId)),
            sessionId,
            inverseId,
          );
        })
        .immediate(),
    /**
     * Host start runs this before Google writes are ready, so no write of this
     * process has a row yet: every prepared row belongs to a write a stopped
     * process left (#5520), and becomes unknown. A modify's inverse is limited
     * to the recorded messages, every other planned message reported unknown,
     * one with no recorded call included, whose first call may have run. A
     * draft save keeps the identity, provenance and snapshot it recorded, and
     * gains no draft id Google may have answered with (#5577). Nothing is run
     * again. Expired rows are settled too, before the prune, which keeps them
     * (#5577). Like send-lock cleanup, it covers retired chats too. A row
     * whose record is unreadable becomes unknown with its record kept as
     * stored, and stops no other row (#5592). Returns how many settled, and
     * the inverse ids of the unreadable ones.
     */
    settleInterruptedInversesAtHostStart: (): { settled: number; unreadable: string[] } =>
      db
        .transaction(() => {
          const rows = db
            .query(
              `SELECT session_id,inverse_id,operation,inverse_json FROM google_inverses WHERE state='prepared'`,
            )
            .all() as {
            session_id: string;
            inverse_id: string;
            operation: string;
            inverse_json: string;
          }[];
          const unreadable: string[] = [];
          for (const row of rows) {
            // Each row on its own: an unreadable one still becomes unknown, as stored, and never executes as prepared (#5592).
            // Only its state is set, so a record the schema's checks would refuse never fails the others' settlement.
            const { inverse, unreadable: unread } = settledGmailInverse(
              row.operation,
              row.inverse_json,
            );
            if (unread) unreadable.push(row.inverse_id);
            if (inverse)
              db.query(
                "UPDATE google_inverses SET state='unknown', inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared'",
              ).run(JSON.stringify(inverse), row.session_id, row.inverse_id);
            else
              db.query(
                "UPDATE google_inverses SET state='unknown' WHERE session_id=? AND inverse_id=? AND state='prepared'",
              ).run(row.session_id, row.inverse_id);
          }
          // An undo a stopped process left (#4217): one that may have sent a request is unknown, never done, and keeps
          // no snapshot; one that never reached its first request is confirmed again, exactly as it was.
          const undos = db
            .query(
              `SELECT session_id,inverse_id,json_extract(inverse_json,'$.undo') AS undo FROM google_inverses WHERE state='undoing'`,
            )
            .all() as { session_id: string; inverse_id: string; undo: string | null }[];
          let unknownUndos = 0;
          for (const row of undos) {
            let claim: GoogleUndoRecord | null = null;
            try {
              claim = undoSchema.parse(JSON.parse(row.undo ?? "null"));
            } catch {
              /* An unreadable claim may have sent: unknown. */
            }
            if (claim && !claim.dispatching) {
              db.query(
                "UPDATE google_inverses SET state='confirmed', inverse_json=json_remove(inverse_json,'$.undo') WHERE session_id=? AND inverse_id=? AND state='undoing'",
              ).run(row.session_id, row.inverse_id);
              continue;
            }
            const undo = {
              ...(claim ?? { call_id: "unreadable", started_at: 0 }),
              dispatching: true,
              interrupted: true,
              outcome: "unknown",
              restored: [],
              unchanged: [],
              unknown: [],
              partial: false,
              at: Date.now(),
            };
            db.query(
              "UPDATE google_inverses SET state='unknown', snapshot=NULL, inverse_json=json_set(inverse_json,'$.undo',json(?)) WHERE session_id=? AND inverse_id=? AND state='undoing'",
            ).run(JSON.stringify(undo), row.session_id, row.inverse_id);
            unknownUndos++;
          }
          return { settled: rows.length + unknownUndos, unreadable };
        })
        .immediate(),
    /** A recorded admission whose write never reached dispatch leaves nothing to undo. */
    withdrawInverse: (sessionId: string, inverseId: string): number =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          return db
            .query(
              "DELETE FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared'",
            )
            .run(sessionId, inverseId).changes;
        })
        .immediate(),
    // Downgrade only: it cannot resurrect a retired chat's rows, so its retry never loops on one.
    // A prepared modify keeps only the inverse of the calls it recorded (#5520), and of every message
    // `confirmed` names: Google confirmed it changed, though its own record may be missing (#5592).
    markInverseUnknown: (
      sessionId: string,
      inverseId: string,
      confirmed: readonly string[] = [],
    ): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          const known = z.array(id).max(25).parse(confirmed);
          const prepared = db
            .query(
              "SELECT inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared' AND operation='gmail.modify'",
            )
            .get(sessionId, inverseId) as { inverse_json: string } | null;
          const unknown = prepared
            ? unknownGmailModifyInverse(JSON.parse(prepared.inverse_json), known)
            : null;
          db.query(
            "UPDATE google_inverses SET state='unknown', inverse_json=coalesce(?,inverse_json) WHERE session_id=? AND inverse_id=?",
          ).run(unknown ? JSON.stringify(unknown) : null, sessionId, inverseId);
        })
        .immediate(),
    /**
     * A draft write Google answered with an id whose draft could not be verified
     * (#4213), or one Google confirmed whose confirmation here failed (#5577):
     * unknown, so never executable, with that id kept as its known target.
     * Downgrade only, like `markInverseUnknown`.
     */
    markInverseUnverified: (sessionId: string, inverseId: string, draftId: string): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          const target = z.string().regex(GMAIL_DRAFT_ID_PATTERN).parse(draftId);
          db.query(`UPDATE google_inverses SET state='unknown', inverse_json=json_set(inverse_json,'$.result',json(?))
        WHERE session_id=? AND inverse_id=? AND operation='gmail.draft.save' AND state<>'confirmed'`).run(
            JSON.stringify({ id: target, verified: false }),
            sessionId,
            inverseId,
          );
        })
        .immediate(),
    pruneExpiredInverses: (now: number): number =>
      db
        .transaction(() => {
          clock.parse(now);
          // Removal cannot resurrect authority or content; it also cleans retired leftovers. An unknown
          // row is the record that a change may have happened, so expiry ends only its undo (#5577). A
          // running undo settles its own row first (#4217), and so does a write still in flight: on a
          // running host a prepared row is that write's, since start-up settled every one a stopped
          // process left (#5128).
          return db
            .query(
              "DELETE FROM google_inverses WHERE expires_at<=? AND state NOT IN ('unknown','undoing','prepared')",
            )
            .run(now).changes;
        })
        .immediate(),
    /**
     * Undo (#4217): one undo call claims a confirmed, live inverse. Exactly one
     * of two concurrent claims wins; the other, and a claim of an inverse that
     * is used, unknown, running or expired, answers false. A claimed inverse is
     * never offered or claimed again until the undo releases it.
     */
    claimInverseUndo: (sessionId: string, inverseId: string, callId: string): boolean =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          const undo = undoSchema.parse({
            call_id: callId,
            started_at: Date.now(),
            dispatching: false,
          });
          return (
            db
              .query(`UPDATE google_inverses SET state='undoing', inverse_json=json_set(inverse_json,'$.undo',json(?))
        WHERE session_id=? AND inverse_id=? AND state='confirmed' AND expires_at>?`)
              .run(JSON.stringify(undo), sessionId, inverseId, Date.now()).changes === 1
          );
        })
        .immediate(),
    /** Durable before the undo's first request: from here, a process that stops leaves it unknown (#4217). */
    markUndoDispatching: (sessionId: string, inverseId: string, callId: string): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          const changed = db
            .query(`UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.undo.dispatching',json('true'))
        WHERE session_id=? AND inverse_id=? AND state='undoing' AND json_extract(inverse_json,'$.undo.call_id')=?`)
            .run(sessionId, inverseId, callId);
          if (changed.changes !== 1) throw new Error("Google undo is not claimed by this call");
        })
        .immediate(),
    /**
     * An undo that sent Google nothing that can have run: the inverse is
     * confirmed again, exactly as it was. Only the claiming call releases, and,
     * like send-lock cleanup, a retired chat's row too.
     */
    releaseInverseUndo: (sessionId: string, inverseId: string, callId: string): number =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          return db
            .query(`UPDATE google_inverses SET state='confirmed', inverse_json=json_remove(inverse_json,'$.undo')
        WHERE session_id=? AND inverse_id=? AND state='undoing' AND json_extract(inverse_json,'$.undo.call_id')=?`)
            .run(sessionId, inverseId, callId).changes;
        })
        .immediate(),
    /**
     * An undo that reached Google settles its inverse as used, never to run
     * again (#4217): `undone` when Google confirmed it (a partial one keeps
     * which targets were and were not restored), or `unknown` when a request
     * that may have run lost its answer, kept past its expiry as the record of
     * what may have changed (#5577). The snapshot goes either way: nothing
     * will restore it. A row its chat's deletion already removed leaves
     * nothing to settle.
     */
    settleInverseUndo: (
      sessionId: string,
      inverseId: string,
      callId: string,
      rawOutcome: GoogleUndoSettlement,
    ): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          const outcome = settlementSchema.parse(rawOutcome);
          const row = db
            .query(
              "SELECT state,json_extract(inverse_json,'$.undo') AS undo FROM google_inverses WHERE session_id=? AND inverse_id=?",
            )
            .get(sessionId, inverseId) as { state: string; undo: string | null } | null;
          if (!row) return;
          const claim = row.undo === null ? null : undoSchema.safeParse(JSON.parse(row.undo));
          if (row.state !== "undoing" || !claim?.success || claim.data.call_id !== callId)
            throw new Error("Google undo is not claimed by this call");
          const undo = undoSchema.parse({ ...claim.data, ...outcome, at: Date.now() });
          db.query(
            `UPDATE google_inverses SET state=?, snapshot=NULL, inverse_json=json_set(inverse_json,'$.undo',json(?)) WHERE session_id=? AND inverse_id=?`,
          ).run(
            outcome.outcome === "done" ? "undone" : "unknown",
            JSON.stringify(undo),
            sessionId,
            inverseId,
          );
        })
        .immediate(),
  };
}

export function createGoogleStateWrites(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    acquireSendLock: (lock: GoogleSendLock) => call("acquireSendLock", lock),
    releaseSendLock: (sessionId: string, cardId: string, requireLive = false) =>
      call("releaseSendLock", sessionId, cardId, requireLive),
    clearSendLocksAtHostStart: () => call("clearSendLocksAtHostStart"),
    commitGoogleDecision: (event: GoogleDecisionEvent, inverse: GoogleInversePrepared | null) =>
      call("commitGoogleDecision", event, inverse),
    confirmInverse: (sessionId: string, inverseId: string, result?: GoogleInverseResult) =>
      call("confirmInverse", sessionId, inverseId, result),
    inverseState: (sessionId: string, inverseId: string) =>
      call("inverseState", sessionId, inverseId),
    narrowInverse: (sessionId: string, inverseId: string, inverse: Record<string, unknown>) =>
      call("narrowInverse", sessionId, inverseId, inverse),
    recordInverseChange: (sessionId: string, inverseId: string, messageId: string) =>
      call("recordInverseChange", sessionId, inverseId, messageId),
    settleInterruptedInversesAtHostStart: () => call("settleInterruptedInversesAtHostStart"),
    withdrawInverse: (sessionId: string, inverseId: string) =>
      call("withdrawInverse", sessionId, inverseId),
    markInverseUnknown: (sessionId: string, inverseId: string, confirmed?: readonly string[]) =>
      call("markInverseUnknown", sessionId, inverseId, confirmed),
    markInverseUnverified: (sessionId: string, inverseId: string, draftId: string) =>
      call("markInverseUnverified", sessionId, inverseId, draftId),
    pruneExpiredInverses: (now: number) => call("pruneExpiredInverses", now),
    claimInverseUndo: (sessionId: string, inverseId: string, callId: string) =>
      call("claimInverseUndo", sessionId, inverseId, callId),
    markUndoDispatching: (sessionId: string, inverseId: string, callId: string) =>
      call("markUndoDispatching", sessionId, inverseId, callId),
    releaseInverseUndo: (sessionId: string, inverseId: string, callId: string) =>
      call("releaseInverseUndo", sessionId, inverseId, callId),
    settleInverseUndo: (
      sessionId: string,
      inverseId: string,
      callId: string,
      outcome: GoogleUndoSettlement,
    ) => call("settleInverseUndo", sessionId, inverseId, callId, outcome),
  };
}

/** Only a current, live card owns a draft; old epochs never confer authority. */
export function isDraftSendLocked(
  db: Database,
  brainId: string,
  account: string,
  draftId: string,
  hostEpoch: string,
  now: number,
): boolean {
  return !!db
    .query(
      `SELECT 1 FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=? AND host_epoch=? AND expires_at>?`,
    )
    .get(brainId, account, draftId, hostEpoch, now);
}
