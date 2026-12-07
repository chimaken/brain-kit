/**
 * Strict typecheck, partitioned (#5257).
 *
 * One `tsc --noEmit` over every file held one program of about 5,500 MiB and
 * needed a 6 GiB heap. Here each package's source is a composite check project
 * (packages/<dir>/tsconfig.check.json) that emits declarations only, into
 * node_modules/.cache/brain-typecheck/, never into dist/. The partitions below
 * then check tests, stories, scripts, experiments and evals against those
 * declarations, each in its own `tsc -b` process, at most two at a time.
 *
 * Every run checks everything, as the single program did. `tsc -b` judges a
 * project up to date from its own files, so it misses a change to installed
 * declarations, to a sibling's package.json `exports`, or to a file outside a
 * partition's include patterns that the partition imports: the package
 * projects are rebuilt with `--force`, and the partitions keep no incremental
 * state. The cache holds the declarations between the steps of one run.
 *
 * Each compiler is capped at a 3 GiB heap, after any NODE_OPTIONS the caller
 * set, so a program that outgrows its partition fails instead of quietly
 * needing the old heap. Arguments reach every compiler (CI adds
 * --extendedDiagnostics); build-mode flags skip the checkJs project.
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

/** Partitions checked at once. Each peaks near 2.2 GiB, so two stay well under the old single 6 GiB heap. */
export const PARTITION_CONCURRENCY = 2;

/** The heap each compiler may use: the largest program peaks near 2.2 GiB. */
export const HEAP_MIB = 3072;

const BUILD_ONLY = new Set([
  "--build",
  "-b",
  "--force",
  "-f",
  "--verbose",
  "-v",
  "--dry",
  "-d",
  "--clean",
  "--stopBuildOnErrors",
]);

/** The compiler invocations, in order: the checkJs project, the package projects, then the partitions. */
export function typecheckRuns(flags: readonly string[]): { name: string; args: string[] }[] {
  const partitionFlags = flags.filter((flag) => flag !== "--force" && flag !== "-f");
  return [
    {
      name: "JavaScript (checkJs)",
      args: [
        "--noEmit",
        "-p",
        "scripts/tsconfig.mjs.json",
        ...flags.filter((flag) => !BUILD_ONLY.has(flag)),
      ],
    },
    { name: "package sources", args: ["-b", "tsconfig.check.json", "--force", ...partitionFlags] },
    ...PARTITIONS.map((config) => ({ name: config, args: ["-b", config, ...partitionFlags] })),
  ];
}

/** NODE_OPTIONS for every compiler: the caller's own options, then the heap cap, which therefore wins. */
export function typecheckNodeOptions(caller: string | undefined): string {
  return `${caller ? `${caller} ` : ""}--max-old-space-size=${HEAP_MIB}`;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const bun = Bun.which("bun") ?? process.execPath;
  // The cap comes last, so a caller's larger --max-old-space-size cannot lift it.
  const env = { ...process.env, NODE_OPTIONS: typecheckNodeOptions(process.env.NODE_OPTIONS) };
  let failed = 0;
  /** One compiler; its output is printed whole when it exits, so concurrent partitions never interleave. */
  async function run({ name, args }: { name: string; args: string[] }): Promise<void> {
    const child = Bun.spawn([bun, "run", "tsc", ...args], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    process.stdout.write(`typecheck: ${name}\n${out}`);
    if (err) process.stderr.write(err);
    if (code !== 0) {
      failed++;
      console.error(`typecheck: ${name} failed (${code})`);
    }
  }
  const [checkJs, packages, ...partitions] = typecheckRuns(process.argv.slice(2));
  await run(checkJs!);
  await run(packages!);
  const queue = [...partitions];
  await Promise.all(
    Array.from({ length: PARTITION_CONCURRENCY }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await run(next);
    }),
  );
  process.exitCode = failed ? 1 : 0;
}
