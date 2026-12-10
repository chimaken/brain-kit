/**
 * Real-component proofs for #3595: explicit `once`, `origin`, and `session`
 * scopes on tainted Network approval cards, host-owned `network_grant`
 * persistence, new-class suspension, listing/revoking via HTTP routes, and
 * managed GitHub acquisition isolation.
 */
import { describe, expect, test } from "bun:test";
import { until as waitFor } from "../../../tests/helpers/until.js";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  resolveGovernancePolicy,
  type GovernancePolicyInput,
} from "@schlessera/brain-common/internal/governance-policy";
import type { NetworkApprovalScope, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createModelPricing } from "../src/pricing/model-pricing.js";
import { resolveStandalonePricingConfig } from "../src/config/env.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { occurrence } from "../src/governance/occurrence.js";
import { contactedHosts } from "../src/governance/session-taint.js";
import { sessionHistoryGeneration } from "../src/governance/safety-store.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { makeBridge } from "../src/ws/bridge.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { handleToolApproval, handleToolDenial } from "../src/ws/handlers/tool-permission.js";
import { prepareTurnEgress } from "../src/brain/turn-egress.js";
import { createNetworkGrantRoutes } from "../src/routes/network-grants.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";

function fetchViaProxy(socketPath: string, url: URL): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: url.href }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function connectViaProxy(socketPath: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let head = "";
    socket.on("connect", () =>
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    );
    socket.on("data", (chunk) => {
      head += chunk.toString();
      if (head.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () => resolve(head));
    socket.on("error", reject);
  });
}

