// Shared furniture for the Settings › Google stories (#4218): the check every
// story makes at both widths, in both themes, and the spies' call lists.

import { expect, fn } from "storybook/test";

import { hiddenFromScreenReaders } from "../../tests/_status-region.js";
import { escapes, smallTargets, targets, underCoarsePointer } from "./_gmail.js";

interface Context {
  canvasElement: HTMLElement;
  parameters: Record<string, unknown>;
}

/** The component the story drew: the outermost Settings › Google root. */
export function drawn(canvasElement: HTMLElement): HTMLElement {
  const root = canvasElement.querySelector<HTMLElement>(
    "[data-google-settings], [data-google-policy], [data-google-training-confirmations], [data-google-disconnect]",
  );
  if (!root) throw new Error("the story drew no Google settings component");
  return root;
}

/**
 * Every control Settings › Google draws: the buttons and links a Gmail card
 * has, and the switches, radio segments and text fields it doesn't. Each one
 * is measured, so a Keep switch or an entry field can't pass by not counting.
 */
const CONTROLS =
  "button, [role='button'], [role='switch'], [role='radio'], a[href], input:not([type='hidden']), textarea, select";

/** What isn't a button: the controls whose own box has to take every touch, since they draw no reach. */
const BOXES = "[role='switch'], [role='radio'], input:not([type='hidden']), textarea, select";

/** Each edge, and how to scroll so that edge is on screen even when the box is wider or taller than the viewport. */
const EDGES = [
  ["top", { block: "start", inline: "center" }],
  ["right", { block: "center", inline: "end" }],
  ["bottom", { block: "end", inline: "center" }],
  ["left", { block: "center", inline: "start" }],
] as const;

/**
 * Each switch, radio segment and field that a point 1px inside the middle of
 * any edge of its box doesn't hit, as sentences: a neighbour's paint or
 * invisible reach lies over it there, which a centre probe never finds. The
 * probe runs with the page's coarse-pointer rules applied (`underCoarsePointer`),
 * as a touch screen draws the page, so a neighbour's touch reach that grows
 * over the control there is found. Scrolls each edge into view to probe it,
 * then puts the page back. A point the page cannot scroll on screen (a desktop
 * story in a phone-sized pointer run) is not probed: a finger cannot touch it
 * there either.
 */
function edgeMisses(root: HTMLElement): string[] {
  const out: string[] = [];
  const back = { left: scrollX, top: scrollY };
  try {
    for (const control of root.querySelectorAll<HTMLElement>(BOXES)) {
      if (control.closest("[hidden]")) continue;
      for (const [edge, align] of EDGES) {
        control.scrollIntoView(align);
        const r = control.getBoundingClientRect();
        const px =
          edge === "right" ? r.right - 1 : edge === "left" ? r.left + 1 : (r.left + r.right) / 2;
        const py =
          edge === "top" ? r.top + 1 : edge === "bottom" ? r.bottom - 1 : (r.top + r.bottom) / 2;
        if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) continue;
        const hit = document.elementFromPoint(px, py);
        if (hit !== control && !control.contains(hit))
          out.push(
            `${control.getAttribute("aria-label") ?? control.tagName}: 1px inside its ${edge} edge is <${hit?.tagName.toLowerCase() ?? "nothing"}>`,
          );
      }
    }
  } finally {
    window.scrollTo({ ...back, behavior: "instant" });
  }
  return out;
}

/**
 * What every story asserts, at its width and in its theme: the a11y gate is
 * on, the component drew at its column, nothing escapes it, every control
 * (switches and fields included) is a 24px box with a 44px touch reach, and
 * each switch, radio segment and field takes a touch at every edge under a
 * coarse pointer. `controls` is how many controls the story claims at least,
 * so a story whose controls vanished cannot pass the target check by
 * measuring nothing.
 */
export async function holdsTogether(
  context: Context,
  { controls = 1 }: { controls?: number } = {},
) {
  const root = drawn(context.canvasElement);
  await expect(
    (context.parameters.a11y as { test?: string } | undefined)?.test,
    "the a11y gate is at error",
  ).toBe("error");
  // The column, not the viewport: the native-pointer runs draw every story in their own phone-sized viewport.
  const width = context.parameters.googleWidth as number;
  await expect(root.getBoundingClientRect().width, "drew at its column").toBe(width);
  await expect(escapes(root), "nothing escapes the component").toEqual([]);
  await expect(
    smallTargets(root, CONTROLS),
    "every control is a 24px box with a 44px touch reach, both ways",
  ).toEqual([]);
  await expect(
    underCoarsePointer(() => edgeMisses(root)),
    "every switch, radio and field takes a touch at each edge, under a coarse pointer",
  ).toEqual([]);
  const measured = targets(root, CONTROLS).length;
  if (controls === 0) await expect(measured, "the story claims no controls").toBe(0);
  else
    await expect(
      measured,
      `the story's controls (at least ${controls}) are there to measure`,
    ).toBeGreaterThanOrEqual(controls);
}

/**
 * A component's request as a screen reader meets it (#5569): everything it
 * draws is one subtree, busy while a request runs, and its one status region,
 * beside that subtree and never inside it, holds the running words while a
 * request runs and nothing otherwise. The region is one a screen reader
 * meets (#5584): not `hidden`, not under `aria-hidden`, not removed by its
 * style. `words` is what it should say, or null.
 */
export async function announces(root: HTMLElement, words: string | null) {
  const scope = root.querySelector<HTMLElement>("[data-google-request-scope]");
  const regions = [...root.querySelectorAll<HTMLElement>("[data-google-request-status]")];
  await expect(scope, "the component draws inside its busy subtree").not.toBeNull();
  await expect(regions, "one status region for its request").toHaveLength(1);
  const region = regions[0]!;
  await expect(region.getAttribute("role"), "polite by its role").toBe("status");
  await expect(
    hiddenFromScreenReaders(region),
    "a screen reader meets the region: not hidden, aria-hidden or removed by its style",
  ).toBeNull();
  await expect(
    region.closest("[aria-busy='true']"),
    "never inside a busy subtree, where it could be held back",
  ).toBeNull();
  await expect(
    region.textContent,
    words === null ? "nothing runs, so it says nothing" : "the running words",
  ).toBe(words ?? "");
  await expect(
    scope!.getAttribute("aria-busy"),
    words === null ? "not busy" : "busy while it runs",
  ).toBe(words === null ? null : "true");
}

/** A spy's calls, as its arguments. */
export const callsOf = (spy: unknown) => (spy as { mock: { calls: unknown[][] } }).mock.calls;

/**
 * A host request no story answers: a spy whose promise never settles, so the
 * control that sent it holds, busy, for the rest of the story, as it does
 * while a real host's request runs.
 */
export const unanswered = () => fn(() => new Promise<void>(() => {}));

/** Every control `root` draws, by the name a screen reader gives it. */
export const controlNames = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(CONTROLS)].map(
    (control) => control.getAttribute("aria-label") ?? control.textContent?.trim() ?? "",
  );

/** A click leaves focus, and its ring, on what it hit; a play that clicks ends here. */
export function blurActive() {
  (document.activeElement as HTMLElement | null)?.blur?.();
}
