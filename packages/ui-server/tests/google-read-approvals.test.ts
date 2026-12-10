/** Offline read approval relay, using the real MCP client and session database. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveGooglePolicy,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_READ_APPROVAL_LIMITS,
  GOOGLE_READ_APPROVAL_SCHEMA,
  type GoogleReadApproval,
  type GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import {
  createGoogleToolsHost,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { approvalRequestFrame } from "../src/ws/frames.js";
import { serverMessageSchema } from "@schlessera/brain-ui-sdk/schemas";
import {
  createGoogleReadGrants,
  GOOGLE_READ_ANSWER_REPLAY_LIMIT,
  GOOGLE_READ_ITEM_LIMITS,
} from "../src/google/read-grants.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import type { Step } from "../../common/tests/support/google-mcp.js";
import { identical } from "../../../tests/helpers/provider-history.js";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import {
  admitGoogleWriteRead,
  admitGoogleWriteRequest,
  createGoogleReadApprovals,
  googleWriteReads,
} from "../src/google/read-approvals.js";
import { createGoogleReadGrantRoutes } from "../src/routes/google-read-grants.js";
import {
  HALL,
  HALL_REPLY,
  SWINE,
  TRAINING_CONFIRMED,
  ithacaMail,
} from "./fixtures/google-host-fixture.js";

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
});
const POLICY = resolveGooglePolicy({
  enabled: true,
  account: "odysseus@example.com",
  services: ["gmail"],
});
const AT = Date.parse("2026-07-12T09:00:00Z");
const CHOICES = [
  "ALLOW_ONCE",
  "ALLOW_TOOL_ALWAYS",
  "ALLOW_RESOURCE_ALWAYS",
  "ALLOW_OWNER_ALWAYS",
  "LOOM_CUSTOM",
  "DENY_ONCE",
];
const LABELS = [
  "One voyage",
  "Every voyage",
  "This loom",
  "This household",
  "Penelope's custom choice",
  "Keep weaving",
];

type Dialog = ReturnType<typeof prompt>;
/** `dialog` is Google's dialog for every call, or one per tool, where `undefined` gives the default dialog. */
/** `path` keeps the session database in a file, so a test can reopen it as a restarted host would. */
function harness(
  options: {
    dialog?: Dialog | ((tool: string) => Dialog | undefined);
    incompleteSearch?: boolean;
    record?: boolean;
    edit?: (mail: Record<string, Step>) => void;
    path?: string;
  } = {},
) {
  const db = createUiDb(options.path ?? ":memory:");
  dispose.push(() => db.close());
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400 * 365,
  });
  const store = createGoogleReadGrants(db);
  const state = {
    now: AT,
    hash: "ithaca-policy",
    epoch: "ithaca-host",
    owner: true,
    current: true,
    tainted: false,
    taintFails: false,
    recordFails: false,
    gapFails: false,
    // What happens once an answer's select commits (#5388): its reply is lost, the turn ends, or a reader looks meanwhile.
    onSelect: undefined as (() => void) | undefined,
    // Runs as each credential check starts (#5380, #5381): it may change the credential, or throw as a failed check does.
    onStatus: undefined as (() => void) | undefined,
    // Delivering an answered event to the chat's clients throws (#5407 C2); nothing is delivered.
    answeredFails: false,
    // Runs as each request asks for its token (#5576): it may throw as a failed token does, or cancel the call.
    onToken: undefined as (() => void) | undefined,
    status: {
      state: "available",
      reason: null,
      detail: null,
      home: { path: "/ithaca/google", check: "ok" },
      token: { present: true, opens: true },
      account: { email: "odysseus@example.com", subject: "ithaca-account" },
      scopes: [],
      writeScope: false,
      connectedAt: "2026-07-12T08:00:00Z",
      revoked: false,
    } as GoogleAvailabilityStatus,
  };
  const cards: PermissionRequest[] = [],
    events: GoogleReadAnswered[] = [],
    deliveries: GoogleReadAnswered[] = [],
    audits: GoogleCallAudit[] = [],
    reports: string[] = [];
  // A write the database refuses (#5268 review F1). Its message quotes mail, so a report must never repeat it.
  const refused = () =>
    Promise.reject(
      Object.assign(new Error("Disk full while writing Penelope's letter"), {
        name: "SQLiteError",
        code: "SQLITE_FULL",
      }),
    );
  // Wrapped on the store itself, so a test's spy on `h.store` still reaches the host.
  const record = store.recordItems,
    mark = store.markItemGap;
  store.recordItems = (...args) => (state.recordFails ? refused() : record(...args));
  store.markItemGap = (...args) => (state.gapFails ? refused() : mark(...args));
  const select = store.selectAnswer;
  store.selectAnswer = async (...args) => {
    await select(...args);
    state.onSelect?.();
  };
  let decide: (card: PermissionRequest) => Promise<PermissionDecision> = async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
  });
  const mail = ithacaMail();
  if (options.incompleteSearch) mail.search_threads = { data: { threads: [{ id: HALL }] } };
  options.edit?.(mail);
  const counts = new Map<string, number>();
  const fake = fakeMcp({
    respond: (name, args) => {
      const response =
        mail[`${name} ${args.threadId ?? args.messageId ?? args.draftId}`] ?? mail[name];
      if (name === "list_labels") return response;
      const key = `${name}:${args.threadId ?? args.messageId ?? args.query}`;
      const n = counts.get(key) ?? 0;
      counts.set(key, n + 1);
      const dialog = typeof options.dialog === "function" ? options.dialog(name) : options.dialog;
      return n % 2 === 0 ? { result: dialog ?? prompt(CHOICES, LABELS) } : response;
    },
  });
  dispose.push(() => fake.stop());
  const status = async () => {
    state.onStatus?.();
    return structuredClone(state.status);
  };
  const host = () =>
    createGoogleToolsHost({
      training: TRAINING_CONFIRMED,
      credential: {
        status,
        accessToken: async () => {
          state.onToken?.();
          return "loom";
        },
        onInvalidToken: async () => false,
      },
      fetch: fake.fetch,
      principal: () => (state.owner ? "owner" : "none"),
      now: () => state.now,
      audit: (_scope, event) => {
        audits.push(event);
      },
      report: (message) => {
        reports.push(message);
      },
      untrusted: async () => {
        if (state.taintFails) throw new Error("The taint ledger is full.");
      },
      // Without the record (#5268): a host with no chat state to keep names in, so nothing can name a later read's mail.
      readApprovals:
        options.record === false
          ? undefined
          : {
              store,
              brainId: "ithaca",
              hostEpoch: state.epoch,
              policyHash: () => state.hash,
              answered: (answer) => {
                deliveries.push(answer);
                if (state.answeredFails) throw new Error("The herald lost the way to the hall");
                events.push(answer);
              },
            },
    });
  let tools = host();
  const turn = (overrides: Partial<GoogleToolsTurn> = {}): GoogleToolsTurn => {
    const hash = state.hash;
    return {
      turnId: "turn-ithaca",
      sessionId: () => "session-ithaca",
      principalId: owner.id,
      posture: "interactive",
      policy: () => POLICY,
      policyHash: () => hash,
      routing: async () => null,
      tainted: () => state.tainted,
      isCurrent: () => state.current,
      requestPermission: async (request) => {
        cards.push(structuredClone(request));
        return decide(request);
      },
      ...overrides,
    };
  };
  const read = (overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: HALL, view: "structured" },
    });
  const search = (overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_search",
      input: { query: "from:penelope", view: "structured" },
    });
  const thread = (id: string, overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id, view: "structured" },
    });
  const message = (overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_read",
      input: { target: "message", id: HALL_REPLY, view: "structured" },
    });
  const gaps = () => db.query("SELECT session_id, cause, detail FROM google_read_item_gaps").all();
  const resetPrompts = () => counts.clear();
  const rows = () =>
    db.query("SELECT * FROM google_read_grants").all() as { id: string; answered_count: number }[];
  const answers = () => fake.requests.filter((r) => r.params.inputResponses).map((r) => r.params);
  return {
    db,
    owner,
    store,
    state,
    cards,
    events,
    deliveries,
    audits,
    reports,
    fake,
    tools,
    turn,
    read,
    search,
    thread,
    message,
    gaps,
    resetPrompts,
    rows,
    answers,
    decide: (next: typeof decide) => {
      decide = next;
    },
    restart: async () => {
      state.epoch = "ithaca-host-next";
      tools = host();
      await store.clearOldEpochs(state.epoch);
    },
  };
}

for (const choice of CHOICES)
  test(`google read card relays ${choice} unchanged with requestState`, async () => {
    const h = harness();
    h.decide(async () =>
      choice === "DENY_ONCE"
        ? { behavior: "deny", message: "Keep the loom closed", userDenied: true }
        : { behavior: "allow", updatedInput: { choice } },
    );
    const result = await h.read();
    expect(h.cards, "GOOGLE_ONE_READ_CARD").toHaveLength(1);
    expect(h.cards[0], "GOOGLE_DIALOG_UNCHANGED").toMatchObject({
      kind: "google",
      input: {
        request: "read",
        operation: "gmail.thread.get",
        tool: "get_thread",
        arguments: { threadId: HALL, messageFormat: "FULL_CONTENT" },
        choices: CHOICES,
        labels: LABELS,
        message: "Penelope waits at the loom",
        question: "Loom",
        sessionGrant: true,
      },
    });
    expect(h.answers(), "GOOGLE_CHOICE_AND_STATE").toEqual([
      expect.objectContaining({
        requestState: " loom / 12 ",
        inputResponses: {
          approval_choice: { action: "accept", content: { approval_choice: choice } },
        },
      }),
    ]);
    expect(result, "GOOGLE_READ_OUTCOME").toMatchObject(
      choice === "DENY_ONCE" ? { ok: false, error: { code: "approval_denied" } } : { ok: true },
    );
    expect(JSON.stringify(result), "GOOGLE_DIALOG_NOT_MODEL").not.toContain(
      "Penelope waits at the loom",
    );
    expect(JSON.stringify(result), "GOOGLE_LABEL_NOT_MODEL").not.toContain(
      "Penelope's custom choice",
    );
    expect(h.audits[0]?.approvals, "GOOGLE_METADATA_AUDIT").toEqual([
      { tool: "get_thread", answeredBy: "card", choice, reason: null },
    ]);
    expect(JSON.stringify(h.audits), "GOOGLE_AUDIT_NO_DIALOG").not.toContain(
      "Penelope waits at the loom",
    );
  });

test("google concurrent reads retain their causing tool calls through card delivery (#5288)", async () => {
  const h = harness();
  const results = await Promise.all([
    h.read({ sourceToolUseId: "step-loom" }),
    h.tools.call(h.turn({ sourceToolUseId: "step-hall" }), {
      tool: "brain_google_gmail_read",
      input: { target: "message", id: HALL_REPLY, view: "structured" },
    }),
  ]);
  expect(results.map((result) => result.ok)).toEqual([true, true]);
  expect(h.cards).toHaveLength(2);
  const pairs = h.cards.map((card) => [card.input.operation, card.sourceToolUseId]);
  expect(pairs, "GOOGLE_CALL_CORRELATION").toEqual(
    expect.arrayContaining([
      ["gmail.thread.get", "step-loom"],
      ["gmail.message.get", "step-hall"],
    ]),
  );
  for (const card of h.cards) {
    expect(card.toolUseId).toStartWith("google-read-");
    expect(card.toolUseId).not.toBe(card.sourceToolUseId);
    const frame = serverMessageSchema.parse(approvalRequestFrame(card, true));
    expect(frame, "GOOGLE_FRAME_CORRELATION").toMatchObject({
      toolUseId: card.toolUseId,
      sourceToolUseId: card.sourceToolUseId,
    });
  }
  for (const id of ["step-loom", "step-hall"]) {
    expect(JSON.stringify(results), "GOOGLE_CORRELATION_NOT_PROVIDER_INPUT").not.toContain(id);
    expect(JSON.stringify(h.fake.requests), "GOOGLE_CORRELATION_NOT_GOOGLE_INPUT").not.toContain(
      id,
    );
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
    expect(parsed, "GOOGLE_BAD_CORRELATION_KEEPS_CARD").toMatchObject({
      type: "tool_approval_request",
      kind: "google",
      toolUseId: frame.toolUseId,
    });
    expect((parsed as { sourceToolUseId?: string }).sourceToolUseId).toBeUndefined();
  }
});

test("google dialog is bounded on code points, flags cuts and never shows a page token", async () => {
  const dialog = prompt(
    CHOICES,
    LABELS.map(() => "x".repeat(255) + "\u{1f6f6}"),
  );
  dialog.inputRequests.approval_choice.params.message = "x".repeat(4095) + "\u{1f6f6}";
  dialog.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "q".repeat(511) + "\u{1f6f6}";
  const h = harness({ dialog });
  await h.search();
  const card = h.cards[0]!.input as GoogleReadApproval;
  expect(card, "GOOGLE_BOUNDED_DIALOG").toMatchObject({
    message: "x".repeat(4095),
    messageTruncated: true,
    question: "q".repeat(511),
    questionTruncated: true,
    labels: CHOICES.map(() => "x".repeat(255)),
    labelsTruncated: CHOICES.map(() => true),
  });
  expect(GOOGLE_READ_APPROVAL_SCHEMA.safeParse(card).success, "GOOGLE_CARD_VALID").toBe(true);
  const result = await h.tools.call(h.turn(), {
    tool: "brain_google_gmail_search",
    input: { query: "from:penelope", view: "structured" },
  });
  expect(result.ok).toBe(true);
  const cursor =
    result.ok && "kind" in result.result && result.result.kind === "search"
      ? result.result.next_cursor
      : null;
  expect(typeof cursor).toBe("string");
  await h.tools.call(h.turn(), {
    tool: "brain_google_gmail_search",
    input: { query: "from:penelope", cursor: cursor!, view: "structured" },
  });
  expect(h.cards).toHaveLength(3);
  expect(h.cards[2]!.input.arguments, "GOOGLE_PAGE_TOKEN_HIDDEN").toEqual({
    query: "from:penelope",
    pageSize: 10,
  });
});

