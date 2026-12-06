/**
 * The `show_block` result: one of the kit's answer blocks, drawn inline (D41).
 *
 * A switch typed by the contract's payload, handing each variant to its kit
 * component. That typing is the drift check the contract promised: a schema
 * field the kit does not accept fails here, and the kit's own tone unions are
 * asserted equal to the schema's lists in `tests/block-contract.test-d.ts`.
 *
 * Icons come from the model as strings; the kit's `Icon` renders an empty
 * box for a key it does not know, so unknown keys are dropped before the
 * prop is handed on. Optional TEXT props are the other translation: the kit
 * ports the design's demo defaults, so a `QuoteCard` with no `source` names
 * a forecast from the Odysseus fixture world and a `ContactCard` with no
 * `label` is Penelope, and omitted `facts` or `ticks` draw a demo list. Each
 * of those components honours an empty string or an empty array as
 * "cleared", so an omitted field is handed on as `""` or `[]` rather than
 * `undefined`. Everything else is passed through untouched: the schema
 * already rejected what the kit cannot draw.
 *
 * `map` is the one block that is not its payload alone: the places are
 * planned into frames and each frame's geometry is fetched, so it has a
 * container of its own (`map-block.tsx`). `isStatic` tells it that nothing
 * will update this render, so it asks for nothing.
 */

import {
  BarList,
  ComparisonTable,
  ContactCard,
  DataTable,
  ICONS,
  LinkPreviewCard,
  QuoteCard,
  Receipt,
  ScheduleList,
  StatTiles,
  StepList,
  TimelineList,
  TrackerPillList,
  TrendChart,
  type IconName,
} from "@schlessera/brain-ui-kit";
import { classifyLink } from "@schlessera/brain-ui-kit/links";
import type { Block, ShowBlockPayload } from "@schlessera/brain-ui-sdk/client";
import { memo } from "react";

import { SupportingFiles } from "./supporting-files.js";

import { TrackBlockCard } from "./track-block.js";
import type { TrackDisplay } from "../../../lib/track-display.js";
import { GraphBlockCard } from "./graph-block.js";
import { MapBlockCard } from "./map-block.js";

/** A kit icon key, or nothing when the model named one the kit lacks. */
export function kitIcon(name: string | undefined): IconName | undefined {
  // An own-property check: `"constructor" in ICONS` is true through the
  // prototype, and the kit would then try to render a function that is not
  // a component.
  return name !== undefined && Object.hasOwn(ICONS, name) ? (name as IconName) : undefined;
}

/** The link card's Copy control: the exact href, to the clipboard, and nowhere else. */
function copyAddress(href: string): void {
  void navigator.clipboard?.writeText(href).catch(() => undefined);
}

/** An omitted optional text prop, cleared rather than left to the kit's demo default. */
const text = (value: string | undefined): string => value ?? "";

/** The collapsed one-liner for the trace: `comparison · 3 columns · 4 rows`. */
export function blockSummary({ block }: ShowBlockPayload): string {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  switch (block.kind) {
    case "comparison":
      return `comparison · ${count(block.columns.length, "column")} · ${count(block.rows.length, "row")}`;
    case "stats":
      return `stats · ${count(block.tiles.length, "tile")}`;
    case "trend":
      return `trend · ${block.label ?? block.value ?? count(block.values.length, "point")}`;
    case "table":
      return `table · ${count(block.columns.length, "column")} · ${count(block.rows.length, "row")}`;
    case "bars":
      return `bars · ${count(block.rows.length, "row")}`;
    case "receipt":
      return `receipt · ${block.title ?? count(block.rows.length, "row")}`;
    case "steps":
      return `steps · ${count(block.steps.length, "step")}`;
    case "timeline":
      return `timeline · ${count(block.items.length, "event")}`;
    case "schedule":
      return `schedule · ${count(block.groups.length, "day")}`;
    case "quote":
      return `quote · ${block.source ?? "unattributed"}`;
    case "contact":
      return `contact · ${block.label}`;
    case "files":
      return `files · ${count(block.items.length, "file")}`;
    case "track":
      return `track · ${block.title ?? block.source.path}`;
    case "graph":
      return `graph · ${count(block.nodes.length, "node")} · ${count(block.edges.length, "edge")}`;
    case "map":
      return `map · ${block.title ?? count(block.places.length, "place")}`;
    case "link": {
      const verdict = classifyLink(block.url);
      return verdict.ok ? `link · ${verdict.host}` : "link · withheld";
    }
    case "tracker":
      return `tracker · ${count(block.events.length, "change")}`;
    case "suggestions":
      return `suggestions · ${block.items.length}`;
  }
}

