import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { Chunk } from "./types.js";

const MIN_TOKENS = 100;
const MAX_TOKENS = 1000;

/**
 * Estimate token count from text length.
 * Rough heuristic: ~4 characters per token.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface ChunkInput {
  title: string;
  content: string;
  documentId: number;
}

interface Section {
  heading: string;
  content: string;
  /**
   * Where the section sits in the chunked text, `[start, end)`: from its
   * heading (or first non-blank character) to just after its last
   * non-blank character. Null for a piece of a section split over several
   * chunks, whose text the chunker repacks (#3683).
   */
  span: [number, number] | null;
}

/*
 * The slice of mdast this reads, typed structurally rather than through
 * `@types/mdast`, as document-parts.ts does.
 */
interface MdNode {
  type: string;
  depth?: number;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MdNode[];
}

/**
 * Markdown structure comes from a real parser, GFM included (the one
 * `brain read` uses), not from scanning lines: a fence of any length or
 * marker, a table without outer pipes, a `##` inside code are all what
 * CommonMark says they are.
 */
const parser = unified().use(remarkParse).use(remarkGfm);

function topLevel(text: string): MdNode[] {
  return (parser.parse(text) as MdNode).children ?? [];
}

const startOf = (node: MdNode) => node.position?.start.offset ?? 0;
const endOf = (node: MdNode) => node.position?.end.offset ?? 0;

/**
 * A heading's text as written: after the `#`s for ATX, the text lines for
 * setext. A `##` heading whose text is empty is content, not a split; context
 * assembly reads a source's sections by the same rule (#3683).
 */
export function headingText(source: string): string {
  const atx = source.match(/^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/s);
  if (atx) return atx[1].trim();
  return source
    .split("\n")
    .slice(0, -1)
    .map((line) => line.trim())
    .join(" ")
    .trim();
}

