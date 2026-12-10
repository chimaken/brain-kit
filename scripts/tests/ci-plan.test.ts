import { git as runGit } from "../../packages/core/tests/git-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  changedFiles,
  determinismTests,
  FAST_TESTS,
  FILE_INPUT_TESTS,
  planChecks,
  planUnitChecks,
  planFromEnvironment,
  workspaces,
  proofSelections,
  TreeView,
  type TreeReader,
  unitShards,
  determinismShards,
  browserDeterminismShards,
  selectBrowserClosures,
  proofCadence,
} from "../ci-plan";
import { unitFiles } from "../ci-proof";
import { listBrowserSpecs } from "../browser-input-closure";
import { watchdogMs } from "../test-deadlines";

import { planPartitions } from "../determinism-plan";
import { FILE_COST_SECONDS } from "../test-shards";

const documentGuards = [
  "tests/docs-paths.test.ts",
  "tests/decision-citations.test.ts",
  "tests/public-docs.test.ts",
];

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-"));
  scratch.push(dir);
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const [name, deps, kind] of [
    ["core", [], "dependencies"],
    ["ui-sdk", ["core"], "optionalDependencies"],
    ["ui-server", ["ui-sdk"], "peerDependencies"],
    ["ui-react", ["ui-sdk"], "devDependencies"],
    ["module-video", [], "dependencies"],
  ] as const)
    write(
      `packages/${name}/package.json`,
      JSON.stringify({
        name: `@fixture/${name}`,
        [kind]: Object.fromEntries(deps.map((dep) => [`@fixture/${dep}`, "*"])),
        files: ["src", "skills"],
      }),
    );
  const repoGit = (...args: string[]) => runGit(dir, "-c", "core.hooksPath=/dev/null", ...args);
  repoGit("init", "-q");
  repoGit("config", "user.name", "Odysseus");
  repoGit("config", "user.email", "odysseus@example.invalid");
  write("packages/core/src/note.ts", "export const note = 1;\n");
  repoGit("add", ".");
  repoGit("commit", "-qm", "fixture base");
  return { dir, write, git: repoGit, base: repoGit("rev-parse", "HEAD") };
}

/** The real planner executable inside a fixture repository whose HEAD changes one core source file. */
function plannerFixture() {
  const f = fixture();
  f.write(
    "scripts/ci-plan.ts",
    readFileSync(join(import.meta.dir, "../ci-plan.ts"), "utf8").replace(
      '"typescript"',
      JSON.stringify(import.meta.resolve("typescript")),
    ),
  );
  for (const name of [
    "browser-input-closure",
    "unit-test-consumers",
    "red-main/red-main-store",
    "red-main/red-main",
    "proof-shards",
    "determinism-plan",
    "browser-determinism-plan",
    "test-shards",
    "lib/git",
  ])
    f.write(
      `scripts/${name}.ts`,
      `export * from ${JSON.stringify(resolve(import.meta.dir, `../${name}.ts`))};\n`,
    );
  f.write("packages/core/src/note.ts", "export const note = 2;\n");
  f.git("add", ".");
  f.git("commit", "-qm", "planner fixture");
  return f;
}

