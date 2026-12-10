/**
 * The host Gmail tools (#4207; plan docs/plans/google-workspace.md §6, §9)
 * against the fake MCP server: the decision gate before anything is sent, the two
 * views, provenance before return, `hidden_labels` on results, host cursors
 * and the write tools' refusal.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support only.
 */
import { until } from "../../../tests/helpers/until";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GOOGLE_GENERATION_FILE,
  GOOGLE_TOKEN_FILE,
  writeGoogleTokenFile,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import {
  resolveGooglePolicy,
  type GooglePolicy,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_RESULT_SCHEMAS,
  type GoogleToolCall,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { prompt, type Step } from "../../common/tests/support/google-mcp.ts";
import {
  createGoogleToolsHost,
  googlePrincipalKind,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { governanceEventRow } from "../src/governance/events.js";
import type { Principal } from "../src/db/principals.js";
import type { RecipientRoutingRefusal } from "../src/web-tools/routing.js";
import { createGoogleCredential, type GoogleCredential } from "../src/google/credential.js";
import { googleHostEnv } from "../src/config/env.js";
import { googleWorkerMasks } from "../src/google/home.js";
import {
  DRAFT,
  HALL,
  HALL_REPLY,
  HALL_TEXT,
  MISSING,
  SWINE,
  GOOGLE_TEST_KEY,
  TRAINING_CONFIRMED,
  googleTokenFetch,
  createIthacaMcp,
  ithacaMail,
} from "./fixtures/google-host-fixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const POLICY = (hidden: string[] = []): GooglePolicy =>
  resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
    gmail: { hidden_labels: hidden },
  });

