import { forwardRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";

import { Icon, type IconName } from "./Icon.js";

export interface IconButtonProps {
  /** Accessible name in every state, also used as the title. */
  name: string;
  /** Exactly one of icon or glyph supplies the drawing. */
  icon?: IconName;
  glyph?: ReactNode;
  tone?: "mute" | "danger" | "overlay";
  size?: "md" | "sm";
  disabled?: boolean;
  expanded?: boolean;
  haspopup?: "menu" | "dialog";
  controls?: string;
  tabIndex?: number;
  /**
   * Keep a `sm` button's 28px paint under a coarse pointer and extend its
   * tap target to 44px past the paint instead (`.bk-hit`, #3252, #5243), as
   * `Button`'s `reach` does. Without it, D55 grows a `sm` button's paint to
   * 44px under a coarse pointer. The caller keeps the gap the reach needs:
   * 8px to a neighbour that does not reach, 16px to one that does. A `md`
   * button is already 44px and gains nothing.
   */
  reach?: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Host positioning only, merged last. Wrap the control for host visibility rules. */
  style?: CSSProperties;
  [data: `data-${string}`]: string | undefined;
}

/** A native icon control; DiscButton remains reserved for transcript discs. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    name,
    icon,
    glyph,
    tone = "mute",
    size = "md",
    disabled,
    expanded,
    haspopup,
    controls,
    tabIndex,
    reach,
    onClick,
    style,
    ...data
  },
  ref,
) {
  if ((icon !== undefined) === (glyph !== undefined)) {
    throw new Error("IconButton requires exactly one of icon or glyph");
  }
  return (
    <button
      {...data}
      ref={ref}
      type="button"
      className={reach ? "bk-control bk-icon-btn bk-hit" : "bk-control bk-icon-btn"}
      data-tone={tone}
      data-size={size}
      data-reach={reach ? "" : undefined}
      aria-label={name}
      title={name}
      disabled={disabled}
      aria-expanded={expanded}
      aria-haspopup={haspopup}
      aria-controls={controls}
      tabIndex={tabIndex}
      onClick={onClick}
      style={style}
    >
      <span className="bk-icon-btn-glyph" aria-hidden="true">
        {icon ? <Icon icon={icon} size={size === "sm" ? 14 : 16} /> : glyph}
      </span>
    </button>
  );
});
