/**
 * The owner's undo of a reversible Gmail write (#4217), through the host's
 * tools (`createGoogleToolsHost` with its inverse reader) and the production
 * Gmail write factories, against the fake MCP server and the Odysseus
 * mailbox: undo of an archive, a label change and a draft update; each
 * precondition failure refusing, saying what changed, with no write; a draft
 * create's undo refusing; a used inverse never running twice, concurrent
 * requests included; expired and unknown inverses refusing, the unknown ones
 * listed with what may have changed; the credential, account, owner and
 * policy guards; an undo whose request may have run stored unknown; and an
 * undo whose authority ends while a request waits for its token sending
 * nothing more, its audit keeping only the answers that were sent.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import type {
  GoogleError,
  GooglePolicy,
  GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { Hono } from "hono";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import {
  createGoogleToolsHost,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { createGmailWriteFactories } from "../src/google/gmail-writes.js";
import { createGoogleInverseReader } from "../src/google/undo.js";
import { createGoogleUndoRoutes } from "../src/routes/google-undo.js";
import type { AppEnv } from "../src/app-env.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { GOVERNANCE_EVENT_SCHEMAS } from "../src/governance/events.js";
import { GOOGLE_SAFETY, googlePolicy } from "./helpers/google-write-fixture.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import {
  ACCOUNT,
  BOW,
  HALL,
  LOOM,
  SWINE,
  ithacaMailbox,
} from "../../common/tests/support/google-mcp-mailbox.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const WRITE_TOOLS = [
  "update_message_labels",
  "create_draft",
  "update_draft",
  "send_message",
  "trash_message",
];

type State = ReturnType<typeof createGoogleStateWrites>;
function fixture(
  mode: "ask" | "allow" = "allow",
  shape: (policy: GooglePolicy) => GooglePolicy = (policy) => policy,
  onCall?: (name: string) => void,
  wrapState: (state: State) => State = (state) => state,
) {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(principal.id);
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-undo-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => ledger.close());
  const home = join(root, "google");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".generation.tmp"), "11111111111111111111111111111111\n", {
    mode: 0o600,
  });
  renameSync(join(home, ".generation.tmp"), join(home, GOOGLE_GENERATION_FILE));
  const mailbox = ithacaMailbox();
  const fake = fakeMcp({
    respond: (name, args) => mailbox.respond(name, args),
    onCall: (name) => onCall?.(name),
  });
  cleanup.push(() => {
    void fake.stop();
  });
  const policy: GooglePolicy = shape(googlePolicy(mode));
  const state = wrapState(createGoogleStateWrites(db));
  const controller = new AbortController();
  const cards: unknown[] = [];
  let answer: () => PermissionDecision = () => ({ behavior: "allow" });
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive",
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
    signal: controller.signal,
    isCurrent: () => true,
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: () => true,
      safety: () => ({ ...GOOGLE_SAFETY, policyHash: JSON.stringify(policy) }),
      routingNow: () => "allowed",
      record: (...args) => state.commitGoogleDecision(...args),
      requestPermission: async (card) => {
        cards.push(card);
        return answer();
      },
    },
  };
  const status: GoogleAvailabilityStatus = {
    state: "available",
    reason: null,
    detail: null,
    home: { path: home, check: "ok" },
    token: { present: true, opens: true },
    account: { email: ACCOUNT, subject: null },
    scopes: [],
    connectedAt: "2026-07-12T09:00:00Z",
    revoked: false,
  } as never;
  // The host's current policy, the owner and write readiness as the host knows them now; a test may change any.
  let livePolicy = policy,
    owner: GooglePrincipalKind = "owner",
    ready = true;
  // Runs once, as the credential issues the next token: after every other wait of that request, before it leaves. A throw fails the token.
  let onToken: (() => void) | null = null;
  let resolveAccount: () => Promise<
    { ok: true; value: string } | { ok: false; error: GoogleError }
  > = async () => ({ ok: true, value: ACCOUNT });
  // How often the credential was asked for the write identity.
  let resolved = 0;
  const audits: GoogleCallAudit[] = [];
  const host = createGoogleToolsHost({
    fetch: fake.fetch,
    principal: () => owner,
    untrusted: async () => {},
    audit: (_scope, event) => {
      audits.push(event);
    },
    training: TRAINING_CONFIRMED,
    credential: {
      status: async () => structuredClone(status),
      accessToken: async (_signal, _account, issued) => {
        const hook = onToken;
        onToken = null;
        hook?.();
        issued?.({ account: structuredClone(status.account!), connectedAt: status.connectedAt });
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    inverses: createGoogleInverseReader(db),
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: () => ready,
      resolveAccount: () => {
        resolved++;
        return resolveAccount();
      },
      currentPolicyHash: () => JSON.stringify(livePolicy),
      currentPolicy: () => livePolicy,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: createGmailWriteFactories({ db, brainId: "brain", ledger: () => ledger }),
    },
  });
  cleanup.unshift(() => host.close?.());
  const writes = () =>
    fake.requests.filter((request) => WRITE_TOOLS.includes(request.params.name ?? ""));
  const undo = host.undo!;
  return {
    db,
    fake,
    mailbox,
    host,
    state,
    audits,
    cards,
    writes,
    undo,
    call: (call: GoogleToolCall) => host.call(turn, call),
    run: (inverseId: string) => undo.run("odysseus", "ithaca", inverseId),
    list: () => undo.list("ithaca"),
    answer: (next: () => PermissionDecision) => {
      answer = next;
    },
    livePolicy: (next: GooglePolicy) => {
      livePolicy = next;
    },
    owner: (next: GooglePrincipalKind) => {
      owner = next;
    },
    ready: (next: boolean) => {
      ready = next;
    },
    onToken: (next: () => void) => {
      onToken = next;
    },
    resolve: (next: typeof resolveAccount) => {
      resolveAccount = next;
    },
    resolved: () => resolved,
  };
}
type Fixture = ReturnType<typeof fixture>;

const inverses = (db: Database) =>
  (
    db
      .query(
        "SELECT inverse_id,state,inverse_json,snapshot FROM google_inverses ORDER BY decision_event_id",
      )
      .all() as {
      inverse_id: string;
      state: string;
      inverse_json: string;
      snapshot: Uint8Array | null;
    }[]
  ).map((row) => ({ ...row, inverse: JSON.parse(row.inverse_json) }));
/** The id of the newest recorded inverse. */
const latest = (db: Database) => inverses(db).at(-1)!.inverse_id;
/** Every inverse outlives its seven days, as when the host stays down for longer. */
function age(db: Database) {
  const day = 86_400_000,
    now = Date.now();
  db.query("UPDATE google_inverses SET created_at=?, expires_at=?").run(now - 8 * day, now - day);
}
async function archive(f: Fixture, ids: string[]) {
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: ids, remove_label_ids: ["INBOX"] },
    }),
    "UNDO_SETUP_ARCHIVE",
  ).toMatchObject({ ok: true });
  return latest(f.db);
}
/** A draft brain-kit created, then updated: its update's inverse. */
async function updatedDraft(f: Fixture) {
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: draftId, body: "The ship sails at dawn." },
    }),
    "UNDO_SETUP_DRAFT_UPDATE",
  ).toMatchObject({ ok: true, effect: "reversible" });
  return { draftId, inverseId: latest(f.db), createInverse: inverses(f.db)[0]!.inverse_id };
}