function googleHome() {
  const temp = join(import.meta.dir, "../../../tmp");
  mkdirSync(temp, { recursive: true });
  const home = mkdtempSync(join(temp, "brain-google-host-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

// The generation format connect publishes: one opaque 128-bit hex value, atomically replaced.
function generation(home: string, value: string) {
  const temporary = join(home, ".generation.tmp");
  writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
  renameSync(temporary, join(home, GOOGLE_GENERATION_FILE));
}

function harness(
  options: {
    principal?: GooglePrincipalKind;
    untrusted?: (event: { tool: string; detail: string }) => Promise<void>;
    scenario?: Record<string, Step | Step[]>;
    home?: string;
    credential?: GoogleCredential;
  } = {},
) {
  const home = options.home ?? googleHome();
  if (!options.home) generation(home, "11111111111111111111111111111111");
  const fake = createIthacaMcp(options.scenario);
  cleanups.push(() => {
    void fake.stop();
  });
  const taints: { tool: string; detail: string }[] = [];
  const opened: (string | null | undefined)[] = [];
  const audits: (GoogleCallAudit & { scope: unknown })[] = [];
  const reports: string[] = [];
  const host = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    report: (message) => {
      reports.push(message);
    },
    audit: (scope, event) => {
      audits.push({ ...event, scope });
    },
    fetch: fake.fetch,
    credential: options.credential ?? {
      status: async () => ({
        state: "available",
        reason: null,
        detail: null,
        home: { path: home, check: "ok" },
        token: { present: true, opens: true },
        account: { email: "odysseus@example.com", subject: null },
        scopes: [],
        writeScope: false,
        connectedAt: "2026-07-12T09:00:00Z",
        revoked: false,
      }),
      accessToken: async () => {
        opened.push("odysseus@example.com");
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    principal: () => options.principal ?? "owner",
    untrusted: async (_turn, event) => {
      if (options.untrusted) await options.untrusted(event);
      taints.push(event);
    },
  });
  const turn = (
    overrides: Partial<{
      policy: GooglePolicy | null;
      routing: RecipientRoutingRefusal | null;
      session: string;
      posture: "interactive" | "voice";
    }> = {},
  ): GoogleToolsTurn => ({
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => overrides.session ?? "sess-ithaca",
    posture: overrides.posture ?? "interactive",
    policy: () => ("policy" in overrides ? overrides.policy : POLICY()),
    routing: async () => overrides.routing ?? null,
    tainted: () => false,
  });
  const call = (tool: string, input: unknown, at = turn()) =>
    host.call(at, { tool, input } as GoogleToolCall);
  return { fake, host, turn, call, taints, opened, audits, reports, mcpCalls: () => fake.calls };
}

const valid = (result: GoogleToolResult) =>
  (
    GOOGLE_RESULT_SCHEMAS[result.tool] as { safeParse(value: unknown): { success: boolean } }
  ).safeParse(result).success;

test.each(
  ["structured", "content"].flatMap((view) =>
    [false, true].flatMap((mixed) =>
      [false, true].map(
        (forbidden) =>
          [
            `${view} ${mixed ? "mixed" : "only"} ${forbidden ? "forbidden" : "shape"}`,
            view,
            mixed,
            forbidden,
          ] as const,
      ),
    ),
  ),
)(
  "host search with hidden labels omits unreadable hits in the %s page",
  async (_name, view, mixed, forbidden) => {
    const page = { data: { threads: [] as { id: string }[], resultCountEstimate: "9" } };
    const h = harness({
      scenario: {
        search_threads: page,
        [`get_thread ${HALL}`]: forbidden
          ? { status: 403 }
          : { data: { id: HALL, messages: "Ithaca" } },
      },
    });
    const hidden = h.turn({ policy: POLICY(["Label_12"]) });
    const search = () =>
      h.call("brain_google_gmail_search", { query: "from:penelope", view }, hidden);
    const empty = await search();
    expect(empty).toMatchObject({
      ok: true,
      result: { threads: [], next_cursor: null, result_size_estimate: null },
    });
    page.data.threads = [{ id: SWINE }];
    const visible = await search();
    expect(visible).toMatchObject({ ok: true, result: { threads: [{ thread_id: SWINE }] } });
    page.data.threads = mixed ? [{ id: HALL }, { id: SWINE }] : [{ id: HALL }];
    expect(JSON.stringify(await search())).toBe(JSON.stringify(mixed ? visible : empty));
    const omitted = {
      count: 1,
      causes: [
        {
          code: forbidden ? "forbidden" : "transport_incompatible",
          reason: forbidden ? "http_403" : "unexpected_shape",
        },
      ],
    };
    expect(h.audits.at(-1), "GOOGLE_SEARCH_OWNER_OMISSION_AUDIT").toMatchObject({
      outcome: "returned",
      omitted,
    });
    // The real durable event validator must retain the diagnostic, not reject or strip it.
    const { scope: _scope, ...event } = h.audits.at(-1)!;
    const row = governanceEventRow({
      kind: "google_call",
      payload: event,
      actor: "interactive",
      sessionId: "sess-ithaca",
      turnId: "turn-ithaca",
      model: null,
      profile: null,
      at: Date.parse("2026-07-12T09:00:00Z"),
    });
    expect(JSON.parse(row.payload).omitted).toEqual(omitted);
  },
);

test("host search omission audit is absent without hidden labels and does not leak across calls", async () => {
  const h = harness({
    scenario: {
      search_threads: { data: { threads: [{ id: HALL }] } },
      [`get_thread ${HALL}`]: { result: { isError: true } },
    },
  });
  const input = { query: "loom", view: "structured" };
  const hidden = await h.call(
    "brain_google_gmail_search",
    input,
    h.turn({ policy: POLICY(["Label_12"]) }),
  );
  const open = await h.call("brain_google_gmail_search", input);
  expect(JSON.stringify(open)).toBe(JSON.stringify(hidden));
  expect(h.audits.map((event) => event.omitted)).toEqual([
    { count: 1, causes: [{ code: "upstream_error", reason: "tool_error" }] },
    undefined,
  ]);
});

test.each([null, "Label_12"])(
  "host search normalizes malformed hidden labels %p consistently",
  async (value) => {
    const policy = {
      ...POLICY(),
      gmail: { ...POLICY().gmail, hidden_labels: value },
    } as unknown as GooglePolicy;
    const h = harness({
      scenario: {
        search_threads: { data: { threads: [{ id: HALL }] } },
        [`get_thread ${HALL}`]: { status: 403 },
      },
    });
    const result = await h.call("brain_google_gmail_search", { query: "loom" }, h.turn({ policy }));
    expect(result).toMatchObject({ ok: false, error: { code: "forbidden", reason: "http_403" } });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).not.toHaveProperty("omitted");
  },
);

test.each([
  [429, "rate_limited", "http_429"],
  [401, "unavailable", "revoked"],
  [404, "transport_incompatible", "http_404"],
] as const)(
  "host search hidden labels preserve target-independent HTTP %i failures",
  async (status, code, reason) => {
    const h = harness({
      scenario: {
        search_threads: { data: { threads: [{ id: HALL }] } },
        [`get_thread ${HALL}`]: { status },
      },
    });
    expect(
      await h.call(
        "brain_google_gmail_search",
        { query: "loom" },
        h.turn({ policy: POLICY(["Label_12"]) }),
      ),
    ).toMatchObject({ ok: false, error: { code, reason } });
  },
);

test("host search without hidden labels preserves failures across cached-client policy changes", async () => {
  const h = harness({
    scenario: {
      search_threads: { data: { threads: [{ id: HALL }] } },
      [`get_thread ${HALL}`]: { status: 403 },
    },
  });
  const search = (hidden: string[]) =>
    h.call(
      "brain_google_gmail_search",
      { query: "loom", view: "structured" },
      h.turn({ policy: POLICY(hidden) }),
    );
  const expected = JSON.stringify({
    ok: false,
    tool: "brain_google_gmail_search",
    error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
  });
  expect(JSON.stringify(await search([]))).toBe(expected);
  expect(await search(["Label_12"])).toMatchObject({ ok: true, result: { threads: [] } });
  expect(JSON.stringify(await search([]))).toBe(expected);
});

test("a structured search returns only validated values, taints nothing and sends the query once", async () => {
  const h = harness();
  const result = await h.call("brain_google_gmail_search", {
    query: "from:penelope",
    view: "structured",
  });
  expect(result, "GOOGLE_STRUCTURED_SEARCH").toMatchObject({
    ok: true,
    result: { kind: "search", view: "structured" },
  });
  expect(valid(result), "GOOGLE_STRUCTURED_SEARCH_VALID").toBe(true);
  const text = JSON.stringify(result);
  for (const word of HALL_TEXT)
    expect(text, `GOOGLE_STRUCTURED_HOLDS_NO_TEXT ${word}`).not.toContain(word);
  expect(text, "GOOGLE_STRUCTURED_LABEL_NAME").toContain("Ithaca/Household");
  expect(h.taints, "GOOGLE_STRUCTURED_RECORDS_NOTHING").toEqual([]);
  expect(h.fake.callsOf("search_threads"), "GOOGLE_ONE_SEARCH").toHaveLength(1);
});

test("a content read records google_result before its text returns, and a failed record withholds it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ untrusted: () => gate });
  let settled = false;
  const pending = h
    .call("brain_google_gmail_read", { target: "thread", id: HALL })
    .then((result) => {
      settled = true;
      return result;
    });
  // The text is held until the record settles.
  await until(() => h.fake.callsOf("get_thread").length > 0, "the thread read");
  await Bun.sleep(300);
  expect(settled, "GOOGLE_CONTENT_HELD_UNTIL_RECORDED").toBe(false);
  release();
  const result = await pending;
  expect(result, "GOOGLE_CONTENT_READ").toMatchObject({
    ok: true,
    result: { kind: "thread", view: "content", thread_id: HALL },
  });
  expect(valid(result)).toBe(true);
  expect(JSON.stringify(result), "GOOGLE_CONTENT_CARRIES_TEXT").toContain(HALL_TEXT[0]);
  expect(h.taints, "GOOGLE_CONTENT_TAINTS").toEqual([
    { tool: "brain_google_gmail_read", detail: "gmail.thread.get thread" },
  ]);

  const failing = harness({
    untrusted: async () => {
      throw new Error("safety store refused");
    },
  });
  const withheld = await failing.call("brain_google_gmail_read", { target: "thread", id: HALL });
  expect(withheld, "GOOGLE_UNRECORDED_TAINT_WITHHOLDS").toEqual({
    ok: false,
    tool: "brain_google_gmail_read",
    error: {
      code: "recording_unavailable",
      reason: "recording_unavailable",
      message: expect.stringContaining("withheld"),
    },
  });
  expect(JSON.stringify(withheld), "GOOGLE_WITHHELD_HOLDS_NO_TEXT").not.toContain(HALL_TEXT[0]);
});

test("the label list is structured whatever the view and taints nothing", async () => {
  const h = harness();
  const result = await h.call("brain_google_gmail_read", { target: "labels", view: "content" });
  expect(result, "GOOGLE_LABELS_STRUCTURED").toMatchObject({
    ok: true,
    result: { kind: "labels", view: "structured" },
  });
  expect(h.taints, "GOOGLE_LABELS_NO_TAINT").toEqual([]);
});

test("the gate refuses before anything is sent: not the owner, no policy, routing, voice is still a read", async () => {
  for (const [principal, reason] of [
    ["not_owner", "not_owner"],
    ["none", "no_principal"],
  ] as const) {
    const h = harness({ principal });
    const result = await h.call("brain_google_gmail_search", { query: "from:penelope" });
    expect(result, `GOOGLE_NOT_OWNER_REFUSED ${principal}`).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason },
    });
    expect(h.mcpCalls(), `GOOGLE_NOT_OWNER_SENDS_NOTHING ${principal}`).toEqual([]);
    expect(h.opened, `GOOGLE_NOT_OWNER_OPENS_NO_TRANSPORT ${principal}`).toEqual([]);
  }
  const h = harness();
  expect(
    await h.call("brain_google_gmail_search", { query: "from:penelope" }, h.turn({ policy: null })),
    "GOOGLE_NO_POLICY_UNAVAILABLE",
  ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "not_enabled" } });
  for (const routing of ["recipient_restricted", "recipient_unproven"] as const) {
    const result = await h.call(
      "brain_google_gmail_read",
      { target: "thread", id: HALL },
      h.turn({ routing }),
    );
    expect(result, `GOOGLE_ROUTING_REFUSED ${routing}`).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: routing },
    });
  }
  expect(h.mcpCalls(), "GOOGLE_GATE_SENDS_NOTHING").toEqual([]);
  expect(h.taints).toEqual([]);
  // Ruling 6: a read needs no grant, so a voice turn reads.
  expect(
    await h.call(
      "brain_google_gmail_search",
      { query: "from:penelope", view: "structured" },
      h.turn({ posture: "voice" }),
    ),
    "GOOGLE_VOICE_READS",
  ).toMatchObject({ ok: true });
});

