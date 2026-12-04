/** Offline read approval relay, using the real MCP client and session database. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_READ_APPROVAL_LIMITS, GOOGLE_READ_APPROVAL_SCHEMA, type GoogleReadApproval, type GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { GoogleToolCall, GoogleToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import { createGoogleToolsHost, type GoogleCallAudit, type GoogleToolsTurn } from "../src/google/host.js";
import { approvalRequestFrame } from "../src/ws/frames.js";
import { serverMessageSchema } from "@schlessera/brain-ui-sdk/schemas";
import { createGoogleReadGrants, GOOGLE_READ_ANSWER_REPLAY_LIMIT, GOOGLE_READ_ITEM_LIMITS } from "../src/google/read-grants.js";
import { transcriptIds } from "../src/google/read-items.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import type { Step } from "../../common/tests/support/google-mcp.js";
import { identical } from "../../../tests/helpers/provider-history.js";
import { HALL, HALL_REPLY, SWINE, ithacaMail } from "./fixtures/google-host-fixture.js";

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of dispose.splice(0).reverse()) await close(); });
const POLICY = resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] });
const AT = Date.parse("2026-07-12T09:00:00Z");
const CHOICES = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_RESOURCE_ALWAYS", "ALLOW_OWNER_ALWAYS", "LOOM_CUSTOM", "DENY_ONCE"];
const LABELS = ["One voyage", "Every voyage", "This loom", "This household", "Penelope's custom choice", "Keep weaving"];

function harness(options: { dialog?: ReturnType<typeof prompt>; incompleteSearch?: boolean; record?: boolean; edit?: (mail: Record<string, Step>) => void;
  /** A database file that `reopen()` closes and opens again, as a host restart does (#5268 round 3). */ file?: string;
  /** Whether the host can read the chat's transcript; on by default, as in the app. */ transcript?: boolean } = {}) {
  let db = createUiDb(options.file ?? ":memory:"); dispose.push(() => { try { db.close(); } catch { /* Already closed. */ } });
  const owner = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 86400 * 365 });
  const state = { now: AT, hash: "ithaca-policy", epoch: "ithaca-host", owner: true, current: true, tainted: false, taintFails: false, recordFails: false, gapFails: false, historyFails: false,
    status: { state: "available", reason: null, detail: null, home: { path: "/ithaca/google", check: "ok" }, token: { present: true, opens: true },
      account: { email: "odysseus@example.com", subject: "ithaca-account" }, scopes: [], connectedAt: "2026-07-12T08:00:00Z", revoked: false } as GoogleAvailabilityStatus };
  const cards: PermissionRequest[] = [], events: GoogleReadAnswered[] = [], audits: GoogleCallAudit[] = [], reports: string[] = [];
  // A write the database refuses (#5268 review F1). Its message quotes mail, so a report must never repeat it.
  const refused = () => Promise.reject(Object.assign(new Error("Disk full while writing Penelope's letter"), { name: "SQLiteError", code: "SQLITE_FULL" }));
  // Wrapped on the store itself, so a test's spy on `h.store` still reaches the host.
  const openStore = () => {
    const opened = createGoogleReadGrants(db);
    const record = opened.recordItems, mark = opened.markItemGap;
    opened.recordItems = (...args) => state.recordFails ? refused() : record(...args);
    opened.markItemGap = (...args) => state.gapFails ? refused() : mark(...args);
    return opened;
  };
  let store = openStore();
  // The chat's transcript, as the owning backend records it (#5268 round 3): each Gmail call with the
  // exact text the toolkit handler returned (`JSON.stringify(result)`, `isError: !ok`). It lives outside ui.db.
  const transcript = new Map<string, SessionHistoryMessage[]>();
  const recorded = (sessionId: string, call: GoogleToolCall, result: GoogleToolResult) => {
    const messages = transcript.get(sessionId) ?? [];
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `toolu_ithaca_${messages.length}`, name: call.tool, input: call.input as Record<string, unknown>,
      output: JSON.stringify(result), isError: !result.ok }] });
    transcript.set(sessionId, messages);
  };
  const history = async (sessionId: string) => {
    if (state.historyFails) throw new Error("The transcript of Penelope's chat could not be read");
    return structuredClone(transcript.get(sessionId) ?? []);
  };
  let decide: (card: PermissionRequest) => Promise<PermissionDecision> = async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } });
  const mail = ithacaMail();
  if (options.incompleteSearch) mail.search_threads = { data: { threads: [{ id: HALL }] } };
  options.edit?.(mail);
  const counts = new Map<string, number>();
  const fake = fakeMcp({ respond: (name, args) => {
    const response = mail[`${name} ${args.threadId ?? args.messageId ?? args.draftId}`] ?? mail[name];
    if (name === "list_labels") return response;
    const key = `${name}:${args.threadId ?? args.messageId ?? args.query}`;
    const n = counts.get(key) ?? 0; counts.set(key, n + 1);
    return n % 2 === 0 ? { result: options.dialog ?? prompt(CHOICES, LABELS) } : response;
  } }); dispose.push(() => fake.stop());
  const host = () => recording(createGoogleToolsHost({ credential: { status: async () => structuredClone(state.status), accessToken: async () => "loom", onInvalidToken: async () => false },
    fetch: fake.fetch, principal: () => state.owner ? "owner" : "none", now: () => state.now, audit: (_scope, event) => { audits.push(event); }, report: message => { reports.push(message); },
    untrusted: async () => { if (state.taintFails) throw new Error("The taint ledger is full."); },
    // Without the record (#5268): a host with no chat state to keep names in, so nothing can name a later read's mail.
    readApprovals: options.record === false ? undefined : { store, brainId: "ithaca", hostEpoch: state.epoch, policyHash: () => state.hash, answered: answer => events.push(answer),
      ...(options.transcript === false ? {} : { history }) } }));
  /** A backend's view of the host: every answer it hands the model lands in the chat's transcript. */
  const recording = (tools: ReturnType<typeof createGoogleToolsHost>): ReturnType<typeof createGoogleToolsHost> => ({ ...tools,
    async call(turn, call) {
      const result = await tools.call(turn, call);
      let sessionId: string | null = null;
      try { sessionId = turn.sessionId(); } catch { /* Unbound. */ }
      if (sessionId) recorded(sessionId, call, result);
      return result;
    } });
  let tools = host();
  const turn = (overrides: Partial<GoogleToolsTurn> = {}): GoogleToolsTurn => {
    const hash = state.hash;
    return { turnId: "turn-ithaca", sessionId: () => "session-ithaca", principalId: owner.id, posture: "interactive", policy: () => POLICY,
      policyHash: () => hash, routing: async () => null, tainted: () => state.tainted, isCurrent: () => state.current,
      requestPermission: async request => { cards.push(structuredClone(request)); return decide(request); }, ...overrides };
  };
  const read = (overrides: Partial<GoogleToolsTurn> = {}) => tools.call(turn(overrides), { tool: "brain_google_gmail_read", input: { target: "thread", id: HALL, view: "structured" } });
  const search = (overrides: Partial<GoogleToolsTurn> = {}) => tools.call(turn(overrides), { tool: "brain_google_gmail_search", input: { query: "from:penelope", view: "structured" } });
  const thread = (id: string, overrides: Partial<GoogleToolsTurn> = {}) => tools.call(turn(overrides), { tool: "brain_google_gmail_read", input: { target: "thread", id, view: "structured" } });
  const message = (overrides: Partial<GoogleToolsTurn> = {}) => tools.call(turn(overrides), { tool: "brain_google_gmail_read", input: { target: "message", id: HALL_REPLY, view: "structured" } });
  const gaps = () => db.query("SELECT session_id, cause, detail FROM google_read_item_gaps").all();
  const resetPrompts = () => counts.clear();
  const rows = () => db.query("SELECT * FROM google_read_grants").all() as { id: string; answered_count: number }[];
  const answers = () => fake.requests.filter(r => r.params.inputResponses).map(r => r.params);
  return { get db() { return db; }, owner, get store() { return store; }, state, cards, events, audits, reports, fake, tools, turn, read, search, thread, message, gaps, resetPrompts, rows, answers, transcript,
    decide: (next: typeof decide) => { decide = next; }, restart: async () => { state.epoch = "ithaca-host-next"; tools = host(); await store.clearOldEpochs(state.epoch); },
    /** The host process stops and starts again on the same database file: nothing held in memory survives. */
    reopen: async () => { db.close(); db = createUiDb(options.file!); store = openStore(); state.epoch = "ithaca-host-reopened"; tools = host(); await store.clearOldEpochs(state.epoch); } };
}

