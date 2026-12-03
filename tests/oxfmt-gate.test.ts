/**
 * The oxfmt gate formats and checks package source files in the tree every lint
 * gate reads (`listTree`), except its named exclusions (#5233). The pinned
 * binary is invoked directly in tests because the test
 * preload rewrites spawned `bun x` into a package-script lookup.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { batches, FORMATTED, OXFMT_EXCLUSIONS, oxfmtFiles, runOxfmt } from "../scripts/check-oxfmt";
import { git } from "../scripts/lib/git";
import { listTree } from "../scripts/lib/source";

const ROOT = resolve(import.meta.dir, "..");
const OXFMT_BIN = join(ROOT, "node_modules/.bin/oxfmt");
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

test("oxfmtFiles covers every listed JS/TS package source except named exclusions", () => {
  const files = oxfmtFiles(ROOT);
  const inGate = new Set(files);
  const excluded = OXFMT_EXCLUSIONS.map((entry) => new Bun.Glob(entry.pattern));
  const missed = listTree(ROOT).filter(
    (file) =>
      FORMATTED.test(file) &&
      /^packages\/[^/]+\/src\//.test(file) &&
      !excluded.some((glob) => glob.match(file)) &&
      !inGate.has(file),
  );
  expect(
    missed.length,
    `NO_PACKAGE_SOURCE_OUTSIDE_THE_GATE: ${missed.slice(0, 5).join(", ")}`,
  ).toBe(0);
});

test("every named exclusion has a reason", () => {
  for (const entry of OXFMT_EXCLUSIONS) {
    expect(entry.reason.length, entry.pattern).toBeGreaterThan(20);
  }
});

test("oxfmt checks and formats tracked package sources despite a local prettier ignore file", () => {
  const dir = fixtureRepo();
  const source = "packages/core/src/odysseus.ts";
  const cleanSource = "packages/core/src/ithaca.ts";
  const inScope = join(dir, source);
  const excludedFiles = ["dist", "node_modules", "fixtures"].map((directory) => {
    const relative = `packages/core/src/${directory}`;
    mkdirSync(join(dir, relative));
    return `${relative}/odysseus.ts`;
  });
  const messy =
    "export const   voyage=(a:number,b:number)=>{const sum=a+b;return {sum,island:'Ithaca'};}\n";
  writeFileSync(inScope, messy);
  writeFileSync(join(dir, cleanSource), 'export const island = "Ithaca";\n');
  for (const file of excludedFiles) writeFileSync(join(dir, file), messy);
  git(dir, ["add", "--force", "--", source, cleanSource, ...excludedFiles]);
  writeFileSync(join(dir, ".prettierignore"), source + "\n");

  expect(oxfmtFiles(dir), "ONLY_ENROLLED_SOURCES").toEqual([cleanSource, source]);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "UNFORMATTED_IN_SCOPE_FAILS").not.toBe(0);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "WRITE_CONVERGES").toBe(0);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "FORMATTED_IN_SCOPE_PASSES").toBe(0);
  for (const file of excludedFiles) {
    expect(listTree(dir)).toContain(file);
    expect(readFileSync(join(dir, file), "utf8"), `EXCLUDED_FILE_UNTOUCHED ${file}`).toBe(messy);
  }
  expect(readFileSync(inScope, "utf8"), "IN_SCOPE_REFORMATTED").not.toBe(messy);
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
  expect(config.ignorePatterns, "IGNORE_PATTERNS").toEqual(
    OXFMT_EXCLUSIONS.map(({ pattern }) => pattern),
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
