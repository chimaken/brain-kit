/**
 * A confirmed Google disconnect deletes the marked chats on a host whose
 * Google owner is the ambient principal (#5553): the principal that may
 * confirm a disconnect may delete the chats it lists, a no-auth host's or a
 * Tailscale host's ambient principal included, and only those. Ordinary chat
 * deletion keeps its rule. Through `createApp`, a non-owner's `/api/status`
 * carries no `google` field and its confirm is refused.
 *
 * On a file-backed SQLite write worker with the real session catalog, chat
 * deletion, disconnect store and disconnect; the credential and the tools'
 * fence are stubs, since #5124's own tests cover them. Keyless, offline,
 * Odysseus fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createUiDb } from "../src/db/client.js";
import { ambientPrincipalId, createPrincipal, resolveAmbientPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createGoogleDisconnect } from "../src/google/disconnect.js";
import { createGoogleDisconnectStore } from "../src/google/disconnect-store.js";
import type { AuthMode } from "../src/middleware/auth.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { testServerConfig } from "./helpers/test-config.js";

const ROOT = resolve(import.meta.dir, "../../..");
const MARKED_AT = Date.parse("2026-07-12T09:05:00Z");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A backend that removes its native history on request. */
function removing(base: AgentBackend): AgentBackend {
  return { ...base, capabilities: { ...base.capabilities, historyRemoval: true }, removeSessionHistory: async () => ({ outcome: "removed" }) } as AgentBackend;
}

/** A host's chats, marks, chat deletion and disconnect, under `authMode`. */
async function host(authMode: AuthMode, options: { busy?: (sessionId: string) => boolean } = {}) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-ambient-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = createUiDb(join(root, "ui.db")), writer = openSqliteWriter(db);
  const activity = createOffloopActivityStore(db, writer);
  const catalog = createSessionCatalog(() => db, undefined, undefined, { writer, pricing: { resolve: () => null }, store: activity });
  cleanups.push(async () => { await catalog.settled!(); await writer.close(); db.close(); });
  const store = createGoogleDisconnectStore(db, writer);
  const backend = removing(makeFakeBackend({ id: "claude" }));
  const busy = options.busy ?? (() => false);
  const deletion = createChatDeletion({ catalog, backends: async () => [backend], busy: identities => identities.sessions.some(busy), retired: () => {} });
  // The credential's and the fence's own behaviour is #5124's: here the grant revokes and the home empties.
  const credential = {
    status: async () => ({ state: "available", reason: null, account: { email: "odysseus@example.com" }, revocation: null }),
    disconnect: async () => ({ revocation: { state: "revoked", reason: null }, token: "removed", removed: ["token.json"], failed: [], account: "odysseus@example.com" }),
  } as never;
  const tools = { fence: async () => {}, purge: () => {} } as never;
  const disconnect = createGoogleDisconnect({ db, store, credential, tools, deletion, authMode });
  async function chat(sessionId: string, principalId: string, marked = true) {
    catalog.persistSessionStub(sessionId, `The ${sessionId} chat`, null, "claude", principalId);
    await catalog.settled!();
    if (marked) await store.mark(sessionId, MARKED_AT);
  }
  const retired = (sessionId: string) => db.query("SELECT COUNT(*) AS n FROM chat_retired_identities WHERE kind='session' AND id=?").get(sessionId) as { n: number };
  const reviewed = () => store.marked().map(chat => chat.sessionId);
  return { db, store, deletion, disconnect, chat, retired, reviewed };
}

