/**
 * What an element draws, read as text: each text node as written, each
 * hidden-character chip as the marker it shows (its visible child, never its
 * `data-hidden-char`), the gutter's line numbers and the screen reader's words
 * left out. It reads whatever the element holds, so text drawn some other way
 * is read as it is drawn.
 *
 * The happy-dom tests and the stories' play functions both read through this
 * one copy. It compares node types by number because Bun has no global `Node`.
 */
export function drawnText(el: Element): string {
  let out = "";
  for (const child of el.childNodes) {
    if (child.nodeType === 3 /* Node.TEXT_NODE */) out += child.nodeValue ?? "";
    if (child.nodeType !== 1 /* Node.ELEMENT_NODE */) continue;
    const e = child as Element;
    if (e.hasAttribute("data-line-number") || e.classList.contains("bk-sr-only")) continue;
    out += drawnText(e);
  }
  return out;
}
