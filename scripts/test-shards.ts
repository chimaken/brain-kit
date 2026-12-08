/**
 * CI's reviewed longest-file-first partition. The explicit refresh command
 * `bun scripts/refresh-unit-costs.ts <run-id> <attempt>` admits only complete,
 * successful hosted unit partitions with verified source and archive identity.
 * scripts/unit-shard-measurement.json records the current table's run, attempt,
 * actual checkout/tree/parents, job/step durations and artifact SHA256 digests.
 * Weights are completed-file elapsed seconds, with a positive 0.1s minimum.
 * New/renamed tests remain discoverable and receive the small-file default;
 * refresh validation names any observed unweighted file exceeding 30 seconds.
 * The historical partial observations of the first two-partition runs are
 * archived (archive/measurements commit d96d8541a493, #4705); they never described
 * a complete refresh or passing unfinished files.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import measuredCosts from "./test-shard-costs.json";

export const FILE_COST_SECONDS: Readonly<Record<string, number>> = measuredCosts;
const SMALL_FILE_SECONDS = 0.1;
const comparePaths = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The tooling test root: tests of `scripts/` and the CI workflows (#5258,
 * docs/decisions/tooling-test-root.md). Global plans and `bun run test` run
 * it; a plan for package changes leaves it out, so tooling tests never ride
 * along on product proof.
 */
export const TOOLING_ROOT = "scripts/tests";

/** Every Bun test root: the packages, root product invariants and tooling. */
export const TEST_ROOTS: readonly string[] = ["packages", "tests", TOOLING_ROOT];

// Verified against bun-v1.4.2 src/runtime/cli/test/Scanner.rs.
/** Bun 1.4.2 Scanner.rs's directory exclusions and test-name suffixes. A root
 * that does not exist contributes nothing, as `bun test ./missing` runs the
 * other roots: a checkout or fixture without the tooling root still runs. */
export function discoverTests(cwd: string, roots: readonly string[]): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(join(cwd, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && entry.name.toLowerCase() !== "node_modules") visit(path);
      } else if (
        entry.isFile() &&
        /(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(entry.name)
      ) {
        files.push(path);
      }
    }
  };
  for (const root of roots) if (existsSync(join(cwd, root))) visit(root);
  return files.sort(comparePaths);
}

/** Refuse an empty, duplicated, omitted or unexpected file assignment. */
export function assertPartition(
  files: readonly string[],
  shards: readonly (readonly string[])[],
): void {
  const expected = new Set(files);
  const assigned = shards.flat();
  if (
    !files.length ||
    !shards.length ||
    expected.size !== files.length ||
    shards.some((shard) => shard.length === 0) ||
    assigned.length !== files.length ||
    new Set(assigned).size !== assigned.length ||
    assigned.some((file) => !expected.has(file))
  ) {
    throw new Error("Test shards must be non-empty and cover every discovered file exactly once");
  }
}

/** Longest files first, placing each in the lightest shard; stable path ties. */
export function balanceTests(
  files: readonly string[],
  total: number,
  costs: Readonly<Record<string, number>> = FILE_COST_SECONDS,
): string[][] {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error("Invalid test shard count");
  if (files.length < total) throw new Error("Test shards must be non-empty");
  const cost = (file: string) => costs[file] ?? SMALL_FILE_SECONDS;
  if (files.some((file) => !Number.isFinite(cost(file)) || cost(file) <= 0)) {
    throw new Error("Test file costs must be positive finite seconds");
  }
  const shards: string[][] = Array.from({ length: total }, () => []);
  const seconds = Array<number>(total).fill(0);
  const ordered = [...files].sort((a, b) => cost(b) - cost(a) || comparePaths(a, b));
  for (const file of ordered) {
    let lightest = 0;
    for (let i = 1; i < total; i++) {
      if (
        seconds[i]! < seconds[lightest]! ||
        (seconds[i] === seconds[lightest] && shards[i]!.length < shards[lightest]!.length)
      )
        lightest = i;
    }
    shards[lightest]!.push(file);
    seconds[lightest]! += cost(file);
  }
  assertPartition(files, shards);
  // Return a deterministic explicit file list within each process.
  return shards.map((shard) => shard.sort(comparePaths));
}

export function selectShard(cwd: string, roots: readonly string[], value: string): string[] {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if (!match) throw new Error("Expected --balanced-shard=M/N (1 <= M <= N)");
  const index = Number(match[1]),
    total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
    throw new Error("Expected --balanced-shard=M/N (1 <= M <= N)");
  }
  const files = discoverTests(cwd, roots);
  const selected = balanceTests(files, total)[index - 1]!;
  const seconds = selected.reduce(
    (sum, file) => sum + (FILE_COST_SECONDS[file] ?? SMALL_FILE_SECONDS),
    0,
  );
  console.error(
    `Balanced shard ${value}: ${selected.length}/${files.length} files, estimated ${seconds.toFixed(1)}s`,
  );
  return selected.map((file) => `./${file}`);
}
