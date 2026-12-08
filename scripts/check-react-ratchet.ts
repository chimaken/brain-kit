// Ratchets two React rules in ui-react and ui-kit per file (#5265):
// `react/refs` (a render reads or writes `ref.current`) and
// `react/set-state-in-effect` (an effect sets state synchronously).
//
// Why a ratchet and not `.oxlintrc.json`: both rules hold hundreds of sites
// whose fixes are refactors, and one sweep would collide with every open
// change in those packages. So the config keeps them off, and this gate runs
// them instead: every file without an entry in
// scripts/react-ratchet-baseline.json is held at zero, and a file with an entry
// may hold at most its entry's count. A file over its count, or any site in a
// file with no entry, fails and names each site. An entry whose file now has
// fewer sites (or no longer exists) fails as stale, so the baseline only
// shrinks: fix a site, then lower the count or remove the entry.
//
// The files are those check-oxlint.ts lints (`oxlintFiles`, the shared tree
// listing), restricted to `SCOPE`, run in its batches through the same pinned
// `bun x oxlint`, with a config of its own that enables the react plugin and
// exactly `RULES`. Diagnostics are filtered by rule name as well, so nothing
// else is ever counted.
//
//   bun scripts/check-react-ratchet.ts [root]          the gate
//   bun scripts/check-react-ratchet.ts --write [root]  rewrite the baseline from the current counts
//
// `--write` keeps each kept entry's reason and gives a new entry an empty one,
// which the gate refuses until someone writes why the file gains sites. Use it
// to lower counts after fixing sites; a new site belongs fixed, not listed.

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { batches, oxlintFiles } from "./check-oxlint";

export const RULES = ["react/refs", "react/set-state-in-effect"] as const;
export const SCOPE = ["packages/ui-react/**", "packages/ui-kit/**"] as const;
export const BASELINE = "scripts/react-ratchet-baseline.json";
/** The pinned oxlint, as check-oxlint.ts runs it. */
export const OXLINT: readonly string[] = ["bun", "x", "oxlint"];

