/**
 * A turn is priced by the class of the credential its host inference relay
 * reports sending (#5574), the same report that names its Google training
 * recipient (#5550, #5573), not by the profile its turn names: a resumed pi
 * session runs its saved model on that model's credential whatever profile
 * its turn names, and pi classes an Anthropic login's profile as API.
 *
 * - The run's rollup takes the reported class, both ways, on a resumed turn.
 * - So does the Claude usage the host accounts for the turn.
 * - The owner's billing override still prices the run; a credential with no
 *   class leaves it unclassified; a turn whose relay never reports keeps its
 *   profile's class.
 * - A run's class and whether the owner overrides it come from one read of
 *   the owner's overrides, so the class it records is always the override it
 *   records (review F4).
 *
 * Through createApp and the real WebSocket handlers, with a fake backend that
 * reports its relay's origin and class as the first-party backends' relays
 * do. Keyless and offline.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BillingMode, ProviderInfo } from "@schlessera/brain-ui-sdk";
import { sumModelUsage } from "@schlessera/brain-ui-sdk/protocol";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createApp } from "../src/app.js";
import { createPrincipal } from "../src/db/principals.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { resolveRunBilling } from "../src/ws/session-run/billing.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config";

const ROOT = resolve(import.meta.dir, "../../..");
const ORIGIN = "https://api.anthropic.com";
/** A profile pi classes as a subscription: a Codex login. */
const PLAN = "ithaca-plan";
/** A profile pi classes as API: an OpenAI key. */
const KEY = "ithaca-key";
/** An Anthropic login's profile, which pi classes as API all the same. */
const LOGIN = "ithaca-anthropic-login";
const PROFILES: ProviderInfo[] = [
  { id: PLAN, label: "Ithaca plan", vendor: "openai-codex", model: "gpt-5.6-luna" },
  { id: KEY, label: "Ithaca key", vendor: "openai", model: "gpt-4o-mini" },
  { id: LOGIN, label: "Ithaca login", vendor: "anthropic", model: "claude-haiku-4-5" },
] as ProviderInfo[];
/** pi's own profile classification (`classifyBilling`, packages/ui-backend-pi/src/module.ts). */
const piClassifyBilling = (profile: ProviderInfo): BillingMode =>
  profile.vendor === "openai-codex" ? "subscription" : "api";
