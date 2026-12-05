// Render test for the shared clock (#5264): one interval serves every
// `useNow` consumer at the finest cadence any of them asked for, so a
// once-a-minute row mounted first never slows a once-a-second label, and the
// minute row still ticks once a minute. Intervals and `Date.now` are a clock
// the test moves. Queries come from `render()`, never `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";

import { useNow } from "../../src/hooks/use-now.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const saved = (["setInterval", "clearInterval"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const);
const savedNow = Object.getOwnPropertyDescriptor(Date, "now")!;
afterEach(() => {
  cleanup();
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
  Object.defineProperty(Date, "now", savedNow);
});

function controlledClock() {
  let now = 1_000_000;
  let seq = 0;
  const intervals = new Map<number, { every: number; next: number; run: () => void }>();
  Object.defineProperty(globalThis, "setInterval", { ...saved[0]![1], value: (run: () => void, every = 0) => { intervals.set(++seq, { every, next: now + every, run }); return seq; } });
  Object.defineProperty(globalThis, "clearInterval", { ...saved[1]![1], value: (id: number) => { intervals.delete(id); } });
  Object.defineProperty(Date, "now", { ...savedNow, value: () => now });
  return {
    running: () => [...intervals.values()].map((i) => i.every),
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...intervals.values()].sort((a, b) => a.next - b.next)[0];
        if (!due || due.next > end) break;
        now = due.next;
        due.next += due.every;
        act(() => due.run());
      }
      now = end;
    },
  };
}

function Label({ every, name }: { every: number; name: string }) {
  const now = useNow(every);
  return <span data-label={name}>{now}</span>;
}
const read = (container: HTMLElement, name: string) => Number(container.querySelector(`[data-label="${name}"]`)!.textContent);

test("a one-second label ticks every second even when a one-minute row mounted first, and the row still ticks once a minute", () => {
  const clock = controlledClock();
  const view = render(<Label every={60_000} name="row" />);
  view.rerender(<><Label every={60_000} name="row" /><Label every={1000} name="label" /></>);
  expect(clock.running(), "one shared interval, at the finest cadence").toEqual([1000]);
  const start = read(view.container, "label");
  const rowStart = read(view.container, "row");
  clock.advance(1000);
  expect(read(view.container, "label") - start, "the label ticks after one second").toBe(1000);
  expect(read(view.container, "row"), "the row waits for its minute").toBe(rowStart);
  clock.advance(59_000);
  expect(read(view.container, "label") - start).toBe(60_000);
  expect(read(view.container, "row") - rowStart, "the row ticks once its minute passed").toBe(60_000);
  // The finest consumer leaves: the interval goes back to the row's cadence.
  view.rerender(<Label every={60_000} name="row" />);
  expect(clock.running()).toEqual([60_000]);
  view.unmount();
  expect(clock.running(), "the last consumer takes the interval with it").toEqual([]);
});
