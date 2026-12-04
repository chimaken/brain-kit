// Google reads the host answered without a card, and the chat's read grants,
// in the open chat (#5215): every answered record is exactly one line or one
// entry in a grouped line, at the end of its turn; a search's reads offer no
// end; Google's words stay inert; nothing of the dialog reaches what this
// client sends. Then, against the host's real grant store, relay and routes
// (#4207) behind a loopback MCP fixture: ending a grant from a line or from
// the list sends one end per press, and the next read for that operation
// raises the card again. Keyless; nothing leaves 127.0.0.1.
//
// The DOM module import MUST stay first (./dom.ts explains why).
import { nativeFetch, registerGoogleReadAnsweredDom, unregisterGoogleReadAnsweredDom } from "./google-read-answered-dom.js";
registerGoogleReadAnsweredDom();

import { installSmokeHarness, PageSocket, flushPromises, render } from "./smoke-harness.js";
import { describe, expect, test } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { Hono } from "hono";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import { fakeMcp, prompt } from "../../../common/tests/support/google-mcp.js";
import type { AppEnv } from "../../../ui-server/src/app-env.js";
import { createUiDb } from "../../../ui-server/src/db/client.js";
import { createPrincipal } from "../../../ui-server/src/db/principals.js";
import type { GoogleAvailabilityStatus } from "../../../ui-server/src/google/credential.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../../../ui-server/src/google/host.js";
import { createGoogleReadApprovals, type GoogleReadApprovalStorage } from "../../../ui-server/src/google/read-approvals.js";
import { createGoogleReadGrants } from "../../../ui-server/src/google/read-grants.js";
import { createGoogleReadGrantRoutes } from "../../../ui-server/src/routes/google-read-grants.js";
import { HALL, ithacaMail } from "../../../ui-server/tests/fixtures/google-host-fixture.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";

installSmokeHarness(unregisterGoogleReadAnsweredDom);

const SESSION = "ithaca-loom";
const AT = Date.parse("2026-07-12T09:00:00Z");
const CHOICES = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
const LABELS = ["Allow", "Always allow this thread", "Always allow", "Don't allow"];

/** One answered record, as the host's `google_read_answered` frame carries it. */
function record(id: string, turnId: string, at: number, subject: string, answeredBy: GoogleReadAnswered["answeredBy"], search = false): GoogleReadAnswered {
  const operation = search ? "gmail.search" : "gmail.thread.get";
  return {
    id, sessionId: SESSION, turnId, at, operation, tool: "get_thread", choice: "ALLOW_ONCE", answeredBy,
    approval: {
      request: "read", operation, tool: "get_thread", arguments: { threadId: `19a1c0de0f2b${id.length}a0${at % 10}`, messageFormat: "full" },
      choices: CHOICES, labels: LABELS, message: `Read the thread **${subject}** · Penelope · 12 Jul`, question: "Allow Brain to run get_thread?", sessionGrant: false,
    },
  };
}

const GRANT = { kind: "grant", id: "grant-threads" } as const;
const SEARCH = { kind: "search" } as const;
const HOSTILE = "Wool for the shroud \u202Etxt.exe** · see [the ledger](https://ithaca-steward.example/ledger) **";

/** A root whose read-grant routes answer as `grants` says, every other route with an empty page, and every request recorded. */
function pageRoot(grants: (url: URL, init?: RequestInit) => Promise<Response> | Response) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const at = new URL(String(url), "http://localhost");
      if (!at.pathname.includes("/google/read-grants")) return Response.json({ entries: [], providers: [], backends: {}, slugs: {}, models: [], sessions: [] });
      requests.push({ method: init?.method ?? "GET", path: at.pathname, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}) });
      return grants(at, init ?? undefined);
    },
  });
  return { root, requests, ends: () => requests.filter((r) => r.method === "POST").map((r) => r.body) };
}

