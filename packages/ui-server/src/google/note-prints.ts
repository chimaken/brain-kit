/**
 * The Google note rule's record of each chat's results in `ui.db` (#5126,
 * `google_note_prints`, migration 110), written on the write worker and read
 * on the reader: content-free hashes only (`./note-rule.ts`). It survives a
 * restart, so the rule still holds in a chat reopened later. Chat deletion
 * removes a chat's rows (`../ws/chat-store-cleanup.ts`), and disconnect
 * purges every chat's but a kept one's (`./disconnect-store.ts`).
 *
 * Coverage (review F4). A chat's record is only as good as its coverage, so
 * the record says which it has:
 *
 * - `covered`: the record began with the chat's first Google result and holds
 *   every result delivered since. Kept before the chat is marked as holding
 *   Google data, so a marked chat without it is a gap.
 * - `gap` (keyed by its cause): what the record lacks cannot be known. Migration
 *   110 marks every chat that held Google data before the record existed
 *   (`predates_record`); the gate marks a chat whose record it found missing
 *   (`record_missing`) or damaged (`record_malformed`); a result whose prints
 *   the record has no room for marks it full (`record_full`). A gap stays for
 *   the chat's life: a later result covers what it returns, never what came
 *   before.
 *
 * Bound (#5612). A chat's record holds at most
 * {@link GOOGLE_NOTE_RECORD_LIMITS} ids and bodies, the most Gmail items the
 * chat's read-item record names (`GOOGLE_READ_ITEM_LIMITS`, `./read-grants.ts`).
 * A full record never evicts: what it already holds stays, a result's prints
 * that find no room are not kept, and the chat is marked `record_full` in the
 * same transaction, so its coverage is unknown from then on and only that
 * chat's writes ask the owner. The mark is the overflowing commit's own row:
 * a result withheld after its commit takes it back with the rest, unless
 * another delivered commit overflowed too, which leaves the row shared.
 *
 * A result's rows are committed only once it is delivered (review F5), each
 * under the commit's own token (`owner`); a row another commit also holds
 * keeps no owner. Taking a commit back removes exactly the rows it alone
 * added, so an earlier result's record stays whole.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import type { GoogleNotePrints, NoteRecord } from "./note-rule.js";
import { GOOGLE_READ_ITEM_LIMITS } from "./read-grants.js";

const sessionId = z.string().min(1).max(2048);
const at = z.number().int().nonnegative();
const owner = z.uuid();
const hash = z.string().regex(/^[0-9a-f]{32,64}$/);
const prints = z.strictObject({
  content: z.boolean(),
  ids: z.array(hash).max(10_000),
  // Base64 of whole 8-byte windows; a body's are bounded by the model's 32 KiB cap.
  bodies: z.array(z.strictObject({ key: hash, windows: z.string().max(4_000_000) })).max(1_000),
});

/** Why a chat's coverage is unknown. */
export const GOOGLE_NOTE_GAP_CAUSES = [
  "predates_record",
  "record_missing",
  "record_malformed",
  "record_full",
] as const;
export type GoogleNoteGapCause = (typeof GOOGLE_NOTE_GAP_CAUSES)[number];

/**
 * The most Gmail ids and message bodies one chat's record holds (#5612): as
 * many as the chat's read-item record names Gmail items
 * (`GOOGLE_READ_ITEM_LIMITS.perSession`, 1,000). Past that, that record too
 * is no longer whole (its `evicted` gap), so a chat that read more is one
 * Brain no longer fully accounts for. A body's windows are bounded by the
 * 32,768 characters the model is given of it (`GMAIL_LIMITS.messageBodyChars`):
 * at most 16,345 windows, 128 KiB, and about 2.4 KiB for a mail of 300 words.
 */
export const GOOGLE_NOTE_RECORD_LIMITS = Object.freeze({
  ids: GOOGLE_READ_ITEM_LIMITS.perSession,
  bodies: GOOGLE_READ_ITEM_LIMITS.perSession,
});