test("a hidden label keeps its threads out of every search and every get, as a miss reads", async () => {
  const h = harness();
  const hidden = h.turn({ policy: POLICY(["Label_12"]) });
  const search = await h.call(
    "brain_google_gmail_search",
    { query: "in:inbox", view: "structured" },
    hidden,
  );
  expect(
    search.ok &&
      "kind" in search.result &&
      search.result.kind === "search" &&
      search.result.threads.map((hit) => hit.thread_id),
    "GOOGLE_HIDDEN_ABSENT_FROM_SEARCH",
  ).toEqual([SWINE]);
  const miss = await h.call("brain_google_gmail_read", { target: "thread", id: MISSING }, hidden);
  expect(miss, "GOOGLE_REAL_MISS").toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  for (const [target, id] of [
    ["thread", HALL],
    ["message", HALL_REPLY],
    ["draft", DRAFT],
  ] as const) {
    const result = await h.call("brain_google_gmail_read", { target, id }, hidden);
    expect(result, `GOOGLE_HIDDEN_NOT_FOUND ${target}`).toEqual(miss);
  }
  // A message whose own labels are clean is hidden when another message of its thread carries the label.
  const sibling = await h.call(
    "brain_google_gmail_read",
    { target: "message", id: HALL_REPLY },
    h.turn({ policy: POLICY(["CATEGORY_PERSONAL"]) }),
  );
  expect(sibling, "GOOGLE_HIDDEN_BY_THREAD").toEqual(miss);
  const labels = await h.call("brain_google_gmail_read", { target: "labels" }, hidden);
  expect(
    labels.ok &&
      "kind" in labels.result &&
      labels.result.kind === "labels" &&
      labels.result.labels.map((label) => label.id),
    "GOOGLE_HIDDEN_LABEL_NOT_LISTED",
  ).not.toContain("Label_12");
  expect(h.taints, "GOOGLE_HIDDEN_NOTHING_TAINTED").toEqual([]);
  // Without the label the same reads return.
  expect(
    await h.call("brain_google_gmail_read", {
      target: "message",
      id: HALL_REPLY,
      view: "structured",
    }),
    "GOOGLE_UNHIDDEN_READS",
  ).toMatchObject({ ok: true });
});