describe("a disconnect on a host whose Google owner is the ambient principal", () => {
  test("no-auth host: confirming deletes every marked chat not kept, leaves the rest, and answers complete", async () => {
    const h = await host("none");
    const ambient = resolveAmbientPrincipal(h.db, "none", "No authentication", "No authentication").id;
    for (const sessionId of ["voyage", "ogygia", "aeaea"]) await h.chat(sessionId, ambient);
    await h.chat("scheria", ambient, false);
    const outcome = await h.disconnect.confirm(ambient, { reviewed: h.reviewed(), keep: ["aeaea"] });
    expect(outcome, "AMBIENT_DISCONNECT_COMPLETE none").toMatchObject({ ok: true, result: { status: "complete",
      chats: { deleted: ["ogygia", "voyage"], kept: [{ sessionId: "aeaea", holdsGoogleData: true }], failed: [] } } });
    expect(["voyage", "ogygia", "aeaea", "scheria"].map(id => h.retired(id).n), "AMBIENT_DISCONNECT_DELETES_ONLY_LISTED").toEqual([1, 1, 0, 0]);
  });

  test("Tailscale host: the device that confirms deletes every marked chat, another device's included, and answers complete", async () => {
    const h = await host("tailscale");
    const phone = resolveAmbientPrincipal(h.db, "tailscale", "100.101.102.103", "100.101.102.103").id;
    const laptop = resolveAmbientPrincipal(h.db, "tailscale", "100.101.102.104", "100.101.102.104").id;
    await h.chat("voyage", phone);
    await h.chat("ogygia", laptop);
    const outcome = await h.disconnect.confirm(laptop, { reviewed: h.reviewed(), keep: [] });
    expect(outcome, "AMBIENT_DISCONNECT_COMPLETE tailscale").toMatchObject({ ok: true, result: { status: "complete",
      chats: { deleted: ["ogygia", "voyage"], kept: [], failed: [] } } });
  });

  test("Tailscale host: another device's chat that is busy is not deleted, and the next confirm can delete it", async () => {
    let working = true;
    const h = await host("tailscale", { busy: sessionId => working && sessionId === "voyage" });
    const phone = resolveAmbientPrincipal(h.db, "tailscale", "100.101.102.103", "100.101.102.103").id;
    const laptop = resolveAmbientPrincipal(h.db, "tailscale", "100.101.102.104", "100.101.102.104").id;
    await h.chat("voyage", phone);
    const busy = await h.disconnect.confirm(laptop, { reviewed: h.reviewed(), keep: [] });
    expect(busy, "AMBIENT_DISCONNECT_BUSY_CHAT_KEPT").toMatchObject({ ok: true, result: { status: "partial", chats: { deleted: [], failed: [{ sessionId: "voyage", reason: "busy" }] } } });
    expect(h.retired("voyage").n, "AMBIENT_DISCONNECT_BUSY_CHAT_NOT_RETIRED").toBe(0);
    working = false;
    expect(await h.disconnect.confirm(laptop, { reviewed: h.reviewed(), keep: [] }), "AMBIENT_DISCONNECT_BUSY_CHAT_LATER")
      .toMatchObject({ ok: true, result: { status: "complete", chats: { deleted: ["voyage"] } } });
  });

  test("ordinary deletion keeps its rule: an ambient caller cannot delete a chat, marked or not, outside a disconnect", async () => {
    const h = await host("none");
    const ambient = resolveAmbientPrincipal(h.db, "none", "No authentication", "No authentication").id;
    await h.chat("voyage", ambient);
    await h.chat("scheria", ambient, false);
    for (const sessionId of ["voyage", "scheria"]) {
      const answer = await h.deletion.delete({ operationId: `delete-${sessionId}`, principalId: ambient, target: { sessionId }, expected: { backendId: "claude", generation: 1 } });
      expect(answer, `AMBIENT_ORDINARY_DELETE_REFUSED ${sessionId}`).toEqual({ status: "refused", reason: "unauthorized" });
    }
    expect(h.retired("voyage").n, "AMBIENT_ORDINARY_DELETE_RETIRES_NOTHING").toBe(0);
  });

  test("a disconnect's deletion reaches only a marked chat, and only for the Google owner at the moment of the delete", async () => {
    const none = await host("none");
    const ambient = resolveAmbientPrincipal(none.db, "none", "No authentication", "No authentication").id;
    await none.chat("scheria", ambient, false);
    const unmarked = await none.deletion.delete({ operationId: "google-disconnect:scheria", principalId: ambient, target: { sessionId: "scheria" },
      expected: { backendId: "claude", generation: 1 }, googleDisconnect: { authMode: "none" } } as never);
    expect(unmarked, "DISCONNECT_DELETE_UNMARKED_REFUSED").toEqual({ status: "refused", reason: "unavailable" });

    // A proxy's upstream user is its own account, never the Google owner.
    const proxy = await host("proxy");
    const penelope = resolveAmbientPrincipal(proxy.db, "proxy", "penelope", "Penelope").id;
    await proxy.chat("voyage", penelope);
    const foreign = await proxy.deletion.delete({ operationId: "google-disconnect:voyage", principalId: penelope, target: { sessionId: "voyage" },
      expected: { backendId: "claude", generation: 1 }, googleDisconnect: { authMode: "proxy" } } as never);
    expect(foreign, "DISCONNECT_DELETE_NON_OWNER_REFUSED").toEqual({ status: "refused", reason: "unauthorized" });
    const confirmed = await proxy.disconnect.confirm(penelope, { reviewed: proxy.reviewed(), keep: [] });
    expect(confirmed, "DISCONNECT_NON_OWNER_DELETES_NOTHING").toMatchObject({ ok: true, result: { status: "partial", chats: { deleted: [], failed: [{ sessionId: "voyage", reason: "unauthorized" }] } } });

    // An owner login of a password host is the Google owner too, and stays so for its disconnect.
    const password = await host("password");
    const owner = createPrincipal(password.db, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 86_400 }).id;
    await password.chat("ithaca", owner);
    expect(await password.disconnect.confirm(owner, { reviewed: password.reviewed(), keep: [] }), "OWNER_LOGIN_DISCONNECT_COMPLETE")
      .toMatchObject({ ok: true, result: { status: "complete", chats: { deleted: ["ithaca"] } } });
  });
});

