/**
 * The host's Gmail writes through the write engine with the production MCP
 * factories (`createGmailWriteFactories`), against the fake MCP server and a
 * hand-written Odysseus mailbox: a modify that stops at a failed call, the
 * draft update's provenance and snapshot, and the update refusals
 * `update_draft`'s merge semantics force, before any card (#4213); a send
 * bound to exactly the fields its card shows and to the digest ledger, the
 * send lock against a draft save, and a trash that always asks and records no
 * inverse (#4214).
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GOOGLE_GENERATION_FILE, GoogleTokenError } from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { GMAIL_CONFIRMATION_NOT_SHOWN, gmailDraftFingerprint, type GmailWriteConfirmationState, type McpDraft } from "@schlessera/brain-common/internal/google-mcp";
import { GMAIL_LIMITS, type GoogleError, type GooglePolicy, type GoogleRoutingVerdict } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_RESULT_SCHEMAS, type GoogleToolCall, type GoogleToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { createGoogleToolsHost, type GoogleCallAudit, type GoogleToolsTurn } from "../src/google/host.js";
import { createGmailWriteFactories, gmailDraftProvenance } from "../src/google/gmail-writes.js";
import { googleWriteConfirmations, SEND_MAY_HAVE_GONE } from "../src/google/write-engine.js";
import { createHash } from "node:crypto";
import { GOVERNANCE_EVENT_SCHEMAS } from "../src/governance/events.js";
import { GOOGLE_SAFETY, googlePolicy } from "./helpers/google-write-fixture.js";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import { ACCOUNT, BOW, HALL, LOOM, SWINE, ithacaMailbox } from "../../common/tests/support/google-mcp-mailbox.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

interface FixtureOptions {
  limits?: Partial<GooglePolicy["limits"]>;
  /** Without the digest ledger, a send refuses before any card. */
  noLedger?: boolean;
  /** Observes each Google tool call as it arrives. */
  onCall?: (name: string) => void;
}
function fixture(mode: "ask" | "allow" = "ask", options: FixtureOptions = {}) {
  const db = createUiDb(":memory:"); cleanup.push(() => db.close());
  const principal = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(principal.id);
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-gmail-writes-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => ledger.close());
  // The connection generation the host reads before it builds a client.
  const home = join(root, "google");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".generation.tmp"), "11111111111111111111111111111111\n", { mode: 0o600 });
  renameSync(join(home, ".generation.tmp"), join(home, GOOGLE_GENERATION_FILE));
  const mailbox = ithacaMailbox();
  const fake = fakeMcp({ respond: mailbox.respond, onCall: name => options.onCall?.(name) });
  cleanup.push(() => { void fake.stop(); });
  const base = googlePolicy(mode);
  const state = createGoogleStateWrites(db), policy: GooglePolicy = { ...base, limits: { ...base.limits, ...options.limits } };
  const cards: PermissionRequest[] = [];
  let answer: (card: PermissionRequest) => Promise<PermissionDecision> = async () => ({ behavior: "allow" });
  const controller = new AbortController();
  // The turn stays current until a test ends it; `onToken` runs before every access token the host asks for.
  // Admission's routing is always allowed; the final dispatch boundary reads `routingNow`, which a test may change.
  let current = true, onToken = () => {}, routingNow: GoogleRoutingVerdict = "allowed";
  const audits: GoogleCallAudit[] = [];
  const turn: GoogleToolsTurn = { turnId: "turn-ithaca", principalId: "odysseus", sessionId: () => "ithaca", posture: "interactive",
    policy: () => policy, routing: async () => null, tainted: () => false, signal: controller.signal, isCurrent: () => current,
    write: { signal: controller.signal, toolName: name => name, isCurrent: () => current, safety: () => ({ ...GOOGLE_SAFETY, policyHash: JSON.stringify(policy) }),
      routingNow: () => routingNow, record: (...args) => state.commitGoogleDecision(...args), requestPermission: async card => { cards.push(card); return answer(card); } } };
  const host = createGoogleToolsHost({ fetch: fake.fetch, principal: () => "owner", untrusted: async () => {}, audit: (_scope, event) => { audits.push(event); },
    credential: { status: async () => ({ state: "available", reason: null, detail: null, home: { path: home, check: "ok" }, token: { present: true, opens: true },
      account: { email: ACCOUNT, subject: null }, scopes: [], connectedAt: "2026-07-12T09:00:00Z", revoked: false }) as never,
      accessToken: async () => { onToken(); return "loom"; }, onInvalidToken: async () => true },
    writes: { brainId: "brain", hostEpoch: "ithaca-epoch", ledger: () => ledger, allowances: createGoogleAllowances(db), state, ready: () => true,
      resolveAccount: async () => ({ ok: true, value: ACCOUNT }), currentPolicyHash: () => JSON.stringify(policy), currentPolicy: () => policy,
      isDraftLocked: (account, draft, epoch, at) => isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: createGmailWriteFactories({ db, brainId: "brain", ...(options.noLedger ? {} : { ledger: () => ledger }) }) } });
  cleanup.unshift(() => host.close?.());
  const writes = () => fake.requests.filter(request => ["update_message_labels", "create_draft", "update_draft", "send_message", "trash_message"].includes(request.params.name ?? ""));
  return { db, fake, mailbox, host, cards, writes, audits, ledger, answer: (next: typeof answer) => { answer = next; },
    end: () => { current = false; }, abort: () => controller.abort(), beforeToken: (next: () => void) => { onToken = next; }, route: (next: GoogleRoutingVerdict) => { routingNow = next; },
    call: (call: GoogleToolCall) => host.call(turn, call) };
}
const valid = (result: GoogleToolResult) => (GOOGLE_RESULT_SCHEMAS[result.tool] as { safeParse(value: unknown): { success: boolean } }).safeParse(result).success;
const inverses = (db: ReturnType<typeof createUiDb>) => (db.query("SELECT state,operation,inverse_json,snapshot FROM google_inverses ORDER BY decision_event_id").all() as
  { state: string; operation: string; inverse_json: string; snapshot: Uint8Array | null }[]).map(row => ({ ...row, inverse: JSON.parse(row.inverse_json) }));

