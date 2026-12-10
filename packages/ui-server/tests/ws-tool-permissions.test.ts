/**
 * "Always allow" tool grants: a remembered tool is auto-approved without a
 * card, `always: true` on an approval persists the grant, and kind "command"
 * confirmations (destructive-bash patterns) can neither be remembered nor
 * auto-answered — the seatbelt stays per-use. Plus the management routes.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import type {
  AgentBackend,
  PermissionDecision,
  PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { createWsHandlers } from "../src/ws/connection";
import { resultFrame } from "./helpers/fake-backend";
import { fakeClient } from "./helpers/fake-socket";
import type { ToolPermissions } from "../src/ws/host";
import { createToolPermissionRoutes } from "../src/routes/tool-permissions";
import { getAutoAllowedTools, setAutoAllowedTools } from "../src/db/settings";
import {
  closeDb,
  getDb,
  handleClientMessage,
  resetForTests,
  setBackendForTests,
  setToolPermissionsForTests,
  testHost,
} from "./helpers/test-host";
import { testPrincipal } from "./helpers/principal";
import { until as waitFor } from "../../../tests/helpers/until";

interface TurnControl {
  request: (req: Omit<PermissionRequest, "toolUseId">, id: string) => Promise<PermissionDecision>;
  finish: () => void;
}

function permissionBackend() {
  const controls: TurnControl[] = [];
  const backend: AgentBackend = {
    id: "fake",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: true,
      attachments: true,
      askUser: false,
      costReporting: true,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "default", label: "Default" }],
    async startTurn(req) {
      const sessionId = req.sessionId ?? "s1";
      req.bridge.emit({ type: "session_info", sessionId, isNew: true, providerId: "default" });
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      controls.push({
        request: (r, id) => req.bridge.requestPermission({ ...r, toolUseId: id }),
        finish: () => {
          req.bridge.emit(resultFrame(sessionId));
          resolveDone();
        },
      });
      await done;
    },
    async listSessions() {
      return [];
    },
    async getHistory() {
      return [];
    },
  };
  return { backend, controls };
}


/** In-memory grants store mirroring the app's db-backed one. */
function memoryGrants(initial: string[] = []) {
  const set = new Set(initial);
  const tp: ToolPermissions = {
    isAutoAllowed: (name) => set.has(name),
    add: (name) => { set.add(name); },
  };
  return { tp, set };
}

const openEvt = {} as Event;

async function startTurn(controls: TurnControl[]) {
  const host = testHost();
  const handlers = createWsHandlers(host, testPrincipal());
  const client = fakeClient();
  await handlers.onOpen(openEvt, client.ws);
  await handleClientMessage(client.ws, { type: "chat_message", text: "hi" });
  await waitFor(() => controls.length === 1);
  return { host, client };
}

