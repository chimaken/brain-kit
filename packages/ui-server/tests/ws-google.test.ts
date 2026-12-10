import { prompt, type Step } from "../../common/tests/support/google-mcp.js";
import type { ClientMessage, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ithacaMail } from "./fixtures/google-host-fixture.js";
/**
 * The server's own Gmail tools wiring (#4207; plan docs/plans/google-workspace.md
 * §6, §11 "End to end"): createApp builds the host Gmail tools over the host's
 * Google credential, and a first-party backend's turn reaches them through
 * the bridge with the shared toolkit handler, over the real WebSocket
 * handlers. A structured search taints nothing and the session's safety
 * projection stays normal with the call's collector obligation discharged; a
 * content read records `google_result` before its text returns, and a failed
 * record withholds it; a routing refusal sends MCP nothing; a principal other
 * than the owner is refused; a hidden-label thread is absent from search and
 * `not_found` on a read.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support only,
 * handed to createApp's internal test seam; the credential home is a fresh
 * directory outside every temp area; the token key is a sentinel.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import {
  googleTrainingRecipientKey,
  type GoogleReadAnswered,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { resendPendingInteractive } from "../src/ws/resend.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { GOVERNANCE_EVENT_SCHEMAS, queryGovernanceEvents } from "../src/governance/events.js";
import { safetyProjection } from "../src/governance/safety-store.js";
import {
  HALL,
  HALL_TEXT,
  SWINE,
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  seedGoogleToken,
  ithacaPolicy,
} from "./fixtures/google-host-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SESSION = "sess-ithaca-gmail";
const COOKIE_SECRET = "odysseus-gmail-cookie-secret-0123456789";
type Result = {
  ok: boolean;
  tool: string;
  result?: Record<string, unknown>;
  error?: { code: string; reason: string | null; message: string };
};
type Call = (tool: string, input: unknown) => Promise<Result>;
/**
 * The model provider each fake backend names for its turns (#5127): the exact origin its relay would forward
 * to. Its billing is unknown, as a backend with no billing classification reads.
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
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-gmail-home-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

async function hostedTurn(
  backendId: "pi" | "claude",
  script: (call: Call, bridge: BackendBridge) => Promise<void>,
  options: {
    scenario?: Record<string, Step | Step[]>;
    answer?: (frame: ServerMessage, resend: () => void) => ClientMessage | undefined;
    policy?: string;
    principal?: "owner" | "agent";
    exposure?: { visible: string; hidden: string };
    /** Whether the owner already confirmed the turn's provider for the account (#5127); default yes. */
    trained?: boolean;
    inspect?: (
      app: Awaited<ReturnType<typeof createApp>>,
      reload: () => Promise<void>,
      frames: string[],
      principal: ReturnType<typeof createPrincipal>,
    ) => void | Promise<void>;
    prepare?: (
      app: Awaited<ReturnType<typeof createApp>>,
      fake: ReturnType<typeof createIthacaMcp>,
    ) => void;
  } = {},
) {
  const root = await mkdtemp(),
    brain = resolve(root, "brain");
  await createFixtureBrain(ROOT, brain);
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(
    resolve(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\n${options.policy ?? ithacaPolicy()}\n---\nIthaca's Gmail rules.\n`,
  );
  const fake = createIthacaMcp(options.scenario);
  cleanups.push(() => fake.stop());
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: googleHome(),
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  await seedGoogleToken(process.env.BRAIN_UI_GOOGLE_HOME!);
  let finished = false,
    scriptError: unknown,
    sequence = 0;
  const backend = makeFakeBackend({
    id: backendId,
    startTurn: async ({ bridge, inferenceRelayOrigin }) => {
      await bridge.inputSafety!.ready(backendId, 1);
      // As a first-party backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
      inferenceRelayOrigin?.(RECIPIENTS[backendId].origin, RECIPIENTS[backendId].billing);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        // As a backend runs a tool: admitted and owed before it runs, its result recorded after.
        const call: Call = async (tool, input) => {
          const id = `toolu_ithaca_${sequence++}`,
            visible = backendId === "claude" ? `mcp__brain-ui__${tool}` : tool;
          const safety = bridge.inputSafety!;
          safety.admitting?.(id, visible);
          await safety.begin(id, visible, input as Readonly<Record<string, unknown>>);
          await safety.allowed?.(id);
          const answer = handleGoogleTool
            ? await handleGoogleTool(tool, input, bridge, id)
            : {
                isError: true,
                text: JSON.stringify({
                  ok: false,
                  tool,
                  error: { code: "unavailable", reason: "no_toolkit_handler", message: "" },
                }),
              };
          await safety.result(id, visible, answer.text, true);
          return JSON.parse(answer.text) as Result;
        };
        await script(call, bridge);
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
  // The origin the backend names for its turns: the training gate's recipient (#5127).
  backend.inferenceOrigin = async () => RECIPIENTS[backendId].origin;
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
        COOKIE_SECRET,
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    googleOverrides: { fetch: googleTokenFetch },
    googleMcpFetch: fake.fetch,
  } as Parameters<typeof createApp>[0]);
  const sent: string[] = [];
  try {
    const exposure = options.exposure;
    if (exposure)
      seedServingDb(app.db, (seeding) =>
        seeding
          .query(
            "INSERT INTO session_provider_exposure (turn_id, session_id, recipient, visible, hidden, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run("turn-earlier", SESSION, "anthropic", exposure.visible, exposure.hidden, Date.now()),
      );
    options.prepare?.(app, fake);
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus Gmail",
        ttlSeconds: 60,
      }),
    );
    if (options.trained !== false)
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
              label: "Eurylochus agent",
              ttlSeconds: 60,
              createdBy: owner.id,
            }),
          )
        : owner;
    const handlers = createWsHandlers(app.wsHost, principal),
      ws = {
        send: (text: string) => {
          sent.push(text);
          const answer = options.answer?.(JSON.parse(text) as ServerMessage, () =>
            resendPendingInteractive(app.wsHost, ws),
          );
          if (answer)
            queueMicrotask(() => {
              void handlers.onMessage({ data: JSON.stringify(answer) } as MessageEvent, ws);
            });
        },
        close() {},
        readyState: 1,
      } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    handlers.onMessage(
      {
        data: JSON.stringify({
          type: "chat_message",
          text: "Find what Penelope wrote about the suitors",
          requestId: "gmail-request",
        }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => finished && !app.isTurnActive(),
      () => sent,
      45_000,
    );
    if (scriptError) throw scriptError;
    await options.inspect?.(
      app,
      async () => {
        const before = sent.length;
        await handlers.onMessage(
          { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
          ws,
        );
        await until(
          () =>
            sent.slice(before).some((text) => {
              const frame = JSON.parse(text);
              return (
                frame.type === "error" ||
                (frame.type === "status" && frame.detail === "Session loaded")
              );
            }),
          () => sent.slice(before),
        );
      },
      sent,
      principal,
    );
    const taint = queryGovernanceEvents(app.db, { kinds: ["taint"], limit: 20 }).sort(
      (a, b) => a.id - b.id,
    );
    const audit = queryGovernanceEvents(app.db, { kinds: ["google_call"], limit: 20 }).sort(
      (a, b) => a.id - b.id,
    );
    const training = app.db
      .query(
        "SELECT recipient_key, account, principal_id FROM google_training_confirmations ORDER BY rowid",
      )
      .all();
    return { fake, sent, taint, audit, mcp: () => fake.calls, training };
  } finally {
    await app.close();
    broker.close();
    await native.close();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function mkdtemp(): Promise<string> {
  return realpathSync(mkdtempSync(join(tmpdir(), "odysseus-host-gmail-")));
}

const googleTaints = (db: Awaited<ReturnType<typeof createApp>>["db"]) =>
  queryGovernanceEvents(db, { kinds: ["taint"], limit: 20 }).filter(
    (event) => event.payload.source === "google_result",
  );

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} structured search taints nothing, keeps the session normal and discharges its obligation`, async () => {
    const results: Result[] = [];
    let owed = -1,
      projection: ReturnType<typeof safetyProjection> | undefined;
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
        );
        results.push(
          await call("brain_google_gmail_read", {
            target: "thread",
            id: SWINE,
            view: "structured",
          }),
        );
      },
      {
        inspect: (app) => {
          owed = (app.db.query("SELECT COUNT(*) n FROM safety_obligations").get() as { n: number })
            .n;
          projection = safetyProjection(app.db, null, SESSION);
        },
      },
    );
    expect(
      results.map((result) =>
        result.ok ? `${result.result!.kind}:${result.result!.view}` : result.error!.reason,
      ),
      "GMAIL_APP_STRUCTURED_RESULTS",
    ).toEqual(["search:structured", "thread:structured"]);
    for (const word of HALL_TEXT)
      expect(JSON.stringify(results), `GMAIL_APP_STRUCTURED_NO_TEXT ${word}`).not.toContain(word);
    expect(outcome.taint, "GMAIL_APP_STRUCTURED_TAINTS_NOTHING").toEqual([]);
    expect(owed, "GMAIL_APP_OBLIGATION_DISCHARGED").toBe(0);
    expect(projection, "GMAIL_APP_PROJECTION_NORMAL").toMatchObject({
      restriction: "normal",
      unresolvedCount: 0,
      coverage: { state: "complete" },
    });
    expect(outcome.mcp(), "GMAIL_APP_REACHED_MCP").toContain("search_threads");
    expect(
      outcome.audit.map(
        (event) =>
          ({
            session: event.sessionId,
            actor: event.actor,
            ...(event.payload as Record<string, unknown>),
          }) as Record<string, unknown>,
      ),
      "GMAIL_APP_AUDIT_LINES",
    ).toEqual([
      {
        session: SESSION,
        actor: "interactive",
        tool: "brain_google_gmail_search",
        operation: "gmail.search",
        view: "structured",
        outcome: "returned",
        code: null,
        reason: null,
        callId: expect.any(String),
      },
      {
        session: SESSION,
        actor: "interactive",
        tool: "brain_google_gmail_read",
        operation: "gmail.thread.get",
        view: "structured",
        outcome: "returned",
        code: null,
        reason: null,
        callId: expect.any(String),
      },
    ]);
    // Each call's line carries that call's own id (#5573).
    expect(
      new Set(outcome.audit.map((event) => (event.payload as { callId?: unknown }).callId)).size,
      "GMAIL_APP_AUDIT_CALL_IDS",
    ).toBe(2);
    expect(outcome.sent.join("\n"), "GMAIL_APP_GOOGLE_TEST_KEY_NEVER_TO_CLIENT").not.toContain(
      GOOGLE_TEST_KEY,
    );
  }, 60_000);

// #5127: through createApp, the real WebSocket handlers and the toolkit handler both backends call. With
// no confirmation for the turn's provider and account, the first read shows Brain's warning before Google
// is asked anything; the owner's Proceed is recorded and the read runs; the next read asks nothing. Don't
// send sends Google nothing and records nothing.
for (const backendId of ["pi", "claude"] as const)
  for (const choice of ["proceed", "decline"] as const)
    test(`a ${backendId} Gmail read waits for the training warning, and ${choice} decides it (#5127)`, async () => {
      const results: Result[] = [];
      const warnings: Extract<ServerMessage, { type: "tool_approval_request" }>[] = [];
      let reachedGoogle = -1;
      let fake: ReturnType<typeof createIthacaMcp> | undefined;
      const outcome = await hostedTurn(
        backendId,
        async (call) => {
          results.push(
            await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
          );
          results.push(
            await call("brain_google_gmail_read", {
              target: "thread",
              id: SWINE,
              view: "structured",
            }),
          );
        },
        {
          trained: false,
          prepare: (_app, server) => {
            fake = server;
          },
          answer: (frame) => {
            if (frame.type !== "tool_approval_request" || frame.kind !== "google") return undefined;
            warnings.push(frame);
            reachedGoogle = fake!.calls.length;
            return choice === "proceed"
              ? {
                  type: "tool_approval",
                  toolUseId: frame.toolUseId,
                  turnId: frame.turnId,
                  updatedInput: { choice: "PROCEED" },
                  channel: "card",
                }
              : {
                  type: "tool_denial",
                  toolUseId: frame.toolUseId,
                  turnId: frame.turnId,
                  message: "Keep the loom's mail at home",
                  channel: "card",
                };
          },
        },
      );
      expect(
        warnings.map((frame) => frame.input),
        "GMAIL_APP_TRAINING_WARNING",
      ).toEqual(
        choice === "proceed"
          ? [
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
            ]
          : [
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
            ],
      );
      expect(reachedGoogle, "GMAIL_APP_WARNING_BEFORE_GOOGLE").toBe(0);
      if (choice === "proceed") {
        expect(
          results.map((result) => result.ok),
          "GMAIL_APP_PROCEED_RUNS",
        ).toEqual([true, true]);
        expect(outcome.training, "GMAIL_APP_PROCEED_RECORDED").toEqual([
          {
            recipient_key: googleTrainingRecipientKey(RECIPIENTS[backendId]),
            account: "odysseus@example.com",
            principal_id: expect.any(String),
          },
        ]);
        expect(outcome.mcp(), "GMAIL_APP_READ_AFTER_PROCEED").toContain("search_threads");
      } else {
        expect(
          results.map((result) => result.error?.reason),
          "GMAIL_APP_DECLINE_REFUSES",
        ).toEqual(["training_declined", "training_declined"]);
        expect(outcome.mcp(), "GMAIL_APP_DECLINE_SENDS_GOOGLE_NOTHING").toEqual([]);
        expect(outcome.training, "GMAIL_APP_DECLINE_RECORDS_NOTHING").toEqual([]);
        for (const word of HALL_TEXT) expect(JSON.stringify(results)).not.toContain(word);
      }
    }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} content read records google_result before its text returns`, async () => {
    const results: Result[] = [];
    const recordedFirst: boolean[] = [];
    let db: Awaited<ReturnType<typeof createApp>>["db"] | undefined;
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        // Read as the text arrives: the record is already there.
        recordedFirst.push(googleTaints(db!).length === 1);
      },
      {
        prepare: (app) => {
          db = app.db;
          // A slow record: a host that returned before it settled would be seen here.
          const writes = app.wsHost.activity!.governanceWrites!,
            original = writes.firstTaint.bind(writes);
          const spy = spyOn(writes, "firstTaint").mockImplementation(
            async (...args: Parameters<typeof original>) => {
              await Bun.sleep(150);
              return original(...args);
            },
          );
          cleanups.push(() => spy.mockRestore());
        },
      },
    );
    expect(results[0], "GMAIL_APP_CONTENT_READ").toMatchObject({
      ok: true,
      result: { kind: "thread", view: "content", thread_id: HALL },
    });
    expect(JSON.stringify(results[0]), "GMAIL_APP_CONTENT_TEXT").toContain(HALL_TEXT[0]);
    expect(recordedFirst, "GMAIL_APP_TAINT_BEFORE_TEXT").toEqual([true]);
    const google = outcome.taint.filter((event) => event.payload.source === "google_result");
    expect(
      google.map((event) => ({ session: event.sessionId, tool: event.payload.tool })),
      "GMAIL_APP_CONTENT_TAINTS_SESSION",
    ).toEqual([{ session: SESSION, tool: "brain_google_gmail_read" }]);
    for (const event of google)
      expect(GOVERNANCE_EVENT_SCHEMAS.taint.payload.parse(event.payload).occurrence).toMatchObject({
        exposure: "finalized",
        admission: { trusted: false },
      });
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  for (const failure of ["rejects", "resolves unrecorded"] as const)
    test(`a ${backendId} content read whose taint record ${failure} withholds its text`, async () => {
      const results: Result[] = [];
      await hostedTurn(
        backendId,
        async (call) => {
          results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        },
        {
          prepare: (app) => {
            const writes = app.wsHost.activity!.governanceWrites!,
              original = writes.firstTaint.bind(writes);
            const spy = spyOn(writes, "firstTaint").mockImplementation(
              async (...args: Parameters<typeof original>) => {
                if ((args[0] as { payload: { source: string } }).payload.source !== "google_result")
                  return original(...args);
                // The store's answer for a restricted turn whose record was lost: nothing kept, nothing thrown.
                if (failure === "resolves unrecorded") return false;
                throw new Error("safety store refused the Gmail record");
              },
            );
            cleanups.push(() => spy.mockRestore());
          },
        },
      );
      expect(results[0], "GMAIL_APP_UNRECORDED_WITHHELD").toMatchObject({
        ok: false,
        error: { code: "recording_unavailable" },
      });
      expect(JSON.stringify(results), "GMAIL_APP_WITHHELD_NO_TEXT").not.toContain(HALL_TEXT[0]);
    }, 60_000);

// #5537 (review C1): the host marks the chat while the turn runs, before the result returns. The turn's Activity
// withholds model text from that mark on, whatever frames the backend sent: here the read reaches the host in no
// tool frame of the turn's own, as a subagent's own call can, so only the host's mark can tell the recorder.
for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} turn's Activity withholds a subagent's text from the moment the host marks its chat (#5537)`, async () => {
    const subagent = backendId === "claude" ? "Agent" : "subagent",
      echo = `Penelope writes: ${HALL_TEXT[0]}`;
    let read: Result | undefined,
      marked: unknown,
      hits: string[] = [],
      input: unknown;
    await hostedTurn(
      backendId,
      async (call, bridge) => {
        bridge.emit({ type: "tool_use_start", toolUseId: "toolu_agent_hall", toolName: subagent });
        bridge.emit({
          type: "tool_use_complete",
          toolUseId: "toolu_agent_hall",
          toolName: subagent,
          input: { prompt: "Read the hall thread" },
        });
        read = await call("brain_google_gmail_read", { target: "thread", id: HALL });
        bridge.activity?.({
          kind: "subagent_transcript",
          toolUseId: "toolu_agent_hall",
          role: "assistant",
          text: echo,
        });
        bridge.emit({
          type: "tool_result",
          toolUseId: "toolu_agent_hall",
          output: echo,
          isError: false,
        });
      },
      {
        inspect: (app) => {
          // The turn has ended: its teardown waited for every Activity write it submitted.
          marked = app.db.query("SELECT session_id FROM google_chat_markers").all();
          const tables = (
            app.db
              .query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'activity%'",
              )
              .all() as { name: string }[]
          ).map((row) => row.name);
          hits = tables.filter((table) =>
            JSON.stringify(app.db.query(`SELECT * FROM "${table}"`).all()).includes(HALL_TEXT[0]!),
          );
          const event = app.db
            .query(
              "SELECT payload FROM activity_events WHERE span_id = 'toolu_agent_hall' AND event_type = 'tool_input'",
            )
            .get() as { payload: string } | null;
          input = event ? (JSON.parse(event.payload) as { v: unknown }).v : null;
        },
      },
    );
    expect(read, "LATCH_READ_RETURNED").toMatchObject({
      ok: true,
      result: { kind: "thread", view: "content" },
    });
    expect(marked, "LATCH_HOST_MARKED_CHAT").toEqual([{ session_id: SESSION }]);
    // Before the mark, the subagent call's input is recorded as in any chat: the turn did not start withheld.
    expect(input, "LATCH_INPUT_BEFORE_MARK_KEPT").toBe(
      JSON.stringify({ prompt: "Read the hall thread" }),
    );
    expect(hits, "LATCH_HOST_MARK_WITHHOLDS").toEqual([]);
  }, 60_000);