test("host three-message modify whose second call fails changes the first, keeps only its inverse, and reports the second and third unchanged", async () => {
  const f = fixture("allow");
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] } });
  expect(result, "HOST_MODIFY_PARTIAL").toEqual({ ok: false, tool: "brain_google_gmail_modify", error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
    partial: { changed_message_ids: [HALL], unchanged_message_ids: [LOOM, SWINE], unknown_message_ids: [] } });
  expect(valid(result), "HOST_MODIFY_PARTIAL_SCHEMA").toBe(true);
  expect(inverses(f.db).map(row => [row.state, row.inverse]), "HOST_MODIFY_ONLY_EARNED_INVERSE").toEqual([["confirmed",
    { kind: "gmail.modify", changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }], unknown_message_ids: [] }]]);
  expect(f.writes().map(request => request.params.arguments?.messageId)).toEqual([HALL, LOOM]);
  expect(f.mailbox.messages.get(SWINE)!.labelIds, "HOST_MODIFY_THIRD_UNCHANGED").toContain("INBOX");
});

test("host draft update escalates unless brain-kit created the draft and it is unchanged since brain-kit last wrote it", async () => {
  const f = fixture("allow");
  // Created here: a later card-less update is reversible.
  const created = await f.call({ tool: "brain_google_gmail_draft", input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." } });
  expect(created, "HOST_DRAFT_CREATE").toMatchObject({ ok: true, admission: "policy", effect: "reversible", operation: "gmail.draft.save" });
  const id = (created as { result: { draft_id: string; fingerprint: string } }).result.draft_id;
  expect((created as { result: { fingerprint: string } }).result.fingerprint).toBe(await gmailDraftFingerprint(f.mailbox.drafts.get(id)!));
  expect(gmailDraftProvenance(f.db, { sessionId: "ithaca", principalId: "odysseus", brainId: "brain", account: ACCOUNT }, id))
    .toEqual({ createdByBrainKit: true, fingerprint: (created as { result: { fingerprint: string } }).result.fingerprint });
  const updated = await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: id, body: "The ship sails at dawn." } });
  expect(updated, "HOST_DRAFT_OWN_UPDATE_REVERSIBLE").toMatchObject({ ok: true, admission: "policy", effect: "reversible" });
  expect(f.cards).toHaveLength(0);
  // Edited outside brain-kit since: the fingerprint no longer matches, so the update escalates to a card.
  f.mailbox.drafts.get(id)!.plaintextBody = "Penelope changed this.";
  const escalated = await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: id, subject: "Ithaca at dawn" } });
  expect(escalated, "HOST_DRAFT_CHANGED_ESCALATES").toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
  expect(f.cards.map(card => (card.input as { effect: string }).effect)).toEqual(["irreversible"]);
  // A draft brain-kit did not create escalates too, and its update keeps the overwritten draft as the undo snapshot.
  const foreign = f.mailbox.seedDraft();
  expect(await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: foreign, body: "The ship sails." } }), "HOST_DRAFT_FOREIGN_ESCALATES")
    .toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
  const rows = inverses(f.db);
  expect(rows.map(row => [row.state, row.inverse.kind]), "HOST_DRAFT_INVERSES").toEqual([["confirmed", "gmail.draft.delete"], ["confirmed", "gmail.draft.restore"],
    ["confirmed", "gmail.draft.restore"], ["confirmed", "gmail.draft.restore"]]);
  expect(rows[3]!.snapshot, "HOST_DRAFT_UPDATE_SNAPSHOT").not.toBeNull();
  expect(JSON.parse(new TextDecoder().decode(rows[3]!.snapshot!)), "HOST_DRAFT_UPDATE_SNAPSHOT").toEqual({ to: ["penelope@example.com"], cc: [], bcc: [],
    subject: "Ithaca", body: "The ship is ready." });
});

test("host draft update that would clear a field or drop an HTML part or attachments refuses before any card or write", async () => {
  for (const [name, draft, change, error] of [
    ["clear", {}, { body: "" }, { code: "invalid_input", reason: "update_would_clear" }],
    ["html", { htmlBody: "<p>The ship is ready.</p>" }, { body: "The ship sails." }, { code: "draft_not_displayable", reason: "update_draft_has_html" }],
    ["attachments", { attachmentIds: ["map"] }, { body: "The ship sails." }, { code: "draft_not_displayable", reason: "update_draft_has_attachments" }],
  ] as const) {
    const f = fixture();
    const id = f.mailbox.seedDraft(draft);
    expect(await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: id, ...change } }), `HOST_UPDATE_REFUSES ${name}`)
      .toMatchObject({ ok: false, error });
    expect([f.cards.length, f.writes().length], `HOST_UPDATE_REFUSES_BEFORE_CARD ${name}`).toEqual([0, 0]);
  }
});

test("host reply card shows the host-composed fields exactly and the original Google quotes apart, and create_draft gets only the host-composed fields", async () => {
  const f = fixture();
  const result = await f.call({ tool: "brain_google_gmail_draft", input: { action: "reply", message_id: HALL, body: "I am coming home." } });
  expect(result).toMatchObject({ ok: true, admission: "card" });
  expect(f.cards[0]!.input, "HOST_REPLY_CARD").toMatchObject({ operation: "gmail.draft.save", payload: { action: "reply", draft_id: null, thread_id: HALL,
    message: { to: [{ address: "penelope@example.com", display_name: null }], cc: [], subject: "Re: The suitors",
      body_text: "I am coming home.", from: { address: ACCOUNT } },
    quoted_original: { appended_by: "google", message_id: HALL, body_text: "The suitors are still at the hall." } } });
  expect(f.writes().map(request => request.params.arguments), "HOST_REPLY_CREATE_DRAFT_INPUT").toEqual([{ to: ["penelope@example.com"], subject: "Re: The suitors",
    body: "I am coming home.", replyToMessageId: HALL, includeSignature: false }]);
});

