import type { KeyboardEvent } from "react";

/** The elements whose own keys a guarded card leaves alone. */
const FIELDS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * Enter and Space answer an approval once per press (#5560).
 *
 * A held key repeats, and after an answer focus may sit on the next card's
 * control, so a repeat could answer card after card. A key pressed inside an
 * input method's composition is text being typed, never an answer. Bound in
 * the capture phase on an approval card's root (`onKeyDownCapture`), this
 * stops either keydown before it reaches the control it lands on, so every
 * button in the card, the kit `Button` and a native one alike, takes only a
 * fresh press. A field inside the card keeps its own keys. A row that revokes
 * what an approval allowed binds it the same way (#5579): a held key would
 * revoke the next row's grant once focus moved there.
 *
 * The single-letter answers apply the same two checks on their own
 * (`singleKey`, packages/ui-react/src/lib/single-key.ts).
 *
 * Shared first-party through `/internal`: not supported API.
 */
export function guardApprovalActivation(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (!event.repeat && !event.nativeEvent.isComposing) return;
  // Read by tag, not by element class: the check runs wherever the card is drawn.
  const target = event.target as Partial<HTMLElement> | null;
  if (target?.isContentEditable || FIELDS.has(target?.tagName ?? "")) return;
  event.preventDefault();
  event.stopPropagation();
}
