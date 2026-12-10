/**
 * The training gate (#5127; ruling 7, Nov 30 Q7: warn and confirm per
 * combination), through the real Gmail tools host, the real confirmation store
 * on the session database and the loopback MCP fixture. Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { serverMessageSchema } from "@schlessera/brain-ui-sdk/schemas";
import {
  GOOGLE_TRAINING_WARNING_SCHEMA,
  googleTrainingRecipientKey,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import {
  createGoogleToolsHost,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import {
  createGoogleTrainingConfirmations,
  type GoogleTrainingConfirmInput,
} from "../src/google/training-confirmations.js";
import * as trainingModule from "../src/google/training.js";
import { createGoogleTrainingGate, googleVoiceConfirmed } from "../src/google/training.js";
import { createGoogleTrainingConfirmationRoutes } from "../src/routes/google-training-confirmations.js";
import { governanceEventRow } from "../src/governance/events.js";
import { approvalRequestFrame } from "../src/ws/frames.js";
import { HALL, HALL_TEXT, MISSING, createIthacaMcp } from "./fixtures/google-host-fixture.js";
import { until } from "../../../tests/helpers/until";

const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
});

// The domain's case differs from the credential's: the account is stored as the mailbox parser normalizes it.
const POLICY = resolveGooglePolicy({
  enabled: true,
  account: "odysseus@Example.COM",
  services: ["gmail"],
});
const AT = Date.parse("2026-07-12T09:00:00Z");
const BRAIN = "/ithaca/brain";
const CLAUDE: GoogleTrainingModelRecipient = {
  kind: "model",
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription",
  vendor: "anthropic",
};
const AVAILABLE = {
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
} as GoogleAvailabilityStatus;

const PROCEED: PermissionDecision = { behavior: "allow", updatedInput: { choice: "PROCEED" } };
const DONT_SEND: PermissionDecision = {
  behavior: "deny",
  message: "Keep the loom's mail at home",
  userDenied: true,
};

function harness() {
  const db = createUiDb(":memory:");
  dispose.push(() => db.close());
  const store = createGoogleTrainingConfirmations(db);
  const fake = createIthacaMcp();
  dispose.push(() => fake.stop());
  const state = {
    owner: true,
    current: true,
    now: AT,
    email: "odysseus@example.com",
    /** The turn's recipient and its generation (#5550), and the principals connected to see a card. */
    recipient: CLAUDE as GoogleTrainingModelRecipient | null,
    generation: 1,
    connected: ["odysseus"] as string[],
    /** Runs once a call's training admission returned, before the host goes on (#5550). */
    afterAdmit: undefined as (() => void) | undefined,
    /** Runs when Google receives a request (#5550). */
    onGoogle: undefined as (() => void) | undefined,
    /** Runs while the transport loads a request's token, and while a call's audit line is written (#5573). */
    onToken: undefined as (() => void) | undefined,
    onAudit: undefined as (() => void) | undefined,
    /** Runs right after each of an admitted call's rechecks has answered (#5573 review F4). */
    onRecheck: undefined as ((stage: "dispatch" | "release") => void) | undefined,
  };
  const reports: string[] = [];
  // Eurylochus is a principal of the brain who is not its owner.
  const kind = (id: string) =>
    !state.owner
      ? ("none" as const)
      : id === "eurylochus"
        ? ("not_owner" as const)
        : ("owner" as const);
  const gate = createGoogleTrainingGate({
    store,
    brainId: BRAIN,
    principal: kind,
    now: () => state.now,
    report: (m) => {
      reports.push(m);
    },
  });
  // The gate's check before inference (#5547), passed through only where the gate has one.
  const training: typeof gate = {
    ...(("retained" in gate
      ? { retained: (...args: Parameters<typeof gate.retained>) => gate.retained(...args) }
      : {}) as Pick<typeof gate, "retained">),
    ...(("holds" in gate
      ? { holds: (...args: Parameters<typeof gate.holds>) => gate.holds(...args) }
      : {}) as Pick<typeof gate, "holds">),
    admit: async (...args) => {
      const admission = await gate.admit(...args);
      state.afterAdmit?.();
      if (!admission.ok) return admission;
      return {
        ok: true,
        recheck: (stage) => {
          const answer = admission.recheck(stage);
          state.onRecheck?.(stage);
          return answer;
        },
      };
    },
  };
  const google: typeof fake.fetch = (...args) => {
    state.onGoogle?.();
    return fake.fetch(...args);
  };
  /** Each call's audit line, in order (#5573). */
  const audits: GoogleCallAudit[] = [];
  const tools = createGoogleToolsHost({
    training,
    credential: {
      status: async () => ({
        ...structuredClone(AVAILABLE),
        account: { email: state.email, subject: "ithaca-account" },
      }),
      accessToken: async () => {
        state.onToken?.();
        return "loom";
      },
      onInvalidToken: async () => false,
    },
    fetch: google,
    principal: () => (state.owner ? "owner" : "none"),
    now: () => state.now,
    untrusted: async () => {},
    audit: async (_scope, event) => {
      audits.push(event);
      await Promise.resolve();
      state.onAudit?.();
    },
  });
  const cards: PermissionRequest[] = [];
  /** Each card's host-only withdrawal controller (#5550), kept apart: it is never part of what a client sees. */
  const withdrawals: PermissionRequest["withdrawal"][] = [];
  /** Google calls the fake received while each card waited: the warning must come before any. */
  const callsAtCard: number[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  let decide: (card: PermissionRequest) => Promise<PermissionDecision> = async () => PROCEED;
  const turn = (overrides: Partial<GoogleToolsTurn> = {}): GoogleToolsTurn => ({
    turnId: "turn-ithaca",
    sessionId: () => "session-ithaca",
    principalId: "odysseus",
    posture: "interactive",
    policy: () => POLICY,
    policyHash: () => "ithaca-policy",
    routing: async () => null,
    tainted: () => false,
    isCurrent: () => state.current,
    trainingRecipient: () => state.recipient,
    trainingGeneration: () => state.generation,
    connectedPrincipals: () => state.connected,
    watch: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    requestPermission: async (card) => {
      const { withdrawal, ...shown } = card;
      cards.push(structuredClone(shown));
      withdrawals.push(withdrawal);
      callsAtCard.push(fake.calls.length);
      return decide(card);
    },
    ...overrides,
  });
  const read = (overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: HALL, view: "structured" },
    });
  const rows = () =>
    db
      .query(
        "SELECT brain_id, recipient_key, account, principal_id, confirmed_at FROM google_training_confirmations ORDER BY rowid",
      )
      .all();
  /** The relay reports a second, different origin: the turn's recipient is lost for good, in a new generation. */
  const conflict = () => {
    state.recipient = null;
    state.generation++;
    changed();
  };
  /** The owner's last client leaves. */
  const disconnect = () => {
    state.connected = [];
    changed();
  };
  /** A read whose result carries the mail's own text, so a withheld one can be told apart (#5573). */
  const readContent = (overrides: Partial<GoogleToolsTurn> = {}) =>
    tools.call(turn(overrides), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: HALL, view: "content" },
    });
  return {
    db,
    store,
    fake,
    state,
    reports,
    cards,
    withdrawals,
    callsAtCard,
    turn,
    read,
    readContent,
    rows,
    tools,
    conflict,
    disconnect,
    listeners,
    audits,
    gate: training,
    decide: (next: typeof decide) => {
      decide = next;
    },
  };
}

