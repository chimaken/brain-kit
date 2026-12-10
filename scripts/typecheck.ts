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
import { readFileSync, rmSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Partitions ordered heaviest-first so concurrent workers avoid tail stalls
 * while checking the exact same set of files (#5257).
 */
export const PARTITIONS = [
  "tsconfig/ui.json",
  "tsconfig/server-tests.json",
  "tsconfig/runtime-tests.json",
  "tsconfig/scripts.json",
  "tsconfig/tests.json",
  "tsconfig/package-tests.json",
  "tsconfig/experiments.json",
] as const;

/** Conservative minimum partition concurrency; scales up safely with host CPUs and RAM. */
export const PARTITION_CONCURRENCY = 2;

/** Maximum concurrent compilers; caps peak aggregate memory well below 16 GiB CI runners. */
export const MAX_CONCURRENCY = 4;

/** Memory budget per concurrent compiler (in bytes) used when scaling concurrency. */
const BYTES_PER_COMPILER = 3.5 * 1024 ** 3;

/** Declaration cache shared between the package check waves and partitions of one run. */
export const TYPECHECK_CACHE_DIR = "node_modules/.cache/brain-typecheck";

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

/** Safe concurrency for the current host, bounded by CPUs, RAM and `MAX_CONCURRENCY`. */
export function typecheckConcurrency(
  cpus = availableParallelism(),
  memoryBytes = totalmem(),
): number {
  const byMemory = Math.floor(memoryBytes / BYTES_PER_COMPILER);
  return Math.min(MAX_CONCURRENCY, Math.max(PARTITION_CONCURRENCY, Math.min(cpus, byMemory)));
}

export interface PackageDagNode {
  name: string;
  config: string;
  deps: string[];
}

/** Reads the composite package check graph from `tsconfig.check.json` and each package's check config. */
export function readPackageCheckDag(root: string): PackageDagNode[] {
  const solution = JSON.parse(readFileSync(join(root, "tsconfig.check.json"), "utf8")) as {
    references?: { path: string }[];
  };
  const configs = new Map<string, string>();
  for (const ref of solution.references ?? []) {
    const full = resolve(root, ref.path);
    configs.set(basename(dirname(full)), ref.path);
  }
  const nodes: PackageDagNode[] = [];
  for (const [name, config] of configs) {
    const full = resolve(root, config);
    const parsed = JSON.parse(readFileSync(full, "utf8")) as {
      references?: { path: string }[];
    };
    const deps = (parsed.references ?? [])
      .map((ref) => basename(dirname(resolve(dirname(full), ref.path))))
      .filter((dep) => configs.has(dep))
      .sort();
    nodes.push({ name, config, deps });
  }
  return nodes.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Partitions a package DAG into sequential waves of concurrent `tsc -b` groups
 * whose unbuilt ancestor subgraphs are pairwise disjoint.
 *
 * Within each wave, every group can run concurrently without two compilers ever
 * building or writing the same package's declarations or `.tsbuildinfo`, while
 * minimizing process startups by letting each multi-package branch compile its
 * exclusive chain in one `tsc -b` invocation and batching single-package sinks.
 */
export function planPackageWaves(
  nodes: readonly PackageDagNode[],
  concurrency = MAX_CONCURRENCY,
): string[][][] {
  const deps = new Map(nodes.map((node) => [node.name, new Set(node.deps)]));
  const byName = new Set(nodes.map((node) => node.name));

  function decompose(subset: Set<string>): { wave: string[][]; owned: Map<string, Set<string>> }[] {
    if (subset.size === 0) return [];
    const rdeps = new Map<string, Set<string>>([...subset].map((n) => [n, new Set()]));
    for (const n of subset) {
      for (const d of deps.get(n)!) if (subset.has(d)) rdeps.get(d)!.add(n);
    }
    const sinks = [...subset].filter((n) => rdeps.get(n)!.size === 0).sort();
    const reach = new Map<string, Set<string>>();
    const getReach = (n: string): Set<string> => {
      const cached = reach.get(n);
      if (cached) return cached;
      const out = new Set<string>();
      if (rdeps.get(n)!.size === 0) out.add(n);
      for (const parent of rdeps.get(n)!) for (const s of getReach(parent)) out.add(s);
      reach.set(n, out);
      return out;
    };
    for (const n of subset) getReach(n);

    const shared = new Set([...subset].filter((n) => reach.get(n)!.size >= 2));
    const before = shared.size > 0 ? decompose(shared) : [];
    const rest = new Set([...subset].filter((n) => !shared.has(n)));
    const bySink = new Map<string, string[]>();
    for (const s of sinks) if (rest.has(s)) bySink.set(s, []);
    for (const n of rest) {
      const uniqueSink = [...reach.get(n)!][0]!;
      bySink.get(uniqueSink)?.push(n);
    }
    const wave: string[][] = [];
    const owned = new Map<string, Set<string>>();
    const singles: string[] = [];
    for (const [s, members] of [...bySink.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    )) {
      if (members.length > 1) {
        wave.push([s]);
        owned.set(s, new Set(members));
      } else {
        singles.push(s);
      }
    }
    if (singles.length > 0) {
      wave.push(singles);
      owned.set(singles.join("+"), new Set(singles));
    }
    return wave.length ? [...before, { wave, owned }] : before;
  }

  const layers = decompose(byName);
  // Promote ready prerequisite packages from a multi-node branch into the
  // immediately preceding wave when that wave has idle worker slots, keeping
  // every wave's unbuilt subgraphs pairwise disjoint.
  const builtBefore = new Set<string>();
  for (let i = 0; i < layers.length - 1; i++) {
    const current = layers[i]!;
    const next = layers[i + 1]!;
    const currentOwned = new Set<string>();
    for (const set of current.owned.values()) for (const n of set) currentOwned.add(n);
    if (current.wave.length < concurrency) {
      for (const [key, members] of next.owned) {
        if (current.wave.length >= concurrency) break;
        if (members.size <= 1) continue;
        // Find a non-sink member whose deps are already built before `current`.
        const readyLeaf = [...members]
          .filter(
            (m) =>
              m !== key &&
              [...deps.get(m)!].every((d) => builtBefore.has(d)) &&
              !currentOwned.has(m),
          )
          .sort()[0];
        if (!readyLeaf) continue;
        current.wave.push([readyLeaf]);
        current.owned.set(readyLeaf, new Set([readyLeaf]));
        currentOwned.add(readyLeaf);
        members.delete(readyLeaf);
      }
    }
    for (const n of currentOwned) builtBefore.add(n);
  }
  return layers.map((layer) => layer.wave);
}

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
  const flags = process.argv.slice(2);
  // The cap comes last, so a caller's larger --max-old-space-size cannot lift it.
  const env = { ...process.env, NODE_OPTIONS: typecheckNodeOptions(process.env.NODE_OPTIONS) };
  let failed = 0;
  /** One compiler; its output is printed whole when it exits, so concurrent partitions never interleave. */
  async function run({ name, args }: { name: string; args: string[] }): Promise<boolean> {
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
      return false;
    }
    return true;
  }

  const concurrency = typecheckConcurrency();
  const [checkJs, packages, ...partitions] = typecheckRuns(flags);
  const partitionFlags = flags.filter((flag) => flag !== "--force" && flag !== "-f");
  const serialOnly = flags.some((flag) => flag === "--clean" || flag === "--dry" || flag === "-d");

  // checkJs checks standalone JS files with --noEmit and shares no cache with packages.
  const checkJsPromise = run(checkJs!);

  let packagesClean = true;
  if (serialOnly) {
    packagesClean = await run(packages!);
  } else {
    // Wipe the declaration cache so every package compiles fresh (same guarantee as --force,
    // without concurrent `tsc -b` groups overwriting upstream `.tsbuildinfo` files).
    rmSync(join(root, TYPECHECK_CACHE_DIR), { recursive: true, force: true });
    const dag = readPackageCheckDag(root);
    const configByName = new Map(dag.map((node) => [node.name, node.config]));
    const waves = planPackageWaves(dag, concurrency);
    for (let i = 0; i < waves.length && packagesClean; i++) {
      const wave = waves[i]!;
      const waveQueue = [...wave];
      const waveResults: boolean[] = [];
      await Promise.all(
        Array.from({ length: Math.min(concurrency, waveQueue.length) }, async () => {
          for (let group = waveQueue.shift(); group; group = waveQueue.shift()) {
            const label =
              group.length === 1 ? `packages (${group[0]})` : `packages (${group.join(", ")})`;
            const ok = await run({
              name: label,
              args: ["-b", ...group.map((name) => configByName.get(name)!), ...partitionFlags],
            });
            waveResults.push(ok);
          }
        }),
      );
      if (waveResults.some((ok) => !ok)) packagesClean = false;
    }
  }
  await checkJsPromise;

  if (packagesClean || serialOnly) {
    const queue = [...partitions];
    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) await run(next);
      }),
    );
  }
  process.exitCode = failed ? 1 : 0;
}
