import { forwardRef, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode, Ref, RefObject } from "react";

import { assignRef } from "../internal/assign-ref.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { accent, color, font, token, z } from "../tokens.js";
import { DiscButton } from "./DiscButton.js";
import { Overlay, type OverlayCloseReason } from "./Overlay.js";

/**
 * The chat policy disc and its panel (D59).
 *
 * The states, in the record's codes: `normal` S1, `review` S2, `recording` S3,
 * `restricted` S4 and `unknown` S5. Strict (S6) is not a state of its own but a
 * pip over any of them. The kit draws and names a state; the consumer derives
 * it from the host's projection and owns every action.
 */
export type ChatPolicyState = "normal" | "review" | "recording" | "restricted" | "unknown";

/** Each state's glyph. Every state is a different shape, so none relies on colour. */
export const CHAT_POLICY_GLYPH: Record<ChatPolicyState, IconName> = {
  normal: "secure",
  review: "policy",
  recording: "policy-recording",
  restricted: "policy-restricted",
  unknown: "unverified",
};

const inputs = (count: number) => `${count} ${count === 1 ? "input" : "inputs"} to review`;

/** The state in words: the panel's title. */
export function chatPolicyTitle(
  state: ChatPolicyState,
  opts: { count?: number; strict?: boolean } = {},
): string {
  const words =
    state === "normal"
      ? "Normal policy"
      : state === "review"
        ? inputs(opts.count ?? 0)
        : state === "recording"
          ? "Recording input…"
          : state === "restricted"
            ? "Restricted for this chat"
            : "Policy state unknown";
  return opts.strict ? `${words} · Strict` : words;
}

/**
 * The disc's accessible name: the act, then the full state, for example
 * "Chat policy: restricted for this chat, 2 inputs to review".
 */
export function chatPolicyName(
  state: ChatPolicyState,
  opts: { count?: number; strict?: boolean } = {},
): string {
  const count = opts.count ?? 0;
  const parts = [
    state === "review"
      ? inputs(count)
      : chatPolicyTitle(state)
          .replace(/…$/, "")
          .replace(/^\w/, (c) => c.toLowerCase()),
  ];
  if (state !== "review" && count > 0) parts.push(inputs(count));
  if (opts.strict) parts.push("Strict");
  return `Chat policy: ${parts.join(", ")}`;
}

const badge = (count: number) => (count > 99 ? "99+" : String(count));

export interface PolicyDiscProps {
  state: ChatPolicyState;
  /** Inputs waiting for review. A positive count prints a badge in any state. */
  count?: number;
  /** The chat's confirmed profile is Strict: a lock pip. */
  strict?: boolean;
  /** Whether its panel is open. */
  expanded: boolean;
  /** The panel's id. */
  controls?: string;
  onClick: () => void;
  /** Merged onto the button, last, for host positioning. */
  style?: CSSProperties;
}

/**
 * The chat policy disc: a `DiscButton` anchored at its start, top-left of the
 * transcript. At rest the glyph, the count badge, the pending ring and the
 * Strict pip print the state; hover or focus expands "Chat policy" rightward,
 * the act's name and never the state (D22). Drawn in every state.
 */
export const PolicyDisc = forwardRef<HTMLButtonElement, PolicyDiscProps>(
  function PolicyDisc(p, ref) {
    const count = Math.max(0, Math.floor(p.count ?? 0));
    const amber = p.state === "review" || p.state === "recording" || p.state === "restricted";
    return (
      <DiscButton
        buttonRef={ref}
        name={chatPolicyName(p.state, { count, strict: p.strict })}
        icon={CHAT_POLICY_GLYPH[p.state]}
        tone={amber ? "amber" : "mute"}
        label="Chat policy"
        anchor="start"
        badge={count > 0 ? badge(count) : undefined}
        pip={p.strict ? "scope" : undefined}
        ring={p.state === "recording" ? "pending" : p.state === "unknown" ? "dashed" : undefined}
        expanded={p.expanded}
        controls={p.controls}
        onClick={p.onClick}
        style={p.style}
      />
    );
  },
);

export interface ChatPolicyPanelProps {
  id?: string;
  open: boolean;
  /** Below 480px: a bottom sheet. From 480px: a popover anchored to `anchor`. */
  phone: boolean;
  /** The disc. The popover hangs from it, and focus returns to it on close. */
  anchor: RefObject<HTMLElement | null>;
  state: ChatPolicyState;
  count?: number;
  strict?: boolean;
  /** Overrides the state words in the header. */
  title?: string;
  /** P1: the state's most important reason. */
  reason?: ReactNode;
  /** P2: what the restriction does, only while restricted. */
  effects?: ReactNode;
  /** P3: the inputs to review, oldest first. */
  review?: ReactNode;
  /** P4: the accepted history, one collapsed line. */
  accepted?: ReactNode;
  /** P5: the chat's profile and limits (`ChatProfileGroup`). */
  chat?: ReactNode;
  /** P6: trusted sources, what the record covers, and S4's primary action. */
  footer?: ReactNode;
  /** The header's title, a script-only focus stop (`tabIndex=-1`). */
  headingRef?: Ref<HTMLHeadingElement>;
  /** Takes focus on open instead of the title. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus goes on close, read when it closes; null leaves it to the consumer. Default: `anchor`. */
  returnFocus?: () => HTMLElement | null;
  /** A request only: the caller owns `open`. */
  onClose: (reason: OverlayCloseReason) => void;
}

