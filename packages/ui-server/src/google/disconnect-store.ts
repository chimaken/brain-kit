/**
 * The host's Google disconnect records in `ui.db` (#5124), run on the write
 * worker: the content-free mark each chat gets at its first Google result of
 * either view (`google_chat_markers`, migration 109), each chat deletion a
 * disconnect started (`google_disconnect_deletions`, migration 109, #5571),
 * and the purge of each G1b host store that holds data from the account.
 * Kept apart from `./disconnect.ts` so the write worker loads no Google
 * transport or token code.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive, unfinishedChatRetirements, type ChatRetirementStatus } from "../ws/chat-lifecycle.js";

/** The host stores the purge empties at G1b, in order. A chat the owner keeps keeps its own rows in the chat-scoped ones. */
export const GOOGLE_HOST_STORES = ["google_read_grants", "google_read_answers", "google_read_items", "google_read_item_gaps", "google_note_prints", "google_call_events"] as const;
export type GoogleHostStore = typeof GOOGLE_HOST_STORES[number];

/** How each store is emptied: `keep` holds the chats whose own rows stay. Authority and audit go whatever is kept. */
const STORE_SQL: Readonly<Record<GoogleHostStore, { table: string; where: string; chatScoped: boolean }>> = {
  // Session read authority: void on disconnect, whatever chat it belongs to.
  google_read_grants: { table: "google_read_grants", where: "1=1", chatScoped: false },
  // The answered dialog shows Google's message in its chat: kept with a kept chat.
  google_read_answers: { table: "google_read_answers", where: "1=1", chatScoped: true },
  google_read_items: { table: "google_read_items", where: "1=1", chatScoped: true },
  google_read_item_gaps: { table: "google_read_item_gaps", where: "1=1", chatScoped: true },
  // The note rule's record (#5126): a kept chat keeps its own, so a whole mail it holds still asks before it enters a note.
  google_note_prints: { table: "google_note_prints", where: "1=1", chatScoped: true },
  // Audit lines of host Google calls. The `google_result` taint stays: it holds no Google value, and a kept chat's writes still ask.
  google_call_events: { table: "governance_events", where: "kind='google_call'", chatScoped: false },
};

const id = z.string().min(1).max(2048);
const ids = z.array(id).max(10_000);

export const url = import.meta.url;
export function setup(db: Database) {
  const scoped = (store: GoogleHostStore) => {
    const { table, where, chatScoped } = STORE_SQL[store];
    return { table, clause: chatScoped ? `${where} AND session_id NOT IN (SELECT value FROM json_each(?))` : where, chatScoped };
  };
  return {
    /** Marks a live chat as holding Google data, once; a retired chat refuses. */
    mark(sessionId: string, at: number): void {
      id.parse(sessionId); z.number().int().nonnegative().parse(at);
      db.transaction(() => {
        assertLive(db, [["session", sessionId]]);
        db.query("INSERT INTO google_chat_markers (session_id, marked_at) VALUES (?, ?) ON CONFLICT(session_id) DO NOTHING").run(sessionId, at);
      }).immediate();
    },
    /** Records a chat deletion as a disconnect's own, before the disconnect starts it (#5571). Content-free: an operation and a chat id. */
    started(operationId: string, sessionId: string, at: number): void {
      id.parse(operationId); id.parse(sessionId); z.number().int().nonnegative().parse(at);
      db.query("INSERT INTO google_disconnect_deletions (operation_id, session_id, started_at) VALUES (?, ?, ?)").run(operationId, sessionId, at);
    },
    /** Empties one store but the kept chats' own rows; answers how many rows it should have removed remain. */
    purge(store: GoogleHostStore, keep: string[]): number {
      z.enum(GOOGLE_HOST_STORES).parse(store); ids.parse(keep);
      const { table, clause, chatScoped } = scoped(store);
      const args = chatScoped ? [JSON.stringify(keep)] : [];
      return db.transaction(() => {
        db.query(`DELETE FROM ${table} WHERE ${clause}`).run(...args);
        return (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${clause}`).get(...args) as { n: number }).n;
      }).immediate();
    },
  };
}

/** One marked chat as the owner reviews it. */
export interface GoogleMarkedChat { sessionId: string; title: string | null; markedAt: string }

/**
 * The operation key every chat deletion a Google disconnect starts carries. A
 * name only: any caller can choose such an id on the public route, so a
 * deletion is a disconnect's own only when `google_disconnect_deletions`
 * recorded it (#5571).
 */
export const GOOGLE_DISCONNECT_OPERATION_PREFIX = "google-disconnect:";

/** A chat an earlier disconnect retired whose cleanup has not finished: its next confirm continues it under the same operation. */
export interface GoogleUnfinishedChat { sessionId: string; operationId: string; cleanup: Exclude<ChatRetirementStatus, "removed"> }

/** Every chat a disconnect retired whose cleanup is not yet confirmed by each store, oldest first. Content-free. */
export function googleUnfinishedChats(db: Database): GoogleUnfinishedChat[] {
  // Only the deletions a disconnect recorded as its own (#5571): an operation id alone proves nothing.
  const own = new Set((db.query("SELECT operation_id AS id FROM google_disconnect_deletions").all() as { id: string }[]).map(row => row.id));
  // A disconnect retires a chat by its session, so the lifecycle is named by that session.
  return unfinishedChatRetirements(db).flatMap(retirement => own.has(retirement.operationId) && retirement.cleanup !== "removed"
    ? [{ sessionId: retirement.lifecycleId, operationId: retirement.operationId, cleanup: retirement.cleanup }] : []);
}

/** Every live chat marked as holding Google data, oldest mark first. A retired chat's deletion is already under way. */
export function googleMarkedChats(db: Database): GoogleMarkedChat[] {
  return (db.query(`SELECT m.session_id AS id, m.marked_at AS at, COALESCE(s.title, s.label) AS title FROM google_chat_markers m
    LEFT JOIN sessions s ON s.id = m.session_id
    WHERE m.session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session')
    ORDER BY m.marked_at, m.session_id`).all() as { id: string; at: number; title: string | null }[])
    .map(row => ({ sessionId: row.id, title: row.title, markedAt: new Date(row.at).toISOString() }));
}

export function createGoogleDisconnectStore(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    mark: (sessionId: string, at: number) => call("mark", sessionId, at),
    started: (operationId: string, sessionId: string) => call("started", operationId, sessionId, Date.now()),
    purge: (store: GoogleHostStore, keep: string[]) => call("purge", store, keep),
    marked: () => googleMarkedChats(db),
    unfinished: () => googleUnfinishedChats(db),
  };
}
export type GoogleDisconnectStore = ReturnType<typeof createGoogleDisconnectStore>;
