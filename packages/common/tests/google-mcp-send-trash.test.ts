/**
 * The irreversible Gmail writes over the MCP write tools (#4214): the strict
 * codecs of `send_message` and `trash_message`, a send bound to exactly the
 * explicit fields its card shows (never a `draftId`, never a
 * `replyToMessageId`, always `includeSignature: false`), the refusals before
 * any card, the recipients the decision checks, and a trash that runs one call
 * per message, stops at the first failed one and records no inverse.
 * Offline: the fake MCP server and a hand-written mailbox.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createGoogleMcpClient,
  prepareGmailSend,
  prepareGmailTrash,
  type GmailWriteHooks,
  type GoogleMcpOptions,
  type McpDraft,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  decideGoogleCall,
  GMAIL_LIMITS,
  type GoogleDecisionFacts,
  type GoogleError,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import { inputFor, readCatalog } from "../src/google/mcp/tools.js";
import { outputs } from "../src/google/mcp/codecs.js";
import { fakeMcp, fixture, prompt, type Listed, type Scenario } from "./support/google-mcp.js";
import { ACCOUNT, BOW, HALL, LOOM, SWINE, ithacaMailbox } from "./support/google-mcp-mailbox.js";

const open: ReturnType<typeof fakeMcp>[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.stop()));
});
const WRITES = [
  "update_message_labels",
  "create_draft",
  "update_draft",
  "send_message",
  "trash_message",
];
function setup(
  scenario: Scenario = {},
  options: Partial<GoogleMcpOptions> = {},
  hiddenLabels: string[] = [],
) {
  const mailbox = ithacaMailbox();
  const fake = fakeMcp({ respond: mailbox.respond, ...scenario });
  open.push(fake);
  const client = createGoogleMcpClient({
    server: "gmail",
    account: ACCOUNT,
    fetch: fake.fetch,
    accessToken: () => "loom",
    onInvalidToken: () => true,
    ...options,
  });
  const ctx = { client, account: ACCOUNT, hiddenLabels, signal: new AbortController().signal };
  const writes = () =>
    fake.requests.filter((request) => WRITES.includes(request.params.name ?? ""));
  return { fake, mailbox, client, ctx, writes };
}
const DENIED: GoogleError = {
  code: "approval_denied",
  reason: "confirmation_not_shown",
  message: "Not shown.",
};
/** Hooks that admit every call and confirm nothing unless told to. */
function hooks(over: Partial<GmailWriteHooks> = {}) {
  const seen = { admits: 0, answers: 0 };
  const value: GmailWriteHooks = {
    admit: (credential) => {
      seen.admits++;
      return over.admit ? over.admit(credential) : null;
    },
    check: () => (over.check ? over.check() : null),
    // Send and trash keep no inverse, so nothing records a changed message.
    changed: async () => {
      throw new Error("Send and trash record no changed message");
    },
    confirm: (request) => (over.confirm ? over.confirm(request) : DENIED),
    answer: () => {
      seen.answers++;
      return over.answer ? over.answer() : null;
    },
    unanswered: () => {},
    unsent: () => {},
  };
  return { value, seen };
}
/** The test's own canonical form: keys sorted at every level, written out here rather than taken from production. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const freshTools = () => structuredClone(fixture.tools) as Listed[];
const plain = (address: string) => ({
  address,
  local: address.split("@")[0],
  domain: address.split("@")[1],
  display_name: null,
});

// ------------------------------------------------------------------ codecs

test("send_message takes explicit plain fields only: never a draftId, a replyToMessageId, HTML or attachments, and the signature is always off", () => {
  const send = inputFor("send_message");
  const base = {
    to: ["penelope@example.com"],
    subject: "Ithaca",
    body: "The ship is ready.",
    includeSignature: false,
  };
  expect(send.safeParse(base).success, "SEND_CODEC_ACCEPTS").toBe(true);
  expect(
    send.safeParse({
      ...base,
      cc: ["telemachus@example.com"],
      bcc: ["eumaeus@example.com"],
      replyThreadId: HALL,
    }).success,
    "SEND_CODEC_ACCEPTS_THREAD",
  ).toBe(true);
  for (const [name, input] of [
    ["draftId", { ...base, draftId: "r-1234567890123456789" }],
    ["replyToMessageId", { ...base, replyToMessageId: HALL }],
    ["html body", { ...base, htmlBody: "<p>The ship</p>" }],
    ["attachments", { ...base, attachments: [{ filename: "map.txt", content: "SXRoYWNh" }] }],
    ["signature on", { ...base, includeSignature: true }],
    ["no signature flag", { to: base.to, subject: base.subject, body: base.body }],
    [
      "no To",
      { cc: ["telemachus@example.com"], subject: "Ithaca", body: "x", includeSignature: false },
    ],
    ["display name", { ...base, to: ["Penelope <penelope@example.com>"] }],
    ["empty list", { ...base, bcc: [] }],
    ["two-line subject", { ...base, subject: "Ithaca\r\nBcc: suitor@example.com" }],
    ["control in body", { ...base, body: "The ship\u0007" }],
    ["bad thread", { ...base, replyThreadId: "not a thread" }],
  ] as const)
    expect(send.safeParse(input).success, `SEND_CODEC_REFUSES ${name}`).toBe(false);
  const trash = inputFor("trash_message");
  expect(trash.safeParse({ messageId: HALL }).success, "TRASH_CODEC_ACCEPTS").toBe(true);
  for (const input of [{}, { messageId: "not an id" }, { messageId: HALL, threadId: HALL }])
    expect(trash.safeParse(input).success, `TRASH_CODEC_REFUSES ${JSON.stringify(input)}`).toBe(
      false,
    );
  // Results, hand-written from the public reference: a send answers its Message, a trash an empty response.
  expect(
    outputs.send_message.parse({
      id: SWINE,
      threadId: HALL,
      viewUrl: "https://example.com/ithaca",
    }),
  ).toMatchObject({ id: SWINE, threadId: HALL });
  expect(outputs.send_message.safeParse({ threadId: HALL }).success, "SEND_RESULT_NEEDS_ID").toBe(
    false,
  );
  expect(outputs.trash_message.parse({}), "TRASH_RESULT_EMPTY").toEqual({});
});

test("a live send_message or trash_message schema the codec cannot meet makes only that tool unavailable", () => {
  const listed = readCatalog("gmail", freshTools());
  expect(
    [listed.has("send_message"), listed.has("trash_message")],
    "SEND_TRASH_CATALOG_ACCEPTS",
  ).toEqual([true, true]);
  for (const [tool, change] of [
    ["send_message", "requires a draft"],
    ["send_message", "no reply thread"],
    ["trash_message", "extra required"],
  ] as const) {
    const tools = freshTools();
    const entry = tools.find((item) => item.name === tool)!;
    if (change === "requires a draft") entry.inputSchema.required = ["draftId"];
    if (change === "no reply thread") delete entry.inputSchema.properties!.replyThreadId;
    if (change === "extra required") entry.inputSchema.required = ["messageId", "permanent"];
    const catalog = readCatalog("gmail", tools);
    expect(catalog.has(tool), `SEND_TRASH_CATALOG_REFUSES ${tool} ${change}`).toBe(false);
    expect(
      catalog.has("create_draft") && catalog.has("get_draft"),
      `SEND_TRASH_CATALOG_KEEPS_OTHERS ${change}`,
    ).toBe(true);
  }
});

// ------------------------------------------------------------------ send

/** A draft in the hall's conversation, to three recipients, with CRLF line breaks as Gmail stores them. */
function hallDraft(
  s: ReturnType<typeof setup>,
  over: Parameters<ReturnType<typeof ithacaMailbox>["seedDraft"]>[0] = {},
) {
  return s.mailbox.seedDraft({
    toRecipients: ["penelope@example.com"],
    ccRecipients: ["telemachus@example.com"],
    bccRecipients: ["eumaeus@example.com"],
    subject: "Re: The suitors",
    plaintextBody: "Keep the suitors at the hall.\r\n\r\nO.",
    ...over,
  });
}

