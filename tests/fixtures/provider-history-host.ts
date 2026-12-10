/** Exercise the production prompt/budget path; only native storage uses copied fixtures. */
import type { AgentBackend, ClientEnvironment, ServerMessage } from "@schlessera/brain-ui-sdk/server";
import type { BillingMode, ProviderInfo } from "@schlessera/brain-ui-sdk";
import { createFixtureTurnHost } from "./turn-host-fixture.js";
import { createUiDb } from "../../packages/ui-server/src/db/client.js";
import { createPrincipal, isUsablePrincipal, resolvePrincipal, type Principal } from "../../packages/ui-server/src/db/principals.js";
import { createTurnBudgets } from "../../packages/ui-server/src/brain/turn-budgets.js";
import { createStaticBackendRegistry } from "../../packages/ui-server/src/agent/backend.js";
import { createSessionCatalog } from "../../packages/ui-server/src/ws/session-catalog.js";
import { WsHost } from "../../packages/ui-server/src/ws/host.js";
import { runSession } from "../../packages/ui-server/src/ws/run-session.js";
import { handleToolApproval } from "../../packages/ui-server/src/ws/handlers/tool-permission.js";
import { createGoogleToolsHost, googlePrincipalKind } from "../../packages/ui-server/src/google/host.js";
import { createGoogleReadGrants } from "../../packages/ui-server/src/google/read-grants.js";
import { createGoogleTrainingConfirmations } from "../../packages/ui-server/src/google/training-confirmations.js";
import { createGoogleHistoryAdmission, createGoogleTrainingGate } from "../../packages/ui-server/src/google/training.js";
import { createGoogleDisconnectStore, googleChatAccounts } from "../../packages/ui-server/src/google/disconnect-store.js";
import type { GoogleAvailabilityStatus } from "../../packages/ui-server/src/google/credential.js";
import { fakeMcp, prompt } from "../../packages/common/tests/support/google-mcp.js";
import { ithacaMail } from "../../packages/ui-server/tests/fixtures/google-host-fixture.js";

/** A governance policy enabling Gmail for the fixture account (#5268): the turn freezes it, and the host decides each read under it. */
export const GMAIL_POLICY = "---\nschema_version: 1\ngoogle:\n  enabled: true\n  account: odysseus@example.com\n  services: [gmail]\n---\nIthaca's Gmail rules.\n";

const AVAILABLE: GoogleAvailabilityStatus = { state: "available", reason: null, detail: null, home: { path: "/ithaca/google", check: "ok" },
  token: { present: true, opens: true }, account: { email: "odysseus@example.com", subject: "ithaca-account" }, scopes: [], writeScope: false,
  connectedAt: "2026-07-12T08:00:00Z", revoked: false } as GoogleAvailabilityStatus;

/**
 * The host Gmail tools over the loopback fake MCP server (#5268): the real
 * tools host and, with `record`, the real read-approval store on the host's
 * database, so a read's card names its mail from the chat's own results.
 * Google asks before every read; the search is a last page, so no randomly
 * minted cursor reaches a result. With `retained` (#5547, #5612 item 18), a
 * returned result marks its chat as the hosted app does, and the real
 * retained-history admission checks every model request of a marked chat.
 */
function gmailTools(db: ReturnType<typeof createUiDb>, brainPath: string, record: boolean, retained: boolean) {
  const mail = ithacaMail();
  delete (mail.search_threads!.data as { nextPageToken?: string }).nextPageToken;
  const counts = new Map<string, number>();
  const fake = fakeMcp({ respond: (name, args) => {
    const response = mail[`${name} ${args.threadId ?? args.messageId ?? args.draftId}`] ?? mail[name];
    if (name === "list_labels") return response;
    const key = `${name}:${args.threadId ?? args.messageId ?? args.query}`;
    const n = counts.get(key) ?? 0; counts.set(key, n + 1);
    return n % 2 === 0 ? { result: prompt() } : response;
  } });
  const kind = (id: string) => googlePrincipalKind(resolvePrincipal(db, id), "password", Date.now());
  const reports: string[] = [];
  // The real training gate (#5127) on the host's database: the first read of each turn's provider asks on its warning card.
  const confirmations = createGoogleTrainingConfirmations(db);
  const training = createGoogleTrainingGate({ store: confirmations, brainId: brainPath, principal: kind, now: Date.now, report: message => { reports.push(message); } });
  const tools = createGoogleToolsHost({ training, credential: { status: async () => structuredClone(AVAILABLE), accessToken: async () => "loom", onInvalidToken: async () => false },
    fetch: fake.fetch, principal: kind, untrusted: async () => {}, report: message => { reports.push(message); },
    ...(retained ? { marked: async (turn: { sessionId(): string | null }, account: string) => {
      const sessionId = turn.sessionId();
      if (!sessionId) throw new Error("The chat has no session to mark yet.");
      await createGoogleDisconnectStore(db).mark(sessionId, account, Date.now());
    } } : {}),
    ...(record ? { readApprovals: { store: createGoogleReadGrants(db), brainId: brainPath, hostEpoch: "ithaca-history", policyHash: () => "ithaca-history-policy", answered() {} } } : {}) });
  // The one check before a model receives a marked chat's history, as the hosted app builds it (#5547).
  const history = retained ? createGoogleHistoryAdmission({ gate: training, accounts: sessionId => googleChatAccounts(db, sessionId),
    report: message => { reports.push(message); } }) : undefined;
  return { tools, history, owner: (principal: Principal) => kind(principal.id) === "owner", reports, calls: () => [...fake.calls], stop: () => fake.stop(),
    confirmations: () => confirmations.list(brainPath) };
}

