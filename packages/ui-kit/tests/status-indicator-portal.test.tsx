/**
 * Where StatusIndicator portals its details (#5265): the trigger's own
 * document body, taken when the trigger attaches, never read off a ref
 * during render. A render that ran while the trigger was detached (a hidden
 * Activity, a first mount) must not leave open details with no target once
 * the trigger is back. The trigger's colour scheme is taken at the same
 * point (#5481), so the portalled details keep it through such a render.
 * TranscriptQualifiers takes its scheme the same way.
 */
import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import { Window } from "happy-dom";
import { act, Activity, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { StatusIndicator, type StatusIndicatorOperation } from "../src/chrome/StatusIndicator.js";
import { TranscriptQualifiers } from "../src/conversation/TranscriptQualifiers.js";

/**
 * happy-dom computes no `color-scheme`, so this stands in for the cascade: an
 * element takes the nearest inline `color-scheme` or `[data-theme]` scope
 * (the stylesheet's rule) at or above it, and the page, with neither, is dark.
 */
function scheme(element: Element): CSSStyleDeclaration {
  for (let at: Element | null = element; at; at = at.parentElement) {
    const own = (at as HTMLElement).style?.colorScheme || at.getAttribute("data-theme");
    if (own) return { colorScheme: own } as CSSStyleDeclaration;
  }
  return { colorScheme: "dark" } as CSSStyleDeclaration;
}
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
    getComputedStyle: scheme,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // The components read the scheme through the trigger's own window.
  Object.defineProperty(win, "getComputedStyle", {
    configurable: true,
    writable: true,
    value: scheme,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
  win.document.documentElement.removeAttribute("data-theme");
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
const saving: StatusIndicatorOperation[] = [
  { id: "ithaca-draft", state: "unknown", stateLabel: "Couldn't confirm the draft was saved" },
];
const draft = (mode: "visible" | "hidden") => (
  <Activity mode={mode}>
    <StatusIndicator
      label="Draft"
      summary="Odysseus's raft list may not be saved."
      title="Draft status"
      operations={saving}
    />
  </Activity>
);
const details = () => document.body.querySelector("[data-status-details]");

test("open details keep their portal target when the trigger is hidden and shown again", () => {
  render(draft("visible"));
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!;
  act(() => {
    trigger.click();
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(details(), "DETAILS_OPEN_IN_THE_TRIGGER_DOCUMENT").not.toBeNull();
  // Hiding detaches the trigger's ref while its state, `open` included, is kept.
  render(draft("hidden"));
  render(draft("visible"));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(details(), "SHOWN_AGAIN_DETAILS_HAVE_A_PORTAL_TARGET").not.toBeNull();
});

const lightDraft = (mode: "visible" | "hidden") => <div data-theme="light">{draft(mode)}</div>;
/**
 * The scheme a portalled element is painted in. It must be there: `scheme` of
 * nothing is the page's own dark, which would let a missing element pass.
 */
function paintedIn(selector: string): string {
  const element = document.body.querySelector(selector);
  expect(element, `PORTALLED_ELEMENT_IS_SHOWN ${selector}`).not.toBeNull();
  return scheme(element!).colorScheme;
}
/** The scheme the portalled details are painted in. */
const detailsScheme = () => paintedIn("[data-status-details]");

test("open details keep the trigger's colour scheme when the trigger is hidden and shown again (#5481)", () => {
  render(lightDraft("visible"));
  const trigger = host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!;
  act(() => {
    trigger.click();
  });
  expect(detailsScheme(), "DETAILS_TAKE_THE_TRIGGER_SCHEME").toBe("light");
  render(lightDraft("hidden"));
  render(lightDraft("visible"));
  expect(details(), "SHOWN_AGAIN_DETAILS_HAVE_A_PORTAL_TARGET").not.toBeNull();
  expect(detailsScheme(), "SHOWN_AGAIN_DETAILS_KEEP_THE_TRIGGER_SCHEME").toBe("light");
});

function commits(node: ReactNode): number {
  let count = 0;
  render(
    <Profiler
      id="count"
      onRender={() => {
        count++;
      }}
    >
      {node}
    </Profiler>,
  );
  return count;
}

test("a trigger in the page's own scheme mounts in one render, and its details are painted in that scheme (#5481)", () => {
  expect(commits(draft("visible")), "PLAIN_MOUNT_RENDERS_ONCE").toBe(1);
  act(() => {
    host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!.click();
  });
  expect(detailsScheme(), "PLAIN_DETAILS_TAKE_THE_PAGE_SCHEME").toBe("dark");
});

const qualifiers = (
  <TranscriptQualifiers kind="recognized" source="Ithaca harbour log" evidenceLabel="Evidence">
    Penelope's loom count
  </TranscriptQualifiers>
);
const qualifierScheme = () => paintedIn("[data-transcript-details]");

test("transcript details opened in a scope take that scope's colour scheme (#5481)", () => {
  render(<div data-theme="light">{qualifiers}</div>);
  act(() => {
    host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!.click();
  });
  expect(qualifierScheme(), "TRANSCRIPT_DETAILS_TAKE_THE_TRIGGER_SCHEME").toBe("light");
});

test("transcript qualifiers in the page's own scheme mount in one render, and their details are painted in that scheme (#5481)", () => {
  expect(commits(qualifiers), "PLAIN_QUALIFIERS_MOUNT_RENDERS_ONCE").toBe(1);
  act(() => {
    host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!.click();
  });
  expect(qualifierScheme(), "PLAIN_TRANSCRIPT_DETAILS_TAKE_THE_PAGE_SCHEME").toBe("dark");
});

/** A theme changed after the trigger mounted: a tooltip or details asked for since take the scheme as it is now. */
const scope = () => host.querySelector<HTMLElement>("[data-theme]")!;
const indicatorTrigger = () =>
  host.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!;
const tooltipScheme = () => paintedIn("[role=tooltip]");
/** The hint's hover/focus delay, run on the test's clock (`useHintTrigger`). */
const HINT_DELAY_MS = 300;
const pastHintDelay = () =>
  act(() => {
    vi.advanceTimersByTime(HINT_DELAY_MS);
  });

test("status details opened after the trigger's scope changed theme take its scheme as it is now (#5481)", () => {
  render(lightDraft("visible"));
  scope().setAttribute("data-theme", "dark");
  act(() => {
    indicatorTrigger().click();
  });
  expect(detailsScheme(), "DETAILS_TAKE_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
});

test("status details stay in a pinned scope's scheme when the page's theme changes around it (#5481)", () => {
  // The scope matches the page at mount, so nothing is set; then the page turns light.
  render(<div data-theme="dark">{draft("visible")}</div>);
  document.documentElement.setAttribute("data-theme", "light");
  act(() => {
    indicatorTrigger().click();
  });
  expect(detailsScheme(), "DETAILS_KEEP_THE_PINNED_SCOPE").toBe("dark");
});

test("a status tooltip shown after the trigger's scope changed theme takes its scheme as it is now (#5481)", () => {
  vi.useFakeTimers();
  render(lightDraft("visible"));
  scope().setAttribute("data-theme", "dark");
  act(() => {
    indicatorTrigger().focus();
  });
  pastHintDelay();
  expect(tooltipScheme(), "TOOLTIP_TAKES_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
});

test("a status tooltip waits the full hint delay after focus: absent at 299 ms, shown at 300 ms (#5511)", () => {
  vi.useFakeTimers();
  render(draft("visible"));
  act(() => {
    indicatorTrigger().focus();
  });
  act(() => {
    vi.advanceTimersByTime(HINT_DELAY_MS - 1);
  });
  expect(
    document.body.querySelector("[role=tooltip]")?.outerHTML ?? null,
    "NO_TOOLTIP_BEFORE_THE_HINT_DELAY",
  ).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(document.body.querySelector("[role=tooltip]"), "TOOLTIP_AT_THE_HINT_DELAY").not.toBeNull();
});

/** A mouse moving onto `element`, as React reads it (from `pointerover`). */
const hover = (element: Element) =>
  act(() => {
    element.dispatchEvent(
      new win.PointerEvent("pointerover", {
        bubbles: true,
        pointerType: "mouse",
      }) as unknown as Event,
    );
  });

test("a status tooltip shown on hover after the trigger's scope changed theme takes its scheme as it is now (#5481)", () => {
  vi.useFakeTimers();
  render(lightDraft("visible"));
  scope().setAttribute("data-theme", "dark");
  hover(indicatorTrigger());
  pastHintDelay();
  expect(tooltipScheme(), "HOVER_TOOLTIP_TAKES_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
});

test("a transcript tooltip shown on hover after the trigger's scope changed theme takes its scheme as it is now (#5481)", () => {
  vi.useFakeTimers();
  render(<div data-theme="light">{qualifiers}</div>);
  scope().setAttribute("data-theme", "dark");
  hover(indicatorTrigger());
  pastHintDelay();
  expect(tooltipScheme(), "TRANSCRIPT_HOVER_TOOLTIP_TAKES_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
});

test("transcript details and tooltip shown after the trigger's scope changed theme take its scheme as it is now (#5481)", () => {
  vi.useFakeTimers();
  render(<div data-theme="light">{qualifiers}</div>);
  scope().setAttribute("data-theme", "dark");
  act(() => {
    indicatorTrigger().focus();
  });
  pastHintDelay();
  expect(tooltipScheme(), "TRANSCRIPT_TOOLTIP_TAKES_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
  scope().setAttribute("data-theme", "light");
  act(() => {
    indicatorTrigger().click();
  });
  expect(qualifierScheme(), "TRANSCRIPT_DETAILS_TAKE_THE_SCOPE_AS_IT_IS_NOW").toBe("light");
});

test("transcript details stay in a pinned scope's scheme when the page's theme changes around it (#5481)", () => {
  render(<div data-theme="dark">{qualifiers}</div>);
  document.documentElement.setAttribute("data-theme", "light");
  act(() => {
    indicatorTrigger().click();
  });
  expect(qualifierScheme(), "TRANSCRIPT_DETAILS_KEEP_THE_PINNED_SCOPE").toBe("dark");
});

test("open status details shown again after their scope changed theme while the trigger was hidden take its scheme as it is now (#5481)", () => {
  render(lightDraft("visible"));
  act(() => {
    indicatorTrigger().click();
  });
  render(lightDraft("hidden"));
  scope().setAttribute("data-theme", "dark");
  render(lightDraft("visible"));
  expect(detailsScheme(), "SHOWN_AGAIN_DETAILS_TAKE_THE_SCOPE_AS_IT_IS_NOW").toBe("dark");
});

const hiddenQualifiers = (mode: "visible" | "hidden") => (
  <div data-theme="light">
    <Activity mode={mode}>{qualifiers}</Activity>
  </div>
);

test("open transcript details shown again after their scope changed theme while the trigger was hidden take its scheme as it is now (#5481)", () => {
  render(hiddenQualifiers("visible"));
  act(() => {
    indicatorTrigger().click();
  });
  render(hiddenQualifiers("hidden"));
  scope().setAttribute("data-theme", "dark");
  render(hiddenQualifiers("visible"));
  expect(qualifierScheme(), "SHOWN_AGAIN_TRANSCRIPT_DETAILS_TAKE_THE_SCOPE_AS_IT_IS_NOW").toBe(
    "dark",
  );
});
