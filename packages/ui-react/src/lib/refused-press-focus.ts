import { useCallback, useLayoutEffect, useState, type RefObject } from "react";

/**
 * Keeps focus on an approval card whose press was refused (#5560). A refused
 * press puts focus back on the control that was pressed, but when the host
 * made the card another request, the redraw that lands in the same commit can
 * take that control away: a mail write that became one this app cannot read
 * has no Allow, and the reverse has no Don't allow. Focus would fall to the
 * page. The returned call, made after a refused press, checks once React has
 * committed: focus that fell goes to the card itself, which still answers to
 * its keys and leads to its controls, so a second press of the same key
 * cannot answer the new request by accident.
 */
export function useRefusedPressFocus(card: RefObject<HTMLElement | null>): () => void {
  const [refusals, setRefusals] = useState(0);
  useLayoutEffect(() => {
    if (refusals === 0) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
    if (card.current?.isConnected) card.current.focus();
  }, [card, refusals]);
  return useCallback(() => setRefusals((count) => count + 1), []);
}
