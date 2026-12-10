/**
 * Whether a status region reaches a screen reader, and what each region in a
 * scope says (#5569, #5584, #5599).
 *
 * A region a screen reader never meets announces nothing, however its text
 * changes: one that is `hidden`, `inert`, sits under `aria-hidden="true"`, or
 * is removed by its style (`display: none` on it or an ancestor,
 * `content-visibility: hidden` on it or an ancestor, or a computed
 * `visibility: hidden`), and one marked `aria-live="off"`, which silences its
 * changes. Being visually hidden the kit's way (`bk-sr-only`, clipped to a
 * pixel, or an empty box clipped to nothing) is not one of them: that keeps it
 * in the accessibility tree. A region inside a subtree marked busy may be
 * held back until the subtree stops being busy.
 *
 * An exposed region can still hide its own words: each text it holds is
 * checked too, with every element between it and the region, so a running
 * word or a failure drawn `hidden` (or any of the above) inside an exposed
 * region is found, not passed for being inside it.
 *
 * The happy-dom tests and the stories' play functions both read through this
 * one copy. It reads styles from the element's own window, so it holds in
 * either.
 */

type View = Window | null;

/** Why `at` removes itself and what it holds from a screen reader, or null. */
function removal(at: Element, view: View): string | null {
  if (at.hasAttribute("hidden")) return "hidden";
  if (at.hasAttribute("inert")) return "inert";
  if (at.getAttribute("aria-hidden") === "true") return "aria-hidden";
  const style = view?.getComputedStyle(at);
  if (style?.display === "none") return "display: none";
  // It keeps its own box but skips its contents, which is all a region says.
  if (style?.getPropertyValue("content-visibility") === "hidden")
    return "content-visibility: hidden";
  return null;
}

/** Inherited, so the computed value on the element that holds the words is the one that counts. */
function invisible(at: Element, view: View): string | null {
  const visibility = view?.getComputedStyle(at).visibility;
  return visibility === "hidden" || visibility === "collapse" ? `visibility: ${visibility}` : null;
}

/** Whether `at` silences the changes inside it. */
const silent = (at: Element) => at.getAttribute("aria-live") === "off";

/** Every non-blank text inside `region`, with the element that holds it. */
function words(region: Element): { text: string; holder: Element }[] {
  const out: { text: string; holder: Element }[] = [];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const text = child.nodeValue ?? "";
        if (text.trim() !== "") out.push({ text, holder: node as Element });
      } else if (child.nodeType === 1) walk(child);
    }
  };
  walk(region);
  return out;
}

/** Why `region` is hidden from a screen reader, as a sentence, or null when it is exposed. */
export function hiddenFromScreenReaders(region: Element): string | null {
  const view = region.ownerDocument.defaultView as View;
  for (let at: Element | null = region; at; at = at.parentElement) {
    const who = at === region ? "the region" : `its ancestor <${at.tagName.toLowerCase()}>`;
    const why = removal(at, view);
    if (why) return `${who} is ${why}`;
  }
  // Inherited, so the region's own computed value is the one that counts.
  const visibility = invisible(region, view);
  if (visibility) return `the region is ${visibility}`;
  if (silent(region)) return 'the region is aria-live="off"';
  // The region is exposed: now each of its words, through every element between it and the region.
  for (const { text, holder } of words(region)) {
    for (let at: Element | null = holder; at && at !== region; at = at.parentElement) {
      const why = removal(at, view) ?? (silent(at) ? 'aria-live="off"' : null);
      if (why) return `its words "${text}" sit in a <${at.tagName.toLowerCase()}> that is ${why}`;
    }
    const why = holder === region ? null : invisible(holder, view);
    if (why) return `its words "${text}" sit in a <${holder.tagName.toLowerCase()}> that is ${why}`;
  }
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