for (const choice of CHOICES) test(`google read card relays ${choice} unchanged with requestState`, async () => {
  const h = harness();
  h.decide(async () => choice === "DENY_ONCE" ? { behavior: "deny", message: "Keep the loom closed", userDenied: true }
    : { behavior: "allow", updatedInput: { choice } });
  const result = await h.read();
  expect(h.cards, "GOOGLE_ONE_READ_CARD").toHaveLength(1);
  expect(h.cards[0], "GOOGLE_DIALOG_UNCHANGED").toMatchObject({ kind: "google", input: { request: "read", operation: "gmail.thread.get", tool: "get_thread",
    arguments: { threadId: HALL, messageFormat: "FULL_CONTENT" }, choices: CHOICES, labels: LABELS, message: "Penelope waits at the loom", question: "Loom", sessionGrant: true } });
  expect(h.answers(), "GOOGLE_CHOICE_AND_STATE").toEqual([expect.objectContaining({ requestState: " loom / 12 ", inputResponses: { approval_choice: { action: "accept", content: { approval_choice: choice } } } })]);
  expect(result, "GOOGLE_READ_OUTCOME").toMatchObject(choice === "DENY_ONCE" ? { ok: false, error: { code: "approval_denied" } } : { ok: true });
  expect(JSON.stringify(result), "GOOGLE_DIALOG_NOT_MODEL").not.toContain("Penelope waits at the loom");
  expect(JSON.stringify(result), "GOOGLE_LABEL_NOT_MODEL").not.toContain("Penelope's custom choice");
  expect(h.audits[0]?.approvals, "GOOGLE_METADATA_AUDIT").toEqual([{ tool: "get_thread", answeredBy: "card", choice, reason: null }]);
  expect(JSON.stringify(h.audits), "GOOGLE_AUDIT_NO_DIALOG").not.toContain("Penelope waits at the loom");
});

test("google concurrent reads retain their causing tool calls through card delivery (#5288)", async () => {
  const h = harness();
  const results = await Promise.all([
    h.read({ sourceToolUseId: "step-loom" }),
    h.tools.call(h.turn({ sourceToolUseId: "step-hall" }), { tool: "brain_google_gmail_read", input: { target: "message", id: HALL_REPLY, view: "structured" } }),
  ]);
  expect(results.map(result => result.ok)).toEqual([true, true]);
  expect(h.cards).toHaveLength(2);
  const pairs = h.cards.map(card => [card.input.operation, card.sourceToolUseId]);
  expect(pairs, "GOOGLE_CALL_CORRELATION").toEqual(expect.arrayContaining([["gmail.thread.get", "step-loom"], ["gmail.message.get", "step-hall"]]));
  for (const card of h.cards) {
    expect(card.toolUseId).toStartWith("google-read-");
    expect(card.toolUseId).not.toBe(card.sourceToolUseId);
    const frame = serverMessageSchema.parse(approvalRequestFrame(card, true));
    expect(frame, "GOOGLE_FRAME_CORRELATION").toMatchObject({ toolUseId: card.toolUseId, sourceToolUseId: card.sourceToolUseId });
  }
  for (const id of ["step-loom", "step-hall"]) {
    expect(JSON.stringify(results), "GOOGLE_CORRELATION_NOT_PROVIDER_INPUT").not.toContain(id);
    expect(JSON.stringify(h.fake.requests), "GOOGLE_CORRELATION_NOT_GOOGLE_INPUT").not.toContain(id);
  }
});

test("google cards with no causing call remain answerable without inventing an association (#5288)", async () => {
  const h = harness();
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.cards).toHaveLength(1);
  expect(h.cards[0]!.sourceToolUseId).toBeUndefined();
  const frame = approvalRequestFrame(h.cards[0]!, true);
  expect(frame).not.toHaveProperty("sourceToolUseId");
  for (const sourceToolUseId of [undefined, "", 42, "x".repeat(257)]) {
    const parsed = serverMessageSchema.parse({ ...frame, sourceToolUseId });
    expect(parsed, "GOOGLE_BAD_CORRELATION_KEEPS_CARD").toMatchObject({ type: "tool_approval_request", kind: "google", toolUseId: frame.toolUseId });
    expect((parsed as { sourceToolUseId?: string }).sourceToolUseId).toBeUndefined();
  }
});