function BlockView({
  block,
  isStatic,
  trackDisplay,
}: {
  block: Block;
  isStatic: boolean;
  trackDisplay?: TrackDisplay;
}) {
  switch (block.kind) {
    case "comparison": {
      const { kind: _kind, footnote, ...props } = block;
      return <ComparisonTable {...props} footnote={text(footnote)} />;
    }
    case "stats":
      return (
        <StatTiles tiles={block.tiles.map((tile) => ({ ...tile, icon: kitIcon(tile.icon) }))} />
      );
    case "trend": {
      const { kind: _kind, label, value, ticks, ...props } = block;
      return <TrendChart {...props} label={text(label)} value={text(value)} ticks={ticks ?? []} />;
    }
    case "table": {
      const { kind: _kind, ...props } = block;
      return <DataTable {...props} />;
    }
    case "bars":
      return <BarList rows={block.rows} />;
    case "receipt": {
      const { kind: _kind, title, titleIcon, footnote, ...props } = block;
      return (
        <Receipt
          {...props}
          title={text(title)}
          titleIcon={kitIcon(titleIcon)}
          footnote={text(footnote)}
        />
      );
    }
    case "steps": {
      const { kind: _kind, ...props } = block;
      return <StepList {...props} />;
    }
    case "timeline":
      return <TimelineList items={block.items} />;
    case "schedule":
      return <ScheduleList groups={block.groups} />;
    case "quote": {
      const { kind: _kind, icon, source, locator, note, ...props } = block;
      return (
        <QuoteCard
          {...props}
          source={text(source)}
          locator={text(locator)}
          note={text(note)}
          icon={kitIcon(icon)}
        />
      );
    }
    case "contact": {
      const { kind: _kind, contactKind, role, facts, ...props } = block;
      return <ContactCard {...props} kind={contactKind} role={text(role)} facts={facts ?? []} />;
    }
    case "files":
      return <SupportingFiles block={block} isStatic={isStatic} />;
    case "track":
      return <TrackBlockCard block={block} isStatic={isStatic} resolved={trackDisplay} />;
    case "graph":
      return <GraphBlockCard block={block} isStatic={isStatic} />;
    case "map":
      return <MapBlockCard block={block} isStatic={isStatic} />;
    case "link": {
      // The card classifies `url` itself: it derives the host and the href
      // from one parse, and draws a refused address as withheld (#43).
      const { kind: _kind, ...props } = block;
      return <LinkPreviewCard {...props} onCopy={copyAddress} />;
    }
    case "tracker":
      // The list derives every repository, number, type and host from each
      // event's `url`, and draws a refused one as withheld (#1001).
      return <TrackerPillList events={block.events} isStatic={isStatic} />;
    case "suggestions":
      // Never drawn in the answer: the closing row takes the turn's last
      // valid call (D50), and a share or a print leaves them out.
      return null;
  }
}

/**
 * Bound to `SHOW_BLOCK_CONTRACT`; receives the parsed payload as props.
 * `isStatic` is for a render nothing will update (the share document).
 * Memoized (#4749): the answer hands it the same cached payload on every
 * frame, so an unchanged block renders once.
 */
export const BlockCard = memo(function BlockCard({
  block,
  isStatic = false,
  trackDisplay,
}: ShowBlockPayload & { isStatic?: boolean; trackDisplay?: TrackDisplay }) {
  return (
    <div data-block={block.kind}>
      <BlockView block={block} isStatic={isStatic} trackDisplay={trackDisplay} />
    </div>
  );
});
