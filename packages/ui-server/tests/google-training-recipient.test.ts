/**
 * Whose model a Google result would reach (#5550): the training warning's
 * recipient is the profile and the origin that actually run. Through
 * createApp, the real WebSocket handlers and the toolkit handler both
 * backends call, with a fake backend that reports its relay's origin as the
 * first-party backends' relays do.
 *
 * - Billing is the backend's own class for the profile the turn runs, never
 *   the owner's override; a dropped pin runs, and is classified as, the
 *   backend's own first profile, named to the backend.
 * - The origin is the one the turn's relay reported, whatever the provider
 *   folders; a turn whose relay reported none, or two different ones, sends
 *   Google nothing.
 * - With no owner connected to see it, the warning is not parked for a
 *   reconnect: the call refuses, and a later call asks once the owner is back.
 * - A warning already delivered behaves like any other approval across a
 *   disconnect (#5573): it stays pending, is redelivered on reconnect and
 *   expires with the turn.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support
 * only, the OAuth fake, and a credential home outside every temp area.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BillingMode, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import {
  googleTrainingRecipientKey,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createApp } from "../src/app.js";
import { createPrincipal } from "../src/db/principals.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { WsHost } from "../src/ws/host.js";
import { runSession } from "../src/ws/run-session.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createUiDb } from "../src/db/client.js";
import { testAuthorization } from "./helpers/principal.js";
import type { GoogleToolsTurn } from "../src/google/host.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { testServerConfig } from "./helpers/test-config";
import {
  GOOGLE_TEST_KEY,
  createIthacaMcp,
  googleTokenFetch,
  ithacaPolicy,
  seedGoogleToken,
} from "./fixtures/google-host-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SESSION = "sess-ithaca-recipient";
const ANTHROPIC = "https://api.anthropic.com";
const GATEWAY = "https://gateway.ithaca.invalid";
/** The backend's own first profile, on an API key. */
const KEY = "ithaca-key";
/** The owner's preferred default, on a subscription. */
const PLAN = "ithaca-plan";
/** A profile a session is pinned to and that later leaves the roster. */
const GONE = "ithaca-gone";
const CLASSES: Record<string, BillingMode> = {
  [KEY]: "api",
  [PLAN]: "subscription",
  [GONE]: "subscription",
};
const recipient = (
  billing: GoogleTrainingModelRecipient["billing"],
  origin = ANTHROPIC,
): GoogleTrainingModelRecipient => ({
  kind: "model",
  backend: "claude",
  origin,
  billing,
  vendor: origin === ANTHROPIC ? "anthropic" : null,
});

