/**
 * The host's Google disconnect records in `ui.db` (#5124), run on the write
 * worker: the content-free mark each chat gets at its first Google result of
 * either view, one per Google account whose data it holds
 * (`google_chat_markers`, migration 110; #5547), each chat deletion a
 * disconnect started (`google_disconnect_deletions`, migration 110, #5571),
 * and the purge of each G1b host store that holds data from the account, the
 * account's training confirmations included, and of each G2 write store that
 * holds the account's rows (#5128). Kept apart from `./disconnect.ts` so the
 * write worker loads no Google transport or token code.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { GOOGLE_TRAINING_LIMITS } from "@schlessera/brain-ui-sdk/tool-contracts";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import {
  assertLive,
  unfinishedChatRetirements,
  type ChatRetirementStatus,
} from "../ws/chat-lifecycle.js";

/**
 * The host stores the purge empties at G1b, in order. A chat the owner keeps keeps its own rows in the chat-scoped
 * ones. The training confirmations go last (#5547): every one for the disconnected account, so a reconnect warns again.
 */
export const GOOGLE_HOST_STORES = [
  "google_read_grants",
  "google_read_answers",
  "google_read_items",
  "google_read_item_gaps",
  "google_note_prints",
  "google_call_events",
  "google_training_confirmations",
] as const;
export type GoogleHostStore = (typeof GOOGLE_HOST_STORES)[number];

/**
 * How each store is emptied: `keep` holds the chats whose own rows stay. Authority and audit go whatever is kept. An
 * account-scoped store loses the disconnected account's rows, or every row when the account is unknown.
 */
const STORE_SQL: Readonly<
  Record<
    GoogleHostStore,
    { table: string; where: string; chatScoped: boolean; accountScoped?: true }
  >
> = {
  // Session read authority: void on disconnect, whatever chat it belongs to.
  google_read_grants: { table: "google_read_grants", where: "1=1", chatScoped: false },
  // The answered dialog shows Google's message in its chat: kept with a kept chat.
  google_read_answers: { table: "google_read_answers", where: "1=1", chatScoped: true },
  google_read_items: { table: "google_read_items", where: "1=1", chatScoped: true },
  google_read_item_gaps: { table: "google_read_item_gaps", where: "1=1", chatScoped: true },
  // The note rule's record (#5126): a kept chat keeps its own, so a whole mail it holds still asks before it enters a note.
  google_note_prints: { table: "google_note_prints", where: "1=1", chatScoped: true },
  // Audit lines of host Google calls. The `google_result` taint stays: it holds no Google value, and a kept chat's writes still ask.
  google_call_events: {
    table: "governance_events",
    where: "kind='google_call'",
    chatScoped: false,
  },
  // The owner's "does not train on my data" confirmations for the account (#5547): consent for an account no longer connected.
  google_training_confirmations: {
    table: "google_training_confirmations",
    where: "1=1",
    chatScoped: false,
    accountScoped: true,
  },
};

/**
 * The G2 write stores in `ui.db` the purge empties for the disconnected account (#5128), after the G1b stores. None
 * is chat content: each is state that acts on Google for the account, so a chat the owner keeps keeps none of its
 * rows. Calendar handles join once a calendar write records them (C1).
 */
export const GOOGLE_WRITE_STORES = [
  "google_inverses",
  "google_session_allowances",
  "google_send_locks",
] as const;
export type GoogleWriteStore = (typeof GOOGLE_WRITE_STORES)[number];

/** Each write store's account column: the identity the write path resolved, lower-cased (`resolveAccount`). */
const WRITE_STORE_SQL: Readonly<Record<GoogleWriteStore, { table: string; account: string }>> = {
  // Inverses with their snapshots, the undo state each keeps and its `unknown` list: columns of the row (#4217, #5577).
  google_inverses: { table: "google_inverses", account: "account_identity" },
  // Session authority to write: void once the account is disconnected.
  google_session_allowances: { table: "google_session_allowances", account: "account_identity" },
  // The draft a send card holds.
  google_send_locks: { table: "google_send_locks", account: "account" },
};

const id = z.string().min(1).max(2048);
const ids = z.array(id).max(10_000);
/** A Google account address as the training gate normalizes it; null when the disconnected account is unknown. */
const account = z.string().min(1).max(GOOGLE_TRAINING_LIMITS.accountChars);

