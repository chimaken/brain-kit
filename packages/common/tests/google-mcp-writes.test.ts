/**
 * The reversible Gmail writes over the MCP write tools (#4213, #4211 scope 6):
 * the write tools' strict codecs and catalog check, the client's single
 * admission and Google's confirmation, the draft composer's unit, the modify
 * that stops at a failed call, and the update refusals `update_draft`'s merge
 * semantics force. Offline: the fake MCP server and a hand-written mailbox.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createGoogleMcpClient,
  gmailBodyLength,
  gmailWriteConfirmation,
  prepareGmailDraft,
  prepareGmailModify,
  type GmailUndoUnavailable,
  type GmailWriteHooks,
  type GoogleMcpOptions,
  type McpDraft,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  classifyGoogleCall,
  GMAIL_DRAFT_INPUT,
  GMAIL_LIMITS,
  type GmailDraftInput,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import { GoogleTokenError } from "@schlessera/brain-common/internal/google-token";
import { inputFor, readCatalog, type McpWriteTool } from "../src/google/mcp/tools.js";
import { outputs } from "../src/google/mcp/codecs.js";
import {
  fakeMcp,
  fixture,
  prompt,
  type Listed,
  type Scenario,
  type Step,
} from "./support/google-mcp.js";
import { ACCOUNT, BOW, HALL, LOOM, SWINE, ithacaMailbox } from "./support/google-mcp-mailbox.js";

const open: ReturnType<typeof fakeMcp>[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.stop()));
});
function setup(scenario: Scenario = {}, options: Partial<GoogleMcpOptions> = {}) {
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
  const ctx = {
    client,
    account: ACCOUNT,
    hiddenLabels: [] as string[],
    signal: new AbortController().signal,
  };
  const writes = () =>
    fake.requests.filter((request) =>
      ["update_message_labels", "create_draft", "update_draft"].includes(request.params.name ?? ""),
    );
  return { fake, mailbox, client, ctx, writes };
}
/** Hooks that admit every call and confirm nothing unless told to. */
function hooks(over: Partial<GmailWriteHooks> = {}) {
  const seen = {
    admits: 0,
    checks: 0,
    confirms: [] as unknown[],
    answers: 0,
    unanswered: [] as unknown[],
    unsent: [] as unknown[],
    changed: [] as string[],
  };
  const value: GmailWriteHooks = {
    admit: (credential) => {
      seen.admits++;
      return over.admit ? over.admit(credential) : null;
    },
    check: () => {
      seen.checks++;
      return over.check ? over.check() : null;
    },
    changed: async (id) => {
      seen.changed.push(id);
      if (over.changed) await over.changed(id);
    },
    confirm: (request) => {
      seen.confirms.push(request);
      return over.confirm ? over.confirm(request) : DENIED;
    },
    answer: () => {
      seen.answers++;
      return over.answer ? over.answer() : null;
    },
    unanswered: (request) => {
      seen.unanswered.push(request);
    },
    unsent: (failure) => {
      seen.unsent.push(failure);
    },
  };
  return { value, seen };
}
/** A hand-written expected fingerprint: the sha256 of a draft's fields as the test writes them out, never the production function. */
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const DENIED: GoogleError = {
  code: "approval_denied",
  reason: "confirmation_not_shown",
  message: "Not shown.",
};
const freshTools = () => structuredClone(fixture.tools) as Listed[];

// ------------------------------------------------------------------ codecs

test("write codecs send plain addresses only, never htmlBody or attachments, and create_draft always disables the signature", () => {
  const create = inputFor("create_draft");
  const base = {
    to: ["penelope@example.com"],
    subject: "Ithaca",
    body: "The ship is ready.",
    includeSignature: false,
  };
  expect(create.safeParse(base).success, "WRITE_CODEC_CREATE_ACCEPTS").toBe(true);
  for (const [name, input] of [
    ["display name", { ...base, to: ["Penelope <penelope@example.com>"] }],
    ["html body", { ...base, htmlBody: "<p>The ship</p>" }],
    ["attachments", { ...base, attachments: [{ filename: "map.txt", content: "SXRoYWNh" }] }],
    ["signature", { ...base, includeSignature: true }],
    ["no signature flag", { to: base.to, subject: base.subject, body: base.body }],
    ["empty list", { ...base, cc: [] }],
  ] as const)
    expect(create.safeParse(input).success, `WRITE_CODEC_CREATE_REFUSES ${name}`).toBe(false);
  const update = inputFor("update_draft");
  expect(
    update.safeParse({ draftId: "r-1234567890123456789", body: "Updated." }).success,
    "WRITE_CODEC_UPDATE_ACCEPTS",
  ).toBe(true);
  for (const [name, input] of [
    ["only the id", { draftId: "r-1234567890123456789" }],
    ["empty body", { draftId: "r-1234567890123456789", body: "" }],
    ["empty subject", { draftId: "r-1234567890123456789", subject: "" }],
    ["empty recipients", { draftId: "r-1234567890123456789", to: [] }],
    ["attachments", { draftId: "r-1234567890123456789", body: "x", attachments: [] }],
    ["html body", { draftId: "r-1234567890123456789", htmlBody: "<p>x</p>" }],
  ] as const)
    expect(update.safeParse(input).success, `WRITE_CODEC_UPDATE_REFUSES ${name}`).toBe(false);
  const labels = inputFor("update_message_labels");
  expect(labels.safeParse({ messageId: HALL, removeLabelIds: ["INBOX"] }).success).toBe(true);
  for (const input of [
    { messageId: HALL },
    { messageId: HALL, addLabelIds: ["TRASH"] },
    { messageId: HALL, removeLabelIds: ["SPAM"] },
    { messageId: HALL, addLabelIds: [] },
  ])
    expect(
      labels.safeParse(input).success,
      `WRITE_CODEC_LABELS_REFUSES ${JSON.stringify(input)}`,
    ).toBe(false);
  // Results, hand-written from the public reference's output schemas.
  expect(outputs.update_message_labels.parse({ messageId: HALL, labelIds: ["UNREAD"] })).toEqual({
    messageId: HALL,
    labelIds: ["UNREAD"],
  });
  expect(
    outputs.create_draft.parse({
      id: "r-1234567890123456789",
      threadId: HALL,
      viewUrl: "https://example.com/ithaca",
    }).id,
  ).toBe("r-1234567890123456789");
  expect(
    outputs.update_draft.safeParse({ threadId: HALL }).success,
    "WRITE_CODEC_DRAFT_RESULT_NEEDS_ID",
  ).toBe(false);
});

test("every subject and body sent to Google meets the tool input's text rules at the codec, whoever composed it", async () => {
  const create = inputFor("create_draft"),
    update = inputFor("update_draft");
  const base = {
    to: ["penelope@example.com"],
    subject: "Ithaca",
    body: "The ship is ready.",
    includeSignature: false,
  };
  const draftId = "r-1234567890123456789";
  for (const [name, subject] of [
    ["CRLF", "Re: Ithaca\r\nBcc: other@example.com"],
    ["LF", "Ithaca\nat dawn"],
    ["C1 next line", "Ithaca\u0085"],
    ["line separator", "Ithaca\u2028"],
    ["bidi override", "Ithaca\u202e"],
    ["unpaired surrogate", "Ithaca\ud800"],
    ["blank", "   "],
  ] as const) {
    expect(
      create.safeParse({ ...base, subject }).success,
      `CODEC_SUBJECT_ONE_LINE create ${name}`,
    ).toBe(false);
    expect(
      update.safeParse({ draftId, subject }).success,
      `CODEC_SUBJECT_ONE_LINE update ${name}`,
    ).toBe(false);
  }
  for (const [name, body] of [
    ["NUL", "The ship\u0000"],
    ["bare CR", "The ship\rsails"],
    ["escape", "\u001b[31mThe ship"],
    ["bidi isolate", "The ship\u2066"],
    ["unpaired surrogate", "The ship\udc00"],
  ] as const) {
    expect(create.safeParse({ ...base, body }).success, `CODEC_BODY_PLAIN create ${name}`).toBe(
      false,
    );
    expect(update.safeParse({ draftId, body }).success, `CODEC_BODY_PLAIN update ${name}`).toBe(
      false,
    );
  }
  // Control: a one-line subject and a multi-line plain body with a tab pass.
  expect(
    create.safeParse({
      ...base,
      subject: "Re: Ithaca \u{1F6F6}",
      body: "The ship is ready.\r\nWe sail at dawn.\n\tOdysseus",
    }).success,
    "CODEC_TEXT_ACCEPTS",
  ).toBe(true);
});

