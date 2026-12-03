import { GhostBand } from "../internal/GhostBand.js";
import { useId, useRef, type CSSProperties, type KeyboardEvent } from "react";

import { Chip } from "../primitives/Chip.js";
import {
  GhostIconSlot,
  Ghosted,
  ghostLength,
  useArrival,
  useLastLengths,
  useLoadingValue,
} from "../internal/GhostText.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { StatusDot } from "../primitives/StatusDot.js";
import { edgeFor, focusEdge, focusSibling } from "../internal/roving.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font, token } from "../tokens.js";
import type { FileKind, Tone, ViewState } from "../types.js";

/**
 * File tree row. `badge` is the unprocessed count — the one badge in the tree —
 * `flag` is a dot meaning the folder needs attention, and `meta` is a child
 * count or a staleness note. All three optional.
 *
 * `view` swaps the whole row for a `Placeholder` at row size, with this
 * component's own copy: "Empty folder", "Folder unreadable / Permission denied
 * on the host." Both overridable through `stateMessage` / `stateDetail`.
 *
 * Loading is the row itself in ghost text (#1116): borderless as before, at
 * its depth, with the name as a sans ghost — as long as `label` when the
 * listing already gave it, else the last name shown, else 14 characters. A
 * `kind` given while loading draws its real chevron and icon; without one the
 * icon is a 14px outline slot.
 *
 * The error variant's retry becomes a real control when the caller passes
 * `onStateAction`, and stays the label the source draws when they do not. The
 * source has no such prop — it relies on its editor to wire buttons — so this
 * is the one place this port widens the API, and it widens it in the direction
 * the design's own gating rule already points: a control with no handler is
 * not a control. `onClick` is NOT reused for it, because "open this" and "try
 * the fetch again" are different actions and a callback that means both is a
 * bug waiting for its first caller.
 *
 * EVERY OPERABLE ROW IS A `treeitem`, folder and file alike, and that is a
 * deliberate correction to the source rather than a port (wave 1b). The source
 * picks per row — `treeitem` for a folder, `option` for a file — and the two
 * are unsatisfiable together: `treeitem` requires a `tree` parent and `option`
 * requires a `listbox`, so whichever container the caller renders, half the
 * rows are invalid inside it. Axe failed both halves at once — `aria-required-
 * parent` on the rows and `aria-required-children` on the tree holding them —
 * and no call site could have fixed it, because the container it would need
 * does not exist. The design's own role table names `button` / `treeitem` for
 * this component and never mentions `option`, so `treeitem` is also the reading
 * that matches the spec. `docs/decisions/design-feedback.md` records the divergence.
 *
 * `aria-expanded` still tells a folder from a file, which is the distinction
 * the role was carrying, and it is the attribute a tree is read by anyway.
 *
 * The `tree` container is still the CALLER'S — this component is one row and
 * cannot render it — and the stories show the wrapper. That part is unchanged.
 */
export interface FileRowProps {
  /** `ready` renders the row; the other three render a `Placeholder`. */
  view?: ViewState;
  /** The design calls it `label`, not `name`, because `name` is reserved by the
   * source's own import syntax. Kept, so catalog and code stay comparable. */
  label?: string;
  kind?: FileKind;
  /** Indent level; each step is 22px. */
  depth?: number;
  /** Unprocessed count. */
  badge?: string;
  meta?: string;
  metaTone?: Tone;
  /** A left-edge dot: stale, failing, or fine. */
  flag?: Tone;
  /** The row the viewer is on. Amber glyph, raised ground. */
  active?: boolean;
  /** Name colour override. */
  tone?: Tone;
  stateMessage?: string;
  stateDetail?: string;
  stateAction?: string;
  /** Makes the error state's retry real. See the note above. */
  onStateAction?: () => void;
  onClick?: () => void;
  /** → on a closed folder calls `onFold(true)`; ← on an open one calls
   * `onFold(false)`. Bound only when passed, and only on a `treeitem`. */
  onFold?: (open: boolean) => void;
}

const ICONS: Record<FileKind, IconName> = {
  folder: "folder",
  open: "folder-open",
  file: "file",
  image: "image",
};