describe("always-allow grants over the ws bridge", () => {
  beforeEach(() => {
    resetForTests();
    closeDb();
  });
  afterEach(() => {
    resetForTests();
    closeDb();
  });

  test("a remembered tool auto-approves with no card", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp } = memoryGrants(["mcp__github__create_issue"]);
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);

    const decision = await controls[0]!.request(
      { toolName: "mcp__github__create_issue", input: {}, kind: "tool" },
      "t1"
    );
    expect(decision.behavior).toBe("allow");
    expect(host.coordinator.pendingApprovals.size).toBe(0);
    expect(client.sent.some((f) => f.type === "tool_approval_request")).toBe(false);
    controls[0]!.finish();
  });

  test("a kind 'command' request is NEVER auto-answered, even when remembered", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp } = memoryGrants(["Bash"]);
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);

    let decision: PermissionDecision | null = null;
    void controls[0]!
      .request({ toolName: "Bash", input: { command: "rm -rf x" }, kind: "command" }, "t2")
      .then((d) => {
        decision = d;
      });
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    expect(decision).toBeNull();
    const card = client.sent.find((f) => f.type === "tool_approval_request") as
      | { kind?: string; turnId?: string }
      | undefined;
    expect(card?.kind).toBe("command");

    await handleClientMessage(client.ws, {
      type: "tool_approval",
      toolUseId: "t2",
      turnId: card!.turnId,
    });
    await waitFor(() => decision !== null);
    controls[0]!.finish();
  });

  test("always: true persists the grant; the next request needs no card", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp, set } = memoryGrants();
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);

    let decision: PermissionDecision | null = null;
    void controls[0]!
      .request({ toolName: "mcp_proxy_tool", input: {}, kind: "tool" }, "t3")
      .then((d) => {
        decision = d;
      });
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    const card = client.sent.find((f) => f.type === "tool_approval_request") as
      | { turnId?: string }
      | undefined;

    await handleClientMessage(client.ws, {
      type: "tool_approval",
      toolUseId: "t3",
      always: true,
      turnId: card!.turnId,
    });
    await waitFor(() => decision !== null);
    expect(decision!.behavior).toBe("allow");
    expect(set.has("mcp_proxy_tool")).toBe(true);

    // Second request for the same tool: answered without a card.
    const second = await controls[0]!.request(
      { toolName: "mcp_proxy_tool", input: {}, kind: "tool" },
      "t4"
    );
    expect(second.behavior).toBe("allow");
    expect(host.coordinator.pendingApprovals.size).toBe(0);
    controls[0]!.finish();
  });

  test("google cards never use or populate toolAutoAllow and validate choices before claiming", async () => {
    const { backend, controls } = permissionBackend(); setBackendForTests(backend);
    const tool = "brain_google_gmail_read";
    const { tp, set } = memoryGrants([tool]); setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);
    let decision: PermissionDecision | null = null;
    const request = { toolName: tool, kind: "google" as const, input: { request: "read", operation: "gmail.thread.get", tool: "get_thread", arguments: { threadId: "19a0c3d2e4f50601" },
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], sessionGrant: true } };
    const pending = controls[0]!.request(request, "google-card").then(value => { decision = value; });
    try {
      await waitFor(() => host.coordinator.pendingApprovals.size === 1 || decision !== null);
      expect(decision, "GOOGLE_NOT_AUTO_ALLOWED").toBeNull();
      const frame = client.sent.find(frame => frame.type === "tool_approval_request") as { turnId: string; rememberable?: boolean };
      expect(frame.rememberable, "GOOGLE_NOT_REMEMBERABLE").toBe(false);
      set.clear();
      for (const extra of [{ updatedInput: { choice: "UNKNOWN" } }, { updatedInput: { choice: "ALLOW_TOOL_ALWAYS" }, forSession: true },
        { updatedInput: { choice: "ALLOW_ONCE" }, forSession: true, channel: "voice" as const }]) {
        await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-card", turnId: frame.turnId, ...extra });
        expect(host.coordinator.pendingApprovals.size, "GOOGLE_INVALID_ANSWER_STAYS_PENDING").toBe(1);
        expect(decision).toBeNull();
      }
      await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-card", turnId: frame.turnId, updatedInput: { choice: "ALLOW_ONCE" }, forSession: true, always: true });
      await pending;
      expect(decision as PermissionDecision | null, "GOOGLE_SESSION_CHOICE_REACHES_HOST").toEqual({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true, always: true });
      expect([...set], "GOOGLE_NOT_REMEMBERED").toEqual([]);
    } finally { controls[0]!.finish(); }
  });

  test("google only an owner can grant or deny and a real denial is marked", async () => {
    const { backend, controls } = permissionBackend(); setBackendForTests(backend);
    const { host, client } = await startTurn(controls);
    const request = { toolName: "brain_google_gmail_read", kind: "google" as const, input: { request: "read", operation: "gmail.thread.get", tool: "get_thread", arguments: {},
      choices: ["ALLOW_ONCE", "DENY_ONCE"], sessionGrant: false } };
    let decision: PermissionDecision | null = null;
    const pending = controls[0]!.request(request, "google-owner").then(value => { decision = value; });
    try {
      await waitFor(() => host.coordinator.pendingApprovals.size === 1);
      const frame = client.sent.find(frame => frame.type === "tool_approval_request") as { turnId: string };
      await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-owner", turnId: frame.turnId, updatedInput: { choice: "ALLOW_ONCE" }, forSession: true });
      expect(host.coordinator.pendingApprovals.size, "GOOGLE_UNOFFERED_GRANT_STAYS_PENDING").toBe(1);
      const stranger = fakeClient();
      const handlers = createWsHandlers(host, { ...testPrincipal(), id: "eurylochus", kind: "agent", authMethod: "delegated" });
      await handlers.onOpen(openEvt, stranger.ws);
      for (const reply of [{ type: "tool_approval", updatedInput: { choice: "ALLOW_ONCE" } }, { type: "tool_denial", message: "Keep weaving" }]) {
        await handlers.onMessage({ data: JSON.stringify({ ...reply, toolUseId: "google-owner", turnId: frame.turnId }) } as MessageEvent, stranger.ws);
        expect(decision, "GOOGLE_NONOWNER_CANNOT_ANSWER").toBeNull();
        expect(host.coordinator.pendingApprovals.size, "GOOGLE_NONOWNER_CARD_STAYS_PENDING").toBe(1);
      }
      await handleClientMessage(client.ws, { type: "tool_denial", toolUseId: "google-owner", turnId: frame.turnId, message: "Keep weaving" });
      await pending;
      expect(decision as PermissionDecision | null, "GOOGLE_OWNER_DENIAL_MARKED").toEqual({ behavior: "deny", message: "Keep weaving", userDenied: true });
    } finally { controls[0]!.finish(); }
  });

  // #5127: the training warning is a `google` card that takes exactly Proceed, never for a session or always,
  // and never by voice; Don't send is the owner's denial.
  test("google training warning accepts only Proceed from the owner's card, and a denial is marked", async () => {
    for (const final of ["proceed", "deny"] as const) {
      const { backend, controls } = permissionBackend(); setBackendForTests(backend);
      const { host, client } = await startTurn(controls);
      const request = { toolName: "brain_google_gmail_read", kind: "google" as const, input: { request: "training",
        recipient: { kind: "model", backend: "claude", origin: "https://api.anthropic.com", billing: "subscription", vendor: "anthropic" }, account: "odysseus@example.com" } };
      let decision: PermissionDecision | null = null;
      const pending = controls[0]!.request(request, "google-training").then(value => { decision = value; });
      try {
        await waitFor(() => host.coordinator.pendingApprovals.size === 1 || decision !== null);
        expect(decision, "TRAINING_NOT_AUTO_ALLOWED").toBeNull();
        const frame = client.sent.find(frame => frame.type === "tool_approval_request") as { turnId: string; rememberable?: boolean };
        expect(frame.rememberable, "TRAINING_NOT_REMEMBERABLE").toBe(false);
        for (const extra of [{ updatedInput: { choice: "ALLOW_ONCE" } }, { updatedInput: { choice: "PROCEED" }, forSession: true },
          { updatedInput: { choice: "PROCEED" }, always: true }, { updatedInput: { choice: "PROCEED" }, channel: "voice" as const }, {}]) {
          await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-training", turnId: frame.turnId, ...extra });
          expect(host.coordinator.pendingApprovals.size, `TRAINING_INVALID_ANSWER_STAYS_PENDING ${JSON.stringify(extra)}`).toBe(1);
          expect(decision).toBeNull();
        }
        if (final === "proceed") await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-training", turnId: frame.turnId, updatedInput: { choice: "PROCEED" } });
        else await handleClientMessage(client.ws, { type: "tool_denial", toolUseId: "google-training", turnId: frame.turnId, message: "Keep the mail at home" });
        await pending;
        expect(decision as PermissionDecision | null, `TRAINING_ANSWER_REACHES_HOST ${final}`).toEqual(final === "proceed"
          ? { behavior: "allow", updatedInput: { choice: "PROCEED" } } : { behavior: "deny", message: "Keep the mail at home", userDenied: true });
      } finally { controls[0]!.finish(); }
    }
  });

  // #5126: the note card is a `google` card that takes exactly its one value, for this write alone, never by voice;
  // Don't write is the owner's denial.
  test("google note card accepts only its one value from the owner's card, and a denial is marked", async () => {
    for (const final of ["write", "deny"] as const) {
      const { backend, controls } = permissionBackend(); setBackendForTests(backend);
      const { host, client } = await startTurn(controls);
      const request = { toolName: "Write", kind: "google" as const, input: { request: "note_body", check: "copy", path: "notes/voyage.md", words: 64,
        preview: [{ field: "content", text: "Telemachus, the ship is provisioned and the crew will be at the harbour at first light." }], omitted: 0 } };
      let decision: PermissionDecision | null = null;
      const pending = controls[0]!.request(request, "google-note").then(value => { decision = value; });
      try {
        await waitFor(() => host.coordinator.pendingApprovals.size === 1 || decision !== null);
        expect(decision, "NOTE_CARD_NOT_AUTO_ALLOWED").toBeNull();
        const frame = client.sent.find(frame => frame.type === "tool_approval_request") as { turnId: string; rememberable?: boolean };
        expect(frame.rememberable, "NOTE_CARD_NOT_REMEMBERABLE").toBe(false);
        for (const extra of [{ updatedInput: { choice: "PROCEED" } }, { updatedInput: { choice: "ALLOW_ONCE" } }, { updatedInput: { choice: "WRITE_ONCE" }, forSession: true },
          { updatedInput: { choice: "WRITE_ONCE" }, always: true }, { updatedInput: { choice: "WRITE_ONCE" }, channel: "voice" as const }, {}]) {
          await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-note", turnId: frame.turnId, ...extra });
          expect(host.coordinator.pendingApprovals.size, `NOTE_CARD_INVALID_ANSWER_STAYS_PENDING ${JSON.stringify(extra)}`).toBe(1);
          expect(decision).toBeNull();
        }
        if (final === "write") await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "google-note", turnId: frame.turnId, updatedInput: { choice: "WRITE_ONCE" } });
        else await handleClientMessage(client.ws, { type: "tool_denial", toolUseId: "google-note", turnId: frame.turnId, message: "Keep it short" });
        await pending;
        expect(decision as PermissionDecision | null, `NOTE_CARD_ANSWER_REACHES_HOST ${final}`).toEqual(final === "write"
          ? { behavior: "allow", updatedInput: { choice: "WRITE_ONCE" } } : { behavior: "deny", message: "Keep it short", userDenied: true });
      } finally { controls[0]!.finish(); }
    }
  });

  test("Actor always approval reaches its consent service without remembering the generic execution tool", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp, set } = memoryGrants(["Apify Actor run"]);
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);
    let decision: PermissionDecision | null = null;
    void controls[0]!.request({ toolName: "Apify Actor run", input: { actor: { id: "SeaCharts01" } }, kind: "actor" }, "actor-once").then(value => { decision = value; });
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    expect(decision, "APIFY_NOT_AUTO_APPROVED_AS_GENERIC_TOOL").toBeNull();
    const frame = client.sent.find(frame => frame.type === "tool_approval_request") as { turnId: string };
    await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "actor-once", turnId: frame.turnId, always: true, channel: "card" });
    await waitFor(() => decision !== null);
    expect(decision, "APIFY_ALWAYS_CHOICE_REACHES_CONSENT").toMatchObject({ behavior: "allow", always: true });
    expect([...set]).toEqual(["Apify Actor run"]);
    set.delete("Apify Actor run");
    void controls[0]!.request({ toolName: "Apify Actor run", input: { actor: { id: "SirenSong02" } }, kind: "actor" }, "actor-other");
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    await handleClientMessage(client.ws, { type: "tool_approval", toolUseId: "actor-other", always: true, channel: "card" });
    expect(set.size, "APIFY_NEVER_REMEMBERS_EXECUTION_TOOL").toBe(0);
    controls[0]!.finish();
  });

  test("always: true on a kind 'command' approval is NOT persisted", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp, set } = memoryGrants();
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);

    let decision: PermissionDecision | null = null;
    void controls[0]!
      .request({ toolName: "Bash", input: { command: "rm -rf x" }, kind: "command" }, "t5")
      .then((d) => {
        decision = d;
      });
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    const card = client.sent.find((f) => f.type === "tool_approval_request") as
      | { turnId?: string }
      | undefined;

    // A tampering client sends always anyway — the host refuses to remember.
    await handleClientMessage(client.ws, {
      type: "tool_approval",
      toolUseId: "t5",
      always: true,
      turnId: card!.turnId,
    });
    await waitFor(() => decision !== null);
    expect(decision!.behavior).toBe("allow"); // this one call still runs
    expect(set.size).toBe(0); // but nothing is remembered
    controls[0]!.finish();
  });
});