for (const [label, choices] of [
  ["too many", Array.from({ length: 17 }, (_, i) => `LOOM_${i}`)],
  ["too long", ["x".repeat(129)]],
] as const)
  test(`google ${label} choices fail closed without a card or answer`, async () => {
    const h = harness({ dialog: prompt([...choices]) });
    expect(await h.read(), "GOOGLE_OVERSIZED_CHOICES_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(h.cards, "GOOGLE_OVERSIZED_CHOICES_NO_CARD").toEqual([]);
    expect(h.answers()).toEqual([]);
    expect(h.audits[0]?.approvals?.[0]?.reason, "GOOGLE_OVERSIZED_AUDIT").toBe("invalid_payload");
    expect(GOOGLE_READ_APPROVAL_LIMITS.choiceChars).toBe(128);
  });

for (const mode of ["voice", "no surface", "stale", "expired"] as const)
  test(`google ${mode} read sends no approval answer`, async () => {
    const h = harness();
    if (mode === "expired") h.decide(async () => ({ behavior: "deny", message: "Turn ended" }));
    const overrides: Partial<GoogleToolsTurn> =
      mode === "voice"
        ? { posture: "voice" }
        : mode === "no surface"
          ? { requestPermission: undefined }
          : mode === "stale"
            ? { isCurrent: () => false }
            : {};
    expect(await h.read(overrides), "GOOGLE_NO_CARD_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(h.cards, "GOOGLE_NO_CARD").toHaveLength(mode === "expired" ? 1 : 0);
    expect(h.answers(), "GOOGLE_NO_RETRY").toEqual([]);
    // #5381: each mode's own decline, so a later check cannot stand in for it. A stale turn is refused as the approval begins.
    expect(h.audits[0]?.approvals, "GOOGLE_NO_CARD_REASON").toEqual([
      {
        tool: "get_thread",
        answeredBy: "none",
        choice: null,
        reason: mode === "expired" ? "unanswered" : "no_card",
      },
    ]);
  });

test("google session grant answers only its operation, survives taint and answers voice", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.rows()).toHaveLength(1);
  h.state.tainted = true;
  const voice = await h.read({ posture: "voice" });
  expect(voice, "GOOGLE_VOICE_USES_GRANT").toMatchObject({ ok: true });
  expect(JSON.stringify(voice), "GOOGLE_ANSWERED_DIALOG_NOT_MODEL").not.toContain(
    "Penelope waits at the loom",
  );
  expect(h.cards, "GOOGLE_GRANT_NO_CARD").toHaveLength(1);
  expect(h.events, "GOOGLE_ONE_ANSWERED_EVENT").toHaveLength(1);
  expect(h.events[0], "GOOGLE_GRANT_EVENT").toMatchObject({
    operation: "gmail.thread.get",
    choice: "ALLOW_ONCE",
    answeredBy: { kind: "grant", id: h.rows()[0]!.id },
    approval: { message: "Penelope waits at the loom", labels: LABELS },
  });
  expect(h.store.answers("session-ithaca"), "GOOGLE_ANSWER_RELOAD").toEqual(h.events);
  expect(await h.search()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_OTHER_OPERATION_NEEDS_CARD").toHaveLength(2);
});

/** How the request carrying a granted read's answer can fail before it leaves, and the cause each records (#5576). */
const NEVER_LEFT: Array<
  [string, (h: ReturnType<typeof harness>, cancel: AbortController) => void, string]
> = [
  [
    "its token fails",
    () => {
      throw new Error("The loom's keyring is closed.");
    },
    "credential",
  ],
  ["its call is cancelled", (_h, cancel) => cancel.abort(), "cancelled"],
];
for (const [what, fail, reason] of NEVER_LEFT)
  test(`google answer a session grant chose, whose request fails before it leaves because ${what}, is withheld and never reads as answered (#5576)`, async () => {
    const h = harness();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }));
    expect(await h.read(), "NEVER_LEFT_GRANTED").toMatchObject({ ok: true });
    const cancel = new AbortController();
    // The grant answers the next read, and its item is emitted before the request carrying that answer takes its token.
    h.state.onToken = () => {
      if (h.events.length === 1) {
        h.state.onToken = undefined;
        fail(h, cancel);
      }
    };
    const result = await h.read({ signal: cancel.signal });
    expect(result, "NEVER_LEFT_READ_REFUSED").toMatchObject({ ok: false });
    expect(h.answers(), "NEVER_LEFT_ONLY_CARD_ANSWER_SENT").toHaveLength(1);
    const shown = h.events[0]!;
    expect(shown, "NEVER_LEFT_ITEM_SHOWN_FIRST").toMatchObject({ answeredBy: { kind: "grant" } });
    const withheld = { ...shown, withheld: { reason } };
    expect(h.events, "NEVER_LEFT_FRAME").toEqual([shown, withheld]);
    expect(h.store.answers("session-ithaca"), "NEVER_LEFT_REPLAY").toEqual([withheld]);
    expect(h.audits[1]?.approvals, "NEVER_LEFT_AUDIT").toEqual([
      { tool: "get_thread", answeredBy: "grant", choice: null, reason, withheld: true },
    ]);
  });

for (const lapse of [
  "24 hours",
  "host process",
  "policy hash",
  "disconnect",
  "account mismatch",
  "authority loss",
  "reconnection",
  "end grant",
] as const)
  test(`google read grant lapses on ${lapse}`, async () => {
    const h = harness();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }));
    await h.read();
    expect(h.rows()).toHaveLength(1);
    h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }));
    if (lapse === "24 hours") h.state.now += 86_400_000;
    if (lapse === "host process") await h.restart();
    if (lapse === "policy hash") h.state.hash = "ithaca-policy-next";
    if (lapse === "end grant")
      await h.store.end("session-ithaca", h.owner.id, "ithaca", h.rows()[0]!.id);
    if (lapse === "reconnection") h.state.status.connectedAt = "2026-07-12T10:00:00Z";
    if (lapse === "disconnect" || lapse === "account mismatch" || lapse === "authority loss") {
      if (lapse === "disconnect") h.state.status.state = "unavailable";
      if (lapse === "account mismatch") h.state.status.account!.email = "penelope@example.com";
      if (lapse === "authority loss") h.state.owner = false;
      expect(await h.read()).toMatchObject({ ok: false });
      h.state.status.state = "available";
      h.state.status.account!.email = "odysseus@example.com";
      h.state.owner = true;
    }
    expect(await h.read(), "GOOGLE_LAPSE_READ_STILL_USABLE").toMatchObject({ ok: true });
    expect(h.cards, "GOOGLE_LAPSE_REQUIRES_CARD").toHaveLength(2);
    expect(h.events, "GOOGLE_LAPSED_NOT_ANSWERED_BY_GRANT").toEqual([]);
  });

test("google grant reserves at most 100 answers under concurrent reads", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  await h.read();
  const c = {
    sessionId: "session-ithaca",
    principalId: h.owner.id,
    brainId: "ithaca",
    accountIdentity: (
      h.db.query("SELECT account_identity FROM google_read_grants").get() as {
        account_identity: string;
      }
    ).account_identity,
    hostEpoch: "ithaca-host",
    policyHash: h.state.hash,
    now: h.state.now,
    authorized: true,
  };
  const reservations = await Promise.all(
    Array.from({ length: 101 }, () => h.store.reserve(c, "gmail.thread.get")),
  );
  expect(reservations.filter(Boolean), "GOOGLE_ATOMIC_LIMIT").toHaveLength(100);
  expect(h.rows()[0]!.answered_count, "GOOGLE_ANSWER_LIMIT").toBe(100);
  expect(await h.read({ posture: "voice" }), "GOOGLE_EXHAUSTED_VOICE").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
});

test("google search owns its hit approvals but a model thread read still raises a card", async () => {
  const h = harness({ incompleteSearch: true });
  expect(await h.search()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_SEARCH_ONLY_ONE_CARD").toHaveLength(1);
  expect(h.cards[0]!.input.operation).toBe("gmail.search");
  expect(h.events, "GOOGLE_SEARCH_ONE_ANSWERED").toHaveLength(1);
  expect(h.events[0], "GOOGLE_SEARCH_EVENT").toMatchObject({
    operation: "gmail.search",
    tool: "get_thread",
    answeredBy: { kind: "search" },
    choice: "ALLOW_ONCE",
  });
  expect(h.audits[0]?.approvals?.map((x) => x.answeredBy)).toEqual(["card", "search"]);
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.cards, "GOOGLE_MODEL_THREAD_NEEDS_CARD").toHaveLength(2);
  expect(h.cards[1]!.input.operation).toBe("gmail.thread.get");
});

/** Every answer row the session database holds, pending or selected (#5388): a pending one is never served. */
const answerRows = (h: ReturnType<typeof harness>) =>
  (
    h.db.query("SELECT answer_json FROM google_read_answers").all() as { answer_json: string }[]
  ).map((row) => JSON.parse(row.answer_json) as GoogleReadAnswered);

// #5376: a search answers its own hit's read itself (`answeredBy` of kind `search`), with no card. Each decline
// before that answer ends the hit's read locally: Google gets no answer, and the host records and delivers nothing.
// The reason lives only in the owner's audit; Google receives none. The search still returns, without the hit.
function expectSearchHitDeclined(h: ReturnType<typeof harness>, result: unknown, reason: string) {
  expect(h.audits[0]?.approvals, "GOOGLE_SEARCH_HIT_DECLINE_REASON").toEqual([
    { tool: "search_threads", answeredBy: "card", choice: "ALLOW_ONCE", reason: null },
    { tool: "get_thread", answeredBy: "none", choice: null, reason },
  ]);
  expect(
    h.answers().map((p) => [p.name, p.inputResponses]),
    "GOOGLE_SEARCH_HIT_NO_ALLOW_ONCE",
  ).toEqual([
    [
      "search_threads",
      { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
    ],
  ]);
  // Counted across every chat: a row left under another session is still a recorded answer.
  expect(
    h.db.query("SELECT COUNT(*) AS n FROM google_read_answers").get(),
    "GOOGLE_SEARCH_HIT_NOTHING_RECORDED",
  ).toEqual({ n: 0 });
  expect(h.events, "GOOGLE_SEARCH_HIT_NOTHING_DELIVERED").toEqual([]);
  expect(result, "GOOGLE_SEARCH_RETURNS_WITHOUT_ITS_HIT").toMatchObject({
    ok: true,
    result: { kind: "search", threads: [] },
  });
}

test("a policy edit while the host prepares a search's hit answer declines it before anything is recorded (#5376)", async () => {
  const h = harness({ incompleteSearch: true });
  // The hit's approval reconciles grants once Google has asked to read the hit; the owner edits the policy meanwhile.
  const original = h.store.reconcile.bind(h.store);
  const edit = spyOn(h.store, "reconcile").mockImplementation(async (c) => {
    await original(c);
    if (h.fake.calls.includes("get_thread")) h.state.hash = "ithaca-policy-next";
  });
  const recorded = spyOn(h.store, "recordAnswer");
  try {
    const result = await h.search();
    expect(recorded, "GOOGLE_SEARCH_STALE_BEFORE_RECORDING").not.toHaveBeenCalled();
    expectSearchHitDeclined(h, result, "stale_authority");
  } finally {
    edit.mockRestore();
    recorded.mockRestore();
  }
});

for (const cause of ["the host keeps no record", "the turn has no chat"] as const)
  test(`a search's hit answer with no answered record to keep (${cause}) is declined (#5376)`, async () => {
    const h = harness({ incompleteSearch: true, record: cause !== "the host keeps no record" });
    const result = await h.search(
      cause === "the turn has no chat" ? { sessionId: () => null } : {},
    );
    expectSearchHitDeclined(h, result, "answer_recording_unavailable");
  });

for (const fault of ["credential loss", "uncertain commit"] as const)
  test(`${fault} while a search's hit answer is recorded discards it and sends nothing (#5376)`, async () => {
    const h = harness({ incompleteSearch: true });
    const original = h.store.recordAnswer.bind(h.store);
    let written: GoogleReadAnswered[] = [];
    const record = spyOn(h.store, "recordAnswer").mockImplementation(async (answer) => {
      await original(answer);
      written = answerRows(h);
      if (fault === "credential loss") h.state.status.state = "unavailable";
      else throw new Error("The loom ledger reply was lost");
    });
    try {
      const result = await h.search();
      expect(written, "GOOGLE_SEARCH_HIT_ANSWER_WRITTEN").toEqual([
        expect.objectContaining({
          sessionId: "session-ithaca",
          tool: "get_thread",
          answeredBy: { kind: "search" },
        }),
      ]);
      expectSearchHitDeclined(
        h,
        result,
        fault === "credential loss" ? "stale_authority" : "approval_storage_unavailable",
      );
    } finally {
      record.mockRestore();
    }
  });

test("a search hit whose dialog no card could show is declined (#5381)", async () => {
  const h = harness({
    incompleteSearch: true,
    dialog: (tool) =>
      tool === "get_thread" ? prompt(Array.from({ length: 17 }, (_, i) => `LOOM_${i}`)) : undefined,
  });
  expectSearchHitDeclined(h, await h.search(), "invalid_payload");
});

// A read the model asked for: a thread read, answered by the owner's card or by a session grant.
const SESSION_CHOICE = async (): Promise<PermissionDecision> => ({
  behavior: "allow",
  updatedInput: { choice: "ALLOW_ONCE" },
  forSession: true,
});
const grantIds = (h: ReturnType<typeof harness>) => h.rows().map((row) => row.id);
/** A thread read the owner allows for the session: one card, one answer to Google, one grant. */
async function grantSession(h: ReturnType<typeof harness>) {
  h.decide(SESSION_CHOICE);
  expect(await h.read(), "GOOGLE_SESSION_GRANT_GIVEN").toMatchObject({ ok: true });
  const before = { answers: h.answers().length, grants: grantIds(h) };
  expect(before, "GOOGLE_SESSION_GRANT_KEPT").toEqual({ answers: 1, grants: [expect.any(String)] });
  return before;
}

// #5380, #5381: a declined thread read ends locally. The reason lives only in the owner's audit; Google gets no
// answer for the read, and the host records and delivers nothing for it. `before` is what an earlier read left:
// its answer to Google, and the grants left live, so none this read made outlives it. `row` names the issue row
// a test pins (#5389), and is appended to each assertion's name.
function expectReadDeclined(
  h: ReturnType<typeof harness>,
  result: unknown,
  reason: string,
  before: { answers: number; grants: string[] } = { answers: 0, grants: [] },
  row?: string,
) {
  const name = (assertion: string) => (row ? `${assertion} [${row}]` : assertion);
  expect(h.audits.at(-1)?.approvals, name("GOOGLE_READ_DECLINE_REASON")).toEqual([
    { tool: "get_thread", answeredBy: "none", choice: null, reason },
  ]);
  expect(h.answers().slice(before.answers), name("GOOGLE_READ_DECLINE_NO_ANSWER")).toEqual([]);
  // Counted across every chat: a row left under another session is still a recorded answer.
  expect(
    h.db.query("SELECT COUNT(*) AS n FROM google_read_answers").get(),
    name("GOOGLE_READ_DECLINE_NOTHING_RECORDED"),
  ).toEqual({ n: 0 });
  expect(h.events, name("GOOGLE_READ_DECLINE_NOTHING_DELIVERED")).toEqual([]);
  expect(grantIds(h), name("GOOGLE_READ_DECLINE_NO_LIVE_GRANT")).toEqual(before.grants);
  expect(result, name("GOOGLE_READ_DECLINE_DENIED")).toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
}

// ── #5380: a throw no inner handler owns reaches the approval's fail-closed catch, which ends the read ──

test("a credential check that throws once Google asks for a read's answer ends the read locally (#5380)", async () => {
  const h = harness();
  // The host's own checks before the call pass; the approval's check of the credential then throws.
  h.state.onStatus = () => {
    if (h.fake.calls.includes("get_thread"))
      throw new Error("The loom's key ledger cannot be read");
  };
  const result = await h.read();
  expect(h.cards, "GOOGLE_FAIL_CLOSED_NO_CARD").toEqual([]);
  expectReadDeclined(h, result, "approval_storage_unavailable");
});

test("a turn whose policy cannot be read once Google asks for a read's answer ends the read locally (#5380)", async () => {
  const h = harness();
  const result = await h.read({
    policy: () => {
      if (h.fake.calls.includes("get_thread")) throw new Error("The turn's policy scroll is torn");
      return POLICY;
    },
  });
  expect(h.cards, "GOOGLE_FAIL_CLOSED_NO_CARD").toEqual([]);
  expectReadDeclined(h, result, "approval_storage_unavailable");
});

test("a card the turn fails to raise ends the read locally (#5380)", async () => {
  const h = harness();
  h.decide(async () => {
    throw new Error("The loom's card cannot be woven");
  });
  const result = await h.read();
  expect(h.cards, "GOOGLE_FAIL_CLOSED_CARD_ASKED").toHaveLength(1);
  expectReadDeclined(h, result, "approval_storage_unavailable");
});

test("a grant reservation that throws ends the read locally and leaves the owner's grant as it was (#5380)", async () => {
  const h = harness();
  const before = await grantSession(h);
  const fault = spyOn(h.store, "reserve").mockRejectedValue(new Error("The loom ledger is busy"));
  try {
    const result = await h.read();
    expect(fault, "GOOGLE_FAIL_CLOSED_RESERVE_TRIED").toHaveBeenCalledTimes(1);
    expect(h.cards, "GOOGLE_FAIL_CLOSED_NO_NEW_CARD").toHaveLength(1);
    expectReadDeclined(h, result, "approval_storage_unavailable", before);
  } finally {
    fault.mockRestore();
  }
});

// The discard commits and then its reply is lost too, so nothing stays recorded and the throw reaches the outer catch.
// After credential loss the discard runs inside the recording's own try, so its catch discards once more first.
for (const fault of ["credential loss", "uncertain commit"] as const)
  test(`a discard that throws after ${fault} while a grant's answer is recorded ends the read locally (#5380)`, async () => {
    const h = harness();
    const before = await grantSession(h);
    const record = h.store.recordAnswer.bind(h.store),
      discard = h.store.discardAnswer.bind(h.store);
    const recording = spyOn(h.store, "recordAnswer").mockImplementation(async (answer) => {
      await record(answer);
      if (fault === "credential loss") h.state.status.state = "unavailable";
      else throw new Error("The loom ledger reply was lost");
    });
    const discarding = spyOn(h.store, "discardAnswer").mockImplementation(async (...args) => {
      await discard(...args);
      throw new Error("The loom ledger reply was lost again");
    });
    try {
      const result = await h.read();
      expect(discarding, "GOOGLE_FAIL_CLOSED_DISCARD_TRIED").toHaveBeenCalledTimes(
        fault === "credential loss" ? 2 : 1,
      );
      // A lost credential voids every read grant; an uncertain commit leaves the owner's grant as it was.
      expectReadDeclined(
        h,
        result,
        "approval_storage_unavailable",
        fault === "credential loss" ? { ...before, grants: [] } : before,
      );
    } finally {
      recording.mockRestore();
      discarding.mockRestore();
    }
  });

test("a grant withdrawal that throws after the credential changes ends the read locally (#5380)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const grant = h.store.grant.bind(h.store);
  const granting = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    h.state.status.state = "unavailable";
  });
  const ending = spyOn(h.store, "end").mockRejectedValue(new Error("The loom ledger is busy"));
  try {
    const result = await h.read();
    expect(granting, "GOOGLE_FAIL_CLOSED_GRANT_WRITTEN").toHaveBeenCalledTimes(1);
    expect(ending, "GOOGLE_FAIL_CLOSED_WITHDRAWAL_TRIED").toHaveBeenCalledTimes(1);
    expectReadDeclined(h, result, "approval_storage_unavailable");
  } finally {
    granting.mockRestore();
    ending.mockRestore();
  }
});