type Result = { ok: boolean; error?: { code: string; reason: string | null; message?: string } };
type Search = () => Promise<Result>;
interface Control {
  /** Close the owner's only socket. */
  disconnect(): void;
  /** Open a new socket for the owner. */
  connect(): Promise<void>;
  /** The turn's relay reports again, as a relay that moved would (#5550). */
  report(origin: string): void;
}
// The toolkit handler both backends call, read from the namespace so its absence fails an assertion, not the module load.
const handleGoogleTool = (sdk as Record<string, unknown>).handleGoogleTool as
  | ((
      name: string,
      input: unknown,
      bridge: Pick<BackendBridge, "google">,
      sourceToolUseId?: string,
    ) => Promise<{ text: string; isError: boolean }>)
  | undefined;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Google home outside every temp area (the repository's own tmp directory), mode 0700. */
function googleHome(): string {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-recipient-home-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

/**
 * Hosted turns of one conversation on a fake `claude` backend whose roster is
 * `profiles`, in order. Each turn reports `relay` as its relay's origin(s) and
 * runs its script; the owner proceeds on every training warning.
 */
async function hostedTurns(options: {
  profiles: string[];
  overrides?: Record<string, BillingMode>;
  preferred?: string;
  /** Recipients the owner already confirmed for the account. */
  confirmed?: GoogleTrainingModelRecipient[];
  /** The origins each turn's relay reports, each with the billing of the profile it runs; default the Anthropic origin once. */
  relay?: string[];
  /** The class every report names instead, null for a credential with no class (#5573). */
  relayBilling?: BillingMode | null;
  /**
   * Instead of the owner's Proceed, runs when a training warning reaches the owner's socket, which leaves it open (#5550);
   * returning false proceeds after all (#5573).
   */
  hold?: (control: Control) => boolean | void;
  /** The host's turn limit, after which a pending card expires (#5573). */
  turnTimeoutMs?: number;
  /** Runs when Google receives a request (#5550). */
  onGoogle?: (control: Control) => void;
  turns: {
    providerId?: string;
    resume?: boolean;
    script: (search: Search, control: Control) => Promise<void>;
  }[];
  /** Runs after each turn, before the next is sent. */
  after?: (index: number, registry: ReturnType<typeof createStaticBackendRegistry>) => void;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-recipient-"))),
    brain = resolve(root, "brain");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  await createFixtureBrain(ROOT, brain);
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(
    resolve(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\n${ithacaPolicy()}\n---\nIthaca's Gmail rules.\n`,
  );
  const fake = createIthacaMcp();
  cleanups.push(() => fake.stop());
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  cleanups.push(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: googleHome(),
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  await seedGoogleToken(process.env.BRAIN_UI_GOOGLE_HOME!);

  const roster = options.profiles.map((id) => ({ id, label: id }));
  const profileIds: (string | undefined)[] = [];
  const warnings: GoogleTrainingModelRecipient[] = [];
  let index = 0,
    sequence = 0,
    finished = false,
    scriptError: unknown;
  let control: Control | undefined;
  let report: (origin: string) => void = () => {};
  const backend = makeFakeBackend({
    id: "claude",
    profiles: roster,
    startTurn: async (request) => {
      const { bridge } = request;
      profileIds.push(request.profileId);
      await bridge.inputSafety!.ready("claude", 1);
      // As a first-party relay does once it has started (#5550): its origin, and the class of the credential
      // it holds for the profile it runs.
      report = (origin) =>
        request.inferenceRelayOrigin?.(
          origin,
          options.relayBilling !== undefined
            ? options.relayBilling
            : (CLASSES[request.profileId ?? ""] ?? "api"),
        );
      for (const origin of options.relay ?? [ANTHROPIC]) report(origin);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: !request.sessionId });
      try {
        const search: Search = async () => {
          const id = `toolu_ithaca_${sequence++}`,
            visible = "mcp__brain-ui__brain_google_gmail_search",
            input = { query: "in:inbox", view: "structured" };
          const safety = bridge.inputSafety!;
          safety.admitting?.(id, visible);
          await safety.begin(id, visible, input);
          await safety.allowed?.(id);
          const answer = handleGoogleTool
            ? await handleGoogleTool("brain_google_gmail_search", input, bridge, id)
            : {
                isError: true,
                text: JSON.stringify({
                  ok: false,
                  error: { code: "unavailable", reason: "no_toolkit_handler" },
                }),
              };
          await safety.result(id, visible, answer.text, true);
          return JSON.parse(answer.text) as Result;
        };
        await options.turns[index]!.script(search, control!);
      } catch (error) {
        scriptError = error;
        throw error;
      } finally {
        bridge.emit({
          type: "result",
          sessionId: SESSION,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
        finished = true;
      }
    },
  });
  // What admission looks up for provider folders; the training recipient names the relay's report instead.
  backend.inferenceOrigin = async () => ANTHROPIC;
  const registry = createStaticBackendRegistry(
    [{ backend, classifyBilling: (profile) => CLASSES[profile.id]! }],
    "claude",
    {
      getBillingOverrides: () => options.overrides ?? {},
      getDefaultModelId: () => options.preferred ?? null,
    },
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
        COOKIE_SECRET: "odysseus-recipient-cookie-secret-0123456789",
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry,
    observability: createRecordingObservability(),
    googleOverrides: { fetch: googleTokenFetch },
    googleMcpFetch: ((...args: Parameters<typeof fake.fetch>) => {
      options.onGoogle?.(control!);
      return fake.fetch(...args);
    }) as typeof fake.fetch,
  } as Parameters<typeof createApp>[0]);
  if (options.turnTimeoutMs !== undefined) app.wsHost.turnTimeoutMs = options.turnTimeoutMs;
  try {
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 60,
      }),
    );
    for (const [n, confirmed] of (options.confirmed ?? []).entries())
      seedServingDb(app.db, (seeding) =>
        seeding
          .query(`INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
      VALUES (?,?,?,?,?,?,?)`)
          .run(
            `training-ithaca-${n}`,
            googleBrainId(brain),
            googleTrainingRecipientKey(confirmed),
            JSON.stringify(confirmed),
            "odysseus@example.com",
            owner.id,
            Date.now(),
          ),
      );
    const socket = () => {
      const handlers = createWsHandlers(app.wsHost, owner);
      const ws = {
        send: (text: string) => {
          const frame = JSON.parse(text) as ServerMessage;
          if (
            frame.type !== "tool_approval_request" ||
            frame.kind !== "google" ||
            (frame.input as { request?: unknown }).request !== "training"
          )
            return;
          warnings.push((frame.input as { recipient: GoogleTrainingModelRecipient }).recipient);
          const proceed = () => {
            void handlers.onMessage(
              {
                data: JSON.stringify({
                  type: "tool_approval",
                  toolUseId: frame.toolUseId,
                  turnId: frame.turnId,
                  updatedInput: { choice: "PROCEED" },
                  channel: "card",
                }),
              } as MessageEvent,
              ws,
            );
          };
          const hold = options.hold;
          queueMicrotask(() => {
            if (!hold || hold(control!) === false) proceed();
          });
        },
        close() {},
        readyState: 1,
      } as WSContext;
      return { handlers, ws };
    };
    let open = socket();
    await open.handlers.onOpen(undefined as never, open.ws);
    control = {
      disconnect: () => open.handlers.onClose({ code: 1000 } as CloseEvent, open.ws),
      connect: async () => {
        open = socket();
        await open.handlers.onOpen(undefined as never, open.ws);
      },
      report: (origin) => report(origin),
    };
    for (const [n, turn] of options.turns.entries()) {
      index = n;
      finished = false;
      open.handlers.onMessage(
        {
          data: JSON.stringify({
            type: "chat_message",
            text: "Find what Penelope wrote about the suitors",
            requestId: `recipient-${n}`,
            ...(turn.providerId ? { providerId: turn.providerId } : {}),
            ...(turn.resume ? { sessionId: SESSION } : {}),
          }),
        } as MessageEvent,
        open.ws,
      );
      await until(
        () => finished && !app.isTurnActive(),
        () => ({ turn: n, profileIds, warnings }),
        45_000,
      );
      if (scriptError) throw scriptError;
      options.after?.(n, registry);
    }
    const confirmations = () =>
      app.db
        .query(
          "SELECT recipient_key FROM google_training_confirmations WHERE id NOT LIKE 'training-ithaca-%'",
        )
        .all();
    // Each Google call's durable audit line, as the owner's governance reads it (#5573 review Q7).
    const audits = (
      app.db
        .query("SELECT payload FROM governance_events WHERE kind='google_call' ORDER BY rowid")
        .all() as { payload: string }[]
    ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    return { profileIds, warnings, mcp: () => fake.calls, confirmations: confirmations(), audits };
  } finally {
    await app.close();
    broker.close();
    await native.close();
  }
}

test("a subscription profile the owner bills as API is not the API profile's recipient, and warns again (#5550)", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY, PLAN],
    overrides: { [PLAN]: "api" },
    confirmed: [recipient("api")],
    turns: [
      {
        providerId: KEY,
        script: async (search) => {
          results.push(await search());
        },
      },
      {
        providerId: PLAN,
        script: async (search) => {
          results.push(await search());
        },
      },
    ],
  });
  expect(outcome.profileIds, "TRAINING_PINNED_PROFILES_RUN").toEqual([KEY, PLAN]);
  expect(
    results.map((result) => result.ok),
    "TRAINING_BOTH_PROFILES_READ",
  ).toEqual([true, true]);
  // The API profile's confirmation covers the API profile; the override never makes the subscription one share it.
  expect(outcome.warnings, "TRAINING_OVERRIDE_WARNS_AGAIN").toEqual([recipient("subscription")]);
}, 60_000);

