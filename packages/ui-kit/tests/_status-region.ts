/**
 * Whether a status region reaches a screen reader, and what each region in a
 * scope says (#5569, #5584).
 *
 * A region a screen reader never meets announces nothing, however its text
 * changes: one that is `hidden`, sits under `aria-hidden="true"`, or is
 * removed by its style (`display: none` on it or an ancestor, or a computed
 * `visibility: hidden`). Being visually hidden the kit's way (`bk-sr-only`,
 * clipped to a pixel, or an empty box clipped to nothing) is not one of them:
 * that keeps it in the accessibility tree. A region inside a subtree marked
 * busy may be held back until the subtree stops being busy.
 *
 * The happy-dom tests and the stories' play functions both read through this
 * one copy. It reads styles from the element's own window, so it holds in
 * either.
 */

/** Why `region` is hidden from a screen reader, as a sentence, or null when it is exposed. */
export function hiddenFromScreenReaders(region: Element): string | null {
  const view = region.ownerDocument.defaultView;
  for (let at: Element | null = region; at; at = at.parentElement) {
    const who = at === region ? "the region" : `its ancestor <${at.tagName.toLowerCase()}>`;
    if (at.hasAttribute("hidden")) return `${who} is hidden`;
    if (at.getAttribute("aria-hidden") === "true") return `${who} is aria-hidden`;
    if (view?.getComputedStyle(at).display === "none") return `${who} is display: none`;
  }
  // Inherited, so the region's own computed value is the one that counts.
  const visibility = view?.getComputedStyle(region).visibility;
  if (visibility === "hidden" || visibility === "collapse")
    return `the region is visibility: ${visibility}`;
  return null;
}

/** How a screen reader meets `region`'s changes: "announced", or why not. */
export function heard(region: Element): string {
  return (
    hiddenFromScreenReaders(region) ??
    (region.closest("[aria-busy='true']") ? "held back inside a busy subtree" : "announced")
  );
}

/**
 * What `scope`'s status regions say, each with how a screen reader meets it
 * (`heard`). Empty regions say nothing.
 */
export function spoken(scope: ParentNode): [string, string][] {
  return [...scope.querySelectorAll("[role='status']")]
    .filter((el) => el.textContent !== "")
    .map((el) => [el.textContent ?? "", heard(el)]);
}