test("a send binds exactly the send_message input its card shows, never a draftId, and its digest covers exactly that input", async () => {
  const s = setup();
  const draftId = hallDraft(s);
  const prepared = await prepareGmailSend(s.ctx, draftId);
  const expected = {
    to: ["penelope@example.com"],
    cc: ["telemachus@example.com"],
    bcc: ["eumaeus@example.com"],
    subject: "Re: The suitors",
    body: "Keep the suitors at the hall.\n\nO.",
    replyThreadId: HALL,
    includeSignature: false,
  };
  // The card: exactly those fields, From the account, no Reply-To and no threading header.
  expect(prepared.payload, "SEND_CARD_EQUALS_INPUT").toEqual({
    draft_id: draftId,
    thread_id: HALL,
    include_signature: false,
    message: {
      digest: prepared.digest,
      bytes: Buffer.byteLength(sortedJson(expected)),
      from: plain(ACCOUNT),
      to: [plain("penelope@example.com")],
      cc: [plain("telemachus@example.com")],
      bcc: [plain("eumaeus@example.com")],
      reply_to: [],
      subject: "Re: The suitors",
      in_reply_to: [],
      references: [],
      body_text: "Keep the suitors at the hall.\n\nO.",
    },
  });
  expect([prepared.sendLock, prepared.dispatches], "SEND_LOCKS_ITS_DRAFT").toEqual([draftId, 1]);
  const h = hooks();
  expect(await prepared.execute(h.value), "SEND_RESULT").toMatchObject({
    ok: true,
    result: { draft_id: draftId, thread_id: HALL },
  });
  const sent = s.writes().map((request) => request.params.arguments);
  expect(sent, "SEND_EXACT_INPUT").toEqual([expected]);
  expect(Object.keys(sent[0]!), "SEND_NO_DRAFT_ID").not.toContain("draftId");
  expect(Object.keys(sent[0]!), "SEND_NO_REPLY_TO_MESSAGE_ID").not.toContain("replyToMessageId");
  expect(sent[0]!.includeSignature, "SEND_SIGNATURE_OFF").toBe(false);
  expect(prepared.digest, "SEND_DIGEST_IS_SENT_INPUT").toBe(sha256(sortedJson(sent[0])));
  expect(h.seen.admits, "SEND_ONE_ADMISSION").toBe(1);
  // The draft stays where it is: there is no draft-delete tool, and nothing else was called.
  expect([s.mailbox.drafts.has(draftId), s.writes().length], "SEND_DRAFT_STAYS").toEqual([true, 1]);
  // Several recipients per field keep the draft's order and case, on the card and in the input sent.
  const many = setup();
  const order = {
    toRecipients: ["telemachus@example.com", "Penelope@example.com"],
    ccRecipients: ["medon@example.com", "eumaeus@example.com"],
    bccRecipients: ["philoetius@example.com", "eurycleia@example.com"],
  };
  const ordered = await prepareGmailSend(many.ctx, hallDraft(many, order));
  expect(
    (["to", "cc", "bcc"] as const).map((field) =>
      ordered.payload.message[field].map((m) => m.address),
    ),
    "SEND_CARD_RECIPIENT_ORDER",
  ).toEqual([order.toRecipients, order.ccRecipients, order.bccRecipients]);
  await ordered.execute(hooks().value);
  const input = many.writes()[0]!.params.arguments as { to: string[]; cc: string[]; bcc: string[] };
  expect([input.to, input.cc, input.bcc], "SEND_INPUT_RECIPIENT_ORDER").toEqual([
    order.toRecipients,
    order.ccRecipients,
    order.bccRecipients,
  ]);
  expect(ordered.digest, "SEND_DIGEST_RECIPIENT_ORDER").toBe(sha256(sortedJson(input)));
});

