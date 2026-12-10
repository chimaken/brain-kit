/**
 * The shared-test-helper gate (scripts/checks/check-test-helpers.ts, #4835): a test
 * file uses the shared owner of a test need instead of a local copy, and the
 * baseline of remaining copies only shrinks.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import {
  BASELINE,
  baselineProblems,
  readBaseline,
  scanSource,
  scanTree,
  type BaselineEntry,
} from "../checks/check-test-helpers";

const ROOT = resolve(import.meta.dir, "../..");
const GATE = resolve(import.meta.dir, "../checks/check-test-helpers.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>, baseline: BaselineEntry[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "test-helpers-gate-"));
  roots.push(root);
  for (const [file, text] of Object.entries({ ...files, [BASELINE]: JSON.stringify(baseline) })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const runGate = (root: string) => {
  const child = Bun.spawnSync({
    cmd: [process.execPath, GATE, root],
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: child.exitCode, stderr: child.stderr.toString() };
};

const SLEEPING_WAIT = [
  "const ships: string[] = [];",
  "async function waitFor(cond: () => boolean): Promise<void> {",
  "  for (let i = 0; i < 200; i++) {",
  "    if (cond()) return;",
  "    await new Promise((r) => setTimeout(r, 5));",
  "  }",
  '  throw new Error("waitFor timed out");',
  "}",
  "",
].join("\n");
const names = (text: string, file = "packages/ui-server/tests/a.test.ts") =>
  scanSource(file, text).map((site) => site.name);

describe("the polling-helper rule", () => {
  test("a new local sleeping waitFor fails with the file and the helper name", () => {
    const root = tree({ "packages/ui-server/tests/ws-ithaca.test.ts": SLEEPING_WAIT });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "polling-helper",
        file: "packages/ui-server/tests/ws-ithaca.test.ts",
        line: 2,
        name: "waitFor",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("packages/ui-server/tests/ws-ithaca.test.ts:2: waitFor");
  });

  test("every refused shape: declarations, function-valued consts and one-liners, under each name", () => {
    expect(names(SLEEPING_WAIT)).toEqual(["waitFor"]);
    expect(
      names(
        "export async function until(cond: () => boolean, timeoutMs = 2000) {\n  while (!cond()) await Bun.sleep(5);\n}\n",
      ),
    ).toEqual(["until"]);
    expect(
      names(
        "function poll(check: () => boolean) { for (;;) { if (check()) return; Bun.sleepSync(1); sleep(1); } }\n",
      ),
    ).toEqual(["poll"]);
    expect(
      names(
        "  const waitUntil = async (check: () => boolean) => { while (!check()) await Bun.sleep(5); };\n",
      ),
    ).toEqual(["waitUntil"]);
    expect(
      names(
        "const eventually = (check: () => boolean) => new Promise<void>(r => setImmediate(r));\n",
      ),
    ).toEqual(["eventually"]);
    expect(
      names(
        "const until = async function (check: () => boolean) { while (!check()) await Bun.sleep(5); };\n",
      ),
    ).toEqual(["until"]);
  });

  test("a deadline value, a helper that never sleeps, a method and a comment are not helpers", () => {
    for (const text of [
      "const until = Date.now() + 45_000;\n",
      "const until = performance.now() + 500;\nawait new Promise(r => setTimeout(r, 1));\n",
      "async function until(page: Page, predicate: string) {\n  await page.waitForFunction(predicate);\n}\nawait new Promise(r => setTimeout(r, 1));\n",
      "const harness = { until: async (check: () => boolean) => { while (!check()) await Bun.sleep(5); } };\n",
      "// async function waitFor(cond) { await Bun.sleep(5); }\n",
      'const note = "function until() { setTimeout(); }";\n',
    ])
      expect({ text, sites: names(text) }).toEqual({ text, sites: [] });
  });

  // A deadline loop under any name, or none (#5045): it sleeps and compares a clock with a bound.
  const sites = (text: string, file = "packages/ui-server/tests/a.test.ts") =>
    scanSource(file, text).map(({ line, name }) => ({ line, name }));

  test("a sleeping helper under another name fails with its file and line", () => {
    const wait = [
      "const ships: string[] = [];",
      "const wait = async (check: () => boolean) => {",
      "  const end = Date.now() + 5000;",
      "  while (!check()) {",
      '    if (Date.now() > end) throw new Error("no ship");',
      "    await Bun.sleep(5);",
      "  }",
      "};",
      "",
    ].join("\n");
    expect(sites(wait)).toEqual([{ line: 4, name: "wait" }]);
    expect(
      sites(
        "async function untilAsync(check: () => boolean) {\n  const start = performance.now();\n  while (!check() && performance.now() - start < 2000) await new Promise(r => setTimeout(r, 5));\n}\n",
      ),
    ).toEqual([{ line: 3, name: "untilAsync" }]);
    const root = tree({ "packages/ui-server/tests/harbor.test.ts": wait });
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("packages/ui-server/tests/harbor.test.ts:4: wait");
  });

  test("an inline deadline loop fails with its file and line, and the deadline value is not a helper", () => {
    const inline =
      'test("the ship docks", async () => {\n  const until = Date.now() + 45_000;\n  while (!docked) { if (Date.now() > until) throw new Error(); await Bun.sleep(10); }\n});\n';
    expect(sites(inline)).toEqual([{ line: 3, name: "deadline loop" }]);
    const root = tree({ "packages/ui-sdk/tests/harbor.test.ts": inline });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/harbor.test.ts",
        line: 3,
        name: "deadline loop",
      },
    ]);
  });

  test("a bound through watchdogMs, a marked attempt loop, a non-polling sleep loop and a clock with no sleep pass", () => {
    for (const text of [
      "const deadline = Date.now() + watchdogMs(5000);\nwhile (!docked) { if (Date.now() > deadline) throw new Error(); await Bun.sleep(5); }\n",
      "const start = Date.now();\nwhile (!docked && Date.now() - start < watchdogMs(5000)) await Bun.sleep(5);\n",
      "for (let i = 0; i < watchdogMs(200) && !docked; i++) await Bun.sleep(5);\n",
      "// attempt-loop: tests fixed 3-retry backoff\nfor (let i = 0; i < 3 && !docked; i++) await Bun.sleep(5);\n",
      "for (let i = 0; i < 5; i++) { tick(); await Bun.sleep(5); }\n",
      "const end = Date.now() + 100;\nwhile (Date.now() < end) spin();\nawait Bun.sleep(5);\n",
    ])
      expect({ text, sites: sites(text) }).toEqual({ text, sites: [] });
  });

  test("an unscaled attempt-count polling loop fails with its file and line (#5168)", () => {
    const inline =
      'test("the ship docks", async () => {\n  for (let i = 0; i < 200 && !docked; i++) await Bun.sleep(5);\n});\n';
    expect(sites(inline), "INLINE_ATTEMPT_LOOP_FLAGGED").toEqual([
      { line: 2, name: "attempt loop" },
    ]);
    const earlyBreak =
      'test("the ship docks", async () => {\n  for (let i = 0; i < 100; i++) { if (docked) break; await Bun.sleep(5); }\n});\n';
    expect(sites(earlyBreak), "EARLY_BREAK_ATTEMPT_LOOP_FLAGGED").toEqual([
      { line: 2, name: "attempt loop" },
    ]);
    const root = tree({ "packages/ui-sdk/tests/harbor.test.ts": inline });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/harbor.test.ts",
        line: 2,
        name: "attempt loop",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("packages/ui-sdk/tests/harbor.test.ts:2: attempt loop");
  });

  // The exemption reads the declaration a name resolves to, not any same-named one in the file (#5054).
  test("an unscaled deadline next to a scaled one of the same name fails with its file and line", () => {
    const pair = [
      'test("the fleet sails", async () => {',
      "  const deadline = Date.now() + watchdogMs(5000);",
      "  while (!sailed) { if (Date.now() > deadline) throw new Error(); await Bun.sleep(5); }",
      "});",
      'test("the fleet docks", async () => {',
      "  const deadline = Date.now() + 5000;",
      "  while (!docked) { if (Date.now() > deadline) throw new Error(); await Bun.sleep(5); }",
      "});",
      "",
    ].join("\n");
    const root = tree({ "packages/ui-sdk/tests/fleet.test.ts": pair });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/fleet.test.ts",
        line: 7,
        name: "deadline loop",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("packages/ui-sdk/tests/fleet.test.ts:7: deadline loop");
  });

  test("an inner unscaled deadline that shadows an outer scaled one fails", () => {
    const shadow = [
      "const deadline = Date.now() + watchdogMs(5000);",
      'test("the ship docks", async () => {',
      "  const deadline = Date.now() + 5000;",
      "  while (!docked) { if (Date.now() > deadline) throw new Error(); await Bun.sleep(5); }",
      "});",
      "",
    ].join("\n");
    expect(sites(shadow)).toEqual([{ line: 4, name: "deadline loop" }]);
    expect(
      sites(
        "async function wait(deadline: number) {\n  while (!docked) { if (Date.now() > deadline) throw new Error(); await Bun.sleep(5); }\n}\nconst deadline = Date.now() + watchdogMs(5000);\n",
      ),
    ).toEqual([{ line: 2, name: "wait" }]);
    expect(sites(shadow.replace("Date.now() + 5000", "Date.now() + watchdogMs(5000)"))).toEqual([]);
  });

  // A clock held in a local, a derived elapsed value, and a check in an inner loop that does not sleep (#5056).
  const LOCAL_READING =
    'test("the ship docks", async () => {\n  const end = Date.now() + 5000;\n  while (!docked) {\n    const now = Date.now();\n    if (now > end) throw new Error();\n    await Bun.sleep(5);\n  }\n});\n';
  const ELAPSED =
    'test("the ship docks", async () => {\n  const start = Date.now();\n  while (!docked) {\n    const elapsed = Date.now() - start;\n    if (elapsed > 5000) throw new Error();\n    await Bun.sleep(5);\n  }\n});\n';
  const INNER_LOOP =
    'test("the fleet docks", async () => {\n  const end = Date.now() + 5000;\n  while (!docked) {\n    for (const ship of fleet) {\n      if (Date.now() > end) throw new Error(ship);\n    }\n    await Bun.sleep(5);\n  }\n});\n';

  test("a clock held in a local, an elapsed value and a check in an inner loop fail with their file and line", () => {
    const root = tree({
      "packages/ui-sdk/tests/local.test.ts": LOCAL_READING,
      "packages/ui-sdk/tests/elapsed.test.ts": ELAPSED,
      "packages/ui-sdk/tests/inner.test.ts": INNER_LOOP,
    });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/elapsed.test.ts",
        line: 3,
        name: "deadline loop",
      },
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/inner.test.ts",
        line: 3,
        name: "deadline loop",
      },
      {
        rule: "polling-helper",
        file: "packages/ui-sdk/tests/local.test.ts",
        line: 3,
        name: "deadline loop",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    for (const file of ["local", "elapsed", "inner"])
      expect(gate.stderr).toContain(`packages/ui-sdk/tests/${file}.test.ts:3: deadline loop`);
  });

  test("the same shapes with a watchdogMs bound pass, and a sleeping inner loop is the one site", () => {
    for (const text of [
      LOCAL_READING.replace("Date.now() + 5000", "Date.now() + watchdogMs(5000)"),
      ELAPSED.replace("elapsed > 5000", "elapsed > watchdogMs(5000)"),
      INNER_LOOP.replace("Date.now() + 5000", "Date.now() + watchdogMs(5000)"),
      "const deadline = Date.now() + watchdogMs(5000);\nwhile (!docked) {\n  const remaining = deadline - Date.now();\n  if (remaining <= 0) throw new Error();\n  await Bun.sleep(5);\n}\n",
    ])
      expect({ text, sites: sites(text) }).toEqual({ text, sites: [] });
    expect(
      sites(
        INNER_LOOP.replace(
          "throw new Error(ship);",
          "throw new Error(ship);\n      await Bun.sleep(1);",
        ),
      ),
    ).toEqual([{ line: 4, name: "deadline loop" }]);
  });

  test("a named helper whose loop is a deadline loop is one site, at the helper", () => {
    expect(
      sites(
        "async function waitFor(check: () => boolean) {\n  const end = Date.now() + 2000;\n  while (Date.now() < end) { if (check()) return; await Bun.sleep(5); }\n}\n",
      ),
    ).toEqual([{ line: 1, name: "waitFor" }]);
  });

  test("the shared owners are not refused", () => {
    expect(scanSource("tests/helpers/until.ts", SLEEPING_WAIT)).toEqual([]);
    expect(scanSource("tests/helpers/planning-control.ts", SLEEPING_WAIT)).toEqual([]);
    expect(scanSource("tests/helpers/other.ts", SLEEPING_WAIT)).toHaveLength(1);
  });

  test("only test trees are scanned", () => {
    const root = tree({
      "packages/core/src/a.ts": SLEEPING_WAIT,
      "scripts/a.ts": SLEEPING_WAIT,
      "packages/core/tests/node_modules/a.ts": SLEEPING_WAIT,
      "packages/core/tests/notes.md": SLEEPING_WAIT,
      "packages/core/tests/fixtures/deep/a.tsx": SLEEPING_WAIT,
      "tests/helpers/b.ts": SLEEPING_WAIT,
    });
    expect(scanTree(root).findings.map((site) => site.file)).toEqual([
      "packages/core/tests/fixtures/deep/a.tsx",
      "tests/helpers/b.ts",
    ]);
  });
});

describe("the boot-config rule", () => {
  // Spelled through CALL so this file's own source holds no boot literal.
  const CALL = "resolveServerConfig";
  const BOOT = `const config = ${CALL}({ AUTH_MODE: "none", HOST: "127.0.0.1", BRAIN_PATH: brain, DB_PATH: ":memory:" });\n`;

  test("a new boot literal fails with the file name", () => {
    const root = tree({
      "packages/ui-server/tests/ithaca-boot.test.ts":
        `import { ${CALL} } from '../src/config/env';\n` + BOOT,
    });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "boot-config",
        file: "packages/ui-server/tests/ithaca-boot.test.ts",
        line: 2,
        name: "resolveServerConfig",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain(
      "packages/ui-server/tests/ithaca-boot.test.ts:2: resolveServerConfig",
    );
  });

  test("a literal over several lines, or inside a child program's source, is still one", () => {
    expect(
      scanSource(
        "tests/a.test.ts",
        `${CALL}(\n  {\n    HOST: host,\n    AUTH_MODE: 'none',\n  })\n`,
      ).map((site) => site.line),
    ).toEqual([1]);
    expect(
      scanSource(
        "tests/a.test.ts",
        "const program = `config:" +
          CALL +
          "({AUTH_MODE:'none',HOST:'127.0.0.1',BRAIN_PATH:${JSON.stringify(brain)}})`;\n",
      ),
    ).toHaveLength(1);
  });

  test("config resolution that does not boot a keyless app is not refused", () => {
    for (const text of [
      `${CALL}({ AUTH_MODE: "password", BRAIN_PATH: brain });\n`,
      `${CALL}({ HOST: "0.0.0.0" });\n`,
      `${CALL}(baseEnv);\n`,
      `${CALL}({ ...baseEnv, AGENT_BACKEND: "gemini" });\n`,
    ])
      expect({ text, sites: scanSource("tests/a.test.ts", text) }).toEqual({ text, sites: [] });
    expect(scanSource("packages/ui-server/tests/helpers/test-config.ts", BOOT)).toEqual([]);
  });
});

describe("the git-runner rule", () => {
  const RUNNER =
    'function git(cwd: string, ...args: string[]) {\n  return Bun.spawnSync(["git", "-C", cwd, ...args]);\n}\n';

  test("a new local function git( in a fixture tree fails with the file name", () => {
    const root = tree({
      "packages/core/tests/fixtures/ithaca-repo.ts": `const harbour = "Ithaca";\n${RUNNER}`,
    });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "git-runner",
        file: "packages/core/tests/fixtures/ithaca-repo.ts",
        line: 2,
        name: "git",
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("packages/core/tests/fixtures/ithaca-repo.ts:2: git");
  });

  test("every refused shape, and what is not a runner", () => {
    for (const text of [
      RUNNER,
      "export async function git(root: string) {}\n",
      "  const git = (...args: string[]) => run(args);\n",
      "const git=(...a:string[])=>run(a);\n",
      "const git: Runner = run;\n",
    ]) {
      expect({ text, sites: names(text) }).toEqual({ text, sites: ["git"] });
    }
    for (const text of [
      "const gitResult = run;\n",
      "// function git(cwd) {}\n",
      "fixture.git = run;\n",
      "import { git } from './git-fixture';\n",
    ]) {
      expect({ text, sites: names(text) }).toEqual({ text, sites: [] });
    }
  });

  test("the shared owner is not refused", () => {
    expect(scanSource("packages/core/tests/git-fixture.ts", RUNNER)).toEqual([]);
    expect(scanSource("packages/core/tests/sync-fixture.ts", RUNNER)).toHaveLength(1);
  });
});

describe("the tmp-path rule", () => {
  // Spelled through TMP so this file's own source holds no such path.
  const TMP = "tmpdir()";

  test("a new unmarked path under tmpdir() fails with the file and line", () => {
    const root = tree({
      "packages/core/tests/ithaca-temp.test.ts": `const root = "x";\nconst db = join(${TMP}, "ithaca.db");\n`,
    });
    expect(scanTree(root).findings).toEqual([
      {
        rule: "tmp-path",
        file: "packages/core/tests/ithaca-temp.test.ts",
        line: 2,
        name: `join(${TMP}`,
      },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain(`packages/core/tests/ithaca-temp.test.ts:2: join(${TMP}`);
    expect(
      scanSource("tests/a.test.ts", `const db = resolve(os.${TMP}, "ithaca.db");\n`),
    ).toHaveLength(1);
  });

  test("a marked line, a marker on the line above and a mkdtemp argument pass", () => {
    for (const text of [
      `const missing = join(${TMP}, "no-such-chrome"); // tmp-path: an executable that must not exist\n`,
      `// tmp-path: an executable that must not exist\nconst missing = join(${TMP}, "no-such-chrome");\n`,
      `const root = mkdtempSync(join(${TMP}, "prefix-"));\n`,
      `const root = await mkdtemp(resolve(${TMP}, "prefix-"));\n`,
    ])
      expect({ text, sites: scanSource("tests/a.test.ts", text) }).toEqual({ text, sites: [] });
    expect(
      scanSource(
        "tests/a.test.ts",
        `// tmp-path:\nconst missing = join(${TMP}, "no-such-chrome");\n`,
      ),
      "A_MARKER_NEEDS_A_REASON",
    ).toHaveLength(1);
    expect(scanSource("tests/helpers/temp.ts", `const db = join(${TMP}, "ithaca.db");\n`)).toEqual(
      [],
    );
  });
});

describe("the bun-timeout-watchdog rule (#5166)", () => {
  const BUN_IMPORT =
    'import { afterAll, afterEach, beforeAll, beforeEach, it, setDefaultTimeout, test } from "bun:test";\nimport { watchdogMs } from "../scripts/test-deadlines";\n';

  test("refuses positional, object-option, and setDefaultTimeout watchdogMs timeouts on bun:test registrars and modifiers", () => {
    const src = [
      BUN_IMPORT,
      "setDefaultTimeout(watchdogMs(45_000));",
      'test("positional", () => {}, watchdogMs(60_000));',
      'it("options third", () => {}, { timeout: watchdogMs(30_000) });',
      'test("options second", { timeout: watchdogMs(30_000) }, () => {});',
      'test.only("only", () => {}, watchdogMs(10_000));',
      'test.skipIf(false)("skipIf", () => {}, { timeout: watchdogMs(10_000) });',
      'test.if(true)("if", () => {}, watchdogMs(10_000));',
      'test.each([1])("each %d", () => {}, watchdogMs(10_000));',
      "beforeAll(() => {}, watchdogMs(20_000));",
      "afterAll(() => {}, { timeout: watchdogMs(20_000) });",
      "beforeEach(() => {}, watchdogMs(5_000));",
      "afterEach(() => {}, watchdogMs(5_000));",
      "const cap = watchdogMs(15_000);",
      'test("bound local", () => {}, cap);',
      "",
    ].join("\n");
    const root = tree({ "tests/double-scaled.test.ts": src });
    const findings = scanTree(root).findings;
    expect(
      findings.map((site) => `${site.rule}:${site.name}`),
      "BUN_REGISTRAR_WATCHDOG_SITES",
    ).toEqual([
      "bun-timeout-watchdog:setDefaultTimeout",
      "bun-timeout-watchdog:test",
      "bun-timeout-watchdog:it",
      "bun-timeout-watchdog:test",
      "bun-timeout-watchdog:test.only",
      "bun-timeout-watchdog:test.skipIf",
      "bun-timeout-watchdog:test.if",
      "bun-timeout-watchdog:test.each",
      "bun-timeout-watchdog:beforeAll",
      "bun-timeout-watchdog:afterAll",
      "bun-timeout-watchdog:beforeEach",
      "bun-timeout-watchdog:afterEach",
      "bun-timeout-watchdog:test",
    ]);
    const gate = runGate(root);
    expect(gate.code, "BUN_TIMEOUT_GATE_FAILS").toBe(1);
    expect(gate.stderr).toContain("bun-timeout-watchdog");
  });

  test("tracks aliased and namespace bun:test imports and scans Bun test files anywhere in the tree", () => {
    const aliased =
      'import { test as bunTest, beforeAll as setupAll, setDefaultTimeout as setDefault } from "bun:test";\nimport { watchdogMs as scale } from "../scripts/test-deadlines";\nsetDefault(scale(30_000));\nbunTest("a", () => {}, scale(10_000));\nsetupAll(() => {}, { timeout: scale(10_000) });\n';
    expect(scanSource("tests/aliased.test.ts", aliased).map((s) => `${s.rule}:${s.name}`)).toEqual([
      "bun-timeout-watchdog:setDefault",
      "bun-timeout-watchdog:bunTest",
      "bun-timeout-watchdog:setupAll",
    ]);
    const ns =
      'import * as b from "bun:test";\nb.setDefaultTimeout(watchdogMs(30_000));\nb.test("a", () => {}, watchdogMs(10_000));\nb.beforeEach(() => {}, watchdogMs(5_000));\n';
    expect(scanSource("tests/ns.test.ts", ns).map((s) => `${s.rule}:${s.name}`)).toEqual([
      "bun-timeout-watchdog:b.setDefaultTimeout",
      "bun-timeout-watchdog:b.test",
      "bun-timeout-watchdog:b.beforeEach",
    ]);
    const elsewhere = tree({
      "scripts/native-proof/harbor.test.ts":
        BUN_IMPORT + 'test("native", () => {}, watchdogMs(10_000));\n',
      "experiments/voyage.test.ts": BUN_IMPORT + "setDefaultTimeout(watchdogMs(10_000));\n",
    });
    expect(
      scanTree(elsewhere).findings.map((site) => `${site.file}:${site.rule}:${site.name}`),
      "SCANS_TREE_WIDE_BUN_TESTS",
    ).toEqual([
      "experiments/voyage.test.ts:bun-timeout-watchdog:setDefaultTimeout",
      "scripts/native-proof/harbor.test.ts:bun-timeout-watchdog:test",
    ]);
  });

  test("allows internal waits, spawnSync, browser launch, string fixtures, and Vitest specs", () => {
    for (const [file, text] of [
      [
        "tests/internal-waits.test.ts",
        BUN_IMPORT +
          [
            "beforeEach(() => { setTimeout(() => {}, watchdogMs(27_000)); });",
            'test("internal", async () => {',
            "  await Bun.sleep(watchdogMs(15_000));",
            '  Bun.spawnSync(["echo"], { timeout: watchdogMs(10_000) });',
            "  await chromium.launch({ timeout: watchdogMs(30_000) });",
            "}, 60_000);",
            'const fixture = `test("x", () => {}, watchdogMs(60_000));`;',
            "",
          ].join("\n"),
      ],
      [
        "packages/ui-react/tests/browser/harbor.layout.tsx",
        [
          'import { beforeAll, test } from "vitest";',
          'import { watchdogMs } from "../../../../scripts/test-deadlines";',
          "beforeAll(() => {}, watchdogMs(30_000));",
          'test("vitest opt-in", { timeout: watchdogMs(60_000) }, () => {});',
          'test("vitest third", () => {}, watchdogMs(60_000));',
          "",
        ].join("\n"),
      ],
    ] as const) {
      expect({ file, sites: scanSource(file, text) }, `ALLOWED_${file}`).toEqual({
        file,
        sites: [],
      });
    }
  });
});

describe("the browser-launch rule (#5043)", () => {
  const launches = (text: string, file = "packages/ui-react/tests/ithaca-runtime.test.ts") =>
    scanSource(file, text)
      .filter((site) => site.rule === "browser-launch")
      .map(({ line, name }) => `${line}:${name}`);

  test("a direct Playwright launch fails with the file, the line and the call", () => {
    const file = "packages/ui-react/tests/ithaca-runtime.test.ts";
    const root = tree({
      [file]:
        'import { chromium } from "playwright";\n\nconst browser = await chromium.launch({ headless: true });\n',
    });
    expect(scanTree(root).findings).toEqual([
      { rule: "browser-launch", file, line: 3, name: "chromium.launch" },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain("launchTestBrowser");
    expect(gate.stderr).toContain(`${file}:3: chromium.launch`);
  });

  test("every refused shape: Puppeteer, an alias, a namespace, a named launch, import() and require()", () => {
    expect(
      launches(
        'import puppeteer from "puppeteer-core";\nconst chrome = await puppeteer.launch({ headless: true });\n',
      ),
    ).toEqual(["2:puppeteer.launch"]);
    expect(
      launches('import { chromium as penelope } from "playwright";\nawait penelope.launch();\n'),
    ).toEqual(["2:penelope.launch"]);
    expect(
      launches(
        'import * as pw from "playwright-core";\nawait pw.chromium.launchPersistentContext("/profile");\n',
      ),
    ).toEqual(["2:pw.chromium.launchPersistentContext"]);
    expect(launches('import { launch } from "puppeteer";\nawait launch({});\n')).toEqual([
      "2:launch",
    ]);
    expect(
      launches(
        [
          'const { chromium } = await import("playwright");',
          "await chromium.launchServer();",
          'const ship = (await import("puppeteer-core")).default;',
          "await ship.launch();",
          'const oar = require("puppeteer");',
          "oar.launch();",
          "",
        ].join("\n"),
      ),
    ).toEqual(["2:chromium.launchServer", "4:ship.launch", "6:oar.launch"]);
  });

  test("the shared helper, a type import, an injected launcher, comments and strings are not launches", () => {
    for (const text of [
      'import { chromium } from "playwright";\nimport { launchTestBrowser } from "../../../tests/helpers/browser-launch";\nawait launchTestBrowser(chromium, { headless: true });\n',
      'import puppeteer from "puppeteer-core";\nconst launch = puppeteer.launch.bind(puppeteer);\npuppeteer.launch = async options => launch(options);\n',
      'import type { BrowserType } from "playwright";\nconst chromium = { launch() {} };\nchromium.launch();\n',
      'import { chromium } from "playwright";\nconst renderer = createRenderer({ launch: args => renderer.launch(args) });\n',
      'import { chromium } from "playwright";\n// chromium.launch({ headless: true })\nconst note = "chromium.launch()";\n',
    ])
      expect({ text, sites: launches(text) }).toEqual({ text, sites: [] });
    expect(
      scanSource(
        "tests/helpers/browser-launch.ts",
        'import { chromium } from "playwright";\nawait chromium.launch();\n',
      ),
    ).toEqual([]);
  });
});

describe("the baseline", () => {
  const file = "packages/ui-server/tests/ws-ithaca.test.ts";
  const entry = (count: number): BaselineEntry => ({
    rule: "polling-helper",
    file,
    count,
    reason: "follow-up slice of the Ithaca tests",
  });

  test("a listed file at its count passes", () => {
    const root = tree({ [file]: SLEEPING_WAIT }, [entry(1)]);
    expect(scanTree(root)).toEqual({ findings: [], miscounted: [], problems: [] });
    expect(runGate(root).code).toBe(0);
  });

  test("an entry larger than the file's real count fails as stale", () => {
    const root = tree({ [file]: SLEEPING_WAIT }, [entry(2)]);
    expect(scanTree(root).miscounted).toEqual([
      { rule: "polling-helper", file, expected: 2, actual: 1 },
    ]);
    const gate = runGate(root);
    expect(gate.code).toBe(1);
    expect(gate.stderr).toContain(
      `${file}: ${BASELINE} records 2 polling-helper site(s), found 1; the entry is stale`,
    );
  });

  test("an entry for a file with no site left fails as stale", () => {
    const root = tree({ [file]: "export {};\n" }, [entry(1)]);
    expect(scanTree(root).miscounted).toEqual([
      { rule: "polling-helper", file, expected: 1, actual: 0 },
    ]);
  });

  test("a file over its entry fails with every site", () => {
    const root = tree(
      { [file]: SLEEPING_WAIT + SLEEPING_WAIT.replace("waitFor(cond", "until(cond") },
      [entry(1)],
    );
    expect(scanTree(root).findings.map((site) => `${site.line}:${site.name}`)).toEqual([
      "2:waitFor",
      "10:until",
    ]);
    expect(runGate(root).code).toBe(1);
  });

  test("an entry with an unknown rule, no reason, or out of order is refused", () => {
    expect(
      baselineProblems([{ rule: "polling", file, count: 1, reason: "follow-up slice" }])[0],
    ).toContain('no rule is named "polling"');
    expect(baselineProblems([{ ...entry(1), reason: "" }])[0]).toContain("needs a one-line reason");
    expect(baselineProblems([{ ...entry(1), count: 0 }])[0]).toContain("positive whole number");
    expect(baselineProblems([entry(1), { ...entry(1), file: "packages/a.test.ts" }])[0]).toContain(
      "sorted by rule, then file",
    );
    expect(baselineProblems([entry(1), entry(1)])[0]).toContain("no duplicates");
  });

  test("the repository's tree matches its baseline, and every entry names a reason", () => {
    expect(scanTree(ROOT)).toEqual({ findings: [], miscounted: [], problems: [] });
    for (const listed of readBaseline(ROOT)) expect(listed.reason.length).toBeGreaterThan(10);
  });
});
