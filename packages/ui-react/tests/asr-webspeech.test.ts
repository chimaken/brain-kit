import { afterEach, describe, expect, test } from "bun:test";
import { WebSpeechClient } from "../src/voice/asr-webspeech.ts";

// The browser's own recognizer (#5264): once a take ends, nothing the
// recognition reports later reaches it, and the bound on Done's wait goes
// with the wait. A scripted recognizer and a controlled clock; no microphone.

class ScriptedRecognition {
  static last: ScriptedRecognition | undefined;
  lang = "";
  continuous = false;
  interimResults = false;
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    ScriptedRecognition.last = this;
  }
  start() {}
  stop() {}
  abort() {}
  say(text: string, isFinal = true) {
    this.onresult?.({ resultIndex: 0, results: [{ isFinal, 0: { transcript: text } }] });
  }
}

const saved = (["window", "setTimeout", "clearTimeout"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
let timers = new Map<number, () => void>();
function install() {
  timers = new Map();
  let seq = 0;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: { SpeechRecognition: ScriptedRecognition },
  });
  Object.defineProperty(globalThis, "setTimeout", {
    ...saved[1]![1]!,
    value: (run: () => void) => {
      timers.set(++seq, run);
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...saved[2]![1]!,
    value: (id: number) => {
      timers.delete(id);
    },
  });
}
afterEach(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function client() {
  const heard: string[] = [];
  let ends = 0;
  const asr = new WebSpeechClient({
    onEvent: (evt) => {
      heard.push(evt.text);
    },
    onEnd: () => {
      ends++;
    },
  });
  return { asr, heard, ends: () => ends };
}

describe("WebSpeechClient lifecycle (#5264)", () => {
  test("Done that the recognizer answers leaves no timer behind and hears nothing after", async () => {
    install();
    const { asr, heard } = client();
    await asr.start();
    const recognition = ScriptedRecognition.last!;
    recognition.stop = () => {
      recognition.say("Ithaca at last");
      recognition.onend?.();
    };
    await asr.drainAndStop();
    expect(heard, "the last words are kept").toEqual(["Ithaca at last"]);
    expect(timers.size, "the bound on the wait goes with the wait").toBe(0);
    recognition.say("a late word from the suitors");
    expect(heard, "nothing after Done reaches the take").toEqual(["Ithaca at last"]);
    expect([recognition.onresult, recognition.onerror, recognition.onend]).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("a stopped take hears nothing more from its recognition", async () => {
    install();
    const { asr, heard, ends } = client();
    await asr.start();
    const recognition = ScriptedRecognition.last!;
    recognition.say("Row past the Sirens", false);
    asr.stop();
    recognition.say("a late word from the suitors");
    recognition.onend?.();
    expect(heard).toEqual(["Row past the Sirens"]);
    expect(ends()).toBe(0);
    expect([recognition.onresult, recognition.onerror, recognition.onend]).toEqual([
      null,
      null,
      null,
    ]);
  });
});
