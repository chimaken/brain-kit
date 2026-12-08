// Render test for the recordings tray's transcription poll (#5264): every
// sync reads all of a store's transcriptions, so however many rows are
// transcribing, one two-second poll serves them, and it stops with the last.
// The store is the test's; intervals are recorded, not run. Queries come
// from `render()`, never `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";

import { RecordingItem } from "../../src/components/voice/recordings-tray.js";
import type { Recording, RecordingStore } from "../../src/lib/recordings.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const saved = (["setInterval", "clearInterval"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
});

// Independent expectation, not imported from the tray.
const POLL_MS = 2000;

function row(id: string): Recording {
  return {
    id,
    partition: "unassigned",
    state: "transcribing",
    createdAt: Date.UTC(2026, 6, 12, 9, 0),
    mime: "audio/webm;codecs=opus",
    durationMs: 12_000,
    bytes: 48_000,
    savedThroughMs: 12_000,
    contentHash: `hash-${id}`,
    chunkCount: 12,
  };
}

test("three transcribing rows share one poll, which stops with the last of them", () => {
  const polls = new Map<number, { every: number; run: () => void }>();
  let seq = 0;
  Object.defineProperty(globalThis, "setInterval", {
    ...saved[0]![1],
    value: (run: () => void, every = 0) => {
      polls.set(++seq, { every, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    ...saved[1]![1],
    value: (id: number) => {
      polls.delete(id);
    },
  });
  const root = createBrainUiRoot({ storage: null });
  roots.push(root);
  let syncs = 0;
  const store = {
    syncTranscriptions: async () => {
      syncs++;
    },
    subscribe: () => () => {},
  } as unknown as RecordingStore;
  const item = (id: string) => (
    <RecordingItem
      key={id}
      row={row(id)}
      offline={false}
      store={store}
      onDiscard={async () => {}}
      onAccepted={() => {}}
    />
  );
  const view = render(
    <BrainUiProvider root={root}>{["ithaca", "aeaea", "ogygia"].map(item)}</BrainUiProvider>,
  );
  const running = () => [...polls.values()].filter((poll) => poll.every === POLL_MS);
  expect(running(), "one poll for three rows").toHaveLength(1);
  // The one poll reads this store's transcriptions once a beat, for all three rows.
  const before = syncs;
  running()[0]!.run();
  expect(syncs - before, "each beat syncs the store once").toBe(1);
  view.rerender(<BrainUiProvider root={root}>{["ithaca"].map(item)}</BrainUiProvider>);
  expect(running(), "the poll stays while a row waits on it").toHaveLength(1);
  view.unmount();
  expect(running(), "and stops with the last").toHaveLength(0);
});
