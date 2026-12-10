import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  MAX_CONCURRENCY,
  PARTITION_CONCURRENCY,
  PARTITIONS,
  planPackageWaves,
  readPackageCheckDag,
  typecheckConcurrency,
} from "../typecheck";

const ROOT = resolve(import.meta.dir, "../..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** A partition's own compiler options, from its config (#5257). */
const partitionOptions = (config: string) =>
  (
    JSON.parse(readFileSync(join(ROOT, config), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    }
  ).compilerOptions;

test("no partition keeps incremental state that would trust an unchanged include root (#5257)", () => {
  for (const config of PARTITIONS) {
    expect(Object.keys(partitionOptions(config)), config).toEqual(["tsBuildInfoFile"]);
  }
});

test("a partition run twice still reports an error in an imported file outside its includes (#5257)", () => {
  // The shape of a real partition: it extends the root options with nothing but a build-info path,
  // references a composite declaration-only project, and imports a file outside its include patterns.
  const root = mkdtempSync(join(tmpdir(), "odysseus-typecheck-partition-"));
  roots.push(root);
  const base = {
    compilerOptions: {
      target: "ESNext",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
  };
  write(root, "tsconfig.json", JSON.stringify(base));
  write(
    root,
    "packages/raft/tsconfig.check.json",
    JSON.stringify({
      compilerOptions: {
        ...base.compilerOptions,
        noEmit: false,
        composite: true,
        emitDeclarationOnly: true,
        rootDir: "src",
        outDir: "../../.cache/raft",
        tsBuildInfoFile: "../../.cache/raft.tsbuildinfo",
      },
      include: ["src"],
    }),
  );
  write(root, "packages/raft/src/index.ts", "export const oars = 12;\n");
  write(
    root,
    "tsconfig.check.tests.json",
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: {
        ...partitionOptions("tsconfig/tests.json"),
        tsBuildInfoFile: ".cache/tests.tsbuildinfo",
      },
      include: ["tests/**/*.ts"],
      references: [{ path: "packages/raft/tsconfig.check.json" }],
    }),
  );
  write(root, "scripts/voyage.ts", "export const ALLOWED = ['Ithaca'];\n");
  write(
    root,
    "tests/voyage.test.ts",
    "import { ALLOWED } from '../scripts/voyage';\nimport { oars } from '../packages/raft/src/index';\nexport const crew = [ALLOWED, oars];\n",
  );
  const tsc = () =>
    Bun.spawnSync(
      [
        process.execPath,
        join(ROOT, "node_modules/typescript/bin/tsc"),
        "-b",
        "tsconfig.check.tests.json",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
  const clean = tsc();
  expect(clean.exitCode, new TextDecoder().decode(clean.stdout)).toBe(0);
  write(root, "scripts/voyage.ts", "const ALLOWED = ['Ithaca'];\nexport { ALLOWED as Allowed };\n");
  const broken = tsc();
  expect(new TextDecoder().decode(broken.stdout), "IMPORTED_FILE_CHANGE_RECHECKED").toContain(
    "has no exported member named 'ALLOWED'",
  );
  expect(broken.exitCode).not.toBe(0);
});

test("package check waves cover every package with pairwise disjoint unbuilt subgraphs per wave", () => {
  const dag = readPackageCheckDag(ROOT);
  const byName = new Map(dag.map((node) => [node.name, node]));
  const waves = planPackageWaves(dag, MAX_CONCURRENCY);
  expect(waves.length, "AT_LEAST_ONE_WAVE").toBeGreaterThan(0);

  const built = new Set<string>();
  const unbuiltAncestors = (roots: readonly string[]): Set<string> => {
    const owned = new Set<string>();
    const stack = [...roots];
    while (stack.length) {
      const name = stack.pop()!;
      if (built.has(name) || owned.has(name)) continue;
      owned.add(name);
      for (const dep of byName.get(name)!.deps) stack.push(dep);
    }
    return owned;
  };

  for (const wave of waves) {
    const waveSeen = new Set<string>();
    for (const group of wave) {
      const owned = unbuiltAncestors(group);
      expect(owned.size, `NON_EMPTY_GROUP ${group.join(",")}`).toBeGreaterThan(0);
      for (const pkg of owned) {
        expect(waveSeen.has(pkg), `DISJOINT_IN_WAVE ${pkg}`).toBe(false);
        waveSeen.add(pkg);
      }
    }
    for (const pkg of waveSeen) built.add(pkg);
  }
  expect([...built].sort(), "ALL_PACKAGES_COVERED").toEqual(dag.map((node) => node.name).sort());
});

test("typecheckConcurrency scales safely with CPU and RAM bounds", () => {
  const GiB = 1024 ** 3;
  expect(typecheckConcurrency(2, 8 * GiB), "SMALL_HOST_FLOOR").toBe(PARTITION_CONCURRENCY);
  expect(typecheckConcurrency(16, 8 * GiB), "RAM_BOUNDED").toBe(2);
  expect(typecheckConcurrency(2, 32 * GiB), "CPU_BOUNDED").toBe(2);
  expect(typecheckConcurrency(4, 16 * GiB), "CI_RUNNER_4CPU_16GIB").toBe(4);
  expect(typecheckConcurrency(16, 32 * GiB), "CAPPED_AT_MAX").toBe(MAX_CONCURRENCY);
});
