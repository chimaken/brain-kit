import { expect, test } from "bun:test";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GMAIL_LIMITS,
  type GoogleMailApproval,
} from "../src/tool-contracts/google.js";
import {
  serverToolApprovalRequestSchema,
  serverMessageSchema,
  clientMessageSchema,
  clientToolApprovalSchema,
  parseServerMessage,
  MAX_SERVER_FRAME_BYTES,
} from "../src/schemas.js";
import { parseUnreadableGoogleApproval } from "../src/schemas-definitions.js";

const sender = {
  address: "odysseus@ithaca.invalid",
  local: "odysseus",
  domain: "ithaca.invalid",
  display_name: "Odysseus",
};
const message = {
  digest: "a".repeat(64),
  bytes: 400,
  from: sender,
  to: [sender],
  cc: [],
  bcc: [],
  reply_to: [],
  subject: "Return to Ithaca",
  in_reply_to: [],
  references: [],
  body_text: "The fleet returns.",
};
/** Exactly the `send_message` fields (#4214): plain addresses only. */
const plain = { ...sender, display_name: null };
const sendMessage = { ...message, from: plain, to: [plain] };
const base = {
  effect: "reversible" as const,
  tainted: false,
  entities: ["INBOX"],
  offers: { allow_always: true, allow_for_session: false },
};
const cards = [
  {
    ...base,
    operation: "gmail.modify",
    payload: { message_ids: ["abcdef123"], add_label_ids: [], remove_label_ids: ["INBOX"] },
  },
  {
    ...base,
    operation: "gmail.trash",
    effect: "irreversible",
    offers: { allow_always: false, allow_for_session: false },
    payload: { message_ids: ["abcdef123"] },
  },
  {
    ...base,
    operation: "gmail.draft.save",
    payload: { action: "create", draft_id: null, thread_id: null, message },
  },
  {
    ...base,
    operation: "gmail.draft.send",
    effect: "irreversible",
    offers: { allow_always: false, allow_for_session: false },
    payload: { draft_id: "r123", thread_id: null, message: sendMessage, include_signature: false },
  },
] satisfies GoogleMailApproval[];
for (const card of cards)
  test(`google approval accepts ${card.operation}`, () => {
    expect(GOOGLE_MAIL_APPROVAL_SCHEMA.parse(card)).toEqual(card);
    expect(
      serverToolApprovalRequestSchema.safeParse({
        type: "tool_approval_request",
        toolUseId: "card",
        toolName: "gmail",
        kind: "google",
        input: card,
      }).success,
    ).toBe(true);
  });
test("google approval rejects invalid offers and unknown fields", () => {
  for (const invalid of [
    { ...cards[0], tainted: true },
    { ...cards[0], offers: { allow_always: false, allow_for_session: true } },
    { ...cards[3], offers: base.offers },
    { ...cards[3], effect: "reversible" },
    { ...cards[1], effect: "reversible" },
    { ...cards[0], extra: true },
    { ...cards[0], payload: { ...cards[0]!.payload, extra: true } },
    { ...cards[0], offers: { ...base.offers, extra: true } },
  ])
    expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(invalid).success).toBe(false);
});
test("google approval refuses truncated and over-bound outbound text", () => {
  for (const invalid of [
    { ...message, body_text: "a".repeat(GMAIL_LIMITS.draftBodyChars + 1) },
    { ...message, body_truncated: true },
    { ...message, body_text: null },
    { ...message, from: null },
    { ...message, unreadable_body: true },
  ]) {
    const card = { ...cards[2], payload: { ...cards[2]!.payload, message: invalid } };
    expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(card).success).toBe(false);
    expect(
      serverToolApprovalRequestSchema.safeParse({
        type: "tool_approval_request",
        toolUseId: "card",
        toolName: "gmail",
        kind: "google",
        input: card,
      }).success,
    ).toBe(false);
  }
  expect(
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
      ...cards[2],
      payload: {
        ...cards[2]!.payload,
        message: { ...message, body_text: "a".repeat(GMAIL_LIMITS.draftBodyChars) },
      },
    }).success,
  ).toBe(true);
});
// U+1F600 is one code point and two UTF-16 code units, so an astral text at a
// limit in code points is twice that limit in code units.
for (const [field, max] of [
  ["body_text", GMAIL_LIMITS.draftBodyChars],
  ["subject", GMAIL_LIMITS.subjectChars],
] as const) {
  for (const [kind, character] of [
    ["ascii", "a"],
    ["astral", "\u{1F600}"],
  ] as const) {
    const label = `${field.toUpperCase()}_${kind.toUpperCase()}`;
    test(`google approval ${field} accepts ${max} ${kind} code points and refuses ${max + 1}`, () => {
      const card = (value: string) => ({
        ...cards[2],
        payload: { ...cards[2]!.payload, message: { ...message, [field]: value } },
      });
      const frame = (input: unknown) => ({
        type: "tool_approval_request",
        toolUseId: "card",
        toolName: "gmail",
        kind: "google",
        input,
      });
      const atLimit = character.repeat(max);
      expect([[...atLimit].length, atLimit.length], `${label}_LENGTHS`).toEqual([
        max,
        kind === "astral" ? 2 * max : max,
      ]);
      expect(
        GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(card(atLimit)).success,
        `${label}_AT_LIMIT_ACCEPTED`,
      ).toBe(true);
      expect(
        serverToolApprovalRequestSchema.safeParse(frame(card(atLimit))).success,
        `${label}_AT_LIMIT_FRAME_ACCEPTED`,
      ).toBe(true);
      const over = GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(card(character.repeat(max + 1)));
      expect(
        over.success ? [] : over.error.issues.map((issue) => issue.path.join(".")),
        `${label}_OVER_LIMIT_REFUSED`,
      ).toEqual([`payload.message.${field}`]);
      expect(
        serverToolApprovalRequestSchema.safeParse(frame(card(character.repeat(max + 1)))).success,
        `${label}_OVER_LIMIT_FRAME_REFUSED`,
      ).toBe(false);
    });
  }
}
test("google session answer has its own wire field", () => {
  expect(
    clientToolApprovalSchema.parse({ type: "tool_approval", toolUseId: "card", forSession: true })
      .forSession,
  ).toBe(true);
  expect(
    clientToolApprovalSchema.safeParse({
      type: "tool_approval",
      toolUseId: "card",
      forSession: "yes",
    }).success,
  ).toBe(false);
});