describe("affected CI checks", () => {
  test.each([
    "docs/supported-inputs.md",
    "docs/decisions/provider-history.md",
    "docs/plans/example.md",
    "docs/guides/nested/example.md",
    "README.md",
    "ROADMAP.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
  ])("FILE_INPUT_DOCS selects documentation gates for %s", (path) => {
    const plan = planChecks([path], []);
    expect(plan.tests, "DOCS_PATHS_SELECTED").toContain("tests/docs-paths.test.ts");
    expect(plan.tests, "DECISION_CITATIONS_SELECTED").toContain("tests/decision-citations.test.ts");
    expect(plan.typecheck).toBe(false);
    expect(plan.pack).toBe(false);
    expect(Object.values(plan.local).every((value) => !value)).toBe(true);
    expect(proofSelections(plan).verify, "HOSTED_DOC_GATES_SELECTED").toBe(true);
  });

  test("LEAF_ONLY selects changed package tests, their fast group and file invariants", () => {
    const f = fixture();
    const file = "packages/ui-sdk/tests/independent.test.ts";
    f.write(file, 'import {test} from "bun:test"; test("leaf", () => {});\n');
    f.git("add", ".");
    f.git("commit", "-qm", "leaf test");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.affected, "LEAF_ONLY_OWNERS").toEqual(["ui-sdk"]);
    const tests = [
      ...new Set([...FAST_TESTS["ui-sdk"]!, ...documentGuards, "tests/release-manifest.test.ts"]),
    ].sort();
    expect(plan.unitTests, "LEAF_ONLY_EXACT_FILES").toEqual([...new Set([file, ...tests])].sort());
    expect(plan.tests).toEqual(tests);
    expect(plan.local.fullTests).toBe(true);
    expect(plan.local.browser).toBe(false);
    expect(plan.local.layout).toBe(false);
    expect(plan.local.endurance).toBe(false);
    expect(plan.local.captures).toBe(false);
    expect(plan.local.runtime).toBe(false);
    expect(plan.pack).toBe(false);
  });

  test("small leaf inventories use nonempty bounded unit partitions", () => {
    const plan = planChecks(["package.json"], []);
    expect(unitShards(plan)).toEqual([1, 2, 3, 4]);
    for (let count = 1; count <= 5; count++) {
      plan.unitTests = Array.from({ length: count }, (_, i) => `tests/leaf-${i}.test.ts`);
      expect(unitShards(plan), "NONEMPTY_LEAF_PARTITIONS").toEqual(
        Array.from({ length: Math.min(4, count) }, (_, i) => i + 1),
      );
    }
    plan.unitTests = [];
    expect(() => unitShards(plan)).toThrow("Empty selected unit inventory");
  });

  test("ready confirmation and draft heavy feedback plan eight unit partitions; main and exhaustive runs keep four (#4108)", () => {
    const numbers = (length: number) => Array.from({ length }, (_, i) => i + 1);
    for (const [cadence, cap] of [
      ["confirmation", 8],
      ["feedback-heavy", 8],
      ["integrated", 4],
      ["exhaustive", 4],
      ["draft", 4],
      ["feedback", 4],
      [undefined, 4],
    ] as const) {
      // Complete discovery names no inventory and takes the cadence's cap.
      const plan = { ...planChecks(["package.json"], []), cadence };
      expect(unitShards(plan), `COMPLETE_DISCOVERY_${cadence}`).toEqual(numbers(cap));
      // Fewer files than partitions: one partition per file, never an empty one.
      for (let count = 1; count <= 10; count++) {
        plan.unitTests = Array.from({ length: count }, (_, i) => `tests/leaf-${i}.test.ts`);
        expect(unitShards(plan), `NONEMPTY_${cadence}_${count}`).toEqual(
          numbers(Math.min(cap, count)),
        );
      }
      plan.unitTests = [];
      expect(() => unitShards(plan), `EMPTY_${cadence}`).toThrow("Empty selected unit inventory");
    }
  });

  test("an existing build glob consumes a test and refuses leaf selection", () => {
    const f = fixture();
    const file = "packages/ui-sdk/tests/build-input.test.ts";
    f.write(file, 'test("base", () => {});');
    f.write("packages/ui-sdk/tsconfig.build.json", JSON.stringify({ include: ["tests/**/*.ts"] }));
    f.git("add", ".");
    f.git("commit", "-qm", "compiled base");
    const base = f.git("rev-parse", "HEAD");
    f.write(file, 'test("changed", () => {});');
    f.git("add", ".");
    f.git("commit", "-qm", "compiled edit");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.unitTests, "COMPILED_TEST_RETAINS_FULL_DISCOVERY").toBeUndefined();
    expect(plan.local.browser).toBe(true);
  });

  test("LEAF_REFERENCED falls back when any tracked file names a test", () => {
    const f = fixture();
    const file = "packages/ui-sdk/tests/independent.test.ts";
    f.write(file, 'test("leaf", () => {});\n');
    f.write("docs/test-list.md", "Run independent.test for this guarantee.\n");
    f.git("add", ".");
    f.git("commit", "-qm", "named test");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.unitTests, "LEAF_REFERENCED_RETAINS_FULL_DISCOVERY").toBeUndefined();
    expect(plan.affected).toContain("ui-server");
    expect(plan.local.browser).toBe(true);
  });

  test("leaf exports, helpers, fixtures, deletion and main pushes retain complete selection", () => {
    for (const extra of [
      "export const helper = 1;",
      "helper",
      "fixture",
      "markdown fixture",
      "root markdown fixture",
      "evidence",
      "build",
      "push",
      "delete",
    ]) {
      const f = fixture();
      const file = "packages/ui-sdk/tests/independent.test.ts";
      f.write(file, 'test("leaf", () => {});\n' + (extra.startsWith("export") ? extra : ""));
      f.git("add", ".");
      f.git("commit", "-qm", "test base");
      const base = f.git("rev-parse", "HEAD");
      if (extra === "delete") f.git("rm", file);
      else
        f.write(
          file,
          extra.startsWith("export") ? extra + "\n// changed" : 'test("changed", () => {});',
        );
      if (extra === "root markdown fixture") f.write("tests/fixtures/leaf.md", "fixture");
      if (extra === "evidence") f.write("docs/process/evidence/leaf.json", "{}");
      if (extra === "build")
        f.write(
          "packages/ui-sdk/tsconfig.build.json",
          JSON.stringify({ include: ["tests/**/*.ts"] }),
        );
      if (extra === "markdown fixture")
        f.write("packages/ui-sdk/tests/fixtures/data.md", "fixture");
      if (extra === "helper") f.write("packages/ui-sdk/tests/helper.ts", "const helper = 1;");
      if (extra === "fixture") f.write("packages/ui-sdk/tests/fixtures/data.json", "{}");
      f.git("add", ".");
      f.git("commit", "-qm", "changed test");
      const plan = planFromEnvironment(f.dir, {
        GITHUB_EVENT_NAME: extra === "push" ? "push" : "pull_request",
        BASE_SHA: base,
        BEFORE_SHA: base,
        HEAD_SHA: "HEAD",
      });
      expect(plan.unitTests, extra).toBeUndefined();
      expect(plan.local.browser, extra).toBe(true);
    }
  });

  test("a runtime command's named test retains runtime proof", () => {
    const f = fixture();
    const file = "packages/ui-react/tests/chat-focus-runtime.test.ts";
    f.write(file, 'test("runtime", () => {});');
    f.write(
      "scripts/check-pr.ts",
      'const runtime = "packages/ui-react/tests/chat-focus-runtime.test.ts";',
    );
    f.git("add", ".");
    f.git("commit", "-qm", "runtime base");
    const base = f.git("rev-parse", "HEAD");
    f.write(file, 'test("changed runtime", () => {});');
    f.git("add", ".");
    f.git("commit", "-qm", "runtime change");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.local.runtime, "NAMED_RUNTIME_REMAINS_SELECTED").toBe(true);
    expect(plan.unitTests).toBeUndefined();
  });

  test("real git diff selects optional, peer and dev reverse dependants transitively", () => {
    const f = fixture();
    f.write("packages/core/src/note.ts", "export const note = 2;\n");
    f.git("add", ".");
    f.git("commit", "-qm", "edit core");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.changed).toEqual(["packages/core/src/note.ts"]);
    expect(plan.affected).toEqual(["core", "ui-react", "ui-sdk", "ui-server"]);
    expect(plan.tests.length).toBeGreaterThan(0);
    expect(plan.tests).toContain("packages/ui-sdk/tests/permission-gate.test.ts");
    expect(plan.pack).toBe(true);
    expect(plan.local.browser).toBe(true);
    expect(plan.tests).not.toContain("packages/module-video/tests/module.test.ts");
  });

  test("push checks exactly the previous tip while a PR uses its merge base", () => {
    const f = fixture();
    f.git("checkout", "-qb", "topic");
    f.write("packages/core/src/note.ts", "export const note = 2;\n");
    f.git("add", ".");
    f.git("commit", "-qm", "topic edit");
    const topic = f.git("rev-parse", "HEAD");
    f.git("checkout", "--detach", f.base);
    f.write("packages/module-video/src/video.ts", "export const video = 1;\n");
    f.git("add", ".");
    f.git("commit", "-qm", "base edit");
    const base = f.git("rev-parse", "HEAD");
    expect(changedFiles(f.dir, base, topic, true)).toEqual(["packages/core/src/note.ts"]);
    expect(changedFiles(f.dir, base, topic, false)).toEqual([
      "packages/core/src/note.ts",
      "packages/module-video/src/video.ts",
    ]);
  });

  test("rename/deletion and filenames with spaces cannot hide the former owner", () => {
    const f = fixture();
    f.git("mv", "packages/core/src/note.ts", "packages/module-video/old note.ts");
    f.git("commit", "-qm", "move");
    const files = changedFiles(f.dir, f.base);
    expect(files).toEqual(["packages/core/src/note.ts", "packages/module-video/old note.ts"]);
    expect(planChecks(files, workspaces(f.dir)).affected).toContain("ui-server");
  });

  test("local planning includes committed, staged, unstaged and untracked work", () => {
    const f = fixture();
    f.write("packages/core/src/note.ts", "export const note = 2;\n");
    f.write("packages/module-video/new.ts", "export {};\n");
    expect(changedFiles(f.dir, f.base, "HEAD", true, true)).toEqual([
      "packages/core/src/note.ts",
      "packages/module-video/new.ts",
    ]);
  });

  test("ordinary docs and changeset entries do not buy heavy automatic checks", () => {
    const f = fixture();
    const plan = planChecks(
      ["README.md", "docs/cli.md", ".changeset/odysseus.md"],
      workspaces(f.dir),
    );
    expect(plan.tests).toEqual(
      [...documentGuards, "tests/changeset-gate.test.ts", "tests/release-manifest.test.ts"].sort(),
    );
    expect(plan.typecheck).toBe(false);
    expect(plan.pack).toBe(false);
    expect(Object.values(plan.local)).toEqual([false, false, false, false, false, false]);
  });

  test("package tests and stories require local runtime proof but no packed consumer install", () => {
    const f = fixture();
    const packages = workspaces(f.dir);
    for (const path of [
      "packages/ui-react/tests/slow-runtime.test.ts",
      "packages/ui-react/stories/Note.stories.tsx",
    ]) {
      const plan = planChecks([path], packages);
      expect(plan.local.fullTests).toBe(true);
      expect(plan.local.browser).toBe(true);
      expect(plan.pack).toBe(false);
      expect(plan.typecheck).toBe(true);
    }
    expect(planChecks(["packages/core/skills/capture/SKILL.md"], packages).pack).toBe(true);
  });

  test("global dependency/tooling edits and unknown packages expand checks conservatively", () => {
    const f = fixture();
    for (const path of [
      "bun.lock",
      "scripts/test-network-preload.ts",
      "tsconfig.json",
      "packages/new/src/index.ts",
      ".changeset/config.json",
    ]) {
      const plan = planChecks([path], workspaces(f.dir));
      expect(plan.global).toBe(true);
      expect(plan.affected).toContain("module-video");
      expect(plan.tests).toContain("tests/release-manifest.test.ts");
      expect(plan.pack).toBe(true);
      expect(Object.values(plan.local).every(Boolean)).toBe(true);
    }
  });

  test("fixture Markdown and shipped skills select behavioral checks without unnecessary typechecking", () => {
    const f = fixture();
    for (const path of [
      "packages/core/fixtures/corpus/notes/tide.md",
      "packages/core/skills/capture/SKILL.md",
    ]) {
      const plan = planChecks([path], workspaces(f.dir));
      expect(plan.tests).toContain("packages/core/tests/eval-corpus.test.ts");
      expect(plan.typecheck).toBe(false);
      expect(plan.local.fullTests).toBe(true);
    }
  });

  test("missing or unreachable bases fail rather than reporting an empty selection", () => {
    const f = fixture();
    expect(() => changedFiles(f.dir, "")).toThrow("diff base");
    expect(() => changedFiles(f.dir, "0".repeat(40))).toThrow("diff base");
    expect(() => changedFiles(f.dir, "no-such-commit")).toThrow("Cannot determine");
  });

  test("the executable writes affected job outputs and keeps drafts on cheap gates", async () => {
    const f = plannerFixture();
    for (const draft of ["true", "false"]) {
      const output = join(f.dir, `outputs-${draft}`);
      const plan = join(f.dir, `plan-${draft}.json`);
      const eventPath = join(f.dir, "event.json");
      writeFileSync(
        eventPath,
        JSON.stringify({ action: "ready_for_review", pull_request: { draft: draft === "true" } }),
      );
      const child = Bun.spawn([process.execPath, join(f.dir, "scripts/ci-plan.ts")], {
        cwd: f.dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "pull_request",
          BASE_SHA: f.base,
          HEAD_SHA: "HEAD",
          GITHUB_EVENT_PATH: eventPath,
          PR_DRAFT: draft,
          GITHUB_OUTPUT: output,
          CI_PLAN_PATH: plan,
        },
      });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code, err).toBe(0);
      const expected = proofSelections(JSON.parse(readFileSync(plan, "utf8")), draft === "true");
      expect(readFileSync(output, "utf8")).toBe(
        `unit_shards=${draft === "true" ? "[1,2,3,4]" : "[1,2,3,4,5,6,7,8]"}\ndeterminism_shards=[1]\nbrowser_determinism_shards=[1]\ncadence=${draft === "true" ? "draft" : "confirmation"}\nred_main_oid=\n` +
          Object.entries(expected)
            .map(([name, value]) => `${name}=${value}\n`)
            .join(""),
      );
      expect(expected.unit).toBe(draft === "false");
      // Ready confirmation leaves heavy runtime proof to the squash's main run (hybrid ruling).
      expect(expected.runtime, "CONFIRMATION_DEFERS_RUNTIME").toBe(false);
      expect(JSON.parse(readFileSync(plan, "utf8")).tests.length).toBeGreaterThan(0);
    }
  });

  test("the executable plans eight unit partitions for ready confirmation and draft heavy feedback, four for main and exhaustive runs (#4108)", async () => {
    const f = plannerFixture();
    for (const [label, name, event, extra, cadence, shards] of [
      [
        "ready confirmation",
        "pull_request",
        { action: "ready_for_review", pull_request: { draft: false } },
        { BASE_SHA: f.base },
        "confirmation",
        "[1,2,3,4,5,6,7,8]",
      ],
      [
        "draft heavy feedback",
        "workflow_dispatch",
        { inputs: { pr: "7", head_sha: "a".repeat(40) } },
        { BASE_SHA: f.base, FEEDBACK_PR: "7" },
        "feedback-heavy",
        "[1,2,3,4,5,6,7,8]",
      ],
      [
        "main push",
        "push",
        { before: f.base },
        { BEFORE_SHA: f.base, RED_MAIN_OID: "none" },
        "integrated",
        "[1,2,3,4]",
      ],
      [
        "manual exhaustive run",
        "workflow_dispatch",
        { inputs: null },
        {},
        "exhaustive",
        "[1,2,3,4]",
      ],
      [
        "scheduled exhaustive run",
        "schedule",
        { schedule: "17 3 * * *" },
        {},
        "exhaustive",
        "[1,2,3,4]",
      ],
    ] as const) {
      const output = join(f.dir, `outputs-${label}`),
        eventPath = join(f.dir, "event.json");
      writeFileSync(eventPath, JSON.stringify(event));
      const child = Bun.spawn([process.execPath, join(f.dir, "scripts/ci-plan.ts")], {
        cwd: f.dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          BASE_SHA: "",
          BEFORE_SHA: "",
          FEEDBACK_PR: "",
          RED_MAIN_OID: "",
          PR_DRAFT: "",
          ...extra,
          GITHUB_EVENT_NAME: name,
          HEAD_SHA: "HEAD",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: output,
          CI_PLAN_PATH: join(f.dir, `plan-${label}.json`),
        },
      });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code, `${label}: ${err}`).toBe(0);
      const outputs = Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      expect(outputs.cadence, label).toBe(cadence);
      expect(outputs.unit, `UNIT_SELECTED: ${label}`).toBe("true");
      expect(outputs.unit_shards, `PARTITIONS: ${label}`).toBe(shards);
    }
  });

  test("every curated test exists and no browser/endurance filename joins implicitly", () => {
    const root = resolve(import.meta.dir, "../..");
    const files = [...Object.values(FAST_TESTS).flat(), ...Object.keys(FILE_INPUT_TESTS)];
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      expect(Bun.file(join(root, file)).size, file).toBeGreaterThan(0);
      // This names a manifest-only version guard, not a runtime launch suite.
      if (file.endsWith("/measured-runtime.test.ts")) continue;
      expect(file, file).not.toMatch(/-runtime\.test|\/browser\/|\.visual\.|\.offline\./);
    }
  });
});