test("while a label is hidden, a target whose labels cannot be established reads as a miss, and a failure that says nothing about it keeps its code", async () => {
  // Ids no fixture message carries, so only the failure decides the answer: Label_99 hides nothing here.
  const [ELSEWHERE, REFUSED, FAILED, THROTTLED, UNAUTHORIZED, MISUSED, ASTRAY] = [
    "19a0c3d2e4f50a01",
    "19a0c3d2e4f50a02",
    "19a0c3d2e4f50a03",
    "19a0c3d2e4f50a04",
    "19a0c3d2e4f50a05",
    "19a0c3d2e4f50a06",
    "19a0c3d2e4f50a07",
  ];
  const [OTHER_THREAD, WANDERING_THREAD] = ["19a0c3d2e4f50b01", "19a0c3d2e4f50b02"];
  const [DRAFT_REFUSED, DRAFT_ELSEWHERE] = ["r-1234567890123456780", "r-1234567890123456781"];
  const mail = ithacaMail();
  const reply = mail[`get_message ${HALL_REPLY}`] as { data: Record<string, unknown> };
  // A message of its own whose thread answers for another thread.
  const astray = { data: { ...reply.data, id: ASTRAY, threadId: WANDERING_THREAD } };
  const h = harness({
    scenario: {
      // A refusal from Google may be the thread's own.
      [`get_thread ${HALL}`]: { status: 403 },
      // Answers for another id.
      [`get_thread ${OTHER_THREAD}`]: mail[`get_thread ${HALL}`],
      [`get_thread ${WANDERING_THREAD}`]: mail[`get_thread ${SWINE}`],
      [`get_message ${ELSEWHERE}`]: reply,
      [`get_message ${ASTRAY}`]: astray,
      [`get_message ${REFUSED}`]: { status: 403 },
      [`get_message ${FAILED}`]: { result: { isError: true } },
      [`get_message ${THROTTLED}`]: { status: 429 },
      [`get_message ${UNAUTHORIZED}`]: { status: 401 },
      [`get_message ${MISUSED}`]: { status: 404 },
      [`get_draft ${DRAFT}`]: { data: { id: DRAFT } },
      [`get_draft ${DRAFT_REFUSED}`]: { status: 403 },
      [`get_draft ${DRAFT_ELSEWHERE}`]: mail[`get_draft ${DRAFT}`],
    },
  });
  const hidden = h.turn({ policy: POLICY(["Label_99"]) });
  const miss = await h.call("brain_google_gmail_read", { target: "thread", id: MISSING }, hidden);
  expect(miss, "GOOGLE_UNKNOWN_REAL_MISS").toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  const cases = [
    ["thread refused by Google", { target: "thread", id: HALL }, { code: "forbidden" }],
    [
      "thread answered for another id",
      { target: "thread", id: OTHER_THREAD },
      { code: "transport_incompatible", reason: "result_id" },
    ],
    ["message whose thread cannot be read", { target: "message", id: HALL_REPLY }, { ok: true }],
    [
      "message whose thread answers for another thread",
      { target: "message", id: ASTRAY },
      { ok: true },
    ],
    [
      "message answered for another id",
      { target: "message", id: ELSEWHERE },
      { code: "transport_incompatible", reason: "result_id" },
    ],
    ["message refused by Google", { target: "message", id: REFUSED }, { code: "forbidden" }],
    ["message whose read failed", { target: "message", id: FAILED }, { code: "upstream_error" }],
    ["draft with no message", { target: "draft", id: DRAFT }, { ok: true }],
    ["draft refused by Google", { target: "draft", id: DRAFT_REFUSED }, { code: "forbidden" }],
    [
      "draft answered for another id",
      { target: "draft", id: DRAFT_ELSEWHERE },
      { code: "transport_incompatible", reason: "result_id" },
    ],
  ] as const;
  for (const [name, input, open] of cases) {
    expect(
      await h.call("brain_google_gmail_read", { ...input, view: "structured" }, hidden),
      `GOOGLE_UNKNOWN_VISIBILITY_IS_A_MISS ${name}`,
    ).toEqual(miss);
    // With nothing hidden, the same failure keeps its own answer.
    const shown = await h.call("brain_google_gmail_read", { ...input, view: "structured" });
    expect(shown, `GOOGLE_NOTHING_HIDDEN_KEEPS_ANSWER ${name}`).toMatchObject(
      "ok" in open ? open : { ok: false, error: open },
    );
  }
  // A failure that says nothing about the target keeps its code while a label is hidden.
  for (const [id, error] of [
    [THROTTLED, { code: "rate_limited" }],
    [UNAUTHORIZED, { code: "unavailable", reason: "revoked" }],
    [MISUSED, { code: "transport_incompatible", reason: "http_404" }],
  ] as const) {
    expect(
      await h.call("brain_google_gmail_read", { target: "message", id }, hidden),
      `GOOGLE_TARGET_INDEPENDENT_KEEPS_CODE ${error.code}`,
    ).toMatchObject({ ok: false, error });
  }
  // The owner's full-body route follows the same rule.
  expect(
    await h.host.messageBody("odysseus", POLICY(["Label_99"]), REFUSED),
    "GOOGLE_BODY_UNKNOWN_IS_A_MISS",
  ).toEqual({
    ok: false,
    error: {
      code: "not_found",
      reason: null,
      message: (miss as { error: { message: string } }).error.message,
    },
  });
  expect(
    await h.host.messageBody("odysseus", POLICY(), REFUSED),
    "GOOGLE_BODY_NOTHING_HIDDEN_KEEPS_CODE",
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(
    await h.host.messageBody("odysseus", POLICY(["Label_99"]), HALL_REPLY),
    "GOOGLE_BODY_UNREADABLE_THREAD_IS_A_MISS",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(
    await h.host.messageBody("odysseus", POLICY(["Label_99"]), ELSEWHERE),
    "GOOGLE_BODY_OTHER_ID_IS_A_MISS",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(
    await h.host.messageBody("odysseus", POLICY(), ELSEWHERE),
    "GOOGLE_BODY_OTHER_ID_NOTHING_HIDDEN_IS_A_SHAPE",
  ).toMatchObject({ ok: false, error: { code: "transport_incompatible", reason: "result_id" } });
  expect(h.taints, "GOOGLE_UNKNOWN_NOTHING_TAINTED").toEqual([]);
});

/** Every `{ id, name }` a result's `labels` arrays carry, at any depth. */
function labelsIn(value: unknown): { id: string; name: string | null }[] {
  if (Array.isArray(value)) return value.flatMap(labelsIn);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "labels" &&
    Array.isArray(inner) &&
    inner.every((item) => item && typeof item === "object" && "id" in item)
      ? (inner as { id: string; name: string | null }[])
      : labelsIn(inner),
  );
}

/** Real sealed token reads, real generation files, and only the loopback MCP and fake OAuth endpoint. */
async function connectedHarness(scenario: Record<string, Step | Step[]> = {}) {
  const home = googleHome();
  const layout = { brainPath: join(home, "../ithaca-brain"), workerMounts: [], tempAreas: [] };
  const masks = googleWorkerMasks(home, layout, { hold: true });
  cleanups.push(() => masks.close());
  const credential = createGoogleCredential({
    env: googleHostEnv("/ithaca/state/ui.db", {
      BRAIN_UI_GOOGLE_HOME: home,
      BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
    }),
    layout,
    masks,
    fetch: googleTokenFetch,
  });
  const token = (
    account: GoogleTokenRecord["account"] = {
      email: "odysseus@example.com",
      subject: "ithaca-owner",
    },
  ) =>
    writeGoogleTokenFile(
      home,
      {
        version: 1,
        clientId: "ithaca-client",
        refreshToken: "loom-refresh",
        account,
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        connectedAt: "2026-07-12T09:00:00Z",
      },
      GOOGLE_TEST_KEY,
    );
  await token();
  generation(home, "11111111111111111111111111111111");
  const h = harness({
    home,
    credential,
    scenario: {
      list_labels: [
        {
          data: { labels: [{ labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" }] },
        },
        { data: { labels: [{ labelId: "Label_12", name: "Ithaca/Loom", labelType: "USER" }] } },
        { data: { labels: [{ labelId: "Label_12", name: "Ithaca/Voyage", labelType: "USER" }] } },
        { data: { labels: [{ labelId: "Label_12", name: "Ithaca/Harbor", labelType: "USER" }] } },
      ],
      ...scenario,
    },
  });
  const search = (cursor?: string, turn = h.turn()) =>
    h.call(
      "brain_google_gmail_search",
      { query: "in:inbox", view: "structured", ...(cursor ? { cursor } : {}) },
      turn,
    );
  const first = await search();
  expect(first, "GOOGLE_CONNECTION_INITIAL_READ").toMatchObject({ ok: true });
  expect(labelsIn(first), "GOOGLE_CONNECTION_INITIAL_LABEL").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Household",
  });
  const cursor =
    first.ok && "kind" in first.result && first.result.kind === "search"
      ? first.result.next_cursor
      : null;
  expect(cursor, "GOOGLE_CONNECTION_INITIAL_CURSOR").toMatch(/^gc_/);
  return { ...h, home, token, search, cursor: cursor! };
}

test("a new connection generation reloads label names and refuses the earlier search cursor", async () => {
  const h = await connectedHarness();
  const same = await h.search(h.cursor);
  expect(same, "GOOGLE_CONNECTION_UNCHANGED_CURSOR_WORKS").toMatchObject({ ok: true });
  expect(h.fake.callsOf("list_labels"), "GOOGLE_CONNECTION_UNCHANGED_LABELS_CACHED").toHaveLength(
    1,
  );
  generation(h.home, "22222222222222222222222222222222");
  const second = await h.search();
  expect(labelsIn(second), "GOOGLE_GENERATION_FRESH_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  expect(h.fake.callsOf("list_labels"), "GOOGLE_GENERATION_REREADS_LABEL_LIST").toHaveLength(2);
  const sent = h.fake.calls.length;
  expect(await h.search(h.cursor), "GOOGLE_GENERATION_OLD_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: {
      code: "unavailable",
      reason: "connection_changed",
      message: expect.stringContaining("Search again without"),
    },
  });
  expect(h.fake.calls, "GOOGLE_GENERATION_REFUSAL_SENDS_NOTHING").toHaveLength(sent);
  expect(
    readFileSync(join(h.home, GOOGLE_GENERATION_FILE), "utf8"),
    "GOOGLE_HOST_NEVER_WRITES_GENERATION",
  ).toBe("22222222222222222222222222222222\n");
});

test("reconnecting another account with a colliding label id refuses the first account's cursor", async () => {
  const h = await connectedHarness();
  await h.token({ email: "penelope@example.com", subject: "ithaca-queen" });
  generation(h.home, "22222222222222222222222222222222");
  const turn = h.turn({
    policy: resolveGooglePolicy({
      enabled: true,
      account: "penelope@example.com",
      services: ["gmail"],
    }),
  });
  const second = await h.search(undefined, turn);
  expect(labelsIn(second), "GOOGLE_OTHER_ACCOUNT_FRESH_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  const sent = h.fake.calls.length;
  expect(await h.search(h.cursor, turn), "GOOGLE_OTHER_ACCOUNT_OLD_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "connection_changed" },
  });
  expect(h.fake.calls, "GOOGLE_OTHER_ACCOUNT_REFUSAL_SENDS_NOTHING").toHaveLength(sent);
});

test("the stored account identity independently invalidates labels and cursors", async () => {
  const h = await connectedHarness();
  // Hold the generation and policy address fixed: the subject in the sealed
  // token is part of the key too, even when an address is reused.
  await h.token({ email: "odysseus@example.com", subject: "ithaca-returned-owner" });
  const second = await h.search();
  expect(labelsIn(second), "GOOGLE_IDENTITY_FRESH_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  const sent = h.fake.calls.length;
  expect(await h.search(h.cursor), "GOOGLE_IDENTITY_OLD_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "connection_changed" },
  });
  expect(h.fake.calls, "GOOGLE_IDENTITY_REFUSAL_SENDS_NOTHING").toHaveLength(sent);
});

test("removing the token and advancing the generation prevents old account cache use and recovers on reconnect", async () => {
  // #5124 is not implemented on this branch. Exercise its specified file effects.
  const h = await connectedHarness();
  rmSync(join(h.home, GOOGLE_TOKEN_FILE));
  generation(h.home, "22222222222222222222222222222222");
  const sent = h.fake.calls.length;
  expect(await h.search(), "GOOGLE_DISCONNECTED_READ_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "token_missing" },
  });
  expect(await h.search(h.cursor), "GOOGLE_DISCONNECTED_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "token_missing" },
  });
  expect(h.fake.calls, "GOOGLE_DISCONNECTED_SENDS_NOTHING").toHaveLength(sent);
  await h.token();
  expect(labelsIn(await h.search()), "GOOGLE_RECONNECTED_FRESH_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  expect(await h.search(h.cursor), "GOOGLE_RECONNECTED_OLD_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "connection_changed" },
  });
});