// ------------------------------------------------------------------ the turn's card-less budget (reversible_per_turn)

test("host card-less modify under reversible_per_turn charges each message once: two of two change card-less, three of two ask", async () => {
  const two = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const both = await two.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] } });
  expect(both, "HOST_TURN_BUDGET_OWN_CHARGE_EXCLUDED").toEqual({ ok: true, tool: "brain_google_gmail_modify", operation: "gmail.modify", effect: "reversible",
    admission: "policy", result: { message_ids: [HALL, SWINE], add_label_ids: [], remove_label_ids: ["INBOX"] } });
  expect([two.cards.length, two.writes().map(request => request.params.arguments?.messageId)]).toEqual([0, [HALL, SWINE]]);
  const three = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const asked = await three.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] } });
  expect(asked, "HOST_TURN_BUDGET_OVER_ASKS").toMatchObject({ ok: true, admission: "card", result: { message_ids: [HALL, LOOM, SWINE] } });
  expect(three.cards).toHaveLength(1);
});

test("host modify whose messages already hold the change makes no request and charges nothing; a real archive after it stays card-less", async () => {
  const f = fixture("allow", { limits: { reversible_per_turn: 1 } });
  const noop = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], add_label_ids: ["INBOX"] } });
  expect(noop, "HOST_NOOP_MODIFY").toMatchObject({ ok: true, admission: "policy", result: { message_ids: [], add_label_ids: ["INBOX"] } });
  expect(f.writes(), "HOST_NOOP_NO_REQUEST").toEqual([]);
  const archive = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] } });
  expect(archive, "HOST_NOOP_CHARGES_NOTHING").toMatchObject({ ok: true, admission: "policy", result: { message_ids: [SWINE] } });
  expect(f.cards).toHaveLength(0);
  // The budget is now used: one more real change asks.
  expect(await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], remove_label_ids: ["INBOX"] } }), "HOST_BUDGET_USED_ASKS")
    .toMatchObject({ ok: true, admission: "card" });
});

test("host card-less modify re-checks every live guard before each later call: a routing change after the first message stops the rest", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture("allow", { onCall: name => { if (name === "update_message_labels") f!.route("recipient_restricted"); } });
  const result = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] } });
  expect(result, "HOST_LATER_CALL_RECHECKED").toMatchObject({ ok: false, error: { code: "policy_denied", reason: "recipient_restricted" },
    partial: { changed_message_ids: [HALL], unchanged_message_ids: [SWINE], unknown_message_ids: [] } });
  expect(f.writes().map(request => request.params.arguments?.messageId)).toEqual([HALL]);
});

test("host modify that needs no call still passes the live checks at the final boundary: a routing change refuses it", async () => {
  const f = fixture("allow");
  f.route("recipient_restricted");
  expect(await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], add_label_ids: ["INBOX"] } }), "HOST_NOOP_LIVE_CHECK")
    .toMatchObject({ ok: false, error: { code: "policy_denied", reason: "recipient_restricted" } });
  expect([f.writes().length, inverses(f.db).length], "HOST_NOOP_REFUSAL_WITHDRAWS").toEqual([0, 0]);
});

// ------------------------------------------------------------------ drafts: undo and the id Google returned

test("host draft update that sets a field the draft holds empty asks, records no executable inverse, and card and result say undo is unavailable", async () => {
  const f = fixture("allow");
  const created = await f.call({ tool: "brain_google_gmail_draft", input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." } });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  const undo = { reason: "undo_would_clear", fields: ["cc"] };
  const updated = await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: id, cc: ["eurycleia@example.com"] } });
  expect(updated, "HOST_UNDO_UNAVAILABLE_RESULT").toMatchObject({ ok: true, admission: "card", effect: "irreversible", result: { draft_id: id, undo_unavailable: undo } });
  expect(valid(updated as GoogleToolResult), "HOST_UNDO_UNAVAILABLE_SCHEMA").toBe(true);
  expect(f.cards.map(card => card.input), "HOST_UNDO_UNAVAILABLE_CARD").toMatchObject([{ effect: "irreversible", payload: { action: "update", draft_id: id, undo_unavailable: undo } }]);
  const row = inverses(f.db).at(-1)!;
  expect([row.state, row.inverse.kind, row.inverse.undo_unavailable, row.snapshot], "HOST_UNDO_NO_EXECUTABLE_INVERSE").toEqual(["confirmed", "gmail.draft.restore", undo, null]);
});

