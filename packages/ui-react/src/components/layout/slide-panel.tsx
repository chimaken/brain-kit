import type { ReactNode, Ref } from "react";
import { openModal } from "../../lib/destination-start.js";
import { useCloseRequest } from "../../lib/use-close-request.js";
import { Overlay } from "@schlessera/brain-ui-kit";

/** Drawers use Overlay; panes are fixed regions beside the rail. */
type SlidePanelMode = "drawer" | "pane";
/** Native dialog dismissal vocabulary, implemented by Overlay. */
type SlidePanelClosedBy = "any" | "closerequest" | "none";

export function SlidePanel({
  open,
  onClose,
  title,
  wide,
  mode = "drawer",
  closedBy = "any",
  destination = false,
  panelRef,
  returnFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  wide?: boolean;
  mode?: SlidePanelMode;
  closedBy?: SlidePanelClosedBy;
  /**
   * A bar or rail destination (Sessions, Settings): the phone bar and the
   * rail stay uncovered and operable. An act's panel (Search, a running
   * Sync) keeps covering them.
   */
  destination?: boolean;
  /**
   * The panel itself (the drawer, or the pane's section), for a destination
   * that answers a press of itself (D52 N3): its scroll containers reset,
   * and a drawer's heading is the last focus stop.
   */
  panelRef?: Ref<HTMLElement>;
  returnFocus?: boolean;
  children: ReactNode;
}) {
  // A pane is no dialog, so Escape and Android back reach it through the
  // kit's close-request helper (#2577). A drawer is an Overlay, which has its
  // own. A pane that cannot be dismissed (closedBy="none") still takes the
  // request, so Android back does not leave the app, and refuses it.
  useCloseRequest(open && mode === "pane", () => {
    if (closedBy === "none" || openModal()) return false;
    onClose();
    return true;
  });

  if (mode === "pane") {
    if (!open) return null;
    return (
      <section
        ref={panelRef}
        aria-label={title}
        className="fixed top-0 bottom-0 right-0 tablet:left-[60px] laptop:left-[208px] z-panel flex flex-col overflow-hidden bg-surface"
      >
        {children}
      </section>
    );
  }

  return (
    <Overlay
      open={open}
      variant="panel"
      modal={!destination}
      size={wide ? "md" : "sm"}
      title={title}
      data-panel={title}
      closedBy={closedBy}
      onClose={onClose}
      surfaceRef={panelRef}
      returnFocus={returnFocus}
    >
      <div className="flex-1 overflow-y-auto">{children}</div>
    </Overlay>
  );
}
