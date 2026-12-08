import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";

import type { BrainContext } from "../../lib/context.js";
import {
  auditTotals,
  auditWithModules,
  findBudgetOverruns,
  findOverdueReviews,
  findPastDates,
  findStale,
  isoDay,
  loadAuditDocs,
  type AuditDoc,
} from "../../lib/auditor.js";
import type { Taxonomy } from "../../lib/taxonomy.js";
import {
  documentUpdated,
  focusLinkedDocuments,
  overdueReviewRows,
  upcomingDeadlines,
} from "../../lib/briefing-reads.js";
import { openDatabase } from "../../lib/db.js";
import { silentEdits } from "../../lib/hygiene.js";
import { codeRanges, inRanges } from "../../lib/markdown-code.js";
import { filterSearch } from "../../lib/search-engine.js";
import { resolveStatsThresholds } from "../../lib/stats.js";
import { readStatsTrends } from "../../lib/stats-trends.js";
import type { CoreCommand } from "../types.js";
import { positiveIntegerFlag } from "../flags.js";
import { parseArgs, UsageError } from "../io.js";

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split("T")[0];
}

/** Milliseconds per day. */
const MS_PER_DAY = 86_400_000;

/**
 * `value` as an inline code span on one line, so a path or a frontmatter
 * value can neither open markdown or HTML nor break the warning across
 * lines. The fence is one backtick longer than any run inside.
 */
