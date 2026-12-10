/**
 * Subscription and current-model web search through host-owned Pi auth
 * (#3688): the real Pi backend's model access, the production broker and the
 * real executor running the pinned extension. The turn's admitted model is a
 * fictional ChatGPT/Codex login in a host Pi agent directory; its endpoint
 * and token service are one Odysseus loopback server, reached through the
 * host's lowest fetch method, as the inference relay's own tests do. No real
 * login, key or paid inference is involved.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebModelAccess } from "@schlessera/brain-ui-sdk/tool-contracts";
import { piWebModelAccess } from "../../ui-backend-pi/src/host-inference.js";
import * as piInternal from "../../ui-backend-pi/src/internal.js";
import type { WebBroker, WebReceipt } from "../src/web-tools/broker.js";
import { createHostWebTools } from "../src/web-tools/host.js";
import { createWebAccess } from "../src/ws/bridge-capabilities/web.js";
import { until } from "../../../tests/helpers/until";

const jwt = (account: string, label: string) =>
  [
    '{"alg":"none"}',
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }),
  ]
    .map((part) => Buffer.from(part).toString("base64").replace(/=+$/, ""))
    .join(".") + `.${label}`;
/** Fictional host-only login material; none of it may appear outside the host. */
const SECRETS = {
  access: jwt("odysseus-account", "odysseus-stale-signature"),
  refreshed: jwt("odysseus-account-refreshed", "odysseus-refreshed-signature"),
  refresh: "odysseus-host-refresh-token",
  rotated: "odysseus-rotated-refresh-token",
};
const MODEL = "gpt-6-luna";

let root: string,
  brain: string,
  agentDir: string,
  hostConfig: string,
  stateRoot: string,
  broker: WebBroker | undefined;
let upstream: ReturnType<typeof Bun.serve>, nativeFetch: typeof fetch;
let refreshes: number, refreshFails: boolean, slow: boolean, aborted: number;
let largeResponse = false;
let requests: Array<{
  path: string;
  authorization: string | null;
  account: string | null;
  model: unknown;
}>;
let receipts: WebReceipt[],
  egress: import("@schlessera/brain-host-runtime/internal").EgressRecord[];
/** Everything the executor process could hold while it served a request: its files, environment and argv. */
let executorView: string[];

function executorPids(): number[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(stateRoot);
      } catch {
        return false;
      }
    });
}
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    try {
      return statSync(path).isDirectory()
        ? filesUnder(path)
        : statSync(path).isFile()
          ? [readFileSync(path, "latin1")]
          : [];
    } catch {
      return [];
    }
  });
}
function observeExecutor(): void {
  executorView.push(...filesUnder(stateRoot));
  for (const pid of executorPids())
    for (const part of ["environ", "cmdline"]) {
      try {
        executorView.push(readFileSync(`/proc/${pid}/${part}`, "latin1"));
      } catch {
        /* Gone. */
      }
    }
}

