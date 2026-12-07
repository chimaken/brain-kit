import { afterEach, describe, expect, test } from "bun:test";
import type { ConversationPlayback } from "@schlessera/brain-ui-sdk/protocol";
import { createConversationPlayback } from "../src/voice/conversation-pcm.ts";

// The live conversation's playback queue (#5264) against a fake AudioContext:
// nothing it is asked to do throws at its caller, and a source that will not
// stop never leaves the rest playing. Odysseus fixtures only; no audio device.

type FakeSource = {
  onended: (() => void) | null;
  started: number[];
  stopped: number;
  disconnected: number;
  refuseStop: boolean;
  buffer: unknown;
  connect(): void;
  start(at: number): void;
  stop(): void;
  disconnect(): void;
};

let contexts: FakeContext[] = [];
class FakeContext {
  state: AudioContextState = "running";
  currentTime = 0;
  destination = {};
  onstatechange: (() => void) | null = null;
  sources: FakeSource[] = [];
  resumeResult: () => Promise<void> = async () => undefined;
  closeResult: () => Promise<void> = async () => undefined;
  constructor() {
    contexts.push(this);
  }
  resume() {
    return this.resumeResult();
  }
  close() {
    return this.closeResult();
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return { duration: length / sampleRate, getChannelData: () => data };
  }
  createBufferSource(): FakeSource {
    const source: FakeSource = {
      onended: null,
      started: [],
      stopped: 0,
      disconnected: 0,
      refuseStop: false,
      buffer: null,
      connect() {},
      start(at) {
        this.started.push(at);
      },
      stop() {
        this.stopped++;
        if (this.refuseStop)
          throw new DOMException("The source was already stopped.", "InvalidStateError");
      },
      disconnect() {
        this.disconnected++;
      },
    };
    this.sources.push(source);
    return source;
  }
}

const descriptor = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
function install() {
  contexts = [];
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    writable: true,
    value: FakeContext,
  });
}
afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, "AudioContext", descriptor);
  else Reflect.deleteProperty(globalThis, "AudioContext");
});

/** `seconds` of audible PCM16 at `rate`. */
function speech(seconds: number, rate = 8000): Uint8Array {
  const bytes = new Uint8Array(seconds * rate * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < bytes.length / 2; i++) view.setInt16(i * 2, 1200, true);
  return bytes;
}
const FORMAT = { encoding: "pcm16", channels: 1, sampleRate: 8000 } as const;

function playback() {
  const reports: Array<[string, ConversationPlayback]> = [];
  let full = 0;
  const queue = createConversationPlayback(
    (id, state) => reports.push([id, state]),
    () => {},
    () => {
      full++;
    },
  );
  return { queue, reports, full: () => full };
}

describe("conversation playback (#5264)", () => {
  test("opening the floor over more audio than may be scheduled reports a full queue instead of throwing", () => {
    install();
    const { queue, reports, full } = playback();
    // Held while the reader speaks: nothing is scheduled yet.
    queue.enqueue("penelope-1", speech(50), FORMAT);
    queue.enqueue("penelope-2", speech(50), FORMAT);
    expect(() => queue.quiet(true), "the floor opens without throwing").not.toThrow();
    expect(full(), "the owner hears the queue is full once").toBe(1);
    expect(contexts[0]!.sources, "only the audio that fits is scheduled").toHaveLength(1);
    // The chunk that did not fit is still the queue's: a cut reports it.
    queue.cut();
    expect(reports.map(([id]) => id).sort()).toEqual(["penelope-1", "penelope-2"]);
  });

  test("a flush stops every source even when one refuses to stop, and reports each output once", () => {
    install();
    const { queue, reports } = playback();
    queue.quiet(true);
    queue.enqueue("telemachus-1", speech(1), FORMAT);
    queue.enqueue("telemachus-2", speech(1), FORMAT);
    queue.enqueue("telemachus-3", speech(1), FORMAT);
    const sources = contexts[0]!.sources;
    expect(sources).toHaveLength(3);
    sources[0]!.refuseStop = true;
    expect(
      () => queue.flush(),
      "a source that already stopped does not abort the flush",
    ).not.toThrow();
    expect(
      sources.map((s) => s.stopped),
      "every source is told to stop",
    ).toEqual([1, 1, 1]);
    expect(
      sources.map((s) => s.disconnected),
      "every source is disconnected",
    ).toEqual([1, 1, 1]);
    expect(reports.map(([id]) => id).sort(), "every output is reported").toEqual([
      "telemachus-1",
      "telemachus-2",
      "telemachus-3",
    ]);
    expect(queue.pending(), "nothing is left playing").toBe(false);
  });

  test("a context the browser refuses to resume or close leaves no rejection unhandled", async () => {
    install();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      const { queue } = playback();
      queue.quiet(true);
      queue.enqueue("argos-1", new Uint8Array(0), FORMAT);
      const context = contexts[0]!;
      context.resumeResult = () =>
        Promise.reject(new DOMException("Resume was not allowed.", "NotAllowedError"));
      context.closeResult = () =>
        Promise.reject(new DOMException("The context is closing.", "InvalidStateError"));
      queue.enqueue("argos-2", speech(1), FORMAT);
      queue.dispose();
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled, "no refusal escapes").toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});
