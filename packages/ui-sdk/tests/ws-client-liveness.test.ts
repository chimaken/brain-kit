/**
 * Liveness B and receipt negotiation in `BrainUiClient` (#910).
 *
 * A phone that comes back from the background can hold a socket that reads
 * OPEN and delivers nothing. `reconnectNow()` is a no-op on an OPEN socket,
 * so the client has to ask the host. These drive the real client over a fake
 * socket and controlled time. The browser/server harness connects the same
 * default 15/5 s registration to real Chrome, routing, greeting and resync.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { BrainUiClient, type LivenessEvent } from "../src/client/index.js";

class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((evt: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  closedWith: number | null = null;
  /** A socket the browser already considers gone throws from send. */
  failSend = false;
  send(data: string) {
    if (this.failSend) throw new DOMException("The socket is not open", "InvalidStateError");
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = code;
    // Like a real socket, the close event arrives later, not inside close().
    queueMicrotask(() => this.onclose?.({ code, reason } as CloseEvent));
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  frames(type: string) {
    return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type);
  }
}

/** Calls the actual registered callbacks in deadline order; never invokes client internals. */
class Clock {
  now = 0;
  nextId = 1;
  timers = new Map<number, { at: number; callback: () => void }>();
  registered: number[] = [];
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.timers]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      this.now = next[1].at;
      this.timers.delete(next[0]);
      next[1].callback();
      // Native close delivery still uses the real microtask queue.
      await Promise.resolve();
    }
    this.now = end;
    await Promise.resolve();
  }
}
let clock: Clock;
const clients: BrainUiClient[] = [];
const timerDescriptors = Object.fromEntries(
  ["setTimeout", "clearTimeout"].map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key)!,
  ]),
);
const nowDescriptor = Object.getOwnPropertyDescriptor(Date, "now")!;
beforeEach(() => {
  clock = new Clock();
  Object.defineProperty(Date, "now", { ...nowDescriptor, value: () => clock.now });
  Object.defineProperty(globalThis, "setTimeout", {
    ...timerDescriptors.setTimeout,
    value: (callback: () => void, ms = 0) => {
      const id = clock.nextId++;
      clock.registered.push(ms);
      clock.timers.set(id, { at: clock.now + ms, callback });
      return id;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...timerDescriptors.clearTimeout,
    value: (id: number) => {
      clock.timers.delete(id);
    },
  });
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const client of clients.splice(0)) {
      try {
        client.close();
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.resolve();
  } finally {
    Object.defineProperties(globalThis, timerDescriptors);
    Object.defineProperty(Date, "now", nowDescriptor);
  }
  if (failures.length) throw new AggregateError(failures, "Liveness clients failed to close");
});

function harness(
  capabilities: Record<string, boolean> = { liveness: true, askReceipts: true },
  liveness?: { idleMs: number; responseMs: number },
) {
  const sockets: FakeSocket[] = [];
  const statuses: string[] = [];
  const events: LivenessEvent[] = [];
  const hellos: number[] = [];
  const client = new BrainUiClient({
    url: "ws://test/ws",
    ...(liveness ? { liveness } : {}),
    onStatusChange: (s) => statuses.push(s),
    onLiveness: (e) => events.push(e),
    onHello: (h) => hellos.push(h.protocolRev),
    handlers: { onAny: () => {} },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  clients.push(client);
  const openWithHello = (socket: FakeSocket) => {
    socket.open();
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities });
  };
  client.connect();
  openWithHello(sockets[0]!);
  return { client, sockets, statuses, events, hellos, openWithHello };
}

describe("the client hello", () => {
  test("declares receipt support", () => {
    const { sockets, client } = harness();
    expect(sockets[0]!.frames("client_hello")[0].capabilities).toEqual({
      askReceipts: true,
      followUpQueue: true,
      toolResolution: true,
      sessionDialogue: true,
      activityCompute: true,
      attachmentReads: true,
      imageMarkup: true,
      sessionSafetyHistory: true,
      approvalUpdates: true,
      networkApprovalScopes: true,
      networkGrants: true,
    });
    client.close();
  });
});

describe("receipt negotiation", () => {
  test("a host that advertises askReceipts in its hello supports them", () => {
    const { client } = harness();
    expect(client.hello).toBe("received");
    expect(client.supportsAskReceipts).toBe(true);
    client.close();
  });

  test("a hello without the flag does not", () => {
    const { client } = harness({ liveness: true });
    expect(client.supportsAskReceipts).toBe(false);
    client.close();
  });

  test("a host whose first frame is not a hello is a legacy peer", () => {
    const sockets: FakeSocket[] = [];
    const client = new BrainUiClient({
      url: "ws://test/ws",
      handlers: { onAny: () => {} },
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    clients.push(client);
    client.connect();
    sockets[0]!.open();
    expect(client.hello).toBe("pending");
    sockets[0]!.deliver({ type: "status", status: "idle" });
    expect(client.hello).toBe("absent");
    expect(client.supportsAskReceipts).toBe(false);
    client.close();
  });
});

describe("idle probes", () => {
  test("explicit timing configuration reaches the registered idle and response callbacks", async () => {
    const { client, sockets } = harness(undefined, { idleMs: 700, responseMs: 300 });
    await clock.advance(699);
    expect(sockets[0]!.frames("ping")).toHaveLength(0);
    await clock.advance(1);
    expect(sockets[0]!.frames("ping")).toHaveLength(1);
    expect(clock.registered.at(-1), "CONFIGURED_RESPONSE_REGISTRATION").toBe(300);
    await clock.advance(299);
    expect(sockets).toHaveLength(1);
    await clock.advance(1);
    expect(sockets).toHaveLength(2);
    client.close();
  });

  test("a probe goes out after the idle interval without host traffic", async () => {
    const { sockets, events, client } = harness();
    await clock.advance(14_999);
    expect(sockets[0]!.frames("ping"), "DEFAULT_IDLE_NOT_EARLY").toHaveLength(0);
    await clock.advance(1);
    expect(sockets[0]!.frames("ping"), "DEFAULT_IDLE_AT_BOUNDARY").toHaveLength(1);
    expect(clock.registered, "DEFAULT_IDLE_REGISTRATION").toContain(15_000);
    expect(clock.registered.at(-1), "DEFAULT_RESPONSE_REGISTRATION").toBe(5_000);
    expect(events[0]).toMatchObject({ type: "probe", reason: "idle" });
    client.close();
  });

  test("host traffic restarts the idle clock", async () => {
    const { sockets, client } = harness();
    for (let i = 0; i < 4; i++) {
      await clock.advance(14_999);
      sockets[0]!.deliver({ type: "status", status: "idle" });
    }
    expect(sockets[0]!.frames("ping")).toHaveLength(0);
    await clock.advance(14_999);
    expect(sockets[0]!.frames("ping"), "RESET_IDLE_NOT_EARLY").toHaveLength(0);
    await clock.advance(1);
    expect(sockets[0]!.frames("ping"), "RESET_IDLE_AT_BOUNDARY").toHaveLength(1);
    client.close();
  });

  test("a host without the liveness capability is never probed", async () => {
    const { sockets, client } = harness({ askReceipts: true });
    await clock.advance(60_000);
    client.checkLiveness();
    expect(sockets[0]!.frames("ping")).toHaveLength(0);
    client.close();
  });

  test("a correlated pong keeps the connection", async () => {
    const { sockets, events, client } = harness();
    await clock.advance(15_000);
    const ping = sockets[0]!.frames("ping")[0];
    sockets[0]!.deliver({ type: "pong", probeId: ping.probeId });
    await clock.advance(5_000);
    expect(sockets).toHaveLength(1);
    expect(events.find((e) => e.type === "pong")).toMatchObject({
      type: "pong",
      probeId: ping.probeId,
    });
    expect(events.map((e) => e.type)).not.toContain("stale");
    client.close();
  });

  test("a pong for another probe does not count as the reply", async () => {
    const { sockets, events, client } = harness();
    client.checkLiveness();
    sockets[0]!.deliver({ type: "pong", probeId: "probe-someone-else" });
    await clock.advance(5_000);
    expect(events.map((e) => e.type)).toContain("stale");
    expect(sockets).toHaveLength(2);
    client.close();
  });
});

describe("a half-open socket", () => {
  test("is replaced when the probe goes unanswered", async () => {
    const { sockets, statuses, events, client } = harness();
    client.checkLiveness();
    await clock.advance(4_999);
    expect(sockets, "DEFAULT_RESPONSE_NOT_EARLY").toHaveLength(1);
    await clock.advance(1);
    expect(sockets, "DEFAULT_RESPONSE_AT_BOUNDARY").toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["probe", "stale"]);
    expect(sockets[0]!.closedWith).toBe(4000);
    expect(sockets).toHaveLength(2);
    expect(statuses.slice(-2)).toEqual(["disconnected", "connecting"]);
    client.close();
  });

  test("its late callbacks cannot touch the replacement", async () => {
    const { sockets, statuses, client, openWithHello, hellos } = harness();
    client.checkLiveness();
    await clock.advance(5_000);
    openWithHello(sockets[1]!);
    expect(client.supportsAskReceipts).toBe(true);
    const before = statuses.length;
    // The abandoned socket finally speaks, then closes.
    sockets[0]!.deliver({ type: "server_hello", protocolRev: 2, capabilities: {} });
    sockets[0]!.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    await clock.advance(5);
    expect(client.protocolRev).toBe(5);
    expect(client.supportsAskReceipts).toBe(true);
    expect(hellos).toEqual([5, 5]);
    expect(statuses.length).toBe(before);
    expect(sockets).toHaveLength(2);
    client.close();
  });
});

describe("cancellation", () => {
  test("close removes idle, response and reconnect work beyond their deadlines", async () => {
    for (const state of ["idle", "probe", "reconnect"] as const) {
      const { client, sockets } = harness();
      if (state === "probe") client.checkLiveness();
      if (state === "reconnect") {
        sockets[0]!.close(1006);
        await clock.advance(0);
      }
      client.close();
      expect(clock.timers.size, `CANCELLED_${state}_REGISTRATION`).toBe(0);
      const sent = sockets[0]!.sent.length;
      await clock.advance(60_000);
      expect(sockets, `NO_RETRY_AFTER_${state}_CANCEL`).toHaveLength(1);
      expect(sockets[0]!.sent).toHaveLength(sent);
    }
  });
});

describe("foreground", () => {
  test("periodic probes pause in the background", async () => {
    const { sockets, client } = harness();
    client.setForeground(false);
    await clock.advance(60_000);
    expect(sockets[0]!.frames("ping")).toHaveLength(0);
    client.close();
  });

  test("returning to the foreground checks at once", () => {
    const { sockets, events, client } = harness();
    client.setForeground(false);
    client.setForeground(true);
    expect(sockets[0]!.frames("ping")).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "probe", reason: "check" });
    client.close();
  });

  test("checking with no open socket reconnects instead", async () => {
    const { sockets, client } = harness();
    sockets[0]!.close(1006);
    await clock.advance(0);
    client.checkLiveness();
    expect(sockets).toHaveLength(2);
    client.close();
  });
});