const usage = (n: number) =>
  sumModelUsage({
    "claude-haiku-4-5": {
      inputTokens: n,
      outputTokens: n,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  });

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One turn: the profile it names, whether it resumes the conversation, and what its relay reports, if anything. */
interface Turn {
  providerId?: string;
  resume?: boolean;
  /** The class the relay reports; `null` for a credential with no class; absent when it never reports. */
  relay?: BillingMode | null;
  /** A new conversation's output speed (#4310). */
  outputSpeed?: "fast";
}

/**
 * Hosted turns of one conversation each, on a fake `pi` backend. Each turn
 * reports its relay as given, accounts Claude session usage as the Claude
 * backend does, and ends. Answers each turn's run billing: its own rollup's
 * class and the class of the Claude usage the host accounted for it.
 */
async function pricedTurns(options: {
  conversations: Turn[][];
  overrides?: Record<string, BillingMode>;
}): Promise<{ run: (BillingMode | null)[]; claudeUsage: (BillingMode | null)[] }[]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-relay-billing-"))),
    brain = resolve(root, "brain");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  await createFixtureBrain(ROOT, brain);
  let current: Turn = {};
  let conversation = 0,
    turnIndex = 0,
    finished = false;
  const turnIds: string[] = [];
  const backend = makeFakeBackend({
    id: "pi",
    profiles: PROFILES,
    capabilities: { fastOutput: true },
    startTurn: async (request) => {
      const { bridge } = request;
      turnIds.push(request.turnId ?? "");
      const sessionId = request.sessionId ?? `sess-ithaca-billing-${conversation}`;
      try {
        await bridge.inputSafety!.ready("pi", 1);
        // As a first-party relay does once it has started (#5550, #5573): its origin, and the class of what it sends.
        if (current.relay !== undefined) request.inferenceRelayOrigin?.(ORIGIN, current.relay);
        bridge.emit({ type: "session_info", sessionId, isNew: !request.sessionId });
        // Session-cumulative Claude usage one token pair above the turns' own: the host accounts that
        // remainder as the turn's unstreamed run, priced with the turn's pricing.
        bridge.activity?.({
          kind: "claude_session_usage",
          completed: usage(10),
          cumulative: usage(11 * (turnIndex + 1)),
        });
      } finally {
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        } as never);
        finished = true;
      }
    },
  });
  backend.inferenceOrigin = async () => ORIGIN;
  const registry = createStaticBackendRegistry(
    [{ backend, classifyBilling: piClassifyBilling }],
    "pi",
    { getBillingOverrides: () => options.overrides ?? {} },
  );
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  const app = await createApp({
    config: testServerConfig(
      { brain, db: resolve(root, "ui.db") },
      {
        BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
        AUTH_MODE: "password",
        NODE_ENV: "test",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("the bow only Odysseus can string"),
        COOKIE_SECRET: "odysseus-relay-billing-cookie-secret-0123456789",
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry,
    observability: createRecordingObservability(),
  } as Parameters<typeof createApp>[0]);
  try {
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, { authMethod: "password", label: "Odysseus", ttlSeconds: 60 }),
    );
    const handlers = createWsHandlers(app.wsHost, owner);
    const ws = { send() {}, close() {}, readyState: 1 } as unknown as WSContext;
    await handlers.onOpen(undefined as never, ws);
    const conversations: string[][] = [];
    for (const [c, turns] of options.conversations.entries()) {
      conversation = c;
      const ids: string[] = [];
      for (const [n, turn] of turns.entries()) {
        current = turn;
        turnIndex = n;
        finished = false;
        const before = turnIds.length;
        handlers.onMessage(
          {
            data: JSON.stringify({
              type: "chat_message",
              text: "Odysseus counts the cost of the voyage.",
              requestId: `relay-billing-${c}-${n}`,
              ...(turn.providerId ? { providerId: turn.providerId } : {}),
              ...(turn.resume ? { sessionId: `sess-ithaca-billing-${c}` } : {}),
              ...(turn.outputSpeed ? { outputSpeed: turn.outputSpeed } : {}),
            }),
          } as MessageEvent,
          ws,
        );
        await until(
          () => finished && turnIds.length > before && !app.isTurnActive(),
          () => ({ conversation: c, turn: n, turnIds }),
          45_000,
        );
        ids.push(turnIds.at(-1)!);
      }
      conversations.push(ids);
    }
    const rollup = (runId: string) =>
      app.db
        .query("SELECT billing_mode, ended_at FROM activity_run_rollups WHERE run_id = ?")
        .get(runId) as { billing_mode: BillingMode | null; ended_at: number | null } | null;
    const runs = conversations.flat().flatMap((id) => [id, `${id}:claude-unstreamed`]);
    // Activity commits off the event loop: wait until every run's rollup has ended.
    await until(
      () => runs.every((id) => rollup(id)?.ended_at != null),
      () => Object.fromEntries(runs.map((id) => [id, rollup(id)])),
      45_000,
    );
    return conversations.map((ids) => ({
      run: ids.map((id) => rollup(id)!.billing_mode),
      claudeUsage: ids.map((id) => rollup(`${id}:claude-unstreamed`)!.billing_mode),
    }));
  } finally {
    await app.close();
    broker.close();
    await native.close();
  }
}

test("a resumed session is priced by the class its relay reports sending, not the profile its turn names, both ways (#5574)", async () => {
  const [onKey, onLogin] = await pricedTurns({
    conversations: [
      // Started on a subscription; resumed, the session runs its saved model on an API key.
      [
        { providerId: PLAN, relay: "subscription" },
        { providerId: PLAN, resume: true, relay: "api" },
      ],
      // And the reverse: started on an API key; resumed, its saved model runs on a login.
      [
        { providerId: KEY, relay: "api" },
        { providerId: KEY, resume: true, relay: "subscription" },
      ],
    ],
  });
  expect(onKey!.run, "RESUMED_SESSION_ON_A_KEY_PRICED_API").toEqual(["subscription", "api"]);
  expect(onLogin!.run, "RESUMED_SESSION_ON_A_LOGIN_PRICED_SUBSCRIPTION").toEqual([
    "api",
    "subscription",
  ]);
  // The Claude usage the host accounts for each turn is priced the same way.
  expect(onKey!.claudeUsage, "RESUMED_CLAUDE_USAGE_ON_A_KEY_PRICED_API").toEqual([
    "subscription",
    "api",
  ]);
  expect(onLogin!.claudeUsage, "RESUMED_CLAUDE_USAGE_ON_A_LOGIN_PRICED_SUBSCRIPTION").toEqual([
    "api",
    "subscription",
  ]);
}, 120_000);

