/**
 * Build-config references follow the manifests (#5257).
 *
 * Every package builds with `tsc -b` against its siblings' emitted `.d.ts`
 * (docs/decisions/tsc-build-references.md), so a workspace dependency missing
 * from `references` builds against whatever `dist/` happens to be on disk, or
 * fails only when the build order changes. A reference the manifest does not
 * declare is an undeclared edge. The manifest is the statement of record:
 * every workspace package in `dependencies`, `optionalDependencies` or
 * `peerDependencies` is a reference, and nothing else is.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { basename, dirname, join, relative, resolve } from "path";
import { listPublishablePackages } from "../scripts/publishable-packages";
import { PARTITIONS } from "../scripts/typecheck";

const ROOT = resolve(import.meta.dir, "..");
const packages = listPublishablePackages(ROOT);
const dirByName = new Map(packages.map((pkg) => [pkg.name, pkg.dir]));

/**
 * Manifest edges that stay unreferenced, because referencing them would close
 * a cycle. `core` and `compute-boat` name each other as optional peers; core
 * reaches compute-boat only through a non-literal specifier (`COMPUTE_PACKAGES`,
 * packages/core/src/lib/registry.ts), so it needs no reference.
 */
const UNREFERENCED: Record<string, string[]> = { core: ["compute-boat"] };

interface BuildConfig {
  compilerOptions?: Record<string, unknown>;
  references?: { path: string }[];
}

function readConfig(path: string): BuildConfig {
  return JSON.parse(readFileSync(path, "utf8"));
}

function referencedDirs(fromDir: string, config: BuildConfig): string[] {
  return (config.references ?? []).map((ref) => {
    const target = resolve(fromDir, ref.path);
    expect(basename(target), `${ref.path} names a package build config`).toBe(
      "tsconfig.build.json",
    );
    return basename(dirname(target));
  });
}

const configs = new Map(
  packages.map((pkg) => {
    const dir = join(ROOT, "packages", pkg.dir);
    return [pkg.dir, referencedDirs(dir, readConfig(join(dir, "tsconfig.build.json")))];
  }),
);

describe("package build configs", () => {
  test.each(packages.map((pkg) => [pkg.dir, pkg] as const))(
    "%s builds as a composite project without the bun condition",
    (dir) => {
      const options =
        readConfig(join(ROOT, "packages", dir, "tsconfig.build.json")).compilerOptions ?? {};
      expect({
        composite: options.composite,
        incremental: options.incremental,
        tsBuildInfoFile: options.tsBuildInfoFile,
        customConditions: options.customConditions,
      }).toEqual({
        composite: true,
        incremental: true,
        tsBuildInfoFile: "tsconfig.build.tsbuildinfo",
        customConditions: [],
      });
    },
  );

  test.each(packages.map((pkg) => [pkg.dir, pkg] as const))(
    "%s references exactly its workspace dependencies",
    (dir, pkg) => {
      const { dependencies, optionalDependencies, peerDependencies } = pkg.manifest;
      const declared = [
        ...new Set(
          Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }).flatMap(
            (name) => dirByName.get(name) ?? [],
          ),
        ),
      ];
      const expected = declared
        .filter((other) => !(UNREFERENCED[dir] ?? []).includes(other))
        .sort();
      expect(
        [...configs.get(dir)!].sort(),
        `packages/${dir}/tsconfig.build.json references vs package.json`,
      ).toEqual(expected);
    },
  );

  test("every unreferenced edge is a declared manifest edge with no literal import", () => {
    for (const [dir, targets] of Object.entries(UNREFERENCED)) {
      const pkg = packages.find((candidate) => candidate.dir === dir);
      expect(pkg, `${dir} is a publishable package`).toBeDefined();
      const manifest = pkg!.manifest;
      for (const target of targets) {
        const name = packages.find((candidate) => candidate.dir === target)?.name;
        expect(name, `${target} is a publishable package`).toBeDefined();
        expect(
          Object.keys({
            ...manifest.dependencies,
            ...manifest.optionalDependencies,
            ...manifest.peerDependencies,
          }),
          `${dir} still declares ${target}`,
        ).toContain(name!);
        const specifier = name!.replace(/[/-]/g, "\\$&");
        const literal = new RegExp(
          `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)["']${specifier}(?:/[^"']*)?["']`,
        );
        const importers = [
          ...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(join(ROOT, "packages", dir)),
        ].filter((file) => literal.test(readFileSync(join(ROOT, "packages", dir, file), "utf8")));
        expect(
          importers,
          `${dir} imports ${target} by a literal specifier, so it needs a reference`,
        ).toEqual([]);
      }
    }
  });

  test("references form a DAG", () => {
    const state = new Map<string, "visiting" | "done">();
    const visit = (dir: string, path: string[]) => {
      if (state.get(dir) === "done") return;
      expect(state.get(dir), `reference cycle: ${[...path, dir].join(" -> ")}`).not.toBe(
        "visiting",
      );
      state.set(dir, "visiting");
      for (const next of configs.get(dir) ?? []) visit(next, [...path, dir]);
      state.set(dir, "done");
    };
    for (const dir of configs.keys()) visit(dir, []);
  });

  test("the root solution config references every package and compiles nothing itself", () => {
    const solution = readConfig(join(ROOT, "tsconfig.build.json")) as BuildConfig & {
      files?: unknown[];
      include?: unknown;
    };
    expect(solution.files).toEqual([]);
    expect(solution.include).toBeUndefined();
    expect(referencedDirs(ROOT, solution).sort(), "tsconfig.build.json references").toEqual(
      packages.map((pkg) => pkg.dir).sort(),
    );
  });
});

// The typecheck (#5257) mirrors the build graph with declaration-only check
// projects that never write dist/, so its references must follow the same edges.
describe("typecheck projects", () => {
  const CACHE = "node_modules/.cache/brain-typecheck";
  test.each(packages.map((pkg) => [pkg.dir] as const))(
    "%s has a check project that mirrors its build references",
    (dir) => {
      const path = join(ROOT, "packages", dir, "tsconfig.check.json");
      const config = readConfig(path) as BuildConfig & { extends?: string };
      expect(config.extends).toBe("./tsconfig.build.json");
      expect(config.compilerOptions).toEqual({
        emitDeclarationOnly: true,
        declarationMap: false,
        sourceMap: false,
        outDir: `../../${CACHE}/${dir}`,
        tsBuildInfoFile: `../../${CACHE}/${dir}.tsbuildinfo`,
        customConditions: ["bun"],
      });
      expect(
        (config.references ?? []).map((ref) => ref.path),
        `packages/${dir}/tsconfig.check.json references`,
      ).toEqual(
        (readConfig(join(ROOT, "packages", dir, "tsconfig.build.json")).references ?? []).map(
          (ref) => ref.path.replace(/tsconfig\.build\.json$/, "tsconfig.check.json"),
        ),
      );
    },
  );

  test.each(["tsconfig.check.json", ...PARTITIONS])(
    "%s references every package's check project",
    (path) => {
      const fullPath = join(ROOT, path);
      const config = readConfig(fullPath);
      expect(
        (config.references ?? [])
          .map((ref) => relative(ROOT, resolve(dirname(fullPath), ref.path)).replaceAll("\\", "/"))
          .sort(),
      ).toEqual(packages.map((pkg) => `packages/${pkg.dir}/tsconfig.check.json`).sort());
    },
  );
});