/** The open chat, on a connected page socket, drawn by the public ChatPage. */
function openChat(root: ReturnType<typeof createBrainUiRoot>) {
  globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
  const chat = root.stores.chat.getState();
  chat.setMessages(SESSION, []);
  chat.setActiveSession(SESSION);
  const release = root.connection.connect();
  const socket = PageSocket.instances.at(-1)!;
  act(() => socket.open());
  const view = render(<BrainUiProvider root={root}><ChatPage /></BrainUiProvider>);
  const say = (turnId: string, text: string) => act(() => {
    socket.deliver({ type: "text_delta", text, sessionId: SESSION, turnId });
    root.connection.flushChatDeltas();
  });
  const end = (turnId: string) => act(() => socket.deliver({ type: "result", sessionId: SESSION, turnId, costUsd: 0, durationMs: 1, numTurns: 1, isError: false }));
  const answered = (answer: GoogleReadAnswered) => act(() => socket.deliver({ type: "google_read_answered", sessionId: answer.sessionId, turnId: answer.turnId, answer }));
  const lines = () => [...view.container.querySelectorAll<HTMLElement>("[data-google-read-answered]")];
  const done = () => { view.unmount(); release(); root.dispose(); };
  return { socket, view, say, end, answered, lines, done };
}

/** Opens every line and returns the record id of each dialog drawn, in order. */
function openAll(container: HTMLElement): string[] {
  for (const toggle of container.querySelectorAll<HTMLElement>("[data-google-answered-toggle][aria-expanded='false']")) fireEvent.click(toggle);
  return [...container.querySelectorAll<HTMLElement>("[data-google-answered-dialog]")].map((el) => el.getAttribute("data-google-answered-dialog")!);
}

