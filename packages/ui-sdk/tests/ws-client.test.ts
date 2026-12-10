/**
 * `BrainUiClient` (F3 / W2), driven through an injected fake socket.
 *
 * The `socketFactory` option exists for exactly this: the whole client is
 * exercisable with no network, no browser and no React, which is the property
 * that made moving it out of `ui-react` worth doing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  BrainUiClient,
  PROTOCOL_REV,
  type ProtocolError,
  type ServerMessage,
  type WebSocketClose,
} from "../src/client/index.js";

// Observe native handles rather than replacing the clock: a silent fake socket
// still owns a real handshake deadline, and its retries can outlive this file.
let timeoutDescriptor: PropertyDescriptor;
const timers = new Set<ReturnType<typeof setTimeout>>();
const clients = new Set<BrainUiClient>();
beforeEach(() => {
  timers.clear();
  timeoutDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
  const timeout = globalThis.setTimeout;
  Object.defineProperty(globalThis, "setTimeout", {
    ...timeoutDescriptor,
    value: ((...args: Parameters<typeof setTimeout>) => {
      const handle = Reflect.apply(timeout, globalThis, args);
      timers.add(handle);
      return handle;
    }) as typeof setTimeout,
  });
});
afterEach(() => {
  const failures: unknown[] = [];
  try {
    for (const client of clients) {
      try {
        client.close();
      } catch (error) {
        failures.push(error);
      }
    }
    // Bun's native getter sees cancellation even through saved clear functions.
    // Unknown states remain pending, just as in the mount cleanup oracle.
    const pending = [...timers].filter(
      (handle) => (handle as unknown as { readonly _destroyed?: boolean })._destroyed !== true,
    );
    try {
      expect(pending.length, "WS_CLIENT_FIXTURE_RELEASES_NATIVE_TIMERS").toBe(0);
    } catch (error) {
      failures.push(error);
    }
  } finally {
    Object.defineProperty(globalThis, "setTimeout", timeoutDescriptor);
    timers.clear();
    clients.clear();
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const details = failures.map((error) =>
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    throw new AggregateError(
      failures,
      `WebSocket client fixture teardown failed:\n${details.join("\n")}`,
    );
  }
});

function ownedClient(options: ConstructorParameters<typeof BrainUiClient>[0]): BrainUiClient {
  const client = new BrainUiClient(options);
  clients.add(client);
  return client;
}

/** A WebSocket stand-in the test drives directly. */
class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((evt: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  /** Test helper: complete the handshake. */
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Test helper: deliver a frame. */
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  /** Test helper: deliver raw text that may not be JSON. */
  deliverRaw(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function setup(handlers: Parameters<typeof makeClient>[0] = {}) {
  return makeClient(handlers);
}

function makeClient(handlers: Record<string, unknown> = {}) {
  const sockets: FakeSocket[] = [];
  const statuses: string[] = [];
  const errors: ProtocolError[] = [];
  const closes: WebSocketClose[] = [];
  const client = ownedClient({
    url: "ws://test/ws",
    handlers: handlers as never,
    onStatusChange: (s) => statuses.push(s),
    onProtocolError: (e) => errors.push(e),
    onClose: (close) => closes.push(close),
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  client.connect();
  const socket = sockets[0];
  socket.open();
  // The client announces itself on open (rev 3). Assertions are about what the
  // test sent, so the handshake is filtered out rather than counted.
  const replies = () =>
    socket.sent.map((s) => JSON.parse(s)).filter((m) => m.type !== "client_hello");
  return { client, socket, sockets, statuses, errors, closes, replies };
}

describe("socket closes", () => {
  test("reports the close code and reason when an attempt never opened", () => {
    const sockets: FakeSocket[] = [];
    const closes: WebSocketClose[] = [];
    const client = ownedClient({
      url: "ws://test/ws",
      onClose: (close) => closes.push(close),
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    client.connect();
    sockets[0]!.close(1006, "upgrade refused");

    expect(closes).toEqual([{ code: 1006, reason: "upgrade refused", opened: false }]);
    client.close();
  });

  test("reports that an opened socket reached open before closing", () => {
    const { client, socket, closes } = setup({});

    socket.close(4008, "Connection limit reached");

    expect(closes).toEqual([{ code: 4008, reason: "Connection limit reached", opened: true }]);
    client.close();
  });
});

describe("dispatch", () => {
  test("a valid frame reaches its typed handler", () => {
    const seen: ServerMessage[] = [];
    const { socket } = setup({ text_delta: (f: ServerMessage) => seen.push(f) });

    socket.deliver({ type: "text_delta", text: "hello", sessionId: "s1" });

    expect(seen).toEqual([{ type: "text_delta", text: "hello", sessionId: "s1" }]);
  });

  test("onAny sees every frame, before the typed handler", () => {
    const order: string[] = [];
    const { socket } = setup({
      onAny: () => order.push("any"),
      status: () => order.push("typed"),
    });

    socket.deliver({ type: "status", status: "idle", sessionId: "s1" });

    expect(order).toEqual(["any", "typed"]);
  });

  test("an onAny-only consumer is never told its frames went unhandled", () => {
    // ui-react dispatches this way: one handler with a shared preamble that
    // resolves which session buffer the frame belongs to.
    const seen: string[] = [];
    const { socket, errors } = setup({ onAny: (f: ServerMessage) => seen.push(f.type) });

    socket.deliver({ type: "status", status: "idle", sessionId: "s1" });
    socket.deliver({ type: "text_delta", text: "x", sessionId: "s1" });

    expect(seen).toEqual(["status", "text_delta"]);
    expect(errors).toEqual([]);
  });

  test("a frame with no handler is reported, not thrown", () => {
    const { socket, errors } = setup({});

    socket.deliver({ type: "status", status: "idle", sessionId: "s1" });

    expect(errors).toEqual([
      { reason: "unhandled", detail: "no handler registered", frameType: "status" },
    ]);
  });
});

describe("validation", () => {
  test("a malformed frame is dropped and reported, never thrown", () => {
    const seen: unknown[] = [];
    const { socket, errors } = setup({ onAny: (f: unknown) => seen.push(f) });

    expect(() => socket.deliverRaw("{not json")).not.toThrow();

    expect(seen).toEqual([]);
    expect(errors[0].reason).toBe("parse_error");
  });

  test("an unknown frame type is dropped rather than crashing an old client", () => {
    // The additive contract: a rev-3 server must not break a rev-2 client.
    const { socket, errors } = setup({ onAny: () => {} });
    socket.deliver({ type: "invented_later", payload: 1 });
    expect(errors[0].reason).toBe("parse_error");
  });

  test("the reported detail never carries the frame body", () => {
    const { socket, errors } = setup({});
    socket.deliverRaw('{"type":"text_delta","text":"SECRET-PAYLOAD"');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.reason).toBe("parse_error");
    expect(errors[0]!.detail.length).toBeGreaterThan(0);
    expect(JSON.stringify(errors)).not.toContain("SECRET-PAYLOAD");
  });
});

describe("a Google approval this client cannot read (#5478)", () => {
  const unreadable = {
    type: "tool_approval_request",
    toolUseId: "loom",
    toolName: "brain_google_gmail_modify",
    kind: "google",
    input: { operation: "gmail.modify", payload: { message_ids: ["shroud"] } },
    sessionId: "ithaca",
    turnId: "voyage",
    revision: "rev-1",
    rememberable: true,
    description: "Weave the shroud",
  };
  /** A client whose consumer takes unreadable Google approvals. */
  function keeping() {
    const kept: unknown[] = [];
    const seen: unknown[] = [];
    const sockets: FakeSocket[] = [];
    const errors: ProtocolError[] = [];
    const client = ownedClient({
      url: "ws://test/ws",
      handlers: { onAny: (frame) => seen.push(frame) },
      onProtocolError: (e) => errors.push(e),
      onUnreadableGoogleApproval: (approval) => kept.push(approval),
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    client.connect();
    const socket = sockets[0]!;
    socket.open();
    const replies = () =>
      socket.sent.map((text) => JSON.parse(text)).filter((m) => m.type !== "client_hello");
    return { client, socket, kept, seen, errors, replies };
  }

  test("is kept with only its identity and input, never reported as dropped, and its denial echoes its turn", () => {
    const { client, socket, kept, seen, errors, replies } = keeping();
    socket.deliver(unreadable);
    expect(kept, "WS_UNREADABLE_GOOGLE_KEPT").toEqual([
      {
        type: "tool_approval_request",
        kind: "google",
        toolUseId: "loom",
        toolName: "brain_google_gmail_modify",
        input: unreadable.input,
        sessionId: "ithaca",
        turnId: "voyage",
        revision: "rev-1",
      },
    ]);
    expect(seen, "WS_UNREADABLE_GOOGLE_NOT_A_FRAME").toEqual([]);
    expect(errors, "WS_UNREADABLE_GOOGLE_NOT_DROPPED").toEqual([]);
    expect(client.hello, "WS_UNREADABLE_GOOGLE_SETTLES_HANDSHAKE").toBe("absent");
    client.send({
      type: "tool_denial",
      toolUseId: "loom",
      message: "Denied by user",
      channel: "card",
    });
    expect(replies(), "WS_UNREADABLE_GOOGLE_DENIAL_ECHOES_TURN").toEqual([
      {
        type: "tool_denial",
        toolUseId: "loom",
        message: "Denied by user",
        channel: "card",
        turnId: "voyage",
      },
    ]);
  });

  test("is dropped and reported as before when the consumer does not take it", () => {
    const { socket, errors, replies, client } = setup({ onAny: () => {} });
    socket.deliver(unreadable);
    expect(
      errors.map((e) => e.reason),
      "WS_UNREADABLE_GOOGLE_DROPPED_UNASKED",
    ).toEqual(["parse_error"]);
    // The dropped request is not remembered, so its denial names no turn. Until a valid
    // frame says otherwise the host is taken to require the echo, and a reply that
    // names no turn is refused instead of sent (#5436).
    expect(
      client.send({ type: "tool_denial", toolUseId: "loom", message: "Denied by user" } as never),
      "WS_UNREADABLE_GOOGLE_NO_TURN_UNASKED",
    ).toBe(false);
    expect(replies(), "WS_UNREADABLE_GOOGLE_UNBOUND_DENIAL_NOT_SENT").toEqual([]);
  });

  test("a denial with no turn is refused and reported, and goes once the host announces the request with its turn (#5599)", () => {
    const unbound: unknown[] = [];
    const sockets: FakeSocket[] = [];
    const client = ownedClient({
      url: "ws://test/ws",
      handlers: { onAny: () => {} },
      onUnreadableGoogleApproval: () => {},
      onUnboundReply: (reply) => unbound.push(reply),
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    client.connect();
    const socket = sockets[0]!;
    socket.open();
    const replies = () =>
      socket.sent.map((text) => JSON.parse(text)).filter((m) => m.type !== "client_hello");
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: {} });
    const { turnId: _turn, ...noTurn } = unreadable;
    socket.deliver(noTurn);
    const denial = {
      type: "tool_denial",
      toolUseId: "loom",
      message: "Denied by user",
      channel: "card",
    } as const;
    expect(client.send(denial), "WS_UNBOUND_DENIAL_REFUSED").toBe(false);
    expect(replies(), "WS_UNBOUND_DENIAL_NOT_SENT").toEqual([]);
    expect(unbound, "WS_UNBOUND_REPLY_REPORTED").toEqual([denial]);
    // A reply that goes, or one refused for a closed socket, is not reported.
    socket.deliver(unreadable);
    expect(client.send(denial), "WS_REANNOUNCED_DENIAL_GOES").toBe(true);
    expect(replies(), "WS_REANNOUNCED_DENIAL_ECHOES_TURN").toEqual([
      { ...denial, turnId: "voyage" },
    ]);
    socket.close();
    expect(client.send(denial)).toBe(false);
    expect(unbound, "WS_UNBOUND_ONLY_FOR_A_MISSING_TURN").toHaveLength(1);
  });

  test("leaves every other frame as it was: a readable one dispatches, a malformed one drops and is reported", () => {
    const { socket, kept, seen, errors } = keeping();
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: {} });
    socket.deliver({ ...unreadable, kind: "tool", input: "not a record" });
    socket.deliver({ ...unreadable, input: "not a record" });
    socket.deliver({ type: "text_delta", text: 7 });
    socket.deliverRaw("{not json");
    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "loom",
      toolName: "Write",
      input: {},
      kind: "tool",
    });
    expect(kept, "WS_UNREADABLE_GOOGLE_ONLY_KEEPS_GOOGLE").toEqual([]);
    expect(
      errors.map((e) => e.reason),
      "WS_MALFORMED_STILL_REPORTED",
    ).toEqual(["parse_error", "parse_error", "parse_error", "parse_error"]);
    expect(
      seen.map((frame) => (frame as { type: string }).type),
      "WS_READABLE_STILL_DISPATCHED",
    ).toEqual(["server_hello", "tool_approval_request"]);
  });
});

describe("server_hello", () => {
  test("is captured, so protocolRev stops being advisory", () => {
    const { client, socket } = setup({});
    expect(client.protocolRev).toBeNull();

    socket.deliver({
      type: "server_hello",
      protocolRev: 2,
      capabilities: { multiSession: true, askUser: false },
    });

    expect(client.protocolRev).toBe(2);
    expect(client.capabilities.multiSession).toBe(true);
    expect(client.capabilities.askUser).toBe(false);
  });

  test("is forgotten on disconnect — a new connection re-negotiates", () => {
    const { client, socket } = setup({});
    socket.deliver({ type: "server_hello", protocolRev: 2, capabilities: { a: true } });
    socket.close();

    expect(client.protocolRev).toBeNull();
    expect(client.capabilities).toEqual({});
    client.close();
  });
});

describe("turnId echo", () => {
  test("a reply carries the turn id the server stamped", () => {
    // The host verifies an echo when present; before this, no shipped client
    // sent one, so the check could never fire.
    const { client, socket, replies } = setup({ tool_approval_request: () => {} });

    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "t1",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-9",
    });
    client.send({ type: "tool_approval", toolUseId: "t1" } as never);

    expect(replies()).toEqual([{ type: "tool_approval", toolUseId: "t1", turnId: "turn-9" }]);
  });

  test("frames that are not replies are left alone", () => {
    const { client, socket, replies } = setup({ text_delta: () => {} });
    socket.deliver({ type: "text_delta", text: "x", sessionId: "s1", turnId: "turn-9" });

    client.send({ type: "chat_message", content: "hi" } as never);

    expect(replies()[0].turnId).toBeUndefined();
  });

  test("a reply echoes ITS OWN request's turn, not the latest one seen", () => {
    // Parallel sessions: an unrelated turn's frames arrive between the request
    // and the answer. Tracking only "the most recent turn id" sent the wrong
    // one, the host's echo check refused it, and the turn waited for an
    // approval that could never be accepted — invisible until the timeout.
    const { client, socket, replies } = setup({
      tool_approval_request: () => {},
      text_delta: () => {},
    });

    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "tool-A",
      toolName: "Write",
      input: {},
      sessionId: "session-A",
      turnId: "turn-A",
    });
    // Session B is streaming at the same time.
    socket.deliver({ type: "text_delta", text: "b", sessionId: "session-B", turnId: "turn-B" });

    client.send({ type: "tool_approval", toolUseId: "tool-A" } as never);

    expect(replies()[0].turnId).toBe("turn-A");
  });

  test("two concurrent requests each get their own turn back", () => {
    const { client, socket, replies } = setup({
      tool_approval_request: () => {},
      ask_user_request: () => {},
    });

    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "tool-A",
      toolName: "Write",
      input: {},
      sessionId: "sA",
      turnId: "turn-A",
    });
    socket.deliver({
      type: "ask_user_request",
      requestId: "req-B",
      questions: [
        {
          question: "q",
          header: "h",
          multiSelect: false,
          options: [{ label: "l", description: "d" }],
        },
      ],
      sessionId: "sB",
      turnId: "turn-B",
    });

    client.send({ type: "ask_user_response", requestId: "req-B", answers: {} } as never);
    client.send({ type: "tool_approval", toolUseId: "tool-A" } as never);

    expect(replies()[0].turnId).toBe("turn-B");
    expect(replies()[1].turnId).toBe("turn-A");
  });

  test("a reply to an unknown request carries no id rather than a wrong one", () => {
    const { client, socket, replies } = setup({ text_delta: () => {} });
    socket.deliver({ type: "text_delta", text: "x", sessionId: "s1", turnId: "turn-9" });

    // A host that sent no hello predates the echo rule, so the reply still goes.
    expect(
      client.send({ type: "tool_approval", toolUseId: "never-requested" } as never),
      "WS_CLIENT_NO_HELLO_HOST_TAKES_UNBOUND_REPLY",
    ).toBe(true);

    expect(replies()[0].turnId).toBeUndefined();
  });

  test("an explicit turnId on the outbound frame wins", () => {
    const { client, socket, replies } = setup({ text_delta: () => {} });
    socket.deliver({ type: "text_delta", text: "x", sessionId: "s1", turnId: "turn-9" });

    client.send({ type: "tool_approval", toolUseId: "t1", turnId: "explicit" } as never);

    expect(replies()[0].turnId).toBe("explicit");
  });

  test("answering 256 other requests with explicit turnIds releases their entries so an earlier pending request keeps its turn (#5391)", () => {
    const { client, socket, replies } = setup({ tool_approval_request: () => {} });
    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "req-A",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-A",
    });
    for (let i = 0; i < 256; i++) {
      const id = `other-${i}`;
      socket.deliver({
        type: "tool_approval_request",
        toolUseId: id,
        toolName: "Write",
        input: {},
        sessionId: "s1",
        turnId: `turn-${i}`,
      });
      expect(
        client.send({ type: "tool_approval", toolUseId: id, turnId: `turn-${i}` } as never),
      ).toBe(true);
    }
    expect(client.send({ type: "tool_approval", toolUseId: "req-A" } as never)).toBe(true);
    expect(replies().at(-1), "REQUEST_A_KEEPS_TURN_AFTER_EXPLICIT_REPLIES").toEqual({
      type: "tool_approval",
      toolUseId: "req-A",
      turnId: "turn-A",
    });
  });

  test("256 other requests closed by tool_resolution release their entries so an earlier pending request keeps its turn (#5391)", () => {
    const { client, socket, replies } = setup({
      tool_approval_request: () => {},
      tool_resolution: () => {},
    });
    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "req-A",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-A",
    });
    for (let i = 0; i < 256; i++) {
      const id = `closed-${i}`;
      socket.deliver({
        type: "tool_approval_request",
        toolUseId: id,
        toolName: "Write",
        input: {},
        sessionId: "s1",
        turnId: `turn-${i}`,
      });
      socket.deliver({
        type: "tool_resolution",
        toolUseId: id,
        outcome: "granted",
        sessionId: "s1",
      });
    }
    expect(client.send({ type: "tool_approval", toolUseId: "req-A" } as never)).toBe(true);
    expect(replies().at(-1), "REQUEST_A_KEEPS_TURN_AFTER_TOOL_RESOLUTION").toEqual({
      type: "tool_approval",
      toolUseId: "req-A",
      turnId: "turn-A",
    });
  });

  test("under PROTOCOL_REV_CLIENT_ECHO an evicted pending request's turnless reply is refused instead of sent to be discarded (#5391)", () => {
    const { client, socket, replies } = setup({ tool_approval_request: () => {} });
    socket.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} });
    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "req-A",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-A",
    });
    for (let i = 0; i < 256; i++) {
      socket.deliver({
        type: "tool_approval_request",
        toolUseId: `pending-${i}`,
        toolName: "Write",
        input: {},
        sessionId: "s1",
        turnId: `turn-${i}`,
      });
    }
    // Evicted from the bounded map: fail closed rather than sending a turnless frame the host will drop.
    expect(
      client.send({ type: "tool_approval", toolUseId: "req-A" } as never),
      "EVICTED_TURNLESS_REPLY_REFUSED",
    ).toBe(false);
    expect(replies(), "EVICTED_TURNLESS_REPLY_NOT_SENT").toEqual([]);
    // An explicit turnId (e.g. from a restored card) still succeeds.
    expect(
      client.send({ type: "tool_approval", toolUseId: "req-A", turnId: "turn-A" } as never),
      "EXPLICIT_TURN_STILL_SENT",
    ).toBe(true);
    expect(replies()).toEqual([{ type: "tool_approval", toolUseId: "req-A", turnId: "turn-A" }]);
  });

  test("on a legacy rev-2 host an evicted reply still sends without a turnId (#5391)", () => {
    const { client, socket, replies } = setup({ tool_approval_request: () => {} });
    socket.deliver({ type: "server_hello", protocolRev: 2, capabilities: {} });
    socket.deliver({
      type: "tool_approval_request",
      toolUseId: "req-A",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-A",
    });
    for (let i = 0; i < 256; i++) {
      socket.deliver({
        type: "tool_approval_request",
        toolUseId: `pending-${i}`,
        toolName: "Write",
        input: {},
        sessionId: "s1",
        turnId: `turn-${i}`,
      });
    }
    expect(client.send({ type: "tool_approval", toolUseId: "req-A" } as never)).toBe(true);
    expect(replies()).toEqual([{ type: "tool_approval", toolUseId: "req-A" }]);
  });
});