// G2: journal is kept from google; an earlier turn of this conversation showed it.
const ROUTED = `${ithacaPolicy()}\nproviders: [{ paths: [journal/**], allow: [anthropic] }]`;

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} conversation shown a folder kept from google is refused every read, and MCP is sent nothing`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
      },
      { policy: ROUTED, exposure: { visible: '["journal"]', hidden: "[]" } },
    );
    for (const result of results)
      expect(result, `GMAIL_APP_ROUTING_RESTRICTED ${result.tool}`).toMatchObject({
        ok: false,
        error: { code: "policy_denied", reason: "recipient_restricted" },
      });
    expect(outcome.mcp(), "GMAIL_APP_ROUTING_SENDS_NOTHING").toEqual([]);
    expect(outcome.taint, "GMAIL_APP_ROUTING_NOTHING_TAINTED").toEqual([]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} principal other than the owner is refused before anything is sent`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "labels" }));
      },
      { principal: "agent" },
    );
    for (const result of results)
      expect(result, `GMAIL_APP_NOT_OWNER ${result.tool}`).toMatchObject({
        ok: false,
        error: { code: "policy_denied", reason: "not_owner" },
      });
    expect(outcome.mcp(), "GMAIL_APP_NOT_OWNER_SENDS_NOTHING").toEqual([]);
    expect(
      outcome.audit.map((event) => [event.payload.outcome, event.payload.reason]),
      "GMAIL_APP_NOT_OWNER_AUDITED",
    ).toEqual([
      ["refused", "not_owner"],
      ["refused", "not_owner"],
    ]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} hidden-label thread is absent from search and not_found on a read, as a real miss reads`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: "19a0c3d2e4f5ffff" }),
        );
      },
      { policy: ithacaPolicy({ hidden: ["Label_12"] }) },
    );
    const threads = (
      results[0]!.result as { threads: { thread_id: string }[] } | undefined
    )?.threads.map((hit) => hit.thread_id);
    expect(threads, "GMAIL_APP_HIDDEN_ABSENT_FROM_SEARCH").toEqual([SWINE]);
    expect(results[1], "GMAIL_APP_HIDDEN_NOT_FOUND").toEqual({
      ok: false,
      tool: "brain_google_gmail_read",
      error: {
        code: "not_found",
        reason: null,
        message: "No such Gmail thread, message or draft was found.",
      },
    });
    expect(results[1], "GMAIL_APP_HIDDEN_READS_AS_A_MISS").toEqual(results[2]);
    expect(outcome.taint, "GMAIL_APP_HIDDEN_NOTHING_TAINTED").toEqual([]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`google ${backendId} read approval is a host card, a session grant answers once and reload replays the display event`, async () => {
    const results: Result[] = [];
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    let replayed: ServerMessage[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail],
        },
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : undefined,
        inspect: async (app, reload, frames) => {
          expect(
            app.db.query("SELECT answered_count FROM google_read_grants").all(),
            "GOOGLE_WS_GRANT_COUNT",
          ).toEqual([{ answered_count: 1 }]);
          expect(
            frames
              .map((text) => JSON.parse(text))
              .filter((frame) => frame.type === "google_read_answered"),
            "GOOGLE_WS_LIVE_EXACTLY_ONCE",
          ).toHaveLength(1);
          const before = frames.length;
          await reload();
          replayed = frames.slice(before).map((text) => JSON.parse(text));
          expect(
            app.wsHost.googleReadGrants!.answers(SESSION),
            "GOOGLE_WS_PERSISTED_ANSWER",
          ).toHaveLength(1);
        },
      },
    );
    expect(
      results.map((x) => x.ok),
      "GOOGLE_WS_READS",
    ).toEqual([true, true]);
    expect(JSON.stringify(results), "GOOGLE_WS_DIALOG_NOT_MODEL").not.toContain(
      "Penelope waits at the loom",
    );
    const cards = outcome.sent
      .map((text) => JSON.parse(text) as ServerMessage)
      .filter((frame) => frame.type === "tool_approval_request");
    expect(cards, "GOOGLE_WS_ONE_CARD").toHaveLength(1);
    expect(cards[0], "GOOGLE_WS_CARD_NAMES").toMatchObject({
      kind: "google",
      rememberable: false,
      sourceToolUseId: "toolu_ithaca_0",
      toolName:
        backendId === "claude"
          ? "mcp__brain-ui__brain_google_gmail_read"
          : "brain_google_gmail_read",
      input: { request: "read", message: "Penelope waits at the loom", sessionGrant: true },
    });
    expect(
      replayed.filter((frame) => frame.type === "google_read_answered"),
      "GOOGLE_WS_REPLAY",
    ).toHaveLength(1);
    expect(JSON.stringify(outcome.audit), "GOOGLE_WS_AUDIT_NO_DIALOG").not.toContain(
      "Penelope waits at the loom",
    );
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`google ${backendId} pending read redelivery keeps its causing step and answers its original request`, async () => {
    const cards: Extract<ServerMessage, { type: "tool_approval_request" }>[] = [];
    const results: Result[] = [];
    await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!],
        },
        answer: (frame, resend) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame);
          if (cards.length === 1) {
            // Leave the actual coordinator request pending, then run the path
            // used when a client reconnects. Answer only the redelivered card.
            queueMicrotask(resend);
            return;
          }
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            updatedInput: { choice: "ALLOW_ONCE" },
            channel: "card",
          };
        },
        inspect: (app) => {
          expect(app.wsHost.coordinator.pendingApprovals.size).toBe(0);
        },
      },
    );
    expect(cards, "GOOGLE_PENDING_REDELIVERED").toHaveLength(2);
    expect(cards[0]!.toolUseId).toStartWith("google-read-");
    expect(cards[0]!.sourceToolUseId).toBe("toolu_ithaca_0");
    expect(cards[1], "GOOGLE_PENDING_REDELIVERY_CORRELATION").toEqual(cards[0]);
    expect(
      results.map((result) => result.ok),
      "GOOGLE_REDELIVERY_ANSWERS_ORIGINAL",
    ).toEqual([true]);
  }, 60_000);

test("google WebSocket denial sends DENY_ONCE and returns approval_denied", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurn(
    "pi",
    async (call) => {
      results.push(
        await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
      );
    },
    {
      scenario: {
        [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!],
      },
      answer: (frame) =>
        frame.type === "tool_approval_request"
          ? {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              message: "Keep weaving",
            }
          : undefined,
    },
  );
  expect(results, "GOOGLE_WS_DENIAL").toEqual([
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: "approval_denied" }),
    }),
  ]);
  expect(
    outcome.fake.requests
      .filter((r) => r.params.inputResponses)
      .map((r) => r.params.inputResponses),
    "GOOGLE_WS_DENY_SENT",
  ).toEqual([{ approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } }]);
}, 60_000);

// #5478: the chat's one answer to a Google card it cannot read is a plain denial echoing the card's turn. The app
// host refuses any approval of such a card and redelivers it; it takes that denial and settles the card with it.
test("google app host refuses an approval of a card that is neither shape, and settles the chat's plain denial", async () => {
  const decisions: unknown[] = [];
  const answered: string[] = [];
  const outcome = await hostedTurn(
    "pi",
    async (_call, bridge) => {
      decisions.push(
        await bridge.requestPermission({
          toolUseId: "ithaca-unreadable",
          toolName: "brain_google_gmail_modify",
          kind: "google",
          input: { operation: "gmail.modify", payload: { message_ids: ["shroud"] } },
        }),
      );
    },
    {
      answer: (frame) => {
        if (frame.type !== "tool_approval_request" || frame.toolUseId !== "ithaca-unreadable")
          return undefined;
        answered.push(answered.length === 0 ? "approval" : "denial");
        return answered.length === 1
          ? {
              type: "tool_approval",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              channel: "card",
            }
          : {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              message: "Denied by user",
              channel: "card",
              turnId: frame.turnId,
            };
      },
    },
  );
  expect(answered, "GOOGLE_UNREADABLE_APPROVAL_REFUSED_AND_REDELIVERED").toEqual([
    "approval",
    "denial",
  ]);
  expect(decisions, "GOOGLE_UNREADABLE_DENIAL_SETTLES").toEqual([
    { behavior: "deny", message: "Denied by user" },
  ]);
  expect(outcome.mcp(), "GOOGLE_UNREADABLE_SENDS_GOOGLE_NOTHING").toEqual([]);
}, 60_000);

// ── #5388: the owner sees an answered item only for a read the host answered: live, on resume, and from the
// session route. A read it declined shows none, even when the delete of its recorded answer fails. ──

/** The chat as the session route returns it to the signed-in owner. */
async function routeAnswers(
  app: Awaited<ReturnType<typeof createApp>>,
  principal: ReturnType<typeof createPrincipal>,
) {
  const cookie = (
    await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
  ).split(";")[0]!;
  const response = await app.fetch(
    new Request(`http://127.0.0.1/api/sessions/${SESSION}`, { headers: { cookie } }),
  );
  expect(response.status, "GOOGLE_ROUTE_OK").toBe(200);
  return ((await response.json()) as { googleReadAnswers?: GoogleReadAnswered[] })
    .googleReadAnswers;
}
type Answered = {
  live: GoogleReadAnswered[];
  replayed: GoogleReadAnswered[];
  routed: GoogleReadAnswered[] | undefined;
  rows: unknown;
};
const answeredFrames = (frames: string[]) =>
  frames
    .map((text) => JSON.parse(text) as ServerMessage)
    .flatMap((frame) =>
      frame.type === "google_read_answered" ? [frame.answer as GoogleReadAnswered] : [],
    );
