/**
 * Session-only read authority. Deliberately independent of write allowances and taint.
 * The chat's Google read display state lives beside it, owned by the chat the same way:
 * the answered dialog, and the names its own Gmail results gave (#5268).
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  GOOGLE_READ_APPROVAL_ITEM_SCHEMA,
  GOOGLE_READ_OPERATIONS,
  GOOGLE_READ_ANSWERED_SCHEMA,
  type GoogleReadAnswered,
  type GoogleReadApprovalItem,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";

export const GOOGLE_READ_GRANT_LIMITS = Object.freeze({
  lifetimeMs: 24 * 60 * 60_000,
  requests: 100,
});
const id = z.string().min(1).max(2048);
const contextSchema = z.strictObject({
  sessionId: id,
  principalId: id,
  brainId: id,
  accountIdentity: id,
  hostEpoch: id,
  policyHash: id,
  now: z.number().int().nonnegative(),
  authorized: z.boolean(),
});
export type GoogleReadGrantContext = z.infer<typeof contextSchema>;
type Operation = (typeof GOOGLE_READ_OPERATIONS)[number];
interface GrantRow {
  id: string;
  session_id: string;
  principal_id: string;
  brain_id: string;
  account_identity: string;
  operation: Operation;
  host_epoch: string;
  policy_hash: string;
  granted_at: number;
  expires_at: number;
  answered_count: number;
}
const scope = (c: GoogleReadGrantContext) =>
  [c.sessionId, c.principalId, c.brainId, c.accountIdentity] as const;

/** At most this many named items are kept per chat; the oldest go first (#5268). */
export const GOOGLE_READ_ITEM_LIMITS = Object.freeze({ perSession: 1000 });
const namedItem = GOOGLE_READ_APPROVAL_ITEM_SCHEMA.options[0];
export type GoogleReadNamedItem = z.infer<typeof namedItem>;
const itemKind = z.enum(["thread", "message"]);
const itemRecord = z.strictObject({
  kind: itemKind,
  id: z.string().min(1).max(256),
  item: namedItem,
});
/** One thread or message a chat's own successful Gmail result returned, with the names it gave. */
export type GoogleReadItemRecord = z.infer<typeof itemRecord>;
/**
 * Why a chat's record may lack a name one of its results gave (review F1): a write that failed, the per-chat
 * bound dropping the oldest, or a chat that began before the record. A gap is kept for the chat's life.
 */
export const GOOGLE_READ_ITEM_GAP_CAUSES = ["record_failed", "evicted", "predates_record"] as const;
export type GoogleReadItemGapCause = (typeof GOOGLE_READ_ITEM_GAP_CAUSES)[number];
const where = "session_id=? AND principal_id=? AND brain_id=? AND account_identity=?";
/**
 * The `code` of a select refused because no matching answer was pending (#5388). The refusal writes nothing,
 * and an error's own fields cross the write worker, so the caller can tell it from a lost reply.
 */
const NOT_PENDING = "google_read_answer_not_pending";
/** Why a selected answer never left (#5576), as its record carries it. */
export type GoogleReadWithheld = NonNullable<GoogleReadAnswered["withheld"]>;
const withheldMark = GOOGLE_READ_ANSWERED_SCHEMA.shape.withheld.unwrap();

function currentPrincipal(db: Database, c: GoogleReadGrantContext): boolean {
  return (
    c.authorized &&
    !!db
      .query(`SELECT 1 FROM principals WHERE id=? AND kind IN ('owner','ambient')
    AND revoked_at IS NULL AND expires_at>?`)
      .get(c.principalId, c.now)
  );
}

