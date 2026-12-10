import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

/** One owner of focus recovery: the cards drawn under it, and the call a refused press makes. */
interface RefusalFocus {
  cards: Set<RefObject<HTMLElement | null>>;
  refused(): void;
}

const Owner = createContext<RefusalFocus | null>(null);

/**
 * The owner's state: after a refused press, once React has committed, focus
 * that fell to the page goes to the card drawn under the owner now.
 */
function useRefusalFocus(): RefusalFocus {
  const [cards] = useState(() => new Set<RefObject<HTMLElement | null>>());
  const [refusals, setRefusals] = useState(0);
  useLayoutEffect(() => {
    if (refusals === 0) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
    for (const card of cards) {
      if (card.current?.isConnected) {
        card.current.focus();
        return;
      }
    }
  }, [cards, refusals]);
  const refused = useCallback(() => setRefusals((count) => count + 1), []);
  return useMemo(() => ({ cards, refused }), [cards, refused]);
}

/**
 * Owns focus recovery for the approval cards drawn inside it (#5579). Put it
 * where it stays mounted whatever shape its card redraws as: a read card and a
 * mail card are different components, so when the host makes a card the other
 * kind, the component that saw the refused press is gone after the redraw and
 * cannot move focus itself. The owner outlives it and focuses the card drawn
 * in its place. Inside another owner it defers to that one, so one owner, the
 * outermost, answers for a card wherever it is drawn.
 */
export function RefusedPressFocus({ children }: { children: ReactNode }) {
  const outer = useContext(Owner);
  const own = useRefusalFocus();
  return createElement(Owner.Provider, { value: outer ?? own }, children);
}

/**
 * Keeps focus on an approval card whose press was refused (#5560). A refused
 * press puts focus back on the control that was pressed, but when the host
 * made the card another request, the redraw that lands in the same commit can
 * take that control away: a mail write that became one this app cannot read
 * has no Allow, and the reverse has no Don't allow. Focus would fall to the
 * page. The returned call, made after a refused press, checks once React has
 * committed: focus that fell goes to the card drawn now, which still answers
 * to its keys and leads to its controls, so a second press of the same key
 * cannot answer the new request by accident.
 *
 * `card` is the card's focus target, registered with the nearest owner
 * (`RefusedPressFocus`). It is a group named as the card, so focus that comes
 * back to it is announced as the card. Without an owner above it, the card
 * owns its own recovery, which holds only while the card stays mounted
 * whatever its request becomes, as the Actions pane's card does.
 */
export function useRefusedPressFocus(card: RefObject<HTMLElement | null>): () => void {
  const outer = useContext(Owner);
  const own = useRefusalFocus();
  const owner = outer ?? own;
  useLayoutEffect(() => {
    owner.cards.add(card);
    return () => {
      owner.cards.delete(card);
    };
  }, [owner, card]);
  return owner.refused;
}