test("an unreadable generation offers no cursor, warns once and recovers without restart", async () => {
  const h = await connectedHarness();
  const path = join(h.home, GOOGLE_GENERATION_FILE);
  rmSync(path);
  // A directory cannot be read as a generation, regardless of the test user's uid.
  mkdirSync(path);
  const second = await h.search();
  expect(labelsIn(second), "GOOGLE_UNKNOWN_FRESH_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  expect(second, "GOOGLE_UNKNOWN_OFFERS_NO_CURSOR").toMatchObject({
    ok: true,
    result: { kind: "search", next_cursor: null },
  });
  expect(h.reports, "GOOGLE_UNKNOWN_REPAIR_WARNING").toEqual([
    expect.stringContaining("brain google connect"),
  ]);
  const sent = h.fake.calls.length;
  expect(await h.search(h.cursor), "GOOGLE_UNKNOWN_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "connection_changed" },
  });
  expect(h.fake.calls, "GOOGLE_UNKNOWN_REFUSAL_SENDS_NOTHING").toHaveLength(sent);
  expect(labelsIn(await h.search()), "GOOGLE_UNKNOWN_EVERY_CALL_REREADS_LABELS").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Voyage",
  });
  expect(h.fake.callsOf("list_labels"), "GOOGLE_UNKNOWN_NO_CACHE_REUSE").toHaveLength(3);
  expect(h.reports, "GOOGLE_UNKNOWN_WARNING_NOT_REPEATED").toHaveLength(1);
  rmSync(path, { recursive: true });
  generation(h.home, "33333333333333333333333333333333");
  const recovered = await h.search();
  expect(labelsIn(recovered), "GOOGLE_GENERATION_REPAIR_LABELS").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Harbor",
  });
  const fresh =
    recovered.ok && "kind" in recovered.result && recovered.result.kind === "search"
      ? recovered.result.next_cursor
      : null;
  expect(fresh).toMatch(/^gc_/);
  expect(await h.search(fresh!), "GOOGLE_GENERATION_REPAIR_RECOVERS").toMatchObject({ ok: true });
  writeFileSync(path, "unravelled by night\n");
  expect(await h.search(), "GOOGLE_UNKNOWN_AGAIN_OFFERS_NO_CURSOR").toMatchObject({
    ok: true,
    result: { next_cursor: null },
  });
  expect(h.reports, "GOOGLE_UNKNOWN_WARNING_AFTER_RECOVERY").toEqual([
    expect.stringContaining("brain google connect"),
    expect.stringContaining("brain google connect"),
  ]);
  // The marker connect writes before it replaces the token is no unknown one: Google stays closed until a connect completes (#5594).
  const before = h.fake.calls.length;
  writeFileSync(path, "connecting\n");
  expect(await h.search(), "GOOGLE_CONNECTING_MARKER_REFUSES").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "connect_incomplete" },
  });
  expect(h.fake.calls, "GOOGLE_CONNECTING_MARKER_SENDS_NOTHING").toHaveLength(before);
});

test("a home that never had a generation keeps legacy caching and pagination until connect", async () => {
  const home = googleHome();
  const h = harness({
    home,
    scenario: {
      list_labels: [
        {
          data: { labels: [{ labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" }] },
        },
        { data: { labels: [{ labelId: "Label_12", name: "Ithaca/Loom", labelType: "USER" }] } },
      ],
    },
  });
  const search = (cursor?: string) =>
    h.call("brain_google_gmail_search", {
      query: "in:inbox",
      view: "structured",
      ...(cursor ? { cursor } : {}),
    });
  const first = await search();
  expect(labelsIn(first), "GOOGLE_LEGACY_HOME_FIRST_READ").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Household",
  });
  const cursor =
    first.ok && "kind" in first.result && first.result.kind === "search"
      ? first.result.next_cursor
      : null;
  expect(cursor, "GOOGLE_LEGACY_HOME_OFFERS_CURSOR").toMatch(/^gc_/);
  expect(await search(cursor!), "GOOGLE_LEGACY_HOME_CURSOR_WORKS").toMatchObject({ ok: true });
  expect(labelsIn(await search()), "GOOGLE_LEGACY_HOME_REUSES_LABEL_NAME").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Household",
  });
  expect(h.fake.callsOf("list_labels"), "GOOGLE_LEGACY_HOME_CACHES_LABELS").toHaveLength(1);
  expect(
    h.fake.requests.filter((request) => request.method === "tools/list"),
    "GOOGLE_LEGACY_HOME_CACHES_CATALOG",
  ).toHaveLength(1);
  expect(h.reports, "GOOGLE_LEGACY_HOME_NEEDS_NO_REPAIR").toEqual([]);
  expect(
    () => readFileSync(join(home, GOOGLE_GENERATION_FILE)),
    "GOOGLE_HOST_DOES_NOT_CREATE_GENERATION",
  ).toThrow();
  generation(home, "22222222222222222222222222222222");
  expect(labelsIn(await search()), "GOOGLE_LEGACY_CONNECT_RELOADS_LABELS").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Loom",
  });
  expect(await search(cursor!), "GOOGLE_LEGACY_CONNECT_REFUSES_OLD_CURSOR").toMatchObject({
    ok: false,
    error: { reason: "connection_changed" },
  });
});

test("a legacy generation still binds labels and cursors to the stored identity", async () => {
  const h = await connectedHarness();
  rmSync(join(h.home, GOOGLE_GENERATION_FILE));
  const first = await h.search();
  const cursor =
    first.ok && "kind" in first.result && first.result.kind === "search"
      ? first.result.next_cursor
      : null;
  expect(cursor).toMatch(/^gc_/);
  await h.token({ email: "penelope@example.com", subject: "ithaca-queen" });
  const turn = h.turn({
    policy: resolveGooglePolicy({
      enabled: true,
      account: "penelope@example.com",
      services: ["gmail"],
    }),
  });
  expect(
    labelsIn(await h.search(undefined, turn)),
    "GOOGLE_LEGACY_NEW_IDENTITY_LABELS",
  ).toContainEqual({ id: "Label_12", name: "Ithaca/Voyage" });
  expect(await h.search(cursor!, turn), "GOOGLE_LEGACY_NEW_IDENTITY_REFUSES_CURSOR").toMatchObject({
    ok: false,
    error: { reason: "connection_changed" },
  });
});

for (const change of ["generation", "identity", "disconnect"] as const)
  test(`observing a ${change} change permanently discards earlier page tokens`, async () => {
    const h = await connectedHarness();
    if (change === "generation") generation(h.home, "22222222222222222222222222222222");
    else if (change === "identity")
      await h.token({ email: "odysseus@example.com", subject: "ithaca-returned-owner" });
    else rmSync(join(h.home, GOOGLE_TOKEN_FILE));
    expect(await h.search(), "GOOGLE_CURSOR_PURGE_OBSERVES_CHANGE").toMatchObject({
      ok: change !== "disconnect",
    });
    // Restoring the original keys must not resurrect the discarded page token.
    // A disconnect is observed without changing the generation at all.
    if (change === "generation") generation(h.home, "11111111111111111111111111111111");
    else await h.token();
    const sent = h.fake.calls.length;
    expect(await h.search(h.cursor), "GOOGLE_PURGED_PAGE_TOKEN_CANNOT_REVIVE").toMatchObject({
      ok: false,
      error: { reason: "connection_changed" },
    });
    expect(h.fake.calls, "GOOGLE_PURGED_PAGE_TOKEN_NOT_SENT").toHaveLength(sent);
  });

