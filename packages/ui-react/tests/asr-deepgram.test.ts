import { describe, test, expect, afterEach } from "bun:test";
import { DeepgramClient } from "../src/voice/asr-deepgram";

/**
 * The browser cannot set an Authorization header on a WebSocket, so Deepgram
 * credentials ride the sec-websocket-protocol header — and the scheme word has
 * to match the credential type. The server mints a short-lived
 * `/v1/auth/grant` access token, which Deepgram only accepts as `bearer`;
 * sending it as `token` (the raw-API-key scheme) fails the handshake with no
 * 101 and a 1002 close, which surfaced as a mic sheet that opened and
 * immediately closed again.
 */

interface FakeSocket {
  url: string;
  protocols: string[] | undefined;
  readyState: number;
  send: (data: unknown) => void;
  close: () => void;
  onopen: (() => void) | null;
  onmessage: ((evt: { data: string }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
}

const GLOBALS = ["WebSocket", "MediaRecorder", "navigator"] as const;
let originals: Array<readonly [string, PropertyDescriptor | undefined]> = [];

/** Install just enough of the browser to get `start()` to the socket. */
function stubBrowser(): { sockets: FakeSocket[] } {
  originals = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const sockets: FakeSocket[] = [];

  class FakeWebSocket implements FakeSocket {
    static OPEN = 1;
    url: string;
    protocols: string[] | undefined;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((evt: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string, protocols?: string[]) {
      this.url = url;
      this.protocols = protocols;
      sockets.push(this);
    }
    send() {}
    close() {}
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket });

  class FakeMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    ondataavailable: unknown = null;
    start() {}
    stop() {}
    state = "recording";
  }
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, writable: true, value: FakeMediaRecorder });

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [] }),
      },
    },
  });

  return { sockets };
}

afterEach(() => {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originals = [];
});

describe("DeepgramClient handshake", () => {
  test("presents the minted token with the `bearer` scheme, not `token`", async () => {
    const { sockets } = stubBrowser();
    const client = new DeepgramClient({
      url: "wss://api.deepgram.com/v1/listen?model=nova-3",
      token: "minted-grant-token",
      onEvent: () => {},
    });

    await client.start();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.protocols).toEqual(["bearer", "minted-grant-token"]);
    // `token` is the raw-API-key scheme — the server never hands one out.
    expect(sockets[0]!.protocols?.[0]).not.toBe("token");
  });

  test("connects to the server-supplied URL verbatim", async () => {
    const { sockets } = stubBrowser();
    const url =
      "wss://api.deepgram.com/v1/listen?model=nova-3&keyterm=Brainform";
    const client = new DeepgramClient({ url, token: "t", onEvent: () => {} });

    await client.start();

    expect(sockets[0]!.url).toBe(url);
  });
});

describe("DeepgramClient drainAndStop (#5143)", () => {
  function stubDrainBrowser(options: { asyncTailChunk?: Blob } = {}) {
    originals = GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    const sockets: Array<FakeSocket & { sent: unknown[]; closed: boolean }> = [];
    const recorders: Array<{
      state: string;
      ondataavailable: ((evt: { data: Blob }) => void) | null;
      onstop: (() => void) | null;
      stopCalls: number;
      emitStop: () => void;
    }> = [];

    class FakeWebSocket implements FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      protocols: string[] | undefined;
      readyState = FakeWebSocket.OPEN;
      sent: unknown[] = [];
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((evt: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      private listeners = new Map<string, Set<() => void>>();
      constructor(url: string, protocols?: string[]) {
        this.url = url;
        this.protocols = protocols;
        sockets.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
      }
      send(data: unknown) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = FakeWebSocket.CLOSED;
      }
      triggerClose() {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.();
        for (const fn of [...(this.listeners.get("close") ?? [])]) fn();
      }
    }
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket });

    class FakeMediaRecorder {
      static isTypeSupported() {
        return true;
      }
      state = "inactive";
      ondataavailable: ((evt: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      stopCalls = 0;
      private listeners = new Map<string, Set<() => void>>();
      constructor() {
        recorders.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.stopCalls++;
        if (this.state === "inactive") return;
        this.state = "inactive";
        if (options.asyncTailChunk) {
          const tail = options.asyncTailChunk;
          setTimeout(() => {
            this.ondataavailable?.({ data: tail });
            this.emitStop();
          }, 15);
        } else {
          queueMicrotask(() => this.emitStop());
        }
      }
      emitStop() {
        this.onstop?.();
        for (const fn of [...(this.listeners.get("stop") ?? [])]) fn();
      }
    }
    Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, writable: true, value: FakeMediaRecorder });

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
        },
      },
    });

    return { sockets: sockets as Array<FakeWebSocket>, recorders };
  }

  test("flushes MediaRecorder's async final audio chunk before Finalize and CloseStream", async () => {
    const tailChunk = new Blob(["tail-audio-ithaca"], { type: "audio/webm" });
    const { sockets } = stubDrainBrowser({ asyncTailChunk: tailChunk });
    const client = new DeepgramClient({
      url: "wss://api.deepgram.com/v1/listen?model=nova-3",
      token: "minted-grant-token",
      onEvent: () => {},
    });

    await client.start();
    const ws = sockets[0]!;
    const drain = client.drainAndStop(500);
    // Reply with Deepgram Metadata once CloseStream arrives so drain finishes cleanly.
    const poll = setInterval(() => {
      if (ws.sent.some(m => m === JSON.stringify({ type: "CloseStream" }))) {
        clearInterval(poll);
        ws.onmessage?.({ data: JSON.stringify({ type: "Metadata" }) });
      }
    }, 5);
    await drain;
    clearInterval(poll);

    const tailIndex = ws.sent.indexOf(tailChunk);
    const finalizeIndex = ws.sent.indexOf(JSON.stringify({ type: "Finalize" }));
    const closeStreamIndex = ws.sent.indexOf(JSON.stringify({ type: "CloseStream" }));

    expect(tailIndex, "TAIL_CHUNK_WAS_SENT").toBeGreaterThanOrEqual(0);
    expect(finalizeIndex, "FINALIZE_WAS_SENT").toBeGreaterThan(tailIndex);
    expect(closeStreamIndex, "CLOSE_STREAM_AFTER_FINALIZE").toBeGreaterThan(finalizeIndex);
  });

  test("resolves drainAndStop immediately when the WebSocket closes mid-drain instead of waiting maxWaitMs", async () => {
    const { sockets } = stubDrainBrowser();
    const client = new DeepgramClient({
      url: "wss://api.deepgram.com/v1/listen?model=nova-3",
      token: "minted-grant-token",
      onEvent: () => {},
    });

    await client.start();
    const ws = sockets[0]!;
    const startedAt = Date.now();
    const drain = client.drainAndStop(2000);

    // Wait a tick until Finalize/CloseStream have been sent and drain is awaiting Metadata,
    // then close the socket without ever sending Metadata.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ws.sent).toContain(JSON.stringify({ type: "CloseStream" }));
    ws.triggerClose();

    await drain;
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs, "DRAIN_SETTLED_ON_SOCKET_CLOSE_WITHOUT_WAITING_MAX_WAIT").toBeLessThan(500);
  });
});
