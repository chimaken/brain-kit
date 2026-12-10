import { resolve } from "path";
import { executeBuild } from "./build-execution";
import { selectBuildPackages } from "./publishable-packages.ts";
import { advanceOutputGeneration, ensureWorkspaceLease } from "./workspace-lease.mjs";

// Every package's tsconfig.build.json is a composite project (#5255, #5257):
// it clears the root tsconfig's customConditions ["bun"] and reads its
// siblings' emitted .d.ts through project references that mirror its
// manifest (tests/build-references.test.ts). Each package builds with
// `tsc -b`, which builds a referenced project first when it is out of date,
// so a project the publish order puts later is still compiled once, before
// its dependent. The root tsconfig.build.json is the solution config that
// references every package, for `tsc -b` over the whole graph. What consumers
// get from dist is checked separately, after this script, by
// scripts/checks/check-dist-types.ts. The packages come from their manifests, in the
// same dependency-first order the release publishes them
// (scripts/publishable-packages.ts).
//
//   bun scripts/build.ts [--for <dir>[,<dir>…]] [--jobs=1|2] [--force] [--dry-run [root]]
//
// --for includes each named package and its forward workspace dependencies.
// --dry-run prints that order without building or removing anything.
// --jobs=2 opts a single CI workspace into bounded dependency-level builds.
// The default stays serial, including two concurrent private unit workspaces.
//
// A package whose recorded build fingerprint still matches its inputs and
// outputs, and none of whose references was rebuilt, is reused
// (scripts/build-fingerprint.ts, docs/decisions/incremental-build.md).
// --force rebuilds every selected package from a clean output.
const args = process.argv.slice(2);
let dryRun = false,
  force = false,
  dryRoot: string | undefined,
  directories: string[] | undefined;
let jobs = 1,
  jobsSeen = false;
let packages: ReturnType<typeof selectBuildPackages>;
let root: string;
try {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--dry-run" && !dryRun) dryRun = true;
    else if (arg === "--force" && !force) force = true;
    else if (/^--jobs=[12]$/.test(arg) && !jobsSeen) {
      jobs = Number(arg.slice(7));
      jobsSeen = true;
    } else if (arg === "--for" && directories === undefined) {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new Error("--for requires comma-separated package directories");
      directories = value.split(",");
    } else if (!arg.startsWith("--") && dryRoot === undefined) dryRoot = arg;
    else throw new Error(`Unexpected build argument: ${arg}`);
  }
  if (dryRoot !== undefined && !dryRun)
    throw new Error("A root argument is accepted only with --dry-run");
  root = resolve(dryRoot ?? resolve(import.meta.dir, ".."));
  packages = selectBuildPackages(root, directories);
} catch (error) {
  console.error(`Build failed: ${(error as Error).message}`);
  process.exit(1);
}
if (dryRun) {
  for (const { dir } of packages) console.log(`Would build packages/${dir}`);
  process.exit(0);
}

const coordinated = await ensureWorkspaceLease(root, "write");
if (coordinated !== undefined) process.exit(coordinated);
// Revoke any live invocation's build before the first output mutation, so a
// failed or cancelled build here cannot leave an outer receipt describing dist.
const generation = advanceOutputGeneration(root);
process.exitCode = await executeBuild(
  root,
  packages,
  jobs as 1 | 2,
  directories !== undefined,
  generation,
  force,
);