function literal(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Whether `value` is a real calendar day written `YYYY-MM-DD`. */
function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // An impossible day (2026-13-01) is an Invalid Date, whose toISOString throws.
  const time = new Date(`${value}T00:00:00Z`).getTime();
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/**
 * One warning line per `brain audit` finding about the focus document: an
 * overdue review, a blown token budget, past-dated lines. They come from the
 * audit's own checks, so the briefing and `brain audit` cannot disagree.
 * Every interpolated value is rendered through `literal`.
 */
function focusWarnings(
  docs: AuditDoc[],
  taxonomy: Taxonomy,
  focusRel: string,
  now: number,
): string[] {
  const focus = docs.find((d) => d.path === focusRel);
  if (!focus) return [];
  const warnings: string[] = [];
  const todayStr = isoDay(now);
  const path = literal(focusRel);

  for (const { due } of findOverdueReviews(docs, taxonomy, now).filter(
    (r) => r.doc.path === focusRel,
  )) {
    if (isDay(due)) {
      const days = Math.round((Date.parse(todayStr) - Date.parse(due)) / MS_PER_DAY);
      warnings.push(
        `> **Warning:** ${path} is ${days} day(s) overdue for review (due ${due}); the priorities below may be stale.`,
      );
    } else {
      warnings.push(
        `> **Warning:** ${path} is overdue for review (its due date ${literal(due)} is not a YYYY-MM-DD day); the priorities below may be stale.`,
      );
    }
  }
  for (const { tokens, maxTokens } of findBudgetOverruns(docs, taxonomy).filter(
    (o) => o.doc.path === focusRel,
  )) {
    warnings.push(
      `> **Warning:** ${path} is ~${tokens} tokens, over its ${maxTokens}-token budget.`,
    );
  }
  if (focus.status !== "archived" && taxonomy.canonicalPolicy.currentFocus) {
    const past = findPastDates(focus.content, todayStr).length;
    if (past > 0) {
      warnings.push(
        `> **Warning:** ${path} has ${past} line(s) naming a past date; \`brain audit\` lists them.`,
      );
    }
  }
  return warnings;
}

/** Overdue reviews listed before the rest are summarised. */
const DEFAULT_REVIEW_LIMIT = 5;
/** A content-hygiene run older than this many days is flagged. */
const HYGIENE_OVERDUE_DAYS = 10;
/** Where the content-hygiene skill keeps its log (its templates fix the layout). */
const HYGIENE_LAST_RUN = "context/hygiene/last-run.md";
const HYGIENE_OPEN = "context/hygiene/open.md";

export interface BriefingOptions {
  /** Evaluation clock for deterministic corpus trend and briefing checks. */
  now?: Date;
  /** Overdue reviews to list, oldest first, before `… and N more`. Default 5. */
  reviewLimit?: number;
}

/**
 * The day the content-hygiene skill last recorded a run: the date in its
 * `## Last run: <timestamp>` heading, else the file's frontmatter `updated`.
 * Null when neither holds a date.
 */
function lastHygieneRun(text: string): string | null {
  const parsed = parseFrontmatter(text, { dataOnly: true });
  const heading = /^## Last run:[ \t]*(\d{4}-\d{2}-\d{2})/m.exec(parsed.content)?.[1];
  if (heading && isDay(heading)) return heading;
  const updated = parsed.data.updated;
  const day = updated instanceof Date ? updated.toISOString().slice(0, 10) : String(updated ?? "");
  return isDay(day) ? day : null;
}

/** Open hygiene entries: the `### ` heading lines of open.md that are not code. */
function countOpenEntries(text: string): number {
  const body = parseFrontmatter(text, { dataOnly: true }).content;
  const code = codeRanges(body);
  let count = 0;
  let offset = 0;
  for (const line of body.split("\n")) {
    if (line.startsWith("### ") && !inRanges(code, offset)) count++;
    offset += line.length + 1;
  }
  return count;
}

/**
 * The Upkeep section: current audit must-fix findings, plus when
 * content-hygiene last ran and what it left open when the brain keeps logs.
 */
function upkeepLines(root: string, todayStr: string, mustFix: number): string[] {
  const lines = [
    "\n## Upkeep\n",
    `- ${mustFix} must-fix audit finding(s) (errors and warnings; brain audit)`,
  ];
  const lastRunPath = resolve(root, HYGIENE_LAST_RUN);
  const openPath = resolve(root, HYGIENE_OPEN);
  if (!existsSync(lastRunPath) && !existsSync(openPath)) return lines;
  // The log is written by hand as much as by the skill: a file that does not
  // parse is reported, never allowed to take the rest of the briefing down.
  let last: string | null = null;
  let lastUnreadable = false;
  if (existsSync(lastRunPath)) {
    try {
      last = lastHygieneRun(readFileSync(lastRunPath, "utf-8"));
    } catch {
      lastUnreadable = true;
    }
  }
  if (lastUnreadable) {
    lines.push(`- content-hygiene last run could not be read (${HYGIENE_LAST_RUN})`);
  } else if (last) {
    const age = Math.round((Date.parse(todayStr) - Date.parse(last)) / MS_PER_DAY);
    const overdue = age > HYGIENE_OVERDUE_DAYS ? " (overdue)" : "";
    lines.push(`- content-hygiene last ran ${last}, ${age} day(s) ago${overdue}`);
  } else {
    lines.push(`- content-hygiene has no recorded run (${HYGIENE_LAST_RUN})`);
  }
  if (existsSync(openPath)) {
    try {
      lines.push(`- ${countOpenEntries(readFileSync(openPath, "utf-8"))} open (${HYGIENE_OPEN})`);
    } catch {
      lines.push(`- open entries could not be counted (${HYGIENE_OPEN})`);
    }
  }
  return lines;
}

/**
 * Assemble the structured briefing data. Mechanical (no LLM): warnings about
 * the focus document, current focus, focus-linked documents, upcoming
 * deadlines, overdue reviews, recently active primary docs, silently-modified
 * files, and stale documents.
 *
 * Ported from the reference brain's generateBriefing (brain-cli.ts:328-433).
 * The one genericization: the current-focus document and its link graph are
 * keyed off `taxonomy.canonicalPath("currentFocus")` instead of the literal
 * "context/current-focus.md", and both sections are skipped when that canonical
 * path is unset — essential for a fresh template with no current-focus file.
 * Throws when the index is missing so importers can handle it themselves.
 */
export async function generateBriefing(
  brain: BrainContext,
  limit = 15,
  opts: BriefingOptions = {},
): Promise<string> {
  const reviewLimit = opts.reviewLimit ?? DEFAULT_REVIEW_LIMIT;
  if (!existsSync(brain.dbPath)) {
    throw new Error("Database not found. Run `brain index` first.");
  }
  const db = openDatabase(brain.dbPath, { readonly: true });
  const lines: string[] = [];
  const now = opts.now ?? new Date();
  const todayStr = isoDay(now.getTime());
  // One identity for the focus document: the indexed spelling, and only while
  // the file is there. Warnings, the section and its links all follow it.
  const canonicalFocus = brain.taxonomy.canonicalPath("currentFocus");
  const focusRel =
    canonicalFocus && existsSync(resolve(brain.root, canonicalFocus)) ? canonicalFocus : null;

  try {
    const docs = loadAuditDocs(db);
    const trends = readStatsTrends(brain.root, resolveStatsThresholds(brain.config), now);
    for (const v of trends.verdicts)
      if (v.state === "warning") lines.push(`> **Warning:** ${v.message}`, "");

    // 0. Warnings about the focus document, ahead of it, so stale priorities
    // are not read as current.
    if (focusRel) {
      const warnings = focusWarnings(docs, brain.taxonomy, focusRel, now.getTime());
      if (warnings.length > 0) lines.push(...warnings, "");
    }

    // 1. Current focus (verbatim, without frontmatter)
    if (focusRel) {
      const { content } = parseFrontmatter(readFileSync(resolve(brain.root, focusRel), "utf-8"), {
        dataOnly: true,
      });
      lines.push("## Current Focus\n");
      lines.push(content.trim());
    }

    // 2. Focus-linked documents (wiki-links from the current-focus doc)
    if (focusRel) {
      const focusLinks = focusLinkedDocuments(db, focusRel);
      if (focusLinks.length > 0) {
        lines.push("\n## Focus-Linked Documents\n");
        for (const r of focusLinks) {
          lines.push(`- ${r.updated} | ${r.type} | ${r.path} | ${r.title} | ${r.summary || ""}`);
        }
      }
    }

    // 3. Upcoming deadlines (next 60 days)
    const futureDate = addDays(todayStr, 60);
    const deadlines = upcomingDeadlines(db, todayStr, futureDate);
    if (deadlines.length > 0) {
      lines.push("\n## Upcoming Deadlines\n");
      for (const r of deadlines) {
        lines.push(`- ${r.deadline} | ${r.path} | ${r.title} | ${r.summary || ""}`);
      }
    }

    // 4. Overdue reviews: due before today, as `brain audit` reads it
    // (findOverdueReviews), so the audit the cap points to lists every one.
    const overdue = overdueReviewRows(db, todayStr);
    if (overdue.length > 0) {
      lines.push("\n## Overdue Reviews\n");
      for (const r of overdue.slice(0, reviewLimit)) {
        lines.push(`- ${r.next_review} | ${r.path} | ${r.title}`);
      }
      if (overdue.length > reviewLimit) {
        lines.push(`- … and ${overdue.length - reviewLimit} more (brain audit)`);
      }
    }

    // 4b. Upkeep: the same current findings and severity totals as `brain audit`,
    // including async module checks. Informational markers never inflate must-fix.
    const { mustFix } = auditTotals(await auditWithModules(db, brain, { now, docs }));
    lines.push(...upkeepLines(brain.root, todayStr, mustFix));

    // 5. Recently active primary docs
    const recent = filterSearch(db, { relevance: "primary", limit });
    if (recent.length > 0) {
      lines.push("\n## Recently Active\n");
      for (const r of recent) {
        lines.push(
          `- ${documentUpdated(db, r.path) || "?"} | ${r.type} | ${r.path} | ${r.title} | ${(r.summary || "").slice(0, 80)}`,
        );
      }
    }

    // 6. Silently modified (file changed but frontmatter `updated` not bumped).
    // Mtimes baselined via `brain accept-mtime` are exempt.
    const silentMods = silentEdits(db, { limit: 10 });
    if (silentMods.length > 0) {
      lines.push("\n## Silently Modified\n");
      for (const r of silentMods) {
        lines.push(`- file: ${r.file_mtime} | frontmatter: ${r.updated} | ${r.path} | ${r.title}`);
      }
    }

    // 7. Stale documents, by the taxonomy's thresholds: findStale is the
    // definition `brain audit` and `brain stats` share. Most overdue first.
    const stale = findStale(docs, brain.taxonomy, now.getTime()).sort(
      (a, b) => b.ageDays - b.threshold - (a.ageDays - a.threshold) || b.ageDays - a.ageDays,
    );
    if (stale.length > 0) {
      lines.push("\n## Stale Documents\n");
      for (const { doc, ageDays } of stale) {
        lines.push(`- ${doc.updated} (${ageDays}d ago) | ${doc.path} | ${doc.title}`);
      }
    }
  } finally {
    db.close();
  }

  return lines.join("\n");
}

export const briefingCommand: CoreCommand = {
  summary: "Emit a mechanical daily briefing (deadlines, reviews, silent edits)",
  flags: { boolean: [], value: ["limit", "limit-reviews"] },
  helpBlock: `brain briefing — mechanical daily status (no LLM)

  --limit <n>             Max recently-active docs (default: 15)
  --limit-reviews <n>     Overdue reviews to list before "… and N more" (default: 5)`,
  async run(args, cli) {
    const { flags } = parseArgs(args);
    const limit = positiveIntegerFlag(flags, "limit") ?? 15;
    let reviewLimit: number | undefined;
    if (flags["limit-reviews"] !== undefined) {
      reviewLimit =
        typeof flags["limit-reviews"] === "string" ? Number(flags["limit-reviews"]) : NaN;
      if (!Number.isSafeInteger(reviewLimit) || reviewLimit < 0) {
        throw new UsageError("--limit-reviews must be a non-negative integer");
      }
    }
    // Briefing is plain text (contract). Errors surface as usage failures.
    console.log(await generateBriefing(cli.brain, limit, { reviewLimit }));
  },
};
