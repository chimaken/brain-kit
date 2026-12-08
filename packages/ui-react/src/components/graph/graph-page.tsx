import type { CSSProperties } from "react";
import { useEffect, useRef } from "react";
import { TriangleAlert } from "../icons.js";
import { EmptyState, ScreenHeader, TextButton } from "@schlessera/brain-ui-kit";

import {
  graphServerUnavailable,
  useGraphStore,
  type DiscoveryColorBy,
  type GraphMode,
} from "../../stores/graph-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { FilePanel } from "../files/file-panel.js";
import { SettingsPanel } from "../settings/settings-panel.js";
import { GraphControls, LAPTOP_QUERY, WIDE_QUERY } from "./graph-controls.js";
import { GraphControlsColumn, MODES } from "./graph-controls-column.js";
import { GraphEmptyState, Mono } from "./graph-empty-state.js";
import { MaintenanceBody } from "./graph-maintenance.js";
import { GraphNodeRail } from "./graph-node-rail.js";
import { DiscoveryStart, SceneBody } from "./graph-scene.js";
import { DiscoveryExplanation } from "./discovery-explanation.js";
import { CenteredSpinner } from "./graph-spinner.js";
import { cn } from "../../lib/utils.js";

/**
 * Full-screen knowledge-graph view — a sibling of ChatPage inside the
 * AppShell. Mounts its own FilePanel/SettingsPanel copies because the chat
 * page (which normally hosts them) is hidden while this view is active.
 *
 * D6 (the fifth drop): from `laptop:` a 264px controls column on the left
 * and the canvas under a kit `ScreenHeader nav`; from `wide:` a 340px right
 * rail with the selected node. Below `laptop:` the mode tabs stay in the
 * header, the options in the phone sheet, the selected node in the floating
 * popover. The pane widths key on the same ladder the rail uses, read as a
 * media query rather than a class so only one copy of the form is mounted.
 */
