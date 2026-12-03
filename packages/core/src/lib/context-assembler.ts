import { Database } from "bun:sqlite";
import type { RerankSetup } from "./registry.js";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";

import type { BrainContext } from "./context.js";
import { parseContextScope, type ContextScope, type ContextScopeInput } from "./context-scope.js";
import type { EmbeddingProvider } from "./seams.js";
import {
  CHUNKER_VERSION,
  estimateTokens,
  headingText as chunkerHeadingText,
  leadingBlankLength,
  lineIndex,
} from "./chunker.js";
import { topLevelBlocks, type TopLevelBlock } from "./document-parts.js";
import { codeRanges } from "./markdown-code.js";
import { chunkMatchLine, hybridSearch } from "./search-engine.js";
import type { ChunkMatch, SearchResult } from "./types.js";

export interface AssembleOptions {
  query: string;
  maxTokens?: number;
  includeIdentity?: boolean;
  includeCurrentFocus?: boolean;
  /** Embedding provider forwarded to vector search; absent → FTS-only results. */
  embeddings?: EmbeddingProvider;
  /**
   * How the search reranks (`rerankSetup`): its mode and the reranker deps.
   * Absent → the engine default, lifecycle factors only.
   */
  rerank?: RerankSetup;
  /** When given, the search's warnings (a degraded lane, for example) are
   * appended to it, so a caller can report them beside the text. */
  warnings?: string[];
  /** The moment search measures recency from; defaults to the wall clock.
   * `brain eval --context` pins it so a run is reproducible. */
  now?: Date;
  /** When given, filled with the paths the output includes, per section, so
   * a caller (`brain eval --context`) need not parse the markdown back. */
  report?: AssembleReport;
  /**
   * The caller's path scope (#3644; `context-scope.ts` has the rules). Every
   * lane honours it before a source file is opened: the identity and
   * current-focus documents, the search pool and its section expansion, and
   * the related neighbours. Absent or empty, assembly is unscoped and
   * unchanged. An invalid scope throws before anything is read.
   */
  scope?: ContextScopeInput;
  /**
   * When given with a scope, filled with what the briefing covers and what it
   * left out ({@link ContextCoverage}). Left untouched for an unscoped call.
   */
  coverage?: ContextCoverage;
}

/** Where an excerpt came from: the canonical slot, the ranked search, or `### Related`. */
export type ContextLane = "identity" | "focus" | "search" | "related";
/**
 * How much of its source an excerpt holds: `whole` (a canonical document's
 * whole body), `cut` (cut at a block boundary, with a read pointer),
 * `section` (a hit's whole matching section or lead), `snippet` (a hit's
 * header and one-line snippet) or `summary` (a related line).
 */
export type ContextExcerptForm = "whole" | "cut" | "section" | "snippet" | "summary";

/** One excerpt in a scoped briefing, in output order. */
export interface ContextExcerpt {
  path: string;
  lane: ContextLane;
  form: ContextExcerptForm;
  /**
   * The source file lines a search excerpt widened to a folded chunk's span
   * holds (#3683): 1-based, both inclusive, from the first part's heading (or
   * first line) to the span's last line. Absent on every other excerpt.
   */
  lines?: [number, number];
}

/**
 * A path a scoped briefing does not hold: `budget` (an in-scope candidate the
 * budget had no room for), `unavailable` (named or canonical, but not indexed,
 * missing, unreadable or resolving outside the root), `not_ranked` (an
 * exactly included path the query did not select) or `excluded` (an exactly
 * included path that an exclusion also covers).
 */
export interface ContextOmission {
  path: string;
  reason: "budget" | "unavailable" | "not_ranked" | "excluded";
}

/** The most omissions a coverage record lists; the rest are counted. */
export const MAX_COVERAGE_OMISSIONS = 64;

/**
 * What a scoped briefing covers. A briefing is ranked and budgeted, never an
 * inventory: `exhaustive` is always false, and a path in scope that is in
 * neither list was simply not selected.
 */
export interface ContextCoverage {
  exhaustive: false;
  /** The include entries, or null when every path not excluded is in scope. */
  include: string[] | null;
  exclude: string[];
  excerpts: ContextExcerpt[];
  omitted: ContextOmission[];
  /** Omissions past {@link MAX_COVERAGE_OMISSIONS}, counted but not listed. */
  omittedMore: number;
  /**
   * True when an in-scope candidate was cut or left out for lack of budget,
   * or a hit stayed a snippet because its section or span did not fit.
   */
  budgetExhausted: boolean;
}

/** An empty coverage record, for callers that pass `coverage`. */
export function emptyContextCoverage(): ContextCoverage {
  return {
    exhaustive: false,
    include: null,
    exclude: [],
    excerpts: [],
    omitted: [],
    omittedMore: 0,
    budgetExhausted: false,
  };
}

/** The most omissions {@link coverageNote} names; the rest are counted. */
const NOTE_OMISSIONS = 20;

/**
 * A scoped briefing's coverage as a short markdown note, for the text
 * surfaces (`brain context`, MCP's extra content block, pi's tool result). It
 * follows the briefing, outside its token budget, and is bounded: at most
 * {@link NOTE_OMISSIONS} partial excerpts and as many omissions are named.
 */
