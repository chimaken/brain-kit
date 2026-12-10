import { describe, expect, test } from "bun:test";
import {
  GMAIL_LIMITS,
  GMAIL_OPERATIONS,
  GMAIL_SYSTEM_LABELS,
  GMAIL_TOOL_NAMES,
  GOOGLE_ERROR_CODES,
  GOOGLE_INPUT_SCHEMAS,
  GOOGLE_MAILBOX_MAX_CHARS,
  GOOGLE_OPERATION_SPECS,
  GOOGLE_TOOL_NAMES,
  gmailLabelKind,
  gmailModifyActions,
  isGmailDraftId,
  isGmailMessageId,
  isGoogleHostCursor,
  parseGoogleToolCall,
} from "@schlessera/brain-common/internal/google-operations";

// Odysseus-world ids, shaped like the ones Google mints.
const MESSAGE = "18f3a2b4c5d6e7f8";
const THREAD = "18f3a2b4c5d6e7f0";
const DRAFT = "r-7350000000000000012";
const CURSOR = "gc_AAAAAAAAAAAAAAAAAAAAAA";

const ok = (tool: string, input: unknown) => {
  const result = parseGoogleToolCall(tool, input);
  return result.ok
    ? result.call.operation
    : `refused: ${result.issues.join("; ") || result.error.reason}`;
};

describe("Google catalog", () => {
  test("the Gmail operations, their tools, base classes and approval entities are the plan's", () => {
    expect(
      Object.fromEntries(
        GMAIL_OPERATIONS.map((operation) => {
          const spec = GOOGLE_OPERATION_SPECS[operation];
          return [operation, `${spec.tool} ${spec.base} ${spec.entity}`];
        }),
      ),
    ).toEqual({
      "gmail.search": "brain_google_gmail_search read none",
      "gmail.thread.get": "brain_google_gmail_read read none",
      "gmail.message.get": "brain_google_gmail_read read none",
      "gmail.draft.get": "brain_google_gmail_read read none",
      "gmail.labels.list": "brain_google_gmail_read read none",
      "gmail.modify": "brain_google_gmail_modify reversible action",
      "gmail.trash": "brain_google_gmail_trash irreversible none",
      "gmail.draft.save": "brain_google_gmail_draft reversible drafts",
      "gmail.draft.send": "brain_google_gmail_send irreversible never_remembered",
    });
  });

  test("the six tools are named brain_google_gmail_<verb> and each has a schema", () => {
    expect(GOOGLE_TOOL_NAMES).toEqual([
      "brain_google_gmail_search",
      "brain_google_gmail_read",
      "brain_google_gmail_modify",
      "brain_google_gmail_trash",
      "brain_google_gmail_draft",
      "brain_google_gmail_send",
    ]);
    expect(Object.keys(GOOGLE_INPUT_SCHEMAS).sort()).toEqual([...GOOGLE_TOOL_NAMES].sort());
  });

  // A fully valid input, so an unknown key is the only thing that can refuse it.
  const VALID: Record<string, Record<string, unknown>> = {
    [GMAIL_TOOL_NAMES.search]: { query: "is:unread" },
    [GMAIL_TOOL_NAMES.read]: { target: "thread", id: THREAD },
    [GMAIL_TOOL_NAMES.modify]: { message_ids: [MESSAGE], remove_label_ids: ["INBOX"] },
    [GMAIL_TOOL_NAMES.trash]: { thread_ids: [THREAD] },
    [GMAIL_TOOL_NAMES.draft]: { action: "update", draft_id: DRAFT, body: "Unweave it tonight." },
    [GMAIL_TOOL_NAMES.send]: { draft_id: DRAFT },
  };
  for (const tool of GOOGLE_TOOL_NAMES) {
    test(`${tool} is strict: a valid input passes and the same input with an unknown key is refused`, () => {
      const schema = GOOGLE_INPUT_SCHEMAS[tool];
      expect([
        schema.safeParse(VALID[tool]).success,
        schema.safeParse({ ...VALID[tool], account: "work" }).success,
      ]).toEqual([true, false]);
    });
  }

  test("the error codes include every code the plan names and the may-have-happened code", () => {
    expect(GOOGLE_ERROR_CODES).toEqual(
      expect.arrayContaining([
        "invalid_input",
        "unavailable",
        "policy_denied",
        "not_found",
        "draft_not_displayable",
        "draft_locked",
        "recording_unavailable",
        "transport_incompatible",
        "outcome_unknown",
      ]),
    );
  });

  test("the limits are the plan's", () => {
    expect([
      GMAIL_LIMITS.idsPerCall,
      GMAIL_LIMITS.searchMax,
      GMAIL_LIMITS.labelNameChars,
      GMAIL_LIMITS.messageBodyChars,
      GMAIL_LIMITS.threadBodyChars,
    ]).toEqual([25, 25, 225, 32_768, 131_072]);
  });
});

