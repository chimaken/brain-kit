// Render test for the history operation's receipt poll (#5264): while a
// revert is waiting or applying, the receipt is read every half second, and
// a slow read is waited for, never overtaken by the next tick's. The root's
// API is the test's; intervals are a clock the test moves. Queries come from
// `render()`, never `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type { TurnRevertReceipt } from "@schlessera/brain-ui-sdk/protocol";

import { useTurnRevert } from "../../src/components/chat/use-turn-revert.js";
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

// Independent expectation, not imported from the hook.
const POLL_MS = 500;

function intervals() {
  const running = new Map<number, () => void>();
  let seq = 0;
  Object.defineProperty(globalThis, "setInterval", {
    ...saved[0]![1],
    value: (run: () => void) => {
      running.set(++seq, run);
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    ...saved[1]![1],
    value: (id: number) => {
      running.delete(id);
    },
  });
  return {
    tick: () => {
      for (const run of [...running.values()]) act(() => run());
    },
  };
}

const WAITING: TurnRevertReceipt = {
  id: "op-ithaca",
  sourceTurnId: "turn-raft",
  journalTurnId: "revert_op-ithaca",
  action: "revert",
  state: "waiting",
  undoAvailable: false,
  paths: [],
  error: null,
};

function Harness() {
  const revert = useTurnRevert("odysseus-ithaca", "turn-raft", true, true, () => null);
  return <>{revert.controls}</>;
}

test("a slow receipt read is never overtaken: one read is out at a time", async () => {
  const clock = intervals();
  const root = createBrainUiRoot({ storage: null });
  roots.push(root);
  const reads: Array<(receipt: TurnRevertReceipt) => void> = [];
  Object.assign(root.api, {
    turnRevertPlan: async () => ({ turnId: "turn-raft", action: "revert", paths: [] }),
    turnRevertLatest: async () => ({ receipt: WAITING }),
    turnRevertReceipt: () =>
      new Promise<TurnRevertReceipt>((resolve) => {
        reads.push(resolve);
      }),
  });
  const view = render(
    <BrainUiProvider root={root}>
      <Harness />
    </BrainUiProvider>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(
    view.container.querySelector("[data-revert-receipt]")?.getAttribute("data-revert-receipt"),
    "the waiting receipt is shown",
  ).toBe("waiting");
  for (let i = 0; i < 4; i++) clock.tick();
  expect(
    reads,
    `four ${POLL_MS} ms ticks with the first read still out make one read`,
  ).toHaveLength(1);
  // The slow read answers with the same state, so the poll's effect is not re-run: the next tick reads again only because the answer released the guard.
  await act(async () => {
    reads[0]!({ ...WAITING });
    await Promise.resolve();
    await Promise.resolve();
  });
  clock.tick();
  expect(reads, "the answered read releases the guard").toHaveLength(2);
});