test("a turn whose pinned profile left the roster runs the backend's own first profile, by name, and warns for it (#5550)", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY, PLAN, GONE],
    preferred: PLAN,
    confirmed: [recipient("subscription")],
    turns: [
      {
        providerId: GONE,
        script: async (search) => {
          results.push(await search());
        },
      },
      {
        resume: true,
        script: async (search) => {
          results.push(await search());
        },
      },
    ],
    after: (n, registry) => {
      if (n !== 0) return;
      // The pinned profile leaves the roster before the conversation's next turn.
      const roster = backendRoster(registry);
      roster.splice(
        roster.findIndex((profile) => profile.id === GONE),
        1,
      );
      registry.invalidateProfiles();
    },
  });
  // The owner's preferred subscription profile is not what runs, so its confirmation does not cover the turn.
  expect(outcome.warnings, "TRAINING_DROPPED_PIN_WARNS_AGAIN").toEqual([recipient("api")]);
  expect(outcome.profileIds, "TRAINING_DROPPED_PIN_RUNS_CONCRETE_PROFILE").toEqual([GONE, KEY]);
  expect(
    results.map((result) => result.ok),
    "TRAINING_DROPPED_PIN_READS",
  ).toEqual([true, true]);
}, 60_000);

/** The fake backend's live roster array, which its listProfiles returns. */
function backendRoster(registry: ReturnType<typeof createStaticBackendRegistry>): { id: string }[] {
  const backend = registry.peekBackends?.()?.[0];
  return backend!.listProfiles() as { id: string }[];
}

