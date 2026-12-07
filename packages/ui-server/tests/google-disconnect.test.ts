/**
 * The owner's Google disconnect on the host and definite revocation (#5124;
 * plan docs/plans/google-workspace.md §10, "Disconnect, revocation and where
 * Google data lives"; decision record ruling 7): the chat marker written at a
 * chat's first Google result of either view, the purge of every G1b host
 * store, the marked chats deleted through the chat-deletion lifecycle unless
 * kept, a failed revocation that still purges, and the restriction a refused
 * refresh leaves, kept across a restart.
 *
 * On a file-backed SQLite write worker with the real credential, the loopback
 * MCP fake and a fake OAuth endpoint. Keyless, offline, Odysseus fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import {
  GOOGLE_GENERATION_FILE, GOOGLE_REVOCATION_FILE, GOOGLE_REVOKE_ENDPOINT, GOOGLE_TOKEN_ENDPOINT, GOOGLE_TOKEN_FILE, GoogleTokenError, writeGoogleRevocation, writeGoogleTokenFile,
  type GoogleTokenFetch, type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import { createGoogleMcpClient } from "@schlessera/brain-common/internal/google-mcp";
import { resolveGooglePolicy, type GooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { AgentBackend, SessionHistoryRemovalRequest } from "@schlessera/brain-ui-sdk/server";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../src/app-env.js";
import { googleHostEnv } from "../src/config/env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { createGoogleCredential } from "../src/google/credential.js";
import { createGoogleDisconnect, GOOGLE_DISCONNECT_UNREACHABLE } from "../src/google/disconnect.js";
import { createGoogleDisconnectStore, GOOGLE_HOST_STORES } from "../src/google/disconnect-store.js";
import { googleWorkerMasks, type GoogleHomeLayout } from "../src/google/home.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGoogleDisconnectRoutes } from "../src/routes/google-disconnect.js";
import { createStatusRoutes } from "../src/routes/health.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createIthacaMcp, HALL, HALL_TEXT, TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
const REFRESH = "1//odysseus-refresh-marker-ithaca-loom-0412";
/** A value Google gave: the hall thread's subject. No store may hold it after a disconnect. */
const SUBJECT = HALL_TEXT[0]!;
const POLICY: GooglePolicy = resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] });
const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1, clientId: "ithaca-client.apps.example.com", clientSecret: "GOCSPX-telemachus-client-secret", refreshToken: REFRESH,
  account: { email: "odysseus@example.com", subject: "110248495921238986420" }, scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  connectedAt: "2026-07-12T09:00:00.000Z", ...overrides,
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const capabilities = { resume: true, permissions: true, thinking: true, attachments: true, askUser: true, costReporting: true, concurrentSessions: true, followUp: true };
/** A backend that removes its native history on request. */
function backend(calls: SessionHistoryRemovalRequest[] = []): AgentBackend {
  return { id: "claude", capabilities: { ...capabilities, historyRemoval: true }, async removeSessionHistory(request: SessionHistoryRemovalRequest) {
    calls.push(request);
    return { outcome: "removed" };
  }, async listSessions() { return []; }, async getHistory() { return []; } } as unknown as AgentBackend;
}

/** Google's OAuth endpoints: refreshes are granted unless scripted, and each revocation answers the next scripted response (default 200). */
function oauth(options: { revoke?: (() => Response | Promise<Response>)[]; refresh?: (() => Response)[] } = {}) {
  const calls: string[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push(url);
    if (url === GOOGLE_TOKEN_ENDPOINT) return options.refresh?.shift()?.() ?? Response.json({ access_token: "ya29.loom", expires_in: 3599, token_type: "Bearer" });
    if (url === GOOGLE_REVOKE_ENDPOINT) {
      if (new URLSearchParams(String(init.body)).get("token") !== REFRESH) return Response.json({ error: "invalid_token" }, { status: 400 });
      return (options.revoke?.shift() ?? (() => new Response(null, { status: 200 })))();
    }
    throw new Error(`unexpected endpoint ${url}`);
  };
  return { fetch, calls };
}

