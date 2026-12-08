import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  classify,
  loadPathSet,
  main,
  matchProofSystemPath,
  PATH_SET_FILE,
  timeoutSignals,
  type Reason,
} from "../proof-system";

const ROOT = resolve(import.meta.dir, "../..");
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Odysseus",
  GIT_AUTHOR_EMAIL: "odysseus@example.invalid",
  GIT_COMMITTER_NAME: "Odysseus",
  GIT_COMMITTER_EMAIL: "odysseus@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

/** A fixture repository with one base commit; `commit` writes files and returns the new SHA. */
function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-proof-system-"));
  directories.push(dir);
  const git = (...args: string[]) => {
    // Command-scoped, so an environment-scoped signing setting cannot reach these fixture commits (#3485).
    const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: ENV,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const commit = (changes: Record<string, string | null>, message: string) => {
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) {
        git("rm", "-q", "--", path);
        continue;
      }
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
      git("add", "--", path);
    }
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const base = commit(files, "The fleet leaves Troy");
  return { dir, base, commit, git };
}

const TEST_FILE = [
  'import { expect, test } from "bun:test";',
  "",
  "const RESTART_DEADLINE_MS = 30_000;",
  "",
  'test("the raft holds", async () => {',
  "  expect(1).toBe(1);",
  "}, 5000);",
  "",
  'test("Calypso lets go", () => expect(true).toBe(true), 5000);',
  "",
].join("\n");

const BASE_FILES = {
  "packages/ui-server/src/x.ts": "export const ithaca = 1;\n",
  ".github/workflows/ci.yml": "name: ci\n",
  "packages/core/bunfig.toml": "[test]\n",
  "scripts/unit-workers.ts": "export const workers = 4;\n",
  "packages/core/tests/raft.test.ts": TEST_FILE,
};

const pathReasons = (reasons: Reason[]) =>
  reasons.filter((r) => r.kind === "path").map((r) => r.path);

describe("path set", () => {
  test("a diff touching only product source is not a proof-system change", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      { "packages/ui-server/src/x.ts": "export const ithaca = 2;\n" },
      "product",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.proofSystem).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  for (const [path, content] of [
    [".github/workflows/ci.yml", "name: ci\non: push\n"],
    // The workflows' shared composite actions (#5259) run in every proof job.
    [".github/actions/setup/action.yml", "name: setup\nruns:\n  using: composite\n"],
    ["packages/core/bunfig.toml", "[test]\ntimeout = 1\n"],
    ["scripts/unit-workers.ts", "export const workers = 2;\n"],
  ] as const) {
    test(`a diff touching ${path} is a proof-system change with that path as the reason`, () => {
      const repo = fixture(BASE_FILES);
      const head = repo.commit({ [path]: content }, "proof system");
      const result = classify(repo.base, head, { cwd: repo.dir });
      expect(result.proofSystem).toBe(true);
      expect(pathReasons(result.reasons)).toEqual([path]);
    });
  }

  test("the root bunfig.toml, a nested proof-inputs.json, scripts/ci-* and deletions match", () => {
    const repo = fixture({
      ...BASE_FILES,
      "bunfig.toml": "[test]\n",
      "scripts/ci-plan.ts": "export {};\n",
    });
    const head = repo.commit(
      {
        "bunfig.toml": "[test]\nroot = true\n",
        "packages/ui-kit/tests/proof-inputs.json": "{}\n",
        "scripts/ci-plan.ts": null,
      },
      "proof system",
    );
    expect(pathReasons(classify(repo.base, head, { cwd: repo.dir }).reasons).sort()).toEqual([
      "bunfig.toml",
      "packages/ui-kit/tests/proof-inputs.json",
      "scripts/ci-plan.ts",
    ]);
  });

  test("a rename out of the path set reports the old path", () => {
    const repo = fixture(BASE_FILES);
    repo.git("mv", "scripts/unit-workers.ts", "scripts/workers.ts");
    const head = repo.commit({}, "rename");
    expect(pathReasons(classify(repo.base, head, { cwd: repo.dir }).reasons)).toEqual([
      "scripts/unit-workers.ts",
    ]);
  });

  test("the path-set file is the only place the globs are listed", () => {
    const set = loadPathSet();
    expect(set.paths).toEqual(JSON.parse(readFileSync(PATH_SET_FILE, "utf8")).paths);
    const files = Bun.spawnSync(
      ["git", "ls-files", "-z", "--", "scripts", "tests", ".github", "packages"],
      { cwd: ROOT, stdout: "pipe" },
    )
      .stdout.toString()
      .split("\0")
      .filter(
        (f) => /\.(?:[cm]?[jt]sx?|json|ya?ml|sh)$/.test(f) && join(ROOT, f) !== PATH_SET_FILE,
      );
    expect(files.length).toBeGreaterThan(100);
    const globs = set.paths.filter((p) => p.includes("*"));
    const literals = set.paths.filter((p) => !p.includes("*"));
    const duplicates: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, file), "utf8");
      } catch {
        continue;
      }
      const quoted = (p: string) => [`"${p}"`, `'${p}'`, `\`${p}\``].some((q) => text.includes(q));
      if (globs.some(quoted) || literals.every(quoted)) duplicates.push(file);
    }
    expect(duplicates).toEqual([]);
  });
});