for (const observed of [false, true])
  test(`a delayed page keeps its starting connection when reconnect is ${observed ? "observed" : "not yet observed"}`, async () => {
    const gate = Promise.withResolvers<void>();
    const page = ithacaMail().search_threads!;
    const h = await connectedHarness({
      search_threads: [page, { ...page, wait: gate.promise }, page, page],
    });
    const pending = h.search();
    try {
      await until(() => h.fake.callsOf("search_threads").length === 2, "the delayed page request");
      generation(h.home, "22222222222222222222222222222222");
      if (observed)
        expect(await h.search(), "GOOGLE_IN_FLIGHT_NEW_CONNECTION_READS").toMatchObject({
          ok: true,
        });
    } finally {
      gate.resolve();
    }
    const result = await pending;
    expect(result).toMatchObject({ ok: true, result: { kind: "search" } });
    const cursor =
      result.ok && "kind" in result.result && result.result.kind === "search"
        ? result.result.next_cursor
        : null;
    if (observed) expect(cursor, "GOOGLE_IN_FLIGHT_PURGE_NOT_UNDONE").toBeNull();
    else {
      expect(cursor).toMatch(/^gc_/);
      expect(await h.search(cursor!), "GOOGLE_IN_FLIGHT_CURSOR_USES_STARTING_KEYS").toMatchObject({
        ok: false,
        error: { reason: "connection_changed" },
      });
    }
  });

test("label names come from the label list, so a result names labels only where the policy admits reading it", async () => {
  // The draft carries the owner's label too, so its name could only come from the cached list.
  const draft = ithacaMail()[`get_draft ${DRAFT}`] as { data: Record<string, unknown> };
  const h = harness({
    scenario: {
      [`get_draft ${DRAFT}`]: { data: { ...draft.data, labelIds: ["DRAFT", "Label_12"] } },
    },
  });
  // Admitted first, so the account's list is cached when the denied reads run.
  const admitted = await h.call("brain_google_gmail_read", {
    target: "thread",
    id: HALL,
    view: "structured",
  });
  expect(labelsIn(admitted), "GOOGLE_NAMES_ADMITTED").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Household",
  });
  const admittedDraft = await h.call("brain_google_gmail_read", {
    target: "draft",
    id: DRAFT,
    view: "structured",
  });
  expect(labelsIn(admittedDraft), "GOOGLE_NAMES_ADMITTED_DRAFT").toContainEqual({
    id: "Label_12",
    name: "Ithaca/Household",
  });
  const listed = h.fake.callsOf("list_labels").length;
  expect(listed, "GOOGLE_NAMES_ADMITTED_READ_THE_LIST").toBe(1);
  const denied = h.turn({
    policy: resolveGooglePolicy({
      enabled: true,
      account: "odysseus@example.com",
      services: ["gmail"],
      operations: { "gmail.labels.list": "deny" },
    }),
  });
  const reads = [
    ["search", "brain_google_gmail_search", { query: "in:inbox" }],
    ["thread", "brain_google_gmail_read", { target: "thread", id: HALL }],
    ["message", "brain_google_gmail_read", { target: "message", id: HALL_REPLY }],
    ["draft", "brain_google_gmail_read", { target: "draft", id: DRAFT }],
  ] as const;
  for (const view of ["structured", "content"] as const) {
    for (const [name, tool, input] of reads) {
      const result = await h.call(tool, { ...input, view }, denied);
      expect(result, `GOOGLE_NAMES_DENIED_STILL_READS ${name} ${view}`).toMatchObject({ ok: true });
      const labels = labelsIn(result);
      expect(labels.length, `GOOGLE_NAMES_DENIED_KEEPS_LABELS ${name} ${view}`).toBeGreaterThan(0);
      expect(
        labels.filter((label) => label.name !== null),
        `GOOGLE_NAMES_DENIED_NAMES_NOTHING ${name} ${view}`,
      ).toEqual([]);
      expect(
        labels.map((label) => label.id),
        `GOOGLE_NAMES_DENIED_KEEPS_IDS ${name} ${view}`,
      ).toContain("Label_12");
    }
  }
  expect(h.fake.callsOf("list_labels").length, "GOOGLE_NAMES_DENIED_LIST_NEVER_READ").toBe(listed);
  expect(
    await h.call("brain_google_gmail_read", { target: "labels" }, denied),
    "GOOGLE_LABEL_LIST_DENIED",
  ).toMatchObject({ ok: false, error: { code: "policy_denied", reason: "operation_denied" } });
});

test("a search cursor is the host's, bound to its conversation and query, and maps to Google's token", async () => {
  const h = harness();
  const first = await h.call("brain_google_gmail_search", {
    query: "in:inbox",
    view: "structured",
  });
  const cursor =
    first.ok && "kind" in first.result && first.result.kind === "search"
      ? first.result.next_cursor
      : null;
  expect(cursor, "GOOGLE_HOST_CURSOR").toMatch(/^gc_[A-Za-z0-9_-]{16,64}$/);
  expect(JSON.stringify(first), "GOOGLE_PAGE_TOKEN_NEVER_RETURNED").not.toContain(
    "09876543210987654321",
  );
  const refused = [
    await h.call(
      "brain_google_gmail_search",
      { query: "in:inbox", cursor },
      h.turn({ session: "sess-aiaia" }),
    ),
    await h.call("brain_google_gmail_search", { query: "in:spam", cursor }),
    await h.call("brain_google_gmail_search", {
      query: "in:inbox",
      cursor: "gc_not-a-cursor-this-host-made",
    }),
  ];
  for (const result of refused)
    expect(result, "GOOGLE_CURSOR_REFUSED").toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "cursor" },
    });
  expect(
    await h.call("brain_google_gmail_search", { query: "in:inbox", cursor, view: "structured" }),
    "GOOGLE_CURSOR_ADMITTED",
  ).toMatchObject({ ok: true });
  const pages = h.fake
    .callsOf("search_threads")
    .map((entry) => entry.params.arguments?.pageToken ?? null);
  expect(pages, "GOOGLE_CURSOR_SENDS_THE_TOKEN").toEqual([null, "09876543210987654321"]);
});

test("the four write tools are listed and answer transport_incompatible, sending nothing", async () => {
  const h = harness();
  const calls: [string, unknown][] = [
    ["brain_google_gmail_modify", { message_ids: [HALL_REPLY], remove_label_ids: ["INBOX"] }],
    ["brain_google_gmail_trash", { thread_ids: [SWINE] }],
    ["brain_google_gmail_draft", { action: "update", draft_id: DRAFT, body: "The loom is ready." }],
    ["brain_google_gmail_send", { draft_id: DRAFT }],
  ];
  for (const [tool, input] of calls) {
    const result = await h.call(tool, input);
    expect(result, `GOOGLE_WRITE_UNAVAILABLE ${tool}`).toMatchObject({
      ok: false,
      tool,
      error: { code: "transport_incompatible", reason: "writes_unavailable" },
    });
    expect(valid(result)).toBe(true);
  }
  expect(h.mcpCalls(), "GOOGLE_WRITES_SEND_NOTHING").toEqual([]);
});