function writeLogin(auth: Record<string, unknown> | undefined): void {
  rmSync(join(agentDir, "auth.json"), { force: true });
  if (auth) writeFileSync(join(agentDir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
}
const login = (expires: number) => ({
  "openai-codex": {
    type: "oauth",
    access: SECRETS.access,
    refresh: SECRETS.refresh,
    expires,
    accountId: "odysseus-account",
  },
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-web-subscription-"));
  brain = join(root, "brain");
  agentDir = join(root, "agent");
  stateRoot = join(root, "executor-state");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(agentDir);
  mkdirSync(join(root, "host"));
  largeResponse = false;
  refreshes = 0;
  refreshFails = false;
  slow = false;
  aborted = 0;
  requests = [];
  receipts = [];
  egress = [];
  executorView = [];
  lentInto = [];
  writeLogin(login(1));
  hostConfig = join(root, "host", "web-search.json");
  writeFileSync(
    hostConfig,
    JSON.stringify({
      searchRouting: { providers: ["openai"], fallbackOn: ["transient"] },
      ssrf: { allowRanges: ["127.0.0.0/8"] },
    }),
  );
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        refreshes++;
        const form = new URLSearchParams(await request.text());
        if (refreshFails || form.get("refresh_token") !== SECRETS.refresh)
          return new Response("unknown refresh token", { status: 400 });
        return Response.json({
          access_token: SECRETS.refreshed,
          refresh_token: SECRETS.rotated,
          expires_in: 3600,
        });
      }
      observeExecutor();
      const body = (await request.json()) as { model?: unknown };
      requests.push({
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        account: request.headers.get("chatgpt-account-id"),
        model: body.model,
      });
      if (slow) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20_000);
          request.signal.addEventListener(
            "abort",
            () => {
              aborted++;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
      return Response.json({
        output: [
          {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: {
              type: "search",
              query: "Odysseus raft",
              sources: [{ type: "url", url: "https://ithaca.example/log" }],
            },
          },
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: largeResponse ? "Ithaca ".repeat(16000) : "The raft reaches Ithaca at dawn.",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://ithaca.example/log",
                    title: "Ithaca harbour log",
                    start_index: 0,
                    end_index: 31,
                  },
                ],
              },
            ],
          },
        ],
      });
    },
  });
  // The host's lowest fetch method: the first-party origins reach the loopback fixture.
  nativeFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(
        typeof input === "string" || input instanceof URL ? String(input) : input.url,
      );
      if (!["https://chatgpt.com", "https://auth.openai.com"].includes(target.origin))
        return nativeFetch(input, init);
      const local = new URL(upstream.url);
      local.pathname = target.pathname;
      local.search = target.search;
      return nativeFetch(local, init);
    },
    { preconnect: nativeFetch.preconnect },
  ) as typeof fetch;
});
afterEach(async () => {
  await broker?.close();
  broker = undefined;
  globalThis.fetch = nativeFetch;
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function startBroker(extra: Partial<Parameters<typeof createHostWebTools>[0]> = {}): WebBroker {
  return (broker = createHostWebTools({
    module: piInternal,
    root: stateRoot,
    hostConfigPath: () => hostConfig,
    env: {},
    runtime: process.execPath,
    path: process.env.PATH!,
    onReceipt: (receipt) => receipts.push(receipt),
    limits: { callDeadlineMs: 25_000 },
    // The relayed endpoint is admitted at its own name; the fixture answers for it on loopback.
    lookup: async (host) => {
      if (host === "chatgpt.com") return [{ address: "127.0.0.1", family: 4 }];
      throw new Error(`ENOTFOUND ${host}`);
    },
    egressPorts: [443],
    onEgress: (record) => egress.push(record),
    ...extra,
  }));
}

/** The egress directories the turn's model was lent into, to see its relay stop. */
let lentInto: string[] = [];
/** What the turn's own relay reported for the Codex login (#5550): the web model is bound to it. */
const PRIMARY = { origin: "https://chatgpt.com", billing: "subscription" } as const;
const turnModel = (
  modelId = MODEL,
  primary: { origin: string; billing: "subscription" | "api" } = PRIMARY,
): WebModelAccess => {
  const access = piWebModelAccess({
    provider: "openai-codex",
    modelId,
    agentDir,
    brainPath: brain,
    primary,
    environment: {},
  });
  return {
    ...access,
    open: (egress, signal) => {
      lentInto.push(egress.dir);
      return access.open(egress, signal);
    },
  };
};

function recordingBudgets() {
  const attempts: Array<{ turnId: string; host: string }> = [];
  return {
    attempts,
    budgets: {
      providerAdmission: async () => undefined,
      observeWebProvider: async (turnId: string, attempt: { host: string }) => {
        attempts.push({ turnId, host: attempt.host });
        return undefined;
      },
    },
  };
}

async function search(
  model: WebModelAccess | undefined,
  options: {
    providers?: unknown[];
    exposures?: unknown[];
    budgets?: unknown;
    signal?: AbortSignal;
    /** The turn's check for the Google results its conversation holds (#5547), on a host that keeps one. */
    gate?: { admit(): Promise<string | null>; holds(): string | null };
  } = {},
) {
  const controller = new AbortController();
  options.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  const host = {
    webTools: broker,
    ...(options.exposures ? { governedTurns: { exposures: async () => options.exposures } } : {}),
    ...(options.budgets ? { budgets: options.budgets } : {}),
    ...(options.gate ? { googleHistory: {} } : {}),
  };
  const web = createWebAccess(
    {
      host,
      turn: { sessionId: "s-ithaca" },
      turnId: "turn-ithaca",
      principalId: "p-penelope",
      signal: controller.signal,
      backendId: "pi",
      workerProfile: { origin: "interactive", actualProfile: "governed" },
      current: () => !controller.signal.aborted,
      recordingAvailable: () => true,
    } as never,
    { collectedSessionId: "s-ithaca" },
    { policy: { hash: "rev-odyssey", policy: { providers: options.providers ?? [] } } } as never,
    undefined,
    options.gate ? () => options.gate : undefined,
  );
  return web.webAccess!({
    tool: "web_search",
    input: { query: "Odysseus raft" },
    toolCallId: `call-${Math.random().toString(36).slice(2)}`,
    ...(model ? { model } : {}),
  });
}

/** No login material outside the host: not in the executor's files, environment or argv, nor in anything returned. */
function credentialStaysOnHost(envelope: unknown): void {
  const seen = [...executorView, JSON.stringify(envelope), JSON.stringify(egress)].join("\n");
  for (const [name, secret] of Object.entries(SECRETS))
    expect(seen.includes(secret), `WEB_SUBSCRIPTION_${name.toUpperCase()}_NEVER_LEAVES_HOST`).toBe(
      false,
    );
  expect(seen.includes("odysseus-account"), "WEB_SUBSCRIPTION_ACCOUNT_NEVER_LEAVES_HOST").toBe(
    false,
  );
}

test("subscription search runs on the turn's admitted login: the host refreshes it, and only a placeholder reaches the executor", async () => {
  startBroker();
  const { attempts, budgets } = recordingBudgets();
  const envelope = await search(turnModel(), { budgets });
  expect(envelope, "WEB_SUBSCRIPTION_SEARCH_SUCCEEDS").toMatchObject({
    ok: true,
    tool: "web_search",
  });
  expect((envelope as { text: string }).text, "WEB_SUBSCRIPTION_PROVIDER_RESULT").toContain(
    "The raft reaches Ithaca at dawn.",
  );
  expect(requests, "WEB_SUBSCRIPTION_HOST_CREDENTIAL_REACHES_PROVIDER").toEqual([
    {
      path: "/backend-api/codex/responses",
      authorization: `Bearer ${SECRETS.refreshed}`,
      account: "odysseus-account-refreshed",
      model: MODEL,
    },
  ]);
  expect(refreshes, "WEB_SUBSCRIPTION_REFRESHED_ON_HOST").toBe(1);
  const stored = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))["openai-codex"];
  expect(stored, "WEB_SUBSCRIPTION_ROTATION_WRITTEN_ON_HOST").toMatchObject({
    access: SECRETS.refreshed,
    refresh: SECRETS.rotated,
  });
  expect(executorView.length, "WEB_SUBSCRIPTION_EXECUTOR_OBSERVED").toBeGreaterThan(0);
  credentialStaysOnHost(envelope);
  // The relayed request met the executor route's per-call admission and was counted for the turn.
  expect(
    egress.filter((record) => record.host === "chatgpt.com").map((record) => record.outcome),
    "WEB_SUBSCRIPTION_ON_EXECUTOR_ROUTE",
  ).toEqual(["completed"]);
  expect(attempts, "WEB_SUBSCRIPTION_COUNTED_FOR_TURN").toEqual([
    { turnId: "turn-ithaca", host: "chatgpt.com" },
  ]);
}, 60_000);

