/**
 * Voice withholding (#5127; ruling 7, Nov 30 Q7): a voice session started in a
 * chat that holds Google results carries none of their text unless the owner
 * confirmed that voice provider for the policy's account. Proven where the
 * history is assembled (`readLiveHistory`), on both actual adapters over real
 * loopback Bun WebSockets, and through the conversation host. Keyless; the
 * repo preload refuses non-loopback network.
 *
 * The chat's marker (#5547) is read when the history is assembled and before
 * every send: a subagent's read, which leaves no Google call in the
 * transcript, and a typed turn's read while a voice session is open both
 * withhold the text, and a confirmation for another account covers none of it.
 */
import { afterEach, expect, test } from "bun:test";
import type { DialoguePage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type {
  ConversationHistoryEnvelope,
  LiveConversationProvider,
  LiveConversationSession,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import { firstGoogleMessage, isGoogleToolCall } from "../src/ws/live-history";
import { readLiveHistory } from "./helpers/live-history";
import type { WsHost } from "../src/ws/host";
import { createGeminiConversationProvider } from "../src/voice/gemini-conversation";
import { createGptLiveConversationProvider } from "../src/voice/gpt-live-conversation";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost as Host } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { GOOGLE_RESULT_WITHHELD } from "../src/ws/conversation";
import { makeFakeBackend } from "./helpers/fake-backend";
import { fakeLiveProvider, SILENCE, type FakeLiveSession } from "./helpers/live-conversation";
import { testPrincipal } from "./helpers/principal";
import { until } from "../../../tests/helpers/until";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations";
import { googleVoiceConfirmed } from "../src/google/training";
import { createGoogleTrainingConfirmationRoutes } from "../src/routes/google-training-confirmations";

const cleanups: (() => void | Promise<void>)[] = [];
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  Object.defineProperty(globalThis, "WebSocket", descriptor);
});

/** What a Gmail result put into the chat: the model quoted it, a task reported it, a voice reply repeated it. */
const MAIL = "Penelope writes that the suitors leave at the bronze owl signal.";
// A user message the host recorded as typed: an unsourced one is never sent to voice (`readLiveHistory`).
const msg = (
  role: "user" | "assistant",
  content: string,
  extra: Partial<SessionHistoryMessage> = {},
): SessionHistoryMessage => ({
  role,
  content,
  toolCalls: [],
  ...(role === "user" ? { source: "typed" as const } : {}),
  ...extra,
});
const gmail = (name: string) => ({
  id: "toolu_loom",
  name,
  input: { query: "from:penelope", view: "content" },
  output: `{"ok":true,"result":"${MAIL}"}`,
});

/** Before the first Gmail call, a typed exchange; from it on, a model that has the result. */
function chat(toolName: string): SessionHistoryMessage[] {
  return [
    msg("user", "Plan Telemachus's crossing.", { turnId: "t0" }),
    msg("assistant", "The crossing leaves at dawn.", { turnId: "t0" }),
    msg("user", "What did Penelope write?", { turnId: "t1" }),
    msg("assistant", `She wrote: ${MAIL}`, { turnId: "t1", toolCalls: [gmail(toolName)] }),
    msg("user", "Summarise it for the crew.", { turnId: "t2" }),
    msg("assistant", `For the crew: ${MAIL}`, { turnId: "t2" }),
  ];
}

const page: DialoguePage = {
  ownerId: "ithaca",
  generation: 1,
  through: 2,
  coverage: "complete",
  records: [
    {
      sequence: 1,
      identity: "heard",
      evidence: {
        kind: "voice",
        conversationId: "old",
        epoch: 1,
        providerId: "gemini-live",
        event: {
          kind: "unassigned_input_fragment",
          sequence: 0,
          text: "Tell me about the mast.",
          timing: { kind: "unavailable" },
        },
      },
    },
    {
      sequence: 2,
      identity: "reply",
      evidence: {
        kind: "voice",
        conversationId: "old",
        epoch: 1,
        providerId: "gemini-live",
        event: {
          kind: "output_transcript",
          sequence: 0,
          outputId: "o",
          text: `Earlier I said: ${MAIL}`,
        },
      },
    },
  ],
};