describe("file-reading invariant inputs", () => {
  test.each([
    ["docs/extending/README.md", ["tests/seam-list.test.ts"]],
    [
      "docs/integration-contract/package-api.md",
      ["tests/seam-list.test.ts", "packages/ui-sdk/tests/share-target.test.ts"],
    ],
    ["docs/integration-contract/frontmatter.md", ["tests/brain-db-contract.test.ts"]],
    [
      "docs/integration-contract/diagram-spec-v1.schema.json",
      ["packages/module-diagrams/tests/spec.test.ts"],
    ],
    [
      "docs/decisions/voice-permission.md",
      ["packages/ui-backend-claude/tests/voice-posture.test.ts"],
    ],
    ["docs/modules.md", ["packages/module-diagrams/tests/module.test.ts"]],
    ["docs/process/feature-captures.md", ["tests/feature-capture-catalogue.test.ts"]],
    [
      "docs/process/evidence/test-wait-review-partition.json",
      ["tests/test-wait-review-partition.test.ts"],
    ],
    ["README.md", ["tests/release-manifest.test.ts"]],
    ["ROADMAP.md", ["tests/release-manifest.test.ts"]],
    ["CONTRIBUTING.md", ["tests/release-manifest.test.ts"]],
    [
      ".agents/skills/release/SKILL.md",
      ["tests/release-manifest.test.ts", "tests/public-docs.test.ts"],
    ],
    [
      ".changeset/raft-repair.md",
      [
        "tests/release-manifest.test.ts",
        "tests/changeset-gate.test.ts",
        "tests/public-docs.test.ts",
      ],
    ],
    ["packages/ui-server/README.md", ["tests/env-parity.test.ts", "tests/public-docs.test.ts"]],
    ["packages/core/CONTRACT.md", ["packages/core/tests/skills-index-emitters.test.ts"]],
    [
      "packages/core/skills/audit/SKILL.md",
      [
        "tests/shipped-skills-lint.test.ts",
        "tests/manual-only-skills.test.ts",
        "packages/core/tests/skills-shipped-lint.test.ts",
        "packages/core/tests/skills-installation.test.ts",
      ],
    ],
    [
      "packages/core/skills/audit/agents/openai.yaml",
      [
        "tests/shipped-skills-lint.test.ts",
        "tests/manual-only-skills.test.ts",
        "packages/core/tests/skills-shipped-lint.test.ts",
      ],
    ],
    ["packages/core/skills/brain-init/SKILL.md", ["packages/core/tests/cli-onboarding.test.ts"]],
    ["packages/core/skills/content-hygiene/SKILL.md", ["packages/core/tests/hygiene.test.ts"]],
    ["packages/core/skills/share/SKILL.md", ["packages/module-video/tests/module.test.ts"]],
    [
      "packages/module-jobs/skills/research-opportunity/SKILL.md",
      [
        "packages/module-jobs/tests/module.test.ts",
        "packages/module-jobs/tests/skill-paths.test.ts",
        "packages/module-jobs/tests/pipeline.test.ts",
      ],
    ],
    [
      "packages/module-speaking/skills/new-submission/agents/openai.yaml",
      ["packages/module-speaking/tests/module.test.ts", "tests/manual-only-skills.test.ts"],
    ],
    [
      "packages/module-images/skills/image-gen/SKILL.md",
      ["packages/module-images/tests/module.test.ts"],
    ],
    ["packages/module-video/skills/watch/SKILL.md", ["packages/module-video/tests/module.test.ts"]],
    [
      "packages/module-diagrams/skills/diagram/references/type-tree.md",
      ["packages/module-diagrams/tests/skill.test.ts"],
    ],
    ["packages/module-diagrams/UPSTREAM.md", ["packages/module-diagrams/tests/module.test.ts"]],
    ["packages/module-diagrams/upstream.json", ["packages/module-diagrams/tests/module.test.ts"]],
    [
      "packages/ui-react/package.json",
      ["tests/build-references.test.ts", "tests/bin-modes.test.ts"],
    ],
    ["packages/ui-react/tsconfig.build.json", ["tests/build-references.test.ts"]],
    [
      "packages/ui-react/tsconfig.check.json",
      ["tests/build-references.test.ts", "tests/typecheck-coverage.test.ts"],
    ],
    ["tsconfig/ui.json", ["tests/build-references.test.ts", "tests/typecheck-coverage.test.ts"]],
    [
      "scripts/typecheck.ts",
      ["tests/build-references.test.ts", "tests/typecheck-coverage.test.ts"],
    ],
    ["packages/core/src/lib/registry.ts", ["tests/build-references.test.ts"]],
    [
      "packages/ui-sdk/src/types.ts",
      ["tests/seam-list.test.ts", "tests/env-parity.test.ts", "tests/public-docs.test.ts"],
    ],
    ["api-report/ui-server.txt", ["tests/env-parity.test.ts"]],
    [
      ".github/workflows/ci.yml",
      [
        "scripts/tests/ci-workflows.test.ts",
        "tests/lockfile.test.ts",
        "scripts/tests/candidate-admission.test.ts",
        "scripts/tests/integration-proof.test.ts",
      ],
    ],
    [".github/workflows/project-sync.yml", ["scripts/tests/project-sync-main.test.ts"]],
    [".github/workflows/ci-timings.yml", ["scripts/tests/ci-timings.test.ts"]],
  ] as const)("selects file consumers of %s", (path, tests) => {
    const plan = planChecks([path], []);
    for (const test of tests) expect(plan.tests, `${path} → ${test}`).toContain(test);
    expect(plan.tests).toEqual([...new Set(plan.tests)].sort());
  });

  test("new, renamed and deleted arbitrary citation targets keep both documentation guards", () => {
    const f = fixture();
    f.write("packages/core/assets/old.svg", "<svg/>\n");
    f.git("add", ".");
    f.git("commit", "-qm", "cited target");
    const base = f.git("rev-parse", "HEAD");
    f.git("mv", "packages/core/assets/old.svg", "packages/core/assets/new.svg");
    f.git("commit", "-qm", "move cited target");
    const paths = changedFiles(f.dir, base);
    expect(paths).toEqual(["packages/core/assets/new.svg", "packages/core/assets/old.svg"]);
    for (const path of paths) {
      const plan = planChecks([path], workspaces(f.dir));
      expect(plan.tests).toContain("tests/docs-paths.test.ts");
      expect(plan.tests).toContain("tests/decision-citations.test.ts");
    }
  });

  test("independent test plus docs preserves the leaf and adds cross-package file consumers", () => {
    const f = fixture(),
      leaf = "packages/ui-sdk/tests/independent.test.ts";
    f.write(leaf, 'test("leaf", () => {});\n');
    f.write("docs/modules.md", "# Modules\n");
    f.git("add", ".");
    f.git("commit", "-qm", "leaf and docs");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.affected).toEqual(["ui-sdk"]);
    expect(plan.unitTests).toContain(leaf);
    expect(plan.unitTests).toContain("packages/module-diagrams/tests/module.test.ts");
    for (const test of FAST_TESTS["ui-sdk"]!) expect(plan.unitTests).toContain(test);
    for (const test of documentGuards) expect(plan.unitTests).toContain(test);
    expect(plan.local).toEqual({
      fullTests: true,
      browser: false,
      layout: false,
      captures: false,
      runtime: false,
      endurance: false,
    });
    expect(plan.pack).toBe(false);
  });

  test("hosted unit mapping preserves manifest floor, scopes root tests, and adds outside-package file readers", () => {
    const f = fixture(),
      source = "packages/core/src/note.ts",
      doc = "docs/modules.md";
    f.write(doc, "# Module renderers\n");
    f.write(
      "packages/module-diagrams/package.json",
      JSON.stringify({ name: "@fixture/module-diagrams", files: ["src"] }),
    );
    for (const file of [
      "tests/root.test.ts",
      "packages/core/tests/owner.test.ts",
      "packages/ui-sdk/tests/owner.test.ts",
      "packages/module-diagrams/tests/module.test.ts",
    ])
      f.write(file, 'test("owner", () => {});\n');
    f.write("tests/core-ref.test.ts", 'test("ref", () => { void "@fixture/core"; });\n');
    f.git("add", ".");
    const packages = workspaces(f.dir),
      before = planUnitChecks([source], packages, f.dir);
    const after = planUnitChecks([source, doc], packages, f.dir);
    expect(after.unitTests).toContain("packages/module-diagrams/tests/module.test.ts");
    const floor = before.unitTests ?? [
      "tests/core-ref.test.ts",
      "packages/core/tests/owner.test.ts",
      "packages/ui-sdk/tests/owner.test.ts",
    ];
    for (const file of floor)
      expect(after.unitTests, "HOSTED_UNIT_FLOOR_PRESERVED").toContain(file);
    expect(after.unitTests).toContain("tests/core-ref.test.ts");
    expect(after.unitTests).not.toContain("tests/root.test.ts");
    expect(after.unitTests).toContain("packages/ui-sdk/tests/owner.test.ts");
    expect(after.affected).toEqual(before.affected);
    expect(after.local).toEqual(before.local);
    expect(after.pack).toBe(before.pack);
    expect(after.global).toBe(before.global);
  });

  test("workflows and changeset configuration retain global exhaustive hosted categories", () => {
    const f = fixture(),
      packages = workspaces(f.dir);
    for (const path of [
      ".github/workflows/ci.yml",
      ".github/workflows/project-sync.yml",
      ".github/workflows/new.yml",
      ".changeset/config.json",
    ]) {
      const plan = planUnitChecks([path], packages, f.dir);
      expect(plan.global, path).toBe(true);
      expect(plan.unitTests, path).toBeUndefined();
      expect(plan.affected).toEqual(packages.map((pkg) => pkg.dir).sort());
      expect(Object.values(plan.local).every(Boolean), path).toBe(true);
      const { determinism, browser_determinism, ...selections } = proofSelections(plan);
      expect([determinism, browser_determinism], path).toEqual([false, false]);
      expect(Object.values(selections).every(Boolean), path).toBe(true);
      expect(plan.pack).toBe(true);
      expect(plan.typecheck).toBe(true);
    }
  });
});

describe("root changes plan global proof on pull requests (#4670 Option B)", () => {
  test.each([
    "scripts/captures/x.ts",
    "tests/helpers/tide.ts",
    "experiments/probe.ts",
    "website/src/pages/index.astro",
  ] as const)("changed %s plans global with reason 'root change' on a pull request", (path) => {
    const f = fixture();
    f.write(path, "// root change\n");
    f.git("add", ".");
    f.git("commit", "-qm", `edit ${path}`);
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.global, `ROOT_CHANGE_GLOBAL:${path}`).toBe(true);
    expect(plan.reason, `ROOT_CHANGE_REASON:${path}`).toBe("root change");
    expect(plan.unitTests).toBeUndefined();
    expect(plan.affected).toEqual(
      workspaces(f.dir)
        .map((pkg) => pkg.dir)
        .sort(),
    );
    expect(plan.pack).toBe(true);
    expect(plan.typecheck).toBe(true);
    expect(Object.values(plan.local).every(Boolean)).toBe(true);
  });

  test("an independent root test leaf still selects only itself on a PR while main pushes plan global", () => {
    const f = fixture();
    const leaf = "tests/owned.test.ts";
    f.write(leaf, 'import { test } from "bun:test"; test("owned", () => {});\n');
    f.git("add", ".");
    f.git("commit", "-qm", "root leaf test");
    const env = { BASE_SHA: f.base, BEFORE_SHA: f.base, HEAD_SHA: "HEAD" };
    const pr = planFromEnvironment(f.dir, { ...env, GITHUB_EVENT_NAME: "pull_request" });
    expect(pr.global, "INDEPENDENT_ROOT_LEAF_STAYS_NARROW").toBe(false);
    expect(pr.reason).toBeUndefined();
    expect(pr.unitTests).toContain(leaf);
    expect(pr.local).toEqual({
      fullTests: true,
      browser: false,
      layout: false,
      captures: false,
      runtime: false,
      endurance: false,
    });
    expect(pr.pack).toBe(false);

    const push = planFromEnvironment(f.dir, { ...env, GITHUB_EVENT_NAME: "push" });
    expect(push.global, "MAIN_PUSH_ROOT_LEAF_GLOBAL").toBe(true);
    expect(push.reason).toBe("root change");
  });

  test("a root change combined with package code plans global with reason 'root change'", () => {
    const f = fixture();
    f.write("tests/owned.test.ts", "// owned\n");
    f.git("add", ".");
    const plan = planChecks(
      ["tests/owned.test.ts", "packages/core/src/note.ts"],
      workspaces(f.dir),
      f.dir,
    );
    expect(plan.global).toBe(true);
    expect(plan.reason).toBe("root change");
    expect(plan.unitTests).toBeUndefined();
    expect(plan.affected).toContain("ui-server");
  });
});