describe("tool-permission routes + settings persistence", () => {
  beforeEach(() => {
    resetForTests();
    closeDb();
  });
  afterEach(() => {
    resetForTests();
    closeDb();
  });

  test("revoking a Settings grant makes the next real bridge request ask again", async () => {
    const db = getDb();
    setAutoAllowedTools(db, ["web_search"]);
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    setToolPermissionsForTests({
      isAutoAllowed: name => getAutoAllowedTools(db).includes(name),
      add: name => setAutoAllowedTools(db, [...getAutoAllowedTools(db), name]),
    });
    const { host, client } = await startTurn(controls);
    try {
      const first = await controls[0]!.request({ toolName: "web_search", input: {}, kind: "tool" }, "before-revoke");
      expect(first.behavior).toBe("allow");
      expect(host.coordinator.pendingApprovals.size).toBe(0);
      const response = await createToolPermissionRoutes({ db }).request("/tool-permissions/web_search", { method: "DELETE" });
      expect(response.status).toBe(200);
      let nextDecision: PermissionDecision | null = null;
      void controls[0]!.request({ toolName: "web_search", input: {}, kind: "tool" }, "after-revoke").then(decision => { nextDecision = decision; });
      await waitFor(() => nextDecision !== null || client.sent.some(message => message.type === "tool_approval_request"));
      expect(host.coordinator.pendingApprovals.size, "REVOKED_SETTINGS_GRANT_ASKS_AGAIN").toBe(1);
    } finally { controls[0]!.finish(); }
  });

  test("settings round-trip dedupes and sorts", () => {
    const db = getDb();
    setAutoAllowedTools(db, ["b_tool", "a_tool", "b_tool", ""]);
    expect(getAutoAllowedTools(db)).toEqual(["a_tool", "b_tool"]);
  });

  test("GET lists, DELETE revokes, unknown 404s", async () => {
    const db = getDb();
    setAutoAllowedTools(db, ["web_search", "mcp__github__create_issue"]);
    const app = createToolPermissionRoutes({ db });

    let res = await app.request("/tool-permissions");
    expect(((await res.json()) as { tools: string[] }).tools).toEqual([
      "mcp__github__create_issue",
      "web_search",
    ]);

    res = await app.request("/tool-permissions/web_search", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(getAutoAllowedTools(db)).toEqual(["mcp__github__create_issue"]);

    res = await app.request("/tool-permissions/nope", { method: "DELETE" });
    expect(res.status).toBe(404);
  });
});
