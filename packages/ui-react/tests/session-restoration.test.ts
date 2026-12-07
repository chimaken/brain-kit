/**
 * Restoring the selected session after a reload (#1328), on the real root,
 * stores and connection over a scripted socket. A reload keeps the selected
 * session's id and none of its transcript; until the host's history for it
 * arrives, nothing may be sent into it, the request for that history is
 * retried rather than fired once, and a request nobody answers ends in a
 * visible failure. The mounted page is proven in Chromium by
 * `browser/session-restoration.offline.tsx`.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { RESTORE_DEADLINE_MS } from "../src/connection.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { conversationProfileSchema, serverHelloSchema } from "@schlessera/brain-ui-sdk/schemas";
import { restorationOf } from "../src/stores/chat-state.js";

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string) {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open");
    this.sent.push(raw);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  frames(type: string) {
    return this.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown> & { type: string })
      .filter((f) => f.type === type);
  }
}

const realSocket = globalThis.WebSocket;
const roots: BrainUiRoot[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
  globalThis.WebSocket = realSocket;
  Socket.instances = [];
  vi.useRealTimers();
});

const OGYGIA = "ogygia-raft";
const HISTORY = [
  { role: "user" as const, content: "Is the raft lashed for the crossing?", toolCalls: [] },
  { role: "assistant" as const, content: "Calypso checked every knot at dawn.", toolCalls: [] },
];

const VOICE_PROFILE = conversationProfileSchema.parse({
  providerId: "gpt-live",
  capabilities: {
    nonblockingWork: "supported",
    manualEndpoint: "supported",
    finalTranscript: "unproven",
    remoteOutputCancelAck: "unproven",
    exactPermissionSpeech: "unproven",
    echoIsolatedInput: "unproven",
    outputWordAlignment: "unproven",
  },
  disclosure: {
    voiceService: "Odysseus voice fixture",
    destinations: ["Audio and transcripts: fictional fixture. Retention: unknown."],
  },
});
const VOICE_HELLO = serverHelloSchema.parse({
  type: "server_hello",
  protocolRev: 5,
  capabilities: { liveConversation: true, conversationPause: true },
  conversationProfile: VOICE_PROFILE,
});

/** Explicit Start is independent of entry and of pending-opening settlement. */
function enterAndStartVoice(root: BrainUiRoot, socket: Socket): void {
  const before = socket.frames("conversation_start").length;
  root.connection.conversation.enter();
  expect(socket.frames("conversation_start"), "ENTER_ALONE_NEVER_OPENS_VOICE").toHaveLength(before);
  root.connection.conversation.start();
}

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  } as Storage;
}

/**
 * A page reloaded while OGYGIA was selected: a first root selects it and is
 * gone; a second root over the same storage starts with only its id.
 */
