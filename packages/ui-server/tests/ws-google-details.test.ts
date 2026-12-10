/**
 * The Gmail display route through the real app (#4207; plan §9, "Results"):
 * createApp mounts it over the host's Google credential; the chat's owner
 * reads the full body of a message its turn's Gmail read returned, beyond
 * the model's cap; a message no result in the session returned, a delegated
 * agent and a thread hidden since are refused; and detail reads leave the
 * session as they found it: no taint, the same history, the next turn's
 * request the same as a session's that read nothing.
 *
 * Keyless and offline: the fake MCP server only; the credential home is a fresh
 * directory outside every temp area.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal, type Principal } from "../src/db/principals.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import {
  HALL_REPLY,
  SWINE,
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  seedGoogleToken,
  ithacaMail,
  ithacaPolicy,
  longLetter,
} from "./fixtures/google-host-fixture.js";
import { prompt } from "../../common/tests/support/google-mcp.ts";
import { seedServingDb } from "./helpers/serving-seed.js";
import { Hono } from "hono";
import {
  resolveGooglePolicy,
  structuredGmailMessageResult,
} from "@schlessera/brain-common/internal/google-operations";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import {
  googleTrainingRecipientKey,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createGoogleDetailRoutes } from "../src/routes/google-details.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SECRET = "odysseus-gmail-details-cookie-secret-0123";
const LETTER = longLetter(40_000);
// The turns' model recipient, which the owner has already confirmed for the account (#5127's training gate).
const RECIPIENT = {
  kind: "model",
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription",
  vendor: "anthropic",
} satisfies GoogleTrainingModelRecipient;
function confirmTraining(
  app: Awaited<ReturnType<typeof createApp>>,
  brain: string,
  owner: Principal,
) {
  seedServingDb(app.db, (seeding) =>
    seeding
      .query(
        `INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
    VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        "training-ithaca",
        googleBrainId(brain),
        googleTrainingRecipientKey(RECIPIENT),
        JSON.stringify(RECIPIENT),
        "odysseus@example.com",
        owner.id,
        Date.now(),
      ),
  );
}

test("the owner reads a returned message's full body; detail reads leave the session's history, taint and next turn unchanged", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-gmail-details-"))),
    brain = resolve(root, "brain");
  await createFixtureBrain(ROOT, brain);
  const policy = (hidden?: string[]) =>
    writeFile(
      resolve(brain, "context/policies/governance.md"),
      `---\nschema_version: 1\n${ithacaPolicy(hidden ? { hidden } : {})}\n---\nIthaca's Gmail rules.\n`,
    );
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await policy();
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const homeRoot = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-gmail-details-home-"))),
    home = join(homeRoot, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const fake = createIthacaMcp({ [`get_message ${HALL_REPLY}`]: LETTER.answer });
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: home,
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  await seedGoogleToken(process.env.BRAIN_UI_GOOGLE_HOME!);
  const histories: Record<string, SessionHistoryMessage[]> = {};
  const requests: StartTurnRequest[] = [];
  let finished = 0;
  const backend = makeFakeBackend({
    id: "claude",
    histories,
    startTurn: async (request) => {
      requests.push(request);
      const { bridge } = request;
      await bridge.inputSafety!.ready("claude", 1);
      // As the Claude backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
      request.inferenceRelayOrigin?.(RECIPIENT.origin, RECIPIENT.billing);
      const sessionId = request.sessionId ?? `sess-ithaca-${requests.length}`;
      bridge.emit({ type: "session_info", sessionId, isNew: !request.sessionId });
      try {
        if (!request.sessionId) {
          const input = { target: "message" as const, id: HALL_REPLY, view: "content" as const };
          const result = await bridge.google!({ tool: "brain_google_gmail_read", input });
          histories[sessionId] = [
            { role: "user", content: request.prompt, toolCalls: [] },
            {
              role: "assistant",
              content: "Telemachus sailed for Pylos.",
              toolCalls: [
                {
                  id: "read-reply",
                  name: "mcp__brain-ui__brain_google_gmail_read",
                  input,
                  output: JSON.stringify(result),
                  isError: !result.ok,
                },
              ],
            },
          ];
        }
      } finally {
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
        finished++;
      }
    },
  });
  backend.inferenceOrigin = async () => RECIPIENT.origin;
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
        COOKIE_SECRET: SECRET,
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    googleOverrides: { fetch: googleTokenFetch },
    googleMcpFetch: fake.fetch,
  } as Parameters<typeof createApp>[0]);
  try {
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Penelope's loom",
        ttlSeconds: 600,
      }),
    );
    confirmTraining(app, brain, owner);
    const agent = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "delegated",
        label: "Suitor agent",
        createdBy: owner.id,
        ttlSeconds: 600,
      }),
    );
    const cookie = async (principal: Principal) =>
      (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(";")[0]!;
    const get = async (path: string, principal: Principal) =>
      app.fetch(
        new Request(`http://localhost/api${path}`, {
          headers: { cookie: await cookie(principal) },
        }),
      );
    async function chat(text: string, sessionId?: string) {
      const before = finished,
        handlers = createWsHandlers(app.wsHost, owner),
        sent: string[] = [];
      const ws = {
        send: (frame: string) => {
          sent.push(frame);
        },
        close() {},
        readyState: 1,
      } as WSContext;
      await handlers.onOpen(undefined as never, ws);
      handlers.onMessage(
        {
          data: JSON.stringify({
            type: "chat_message",
            text,
            requestId: `gmail-details-${requests.length}`,
            ...(sessionId ? { sessionId } : {}),
          }),
        } as MessageEvent,
        ws,
      );
      await until(
        () => finished > before && !app.isTurnActive(),
        () => sent,
        45_000,
      );
      handlers.onClose({ code: 1000 } as CloseEvent, ws);
    }

    await chat("What did Telemachus write?");
    await chat("What did Telemachus write?");
    const [read, control] = ["sess-ithaca-1", "sess-ithaca-2"];
    const output = histories[read]![1]!.toolCalls![0]!.output!;
    expect(
      (JSON.parse(output) as { ok: boolean }).ok,
      `GMAIL_DETAIL_READ_RETURNED: ${output.slice(0, 600)}`,
    ).toBe(true);
    const turnResult = JSON.parse(output) as {
      result: {
        message: { untrusted: { body_text: string; body_truncated: boolean; body_length: number } };
      };
    };
    expect(turnResult.result.message.untrusted, "GMAIL_DETAIL_MODEL_CAPPED").toMatchObject({
      body_truncated: true,
      body_length: LETTER.text.length,
    });
    expect(turnResult.result.message.untrusted.body_text).not.toContain("The end of Pylos.");
    const taints = (sessionId: string) =>
      queryGovernanceEvents(app.db, { sessionId, kinds: ["taint"], limit: 50 }).map(
        (event) => event.id,
      );
    const readTaints = taints(read);
    expect(readTaints.length, "GMAIL_TOOL_READ_TAINTS").toBe(1);
    const historyBefore = JSON.stringify(await (await get(`/sessions/${read}`, owner)).json());

    const path = `/sessions/${read}/google/gmail/messages/${HALL_REPLY}/body`;
    const response = await get(path, owner);
    expect(response.status, "GMAIL_DETAIL_APP_BODY").toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json(), "GMAIL_DETAIL_APP_FULL_BODY").toEqual({
      message_id: HALL_REPLY,
      body_text: LETTER.text,
      body_length: LETTER.text.length,
      body_truncated: false,
    });
    expect(
      (await get(`/sessions/${read}/google/gmail/messages/${SWINE}/body`, owner)).status,
      "GMAIL_DETAIL_APP_NOT_IN_SESSION",
    ).toBe(404);
    expect((await get(path, agent)).status, "GMAIL_DETAIL_APP_AGENT_NOT_OWNER").toBe(403);
    expect(
      (await get(`/sessions/${read}/google/gmail/messages/Penelope/body`, owner)).status,
      "GMAIL_DETAIL_APP_ID",
    ).toBe(400);
    // Hidden since the turn read it: the current policy decides, and it reads as a miss.
    await policy(["Label_12"]);
    const hidden = await get(path, owner);
    expect([hidden.status, await hidden.json()], "GMAIL_DETAIL_APP_HIDDEN_SINCE").toEqual([
      404,
      {
        error: {
          code: "not_found",
          reason: null,
          message: "No such Gmail thread, message or draft was found.",
        },
      },
    ]);
    await policy();
    // Google asks approval for the body read and this route has no card: a refusal, not an upstream failure.
    LETTER.answer.result = prompt();
    const asked = await get(path, owner);
    delete LETTER.answer.result;
    expect(
      [asked.status, ((await asked.json()) as { error: { code: string } }).error.code],
      "GMAIL_DETAIL_APP_APPROVAL",
    ).toEqual([403, "approval_denied"]);

    expect(taints(read), "GMAIL_DETAIL_READS_NEVER_TAINT").toEqual(readTaints);
    expect(
      JSON.stringify(await (await get(`/sessions/${read}`, owner)).json()),
      "GMAIL_DETAIL_HISTORY_UNCHANGED",
    ).toBe(historyBefore);

    // The next turn: the backend is handed exactly what the session that read nothing is handed.
    await chat("And then?", read);
    await chat("And then?", control);
    const handed = (request: StartTurnRequest) =>
      JSON.stringify({
        prompt: request.prompt,
        attachments: request.attachments ?? null,
        profileId: request.profileId ?? null,
        thinkingLevel: request.thinkingLevel ?? null,
        budgetContext: request.budgetContext ?? null,
        sessionBudgetLimits: request.sessionBudgetLimits ?? null,
        client: request.client ?? null,
        posture: request.posture ?? null,
        noGrantSurface: request.noGrantSurface ?? null,
        enforceAllowedTools: request.enforceAllowedTools ?? null,
      });
    const [next, controlNext] = [requests.at(-2)!, requests.at(-1)!];
    expect([next.sessionId, controlNext.sessionId]).toEqual([read, control]);
    expect(handed(next), "GMAIL_DETAIL_NEXT_TURN_UNCHANGED").toBe(handed(controlNext));
    expect(next.prompt, "GMAIL_DETAIL_NEVER_IN_PROMPT").not.toContain("The end of Pylos.");
  } finally {
    await app.close();
    broker.close();
    await native.close();
    fake.stop();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
}, 90_000);

test("a body read Google asks about is answered by the chat's session grant for reading emails; without one it is refused and Google gets no answer (#5278)", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-gmail-details-grant-"))),
    brain = resolve(root, "brain");
  await createFixtureBrain(ROOT, brain);
  const policy = (hidden?: string[]) =>
    writeFile(
      resolve(brain, "context/policies/governance.md"),
      `---\nschema_version: 1\n${ithacaPolicy(hidden ? { hidden } : {})}\n---\nIthaca's Gmail rules.\n`,
    );
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await policy();
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const homeRoot = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-gmail-details-grant-home-"))),
    home = join(homeRoot, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  // Google asks before every message read: the turn's read, then the route's under the grant, then two the route cannot answer.
  const fake = createIthacaMcp({
    [`get_message ${HALL_REPLY}`]: [
      { result: prompt() },
      LETTER.answer,
      { result: prompt() },
      LETTER.answer,
      { result: prompt() },
      { result: prompt() },
    ],
  });
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: home,
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  await seedGoogleToken(process.env.BRAIN_UI_GOOGLE_HOME!);
  const histories: Record<string, SessionHistoryMessage[]> = {};
  const session = "sess-ithaca-grant";
  let finished = 0;
  const backend = makeFakeBackend({
    id: "claude",
    histories,
    startTurn: async (request) => {
      const { bridge } = request;
      await bridge.inputSafety!.ready("claude", 1);
      request.inferenceRelayOrigin?.(RECIPIENT.origin, RECIPIENT.billing);
      bridge.emit({ type: "session_info", sessionId: session, isNew: true });
      try {
        const input = { target: "message" as const, id: HALL_REPLY, view: "content" as const };
        const result = await bridge.google!({ tool: "brain_google_gmail_read", input });
        histories[session] = [
          { role: "user", content: request.prompt, toolCalls: [] },
          {
            role: "assistant",
            content: "Telemachus sailed for Pylos.",
            toolCalls: [
              {
                id: "read-reply",
                name: "mcp__brain-ui__brain_google_gmail_read",
                input,
                output: JSON.stringify(result),
                isError: !result.ok,
              },
            ],
          },
        ];
      } finally {
        bridge.emit({
          type: "result",
          sessionId: session,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
        finished++;
      }
    },
  });
  backend.inferenceOrigin = async () => RECIPIENT.origin;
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
        COOKIE_SECRET: SECRET,
        BRAIN_UI_MODEL_DISCOVERY: "0",
        BRAIN_UI_PRICING_DISCOVERY: "0",
      },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    googleOverrides: { fetch: googleTokenFetch },
    googleMcpFetch: fake.fetch,
  } as Parameters<typeof createApp>[0]);
  try {
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Penelope's loom",
        ttlSeconds: 600,
      }),
    );
    confirmTraining(app, brain, owner);
    const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(
      ";",
    )[0]!;
    const get = (path: string) =>
      app.fetch(new Request(`http://localhost/api${path}`, { headers: { cookie } }));
    // The owner answers the turn's read card "Allow for this session".
    const handlers = createWsHandlers(app.wsHost, owner),
      sent: string[] = [];
    const ws = {
      send: (frame: string) => {
        sent.push(frame);
        const card = JSON.parse(frame) as { type: string; toolUseId?: string; turnId?: string };
        if (card.type === "tool_approval_request")
          queueMicrotask(() => {
            void handlers.onMessage(
              {
                data: JSON.stringify({
                  type: "tool_approval",
                  toolUseId: card.toolUseId,
                  turnId: card.turnId,
                  updatedInput: { choice: "ALLOW_ONCE" },
                  forSession: true,
                  channel: "card",
                }),
              } as MessageEvent,
              ws,
            );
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
          text: "What did Telemachus write?",
          requestId: "gmail-details-grant",
        }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => finished > 0 && !app.isTurnActive(),
      () => sent,
      45_000,
    );
    const grants = () =>
      app.db.query("SELECT id, operation, answered_count FROM google_read_grants").all() as {
        id: string;
        operation: string;
        answered_count: number;
      }[];
    const allowOnce = () =>
      fake.requests
        .filter((request) => request.params.inputResponses)
        .map((request) => request.params.inputResponses);
    expect(
      grants().map((row) => [row.operation, row.answered_count]),
      "GMAIL_DETAIL_GRANT_FROM_CARD",
    ).toEqual([["gmail.message.get", 0]]);
    const [grant] = grants();
    expect(allowOnce(), "the turn's card sent its one answer").toHaveLength(1);
    const routeAudits = () =>
      queryGovernanceEvents(app.db, { sessionId: session, kinds: ["google_call"], limit: 50 })
        .map((event) => event.payload as { tool: string; outcome: string; approvals?: unknown[] })
        .filter((event) => event.tool === "gmail_message_body");

    const path = `/sessions/${session}/google/gmail/messages/${HALL_REPLY}/body`;
    const granted = await get(path);
    expect(granted.status, "GMAIL_DETAIL_GRANT_BODY").toBe(200);
    expect(await granted.json(), "GMAIL_DETAIL_GRANT_FULL_BODY").toEqual({
      message_id: HALL_REPLY,
      body_text: LETTER.text,
      body_length: LETTER.text.length,
      body_truncated: false,
    });
    expect(allowOnce(), "GMAIL_DETAIL_GRANT_ALLOW_ONCE").toEqual(
      [1, 2].map(() => ({
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      })),
    );
    expect(
      grants().map((row) => row.answered_count),
      "GMAIL_DETAIL_GRANT_COUNTED",
    ).toEqual([1]);
    // The same answered record a model read under the grant leaves: session-only display data, no causing call.
    const answers = app.wsHost.googleReadGrants!.answers(session);
    expect(answers, "GMAIL_DETAIL_GRANT_ANSWERED_RECORD").toEqual([
      expect.objectContaining({
        sessionId: session,
        operation: "gmail.message.get",
        tool: "get_message",
        choice: "ALLOW_ONCE",
        answeredBy: { kind: "grant", id: grant!.id },
      }),
    ]);
    expect(answers[0], "GMAIL_DETAIL_GRANT_NAMES_NO_CALL").not.toHaveProperty("sourceToolUseId");
    expect(routeAudits().at(-1), "GMAIL_DETAIL_GRANT_AUDIT").toMatchObject({
      outcome: "returned",
      approvals: [{ tool: "get_message", answeredBy: "grant", choice: "ALLOW_ONCE", reason: null }],
    });

    // No grant: Google asks, the route refuses with a reason the owner can act on, and Google gets no answer.
    seedServingDb(app.db, (seeding) => seeding.query("DELETE FROM google_read_grants").run());
    const ungranted = await get(path);
    expect(
      [
        ungranted.status,
        ((await ungranted.json()) as { error: { code: string; reason: string } }).error,
      ],
      "GMAIL_DETAIL_NO_GRANT_REFUSED",
    ).toEqual([
      403,
      expect.objectContaining({ code: "approval_denied", reason: "no_session_grant" }),
    ]);
    expect(allowOnce(), "GMAIL_DETAIL_NO_GRANT_NO_ALLOW_ONCE").toHaveLength(2);
    expect(routeAudits().at(-1), "GMAIL_DETAIL_NO_GRANT_AUDIT").toMatchObject({
      outcome: "refused",
      approvals: [{ tool: "get_message", answeredBy: "none", choice: null }],
    });

    // While a label is hidden, the same refusal reads as a miss.
    await policy(["Label_99"]);
    const hidden = await get(path);
    expect([hidden.status, await hidden.json()], "GMAIL_DETAIL_NO_GRANT_HIDDEN_IS_A_MISS").toEqual([
      404,
      {
        error: {
          code: "not_found",
          reason: null,
          message: "No such Gmail thread, message or draft was found.",
        },
      },
    ]);
    expect(allowOnce(), "GMAIL_DETAIL_HIDDEN_NO_ALLOW_ONCE").toHaveLength(2);
    expect(
      app.wsHost.googleReadGrants!.answers(session),
      "only the granted read left an answered record",
    ).toHaveLength(1);
    handlers.onClose({ code: 1000 } as CloseEvent, ws);
  } finally {
    await app.close();
    broker.close();
    await native.close();
    fake.stop();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
}, 90_000);

test("the route hands the host its chat, the hash of the policy it decides with, and a request that stops standing when the login, the chat's ownership or the chat goes, or the request ends (#5278)", async () => {
  const db = createUiDb(":memory:");
  try {
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Penelope's loom",
      ttlSeconds: 600,
    });
    const google = resolveGooglePolicy({
      enabled: true,
      account: "odysseus@example.com",
      services: ["gmail"],
    });
    const reply = ithacaMail()[`get_message ${HALL_REPLY}`]!.data as McpMessage;
    const output = JSON.stringify({
      ok: true,
      tool: "brain_google_gmail_read",
      result: { kind: "message", ...structuredGmailMessageResult(reply, {}) },
    });
    const state = { valid: true, owned: true, retired: false };
    const handed: unknown[] = [];
    let request: { policyHash: string | null; isCurrent: () => boolean } | undefined;
    const app = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", owner);
        await next();
      })
      .route(
        "/api",
        createGoogleDetailRoutes({
          tools: {
            messageBody: async (principalId, policy, messageId, sessionId, given) => {
              handed.push({
                principalId,
                policy,
                messageId,
                sessionId,
                policyHash: given?.policyHash,
              });
              request = given;
              return {
                ok: true,
                body: {
                  message_id: messageId,
                  body_text: "I will sail for Pylos.",
                  body_length: 22,
                  body_truncated: false,
                },
              };
            },
          },
          policy: () => ({ google, hash: "ithaca-policy" }),
          principalValid: () => state.valid,
          owns: () => state.owned,
          retired: () => state.retired,
          history: async () => [
            {
              role: "assistant",
              content: "Telemachus sailed for Pylos.",
              toolCalls: [
                {
                  id: "read-reply",
                  name: "brain_google_gmail_read",
                  input: {},
                  output,
                  isError: false,
                },
              ],
            },
          ],
        }),
      );
    const path = `/api/sessions/sess-ithaca/google/gmail/messages/${HALL_REPLY}/body`;
    expect((await app.request(path)).status, "GMAIL_DETAIL_ROUTE_SERVES").toBe(200);
    expect(handed, "GMAIL_DETAIL_ROUTE_HANDS_CHAT_AND_POLICY_HASH").toEqual([
      {
        principalId: owner.id,
        policy: google,
        messageId: HALL_REPLY,
        sessionId: "sess-ithaca",
        policyHash: "ithaca-policy",
      },
    ]);
    expect(request!.isCurrent(), "GMAIL_DETAIL_ROUTE_REQUEST_STANDS").toBe(true);
    for (const lost of ["valid", "owned", "retired"] as const) {
      state[lost] = lost === "retired";
      expect(request!.isCurrent(), `GMAIL_DETAIL_ROUTE_REQUEST_LAPSES ${lost}`).toBe(false);
      Object.assign(state, { valid: true, owned: true, retired: false });
    }
    const ended = new AbortController();
    expect((await app.request(path, { signal: ended.signal })).status).toBe(200);
    expect(request!.isCurrent(), "a live request stands").toBe(true);
    ended.abort();
    expect(request!.isCurrent(), "GMAIL_DETAIL_ROUTE_REQUEST_ENDED").toBe(false);
  } finally {
    db.close();
  }
});