test("the display body reads a message for the owner under the current policy, hidden threads included", async () => {
  const h = harness();
  const body = await h.host.messageBody("odysseus", POLICY(), HALL_REPLY);
  expect(body, "GOOGLE_DETAIL_BODY").toMatchObject({
    ok: true,
    body: { message_id: HALL_REPLY, body_truncated: false },
  });
  expect(
    await h.host.messageBody("odysseus", POLICY(["Label_12"]), HALL_REPLY),
    "GOOGLE_DETAIL_HIDDEN",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(h.taints, "GOOGLE_DETAIL_NEVER_TAINTS").toEqual([]);
  const stranger = harness({ principal: "not_owner" });
  expect(
    await stranger.host.messageBody("circe", POLICY(), HALL_REPLY),
    "GOOGLE_DETAIL_OWNER_ONLY",
  ).toMatchObject({ ok: false, error: { code: "policy_denied", reason: "not_owner" } });
  expect(stranger.mcpCalls()).toEqual([]);
});

test("the owner is the owner account the auth mode names: an owner login, or the ambient principal outside proxy mode", () => {
  const at = 1_800_000_000_000;
  const principal = (kind: Principal["kind"], extra: Partial<Principal> = {}): Principal => ({
    id: `ithaca-${kind}`,
    kind,
    authMethod: kind === "owner" ? "password" : kind === "agent" ? "delegated" : "ambient",
    label: "Ithaca",
    credentialId: null,
    createdBy: null,
    createdAt: at - 1000,
    expiresAt: at + 60_000,
    lastSeenAt: null,
    revokedAt: null,
    ...extra,
  });
  const rows: [
    string,
    Principal | null,
    "password" | "tailscale" | "proxy" | "none",
    GooglePrincipalKind,
  ][] = [
    ["owner login", principal("owner"), "password", "owner"],
    ["ambient, no auth", principal("ambient"), "none", "owner"],
    ["ambient, tailnet", principal("ambient"), "tailscale", "owner"],
    ["ambient, a proxy's upstream user", principal("ambient"), "proxy", "not_owner"],
    ["delegated agent", principal("agent"), "password", "not_owner"],
    ["system", principal("system"), "password", "not_owner"],
    ["revoked owner", principal("owner", { revokedAt: at - 1 }), "password", "none"],
    ["expired owner", principal("owner", { expiresAt: at - 1 }), "password", "none"],
    ["missing", null, "password", "none"],
  ];
  for (const [label, value, mode, expected] of rows)
    expect(googlePrincipalKind(value, mode, at), `GOOGLE_PRINCIPAL ${label}`).toBe(expected);
});

test("a target whose thread went away between the two reads reads as a miss", async () => {
  const h = harness({ scenario: { [`get_thread ${HALL}`]: { result: { isError: true } } } });
  const miss = await h.call(
    "brain_google_gmail_read",
    { target: "thread", id: MISSING },
    h.turn({ policy: POLICY(["Label_99"]) }),
  );
  for (const target of ["message", "draft"] as const) {
    const result = await h.call(
      "brain_google_gmail_read",
      { target, id: target === "message" ? HALL_REPLY : DRAFT },
      h.turn({ policy: POLICY(["Label_99"]) }),
    );
    expect(result, `GOOGLE_AUXILIARY_MISS_READS_AS_A_MISS ${target}`).toEqual(miss);
  }
});

test("read calls record their operation, view and outcome; disabled writes record nothing", async () => {
  const h = harness();
  await h.call("brain_google_gmail_search", { query: "in:inbox", view: "structured" });
  await h.call("brain_google_gmail_read", { target: "thread", id: HALL });
  const auditsBeforeWrite = h.audits.length;
  await h.call("brain_google_gmail_send", { draft_id: DRAFT });
  expect(h.audits.length, "GOOGLE_DISABLED_WRITE_NO_AUDIT").toBe(auditsBeforeWrite);
  await h.call("brain_google_gmail_read", { target: "thread", id: "Penelope" });
  const stranger = harness({ principal: "not_owner" });
  await stranger.call("brain_google_gmail_search", { query: "in:inbox" });
  await stranger.host.messageBody("circe", POLICY(), HALL_REPLY, "sess-ithaca");
  // Each call's line carries that call's own id (#5573): five calls with a line (a disabled write has none), five ids.
  const all = [...h.audits, ...stranger.audits];
  expect(new Set(all.map((event) => event.callId)).size, "GOOGLE_AUDIT_ONE_ID_PER_CALL").toBe(5);
  const lines = all.map(({ scope, callId: _callId, ...event }) => ({ ...event, scope }));
  expect(lines, "GOOGLE_AUDIT_EVERY_CALL").toEqual([
    {
      tool: "brain_google_gmail_search",
      operation: "gmail.search",
      view: "structured",
      outcome: "returned",
      code: null,
      reason: null,
      scope: { turnId: "turn-ithaca", sessionId: "sess-ithaca", actor: "interactive" },
    },
    {
      tool: "brain_google_gmail_read",
      operation: "gmail.thread.get",
      view: "content",
      outcome: "returned",
      code: null,
      reason: null,
      scope: { turnId: "turn-ithaca", sessionId: "sess-ithaca", actor: "interactive" },
    },
    {
      tool: "brain_google_gmail_read",
      operation: null,
      view: null,
      outcome: "refused",
      code: "invalid_input",
      reason: "schema",
      scope: { turnId: "turn-ithaca", sessionId: "sess-ithaca", actor: "interactive" },
    },
    {
      tool: "brain_google_gmail_search",
      operation: "gmail.search",
      view: null,
      outcome: "refused",
      code: "policy_denied",
      reason: "not_owner",
      scope: { turnId: "turn-ithaca", sessionId: "sess-ithaca", actor: "interactive" },
    },
    {
      tool: "gmail_message_body",
      operation: "gmail.message.get",
      view: null,
      outcome: "refused",
      code: "policy_denied",
      reason: "not_owner",
      scope: { turnId: null, sessionId: "sess-ithaca", actor: "user" },
    },
  ]);
  for (const word of HALL_TEXT)
    expect(JSON.stringify(lines), `GOOGLE_AUDIT_HOLDS_NO_CONTENT ${word}`).not.toContain(word);
});

test("a transport-incompatible read refusal still records its audit", async () => {
  const h = harness({
    scenario: { [`get_thread ${HALL}`]: { data: { id: HALL, messages: "Ithaca" } } },
  });
  expect(
    await h.call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
    "GOOGLE_TRANSPORT_REFUSAL_RESULT",
  ).toMatchObject({
    ok: false,
    error: { code: "transport_incompatible", reason: "unexpected_shape" },
  });
  expect(h.audits, "GOOGLE_TRANSPORT_REFUSAL_AUDITED").toEqual([
    // Every line carries its call's own opaque id (#5573).
    {
      callId: expect.any(String),
      tool: "brain_google_gmail_read",
      operation: "gmail.thread.get",
      view: null,
      outcome: "refused",
      code: "transport_incompatible",
      reason: "unexpected_shape",
      scope: { turnId: "turn-ithaca", sessionId: "sess-ithaca", actor: "interactive" },
    },
  ]);
});

test("an audit that fails and a log that throws change no answer", async () => {
  const fake = createIthacaMcp();
  cleanups.push(() => {
    void fake.stop();
  });
  const host = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    fetch: fake.fetch,
    credential: {
      status: async () => ({
        state: "available",
        reason: null,
        detail: null,
        home: { path: "/ithaca/google", check: "ok" },
        token: { present: true, opens: true },
        account: { email: "odysseus@example.com", subject: null },
        scopes: [],
        writeScope: false,
        connectedAt: "2026-07-12T09:00:00Z",
        revoked: false,
      }),
      accessToken: async () => "loom",
      onInvalidToken: async () => true,
    },
    principal: () => "owner",
    // A rejection that cannot even be shown as text.
    untrusted: async () => {},
    audit: async () => {
      throw Object.create(null);
    },
    report: () => {
      throw new Error("the log is gone");
    },
  });
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => "sess-ithaca",
    posture: "interactive",
    policy: () => POLICY(),
    routing: async () => null,
    tainted: () => false,
  };
  expect(
    await host.call(turn, {
      tool: "brain_google_gmail_search",
      input: { query: "in:inbox", view: "structured" },
    } as GoogleToolCall),
    "GOOGLE_AUDIT_FAILURE_KEEPS_ANSWER",
  ).toMatchObject({ ok: true, result: { kind: "search" } });
  const broken = {
    ...turn,
    policy: () => {
      throw new Error("policy store gone");
    },
    routing: async () => {
      throw new Error("exposures gone");
    },
  };
  expect(
    await host.call(broken, {
      tool: "brain_google_gmail_read",
      input: { target: "labels" },
    } as GoogleToolCall),
    "GOOGLE_BROKEN_TURN_STILL_ANSWERS",
  ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "policy_invalid" } });
  expect(
    await host.messageBody("odysseus", POLICY(), HALL_REPLY, "sess-ithaca"),
    "GOOGLE_AUDIT_FAILURE_KEEPS_BODY",
  ).toMatchObject({ ok: true });
  // An input whose reading throws still gets an answer, never a rejection.
  const hostile = {
    get query(): string {
      throw Object.create(null);
    },
  };
  expect(
    await host
      .call(turn, {
        tool: "brain_google_gmail_search",
        input: hostile,
      } as unknown as GoogleToolCall)
      .then(
        (answer) => answer,
        () => "rejected",
      ),
    "GOOGLE_HOSTILE_INPUT_ANSWERS",
  ).toMatchObject({
    ok: false,
    tool: "brain_google_gmail_search",
    error: { code: "upstream_error" },
  });
  // A turn whose identity cannot be read keeps the answer the call already has.
  const faceless = {
    ...turn,
    get turnId(): string {
      throw Object.create(null);
    },
  } as GoogleToolsTurn;
  expect(
    await host
      .call(faceless, {
        tool: "brain_google_gmail_read",
        input: { target: "labels" },
      } as GoogleToolCall)
      .then(
        (answer) => answer,
        () => "rejected",
      ),
    "GOOGLE_FACELESS_TURN_ANSWERS",
  ).toMatchObject({ ok: true, result: { kind: "labels" } });
});

