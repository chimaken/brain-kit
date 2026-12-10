import { describe, expect, test } from "bun:test";

import {
  clientMessageSchema,
  parseClientMessage,
  serverToolApprovalRequestSchema,
  serverGoogleReadAnsweredSchema,
} from "../src/schemas";
import {
  GOOGLE_READ_APPROVAL_LIMITS,
  GOOGLE_READ_APPROVAL_SCHEMA,
} from "../src/tool-contracts/google";

describe("clientMessageSchema", () => {
  test("accepts every legitimate frame kind", () => {
    const frames = [
      { type: "chat_message", text: "hi" },
      { type: "chat_message", text: "", sessionId: "s1", providerId: "claude" },
      {
        type: "chat_message",
        text: "look",
        attachments: [{ data: "aGk=", mediaType: "image/png" }],
      },
      { type: "tool_approval", toolUseId: "t1" },
      { type: "tool_approval", toolUseId: "t1", updatedInput: { a: 1 }, turnId: "turn-1" },
      { type: "tool_denial", toolUseId: "t1", message: "no" },
      { type: "tool_approval", toolUseId: "t1", channel: "card" },
      {
        type: "tool_approval",
        toolUseId: "t1",
        channel: "card",
        revision: "rev-ithaca",
        networkScope: "once",
      },
      {
        type: "tool_approval",
        toolUseId: "t1",
        channel: "card",
        revision: "rev-ithaca",
        networkScope: "origin",
      },
      {
        type: "tool_approval",
        toolUseId: "t1",
        channel: "card",
        revision: "rev-ithaca",
        networkScope: "session",
      },
      { type: "tool_denial", toolUseId: "t1", message: "no", channel: "voice" },
      {
        type: "tool_denial",
        toolUseId: "t1",
        message: "no",
        channel: "card",
        revision: "rev-ithaca",
      },
      { type: "cancel" },
      { type: "cancel", sessionId: "s1" },
      { type: "session_resume", sessionId: "s1" },
      { type: "ask_user_response", requestId: "r1", answers: { Q: "A" } },
      { type: "ask_user_cancel", requestId: "r1" },
      { type: "ask_user_form_response", requestId: "r1", answers: { n: "Reason" } },
      { type: "ask_user_rank_response", requestId: "r1", order: ["b", "a"], unchanged: false },
      {
        type: "ask_user_list_response",
        requestId: "r1",
        answers: { a: "loved" },
        notes: { b: "later" },
      },
      {
        type: "location_response",
        requestId: "r1",
        coords: { latitude: 1, longitude: 2, accuracy: 3 },
        timestamp: 123,
      },
      { type: "location_error", requestId: "r1", code: 1, message: "denied" },
      { type: "mask_response", requestId: "r1", maskPng: "iVBORw0KGgo=" },
      { type: "mask_error", requestId: "r1", code: "cancelled", message: "closed" },
      {
        type: "markup_error",
        requestId: "markup-r1",
        code: "cancelled",
        message: "The user closed the markup editor",
        turnId: "t1",
      },
    ];
    for (const f of frames) {
      expect(clientMessageSchema.safeParse(f).success).toBe(true);
    }
  });

  test("tolerates unknown keys (additive protocol), rejects unknown types", () => {
    expect(
      clientMessageSchema.safeParse({ type: "chat_message", text: "hi", futureField: 1 }).success,
    ).toBe(true);
    expect(clientMessageSchema.safeParse({ type: "future_frame" }).success).toBe(false);
  });

  test("rejects malformed frames", () => {
    const bad = [
      { type: "chat_message" }, // no text
      { type: "chat_message", text: "x".repeat(200_001) },
      {
        type: "chat_message",
        text: "x",
        attachments: [{ data: "aGk=", mediaType: "image/svg+xml" }],
      },
      { type: "tool_approval" }, // no toolUseId
      { type: "session_resume" }, // no sessionId
      { type: "session_resume", sessionId: "" },
      { type: "location_error", requestId: "r", code: 9, message: "m" },
      { type: "location_response", requestId: "r", coords: { latitude: "x" }, timestamp: 1 },
      { type: "mask_response", requestId: "r" }, // no mask
      { type: "mask_error", requestId: "r", code: "nope", message: "m" }, // unknown code
      { type: "markup_error", requestId: "r", code: "nope", message: "m" }, // unknown code
      // The layer never travels on the socket: there is no markup response frame.
      { type: "markup_response", requestId: "r", png: "iVBORw0KGgo=" },
      // The channel decides whether a grant is refused, so it is not free text.
      { type: "tool_approval", toolUseId: "t1", channel: "Voice" },
      { type: "tool_denial", toolUseId: "t1", message: "no", channel: "phone" },
      { type: "tool_approval", toolUseId: "t1", networkScope: "forever" },
    ];
    for (const f of bad) {
      expect(clientMessageSchema.safeParse(f).success).toBe(false);
    }
  });
});