test("a draft alone in its own thread is a new conversation: no replyThreadId is sent", async () => {
  const s = setup();
  const draftId = hallDraft(s);
  const draft = s.mailbox.drafts.get(draftId)!;
  draft.threadId = draft.messageId;
  const prepared = await prepareGmailSend(s.ctx, draftId);
  expect(prepared.payload.thread_id, "SEND_NEW_CONVERSATION").toBeNull();
  await prepared.execute(hooks().value);
  expect(
    Object.keys(s.writes()[0]!.params.arguments!),
    "SEND_NEW_CONVERSATION_NO_THREAD",
  ).not.toContain("replyThreadId");
});

test("the digest changes with every field sent and only with them", async () => {
  const digests = new Map<string, string>();
  const changes: [string, Partial<McpDraft>][] = [
    ["base", {}],
    ["to", { toRecipients: ["penelope@example.com", "eurycleia@example.com"] }],
    ["cc", { ccRecipients: [] }],
    ["bcc", { bccRecipients: ["mentor@example.com"] }],
    ["subject", { subject: "Re: The bow" }],
    ["body", { plaintextBody: "Keep them at the hall." }],
    ["thread", { threadId: SWINE }],
  ];
  for (const [name, over] of changes) {
    const s = setup();
    digests.set(name, (await prepareGmailSend(s.ctx, hallDraft(s, over))).digest);
  }
  expect(new Set(digests.values()).size, "SEND_DIGEST_PER_FIELD").toBe(digests.size);
  // The same fields from another draft, or read again, are the same input.
  const s = setup();
  expect((await prepareGmailSend(s.ctx, hallDraft(s))).digest, "SEND_DIGEST_SAME_INPUT").toBe(
    digests.get("base")!,
  );
});