test("undo of an archive restores INBOX on exactly the changed messages, once, and records it used, without its snapshot", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  expect(
    f.list().inverses.map((item) => [item.inverseId, item.undo]),
    "UNDO_LIVE_OFFERED",
  ).toEqual([[id, { available: true, reason: null }]]);
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_ARCHIVE_RESTORED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
  });
  expect(
    f
      .writes()
      .slice(before)
      .map((request) => [
        request.params.arguments?.messageId,
        request.params.arguments?.addLabelIds,
        request.params.arguments?.removeLabelIds,
      ]),
    "UNDO_ARCHIVE_OPPOSITE_DELTA",
  ).toEqual([
    [HALL, ["INBOX"], undefined],
    [LOOM, ["INBOX"], undefined],
  ]);
  expect(f.mailbox.messages.get(HALL)!.labelIds, "UNDO_ARCHIVE_INBOX_BACK").toEqual([
    "UNREAD",
    "INBOX",
  ]);
  const row = inverses(f.db)[0]!;
  expect(
    [row.state, row.snapshot, row.inverse.undo.outcome, row.inverse.undo.restored],
    "UNDO_RECORDED_USED",
  ).toEqual(["undone", null, "done", [HALL, LOOM]]);
  expect(f.list().inverses[0]!.undo, "UNDO_USED_NOT_OFFERED").toEqual({
    available: false,
    reason: "undone",
  });
  // A used inverse never runs again.
  const after = f.fake.requests.length;
  expect(await f.run(id), "UNDO_USED_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "undone" },
  });
  expect(f.fake.requests.length, "UNDO_USED_SENDS_NOTHING").toBe(after);
  // Each undo is an audited Google call of its own, naming the call it undoes.
  const undone = (f.db.query("SELECT call_id FROM google_inverses").get() as { call_id: string })
    .call_id;
  const undos = f.audits.filter((audit) => audit.tool === "gmail_undo");
  expect(
    undos.map((audit) => [
      audit.outcome,
      audit.reason,
      audit.operation,
      audit.effect,
      audit.target,
    ]),
    "UNDO_AUDITED",
  ).toEqual([
    ["returned", null, "gmail.modify", "reversible", undone],
    ["refused", "undone", "gmail.modify", "reversible", undone],
  ]);
  expect(new Set(undos.map((audit) => audit.callId)).size, "UNDO_AUDIT_OWN_CALL_IDS").toBe(2);
  for (const audit of undos)
    expect(
      GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
      "UNDO_AUDIT_SCHEMA",
    ).toBe(true);
});

test("undo of a label change adds back what it removed and removes what it added", async () => {
  const f = fixture();
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [SWINE], add_label_ids: ["Label_13"], remove_label_ids: ["STARRED"] },
    }),
  ).toMatchObject({ ok: true });
  expect(f.mailbox.messages.get(SWINE)!.labelIds).toEqual(["INBOX", "Label_13"]);
  expect(await f.run(latest(f.db)), "UNDO_LABEL_RESTORED").toMatchObject({
    ok: true,
    restored: [SWINE],
  });
  expect([...f.mailbox.messages.get(SWINE)!.labelIds!].sort(), "UNDO_LABEL_STATE").toEqual([
    "INBOX",
    "STARRED",
  ]);
});

test("undo of a draft update restores the snapshot and reads it back; an escalated update of the owner's own draft restores too", async () => {
  const f = fixture();
  const { draftId, inverseId } = await updatedDraft(f);
  expect(await f.run(inverseId), "UNDO_DRAFT_RESTORED").toEqual({
    ok: true,
    inverseId,
    operation: "gmail.draft.save",
    restored: [draftId],
  });
  const restore = f.writes().at(-1)!;
  expect([restore.params.name, restore.params.arguments], "UNDO_DRAFT_SENDS_SNAPSHOT").toEqual([
    "update_draft",
    { draftId, to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." },
  ]);
  expect(f.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_DRAFT_TEXT_BACK").toBe(
    "The ship is ready.",
  );
  expect(inverses(f.db).at(-1)!.snapshot, "UNDO_DRAFT_SNAPSHOT_DROPPED").toBeNull();
  // The owner's own draft, overwritten on a card: its undo puts the owner's text back.
  const foreign = f.mailbox.seedDraft({ plaintextBody: "Penelope's own words." });
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: foreign, body: "The ship sails." },
    }),
  ).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
  expect(await f.run(latest(f.db)), "UNDO_ESCALATED_DRAFT_RESTORED").toMatchObject({
    ok: true,
    restored: [foreign],
  });
  expect(f.mailbox.drafts.get(foreign)!.plaintextBody).toBe("Penelope's own words.");
});