export const url = import.meta.url;
export function setup(db: Database) {
  const insert = (
    chat: string,
    kind: string,
    key: string,
    windows: Uint8Array | null,
    when: number,
    by: string | null,
  ) =>
    db
      .query(
        "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(chat, kind, key, windows, when, by);
  return {
    /** The chat's record covers its results from here on; kept once, before the chat is marked. A retired chat refuses. */
    cover(chat: string, when: number): void {
      sessionId.parse(chat);
      at.parse(when);
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        insert(chat, "covered", "", null, when, null);
      }).immediate();
    },
    /**
     * Keeps one delivered result's prints, in one transaction, under the
     * commit's `token`. A row another commit already holds is shared and
     * keeps no owner from then on. A print the chat's record has no room for
     * (`GOOGLE_NOTE_RECORD_LIMITS`) is not kept, nothing already kept is
     * evicted, and the chat is marked `record_full` under the same token: the
     * mark is this commit's, shared like any row when another commit
     * overflowed too (#5612). A retired chat refuses.
     */
    record(chat: string, given: unknown, when: number, token: string): void {
      sessionId.parse(chat);
      at.parse(when);
      owner.parse(token);
      const value = prints.parse(given);
      const upsert =
        db.query(`INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (session_id, kind, key) DO UPDATE SET owner = NULL`);
      const held = db.query(
        "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id = ? AND kind = ?",
      );
      const kept = db.query(
        "SELECT 1 FROM google_note_prints WHERE session_id = ? AND kind = ? AND key = ?",
      );
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        const rooms = {
          id: {
            held: (held.get(chat, "id") as { n: number }).n,
            limit: GOOGLE_NOTE_RECORD_LIMITS.ids,
          },
          body: {
            held: (held.get(chat, "body") as { n: number }).n,
            limit: GOOGLE_NOTE_RECORD_LIMITS.bodies,
          },
        };
        let full = false;
        /** Keeps one print: one the record already holds is shared, a new one only while there is room. */
        const keep = (kind: "id" | "body", key: string, windows: Uint8Array | null) => {
          const room = rooms[kind];
          if (kept.get(chat, kind, key)) upsert.run(chat, kind, key, windows, when, token);
          else if (room.held < room.limit) {
            upsert.run(chat, kind, key, windows, when, token);
            room.held++;
          } else full = true;
        };
        if (value.content) upsert.run(chat, "content", "", null, when, token);
        for (const id of value.ids) keep("id", id, null);
        for (const body of value.bodies) {
          const windows = Buffer.from(body.windows, "base64");
          if (windows.length === 0 || windows.length % 8 !== 0)
            throw new Error("A body's prints must be whole 8-byte windows.");
          keep("body", body.key, windows);
        }
        // In the same transaction: a print with no room is never read as "no mail" (#5612). The mark is this
        // commit's, so taking it back takes the mark too; one another commit's overflow already holds is
        // shared, and stays while either result is delivered.
        if (full) upsert.run(chat, "gap", "record_full", null, when, token);
      }).immediate();
    },
    /**
     * Takes back exactly the rows one commit alone added: its result was
     * withheld after all. A full mark only its overflow made goes with them
     * (#5612); one another delivered commit's overflow shares stays.
     */
    forget(chat: string, token: string): void {
      sessionId.parse(chat);
      owner.parse(token);
      db.query("DELETE FROM google_note_prints WHERE session_id = ? AND owner = ?").run(
        chat,
        token,
      );
    },
    /** Marks the chat's coverage unknown, once per cause. A retired chat refuses. */
    markGap(chat: string, cause: string, when: number): void {
      sessionId.parse(chat);
      z.enum(GOOGLE_NOTE_GAP_CAUSES).parse(cause);
      at.parse(when);
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        insert(chat, "gap", cause, null, when, null);
      }).immediate();
    },
  };
}

/** What the gate reads first about a chat: four primary-key lookups, each a miss for a chat with no Google data. */
export interface GoogleNoteState {
  /** The chat is marked as holding Google data (#5124's marker). */
  marked: boolean;
  /** The record covers the chat's results since its first. */
  covered: boolean;
  /** The chat received a content result. */
  content: boolean;
  /** Every recorded reason its coverage is unknown, in order, each once; a row naming no known cause reads as `record_malformed` (#5612). */
  gaps: GoogleNoteGapCause[];
}