/** A call that is still waiting after this long was parked, not answered. */
const parked = <T>(call: Promise<T>) =>
  Promise.race([call, Bun.sleep(2_000).then(() => "parked" as const)]);

test("a read with no confirmation shows the warning before anything reaches Google; Proceed records it and the read runs", async () => {
  const h = harness();
  const result = await h.read();
  expect(h.cards, "TRAINING_WARNING_RAISED").toHaveLength(1);
  const card = h.cards[0]!;
  expect(card, "TRAINING_WARNING_IS_A_GOOGLE_CARD").toMatchObject({
    kind: "google",
    toolName: "brain_google_gmail_read",
    input: { request: "training", recipient: CLAUDE, account: "odysseus@example.com" },
  });
  expect(card.toolUseId).toStartWith("google-training-");
  expect(GOOGLE_TRAINING_WARNING_SCHEMA.parse(card.input)).toEqual(card.input as never);
  expect(h.callsAtCard, "TRAINING_WARNING_BEFORE_GOOGLE").toEqual([0]);
  expect(result, "TRAINING_PROCEED_RUNS").toMatchObject({
    ok: true,
    tool: "brain_google_gmail_read",
  });
  expect(h.rows(), "TRAINING_PROCEED_RECORDED").toEqual([
    {
      brain_id: BRAIN,
      recipient_key: googleTrainingRecipientKey(CLAUDE),
      account: "odysseus@example.com",
      principal_id: "odysseus",
      confirmed_at: AT,
    },
  ]);
  // The wire carries it as any other Google card: the client validates it on receipt.
  expect(
    serverMessageSchema.safeParse(approvalRequestFrame(card, true)).success,
    "TRAINING_WARNING_WIRE_VALID",
  ).toBe(true);
});

test("a second read of the same combination runs with no warning; another provider or another account warns again", async () => {
  const h = harness();
  await h.read();
  h.cards.length = 0;
  expect(await h.read(), "the same combination runs").toMatchObject({ ok: true });
  expect(h.cards, "TRAINING_SAME_COMBINATION_NO_WARNING").toEqual([]);
  const others: GoogleTrainingModelRecipient[] = [
    { ...CLAUDE, billing: "api" },
    { ...CLAUDE, origin: "https://gateway.ithaca.example" },
    { ...CLAUDE, backend: "pi" },
  ];
  for (const other of others) {
    h.cards.length = 0;
    expect(await h.read({ trainingRecipient: () => other })).toMatchObject({ ok: true });
    expect(
      h.cards.map((card) => (card.input as { recipient: unknown }).recipient),
      `TRAINING_OTHER_RECIPIENT_WARNS ${JSON.stringify(other)}`,
    ).toEqual([other]);
  }
  // The vendor name is display only: it never makes a second identity.
  h.cards.length = 0;
  expect(await h.read({ trainingRecipient: () => ({ ...CLAUDE, vendor: null }) })).toMatchObject({
    ok: true,
  });
  expect(h.cards, "TRAINING_VENDOR_NOT_IDENTITY").toEqual([]);
  // Another Google account is another combination.
  h.cards.length = 0;
  h.state.email = "penelope@example.com";
  const penelope = resolveGooglePolicy({
    enabled: true,
    account: "penelope@example.com",
    services: ["gmail"],
  });
  expect(await h.read({ policy: () => penelope })).toMatchObject({ ok: true });
  expect(
    h.cards.map((card) => (card.input as { account: unknown }).account),
    "TRAINING_OTHER_ACCOUNT_WARNS",
  ).toEqual(["penelope@example.com"]);
});

test("Don't send sends nothing to Google or the model and records nothing", async () => {
  const h = harness();
  h.decide(async () => DONT_SEND);
  const result = await h.read();
  expect(result, "TRAINING_DECLINED_REFUSES").toMatchObject({
    ok: false,
    error: { code: "approval_declined", reason: "training_declined" },
  });
  expect(h.fake.calls, "TRAINING_DECLINED_SENDS_GOOGLE_NOTHING").toEqual([]);
  expect(h.rows(), "TRAINING_DECLINED_RECORDS_NOTHING").toEqual([]);
  expect(JSON.stringify(result)).not.toContain("Suitors");
});

for (const [name, decision] of [
  ["closed unanswered", { behavior: "deny", message: "The turn ended." }],
  ["answered with Google's value", { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }],
  [
    "answered for the session",
    { behavior: "allow", updatedInput: { choice: "PROCEED" }, forSession: true },
  ],
  ["answered always", { behavior: "allow", updatedInput: { choice: "PROCEED" }, always: true }],
] as [string, PermissionDecision][])
  test(`a warning ${name} sends nothing and records nothing`, async () => {
    const h = harness();
    h.decide(async () => decision);
    expect(await h.read(), "TRAINING_INVALID_ANSWER_REFUSES").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_unconfirmed" },
    });
    expect(h.fake.calls).toEqual([]);
    expect(h.rows(), "TRAINING_INVALID_ANSWER_RECORDS_NOTHING").toEqual([]);
  });

test("authority lost while the warning waits records nothing and sends nothing", async () => {
  const h = harness();
  h.decide(async () => {
    h.state.current = false;
    return PROCEED;
  });
  expect(await h.read(), "TRAINING_STALE_AUTHORITY").toMatchObject({
    ok: false,
    error: { reason: "training_unconfirmed" },
  });
  expect(h.rows(), "TRAINING_STALE_RECORDS_NOTHING").toEqual([]);
  expect(h.fake.calls).toEqual([]);
});

test("voice and a turn without a screen never warn and never grant: the call refuses with how to confirm", async () => {
  const h = harness();
  for (const overrides of [
    { posture: "voice" as const },
    { requestPermission: undefined },
    { isCurrent: () => false },
  ]) {
    const result = await h.read(overrides);
    expect(result, `TRAINING_UNATTENDED_REFUSES ${Object.keys(overrides)[0]}`).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_unconfirmed" },
    });
    expect(!result.ok && result.error.message).toContain("Ask for this in a typed conversation");
  }
  expect(h.cards, "TRAINING_VOICE_NO_CARD").toEqual([]);
  expect(h.fake.calls, "TRAINING_VOICE_SENDS_NOTHING").toEqual([]);
  expect(h.rows()).toEqual([]);
  // Once a confirmation exists, a voice turn uses it as any other.
  await h.read();
  h.cards.length = 0;
  expect(await h.read({ posture: "voice" }), "TRAINING_VOICE_USES_CONFIRMATION").toMatchObject({
    ok: true,
  });
  expect(h.cards).toEqual([]);
});

// #5550: the warning is raised only while an owner's client is connected to see it. A card that could only
// wait for a reconnect is not parked: the call refuses, says how to confirm, and the next call asks again.
test("a turn no owner can see now refuses instead of parking a training card, and a later call asks", async () => {
  const h = harness();
  for (const [name, connectedPrincipals] of [
    ["absent", undefined],
    ["none", () => []],
    ["not the owner", () => ["eurylochus"]],
    [
      "unreadable",
      () => {
        throw new Error("The hall's doors are barred.");
      },
    ],
  ] as [string, GoogleToolsTurn["connectedPrincipals"]][]) {
    const result = await h.read({ connectedPrincipals });
    expect(result, `TRAINING_NO_OWNER_SURFACE_REFUSES ${name}`).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_unconfirmed" },
    });
    expect(!result.ok && result.error.message).toContain("Ask for this in a typed conversation");
  }
  expect(h.cards, "TRAINING_NO_OWNER_SURFACE_NO_CARD").toEqual([]);
  expect(h.fake.calls, "TRAINING_NO_OWNER_SURFACE_SENDS_NOTHING").toEqual([]);
  expect(h.rows()).toEqual([]);
  // Another owner login on another device is a surface the owner can answer on.
  expect(
    await h.read({ connectedPrincipals: () => ["eurylochus", "odysseus-tablet"] }),
    "TRAINING_ASKS_WHEN_OWNER_CONNECTED",
  ).toMatchObject({ ok: true });
  expect(h.cards, "TRAINING_OWNER_SURFACE_WARNS").toHaveLength(1);
});

