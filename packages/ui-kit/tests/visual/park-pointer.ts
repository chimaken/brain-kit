import { expect } from "vitest";
import { page, userEvent } from "vitest/browser";

/**
 * The browser outlives each file, so an earlier spec can leave the real
 * pointer over a control (the volume-card determinism failure on #4559).
 * Park it in the viewport's bottom-right corner and prove no subject is
 * hovered. Return the point so callers can also check their own hit targets.
 */
export async function parkPointer() {
  const spot = document.createElement("div");
  spot.style.cssText = "position:fixed;right:0;bottom:0;width:4px;height:4px";
  document.body.append(spot);
  const box = spot.getBoundingClientRect();
  const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  try {
    await userEvent.hover(page.elementLocator(spot));
  } finally {
    spot.remove();
  }
  const hovered = [...document.querySelectorAll("#storybook-root :hover, [data-part] :hover")].map(
    (el) => el.outerHTML.slice(0, 60),
  );
  expect(hovered, "nothing in the subject is hovered").toEqual([]);
  return point;
}