const GAP = 6;
const EDGE = 16;
const WIDTH = 360;

/**
 * One panel for the chat's policy: header (P1), then the slots P2–P6 in that
 * order, each drawn only when given. The kit owns the shell (sheet or
 * popover, Escape, outside press, focus in and back to the disc); the
 * consumer fills the slots and owns every action in them. There is no bulk
 * accept slot: review is one input at a time.
 */
export function ChatPolicyPanel(p: ChatPolicyPanelProps) {
  const fallbackId = useId();
  const id = p.id ?? fallbackId;
  const headingId = `${id}-title`;
  const heading = useRef<HTMLHeadingElement | null>(null);
  const setHeading = (node: HTMLHeadingElement | null) => {
    heading.current = node;
    assignRef(p.headingRef, node);
  };
  const glyph = CHAT_POLICY_GLYPH[p.state];
  const amber = p.state === "review" || p.state === "recording" || p.state === "restricted";
  const title = p.title ?? chatPolicyTitle(p.state, { count: p.count, strict: p.strict });
  // On a phone the sheet's close button sits top-right, so the header clears it.
  const header = (
    <header
      data-policy-header=""
      style={{
        display: "grid",
        gridTemplateColumns: "auto 1fr",
        columnGap: 6,
        alignItems: "start",
        padding: p.phone ? "4px 52px 10px 4px" : "4px 4px 10px",
      }}
    >
      <span
        aria-hidden="true"
        style={{ marginTop: 5, marginLeft: 4, color: amber ? accent.amber.ink : color.inkMute }}
      >
        <Icon icon={glyph} size={18} />
      </span>
      <h2
        id={headingId}
        ref={setHeading}
        tabIndex={-1}
        data-policy-heading=""
        className="bk-policy-heading"
        style={{
          margin: 0,
          padding: "2px 4px",
          borderRadius: 6,
          font: `500 15px/1.4 ${font.body}`,
          color: color.ink,
          overflowWrap: "anywhere",
        }}
      >
        {title}
      </h2>
      {p.reason ? (
        <p
          data-policy-reason=""
          style={{
            gridColumn: 2,
            margin: "0 4px",
            font: `400 12px/1.5 ${font.body}`,
            color: color.inkDim,
            overflowWrap: "anywhere",
          }}
        >
          {p.reason}
        </p>
      ) : null}
    </header>
  );
  const slot = (name: string, label: string | undefined, node: ReactNode) =>
    node ? (
      <section
        data-policy-slot={name}
        aria-label={label}
        style={{ borderTop: `1px solid ${color.edge}`, padding: "8px 0" }}
      >
        {label ? (
          <h3
            style={{
              margin: 0,
              padding: "2px 8px 4px",
              font: `500 11px/1.5 ${font.mono}`,
              color: color.inkDim,
            }}
          >
            {label}
          </h3>
        ) : null}
        {node}
      </section>
    ) : null;
  const body = (
    <>
      {header}
      {slot("effects", "While restricted", p.effects)}
      {slot("review", "To review", p.review)}
      {slot("accepted", undefined, p.accepted)}
      {p.chat ? <div data-policy-slot="chat">{p.chat}</div> : null}
      {p.footer ? (
        <footer
          data-policy-slot="footer"
          style={{
            borderTop: `1px solid ${color.edge}`,
            padding: "8px 8px 4px",
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            alignItems: "center",
          }}
        >
          {p.footer}
        </footer>
      ) : null}
    </>
  );

  if (p.phone) {
    return (
      <Overlay
        id={id}
        open={p.open}
        variant="sheet"
        labelledBy={headingId}
        closeLabel="Close chat policy"
        data-policy-panel="sheet"
        initialFocus={p.initialFocus ?? heading}
        returnFocus={() => (p.returnFocus ? p.returnFocus() : p.anchor.current)}
        onClose={p.onClose}
      >
        <div style={{ padding: "8px 8px 16px" }}>{body}</div>
      </Overlay>
    );
  }
  return (
    <PolicyPopover {...p} id={id} headingId={headingId} heading={heading}>
      {body}
    </PolicyPopover>
  );
}