test("a credential that is unavailable or another account's refuses before any warning", async () => {
  const h = harness();
  h.state.email = "eurymachus@example.com";
  expect(await h.read(), "TRAINING_AFTER_CREDENTIAL").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "account_mismatch" },
  });
  expect(h.cards).toEqual([]);
  expect(h.rows()).toEqual([]);
});

test("a turn that cannot name its model provider sends nothing", async () => {
  const h = harness();
  for (const trainingRecipient of [
    undefined,
    () => null,
    () => {
      throw new Error("unreadable");
    },
    () => ({ ...CLAUDE, origin: "https://api.anthropic.com/v1" }),
    () => ({ ...CLAUDE, backend: "Claude Code" }),
  ]) {
    expect(await h.read({ trainingRecipient }), "TRAINING_RECIPIENT_UNKNOWN").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_recipient_unknown" },
    });
  }
  expect(h.cards).toEqual([]);
  expect(h.fake.calls).toEqual([]);
});

test("a store that cannot be read or written sends nothing, says so in the log, and recovers by itself", async () => {
  const h = harness();
  const find = h.store.find,
    confirm = h.store.confirm;
  h.store.find = () => {
    throw Object.assign(new Error("Disk full at Penelope's loom"), { name: "SQLiteError" });
  };
  expect(await h.read(), "TRAINING_STORE_UNREADABLE").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "training_record_unavailable" },
  });
  expect(h.cards).toEqual([]);
  h.store.find = find;
  h.store.confirm = async () => {
    throw Object.assign(new Error("Disk full at Penelope's loom"), { name: "SQLiteError" });
  };
  expect(await h.read(), "TRAINING_RECORD_FAILED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "training_record_unavailable" },
  });
  expect(h.fake.calls, "TRAINING_UNRECORDED_SENDS_NOTHING").toEqual([]);
  expect(h.reports.join("\n"), "the cause is reported without the error's text").not.toContain(
    "Penelope",
  );
  expect(h.reports, "TRAINING_FAILURE_REPORTED").toHaveLength(2);
  expect(h.reports.join("\n")).toContain("SQLiteError");
  // A write whose reply says it committed proves nothing until the row reads back.
  h.store.confirm = async () => {};
  expect(await h.read(), "TRAINING_RECORD_READ_BACK").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "training_record_unavailable" },
  });
  expect(h.fake.calls).toEqual([]);
  h.store.confirm = confirm;
  expect(await h.read(), "the next call asks again and runs").toMatchObject({ ok: true });
});

test("calls of one combination share one warning", async () => {
  const h = harness();
  let release!: () => void;
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.decide(async () => {
    await answered;
    return PROCEED;
  });
  const pending = [h.read(), h.read(), h.read()];
  while (h.cards.length === 0) await Bun.sleep(1);
  await Bun.sleep(10);
  expect(h.cards, "TRAINING_ONE_WARNING_FOR_SIBLINGS").toHaveLength(1);
  release();
  expect((await Promise.all(pending)).map((r) => r.ok)).toEqual([true, true, true]);
  expect(h.cards).toHaveLength(1);
});

test("the owner lists confirmations and withdraws one, which applies to the next call", async () => {
  const h = harness();
  await h.read();
  const app = new Hono<AppEnv>();
  let principal: { id: string } | null = { id: "odysseus" };
  const owners = new Set(["odysseus"]);
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleTrainingConfirmationRoutes({
      brainId: BRAIN,
      store: h.store,
      authorized: (id) => owners.has(id),
    }),
  );
  const list = await app.request("/api/google/training-confirmations");
  expect(list.status).toBe(200);
  expect(list.headers.get("Cache-Control")).toBe("private, no-store");
  const { confirmations } = (await list.json()) as {
    confirmations: { id: string; recipient: unknown; account: string; confirmedAt: number }[];
  };
  expect(confirmations, "TRAINING_LISTED").toEqual([
    { id: expect.any(String), recipient: CLAUDE, account: "odysseus@example.com", confirmedAt: AT },
  ]);
  const post = (body: unknown) =>
    app.request("/api/google/training-confirmations/withdraw", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await post({ id: 7 })).status, "malformed input is refused").toBe(400);
  expect((await post({ id: confirmations[0]!.id, extra: true })).status).toBe(400);
  principal = { id: "eurymachus" };
  expect(
    (await app.request("/api/google/training-confirmations")).status,
    "TRAINING_ROUTES_OWNER_ONLY",
  ).toBe(403);
  expect((await post({ id: confirmations[0]!.id })).status).toBe(403);
  principal = null;
  expect((await app.request("/api/google/training-confirmations")).status).toBe(401);
  principal = { id: "odysseus" };
  expect(await (await post({ id: confirmations[0]!.id })).json(), "TRAINING_WITHDRAWN").toEqual({
    withdrawn: true,
  });
  expect(
    await (await post({ id: confirmations[0]!.id })).json(),
    "a second withdrawal finds nothing",
  ).toEqual({ withdrawn: false });
  h.cards.length = 0;
  h.decide(async () => DONT_SEND);
  expect(await h.read(), "TRAINING_WITHDRAWAL_APPLIES_TO_NEXT_CALL").toMatchObject({
    ok: false,
    error: { reason: "training_declined" },
  });
  expect(h.cards).toHaveLength(1);
  expect(await (await app.request("/api/google/training-confirmations")).json()).toEqual({
    confirmations: [],
  });
});

test("a stored row whose key does not match its recipient covers nothing, and an accepted warning replaces it", async () => {
  const h = harness();
  await h.read();
  h.db
    .query("UPDATE google_training_confirmations SET recipient_json=?")
    .run(JSON.stringify({ ...CLAUDE, billing: "api" }));
  expect(h.store.list(BRAIN), "TRAINING_MISMATCHED_ROW_UNLISTED").toEqual([]);
  h.cards.length = 0;
  expect(await h.read()).toMatchObject({ ok: true });
  expect(h.cards, "TRAINING_MISMATCHED_ROW_COVERS_NOTHING").toHaveLength(1);
  expect(h.store.list(BRAIN).map((c) => c.recipient)).toEqual([CLAUDE]);
});

test("a voice provider is confirmed only for itself and the policy's account", async () => {
  const h = harness();
  await h.store.confirm({
    id: "voice-gpt",
    brainId: BRAIN,
    recipient: { kind: "voice", provider: "gpt-live" },
    account: "odysseus@example.com",
    principalId: "odysseus",
    at: AT,
  });
  expect(
    googleVoiceConfirmed(h.store, BRAIN, "gpt-live", "odysseus@Example.com"),
    "TRAINING_VOICE_CONFIRMED",
  ).toBe(true);
  expect(
    googleVoiceConfirmed(h.store, BRAIN, "gemini-live", "odysseus@example.com"),
    "TRAINING_VOICE_PER_PROVIDER",
  ).toBe(false);
  expect(
    googleVoiceConfirmed(h.store, BRAIN, "gpt-live", "penelope@example.com"),
    "TRAINING_VOICE_PER_ACCOUNT",
  ).toBe(false);
  expect(
    googleVoiceConfirmed(h.store, BRAIN, "gpt-live", null),
    "no account, no confirmation",
  ).toBe(false);
  expect(googleVoiceConfirmed(h.store, BRAIN, "fake-live", "odysseus@example.com")).toBe(false);
  expect(
    googleVoiceConfirmed(
      {
        find: () => {
          throw new Error("unreadable");
        },
      },
      BRAIN,
      "gpt-live",
      "odysseus@example.com",
    ),
    "an unreadable store is no",
  ).toBe(false);
});