/**
 * One read answered by a session grant (a thread read twice: the owner's card grants the session, the grant
 * answers the second read), or one search hit's read answered by its search. `prepare` installs a fault.
 */
async function answeredRead(
  path: "grant" | "search hit",
  prepare?: (app: Awaited<ReturnType<typeof createApp>>) => void,
) {
  const mail = ithacaMail()[`get_thread ${HALL}`]!;
  const results: Result[] = [];
  const seen: Answered = { live: [], replayed: [], routed: undefined, rows: undefined };
  const outcome = await hostedTurn(
    "pi",
    async (call) => {
      if (path === "grant")
        for (let i = 0; i < 2; i++)
          results.push(
            await call("brain_google_gmail_read", {
              target: "thread",
              id: HALL,
              view: "structured",
            }),
          );
      else
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
    },
    {
      scenario:
        path === "grant"
          ? { [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail] }
          : {
              search_threads: [{ result: prompt() }, { data: { threads: [{ id: HALL }] } }],
              [`get_thread ${HALL}`]: [{ result: prompt() }, mail],
            },
      answer: (frame) =>
        frame.type === "tool_approval_request"
          ? {
              type: "tool_approval",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              updatedInput: { choice: "ALLOW_ONCE" },
              forSession: path === "grant",
              channel: "card",
            }
          : undefined,
      prepare,
      inspect: async (app, reload, frames, principal) => {
        seen.rows = app.db.query("SELECT COUNT(*) AS n FROM google_read_answers").get();
        seen.live = answeredFrames(frames);
        const before = frames.length;
        await reload();
        seen.replayed = answeredFrames(frames.slice(before));
        seen.routed = await routeAnswers(app, principal);
      },
    },
  );
  return {
    ...seen,
    results,
    approvals: outcome.audit.flatMap(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    ),
  };
}