describe("parseClientMessage", () => {
  test("parses a valid JSON string frame", () => {
    const res = parseClientMessage(JSON.stringify({ type: "cancel" }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.message.type).toBe("cancel");
  });

  test("rejects non-JSON, invalid frames, and oversized frames without throwing", () => {
    expect(parseClientMessage("{nope").ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: "nope" })).ok).toBe(false);
    const huge = JSON.stringify({
      type: "chat_message",
      text: "x",
      pad: "y".repeat(12_000_000),
    });
    const res = parseClientMessage(huge);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("bytes");
  });

  test("accepts Buffer input", () => {
    const res = parseClientMessage(Buffer.from(JSON.stringify({ type: "cancel" })));
    expect(res.ok).toBe(true);
  });
});

describe("additive-protocol + limit invariants", () => {
  test("unknown keys are PRESERVED, not stripped (additive contract)", () => {
    const parsed = clientMessageSchema.parse({
      type: "cancel",
      sessionId: "s1",
      futureField: "keep-me",
    });
    expect((parsed as Record<string, unknown>).futureField).toBe("keep-me");
  });

  test("aggregate decoded attachment bytes are capped at the boundary", () => {
    // 4 images just under the per-image cap decode to ~16MB > the 8MB total.
    // Length must be a multiple of 4 to be well-formed base64.
    const raw = Math.floor((4_000_000 * 4) / 3) - 4;
    const big = "A".repeat(raw - (raw % 4));
    const four = Array.from({ length: 4 }, () => ({ data: big, mediaType: "image/png" }));
    expect(
      clientMessageSchema.safeParse({ type: "chat_message", text: "x", attachments: four }).success,
    ).toBe(false);
    // One image of the same size is fine (under both caps).
    expect(
      clientMessageSchema.safeParse({
        type: "chat_message",
        text: "x",
        attachments: [four[0]],
      }).success,
    ).toBe(true);
  });

  test("ask-user record cardinality is bounded", () => {
    const answers: Record<string, string> = {};
    for (let i = 0; i < 500; i++) answers[`q${i}`] = "a";
    expect(
      clientMessageSchema.safeParse({ type: "ask_user_response", requestId: "r", answers }).success,
    ).toBe(false);
  });

  test("every interactive reply accepts a turnId echo", () => {
    const replies = [
      { type: "tool_approval", toolUseId: "t", turnId: "turn-1" },
      { type: "tool_denial", toolUseId: "t", message: "no", turnId: "turn-1" },
      { type: "ask_user_response", requestId: "r", answers: { q: "a" }, turnId: "turn-1" },
      { type: "ask_user_cancel", requestId: "r", turnId: "turn-1" },
      {
        type: "location_response",
        requestId: "r",
        coords: { latitude: 1, longitude: 2, accuracy: 3 },
        timestamp: 1,
        turnId: "turn-1",
      },
      { type: "location_error", requestId: "r", code: 1, message: "m", turnId: "turn-1" },
    ];
    for (const r of replies) {
      const parsed = clientMessageSchema.safeParse(r);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect((parsed.data as { turnId?: string }).turnId).toBe("turn-1");
      }
    }
  });

  test("oversized binary frames are rejected on raw byte length", () => {
    const buf = Buffer.alloc(12_000_001, 0x20);
    const res = parseClientMessage(buf);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("bytes");
  });
});

describe("mask frames", () => {
  test("a mask larger than the image budget is rejected at the boundary", () => {
    // The socket cap is 12MB, but a mask is flat colour and compresses hard:
    // anything approaching the per-image ceiling is not a mask.
    const huge = "A".repeat(Math.ceil((4_000_000 * 4) / 3) + 64);
    const result = clientMessageSchema.safeParse({
      type: "mask_response",
      requestId: "r1",
      maskPng: huge,
    });
    expect(result.success).toBe(false);
  });

  test("a plausible mask passes", () => {
    const png = Buffer.alloc(4096, 7).toString("base64");
    expect(
      clientMessageSchema.safeParse({ type: "mask_response", requestId: "r1", maskPng: png })
        .success,
    ).toBe(true);
  });
});