export function coverageNote(coverage: ContextCoverage): string {
  const lines = [
    "### Coverage",
    "Scoped briefing: ranked excerpts within a budget, not an inventory of the scope.",
  ];
  const scope = [
    coverage.include ? `include ${coverage.include.map(oneLine).join(", ")}` : "include everything",
    ...(coverage.exclude.length > 0 ? [`exclude ${coverage.exclude.map(oneLine).join(", ")}`] : []),
  ];
  lines.push(`- Scope: ${scope.join("; ")}`);
  lines.push(`- Excerpts: ${coverage.excerpts.length}`);
  // A snippet or a cut holds only part of its source: name it, so a reader
  // knows which file to read in full.
  const partial = coverage.excerpts.filter((e) => e.form === "snippet" || e.form === "cut");
  if (partial.length > 0) {
    const named = partial.slice(0, NOTE_OMISSIONS).map((e) => `${oneLine(e.path)} (${e.form})`);
    const more = partial.length - named.length;
    lines.push(
      `- Partial (read in full for the rest): ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}`,
    );
  }
  if (coverage.budgetExhausted)
    lines.push("- Budget exhausted: some in-scope material was cut or left out");
  const total = coverage.omitted.length + coverage.omittedMore;
  if (total > 0) {
    const named = coverage.omitted
      .slice(0, NOTE_OMISSIONS)
      .map((o) => `${oneLine(o.path)} (${o.reason.replace("_", " ")})`);
    const more = total - named.length;
    lines.push(`- Omitted: ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}`);
  }
  return lines.join("\n");
}

/** Which documents an assembled context includes, and where. */
export interface AssembleReport {
  /** The canonical identity document, when its section (whole or cut) is in. */
  identity: string | null;
  /** The canonical current-focus document, when its section is in. */
  focus: string | null;
  /** Search hits, in output order. */
  results: string[];
  /** `### Related` neighbours, summary lines only, in output order. */
  related: string[];
}

/** An empty report, for callers that pass `report`. */
export function emptyAssembleReport(): AssembleReport {
  return { identity: null, focus: null, results: [], related: [] };
}

/** The token estimate the chunker budgets with, re-exported for this module's importers. */
export { estimateTokens };

/** Tokens a hit is budgeted from `maxTokens`: the candidate pool is sized so
 * the budget can be filled, up to CONTEXT_SEARCH_CAP results. */
const TOKENS_PER_HIT = 150;
const CONTEXT_SEARCH_CAP = 50;
/** Below this many tokens left, no further section is attempted. */
const BUDGET_FLOOR = 20;

const SEPARATOR = "\n\n";

/**
 * Cut `body` after the last top-level block (as GFM parses it: a paragraph,
 * a list, a fence, a heading) that keeps `heading + body + marker` within
 * `budget` tokens, so a cut never falls inside a block. Returns null when not
 * even the heading and the marker fit; a body whose first block does not fit
 * is left out, never cut mid-sentence.
 */
function truncateAtBoundary(
  heading: string,
  body: string,
  marker: string,
  budget: number,
  cost: (text: string) => number = estimateTokens,
): string | null {
  const shell = `${heading}\n${marker}`;
  if (cost(shell) > budget) return null;
  let kept = "";
  for (const block of topLevelBlocks(body)) {
    const text = body.slice(0, block.end).trimEnd();
    if (cost(`${heading}\n${text}\n\n${marker}`) > budget) break;
    kept = text;
  }
  return kept ? `${heading}\n${kept}\n\n${marker}` : shell;
}

/**
 * Text as one line of inline content: whitespace runs become single spaces
 * and every `<` is escaped, so no HTML block or comment can start.
 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/</g, "\\<");
}

/**
 * A search hit's body as contained plain text: one line, no FTS5 highlight
 * markers, and a leading character that would start a heading, quote, list,
 * thematic break, fence or table escaped.
 */
function cleanSnippet(snippet: string): string {
  return blockSafe(snippet.replace(/>>>|<<</g, ""));
}

/**
 * `oneLine`, with a leading character that would start a heading, quote,
 * list, thematic break, fence, table, or link or footnote definition escaped:
 * for text that opens a line or a list item.
 */
