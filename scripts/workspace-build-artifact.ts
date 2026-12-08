/**
 * One workspace build per CI run (#5257).
 *
 * The `build` job of `.github/workflows/ci.yml` compiles every publishable
 * package once and packs the result; `pack`, `browser`, `layout`,
 * `endurance` and `browser_determinism` unpack it instead of compiling again.
 * The archive is a tar file, so file modes (the executable bins) and
 * timestamps survive, and it carries each package's `dist/` together with its
 * `tsconfig.build.tsbuildinfo` and build fingerprint: both travel wherever `dist/` goes
 * (docs/decisions/tsc-build-references.md, rollout item 3).
 *
 * `unpack` refuses an archive built from another commit, a package set that
 * differs from this checkout's manifests, a checkout that already has build
 * output, and a package whose `dist/`, build info or bins are missing after
 * extraction. A refusal fails the job; it never falls back to an unchecked
 * tree.
 *
 *   bun scripts/workspace-build-artifact.ts pack <file.tar>
 *   bun scripts/workspace-build-artifact.ts unpack <file.tar>
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { binModeProblems } from "./bin-modes";
import { FINGERPRINT_FILE } from "./build-fingerprint";
import { git } from "./lib/git";
import { listPublishablePackages } from "./publishable-packages";

export const MANIFEST = "tmp/workspace-build.json";
const SCHEMA_VERSION = 1;

interface WorkspaceBuildManifest {
  schemaVersion: number;
  commit: string;
  tree: string;
  packages: string[];
}

// The build fingerprint (#5257) travels with the outputs it describes.
const outputs = (dir: string) => [
  `packages/${dir}/dist`,
  `packages/${dir}/tsconfig.build.tsbuildinfo`,
  `packages/${dir}/${FINGERPRINT_FILE}`,
];

function checkout(root: string): { commit: string; tree: string } {
  const [commit, tree] = git(root, ["show", "-s", "--format=%H %T", "HEAD"], {
    trim: true,
    error: () => "Cannot read the checkout",
  }).split(" ");
  return { commit: commit!, tree: tree! };
}

/** Problems with the build output on disk: a package without `dist/` or build info, or a bin that is not executable. */
export function outputProblems(root: string, packages: readonly string[]): string[] {
  const problems: string[] = [];
  for (const dir of packages)
    for (const path of outputs(dir))
      if (!existsSync(join(root, path))) problems.push(`${path} is missing`);
  return problems.length ? problems : binModeProblems(root);
}

/** Problems with an unpacked manifest for this checkout, empty when it was built from this commit's tree and package set. */
export function manifestProblems(
  manifest: Partial<WorkspaceBuildManifest>,
  expected: WorkspaceBuildManifest,
): string[] {
  const problems: string[] = [];
  if (manifest.schemaVersion !== SCHEMA_VERSION)
    problems.push(`unknown manifest schema ${String(manifest.schemaVersion)}`);
  if (manifest.commit !== expected.commit || manifest.tree !== expected.tree) {
    problems.push(
      `built from ${String(manifest.commit)} (tree ${String(manifest.tree)}), not this checkout ${expected.commit} (tree ${expected.tree})`,
    );
  }
  if (JSON.stringify(manifest.packages) !== JSON.stringify(expected.packages)) {
    problems.push(
      `packages ${JSON.stringify(manifest.packages)} differ from this checkout's ${JSON.stringify(expected.packages)}`,
    );
  }
  return problems;
}

async function tar(root: string, args: string[]): Promise<void> {
  const child = Bun.spawn(["tar", ...args], { cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`tar ${args[0]} exited ${code}`);
}

export async function pack(root: string, file: string): Promise<void> {
  const packages = listPublishablePackages(root).map((pkg) => pkg.dir);
  const problems = outputProblems(root, packages);
  if (problems.length) throw new Error(`Cannot pack the workspace build:\n${problems.join("\n")}`);
  mkdirSync(join(root, dirname(MANIFEST)), { recursive: true });
  writeFileSync(
    join(root, MANIFEST),
    JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        ...checkout(root),
        packages,
      } satisfies WorkspaceBuildManifest,
      null,
      2,
    ) + "\n",
  );
  await tar(root, ["-cf", resolve(file), MANIFEST, ...packages.flatMap(outputs)]);
  console.log(
    `Packed ${packages.length} packages' dist/ and build info into ${file} (${statSync(file).size} bytes)`,
  );
}

export async function unpack(root: string, file: string): Promise<void> {
  const packages = listPublishablePackages(root).map((pkg) => pkg.dir);
  const present = packages.flatMap(outputs).filter((path) => existsSync(join(root, path)));
  if (present.length)
    throw new Error(`Refusing to unpack over existing build output: ${present.join(", ")}`);
  // -p keeps the archived modes whatever the umask, so the bins stay executable.
  await tar(root, ["-xpf", resolve(file)]);
  const manifest = JSON.parse(
    readFileSync(join(root, MANIFEST), "utf8"),
  ) as Partial<WorkspaceBuildManifest>;
  const problems = [
    ...manifestProblems(manifest, { schemaVersion: SCHEMA_VERSION, ...checkout(root), packages }),
    ...outputProblems(root, packages),
  ];
  if (problems.length)
    throw new Error(
      `The shared workspace build does not match this checkout:\n${problems.join("\n")}`,
    );
  console.log(`Unpacked the workspace build of ${manifest.commit} for ${packages.length} packages`);
}

if (import.meta.main) {
  const [command, file] = process.argv.slice(2);
  const root = resolve(import.meta.dir, "..");
  try {
    if (!file || process.argv.length !== 4 || (command !== "pack" && command !== "unpack")) {
      throw new Error("Usage: bun scripts/workspace-build-artifact.ts pack|unpack <file.tar>");
    }
    await (command === "pack" ? pack(root, file) : unpack(root, file));
  } catch (error) {
    console.error(`workspace-build-artifact: ${(error as Error).message}`);
    process.exit(1);
  }
}