/** A host whose chat holds `native`, and whose stored voice conversation reported `MAIL` as a task's result. */
function source(native: SessionHistoryMessage[]) {
  const stored = {
    id: "old",
    principalId: "odysseus",
    epoch: 1,
    sessionId: "voyage",
    receipts: [
      {
        provenance: "typed",
        turnId: "t2",
        submitted: "Summarise it for the crew.",
        state: "completed",
        requestId: "r2",
        epoch: 1,
      },
    ],
    results: [{ requestId: "r2", facts: `Task result: ${MAIL}` }],
  };
  const records = [
    ...page.records,
    {
      sequence: 3,
      identity: "request",
      evidence: { kind: "request", requestId: "r2", turnId: "t2" },
    },
    {
      sequence: 4,
      identity: "backend",
      evidence: {
        kind: "backend",
        turnId: "t2",
        start: 0,
        end: native[5]!.content.length,
        text: native[5]!.content,
        digest: Bun.SHA256.hash(native[5]!.content, "hex"),
      },
    },
  ] as DialoguePage["records"];
  const host = {
    historySettled: async () => {},
    catalog: {
      dialogueRead: async () => ({ ...page, through: 4, records }),
      dialogueOwnerForId: () => ({ id: "ithaca", generation: 1 }),
      getStoredBackendId: () => "fake",
      loadConversation: async () => stored,
    },
    registry: { getBackendForSession: async () => ({ getHistory: async () => native }) },
    prepareHistory: (_id: string, m: SessionHistoryMessage[]) => m,
  } as unknown as WsHost;
  return host;
}
const texts = (out: ConversationHistoryEnvelope | undefined) =>
  out!.items.flatMap((i) => ("text" in i ? [i.text] : []));

/** A chat whose Gmail read a Claude subagent made: the parent transcript names only the `Agent` call and its answer. */
function subagentChat(): SessionHistoryMessage[] {
  const agent = {
    id: "toolu_agent",
    name: "Agent",
    input: { prompt: "Read Penelope's latest mail" },
    output: `Penelope wrote: ${MAIL}`,
  };
  return [
    msg("user", "Plan Telemachus's crossing.", { turnId: "t0" }),
    msg("assistant", "The crossing leaves at dawn.", { turnId: "t0" }),
    msg("user", "What did Penelope write?", { turnId: "t1" }),
    msg("assistant", `She wrote: ${MAIL}`, { turnId: "t1", toolCalls: [agent] }),
    msg("user", "Summarise it for the crew.", { turnId: "t2" }),
    msg("assistant", `For the crew: ${MAIL}`, { turnId: "t2" }),
  ];
}
const ACCOUNT = "odysseus@example.com";
const OTHER_ACCOUNT = "telemachus@example.com";

test("Google tool calls are found under either backend's name", () => {
  expect(isGoogleToolCall("mcp__brain-ui__brain_google_gmail_read"), "CLAUDE_NAME").toBe(true);
  expect(isGoogleToolCall("brain_google_gmail_search"), "PI_NAME").toBe(true);
  expect(isGoogleToolCall("brain_add")).toBe(false);
  expect(isGoogleToolCall("not_brain_google_gmail_read")).toBe(false);
  expect(firstGoogleMessage(chat("brain_google_gmail_search"))).toBe(3);
  expect(firstGoogleMessage([msg("user", "No mail here.")])).toBe(-1);
});

for (const toolName of ["mcp__brain-ui__brain_google_gmail_search", "brain_google_gmail_search"]) {
  test(`an unconfirmed voice provider gets none of a Google result's text (${toolName})`, async () => {
    let held: boolean | undefined;
    const out = await readLiveHistory(
      source(chat(toolName)),
      "odysseus",
      { sessionId: "voyage" },
      () => true,
      {
        confirmed: () => false,
        held: (found) => {
          held = found;
        },
      },
    );
    expect(held, "VOICE_LEARNS_CHAT_HOLDS_GOOGLE").toBe(true);
    expect(JSON.stringify(out), "VOICE_HISTORY_WITHHOLDS_GOOGLE_TEXT").not.toContain("bronze owl");
    expect(
      texts(out),
      "the owner's own words and speech stay, and what came before the first call",
    ).toEqual(
      expect.arrayContaining([
        "Plan Telemachus's crossing.",
        "The crossing leaves at dawn.",
        "What did Penelope write?",
        "Summarise it for the crew.",
        "Tell me about the mast.",
      ]),
    );
    expect(out!.coverage, "VOICE_HISTORY_SAYS_INCOMPLETE").toMatchObject({
      state: "partial",
      reasons: expect.arrayContaining(["source_unavailable"]),
    });
    expect(Object.isFrozen(out)).toBe(true);
  });
}