function PolicyPopover(
  p: ChatPolicyPanelProps & {
    id: string;
    headingId: string;
    heading: RefObject<HTMLHeadingElement | null>;
    children: ReactNode;
  },
) {
  const surface = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });

  // Absolute, not fixed: only Overlay owns fixed layers in the kit. The
  // popover hangs from the disc in viewport terms, converted to its own
  // containing block, so it works wherever the consumer renders it.
  useLayoutEffect(() => {
    if (!p.open) return;
    const measure = () => {
      const rect = latest.current.anchor.current?.getBoundingClientRect();
      const self = surface.current;
      if (!rect || !self) return;
      const view = document.documentElement.clientWidth;
      const width = Math.min(WIDTH, view - 2 * EDGE);
      const top = rect.bottom + GAP,
        left = Math.max(EDGE, Math.min(rect.left, view - EDGE - width));
      const parent = self.offsetParent as HTMLElement | null;
      const origin =
        !parent || parent === document.body
          ? { top: -window.scrollY, left: -window.scrollX }
          : (() => {
              const box = parent.getBoundingClientRect();
              return {
                top: box.top + parent.clientTop - parent.scrollTop,
                left: box.left + parent.clientLeft - parent.scrollLeft,
              };
            })();
      // The bottom is the nearest clipping ancestor's, not the viewport's: a
      // transcript that ends above the composer clips what hangs past it.
      let bottom = window.innerHeight;
      held.clip = null;
      for (
        let node = self.parentElement;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        if (style.overflowY !== "visible" || style.overflowX !== "visible") {
          held.clip = node;
          bottom = Math.min(bottom, node.getBoundingClientRect().bottom);
          break;
        }
      }
      // Never taller than the room left: a clipped bottom cannot be scrolled to.
      setPlace({
        top: top - origin.top,
        left: left - origin.left,
        maxHeight: Math.max(0, bottom - top - GAP),
      });
    };
    const held: { clip: HTMLElement | null } = { clip: null };
    measure();
    window.addEventListener("resize", measure);
    // The clipping box can shrink without a window resize (a growing composer).
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (held.clip && observer) observer.observe(held.clip);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [p.open]);

  // Focus moves in once placed, and back to the disc on close.
  const opened = useRef(false);
  useEffect(() => {
    if (p.open && place && !opened.current) {
      opened.current = true;
      const target = latest.current.initialFocus?.current;
      (target ?? latest.current.heading.current)?.focus({ preventScroll: true });
      // A target further down the panel scrolls into the panel's view; the page does not move.
      target?.scrollIntoView({ block: "nearest" });
    }
    if (!p.open && opened.current) {
      opened.current = false;
      // After the closing press has finished moving focus: a press on nothing
      // focusable leaves the body focused, and focus goes back to the disc. A
      // press on another control keeps that control's focus.
      const back = () => {
        const active = document.activeElement;
        if (active && active !== document.body && active.isConnected) return;
        const target = latest.current.returnFocus
          ? latest.current.returnFocus()
          : latest.current.anchor.current;
        target?.focus();
      };
      back();
      const timer = setTimeout(back, 0);
      return () => clearTimeout(timer);
    }
  }, [p.open, place]);

  // A press outside the panel and the disc closes it. The disc toggles it itself.
  useEffect(() => {
    if (!p.open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        !target ||
        surface.current?.contains(target) ||
        latest.current.anchor.current?.contains(target)
      )
        return;
      // Something layered above the panel (a modal it opened) is not outside.
      if ((target as Element).closest?.("dialog[open]")) return;
      latest.current.onClose("scrim");
    };
    // Escape closes it wherever focus is, since a non-modal popover lets Tab
    // leave it, unless something layered above it (a modal) takes the key.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const active = document.activeElement;
      if (active && !surface.current?.contains(active) && active.closest("dialog[open]")) return;
      event.preventDefault();
      latest.current.onClose("escape");
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [p.open]);

  if (!p.open) return null;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    p.onClose("escape");
  };
  return (
    <div
      ref={surface}
      id={p.id}
      role="dialog"
      aria-labelledby={p.headingId}
      data-policy-panel="popover"
      onKeyDown={keys}
      style={{
        position: "absolute",
        top: place?.top ?? 0,
        left: place?.left ?? 0,
        visibility: place ? undefined : "hidden",
        zIndex: z.popover,
        boxSizing: "border-box",
        width: WIDTH,
        maxWidth: `calc(100vw - ${2 * EDGE}px)`,
        maxHeight: place?.maxHeight ?? 320,
        overflowY: "auto",
        overscrollBehavior: "contain",
        borderRadius: 12,
        padding: 8,
        background: color.raised,
        boxShadow: `0 12px 36px ${token("palette-shadow")}`,
      }}
    >
      {p.children}
    </div>
  );
}