test("google dialog is bounded on code points, flags cuts and never shows a page token", async () => {
  const dialog = prompt(CHOICES, LABELS.map(() => "x".repeat(255) + "\u{1f6f6}"));
  dialog.inputRequests.approval_choice.params.message = "x".repeat(4095) + "\u{1f6f6}";
  dialog.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title = "q".repeat(511) + "\u{1f6f6}";
  const h = harness({ dialog }); await h.search();
  const card = h.cards[0]!.input as GoogleReadApproval;
  expect(card, "GOOGLE_BOUNDED_DIALOG").toMatchObject({ message: "x".repeat(4095), messageTruncated: true, question: "q".repeat(511), questionTruncated: true,
    labels: CHOICES.map(() => "x".repeat(255)), labelsTruncated: CHOICES.map(() => true) });
  expect(GOOGLE_READ_APPROVAL_SCHEMA.safeParse(card).success, "GOOGLE_CARD_VALID").toBe(true);
  const result = await h.tools.call(h.turn(), { tool: "brain_google_gmail_search", input: { query: "from:penelope", view: "structured" } });
  expect(result.ok).toBe(true);
  const cursor = result.ok && result.result.kind === "search" ? result.result.next_cursor : null;
  expect(typeof cursor).toBe("string");
  await h.tools.call(h.turn(), { tool: "brain_google_gmail_search", input: { query: "from:penelope", cursor: cursor!, view: "structured" } });
  expect(h.cards).toHaveLength(3);
  expect(h.cards[2]!.input.arguments, "GOOGLE_PAGE_TOKEN_HIDDEN").toEqual({ query: "from:penelope", pageSize: 10 });
});

for (const [label, choices] of [["too many", Array.from({ length: 17 }, (_, i) => `LOOM_${i}`)], ["too long", ["x".repeat(129)]]] as const)
  test(`google ${label} choices fail closed without a card or answer`, async () => {
    const h = harness({ dialog: prompt([...choices]) });
    expect(await h.read(), "GOOGLE_OVERSIZED_CHOICES_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.cards, "GOOGLE_OVERSIZED_CHOICES_NO_CARD").toEqual([]); expect(h.answers()).toEqual([]);
    expect(h.audits[0]?.approvals?.[0]?.reason, "GOOGLE_OVERSIZED_AUDIT").toBe("invalid_payload");
    expect(GOOGLE_READ_APPROVAL_LIMITS.choiceChars).toBe(128);
  });

for (const mode of ["voice", "no surface", "stale", "expired"] as const) test(`google ${mode} read sends no approval answer`, async () => {
  const h = harness();
  if (mode === "expired") h.decide(async () => ({ behavior: "deny", message: "Turn ended" }));
  const overrides: Partial<GoogleToolsTurn> = mode === "voice" ? { posture: "voice" } : mode === "no surface" ? { requestPermission: undefined } : mode === "stale" ? { isCurrent: () => false } : {};
  expect(await h.read(overrides), "GOOGLE_NO_CARD_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.cards, "GOOGLE_NO_CARD").toHaveLength(mode === "expired" ? 1 : 0);
  expect(h.answers(), "GOOGLE_NO_RETRY").toEqual([]);
});

test("google session grant answers only its operation, survives taint and answers voice", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.rows()).toHaveLength(1);
  h.state.tainted = true;
  const voice = await h.read({ posture: "voice" });
  expect(voice, "GOOGLE_VOICE_USES_GRANT").toMatchObject({ ok: true });
  expect(JSON.stringify(voice), "GOOGLE_ANSWERED_DIALOG_NOT_MODEL").not.toContain("Penelope waits at the loom");
  expect(h.cards, "GOOGLE_GRANT_NO_CARD").toHaveLength(1);
  expect(h.events, "GOOGLE_ONE_ANSWERED_EVENT").toHaveLength(1);
  expect(h.events[0], "GOOGLE_GRANT_EVENT").toMatchObject({ operation: "gmail.thread.get", choice: "ALLOW_ONCE", answeredBy: { kind: "grant", id: h.rows()[0]!.id },
    approval: { message: "Penelope waits at the loom", labels: LABELS } });
  expect(h.store.answers("session-ithaca"), "GOOGLE_ANSWER_RELOAD").toEqual(h.events);
  expect(await h.search()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_OTHER_OPERATION_NEEDS_CARD").toHaveLength(2);
});

for (const lapse of ["24 hours", "host process", "policy hash", "disconnect", "account mismatch", "authority loss", "reconnection", "end grant"] as const)
  test(`google read grant lapses on ${lapse}`, async () => {
    const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
    await h.read(); expect(h.rows()).toHaveLength(1);
    h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }));
    if (lapse === "24 hours") h.state.now += 86_400_000;
    if (lapse === "host process") await h.restart();
    if (lapse === "policy hash") h.state.hash = "ithaca-policy-next";
    if (lapse === "end grant") await h.store.end("session-ithaca", h.owner.id, "ithaca", h.rows()[0]!.id);
    if (lapse === "reconnection") h.state.status.connectedAt = "2026-07-12T10:00:00Z";
    if (lapse === "disconnect" || lapse === "account mismatch" || lapse === "authority loss") {
      if (lapse === "disconnect") h.state.status.state = "unavailable";
      if (lapse === "account mismatch") h.state.status.account!.email = "penelope@example.com";
      if (lapse === "authority loss") h.state.owner = false;
      expect(await h.read()).toMatchObject({ ok: false });
      h.state.status.state = "available"; h.state.status.account!.email = "odysseus@example.com"; h.state.owner = true;
    }
    expect(await h.read(), "GOOGLE_LAPSE_READ_STILL_USABLE").toMatchObject({ ok: true });
    expect(h.cards, "GOOGLE_LAPSE_REQUIRES_CARD").toHaveLength(2);
    expect(h.events, "GOOGLE_LAPSED_NOT_ANSWERED_BY_GRANT").toEqual([]);
  });

