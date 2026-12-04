/**
 * Strict typecheck, partitioned (#5257).
 *
 * One `tsc --noEmit` over every file held one program of about 5,500 MiB and
 * needed a 6 GiB heap. Here each package's source is a composite check project
 * (packages/<dir>/tsconfig.check.json) that emits declarations only, into
 * node_modules/.cache/brain-typecheck/, never into dist/. `tsc -b` rebuilds a
 * package project only when its own inputs or a reference changed.
 *
 * The partitions below then check tests, stories, scripts, experiments and
 * evals against those declarations, each in its own `tsc -b` process, at most
 * two at a time, so at most two programs are held at once. A partition also
 * loads files outside its own include patterns (a root test importing a
 * script), which `tsc -b` does not track for a project that emits nothing, so
 * the partitions keep no incremental state and are checked in full on every
 * run.
 *
 * Arguments are passed to every compiler (CI adds --extendedDiagnostics).
 * Build-mode flags (`--force`, `--verbose`, …) skip the checkJs project, and
 * `--force` reaches only the package projects, which the partitions read.
 *
 *   bun scripts/typecheck.ts [tsc flags…]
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

/** Partitions checked at once. Each peaks near 2 GiB, so two stay well under the old single 6 GiB heap. */
export const PARTITION_CONCURRENCY = 2;

const BUILD_ONLY = new Set(["--build", "-b", "--force", "-f", "--verbose", "-v", "--dry", "-d", "--clean", "--stopBuildOnErrors"]);

/** The compiler invocations, in order: the checkJs project, the package projects, then the partitions. */
export function typecheckRuns(flags: readonly string[]): { name: string; args: string[] }[] {
  const partitionFlags = flags.filter(flag => flag !== "--force" && flag !== "-f");
  return [
    { name: "JavaScript (checkJs)", args: ["--noEmit", "-p", "scripts/tsconfig.mjs.json", ...flags.filter(flag => !BUILD_ONLY.has(flag))] },
    { name: "package sources", args: ["-b", "tsconfig.check.json", ...flags] },
    ...PARTITIONS.map(config => ({ name: config, args: ["-b", config, ...partitionFlags] })),
  ];
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const bun = Bun.which("bun") ?? process.execPath;
  // The largest program peaks near 2 GiB; a caller's own NODE_OPTIONS comes last and wins.
  const env = { ...process.env, NODE_OPTIONS: `--max-old-space-size=3072${process.env.NODE_OPTIONS ? ` ${process.env.NODE_OPTIONS}` : ""}` };
  let failed = 0;
  /** One compiler; its output is printed whole when it exits, so concurrent partitions never interleave. */
  async function run({ name, args }: { name: string; args: string[] }): Promise<void> {
    const child = Bun.spawn([bun, "run", "tsc", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    process.stdout.write(`typecheck: ${name}\n${out}`);
    if (err) process.stderr.write(err);
    if (code !== 0) { failed++; console.error(`typecheck: ${name} failed (${code})`); }
  }
  const [checkJs, packages, ...partitions] = typecheckRuns(process.argv.slice(2));
  await run(checkJs!);
  await run(packages!);
  const queue = [...partitions];
  await Promise.all(Array.from({ length: PARTITION_CONCURRENCY }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await run(next);
  }));
  process.exitCode = failed ? 1 : 0;
}
