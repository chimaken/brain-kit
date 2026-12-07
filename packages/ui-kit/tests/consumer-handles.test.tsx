/**
 * The handles a consumer uses to move focus into a kit component (#5266):
 * refs and one data contract, so ui-react never reaches for the kit's own
 * `.bk-*` classes or `[data-bk-*]` attributes. Each handle must point at the
 * element the kit actually renders, and follow it in and out of the page.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { StatusIndicator, type StatusIndicatorOperation } from "../src/chrome/StatusIndicator.js";
import { Button } from "../src/primitives/Button.js";
import { StartCard } from "../src/voice/StartCard.js";
import { VoiceField } from "../src/voice/VoiceField.js";
import { TurnErrorCard } from "../src/conversation/TurnErrorCard.js";

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLDivElement;
beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function render(node: ReactNode) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}
const noop = () => {};
const saving: StatusIndicatorOperation[] = [
  { id: "ithaca-draft", state: "unknown", stateLabel: "Couldn't confirm the draft was saved" },
];

test("StatusIndicator hands its trigger to triggerRef, and null while the slot is empty", () => {
  const ref = createRef<HTMLButtonElement>();
  render(
    <StatusIndicator
      label="Draft"
      summary="Unconfirmed"
      title="Draft status"
      operations={saving}
      triggerRef={ref}
    />,
  );
  expect(
    ref.current !== null && ref.current === host.querySelector("button[aria-haspopup=dialog]"),
    "TRIGGER_REF_IS_THE_TRIGGER",
  ).toBe(true);
  render(
    <StatusIndicator
      label="Draft"
      summary=""
      title="Draft status"
      operations={[]}
      triggerRef={ref}
    />,
  );
  expect(ref.current === null, "EMPTY_SLOT_HAS_NO_TRIGGER").toBe(true);
  render(
    <StatusIndicator
      label="Draft"
      summary="Unconfirmed"
      title="Draft status"
      operations={saving}
      triggerRef={ref}
    />,
  );
  expect(
    ref.current !== null && ref.current === host.querySelector("button[aria-haspopup=dialog]"),
    "A_RETURNING_TRIGGER_IS_HANDED_OVER",
  ).toBe(true);
});

test("Button hands its element to buttonRef", () => {
  const ref = createRef<HTMLDivElement>();
  render(<Button label="Compare drafts" tone="ghost" onClick={noop} buttonRef={ref} />);
  expect(
    ref.current !== null && ref.current === host.querySelector('[role="button"]'),
    "BUTTON_REF_IS_THE_BUTTON",
  ).toBe(true);
});

test("StartCard hands its Start button to startRef", () => {
  const ref = createRef<HTMLButtonElement>();
  render(<StartCard service="Odysseus voice fixture" onStart={noop} startRef={ref} />);
  expect(ref.current?.textContent, "START_REF_IS_START").toBe("Start");
  expect(ref.current?.tagName).toBe("BUTTON");
});

test("VoiceField hands the element holding its controls to controlsRef", () => {
  const ref = createRef<HTMLDivElement>();
  render(
    <VoiceField
      shape="tall"
      controls={<button type="button" aria-label="Mute" />}
      controlsRef={ref}
    />,
  );
  expect(
    ref.current?.contains(host.querySelector('[aria-label="Mute"]')),
    "CONTROLS_REF_HOLDS_THE_CONTROLS",
  ).toBe(true);
  render(<VoiceField shape="tall" controlsRef={ref} />);
  expect(ref.current === null, "NO_CONTROLS_NO_HANDLE").toBe(true);
});

test("TurnErrorCard marks its actions row, one child per action in order", () => {
  render(
    <TurnErrorCard
      headline="The turn failed"
      explanation="The provider refused the request."
      tone="red"
      rows={[]}
      providerMessage="refused"
      actions={[
        { label: "Retry", primary: true, disabled: true, onClick: noop },
        { label: "Dismiss", onClick: noop },
      ]}
    />,
  );
  const row = host.querySelector("[data-kit-turn-error-actions]");
  expect(
    [...(row?.children ?? [])].map((child) => child.textContent),
    "ACTIONS_ROW_HOLDS_THE_ACTIONS_IN_ORDER",
  ).toEqual(["Retry", "Dismiss"]);
});
