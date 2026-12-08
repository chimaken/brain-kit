import { afterEach, describe, expect, test } from "bun:test";
import {
  CONVERSATION_LIMITS,
  type ClientMessage,
  type ConversationCapabilities,
  type ConversationProfile,
} from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { createConversationClient } from "../src/voice/conversation-client.js";

// The live conversation's endpoint timers (#5264): two utterances ended
// close together leave one finalization timer, and stopping the microphone
// leaves none. The real capture path runs against a fake microphone, audio
// context and worklet, under a clock the test moves. Odysseus fixtures only.

const CAPS: ConversationCapabilities = {
  nonblockingWork: "supported",
  manualEndpoint: "supported",
  finalTranscript: "unproven",
  remoteOutputCancelAck: "unproven",
  exactPermissionSpeech: "unproven",
  echoIsolatedInput: "unproven",
  outputWordAlignment: "unproven",
};
const PROFILE: ConversationProfile = {
  providerId: "gpt-live",
  capabilities: CAPS,
  disclosure: {
    voiceService: "Odysseus voice fixture",
    destinations: ["Audio and transcripts: fixture voice API."],
  },
};
// Independent expectations, not imported from the client.
const SILENCE_MS = 700;
const FINALIZATION_MS = 2000;

const restores: Array<() => void> = [];
const roots: BrainUiRoot[] = [];
function replaceOn(target: object, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  restores.push(() => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  });
}
const replaceGlobal = (key: string, value: unknown) => replaceOn(globalThis, key, value);
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
  for (const restore of restores.splice(0).reverse()) restore();
});

function fakeAudio() {
  const nodes: Array<{
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(): void };
  }> = [];
  class FakeAudioContext {
    sampleRate = 24000;
    state = "running";
    currentTime = 0;
    destination = {};
    onstatechange: (() => void) | null = null;
    audioWorklet = { addModule: async () => undefined };
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    // Reply audio: scheduled, never played, on a clock that does not move.
    createBuffer(_channels: number, length: number, sampleRate: number) {
      const data = new Float32Array(length);
      return { duration: length / sampleRate, getChannelData: () => data };
    }
    createBufferSource() {
      return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }
  class FakeWorkletNode {
    port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage() {} };
    constructor() {
      nodes.push(this);
    }
    disconnect() {}
  }
  const track = { stop() {}, addEventListener() {} };
  replaceGlobal("AudioContext", FakeAudioContext);
  replaceGlobal("AudioWorkletNode", FakeWorkletNode);
  replaceGlobal(
    "document",
    Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible" }),
  );
  replaceGlobal("navigator", {
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    },
  });
  /** One loud worklet block: the reader is speaking. */
  const speak = () => nodes.at(-1)!.port.onmessage?.({ data: new Float32Array(2400).fill(0.3) });
  return { nodes, speak };
}

function controlledClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; delay: number; run: () => void }>();
  replaceGlobal("setTimeout", (run: () => void, delay = 0) => {
    timers.set(++seq, { at: now + delay, delay, run });
    return seq;
  });
  replaceGlobal("clearTimeout", (id: number) => {
    timers.delete(id);
  });
  replaceOn(performance, "now", () => now);
  return {
    waiting: (delay: number) => [...timers.values()].filter((t) => t.delay === delay).length,
    /** Finalization timers still to fire: one armed for the earliest deadline, whatever its remaining delay. */
    finalizing: () =>
      [...timers.values()].filter((t) => t.delay > SILENCE_MS && t.delay <= FINALIZATION_MS).length,
    /** The delay each finalization timer was armed with. */
    finalizingDelays: () =>
      [...timers.values()]
        .filter((t) => t.delay > SILENCE_MS && t.delay <= FINALIZATION_MS)
        .map((t) => t.delay),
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
const turns = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

/** A live conversation on the real capture path, its microphone on. */
async function liveConversation(caps: ConversationCapabilities = CAPS) {
  const audio = fakeAudio();
  const clock = controlledClock();
  const root = createBrainUiRoot({ storage: null });
  roots.push(root);
  root.stores.connection.getState().setWsStatus("connected");
  const sent: ClientMessage[] = [];
  const client = createConversationClient(
    root,
    (message) => {
      sent.push(message);
      return true;
    },
    () => false,
  );
  restores.push(() => client.dispose());
  client.frame({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "odysseus",
    capabilities: { liveConversation: true, conversationPause: true },
    conversationProfile: { ...PROFILE, capabilities: caps },
  });
  client.enter();
  client.start();
  await turns();
  const start = sent.find((m) => m.type === "conversation_start");
  const requestId = start?.type === "conversation_start" ? start.requestId : undefined;
  client.receive({
    type: "conversation_opened",
    conversationId: "ithaca-voice",
    epoch: 1,
    requestId,
    providerId: PROFILE.providerId,
    capabilities: caps,
    disclosure: PROFILE.disclosure,
    limits: { ...CONVERSATION_LIMITS },
    resync: { work: 0, outputs: 0 },
  });
  client.receive({
    type: "conversation_event",
    conversationId: "ithaca-voice",
    epoch: 1,
    event: {
      kind: "ready",
      input: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
      output: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
    },
  });
  await turns();
  expect(client.state.getState().micOn, "the microphone is on").toBe(true);
  const endpoints = () =>
    sent.filter(
      (m): m is Extract<ClientMessage, { type: "conversation_endpoint" }> =>
        m.type === "conversation_endpoint",
    );
  /** The provider's final, certain transcript of the last ended utterance. */
  const final = (text: string) =>
    client.receive({
      type: "conversation_event",
      conversationId: "ithaca-voice",
      epoch: 1,
      event: {
        kind: "input_fragment",
        utteranceId: endpoints().at(-1)!.utteranceId,
        sequence: 0,
        text,
        finalization: "final",
        certainty: "known",
        origin: "user",
        confidence: 0.95,
      },
    });
  return { audio, clock, client, sent, endpoints, final };
}

describe("live conversation endpoint timers (#5264)", () => {
  test("two utterances ended close together leave one finalization timer, and muting leaves none", async () => {
    const { audio, clock, client, endpoints } = await liveConversation();
    audio.speak();
    clock.advance(SILENCE_MS);
    expect(endpoints(), "the first utterance ends").toHaveLength(1);
    expect(clock.finalizing()).toBe(1);
    // The reader speaks again within the first one's window.
    clock.advance(FINALIZATION_MS / 4);
    audio.speak();
    clock.advance(SILENCE_MS);
    expect(endpoints(), "the second utterance ends").toHaveLength(2);
    expect(clock.finalizing(), "one finalization timer serves both").toBe(1);
    // The first deadline passes: the timer re-arms for the second.
    clock.advance(FINALIZATION_MS - SILENCE_MS - FINALIZATION_MS / 4);
    expect(clock.finalizing(), "re-armed for the second deadline").toBe(1);
    client.mute();
    expect(clock.finalizing(), "muting clears it").toBe(0);
    // Nothing from before the mute is left waiting: the next utterance has its own full window.
    client.resume();
    await turns();
    audio.speak();
    clock.advance(SILENCE_MS);
    expect(endpoints(), "an utterance after the mute ends").toHaveLength(3);
    expect(clock.finalizingDelays(), "armed for its own two seconds").toEqual([FINALIZATION_MS]);
  });

  test("an earlier utterance's window is not cut short: a short second utterance still sends itself (#5264)", async () => {
    const { audio, clock, sent, final } = await liveConversation({
      ...CAPS,
      finalTranscript: "supported",
    });
    audio.speak();
    clock.advance(SILENCE_MS);
    final("Bind me to the mast.");
    // The reader speaks again before the first send goes, and stops.
    clock.advance(200);
    audio.speak();
    clock.advance(SILENCE_MS);
    final("Bind me to the mast and do not untie me.");
    clock.advance(500);
    expect(
      sent.filter((m) => m.type === "conversation_commit"),
      "the second, certain utterance is sent after its hold",
    ).toHaveLength(1);
  });

  test("the first window's deadline settles only that utterance: one still inside its own window can still send itself (#5264)", async () => {
    const { audio, clock, sent, final } = await liveConversation({
      ...CAPS,
      finalTranscript: "supported",
    });
    // A first utterance the provider never transcribes.
    audio.speak();
    clock.advance(SILENCE_MS);
    clock.advance(200);
    audio.speak();
    clock.advance(SILENCE_MS);
    // Past the first utterance's deadline, inside the second's.
    clock.advance(FINALIZATION_MS - SILENCE_MS - 200 + 100);
    final("Steer clear of Scylla.");
    clock.advance(500);
    expect(
      sent.filter((m) => m.type === "conversation_commit"),
      "the second is sent within its own window",
    ).toHaveLength(1);
  });
});

describe("live conversation playback (#5264)", () => {
  test("more reply audio than may be scheduled stops speech as lost, instead of stalling or throwing", async () => {
    const { client, sent } = await liveConversation();
    // 64 KiB chunks (the frame limit) at 24 kHz are about 1.4 s each: 60 of them pass 80 s.
    const chunk = btoa(String.fromCharCode(...new Uint8Array(65_536).fill(7)));
    for (let sequence = 0; sequence < 60; sequence++) {
      client.receive({
        type: "conversation_event",
        conversationId: "ithaca-voice",
        epoch: 1,
        event: {
          kind: "audio",
          outputId: "siren-song",
          sequence,
          format: { encoding: "pcm16", channels: 1, sampleRate: 24000 },
          pcm: chunk,
        },
      });
    }
    await turns();
    expect(
      sent.filter((m) => m.type === "conversation_stop"),
      "the conversation stops",
    ).toHaveLength(1);
    expect(client.state.getState().connection, "and says speech was lost").toBe("Speech lost");
    expect(client.state.getState().micOn).toBe(false);
  });
});
