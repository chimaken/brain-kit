// `bun run lint` — runs every lint gate and aggregates their exit codes.
//
// The list is EXPLICIT, not a scripts/check-*.ts glob: check-dist.ts is a
// publish-time guard wired into prepublishOnly, not a lint, and a glob would
// drag it (and any future non-lint check script) into every lint run. The
// price of an explicit list is that a new lint must be added here — which is
// the point: joining the lint gate is a decision, not a filename side effect.
//
// The order is the report's order. The first five in-process gates read the
// files most other gates read too (ui-react, ui-server, ui-kit and module
// sources), so theirs are the parses the run's bounded cache keeps (#5321,
// `PARSE_CACHE_TEXT_LENGTH` in scripts/lib/source.ts).

import { existsSync } from "fs";
import { join, resolve } from "path";
import { withSourceCache } from "./lib/source";

const ROOT = resolve(import.meta.dir, "..");

const LINTS = [
  "checks/check-raw-buttons.ts", // raw <button> in ui-react needs a kit control or a raw-button marker (#1379)
  "checks/check-icon-imports.ts", // ui-react names lucide-react only in components/icons.ts, which re-exports only used glyphs (#4737)
  "checks/check-sqlite-prepare.ts", // ui-server db.prepare() with fixed SQL text, which recompiles on every call, outside its allow list (#4808)
  "checks/check-sqlite-open.ts", // ui-server constructs bun:sqlite connections only under src/db/ (#5262)
  "checks/check-kit-purity.ts", // ui-kit stays prop-driven: no store, no I/O, no ambient globals
  "checks/check-module-casts.ts", // `as` casts papering over the module config contract
  "checks/check-invisibles.ts", // raw control/invisible characters in tracked source
  "checks/check-env-access.ts", // ambient process.env outside per-package chokepoints
  "checks/check-frontmatter-parse.ts", // gray-matter parsing outside the cache-free parseFrontmatter helper (#142)
  "checks/check-inline-containment.ts", // hand-written `startsWith(`${root}/`)` containment outside isWithin (#3423)
  "checks/check-test-helpers.ts", // local copies of a test need that has a shared owner, against a shrinking baseline (#4835)
  "checks/check-leakage.ts", // personal strings anywhere in the tree (CI's leakage gate, runnable locally)
  "checks/check-root-stores.ts", // internal imperative store access must use an explicit root
  "checks/check-layer-direction.ts", // ui-react stores/, lib/ and connection.ts never import components/ (#1380)
  "checks/check-unused-exports.ts", // workspace package exports no other file imports (#2536)
  "checks/check-import-cycles.ts", // runtime import cycles between the source files of a package (#4816)
  "checks/check-oxlint.ts", // oxlint correctness pass (ruleset in .oxlintrc.json)
  "checks/check-react-ratchet.ts", // react/refs and react/set-state-in-effect in ui-react and ui-kit, against a shrinking per-file baseline (#5265)
  "checks/check-oxfmt.ts", // oxfmt formatting pass over the staged rollout scope (.oxfmtrc.json, #5137)
  "checks/check-ci-workflows.ts", // Single GitHub provider, safe fork execution and no active Depot definitions (#1320)
  "checks/check-citations.ts", // symbol-only code citations under docs/, no live `path:line`, no private repository (#5246)
];

/**
 * The AST gates run in this process: one TypeScript load and one parser entry
 * (`scripts/lib/source.ts`) instead of one process each (#4673), sharing one
 * listing of the tree and one parse of each file for the whole run (#5258,
 * `withSourceCache`). Each exports `lintGate(root)`, which prints what its
 * standalone run prints and returns its exit code. Every other gate keeps its
 * own process: none of them parses TypeScript, and oxlint and oxfmt run their
 * own binaries. Those processes all start before the first gate runs and work
 * beside the in-process gates; each one's output is printed whole in its place
 * in the list (#5321).
 */
export const IN_PROCESS = new Set([
  "checks/check-env-access.ts",
  "checks/check-frontmatter-parse.ts",
  "checks/check-inline-containment.ts",
  "checks/check-module-casts.ts",
  "checks/check-kit-purity.ts",
  "checks/check-raw-buttons.ts",
  "checks/check-root-stores.ts",
  "checks/check-layer-direction.ts",
  "checks/check-unused-exports.ts",
  "checks/check-import-cycles.ts",
  "checks/check-icon-imports.ts",
  "checks/check-sqlite-prepare.ts",
  "checks/check-sqlite-open.ts",
  "checks/check-test-helpers.ts",
]);

type Gate = { lintGate(root: string): number };

/** Runs `lints` against `root` in order and returns whether any failed; a gate that throws fails without stopping the run. */
export async function runLints(
  root: string,
  lints: readonly string[] = LINTS,
  load: (path: string) => Promise<Gate> = (path) => import(path),
): Promise<boolean> {
  return withSourceCache(() => runEach(root, lints, load));
}

async function runEach(
  root: string,
  lints: readonly string[],
  load: (path: string) => Promise<Gate>,
): Promise<boolean> {
  let failed = false;
  const spawned = new Map(
    lints
      .filter((lint) => !IN_PROCESS.has(lint) && existsSync(join(ROOT, "scripts", lint)))
      .map((lint) => [lint, spawnGate(join(ROOT, "scripts", lint), root)]),
  );
  for (const lint of lints) {
    const path = join(ROOT, "scripts", lint);
    console.log(`\n== ${lint}`);
    if (!existsSync(path)) {
      // A missing lint that "passes" is a silently disabled gate. Fail loudly.
      console.error(
        `scripts/${lint} does not exist — a lint listed in scripts/lint.ts is missing.`,
      );
      failed = true;
      continue;
    }
    if (IN_PROCESS.has(lint)) {
      try {
        if ((await load(path)).lintGate(root) !== 0) failed = true;
      } catch (error) {
        console.error(
          `scripts/${lint} threw: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
        failed = true;
      }
      // No forced collection between gates: the run's shared parses stay live (#5258).
      continue;
    }
    const run = await spawned.get(lint)!;
    process.stdout.write(run.stdout);
    process.stderr.write(run.stderr);
    if (run.exitCode !== 0) failed = true;
  }
  return failed;
}

/** Starts a gate in its own process, reading its output as it comes so a full pipe never stalls it. */
async function spawnGate(
  path: string,
  root: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const run = Bun.spawn(["bun", path, root], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { stdout, stderr, exitCode };
}

if (import.meta.main) {
  if (await runLints(ROOT)) {
    console.error("\nlint: FAILED (see the gates above)");
    process.exit(1);
  }
  console.log("\nlint: all gates clean");
}