export interface Site {
  rule: string;
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface BaselineEntry {
  rule: string;
  file: string;
  count: number;
  reason: string;
}

export interface Report {
  /** Sites in a file with no entry for their rule, or in a file over its entry. */
  findings: Site[];
  /** Entries whose file now holds fewer sites than recorded. */
  stale: Array<{ rule: string; file: string; expected: number; actual: number }>;
  /** Shape problems in the baseline. */
  problems: string[];
}

/** The config the gate hands oxlint: the react plugin, exactly `RULES`, every category off. */
const RATCHET_CONFIG = {
  plugins: ["react"],
  categories: {
    correctness: "off",
    suspicious: "off",
    pedantic: "off",
    perf: "off",
    style: "off",
    restriction: "off",
    nursery: "off",
  },
  rules: Object.fromEntries(RULES.map((rule) => [rule, "error"])),
};

const key = (entry: { rule: string; file: string }) => `${entry.rule}\u0000${entry.file}`;

/** The files the gate lints: check-oxlint.ts's list, restricted to `SCOPE`. */
export function ratchetFiles(root: string): string[] {
  const scope = SCOPE.map((pattern) => new Bun.Glob(pattern));
  return oxlintFiles(root).filter((file) => scope.some((glob) => glob.match(file)));
}

/** oxlint's JSON diagnostics for `files`, as sites of `RULES` only. Throws when oxlint does not report. */
export function lintSites(
  root: string,
  files: readonly string[],
  oxlint: readonly string[] = OXLINT,
): Site[] {
  const dir = mkdtempSync(join(tmpdir(), "react-ratchet-"));
  try {
    const config = join(dir, "oxlintrc.json");
    writeFileSync(config, JSON.stringify(RATCHET_CONFIG));
    const sites: Site[] = [];
    for (const batch of batches(files)) {
      const run = Bun.spawnSync([...oxlint, "-c", config, "-f", "json", ...batch], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = run.stdout.toString();
      let parsed: { diagnostics?: unknown };
      try {
        parsed = JSON.parse(stdout) as { diagnostics?: unknown };
      } catch {
        throw new Error(
          `oxlint exited ${run.exitCode} without a JSON report:\n${run.stderr.toString()}${stdout}`,
        );
      }
      if (!Array.isArray(parsed.diagnostics))
        throw new Error(`oxlint's report has no diagnostics list:\n${stdout}`);
      for (const diagnostic of parsed.diagnostics as Array<{
        code?: string;
        message?: string;
        filename?: string;
        labels?: Array<{ span?: { line?: number; column?: number } }>;
      }>) {
        const rule = /^react\((.+)\)$/.exec(diagnostic.code ?? "")?.[1];
        if (!rule || !(RULES as readonly string[]).includes(`react/${rule}`)) continue;
        const span = diagnostic.labels?.[0]?.span;
        sites.push({
          rule: `react/${rule}`,
          file: diagnostic.filename ?? "?",
          line: span?.line ?? 0,
          column: span?.column ?? 0,
          message: diagnostic.message ?? "",
        });
      }
    }
    return sites.sort(
      (a, b) =>
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.line - b.line ||
        a.column - b.column ||
        (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Shape problems in a baseline: an unknown rule, a missing reason, a bad count, a duplicate or the wrong order. */
export function baselineProblems(entries: readonly BaselineEntry[]): string[] {
  const problems: string[] = [];
  entries.forEach((entry, index) => {
    const where = `${BASELINE} entry ${index + 1} (${entry.rule} ${entry.file})`;
    if (!(RULES as readonly string[]).includes(entry.rule))
      problems.push(`${where}: the ratchet has no rule named ${JSON.stringify(entry.rule)}`);
    if (typeof entry.reason !== "string" || entry.reason.trim().length < 10)
      problems.push(`${where}: needs a one-line reason`);
    if (!Number.isSafeInteger(entry.count) || entry.count < 1)
      problems.push(`${where}: count must be a positive whole number`);
    const previous = entries[index - 1];
    if (previous && key(previous) >= key(entry))
      problems.push(`${where}: entries are sorted by rule, then file, with no duplicates`);
  });
  return problems;
}

/** Compares the sites found with the baseline: over or unlisted sites are findings, entries above their file's count are stale. */
export function compare(sites: readonly Site[], baseline: readonly BaselineEntry[]): Report {
  const found = new Map<string, Site[]>();
  for (const site of sites) found.set(key(site), [...(found.get(key(site)) ?? []), site]);
  const listed = new Map(baseline.map((entry) => [key(entry), entry]));
  const findings: Site[] = [];
  for (const [entryKey, mine] of found) {
    const entry = listed.get(entryKey);
    if (!entry || mine.length > entry.count) findings.push(...mine);
  }
  const stale: Report["stale"] = [];
  for (const entry of baseline) {
    const actual = found.get(key(entry))?.length ?? 0;
    if (actual < entry.count)
      stale.push({ rule: entry.rule, file: entry.file, expected: entry.count, actual });
  }
  return { findings, stale, problems: baselineProblems(baseline) };
}

export function readBaseline(root: string): BaselineEntry[] {
  const path = resolve(root, BASELINE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as BaselineEntry[]) : [];
}

/** The baseline the current sites would need: each kept entry keeps its reason, a new one gets an empty reason. */
export function currentBaseline(
  sites: readonly Site[],
  previous: readonly BaselineEntry[],
): BaselineEntry[] {
  const reasons = new Map(previous.map((entry) => [key(entry), entry.reason]));
  const counts = new Map<string, { rule: string; file: string; count: number }>();
  for (const site of sites) {
    const entry = counts.get(key(site)) ?? { rule: site.rule, file: site.file, count: 0 };
    entry.count++;
    counts.set(key(site), entry);
  }
  return [...counts.values()]
    .sort((a, b) => (key(a) < key(b) ? -1 : 1))
    .map((entry) => ({ ...entry, reason: reasons.get(key(entry)) ?? "" }));
}

/** The gate as `bun run lint` runs it: prints its report and returns its exit code. */
export function lintGate(root: string, oxlint: readonly string[] = OXLINT): number {
  const files = ratchetFiles(root);
  const baseline = readBaseline(root);
  const { findings, stale, problems } = compare(lintSites(root, files, oxlint), baseline);
  if (findings.length === 0 && stale.length === 0 && problems.length === 0) {
    const listed = new Set(baseline.map((entry) => entry.file));
    const perRule = RULES.map(
      (rule) =>
        `${rule} ${baseline.filter((entry) => entry.rule === rule).reduce((sum, entry) => sum + entry.count, 0)}`,
    ).join(", ");
    console.log(
      `React ratchet: ${files.length - files.filter((file) => listed.has(file)).length} of ${files.length} ui-react/ui-kit files held at zero; ` +
        `${baseline.length} grandfathered entries in ${listed.size} files (sites: ${perRule}).`,
    );
    return 0;
  }
  if (findings.length > 0) {
    console.error(
      `New ${RULES.join(" / ")} sites: fix each one (read and write refs in effects or handlers, derive state during render); ` +
        `a new site is not added to ${BASELINE}:`,
    );
    for (const site of findings)
      console.error(`  ${site.file}:${site.line}:${site.column}: ${site.rule}: ${site.message}`);
  }
  for (const entry of stale) {
    console.error(
      `  ${entry.file}: ${BASELINE} records ${entry.expected} ${entry.rule} site(s), found ${entry.actual}; ` +
        "the entry is stale: lower its count, or remove it when none is left",
    );
  }
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    `\n${findings.length + stale.length + problems.length} finding(s) in the React ratchet (#5265).`,
  );
  return 1;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const root = resolve(args.find((arg) => arg !== "--write") ?? join(import.meta.dir, ".."));
  if (write) {
    const entries = currentBaseline(lintSites(root, ratchetFiles(root)), readBaseline(root));
    writeFileSync(resolve(root, BASELINE), `${JSON.stringify(entries, null, 2)}\n`);
    console.log(`Wrote ${entries.length} entries to ${BASELINE}.`);
    process.exit(0);
  }
  process.exit(lintGate(root));
}
