/**
 * Settings › Google (#4218): the owner's read of the section, the endpoint
 * check, the policy edits through the existing review, and the voice
 * training confirmation Settings gives. Through the real routes, a real
 * governance file, the real policy writer, the real confirmation store and
 * the loopback MCP fixture from packages/common/tests/support. The host's
 * credential is a double that records whether anything asked it for a token:
 * nothing here reaches Google, and the test preload refuses non-loopback
 * network. Keyless and offline.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import type {
  GoogleEndpointCheckRead,
  GooglePolicyProposalRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import { GOOGLE_CLASS_MODES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { parseGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { GOOGLE_MCP_ENDPOINTS } from "@schlessera/brain-common/internal/google-mcp";
import { fakeMcp, type Step } from "../../common/tests/support/google-mcp.js";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPolicyProposals } from "../src/brain/policy-proposal.js";
import type { OwnerPolicyJournal } from "../src/brain/owner-policy-reviews.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import {
  createGoogleEndpointCheck,
  createGooglePolicyEdits,
  editGooglePolicy,
  GoogleSettingsError,
  type GooglePolicyEdits,
} from "../src/google/settings.js";
import { createGoogleToolsHost } from "../src/google/host.js";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations.js";
import { googleVoiceConfirmed } from "../src/google/training.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { createGoogleSettingsRoutes } from "../src/routes/google-settings.js";
import { until } from "../../../tests/helpers/until";
import { createGoogleTrainingConfirmationRoutes } from "../src/routes/google-training-confirmations.js";

const ODYSSEUS = "odysseus@example.com";
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const WRITE = "https://www.googleapis.com/auth/gmail.modify";
const LONG_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
const NOW = Date.parse("2026-07-12T18:02:00.000Z");
const BRAIN = "brain-ithaca";
const POLICY = `---
schema_version: 1
# The household's mail stays with Odysseus.
google:
  enabled: true
  account: odysseus@Example.COM
  services: [gmail]
  modes:
    read: allow
    reversible: ask
    irreversible: ask
  operations:
    gmail.trash: deny
  gmail:
    send_to: [self, "*@example.com"]
    hidden_labels: [Label_7]
# Providers stay with the household.
providers: []
---
Odysseus decides what leaves Ithaca.
`;

const cleanups: Array<() => void | Promise<void>> = [];
let brain: string;
let path: string;
beforeEach(() => {
  mkdirSync(resolve("tmp"), { recursive: true });
  brain = mkdtempSync(resolve("tmp/google-settings-"));
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  path = join(brain, "context/policies/governance.md");
  writeFileSync(path, POLICY);
});
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  rmSync(brain, { recursive: true, force: true });
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const AVAILABLE: GoogleAvailabilityStatus = {
  state: "available",
  reason: null,
  detail: null,
  home: { path: "/ithaca/google", check: "ok" },
  token: { present: true, opens: true },
  account: { email: ODYSSEUS, subject: "ithaca-1" },
  scopes: [READ, "openid", LONG_EMAIL, WRITE],
  writeScope: true,
  connectedAt: "2026-07-06T07:30:00.000Z",
  revoked: false,
  revocation: null,
  disconnect: null,
};
const RESTRICTED: Partial<GoogleAvailabilityStatus> = {
  state: "unavailable",
  reason: "revoked",
  detail: "Google refused to refresh the connected account's access.",
  revoked: true,
  revocation: { cause: "refresh_refused", at: "2026-07-11T09:14:00.000Z", kept: true },
};

/**
 * The host's credential, as a double that counts every token it is asked for.
 * `hold` makes the next status reads wait until the test releases them.
 */
function credential(initial: Partial<GoogleAvailabilityStatus> = {}) {
  let current: GoogleAvailabilityStatus = { ...AVAILABLE, ...initial };
  const asked = { status: [] as (string | undefined)[], tokens: 0, invalid: 0 };
  let held: Promise<void> | null = null,
    token: Promise<void> | null = null;
  return {
    asked,
    set(next: Partial<GoogleAvailabilityStatus>) {
      current = { ...AVAILABLE, ...next };
    },
    hold() {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return () => {
        held = null;
        gate.resolve();
      };
    },
    status: async (expected?: string) => {
      asked.status.push(expected);
      if (held) await held;
      return structuredClone(current);
    },
    /** The next tokens wait until the test releases them. */
    holdToken() {
      const gate = Promise.withResolvers<void>();
      token = gate.promise;
      return () => {
        token = null;
        gate.resolve();
      };
    },
    accessToken: async () => {
      asked.tokens++;
      if (token) await token;
      return "loom";
    },
    onInvalidToken: async () => {
      asked.invalid++;
      return false;
    },
  };
}

/** The loopback MCP fixture; every request it saw stays in `requests`. */
function mcp(list: Step[] = []) {
  const fake = fakeMcp({ list });
  cleanups.push(() => fake.stop());
  return fake;
}