test("a reply's subject and a forward's quote come from Google's text, and refuse before any write when they break the text rules", async () => {
  // A reply's subject comes from Google: one the card could not show as one line refuses before any write.
  const s = setup();
  s.mailbox.messages.get(HALL)!.subject = "Ithaca\r\nBcc: other@example.com";
  await expect(
    prepareGmailDraft(
      s.ctx,
      { action: "reply", message_id: HALL, body: "I am coming home." },
      { createdByBrainKit: false, fingerprint: null },
    ),
    "REPLY_SUBJECT_ONE_LINE",
  ).rejects.toMatchObject({ error: { code: "draft_not_displayable" } });
  // A forward sends Google's text in the body the host composes: a control character there refuses too.
  s.mailbox.messages.get(SWINE)!.plaintextBody = "The swine \u0007are safe.";
  await expect(
    prepareGmailDraft(
      s.ctx,
      {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Ithaca",
        body: "See below.",
        quote_message_id: SWINE,
      },
      { createdByBrainKit: false, fingerprint: null },
    ),
    "FORWARD_BODY_PLAIN",
  ).rejects.toMatchObject({ error: { code: "draft_not_displayable" } });
  expect(s.writes()).toHaveLength(0);
});

test("a live write schema the codec cannot meet makes only that tool unavailable", async () => {
  const listed = (tool: string) =>
    [...readCatalog("gmail", freshTools()).keys()].includes(tool as never);
  for (const tool of ["update_message_labels", "create_draft", "update_draft"])
    expect(listed(tool), `WRITE_CATALOG_ACCEPTS ${tool}`).toBe(true);
  for (const change of [
    "narrow items",
    "few items",
    "list header",
    "scalar list",
    "extra required",
  ] as const) {
    const tools = freshTools();
    const create = tools.find((tool) => tool.name === "create_draft")!;
    const to = create.inputSchema.properties!.to as Record<string, unknown>;
    if (change === "narrow items") to.items = { type: "string", maxLength: 8 };
    if (change === "few items") to.maxItems = 2;
    if (change === "list header") to["x-mcp-header"] = "To";
    if (change === "scalar list") create.inputSchema.properties!.to = { type: "string" };
    if (change === "extra required") create.inputSchema.required = ["fromAddress"];
    const catalog = readCatalog("gmail", tools);
    expect(catalog.has("create_draft"), `WRITE_CATALOG_REFUSES ${change}`).toBe(false);
    expect(
      catalog.has("update_draft") && catalog.has("get_draft"),
      `WRITE_CATALOG_KEEPS_OTHERS ${change}`,
    ).toBe(true);
    const { client, writes } = setup({ tools });
    const h = hooks();
    const answer = await client.write(
      "create_draft",
      { to: ["penelope@example.com"], subject: "Ithaca", body: "x", includeSignature: false },
      new AbortController().signal,
      h.value,
    );
    expect(answer, `WRITE_CATALOG_MISMATCH ${change}`).toMatchObject({
      ok: false,
      dispatched: false,
      error: { code: "transport_incompatible", reason: "catalog_mismatch" },
    });
    expect([h.seen.admits, writes().length]).toEqual([0, 0]);
    expect((await client.execute("gmail.labels.list", {})).ok, "WRITE_CATALOG_READS_STAND").toBe(
      true,
    );
  }
});

// ------------------------------------------------------------------ the client's write

test("a write's final admission runs once, after the token, before the request; a refusal sends nothing", async () => {
  let tokens = 0;
  const { client, writes } = setup(
    {},
    {
      accessToken: () => {
        tokens++;
        return "loom";
      },
    },
  );
  const refused: GoogleError = {
    code: "policy_denied",
    reason: "safety_changed",
    message: "Safety changed.",
  };
  const h = hooks({
    admit: () => {
      expect([tokens >= 2, writes().length], "WRITE_ADMIT_AFTER_TOKEN_BEFORE_SEND").toEqual([
        true,
        0,
      ]);
      return refused;
    },
  });
  expect(
    await client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
    "WRITE_ADMISSION_REFUSED",
  ).toEqual({ ok: false, error: refused, dispatched: false });
  expect([h.seen.admits, writes().length], "WRITE_ADMISSION_REFUSAL_SENDS_NOTHING").toEqual([1, 0]);
  const allowed = hooks();
  expect(
    await client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      allowed.value,
    ),
  ).toEqual({ ok: true, value: { messageId: HALL, labelIds: ["UNREAD"] } });
  expect([allowed.seen.admits, writes().length]).toEqual([1, 1]);
});

test("a write's final admission is told the credential its request's token was issued under, and none for a bare token (#5563)", async () => {
  for (const [token, credential] of [
    [{ token: "loom", credential: "ithaca-1" }, "ithaca-1"],
    ["loom", null],
    [{ token: "loom", credential: 7 }, null],
  ] as const) {
    const { client } = setup({}, { accessToken: () => token as never });
    const named: Array<string | null> = [];
    const h = hooks();
    expect(
      await client.write(
        "update_message_labels",
        { messageId: HALL, removeLabelIds: ["INBOX"] },
        new AbortController().signal,
        {
          ...h.value,
          admit: (used) => {
            named.push(used);
            return null;
          },
        },
      ),
      `WRITE_ADMIT_TOKEN_ACCEPTED ${JSON.stringify(token)}`,
    ).toMatchObject({ ok: true });
    expect(named, `WRITE_ADMIT_NAMES_CREDENTIAL ${JSON.stringify(token)}`).toEqual([credential]);
  }
});

test("Google's confirmation of a write is answered Allow once only when the caller allows it, and its text never reaches the caller", async () => {
  // Allowed: the continuation carries the request state and Allow once; the write then runs.
  let s = setup({ steps: { update_message_labels: [{ result: prompt() }] } });
  let h = hooks({ confirm: () => null });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
  ).toMatchObject({ ok: true, value: { messageId: HALL } });
  // The request it names is this client's own, as sent (#4217); Google's dialog text never reaches the caller.
  expect(h.seen.confirms, "WRITE_CONFIRMATION_NAMES_ITS_REQUEST").toEqual([
    {
      tool: "update_message_labels",
      arguments: { messageId: HALL, removeLabelIds: ["INBOX"] },
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
    },
  ]);
  expect(JSON.stringify(h.seen.confirms), "WRITE_CONFIRMATION_METADATA_ONLY").not.toContain(
    "Penelope waits at the loom",
  );
  expect(
    s.writes().map((request) => request.params.inputResponses ?? null),
    "WRITE_CONFIRMATION_ALLOW_ONCE",
  ).toEqual([
    null,
    { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
  ]);
  expect(s.writes()[1]!.params.requestState).toBe(" loom / 12 ");
  expect([h.seen.admits, h.seen.answers], "WRITE_CONFIRMATION_ANSWER_CHECKED").toEqual([1, 1]);
  // The arguments it hands the caller are a copy: the answer resends the request as it was sent.
  s = setup({ steps: { update_message_labels: [{ result: prompt() }] } });
  h = hooks({
    confirm: (request) => {
      (request.arguments as { messageId: string }).messageId = LOOM;
      return null;
    },
  });
  await s.client.write(
    "update_message_labels",
    { messageId: HALL, removeLabelIds: ["INBOX"] },
    new AbortController().signal,
    h.value,
  );
  expect(
    s.writes().map((request) => request.params.arguments?.messageId),
    "WRITE_CONFIRMATION_ARGUMENTS_COPIED",
  ).toEqual([HALL, HALL]);
  // Declined: nothing more goes to Google, and the write did not run.
  s = setup({ steps: { update_message_labels: [{ result: prompt() }] } });
  h = hooks();
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
    "WRITE_CONFIRMATION_DENIED",
  ).toEqual({ ok: false, error: DENIED, dispatched: false });
  expect([s.writes().length, h.seen.answers]).toEqual([1, 0]);
  expect(s.mailbox.messages.get(HALL)!.labelIds).toContain("INBOX");
  // The last check before the answer refuses: it is withheld.
  s = setup({ steps: { update_message_labels: [{ result: prompt() }] } });
  h = hooks({ confirm: () => null, answer: () => DENIED });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
    "WRITE_CONFIRMATION_ANSWER_WITHHELD",
  ).toEqual({ ok: false, error: DENIED, dispatched: false });
  expect(s.writes()).toHaveLength(1);
  // Asked again after Allow once: the write may have run.
  s = setup({ steps: { update_message_labels: [{ result: prompt() }, { result: prompt() }] } });
  h = hooks({ confirm: () => null });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
  ).toMatchObject({
    ok: false,
    dispatched: true,
    error: { code: "outcome_unknown", reason: "confirmation_repeated" },
  });
  expect(s.writes()).toHaveLength(2);
  // No Allow once offered: declined without asking.
  s = setup({ steps: { update_message_labels: [{ result: prompt(["DENY_ONCE"]) }] } });
  h = hooks({ confirm: () => null });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
  ).toMatchObject({ ok: false, dispatched: false, error: { code: "approval_denied" } });
  expect(s.writes()).toHaveLength(1);
});