describe("the tooling test root (#5258)", () => {
  /** A product test, a root product invariant and a tooling test that imports the same package source. */
  function toolingFixture() {
    const f = fixture();
    f.write(
      "packages/core/tests/note.test.ts",
      'import { test } from "bun:test"; import { note } from "../src/note"; test("note", () => void note);\n',
    );
    f.write(
      "tests/invariant.test.ts",
      'import { test } from "bun:test"; test("invariant", () => {});\n',
    );
    f.write(
      "scripts/tests/planner.test.ts",
      'import { test } from "bun:test"; import { note } from "../../packages/core/src/note"; test("planner", () => void note);\n',
    );
    f.git("add", ".");
    f.git("commit", "-qm", "tooling fixture");
    return f;
  }

  test("a single-package change leaves the tooling root out, even a tooling test that imports the changed source", () => {
    const f = toolingFixture();
    const plan = planUnitChecks(["packages/core/src/note.ts"], workspaces(f.dir), f.dir);
    expect(plan.global).toBe(false);
    const files = unitFiles(plan, f.dir);
    expect(files, "PACKAGE_PROOF_KEPT").toContain("packages/core/tests/note.test.ts");
    expect(
      files.filter((file) => file.startsWith("scripts/tests/")),
      "TOOLING_ROOT_NOT_ON_PACKAGE_CHANGE",
    ).toEqual([]);
  });

  test.each([
    "scripts/ci-plan.ts",
    ".github/workflows/ci.yml",
    ".github/actions/setup/action.yml",
    "tsconfig.json",
    "bunfig.toml",
    "package.json",
  ])("a change to %s plans global proof that runs the tooling root", (path) => {
    const f = toolingFixture();
    const plan = planChecks([path], workspaces(f.dir));
    expect(plan.global, `GLOBAL:${path}`).toBe(true);
    expect(unitFiles(plan, f.dir), `TOOLING_ROOT_RUNS:${path}`).toContain(
      "scripts/tests/planner.test.ts",
    );
    expect(unitFiles(plan, f.dir)).toContain("tests/invariant.test.ts");
  });

  test("a changed tooling test alone is a leaf: it runs, and repeats under load, without global proof", () => {
    const f = toolingFixture();
    const leaf = "scripts/tests/planner.test.ts";
    const plan = planUnitChecks([leaf], workspaces(f.dir), f.dir);
    expect(plan.global, "TOOLING_LEAF_STAYS_NARROW").toBe(false);
    expect(plan.unitTests).toContain(leaf);
    expect(determinismTests(f.dir, [leaf]), "TOOLING_LEAF_REPEATS").toEqual([leaf]);
  });
});

/** Counts every content read and every decode a plan makes through its one view of the tree (#4669). */
function countingReader(root: string) {
  const reads = new Map<string, number>(),
    decoded = new Set<string>();
  const count = (path: string) => {
    const relativePath = path.slice(root.length + 1);
    reads.set(relativePath, (reads.get(relativePath) ?? 0) + 1);
    return relativePath;
  };
  let current = "";
  const reader: TreeReader = {
    readFile: (path) => {
      current = count(path);
      return readFileSync(path);
    },
    readlink: (path) => {
      count(path);
      return readlinkSync(path);
    },
    decode: (bytes) => {
      decoded.add(current);
      return bytes.toString("utf8");
    },
  };
  return { reads, decoded, view: () => new TreeView(root, reader) };
}