test("a draft send_message cannot carry exactly refuses before any card, and nothing is sent", async () => {
  const atLimit = "\u{1F6F6}".repeat(GMAIL_LIMITS.draftBodyChars);
  for (const [name, over, reason] of [
    ["html", { htmlBody: "<p>Keep the suitors at the hall.</p>" }, "send_draft_has_html"],
    ["whitespace-only html", { htmlBody: " \n\t " }, "send_draft_has_html"],
    ["attachments", { attachmentIds: ["map"] }, "send_draft_has_attachments"],
    ["body over the bound", { plaintextBody: `${atLimit}x` }, "send_body_too_large"],
    [
      "body the input refuses",
      { plaintextBody: "Keep the suitors\u0007 at the hall." },
      "send_body_not_plain",
    ],
    [
      "two-line subject",
      { subject: "Re: The suitors\r\nBcc: suitor@example.com" },
      "send_header_unreadable",
    ],
    ["unreadable recipient", { toRecipients: ["penelope at the loom"] }, "send_header_unreadable"],
    ["no sender", { sender: undefined }, "send_header_unreadable"],
    ["another sender", { sender: "telemachus@example.com" }, "send_from_not_account"],
    [
      "another sender, named as the account",
      { sender: '"odysseus@example.com" <suitor@ithaca.example>' },
      "send_from_not_account",
    ],
    [
      "a display name",
      { toRecipients: ["Penelope <penelope@example.com>"] },
      "send_address_not_plain",
    ],
    [
      "display-name spoofing",
      { bccRecipients: ['"telemachus@example.com" <suitor@ithaca.example>'] },
      "send_address_not_plain",
    ],
    ["no To", { toRecipients: [] }, "send_draft_no_to"],
  ] as const) {
    const s = setup();
    const draftId = hallDraft(s, over as never);
    await expect(prepareGmailSend(s.ctx, draftId), `SEND_REFUSES ${name}`).rejects.toMatchObject({
      error: { code: "draft_not_displayable", reason },
    });
    expect(s.writes(), `SEND_REFUSAL_SENDS_NOTHING ${name}`).toHaveLength(0);
  }
  // An HTML part only the message read shows, the draft read having none: refused the same way.
  const only = setup();
  const onlyId = hallDraft(only);
  const seeded = only.mailbox.drafts.get(onlyId)!;
  only.mailbox.script(`get_message ${seeded.messageId}`, {
    data: {
      id: seeded.messageId,
      threadId: seeded.threadId,
      labelIds: ["DRAFT"],
      sender: seeded.sender,
      subject: seeded.subject,
      plaintextBody: seeded.plaintextBody,
      htmlBody: " \n\t ",
    },
  });
  await expect(
    prepareGmailSend(only.ctx, onlyId),
    "SEND_REFUSES html in the message read only",
  ).rejects.toMatchObject({
    error: { code: "draft_not_displayable", reason: "send_draft_has_html" },
  });
  // Control: a body at the bound in astral code points is shown and sent whole.
  const s = setup();
  const prepared = await prepareGmailSend(s.ctx, hallDraft(s, { plaintextBody: atLimit }));
  expect(prepared.payload.message.body_text, "SEND_BODY_AT_BOUND").toBe(atLimit);
});