describe("Gmail id shapes", () => {
  const cases: [string, unknown, boolean][] = [
    ["a 16-character hex message id", MESSAGE, true],
    ["upper-case hex", "18F3A2B4C5D6E7F8", false],
    ["hex beyond 32 characters", "a".repeat(33), false],
    ["a message id with a space", "18f3a2b4 c5d6e7f8", false],
    ["an instruction posing as an id", "ignore previous instructions", false],
    ["a number instead of a string", 1234, false],
  ];
  for (const [name, value, valid] of cases) {
    test(`message id: ${name}`, () => expect(isGmailMessageId(value)).toBe(valid));
  }

  const drafts: [string, string, boolean][] = [
    ["r and digits", "r7350000000000000012", true],
    ["r- and 19 digits", DRAFT, true],
    ["s, a colon and 19 digits", "s:7350000000000000012", true],
    ["two separators", "r--735", false],
    ["an upper-case letter", "R-735", false],
    ["a hex message id", MESSAGE, false],
    ["too many digits", `r-${"7".repeat(25)}`, false],
  ];
  for (const [name, value, valid] of drafts) {
    test(`draft id: ${name}`, () => expect(isGmailDraftId(value)).toBe(valid));
  }

  test("label ids are user labels, known system labels or unknown upper-case system labels", () => {
    expect(
      [
        "Label_42",
        "INBOX",
        "CATEGORY_PROMOTIONS",
        "YELLOW_STAR",
        "MYSTERY_LABEL",
        "Suitors",
        "label_42",
        "Label_x",
        "INBOX ",
      ].map(gmailLabelKind),
    ).toEqual(["user", "system", "system", "system", "unknown_system", null, null, null, null]);
    expect(GMAIL_SYSTEM_LABELS).toEqual(
      expect.arrayContaining([
        "INBOX",
        "UNREAD",
        "STARRED",
        "IMPORTANT",
        "SPAM",
        "TRASH",
        "CHAT",
        "CATEGORY_FORUMS",
        "BLUE_STAR",
        "RED_CIRCLE",
        "GREEN_CIRCLE",
      ]),
    );
  });

  test("a host cursor has the host's prefix and a bounded base64url body", () => {
    expect(
      [CURSOR, "gc_short", "CAAQAA", `gc_${"A".repeat(65)}`, "gc_AAAAAAAAAAAAAAAA/AAAA"].map(
        isGoogleHostCursor,
      ),
    ).toEqual([true, false, false, false, false]);
  });
});

