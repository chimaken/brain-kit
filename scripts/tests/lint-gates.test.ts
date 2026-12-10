/**
 * The AST gates `bun run lint` runs in one process (#4673): a fixture tree with
 * one planted violation per gate fails the aggregate with the same text the
 * standalone gate prints, and a gate that throws does not stop the others.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { IN_PROCESS, runLints } from "../lint";
import { listTree, PARSE_CACHE_TEXT_LENGTH, parse, withSourceCache } from "../lib/source";
import { git } from "../../packages/core/tests/git-fixture";

const SCRIPTS = resolve(import.meta.dir, "..");
const imported = 'import { useChatStore } from "./stores/chat-store.js";\n';
const upward =
  'import { ChatPage } from "../components/chat/chat-page.js";\nexport const page = ChatPage;\n';

/** One violation per gate, each in a file only that gate's rule reports; root-stores and layer-direction in `.ts` and `.tsx`. */
const PLANTED: Record<string, { files: Record<string, string>; needles: string[] }> = {
  "checks/check-env-access.ts": {
    files: { "packages/core/src/home.ts": "export const home = () => process.env.HOME;\n" },
    needles: ["packages/core/src/home.ts:1:"],
  },
  "checks/check-frontmatter-parse.ts": {
    files: {
      "scripts/matter.ts": 'import matter from "gray-matter";\nexport const parse = matter;\n',
    },
    needles: ["scripts/matter.ts:1:"],
  },
  "checks/check-inline-containment.ts": {
    files: {
      "packages/core/src/inside.ts":
        "export const inside = (root: string, path: string) => path.startsWith(`${root}/`);\n",
    },
    needles: ["packages/core/src/inside.ts:1:"],
  },
  "checks/check-module-casts.ts": {
    files: {
      "packages/module-odyssey/src/cast.ts":
        "type FooConfig = { crew: number };\nexport const crew = (ctx: { config: unknown }) => (ctx.config as FooConfig).crew;\n",
    },
    needles: ["packages/module-odyssey/src/cast.ts:2:"],
  },
  "checks/check-kit-purity.ts": {
    files: { "packages/ui-kit/src/fetch.ts": 'export const load = () => fetch("/api/voyage");\n' },
    needles: ["packages/ui-kit/src/fetch.ts:1:"],
  },
  "checks/check-raw-buttons.ts": {
    files: {
      "packages/ui-react/src/raw.tsx":
        'export const Raft = () => <button type="button">Sail</button>;\n',
    },
    needles: ["packages/ui-react/src/raw.tsx:1:"],
  },
  "checks/check-root-stores.ts": {
    files: {
      "packages/ui-react/src/static.ts": `${imported}export const draft = () => useChatStore.getState();\n`,
      "packages/ui-react/src/static-view.tsx": `${imported}export const Draft = () => <p>{useChatStore.getState().draft}</p>;\n`,
    },
    needles: ["packages/ui-react/src/static.ts", "packages/ui-react/src/static-view.tsx"],
  },
  "checks/check-layer-direction.ts": {
    files: {
      "packages/ui-react/src/lib/up.ts": upward,
      "packages/ui-react/src/lib/up-view.tsx": upward,
    },
    needles: ["packages/ui-react/src/lib/up.ts:1:", "packages/ui-react/src/lib/up-view.tsx:1:"],
  },
  "checks/check-unused-exports.ts": {
    files: { "packages/ui-server/src/probe.ts": "export const probe = 1;\n" },
    needles: ["packages/ui-server/src/probe.ts:1: `probe`"],
  },
  "checks/check-icon-imports.ts": {
    files: {
      "packages/ui-react/src/raw-icon.tsx":
        'import { Sun } from "lucide-react";\nexport const Dawn = Sun;\n',
    },
    needles: ["packages/ui-react/src/raw-icon.tsx:1:"],
  },
  "checks/check-sqlite-prepare.ts": {
    files: {
      "packages/ui-server/src/ledger.ts":
        'export const crew = (db: { prepare(sql: string): unknown }) => db.prepare("SELECT name FROM crew");\n',
    },
    needles: ["packages/ui-server/src/ledger.ts:1:"],
  },
  "checks/check-sqlite-open.ts": {
    files: {
      "packages/ui-server/src/harbour.ts":
        'import { Database } from "bun:sqlite";\nexport const harbour = () => new Database(":memory:");\n',
    },
    needles: ["packages/ui-server/src/harbour.ts:1:"],
  },
  "checks/check-import-cycles.ts": {
    files: {
      "packages/core/src/ithaca.ts":
        'import { troy } from "./troy";\nexport const ithaca = () => troy;\n',
      "packages/core/src/troy.ts":
        'import { ithaca } from "./ithaca";\nexport const troy = () => ithaca;\n',
    },
    needles: ["packages/core/src/ithaca.ts\n  packages/core/src/troy.ts"],
  },
  // Joined so that this file holds no tmp-path site of its own.
  "checks/check-test-helpers.ts": {
    files: {
      "tests/raft.test.ts": `import { join } from "node:path";\nimport { tmpdir } from "node:os";\nexport const deck = ${["join(tmp", 'dir(), "raft")'].join("")};\n`,
    },
    needles: ["tests/raft.test.ts:3:"],
  },
};
const SUPPORT: Record<string, string> = {
  "packages/core/package.json": JSON.stringify({
    name: "@fixture/core",
    exports: { ".": { bun: "./src/index.ts" } },
  }),
  "packages/core/src/index.ts": "",
  "packages/ui-server/package.json": JSON.stringify({
    name: "@fixture/ui-server",
    exports: { ".": { bun: "./src/index.ts" } },
  }),
  "packages/ui-server/src/index.ts": "",
  "packages/ui-kit/package.json": JSON.stringify({
    name: "@fixture/ui-kit",
    exports: { ".": { bun: "./src/index.ts" } },
  }),
  "packages/ui-kit/src/index.ts": "",
  "packages/ui-react/package.json": JSON.stringify({
    name: "@fixture/ui-react",
    exports: { ".": { bun: "./src/index.ts" } },
  }),
  "packages/ui-react/src/index.ts": "",
  "packages/ui-react/src/components/chat/chat-page.tsx": "export const ChatPage = () => null;\n",
  "packages/core/src/lib/harbour.ts": "export const harbour = 1;\n",
  "packages/ui-react/src/components/icons.ts": 'export { Moon } from "lucide-react";\n',
  "packages/ui-react/src/night.tsx":
    'import { Moon } from "./components/icons";\nexport const Night = Moon;\n',
  "packages/ui-react/src/stores/chat-store.ts":
    'export const useChatStore = Object.assign(() => null, { getState: () => ({ draft: "" }) });\n',
  "packages/module-odyssey/package.json": JSON.stringify({ name: "@fixture/module-odyssey" }),
};

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lint-gates-"));
  for (const [file, text] of Object.entries({
    ...SUPPORT,
    ...Object.fromEntries(Object.values(PLANTED).flatMap((entry) => Object.entries(entry.files))),
  })) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  git(root, "init", "-q");
  git(root, "add", ".");
});
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