test("current-model search uses exactly the admitted model", async () => {
  writeFileSync(
    hostConfig,
    JSON.stringify({
      searchRouting: { providers: ["openai"], fallbackOn: ["transient"], useCurrentModel: true },
      ssrf: { allowRanges: ["127.0.0.0/8"] },
    }),
  );
  writeLogin(login(Date.now() + 3_600_000));
  startBroker();
  const envelope = await search(turnModel("gpt-6-sol"));
  expect(envelope, "WEB_CURRENT_MODEL_SEARCH_SUCCEEDS").toMatchObject({ ok: true });
  expect(
    requests.map((request) => request.model),
    "WEB_CURRENT_MODEL_IS_ADMITTED_MODEL",
  ).toEqual(["gpt-6-sol"]);
  expect(refreshes, "a valid login is not refreshed").toBe(0);
  credentialStaysOnHost(envelope);
}, 60_000);

test("a search for another model than the admitted one is refused before anything is sent", async () => {
  writeFileSync(
    hostConfig,
    JSON.stringify({
      searchRouting: { providers: ["openai"], fallbackOn: ["transient"] },
      openaiSearchModel: "gpt-6-sol",
      ssrf: { allowRanges: ["127.0.0.0/8"] },
    }),
  );
  startBroker();
  const envelope = await search(turnModel());
  expect(envelope.ok, "WEB_MODEL_MISMATCH_REFUSED").toBe(false);
  expect(JSON.stringify(envelope), "WEB_MODEL_MISMATCH_NAMES_ADMITTED_MODEL").toContain(
    `admitted for openai-codex/${MODEL} only`,
  );
  expect(requests, "WEB_MODEL_MISMATCH_NOTHING_SENT").toEqual([]);
}, 60_000);