export function GraphPage() {
  const mode = useGraphStore((s) => s.mode);
  const setMode = useGraphStore((s) => s.setMode);
  const metaState = useGraphStore((s) => s.metaState);
  const fetchMeta = useGraphStore((s) => s.fetchMeta);
  const fetchScene = useGraphStore((s) => s.fetchScene);
  const subgraph = useGraphStore((s) => s.subgraph);
  const dataState = useGraphStore((s) => s.dataState);
  const layoutNotice = useGraphStore((s) => s.layoutNotice);
  const expansion = useGraphStore((s) => s.discoveryExpansion);
  const stale = useGraphStore((s) => s.meta?.stale ?? false);
  const unavailable = useGraphStore(graphServerUnavailable);

  const filePanelOpen = useUIStore((s) => s.filePanelOpen);
  const setFilePanelOpen = useUIStore((s) => s.setFilePanelOpen);
  const settingsPanelOpen = useUIStore((s) => s.settingsPanelOpen);
  const setSettingsPanelOpen = useUIStore((s) => s.setSettingsPanelOpen);
  const laptop = useMediaQuery(LAPTOP_QUERY);
  const wide = useMediaQuery(WIDE_QUERY);

  useEffect(() => {
    let active = true;
    // Always refetch meta on mount (the view unmounts when hidden, so this
    // also covers "came back after a brain sync"): a changed computedAt is
    // what invalidates every cached scene. Meta must land before the scene
    // fetch so the cache is keyed by the fresh generation.
    void (async () => {
      await fetchMeta(true);
      if (!active) return;
      await fetchScene();
    })();
    return () => {
      active = false;
    };
  }, [fetchMeta, fetchScene]);

  return (
    <div data-graph-page="" className="flex flex-1 flex-col overflow-hidden">
      {/* Panels this view hosts itself (chat page is hidden while we're active) */}
      <FilePanel open={filePanelOpen} onClose={() => setFilePanelOpen(false)} />
      <SettingsPanel open={settingsPanelOpen} onClose={() => setSettingsPanelOpen(false)} />

      {/* Below laptop: the mode tabs in the header */}
      {!laptop && (
        <header className="flex items-center gap-2 border-b border-border px-3 py-2 md:px-4">
          <h1 className="hidden font-display text-base text-foreground md:block">Graph</h1>
          <nav
            aria-label="Graph modes"
            className="flex flex-1 justify-center gap-1 md:justify-start md:pl-4"
          >
            {MODES.map((m) => (
              <button
                style={
                  { "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties
                } /* raw-button: select — Segmented navigation preserves aria-current. */
                key={m.value}
                onClick={() => setMode(m.value)}
                aria-current={mode === m.value ? "page" : undefined}
                className={cn(
                  "bk-row min-h-9 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                  mode === m.value ? "bg-surface-raised text-foreground" : "text-muted-foreground",
                )}
              >
                {m.label}
              </button>
            ))}
          </nav>
          {subgraph?.truncated && (
            <span
              className="hidden shrink-0 items-center gap-1 rounded-full border border-border bg-surface-raised px-2 py-0.5 text-[10px] text-muted-foreground md:flex"
              title="The server limited nodes or links in this scene. More data may be missing."
            >
              <TriangleAlert className="h-3 w-3" />
              truncated
            </span>
          )}
        </header>
      )}

      <span role="status" className="sr-only">
        {mode === "discovery" && expansion.notice ? (
          <span key={`expansion-${expansion.notice.sequence}`}>{expansion.notice.text}</span>
        ) : layoutNotice !== null ? (
          <span key={`layout-${layoutNotice}`}>Layout updated</span>
        ) : null}
      </span>
      {!laptop && (expansion.notice || layoutNotice !== null) && (
        <p className="px-3 py-1 text-[11px] text-muted-foreground">
          {expansion.notice?.text ?? "Layout updated"}
        </p>
      )}
      {!laptop && <DiscoveryExpansionSummary />}
      {mode === "discovery" && subgraph && expansion.stale && !unavailable && (
        <div className="flex flex-wrap items-center gap-x-3 border-b border-border bg-surface-raised/50 px-4 py-2 text-xs text-muted-foreground">
          <span>
            {dataState === "loading" || metaState === "loading"
              ? "Refreshing graph; previous graph shown."
              : dataState === "error" || metaState === "error"
                ? "Could not refresh the graph. Previous graph retained."
                : "Graph needs refresh; previous graph shown."}
          </span>
          {dataState !== "loading" && metaState !== "loading" ? (
            <TextButton
              label="Refresh and retry"
              tone="meta"
              style={{ minHeight: laptop ? 24 : 44 }}
              onClick={() => {
                void (async () => {
                  await fetchMeta(true);
                  await fetchScene();
                })();
              }}
            />
          ) : null}
        </div>
      )}
      {/* Stale strip */}
      {stale && metaState === "done" && !unavailable && (
        <div className="flex items-center gap-2 border-b border-border bg-surface-raised/50 px-4 py-1.5 text-[11px] text-muted-foreground">
          <TriangleAlert className="h-3 w-3 shrink-0 text-primary" />
          Graph predates the latest index run — run <Mono>brain sync</Mono> to refresh it.
        </div>
      )}

      {/* Body: D6's panes from laptop, the canvas alone below */}
      <div className="flex min-h-0 flex-1">
        {laptop && <GraphControlsColumn unavailable={unavailable} />}
        <div className="flex min-w-0 flex-1 flex-col">
          {laptop && <SceneHeader />}
          <div className="relative flex-1 overflow-hidden bg-background">
            <GraphBody modeState={{ mode, metaState, dataState }} />
          </div>
          {laptop && !unavailable && <CanvasCaption />}
        </div>
        {wide && !unavailable && <GraphNodeRail />}
      </div>
    </div>
  );
}

const MODE_LABEL: Record<GraphMode, string> = {
  clusters: "Clusters",
  discovery: "Discovery",
  local: "Local",
  maintenance: "Maintenance",
};

/**
 * The kit `ScreenHeader nav` above the canvas: the focus node when the scene
 * has one (Local's centre, Discovery's root), else the mode; the subtitle is
 * the counts the store holds and stays empty until a scene has landed.
 */
function SceneHeader() {
  const mode = useGraphStore((s) => s.mode);
  const subgraph = useGraphStore((s) => s.subgraph);
  const findings = useGraphStore((s) => s.findings);
  const local = useGraphStore((s) => s.local);
  const discoveryRoot = useGraphStore((s) => s.discovery.root);
  const layoutNotice = useGraphStore((s) => s.layoutNotice);
  const expansion = useGraphStore((s) => s.discoveryExpansion);
  const staleDays = useGraphStore((s) => s.maintenance.staleDays);

  const focus =
    subgraph && (mode === "local" || mode === "discovery")
      ? (subgraph.nodes.find((n) => n.distance === 0) ?? null)
      : null;
  const focusPath = mode === "local" ? local.center : mode === "discovery" ? discoveryRoot : null;
  const focusTitle = focus ? focus.title || focus.path : focusPath;
  const title = focusTitle ? `Around ${focusTitle}` : MODE_LABEL[mode];

  let subtitle: string | undefined;
  if (mode === "maintenance") {
    if (findings) {
      const count =
        findings.orphans.length +
        findings.unreachable.length +
        findings.brokenLinks.length +
        findings.stale.length;
      subtitle = `${count.toLocaleString()} findings · stale after ${staleDays} days`;
    }
  } else if (subgraph) {
    const parts: string[] = [];
    if (focus) parts.push(focus.virtual ? "root" : focus.type);
    parts.push(`${subgraph.nodes.length.toLocaleString()} nodes`);
    parts.push(`${subgraph.edges.length.toLocaleString()} edges`);
    if (mode === "local") parts.push(`${local.depth} hop${local.depth === 1 ? "" : "s"}`);
    if (subgraph.truncated) parts.push("truncated");
    if (mode === "discovery" && expansion.notice) parts.push(expansion.notice.text);
    else if (mode === "discovery" && layoutNotice !== null) parts.push("Layout updated");
    subtitle = parts.join(" · ");
  }

  return (
    <>
      <ScreenHeader
        variant="nav"
        title={title}
        subtitle={subtitle}
        subTone={subgraph?.truncated ? "red" : "neutral"}
        back={false}
      />
      <DiscoveryExpansionSummary />
    </>
  );
}

function DiscoveryExpansionSummary() {
  const mode = useGraphStore((s) => s.mode);
  const expansion = useGraphStore((s) => s.discoveryExpansion);
  const depth = useGraphStore((s) => s.discovery.maxDepth);
  const reset = useGraphStore((s) => s.resetDiscoveryExpanded);
  const laptop = useMediaQuery(LAPTOP_QUERY);
  const host = useRef<HTMLDivElement>(null);
  if (mode !== "discovery" || !expansion.intents.length) return null;
  const count = expansion.intents.length;
  return (
    <div
      ref={host}
      data-discovery-expansion-summary=""
      className="flex flex-wrap items-center gap-x-3 border-b border-border px-4 py-1 text-xs text-muted-foreground"
    >
      <span>
        depth {depth} · {count} expanded
        {expansion.unresolved.length ? ` · ${expansion.unresolved.length} pending evidence` : ""}
      </span>
      <TextButton
        label="Reset expanded"
        tone="meta"
        ariaLabel={`Reset expanded, ${count} note${count === 1 ? "" : "s"} expanded`}
        style={{ minHeight: laptop ? 24 : 44 }}
        onClick={() => {
          const list = host.current
            ?.closest("[data-graph-page]")
            ?.querySelector<HTMLButtonElement>('[title="Node list"]');
          void reset();
          list?.focus();
        }}
      />
    </div>
  );
}

const RULE_LABEL: Record<DiscoveryColorBy, string> = {
  topic: "topic",
  distance: "distance",
  folder: "folder",
  entity: "entity type",
};

/**
 * The mono line under the canvas names the ACTIVE colouring rule (sixth
 * pass §7: "a caption bound to a constant while the control says otherwise
 * is a lie in a legend"). Read from the same state the scene colours by —
 * the Colour control in Discovery and Local, topic in Clusters (uniform
 * when no topics were computed) — so the caption never claims a rule the
 * scene does not follow.
 */
function CanvasCaption() {
  const mode = useGraphStore((s) => s.mode);
  const colorBy = useGraphStore((s) => s.discoveryColorBy);
  const hasTopics = useGraphStore((s) => (s.meta?.communities.length ?? 0) > 0);
  if (mode === "maintenance") return null;
  const rule =
    mode === "discovery" || mode === "local"
      ? RULE_LABEL[colorBy]
      : hasTopics
        ? "topic"
        : "uniform";
  return (
    <div className="border-t border-border px-4 py-2 font-mono text-[10px] text-muted-foreground">
      {mode === "discovery" && <DiscoveryExplanation />}
      canvas is app-drawn · colour = {rule} · click a node to load its card
    </div>
  );
}

/**
 * An orphan note in Local mode: the centre has no edges in either direction
 * at this depth. "Emptiness is a finding" — the kit `EmptyState no-results`
 * with the design's copy and the store's own count, no reassurance.
 */
function OrphanEmptyState() {
  const setActiveView = useUIStore((s) => s.setActiveView);
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-[520px]">
        <EmptyState
          variant="no-results"
          title="Nothing links to this yet"
          body="This note has no edges in either direction. Ask a question that mentions it and the graph fills in as the answer cites things."
          meta="0 edges"
          primaryLabel="Ask about it"
          primaryIcon="ask"
          primaryTone="primary"
          pad={22}
          minHeight={0}
          onPrimary={() => setActiveView("chat")}
        />
      </div>
    </div>
  );
}