// ── #5381: each decline is driven on its own path, and its reason pins it ──

for (const lapse of ["disconnect", "account mismatch"] as const)
  test(`a credential ${lapse} once Google asks for a read's answer declines it before any card (#5381)`, async () => {
    const h = harness();
    // The host opened the call on an available credential; it lapses before the approval checks it.
    h.state.onStatus = () => {
      if (!h.fake.calls.includes("get_thread")) return;
      if (lapse === "disconnect") h.state.status.state = "unavailable";
      else h.state.status.account!.email = "penelope@example.com";
    };
    const result = await h.read();
    expect(h.cards, "GOOGLE_LAPSED_CREDENTIAL_NO_CARD").toEqual([]);
    expectReadDeclined(h, result, "credential_unavailable");
  });

test("a turn that ends while the approval reconciles its grants declines the read before any card (#5381)", async () => {
  const h = harness();
  const reconcile = h.store.reconcile.bind(h.store);
  const lapse = spyOn(h.store, "reconcile").mockImplementation(async (c) => {
    await reconcile(c);
    if (h.fake.calls.includes("get_thread")) h.state.current = false;
  });
  try {
    const result = await h.read();
    expect(h.cards, "GOOGLE_ENDED_TURN_NO_CARD").toEqual([]);
    expectReadDeclined(h, result, "stale_authority");
  } finally {
    lapse.mockRestore();
  }
});

// The owner edits the policy while the approval looks for a session grant. With a grant, its answer is declined
// before anything is recorded; without one, no card is raised for the stale turn.
for (const granted of [true, false])
  test(`a policy edit while the approval looks for a grant ${granted ? "declines the grant's answer before recording it" : "raises no card"} (#5381)`, async () => {
    const h = harness();
    const before = granted ? await grantSession(h) : { answers: 0, grants: [] };
    const reserve = h.store.reserve.bind(h.store);
    const reserved: unknown[] = [];
    const edit = spyOn(h.store, "reserve").mockImplementation(async (...args) => {
      const grant = await reserve(...args);
      reserved.push(grant);
      h.state.hash = "ithaca-policy-next";
      return grant;
    });
    const recorded = spyOn(h.store, "recordAnswer");
    try {
      const result = await h.read();
      expect(reserved, "GOOGLE_EDIT_AFTER_RESERVATION").toEqual([
        granted ? expect.objectContaining({ id: before.grants[0] }) : null,
      ]);
      expect(recorded, "GOOGLE_EDIT_DECLINED_BEFORE_RECORDING").not.toHaveBeenCalled();
      expect(h.cards, "GOOGLE_EDIT_NO_NEW_CARD").toHaveLength(granted ? 1 : 0);
      expectReadDeclined(h, result, granted ? "stale_authority" : "no_card", before);
    } finally {
      edit.mockRestore();
      recorded.mockRestore();
    }
  });

test("an uncertain commit while a grant's answer is recorded discards it and sends nothing (#5381)", async () => {
  const h = harness();
  const before = await grantSession(h);
  const record = h.store.recordAnswer.bind(h.store);
  let written: GoogleReadAnswered[] = [];
  const fault = spyOn(h.store, "recordAnswer").mockImplementation(async (answer) => {
    await record(answer);
    written = answerRows(h);
    throw new Error("The loom ledger reply was lost");
  });
  try {
    const result = await h.read();
    expect(written, "GOOGLE_GRANT_ANSWER_WRITTEN").toEqual([
      expect.objectContaining({
        sessionId: "session-ithaca",
        tool: "get_thread",
        answeredBy: { kind: "grant", id: before.grants[0] },
      }),
    ]);
    expectReadDeclined(h, result, "approval_storage_unavailable", before);
  } finally {
    fault.mockRestore();
  }
});

// ── #5388: an answer is recorded pending and selected only once the last check passes. A declined read's
// answer is never shown to the owner, even when the delete of its row fails. ──

/** A session database in a file, so a test can reopen it as a restarted host would. */
function databaseFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-read-answers-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ui.db");
}
/** The host restarts: nothing in memory survives, and a fresh store reads the same database file. */
function restart(h: ReturnType<typeof harness>, path: string) {
  h.db.close();
  const db = createUiDb(path);
  dispose.push(() => db.close());
  return { db, store: createGoogleReadGrants(db) };
}
/** A delete the database refuses before it removes anything: the row stays. */
const REFUSED_DELETE = () => new Error("The loom ledger refused the delete");

for (const path of ["grant", "search hit"] as const)
  for (const fault of ["credential loss", "uncertain commit"] as const)
    test(`a ${path}'s answer declined after ${fault} is never served when its delete fails, nor after a restart (#5388)`, async () => {
      const file = databaseFile();
      const h = harness({ incompleteSearch: path === "search hit", path: file });
      if (path === "grant") await grantSession(h);
      const record = h.store.recordAnswer.bind(h.store);
      const recording = spyOn(h.store, "recordAnswer").mockImplementation(async (answer) => {
        await record(answer);
        if (fault === "credential loss") h.state.status.state = "unavailable";
        else throw new Error("The loom ledger reply was lost");
      });
      const discarding = spyOn(h.store, "discardAnswer").mockRejectedValue(REFUSED_DELETE());
      try {
        const result = path === "grant" ? await h.read() : await h.search();
        // The reason each fault has had since #5380: the failed delete reaches the approval's fail-closed catch.
        expect(h.audits.at(-1)?.approvals?.at(-1), "GOOGLE_5388_DECLINE_REASON").toEqual({
          tool: "get_thread",
          answeredBy: "none",
          choice: null,
          reason: "approval_storage_unavailable",
        });
        expect(result, "GOOGLE_5388_READ_DECLINED").toMatchObject(
          path === "grant"
            ? { ok: false, error: { code: "approval_denied" } }
            : { ok: true, result: { kind: "search", threads: [] } },
        );
        expect(
          h.answers().map((p) => p.name),
          "GOOGLE_5388_NO_ALLOW_ONCE_SENT",
        ).toEqual(path === "grant" ? ["get_thread"] : ["search_threads"]);
        expect(discarding, "GOOGLE_5388_DELETE_TRIED").toHaveBeenCalled();
        expect(answerRows(h), "GOOGLE_5388_ROW_LEFT").toEqual([
          expect.objectContaining({
            tool: "get_thread",
            answeredBy:
              path === "grant" ? { kind: "grant", id: expect.any(String) } : { kind: "search" },
          }),
        ]);
        expect(h.store.answers("session-ithaca"), "GOOGLE_5388_NOT_SERVED").toEqual([]);
        expect(h.events, "GOOGLE_5388_NOTHING_DELIVERED").toEqual([]);
      } finally {
        recording.mockRestore();
        discarding.mockRestore();
      }
      const after = restart(h, file);
      expect(after.store.answers("session-ithaca"), "GOOGLE_5388_NOT_SERVED_AFTER_RESTART").toEqual(
        [],
      );
      // Host start removes the pending row the failed delete left.
      await after.store.clearOldEpochs("ithaca-host-next");
      expect(
        after.db.query("SELECT COUNT(*) AS n FROM google_read_answers").get(),
        "GOOGLE_5388_HOST_START_CLEARS_PENDING",
      ).toEqual({ n: 0 });
    });

// After the select the row is selected, so a decline must delete it again. When that delete works, nothing is left.
for (const cause of ["the select's reply is lost", "the turn ends during the select"] as const)
  test(`a grant's answer declined because ${cause} is deleted and sends nothing (#5388)`, async () => {
    const h = harness();
    const before = await grantSession(h);
    h.state.onSelect = () => {
      if (cause === "the select's reply is lost") throw new Error("The loom ledger reply was lost");
      h.state.current = false;
    };
    const result = await h.read();
    expectReadDeclined(
      h,
      result,
      cause === "the select's reply is lost" ? "approval_storage_unavailable" : "stale_authority",
      before,
    );
  });

// The residual: after the select, the delete fails too. Only this host's memory withholds the row, so a restart
// shows it as an answered read until the chat is deleted. The read stays declined, and Google got no answer.
for (const cause of ["the select's reply is lost", "the turn ends during the select"] as const)
  test(`a grant's answer declined because ${cause} is withheld when its delete fails, until a restart (#5388)`, async () => {
    const file = databaseFile();
    const h = harness({ path: file });
    await grantSession(h);
    h.state.onSelect = () => {
      if (cause === "the select's reply is lost") throw new Error("The loom ledger reply was lost");
      h.state.current = false;
    };
    const discarding = spyOn(h.store, "discardAnswer").mockRejectedValue(REFUSED_DELETE());
    try {
      const result = await h.read();
      expect(h.audits.at(-1)?.approvals, "GOOGLE_5388_RESIDUAL_DECLINED").toEqual([
        {
          tool: "get_thread",
          answeredBy: "none",
          choice: null,
          reason: "approval_storage_unavailable",
        },
      ]);
      expect(result, "GOOGLE_5388_RESIDUAL_DENIED").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
      expect(
        h.answers().map((p) => p.name),
        "GOOGLE_5388_RESIDUAL_NO_ALLOW_ONCE_SENT",
      ).toEqual(["get_thread"]);
      expect(
        h.db.query("SELECT selected FROM google_read_answers").all(),
        "GOOGLE_5388_RESIDUAL_ROW_SELECTED",
      ).toEqual([{ selected: 1 }]);
      expect(h.store.answers("session-ithaca"), "GOOGLE_5388_RESIDUAL_WITHHELD").toEqual([]);
      expect(h.events, "GOOGLE_5388_RESIDUAL_NOTHING_DELIVERED").toEqual([]);
    } finally {
      discarding.mockRestore();
    }
    const after = restart(h, file);
    await after.store.clearOldEpochs("ithaca-host-next");
    expect(after.store.answers("session-ithaca"), "GOOGLE_5388_RESIDUAL_RESTART_SHOWS_IT").toEqual([
      expect.objectContaining({
        tool: "get_thread",
        choice: "ALLOW_ONCE",
        answeredBy: { kind: "grant", id: expect.any(String) },
      }),
    ]);
  });

// The credential can change while the select waits. It is checked again after the select: a lost credential, or
// a reconnection that replaced it, declines the read. The selected answer is deleted, or withheld by this host when
// its delete fails too (the residual a restart can show).
for (const path of ["grant", "search hit"] as const)
  for (const change of ["is lost", "is reconnected"] as const)
    for (const deleteFails of [false, true])
      test(`a ${path}'s answer whose credential ${change} during the select is declined, and ${deleteFails ? "withheld when its delete fails" : "deleted"} (#5388)`, async () => {
        const h = harness({ incompleteSearch: path === "search hit" });
        if (path === "grant") await grantSession(h);
        h.state.onSelect = () => {
          if (change === "is lost") h.state.status.state = "unavailable";
          else h.state.status.connectedAt = "2026-07-12T10:00:00Z";
        };
        const discarding = deleteFails
          ? spyOn(h.store, "discardAnswer").mockRejectedValue(REFUSED_DELETE())
          : null;
        try {
          const result = path === "grant" ? await h.read() : await h.search();
          expect(
            h.audits.at(-1)?.approvals?.at(-1),
            "GOOGLE_5388_SELECT_CREDENTIAL_DECLINED",
          ).toEqual({
            tool: "get_thread",
            answeredBy: "none",
            choice: null,
            reason: deleteFails ? "approval_storage_unavailable" : "stale_authority",
          });
          expect(result, "GOOGLE_5388_SELECT_CREDENTIAL_READ_DECLINED").toMatchObject(
            path === "grant"
              ? { ok: false, error: { code: "approval_denied" } }
              : { ok: true, result: { kind: "search", threads: [] } },
          );
          expect(
            h.answers().map((p) => p.name),
            "GOOGLE_5388_SELECT_CREDENTIAL_NO_ALLOW_ONCE_SENT",
          ).toEqual(path === "grant" ? ["get_thread"] : ["search_threads"]);
          expect(
            h.db.query("SELECT selected FROM google_read_answers").all(),
            "GOOGLE_5388_SELECT_CREDENTIAL_ROW",
          ).toEqual(deleteFails ? [{ selected: 1 }] : []);
          expect(
            h.store.answers("session-ithaca"),
            "GOOGLE_5388_SELECT_CREDENTIAL_NOT_SERVED",
          ).toEqual([]);
          expect(h.events, "GOOGLE_5388_SELECT_CREDENTIAL_NOTHING_DELIVERED").toEqual([]);
          // A changed credential voids every read grant of the brain.
          expect(h.rows(), "GOOGLE_5388_SELECT_CREDENTIAL_GRANTS_VOID").toEqual([]);
        } finally {
          discarding?.mockRestore();
        }
      });

test("an answer is not served while its select is in flight, and is served once its read is answered (#5388)", async () => {
  const h = harness();
  await grantSession(h);
  let during: GoogleReadAnswered[] | undefined;
  h.state.onSelect = () => {
    during = h.store.answers("session-ithaca");
  };
  expect(await h.read(), "GOOGLE_5388_SELECTED_READ_ANSWERED").toMatchObject({ ok: true });
  expect(during, "GOOGLE_5388_NOT_SERVED_WHILE_SELECTING").toEqual([]);
  expect(h.events, "GOOGLE_5388_DELIVERED_ONCE").toHaveLength(1);
  expect(h.store.answers("session-ithaca"), "GOOGLE_5388_SERVED_ONCE_ANSWERED").toEqual(h.events);
});

