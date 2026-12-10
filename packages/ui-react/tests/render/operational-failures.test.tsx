// Operational failures that used to vanish (#5264): an unreadable frame of a
// streamed job, a refused inbox acknowledgement after its optimistic removal,
// and a speech service failing while a silence stop finishes are each
// reported, and the inbox is read again. Hosts, APIs and speech clients are
// the test's; no network or microphone. Queries come from `render()`, never
// `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { ActivityIntent } from "@schlessera/brain-ui-sdk/protocol";
import type { AsrClient, VoiceSessionResponse } from "@schlessera/brain-ui-sdk/client";

import { StreamingPanel } from "../../src/components/quick-actions/streaming-modal.js";
import type { BrainApi } from "../../src/lib/api-client.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { createActivityStore } from "../../src/stores/activity-state.js";
import { useDictation } from "../../src/voice/use-dictation.js";
import { primeDictation } from "../fixtures/dictation-discovery.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const warnDescriptor = Object.getOwnPropertyDescriptor(console, "warn")!;
const timerDescriptors = (["setTimeout", "clearTimeout"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  Object.defineProperty(console, "warn", warnDescriptor);
  for (const [key, descriptor] of timerDescriptors)
    Object.defineProperty(globalThis, key, descriptor);
});

function captureWarnings(): unknown[][] {
  const warnings: unknown[][] = [];
  Object.defineProperty(console, "warn", {
    ...warnDescriptor,
    value: (...args: unknown[]) => {
      warnings.push(args);
    },
  });
  return warnings;
}
const turns = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test("a streamed job's unreadable frame is reported and skipped; the job still finishes", async () => {
  const warnings = captureWarnings();
  const body =
    'data: {not json\n\ndata: {"text":"Ithaca sighted"}\n\ndata: {"type":"done","success":true}\n\n';
  const root = createBrainUiRoot({
    storage: null,
    request: async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  roots.push(root);
  const view = render(
    <BrainUiProvider root={root}>
      <StreamingPanel open onClose={() => {}} title="Sync the voyage log" endpoint="/sync" />
    </BrainUiProvider>,
  );
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.container.textContent, "the readable frames still arrive").toContain(
    "Ithaca sighted",
  );
  expect(
    warnings.map((w) => String(w[0])),
    "the unreadable one is reported once",
  ).toEqual(["[quick-actions] Skipped a progress frame that could not be read:"]);
});

test("a refused inbox acknowledgement is reported and the inbox is read again", async () => {
  const warnings = captureWarnings();
  const intent: ActivityIntent = {
    id: 7,
    runId: "run-cyclops",
    spanId: null,
    kind: "failure",
    tag: "cave",
    title: "The cave run failed",
    body: "Polyphemus blocked the door.",
    status: "sent",
    acknowledged: false,
    createdAt: Date.UTC(2026, 6, 12),
  };
  let reads = 0;
  const api = {
    activityInbox: async () => {
      reads++;
      return { intents: [intent] };
    },
    activityInboxAck: async () => {
      throw new Error("503 Service Unavailable");
    },
    activityInboxAckAll: async () => {
      throw new Error("503 Service Unavailable");
    },
  } as unknown as BrainApi;
  const store = createActivityStore({
    api,
    apiBase: () => "",
    request: async () => new Response(null, { status: 404 }),
    storage: () => null,
    storageKey: (key) => key,
    watchSignIn: () => () => false,
  });
  try {
    await store.getState().loadInbox();
    expect(store.getState().inbox).toEqual([intent]);
    await store.getState().acknowledgeIntent(intent.id);
    await turns();
    expect(warnings.map((w) => String(w[0]))).toEqual([
      "[activity] Acknowledging an inbox item failed:",
    ]);
    expect(reads, "the inbox is read again at once").toBe(2);
    expect(store.getState().inbox, "the item the host still holds is back").toEqual([intent]);
    await store.getState().acknowledgeAllIntents();
    await turns();
    expect(warnings.map((w) => String(w[0])).at(-1)).toBe(
      "[activity] Acknowledging the inbox failed:",
    );
    expect(store.getState().inbox).toEqual([intent]);
  } finally {
    store.dispose();
  }
});

test("a silence stop whose speech service fails while finishing reports it, and keeps what was heard", async () => {
  const warnings = captureWarnings();
  const session: VoiceSessionResponse = {
    providerId: "fake",
    url: "",
    expiresAt: Date.now() + 60_000,
    capabilities: { streaming: true, interimResults: true, keyterms: false, endpointing: false },
  };
  class FailingDrain implements AsrClient {
    async start() {}
    stop() {}
    async drainAndStop() {
      throw new Error("The speech service closed while finishing.");
    }
  }
  const root = createBrainUiRoot({
    storage: null,
    api: {
      voiceSession: async () => session,
      voiceOverrides: async () => ({ overrides: [] }),
    } as unknown as BrainApi,
  });
  roots.push(root);
  primeDictation(root, "fake");
  root.asr.register("fake", () => new FailingDrain());
  // Only the silence stop's timer runs; it is fired by hand.
  const timers = new Map<number, { delay: number; run: () => void }>();
  let seq = 0;
  Object.defineProperty(globalThis, "setTimeout", {
    ...timerDescriptors[0]![1],
    value: (run: () => void, delay = 0) => {
      timers.set(++seq, { delay, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...timerDescriptors[1]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  const hook = renderHook(() => useDictation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <BrainUiProvider root={root}>{children}</BrainUiProvider>
    ),
  });
  await act(async () => {
    await hook.result.current.start();
  });
  act(() => {
    root.stores.voice.getState().appendFinal("Bind me to the mast.");
  });
  // The longest pending timer is the silence stop.
  const silence = [...timers.values()].sort((a, b) => b.delay - a.delay)[0]!;
  await act(async () => {
    silence.run();
    await turns();
  });
  expect(root.stores.voice.getState().reviewText, "what was heard is kept for review").toContain(
    "Bind me to the mast.",
  );
  expect(
    warnings.map((w) => String(w[0])),
    "the failure is reported",
  ).toContain(
    "[voice] Dictation stopped after silence, but the speech service failed while finishing:",
  );
});

test("an inbox that cannot be read is reported once per outage, not on every poll (#5264)", async () => {
  const warnings = captureWarnings();
  let up = false;
  const api = {
    activityInbox: async () => {
      if (!up) throw new Error("503 Service Unavailable");
      return { intents: [] };
    },
  } as unknown as BrainApi;
  const store = createActivityStore({
    api,
    apiBase: () => "",
    request: async () => new Response(null, { status: 404 }),
    storage: () => null,
    storageKey: (key) => key,
    watchSignIn: () => () => false,
  });
  try {
    await store.getState().loadInbox();
    await store.getState().loadInbox();
    expect(
      warnings.map((w) => String(w[0])),
      "two failed reads, one report",
    ).toEqual(["[activity] Reading the inbox failed:"]);
    up = true;
    await store.getState().loadInbox();
    up = false;
    await store.getState().loadInbox();
    expect(warnings, "a new outage is reported again").toHaveLength(2);
  } finally {
    store.dispose();
  }
});
