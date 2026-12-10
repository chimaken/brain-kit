/**
 * A host-raised card whose question stopped holding is withdrawn, never
 * parked (#5550): the bridge's own permission surface, with the host's real
 * approval coordinator and client set. `PermissionRequest.withdrawal` is
 * checked where the card is first delivered, and aborting it expires an open
 * card; a disconnect after delivery leaves it pending for a reconnect (#5573).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { makeBridge } from "../src/ws/bridge";
import { resendPendingInteractive } from "../src/ws/resend";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import type { RunningTurn } from "../src/ws/turns";
import { makeFakeBackend } from "./helpers/fake-backend";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-withdrawal-")),
    db = createUiDb(join(root, "ui.db"));
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const backend = makeFakeBackend({ id: "scripted-withdrawal" });
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: (id) => id === principal.id,
  });
  cleanups.push(() => {
    host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: principal.id,
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: "voyage",
    principalId: principal.id,
    authorization,
    startedAt: 1,
    abortController: new AbortController(),
    queue: [],
  } as unknown as RunningTurn;
  const frames: ServerMessage[] = [];
  // The owner's screen is connected: without a withdrawal, a card would be delivered to it and wait.
  const ws = {
    send(text: string) {
      frames.push(JSON.parse(text) as ServerMessage);
    },
  };
  host.clients.add(ws, principal.id);
  const bridge = await makeBridge(host, turn, {
    promptText: "Return to Ithaca",
    backendId: backend.id,
  });
  const card = (withdrawal: PermissionRequest["withdrawal"]): PermissionRequest => ({
    kind: "google",
    toolUseId: `google-training-${frames.length}-${Math.random()}`,
    toolName: "brain_google_gmail_read",
    input: { request: "training" },
    description: "Send Google results to this model provider?",
    withdrawal,
  });
  const cards = () => frames.filter((frame) => frame.type === "tool_approval_request");
  return { host, bridge, card, cards, ws, principalId: principal.id };
}

/** A request still waiting after this long was parked, not answered. */
const settled = (decision: Promise<PermissionDecision>) =>
  Promise.race([decision, Bun.sleep(2_000).then(() => "parked" as const)]);

test("a card nobody connected could answer when it is delivered is withdrawn, not parked (#5550)", async () => {
  const h = await harness();
  const decision = await settled(
    h.bridge.requestPermission(
      h.card({ signal: new AbortController().signal, deliverable: () => false }),
    ),
  );
  expect(decision, "WITHDRAWAL_CHECKED_AT_DELIVERY").toEqual({
    behavior: "deny",
    message: expect.stringContaining("Nobody who can answer this card is connected"),
  });
  expect(h.cards(), "WITHDRAWAL_UNDELIVERABLE_NEVER_SHOWN").toEqual([]);
  expect(h.host.coordinator.pendingApprovals.size, "nothing is left waiting").toBe(0);
});

test("aborting a card's withdrawal expires it while it is open, with the reason given (#5550)", async () => {
  const h = await harness();
  const controller = new AbortController();
  const decision = h.bridge.requestPermission(
    h.card({ signal: controller.signal, deliverable: () => true }),
  );
  while (h.cards().length === 0) await Bun.sleep(1);
  expect(h.host.coordinator.pendingApprovals.size, "the card is open").toBe(1);
  controller.abort("The model provider this turn sends to changed.");
  expect(await settled(decision), "WITHDRAWAL_EXPIRES_OPEN_CARD").toEqual({
    behavior: "deny",
    message: "The model provider this turn sends to changed.",
  });
  expect(h.host.coordinator.pendingApprovals.size, "WITHDRAWAL_CLOSES_CARD").toBe(0);
});

test("a card withdrawn before it is opened is never delivered (#5550)", async () => {
  const h = await harness();
  const controller = new AbortController();
  controller.abort("The owner's last screen left.");
  const decision = await settled(h.bridge.requestPermission(h.card({ signal: controller.signal })));
  expect(decision, "WITHDRAWAL_BEFORE_OPEN").toEqual({
    behavior: "deny",
    message: "The owner's last screen left.",
  });
  expect(h.cards()).toEqual([]);
});

// #5573: once delivered, a card with a withdrawal is an approval like any other across a disconnect: it stays
// pending when the last client leaves, and the reconnecting client receives it again.
test("a delivered card stays pending when the last client leaves and is redelivered on reconnect (#5573)", async () => {
  const h = await harness();
  const controller = new AbortController();
  const pending = settled(
    h.bridge.requestPermission(h.card({ signal: controller.signal, deliverable: () => true })),
  );
  while (h.cards().length === 0) await Bun.sleep(1);
  const [delivered] = h.cards() as Extract<ServerMessage, { type: "tool_approval_request" }>[];
  h.host.clients.remove(h.ws);
  expect(await pending, "WITHDRAWAL_CARD_WAITS_ACROSS_DISCONNECT").toBe("parked");
  const back: ServerMessage[] = [];
  const ws = {
    send(text: string) {
      back.push(JSON.parse(text) as ServerMessage);
    },
  };
  h.host.clients.add(ws, h.principalId);
  resendPendingInteractive(h.host, ws as never);
  expect(
    back
      .filter((frame) => frame.type === "tool_approval_request")
      .map((frame) => (frame as { toolUseId: string }).toolUseId),
    "WITHDRAWAL_CARD_REDELIVERED_ON_RECONNECT",
  ).toEqual([delivered!.toolUseId]);
  controller.abort("The voyage ended.");
});