test("a modify's undo whose precondition fails refuses, says what changed, writes nothing and stays offered", async () => {
  for (const [name, setup, reason, says] of [
    [
      "back in the inbox",
      (f: Fixture) => {
        f.mailbox.messages.get(HALL)!.labelIds!.push("INBOX");
      },
      "precondition_failed",
      `message ${HALL} is in the Inbox again`,
    ],
    [
      "trashed",
      (f: Fixture) => {
        f.mailbox.messages.get(LOOM)!.labelIds!.push("TRASH");
      },
      "precondition_failed",
      `message ${LOOM} is in Trash`,
    ],
    [
      "all restored by hand",
      (f: Fixture) => {
        for (const id of [HALL, LOOM]) f.mailbox.messages.get(id)!.labelIds!.push("INBOX");
      },
      "already_restored",
      "already hold",
    ],
    // The fake answers a miss as Google's tool error, which is not proof of a miss: it says it could not read it.
    [
      "gone",
      (f: Fixture) => {
        f.mailbox.messages.delete(LOOM);
      },
      "undo_target_unreadable",
      `Message ${LOOM} could not be read in Gmail`,
    ],
    // The owner's Undo approves a target's read only with Allow once: one Google offers without it is declined.
    [
      "read not approved",
      (f: Fixture) => {
        f.mailbox.script(`get_message ${HALL}`, {
          result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]),
        });
      },
      "undo_read_not_approved",
      "that read was not approved",
    ],
  ] as const) {
    const f = fixture();
    const id = await archive(f, [HALL, LOOM]);
    setup(f);
    const before = f.writes().length;
    const result = await f.run(id);
    expect(result, `UNDO_PRECONDITION_REFUSES ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(
      (result as { error: GoogleError }).error.message,
      `UNDO_PRECONDITION_EXPLAINS ${name}`,
    ).toContain(says);
    expect(
      (result as { error: GoogleError }).error.message,
      `UNDO_PRECONDITION_NOTHING_CHANGED ${name}`,
    ).toContain("Nothing was changed.");
    expect(f.writes().length, `UNDO_PRECONDITION_NO_WRITE ${name}`).toBe(before);
    expect(
      [inverses(f.db)[0]!.state, f.list().inverses[0]!.undo],
      `UNDO_PRECONDITION_STAYS_LIVE ${name}`,
    ).toEqual(["confirmed", { available: true, reason: null }]);
  }
  // A label the change added that is gone since, named by its id, while the rest of the change still holds.
  const f = fixture();
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [SWINE], add_label_ids: ["Label_13"], remove_label_ids: ["STARRED"] },
    }),
  ).toMatchObject({ ok: true });
  f.mailbox.messages.get(SWINE)!.labelIds = ["INBOX"];
  expect(
    ((await f.run(latest(f.db))) as { error: GoogleError }).error.message,
    "UNDO_PRECONDITION_LABEL",
  ).toContain(`message ${SWINE} lost label Label_13`);
});

test("a draft update's undo refuses when the draft was edited since, is gone, or already holds the earlier text, writing nothing", async () => {
  for (const [name, setup, reason] of [
    [
      "edited",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.get(id)!.plaintextBody = "Penelope changed this.";
      },
      "precondition_failed",
    ],
    [
      "gone",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.delete(id);
      },
      "undo_target_unreadable",
    ],
    [
      "restored by hand",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.get(id)!.plaintextBody = "The ship is ready.";
      },
      "already_restored",
    ],
  ] as const) {
    const f = fixture();
    const { draftId, inverseId } = await updatedDraft(f);
    setup(f, draftId);
    const before = f.writes().length;
    expect(await f.run(inverseId), `UNDO_DRAFT_PRECONDITION ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(f.writes().length, `UNDO_DRAFT_PRECONDITION_NO_WRITE ${name}`).toBe(before);
    expect(inverses(f.db).at(-1)!.state, `UNDO_DRAFT_PRECONDITION_STAYS ${name}`).toBe("confirmed");
  }
});

test("a draft create's undo refuses and says Gmail cannot delete a draft, reading and writing nothing", async () => {
  const f = fixture();
  await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = latest(f.db);
  expect(f.list().inverses[0]!.undo, "UNDO_DRAFT_CREATE_NOT_OFFERED").toEqual({
    available: false,
    reason: "draft_cannot_be_deleted",
  });
  const before = f.fake.requests.length;
  const result = await f.run(id);
  expect(result, "UNDO_DRAFT_CREATE_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "draft_cannot_be_deleted" },
  });
  expect((result as { error: GoogleError }).error.message).toContain("no way to delete a draft");
  expect(f.fake.requests.length, "UNDO_DRAFT_CREATE_SENDS_NOTHING").toBe(before);
});

test("each refusal is its own copy: a caller that changes one does not change the next", async () => {
  const f = fixture();
  await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = latest(f.db);
  const first = (await f.run(id)) as { ok: false; error: GoogleError };
  expect(first.error.reason, "UNDO_REFUSAL_FIRST").toBe("draft_cannot_be_deleted");
  Object.assign(first.error, { reason: "changed by a caller", message: "changed by a caller" });
  expect(await f.run(id), "UNDO_REFUSAL_OWN_COPY").toMatchObject({
    ok: false,
    error: {
      reason: "draft_cannot_be_deleted",
      message: expect.stringContaining("no way to delete a draft"),
    },
  });
});

test("two concurrent undos of one inverse: exactly one runs, even when both read it live before either claims it", async () => {
  // The claim goes through the writer, as in production: both requests read the inverse confirmed first.
  const f = fixture(
    "allow",
    (policy) => policy,
    undefined,
    (state) => ({
      ...state,
      claimInverseUndo: async (...args) => {
        await new Promise((settle) => setTimeout(settle, 5));
        return state.claimInverseUndo(...args);
      },
    }),
  );
  const id = await archive(f, [HALL, LOOM]);
  const before = f.writes().length;
  const results = await Promise.all([f.run(id), f.run(id)]);
  expect(
    results.filter((result) => result.ok),
    "UNDO_RACE_ONE_RUNS",
  ).toHaveLength(1);
  expect(
    results.find((result) => !result.ok),
    "UNDO_RACE_OTHER_REFUSES",
  ).toMatchObject({
    ok: false,
    error: { reason: expect.stringMatching(/^(undo_running|undone)$/) },
  });
  expect(f.writes().length - before, "UNDO_RACE_WRITES_ONCE").toBe(2);
  // The claim itself: one of two wins.
  const g = fixture();
  const other = await archive(g, [SWINE]);
  expect(
    [
      await g.state.claimInverseUndo("ithaca", other, "undo-a"),
      await g.state.claimInverseUndo("ithaca", other, "undo-b"),
    ],
    "UNDO_CLAIM_ONCE",
  ).toEqual([true, false]);
});