test("google grant reserves at most 100 answers under concurrent reads", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  await h.read();
  const c = { sessionId: "session-ithaca", principalId: h.owner.id, brainId: "ithaca", accountIdentity: (h.db.query("SELECT account_identity FROM google_read_grants").get() as { account_identity: string }).account_identity,
    hostEpoch: "ithaca-host", policyHash: h.state.hash, now: h.state.now, authorized: true };
  const reservations = await Promise.all(Array.from({ length: 101 }, () => h.store.reserve(c, "gmail.thread.get")));
  expect(reservations.filter(Boolean), "GOOGLE_ATOMIC_LIMIT").toHaveLength(100);
  expect(h.rows()[0]!.answered_count, "GOOGLE_ANSWER_LIMIT").toBe(100);
  expect(await h.read({ posture: "voice" }), "GOOGLE_EXHAUSTED_VOICE").toMatchObject({ ok: false, error: { code: "approval_denied" } });
});

test("google search owns its hit approvals but a model thread read still raises a card", async () => {
  const h = harness({ incompleteSearch: true });
  expect(await h.search()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_SEARCH_ONLY_ONE_CARD").toHaveLength(1);
  expect(h.cards[0]!.input.operation).toBe("gmail.search");
  expect(h.events, "GOOGLE_SEARCH_ONE_ANSWERED").toHaveLength(1);
  expect(h.events[0], "GOOGLE_SEARCH_EVENT").toMatchObject({ operation: "gmail.search", tool: "get_thread", answeredBy: { kind: "search" }, choice: "ALLOW_ONCE" });
  expect(h.audits[0]?.approvals?.map(x => x.answeredBy)).toEqual(["card", "search"]);
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_MODEL_THREAD_NEEDS_CARD").toHaveLength(2);
  expect(h.cards[1]!.input.operation).toBe("gmail.thread.get");
});

test("google grant storage failure refuses only that read before any answer", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  const fault = spyOn(h.store, "grant").mockRejectedValue(new Error("The loom ledger is full"));
  expect(await h.read(), "GOOGLE_GRANT_FAILURE_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.answers(), "GOOGLE_FAILED_GRANT_NO_RETRY").toEqual([]);
  expect(h.audits[0]?.approvals?.[0]?.reason).toBe("grant_storage_failed");
  fault.mockRestore(); h.resetPrompts();
  expect(await h.read(), "GOOGLE_GRANT_RECOVERS").toMatchObject({ ok: true });
});

test("google concurrent turns retain their own cards and choices", async () => {
  const h = harness();
  const [a, b] = await Promise.all([
    h.read({ turnId: "turn-hall", requestPermission: async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_TOOL_ALWAYS" } }) }),
    h.tools.call(h.turn({ turnId: "turn-loom", requestPermission: async () => ({ behavior: "deny", message: "Keep weaving", userDenied: true }) }),
      { tool: "brain_google_gmail_read", input: { target: "message", id: HALL_REPLY, view: "structured" } }),
  ]);
  expect(a).toMatchObject({ ok: true }); expect(b).toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.answers().map(p => [p.name, p.inputResponses]), "GOOGLE_CONCURRENT_ISOLATION").toEqual(expect.arrayContaining([
    ["get_thread", { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } } }],
    ["get_message", { approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } }],
  ]));
});


test("google answered-record failure sends nothing and the next read recovers", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  await h.read();
  const fault = spyOn(h.store, "recordAnswer").mockRejectedValue(new Error("The loom ledger is full"));
  expect(await h.read(), "GOOGLE_EVENT_FAILURE_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.answers(), "GOOGLE_EVENT_FAILURE_NO_ANSWER").toHaveLength(1);
  expect(h.events).toEqual([]);
  fault.mockRestore(); h.resetPrompts();
  expect(await h.read()).toMatchObject({ ok: true }); expect(h.events).toHaveLength(1);
});

test("google display-only message body never raises or answers a read card", async () => {
  const h = harness();
  expect(await h.tools.messageBody(h.owner.id, POLICY, HALL_REPLY), "GOOGLE_DISPLAY_APPROVAL_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.cards).toEqual([]); expect(h.answers()).toEqual([]);
});

for (const answer of [{ choice: "UNKNOWN", forSession: false }, { choice: "ALLOW_TOOL_ALWAYS", forSession: true }])
  test(`google host rejects an invalid returned choice ${answer.choice}`, async () => {
    const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: answer.choice }, forSession: answer.forSession }));
    expect(await h.read(), "GOOGLE_INVALID_HOST_ANSWER_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.answers()).toEqual([]); expect(h.rows()).toEqual([]);
  });


test("google denied host read under hidden-label policy reads as a miss, as a missing target does (plan §5)", async () => {
  const h = harness();
  h.decide(async () => ({ behavior: "deny", message: "Keep weaving", userDenied: true }));
  const policy = resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"], gmail: { hidden_labels: ["Label_Hidden"] } });
  expect(await h.read({ policy: () => policy }), "GOOGLE_HIDDEN_POLICY_DENIAL_IS_A_MISS").toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
});

for (const stage of ["grant", "recordAnswer"] as const) test(`google credential loss during ${stage} sends no answer and keeps no authority or dialog`, async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  if (stage === "recordAnswer") await h.read();
  const original = h.store[stage].bind(h.store);
  const fault = spyOn(h.store, stage).mockImplementation(async (...args: unknown[]) => {
    await (original as (...args: unknown[]) => Promise<void>)(...args);
    h.state.status.state = "unavailable";
  });
  try {
    expect(await h.read(), "GOOGLE_RACE_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.answers(), "GOOGLE_RACE_NO_RETRY").toHaveLength(stage === "grant" ? 0 : 1);
    expect(h.rows(), "GOOGLE_RACE_NO_GRANT").toEqual([]);
    expect(h.events, "GOOGLE_RACE_NO_LIVE_DIALOG").toEqual([]);
    expect(h.store.answers("session-ithaca"), "GOOGLE_RACE_NO_REPLAY_DIALOG").toEqual([]);
  } finally { fault.mockRestore(); }
});

test("google uncertain grant commit is withdrawn before another read", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  const original = h.store.grant.bind(h.store);
  const fault = spyOn(h.store, "grant").mockImplementation(async (...args) => { await original(...args); throw new Error("The loom ledger reply was lost"); });
  const cleanup = spyOn(h.store, "end").mockRejectedValue(new Error("The loom ledger is busy"));
  try {
    expect(await h.read()).toMatchObject({ ok: false, error: { code: "approval_denied" } });
    fault.mockRestore(); cleanup.mockRestore(); h.resetPrompts();
    expect(await h.read({ posture: "voice" }), "GOOGLE_UNCERTAIN_GRANT_NOT_USED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.answers()).toEqual([]); expect(h.events).toEqual([]);
  } finally { fault.mockRestore(); cleanup.mockRestore(); }
});