test("recipient keys differ in every identity field and ignore the vendor", () => {
  const keys = new Set(
    [
      CLAUDE,
      { ...CLAUDE, billing: "api" as const },
      { ...CLAUDE, billing: "unknown" as const },
      { ...CLAUDE, origin: "http://api.anthropic.com" },
      { ...CLAUDE, backend: "pi" },
    ].map(googleTrainingRecipientKey),
  );
  expect(keys.size, "TRAINING_KEY_PER_IDENTITY").toBe(5);
  expect(googleTrainingRecipientKey({ ...CLAUDE, vendor: null })).toBe(
    googleTrainingRecipientKey(CLAUDE),
  );
  expect(googleTrainingRecipientKey({ kind: "voice", provider: "gpt-live" })).not.toBe(
    googleTrainingRecipientKey({ kind: "voice", provider: "gemini-live" }),
  );
});

// #5550: a training admission is bound to the recipient generation it was decided under. A relay that reports
// a second origin after the call was admitted, while its warning is open, or while Google answers, leaves the
// call with no recipient: it refuses, records nothing and returns nothing of Google's.
test("a recipient that changes after the call was admitted refuses it before the Google request (#5550)", async () => {
  const h = harness();
  expect(await h.read(), "the recipient is confirmed first").toMatchObject({ ok: true });
  const sent = h.fake.calls.length;
  h.state.afterAdmit = () => h.conflict();
  const result = await h.read();
  expect(result, "TRAINING_DISPATCH_RECHECKS_RECIPIENT").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(h.fake.calls.length, "TRAINING_CHANGED_BEFORE_DISPATCH_SENDS_NOTHING").toBe(sent);
  expect(!result.ok && result.error.message).toContain("Nothing was recorded or sent to Google");
});

test("a recipient that changes while Google answers withholds the result from the model (#5550)", async () => {
  const h = harness();
  // A content read carries the mail's own text, so the check below can fail (#5573).
  expect(
    JSON.stringify(await h.readContent()),
    "the recipient is confirmed first, and its result carries the mail",
  ).toContain(HALL_TEXT[0]);
  h.state.onGoogle = () => {
    if (h.state.recipient) h.conflict();
  };
  const result = await h.readContent();
  expect(JSON.stringify(result), "TRAINING_RELEASE_RETURNS_NO_MAIL").not.toContain(HALL_TEXT[0]);
  expect(result, "TRAINING_RELEASE_RECHECKS_RECIPIENT").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message, "TRAINING_RELEASE_SAYS_WITHHELD").toContain(
    "The result was withheld",
  );
});

// #5573: the admission is rechecked after every await on the way to the model, the call's audit line included.
test("a recipient that changes while the call's audit line is written withholds the result, and a second line records it (#5573)", async () => {
  const h = harness();
  expect(
    JSON.stringify(await h.readContent()),
    "the recipient is confirmed first, and its result carries the mail",
  ).toContain(HALL_TEXT[0]);
  h.audits.length = 0;
  let once = true;
  h.state.onAudit = () => {
    if (once) {
      once = false;
      h.conflict();
    }
  };
  const result = await h.readContent();
  expect(JSON.stringify(result), "TRAINING_AUDIT_AWAIT_RETURNS_NO_MAIL").not.toContain(
    HALL_TEXT[0],
  );
  expect(result, "TRAINING_AUDIT_AWAIT_WITHHOLDS").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message).toContain("The result was withheld");
  // The second line corrects the first (#5573 review F2): the same call's id, marked withheld.
  expect(
    h.audits.map((line) => [line.outcome, line.reason]),
    "TRAINING_WITHHELD_AFTER_AUDIT_RECORDED",
  ).toEqual([
    ["returned", null],
    ["withheld", "training_recipient_unknown"],
  ]);
  expect(h.audits[1]?.callId, "TRAINING_WITHHELD_LINE_CORRECTS_THE_CALL").toBe(h.audits[0]?.callId);
});

// #5573 review F2: an auditor tells one call whose result was withheld from two calls, one returned and one refused.
test("each call's audit lines carry that call's own id, so a withheld call never reads as two calls (#5573)", async () => {
  const h = harness();
  await h.readContent();
  h.audits.length = 0;
  // Two calls: one returned, one refused.
  expect(await h.readContent(), "the first call returns").toMatchObject({ ok: true });
  expect(
    await h.readContent({ trainingRecipient: () => null }),
    "the second call refuses",
  ).toMatchObject({ ok: false });
  const two = h.audits.splice(0);
  // One call, withheld while its line was written.
  let once = true;
  h.state.onAudit = () => {
    if (once) {
      once = false;
      h.conflict();
    }
  };
  await h.readContent();
  const one = h.audits.splice(0);
  const shape = (lines: GoogleCallAudit[]) =>
    lines.map((line, n) => [line.outcome, n > 0 && line.callId === lines[0]!.callId]);
  expect(shape(two), "TRAINING_TWO_CALLS_HAVE_TWO_IDS").toEqual([
    ["returned", false],
    ["refused", false],
  ]);
  expect(shape(one), "TRAINING_WITHHELD_CALL_TOLD_FROM_TWO_CALLS").toEqual([
    ["returned", false],
    ["withheld", true],
  ]);
  for (const line of [...two, ...one]) {
    expect(line.callId, "GOOGLE_CALL_AUDIT_HAS_CALL_ID").toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    // The durable governance validator accepts each line as written.
    expect(
      () =>
        governanceEventRow({
          kind: "google_call",
          payload: line,
          actor: "interactive",
          sessionId: "session-ithaca",
          turnId: "turn-ithaca",
          model: null,
          profile: null,
          at: AT,
        }),
      `GOOGLE_CALL_AUDIT_LINE_VALID ${line.outcome}`,
    ).not.toThrow();
  }
});

// #5573: `withheld` corrects only a returned line. A refusal returns nothing, so a change while its line is written
// records no correction and leaves the refusal as it was.
test("a refused call whose recipient changes while its line is written records no correction (#5573)", async () => {
  const h = harness();
  await h.readContent();
  h.audits.length = 0;
  let once = true;
  h.state.onAudit = () => {
    if (once) {
      once = false;
      h.conflict();
    }
  };
  const result = await h.tools.call(h.turn(), {
    tool: "brain_google_gmail_read",
    input: { target: "thread", id: MISSING, view: "content" },
  });
  expect(
    h.audits.map((line) => line.outcome),
    "TRAINING_REFUSED_CALL_HAS_NO_CORRECTION",
  ).toEqual(["refused"]);
  expect(result, "the read's own refusal stands").toMatchObject({
    ok: false,
    error: { code: h.audits[0]?.code },
  });
});