function reloaded(): BrainUiRoot {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const storage = memoryStorage();
  const before = createBrainUiRoot({
    storage,
    storagePrefix: "odysseus",
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  before.stores.chat.getState().setActiveSession(OGYGIA);
  before.dispose();
  const root = createBrainUiRoot({
    storage,
    storagePrefix: "odysseus",
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  return root;
}

function connect(root: BrainUiRoot): Socket {
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  return socket;
}

/** What the composer sends for a typed message into the session in view. */
function typedMessage(root: BrainUiRoot, text: string): boolean {
  const sessionId = root.stores.chat.getState().activeSessionId;
  return root.connection.send({
    type: "chat_message",
    text,
    ...(sessionId ? { sessionId } : {}),
    source: "typed",
  });
}

describe("a reload that kept the selected session's id", () => {
  test("the restored id has no confirmed history, and nothing is sent into it until its history arrives", () => {
    const root = reloaded();
    expect(root.stores.chat.getState().activeSessionId, "the reload kept the selected id").toBe(
      OGYGIA,
    );
    const socket = connect(root);
    // The host greets every connection with an unscoped idle.
    socket.deliver({ type: "status", status: "idle" });
    expect(
      typedMessage(root, "Sail tonight?"),
      "a message into the unseen session is refused",
    ).toBe(false);
    expect(socket.frames("chat_message")).toEqual([]);
    expect(restorationOf(root.stores.chat.getState())).toEqual({
      sessionId: OGYGIA,
      phase: "restoring",
    });
    expect(
      socket.frames("session_resume"),
      "one request for the selected session's history, not one per greeting",
    ).toEqual([{ type: "session_resume", sessionId: OGYGIA }]);

    socket.deliver({ type: "session_info", sessionId: OGYGIA, isNew: false });
    socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    socket.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    expect(restorationOf(root.stores.chat.getState())).toBeNull();
    expect(root.stores.chat.getState().buffers[OGYGIA]!.messages.map((m) => m.content)).toEqual(
      HISTORY.map((m) => m.content),
    );
    expect(socket.frames("chat_message"), "recovery sends nothing by itself").toEqual([]);
    expect(typedMessage(root, "Sail tonight?")).toBe(true);
    expect(socket.frames("chat_message")).toEqual([
      { type: "chat_message", text: "Sail tonight?", sessionId: OGYGIA, source: "typed" },
    ]);
  });

  test("an empty buffer is not history; a matching empty history is", () => {
    const root = reloaded();
    const socket = connect(root);
    root.stores.chat.getState().setActiveSession(OGYGIA);
    expect(
      root.stores.chat.getState().buffers[OGYGIA],
      "selecting opened an empty buffer",
    ).toBeDefined();
    expect(typedMessage(root, "Start the log."), "an empty initial buffer takes no message").toBe(
      false,
    );
    expect(
      restorationOf(root.stores.chat.getState())?.phase,
      "an empty initial buffer is not confirmed",
    ).toBe("restoring");
    socket.deliver({ type: "session_history", sessionId: "aeaea-circe", messages: HISTORY });
    expect(
      restorationOf(root.stores.chat.getState())?.phase,
      "another session's history confirms nothing here",
    ).toBe("restoring");
    socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: [] });
    expect(
      restorationOf(root.stores.chat.getState()),
      "a matching empty history is confirmed",
    ).toBeNull();
    expect(typedMessage(root, "Start the log.")).toBe(true);
  });

  test("a request the socket never sent is asked on the next connection", () => {
    const root = reloaded();
    root.connection.connect();
    const first = Socket.instances.at(-1)!;
    // The socket fails before it opens: no request could leave.
    first.drop();
    expect(first.sent).toEqual([]);
    root.connection.reconnectNow();
    const next = Socket.instances.at(-1)!;
    expect(next).not.toBe(first);
    next.open();
    expect(next.frames("session_resume")).toEqual([{ type: "session_resume", sessionId: OGYGIA }]);
  });

  test("a request the host never answered is asked again on the next connection, and on the session's next idle", () => {
    const root = reloaded();
    const socket = connect(root);
    expect(socket.frames("session_resume")).toHaveLength(1);
    socket.drop();
    root.connection.reconnectNow();
    const next = Socket.instances.at(-1)!;
    next.open();
    expect(next.frames("session_resume"), "the swallowed request is asked again").toEqual([
      { type: "session_resume", sessionId: OGYGIA },
    ]);
    // A status for the session with no history before it: the reply was lost.
    next.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    expect(next.frames("session_resume"), "the session's idle asks once more").toHaveLength(2);
    next.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    expect(next.frames("session_resume"), "once per attempt, never a loop").toHaveLength(2);
    next.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    expect(restorationOf(root.stores.chat.getState())).toBeNull();
  });

  test("an unanswered request fails visibly at the deadline; Retry asks again, read-only", () => {
    vi.useFakeTimers();
    const root = reloaded();
    const socket = connect(root);
    // The host's greeting: an open socket that says nothing is abandoned.
    socket.deliver({ type: "status", status: "idle" });
    vi.advanceTimersByTime(RESTORE_DEADLINE_MS - 1);
    expect(typedMessage(root, "Sail tonight?"), "nothing is sent while restoring").toBe(false);
    expect(restorationOf(root.stores.chat.getState())?.phase).toBe("restoring");
    vi.advanceTimersByTime(1);
    expect(
      restorationOf(root.stores.chat.getState()),
      "the bound ends in a visible failure",
    ).toEqual({ sessionId: OGYGIA, phase: "failed", failure: { reason: "timeout" } });
    expect(root.stores.chat.getState().activeSessionId, "the selection is kept").toBe(OGYGIA);
    expect(typedMessage(root, "Sail tonight?")).toBe(false);
    expect(socket.frames("session_resume"), "a failure does not ask again by itself").toHaveLength(
      1,
    );

    // Retry, as Chat's button does it.
    root.stores.chat.getState().clearRestoreFailure(OGYGIA);
    expect(restorationOf(root.stores.chat.getState())?.phase).toBe("restoring");
    expect(socket.frames("session_resume")).toHaveLength(2);
    expect(
      socket.sent
        .map((raw) => JSON.parse(raw).type)
        .filter((type) => type !== "session_resume" && type !== "client_hello" && type !== "ping"),
      "Retry sends nothing else",
    ).toEqual([]);
    socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    expect(restorationOf(root.stores.chat.getState())).toBeNull();
  });

  test("the bound runs from a request that left: offline, the session stays restoring", () => {
    vi.useFakeTimers();
    const root = reloaded();
    root.connection.connect();
    // The reader opens another session while the host is out of reach.
    root.stores.chat.getState().setActiveSession("aeaea-circe");
    vi.advanceTimersByTime(RESTORE_DEADLINE_MS * 2);
    expect(restorationOf(root.stores.chat.getState()), "no request ever left").toEqual({
      sessionId: "aeaea-circe",
      phase: "restoring",
    });
  });

  test("every other dispatch into the unseen session is refused too", () => {
    const root = reloaded();
    const socket = connect(root);
    expect(
      root.connection.send({
        type: "local_exchange",
        sessionId: OGYGIA,
        exchange: { id: "stats-1", command: "stats", prompt: "/stats", answer: "{}", context: "" },
      }),
    ).toBe(false);
    expect(
      root.connection.send({
        type: "retry_turn",
        sessionId: OGYGIA,
        failedTurnId: "turn-0",
        requestId: "retry-1",
      }),
    ).toBe(false);
    expect(socket.frames("local_exchange")).toEqual([]);
    expect(socket.frames("retry_turn")).toEqual([]);
  });

  test("selecting a failed session again is a new attempt, not the old failure", () => {
    const root = reloaded();
    const socket = connect(root);
    socket.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    root.stores.chat.getState().setActiveSession("aeaea-circe");
    socket.deliver({ type: "session_history", sessionId: "aeaea-circe", messages: HISTORY });
    root.stores.chat.getState().setActiveSession(OGYGIA);
    expect(restorationOf(root.stores.chat.getState())?.phase).toBe("restoring");
    expect(
      socket.frames("session_resume").filter((f) => f.sessionId === OGYGIA),
      "and its history is asked for again",
    ).toHaveLength(2);
  });

  test("SESSION_LOAD_ERROR keeps the selection and fails visibly; Retry restores only that session's history", () => {
    const root = reloaded();
    const socket = connect(root);
    socket.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    expect(root.stores.chat.getState().activeSessionId).toBe(OGYGIA);
    expect(typedMessage(root, "Sail tonight?"), "a failed restoration takes no message").toBe(
      false,
    );
    expect(restorationOf(root.stores.chat.getState())).toEqual({
      sessionId: OGYGIA,
      phase: "failed",
      failure: {
        reason: "error",
        message: "Unable to load conversation history. Try again; your draft is kept.",
      },
    });
    expect(typedMessage(root, "Sail tonight?")).toBe(false);
    expect(socket.frames("session_resume"), "no automatic loop on the same socket").toHaveLength(1);
    root.stores.chat.getState().clearRestoreFailure(OGYGIA);
    expect(socket.frames("session_resume")).toEqual([
      { type: "session_resume", sessionId: OGYGIA },
      { type: "session_resume", sessionId: OGYGIA },
    ]);
    socket.deliver({ type: "session_history", sessionId: "aeaea-circe", messages: HISTORY });
    expect(restorationOf(root.stores.chat.getState())?.phase).toBe("restoring");
    socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    expect(restorationOf(root.stores.chat.getState())).toBeNull();
  });

  test("New chat leaves the unrestored session; late history for it cannot take the view or the new draft back", () => {
    const root = reloaded();
    const socket = connect(root);
    socket.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    root.stores.chat.getState().clearMessages();
    expect(root.stores.chat.getState().activeSessionId).toBeNull();
    expect(restorationOf(root.stores.chat.getState())).toBeNull();
    const drafts = root.stores.drafts.getState();
    const fresh = drafts.idFor(null);
    drafts.edit(fresh, null, { text: "A new voyage plan.", attachments: [] });

    expect(typedMessage(root, "A new voyage plan.")).toBe(true);
    const [sent] = socket.frames("chat_message");
    expect(sent!.text).toBe("A new voyage plan.");
    expect(sent, "a new chat's send names no session").not.toHaveProperty("sessionId");

    socket.deliver({ type: "session_info", sessionId: OGYGIA, isNew: false });
    socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    socket.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    expect(
      root.stores.chat.getState().activeSessionId,
      "late history does not reselect the abandoned session",
    ).toBeNull();
    expect(
      root.stores.drafts.getState().drafts[fresh]?.text,
      "nor overwrite the new chat's draft",
    ).toBe("A new voyage plan.");
  });

  test("a late resume announcement never adopts a new chat's transcript, even with the old buffer gone", () => {
    const root = reloaded();
    const socket = connect(root);
    socket.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    const chat = root.stores.chat.getState();
    chat.clearMessages();
    // The abandoned session's buffer was evicted meanwhile.
    root.stores.chat.setState((state) => {
      const buffers = { ...state.buffers };
      delete buffers[OGYGIA];
      return { buffers };
    });
    // The new chat's first message is on its way, as the composer leaves it.
    root.stores.chat.getState().addUserMessage(null, "A new voyage plan.", "typed");
    root.stores.chat.getState().startAssistantMessage(null);
    root.stores.chat.getState().startDraftTurn();
    socket.deliver({ type: "session_info", sessionId: OGYGIA, isNew: false });
    expect(
      root.stores.chat.getState().activeSessionId,
      "the old session is not selected again",
    ).toBeNull();
    expect(
      root.stores.chat.getState().draft?.messages.map((m) => m.content),
      "the new chat keeps its transcript",
    ).toEqual(["A new voyage plan.", ""]);
  });
});

const safeLoadDiagnostics = [
  "The host cannot verify this conversation. No work was started; your draft is kept.",
  "The host could not verify this conversation. No work was started; your draft is kept.",
  "The host could not load this conversation. No work was started; your draft is kept.",
];
for (const correlated of [false, true])
  for (const message of safeLoadDiagnostics) {
    test(`fixed admission diagnostic survives before publication, correlated=${correlated}, copy=${safeLoadDiagnostics.indexOf(message)}`, () => {
      const root = reloaded(),
        socket = connect(root);
      socket.deliver(VOICE_HELLO);
      enterAndStartVoice(root, socket);
      socket.deliver({
        type: "error",
        code: "SESSION_LOAD_ERROR",
        sessionId: OGYGIA,
        message,
        ...(correlated ? { requestId: socket.frames("conversation_start")[0]!.requestId } : {}),
      });
      expect(
        root.connection.conversation.state.getState().notice,
        "EXACT_SAFE_ADMISSION_COPY_REMAINS_MEANINGFUL",
      ).toBe(message);
      expect(
        root.stores.connection.getState().lastError?.message,
        "ORDINARY_ERROR_PUBLICATION_KEEPS_SAFE_COPY",
      ).toBe(message);
      expect(root.connection.conversation.state.getState().active).toBe(false);
    });
  }
for (const correlated of [false, true])
  test(`unknown history diagnostic never enters subscribed stores, correlated=${correlated}`, () => {
    const root = reloaded(),
      socket = connect(root);
    socket.deliver(VOICE_HELLO);
    enterAndStartVoice(root, socket);
    const snapshots: string[] = [];
    const observe = (value: unknown) => {
      snapshots.push(JSON.stringify(value));
    };
    const subscriptions = [
      root.connection.conversation.state.subscribe(observe),
      root.stores.connection.subscribe(observe),
      root.stores.chat.subscribe(observe),
    ];
    const marker = safeLoadDiagnostics[0] + " Odysseus private diagnostic";
    try {
      socket.deliver({
        type: "error",
        code: "SESSION_LOAD_ERROR",
        sessionId: OGYGIA,
        message: marker,
        ...(correlated ? { requestId: socket.frames("conversation_start")[0]!.requestId } : {}),
      });
      expect(snapshots.length, "REAL_PUBLICATION_WAS_OBSERVED").toBeGreaterThan(0);
      expect(
        snapshots.join("\n"),
        "EVEN_MATCHING_REQUEST_IDS_CANNOT_PUBLISH_RAW_DIAGNOSTICS",
      ).not.toContain("Odysseus private diagnostic");
      expect(root.connection.conversation.state.getState().notice).toBe(
        "Unable to load conversation history. Try again; your draft is kept.",
      );
      expect(root.connection.conversation.state.getState().active).toBe(false);
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
    }
  });

test("an unavailable live-opening lookup can be retried without marking known history missing", () => {
  const root = reloaded();
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  socket.deliver(VOICE_HELLO);
  socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
  enterAndStartVoice(root, socket);
  expect(socket.frames("conversation_start")).toHaveLength(1);
  socket.deliver({
    type: "error",
    code: "SESSION_LOAD_ERROR",
    sessionId: OGYGIA,
    requestId: "odysseus-foreign-opening",
    message: "Another opening failed.",
  });
  expect(
    root.connection.conversation.state.getState().active,
    "FOREIGN_OPENING_REJECTION_CANNOT_RETIRE_THIS_ENTRY",
  ).toBe(true);
  socket.deliver({
    type: "error",
    code: "SESSION_LOAD_ERROR",
    sessionId: OGYGIA,
    requestId: socket.frames("conversation_start")[0]!.requestId,
    message: "The host cannot verify this conversation.",
  });
  expect(
    root.connection.conversation.state.getState().active,
    "FAILED_LOOKUP_ENDS_ONLY_THE_PENDING_VOICE_ENTRY",
  ).toBe(false);
  expect(restorationOf(root.stores.chat.getState()), "KNOWN_HISTORY_IS_NOT_DECLARED_MISSING").toBe(
    null,
  );
  enterAndStartVoice(root, socket);
  expect(
    socket.frames("conversation_start"),
    "FAILED_OPENING_DOES_NOT_LEAVE_A_STALE_OPEN_REQUEST",
  ).toHaveLength(2);
});

test("missing-chat errors for another view or a scoped turn do not retire the selected voice entry", () => {
  const root = reloaded(),
    socket = connect(root);
  socket.deliver(VOICE_HELLO);
  socket.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
  enterAndStartVoice(root, socket);
  socket.deliver({
    type: "error",
    code: "SESSION_NOT_FOUND",
    sessionId: "ithaca-other",
    message: "That chat is missing.",
  });
  expect(
    root.connection.conversation.state.getState().active,
    "ANOTHER_CHAT_CANNOT_END_THIS_ENTRY",
  ).toBe(true);
  socket.deliver({
    type: "error",
    code: "SESSION_NOT_FOUND",
    sessionId: OGYGIA,
    requestId: "odysseus-work",
    turnId: "odysseus-turn",
    message: "A scoped work failure",
  });
  expect(
    root.connection.conversation.state.getState().active,
    "A_TURN_FAILURE_IS_NOT_MISSING_CHAT_PROOF",
  ).toBe(true);
  expect(restorationOf(root.stores.chat.getState())).toBe(null);
});

test("a rejection for the retired selected chat unblocks the explicitly entered replacement", async () => {
  const root = reloaded(),
    socket = connect(root);
  socket.deliver(VOICE_HELLO);
  enterAndStartVoice(root, socket);
  const oldRequest = socket.frames("conversation_start")[0]!.requestId;
  root.stores.chat.getState().setActiveSession(null);
  enterAndStartVoice(root, socket);
  expect(root.connection.conversation.state.getState().active).toBe(true);
  expect(root.connection.conversation.state.getState().sessionId).toBe(null);
  socket.deliver({
    type: "error",
    code: "SESSION_NOT_FOUND",
    sessionId: OGYGIA,
    requestId: oldRequest,
    message: "This chat is missing.",
  });
  await Promise.resolve();
  console.log(
    "RETIRED_REJECTION_EVIDENCE",
    JSON.stringify({
      starts: socket.frames("conversation_start"),
      active: root.connection.conversation.state.getState().active,
      sessionId: root.connection.conversation.state.getState().sessionId,
    }),
  );
  expect(
    socket.frames("conversation_start"),
    "RETIRED_REJECTION_MUST_RELEASE_NEW_ENTRY",
  ).toHaveLength(2);
});

for (const code of ["SESSION_NOT_FOUND", "SESSION_LOAD_ERROR", "CONVERSATION_STORAGE"]) {
  for (const next of ["same-chat", "new-chat", "multiple-entries", "left"] as const)
    test(`${code}: retired rejection settles only its own opening after ${next}`, async () => {
      const root = reloaded(),
        socket = connect(root);
      socket.deliver(VOICE_HELLO);
      enterAndStartVoice(root, socket);
      const oldRequest = socket.frames("conversation_start")[0]!.requestId;
      root.connection.conversation.leave();
      if (next !== "same-chat") root.stores.chat.getState().setActiveSession(null);
      if (next !== "left") enterAndStartVoice(root, socket);
      if (next === "multiple-entries") {
        root.connection.conversation.leave();
        enterAndStartVoice(root, socket);
      }
      const active = next !== "left";
      const selected = root.stores.chat.getState().activeSessionId;
      socket.deliver({
        type: "error",
        code,
        sessionId: OGYGIA,
        requestId: "odysseus-foreign-opening",
        message: "Foreign opening failed.",
      });
      await Promise.resolve();
      expect(
        socket.frames("conversation_start"),
        "FOREIGN_REJECTION_CANNOT_CONSUME_PENDING_OPENING",
      ).toHaveLength(1);
      socket.deliver({
        type: "error",
        code,
        sessionId: OGYGIA,
        requestId: oldRequest,
        message: "Retired opening failed.",
      });
      await Promise.resolve();
      expect(
        socket.frames("conversation_start"),
        "ONLY_EXPLICIT_ACTIVE_REPLACEMENT_MAY_OPEN",
      ).toHaveLength(active ? 2 : 1);
      expect(
        root.connection.conversation.state.getState().active,
        "OLD_REJECTION_CANNOT_RETIRE_CURRENT_ENTRY",
      ).toBe(active);
      expect(root.stores.chat.getState().activeSessionId).toBe(selected);
      expect(
        root.connection.conversation.state.getState().micOn,
        "SETTLEMENT_NEVER_GRANTS_CAPTURE",
      ).toBe(false);
      if (!active) enterAndStartVoice(root, socket);
      expect(socket.frames("conversation_start")).toHaveLength(2);
      const currentRequest = socket.frames("conversation_start")[1]!.requestId;
      // A duplicate old rejection cannot clear the newly issued opening token.
      const connection = root.connection.conversation.state.getState().connection;
      socket.deliver({
        type: "error",
        code,
        sessionId: OGYGIA,
        requestId: oldRequest,
        message: "Duplicate retired rejection.",
      });
      await Promise.resolve();
      expect(root.connection.conversation.state.getState().active).toBe(true);
      expect(
        root.connection.conversation.state.getState().connection,
        "DUPLICATE_RETIRED_REJECTION_CANNOT_PAUSE_CURRENT_OPENING",
      ).toBe(connection);
      if (selected) {
        socket.deliver({
          type: "error",
          code: "SESSION_LOAD_ERROR",
          sessionId: selected,
          requestId: currentRequest,
          message: "Current opening failed.",
        });
        expect(
          root.connection.conversation.state.getState().active,
          "CURRENT_REJECTION_STILL_SETTLES_CURRENT_ENTRY",
        ).toBe(false);
      } else {
        // An unbound start has no session lookup; use its genuine opening error
        // class without inventing an invalid null sessionId on the wire.
        socket.deliver({
          type: "error",
          code: "CONVERSATION_STORAGE",
          requestId: currentRequest,
          message: "Current opening failed.",
        });
        root.connection.conversation.leave();
      }
      enterAndStartVoice(root, socket);
      expect(
        socket.frames("conversation_start"),
        "CURRENT_REJECTION_REMAINS_EXPLICITLY_RETRYABLE",
      ).toHaveLength(3);
    });
}

test("retired rejection after authorization teardown cannot open a provider or capture", async () => {
  const root = reloaded(),
    socket = connect(root);
  socket.deliver(VOICE_HELLO);
  enterAndStartVoice(root, socket);
  const requestId = socket.frames("conversation_start")[0]!.requestId;
  await root.authLock.expire("Odysseus signed out", true);
  socket.deliver({
    type: "error",
    code: "SESSION_NOT_FOUND",
    sessionId: OGYGIA,
    requestId,
    message: "Retired opening failed.",
  });
  await Promise.resolve();
  expect(root.connection.conversation.state.getState().active).toBe(false);
  expect(root.connection.conversation.state.getState().micOn).toBe(false);
  expect(socket.frames("conversation_start")).toHaveLength(1);
});

test("a disclosed live entry waits for explicit Start and echoes the exact validated profile", () => {
  const root = reloaded(),
    socket = connect(root);
  socket.deliver(VOICE_HELLO);
  expect(root.connection.conversation.state.getState().available).toBe(true);
  root.connection.conversation.enter();
  expect(root.connection.conversation.state.getState().disclosureOpen).toBe(true);
  expect(socket.frames("conversation_start"), "DISCLOSURE_ENTRY_SENDS_NOTHING").toHaveLength(0);
  socket.deliver(VOICE_HELLO);
  expect(
    socket.frames("conversation_start"),
    "HELLO_RECOVERY_CANNOT_INFER_START_CONSENT",
  ).toHaveLength(0);
  root.connection.conversation.start();
  expect(socket.frames("conversation_start")).toHaveLength(1);
  expect(
    socket.frames("conversation_start")[0]!.disclosed,
    "START_ECHOES_ADVERTISED_PROFILE_WITHOUT_FIXTURE_REWRITING",
  ).toEqual(VOICE_PROFILE);
  expect(root.connection.conversation.state.getState().micOn).toBe(false);
});
test("a legacy hello without a disclosure profile keeps voice unavailable", () => {
  const root = reloaded(),
    socket = connect(root);
  socket.deliver(
    serverHelloSchema.parse({
      type: "server_hello",
      protocolRev: 5,
      capabilities: { liveConversation: true, conversationPause: true },
    }),
  );
  expect(root.connection.conversation.state.getState().available).toBe(false);
  root.connection.conversation.enter();
  root.connection.conversation.start();
  expect(root.connection.conversation.state.getState().active).toBe(false);
  expect(
    socket.frames("conversation_start"),
    "OLD_SERVER_CANNOT_RECEIVE_UNDISCLOSED_START",
  ).toHaveLength(0);
});