for (const change of ["expiry", "turn end"] as const) test(`google ${change} during answer recording sends nothing without invalidating unrelated grants`, async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  await h.read();
  const original = h.store.recordAnswer.bind(h.store);
  const fault = spyOn(h.store, "recordAnswer").mockImplementation(async answer => {
    await original(answer);
    if (change === "expiry") h.state.now += 86_400_000;
    else h.state.current = false;
  });
  try {
    expect(await h.read(), "GOOGLE_LATE_STATE_REFUSES").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.answers(), "GOOGLE_LATE_STATE_NO_RETRY").toHaveLength(1);
    expect(h.events).toEqual([]); expect(h.store.answers("session-ithaca")).toEqual([]);
    expect(h.rows(), "GOOGLE_TURN_LOCAL_REFUSAL_PRESERVES_GRANTS").toHaveLength(1);
  } finally { fault.mockRestore(); }
});

// After the owner answers, the host checks the turn again before anything reaches Google (plan §6).
for (const forSession of [false, true]) for (const change of ["turn end", "authority loss", "policy hash", "credential identity", "chat"] as const)
  test(`google ${change} while the card waits sends nothing${forSession ? " and keeps no grant" : ""}`, async () => {
    const h = harness();
    let session = "session-ithaca";
    h.decide(async () => {
      if (change === "turn end") h.state.current = false;
      if (change === "authority loss") h.state.owner = false;
      if (change === "policy hash") h.state.hash = "ithaca-policy-next";
      if (change === "credential identity") h.state.status.connectedAt = "2026-07-12T10:00:00Z";
      if (change === "chat") session = "session-ithaca-fork";
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession };
    });
    expect(await h.read({ sessionId: () => session }), "GOOGLE_POST_CARD_RECHECK").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.cards).toHaveLength(1);
    expect(h.answers(), "GOOGLE_POST_CARD_NO_ANSWER").toEqual([]);
    expect(h.rows(), "GOOGLE_POST_CARD_NO_GRANT").toEqual([]);
  });

for (const missing of ["chat id", "policy edited mid-turn"] as const)
  test(`google read without grant context (${missing}) still raises its card, without the session choice`, async () => {
    const h = harness();
    const overrides: Partial<GoogleToolsTurn> = missing === "chat id" ? { sessionId: () => null } : { policyHash: () => "ithaca-policy-older" };
    expect(await h.read(overrides), "GOOGLE_CARD_WITHOUT_CONTEXT").toMatchObject({ ok: true });
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]!.input, "GOOGLE_NO_SESSION_CHOICE").toMatchObject({ sessionGrant: false });
    expect(h.answers()).toHaveLength(1);
    h.resetPrompts(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
    expect(await h.read(overrides), "GOOGLE_UNOFFERED_SESSION_CHOICE_DENIED").toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(h.rows()).toEqual([]);
  });

// The host's policy is re-read after the card even when no grant context was formed.
for (const missing of ["chat id", "policy edited mid-turn", "no turn hash", "grant storage failing"] as const)
  for (const edited of [false, true])
    test(`google card without grant context (${missing}) ${edited ? "refuses a policy edit while it waits" : "is answered when nothing changes"}`, async () => {
      const h = harness();
      const overrides: Partial<GoogleToolsTurn> = missing === "chat id" ? { sessionId: () => null }
        : missing === "policy edited mid-turn" ? { policyHash: () => "ithaca-policy-older" }
        : missing === "no turn hash" ? { policyHash: undefined } : {};
      const fault = missing === "grant storage failing" ? spyOn(h.store, "reconcile").mockRejectedValue(new Error("The loom ledger is busy")) : null;
      try {
        h.decide(async () => {
          if (edited) h.state.hash = "ithaca-policy-next";
          return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
        });
        const result = await h.read(overrides);
        expect(h.cards).toHaveLength(1);
        expect(h.cards[0]!.input).toMatchObject({ sessionGrant: false });
        if (edited) {
          expect(result, "GOOGLE_CONTEXTLESS_POLICY_RECHECK").toMatchObject({ ok: false, error: { code: "approval_denied" } });
          expect(h.answers(), "GOOGLE_CONTEXTLESS_NO_ANSWER").toEqual([]);
        } else {
          expect(result, "GOOGLE_CONTEXTLESS_UNCHANGED").toMatchObject({ ok: true });
          expect(h.answers()).toHaveLength(1);
        }
        expect(h.rows()).toEqual([]);
      } finally { fault?.mockRestore(); }
    });

test("google turn whose policy names no account voids no grant", async () => {
  const h = harness(); h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }));
  await h.read(); expect(h.rows()).toHaveLength(1);
  expect(await h.read({ policy: () => null })).toMatchObject({ ok: false });
  expect(h.rows(), "GOOGLE_ACCOUNTLESS_TURN_KEEPS_GRANTS").toHaveLength(1);
});

test("google answered records: an unreadable one is skipped, and replay keeps the newest", async () => {
  const h = harness({ incompleteSearch: true });
  await h.search(); expect(h.events).toHaveLength(1);
  const insert = h.db.query("INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json) VALUES(?,?,?,?,?)");
  insert.run("loom-torn", "session-ithaca", "turn-ithaca", AT, "{not json");
  expect(h.store.answers("session-ithaca"), "GOOGLE_UNREADABLE_ANSWER_SKIPPED").toEqual(h.events);
  const valid = h.events[0]!;
  for (let i = 0; i < GOOGLE_READ_ANSWER_REPLAY_LIMIT + 100; i++) {
    const answer = { ...valid, id: `loom-${String(i).padStart(3, "0")}`, at: AT + 60_000 + i };
    insert.run(answer.id, answer.sessionId, answer.turnId, answer.at, JSON.stringify(answer));
  }
  const replay = h.store.answers("session-ithaca");
  expect(replay, "GOOGLE_REPLAY_BOUNDED").toHaveLength(GOOGLE_READ_ANSWER_REPLAY_LIMIT);
  expect(replay.at(-1)!.id, "GOOGLE_REPLAY_NEWEST").toBe(`loom-${GOOGLE_READ_ANSWER_REPLAY_LIMIT + 99}`);
});