export const url = import.meta.url;
export function setup(db: Database) {
  const insertGap = (
    sessionId: string,
    since: number,
    cause: GoogleReadItemGapCause,
    detail: string | null,
  ) =>
    db
      .query(
        "INSERT INTO google_read_item_gaps (session_id,since,cause,detail) VALUES(?,?,?,?) ON CONFLICT(session_id) DO NOTHING",
      )
      .run(sessionId, since, cause, detail);
  function reconcile(c: GoogleReadGrantContext): void {
    db.query(`DELETE FROM google_read_grants WHERE brain_id=? AND
      (host_epoch<>? OR policy_hash<>? OR account_identity<>? OR expires_at<=?
      OR (principal_id=? AND ?=0) OR principal_id NOT IN
        (SELECT id FROM principals WHERE kind IN ('owner','ambient') AND revoked_at IS NULL AND expires_at>?))`).run(
      c.brainId,
      c.hostEpoch,
      c.policyHash,
      c.accountIdentity,
      c.now,
      c.principalId,
      +c.authorized,
      c.now,
    );
  }
  return {
    /**
     * Runs as the host starts. Nothing in flight survives a restart, so a pending answer left now is a declined
     * read's row whose delete failed (#5388): it is removed with the old grants.
     */
    clearOldEpochs(epoch: string): void {
      id.parse(epoch);
      db.query("DELETE FROM google_read_grants WHERE host_epoch<>?").run(epoch);
      db.query("DELETE FROM google_read_answers WHERE selected=0").run();
    },
    /** Deletes every grant of the brain but `keep`: a void sent again keeps the grants written after it (#5450). */
    invalidate(brainId: string, keep: string[] = []): void {
      id.parse(brainId);
      z.array(id).parse(keep);
      db.query(
        "DELETE FROM google_read_grants WHERE brain_id=? AND id NOT IN (SELECT value FROM json_each(?))",
      ).run(brainId, JSON.stringify(keep));
    },
    reconcile(raw: GoogleReadGrantContext): void {
      const c = contextSchema.parse(raw);
      db.transaction(() => reconcile(c)).immediate();
    },
    grant(raw: GoogleReadGrantContext, operation: Operation, grantId: string): void {
      const c = contextSchema.parse(raw);
      z.enum(GOOGLE_READ_OPERATIONS).parse(operation);
      id.parse(grantId);
      db.transaction(() => {
        reconcile(c);
        if (!currentPrincipal(db, c))
          throw new Error("Google read grant requires current owner authority");
        assertLive(db, [["session", c.sessionId]]);
        db.query(`INSERT INTO google_read_grants
          (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,policy_hash,granted_at,expires_at,answered_count)
          VALUES(?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(session_id,principal_id,brain_id,account_identity,operation)
          DO UPDATE SET id=excluded.id,host_epoch=excluded.host_epoch,policy_hash=excluded.policy_hash,
            granted_at=excluded.granted_at,expires_at=excluded.expires_at,answered_count=0`).run(
          grantId,
          ...scope(c),
          operation,
          c.hostEpoch,
          c.policyHash,
          c.now,
          c.now + GOOGLE_READ_GRANT_LIMITS.lifetimeMs,
        );
      }).immediate();
    },
    reserve(raw: GoogleReadGrantContext, operation: Operation): GrantRow | null {
      const c = contextSchema.parse(raw);
      z.enum(GOOGLE_READ_OPERATIONS).parse(operation);
      return db
        .transaction(() => {
          reconcile(c);
          if (!currentPrincipal(db, c)) return null;
          assertLive(db, [["session", c.sessionId]]);
          // One atomic reservation. A failed or uncertain send is never refunded.
          return db
            .query<
              GrantRow,
              (string | number)[]
            >(`UPDATE google_read_grants SET answered_count=answered_count+1
          WHERE ${where} AND operation=? AND host_epoch=? AND policy_hash=? AND expires_at>? AND answered_count<? RETURNING *`)
            .get(
              ...scope(c),
              operation,
              c.hostEpoch,
              c.policyHash,
              c.now,
              GOOGLE_READ_GRANT_LIMITS.requests,
            );
        })
        .immediate();
    },
    end(sessionId: string, principalId: string, brainId: string, grantId: string): boolean {
      for (const value of [sessionId, principalId, brainId, grantId]) id.parse(value);
      return (
        db
          .query(
            "DELETE FROM google_read_grants WHERE session_id=? AND principal_id=? AND brain_id=? AND id=?",
          )
          .run(sessionId, principalId, brainId, grantId).changes > 0
      );
    },
    discardAnswer(sessionId: string, answerId: string): void {
      id.parse(sessionId);
      id.parse(answerId);
      db.query("DELETE FROM google_read_answers WHERE session_id=? AND id=?").run(
        sessionId,
        answerId,
      );
    },
    /** Recorded pending: nothing shows it to the owner until `selectAnswer` marks it selected (#5388). */
    recordAnswer(raw: GoogleReadAnswered): void {
      const answer = GOOGLE_READ_ANSWERED_SCHEMA.parse(raw);
      assertLive(db, [["session", answer.sessionId]]);
      db.query(
        "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES(?,?,?,?,?,0)",
      ).run(answer.id, answer.sessionId, answer.turnId, answer.at, JSON.stringify(answer));
    },
    /** Marks a pending answer selected. Unless exactly that pending row changed, throws with `NOT_PENDING`. */
    selectAnswer(sessionId: string, answerId: string): void {
      id.parse(sessionId);
      id.parse(answerId);
      assertLive(db, [["session", sessionId]]);
      if (
        db
          .query(
            "UPDATE google_read_answers SET selected=1 WHERE session_id=? AND id=? AND selected=0",
          )
          .run(sessionId, answerId).changes !== 1
      )
        throw Object.assign(new Error("Google read answer is not pending"), { code: NOT_PENDING });
    },
    /**
     * Marks a selected answer withheld (#5576): its request never left. A row the chat's deletion scrubbed
     * stays gone; the first mark stands.
     */
    withholdAnswer(sessionId: string, answerId: string, raw: GoogleReadWithheld): void {
      id.parse(sessionId);
      id.parse(answerId);
      const withheld = withheldMark.parse(raw);
      db.query(
        "UPDATE google_read_answers SET answer_json=json_set(answer_json,'$.withheld',json(?)) WHERE session_id=? AND id=? AND selected=1 AND json_extract(answer_json,'$.withheld') IS NULL",
      ).run(JSON.stringify(withheld), sessionId, answerId);
    },
    /**
     * What one successful result named; a newer result's names for the same id win. Display data only. `cut` is
     * how many of the result's records the bound left out: their gap commits with the records kept (round 3 F4).
     */
    recordItems(sessionId: string, raw: GoogleReadItemRecord[], at: number, cut = 0): void {
      id.parse(sessionId);
      z.number().int().nonnegative().parse(at);
      z.number().int().nonnegative().parse(cut);
      const records = z.array(itemRecord).max(GOOGLE_READ_ITEM_LIMITS.perSession).parse(raw);
      if (records.length === 0) return;
      db.transaction(() => {
        assertLive(db, [["session", sessionId]]);
        const upsert =
          db.query(`INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES(?,?,?,?,?)
          ON CONFLICT(session_id,kind,item_id) DO UPDATE SET seen_at=excluded.seen_at,item_json=excluded.item_json`);
        for (const record of records)
          upsert.run(sessionId, record.kind, record.id, at, JSON.stringify(record.item));
        const dropped = db
          .query(`DELETE FROM google_read_items WHERE session_id=? AND rowid NOT IN
          (SELECT rowid FROM google_read_items WHERE session_id=? ORDER BY seen_at DESC, rowid DESC LIMIT ?)`)
          .run(sessionId, sessionId, GOOGLE_READ_ITEM_LIMITS.perSession).changes;
        // In the same transaction: a dropped or cut name can never read as "not returned".
        if (cut > 0) insertGap(sessionId, at, "evicted", "result_over_bound");
        if (dropped > 0) insertGap(sessionId, at, "evicted", null);
      }).immediate();
    },
    /** Marks the chat's record incomplete; the first gap's time and cause are kept. */
    markItemGap(
      sessionId: string,
      since: number,
      cause: GoogleReadItemGapCause,
      detail: string | null,
    ): void {
      id.parse(sessionId);
      z.number().int().nonnegative().parse(since);
      z.enum(GOOGLE_READ_ITEM_GAP_CAUSES).parse(cause);
      z.string().max(64).nullable().parse(detail);
      assertLive(db, [["session", sessionId]]);
      insertGap(sessionId, since, cause, detail);
    },
  };
}