/** The real policy writer, with a journal that admits a write only inside a begun user window. */
function writer() {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const active = new Set<string>(),
    windows: string[] = [];
  const journal: OwnerPolicyJournal = {
    async begin(turnId, metadata) {
      expect(metadata.actor).toBe("user");
      active.add(turnId);
      windows.push(turnId);
    },
    async finish(turnId) {
      active.delete(turnId);
    },
  };
  const proposals = createPolicyProposals({
    root: brain,
    db,
    lock: createKeyedLock(),
    observeUserPolicy: (turnId, write) => {
      if (!active.has(turnId))
        throw new Error("approved policy write requires an active complete observation window");
      write();
    },
    recordEvent: () => undefined,
  });
  const edits = createGooglePolicyEdits({
    root: brain,
    proposals,
    journal,
    authorized: () => true,
  });
  cleanups.push(() => edits.close());
  return { edits, windows };
}

/**
 * The settings routes behind a principal the test switches; `owner` is the
 * Google owner. The endpoint check runs under a real tools host's admission,
 * whose disconnect fence a test raises with `tools.fence()`.
 */
function settings(
  options: {
    credential?: ReturnType<typeof credential>;
    fake?: ReturnType<typeof mcp>;
    authorized?: (id: string) => boolean;
    edits?: Pick<GooglePolicyEdits, "propose" | "decide">;
    shutdown?: AbortSignal;
  } = {},
) {
  const cred = options.credential ?? credential();
  const fake = options.fake ?? mcp();
  const tools = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    credential: cred,
    principal: () => "owner",
    untrusted: async () => {},
    fetch: fake.fetch,
    fenceDrainMs: 2_000,
  });
  cleanups.push(() => tools.close?.());
  const endpoints = createGoogleEndpointCheck({
    credential: cred,
    admission: tools,
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
    fetch: fake.fetch,
    now: () => NOW,
    timeoutMs: 5_000,
  });
  const written = writer();
  const edits = options.edits ?? written.edits;
  const windows = written.windows;
  let principal: { id: string } | null = { id: "odysseus" };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleSettingsRoutes({
      brainPath: brain,
      credential: cred,
      endpoints,
      edits,
      voiceProviders: () => ["gemini-live", "ithaca-voice", "gpt-live"],
      authorized: options.authorized ?? ((id) => id === "odysseus"),
    }),
  );
  const post = (url: string, body: unknown, type = "application/json") =>
    app.request(url, {
      method: "POST",
      headers: { "content-type": type },
      body: JSON.stringify(body),
    });
  return {
    app,
    cred,
    fake,
    tools,
    windows,
    post,
    as(id: string | null) {
      principal = id === null ? null : { id };
    },
    read: async () =>
      (await (await app.request("/api/google/status")).json()) as GoogleSettingsRead,
    check: () => post("/api/google/endpoints/check", {}),
  };
}