test("an expired inverse refuses and is not offered; an unknown one refuses, expired or not, and is listed with what may have changed", async () => {
  const f = fixture();
  const archived = await archive(f, [HALL]);
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  const unknown = latest(f.db);
  expect(inverses(f.db).map((row) => row.state)).toEqual(["confirmed", "unknown"]);
  const listed = f.list();
  expect(
    listed.inverses.map((item) => item.undo),
    "UNDO_UNKNOWN_NOT_OFFERED",
  ).toEqual([
    { available: true, reason: null },
    { available: false, reason: "outcome_unknown" },
  ]);
  expect(listed.unknown, "UNDO_UNKNOWN_LISTED").toEqual({
    count: 2,
    changes: [
      {
        inverseId: unknown,
        callId: expect.any(String),
        turnId: "turn-ithaca",
        operation: "gmail.modify",
        cause: "write",
        expired: false,
        messageIds: [LOOM, SWINE],
        draftIds: [],
        unnamedDraft: false,
        count: 2,
      },
    ],
  });
  const before = f.fake.requests.length;
  expect(await f.run(unknown), "UNDO_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
    mayHaveChanged: { messageIds: [LOOM, SWINE], count: 2 },
  });
  age(f.db);
  expect(
    f.list().inverses.map((item) => item.undo.reason),
    "UNDO_EXPIRED_NOT_OFFERED",
  ).toEqual(["expired", "outcome_unknown"]);
  expect(
    f.list().unknown.changes.map((change) => change.expired),
    "UNDO_EXPIRED_UNKNOWN_STILL_LISTED",
  ).toEqual([true]);
  expect(await f.run(archived), "UNDO_EXPIRED_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "expired" },
  });
  expect(await f.run(unknown), "UNDO_EXPIRED_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
  });
  expect(f.fake.requests.length, "UNDO_REFUSALS_SEND_NOTHING").toBe(before);
});

test("an undo whose request may have run is stored unknown, never done, listed as the undo's, and never offered again", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`update_message_labels ${LOOM}`, { result: { isError: true } });
  const result = await f.run(id);
  expect(result, "UNDO_UNKNOWN_ANSWER").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    mayHaveChanged: { cause: "undo", messageIds: [HALL, LOOM] },
  });
  const row = inverses(f.db)[0]!;
  expect(
    [
      row.state,
      row.snapshot,
      row.inverse.undo.outcome,
      row.inverse.undo.restored,
      row.inverse.undo.unknown,
    ],
    "UNDO_UNKNOWN_STORED",
  ).toEqual(["unknown", null, "unknown", [HALL], [LOOM]]);
  expect(
    f.list().unknown.changes.map((change) => change.cause),
    "UNDO_UNKNOWN_LISTED_AS_UNDO",
  ).toEqual(["undo"]);
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_UNKNOWN_NOT_AGAIN").toMatchObject({
    ok: false,
    error: { reason: "undo_outcome_unknown" },
  });
  expect(f.writes().length).toBe(before);
  // Expiry ends nothing of its record.
  age(f.db);
  expect(await f.state.pruneExpiredInverses(Date.now()), "UNDO_UNKNOWN_NOT_PRUNED").toBe(0);
});

test("a target moved to Trash while another target's inverse runs leaves the undo unknown, never undone (#5599)", async () => {
  for (const bin of ["TRASH", "SPAM"]) {
    let armed = false;
    // The undo reads both messages' precondition, then writes HALL's inverse: LOOM is binned meanwhile.
    const f = fixture(
      "allow",
      (policy) => policy,
      (name) => {
        if (!armed || name !== "update_message_labels") return;
        armed = false;
        f.mailbox.messages.get(LOOM)!.labelIds!.push(bin);
      },
    );
    const id = await archive(f, [HALL, LOOM]);
    armed = true;
    const result = await f.run(id);
    expect(result, `UNDO_BINNED_MEANWHILE_UNKNOWN ${bin}`).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown" },
      mayHaveChanged: { cause: "undo", messageIds: [HALL, LOOM] },
    });
    expect(
      f.mailbox.messages.get(LOOM)!.labelIds,
      `UNDO_BINNED_MEANWHILE_INVERSE_WENT ${bin}`,
    ).toContain(bin);
    const row = inverses(f.db)[0]!;
    expect(
      [row.state, row.inverse.undo.outcome, row.inverse.undo.restored, row.inverse.undo.unknown],
      `UNDO_BINNED_MEANWHILE_STORED ${bin}`,
    ).toEqual(["unknown", "unknown", [HALL], [LOOM]]);
    expect(f.list().inverses[0]!.undo, `UNDO_BINNED_MEANWHILE_NOT_OFFERED ${bin}`).toEqual({
      available: false,
      reason: "undo_outcome_unknown",
    });
  }
});

test("an undo stopped by a definite refusal after a restore is used and partial; one refused at its first request is offered again", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await f.run(id);
  expect(result, "UNDO_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
    partial: { restored: [HALL], unchanged: [LOOM] },
  });
  expect(f.list().inverses[0]!.undo, "UNDO_PARTIAL_USED").toEqual({
    available: false,
    reason: "undone_partly",
  });
  const g = fixture();
  const first = await archive(g, [HALL]);
  g.mailbox.script(`update_message_labels ${HALL}`, { status: 403 });
  expect(await g.run(first), "UNDO_REFUSED_FIRST").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  expect(
    [inverses(g.db)[0]!.state, inverses(g.db)[0]!.inverse.undo],
    "UNDO_REFUSED_FIRST_LIVE_AGAIN",
  ).toEqual(["confirmed", undefined]);
  expect(await g.run(first), "UNDO_REFUSED_FIRST_RUNS_LATER").toMatchObject({ ok: true });
});

test("Google's confirmation of an undo's write without Allow once is declined: nothing runs, the inverse stays offered, and the audit says why", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  f.mailbox.script(`update_message_labels ${HALL}`, {
    result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]),
  });
  expect(await f.run(id), "UNDO_CONFIRMATION_DECLINED").toMatchObject({
    ok: false,
    error: { reason: "undo_confirmation_declined" },
  });
  expect(f.mailbox.messages.get(HALL)!.labelIds, "UNDO_CONFIRMATION_NOTHING_RAN").not.toContain(
    "INBOX",
  );
  expect(inverses(f.db)[0]!.state, "UNDO_CONFIRMATION_STAYS_LIVE").toBe("confirmed");
  expect(f.audits.at(-1)!.confirmations, "UNDO_CONFIRMATION_DECLINE_AUDITED").toEqual([
    {
      tool: "update_message_labels",
      choices: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      answeredBy: "none",
      choice: null,
      reason: "allow_once_not_offered",
    },
  ]);
});