test("a confirmed voice provider gets the chat as before; a confirmation check that throws is no", async () => {
  const confirmed = await readLiveHistory(
    source(chat("brain_google_gmail_read")),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    { confirmed: () => true },
  );
  // The model's quote, the task's result (which stands for its turn's answer) and the earlier voice reply.
  const all = [`She wrote: ${MAIL}`, `Task result: ${MAIL}`, `Earlier I said: ${MAIL}`];
  expect(
    texts(confirmed).filter((t) => t.includes("bronze owl")),
    "VOICE_CONFIRMED_GETS_HISTORY",
  ).toEqual(expect.arrayContaining(all));
  const throwing = await readLiveHistory(
    source(chat("brain_google_gmail_read")),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    {
      confirmed: () => {
        throw new Error("unreadable");
      },
    },
  );
  expect(JSON.stringify(throwing), "VOICE_UNKNOWN_IS_UNCONFIRMED").not.toContain("bronze owl");
  // No caller's check at all is no confirmation either.
  expect(
    JSON.stringify(
      await readLiveHistory(
        source(chat("brain_google_gmail_read")),
        "odysseus",
        { sessionId: "voyage" },
        () => true,
      ),
    ),
  ).not.toContain("bronze owl");
});

test("a voice confirmation Settings gives is seen by the next voice history assembly, and so is its withdrawal (#4218)", async () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const store = createGoogleTrainingConfirmations(db);
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus" } as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleTrainingConfirmationRoutes({
      brainId: "brain-ithaca",
      store,
      authorized: (id) => id === "odysseus",
      voice: {
        account: () => ACCOUNT,
        // A verified connection to the policy's account (#4218 review F1).
        status: async () => ({
          state: "available",
          reason: null,
          account: { email: ACCOUNT, subject: null },
          revocation: null,
          disconnect: null,
        }),
      },
    }),
  );
  const post = (path: string, body: unknown) =>
    app.request(`/api/google/training-confirmations/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  // The check app.ts gives the conversation host: this provider, for the account the chat's marker names.
  const assemble = () =>
    readLiveHistory(
      source(chat("brain_google_gmail_read")),
      "odysseus",
      { sessionId: "voyage" },
      () => true,
      {
        confirmed: () => googleVoiceConfirmed(store, "brain-ithaca", "gpt-live", ACCOUNT),
        marked: () => true,
      },
    );
  expect(
    JSON.stringify(await assemble()),
    "unconfirmed, the chat's Google text is withheld",
  ).not.toContain("bronze owl");
  const given = await post("confirm", {
    recipient: { kind: "voice", provider: "gpt-live" },
    account: ACCOUNT,
  });
  expect(given.status).toBe(200);
  const { confirmation } = (await given.json()) as { confirmation: { id: string } };
  expect(
    texts(await assemble()).some((t) => t.includes("bronze owl")),
    "VOICE_HISTORY_SEES_SETTINGS_CONFIRMATION",
  ).toBe(true);
  expect(await (await post("withdraw", { id: confirmation.id })).json()).toEqual({
    withdrawn: true,
  });
  expect(JSON.stringify(await assemble()), "VOICE_HISTORY_SEES_WITHDRAWAL").not.toContain(
    "bronze owl",
  );
});

test("a subagent's Gmail read, which names no Google call in the transcript, is withheld once the chat's marker says it holds Google data (#5547)", async () => {
  expect(firstGoogleMessage(subagentChat()), "the transcript names no Google call").toBe(-1);
  let held: boolean | undefined;
  const out = await readLiveHistory(
    source(subagentChat()),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    {
      confirmed: () => false,
      held: (found) => {
        held = found;
      },
      marked: () => true,
    } as Parameters<typeof readLiveHistory>[4],
  );
  expect(JSON.stringify(out), "VOICE_SUBAGENT_READ_WITHHELD").not.toContain("bronze owl");
  expect(held, "VOICE_MARKER_HELD").toBe(true);
  expect(texts(out), "the owner's own words and speech stay").toEqual(
    expect.arrayContaining([
      "Plan Telemachus's crossing.",
      "What did Penelope write?",
      "Summarise it for the crew.",
      "Tell me about the mast.",
    ]),
  );
  expect(out!.coverage, "VOICE_MARKED_SAYS_INCOMPLETE").toMatchObject({
    state: "partial",
    reasons: expect.arrayContaining(["source_unavailable"]),
  });
  // A marker that cannot be read counts as holding Google data.
  const unreadable = await readLiveHistory(
    source(subagentChat()),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    {
      confirmed: () => false,
      marked: () => {
        throw new Error("the marker table is locked");
      },
    } as Parameters<typeof readLiveHistory>[4],
  );
  expect(JSON.stringify(unreadable), "VOICE_UNREADABLE_MARKER_WITHHOLDS").not.toContain(
    "bronze owl",
  );
  // Confirmed for every account the marker names, the chat is sent as before.
  const confirmed = await readLiveHistory(
    source(subagentChat()),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    { confirmed: () => true, marked: () => true } as Parameters<typeof readLiveHistory>[4],
  );
  expect(JSON.stringify(confirmed), "VOICE_MARKED_CONFIRMED_GETS_HISTORY").toContain("bronze owl");
});

test("a chat with no Google result is unchanged", async () => {
  const native = chat("brain_add");
  let held: boolean | undefined;
  const out = await readLiveHistory(
    source(native),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    {
      confirmed: () => false,
      held: (found) => {
        held = found;
      },
    },
  );
  expect(held).toBe(false);
  expect(
    texts(out)
      .filter((t) => t.includes("bronze owl"))
      .sort(),
    "VOICE_NO_GOOGLE_UNCHANGED",
  ).toEqual([`Earlier I said: ${MAIL}`, `She wrote: ${MAIL}`, `Task result: ${MAIL}`]);
  expect(out!.coverage.reasons).not.toContain("source_unavailable");
});

// ---------------------------------------------------------------- both adapters

type Engine = "gemini" | "gpt";
const Native = WebSocket as unknown as new (
  url: string,
  options?: Bun.WebSocketOptions,
) => WebSocket;
function loopback(engine: Engine) {
  const sockets: any[][] = [];
  const server = Bun.serve<{ frames: any[] }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, s) {
      const frames: any[] = [];
      sockets.push(frames);
      if (s.upgrade(req, { data: { frames } })) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        ws.data.frames.push(m);
        if (engine === "gemini" && m.setup) ws.send(JSON.stringify({ setupComplete: {} }));
        if (engine === "gpt" && m.type === "session.start")
          ws.send(
            JSON.stringify({
              type: "session.started",
              event_id: "s",
              session: {
                id: "live-ithaca",
                model: "gpt-live-1",
                store: false,
                delegation: { type: "client" },
              },
            }),
          );
        if (m.type === "session.close")
          ws.send(JSON.stringify({ type: "session.closed", reason: "close_requested" }));
      },
    },
  });
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: class extends Native {
      static OPEN = 1;
      constructor(_: string, options?: Bun.WebSocketOptions) {
        super(`ws://127.0.0.1:${server.port}`, options);
      }
    },
  });
  cleanups.push(() => server.stop(true));
  const provider: LiveConversationProvider =
    engine === "gemini"
      ? createGeminiConversationProvider("keyless-odyssey-placeholder")
      : createGptLiveConversationProvider("keyless-odyssey-placeholder");
  return { provider, sockets };
}
const isInput = (engine: Engine, m: any) =>
  engine === "gemini" ? !!m.realtimeInput : m.type === "session.input_audio.append";