/** At most this many answered records are replayed per chat, the newest ones. */
export const GOOGLE_READ_ANSWER_REPLAY_LIMIT = 500;

/** A void whose delete has not succeeded yet (#5450): the grants written after it, and whether a retry has failed. */
type VoidMark = { after: Set<string>; retryFailed: boolean };

/**
 * An error's class and code, never its message, as `errorClass` (`read-items.ts`) does. Not imported from there:
 * the write worker loads this module, and that one would bring the Gmail item code into it.
 */
function failureClass(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return `${name}${typeof code === "string" ? `:${code}` : ""}`.slice(0, 64);
}

export function createGoogleReadGrants(
  db: Database,
  writer?: SqliteWriter,
  report?: (message: string) => void,
) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  /**
   * Answers this host has selected, or is selecting, but has not served (#5388). An id stays here from just
   * before its select until `serveAnswer`, or until a delete of its row succeeds. A select refused as not
   * pending leaves the set as it was, unless another select of the same id started after it. If the approval
   * declines the read and the delete fails, the id stays until the process ends. After a restart the selected
   * row is shown again, as an answered read.
   */
  const withheld = new Set<string>();
  /** The latest select started for each id while one is on its way, so a refusal undoes only its own hold. */
  const selecting = new Map<string, number>();
  let selects = 0;
  /**
   * Grants this host has withdrawn (#5433): written, but the approval that wrote them declined its read. Their
   * row can stay when its end fails, so `list` and `reserve` skip these ids for every caller of this store. An
   * id leaves once an end deletes its row. Otherwise it stays until the process ends: ids are never reused, so
   * one whose row is gone skips nothing. Even with every write working, a credential change during a grant's
   * write leaves one id here: the void deletes the row first, so the end finds none. Nothing removes those ids
   * before the process ends. After a restart the grant's old epoch keeps it unusable and unlisted. Host start
   * deletes the row, or the first reconcile after it does when that cleanup fails.
   */
  const withdrawn = new Set<string>();
  /**
   * Brains whose grants this host has voided, while no delete of them has succeeded yet (#5450). `list` and
   * `reserve` skip every grant of such a brain except those in `after`. A void is marked before its delete is
   * sent, and each grant write adds its id to `after` before it is sent. The write worker runs calls in the order
   * they are sent, so a grant sent before the void is written before its delete runs: the delete removes it, or it
   * stays hidden when the delete fails. A grant sent after the void is written after the delete and stays usable.
   * A failed void is sent again by the next `reconcile`, keeping `after`. The mark ends when a delete succeeds, or
   * with the process: after a restart the old epoch keeps the grants unusable and unlisted.
   */
  const voided = new Map<string, VoidMark>();
  /**
   * Served answers whose request never left (#5576), by id: not the unserved answers `withheld` hides, but ones
   * the owner was shown. Each is marked here before its row's mark is sent, so a replay draws it withheld while
   * that write is on its way, or after it failed; it leaves once the write succeeds. A failed mark is reported,
   * and stays until the process ends: after a restart that row replays as answered (the residual).
   */
  const withheldMarks = new Map<string, GoogleReadWithheld>();
  const hidden = (brainId: string, grantId: string) => {
    const mark = voided.get(brainId);
    return !!mark && !mark.after.has(grantId);
  };
  /** A later void of the same brain replaces the mark, so only the latest one's success ends it. */
  const unmark = (brainId: string, mark: VoidMark) => {
    if (voided.get(brainId) === mark) voided.delete(brainId);
  };
  /** A report that fails changes nothing. */
  const tell = (message: string) => {
    try {
      report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  return {
    clearOldEpochs: (epoch: string) => call("clearOldEpochs", epoch),
    /** Hides the brain's grants before the delete is sent, so they stay hidden when it fails. */
    invalidate: async (brainId: string) => {
      const mark: VoidMark = { after: new Set<string>(), retryFailed: false };
      voided.set(brainId, mark);
      try {
        await call("invalidate", brainId);
      } catch (error) {
        tell(
          `Google read grants the host voided could not be deleted (${failureClass(error)}); they stay hidden, and the next check deletes them again.`,
        );
        throw error;
      }
      unmark(brainId, mark);
    },
    reconcile: async (c: GoogleReadGrantContext) => {
      const mark = voided.get(c.brainId);
      // A failed void is sent again. If it fails again, its grants stay hidden and the next check tries again.
      // That is said once per void, so a fault that lasts does not fill the log.
      if (mark) {
        await call("invalidate", c.brainId, [...mark.after]).then(
          () => unmark(c.brainId, mark),
          (error: unknown) => {
            if (mark.retryFailed) return;
            mark.retryFailed = true;
            tell(
              `Google read grants the host voided still could not be deleted (${failureClass(error)}); they stay hidden, and each check tries again.`,
            );
          },
        );
      }
      await call("reconcile", c);
    },
    grant: (c: GoogleReadGrantContext, operation: Operation, grantId: string) => {
      voided.get(c.brainId)?.after.add(grantId);
      return call("grant", c, operation, grantId);
    },
    /** A withdrawn or voided grant answers nothing, even though its reservation was counted. */
    reserve: async (c: GoogleReadGrantContext, operation: Operation) => {
      const grant = await call("reserve", c, operation);
      return grant && !withdrawn.has(grant.id) && !hidden(grant.brain_id, grant.id) ? grant : null;
    },
    /** Called before the end of a grant the approval declined, so the grant is skipped even if the end fails. */
    withdraw(grantId: string): void {
      withdrawn.add(grantId);
    },
    end: async (sessionId: string, principalId: string, brainId: string, grantId: string) => {
      const ended = await call("end", sessionId, principalId, brainId, grantId);
      // Only a delete proves the row is gone. An end that matched no row says nothing about a row elsewhere.
      if (ended) withdrawn.delete(grantId);
      return ended;
    },
    discardAnswer: async (sessionId: string, answerId: string) => {
      await call("discardAnswer", sessionId, answerId);
      withheld.delete(answerId);
    },
    recordAnswer: (answer: GoogleReadAnswered) => call("recordAnswer", answer),
    /** Withheld from the owner until `serveAnswer`: its commit can succeed even when its reply is lost. */
    selectAnswer: async (sessionId: string, answerId: string) => {
      const held = withheld.has(answerId);
      const mine = ++selects;
      selecting.set(answerId, mine);
      withheld.add(answerId);
      try {
        await call("selectAnswer", sessionId, answerId);
      } catch (error) {
        // Refused, so this call selected nothing: an answer already served stays served. Any other failure may
        // follow a commit whose reply was lost, and a later select of the same id may have committed, so in
        // either case the answer stays withheld.
        if (
          (error as { code?: unknown } | null)?.code === NOT_PENDING &&
          !held &&
          selecting.get(answerId) === mine
        )
          withheld.delete(answerId);
        throw error;
      } finally {
        if (selecting.get(answerId) === mine) selecting.delete(answerId);
      }
    },
    /** The approval's last check passed after the select: the owner may now see the answer. */
    serveAnswer(answerId: string): void {
      withheld.delete(answerId);
    },
    /** A served answer's request never left (#5576): marked in memory at once, then on its row. */
    withholdAnswer: async (sessionId: string, answerId: string, mark: GoogleReadWithheld) => {
      if (!withheldMarks.has(answerId)) withheldMarks.set(answerId, mark);
      try {
        await call("withholdAnswer", sessionId, answerId, withheldMarks.get(answerId)!);
      } catch (error) {
        tell(
          `A Google read answer that never left could not be marked withheld (${failureClass(error)}); it shows as withheld until the host restarts.`,
        );
        throw error;
      }
      withheldMarks.delete(answerId);
    },
    recordItems: (sessionId: string, items: GoogleReadItemRecord[], at: number, cut = 0) =>
      call("recordItems", sessionId, items, at, cut),
    /**
     * The names this chat's own results gave `itemId` (#5268) from its saved record: `not_returned` when no saved
     * row names it and no gap is saved; `unavailable` when a saved gap exists (review F1). A gap still held in
     * memory is the caller's to add (`itemFor`). Throws when the record cannot be read (a retired chat, an
     * unreadable row): the caller then says it cannot name the mail.
     */
    item(sessionId: string, kind: "thread" | "message", itemId: string): GoogleReadApprovalItem {
      id.parse(sessionId);
      itemKind.parse(kind);
      assertLive(db, [["session", sessionId]]);
      const row = db
        .query<{ item_json: string }, [string, string, string]>(
          "SELECT item_json FROM google_read_items WHERE session_id=? AND kind=? AND item_id=?",
        )
        .get(sessionId, kind, itemId);
      if (row) return namedItem.parse(JSON.parse(row.item_json));
      // A missing row reads as not returned only while no gap is saved; `itemFor` adds the one held in memory.
      const gap = db
        .query<{ cause: string }, [string]>(
          "SELECT cause FROM google_read_item_gaps WHERE session_id=?",
        )
        .get(sessionId);
      return { known: false, reason: gap ? "unavailable" : "not_returned" };
    },
    markItemGap: (
      sessionId: string,
      since: number,
      cause: GoogleReadItemGapCause,
      detail: string | null,
    ) => call("markItemGap", sessionId, since, cause, detail),
    list(raw: GoogleReadGrantContext) {
      const c = contextSchema.parse(raw);
      if (!currentPrincipal(db, c)) return [];
      assertLive(db, [["session", c.sessionId]]);
      return db
        .query<GrantRow, (string | number)[]>(`SELECT * FROM google_read_grants WHERE ${where}
        AND host_epoch=? AND policy_hash=? AND expires_at>? AND answered_count<? ORDER BY granted_at,id`)
        .all(...scope(c), c.hostEpoch, c.policyHash, c.now, GOOGLE_READ_GRANT_LIMITS.requests)
        .filter((row) => !withdrawn.has(row.id) && !hidden(row.brain_id, row.id))
        .map((row) => ({
          id: row.id,
          operation: row.operation,
          grantedAt: row.granted_at,
          expiresAt: row.expires_at,
          answeredCount: row.answered_count,
          limit: GOOGLE_READ_GRANT_LIMITS.requests,
        }));
    },
    /**
     * The chat's newest answered records, oldest first. They are display data only, so a
     * record that no longer parses is skipped and reported rather than failing the chat.
     * Only selected answers this host does not withhold are served; both are filtered
     * before the limit, so a pending or withheld row never takes a served one's place.
     * A served answer whose request never left carries its mark (#5576), from its row or,
     * while that row's mark is on its way or failed, from memory.
     */
    answers(sessionId: string): GoogleReadAnswered[] {
      id.parse(sessionId);
      assertLive(db, [["session", sessionId]]);
      const rows = db
        .query<
          { id: string; answer_json: string },
          [string, string, number]
        >(`SELECT id, answer_json FROM google_read_answers
        WHERE session_id=? AND selected=1 AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY at DESC, id DESC LIMIT ?`)
        .all(sessionId, JSON.stringify([...withheld]), GOOGLE_READ_ANSWER_REPLAY_LIMIT)
        .reverse();
      const answers: GoogleReadAnswered[] = [];
      let skipped = 0;
      for (const row of rows) {
        let parsed: ReturnType<typeof GOOGLE_READ_ANSWERED_SCHEMA.safeParse> | undefined;
        try {
          parsed = GOOGLE_READ_ANSWERED_SCHEMA.safeParse(JSON.parse(row.answer_json));
        } catch {
          parsed = undefined;
        }
        if (parsed?.success && parsed.data.id === row.id && parsed.data.sessionId === sessionId) {
          const mark = withheldMarks.get(row.id);
          answers.push(
            mark && !parsed.data.withheld ? { ...parsed.data, withheld: mark } : parsed.data,
          );
        } else skipped++;
      }
      if (skipped)
        try {
          report?.(`${skipped} unreadable Google read answer record(s) skipped for a chat`);
        } catch {
          /* Dropped. */
        }
      return answers;
    },
  };
}
export type GoogleReadGrants = ReturnType<typeof createGoogleReadGrants>;