describe("the status read", () => {
  test("the Google owner only, private and never stored", async () => {
    const s = settings();
    const owner = await s.app.request("/api/google/status");
    expect(owner.status).toBe(200);
    expect(owner.headers.get("Cache-Control"), "GOOGLE_STATUS_NO_STORE").toBe("private, no-store");
    s.as("eurymachus");
    const other = await s.app.request("/api/google/status");
    expect(other.status, "GOOGLE_STATUS_OWNER_ONLY").toBe(403);
    expect(other.headers.get("Cache-Control")).toBe("private, no-store");
    expect(JSON.stringify(await other.json())).not.toContain(ODYSSEUS);
    s.as(null);
    expect((await s.app.request("/api/google/status")).status).toBe(401);
  });

  test("an owner whose authority lapses while the read runs learns nothing", async () => {
    let asked = 0;
    const s = settings({ authorized: () => asked++ === 0 });
    const answer = await s.app.request("/api/google/status");
    expect(answer.status, "GOOGLE_STATUS_AUTHORITY_REREAD").toBe(403);
    expect(JSON.stringify(await answer.json())).not.toContain(ODYSSEUS);
  });

  test("draws the account, its scopes against the policy, the endpoints, the policy and the voice binding, and never reaches Google", async () => {
    const s = settings();
    const read = await s.read();
    expect(
      {
        requests: s.fake.requests.length,
        tokens: s.cred.asked.tokens,
        invalid: s.cred.asked.invalid,
      },
      "GOOGLE_STATUS_NEVER_REACHES_GOOGLE",
    ).toEqual({ requests: 0, tokens: 0, invalid: 0 });
    expect(read.account, "GOOGLE_STATUS_ACCOUNT").toEqual({
      state: "available",
      reason: null,
      detail: null,
      email: ODYSSEUS,
      connectedAt: "2026-07-06T07:30:00.000Z",
      scopes: [
        { scope: READ, granted: true, needed: true },
        { scope: "openid", granted: true, needed: true },
        { scope: LONG_EMAIL, granted: true, needed: true },
        { scope: WRITE, granted: true, needed: true },
      ],
      write: true,
      policyWrites: true,
      revocation: null,
      disconnect: null,
    });
    expect(read.endpoints, "GOOGLE_STATUS_ENDPOINTS_UNCHECKED").toEqual([
      {
        service: "gmail",
        url: GOOGLE_MCP_ENDPOINTS.gmail,
        state: "unchecked",
        reason: null,
        checkedAt: null,
      },
    ]);
    expect(read.checking).toBe(false);
    expect(read.policy, "GOOGLE_STATUS_POLICY").toMatchObject({
      path: "context/policies/governance.md",
      hash: sha(POLICY),
      valid: true,
      enabled: true,
      services: ["gmail"],
      modes: { read: "allow", reversible: "ask", irreversible: "ask" },
      sendTo: ["self", "*@example.com"],
      hiddenLabels: ["Label_7"],
    });
    expect(read.policy.operations.find((op) => op.id === "gmail.trash")).toEqual({
      id: "gmail.trash",
      base: "irreversible",
      override: "deny",
    });
    expect(read.policy.operations.find((op) => op.id === "gmail.search")).toEqual({
      id: "gmail.search",
      base: "read",
      override: null,
    });
    // The voice binding is the account the voice check looks up, and only the providers a confirmation can name.
    expect(read.voice, "GOOGLE_STATUS_VOICE").toEqual({
      account: ODYSSEUS,
      providers: ["gemini-live", "gpt-live"],
    });
    expect(s.cred.asked.status, "the probe is asked for the policy's account").toEqual([ODYSSEUS]);
  });

  test("a read-only grant under a policy that changes mail misses the write scope; a policy that changes nothing needs none", async () => {
    const s = settings({
      credential: credential({ scopes: [READ, "openid", "email"], writeScope: false }),
    });
    expect((await s.read()).account.scopes, "GOOGLE_STATUS_WRITE_MISSING").toEqual([
      { scope: READ, granted: true, needed: true },
      { scope: "openid", granted: true, needed: true },
      { scope: "email", granted: true, needed: true },
      { scope: WRITE, granted: false, needed: true },
    ]);
    writeFileSync(
      path,
      POLICY.replace(
        "reversible: ask\n    irreversible: ask",
        "reversible: deny\n    irreversible: deny",
      ).replace("    gmail.trash: deny\n", "    gmail.trash: deny\n    gmail.modify: deny\n"),
    );
    const s2 = settings();
    const account = (await s2.read()).account;
    expect(account.policyWrites, "GOOGLE_STATUS_POLICY_WRITES").toBe(false);
    expect(account.scopes!.find((scope) => scope.scope === WRITE)).toEqual({
      scope: WRITE,
      granted: true,
      needed: false,
    });
  });

  test("restricted after Google revoked access: the cause, and still nothing sent", async () => {
    const s = settings({ credential: credential(RESTRICTED) });
    const read = await s.read();
    expect(read.account.revocation, "GOOGLE_STATUS_RESTRICTED_CAUSE").toEqual({
      cause: "refresh_refused",
      at: "2026-07-11T09:14:00.000Z",
      kept: true,
    });
    expect(read.account.state).toBe("unavailable");
    expect(read.account.reason).toBe("revoked");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("the endpoint check", () => {
  test("the Google owner only, strict JSON, and a refused caller sends Google nothing", async () => {
    const s = settings();
    s.as("eurymachus");
    expect((await s.check()).status, "GOOGLE_CHECK_OWNER_ONLY").toBe(403);
    s.as(null);
    expect((await s.check()).status).toBe(401);
    s.as("odysseus");
    expect(
      (await s.post("/api/google/endpoints/check", { service: "gmail" })).status,
      "GOOGLE_CHECK_STRICT",
    ).toBe(400);
    expect((await s.post("/api/google/endpoints/check", {}, "text/plain")).status).toBe(415);
    expect({ requests: s.fake.requests.length, tokens: s.cred.asked.tokens }).toEqual({
      requests: 0,
      tokens: 0,
    });
  });

  test("lists the catalog once and nothing else; the read then shows the answer", async () => {
    const s = settings();
    const answer = await s.check();
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await answer.json()) as GoogleEndpointCheckRead, "GOOGLE_CHECK_ANSWERED").toEqual({
      endpoints: [
        {
          service: "gmail",
          url: GOOGLE_MCP_ENDPOINTS.gmail,
          state: "answered",
          reason: null,
          checkedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONLY_CATALOG",
    ).toEqual(["tools/list"]);
    expect(s.fake.calls, "no tool is called").toEqual([]);
    expect((await s.read()).endpoints[0]!.state).toBe("answered");
  });

  test("an endpoint that refuses, and one that gives no usable answer, are told apart by the host's own reason", async () => {
    const refused = settings({ fake: mcp([{ status: 403 }]) });
    expect(
      ((await (await refused.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "GOOGLE_CHECK_REFUSED",
    ).toMatchObject({
      state: "refused",
      reason: "http_403",
    });
    const down = settings({ fake: mcp([{ status: 503 }, { status: 503 }]) });
    expect(
      ((await (await down.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "GOOGLE_CHECK_NOT_ANSWERED",
    ).toMatchObject({
      state: "not_answered",
      reason: "transient_http",
    });
    // Google's own words never reach the answer: only the host's reason code.
    const garbled = settings({
      fake: mcp([{ result: { error: "Penelope's loom refused the suitors" } }]),
    });
    const body = await (await garbled.check()).text();
    expect(body, "GOOGLE_CHECK_NO_GOOGLE_TEXT").not.toContain("Penelope");
    expect(JSON.parse(body).endpoints[0]).toMatchObject({
      state: "not_answered",
      reason: "catalog_shape",
    });
  });

  test("while the credential is unavailable, nothing is sent and the check refuses with the reason", async () => {
    for (const status of [RESTRICTED, { state: "unavailable", reason: "disconnected" } as const]) {
      const s = settings({ credential: credential(status) });
      const answer = await s.check();
      expect(answer.status, "GOOGLE_CHECK_UNAVAILABLE_REFUSED").toBe(409);
      expect(await answer.json()).toMatchObject({
        code: "google_unavailable",
        reason: status.reason,
      });
      expect(
        { requests: s.fake.requests.length, tokens: s.cred.asked.tokens },
        "GOOGLE_CHECK_UNAVAILABLE_SENDS_NOTHING",
      ).toEqual({ requests: 0, tokens: 0 });
      expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
    }
  });

  test("one check at a time: a second request while one runs joins it and gets its answer", async () => {
    const gate = Promise.withResolvers<void>();
    const s = settings({ fake: mcp([{ wait: gate.promise }]) });
    const first = s.check();
    await until(() => s.fake.active === 1);
    const second = s.check();
    expect((await s.read()).checking, "GOOGLE_CHECK_SHOWS_CHECKING").toBe(true);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await b.json(), "GOOGLE_CHECK_JOINS_RUNNING").toEqual(await a.json());
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONE_AT_A_TIME",
    ).toEqual(["tools/list"]);
    expect((await s.read()).checking).toBe(false);
    // Once it settled, the next check runs again.
    await s.check();
    expect(s.fake.requests).toHaveLength(2);
  });

  test("a policy that names an endpoint twice gets one row and one request for it (review F4)", async () => {
    writeFileSync(path, POLICY.replace("services: [gmail]", "services: [gmail, gmail]"));
    const s = settings();
    const read = await s.read();
    expect(read.policy.valid, "the duplicate is a valid policy").toBe(true);
    expect(read.endpoints, "GOOGLE_STATUS_ONE_ROW_PER_ENDPOINT").toHaveLength(1);
    const answer = (await (await s.check()).json()) as GoogleEndpointCheckRead;
    expect(answer.endpoints, "GOOGLE_CHECK_ONE_ROW_PER_ENDPOINT").toHaveLength(1);
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONE_REQUEST_PER_ENDPOINT",
    ).toEqual(["tools/list"]);
    expect(s.cred.asked.tokens).toBe(1);
  });

  test("every answer is private and never stored, a refused media type included (review F9)", async () => {
    const s = settings();
    for (const url of [
      "/api/google/endpoints/check",
      "/api/google/policy",
      "/api/google/policy/settings-google-1/google-1",
    ]) {
      const answer = await s.post(url, {}, "text/plain");
      expect(answer.status).toBe(415);
      expect(answer.headers.get("Cache-Control"), `GOOGLE_SETTINGS_415_NO_STORE ${url}`).toBe(
        "private, no-store",
      );
    }
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("the endpoint check behind the disconnect fence (review F2)", () => {
  /** A catalog whose first page waits on the wire and names a second page. */
  const paged = (wait: Promise<void>): Step[] => [
    { wait, result: { tools: [], nextCursor: "page-2" } },
    { result: { tools: [] } },
  ];

  test("a raised fence refuses a check before it asks for a token, though the credential is still available", async () => {
    // As after a disconnect whose kept record failed (`keepDisconnect()` answered `failed`): the fence stands, the
    // credential still answers available, and only the fence keeps Google closed.
    const s = settings();
    await s.tools.fence();
    const answer = await s.check();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_FENCED_SENDS_NOTHING",
    ).toEqual({ tokens: 0, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_FENCED_REFUSED").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_FENCED_REFUSED").toMatchObject({
      code: "google_unavailable",
      reason: "disconnected",
    });
    expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
  });

  test("a fence raised while a check runs aborts it: nothing more is asked for or sent, and nothing is kept", async () => {
    const gate = Promise.withResolvers<void>();
    const s = settings({ fake: mcp(paged(gate.promise)) });
    const pending = s.check();
    await until(() => s.fake.active === 1, "the first catalog page on the wire");
    const atFence = { tokens: s.cred.asked.tokens, requests: s.fake.requests.length };
    await s.tools.fence();
    gate.resolve();
    const answer = await pending;
    await s.fake.whenIdle();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT",
    ).toEqual(atFence);
    expect(answer.status, "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT").toMatchObject({
      code: "google_unavailable",
      reason: "disconnected",
    });
    expect(atFence, "only the request already on the wire").toEqual({ tokens: 1, requests: 1 });
    expect((await s.read()).endpoints[0]!.state, "GOOGLE_CHECK_FENCED_RECORDS_NOTHING").toBe(
      "unchecked",
    );
  });

  test("host shutdown aborts a running check, and a check asked for afterwards sends nothing", async () => {
    const gate = Promise.withResolvers<void>();
    const shutdown = new AbortController();
    const s = settings({ fake: mcp(paged(gate.promise)), shutdown: shutdown.signal });
    const pending = s.check();
    await until(() => s.fake.active === 1, "the first catalog page on the wire");
    const atShutdown = { tokens: s.cred.asked.tokens, requests: s.fake.requests.length };
    shutdown.abort(new Error("Server shutting down"));
    gate.resolve();
    const answer = await pending;
    await s.fake.whenIdle();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_SHUTDOWN_ABORTS",
    ).toEqual(atShutdown);
    expect(answer.status, "GOOGLE_CHECK_SHUTDOWN_ABORTS").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_SHUTDOWN_ABORTS").toMatchObject({
      code: "google_unavailable",
      reason: "shutting_down",
    });
    const later = await s.check();
    expect(later.status, "GOOGLE_CHECK_AFTER_SHUTDOWN_SENDS_NOTHING").toBe(409);
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AFTER_SHUTDOWN_SENDS_NOTHING",
    ).toEqual(atShutdown);
  });
});

describe("authority is current at dispatch (review F3)", () => {
  test("an owner revoked while the check's body streams: the checker never runs", async () => {
    let owner = true,
      asked = 0;
    const s = settings({
      authorized: (id) => {
        asked++;
        return owner && id === "odysseus";
      },
    });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const pending = s.app.request("/api/google/endpoints/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        },
      }),
      duplex: "half",
    } as RequestInit);
    await until(() => asked > 0, "the owner check at entry");
    owner = false;
    body.enqueue(new TextEncoder().encode("{}"));
    body.close();
    const answer = await pending;
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AFTER_BODY").toBe(403);
    expect(
      {
        status: s.cred.asked.status.length,
        tokens: s.cred.asked.tokens,
        requests: s.fake.requests.length,
      },
      "GOOGLE_CHECK_AUTHORITY_AFTER_BODY",
    ).toEqual({ status: 0, tokens: 0, requests: 0 });
  });

  test("an owner revoked while the check reads the credential: no token is asked for and nothing is sent", async () => {
    let owner = true;
    const s = settings({ authorized: (id) => owner && id === "odysseus" });
    const release = s.cred.hold();
    const pending = s.check();
    await until(() => s.cred.asked.status.length > 0, "the check's credential read");
    owner = false;
    release();
    const answer = await pending;
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AUTHORITY_AT_DISPATCH",
    ).toEqual({ tokens: 0, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AT_DISPATCH").toBe(403);
    owner = true;
    expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
  });

  test("an owner revoked while the request's token loads: the request never leaves", async () => {
    let owner = true;
    const s = settings({ authorized: (id) => owner && id === "odysseus" });
    const release = s.cred.holdToken();
    const pending = s.check();
    await until(() => s.cred.asked.tokens > 0, "the request's token");
    owner = false;
    release();
    const answer = await pending;
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AUTHORITY_AT_SEND",
    ).toEqual({ tokens: 1, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AT_SEND").toBe(403);
    owner = true;
    expect((await s.read()).endpoints[0]!.state, "GOOGLE_CHECK_LOST_AUTHORITY_KEEPS_NOTHING").toBe(
      "unchecked",
    );
  });

  test("an owner revoked while a policy body streams proposes and decides nothing", async () => {
    const calls: string[] = [];
    let owner = true,
      asked = 0;
    const s = settings({
      authorized: (id) => {
        asked++;
        return owner && id === "odysseus";
      },
      edits: {
        propose: async () => {
          calls.push("propose");
          throw new Error("never proposed");
        },
        decide: async () => {
          calls.push("decide");
          throw new Error("never decided");
        },
      },
    });
    for (const [url, json, label] of [
      [
        "/api/google/policy",
        { edit: { send_to: [] }, baseHash: sha(POLICY) },
        "GOOGLE_POLICY_AUTHORITY_AFTER_BODY",
      ],
      [
        "/api/google/policy/settings-google-1/google-1",
        { approve: true },
        "GOOGLE_POLICY_DECIDE_AUTHORITY_AFTER_BODY",
      ],
    ] as const) {
      owner = true;
      asked = 0;
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const pending = s.app.request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
          },
        }),
        duplex: "half",
      } as RequestInit);
      await until(() => asked > 0, "the owner check at entry");
      owner = false;
      body.enqueue(new TextEncoder().encode(JSON.stringify(json)));
      body.close();
      const answer = await pending;
      expect(calls, label).toEqual([]);
      expect(answer.status, label).toBe(403);
    }
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });
});

describe("policy edits", () => {
  test("each edit replaces exactly its key; every other byte, comment and key stays", () => {
    const modes = editGooglePolicy(POLICY, {
      modes: { read: "deny", reversible: "allow", irreversible: "ask" },
    });
    expect(modes.split("google:")[0]).toBe(POLICY.split("google:")[0]);
    expect(modes, "GOOGLE_EDIT_KEEPS_OTHER_KEYS").toContain(
      "# Providers stay with the household.\nproviders: []\n---\nOdysseus decides what leaves Ithaca.\n",
    );
    const parse = (text: string) => {
      const parsed = parseGovernancePolicy(Buffer.from(text));
      expect(parsed.ok).toBe(true);
      return parsed.effective.google;
    };
    expect(parse(modes).modes, "GOOGLE_EDIT_MODES").toEqual({
      read: "deny",
      reversible: "allow",
      irreversible: "ask",
    });
    expect(parse(modes).gmail.send_to).toEqual(["self", "*@example.com"]);
    const operations = parse(editGooglePolicy(POLICY, { operations: { "gmail.modify": "allow" } }));
    expect(operations.operations, "GOOGLE_EDIT_OPERATIONS").toEqual({ "gmail.modify": "allow" });
    expect(
      editGooglePolicy(POLICY, { operations: {} }),
      "an empty map removes the key",
    ).not.toContain("operations:");
    const sendTo = parse(editGooglePolicy(POLICY, { send_to: ["self", "penelope@example.com"] }));
    expect(sendTo.gmail, "GOOGLE_EDIT_SEND_TO").toMatchObject({
      send_to: ["self", "penelope@example.com"],
      hidden_labels: ["Label_7"],
    });
    const hidden = parse(editGooglePolicy(POLICY, { hidden_labels: [] }));
    expect(hidden.gmail, "GOOGLE_EDIT_HIDDEN_LABELS").toMatchObject({
      send_to: ["self", "*@example.com"],
      hidden_labels: [],
    });
    expect(
      () => editGooglePolicy(POLICY, { hidden_labels: ["Label_7"] }),
      "GOOGLE_EDIT_UNCHANGED",
    ).toThrow(GoogleSettingsError);
    // A policy with no google block gains one.
    expect(
      parse(editGooglePolicy("---\nschema_version: 1\n---\n", { send_to: ["self"] })).gmail.send_to,
    ).toEqual(["self"]);
  });

  test("the route is the Google owner's, strict, and refuses what the policy schema refuses", async () => {
    const s = settings();
    const propose = (body: unknown) => s.post("/api/google/policy", body);
    const base = sha(POLICY);
    s.as("eurymachus");
    expect(
      (await propose({ edit: { send_to: [] }, baseHash: base })).status,
      "GOOGLE_POLICY_OWNER_ONLY",
    ).toBe(403);
    s.as("odysseus");
    for (const edit of [
      { send_to: [], hidden_labels: [] },
      { modes: { read: "ask", reversible: "ask", irreversible: "ask" } },
      { modes: { read: "allow", reversible: "ask" } },
      { operations: { "gmail.draft.send": "allow" } },
      { operations: { "gmail.unknown": "deny" } },
      { send_to: ["Penelope <penelope@example.com>"] },
      { hidden_labels: ["Suitors"] },
      { limits: { items_per_call: 1 } },
    ])
      expect(
        (await propose({ edit, baseHash: base })).status,
        `GOOGLE_POLICY_STRICT ${JSON.stringify(edit)}`,
      ).toBe(400);
    expect((await propose({ edit: { send_to: [] }, baseHash: base, extra: 1 })).status).toBe(400);
    expect((await propose({ edit: { send_to: [] }, baseHash: "older" })).status).toBe(400);
    const stale = await propose({ edit: { send_to: [] }, baseHash: sha("older") });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale" });
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  test("a control proposes the complete file for review; nothing is written until the owner approves it", async () => {
    const s = settings();
    const answer = await s.post("/api/google/policy", {
      edit: { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
      baseHash: sha(POLICY),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    const proposal = (await answer.json()) as GooglePolicyProposalRead;
    expect(proposal.review.state).toBe("pending");
    expect(proposal.review.sections, "GOOGLE_POLICY_REVIEW_NAMES_ONLY_THE_CHANGE").toEqual([
      "google.modes.reversible",
    ]);
    expect(proposal.review.frontmatterDiff).toContain("+     reversible: allow");
    expect(proposal.review.rationale).toBe(
      "Settings: set Google reads to Allow, reversible changes to Allow and irreversible changes to Ask.",
    );
    expect(readFileSync(path, "utf8"), "GOOGLE_POLICY_NO_EARLY_APPLY").toBe(POLICY);
    expect(s.windows).toEqual([]);
    s.as("eurymachus");
    expect(
      (
        await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
          approve: true,
        })
      ).status,
      "GOOGLE_POLICY_DECIDE_OWNER_ONLY",
    ).toBe(403);
    s.as("odysseus");
    expect(
      (
        await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
          approve: "yes",
        })
      ).status,
    ).toBe(400);
    const decided = await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
      approve: true,
    });
    expect((await decided.json()).state).toBe("updated");
    expect(
      parseGovernancePolicy(readFileSync(path)).effective.google.modes,
      "GOOGLE_POLICY_APPROVED_WRITES",
    ).toEqual({
      read: "allow",
      reversible: "allow",
      irreversible: "ask",
    });
    expect(s.windows).toEqual([proposal.turn_id]);
    // The read now shows the approved policy.
    expect((await s.read()).policy.modes.reversible).toBe("allow");
  });

  test("the edit schema offers each class only the modes the policy schema allows", () => {
    expect(GOOGLE_CLASS_MODES).toEqual({
      read: ["deny", "allow"],
      reversible: ["deny", "ask", "allow"],
      irreversible: ["deny", "ask"],
    });
  });
});