test("a send's recipients come from the draft's fields: a Bcc off the list and a display name that looks allowed both refuse", async () => {
  const s = setup();
  const prepared = await prepareGmailSend(
    s.ctx,
    hallDraft(s, { bccRecipients: ["suitor@ithaca.example"] }),
  );
  expect(
    [prepared.facts.recipients, prepared.facts.self_addresses],
    "SEND_FACTS_RECIPIENTS",
  ).toEqual([
    ["penelope@example.com", "telemachus@example.com", "suitor@ithaca.example"],
    [ACCOUNT],
  ]);
  const policy = (send_to: string[]): GooglePolicy => ({
    enabled: true,
    account: ACCOUNT,
    services: ["gmail"],
    modes: { read: "allow", reversible: "ask", irreversible: "ask" },
    operations: {},
    gmail: { send_to, max_recipients: 10, hidden_labels: [] },
    standalone: { reversible: "deny" },
    limits: { items_per_call: 25, reversible_per_turn: 25 },
  });
  const facts: GoogleDecisionFacts = {
    principal: "owner",
    posture: "interactive",
    tainted: false,
    routing: "allowed",
    card_available: true,
    turn_reversible_items: 0,
    ...prepared.facts,
  };
  const decide = (send_to: string[], over: Partial<GoogleDecisionFacts> = {}) =>
    decideGoogleCall(
      policy(send_to),
      { operation: "gmail.draft.send", input: { draft_id: prepared.payload.draft_id } },
      { ...facts, ...over },
    );
  expect(decide(["*@example.com"]), "SEND_BCC_OUTSIDE_LIST").toMatchObject({
    outcome: "refused",
    cause: "recipient_not_allowed",
  });
  expect(decide(["*@example.com", "suitor@ithaca.example"]).outcome, "SEND_LIST_COVERS_ALL").toBe(
    "needs_card",
  );
  expect(
    decide(["*@example.com", "*@ithaca.example"], {
      recipients: [...facts.recipients!, ...Array(8).fill("penelope@example.com")],
    }),
    "SEND_MAX_RECIPIENTS",
  ).toMatchObject({ outcome: "refused", cause: "too_many_recipients" });
  // Google's display name for an address is never a recipient: the card and the decision see the address alone.
  const named = setup();
  const draftId = named.mailbox.seedDraft({
    toRecipients: ["suitor@ithaca.example"],
    subject: "Re: The suitors",
    plaintextBody: "Come at dusk.",
  });
  const shown = await prepareGmailSend(named.ctx, draftId);
  expect(
    [shown.payload.message.to, shown.facts.recipients],
    "SEND_DISPLAY_NAME_GRANTS_NOTHING",
  ).toEqual([[plain("suitor@ithaca.example")], ["suitor@ithaca.example"]]);
  expect(
    decideGoogleCall(
      policy(["telemachus@example.com"]),
      { operation: "gmail.draft.send", input: { draft_id: draftId } },
      { ...facts, ...shown.facts },
    ),
  ).toMatchObject({ outcome: "refused", cause: "recipient_not_allowed" });
});

