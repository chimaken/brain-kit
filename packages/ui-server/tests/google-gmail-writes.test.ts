/**
 * The host's reversible Gmail writes (#4213) through the write engine with
 * the production MCP factories (`createGmailWriteFactories`), against the
 * fake MCP server and a hand-written Odysseus mailbox: a modify that stops at
 * a failed call, the draft update's provenance and snapshot, and the update
 * refusals `update_draft`'s merge semantics force, before any card.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { gmailDraftFingerprint } from "@schlessera/brain-common/internal/google-mcp";
import { GOOGLE_RESULT_SCHEMAS, type GoogleToolCall, type GoogleToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGmailWriteFactories, gmailDraftProvenance } from "../src/google/gmail-writes.js";
import { GOOGLE_SAFETY, googlePolicy } from "./helpers/google-write-fixture.js";
import { fakeMcp } from "../../common/tests/support/google-mcp.js";
import { ACCOUNT, HALL, LOOM, SWINE, ithacaMailbox } from "../../common/tests/support/google-mcp-mailbox.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture(mode: "ask" | "allow" = "ask") {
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
  const fake = fakeMcp({ respond: mailbox.respond });
  cleanup.push(() => { void fake.stop(); });
  const state = createGoogleStateWrites(db), policy = googlePolicy(mode);
  const cards: PermissionRequest[] = [];
  let answer: (card: PermissionRequest) => Promise<PermissionDecision> = async () => ({ behavior: "allow" });
  const controller = new AbortController();
  const turn: GoogleToolsTurn = { turnId: "turn-ithaca", principalId: "odysseus", sessionId: () => "ithaca", posture: "interactive",
    policy: () => policy, routing: async () => null, tainted: () => false, signal: controller.signal, isCurrent: () => true,
    write: { signal: controller.signal, toolName: name => name, isCurrent: () => true, safety: () => ({ ...GOOGLE_SAFETY, policyHash: JSON.stringify(policy) }),
      routingNow: () => "allowed", record: (...args) => state.commitGoogleDecision(...args), requestPermission: async card => { cards.push(card); return answer(card); } } };
  const host = createGoogleToolsHost({ fetch: fake.fetch, principal: () => "owner", untrusted: async () => {},
    credential: { status: async () => ({ state: "available", reason: null, detail: null, home: { path: home, check: "ok" }, token: { present: true, opens: true },
      account: { email: ACCOUNT, subject: null }, scopes: [], connectedAt: "2026-07-12T09:00:00Z", revoked: false }) as never,
      accessToken: async () => "loom", onInvalidToken: async () => true },
    writes: { brainId: "brain", hostEpoch: "ithaca-epoch", ledger: () => ledger, allowances: createGoogleAllowances(db), state, ready: () => true,
      resolveAccount: async () => ({ ok: true, value: ACCOUNT }), currentPolicyHash: () => JSON.stringify(policy), currentPolicy: () => policy,
      isDraftLocked: (account, draft, epoch, at) => isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: createGmailWriteFactories({ db, brainId: "brain" }) } });
  cleanup.unshift(() => host.close?.());
  const writes = () => fake.requests.filter(request => ["update_message_labels", "create_draft", "update_draft"].includes(request.params.name ?? ""));
  return { db, fake, mailbox, host, cards, writes, answer: (next: typeof answer) => { answer = next; },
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

test("host reply card shows the host-composed recipients and body with the quoted original, and create_draft gets only the host-composed fields", async () => {
  const f = fixture();
  const result = await f.call({ tool: "brain_google_gmail_draft", input: { action: "reply", message_id: HALL, body: "I am coming home." } });
  expect(result).toMatchObject({ ok: true, admission: "card" });
  expect(f.cards[0]!.input, "HOST_REPLY_CARD").toMatchObject({ operation: "gmail.draft.save", payload: { action: "reply", draft_id: null, thread_id: HALL,
    message: { to: [{ address: "penelope@example.com", display_name: null }], cc: [], subject: "Re: The suitors",
      body_text: "I am coming home.\n\n> The suitors are still at the hall.", from: { address: ACCOUNT } } } });
  expect(f.writes().map(request => request.params.arguments), "HOST_REPLY_CREATE_DRAFT_INPUT").toEqual([{ to: ["penelope@example.com"], subject: "Re: The suitors",
    body: "I am coming home.", replyToMessageId: HALL, includeSignature: false }]);
});