test("a confirmation the client declines itself, unreadable or asked again after Allow once, is reported as metadata only", async () => {
  let s = setup({
    steps: {
      update_message_labels: [
        { result: prompt() },
        { result: prompt(["ALLOW_ONCE", "DENY_ONCE"]) },
      ],
    },
  });
  let h = hooks({ confirm: () => null });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
  ).toMatchObject({
    ok: false,
    dispatched: true,
    error: { code: "outcome_unknown", reason: "confirmation_repeated" },
  });
  expect(h.seen.unanswered, "CONFIRMATION_REPEATED_REPORTED").toEqual([
    {
      tool: "update_message_labels",
      choices: ["ALLOW_ONCE", "DENY_ONCE"],
      reason: "confirmation_repeated",
    },
  ]);
  for (const [name, result] of [
    ["no form", { resultType: "input_required", requestState: " loom / 12 ", content: [] }],
    ["tool error", { ...prompt(), isError: true }],
  ] as const) {
    s = setup({ steps: { update_message_labels: [{ result }] } });
    h = hooks({ confirm: () => null });
    expect(
      await s.client.write(
        "update_message_labels",
        { messageId: HALL, removeLabelIds: ["INBOX"] },
        new AbortController().signal,
        h.value,
      ),
    ).toMatchObject({
      ok: false,
      dispatched: false,
      error: { code: "approval_denied", reason: "confirmation_unreadable" },
    });
    expect(
      [h.seen.confirms.length, h.seen.unanswered],
      `CONFIRMATION_UNREADABLE_REPORTED ${name}`,
    ).toEqual([
      0,
      [{ tool: "update_message_labels", choices: [], reason: "confirmation_unreadable" }],
    ]);
    expect(JSON.stringify(h.seen.unanswered)).not.toContain("Penelope waits");
  }
});

test("an allowed confirmation whose answer never leaves did not run: cancelled or a credential failure before it is sent", async () => {
  // Discovery, the write, then the continuation each take a token: the third is the answer's.
  for (const [name, fail, error] of [
    [
      "cancelled",
      (controller: AbortController) => {
        controller.abort();
      },
      { code: "upstream_error", reason: "cancelled" },
    ],
    [
      "credential",
      () => {
        throw new GoogleTokenError("refresh_refused");
      },
      { code: "unavailable", reason: "refresh_refused" },
    ],
  ] as const) {
    const controller = new AbortController();
    let tokens = 0;
    const s = setup(
      { steps: { update_message_labels: [{ result: prompt() }] } },
      {
        accessToken: () => {
          if (++tokens === 3) fail(controller);
          return "loom";
        },
      },
    );
    const h = hooks({ confirm: () => null });
    const answer = await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      controller.signal,
      h.value,
    );
    expect(answer, `CONFIRMATION_UNSENT_NOT_DISPATCHED ${name}`).toMatchObject({
      ok: false,
      dispatched: false,
      error,
    });
    expect([s.writes().length, h.seen.answers], `CONFIRMATION_UNSENT_NOTHING_SENT ${name}`).toEqual(
      [1, 0],
    );
    expect(h.seen.unsent, `CONFIRMATION_UNSENT_REPORTED ${name}`).toEqual([
      expect.objectContaining(error),
    ]);
    expect(s.mailbox.messages.get(HALL)!.labelIds).toContain("INBOX");
  }
  // Control: a continuation that left and then failed may have run, and was sent, so nothing is reported unsent.
  const s = setup({ steps: { update_message_labels: [{ result: prompt() }, { status: 503 }] } });
  const h = hooks({ confirm: () => null });
  expect(
    await s.client.write(
      "update_message_labels",
      { messageId: HALL, removeLabelIds: ["INBOX"] },
      new AbortController().signal,
      h.value,
    ),
    "CONFIRMATION_SENT_THEN_FAILED",
  ).toMatchObject({
    ok: false,
    dispatched: true,
    error: { code: "outcome_unknown", reason: "transient_http" },
  });
  expect(
    [s.writes().length, h.seen.answers, h.seen.unsent],
    "CONFIRMATION_SENT_NOT_UNSENT",
  ).toEqual([2, 1, []]);
});

test("a modify whose confirmed answer never leaves stops there: that message is unchanged, not unknown, and only earned inverses stay", async () => {
  /** A modify whose `prompted` message Google asks to confirm; the turn ends while the allowed answer waits for its token. */
  async function cancelledAnswer(ids: string[], prompted: string) {
    const controller = new AbortController();
    let armed = false;
    const s = setup(
      {},
      {
        accessToken: () => {
          if (armed) controller.abort();
          return "loom";
        },
      },
    );
    s.mailbox.script(`update_message_labels ${prompted}`, { result: prompt() });
    const prepared = await prepareGmailModify(
      { ...s.ctx, signal: controller.signal },
      { message_ids: ids, remove_label_ids: ["INBOX"] },
    );
    const outcome = await prepared.execute(
      hooks({
        confirm: () => {
          armed = true;
          return null;
        },
      }).value,
    );
    return { s, outcome };
  }
  const { s, outcome } = await cancelledAnswer([HALL, SWINE, BOW], SWINE);
  expect(outcome, "MODIFY_UNSENT_UNCHANGED").toMatchObject({
    ok: false,
    error: { reason: "cancelled" },
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE, BOW],
        unknown_message_ids: [],
      },
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
        unknown_message_ids: [],
      },
    },
  });
  expect(
    s
      .writes()
      .map((request) => [
        request.params.arguments?.messageId,
        request.params.inputResponses ?? null,
      ]),
    "MODIFY_UNSENT_NO_ANSWER",
  ).toEqual([
    [HALL, null],
    [SWINE, null],
  ]);
  expect(s.mailbox.messages.get(SWINE)!.labelIds).toContain("INBOX");
  // On the first message nothing changed at all, so nothing was dispatched.
  expect(
    (await cancelledAnswer([HALL], HALL)).outcome,
    "MODIFY_FIRST_UNSENT_NOT_DISPATCHED",
  ).toMatchObject({ ok: false, error: { reason: "cancelled" }, notDispatched: true });
});

test("a write that fails after it was sent is never retried, and its outcome is unknown", async () => {
  for (const [step, code, reason] of [
    [{ status: 503 }, "outcome_unknown", "transient_http"],
    [{ result: { isError: true } }, "upstream_error", "tool_error"],
    [{ data: { labelIds: ["INBOX"] } }, "outcome_unknown", "unexpected_shape"],
    [{ status: 403 }, "forbidden", "http_403"],
  ] as const) {
    const s = setup({ steps: { update_message_labels: [step] } });
    expect(
      await s.client.write(
        "update_message_labels",
        { messageId: HALL, removeLabelIds: ["INBOX"] },
        new AbortController().signal,
        hooks().value,
      ),
      `WRITE_NO_RETRY ${reason}`,
    ).toMatchObject({ ok: false, dispatched: true, error: { code, reason } });
    expect(s.writes()).toHaveLength(1);
  }
});