/** What the in-process runner prints for `lints`, split by stream, and whether it failed. */
async function inProcess(lints: string[], load?: Parameters<typeof runLints>[2]) {
  const out: string[] = [],
    err: string[] = [];
  const log = console.log,
    error = console.error;
  console.log = (...parts: unknown[]) => {
    out.push(parts.join(" "));
  };
  console.error = (...parts: unknown[]) => {
    err.push(parts.join(" "));
  };
  try {
    return { failed: await runLints(root, lints, load), out, err };
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** What `bun scripts/<gate> <root>` prints on its own. */
function standalone(gate: string) {
  const run = Bun.spawnSync([process.execPath, join(SCRIPTS, gate), root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

test("every AST gate runs in process", () => {
  expect([...IN_PROCESS].sort(), "IN_PROCESS_GATES").toEqual(Object.keys(PLANTED).sort());
});

test.each(Object.keys(PLANTED))(
  "%s: a planted violation fails the aggregate with the standalone text",
  async (gate) => {
    const alone = standalone(gate);
    expect(alone.code, "STANDALONE_FAILS").toBe(1);
    for (const needle of PLANTED[gate]!.needles)
      expect(alone.err, "STANDALONE_REPORTS_THE_PLANTED_VIOLATION").toContain(needle);
    const together = await inProcess([gate]);
    expect(together.failed, "AGGREGATE_FAILS").toBe(true);
    const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
    expect(text(together.out), "AGGREGATE_STDOUT_IS_THE_STANDALONE_STDOUT").toBe(
      `\n== ${gate}\n${alone.out}`,
    );
    expect(text(together.err), "AGGREGATE_STDERR_IS_THE_STANDALONE_STDERR").toBe(alone.err);
  },
  60_000,
);

test("every AST gate in one run, sharing one listing and one parse per file, reports what each standalone gate reports (#5258)", async () => {
  const gates = Object.keys(PLANTED);
  const together = await inProcess(gates);
  expect(together.failed, "AGGREGATE_FAILS").toBe(true);
  const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
  const alone = gates.map(standalone);
  expect(text(together.out), "SHARED_RUN_STDOUT_IS_EVERY_STANDALONE_STDOUT").toBe(
    gates.map((gate, at) => `\n== ${gate}\n${alone[at]!.out}`).join(""),
  );
  expect(text(together.err), "SHARED_RUN_STDERR_IS_EVERY_STANDALONE_STDERR").toBe(
    alone.map((run) => run.err).join(""),
  );
}, 120_000);

describe("one listing and one parse per run (#5258)", () => {
  test("inside a run each root is listed once and each text parsed once per kind; a changed text is parsed again", async () => {
    await withSourceCache(async () => {
      const first = listTree(root);
      first.push("packages/core/src/added-by-a-caller.ts");
      writeFileSync(join(root, "packages/core/src/late.ts"), "export const late = 1;\n");
      try {
        expect(listTree(root), "ONE_LISTING_PER_RUN").not.toContain("packages/core/src/late.ts");
        expect(listTree(root), "CALLERS_CANNOT_CHANGE_THE_SHARED_LISTING").not.toContain(
          "packages/core/src/added-by-a-caller.ts",
        );
      } finally {
        rmSync(join(root, "packages/core/src/late.ts"));
      }
      const ship = parse("ship.ts", "export const oars = 12;\n");
      expect(parse("ship.ts", "export const oars = 12;\n"), "ONE_PARSE_PER_TEXT").toBe(ship);
      expect(parse("ship.ts", "export const oars = 13;\n"), "CHANGED_TEXT_PARSED_AGAIN").not.toBe(
        ship,
      );
    });
  });

  test("a run keeps parses only while their text fits its budget; a changed text gives back its old share (#5321)", async () => {
    await withSourceCache(async () => {
      const head = "export const sea = 1;\n",
        fill = (length: number) => `${head}${" ".repeat(length - head.length)}`;
      const sea = fill(PARSE_CACHE_TEXT_LENGTH),
        kept = parse("sea.ts", sea);
      expect(parse("sea.ts", sea), "KEPT_UP_TO_THE_BUDGET").toBe(kept);
      const oars = "export const oars = 12;\n";
      expect(parse("ship.ts", oars), "NOT_KEPT_PAST_BUDGET").not.toBe(parse("ship.ts", oars));
      expect(parse("sea.ts", `${sea} `), "CHANGED_TEXT_PAST_BUDGET_NOT_KEPT").not.toBe(
        parse("sea.ts", `${sea} `),
      );
      const ship = parse("ship.ts", oars);
      expect(parse("ship.ts", oars), "STALE_PARSE_GIVES_BACK_ITS_SHARE").toBe(ship);
      const rest = fill(PARSE_CACHE_TEXT_LENGTH - oars.length),
        full = parse("sea.ts", rest);
      expect(parse("sea.ts", rest), "FILLS_THE_REST").toBe(full);
      const calm = parse("sea.ts", "export const sea = 2;\n");
      expect(parse("sea.ts", "export const sea = 2;\n"), "CHANGED_TEXT_KEPT").toBe(calm);
      const fleet = parse("fleet.ts", oars);
      expect(parse("fleet.ts", oars), "CHANGED_TEXT_GIVES_BACK_ITS_SHARE").toBe(fleet);
    });
  });

  test("outside a run nothing is kept", () => {
    expect(parse("ship.ts", "export const oars = 12;\n"), "NO_PARSE_KEPT").not.toBe(
      parse("ship.ts", "export const oars = 12;\n"),
    );
    writeFileSync(join(root, "packages/core/src/late.ts"), "export const late = 1;\n");
    try {
      expect(listTree(root), "NO_LISTING_KEPT").toContain("packages/core/src/late.ts");
    } finally {
      rmSync(join(root, "packages/core/src/late.ts"));
    }
  });
});

test("gates in their own processes run beside the in-process ones and print whole, in list order (#5321)", () => {
  // The in-process gate is held for two seconds, long enough for the spawned
  // gates after it to finish, so output printed as it arrives lands out of order.
  const gates = [
    "checks/check-env-access.ts",
    "checks/check-leakage.ts",
    "checks/check-oxfmt.ts",
    "checks/check-ci-workflows.ts",
  ];
  const run = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { runLints } = await import(${JSON.stringify(join(SCRIPTS, "lint.ts"))});
     const held = async path => { await Bun.sleep(2_000); return import(path); };
     process.exit(await runLints(${JSON.stringify(root)}, ${JSON.stringify(gates)}, held) ? 1 : 0);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const alone = gates.map(standalone);
  expect(
    alone.map((gate) => gate.code),
    "STANDALONE_EXIT_CODES",
  ).toEqual([1, 0, 1, 0]);
  expect(run.exitCode, "SPAWNED_FAILURE_FAILS_THE_RUN").toBe(1);
  expect(run.stdout.toString(), "STDOUT_IN_LIST_ORDER").toBe(
    gates.map((gate, at) => `\n== ${gate}\n${alone[at]!.out}`).join(""),
  );
  expect(run.stderr.toString(), "STDERR_IN_LIST_ORDER").toBe(
    alone.map((gate) => gate.err).join(""),
  );
}, 60_000);

test("a gate that throws fails the run without stopping the gates after it", async () => {
  const gates = ["checks/check-env-access.ts", "checks/check-raw-buttons.ts"];
  const result = await inProcess(gates, async (path) =>
    path.endsWith("check-env-access.ts")
      ? {
          lintGate: () => {
            throw new Error("Odysseus lost the chart");
          },
        }
      : import(path),
  );
  expect(result.failed, "THROWING_GATE_FAILS_THE_RUN").toBe(true);
  expect(result.err[0], "THROW_REPORTED").toStartWith(
    "scripts/checks/check-env-access.ts threw: Error: Odysseus lost the chart",
  );
  expect(result.out, "NEXT_GATE_STILL_RUNS").toContain("\n== checks/check-raw-buttons.ts");
  expect(result.err.join("\n"), "NEXT_GATE_STILL_REPORTS").toContain(
    "packages/ui-react/src/raw.tsx:1:",
  );
});

describe("one view of the tree for every gate but leakage (#4674)", () => {
  // Built from pieces so this file itself holds neither a raw invisible character nor a leakage string.
  const zeroWidth = String.fromCharCode(0x200b);
  const deployHost = ["coo", "lify-1"].join("");
  let tree = "";
  beforeAll(() => {
    tree = mkdtempSync(join(tmpdir(), "lint-tree-"));
    const files: Record<string, string> = {
      ".gitignore": "tmp/\n",
      "packages/core/package.json": JSON.stringify({ name: "@fixture/core" }),
      "packages/core/src/index.ts": "export const ithaca = 1;\n",
      "packages/core/src/gone.ts": "export const gone = 1;\n",
      "packages/ui-react/src/lib/gone.ts": "export const gone = 1;\n",
      "evals/voyage/matter.ts": 'import matter from "gray-matter";\nexport const parse = matter;\n',
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(tree, dirname(file)), { recursive: true });
      writeFileSync(join(tree, file), text);
    }
    git(tree, "init", "-q");
    git(tree, "add", ".");
    // Untracked and not ignored; ignored under a package's src/; tracked but deleted in the working tree.
    writeFileSync(
      join(tree, "packages/core/src/untracked.ts"),
      `export const sail = "w${zeroWidth}ind";\n`,
    );
    mkdirSync(join(tree, "packages/core/src/tmp"), { recursive: true });
    writeFileSync(
      join(tree, "packages/core/src/tmp/scratch.ts"),
      `export const home = process.env.HOME;\nexport const host = "${deployHost}";\n`,
    );
    rmSync(join(tree, "packages/core/src/gone.ts"));
    rmSync(join(tree, "packages/ui-react/src/lib/gone.ts"));
  });
  afterAll(() => {
    if (tree) rmSync(tree, { recursive: true, force: true });
  });

  test("an untracked file is checked for invisible characters and an ignored file is scanned by no gate", async () => {
    const { scanRepo } = await import("../checks/check-invisibles");
    expect(
      scanRepo(tree).map((f) => f.file),
      "UNTRACKED_FILE_CHECKED_FOR_INVISIBLES",
    ).toEqual(["packages/core/src/untracked.ts"]);
    const { scanPackages } = await import("../checks/check-env-access");
    expect(
      scanPackages(tree).map((f) => f.file),
      "IGNORED_FILE_NOT_SCANNED_BY_ENV_ACCESS",
    ).toEqual([]);
    const all = await inTree([...IN_PROCESS]);
    expect(
      [...all.out, ...all.err].join("\n"),
      "IGNORED_FILE_NOT_SCANNED_BY_ANY_GATE",
    ).not.toContain("tmp/scratch.ts");
  });

  test("a tracked file deleted in the working tree is skipped without an error by every gate", async () => {
    const { scanRepo } = await import("../checks/check-invisibles");
    expect(() => scanRepo(tree), "INVISIBLES_SKIPS_DELETED").not.toThrow();
    const all = await inTree([...IN_PROCESS]);
    expect([...all.out, ...all.err].join("\n"), "NO_GATE_NAMES_THE_DELETED_FILES").not.toMatch(
      /gone\.ts|threw|ENOENT/,
    );
  });

  test("a direct gray-matter import under evals/ fails the frontmatter gate", async () => {
    const { scanTree } = await import("../checks/check-frontmatter-parse");
    expect(
      scanTree(tree).map((f) => `${f.file}:${f.rule}`),
      "EVALS_SCANNED_FOR_FRONTMATTER",
    ).toEqual(["evals/voyage/matter.ts:1"]);
  });

  test("leakage still walks the whole tree, ignored files included", async () => {
    const { scanTree } = await import("../checks/check-leakage");
    expect(
      scanTree(tree).map((f) => f.file),
      "LEAKAGE_SCANS_IGNORED_FILES",
    ).toContain("packages/core/src/tmp/scratch.ts");
  });

  async function inTree(lints: string[]) {
    const out: string[] = [],
      err: string[] = [];
    const log = console.log,
      error = console.error;
    console.log = (...parts: unknown[]) => {
      out.push(parts.join(" "));
    };
    console.error = (...parts: unknown[]) => {
      err.push(parts.join(" "));
    };
    try {
      await runLints(tree, lints);
      return { out, err };
    } finally {
      console.log = log;
      console.error = error;
    }
  }
});

describe("fast pre-filter and prefix-parse soundness", () => {
  test("AST gates still flag escaped identifiers and string specifiers", async () => {
    const bs = String.fromCharCode(92);
    const { scanSource: scanEnv } = await import("../checks/check-env-access");
    expect(
      scanEnv("packages/core/src/a.ts", `export const v = () => process.${bs}u0065nv.HOME;`).map(
        (f) => f.rule,
      ),
      "ESCAPED_PROCESS_ENV_IDENT",
    ).toEqual([1]);
    expect(
      scanEnv("packages/core/src/a.ts", `export const v = () => process["${bs}x65nv"].HOME;`).map(
        (f) => f.rule,
      ),
      "ESCAPED_PROCESS_ENV_STRING",
    ).toEqual([1]);

    const { scanSource: scanFrontmatter } = await import("../checks/check-frontmatter-parse");
    expect(
      scanFrontmatter(
        "scripts/a.ts",
        `import m from "gray${bs}x2dmatter"; export const x = m;`,
      ).map((f) => f.rule),
      "ESCAPED_GRAY_MATTER",
    ).toEqual([1]);
    expect(
      scanFrontmatter(
        "packages/core/src/a.ts",
        `export const f = (s: string) => s.startsWith("${bs}-" + "--");`,
      ),
      "NON_LITERAL_CONCAT_NOT_FENCE",
    ).toEqual([]);
    expect(
      scanFrontmatter(
        "packages/core/src/a.ts",
        `export const f = (s: string) => s.startsWith("${bs}---");`,
      ).map((f) => f.rule),
      "ESCAPED_FENCE_DETECTED",
    ).toEqual([3]);

    const { scanSource: scanButtons } = await import("../checks/check-raw-buttons");
    expect(
      scanButtons("packages/ui-react/src/a.tsx", `export const A = () => <b${bs}u0075tton />;`).map(
        (f) => f.kind,
      ),
      "ESCAPED_BUTTON_TAG",
    ).toEqual(["missing-marker"]);

    const { scanSource: scanContainment } = await import("../checks/check-inline-containment");
    expect(
      scanContainment(
        "packages/core/src/a.ts",
        `export const f = (r: string, p: string) => p.st${bs}u0061rtsWith(r + "/");`,
      ),
      "ESCAPED_STARTS_WITH",
    ).toHaveLength(1);

    const { scanSource: scanKit } = await import("../checks/check-kit-purity");
    expect(
      scanKit(
        "packages/ui-kit/src/a.ts",
        `import x from "${bs}x7austand"; export const y = x;`,
      ).map((f) => f.rule),
      "ESCAPED_ZUSTAND_IMPORT",
    ).toEqual([1]);

    const { checkLayerDirection } = await import("../checks/check-layer-direction");
    expect(
      checkLayerDirection(
        `import { X } from "../${bs}x63omponents/x"; export const y = X;`,
        "packages/ui-react/src/lib/a.ts",
      ),
      "ESCAPED_UPPER_LAYER_IMPORT",
    ).toHaveLength(1);
  });

  test("prefix import scanning preserves non-leading imports and import attributes", async () => {
    const { leadingImportsEnd } = await import("../lib/source");
    const { checkImportCycles } = await import("../checks/check-import-cycles");
    const nonLeading =
      'const pre = 1;\nimport { later } from "./later.ts";\nexport const x = pre + later;\n';
    expect(leadingImportsEnd(nonLeading), "STOPS_BEFORE_NON_IMPORT").toBe(0);
    const dir = mkdtempSync(join(tmpdir(), "prefix-import-cycles-"));
    try {
      mkdirSync(join(dir, "packages/odysseus/src"), { recursive: true });
      writeFileSync(join(dir, "packages/odysseus/src/a.ts"), nonLeading);
      writeFileSync(
        join(dir, "packages/odysseus/src/later.ts"),
        'import { x } from "./a.ts" with { type: "ts" };\nexport const later = x;\n',
      );
      const report = checkImportCycles(dir, {
        allowlist: [],
        files: ["packages/odysseus/src/a.ts", "packages/odysseus/src/later.ts"],
      });
      expect(report.findings, "NON_LEADING_AND_ATTR_CYCLE_DETECTED").toEqual([
        ["packages/odysseus/src/a.ts", "packages/odysseus/src/later.ts"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sourceAssertions fast callee filter preserves nested and element-access assertions", async () => {
    const { sourceAssertions } = await import("../proof-inventory");
    const info = sourceAssertions(
      [
        'test.each([1, 2])("case %d", (n) => {',
        '  expect(n)["toBe"](n);',
        "  expect.poll(() => n).toBe(n);",
        "});",
      ].join("\n"),
      "sample.test.ts",
    );
    expect(info.scenarios).toEqual([{ line: 1, declaration: "[1, 2]" }]);
    expect(info.assertions).toEqual([2, 3]);
    const direct = sourceAssertions('test.skip("skipped", () => { assert.equal(1, 1); });', "s.ts");
    expect(direct.scenarios).toEqual([{ line: 1, declaration: '"skipped"' }]);
    expect(direct.assertions).toEqual([1]);
  });
});