function GraphBody({
  modeState,
}: {
  modeState: { mode: GraphMode; metaState: string; dataState: string };
}) {
  const { mode, metaState, dataState } = modeState;
  const meta = useGraphStore((s) => s.meta);
  const error = useGraphStore((s) => s.error);
  const subgraph = useGraphStore((s) => s.subgraph);
  const local = useGraphStore((s) => s.local);
  const discovery = useGraphStore((s) => s.discovery);
  const expansion = useGraphStore((s) => s.discoveryExpansion);
  const retainDiscovery = mode === "discovery" && subgraph !== null && expansion.stale;

  // 404 on meta: the whole server predates the graph API.
  if (metaState === "error" && error?.kind === "unsupported") {
    return (
      <GraphEmptyState icon="server" title="Server too old">
        This deployment does not serve the graph API yet — update brain-ui to a version with graph
        support.
      </GraphEmptyState>
    );
  }

  if (error?.kind === "unavailable" && error.reason === "core_unavailable") {
    return (
      <GraphEmptyState icon="server" title="Graph unavailable on this server">
        <p>
          This server can't read the graph: the <Mono nowrap>@schlessera/brain</Mono> package it
          needs is missing or a version it doesn't support. Your notes are not affected.
        </p>
        <p className="mt-3">
          If you run this server, install <Mono nowrap>@schlessera/brain</Mono> at the same version
          as <Mono nowrap>@schlessera/brain-ui-server</Mono>, then restart it.
        </p>
      </GraphEmptyState>
    );
  }

  // Keep a known Discovery scene mounted through metadata refresh, so a
  // surviving selected row retains focus and the camera stays put.
  if (
    metaState === "idle" ||
    (metaState === "loading" &&
      !(mode === "discovery" && subgraph && (meta?.available === true || retainDiscovery)))
  ) {
    return <CenteredSpinner />;
  }

  // Local mode works against any indexed repo; everything else needs the
  // precomputed tables.
  const gated =
    mode !== "local" &&
    (meta?.available === false || (dataState === "error" && error?.kind === "unavailable"));
  if (gated && !retainDiscovery) {
    const reason = meta?.reason ?? error?.reason;
    return reason === "schema" ? (
      <GraphEmptyState icon="sync" title="Brain CLI too old">
        This repo was indexed by a CLI without graph support. Update <Mono>@schlessera/brain</Mono>{" "}
        and run <Mono>brain sync</Mono> — the Local mode works in the meantime.
      </GraphEmptyState>
    ) : (
      <GraphEmptyState icon="sync" title="Graph not built yet">
        Run <Mono>brain sync</Mono> (or <Mono>brain graph compute</Mono>) to build the graph from
        your notes.
      </GraphEmptyState>
    );
  }

  if (mode === "maintenance") {
    return <MaintenanceBody />;
  }

  if (mode === "local" && !local.center) {
    return (
      <>
        <GraphEmptyState title="Pick a note to explore">
          The local graph shows everything linked to one note. Choose a center in the options panel.
        </GraphEmptyState>
        <GraphControls />
      </>
    );
  }

  // Discovery with no root anywhere: the picker-first path (the default on
  // repos without an entry file).
  if (mode === "discovery" && !discovery.root && !meta?.defaultRoot) {
    return <DiscoveryStart />;
  }

  if (dataState === "error" && !retainDiscovery) {
    return (
      <GraphEmptyState icon="warn" title="Could not load the graph">
        {error?.message ?? "Request failed"}
      </GraphEmptyState>
    );
  }

  if (!subgraph || (dataState === "loading" && mode !== "discovery")) {
    return <CenteredSpinner />;
  }

  // Local's centre with nothing around it is the orphan case, whether the
  // server returned the lone centre or nothing at all.
  if (mode === "local" && subgraph.edges.length === 0) {
    return (
      <>
        <OrphanEmptyState />
        <GraphControls />
      </>
    );
  }

  if (subgraph.nodes.length === 0) {
    return (
      <>
        <GraphEmptyState title="Nothing to show">No notes matched this scene.</GraphEmptyState>
        <GraphControls />
      </>
    );
  }

  return <SceneBody />;
}
