/** Shared execution body of the ordinary builder and fixed CI operation. */
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { buildReceipt } from "./build-receipt";
import {
  forgetFingerprint,
  inputFingerprint,
  isFresh,
  recordFingerprint,
  referenceClosure,
} from "./build-fingerprint";
import { markBinsExecutable } from "./bin-modes";
import { publishedTokensCss } from "../packages/ui-kit/tools/published-css";
import type { PublishablePackage } from "./publishable-packages";

/**
 * Builds the selected packages in dependency order. A package is skipped when its recorded fingerprint still
 * matches its inputs and outputs and nothing it references was rebuilt in this run (scripts/build-fingerprint.ts,
 * docs/decisions/incremental-build.md). `force` rebuilds every selected package from a clean output.
 */
export async function executeBuild(
  root: string,
  packages: PublishablePackage[],
  jobs: 1 | 2,
  subset = true,
  generation?: string,
  force = false,
): Promise<number> {
  const receipt = buildReceipt(root, {
    jobs,
    subset,
    generation,
    packages: packages.map((pkg) => pkg.dir),
  });
  // Invoke local workspace binaries via `bun run` rather than requiring a
  // separate `bunx` symlink on PATH (#84, #5157): `bun run` resolves
  // `node_modules/.bin/*` offline without network installs and stays compatible
  // with `scripts/test-network-guard.ts`'s child preload wrapping.
  const bun = Bun.which("bun") ?? process.execPath;
  class PackageBuildFailure extends Error {
    constructor(
      readonly packageName: string,
      readonly code: number,
      detail: string,
    ) {
      super(`Build failed: packages/${packageName}: ${detail}`);
    }
  }

  // An unreadable config reads as plain: tsc then reports it as before.
  function buildConfig(dir: string): {
    compilerOptions?: { composite?: boolean };
    references?: { path: string }[];
  } {
    try {
      return JSON.parse(
        readFileSync(resolve(root, "packages", dir, "tsconfig.build.json"), "utf8"),
      );
    } catch {
      return {};
    }
  }

  const selectedDirs = new Set(packages.map((pkg) => pkg.dir));
  /** Packages compiled in this run: everything that references one of them compiles too. */
  const rebuilt = new Set<string>();
  const closureOf = (dir: string): string[] => {
    try {
      return referenceClosure(root, dir);
    } catch {
      return [];
    }
  };

  /** Builds one package, or returns false when its fingerprint lets it be reused. */
  async function buildPackageBody({
    dir: packageName,
    manifest,
  }: PublishablePackage): Promise<boolean> {
    const packageDir = resolve(root, "packages", packageName);
    const distDir = resolve(packageDir, "dist");
    const references = closureOf(packageName);
    const inputs = inputFingerprint(root, packageName);
    const fresh = !force && isFresh(root, packageName, inputs);
    if (fresh && !references.some((dir) => rebuilt.has(dir))) {
      console.log(`Reusing packages/${packageName}: its build fingerprint matches.`);
      return false;
    }
    rebuilt.add(packageName);
    // No fingerprint survives a build that has started, so a failed or cancelled one rebuilds next time.
    forgetFingerprint(root, packageName);
    if (!fresh) {
      // Its own inputs or outputs changed, or its record is missing: compile from a clean output. A
      // composite project's build info sits beside its config, outside dist. Left behind, it tells tsc
      // the deleted outputs are current and nothing is emitted (#5255), so it goes with dist.
      rmSync(distDir, { recursive: true, force: true });
      rmSync(resolve(packageDir, "tsconfig.build.tsbuildinfo"), { force: true });
    }
    // Otherwise only a reference was rebuilt: its verified outputs stay, and tsc -b updates them.
    // tsc -b trusts a reference's build info; an unselected reference whose fingerprint does not
    // match loses it, so tsc -b compiles that reference again first.
    for (const dir of references) {
      if (!selectedDirs.has(dir) && !isFresh(root, dir))
        rmSync(resolve(root, "packages", dir, "tsconfig.build.tsbuildinfo"), { force: true });
    }

    console.log(`Building packages/${packageName}...`);
    let subprocess: ReturnType<typeof Bun.spawn>;
    try {
      // A composite config (every package since #5257) builds in build mode,
      // so its referenced projects build first even when publish order puts
      // them later, as it does for core's optional render-puppeteer peer.
      // tests/build-references.test.ts keeps every package composite; `tsc -p`
      // remains only for a plain config, which exits 2 on type errors.
      const mode = buildConfig(packageName).compilerOptions?.composite === true ? "-b" : "-p";
      subprocess = Bun.spawn(
        [bun, "run", "tsc", mode, resolve(packageDir, "tsconfig.build.json")],
        {
          cwd: root,
          stdout: "inherit",
          stderr: "inherit",
        },
      );
    } catch (error) {
      console.error(
        `Build failed: could not spawn \`bun run tsc\` for packages/${packageName}: ${(error as Error).message}`,
      );
      throw new PackageBuildFailure(packageName, 1, "could not spawn compiler");
    }
    receipt.childStart(packageName, "tsc", subprocess.pid);
    const exitCode = await subprocess.exited;
    receipt.childExit(packageName, "tsc", exitCode);
    if (exitCode !== 0)
      throw new PackageBuildFailure(packageName, exitCode, `compiler exited ${exitCode}`);

    if (packageName === "ui-react" || packageName === "ui-kit") {
      // Precompiled stylesheet for consumers without a Tailwind build. The
      // entry pins its scan root to the package src via @source, so the output
      // is identical no matter where the CLI runs from.
      const cssEntry = resolve(packageDir, "src", "styles.css");
      const cssOut = resolve(distDir, "styles.css");
      const css = Bun.spawn([bun, "run", "tailwindcss", "-i", cssEntry, "-o", cssOut, "--minify"], {
        cwd: packageDir,
        stdout: "inherit",
        stderr: "inherit",
      });
      receipt.childStart(packageName, "css", css.pid);
      const cssExit = await css.exited;
      receipt.childExit(packageName, "css", cssExit);
      if (cssExit !== 0)
        throw new PackageBuildFailure(
          packageName,
          cssExit,
          `stylesheet compiler exited ${cssExit}`,
        );

      // The Tailwind-consumer theme entry ships from dist like every other
      // export target, so a dist-only tarball keeps both CSS exports working.
      // It is copied verbatim: consumers' Tailwind builds process it themselves.
      cpSync(resolve(packageDir, "src", "theme.css"), resolve(distDir, "theme.css"), {
        preserveTimestamps: true,
      });
      // The kit's theme.css imports its tokens.css; both ship, and tokens.css is
      // also the entry a consumer with its own Tailwind scale imports directly.
      // The published tokens.css is the token values followed by the component
      // rules that read them, as one plain file (#5266).
      if (packageName === "ui-kit") {
        writeFileSync(
          resolve(distDir, "tokens.css"),
          publishedTokensCss(resolve(packageDir, "src")),
        );
      }
    }

    if (packageName === "core") {
      const hooksSource = resolve(packageDir, "src", "hooks");
      if (!existsSync(hooksSource)) {
        console.error(`Build failed: core hooks source directory is missing: ${hooksSource}`);
        throw new PackageBuildFailure(packageName, 1, "hooks source directory is missing");
      }
      cpSync(hooksSource, resolve(distDir, "hooks"), {
        recursive: true,
        preserveTimestamps: true,
      });
    }

    // tsc writes the bin targets 0644; node_modules/.bin links straight to them.
    try {
      markBinsExecutable(packageDir, manifest);
    } catch (error) {
      console.error(
        `Build failed: packages/${packageName} declares a bin the build did not produce: ${(error as Error).message}`,
      );
      throw new PackageBuildFailure(packageName, 1, "declared bin output is missing");
    }
    // The inputs read before compiling: anything that changed meanwhile mismatches next time.
    recordFingerprint(root, packageName, inputs);
    return true;
  }

  async function buildPackage(pkg: PublishablePackage): Promise<void> {
    receipt.packageStart(pkg.dir);
    try {
      if (await buildPackageBody(pkg)) receipt.packageEnd(pkg.dir, true);
      else receipt.packageReused(pkg.dir);
    } catch (error) {
      receipt.packageEnd(pkg.dir, false);
      throw error;
    }
  }

  // Package directories a package's build config references (#5255).
  const referencedDirs = (pkg: PublishablePackage): string[] =>
    (buildConfig(pkg.dir).references ?? []).map((ref) =>
      basename(dirname(resolve(root, "packages", pkg.dir, ref.path))),
    );

  // --force rebuilds every selected package, so its build info, and that of
  // every project it references, is stale. Clear it before the first compile:
  // a dependent's tsc -b builds a reference that publish order puts later, and
  // must not trust that reference's previous run (#5255).
  if (force)
    for (const dir of new Set(packages.flatMap((pkg) => [pkg.dir, ...referencedDirs(pkg)]))) {
      rmSync(resolve(root, "packages", dir, "tsconfig.build.tsbuildinfo"), { force: true });
      forgetFingerprint(root, dir);
    }

  let code = 0;
  try {
    {
      // Dependency levels for both job counts: a package's skip decision reads the references
      // built before it, so a reference always finishes first, whatever the publish order.
      const pending = new Set(packages.map((pkg) => pkg.name));
      const selected = new Set(pending);
      while (pending.size) {
        // A referenced project counts as a dependency, so no two concurrent
        // builds emit the same referenced project's output.
        const level = packages.filter(
          (pkg) =>
            pending.has(pkg.name) &&
            [
              ...Object.keys({
                ...pkg.manifest.dependencies,
                ...pkg.manifest.optionalDependencies,
              }),
              ...referencedDirs(pkg).flatMap((dir) =>
                packages.filter((other) => other.dir === dir).map((other) => other.name),
              ),
            ].every((name) => name === pkg.name || !selected.has(name) || !pending.has(name)),
        );
        if (!level.length) throw new Error("Cannot schedule cyclic build dependencies");
        for (let index = 0; index < level.length; index += jobs) {
          const batch = level.slice(index, index + jobs);
          // Never exit/reject while a started peer still owns output/compiler work.
          const results = await Promise.allSettled(batch.map(buildPackage));
          const errors = results.filter(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (errors.length) {
            for (const error of errors.slice(1)) console.error(String(error.reason));
            throw errors[0]!.reason;
          }
          for (const pkg of batch) pending.delete(pkg.name);
        }
      }
    }
  } catch (error) {
    console.error(String(error));
    code = error instanceof PackageBuildFailure ? error.code : 1;
  }
  receipt.finish(code);
  return code;
}