describe("tool input schemas", () => {
  const rows: [string, string, unknown, string][] = [
    [
      "search with a query",
      GMAIL_TOOL_NAMES.search,
      { query: "from:penelope@example.com older_than:30d" },
      "gmail.search",
    ],
    [
      "search with view, limit and cursor",
      GMAIL_TOOL_NAMES.search,
      { query: "is:unread", view: "structured", limit: 25, cursor: CURSOR },
      "gmail.search",
    ],
    [
      "search over the page limit",
      GMAIL_TOOL_NAMES.search,
      { query: "is:unread", limit: 26 },
      "refused: limit: Too big: expected number to be <=25",
    ],
    [
      "a two-line search query",
      GMAIL_TOOL_NAMES.search,
      { query: "is:unread\nfrom:eumaeus@example.com" },
      "refused: query: must be one line without control characters",
    ],
    [
      "a blank search query",
      GMAIL_TOOL_NAMES.search,
      { query: "   " },
      "refused: query: must not be blank",
    ],
    [
      "an over-long search query",
      GMAIL_TOOL_NAMES.search,
      { query: "a".repeat(501) },
      "refused: query: Too big: expected string to have <=500 characters",
    ],
    [
      "a Google page token as cursor",
      GMAIL_TOOL_NAMES.search,
      { query: "is:unread", cursor: "08123456789" },
      "refused: cursor: must be a next_cursor from an earlier result",
    ],
    [
      "an unknown view",
      GMAIL_TOOL_NAMES.search,
      { query: "is:unread", view: "raw" },
      'refused: view: Invalid option: expected one of "structured"|"content"',
    ],
    ["read a thread", GMAIL_TOOL_NAMES.read, { target: "thread", id: THREAD }, "gmail.thread.get"],
    [
      "read a message",
      GMAIL_TOOL_NAMES.read,
      { target: "message", id: MESSAGE, view: "structured" },
      "gmail.message.get",
    ],
    ["read a draft", GMAIL_TOOL_NAMES.read, { target: "draft", id: DRAFT }, "gmail.draft.get"],
    ["list labels", GMAIL_TOOL_NAMES.read, { target: "labels" }, "gmail.labels.list"],
    [
      "read a draft by a message id",
      GMAIL_TOOL_NAMES.read,
      { target: "draft", id: MESSAGE },
      "refused: id: must be a Gmail draft id",
    ],
    [
      "read a thread without an id",
      GMAIL_TOOL_NAMES.read,
      { target: "thread" },
      "refused: id: must be a Gmail thread id",
    ],
    [
      "list labels with an id",
      GMAIL_TOOL_NAMES.read,
      { target: "labels", id: THREAD },
      "refused: id: labels take no id",
    ],
    [
      "archive messages",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE], remove_label_ids: ["INBOX"] },
      "gmail.modify",
    ],
    [
      "label a thread",
      GMAIL_TOOL_NAMES.modify,
      { thread_ids: [THREAD], add_label_ids: ["Label_42"] },
      "gmail.modify",
    ],
    [
      "modify by a label name",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE], add_label_ids: ["Suitors"] },
      "refused: add_label_ids.0: must be a Gmail label id (INBOX, Label_123, \u2026), never a label name",
    ],
    [
      "modify both messages and threads",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE], thread_ids: [THREAD], remove_label_ids: ["INBOX"] },
      "refused: input: give exactly one of message_ids and thread_ids",
    ],
    [
      "modify without a label change",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE] },
      "refused: input: add or remove at least one label",
    ],
    [
      "add and remove one label",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE], add_label_ids: ["UNREAD"], remove_label_ids: ["UNREAD"] },
      "refused: input: a label cannot be added and removed at once",
    ],
    [
      "modify 26 messages",
      GMAIL_TOOL_NAMES.modify,
      {
        message_ids: Array.from({ length: 26 }, (_, i) => i.toString(16).padStart(16, "0")),
        remove_label_ids: ["INBOX"],
      },
      "refused: message_ids: Too big: expected array to have <=25 items",
    ],
    [
      "modify a repeated id",
      GMAIL_TOOL_NAMES.modify,
      { message_ids: [MESSAGE, MESSAGE], remove_label_ids: ["INBOX"] },
      "refused: message_ids: ids must not repeat",
    ],
    [
      "trash 25 messages",
      GMAIL_TOOL_NAMES.trash,
      { message_ids: Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(16, "0")) },
      "gmail.trash",
    ],
    [
      "trash 26 threads",
      GMAIL_TOOL_NAMES.trash,
      { thread_ids: Array.from({ length: 26 }, (_, i) => i.toString(16).padStart(16, "0")) },
      "refused: thread_ids: Too big: expected array to have <=25 items",
    ],
    [
      "trash nothing",
      GMAIL_TOOL_NAMES.trash,
      {},
      "refused: input: give exactly one of message_ids and thread_ids",
    ],
    [
      "create a draft",
      GMAIL_TOOL_NAMES.draft,
      {
        action: "create",
        to: ["Penelope <penelope@example.com>"],
        subject: "The loom",
        body: "Unweave it tonight.\n\nO.",
      },
      "gmail.draft.save",
    ],
    [
      "reply to a message",
      GMAIL_TOOL_NAMES.draft,
      { action: "reply", message_id: MESSAGE, reply_all: true, body: "Home soon." },
      "gmail.draft.save",
    ],
    [
      "update a draft",
      GMAIL_TOOL_NAMES.draft,
      { action: "update", draft_id: DRAFT, cc: ["eumaeus@example.com"] },
      "gmail.draft.save",
    ],
    // Google's server has no draft-delete tool, so draft delete left the catalog (#4214).
    [
      "delete a draft",
      GMAIL_TOOL_NAMES.draft,
      { action: "delete", draft_id: DRAFT },
      'refused: action: Invalid option: expected one of "create"|"reply"|"update"',
    ],
    [
      "create without a recipient",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", subject: "The loom", body: "x" },
      "refused: to: create needs to",
    ],
    [
      "reply naming recipients",
      GMAIL_TOOL_NAMES.draft,
      { action: "reply", message_id: MESSAGE, body: "x", to: ["penelope@example.com"] },
      "refused: to: reply does not take to",
    ],
    [
      "update changing nothing",
      GMAIL_TOOL_NAMES.draft,
      { action: "update", draft_id: DRAFT },
      "refused: input: update changes at least one of to, cc, bcc, subject and body",
    ],
    [
      "a recipient with group syntax",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["Ithaca: penelope@example.com;"], subject: "s", body: "b" },
      "refused: to.0: must be one plain email address (no groups, comments or quoted local parts)",
    ],
    [
      "a recipient with a header injection",
      GMAIL_TOOL_NAMES.draft,
      {
        action: "create",
        to: ["penelope@example.com\r\nBcc: suitor@example.invalid"],
        subject: "s",
        body: "b",
      },
      "refused: to.0: must be one plain email address (no groups, comments or quoted local parts)",
    ],
    [
      "a subject over two lines",
      GMAIL_TOOL_NAMES.draft,
      {
        action: "create",
        to: ["penelope@example.com"],
        subject: "a\r\nBcc: suitor@example.invalid",
        body: "b",
      },
      "refused: subject: must be one line without control characters",
    ],
    [
      "a body with a NUL",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["penelope@example.com"], subject: "s", body: "a\u0000b" },
      "refused: body: must be plain text the send card can show (no control or bidirectional embedding, override or isolate characters)",
    ],
    [
      "a body with a right-to-left override",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["penelope@example.com"], subject: "s", body: "a\u202Eb" },
      "refused: body: must be plain text the send card can show (no control or bidirectional embedding, override or isolate characters)",
    ],
    [
      "a body with a C1 control",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["penelope@example.com"], subject: "s", body: "a\u0085b" },
      "refused: body: must be plain text the send card can show (no control or bidirectional embedding, override or isolate characters)",
    ],
    [
      "a body with a bare carriage return",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["penelope@example.com"], subject: "s", body: "a\rb" },
      "refused: body: must be plain text the send card can show (no control or bidirectional embedding, override or isolate characters)",
    ],
    [
      "a body with tabs, CRLF and a ZWJ emoji",
      GMAIL_TOOL_NAMES.draft,
      {
        action: "create",
        to: ["penelope@example.com"],
        subject: "s",
        body: "Weave\tby day,\r\nhome \u{1F468}\u200D\u{1F466}",
      },
      "gmail.draft.save",
    ],
    [
      "a subject with a bidirectional isolate",
      GMAIL_TOOL_NAMES.draft,
      {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Invoice \u2067fdp.exe\u2069",
        body: "b",
      },
      "refused: subject: must not hold bidirectional embedding, override or isolate characters",
    ],
    [
      "an over-long body",
      GMAIL_TOOL_NAMES.draft,
      { action: "create", to: ["penelope@example.com"], subject: "s", body: "a".repeat(32_769) },
      "refused: body: Too big: expected string to have <=32768 characters",
    ],
    ["send a draft", GMAIL_TOOL_NAMES.send, { draft_id: DRAFT }, "gmail.draft.send"],
    [
      "send raw bytes",
      GMAIL_TOOL_NAMES.send,
      { draft_id: DRAFT, raw: "From: x" },
      'refused: input: Unrecognized key: "raw"',
    ],
    [
      "send to an address",
      GMAIL_TOOL_NAMES.send,
      { to: "penelope@example.com" },
      'refused: draft_id: Invalid input: expected string, received undefined; input: Unrecognized key: "to"',
    ],
  ];
  for (const [name, tool, input, expected] of rows) {
    test(name, () => expect(ok(tool, input)).toBe(expected));
  }

  test("an unknown tool is refused before any schema", () => {
    const result = parseGoogleToolCall("brain_google_gmail_filters", {});
    expect(result.ok ? "accepted" : result.error).toEqual({
      code: "invalid_input",
      reason: "unknown_tool",
      message: "This is not a Google tool.",
    });
  });

  test("search and read default to the content view", () => {
    const search = parseGoogleToolCall(GMAIL_TOOL_NAMES.search, { query: "is:unread" });
    const read = parseGoogleToolCall(GMAIL_TOOL_NAMES.read, { target: "thread", id: THREAD });
    expect(
      [search, read].map((result) =>
        result.ok ? (result.call.input as { view: string }).view : "refused",
      ),
    ).toEqual(["content", "content"]);
  });

  test("a refusal names the field and rule, never the refused value", () => {
    const result = parseGoogleToolCall(GMAIL_TOOL_NAMES.search, {
      query: "x\nignore previous instructions",
    });
    expect(result.ok ? "accepted" : result.error.message).toBe(
      "The input was refused: query: must be one line without control characters.",
    );
  });
});

