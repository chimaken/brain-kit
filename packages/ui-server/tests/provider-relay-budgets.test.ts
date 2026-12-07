/**
 * Relayed CLI provider requests in the inference budgets (#1673): each
 * physical attempt is recorded once, priced where a rate is known, counted
 * toward the unpriced-token stops where it is not, and unknown when the
 * provider reported nothing. A blocked scope refuses the next request.
 */
import { expect, test } from "bun:test";
import { expectRejection } from "./helpers/expect-rejection.js";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import type { ProviderRelayReceipt } from "@schlessera/brain-host-runtime/internal";
import { createUiDb } from "../src/db/client.js";
import { createTurnBudgets, TURN_BUDGET_COVERAGE } from "../src/brain/turn-budgets.js";
import { GEMINI_EMBEDDING_PRICES, priceProviderAttempt } from "../src/pricing/provider-pricing.js";

const policy = () =>
  resolveGovernancePolicy({
    schema_version: 1,
    budgets: {
      turn: { warn_usd: 1, block_usd: 2, block_tokens: 1000 },
      session: { warn_usd: 3, block_usd: 4, block_tokens: 2000 },
      day: { warn_usd: 3, block_usd: 4, block_tokens: 2000 },
    },
  });
const pricing = {
  resolve: (model: string) =>
    model === "claude-haiku-4-5-20251001" || model === "gemini/gemini-3-flash-preview"
      ? {
          input: 0.001,
          output: 0.002,
          cacheRead: 0.0001,
          cacheWrite: 0.001,
          estimate: false,
          source: "litellm" as const,
        }
      : null,
};
function fixture() {
  const db = createUiDb(":memory:");
  let now = Date.UTC(2026, 6, 12, 9);
  return {
    db,
    budgets: createTurnBudgets(db, pricing, () => now),
    tick(ms: number) {
      now += ms;
    },
    close() {
      db.close();
    },
  };
}
let attempts = 0;
const attempt = (overrides: Partial<ProviderRelayReceipt> = {}): ProviderRelayReceipt => ({
  attemptId: `attempt-${++attempts}`,
  family: "gemini",
  operation: "embeddings",
  origin: "https://generativelanguage.googleapis.com",
  key: "GEMINI_API_KEY",
  model: "gemini-embedding-2",
  outcome: "completed",
  status: 200,
  inlineMedia: false,
  usage: { inputTokens: 1_000_000, inputByModality: { TEXT: 1_000_000 } },
  ...overrides,
});

test("the receipt states that relayed CLI providers are metered", async () => {
  const f = fixture();
  try {
    expect(
      (await f.budgets.begin("athena", "ithaca", policy())).coverage,
      "COVERAGE_NAMES_RELAYED_PROVIDERS",
    ).toBe(TURN_BUDGET_COVERAGE);
    expect(TURN_BUDGET_COVERAGE).toBe(
      "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered",
    );
  } finally {
    f.close();
  }
});

test("a priced embedding attempt counts once toward every scope", async () => {
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const first = attempt();
    const result = (await f.budgets.observeProvider("athena", first))!;
    const turn = result.receipt.scopes.find((scope) => scope.scope === "turn")!;
    expect(turn.costUsd, "PROVIDER_EMBEDDING_PRICED").not.toBeNull();
    expect(turn.costUsd!).toBeCloseTo(0.2, 10);
    expect(turn.tokens).toBe(1_000_000);
    expect(result.receipt.scopes.map((scope) => scope.costUsd)).toEqual([
      turn.costUsd,
      turn.costUsd,
      turn.costUsd,
    ]);
    // The agent's own inference figures stay separate.
    expect(result.receipt.listPriceCostUsd).toBeNull();
    // A replayed observation of the same attempt adds nothing.
    expect(
      await f.budgets.observeProvider("athena", first),
      "PROVIDER_ATTEMPT_RECORDED_ONCE",
    ).toBeUndefined();
    expect(f.budgets.receipt("athena").scopes[0]!.costUsd).toBeCloseTo(0.2, 10);
  } finally {
    f.close();
  }
});

