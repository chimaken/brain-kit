/**
 * Google text a chat already holds (#5547): a chat's earlier Google results
 * reach a model as ordinary history, with no new Google call, so the host
 * admits a turn's inference only when its recipient holds the owner's
 * training confirmation for each Google account the chat's marker names.
 * Otherwise an interactive turn gets the training warning before anything is
 * sent, and a turn no owner can see is refused. A handoff carries the marker
 * to its destination, and a chat that holds Google results is not summarized
 * by a run no relay carries.
 *
 * Through createApp and the real WebSocket handlers, with fake `claude` and
 * `pi` backends that report their relay's origin, as the first-party relays
 * do, and ask the turn's egress to admit each model request, as
 * `startInferenceRelay` does before it forwards one. A turn no relay carries
 * is proven on the WsHost with the real gate and confirmation store.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support
 * only, the OAuth fake, and a credential home outside every temp area.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  BillingMode,
  ServerMessage,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import {
  googleTrainingRecipientKey,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createApp } from "../src/app.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations.js";
import * as training from "../src/google/training.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { WsHost } from "../src/ws/host.js";
import { runSession } from "../src/ws/run-session.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { testAuthorization } from "./helpers/principal.js";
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
const SESSION = "sess-ithaca-retained";
const DEST = "sess-ithaca-handoff";
const ACCOUNT = "odysseus@example.com";
const OTHER_ACCOUNT = "telemachus@example.com";
const GATEWAY = "https://gateway.ithaca.invalid";
/** The model provider each fake backend's relay reports (#5550): the origin it forwards to and the class it sends. */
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
type Backend = keyof typeof RECIPIENTS;
type Result = { ok: boolean; error?: { code: string; reason: string | null } };
// The toolkit handler both backends call, read from the namespace so its absence fails an assertion, not the module load.
const handleGoogleTool = (sdk as Record<string, unknown>).handleGoogleTool as
  | ((
      name: string,
      input: unknown,
      bridge: Pick<BackendBridge, "google">,
      sourceToolUseId?: string,
    ) => Promise<{ text: string; isError: boolean }>)
  | undefined;

