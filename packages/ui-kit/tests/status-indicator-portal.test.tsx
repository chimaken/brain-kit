/**
 * Where StatusIndicator portals its details (#5265): the trigger's own
 * document body, taken when the trigger attaches, never read off a ref
 * during render. A render that ran while the trigger was detached (a hidden
 * Activity, a first mount) must not leave open details with no target once
 * the trigger is back.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Activity, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { StatusIndicator, type StatusIndicatorOperation } from "../src/chrome/StatusIndicator.js";

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLDivElement;
beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; win.document.body.innerHTML = ""; });
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function render(node: ReactNode) {
  if (!root) { host = document.createElement("div"); document.body.append(host); root = createRoot(host); }
  act(() => root!.render(node));
}
const saving: StatusIndicatorOperation[] = [{ id: "ithaca-draft", state: "unknown", stateLabel: "Couldn't confirm the draft was saved" }];
const draft = (mode: "visible" | "hidden") => <Activity mode={mode}>
  <StatusIndicator label="Draft" summary="Odysseus's raft list may not be saved." title="Draft status" operations={saving} />
</Activity>;
const details = () => document.body.querySelector("[data-status-details]");

test("open details keep their portal target when the trigger is hidden and shown again", () => {
  render(draft("visible"));
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!;
  act(() => { trigger.click(); });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(details(), "DETAILS_OPEN_IN_THE_TRIGGER_DOCUMENT").not.toBeNull();
  // Hiding detaches the trigger's ref while its state, `open` included, is kept.
  render(draft("hidden"));
  render(draft("visible"));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(details(), "SHOWN_AGAIN_DETAILS_HAVE_A_PORTAL_TARGET").not.toBeNull();
});