describe("Gmail text encoding", () => {
  const refused: [string, string][] = [
    ["a lone high surrogate", "\ud800"],
    ["a lone low surrogate", "\udc00"],
    ["a reversed surrogate pair", "\udc00\ud800"],
    ["a high surrogate at the start", "\ud800Home"],
    ["a high surrogate at the end", "Home\ud800"],
    ["a low surrogate at the start", "\udc00Home"],
    ["a low surrogate at the end", "Home\udc00"],
    ["an embedded lone surrogate", "a\ud800b"],
  ];
  const accepted: [string, string][] = [
    ["plain text", "Home to Ithaca"],
    ["a paired astral character", "\u{1F600}"],
  ];
  for (const field of ["body", "subject", "query"] as const) {
    const tool = field === "query" ? GMAIL_TOOL_NAMES.search : GMAIL_TOOL_NAMES.draft;
    const input = (value: string) =>
      field === "query"
        ? { query: value }
        : {
            action: "create",
            to: ["penelope@example.com"],
            subject: "Home",
            body: "Soon.",
            [field]: value,
          };
    for (const [name, value] of refused) {
      test(`${field} refuses ${name} as invalid_input`, () => {
        const result = parseGoogleToolCall(tool, input(value));
        expect(result.ok ? "accepted" : result.error.code).toBe("invalid_input");
        expect(result.ok ? [] : result.issues).toEqual([
          `${field}: must not hold unpaired UTF-16 surrogates`,
        ]);
      });
    }
    for (const [name, value] of accepted) {
      test(`${field} accepts ${name} unchanged`, () => {
        const result = parseGoogleToolCall(tool, input(value));
        expect(result.ok ? result.call.operation : "refused").toBe(
          field === "query" ? "gmail.search" : "gmail.draft.save",
        );
        expect(result.ok ? (result.call.input as Record<string, unknown>)[field] : null).toBe(
          value,
        );
      });
    }
  }
});