/** The turn egress as the inference relay uses it: one operation per model request, admitted before it is forwarded. */
interface RelayEgress {
  inference(
    method: string,
    target: URL,
    signal: AbortSignal,
  ): {
    admit(): Promise<boolean>;
    reason(): string | undefined;
    finish(outcome: string, reason?: string): void;
    dispatch(send: () => void): { ok: boolean };
  };
}
/** What one model request found: whether the host admitted it, its refusal reason, and the training warnings raised before and after. */
interface Inference {
  turn: number;
  admitted: boolean | null;
  reason: string | null;
  warningsBefore: number;
  warningsAfter: number;
  /** With `withdrawBeforeDispatch`: whether the request was dispatched after its admission. */
  dispatched?: boolean;
}
interface Warning {
  recipient: GoogleTrainingModelRecipient;
  account: string;
  toolName: string;
}
interface Control {
  disconnect(): void;
}
interface TurnSpec {
  backend: Backend;
  resume?: boolean;
  /** A handoff from SESSION, into a new chat on this backend: its first model request leaves before the runtime names the chat. */
  handoff?: boolean;
  /** The owner retries the previous turn, which failed, instead of sending a message. */
  retry?: boolean;
  /** The turn fails, as a provider error would end it, so the owner may retry it. */
  fail?: boolean;
  /** Once the model request is admitted, the owner withdraws every confirmation before it is dispatched. */
  withdrawBeforeDispatch?: boolean;
  /** What the turn's relay reports instead of the backend's own recipient. */
  recipient?: GoogleTrainingModelRecipient;
  /** Runs before the turn's model request. */
  before?: (control: Control, app: Awaited<ReturnType<typeof createApp>>) => void;
  /** With `handoff`: runs once the runtime has named the destination, before the turn's second model request. */
  afterNamed?: (app: Awaited<ReturnType<typeof createApp>>) => void;
  /** A Gmail search through the host, after the model request, the way a subagent's call reaches it (`sourceToolUseId`). */
  search?: { sourceToolUseId?: string };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Google home outside every temp area (the repository's own tmp directory), mode 0700. */
function googleHome(): string {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-retained-home-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

/**
 * Hosted turns of one conversation (and its handoff) on fake `claude` and `pi` backends: each turn reports its relay,
 * asks the egress to admit one model request, and optionally searches Gmail. The owner answers every training warning
 * with `answer`.
 */
async function hosted(options: {
  turns: TurnSpec[];
  answer?: "proceed" | "decline" | ((turn: number) => "proceed" | "decline");
  /** Runs once, when the handoff summary run reads the source chat's history. */
  onSummaryHistory?: (app: Awaited<ReturnType<typeof createApp>>) => void;
  confirmed?: { recipient: GoogleTrainingModelRecipient; account?: string }[];
  between?: (index: number, app: Awaited<ReturnType<typeof createApp>>) => void;
  prepare?: boolean;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-retained-"))),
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

  const inferences: Inference[] = [],
    warnings: Warning[] = [],
    results: Result[] = [],
    summaries: string[] = [],
    drafts: Record<string, unknown>[] = [];
  let index = 0,
    finished = false,
    scriptError: unknown,
    sequence = 0;
  let control: Control | undefined;
  // What the source chat's runtime replays: something to summarize, so only the host's check can keep the summary run from starting.
  let currentApp: Awaited<ReturnType<typeof createApp>> | undefined,
    summaryHistoryHook: (() => void) | undefined;
  const histories: Record<string, SessionHistoryMessage[]> = {
    [SESSION]: [
      {
        role: "user" as const,
        content: "What did Penelope write about the suitors?",
        toolCalls: [],
        source: "typed" as const,
      },
      {
        role: "assistant" as const,
        content: "She wrote that the suitors leave at the bronze owl signal.",
        toolCalls: [],
      },
    ],
  };
  const backend = (id: Backend) =>
    makeFakeBackend({
      id,
      capabilities: { autonomous: true },
      getHistory: async (sessionId) => {
        const hook = summaryHistoryHook;
        summaryHistoryHook = undefined;
        hook?.();
        return histories[sessionId] ?? [];
      },
      startTurn: async (request: StartTurnRequest) => {
        const { bridge } = request;
        if (request.autonomous) {
          // A handoff's summary run: never on a relay.
          summaries.push(id);
          bridge.emit({
            type: "text_delta",
            text: "Telemachus keeps watch while the suitors feast.",
          });
          bridge.emit({
            type: "result",
            sessionId: SESSION,
            outcome: "success",
            durationMs: 1,
            numTurns: 1,
            isError: false,
          });
          return;
        }
        const spec = options.turns[index]!;
        await bridge.inputSafety!.ready(id, 1);
        const recipient = spec.recipient ?? RECIPIENTS[id];
        // As a first-party relay does once it has started (#5550, #5573).
        request.inferenceRelayOrigin?.(recipient.origin, recipient.billing as BillingMode);
        const sessionId = request.sessionId ?? (spec.handoff ? DEST : SESSION);
        const named = () =>
          bridge.emit({ type: "session_info", sessionId, isNew: !request.sessionId });
        let refused = false;
        // As the relay asks before it forwards a model request (`startInferenceRelay`).
        const infer = async () => {
          const egress = (request.workerSandbox as { egress?: RelayEgress } | undefined)?.egress;
          const before = warnings.length;
          const operation = egress?.inference(
            "POST",
            new URL(`${recipient.origin}/v1/messages`),
            request.signal ?? new AbortController().signal,
          );
          const admitted = operation ? await operation.admit() : null;
          let dispatched: boolean | undefined;
          if (admitted && spec.withdrawBeforeDispatch) {
            // As the relay goes on to dispatch: the owner withdraws first, and the dispatch is the last boundary.
            seedServingDb(currentApp!.db, (seeding) =>
              seeding.query("DELETE FROM google_training_confirmations").run(),
            );
            let sent = false;
            const decision = operation!.dispatch(() => {
              sent = true;
            });
            dispatched = decision.ok && sent;
          }
          inferences.push({
            turn: index,
            admitted,
            reason: operation?.reason() ?? null,
            warningsBefore: before,
            warningsAfter: warnings.length,
            ...(dispatched !== undefined ? { dispatched } : {}),
          });
          try {
            operation?.finish(admitted && dispatched !== false ? "completed" : "denied");
          } catch {
            /* Already finished by its refusal. */
          }
          refused = admitted === false;
        };
        if (!spec.handoff) named();
        try {
          spec.before?.(control!, currentApp!);
          await infer();
          if (spec.handoff) named();
          if (spec.afterNamed) {
            spec.afterNamed(currentApp!);
            await infer();
          }
          if (spec.search) {
            const toolUseId = spec.search.sourceToolUseId ?? `toolu_ithaca_${sequence++}`,
              visible =
                id === "claude"
                  ? "mcp__brain-ui__brain_google_gmail_search"
                  : "brain_google_gmail_search";
            const input = { query: "in:inbox", view: "structured" };
            const safety = bridge.inputSafety!;
            safety.admitting?.(toolUseId, visible);
            await safety.begin(toolUseId, visible, input);
            await safety.allowed?.(toolUseId);
            const answer = handleGoogleTool
              ? await handleGoogleTool("brain_google_gmail_search", input, bridge, toolUseId)
              : {
                  isError: true,
                  text: JSON.stringify({
                    ok: false,
                    error: { code: "unavailable", reason: "no_toolkit_handler" },
                  }),
                };
            await safety.result(toolUseId, visible, answer.text, true);
            results.push(JSON.parse(answer.text) as Result);
          }
        } catch (error) {
          scriptError = error;
          throw error;
        } finally {
          // A refused model request fails the turn, as the runtime reports the relay's refusal: the owner may retry it.
          bridge.emit(
            refused || spec.fail
              ? {
                  type: "result",
                  sessionId,
                  outcome: "error",
                  durationMs: 1,
                  numTurns: 1,
                  isError: true,
                  failure: {
                    errorClass: "server_error",
                    status: 403,
                    message: "The host refused this model request.",
                  },
                }
              : {
                  type: "result",
                  sessionId,
                  outcome: "success",
                  durationMs: 1,
                  numTurns: 1,
                  isError: false,
                },
          );
          finished = true;
        }
      },
    });
  const claude = backend("claude"),
    pi = backend("pi");
  claude.inferenceOrigin = async () => RECIPIENTS.claude.origin;
  pi.inferenceOrigin = async () => RECIPIENTS.pi.origin;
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
        COOKIE_SECRET: "odysseus-retained-cookie-secret-0123456789",
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry: createStaticBackendRegistry([claude, pi], "claude"),
    observability: createRecordingObservability(),
    googleOverrides: { fetch: googleTokenFetch },
    googleMcpFetch: fake.fetch,
  } as Parameters<typeof createApp>[0]);
  currentApp = app;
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
            googleTrainingRecipientKey(confirmed.recipient),
            JSON.stringify(confirmed.recipient),
            confirmed.account ?? ACCOUNT,
            owner.id,
            Date.now(),
          ),
      );
    const sent: ServerMessage[] = [];
    const handlers = createWsHandlers(app.wsHost, owner);
    const ws = {
      send: (text: string) => {
        const frame = JSON.parse(text) as ServerMessage;
        sent.push(frame);
        if (frame.type === "handoff_draft")
          drafts.push(frame as unknown as Record<string, unknown>);
        if (
          frame.type !== "tool_approval_request" ||
          frame.kind !== "google" ||
          (frame.input as { request?: unknown }).request !== "training"
        )
          return;
        const input = frame.input as { recipient: GoogleTrainingModelRecipient; account: string };
        warnings.push({
          recipient: input.recipient,
          account: input.account,
          toolName: frame.toolName,
        });
        const answer =
          typeof options.answer === "function" ? options.answer(index) : options.answer;
        const reply =
          answer === "decline"
            ? {
                type: "tool_denial",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                message: "Keep the loom's mail at home",
                channel: "card",
              }
            : {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "PROCEED" },
                channel: "card",
              };
        queueMicrotask(() => {
          void handlers.onMessage({ data: JSON.stringify(reply) } as MessageEvent, ws);
        });
      },
      close() {},
      readyState: 1,
    } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    control = { disconnect: () => handlers.onClose({ code: 1000 } as CloseEvent, ws) };
    for (const [n, spec] of options.turns.entries()) {
      index = n;
      finished = false;
      const requestId = `retained-${n}`;
      const failedTurnId = (
        sent.findLast((frame) => frame.type === "result") as { retryOfTurnId?: string } | undefined
      )?.retryOfTurnId;
      if (spec.retry)
        handlers.onMessage(
          {
            data: JSON.stringify({
              type: "retry_turn",
              sessionId: SESSION,
              failedTurnId,
              requestId,
            }),
          } as MessageEvent,
          ws,
        );
      else
        handlers.onMessage(
          {
            data: JSON.stringify({
              type: "chat_message",
              text: "What did Penelope write about the suitors?",
              requestId,
              providerId: spec.backend,
              ...(spec.resume ? { sessionId: SESSION } : {}),
              ...(spec.handoff
                ? {
                    handoff: {
                      handoffId: "h-ithaca-retained-0001",
                      sourceSessionId: SESSION,
                      references: [],
                    },
                  }
                : {}),
            }),
          } as MessageEvent,
          ws,
        );
      await until(
        () => finished && !app.isTurnActive(),
        () => ({ turn: n, inferences, warnings, last: sent.slice(-3) }),
        45_000,
      );
      if (scriptError) throw scriptError;
      options.between?.(n, app);
    }
    if (options.prepare) {
      if (options.onSummaryHistory) summaryHistoryHook = () => options.onSummaryHistory!(app);
      handlers.onMessage(
        {
          data: JSON.stringify({
            type: "handoff_prepare",
            handoffId: "h-ithaca-prepare-0001",
            sourceSessionId: SESSION,
            turns: 1,
          }),
        } as MessageEvent,
        ws,
      );
      await until(
        () => drafts.length > 0,
        () => sent.slice(-5),
        45_000,
      );
    }
    await app.wsHost.catalog.settled?.();
    const audits = (
      app.db
        .query(
          "SELECT session_id, payload FROM governance_events WHERE kind='google_call' ORDER BY rowid",
        )
        .all() as { session_id: string | null; payload: string }[]
    ).map((row): Record<string, unknown> & { sessionId: string | null } => ({
      sessionId: row.session_id,
      ...(JSON.parse(row.payload) as Record<string, unknown>),
    }));
    // Read whatever columns the marker has, so a marker without accounts fails an assertion, not the query.
    const markers = (
      app.db.query("SELECT * FROM google_chat_markers ORDER BY session_id").all() as {
        session_id: string;
        account?: string;
      }[]
    )
      .map((row) => ({ session_id: row.session_id, account: row.account ?? null }))
      .sort((a, b) => `${a.session_id} ${a.account}`.localeCompare(`${b.session_id} ${b.account}`));
    const confirmations = (
      app.db
        .query(
          "SELECT recipient_json, account FROM google_training_confirmations WHERE id NOT LIKE 'training-ithaca-%' ORDER BY rowid",
        )
        .all() as { recipient_json: string; account: string }[]
    ).map((row) => ({
      recipient: JSON.parse(row.recipient_json) as GoogleTrainingModelRecipient,
      account: row.account,
    }));
    return {
      inferences,
      warnings,
      results,
      summaries,
      drafts,
      audits,
      markers,
      confirmations,
      mcp: () => [...fake.calls],
    };
  } finally {
    await app.close();
    broker.close();
    await native.close();
  }
}

