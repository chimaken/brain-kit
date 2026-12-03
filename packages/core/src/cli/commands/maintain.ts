import { loadVecSupport, openDatabase, vecTableExists } from "../../lib/db.js";
import { compactVectors, needsCompaction, readVectorSlots } from "../../lib/indexer.js";
import { auditTotals, auditWithModules } from "../../lib/auditor.js";
import { runRegistry } from "../../lib/index-registry.js";
import { pruneScratch } from "../../lib/scratch.js";
import { tagReport } from "../../lib/tags.js";
import { summarizeTagReport } from "./tags.js";
import { collectAndRecordStats, describeRecord } from "./stats.js";
import type { StatsTrends } from "../../lib/stats-trends.js";
import {
  GitPackingSkipped,
  gitObjectCounts,
  GitNoSpaceError,
  GitUnavailableError,
  gitPackingHeadroom,
  isGitWorkTree,
  packRepository,
} from "../../lib/git-storage.js";
import { workerOutputAllowance } from "../../config/env.js";
import type { CoreCommand } from "../types.js";
import { emit, embeddingDims, parseArgs, reindexWithProviders, UsageError } from "../io.js";

const HELP = `brain maintain — routine maintenance (cron-friendly)

Runs, in order: the _index.md registry tables (the same step as
\`brain registry\`, which writes only generated regions whose table changed),
an incremental index (+embeddings when a key is configured), a
vector-table compaction when fewer than half its slots are live (the same step
as \`brain index --compact\`), an audit snapshot (the counts \`brain audit\`
reports, module hygiene checks included, with its must-fix and informational
totals), a stats snapshot (the day's
\`brain stats\` figures kept in .stats-history.jsonl, one per day — the same
step as \`brain stats --record\`), a tag report (counts only;
see \`brain tags\`), a git packing pass when the brain is a git work tree (git's
non-destructive loose-objects, incremental-repack and pack-refs tasks), then a
prune of the scratch area (files older than 7 days, then the oldest until
under 1 GB). Exits 2 if any step failed; the tag report never fails the run.
A failed run's last stderr line names each failed step and the start of its
result, so a caller that keeps only the end of stderr still sees which step
failed.
Module cron jobs are separate (advisory manifest entries consumed by the
container entrypoint).

  --no-git                Skip the git packing step

The hosting container runs this daily. A brain with no chat server has no
other periodic pass over the scratch area, so schedule this command (cron) or
scratch is pruned only when something writes into it.`;

/**
 * The git step's out-of-space refusal. A hosted maintenance worker packs into
 * a private output stage whose size its launcher declares (#3357); without
 * that declaration the limit is the filesystem holding `.git`.
 */
function describeNoSpace(gitMessage: string, available: number | null): string {
  const headroom =
    available === null
      ? "available space unknown when the step started"
      : `${available} bytes available when the step started`;
  const allowance = workerOutputAllowance();
  const where = allowance
    ? `in the maintenance worker's output stage (allowance ${allowance.bytes} bytes, set by ${allowance.setting}; ${headroom})`
    : `on the filesystem holding .git (${headroom})`;
  return `FAILED — no space: git packing ran out of space ${where}. git: ${gitMessage}`;
}

