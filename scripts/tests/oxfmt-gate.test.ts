/**
 * The Stage 2 gate checks listed workspace sources except its named exclusions
 * (#5233). Invoke the pinned binary directly because the test preload rewrites
 * spawned `bun x` into a package-script lookup.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { batches, OXFMT_EXCLUSIONS, oxfmtFiles, runOxfmt } from "../check-oxfmt";
import { git } from "../lib/git";
import { listTree } from "../lib/source";

const ROOT = resolve(import.meta.dir, "../..");
const OXFMT_BIN = join(ROOT, "node_modules/.bin/oxfmt");
const EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-oxfmt-gate-"));
  dirs.push(dir);
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  git(dir, ["init", "-q"], { env });
  writeFileSync(join(dir, ".oxfmtrc.json"), readFileSync(join(ROOT, ".oxfmtrc.json"), "utf8"));
  mkdirSync(join(dir, "packages/core/src"), { recursive: true });
  return dir;
}

test("oxfmtFiles enrolls every listed JS/TS workspace source except named exclusions", () => {
  const excluded = OXFMT_EXCLUSIONS.map((entry) => new Bun.Glob(entry.pattern));
  const expected = listTree(ROOT).filter(
    (file) =>
      /^packages\/[^/]+\/src\//.test(file) &&
      EXTENSIONS.includes(extname(file)) &&
      !excluded.some((glob) => glob.match(file)),
  );
  expect(oxfmtFiles(ROOT), "ALL_LISTED_WORKSPACE_SOURCES_ENROLLED").toEqual(expected);
});

test("each named exclusion explains why the gate leaves it alone", () => {
  for (const entry of OXFMT_EXCLUSIONS) {
    expect(entry.reason.length, entry.pattern).toBeGreaterThan(20);
  }
});

test("oxfmt checks and formats listed JS/TS sources even when a local formatter ignore file matches", () => {
  const dir = fixtureRepo();
  const sources = EXTENSIONS.map((extension) => `packages/core/src/odysseus${extension}`);
  const clean = "packages/core/src/ithaca.ts";
  const excludedFiles = ["dist", "fixtures", "node_modules"].map((directory) => {
    const subdir = `packages/core/src/${directory}`;
    mkdirSync(join(dir, subdir));
    return `${subdir}/odysseus.ts`;
  });
  const outside = ["odysseus.ts", ...excludedFiles];
  const markdown = "packages/core/src/odysseus.md";
  const markdownContent = "# Ithaca   \n";
  const input = "const   voyage=(a,b)=>{const sum=a+b;return {sum,island:'Ithaca'};}\n";
  for (const file of [...sources, ...outside]) writeFileSync(join(dir, file), input);
  writeFileSync(join(dir, clean), 'export const island = "Ithaca";\n');
  writeFileSync(join(dir, markdown), markdownContent);
  git(dir, ["add", "--force", "--", ...sources, ...outside, clean, markdown]);
  writeFileSync(join(dir, ".prettierignore"), "packages/core/src/odysseus.*\n");

  expect(oxfmtFiles(dir), "ONLY_ENROLLED_JS_TS_SOURCES").toEqual([clean, ...sources].sort());
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "UNFORMATTED_IN_SCOPE_FAILS").toBe(1);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "WRITE_CONVERGES").toBe(0);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "FORMATTED_IN_SCOPE_PASSES").toBe(0);
  for (const file of sources) {
    expect(readFileSync(join(dir, file), "utf8"), `SOURCE_REFORMATTED ${file}`).not.toBe(input);
  }
  for (const file of outside) {
    expect(listTree(dir)).toContain(file);
    expect(readFileSync(join(dir, file), "utf8"), `OUTSIDE_FILE_UNTOUCHED ${file}`).toBe(input);
  }
  expect(readFileSync(join(dir, markdown), "utf8"), "MARKDOWN_UNTOUCHED").toBe(markdownContent);
});

test("oxfmt gate refuses an empty scope instead of passing silently", () => {
  const dir = fixtureRepo();
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN], scope: [] }), "EMPTY_SCOPE_REFUSED").toBe(1);
});

test("batches preserve listing order and stay within the byte limit", () => {
  const files = [
    "ithaca/a.ts",
    "ithaca/b.ts",
    "troy/c.ts",
    "a-very-long-path-to-the-wine-dark-sea.ts",
    "d.ts",
  ];
  const split = batches(files, 24);
  expect(split.flat(), "ORDER_KEPT").toEqual(files);
  expect(split, "BATCHES").toEqual([
    ["ithaca/a.ts", "ithaca/b.ts"],
    ["troy/c.ts"],
    ["a-very-long-path-to-the-wine-dark-sea.ts"],
    ["d.ts"],
  ]);
  expect(batches([]), "NO_FILES_NO_BATCH").toEqual([]);
});

test("config, lint registration, and .git-blame-ignore-revs stay wired", () => {
  const config = JSON.parse(readFileSync(join(ROOT, ".oxfmtrc.json"), "utf8")) as Record<
    string,
    unknown
  >;
  expect(config.printWidth, "PRINT_WIDTH").toBe(100);
  expect(config.tabWidth, "TAB_WIDTH").toBe(2);
  expect(config.semi, "SEMI").toBe(true);
  expect(config.singleQuote, "SINGLE_QUOTE").toBe(false);
  expect(config.trailingComma, "TRAILING_COMMA").toBe("all");
  expect(config.sortPackageJson, "SORT_PACKAGE_JSON_OFF").toBe(false);
  expect(config.ignorePatterns, "IGNORE_PATTERNS").toEqual([
    "**/dist/**",
    "**/node_modules/**",
    "**/fixtures/**",
  ]);
  expect(OXFMT_EXCLUSIONS.map(({ pattern }) => pattern).sort(), "GATE_IGNORE_PATTERNS").toEqual(
    (config.ignorePatterns as string[]).toSorted(),
  );

  expect(readFileSync(join(ROOT, "scripts/lint.ts"), "utf8"), "LINT_REGISTERED").toContain(
    '"check-oxfmt.ts"',
  );

  const blame = git(ROOT, [
    "blame",
    "--ignore-revs-file",
    ".git-blame-ignore-revs",
    "-L",
    "1,1",
    "package.json",
  ]);
  expect(blame.length, "BLAME_IGNORE_REVS_READABLE").toBeGreaterThan(0);
});