describe("an open socket that says nothing", () => {
  test("is abandoned and retried through the backoff, not at once", async () => {
    const sockets: FakeSocket[] = [];
    const client = new BrainUiClient({
      url: "ws://test/ws",
      handlers: { onAny: () => {} },
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    clients.push(client);
    client.connect();
    sockets[0]!.open();
    await clock.advance(10_000);
    expect(sockets[0]!.closedWith).toBe(4000);
    // The first backoff step is one second: no second attempt yet.
    expect(sockets).toHaveLength(1);
    await clock.advance(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    await clock.advance(10_000);
    // Still silent: the next step is two seconds, not one.
    await clock.advance(1_000);
    expect(sockets).toHaveLength(2);
    client.close();
  });
});

describe("one live socket and sends that throw (#5250)", () => {
  test("a re-entrant connect retires the earlier socket and cancels a pending retry", async () => {
    const { client, sockets, openWithHello } = harness();
    // The host drops the socket: a retry is now scheduled one second out.
    sockets[0]!.readyState = 3;
    sockets[0]!.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    client.connect();
    expect(sockets).toHaveLength(2);
    openWithHello(sockets[1]!);
    // The retry was due in one second; two pass, well inside the idle probe.
    await clock.advance(2_000);
    expect(sockets, "CONNECT_CANCELS_A_PENDING_RECONNECT").toHaveLength(2);
    // Connecting again while open closes the open socket instead of keeping both.
    client.connect();
    expect(sockets).toHaveLength(3);
    expect(sockets[1]!.closedWith, "CONNECT_CLOSES_THE_EARLIER_SOCKET").toBe(1000);
    await Promise.resolve();
    openWithHello(sockets[2]!);
    await clock.advance(2_000);
    expect(sockets, "RETIRED_SOCKET_CLOSE_SCHEDULES_NO_RETRY").toHaveLength(3);
    expect(client.isConnected).toBe(true);
    client.close();
  });

  test("a send that throws returns false and keeps the request's turn for the retry", () => {
    const { client, sockets } = harness();
    sockets[0]!.deliver({
      type: "tool_approval_request",
      toolUseId: "t1",
      toolName: "Write",
      input: {},
      sessionId: "s1",
      turnId: "turn-9",
    });
    sockets[0]!.failSend = true;
    let sent: boolean | undefined;
    expect(() => {
      sent = client.send({ type: "tool_approval", toolUseId: "t1" } as never);
    }, "SEND_NEVER_THROWS").not.toThrow();
    expect(sent, "THROWING_SEND_REPORTS_FAILURE").toBe(false);
    sockets[0]!.failSend = false;
    expect(client.send({ type: "tool_approval", toolUseId: "t1" } as never)).toBe(true);
    expect(sockets[0]!.frames("tool_approval"), "FAILED_SEND_KEEPS_THE_TURN").toEqual([
      { type: "tool_approval", toolUseId: "t1", turnId: "turn-9" },
    ]);
    client.close();
  });

  test("a probe the socket cannot take replaces the socket at once", async () => {
    const { client, sockets, events } = harness();
    sockets[0]!.failSend = true;
    client.checkLiveness();
    expect(sockets, "UNSENDABLE_PROBE_REPLACES_AT_ONCE").toHaveLength(2);
    expect(sockets[0]!.closedWith).toBe(4000);
    expect(events.filter((event) => event.type === "probe")).toEqual([]);
    client.close();
  });
});