/** The owner withdraws every confirmation after the first turn. */
const withdrawAll = (n: number, app: Awaited<ReturnType<typeof createApp>>) => {
  if (n === 0)
    seedServingDb(app.db, (seeding) =>
      seeding.query("DELETE FROM google_training_confirmations").run(),
    );
};

for (const backend of ["claude", "pi"] as const) {
  test(`${backend}: a chat holding Google results warns before the next turn's inference once its confirmation is withdrawn, and Proceed admits it (#5547)`, async () => {
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      between: withdrawAll,
      turns: [
        { backend, search: {} },
        { backend, resume: true },
      ],
    });
    expect(
      outcome.results.map((result) => result.ok),
      "RETAINED_FIRST_TURN_READS",
    ).toEqual([true]);
    // The first turn's own request ran before the chat held anything; the second's waited for the warning.
    expect(outcome.inferences[1], `RETAINED_WITHDRAWN_WARNS_BEFORE_INFERENCE ${backend}`).toEqual({
      turn: 1,
      admitted: true,
      reason: null,
      warningsBefore: 0,
      warningsAfter: 1,
    });
    expect(outcome.markers, "RETAINED_CHAT_MARKED_WITH_ITS_ACCOUNT").toEqual([
      { session_id: SESSION, account: ACCOUNT },
    ]);
    expect(outcome.warnings, "RETAINED_WARNING_NAMES_RECIPIENT_AND_ACCOUNT").toEqual([
      { recipient: RECIPIENTS[backend], account: ACCOUNT, toolName: "google_retained_history" },
    ]);
    expect(outcome.confirmations, "RETAINED_PROCEED_RECORDS").toEqual([
      { recipient: RECIPIENTS[backend], account: ACCOUNT },
    ]);
  }, 90_000);

  test(`${backend}: Don't send refuses the model request, sends nothing and records why (#5547)`, async () => {
    const outcome = await hosted({
      answer: "decline",
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      between: withdrawAll,
      turns: [
        { backend, search: {} },
        { backend, resume: true },
      ],
    });
    expect(outcome.inferences[1], `RETAINED_DECLINE_REFUSES ${backend}`).toEqual({
      turn: 1,
      admitted: false,
      reason: "training_declined",
      warningsBefore: 0,
      warningsAfter: 1,
    });
    expect(outcome.confirmations, "RETAINED_DECLINE_RECORDS_NOTHING").toEqual([]);
    expect(
      outcome.audits.filter((line) => line.tool === "google_retained_history"),
      "RETAINED_REFUSAL_AUDITED",
    ).toEqual([
      expect.objectContaining({
        sessionId: SESSION,
        outcome: "refused",
        code: "approval_declined",
        reason: "training_declined",
        cause: "retained_google_data",
        operation: null,
        view: null,
      }),
    ]);
  }, 90_000);

  test(`${backend}: a retry of a failed turn runs the same check before inference, once the confirmation is withdrawn (#5547)`, async () => {
    // The second turn fails on its own, while the account is still confirmed; the owner then withdraws it and retries.
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      between: (n, app) => {
        if (n === 1)
          seedServingDb(app.db, (seeding) =>
            seeding.query("DELETE FROM google_training_confirmations").run(),
          );
      },
      turns: [
        { backend, search: {} },
        { backend, resume: true, fail: true },
        { backend, retry: true },
      ],
    });
    expect(outcome.inferences[2], `RETAINED_RETRY_WARNS_BEFORE_INFERENCE ${backend}`).toEqual({
      turn: 2,
      admitted: true,
      reason: null,
      warningsBefore: 0,
      warningsAfter: 1,
    });
    expect(outcome.inferences[1], "the failed turn ran under the confirmation").toEqual({
      turn: 1,
      admitted: true,
      reason: null,
      warningsBefore: 0,
      warningsAfter: 0,
    });
    expect(outcome.confirmations, "RETAINED_RETRY_PROCEED_RECORDS").toEqual([
      { recipient: RECIPIENTS[backend], account: ACCOUNT },
    ]);
  }, 90_000);

  test(`${backend}: a turn no owner can see is refused before inference, with no card (#5547)`, async () => {
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      between: withdrawAll,
      turns: [
        { backend, search: {} },
        { backend, resume: true, before: (control) => control.disconnect() },
      ],
    });
    expect(outcome.inferences[1], `RETAINED_UNATTENDED_REFUSES ${backend}`).toEqual({
      turn: 1,
      admitted: false,
      reason: "training_unconfirmed",
      warningsBefore: 0,
      warningsAfter: 0,
    });
    expect(
      outcome.audits
        .filter((line) => line.tool === "google_retained_history")
        .map((line) => [line.reason, line.cause]),
      "RETAINED_UNATTENDED_CAUSE",
    ).toEqual([["training_unconfirmed", "retained_google_data"]]);
  }, 90_000);

  test(`${backend}: switching to an unconfirmed origin warns before inference, naming the new recipient (#5547)`, async () => {
    const gateway: GoogleTrainingModelRecipient = {
      ...RECIPIENTS[backend],
      origin: GATEWAY,
      vendor: null,
    };
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      turns: [
        { backend, search: {} },
        { backend, resume: true, recipient: gateway },
      ],
    });
    expect(outcome.inferences[1], `RETAINED_SWITCHED_ORIGIN_WARNS ${backend}`).toEqual({
      turn: 1,
      admitted: true,
      reason: null,
      warningsBefore: 0,
      warningsAfter: 1,
    });
    expect(
      outcome.warnings.map((warning) => warning.recipient),
      "RETAINED_SWITCHED_ORIGIN_NAMED",
    ).toEqual([gateway]);
  }, 90_000);

  test(`${backend}: account A's results are not sent under a confirmation for account B (#5547)`, async () => {
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      between: (n, app) => {
        if (n === 0)
          seedServingDb(app.db, (seeding) =>
            seeding
              .query("UPDATE google_training_confirmations SET account = ?")
              .run(OTHER_ACCOUNT),
          );
      },
      turns: [
        { backend, search: {} },
        { backend, resume: true },
      ],
    });
    expect(outcome.inferences[1], `RETAINED_OTHER_ACCOUNT_DOES_NOT_COVER ${backend}`).toEqual({
      turn: 1,
      admitted: true,
      reason: null,
      warningsBefore: 0,
      warningsAfter: 1,
    });
    expect(
      outcome.warnings.map((warning) => warning.account),
      "RETAINED_WARNING_NAMES_THE_DATA_ACCOUNT",
    ).toEqual([ACCOUNT]);
  }, 90_000);
}

