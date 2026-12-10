import {
  createIthacaMcp,
  seedGoogleToken,
  GOOGLE_TEST_KEY,
  GOOGLE_WRITE_GRANT,
  googleTokenFetch,
  DRAFT,
  HALL,
  HALL_REPLY,
  SWINE,
  ithacaMail,
} from "./fixtures/google-host-fixture.js";
import { existsSync } from "node:fs";
import { generateSignedCookie } from "hono/cookie";
import { runCli } from "../../core/tests/cli-harness.js";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { createHash } from "node:crypto";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
/** Both first-party simulated backends through the real WebSocket bridge. No
 * executable Google transport, credentials, network or ambient Google homes. */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { handleGoogleTool, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import {
  googleTrainingRecipientKey,
  type GoogleToolCall,
  type GoogleToolResult,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { createApp } from "../src/app.js";
import { createUiDb } from "../src/db/client.js";
import { testServerConfig } from "./helpers/test-config.js";
import * as home from "../src/google/home.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { handleChatMessage } from "../src/ws/run-session.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";
import {
  GOOGLE_CARD,
  GOOGLE_MODIFY,
  googleModifyPrepared,
} from "./helpers/google-write-fixture.js";
import { prompt, type Step } from "../../common/tests/support/google-mcp.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const SESSION = "sess-ithaca-google-write";
/**
 * The model provider each fake backend names for its turns, which the owner has confirmed does not train on
 * Google data (#5127's training gate, #5550's relay recipient), so a read here reaches the turn as before.
 */
const RECIPIENTS = {
  claude: {
    kind: "model",
    backend: "claude",
    origin: "https://api.anthropic.com",
    billing: "subscription",
    vendor: "anthropic",
  },
  pi: {
    kind: "model",
    backend: "pi",
    origin: "https://api.openai.com",
    billing: "api",
    vendor: "openai",
  },
} satisfies Record<"pi" | "claude", GoogleTrainingModelRecipient>;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
type App = Awaited<ReturnType<typeof createApp>>;
interface Options {
  concrete?: boolean;
  googlePolicy?: string;
  answer?: "allow" | "edit" | "decline" | "stop" | "always" | "voice-grant";
  principal?: "agent";
  voice?: boolean;
  prepare?: (app: App) => void;
  seed?: (db: Database) => Promise<void>;
  script?: (bridge: BackendBridge) => Promise<GoogleToolResult>;
  startupFailure?: boolean;
  linkedBrain?: boolean;
  explicitLedger?: boolean;
  reversible?: "ask" | "allow";
  /** Connect without the Gmail write scope, as `brain google connect` without `--write` does (#5518). */
  readOnly?: boolean;
  /** Fake MCP answers by `<tool>` or `<tool> <id>`, and an observer of each call as it arrives. */
  mcp?: Record<string, Step | Step[]>;
  onMcp?: (app: App, name: string) => void;
  /** No training confirmation for the backend's provider and the account (#5127, #5756): the first Google call warns. */
  untrained?: boolean;
}
async function hosted(backendId: "pi" | "claude", options: Options = {}) {
  await mkdir(resolve("tmp"), { recursive: true });
  const root = await mkdtemp(resolve("tmp/google-ws-")),
    brain = resolve(root, "brain");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain);
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(
    resolve(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\ngoogle:\n  enabled: true\n  account: odysseus@example.com\n  services: [gmail]\n  modes: { reversible: ${options.reversible ?? "ask"} }\n${options.googlePolicy ?? ""}---\nIthaca's mail rules.\n`,
  );
  let app!: App;
  const fake = createIthacaMcp(options.mcp, (name) => options.onMcp?.(app, name));
  const googleHome = resolve(root, "google-home");
  await mkdir(googleHome, { mode: 0o700 });
  await seedGoogleToken(googleHome, options.readOnly ? undefined : GOOGLE_WRITE_GRANT);
  cleanups.push(() => fake.stop());
  // The fake resolves identity; no real credential is ever opened.
  const layout = spyOn(home, "googleHostLayout").mockImplementation((input) => ({
    brainPath: input.brainPath,
    dbPath: input.dbPath,
    workerMounts: [],
    transportReads: [],
  }));
  cleanups.push(() => layout.mockRestore());
  const previous = process.env.BRAIN_UI_GOOGLE_HOME;
  process.env.BRAIN_UI_GOOGLE_HOME = googleHome;
  const password = process.env.BRAIN_UI_GOOGLE_TOKEN_KEY;
  process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = GOOGLE_TEST_KEY;
  cleanups.push(() => {
    if (password === undefined) delete process.env.BRAIN_UI_GOOGLE_TOKEN_KEY;
    else process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = password;
  });
  cleanups.push(() => {
    if (previous === undefined) delete process.env.BRAIN_UI_GOOGLE_HOME;
    else process.env.BRAIN_UI_GOOGLE_HOME = previous;
  });
  await mkdir(resolve(root, "data"), { mode: 0o755 });
  const dbPath = resolve(root, "data/ui.db");
  const savedLedger = process.env.BRAIN_GOOGLE_LEDGER;
  const ledgerPath = options.explicitLedger
    ? resolve(root, "shared-ledger.sqlite")
    : dbPath + ".google-ledger.sqlite";
  if (options.explicitLedger) process.env.BRAIN_GOOGLE_LEDGER = ledgerPath;
  else delete process.env.BRAIN_GOOGLE_LEDGER;
  cleanups.push(() => {
    if (savedLedger === undefined) delete process.env.BRAIN_GOOGLE_LEDGER;
    else process.env.BRAIN_GOOGLE_LEDGER = savedLedger;
  });
  if (options.linkedBrain) await symlink(brain, resolve(root, "brain-link"));
  const brainPath = options.linkedBrain ? resolve(root, "brain-link") + "/" : brain;
  if (options.seed || options.startupFailure) {
    const db = createUiDb(dbPath);
    try {
      await options.seed?.(db);
      if (options.startupFailure)
        db.exec(
          "CREATE TRIGGER google_startup_failure BEFORE DELETE ON google_send_locks BEGIN SELECT RAISE(ABORT,'google startup injected'); END",
        );
    } finally {
      db.close();
    }
  }
  let result: GoogleToolResult | undefined,
    scriptError: unknown,
    finished = false,
    dispatches = 0,
    prepares = 0;
  const backend = makeFakeBackend({
    id: backendId,
    startTurn: async ({ bridge, inferenceRelayOrigin }) => {
      await bridge.inputSafety!.ready(backendId, 1);
      // As a first-party backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
      inferenceRelayOrigin?.(RECIPIENTS[backendId].origin, RECIPIENTS[backendId].billing);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        if (options.script) result = await options.script(bridge);
        else {
          const safety = bridge.inputSafety!,
            tool = GOOGLE_MODIFY.tool,
            id = "toolu_google_modify";
          safety.admitting?.(id, tool);
          await safety.begin(id, tool, GOOGLE_MODIFY.input);
          await safety.allowed?.(id);
          const answer = await handleGoogleTool(tool, GOOGLE_MODIFY.input, bridge);
          result = JSON.parse(answer.text);
          await safety.result(id, tool, answer.text, true);
        }
      } catch (cause) {
        scriptError = cause;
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
  // The origin the backend names for its turns: the training gate's recipient (#5127).
  backend.inferenceOrigin = async () => RECIPIENTS[backendId].origin;
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  app = await createApp({
    config: testServerConfig(
      { brain: brainPath, db: dbPath },
      {
        BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
        HOST: "127.0.0.1",
        AUTH_MODE: "password",
        NODE_ENV: "test",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("Odysseus strings the bow"),
        COOKIE_SECRET: "odysseus-google-write-cookie-secret",
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    googleMcpFetch: fake.fetch,
    googleOverrides: { fetch: googleTokenFetch },
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    googlePreparedWrites: options.concrete
      ? undefined
      : {
          "gmail.modify": async (_, call) => {
            prepares++;
            return googleModifyPrepared(call, () => {
              // T5: inspect committed storage at the actual transport boundary.
              expect(
                app.db.query("SELECT state FROM google_inverses WHERE session_id=?").get(SESSION),
                "GOOGLE_WS_INVERSE_BEFORE_DISPATCH",
              ).toEqual({ state: "prepared" });
              expect(
                queryGovernanceEvents(app.db, {
                  kinds: ["google_reversible_action"],
                  limit: 10,
                }).some((e) => e.sessionId === SESSION && e.payload.decision === "approved"),
                "GOOGLE_WS_DECISION_BEFORE_DISPATCH",
              ).toBe(true);
              dispatches++;
            });
          },
        },
  });
  cleanups.push(async () => {
    await app.close();
    broker.close();
    await native.close();
  });
  options.prepare?.(app);
  const owner = seedServingDb(app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 60,
    }),
  );
  // The owner's confirmation that this provider does not train on their data (#5127), as a first read's warning records it.
  if (!options.untrained)
    seedServingDb(app.db, (seeding) =>
      seeding
        .query(
          `INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
    VALUES (?,?,?,?,?,?,?)`,
        )
        .run(
          "training-ithaca",
          googleBrainId(brain),
          googleTrainingRecipientKey(RECIPIENTS[backendId]),
          JSON.stringify(RECIPIENTS[backendId]),
          "odysseus@example.com",
          owner.id,
          Date.now(),
        ),
    );
  const principal =
    options.principal === "agent"
      ? seedServingDb(app.db, (seeding) =>
          createPrincipal(seeding, {
            authMethod: "delegated",
            label: "Eurylochus",
            ttlSeconds: 60,
            createdBy: owner.id,
          }),
        )
      : owner;
  const sent: Array<Record<string, unknown>> = [],
    cards: Array<Record<string, unknown>> = [],
    answered = new Set<unknown>();
  const handlers = createWsHandlers(app.wsHost, principal),
    ws = {
      send: (text: string) => sent.push(JSON.parse(text)),
      close() {},
      readyState: 1,
    } as unknown as WSContext;
  await handlers.onOpen(undefined as never, ws);
  const send = (frame: Record<string, unknown>) =>
    handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
  if (options.voice) {
    const authorization = app.wsHost.coordinator.openAuthorization({
      principalId: principal.id,
      expiresAt: principal.expiresAt,
      valid: app.wsHost.isPrincipalValid(principal),
    });
    void handleChatMessage(app.wsHost, ws, {
      authorization,
      text: "Archive the message about the hall",
      attachments: [],
      requestId: "voice-google",
      work: { posture: "voice", started() {}, observe() {}, settle() {} },
    }).finally(() => {
      authorization.release();
      finished = true;
    });
  } else
    send({
      type: "chat_message",
      text: "Archive the message about the hall",
      requestId: "google-write",
    });
  const until = Date.now() + watchdogMs(45_000);
  while (!finished || app.isTurnActive()) {
    if (Date.now() > until) throw new Error(`google write turn timed out: ${JSON.stringify(sent)}`);
    for (const frame of sent) {
      if (frame.type !== "tool_approval_request" || answered.has(frame.toolUseId)) continue;
      answered.add(frame.toolUseId);
      cards.push(frame);
      const ending = options.answer ?? "allow";
      if (ending === "voice-grant") {
        send({
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "voice",
          always: true,
        });
        await Bun.sleep(20);
        expect(dispatches, "GOOGLE_VOICE_CANNOT_GRANT").toBe(0);
        expect(
          app.wsHost.coordinator.pendingApprovals.has(String(frame.toolUseId)),
          "GOOGLE_VOICE_LEAVES_CARD_PENDING",
        ).toBe(true);
        send({
          type: "tool_denial",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          message: "Keep the message",
        });
      } else if (ending === "stop") send({ type: "cancel", sessionId: SESSION });
      else
        send({
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          type: ending === "decline" ? "tool_denial" : "tool_approval",
          ...(ending === "always" ? { always: true } : {}),
          ...(ending === "decline" ? { message: "Keep it in the inbox" } : {}),
          ...(ending === "edit"
            ? {
                updatedInput: {
                  ...(frame.input as object),
                  payload: { ...GOOGLE_CARD.payload, message_ids: ["19a0c3d2e4f50602"] },
                },
              }
            : {}),
        });
    }
    await Bun.sleep(10);
  }
  if (options.answer === "stop" && cards[0]) {
    send({
      type: "tool_approval",
      toolUseId: cards[0].toolUseId,
      turnId: cards[0].turnId,
      channel: "card",
    });
    await Bun.sleep(20);
    expect(dispatches, "GOOGLE_LATE_APPROVAL_AFTER_STOP_CANNOT_DISPATCH").toBe(0);
  }
  if (scriptError) throw scriptError;
  return {
    app,
    result,
    cards,
    dispatches,
    prepares,
    sent,
    brain,
    brainPath,
    dbPath,
    ledgerPath,
    owner,
    fake,
  };
}
for (const backend of ["claude", "pi"] as const) {
  test(`google ${backend} WebSocket exact card commits decision and inverse before one invocation`, async () => {
    const f = await hosted(backend, {
      prepare: (app) => {
        const state = app.wsHost.googleState!,
          original = state.commitGoogleDecision;
        state.commitGoogleDecision = async (...args) => {
          await Bun.sleep(50);
          return original(...args);
        };
      },
    });
    expect(f.result, "GOOGLE_WS_SUCCESS").toMatchObject({
      ok: true,
      operation: "gmail.modify",
      admission: "card",
      result: GOOGLE_CARD.payload,
    });
    expect(f.cards, "GOOGLE_WS_ONE_CARD").toHaveLength(1);
    expect(f.cards[0]).toMatchObject({
      kind: "google",
      input: { ...GOOGLE_CARD, offers: { allow_always: true, allow_for_session: false } },
    });
    expect(f.dispatches, "GOOGLE_WS_SINGLE_DISPATCH").toBe(1);
  }, 60_000);
  test(`google ${backend} WebSocket voice shows no needed card and dispatches nothing`, async () => {
    const f = await hosted(backend, { voice: true });
    if (backend === "pi")
      expect(
        f.sent.some(
          (frame) =>
            frame.type === "error" && String(frame.message).includes("no voice tool posture"),
        ),
        "GOOGLE_PI_VOICE_ADMISSION_REFUSAL",
      ).toBe(true);
    else
      expect(f.result, "GOOGLE_WS_VOICE_REFUSAL").toMatchObject({
        ok: false,
        error: { reason: "voice_posture" },
      });
    expect(f.cards, "GOOGLE_WS_VOICE_NO_CARD").toHaveLength(0);
    expect(f.dispatches).toBe(0);
  }, 60_000);
  for (const answer of ["edit", "decline", "stop"] as const)
    test(`google ${backend} WebSocket ${answer} refuses without dispatch`, async () => {
      const f = await hosted(backend, { answer });
      expect(f.result, "GOOGLE_WS_DECLINED").toMatchObject({ ok: false });
      expect(f.dispatches, "GOOGLE_WS_DECLINED_NO_DISPATCH").toBe(0);
      expect(f.cards).toHaveLength(1);
    }, 60_000);
  for (const table of ["governance_events", "google_inverses"])
    test(`google ${backend} WebSocket failing ${table} commit refuses dispatch`, async () => {
      const f = await hosted(backend, {
        prepare: (app) =>
          seedServingDb(app.db, (seeding) =>
            seeding.exec(`CREATE TRIGGER fail_google BEFORE INSERT ON ${table}
      ${table === "governance_events" ? "WHEN NEW.kind='google_reversible_action'" : ""} BEGIN SELECT RAISE(ABORT,'google record injected'); END`),
          ),
      });
      expect(f.result, "GOOGLE_WS_RECORD_FAILURE").toMatchObject({
        ok: false,
        error: { reason: "recording_unavailable" },
      });
      expect(f.dispatches).toBe(0);
    }, 60_000);
  test(`google ${backend} WebSocket non-owner refuses before preparation and card`, async () => {
    const f = await hosted(backend, { principal: "agent" });
    expect(f.result).toMatchObject({ ok: false, error: { reason: "not_owner" } });
    expect(f.prepares).toBe(0);
    expect(f.cards).toHaveLength(0);
    expect(f.dispatches).toBe(0);
  }, 60_000);
}
const seedLock = async (db: Database) => {
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('old-google',1,1)").run();
  const at = Date.now();
  await createGoogleStateWrites(db).acquireSendLock({
    sessionId: "old-google",
    turnId: "old-turn",
    principalId: "odysseus",
    brainId: "brain",
    account: "ithaca",
    draftId: "r123",
    cardId: "old-card",
    hostEpoch: "old-host",
    createdAt: at,
    expiresAt: at + 60_000,
  });
};
test("google real app startup clears abandoned send locks before admitting a write", async () => {
  const f = await hosted("pi", {
    seed: seedLock,
    prepare: (app) => {
      expect(
        app.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
        "GOOGLE_APP_STARTUP_CLEARS_LOCKS",
      ).toEqual({ n: 0 });
    },
  });
  expect(f.result).toMatchObject({ ok: true });
}, 60_000);
test("google real app startup failure contains writes, leaves reads usable, and retries cleanup", async () => {
  const f = await hosted("pi", {
    seed: seedLock,
    startupFailure: true,
    script: async (bridge) => {
      expect(
        await bridge.google!({
          tool: "brain_google_gmail_read",
          input: { target: "labels", view: "structured" },
        }),
        "GOOGLE_STARTUP_FAILURE_READS_WORK",
      ).toMatchObject({ ok: true });
      return bridge.google!(GOOGLE_MODIFY);
    },
  });
  expect(f.result).toMatchObject({ ok: false, error: { reason: "state_unavailable" } });
  expect(f.cards).toHaveLength(0);
  expect(f.dispatches).toBe(0);
  seedServingDb(f.app.db, (seeding) => seeding.exec("DROP TRIGGER google_startup_failure"));
  const until = Date.now() + watchdogMs(5_000);
  while (
    (f.app.db.query("SELECT COUNT(*) n FROM google_send_locks").get() as { n: number }).n > 0
  ) {
    if (Date.now() > until) throw new Error("Google startup did not recover");
    await Bun.sleep(20);
  }
}, 60_000);

for (const backend of ["pi", "claude"] as const)
  test(`google ${backend} voice-attributed standing choice never grants`, async () => {
    const f = await hosted(backend, { answer: "voice-grant" });
    expect(f.result).toMatchObject({ ok: false, error: { reason: "declined" } });
  });

test("google symlinked host grant is listed and revoked by the CLI", async () => {
  const f = await hosted("pi", { answer: "always", linkedBrain: true, explicitLedger: true });
  expect(f.result).toMatchObject({ ok: true, admission: "card" });
  expect(existsSync(f.ledgerPath), "GOOGLE_CONFIGURED_LEDGER_USED").toBe(true);
  const env = { HOME: process.env.HOME!, BRAIN_GOOGLE_LEDGER: f.ledgerPath };
  const listed = await runCli(f.brain, ["google", "approvals", "--json"], env);
  expect(listed.code, listed.stderr).toBe(0);
  const approvals = JSON.parse(listed.stdout).data.approvals;
  expect(approvals, "GOOGLE_HOST_CLI_CANONICAL_ID").toHaveLength(1);
  expect(approvals[0].brain_id).toBe(googleBrainId(f.brain));
  const revoked = await runCli(f.brain, ["google", "revoke", approvals[0].id, "--json"], env);
  expect(revoked.code, revoked.stderr).toBe(0);
  expect(JSON.parse(revoked.stdout).data.revoked, "GOOGLE_HOST_CLI_REVOKE").toBe(true);
  const cookie = (
    await generateSignedCookie(
      "brain_ui_session",
      f.owner.id,
      "odysseus-google-write-cookie-secret",
    )
  ).split(";")[0]!;
  const response = await f.app.fetch(
    new Request("http://localhost/api/google/approvals", { headers: { cookie } }),
  );
  expect(await response.json()).toEqual({ approvals: [] });
});
test("google real app HTTP ownership refuses agents and other session owners", async () => {
  const f = await hosted("pi");
  const other = seedServingDb(f.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Penelope",
      ttlSeconds: 60,
    }),
  );
  const agent = seedServingDb(f.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "delegated",
      label: "Eurylochus",
      ttlSeconds: 60,
      createdBy: f.owner.id,
    }),
  );
  seedServingDb(f.app.db, (seeding) => {
    seeding
      .query("INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-agent',1,1)")
      .run();
    seeding
      .query(
        "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('aeaea-agent',?,1)",
      )
      .run(agent.id);
  });
  const get = async (id: string, path: string) => {
    const cookie = (
      await generateSignedCookie("brain_ui_session", id, "odysseus-google-write-cookie-secret")
    ).split(";")[0]!;
    return f.app.fetch(new Request("http://localhost" + path, { headers: { cookie } }));
  };
  expect((await get(agent.id, "/api/google/approvals")).status, "GOOGLE_REAL_HTTP_NON_OWNER").toBe(
    403,
  );
  expect(
    (await get(other.id, "/api/sessions/aeaea-agent/google/allowances")).status,
    "GOOGLE_REAL_HTTP_OTHER_SESSION",
  ).toBe(404);
  expect((await get(f.owner.id, `/api/sessions/${SESSION}/google/allowances`)).status).toBe(200);
});

test("google default ledger keeps Allow always beside a 0755 database directory", async () => {
  const f = await hosted("pi", { answer: "always" });
  expect(f.result, "GOOGLE_DEFAULT_LEDGER_0755").toMatchObject({ ok: true, admission: "card" });
  expect(f.result, "GOOGLE_DEFAULT_LEDGER_0755").not.toHaveProperty("standingChoice");
  const listed = await runCli(f.brain, ["google", "approvals", "--json"], {
    HOME: process.env.HOME!,
    BRAIN_GOOGLE_LEDGER: f.ledgerPath,
  });
  expect(listed.code, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).data.approvals, "GOOGLE_DEFAULT_LEDGER_0755").toHaveLength(1);
});