/** Every write tool, with an input its codec takes against the mailbox (#4657 scope 5). */
const WRITE_CALLS: Array<
  [McpWriteTool, (mailbox: ReturnType<typeof ithacaMailbox>) => Record<string, unknown>]
> = [
  ["update_message_labels", () => ({ messageId: HALL, removeLabelIds: ["INBOX"] })],
  [
    "create_draft",
    () => ({
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
      includeSignature: false,
    }),
  ],
  [
    "update_draft",
    (mailbox) => ({ draftId: mailbox.seedDraft(), body: "The ship sails at dawn." }),
  ],
  [
    "send_message",
    () => ({
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
      includeSignature: false,
    }),
  ],
  ["trash_message", () => ({ messageId: HALL })],
];
/** What can follow a write's request: none of it sends that request again, a 401 or 403 included (#4657 scope 3). */
const AFTER_REQUEST: Array<{
  what: string;
  step?: Step;
  drop?: true;
  options?: Partial<GoogleMcpOptions>;
  code: string;
  reason: string;
}> = [
  {
    what: "accepted with its response dropped",
    drop: true,
    code: "outcome_unknown",
    reason: "connection",
  },
  {
    what: "no answer before its deadline",
    step: { wait: new Promise<void>(() => {}) },
    options: { timeoutMs: 100 },
    code: "outcome_unknown",
    reason: "timeout",
  },
  { what: "a 500", step: { status: 500 }, code: "outcome_unknown", reason: "transient_http" },
  { what: "a 408", step: { status: 408 }, code: "outcome_unknown", reason: "transient_http" },
  {
    what: "a stream that ends without a result",
    step: { stream: ["event: message\n", 'data: {"jsonrpc":"2.0","result":'] },
    code: "outcome_unknown",
    reason: "invalid_json",
  },
  {
    what: "a 401 whose credential holds a fresh token",
    step: { status: 401 },
    options: { onInvalidToken: () => false },
    code: "unavailable",
    reason: "token_rejected",
  },
  {
    what: "a 401 whose credential is revoked",
    step: { status: 401 },
    code: "unavailable",
    reason: "revoked",
  },
  { what: "a 403", step: { status: 403 }, code: "forbidden", reason: "http_403" },
  { what: "a 429", step: { status: 429 }, code: "rate_limited", reason: "http_429" },
];
for (const [tool, input] of WRITE_CALLS)
  test(`${tool} makes exactly one request whatever follows it, and nothing after it (#4657)`, async () => {
    for (const { what, step, drop, options, code, reason } of AFTER_REQUEST) {
      const mailbox = ithacaMailbox();
      const fake = fakeMcp({ respond: mailbox.respond, steps: step ? { [tool]: [step] } : {} });
      open.push(fake);
      // Every request the client makes, in order; a dropped response is lost after Google ran the request.
      const fetched: string[] = [];
      const client = createGoogleMcpClient({
        server: "gmail",
        account: ACCOUNT,
        accessToken: () => "loom",
        onInvalidToken: () => true,
        ...options,
        fetch: async (url, init) => {
          const name = new Headers(init.headers).get("mcp-name") ?? "tools/list";
          fetched.push(`${init.method ?? "GET"} ${name}`);
          const response = await fake.fetch(url, init);
          if (!drop || name !== tool) return response;
          await response.body?.cancel();
          throw new TypeError("The connection was reset");
        },
      });
      const h = hooks();
      const answer = await client.write(
        tool,
        input(mailbox) as never,
        new AbortController().signal,
        h.value,
      );
      expect(
        [fetched.filter((entry) => entry === `POST ${tool}`).length, fetched.at(-1), h.seen.admits],
        `SINGLE_ATTEMPT_ONE_REQUEST ${tool} ${what}`,
      ).toEqual([1, `POST ${tool}`, 1]);
      expect(answer, `SINGLE_ATTEMPT_ANSWER ${tool} ${what}`).toMatchObject({
        ok: false,
        dispatched: true,
        error: { code, reason },
      });
    }
  });

test("the host answers Google's confirmation only for this call's own approved, unedited card", () => {
  expect(
    gmailWriteConfirmation({ admission: "card", card: { answer: "allow", edited: false } }),
    "CONFIRMATION_APPROVED_CARD",
  ).toEqual({ allow: true });
  expect(
    gmailWriteConfirmation({ admission: "card", card: { answer: "allow", edited: true } }),
    "CONFIRMATION_EDITED",
  ).toEqual({ allow: false, reason: "edited" });
  expect(
    gmailWriteConfirmation({ admission: "card", card: { answer: "deny", edited: false } }),
    "CONFIRMATION_DECLINED",
  ).toEqual({ allow: false, reason: "declined" });
  for (const admission of ["policy", "remembered_approval", "session_allowance"] as const)
    expect(
      gmailWriteConfirmation({ admission, card: { answer: "allow", edited: false } }),
      `CONFIRMATION_CARD_LESS ${admission}`,
    ).toEqual({ allow: false, reason: "card_less" });
  expect(gmailWriteConfirmation({ admission: "card", card: null }), "CONFIRMATION_NO_CARD").toEqual(
    { allow: false, reason: "card_less" },
  );
});

// ------------------------------------------------------------------ modify

test("a three-message modify whose second call fails changes the first, keeps only its inverse, and reports the rest unchanged", async () => {
  const s = setup();
  s.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const prepared = await prepareGmailModify(s.ctx, {
    message_ids: [HALL, LOOM, SWINE],
    remove_label_ids: ["INBOX"],
  });
  expect(prepared.dispatches).toBe(3);
  expect(prepared.inverse.inverse, "MODIFY_INVERSE_PLANNED").toEqual({
    kind: "gmail.modify",
    changes: [HALL, LOOM, SWINE].map((id) => ({
      message_id: id,
      add_label_ids: ["INBOX"],
      remove_label_ids: [],
    })),
  });
  const h = hooks();
  const outcome = await prepared.execute(h.value);
  expect(outcome, "MODIFY_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [LOOM, SWINE],
        unknown_message_ids: [],
      },
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
        unknown_message_ids: [],
      },
    },
  });
  expect(
    s.writes().map((request) => request.params.arguments?.messageId),
    "MODIFY_STOPS_AT_FIRST_FAILURE",
  ).toEqual([HALL, LOOM]);
  expect([s.mailbox.messages.get(HALL)!.labelIds, s.mailbox.messages.get(SWINE)!.labelIds]).toEqual(
    [["UNREAD"], ["INBOX", "STARRED"]],
  );
  expect(h.seen.admits, "MODIFY_ONE_ADMISSION_PER_CALL").toBe(2);
});

test("a modify records each message Google confirmed before its next call, and a failed record stops it there (#5520)", async () => {
  let s = setup();
  // Each record, with how many writes Google had received when it was made.
  const order: [string, number][] = [];
  const outcome = await (
    await prepareGmailModify(s.ctx, {
      message_ids: [HALL, LOOM, SWINE],
      remove_label_ids: ["INBOX"],
    })
  ).execute(
    hooks({
      changed: async (id) => {
        order.push([id, s.writes().length]);
      },
    }).value,
  );
  expect(outcome).toMatchObject({ ok: true, result: { message_ids: [HALL, LOOM, SWINE] } });
  expect(order, "MODIFY_RECORDS_BEFORE_NEXT_CALL").toEqual([
    [HALL, 1],
    [LOOM, 2],
    [SWINE, 3],
  ]);
  // The record of the second changed message fails: the third call never goes, and the inverse keeps the two that changed.
  s = setup();
  const stopped = await (
    await prepareGmailModify(s.ctx, {
      message_ids: [HALL, LOOM, SWINE],
      remove_label_ids: ["INBOX"],
    })
  ).execute(
    hooks({
      changed: async (id) => {
        if (id === LOOM) throw new Error("record failed");
      },
    }).value,
  );
  expect(stopped, "MODIFY_UNRECORDED_STOPS").toEqual({
    ok: false,
    error: { code: "unavailable", reason: "state_unavailable", message: expect.any(String) },
    partial: {
      result: {
        changed_message_ids: [HALL, LOOM],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [],
      },
      inverse: {
        kind: "gmail.modify",
        changes: [HALL, LOOM].map((id) => ({
          message_id: id,
          add_label_ids: ["INBOX"],
          remove_label_ids: [],
        })),
        unknown_message_ids: [],
      },
    },
  });
  expect(
    s.writes().map((request) => request.params.arguments?.messageId),
    "MODIFY_UNRECORDED_NO_NEXT_CALL",
  ).toEqual([HALL, LOOM]);
  // After the last call there is no next one: the caller's confirmation records the whole inverse.
  s = setup();
  expect(
    await (
      await prepareGmailModify(s.ctx, { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] })
    ).execute(
      hooks({
        changed: async (id) => {
          if (id === LOOM) throw new Error("record failed");
        },
      }).value,
    ),
    "MODIFY_LAST_RECORD_LEFT_TO_CONFIRMATION",
  ).toMatchObject({ ok: true, result: { message_ids: [HALL, LOOM] } });
});

