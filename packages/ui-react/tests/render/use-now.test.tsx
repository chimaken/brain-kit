// Render test for the shared clock (#5264): one timer serves every `useNow`
// consumer, each at the cadence it asked for, so a once-a-minute row mounted
// first never slows a once-a-second label, a label that comes and goes never
// delays the row, and a beat that fires late is followed by the next on
// schedule. Timers and `Date.now` are a clock the test moves. Queries come
// from `render()`, never `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";

import { useNow } from "../../src/hooks/use-now.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const saved = (["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const savedNow = Object.getOwnPropertyDescriptor(Date, "now")!;
afterEach(() => {
  cleanup();
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
  Object.defineProperty(Date, "now", savedNow);
});

// A whole multiple of every cadence used here: beats fall on each cadence's multiples.
const START = 60_000_000;
function controlledClock() {
  // Timers run on elapsed time; `Date.now` reads it plus a wall offset that a step moves.
  let now = START;
  let wall = 0;
  let seq = 0;
  // Intervals too: whatever timer the clock is built on, it runs on this clock.
  const timers = new Map<number, { at: number; every?: number; run: () => void }>();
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
  Object.defineProperty(globalThis, "setInterval", {
    ...saved[2]![1],
    value: (run: () => void, every = 0) => {
      timers.set(++seq, { at: now + every, every, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    ...saved[3]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  Object.defineProperty(Date, "now", { ...savedNow, value: () => now + wall });
  const fireDue = () => {
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) return;
      if (due[1].every) due[1].at += due[1].every;
      else timers.delete(due[0]);
      act(() => due[1].run());
    }
  };
  return {
    pending: () => timers.size,
    /** Time passes and every timer fires when it is due. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        now = Math.max(now, next.at);
        fireDue();
      }
      now = end;
    },
    /** The main thread is busy: time passes and nothing fires until it is free again. */
    stall(ms: number) {
      now += ms;
      fireDue();
    },
    /** The wall clock steps (a manual change, a time sync); pending timers keep their own time. */
    stepWall(ms: number) {
      wall += ms;
    },
  };
}

function Label({ every, name }: { every: number; name: string }) {
  const now = useNow(every);
  return <span data-label={name}>{now}</span>;
}
const read = (container: HTMLElement, name: string) =>
  Number(container.querySelector(`[data-label="${name}"]`)!.textContent) - START;

test("a one-second label ticks every second even when a one-minute row mounted first, and the row still ticks once a minute", () => {
  const clock = controlledClock();
  const view = render(<Label every={60_000} name="row" />);
  view.rerender(
    <>
      <Label every={60_000} name="row" />
      <Label every={1000} name="label" />
    </>,
  );
  expect(clock.pending(), "one shared timer").toBe(1);
  clock.advance(1000);
  expect(read(view.container, "label"), "the label ticks after one second").toBe(1000);
  expect(read(view.container, "row"), "the row waits for its minute").toBe(0);
  clock.advance(59_000);
  expect(read(view.container, "label")).toBe(60_000);
  expect(read(view.container, "row"), "the row ticks once its minute passed").toBe(60_000);
  view.rerender(<Label every={60_000} name="row" />);
  expect(clock.pending()).toBe(1);
  view.unmount();
  expect(clock.pending(), "the last consumer takes the timer with it").toBe(0);
});

test("a finer label that comes and goes never delays a coarser row's own schedule (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={30_000} name="row" />);
  // A one-second label mounts and unmounts every half second for a minute.
  for (let i = 0; i < 120; i++) {
    view.rerender(
      <>
        <Label every={30_000} name="row" />
        {i % 2 === 0 ? <Label every={1000} name="label" /> : null}
      </>,
    );
    clock.advance(500);
    if (i === 59)
      expect(read(view.container, "row"), "the row ticks at its first half minute").toBe(30_000);
  }
  expect(read(view.container, "row"), "and at its second").toBe(60_000);
  view.rerender(<Label every={30_000} name="row" />);
  clock.advance(30_000);
  expect(read(view.container, "row"), "after the label is gone the row keeps its own beat").toBe(
    90_000,
  );
});

test("a beat that fires late is followed by the next on schedule: a one-second label skips none (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="label" />);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(1000);
  // The second beat is due at 2000 but the main thread is busy until 2600.
  clock.stall(1600);
  expect(read(view.container, "label"), "the late beat shows the time it fired").toBe(2600);
  clock.advance(400);
  expect(read(view.container, "label"), "the next beat is on schedule, not skipped").toBe(3000);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(4000);
});

test("labels of one cadence mounted at different moments tick together, in one wake-up (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="first" />);
  clock.advance(300);
  view.rerender(
    <>
      <Label every={1000} name="first" />
      <Label every={1000} name="second" />
    </>,
  );
  expect(clock.pending(), "one shared timer").toBe(1);
  clock.advance(700);
  expect(read(view.container, "first"), "both tick on the shared beat").toBe(1000);
  expect(read(view.container, "second")).toBe(1000);
  clock.advance(1000);
  expect([read(view.container, "first"), read(view.container, "second")]).toEqual([2000, 2000]);
});