// #5573 review F4: a change that lands after the run's own last check, but before `call` resumes from awaiting the
// run, is caught by the check that follows that await: the call's only audit line says refused, never returned.
test("a recipient that changes as the run returns is caught after the run's await, before the audit line (#5573)", async () => {
  const h = harness();
  expect(
    JSON.stringify(await h.readContent()),
    "the recipient is confirmed first, and its result carries the mail",
  ).toContain(HALL_TEXT[0]);
  h.audits.length = 0;
  let releases = 0;
  // From inside the run's last check, once it answered: the change is queued ahead of `call`'s resumption.
  h.state.onRecheck = (stage) => {
    if (stage === "release" && ++releases === 1) queueMicrotask(() => h.conflict());
  };
  const result = await h.readContent();
  expect(releases, "the run's last check ran").toBeGreaterThanOrEqual(1);
  expect(JSON.stringify(result), "TRAINING_RUN_RETURN_CHANGE_RETURNS_NO_MAIL").not.toContain(
    HALL_TEXT[0],
  );
  expect(
    h.audits.map((line) => line.outcome),
    "TRAINING_RUN_RETURN_CHANGE_FIRST_LINE_REFUSED",
  ).toEqual(["refused"]);
});

// #5573: the transport checks the admission before each request leaves, after its token loaded.
test("a recipient that changes while a request's token loads sends Google nothing (#5573)", async () => {
  const h = harness();
  // A confirmation already stands, so the call's first Google request is the catalog's own.
  await h.store.confirm({
    id: "ithaca-confirmed",
    brainId: BRAIN,
    recipient: CLAUDE,
    account: "odysseus@example.com",
    principalId: "odysseus",
    at: AT,
  });
  let once = true;
  h.state.onToken = () => {
    if (once) {
      once = false;
      h.conflict();
    }
  };
  const result = await h.read();
  expect(
    h.fake.requests.map((request) => request.method),
    "TRAINING_TOKEN_LOAD_CHANGE_SENDS_NOTHING",
  ).toEqual([]);
  expect(result, "TRAINING_TOKEN_LOAD_CHANGE_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message, "TRAINING_TOKEN_LOAD_SAYS_NOTHING_SENT").toContain(
    "Nothing was recorded or sent to Google",
  );
});

// #5573: a confirmation written while its recipient went stale is removed, exactly that attempt's row.
test("a confirmation whose recipient changed while it was written is removed, and nothing is sent (#5573)", async () => {
  const h = harness();
  // Another account's confirmation for the same provider stays: only this attempt's row goes.
  await h.store.confirm({
    id: "penelope-confirmed",
    brainId: BRAIN,
    recipient: CLAUDE,
    account: "penelope@example.com",
    principalId: "odysseus",
    at: AT,
  });
  const confirm = h.store.confirm;
  h.store.confirm = async (input) => {
    await confirm(input);
    h.conflict();
  };
  const result = await h.read({ watch: undefined });
  expect(
    h.rows().map((row) => (row as { account: string }).account),
    "TRAINING_STALE_CONFIRMATION_REMOVED",
  ).toEqual(["penelope@example.com"]);
  expect(result, "TRAINING_STALE_CONFIRMATION_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message, "TRAINING_STALE_SAYS_NOTHING_RECORDED").toContain(
    "Nothing was recorded or sent to Google",
  );
  expect(h.fake.requests).toEqual([]);
});

test("a stale confirmation that cannot be removed is reported as recorded for the old recipient (#5573)", async () => {
  const h = harness();
  const confirm = h.store.confirm;
  h.store.confirm = async (input) => {
    await confirm(input);
    h.conflict();
  };
  h.store.withdraw = async () => {
    throw Object.assign(new Error("The loom's record is stuck"), { name: "SQLiteError" });
  };
  const result = await h.read({ watch: undefined });
  expect(h.rows(), "the row could not be removed").toHaveLength(1);
  expect(result, "TRAINING_STALE_UNREMOVED_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message, "TRAINING_STALE_SAYS_RECORDED").toContain(
    "was recorded for the model provider at https://api.anthropic.com",
  );
  // The row was read back after the failed removal, so the refusal may say it stays (#5573 review F7).
  expect(
    !result.ok && result.error.message,
    "TRAINING_STALE_READ_BACK_SAYS_STAYS_RECORDED",
  ).toContain("stays recorded");
  expect(!result.ok && result.error.message).not.toContain("Nothing was recorded");
  expect(h.reports.join("\n"), "the removal failure is reported").toContain("SQLiteError");
  expect(h.fake.requests).toEqual([]);
});

// #5573 review F7: a removal that threw may still have committed. The row is read back: gone, the refusal says nothing
// was recorded; still there, that it stays recorded; unreadable, that it may remain. Never "could not be removed" unknown.
test("a stale confirmation whose removal committed before its reply was lost is read back as gone, and nothing is said to remain (#5573)", async () => {
  const h = harness();
  const confirm = h.store.confirm,
    withdraw = h.store.withdraw;
  h.store.confirm = async (input) => {
    await confirm(input);
    h.conflict();
  };
  let removed = false;
  h.store.withdraw = async (...args) => {
    removed = await withdraw(...args);
    throw Object.assign(new Error("The loom's reply was lost"), { name: "SQLiteError" });
  };
  const result = await h.read({ watch: undefined });
  expect(removed, "the removal committed before it threw").toBe(true);
  expect(h.rows(), "no row remains").toEqual([]);
  expect(result, "TRAINING_REMOVAL_REPLY_LOST_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(
    !result.ok && result.error.message,
    "TRAINING_REMOVAL_REPLY_LOST_SAYS_NOTHING_RECORDED",
  ).toContain("Nothing was recorded or sent to Google");
  expect(
    !result.ok && result.error.message,
    "TRAINING_REMOVAL_REPLY_LOST_NOT_UNREMOVED",
  ).not.toMatch(/could not be removed|could not remove|stays recorded/);
  expect(h.fake.requests).toEqual([]);
});