for (const posture of ["interactive", "voice"] as const)
  test(`a ${posture} read requiring Google approval ends locally without exposing the request`, async () => {
    const h = harness({
      scenario: { get_thread: { result: prompt() }, [`get_thread ${HALL}`]: { result: prompt() } },
    });
    const result = await h.call(
      "brain_google_gmail_read",
      { target: "thread", id: HALL },
      h.turn({ posture, policy: POLICY() }),
    );
    expect(result).toEqual({
      ok: false,
      tool: "brain_google_gmail_read",
      error: {
        code: "approval_denied",
        reason: "approval",
        message: "Google approval was denied.",
      },
    });
    expect(h.fake.callsOf("get_thread")).toHaveLength(1);
    expect(h.fake.requests.every((request) => request.params.inputResponses === undefined)).toBe(
      true,
    );
    expect(JSON.stringify(result)).not.toContain("Penelope waits");
    expect(h.taints).toEqual([]);
  });

test("while a label is hidden, a denied approval reads as a miss: a thread read, and a message or draft's label pre-read", async () => {
  // Google may ask only about a target that exists, so a denied approval is the target's own failure (plan §5).
  for (const [target, id] of [
    ["thread", HALL],
    ["message", HALL_REPLY],
    ["draft", DRAFT],
  ] as const) {
    const h = harness({ scenario: { [`get_thread ${HALL}`]: { result: prompt() } } });
    const result = await h.call(
      "brain_google_gmail_read",
      { target, id },
      h.turn({ policy: POLICY(["Label_99"]) }),
    );
    expect(result, `GOOGLE_HIDDEN_APPROVAL_IS_A_MISS ${target}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_read",
      error: {
        code: "not_found",
        reason: null,
        message: "No such Gmail thread, message or draft was found.",
      },
    });
    expect(h.fake.callsOf("get_thread")).toHaveLength(1);
    expect(h.fake.requests.every((request) => request.params.inputResponses === undefined)).toBe(
      true,
    );
    expect(JSON.stringify(result)).not.toContain(HALL_TEXT[0]);
    expect(h.taints).toEqual([]);
  }
});

test("an aborted turn sends no MCP request", async () => {
  const h = harness();
  const result = await h.call(
    "brain_google_gmail_read",
    { target: "labels" },
    { ...h.turn(), signal: AbortSignal.abort() },
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: "upstream_error", reason: "cancelled" },
  });
  expect(h.fake.requests).toEqual([]);
});

test("while a label is hidden, an incomplete thread is a miss and an incomplete search hit is dropped, and a filtered page carries no estimate", async () => {
  const mail = ithacaMail() as Record<string, { data: { messages: unknown[] } }>;
  const first = mail[`get_thread ${HALL}`]!.data.messages[0];
  const partial = { id: HALL, messages: [first], messageCount: 2 };
  const yard = mail[`get_thread ${SWINE}`]!.data;
  const scenario = {
    [`get_thread ${HALL}`]: { data: partial },
    search_threads: { data: { threads: [partial, yard], resultCountEstimate: "7" } },
  };
  const h = harness({ scenario });
  const hidden = h.turn({ policy: POLICY(["Label_99"]) });
  for (const [target, id] of [
    ["thread", HALL],
    ["message", HALL_REPLY],
  ] as const) {
    expect(
      await h.call("brain_google_gmail_read", { target, id }, hidden),
      `GOOGLE_INCOMPLETE_THREAD_IS_A_MISS ${target}`,
    ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  }
  const search = await h.call(
    "brain_google_gmail_search",
    { query: "in:inbox", view: "structured" },
    hidden,
  );
  expect(
    search.ok &&
      "kind" in search.result &&
      search.result.kind === "search" &&
      search.result.threads.map((hit) => hit.thread_id),
    "GOOGLE_INCOMPLETE_HIT_DROPPED",
  ).toEqual([SWINE]);
  expect(
    search.ok &&
      "kind" in search.result &&
      search.result.kind === "search" &&
      search.result.result_size_estimate,
    "GOOGLE_FILTERED_PAGE_NO_ESTIMATE",
  ).toBeNull();
  expect(h.taints).toEqual([]);
  // With nothing hidden the same page keeps both hits and Google's estimate.
  const open = await h.call(
    "brain_google_gmail_search",
    { query: "in:inbox", view: "structured" },
    h.turn({ policy: POLICY() }),
  );
  expect(
    open.ok &&
      "kind" in open.result &&
      open.result.kind === "search" && [
        open.result.threads.map((hit) => hit.thread_id),
        open.result.result_size_estimate,
      ],
    "GOOGLE_UNFILTERED_PAGE_KEEPS_ESTIMATE",
  ).toEqual([[HALL, SWINE], 7]);
  // A page that lost nothing still carries no estimate while anything is hidden: the count may include hidden threads on other pages.
  const clean = harness({
    scenario: {
      search_threads: {
        data: { threads: [yard], resultCountEstimate: "7", nextPageToken: "09876543210987654321" },
      },
    },
  });
  const page = await clean.call(
    "brain_google_gmail_search",
    { query: "in:inbox", view: "structured" },
    clean.turn({ policy: POLICY(["Label_99"]) }),
  );
  expect(
    page.ok &&
      "kind" in page.result &&
      page.result.kind === "search" && [
        page.result.threads.map((hit) => hit.thread_id),
        page.result.result_size_estimate,
      ],
    "GOOGLE_HIDDEN_PAGE_NO_ESTIMATE",
  ).toEqual([[SWINE], null]);
});

test("a hidden-label thread without every message's labels is not returned", async () => {
  const h = harness({
    scenario: { [`get_thread ${HALL}`]: { data: { id: HALL, messages: [{ id: HALL_REPLY }] } } },
  });
  const result = await h.call(
    "brain_google_gmail_read",
    { target: "thread", id: HALL },
    h.turn({ policy: POLICY(["Label_99"]) }),
  );
  expect(result).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(h.taints).toEqual([]);
});