test("undo guards in order: the owner, the credential with its write scope, the inverse's account, the policy's write scope", async () => {
  const guards: [string, (f: Fixture) => void, Record<string, unknown>][] = [
    ["not the owner", (f) => f.owner("not_owner"), { reason: "not_owner" }],
    [
      "credential not connected",
      (f) =>
        f.resolve(async () => ({
          ok: false,
          error: { code: "unavailable", reason: "token_missing", message: "No token." },
        })),
      { reason: "token_missing" },
    ],
    [
      "write scope missing",
      (f) =>
        f.resolve(async () => ({
          ok: false,
          error: { code: "unavailable", reason: "write_scope_missing", message: "No write scope." },
        })),
      { reason: "write_scope_missing" },
    ],
    [
      "another account",
      (f) => f.resolve(async () => ({ ok: true, value: "telemachus@example.com" })),
      { reason: "account_changed" },
    ],
    [
      "reversible denied",
      (f) =>
        f.livePolicy({
          ...googlePolicy("allow"),
          modes: { ...googlePolicy("allow").modes, reversible: "deny" },
        }),
      { reason: "class_denied" },
    ],
    [
      "modify denied",
      (f) => f.livePolicy({ ...googlePolicy("allow"), operations: { "gmail.modify": "deny" } }),
      { reason: "operation_denied" },
    ],
    [
      "Google disabled",
      (f) => f.livePolicy({ ...googlePolicy("allow"), enabled: false }),
      { reason: "not_enabled" },
    ],
    [
      "hidden since",
      (f) =>
        f.livePolicy({
          ...googlePolicy("allow"),
          gmail: { ...googlePolicy("allow").gmail, hidden_labels: ["UNREAD"] },
        }),
      { code: "not_found" },
    ],
  ];
  for (const [name, setup, error] of guards) {
    const f = fixture();
    const id = await archive(f, [HALL]);
    setup(f);
    const before = f.writes().length,
      requests = f.fake.requests.length,
      resolved = f.resolved();
    expect(await f.run(id), `UNDO_GUARD ${name}`).toMatchObject({ ok: false, error });
    // The owner check comes first: the credential is not even asked.
    if (name === "not the owner")
      expect(f.resolved(), "UNDO_GUARD_ORDER owner before credential").toBe(resolved);
    expect(f.writes().length, `UNDO_GUARD_NO_WRITE ${name}`).toBe(before);
    // Each guard but the hidden label refuses before the undo reads anything from Google.
    if (name !== "hidden since")
      expect(f.fake.requests.length, `UNDO_GUARD_NO_REQUEST ${name}`).toBe(requests);
    expect(inverses(f.db)[0]!.state, `UNDO_GUARD_STAYS ${name}`).toBe("confirmed");
  }
  // An ask mode is met by the owner's own request: no card is raised.
  const f = fixture("ask");
  f.answer(() => ({ behavior: "allow" }));
  const id = await archive(f, [HALL]);
  const cards = f.cards.length;
  expect(await f.run(id), "UNDO_ASK_RUNS_WITHOUT_CARD").toMatchObject({ ok: true });
  expect(f.cards.length, "UNDO_RAISES_NO_CARD").toBe(cards);
});

test("host start settles an undo a stopped process left: unknown once it may have sent, live again before", async () => {
  const f = fixture();
  const sent = await archive(f, [HALL]);
  const unsent = await archive(f, [LOOM]);
  expect(await f.state.claimInverseUndo("ithaca", sent, "undo-sent")).toBe(true);
  await f.state.markUndoDispatching("ithaca", sent, "undo-sent");
  expect(await f.state.claimInverseUndo("ithaca", unsent, "undo-unsent")).toBe(true);
  expect(
    f.list().inverses.map((item) => item.undo.reason),
    "UNDO_RUNNING_NOT_OFFERED",
  ).toEqual(["undo_running", "undo_running"]);
  const db = Database.deserialize(f.db.serialize());
  cleanup.push(() => db.close());
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), () => {});
  cleanup.unshift(() => startup.close());
  const rows = inverses(db);
  expect(
    rows.map((row) => [
      row.state,
      row.inverse.undo?.outcome ?? null,
      row.inverse.undo?.interrupted ?? null,
    ]),
    "UNDO_HOST_START_SETTLES",
  ).toEqual([
    ["unknown", "unknown", true],
    ["confirmed", null, null],
  ]);
});