test("a turn whose relay reported no origin, or two, sends Google nothing (#5550)", async () => {
  for (const relay of [[], [ANTHROPIC, GATEWAY]]) {
    const results: Result[] = [];
    const outcome = await hostedTurns({
      profiles: [KEY],
      relay,
      confirmed: [recipient("api"), recipient("api", GATEWAY)],
      turns: [
        {
          script: async (search) => {
            results.push(await search());
          },
        },
      ],
    });
    expect(results, `TRAINING_UNBOUND_RELAY_REFUSES ${relay.length}`).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: "policy_denied",
          reason: "training_recipient_unknown",
        }),
      }),
    ]);
    expect(outcome.warnings).toEqual([]);
    expect(outcome.mcp(), `TRAINING_UNBOUND_RELAY_SENDS_NOTHING ${relay.length}`).toEqual([]);
  }
}, 120_000);

// #5573 review F3: a relay whose credential would send a login and a key together reports no class. The turn is not
// refused for it; its Google calls are, naming that credential, and nothing is asked or sent to Google.
test("a relay that reports a credential with no billing class leaves its Google calls refused, naming the credential (#5573)", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY],
    relayBilling: null,
    confirmed: [recipient("api"), recipient("subscription")],
    turns: [
      {
        script: async (search) => {
          results.push(await search());
        },
      },
    ],
  });
  expect(results, "TRAINING_UNCLASSIFIED_RELAY_REFUSES_GOOGLE").toEqual([
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: "policy_denied",
        reason: "training_recipient_unknown",
        message: expect.stringContaining("a login and a key together"),
      }),
    }),
  ]);
  expect(outcome.warnings, "TRAINING_UNCLASSIFIED_RELAY_ASKS_NOTHING").toEqual([]);
  expect(outcome.mcp(), "TRAINING_UNCLASSIFIED_RELAY_SENDS_NOTHING").toEqual([]);
  // The cause is durable in governance, not only in the transcript (#5573 review Q7).
  expect(
    outcome.audits.map((line) => [line.outcome, line.reason, line.cause]),
    "TRAINING_UNCLASSIFIED_RELAY_AUDIT_CAUSE",
  ).toEqual([["refused", "training_recipient_unknown", "credential_unclassified"]]);
}, 60_000);