test("a send to a draft in a thread that carries a hidden label reads as missing, before anything else about it", async () => {
  const s = setup({}, {}, ["Label_12"]);
  // The loom's conversation carries the hidden label; the draft replies in it, with HTML that would otherwise refuse.
  const draftId = hallDraft(s, { threadId: LOOM, htmlBody: "<p>x</p>" });
  await expect(prepareGmailSend(s.ctx, draftId), "SEND_HIDDEN_THREAD").rejects.toMatchObject({
    error: { code: "not_found", reason: null },
  });
  expect(s.writes()).toHaveLength(0);
});

test("a send's outcome: refused before the request, refused by Google's confirmation, or failed after it went", async () => {
  // The final admission refuses: nothing is sent, and nothing was dispatched.
  let s = setup();
  let prepared = await prepareGmailSend(s.ctx, hallDraft(s));
  expect(
    await prepared.execute(hooks({ admit: () => DENIED }).value),
    "SEND_NOT_DISPATCHED",
  ).toEqual({ ok: false, error: DENIED, notDispatched: true });
  expect(s.mailbox.sent).toHaveLength(0);
  // Google asks to confirm and the call's own card allows it: Allow once, and one send.
  s = setup({ steps: { send_message: [{ result: prompt() }] } });
  prepared = await prepareGmailSend(s.ctx, hallDraft(s));
  expect(
    await prepared.execute(hooks({ confirm: () => null }).value),
    "SEND_CONFIRMED_ONCE",
  ).toMatchObject({ ok: true });
  expect([s.writes().length, s.mailbox.sent.length], "SEND_CONFIRMED_ONE_SEND").toEqual([2, 1]);
  // Google asks and the call is not allowed: nothing more goes, and Google ran nothing.
  s = setup({ steps: { send_message: [{ result: prompt() }] } });
  prepared = await prepareGmailSend(s.ctx, hallDraft(s));
  expect(await prepared.execute(hooks().value), "SEND_CONFIRMATION_DECLINED").toEqual({
    ok: false,
    error: DENIED,
    notDispatched: true,
  });
  expect([s.writes().length, s.mailbox.sent.length]).toEqual([1, 0]);
  // A failure after the request went: dispatched, never retried.
  s = setup({ steps: { send_message: [{ status: 503 }] } });
  prepared = await prepareGmailSend(s.ctx, hallDraft(s));
  const failed = await prepared.execute(hooks().value);
  expect(failed, "SEND_FAILED_AFTER_DISPATCH").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
  });
  expect("notDispatched" in failed, "SEND_FAILED_DISPATCHED").toBe(false);
  expect(s.writes(), "SEND_NEVER_RETRIED").toHaveLength(1);
  // Google answered without a message id: it may have sent.
  s = setup({ steps: { send_message: [{ data: { id: "" } }] } });
  prepared = await prepareGmailSend(s.ctx, hallDraft(s));
  expect(await prepared.execute(hooks().value), "SEND_UNCONFIRMED").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
  });
});

// ------------------------------------------------------------------ trash

test("a trash makes one trash_message call per message, after a pre-read of each, and records no inverse", async () => {
  const s = setup();
  const prepared = await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE, BOW] });
  expect(prepared.payload, "TRASH_PAYLOAD").toEqual({ message_ids: [HALL, SWINE, BOW] });
  expect([prepared.dispatches, prepared.facts], "TRASH_FACTS").toEqual([
    3,
    { items: 3, target_label_ids: ["INBOX", "STARRED", "UNREAD"] },
  ]);
  expect("inverse" in prepared, "TRASH_NO_INVERSE").toBe(false);
  const h = hooks();
  expect(await prepared.execute(h.value), "TRASH_RESULT").toEqual({
    ok: true,
    result: { message_ids: [HALL, SWINE, BOW] },
  });
  expect(
    s.writes().map((request) => [request.params.name, request.params.arguments]),
    "TRASH_ONE_CALL_PER_MESSAGE",
  ).toEqual([HALL, SWINE, BOW].map((id) => ["trash_message", { messageId: id }]));
  expect(h.seen.admits, "TRASH_ONE_ADMISSION_PER_CALL").toBe(3);
  for (const id of [HALL, SWINE, BOW])
    expect(s.mailbox.messages.get(id)!.labelIds).toContain("TRASH");
});