test("a subagent's Gmail read marks the chat with its account at the host boundary, whatever the transcript names (#5547)", async () => {
  const outcome = await hosted({
    confirmed: [{ recipient: RECIPIENTS.claude }],
    turns: [{ backend: "claude", search: { sourceToolUseId: "toolu_ithaca_agent" } }],
  });
  expect(
    outcome.results.map((result) => result.ok),
    "SUBAGENT_READ_RETURNS",
  ).toEqual([true]);
  expect(outcome.markers, "GOOGLE_SUBAGENT_READ_MARKS_ACCOUNT").toEqual([
    { session_id: SESSION, account: ACCOUNT },
  ]);
}, 60_000);

test("a handoff carries the source's marker to its destination, whose first turn warns before inference (#5547)", async () => {
  // The source runs on pi and reads Gmail; the destination is a new chat on claude, which the owner never confirmed.
  const outcome = await hosted({
    confirmed: [{ recipient: RECIPIENTS.pi }],
    turns: [
      { backend: "pi", search: {} },
      { backend: "claude", handoff: true },
    ],
  });
  expect(outcome.inferences[1], "RETAINED_HANDOFF_WARNS_BEFORE_INFERENCE").toEqual({
    turn: 1,
    admitted: true,
    reason: null,
    warningsBefore: 0,
    warningsAfter: 1,
  });
  expect(outcome.warnings, "RETAINED_HANDOFF_NAMES_DESTINATION").toEqual([
    { recipient: RECIPIENTS.claude, account: ACCOUNT, toolName: "google_retained_history" },
  ]);
  expect(outcome.markers, "HANDOFF_CARRIES_THE_MARK").toEqual([
    { session_id: DEST, account: ACCOUNT },
    { session_id: SESSION, account: ACCOUNT },
  ]);
}, 90_000);