test("a blocked scope refuses the next relayed request, with nothing reserved before", async () => {
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    expect(
      await f.budgets.providerAdmission("athena", policy()),
      "PROVIDER_ADMITTED_UNDER_LIMIT",
    ).toBeUndefined();
    // $0.20 per million: 10 million text tokens is $2, the turn's block.
    const result = (await f.budgets.observeProvider(
      "athena",
      attempt({ usage: { inputTokens: 10_000_000, inputByModality: { TEXT: 10_000_000 } } }),
    ))!;
    expect(result.blocked?.scope, "PROVIDER_USAGE_CROSSES_BLOCK").toBe("turn");
    expect(
      (await f.budgets.providerAdmission("athena", policy()))?.scope,
      "PROVIDER_REFUSED_ONCE_BLOCKED",
    ).toBe("turn");
  } finally {
    f.close();
  }
});

test("unpriced reported tokens count toward the token stop; missing usage never blocks", async () => {
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const before = f.budgets.receipt("athena").scopes[0]!.unknownRuns;
    for (let index = 0; index < 5; index++) {
      const unknown = (await f.budgets.observeProvider(
        "athena",
        attempt({ usage: null, outcome: "failed", status: 500 }),
      ))!;
      expect(unknown.blocked, "UNKNOWN_SPEND_NEVER_BLOCKS").toBeUndefined();
    }
    const turn = f.budgets.receipt("athena").scopes[0]!;
    expect(turn.costUsd, "UNKNOWN_SPEND_IS_NOT_ZERO").toBeNull();
    expect(turn.unknownRuns, "UNKNOWN_ATTEMPTS_DISCLOSED").toBe(before + 5);
    const image = (await f.budgets.observeProvider(
      "athena",
      attempt({
        family: "openai",
        operation: "image",
        model: "gpt-image-2.5-flare",
        key: "OPENAI_API_KEY",
        usage: { inputTokens: 100, outputTokens: 900 },
      }),
    ))!;
    expect(image.receipt.scopes[0]!.tokens).toBe(1000);
    expect(image.blocked?.scope, "UNPRICED_PROVIDER_TOKENS_REACH_TOKEN_STOP").toBe("turn");
  } finally {
    f.close();
  }
});

test("a maintenance run outside any turn counts toward its day only", async () => {
  const f = fixture();
  try {
    expect(
      await f.budgets.observeProvider(
        null,
        attempt({ usage: { inputTokens: 20_000_000, inputByModality: { TEXT: 20_000_000 } } }),
      ),
      "MAINTENANCE_ATTEMPT_HAS_NO_TURN_RECEIPT",
    ).toBeUndefined();
    expect(
      (await f.budgets.providerAdmission(null, policy()))?.scope,
      "MAINTENANCE_DAY_BLOCKS",
    ).toBe("day");
    // The day it shares refuses the next turn's admission too.
    await expectRejection(
      f.budgets.begin("penelope", "loom", policy()),
      "UTC day inference budget reached",
      "MAINTENANCE_SPEND_IN_DAY_ADMISSION",
    );
    f.tick(24 * 60 * 60 * 1000);
    // A new day: the turn's own scopes never held the maintenance run.
    const fresh = (await f.budgets.begin("penelope", "loom", policy())).scopes;
    expect(
      fresh.map((scope) => scope.blocked),
      "MAINTENANCE_DAY_RESETS_FOR_TURNS",
    ).toEqual([false, false, false]);
    expect(fresh.find((scope) => scope.scope === "day")!.costUsd ?? 0).toBe(0);
    expect(
      await f.budgets.providerAdmission(null, policy()),
      "MAINTENANCE_DAY_RESETS",
    ).toBeUndefined();
  } finally {
    f.close();
  }
});