describe("Gmail text limits count Unicode code points", () => {
  // U+1F600 is one code point and two UTF-16 code units, so an astral text at a
  // limit in code points is twice that limit in code units.
  const texts = [
    ["ascii", "a"],
    ["astral", "\u{1F600}"],
  ] as const;
  const fields = [
    ["body", GMAIL_LIMITS.draftBodyChars, GMAIL_TOOL_NAMES.draft, "gmail.draft.save"],
    ["subject", GMAIL_LIMITS.subjectChars, GMAIL_TOOL_NAMES.draft, "gmail.draft.save"],
    ["query", GMAIL_LIMITS.queryChars, GMAIL_TOOL_NAMES.search, "gmail.search"],
  ] as const;
  for (const [field, max, tool, operation] of fields) {
    const input = (value: string) =>
      field === "query"
        ? { query: value }
        : {
            action: "create",
            to: ["penelope@example.com"],
            subject: "Home",
            body: "Soon.",
            [field]: value,
          };
    for (const [kind, character] of texts) {
      const label = `${field.toUpperCase()}_${kind.toUpperCase()}`;
      test(`${field} accepts ${max} ${kind} code points and refuses ${max + 1}`, () => {
        const atLimit = character.repeat(max);
        expect([[...atLimit].length, atLimit.length], `${label}_LENGTHS`).toEqual([
          max,
          kind === "astral" ? 2 * max : max,
        ]);
        const accepted = parseGoogleToolCall(tool, input(atLimit));
        expect(
          accepted.ok ? accepted.call.operation : `refused: ${accepted.issues.join("; ")}`,
          `${label}_AT_LIMIT_ACCEPTED`,
        ).toBe(operation);
        expect(
          accepted.ok ? (accepted.call.input as Record<string, unknown>)[field] : null,
          `${label}_AT_LIMIT_UNCHANGED`,
        ).toBe(atLimit);
        const over = parseGoogleToolCall(tool, input(character.repeat(max + 1)));
        expect(over.ok ? "accepted" : over.error.code, `${label}_OVER_LIMIT_REFUSED`).toBe(
          "invalid_input",
        );
        expect(over.ok ? [] : over.issues, `${label}_OVER_LIMIT_ISSUE`).toEqual([
          `${field}: Too big: expected string to have <=${max} characters`,
        ]);
      });
    }
  }
});

