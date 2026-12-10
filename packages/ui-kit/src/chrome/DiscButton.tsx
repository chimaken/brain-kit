import type { CSSProperties, ReactNode, Ref } from "react";

import { Icon, type IconName } from "../primitives/Icon.js";
import { accent, color, font } from "../tokens.js";

/**
 * The overlay disc: a 32px paint inside a 44px button (D52 §7).
 *
 * It draws transcript controls (Search, New chat, scroll-to-latest and the
 * chat policy disc, D59) and overlay dismissal controls. Rail rows, pills and
 * chips have their own components.
 *
 * **The paint is not the target.** The button is a 44px box; the disc is
 * painted inside it. `anchor="end"` (the default) puts the paint against the
 * box's right edge, so the box reaches 12px left and 6px up and down but not
 * right, and never sits over a classic scrollbar. `anchor="center"` centres
 * the paint, reaching 6px on every side. `anchor="start"` mirrors `end`: the
 * paint sits against the box's left edge, the box reaches 12px right, and the
 * label expands rightward (the chat policy disc, top-left, D59).
 *
 * **Tone is rest ink.** `ink` marks the primary action (New chat); `mute`
 * the secondary one (Search) and the navigation aid (scroll-to-latest). The
 * fill, edge and shadow are the same in both, so the discs read as one family.
 * `amber` is a state colour for the chat policy disc, which never relies on it
 * alone: its glyph changes shape with the state.
 *
 * **Marks on the paint** print state at rest, as D22 requires: `badge` is a
 * short count over the glyph's top-right, `pip` a small glyph over its
 * bottom-right, and `ring` a pending pulse (static under reduced motion) or a
 * dashed edge for an unknown state. All are `aria-hidden`: `name` carries
 * the same facts in words.
 *
 * **The label is the act's name, never its state, effect or cost.** With a
 * pointer hovering or keyboard focus on it, the disc expands leftward into a
 * pill printing `label`. That is the one hover in the family, and it reveals
 * a word the accessible name already carries, so D22's rule holds: anything a
 * user needs to decide (state, effect, cost) must be printed at rest by
 * whatever owns it, not put here. There is no confirmation state: New chat
 * keeps every session's draft (D52 §5), so there is nothing to confirm. The
 * word is `aria-hidden`; `name` is the accessible name in every state. Under
 * `prefers-reduced-motion` the pill opens without a transition.
 *
 * A labelled disc carries no `title`: the expanded word is the same word, and
 * a delayed tooltip would print it twice. An unlabelled one keeps `title` set
 * to `name`, as the scroll disc always had.
 *
 * Positioning is the caller's: pass `style` (for one disc) or put discs in a
 * `DiscRow`, which a caller positions instead.
 */
export interface DiscButtonProps {
  /** The accessible name, in every state. */
  name: string;
  icon: IconName;
  tone?: "ink" | "mute" | "amber";
  /** The word the disc expands to on hover and keyboard focus. */
  label?: string;
  anchor?: "end" | "center" | "start";
  /** A short count printed over the glyph, at rest. */
  badge?: string;
  /** A small secondary glyph over the glyph's bottom-right, at rest. */
  pip?: IconName;
  /** `pending` pulses (static under reduced motion); `dashed` draws a dashed edge. */
  ring?: "pending" | "dashed";
  /** For a disc that opens a panel: `aria-expanded`, `aria-controls` and `aria-haspopup="dialog"`. */
  expanded?: boolean;
  controls?: string;
  /** The button element, for a consumer that returns focus to it. */
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => void;
  /** Merged onto the button, last, for host positioning. */
  style?: CSSProperties;
}

export function DiscButton(p: DiscButtonProps) {
  return <DiscButtonView {...p} />;
}

function DiscButtonView({ buttonRef, ...p }: DiscButtonProps) {
  const anchor = p.anchor ?? "end";
  const ink = p.tone === "ink" ? color.ink : p.tone === "amber" ? accent.amber.ink : color.inkMute;
  const box: CSSProperties = {
    // A button's UA font, border and padding are not the kit's.
    appearance: "none",
    margin: 0,
    border: "none",
    background: "transparent",
    font: "inherit",
    color: ink,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: anchor === "end" ? "flex-end" : anchor === "start" ? "flex-start" : "center",
    flex: "none",
    boxSizing: "border-box",
    height: 44,
    minWidth: 44,
    padding: anchor === "end" ? "0 0 0 12px" : anchor === "start" ? "0 12px 0 0" : "0 6px",
    cursor: "pointer",
    WebkitTapHighlightColor: "transparent",
    ...p.style,
  };
  // Geometry, fill, edge and the hover/focus expansion live in `tokens.css`
  // (`.bk-disc`): a pseudo-class cannot be written in a `style` object, and an
  // inline fill or padding would beat the stylesheet's expanded state.
  const paint: CSSProperties = { color: ink };
  return (
    <button
      ref={buttonRef}
      type="button"
      className="bk-disc"
      data-tone={p.tone ?? "mute"}
      data-ring={p.ring}
      aria-label={p.name}
      aria-haspopup={p.expanded === undefined ? undefined : "dialog"}
      aria-expanded={p.expanded}
      aria-controls={p.controls}
      title={p.label ? undefined : p.name}
      onClick={p.onClick}
      style={box}
    >
      <span className="bk-disc-paint" style={paint}>
        <span className="bk-disc-glyph">
          <Icon icon={p.icon} size={16} color={ink} />
          {p.badge ? (
            <span className="bk-disc-badge" aria-hidden="true">
              {p.badge}
            </span>
          ) : null}
          {p.pip ? (
            <span className="bk-disc-pip" aria-hidden="true">
              <Icon icon={p.pip} size={8} />
            </span>
          ) : null}
        </span>
        {p.label ? (
          <span
            className="bk-disc-label"
            aria-hidden="true"
            style={{ font: `500 12px/1 ${font.body}`, color: ink }}
          >
            {p.label}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/**
 * The right-anchored row the overlay discs share (D52 §8).
 *
 * Children render left to right in DOM order, which is also their tab order:
 * Search before New chat. The row is anchored at its right edge, so when a
 * disc expands into its pill the row grows leftward and pushes the discs
 * before it. Boxes sit edge to edge, so two end-anchored paints are 12px
 * apart and no box covers another's paint: they cannot overlap at any width.
 *
 * `style` is merged last, for host positioning (`position: absolute` and its
 * offsets in the message area).
 */
export interface DiscRowProps {
  /** Names the group for assistive technology. */
  label?: string;
  children?: ReactNode;
  style?: CSSProperties;
}

export function DiscRow(p: DiscRowProps) {
  return (
    <div
      role={p.label ? "group" : undefined}
      aria-label={p.label}
      className="bk-disc-row"
      style={{
        display: "flex",
        flexDirection: "row",
        justifyContent: "flex-end",
        alignItems: "center",
        gap: 0,
        ...p.style,
      }}
    >
      {p.children}
    </div>
  );
}
