import { softwareDetails, type SoftwareInput } from "./software.js";
import type { BarListRow, ReceiptRow, StatTile, Tone } from "@schlessera/brain-ui-kit";
import type { ActivityRuntimeStats } from "@schlessera/brain-ui-sdk/protocol";
import type {
  CorpusStats,
  CorpusStatsHistory,
  CorpusStatsTrend,
  CorpusStatsTrends,
} from "../api-client.js";

/**
 * The /stats answer as data (#97): the two channels in, the kit blocks out,
 * every figure already a string. The design is on the issue (its 2026-09-24
 * comment as amended in the body, and #174 for the narrow layout).
 *
 * The two channels count different things and never sum: the corpus is
 * `brain stats --json`, the runtime is the server's own database. So they
 * stay visually apart, and each can fail without taking the other down.
 *
 * Nothing is computed here that the server did not compute. The only
 * arithmetic is formatting, and a bar's length, which is a count's share of
 * the document total. A trend draws the recorded figures as they are, with
 * no delta: a change over the window would be a figure the server never
 * reported. An average the server withheld as `null` stays
 * withheld: dividing a sum here would put back the fabricated rate the
 * `null` exists to refuse.
 */

/** A channel's answer, or why there is none. */
export type Fetched<T> = { ok: true; value: T } | { ok: false; error: string };

export type StatsSection =
  | { kind: "software"; details: ReturnType<typeof softwareDetails> }
  | { kind: "callout"; tone: Tone; variant: "boxed" | "plain"; title: string; body: string }
  | { kind: "tiles"; source: "corpus" | "runtime"; tiles: StatTile[] }
  | { kind: "bars"; title: string; meta: string; rows: BarListRow[] }
  | { kind: "trend"; label: string; value: string; values: number[]; ticks: string[]; tone: Tone }
  | {
      kind: "receipt";
      title: string;
      rows: ReceiptRow[];
      footnote?: string;
      footTone?: Tone;
    };

/**
 * The receipt key column. Wide enough for the longest key (`tokens out`,
 * `per session`), which at the kit default of 56 would run into its value
 * (#88).
 */
export const RECEIPT_KEY_WIDTH = 78;

/** How many rows a breakdown shows before the rest fold into one. */
export const BAR_CAP = 6;

/** Snapshots a trend draws at most: the kit's chart holds about fourteen buckets. */
export const TREND_CAP = 14;

export interface StatsInput {
  software?: SoftwareInput;
  corpus: Fetched<CorpusStats>;
  runtime: Fetched<ActivityRuntimeStats>;
  /** The recorded daily snapshots (#581). Absent or failed draws no trends. */
  history?: Fetched<CorpusStatsHistory>;
}

export function composeStatsAnswer({
  corpus,
  runtime,
  software,
  history,
}: StatsInput): StatsSection[] {
  const c = corpus.ok ? corpus.value : null;
  const r = runtime.ok ? runtime.value : null;
  const out: StatsSection[] = [];

  const rungs = [...(c ? corpusRungs(c) : []), ...(r ? runtimeRungs(r) : [])];
  if (rungs.length > 0) {
    // One notice, the most urgent. The rest keep their tone on the tile or
    // row below, and the notice says how many there are. The count goes in
    // the copy, not in a trailing chip: at 320px a chip beside the text
    // squeezes it into a column a word wide.
    const [top, ...rest] = rungs;
    const more = rest.length
      ? ` ${rest.length === 1 ? "One more figure is" : `${rest.length} more figures are`} flagged below.`
      : "";
    out.push({ ...top, body: top.body + more });
  }

  if (!corpus.ok) {
    out.push(
      unavailable(
        "Corpus",
        `\`brain stats\` failed: ${corpus.error}.`,
        "run /stats again for notes and links.",
      ),
    );
  } else if (c && c.documents === 0) {
    out.push({
      kind: "callout",
      tone: "teal",
      variant: "boxed",
      title: "This brain has no notes yet.",
      body: "Add one with /add, and its figures appear here.",
    });
  } else if (c) {
    out.push({ kind: "tiles", source: "corpus", tiles: corpusTiles(c) });
  }

  if (!runtime.ok) {
    out.push(
      unavailable(
        "Runtime",
        `The server did not answer: ${runtime.error}.`,
        "run /stats again for runs and cost.",
      ),
    );
  } else if (r && neverRan(r)) {
    out.push({
      kind: "callout",
      tone: "neutral",
      variant: "plain",
      title: "No runs recorded yet.",
      body: "Runs and cost appear here after the first chat turn or scheduled job finishes.",
    });
  } else if (r) {
    out.push({ kind: "tiles", source: "runtime", tiles: runtimeTiles(r) });
  }

  if (c && c.documents > 0) {
    out.push(breakdown("Documents by type", c.byType, c.documents, ["type", "types"]));
    if (Object.keys(c.byStatus).length)
      out.push(breakdown("By status", c.byStatus, c.documents, ["status", "statuses"]));
    if (Object.keys(c.byRelevance).length) {
      out.push(breakdown("By relevance", c.byRelevance, c.documents, ["level", "levels"]));
    }
    out.push(corpusReceipt(c));
    out.push(...comparisonReceipts(c.trends));
  }

  // The history is its own request and fails alone, silently: without it the
  // answer is what it was before there was any history to draw.
  if (history?.ok) out.push(...trends(history.value, c?.trends));

  if (r && !neverRan(r)) {
    if (r.window.runs > 0) out.push(windowReceipt(r));
    out.push(lifetimeReceipt(r));
  }

  if (c || r) out.push(diskReceipt(c, r, runtime.ok));
  if (software) out.push({ kind: "software", details: softwareDetails(software) });
  return out;
}