describe("timeout-change check", () => {
  test("lowering a Bun test third-argument timeout is a proof-system change naming file and line", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "}, 2000);") },
      "tighter",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.proofSystem).toBe(true);
    expect(result.reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 7,
        side: "head",
        signal: "test-argument",
        name: "test",
        from: "5000",
        to: "2000",
      },
    ]);
  });

  test('lowering a single-line test("x", fn, 5000) timeout is flagged', () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": TEST_FILE.replace(
          "expect(true).toBe(true), 5000);",
          "expect(true).toBe(true), 2000);",
        ),
      },
      "tighter",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.reasons).toMatchObject([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 9,
        from: "5000",
        to: "2000",
      },
    ]);
  });

  test("lowering a RESTART_DEADLINE_MS constant is flagged", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("30_000", "10_000") },
      "shorter deadline",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.proofSystem).toBe(true);
    expect(result.reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 3,
        side: "head",
        signal: "constant",
        name: "RESTART_DEADLINE_MS",
        from: "30000",
        to: "10000",
      },
    ]);
  });

  // A watchdog is a catch-all for the worst case, so raising one is not a proof-system change (#4191).
  test.each([
    ["a multi-line third-argument timeout", [["}, 5000);", "}, 10000);"]]],
    [
      "a single-line third-argument timeout",
      [["expect(true).toBe(true), 5000);", "expect(true).toBe(true), 120_000);"]],
    ],
    ["a deadline constant", [["30_000", "60_000"]]],
    ["a deadline constant written as a product", [["30_000", "5 * 60 * 1000"]]],
    [
      "every timeout in the file at once",
      [
        ["}, 5000);", "}, 10000);"],
        ["expect(true).toBe(true), 5000);", "expect(true).toBe(true), 6000);"],
        ["30_000", "240_000"],
      ],
    ],
  ] as const)("a diff that only raises %s is not a proof-system change", (_name, edits) => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": edits.reduce(
          (text, [from, to]) => text.replace(from, to),
          TEST_FILE,
        ),
      },
      "a longer watchdog",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.reasons, "RAISED_WATCHDOG_IS_NOT_FLAGGED").toEqual([]);
    expect(result.proofSystem).toBe(false);
  });

  test("the command reports a raise as not a proof-system change, and a lowering or a removal as one", () => {
    const repo = fixture(BASE_FILES);
    const raised = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "}, 60_000);") },
      "raise",
    );
    const up = main(["classify", "--base", repo.base, "--head", raised, "--json"], repo.dir);
    expect(JSON.parse(up.stdout), "RAISE_ONLY_DIFF").toMatchObject({
      proofSystem: false,
      reasons: [],
    });
    expect(main(["classify", "--base", repo.base, "--head", raised], repo.dir).stdout).toStartWith(
      "not a proof-system change",
    );
    const lowered = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "}, 4999);") },
      "lower",
    );
    const down = main(["classify", "--base", repo.base, "--head", lowered, "--json"], repo.dir);
    expect(JSON.parse(down.stdout), "LOWERED_STAYS_FLAGGED").toMatchObject({
      proofSystem: true,
      reasons: [
        { kind: "timeout-change", line: 7, signal: "test-argument", from: "5000", to: "4999" },
      ],
    });
    // Back from the raised value to the original is a lowering too: the direction is read, not the size.
    expect(
      JSON.parse(main(["classify", "--base", raised, "--head", lowered, "--json"], repo.dir).stdout)
        .reasons,
    ).toMatchObject([{ kind: "timeout-change", from: "60000", to: "4999" }]);
    const removed = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "});") },
      "remove",
    );
    const gone = main(["classify", "--base", repo.base, "--head", removed, "--json"], repo.dir);
    expect(JSON.parse(gone.stdout), "REMOVED_STAYS_FLAGGED").toMatchObject({
      proofSystem: true,
      reasons: [{ kind: "timeout-change", line: 7, side: "base", from: "5000", to: null }],
    });
    expect(main(["classify", "--base", repo.base, "--head", removed], repo.dir).stdout).toStartWith(
      "proof-system change",
    );
  });

  test("a raise beside a lowering reports only the lowering", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "}, 10000);").replace(
          "30_000",
          "20_000",
        ),
      },
      "mixed",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 3,
        side: "head",
        signal: "constant",
        name: "RESTART_DEADLINE_MS",
        from: "30000",
        to: "20000",
      },
    ]);
  });

  test("a watchdog that starts reading the scaling helper is not flagged; one that stops, or shrinks inside it, is", () => {
    const repo = fixture(BASE_FILES);
    const wrapped = TEST_FILE.replace("}, 5000);", "}, watchdogMs(5000));").replace(
      "= 30_000;",
      "= watchdogMs(30_000);",
    );
    const head = repo.commit({ "packages/core/tests/raft.test.ts": wrapped }, "scale under load");
    expect(
      classify(repo.base, head, { cwd: repo.dir }).reasons,
      "ADOPTING_THE_HELPER_IS_A_RAISE",
    ).toEqual([]);
    const longer = repo.commit(
      {
        "packages/core/tests/raft.test.ts": wrapped.replace("watchdogMs(5000)", "watchdogMs(9000)"),
      },
      "longer",
    );
    expect(classify(head, longer, { cwd: repo.dir }).reasons).toEqual([]);
    const shorter = repo.commit(
      {
        "packages/core/tests/raft.test.ts": wrapped.replace("watchdogMs(5000)", "watchdogMs(4000)"),
      },
      "shorter",
    );
    expect(classify(head, shorter, { cwd: repo.dir }).reasons).toMatchObject([
      { line: 7, from: "watchdogMs(5000)", to: "watchdogMs(4000)" },
    ]);
    const unwrapped = repo.commit(
      { "packages/core/tests/raft.test.ts": wrapped.replace("watchdogMs(5000)", "9000") },
      "unscaled again",
    );
    expect(
      classify(head, unwrapped, { cwd: repo.dir }).reasons,
      "LEAVING_THE_HELPER_IS_A_LOWERING_UNDER_LOAD",
    ).toMatchObject([{ line: 7, from: "watchdogMs(5000)", to: "9000" }]);
  });

  test("a change whose direction cannot be read stays flagged", () => {
    const file = TEST_FILE.replace(
      "const RESTART_DEADLINE_MS = 30_000;",
      "const RESTART_DEADLINE_MS = slow ? 60_000 : 30_000; const landingDeadline = Date.now() + 5_000;",
    );
    const repo = fixture({ ...BASE_FILES, "packages/core/tests/raft.test.ts": file });
    const sum = repo.commit(
      {
        "packages/core/tests/raft.test.ts": file.replace(
          "Date.now() + 5_000",
          "Date.now() + 9_000",
        ),
      },
      "later",
    );
    expect(
      classify(repo.base, sum, { cwd: repo.dir }).reasons,
      "SAME_SHAPE_LARGER_NUMBER_IS_A_RAISE",
    ).toEqual([]);
    const earlier = repo.commit(
      {
        "packages/core/tests/raft.test.ts": file.replace(
          "Date.now() + 5_000",
          "Date.now() + 1_000",
        ),
      },
      "earlier",
    );
    expect(classify(repo.base, earlier, { cwd: repo.dir }).reasons).toMatchObject([
      { name: "landingDeadline", from: "Date.now()+5000", to: "Date.now()+1000" },
    ]);
    const ternary = repo.commit(
      {
        "packages/core/tests/raft.test.ts": file.replace(
          "slow ? 60_000 : 30_000",
          "slow ? 90_000 : 30_000",
        ),
      },
      "conditional",
    );
    expect(
      classify(repo.base, ternary, { cwd: repo.dir }).reasons,
      "UNREADABLE_DIRECTION_FAILS_CLOSED",
    ).toMatchObject([
      { name: "RESTART_DEADLINE_MS", from: "slow?60000:30000", to: "slow?90000:30000" },
    ]);
    const reshaped = repo.commit(
      { "packages/core/tests/raft.test.ts": file.replace("Date.now() + 5_000", "start + 50_000") },
      "another clock",
    );
    expect(classify(repo.base, reshaped, { cwd: repo.dir }).reasons).toMatchObject([
      { name: "landingDeadline", from: "Date.now()+5000", to: "start+50000" },
    ]);
  });

  test("a timeout that leaves one test while a larger one appears on another is flagged: only a rewrite in place is a raise", () => {
    const file = TEST_FILE.replace("expect(true).toBe(true), 5000);", "expect(true).toBe(true));");
    const repo = fixture({ ...BASE_FILES, "packages/core/tests/raft.test.ts": file });
    // Line 7 loses its 5000 and line 9 gains 60000. Paired across hunks they would read as one raised timeout.
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": file
          .replace("}, 5000);", "});")
          .replace("expect(true).toBe(true));", "expect(true).toBe(true), 60_000);"),
      },
      "moved",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.proofSystem, "MOVED_TIMEOUT_IS_NOT_A_RAISE").toBe(true);
    expect(result.reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 9,
        side: "head",
        signal: "test-argument",
        name: "test",
        from: null,
        to: "60000",
      },
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 7,
        side: "base",
        signal: "test-argument",
        name: "test",
        from: "5000",
        to: null,
      },
    ]);
  });

  test("a test-file diff that changes no timeout is not a proof-system change", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": TEST_FILE.replace(
          "the raft holds",
          "the raft still holds",
        )
          .replace("expect(1).toBe(1);", "expect(2).toBe(2);")
          .replace("Calypso lets go", "Calypso releases him"),
      },
      "rename tests",
    );
    const result = classify(repo.base, head, { cwd: repo.dir });
    expect(result.proofSystem).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  test("renaming a test file without changing its timeouts is not flagged", () => {
    const repo = fixture(BASE_FILES);
    repo.git("mv", "packages/core/tests/raft.test.ts", "packages/core/tests/voyage.test.ts");
    const head = repo.commit({}, "rename");
    expect(classify(repo.base, head, { cwd: repo.dir }).proofSystem).toBe(false);
  });

  test("a removed timeout is reported at its base line", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      { "packages/core/tests/raft.test.ts": TEST_FILE.replace("}, 5000);", "});") },
      "default timeout",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 7,
        side: "base",
        signal: "test-argument",
        name: "test",
        from: "5000",
        to: null,
      },
    ]);
  });

  test("a new test or test file that sets its own timeout changes no existing budget", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": `${TEST_FILE}test("Scylla passes", async () => {\n  const deadline = Date.now() + 2000;\n}, 120_000);\n`,
        "packages/core/tests/cyclops.test.ts":
          'import { test } from "bun:test";\nconst CAVE_TIMEOUT_MS = 9000;\ntest("no one escapes", () => {}, 60_000);\n',
      },
      "new tests",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons).toEqual([]);
    const removed = repo.commit({ "packages/core/tests/cyclops.test.ts": null }, "drop tests");
    expect(classify(head, removed, { cwd: repo.dir }).proofSystem).toBe(false);
  });

  test("a setDefaultTimeout inserted into an existing test file is flagged", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": TEST_FILE.replace(
          'from "bun:test";\n',
          'from "bun:test";\nsetDefaultTimeout(60_000);\n',
        ),
      },
      "file-wide budget",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons).toEqual([
      {
        kind: "timeout-change",
        path: "packages/core/tests/raft.test.ts",
        line: 2,
        side: "head",
        signal: "call",
        name: "setDefaultTimeout",
        from: null,
        to: "60000",
      },
    ]);
  });

  test("adding a timeout argument to an existing test is flagged", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit(
      {
        "packages/core/tests/raft.test.ts": TEST_FILE.replace(
          "}, 5000);",
          "}, { timeout: 8000 });",
        ),
      },
      "option",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons).toMatchObject([
      {
        kind: "timeout-change",
        line: 7,
        side: "head",
        signal: "option",
        name: "timeout",
        from: null,
        to: "8000",
      },
      {
        kind: "timeout-change",
        line: 7,
        side: "base",
        signal: "test-argument",
        from: "5000",
        to: null,
      },
    ]);
  });

  // #5634: deadlines are matched per registration, however the formatter wraps the call.
  const WRAPPED = [
    'import { beforeAll, describe, expect, test } from "bun:test";',
    "",
    'describe("the suitors", () => {',
    "  beforeAll(async () => {",
    "    await Promise.resolve();",
    "  }, 90_000);",
    "",
    '  test("Penelope weaves", async () => {',
    "    await new Promise((resolve) => {",
    "      setTimeout(() => {",
    "        resolve(1);",
    "      }, 0);",
    "    });",
    "  }, 29_000);",
    "});",
    "",
  ].join("\n");
  // The same file as oxfmt wraps it: each deadline on its own line, the timer's on the closing line.
  const REWRAPPED = [
    'import { beforeAll, describe, expect, test } from "bun:test";',
    "",
    'describe("the suitors", () => {',
    "  beforeAll(",
    "    async () => {",
    "      await Promise.resolve();",
    "    },",
    "    90_000,",
    "  );",
    "",
    "  test(",
    '    "Penelope weaves",',
    "    async () => {",
    "      await new Promise((resolve) => {",
    "        setTimeout(() => resolve(1), 0);",
    "      });",
    "    },",
    "    29_000,",
    "  );",
    "});",
    "",
  ].join("\n");
  const SUITORS = "packages/core/tests/suitors.test.ts";

  test("rewrapping test and hook deadlines without changing them is not flagged", () => {
    const repo = fixture({ ...BASE_FILES, [SUITORS]: WRAPPED });
    const head = repo.commit({ [SUITORS]: REWRAPPED }, "format");
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons, "REWRAP_UNCHANGED").toEqual([]);
    const back = repo.commit({ [SUITORS]: WRAPPED }, "unformat");
    expect(classify(head, back, { cwd: repo.dir }).reasons, "UNWRAP_UNCHANGED").toEqual([]);
  });

  test("an unchanged nested timer whose delay wraps onto a closing line is not a deadline", () => {
    const timer = WRAPPED.replace(
      "      setTimeout(() => {\n        resolve(1);\n      }, 0);",
      "      setTimeout(() => resolve(1), 0);",
    );
    const repo = fixture({ ...BASE_FILES, [SUITORS]: timer });
    const head = repo.commit({ [SUITORS]: WRAPPED }, "wrap the timer");
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons, "NESTED_TIMER_IGNORED").toEqual(
      [],
    );
  });

  test("lowering or removing a standalone wrapped test or hook deadline is flagged", () => {
    const repo = fixture({ ...BASE_FILES, [SUITORS]: REWRAPPED });
    const lowered = repo.commit(
      { [SUITORS]: REWRAPPED.replace("    90_000,", "    30_000,") },
      "shorter hook",
    );
    expect(classify(repo.base, lowered, { cwd: repo.dir }).reasons, "WRAPPED_HOOK_LOWERED").toEqual(
      [
        {
          kind: "timeout-change",
          path: SUITORS,
          line: 8,
          side: "head",
          signal: "test-argument",
          name: "beforeAll",
          from: "90000",
          to: "30000",
        },
      ],
    );
    const removed = repo.commit(
      {
        // The deletion is its own hunk while the registration around it moves.
        [SUITORS]: REWRAPPED.replace("    29_000,\n", "").replace(
          'describe("the suitors"',
          '// Ithaca waits.\ndescribe("the suitors"',
        ),
      },
      "default deadline",
    );
    expect(classify(repo.base, removed, { cwd: repo.dir }).reasons, "WRAPPED_TEST_REMOVED").toEqual(
      [
        {
          kind: "timeout-change",
          path: SUITORS,
          line: 18,
          side: "base",
          signal: "test-argument",
          name: "test",
          from: "29000",
          to: null,
        },
      ],
    );
    const raised = repo.commit(
      { [SUITORS]: REWRAPPED.replace("    90_000,", "    120_000,") },
      "longer hook",
    );
    expect(classify(repo.base, raised, { cwd: repo.dir }).reasons, "WRAPPED_HOOK_RAISED").toEqual(
      [],
    );
  });

  test("adding a deadline to an existing wrapped hook is flagged", () => {
    const repo = fixture({
      ...BASE_FILES,
      [SUITORS]: REWRAPPED.replace("    90_000,\n", ""),
    });
    const head = repo.commit({ [SUITORS]: REWRAPPED }, "hook deadline");
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons, "WRAPPED_HOOK_ADDED").toEqual([
      {
        kind: "timeout-change",
        path: SUITORS,
        line: 8,
        side: "head",
        signal: "test-argument",
        name: "beforeAll",
        from: null,
        to: "90000",
      },
    ]);
  });

  // #5664: a constant's value ends where its expression ends, and an outer assignment hides nothing.
  const HELPERS = "packages/core/tests/helpers/ithaca.ts";
  const ONE_LINE = [
    "export async function until(check: () => boolean, timeout = 15_000) {",
    "  const end = Date.now() + timeout;",
    "  while (!check() && Date.now() < end) await Bun.sleep(5);",
    "}",
    "export const ready = async (path: string) => { const deadline = Date.now() + 5000; await until(() => path.length > 0 && Date.now() < deadline); };",
    "export async function moored(path: string) { const deadline = Date.now() + 5000; return path.length > 0 && Date.now() < deadline; }",
    "export const cron = 'const SCRATCH_DEADLINE_MS = 5 * 60 * 1000';",
    "",
  ].join("\n");
  // The same helpers as oxfmt writes them.
  const FORMATTED = [
    "export async function until(",
    "  check: () => boolean,",
    "  timeout = 15_000,",
    ") {",
    "  const end = Date.now() + timeout;",
    "  while (!check() && Date.now() < end) await Bun.sleep(5);",
    "}",
    "export const ready = async (path: string) => {",
    "  const deadline = Date.now() + 5000;",
    "  await until(() => path.length > 0 && Date.now() < deadline);",
    "};",
    "export async function moored(path: string) {",
    "  const deadline = Date.now() + 5000;",
    "  return path.length > 0 && Date.now() < deadline;",
    "}",
    'export const cron = "const SCRATCH_DEADLINE_MS = 5 * 60 * 1000";',
    "",
  ].join("\n");

  test("rewrapping timeout constants without changing them is not flagged", () => {
    const repo = fixture({ ...BASE_FILES, [HELPERS]: ONE_LINE });
    const head = repo.commit({ [HELPERS]: FORMATTED }, "format");
    expect(classify(repo.base, head, { cwd: repo.dir }).reasons, "REWRAPPED_CONSTANTS").toEqual([]);
  });

  test("lowering a rewrapped parameter default or inner deadline is flagged", () => {
    const repo = fixture({ ...BASE_FILES, [HELPERS]: ONE_LINE });
    const head = repo.commit(
      {
        [HELPERS]: FORMATTED.replace("timeout = 15_000,", "timeout = 10_000,").replace(
          "  const deadline = Date.now() + 5000;\n  await",
          "  const deadline = Date.now() + 2000;\n  await",
        ),
      },
      "format and tighten",
    );
    expect(
      classify(repo.base, head, { cwd: repo.dir }).reasons,
      "REWRAPPED_CONSTANTS_LOWERED",
    ).toEqual([
      {
        kind: "timeout-change",
        path: HELPERS,
        line: 3,
        side: "head",
        signal: "constant",
        name: "timeout",
        from: "15000",
        to: "10000",
      },
      {
        kind: "timeout-change",
        path: HELPERS,
        line: 9,
        side: "head",
        signal: "constant",
        name: "deadline",
        from: "Date.now()+5000",
        to: "Date.now()+2000",
      },
    ]);
  });

  test("product source outside the test scope is not checked for timeouts", () => {
    const repo = fixture({
      ...BASE_FILES,
      "packages/ui-server/src/ws/host.ts": "export const HANDSHAKE_TIMEOUT_MS = 5000;\n",
    });
    const head = repo.commit(
      { "packages/ui-server/src/ws/host.ts": "export const HANDSHAKE_TIMEOUT_MS = 9000;\n" },
      "product",
    );
    expect(classify(repo.base, head, { cwd: repo.dir }).proofSystem).toBe(false);
  });

  test("signals read options, setDefaultTimeout calls and numeric expressions", () => {
    expect(timeoutSignals('test("x", fn, { timeout: 5_000 });')).toEqual([
      { kind: "option", name: "timeout", value: "5000" },
    ]);
    expect(timeoutSignals("setDefaultTimeout(30 * 1000);")).toEqual([
      { kind: "call", name: "setDefaultTimeout", value: "30*1000" },
    ]);
    expect(timeoutSignals("const deadlineMs = 2.5;")).toEqual([
      { kind: "constant", name: "deadlineMs", value: "2.5" },
    ]);
    expect(timeoutSignals("setTimeout(resolve, 100);")).toEqual([]);
    // A value ends with its expression (#5664).
    expect(
      timeoutSignals("async function f(page: Page, timeout = 15_000): Promise<void> {"),
    ).toEqual([{ kind: "constant", name: "timeout", value: "15000" }]);
    expect(
      timeoutSignals("async function ready(path: string) { const deadline = Date.now() + 5000; }"),
    ).toEqual([{ kind: "constant", name: "deadline", value: "Date.now()+5000" }]);
    expect(timeoutSignals("  'const SCRATCH_DEADLINE_MS = 5 * 60 * 1000',")).toEqual([
      { kind: "constant", name: "SCRATCH_DEADLINE_MS", value: "5*60*1000" },
    ]);
    // Test and hook deadlines are read from the syntax tree, never from one line (#5634).
    expect(timeoutSignals("}, watchdogMs(27_000));")).toEqual([]);
    expect(timeoutSignals('test("x", fn, { timeout: watchdogMs(5 * 1000) });')).toEqual([
      { kind: "option", name: "timeout", value: "watchdogMs(5*1000)" },
    ]);
    expect(timeoutSignals('test("x", fn);')).toEqual([]);
  });
});