test("undo HTTP routes: owner and chat only, strict body, the listing and the result", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  let principal: { id: string; kind: string } | null = { id: "odysseus", kind: "owner" },
    authorized = true;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => f.host.undo,
      authorized: (who) => authorized && who === "odysseus",
      owns: (who, session) => who === "odysseus" && session === "ithaca",
    }),
  );
  const post = (path: string, body: unknown, type = "application/json") =>
    app.request(`/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": type },
      body: JSON.stringify(body),
    });
  principal = null;
  expect((await app.request("/api/sessions/ithaca/google/inverses")).status, "UNDO_HTTP_AUTH").toBe(
    401,
  );
  principal = { id: "eurylochus", kind: "delegated" };
  expect(
    (await app.request("/api/sessions/ithaca/google/inverses")).status,
    "UNDO_HTTP_OWNER_ONLY",
  ).toBe(403);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).status,
    "UNDO_HTTP_OWNER_ONLY_POST",
  ).toBe(403);
  principal = { id: "odysseus", kind: "owner" };
  expect(
    (await app.request("/api/sessions/aeaea/google/inverses")).status,
    "UNDO_HTTP_CHAT_OWNED",
  ).toBe(404);
  const listed = await app.request("/api/sessions/ithaca/google/inverses");
  expect(listed.headers.get("Cache-Control")).toBe("private, no-store");
  expect(
    (await listed.json()).inverses.map((item: { inverseId: string }) => item.inverseId),
    "UNDO_HTTP_LIST",
  ).toEqual([id]);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id, extra: true })).status,
    "UNDO_HTTP_STRICT_BODY",
  ).toBe(400);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id }, "text/plain")).status,
    "UNDO_HTTP_JSON_ONLY",
  ).toBe(415);
  expect(
    f.writes().filter((request) => request.params.arguments?.addLabelIds).length,
    "UNDO_HTTP_REFUSALS_WRITE_NOTHING",
  ).toBe(0);
  expect(
    await (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).json(),
    "UNDO_HTTP_RUNS",
  ).toMatchObject({ ok: true, inverseId: id });
  authorized = false;
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).status,
    "UNDO_HTTP_AUTHORITY_LOST",
  ).toBe(403);
});

test("an escalated draft update's undo is decided on the class its reads prove: an irreversible deny refuses after the read, writing nothing", async () => {
  const f = fixture();
  const foreign = f.mailbox.seedDraft({ plaintextBody: "Penelope's own words." });
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: foreign, body: "The ship sails." },
    }),
  ).toMatchObject({ ok: true, effect: "irreversible" });
  f.livePolicy({
    ...googlePolicy("allow"),
    modes: { ...googlePolicy("allow").modes, irreversible: "deny" },
  });
  const before = f.writes().length;
  expect(await f.run(latest(f.db)), "UNDO_FINAL_DECISION_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "class_denied" },
  });
  expect(f.writes().length, "UNDO_FINAL_DECISION_NO_WRITE").toBe(before);
  expect(f.mailbox.drafts.get(foreign)!.plaintextBody).toBe("The ship sails.");
});

test("an undo killed at its request leaves, after restart, an unknown undo that never runs again", async () => {
  let snapshot: Uint8Array | null = null,
    armed = false;
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      if (armed && name === "update_message_labels" && !snapshot) snapshot = f.db.serialize();
    },
  );
  const id = await archive(f, [HALL]);
  armed = true;
  expect(await f.run(id)).toMatchObject({ ok: true });
  expect(snapshot, "UNDO_KILL_POINT_REACHED").not.toBeNull();
  const db = Database.deserialize(snapshot!);
  cleanup.push(() => db.close());
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), () => {});
  cleanup.unshift(() => startup.close());
  expect(
    inverses(db).map((row) => [
      row.state,
      row.inverse.undo?.outcome,
      row.inverse.undo?.interrupted,
      row.snapshot,
    ]),
    "UNDO_KILLED_AT_REQUEST_UNKNOWN",
  ).toEqual([["unknown", "unknown", true, null]]);
});

// ------------------------------------------------------------------ the owner's Undo answers Google for its own requests (#4217 Q1, Q3)

/** Every answer the host sent Google for an approval or a confirmation: the tool, the id it named, and the choice. */
const answered = (f: Fixture) =>
  f.fake.requests
    .filter((request) => request.params.inputResponses !== undefined)
    .map((request) => {
      const args = request.params.arguments ?? {};
      return [
        request.params.name,
        args.messageId ?? args.threadId ?? args.draftId,
        (
          request.params.inputResponses as {
            approval_choice: { content: { approval_choice: string } };
          }
        ).approval_choice.content.approval_choice,
      ];
    });
const hiding = (policy: GooglePolicy): GooglePolicy => ({
  ...policy,
  gmail: { ...policy.gmail, hidden_labels: ["Label_13"] },
});

test("Google's confirmation of an undo's own write is answered Allow once, for each request with exactly its own input, and the undo runs", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  const before = answered(f).length;
  for (const message of [HALL, LOOM])
    f.mailbox.script(`update_message_labels ${message}`, { result: prompt() });
  expect(await f.run(id), "UNDO_CONFIRMATION_ALLOWED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
  });
  expect(answered(f).slice(before), "UNDO_CONFIRMATION_ALLOW_ONCE_SENT").toEqual([
    ["update_message_labels", HALL, "ALLOW_ONCE"],
    ["update_message_labels", LOOM, "ALLOW_ONCE"],
  ]);
  expect(
    [HALL, LOOM].map((message) => f.mailbox.messages.get(message)!.labelIds!.includes("INBOX")),
    "UNDO_CONFIRMATION_RAN",
  ).toEqual([true, true]);
  const audit = f.audits.at(-1)!;
  expect(audit.confirmations, "UNDO_CONFIRMATION_AUDITED").toEqual(
    [HALL, LOOM].map(() => ({
      tool: "update_message_labels",
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      answeredBy: "undo",
      choice: "ALLOW_ONCE",
      reason: null,
    })),
  );
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_CONFIRMATION_AUDIT_SCHEMA",
  ).toBe(true);
  // A draft update's undo: its confirmation names the snapshot it sends back.
  const g = fixture();
  const { draftId, inverseId } = await updatedDraft(g);
  g.mailbox.script(`update_draft ${draftId}`, { result: prompt() });
  expect(await g.run(inverseId), "UNDO_DRAFT_CONFIRMATION_ALLOWED").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(g.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_DRAFT_CONFIRMATION_RAN").toBe(
    "The ship is ready.",
  );
  expect(
    g.audits.at(-1)!.confirmations?.map((item) => [item.tool, item.answeredBy, item.choice]),
    "UNDO_DRAFT_CONFIRMATION_AUDITED",
  ).toEqual([["update_draft", "undo", "ALLOW_ONCE"]]);
});

test("the owner's Undo approves each precondition read of its own targets once, a target's thread included while labels are hidden, and the undo runs", async () => {
  const f = fixture("allow", hiding);
  const id = await archive(f, [HALL, LOOM]);
  const before = answered(f).length,
    audits = f.audits.length;
  for (const key of [
    `get_message ${HALL}`,
    `get_message ${LOOM}`,
    `get_thread ${HALL}`,
    `get_thread ${LOOM}`,
  ])
    f.mailbox.script(key, { result: prompt() });
  expect(await f.run(id), "UNDO_READ_APPROVED_RUNS").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
  });
  expect(answered(f).slice(before), "UNDO_READ_ALLOW_ONCE_SENT").toEqual([
    ["get_message", HALL, "ALLOW_ONCE"],
    ["get_thread", HALL, "ALLOW_ONCE"],
    ["get_message", LOOM, "ALLOW_ONCE"],
    ["get_thread", LOOM, "ALLOW_ONCE"],
  ]);
  const [audit] = f.audits.slice(audits);
  expect(audit!.approvals, "UNDO_READ_AUDITED").toEqual(
    ["get_message", "get_thread", "get_message", "get_thread"].map((tool) => ({
      tool,
      answeredBy: "undo",
      choice: "ALLOW_ONCE",
      reason: null,
    })),
  );
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_READ_AUDIT_SCHEMA",
  ).toBe(true);
  // An undo raises no card, and nothing it read reaches a model: no read grant, no answered line.
  expect(f.cards, "UNDO_READ_RAISES_NO_CARD").toEqual([]);
  // The draft an update overwrote: its read is approved once, and the undo restores it.
  const g = fixture();
  const { draftId, inverseId } = await updatedDraft(g);
  g.mailbox.script(`get_draft ${draftId}`, { result: prompt() });
  expect(await g.run(inverseId), "UNDO_DRAFT_READ_APPROVED_RUNS").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(g.audits.at(-1)!.approvals, "UNDO_DRAFT_READ_AUDITED").toEqual([
    { tool: "get_draft", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
  ]);
});

test("the thread the owner's Undo approves is the one its target's read names, not one its message id names (#5599)", async () => {
  // HALL is a reply in the bow's thread: its own read names BOW's thread, never a thread with HALL's id.
  const f = fixture("allow", hiding);
  f.mailbox.messages.get(HALL)!.threadId = BOW;
  const id = await archive(f, [HALL]);
  const before = answered(f).length,
    writes = f.writes().length;
  for (const key of [`get_message ${HALL}`, `get_thread ${BOW}`])
    f.mailbox.script(key, { result: prompt() });
  expect(await f.run(id), "UNDO_OWN_THREAD_APPROVED_RUNS").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL],
  });
  expect(answered(f).slice(before), "UNDO_OWN_THREAD_ALLOW_ONCE_SENT").toEqual([
    ["get_message", HALL, "ALLOW_ONCE"],
    ["get_thread", BOW, "ALLOW_ONCE"],
  ]);
  expect(f.writes().length - writes, "UNDO_OWN_THREAD_WROTE_ONCE").toBe(1);
});

test("a read Google asks about outside the undo's precondition is declined: the draft's read-back leaves the undo unknown, never done", async () => {
  let readBack = "";
  // Google asks for the precondition read, then again for the read-back once the undo's write went.
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      if (readBack && name === "update_draft") f.mailbox.script(readBack, { result: prompt() });
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  readBack = `get_draft ${draftId}`;
  f.mailbox.script(readBack, { result: prompt() });
  const result = await f.run(inverseId);
  expect(result, "UNDO_READBACK_DECLINED_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "undo_outcome_unknown" },
  });
  expect(f.audits.at(-1)!.approvals, "UNDO_READBACK_DECLINED_AUDITED").toEqual([
    { tool: "get_draft", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
    { tool: "get_draft", answeredBy: "none", choice: null, reason: "undo_reads_closed" },
  ]);
  expect(inverses(f.db).at(-1)!.state, "UNDO_READBACK_DECLINED_NOT_DONE").toBe("unknown");
});

// ------------------------------------------------------------------ an undo that stops sends nothing more, and its audit keeps only answers sent (#4217)

/** The two ways an undo's authority ends while it runs, and the refusal each gives. */
const STOPS = [
  [
    "readiness",
    (f: Fixture) => f.ready(false),
    { code: "unavailable", reason: "state_unavailable" },
  ],
  ["owner", (f: Fixture) => f.owner("not_owner"), { code: "policy_denied", reason: "not_owner" }],
] as const;
/** What reached Google since `from`: each request's tool, the id it named, and whether it carried an answer. */
const sent = (f: Fixture, from: number) =>
  f.fake.requests.slice(from).map((request) => {
    const args = request.params.arguments ?? {};
    return [
      request.params.name,
      args.messageId ?? args.threadId ?? args.draftId,
      request.params.inputResponses !== undefined,
    ];
  });

test("an undo stopped while its first precondition read waits for its token sends Google nothing and ends as a revoked undo does", async () => {
  for (const [name, stop, error] of STOPS) {
    const f = fixture();
    const id = await archive(f, [HALL, LOOM]);
    const requests = f.fake.requests.length;
    f.onToken(() => stop(f));
    expect(await f.run(id), `UNDO_READ_STOPPED_FIRST_REFUSES ${name}`).toMatchObject({
      ok: false,
      error,
    });
    expect(sent(f, requests), `UNDO_READ_STOPPED_FIRST_SENDS_NOTHING ${name}`).toEqual([]);
    expect(inverses(f.db)[0]!.state, `UNDO_READ_STOPPED_FIRST_STAYS_LIVE ${name}`).toBe(
      "confirmed",
    );
  }
});

test("an undo stopped while a precondition read's approval answer waits for its token sends no answer and no further read", async () => {
  for (const [name, stop, error] of STOPS) {
    let armed = false;
    // Google asked approval for HALL's read; the next token issued is its answer's.
    const f = fixture(
      "allow",
      (policy) => policy,
      (call) => {
        if (armed && call === "get_message") {
          armed = false;
          f.onToken(() => stop(f));
        }
      },
    );
    const id = await archive(f, [HALL, LOOM]);
    f.mailbox.script(`get_message ${HALL}`, { result: prompt() });
    const requests = f.fake.requests.length,
      audits = f.audits.length;
    armed = true;
    expect(await f.run(id), `UNDO_READ_STOPPED_REFUSES ${name}`).toMatchObject({
      ok: false,
      error,
    });
    expect(sent(f, requests), `UNDO_READ_STOPPED_NO_ANSWER ${name}`).toEqual([
      ["get_message", HALL, false],
    ]);
    expect(
      f.writes().filter((request) => request.params.arguments?.addLabelIds).length,
      `UNDO_READ_STOPPED_NO_WRITE ${name}`,
    ).toBe(0);
    expect(inverses(f.db)[0]!.state, `UNDO_READ_STOPPED_STAYS_LIVE ${name}`).toBe("confirmed");
    // Decided, never sent: no answer is recorded, and the reason is what stopped it.
    expect(
      f.audits.slice(audits).map((audit) => audit.approvals),
      `UNDO_READ_STOPPED_AUDITED ${name}`,
    ).toEqual([[{ tool: "get_message", answeredBy: "none", choice: null, reason: error.reason }]]);
  }
});

test("an undo's approval answer whose token fails is never sent: the audit records no answer, with the failure's reason", async () => {
  let armed = false;
  const f = fixture(
    "allow",
    (policy) => policy,
    (call) => {
      if (armed && call === "get_message") {
        armed = false;
        f.onToken(() => {
          throw new Error("The loom's thread broke.");
        });
      }
    },
  );
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`get_message ${HALL}`, { result: prompt() });
  const requests = f.fake.requests.length,
    audits = f.audits.length;
  armed = true;
  expect(await f.run(id), "UNDO_READ_UNSENT_REFUSES").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "credential" },
  });
  expect(sent(f, requests), "UNDO_READ_UNSENT_NOTHING_SENT").toEqual([
    ["get_message", HALL, false],
  ]);
  expect(
    f.audits.slice(audits).map((audit) => audit.approvals),
    "UNDO_READ_UNSENT_AUDITED",
  ).toEqual([[{ tool: "get_message", answeredBy: "none", choice: null, reason: "credential" }]]);
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(f.audits.at(-1)).success,
    "UNDO_READ_UNSENT_AUDIT_SCHEMA",
  ).toBe(true);
  expect(inverses(f.db)[0]!.state, "UNDO_READ_UNSENT_STAYS_LIVE").toBe("confirmed");
});

test("an undo's confirmation answer that never leaves, its token failed or its undo stopped, records no answer, with why", async () => {
  const failures = [
    [
      "token failed",
      () => {
        throw new Error("The loom's thread broke.");
      },
      "credential",
    ],
    ...STOPS.map(([name, stop, error]) => [name, stop, error.reason] as const),
  ] as const;
  for (const [name, fail, reason] of failures) {
    let armed = false;
    const f: Fixture = fixture(
      "allow",
      (policy) => policy,
      (call) => {
        if (armed && call === "update_message_labels") {
          armed = false;
          f.onToken(() => fail(f));
        }
      },
    );
    const id = await archive(f, [HALL]);
    f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
    const requests = f.fake.requests.length,
      audits = f.audits.length;
    armed = true;
    expect(await f.run(id), `UNDO_CONFIRMATION_UNSENT_REFUSES ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(
      sent(f, requests).filter(([, , answer]) => answer),
      `UNDO_CONFIRMATION_UNSENT_NOTHING_SENT ${name}`,
    ).toEqual([]);
    expect(
      f.mailbox.messages.get(HALL)!.labelIds,
      `UNDO_CONFIRMATION_UNSENT_NOTHING_RAN ${name}`,
    ).not.toContain("INBOX");
    expect(
      f.audits.slice(audits).map((audit) => audit.confirmations),
      `UNDO_CONFIRMATION_UNSENT_AUDITED ${name}`,
    ).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "none",
          choice: null,
          reason,
        },
      ],
    ]);
    expect(inverses(f.db)[0]!.state, `UNDO_CONFIRMATION_UNSENT_STAYS_LIVE ${name}`).toBe(
      "confirmed",
    );
  }
});