const rate = (engine: Engine) => (engine === "gemini" ? 16000 : 24000);

for (const engine of ["gpt", "gemini"] as const) {
  const id = engine === "gpt" ? "gpt-live" : "gemini-live";
  test(`${id}: a session started in a chat whose marker holds a subagent's Gmail read carries none of its text (#5547)`, async () => {
    const { provider, sockets } = loopback(engine);
    const history = await readLiveHistory(
      source(subagentChat()),
      "odysseus",
      { sessionId: "voyage" },
      () => true,
      { confirmed: () => false, marked: () => true } as Parameters<typeof readLiveHistory>[4],
    );
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    const session: LiveConversationSession = await provider.open(
      { conversationId: "ithaca-voice", epoch: 1 },
      { signal: abort.signal, history, resync: { work: [], results: [] } },
    );
    void (async () => {
      for await (const _ of session.events) {
        /* drain */
      }
    })();
    session.appendAudio({
      utteranceId: "u1",
      sequence: 0,
      rate: rate(engine),
      pcm: new Uint8Array([0, 0]),
    });
    await until(() => (sockets[0] ?? []).some((m) => isInput(engine, m)));
    const sent = JSON.stringify(sockets[0]);
    expect(sent, `VOICE_SUBAGENT_WITHHELD ${id}`).not.toContain("bronze owl");
    expect(sent, "the owner's own question still reaches the provider").toContain(
      "What did Penelope write?",
    );
    await session.close();
  });
}