describe("one view of the tree per plan (#4669)", () => {
  test("a plan of three changed tests reads each file's content at most once and never decodes a file with a NUL byte", () => {
    const f = fixture(),
      changed = ["tests/first.test.ts", "tests/second.test.ts", "tests/third.test.ts"];
    for (const path of changed) f.write(path, 'test("independent", () => {});\n');
    for (let index = 0; index < 20; index++)
      f.write(`tests/helpers/helper-${index}.ts`, `export const helper${index} = ${index};\n`);
    mkdirSync(join(f.dir, "tests/fixtures"), { recursive: true });
    writeFileSync(
      join(f.dir, "tests/fixtures/image.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0x41]),
    );
    f.git("add", ".");
    const independent = countingReader(f.dir);
    expect(
      planChecks(changed, workspaces(f.dir), f.dir, true, () => [], independent.view()).unitTests,
      "THREE_INDEPENDENT_LEAVES",
    ).toEqual(expect.arrayContaining(changed));
    const tracked = f.git("ls-files").split("\n");
    // One pass over the tree serves all three candidates: every tracked file is read, none twice.
    expect(Object.fromEntries(independent.reads), "EVERY_TRACKED_CONTENT_READ_ONCE").toEqual(
      Object.fromEntries(tracked.map((path) => [path, 1])),
    );
    expect(independent.decoded.has("tests/fixtures/image.bin"), "NUL_FILE_NOT_DECODED").toBe(false);

    // A binary file naming the second candidate refuses the leaf shortcut; the fallback plans global ("root change") without re-reading or decoding it.
    writeFileSync(
      join(f.dir, "tests/fixtures/image.bin"),
      Buffer.concat([Buffer.from([0x89, 0, 0xff]), Buffer.from("second.test"), Buffer.from([0])]),
    );
    const referred = countingReader(f.dir);
    const plan = planChecks(changed, workspaces(f.dir), f.dir, true, () => [], referred.view());
    expect(plan.global, "REFERRED_ROOT_LEAVES_PLAN_GLOBAL").toBe(true);
    expect(plan.reason).toBe("root change");
    expect(
      [...referred.reads].filter(([, count]) => count > 1),
      "NO_CONTENT_READ_TWICE",
    ).toEqual([]);
    expect(referred.decoded.has("tests/fixtures/image.bin"), "NUL_FILE_NOT_DECODED").toBe(false);
  });

  test("browser closures and unit-import discovery share the plan TreeView without reading any file twice (#5066)", () => {
    const f = fixture();
    f.write(
      "packages/ui-kit/package.json",
      JSON.stringify({ name: "@fixture/ui-kit", files: ["src"] }),
    );
    f.write("packages/ui-kit/src/shared.ts", "export const shared = 1;\n");
    f.write("packages/ui-kit/src/styles.css", ":root { --ink: black; }\n");
    f.write("packages/ui-react/src/styles.css", ":root { --sea: blue; }\n");
    f.write(
      "packages/ui-kit/tests/unit.test.ts",
      'import { shared } from "../src/shared"; test("u", () => { void shared; });\n',
    );
    f.write(
      "packages/ui-kit/tests/visual/sails.visual.tsx",
      'import "../../src/shared"; import "../../src/styles.css";\n',
    );
    f.write("packages/ui-kit/tests/proof-inputs.json", "[]\n");
    f.write("scripts/css-proof-inputs.json", "[]\n");
    f.write("scripts/captures/proof-inputs.json", "[]\n");
    f.write("scripts/capture.ts", 'import "./captures/run.js";\n');
    f.write("scripts/captures/run.ts", "export const run = 1;\n");
    f.write("docs/process/feature-captures.md", "# Captures\n");
    for (const cfg of [
      "packages/ui-kit/vitest.config.ts",
      "packages/ui-kit/vite.config.ts",
      "packages/ui-kit/.storybook/main.ts",
      "packages/ui-kit/.storybook/preview.ts",
    ]) {
      f.write(cfg, "export {};\n");
    }
    f.write("tests/root-ref.test.ts", 'test("ref", () => { void "@fixture/ui-kit"; });\n');
    f.write("tests/root-leaf.test.ts", 'test("leaf", () => {});\n');
    f.git("add", ".");

    const pkgs = workspaces(f.dir);
    const specs = () => [
      { project: "visual", file: "packages/ui-kit/tests/visual/sails.visual.tsx" },
    ];

    // Single package-code plan: unit-import graph, root-test closure and all 4 browser closures share the plan's TreeView.
    const single = countingReader(f.dir);
    const pkgPlan = planChecks(
      ["packages/ui-kit/src/shared.ts"],
      pkgs,
      f.dir,
      true,
      specs,
      single.view(),
    );
    expect(pkgPlan.global).toBe(false);
    expect(pkgPlan.local.browser, "SHARED_BROWSER_CLOSURE_SELECTS_BROWSER").toBe(true);
    expect(pkgPlan.unitTests, "SHARED_UNIT_IMPORT_SELECTS_UNIT_TEST").toContain(
      "packages/ui-kit/tests/unit.test.ts",
    );
    expect(pkgPlan.unitTests, "SHARED_ROOT_CLOSURE_SELECTS_ROOT_REF").toContain(
      "tests/root-ref.test.ts",
    );
    expect(
      single.reads.get("packages/ui-kit/src/shared.ts"),
      "SHARED_SOURCE_READ_ONCE_VIA_TREEVIEW",
    ).toBe(1);
    expect(
      single.reads.get("packages/ui-kit/tests/unit.test.ts"),
      "UNIT_TEST_READ_ONCE_VIA_TREEVIEW",
    ).toBe(1);
    expect(single.reads.get("packages/ui-kit/src/styles.css"), "CSS_READ_ONCE_VIA_TREEVIEW").toBe(
      1,
    );
    expect(
      single.reads.get("scripts/css-proof-inputs.json"),
      "CSS_MANIFEST_READ_ONCE_VIA_TREEVIEW",
    ).toBe(1);
    expect(
      single.reads.get("tests/root-ref.test.ts"),
      "ROOT_REF_READ_ONCE_ACROSS_BOTH_UNIT_PASSES",
    ).toBe(1);
    expect(
      [...single.reads].filter(([, count]) => count > 1),
      "NO_PATH_READ_TWICE_IN_PACKAGE_PLAN",
    ).toEqual([]);

    // Sharing one TreeView across a root-file leaf plan and a package-code plan also reads no path twice.
    const shared = countingReader(f.dir),
      sharedView = shared.view();
    const leafPlan = planChecks(["tests/root-leaf.test.ts"], pkgs, f.dir, true, specs, sharedView);
    expect(leafPlan.global).toBe(false);
    const secondPlan = planChecks(
      ["packages/ui-kit/src/shared.ts"],
      pkgs,
      f.dir,
      true,
      specs,
      sharedView,
    );
    expect(secondPlan.global).toBe(false);
    expect(
      [...shared.reads].filter(([, count]) => count > 1),
      "NO_PATH_READ_TWICE_ACROSS_ROOT_AND_PACKAGE_PLANS",
    ).toEqual([]);
  });

  test("shared TreeView preserves browser-closure and unit-import refusals for symlinks, escapes and unreadable files (#5066)", async () => {
    const { discoverBrowserClosures } = await import("../browser-input-closure");
    const { discoverUnitImports } = await import("../unit-test-consumers");
    const f = fixture(),
      outside = fixture();
    f.write(
      "packages/ui-kit/package.json",
      JSON.stringify({ name: "@fixture/ui-kit", files: ["src"] }),
    );
    f.write("packages/ui-kit/src/target.ts", "export const ok = 1;\n");
    symlinkSync("target.ts", join(f.dir, "packages/ui-kit/src/alias.ts"));
    f.write("packages/ui-kit/src/styles.css", ":root {}\n");
    f.write("packages/ui-react/src/styles.css", ":root {}\n");
    f.write("packages/ui-kit/tests/unit.test.ts", 'import "../src/alias.ts";\n');
    f.write("packages/ui-kit/tests/visual/sails.visual.tsx", 'import "../../src/alias.ts";\n');
    f.write("packages/ui-kit/tests/proof-inputs.json", "[]\n");
    f.write("scripts/css-proof-inputs.json", "[]\n");
    f.write("scripts/captures/proof-inputs.json", "[]\n");
    f.write("scripts/capture.ts", "export {};\n");
    f.write("scripts/captures/run.ts", "export {};\n");
    f.write("docs/process/feature-captures.md", "# Captures\n");
    for (const cfg of [
      "packages/ui-kit/vitest.config.ts",
      "packages/ui-kit/vite.config.ts",
      "packages/ui-kit/.storybook/main.ts",
      "packages/ui-kit/.storybook/preview.ts",
    ]) {
      f.write(cfg, "export {};\n");
    }
    symlinkSync(
      join(outside.dir, "packages/core/src/note.ts"),
      join(f.dir, "packages/ui-kit/src/escape.ts"),
    );
    f.write("packages/ui-kit/tests/escape.test.ts", 'import "../src/escape.ts";\n');
    const outsideRel = `../../../../${outside.dir.split("/").at(-1)}/packages/core/src/note.ts`;
    f.write(
      "packages/ui-kit/tests/relative-escape.test.ts",
      `import ${JSON.stringify(outsideRel)};\n`,
    );
    f.write("packages/ui-kit/src/unreadable.ts", "export const secret = 1;\n");
    f.write("packages/ui-kit/tests/unreadable.test.ts", 'import "../src/unreadable.ts";\n');
    f.git("add", ".");

    const view = new TreeView(f.dir);
    // Pre-populate the TreeView before chmod/walk so cached bytes can never mask a refusal.
    view.content("packages/ui-kit/src/unreadable.ts");
    chmodSync(join(f.dir, "packages/ui-kit/src/unreadable.ts"), 0);
    try {
      const specs = () => [
        { project: "visual", file: "packages/ui-kit/tests/visual/sails.visual.tsx" },
        { project: "ui-react-layout", file: "packages/ui-kit/src/unreadable.ts" },
        { project: "ui-react-endurance", file: "packages/ui-kit/tests/relative-escape.test.ts" },
      ];
      const closures = discoverBrowserClosures(f.dir, specs, view);
      expect(closures.browser.unresolved, "BROWSER_REFUSES_SYMLINK_WITH_TREEVIEW").toContain(
        "Unsupported symbolic input: packages/ui-kit/src/alias.ts",
      );
      expect(closures.layout.unresolved, "BROWSER_REFUSES_UNREADABLE_WITH_TREEVIEW").toContain(
        "Unreadable input: packages/ui-kit/src/unreadable.ts",
      );
      expect(
        closures.endurance.unresolved.some((r) => /External|Unresolved|escapes/.test(r)),
        "BROWSER_REFUSES_ESCAPE_WITH_TREEVIEW",
      ).toBe(true);

      const graph = discoverUnitImports(f.dir, [], view);
      expect(
        graph.unresolved.get("packages/ui-kit/src/alias.ts"),
        "UNIT_REFUSES_SYMLINK_WITH_TREEVIEW",
      ).toContain("Unsupported, unreadable or symbolic input");
      expect(
        graph.unresolved.get("packages/ui-kit/src/escape.ts"),
        "UNIT_REFUSES_ESCAPING_SYMLINK_WITH_TREEVIEW",
      ).toContain("Unsupported, unreadable or symbolic input");
      expect(
        graph.unresolved.get("packages/ui-kit/src/unreadable.ts"),
        "UNIT_REFUSES_UNREADABLE_WITH_TREEVIEW",
      ).toContain("Unsupported, unreadable or symbolic input");
      expect(
        graph.unresolved
          .get("packages/ui-kit/tests/relative-escape.test.ts")
          ?.some((r) => /External|Unresolved/.test(r)),
        "UNIT_REFUSES_RELATIVE_ESCAPE_WITH_TREEVIEW",
      ).toBe(true);
    } finally {
      chmodSync(join(f.dir, "packages/ui-kit/src/unreadable.ts"), 0o644);
    }
  });
});

test("category closure selection preserves full commands and independent exhaustive cadence", () => {
  const packages = [{ dir: "ui-server", name: "fixture", dependencies: [], files: ["src"] }];
  const changed = ["packages/ui-server/src/unrelated.ts"];
  const broad = planChecks(changed, packages);
  const closed = { files: ["packages/ui-server/src/reached.ts"], unresolved: [] };
  const closures = {
    browser: closed,
    layout: closed,
    endurance: closed,
    captures: { files: changed, unresolved: [] },
  };
  const selected = selectBrowserClosures(broad, closures);
  expect(selected.local.browser).toBe(false);
  expect(selected.local.layout).toBe(false);
  expect(selected.local.endurance).toBe(false);
  expect(selected.local.captures).toBe(true);
  expect(selected.tests).toEqual(broad.tests);
  expect(selected.local.fullTests).toBe(broad.local.fullTests);
  expect(selected.local.runtime).toBe(broad.local.runtime);
  expect(proofSelections(selected).captures).toBe(true);
  for (const event of ["schedule", "workflow_dispatch"]) {
    const exhaustive = selectBrowserClosures(planChecks(["package.json"], packages), closures);
    exhaustive.cadence = proofCadence({ GITHUB_EVENT_NAME: event }, {});
    expect(exhaustive.cadence).toBe("exhaustive");
    for (const category of ["browser", "layout", "endurance", "captures"] as const)
      expect(proofSelections(exhaustive)[category]).toBe(true);
  }
  const integrated = { ...selected, cadence: proofCadence({ GITHUB_EVENT_NAME: "push" }, {}) };
  expect(integrated.cadence).toBe("integrated");
  expect(proofSelections(integrated).browser).toBe(false);
  expect(proofSelections(integrated).captures).toBe(true);
});

test("browser closure composition preserves exact consumer inventories and bounded unit shards", () => {
  const base = planChecks(
    ["packages/ui-server/src/unrelated.ts"],
    [{ dir: "ui-server", name: "fixture", dependencies: [], files: ["src"] }],
  );
  const unitTests = ["tests/owned.test.ts"];
  const plan = { ...base, unitTests };
  const closed = { files: [], unresolved: [] };
  const selected = selectBrowserClosures(plan, {
    browser: closed,
    layout: closed,
    endurance: closed,
    captures: closed,
  });
  expect(selected.unitTests).toBe(unitTests);
  expect(selected.tests).toEqual(plan.tests);
  expect(unitShards(selected)).toEqual([1]);
  expect(
    unitShards(
      selectBrowserClosures(base, {
        browser: closed,
        layout: closed,
        endurance: closed,
        captures: closed,
      }),
    ),
  ).toEqual([1, 2, 3, 4]);
  expect(selected.local.runtime).toBe(plan.local.runtime);
});

test("feedback-heavy cadence selects a changed ui-server file's heavy categories; draft selects none (#3272)", () => {
  const f = fixture();
  f.write("packages/ui-server/src/route.ts", "export const route = 1;\n");
  f.git("add", ".");
  f.git("commit", "-qm", "ui-server change");
  const env = { BASE_SHA: f.base, HEAD_SHA: "HEAD", FEEDBACK_PR: "7" };
  const dispatch = { inputs: { pr: "7", head_sha: "a".repeat(40) } };
  const plan = planFromEnvironment(f.dir, { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" });
  expect(plan.global, "FEEDBACK_PLANS_THE_PR_NOT_EXHAUSTIVE").toBe(false);
  expect(plan.changed).toEqual(["packages/ui-server/src/route.ts"]);
  plan.cadence = proofCadence({ GITHUB_EVENT_NAME: "workflow_dispatch" }, dispatch);
  expect(plan.cadence).toBe("feedback-heavy");
  const heavy = proofSelections(plan);
  for (const category of [
    "unit",
    "runtime",
    "runtime_host",
    "browser",
    "layout",
    "captures",
    "endurance",
  ])
    expect(heavy[category], `FEEDBACK_HEAVY_${category}`).toBe(true);
  const draft = { ...plan, cadence: "draft" as const };
  expect(Object.values(proofSelections(draft)).some(Boolean), "DRAFT_STAYS_CHEAP").toBe(false);
});

describe("changed Bun test files repeat under load before merge (#4109)", () => {
  const passing = 'import { test } from "bun:test";\ntest("holds", () => {});\n';
  const cadences = [
    "draft",
    "feedback",
    "confirmation",
    "feedback-heavy",
    "integrated",
    "exhaustive",
  ] as const;

  test("a pull request that adds or modifies a Bun test file selects the job at every pull-request cadence, drafts included", () => {
    const f = fixture();
    f.write("packages/core/tests/modified.test.ts", passing);
    f.write("packages/core/tests/deleted.test.ts", passing);
    f.git("add", ".");
    f.git("commit", "-qm", "tests to change");
    const base = f.git("rev-parse", "HEAD");
    f.write("packages/core/tests/modified.test.ts", passing + "// changed\n");
    f.write("tests/added.test.ts", passing);
    f.write("packages/core/tests/sails.layout.tsx", "export {};\n");
    f.write("experiments/judge.test.ts", passing);
    f.write("packages/core/node_modules/dep/dep.test.ts", passing);
    f.write("packages/core/tests/helper.ts", "export {};\n");
    f.git("rm", "-q", "packages/core/tests/deleted.test.ts");
    f.git("add", "-f", ".");
    f.git("commit", "-qm", "change tests");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.changed, "DELETION_IS_IN_THE_DIFF").toContain(
      "packages/core/tests/deleted.test.ts",
    );
    expect(plan.determinism, "ADDED_AND_MODIFIED_BUN_TESTS_ONLY").toEqual([
      "packages/core/tests/modified.test.ts",
      "tests/added.test.ts",
    ]);
    const selected = Object.fromEntries(
      cadences.map((cadence) => [cadence, proofSelections({ ...plan, cadence }).determinism]),
    );
    expect(selected, "EVERY_PULL_REQUEST_CADENCE").toEqual({
      draft: true,
      feedback: true,
      confirmation: true,
      "feedback-heavy": true,
      integrated: false,
      exhaustive: false,
    });
    // A draft keeps every other category off: this one job is the amendment.
    expect(
      Object.entries(proofSelections({ ...plan, cadence: "draft" }))
        .filter(([, on]) => on)
        .map(([name]) => name),
      "DRAFT_RUNS_ONLY_REPETITION",
    ).toEqual(["determinism"]);
    expect(proofSelections(plan, true).determinism, "PR_DRAFT_FLAG_KEEPS_REPETITION").toBe(true);
    // Draft heavy feedback plans the same pull request through its dispatch.
    const heavy = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      BASE_SHA: base,
      HEAD_SHA: "HEAD",
      FEEDBACK_PR: "7",
    });
    expect(heavy.determinism).toEqual(plan.determinism!);
  });

  test("the aggregate refuses published outputs that drop a selected repetition or add an unselected one", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const f = fixture(),
      base = f.base;
    f.write("tests/added.test.ts", passing);
    f.git("add", ".");
    f.git("commit", "-qm", "add a test");
    const withTest = f.git("rev-parse", "HEAD");
    const outputsFor = (head: string, before: string) => {
      const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: head };
      const event = {
        action: "synchronize",
        pull_request: { draft: true, base: { sha: before }, head: { sha: head } },
      };
      const plan = planFromEnvironment(f.dir, { ...env, BASE_SHA: before, HEAD_SHA: head });
      plan.cadence = "draft";
      return {
        env,
        event,
        outputs: {
          cadence: "draft",
          determinism_shards: JSON.stringify(determinismShards(plan)),
          browser_determinism_shards: "[1]",
          ...Object.fromEntries(
            Object.entries(proofSelections(plan)).map(([name, on]) => [name, String(on)]),
          ),
        } as Record<string, string>,
      };
    };
    const selected = outputsFor(withTest, base);
    expect(selected.outputs.determinism, "DRAFT_SELECTS_REPETITION").toBe("true");
    expect(() =>
      validateSelections(f.dir, selected.event, selected.env, selected.outputs),
    ).not.toThrow();
    expect(
      () =>
        validateSelections(f.dir, selected.event, selected.env, {
          ...selected.outputs,
          determinism: "false",
        }),
      "DROPPED_SELECTION_REFUSED",
    ).toThrow("determinism: required candidate selection differs from actual inputs");
    f.write("docs/voyage.md", "Ithaca lies west.\n");
    f.git("add", ".");
    f.git("commit", "-qm", "docs only");
    const docsOnly = f.git("rev-parse", "HEAD");
    const unselected = outputsFor(docsOnly, withTest);
    expect(unselected.outputs.determinism, "DOCS_ONLY_SELECTS_NONE").toBe("false");
    expect(() =>
      validateSelections(f.dir, unselected.event, unselected.env, unselected.outputs),
    ).not.toThrow();
    expect(
      () =>
        validateSelections(f.dir, unselected.event, unselected.env, {
          ...unselected.outputs,
          determinism: "true",
        }),
      "ADDED_SELECTION_REFUSED",
    ).toThrow("determinism: required candidate selection differs from actual inputs");
  });

  test("the executable publishes the planned partitions, and the aggregate refuses any other set (#4117)", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const f = plannerFixture(),
      base = f.git("rev-parse", "HEAD");
    // Unweighted files at 0.1 s each: 160 weighted s per pass, 320 at the floor of two, one more than one job holds.
    // Each exports something, so the planner's leaf-test scan (one read of every tracked file per leaf) stops at the first.
    for (let index = 0; index < 1600; index++)
      f.write(
        `tests/fleet/ship-${String(index).padStart(4, "0")}.test.ts`,
        `export {};\n${passing}`,
      );
    f.git("add", ".");
    f.git("commit", "-qm", "a fleet of tests");
    const head = f.git("rev-parse", "HEAD");
    const run = async (event: object, extra: Record<string, string>) => {
      const output = join(f.dir, "outputs-fleet"),
        eventPath = join(f.dir, "event-fleet.json");
      rmSync(output, { force: true });
      writeFileSync(eventPath, JSON.stringify(event));
      const child = Bun.spawn([process.execPath, join(f.dir, "scripts/ci-plan.ts")], {
        cwd: f.dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          BEFORE_SHA: "",
          FEEDBACK_PR: "",
          RED_MAIN_OID: "",
          PR_DRAFT: "",
          GITHUB_EVENT_NAME: "pull_request",
          BASE_SHA: base,
          HEAD_SHA: head,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: output,
          CI_PLAN_PATH: join(f.dir, "plan-fleet.json"),
          ...extra,
        },
      });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return {
        code,
        err,
        outputs: existsSync(output)
          ? (Object.fromEntries(
              readFileSync(output, "utf8")
                .trim()
                .split("\n")
                .map((line) => line.split("=")),
            ) as Record<string, string>)
          : {},
      };
    };
    const pull = (draft: boolean) => ({
      action: draft ? "synchronize" : "ready_for_review",
      pull_request: { draft, base: { sha: base }, head: { sha: head } },
    });
    for (const draft of [true, false]) {
      const planned = await run(pull(draft), {});
      expect(planned.code, planned.err).toBe(0);
      expect(
        [planned.outputs.determinism, planned.outputs.determinism_shards],
        `SPLIT_BY_WEIGHT:draft=${draft}`,
      ).toEqual(["true", "[1,2]"]);
      const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: head };
      expect(
        () => validateSelections(f.dir, pull(draft), env, planned.outputs),
        "PLANNED_SET_ACCEPTED",
      ).not.toThrow();
      const { determinism_shards: _dropped, ...missing } = planned.outputs;
      for (const [label, outputs] of [
        ["DROPPED_PARTITION", { ...planned.outputs, determinism_shards: "[1]" }],
        ["EXTRA_PARTITION", { ...planned.outputs, determinism_shards: "[1,2,3]" }],
        ["REORDERED", { ...planned.outputs, determinism_shards: "[2,1]" }],
        ["MISSING_OUTPUT", missing],
      ] as const) {
        expect(
          () => validateSelections(f.dir, pull(draft), env, outputs),
          `${label}:draft=${draft}`,
        ).toThrow("determinism: published partition set differs from the planned one");
      }
    }
    // Past the maximum: the heaviest reviewed files, as many as it takes for today's table to refuse them.
    const heaviest = Object.entries(FILE_COST_SECONDS)
      .sort((a, b) => b[1] - a[1])
      .map(([file]) => file);
    const refuses = (count: number) => {
      try {
        planPartitions(heaviest.slice(0, count), { cadence: "draft" });
        return false;
      } catch {
        return true;
      }
    };
    let count = 1;
    while (!refuses(count)) count++;
    for (const file of heaviest.slice(0, count)) f.write(file, `export {};\n${passing}`);
    f.git("add", ".");
    f.git("commit", "-qm", "the heaviest tests");
    const heavy = f.git("rev-parse", "HEAD");
    const refused = await run(
      {
        action: "synchronize",
        pull_request: { draft: true, base: { sha: head }, head: { sha: heavy } },
      },
      { BASE_SHA: head, HEAD_SHA: heavy },
    );
    expect(refused.code, "METADATA_JOB_FAILS_BEFORE_ANY_PARTITION").toBe(1);
    expect(refused.err).toContain(
      `Repeated-run proof refused before it ran: ${count} changed Bun test file(s) weigh `,
    );
    expect(refused.err).toContain(
      "That needs more than the limit of 10 partitions of 300 weighted s each",
    );
    expect(refused.outputs, "NOTHING_PUBLISHED").toEqual({});
    // One file fewer is planned, at the maximum or under it.
    expect(
      planPartitions(heaviest.slice(0, count - 1), { cadence: "draft" }).partitions.length,
    ).toBeLessThanOrEqual(10);
  });

  test("a change that touches no Bun test file never selects it, and a main push never repeats", () => {
    const f = fixture();
    f.write("packages/core/tests/held.test.ts", passing);
    f.git("add", ".");
    f.git("commit", "-qm", "an existing test");
    const base = f.git("rev-parse", "HEAD");
    f.write("packages/core/src/note.ts", "export const note = 3;\n");
    f.write("docs/voyage.md", "Ithaca lies west.\n");
    f.git("add", ".");
    f.git("commit", "-qm", "source and docs");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.determinism, "NO_CHANGED_TEST_NO_FIELD").toBeUndefined();
    for (const cadence of cadences)
      expect(proofSelections({ ...plan, cadence }).determinism, `UNSELECTED_${cadence}`).toBe(
        false,
      );
    f.write("packages/core/tests/held.test.ts", passing + "// changed\n");
    f.git("add", ".");
    f.git("commit", "-qm", "change the test");
    const head = f.git("rev-parse", "HEAD");
    const push = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "push",
      BEFORE_SHA: base,
      HEAD_SHA: head,
    });
    expect(push.changed).toContain("packages/core/tests/held.test.ts");
    expect(push.determinism, "MAIN_PUSH_PLANS_NO_REPETITION").toBeUndefined();
    expect(proofSelections({ ...push, cadence: "integrated" }).determinism).toBe(false);
  });
});