// #5550: the lent model is always bound to what the turn's own relay reported, whatever the provider folders:
// a configuration that now routes the login to another authorized origin, or a credential of another class,
// is another recipient than the one the turn's Google training confirmation named.
test("a web-model search refuses when pi now routes the turn's model to another origin than its relay reported (#5550)", async () => {
  const previous = process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS;
  process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = `openai-codex=${upstream.url.origin}`;
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: { "openai-codex": { baseUrl: `${upstream.url.origin}/backend-api` } },
    }),
  );
  try {
    startBroker();
    const envelope = await search(turnModel());
    expect(JSON.stringify(envelope), "WEB_MODEL_BOUND_TO_RELAY_ORIGIN").toContain(
      `now reaches ${upstream.url.origin}, not https://chatgpt.com`,
    );
    expect(envelope.ok).toBe(false);
    expect(requests, "WEB_MODEL_MOVED_ORIGIN_SENDS_NOTHING").toEqual([]);
    expect(refreshes, "no credential was read for it").toBe(0);
  } finally {
    if (previous === undefined) delete process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS;
    else process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = previous;
  }
}, 60_000);

test("a web-model search refuses a credential of another class than the turn's relay holds (#5550)", async () => {
  startBroker();
  const envelope = await search(
    turnModel(MODEL, { origin: "https://chatgpt.com", billing: "api" }),
  );
  expect(JSON.stringify(envelope), "WEB_MODEL_BOUND_TO_RELAY_BILLING").toContain(
    "not the api credential",
  );
  expect(envelope.ok).toBe(false);
  expect(requests, "WEB_MODEL_OTHER_CLASS_SENDS_NOTHING").toEqual([]);
}, 60_000);

test("a missing login, or an expired one the host cannot refresh, refuses honestly with nothing sent", async () => {
  startBroker();
  writeLogin(undefined);
  const missing = await search(turnModel());
  expect(missing, "WEB_SUBSCRIPTION_MISSING_LOGIN_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  expect(JSON.stringify(missing)).toContain("no credential for openai-codex");
  writeLogin(login(1));
  refreshFails = true;
  const expired = await search(turnModel());
  expect(expired.ok, "WEB_SUBSCRIPTION_EXPIRED_LOGIN_REFUSED").toBe(false);
  expect(refreshes, "the refresh was tried on the host").toBeGreaterThan(0);
  expect(requests, "WEB_SUBSCRIPTION_NOTHING_SENT_WITHOUT_CREDENTIAL").toEqual([]);
  expect(
    JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))["openai-codex"].refresh,
    "a failed refresh changes nothing",
  ).toBe(SECRETS.refresh);
}, 60_000);

test("without the turn's model the executor has no Pi login to search with", async () => {
  startBroker();
  const envelope = await search(undefined);
  expect(envelope.ok, "WEB_NO_MODEL_NO_SUBSCRIPTION").toBe(false);
  expect(requests, "WEB_NO_MODEL_NOTHING_SENT").toEqual([]);
  expect(refreshes).toBe(0);
}, 60_000);

test("data routing applies to the relayed model's recipient", async () => {
  startBroker();
  const envelope = await search(turnModel(), {
    providers: [{ paths: ["notes/**"], allow: ["anthropic"] }],
    exposures: [{ recipient: "anthropic", visible: ["notes"], hidden: [] }],
  });
  expect(envelope, "WEB_SUBSCRIPTION_ROUTING_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied" },
  });
  expect(requests, "WEB_SUBSCRIPTION_ROUTING_NOTHING_SENT").toEqual([]);
}, 60_000);