test("pending answers are neither replayed nor take a replayed answer's place (#5388)", async () => {
  const h = harness({ incompleteSearch: true });
  await h.search();
  expect(h.events, "GOOGLE_5388_ONE_ANSWERED").toHaveLength(1);
  const served = h.events[0]!;
  for (let i = 0; i < GOOGLE_READ_ANSWER_REPLAY_LIMIT; i++)
    await h.store.recordAnswer({
      ...served,
      id: `loom-pending-${String(i).padStart(3, "0")}`,
      at: served.at + 60_000 + i,
    });
  expect(
    h.store.answers("session-ithaca"),
    "GOOGLE_5388_PENDING_NEITHER_SERVED_NOR_CROWDING",
  ).toEqual([served]);
});

// ── #5389: declines a later check would otherwise stand in for. Each test asserts its own reason, so removing
// its check fails it even where the read would still be declined. Every assertion's name carries its row. ──

const choicesOf = (h: ReturnType<typeof harness>) =>
  h.cards.map((card) => (card.input as GoogleReadApproval).choices);
const sessionChoicesOf = (h: ReturnType<typeof harness>) =>
  h.cards.map((card) => (card.input as GoogleReadApproval).sessionGrant);

test("an owner's denial of a card that offers no DENY_ONCE ends the read unanswered (#5389 row 1)", async () => {
  const offered = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS"];
  const h = harness({ dialog: prompt(offered) });
  h.decide(async () => ({ behavior: "deny", message: "Keep the loom closed", userDenied: true }));
  const result = await h.read();
  expect(choicesOf(h), "GOOGLE_DENY_NOT_OFFERED_CARD [row 1]").toEqual([offered]);
  // Google offered no DENY_ONCE, so none is sent, and the audit does not say the card answered with one.
  expectReadDeclined(h, result, "unanswered", undefined, "row 1");
});

test("an owner's answer that is not a well-formed choice is declined as invalid (#5389 row 2)", async () => {
  const h = harness();
  // A choice the card offered, carried with a field no answer has: the answer as a whole is refused.
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE", shroud: "unwoven at night" },
  }));
  const result = await h.read();
  expect(choicesOf(h), "GOOGLE_MALFORMED_ANSWER_CARD [row 2]").toEqual([CHOICES]);
  expectReadDeclined(h, result, "invalid_answer", undefined, "row 2");
});

test("an owner's choice the card did not offer is declined as invalid, not audited as the card's answer (#5389 row 3)", async () => {
  const h = harness();
  h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "UNRAVEL_AT_NIGHT" } }));
  const result = await h.read();
  expect(choicesOf(h), "GOOGLE_UNOFFERED_CHOICE_CARD [row 3]").toEqual([CHOICES]);
  expectReadDeclined(h, result, "invalid_answer", undefined, "row 3");
});

test("a session choice on a card that offered none is declined as invalid (#5389 row 4)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  // A turn with no chat forms no grant context, so its card offers no session choice.
  const result = await h.read({ sessionId: () => null });
  expect(sessionChoicesOf(h), "GOOGLE_SESSION_NOT_OFFERED_CARD [row 4]").toEqual([false]);
  expectReadDeclined(h, result, "invalid_answer", undefined, "row 4");
});

// A session grant the read cannot stand behind is deleted, counted across every chat; the in-memory
// withdrawal only covers this process until a restart invalidates the grant's epoch.
const grantCount = (h: ReturnType<typeof harness>) =>
  h.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();

test("a session grant that commits before its write fails is ended, not only withdrawn in memory (#5389 row 5)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const grant = h.store.grant.bind(h.store);
  let written: string[] = [];
  const fault = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    written = grantIds(h);
    throw new Error("The loom ledger reply was lost");
  });
  try {
    const result = await h.read();
    expect(written, "GOOGLE_UNCERTAIN_GRANT_WRITTEN [row 5]").toEqual([expect.any(String)]);
    expect(grantCount(h), "GOOGLE_UNCERTAIN_GRANT_ENDED [row 5]").toEqual({ n: 0 });
    expectReadDeclined(h, result, "grant_storage_failed", undefined, "row 5");
  } finally {
    fault.mockRestore();
  }
});

test("a session grant that goes stale as it commits and cannot be ended answers no later read (#5389 row 6)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const grant = h.store.grant.bind(h.store);
  let written: string[] = [];
  // The grant commits and the turn ends, so the recheck fails; ending the grant then fails too.
  const granting = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    written = grantIds(h);
    h.state.current = false;
  });
  const ending = spyOn(h.store, "end").mockRejectedValue(new Error("The loom ledger is busy"));
  let first: unknown,
    ends = 0;
  try {
    first = await h.read();
    ends = ending.mock.calls.length;
  } finally {
    granting.mockRestore();
    ending.mockRestore();
  }
  expect(written, "GOOGLE_STALE_GRANT_WRITTEN [row 6]").toEqual([expect.any(String)]);
  expect(ends, "GOOGLE_STALE_GRANT_END_TRIED [row 6]").toBe(1);
  expect(first, "GOOGLE_STALE_GRANT_DENIED [row 6]").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  // The failed end leaves the row; only this process's memory withdraws it.
  expect(grantIds(h), "GOOGLE_STALE_GRANT_ROW_LEFT [row 6]").toEqual(written);
  // A later turn that can raise no card: only the left grant could answer it.
  h.state.current = true;
  h.resetPrompts();
  const result = await h.read({ posture: "voice" });
  expectReadDeclined(h, result, "no_card", { answers: 0, grants: written }, "row 6");
});

for (const change of ["turn end", "policy edit", "chat change"] as const)
  test(`a session grant that goes stale (${change}) as it commits is ended (#5389 row 7)`, async () => {
    const h = harness();
    h.decide(SESSION_CHOICE);
    let session = "session-ithaca";
    const grant = h.store.grant.bind(h.store);
    let written: string[] = [];
    const granting = spyOn(h.store, "grant").mockImplementation(async (...args) => {
      await grant(...args);
      written = grantIds(h);
      if (change === "turn end") h.state.current = false;
      if (change === "policy edit") h.state.hash = "ithaca-policy-next";
      if (change === "chat change") session = "session-ithaca-fork";
    });
    try {
      const result = await h.read({ sessionId: () => session });
      expect(written, "GOOGLE_STALE_GRANT_WRITTEN [row 7]").toEqual([expect.any(String)]);
      expect(grantCount(h), "GOOGLE_STALE_GRANT_ENDED [row 7]").toEqual({ n: 0 });
      expectReadDeclined(h, result, "stale_authority", undefined, "row 7");
    } finally {
      granting.mockRestore();
    }
  });

// The turn's own identity, its policy hash (row 8) and its chat (row 9), changing during the call. Without a grant
// context only the baseline check sees the change. With one, a change before the baseline is taken leaves only
// the check against the context.
for (const identity of ["policy hash", "chat"] as const) {
  const row = identity === "policy hash" ? "row 8" : "row 9";
  const change = (turn: { hash: string; session: string }) => {
    if (identity === "policy hash") turn.hash = "ithaca-policy-next";
    else turn.session = "session-ithaca-fork";
  };

  test(`a turn whose own ${identity} changes while its card without grant context waits sends nothing (#5389 ${row})`, async () => {
    const h = harness();
    const turn = { hash: "ithaca-policy", session: "session-ithaca" };
    // The other half of the turn's identity leaves it without a grant context: a turn with no chat, or a turn
    // whose policy was edited earlier in the turn.
    const overrides: Partial<GoogleToolsTurn> =
      identity === "policy hash"
        ? { sessionId: () => null, policyHash: () => turn.hash }
        : { sessionId: () => turn.session, policyHash: () => "ithaca-policy-older" };
    h.decide(async () => {
      change(turn);
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
    });
    const result = await h.read(overrides);
    expect(sessionChoicesOf(h), `GOOGLE_TURN_IDENTITY_CONTEXTLESS_CARD [${row}]`).toEqual([false]);
    expectReadDeclined(h, result, "stale_authority", undefined, row);
  });

  test(`a turn whose own ${identity} changes once the approval holds its grant context raises no card (#5389 ${row})`, async () => {
    const h = harness();
    const turn = { hash: "ithaca-policy", session: "session-ithaca" };
    // The approval forms its grant context from the turn and reconciles grants with it. The change lands at the
    // turn's next check, before the approval takes its baseline, so only the context still names the old turn.
    let holding = false;
    const reconcile = h.store.reconcile.bind(h.store);
    const reconciling = spyOn(h.store, "reconcile").mockImplementation(async (c) => {
      await reconcile(c);
      if (h.fake.calls.includes("get_thread")) holding = true;
    });
    try {
      const result = await h.read({
        policyHash: () => turn.hash,
        sessionId: () => turn.session,
        isCurrent: () => {
          if (holding) change(turn);
          return h.state.current;
        },
      });
      expect(turn, `GOOGLE_TURN_IDENTITY_CHANGED [${row}]`).not.toEqual({
        hash: "ithaca-policy",
        session: "session-ithaca",
      });
      expect(h.cards, `GOOGLE_TURN_IDENTITY_NO_CARD [${row}]`).toEqual([]);
      expectReadDeclined(h, result, "no_card", undefined, row);
    } finally {
      reconciling.mockRestore();
    }
  });
}

// ── #5407: checks in `approve` that every host test survived without. Every assertion this section adds names its row. ──

/** A valid dialog Google may send for a read that offers no ALLOW_ONCE. */
const NO_ALLOW_ONCE = ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"];

test("a live session grant never answers a dialog that offers no ALLOW_ONCE (#5407 C1)", async () => {
  let offered: string[] | undefined;
  const h = harness({ dialog: () => (offered ? prompt(offered) : undefined) });
  const before = await grantSession(h);
  const spent = h.rows().map((row) => row.answered_count);
  offered = NO_ALLOW_ONCE;
  // A turn that can raise no card: only the grant could answer it.
  const result = await h.read({ posture: "voice" });
  expect(
    h.rows().map((row) => row.answered_count),
    "GOOGLE_NO_ALLOW_ONCE_GRANT_NOT_RESERVED [#5407 C1 grant]",
  ).toEqual(spent);
  expect(h.cards, "GOOGLE_NO_ALLOW_ONCE_GRANT_NO_CARD [#5407 C1 grant]").toHaveLength(1);
  expectReadDeclined(h, result, "no_card", before, "#5407 C1 grant");
});

test("a search never answers its hit's dialog that offers no ALLOW_ONCE (#5407 C1)", async () => {
  const h = harness({
    incompleteSearch: true,
    dialog: (tool) => (tool === "get_thread" ? prompt(NO_ALLOW_ONCE) : undefined),
  });
  // The owner allows the search. The hit's dialog then raises a card of its own, which ends unanswered.
  h.decide(async (card) =>
    card.input.tool === "get_thread"
      ? { behavior: "deny", message: "The ship sails on" }
      : { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } },
  );
  const result = await h.search();
  expectSearchHitDeclined(h, result, "unanswered");
  expect(
    h.cards.map((card) => [
      card.input.operation,
      card.input.tool,
      (card.input as GoogleReadApproval).choices,
      (card.input as GoogleReadApproval).sessionGrant,
    ]),
    "GOOGLE_NO_ALLOW_ONCE_SEARCH_HIT_CARD [#5407 C1 search]",
  ).toEqual([
    ["gmail.search", "search_threads", CHOICES, true],
    ["gmail.search", "get_thread", NO_ALLOW_ONCE, false],
  ]);
});

for (const path of ["grant", "search hit"] as const)
  test(`a ${path}'s answer whose delivery throws is still sent to Google and replayed from its record (#5407 C2)`, async () => {
    const row = `#5407 C2 ${path}`;
    const h = harness({ incompleteSearch: path === "search hit" });
    const before = path === "grant" ? await grantSession(h) : null;
    h.state.answeredFails = true;
    const tried = h.deliveries.length;
    const result = path === "grant" ? await h.read() : await h.search();
    const answeredBy =
      path === "grant"
        ? { kind: "grant" as const, id: before!.grants[0] }
        : { kind: "search" as const };
    expect(h.audits.at(-1)?.approvals?.at(-1), `GOOGLE_DELIVERY_FAILURE_AUDIT [${row}]`).toEqual({
      tool: "get_thread",
      answeredBy: answeredBy.kind,
      choice: "ALLOW_ONCE",
      reason: null,
    });
    expect(
      h
        .answers()
        .slice(before?.answers ?? 0)
        .map((p) => [p.name, p.inputResponses]),
      `GOOGLE_DELIVERY_FAILURE_ANSWER_SENT [${row}]`,
    ).toEqual([
      ...(path === "search hit"
        ? [
            [
              "search_threads",
              { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
            ],
          ]
        : []),
      [
        "get_thread",
        { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
      ],
    ]);
    expect(h.events, `GOOGLE_DELIVERY_FAILURE_NOTHING_DELIVERED [${row}]`).toEqual([]);
    // The delivery was tried, with the answer, and threw.
    expect(h.deliveries.slice(tried), `GOOGLE_DELIVERY_FAILURE_DELIVERY_TRIED [${row}]`).toEqual([
      expect.objectContaining({ tool: "get_thread", choice: "ALLOW_ONCE", answeredBy }),
    ]);
    // A client that missed the event replays the committed record.
    expect(
      h.store.answers("session-ithaca"),
      `GOOGLE_DELIVERY_FAILURE_RECORD_REPLAYED [${row}]`,
    ).toEqual([
      expect.objectContaining({
        sessionId: "session-ithaca",
        operation: path === "grant" ? "gmail.thread.get" : "gmail.search",
        tool: "get_thread",
        choice: "ALLOW_ONCE",
        answeredBy,
      }),
    ]);
    expect(result, `GOOGLE_DELIVERY_FAILURE_READ_ANSWERED [${row}]`).toMatchObject(
      path === "grant" ? { ok: true } : { ok: true, result: { kind: "search" } },
    );
    if (result.ok && "kind" in result.result && result.result.kind === "search")
      expect(
        result.result.threads.map((hit) => hit.thread_id),
        `GOOGLE_DELIVERY_FAILURE_HIT_RETURNED [${row}]`,
      ).toEqual([HALL]);
  });

test("an uncertain grant commit whose end fails too is audited as grant_storage_failed (#5407 C3)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const grant = h.store.grant.bind(h.store);
  let written: string[] = [];
  const granting = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    written = grantIds(h);
    throw new Error("The loom ledger reply was lost");
  });
  const ending = spyOn(h.store, "end").mockRejectedValue(new Error("The loom ledger is busy"));
  let result: unknown,
    ends = 0;
  try {
    result = await h.read();
    ends = ending.mock.calls.length;
  } finally {
    granting.mockRestore();
    ending.mockRestore();
  }
  expect(written, "GOOGLE_UNCERTAIN_GRANT_WRITTEN [#5407 C3]").toEqual([expect.any(String)]);
  expect(ends, "GOOGLE_UNCERTAIN_GRANT_END_TRIED [#5407 C3]").toBe(1);
  // The failed end leaves the row, withdrawn in this process's memory; the audit still names the grant's failure.
  expectReadDeclined(
    h,
    result,
    "grant_storage_failed",
    { answers: 0, grants: written },
    "#5407 C3",
  );
});