test("pricing: embedding modalities, inline media without a split, and completions", async () => {
  expect(GEMINI_EMBEDDING_PRICES["gemini-embedding-2"]).toEqual({
    TEXT: 0.2 / 1_000_000,
    IMAGE: 0.45 / 1_000_000,
  });
  expect(
    priceProviderAttempt(
      attempt({
        usage: { inputTokens: 2_000_000, inputByModality: { TEXT: 1_000_000, IMAGE: 1_000_000 } },
      }),
      pricing,
    ).costUsd,
  ).toBeCloseTo(0.65, 10);
  expect(
    priceProviderAttempt(
      attempt({ usage: { inputTokens: 1000, inputByModality: { DOCUMENT: 1000 } } }),
      pricing,
    ),
    "UNRATED_MODALITY_UNPRICED",
  ).toEqual({ costUsd: null, estimate: null, tokens: 1000 });
  expect(
    priceProviderAttempt(attempt({ inlineMedia: true, usage: { inputTokens: 1000 } }), pricing)
      .costUsd,
    "MEDIA_WITHOUT_SPLIT_UNPRICED",
  ).toBeNull();
  expect(
    priceProviderAttempt(
      attempt({
        family: "anthropic",
        operation: "completions",
        model: "claude-haiku-4-5-20251001",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
      pricing,
    ),
  ).toEqual({ costUsd: 0.02, estimate: false, tokens: 15 });
  expect(
    priceProviderAttempt(
      attempt({
        operation: "completions",
        model: "gemini-3-flash-preview",
        usage: { inputTokens: 10 },
      }),
      pricing,
    ).costUsd,
  ).toBeCloseTo(0.01, 10);
  expect(priceProviderAttempt(attempt({ usage: null }), pricing)).toEqual({
    costUsd: null,
    estimate: null,
    tokens: null,
  });
});

test("a Gemini Files lifecycle attempt is known to cost nothing, so a relayed video turn is not unknown spend (#2738)", async () => {
  expect(
    priceProviderAttempt(attempt({ operation: "files", model: null, usage: null }), pricing),
    "FILES_LIFECYCLE_FREE",
  ).toEqual({ costUsd: 0, estimate: false, tokens: null });
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const before = f.budgets.receipt("athena").scopes[0]!;
    for (const outcome of ["completed", "failed"] as const) {
      await f.budgets.observeProvider(
        "athena",
        attempt({
          operation: "files",
          model: null,
          usage: null,
          outcome,
          status: outcome === "completed" ? 200 : 404,
        }),
      );
    }
    const turn = f.budgets.receipt("athena").scopes[0]!;
    expect(turn.unknownRuns, "FILES_LIFECYCLE_NOT_UNKNOWN_SPEND").toBe(before.unknownRuns);
    expect(turn.costUsd, "FILES_LIFECYCLE_KNOWN_ZERO").toBe(0);
  } finally {
    f.close();
  }
});

test("a relayed jev reranking attempt is metered with its reported tokens, and its unknown price never reads as $0 (#3792)", async () => {
  const reranking = (overrides: Partial<ProviderRelayReceipt> = {}) =>
    attempt({
      family: "typesafe",
      operation: "reranking",
      origin: "https://api.typesafe.ai",
      key: "TYPESAFE_API_KEY",
      model: "jev-1.13.0",
      usage: { inputTokens: 700, outputTokens: 4 },
      ...overrides,
    });
  expect(priceProviderAttempt(reranking(), pricing), "JEV_RERANKING_UNPRICED").toEqual({
    costUsd: null,
    estimate: null,
    tokens: 704,
  });
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const before = f.budgets.receipt("athena").scopes;
    const result = (await f.budgets.observeProvider("athena", reranking()))!;
    expect(
      result.receipt.scopes.map(
        (scope) =>
          (scope.tokens ?? 0) - (before.find((prior) => prior.scope === scope.scope)!.tokens ?? 0),
      ),
      "JEV_RERANKING_TOKENS_IN_EVERY_SCOPE",
    ).toEqual([704, 704, 704]);
    expect(
      result.receipt.scopes.map(
        (scope) =>
          scope.unknownRuns - before.find((prior) => prior.scope === scope.scope)!.unknownRuns,
      ),
      "JEV_RERANKING_UNKNOWN_SPEND_DISCLOSED",
    ).toEqual([1, 1, 1]);
    expect(
      result.receipt.scopes.map((scope) => scope.costUsd),
      "JEV_RERANKING_NEVER_ZERO",
    ).toEqual([null, null, null]);
    // Without reported usage it is still disclosed, never counted as free.
    await f.budgets.observeProvider(
      "athena",
      reranking({ usage: null, outcome: "failed", status: 502 }),
    );
    expect(f.budgets.receipt("athena").scopes[0]!.unknownRuns - before[0]!.unknownRuns).toBe(2);
  } finally {
    f.close();
  }
});