describe("changed browser specs repeat under load before merge (#4163)", () => {
  const cadences = [
    "draft",
    "feedback",
    "confirmation",
    "feedback-heavy",
    "integrated",
    "exhaustive",
  ] as const;
  const stories = "packages/ui-kit/stories",
    browser = "packages/ui-react/tests/browser";
  const fleet = Array.from(
    { length: 114 },
    (_, index) => `${stories}/Fleet${String(index).padStart(3, "0")}.stories.tsx`,
  );
  /** What the installed runner lists for the fixture's specs: a spec once per project that includes it. */
  const listing: [string, string][] = [
    ["visual", "packages/ui-kit/tests/visual/sails.visual.tsx"],
    ...[`${stories}/Sail.stories.tsx`, ...fleet].flatMap(
      (file) =>
        [
          ["storybook", file],
          ["storybook-light", file],
        ] as [string, string][],
    ),
    ...["rail-coarse", "rail-fine", "rail-mixed"].map(
      (project) => [project, `${browser}/oars.pointer.tsx`] as [string, string],
    ),
    ["ui-react-layout", `${browser}/deck.layout.tsx`],
    ["ui-react-layout", `${browser}/offline/fog.offline.tsx`],
    ["ui-react-endurance", `${browser}/watch.endurance.tsx`],
  ];
  const pair = (project: string, file: string) => ({ project, file });
  /** The planner executable in a repository whose Vitest is a stand-in that prints `listing`, as `vitest list --filesOnly --json` would. */
  function specFixture(lists = true) {
    const f = plannerFixture();
    f.write(
      "scripts/visual.mjs",
      'const projects = projectArgs.length ? [] : ["visual", "storybook", "storybook-light", "rail-coarse", "rail-fine", "rail-mixed"];\n',
    );
    f.write(
      "node_modules/vitest/vitest.mjs",
      lists
        ? `import { writeFileSync } from "node:fs";\nimport { resolve } from "node:path";\n` +
            `const output = process.argv.find(argument => argument.startsWith("--json=")).slice("--json=".length);\n` +
            `writeFileSync(output, JSON.stringify(${JSON.stringify(listing)}.map(([project, file]) => ({ projectName: project + " (chromium)", file: resolve(process.cwd(), "../..", file) }))));\n`
        : "process.exit(1);\n",
    );
    for (const file of [
      "packages/ui-kit/tests/visual/sails.visual.tsx",
      `${stories}/Sail.stories.tsx`,
      `${browser}/oars.pointer.tsx`,
      `${browser}/deck.layout.tsx`,
      `${browser}/offline/fog.offline.tsx`,
      `${browser}/watch.endurance.tsx`,
      `${browser}/offline/fault-network.ts`,
    ])
      f.write(file, "export {};\n");
    f.git("add", "-f", ".");
    f.git("commit", "-qm", "specs and their listing");
    return { ...f, base: f.git("rev-parse", "HEAD") };
  }
  const commit = (f: ReturnType<typeof specFixture>, message: string) => {
    f.git("add", "-f", ".");
    f.git("commit", "-qm", message);
    return f.git("rev-parse", "HEAD");
  };
  async function execute(
    f: ReturnType<typeof specFixture>,
    base: string,
    head: string,
    draft: boolean,
  ) {
    const output = join(f.dir, "outputs-specs"),
      eventPath = join(f.dir, "event-specs.json");
    rmSync(output, { force: true });
    const event = {
      action: draft ? "synchronize" : "ready_for_review",
      pull_request: { draft, base: { sha: base }, head: { sha: head } },
    };
    writeFileSync(eventPath, JSON.stringify(event));
    const child = Bun.spawn([process.execPath, join(f.dir, "scripts/ci-plan.ts")], {
      cwd: f.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        BEFORE_SHA: "",
        FEEDBACK_PR: "",
        RED_MAIN_OID: "",
        PR_DRAFT: "",
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: base,
        HEAD_SHA: head,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: output,
        CI_PLAN_PATH: join(f.dir, "plan-specs.json"),
      },
    });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return {
      code,
      err,
      event,
      outputs: existsSync(output)
        ? (Object.fromEntries(
            readFileSync(output, "utf8")
              .trim()
              .split("\n")
              .map((line) => line.split("=")),
          ) as Record<string, string>)
        : {},
    };
  }

  test("a pull request selects the specs it adds or modifies, as the project/file pairs Vitest lists, and never on main", () => {
    const f = specFixture();
    f.write(`${browser}/oars.pointer.tsx`, "export {}; // changed\n");
    f.write(`${stories}/Sail.stories.tsx`, "export {}; // changed\n");
    f.write(`${browser}/offline/fog.offline.tsx`, "export {}; // changed\n");
    f.write(fleet[0]!, "export {};\n");
    // Not selected: the endurance spec, a helper beside the specs, and a spec the change deletes.
    f.write(`${browser}/watch.endurance.tsx`, "export {}; // changed\n");
    f.write(`${browser}/offline/fault-network.ts`, "export {}; // changed\n");
    f.git("rm", "-q", `${browser}/deck.layout.tsx`);
    commit(f, "change specs");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(plan.changed, "DELETION_AND_HELPER_ARE_IN_THE_DIFF").toEqual(
      expect.arrayContaining([
        `${browser}/deck.layout.tsx`,
        `${browser}/offline/fault-network.ts`,
        `${browser}/watch.endurance.tsx`,
      ]),
    );
    expect(plan.browserDeterminism, "ADDED_AND_MODIFIED_SPECS_AS_LISTED_PAIRS").toEqual([
      pair("rail-coarse", `${browser}/oars.pointer.tsx`),
      pair("rail-fine", `${browser}/oars.pointer.tsx`),
      pair("rail-mixed", `${browser}/oars.pointer.tsx`),
      pair("storybook-light", fleet[0]!),
      pair("storybook-light", `${stories}/Sail.stories.tsx`),
      pair("storybook", fleet[0]!),
      pair("storybook", `${stories}/Sail.stories.tsx`),
      pair("ui-react-layout", `${browser}/offline/fog.offline.tsx`),
    ]);
    const selected = Object.fromEntries(
      cadences.map((cadence) => [
        cadence,
        proofSelections({ ...plan, cadence }).browser_determinism,
      ]),
    );
    expect(selected, "EVERY_PULL_REQUEST_CADENCE").toEqual({
      draft: true,
      feedback: true,
      confirmation: true,
      "feedback-heavy": true,
      integrated: false,
      exhaustive: false,
    });
    // A draft keeps every other category off: with no Bun test changed, this job is the only one.
    expect(
      Object.entries(proofSelections({ ...plan, cadence: "draft" }))
        .filter(([, on]) => on)
        .map(([name]) => name),
      "DRAFT_RUNS_ONLY_REPETITION",
    ).toEqual(["browser_determinism"]);
    expect(proofSelections(plan, true).browser_determinism, "PR_DRAFT_FLAG_KEEPS_REPETITION").toBe(
      true,
    );
    const heavy = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      BASE_SHA: f.base,
      HEAD_SHA: "HEAD",
      FEEDBACK_PR: "7",
    });
    expect(heavy.browserDeterminism, "DRAFT_HEAVY_FEEDBACK_SELECTS_THE_SAME").toEqual(
      plan.browserDeterminism!,
    );
    // The squash's specs were repeated before they merged; its main run runs each of them once.
    const main = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "push",
      BEFORE_SHA: f.base,
      HEAD_SHA: "HEAD",
    });
    expect(main.browserDeterminism, "MAIN_NEVER_REPEATS").toBeUndefined();
    expect(browserDeterminismShards({ ...main, cadence: "integrated" })).toEqual([1]);
  });

  test("a pull request that changes no spec does not select the job, and the aggregate requires its skip", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const f = specFixture();
    f.write("docs/voyage.md", "Ithaca lies west.\n");
    f.write(`${browser}/offline/fault-network.ts`, "export {}; // changed\n");
    f.write(`${browser}/watch.endurance.tsx`, "export {}; // changed\n");
    const withoutSpec = commit(f, "a helper, the endurance spec and prose");
    const plan = planFromEnvironment(f.dir, {
      GITHUB_EVENT_NAME: "pull_request",
      BASE_SHA: f.base,
      HEAD_SHA: withoutSpec,
    });
    expect(plan.browserDeterminism, "A_HELPER_SELECTS_NOTHING").toBeUndefined();
    for (const cadence of cadences)
      expect(proofSelections({ ...plan, cadence }).browser_determinism, cadence).toBe(false);
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: withoutSpec };
    const unselected = await execute(f, f.base, withoutSpec, true);
    expect(unselected.code, unselected.err).toBe(0);
    expect(
      [unselected.outputs.browser_determinism, unselected.outputs.browser_determinism_shards],
      "NOT_SELECTED",
    ).toEqual(["false", "[1]"]);
    expect(
      () => validateSelections(f.dir, unselected.event, env, unselected.outputs),
      "THE_SKIP_IS_ACCEPTED",
    ).not.toThrow();
    expect(
      () =>
        validateSelections(f.dir, unselected.event, env, {
          ...unselected.outputs,
          browser_determinism: "true",
        }),
      "ADDED_SELECTION_REFUSED",
    ).toThrow("browser_determinism: required candidate selection differs from actual inputs");
    // The reverse: a head that changes a spec cannot publish the job as unselected.
    f.write(`${browser}/oars.pointer.tsx`, "export {}; // changed\n");
    const withSpec = commit(f, "a pointer spec");
    const selected = await execute(f, withoutSpec, withSpec, true);
    expect(
      [
        selected.code,
        selected.outputs.browser_determinism,
        selected.outputs.browser_determinism_shards,
      ],
      selected.err,
    ).toEqual([0, "true", "[1]"]);
    expect(
      () =>
        validateSelections(
          f.dir,
          selected.event,
          { ...env, GITHUB_SHA: withSpec },
          { ...selected.outputs, browser_determinism: "false" },
        ),
      "DROPPED_SELECTION_REFUSED",
    ).toThrow("browser_determinism: required candidate selection differs from actual inputs");
  });

  test("the executable publishes the planned partitions, the aggregate refuses any other set, and a selection past the maximum fails before any runner starts", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const f = specFixture();
    // Eight new stories in two themes: sixteen unweighted pairs at the 10 s default, 160 weighted s per pass, 320 at the floor of two.
    for (const file of fleet.slice(0, 8)) f.write(file, "export {};\n");
    const head = commit(f, "a fleet of stories");
    for (const draft of [true, false]) {
      const planned = await execute(f, f.base, head, draft);
      expect(planned.code, planned.err).toBe(0);
      expect(
        [planned.outputs.browser_determinism, planned.outputs.browser_determinism_shards],
        `SPLIT_BY_WEIGHT:draft=${draft}`,
      ).toEqual(["true", "[1,2]"]);
      const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: head };
      expect(
        () => validateSelections(f.dir, planned.event, env, planned.outputs),
        "PLANNED_SET_ACCEPTED",
      ).not.toThrow();
      const { browser_determinism_shards: _dropped, ...missing } = planned.outputs;
      for (const [label, outputs] of [
        ["DROPPED_PARTITION", { ...planned.outputs, browser_determinism_shards: "[1]" }],
        ["EXTRA_PARTITION", { ...planned.outputs, browser_determinism_shards: "[1,2,3]" }],
        ["REORDERED", { ...planned.outputs, browser_determinism_shards: "[2,1]" }],
        ["MISSING_OUTPUT", missing],
      ] as const) {
        expect(
          () => validateSelections(f.dir, planned.event, env, outputs),
          `${label}:draft=${draft}`,
        ).toThrow("browser_determinism: published partition set differs from the planned one");
      }
    }
    // 113 stories are 226 pairs: 2,260 weighted s per pass, 4,520 at the floor, one pair more than fifteen partitions hold.
    for (const file of fleet.slice(8, 113)) f.write(file, "export {};\n");
    const armada = commit(f, "an armada of stories");
    const refused = await execute(f, f.base, armada, true);
    expect(refused.code, "METADATA_JOB_FAILS_BEFORE_ANY_PARTITION").toBe(1);
    expect(refused.err).toContain(
      "Repeated browser proof refused before it ran: 226 changed project/file pair(s) weigh 2260.0 weighted s per pass, 4520.0 s at the floor of 2 repetitions. " +
        "That needs more than the limit of 15 partitions of 300 weighted s each (BROWSER_DETERMINISM_PARTITIONS, scripts/proof-shards.ts). No pair is skipped and the count stays at the floor: split the change.",
    );
    expect(refused.outputs, "NOTHING_PUBLISHED").toEqual({});
  });

  test("a changed spec that no project lists, or a listing that cannot be read, fails the plan instead of skipping the repetition", () => {
    const f = specFixture();
    f.write(`${browser}/stray.pointer.tsx`, "export {};\n");
    const stray = commit(f, "a pointer spec no rail project includes");
    expect(
      () =>
        planFromEnvironment(f.dir, {
          GITHUB_EVENT_NAME: "pull_request",
          BASE_SHA: f.base,
          HEAD_SHA: stray,
        }),
      "UNLISTED_SPEC_REFUSED",
    ).toThrow(
      `${browser}/stray.pointer.tsx is a changed spec that no Vitest project lists, so nothing runs it`,
    );
    const blind = specFixture(false);
    blind.write(`${browser}/oars.pointer.tsx`, "export {}; // changed\n");
    const changed = commit(blind, "a pointer spec");
    expect(
      () =>
        planFromEnvironment(blind.dir, {
          GITHUB_EVENT_NAME: "pull_request",
          BASE_SHA: blind.base,
          HEAD_SHA: changed,
        }),
      "NO_LISTING_NO_SILENT_SKIP",
    ).toThrow(
      "Cannot expand 1 changed browser spec(s) to project/file pairs: Installed Vitest discovery failed",
    );
    // Without a changed spec the same unreadable listing only leaves category selection broad.
    blind.write("docs/voyage.md", "Ithaca lies west.\n");
    const prose = commit(blind, "prose");
    expect(
      planFromEnvironment(blind.dir, {
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: changed,
        HEAD_SHA: prose,
      }).browserDeterminism,
    ).toBeUndefined();
  });
});