test("host draft create whose read-back fails is unconfirmed but keeps the draft id Google returned, in the result and as an unverified inverse target", async () => {
  const f = fixture("allow");
  f.mailbox.script("get_draft", { result: { isError: true } });
  const result = await f.call({ tool: "brain_google_gmail_draft", input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." } });
  const id = [...f.mailbox.drafts.keys()][0]!;
  expect(result, "HOST_DRAFT_ID_KEPT").toEqual({ ok: false, tool: "brain_google_gmail_draft", error: { code: "outcome_unknown", reason: "write_unconfirmed",
    message: expect.any(String) }, draft_id: id });
  expect(valid(result), "HOST_DRAFT_ID_KEPT_SCHEMA").toBe(true);
  expect(inverses(f.db).map(row => [row.state, row.inverse]), "HOST_DRAFT_ID_UNVERIFIED_TARGET").toEqual([["unknown",
    { kind: "gmail.draft.delete", created_by_brain_kit: true, result: { id, verified: false } }]]);
  // Known but unverified: a later update of it escalates.
  expect(gmailDraftProvenance(f.db, { sessionId: "ithaca", principalId: "odysseus", brainId: "brain", account: ACCOUNT }, id)).toEqual({ createdByBrainKit: true, fingerprint: null });
});

// ------------------------------------------------------------------ Google's confirmation: the audit names what was sent

test("host confirmation audit records Allow once only when it was sent: a turn that ends before the answer withholds it and says why", async () => {
  let armed = false;
  const f = fixture("ask", { onCall: name => { if (name === "update_message_labels") armed = true; } });
  f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
  // The turn ends after the confirmation was decided and before its answer goes (the continuation's token wait).
  f.beforeToken(() => { if (armed) f.end(); });
  const result = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], remove_label_ids: ["INBOX"] } });
  expect(result, "HOST_CONFIRM_WITHHELD").toMatchObject({ ok: false, error: { reason: "cancelled" } });
  expect(f.writes().map(request => request.params.inputResponses ?? null), "HOST_CONFIRM_NO_ANSWER_SENT").toEqual([null]);
  expect(f.audits.map(audit => audit.confirmations), "HOST_CONFIRM_AUDIT_WITHHELD").toEqual([[{ tool: "update_message_labels",
    choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], answeredBy: "none", choice: null, reason: "cancelled" }]]);
});

test("host confirmation audit records a repeated prompt and an unreadable one, with no Google text", async () => {
  const repeated = fixture("ask");
  repeated.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() }, { result: prompt(["ALLOW_ONCE", "DENY_ONCE"]) });
  expect(await repeated.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], remove_label_ids: ["INBOX"] } }))
    .toMatchObject({ ok: false, error: { code: "outcome_unknown", reason: "confirmation_repeated" } });
  expect(repeated.audits.map(audit => audit.confirmations), "HOST_CONFIRM_AUDIT_REPEATED").toEqual([[
    { tool: "update_message_labels", choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], answeredBy: "card", choice: "ALLOW_ONCE", reason: null },
    { tool: "update_message_labels", choices: ["ALLOW_ONCE", "DENY_ONCE"], answeredBy: "none", choice: null, reason: "confirmation_repeated" }]]);
  const unreadable = fixture("allow");
  unreadable.mailbox.script(`update_message_labels ${HALL}`, { result: { resultType: "input_required", requestState: " loom / 12 ", content: [] } });
  expect(await unreadable.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL], remove_label_ids: ["INBOX"] } }))
    .toMatchObject({ ok: false, error: { code: "approval_denied", reason: "confirmation_unreadable" } });
  expect(unreadable.audits.map(audit => audit.confirmations), "HOST_CONFIRM_AUDIT_UNREADABLE").toEqual([[
    { tool: "update_message_labels", choices: [], answeredBy: "none", choice: null, reason: "confirmation_unreadable" }]]);
  expect(JSON.stringify([...repeated.audits, ...unreadable.audits])).not.toContain("Penelope waits");
});

test("engine confirmation hook never answers Allow once for an edited, declined or card-less call, and records an answer only once it is sent", () => {
  const request = { tool: "update_message_labels" as const, choices: ["ALLOW_ONCE", "DENY_ONCE"] };
  const approved = { answer: "allow", edited: false } as const;
  for (const [name, state, reason] of [
    ["edited", { admission: "card", card: { answer: "allow", edited: true } }, "edited"],
    ["declined", { admission: "card", card: { answer: "deny", edited: false } }, "declined"],
    ["card never shown", { admission: "card", card: null }, "card_less"],
    ["policy", { admission: "policy", card: approved }, "card_less"],
    ["remembered approval", { admission: "remembered_approval", card: approved }, "card_less"],
    ["session allowance", { admission: "session_allowance", card: approved }, "card_less"],
  ] as const satisfies readonly (readonly [string, GmailWriteConfirmationState, string])[]) {
    const audit: Partial<GoogleCallAudit> = {};
    let checks = 0;
    const hooks = googleWriteConfirmations({ state: () => state, current: () => { checks++; return null; }, audit });
    expect(hooks.confirm(request), `ENGINE_CONFIRM_REFUSES ${name}`).toEqual(GMAIL_CONFIRMATION_NOT_SHOWN);
    expect(hooks.answer(), `ENGINE_NO_ANSWER_UNCONFIRMED ${name}`).toMatchObject({ reason: "missing_confirmation" });
    expect([checks, audit.confirmations], `ENGINE_CONFIRM_AUDIT ${name}`).toEqual([0, [{ ...request, answeredBy: "none", choice: null, reason }]]);
  }
  // Control: this call's own approved, unedited card is answered, recorded as sent only once the answer's check passes.
  const audit: Partial<GoogleCallAudit> = {};
  let late: GoogleError | null = null;
  const hooks = googleWriteConfirmations({ state: () => ({ admission: "card", card: approved }), current: () => late, audit });
  expect(hooks.confirm(request), "ENGINE_CONFIRM_APPROVED").toBeNull();
  expect(audit.confirmations![0], "ENGINE_CONFIRM_NOT_YET_SENT").toMatchObject({ answeredBy: "none", choice: null });
  expect(hooks.answer(), "ENGINE_ANSWER_SENT").toBeNull();
  expect(audit.confirmations![0], "ENGINE_ANSWER_RECORDED").toEqual({ ...request, answeredBy: "card", choice: "ALLOW_ONCE", reason: null });
  // A failing last check withholds the answer and keeps why.
  late = { code: "policy_denied", reason: "safety_changed", message: "Safety changed." };
  expect(hooks.confirm(request)).toEqual(late);
  late = null;
  expect(hooks.confirm(request)).toBeNull();
  late = { code: "policy_denied", reason: "cancelled", message: "Cancelled." };
  expect(hooks.answer(), "ENGINE_ANSWER_WITHHELD").toEqual(late);
  expect(audit.confirmations!.slice(1), "ENGINE_WITHHELD_AUDIT").toEqual([{ ...request, answeredBy: "none", choice: null, reason: "safety_changed" },
    { ...request, answeredBy: "none", choice: null, reason: "cancelled" }]);
});