test("google real app removes old allowances before its first turn", async () => {
  await hosted("pi", {
    seed: async (db) => {
      db.run("INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-old',1,1)");
      db.run(
        "INSERT INTO google_session_allowances VALUES('aeaea-old','odysseus','brain','odysseus@example.com','gmail.modify','archive','old-epoch','policy','card',1,86400001,100)",
      );
    },
    prepare: (app) => {
      expect(
        app.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
        "GOOGLE_APP_STARTUP_OLD_ALLOWANCES",
      ).toEqual({ n: 0 });
    },
  });
});

// ------------------------------------------------------------------ #4214: send and trash over the MCP write tools

/** The draft Odysseus sends: his own, replying in the hall's conversation, which also lists the draft's message. */
const SEND_DRAFT_MESSAGE = "19a0c3d2e4f50a01",
  SENT_MESSAGE = "19a0c3d2e4f50b01";
const SEND_TO = '  gmail:\n    send_to: ["*@example.com"]\n';
const SENT_INPUT = {
  to: ["penelope@example.com"],
  subject: "Re: Suitors at the hall",
  body: "Keep them at the hall.\nO.",
  replyThreadId: HALL,
  includeSignature: false,
};
function sendMail(extra: Record<string, Step | Step[]> = {}): Record<string, Step | Step[]> {
  const fields = {
    threadId: HALL,
    labelIds: ["DRAFT"],
    sender: "odysseus@example.com",
    toRecipients: ["penelope@example.com"],
    subject: "Re: Suitors at the hall",
    plaintextBody: "Keep them at the hall.\r\nO.",
  };
  const hall = ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] };
  const message = { id: SEND_DRAFT_MESSAGE, ...fields };
  return {
    [`get_draft ${DRAFT}`]: { data: { id: DRAFT, messageId: SEND_DRAFT_MESSAGE, ...fields } },
    [`get_message ${SEND_DRAFT_MESSAGE}`]: { data: message },
    [`get_thread ${HALL}`]: {
      data: { ...hall, messages: [...hall.messages, message], messageCount: 3 },
    },
    send_message: { data: { id: SENT_MESSAGE, threadId: HALL } },
    ...extra,
  };
}
/** The test's own canonical form of a sent input: keys sorted at every level. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const SEND: GoogleToolCall = { tool: "brain_google_gmail_send", input: { draft_id: DRAFT } };

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket send: one card with exactly the send_message fields, then one send, never a draftId`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      googlePolicy: SEND_TO,
      mcp: sendMail(),
      script: async (bridge) => bridge.google!(SEND),
    });
    expect(f.result, "WS_SEND_ONE_SEND").toEqual({
      ok: true,
      tool: "brain_google_gmail_send",
      operation: "gmail.draft.send",
      effect: "irreversible",
      admission: "card",
      result: { draft_id: DRAFT, message_id: SENT_MESSAGE, thread_id: HALL },
    });
    const sends = f.fake.callsOf("send_message");
    expect(
      sends.map((request) => request.params.arguments),
      "WS_SEND_EXACT_NO_DRAFT_ID",
    ).toEqual([SENT_INPUT]);
    const digest = createHash("sha256")
      .update(sortedJson(sends[0]!.params.arguments))
      .digest("hex");
    expect(f.cards, "WS_SEND_ONE_CARD").toHaveLength(1);
    expect(f.cards[0], "WS_SEND_CARD_IS_THE_INPUT").toMatchObject({
      kind: "google",
      input: {
        operation: "gmail.draft.send",
        effect: "irreversible",
        offers: { allow_always: false, allow_for_session: false },
        payload: {
          draft_id: DRAFT,
          thread_id: HALL,
          include_signature: false,
          message: {
            digest,
            from: { address: "odysseus@example.com", display_name: null },
            to: [{ address: "penelope@example.com", display_name: null }],
            cc: [],
            bcc: [],
            reply_to: [],
            subject: "Re: Suitors at the hall",
            body_text: "Keep them at the hall.\nO.",
          },
        },
      },
    });
    const ledger = openGoogleLedger(f.ledgerPath);
    try {
      expect(ledger.sentDigest("odysseus@example.com", digest), "WS_SEND_DIGEST_RECORDED").toBe(
        "sent",
      );
    } finally {
      ledger.close();
    }
    expect(
      queryGovernanceEvents(f.app.db, { kinds: ["outward_action"], limit: 10 })
        .filter((event) => event.sessionId === SESSION)
        .map((event) => event.payload),
      "WS_SEND_OUTWARD_RECORD",
    ).toEqual([
      expect.objectContaining({
        action: "google_write",
        decision: "approved",
        target: DRAFT,
        google: expect.objectContaining({ operation: "gmail.draft.send", effect: "irreversible" }),
      }),
    ]);
    expect(
      f.app.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
      "WS_SEND_LOCK_RELEASED",
    ).toEqual({ n: 0 });
  }, 60_000);

test("google WebSocket send: the same draft sent twice in one turn goes once, and its edited approval sends nothing", async () => {
  const answers: GoogleToolResult[] = [];
  const f = await hosted("pi", {
    concrete: true,
    googlePolicy: SEND_TO,
    mcp: sendMail(),
    script: async (bridge) => {
      answers.push(await bridge.google!(SEND));
      return bridge.google!(SEND);
    },
  });
  expect(answers[0], "WS_SEND_FIRST").toMatchObject({ ok: true });
  expect(f.result, "WS_SEND_SECOND_REFUSED").toMatchObject({
    ok: false,
    error: { code: "already_sent", reason: "digest_recorded" },
  });
  expect([f.cards.length, f.fake.callsOf("send_message").length], "WS_SEND_SECOND_NO_CARD").toEqual(
    [1, 1],
  );
  const edited = await hosted("pi", {
    concrete: true,
    answer: "edit",
    googlePolicy: SEND_TO,
    mcp: sendMail(),
    script: async (bridge) => bridge.google!(SEND),
  });
  expect(edited.result, "WS_SEND_EDITED_REFUSED").toMatchObject({
    ok: false,
    error: { code: "approval_declined", reason: "edited" },
  });
  expect(edited.fake.callsOf("send_message"), "WS_SEND_EDITED_NO_SEND").toEqual([]);
}, 120_000);

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket trash: one card, one trash_message call per message, no inverse`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      mcp: archiveMail({
        [`trash_message ${HALL}`]: { data: {} },
        [`trash_message ${SWINE}`]: { data: {} },
      }),
      script: async (bridge) =>
        bridge.google!({ tool: "brain_google_gmail_trash", input: { message_ids: [HALL, SWINE] } }),
    });
    expect(f.result, "WS_TRASH_RESULT").toEqual({
      ok: true,
      tool: "brain_google_gmail_trash",
      operation: "gmail.trash",
      effect: "irreversible",
      admission: "card",
      result: { message_ids: [HALL, SWINE] },
    });
    expect(
      f.cards.map((card) => card.input),
      "WS_TRASH_ONE_CARD",
    ).toEqual([
      expect.objectContaining({
        operation: "gmail.trash",
        payload: { message_ids: [HALL, SWINE] },
      }),
    ]);
    expect(
      f.fake.callsOf("trash_message").map((request) => request.params.arguments),
      "WS_TRASH_ONE_CALL_PER_MESSAGE",
    ).toEqual([{ messageId: HALL }, { messageId: SWINE }]);
    expect(
      f.app.db.query("SELECT COUNT(*) n FROM google_inverses").get(),
      "WS_TRASH_NO_INVERSE",
    ).toEqual({ n: 0 });
  }, 60_000);

// ------------------------------------------------------------------ #4213 over the MCP write tools

/** The hall message and the swine message, each pre-read and archived through the fake MCP server. */
function archiveMail(extra: Record<string, Step | Step[]> = {}): Record<string, Step | Step[]> {
  const hall = (ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] })
    .messages[0]!;
  const swine = (
    ithacaMail()[`get_thread ${SWINE}`]!.data as { messages: Record<string, unknown>[] }
  ).messages[0]!;
  return {
    [`get_message ${HALL}`]: { data: hall },
    [`get_message ${SWINE}`]: { data: swine },
    [`update_message_labels ${HALL}`]: {
      data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] },
    },
    [`update_message_labels ${SWINE}`]: { data: { messageId: SWINE, labelIds: ["STARRED"] } },
    ...extra,
  };
}
const ARCHIVE_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
};
const ARCHIVE_SWINE: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] },
};
const ARCHIVED = { message_ids: [HALL], add_label_ids: [], remove_label_ids: ["INBOX"] };
const writesOf = (f: { fake: ReturnType<typeof createIthacaMcp> }) =>
  f.fake.callsOf("update_message_labels");
