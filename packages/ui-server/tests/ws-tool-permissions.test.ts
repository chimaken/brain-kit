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
    add: (name) => {
      set.add(name);
    },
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
      "t1",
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
      "t4",
    );
    expect(second.behavior).toBe("allow");
    expect(host.coordinator.pendingApprovals.size).toBe(0);
    controls[0]!.finish();
  });

  test("Actor always approval reaches its consent service without remembering the generic execution tool", async () => {
    const { backend, controls } = permissionBackend();
    setBackendForTests(backend);
    const { tp, set } = memoryGrants(["Apify Actor run"]);
    setToolPermissionsForTests(tp);
    const { host, client } = await startTurn(controls);
    let decision: PermissionDecision | null = null;
    void controls[0]!
      .request(
        { toolName: "Apify Actor run", input: { actor: { id: "SeaCharts01" } }, kind: "actor" },
        "actor-once",
      )
      .then((value) => {
        decision = value;
      });
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    expect(decision, "APIFY_NOT_AUTO_APPROVED_AS_GENERIC_TOOL").toBeNull();
    const frame = client.sent.find((frame) => frame.type === "tool_approval_request") as {
      turnId: string;
    };
    await handleClientMessage(client.ws, {
      type: "tool_approval",
      toolUseId: "actor-once",
      turnId: frame.turnId,
      always: true,
      channel: "card",
    });
    await waitFor(() => decision !== null);
    expect(decision, "APIFY_ALWAYS_CHOICE_REACHES_CONSENT").toMatchObject({
      behavior: "allow",
      always: true,
    });
    expect([...set]).toEqual(["Apify Actor run"]);
    set.delete("Apify Actor run");
    void controls[0]!.request(
      { toolName: "Apify Actor run", input: { actor: { id: "SirenSong02" } }, kind: "actor" },
      "actor-other",
    );
    await waitFor(() => host.coordinator.pendingApprovals.size === 1);
    await handleClientMessage(client.ws, {
      type: "tool_approval",
      toolUseId: "actor-other",
      always: true,
      channel: "card",
    });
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
      isAutoAllowed: (name) => getAutoAllowedTools(db).includes(name),
      add: (name) => setAutoAllowedTools(db, [...getAutoAllowedTools(db), name]),
    });
    const { host, client } = await startTurn(controls);
    try {
      const first = await controls[0]!.request(
        { toolName: "web_search", input: {}, kind: "tool" },
        "before-revoke",
      );
      expect(first.behavior).toBe("allow");
      expect(host.coordinator.pendingApprovals.size).toBe(0);
      const response = await createToolPermissionRoutes({ db }).request(
        "/tool-permissions/web_search",
        { method: "DELETE" },
      );
      expect(response.status).toBe(200);
      let nextDecision: PermissionDecision | null = null;
      void controls[0]!
        .request({ toolName: "web_search", input: {}, kind: "tool" }, "after-revoke")
        .then((decision) => {
          nextDecision = decision;
        });
      await waitFor(
        () =>
          nextDecision !== null ||
          client.sent.some((message) => message.type === "tool_approval_request"),
      );
      expect(host.coordinator.pendingApprovals.size, "REVOKED_SETTINGS_GRANT_ASKS_AGAIN").toBe(1);
    } finally {
      controls[0]!.finish();
    }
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