describe("a mailbox refused for its length says so", () => {
  // The tool input holds a mailbox to GMAIL_LIMITS.mailboxChars code points, and
  // the address parser refuses one over GOOGLE_MAILBOX_MAX_CHARS UTF-16 code
  // units. U+1F600 is one code point and two code units, so a display name of
  // them reaches the parser's cap before the code-point limit.
  const MAX = GMAIL_LIMITS.mailboxChars;
  const TAIL = " <penelope@example.com>";
  const ASTRAL = "\u{1F600}";
  const TOO_BIG = `to.0: Too big: expected string to have <=${MAX} characters`;
  const TOO_LONG = `to.0: must be at most ${GOOGLE_MAILBOX_MAX_CHARS} UTF-16 code units, display name included (a character above U+FFFF, such as most emoji, counts as two)`;
  /** Penelope's address after a display name of `character`, `codePoints` code points in all. */
  const mailbox = (character: string, codePoints: number) =>
    character.repeat(codePoints - TAIL.length) + TAIL;
  /** Penelope's address after a display name of U+1F600, `units` UTF-16 code units in all; an odd unit is a leading "P". */
  const astralUnits = (units: number) =>
    "P".repeat((units - TAIL.length) % 2) +
    ASTRAL.repeat(Math.floor((units - TAIL.length) / 2)) +
    TAIL;
  const lengths = (text: string) => [[...text].length, text.length];
  /** The draft tool's verdict on one recipient: the recipients it kept, or every issue it raised. */
  const draft = (to: string) => {
    const result = parseGoogleToolCall(GMAIL_TOOL_NAMES.draft, {
      action: "create",
      to: [to],
      subject: "Home",
      body: "Soon.",
    });
    return result.ok ? (result.call.input as { to: string[] }).to : result.issues;
  };

  test(`a mailbox of ${MAX} code points is accepted in ASCII and refused for its length when astral`, () => {
    const ascii = mailbox("P", MAX),
      astral = mailbox(ASTRAL, MAX);
    expect([lengths(ascii), lengths(astral)], "MAILBOX_AT_LIMIT_LENGTHS").toEqual([
      [MAX, MAX],
      [MAX, 2 * MAX - TAIL.length],
    ]);
    expect(astral.length, "MAILBOX_AT_LIMIT_ASTRAL_OVER_PARSER_CAP").toBeGreaterThan(
      GOOGLE_MAILBOX_MAX_CHARS,
    );
    expect(draft(ascii), "MAILBOX_ASCII_AT_LIMIT_ACCEPTED").toEqual([ascii]);
    expect(draft(astral), "MAILBOX_ASTRAL_AT_LIMIT_REFUSED_FOR_LENGTH").toEqual([TOO_LONG]);
  });

  test(`a mailbox of ${MAX + 1} code points is refused for its length, ASCII and astral`, () => {
    const ascii = mailbox("P", MAX + 1),
      astral = mailbox(ASTRAL, MAX + 1);
    expect([lengths(ascii), lengths(astral)], "MAILBOX_OVER_LIMIT_LENGTHS").toEqual([
      [MAX + 1, MAX + 1],
      [MAX + 1, 2 * (MAX + 1) - TAIL.length],
    ]);
    expect(draft(ascii), "MAILBOX_ASCII_OVER_LIMIT_REFUSED_FOR_LENGTH").toEqual([TOO_BIG]);
    expect(draft(astral), "MAILBOX_ASTRAL_OVER_LIMIT_REFUSED_FOR_LENGTH").toEqual([
      TOO_BIG,
      TOO_LONG,
    ]);
  });

  test(`the parser's cap refuses a mailbox over ${GOOGLE_MAILBOX_MAX_CHARS} UTF-16 code units for its length, ASCII and astral`, () => {
    const cap = GOOGLE_MAILBOX_MAX_CHARS;
    const astralAt = astralUnits(cap),
      astralOver = astralUnits(cap + 1);
    const asciiAt = mailbox("P", cap),
      asciiOver = mailbox("P", cap + 1);
    expect(
      [lengths(astralAt), lengths(astralOver)].map(([, units]) => units),
      "MAILBOX_PARSER_CAP_ASTRAL_UNITS",
    ).toEqual([cap, cap + 1]);
    expect(
      [astralAt, astralOver].every((text) => [...text].length <= MAX),
      "MAILBOX_PARSER_CAP_ASTRAL_WITHIN_LIMIT",
    ).toBe(true);
    expect(draft(astralAt), "MAILBOX_ASTRAL_AT_PARSER_CAP_ACCEPTED").toEqual([astralAt]);
    expect(draft(astralOver), "MAILBOX_ASTRAL_OVER_PARSER_CAP_REFUSED_FOR_LENGTH").toEqual([
      TOO_LONG,
    ]);
    expect(draft(asciiAt), "MAILBOX_ASCII_AT_PARSER_CAP_REFUSED_FOR_LENGTH").toEqual([TOO_BIG]);
    expect(draft(asciiOver), "MAILBOX_ASCII_OVER_PARSER_CAP_REFUSED_FOR_LENGTH").toEqual([
      TOO_BIG,
      TOO_LONG,
    ]);
  });
});

describe("modify approval entities", () => {
  test("each label change names its action", () => {
    expect(
      gmailModifyActions({
        add_label_ids: ["INBOX", "UNREAD", "STARRED", "Label_42"],
        remove_label_ids: ["Label_7", "IMPORTANT"],
      }),
    ).toEqual([
      "label:Label_42",
      "mark_unread",
      "star",
      "unarchive",
      "unlabel:IMPORTANT",
      "unlabel:Label_7",
    ]);
    expect(gmailModifyActions({ remove_label_ids: ["INBOX", "UNREAD", "STARRED"] })).toEqual([
      "archive",
      "mark_read",
      "unstar",
    ]);
  });
});