// ── #5268: the card names the mail a read is for, from this chat's own results ──

/** The hall thread as its newest message names it, and that message itself. */
const HALL_ITEM = { known: true as const, subject: "Suitors at the hall", sender: "Telemachus", date: "2026-07-12T09:00:00.000Z" };
const readMessage = (h: ReturnType<typeof harness>, overrides: Partial<GoogleToolsTurn> = {}) =>
  h.tools.call(h.turn(overrides), { tool: "brain_google_gmail_read", input: { target: "message", id: HALL_REPLY, view: "structured" } });
const itemOf = (card: PermissionRequest | undefined) => (card?.input as GoogleReadApproval | undefined)?.item;

test("a read of a thread an earlier search in this chat returned names its subject, sender and date", async () => {
  const h = harness();
  expect(await h.search(), "GOOGLE_SEARCH_OK").toMatchObject({ ok: true });
  expect(await h.read(), "GOOGLE_READ_OK").toMatchObject({ ok: true });
  expect(h.cards.map(card => (card.input as GoogleReadApproval).operation)).toEqual(["gmail.search", "gmail.thread.get"]);
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_NAMED_FROM_SEARCH").toEqual(HALL_ITEM);
  expect(itemOf(h.cards[0]), "a search card names no item").toBeUndefined();
  expect(GOOGLE_READ_APPROVAL_SCHEMA.safeParse(h.cards[1]!.input).success, "the named card is a valid payload").toBe(true);
});

test("a read of a message an earlier thread read in this chat returned names it", async () => {
  const h = harness();
  expect(await h.read()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[0]), "GOOGLE_ITEM_UNKNOWN_BEFORE_ANY_RESULT").toEqual({ known: false, reason: "not_returned" });
  expect(await readMessage(h)).toMatchObject({ ok: true });
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_NAMED_FROM_THREAD").toEqual(HALL_ITEM);
});

for (const source of ["another session", "a failed result", "a result the host withheld", "another tool's input"] as const)
  test(`an id from ${source} names nothing and is flagged unknown`, async () => {
    const h = harness();
    if (source === "another session") expect(await h.search({ sessionId: () => "session-aeaea" }), "the other chat's search succeeded").toMatchObject({ ok: true });
    if (source === "a failed result") {
      h.decide(async () => ({ behavior: "deny", message: "Not this voyage", userDenied: true }));
      expect(await h.search(), "the search failed").toMatchObject({ ok: false, error: { code: "approval_denied" } });
      h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }));
    }
    if (source === "a result the host withheld") {
      // Google answered the thread, but its taint could not be recorded, so the content never reached the session.
      h.state.taintFails = true;
      expect(await h.tools.call(h.turn(), { tool: "brain_google_gmail_read", input: { target: "thread", id: HALL, view: "content" } }), "the content read was withheld")
        .toMatchObject({ ok: false, error: { code: "recording_unavailable" } });
      h.state.taintFails = false;
      expect(await readMessage(h)).toMatchObject({ ok: true });
      expect(itemOf(h.cards.at(-1)), "GOOGLE_ITEM_UNKNOWN: a result the host withheld").toEqual({ known: false, reason: "not_returned" });
      return;
    }
    if (source === "another tool's input")
      expect(await h.tools.call(h.turn(), { tool: "brain_google_gmail_modify", input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] } }), "the modify call named the thread")
        .toMatchObject({ ok: false, error: { reason: "writes_unavailable" } });
    expect(await h.read()).toMatchObject({ ok: true });
    const card = h.cards.at(-1)!.input as GoogleReadApproval;
    expect(card.operation).toBe("gmail.thread.get");
    expect(card.item, `GOOGLE_ITEM_UNKNOWN: ${source}`).toEqual({ known: false, reason: "not_returned" });
  });

/**
 * One voyage through the mail: a search, a content read of a thread it returned, and a message that read returned.
 * The search is a last page, so no host cursor is minted: a cursor is random by design and would differ between runs.
 */
const lastPage = (mail: Record<string, Step>) => { delete (mail.search_threads!.data as { nextPageToken?: string }).nextPageToken; };
async function voyage(h: ReturnType<typeof harness>) {
  const results = [await h.search(), await h.tools.call(h.turn(), { tool: "brain_google_gmail_read", input: { target: "thread", id: HALL, view: "content" } }), await readMessage(h)];
  return { results, audits: structuredClone(h.audits), items: h.cards.map(card => itemOf(card) ?? null), calls: [...h.fake.calls] };
}

test("the record never reaches the model: every result is byte-identical with and without it", async () => {
  const kept = await voyage(harness({ edit: lastPage })), none = await voyage(harness({ record: false, edit: lastPage }));
  expect(kept.items, "GOOGLE_ITEMS_NAMED: the record is there to leak").toEqual([null, HALL_ITEM, HALL_ITEM]);
  expect(none.items, "without the record nothing is named").toEqual([null, null, null]);
  expect(kept.results.every(result => result.ok), "every call returned a result").toBe(true);
  identical(none.results, kept.results, "GOOGLE_RESULTS_IDENTICAL");
  identical(none.audits, kept.audits, "GOOGLE_AUDITS_IDENTICAL");
  expect(JSON.stringify(kept.results), "GOOGLE_DISPLAY_NAME_NOT_MODEL: only the record holds the display name").not.toContain("Telemachus");
});

test("naming an item sends nothing to Google: the fake MCP server sees exactly the calls the reads need", async () => {
  const kept = await voyage(harness({ edit: lastPage })), none = await voyage(harness({ record: false, edit: lastPage }));
  expect(kept.items[1], "the read was named").toEqual(HALL_ITEM);
  expect(kept.calls, "GOOGLE_NO_EXTRA_CALL").toEqual(["search_threads", "list_labels", "search_threads", "get_thread", "get_thread", "get_message", "get_message"]);
  expect(none.calls).toEqual(kept.calls);
});

