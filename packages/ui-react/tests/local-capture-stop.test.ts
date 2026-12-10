import { afterEach, describe, expect, test } from "bun:test";
import { startLocalCapture, type LocalCaptureStopReason } from "../src/voice/local-capture.ts";

// A recording on the device (#5264): a recorder that never says it stopped
// must not keep the microphone live. A fake recorder and stream, and a clock
// the test moves; no microphone.

// Independent expectation, not imported from the module.
const STOP_TIMEOUT_MS = 3000;

class SilentRecorder extends EventTarget {
  static isTypeSupported(type: string) {
    return type === "audio/webm;codecs=opus";
  }
  state: RecordingState = "inactive";
  stops = 0;
  start() {
    this.state = "recording";
  }
  /** Stops without ever firing `stop`, as a wedged recorder does. */
  stop() {
    this.stops++;
    this.state = "inactive";
  }
}

const saved = (["setTimeout", "clearTimeout"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
afterEach(() => {
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
});

function controlledClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  Object.defineProperty(globalThis, "setTimeout", {
    ...saved[0]![1],
    value: (run: () => void, delay = 0) => {
      timers.set(++seq, { at: now + delay, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...saved[1]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  return {
    pending: () => timers.size,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers])
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
    },
  };
}
const turns = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("local capture stop (#5264)", () => {
  test("a recorder that never fires stop still releases the microphone at the stop deadline, and the recording ends as interrupted", async () => {
    const clock = controlledClock();
    const track = {
      stops: 0,
      stop() {
        this.stops++;
      },
      addEventListener() {},
    };
    const ended: LocalCaptureStopReason[] = [];
    const calls: string[] = [];
    const made: SilentRecorder[] = [];
    class Captured extends SilentRecorder {
      constructor() {
        super();
        made.push(this);
      }
    }
    const capture = await startLocalCapture({
      MediaRecorder: Captured as unknown as typeof MediaRecorder,
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [track] }) as unknown as MediaStream,
      },
      sink: {
        chunk(chunk) {
          calls.push(`chunk ${chunk.index}`);
        },
        end(reason) {
          ended.push(reason);
          calls.push(`end ${reason}`);
        },
      },
    });
    const stopping = capture.stop("user");
    await turns();
    expect(track.stops, "the recorder gets its chance to deliver the last chunk").toBe(0);
    clock.advance(STOP_TIMEOUT_MS - 1);
    await turns();
    expect(track.stops).toBe(0);
    clock.advance(1);
    await turns();
    expect(track.stops, "the microphone is released").toBe(1);
    // Its last chunk may never have come: the recording is not saved in full.
    expect(await stopping, "the recording ends as one cut short").toBe("interrupted");
    expect(await capture.ended).toBe("interrupted");
    expect(ended, "the sink hears it ended cut short").toEqual(["interrupted"]);
    expect(clock.pending(), "no timer is left behind").toBe(0);
    // The recorder hands over its last chunk after all: the sink has ended, and hears nothing more.
    made[0]!.dispatchEvent(
      Object.assign(new Event("dataavailable"), { data: new Blob(["late tail of the song"]) }),
    );
    await turns();
    expect(calls, "nothing reaches the sink after its end").toEqual(["end interrupted"]);
  });

  test("a recorder that fires stop releases the microphone at once, with no deadline left behind", async () => {
    const clock = controlledClock();
    class PromptRecorder extends SilentRecorder {
      override stop() {
        super.stop();
        queueMicrotask(() => this.dispatchEvent(new Event("stop")));
      }
    }
    const track = {
      stops: 0,
      stop() {
        this.stops++;
      },
      addEventListener() {},
    };
    const capture = await startLocalCapture({
      MediaRecorder: PromptRecorder as unknown as typeof MediaRecorder,
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [track] }) as unknown as MediaStream,
      },
      sink: { chunk() {} },
    });
    expect(await capture.stop("user")).toBe("user");
    expect(track.stops).toBe(1);
    expect(clock.pending()).toBe(0);
  });
});