test("a trash whose second call fails stops there: the first is changed, the rest unchanged, and there is no inverse", async () => {
  const s = setup();
  s.mailbox.script(`trash_message ${SWINE}`, { status: 403 });
  const outcome = await (
    await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE, BOW] })
  ).execute(hooks().value);
  expect(outcome, "TRASH_PARTIAL").toEqual({
    ok: false,
    error: expect.objectContaining({ code: "forbidden" }),
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE, BOW],
        unknown_message_ids: [],
      },
    },
  });
  expect(
    s.writes().map((request) => request.params.arguments?.messageId),
    "TRASH_STOPS_AT_FIRST_FAILURE",
  ).toEqual([HALL, SWINE]);
  expect(s.mailbox.messages.get(BOW)!.labelIds).not.toContain("TRASH");
});

test("a trash call that may have run reports its message unknown, and one never sent leaves nothing dispatched", async () => {
  let s = setup();
  s.mailbox.script(`trash_message ${SWINE}`, { status: 503 });
  expect(
    await (
      await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE, BOW] })
    ).execute(hooks().value),
    "TRASH_UNKNOWN",
  ).toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [BOW],
        unknown_message_ids: [SWINE],
      },
    },
  });
  s = setup();
  expect(
    await (
      await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE] })
    ).execute(hooks({ admit: () => DENIED }).value),
    "TRASH_FIRST_NOT_DISPATCHED",
  ).toEqual({ ok: false, error: DENIED, notDispatched: true });
  expect(s.writes()).toHaveLength(0);
  // Google asks to confirm the second and the call is not allowed: it ran nothing, so that message is unchanged.
  s = setup();
  s.mailbox.script(`trash_message ${SWINE}`, { result: prompt() });
  expect(
    await (
      await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE, BOW] })
    ).execute(hooks().value),
    "TRASH_DECLINED_UNCHANGED",
  ).toMatchObject({
    ok: false,
    error: DENIED,
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE, BOW],
        unknown_message_ids: [],
      },
    },
  });
});

test("a trash refused after an earlier call moved a message says no further changes were made, and keeps what moved (#5563)", async () => {
  const STALE: GoogleError = {
    code: "policy_denied",
    reason: "safety_changed",
    message:
      "Safety changed before dispatch. Nothing was changed; call again for a fresh decision.",
  };
  const s = setup();
  let calls = 0;
  const outcome = await (
    await prepareGmailTrash(s.ctx, { message_ids: [HALL, SWINE, BOW] })
  ).execute(hooks({ admit: () => (++calls === 2 ? STALE : null) }).value);
  expect(outcome, "TRASH_LATER_REFUSAL_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "safety_changed" },
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE, BOW],
        unknown_message_ids: [],
      },
    },
  });
  expect((outcome as { error: GoogleError }).error.message, "TRASH_LATER_REFUSAL_NO_FURTHER").toBe(
    "Safety changed before dispatch. No further changes were made; call again for a fresh decision.",
  );
  // A first call refused, or one that went and failed, moved nothing: the caller's words stand.
  const t = setup();
  expect(
    await (
      await prepareGmailTrash(t.ctx, { message_ids: [HALL, SWINE] })
    ).execute(hooks({ admit: () => STALE }).value),
    "TRASH_FIRST_REFUSAL_KEEPS_ITS_WORDS",
  ).toEqual({ ok: false, error: STALE, notDispatched: true });
  const u = setup();
  const sent = {
    ...u.ctx,
    client: {
      ...u.client,
      write: (async () => ({ ok: false, dispatched: true, error: STALE })) as typeof u.client.write,
    },
  };
  expect(
    await (await prepareGmailTrash(sent, { message_ids: [HALL, SWINE] })).execute(hooks().value),
    "TRASH_FIRST_CALL_KEEPS_ITS_WORDS",
  ).toEqual({
    ok: false,
    error: STALE,
    partial: {
      result: {
        changed_message_ids: [],
        unchanged_message_ids: [HALL, SWINE],
        unknown_message_ids: [],
      },
    },
  });
});