test("a handoff destination whose link is unrecorded keeps what it inherited when its source loses its marks mid-turn (#5612 part A2's review Q1)", async () => {
  // The link write never records, so only the in-process hold names what the destination inherited. Once the chat is
  // named, the source's marks and every confirmation go, as deleting the source and withdrawing would leave them.
  const outcome = await hosted({
    confirmed: [{ recipient: RECIPIENTS.pi }],
    turns: [
      { backend: "pi", search: {} },
      {
        backend: "claude",
        handoff: true,
        before: (_control, app) => {
          Object.assign(app.wsHost.catalog, { recordHandoff: async () => false });
        },
        afterNamed: (app) => {
          seedServingDb(app.db, (seeding) => {
            seeding.query("DELETE FROM google_chat_markers WHERE session_id = ?").run(SESSION);
            seeding.query("DELETE FROM google_training_confirmations").run();
          });
        },
      },
    ],
  });
  expect(outcome.inferences.slice(1), "UNRECORDED_LINK_KEEPS_INHERITED_ACCOUNTS").toEqual([
    { turn: 1, admitted: true, reason: null, warningsBefore: 0, warningsAfter: 1 },
    { turn: 1, admitted: true, reason: null, warningsBefore: 1, warningsAfter: 2 },
  ]);
  expect(outcome.warnings.at(-1), "UNRECORDED_LINK_WARNS_FOR_INHERITED_ACCOUNT").toEqual({
    recipient: RECIPIENTS.claude,
    account: ACCOUNT,
    toolName: "google_retained_history",
  });
}, 90_000);