/**
 * The remembered turns are capped at 256 requests (#5391, #5436). Under rev 3's echo
 * rule a reply that names no turn is discarded by the host, so an entry an
 * exchange no longer needs must leave the map, and a reply whose turn was lost
 * must not be reported as sent.
 */
describe("the request map under the echo rule", () => {
  const CAP = 256;
  /** A host that holds this client to the echo, as every current host does. */
  const echoHost = (socket: FakeSocket) =>
    socket.deliver({
      type: "server_hello",
      protocolRev: PROTOCOL_REV,
      capabilities: { toolResolution: true, askReceipts: true },
    });
  const raise = (socket: FakeSocket, toolUseId: string, turnId: string) =>
    socket.deliver({
      type: "tool_approval_request",
      toolUseId,
      toolName: "Bash",
      input: {},
      sessionId: "ithaca",
      turnId,
    });
  const ask = (socket: FakeSocket, requestId: string, turnId: string) =>
    socket.deliver({
      type: "ask_user_request",
      requestId,
      sessionId: "ithaca",
      turnId,
      questions: [
        {
          question: "Which strait?",
          header: "Route",
          multiSelect: false,
          options: [{ label: "Scylla", description: "The rock" }],
        },
      ],
    });
  const handlers = {
    tool_approval_request: () => {},
    tool_resolution: () => {},
    ask_user_request: () => {},
    ask_answer_receipt: () => {},
  };
  /** The one reply sent for a request, or undefined when none left. */
  const replyFor = (replies: () => Array<Record<string, unknown>>, toolUseId: string) =>
    replies().filter((frame) => frame.toolUseId === toolUseId);

  test("a reply that names its own turn releases its entry", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    for (let i = 0; i < CAP; i++) {
      raise(socket, `oar-${i}`, `turn-${i}`);
      expect(
        client.send({ type: "tool_approval", toolUseId: `oar-${i}`, turnId: `turn-${i}` }),
        `explicit reply ${i} is sent`,
      ).toBe(true);
    }
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_EXPLICIT_REPLY_RELEASES_ENTRY: the older request is still answerable",
    ).toBe(true);
    expect(
      replyFor(replies, "wax-ears"),
      "WS_CLIENT_EXPLICIT_REPLY_RELEASES_ENTRY: the older request's reply echoes its turn",
    ).toEqual([{ type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" }]);
  });

  test("a permission request the host settled releases its entry", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    const outcomes = ["granted", "denied", "expired"] as const;
    for (let i = 0; i < CAP; i++) {
      raise(socket, `oar-${i}`, `turn-${i}`);
      socket.deliver({
        type: "tool_resolution",
        toolUseId: `oar-${i}`,
        outcome: outcomes[i % 3],
        sessionId: "ithaca",
        turnId: `turn-${i}`,
      });
    }
    expect(
      client.send({ type: "tool_denial", toolUseId: "wax-ears", message: "Not past the Sirens" }),
      "WS_CLIENT_TOOL_RESOLUTION_RELEASES_ENTRY: the older request is still answerable",
    ).toBe(true);
    expect(
      replyFor(replies, "wax-ears"),
      "WS_CLIENT_TOOL_RESOLUTION_RELEASES_ENTRY: the older request's reply echoes its turn",
    ).toEqual([
      {
        type: "tool_denial",
        toolUseId: "wax-ears",
        message: "Not past the Sirens",
        turnId: "turn-sirens",
      },
    ]);
  });

  test("an ask the host closed releases its entry", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    const closures = [
      { state: "accepted" },
      { state: "closed", reason: "ended" },
      { state: "closed", reason: "cancelled" },
      { state: "closed", reason: "answered_elsewhere" },
      { state: "closed", reason: "not_recognized" },
    ];
    for (let i = 0; i < CAP; i++) {
      ask(socket, `strait-${i}`, `turn-${i}`);
      const closure = closures[i % closures.length]!;
      socket.deliver({
        type: "ask_answer_receipt",
        requestId: `strait-${i}`,
        submissionId: `answer-${i}`,
        ...closure,
        ...(closure.reason === "not_recognized"
          ? {}
          : { sessionId: "ithaca", turnId: `turn-${i}` }),
      });
    }
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_ASK_RECEIPT_RELEASES_ENTRY: the older request is still answerable",
    ).toBe(true);
    expect(
      replyFor(replies, "wax-ears"),
      "WS_CLIENT_ASK_RECEIPT_RELEASES_ENTRY: the older request's reply echoes its turn",
    ).toEqual([{ type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" }]);
  });

  /**
   * Frames that leave a request waiting (#5436): each keeps the entry, so a
   * later turnless reply still names the request's turn.
   */
  const waiting: Array<{
    name: string;
    tag: string;
    open: (socket: FakeSocket, client: BrainUiClient) => void;
    reply: Parameters<BrainUiClient["send"]>[0];
    turnId: string;
  }> = [
    {
      name: "a tool_resolution that applied to nothing (unknown)",
      tag: "WS_CLIENT_UNKNOWN_RESOLUTION_KEEPS_ENTRY",
      turnId: "turn-wax",
      open: (socket) => {
        raise(socket, "wax", "turn-wax");
        socket.deliver({ type: "tool_resolution", toolUseId: "wax", outcome: "unknown" });
      },
      reply: { type: "tool_approval", toolUseId: "wax" },
    },
    {
      name: "a tool_resolution naming another turn",
      tag: "WS_CLIENT_OTHER_TURN_RESOLUTION_KEEPS_ENTRY",
      turnId: "turn-wax",
      open: (socket) => {
        raise(socket, "wax", "turn-wax");
        socket.deliver({
          type: "tool_resolution",
          toolUseId: "wax",
          outcome: "granted",
          sessionId: "ithaca",
          turnId: "turn-older",
        });
      },
      reply: { type: "tool_approval", toolUseId: "wax" },
    },
    {
      name: "a tool_result naming another turn",
      tag: "WS_CLIENT_OTHER_TURN_TOOL_RESULT_KEEPS_ENTRY",
      turnId: "turn-wax",
      open: (socket) => {
        raise(socket, "wax", "turn-wax");
        socket.deliver({
          type: "tool_result",
          toolUseId: "wax",
          output: "Ears sealed.",
          isError: false,
          sessionId: "ithaca",
          turnId: "turn-older",
        });
      },
      reply: { type: "tool_approval", toolUseId: "wax" },
    },
    {
      name: "a reply naming a stale turn",
      tag: "WS_CLIENT_STALE_EXPLICIT_REPLY_KEEPS_ENTRY",
      turnId: "turn-wax",
      open: (socket, client) => {
        raise(socket, "wax", "turn-wax");
        expect(
          client.send({ type: "tool_approval", toolUseId: "wax", turnId: "turn-gone" }),
          "a stale explicit reply still goes out",
        ).toBe(true);
      },
      reply: { type: "tool_approval", toolUseId: "wax" },
    },
    {
      name: "a pending ask receipt",
      tag: "WS_CLIENT_PENDING_RECEIPT_KEEPS_ENTRY",
      turnId: "turn-strait",
      open: (socket) => {
        ask(socket, "strait", "turn-strait");
        socket.deliver({
          type: "ask_answer_receipt",
          requestId: "strait",
          submissionId: "answer-1",
          state: "pending",
          sessionId: "ithaca",
          turnId: "turn-strait",
        });
      },
      reply: { type: "ask_user_cancel", requestId: "strait" },
    },
    {
      name: "an ask receipt refusing an answer's binding",
      tag: "WS_CLIENT_REFUSED_RECEIPT_KEEPS_ENTRY",
      turnId: "turn-strait",
      open: (socket) => {
        ask(socket, "strait", "turn-strait");
        socket.deliver({
          type: "ask_answer_receipt",
          requestId: "strait",
          submissionId: "answer-1",
          state: "closed",
          reason: "refused",
          sessionId: "ithaca",
          turnId: "turn-strait",
        });
      },
      reply: { type: "ask_user_cancel", requestId: "strait" },
    },
  ];
  for (const c of waiting) {
    test(`${c.name} keeps the request's entry`, () => {
      const { client, socket, replies } = setup(handlers);
      echoHost(socket);
      c.open(socket, client);
      const before = replies().length;
      expect(client.send(c.reply), `${c.tag}: the turnless reply is sent`).toBe(true);
      expect(replies().slice(before), `${c.tag}: it names the request's turn`).toEqual([
        { ...c.reply, turnId: c.turnId },
      ]);
    });
  }

  test("a tool whose result arrived releases its entry", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    for (let i = 0; i < CAP; i++) {
      raise(socket, `oar-${i}`, `turn-${i}`);
      socket.deliver({
        type: "tool_result",
        toolUseId: `oar-${i}`,
        output: "Rowed.",
        isError: false,
        sessionId: "ithaca",
        turnId: `turn-${i}`,
      });
    }
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_TOOL_RESULT_RELEASES_ENTRY: the older request is still answerable",
    ).toBe(true);
    expect(
      replyFor(replies, "wax-ears"),
      "WS_CLIENT_TOOL_RESULT_RELEASES_ENTRY: the older request's reply echoes its turn",
    ).toEqual([{ type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" }]);
  });

  test("a request announced again becomes the newest entry, and drops nothing else", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    raise(socket, "mast", "turn-mast");
    for (let i = 0; i < CAP - 2; i++) raise(socket, `oar-${i}`, `turn-${i}`);
    // The map is full. The host announces "mast" again, as it does after a resume.
    raise(socket, "mast", "turn-mast");
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_REANNOUNCE_DROPS_NOTHING: the oldest request is still answerable",
    ).toBe(true);
    for (let i = 0; i < CAP - 1; i++) raise(socket, `sail-${i}`, `turn-sail-${i}`);
    expect(
      client.send({ type: "tool_approval", toolUseId: "mast" }),
      "WS_CLIENT_REANNOUNCED_REQUEST_IS_NEWEST: the announced request outlives older ones",
    ).toBe(true);
    expect(
      replies().filter((frame) => frame.toolUseId === "wax-ears" || frame.toolUseId === "mast"),
      "both replies echo their turns",
    ).toEqual([
      { type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" },
      { type: "tool_approval", toolUseId: "mast", turnId: "turn-mast" },
    ]);
  });

  /**
   * A host that sends ask receipts can refuse an answer for its binding (another
   * session, another ask kind) and keep the ask open (`handleAskAnswer`). The
   * request's turn must survive that, for a corrected answer or a dismissal.
   */
  const ANSWER = { "Which strait?": "Scylla" };
  for (const first of ["explicit", "echoed"] as const) {
    for (const next of ["corrected answer", "dismissal"] as const) {
      test(`after a refused ${first} ask answer, a ${next} still names the ask's turn`, () => {
        const { client, socket, replies } = setup(handlers);
        echoHost(socket);
        ask(socket, "strait", "turn-strait");
        expect(
          client.send({
            type: "ask_user_response",
            requestId: "strait",
            submissionId: "answer-1",
            sessionId: "aeaea",
            answers: ANSWER,
            ...(first === "explicit" ? { turnId: "turn-strait" } : {}),
          }),
          "the first answer goes out",
        ).toBe(true);
        socket.deliver({
          type: "ask_answer_receipt",
          requestId: "strait",
          submissionId: "answer-1",
          state: "closed",
          reason: "refused",
          sessionId: "ithaca",
          turnId: "turn-strait",
        });
        const followUp =
          next === "corrected answer"
            ? {
                type: "ask_user_response" as const,
                requestId: "strait",
                submissionId: "answer-2",
                sessionId: "ithaca",
                answers: ANSWER,
              }
            : { type: "ask_user_cancel" as const, requestId: "strait", reason: "Dismissed" };
        expect(
          client.send(followUp),
          `WS_CLIENT_REFUSED_ASK_ANSWER_KEEPS_TURN (${first}, ${next}): it is sent`,
        ).toBe(true);
        expect(
          replies().at(-1),
          `WS_CLIENT_REFUSED_ASK_ANSWER_KEEPS_TURN (${first}, ${next}): it names the ask's turn`,
        ).toEqual({ ...followUp, turnId: "turn-strait" });
      });
    }
  }

  test("an ask answer to a host without ask receipts ends its exchange when sent", () => {
    // Rev 3 and 4 hosts predate receipts; a rev 5 host that does not advertise
    // them sends none either. Holding an answered ask's entry there would only
    // push open requests out of the map.
    const hosts = [
      { protocolRev: 3, capabilities: {} },
      { protocolRev: 4, capabilities: {} },
      { protocolRev: PROTOCOL_REV, capabilities: { toolResolution: true } },
    ];
    for (const hello of hosts) {
      const { client, socket, replies } = setup(handlers);
      socket.deliver({ type: "server_hello", ...hello });
      raise(socket, "wax-ears", "turn-sirens");
      for (let i = 0; i < CAP; i++) {
        ask(socket, `strait-${i}`, `turn-${i}`);
        client.send({
          type: "ask_user_response",
          requestId: `strait-${i}`,
          submissionId: `answer-${i}`,
          answers: ANSWER,
          ...(i % 2 === 0 ? { turnId: `turn-${i}` } : {}),
        });
      }
      const label = `rev ${hello.protocolRev}${hello.capabilities.toolResolution ? " without receipts" : ""}`;
      expect(
        client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
        `WS_CLIENT_ANSWER_WITHOUT_RECEIPTS_RELEASES_ENTRY (${label}): the older request is still answerable`,
      ).toBe(true);
      expect(
        replyFor(replies, "wax-ears"),
        `WS_CLIENT_ANSWER_WITHOUT_RECEIPTS_RELEASES_ENTRY (${label}): its reply echoes its turn`,
      ).toEqual([{ type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" }]);
    }
  });

  test("a reply whose turn was dropped is refused, not sent, until the host announces the request again", () => {
    const { client, socket, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    // 256 newer requests, none answered yet: the map is full and drops the oldest.
    for (let i = 0; i < CAP; i++) raise(socket, `oar-${i}`, `turn-${i}`);
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_UNBOUND_REPLY_REFUSED: send reports the reply as not sent",
    ).toBe(false);
    expect(
      client.send({ type: "tool_denial", toolUseId: "wax-ears", message: "No" }),
      "a denial is refused the same way",
    ).toBe(false);
    expect(replyFor(replies, "wax-ears"), "nothing left for the dropped request").toEqual([]);
    raise(socket, "wax-ears", "turn-sirens");
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "the announced request is answerable again",
    ).toBe(true);
    expect(
      replyFor(replies, "wax-ears"),
      "the reply after the announcement echoes its turn",
    ).toEqual([{ type: "tool_approval", toolUseId: "wax-ears", turnId: "turn-sirens" }]);
  });

  test("before the new connection's hello, a reply to the old connection's request is refused", () => {
    const { client, socket, sockets, replies } = setup(handlers);
    echoHost(socket);
    raise(socket, "wax-ears", "turn-sirens");
    socket.close(1006, "");
    client.reconnectNow();
    const next = sockets.at(-1)!;
    expect(next, "a new socket").not.toBe(socket);
    next.open();
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_UNBOUND_REPLY_REFUSED_BEFORE_HELLO: an unknown host is held to the echo",
    ).toBe(false);
    expect(
      [...replies(), ...next.sent.map((s) => JSON.parse(s))].filter(
        (frame) => frame.toolUseId === "wax-ears",
      ),
      "nothing left on either socket",
    ).toEqual([]);
  });

  test("a host older than the echo rule still takes a reply with no turn", () => {
    const { client, socket, replies } = setup(handlers);
    socket.deliver({ type: "server_hello", protocolRev: 2, capabilities: {} });
    expect(
      client.send({ type: "tool_approval", toolUseId: "wax-ears" }),
      "WS_CLIENT_REV2_HOST_TAKES_UNBOUND_REPLY: a rev 2 host never required the echo",
    ).toBe(true);
    expect(replyFor(replies, "wax-ears"), "the reply goes out without a turn").toEqual([
      { type: "tool_approval", toolUseId: "wax-ears" },
    ]);
  });
});

describe("the client hello", () => {
  test("is the first frame out, declaring the revision this client speaks", () => {
    // Without it a host cannot tell a current client from an old one, and so
    // could never require a field without breaking the old one.
    const { socket } = setup({});
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "client_hello",
      protocolRev: PROTOCOL_REV,
      // Rev 5 (#910): this client reads ask-answer receipts. #1002: and
      // pending follow-up reports. #3177: retained-dialogue history frames.
      capabilities: {
        sessionSafetyHistory: true,
        askReceipts: true,
        followUpQueue: true,
        toolResolution: true,
        sessionDialogue: true,
        activityCompute: true,
        attachmentReads: true,
        imageMarkup: true,
        approvalUpdates: true,
        networkApprovalScopes: true,
        networkGrants: true,
      },
    });
  });
});