// ------------------------------------------------------------------ the undo snapshot must be one update_draft takes

test("host update of a long reply whose stored quote update_draft cannot take back asks, keeps no snapshot, and card and result say undo is unavailable", async () => {
  const f = fixture("allow");
  const created = await f.call({ tool: "brain_google_gmail_draft", input: { action: "reply", message_id: HALL, body: "o".repeat(GMAIL_LIMITS.draftBodyChars) } });
  expect(created, "HOST_LONG_REPLY_SAVED").toMatchObject({ ok: true, admission: "policy", effect: "reversible" });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  const undo = { reason: "snapshot_not_restorable", fields: ["body"] };
  const updated = await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: id, body: "The ship sails at dawn." } });
  expect(updated, "HOST_SNAPSHOT_UNRESTORABLE_RESULT").toMatchObject({ ok: true, admission: "card", effect: "irreversible", result: { draft_id: id, undo_unavailable: undo } });
  expect(valid(updated as GoogleToolResult), "HOST_SNAPSHOT_UNRESTORABLE_SCHEMA").toBe(true);
  expect(f.cards.map(card => card.input), "HOST_SNAPSHOT_UNRESTORABLE_CARD").toMatchObject([{ effect: "irreversible", payload: { action: "update", draft_id: id, undo_unavailable: undo } }]);
  const row = inverses(f.db).at(-1)!;
  expect([row.state, row.inverse.kind, row.inverse.undo_unavailable, row.snapshot], "HOST_SNAPSHOT_NO_EXECUTABLE_INVERSE").toEqual(["confirmed", "gmail.draft.restore", undo, null]);
});

// ------------------------------------------------------------------ Google's confirmation: an allowed answer that never left

test("host confirmation whose allowed answer never leaves did not run: the turn's abort or a credential failure withdraws the inverse and settles the audit", async () => {
  for (const [name, fail, error] of [
    ["cancelled", (f: ReturnType<typeof fixture>) => f.abort(), { reason: "cancelled" }],
    ["credential", () => { throw new GoogleTokenError("refresh_refused"); }, { code: "unavailable", reason: "refresh_refused" }],
  ] as const) {
    let armed = false;
    const f: ReturnType<typeof fixture> = fixture("ask", { onCall: tool => { if (tool === "create_draft") armed = true; } });
    f.mailbox.script("create_draft", { result: prompt() });
    // The owner approved the card; Google asks to confirm; the answer's token wait ends the call.
    f.beforeToken(() => { if (armed) fail(f); });
    const result = await f.call({ tool: "brain_google_gmail_draft", input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." } });
    expect(result, `HOST_UNSENT_NOT_RUN ${name}`).toMatchObject({ ok: false, error });
    expect((result as { error: GoogleError }).error.code, `HOST_UNSENT_NOT_UNKNOWN ${name}`).not.toBe("outcome_unknown");
    expect(f.writes().map(request => request.params.inputResponses ?? null), `HOST_UNSENT_NO_ANSWER ${name}`).toEqual([null]);
    expect([inverses(f.db), f.mailbox.drafts.size], `HOST_UNSENT_INVERSE_WITHDRAWN ${name}`).toEqual([[], 0]);
    expect(f.audits.map(audit => audit.confirmations), `HOST_UNSENT_AUDIT_SETTLED ${name}`).toEqual([[{ tool: "create_draft",
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], answeredBy: "none", choice: null, reason: error.reason }]]);
  }
});

test("host modify whose allowed answer never leaves keeps what changed, reports that message unchanged, and settles the audit", async () => {
  let armed = false;
  const f: ReturnType<typeof fixture> = fixture("ask", { onCall: tool => { if (tool === "update_message_labels" && f.writes().length === 2) armed = true; } });
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: prompt() });
  f.beforeToken(() => { if (armed) f.abort(); });
  const result = await f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, SWINE, BOW], remove_label_ids: ["INBOX"] } });
  expect(result, "HOST_MODIFY_UNSENT_UNCHANGED").toMatchObject({ ok: false, error: { reason: "cancelled" },
    partial: { changed_message_ids: [HALL], unchanged_message_ids: [SWINE, BOW], unknown_message_ids: [] } });
  expect((result as { error: GoogleError }).error.code, "HOST_MODIFY_UNSENT_NOT_UNKNOWN").not.toBe("outcome_unknown");
  expect(valid(result), "HOST_MODIFY_UNSENT_SCHEMA").toBe(true);
  expect(f.writes().map(request => [request.params.arguments?.messageId, request.params.inputResponses ?? null])).toEqual([[HALL, null], [SWINE, null]]);
  expect(inverses(f.db).map(row => [row.state, row.inverse]), "HOST_MODIFY_UNSENT_EARNED_ONLY").toEqual([["confirmed",
    { kind: "gmail.modify", changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }], unknown_message_ids: [] }]]);
  expect(f.audits.map(audit => audit.confirmations), "HOST_MODIFY_UNSENT_AUDIT").toEqual([[{ tool: "update_message_labels",
    choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"], answeredBy: "none", choice: null, reason: "cancelled" }]]);
  // Control: a failed call that may have run (a tool error after it was sent) leaves its message unknown, and the whole answer is unknown.
  const ran = fixture("allow");
  ran.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  expect(await ran.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, SWINE, BOW], remove_label_ids: ["INBOX"] } }), "HOST_MODIFY_MAY_HAVE_RUN_UNKNOWN")
    .toMatchObject({ ok: false, error: { code: "outcome_unknown", reason: "tool_error" },
      partial: { changed_message_ids: [HALL], unchanged_message_ids: [BOW], unknown_message_ids: [SWINE] } });
});