test("a modify call that may have run reports its message unknown, and one never sent leaves nothing dispatched", async () => {
  let s = setup();
  s.mailbox.script(`update_message_labels ${LOOM}`, { status: 503 });
  const outcome = await (
    await prepareGmailModify(s.ctx, {
      message_ids: [HALL, LOOM, SWINE],
      add_label_ids: ["STARRED"],
    })
  ).execute(hooks().value);
  expect(outcome, "MODIFY_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    partial: {
      result: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [LOOM],
      },
    },
  });
  s = setup();
  let calls = 0;
  const first = await (
    await prepareGmailModify(s.ctx, { message_ids: [HALL, LOOM], add_label_ids: ["STARRED"] })
  ).execute(hooks({ admit: () => (++calls === 1 ? DENIED : null) }).value);
  expect(first, "MODIFY_FIRST_NOT_DISPATCHED").toEqual({
    ok: false,
    error: DENIED,
    notDispatched: true,
  });
  expect(s.writes()).toHaveLength(0);
});

/** Refusals a caller gives between a write's calls, in both of the forms its "nothing was changed" takes (#5563). */
const POLICY_CHANGED: GoogleError = {
  code: "policy_denied",
  reason: "policy_changed",
  message:
    "The Google policy changed during this turn. Nothing was changed; the current policy applies from the next message.",
};
const TURN_ENDED: GoogleError = {
  code: "policy_denied",
  reason: "cancelled",
  message: "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
};

test("a modify refused after an earlier call changed a message says no further changes were made, and keeps what changed (#5563)", async () => {
  for (const [refusal, said] of [
    [
      POLICY_CHANGED,
      "The Google policy changed during this turn. No further changes were made; the current policy applies from the next message.",
    ],
    [
      TURN_ENDED,
      "The turn ended before dispatch; no further changes were made. Call again in a current turn.",
    ],
  ] as const) {
    const s = setup();
    let calls = 0;
    const outcome = await (
      await prepareGmailModify(s.ctx, {
        message_ids: [HALL, LOOM, SWINE],
        add_label_ids: ["STARRED"],
      })
    ).execute(hooks({ admit: () => (++calls === 2 ? refusal : null) }).value);
    expect(outcome, `MODIFY_LATER_REFUSAL_PARTIAL ${refusal.reason}`).toMatchObject({
      ok: false,
      error: { code: refusal.code, reason: refusal.reason },
      partial: {
        result: {
          changed_message_ids: [HALL],
          unchanged_message_ids: [LOOM, SWINE],
          unknown_message_ids: [],
        },
      },
    });
    expect(
      (outcome as { error: GoogleError }).error.message,
      `MODIFY_LATER_REFUSAL_NO_FURTHER ${refusal.reason}`,
    ).toBe(said);
    expect(s.writes().map((request) => request.params.arguments?.messageId)).toEqual([HALL]);
  }
  // A first call that went and failed changed nothing: the caller's words stand.
  const s = setup();
  const sent = {
    ...s.ctx,
    client: {
      ...s.client,
      write: (async () => ({
        ok: false,
        dispatched: true,
        error: POLICY_CHANGED,
      })) as typeof s.client.write,
    },
  };
  const first = await (
    await prepareGmailModify(sent, { message_ids: [HALL, LOOM], add_label_ids: ["STARRED"] })
  ).execute(hooks().value);
  expect(first, "MODIFY_FIRST_CALL_KEEPS_ITS_WORDS").toMatchObject({
    ok: false,
    error: POLICY_CHANGED,
    partial: {
      result: {
        changed_message_ids: [],
        unchanged_message_ids: [HALL, LOOM],
        unknown_message_ids: [],
      },
    },
  });
});

test("a modify writes only the messages it changes, and its inverse is the opposite delta on exactly those", async () => {
  const s = setup();
  const prepared = await prepareGmailModify(s.ctx, {
    message_ids: [HALL, SWINE],
    add_label_ids: ["STARRED"],
    remove_label_ids: ["UNREAD"],
  });
  expect(prepared.inverse.inverse.changes, "MODIFY_EXACT_INVERSE").toEqual([
    { message_id: HALL, add_label_ids: ["UNREAD"], remove_label_ids: ["STARRED"] },
  ]);
  expect(prepared.facts).toEqual({ items: 2, target_label_ids: ["INBOX", "STARRED", "UNREAD"] });
  expect(await prepared.execute(hooks().value)).toEqual({
    ok: true,
    result: { message_ids: [HALL], add_label_ids: ["STARRED"], remove_label_ids: ["UNREAD"] },
  });
  expect(s.writes().map((request) => request.params.arguments)).toEqual([
    { messageId: HALL, addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] },
  ]);
});

test("a modify whose messages already hold the change makes no request and is admitted for no dispatch, but still passes the live check once", async () => {
  const s = setup();
  const prepared = await prepareGmailModify(s.ctx, {
    message_ids: [HALL],
    add_label_ids: ["INBOX"],
  });
  expect(
    [prepared.dispatches, prepared.inverse.inverse.changes],
    "MODIFY_NOOP_NO_DISPATCH",
  ).toEqual([0, []]);
  const h = hooks();
  expect(await prepared.execute(h.value)).toEqual({
    ok: true,
    result: { message_ids: [], add_label_ids: ["INBOX"], remove_label_ids: [] },
  });
  expect(
    [h.seen.checks, h.seen.admits, s.writes().length],
    "MODIFY_NOOP_CHECKED_NOT_ADMITTED",
  ).toEqual([1, 0, 0]);
  const refused = hooks({ check: () => DENIED });
  expect(
    await (
      await prepareGmailModify(s.ctx, { message_ids: [HALL], add_label_ids: ["INBOX"] })
    ).execute(refused.value),
    "MODIFY_NOOP_LIVE_CHECK",
  ).toEqual({ ok: false, error: DENIED, notDispatched: true });
  // A mixed modify dispatches only for the message that changes.
  expect(
    (await prepareGmailModify(s.ctx, { message_ids: [HALL, SWINE], remove_label_ids: ["UNREAD"] }))
      .dispatches,
    "MODIFY_DISPATCHES_CHANGES_ONLY",
  ).toBe(1);
});

test("a modify refuses system labels it cannot reverse, and a hidden or missing label reads as a miss, before any Google request", async () => {
  const s = setup();
  await expect(
    prepareGmailModify(s.ctx, { message_ids: [HALL], add_label_ids: ["IMPORTANT"] }),
    "MODIFY_UNSUPPORTED_LABEL",
  ).rejects.toMatchObject({ error: { code: "policy_denied", reason: "unsupported_label" } });
  await expect(
    prepareGmailModify(
      { ...s.ctx, hiddenLabels: ["Label_13"] },
      { message_ids: [HALL], add_label_ids: ["Label_13"] },
    ),
    "MODIFY_HIDDEN_LABEL",
  ).rejects.toMatchObject({ error: { code: "not_found", reason: null } });
  expect(s.fake.requests, "MODIFY_LABEL_REFUSAL_SENDS_NOTHING").toEqual([]);
  await expect(
    prepareGmailModify(s.ctx, { message_ids: [HALL], add_label_ids: ["Label_99"] }),
  ).rejects.toMatchObject({ error: { code: "not_found" } });
  await expect(
    prepareGmailModify(
      { ...s.ctx, hiddenLabels: ["Label_12"] },
      { message_ids: [LOOM], add_label_ids: ["STARRED"] },
    ),
    "MODIFY_HIDDEN_TARGET",
  ).rejects.toMatchObject({ error: { code: "not_found", reason: null } });
  expect(s.writes()).toHaveLength(0);
});