const googleCalls = (app: App) =>
  queryGovernanceEvents(app.db, { kinds: ["google_call"], limit: 50 }).filter(
    (event) => event.sessionId === SESSION,
  );

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket structured search then a card-less archive under allow records the inverse before the write`, async () => {
    let search: GoogleToolResult | undefined, atWrite: unknown;
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      mcp: archiveMail(),
      onMcp: (app, name) => {
        if (name === "update_message_labels")
          atWrite = {
            inverse: app.db
              .query("SELECT state,inverse_json FROM google_inverses WHERE session_id=?")
              .get(SESSION),
            decision: queryGovernanceEvents(app.db, {
              kinds: ["google_reversible_action"],
              limit: 10,
            }).find((event) => event.sessionId === SESSION)?.payload,
          };
      },
      script: async (bridge) => {
        search = await bridge.google!({
          tool: "brain_google_gmail_search",
          input: { query: "from:penelope", view: "structured" },
        });
        return bridge.google!(ARCHIVE_HALL);
      },
    });
    expect(search, "MCP_ARCHIVE_STRUCTURED_SEARCH").toMatchObject({
      ok: true,
      result: { view: "structured" },
    });
    expect(f.result, "MCP_ARCHIVE_CARD_LESS").toEqual({
      ok: true,
      tool: "brain_google_gmail_modify",
      operation: "gmail.modify",
      effect: "reversible",
      admission: "policy",
      result: ARCHIVED,
    });
    expect(f.cards, "MCP_ARCHIVE_NO_CARD").toEqual([]);
    expect(atWrite, "MCP_ARCHIVE_INVERSE_BEFORE_WRITE").toMatchObject({
      inverse: { state: "prepared" },
      decision: { decision: "allowed", admission: "policy", operation: "gmail.modify" },
    });
    expect(
      JSON.parse((atWrite as { inverse: { inverse_json: string } }).inverse.inverse_json),
    ).toEqual({
      kind: "gmail.modify",
      changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
    });
    expect(
      writesOf(f).map((request) => request.params.arguments),
      "MCP_ARCHIVE_ONE_CALL",
    ).toEqual([{ messageId: HALL, removeLabelIds: ["INBOX"] }]);
    expect(
      f.app.db.query("SELECT state FROM google_inverses WHERE session_id=?").get(SESSION),
    ).toEqual({ state: "confirmed" });
  }, 60_000);

test("google WebSocket archive asks after a content read tainted the session", async () => {
  let read: GoogleToolResult | undefined;
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    mcp: archiveMail(),
    script: async (bridge) => {
      read = await bridge.google!({
        tool: "brain_google_gmail_read",
        input: { target: "message", id: HALL_REPLY, view: "content" },
      });
      return bridge.google!(ARCHIVE_HALL);
    },
  });
  expect(read, "MCP_ARCHIVE_CONTENT_READ").toMatchObject({ ok: true, result: { view: "content" } });
  expect(f.cards, "MCP_ARCHIVE_TAINTED_ASKS").toHaveLength(1);
  expect(f.cards[0]).toMatchObject({
    kind: "google",
    input: {
      operation: "gmail.modify",
      tainted: true,
      payload: ARCHIVED,
      offers: { allow_always: false, allow_for_session: true },
    },
  });
  expect(f.result).toMatchObject({ ok: true, admission: "card", result: ARCHIVED });
  expect(writesOf(f)).toHaveLength(1);
}, 60_000);

test("google WebSocket archive of a message in a hidden-label thread reads as a miss and writes nothing", async () => {
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    googlePolicy: "  gmail:\n    hidden_labels: [Label_12]\n",
    mcp: archiveMail(),
    script: async (bridge) => bridge.google!(ARCHIVE_HALL),
  });
  expect(f.result, "MCP_ARCHIVE_HIDDEN_TARGET").toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  expect([f.cards.length, writesOf(f).length]).toEqual([0, 0]);
}, 60_000);

test("google WebSocket archive enforces items_per_call and reversible_per_turn", async () => {
  const answers: GoogleToolResult[] = [];
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    googlePolicy: "  limits: { items_per_call: 1, reversible_per_turn: 1 }\n",
    mcp: archiveMail(),
    script: async (bridge) => {
      answers.push(
        await bridge.google!({
          tool: "brain_google_gmail_modify",
          input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
        }),
      );
      answers.push(await bridge.google!(ARCHIVE_HALL));
      return bridge.google!(ARCHIVE_SWINE);
    },
  });
  expect(answers[0], "MCP_ARCHIVE_ITEMS_PER_CALL").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "items_per_call" },
  });
  expect(answers[1], "MCP_ARCHIVE_WITHIN_TURN").toMatchObject({ ok: true, admission: "policy" });
  expect(f.result, "MCP_ARCHIVE_TURN_LIMIT_ASKS").toMatchObject({ ok: true, admission: "card" });
  expect(f.cards).toHaveLength(1);
  expect(writesOf(f).map((request) => request.params.arguments?.messageId)).toEqual([HALL, SWINE]);
}, 60_000);

// G2: journal is kept from google, and an earlier turn of this conversation showed it (#5519).
const ROUTED_AWAY = "providers: [{ paths: [journal/**], allow: [anthropic] }]\n";
const showedJournal = (app: App) => {
  seedServingDb(app.db, (seeding) =>
    seeding
      .query(
        "INSERT INTO session_provider_exposure (turn_id, session_id, recipient, visible, hidden, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("turn-earlier", SESSION, "anthropic", '["journal"]', "[]", Date.now()),
  );
};

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket archive in a conversation routed away from Google sends Google nothing, its pre-read included (#5519)`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      googlePolicy: ROUTED_AWAY,
      prepare: showedJournal,
      mcp: archiveMail(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_ROUTED_AWAY_REFUSED").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "recipient_restricted" },
    });
    expect(f.fake.requests, "MCP_ROUTED_AWAY_NOTHING_SENT").toEqual([]);
    expect(f.cards, "MCP_ROUTED_AWAY_NO_CARD").toEqual([]);
  }, 60_000);