test("the record is bounded like the card's other untrusted text, cut on code points", async () => {
  const h = harness({ edit: mail => {
    const reply = mail[`get_message ${HALL_REPLY}`]!.data as McpMessage;
    reply.subject = `${"s".repeat(511)}\u{1f6f6} and the rest of the suitors`;
    reply.addressDisplayNames = [{ emailAddress: "telemachus@example.com", displayName: `${"t".repeat(255)}\u{1f6f6}machus` }];
  } });
  await h.search(); await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_BOUNDED").toEqual({ known: true, subject: "s".repeat(511), subjectTruncated: true, sender: "t".repeat(255), senderTruncated: true, date: HALL_ITEM.date });
});

test("a sender with no display name, and a thread with no subject, are named as not given", async () => {
  const h = harness({ edit: mail => {
    for (const message of (mail[`get_thread ${HALL}`]!.data as { messages: McpMessage[] }).messages) {
      message.subject = ""; message.addressDisplayNames = []; delete message.internalDate; message.date = "Sun, 12 Jul 2026 09:00:00 +0000";
    }
  } });
  await h.search(); await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_FIELDS_NOT_GIVEN").toEqual({ known: true, subject: null, sender: null, date: null });
});

// ── #5268 review F1: an unknown never reads as "not from this chat" ──

const UNAVAILABLE = { known: false, reason: "unavailable" } as const;
const NOT_RETURNED = { known: false, reason: "not_returned" } as const;

test("a name the host could not record makes later cards say Brain can't name the mail, scoped to that chat, and recording goes on", async () => {
  const h = harness();
  h.state.recordFails = true;
  expect(await h.search(), "the search still answers").toMatchObject({ ok: true });
  h.state.recordFails = false;
  expect(await h.read()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNAVAILABLE_AFTER_FAILED_RECORD").toEqual(UNAVAILABLE);
  expect(h.gaps(), "GOOGLE_GAP_RECORDED_DURABLY").toEqual([{ session_id: "session-ithaca", cause: "record_failed", detail: "SQLiteError:SQLITE_FULL" }]);
  const warned = h.reports.filter(line => line.includes("session-ithaca"));
  expect(warned.length, "GOOGLE_GAP_REPORTED: the chat and the cause are in the owner's log").toBeGreaterThan(0);
  expect(warned.join("\n")).toContain("record_failed");
  expect(h.reports.join("\n"), "the report never repeats the error's text").not.toContain("Penelope's letter");
  // Recording resumes: the thread read was recorded, so a message it returned is named.
  expect(await h.message()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[2]), "GOOGLE_ITEM_NAMED_AFTER_RECOVERY").toEqual(HALL_ITEM);
  // Another chat's record is whole: it can still say an id is not from its results.
  expect(await h.read({ sessionId: () => "session-aeaea" })).toMatchObject({ ok: true });
  expect(itemOf(h.cards[3]), "GOOGLE_GAP_SCOPED_TO_CHAT").toEqual(NOT_RETURNED);
});

test("when the gap marker cannot be written either, the host holds it, writes it on a later call, and it outlives the process", async () => {
  const h = harness();
  h.state.recordFails = true; h.state.gapFails = true;
  await h.search();
  h.state.recordFails = false;
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNAVAILABLE_GAP_IN_MEMORY").toEqual(UNAVAILABLE);
  expect(h.gaps(), "nothing durable yet").toEqual([]);
  expect(h.reports.join("\n"), "GOOGLE_GAP_HELD_REPORTED").toContain("held in memory");
  h.state.gapFails = false;
  await h.message();
  expect(h.gaps(), "GOOGLE_GAP_PERSISTED_ON_RETRY").toEqual([{ session_id: "session-ithaca", cause: "record_failed", detail: "SQLiteError:SQLITE_FULL" }]);
  await h.restart(); h.resetPrompts();
  await h.read();
  expect(itemOf(h.cards.at(-1)), "GOOGLE_GAP_SURVIVES_RESTART: the thread read is named, its own result").toEqual(HALL_ITEM);
  await h.thread(SWINE);
  expect(itemOf(h.cards.at(-1)), "GOOGLE_GAP_SURVIVES_RESTART: the lost search's other thread").toEqual(UNAVAILABLE);
});

test("a record row that cannot be read names nothing, says Brain can't name the mail, and is reported", async () => {
  const h = harness();
  await h.search();
  h.db.query("UPDATE google_read_items SET item_json='{\"known\":true}' WHERE item_id=?").run(HALL);
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNREADABLE_UNAVAILABLE").toEqual(UNAVAILABLE);
  expect(h.reports.some(line => line.includes("session-ithaca") && line.includes("could not be read")), "GOOGLE_UNREADABLE_REPORTED").toBe(true);
});

test("an id the per-chat bound dropped says Brain can't name it, not that it is not from this chat", async () => {
  const h = harness();
  await h.search();
  const filler = Array.from({ length: GOOGLE_READ_ITEM_LIMITS.perSession }, (_, i) => ({ kind: "message" as const, id: `19a0c3d2e4f6${(0x1000 + i).toString(16)}`,
    item: { known: true as const, subject: "The suitors feast again", sender: "Eurycleia", date: null } }));
  await h.store.recordItems("session-ithaca", filler, AT + 1);
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_EVICTED_UNAVAILABLE").toEqual(UNAVAILABLE);
  expect(h.gaps(), "the bound records why").toEqual([{ session_id: "session-ithaca", cause: "evicted", detail: null }]);
});

// #5268 with #5288: a read raised in a subagent's step names its causing call and its mail. Live delivery,
// redelivery and resend all build the frame from the stored request through `approvalRequestFrame`.
test("a subagent step's read card carries both the mail it names and its causing call", async () => {
  const h = harness();
  expect(await h.search({ sourceToolUseId: "step-search" })).toMatchObject({ ok: true });
  expect(await h.read({ sourceToolUseId: "step-loom" })).toMatchObject({ ok: true });
  const card = h.cards[1]!;
  expect(card.sourceToolUseId, "GOOGLE_SUBAGENT_CARD_SOURCE").toBe("step-loom");
  expect(itemOf(card), "GOOGLE_SUBAGENT_CARD_ITEM").toEqual(HALL_ITEM);
  const frame = serverMessageSchema.parse(approvalRequestFrame(card, true));
  expect(frame, "GOOGLE_SUBAGENT_FRAME_CARRIES_BOTH").toMatchObject({ toolUseId: card.toolUseId, sourceToolUseId: "step-loom", input: { item: HALL_ITEM } });
  expect(JSON.stringify(h.fake.requests), "neither reaches Google").not.toContain("step-loom");
});