// ------------------------------------------------------------------ bounds and concurrency

test("the confirmation audit keeps at most 26 entries, and the governance schema takes 26 and refuses 27", () => {
  const request = { tool: "update_message_labels" as const, choices: ["ALLOW_ONCE", "DENY_ONCE"] };
  const audit: Partial<GoogleCallAudit> = {};
  const hooks = googleWriteConfirmations({ state: () => ({ admission: "card", card: { answer: "allow", edited: false } }), current: () => null, audit });
  for (let i = 0; i < 27; i++) {
    expect(hooks.confirm(request)).toBeNull();
    // The bound limits the record, never the answer.
    expect(hooks.answer(), `ENGINE_ANSWER_PAST_BOUND ${i + 1}`).toBeNull();
  }
  expect(audit.confirmations, "ENGINE_CONFIRMATIONS_BOUNDED").toHaveLength(26);
  const spec = GOVERNANCE_EVENT_SCHEMAS.google_call.payload;
  const base = { tool: "brain_google_gmail_modify", operation: "gmail.modify", view: null, outcome: "returned", code: null, reason: null } as const;
  expect(spec.safeParse({ ...base, confirmations: audit.confirmations }).success, "SCHEMA_CONFIRMATIONS_26_ACCEPTED").toBe(true);
  expect(spec.safeParse({ ...base, confirmations: [...audit.confirmations!, audit.confirmations![0]] }).success, "SCHEMA_CONFIRMATIONS_27_REFUSED").toBe(false);
});

test("host concurrent card-less modifies in one turn share reversible_per_turn: one of two-message pairs runs card-less under a budget of two, the other asks", async () => {
  const f = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const [first, second] = await Promise.all([
    f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] } }),
    f.call({ tool: "brain_google_gmail_modify", input: { message_ids: [LOOM, BOW], remove_label_ids: ["INBOX"] } }),
  ]);
  expect([first, second].map(result => (result as { ok: boolean; admission?: string }).ok && (result as { admission: string }).admission).sort(), "HOST_CONCURRENT_BUDGET_SHARED")
    .toEqual(["card", "policy"]);
  expect(f.cards, "HOST_CONCURRENT_ONE_CARD").toHaveLength(1);
  expect(f.writes().map(request => request.params.arguments?.messageId).sort(), "HOST_CONCURRENT_EACH_MESSAGE_ONCE").toEqual([HALL, LOOM, SWINE, BOW].sort());
});

// ------------------------------------------------------------------ #4214: send and trash