export function FileRow(p: FileRowProps) {
  const kind = p.kind || "folder";
  const open = kind === "open";
  const active = p.active === true;
  const depth = Number(p.depth) || 0;
  const act = Boolean(p.onClick) && p.view !== "loading";
  const view = p.view || "ready";
  const loading = view === "loading";
  const frame = useRef<HTMLDivElement>(null);
  const arriving = useArrival(loading, frame);
  // The ghost's seed is this instance — kept per item key, not per list
  // position — so re-ranking a row never regenerates its glyphs.
  const id = useId();
  const label = p.label ?? "notes";
  const last = useLastLengths(view === "ready", { name: label.length, kind });
  const nameLength = useLoadingValue(loading, ghostLength(last.name, p.label?.length, 14));
  // While loading, the kind is data unless the caller already has it or this
  // row showed one before; then its chevron and icon are drawn from frame 1.
  const loadingKind = p.kind ?? last.kind;
  const kindKnown = !loading || loadingKind !== undefined;
  const drawn = loading && loadingKind ? loadingKind : kind;
  const reserved: CSSProperties | undefined = loading ? { visibility: "hidden" } : undefined;

  if (view !== "ready" && !loading) {
    return (
      <Placeholder
        variant={view}
        message={
          p.stateMessage ??
          (view === "empty" ? "Empty folder" : view === "error" ? "Folder unreadable" : undefined)
        }
        detail={p.stateDetail ?? (view === "error" ? "Permission denied on the host." : undefined)}
        actionLabel={view === "error" ? (p.stateAction ?? "Retry") : undefined}
        icon={view === "empty" ? "folder" : "failed"}
        pad={9}
        radius={9}
        onAction={p.onStateAction}
      />
    );
  }

  const isFolder = drawn === "folder" || drawn === "open";

  const box: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 8,
    boxSizing: "border-box",
    width: "100%",
    padding: "9px 8px",
    paddingLeft: 8 + depth * 22,
    borderRadius: 8,
    background: active ? color.raised : "transparent",
    font: `400 13px/1 ${font.body}`,
    cursor: act ? "pointer" : "default",
    // The active row does not lift: it is already raised. A custom property is
    // not in React's CSSProperties, so the entry is cast.
    ...({
      "--hv-bg": active ? color.raised : act ? token("hover-veil") : "transparent",
    } as CSSProperties),
  };
  const nameStyle: CSSProperties = {
    position: "relative",
    flex: "none",
    maxWidth: "68%",
    overflow: loading || arriving ? "visible" : "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: p.tone
      ? accent[p.tone]?.ink
      : kind === "file" || kind === "image"
        ? color.inkDim
        : color.ink,
  };
  const metaStyle: CSSProperties = {
    marginLeft: "auto",
    flex: "none",
    font: `400 10px/1 ${font.mono}`,
    color: p.metaTone ? accent[p.metaTone]?.ink : color.inkMute,
  };

  // ←→ fold. The sixth drop's ruling: "Bind ← / → and print them. The ARIA
  // tree pattern requires them and the kit's rule is that a bound key is
  // printed where it applies… An unadvertised key is one nobody uses; an
  // advertised key that does nothing is worse — so they ship together." So
  // the D3 footer's `← → fold` and this binding are one feature. Only the two
  // cells of the design's table exist: → opens a closed folder, ← closes an
  // open one. → on an open folder does not descend and ← on a file does not
  // climb to its parent — neither is in the table, so neither is bound. ↑↓
  // and Home/End move between the sibling rows of whatever container the
  // caller stacked them in (the fourth drop's answer to design-feedback §11:
  // "Home / End wherever a roving tab stop exists … and the file tree").
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      p.onClick?.();
      return;
    }
    if (
      p.onFold &&
      ((event.key === "ArrowRight" && kind === "folder") || (event.key === "ArrowLeft" && open))
    ) {
      event.preventDefault();
      p.onFold(event.key === "ArrowRight");
      return;
    }
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const edge = edgeFor(event.key);
    if (delta === 0 && !edge) return;
    event.preventDefault();
    if (edge) focusEdge(event.currentTarget, edge, '[role="treeitem"]');
    else focusSibling(event.currentTarget, delta, '[role="treeitem"]');
  }

  return (
    <div
      ref={frame}
      style={{ ...box, position: "relative" }}
      aria-busy={loading ? true : undefined}
      className={act ? "bk-row" : undefined}
      role={act ? "treeitem" : undefined}
      aria-expanded={act ? (kind === "folder" ? false : open ? true : undefined) : undefined}
      aria-selected={act && active ? true : undefined}
      tabIndex={act ? 0 : undefined}
      onClick={act ? p.onClick : undefined}
      onKeyDown={act ? onKeyDown : undefined}
    >
      {kindKnown && isFolder ? <Icon icon="next" size={12} color={color.inkMute} /> : null}
      {kindKnown ? (
        <Icon
          icon={ICONS[drawn] || "file"}
          size={isFolder ? 16 : 14}
          color={
            drawn === "open" ? token("file-icon-open") : active ? accent.amber.ink : color.inkMute
          }
        />
      ) : (
        <GhostIconSlot size={14} />
      )}
      {/* The row OPENS the record, so the ellipsis is allowed — and the full
       * name rides along as a `title`, so a pointer user never has to click
       * to read it. */}
      <span style={nameStyle} title={loading ? undefined : label}>
        <Ghosted
          loading={loading}
          arriving={arriving}
          ghost={{ role: "sans", size: 13, length: nameLength, line: true, seed: `${id}:name` }}
        >
          {label}
        </Ghosted>
      </span>
      {/* Known while loading, they keep their space, invisibly. */}
      {p.badge ? (
        loading ? (
          <span style={{ display: "inline-flex", flex: "none", ...reserved }} inert>
            <Chip label={p.badge} variant="count" tone="red" />
          </span>
        ) : (
          <Chip label={p.badge} variant="count" tone="red" />
        )
      ) : null}
      {p.flag ? (
        loading ? (
          <span style={{ display: "inline-flex", flex: "none", ...reserved }} inert>
            <StatusDot tone={p.flag} pulse={false} size={6} />
          </span>
        ) : (
          <StatusDot tone={p.flag} pulse={false} size={6} />
        )
      ) : null}
      {p.meta ? (
        <span style={{ ...metaStyle, ...reserved }} inert={loading || undefined}>
          {p.meta}
        </span>
      ) : null}
      <GhostBand loading={loading} arriving={arriving} />
    </div>
  );
}