test("the warning names the origin the turn's relay reported, not the one admission looked up (#5550)", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY],
    relay: [GATEWAY],
    confirmed: [recipient("api")],
    turns: [
      {
        script: async (search) => {
          results.push(await search());
        },
      },
    ],
  });
  expect(outcome.warnings, "TRAINING_RECIPIENT_IS_RELAY_ORIGIN").toEqual([
    recipient("api", GATEWAY),
  ]);
  expect(results.map((result) => result.ok)).toEqual([true]);
}, 60_000);

test("with no owner connected the warning is not parked for a reconnect; a later call asks once the owner is back (#5550)", async () => {
  const results: (Result | "parked")[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY],
    turns: [
      {
        script: async (search, control) => {
          control.disconnect();
          // A card parked for a reconnect would leave this call waiting.
          results.push(
            await Promise.race([search(), Bun.sleep(3_000).then(() => "parked" as const)]),
          );
          await control.connect();
          results.push(await search());
        },
      },
    ],
  });
  expect(results[0], "TRAINING_NO_OWNER_SURFACE_REFUSES").toEqual(
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: "policy_denied", reason: "training_unconfirmed" }),
    }),
  );
  expect(results[1], "TRAINING_ASKS_AGAIN_ONCE_CONNECTED").toEqual(
    expect.objectContaining({ ok: true }),
  );
  expect(outcome.warnings, "TRAINING_ONE_WARNING_SHOWN").toEqual([recipient("api")]);
}, 60_000);

test("a turn the host prepared no relay for names no recipient, whatever its backend reports (#5550)", async () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const seen: { offered: boolean; recipient: unknown }[] = [];
  let offered = false;
  // A host without governed turns prepares no egress, so no relay can hold the turn: a report has nowhere to go.
  const backend = makeFakeBackend({
    id: "claude",
    startTurn: async (request) => {
      offered = typeof request.inferenceRelayOrigin === "function";
      request.inferenceRelayOrigin?.(ANTHROPIC, "api");
      request.bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        await request.bridge.google!({
          tool: "brain_google_gmail_search",
          input: { query: "in:inbox", view: "structured" },
        });
      } finally {
        request.bridge.emit({
          type: "result",
          sessionId: SESSION,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      }
    },
  });
  const googleTools = {
    call: async (turn: GoogleToolsTurn) => {
      seen.push({ offered, recipient: turn.trainingRecipient?.() ?? null });
      return {
        ok: false,
        tool: "brain_google_gmail_search",
        error: { code: "unavailable", reason: null, message: "Ithaca's mail stays home." },
      };
    },
  };
  const host = new WsHost({
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    googleTools: googleTools as never,
    isPrincipalAuthorized: (id) => id === "odysseus",
  });
  cleanups.push(() => host.close());
  await runSession(host, {
    authorization: testAuthorization("odysseus"),
    text: "Find what Penelope wrote",
    attachments: [],
  });
  expect(seen, "TRAINING_NO_RELAY_NO_RECIPIENT").toEqual([{ offered: false, recipient: null }]);
}, 30_000);

// #5550: the relay reports a second origin after the call was admitted, or while its warning is open. Through
// createApp and the real WebSocket handlers.
test("a second relay origin reported while Google answers withholds the admitted call's result (#5550)", async () => {
  const results: Result[] = [];
  let moved = false;
  const outcome = await hostedTurns({
    profiles: [KEY],
    confirmed: [recipient("api")],
    onGoogle: (control) => {
      if (!moved) {
        moved = true;
        control.report(GATEWAY);
      }
    },
    turns: [
      {
        script: async (search) => {
          results.push(await search());
          results.push(await search());
        },
      },
    ],
  });
  expect(results[0], "TRAINING_ADMITTED_CALL_WITHHELD_ON_CONFLICT").toEqual(
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: "policy_denied",
        reason: "training_recipient_unknown",
      }),
    }),
  );
  expect(results[1], "TRAINING_CONFLICT_HOLDS_FOR_THE_TURN").toEqual(
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ reason: "training_recipient_unknown" }),
    }),
  );
  expect(outcome.warnings).toEqual([]);
}, 60_000);