test("a card for a dialog that offers no ALLOW_ONCE offers no session choice in a chat with a grant context (#5407 C4)", async () => {
  const h = harness({
    dialog: (tool) => (tool === "get_thread" ? prompt(NO_ALLOW_ONCE) : undefined),
  });
  h.decide(async (card) => ({
    behavior: "allow",
    updatedInput: { choice: card.input.tool === "get_thread" ? "ALLOW_TOOL_ALWAYS" : "ALLOW_ONCE" },
  }));
  // The same chat's search card offers the session choice: the turn has a grant context.
  expect(await h.search(), "GOOGLE_NO_ALLOW_ONCE_SEARCH_FIRST [#5407 C4]").toMatchObject({
    ok: true,
  });
  const result = await h.read();
  expect(
    h.cards.map((card) => [card.input.tool, (card.input as GoogleReadApproval).choices]),
    "GOOGLE_NO_ALLOW_ONCE_CARDS [#5407 C4]",
  ).toEqual([
    ["search_threads", CHOICES],
    ["get_thread", NO_ALLOW_ONCE],
  ]);
  expect(sessionChoicesOf(h), "GOOGLE_NO_ALLOW_ONCE_NO_SESSION_CHOICE [#5407 C4]").toEqual([
    true,
    false,
  ]);
  const card = h.cards[1]!;
  expect(
    GOOGLE_READ_APPROVAL_SCHEMA.safeParse(card.input).success,
    "GOOGLE_NO_ALLOW_ONCE_CARD_VALID [#5407 C4]",
  ).toBe(true);
  expect(
    serverMessageSchema.safeParse(approvalRequestFrame(card, true)).success,
    "GOOGLE_NO_ALLOW_ONCE_FRAME_VALID [#5407 C4]",
  ).toBe(true);
  // The owner's offered choice reaches Google unchanged.
  expect(h.answers().at(-1)?.inputResponses, "GOOGLE_NO_ALLOW_ONCE_CHOICE_SENT [#5407 C4]").toEqual(
    { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } } },
  );
  expect(h.audits.at(-1)?.approvals, "GOOGLE_NO_ALLOW_ONCE_AUDIT [#5407 C4]").toEqual([
    { tool: "get_thread", answeredBy: "card", choice: "ALLOW_TOOL_ALWAYS", reason: null },
  ]);
  expect(result, "GOOGLE_NO_ALLOW_ONCE_READ_ANSWERED [#5407 C4]").toMatchObject({ ok: true });
});

test("grant storage that fails as the approval forms its context is reported to the owner (#5407 C5)", async () => {
  const h = harness();
  const fault = spyOn(h.store, "reconcile").mockRejectedValue(new Error("The loom ledger is busy"));
  try {
    const result = await h.read();
    expect(fault, "GOOGLE_CONTEXT_FAILURE_RECONCILE_TRIED [#5407 C5]").toHaveBeenCalled();
    expect(sessionChoicesOf(h), "GOOGLE_CONTEXT_FAILURE_NO_SESSION_CHOICE [#5407 C5]").toEqual([
      false,
    ]);
    expect(result, "GOOGLE_CONTEXT_FAILURE_READ_ANSWERED [#5407 C5]").toMatchObject({ ok: true });
    // One approval, one report; the host's own reconcile before the call reports nothing.
    expect(
      h.reports.filter((line) => line.startsWith("Google read grant storage")),
      "GOOGLE_CONTEXT_FAILURE_REPORTED [#5407 C5]",
    ).toEqual(["Google read grant storage failed; this read offers no session grant."]);
    expect(
      h.reports.join("\n"),
      "GOOGLE_CONTEXT_FAILURE_REPORT_HAS_NO_ERROR_TEXT [#5407 C5]",
    ).not.toContain("The loom ledger is busy");
  } finally {
    fault.mockRestore();
  }
});

test("google grant storage failure refuses only that read before any answer", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  const fault = spyOn(h.store, "grant").mockRejectedValue(new Error("The loom ledger is full"));
  expect(await h.read(), "GOOGLE_GRANT_FAILURE_DENIED").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(h.answers(), "GOOGLE_FAILED_GRANT_NO_RETRY").toEqual([]);
  expect(h.audits[0]?.approvals?.[0]?.reason).toBe("grant_storage_failed");
  fault.mockRestore();
  h.resetPrompts();
  expect(await h.read(), "GOOGLE_GRANT_RECOVERS").toMatchObject({ ok: true });
});

test("google concurrent turns retain their own cards and choices", async () => {
  const h = harness();
  const [a, b] = await Promise.all([
    h.read({
      turnId: "turn-hall",
      requestPermission: async () => ({
        behavior: "allow",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
      }),
    }),
    h.tools.call(
      h.turn({
        turnId: "turn-loom",
        requestPermission: async () => ({
          behavior: "deny",
          message: "Keep weaving",
          userDenied: true,
        }),
      }),
      {
        tool: "brain_google_gmail_read",
        input: { target: "message", id: HALL_REPLY, view: "structured" },
      },
    ),
  ]);
  expect(a).toMatchObject({ ok: true });
  expect(b).toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(
    h.answers().map((p) => [p.name, p.inputResponses]),
    "GOOGLE_CONCURRENT_ISOLATION",
  ).toEqual(
    expect.arrayContaining([
      [
        "get_thread",
        {
          approval_choice: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } },
        },
      ],
      [
        "get_message",
        { approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } },
      ],
    ]),
  );
});

test("google answered-record failure sends nothing and the next read recovers", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  await h.read();
  const fault = spyOn(h.store, "recordAnswer").mockRejectedValue(
    new Error("The loom ledger is full"),
  );
  expect(await h.read(), "GOOGLE_EVENT_FAILURE_DENIED").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(h.answers(), "GOOGLE_EVENT_FAILURE_NO_ANSWER").toHaveLength(1);
  expect(h.events).toEqual([]);
  fault.mockRestore();
  h.resetPrompts();
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.events).toHaveLength(1);
});

test("google display-only message body never raises or answers a read card", async () => {
  const h = harness();
  expect(
    await h.tools.messageBody(h.owner.id, POLICY, HALL_REPLY),
    "GOOGLE_DISPLAY_APPROVAL_DENIED",
  ).toMatchObject({ ok: false, error: { code: "approval_denied" } });
  expect(h.cards).toEqual([]);
  expect(h.answers()).toEqual([]);
  // #5381: with no turn there is no card to raise.
  expect(h.audits[0]?.approvals, "GOOGLE_DISPLAY_NO_TURN_REASON").toEqual([
    { tool: "get_message", answeredBy: "none", choice: null, reason: "no_card" },
  ]);
});

// ── #5278: the display route answers Google's approval with the chat's session grant for reading emails, as a
// turn's read under that grant would, and with nothing else. ──

const ALLOW_ONCE_SENT = {
  approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
};
const HIDDEN_POLICY = resolveGooglePolicy({
  enabled: true,
  account: "odysseus@example.com",
  services: ["gmail"],
  gmail: { hidden_labels: ["Label_99"] },
});

/** The display route's body read for the harness's chat: its request decided under `hash`, live while `isCurrent`. */
function routeBody(
  h: ReturnType<typeof harness>,
  options: { policy?: typeof POLICY; hash?: string; isCurrent?: () => boolean } = {},
) {
  return h.tools.messageBody(h.owner.id, options.policy ?? POLICY, HALL_REPLY, "session-ithaca", {
    policyHash: options.hash ?? h.state.hash,
    isCurrent: options.isCurrent ?? (() => h.state.current),
  });
}

/** A turn's message read whose card the owner answered "Allow for this session": the chat's grant for reading emails. */
async function grantEmails(h: ReturnType<typeof harness>) {
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  expect(await h.message()).toMatchObject({ ok: true });
  const [grant] = h.rows();
  expect(
    h.db.query("SELECT operation FROM google_read_grants").all(),
    "the card granted reading emails",
  ).toEqual([{ operation: "gmail.message.get" }]);
  h.resetPrompts();
  h.audits.length = 0;
  return grant!;
}

test("the display route's body read is answered by the chat's grant for reading emails, with the answered record and audit a turn's read leaves (#5278)", async () => {
  const h = harness();
  const grant = await grantEmails(h);
  const body = await routeBody(h);
  expect(body, "GOOGLE_ROUTE_GRANT_BODY").toMatchObject({
    ok: true,
    body: { message_id: HALL_REPLY, body_text: "I will sail for Pylos." },
  });
  expect(
    h.answers().map((p) => p.inputResponses),
    "GOOGLE_ROUTE_GRANT_SENDS_ALLOW_ONCE",
  ).toEqual([ALLOW_ONCE_SENT, ALLOW_ONCE_SENT]);
  expect(h.cards, "GOOGLE_ROUTE_NEVER_RAISES_A_CARD").toHaveLength(1);
  expect(h.rows()[0]!.answered_count, "GOOGLE_ROUTE_GRANT_COUNTED").toBe(1);
  expect(h.events, "GOOGLE_ROUTE_ANSWERED_RECORD").toEqual([
    expect.objectContaining({
      sessionId: "session-ithaca",
      operation: "gmail.message.get",
      tool: "get_message",
      choice: "ALLOW_ONCE",
      answeredBy: { kind: "grant", id: grant.id },
      approval: expect.objectContaining({
        message: "Penelope waits at the loom",
        sessionGrant: false,
      }),
    }),
  ]);
  // The route is no turn: its record names this request, and no causing call.
  expect(h.events[0]!.turnId, "GOOGLE_ROUTE_RECORD_NAMES_NO_TURN").not.toBe("turn-ithaca");
  expect(h.events[0], "GOOGLE_ROUTE_RECORD_NAMES_NO_CALL").not.toHaveProperty("sourceToolUseId");
  expect(h.store.answers("session-ithaca"), "GOOGLE_ROUTE_RECORD_REPLAYS").toEqual(h.events);
  expect(
    h.audits.map((event) => [event.tool, event.outcome, event.approvals]),
    "GOOGLE_ROUTE_GRANT_AUDIT",
  ).toEqual([
    [
      "gmail_message_body",
      "returned",
      [{ tool: "get_message", answeredBy: "grant", choice: "ALLOW_ONCE", reason: null }],
    ],
  ]);
  expect(JSON.stringify(h.audits), "GOOGLE_ROUTE_AUDIT_NO_DIALOG").not.toContain(
    "Penelope waits at the loom",
  );
});

for (const absent of [
  "no grant",
  "a grant for reading threads only",
  "a lapsed grant",
  "an ended grant",
  "a stale request",
  "a policy edited since the route decided",
] as const)
  test(`the display route's body read with ${absent} is refused approval_denied and Google gets no ALLOW_ONCE (#5278)`, async () => {
    const h = harness();
    let grantId: string | null = null;
    if (absent === "a grant for reading threads only") {
      h.decide(async () => ({
        behavior: "allow",
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
      }));
      expect(await h.read()).toMatchObject({ ok: true });
      h.resetPrompts();
      h.audits.length = 0;
    } else if (absent !== "no grant") grantId = (await grantEmails(h)).id;
    if (absent === "a lapsed grant") h.state.now += 86_400_000;
    if (absent === "an ended grant")
      await h.store.end("session-ithaca", h.owner.id, "ithaca", grantId!);
    const sent = h.answers().length,
      counted = h.rows().map((row) => row.answered_count);
    const body = await routeBody(h, {
      ...(absent === "a stale request" ? { isCurrent: () => false } : {}),
      ...(absent === "a policy edited since the route decided"
        ? { hash: "ithaca-policy-before" }
        : {}),
    });
    expect(body, "GOOGLE_ROUTE_NO_GRANT_REFUSED").toMatchObject({
      ok: false,
      error: { code: "approval_denied", reason: "no_session_grant" },
    });
    expect(h.answers().length, "GOOGLE_ROUTE_NO_GRANT_NO_ALLOW_ONCE").toBe(sent);
    expect(
      h.rows().filter((row) => row.answered_count > 0).length,
      "GOOGLE_ROUTE_NO_GRANT_COUNTS_NOTHING",
    ).toBe(counted.filter((n) => n > 0).length);
    expect(h.cards.length, "GOOGLE_ROUTE_NO_GRANT_NO_CARD").toBe(absent === "no grant" ? 0 : 1);
    expect(h.events, "GOOGLE_ROUTE_NO_GRANT_NO_RECORD").toEqual([]);
    expect(h.audits.at(-1)?.approvals, "GOOGLE_ROUTE_NO_GRANT_AUDIT").toEqual([
      { tool: "get_message", answeredBy: "none", choice: null, reason: "no_card" },
    ]);
  });

test("the display route's body read whose grants cannot be read keeps Google's refusal and never says the chat holds no grant (#5542)", async () => {
  const h = harness();
  await grantEmails(h);
  const sent = h.answers().length;
  const failing = spyOn(h.store, "reconcile").mockRejectedValue(
    new Error("The loom ledger is busy"),
  );
  let body: unknown;
  try {
    body = await routeBody(h);
  } finally {
    failing.mockRestore();
  }
  // It cannot tell "no grant" from "a grant it could not check", so it never says the chat holds none.
  expect(body, "GOOGLE_ROUTE_GRANTS_UNREADABLE_NOT_NO_GRANT").toMatchObject({
    ok: false,
    error: { code: "approval_denied", reason: "approval" },
  });
  expect(h.answers().length, "GOOGLE_ROUTE_GRANTS_UNREADABLE_NO_ALLOW_ONCE").toBe(sent);
  expect(h.audits.at(-1)?.approvals, "GOOGLE_ROUTE_GRANTS_UNREADABLE_AUDIT").toEqual([
    { tool: "get_message", answeredBy: "none", choice: null, reason: "grant_storage_failed" },
  ]);
  // Once the store reads again, the chat's grant answers Google's next question for the same body.
  h.resetPrompts();
  h.audits.length = 0;
  expect(await routeBody(h), "GOOGLE_ROUTE_GRANTS_READABLE_AGAIN").toMatchObject({ ok: true });
  expect(h.audits.at(-1)?.approvals, "GOOGLE_ROUTE_GRANTS_READABLE_AGAIN_BY_GRANT").toEqual([
    { tool: "get_message", answeredBy: "grant", choice: "ALLOW_ONCE", reason: null },
  ]);
});

test("while a label is hidden, the display route's body read with no grant is a miss, and with grants for both reads it returns (#5278)", async () => {
  const h = harness();
  const denied = await routeBody(h, { policy: HIDDEN_POLICY });
  expect(denied, "GOOGLE_ROUTE_HIDDEN_NO_GRANT_IS_A_MISS").toEqual({
    ok: false,
    error: {
      code: "not_found",
      reason: null,
      message: "No such Gmail thread, message or draft was found.",
    },
  });
  expect(h.answers(), "GOOGLE_ROUTE_HIDDEN_NO_ALLOW_ONCE").toEqual([]);
  // The label pre-read is a thread read Google asks about too: as a turn's read, it needs the chat's thread grant.
  h.resetPrompts();
  await grantEmails(h);
  expect(await h.read()).toMatchObject({ ok: true });
  h.resetPrompts();
  const body = await routeBody(h, { policy: HIDDEN_POLICY });
  expect(body, "GOOGLE_ROUTE_HIDDEN_BOTH_GRANTS_BODY").toMatchObject({
    ok: true,
    body: { message_id: HALL_REPLY },
  });
  expect(
    h.events.map((event) => [event.tool, event.answeredBy.kind]),
    "GOOGLE_ROUTE_HIDDEN_BOTH_ANSWERED",
  ).toEqual([
    ["get_message", "grant"],
    ["get_thread", "grant"],
  ]);
});

// ── #5343: each answered record names the call that caused its read, from that call's own scope. ──