for (const path of ["grant", "search hit"] as const)
  test(`google ${path} answer is delivered live, replayed on resume and returned by the session route (#5388)`, async () => {
    const seen = await answeredRead(path);
    const kind = path === "grant" ? "grant" : "search";
    expect(seen.approvals.at(-1), "GOOGLE_WS_5388_ANSWERED_AUDIT").toEqual({
      tool: "get_thread",
      answeredBy: kind,
      choice: "ALLOW_ONCE",
      reason: null,
    });
    expect(seen.rows, "GOOGLE_WS_5388_ONE_ROW").toEqual({ n: 1 });
    expect(seen.live, "GOOGLE_WS_5388_LIVE").toEqual([
      expect.objectContaining({
        tool: "get_thread",
        choice: "ALLOW_ONCE",
        answeredBy: expect.objectContaining({ kind }),
      }),
    ]);
    expect(seen.replayed, "GOOGLE_WS_5388_REPLAYED").toEqual(seen.live);
    expect(seen.routed, "GOOGLE_WS_5388_ROUTED").toEqual(seen.live);
  }, 60_000);

for (const path of ["grant", "search hit"] as const)
  for (const fault of ["credential loss", "uncertain commit"] as const)
    test(`google ${path} answer declined after ${fault} with a failed delete is neither replayed nor returned by the session route (#5388)`, async () => {
      const seen = await answeredRead(path, (app) => {
        const store = app.wsHost.googleReadGrants!,
          google = app.wsHost.google!;
        const record = store.recordAnswer.bind(store),
          status = google.status.bind(google);
        let lost = false;
        const spies = [
          spyOn(store, "recordAnswer").mockImplementation(async (answer) => {
            await record(answer);
            if (fault === "credential loss") lost = true;
            else throw new Error("The loom ledger reply was lost");
          }),
          // The host's credential lapses once the answer is recorded.
          spyOn(google, "status").mockImplementation(async (...args) => {
            const current = await status(...args);
            return lost
              ? { ...current, state: "unavailable" as const, reason: "home_unset" as const }
              : current;
          }),
          // The delete is refused before it removes anything: the row stays.
          spyOn(store, "discardAnswer").mockRejectedValue(
            new Error("The loom ledger refused the delete"),
          ),
        ];
        cleanups.push(() => {
          for (const spy of spies) spy.mockRestore();
        });
      });
      expect(seen.approvals.at(-1), "GOOGLE_WS_5388_DECLINE_REASON").toEqual({
        tool: "get_thread",
        answeredBy: "none",
        choice: null,
        reason: "approval_storage_unavailable",
      });
      expect(seen.results.at(-1), "GOOGLE_WS_5388_READ_DECLINED").toMatchObject(
        path === "grant"
          ? { ok: false, error: { code: "approval_denied" } }
          : { ok: true, result: { kind: "search", threads: [] } },
      );
      expect(seen.rows, "GOOGLE_WS_5388_ROW_LEFT").toEqual({ n: 1 });
      expect(seen.live, "GOOGLE_WS_5388_NOTHING_LIVE").toEqual([]);
      expect(seen.replayed, "GOOGLE_WS_5388_NOTHING_REPLAYED").toEqual([]);
      expect(seen.routed, "GOOGLE_WS_5388_NOTHING_ROUTED").toEqual([]);
    }, 60_000);