test("a trash refuses a hidden target or a target in a hidden thread as missing, and a thread target past 25 messages, before any call", async () => {
  // A message carrying a hidden label.
  let s = setup({}, {}, ["Label_12"]);
  await expect(
    prepareGmailTrash(s.ctx, { message_ids: [HALL, LOOM] }),
    "TRASH_HIDDEN_LABEL",
  ).rejects.toMatchObject({ error: { code: "not_found", reason: null } });
  // A message whose thread holds another message carrying a hidden label.
  s = setup({}, {}, ["Label_13"]);
  const swine = s.mailbox.messages.get(SWINE)!;
  swine.threadId = HALL;
  swine.labelIds = ["Label_13"];
  await expect(
    prepareGmailTrash(s.ctx, { message_ids: [HALL] }),
    "TRASH_HIDDEN_THREAD",
  ).rejects.toMatchObject({ error: { code: "not_found", reason: null } });
  expect(s.writes()).toHaveLength(0);
  // A thread target resolves to its messages, at most 25.
  s = setup();
  for (let i = 0; i < 25; i++)
    s.mailbox.messages.set(`19a0c3d2e4f5${(0x0a00 + i).toString(16)}`, {
      id: `19a0c3d2e4f5${(0x0a00 + i).toString(16)}`,
      threadId: HALL,
      labelIds: ["INBOX"],
    });
  await expect(
    prepareGmailTrash(s.ctx, { thread_ids: [HALL] }),
    "TRASH_THREAD_LIMIT",
  ).rejects.toMatchObject({ error: { code: "policy_denied", reason: "items_per_call" } });
  s = setup();
  expect(
    (await prepareGmailTrash(s.ctx, { thread_ids: [HALL] })).payload,
    "TRASH_THREAD_RESOLVED",
  ).toEqual({ message_ids: [HALL] });
  expect(s.writes()).toHaveLength(0);
});

test("a trash refuses a draft's message, by id or in a thread, before any call, and a hidden draft still reads as missing", async () => {
  let s = setup();
  const draftMessage = s.mailbox.drafts.get(hallDraft(s))!.messageId!;
  await expect(
    prepareGmailTrash(s.ctx, { message_ids: [HALL, draftMessage] }),
    "TRASH_REFUSES_DRAFT_MESSAGE",
  ).rejects.toMatchObject({ error: { code: "policy_denied", reason: "draft_message" } });
  await expect(
    prepareGmailTrash(s.ctx, { thread_ids: [HALL] }),
    "TRASH_REFUSES_THREAD_WITH_DRAFT",
  ).rejects.toMatchObject({ error: { code: "policy_denied", reason: "draft_message" } });
  expect(s.writes(), "TRASH_DRAFT_NOTHING_SENT").toHaveLength(0);
  // A draft whose thread holds a hidden message reads as missing, not as a draft.
  s = setup({}, {}, ["Label_13"]);
  const swine = s.mailbox.messages.get(SWINE)!;
  swine.threadId = HALL;
  swine.labelIds = ["Label_13"];
  const hidden = s.mailbox.drafts.get(hallDraft(s))!.messageId!;
  await expect(
    prepareGmailTrash(s.ctx, { message_ids: [hidden] }),
    "TRASH_HIDDEN_DRAFT_MISSING",
  ).rejects.toMatchObject({ error: { code: "not_found", reason: null } });
});
