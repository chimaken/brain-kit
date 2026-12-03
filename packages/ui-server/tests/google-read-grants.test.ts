import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal, resolvePrincipal } from "../src/db/principals.js";
import { createGoogleReadGrants, type GoogleReadGrantContext } from "../src/google/read-grants.js";
import { createGoogleReadGrantRoutes } from "../src/routes/google-read-grants.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { readSessionRecovery } from "../src/ws/recovery.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of dispose.splice(0).reverse()) await close(); });
const AT = Date.parse("2026-07-12T09:00:00Z");
function fixture() {
  const db = createUiDb(":memory:"); dispose.push(() => db.close());
  const owner = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 86400 * 365 });
  const store = createGoogleReadGrants(db), catalog = createSessionCatalog(() => db);
  const context: GoogleReadGrantContext = { sessionId: "voyage", principalId: owner.id, brainId: "ithaca", accountIdentity: "loom-account", hostEpoch: "loom-host", policyHash: "loom-policy", now: AT, authorized: true };
  const answer: GoogleReadAnswered = { id: "answered-loom", sessionId: "voyage", turnId: "turn-voyage", at: AT, operation: "gmail.search", tool: "search_threads", choice: "ALLOW_ONCE", answeredBy: { kind: "grant", id: "grant-loom" },
    approval: { request: "read", operation: "gmail.search", tool: "search_threads", arguments: { query: "from:penelope" }, choices: ["ALLOW_ONCE"], message: "Penelope waits at the loom", sessionGrant: false } };
  return { db, owner, store, catalog, context, answer };
}

test("google read grant HTTP list and end are owner-only, session-owned and never grant authority", async () => {
  const h = fixture();
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  let who = h.owner;
  const app = new Hono<AppEnv>().use("*", async (c, next) => { c.set("principal", who); await next(); }).route("/api", createGoogleReadGrantRoutes({ brainId: "ithaca", store: h.store,
    authorized: id => id === h.owner.id && resolvePrincipal(h.db, id)?.revokedAt === null, owns: (_id, session) => session === "voyage",
    context: async () => h.context }));
  const response = await app.request("/api/sessions/voyage/google/read-grants");
  expect(response.status, "GOOGLE_GRANTS_HTTP_OK").toBe(200);
  expect(await response.json(), "GOOGLE_GRANTS_HTTP_FIELDS").toEqual({ grants: [{ id: "grant-loom", operation: "gmail.search", grantedAt: AT, expiresAt: AT + 86_400_000, answeredCount: 0, limit: 100 }] });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const end = (session = "voyage") => app.request(`/api/sessions/${session}/google/read-grants/end`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "grant-loom" }) });
  expect((await end("aeaea")).status, "GOOGLE_GRANTS_OTHER_SESSION").toBe(404);
  who = createPrincipal(h.db, { authMethod: "delegated", label: "Eurylochus", ttlSeconds: 86400, createdBy: h.owner.id });
  expect((await app.request("/api/sessions/voyage/google/read-grants")).status, "GOOGLE_GRANTS_NONOWNER_LIST").toBe(403);
  expect((await end()).status, "GOOGLE_GRANTS_NONOWNER_END").toBe(403);
  who = h.owner;
  expect(await (await end()).json(), "GOOGLE_GRANTS_END").toEqual({ ended: true });
  expect(h.store.list(h.context), "GOOGLE_GRANTS_ENDED").toEqual([]);
  expect((await app.request("/api/sessions/voyage/google/read-grants", { method: "POST" })).status, "GOOGLE_GRANTS_NO_HTTP_CREATE").toBe(404);
});

