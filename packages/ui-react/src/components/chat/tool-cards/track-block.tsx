import { TrackMap } from "@schlessera/brain-ui-kit";
import type { Block } from "@schlessera/brain-ui-sdk/client";
import { useEffect, useState } from "react";
import { useBrainUiRoot } from "../../../root-context.js";
import { loadTrackDisplay, TrackLoadError, type TrackDisplay } from "../../../lib/track-display.js";
import { loadReports } from "../../../lib/load-failures.js";

/** Why a track failed to load (#5464), once per track and cause until it loads. */
const TRACK_REPORTS = loadReports("TRACK", "The track");

type TrackBlock = Extract<Block, { kind: "track" }>;
export function TrackBlockCard({
  block,
  isStatic = false,
  resolved,
}: {
  block: TrackBlock;
  isStatic?: boolean;
  resolved?: TrackDisplay;
}) {
  const root = useBrainUiRoot();
  const [loaded, setLoaded] = useState<TrackDisplay>();
  const [error, setError] = useState("");
  const [prevKey, setPrevKey] = useState({
    root,
    path: block.source.path,
    title: block.title,
    isStatic,
    resolved,
  });
  if (
    prevKey.root !== root ||
    prevKey.path !== block.source.path ||
    prevKey.title !== block.title ||
    prevKey.isStatic !== isStatic ||
    prevKey.resolved !== resolved
  ) {
    setPrevKey({
      root,
      path: block.source.path,
      title: block.title,
      isStatic,
      resolved,
    });
    if (!isStatic && !resolved) {
      setLoaded(undefined);
      setError("");
    }
  }
  useEffect(() => {
    if (isStatic || resolved) return;
    const controller = new AbortController();
    // A card that is gone aborts its load: its answer then draws and reports nothing.
    void loadTrackDisplay(root, block.source.path, block.title, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setLoaded(value);
        TRACK_REPORTS.loaded(root, block.source.path);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "Track unavailable.");
        if (reason instanceof TrackLoadError)
          TRACK_REPORTS.failed(root, block.source.path, reason.failure);
      });
    return () => controller.abort();
  }, [root, block.source.path, block.title, isStatic, resolved]);
  const value = resolved ?? loaded;
  if (!value)
    return (
      <div className="rounded-lg border border-border p-4 text-sm" role="status">
        {error ||
          (isStatic ? "Track evidence must be resolved before export." : "Reading original track…")}
        <div className="mt-2 break-all font-mono text-xs text-muted-foreground">
          {block.source.path}
        </div>
      </div>
    );
  return (
    <TrackMap
      {...value.props}
      {...(!isStatic
        ? {
            originalHref: `${root.apiBase()}/files/content?path=${encodeURIComponent(block.source.path)}&raw=1`,
          }
        : {})}
    />
  );
}