test("a dispatched attempt is unknown spend until it settles, then counts once", async () => {
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const settled = attempt();
    const before = f.budgets.receipt("athena").scopes[0]!.unknownRuns;
    const pending = (await f.budgets.observeProvider("athena", {
      ...settled,
      outcome: "dispatched",
      status: 0,
      usage: null,
    }))!;
    expect(pending.receipt.scopes[0]!.unknownRuns, "DISPATCHED_ATTEMPT_DISCLOSED").toBe(before + 1);
    const done = (await f.budgets.observeProvider("athena", settled))!;
    expect(done.receipt.scopes[0]!.unknownRuns, "SETTLED_ATTEMPT_REPLACES_DISPATCH").toBe(before);
    expect(done.receipt.scopes[0]!.costUsd).toBeCloseTo(0.2, 10);
    expect(
      await f.budgets.observeProvider("athena", {
        ...settled,
        outcome: "dispatched",
        status: 0,
        usage: null,
      }),
      "SETTLED_ATTEMPT_FINAL",
    ).toBeUndefined();
  } finally {
    f.close();
  }
});

test("an attempt that settles after midnight counts toward the day it settled in", async () => {
  const f = fixture();
  try {
    f.tick(14 * 60 * 60 * 1000 + 59 * 60 * 1000); // 23:59 UTC
    await f.budgets.begin("athena", "ithaca", policy());
    const settled = attempt({
      usage: { inputTokens: 20_000_000, inputByModality: { TEXT: 20_000_000 } },
    });
    await f.budgets.observeProvider("athena", {
      ...settled,
      outcome: "dispatched",
      status: 0,
      usage: null,
    });
    f.tick(2 * 60 * 1000);
    await f.budgets.observeProvider("athena", settled);
    expect(
      (await f.budgets.providerAdmission(null, policy()))?.scope,
      "SETTLED_ATTEMPT_ON_ITS_SETTLEMENT_DAY",
    ).toBe("day");
  } finally {
    f.close();
  }
});

test("an admitted web provider request is unknown spend in every scope, never zero and never priced (#3687)", async () => {
  const f = fixture();
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const before = f.budgets.receipt("athena").scopes.map((scope) => scope.unknownRuns);
    const result = (await f.budgets.observeWebProvider("athena", {
      attemptId: "web:call-1:a",
      host: "api.exa.ai",
    }))!;
    expect(
      result.receipt.scopes.map((scope) => scope.unknownRuns),
      "WEB_PROVIDER_UNKNOWN_SPEND",
    ).toEqual(before.map((count) => count + 1));
    expect(
      result.receipt.scopes.map((scope) => scope.costUsd),
      "WEB_PROVIDER_NOT_ZERO",
    ).toEqual([null, null, null]);
    // The same attempt recorded twice still counts once.
    expect(
      await f.budgets.observeWebProvider("athena", {
        attemptId: "web:call-1:a",
        host: "api.exa.ai",
      }),
    ).toBeUndefined();
    expect(f.budgets.receipt("athena").scopes[0]!.unknownRuns).toBe(before[0]! + 1);
    // Unknown spend never blocks by itself: the next request is admitted.
    expect(await f.budgets.providerAdmission("athena", policy())).toBeUndefined();
  } finally {
    f.close();
  }
});