test("a cancelled subscription search stops the relayed request and stops the relay", async () => {
  startBroker();
  slow = true;
  const controller = new AbortController();
  const pending = search(turnModel(), { signal: controller.signal });
  await until(() => requests.length > 0, "WEB_SUBSCRIPTION_REQUEST_STARTED", 10_000);
  expect(requests.length, "WEB_SUBSCRIPTION_REQUEST_STARTED").toBe(1);
  controller.abort();
  const envelope = await pending;
  expect(envelope.ok, "WEB_SUBSCRIPTION_CANCEL_SETTLES").toBe(false);
  await until(() => aborted > 0, "WEB_SUBSCRIPTION_CANCEL_REACHES_PROVIDER", 2_000);
  expect(aborted, "WEB_SUBSCRIPTION_CANCEL_REACHES_PROVIDER").toBe(1);
  // The relay's socket is gone from the executor's route once the turn's call is done.
  expect(lentInto).toHaveLength(1);
  const link = join(lentInto[0]!, "inference.sock");
  await until(() => !existsSync(link), "WEB_SUBSCRIPTION_RELAY_STOPPED", 2_000);
  expect(existsSync(link), "WEB_SUBSCRIPTION_RELAY_STOPPED").toBe(false);
}, 60_000);

test("review24: web model route carries and exhausts its real remaining allowance", async () => {
  largeResponse = true;
  writeLogin(login(Date.now() + 3600000));
  startBroker({ maxEgressBytes: 8192 });
  const access = turnModel();
  let remaining: (() => number) | undefined;
  const model: WebModelAccess = {
    ...access,
    open: (route, signal) => {
      remaining = route.remainingBytes;
      return access.open(route, signal);
    },
  };
  const envelope = await search(model);
  expect(envelope.ok).toBe(false);
  expect(typeof remaining, "WEB_ROUTE_NEVER_DROPS_REMAINING_BYTES").toBe("function");
  expect(requests.length, "OVERFLOW_IS_AN_OBSERVED_PROVIDER_RESPONSE").toBeGreaterThan(0);
  expect(remaining!(), "RECEIVED_WEB_RESPONSE_EXHAUSTS_EXECUTOR_ALLOWANCE").toBe(0);
  expect(egress.at(-1)).toMatchObject({ outcome: "denied", failureReason: "budget" });
  const attempts = requests.length;
  expect((await search(model)).ok).toBe(false);
  expect(requests.length, "RECEIVED_OVERFLOW_CANNOT_FINANCE_ANOTHER_REQUEST").toBe(attempts);
}, 60000);

// #5547 review F3: the search text the lent model receives may quote Google results the conversation holds, so its
// requests pass the turn's own inference check, as the turn's relayed inference does.
test("a lent model request the turn's Google check refuses sends nothing (#5547 review F3)", async () => {
  startBroker();
  let asked = 0;
  const envelope = await search(turnModel(), {
    gate: {
      admit: async () => {
        asked++;
        return "training_unconfirmed";
      },
      holds: () => null,
    },
  });
  expect(envelope, "WEB_MODEL_RETAINED_HISTORY_REFUSED").toMatchObject({ ok: false });
  expect(requests, "WEB_MODEL_RETAINED_HISTORY_SENDS_NOTHING").toEqual([]);
  expect(asked, "the turn's check was asked for the lent model's request").toBeGreaterThan(0);
}, 60_000);

test("a lent model request whose check no longer holds at dispatch sends nothing (#5547 review F4)", async () => {
  startBroker();
  const envelope = await search(turnModel(), {
    gate: { admit: async () => null, holds: () => "training_unconfirmed" },
  });
  expect(requests, "WEB_MODEL_HOLDS_THROUGH_DISPATCH").toEqual([]);
  expect(envelope, "the search reports the refusal").toMatchObject({ ok: false });
}, 60_000);

test("a lent model request the turn's check admits runs as before (#5547)", async () => {
  startBroker();
  const envelope = await search(turnModel(), {
    gate: { admit: async () => null, holds: () => null },
  });
  expect(envelope, "WEB_MODEL_ADMITTED_BY_THE_CHECK").toMatchObject({ ok: true });
  expect(requests.length, "the admitted request reached the provider").toBe(1);
}, 60_000);