test("google read wire validates the bounded dialog and session answer", () => {
  const input = {
    request: "read",
    operation: "gmail.search",
    tool: "search_threads",
    arguments: { query: "from:penelope", pageSize: 10 },
    choices: ["ALLOW_ONCE", "LOOM_CUSTOM", "DENY_ONCE"],
    labels: ["This voyage", "The loom", "Keep weaving"],
    message: "Penelope waits at the loom",
    question: "Read the letter?",
    sessionGrant: true,
  };
  const frame = {
    type: "tool_approval_request" as const,
    kind: "google" as const,
    toolUseId: "loom",
    toolName: "brain_google_gmail_search",
    input,
    rememberable: false,
  };
  expect(serverToolApprovalRequestSchema.parse(frame), "GOOGLE_WIRE_CARD").toEqual(frame);
  for (const bad of [
    { request: "write" },
    { choices: ["x".repeat(129)] },
    { choices: Array(17).fill("ALLOW_ONCE") },
    { labels: ["Loom"] },
    { message: "x".repeat(4097) },
    { arguments: { pageToken: "opaque" } },
    { choices: ["DENY_ONCE"], labels: ["Keep weaving"] },
  ])
    expect(
      serverToolApprovalRequestSchema.safeParse({ ...frame, input: { ...input, ...bad } }).success,
      "GOOGLE_WIRE_BAD_PAYLOAD",
    ).toBe(false);
  expect(
    clientMessageSchema.parse({
      type: "tool_approval",
      toolUseId: "loom",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }),
    "GOOGLE_WIRE_SESSION_CHOICE",
  ).toMatchObject({ forSession: true, updatedInput: { choice: "ALLOW_ONCE" } });
  expect(
    clientMessageSchema.safeParse({ type: "tool_approval", toolUseId: "loom", forSession: "yes" })
      .success,
  ).toBe(false);
  const answer = {
    id: "answered-loom",
    sessionId: "ithaca",
    turnId: "voyage",
    at: 1783846800000,
    operation: "gmail.search",
    tool: "search_threads",
    choice: "ALLOW_ONCE",
    answeredBy: { kind: "grant", id: "grant-loom" },
    approval: input,
  };
  expect(
    serverGoogleReadAnsweredSchema.parse({
      type: "google_read_answered",
      sessionId: "ithaca",
      turnId: "voyage",
      answer,
    }),
  ).toMatchObject({ answer });
  expect(
    serverGoogleReadAnsweredSchema.safeParse({
      type: "google_read_answered",
      answer: { ...answer, choice: "ALLOW_TOOL_ALWAYS" },
    }).success,
  ).toBe(false);
  // A write's own reads (#5517): the kind carries nothing else.
  const write = { ...answer, answeredBy: { kind: "write" } };
  const parsed = serverGoogleReadAnsweredSchema.safeParse({
    type: "google_read_answered",
    sessionId: "ithaca",
    turnId: "voyage",
    answer: write,
  });
  expect(parsed.success && parsed.data, "GOOGLE_WIRE_ANSWERED_BY_WRITE").toMatchObject({
    answer: write,
  });
  for (const answeredBy of [{ kind: "write", id: "grant-loom" }, { kind: "card" }])
    expect(
      serverGoogleReadAnsweredSchema.safeParse({
        type: "google_read_answered",
        sessionId: "ithaca",
        turnId: "voyage",
        answer: { ...answer, answeredBy },
      }).success,
      `GOOGLE_WIRE_ANSWERED_BY_CLOSED ${JSON.stringify(answeredBy)}`,
    ).toBe(false);
  // An answer that never left (#5576): marked with the host's reason token, never free text.
  const withheld = { ...answer, withheld: { reason: "recipient_restricted" } };
  const marked = serverGoogleReadAnsweredSchema.safeParse({
    type: "google_read_answered",
    sessionId: "ithaca",
    turnId: "voyage",
    answer: withheld,
  });
  expect(marked.success && marked.data, "GOOGLE_WIRE_ANSWER_WITHHELD").toMatchObject({
    answer: withheld,
  });
  for (const mark of [
    {},
    { reason: "" },
    { reason: "The loom was closed" },
    { reason: "x".repeat(65) },
    { reason: "cancelled", detail: "loom" },
    true,
  ])
    expect(
      serverGoogleReadAnsweredSchema.safeParse({
        type: "google_read_answered",
        sessionId: "ithaca",
        turnId: "voyage",
        answer: { ...answer, withheld: mark },
      }).success,
      `GOOGLE_WIRE_WITHHELD_TOKEN_ONLY ${JSON.stringify(mark)}`,
    ).toBe(false);
});