function blockSafe(text: string): string {
  return oneLine(text)
    .replace(/^(\d+)([.)])/, "$1\\$2")
    .replace(/^([#>+\-*_=|`~[])/, "\\$1");
}

/** A hit's one-line header. Every field is flattened to one line, so a
 * multiline title or summary cannot open a section of its own. */
function hitHeader(result: SearchResult): string {
  const facts = [`(${oneLine(result.path)})`];
  if (result.updated) facts.push(`updated ${oneLine(result.updated.slice(0, 10))}`);
  if (result.status) facts.push(oneLine(result.status));
  const summary = result.summary ? ` — ${oneLine(result.summary)}` : "";
  return `### ${oneLine(result.title)} ${facts.join(" · ")}${summary}`;
}

/**
 * One source file's body and summary, and the file line its body starts on
 * (1-based; absent when the body cannot be placed in the file).
 */
interface SourceDoc {
  body: string;
  summary: string | null;
  line?: number;
  /** How many leading blank lines of the text after the frontmatter the body drops. */
  dropped: number;
  /** The file's SHA-256, as the index records it (`documents.content_hash`). */
  hash: string;
}

/** Reads one source file's body and summary, or null when it cannot (or, under a scope, may not). */
type SourceReader = (relativePath: string) => SourceDoc | null;

/**
 * Read a markdown file and extract the content after frontmatter.
 * Returns null if the file doesn't exist.
 */
function readMarkdownContent(root: string, relativePath: string): SourceDoc | null {
  try {
    const fullPath = resolve(root, relativePath);
    const raw = readFileSync(fullPath, "utf-8");
    const { content, data } = parseFrontmatter(raw, { dataOnly: true });
    // The summary opens a line of the output, so it must not open a block.
    const summary =
      typeof data.summary === "string" && data.summary.trim() ? blockSafe(data.summary) : null;
    // Leading blank lines and trailing whitespace go; the first line's
    // indentation stays, since it can make that line indented code.
    const leading = /^(?:[ \t]*\r?\n)*/.exec(content)![0];
    const body = content.slice(leading.length).trimEnd();
    const dropped = leading.split("\n").length - 1;
    const hash = createHash("sha256").update(raw).digest("hex");
    // The body is the file's tail after its frontmatter, so its first line
    // is counted in the file; otherwise it cannot be placed.
    const at = raw.endsWith(content) ? raw.length - content.length + leading.length : -1;
    return at < 0
      ? { body, summary, dropped, hash }
      : { body, summary, line: lineIndex(raw)(at), dropped, hash };
  } catch {
    return null;
  }
}

/**
 * Split a body into its lead (everything before its first top-level `##`
 * heading, setext included) and its sections (each such heading with the
 * source up to the next). Only parsed top-level headings count, so a `##`
 * line inside a fence, a list or a quote does not split.
 */
function splitSections(body: string): { lead: string; sections: string[] } {
  const starts = topLevelBlocks(body)
    .filter((block) => block.type === "heading" && block.depth === 2)
    .map((block) => block.start);
  const bounds = [...starts, body.length];
  return {
    lead: body.slice(0, starts[0] ?? body.length).trimEnd(),
    sections: starts.map((start, i) => body.slice(start, bounds[i + 1]).trimEnd()),
  };
}

/**
 * Identity or current focus (#381), read for placing: the summary leads,
 * then the whole body when it fits. Otherwise the lead (the text before the
 * first top-level `##` heading), then the `##` sections whole, in order, while
 * they fit, then a pointer to the file. Only a lead that does not fit on its
 * own is cut, after its last whole block that fits.
 */
interface Canonical {
  slot: "identity" | "focus";
  path: string;
  heading: string;
  /** The heading, summary and whole body. */
  whole: string;
  /** The summary and lead. */
  hot: string;
  sections: string[];
  marker: string;
}

const CANONICAL_HEADINGS = { identity: "## Identity", focus: "## Current Focus" } as const;

/** A canonical document, or null when its path is unset, the file is missing, or it has no text. */
function loadCanonical(
  read: SourceReader,
  slot: Canonical["slot"],
  path: string | null,
): Canonical | null {
  const doc = path ? read(path) : null;
  if (!path || !doc) return null;
  const heading = CANONICAL_HEADINGS[slot];
  // The summary leads whether or not the rest fits.
  const text = [doc.summary, doc.body].filter((part) => !!part).join("\n\n");
  if (!text) return null;
  const { lead, sections } = splitSections(doc.body);
  const hot = [doc.summary, lead].filter((part) => !!part).join("\n\n");
  return {
    slot,
    path,
    heading,
    whole: `${heading}\n${text}`,
    hot,
    sections,
    marker: `(truncated — brain read ${path})`,
  };
}

/**
 * The most of a canonical document that fits `room` tokens, or null when not
 * even its heading and pointer fit. `cost` is what a form would cost where it
 * goes, separator included, rounded as one text the way `push` charges it.
 */
function canonicalForm(
  doc: Canonical,
  room: number,
  cost: (text: string) => number,
): string | null {
  if (cost(doc.whole) <= room) return doc.whole;
  const { heading, hot, marker } = doc;
  const fits = (blocks: string[]) =>
    cost(`${heading}\n${[...blocks, marker].join("\n\n")}`) <= room;
  // Only a lead that overflows on its own is cut at a block boundary.
  if (hot && !fits([hot])) return truncateAtBoundary(heading, hot, marker, room, cost);
  const kept = hot ? [hot] : [];
  for (const section of doc.sections) {
    if (!fits([...kept, section])) break;
    kept.push(section);
  }
  return fits(kept) ? `${heading}\n${[...kept, marker].join("\n\n")}` : null;
}

/**
 * A canonical document's minimal form (#518): the summary and lead with the
 * pointer, or the whole document when that is shorter. It does not depend on
 * the budget, so what it leaves for search hits grows with the budget.
 */
function minimalForm(doc: Canonical): string {
  const lead = `${doc.heading}\n${[...(doc.hot ? [doc.hot] : []), doc.marker].join("\n\n")}`;
  return estimateTokens(doc.whole) <= estimateTokens(lead) ? doc.whole : lead;
}

/**
 * Assemble context for agent consumption by combining identity, current focus,
 * and search results within a token budget.
 *
 * Identity and current-focus locations come from the taxonomy's canonical
 * paths; each section is skipped when its canonical path is unset (null) or the
 * file is missing.
 */
export async function assembleContext(
  db: Database,
  ctx: BrainContext,
  opts: AssembleOptions,
): Promise<string> {
  // An invalid scope throws here, before anything is read.
  const scope = parseContextScope(opts.scope);
  const maxTokens = opts.maxTokens ?? 4000;
  let budget = maxTokens;
  const parts: string[] = [];
  const included = new Set<string>();

  // Unscoped, a source is read as it always was. Scoped, a file is opened only
  // when it and its real path are in scope (`admitFile`).
  const read: SourceReader = scope
    ? (path) =>
        scope.admitFile(ctx.root, path) === "ok" ? readMarkdownContent(ctx.root, path) : null
    : (path) => readMarkdownContent(ctx.root, path);
  const admits = (path: string) => !scope || scope.admitFile(ctx.root, path) === "ok";

  // What a scoped briefing covers, recorded as parts are placed.
  const lanes = new Map<number, ContextExcerpt>();
  const related: ContextExcerpt[] = [];
  const omitted = new Map<string, ContextOmission["reason"]>();
  const omit = (path: string, reason: ContextOmission["reason"]) => {
    if (scope && !omitted.has(path)) omitted.set(path, reason);
  };
  let budgetShort = false;

  // The separator before a section is part of its cost, so the joined output
  // stays within the budget by estimateTokens.
  const costOf = (section: string) =>
    estimateTokens(parts.length > 0 ? SEPARATOR + section : section);
  const push = (section: string): boolean => {
    const cost = costOf(section);
    if (cost > budget) return false;
    parts.push(section);
    budget -= cost;
    return true;
  };

  // A canonical slot out of scope is never read.
  const canonicalSlot = (slot: Canonical["slot"], path: string | null): Canonical | null => {
    if (!path) return null;
    if (scope && !scope.allows(path)) return null;
    const doc = loadCanonical(read, slot, path);
    // In scope as spelled but not loaded: missing, empty, unreadable, outside
    // the root, or (by its real path) excluded.
    if (!doc && scope)
      omit(path, scope.admitFile(ctx.root, path) === "excluded" ? "excluded" : "unavailable");
    return doc;
  };
  const canonicals = [
    opts.includeIdentity !== false
      ? canonicalSlot("identity", ctx.taxonomy.canonicalPath("identity"))
      : null,
    opts.includeCurrentFocus !== false
      ? canonicalSlot("focus", ctx.taxonomy.canonicalPath("currentFocus"))
      : null,
  ].filter((doc): doc is Canonical => doc !== null);

  // Monotone in the budget (#518): search hits are placed against what is
  // left after each canonical document's minimal form, and only the budget
  // left after the hits grows those documents towards their whole body. When
  // the minimal forms do not all fit, the canonical documents fill the budget
  // on their own, as much of each as fits, and no hit is placed: a hit placed
  // then would be pushed out again as a cut lead grows with the budget.
  const minimal = canonicals.map(minimalForm);
  const minimalFits =
    minimal.reduce((sum, form, i) => sum + estimateTokens(i > 0 ? SEPARATOR + form : form), 0) <=
    maxTokens;
  const placed: Array<{ doc: Canonical; index: number }> = [];
  for (const [i, doc] of canonicals.entries()) {
    const form = minimalFits ? minimal[i]! : canonicalForm(doc, budget, costOf);
    if (form !== null && push(form)) {
      included.add(doc.path);
      placed.push({ doc, index: parts.length - 1 });
      lanes.set(parts.length - 1, { path: doc.path, lane: doc.slot, form: "cut" });
      if (opts.report) opts.report[doc.slot] = doc.path;
    } else {
      omit(doc.path, "budget");
    }
  }

  // Leftover budget after the hits grows each canonical document, identity
  // first, from its minimal form towards its whole body. It runs once, before
  // the related lines take what is left.
  let grown = false;
  const growCanonicals = () => {
    if (grown) return;
    grown = true;
    for (const { doc, index } of placed) {
      const cost = (text: string) => estimateTokens(index > 0 ? SEPARATOR + text : text);
      const current = parts[index]!;
      const form = canonicalForm(doc, budget + cost(current), cost);
      // Growth only ever adds: a form no longer than the placed one stays out.
      if (form === null || form.length <= current.length) continue;
      budget -= cost(form) - cost(current);
      parts[index] = form;
    }
  };

  // Search results: a pool sized to the budget, filled greedily — a hit that
  // does not fit is skipped and the next one tried. Under a scope the pool is
  // drawn from the scope's indexed paths, so nothing outside it can take a
  // place in the pool, let alone fill spare budget.
  const searched = !!opts.query && minimalFits && budget > BUDGET_FLOOR;
  if (opts.query && !searched) budgetShort = true;
  if (searched) {
    const { results: found, warnings } = await hybridSearch(
      db,
      {
        query: opts.query,
        limit: Math.min(Math.ceil(maxTokens / TOKENS_PER_HIT), CONTEXT_SEARCH_CAP),
        now: opts.now,
        chunks: true,
        rerank: opts.rerank?.rerank,
        ...(scope ? { paths: scopedPaths(db, scope) } : {}),
      },
      { embeddings: opts.embeddings, taxonomy: ctx.taxonomy, ...opts.rerank?.deps },
    );
    if (opts.rerank?.warning) opts.warnings?.push(opts.rerank.warning);
    opts.warnings?.push(...warnings);
    // The pool holds only paths in scope as indexed; a hit whose file links
    // to an excluded or outside path is dropped here, before it is placed.
    const results = scope ? found.filter((result) => admits(result.path)) : found;

    const hits: string[] = [];
    // One hit may take this much of the budget, as a snippet or a section, so
    // a long section cannot crowd out every other hit.
    const hitCap = Math.floor(maxTokens * SECTION_BUDGET_SHARE);
    // Monotone in the budget, as the canonical documents are (#518): every
    // hit is first placed as its one-line snippet, whose size does not depend
    // on the budget, and only the budget left after all of them grows each
    // one, in rank order, into its best chunk's section. A hit whose section
    // would fit a larger budget therefore never pushes out a later hit.
    const placedHits: Array<{ result: SearchResult; index: number }> = [];
    for (const result of results) {
      if (included.has(result.path)) continue;
      if (budget < BUDGET_FLOOR) {
        omit(result.path, "budget");
        continue;
      }
      const body = cleanSnippet(result.snippet ?? "");
      const snippet = body ? `${hitHeader(result)}\n${body}` : hitHeader(result);
      if (estimateTokens(snippet) <= hitCap && push(snippet)) {
        included.add(result.path);
        hits.push(result.path);
        placedHits.push({ result, index: parts.length - 1 });
        lanes.set(parts.length - 1, { path: result.path, lane: "search", form: "snippet" });
        opts.report?.results.push(result.path);
      } else {
        omit(result.path, "budget");
      }
    }
    for (const { result, index } of placedHits) {
      const best = result.chunks?.[0];
      if (!best) continue;
      const cost = (text: string) => estimateTokens(index > 0 ? SEPARATOR + text : text);
      const current = parts[index]!;
      // Within the cap and what is left, with this hit's snippet given back.
      const room = Math.min(
        hitCap,
        budget + cost(current) - (index > 0 ? estimateTokens(SEPARATOR) : 0),
      );
      const section = hitSection(
        result,
        best,
        chunkMatchLine(db, opts.query, result.path, best.chunk_index),
        read,
        room,
        indexedChunk(db, result.path, best),
      );
      if (section === null) continue;
      // A hit left as its snippet for want of room is budget left short (#3683).
      if (section === "budget" || cost(section.text) - cost(current) > budget) {
        budgetShort = true;
        continue;
      }
      budget -= cost(section.text) - cost(current);
      parts[index] = section.text;
      lanes.set(index, {
        path: result.path,
        lane: "search",
        form: section.cut ? "cut" : "section",
        ...(section.lines ? { lines: section.lines } : {}),
      });
    }

    growCanonicals();

    // Leftover budget goes to the top hits' neighbours: summary lines only,
    // under their own heading so they read as related, not as search hits.
    // Lines are added while the section still fits, so it stops on its own.
    if (hits.length > 0) {
      const lines: string[] = [];
      const relatedPaths: string[] = [];
      const offered = neighbours(
        db,
        hits.slice(0, TOP_HITS_FOR_NEIGHBOURS),
        included,
        scope ? admits : undefined,
      );
      for (const [i, doc] of offered.entries()) {
        const next = `${RELATED_HEADING}\n${[...lines, neighbourLine(doc)].join("\n")}`;
        if (costOf(next) > budget) {
          for (const left of offered.slice(i)) omit(left.path, "budget");
          break;
        }
        lines.push(neighbourLine(doc));
        relatedPaths.push(doc.path);
        included.add(doc.path);
      }
      if (lines.length > 0 && push(`${RELATED_HEADING}\n${lines.join("\n")}`)) {
        opts.report?.related.push(...relatedPaths);
        for (const path of relatedPaths) related.push({ path, lane: "related", form: "summary" });
      } else {
        for (const path of relatedPaths) omit(path, "budget");
      }
    }
  }

  growCanonicals();

  if (scope && opts.coverage) {
    for (const { doc, index } of placed) {
      lanes.set(index, {
        path: doc.path,
        lane: doc.slot,
        form: parts[index] === doc.whole ? "whole" : "cut",
      });
    }
    // Placed parts in output order, then the related lines in theirs.
    const excerpts = [
      ...[...lanes.entries()].sort(([a], [b]) => a - b).map(([, excerpt]) => excerpt),
      ...related,
    ];
    // Every exactly included path the briefing does not hold says why.
    const held = new Set(excerpts.map((excerpt) => excerpt.path));
    const indexed = db.prepare("SELECT 1 FROM documents WHERE path = ?");
    for (const path of scope.exactIncludes) {
      if (held.has(path) || omitted.has(path)) continue;
      if (scope.excludes(path)) omit(path, "excluded");
      else if (!indexed.get(path)) omit(path, "unavailable");
      else {
        const admitted = scope.admitFile(ctx.root, path);
        omit(path, admitted !== "ok" ? admitted : searched ? "not_ranked" : "budget");
      }
    }
    const omissions = [...omitted.entries()].map(([path, reason]) => ({ path, reason }));
    Object.assign(opts.coverage, {
      exhaustive: false,
      include: scope.include ? [...scope.include] : null,
      exclude: [...scope.exclude],
      excerpts,
      omitted: omissions.slice(0, MAX_COVERAGE_OMISSIONS),
      omittedMore: Math.max(0, omissions.length - MAX_COVERAGE_OMISSIONS),
      budgetExhausted:
        budgetShort ||
        omissions.some((o) => o.reason === "budget") ||
        excerpts.some((e) => e.form === "cut"),
    } satisfies ContextCoverage);
  }

  return parts.join(SEPARATOR);
}

/**
 * The indexed paths a scoped search may return: those the include list
 * covers less the excluded ones, or, without an include list, the excluded
 * ones to leave out. Matching runs here, under the scope's own rules, so the
 * search lanes filter on exact paths.
 */
function scopedPaths(db: Database, scope: ContextScope): { allow?: string[]; deny?: string[] } {
  const paths = (db.prepare("SELECT path FROM documents").all() as Array<{ path: string }>).map(
    (row) => row.path,
  );
  return scope.include
    ? { allow: paths.filter((path) => scope.allows(path)) }
    : { deny: paths.filter((path) => scope.excludes(path)) };
}

/** The largest share of the budget one hit's section may take. */
const SECTION_BUDGET_SHARE = 0.4;

/** A heading block's text: an ATX heading without its `#` markers, or a setext heading's lines joined. */
function headingBlockText(source: string): string {
  const lines = source.split("\n");
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(lines[0]!)) {
    return lines[0]!
      .replace(/^ {0,3}#{1,6}[ \t]*/, "")
      .replace(/(?:^|[ \t]+)#+[ \t]*$/, "")
      .trim();
  }
  return lines
    .slice(0, -1)
    .map((line) => line.trim())
    .join(" ");
}

/**
 * Every top-level heading of `text`, ATX or setext, rewritten as an ATX
 * heading at level 5 or deeper (its own level plus two, at most 6), so a
 * section cannot open a heading at the output's `##`/`###`/`####` levels. The
 * parse decides what a heading is, so a `#` line in code or a quote is left
 * as it is.
 */
function demoteHeadings(text: string): string {
  let out = "";
  let at = 0;
  for (const block of topLevelBlocks(text)) {
    if (block.type !== "heading") continue;
    const depth = Math.min(6, Math.max(5, (block.depth ?? 1) + 2));
    out += `${text.slice(at, block.start)}${"#".repeat(depth)} ${headingBlockText(text.slice(block.start, block.end))}`;
    at = block.end;
  }
  return out + text.slice(at);
}

/** How a type 1–5 HTML block (CommonMark 4.6) that opens `source` ends, if it does not already. */
function openHtmlTerminator(source: string): string | null {
  const start = source.trimStart();
  const kinds: Array<[RegExp, string]> = [
    [/^<(?:script|pre|style|textarea)(?:[\s>]|$)/i, ""],
    [/^<!--/, "-->"],
    [/^<\?/, "?>"],
    [/^<![A-Za-z]/, ">"],
    [/^<!\[CDATA\[/, "]]>"],
  ];
  for (const [opens, end] of kinds) {
    if (!opens.test(start)) continue;
    const terminator = end || `</${/^<([a-z]+)/i.exec(start)![1]!.toLowerCase()}>`;
    return source.toLowerCase().includes(terminator.toLowerCase()) ? null : terminator;
  }
  return null;
}

/**
 * `text` with a construct left open at its end closed: a fence without its
 * closing fence, or an HTML block (a comment, `<script>`, …) without its end
 * marker. Such a construct runs to the end of the document, so in the output
 * it would swallow every hit after it. Only the last top-level block can be
 * one; one inside a list or a quote ends with its container.
 */
function closeOpenConstructs(text: string): string {
  const last = topLevelBlocks(text).at(-1);
  if (!last) return text;
  const source = text.slice(last.start, last.end);
  if (last.type === "code") {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(source)?.[1];
    if (!fence) return text;
    const lines = source.split("\n");
    const closing = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \t]*$`);
    return lines.length > 1 && closing.test(lines[lines.length - 1]!) ? text : `${text}\n${fence}`;
  }
  if (last.type === "html") {
    const terminator = openHtmlTerminator(source);
    return terminator ? `${text}\n${terminator}` : text;
  }
  return text;
}

/** The non-blank lines of a chunk, as the section's source has them. */
function chunkLines(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

/** A part of a document: its lead (no name) or one `##` section's text under its name. */
interface SourcePart {
  name: string | null;
  text: string;
}

/**
 * What a hit's best chunk comes from in its source: one part (`parts` of
 * one), or a folded chunk's span, its whole parts in source order, with the
 * body lines the span covers (1-based, both inclusive).
 */
interface SourceFind {
  parts: SourcePart[];
  lines?: [number, number];
}

/** The `##` headings the chunker splits at: level two, with text (`headingText`). */
function splitHeadings(text: string): TopLevelBlock[] {
  return topLevelBlocks(text).filter(
    (block) =>
      block.type === "heading" &&
      block.depth === 2 &&
      chunkerHeadingText(text.slice(block.start, block.end)) !== "",
  );
}

/**
 * What the index holds for a hit's best chunk, read in one statement so the
 * row, its lines and the file's hash are one snapshot: `hash` is the file's
 * SHA-256 as indexed, `range` the chunk's recorded source lines, or null when
 * it has none (a piece of a split section, an index from an older chunker or
 * an older schema). Null when the index no longer holds the chunk the search
 * returned (the same heading and text at the same place in the same file):
 * a reindex since the search, or a read that failed.
 */
interface IndexedChunk {
  hash: string | null;
  range: [number, number] | null;
}

/** The index's snapshot of a hit's chunk (`IndexedChunk`); a failed read is no answer, never a pass. */
function indexedChunk(db: Database, path: string, chunk: ChunkMatch): IndexedChunk | null {
  const where =
    "FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.path = ? AND c.chunk_index = ? AND c.heading = ? AND c.content = ?";
  const args = [path, chunk.chunk_index, chunk.heading, chunk.content] as const;
  type Row = {
    content_hash: string | null;
    start_line?: number | null;
    end_line?: number | null;
    chunker_version?: number | null;
  };
  let row: Row | null;
  try {
    row = db
      .prepare(`SELECT d.content_hash, c.start_line, c.end_line, d.chunker_version ${where}`)
      .get(...args) as Row | null;
  } catch {
    // An older schema has no line columns: the same snapshot, without lines.
    try {
      row = db.prepare(`SELECT d.content_hash ${where}`).get(...args) as Row | null;
    } catch {
      return null;
    }
  }
  if (!row) return null;
  const lined =
    row.start_line != null && row.end_line != null && row.chunker_version === CHUNKER_VERSION;
  return { hash: row.content_hash, range: lined ? [row.start_line!, row.end_line!] : null };
}

/**
 * A folded chunk's span (#3683), read from the lines the index recorded for
 * it, never inferred: `range` holds the chunk's first and last body lines.
 * It is a span only when those lines are exactly a run of two or more whole
 * parts as the chunker splits the body (the lead, then each `##` heading with
 * text): the first part's first line to the last part's last non-blank
 * line. Each part comes whole, in source order, from the hit's own file.
 *
 * Null when the range is one part, so the caller reads the chunk as it
 * always has, or when it does not fall on part boundaries.
 */
function recordedSpan(
  body: string,
  range: [number, number],
): {
  components: Array<{ name: string | null; heading: string | null; text: string }>;
  lines: [number, number];
} | null {
  const heads = splitHeadings(body);
  // The body's line breaks are found once, so placing every part is linear.
  const lineAt = lineIndex(body);
  // What follows a heading: the rest of its line and blank lines go, indentation stays.
  const tidy = (text: string) =>
    text
      .replace(/^[ \t]*\r?\n/, "")
      .replace(/^(?:[ \t]*\r?\n)+/, "")
      .trimEnd();
  const parts = [
    {
      name: null as string | null,
      heading: null as string | null,
      start: 0,
      content: 0,
      end: heads[0]?.start ?? body.length,
    },
    ...heads.map((head, i) => ({
      name: headingBlockText(body.slice(head.start, head.end)),
      // The heading as written, so a match line is compared with it raw.
      heading: body.slice(head.start, head.end) as string | null,
      start: head.start,
      content: head.end,
      end: heads[i + 1]?.start ?? body.length,
    })),
  ]
    .map((part) => ({ ...part, text: tidy(body.slice(part.content, part.end)) }))
    // As the chunker has them: a part without text is no section.
    .filter((part) => part.text !== "")
    .map((part) => ({
      ...part,
      // The lead starts after its blank lines, as the chunker counts them (#4909).
      first: lineAt(part.name === null ? leadingBlankLength(body.slice(0, part.end)) : part.start),
      last: lineAt(part.start + body.slice(part.start, part.end).trimEnd().length - 1),
    }));
  const from = parts.findIndex((part) => part.first === range[0]);
  const to = parts.findIndex((part) => part.last === range[1]);
  if (from === -1 || to <= from) return null;
  return {
    components: parts
      .slice(from, to + 1)
      .map(({ name, heading, text }) => ({ name, heading, text })),
    lines: range,
  };
}

/**
 * The part of a document a chunk comes from: its lead (the text before the
 * first top-level `##`) or one `##` section, as the source parses today.
 *
 * A folded chunk made of whole sections, one the chunker merged a short
 * section (or the lead) into, is placed by the lines the index recorded for
 * it (`recordedSpan`); a piece of a split section records none. When the query's first match
 * in it is known (`matchLine`, the line that holds it) and one of its parts
 * holds that line, that whole part is taken; when the match is unknown, or
 * several of its parts hold it, the chunk's span is taken (#3683).
 *
 * Any other chunk is read as before: with a known match line, the part
 * holding it; otherwise, for a chunk without the chunker's `##` labels, the
 * part holding most of its lines (the chunker can repeat a table's header row
 * or re-prefix a nested table's row, so not every line need be there), ties
 * going to the part the chunk's heading names, then the first.
 *
 * Null, so the caller keeps the snippet, when the part cannot be told: a
 * labelled chunk that cannot be placed and has no single matching part, a
 * match line no part holds, or a chunk no part holds half of (the file has
 * changed since it was indexed).
 */
function sourcePart(
  body: string,
  chunk: ChunkMatch,
  matchLine: string | null,
  range: [number, number] | null,
): SourceFind | null {
  const asHeading =
    matchLine !== null && /^#{1,6}(?:[ \t]|$)/.test(matchLine) ? headingBlockText(matchLine) : null;
  const holds = (part: SourcePart) =>
    matchLine !== null &&
    (part.text.includes(matchLine) || (asHeading !== null && part.name === asHeading));
  const span = range ? recordedSpan(body, range) : null;
  if (span) {
    if (matchLine !== null) {
      // A match line that is one of the chunker's own fold labels (a `##`
      // heading it wrote for a merged section, which need not be a source
      // line: a setext heading's label is not) names its section: the one
      // whose heading the chunker reads as that same name (`headingText`, so
      // `## Beacon ##` and `## Beacon` stay apart). Any other match line is compared raw (trimmed only) with
      // each component's own source lines outside fenced code, its heading as
      // written included; a component that only contains it inside a longer
      // line counts when none has it exactly.
      const label = splitHeadings(chunk.content).some(
        (block) => chunk.content.slice(block.start, block.end).trim() === matchLine,
      );
      const own = (c: (typeof span.components)[number]) => {
        // A line wholly inside code (a fence of any kind, an indented block)
        // is code, never a heading or a line that owns the match.
        const code = codeRanges(c.text);
        const lines: string[] = c.heading === null ? [] : c.heading.split("\n");
        let at = 0;
        for (const line of c.text.split("\n")) {
          const end = at + line.trimEnd().length;
          if (!code.some(([from, to]) => at >= from && end <= to)) lines.push(line);
          at += line.length + 1;
        }
        return lines;
      };
      const named = label ? chunkerHeadingText(matchLine) : null;
      const exact = label
        ? span.components.filter(
            (c) => c.heading !== null && chunkerHeadingText(c.heading) === named,
          )
        : span.components.filter((c) => own(c).some((line) => line.trim() === matchLine));
      const holding =
        exact.length > 0 || label
          ? exact
          : span.components.filter(
              (c) => c.text.includes(matchLine) || (c.heading ?? "").includes(matchLine),
            );
      if (holding.length === 0) return null;
      if (holding.length === 1)
        return { parts: [{ name: holding[0]!.name, text: holding[0]!.text }] };
    }
    return { parts: span.components.map(({ name, text }) => ({ name, text })), lines: span.lines };
  }
  const { lead, sections } = splitSections(body);
  const parts: SourcePart[] = [
    { name: null, text: lead },
    ...sections.map((section) => {
      const heading = topLevelBlocks(section)[0]!;
      const name = headingBlockText(section.slice(heading.start, heading.end));
      // What follows the heading: blank lines before it go, indentation stays.
      const rest = section
        .slice(heading.end)
        .replace(/^[ \t]*\r?\n/, "")
        .replace(/^(?:[ \t]*\r?\n)+/, "");
      return { name, text: rest.trimEnd() };
    }),
  ];
  let candidates = parts;
  if (matchLine !== null) {
    candidates = parts.filter(holds);
    if (candidates.length === 1) return { parts: [candidates[0]!] };
    if (candidates.length === 0) return null;
  }
  // Main's rule, unchanged: a chunk with a heading of level one or two in it
  // (a fold label, an empty `##` the source parse splits at, a `#`) cannot
  // be told by its line counts. A chunk without a recorded range never
  // expands past what this fallback allows.
  if (
    topLevelBlocks(chunk.content).some(
      (block) => block.type === "heading" && (block.depth ?? 1) <= 2,
    )
  )
    return null;
  const lines = chunkLines(chunk.content);
  if (lines.length === 0) return null;
  const hinted = chunk.heading.replace(/ \(cont\.\)$/, "").split(" › ")[0];
  let best: { part: (typeof parts)[number]; found: number } | null = null;
  for (const part of candidates) {
    const found = lines.filter((line) => part.text.includes(line)).length;
    const better =
      !best ||
      found > best.found ||
      (found === best.found && part.name === hinted && best.part.name !== hinted);
    if (better) best = { part, found };
  }
  return best && best.found * 2 >= lines.length && best.found > 0 ? { parts: [best.part] } : null;
}

/** A part's text as a hit's section shows it: headings demoted, a construct left open at its end closed. */
function sectionText(part: SourcePart): string {
  return closeOpenConstructs(demoteHeadings(part.text));
}

/** A hit grown into its section or span, with the file lines a span covers. */
interface HitSection {
  text: string;
  cut: boolean;
  lines?: [number, number];
}

/**
 * A hit as the whole `##` section (or the lead) its best chunk comes from
 * (`sourcePart`, with the line of the query's first match in it), read from
 * the source file: under the hit's header and a `####` naming the
 * section, with its headings demoted below that and a construct left open at
 * its end closed. Longer than `cap` tokens, it is cut after its last whole
 * block that fits, with a pointer to the file.
 *
 * A folded chunk's span (#3683) is each of its parts that way, in source
 * order, under the one header, with the file lines it covers: taken whole
 * when it fits `cap`, never cut.
 *
 * `"budget"`, so the caller keeps the snippet and says the budget was short,
 * when the section or span does not fit: not even the header, no block but a
 * heading after the cut, or a span over `cap`. Null, so the caller keeps the
 * snippet, when the file cannot be read, has changed since the index run (its
 * hash is not the indexed one, or the indexed hash cannot be read), or no
 * longer holds the chunk.
 */
function hitSection(
  result: SearchResult,
  best: ChunkMatch,
  matchLine: string | null,
  read: SourceReader,
  cap: number,
  indexed: IndexedChunk | null,
): HitSection | "budget" | null {
  const doc = read(result.path);
  // The index no longer holding the chunk the search matched, or a file
  // changed since that index snapshot, keeps the hit's snippet, and nothing
  // of the file is read for it (#3683).
  if (!doc || !indexed || indexed.hash === null || indexed.hash !== doc.hash) return null;
  const range: [number, number] | null = indexed.range
    ? [indexed.range[0] - doc.dropped, indexed.range[1] - doc.dropped]
    : null;
  const found = sourcePart(doc.body, best, matchLine, range);
  if (!found) return null;
  if (found.lines) {
    if (!found.parts.some((part) => part.text)) return null;
    const shown = found.parts.map((part) => {
      const text = part.text ? sectionText(part) : "";
      const named = part.name ? `#### ${oneLine(part.name)}` : "";
      return named && text ? `${named}\n${text}` : named || text;
    });
    const whole = `${hitHeader(result)}\n${shown.filter(Boolean).join(SEPARATOR)}`;
    if (estimateTokens(whole) > cap) return "budget";
    const lines =
      doc.line === undefined
        ? undefined
        : ([found.lines[0] + doc.line - 1, found.lines[1] + doc.line - 1] as [number, number]);
    return lines ? { text: whole, cut: false, lines } : { text: whole, cut: false };
  }
  const part = found.parts[0]!;
  if (!part.text) return null;
  const text = sectionText(part);
  const named = part.name ? `\n#### ${oneLine(part.name)}` : "";
  const head = `${hitHeader(result)}${named}`;
  const whole = `${head}\n${text}`;
  if (estimateTokens(whole) <= cap) return { text: whole, cut: false };
  const marker = `(truncated — brain read ${result.path})`;
  const cut = truncateAtBoundary(head, text, marker, cap);
  if (cut === null) return "budget";
  // A cut that keeps no block but headings says nothing the snippet does not.
  const kept = cut.slice(head.length + 1, cut.length - marker.length);
  return topLevelBlocks(kept).some((block) => block.type !== "heading")
    ? { text: cut, cut: true }
    : "budget";
}

interface NeighbourDoc {
  path: string;
  title: string;
  summary: string | null;
  status: string | null;
}

/** How many of the top hits contribute neighbours. */
const TOP_HITS_FOR_NEIGHBOURS = 3;
const RELATED_HEADING = "### Related";

/** A neighbour as one list item: the title opens the item, so it is made
 * block-safe; path and summary follow inline, flattened to one line. */
function neighbourLine(doc: NeighbourDoc): string {
  const summary = doc.summary ? ` — ${oneLine(doc.summary)}` : "";
  return `- ${blockSafe(doc.title)} (${oneLine(doc.path)})${summary}`;
}

/**
 * The top hits' neighbours, in the order they are offered to the budget:
 * first the nearest `_index.md` in each hit's directory or an ancestor, then
 * the documents one link away from the hits in either direction, the ones
 * more hits link first, then by path. A document already in `exclude` or
 * archived is never offered, and none is offered twice.
 */
function neighbours(
  db: Database,
  hits: string[],
  exclude: Set<string>,
  admit: (path: string) => boolean = () => true,
): NeighbourDoc[] {
  const byPath = db.prepare("SELECT path, title, summary, status FROM documents WHERE path = ?");
  const linked = db.prepare(
    `SELECT d.path, d.title, d.summary, d.status FROM links l
       JOIN documents d ON d.id = l.target_id
       WHERE l.source_id = (SELECT id FROM documents WHERE path = ?1)
     UNION
     SELECT d.path, d.title, d.summary, d.status FROM links l
       JOIN documents d ON d.id = l.source_id
       WHERE l.target_id = (SELECT id FROM documents WHERE path = ?1)`,
  );
  const seen = new Set(exclude);
  const offered: NeighbourDoc[] = [];
  const offer = (doc: NeighbourDoc | null | undefined): boolean => {
    if (!doc || seen.has(doc.path) || doc.status === "archived") return false;
    seen.add(doc.path);
    offered.push(doc);
    return true;
  };

  for (const hit of hits) {
    const dirs = hit.split("/").slice(0, -1);
    for (let depth = dirs.length; depth >= 0; depth--) {
      const index = [...dirs.slice(0, depth), "_index.md"].join("/");
      if (index === hit) continue;
      const doc = byPath.get(index) as NeighbourDoc | null;
      if (!doc) continue;
      // An index out of scope is passed over for the next one up.
      if (!admit(doc.path)) continue;
      offer(doc);
      break;
    }
  }

  const counts = new Map<string, { doc: NeighbourDoc; hits: number }>();
  for (const hit of hits) {
    for (const doc of linked.all(hit) as NeighbourDoc[]) {
      const entry = counts.get(doc.path);
      if (entry) entry.hits++;
      else counts.set(doc.path, { doc, hits: 1 });
    }
  }
  const ranked = [...counts.values()].sort(
    (a, b) => b.hits - a.hits || (a.doc.path < b.doc.path ? -1 : a.doc.path > b.doc.path ? 1 : 0),
  );
  for (const { doc } of ranked) if (admit(doc.path)) offer(doc);
  return offered;
}