describe("answered Google reads in the open chat (#5215)", () => {
  const LIVE = [{ id: "grant-threads", operation: "gmail.thread.get", grantedAt: AT - 60_000, expiresAt: AT + 86_340_000, answeredCount: 3, limit: 100 }];

  test("every answered record is exactly one line or one grouped entry, at the end of its turn, and a replay adds nothing", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      const records = [
        record("a1", "t1", AT + 1, "The loom, again", GRANT),
        record("h1", "t1", AT + 2, "The loom, again", SEARCH, true),
        record("h2", "t1", AT + 3, "Wool for the shroud", SEARCH, true),
        record("h3", "t1", AT + 4, "Suitors at supper, a count", SEARCH, true),
        record("a2", "t1", AT + 5, HOSTILE, GRANT),
        // A read answered before its turn drew anything.
        record("o1", "t2", AT + 6, "Suitors at supper, a count", GRANT),
      ];
      for (const answer of records) page.answered(answer);
      // Session resume replays records by id.
      page.answered(records[0]!);
      page.answered(records[2]!);
      await act(flushPromises);
      const ids = records.map((r) => r.id).sort();

      expect(page.lines().map((line) => [line.dataset.answeredBy, line.dataset.entries]), "ONE_LINE_PER_RUN").toEqual([
        ["grant", "1"], ["search", "3"], ["grant", "1"], ["grant", "1"],
      ]);
      const t1 = page.view.container.querySelector<HTMLElement>("[data-google-read-answered-turn='t1']")!;
      expect(t1.querySelectorAll("[data-google-read-answered]"), "t1's lines close t1's turn").toHaveLength(3);
      expect(page.view.container.querySelector("[data-google-read-answered-turn='']")!.querySelectorAll("[data-google-read-answered]"),
        "a record whose turn drew nothing yet is drawn after the transcript").toHaveLength(1);
      expect(openAll(page.view.container).sort(), "EXACTLY_ONE_ENTRY_EACH").toEqual(ids);

      // Its turn starts drawing: the record moves into it, still once.
      page.end("t1");
      page.say("t2", "Counting the suitors.");
      expect(page.view.container.querySelector("[data-google-read-answered-turn='']"), "no record left without its turn").toBeNull();
      expect(page.view.container.querySelector("[data-google-read-answered-turn='t2']")!.querySelectorAll("[data-google-read-answered]")).toHaveLength(1);
      expect(openAll(page.view.container).sort(), "EXACTLY_ONE_ENTRY_EACH_AFTER_MOVE").toEqual(ids);
    } finally { page.done(); }
  });

  test("a grant's lines offer its end once the list names it live; a search's line never does", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      for (const answer of [record("a1", "t1", AT + 1, "The loom, again", GRANT), record("h1", "t1", AT + 2, "Wool for the shroud", SEARCH, true)]) page.answered(answer);
      await waitFor(() => expect(page.view.getAllByRole("button", { name: "End this chat's grant for reading threads" }).length).toBeGreaterThan(0));
      const [grantLine, searchLine] = page.lines();
      expect(grantLine!.querySelectorAll("[data-bk-button]"), "the grant's line ends it").toHaveLength(1);
      expect(searchLine!.querySelectorAll("[data-bk-button]"), "SEARCH_LINE_NO_END").toHaveLength(0);
      expect(searchLine!.dataset.answeredBy, "the search's line names the search").toBe("search");
      expect(page.view.container.querySelector("[data-google-read-grants]"), "the list sits with the chat's grants").not.toBeNull();
    } finally { page.done(); }
  });

  test("Google's words in a line are inert, and none of the dialog reaches the transcript's messages or anything sent", async () => {
    const { root } = pageRoot(() => Response.json({ grants: [] }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the shroud thread.");
      page.answered(record("a2", "t1", AT + 1, HOSTILE, GRANT));
      await act(flushPromises);
      const summary = page.lines()[0]!.querySelector<HTMLElement>("[data-google-answered-summary]")!;
      expect(summary.querySelectorAll("a, img").length, "TRANSCRIPT_LINE_NO_LINK").toBe(0);
      expect(summary.querySelector("[data-hidden-char]")?.getAttribute("data-hidden-char"), "TRANSCRIPT_LINE_BIDI_VISIBLE").toBe("‹U+202E›");
      expect(summary.textContent).not.toContain("\u202E");
      openAll(page.view.container);
      const messages = JSON.stringify(root.stores.chat.getState().buffers[SESSION]!.messages);
      const sent = page.socket.sent.join("\n");
      for (const words of ["Wool for the shroud", "Allow Brain to run get_thread?", "ithaca-steward.example"]) {
        expect(messages, `NOT_IN_MESSAGES: ${words}`).not.toContain(words);
        expect(sent, `NOT_SENT: ${words}`).not.toContain(words);
      }
    } finally { page.done(); }
  });
});

/* ── Against the host's real grant store, relay and routes (#4207) ───────── */

const POLICY = resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] });
const HASH = "ithaca-policy";

/**
 * The host's Google read path as `createApp` wires it: the real relay, grant
 * store and owner routes over an in-memory session database, Google's MCP
 * server as the loopback fixture asking before every read. The relay's
 * answered records and cards reach the page as the host's frames.
 */