test("google read wire carries the mail a thread or message read is for, bounded, and only for those reads (#5268)", () => {
  const read = {
    request: "read",
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: { threadId: "19a0c3d2e4f50601", messageFormat: "FULL_CONTENT" },
    choices: ["ALLOW_ONCE", "DENY_ONCE"],
    message: "Allow Brain to run get_thread?",
    sessionGrant: false,
  };
  const named = {
    known: true as const,
    subject: "Suitors at the hall",
    sender: "Penelope",
    date: "2026-07-12T08:00:00.000Z",
  };
  const frame = (input: Record<string, unknown>) => ({
    type: "tool_approval_request" as const,
    kind: "google" as const,
    toolUseId: "loom",
    toolName: "brain_google_gmail_read",
    input,
    rememberable: false,
  });
  for (const item of [
    named,
    { ...named, subject: null, sender: null, date: null },
    { ...named, subjectTruncated: true, senderTruncated: true },
    {
      ...named,
      subject: "s".repeat(GOOGLE_READ_APPROVAL_LIMITS.subjectChars),
      sender: "p".repeat(GOOGLE_READ_APPROVAL_LIMITS.senderChars),
    },
    { known: false, reason: "not_returned" },
    { known: false, reason: "unavailable" },
  ]) {
    expect(
      serverToolApprovalRequestSchema.safeParse(frame({ ...read, item })).success,
      `GOOGLE_ITEM_ACCEPTED: ${JSON.stringify(item).slice(0, 80)}`,
    ).toBe(true);
  }
  const message = {
    ...read,
    operation: "gmail.message.get",
    tool: "get_message",
    arguments: { messageId: "19a0c3d2e4f50602" },
  };
  expect(
    serverToolApprovalRequestSchema.safeParse(frame({ ...message, item: named })).success,
    "GOOGLE_ITEM_MESSAGE_READ",
  ).toBe(true);
  expect(
    GOOGLE_READ_APPROVAL_SCHEMA.parse({ ...read, item: named }).item,
    "the item survives parsing unchanged",
  ).toEqual(named);
  const search = {
    ...read,
    operation: "gmail.search",
    tool: "search_threads",
    arguments: { query: "from:penelope" },
  };
  const draft = {
    ...read,
    operation: "gmail.draft.get",
    tool: "get_draft",
    arguments: { draftId: "r-1234567890123456789" },
  };
  for (const [label, input] of [
    ["a search names no item", { ...search, item: named }],
    ["a draft read names no item", { ...draft, item: { known: false, reason: "not_returned" } }],
    [
      "subject past its bound",
      {
        ...read,
        item: { ...named, subject: "s".repeat(GOOGLE_READ_APPROVAL_LIMITS.subjectChars + 1) },
      },
    ],
    [
      "sender past its bound",
      {
        ...read,
        item: { ...named, sender: "p".repeat(GOOGLE_READ_APPROVAL_LIMITS.senderChars + 1) },
      },
    ],
    [
      "a date that is no RFC 3339 instant",
      { ...read, item: { ...named, date: "Sun, 12 Jul 2026 08:00" } },
    ],
    [
      "an unknown item that names something",
      { ...read, item: { known: false, reason: "not_returned", subject: "Suitors at the hall" } },
    ],
    [
      "an unknown item that does not say why (#5268 review F1)",
      { ...read, item: { known: false } },
    ],
    [
      "an unknown item with a reason the contract does not have",
      { ...read, item: { known: false, reason: "evicted" } },
    ],
    [
      "a named item missing a field",
      { ...read, item: { known: true, subject: "Suitors at the hall", sender: null } },
    ],
    [
      "a field the item does not have",
      { ...read, item: { ...named, viewUrl: "https://mail.example/loom" } },
    ],
  ] as const) {
    expect(
      serverToolApprovalRequestSchema.safeParse(frame(input)).success,
      `GOOGLE_ITEM_REFUSED: ${label}`,
    ).toBe(false);
  }
});