// ------------------------------------------------------------------ drafts

test("a reply's card shows the host-composed fields exactly and, apart, the original Google quotes; create_draft carries only the host-composed fields", async () => {
  const s = setup();
  const prepared = await prepareGmailDraft(
    s.ctx,
    { action: "reply", message_id: LOOM, reply_all: true, body: "I sail at dawn." },
    { createdByBrainKit: false, fingerprint: null },
  );
  const { message } = prepared.payload;
  expect(
    [message.to.map((m) => m.address), message.cc.map((m) => m.address), message.subject],
    "REPLY_CARD_RECIPIENTS",
  ).toEqual([
    ["penelope@example.com", "telemachus@example.com"],
    ["eurycleia@example.com"],
    "Re: The loom",
  ]);
  expect(message.body_text, "REPLY_CARD_BODY_HOST_COMPOSED").toBe("I sail at dawn.");
  expect(prepared.payload, "REPLY_CARD_ORIGINAL_APART").toMatchObject({
    action: "reply",
    draft_id: null,
    thread_id: LOOM,
    quoted_original: {
      appended_by: "google",
      message_id: LOOM,
      body_text: "The loom is ready.\nI weave by day.",
    },
  });
  const outcome = await prepared.execute(hooks().value);
  expect(
    s.writes().map((request) => request.params.arguments),
    "REPLY_CREATE_DRAFT_INPUT",
  ).toEqual([
    {
      to: ["penelope@example.com", "telemachus@example.com"],
      cc: ["eurycleia@example.com"],
      subject: "Re: The loom",
      body: "I sail at dawn.",
      replyToMessageId: LOOM,
      includeSignature: false,
    },
  ]);
  // The fake stored its own quote after the composed body; the fingerprint covers exactly what it stored.
  const stored =
    "I sail at dawn.\r\n\r\nOn 2026-07-12, Penelope <penelope@example.com> wrote:\r\n| The loom is ready.\r\n| I weave by day.";
  expect(s.mailbox.drafts.get("r-000000000000000001")!.plaintextBody).toBe(stored);
  const fingerprint = sha256(
    JSON.stringify({
      messageId: "19a0c3d2e4f5d01",
      threadId: LOOM,
      sender: ACCOUNT,
      to: ["penelope@example.com", "telemachus@example.com"],
      cc: ["eurycleia@example.com"],
      bcc: [],
      subject: "Re: The loom",
      body: stored,
      html: null,
    }),
  );
  expect(outcome, "REPLY_FINGERPRINT_COVERS_STORED_BODY").toEqual({
    ok: true,
    result: { draft_id: "r-000000000000000001", fingerprint },
    inverseResult: { id: "r-000000000000000001", fingerprint },
  });
});