test("an Anthropic login in pi is priced as the subscription its relay sends, though pi classes its profile as API; a fast run stays API (#5574)", async () => {
  const [login, fast] = await pricedTurns({
    conversations: [
      [{ providerId: LOGIN, relay: "subscription" }],
      [{ providerId: PLAN, relay: "subscription", outputSpeed: "fast" }],
    ],
  });
  expect(login!.run, "PI_ANTHROPIC_LOGIN_PRICED_SUBSCRIPTION").toEqual(["subscription"]);
  // Fast output is real spend on every credential (#4310): a login's relay does not make it covered.
  expect(fast!.run, "FAST_RUN_ON_A_LOGIN_STAYS_API").toEqual(["api"]);
}, 60_000);

test("the owner's billing override still prices the run; a credential with no class leaves it unclassified; a relay that never reports leaves the profile's class (#5574)", async () => {
  const [overridden, unclassified, unreported] = await pricedTurns({
    overrides: { [PLAN]: "api" },
    conversations: [
      [{ providerId: PLAN, relay: "subscription" }],
      [{ providerId: KEY, relay: null }],
      [{ providerId: KEY }],
    ],
  });
  expect(overridden!.run, "OWNER_OVERRIDE_STILL_PRICES_THE_RUN").toEqual(["api"]);
  expect(unclassified!.run, "UNCLASSIFIED_CREDENTIAL_LEAVES_THE_RUN_UNCLASSIFIED").toEqual([null]);
  expect(unreported!.run, "UNREPORTED_RELAY_KEEPS_THE_PROFILE_CLASS_CONTROL").toEqual(["api"]);
}, 90_000);

test("a run's class and its override come from one read of the owner's overrides: an override changed between the roster's read and the run's is never recorded as the class it replaced (#5574 review F4)", async () => {
  const backend = makeFakeBackend({ id: "pi", profiles: PROFILES });
  /** The run billing of a turn on the plan profile while the owner's override for it reads `values`, one per read, the last for every later read. */
  const billing = async (...values: (BillingMode | undefined)[]) => {
    let read = 0;
    const registry = createStaticBackendRegistry(
      [{ backend, classifyBilling: piClassifyBilling }],
      "pi",
      {
        getBillingOverrides: (): Record<string, BillingMode> => {
          const value = values[Math.min(read++, values.length - 1)];
          return value ? { [PLAN]: value } : {};
        },
      },
    );
    const run = await resolveRunBilling(registry, "pi", PLAN);
    return { billingMode: run?.billingMode, billingOverridden: run?.billingOverridden };
  };
  // An API relay report cannot reprice an overridden run, so a subscription class there would price it at $0.
  expect(
    await billing("subscription", "api"),
    "OVERRIDE_CHANGED_TO_API_IS_NEVER_RECORDED_AS_AN_OVERRIDDEN_SUBSCRIPTION",
  ).toEqual({ billingMode: "api", billingOverridden: true });
  expect(
    await billing("api", "subscription"),
    "OVERRIDE_CHANGED_TO_SUBSCRIPTION_IS_RECORDED_AS_IT",
  ).toEqual({ billingMode: "subscription", billingOverridden: true });
  // An override set or cleared meanwhile: the class follows the same read as the flag.
  expect(await billing(undefined, "api"), "OVERRIDE_SET_MEANWHILE_IS_RECORDED_AS_IT").toEqual({
    billingMode: "api",
    billingOverridden: true,
  });
  expect(
    await billing("api", undefined),
    "OVERRIDE_CLEARED_MEANWHILE_LEAVES_THE_PROFILE_CLASS_UNOVERRIDDEN",
  ).toEqual({ billingMode: "subscription", billingOverridden: undefined });
  expect(await billing("api"), "STABLE_OVERRIDE_PRICES_THE_RUN_CONTROL").toEqual({
    billingMode: "api",
    billingOverridden: true,
  });
  expect(await billing(undefined), "NO_OVERRIDE_KEEPS_THE_PROFILE_CLASS_CONTROL").toEqual({
    billingMode: "subscription",
    billingOverridden: undefined,
  });
});