for (const engine of ["gpt", "gemini"] as const)
  for (const confirmed of [false, true]) {
    const id = engine === "gpt" ? "gpt-live" : "gemini-live";
    test(`${id}: a session started in a chat with Google results ${confirmed ? "carries them once confirmed" : "carries none of their text"}`, async () => {
      const { provider, sockets } = loopback(engine);
      expect(provider.id).toBe(id);
      // The conversation host asks for exactly this provider's confirmation (`googleVoiceConfirmed`).
      const asked: string[] = [];
      const history = await readLiveHistory(
        source(chat("brain_google_gmail_read")),
        "odysseus",
        { sessionId: "voyage" },
        () => true,
        {
          confirmed: () => {
            asked.push(provider.id);
            return confirmed;
          },
        },
      );
      const abort = new AbortController();
      cleanups.push(() => abort.abort());
      const session: LiveConversationSession = await provider.open(
        { conversationId: "ithaca-voice", epoch: 1 },
        {
          signal: abort.signal,
          history,
          resync: {
            work: [],
            results: confirmed
              ? [
                  {
                    conversationId: "ithaca-voice",
                    epoch: 1,
                    requestId: "r2",
                    turnId: "t2",
                    facts: `Task result: ${MAIL}`,
                  },
                ]
              : [],
          },
        },
      );
      void (async () => {
        for await (const _ of session.events) {
          /* drain */
        }
      })();
      session.appendAudio({
        utteranceId: "u1",
        sequence: 0,
        rate: rate(engine),
        pcm: new Uint8Array([0, 0]),
      });
      await until(() => (sockets[0] ?? []).some((m) => isInput(engine, m)));
      const sent = JSON.stringify(sockets[0]);
      expect(asked, "VOICE_CHECKS_ITS_OWN_PROVIDER").toEqual([id]);
      if (confirmed) expect(sent, `VOICE_CONFIRMED_CARRIES ${id}`).toContain("bronze owl");
      else expect(sent, `VOICE_WITHHELD ${id}`).not.toContain("bronze owl");
      expect(sent, "the owner's own question still reaches the provider").toContain(
        "What did Penelope write?",
      );
      await session.close();
    });
  }

// ------------------------------------------------------- the conversation host

/**
 * The conversation host with a fake provider under a real provider id, and a backend whose turns the test drives.
 * With `marks`, the chat's marker (#5547): the accounts each chat holds Google data from, as the host boundary wrote them;
 * `confirmed` then answers per account (undefined: the policy's).
 */