test("answered records carry their causing call's id: a search's hit reads and a grant's read each name their own call, and a read with none names none (#5343)", async () => {
  const h = harness({ incompleteSearch: true });
  expect(await h.search({ sourceToolUseId: "toolu-search-loom" })).toMatchObject({ ok: true });
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  expect(await h.read({ sourceToolUseId: "toolu-read-first" })).toMatchObject({ ok: true });
  h.resetPrompts();
  expect(await h.read({ sourceToolUseId: "toolu-read-again" })).toMatchObject({ ok: true });
  h.resetPrompts();
  expect(await h.read()).toMatchObject({ ok: true });
  h.resetPrompts();
  expect(
    await h.read({ sourceToolUseId: "x".repeat(257) }),
    "GOOGLE_ANSWERED_BAD_CALL_KEEPS_READ",
  ).toMatchObject({ ok: true });
  expect(
    h.events.map((event) => [event.answeredBy.kind, event.sourceToolUseId]),
    "GOOGLE_ANSWERED_NAMES_ITS_CALL",
  ).toEqual([
    ["search", "toolu-search-loom"],
    ["grant", "toolu-read-again"],
    ["grant", undefined],
    ["grant", undefined],
  ]);
  expect("sourceToolUseId" in h.events[2]!, "GOOGLE_ANSWERED_NO_CALL_NO_FIELD").toBe(false);
  // An id the record cannot carry is left out, live and stored alike.
  expect("sourceToolUseId" in h.events[3]!, "GOOGLE_ANSWERED_BAD_CALL_LEFT_OUT").toBe(false);
  // Replay orders by time, then id: these share the harness's clock.
  const byId = (list: GoogleReadAnswered[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  expect(byId(h.store.answers("session-ithaca")), "GOOGLE_ANSWERED_CALL_REPLAYS").toEqual(
    byId(h.events),
  );
  for (const id of ["toolu-search-loom", "toolu-read-again"]) {
    expect(JSON.stringify(h.fake.requests), "GOOGLE_ANSWERED_CALL_NOT_GOOGLE_INPUT").not.toContain(
      id,
    );
  }
});

for (const answer of [
  { choice: "UNKNOWN", forSession: false },
  { choice: "ALLOW_TOOL_ALWAYS", forSession: true },
])
  test(`google host rejects an invalid returned choice ${answer.choice}`, async () => {
    const h = harness();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: answer.choice },
      forSession: answer.forSession,
    }));
    expect(await h.read(), "GOOGLE_INVALID_HOST_ANSWER_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(h.answers()).toEqual([]);
    expect(h.rows()).toEqual([]);
  });

test("google denied host read under hidden-label policy reads as a miss, as a missing target does (plan §5)", async () => {
  const h = harness();
  h.decide(async () => ({ behavior: "deny", message: "Keep weaving", userDenied: true }));
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
    gmail: { hidden_labels: ["Label_Hidden"] },
  });
  expect(
    await h.read({ policy: () => policy }),
    "GOOGLE_HIDDEN_POLICY_DENIAL_IS_A_MISS",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
});

for (const stage of ["grant", "recordAnswer"] as const)
  test(`google credential loss during ${stage} sends no answer and keeps no authority or dialog`, async () => {
    const h = harness();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }));
    if (stage === "recordAnswer") await h.read();
    const original = h.store[stage].bind(h.store);
    const fault = spyOn(h.store, stage).mockImplementation(async (...args: unknown[]) => {
      await (original as (...args: unknown[]) => Promise<void>)(...args);
      h.state.status.state = "unavailable";
    });
    try {
      expect(await h.read(), "GOOGLE_RACE_DENIED").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
      expect(h.answers(), "GOOGLE_RACE_NO_RETRY").toHaveLength(stage === "grant" ? 0 : 1);
      expect(h.rows(), "GOOGLE_RACE_NO_GRANT").toEqual([]);
      expect(h.events, "GOOGLE_RACE_NO_LIVE_DIALOG").toEqual([]);
      expect(h.store.answers("session-ithaca"), "GOOGLE_RACE_NO_REPLAY_DIALOG").toEqual([]);
    } finally {
      fault.mockRestore();
    }
  });

test("google uncertain grant commit is withdrawn before another read", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  const original = h.store.grant.bind(h.store);
  const fault = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await original(...args);
    throw new Error("The loom ledger reply was lost");
  });
  const cleanup = spyOn(h.store, "end").mockRejectedValue(new Error("The loom ledger is busy"));
  try {
    expect(await h.read()).toMatchObject({ ok: false, error: { code: "approval_denied" } });
    fault.mockRestore();
    cleanup.mockRestore();
    h.resetPrompts();
    expect(await h.read({ posture: "voice" }), "GOOGLE_UNCERTAIN_GRANT_NOT_USED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(h.answers()).toEqual([]);
    expect(h.events).toEqual([]);
  } finally {
    fault.mockRestore();
    cleanup.mockRestore();
  }
});

// ── #5433: a session grant the host withdrew is never listed as live, even when its end fails ──

/**
 * The chat's read grants as the real grants route lists them to the owner, wired as `createApp` wires it: the
 * route forms its context with its own approval instance, so only the store is shared with the tools host.
 * `store` and `epoch` are a restarted host's.
 */
async function listedGrants(h: ReturnType<typeof harness>, store = h.store, epoch = h.state.epoch) {
  const approvals = createGoogleReadApprovals({
    credential: { status: async () => structuredClone(h.state.status) },
    principal: () => (h.state.owner ? "owner" : "none"),
    now: () => h.state.now,
    storage: {
      store,
      brainId: "ithaca",
      hostEpoch: epoch,
      policyHash: () => h.state.hash,
      answered: () => {},
    },
  });
  const routes = createGoogleReadGrantRoutes({
    brainId: "ithaca",
    store,
    authorized: () => h.state.owner,
    owns: (_principalId, sessionId) => sessionId === "session-ithaca",
    context: (principalId, sessionId) =>
      approvals.context({
        principalId,
        sessionId: () => sessionId,
        policy: () => POLICY,
        policyHash: () => h.state.hash,
      }),
  });
  const app = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", h.owner);
      await next();
    })
    .route("/api", routes);
  const response = await app.request("/api/sessions/session-ithaca/google/read-grants");
  expect(response.status, "GOOGLE_5433_ROUTE_OK").toBe(200);
  return ((await response.json()) as { grants: { id: string; operation: string }[] }).grants;
}
/**
 * The database refuses every delete of a grant row before it removes anything, as a full or locked store does.
 * The refusal reaches each caller through the store's own methods. Returns the end of the fault.
 */
function refuseGrantDeletes(db: ReturnType<typeof harness>["db"]) {
  db.run(
    "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
  );
  return () => {
    db.run("DROP TRIGGER refuse_grant_delete");
  };
}
/** A grant for `operation` commits and its reply is lost. When `endFails`, the database refuses its end. */
function failGrantWrite(
  h: ReturnType<typeof harness>,
  endFails: boolean,
  operation = "gmail.thread.get",
) {
  const grant = h.store.grant.bind(h.store);
  const spy = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    if (args[1] === operation) throw new Error("The loom ledger reply was lost");
  });
  const allow = endFails ? refuseGrantDeletes(h.db) : () => {};
  return () => {
    spy.mockRestore();
    allow();
  };
}
const grantRows = (db: ReturnType<typeof harness>["db"]) =>
  db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();

test("a session grant whose check fails after its write, and whose end fails, is not listed (#5433)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const grant = h.store.grant.bind(h.store);
  let written: string[] = [];
  // The grant commits and the turn ends, so the check after the write fails; the database refuses its end.
  const granting = spyOn(h.store, "grant").mockImplementation(async (...args) => {
    await grant(...args);
    written = grantIds(h);
    h.state.current = false;
  });
  const ending = spyOn(h.store, "end");
  const allow = refuseGrantDeletes(h.db);
  try {
    const result = await h.read();
    // The reason this path has had since #5380: the failed end reaches the approval's fail-closed catch.
    expect(h.audits.at(-1)?.approvals, "GOOGLE_5433_DECLINE_REASON").toEqual([
      {
        tool: "get_thread",
        answeredBy: "none",
        choice: null,
        reason: "approval_storage_unavailable",
      },
    ]);
    expect(result, "GOOGLE_5433_READ_DECLINED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(ending, "GOOGLE_5433_END_TRIED").toHaveBeenCalledTimes(1);
    expect(grantIds(h), "GOOGLE_5433_ROW_LEFT").toEqual([expect.any(String)]);
    expect(grantIds(h), "GOOGLE_5433_ROW_IS_THE_WRITE").toEqual(written);
  } finally {
    granting.mockRestore();
    ending.mockRestore();
    allow();
  }
  h.state.current = true;
  expect(await listedGrants(h), "GOOGLE_5433_NOT_LISTED").toEqual([]);
});

test("an ended grant leaves the list, and a withdrawn grant hides no other grant of its chat (#5433)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  expect(await h.search(), "GOOGLE_5433_SEARCH_GRANTED").toMatchObject({ ok: true });
  const [live] = grantIds(h);
  expect(await listedGrants(h), "GOOGLE_5433_SEARCH_GRANT_LISTED").toEqual([
    expect.objectContaining({ id: live, operation: "gmail.search" }),
  ]);
  // A thread grant whose write fails and whose end works: the end deletes it.
  let restore = failGrantWrite(h, false);
  h.resetPrompts();
  try {
    expect(await h.read(), "GOOGLE_5433_ENDED_READ_DECLINED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
  } finally {
    restore();
  }
  expect(grantIds(h), "GOOGLE_5433_ENDED_ROW_GONE").toEqual([live]);
  expect(await listedGrants(h), "GOOGLE_5433_ENDED_NOT_LISTED").toEqual([
    expect.objectContaining({ id: live }),
  ]);
  // Another whose end is refused too: it stays, withdrawn.
  restore = failGrantWrite(h, true);
  h.resetPrompts();
  try {
    expect(await h.read(), "GOOGLE_5433_WITHDRAWN_READ_DECLINED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
  } finally {
    restore();
  }
  expect(grantIds(h), "GOOGLE_5433_WITHDRAWN_ROW_LEFT").toEqual([live, expect.any(String)]);
  expect(await listedGrants(h), "GOOGLE_5433_ONLY_THE_LIVE_GRANT_LISTED").toEqual([
    expect.objectContaining({ id: live, operation: "gmail.search" }),
  ]);
  // The live grant still answers its own operation, with no card.
  h.resetPrompts();
  expect(
    await h.search({ posture: "voice" }),
    "GOOGLE_5433_LIVE_GRANT_STILL_ANSWERS",
  ).toMatchObject({ ok: true });
  expect(h.events.at(-1)?.answeredBy, "GOOGLE_5433_ANSWERED_BY_THE_LIVE_GRANT").toEqual({
    kind: "grant",
    id: live,
  });
});

test("a withdrawn grant answers no later read: the store's reserve skips it (#5433)", async () => {
  const h = harness();
  h.decide(SESSION_CHOICE);
  const restore = failGrantWrite(h, true);
  let result: unknown;
  try {
    result = await h.read();
  } finally {
    restore();
  }
  expect(h.audits.at(-1)?.approvals, "GOOGLE_5433_DECLINE_REASON").toEqual([
    { tool: "get_thread", answeredBy: "none", choice: null, reason: "grant_storage_failed" },
  ]);
  expect(result, "GOOGLE_5433_READ_DECLINED").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  const written = grantIds(h);
  expect(written, "GOOGLE_5433_ROW_LEFT").toEqual([expect.any(String)]);
  const { account_identity } = h.db
    .query("SELECT account_identity FROM google_read_grants")
    .get() as { account_identity: string };
  const c = {
    sessionId: "session-ithaca",
    principalId: h.owner.id,
    brainId: "ithaca",
    accountIdentity: account_identity,
    hostEpoch: h.state.epoch,
    policyHash: h.state.hash,
    now: h.state.now,
    authorized: true,
  };
  // Any caller of the store, not only the approval that withdrew it.
  expect(await h.store.reserve(c, "gmail.thread.get"), "GOOGLE_5433_RESERVE_SKIPS_IT").toBeNull();
  h.resetPrompts();
  expectReadDeclined(
    h,
    await h.read({ posture: "voice" }),
    "no_card",
    { answers: 0, grants: written },
    "#5433",
  );
});

// The host epoch changes on restart, and the restarted host's memory of the withdrawal is gone. Host start removes
// every other epoch's grants, so the row the failed end left is gone. `createApp` goes on when that cleanup fails:
// the old epoch then keeps the grant out of the list, and the first context formed under the new epoch removes it.
for (const hostStart of ["removes it", "fails"] as const)
  test(`after a restart whose host start ${hostStart}, a withdrawn grant whose end failed is not listed (#5433)`, async () => {
    const file = databaseFile();
    const h = harness({ path: file });
    h.decide(SESSION_CHOICE);
    const restore = failGrantWrite(h, true);
    try {
      expect(await h.read(), "GOOGLE_5433_READ_DECLINED").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
    } finally {
      restore();
    }
    expect(grantRows(h.db), "GOOGLE_5433_ROW_LEFT").toEqual({ n: 1 });
    const after = restart(h, file);
    expect(grantRows(after.db), "GOOGLE_5433_ROW_SURVIVES_UNTIL_HOST_START").toEqual({ n: 1 });
    // As `createApp` starts: a new epoch, and a cleanup whose failure is only logged.
    const cleanup =
      hostStart === "fails"
        ? spyOn(after.store, "clearOldEpochs").mockRejectedValue(
            new Error("The loom ledger is busy"),
          )
        : null;
    try {
      await after.store.clearOldEpochs("ithaca-host-next").catch(() => undefined);
    } finally {
      cleanup?.mockRestore();
    }
    expect(grantRows(after.db), "GOOGLE_5433_AFTER_HOST_START").toEqual({
      n: hostStart === "fails" ? 1 : 0,
    });
    expect(
      await listedGrants(h, after.store, "ithaca-host-next"),
      "GOOGLE_5433_RESTART_LISTS_NOTHING",
    ).toEqual([]);
    expect(grantRows(after.db), "GOOGLE_5433_GONE_ONCE_LISTED").toEqual({ n: 0 });
  });

// ── #5450: grants the host voided stay void when the delete fails, until a delete succeeds or the host restarts ──

/**
 * The owner's thread grant, then a check that finds the credential unavailable while the database refuses the
 * void's delete, so the grant's row stays. The credential then reads as the same credential grant again.
 * Returns the earlier grant ids and the end of the fault.
 */
async function voidRefused(h: ReturnType<typeof harness>) {
  const { grants: earlier } = await grantSession(h);
  const allow = refuseGrantDeletes(h.db);
  h.state.status.state = "unavailable";
  expect(await h.read(), "GOOGLE_5450_LOST_READ_REFUSED").toMatchObject({ ok: false });
  h.state.status.state = "available";
  expect(grantIds(h), "GOOGLE_5450_VOID_REFUSED").toEqual(earlier);
  return { earlier, allow };
}

test("once a retried void succeeds, the grants before it are deleted, and a grant written after it is listed and used (#5450)", async () => {
  const h = harness();
  const { allow } = await voidRefused(h);
  allow();
  // The next check sends the void again, and now its delete succeeds.
  expect(await listedGrants(h), "GOOGLE_5450_NOTHING_LISTED_AFTER_THE_VOID").toEqual([]);
  expect(grantIds(h), "GOOGLE_5450_EARLIER_GRANTS_DELETED").toEqual([]);
  h.resetPrompts();
  expect(await h.read(), "GOOGLE_5450_NEW_GRANT_GIVEN").toMatchObject({ ok: true });
  const [later] = grantIds(h);
  expect(await listedGrants(h), "GOOGLE_5450_NEW_GRANT_LISTED").toEqual([
    expect.objectContaining({ id: later, operation: "gmail.thread.get" }),
  ]);
  h.resetPrompts();
  expect(await h.read({ posture: "voice" }), "GOOGLE_5450_NEW_GRANT_ANSWERS").toMatchObject({
    ok: true,
  });
  expect(h.events.at(-1)?.answeredBy, "GOOGLE_5450_ANSWERED_BY_THE_NEW_GRANT").toEqual({
    kind: "grant",
    id: later,
  });
});

test("a grant written after a failed void is listed and used, while the grants before it stay hidden (#5450)", async () => {
  const h = harness();
  const { earlier, allow } = await voidRefused(h);
  h.resetPrompts();
  expect(await h.search(), "GOOGLE_5450_LATER_SEARCH_GRANTED").toMatchObject({ ok: true });
  const later = grantIds(h).filter((id) => !earlier.includes(id));
  expect(later, "GOOGLE_5450_LATER_GRANT_WRITTEN").toEqual([expect.any(String)]);
  expect(await listedGrants(h), "GOOGLE_5450_ONLY_THE_LATER_GRANT_LISTED").toEqual([
    expect.objectContaining({ id: later[0], operation: "gmail.search" }),
  ]);
  h.resetPrompts();
  expect(await h.search({ posture: "voice" }), "GOOGLE_5450_LATER_GRANT_ANSWERS").toMatchObject({
    ok: true,
  });
  expect(h.events.at(-1)?.answeredBy, "GOOGLE_5450_ANSWERED_BY_THE_LATER_GRANT").toEqual({
    kind: "grant",
    id: later[0],
  });
  // The earlier thread grant answers nothing: a turn with no card is declined.
  const result = await h.read({ posture: "voice" });
  expect(h.audits.at(-1)?.approvals, "GOOGLE_5450_EARLIER_GRANT_UNUSED").toEqual([
    { tool: "get_thread", answeredBy: "none", choice: null, reason: "no_card" },
  ]);
  expect(result, "GOOGLE_5450_EARLIER_GRANT_READ_DECLINED").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(grantIds(h), "GOOGLE_5450_EARLIER_ROW_STILL_THERE").toEqual(
    expect.arrayContaining(earlier),
  );
  // Once deletes work again, the next check deletes the earlier grant and keeps the later one.
  allow();
  expect(await listedGrants(h), "GOOGLE_5450_LATER_GRANT_STILL_LISTED").toEqual([
    expect.objectContaining({ id: later[0], operation: "gmail.search" }),
  ]);
  expect(grantIds(h), "GOOGLE_5450_RETRY_KEEPS_THE_LATER_GRANT").toEqual(later);
});

// The restarted host has no memory of the void, and a new epoch. Host start removes every other epoch's grants;
// when that cleanup fails, the old epoch keeps them out of the list and the first context under the new epoch
// removes them.
for (const hostStart of ["removes them", "fails"] as const)
  test(`after a restart whose host start ${hostStart}, grants a failed void left are not listed (#5450)`, async () => {
    const file = databaseFile();
    const h = harness({ path: file });
    const { earlier, allow } = await voidRefused(h);
    allow();
    const after = restart(h, file);
    expect(grantRows(after.db), "GOOGLE_5450_ROWS_SURVIVE_UNTIL_HOST_START").toEqual({
      n: earlier.length,
    });
    // As `createApp` starts: a new epoch, and a cleanup whose failure is only logged.
    const cleanup =
      hostStart === "fails"
        ? spyOn(after.store, "clearOldEpochs").mockRejectedValue(
            new Error("The loom ledger is busy"),
          )
        : null;
    try {
      await after.store.clearOldEpochs("ithaca-host-next").catch(() => undefined);
    } finally {
      cleanup?.mockRestore();
    }
    expect(grantRows(after.db), "GOOGLE_5450_AFTER_HOST_START").toEqual({
      n: hostStart === "fails" ? earlier.length : 0,
    });
    expect(
      await listedGrants(h, after.store, "ithaca-host-next"),
      "GOOGLE_5450_RESTART_LISTS_NOTHING",
    ).toEqual([]);
    expect(grantRows(after.db), "GOOGLE_5450_GONE_ONCE_LISTED").toEqual({ n: 0 });
  });

for (const change of ["expiry", "turn end"] as const)
  test(`google ${change} during answer recording sends nothing without invalidating unrelated grants`, async () => {
    const h = harness();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }));
    await h.read();
    const original = h.store.recordAnswer.bind(h.store);
    const fault = spyOn(h.store, "recordAnswer").mockImplementation(async (answer) => {
      await original(answer);
      if (change === "expiry") h.state.now += 86_400_000;
      else h.state.current = false;
    });
    try {
      expect(await h.read(), "GOOGLE_LATE_STATE_REFUSES").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
      expect(h.answers(), "GOOGLE_LATE_STATE_NO_RETRY").toHaveLength(1);
      expect(h.events).toEqual([]);
      expect(h.store.answers("session-ithaca")).toEqual([]);
      expect(h.rows(), "GOOGLE_TURN_LOCAL_REFUSAL_PRESERVES_GRANTS").toHaveLength(1);
    } finally {
      fault.mockRestore();
    }
  });