test("a chat holding Google results is not summarized for a handoff: the summary run has no relay to name its recipient (#5547)", async () => {
  const outcome = await hosted({
    confirmed: [{ recipient: RECIPIENTS.pi }],
    prepare: true,
    turns: [{ backend: "pi", search: {} }],
  });
  expect(outcome.summaries, "RETAINED_SUMMARY_NOT_RUN").toEqual([]);
  expect(outcome.drafts, "RETAINED_SUMMARY_REFUSED").toEqual([
    expect.objectContaining({
      state: "failed",
      message: expect.stringContaining("holds Google results"),
    }),
  ]);
  expect(
    outcome.audits
      .filter((line) => line.tool === "google_retained_history")
      .map((line) => [line.sessionId, line.reason, line.cause]),
    "RETAINED_SUMMARY_AUDITED",
  ).toEqual([[SESSION, "training_recipient_unknown", "retained_google_data"]]);
}, 60_000);

test("a source chat that receives its first Google result while its history is read is not summarized (#5547 review F2)", async () => {
  // The source holds nothing when the summary is asked for; its running turn's first Gmail result lands while the history is read.
  const outcome = await hosted({
    prepare: true,
    turns: [{ backend: "pi" }],
    onSummaryHistory: (app) => {
      seedServingDb(app.db, (seeding) =>
        seeding
          .query(
            "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)",
          )
          .run(SESSION, ACCOUNT, Date.now()),
      );
    },
  });
  expect(outcome.summaries, "RETAINED_SUMMARY_RECHECKED_AFTER_HISTORY").toEqual([]);
  expect(outcome.drafts, "RETAINED_SUMMARY_LATE_MARK_REFUSED").toEqual([
    expect.objectContaining({
      state: "failed",
      message: expect.stringContaining("holds Google results"),
    }),
  ]);
}, 60_000);