test("after the wall clock steps back, labels tick again within one cadence, not after the step (#5475)", () => {
  const clock = controlledClock();
  const view = render(
    <>
      <Label every={1000} name="label" />
      <Label every={30_000} name="row" />
    </>,
  );
  clock.advance(500);
  // The clock steps back ten minutes, more than either cadence.
  clock.stepWall(-600_000);
  clock.advance(500);
  expect(
    read(view.container, "label"),
    "the one-second label ticks within a second of the step",
  ).toBe(-599_000);
  clock.advance(1000);
  expect(read(view.container, "label"), "and keeps its beat on the cadence's grid").toBe(-598_000);
  clock.advance(28_000);
  expect(
    read(view.container, "row"),
    "the thirty-second row ticks within thirty seconds of the step",
  ).toBe(-570_000);
  clock.advance(30_000);
  expect(read(view.container, "row"), "and then once every thirty seconds").toBe(-540_000);
  expect(clock.pending(), "still one shared timer").toBe(1);
});

test("a step back of exactly one cadence is recovered on the next wake-up (#5475)", () => {
  const clock = controlledClock();
  clock.advance(500);
  const view = render(<Label every={1000} name="label" />);
  expect(read(view.container, "label")).toBe(500);
  clock.advance(200);
  clock.stepWall(-1000);
  clock.advance(300);
  expect(read(view.container, "label"), "the beat after the step shows the stepped clock").toBe(0);
  clock.advance(1000);
  expect(read(view.container, "label"), "one second later the label ticks on the grid").toBe(1000);
});

test("a label that leaves between a backward step and the next wake-up never re-arms the shared timer for the whole step (#5475)", () => {
  const clock = controlledClock();
  const view = render(
    <>
      <Label every={1000} name="label" />
      <Label every={1000} name="other" />
    </>,
  );
  clock.advance(500);
  clock.stepWall(-600_000);
  clock.advance(100);
  view.rerender(<Label every={1000} name="label" />);
  clock.advance(400);
  expect(
    read(view.container, "label"),
    "the remaining label ticks within a second of the step",
  ).toBe(-599_000);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(-598_000);
});

test("a coarser row that mounts between a backward step and the next wake-up never delays a finer label (#5475)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="label" />);
  clock.advance(500);
  clock.stepWall(-600_000);
  clock.advance(100);
  view.rerender(
    <>
      <Label every={1000} name="label" />
      <Label every={60_000} name="row" />
    </>,
  );
  clock.advance(400);
  expect(read(view.container, "label"), "the label ticks within a second of the step").toBe(
    -599_000,
  );
  expect(clock.pending(), "still one shared timer").toBe(1);
});