function googleHost(deliver: (frame: unknown) => void, decide: (request: PermissionRequest) => Promise<PermissionDecision>) {
  const db = createUiDb(":memory:");
  const owner = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 86400 * 365 });
  const store = createGoogleReadGrants(db);
  const status = { state: "available", reason: null, detail: null, home: { path: "/ithaca/google", check: "ok" }, token: { present: true, opens: true },
    account: { email: "odysseus@example.com", subject: "ithaca-account" }, scopes: [], connectedAt: "2026-07-12T08:00:00Z", revoked: false } as GoogleAvailabilityStatus;
  const credential = { status: async () => structuredClone(status), accessToken: async () => "loom", onInvalidToken: async () => false };
  const mail = ithacaMail();
  const asked = new Map<string, number>();
  // Google asks before every mail read: the first call of each pair is the dialog, the answered one returns the mail.
  // The label names the structured view resolves are answered without a dialog, as in the host's own suite.
  const fake = fakeMcp({ respond: (name, args) => {
    if (name === "list_labels") return mail.list_labels;
    const key = `${name}:${args.threadId ?? args.query}`;
    const n = asked.get(key) ?? 0;
    asked.set(key, n + 1);
    return n % 2 === 0 ? { result: prompt(CHOICES, LABELS) } : mail[`${name} ${args.threadId}`] ?? mail[name];
  } });
  const storage: GoogleReadApprovalStorage = { store, brainId: "ithaca", hostEpoch: "ithaca-host", policyHash: () => HASH,
    answered: (answer) => deliver({ type: "google_read_answered", sessionId: answer.sessionId, turnId: answer.turnId, answer }) };
  // The fixture calls the global fetch: the host's calls take Bun's, not the page's happy-dom one.
  const hostFetch = (url: string, init: RequestInit) => {
    const page = globalThis.fetch;
    globalThis.fetch = nativeFetch;
    try { return fake.fetch(url, init); } finally { globalThis.fetch = page; }
  };
  const tools = createGoogleToolsHost({ credential, fetch: hostFetch, principal: () => "owner", now: () => AT, untrusted: async () => {}, audit: () => {}, readApprovals: storage });
  const contexts = createGoogleReadApprovals({ credential, principal: () => "owner", storage, now: () => AT });
  const routes = createGoogleReadGrantRoutes({ brainId: "ithaca", store, authorized: () => true, owns: (_principal, sessionId) => sessionId === SESSION,
    context: (principalId, sessionId) => contexts.context({ principalId, sessionId: () => sessionId, policy: () => POLICY, policyHash: () => HASH }) });
  const app = new Hono<AppEnv>().use("*", async (c, next) => { c.set("principal", owner); await next(); }).route("/api", routes);
  const cards: PermissionRequest[] = [];
  const turn = (turnId: string): GoogleToolsTurn => ({ turnId, sessionId: () => SESSION, principalId: owner.id, posture: "interactive", policy: () => POLICY,
    policyHash: () => HASH, routing: async () => null, tainted: () => false, isCurrent: () => true,
    requestPermission: async (request) => { cards.push(request); return decide(request); } });
  const read = (turnId: string) => tools.call(turn(turnId), { tool: "brain_google_gmail_read", input: { target: "thread", id: HALL, view: "structured" } });
  const grants = () => (db.query("SELECT id FROM google_read_grants").all() as { id: string }[]).map((row) => row.id);
  return { app, read, cards, grants, close: async () => { await fake.stop(); db.close(); } };
}

