import { Button, IconButton, EmptyState, FilterRow, Placeholder } from "@schlessera/brain-ui-kit";
import { Check, Copy, ExternalLink, FolderOpen } from "../icons.js";
import type { ReactNode } from "react";
import type { FileLoadFailure } from "../../stores/file-state.js";
import { formatBytes as formatSize } from "../../lib/format-bytes.js";

/**
 * The viewer's chrome, rendered from props (S7): the toolbar over the file,
 * and the three states the body can be in before there is a file to draw.
 * `FileViewer` is the container — it reads the store, builds the share
 * options (which need the root) and chooses the body renderer; this owns
 * how the frame looks.
 *
 * The Preview / Raw switch is the kit's `FilterRow`: two pills, one
 * selected, activation following focus, which is what a mode switch is.
 * The reveal and copy controls use the kit IconButton. The HTML "Open in
 * new tab" link stays native, and the share menu arrives rendered.
 */
type ViewMode = "preview" | "raw";

interface ViewerToolbarProps {
  fileName: string;
  fullPath: string;
  size?: number;
  mode: ViewMode;
  /** Only markdown, HTML and standalone diagrams have a preview to switch to. */
  previewAvailable: boolean;
  copied: boolean;
  /** The share menu, already built by the container; null when nothing shares. */
  share: ReactNode;
  /**
   * The sandboxed preview URL of an HTML file, opened full-screen in a new
   * tab (#1084). Absent for every other kind.
   */
  openInTab?: string;
  /** The untrusted-mark control (#2673), between Copy path and Share; null when none applies. */
  untrusted?: ReactNode;
  /** The untrusted cue or lookup line under the path. */
  untrustedCue?: ReactNode;
  onMode: (mode: ViewMode) => void;
  onCopyPath: () => void;
  onReveal: () => void;
}

export function ViewerToolbar(p: ViewerToolbarProps) {
  return (
    // The 20px coarse row gap (#4086, ruled on #3531): a wrapped Preview/Raw
    // line reaches 11.75px up. Every control on the line above is a 44px box
    // today, which 12px already clears, so the gap is for a reaching control
    // put there later (an `sm` Button reaches 7.8px down).
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 any-pointer-coarse:gap-y-5 border-b border-border bg-surface px-4 py-3">
      <IconButton
        size="md"
        name="Reveal in tree"
        glyph={<FolderOpen className="h-3.5 w-3.5" />}
        onClick={p.onReveal}
      />
      <div className="min-w-0 flex-1 basis-[140px]">
        {/* The reading pane's title: where a press of Files puts focus while
            the drawer's tree is hidden (D52 N3). A script-only stop. */}
        <h3
          className="truncate text-sm font-medium text-foreground"
          title={p.fullPath}
          tabIndex={-1}
          data-destination-heading=""
          data-file-title=""
        >
          {p.fileName}
        </h3>
        <div className="truncate text-[10px] text-muted-foreground" title={p.fullPath}>
          {p.fullPath}
          {p.size !== undefined && <span className="ml-2">· {formatSize(p.size)}</span>}
        </div>
        {p.untrustedCue}
      </div>
      <IconButton
        size="md"
        name="Copy path"
        glyph={p.copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        onClick={p.onCopyPath}
      />
      {p.untrusted}
      {p.openInTab && (
        <a
          href={p.openInTab}
          target="_blank"
          rel="noopener"
          title="Open in new tab"
          aria-label="Open in new tab"
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded p-1.5 text-muted-foreground transition-colors hover:bg-surface-raised hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}
      {p.share && <div className="[&_button]:min-h-[44px] [&_button]:min-w-[44px]">{p.share}</div>}
      {p.previewAvailable && (
        <div className="w-auto shrink-0">
          <FilterRow
            items={[
              { label: "Preview", onClick: () => p.onMode("preview") },
              { label: "Raw", onClick: () => p.onMode("raw") },
            ]}
            active={p.mode === "preview" ? 0 : 1}
            mono={false}
          />
        </div>
      )}
    </div>
  );
}

export function ViewerLoading() {
  return (
    <div className="px-6 py-6" role="group" aria-label="Loading file">
      <Placeholder variant="loading" lines={5} bordered={false} pad={0} />
    </div>
  );
}

/** Neutral recovery copy from the accepted artifact matrix (#1734). */
export function ViewerFailure({
  failure,
  onRetry,
}: {
  failure: FileLoadFailure;
  onRetry: () => void;
}) {
  const title =
    failure.kind === "unreachable"
      ? "Can't reach your brain right now."
      : failure.kind === "forbidden"
        ? "This file isn't available with your current access."
        : failure.kind === "unauthenticated"
          ? "Sign in to open this file."
          : failure.kind === "not-found"
            ? "File not found"
            : failure.kind === "too-large"
              ? "Too large to preview here."
              : "Couldn't open this file.";
  const body =
    failure.kind === "unreachable"
      ? "The file may still be there."
      : failure.kind === "unknown"
        ? "Try again in a moment."
        : failure.kind === "too-large" && failure.size !== undefined
          ? formatSize(failure.size)
          : "";
  const retry = failure.kind === "unreachable" || failure.kind === "unknown";
  return (
    <div className="px-6 py-6">
      <h3 className="text-base font-medium text-foreground [overflow-wrap:anywhere]">{title}</h3>
      {body && (
        <p className="mt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">{body}</p>
      )}
      {retry && (
        <div className="mt-5 w-full laptop:w-fit">
          <Button label="Try again" tone="ghost" size="md" block={false} reach onClick={onRetry} />
        </div>
      )}
    </div>
  );
}

/**
 * A scratch file that has been cleared (#1657). Not an error: files made for
 * a conversation are kept for a while, so this is the expected end of one.
 * The way forward is to ask for it again.
 */
export function ViewerExpired() {
  return (
    <EmptyState
      variant="no-results"
      icon="file"
      tone="neutral"
      title="This file has expired"
      body="It was kept for a while and has since been cleared. Ask again to make a new one."
      meta=""
      minHeight={240}
    />
  );
}

export function ViewerEmpty() {
  return (
    <EmptyState
      variant="no-results"
      icon="folder"
      tone="neutral"
      title="No file open"
      body="Select a file from the tree to view it."
      meta=""
      minHeight={240}
    />
  );
}

export { formatSize };