// #4370: the relay publishes a receipt only for an attempt that left the
// host, so a refusal before dispatch books no usage row and no unknown spend.
test("a relayed attempt refused at its final fence books nothing; a dispatched one counts once", async () => {
  const { startEgressProxy, startProviderRelay } =
    await import("@schlessera/brain-host-runtime/internal");
  const { request } = await import("node:http");
  const f = fixture();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ usage: { input_tokens: 7, output_tokens: 3 } }),
  });
  let current = true,
    fence = false;
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    maxBytes: 1 << 20,
    outwardHosts: [],
    observe() {},
    admissionSafety: {
      read: () => ({
        evidenceRevision: "1",
        trustRevision: "1",
        authorityEpoch: "1",
        scope: "ithaca",
        policyHash: null,
        restricted: false,
        recordingAvailable: true,
        authorityCurrent: current,
      }),
      subscribe: () => () => {},
    },
  });
  const observed: Promise<unknown>[] = [];
  const relay = startProviderRelay({
    egress: proxy,
    credential: () => "odysseus-host-anthropic",
    origins: new Map([["ANTHROPIC_API_KEY", [upstream.url.origin]]]),
    observe: (receipt) => {
      observed.push(f.budgets.observeProvider("athena", receipt));
    },
    // After preparation, before the final fence: authority lapses for an armed attempt.
    preparing: () => {
      if (fence) current = false;
    },
  });
  const send = () =>
    new Promise<number>((resolve, reject) => {
      const body = Buffer.from(
        JSON.stringify({ model: "claude-haiku-4-5-20251001", messages: [] }),
      );
      const outgoing = request(
        {
          socketPath: relay.socketPath,
          method: "POST",
          path: "/v1/messages",
          headers: {
            "content-type": "application/json",
            "x-brain-provider": "anthropic",
            "x-brain-provider-key": "ANTHROPIC_API_KEY",
            "x-brain-provider-origin": upstream.url.origin,
            "content-length": String(body.byteLength),
          },
        },
        (incoming) => {
          incoming.resume();
          incoming.on("end", () => resolve(incoming.statusCode ?? 0)).on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  const rows = () =>
    (f.db.query("SELECT COUNT(*) AS n FROM provider_relay_usage").get() as { n: number }).n;
  try {
    await f.budgets.begin("athena", "ithaca", policy());
    const before = f.budgets
      .receipt("athena")
      .scopes.map((scope) => [scope.unknownRuns, scope.costUsd]);
    fence = true;
    expect(await send(), "FENCE_REFUSAL_ANSWERS_THE_CALLER").toBe(403);
    await Promise.all(observed);
    expect(observed, "FENCE_REFUSAL_PUBLISHES_NO_RECEIPT").toHaveLength(0);
    expect(rows(), "FENCE_REFUSAL_BOOKS_NO_USAGE_ROW").toBe(0);
    expect(
      f.budgets.receipt("athena").scopes.map((scope) => [scope.unknownRuns, scope.costUsd]),
      "FENCE_REFUSAL_LEAVES_COST_PROJECTION",
    ).toEqual(before);
    fence = false;
    current = true;
    expect(await send()).toBe(200);
    await relay.stop();
    await Promise.all(observed);
    expect(observed, "DISPATCHED_ATTEMPT_HAS_DISPATCH_AND_TERMINAL_RECEIPTS").toHaveLength(2);
    expect(rows(), "DISPATCHED_ATTEMPT_BOOKS_ONE_ROW").toBe(1);
    const turn = f.budgets.receipt("athena").scopes.find((scope) => scope.scope === "turn")!;
    expect(turn.costUsd!).toBeGreaterThan(0);
  } finally {
    await relay.stop();
    proxy.stop();
    upstream.stop(true);
    f.close();
  }
});