describe("ending a read grant against the host (#5215, #4207)", () => {
  test("from a line and from the list: one end per press, and the next read raises the card again", async () => {
    let page: ReturnType<typeof openChat> | undefined;
    // A card the host raises reaches the page as its frame; the page's answer, read off the socket, ends the host's wait.
    const host = googleHost((frame) => page!.socket.deliver(frame), (request) => {
      page!.socket.deliver({ type: "tool_approval_request", sessionId: SESSION, turnId: "t1", toolUseId: request.toolUseId, toolName: request.toolName,
        input: request.input, kind: "google", description: request.description });
      return new Promise((resolve) => {
        const poll = setInterval(() => {
          const reply = page!.socket.sent.map((data) => JSON.parse(data) as { type: string; toolUseId?: string; updatedInput?: Record<string, unknown>; forSession?: boolean })
            .find((frame) => frame.toolUseId === request.toolUseId && (frame.type === "tool_approval" || frame.type === "tool_denial"));
          if (!reply) return;
          clearInterval(poll);
          resolve(reply.type === "tool_approval"
            ? { behavior: "allow", updatedInput: reply.updatedInput!, ...(reply.forSession ? { forSession: true } : {}) }
            : { behavior: "deny", message: "", userDenied: true });
        }, 5);
      });
    });
    const { root, ends } = pageRoot((url, init) => host.app.fetch(new Request(url, init)));
    page = openChat(root);
    const view = page.view;
    /** A read the host carries to a card: the card is drawn, the owner presses `choice`, the read completes. */
    async function readThroughCard(choice: string) {
      const before = host.cards.length;
      const pending = host.read("t1");
      await waitFor(() => expect(host.cards.length).toBe(before + 1));
      await waitFor(() => expect(view.queryAllByRole("button", { name: choice }).length).toBeGreaterThan(0));
      fireEvent.click(view.getAllByRole("button", { name: choice }).at(-1)!);
      await act(async () => { expect((await pending).ok).toBe(true); });
    }
    /** A read the host answers itself, through a grant: no card. */
    async function readThroughGrant() {
      const before = host.cards.length;
      await act(async () => { expect((await host.read("t1")).ok).toBe(true); });
      expect(host.cards.length, "the grant answered: no card").toBe(before);
    }
    try {
      page.say("t1", "Reading the hall thread.");

      // The owner grants reading threads for the session; the next read is answered without a card, as one line.
      await readThroughCard("Allow for this session, Brain");
      const [first] = host.grants();
      expect(first, "the host keeps the session grant").toBeDefined();
      await readThroughGrant();
      await waitFor(() => expect(within(page!.lines()[0]!).getByRole("button", { name: "End this chat's grant for reading threads" })).toBeTruthy());
      expect(page.lines()).toHaveLength(1);

      // Ended from the line: one press, one end; a second press while it is on its way sends nothing.
      const fromLine = within(page.lines()[0]!).getByRole("button", { name: "End this chat's grant for reading threads" });
      fireEvent.click(fromLine);
      fireEvent.click(fromLine);
      await waitFor(() => expect(ends(), "LINE_END_SENT_ONCE").toEqual([{ id: first }]));
      await waitFor(() => expect(page!.lines()[0]!.querySelector("[data-google-grant-ended]")).not.toBeNull());
      await act(flushPromises);
      expect(ends(), "LINE_END_SENT_ONCE").toEqual([{ id: first }]);
      expect(host.grants(), "the host ended it").toEqual([]);

      // The next read for that operation raises the card again, with the session choice.
      await readThroughCard("Allow for this session, Brain");
      expect(host.cards, "NEXT_READ_RAISES_CARD").toHaveLength(2);
      const [second] = host.grants();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);

      // Ended from the list: one press, one end.
      await readThroughGrant();
      const list = () => view.container.querySelector<HTMLElement>("[data-google-read-grants]")!;
      await waitFor(() => expect(list().querySelector(`[data-google-read-grant='${second}'][data-state='live']`)).not.toBeNull());
      const row = list().querySelector<HTMLElement>(`[data-google-read-grant='${second}']`)!;
      fireEvent.click(within(row).getByRole("button", { name: "End this chat's grant for reading threads" }));
      await waitFor(() => expect(ends(), "LIST_END_SENT_ONCE").toEqual([{ id: first }, { id: second }]));
      await waitFor(() => expect(list().querySelector(`[data-google-read-grant='${second}'][data-state='ended']`)).not.toBeNull());
      await act(flushPromises);
      expect(ends(), "LIST_END_SENT_ONCE").toEqual([{ id: first }, { id: second }]);
      expect(list().querySelector(`[data-google-read-grant='${first}']`)?.getAttribute("data-state"), "the first grant's row says it ended").toBe("ended");
      expect(host.grants()).toEqual([]);

      await readThroughCard("Allow once");
      expect(host.cards, "NEXT_READ_RAISES_CARD_AFTER_LIST_END").toHaveLength(3);
      expect(page.lines().filter((line) => line.dataset.answeredBy === "grant"), "two reads answered by grants: two lines").toHaveLength(2);
    } finally {
      page.done();
      await host.close();
    }
  });
});