describe("main aggregate re-plans with the metadata job's red-main set (#3541)", () => {
  test("a push whose open incident widens the selection validates only with that snapshot", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const { emptyRedMain, openRed } = await import("../red-main/red-main");
    const f = fixture();
    f.write("docs/notes.md", "Ithaca lies west.\n");
    f.git("add", ".");
    f.git("commit", "-qm", "docs only");
    const head = f.git("rev-parse", "HEAD"),
      bad = "b".repeat(40);
    const record = openRed(
      emptyRedMain(),
      {
        firstBad: bad,
        run: 11,
        failures: [
          {
            test: null,
            category: "browser",
            verdict: "real",
            reasons: ["in-affected-closure"],
            run: 11,
            sha: bad,
          },
        ],
      },
      Date.parse("2026-07-12T00:00:00Z"),
    );
    const env = { GITHUB_EVENT_NAME: "push", GITHUB_SHA: head, BEFORE_SHA: f.base, HEAD_SHA: head },
      event = { before: f.base };
    // What the metadata job published: its plan includes the open red set.
    const metadata = planFromEnvironment(f.dir, env, record);
    metadata.cadence = "integrated";
    const outputs: Record<string, string> = {
      cadence: "integrated",
      red_main_oid: "a".repeat(40),
      ...Object.fromEntries(
        Object.entries(proofSelections(metadata)).map(([k, v]) => [k, String(v)]),
      ),
    };
    expect(outputs.browser, "RED_SET_SELECTS_BROWSER").toBe("true");
    expect(
      proofSelections(planFromEnvironment(f.dir, env)).browser,
      "DIFF_ALONE_SKIPS_BROWSER",
    ).toBe(false);
    const seen: (string | undefined)[] = [];
    expect(
      () =>
        validateSelections(f.dir, event, env, outputs, (oid) => {
          seen.push(oid);
          return record;
        }),
      "AGGREGATE_ACCEPTS_SAME_SNAPSHOT",
    ).not.toThrow();
    expect(seen, "AGGREGATE_READS_THE_METADATA_SNAPSHOT").toEqual(["a".repeat(40)]);
    expect(() => validateSelections(f.dir, event, env, outputs, () => null)).toThrow(
      "browser: required candidate selection differs from actual inputs",
    );
    const { red_main_oid: _omitted, ...withoutSnapshot } = outputs;
    expect(() => validateSelections(f.dir, event, env, withoutSnapshot, () => record)).toThrow(
      "missing its red-main coordination snapshot",
    );
  });
});