/** A host as boot builds one: the database, the credential over a good home, the Gmail tools, chat deletion and disconnect. */
async function fixture(options: Parameters<typeof oauth>[0] & { marked?: boolean } = {}) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-disconnect-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"), state = join(root, "state"), serverHome = join(root, "server-home"), temp = join(root, "temp"), home = join(root, "google-home");
  for (const path of [brain, state, serverHome, temp]) mkdirSync(path, { recursive: true });
  mkdirSync(home, { mode: 0o700 }); chmodSync(home, 0o700);
  const dbPath = join(state, "ui.db");
  const layout: GoogleHomeLayout = { brainPath: brain, dbPath, workerMounts: [serverHome], tempAreas: [temp] };
  await writeGoogleTokenFile(home, record(), KEY);
  writeFileSync(join(home, GOOGLE_GENERATION_FILE), "11111111111111111111111111111111\n", { mode: 0o600 });
  const db = createUiDb(dbPath), writer = openSqliteWriter(db);
  const catalog = createSessionCatalog(() => db, undefined, undefined, { writer, pricing: { resolve: () => null }, store: createOffloopActivityStore(db, writer) });
  cleanups.push(async () => { await catalog.settled!(); await writer.close(); db.close(); });
  const owner = createPrincipal(db, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 86_400 }).id;
  const google = oauth(options);
  const masks = googleWorkerMasks(home, layout, { hold: true });
  cleanups.push(() => masks.close());
  const credential = createGoogleCredential({ env: googleHostEnv(dbPath, { BRAIN_UI_GOOGLE_HOME: home, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY }), layout, masks, fetch: google.fetch });
  const store = createGoogleDisconnectStore(db, writer);
  const mcp = createIthacaMcp();
  cleanups.push(() => { void mcp.stop(); });
  const reports: string[] = [];
  const tools = createGoogleToolsHost({ training: TRAINING_CONFIRMED, credential, fetch: mcp.fetch, principal: () => "owner", untrusted: async () => {}, report: message => { reports.push(message); },
    ...(options.marked === false ? {} : { marked: async (turn: GoogleToolsTurn) => { await store.mark(turn.sessionId()!, Date.parse("2026-07-12T09:05:00Z")); } }) });
  const removals: SessionHistoryRemovalRequest[] = [];
  const deletion = createChatDeletion({ catalog, backends: async () => [backend(removals)], busy: () => false, retired: () => {} });
  const disconnect = createGoogleDisconnect({ db, store, credential, tools, deletion, report: message => { reports.push(message); } });
  /** A chat its owner created, holding its own text. */
  async function chat(sessionId: string, text: string) {
    catalog.persistSessionStub(sessionId, text, null, "claude", owner);
    await catalog.settled!();
    db.prepare("INSERT INTO message_blocks VALUES(?,?,?,?)").run(sessionId, `hash:${text}`, JSON.stringify([{ type: "text", text }]), Date.parse("2026-07-12T09:00:00Z"));
  }
  const turn = (sessionId: string): GoogleToolsTurn => ({ turnId: `turn-${sessionId}`, principalId: owner, sessionId: () => sessionId, posture: "interactive",
    policy: () => POLICY, routing: async () => null, tainted: () => false });
  const call = (sessionId: string, tool: string, input: unknown) => tools.call(turn(sessionId), { tool, input } as GoogleToolCall);
  return { root, home, layout, dbPath, db, writer, catalog, owner, google, credential, store, mcp, tools, deletion, disconnect, removals, reports, chat, turn, call };
}

/** Every table and column that still holds `needle`. */
function holding(db: Database, needle: string): string[] {
  const hits: string[] = [];
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    for (const { name: column } of db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]) {
      const row = db.query(`SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0`).get(needle) as { n: number };
      if (row.n) hits.push(`${name}.${column}`);
    }
  }
  return hits.sort();
}

/** Every row of every table that names `sessionId`, as text: the chat as the database holds it. */
function rowsOf(db: Database, sessionId: string, skip: (table: string, row: Record<string, unknown>) => boolean = () => false): string[] {
  const rows: string[] = [];
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]) {
    const columns = (db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(column => column.name);
    const where = columns.map(column => `instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0`).join(" OR ");
    for (const row of db.query(`SELECT * FROM "${name}" WHERE ${where}`).all(...columns.map(() => sessionId)) as Record<string, unknown>[]) {
      if (!skip(name, row)) rows.push(`${name} ${JSON.stringify(row, (_key, value) => value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value)}`);
    }
  }
  return rows.sort();
}