test("google approval validates operation payloads, identifiers and a send's exact fields", () => {
  for (const [index, invalid] of [
    { ...cards[0], payload: cards[3]!.payload },
    { ...cards[0], payload: { ...cards[0]!.payload, message_ids: [] } },
    { ...cards[0], payload: { ...cards[0]!.payload, message_ids: ["not-an-id"] } },
    { ...cards[2], payload: { ...cards[2]!.payload, action: "update", draft_id: null } },
    { ...cards[2], payload: { ...cards[2]!.payload, action: "reply", thread_id: null } },
    // A send carries exactly the `send_message` fields (#4214): no send-as, no Reply-To or threading header, no display name, signature off.
    { ...cards[3], payload: { ...cards[3]!.payload, send_as: plain } },
    {
      ...cards[3],
      payload: { ...cards[3]!.payload, message: { ...sendMessage, reply_to: [plain] } },
    },
    {
      ...cards[3],
      payload: {
        ...cards[3]!.payload,
        message: { ...sendMessage, in_reply_to: ["<loom@ithaca.invalid>"] },
      },
    },
    { ...cards[3], payload: { ...cards[3]!.payload, message: { ...sendMessage, to: [sender] } } },
    { ...cards[3], payload: { ...cards[3]!.payload, message: { ...sendMessage, from: sender } } },
    { ...cards[3], payload: { ...cards[3]!.payload, include_signature: true } },
    { ...cards[3], payload: { draft_id: "r123", thread_id: null, message: sendMessage } },
    // Draft delete left the catalog (#4214).
    {
      ...cards[1],
      operation: "gmail.draft.delete",
      payload: { draft_id: "r123", digest: message.digest },
    },
    {
      ...cards[2],
      payload: {
        ...cards[2]!.payload,
        message: { ...message, from: { ...sender, local: "athena" } },
      },
    },
  ].entries())
    expect(
      GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(invalid).success,
      `APPROVAL_PAYLOAD_REFUSED ${index}`,
    ).toBe(false);
  for (const payload of [
    { action: "reply", draft_id: null, thread_id: "abcdef123", message },
    { action: "update", draft_id: "r123", thread_id: null, message },
  ])
    expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({ ...cards[2], payload }).success).toBe(true);
});
test("google approval accepts only the standing choice appropriate to its taint", () => {
  for (const card of cards.filter((card) => card.effect === "reversible")) {
    expect(
      GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
        ...card,
        tainted: true,
        offers: { allow_always: false, allow_for_session: true },
      }).success,
    ).toBe(true);
    expect(
      GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
        ...card,
        offers: { allow_always: true, allow_for_session: true },
      }).success,
    ).toBe(false);
  }
});

