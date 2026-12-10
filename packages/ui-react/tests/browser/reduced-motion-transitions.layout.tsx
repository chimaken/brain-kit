/// <reference types="@vitest/browser-playwright" />
/**
 * A tool step's row runs no transition under reduced motion (#5800).
 *
 * The live voice flow's `still` check (voice-accessibility.offline.tsx) failed
 * on CI with `background-color` and `color` running on this row: its
 * `transition-colors` faded the hover colours whenever the real pointer, left
 * over the frame by an earlier file, sat on the row as `still` sampled. That
 * sample is luck, so this file hovers the row on purpose, in the app's built
 * stylesheet, and reads the result from the browser: the computed length and
 * the `transitionrun` events and animations the hover starts. The control runs
 * the same hover under normal motion, where the fade must still run, and a
 * `data-motion="reduce"` ancestor must still it the way the media query does.
 */
import { afterAll, beforeAll, expect, test, type TestContext } from "vitest";
import { commands, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import type { ToolCall } from "../../src/stores/chat-store.js";

let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());

const frame = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

const RAFT: ToolCall = {
  id: "ithaca-raft",
  name: "Read",
  input: { file_path: "voyage/raft.md" },
  inputJson: '{"file_path":"voyage/raft.md"}',
  status: "complete",
  output: "Check the raft's lashings before Ogygia.",
};

/** One completed step, live so it stays open; returns its header row. */
async function mount(ctx: TestContext, motion?: "reduce"): Promise<HTMLButtonElement> {
  // The pointer outlives each file; park it off the frame so the row mounts unhovered.
  await commands.parkPointer();
  const ui = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("no lookup");
    },
  });
  const host = document.createElement("div");
  host.style.cssText = "width:720px;background:var(--bk-color-canvas);color:var(--bk-color-ink)";
  if (motion) host.dataset.motion = motion;
  document.body.append(host);
  const renderer = createRoot(host);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ToolCallTimeline live toolCalls={[RAFT]} onApproval={() => {}} />
      </BrainUiProvider>,
    ),
  );
  ctx.onTestFinished(() => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
  });
  const row = host.querySelector<HTMLButtonElement>(`[data-tool-call="${RAFT.id}"] button.bk-row`);
  expect(row, "ROW_DRAWN").not.toBe(null);
  return row!;
}

/** Every transition the row starts from now on, by property. */
function transitionsStarted(ctx: TestContext, row: HTMLElement): string[] {
  const started: string[] = [];
  const record = (event: TransitionEvent) => started.push(event.propertyName);
  row.addEventListener("transitionrun", record);
  ctx.onTestFinished(() => row.removeEventListener("transitionrun", record));
  return started;
}

/** Put the real pointer on the row, and take it away again after the test. */
async function hover(ctx: TestContext, row: HTMLElement) {
  ctx.onTestFinished(() => commands.parkPointer());
  await userEvent.hover(row);
  await expect.poll(() => row.matches(":hover"), { message: "ROW_HOVERED" }).toBe(true);
  // Transitions start on the style change and dispatch `transitionrun` on the next frame.
  await frame();
}

const running = (row: HTMLElement) =>
  row
    .getAnimations()
    .map(
      (a) =>
        `${(a as CSSTransition).transitionProperty ?? (a as CSSAnimation).animationName} ${a.playState}`,
    );

test("reduced motion: hovering a tool step's row repaints its colours at once and starts no transition", async (ctx) => {
  const row = await mount(ctx);
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches, "REDUCED_MOTION_EMULATED").toBe(
    true,
  );
  const rest = getComputedStyle(row);
  // The premise: the row still carries `transition-colors`; only its length is zero.
  expect(rest.transitionProperty, "ROW_TRANSITIONS_BACKGROUND").toContain("background-color");
  expect(rest.transitionProperty.split(", "), "ROW_TRANSITIONS_INK").toContain("color");
  const before = { background: rest.backgroundColor, ink: rest.color };
  const started = transitionsStarted(ctx, row);
  await hover(ctx, row);
  const hovered = getComputedStyle(row);
  expect.soft(started, "REDUCED_HOVER_STARTS_NO_TRANSITION").toEqual([]);
  expect.soft(running(row), "REDUCED_ROW_RUNS_NO_ANIMATION").toEqual([]);
  expect.soft(hovered.transitionDuration, "REDUCED_ROW_LENGTH_ZERO").toBe("0s");
  // The hover changed both colours, so a running transition would have had something to fade.
  expect
    .soft(hovered.backgroundColor, "REDUCED_HOVER_BACKGROUND_AT_ONCE")
    .not.toBe(before.background);
  expect.soft(hovered.color, "REDUCED_HOVER_INK_AT_ONCE").not.toBe(before.ink);
});

test("normal motion: the same hover runs the row's colour fade (the control)", async (ctx) => {
  await commands.dictationMotion("no-preference");
  ctx.onTestFinished(() => commands.dictationMotion("reduce"));
  const row = await mount(ctx);
  expect(
    matchMedia("(prefers-reduced-motion: no-preference)").matches,
    "NORMAL_MOTION_EMULATED",
  ).toBe(true);
  expect(getComputedStyle(row).transitionDuration, "NORMAL_ROW_LENGTH_DEFAULT").toBe("0.15s");
  const started = transitionsStarted(ctx, row);
  await hover(ctx, row);
  await expect
    .poll(() => [...new Set(started)], { message: "NORMAL_HOVER_RUNS_COLOUR_FADE" })
    .toEqual(expect.arrayContaining(["background-color", "color"]));
});

test('a data-motion="reduce" ancestor stills the row as the media query does', async (ctx) => {
  await commands.dictationMotion("no-preference");
  ctx.onTestFinished(() => commands.dictationMotion("reduce"));
  const row = await mount(ctx, "reduce");
  expect(
    matchMedia("(prefers-reduced-motion: no-preference)").matches,
    "MIRROR_UNDER_NORMAL_MOTION",
  ).toBe(true);
  const started = transitionsStarted(ctx, row);
  await hover(ctx, row);
  expect.soft(started, "DATA_MOTION_HOVER_STARTS_NO_TRANSITION").toEqual([]);
  expect.soft(running(row), "DATA_MOTION_ROW_RUNS_NO_ANIMATION").toEqual([]);
  expect.soft(getComputedStyle(row).transitionDuration, "DATA_MOTION_ROW_LENGTH_ZERO").toBe("0s");
});