// ── #5433: a session grant the host withdrew is never listed as live by the grants route, even when its end fails ──

/** The chat's read grants as the grants route lists them to the signed-in owner. */
async function routeGrants(
  app: Awaited<ReturnType<typeof createApp>>,
  principal: ReturnType<typeof createPrincipal>,
) {
  const cookie = (
    await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
  ).split(";")[0]!;
  const response = await app.fetch(
    new Request(`http://127.0.0.1/api/sessions/${SESSION}/google/read-grants`, {
      headers: { cookie },
    }),
  );
  expect(response.status, "GOOGLE_GRANTS_ROUTE_OK").toBe(200);
  return ((await response.json()) as { grants: { id: string }[] }).grants;
}

for (const fault of [
  "the write's reply is lost",
  "the credential is lost after the write",
] as const)
  test(`google session grant withdrawn because ${fault}, with its end refused, is not listed by the grants route (#5433)`, async () => {
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    const results: Result[] = [];
    let rows: unknown, listed: unknown;
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: { [`get_thread ${HALL}`]: [{ result: prompt() }, mail] },
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : undefined,
        prepare: (app) => {
          const store = app.wsHost.googleReadGrants!,
            google = app.wsHost.google!;
          const grant = store.grant.bind(store),
            status = google.status.bind(google);
          let lose = false;
          const spies = [
            spyOn(store, "grant").mockImplementation(async (...args) => {
              await grant(...args);
              if (fault === "the write's reply is lost")
                throw new Error("The loom ledger reply was lost");
              lose = true;
            }),
            // The check after the write finds the credential lost. It is back by the time the owner lists the grants.
            spyOn(google, "status").mockImplementation(async (...args) => {
              const current = await status(...args);
              if (!lose) return current;
              lose = false;
              return { ...current, state: "unavailable" as const, reason: "home_unset" as const };
            }),
          ];
          cleanups.push(() => {
            for (const spy of spies) spy.mockRestore();
          });
          // The database refuses every delete of a grant row before it removes anything, the void after a lost
          // credential and the grant's end alike: the row stays. The refusal reaches them through the store.
          seedServingDb(app.db, (seeding) =>
            seeding.run(
              "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
            ),
          );
        },
        inspect: async (app, _reload, _frames, principal) => {
          rows = app.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
          listed = await routeGrants(app, principal);
        },
      },
    );
    const approvals = outcome.audit.flatMap(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    );
    // Each fault's reason before #5433: the failed write's own, and the fail-closed catch for a check that throws.
    expect(approvals.at(-1), "GOOGLE_WS_5433_DECLINE_REASON").toEqual({
      tool: "get_thread",
      answeredBy: "none",
      choice: null,
      reason:
        fault === "the write's reply is lost"
          ? "grant_storage_failed"
          : "approval_storage_unavailable",
    });
    expect(results, "GOOGLE_WS_5433_READ_DECLINED").toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "approval_denied" }),
      }),
    ]);
    expect(rows, "GOOGLE_WS_5433_ROW_LEFT").toEqual({ n: 1 });
    expect(listed, "GOOGLE_WS_5433_NOT_LISTED").toEqual([]);
  }, 60_000);