/* ── Health: the callout ladder ─────────────────────────────────────────── */

type Rung = Extract<StatsSection, { kind: "callout" }>;

/**
 * Every rung that fires, most urgent first. Only one is drawn; the others
 * are counted on its chip and stay visible as their toned tile or row.
 * Current stale, orphan and untagged counts have no threshold. Recorded
 * orphan movement can add a rung only through the supplied core verdict.
 * Current-value verdicts compare unrounded values; only the display rounds.
 */
function corpusRungs(c: CorpusStats): Rung[] {
  const out: Rung[] = [];
  const current = new Set<string>();
  const evidence = (metric: string) => {
    const v = c.trends?.verdicts.find((v) => v.metric === metric);
    return v && (v.state === "warning" || v.state === "measured-no-warning") ? ` ${v.message}` : "";
  };
  const { embeddingCoverage: coverage, brokenLinkRate: rate, thresholds } = c.health;
  if (coverage !== null && coverage < thresholds.coverageFloor) {
    const shown = judgedPair(coverage, thresholds.coverageFloor);
    out.push({
      kind: "callout",
      tone: "red",
      variant: "boxed",
      title: `Only ${shown.ratio} of eligible chunks have a vector, under the ${shown.threshold} floor.`,
      body:
        "Meaning-based search cannot reach the text in the rest. Run `brain index --embeddings`." +
        evidence("embeddingCoverage"),
    });
    current.add("embeddingCoverage");
  }
  if (rate !== null && rate > thresholds.brokenLinkCeiling) {
    const shown = judgedPair(rate, thresholds.brokenLinkCeiling);
    out.push({
      kind: "callout",
      tone: "gold",
      variant: "boxed",
      title: `${plural(c.brokenLinks, "link points", "links point")} at notes that don't exist.`,
      body:
        `That is ${shown.ratio} of all links, over the ${shown.threshold} ceiling. \`brain validate\` lists each one with the file it is in.` +
        evidence("brokenLinks"),
    });
    current.add("brokenLinks");
  }
  for (const v of c.trends?.verdicts ?? []) {
    if (v.state !== "warning" || current.has(v.metric)) continue;
    out.push({
      kind: "callout",
      tone: "gold",
      variant: "boxed",
      title: `Recorded ${trendName(v)} changed enough to check.`,
      body: v.message,
    });
  }
  return out;
}

function trendName(v: CorpusStatsTrend): string {
  return v.metric === "embeddingCoverage"
    ? "embedding coverage"
    : v.metric === "brokenLinks"
      ? "broken links"
      : "orphans";
}