export const maintainCommand: CoreCommand = {
  summary:
    "Run routine maintenance: registry tables, incremental index, vector compaction, audit snapshot, stats history, tag report, git packing, scratch prune",
  flags: { boolean: ["dry-run", "no-git"], value: [] },
  helpBlock: HELP,
  async run(args, cli): Promise<number> {
    const { args: pos, flags } = parseArgs(args);
    if (pos.length > 0)
      throw new UsageError(`brain maintain takes no positional arguments (got "${pos[0]}")`);
    const report: Array<{ step: string; result: string; trends?: StatsTrends }> = [];
    const dims = embeddingDims(cli.embeddings);

    // 0. Registry tables, before the index so it reads what they wrote. The
    // only markdown maintain writes: generated regions whose content changed.
    try {
      const result = runRegistry(cli.brain.root, cli.brain.taxonomy, {
        asOf: new Date().toISOString().slice(0, 10),
      });
      const summary = `${result.written.length} of ${result.indexes} table(s) rewritten`;
      report.push({
        step: "registry",
        result:
          result.invalid.length === 0
            ? `ok — ${summary}`
            : `FAILED — invalid registry: in ${result.invalid.map((p) => p.path).join(", ")}; ${summary}`,
      });
    } catch (e) {
      report.push({ step: "registry", result: `FAILED — ${(e as Error).message}` });
    }

    // 1. Incremental index (+embeddings when available — self-heals vectors).
    try {
      const stats = await reindexWithProviders(cli);
      report.push({
        step: "index",
        result: `ok — ${stats.added} added, ${stats.updated} updated, ${stats.deleted} deleted, ${stats.embeddings} embeddings`,
      });
    } catch (e) {
      report.push({ step: "index", result: `FAILED — ${(e as Error).message}` });
    }

    // 2. Vector compaction, only when it would reclaim something. Deleted
    // vectors leave slots sqlite-vec never reuses; see lib/indexer/compact.ts.
    try {
      const db = openDatabase(cli.brain.dbPath, { embeddingDimensions: dims });
      try {
        if (vecTableExists(db)) await loadVecSupport(db);
        const before = readVectorSlots(db);
        if (before.allocated === null) {
          report.push({ step: "vectors", result: "skipped — vector slots could not be read" });
        } else if (!needsCompaction(db, before)) {
          report.push({
            step: "vectors",
            result: `ok — ${before.live} of ${before.allocated} slots live, nothing to reclaim`,
          });
        } else {
          compactVectors(db);
          const after = readVectorSlots(db);
          report.push({
            step: "vectors",
            result: `ok — compacted ${before.allocated} slots to ${after.allocated} for ${after.live} live`,
          });
        }
      } finally {
        db.close();
      }
    } catch (e) {
      report.push({ step: "vectors", result: `FAILED — ${(e as Error).message}` });
    }

    // 3. Audit snapshot.
    try {
      const db = openDatabase(cli.brain.dbPath, { readonly: true });
      let issues;
      try {
        issues = await auditWithModules(db, cli.brain);
      } finally {
        db.close();
      }
      // The totals `brain audit --json` reports, from the same function.
      const { errors, warnings, infos, mustFix, informational } = auditTotals(issues);
      report.push({
        step: "audit",
        result: `${errors} error(s), ${warnings} warning(s), ${infos} info(s); ${mustFix} must-fix, ${informational} informational`,
      });
    } catch (e) {
      report.push({ step: "audit", result: `FAILED — ${(e as Error).message}` });
    }

    // 4. Stats history: the day's figures, after the index they describe. A
    // second run the same day replaces that day's snapshot.
    try {
      const recorded = await collectAndRecordStats(cli);
      report.push({
        step: "stats",
        result: `ok — ${describeRecord(recorded)}`,
        trends: recorded.trends,
      });
    } catch (e) {
      report.push({ step: "stats", result: `FAILED — ${(e as Error).message}` });
    }

    // 5. Tag report, counts only. Read-only, and never a failed step: a
    // tidy-up hint must not turn a cron run red.
    try {
      report.push({
        step: "tags",
        result: summarizeTagReport(tagReport(cli.brain.root, cli.brain.taxonomy)),
      });
    } catch (e) {
      report.push({ step: "tags", result: `skipped — ${(e as Error).message}` });
    }

    // 6. Git packing. Loose objects pile up in a content repo because git's
    // automatic gc counts objects, not bytes; see lib/git-storage.ts. A brain
    // on a machine without git has no repository to pack, so a missing binary
    // skips; git refusing a repository it found fails.
    if (flags["no-git"] === true) {
      report.push({ step: "git", result: "skipped — --no-git" });
    } else {
      try {
        if (!isGitWorkTree(cli.brain.root)) {
          report.push({ step: "git", result: "skipped — not a git repository" });
        } else {
          const garbage = gitObjectCounts(cli.brain.root).garbage;
          let available: number | null = null;
          try {
            const headroom = gitPackingHeadroom(cli.brain.root);
            available = headroom.availableBytes;
            const { packed } = packRepository(cli.brain.root, headroom);
            report.push({ step: "git", result: `ok — packed ${packed} loose object(s)` });
          } catch (e) {
            if (e instanceof GitPackingSkipped)
              report.push({ step: "git", result: `skipped — ${e.message}` });
            else if (e instanceof GitNoSpaceError)
              report.push({ step: "git", result: describeNoSpace(e.message, available) });
            else report.push({ step: "git", result: `FAILED — ${(e as Error).message}` });
          }
          if (garbage.count)
            report.at(-1)!.result += `; garbage: ${garbage.count} file(s), ${garbage.bytes} bytes`;
        }
      } catch (e) {
        const message = (e as Error).message;
        report.push({
          step: "git",
          result: e instanceof GitUnavailableError ? `skipped — ${message}` : `FAILED — ${message}`,
        });
      }
    }

    // 7. Scratch prune. Writes into scratch prune as they go; this is the
    // periodic pass, which the hosting cron runs daily through `maintain`.
    try {
      const pruned = pruneScratch(cli.brain.root);
      if (pruned.pinError) throw new Error(`scratch pruning suspended: ${pruned.pinError}`);
      const summary = `removed ${pruned.removed.length} file(s), ${pruned.files} file(s) and ${pruned.bytes} bytes left; ${pruned.pinned.files} pinned file(s), ${pruned.overageBytes} bytes over cap`;
      report.push({
        step: "scratch",
        result:
          pruned.failed.length === 0
            ? `ok — ${summary}`
            : `FAILED — ${pruned.failed.length} file(s) could not be removed: ` +
              pruned.failed.map((f) => `${f.path} (${f.reason})`).join(", ") +
              `; ${summary}`,
      });
    } catch (e) {
      report.push({ step: "scratch", result: `FAILED — ${(e as Error).message}` });
    }

    emit(cli.json, report, () => {
      console.log("Maintenance run:\n");
      for (const r of report) {
        console.log(`  ${r.step.padEnd(10)} ${r.result}`);
        for (const v of r.trends?.verdicts ?? [])
          if (v.state === "warning") console.log(`    ${v.message}`);
      }
    });

    const failed = failedStepsLine(report);
    if (failed === null) return 0;
    // Last on stderr: the cron wrapper records only stderr's tail, which the
    // steps' own diagnostics (embedding skips, provider logs) otherwise fill.
    console.error(failed);
    return 2;
  },
};

/** Characters of all failed steps' results together in the closing stderr line. */
const FAILED_RESULTS_CHARS = 800;
/** Upper bound on one failed step's share, when few steps failed. */
const FAILED_RESULT_CHARS = 200;

/**
 * The closing stderr line of a failed run, or null when no step failed. Each
 * failed step contributes its name and the start of its result's first line,
 * cut so that every name fits even when all steps fail: at most about 1,000
 * characters, well inside the cron record's 2,000-character tail.
 */
export function failedStepsLine(
  report: ReadonlyArray<{ step: string; result: string }>,
): string | null {
  const failed = report.filter((r) => r.result.startsWith("FAILED"));
  if (failed.length === 0) return null;
  const budget = Math.min(FAILED_RESULT_CHARS, Math.floor(FAILED_RESULTS_CHARS / failed.length));
  const parts = failed.map(({ step, result }) => {
    const detail = (result.replace(/^FAILED(?: \u2014)?\s*/, "").split("\n")[0] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const cut = detail.length > budget ? `${detail.slice(0, budget - 1)}\u2026` : detail;
    return cut ? `${step} (${cut})` : step;
  });
  return `brain maintain: FAILED step(s): ${parts.join(", ")}`;
}