test("a draft create and a reply are reversible, and the inverse each records is deleting that draft (#5525)", async () => {
  // Pinned: no tool runs this inverse yet (Google's server has no draft-delete tool), and the create stays reversible by
  // decision. Changing either the class or the inverse kind is a reviewed decision, not a refactor.
  const s = setup();
  const inputs: GmailDraftInput[] = [
    {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
    { action: "reply", message_id: HALL, body: "I am coming home." },
  ];
  for (const input of inputs) {
    const prepared = await prepareGmailDraft(s.ctx, input, {
      createdByBrainKit: false,
      fingerprint: null,
    });
    expect(
      [
        classifyGoogleCall("gmail.draft.save", input, prepared.classificationFacts),
        prepared.inverse.inverse.kind,
      ],
      `DRAFT_CREATE_REVERSIBLE_DELETE_INVERSE ${input.action}`,
    ).toEqual(["reversible", "gmail.draft.delete"]);
  }
});

test("a draft Google created but whose read-back fails or differs is unconfirmed, and keeps the draft id Google returned", async () => {
  const id = "r-000000000000000001";
  for (const [name, action, step] of [
    ["read refused", "create", { result: { isError: true } }],
    ["read forbidden", "create", { status: 403 }],
    [
      "stored differs",
      "create",
      {
        data: {
          id,
          toRecipients: ["penelope@example.com"],
          subject: "Ithaca",
          plaintextBody: "Something else.",
        },
      },
    ],
    [
      "reply lost its body",
      "reply",
      {
        data: {
          id,
          toRecipients: ["penelope@example.com"],
          subject: "Re: The suitors",
          plaintextBody: "| The suitors are still at the hall.",
        },
      },
    ],
  ] as const) {
    const s = setup();
    s.mailbox.script("get_draft", step);
    const input =
      action === "create"
        ? { action, to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." }
        : { action, message_id: HALL, body: "I am coming home." };
    const prepared = await prepareGmailDraft(s.ctx, input as never, {
      createdByBrainKit: false,
      fingerprint: null,
    });
    expect(await prepared.execute(hooks().value), `DRAFT_ID_KEPT_UNVERIFIED ${name}`).toEqual({
      ok: false,
      error: { code: "outcome_unknown", reason: "write_unconfirmed", message: expect.any(String) },
      unverified: { id },
    });
  }
});

test("the composer counts only what the host composes, in code points: astral and ASCII bodies at the limit pass and one over refuses", async () => {
  const limit = GMAIL_LIMITS.draftBodyChars;
  const astral = "\u{1F6F6}".repeat(limit);
  expect([gmailBodyLength(astral), astral.length], "BODY_CODE_POINTS").toEqual([limit, 2 * limit]);
  for (const [name, unit] of [
    ["astral", "\u{1F6F6}"],
    ["ascii", "o"],
  ] as const) {
    const atLimit = unit.repeat(limit),
      over = unit.repeat(limit + 1);
    // Create, reply and update: the body is all the host composes.
    for (const action of ["create", "reply", "update"] as const) {
      const s = setup();
      const target = action === "update" ? s.mailbox.seedDraft() : null;
      const input = (body: string) =>
        (action === "create"
          ? { action, to: ["penelope@example.com"], subject: "Ithaca", body }
          : action === "reply"
            ? { action, message_id: HALL, body }
            : { action, draft_id: target!, body }) as never;
      expect(
        GMAIL_DRAFT_INPUT.safeParse(input(atLimit)).success,
        `BODY_SCHEMA_ACCEPTS ${action} ${name}`,
      ).toBe(true);
      const answer = await prepareGmailDraft(s.ctx, input(atLimit), {
        createdByBrainKit: false,
        fingerprint: null,
      }).catch((error: unknown) => error);
      expect(answer, `BODY_AT_LIMIT_ACCEPTED ${action} ${name}`).not.toBeInstanceOf(Error);
      const prepared = answer as Awaited<ReturnType<typeof prepareGmailDraft>>;
      expect(
        gmailBodyLength(prepared.payload.message.body_text),
        `BODY_AT_LIMIT ${action} ${name}`,
      ).toBe(limit);
      expect(
        (await prepared.execute(hooks().value)).ok,
        `BODY_AT_LIMIT_WRITTEN ${action} ${name}`,
      ).toBe(true);
      await expect(
        prepareGmailDraft(s.ctx, input(over), { createdByBrainKit: false, fingerprint: null }),
        `BODY_ONE_OVER ${action} ${name}`,
      ).rejects.toMatchObject({
        error: { code: "draft_not_displayable", reason: "composed_body_too_large" },
      });
    }
    // A forward's quote is host-composed, so it counts.
    const quote = "\n\n> The suitors are still at the hall.";
    const fits = unit.repeat(limit - gmailBodyLength(quote));
    const s = setup();
    const forward = (body: string) => ({
      action: "create" as const,
      to: ["penelope@example.com"],
      subject: "Ithaca",
      quote_message_id: HALL,
      body,
    });
    expect(
      (
        await prepareGmailDraft(s.ctx, forward(fits), {
          createdByBrainKit: false,
          fingerprint: null,
        })
      ).payload.message.body_text,
      `FORWARD_AT_LIMIT ${name}`,
    ).toBe(`${fits}${quote}`);
    await expect(
      prepareGmailDraft(s.ctx, forward(`${fits}${unit}`), {
        createdByBrainKit: false,
        fingerprint: null,
      }),
      `BODY_ONE_OVER forward ${name}`,
    ).rejects.toMatchObject({
      error: { code: "draft_not_displayable", reason: "composed_body_too_large" },
    });
    expect(s.writes()).toHaveLength(0);
  }
});

test("a blank draft body refuses before any Google request", async () => {
  for (const input of [
    { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: " \n\t" },
    { action: "reply", message_id: HALL, body: "\n" },
  ] as const) {
    const s = setup();
    await expect(
      prepareGmailDraft(s.ctx, input as never, { createdByBrainKit: false, fingerprint: null }),
      `DRAFT_BODY_BLANK ${input.action}`,
    ).rejects.toMatchObject({ error: { code: "invalid_input", reason: "draft_body_blank" } });
    expect(s.fake.requests, `DRAFT_BODY_BLANK_SENDS_NOTHING ${input.action}`).toEqual([]);
  }
  const s = setup();
  const id = s.mailbox.seedDraft();
  await expect(
    prepareGmailDraft(
      s.ctx,
      { action: "update", draft_id: id, body: "  " },
      { createdByBrainKit: true, fingerprint: null },
    ),
    "DRAFT_BODY_BLANK update",
  ).rejects.toMatchObject({ error: { code: "invalid_input", reason: "draft_body_blank" } });
  expect(s.writes()).toHaveLength(0);
});

test("an update that would clear a field, or drop an HTML part or attachments, refuses before any write", async () => {
  const cases = [
    ["clear", {}, { body: "" }, { code: "invalid_input", reason: "update_would_clear" }],
    [
      "html",
      { htmlBody: "<p>The ship is ready.</p>" },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_html" },
    ],
    [
      "whitespace-only html",
      { htmlBody: " \n\t " },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_html" },
    ],
    [
      "attachments",
      { attachmentIds: ["map"] },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_attachments" },
    ],
    [
      "whitespace-only html in the message read only",
      { messageHtml: " \n\t " },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_html" },
    ],
  ] as const;
  for (const [name, { messageHtml, ...draft }, change, error] of cases as readonly (readonly [
    string,
    Record<string, unknown> & { messageHtml?: string },
    Record<string, unknown>,
    Record<string, unknown>,
  ])[]) {
    const s = setup();
    const id = s.mailbox.seedDraft(draft);
    // An HTML part only the message read shows: the draft read has none.
    if (messageHtml !== undefined) {
      const seeded = s.mailbox.drafts.get(id)!;
      s.mailbox.script(`get_message ${seeded.messageId}`, {
        data: {
          id: seeded.messageId,
          threadId: seeded.threadId,
          labelIds: ["DRAFT"],
          sender: seeded.sender,
          subject: seeded.subject,
          plaintextBody: seeded.plaintextBody,
          htmlBody: messageHtml,
        },
      });
    }
    await expect(
      prepareGmailDraft(
        s.ctx,
        { action: "update", draft_id: id, ...change },
        { createdByBrainKit: true, fingerprint: null },
      ),
      `UPDATE_REFUSES ${name}`,
    ).rejects.toMatchObject({ error });
    expect(s.writes(), `UPDATE_REFUSAL_NO_WRITE ${name}`).toHaveLength(0);
  }
  // Control: the same update on a plain draft without attachments is prepared.
  const s = setup();
  const id = s.mailbox.seedDraft();
  expect(
    (
      await prepareGmailDraft(
        s.ctx,
        { action: "update", draft_id: id, body: "The ship sails." },
        { createdByBrainKit: true, fingerprint: null },
      )
    ).payload.action,
  ).toBe("update");
});

test("an update merges onto the stored draft, keeps it as the undo snapshot, and reports its provenance for the escalation", async () => {
  const s = setup();
  const id = s.mailbox.seedDraft({ ccRecipients: ["eurycleia@example.com"] });
  expect(id).toBe("r-000000000000000901");
  const draft = (messageId: string, subject: string) =>
    sha256(
      JSON.stringify({
        messageId,
        threadId: HALL,
        sender: ACCOUNT,
        to: ["penelope@example.com"],
        cc: ["eurycleia@example.com"],
        bcc: [],
        subject,
        body: "The ship is ready.",
        html: null,
      }),
    );
  const before = draft("19a0c3d2e4f5e01", "Ithaca");
  const prepared = await prepareGmailDraft(
    s.ctx,
    { action: "update", draft_id: id, subject: "Ithaca at dawn" },
    { createdByBrainKit: true, fingerprint: before },
  );
  expect(prepared.payload.message).toMatchObject({
    subject: "Ithaca at dawn",
    body_text: "The ship is ready.",
    cc: [{ address: "eurycleia@example.com" }],
  });
  expect(prepared.payload.undo_unavailable, "UPDATE_UNDO_AVAILABLE").toBeUndefined();
  expect(prepared.classificationFacts, "UPDATE_FINGERPRINT_CURRENT").toEqual({
    gmail: {
      draft: {
        draft_id: id,
        created_by_brain_kit: true,
        current_fingerprint: before,
        recorded_fingerprint: before,
        snapshot_restorable: true,
      },
    },
  });
  expect(
    classifyGoogleCall(
      "gmail.draft.save",
      { action: "update", draft_id: id, subject: "Ithaca at dawn" },
      prepared.classificationFacts,
    ),
  ).toBe("reversible");
  expect(prepared.inverse.snapshot, "UPDATE_SNAPSHOT").not.toBeNull();
  expect(
    JSON.parse(new TextDecoder().decode(prepared.inverse.snapshot!)),
    "UPDATE_SNAPSHOT",
  ).toEqual({
    to: ["penelope@example.com"],
    cc: ["eurycleia@example.com"],
    bcc: [],
    subject: "Ithaca",
    body: "The ship is ready.",
  });
  const outcome = await prepared.execute(hooks().value);
  expect(
    s.writes().map((request) => request.params.arguments),
    "UPDATE_SENDS_ONLY_CHANGES",
  ).toEqual([{ draftId: id, subject: "Ithaca at dawn" }]);
  const after = draft("19a0c3d2e4f5d02", "Ithaca at dawn");
  expect(outcome, "UPDATE_FINGERPRINT_STORED").toEqual({
    ok: true,
    result: { draft_id: id, fingerprint: after },
    inverseResult: { id, fingerprint: after },
  });
});

test("an update that sets a field its draft holds empty cannot be undone: it escalates, keeps no executable inverse, and its card and result say so", async () => {
  const cases: [
    GmailUndoUnavailable["fields"][number],
    Partial<McpDraft>,
    Partial<GmailDraftInput>,
  ][] = [
    ["to", { toRecipients: [] }, { to: ["telemachus@example.com"] }],
    ["cc", {}, { cc: ["eurycleia@example.com"] }],
    ["bcc", {}, { bcc: ["athena@example.com"] }],
    ["subject", { subject: "" }, { subject: "Ithaca at dawn" }],
    ["body", { plaintextBody: "" }, { body: "The ship sails." }],
  ];
  for (const [field, seeded, change] of cases) {
    const s = setup();
    const id = s.mailbox.seedDraft(seeded);
    const input: GmailDraftInput = { action: "update", draft_id: id, ...change };
    // Created and last written by brain-kit, unchanged since: only the undo makes it irreversible.
    const current = (
      await prepareGmailDraft(s.ctx, input, { createdByBrainKit: true, fingerprint: null })
    ).classificationFacts.gmail!.draft!.current_fingerprint;
    const prepared = await prepareGmailDraft(s.ctx, input, {
      createdByBrainKit: true,
      fingerprint: current,
    });
    const undo: GmailUndoUnavailable = { reason: "undo_would_clear", fields: [field] };
    expect(
      prepared.classificationFacts.gmail?.draft,
      `UNDO_UNRESTORABLE_FACT ${field}`,
    ).toMatchObject({
      created_by_brain_kit: true,
      recorded_fingerprint: current,
      snapshot_restorable: false,
    });
    expect(
      classifyGoogleCall("gmail.draft.save", input, prepared.classificationFacts),
      `UNDO_UNRESTORABLE_ESCALATES ${field}`,
    ).toBe("irreversible");
    expect(prepared.payload.undo_unavailable, `UNDO_UNAVAILABLE_CARD ${field}`).toEqual(undo);
    expect(
      [prepared.inverse.inverse, prepared.inverse.snapshot],
      `UNDO_NO_EXECUTABLE_INVERSE ${field}`,
    ).toEqual([
      {
        kind: "gmail.draft.restore",
        draft_id: id,
        created_by_brain_kit: true,
        undo_unavailable: undo,
      },
      null,
    ]);
    expect(await prepared.execute(hooks().value), `UNDO_UNAVAILABLE_RESULT ${field}`).toMatchObject(
      { ok: true, result: { draft_id: id, undo_unavailable: undo } },
    );
  }
});

test("an update whose undo would send back text update_draft refuses cannot be undone: it escalates, keeps no executable inverse, and card and result say so", async () => {
  const limit = GMAIL_LIMITS.draftBodyChars;
  /** A reply brain-kit wrote, as its own records hold it: the id and the post-write fingerprint. */
  async function reply(s: ReturnType<typeof setup>, message: string, body: string) {
    const created = await (
      await prepareGmailDraft(
        s.ctx,
        { action: "reply", message_id: message, body },
        { createdByBrainKit: false, fingerprint: null },
      )
    ).execute(hooks().value);
    if (!created.ok) throw new Error("the reply was not saved");
    return {
      id: created.result.draft_id,
      provenance: { createdByBrainKit: true, fingerprint: created.result.fingerprint },
    };
  }
  /** A draft the owner wrote, recorded as brain-kit's own and unchanged since, so only the undo can make the update irreversible. */
  async function owned(
    s: ReturnType<typeof setup>,
    draft: Partial<McpDraft>,
    change: Partial<GmailDraftInput>,
  ) {
    const id = s.mailbox.seedDraft(draft);
    const input: GmailDraftInput = { action: "update", draft_id: id, ...change };
    const fingerprint = (
      await prepareGmailDraft(s.ctx, input, { createdByBrainKit: true, fingerprint: null })
    ).classificationFacts.gmail!.draft!.current_fingerprint;
    return { id, input, provenance: { createdByBrainKit: true, fingerprint } };
  }
  const crew = Array.from(
    { length: GMAIL_LIMITS.recipientsPerField + 1 },
    (_, i) => `rower${i + 1}@example.com`,
  );
  const cases: [
    string,
    (s: ReturnType<typeof setup>) => Promise<{
      id: string;
      input: GmailDraftInput;
      provenance: { createdByBrainKit: boolean; fingerprint: string | null };
    }>,
    GmailUndoUnavailable,
  ][] = [
    // A reply at the host-composed limit: Google's quote makes the stored body longer than update_draft takes.
    [
      "long reply",
      async (s) => {
        const { id, provenance } = await reply(s, HALL, "o".repeat(limit));
        expect(
          gmailBodyLength(s.mailbox.drafts.get(id)!.plaintextBody!.replace(/\r\n/g, "\n")),
          "LONG_REPLY_STORED_OVER_LIMIT",
        ).toBeGreaterThan(limit);
        return {
          id,
          input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
          provenance,
        };
      },
      { reason: "snapshot_not_restorable", fields: ["body"] },
    ],
    // Google quoted a control character from the original into the stored reply.
    [
      "quoted control character",
      async (s) => {
        s.mailbox.messages.get(SWINE)!.plaintextBody = "The swine \u0007are safe.";
        const { id, provenance } = await reply(s, SWINE, "I am coming home.");
        return {
          id,
          input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
          provenance,
        };
      },
      { reason: "snapshot_not_restorable", fields: ["body"] },
    ],
    [
      "subject override",
      (s) => owned(s, { subject: "Ithaca\u202e" }, { subject: "Ithaca at dawn" }),
      { reason: "snapshot_not_restorable", fields: ["subject"] },
    ],
    [
      "too many recipients",
      (s) => owned(s, { toRecipients: crew }, { to: ["penelope@example.com"] }),
      { reason: "snapshot_not_restorable", fields: ["to"] },
    ],
    [
      "too many cc",
      (s) => owned(s, { ccRecipients: crew }, { cc: ["penelope@example.com"] }),
      { reason: "snapshot_not_restorable", fields: ["cc"] },
    ],
    [
      "too many bcc",
      (s) => owned(s, { bccRecipients: crew }, { bcc: ["penelope@example.com"] }),
      { reason: "snapshot_not_restorable", fields: ["bcc"] },
    ],
    // A whitespace-only subject is not empty to Gmail's merge, and update_draft refuses a blank one: undo cannot put it back.
    [
      "blank subject kept",
      (s) => owned(s, { subject: " " }, { body: "The ship sails." }),
      { reason: "snapshot_not_restorable", fields: ["subject"] },
    ],
    [
      "blank subject replaced",
      (s) => owned(s, { subject: " " }, { subject: "Ithaca at dawn" }),
      { reason: "snapshot_not_restorable", fields: ["subject"] },
    ],
    // Undo restores the whole snapshot it keeps, so a field the update leaves alone must be sendable too.
    [
      "whole snapshot",
      (s) => owned(s, { subject: "Ithaca\u202e" }, { body: "The ship sails." }),
      { reason: "snapshot_not_restorable", fields: ["subject"] },
    ],
    // A field that would have to be cleared names the undo's first obstacle.
    [
      "clear before unsendable",
      (s) => owned(s, { subject: "Ithaca\u202e" }, { cc: ["eurycleia@example.com"] }),
      { reason: "undo_would_clear", fields: ["cc"] },
    ],
  ];
  for (const [name, arrange, undo] of cases) {
    const s = setup();
    const { id, input, provenance } = await arrange(s);
    const prepared = await prepareGmailDraft(s.ctx, input, provenance);
    expect(
      prepared.classificationFacts.gmail?.draft,
      `SNAPSHOT_UNRESTORABLE_FACT ${name}`,
    ).toMatchObject({
      created_by_brain_kit: true,
      current_fingerprint: provenance.fingerprint,
      recorded_fingerprint: provenance.fingerprint,
      snapshot_restorable: false,
    });
    expect(
      classifyGoogleCall("gmail.draft.save", input, prepared.classificationFacts),
      `SNAPSHOT_UNRESTORABLE_ESCALATES ${name}`,
    ).toBe("irreversible");
    expect(prepared.payload.undo_unavailable, `SNAPSHOT_UNRESTORABLE_CARD ${name}`).toEqual(undo);
    expect(
      [prepared.inverse.inverse, prepared.inverse.snapshot],
      `SNAPSHOT_NO_EXECUTABLE_INVERSE ${name}`,
    ).toEqual([
      {
        kind: "gmail.draft.restore",
        draft_id: id,
        created_by_brain_kit: true,
        undo_unavailable: undo,
      },
      null,
    ]);
    expect(
      await prepared.execute(hooks().value),
      `SNAPSHOT_UNRESTORABLE_RESULT ${name}`,
    ).toMatchObject({ ok: true, result: { draft_id: id, undo_unavailable: undo } });
  }
  // Control: a reply whose stored body update_draft takes keeps its snapshot, and the same update is reversible.
  const s = setup();
  const { id, provenance } = await reply(s, HALL, "I am coming home.");
  const input: GmailDraftInput = {
    action: "update",
    draft_id: id,
    body: "The ship sails at dawn.",
  };
  const prepared = await prepareGmailDraft(s.ctx, input, provenance);
  expect(
    [
      prepared.classificationFacts.gmail?.draft?.snapshot_restorable,
      prepared.payload.undo_unavailable,
    ],
    "SNAPSHOT_RESTORABLE_REPLY",
  ).toEqual([true, undefined]);
  expect(classifyGoogleCall("gmail.draft.save", input, prepared.classificationFacts)).toBe(
    "reversible",
  );
  expect(
    JSON.parse(new TextDecoder().decode(prepared.inverse.snapshot!)).body,
    "SNAPSHOT_KEEPS_STORED_BODY",
  ).toBe(
    "I am coming home.\n\nOn 2026-07-12, penelope@example.com wrote:\n| The suitors are still at the hall.",
  );
});