// After the owner answers, the host checks the turn again before anything reaches Google (plan §6).
for (const forSession of [false, true])
  for (const change of [
    "turn end",
    "authority loss",
    "policy hash",
    "credential identity",
    "chat",
  ] as const)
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
      expect(await h.read({ sessionId: () => session }), "GOOGLE_POST_CARD_RECHECK").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
      expect(h.cards).toHaveLength(1);
      expect(h.answers(), "GOOGLE_POST_CARD_NO_ANSWER").toEqual([]);
      expect(h.rows(), "GOOGLE_POST_CARD_NO_GRANT").toEqual([]);
      // #5381: the turn's own check refuses first; only a changed credential is left for the credential's check.
      expect(h.audits[0]?.approvals, "GOOGLE_POST_CARD_REASON").toEqual([
        {
          tool: "get_thread",
          answeredBy: "none",
          choice: null,
          reason: change === "credential identity" ? "credential_changed" : "stale_authority",
        },
      ]);
    });

for (const missing of ["chat id", "policy edited mid-turn"] as const)
  test(`google read without grant context (${missing}) still raises its card, without the session choice`, async () => {
    const h = harness();
    const overrides: Partial<GoogleToolsTurn> =
      missing === "chat id"
        ? { sessionId: () => null }
        : { policyHash: () => "ithaca-policy-older" };
    expect(await h.read(overrides), "GOOGLE_CARD_WITHOUT_CONTEXT").toMatchObject({ ok: true });
    expect(h.cards).toHaveLength(1);
    expect(h.cards[0]!.input, "GOOGLE_NO_SESSION_CHOICE").toMatchObject({ sessionGrant: false });
    expect(h.answers()).toHaveLength(1);
    h.resetPrompts();
    h.decide(async () => ({
      behavior: "allow",
      updatedInput: { choice: "ALLOW_ONCE" },
      forSession: true,
    }));
    expect(await h.read(overrides), "GOOGLE_UNOFFERED_SESSION_CHOICE_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(h.rows()).toEqual([]);
  });

// The host's policy is re-read after the card even when no grant context was formed.
for (const missing of [
  "chat id",
  "policy edited mid-turn",
  "no turn hash",
  "grant storage failing",
] as const)
  for (const edited of [false, true])
    test(`google card without grant context (${missing}) ${edited ? "refuses a policy edit while it waits" : "is answered when nothing changes"}`, async () => {
      const h = harness();
      const overrides: Partial<GoogleToolsTurn> =
        missing === "chat id"
          ? { sessionId: () => null }
          : missing === "policy edited mid-turn"
            ? { policyHash: () => "ithaca-policy-older" }
            : missing === "no turn hash"
              ? { policyHash: undefined }
              : {};
      const fault =
        missing === "grant storage failing"
          ? spyOn(h.store, "reconcile").mockRejectedValue(new Error("The loom ledger is busy"))
          : null;
      try {
        h.decide(async () => {
          if (edited) h.state.hash = "ithaca-policy-next";
          return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
        });
        const result = await h.read(overrides);
        expect(h.cards).toHaveLength(1);
        expect(h.cards[0]!.input).toMatchObject({ sessionGrant: false });
        if (edited) {
          expect(result, "GOOGLE_CONTEXTLESS_POLICY_RECHECK").toMatchObject({
            ok: false,
            error: { code: "approval_denied" },
          });
          expect(h.answers(), "GOOGLE_CONTEXTLESS_NO_ANSWER").toEqual([]);
        } else {
          expect(result, "GOOGLE_CONTEXTLESS_UNCHANGED").toMatchObject({ ok: true });
          expect(h.answers()).toHaveLength(1);
        }
        expect(h.rows()).toEqual([]);
      } finally {
        fault?.mockRestore();
      }
    });

test("google turn whose policy names no account voids no grant", async () => {
  const h = harness();
  h.decide(async () => ({
    behavior: "allow",
    updatedInput: { choice: "ALLOW_ONCE" },
    forSession: true,
  }));
  await h.read();
  expect(h.rows()).toHaveLength(1);
  expect(await h.read({ policy: () => null })).toMatchObject({ ok: false });
  expect(h.rows(), "GOOGLE_ACCOUNTLESS_TURN_KEEPS_GRANTS").toHaveLength(1);
});

test("google answered records: an unreadable one is skipped, and replay keeps the newest", async () => {
  const h = harness({ incompleteSearch: true });
  await h.search();
  expect(h.events).toHaveLength(1);
  const insert = h.db.query(
    "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES(?,?,?,?,?,1)",
  );
  insert.run("loom-torn", "session-ithaca", "turn-ithaca", AT, "{not json");
  expect(h.store.answers("session-ithaca"), "GOOGLE_UNREADABLE_ANSWER_SKIPPED").toEqual(h.events);
  const valid = h.events[0]!;
  for (let i = 0; i < GOOGLE_READ_ANSWER_REPLAY_LIMIT + 100; i++) {
    const answer = { ...valid, id: `loom-${String(i).padStart(3, "0")}`, at: AT + 60_000 + i };
    insert.run(answer.id, answer.sessionId, answer.turnId, answer.at, JSON.stringify(answer));
  }
  const replay = h.store.answers("session-ithaca");
  expect(replay, "GOOGLE_REPLAY_BOUNDED").toHaveLength(GOOGLE_READ_ANSWER_REPLAY_LIMIT);
  expect(replay.at(-1)!.id, "GOOGLE_REPLAY_NEWEST").toBe(
    `loom-${GOOGLE_READ_ANSWER_REPLAY_LIMIT + 99}`,
  );
});

// ── #5268: the card names the mail a read is for, from this chat's own results ──

/** The hall thread as its newest message names it, and that message itself. */
const HALL_ITEM = {
  known: true as const,
  subject: "Suitors at the hall",
  sender: "Telemachus",
  date: "2026-07-12T09:00:00.000Z",
};
const readMessage = (h: ReturnType<typeof harness>, overrides: Partial<GoogleToolsTurn> = {}) =>
  h.tools.call(h.turn(overrides), {
    tool: "brain_google_gmail_read",
    input: { target: "message", id: HALL_REPLY, view: "structured" },
  });
const itemOf = (card: PermissionRequest | undefined) =>
  (card?.input as GoogleReadApproval | undefined)?.item;

test("a read of a thread an earlier search in this chat returned names its subject, sender and date", async () => {
  const h = harness();
  expect(await h.search(), "GOOGLE_SEARCH_OK").toMatchObject({ ok: true });
  expect(await h.read(), "GOOGLE_READ_OK").toMatchObject({ ok: true });
  expect(h.cards.map((card) => (card.input as GoogleReadApproval).operation)).toEqual([
    "gmail.search",
    "gmail.thread.get",
  ]);
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_NAMED_FROM_SEARCH").toEqual(HALL_ITEM);
  expect(itemOf(h.cards[0]), "a search card names no item").toBeUndefined();
  expect(
    GOOGLE_READ_APPROVAL_SCHEMA.safeParse(h.cards[1]!.input).success,
    "the named card is a valid payload",
  ).toBe(true);
});

test("a read of a message an earlier thread read in this chat returned names it", async () => {
  const h = harness();
  expect(await h.read()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[0]), "GOOGLE_ITEM_UNKNOWN_BEFORE_ANY_RESULT").toEqual({
    known: false,
    reason: "not_returned",
  });
  expect(await readMessage(h)).toMatchObject({ ok: true });
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_NAMED_FROM_THREAD").toEqual(HALL_ITEM);
});

for (const source of [
  "another session",
  "a failed result",
  "a result the host withheld",
  "another tool's input",
] as const)
  test(`an id from ${source} names nothing and is flagged unknown`, async () => {
    const h = harness();
    if (source === "another session")
      expect(
        await h.search({ sessionId: () => "session-aeaea" }),
        "the other chat's search succeeded",
      ).toMatchObject({ ok: true });
    if (source === "a failed result") {
      h.decide(async () => ({ behavior: "deny", message: "Not this voyage", userDenied: true }));
      expect(await h.search(), "the search failed").toMatchObject({
        ok: false,
        error: { code: "approval_denied" },
      });
      h.decide(async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }));
    }
    if (source === "a result the host withheld") {
      // Google answered the thread, but its taint could not be recorded, so the content never reached the session.
      h.state.taintFails = true;
      expect(
        await h.tools.call(h.turn(), {
          tool: "brain_google_gmail_read",
          input: { target: "thread", id: HALL, view: "content" },
        }),
        "the content read was withheld",
      ).toMatchObject({ ok: false, error: { code: "recording_unavailable" } });
      h.state.taintFails = false;
      expect(await readMessage(h)).toMatchObject({ ok: true });
      expect(itemOf(h.cards.at(-1)), "GOOGLE_ITEM_UNKNOWN: a result the host withheld").toEqual({
        known: false,
        reason: "not_returned",
      });
      return;
    }
    if (source === "another tool's input")
      expect(
        await h.tools.call(h.turn(), {
          tool: "brain_google_gmail_modify",
          input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] },
        }),
        "the modify call named the thread",
      ).toMatchObject({ ok: false, error: { reason: "writes_unavailable" } });
    expect(await h.read()).toMatchObject({ ok: true });
    const card = h.cards.at(-1)!.input as GoogleReadApproval;
    expect(card.operation).toBe("gmail.thread.get");
    expect(card.item, `GOOGLE_ITEM_UNKNOWN: ${source}`).toEqual({
      known: false,
      reason: "not_returned",
    });
  });

/**
 * One voyage through the mail: a search, a content read of a thread it returned, and a message that read returned.
 * The search is a last page, so no host cursor is minted: a cursor is random by design and would differ between runs.
 * So is each audit line's call id (#5573), which is compared apart: one per call, never in a result.
 */
const lastPage = (mail: Record<string, Step>) => {
  delete (mail.search_threads!.data as { nextPageToken?: string }).nextPageToken;
};
async function voyage(h: ReturnType<typeof harness>) {
  const results = [
    await h.search(),
    await h.tools.call(h.turn(), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: HALL, view: "content" },
    }),
    await readMessage(h),
  ];
  const ids = h.audits.map((line) => line.callId);
  expect(new Set(ids).size, "GOOGLE_AUDIT_ONE_ID_PER_CALL").toBe(results.length);
  for (const id of ids)
    expect(JSON.stringify(results), "GOOGLE_CALL_ID_NOT_IN_RESULTS").not.toContain(id);
  return {
    results,
    audits: structuredClone(h.audits).map(({ callId: _callId, ...line }) => line),
    items: h.cards.map((card) => itemOf(card) ?? null),
    calls: [...h.fake.calls],
  };
}

test("the record never reaches the model: every result is byte-identical with and without it", async () => {
  const kept = await voyage(harness({ edit: lastPage })),
    none = await voyage(harness({ record: false, edit: lastPage }));
  expect(kept.items, "GOOGLE_ITEMS_NAMED: the record is there to leak").toEqual([
    null,
    HALL_ITEM,
    HALL_ITEM,
  ]);
  expect(none.items, "without the record nothing is named").toEqual([null, null, null]);
  expect(
    kept.results.every((result) => result.ok),
    "every call returned a result",
  ).toBe(true);
  identical(none.results, kept.results, "GOOGLE_RESULTS_IDENTICAL");
  identical(none.audits, kept.audits, "GOOGLE_AUDITS_IDENTICAL");
  expect(
    JSON.stringify(kept.results),
    "GOOGLE_DISPLAY_NAME_NOT_MODEL: only the record holds the display name",
  ).not.toContain("Telemachus");
});