/** Complete comparisons stay visible even below the one-notice callout ladder. */
function comparisonReceipts(trends: CorpusStatsTrends | undefined): StatsSection[] {
  return (trends?.verdicts ?? [])
    .filter((v) => v.state === "warning" || v.state === "measured-no-warning")
    .map((v) => ({
      kind: "receipt",
      title: `Recorded ${trendName(v)}`,
      rows: [
        { k: "baseline", v: `${v.baseline.start}–${v.baseline.end}` },
        { k: "days", v: String(v.baseline.samples) },
        { k: "median", v: String(v.baseline.median) },
        { k: "recent", v: `${v.recent.start}–${v.recent.end}` },
        { k: "days", v: String(v.recent.samples) },
        { k: "median", v: String(v.recent.median) },
      ],
      footnote: v.message,
      footTone: v.state === "warning" ? "gold" : "neutral",
    }));
}

function runtimeRungs(r: ActivityRuntimeStats): Rung[] {
  const w = r.window;
  if (w.failures === 0) return [];
  return [
    {
      kind: "callout",
      tone: "gold",
      variant: "boxed",
      title: `${count(w.failures)} of ${plural(w.runs, "run", "runs")} failed in the last ${plural(windowDays(r), "day", "days")}.`,
      body: `This total includes chat turns and scheduled jobs. Failures include errors, timeouts and interruptions. Open Activity to inspect individual runs.`,
    },
  ];
}

function unavailable(half: string, why: string, next: string): StatsSection {
  return {
    kind: "callout",
    tone: "neutral",
    variant: "boxed",
    title: `${half} figures unavailable.`,
    body: `${why} The figures below are current; ${next}`,
  };
}

/* ── Tiles: the answer at a glance, one row per source ──────────────────── */

function corpusTiles(c: CorpusStats): StatTile[] {
  const { brokenLinkRate: rate, thresholds } = c.health;
  const over = rate !== null && rate > thresholds.brokenLinkCeiling;
  const shown = rate === null ? null : judgedPair(rate, thresholds.brokenLinkCeiling);
  return [
    {
      label: "documents",
      value: count(c.documents),
      meta: `${plural(Object.keys(c.byType).length, "type", "types")} · ${plural(c.tags, "tag", "tags")}`,
    },
    {
      label: "broken links",
      value: count(c.brokenLinks),
      meta: shown
        ? `${shown.ratio} of ${count(c.links)} · ceiling ${shown.threshold}`
        : "no links to judge",
      ...(over ? { tone: "gold" as const } : {}),
    },
  ];
}

function runtimeTiles(r: ActivityRuntimeStats): StatTile[] {
  const w = r.window;
  const span = `· ${windowDays(r)}d`;
  if (w.runs === 0) {
    return [
      {
        label: `runs ${span}`,
        value: "0",
        meta: w.recordedSince === null ? "none on record" : "none in this window",
      },
      { label: `spent ${span}`, value: "—", meta: "no runs in this window", tone: "dim" },
    ];
  }
  const paid = cost(w.effectiveCostUsd, w.unpricedRuns, w.runs);
  const list = cost(w.costUsd, w.unpricedListCostRuns, w.runs);
  return [
    {
      label: `runs ${span}`,
      value: count(w.runs),
      meta: w.failures ? `${count(w.failures)} failed · all origins` : "none failed · all origins",
    },
    {
      label: `spent ${span}`,
      value: paid,
      meta: w.unpricedRuns
        ? `${count(w.unpricedRuns)} of ${count(w.runs)} unpriced`
        : `list price ${list}`,
      ...(w.unpricedRuns === w.runs ? { tone: "dim" as const } : {}),
    },
  ];
}

/* ── Breakdowns ─────────────────────────────────────────────────────────── */

/**
 * One breakdown as bars, ranked by count. Past `BAR_CAP` rows the tail folds
 * into one `N other <noun>s` row carrying its summed count, so the bars still
 * add up to what they break down; `brain stats --all` lists the tail.
 * A bar's length is the count's share of all documents, so bars of
 * different breakdowns read on one scale.
 */