describe("lifecycle", () => {
  test("send reports failure rather than dropping silently", () => {
    // A caller that just staged an upload needs to know it did not go out.
    const { client, socket } = setup({});
    expect(client.send({ type: "cancel", sessionId: "s1" } as never)).toBe(true);

    socket.readyState = 3;
    expect(client.send({ type: "cancel", sessionId: "s1" } as never)).toBe(false);
  });

  test("status transitions are reported in order", () => {
    const { statuses } = setup({});
    expect(statuses).toEqual(["connecting", "connected"]);
  });

  test("a deliberate close does not reconnect", () => {
    const { client, sockets } = setup({});
    client.close();
    expect(sockets.length).toBe(1);
  });
});

describe("form turn echo", () => {
  test("a form response and dismissal echo their own requests despite interleaved sessions", () => {
    const { client, socket, replies } = setup({
      ask_user_form_request: () => {},
      text_delta: () => {},
    });
    const nodes = [{ id: "n", kind: "text", prompt: "Why?" }];
    socket.deliver({
      type: "ask_user_form_request",
      requestId: "form-A",
      prompt: "Notes",
      nodes,
      sessionId: "A",
      turnId: "turn-A",
    });
    socket.deliver({
      type: "ask_user_form_request",
      requestId: "form-B",
      prompt: "Notes",
      nodes,
      sessionId: "B",
      turnId: "turn-B",
    });
    socket.deliver({ type: "text_delta", text: "Other", sessionId: "C", turnId: "turn-C" });
    client.send({ type: "ask_user_form_response", requestId: "form-A", answers: { n: "Useful" } });
    client.send({ type: "ask_user_cancel", requestId: "form-B", reason: "Dismissed" });
    expect(replies()).toEqual([
      {
        type: "ask_user_form_response",
        requestId: "form-A",
        answers: { n: "Useful" },
        turnId: "turn-A",
      },
      { type: "ask_user_cancel", requestId: "form-B", reason: "Dismissed", turnId: "turn-B" },
    ]);
    client.close();
  });
});

const legacyHostCapabilities: Record<string, boolean>[] = [
  {},
  { multiSession: true },
  { sessionDialogue: false },
];
for (const capabilities of legacyHostCapabilities)
  test(
    "client dialogue support does not fabricate an old host capability " +
      JSON.stringify(capabilities),
    () => {
      const { client, socket } = setup({});
      socket.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities });
      expect(client.capabilities).toEqual(capabilities);
      expect(JSON.parse(socket.sent[0])).toEqual({
        type: "client_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: {
          sessionSafetyHistory: true,
          askReceipts: true,
          followUpQueue: true,
          toolResolution: true,
          sessionDialogue: true,
          activityCompute: true,
          attachmentReads: true,
          imageMarkup: true,
          approvalUpdates: true,
          networkApprovalScopes: true,
          networkGrants: true,
        },
      });
    },
  );
