/**
 * The Google note rule's record of each chat's results in `ui.db` (#5126,
 * `google_note_prints`, migration 109), written on the write worker and read
 * on the reader: content-free hashes only (`./note-rule.ts`). It survives a
 * restart, so the rule still holds in a chat reopened later. Chat deletion
 * removes a chat's rows (`../ws/chat-store-cleanup.ts`), and disconnect
 * purges every chat's but a kept one's (`./disconnect-store.ts`).
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import type { GoogleNotePrints, NoteRecord } from "./note-rule.js";

const sessionId = z.string().min(1).max(2048);
const hash = z.string().regex(/^[0-9a-f]{32,64}$/);
const prints = z.strictObject({
  content: z.boolean(),
  ids: z.array(hash).max(10_000),
  // Base64 of whole 8-byte windows; a body's are bounded by the model's 32 KiB cap.
  bodies: z.array(z.strictObject({ key: hash, windows: z.string().max(4_000_000) })).max(1_000),
});

export const url = import.meta.url;
export function setup(db: Database) {
  return {
    /** Keeps one result's prints for a live chat, in one transaction; a retired chat refuses. */
    record(chat: string, given: unknown, at: number): void {
      sessionId.parse(chat); z.number().int().nonnegative().parse(at);
      const value = prints.parse(given);
      const insert = db.query("INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        if (value.content) insert.run(chat, "content", "", null, at);
        for (const id of value.ids) insert.run(chat, "id", id, null, at);
        for (const body of value.bodies) {
          const windows = Buffer.from(body.windows, "base64");
          if (windows.length === 0 || windows.length % 8 !== 0) throw new Error("A body's prints must be whole 8-byte windows.");
          insert.run(chat, "body", body.key, windows, at);
        }
      }).immediate();
    },
  };
}

/** Whether the chat received a Google content result: one indexed lookup, a miss for every other chat. */
export function googleNoteActive(db: Database, chat: string): boolean {
  return db.query("SELECT 1 AS hit FROM google_note_prints WHERE session_id = ? AND kind = 'content' LIMIT 1").get(chat) !== null;
}

/** The chat's ids and body fingerprints, as the rule reads them. */
export function googleNoteRecord(db: Database, chat: string): NoteRecord {
  const rows = db.query("SELECT kind, key, windows FROM google_note_prints WHERE session_id = ? AND kind IN ('id', 'body')").all(chat) as
    { kind: "id" | "body"; key: string; windows: Uint8Array | null }[];
  const ids = new Set<string>(), bodies: Uint8Array[] = [];
  for (const row of rows) {
    if (row.kind === "id") ids.add(row.key);
    else if (row.windows) bodies.push(row.windows);
  }
  return { ids, bodies };
}

export function createGoogleNotePrints(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  return {
    record: (chat: string, value: GoogleNotePrints, at: number) => call("record", chat,
      { content: value.content, ids: value.ids, bodies: value.bodies.map(body => ({ key: body.key, windows: body.windows.toString("base64") })) }, at),
    active: (chat: string) => googleNoteActive(db, chat),
    load: (chat: string) => googleNoteRecord(db, chat),
  };
}
export type GoogleNotePrintStore = ReturnType<typeof createGoogleNotePrints>;