function hosted(
  providerId: "gpt-live" | "gemini-live",
  confirmed: { value: boolean },
  google?: {
    marks: Map<string, string[]>;
    confirmedFor?: (account: string | undefined) => boolean;
    /** Runs when the chat's runtime history is read, and when the host next looks up a session's backend (orientation reads it after the history). */
    onHistory?: () => void;
    onBackendLookup?: () => void;
  },
) {
  const db = createUiDb(":memory:");
  const live = fakeLiveProvider({ contextualTasks: "supported" });
  const provider = { ...live.provider, id: providerId };
  const turns: {
    req: StartTurnRequest;
    sessionId: string;
    answer: (text: string, google?: boolean) => void;
  }[] = [];
  let native: SessionHistoryMessage[] = [];
  const backend = makeFakeBackend({
    id: "fake",
    getHistory: async () => {
      google?.onHistory?.();
      return native;
    },
    startTurn: async (req) => {
      const sessionId = req.sessionId ?? "voyage";
      req.bridge.emit({ type: "session_info", sessionId, isNew: req.sessionId === undefined });
      const [text, google] = await new Promise<[string, boolean]>((resolve) =>
        turns.push({ req, sessionId, answer: (t, g = false) => resolve([t, g]) }),
      );
      if (google)
        req.bridge.emit({
          type: "tool_use_start",
          sessionId,
          toolUseId: "toolu_loom",
          toolName: "mcp__brain-ui__brain_google_gmail_search",
        } as never);
      req.bridge.emit({ type: "text_delta", text });
      req.bridge.emit({
        type: "result",
        sessionId,
        outcome: "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const asked: string[] = [];
  const registry = createStaticBackendRegistry([backend], backend.id);
  const lookup = registry.getBackendForSession.bind(registry);
  registry.getBackendForSession = async (id) => {
    google?.onBackendLookup?.();
    return lookup(id);
  };
  const host = new Host({
    registry,
    catalog: createSessionCatalog(() => db),
    conversationProvider: provider,
    googleVoiceConfirmed: (id: string, account?: string) => {
      asked.push(id);
      return google?.confirmedFor ? google.confirmedFor(account) : confirmed.value;
    },
    ...(google
      ? {
          googleHistory: {
            accounts: (sessionId: string) => google.marks.get(sessionId) ?? [],
            admit: async () => null,
          },
        }
      : {}),
  } as ConstructorParameters<typeof Host>[0]);
  cleanups.push(async () => {
    for (const turn of turns) turn.answer("");
    await host.close();
    db.close();
  });
  async function connect() {
    const handlers = createWsHandlers(host, testPrincipal());
    const sent: string[] = [];
    const ws = { send: (data: string) => sent.push(data) } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    const frames = (type: string): any[] =>
      sent.map((s) => JSON.parse(s)).filter((f) => f.type === type);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage(
        {
          data: JSON.stringify(
            frame.type === "conversation_start" && !("disclosed" in frame)
              ? { ...frame, disclosed: host.conversations?.profile(frame.contextualTasks === true) }
              : frame,
          ),
        } as MessageEvent,
        ws,
      );
    let sequence = 0;
    return {
      async open(extra: Record<string, unknown> = {}) {
        sequence = 0;
        const before = frames("conversation_opened").length;
        send({ type: "conversation_start", ...extra });
        await until(() => frames("conversation_opened").length > before);
        const opened = frames("conversation_opened").at(-1);
        return {
          id: opened.conversationId as string,
          epoch: opened.epoch as number,
          session: live.sessions.at(-1)! as FakeLiveSession,
        };
      },
      /** A typed turn in the chat, beside the voice conversation. */
      type(sessionId: string, text: string) {
        send({ type: "chat_message", text, sessionId, requestId: `typed-${crypto.randomUUID()}` });
      },
      async speak(
        c: { id: string; epoch: number; session: FakeLiveSession },
        utteranceId: string,
        text: string,
      ) {
        send({
          type: "conversation_audio",
          conversationId: c.id,
          epoch: c.epoch,
          utteranceId,
          sequence: sequence++,
          rate: 16_000,
          pcm: SILENCE,
        });
        await until(() => c.session.audio.some((chunk) => chunk.utteranceId === utteranceId));
        const seen = frames("conversation_event").length;
        c.session.emit({
          kind: "input_fragment",
          utteranceId,
          sequence: 0,
          text,
          finalization: "unknown",
          certainty: "unknown",
          origin: "user",
        });
        await until(() => frames("conversation_event").length > seen);
        send({
          type: "conversation_commit",
          conversationId: c.id,
          epoch: c.epoch,
          utteranceId,
          requestId: `r-${utteranceId}`,
          text,
        });
      },
    };
  }
  return {
    host,
    turns,
    connect,
    asked,
    setNative: (messages: SessionHistoryMessage[]) => {
      native = messages;
    },
  };
}

for (const providerId of ["gpt-live", "gemini-live"] as const) {
  test(`${providerId}: a task that reads Gmail returns a notice, not its result, until the provider is confirmed`, async () => {
    const confirmed = { value: false };
    const h = hosted(providerId, confirmed);
    const client = await h.connect();
    const c = await client.open();
    await client.speak(c, "u1", "What did Penelope write?");
    await until(() => h.turns.length === 1);
    h.turns[0]!.answer(`She wrote: ${MAIL}`, true);
    await until(() => c.session.returned.length === 1);
    expect(c.session.returned[0]!.result, "VOICE_TASK_RESULT_WITHHELD").toEqual({
      outcome: "completed",
      facts: GOOGLE_RESULT_WITHHELD,
      delivery: "when-idle",
    });
    expect(h.asked, "VOICE_ASKS_ITS_PROVIDER").toContain(providerId);
    // A new epoch in the same chat: its history and its resync carry none of it either.
    h.setNative(chat("mcp__brain-ui__brain_google_gmail_search"));
    const next = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(next.session.options.history),
      "VOICE_EPOCH_HISTORY_WITHHELD",
    ).not.toContain("bronze owl");
    expect(next.session.options.resync.results ?? [], "VOICE_EPOCH_RESYNC_WITHHELD").toEqual([]);
    // Confirmed, the next task's result and the next epoch carry it.
    confirmed.value = true;
    await client.speak(next, "u2", "Read it again.");
    await until(() => h.turns.length === 2);
    h.turns[1]!.answer(`Again: ${MAIL}`, true);
    await until(() => next.session.returned.length === 1);
    expect(next.session.returned[0]!.result.facts, "VOICE_CONFIRMED_TASK_RESULT").toBe(
      `Again: ${MAIL}`,
    );
    const third = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(third.session.options.history),
      "VOICE_CONFIRMED_EPOCH_HISTORY",
    ).toContain("bronze owl");
  });
}

for (const providerId of ["gpt-live", "gemini-live"] as const) {
  test(`${providerId}: a typed turn that reads mail while the voice session is open withholds the next task's result and the next epoch's history (#5547)`, async () => {
    const marks = new Map<string, string[]>();
    const h = hosted(providerId, { value: false }, { marks });
    const client = await h.connect();
    const c = await client.open();
    // A voice task with no Google read: its result reaches the provider as before, and binds the conversation to the chat.
    await client.speak(c, "u1", "Plan the crossing.");
    await until(() => h.turns.length === 1);
    h.turns[0]!.answer("The crossing leaves at dawn.");
    await until(() => c.session.returned.length === 1);
    expect(c.session.returned[0]!.result.facts, "VOICE_PLAIN_TASK_RESULT").toBe(
      "The crossing leaves at dawn.",
    );
    // A typed turn in the same chat reads mail; the host boundary marks the chat. No conversation task sees that call.
    client.type(h.turns[0]!.sessionId, "What did Penelope write?");
    await until(() => h.turns.length === 2);
    marks.set(h.turns[0]!.sessionId, [ACCOUNT]);
    h.turns[1]!.answer(`She wrote: ${MAIL}`);
    // The next voice task quotes it without a Google call of its own.
    await client.speak(c, "u2", "Summarise it for the crew.");
    await until(() => h.turns.length === 3);
    h.turns[2]!.answer(`For the crew: ${MAIL}`);
    await until(() => c.session.returned.length === 2);
    expect(
      c.session.returned[1]!.result.facts,
      `VOICE_TYPED_TURN_RESULT_WITHHELD ${providerId}`,
    ).toBe(GOOGLE_RESULT_WITHHELD);
    // The next epoch reads the marker as its history is assembled: a subagent-style transcript names no Google call.
    h.setNative(subagentChat());
    const next = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(next.session.options.history),
      `VOICE_MARKED_EPOCH_HISTORY_WITHHELD ${providerId}`,
    ).not.toContain("bronze owl");
    expect(
      (next.session.options.resync.results ?? []).map((r) => r.facts).join(" "),
      `VOICE_MARKED_EPOCH_RESYNC_WITHHELD ${providerId}`,
    ).not.toContain("bronze owl");
  });

  test(`${providerId}: a confirmation for another account does not cover the account the chat's results came from (#5547)`, async () => {
    // The policy's account (and the one asked when no account is named) is Telemachus's, which the owner confirmed;
    // the chat's results came from Odysseus's.
    const marks = new Map<string, string[]>(),
      accounts = new Set([OTHER_ACCOUNT]);
    const h = hosted(
      providerId,
      { value: false },
      { marks, confirmedFor: (account) => accounts.has(account ?? OTHER_ACCOUNT) },
    );
    const client = await h.connect();
    const c = await client.open();
    await client.speak(c, "u1", "What did Penelope write?");
    await until(() => h.turns.length === 1);
    marks.set(h.turns[0]!.sessionId, [ACCOUNT]);
    h.turns[0]!.answer(`She wrote: ${MAIL}`, true);
    await until(() => c.session.returned.length === 1);
    expect(
      c.session.returned[0]!.result.facts,
      `VOICE_OTHER_ACCOUNT_DOES_NOT_COVER ${providerId}`,
    ).toBe(GOOGLE_RESULT_WITHHELD);
    // Once that account is confirmed too, the next result is sent; every account the marker names needs its own.
    accounts.add(ACCOUNT);
    await client.speak(c, "u2", "Read it again.");
    await until(() => h.turns.length === 2);
    h.turns[1]!.answer(`Again: ${MAIL}`, true);
    await until(() => c.session.returned.length === 2);
    expect(c.session.returned[1]!.result.facts, "VOICE_CONFIRMED_ACCOUNT_SENT").toBe(
      `Again: ${MAIL}`,
    );
  });
}

/** A chat that is a handoff's destination: its first message is the reviewed summary, which quotes the source's mail. */
function handoffChat(): SessionHistoryMessage[] {
  return [
    msg("user", `Handoff summary: Penelope's mail says ${MAIL}`, {
      turnId: "t0",
      source: "handoff",
    }),
    msg("assistant", "I have the summary of the earlier chat.", { turnId: "t0" }),
    msg("user", "Plan the crossing.", { turnId: "t1" }),
  ];
}
/** A host whose chat holds `native` and nothing else: no journal records, no stored voice conversation. */
function plainSource(native: SessionHistoryMessage[]) {
  return {
    historySettled: async () => {},
    catalog: {
      dialogueRead: async () => ({ ...page, records: [] }),
      dialogueOwnerForId: () => ({ id: "ithaca", generation: 1 }),
      getStoredBackendId: () => "fake",
      loadConversation: async () => undefined,
    },
    registry: { getBackendForSession: async () => ({ getHistory: async () => native }) },
    prepareHistory: (_id: string, m: SessionHistoryMessage[]) => m,
  } as unknown as WsHost;
}

test("a handoff's summary is inherited text: an unconfirmed voice provider gets none of it, and the transcript keeps it (#5547 review F1)", async () => {
  const native = handoffChat();
  const out = await readLiveHistory(
    plainSource(native),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    { confirmed: () => false, marked: () => true } as Parameters<typeof readLiveHistory>[4],
  );
  expect(JSON.stringify(out), "VOICE_HANDOFF_SUMMARY_WITHHELD").not.toContain("bronze owl");
  expect(texts(out), "the owner's own later words stay").toContain("Plan the crossing.");
  expect(native[0]!.content, "VOICE_HANDOFF_TRANSCRIPT_UNCHANGED").toContain("bronze owl");
  const confirmed = await readLiveHistory(
    plainSource(handoffChat()),
    "odysseus",
    { sessionId: "voyage" },
    () => true,
    { confirmed: () => true, marked: () => true } as Parameters<typeof readLiveHistory>[4],
  );
  expect(JSON.stringify(confirmed), "VOICE_HANDOFF_CONFIRMED_GETS_SUMMARY").toContain("bronze owl");
});

for (const providerId of ["gpt-live", "gemini-live"] as const) {
  test(`${providerId}: a confirmation withdrawn after the history is read but before the provider opens withholds that history (#5547 review F5)`, async () => {
    const marks = new Map<string, string[]>(),
      accounts = new Set([ACCOUNT]);
    let historyRead = false,
      withdrawAfterHistory = false;
    const h = hosted(
      providerId,
      { value: false },
      {
        marks,
        confirmedFor: (account) => accounts.has(account ?? ACCOUNT),
        onHistory: () => {
          historyRead = true;
        },
        // The open's next await after the history: orientation looks the chat's backend up. The owner withdraws here.
        onBackendLookup: () => {
          if (withdrawAfterHistory && historyRead) {
            accounts.delete(ACCOUNT);
            withdrawAfterHistory = false;
          }
        },
      },
    );
    const client = await h.connect();
    const c = await client.open();
    await client.speak(c, "u1", "Plan the crossing.");
    await until(() => h.turns.length === 1);
    h.turns[0]!.answer("The crossing leaves at dawn.");
    await until(() => c.session.returned.length === 1);
    marks.set(h.turns[0]!.sessionId, [ACCOUNT]);
    h.setNative(subagentChat());
    // Confirmed throughout, the next epoch carries the chat's Google text: the control.
    const confirmed = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(confirmed.session.options.history),
      "VOICE_CONFIRMED_OPEN_CARRIES",
    ).toContain("bronze owl");
    // Withdrawn between the history read and the open.
    historyRead = false;
    withdrawAfterHistory = true;
    const next = await client.open({ conversationId: c.id });
    expect(accounts.has(ACCOUNT), "the withdrawal landed during the open").toBe(false);
    expect(
      JSON.stringify(next.session.options.history),
      `VOICE_WITHDRAWN_BEFORE_OPEN_WITHHELD ${providerId}`,
    ).not.toContain("bronze owl");
  });
}

// #5612 part A2's review F2: a handoff destination whose link (and with it the source's Google marks) no write has
// recorded holds what its summary may quote with no mark of its own, and its model's replies may repeat it. Opening the
// live provider applies the same rule as a slot turn: it retries the write first, and while none records it the chat
// counts as holding Google data from an unknown account, so an unconfirmed provider gets none of that text.
for (const providerId of ["gpt-live", "gemini-live"] as const)
  test(`${providerId}: a handoff destination whose link no write recorded opens with its inherited text withheld (#5612 A2 review F2)`, async () => {
    const h = hosted(providerId, { value: false }, { marks: new Map() });
    const client = await h.connect();
    const c = await client.open();
    await client.speak(c, "u1", "Plan the crossing.");
    await until(() => h.turns.length === 1);
    h.turns[0]!.answer("The crossing leaves at dawn.");
    await until(() => c.session.returned.length === 1);
    const sessionId = h.turns[0]!.sessionId;
    // The summary itself is never sent to voice (an unsourced user message); the model's first reply quotes it.
    h.setNative([
      msg("user", `Handoff summary: Penelope's mail says ${MAIL}`, {
        turnId: "t0",
        source: "handoff",
      }),
      msg("assistant", `From the summary: ${MAIL}`, { turnId: "t0" }),
      msg("user", "Plan the crossing.", { turnId: "t1" }),
    ]);
    // Control: a destination whose link is recorded and whose source held nothing carries that reply.
    const linked = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(linked.session.options.history),
      "VOICE_LINKED_DESTINATION_CARRIES_REPLY",
    ).toContain("bronze owl");
    let writes = 0;
    h.host.catalog.recordHandoff = async () => {
      writes++;
      return false;
    };
    h.host.coordinator.holdHandoffLink(sessionId, {
      handoffId: "h-voice-0001",
      sourceSessionId: "ithaca-source",
      sourceTurns: null,
      inherited: { marks: [{ account: ACCOUNT, markedAt: 0 }], prints: [] },
      recorded: Promise.resolve(false),
    } as never);
    const held = await client.open({ conversationId: c.id });
    expect(
      JSON.stringify(held.session.options.history),
      `VOICE_UNLINKED_DESTINATION_WITHHELD ${providerId}`,
    ).not.toContain("bronze owl");
    expect(writes, "VOICE_OPEN_RETRIES_THE_LINK").toBe(1);
  });