/** Seeds every G1b host store with values the account gave, for `sessionId`. */
function seedStores(db: Database, sessionId: string, owner: string) {
  const at = Date.parse("2026-07-12T09:10:00Z");
  db.prepare(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,policy_hash,granted_at,expires_at,answered_count)
    VALUES(?,?,?,?,?,?,?,?,?,?,0)`).run(`grant-${sessionId}`, sessionId, owner, "/ithaca/brain", `identity-${HALL}`, "gmail.thread.get", "epoch", "hash", at, at + 60_000);
  db.prepare("INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES(?,?,?,?,?,1)")
    .run(`answer-${sessionId}`, sessionId, `turn-${sessionId}`, at, JSON.stringify({ message: `Allow brain-kit to read "${SUBJECT}"?`, threadId: HALL }));
  db.prepare("INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES(?,?,?,?,?)")
    .run(sessionId, "thread", HALL, at, JSON.stringify({ known: true, subject: SUBJECT, sender: "Penelope" }));
  db.prepare("INSERT INTO google_read_item_gaps (session_id,since,cause,detail) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET detail=excluded.detail")
    .run(sessionId, at, "record_failed", HALL);
  db.prepare("INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES(?,?,?,?,1,'interactive',?)")
    .run(sessionId, `turn-${sessionId}`, at, "google_call", JSON.stringify({ tool: "brain_google_gmail_read", operation: "gmail.thread.get", view: "content", outcome: "returned",
      code: null, reason: HALL }));
}

const reviewed = (fixture: { store: { marked(): { sessionId: string }[] } }) => fixture.store.marked().map(chat => chat.sessionId);

describe("the chat marker", () => {
  test("google marker: a structured and a content result each mark their chat before they return; a refused call marks nothing", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.chat("aeaea", "Circe's island");
    expect(await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" }), "GOOGLE_STRUCTURED_RESULT").toMatchObject({ ok: true });
    expect(await f.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" }), "GOOGLE_CONTENT_RESULT").toMatchObject({ ok: true });
    // Refused before anything is sent: input the tool does not accept.
    expect(await f.call("aeaea", "brain_google_gmail_search", { view: "structured" }), "GOOGLE_REFUSED_CALL").toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(f.store.marked().map(chat => [chat.sessionId, chat.markedAt]), "GOOGLE_MARKED_CHATS").toEqual([
      ["ogygia", "2026-07-12T09:05:00.000Z"], ["voyage", "2026-07-12T09:05:00.000Z"]]);
    // Marked once: a later result keeps the first mark.
    await f.store.mark("voyage", Date.parse("2026-07-12T10:00:00Z"));
    expect(f.db.query("SELECT marked_at FROM google_chat_markers WHERE session_id='voyage'").get(), "GOOGLE_MARKED_ONCE").toEqual({ marked_at: Date.parse("2026-07-12T09:05:00Z") });
    // Content-free: the mark holds no value Google gave.
    expect(holding(f.db, SUBJECT).filter(column => column.startsWith("google_chat_markers")), "GOOGLE_MARKER_CONTENT_FREE").toEqual([]);
  });

  test("google marker: a result whose chat cannot be marked is withheld, and a retired chat refuses a mark", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    const refused = createGoogleToolsHost({ training: TRAINING_CONFIRMED, credential: f.credential, fetch: f.mcp.fetch, principal: () => "owner", untrusted: async () => {},
      marked: async () => { throw new Error("the loom ledger is full"); } });
    const answer = await refused.call(f.turn("voyage"), { tool: "brain_google_gmail_search", input: { query: "from:penelope", view: "structured" } } as GoogleToolCall);
    expect(answer, "GOOGLE_UNMARKED_RESULT_WITHHELD").toEqual({ ok: false, tool: "brain_google_gmail_search",
      error: { code: "recording_unavailable", reason: "chat_not_marked", message: expect.any(String) } });
    expect(JSON.stringify(answer).includes(HALL), "GOOGLE_WITHHELD_RESULT_CARRIES_NOTHING").toBe(false);
    // Retired by its owner: the chat refuses a mark, so a late result for it is withheld too.
    const retired = await f.deletion.delete({ operationId: "delete-voyage", principalId: f.owner, target: { sessionId: "voyage" }, expected: { backendId: "claude", generation: 1 } });
    expect(retired.status, "GOOGLE_CHAT_RETIRED").toBe("retired");
    expect(await f.store.mark("voyage", Date.now()).then(() => "marked", (error: Error) => error.name), "GOOGLE_RETIRED_CHAT_REFUSES_A_MARK").toBe("ChatRetiredError");
    expect(await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" }), "GOOGLE_RETIRED_CHAT_GETS_NO_RESULT")
      .toMatchObject({ ok: false, error: { reason: "chat_not_marked" } });
  });

  test("google marker: chat deletion removes the mark with the chat", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers WHERE session_id='voyage'").get(), "GOOGLE_MARKED_BEFORE").toEqual({ n: 1 });
    const retired = await f.deletion.delete({ operationId: "delete-voyage", principalId: f.owner, target: { sessionId: "voyage" }, expected: { backendId: "claude", generation: 1 } });
    expect(retired, "GOOGLE_DELETED").toMatchObject({ status: "retired", receipt: { status: "removed" } });
    expect(f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers WHERE session_id='voyage'").get(), "GOOGLE_MARK_DELETED_WITH_THE_CHAT").toEqual({ n: 0 });
  });

  test("google marker: migration 109 marks the live chats that received a Google result before it, and no other", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-markers-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "ui.db");
    const before = createUiDb(path);
    const owner = createPrincipal(before, { authMethod: "password", label: "Odysseus", ttlSeconds: 86_400 }).id;
    const catalog = createSessionCatalog(() => before);
    for (const id of ["voyage", "ogygia", "aeaea", "pylos", "scheria", "ithaca", "hades"]) catalog.persistSessionStub(id, id, null, "claude", owner);
    await catalog.settled!();
    const event = (sessionId: string, kind: string, payload: object) => before.prepare("INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES(?,?,?,?,1,'interactive',?)")
      .run(sessionId, `turn-${sessionId}`, 1000, kind, JSON.stringify(payload));
    event("voyage", "google_call", { tool: "brain_google_gmail_search", operation: "gmail.search", view: "structured", outcome: "returned", code: null, reason: null });
    event("ogygia", "taint", { source: "google_result", tool: "brain_google_gmail_read", detail: "gmail.thread.get thread" });
    event("aeaea", "google_call", { tool: "brain_google_gmail_search", operation: "gmail.search", view: null, outcome: "refused", code: "policy_denied", reason: "class_denied" });
    event("pylos", "google_call", { tool: "gmail_message_body", operation: "gmail.message.get", view: "content", outcome: "returned", code: null, reason: null });
    before.prepare("INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES('scheria','thread',?,2000,'{}')").run(HALL);
    before.prepare("INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES('a1','ithaca','t',3000,'{}',1)").run();
    event("hades", "google_call", { tool: "brain_google_gmail_search", operation: "gmail.search", view: "structured", outcome: "returned", code: null, reason: null });
    before.prepare("INSERT INTO chat_lifecycles (id,kind,principal_id,backend_id,generation,operation_id,retired_at) VALUES('hades','session',?,'claude',2,'delete-hades',4000)").run(owner);
    before.prepare("INSERT INTO chat_retired_identities (kind,id,lifecycle_id) VALUES('session','hades','hades')").run();
    // The database as it stood before migration 108.
    before.exec("DROP TABLE google_chat_markers; DELETE FROM _migrations WHERE filename='109_google_chat_markers.sql'");
    before.close();
    const after = createUiDb(path);
    cleanups.push(() => after.close());
    expect(after.query("SELECT session_id, marked_at FROM google_chat_markers ORDER BY session_id").all(), "GOOGLE_MARKERS_BACKFILLED").toEqual([
      { session_id: "ithaca", marked_at: 3000 }, { session_id: "ogygia", marked_at: 1000 }, { session_id: "scheria", marked_at: 2000 }, { session_id: "voyage", marked_at: 1000 }]);
  });
});

describe("disconnect", () => {
  test("google disconnect: after it, no G1b host store, the home or the host's memory holds a value the account gave", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    const search = await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    const cursor = (search as { result: { next_cursor: string | null } }).result.next_cursor;
    expect(cursor, "GOOGLE_CURSOR_IN_MEMORY").toMatch(/^gc_/);
    await f.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" });
    seedStores(f.db, "voyage", f.owner);
    seedStores(f.db, "ogygia", f.owner);
    // A chat with no mark (its rows predate the marker, or authority alone): disconnect leaves the chat, but no row of the account's.
    await f.chat("pylos", "Nestor's sandy Pylos");
    seedStores(f.db, "pylos", f.owner);
    // A taint is safety evidence, not a value Google gave: it stays.
    f.db.prepare("INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES('ogygia','turn-ogygia',1,'taint',1,'interactive',?)")
      .run(JSON.stringify({ source: "google_result", tool: "brain_google_gmail_read", detail: "gmail.thread.get thread" }));
    // The control: every store holds the account's values before.
    expect(holding(f.db, HALL), "GOOGLE_EVERY_STORE_SEEDED").toEqual(["google_read_answers.answer_json", "google_read_grants.account_identity", "google_read_item_gaps.detail",
      "google_read_items.item_id", "governance_events.payload"]);
    expect(holding(f.db, SUBJECT), "GOOGLE_SUBJECT_SEEDED").toEqual(["google_read_answers.answer_json", "google_read_items.item_json"]);
    const preview = await f.disconnect.preview();
    expect(preview, "GOOGLE_PREVIEW").toEqual({ credential: { state: "available", reason: null, account: "odysseus@example.com", revocation: null },
      chats: [{ sessionId: "ogygia", title: "Calypso's island", markedAt: "2026-07-12T09:05:00.000Z" }, { sessionId: "voyage", title: "Odysseus sets sail", markedAt: "2026-07-12T09:05:00.000Z" }],
      purges: ["google_home", ...GOOGLE_HOST_STORES], unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE] });
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: reviewed(f), keep: [] });
    expect(outcome, "GOOGLE_DISCONNECTED").toEqual({ ok: true, result: {
      status: "complete", account: "odysseus@example.com", revocation: { state: "revoked", reason: null, manualStep: null }, token: "removed",
      home: { removed: [GOOGLE_TOKEN_FILE, GOOGLE_GENERATION_FILE], failed: [] },
      stores: GOOGLE_HOST_STORES.map(store => ({ store, outcome: "purged" })),
      chats: { deleted: ["ogygia", "voyage"], kept: [], failed: [] }, unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
    } });
    // What survives, listed: no store holds the thread id or its subject, though the unmarked chat stays.
    expect(f.db.query("SELECT id FROM chat_lifecycles ORDER BY id").all(), "GOOGLE_UNMARKED_CHAT_NOT_DELETED").toEqual([{ id: "ogygia" }, { id: "voyage" }]);
    expect(holding(f.db, HALL), "GOOGLE_NOTHING_HOLDS_THE_THREAD_ID").toEqual([]);
    expect(holding(f.db, SUBJECT), "GOOGLE_NOTHING_HOLDS_THE_SUBJECT").toEqual([]);
    for (const table of ["google_read_grants", "google_read_answers", "google_read_items", "google_read_item_gaps", "google_chat_markers"]) {
      expect(f.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get(), `GOOGLE_STORE_EMPTY: ${table}`).toEqual({ n: 0 });
    }
    expect(f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(), "GOOGLE_CALL_EVENTS_PURGED").toEqual({ n: 0 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='taint'").get(), "GOOGLE_TAINT_KEPT").toEqual({ n: 1 });
    expect(readdirSync(f.home), "GOOGLE_HOME_EMPTY").toEqual([]);
    expect(f.google.calls.filter(url => url === GOOGLE_REVOKE_ENDPOINT), "GOOGLE_REVOKED_ONCE").toHaveLength(1);
    // The host's memory: the search cursor is gone even once the account is connected again.
    await writeGoogleTokenFile(f.home, record(), KEY);
    writeFileSync(join(f.home, GOOGLE_GENERATION_FILE), "11111111111111111111111111111111\n", { mode: 0o600 });
    await f.chat("scheria", "The Phaeacians' hall");
    expect(await f.call("scheria", "brain_google_gmail_search", { query: "from:penelope", cursor, view: "structured" }), "GOOGLE_CURSOR_FORGOTTEN")
      .toMatchObject({ ok: false, error: { code: "invalid_input", reason: "cursor" } });
  });

  test("google disconnect: every marked chat not kept is deleted through the lifecycle, a kept chat survives byte-identical, an unmarked chat is untouched", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.chat("aeaea", "Circe's island");
    // Marked by their own results only: a structured search and a content read.
    await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    await f.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" });
    seedStores(f.db, "ogygia", f.owner);
    // Authority and audit go whatever is kept; the kept chat itself is every other row.
    const chatOnly = (table: string, row: Record<string, unknown>) => table === "google_read_grants" || (table === "governance_events" && row.kind === "google_call");
    const keptBefore = rowsOf(f.db, "ogygia", chatOnly), untouchedBefore = rowsOf(f.db, "aeaea");
    expect(keptBefore.some(row => row.startsWith("google_read_items")), "GOOGLE_KEPT_CHAT_HOLDS_GOOGLE_DATA").toBe(true);
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ogygia", "voyage"], keep: ["ogygia"] });
    expect(outcome, "GOOGLE_DISCONNECTED").toMatchObject({ ok: true, result: { status: "complete",
      chats: { deleted: ["voyage"], kept: [{ sessionId: "ogygia", holdsGoogleData: true }], failed: [] } } });
    expect(f.removals.map(removal => removal.sessionId), "GOOGLE_MARKED_CHAT_DELETED_THROUGH_THE_LIFECYCLE").toEqual(["voyage"]);
    expect(f.db.query("SELECT id FROM chat_lifecycles").all(), "GOOGLE_ONLY_THE_MARKED_CHAT_RETIRED").toEqual([{ id: "voyage" }]);
    expect(holding(f.db, "Odysseus sets sail"), "GOOGLE_DELETED_CHAT_TEXT_GONE").toEqual([]);
    expect(rowsOf(f.db, "ogygia", chatOnly), "GOOGLE_KEPT_CHAT_BYTE_IDENTICAL").toEqual(keptBefore);
    expect(rowsOf(f.db, "aeaea"), "GOOGLE_UNMARKED_CHAT_UNTOUCHED").toEqual(untouchedBefore);
    expect(f.store.marked().map(chat => chat.sessionId), "GOOGLE_KEPT_CHAT_STAYS_MARKED").toEqual(["ogygia"]);
  });

  test("google disconnect: a chat marked since the preview refuses the confirm, and nothing changes", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    const seen = reviewed(f);
    await f.call("ogygia", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    expect(await f.disconnect.confirm(f.owner, { reviewed: seen, keep: [] }), "GOOGLE_STALE").toEqual({ ok: false, refused: "stale" });
    expect(await f.disconnect.confirm(f.owner, { reviewed: seen, keep: ["ithaca"] }), "GOOGLE_KEEP_MUST_BE_REVIEWED").toEqual({ ok: false, refused: "invalid" });
    expect(await f.disconnect.confirm(f.owner, { reviewed: seen }), "GOOGLE_KEEP_REQUIRED").toEqual({ ok: false, refused: "invalid" });
    expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), "GOOGLE_TOKEN_KEPT").toBe(true);
    expect(f.google.calls.includes(GOOGLE_REVOKE_ENDPOINT), "GOOGLE_NOTHING_REVOKED").toBe(false);
    expect(f.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get(), "GOOGLE_NOTHING_DELETED").toEqual({ n: 0 });
  });

  test("google disconnect: a revocation Google refuses or cannot take still purges everything locally and says what to do by hand", async () => {
    for (const [name, answer, reason] of [
      ["unavailable", () => new Response(null, { status: 503 }), "revoke_unavailable"],
      ["refused", () => Response.json({ error: "invalid_request" }, { status: 400 }), "revoke_refused"],
    ] as const) {
      const f = await fixture({ revoke: [answer] });
      await f.chat("voyage", "Odysseus sets sail");
      await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
      seedStores(f.db, "voyage", f.owner);
      const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["voyage"], keep: [] });
      expect(outcome, `GOOGLE_REVOCATION_FAILED_STILL_PURGES: ${name}`).toMatchObject({ ok: true, result: { status: "revocation_failed",
        revocation: { state: "failed", reason, manualStep: expect.stringContaining("https://myaccount.google.com/connections") }, token: "removed",
        stores: GOOGLE_HOST_STORES.map(store => ({ store, outcome: "purged" })), chats: { deleted: ["voyage"], kept: [], failed: [] } } });
      expect(holding(f.db, HALL), `GOOGLE_NOTHING_LEFT: ${name}`).toEqual([]);
      expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), `GOOGLE_TOKEN_REMOVED: ${name}`).toBe(false);
      expect(f.reports.some(line => line.includes("revocation_failed")), `GOOGLE_FAILURE_LOGGED: ${name}`).toBe(true);
    }
  });

  test("google disconnect: through its routes, only the Google owner may preview or confirm it, and a bad request changes nothing", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" });
    let owner = true, principal: { id: string } | null = { id: f.owner };
    const app = new Hono<AppEnv>();
    app.use(async (c, next) => { if (principal) c.set("principal", principal as never); await next(); });
    app.route("/api", createGoogleDisconnectRoutes({ disconnect: f.disconnect, authorized: () => owner }));
    const post = (body: unknown, type = "application/json") => app.request("/api/google/disconnect", { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    owner = false;
    expect((await app.request("/api/google/disconnect")).status, "GOOGLE_PREVIEW_OWNER_ONLY").toBe(403);
    expect((await post({ reviewed: ["voyage"], keep: [] })).status, "GOOGLE_CONFIRM_OWNER_ONLY").toBe(403);
    principal = null;
    expect((await app.request("/api/google/disconnect")).status, "GOOGLE_PREVIEW_NEEDS_A_PRINCIPAL").toBe(401);
    principal = { id: f.owner }; owner = true;
    const preview = await app.request("/api/google/disconnect");
    expect([preview.status, preview.headers.get("cache-control")], "GOOGLE_PREVIEW_PRIVATE").toEqual([200, "private, no-store"]);
    expect(await preview.json(), "GOOGLE_PREVIEW_LISTS_THE_CHAT").toMatchObject({ chats: [{ sessionId: "voyage" }] });
    expect((await post({ reviewed: ["voyage"], keep: [] }, "text/plain")).status, "GOOGLE_CONFIRM_JSON_ONLY").toBe(415);
    const invalid = await post({ reviewed: "voyage" });
    expect([invalid.status, (await invalid.json()).reason], "GOOGLE_CONFIRM_INVALID").toEqual([400, "invalid"]);
    expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), "GOOGLE_NOTHING_CHANGED").toBe(true);
    const done = await post({ reviewed: ["voyage"], keep: [] });
    expect([done.status, (await done.json()).status], "GOOGLE_CONFIRMED").toEqual([200, "complete"]);
  });
});

describe("definite revocation", () => {
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) => pending.then(() => "resolved", (error: unknown) => error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`);

  test("google revocation: a 401 whose refresh Google refuses restricts the account durably; after a restart no call reaches Google, and the cause shows", async () => {
    const f = await fixture({ refresh: [() => Response.json({ access_token: "ya29.loom", expires_in: 3599, token_type: "Bearer" }), () => Response.json({ error: "invalid_grant" }, { status: 400 })] });
    const mcp = createIthacaMcp({ list_labels: { status: 401 } });
    cleanups.push(() => { void mcp.stop(); });
    const client = createGoogleMcpClient({ server: "gmail", account: "odysseus@example.com", fetch: mcp.fetch, accessToken: f.credential.accessToken, onInvalidToken: f.credential.onInvalidToken });
    expect(await client.execute("gmail.labels.list", {}), "GOOGLE_REVOKED_BY_A_REFUSED_REFRESH").toMatchObject({ ok: false, error: { code: "unavailable", reason: "revoked" } });
    expect(existsSync(join(f.home, GOOGLE_REVOCATION_FILE)), "GOOGLE_REVOCATION_KEPT").toBe(true);
    // A restart: a new credential over the same home, with an endpoint that would answer anything.
    const restarted = oauth();
    const masks = googleWorkerMasks(f.home, f.layout, { hold: true });
    cleanups.push(() => masks.close());
    const again = createGoogleCredential({ env: googleHostEnv(f.dbPath, { BRAIN_UI_GOOGLE_HOME: f.home, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY }), layout: f.layout, masks, fetch: restarted.fetch });
    expect(await again.status(), "GOOGLE_RESTART_RESTRICTED").toMatchObject({ state: "unavailable", reason: "revoked", revoked: true,
      revocation: { cause: "refresh_refused", at: expect.any(String), kept: true }, account: { email: "odysseus@example.com" } });
    expect(await failure(again.accessToken(signal())), "GOOGLE_RESTART_NO_TOKEN").toBe("revoked");
    expect(await again.onInvalidToken(signal()), "GOOGLE_RESTART_INVALID_TOKEN_IS_REVOKED").toBe(true);
    expect(restarted.calls, "GOOGLE_RESTART_NO_GOOGLE_CALL").toEqual([]);
    // The state is kept until the owner confirms the purge, which then sends nothing to Google either.
    await f.chat("voyage", "Odysseus sets sail");
    await f.store.mark("voyage", Date.parse("2026-07-12T09:05:00Z"));
    const disconnect = createGoogleDisconnect({ db: f.db, store: f.store, credential: again, tools: f.tools, deletion: f.deletion });
    expect(await disconnect.preview(), "GOOGLE_PREVIEW_SHOWS_THE_CAUSE").toMatchObject({ credential: { state: "unavailable", reason: "revoked", revocation: { cause: "refresh_refused", kept: true } },
      chats: [{ sessionId: "voyage" }] });
    expect(await disconnect.confirm(f.owner, { reviewed: ["voyage"], keep: [] }), "GOOGLE_PURGE_AFTER_REVOCATION").toMatchObject({ ok: true, result: { status: "complete",
      revocation: { state: "already_revoked", reason: null, manualStep: null }, chats: { deleted: ["voyage"] } } });
    expect(restarted.calls, "GOOGLE_PURGE_SENDS_NOTHING_TO_GOOGLE").toEqual([]);
    expect(readdirSync(f.home), "GOOGLE_REVOCATION_PURGED_WITH_THE_HOME").toEqual([]);
  });

  test("google revocation: only the refused grant is restricted, a reconnect recovers, and a kept record that cannot be read restricts", async () => {
    const f = await fixture();
    writeGoogleRevocation(f.home, record(), new Date("2026-07-12T09:30:00Z"));
    expect(await f.credential.status(), "GOOGLE_RESTRICTED").toMatchObject({ reason: "revoked", revocation: { cause: "refresh_refused", at: "2026-07-12T09:30:00.000Z", kept: true } });
    expect(await failure(f.credential.accessToken(signal())), "GOOGLE_NO_TOKEN_WHILE_RESTRICTED").toBe("revoked");
    // Reconnected: another grant in the same home. The old record no longer applies to it.
    await writeGoogleTokenFile(f.home, record({ refreshToken: "1//odysseus-reconnected-grant" }), KEY);
    expect(await f.credential.status(), "GOOGLE_RECONNECT_RECOVERS").toMatchObject({ state: "available", reason: null, revoked: false, revocation: null });
    expect(await f.credential.accessToken(signal()), "GOOGLE_RECONNECT_TOKEN").toBe("ya29.loom");
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    expect(await f.credential.status(), "GOOGLE_UNREADABLE_RECORD_RESTRICTS").toMatchObject({ state: "unavailable", reason: "revoked",
      revocation: { cause: "record_unreadable", at: null, kept: true } });
  });
});