test("a stale confirmation whose removal and read-back both fail may remain, and the refusal says so (#5573)", async () => {
  const h = harness();
  const confirm = h.store.confirm,
    find = h.store.find;
  h.store.confirm = async (input) => {
    await confirm(input);
    h.conflict();
  };
  let removing = false;
  h.store.withdraw = async () => {
    removing = true;
    throw Object.assign(new Error("The loom's reply was lost"), { name: "SQLiteError" });
  };
  h.store.find = (...args) => {
    if (removing)
      throw Object.assign(new Error("The loom's record is unreadable"), { name: "SQLiteError" });
    return find(...args);
  };
  const result = await h.read({ watch: undefined });
  expect(removing, "the removal was attempted").toBe(true);
  expect(result, "TRAINING_REMOVAL_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  const message = !result.ok ? result.error.message : "";
  expect(message, "TRAINING_REMOVAL_UNKNOWN_SAYS_MAY_REMAIN").toContain(
    "may remain recorded for the model provider at https://api.anthropic.com",
  );
  expect(message, "TRAINING_REMOVAL_UNKNOWN_NOT_UNREMOVED").not.toMatch(
    /could not be removed|could not remove|stays recorded|Nothing was recorded/,
  );
  expect(h.fake.requests).toEqual([]);
});

// #5573 review Q8: the cleanup removes this attempt's row by its own id. Another attempt's row for the same recipient
// and account, minted by the same gate, survives it; one id shared by every attempt would remove it.
test("a stale attempt's cleanup leaves another attempt's row for the same recipient and account (#5573)", async () => {
  const h = harness();
  const confirm = h.store.confirm;
  const attempts: GoogleTrainingConfirmInput[] = [];
  h.store.confirm = async (input) => {
    attempts.push(input);
    await confirm(input);
  };
  expect(await h.read(), "an earlier attempt is recorded").toMatchObject({ ok: true });
  const earlier = attempts[0]!,
    sent = h.fake.requests.length;
  // The owner withdraws it, so the next call asks again.
  expect(await h.store.withdraw(BRAIN, earlier.id), "the earlier attempt is withdrawn").toBe(true);
  // This attempt records its row; the earlier attempt's row lands over it for the same recipient and account, then the
  // recipient changes, so this attempt cleans up.
  h.store.confirm = async (input) => {
    attempts.push(input);
    await confirm(input);
    await confirm(earlier);
    h.conflict();
  };
  const result = await h.read({ watch: undefined });
  expect(attempts, "two attempts wrote").toHaveLength(2);
  const ids = () =>
    (h.db.query("SELECT id FROM google_training_confirmations").all() as { id: string }[]).map(
      (row) => row.id,
    );
  expect(ids(), "TRAINING_SAME_KEY_OTHER_ATTEMPT_SURVIVES").toEqual([earlier.id]);
  expect(result, "the stale attempt refuses").toMatchObject({
    ok: false,
    error: { reason: "training_recipient_unknown" },
  });
  expect(h.fake.requests.length, "the stale attempt sends Google nothing").toBe(sent);
});

// #5573 review F6: a Proceed recorded cleanly while the recipient stood is the owner's valid consent, reusable across
// turns. When the turn ends or loses the owner's authority meanwhile, the row stays and the refusal says so.
for (const lapse of ["authority lapsed", "turn ended"] as const) {
  test(`a confirmation recorded as the turn's ${lapse === "turn ended" ? "end came" : "authority lapsed"} stays, and the refusal says the next call uses it (#5573)`, async () => {
    const h = harness();
    const ended = new AbortController();
    const confirm = h.store.confirm;
    h.store.confirm = async (input) => {
      await confirm(input);
      if (lapse === "turn ended") ended.abort();
      else h.state.current = false;
    };
    const result = await h.read({ signal: ended.signal });
    expect(h.rows(), `TRAINING_LAPSED_AFTER_RECORD_KEPT ${lapse}`).toHaveLength(1);
    expect(result, "TRAINING_LAPSED_AFTER_RECORD_REFUSES").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_unconfirmed" },
    });
    const message = !result.ok ? result.error.message : "";
    expect(message, `TRAINING_LAPSED_AFTER_RECORD_SAYS_RECORDED ${lapse}`).toContain(
      "was recorded for the model provider at https://api.anthropic.com",
    );
    expect(message, "TRAINING_LAPSED_AFTER_RECORD_SAYS_STOPPED").toContain("this call was stopped");
    expect(message, "TRAINING_LAPSED_AFTER_RECORD_NEXT_CALL_USES_IT").toContain(
      "The next call uses it",
    );
    expect(message, "TRAINING_LAPSED_AFTER_RECORD_NOT_DENIED").not.toContain(
      "there is no such confirmation",
    );
    expect(h.fake.calls, "TRAINING_LAPSED_AFTER_RECORD_SENDS_NOTHING").toEqual([]);
    h.state.current = true;
    h.cards.length = 0;
    expect(await h.read(), "the next call runs").toMatchObject({ ok: true });
    expect(h.cards, "TRAINING_LAPSED_RECORD_USED_BY_NEXT_CALL").toEqual([]);
  });
}

// #5573 review F1: a write whose reply or read-back failed may still have committed. This attempt's row is
// reconciled by its id as on the clean path, and the refusal says whether a confirmation may remain.
for (const [name, failing] of [
  ["commit reply", "confirm"],
  ["read-back", "find"],
] as const) {
  test(`a confirmation whose ${name} failed after the recipient changed is removed, and the refusal says nothing was recorded (#5573)`, async () => {
    const h = harness();
    // Another account's confirmation for the same provider stays: only this attempt's row goes.
    await h.store.confirm({
      id: "penelope-confirmed",
      brainId: BRAIN,
      recipient: CLAUDE,
      account: "penelope@example.com",
      principalId: "odysseus",
      at: AT,
    });
    const confirm = h.store.confirm,
      find = h.store.find;
    let committed = false;
    h.store.confirm = async (input) => {
      await confirm(input);
      committed = true;
      h.conflict();
      if (failing === "confirm")
        throw Object.assign(new Error("The loom's reply was lost"), { name: "SQLiteError" });
    };
    h.store.find = (...args) => {
      if (committed && failing === "find")
        throw Object.assign(new Error("The loom's record is unreadable"), { name: "SQLiteError" });
      return find(...args);
    };
    const result = await h.read({ watch: undefined });
    expect(committed, "the row was committed before the failure").toBe(true);
    expect(
      h.rows().map((row) => (row as { account: string }).account),
      `TRAINING_STALE_FAILED_WRITE_REMOVED ${failing}`,
    ).toEqual(["penelope@example.com"]);
    expect(result, "TRAINING_STALE_FAILED_WRITE_REFUSES").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_recipient_unknown" },
    });
    expect(
      !result.ok && result.error.message,
      "TRAINING_STALE_FAILED_WRITE_SAYS_NOTHING_RECORDED",
    ).toContain("Nothing was recorded or sent to Google");
    expect(h.fake.requests).toEqual([]);
  });
}

test("a confirmation whose write failed while the recipient stood is removed too, and the next call asks again (#5573)", async () => {
  const h = harness();
  const confirm = h.store.confirm;
  h.store.confirm = async (input) => {
    await confirm(input);
    throw Object.assign(new Error("The loom's reply was lost"), { name: "SQLiteError" });
  };
  const result = await h.read();
  expect(h.rows(), "TRAINING_FAILED_WRITE_REMOVED").toEqual([]);
  expect(result, "TRAINING_FAILED_WRITE_REFUSES").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "training_record_unavailable" },
  });
  expect(h.fake.requests).toEqual([]);
  h.store.confirm = confirm;
  h.cards.length = 0;
  expect(await h.read(), "the next call asks again and runs").toMatchObject({ ok: true });
  expect(h.cards, "TRAINING_FAILED_WRITE_ASKS_AGAIN").toHaveLength(1);
});

for (const stale of [true, false]) {
  test(`a confirmation whose write failed and that cannot be removed may remain, and the refusal says so (${stale ? "recipient changed" : "recipient stood"}) (#5573)`, async () => {
    const h = harness();
    const confirm = h.store.confirm;
    h.store.confirm = async (input) => {
      await confirm(input);
      if (stale) h.conflict();
      throw Object.assign(new Error("The loom's reply was lost"), { name: "SQLiteError" });
    };
    h.store.withdraw = async () => {
      throw Object.assign(new Error("The loom's record is stuck"), { name: "SQLiteError" });
    };
    const result = await h.read({ watch: undefined });
    expect(h.rows(), "the row could not be removed").toHaveLength(1);
    expect(result, "TRAINING_FAILED_WRITE_UNREMOVED_REFUSES").toMatchObject({
      ok: false,
      error: stale
        ? { code: "policy_denied", reason: "training_recipient_unknown" }
        : { code: "unavailable", reason: "training_record_unavailable" },
    });
    expect(!result.ok && result.error.message, "TRAINING_FAILED_WRITE_SAYS_MAY_REMAIN").toContain(
      "may remain recorded for the model provider at https://api.anthropic.com",
    );
    expect(!result.ok && result.error.message).not.toContain("Nothing was recorded");
    // The removal threw, so whether it committed is unknown: the refusal never says it failed (#5573 review F7).
    expect(
      !result.ok && result.error.message,
      "TRAINING_FAILED_WRITE_REMOVAL_NOT_CLAIMED",
    ).not.toMatch(/could not be removed|could not remove|nor remove/);
    expect(h.reports.join("\n"), "the removal failure is reported").toMatch(
      /could not be removed \(SQLiteError\)/,
    );
    expect(h.fake.requests).toEqual([]);
  });
}