test("google WebSocket archive the policy denies sends Google nothing, its pre-read included (#5519)", async () => {
  const f = await hosted("pi", {
    concrete: true,
    googlePolicy: "  operations: { gmail.modify: deny }\n",
    mcp: archiveMail(),
    script: async (bridge) => bridge.google!(ARCHIVE_HALL),
  });
  expect(f.result, "MCP_DENIED_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "operation_denied" },
  });
  expect(f.fake.requests, "MCP_DENIED_NOTHING_SENT").toEqual([]);
  expect(f.cards, "MCP_DENIED_NO_CARD").toEqual([]);
}, 60_000);

/** Google asks to confirm the label update (#4211 scope 6), with dialog text the model must never see. */
const CONFIRMING = (extra: Record<string, Step | Step[]> = {}) =>
  archiveMail({
    [`update_message_labels ${HALL}`]: [
      { result: prompt() },
      { data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] } },
    ],
    ...extra,
  });

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket denies Google's confirmation of a card-less write`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_CARD_LESS_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied", reason: "confirmation_not_shown" },
    });
    expect(
      writesOf(f).map((request) => request.params.inputResponses ?? null),
      "MCP_CONFIRM_CARD_LESS_NO_ANSWER",
    ).toEqual([null]);
    expect(JSON.stringify(f.result), "MCP_CONFIRM_MODEL_NEVER_SEES").not.toMatch(
      /Penelope waits|Loom/,
    );
    expect(JSON.stringify(f.sent), "MCP_CONFIRM_NO_FRAME_CARRIES_GOOGLE_TEXT").not.toContain(
      "Penelope waits at the loom",
    );
    expect(f.cards).toEqual([]);
    expect(
      f.app.db.query("SELECT COUNT(*) n FROM google_inverses").get(),
      "MCP_CONFIRM_DENIED_WITHDRAWS_INVERSE",
    ).toEqual({ n: 0 });
    expect(
      googleCalls(f.app).map((event) => event.payload.confirmations),
      "MCP_CONFIRM_AUDIT_METADATA",
    ).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "none",
          choice: null,
          reason: "card_less",
        },
      ],
    ]);
  }, 60_000);

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket answers Google's confirmation Allow once after the call's own approved card`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_CARD_ALLOWED").toMatchObject({
      ok: true,
      admission: "card",
      result: ARCHIVED,
    });
    expect(
      writesOf(f).map((request) => request.params.inputResponses ?? null),
      "MCP_CONFIRM_ALLOW_ONCE",
    ).toEqual([
      null,
      { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
    ]);
    expect(f.cards).toHaveLength(1);
    expect(JSON.stringify(f.result)).not.toContain("Penelope waits at the loom");
    expect(googleCalls(f.app).map((event) => event.payload.confirmations)).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "card",
          choice: "ALLOW_ONCE",
          reason: null,
        },
      ],
    ]);
  }, 60_000);

for (const answer of ["edit", "decline"] as const)
  test(`google WebSocket ${answer} sends Google neither the write nor a confirmation`, async () => {
    const f = await hosted("pi", {
      concrete: true,
      answer,
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_NOT_APPROVED").toMatchObject({
      ok: false,
      error: { code: "approval_declined" },
    });
    expect(writesOf(f), "MCP_CONFIRM_NOT_APPROVED_NO_WRITE").toEqual([]);
  }, 60_000);

// ------------------------------------------------------------------ #5518 the Gmail write scope

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket write on a read-only connection refuses write_scope_missing before any pre-read, card or Google request`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      readOnly: true,
      mcp: archiveMail(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "WS_READ_ONLY_WRITE_REFUSED").toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: {
        code: "unavailable",
        reason: "write_scope_missing",
        message: expect.stringContaining("brain google connect --write"),
      },
    });
    expect(
      [f.cards.length, f.fake.requests.length, f.dispatches],
      "WS_READ_ONLY_NO_CARD_NO_REQUEST",
    ).toEqual([0, 0, 0]);
    expect(
      googleCalls(f.app).map((event) => event.payload),
      "WS_READ_ONLY_REFUSAL_AUDITED",
    ).toEqual([expect.objectContaining({ outcome: "refused", reason: "write_scope_missing" })]);
  }, 60_000);