function breakdown(
  title: string,
  counts: Record<string, number>,
  documents: number,
  [one, many]: [string, string],
): StatsSection {
  const ranked = Object.entries(counts).sort(
    ([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0),
  );
  const shown = ranked.length > BAR_CAP ? ranked.slice(0, BAR_CAP - 1) : ranked;
  const rest = ranked.slice(shown.length);
  const share = (n: number) => (documents > 0 ? (n / documents) * 100 : 0);
  const rows: BarListRow[] = shown.map(([label, n]) => ({
    label,
    pct: share(n),
    value: count(n),
    tone: "teal",
  }));
  if (rest.length) {
    const n = rest.reduce((sum, [, v]) => sum + v, 0);
    rows.push({
      label: `${count(rest.length)} other ${many}`,
      pct: share(n),
      value: count(n),
      tone: "neutral",
    });
  }
  return { kind: "bars", title, meta: plural(ranked.length, one, many), rows };
}

/* ── Trends: the corpus over time ───────────────────────────────────────── */

/**
 * A chart per figure, for a fixed few, from the recorded snapshots: the last
 * `TREND_CAP` that have the figure. A snapshot without it (recorded before the
 * figure existed, or when it could not be measured) is left out rather than
 * drawn as 0. Fewer than two points is not a trend, and draws nothing: no
 * empty chart, no placeholder.
 */
function trends(h: CorpusStatsHistory, current?: CorpusStatsTrends): StatsSection[] {
  const ratio = (r: number) => `${(r * 100).toFixed(1)}%`;
  const figures: [string, (number | null)[] | undefined, (n: number) => string][] = [
    ["documents", h.documents, count],
    ["orphans", h.health?.orphans, count],
    ["stale", h.health?.stale, count],
    ["embedding coverage", h.health?.embeddingCoverage, ratio],
    ["broken-link rate", h.health?.brokenLinkRate, ratio],
  ];
  const out: StatsSection[] = [];
  for (const [label, series, format] of figures) {
    if (!Array.isArray(series) || !Array.isArray(h.dates)) continue;
    const metric =
      label === "embedding coverage"
        ? "embeddingCoverage"
        : label === "broken-link rate"
          ? "brokenLinks"
          : label === "orphans"
            ? "orphans"
            : null;
    const verdict = (h.trends ?? current)?.verdicts.find((v) => v.metric === metric);
    if (verdict?.state === "incomparable" && h.dates.length >= 2) {
      out.push({
        kind: "receipt",
        title: `Recorded ${label}`,
        rows: [{ k: "comparison", v: "incomparable" }],
        footnote: verdict.message,
        footTone: "neutral",
      });
      continue;
    }
    const points = h.dates
      .map((date, i) => ({ date, value: series[i] }))
      .filter(
        (p): p is { date: string; value: number } =>
          typeof p.value === "number" && Number.isFinite(p.value),
      )
      .slice(-TREND_CAP);
    if (points.length < 2) continue;
    const last = points.length - 1;
    out.push({
      kind: "trend",
      label: `${label} · ${points.length} snapshots`,
      value: format(points[last].value),
      values: points.map((p) => p.value),
      // The first and last day named, every slot between held empty.
      ticks: points.map((p, i) =>
        i === 0 || i === last ? day(Date.parse(`${p.date}T00:00:00Z`)) : "",
      ),
      tone: "teal",
    });
  }
  return out;
}

/* ── Receipts: everything else, one figure per row ──────────────────────── */

function corpusReceipt(c: CorpusStats): StatsSection {
  const { brokenLinkRate: rate, embeddingCoverage: coverage, thresholds } = c.health;
  const brokenOver = rate !== null && rate > thresholds.brokenLinkCeiling;
  const coverageUnder = coverage !== null && coverage < thresholds.coverageFloor;
  const rows: ReceiptRow[] = [
    { k: "tags", v: count(c.tags) },
    { k: "links", v: count(c.links) },
    {
      k: "broken",
      v:
        rate === null
          ? count(c.brokenLinks)
          : `${count(c.brokenLinks)} · ${judgedPair(rate, thresholds.brokenLinkCeiling).ratio}`,
      ...(brokenOver ? { tone: "gold" as const } : {}),
    },
    { k: "chunks", v: count(c.chunks) },
    { k: "embeddings", v: c.embeddings === null ? "not counted" : count(c.embeddings) },
    {
      k: "coverage",
      // Null is not "not configured": it is also no eligible chunks, or
      // a vector count that failed. It is only ever "not measured".
      v: coverage === null ? "not measured" : judgedPair(coverage, thresholds.coverageFloor).ratio,
      ...(coverageUnder
        ? { tone: "red" as const }
        : coverage === null
          ? { tone: "dim" as const }
          : {}),
    },
    { k: "stale", v: count(c.health.stale) },
    { k: "orphans", v: count(c.health.orphans) },
    { k: "untagged", v: count(c.health.untagged) },
  ];
  return { kind: "receipt", title: "Corpus", rows };
}

function windowReceipt(r: ActivityRuntimeStats): StatsSection {
  const w = r.window;
  const from = w.recordedSince !== null && w.recordedSince > w.since ? w.recordedSince : w.since;
  const rows: ReceiptRow[] = [];
  if (w.coveredDays < w.days) {
    rows.push({ k: "covers", v: `${count(w.coveredDays)} of ${plural(w.days, "day", "days")}` });
  }
  rows.push(
    { k: "runs", v: count(w.runs) },
    { k: "failed", v: count(w.failures), ...(w.failures ? { tone: "gold" as const } : {}) },
    {
      k: "paid",
      v: cost(w.effectiveCostUsd, w.unpricedRuns, w.runs),
      ...unknownTone(w.unpricedRuns, w.runs),
    },
    {
      k: "list price",
      v: cost(w.costUsd, w.unpricedListCostRuns, w.runs),
      ...unknownTone(w.unpricedListCostRuns, w.runs),
    },
  );
  // Two counters, because the two columns are independently unknown: a
  // subscription run's paid cost is a known $0 while its list price is not.
  if (w.unpricedRuns || w.unpricedListCostRuns) {
    rows.push({
      k: "unpriced",
      v: `${count(w.unpricedRuns)} paid · ${count(w.unpricedListCostRuns)} list`,
    });
  }
  rows.push(
    {
      k: "per month",
      v:
        w.averages.effectiveCostUsdPerMonth === null
          ? "not computed"
          : usd(w.averages.effectiveCostUsdPerMonth),
      ...(w.averages.effectiveCostUsdPerMonth === null ? { tone: "dim" as const } : {}),
    },
    { k: "tokens in", v: tokens(w.inputTokens) },
    { k: "tokens out", v: tokens(w.outputTokens) },
    { k: "cache read", v: tokens(w.cacheReadTokens) },
    { k: "cache write", v: tokens(w.cacheCreationTokens) },
    {
      k: "runs / day",
      v: w.averages.runsPerDay === null ? "not computed" : w.averages.runsPerDay.toFixed(1),
    },
  );
  // Retention limits the drill-in detail, never the sums: rollups outlive
  // pruning. So it is said once, here, and not on every row.
  const retention = w.detailRetention;
  return {
    kind: "receipt",
    title: `Runtime · ${day(from)} – ${day(w.until)}`,
    rows,
    footnote: retention.insideWindow
      ? `Chat turns and scheduled jobs · per-run detail is kept ${plural(retention.days, "day", "days")} · ${count(w.detailPrunedRuns)} of these ${plural(w.runs, "run is", "runs are")} totals only`
      : "Chat turns and scheduled jobs · per-run detail is kept for the whole window",
    footTone: retention.insideWindow ? "gold" : "teal",
  };
}

function lifetimeReceipt(r: ActivityRuntimeStats): StatsSection {
  const l = r.lifetime;
  const avg = l.averages;
  const floor = (value: number | null) => (value === null ? "not computed" : atLeast(value));
  const rows: ReceiptRow[] = [
    { k: "sessions", v: count(l.sessions) },
    { k: "turns", v: count(l.turns) },
    { k: "cost", v: atLeast(l.costUsd) },
    { k: "per session", v: floor(avg.costUsdPerSession) },
    { k: "per month", v: floor(avg.costUsdPerMonth) },
    {
      k: "avg turns",
      v: avg.turnsPerSession === null ? "not computed" : avg.turnsPerSession.toFixed(1),
    },
  ];
  if (l.lastActivityAt !== null) rows.push({ k: "last active", v: day(l.lastActivityAt, true) });
  return {
    kind: "receipt",
    title:
      l.firstActivityAt === null
        ? "Since the first session"
        : `Since ${day(l.firstActivityAt, true)}`,
    rows,
    footnote:
      "session catalog · an unreported cost was stored as $0, so every cost here is a floor",
    footTone: "neutral",
  };
}

function diskReceipt(
  c: CorpusStats | null,
  r: ActivityRuntimeStats | null,
  runtimeOk: boolean,
): StatsSection {
  const rows: ReceiptRow[] = [];
  if (c) {
    const corpus = c.size.corpus;
    rows.push(
      {
        k: "notes",
        v: corpus
          ? `${plural(corpus.files, "file", "files")} · ${bytes(corpus.bytes)}`
          : "not readable",
      },
      { k: "index", v: c.size.db.bytes === null ? "not measured" : bytes(c.size.db.bytes) },
    );
  }
  rows.push({
    k: "server db",
    v: r ? bytes(r.database.sizeBytes) : runtimeOk ? "not measured" : "unavailable",
  });
  if (c)
    rows.push({
      k: "free",
      v: c.size.freeBytes === null ? "not measured" : bytes(c.size.freeBytes),
    });
  return {
    kind: "receipt",
    title: "On disk",
    rows,
    // Only the index rebuilds from the notes. The server db holds sessions
    // and runs, which exist nowhere else.
    ...(c
      ? {
          footnote: "markdown is the source · the search index is rebuildable",
          footTone: "teal" as const,
        }
      : {}),
  };
}

/* ── Formatting ─────────────────────────────────────────────────────────── */

const NUMBER = new Intl.NumberFormat("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function count(n: number): string {
  return NUMBER.format(n);
}

function plural(n: number, one: string, many: string): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

/** The window's length as the tile says it: the days it actually covers. */
function windowDays(r: ActivityRuntimeStats): number {
  const w = r.window;
  return w.coveredDays > 0 && w.coveredDays < w.days ? w.coveredDays : w.days;
}

function neverRan(r: ActivityRuntimeStats): boolean {
  return r.window.recordedSince === null && r.lifetime.sessions === 0;
}

/**
 * Dollars at cents, rounded here and nowhere else, identically for both
 * channels. A real cost under a cent reads `< $0.01`, never `$0.00`, which
 * would say free.
 */
export function usd(value: number): string {
  if (value > 0 && value < 0.005) return "< $0.01";
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A windowed sum with its unpriced counter: exact when every run is priced,
 * a floor when some are not, and unknown — never `$0` — when none is.
 */
export function cost(sum: number, unpriced: number, runs: number): string {
  if (runs > 0 && unpriced >= runs) return "unknown";
  return unpriced > 0 ? atLeast(sum) : usd(sum);
}

/**
 * A floor. A known part under a cent is still more than nothing, so it
 * reads `> $0.00` rather than a `≥` in front of `< $0.01`.
 */
function atLeast(value: number): string {
  return value > 0 && value < 0.005 ? "> $0.00" : `≥ ${usd(value)}`;
}

function unknownTone(unpriced: number, runs: number): { tone?: "dim" } {
  return runs > 0 && unpriced >= runs ? { tone: "dim" } : {};
}

/** A token count to three significant figures: `1.84 M`, `212 k`, `6.1 M`. */
function tokens(n: number): string {
  const scale = (value: number, unit: string) => `${Number(value.toPrecision(3))} ${unit}`;
  if (n >= 1_000_000_000) return scale(n / 1_000_000_000, "B");
  if (n >= 1_000_000) return scale(n / 1_000_000, "M");
  if (n >= 1_000) return scale(n / 1_000, "k");
  return count(n);
}

/** The CLI's byte scale (`packages/core/src/cli/commands/stats.ts`, `bytes`). */
// Not the shared `formatBytes` rule (#4735): the stats page mirrors the CLI it reports on.
function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/** `23 Aug`, or `23 Aug 2026` with the year. UTC, so a test pins it. */
function day(ms: number, year = false): string {
  const d = new Date(ms);
  const base = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return year ? `${base} ${d.getUTCFullYear()}` : base;
}

/**
 * A ratio and the threshold that judged it, at one decimal, or at as many as
 * it takes for the two to read as different numbers when they are — so a
 * verdict never looks self-contradictory (`5.0%` over a `5.0%` ceiling). The
 * CLI's `judgedPair` in `packages/core/src/cli/commands/stats.ts` does the
 * same; display only, the verdict is decided on the raw values.
 */
export function judgedPair(ratio: number, threshold: number): { ratio: string; threshold: string } {
  const at = (d: number) => ({
    ratio: `${(ratio * 100).toFixed(d)}%`,
    threshold: `${(threshold * 100).toFixed(d)}%`,
  });
  if (ratio === threshold) return at(1);
  for (let d = 1; d <= 6; d++) {
    const shown = at(d);
    if (shown.ratio !== shown.threshold) return shown;
  }
  // Closer than six places: say which side it is on rather than print two
  // equal numbers under a verdict that tells them apart.
  const shown = at(1);
  return {
    ratio: `${ratio > threshold ? "just over" : "just under"} ${shown.threshold}`,
    threshold: shown.threshold,
  };
}