// #5573 review F3: a credential with no billing class (a login and a key together) leaves the turn with no recipient.
// Each Google call refuses and names that credential as the cause; nothing is asked and nothing reaches Google.
test("a turn whose relay credential has no billing class names no recipient, and its Google calls refuse naming the credential (#5573)", async () => {
  const h = harness();
  h.state.recipient = null;
  const result = await h.read({ trainingRecipientUnclassified: () => true });
  expect(result, "TRAINING_UNCLASSIFIED_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(!result.ok && result.error.message, "TRAINING_UNCLASSIFIED_CREDENTIAL_NAMED").toContain(
    "a login and a key together",
  );
  expect(h.cards).toEqual([]);
  expect(h.fake.calls).toEqual([]);
  // Any other turn with no recipient keeps the general refusal.
  const plain = await h.read();
  expect(!plain.ok && plain.error.message, "the general refusal names no credential").not.toContain(
    "a login and a key together",
  );
  // The audit line keeps the cause where the owner reads governance (#5573 review Q7); the model's reason is unchanged.
  const lines = h.audits as (GoogleCallAudit & { cause?: unknown })[];
  expect(
    lines.map((line) => [line.outcome, line.reason, line.cause]),
    "TRAINING_UNCLASSIFIED_AUDIT_CAUSE",
  ).toEqual([
    ["refused", "training_recipient_unknown", "credential_unclassified"],
    ["refused", "training_recipient_unknown", undefined],
  ]);
  expect(JSON.stringify(result), "TRAINING_UNCLASSIFIED_CAUSE_NOT_MODEL_FACING").not.toContain(
    "credential_unclassified",
  );
  for (const line of lines) {
    expect(
      () =>
        governanceEventRow({
          kind: "google_call",
          payload: line,
          actor: "interactive",
          sessionId: "session-ithaca",
          turnId: "turn-ithaca",
          model: null,
          profile: null,
          at: AT,
        }),
      `GOOGLE_CALL_AUDIT_CAUSE_VALID ${String(line.cause)}`,
    ).not.toThrow();
  }
});

test("a warning open when the recipient changes is withdrawn, and the call refuses at once (#5550)", async () => {
  const h = harness();
  // The owner never answers: only the withdrawal can end this card.
  h.decide(async () => {
    h.conflict();
    return new Promise<PermissionDecision>(() => {});
  });
  const result = await parked(h.read());
  expect(result, "TRAINING_OPEN_CARD_REFUSES_ON_CHANGE").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(h.withdrawals[0]?.signal.aborted, "TRAINING_CHANGE_WITHDRAWS_CARD").toBe(true);
  expect(String(h.withdrawals[0]?.signal.reason)).toContain("changed");
  expect(h.rows(), "TRAINING_CHANGED_CARD_RECORDS_NOTHING").toEqual([]);
  expect(h.fake.calls, "TRAINING_CHANGED_CARD_SENDS_NOTHING").toEqual([]);
  expect(h.listeners.size, "the call stops listening once it is answered").toBe(0);
});