/** The state lookup, one statement: shown so a test can check it reads primary keys alone. */
export const GOOGLE_NOTE_STATE_SQL = `SELECT
  EXISTS (SELECT 1 FROM google_chat_markers WHERE session_id = ?1) AS marked,
  EXISTS (SELECT 1 FROM google_note_prints WHERE session_id = ?1 AND kind = 'covered' AND key = '') AS covered,
  EXISTS (SELECT 1 FROM google_note_prints WHERE session_id = ?1 AND kind = 'content' AND key = '') AS content,
  (SELECT json_group_array(key) FROM google_note_prints WHERE session_id = ?1 AND kind = 'gap') AS gaps`;

export function googleNoteState(db: Database, chat: string): GoogleNoteState {
  const row = db.query(GOOGLE_NOTE_STATE_SQL).get(chat) as {
    marked: number;
    covered: number;
    content: number;
    gaps: string;
  };
  const gaps = new Set<GoogleNoteGapCause>();
  for (const key of JSON.parse(row.gaps) as unknown[])
    gaps.add(
      typeof key === "string" && (GOOGLE_NOTE_GAP_CAUSES as readonly string[]).includes(key)
        ? (key as GoogleNoteGapCause)
        : "record_malformed",
    );
  return {
    marked: row.marked === 1,
    covered: row.covered === 1,
    content: row.content === 1,
    gaps: GOOGLE_NOTE_GAP_CAUSES.filter((cause) => gaps.has(cause)),
  };
}

/** The chat's record as the rule reads it, and whether any row of it was damaged: such a row is left out and the chat's coverage is unknown. */
export interface GoogleNoteRecordRead extends NoteRecord {
  malformed: boolean;
}

const ID_KEY = /^[0-9a-f]{32}$/,
  BODY_KEY = /^[0-9a-f]{64}$/;

/** The chat's ids and body fingerprints; a damaged row (NULL, empty or ragged windows, a key of the wrong shape) is reported, never read as no mail. */
export function googleNoteRecord(db: Database, chat: string): GoogleNoteRecordRead {
  const rows = db
    .query(
      "SELECT kind, key, windows FROM google_note_prints WHERE session_id = ? AND kind IN ('id', 'body')",
    )
    .all(chat) as { kind: "id" | "body"; key: unknown; windows: unknown }[];
  const ids = new Set<string>(),
    bodies: Uint8Array[] = [];
  let malformed = false;
  for (const row of rows) {
    if (row.kind === "id") {
      if (typeof row.key === "string" && ID_KEY.test(row.key)) ids.add(row.key);
      else malformed = true;
    } else if (
      typeof row.key === "string" &&
      BODY_KEY.test(row.key) &&
      row.windows instanceof Uint8Array &&
      row.windows.byteLength > 0 &&
      row.windows.byteLength % 8 === 0
    ) {
      bodies.push(row.windows);
    } else malformed = true;
  }
  return { ids, bodies, malformed };
}

export function createGoogleNotePrints(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    cover: (chat: string, when: number) => call("cover", chat, when),
    /** Commits a delivered result's prints; resolves the undo that takes back what this commit alone added. */
    record: async (
      chat: string,
      value: GoogleNotePrints,
      when: number,
    ): Promise<() => Promise<void>> => {
      const token = randomUUID();
      await call(
        "record",
        chat,
        {
          content: value.content,
          ids: value.ids,
          bodies: value.bodies.map((body) => ({
            key: body.key,
            windows: body.windows.toString("base64"),
          })),
        },
        when,
        token,
      );
      return () => call("forget", chat, token);
    },
    markGap: (chat: string, cause: GoogleNoteGapCause) => call("markGap", chat, cause, Date.now()),
    state: (chat: string) => googleNoteState(db, chat),
    load: (chat: string) => googleNoteRecord(db, chat),
  };
}
export type GoogleNotePrintStore = ReturnType<typeof createGoogleNotePrints>;
