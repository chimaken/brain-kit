import { afterEach, describe, expect, test } from "bun:test";
import { CONVERSATION_LIMITS, type ClientMessage, type ConversationCapabilities, type ConversationProfile } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { createConversationClient } from "../src/voice/conversation-client.js";

// The live conversation's endpoint timers (#5264): two utterances ended
// close together leave one finalization timer, and stopping the microphone
// leaves none. The real capture path runs against a fake microphone, audio
// context and worklet, under a clock the test moves. Odysseus fixtures only.

const CAPS: ConversationCapabilities = {
  nonblockingWork: "supported", manualEndpoint: "supported", finalTranscript: "unproven", remoteOutputCancelAck: "unproven",
  exactPermissionSpeech: "unproven", echoIsolatedInput: "unproven", outputWordAlignment: "unproven",
};
const PROFILE: ConversationProfile = {
  providerId: "gpt-live", capabilities: CAPS,
  disclosure: { voiceService: "Odysseus voice fixture", destinations: ["Audio and transcripts: fixture voice API."] },
};
// Independent expectations, not imported from the client.
const SILENCE_MS = 700;
const FINALIZATION_MS = 2000;

const restores: Array<() => void> = [];
const roots: BrainUiRoot[] = [];
function replaceGlobal(key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  restores.push(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
}
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
  for (const restore of restores.splice(0).reverse()) restore();
});

function fakeAudio() {
  const nodes: Array<{ port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(): void } }> = [];
  class FakeAudioContext {
    sampleRate = 24000;
    state = "running";
    currentTime = 0;
    destination = {};
    onstatechange: (() => void) | null = null;
    audioWorklet = { addModule: async () => undefined };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage() {} };
    constructor() { nodes.push(this); }
    disconnect() {}
  }
  const track = { stop() {}, addEventListener() {} };
  replaceGlobal("AudioContext", FakeAudioContext);
  replaceGlobal("AudioWorkletNode", FakeWorkletNode);
  replaceGlobal("document", Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible" }));
  replaceGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  /** One loud worklet block: the reader is speaking. */
  const speak = () => nodes.at(-1)!.port.onmessage?.({ data: new Float32Array(2400).fill(0.3) });
  return { nodes, speak };
}

function controlledClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; delay: number; run: () => void }>();
  replaceGlobal("setTimeout", (run: () => void, delay = 0) => { timers.set(++seq, { at: now + delay, delay, run }); return seq; });
  replaceGlobal("clearTimeout", (id: number) => { timers.delete(id); });
  return {
    waiting: (delay: number) => [...timers.values()].filter((t) => t.delay === delay).length,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].run();
      }
      now = end;
    },
  };
}
const turns = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe("live conversation endpoint timers (#5264)", () => {
  test("two utterances ended close together leave one finalization timer, and muting leaves none", async () => {
    const audio = fakeAudio();
    const clock = controlledClock();
    const root = createBrainUiRoot({ storage: null });
    roots.push(root);
    root.stores.connection.getState().setWsStatus("connected");
    const sent: ClientMessage[] = [];
    const client = createConversationClient(root, (message) => { sent.push(message); return true; }, () => false);
    restores.push(() => client.dispose());
    client.frame({ type: "server_hello", protocolRev: 5, principalKey: "odysseus", capabilities: { liveConversation: true, conversationPause: true }, conversationProfile: PROFILE });
    client.enter();
    client.start();
    await turns();
    const start = sent.find((m) => m.type === "conversation_start");
    const requestId = start?.type === "conversation_start" ? start.requestId : undefined;
    client.receive({ type: "conversation_opened", conversationId: "ithaca-voice", epoch: 1, requestId, providerId: PROFILE.providerId, capabilities: CAPS, disclosure: PROFILE.disclosure, limits: { ...CONVERSATION_LIMITS }, resync: { work: 0, outputs: 0 } });
    client.receive({ type: "conversation_event", conversationId: "ithaca-voice", epoch: 1, event: { kind: "ready", input: { encoding: "pcm16", channels: 1, sampleRate: 24000 }, output: { encoding: "pcm16", channels: 1, sampleRate: 24000 } } });
    await turns();
    expect(client.state.getState().micOn, "the microphone is on").toBe(true);

    const endpoints = () => sent.filter((m) => m.type === "conversation_endpoint").length;
    audio.speak();
    clock.advance(SILENCE_MS);
    expect(endpoints(), "the first utterance ends").toBe(1);
    expect(clock.waiting(FINALIZATION_MS)).toBe(1);
    // The reader speaks again within the first one's window.
    clock.advance(FINALIZATION_MS / 4);
    audio.speak();
    clock.advance(SILENCE_MS);
    expect(endpoints(), "the second utterance ends").toBe(2);
    expect(clock.waiting(FINALIZATION_MS), "one finalization timer, the latest").toBe(1);

    client.mute();
    expect(clock.waiting(FINALIZATION_MS), "muting clears it").toBe(0);
  });
});