test("a Proceed on a warning whose recipient changed records nothing and refuses (#5550)", async () => {
  const h = harness();
  // No change notice reaches the gate: only its own check after the answer stands between the Proceed and the record.
  h.decide(async () => {
    h.conflict();
    return PROCEED;
  });
  const result = await h.read({ watch: undefined });
  expect(h.rows(), "TRAINING_CHANGED_PROCEED_RECORDS_NOTHING").toEqual([]);
  expect(result, "TRAINING_CHANGED_PROCEED_REFUSES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(h.fake.calls).toEqual([]);
});

test("calls waiting behind a warning whose recipient changed refuse instead of using its answer (#5550)", async () => {
  const h = harness();
  let release!: () => void;
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.decide(async () => {
    await answered;
    return PROCEED;
  });
  const first = h.read({ watch: undefined }),
    second = h.read({ watch: undefined });
  while (h.cards.length === 0) await Bun.sleep(1);
  await Bun.sleep(10);
  h.conflict();
  release();
  const results = await Promise.all([first, second]);
  expect(
    results.map((result) => !result.ok && result.error.reason),
    "TRAINING_QUEUED_CALLS_LAPSE",
  ).toEqual(["training_recipient_unknown", "training_recipient_unknown"]);
  expect(h.rows()).toEqual([]);
  expect(h.cards).toHaveLength(1);
});

// #5573: a training warning is an approval like any other across a disconnect: it stays pending, and the owner's
// answer after reconnecting decides it. It is still delivered first only while an owner's client is connected.
test("a warning open when the owner's last client leaves stays pending, and the answer after the owner is back admits the call (#5573)", async () => {
  const h = harness();
  const deliverable: (boolean | undefined)[] = [];
  let answer: ((decision: PermissionDecision) => void) | undefined;
  h.decide(async (card) => {
    deliverable.push(card.withdrawal?.deliverable?.());
    h.disconnect();
    deliverable.push(card.withdrawal?.deliverable?.());
    return new Promise<PermissionDecision>((resolve) => {
      answer = resolve;
    });
  });
  const pending = h.read();
  while (!answer) await Bun.sleep(1);
  await Bun.sleep(20);
  expect(h.withdrawals[0]?.signal.aborted, "TRAINING_DISCONNECT_KEEPS_CARD").toBe(false);
  expect(deliverable, "TRAINING_CARD_DELIVERABLE_ONLY_WHILE_SEEN").toEqual([true, false]);
  // The owner reconnects and proceeds on the card.
  h.state.connected = ["odysseus"];
  answer!(PROCEED);
  expect(await pending, "TRAINING_ANSWER_AFTER_RECONNECT_ADMITS").toMatchObject({ ok: true });
  expect(h.rows(), "TRAINING_ANSWER_AFTER_RECONNECT_RECORDED").toHaveLength(1);
  expect(h.cards).toHaveLength(1);
});

// ------------------------------------------------------------ retained history (#5547)

/** The gate's check before a turn's inference, read from the module so its absence fails an assertion, not the load. */
type Retained = (
  turn: GoogleToolsTurn,
  accounts: readonly string[],
) => Promise<{ code: string; reason: string | null } | null>;
const retainedOf = (gate: object): Retained =>
  (gate as { retained?: Retained }).retained?.bind(gate) ??
  (async () => ({ code: "absent", reason: "no_retained_check" }));

test("before a turn's inference, a chat's retained Google results reach its recipient only under a confirmation for each account they came from (#5547)", async () => {
  const h = harness();
  const retained = retainedOf(h.gate);
  // Confirmed for Odysseus's account by a first read.
  await h.read();
  h.cards.length = 0;
  expect(
    await retained(h.turn(), ["odysseus@example.com"]),
    "RETAINED_CONFIRMED_ADMITS",
  ).toBeNull();
  expect(h.cards, "RETAINED_CONFIRMED_ASKS_NOTHING").toEqual([]);
  expect(await retained(h.turn(), []), "RETAINED_NOTHING_HELD_ADMITS").toBeNull();
  // Data from another account: Odysseus's confirmation covers none of it; an interactive turn is asked first.
  h.decide(async () => DONT_SEND);
  expect(
    await retained(h.turn(), ["odysseus@example.com", "penelope@example.com"]),
    "RETAINED_OTHER_ACCOUNT_NOT_COVERED",
  ).toMatchObject({ code: "approval_declined", reason: "training_declined" });
  expect(
    h.cards.map((card) => [card.toolName, (card.input as { account: unknown }).account]),
    "RETAINED_WARNING_NAMES_THE_DATA_ACCOUNT",
  ).toEqual([["google_retained_history", "penelope@example.com"]]);
  h.cards.length = 0;
  h.decide(async () => PROCEED);
  expect(await retained(h.turn(), ["penelope@example.com"]), "RETAINED_PROCEED_ADMITS").toBeNull();
  expect(
    (h.rows() as { account: string }[]).map((row) => row.account),
    "RETAINED_PROCEED_RECORDS_THAT_ACCOUNT",
  ).toEqual(["odysseus@example.com", "penelope@example.com"]);
  // Any turn but an interactive one with the owner present is refused, never asked.
  h.cards.length = 0;
  expect(
    await retained(h.turn({ posture: "voice" }), ["telemachus@example.com"]),
    "RETAINED_VOICE_REFUSES",
  ).toMatchObject({ reason: "training_unconfirmed" });
  h.state.connected = [];
  expect(
    await retained(h.turn(), ["telemachus@example.com"]),
    "RETAINED_UNSEEN_REFUSES",
  ).toMatchObject({ reason: "training_unconfirmed" });
  h.state.connected = ["odysseus"];
  expect(h.cards, "RETAINED_UNATTENDED_ASKS_NOTHING").toEqual([]);
  // A recipient the host cannot name, and an account it did not record, are covered by no confirmation.
  expect(
    await retained(h.turn({ trainingRecipient: () => null }), ["odysseus@example.com"]),
    "RETAINED_NO_RECIPIENT_REFUSES",
  ).toMatchObject({ reason: "training_recipient_unknown" });
  expect(
    await retained(h.turn(), ["odysseus@example.com", ""]),
    "RETAINED_UNRECORDED_ACCOUNT_REFUSES",
  ).toMatchObject({ reason: "training_unconfirmed" });
  expect(h.cards, "RETAINED_UNNAMEABLE_ASKS_NOTHING").toEqual([]);
});

test("a Gmail call and a turn's inference for the same recipient and account share one warning (#5547)", async () => {
  const h = harness();
  let answer: ((decision: PermissionDecision) => void) | undefined;
  h.decide(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const call = h.read();
  const inference = retainedOf(h.gate)(h.turn(), ["odysseus@example.com"]);
  await until(() => answer !== undefined, "the shared warning");
  answer!(PROCEED);
  expect(await call, "the call runs").toMatchObject({ ok: true });
  expect(await inference, "RETAINED_SHARED_CARD_ADMITS").toBeNull();
  expect(h.cards, "RETAINED_SHARES_THE_CALL_CARD").toHaveLength(1);
});

test("the host's one check reads the chat's marker, refuses an unreadable one, and records every refusal's cause (#5547)", async () => {
  const h = harness();
  const create = (trainingModule as Record<string, unknown>).createGoogleHistoryAdmission as
    | ((options: unknown) => {
        admit(
          turn: GoogleToolsTurn,
          sessions: readonly string[],
        ): Promise<{ reason: string | null } | null>;
      })
    | undefined;
  const audited: { scope: unknown; event: Record<string, unknown> }[] = [];
  let readable = true;
  const marks: Record<string, string[]> = { voyage: ["odysseus@example.com"], ogygia: [] };
  const history = create?.({
    gate: h.gate,
    accounts: (sessionId: string) => {
      if (!readable) throw new Error("locked");
      return marks[sessionId] ?? [];
    },
    audit: (scope: unknown, event: Record<string, unknown>) => {
      audited.push({ scope, event });
    },
  });
  expect(history, "HISTORY_ADMISSION_EXISTS").toBeDefined();
  expect(await history!.admit(h.turn(), ["ogygia"]), "HISTORY_UNMARKED_ADMITS").toBeNull();
  expect(
    await history!.admit(h.turn({ posture: "voice" }), ["ogygia", "voyage"]),
    "HISTORY_MARKED_REFUSES",
  ).toMatchObject({ reason: "training_unconfirmed" });
  readable = false;
  expect(
    await history!.admit(h.turn(), ["ogygia"]),
    "HISTORY_UNREADABLE_MARKER_REFUSES",
  ).toMatchObject({ reason: "training_record_unavailable" });
  expect(
    audited.map((line) => [
      line.scope,
      line.event.tool,
      line.event.outcome,
      line.event.reason,
      line.event.cause,
    ]),
    "HISTORY_REFUSAL_AUDITED",
  ).toEqual([
    [
      { turnId: "turn-ithaca", sessionId: "ogygia", actor: "voice" },
      "google_retained_history",
      "refused",
      "training_unconfirmed",
      "retained_google_data",
    ],
    [
      { turnId: "turn-ithaca", sessionId: "ogygia", actor: "interactive" },
      "google_retained_history",
      "refused",
      "training_record_unavailable",
      "retained_google_data",
    ],
  ]);
  // The line is one the governance schema accepts.
  expect(
    () =>
      governanceEventRow({
        kind: "google_call",
        payload: audited[0]!.event as never,
        sessionId: "ogygia",
        turnId: "turn-ithaca",
        actor: "voice",
        model: null,
        profile: null,
      }),
    "HISTORY_AUDIT_LINE_VALID",
  ).not.toThrow();
});

test("an account confirmed before a later account's warning, then withdrawn while it waits, refuses the inference (#5547 review F4)", async () => {
  const h = harness();
  const retained = retainedOf(h.gate);
  // Confirmed for Odysseus's account by a first read; Penelope's account still needs the warning.
  await h.read();
  h.cards.length = 0;
  let answer: ((decision: PermissionDecision) => void) | undefined;
  h.decide(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const pending = retained(h.turn(), ["odysseus@example.com", "penelope@example.com"]);
  await until(() => answer !== undefined, "Penelope's warning");
  // While Penelope's card waits, the owner withdraws Odysseus's confirmation; then proceeds on Penelope's.
  const odysseus = h.store.list(BRAIN).find((row) => row.account === "odysseus@example.com")!;
  await h.store.withdraw(BRAIN, odysseus.id);
  answer!(PROCEED);
  expect(await pending, "RETAINED_REVALIDATES_EVERY_ACCOUNT").toMatchObject({
    reason: "training_unconfirmed",
  });
  expect(
    h.cards.map((card) => (card.input as { account: unknown }).account),
    "only Penelope's account was asked",
  ).toEqual(["penelope@example.com"]);
  // The synchronous check at dispatch reads the same: Odysseus's account is no longer covered.
  const holds = (
    h.gate as {
      holds?: (
        turn: GoogleToolsTurn,
        accounts: readonly string[],
      ) => { reason: string | null } | null;
    }
  ).holds;
  expect(
    holds?.(h.turn(), ["odysseus@example.com", "penelope@example.com"]) ?? {
      reason: "no_holds_check",
    },
    "RETAINED_HOLDS_READS_EVERY_ACCOUNT",
  ).toMatchObject({ reason: "training_unconfirmed" });
  expect(holds?.(h.turn(), ["penelope@example.com"]), "a still-confirmed account holds").toBeNull();
});