/** The test's own canonical form of a sent input: keys sorted at every level, written here rather than taken from production. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
type SendCardInput = { operation: string; effect: string; payload: { draft_id: string; thread_id: string | null; include_signature: false;
  message: { digest: string; to: { address: string }[]; cc: { address: string }[]; bcc: { address: string }[]; subject: string | null; body_text: string; reply_to: unknown[] } } };
const SEND_FIELDS = { toRecipients: ["penelope@example.com"], ccRecipients: ["telemachus@example.com"], bccRecipients: [], subject: "Re: The suitors",
  plaintextBody: "Keep the suitors at the hall.\r\nO." };
const sendCall = (draftId: string): GoogleToolCall => ({ tool: "brain_google_gmail_send", input: { draft_id: draftId } });

test("host send: one card with exactly the send_message fields, one send, the digest recorded, and the draft left in place never sent again unchanged", async () => {
  const f = fixture("allow");
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  const result = await f.call(sendCall(draftId));
  expect(result, "HOST_SEND_ONE_CARD").toMatchObject({ ok: true, tool: "brain_google_gmail_send", operation: "gmail.draft.send", effect: "irreversible", admission: "card",
    result: { draft_id: draftId, thread_id: HALL } });
  expect(valid(result)).toBe(true);
  expect(f.cards, "HOST_SEND_CARD").toHaveLength(1);
  const card = f.cards[0]!.input as SendCardInput;
  const expected = { to: ["penelope@example.com"], cc: ["telemachus@example.com"], subject: "Re: The suitors", body: "Keep the suitors at the hall.\nO.",
    replyThreadId: HALL, includeSignature: false };
  expect(f.mailbox.sent, "HOST_SEND_EXACT").toEqual([expected]);
  expect(card.payload, "HOST_SEND_CARD_SHOWS_INPUT").toMatchObject({ draft_id: draftId, thread_id: HALL, include_signature: false,
    message: { to: [{ address: "penelope@example.com" }], cc: [{ address: "telemachus@example.com" }], bcc: [], reply_to: [], subject: "Re: The suitors",
      body_text: "Keep the suitors at the hall.\nO." } });
  expect(card.payload.message.digest, "HOST_SEND_DIGEST_EQUALS_SHOWN").toBe(sha256(sortedJson(f.writes()[0]!.params.arguments)));
  expect(f.ledger.sentDigest(ACCOUNT, card.payload.message.digest), "HOST_SEND_DIGEST_RECORDED").toBe("sent");
  expect([f.mailbox.drafts.has(draftId), f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()], "HOST_SEND_DRAFT_STAYS_LOCK_RELEASED").toEqual([true, { n: 0 }]);
  expect(f.audits.at(-1)?.reason ?? null, "HOST_SEND_NO_CLEANUP_AUDIT").toBeNull();
  // The draft left in place, sent again unchanged: refused before any card, nothing sent.
  const again = await f.call(sendCall(draftId));
  expect(again, "HOST_SEND_SECOND_REFUSED").toEqual({ ok: false, tool: "brain_google_gmail_send", error: expect.objectContaining({ code: "already_sent", reason: "digest_recorded" }) });
  // The same fields from another draft are the same input.
  expect(await f.call(sendCall(f.mailbox.seedDraft(SEND_FIELDS))), "HOST_SEND_SAME_FIELDS_OTHER_DRAFT").toMatchObject({ ok: false, error: { code: "already_sent" } });
  expect([f.cards.length, f.mailbox.sent.length], "HOST_SEND_SECOND_NO_CARD_NO_SEND").toEqual([1, 1]);
  // An edited draft is new input: one more card, one more send.
  f.mailbox.drafts.get(draftId)!.plaintextBody = "Keep the suitors at the hall until dusk.";
  expect(await f.call(sendCall(draftId)), "HOST_SEND_EDITED_DRAFT_SENDS").toMatchObject({ ok: true, admission: "card" });
  expect([f.cards.length, f.mailbox.sent.length]).toEqual([2, 2]);
});

test("host send whose outcome is unknown keeps its digest pending: it is never sent again, and the answer says it may have gone", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  f.mailbox.script("send_message", { status: 503 });
  const result = await f.call(sendCall(draftId));
  expect(result, "HOST_SEND_UNKNOWN").toEqual({ ok: false, tool: "brain_google_gmail_send", error: { code: "outcome_unknown", reason: "transient_http", message: SEND_MAY_HAVE_GONE } });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(f.ledger.sentDigest(ACCOUNT, digest), "HOST_SEND_UNKNOWN_PENDING").toBe("pending");
  expect(await f.call(sendCall(draftId)), "HOST_SEND_PENDING_REFUSED").toMatchObject({ ok: false, error: { code: "outcome_unknown", reason: "digest_pending" } });
  expect([f.cards.length, f.writes().length], "HOST_SEND_PENDING_NO_CARD_NO_SEND").toEqual([1, 1]);
});

test("host send that Google ran nothing for releases its reservation, so the same input can be approved again", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  // Google asks to confirm without offering Allow once: the host declines, and Google runs nothing.
  f.mailbox.script("send_message", { result: prompt(["DENY_ONCE"]) });
  expect(await f.call(sendCall(draftId)), "HOST_SEND_NOT_RUN").toMatchObject({ ok: false, error: { code: "approval_denied", reason: "confirmation_not_shown" } });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(f.ledger.sentDigest(ACCOUNT, digest), "HOST_SEND_NOT_RUN_RELEASED").toBeNull();
  expect(f.mailbox.sent).toHaveLength(0);
  expect(await f.call(sendCall(draftId)), "HOST_SEND_AFTER_RELEASE").toMatchObject({ ok: true, admission: "card" });
  expect([f.cards.length, f.mailbox.sent.length]).toEqual([2, 1]);
});

test("host send refuses before any card: another sender, an HTML part, a recipient off the list, no digest ledger", async () => {
  type Seed = NonNullable<Parameters<ReturnType<typeof ithacaMailbox>["seedDraft"]>[0]>;
  const cases: [string, Seed, Pick<GoogleError, "code" | "reason">, boolean][] = [
    ["another sender", { sender: "telemachus@example.com" }, { code: "draft_not_displayable", reason: "send_from_not_account" }, false],
    ["HTML", { htmlBody: "<p>Keep the suitors</p>" }, { code: "draft_not_displayable", reason: "send_draft_has_html" }, false],
    ["a Bcc off the list", { bccRecipients: ["suitor@ithaca.example"] }, { code: "policy_denied", reason: "recipient_not_allowed" }, false],
    ["no digest ledger", {}, { code: "unavailable", reason: "digest_store_unavailable" }, true],
  ];
  for (const [name, over, error, noLedger] of cases) {
    const f = fixture("ask", { noLedger });
    const result = await f.call(sendCall(f.mailbox.seedDraft({ ...SEND_FIELDS, ...over })));
    expect(result, `HOST_SEND_REFUSED_BEFORE_CARD ${name}`).toMatchObject({ ok: false, error });
    expect([f.cards.length, f.writes().length, f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()], `HOST_SEND_NO_CARD_NO_SEND ${name}`).toEqual([0, 0, { n: 0 }]);
  }
});

test("host send's edited approval is refused, and nothing is sent or reserved", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  f.answer(async card => {
    const input = card.input as SendCardInput;
    return { behavior: "allow", updatedInput: { ...input, payload: { ...input.payload, message: { ...input.payload.message, body_text: "Send the suitors home." } } } };
  });
  expect(await f.call(sendCall(draftId)), "HOST_SEND_EDITED_REFUSED").toMatchObject({ ok: false, error: { code: "approval_declined", reason: "edited" } });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect([f.mailbox.sent.length, f.ledger.sentDigest(ACCOUNT, digest)], "HOST_SEND_EDITED_NOTHING_SENT").toEqual([0, null]);
});

test("host send whose draft changes while its card is open refuses after the card: nothing sent, nothing reserved", async () => {
  const cases: [string, (draft: McpDraft) => void, Pick<GoogleError, "code" | "reason">][] = [
    ["the body", draft => { draft.plaintextBody = "Send the suitors home."; }, { code: "policy_denied", reason: "prepared_changed" }],
    ["a recipient", draft => { draft.ccRecipients = ["medon@example.com"]; }, { code: "policy_denied", reason: "prepared_changed" }],
    ["a whitespace-only HTML part", draft => { draft.htmlBody = " \n\t "; }, { code: "draft_not_displayable", reason: "send_draft_has_html" }],
  ];
  for (const [name, change, error] of cases) {
    const f = fixture();
    // Every reservation, of any digest: the approved one or the changed draft's.
    const reserved: string[] = [];
    const reserve = f.ledger.reserveSentDigest.bind(f.ledger);
    f.ledger.reserveSentDigest = (account, digest, at) => { reserved.push(digest); return reserve(account, digest, at); };
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.answer(async () => { change(f.mailbox.drafts.get(draftId)!); return { behavior: "allow" }; });
    expect(await f.call(sendCall(draftId)), `HOST_SEND_CHANGED_REFUSED ${name}`).toMatchObject({ ok: false, error });
    const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
    expect([f.cards.length, f.writes().length, f.ledger.sentDigest(ACCOUNT, digest), reserved], `HOST_SEND_CHANGED_NOTHING_SENT ${name}`).toEqual([1, 0, null, []]);
  }
});

test("host send lock: a draft save while the send card is open refuses, and a save card answered after a send locked the draft refuses", async () => {
  const f = fixture("allow");
  // A draft brain-kit created: under allow its update runs card-less, so only the send lock can stop it.
  const created = await f.call({ tool: "brain_google_gmail_draft", input: { action: "create", to: ["penelope@example.com"], subject: "The suitors", body: "Keep the suitors at the hall." } });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  const shown = Promise.withResolvers<void>(), release = Promise.withResolvers<PermissionDecision>();
  f.answer(async () => { shown.resolve(); return release.promise; });
  const sending = f.call(sendCall(draftId));
  await shown.promise;
  // The model saves the draft while its send card is open: refused, and the draft is untouched.
  const save = await f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: draftId, body: "Send the suitors home." } });
  expect(save, "HOST_SAVE_WHILE_SEND_CARD_OPEN").toMatchObject({ ok: false, error: { code: "draft_locked", reason: "draft_locked" } });
  release.resolve({ behavior: "allow" });
  expect(await sending, "HOST_SEND_AFTER_REFUSED_SAVE").toMatchObject({ ok: true });
  expect(f.mailbox.sent.map(input => input.body), "HOST_SEND_SENT_WHAT_IT_SHOWED").toEqual(["Keep the suitors at the hall."]);
  // The other order: a save card is open, a send card locks the draft, then the save is allowed: refused.
  const other = f.mailbox.seedDraft({ ...SEND_FIELDS, plaintextBody: "The bow is strung." });
  const saveShown = Promise.withResolvers<void>(), saveAnswer = Promise.withResolvers<PermissionDecision>();
  const sendShown = Promise.withResolvers<void>(), sendAnswer = Promise.withResolvers<PermissionDecision>();
  f.answer(async card => {
    if ((card.input as { operation: string }).operation === "gmail.draft.save") { saveShown.resolve(); return saveAnswer.promise; }
    sendShown.resolve(); return sendAnswer.promise;
  });
  // A draft brain-kit did not create: its update escalates to a card.
  const saving = f.call({ tool: "brain_google_gmail_draft", input: { action: "update", draft_id: other, body: "The bow is strung at dawn." } });
  await saveShown.promise;
  const sendingOther = f.call(sendCall(other));
  await sendShown.promise;
  saveAnswer.resolve({ behavior: "allow" });
  expect(await saving, "HOST_SAVE_CARD_AFTER_SEND_LOCK").toMatchObject({ ok: false, error: { code: "draft_locked" } });
  sendAnswer.resolve({ behavior: "allow" });
  expect(await sendingOther).toMatchObject({ ok: true });
  expect(f.mailbox.sent.at(-1)?.body, "HOST_SEND_RACE_SENT_UNCHANGED").toBe("The bow is strung.");
});

test("host trash: always a card, one trash_message call per message, and no inverse recorded", async () => {
  // Reversible writes run card-less here; a trash still asks.
  const f = fixture("allow");
  const result = await f.call({ tool: "brain_google_gmail_trash", input: { message_ids: [HALL, SWINE] } });
  expect(result, "HOST_TRASH_RESULT").toEqual({ ok: true, tool: "brain_google_gmail_trash", operation: "gmail.trash", effect: "irreversible", admission: "card",
    result: { message_ids: [HALL, SWINE] } });
  expect(f.cards.map(card => card.input), "HOST_TRASH_CARD_REQUIRED").toEqual([expect.objectContaining({ operation: "gmail.trash", effect: "irreversible",
    offers: { allow_always: false, allow_for_session: false }, payload: { message_ids: [HALL, SWINE] } })]);
  expect(f.writes().map(request => [request.params.name, request.params.arguments]), "HOST_TRASH_ONE_CALL_PER_MESSAGE")
    .toEqual([["trash_message", { messageId: HALL }], ["trash_message", { messageId: SWINE }]]);
  expect(inverses(f.db), "HOST_TRASH_NO_INVERSE").toEqual([]);
  expect(f.db.query("SELECT payload FROM governance_events WHERE kind='outward_action'").all().map(row => JSON.parse((row as { payload: string }).payload)),
    "HOST_TRASH_OUTWARD_RECORD").toEqual([expect.objectContaining({ action: "google_write", decision: "approved", google: expect.objectContaining({ operation: "gmail.trash" }) })]);
});

test("host trash whose second call may have run stops there and reports what it moved, what it did not, and what it may have", async () => {
  const f = fixture();
  f.mailbox.script(`trash_message ${SWINE}`, { status: 503 });
  const result = await f.call({ tool: "brain_google_gmail_trash", input: { message_ids: [HALL, SWINE, BOW] } });
  expect(result, "HOST_TRASH_PARTIAL").toEqual({ ok: false, tool: "brain_google_gmail_trash", error: expect.objectContaining({ code: "outcome_unknown" }),
    partial: { changed_message_ids: [HALL], unchanged_message_ids: [BOW], unknown_message_ids: [SWINE] } });
  expect(valid(result), "HOST_TRASH_PARTIAL_SCHEMA").toBe(true);
  expect(f.writes().map(request => request.params.arguments?.messageId)).toEqual([HALL, SWINE]);
  expect(inverses(f.db)).toEqual([]);
});