describe("the host's status", () => {
  test("google status field: the restriction's cause reaches the owner's /api/status, and nothing does for anyone else or when it cannot be read", async () => {
    const f = await fixture();
    writeGoogleRevocation(f.home, record(), new Date("2026-07-12T09:30:00Z"));
    const owner = f.owner;
    const app = (principal: string | null) => {
      const hono = new Hono<AppEnv>();
      hono.use(async (c, next) => { if (principal) c.set("principal", { id: principal, kind: "owner" } as never); await next(); });
      // As app.ts wires it: the Google owner only, the credential's own probe.
      hono.route("/api", createStatusRoutes({ sourceCommit: "dev", getCronStatus: () => [], isTurnActive: () => false,
        getGoogle: async id => {
          if (id !== owner) return undefined;
          const status = await f.credential.status();
          return { state: status.state, reason: status.reason, revocation: status.revocation ?? null };
        } }));
      return hono;
    };
    expect((await (await app(owner).request("/api/status")).json()).google, "GOOGLE_STATUS_SHOWS_THE_CAUSE").toEqual({ state: "unavailable", reason: "revoked",
      revocation: { cause: "refresh_refused", at: "2026-07-12T09:30:00.000Z", kept: true } });
    expect("google" in await (await app("penelope").request("/api/status")).json(), "GOOGLE_STATUS_OWNER_ONLY").toBe(false);
    const failing = new Hono<AppEnv>().route("/api", createStatusRoutes({ sourceCommit: "dev", getCronStatus: () => [], isTurnActive: () => false,
      getGoogle: async () => { throw new Error("the loom ledger is unreadable"); } }));
    const hono = new Hono<AppEnv>();
    hono.use(async (c, next) => { c.set("principal", { id: owner, kind: "owner" } as never); await next(); });
    hono.route("/", failing);
    const answer = await hono.request("/api/status");
    expect([answer.status, "google" in await answer.json()], "GOOGLE_STATUS_FAILURE_OMITS_THE_FIELD").toEqual([200, false]);
  });
});