test("google read grants and answered dialog are scrubbed by chat deletion, preserving other chats", async () => {
  const h = fixture();
  for (const session of ["voyage", "aeaea"]) h.catalog.persistSessionStub(session, "Penelope waits", null, "fake", h.owner.id);
  await h.catalog.settled!();
  await h.store.grant(h.context, "gmail.search", "grant-loom"); await h.store.recordAnswer(h.answer);
  await h.store.grant({ ...h.context, sessionId: "aeaea" }, "gmail.search", "grant-island");
  await h.store.recordAnswer({ ...h.answer, id: "answered-island", sessionId: "aeaea" });
  const backend = { ...makeFakeBackend({ id: "fake", capabilities: { historyRemoval: true } }), removeSessionHistory: async () => ({ outcome: "removed" as const }) };
  const deletion = createChatDeletion({ catalog: h.catalog, backends: async () => [backend], busy: () => false, retired: () => {} });
  const result = await deletion.delete({ operationId: "delete-voyage", principalId: h.owner.id, target: { sessionId: "voyage" }, expected: { backendId: "fake", generation: 1 } });
  expect(result, "GOOGLE_DELETE_COMPLETE").toMatchObject({ status: "retired", receipt: { status: "removed" } });
  expect(h.db.query("SELECT session_id FROM google_read_grants").all(), "GOOGLE_GRANT_SCRUBBED").toEqual([{ session_id: "aeaea" }]);
  expect(h.db.query("SELECT session_id FROM google_read_answers").all(), "GOOGLE_DIALOG_SCRUBBED").toEqual([{ session_id: "aeaea" }]);
  await expect(h.store.recordAnswer({ ...h.answer, id: "late-loom" }), "GOOGLE_DELETE_FENCES_LATE_DIALOG").rejects.toThrow();
  await expect(h.store.grant(h.context, "gmail.search", "late-grant"), "GOOGLE_DELETE_FENCES_LATE_GRANT").rejects.toThrow();
});

test("google handoff carries neither a read grant nor an answered dialog", async () => {
  const h = fixture();
  for (const session of ["voyage", "handoff-voyage"]) h.catalog.persistSessionStub(session, "Penelope waits", null, "fake", h.owner.id);
  await h.catalog.settled!();
  await h.store.grant(h.context, "gmail.search", "grant-loom"); await h.store.recordAnswer(h.answer);
  expect(await h.catalog.recordHandoff!("handoff-voyage", "handoff-loom", "voyage", 1), "GOOGLE_HANDOFF_RECORDED").toBe(true);
  // Nothing is copied under any key: the tables still hold only the source chat's rows.
  expect(h.db.query("SELECT session_id FROM google_read_grants").all(), "GOOGLE_HANDOFF_NO_GRANT").toEqual([{ session_id: "voyage" }]);
  expect(h.db.query("SELECT session_id FROM google_read_answers").all(), "GOOGLE_HANDOFF_NO_DIALOG").toEqual([{ session_id: "voyage" }]);
  expect(h.store.list(h.context)).toHaveLength(1); expect(h.store.answers("voyage")).toEqual([h.answer]);
});

// Native forks and imports are both discovered as unknown catalog identities by
// readSessionRecovery; this host has no separate fork/import write endpoint.
for (const path of ["fork", "import"] as const) test(`google native ${path} discovery carries no read authority or dialog`, async () => {
  const h = fixture(); const session = `${path}-voyage`;
  await h.store.grant(h.context, "gmail.search", "grant-loom"); await h.store.recordAnswer(h.answer);
  const backend = makeFakeBackend({ id: "fake", getHistory: async id => id === session ? [{ role: "assistant", content: "Odysseus repairs the raft.", toolCalls: [] }] : [] });
  const host = new WsHost({ registry: createStaticBackendRegistry([backend], "fake"), catalog: h.catalog }); dispose.push(() => host.close());
  expect(await readSessionRecovery(host, session, h.owner), "GOOGLE_NATIVE_HISTORY_DISCOVERED").toMatchObject({ kind: "ok", recovery: { sessionId: session } });
  expect(h.catalog.hasSession!(session), "GOOGLE_DISCOVERY_DOES_NOT_CREATE_AUTHORITY").toBe(false);
  expect(h.db.query("SELECT session_id FROM google_read_grants").all(), "GOOGLE_NATIVE_NO_GRANT").toEqual([{ session_id: "voyage" }]);
  expect(h.db.query("SELECT session_id FROM google_read_answers").all(), "GOOGLE_NATIVE_NO_DIALOG").toEqual([{ session_id: "voyage" }]);
  expect(h.store.list(h.context)).toHaveLength(1);
});

test("google grant store checks current durable principal authority at reservation", async () => {
  const h = fixture(); await h.store.grant(h.context, "gmail.search", "grant-loom");
  h.db.query("UPDATE principals SET revoked_at=? WHERE id=?").run(AT, h.owner.id);
  expect(await h.store.reserve(h.context, "gmail.search"), "GOOGLE_DURABLE_REVOCATION").toBeNull();
  h.db.query("UPDATE principals SET revoked_at=NULL WHERE id=?").run(h.owner.id);
  expect(h.store.list(h.context), "GOOGLE_REVOCATION_NO_RESURRECTION").toEqual([]);
});