test("google shared kind accepts exactly one strict shape through the server union", () => {
  const read = {
    request: "read",
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: {},
    choices: ["ALLOW_ONCE"],
    sessionGrant: true,
  };
  for (const input of [read, ...cards]) {
    expect(
      Number(GOOGLE_READ_APPROVAL_SCHEMA.safeParse(input).success) +
        Number(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(input).success),
      "GOOGLE_DISJOINT_SHAPES",
    ).toBe(1);
    const frame = {
      type: "tool_approval_request",
      toolUseId: "card",
      toolName: "gmail",
      kind: "google",
      input,
    };
    expect(serverMessageSchema.safeParse(frame).success, "GOOGLE_UNION_ACCEPTS_BOTH").toBe(true);
  }
  for (const input of [{}, { ...cards[0], ...read }, { ...read, operation: "gmail.modify" }]) {
    expect(
      serverMessageSchema.safeParse({
        type: "tool_approval_request",
        toolUseId: "card",
        toolName: "gmail",
        kind: "google",
        input,
      }).success,
      "GOOGLE_UNION_REJECTS_MIXED",
    ).toBe(false);
  }
  for (const answer of [
    { updatedInput: { choice: "ALLOW_ONCE" }, forSession: true },
    { always: true },
  ]) {
    expect(
      clientMessageSchema.safeParse({ type: "tool_approval", toolUseId: "card", ...answer })
        .success,
    ).toBe(true);
  }
});

// #5478: the frame schema still refuses a Google request that is neither shape; a client keeps only its refusal.
test("a Google request that is neither shape still fails the frame, and the client keeps only what its refusal needs", () => {
  const read = {
    request: "read",
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: {},
    choices: ["ALLOW_ONCE"],
    sessionGrant: true,
  };
  const frame = (input: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "tool_approval_request",
      toolUseId: "loom",
      toolName: "brain_google_gmail_modify",
      kind: "google",
      sessionId: "ithaca",
      turnId: "voyage",
      input,
      ...extra,
    });
  for (const input of [
    { operation: "gmail.modify", payload: { message_ids: ["shroud"] } },
    { ...read, choices: "ALLOW_ONCE" },
    { ...cards[0], ...read },
  ]) {
    expect(parseServerMessage(frame(input)).ok, "UNREADABLE_GOOGLE_FRAME_STILL_REFUSED").toBe(
      false,
    );
    expect(
      parseUnreadableGoogleApproval(
        frame(input, {
          revision: "rev-1",
          rememberable: true,
          description: "Weave",
          origin: "https://ithaca.example:443",
          sourceToolUseId: "step",
          display: {},
        }),
      ),
      "UNREADABLE_GOOGLE_KEPT",
    ).toEqual({
      type: "tool_approval_request",
      kind: "google",
      toolUseId: "loom",
      toolName: "brain_google_gmail_modify",
      input,
      sessionId: "ithaca",
      turnId: "voyage",
      revision: "rev-1",
    });
  }
  // A readable request is never kept: it parses as a frame, or it is broken in a way a refusal must not cover.
  for (const input of [read, ...cards]) {
    expect(parseServerMessage(frame(input)).ok, "READABLE_GOOGLE_FRAME_PARSES").toBe(true);
    expect(parseUnreadableGoogleApproval(frame(input)), "READABLE_GOOGLE_NOT_KEPT").toBeNull();
    expect(
      parseUnreadableGoogleApproval(frame(input, { description: 7 })),
      "READABLE_GOOGLE_BROKEN_ELSEWHERE_NOT_KEPT",
    ).toBeNull();
  }
  const neither = { operation: "gmail.modify", payload: { message_ids: ["shroud"] } };
  for (const [name, raw] of [
    [
      "another kind",
      JSON.stringify({
        type: "tool_approval_request",
        toolUseId: "loom",
        toolName: "Write",
        kind: "tool",
        input: neither,
      }),
    ],
    [
      "no kind",
      JSON.stringify({
        type: "tool_approval_request",
        toolUseId: "loom",
        toolName: "Write",
        input: "not a record",
      }),
    ],
    ["an input that is not a record", frame("shroud")],
    [
      "no tool name",
      JSON.stringify({
        type: "tool_approval_request",
        toolUseId: "loom",
        kind: "google",
        input: neither,
      }),
    ],
    [
      "an empty id",
      JSON.stringify({
        type: "tool_approval_request",
        toolUseId: "",
        toolName: "gmail",
        kind: "google",
        input: neither,
      }),
    ],
    ["another frame", JSON.stringify({ type: "text_delta", text: 7 })],
    ["not JSON", '{"type":"tool_approval_request"'],
    ["too large", frame({ ...neither, padding: "a".repeat(MAX_SERVER_FRAME_BYTES) })],
  ] as const)
    expect(parseUnreadableGoogleApproval(raw), `NOT_KEPT ${name}`).toBeNull();
});