// ── #5268 round 3: the bound and a restart never turn returned mail into "not from this chat" ──

test("one result over the per-chat bound records a durable gap with the records it keeps, so an id it cut reads unavailable (F4)", async () => {
  const many = Array.from({ length: GOOGLE_READ_ITEM_LIMITS.perSession }, (_, i) => `19a0c3d2e4f7${(0x1000 + i).toString(16)}`);
  const h = harness({ edit: mail => {
    const thread = mail[`get_thread ${HALL}`]!.data as { messages: McpMessage[]; messageCount: number };
    thread.messages = many.map((id, i) => ({ id, threadId: HALL, labelIds: ["INBOX"], subject: "The suitors' roll call", sender: "eurycleia@example.com",
      internalDate: String(1783843200000 + i * 1000) }));
    thread.messageCount = many.length;
    mail[`get_message ${many.at(-1)}`] = { data: thread.messages.at(-1)! };
  } });
  expect(await h.read(), "the thread read returns all its messages").toMatchObject({ ok: true });
  // 1001 records, the thread and its 1000 messages: the thread and the first 999 messages are kept.
  expect(h.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(), "the bound holds").toEqual({ n: GOOGLE_READ_ITEM_LIMITS.perSession });
  expect(h.gaps(), "GOOGLE_TRUNCATION_GAP: the cut is recorded with the kept records").toEqual([{ session_id: "session-ithaca", cause: "evicted", detail: "result_over_bound" }]);
  expect(await h.tools.call(h.turn(), { tool: "brain_google_gmail_read", input: { target: "message", id: many.at(-1)!, view: "structured" } })).toMatchObject({ ok: true });
  expect(itemOf(h.cards.at(-1)), "GOOGLE_TRUNCATED_ID_UNAVAILABLE").toEqual(UNAVAILABLE);
});

test("both writes failing, then a restart before the retry: the read is answered, its card says Brain can't name the mail, and the cause is durable (F5)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-ui-gmail-restart-")); dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const h = harness({ file: join(dir, "ui.db") });
  h.state.recordFails = true; h.state.gapFails = true;
  expect(await h.search(), "the search still answers").toMatchObject({ ok: true });
  expect(h.gaps(), "nothing durable was written").toEqual([]);
  // The host stops before its retry: nothing it held in memory survives. Storage recovers.
  await h.reopen();
  h.state.recordFails = false; h.state.gapFails = false; h.resetPrompts();
  expect(await h.read(), "the read is never refused for this").toMatchObject({ ok: true });
  expect(itemOf(h.cards.at(-1)), "GOOGLE_RESTART_BEFORE_RETRY_UNAVAILABLE").toEqual(UNAVAILABLE);
  expect(h.gaps(), "GOOGLE_RESTART_CAUSE_DURABLE: the chat's transcript shows the thread was returned").toEqual([{ session_id: "session-ithaca", cause: "record_failed", detail: "found_in_transcript" }]);
  expect(h.reports.some(line => line.includes("session-ithaca") && line.includes("transcript")), "GOOGLE_RESTART_CAUSE_REPORTED").toBe(true);
  // The chat is the scope: another chat with a whole record still says not returned.
  expect(await h.read({ sessionId: () => "session-aeaea" })).toMatchObject({ ok: true });
  expect(itemOf(h.cards.at(-1)), "another chat is untouched").toEqual(NOT_RETURNED);
});

for (const mode of ["an unreadable transcript", "a cut Gmail output in the transcript", "no transcript source"] as const)
  test(`${mode}: an unrecorded id reads unavailable, never not returned (F5)`, async () => {
    const h = harness(mode === "no transcript source" ? { transcript: false } : {});
    if (mode === "an unreadable transcript") h.state.historyFails = true;
    if (mode === "a cut Gmail output in the transcript") h.transcript.set("session-ithaca", [{ role: "assistant", content: "", toolCalls: [{ id: "toolu_cut",
      name: "brain_google_gmail_search", input: { query: "from:penelope" }, output: '{"ok":true,"tool":"brain_google_gmail_search","result":{"kind":"search","threads":[{"thread_id":"19a0c3d2e4f5', isError: false }] }]);
    expect(await h.read(), "the read is answered").toMatchObject({ ok: true });
    expect(itemOf(h.cards[0]), `GOOGLE_UNPROVEN_UNAVAILABLE: ${mode}`).toEqual(UNAVAILABLE);
    if (mode === "an unreadable transcript") expect(h.reports.join("\n"), "the transcript's error text is never repeated").not.toContain("Penelope's chat");
  });

test("a transcript names the ids its successful Gmail results returned, under either backend's tool name (F5)", () => {
  const search = { ok: true, tool: "brain_google_gmail_search", result: { kind: "search", view: "structured", threads: [{ thread_id: HALL, message_count: 2, labels: [],
    latest_internal_date: null, size_bucket: null, unread: null, starred: null, has_attachment: null }], next_cursor: null, result_size_estimate: null } };
  const call = (name: string, output: string | undefined, isError = false) => ({ role: "assistant" as const, content: "", toolCalls: [{ id: `toolu_${name}`, name, input: {}, output, isError }] });
  const claude = transcriptIds([call("mcp__brain-ui__brain_google_gmail_search", JSON.stringify(search))]);
  expect([...claude.threads], "TRANSCRIPT_CLAUDE_NAME").toEqual([HALL]);
  expect(claude.complete).toBe(true);
  expect([...transcriptIds([call("brain_google_gmail_search", JSON.stringify(search))]).threads], "TRANSCRIPT_PI_NAME").toEqual([HALL]);
  const quiet = transcriptIds([call("brain_google_gmail_read", undefined), call("brain_google_gmail_read", JSON.stringify({ ok: false, tool: "brain_google_gmail_read",
    error: { code: "approval_denied", reason: null, message: "Not now" } }), true), call("brain_github_issue_read", "not Gmail")]);
  expect({ threads: [...quiet.threads], complete: quiet.complete }, "TRANSCRIPT_ERRORS_AND_PENDING_NAME_NOTHING").toEqual({ threads: [], complete: true });
  expect(transcriptIds([call("brain_google_gmail_search", JSON.stringify(search).slice(0, 40))]).complete, "TRANSCRIPT_CUT_IS_INCOMPLETE").toBe(false);
});