describe("hosted aggregate binds the published unit partitions to the plan (#4108)", () => {
  test("a confirmation whose unit partition set is not exactly the planned one is refused", async () => {
    const { validateSelections } = await import("../merge/candidate-proof");
    const f = fixture();
    f.write("packages/core/src/note.ts", "export const note = 2;\n");
    f.git("add", ".");
    f.git("commit", "-qm", "core change");
    const head = f.git("rev-parse", "HEAD");
    const published = (
      cadence: "confirmation" | "integrated",
      env: Record<string, string>,
      shards: string | undefined,
    ) => {
      const plan = planFromEnvironment(f.dir, env);
      plan.cadence = cadence;
      const selections = proofSelections(plan);
      expect(selections.unit, "UNIT_SELECTED").toBe(true);
      return {
        cadence,
        red_main_oid: "a".repeat(40),
        ...Object.fromEntries(Object.entries(selections).map(([k, v]) => [k, String(v)])),
        ...(shards === undefined ? {} : { unit_shards: shards }),
      };
    };
    const refusal = "unit: published partition set differs from the planned one";
    const confirmation = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: head,
      BASE_SHA: f.base,
      HEAD_SHA: head,
    };
    const ready = {
      action: "ready_for_review",
      pull_request: { draft: false, base: { sha: f.base }, head: { sha: head } },
    };
    expect(
      () =>
        validateSelections(
          f.dir,
          ready,
          confirmation,
          published("confirmation", confirmation, "[1,2,3,4,5,6,7,8]"),
        ),
      "PLANNED_EIGHT",
    ).not.toThrow();
    for (const [label, shards] of [
      ["DROPPED_PARTITION", "[1,2,3,4,5,6,7]"],
      ["MAIN_COUNT", "[1,2,3,4]"],
      ["EXTRA_PARTITION", "[1,2,3,4,5,6,7,8,9]"],
      ["REORDERED", "[2,1,3,4,5,6,7,8]"],
      ["MISSING_OUTPUT", undefined],
    ] as const) {
      expect(
        () =>
          validateSelections(
            f.dir,
            ready,
            confirmation,
            published("confirmation", confirmation, shards),
          ),
        label,
      ).toThrow(refusal);
    }
    // A main push of the same change plans four; eight published there is refused too.
    const push = {
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: head,
        BEFORE_SHA: f.base,
        HEAD_SHA: head,
      },
      pushed = { before: f.base };
    expect(
      () =>
        validateSelections(
          f.dir,
          pushed,
          push,
          published("integrated", push, "[1,2,3,4]"),
          () => null,
        ),
      "MAIN_KEEPS_FOUR",
    ).not.toThrow();
    expect(
      () =>
        validateSelections(
          f.dir,
          pushed,
          push,
          published("integrated", push, "[1,2,3,4,5,6,7,8]"),
          () => null,
        ),
      "MAIN_REFUSES_EIGHT",
    ).toThrow(refusal);
  });
});

test("a scoped plan lists its browser specs beside the unit import graph and waits for the listing before it returns (#5808)", () => {
  const f = fixture();
  const markers = join(f.dir, "markers");
  mkdirSync(markers);
  f.write("packages/core/tests/note.test.ts", 'import { note } from "../src/note";\nnote;\n');
  // Outside the affected packages, only the unit import graph can select this consumer.
  f.write(
    "packages/module-video/tests/voyage.test.ts",
    'import { note } from "../../core/src/note";\nnote;\n',
  );
  f.write("scripts/visual.mjs", 'const projects = projectArgs.length ? [] : ["visual"];\n');
  f.write("packages/ui-kit/tests/visual/sails.visual.tsx", "export {};\n");
  // The installed runner's stand-in: it says it has started, then lists only once released.
  f.write(
    "node_modules/vitest/vitest.mjs",
    `import { existsSync, writeFileSync } from "node:fs";\n` +
      `const markers = ${JSON.stringify(markers)};\n` +
      `writeFileSync(markers + "/started", "");\n` +
      `const until = Date.now() + ${watchdogMs(10_000)};\n` +
      `while (!existsSync(markers + "/release") && Date.now() < until) await new Promise((done) => setTimeout(done, 10));\n` +
      `const output = process.argv.find((argument) => argument.startsWith("--json=")).slice("--json=".length);\n` +
      `writeFileSync(output, JSON.stringify(["visual", "ui-react-layout", "ui-react-endurance"].map((project) => ({ projectName: project + " (chromium)", file: ${JSON.stringify(join(f.dir, "packages/ui-kit/tests/visual/sails.visual.tsx"))} }))));\n` +
      `writeFileSync(markers + "/done", "");\n`,
  );
  f.git("add", "-f", ".");
  f.git("commit", "-qm", "a scoped plan's inputs");
  // The unit import graph's first read releases the listing, and records whether it was already running.
  class ReleasingView extends TreeView {
    listingRanBeside: boolean | undefined;
    override content(path: string) {
      if (this.listingRanBeside === undefined) {
        const until = performance.now() + watchdogMs(10_000);
        while (!existsSync(join(markers, "started")) && performance.now() < until)
          Bun.sleepSync(10);
        this.listingRanBeside = existsSync(join(markers, "started"));
        writeFileSync(join(markers, "release"), "");
      }
      return super.content(path);
    }
  }
  const view = new ReleasingView(f.dir);
  const plan = planChecks(
    ["packages/core/src/note.ts"],
    workspaces(f.dir),
    f.dir,
    true,
    listBrowserSpecs,
    view,
  );
  expect(plan.global).toBe(false);
  expect(plan.unitTests, "UNIT_GRAPH_SELECTED_ITS_CONSUMER").toContain(
    "packages/module-video/tests/voyage.test.ts",
  );
  expect(view.listingRanBeside, "LISTING_STARTED_BEFORE_UNIT_GRAPH").toBe(true);
  expect(existsSync(join(markers, "done")), "LISTING_FINISHED_BEFORE_PLAN_RETURNED").toBe(true);
  expect(
    existsSync(join(f.dir, "tmp")) ? readdirSync(join(f.dir, "tmp")) : [],
    "LISTING_FILES_REMOVED",
  ).toEqual([]);
});
