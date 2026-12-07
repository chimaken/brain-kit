// Shared furniture for the Settings › Google stories (#4218): the check every
// story makes at both widths, in both themes, and the spies' call lists.

import { expect } from "storybook/test";

import { escapes, smallTargets, targets } from "./_gmail.js";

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
 * What every story asserts, at its width and in its theme: the a11y gate is
 * on, the component drew at its column, nothing escapes it, and every control
 * is a 24px box with a 44px touch reach. `controls` is how many controls the
 * story claims at least, so a story whose controls vanished cannot pass the
 * target check by measuring nothing.
 */
export async function holdsTogether(context: Context, { controls = 1 }: { controls?: number } = {}) {
  const root = drawn(context.canvasElement);
  await expect((context.parameters.a11y as { test?: string } | undefined)?.test, "the a11y gate is at error").toBe("error");
  const width = context.parameters.googleWidth as number;
  if (width === 320) await expect(window.innerWidth, "the phone story runs at the 320px viewport").toBe(320);
  await expect(root.getBoundingClientRect().width, "drew at its column").toBe(width);
  await expect(escapes(root), "nothing escapes the component").toEqual([]);
  await expect(smallTargets(root), "every control is a 24px box with a 44px touch reach, both ways").toEqual([]);
  const measured = targets(root).length;
  if (controls === 0) await expect(measured, "the story claims no controls").toBe(0);
  else await expect(measured, `the story's controls (at least ${controls}) are there to measure`).toBeGreaterThanOrEqual(controls);
}

/** A spy's calls, as its arguments. */
export const callsOf = (spy: unknown) => (spy as { mock: { calls: unknown[][] } }).mock.calls;

/** A click leaves focus, and its ring, on what it hit; a play that clicks ends here. */
export function blurActive() {
  (document.activeElement as HTMLElement | null)?.blur?.();
}
