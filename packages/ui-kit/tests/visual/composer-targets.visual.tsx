/// <reference types="@vitest/browser-playwright" />
/**
 * The composer's Send and Stop reach 44px under a coarse pointer (#3252).
 *
 * Runs in the rail-fine, rail-coarse and rail-mixed projects, each a native
 * pointer premise with no matchMedia mock. Both controls paint a 28px disc.
 * Under a coarse pointer each carries `.bk-hit` and owns `elementFromPoint`
 * 1px inside each edge of its 44px target: beside the kit's 28px mic, beside a
 * caller's 44px mic, and at the field's edge. Under a fine pointer the control
 * is its paint, exactly as before. A Send that cannot send grows no target.
 */
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, inject, test, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { Composer, type ComposerProps } from "../../src/chrome/Composer.js";
import "../../src/styles.css";
import { OWNED, edgeOwners, targetRect } from "../../../ui-react/tests/browser/hit-reach.js";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  host = undefined;
  root = undefined;
});

function premise() {
  const mode = inject("railPointer");
  expect(matchMedia("(any-pointer: coarse)").matches, "native coarse pointer premise").toBe(
    mode !== "fine",
  );
  return mode !== "fine";
}

// A caller's mic as the app draws it: a 44px button.
const callerMic: ReactNode = createElement("button", {
  type: "button",
  "aria-label": "Dictate",
  style: { width: 44, height: 44, border: 0, borderRadius: 22, padding: 0 },
});

async function mount(props: ComposerProps) {
  await page.viewport(320, 400);
  host = document.createElement("div");
  host.style.cssText = "width:320px;background:var(--bk-color-bg)";
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root!.render(createElement(Composer, props)));
  return host;
}

const control = (stage: HTMLElement, name: string) =>
  stage.querySelector<HTMLElement>(`[role="button"][aria-label="${name}"]`)!;

// Each scene names the control and the neighbour on its left, the side its
// reach faces: the kit's 28px mic, a caller's 44px mic, or the textarea.
const KIT_MIC = '[role="button"][data-composer-mic]';
const CALLER_MIC = "[data-composer-mic] > button";
const TEXTAREA = "textarea[data-composer]";
const SCENES: Array<[string, () => ComposerProps, string, string]> = [
  [
    "Send beside the kit's mic",
    () => ({ value: "Check the raft", onSend: vi.fn(), onMic: vi.fn(), onChange: vi.fn() }),
    "Send",
    KIT_MIC,
  ],
  [
    "Send beside a caller's mic",
    () => ({ value: "Check the raft", onSend: vi.fn(), micControl: callerMic, onChange: vi.fn() }),
    "Send",
    CALLER_MIC,
  ],
  [
    "Send beside the textarea",
    () => ({ value: "Check the raft", onSend: vi.fn(), mic: false, onChange: vi.fn() }),
    "Send",
    TEXTAREA,
  ],
  [
    "Stop beside the kit's mic",
    () => ({ state: "streaming", onStop: vi.fn(), onMic: vi.fn() }),
    "Stop generating",
    KIT_MIC,
  ],
];

for (const [scene, props, name, neighbourSelector] of SCENES)
  test(`${scene}: 28px paint, a 44px target that owns each edge, and the neighbour keeps its own`, async () => {
    const coarse = premise();
    const stage = await mount(props());
    const button = control(stage, name);
    const neighbour = stage.querySelector<HTMLElement>(neighbourSelector)!;
    expect(neighbour, `${scene}: the neighbour is drawn`).not.toBeNull();
    const box = button.getBoundingClientRect();
    expect(button.classList.contains("bk-hit"), `${name} carries the hit-area utility`).toBe(true);
    expect({ width: box.width, height: box.height }, `${name} keeps its 28px paint`).toEqual({
      width: 28,
      height: 28,
    });
    if (coarse) expect(targetRect(button, 44).height, `${name} target is 44px tall`).toBe(44);
    expect(edgeOwners(button, coarse ? 44 : 0), `${name} owns each edge of its target`).toEqual(
      OWNED,
    );
    // The reach stops at the neighbour: its edge facing the control is its own.
    expect(edgeOwners(neighbour, 0).right, `${scene}: the neighbour keeps its right edge`).toBe(
      "self",
    );
    // A fine pointer gains no reach: just outside the paint is not the control.
    if (!coarse)
      expect(
        Object.values(edgeOwners(button, 44)).filter((owner) => owner === "self"),
        `${name} has no reach under a fine pointer`,
      ).toEqual([]);
  });

// A mouse click, not a tap: Chromium's touch adjustment snaps a tap near a
// control onto it, so a tap passes with no reach at all. The mixed lane has
// reach (any-pointer: coarse) and a mouse, so it proves the reach sends.
if (inject("railPointer") !== "coarse")
  test("a real click on Send's extended left edge sends, not the mic", async () => {
    const coarse = premise();
    const onSend = vi.fn();
    const onMic = vi.fn();
    const stage = await mount({ value: "Check the raft", onSend, onMic, onChange: vi.fn() });
    const send = control(stage, "Send");
    const box = send.getBoundingClientRect();
    await commands.overlayMouse({
      x: coarse ? targetRect(send, 44).left + 1 : box.left + 1,
      y: box.top + box.height / 2,
    });
    expect(onSend, "Send takes its own extended edge").toHaveBeenCalledTimes(1);
    expect(onMic).not.toHaveBeenCalled();
  });

test("a Send that cannot send grows no target", async () => {
  premise();
  const stage = await mount({ state: "offline", value: "Check the raft", onSend: vi.fn() });
  const send = stage.querySelector<HTMLElement>('[aria-label="Send — unavailable"]')!;
  expect(send.classList.contains("bk-hit")).toBe(false);
});