test("a second relay origin reported while the warning is open withdraws it: nothing is recorded or sent (#5550)", async () => {
  const results: (Result | "parked")[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY],
    hold: (control) => control.report(GATEWAY),
    turns: [
      {
        script: async (search) => {
          results.push(
            await Promise.race([search(), Bun.sleep(3_000).then(() => "parked" as const)]),
          );
        },
      },
    ],
  });
  expect(results[0], "TRAINING_OPEN_WARNING_WITHDRAWN_ON_CONFLICT").toEqual(
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: "policy_denied",
        reason: "training_recipient_unknown",
      }),
    }),
  );
  expect(outcome.warnings, "the warning was shown once").toEqual([recipient("api")]);
  expect(outcome.confirmations, "TRAINING_CONFLICT_RECORDS_NOTHING").toEqual([]);
  expect(outcome.mcp(), "TRAINING_CONFLICT_SENDS_NOTHING").toEqual([]);
}, 60_000);

// #5573: a training warning already delivered is an approval like any other across a disconnect: it stays pending,
// is redelivered when the owner reconnects, and Proceed there admits the call. It still expires with the turn.
test("a warning open when the owner's last client leaves is redelivered on reconnect, where Proceed admits the call (#5573)", async () => {
  const results: (Result | "parked")[] = [];
  let held = false;
  const outcome = await hostedTurns({
    profiles: [KEY],
    hold: (control) => {
      if (held) return false;
      held = true;
      control.disconnect();
      return true;
    },
    turns: [
      {
        script: async (search, control) => {
          const pending = search();
          while (!held) await Bun.sleep(5);
          await Bun.sleep(50);
          await control.connect();
          results.push(
            await Promise.race([pending, Bun.sleep(10_000).then(() => "parked" as const)]),
          );
        },
      },
    ],
  });
  expect(outcome.warnings, "TRAINING_REDELIVERED_ON_RECONNECT").toEqual([
    recipient("api"),
    recipient("api"),
  ]);
  expect(results[0], "TRAINING_REDELIVERED_PROCEED_ADMITS").toEqual(
    expect.objectContaining({ ok: true }),
  );
  expect(outcome.confirmations, "TRAINING_REDELIVERED_PROCEED_RECORDED").toEqual([
    { recipient_key: googleTrainingRecipientKey(recipient("api")) },
  ]);
}, 60_000);

test("a warning left pending with no owner connected expires with the turn and sends nothing (#5573)", async () => {
  const results: Result[] = [];
  const waited: number[] = [];
  const outcome = await hostedTurns({
    profiles: [KEY],
    turnTimeoutMs: 3_000,
    hold: (control) => control.disconnect(),
    turns: [
      {
        script: async (search) => {
          const started = performance.now();
          results.push(await search());
          waited.push(performance.now() - started);
        },
      },
    ],
  });
  // The card was not withdrawn at the disconnect: it waited for the turn's limit.
  expect(waited[0], "TRAINING_PENDING_WARNING_WAITS_FOR_THE_TURN_LIMIT").toBeGreaterThanOrEqual(
    1_000,
  );
  expect(results[0], "TRAINING_PENDING_WARNING_EXPIRES").toEqual(
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: "policy_denied", reason: "training_unconfirmed" }),
    }),
  );
  expect(outcome.warnings, "the warning was shown once").toEqual([recipient("api")]);
  expect(outcome.confirmations).toEqual([]);
  expect(outcome.mcp()).toEqual([]);
}, 60_000);
