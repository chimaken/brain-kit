/**
 * The oxfmt gate formats and checks every listed JS/TS file inside `OXFMT_SCOPE`
 * from the tree every lint gate reads (`listTree`), except the exclusions it
 * names (#5137). The pinned binary is invoked directly in tests because the test
 * preload rewrites spawned `bun x` into a package-script lookup.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  batches,
  FORMATTED,
  OXFMT_EXCLUSIONS,
  OXFMT_SCOPE,
  oxfmtFiles,
  runOxfmt,
} from "../scripts/check-oxfmt";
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
  mkdirSync(join(dir, "packages/ui-server/src/governance"), { recursive: true });
  mkdirSync(join(dir, "packages/core/src"), { recursive: true });
  return dir;
}

test("oxfmtFiles covers every listed JS/TS file in OXFMT_SCOPE and excludes out-of-scope files", () => {
  const files = oxfmtFiles(ROOT);
  expect(files.length, "STAGE_1_FILE_COUNT").toBeGreaterThan(200);
  expect(files, "GOVERNANCE_IN_SCOPE").toContain("packages/ui-server/src/governance/safety-store.ts");
  expect(files, "BRAIN_IN_SCOPE").toContain("packages/ui-server/src/brain/turn-journal.ts");
  expect(files, "UI_SDK_SERVER_IN_SCOPE").toContain("packages/ui-sdk/src/server/backend.ts");
  expect(files, "HOST_RUNTIME_SERVER_IN_SCOPE").toContain("packages/host-runtime/src/server/egress-proxy.ts");
  expect(files, "CORE_OUT_OF_SCOPE").not.toContain("packages/core/src/index.ts");

  const inGate = new Set(files);
  const excluded = OXFMT_EXCLUSIONS.map((entry) => new Bun.Glob(entry.pattern));
  const missed = listTree(ROOT).filter(
    (file) =>
      FORMATTED.test(file) &&
      OXFMT_SCOPE.some((entry) => file.startsWith(entry.prefix)) &&
      !excluded.some((glob) => glob.match(file)) &&
      !inGate.has(file),
  );
  expect(missed, "NO_SCOPED_FILE_DROPPED").toEqual([]);
});

test("every scope prefix and exclusion carries metadata and still matches a listed file", () => {
  const listed = listTree(ROOT).filter((file) => FORMATTED.test(file));
  for (const entry of OXFMT_SCOPE) {
    expect(entry.prefix.endsWith("/"), `TRAILING_SLASH ${entry.prefix}`).toBe(true);
    expect(entry.stage.length, entry.prefix).toBeGreaterThan(10);
    expect(listed.some((file) => file.startsWith(entry.prefix)), `STALE_SCOPE ${entry.prefix}`).toBe(true);
  }
  for (const entry of OXFMT_EXCLUSIONS) {
    expect(entry.reason.length, entry.pattern).toBeGreaterThan(20);
    const glob = new Bun.Glob(entry.pattern);
    expect(listed.some((file) => glob.match(file)), `STALE_EXCLUSION ${entry.pattern}`).toBe(true);
  }
});

test("oxfmt gate fails on an unformatted in-scope file, ignores out-of-scope files, and converges on write", () => {
  const dir = fixtureRepo();
  const inScope = join(dir, "packages/ui-server/src/governance/odysseus.ts");
  const outScope = join(dir, "packages/core/src/odysseus.ts");
  const messy = "export const   voyage=(a:number,b:number)=>{const sum=a+b;return {sum,island:'Ithaca'};}\n";
  writeFileSync(inScope, messy);
  writeFileSync(outScope, messy);

  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "UNFORMATTED_IN_SCOPE_FAILS").not.toBe(0);
  expect(runOxfmt(dir, "write", { binary: [OXFMT_BIN] }), "WRITE_CONVERGES").toBe(0);
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN] }), "FORMATTED_IN_SCOPE_PASSES").toBe(0);
  // Out-of-scope file remains untouched and never triggers the Stage 1 gate.
  expect(readFileSync(outScope, "utf8"), "OUT_OF_SCOPE_UNTOUCHED").toBe(messy);
  expect(readFileSync(inScope, "utf8"), "IN_SCOPE_REFORMATTED").not.toBe(messy);
});

test("oxfmt gate refuses an empty scope instead of passing silently", () => {
  const dir = fixtureRepo();
  expect(runOxfmt(dir, "check", { binary: [OXFMT_BIN], scope: [] }), "EMPTY_SCOPE_REFUSED").toBe(1);
});

test("batches preserve listing order and stay within the byte limit", () => {
  const files = ["ithaca/a.ts", "ithaca/b.ts", "troy/c.ts", "a-very-long-path-to-the-wine-dark-sea.ts", "d.ts"];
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
  const config = JSON.parse(readFileSync(join(ROOT, ".oxfmtrc.json"), "utf8")) as Record<string, unknown>;
  expect(config.printWidth, "PRINT_WIDTH").toBe(100);
  expect(config.tabWidth, "TAB_WIDTH").toBe(2);
  expect(config.semi, "SEMI").toBe(true);
  expect(config.singleQuote, "SINGLE_QUOTE").toBe(false);
  expect(config.trailingComma, "TRAILING_COMMA").toBe("all");
  expect(config.sortPackageJson, "SORT_PACKAGE_JSON_OFF").toBe(false);
  expect(config.ignorePatterns, "IGNORE_PATTERNS").toEqual(["**/dist/**", "**/node_modules/**", "**/fixtures/**"]);

  expect(readFileSync(join(ROOT, "scripts/lint.ts"), "utf8"), "LINT_REGISTERED").toContain('"check-oxfmt.ts"');

  const blame = git(ROOT, ["blame", "--ignore-revs-file", ".git-blame-ignore-revs", "-L", "1,1", "package.json"]);
  expect(blame.length, "BLAME_IGNORE_REVS_READABLE").toBeGreaterThan(0);
});