test("naming an item sends nothing to Google: the fake MCP server sees exactly the calls the reads need", async () => {
  const kept = await voyage(harness({ edit: lastPage })),
    none = await voyage(harness({ record: false, edit: lastPage }));
  expect(kept.items[1], "the read was named").toEqual(HALL_ITEM);
  // `search` (`packages/ui-server/src/google/host.ts`) asks for the label list alongside the search,
  // so those two calls reach the fake server in either order. Compare the calls, not their order.
  const sorted = (calls: string[]) => [...calls].sort();
  expect(sorted(kept.calls), "GOOGLE_NO_EXTRA_CALL").toEqual(
    sorted([
      "search_threads",
      "list_labels",
      "search_threads",
      "get_thread",
      "get_thread",
      "get_message",
      "get_message",
    ]),
  );
  expect(sorted(none.calls)).toEqual(sorted(kept.calls));
});

test("the record is bounded like the card's other untrusted text, cut on code points", async () => {
  const h = harness({
    edit: (mail) => {
      const reply = mail[`get_message ${HALL_REPLY}`]!.data as McpMessage;
      reply.subject = `${"s".repeat(511)}\u{1f6f6} and the rest of the suitors`;
      reply.addressDisplayNames = [
        {
          emailAddress: "telemachus@example.com",
          displayName: `${"t".repeat(255)}\u{1f6f6}machus`,
        },
      ];
    },
  });
  await h.search();
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_BOUNDED").toEqual({
    known: true,
    subject: "s".repeat(511),
    subjectTruncated: true,
    sender: "t".repeat(255),
    senderTruncated: true,
    date: HALL_ITEM.date,
  });
});

test("a sender with no display name, and a thread with no subject, are named as not given", async () => {
  const h = harness({
    edit: (mail) => {
      for (const message of (mail[`get_thread ${HALL}`]!.data as { messages: McpMessage[] })
        .messages) {
        message.subject = "";
        message.addressDisplayNames = [];
        delete message.internalDate;
        message.date = "Sun, 12 Jul 2026 09:00:00 +0000";
      }
    },
  });
  await h.search();
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_FIELDS_NOT_GIVEN").toEqual({
    known: true,
    subject: null,
    sender: null,
    date: null,
  });
});

// ── #5268 review F1: a chat with a gap, saved or held in memory, never reads as "not from this chat" ──

const UNAVAILABLE = { known: false, reason: "unavailable" } as const;
const NOT_RETURNED = { known: false, reason: "not_returned" } as const;

test("a name the host could not record makes later cards say Brain can't name the mail, scoped to that chat, and recording goes on", async () => {
  const h = harness();
  h.state.recordFails = true;
  expect(await h.search(), "the search still answers").toMatchObject({ ok: true });
  h.state.recordFails = false;
  expect(await h.read()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNAVAILABLE_AFTER_FAILED_RECORD").toEqual(UNAVAILABLE);
  expect(h.gaps(), "GOOGLE_GAP_RECORDED_DURABLY").toEqual([
    { session_id: "session-ithaca", cause: "record_failed", detail: "SQLiteError:SQLITE_FULL" },
  ]);
  const warned = h.reports.filter((line) => line.includes("session-ithaca"));
  expect(
    warned.length,
    "GOOGLE_GAP_REPORTED: the chat and the cause are in the owner's log",
  ).toBeGreaterThan(0);
  expect(warned.join("\n")).toContain("record_failed");
  expect(h.reports.join("\n"), "the report never repeats the error's text").not.toContain(
    "Penelope's letter",
  );
  // Recording resumes: the thread read was recorded, so a message it returned is named.
  expect(await h.message()).toMatchObject({ ok: true });
  expect(itemOf(h.cards[2]), "GOOGLE_ITEM_NAMED_AFTER_RECOVERY").toEqual(HALL_ITEM);
  // Another chat's record is whole: it can still say an id is not from its results.
  expect(await h.read({ sessionId: () => "session-aeaea" })).toMatchObject({ ok: true });
  expect(itemOf(h.cards[3]), "GOOGLE_GAP_SCOPED_TO_CHAT").toEqual(NOT_RETURNED);
});

test("when the gap marker cannot be written either, the host holds it, writes it on a later call, and it outlives the process", async () => {
  const h = harness();
  h.state.recordFails = true;
  h.state.gapFails = true;
  await h.search();
  h.state.recordFails = false;
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNAVAILABLE_GAP_IN_MEMORY").toEqual(UNAVAILABLE);
  expect(h.gaps(), "nothing durable yet").toEqual([]);
  expect(h.reports.join("\n"), "GOOGLE_GAP_HELD_REPORTED").toContain("held in memory");
  h.state.gapFails = false;
  await h.message();
  expect(h.gaps(), "GOOGLE_GAP_PERSISTED_ON_RETRY").toEqual([
    { session_id: "session-ithaca", cause: "record_failed", detail: "SQLiteError:SQLITE_FULL" },
  ]);
  await h.restart();
  h.resetPrompts();
  await h.read();
  expect(
    itemOf(h.cards.at(-1)),
    "GOOGLE_GAP_SURVIVES_RESTART: the thread read is named, its own result",
  ).toEqual(HALL_ITEM);
  await h.thread(SWINE);
  expect(
    itemOf(h.cards.at(-1)),
    "GOOGLE_GAP_SURVIVES_RESTART: the lost search's other thread",
  ).toEqual(UNAVAILABLE);
});

test("a record row that cannot be read names nothing, says Brain can't name the mail, and is reported", async () => {
  const h = harness();
  await h.search();
  h.db.query("UPDATE google_read_items SET item_json='{\"known\":true}' WHERE item_id=?").run(HALL);
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_UNREADABLE_UNAVAILABLE").toEqual(UNAVAILABLE);
  expect(
    h.reports.some((line) => line.includes("session-ithaca") && line.includes("could not be read")),
    "GOOGLE_UNREADABLE_REPORTED",
  ).toBe(true);
});

test("an id the per-chat bound dropped says Brain can't name it, not that it is not from this chat", async () => {
  const h = harness();
  await h.search();
  const filler = Array.from({ length: GOOGLE_READ_ITEM_LIMITS.perSession }, (_, i) => ({
    kind: "message" as const,
    id: `19a0c3d2e4f6${(0x1000 + i).toString(16)}`,
    item: {
      known: true as const,
      subject: "The suitors feast again",
      sender: "Eurycleia",
      date: null,
    },
  }));
  await h.store.recordItems("session-ithaca", filler, AT + 1);
  await h.read();
  expect(itemOf(h.cards[1]), "GOOGLE_ITEM_EVICTED_UNAVAILABLE").toEqual(UNAVAILABLE);
  expect(h.gaps(), "the bound records why").toEqual([
    { session_id: "session-ithaca", cause: "evicted", detail: null },
  ]);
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
  expect(frame, "GOOGLE_SUBAGENT_FRAME_CARRIES_BOTH").toMatchObject({
    toolUseId: card.toolUseId,
    sourceToolUseId: "step-loom",
    input: { item: HALL_ITEM },
  });
  expect(JSON.stringify(h.fake.requests), "neither reaches Google").not.toContain("step-loom");
});

// ── #5268 round 3 F4: one result over the bound never turns the mail it cut into "not from this chat" ──

test("one result over the per-chat bound records a durable gap with the records it keeps, so an id it cut reads unavailable (F4)", async () => {
  const many = Array.from(
    { length: GOOGLE_READ_ITEM_LIMITS.perSession },
    (_, i) => `19a0c3d2e4f7${(0x1000 + i).toString(16)}`,
  );
  const h = harness({
    edit: (mail) => {
      const thread = mail[`get_thread ${HALL}`]!.data as {
        messages: McpMessage[];
        messageCount: number;
      };
      thread.messages = many.map((id, i) => ({
        id,
        threadId: HALL,
        labelIds: ["INBOX"],
        subject: "The suitors' roll call",
        sender: "eurycleia@example.com",
        internalDate: String(1783843200000 + i * 1000),
      }));
      thread.messageCount = many.length;
      mail[`get_message ${many.at(-1)}`] = { data: thread.messages.at(-1)! };
    },
  });
  expect(await h.read(), "the thread read returns all its messages").toMatchObject({ ok: true });
  // 1001 records, the thread and its 1000 messages: the thread and the first 999 messages are kept.
  expect(
    h.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(),
    "the bound holds",
  ).toEqual({ n: GOOGLE_READ_ITEM_LIMITS.perSession });
  expect(h.gaps(), "GOOGLE_TRUNCATION_GAP: the cut is recorded with the kept records").toEqual([
    { session_id: "session-ithaca", cause: "evicted", detail: "result_over_bound" },
  ]);
  expect(
    await h.tools.call(h.turn(), {
      tool: "brain_google_gmail_read",
      input: { target: "message", id: many.at(-1)!, view: "structured" },
    }),
  ).toMatchObject({ ok: true });
  expect(itemOf(h.cards.at(-1)), "GOOGLE_TRUNCATED_ID_UNAVAILABLE").toEqual(UNAVAILABLE);
});

test("a write call's preparation reads only past its engine's check: a missing or failing check refuses, the first refusal stops every later read, and nothing is checked outside a preparation (#5519)", async () => {
  const unchecked = googleWriteReads();
  expect(await admitGoogleWriteRead(unchecked), "WRITE_READ_UNCHECKED_REFUSES").toMatchObject({
    code: "unavailable",
    reason: "state_unavailable",
  });
  const failing = googleWriteReads();
  failing.beforeRead = async () => {
    throw new Error("the loom broke");
  };
  expect(await admitGoogleWriteRead(failing), "WRITE_READ_CHECK_THROWS_REFUSES").toMatchObject({
    code: "unavailable",
    reason: "state_unavailable",
  });
  // Refused once, then the check would pass: the call stays stopped, and the check is not asked again.
  const reads = googleWriteReads();
  const answers = [
    {
      code: "policy_denied" as const,
      reason: "recipient_restricted",
      message: "Kept from Google.",
    },
    null,
  ];
  let asked = 0;
  reads.beforeRead = async () => answers[asked++] ?? null;
  expect(await admitGoogleWriteRead(reads)).toMatchObject({ reason: "recipient_restricted" });
  reads.phase = "reprepare";
  expect([await admitGoogleWriteRead(reads), asked], "WRITE_READ_STOP_STICKS").toEqual([
    answers[0],
    1,
  ]);
  // A dispatch's own reads and anything after the call are not this check's: final admission gates a dispatch.
  for (const phase of ["execute", "settled"] as const) {
    const later = googleWriteReads();
    later.phase = phase;
    expect(await admitGoogleWriteRead(later), `WRITE_READ_OUTSIDE_PREPARATION ${phase}`).toBeNull();
  }
  expect(await admitGoogleWriteRead(undefined), "WRITE_READ_NOT_A_WRITE").toBeNull();
});

test("a preparation check that answers after its preparation ended refuses only its own read and does not stop the call (#5563)", async () => {
  // A read its factory did not await: its check is still waiting when the call moves to its re-preparation.
  const reads = googleWriteReads();
  let answer!: (refusal: GoogleError | null) => void;
  reads.beforeRead = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const stray = admitGoogleWriteRead(reads);
  reads.phase = "reprepare";
  answer({ code: "policy_denied", reason: "recipient_restricted", message: "Kept from Google." });
  expect(await stray, "STRAY_LATE_REFUSAL_IS_ITS_OWN").toMatchObject({
    code: "policy_denied",
    reason: "admission_closed",
  });
  expect(reads.stopped, "STRAY_LATE_REFUSAL_STOPS_NOTHING").toBeNull();
  // The call's own re-preparation reads still go past their check.
  reads.beforeRead = async () => null;
  expect(await admitGoogleWriteRead(reads), "STRAY_LATE_REFUSAL_CALL_GOES_ON").toBeNull();
});

test("a write call's preparation request leaves only past its engine's synchronous check: a missing or failing one refuses, it shares the call's first refusal, and nothing is checked outside a preparation (#5563)", async () => {
  const unchecked = googleWriteReads();
  expect(admitGoogleWriteRequest(unchecked), "WRITE_REQUEST_UNCHECKED_REFUSES").toMatchObject({
    code: "unavailable",
    reason: "state_unavailable",
  });
  expect(unchecked.stopped, "WRITE_REQUEST_UNCHECKED_STOPS").toMatchObject({
    reason: "state_unavailable",
  });
  const failing = googleWriteReads();
  failing.atRequest = () => {
    throw new Error("the loom broke");
  };
  expect(admitGoogleWriteRequest(failing), "WRITE_REQUEST_CHECK_THROWS_REFUSES").toMatchObject({
    code: "unavailable",
    reason: "state_unavailable",
  });
  // Its refusal stops every later read of the call, the asynchronous check's included, which is then not asked.
  const reads = googleWriteReads();
  const late = {
    code: "policy_denied" as const,
    reason: "recipient_restricted",
    message: "Kept from Google.",
  };
  let asked = 0;
  reads.atRequest = () => late;
  reads.beforeRead = async () => {
    asked++;
    return null;
  };
  expect(admitGoogleWriteRequest(reads), "WRITE_REQUEST_REFUSES").toEqual(late);
  expect([await admitGoogleWriteRead(reads), asked], "WRITE_REQUEST_STOP_SHARED").toEqual([
    late,
    0,
  ]);
  // A call the asynchronous check stopped is refused here without asking.
  const stopped = googleWriteReads();
  stopped.stopped = late;
  stopped.atRequest = () => {
    throw new Error("not asked");
  };
  expect(admitGoogleWriteRequest(stopped), "WRITE_REQUEST_STOPPED_STAYS").toEqual(late);
  const passing = googleWriteReads();
  passing.atRequest = () => null;
  expect(admitGoogleWriteRequest(passing), "WRITE_REQUEST_PASSES").toBeNull();
  for (const phase of ["execute", "settled"] as const) {
    const later = googleWriteReads();
    later.phase = phase;
    expect(admitGoogleWriteRequest(later), `WRITE_REQUEST_OUTSIDE_PREPARATION ${phase}`).toBeNull();
  }
  expect(admitGoogleWriteRequest(undefined), "WRITE_REQUEST_NOT_A_WRITE").toBeNull();
});

test("a read a preparation started leaves only while that preparation is open: once the call moved on its request is refused, alone (#5563)", () => {
  for (const [started, now] of [
    ["prepare", "reprepare"],
    ["prepare", "execute"],
    ["prepare", "settled"],
    ["reprepare", "execute"],
    ["reprepare", "settled"],
  ] as const) {
    const reads = googleWriteReads();
    reads.phase = now;
    let asked = 0;
    reads.atRequest = () => {
      asked++;
      return null;
    };
    expect(
      admitGoogleWriteRequest(reads, started),
      `WRITE_REQUEST_PREPARATION_CLOSED ${started} ${now}`,
    ).toMatchObject({ code: "policy_denied", reason: "admission_closed" });
    // The stray read's refusal is its own: the call's later reads, and the check, are untouched.
    expect(
      [reads.stopped, asked],
      `WRITE_REQUEST_PREPARATION_CLOSED_ALONE ${started} ${now}`,
    ).toEqual([null, 0]);
  }
  // A read its preparation started, and still open, is checked as before.
  const open = googleWriteReads();
  let asked = 0;
  open.atRequest = () => {
    asked++;
    return null;
  };
  expect(
    [admitGoogleWriteRequest(open, "prepare"), asked],
    "WRITE_REQUEST_PREPARATION_OPEN",
  ).toEqual([null, 1]);
  // A read the execution started (a draft's read-back) is not a preparation's.
  const readBack = googleWriteReads();
  readBack.phase = "settled";
  expect(
    admitGoogleWriteRequest(readBack, "execute"),
    "WRITE_REQUEST_EXECUTION_READ_UNCHECKED",
  ).toBeNull();
});