describe("the voice training confirmation", () => {
  function voice(
    options: {
      account?: string | null | (() => string | null);
      status?: Partial<GoogleAvailabilityStatus>;
      withVoice?: boolean;
      authorized?: (id: string) => boolean;
    } = {},
  ) {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    const store = createGoogleTrainingConfirmations(db);
    const cred = credential(options.status);
    const policyAccount = () =>
      typeof options.account === "function"
        ? options.account()
        : options.account === undefined
          ? "odysseus@Example.COM"
          : options.account;
    let principal: { id: string } | null = { id: "odysseus" };
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      if (principal) c.set("principal", principal as never);
      await next();
    });
    app.route(
      "/api",
      createGoogleTrainingConfirmationRoutes({
        brainId: BRAIN,
        store,
        authorized: options.authorized ?? ((id) => id === "odysseus"),
        ...(options.withVoice === false
          ? {}
          : {
              voice: {
                account: policyAccount,
                status: (expected: string) => cred.status(expected),
                now: () => NOW,
              },
            }),
      }),
    );
    const give = (body: unknown) =>
      app.request("/api/google/training-confirmations/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const withdraw = (id: string) =>
      app.request("/api/google/training-confirmations/withdraw", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
    return {
      store,
      cred,
      give,
      withdraw,
      as(id: string | null) {
        principal = id === null ? null : { id };
      },
      confirmed: (provider: string, account = ODYSSEUS) =>
        googleVoiceConfirmed(store, BRAIN, provider, account),
    };
  }
  const GPT = { recipient: { kind: "voice", provider: "gpt-live" }, account: ODYSSEUS };

  test("records the row the warning card records, for the policy's account; withdrawing it applies to the next voice check", async () => {
    const v = voice();
    const answer = await v.give({ ...GPT, account: "odysseus@EXAMPLE.com" });
    expect(answer.status, "VOICE_CONFIRM_RECORDS_ROW").toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    const { confirmation } = (await answer.json()) as {
      confirmation: ReturnType<typeof v.store.list>[number];
    };
    expect(confirmation, "VOICE_CONFIRM_RECORDS_ROW").toEqual({
      id: expect.any(String),
      recipient: { kind: "voice", provider: "gpt-live" },
      account: ODYSSEUS,
      confirmedAt: NOW,
    });
    expect(v.store.list(BRAIN)).toEqual([confirmation]);
    expect(v.cred.asked.status, "VOICE_CONFIRM_STATUS_NAMES_POLICY_ACCOUNT").toEqual([ODYSSEUS]);
    expect(v.confirmed("gpt-live"), "VOICE_CONFIRM_SEEN_BY_VOICE_CHECK").toBe(true);
    expect(v.confirmed("gemini-live"), "another provider stays unconfirmed").toBe(false);
    expect(await (await v.withdraw(confirmation.id)).json()).toEqual({ withdrawn: true });
    expect(v.confirmed("gpt-live"), "VOICE_WITHDRAWAL_SEEN_BY_VOICE_CHECK").toBe(false);
  });

  test("the Google owner only, and strict JSON", async () => {
    const v = voice();
    v.as("eurymachus");
    expect((await v.give(GPT)).status, "VOICE_CONFIRM_OWNER_ONLY").toBe(403);
    v.as(null);
    expect((await v.give(GPT)).status).toBe(401);
    v.as("odysseus");
    for (const body of [
      { ...GPT, extra: true },
      { recipient: { kind: "voice", provider: "ithaca-voice" }, account: ODYSSEUS },
      { recipient: { kind: "voice", provider: "gpt-live", extra: 1 }, account: ODYSSEUS },
      { recipient: { kind: "voice", provider: "gpt-live" } },
    ]) {
      const answer = await v.give(body);
      expect(answer.status, `VOICE_CONFIRM_STRICT ${JSON.stringify(body)}`).toBe(400);
      expect(await answer.json()).toMatchObject({ code: "invalid" });
    }
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("an owner whose authority lapses before the row is written records nothing", async () => {
    let asked = 0;
    const v = voice({ authorized: () => asked++ === 0 });
    const answer = await v.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_AUTHORITY_REREAD").toBe(403);
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("refuses a model recipient: model confirmations come only from the warning card", async () => {
    const v = voice();
    const answer = await v.give({
      recipient: {
        kind: "model",
        backend: "claude",
        origin: "https://api.anthropic.com",
        billing: "subscription",
        vendor: "anthropic",
      },
      account: ODYSSEUS,
    });
    expect(answer.status, "VOICE_CONFIRM_REFUSES_MODEL").toBe(400);
    expect(await answer.json(), "VOICE_CONFIRM_REFUSES_MODEL").toMatchObject({
      code: "model_recipient",
    });
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("binds the confirmation to the policy's account", async () => {
    const other = await voice().give({ ...GPT, account: "telemachus@example.com" });
    expect(other.status, "VOICE_CONFIRM_ACCOUNT_BINDING").toBe(409);
    expect(await other.json(), "VOICE_CONFIRM_ACCOUNT_BINDING").toMatchObject({
      code: "account_mismatch",
    });
    const none = voice({ account: null });
    const answer = await none.give(GPT);
    expect(answer.status, "a policy with no account confirms nothing").toBe(409);
    expect(none.store.list(BRAIN)).toEqual([]);
  });

  test("refuses while Google is restricted or disconnected", async () => {
    const restricted = voice({ status: RESTRICTED });
    const answer = await restricted.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_REFUSES_RESTRICTED").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_REFUSES_RESTRICTED").toMatchObject({
      code: "google_restricted",
      reason: "revoked",
    });
    expect(restricted.store.list(BRAIN)).toEqual([]);
    for (const status of [
      {
        state: "unavailable",
        reason: "disconnected",
        disconnect: { phase: "ended", cause: null, at: null },
      },
      {
        state: "unavailable",
        reason: "token_missing",
        account: null,
        scopes: null,
        writeScope: null,
      },
    ] as const) {
      const v = voice({ status });
      const refused = await v.give(GPT);
      expect(refused.status, "VOICE_CONFIRM_REFUSES_DISCONNECTED").toBe(409);
      expect(await refused.json(), "VOICE_CONFIRM_REFUSES_DISCONNECTED").toMatchObject({
        code: "google_disconnected",
        reason: status.reason,
      });
      expect(v.store.list(BRAIN)).toEqual([]);
    }
  });

  test("refuses whenever the credential is not available, with the credential's own reason (review F1)", async () => {
    for (const reason of ["connect_incomplete", "token_unreadable"] as const) {
      const v = voice({ status: { state: "unavailable", reason, detail: "Not yet." } });
      const answer = await v.give(GPT);
      expect(answer.status, `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toBe(409);
      expect(await answer.json(), `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toMatchObject({
        code: "google_unavailable",
        reason,
      });
      expect(v.store.list(BRAIN), `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toEqual([]);
    }
  });

  test("records only for the connected account the policy names (review F1)", async () => {
    // The credential answers for another connected account, as one that does not check the expected account would.
    const other = voice({
      status: { account: { email: "telemachus@example.com", subject: "ithaca-2" } },
    });
    const answer = await other.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_CONNECTED_ACCOUNT").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_CONNECTED_ACCOUNT").toMatchObject({
      code: "account_mismatch",
    });
    expect(other.store.list(BRAIN), "VOICE_CONFIRM_CONNECTED_ACCOUNT").toEqual([]);
    // The credential's own check against the policy's account refused it.
    const refused = voice({
      status: {
        state: "unavailable",
        reason: "account_mismatch",
        account: { email: "telemachus@example.com", subject: "ithaca-2" },
      },
    });
    const mismatch = await refused.give(GPT);
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json(), "VOICE_CONFIRM_CREDENTIAL_ACCOUNT_MISMATCH").toMatchObject({
      code: "account_mismatch",
    });
    expect(refused.store.list(BRAIN)).toEqual([]);
  });

  test("a policy that names another account while the credential is read records nothing (review F1)", async () => {
    let account = "odysseus@Example.COM";
    const v = voice({ account: () => account });
    const release = v.cred.hold();
    const pending = v.give(GPT);
    await until(() => v.cred.asked.status.length > 0, "the credential read");
    account = "telemachus@example.com";
    release();
    const answer = await pending;
    expect(answer.status, "VOICE_CONFIRM_BINDING_REREAD").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_BINDING_REREAD").toMatchObject({
      code: "account_mismatch",
    });
    expect(v.store.list(BRAIN), "VOICE_CONFIRM_BINDING_REREAD").toEqual([]);
  });

  test("without the voice checks the route is not there", async () => {
    const answer = await voice({ withVoice: false }).give(GPT);
    expect(answer.status).toBe(404);
  });
});