describe("through createApp", () => {
  async function app(mode: "none" | "proxy") {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-ambient-app-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "brain"), { recursive: true });
    const backend = removing(makeFakeBackend({ id: "claude" }));
    const wired = await createFixtureApp({
      config: testServerConfig({ brain: join(root, "brain"), db: join(root, "ui.db") },
        { AUTH_MODE: mode, ...(mode === "proxy" ? { TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" } : {}) }),
      observability: createRecordingObservability(),
      registry: createStaticBackendRegistry([backend], backend.id),
    });
    cleanups.push(() => wired.close());
    return wired;
  }
  const get = (wired: Awaited<ReturnType<typeof app>>, path: string, headers: Record<string, string> = {}) => wired.fetch(new Request(`http://localhost${path}`, { headers }));
  const post = (wired: Awaited<ReturnType<typeof app>>, path: string, body: unknown, headers: Record<string, string> = {}) =>
    wired.fetch(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

  test("a non-owner's /api/status carries no google field and its confirm is refused; the no-auth owner's carries it, and its confirm deletes the marked chat", async () => {
    const proxy = await app("proxy");
    const upstream = { "x-forwarded-user": "penelope" };
    const status = await get(proxy, "/api/status", upstream);
    expect(status.status, "NON_OWNER_STATUS_ANSWERS").toBe(200);
    expect("google" in (await status.json() as Record<string, unknown>), "NON_OWNER_STATUS_NO_GOOGLE").toBe(false);
    expect((await post(proxy, "/api/google/disconnect", { reviewed: [], keep: [] }, upstream)).status, "NON_OWNER_CONFIRM_REFUSED").toBe(403);

    const none = await app("none");
    const owner = await get(none, "/api/status");
    expect((await owner.json() as Record<string, unknown>).google, "OWNER_STATUS_HAS_GOOGLE").toMatchObject({ state: "unavailable" });
    const ambient = ambientPrincipalId("none", "No authentication");
    none.wsHost.catalog.persistSessionStub("voyage", "The voyage chat", null, "claude", ambient);
    await none.wsHost.catalog.settled?.();
    none.db.query("INSERT INTO google_chat_markers (session_id, marked_at) VALUES ('voyage', ?)").run(MARKED_AT);
    const preview = await (await get(none, "/api/google/disconnect")).json() as { chats: { sessionId: string }[] };
    expect(preview.chats.map(chat => chat.sessionId), "APP_PREVIEW_LISTS_THE_CHAT").toEqual(["voyage"]);
    const answer = await (await post(none, "/api/google/disconnect", { reviewed: ["voyage"], keep: [] })).json() as { chats: unknown };
    // This host has no Google home, so the answer is partial for the home; the chat is deleted all the same.
    expect(answer.chats, "APP_AMBIENT_DISCONNECT_DELETES").toEqual({ deleted: ["voyage"], kept: [], failed: [] });
  });
});