for (const backend of ["claude", "pi"] as const) {
  test(`${backend}: a confirmation withdrawn after a model request was admitted stops it at dispatch (#5547 review F4)`, async () => {
    const outcome = await hosted({
      confirmed: [{ recipient: RECIPIENTS[backend] }],
      turns: [
        { backend, search: {} },
        { backend, resume: true, withdrawBeforeDispatch: true },
      ],
    });
    expect(
      outcome.inferences[1],
      "the request was admitted while the confirmation stood",
    ).toMatchObject({ admitted: true, warningsAfter: 0 });
    expect(outcome.inferences[1]!.dispatched, `RETAINED_HOLDS_THROUGH_DISPATCH ${backend}`).toBe(
      false,
    );
  }, 90_000);
}

// ------------------------------------------------------- a turn no relay carries

test("a turn no relay carries is refused before it starts when its chat holds Google results, and starts as before when it holds none (#5547)", async () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const store = createGoogleTrainingConfirmations(db);
  const gate = training.createGoogleTrainingGate({
    store,
    brainId: "/ithaca/brain",
    principal: () => "owner",
    now: () => Date.parse("2026-07-12T09:00:00Z"),
  });
  const marks = new Map<string, string[]>([["voyage", [ACCOUNT]]]);
  const create = (training as Record<string, unknown>).createGoogleHistoryAdmission as
    | ((options: unknown) => unknown)
    | undefined;
  const history = create?.({ gate, accounts: (sessionId: string) => marks.get(sessionId) ?? [] });
  const started: (string | undefined)[] = [];
  // A backend the host has no relay for: the history it sends goes to a provider the host cannot name.
  const backend = makeFakeBackend({
    id: "fake",
    startTurn: async (request) => {
      started.push(request.sessionId);
      request.bridge.emit({
        type: "session_info",
        sessionId: request.sessionId ?? "ogygia",
        isNew: !request.sessionId,
      });
      request.bridge.emit({
        type: "result",
        sessionId: request.sessionId ?? "ogygia",
        outcome: "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const host = new WsHost({
    registry: createStaticBackendRegistry([backend], "fake"),
    catalog: createSessionCatalog(() => db),
    ...(history ? { googleHistory: history } : {}),
  } as ConstructorParameters<typeof WsHost>[0]);
  cleanups.push(() => host.close());
  const errors: string[] = [];
  const client = {
    send: (text: string) => {
      const frame = JSON.parse(text) as ServerMessage;
      if (frame.type === "error") errors.push(frame.message);
    },
  };
  host.clients.add(client as never, "odysseus");
  const authorization = testAuthorization();
  host.catalog.persistSessionStub?.("voyage", "Voyage", null, "fake", "odysseus");
  await runSession(host, {
    authorization,
    text: "Where are the suitors?",
    sessionId: "voyage",
    attachments: [],
  });
  expect(started, "RETAINED_UNRELAYED_TURN_REFUSED").toEqual([]);
  expect(
    errors.some((message) => message.includes("holds Google results")),
    "RETAINED_UNRELAYED_SAYS_WHY",
  ).toBe(true);
  // A chat that holds none starts as before.
  await runSession(host, { authorization, text: "Plan the crossing.", attachments: [] });
  expect(started, "RETAINED_UNMARKED_TURN_STARTS").toEqual([undefined]);
});