export const url = import.meta.url;
export function setup(db: Database) {
  const scoped = (store: GoogleHostStore, keep: string[], disconnected: string | null) => {
    const { table, where, chatScoped, accountScoped } = STORE_SQL[store];
    if (chatScoped)
      return {
        table,
        clause: `${where} AND session_id NOT IN (SELECT value FROM json_each(?))`,
        args: [JSON.stringify(keep)],
      };
    if (accountScoped && disconnected !== null)
      return { table, clause: `${where} AND account = ?`, args: [disconnected] };
    return { table, clause: where, args: [] as string[] };
  };
  return {
    /** Marks a live chat as holding data from this Google account, once per account; a retired chat refuses. */
    mark(sessionId: string, accountAddress: string, at: number): void {
      id.parse(sessionId);
      account.parse(accountAddress);
      z.number().int().nonnegative().parse(at);
      db.transaction(() => {
        assertLive(db, [["session", sessionId]]);
        db.query(
          "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?) ON CONFLICT(session_id, account) DO NOTHING",
        ).run(sessionId, accountAddress, at);
      }).immediate();
    },
    /** Records a chat deletion as a disconnect's own, before the disconnect starts it (#5571). Content-free: an operation and a chat id. */
    started(operationId: string, sessionId: string, at: number): void {
      id.parse(operationId);
      id.parse(sessionId);
      z.number().int().nonnegative().parse(at);
      db.query(
        "INSERT INTO google_disconnect_deletions (operation_id, session_id, started_at) VALUES (?, ?, ?)",
      ).run(operationId, sessionId, at);
    },
    /**
     * Empties one store but the kept chats' own rows, and an account-scoped one of the disconnected account's rows
     * (every row when that account is unknown); answers how many rows it should have removed remain.
     */
    purge(store: GoogleHostStore, keep: string[], disconnected: string | null = null): number {
      z.enum(GOOGLE_HOST_STORES).parse(store);
      ids.parse(keep);
      account.nullable().parse(disconnected);
      const { table, clause, args } = scoped(store, keep, disconnected);
      return db
        .transaction(() => {
          db.query(`DELETE FROM ${table} WHERE ${clause}`).run(...args);
          return (
            db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${clause}`).get(...args) as {
              n: number;
            }
          ).n;
        })
        .immediate();
    },
    /**
     * Empties one write store of the account's rows (every row when the account is unknown), whatever chat, state or
     * expiry, an `unknown` inverse included; answers how many rows it should have removed remain.
     */
    purgeWrites(store: GoogleWriteStore, identity: string | null): number {
      z.enum(GOOGLE_WRITE_STORES).parse(store);
      id.nullable().parse(identity);
      const { table, account: column } = WRITE_STORE_SQL[store];
      const clause = identity === null ? "1=1" : `${column} = ?`;
      const args = identity === null ? [] : [identity];
      return db
        .transaction(() => {
          db.query(`DELETE FROM ${table} WHERE ${clause}`).run(...args);
          return (
            db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${clause}`).get(...args) as {
              n: number;
            }
          ).n;
        })
        .immediate();
    },
  };
}

/** One marked chat as the owner reviews it. */
export interface GoogleMarkedChat {
  sessionId: string;
  title: string | null;
  markedAt: string;
}

/**
 * The operation key every chat deletion a Google disconnect starts carries. A
 * name only: any caller can choose such an id on the public route, so a
 * deletion is a disconnect's own only when `google_disconnect_deletions`
 * recorded it (#5571).
 */
export const GOOGLE_DISCONNECT_OPERATION_PREFIX = "google-disconnect:";

/** A chat an earlier disconnect retired whose cleanup has not finished: its next confirm continues it under the same operation. */
export interface GoogleUnfinishedChat {
  sessionId: string;
  operationId: string;
  cleanup: Exclude<ChatRetirementStatus, "removed">;
}

/** Every chat a disconnect retired whose cleanup is not yet confirmed by each store, oldest first. Content-free. */
export function googleUnfinishedChats(db: Database): GoogleUnfinishedChat[] {
  // Only the deletions a disconnect recorded as its own (#5571): an operation id alone proves nothing.
  const own = new Set(
    (
      db.query("SELECT operation_id AS id FROM google_disconnect_deletions").all() as {
        id: string;
      }[]
    ).map((row) => row.id),
  );
  // A disconnect retires a chat by its session, so the lifecycle is named by that session.
  return unfinishedChatRetirements(db).flatMap((retirement) =>
    own.has(retirement.operationId) && retirement.cleanup !== "removed"
      ? [
          {
            sessionId: retirement.lifecycleId,
            operationId: retirement.operationId,
            cleanup: retirement.cleanup,
          },
        ]
      : [],
  );
}

/** Every live chat marked as holding Google data, oldest first mark first. A retired chat's deletion is already under way. */
export function googleMarkedChats(db: Database): GoogleMarkedChat[] {
  return (
    db
      .query(`SELECT m.session_id AS id, MIN(m.marked_at) AS at, COALESCE(s.title, s.label) AS title FROM google_chat_markers m
    LEFT JOIN sessions s ON s.id = m.session_id
    WHERE m.session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session')
    GROUP BY m.session_id ORDER BY at, m.session_id`)
      .all() as { id: string; at: number; title: string | null }[]
  ).map((row) => ({
    sessionId: row.id,
    title: row.title,
    markedAt: new Date(row.at).toISOString(),
  }));
}

/**
 * Every Google account whose data the chat holds (#5547), sorted: the address as the training gate normalizes it,
 * or an empty one the host did not record. Content-free. Throws when the marks cannot be read.
 */
export function googleChatAccounts(db: Database, sessionId: string): string[] {
  return (
    db
      .query(
        "SELECT DISTINCT account FROM google_chat_markers WHERE session_id = ? ORDER BY account",
      )
      .all(sessionId) as { account: string }[]
  ).map((row) => row.account);
}

export function createGoogleDisconnectStore(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    mark: (sessionId: string, accountAddress: string, at: number) =>
      call("mark", sessionId, accountAddress, at),
    started: (operationId: string, sessionId: string) =>
      call("started", operationId, sessionId, Date.now()),
    purge: (store: GoogleHostStore, keep: string[], disconnected: string | null = null) =>
      call("purge", store, keep, disconnected),
    purgeWrites: (store: GoogleWriteStore, identity: string | null) =>
      call("purgeWrites", store, identity),
    marked: () => googleMarkedChats(db),
    accounts: (sessionId: string) => googleChatAccounts(db, sessionId),
    unfinished: () => googleUnfinishedChats(db),
  };
}
export type GoogleDisconnectStore = ReturnType<typeof createGoogleDisconnectStore>;