describe("command", () => {
  test("--json carries the boolean, the reasons and the input SHAs", () => {
    const repo = fixture(BASE_FILES);
    const head = repo.commit({ ".github/workflows/ci.yml": "name: ci2\n" }, "workflow");
    const out = main(["classify", "--base", repo.base, "--head", "HEAD", "--json"], repo.dir);
    expect(out.code).toBe(0);
    const pattern = matchProofSystemPath(".github/workflows/ci.yml");
    expect(pattern).toStartWith(".github/workflows/");
    expect(JSON.parse(out.stdout)).toEqual({
      schemaVersion: 1,
      base: repo.base,
      head,
      proofSystem: true,
      reasons: [{ kind: "path", path: ".github/workflows/ci.yml", pattern }],
    });
  });

  test("an uncomputable diff exits nonzero and never reports false", () => {
    const repo = fixture(BASE_FILES);
    for (const head of [
      "0000000000000000000000000000000000000000",
      "no-such-ref",
      "--output=/tmp/x",
    ]) {
      const out = main(["classify", "--base", repo.base, "--head", head, "--json"], repo.dir);
      expect(out.code).not.toBe(0);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("cannot classify");
    }
    expect(() => classify(repo.base, "no-such-ref", { cwd: repo.dir })).toThrow();
  });

  test("the script runs as a process and exits nonzero outside a repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-proof-system-bare-"));
    directories.push(dir);
    const ok = Bun.spawnSync(
      [
        "bun",
        join(ROOT, "scripts/proof-system.ts"),
        "classify",
        "--base",
        "HEAD~0",
        "--head",
        "HEAD",
        "--json",
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString()).proofSystem).toBe(false);
    const bad = Bun.spawnSync(
      [
        "bun",
        join(ROOT, "scripts/proof-system.ts"),
        "classify",
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--json",
      ],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...ENV, GIT_CEILING_DIRECTORIES: tmpdir() },
      },
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout.toString()).toBe("");
    const usage = Bun.spawnSync(
      ["bun", join(ROOT, "scripts/proof-system.ts"), "classify", "--base", "HEAD"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(usage.exitCode).toBe(2);
  });
});