/** The line ending a document uses: CRLF when it has one, else LF. Joins keep it. */
function eolOf(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * How many characters of blank lines open `text`. A blank line holds only
 * spaces and tabs (CommonMark), so a line with a nonbreaking space is not
 * one; context assembly places a lead's first line by this same rule (#4909).
 */
export function leadingBlankLength(text: string): number {
  return /^(?:[ \t]*\r?\n)*/.exec(text)![0].length;
}

/**
 * Drop the blank lines around a slice, and its trailing whitespace, but not
 * the indentation of its first line: four leading spaces are what make an
 * indented code block code, and a slice is parsed again after it is cut.
 */
function trimBlankLines(text: string): string {
  return text.slice(leadingBlankLength(text)).trimEnd();
}

/**
 * Cut `content` at its top-level headings of `depth`. The part before the
 * first one has a null heading. Headings with no text are content.
 */
function splitAtHeadings(
  content: string,
  depth: number,
): Array<{ heading: string | null; content: string; span: [number, number] }> {
  const parts: Array<{ heading: string | null; content: string; span: [number, number] }> = [];
  // A part's text, and where it sits: from its heading, or for the part
  // before the first heading from its first non-blank line, to just after
  // its last non-blank character.
  const part = (heading: string | null, head: number, from: number, to: number) => {
    const slice = content.slice(from, to);
    const text = trimBlankLines(slice);
    const lead = leadingBlankLength(slice);
    return {
      heading,
      content: text,
      span: [heading === null ? from + lead : head, from + lead + text.length] as [number, number],
    };
  };
  let heading: string | null = null;
  let head = 0;
  let from = 0;
  for (const node of topLevel(content)) {
    if (node.type !== "heading" || node.depth !== depth) continue;
    const text = headingText(content.slice(startOf(node), endOf(node)));
    if (!text) continue;
    parts.push(part(heading, head, from, startOf(node)));
    heading = text;
    head = startOf(node);
    from = endOf(node);
  }
  parts.push(part(heading, head, from, content.length));
  return parts;
}

/** Split markdown content into sections by its `##` headings. */
function splitBySections(content: string): Section[] {
  return splitAtHeadings(content, 2)
    .filter((part) => part.content)
    .map((part) => ({
      heading: part.heading ?? "(intro)",
      content: part.content,
      span: part.span,
    }));
}

/**
 * The chunker's version, stored on every document row it chunks. Bump it
 * whenever the same document would chunk differently: an index run re-chunks
 * each document whose stored version is another one, once, even when its file did
 * not change.
 */
export const CHUNKER_VERSION = 5;

/** Every code block in the subtree, as [start, end) offsets: nothing is split inside one. HTML is not code. */
function codeRanges(
  node: MdNode,
  base: number,
  ranges: Array<[number, number]>,
): Array<[number, number]> {
  if (node.type === "code") ranges.push([base + startOf(node), base + endOf(node)]);
  for (const child of node.children ?? []) codeRanges(child, base, ranges);
  return ranges;
}

/** Every table in the subtree below `node`, the node itself excluded. */
function nestedTables(node: MdNode, tables: MdNode[]): MdNode[] {
  for (const child of node.children ?? []) {
    if (child.type === "table") tables.push(child);
    else nestedTables(child, tables);
  }
  return tables;
}

/** A run of a block's lines that is cut as one, and the rows a piece starting at it repeats first. */
interface LineUnit {
  text: string;
  header?: string;
}

/**
 * A block's lines, as the units it may be cut into. Lines end in LF or CRLF
 * (the CR stays on its line). A file with bare-CR line endings, which the
 * parser also accepts, is not cut at lines: a known limit, rare outside very
 * old Mac files.
 *
 * The units are the block's lines, except that the lines of
 * a code block (at any depth, a fence inside a list item included) stay
 * together as one unit. With `tables`, a table inside the block (in a list
 * item, a blockquote) keeps its header and separator lines together, data
 * rows or not, and each of its data rows carries those two lines, with the
 * prefix its own line has (`> `, the list indentation, never a list marker),
 * to lead a piece it opens. The size exception is the top level's: a header
 * and separator that pass the limit together while the header line alone
 * does not are not kept together, and not repeated.
 */
function lineUnits(block: string, node: MdNode, base: number, tables = false): LineUnit[] {
  const lines = block.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const lineAt = (at: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= at) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  // Where each line's unit ends (inclusive), when it runs past the line.
  const joinTo = lines.map((_, index) => index);
  const headers: Array<string | undefined> = [];
  for (const [s, e] of codeRanges(node, -base, [])) {
    const first = lineAt(s);
    joinTo[first] = Math.max(joinTo[first], lineAt(e - 1));
  }
  for (const table of tables ? nestedTables(node, []) : []) {
    const rows = table.children ?? [];
    if (rows.length === 0) continue;
    const headerLine = lineAt(startOf(rows[0]) - base);
    // The separator's last line: before the first data row, or the table's last line when it has none.
    const separatorEnd =
      rows.length > 1 ? lineAt(startOf(rows[1]) - base) - 1 : lineAt(endOf(table) - base - 1);
    // As at the top level, the header and separator pass the limit together
    // only when the header line alone does; otherwise the table is cut at
    // lines like any text.
    const headerRows = lines.slice(headerLine, separatorEnd + 1).join("\n");
    if (estimateTokens(headerRows) > MAX_TOKENS && estimateTokens(lines[headerLine]) <= MAX_TOKENS)
      continue;
    joinTo[headerLine] = Math.max(joinTo[headerLine], separatorEnd);
    if (rows.length < 2) continue;
    const firstRow = separatorEnd + 1;
    const prefix = lines[firstRow].slice(0, startOf(rows[1]) - base - starts[firstRow]);
    const header = [
      prefix + lines[headerLine].slice(startOf(rows[0]) - base - starts[headerLine]),
      ...lines.slice(headerLine + 1, firstRow),
    ].join("\n");
    for (const row of rows.slice(1)) headers[lineAt(startOf(row) - base)] = header;
  }
  const units: LineUnit[] = [];
  for (let index = 0; index < lines.length;) {
    let end = joinTo[index];
    for (let k = index; k <= end; k++) end = Math.max(end, joinTo[k]);
    units.push({ text: lines.slice(index, end + 1).join("\n"), header: headers[index] });
    index = end + 1;
  }
  return units;
}

/**
 * A table cut at row boundaries, the header and separator rows at the top of
 * every piece. Two cases the size bound allows:
 *
 * - A row that does not fit even with the header goes out as a piece of its
 *   own, without it; the header still opens the table, alone if it must.
 * - The header and separator together pass the limit only when the header
 *   line alone does (the single-line exception). When the header fits and
 *   the separator tips it over, the table is cut at lines like any text,
 *   which leaves no piece over the limit.
 */
function splitTable(block: string, node: MdNode, base: number): string[] {
  const rows = node.children ?? [];
  const headerEnd = rows.length > 1 ? startOf(rows[1]) - base : block.length;
  const eol = eolOf(block);
  const header = block.slice(startOf(rows[0] ?? node) - base, headerEnd).replace(/(?:\r?\n)+$/, "");
  const headerLine = header.split("\n")[0];
  if (estimateTokens(header) > MAX_TOKENS && estimateTokens(headerLine) <= MAX_TOKENS) {
    return splitLines(block, node, base);
  }
  if (rows.length < 2) return [block];
  const fits = (lines: string[]) => estimateTokens(lines.join(eol)) <= MAX_TOKENS;
  const pieces: string[] = [];
  let current: string[] | null = null;
  let headerShown = false;
  for (const row of rows.slice(1)) {
    const text = block.slice(startOf(row) - base, endOf(row) - base);
    if (current && fits([...current, text])) {
      current.push(text);
      continue;
    }
    if (current) pieces.push(current.join(eol));
    if (fits([header, text])) {
      current = [header, text];
      headerShown = true;
    } else {
      if (!headerShown) pieces.push(header);
      headerShown = true;
      pieces.push(text);
      current = null;
    }
  }
  if (current) pieces.push(current.join(eol));
  return pieces;
}

/**
 * Break one top-level block that is over the limit into pieces that are not:
 * a table at row boundaries, anything else, HTML included, at line boundaries
 * outside code, a table nested in it (a list, a blockquote) led by its header
 * rows in every piece that opens inside it. A code block is never broken; a single line over the limit
 * stays whole.
 */
function splitBlock(block: string, node: MdNode, base: number): string[] {
  if (node.type === "code") return [block];
  if (node.type === "table") return splitTable(block, node, base);
  return splitLines(block, node, base, true);
}

/**
 * Cut a block at line boundaries into pieces within the limit, never inside
 * code. With `tables`, a piece that opens on a nested table's data row starts
 * with that table's header and separator rows, when they fit with the row.
 */
function splitLines(block: string, node: MdNode, base: number, tables = false): string[] {
  const pieces: string[] = [];
  const fits = (lines: string[]) => estimateTokens(lines.join("\n")) <= MAX_TOKENS;
  let current: string[] = [];
  for (const unit of lineUnits(block, node, base, tables)) {
    if (current.length > 0 && !fits([...current, unit.text])) {
      pieces.push(current.join("\n"));
      current = [];
    }
    if (current.length === 0 && unit.header) {
      // A row too wide to share a piece with the header goes out alone, and
      // the next row opens a piece of its own, led by the header again.
      if (!fits([unit.header, unit.text])) {
        pieces.push(unit.text);
        continue;
      }
      current.push(unit.header);
    }
    current.push(unit.text);
  }
  if (current.length > 0) pieces.push(current.join("\n"));
  return pieces;
}

/** Pack a part's top-level blocks into pieces of at most MAX_TOKENS, splitting any block that alone is over it. */
function packBlocks(content: string): string[] {
  const pieces: string[] = [];
  let current: string[] = [];
  const gap = eolOf(content).repeat(2);
  const size = (parts: string[]) => estimateTokens(parts.join(gap));
  for (const node of topLevel(content)) {
    const block = content.slice(startOf(node), endOf(node));
    const parts =
      estimateTokens(block) > MAX_TOKENS ? splitBlock(block, node, startOf(node)) : [block];
    for (const part of parts) {
      if (current.length > 0 && size([...current, part]) > MAX_TOKENS) {
        pieces.push(current.join(gap));
        current = [];
      }
      current.push(part);
    }
  }
  if (current.length > 0) pieces.push(current.join(gap));
  return pieces;
}

/** Split a section at its `###` headings. The part before the first one keeps the section's heading. */
function splitAtSubheadings(section: Section): Section[] {
  return splitAtHeadings(section.content, 3)
    .filter((part) => part.content)
    .map((part) => ({
      heading:
        part.heading === null
          ? section.heading
          : section.heading === "(intro)"
            ? part.heading
            : `${section.heading} › ${part.heading}`,
      content: part.content,
      span: null,
    }));
}

/**
 * Split a section that is over MAX_TOKENS, most structural boundary first:
 * at its `###` headings, then between blocks, then inside a table at row
 * boundaries or inside other blocks at lines, never inside code. Pieces after
 * the first under one heading are marked `(cont.)`.
 */
function splitLargeSection(section: Section): Section[] {
  // A `###` part under MIN_TOKENS (an intro line, a short subsection) goes
  // into the part after it, keeping its own `###` line, as phase 1 does for
  // a small `##` section.
  const parts = splitAtSubheadings(section);
  for (let i = 0; i < parts.length - 1; i++) {
    if (estimateTokens(parts[i].content) >= MIN_TOKENS) continue;
    const label =
      parts[i].heading === section.heading ? "" : `### ${parts[i].heading.split(" › ").pop()}\n\n`;
    parts[i + 1] = {
      heading: parts[i + 1].heading,
      content: `${label}${parts[i].content}\n\n${parts[i + 1].content}`,
      span: null,
    };
    parts.splice(i, 1);
    i--;
  }
  const result: Section[] = [];
  for (const part of parts) {
    const pieces =
      estimateTokens(part.content) > MAX_TOKENS ? packBlocks(part.content) : [part.content];
    pieces.forEach((content, index) => {
      result.push({
        heading: index === 0 ? part.heading : `${part.heading} (cont.)`,
        content,
        span: null,
      });
    });
  }
  // Repacking can bring the section back as one chunk (its paragraphs'
  // indentation stripped): nothing was split, so it keeps the section's span (#4909).
  if (result.length === 1) result[0]!.span = section.span;
  return result;
}

/**
 * The heading line a folded stub keeps inside the chunk it joins, so its text
 * still sits under its own heading: none when it continues the same heading,
 * `### sub` for a `## › ###` piece, `## heading` otherwise.
 */
function foldLabel(heading: string, previous: string): string {
  const base = (h: string) => h.replace(/ \(cont\.\)$/, "");
  if (heading === "(intro)" || base(heading) === base(previous)) return "";
  const sub = base(heading).split(" › ");
  return sub.length > 1 ? `### ${sub[sub.length - 1]}\n\n` : `## ${base(heading)}\n\n`;
}

/**
 * Deterministic markdown chunking by ## headings.
 *
 * - Splits content by ## headings into sections
 * - Merges small sections (<100 tokens) with the next section
 * - Splits large sections (>1000 tokens) at ### headings, then blank lines,
 *   then table rows (repeating the table header), never inside a fence
 * - Folds a final chunk under 100 tokens into the one before it, when the
 *   result stays within 1000: a closing link list or sign-off has no next
 *   section to merge into, and alone it is a chunk carrying almost no text
 * - Records each chunk's source lines (`start_line`, `end_line`, 1-based in
 *   `content`) when it is made of whole sections, a section repacked into
 *   one chunk included; a chunk holding a piece of a section split over
 *   several chunks records none (#3683)
 */
export function chunkDocument(input: ChunkInput): Omit<Chunk, "id">[] {
  const sections = splitBySections(input.content);

  if (sections.length === 0) {
    return [];
  }

  // Phase 1: merge small sections with the next section
  const merged: Section[] = [];
  let i = 0;

  while (i < sections.length) {
    const section = sections[i];
    const tokens = estimateTokens(section.content);

    if (tokens < MIN_TOKENS && i + 1 < sections.length) {
      // Merge with the next section
      const next = sections[i + 1];
      sections[i + 1] = {
        heading: next.heading,
        content: `${section.heading !== "(intro)" ? `## ${section.heading}\n\n` : ""}${section.content}\n\n${next.content}`,
        span: joinSpans(section.span, next.span),
      };
      i++;
      continue;
    }

    merged.push(section);
    i++;
  }

  // Phase 2: split large sections by structure
  const final: Section[] = [];
  for (const section of merged) {
    const tokens = estimateTokens(section.content);
    if (tokens > MAX_TOKENS) {
      final.push(...splitLargeSection(section));
    } else {
      final.push(section);
    }
  }

  // Phase 3: fold a trailing stub back into the chunk before it
  if (final.length > 1) {
    const last = final[final.length - 1];
    const previous = final[final.length - 2];
    if (estimateTokens(last.content) < MIN_TOKENS) {
      const label = foldLabel(last.heading, previous.heading);
      const content = `${previous.content}\n\n${label}${last.content}`;
      if (estimateTokens(content) <= MAX_TOKENS) {
        final.splice(final.length - 2, 2, {
          heading: previous.heading,
          content,
          span: joinSpans(previous.span, last.span),
        });
      }
    }
  }

  // Phase 4: convert to Chunk objects. The text's line breaks are found once,
  // so recording every chunk's lines stays linear in the document.
  const lineOf = lineIndex(input.content);
  return final.map((section, index) => ({
    document_id: input.documentId,
    chunk_index: index,
    heading: section.heading,
    content: section.content,
    token_estimate: estimateTokens(section.content),
    start_line: section.span ? lineOf(section.span[0]) : null,
    end_line: section.span ? lineOf(section.span[1] - 1) : null,
  }));
}

/** Two consecutive sections' spans as one, or null when either is a piece. */
function joinSpans(
  first: [number, number] | null,
  second: [number, number] | null,
): [number, number] | null {
  return first && second ? [first[0], second[1]] : null;
}

/**
 * The 1-based line an offset of `text` is on, counting LF (a CRLF's CR stays
 * on its line, a bare CR does not end one: the line-cutting limit above). The
 * line breaks are found in one pass; each lookup is a binary search over them.
 */
export function lineIndex(text: string): (offset: number) => number {
  const breaks: number[] = [];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) breaks.push(at);
  return (offset) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (breaks[mid]! < offset) low = mid + 1;
      else high = mid;
    }
    return low + 1;
  };
}

/**
 * Format chunk text for embedding, prepending title, heading, and (when
 * available) an LLM-generated context blurb situating the chunk in its
 * document (contextual retrieval).
 */
export function chunkTextForEmbedding(
  title: string,
  heading: string,
  content: string,
  context?: string | null,
): string {
  const contextLine = context ? `${context}\n` : "";
  return `[${title}] [${heading}]\n${contextLine}${content}`;
}