// ── #5450: grants the host voided stay void when the delete fails, until a delete succeeds or the host restarts ──

for (const loss of ["reads unavailable", "reads as another account"] as const)
  test(`google session grants voided because the credential ${loss}, with the delete refused, are neither listed nor used once it reads the same again (#5450)`, async () => {
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    const results: Result[] = [];
    let credential: "same" | "lost" = "same",
      cards = 0;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    let afterVoid: unknown, rows: unknown, listed: unknown;
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        // The owner allows the thread read for the session: one grant.
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        // A read while the credential is lost: the host voids the brain's grants, and the database refuses the delete.
        credential = "lost";
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        afterVoid = app!.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
        // The credential reads as the same credential grant again.
        credential = "same";
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail],
        },
        // The first card allows the session; a later card allows only its own read.
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: cards++ === 0,
                channel: "card",
              }
            : undefined,
        prepare: (ready) => {
          app = ready;
          const google = ready.wsHost.google!,
            status = google.status.bind(google);
          const spy = spyOn(google, "status").mockImplementation(async (...args) => {
            const current = await status(...args);
            if (credential === "same") return current;
            return loss === "reads unavailable"
              ? { ...current, state: "unavailable" as const, reason: "home_unset" as const }
              : { ...current, account: { ...current.account!, email: "eurylochus@example.com" } };
          });
          cleanups.push(() => {
            spy.mockRestore();
          });
          // The database refuses every delete of a grant row before it removes anything: the void's delete fails.
          seedServingDb(ready.db, (seeding) =>
            seeding.run(
              "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
            ),
          );
        },
        inspect: async (ready, _reload, _frames, principal) => {
          rows = ready.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
          listed = await routeGrants(ready, principal);
        },
      },
    );
    const approvals = outcome.audit.map(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    );
    expect(results[0], "GOOGLE_WS_5450_SESSION_GRANTED").toMatchObject({ ok: true });
    expect(results[1], "GOOGLE_WS_5450_LOST_READ_REFUSED").toMatchObject({ ok: false });
    expect(afterVoid, "GOOGLE_WS_5450_VOID_REFUSED").toEqual({ n: 1 });
    // The later read raises a card again: the earlier grant does not answer it.
    expect(approvals.at(-1), "GOOGLE_WS_5450_LATER_READ_NOT_ANSWERED_BY_THE_GRANT").toEqual([
      { tool: "get_thread", answeredBy: "card", choice: "ALLOW_ONCE", reason: null },
    ]);
    expect(results[2], "GOOGLE_WS_5450_LATER_READ_ANSWERED").toMatchObject({ ok: true });
    expect(rows, "GOOGLE_WS_5450_ROW_LEFT").toEqual({ n: 1 });
    expect(listed, "GOOGLE_WS_5450_NOT_LISTED").toEqual([]);
  }, 60_000);