export function historyHost(brainPath: string, backend: AgentBackend, options: { gmail?: { record: boolean; retained?: boolean };
  /** The backend module's own profile classification, as the registry reads it for pricing (#5550). */
  classifyBilling?: (profile: ProviderInfo) => BillingMode } = {}) {
  const db = createUiDb(":memory:");
  const principal = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });
  const native = createFixtureTurnHost(brainPath, db);
  const budgets = createTurnBudgets(db, { resolve: () => null }, () => Date.parse("2026-07-12T00:00:00Z"));
  const gmail = options.gmail ? gmailTools(db, brainPath, options.gmail.record, options.gmail.retained === true) : undefined;
  const host = new WsHost({ ...native, brainPath, registry: createStaticBackendRegistry([options.classifyBilling ? { backend, classifyBilling: options.classifyBilling } : backend], backend.id),
    catalog: createSessionCatalog(() => db), budgets, turnTimeoutMs: 30_000,
    ...(gmail ? { googleTools: gmail.tools, googleOwner: gmail.owner } : {}),
    ...(gmail?.history ? { googleHistory: gmail.history } : {}),
    // Match application auth: every continuation reads the durable principal.
    isPrincipalAuthorized(id) {
      const current = resolvePrincipal(db, id);
      return current !== null && isUsablePrincipal(current, Date.now());
    } });
  const authorization = host.coordinator.openAuthorization({ principalId: principal.id, valid: true, expiresAt: principal.expiresAt });
  const frames: ServerMessage[] = [];
  /** Each Google read card in order: what it named (#5268), the payload's `item` or null, and the step that caused it (#5288), or null. */
  const cards: { item: unknown; sourceToolUseId: string | null }[] = [];
  /** Each training warning (#5127): the recipient and account it named. */
  const warnings: { recipient: unknown; account: unknown }[] = [];
  /** The tool each training warning was raised for: a Gmail call's, or `google_retained_history` before inference (#5547). */
  const warningTools: string[] = [];
  /** Every Google card in the order it was raised: the training warning or Google's read approval. */
  const order: ("training" | "read")[] = [];
  const client = { send(text: string) {
    const frame = JSON.parse(text) as ServerMessage;
    frames.push(frame);
    // The owner answers every card through the production handler, as the app's socket does.
    if (gmail && frame.type === "tool_approval_request") queueMicrotask(() => { void answer(frame); });
  } };
  async function answer(frame: Extract<ServerMessage, { type: "tool_approval_request" }>) {
    const training = frame.kind === "google" && (frame.input as { request?: unknown }).request === "training";
    if (training) {
      warnings.push({ recipient: (frame.input as { recipient?: unknown }).recipient, account: (frame.input as { account?: unknown }).account });
      warningTools.push(frame.toolName);
    }
    else if (frame.kind === "google") cards.push({ item: (frame.input as { item?: unknown }).item ?? null, sourceToolUseId: frame.sourceToolUseId ?? null });
    if (frame.kind === "google") order.push(training ? "training" : "read");
    // The owner proceeds on the training warning and allows each read once.
    await handleToolApproval({ host, ws: client, requireEcho: false, connection: { principal: resolvePrincipal(db, principal.id)!, authorization } } as never,
      { type: "tool_approval", toolUseId: frame.toolUseId, channel: "card", ...(frame.revision ? { revision: frame.revision } : {}),
        ...(frame.kind === "google" ? { updatedInput: { choice: training ? "PROCEED" : "ALLOW_ONCE" } } : {}) });
  }
  host.clients.add(client as never, principal.id);
  return {
    host, db, principalId: principal.id,
    async turn(text: string, client: ClientEnvironment, sessionId?: string): Promise<string> {
      frames.length = 0;
      await runSession(host, { authorization, text, client, sessionId, attachments: [], providerId: "fixture" });
      const result = frames.findLast(frame => frame.type === "result");
      if (!result || result.outcome !== "success") throw new Error(`Hosted turn failed: ${JSON.stringify(frames)}`);
      return result.sessionId;
    },
    /** A turn that may fail (#5612 item 18): its terminal result, or the error frame that ended it. */
    async attempt(text: string, client: ClientEnvironment, sessionId?: string): Promise<ServerMessage | undefined> {
      frames.length = 0;
      await runSession(host, { authorization, text, client, sessionId, attachments: [], providerId: "fixture" });
      return frames.findLast(frame => frame.type === "result") ?? frames.findLast(frame => frame.type === "error");
    },
    /** The owner withdraws every training confirmation, as Settings does. */
    withdrawConfirmations() { db.query("DELETE FROM google_training_confirmations").run(); },
    /** No owner's client stays connected to be shown a card: the fixture's socket now belongs to another principal. */
    unattended() { host.clients.remove(client as never); host.clients.add(client as never, "p-argos"); },
    receipts() { return db.query("SELECT receipt FROM turn_budget_usage ORDER BY rowid").all(); },
    /** The Google side of the turns (#5268): what each card named, what the host reported and what the fake MCP server received. */
    gmail: () => ({ cards: [...cards], warnings: [...warnings], warningTools: [...warningTools], order: [...order], confirmations: gmail?.confirmations() ?? [],
      reports: [...(gmail?.reports ?? [])], calls: gmail?.calls() ?? [] }),
    async close() { host.close(); gmail?.stop(); try { await native.close(); } finally { db.close(); } },
  };
}