// #5756: a Gmail write passes the training gate before anything reaches Google, its pre-reads included. Through
// createApp, the real WebSocket handlers and the toolkit handler both backends call, with the production write
// factories over the fake MCP server: with no confirmation for the turn's provider and account, each write tool shows
// Brain's warning first, and Don't send sends Google nothing.
const UNTRAINED_WRITES: GoogleToolCall[] = [
  ARCHIVE_HALL,
  { tool: "brain_google_gmail_trash", input: { message_ids: [HALL] } },
  {
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  },
  SEND,
];
for (const backend of ["claude", "pi"] as const)
  for (const call of UNTRAINED_WRITES)
    test(`google ${backend} WebSocket ${call.tool} with no training confirmation warns first, and Don't send sends Google nothing (#5756)`, async () => {
      const f = await hosted(backend, {
        concrete: true,
        untrained: true,
        answer: "decline",
        googlePolicy: SEND_TO,
        mcp: archiveMail(sendMail()),
        script: async (bridge) => bridge.google!(call),
      });
      expect(
        f.cards.map((card) => card.input),
        `WS_WRITE_TRAINING_WARNING ${call.tool}`,
      ).toEqual([
        { request: "training", recipient: RECIPIENTS[backend], account: "odysseus@example.com" },
      ]);
      expect(f.result, `WS_WRITE_TRAINING_DECLINED ${call.tool}`).toMatchObject({
        ok: false,
        error: { code: "approval_declined", reason: "training_declined" },
      });
      expect(f.fake.requests, `WS_WRITE_NOTHING_REACHES_GOOGLE ${call.tool}`).toEqual([]);
    }, 60_000);