test("an undo stopped once its write went sends no read-back: it is recorded unknown, never done", async () => {
  let armed = false;
  // The owner's authority ends while the undo's write is with Google.
  const f = fixture(
    "allow",
    (policy) => policy,
    (call) => {
      if (armed && call === "update_draft") {
        armed = false;
        f.owner("not_owner");
      }
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  const requests = f.fake.requests.length;
  armed = true;
  expect(await f.run(inverseId), "UNDO_READBACK_STOPPED_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "undo_outcome_unknown" },
  });
  expect(sent(f, requests), "UNDO_READBACK_STOPPED_NOT_SENT").toEqual([
    ["get_draft", draftId, false],
    ["update_draft", draftId, false],
  ]);
  expect(inverses(f.db).at(-1)!.state, "UNDO_READBACK_STOPPED_NOT_DONE").toBe("unknown");
});

// ------------------------------------------------------------------ #5756: the disconnect fence holds the owner's undo too

test("a fenced host refuses to start an owner's undo: Google is sent nothing, no line is written, and the inverse stays offered (#5756)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length,
    lines = f.audits.length;
  await f.host.fence();
  const result = await f.run(id);
  expect(result, "UNDO_FENCED_REFUSES_DISCONNECTED").toMatchObject({
    ok: false,
    inverseId: id,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect(f.fake.requests.length, "UNDO_FENCED_SENDS_NOTHING").toBe(requests);
  expect(f.audits.length, "UNDO_FENCED_NO_LINE").toBe(lines);
  expect(
    f.list().inverses.find((entry) => entry.inverseId === id)?.undo,
    "UNDO_FENCED_STAYS_OFFERED",
  ).toEqual({ available: true, reason: null });
});

test("a disconnect while an owner's undo reads its precondition aborts it: nothing more reaches Google, and the inverse stays offered (#5756)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length;
  let fenced: Promise<void> | undefined;
  // The disconnect arrives as the undo's first precondition read waits for its token, before that read leaves.
  f.onToken(() => {
    fenced = f.host.fence();
  });
  const result = await f.run(id);
  await fenced;
  expect(fenced, "UNDO_FENCE_RAISED").toBeDefined();
  expect(f.fake.requests.length, "UNDO_FENCE_ABORTS_READS_AND_WRITES").toBe(requests);
  expect(result, "UNDO_FENCE_ENDS_UNDO").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect(
    f.list().inverses.find((entry) => entry.inverseId === id)?.undo,
    "UNDO_FENCE_STAYS_OFFERED",
  ).toEqual({ available: true, reason: null });
});

test("an owner's undo the fence takes is waited for, and writes no google_call line, even once the purge has run (#5756)", async () => {
  const held = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let hold = false;
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    claimInverseUndo: async (...args: Parameters<State["claimInverseUndo"]>) => {
      if (hold) {
        entered.resolve();
        await held.promise;
      }
      return state.claimInverseUndo(...args);
    },
  }));
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length,
    lines = f.audits.length;
  hold = true;
  const answer = f.run(id);
  await entered.promise;
  let drained = false;
  const fenced = f.host.fence().then(() => {
    drained = true;
  });
  await Bun.sleep(50);
  expect(drained, "UNDO_FENCE_WAITS_FOR_UNDO").toBe(false);
  // Disconnect purges while the undo still runs.
  f.host.purge();
  held.resolve();
  const result = await answer;
  await fenced;
  expect(result, "UNDO_PURGED_ANSWER").toMatchObject({ ok: false });
  expect(f.audits.length, "UNDO_NO_LINE_AFTER_PURGE").toBe(lines);
  expect(f.fake.requests.length, "UNDO_PURGED_SENDS_NOTHING").toBe(requests);
});