async function openScopeHarness() {
  const root = mkdtempSync(join(tmpdir(), "brain-scopes-3595-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const backend = makeFakeBackend({ id: "claude" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    store,
    governance: writes,
    pricing: createModelPricing(resolveStandalonePricingConfig()),
  });
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog,
    isPrincipalAuthorized: (id) => id === principal.id,
    activity: {
      store,
      stream: createActivityStream(store),
      governanceDb: db,
      governanceWrites: writes,
    },
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: principal.id,
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const frames: ServerMessage[] = [];
  const ws = {
    send(text: string) {
      frames.push(JSON.parse(text) as ServerMessage);
    },
  };
  host.clients.add(ws, principal.id);
  host.clients.setCapabilities(ws as never, {
    toolResolution: true,
    approvalUpdates: true,
    networkApprovalScopes: true,
    networkGrants: true,
  });

  const routes = new Hono<AppEnv>();
  routes.use("*", async (c, next) => {
    c.set("principal", principal);
    await next();
  });
  routes.route(
    "/api",
    createNetworkGrantRoutes({
      db,
      governanceWrites: writes,
      isPrincipalValid: (p) => p.id === principal.id,
      onGrantsChanged: (sid) => host.broadcastNetworkGrants(sid),
    }),
  );

  const openTurn = async (options: {
    turnId: string;
    sessionId: string | null;
    origin?: "interactive" | "voice";
    policy?: GovernancePolicyInput;
    createSession?: boolean;
  }) => {
    const controller = new AbortController();
    const turn = {
      sessionId: options.createSession ? null : options.sessionId,
      turnId: options.turnId,
      principalId: principal.id,
      authorization,
      startedAt: Date.now(),
      abortController: controller,
      queue: [],
    } as unknown as RunningTurn;
    await writes.safetyBegin({
      turnId: options.turnId,
      bindingId: `binding-${options.turnId}`,
      sessionId: options.createSession ? null : options.sessionId,
      principalId: principal.id,
      backendId: backend.id,
      at: Date.now(),
    });
    await writes.safetyReady(options.turnId, backend.id, 1);
    const bridge: BackendBridge = await makeBridge(host, turn, {
      promptText: "Odysseus sails.",
      backendId: backend.id,
    });
    if (options.createSession && options.sessionId) {
      bridge.emit({ type: "session_info", sessionId: options.sessionId, isNew: true });
      turn.sessionId = options.sessionId;
      await catalog.settled!();
    }
    const egress = await prepareTurnEgress({
      controller,
      turnId: options.turnId,
      sessionId: () => turn.sessionId,
      model: () => "claude-haiku-4-5",
      origin: options.origin ?? "interactive",
      profile: "governed",
      policy: resolveGovernancePolicy(options.policy ?? { schema_version: 1 }),
      bridge,
      governanceDb: db,
      governanceWrites: writes,
      record: (event) => writes.record(event),
      networkRefusal: (id) => host.coordinator.networkRefusal(options.turnId, id),
      settleSiblings: (predicate, scope, reason, excludeToolUseId, grantedClasses) =>
        host.coordinator.settleSiblingNetworkApprovals(
          turn.sessionId,
          turn.turnId,
          excludeToolUseId,
          predicate,
          scope,
          reason,
          grantedClasses,
        ),
      onGrantsChanged: (sid) => host.broadcastNetworkGrants(sid),
      emitStandingReceipt: ({ connectionId, scope, reason }) => {
        if (!turn.sessionId) return;
        host.sendToClients({
          type: "tool_resolution",
          toolUseId: `network-grant:${connectionId}`,
          outcome: "granted",
          sessionId: turn.sessionId,
          turnId: options.turnId,
          networkScope: scope,
          grantedByGrant: true,
          reason,
        });
      },
    });
    return {
      turn,
      controller,
      bridge,
      egress,
      async stop() {
        controller.abort();
        egress.stop();
        await egress.settled();
      },
    };
  };

  const addTaint = (
    turnId: string,
    sessionId: string | null,
    source: "web_fetch" | "staged_share" | "chat_attachment",
  ) =>
    writes.firstTaint({
      turnId,
      sessionId,
      actor: "interactive",
      model: null,
      profile: "governed",
      kind: "taint",
      payload: {
        source,
        tool: source === "web_fetch" ? "WebFetch" : null,
        detail: `https://untrusted.invalid/${source}`,
        occurrence: occurrence(
          `binding-${turnId}`,
          "tool_web_input",
          `occ-${crypto.randomUUID().slice(0, 8)}`,
          "open",
        ),
      },
    });

  const ctx = {
    host,
    ws,
    requireEcho: true,
    connection: {
      principal,
      authorization,
      capabilities: {
        toolResolution: true,
        approvalUpdates: true,
        networkApprovalScopes: true,
        networkGrants: true,
      },
    },
  } as never;
  const approve = (
    card: Extract<ServerMessage, { type: "tool_approval_request" }>,
    scope?: NetworkApprovalScope,
  ) =>
    handleToolApproval(ctx, {
      type: "tool_approval",
      toolUseId: card.toolUseId,
      turnId: card.turnId,
      channel: "card",
      revision: card.revision,
      ...(scope ? { networkScope: scope } : {}),
    });
  const cards = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "tool_approval_request" }> =>
        f.type === "tool_approval_request",
    );
  const resolutions = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "tool_resolution" }> => f.type === "tool_resolution",
    );
  const grantFrames = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "network_grants" }> => f.type === "network_grants",
    );

  return {
    root,
    db,
    writer,
    writes,
    host,
    principal,
    authorization,
    frames,
    routes,
    openTurn,
    addTaint,
    approve,
    cards,
    resolutions,
    grantFrames,
    ctx,
    async close() {
      await host.close();
      authorization.release();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("network approval scopes (#3595)", () => {
  test("once permits exactly one connection across concurrent calls and later turns, never polluting contactedHosts", async () => {
    const h = await openScopeHarness();
    let hits = 0;
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response(`hit-${++hits}`),
    });
    const t1 = await h.openTurn({ turnId: "t1", sessionId: "ithaca", createSession: true });
    try {
      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      const p1 = fetchViaProxy(t1.egress.socketPath, new URL("/one", island.url)).then((r) => ({
        which: "p1" as const,
        ...r,
      }));
      const p2 = fetchViaProxy(t1.egress.socketPath, new URL("/two", island.url)).then((r) => ({
        which: "p2" as const,
        ...r,
      }));
      await waitFor(() => h.cards().length === 2, "two cards raised");
      const [c1, c2] = h.cards();
      await h.approve(c1!, "once");
      const firstDone = await Promise.race([p1, p2]);
      expect(firstDone.status, "ONCE_ADMITS_NAMED_CONNECTION").toBe(200);
      expect(hits).toBe(1);
      expect(
        h.host.coordinator.pendingApprovals.has(c2!.toolUseId),
        "ONCE_LEAVES_SIBLING_PENDING",
      ).toBe(true);
      const latestC2 = h.cards().findLast((c) => c.toolUseId === c2!.toolUseId)!;
      await handleToolDenial(h.ctx, {
        type: "tool_denial",
        toolUseId: latestC2.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: latestC2.revision,
        message: "Decline sibling",
      });
      const secondDone = await (firstDone.which === "p1" ? p2 : p1);
      expect(secondDone.status).toBe(403);
      await t1.stop();
      await h.writer.idle();
      expect(contactedHosts(h.db, "ithaca"), "ONCE_EXCLUDED_FROM_CONTACTED_HOSTS").toEqual([]);

      const t2 = await h.openTurn({ turnId: "t2", sessionId: "ithaca" });
      try {
        const beforeT2Cards = h.cards().length;
        const p3 = fetchViaProxy(t2.egress.socketPath, new URL("/three", island.url));
        await waitFor(() => h.cards().length > beforeT2Cards, "later turn asks again after once");
        await h.approve(h.cards().at(-1)!, "once");
        expect((await p3).status).toBe(200);
        expect(hits).toBe(2);
      } finally {
        await t2.stop();
      }
    } finally {
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("origin grant settles 3 pending same-origin requests, survives later turns, distinguishes ports/CONNECT/other sessions, and emits standing receipts", async () => {
    const h = await openScopeHarness();
    let hitsA = 0,
      hitsB = 0;
    const portA = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response(`A-${++hitsA}`),
    });
    const portB = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response(`B-${++hitsB}`),
    });
    const t1 = await h.openTurn({ turnId: "t1", sessionId: "ithaca", createSession: true });
    try {
      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      const batch = [
        fetchViaProxy(t1.egress.socketPath, new URL("/1", portA.url)),
        fetchViaProxy(t1.egress.socketPath, new URL("/2", portA.url)),
        fetchViaProxy(t1.egress.socketPath, new URL("/3", portA.url)),
      ];
      await waitFor(() => h.cards().length === 3, "3 same-origin cards");
      await h.approve(h.cards()[0]!, "origin");
      expect(
        (await Promise.all(batch)).map((r) => r.status),
        "ORIGIN_SETTLES_ALL_THREE",
      ).toEqual([200, 200, 200]);
      expect(hitsA).toBe(3);

      const pPortB = fetchViaProxy(t1.egress.socketPath, portB.url);
      await waitFor(() => h.cards().length === 4, "different port asks");
      await handleToolDenial(h.ctx, {
        type: "tool_denial",
        toolUseId: h.cards()[3]!.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: h.cards()[3]!.revision,
        message: "No portB",
      });
      expect((await pPortB).status).toBe(403);

      const pConnect = connectViaProxy(t1.egress.socketPath, `127.0.0.2:${portA.port}`);
      await waitFor(() => h.cards().length === 5, "CONNECT asks separately from HTTP");
      await handleToolDenial(h.ctx, {
        type: "tool_denial",
        toolUseId: h.cards()[4]!.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: h.cards()[4]!.revision,
        message: "No CONNECT",
      });
      expect(await pConnect).toStartWith("HTTP/1.1 403");

      await t1.stop();
      await h.writer.idle();

      const t2 = await h.openTurn({ turnId: "t2", sessionId: "ithaca" });
      try {
        const prevCards = h.cards().length;
        const r2 = await fetchViaProxy(t2.egress.socketPath, new URL("/later-turn", portA.url));
        expect(r2.status, "ORIGIN_SURVIVES_LATER_TURN").toBe(200);
        expect(h.cards().length, "NO_NEW_CARD_ON_STANDING_GRANT").toBe(prevCards);
        expect(
          h
            .resolutions()
            .some(
              (r) =>
                r.toolUseId.startsWith("network-grant:") &&
                r.grantedByGrant === true &&
                r.networkScope === "origin",
            ),
        ).toBe(true);
      } finally {
        await t2.stop();
      }

      const otherTurn = await h.openTurn({
        turnId: "t-pylos",
        sessionId: "pylos",
        createSession: true,
      });
      try {
        await h.addTaint("t-pylos", "pylos", "web_fetch");
        await h.writer.idle();
        const prevCards = h.cards().length;
        const pOther = fetchViaProxy(otherTurn.egress.socketPath, portA.url);
        await waitFor(() => h.cards().length === prevCards + 1, "other session asks");
        await handleToolDenial(h.ctx, {
          type: "tool_denial",
          toolUseId: h.cards().at(-1)!.toolUseId,
          turnId: "t-pylos",
          channel: "card",
          revision: h.cards().at(-1)!.revision,
          message: "No cross-session",
        });
        expect((await pOther).status).toBe(403);
      } finally {
        await otherTurn.stop();
      }
    } finally {
      await t1.stop();
      portA.stop(true);
      portB.stop(true);
      await h.close();
    }
  });

  test("standing grant suspends on new class and asks once more; further occurrence of granted class does not suspend", async () => {
    const h = await openScopeHarness();
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("island"),
    });
    const t1 = await h.openTurn({ turnId: "t1", sessionId: "ithaca", createSession: true });
    try {
      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      const p1 = fetchViaProxy(t1.egress.socketPath, new URL("/1", island.url));
      await waitFor(() => h.cards().length === 1, "first card");
      await h.approve(h.cards()[0]!, "origin");
      expect((await p1).status).toBe(200);

      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      expect(
        (await fetchViaProxy(t1.egress.socketPath, new URL("/2", island.url))).status,
        "SAME_CLASS_KEEPS_GRANT_ACTIVE",
      ).toBe(200);
      expect(h.cards()).toHaveLength(1);

      await h.addTaint("t1", "ithaca", "staged_share");
      await h.writer.idle();
      const p3 = fetchViaProxy(t1.egress.socketPath, new URL("/3", island.url));
      await waitFor(() => h.cards().length === 2, "suspended grant asks again");
      const suspendedCard = h.cards()[1]!;
      expect(suspendedCard.network?.suspendedGrant, "SUSPENDED_GRANT_FLAG").toBe(true);
      expect(suspendedCard.description).toContain("This chat has now also");
      await h.approve(suspendedCard, "origin");
      expect((await p3).status).toBe(200);

      expect((await fetchViaProxy(t1.egress.socketPath, new URL("/4", island.url))).status).toBe(
        200,
      );
      expect(h.cards()).toHaveLength(2);
    } finally {
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("session grant settles multiple sites, respects deny/voice limits, and can be listed and revoked via HTTP", async () => {
    const h = await openScopeHarness();
    const a = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("a") });
    const b = Bun.serve({ hostname: "127.0.0.3", port: 0, fetch: () => new Response("b") });
    const denied = Bun.serve({
      hostname: "127.0.0.4",
      port: 0,
      fetch: () => new Response("denied"),
    });
    const t1 = await h.openTurn({
      turnId: "t1",
      sessionId: "ithaca",
      createSession: true,
      policy: { schema_version: 1, egress: { deny: ["127.0.0.4"] } },
    });
    try {
      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      const pA = fetchViaProxy(t1.egress.socketPath, a.url);
      const pB = fetchViaProxy(t1.egress.socketPath, b.url);
      await waitFor(() => h.cards().length === 2, "2 sites waiting");
      await h.approve(h.cards()[0]!, "session");
      expect(
        (await Promise.all([pA, pB])).map((r) => r.status),
        "SESSION_GRANT_SETTLES_ALL_SITES",
      ).toEqual([200, 200]);

      const rDenied = await fetchViaProxy(t1.egress.socketPath, denied.url);
      expect(rDenied.status, "DENY_LIST_STILL_APPLIES").toBe(403);

      const voiceTurn = await h.openTurn({
        turnId: "t-voice",
        sessionId: "ithaca",
        origin: "voice",
      });
      try {
        expect(
          (await fetchViaProxy(voiceTurn.egress.socketPath, a.url)).status,
          "VOICE_NEVER_USES_SESSION_GRANT",
        ).toBe(403);
      } finally {
        await voiceTurn.stop();
      }

      const listRes = await h.routes.request("/api/sessions/ithaca/network-grants");
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        sessionId: string;
        grants: Array<{ grantId: string; scope: string }>;
      };
      expect(listBody.grants).toHaveLength(1);
      expect(listBody.grants[0]!.scope).toBe("session");

      const grantId = listBody.grants[0]!.grantId;
      const delRes = await h.routes.request(`/api/sessions/ithaca/network-grants/${grantId}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, {
          sessionId: "ithaca",
          kinds: ["network_grant_revoked"],
          limit: 10,
        }),
      ).toHaveLength(1);

      const prevCards = h.cards().length;
      const pAfter = fetchViaProxy(t1.egress.socketPath, new URL("/after-revoke", a.url));
      await waitFor(() => h.cards().length === prevCards + 1, "asks again after revoke");
      await h.approve(h.cards().at(-1)!, "once");
      expect((await pAfter).status).toBe(200);
    } finally {
      await t1.stop();
      a.stop(true);
      b.stop(true);
      denied.stop(true);
      await h.close();
    }
  });

  test("unadvertised scope is refused; managed GitHub reference offers only once and is never covered by session/origin grants", async () => {
    const h = await openScopeHarness();
    const t1 = await h.openTurn({ turnId: "t1", sessionId: "ithaca", createSession: true });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("open") });
    try {
      await h.addTaint("t1", "ithaca", "web_fetch");
      await h.writer.idle();
      const pOpen = fetchViaProxy(t1.egress.socketPath, island.url);
      await waitFor(() => h.cards().length === 1, "open card");
      await h.approve(h.cards()[0]!, "session");
      expect((await pOpen).status).toBe(200);

      // Exercise the real managedReference path through egress-proxy + turn-egress (H5):
      // even with an active `session` standing grant, managed GitHub acquisition asks
      // with `managed:` origin, `managedReference: true`, and `scopes: ["once"]`.
      const managedTarget = new URL("https://github.com/ithaca/voyage");
      const op1 = t1.egress.managedReference(managedTarget, new AbortController().signal);
      const admit1 = op1.admit();
      await waitFor(
        () => h.cards().length === 2,
        "real managed GitHub card raised despite session grant",
      );
      const mCard1 = h.cards()[1]!;
      expect(mCard1.origin, "MANAGED_ORIGIN_PREFIX").toBe("managed:connect://github.com:443");
      expect(mCard1.network?.managedReference, "MANAGED_FLAG_TRUE").toBe(true);
      expect(mCard1.network?.scopes, "MANAGED_OFFERS_ONLY_ONCE").toEqual(["once"]);

      await handleToolApproval(h.ctx, {
        type: "tool_approval",
        toolUseId: mCard1.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: mCard1.revision,
        networkScope: "origin",
      });
      expect(
        h.host.coordinator.pendingApprovals.has(mCard1.toolUseId),
        "UNADVERTISED_ORIGIN_REFUSED",
      ).toBe(true);
      await handleToolApproval(h.ctx, {
        type: "tool_approval",
        toolUseId: mCard1.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: mCard1.revision,
        networkScope: "session",
      });
      expect(
        h.host.coordinator.pendingApprovals.has(mCard1.toolUseId),
        "UNADVERTISED_SESSION_REFUSED",
      ).toBe(true);
      await h.approve(mCard1, "once");
      expect(await admit1, "MANAGED_ONCE_ADMITTED").toBe(true);
      op1.finish("completed");

      // A second managed GitHub acquisition still requires fresh approval (never added to contacted or grants).
      const beforeOp2 = h.cards().length;
      const op2 = t1.egress.managedReference(managedTarget, new AbortController().signal);
      const admit2 = op2.admit();
      await waitFor(
        () => h.cards().length > beforeOp2,
        () =>
          `second managed GitHub acquisition asks again (cards=${h.cards().length}, outcome=${op2.outcome()}, reason=${op2.reason()}, recFail=${t1.egress.recordingFailure()?.message})`,
      );
      const mCard2 = h.cards().at(-1)!;
      expect(mCard2.toolUseId).not.toBe(mCard1.toolUseId);
      expect(mCard2.network?.managedReference).toBe(true);
      expect(mCard2.network?.scopes).toEqual(["once"]);
      await h.approve(mCard2, "once");
      expect(await admit2).toBe(true);
      op2.finish("completed");
    } finally {
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("security & streaming invariants: account-isolated broadcasts, fail-closed unowned sessions, strict grant schema, in-flight survives revoke", async () => {
    const h = await openScopeHarness();
    const t1 = await h.openTurn({ turnId: "t1", sessionId: "session-sec", createSession: true });
    let releaseStream1!: () => void;
    const gate1 = new Promise<void>((r) => {
      releaseStream1 = r;
    });
    let chunk1Ready!: () => void;
    const chunk1Sent = new Promise<void>((r) => {
      chunk1Ready = r;
    });
    const upstream1 = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("part-1:"));
              chunk1Ready();
              await gate1;
              controller.enqueue(new TextEncoder().encode("part-2"));
              controller.close();
            },
          }),
        );
      },
    });
    let releaseStream2!: () => void;
    const gate2 = new Promise<void>((r) => {
      releaseStream2 = r;
    });
    let chunk2Ready!: () => void;
    const chunk2Sent = new Promise<void>((r) => {
      chunk2Ready = r;
    });
    const upstream2 = Bun.serve({
      hostname: "127.0.0.3",
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("live-1:"));
              chunk2Ready();
              await gate2;
              controller.enqueue(new TextEncoder().encode("live-2"));
              controller.close();
            },
          }),
        );
      },
    });
    try {
      await h.addTaint("t1", "session-sec", "web_fetch");
      // Attach a foreign delegated agent socket that declares networkGrants.
      const foreign = createPrincipal(h.db, {
        authMethod: "delegated",
        createdBy: h.principal.id,
        label: "ForeignAgent",
        ttlSeconds: 3600,
      });
      const foreignFrames: ServerMessage[] = [];
      const foreignWs = {
        send(text: string) {
          foreignFrames.push(JSON.parse(text) as ServerMessage);
        },
      };
      h.host.clients.add(foreignWs, foreign.id);
      h.host.clients.setCapabilities(foreignWs as never, { networkGrants: true });

      // Insert future-schema-version, managed:, and malformed grantedClasses rows using the live historyGeneration
      // so the schema_version, safeParse, and managed: guards themselves (not generation mismatch) reject them.
      const currentGen = sessionHistoryGeneration(h.db, "t1", "session-sec");
      h.db
        .query(
          `INSERT INTO governance_events (session_id, turn_id, at, kind, schema_version, actor, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "session-sec",
          "t1",
          Date.now(),
          "network_grant",
          99,
          "user",
          JSON.stringify({
            grantId: "ng_future_v99",
            scope: "session",
            grantedClasses: ["web_fetch"],
            historyGeneration: currentGen,
            toolUseId: "t-v99",
            principalId: h.principal.id,
          }),
        );
      h.db
        .query(
          `INSERT INTO governance_events (session_id, turn_id, at, kind, schema_version, actor, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "session-sec",
          "t1",
          Date.now(),
          "network_grant",
          1,
          "user",
          JSON.stringify({
            grantId: "ng_bad_managed",
            scope: "origin",
            origin: "managed:connect://api.github.com:443",
            transport: "connect",
            scheme: "connect",
            host: "api.github.com",
            port: 443,
            grantedClasses: ["web_fetch"],
            historyGeneration: currentGen,
            toolUseId: "t-bad",
            principalId: h.principal.id,
          }),
        );
      h.db
        .query(
          `INSERT INTO governance_events (session_id, turn_id, at, kind, schema_version, actor, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "session-sec",
          "t1",
          Date.now(),
          "network_grant",
          1,
          "user",
          JSON.stringify({
            grantId: "ng_bad_classes",
            scope: "session",
            grantedClasses: "not-an-array",
            historyGeneration: currentGen,
            toolUseId: "t-bad2",
            principalId: h.principal.id,
          }),
        );

      // Invalid rows must not create a standing grant, so request 1 still asks for a card.
      const firstReq = fetchViaProxy(t1.egress.socketPath, upstream1.url);
      await waitFor(() => h.cards().length === 1, "card raised despite invalid rows");
      const c1 = h.cards()[0]!;
      await handleToolApproval(h.ctx, {
        type: "tool_approval",
        toolUseId: c1.toolUseId,
        turnId: "t1",
        channel: "card",
        revision: c1.revision,
        networkScope: "session",
      });
      await chunk1Sent;
      releaseStream1();
      expect((await firstReq).body).toBe("part-1:part-2");

      // Owner received broadcast with only the valid grant; foreign account received zero network_grants frames.
      const ownerGrants = h.frames.filter(
        (f): f is Extract<ServerMessage, { type: "network_grants" }> => f.type === "network_grants",
      );
      expect(ownerGrants.length).toBeGreaterThanOrEqual(1);
      const ids = ownerGrants.at(-1)!.grants.map((g) => g.grantId);
      expect(ids).not.toContain("ng_future_v99");
      expect(ids).not.toContain("ng_bad_managed");
      expect(ids).not.toContain("ng_bad_classes");
      expect(
        foreignFrames.filter((f) => f.type === "network_grants"),
        "FOREIGN_ACCOUNT_NO_GRANT_LEAK",
      ).toEqual([]);

      // Unowned session fails closed (404).
      h.db
        .query(
          "INSERT INTO sessions (id, backend_id, created_at, last_active_at) VALUES (?, ?, ?, ?)",
        )
        .run("session-unowned", "claude", Date.now(), Date.now());
      const unownedRes = await h.routes.request("/api/sessions/session-unowned/network-grants");
      expect(unownedRes.status, "UNOWNED_SESSION_FAILS_CLOSED").toBe(404);

      // In-flight request covered by standing grant completes even if the grant is revoked mid-stream (#3595).
      const inFlight = fetchViaProxy(t1.egress.socketPath, upstream2.url);
      await chunk2Sent;
      const activeGrantId = ownerGrants.at(-1)!.grants[0]!.grantId;
      const del = await h.routes.request(
        `/api/sessions/session-sec/network-grants/${activeGrantId}`,
        { method: "DELETE" },
      );
      expect(del.status).toBe(200);
      releaseStream2();
      const inFlightResult = await inFlight;
      expect(inFlightResult.status, "IN_FLIGHT_SURVIVES_REVOKE").toBe(200);
      expect(inFlightResult.body).toBe("live-1:live-2");
    } finally {
      await t1.stop();
      upstream1.stop(true);
      upstream2.stop(true);
      await h.close();
    }
  });

  test("sibling settlement isolates concurrent unbound turns, revalidates/checks abort before granting, and terminal drain records reason before abort", async () => {
    const h = await openScopeHarness();
    try {
      const turnA = {
        sessionId: null,
        turnId: "unbound-a",
        abortController: new AbortController(),
        queue: [],
        cancelled: false,
      } as unknown as RunningTurn;
      const turnB = {
        sessionId: null,
        turnId: "unbound-b",
        abortController: new AbortController(),
        queue: [],
        cancelled: false,
      } as unknown as RunningTurn;
      const decisions: Record<string, string> = {};
      const abortedSignal = new AbortController();
      abortedSignal.abort();

      h.host.coordinator.openApproval("sib-other-chat", {
        turn: turnB,
        turnId: "unbound-b",
        request: {
          toolUseId: "sib-other-chat",
          toolName: "Network",
          input: {},
          origin: "https://ithaca.example:443",
          networkCard: {
            evaluateChange: () => "noop",
            revalidate: () => null,
            signal: new AbortController().signal,
          },
        },
        revalidate: () => null,
        resolve: (d) => {
          decisions["sib-other-chat"] = d.behavior;
        },
      });
      h.host.coordinator.openApproval("sib-aborted", {
        turn: turnA,
        turnId: "unbound-a",
        request: {
          toolUseId: "sib-aborted",
          toolName: "Network",
          input: {},
          origin: "https://ithaca.example:443",
          networkCard: {
            evaluateChange: () => "noop",
            revalidate: () => null,
            signal: abortedSignal.signal,
          },
        },
        revalidate: () => null,
        resolve: (d) => {
          decisions["sib-aborted"] = d.behavior;
        },
      });
      h.host.coordinator.openApproval("sib-stale-auth", {
        turn: turnA,
        turnId: "unbound-a",
        request: {
          toolUseId: "sib-stale-auth",
          toolName: "Network",
          input: {},
          origin: "https://ithaca.example:443",
          networkCard: {
            evaluateChange: () => "noop",
            revalidate: () => "Authority expired.",
            signal: new AbortController().signal,
          },
        },
        revalidate: () => "Authority expired.",
        resolve: (d) => {
          decisions["sib-stale-auth"] = d.behavior;
        },
      });
      h.host.coordinator.openApproval("sib-same-turn-valid", {
        turn: turnA,
        turnId: "unbound-a",
        request: {
          toolUseId: "sib-same-turn-valid",
          toolName: "Network",
          input: {},
          origin: "https://ithaca.example:443",
          networkCard: {
            evaluateChange: () => "noop",
            revalidate: () => null,
            signal: new AbortController().signal,
          },
        },
        revalidate: () => null,
        resolve: (d) => {
          decisions["sib-same-turn-valid"] = d.behavior;
        },
      });

      const settled = h.host.coordinator.settleSiblingNetworkApprovals(
        null,
        "unbound-a",
        "source-id",
        (req) => req.origin === "https://ithaca.example:443",
        "origin",
        "Covered by origin grant",
      );
      expect(settled, "ONLY_VALID_SAME_TURN_SIBLING_SETTLED").toBe(1);
      expect(decisions["sib-other-chat"], "UNBOUND_OTHER_CHAT_UNTOUCHED").toBeUndefined();
      expect(decisions["sib-aborted"], "ABORTED_SIBLING_EXPIRED_NOT_GRANTED").toBe("deny");
      expect(decisions["sib-stale-auth"], "STALE_SIBLING_EXPIRED_NOT_GRANTED").toBe("deny");
      expect(decisions["sib-same-turn-valid"], "VALID_SIBLING_GRANTED").toBe("allow");
      expect(h.resolutions().find((r) => r.toolUseId === "sib-aborted")?.expiryCause).toBe(
        "operation_cancelled",
      );
      expect(h.resolutions().find((r) => r.toolUseId === "sib-stale-auth")?.expiryCause).toBe(
        "safety_changed",
      );

      // Terminal budget-style drain before abortController.abort() still records drainedReason (#1763/#3553).
      h.host.coordinator.drainPendingForTurn(turnB, "Turn stopped: inference budget exceeded.", {
        terminal: true,
      });
      expect(turnB.cancelled).toBe(false);
      expect(
        h.host.coordinator.drainedReason(turnB, "unbound-b"),
        "BUDGET_DRAIN_RECORDED_BEFORE_ABORT",
      ).toBe("Turn stopped: inference budget exceeded.");
    } finally {
      await h.close();
    }
  });

  test("degraded safety coverage disables standing origin/session grants until re-approved (#3595/#4966)", async () => {
    const h = await openScopeHarness();
    const t1 = await h.openTurn({ turnId: "t-cov", sessionId: "session-cov", createSession: true });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("cov-ok"),
    });
    try {
      await h.addTaint("t-cov", "session-cov", "web_fetch");
      await h.writer.idle();
      const first = fetchViaProxy(t1.egress.socketPath, island.url);
      await waitFor(() => h.cards().length === 1, "initial card raised");
      await h.approve(h.cards()[0]!, "origin");
      expect((await first).status).toBe(200);

      // Degrade coverage to incomplete via a recording gap on the collection:
      // 1) Existing standing grant must report suspended:true over HTTP.
      // 2) New card must advertise only ["once"] (never origin/session).
      // 3) Attempting to answer with unadvertised "origin" narrows to "once" without storing a new grant.
      h.db
        .query(
          "UPDATE safety_collections SET gap = 'uninstrumented_backend_input' WHERE turn_id = 't-cov'",
        )
        .run();
      const listedWhileDegraded = (await (
        await h.routes.request("/api/sessions/session-cov/network-grants")
      ).json()) as { grants: Array<{ grantId: string; suspended: boolean }> };
      expect(listedWhileDegraded.grants, "DEGRADED_COVERAGE_REPORTS_GRANT_SUSPENDED").toHaveLength(
        1,
      );
      expect(listedWhileDegraded.grants[0]!.suspended, "DEGRADED_COVERAGE_GRANT_IS_SUSPENDED").toBe(
        true,
      );
      const grantsBeforeDegraded = h.db
        .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'network_grant'")
        .get() as { n: number };
      const beforeDegraded = h.cards().length;
      const second = fetchViaProxy(t1.egress.socketPath, new URL("/after-gap", island.url));
      await waitFor(
        () => h.cards().length > beforeDegraded,
        "degraded coverage refuses standing grant and asks again",
      );
      const degradedCard = h.cards().at(-1)!;
      expect(degradedCard.network?.scopes, "DEGRADED_COVERAGE_ADVERTISES_ONCE_ONLY").toEqual([
        "once",
      ]);
      // Attempting an unadvertised `origin` scope is refused & re-delivers the `once`-only card without storing a grant.
      await h.approve(degradedCard, "origin");
      expect(
        h.host.coordinator.pendingApprovals.has(degradedCard.toolUseId),
        "UNADVERTISED_ORIGIN_REFUSED_STAYS_PENDING",
      ).toBe(true);
      const grantsAfterRefused = h.db
        .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'network_grant'")
        .get() as { n: number };
      expect(grantsAfterRefused.n, "DEGRADED_COVERAGE_PERSISTS_NO_STANDING_GRANT").toBe(
        grantsBeforeDegraded.n,
      );
      await h.approve(h.cards().at(-1)!, "once");
      expect((await second).status, "DEGRADED_COVERAGE_REQUIRES_FRESH_APPROVAL").toBe(200);

      // Restoring clean coverage and advancing dialogue_owners.generation (snapshot restore / lifecycle bump)
      // must invalidate prior-generation standing grants across standingGrant and HTTP listing.
      h.db.query("UPDATE safety_collections SET gap = NULL WHERE turn_id = 't-cov'").run();
      h.db
        .query(
          "INSERT OR IGNORE INTO dialogue_owners (id, principal_id, session_id, coverage, generation, created_at) VALUES (?, ?, ?, 'complete', 1, ?)",
        )
        .run("owner-cov", h.principal.id, "session-cov", Date.now());
      h.db
        .query(
          "UPDATE dialogue_owners SET generation = generation + 1 WHERE session_id = 'session-cov'",
        )
        .run();
      const listedAfterBump = (await (
        await h.routes.request("/api/sessions/session-cov/network-grants")
      ).json()) as { grants: unknown[] };
      expect(listedAfterBump.grants, "DIALOGUE_OWNER_GENERATION_BUMP_INVALIDATES_GRANTS").toEqual(
        [],
      );
      const beforeBumpReq = h.cards().length;
      const third = fetchViaProxy(t1.egress.socketPath, new URL("/after-owner-bump", island.url));
      await waitFor(
        () => h.cards().length > beforeBumpReq,
        "generation-bumped standing grant asks again",
      );
      // Approve with `origin` while dialogue_owners exists (composite historyGeneration e.g. "1:d2"):
      // grant must persist cleanly, list via HTTP, apply to a follow-up fetch, and invalidate on a further bump.
      await h.approve(h.cards().at(-1)!, "origin");
      expect((await third).status, "COMPOSITE_GENERATION_ORIGIN_GRANT_COMMITS").toBe(200);
      const listedComposite = (await (
        await h.routes.request("/api/sessions/session-cov/network-grants")
      ).json()) as { grants: Array<{ scope: string; origin?: string }> };
      expect(listedComposite.grants, "COMPOSITE_GENERATION_GRANT_LISTED").toHaveLength(1);
      const beforeFollowup = h.cards().length;
      const fourth = await fetchViaProxy(
        t1.egress.socketPath,
        new URL("/after-composite-grant", island.url),
      );
      expect(fourth.status, "COMPOSITE_GENERATION_GRANT_APPLIES").toBe(200);
      expect(h.cards().length, "COMPOSITE_GENERATION_GRANT_AVOIDS_CARD").toBe(beforeFollowup);

      h.db
        .query(
          "UPDATE dialogue_owners SET generation = generation + 1 WHERE session_id = 'session-cov'",
        )
        .run();
      const listedAfterSecondBump = (await (
        await h.routes.request("/api/sessions/session-cov/network-grants")
      ).json()) as { grants: unknown[] };
      expect(
        listedAfterSecondBump.grants,
        "SECOND_OWNER_GENERATION_BUMP_INVALIDATES_COMPOSITE_GRANT",
      ).toEqual([]);
    } finally {
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("already-dispatched card-approved stream completes across a new taint class while later connections re-ask (#3595/#4966)", async () => {
    const h = await openScopeHarness();
    const t1 = await h.openTurn({
      turnId: "t-stream",
      sessionId: "session-stream",
      createSession: true,
    });
    let releaseChunk!: () => void;
    let firstChunkSent!: () => void;
    const chunkReady = new Promise<void>((r) => {
      firstChunkSent = r;
    });
    const allowFinish = new Promise<void>((r) => {
      releaseChunk = r;
    });
    let hits = 0;
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch() {
        hits++;
        if (hits === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode("part-1:"));
                firstChunkSent();
                await allowFinish;
                controller.enqueue(new TextEncoder().encode("part-2"));
                controller.close();
              },
            }),
          );
        }
        return new Response("second-ok");
      },
    });
    try {
      await h.addTaint("t-stream", "session-stream", "web_fetch");
      await h.writer.idle();
      const inFlight = fetchViaProxy(t1.egress.socketPath, new URL("/stream", island.url));
      await waitFor(() => h.cards().length === 1, "initial streaming card raised");
      await h.approve(h.cards()[0]!, "origin");
      await chunkReady;

      // New untrusted-input class arrives while the card-approved response is streaming:
      // the in-flight stream must complete, while a later connection must ask again.
      await h.addTaint("t-stream", "session-stream", "staged_share");
      await h.writer.idle();
      releaseChunk();
      const firstRes = await inFlight;
      expect(firstRes.status, "DISPATCHED_CARD_STREAM_COMPLETES_ACROSS_NEW_CLASS").toBe(200);
      expect(firstRes.body).toBe("part-1:part-2");

      const beforeSecond = h.cards().length;
      const later = fetchViaProxy(t1.egress.socketPath, new URL("/after-stream", island.url));
      await waitFor(() => h.cards().length > beforeSecond, "later connection asks after new class");
      await h.approve(h.cards().at(-1)!, "once");
      expect((await later).status, "LATER_CONNECTION_REASKS_AND_COMPLETES").toBe(200);

      // Unbound turn (no persisted sessions row yet) must advertise ["once"] only, never origin/session (#3595).
      const unbound = await h.openTurn({
        turnId: "t-unbound",
        sessionId: null,
        createSession: false,
      });
      try {
        await h.addTaint("t-unbound", null, "web_fetch");
        await h.writer.idle();
        const beforeUnbound = h.cards().length;
        const unboundReq = fetchViaProxy(
          unbound.egress.socketPath,
          new URL("/unbound", island.url),
        );
        await waitFor(() => h.cards().length > beforeUnbound, "unbound turn card raised");
        const unboundCard = h.cards().at(-1)!;
        expect(unboundCard.network?.scopes, "UNBOUND_TURN_ADVERTISES_ONCE_ONLY").toEqual(["once"]);
        await h.approve(unboundCard, "once");
        expect((await unboundReq).status, "UNBOUND_TURN_ONCE_SUCCEEDS").toBe(200);
      } finally {
        await unbound.stop();
      }
    } finally {
      releaseChunk();
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("pass 13 invariants: managedReference awaits pending writes, unsettled/failed-rollback grants stay suppressed, and taint pushes suspended network_grants (#3595)", async () => {
    const h = await openScopeHarness();
    const t1 = await h.openTurn({ turnId: "t-p13", sessionId: "session-p13", createSession: true });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("p13-ok"),
    });
    try {
      await h.addTaint("t-p13", "session-p13", "web_fetch");
      await h.writer.idle();

      // 1. Live network_grants WS push when a new taint class suspends a grant + reconnect sendNetworkGrants.
      const first = fetchViaProxy(t1.egress.socketPath, new URL("/live", island.url));
      await waitFor(() => h.cards().length === 1, "p13 initial card");
      await h.approve(h.cards()[0]!, "origin");
      expect((await first).status).toBe(200);
      expect(h.grantFrames().at(-1)?.grants[0]?.suspended, "INITIAL_GRANT_ACTIVE_PUSHED").toBe(
        false,
      );

      const grantFramesBeforeTaint = h.grantFrames().length;
      await h.addTaint("t-p13", "session-p13", "staged_share");
      await h.writer.idle();
      await waitFor(
        () => h.grantFrames().length > grantFramesBeforeTaint,
        "new taint automatically pushes suspended network_grants",
      );
      expect(h.grantFrames().at(-1)?.grants[0]?.suspended, "NEW_TAINT_PUSHES_SUSPENDED_GRANT").toBe(
        true,
      );

      const reconnectFrames: ServerMessage[] = [];
      const reconnectWs = {
        send(text: string) {
          reconnectFrames.push(JSON.parse(text) as ServerMessage);
        },
      };
      h.host.sendNetworkGrants(reconnectWs as never, "session-p13", h.principal.id);
      const snapshotFrame = reconnectFrames.find((f) => f.type === "network_grants");
      expect(
        snapshotFrame?.type === "network_grants" ? snapshotFrame.grants[0]?.suspended : undefined,
        "RECONNECT_SENDS_CURRENT_GRANT_STATE",
      ).toBe(true);

      // 2. Managed GitHub reference awaits pending taint write instead of aborting the turn.
      const pendingTaint = h.addTaint("t-p13", "session-p13", "chat_attachment");
      const refOp = t1.egress.managedReference(
        new URL("https://github.com/"),
        new AbortController().signal,
      );
      const beforeRef = h.cards().length;
      const refAdmit = refOp.admit();
      await pendingTaint;
      await waitFor(
        () => h.cards().length > beforeRef,
        "managedReference waits for pending write and raises card",
      );
      await h.approve(h.cards().at(-1)!, "once");
      expect(await refAdmit, "MANAGED_REFERENCE_ADMITS_AFTER_PENDING_WRITE").toBe(true);
      expect(t1.controller.signal.aborted, "MANAGED_REFERENCE_NEVER_ABORTS_TURN").toBe(false);
      refOp.finish("completed");

      // 3. Unsettled grant is invisible before onSettled(), and failed rollback keeps it suppressed and stops the turn.
      const t2 = await h.openTurn({
        turnId: "t-p13-rb",
        sessionId: "session-p13-rb",
        createSession: true,
      });
      const realRecord = h.writes.record;
      let sawUnsettledVisibility = false;
      try {
        await h.addTaint("t-p13-rb", "session-p13-rb", "web_fetch");
        await h.writer.idle();
        h.writes.record = async (event) => {
          if (event.kind === "network_grant_revoked") throw new Error("rollback write failed");
          const res = await realRecord(event);
          if (event.kind === "network_grant") {
            const listed = (await (
              await h.routes.request("/api/sessions/session-p13-rb/network-grants")
            ).json()) as { grants: unknown[] };
            sawUnsettledVisibility = listed.grants.length > 0;
          }
          return res;
        };
        const beforeRb = h.cards().length;
        const rbReq = fetchViaProxy(t2.egress.socketPath, new URL("/rb", island.url));
        await waitFor(() => h.cards().length > beforeRb, "rollback card raised");
        const rbCard = h.cards().at(-1)!;
        const pendingApproval = h.host.coordinator.pendingApprovals.get(rbCard.toolUseId)!;
        const committed = await pendingApproval.request.networkCard!.commitScope!(
          "origin",
          h.principal.id,
          () => true,
        );
        expect(committed.ok, "COMMIT_SUCCEEDED_BEFORE_ABORT").toBe(true);
        expect(sawUnsettledVisibility, "UNSETTLED_GRANT_INVISIBLE_BEFORE_ONSETTLED").toBe(false);
        const listedBeforeSettle = (await (
          await h.routes.request("/api/sessions/session-p13-rb/network-grants")
        ).json()) as { grants: unknown[] };
        expect(
          listedBeforeSettle.grants,
          "UNSETTLED_GRANT_STILL_SUPPRESSED_UNTIL_ONSETTLED",
        ).toEqual([]);
        if (committed.ok) await committed.onAborted?.();
        expect(t2.controller.signal.aborted, "FAILED_ROLLBACK_STOPS_TURN_FAIL_CLOSED").toBe(true);
        const listedAfterFailedRb = (await (
          await h.routes.request("/api/sessions/session-p13-rb/network-grants")
        ).json()) as { grants: unknown[] };
        expect(listedAfterFailedRb.grants, "FAILED_ROLLBACK_GRANT_STAYS_SUPPRESSED").toEqual([]);
        await rbReq.catch(() => undefined);
      } finally {
        h.writes.record = realRecord;
        await t2.stop();
      }

      // 4. dialogue_owners.generation bump during await recordGrant fails confirmation and rolls back.
      const t3 = await h.openTurn({
        turnId: "t-p14-gen",
        sessionId: "session-p14-gen",
        createSession: true,
      });
      h.db
        .query(
          "INSERT OR IGNORE INTO dialogue_owners (id, principal_id, session_id, coverage, generation, created_at) VALUES (?, ?, ?, 'complete', 1, ?)",
        )
        .run("owner-p14", h.principal.id, "session-p14-gen", Date.now());
      try {
        await h.addTaint("t-p14-gen", "session-p14-gen", "web_fetch");
        await h.writer.idle();
        h.writes.record = async (event) => {
          const res = await realRecord(event);
          if (event.kind === "network_grant") {
            h.db
              .query(
                "UPDATE dialogue_owners SET generation = generation + 1 WHERE session_id = 'session-p14-gen'",
              )
              .run();
          }
          return res;
        };
        const beforeGen = h.cards().length;
        const genReq = fetchViaProxy(t3.egress.socketPath, new URL("/gen-race", island.url));
        await waitFor(() => h.cards().length > beforeGen, "gen-race card raised");
        const genCard = h.cards().at(-1)!;
        await h.approve(genCard, "origin");
        expect((await genReq).status, "GENERATION_BUMP_MID_COMMIT_REFUSED").toBe(403);
        const listedAfterGenRace = (await (
          await h.routes.request("/api/sessions/session-p14-gen/network-grants")
        ).json()) as { grants: unknown[] };
        expect(listedAfterGenRace.grants, "GENERATION_BUMP_MID_COMMIT_LEAVES_NO_GRANT").toEqual([]);
      } finally {
        h.writes.record = realRecord;
        await t3.stop();
      }

      // 5. Retained in-process safety loss suspends active grants over HTTP and WS push (#3595).
      const t4 = await h.openTurn({
        turnId: "t-p14-loss",
        sessionId: "session-p14-loss",
        createSession: true,
      });
      try {
        await h.addTaint("t-p14-loss", "session-p14-loss", "web_fetch");
        await h.writer.idle();
        const beforeLoss = h.cards().length;
        const lossReq = fetchViaProxy(t4.egress.socketPath, new URL("/loss", island.url));
        await waitFor(() => h.cards().length > beforeLoss, "loss card raised");
        await h.approve(h.cards().at(-1)!, "origin");
        expect((await lossReq).status).toBe(200);
        const framesBeforeLoss = h.grantFrames().length;
        const { retainSafetyLoss } = await import("../src/governance/safety-queue.js");
        retainSafetyLoss(h.db, "t-p14-loss");
        const listedAfterLoss = (await (
          await h.routes.request("/api/sessions/session-p14-loss/network-grants")
        ).json()) as { grants: Array<{ suspended: boolean }> };
        expect(listedAfterLoss.grants[0]?.suspended, "RETAINED_LOSS_SUSPENDS_HTTP_GRANT").toBe(
          true,
        );
        await waitFor(
          () => h.grantFrames().length > framesBeforeLoss,
          "retained loss pushes suspended WS grant",
        );
        expect(
          h.grantFrames().at(-1)?.grants[0]?.suspended,
          "RETAINED_LOSS_SUSPENDS_WS_GRANT",
        ).toBe(true);
      } finally {
        await t4.stop();
      }
      await h.writer.idle();

      // 6. Retiring a chat evicts tracked grant sessions and blocks future WS/startup grant broadcasts (#3595).
      h.db
        .query(
          "INSERT INTO chat_lifecycles (id, kind, principal_id, backend_id, generation, operation_id, retired_at) VALUES ('lc-p17', 'session', ?, 'claude', 2, 'op-p17', ?)",
        )
        .run(h.principal.id, Date.now());
      h.db
        .query(
          "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', ?, 'lc-p17')",
        )
        .run("session-p14-loss");
      h.host.chatRetired(h.principal.id, {
        identities: {
          sessions: ["session-p14-loss"],
          dialogueOwners: [],
          conversations: [],
          tasks: [],
          requests: [],
          nativeTasks: [],
        },
        generation: 1,
      });
      h.db.transaction(() => {
        h.db
          .query(
            "DELETE FROM safety_records WHERE collection_id IN (SELECT id FROM safety_collections WHERE session_id = ?)",
          )
          .run("session-p14-loss");
        h.db.query("DELETE FROM safety_collections WHERE session_id = ?").run("session-p14-loss");
      })();
      const framesBeforeRetiredNotify = h.grantFrames().length;
      const { notifySafetyChanged } = await import("../src/governance/safety-queue.js");
      notifySafetyChanged(h.db);
      h.host.broadcastNetworkGrants("session-p14-loss");
      expect(h.grantFrames().length, "RETIRED_CHAT_NEVER_BROADCASTS_NETWORK_GRANTS").toBe(
        framesBeforeRetiredNotify,
      );
    } finally {
      await t1.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("syncNetworkGrants skips reads without capable subscribers, reads once per change, scopes safety notifications, and prunes empty grants (#5131)", async () => {
    const h = await openScopeHarness();
    const tA = await h.openTurn({
      turnId: "t-5131-a",
      sessionId: "session-5131-a",
      createSession: true,
    });
    const tB = await h.openTurn({
      turnId: "t-5131-b",
      sessionId: "session-5131-b",
      createSession: true,
    });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("5131-ok"),
    });
    try {
      await h.addTaint("t-5131-a", "session-5131-a", "web_fetch");
      await h.addTaint("t-5131-b", "session-5131-b", "web_fetch");
      await h.writer.idle();

      // Establish standing grants on two sessions.
      const reqA = fetchViaProxy(tA.egress.socketPath, new URL("/a", island.url));
      await waitFor(() => h.cards().length === 1, "card A");
      await h.approve(h.cards()[0]!, "origin");
      expect((await reqA).status).toBe(200);

      const reqB = fetchViaProxy(tB.egress.socketPath, new URL("/b", island.url));
      await waitFor(() => h.cards().length === 2, "card B");
      await h.approve(h.cards()[1]!, "origin");
      expect((await reqB).status).toBe(200);

      // Disconnect all capable clients (attach only a non-capable socket).
      h.host.clients.closeAll(1000, "test");
      const incapableWs = { send() {} };
      h.host.clients.add(incapableWs as never, h.principal.id);
      h.host.clients.setCapabilities(incapableWs as never, { networkGrants: false });

      const internalHost = h.host as unknown as {
        readSessionNetworkGrants(sessionId: string): unknown;
        syncNetworkGrants(sessionId?: string | null): void;
        trackedGrantSessions: Set<string>;
      };
      const originalRead = internalHost.readSessionNetworkGrants.bind(h.host);
      const reads: string[] = [];
      internalHost.readSessionNetworkGrants = (sessionId: string) => {
        reads.push(sessionId);
        return originalRead(sessionId);
      };

      const { notifySafetyChanged } = await import("../src/governance/safety-queue.js");
      // 1. With zero capable subscribers, neither timer sweep nor notifySafetyChanged queries SQLite.
      internalHost.syncNetworkGrants();
      notifySafetyChanged(h.db);
      await Bun.sleep(1_150);
      expect(reads, "NO_GRANT_READS_WITHOUT_CAPABLE_SUBSCRIBER").toEqual([]);

      // 2. Re-attach a capable subscriber; a scoped taint on session A reads session A once (not twice) and does not touch session B.
      const capableFrames: ServerMessage[] = [];
      const capableWs = {
        send(text: string) {
          capableFrames.push(JSON.parse(text) as ServerMessage);
        },
      };
      h.host.clients.add(capableWs as never, h.principal.id);
      h.host.clients.setCapabilities(capableWs as never, { networkGrants: true });

      reads.length = 0;
      await h.addTaint("t-5131-a", "session-5131-a", "staged_share");
      await h.writer.idle();
      // Scoped safety notifications must not read unrelated session B, and changing session A must read once per sync (not double-read via broadcastNetworkGrants).
      expect(
        reads.filter((id) => id === "session-5131-b"),
        "SCOPED_NOTIFY_SKIPS_UNRELATED_SESSION",
      ).toEqual([]);
      const framesA = capableFrames.filter(
        (m) => m.type === "network_grants" && m.sessionId === "session-5131-a",
      );
      expect(framesA.length, "CAPABLE_CLIENT_RECEIVES_UPDATED_GRANTS").toBeGreaterThanOrEqual(1);
      const lastFrameA = framesA.at(-1);
      expect(
        lastFrameA?.type === "network_grants" ? lastFrameA.grants[0]?.suspended : undefined,
      ).toBe(true);

      // 3. Direct sync after a grant expires/revokes reads ONCE (not twice) and prunes the empty session.
      const listedA = (await (
        await h.routes.request("/api/sessions/session-5131-a/network-grants")
      ).json()) as { grants: Array<{ grantId: string }> };
      const grantIdA = listedA.grants[0]!.grantId;
      // Record revocation directly without calling broadcastNetworkGrants so syncNetworkGrants detects the transition.
      await h.writes.record({
        kind: "network_grant_revoked",
        sessionId: "session-5131-a",
        turnId: null,
        actor: "interactive",
        model: null,
        profile: "governed",
        payload: { grantId: grantIdA, principalId: h.principal.id },
      });
      await h.writer.idle();
      // Reset reads and test one explicit sync transition from non-empty -> empty by first restoring a non-empty snapshot.
      internalHost.trackedGrantSessions.add("session-5131-a");
      (h.host as unknown as { lastGrantSnapshots: Map<string, string> }).lastGrantSnapshots.set(
        "session-5131-a",
        '[{"grantId":"stale"}]',
      );
      reads.length = 0;
      const beforePruneFrames = capableFrames.length;
      internalHost.syncNetworkGrants("session-5131-a");
      expect(reads, "SYNC_READS_ONCE_NOT_TWICE").toEqual(["session-5131-a"]);
      expect(
        internalHost.trackedGrantSessions.has("session-5131-a"),
        "EMPTY_GRANT_SESSION_PRUNED",
      ).toBe(false);
      const pruneFrame = capableFrames
        .slice(beforePruneFrames)
        .find((m) => m.type === "network_grants" && m.sessionId === "session-5131-a");
      expect(pruneFrame?.type === "network_grants" ? pruneFrame.grants : undefined).toEqual([]);

      // 4. Reconnecting/resuming still delivers current grants via sendNetworkGrants.
      const resumeFrames: ServerMessage[] = [];
      const resumeWs = {
        send(text: string) {
          resumeFrames.push(JSON.parse(text) as ServerMessage);
        },
      };
      h.host.sendNetworkGrants(resumeWs as never, "session-5131-b", h.principal.id);
      const resumed = resumeFrames.find(
        (m) => m.type === "network_grants" && m.sessionId === "session-5131-b",
      );
      expect(
        resumed?.type === "network_grants" ? resumed.grants.length : 0,
        "RESUME_DELIVERS_ACTIVE_GRANTS",
      ).toBe(1);
    } finally {
      await tA.stop();
      await tB.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("grant changes without a capable client track only sessions with grants to tell or a told grant to retract (#5263)", async () => {
    const h = await openScopeHarness();
    const tA = await h.openTurn({
      turnId: "t-5263-a",
      sessionId: "session-5263-a",
      createSession: true,
    });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("5263-ok"),
    });
    try {
      await h.addTaint("t-5263-a", "session-5263-a", "web_fetch");
      await h.writer.idle();
      const request = fetchViaProxy(tA.egress.socketPath, new URL("/a", island.url));
      await waitFor(() => h.cards().length === 1, "card A");
      await h.approve(h.cards()[0]!, "origin");
      expect((await request).status).toBe(200);

      // Every capable client leaves; grant changes keep arriving for many sessions.
      h.host.clients.closeAll(1000, "test");
      const internalHost = h.host as unknown as { trackedGrantSessions: Set<string> };
      for (let i = 0; i < 200; i++) h.host.broadcastNetworkGrants(`session-5263-gone-${i}`);
      h.host.broadcastNetworkGrants("session-5263-a");
      expect(
        [...internalHost.trackedGrantSessions],
        "ONLY_SESSIONS_WITH_GRANTS_STAY_TRACKED",
      ).toEqual(["session-5263-a"]);

      // Its grant is revoked while nobody is connected: the told grant still needs retracting.
      const listed = (await (
        await h.routes.request("/api/sessions/session-5263-a/network-grants")
      ).json()) as { grants: Array<{ grantId: string }> };
      await h.writes.record({
        kind: "network_grant_revoked",
        sessionId: "session-5263-a",
        turnId: null,
        actor: "interactive",
        model: null,
        profile: "governed",
        payload: { grantId: listed.grants[0]!.grantId, principalId: h.principal.id },
      });
      await h.writer.idle();
      h.host.broadcastNetworkGrants("session-5263-a");
      expect(
        internalHost.trackedGrantSessions.has("session-5263-a"),
        "A_TOLD_GRANT_STAYS_TRACKED_FOR_RETRACTION",
      ).toBe(true);

      const frames: ServerMessage[] = [];
      const capableWs = {
        send(text: string) {
          frames.push(JSON.parse(text) as ServerMessage);
        },
      };
      h.host.clients.add(capableWs as never, h.principal.id);
      h.host.clients.setCapabilities(capableWs as never, { networkGrants: true });
      (
        h.host as unknown as { syncNetworkGrants(sessionId?: string | null): void }
      ).syncNetworkGrants();
      const retraction = frames.find(
        (m) => m.type === "network_grants" && m.sessionId === "session-5263-a",
      );
      expect(
        retraction?.type === "network_grants" ? retraction.grants : undefined,
        "NEXT_SYNC_RETRACTS_THE_TOLD_GRANT",
      ).toEqual([]);
      expect(internalHost.trackedGrantSessions.size, "RETRACTED_SESSION_IS_FORGOTTEN").toBe(0);
    } finally {
      await tA.stop();
      island.stop(true);
      await h.close();
    }
  });

  test("a grant no capable client was ever told is forgotten once it is revoked (#5263)", async () => {
    const h = await openScopeHarness();
    const tA = await h.openTurn({
      turnId: "t-5263-b",
      sessionId: "session-5263-b",
      createSession: true,
    });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("5263-ok"),
    });
    try {
      await h.addTaint("t-5263-b", "session-5263-b", "web_fetch");
      await h.writer.idle();
      const internalHost = h.host as unknown as {
        trackedGrantSessions: Set<string>;
        lastGrantSnapshots: Map<string, string>;
      };
      const request = fetchViaProxy(tA.egress.socketPath, new URL("/b", island.url));
      await waitFor(() => h.cards().length === 1, "card B");
      await h.approve(h.cards()[0]!, "origin");
      expect((await request).status).toBe(200);
      // Stand in for a grant made while no capable client was connected: none holds it.
      h.host.clients.closeAll(1000, "test");
      internalHost.trackedGrantSessions.clear();
      internalHost.lastGrantSnapshots.clear();
      h.host.broadcastNetworkGrants("session-5263-b");
      expect(
        [...internalHost.trackedGrantSessions],
        "AN_UNTOLD_GRANT_IS_KEPT_FOR_THE_NEXT_SYNC",
      ).toEqual(["session-5263-b"]);
      const listed = (await (
        await h.routes.request("/api/sessions/session-5263-b/network-grants")
      ).json()) as { grants: Array<{ grantId: string }> };
      await h.writes.record({
        kind: "network_grant_revoked",
        sessionId: "session-5263-b",
        turnId: null,
        actor: "interactive",
        model: null,
        profile: "governed",
        payload: { grantId: listed.grants[0]!.grantId, principalId: h.principal.id },
      });
      await h.writer.idle();
      h.host.broadcastNetworkGrants("session-5263-b");
      expect(
        internalHost.trackedGrantSessions.size,
        "A_NEVER_TOLD_REVOKED_GRANT_IS_FORGOTTEN",
      ).toBe(0);
      expect(internalHost.lastGrantSnapshots.size).toBe(0);
    } finally {
      await tA.stop();
      island.stop(true);
      await h.close();
    }
  });
});
