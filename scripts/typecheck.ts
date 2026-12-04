/**
 * Strict typecheck, partitioned (#5257).
 *
 * One `tsc --noEmit` over every file held one program of about 5,500 MiB and
 * needed a 6 GiB heap. Here each package's source is a composite check project
 * (packages/<dir>/tsconfig.check.json) that emits declarations only, into
 * node_modules/.cache/brain-typecheck/, never into dist/. The partitions below
 * check tests, stories, scripts, experiments and evals against those
 * declarations, each in its own `tsc -b` process, so only one program is held
 * at a time. Arguments are passed to every compiler (CI adds
 * --extendedDiagnostics).
 *
 *   bun scripts/typecheck.ts [tsc build flags…]
 */
import { resolve } from "node:path";

export const PARTITIONS = [
  "tsconfig.check.package-tests.json",
  "tsconfig.check.runtime-tests.json",
  "tsconfig.check.server-tests.json",
  "tsconfig.check.ui.json",
  "tsconfig.check.scripts.json",
  "tsconfig.check.tests.json",
  "tsconfig.check.experiments.json",
] as const;

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const bun = Bun.which("bun") ?? process.execPath;
  const flags = process.argv.slice(2);
  const runs: [string, string[]][] = [
    ["JavaScript (checkJs)", ["--noEmit", "-p", "scripts/tsconfig.mjs.json"]],
    ["package sources", ["-b", "tsconfig.check.json"]],
    ...PARTITIONS.map(config => [config, ["-b", config]] as [string, string[]]),
  ];
  let failed = 0;
  for (const [name, args] of runs) {
    console.log(`typecheck: ${name}`);
    // The largest program peaks near 2 GiB; a caller's own NODE_OPTIONS comes last and wins.
    const env = { ...process.env, NODE_OPTIONS: `--max-old-space-size=3072${process.env.NODE_OPTIONS ? ` ${process.env.NODE_OPTIONS}` : ""}` };
    const child = Bun.spawn([bun, "run", "tsc", ...args, ...flags], { cwd: root, env, stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    if (code !== 0) { failed++; console.error(`typecheck: ${name} failed (${code})`); }
  }
  process.exitCode = failed ? 1 : 0;
}
