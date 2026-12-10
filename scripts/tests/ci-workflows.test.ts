/** Preserve contribution routing, scheduling and hostile-metadata proof on GitHub Actions. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  actionProblems,
  CI_WORKFLOWS,
  checkCIWorkflows,
  mergeWorkflowProblems,
  publicationWorkflowProblems,
  WORKSPACE_BUILD_ARTIFACT,
  WORKSPACE_BUILD_CONSUMERS,
  workflowProblems,
} from "../checks/check-ci-workflows.ts";
import { ACTION_PINS, actionPinProblems, pinned } from "../github/action-pins.ts";
import { expandWorkflow, loadActions } from "../merge/workflow-actions.ts";
import {
  BROWSER_DETERMINISM_PARTITIONS,
  DETERMINISM_PARTITIONS,
  RUNTIME_HOST_PROOFS,
  runtimeHostParts,
} from "../proof-shards.ts";
import { git } from "../../packages/core/tests/git-fixture";
const ROOT = resolve(import.meta.dir, "../..");
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
type Step = Obj & { uses?: string; with?: Obj; run?: string; env?: Obj };
type Job = Obj & { steps: Step[]; "runs-on": string; if?: string; name?: string };
type Workflow = Obj & { name: string; on: Obj; jobs: Record<string, Job> };
const read = (file: string) => readFileSync(join(ROOT, ".github/workflows", file), "utf8");
const workflows = CI_WORKFLOWS.map((file) => ({
  file,
  workflow: Bun.YAML.parse(read(file)) as Workflow,
}));
const ACTIONS = loadActions(ROOT);
/** ci.yml as each job runs it: its local composite actions' steps expanded, inputs filled in (#5259). */
const ci = expandWorkflow(workflows.find((w) => w.file === "ci.yml")!.workflow, ACTIONS);
/** A step's command as the runner executes it: the shared setup action's install names its backend only when one is given. */
const command = (step: Step) =>
  step.run?.replace(
    ' ${INSTALL_BACKEND:+--backend="$INSTALL_BACKEND"}',
    step.env?.INSTALL_BACKEND ? ` --backend=${step.env.INSTALL_BACKEND}` : "",
  );
/** Copies the tree's workflows and local actions into `root`, as the lint reads them. */
function copyWorkflowTree(root: string) {
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  for (const file of readdirSync(join(ROOT, ".github/workflows")))
    writeFileSync(join(root, ".github/workflows", file), read(file));
  for (const name of Object.keys(ACTIONS)) {
    mkdirSync(join(root, ".github/actions", name), { recursive: true });
    writeFileSync(join(root, ".github/actions", name, "action.yml"), ACTIONS[name]!.text);
  }
}
const REPO = "schlessera/brain-kit";
test("confirmation metadata cannot omit identity admission or apply it to draft feedback", () => {
  const source = read("ci.yml");
  const guard =
    /      - name: Validate requested candidate before product proof\n[\s\S]*?        run: bun scripts\/merge\/candidate-proof.ts\n/;
  expect(source).toMatch(guard);
  expect(workflowProblems(source.replace(guard, ""), "ci.yml").join("\n")).toContain(
    "confirmation admission must validate identity",
  );
  expect(
    workflowProblems(
      source.replace("if: steps.plan.outputs.cadence == 'confirmation'", "if: always()"),
      "ci.yml",
    ).join("\n"),
  ).toContain("confirmation admission must validate identity");
});
const pullRequest = (headRepo: string | null, extra: Obj = {}): Obj => ({
  event_name: "pull_request",
  repository: REPO,
  event: {
    pull_request: {
      number: 7,
      title: "fix(core): steer between Scylla and Charybdis",
      labels: [],
      head: { sha: "1".repeat(40), repo: headRepo === null ? null : { full_name: headRepo } },
      ...extra,
    },
  },
});
function runs(workflow: Workflow, job: Job, context: Obj): boolean {
  return (
    String(context.event_name) in workflow.on &&
    (job.if === undefined ||
      evaluate(job.if, {
        github: context,
        needs: {
          changeset: {
            result: "success",
            outputs: {
              verify: "true",
              pack: "true",
              unit: "true",
              runtime: "true",
              runtime_host: "true",
              browser: "true",
              layout: "true",
              captures: "true",
              endurance: "true",
              determinism: "true",
              browser_determinism: "true",
            },
          },
          pack: { result: "success" },
          build: { result: "success" },
        },
      }) === true)
  );
}
function evaluate(expression: string, context: Obj): Json {
  expression = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
  const tokens = expression.match(/'[^']*'|==|!=|&&|\|\||\(|\)|[A-Za-z_][A-Za-z0-9_.-]*|\S/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++]!;
  const equal = (a: Json, b: Json) =>
    typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const truthy = (v: Json) => v !== null && v !== false && v !== 0 && v !== "";
  function primary(): Json {
    const token = take();
    if (token === "!") return !truthy(primary());
    if ((token === "cancelled" || token === "always") && peek() === "(") {
      take();
      if (take() !== ")") throw new Error(`cancelled takes no arguments in ${expression}`);
      return token === "always" || context.cancelled === true;
    }
    if (token === "(") {
      const value = or();
      if (take() !== ")") throw new Error(`unbalanced parentheses in ${expression}`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === "null") return null;
    if (!/^[A-Za-z_]/.test(token)) throw new Error(`unsupported token ${token} in ${expression}`);
    let value: Json = context;
    for (const part of token.split(".")) {
      value =
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? (value[part] ?? null)
          : null;
    }
    return value;
  }
  function comparison(): Json {
    const left = primary();
    if (peek() === "==") return (take(), equal(left, primary()));
    if (peek() === "!=") return (take(), !equal(left, primary()));
    return left;
  }
  function and(): Json {
    let value = comparison();
    while (peek() === "&&") {
      take();
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  }
  function or(): Json {
    let value = and();
    while (peek() === "||") {
      take();
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  }
  const result = or();
  if (at !== tokens.length) throw new Error(`trailing tokens in ${expression}`);
  return result;
}

describe("GitHub is the sole provider for every contribution", () => {
  const events = {
    "fork pull request": pullRequest("odysseus/brain-kit"),
    "deleted fork pull request": pullRequest(null),
    "same-repository pull request": pullRequest(REPO),
    "differently cased same-repository PR": pullRequest("Schlessera/Brain-Kit"),
    "push to main": { event_name: "push", repository: REPO, event: {} },
    "retired Depot api event": { event_name: "api", repository: REPO, event: {} },
  };
  for (const { file, workflow } of workflows)
    for (const [label, context] of Object.entries(events)) {
      test(`${file}: ${label} selects all intended jobs`, () => {
        expect(Object.keys(workflow.jobs).length).toBeGreaterThan(0);
        const expected =
          label !== "retired Depot api event" && (file === "ci.yml" || label !== "push to main");
        for (const [id, job] of Object.entries(workflow.jobs))
          expect({ id, runs: runs(workflow, job, context) }).toEqual({ id, runs: expected });
      });
    }
  test("no duplicate provider definitions or fallback workflows remain", () => {
    expect(checkCIWorkflows(ROOT)).toEqual([]);
  });
  test("Pages publication preserves read-only builds and checked artifact ordering", () => {
    const pages = read("publish-pages.yml");
    expect(publicationWorkflowProblems(pages)).toEqual([]);
    const elevated = Bun.YAML.parse(pages) as Workflow;
    elevated.jobs.artifact!.permissions = { pages: "write" };
    expect(publicationWorkflowProblems(Bun.YAML.stringify(elevated))).toContain(
      "publish-pages.yml: artifact job must inherit read-only permissions",
    );
    const premature = Bun.YAML.parse(pages) as Workflow;
    const steps = premature.jobs.artifact!.steps;
    const upload = steps.findIndex(
      (step) => step.uses === pinned("actions/upload-pages-artifact@v4"),
    );
    expect(upload).toBeGreaterThan(0);
    steps.unshift(...steps.splice(upload, 1));
    expect(publicationWorkflowProblems(Bun.YAML.stringify(premature))).toContain(
      "publish-pages.yml: browser and identity checks must precede Pages artifact upload",
    );
  });
  test("the evaluator refuses unsupported routing rather than defaulting", () => {
    expect(() => evaluate("github.x ~ 'y'", {})).toThrow();
  });
});

describe("the authoritative jobs retain their important phases", () => {
  test("CI events, jobs, runtime pins, planner outputs and fast verification remain", () => {
    expect(ci.name).toBe("CI");
    expect(ci.on.push).toEqual({ branches: ["main"] });
    expect(ci.on.pull_request).toEqual({
      types: ["opened", "synchronize", "reopened", "ready_for_review", "converted_to_draft"],
    });
    expect(Object.keys(ci.jobs)).toEqual([
      "changeset",
      "verify",
      "build",
      "pack",
      "unit",
      "runtime",
      "runtime_host",
      "browser",
      "layout",
      "captures",
      "endurance",
      "determinism",
      "browser_determinism",
      "proof",
    ]);
    // The planner step is the only source of a metadata output: no later step can deselect a category (#4107).
    expect(ci.jobs.changeset!.outputs).toEqual(
      Object.fromEntries(
        [
          "verify",
          "pack",
          "unit",
          "browser",
          "layout",
          "captures",
          "runtime",
          "runtime_host",
          "endurance",
          "determinism",
          "browser_determinism",
          "cadence",
          "unit_shards",
          "determinism_shards",
          "browser_determinism_shards",
          "red_main_oid",
        ].map((name) => [name, `\${{ steps.plan.outputs.${name} }}`]),
      ),
    );
    const metadata = ci.jobs.changeset!.steps.filter((s) => s.run).map((s) => s.run);
    expect(metadata).toContain("bun scripts/ci-plan.ts");
    expect(metadata).toContain("bun run lint");
    expect(metadata).toContain("bun scripts/env-docs.ts --check");
    expect(metadata).toContain("bun scripts/checks/check-changeset-packages.ts");
    expect(ci.jobs.verify!.steps.filter((s) => s.run).map((s) => s.run)).toContain(
      "bun scripts/ci-runner.ts",
    );
    for (const [name, job] of Object.entries(ci.jobs)) {
      const bun = job.steps.find((s) => s.uses === pinned("oven-sh/setup-bun@v2"));
      expect(bun?.with?.["bun-version"]).toBe("1.4.2");
      const install =
        name === "unit" || name === "determinism"
          ? "bun install --frozen-lockfile --backend=copyfile"
          : "bun install --frozen-lockfile";
      expect(
        job.steps.some((s) => command(s) === install),
        `${name}: ${install}`,
      ).toBe(true);
    }
    expect(ci.jobs.changeset!["timeout-minutes"]).toBe(3);
    expect(ci.jobs.verify!["timeout-minutes"]).toBe(7);
    expect(ci.jobs.pack!["timeout-minutes"]).toBe(5);
    // Browser shards keep buffer above the measured ~900 s whole-job peak (#2414).
    expect(ci.jobs.browser!["timeout-minutes"]).toBe(20);
  });
  test("the contract checks exact PR heads and carries title/labels as environment data", () => {
    const contract = workflows.find((w) => w.file === "contract.yml")!.workflow;
    expect(contract.on.pull_request).toEqual({
      types: ["opened", "edited", "synchronize", "reopened", "labeled", "unlabeled"],
    });
    const job = contract.jobs.contract!;
    const checkout = job.steps.find((s) => s.uses === pinned("actions/checkout@v7"));
    expect(checkout?.with?.ref).toBe("${{ github.event.pull_request.head.sha }}");
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
    const command = job.steps.find((s) => s.run)!;
    expect(command.run).toBe('bun scripts/checks/check-contract-pr.ts --declared-base "$HEAD_SHA"');
    expect(command.env?.PR_NUMBER).toBe("${{ github.event.pull_request.number }}");
    expect(command.env?.GH_TOKEN).toBe("${{ github.token }}");
    expect(command.env?.PR_TITLE).toBe("${{ github.event.pull_request.title }}");
    expect(command.env?.PR_LABELS).toBe("${{ toJSON(github.event.pull_request.labels.*.name) }}");
  });
});

describe("runtime environment setup and proof budgets", () => {
  for (const [name, proofMinutes] of [
    ["unit", 30],
    ["runtime", 15],
    ["runtime_host", 45],
    ["determinism", 40],
  ] as const) {
    const job = ci.jobs[name]!;
    // Repeated changed tests share the unit job's prerequisites, not the native ones (#4109).
    const setup = job.steps.find(
      (s) =>
        s.run ===
        `bash scripts/ci-runtime-setup.sh${name === "unit" || name === "determinism" ? "" : " --native"}`,
    )!;
    const proof = job.steps.find((s) => s.id === "runtime_proof")!;
    test(`${name} retains a full proof budget after bounded environment setup`, () => {
      expect(setup["timeout-minutes"]).toBe(12);
      expect(proof["timeout-minutes"]).toBe(proofMinutes);
      expect(job["timeout-minutes"]).toBe(12 + proofMinutes + 3);
      expect(setup.if).toBeUndefined();
      expect(proof.if).toBeUndefined();
      expect(setup["continue-on-error"]).toBeUndefined();
      expect(proof["continue-on-error"]).toBeUndefined();
      expect(job.steps.indexOf(proof)).toBeGreaterThan(job.steps.indexOf(setup));
    });
    test(`${name} workflow guard rejects missing setup bounds, changed proof bounds and a shared job cap`, () => {
      const source = read("ci.yml");
      const mutate = (change: (job: Job) => void) => {
        const workflow = Bun.YAML.parse(source) as Workflow;
        change(workflow.jobs[name]!);
        return workflowProblems(Bun.YAML.stringify(workflow), "ci.yml");
      };
      expect(workflowProblems(source, "ci.yml")).toEqual([]);
      expect(
        mutate((j) => {
          delete j.steps.find((s) => s.run === setup.run)!["timeout-minutes"];
        }),
      ).toContain(`ci.yml: ${name}: environment setup must have its separate 12-minute limit`);
      for (const limit of [undefined, proofMinutes - 1, proofMinutes + 1]) {
        expect(
          mutate((j) => {
            j.steps.find((s) => s.run === proof.run)!["timeout-minutes"] = limit ?? null;
          }),
        ).toContain(`ci.yml: ${name}: proof must retain its ${proofMinutes}-minute limit`);
      }
      expect(
        mutate((j) => {
          j["timeout-minutes"] = proofMinutes;
        }),
      ).toContain(
        `ci.yml: ${name}: job limit must cover setup, proof and 3 minutes of other steps`,
      );
    });
    test(`${name} summary distinguishes setup infrastructure failure from proof failure`, () => {
      const summary = job.steps.find((s) => s.name === "Environment setup and proof outcomes")!;
      expect(summary).toBeDefined();
      expect(summary.if).toBe("always()");
      expect(summary.env).toEqual({
        SETUP_OUTCOME: "${{ steps.runtime_setup.outcome }}",
        PROOF_OUTCOME: "${{ steps.runtime_proof.outcome }}",
        PROOF_LIMIT_MINUTES: String(proofMinutes),
      });
      expect(setup.id).toBe("runtime_setup");
      expect(proof.id).toBe("runtime_proof");
      expect(job.steps.indexOf(summary)).toBeGreaterThan(job.steps.indexOf(proof));
      const dir = mkdtempSync(join(tmpdir(), "ci-phase-outcomes-"));
      try {
        for (const [setupOutcome, proofOutcome] of [
          ["failure", "skipped"],
          ["cancelled", "skipped"],
          ["success", "failure"],
          ["success", "success"],
        ]) {
          const output = join(dir, "summary.md");
          writeFileSync(output, "");
          const result = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", summary.run!], {
            env: {
              ...process.env,
              GITHUB_STEP_SUMMARY: output,
              SETUP_OUTCOME: setupOutcome!,
              PROOF_OUTCOME: proofOutcome!,
              PROOF_LIMIT_MINUTES: String(proofMinutes),
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(result.exitCode).toBe(0);
          expect(readFileSync(output, "utf8")).toBe(
            `Environment setup (infrastructure prerequisite, 12-minute limit): ${setupOutcome}\nProof (${proofMinutes}-minute limit): ${proofOutcome}\n`,
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("CI concurrency configuration (live scheduler proof remains separate)", () => {
  const push = (sha: string): Obj => ({ event_name: "push", ref: "refs/heads/main", sha });
  const pr = (number: number, sha: string): Obj => ({
    event_name: "pull_request",
    ref: `refs/pull/${number}/merge`,
    sha,
  });
  const key = (event: Obj) =>
    String((ci.concurrency as Obj).group).replace(
      /\$\{\{\s*([^}]*?)\s*\}\}/g,
      (_, expression: string) =>
        String(evaluate(expression, { github: { ...event, workflow: ci.name } })),
    );
  test("the evaluator preserves selected string values", () => {
    expect(
      evaluate("github.event_name == 'pull_request' && github.ref || github.sha", {
        github: push("a".repeat(40)),
      }),
    ).toBe("a".repeat(40));
    expect(
      evaluate("github.event_name == 'pull_request' && github.ref || github.sha", {
        github: pr(7, "b".repeat(40)),
      }),
    ).toBe("refs/pull/7/merge");
  });
  test("main commits cannot replace one another's pending group", () => {
    expect(key(push("a".repeat(40)))).not.toBe(key(push("b".repeat(40))));
  });
  test("superseded heads of one PR share a group, distinct PRs do not", () => {
    const first = key(pr(7, "a".repeat(40)));
    expect(first).toBe(key(pr(7, "b".repeat(40))));
    expect(first).not.toBe(key(pr(8, "a".repeat(40))));
    expect(first).not.toBe(key(push("a".repeat(40))));
  });
  test("only superseded PR executions cancel running work", () => {
    const expression = String((ci.concurrency as Obj)["cancel-in-progress"]).replace(
      /^\$\{\{\s*|\s*\}\}$/g,
      "",
    );
    expect(evaluate(expression, { github: push("a".repeat(40)) })).toBe(false);
    expect(evaluate(expression, { github: pr(7, "a".repeat(40)) })).toBe(true);
  });
});

describe("independent hosted proof after cheap gates", () => {
  const context = (selected = "true", result = "success", build = "success") => ({
    needs: {
      changeset: {
        result,
        outputs: {
          verify: selected,
          pack: selected,
          unit: selected,
          runtime: selected,
          runtime_host: selected,
          browser: selected,
          layout: selected,
          captures: selected,
          endurance: selected,
          determinism: selected,
          browser_determinism: selected,
        },
      },
      build: { result: build },
    },
  });
  test("independent categories depend only on metadata; the built-package categories also on the one workspace build (#5257)", () => {
    for (const name of [
      "verify",
      "pack",
      "unit",
      "runtime",
      "runtime_host",
      "browser",
      "layout",
      "captures",
      "endurance",
      "determinism",
      "browser_determinism",
    ]) {
      const consumer = (WORKSPACE_BUILD_CONSUMERS as readonly string[]).includes(name);
      expect(ci.jobs[name]!.needs).toEqual(consumer ? ["changeset", "build"] : "changeset");
      expect(evaluate(ci.jobs[name]!.if!, context())).toBe(true);
      expect(evaluate(ci.jobs[name]!.if!, context("false"))).toBe(false);
      // A failed or skipped build skips a consumer; the aggregate then refuses the selected category.
      for (const build of ["failure", "skipped", "cancelled"])
        expect(
          evaluate(ci.jobs[name]!.if!, context("true", "success", build)),
          `BUILD_${build}:${name}`,
        ).toBe(!consumer);
    }
    expect(ci.jobs.build!.needs).toBe("changeset");
    expect(evaluate(ci.jobs.build!.if!, context("false"))).toBe(false);
    for (const name of WORKSPACE_BUILD_CONSUMERS) {
      const one = context("false");
      (one.needs.changeset.outputs as Record<string, string>)[name] = "true";
      expect(evaluate(ci.jobs.build!.if!, one), `BUILD_FOR:${name}`).toBe(true);
    }
  });
  test("the aggregate observes every category even after an intentional skip or failed prerequisite", () => {
    expect(ci.jobs.proof!.needs).toEqual([
      "changeset",
      "verify",
      "pack",
      "unit",
      "runtime",
      "runtime_host",
      "browser",
      "layout",
      "captures",
      "endurance",
      "determinism",
      "browser_determinism",
    ]);
    expect(ci.jobs.proof!.if).toContain("always()");
    expect(evaluate(ci.jobs.proof!.if!, { cancelled: false })).toBe(true);
    expect(evaluate(ci.jobs.proof!.if!, { cancelled: true })).toBe(false);
  });
  test("draft or unaffected selections skip dependent jobs for forks and same-repository PRs", () => {
    for (const repo of [REPO, "odysseus/brain-kit"]) {
      const c = { github: pullRequest(repo), ...context("false") };
      expect(ci.jobs.changeset!.if).toBeUndefined();
      for (const name of [
        "verify",
        "pack",
        "unit",
        "runtime",
        "runtime_host",
        "browser",
        "layout",
        "captures",
        "endurance",
        "determinism",
        "browser_determinism",
      ])
        expect(evaluate(ci.jobs[name]!.if!, c)).toBe(false);
    }
  });
  test("a selected category runs on the planner's selection alone; no other output can skip it (#4107)", () => {
    for (const name of [
      "verify",
      "pack",
      "unit",
      "runtime",
      "runtime_host",
      "browser",
      "layout",
      "captures",
      "endurance",
      "determinism",
      "browser_determinism",
    ]) {
      const build = (WORKSPACE_BUILD_CONSUMERS as readonly string[]).includes(name)
        ? " && needs.build.result == 'success'"
        : "";
      expect(ci.jobs[name]!.if, `SELECTION_ALONE:${name}`).toBe(
        `\${{ !cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push') && needs.changeset.outputs.${name} == 'true'${build} }}`,
      );
      // The outputs retention used to set are gone; their absence must not skip a selected job.
      const selected = context();
      Object.assign(selected.needs.changeset.outputs, {
        run_browser: "false",
        run_layout: "false",
      });
      expect(evaluate(ci.jobs[name]!.if!, selected), `RETIRED_OUTPUT_IGNORED:${name}`).toBe(true);
    }
  });
});

describe("contributions execute without privileged credentials", () => {
  for (const { file, workflow } of workflows) {
    test(`${file}: no secret, write permission or privileged trigger`, () => {
      expect(read(file)).not.toMatch(
        /\bsecrets\.|pull_request_target|workflow_run|id-token|: write\b/,
      );
      expect(workflow.permissions).toEqual(
        file === "ci.yml" ? { contents: "read", actions: "read" } : { contents: "read" },
      );
      for (const job of Object.values(workflow.jobs)) {
        expect(job.permissions).toBeUndefined();
        expect(job["runs-on"]).toBe("ubuntu-24.04");
        const checkouts = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
        expect(checkouts.length).toBeGreaterThan(0);
        for (const step of checkouts) expect(step.with?.["persist-credentials"]).toBe(false);
      }
    });
    test(`${file}: run scripts interpolate no fork-controlled value`, () => {
      const allowed = new Set([
        "matrix.shard",
        "github.event_name",
        "github.base_ref",
        "github.event.before",
      ]);
      for (const job of Object.values(workflow.jobs))
        for (const step of job.steps) {
          for (const match of (step.run ?? "").matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g))
            expect([match[1], allowed.has(match[1]!)]).toEqual([match[1], true]);
        }
    });
  }
});

/**
 * The installed contract step, executed the way the runner executes it: its
 * env expressions substituted from an event context, then `bash -e`. The PR
 * lookup is a loopback server; the fixture repository has the remote-tracking
 * refs a full-history checkout fetches.
 */
describe("the contract gate compares each PR with the base it declares (#2650)", () => {
  const contract = workflows.find((w) => w.file === "contract.yml")!.workflow;
  const types = (contract.on.pull_request as Obj).types as string[];
  const step = Object.values(contract.jobs)
    .flatMap((job) => job.steps)
    .filter((s) => s.run);
  const COMPONENT = "docs/integration-contract/http.md";
  const OWN = "docs/integration-contract/wire.md";
  const LOWER = "feat/1665-lower";
  let repo = "";
  let heads: Record<"trunk" | "lower" | "upper" | "upperOwn", string>;
  let pulls: Record<string, { status: number; body?: Json }> = {};
  let server: ReturnType<typeof Bun.serve>;

  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const commit = (message: string) => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", message);
    return git(repo, "rev-parse", "HEAD");
  };
  const pull = (number: number, base: string, head: string, baseRepo = REPO): Obj => ({
    number,
    base: { ref: base, repo: { full_name: baseRepo } },
    head: { sha: head },
  });

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "contract-declared-base-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "odysseus@example.com");
    git(repo, "config", "user.name", "Odysseus");
    write(
      "scripts/checks/check-contract-pr.ts",
      readFileSync(join(ROOT, "scripts/checks/check-contract-pr.ts"), "utf8"),
    );
    write("scripts/lib/git.ts", readFileSync(join(ROOT, "scripts/lib/git.ts"), "utf8"));
    write("docs/integration-contract.md", "Index\n");
    write(COMPONENT, "Ithaca harbour v1\n");
    write(OWN, "Wire v1\n");
    const trunk = commit("trunk");
    git(repo, "checkout", "-qb", LOWER);
    write(COMPONENT, "Ithaca harbour v2\n");
    const lower = commit("lower layer changes the HTTP contract");
    git(repo, "checkout", "-qb", "upper");
    write("packages/core/src/voyage.ts", "export const leg = 2;\n");
    const upper = commit("upper layer changes code only");
    git(repo, "checkout", "-qb", "upper-own", lower);
    write(OWN, "Wire v2\n");
    const upperOwn = commit("upper layer changes its own contract");
    git(repo, "update-ref", "refs/remotes/origin/main", trunk);
    git(repo, "update-ref", `refs/remotes/origin/${LOWER}`, lower);
    heads = { trunk, lower, upper, upperOwn };
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const match = new URL(request.url).pathname.match(
          /^\/repos\/schlessera\/brain-kit\/pulls\/(\d+)$/,
        );
        const answer =
          match && request.headers.get("authorization") === "Bearer offline-fixture-token"
            ? pulls[match[1]!]
            : undefined;
        return answer
          ? Response.json(answer.body ?? { message: "refused" }, { status: answer.status })
          : Response.json({ message: "Not Found" }, { status: 404 });
      },
    });
  });
  afterAll(() => {
    server?.stop(true);
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  /** The step's exit code and output for one event context. */
  async function gate(event: {
    action: string;
    base_ref: string;
    number?: number;
    head: string;
    title: string;
    labels?: string[];
    headRepo?: string;
  }) {
    expect(step.length).toBe(1);
    const context: Obj = {
      event_name: "pull_request",
      repository: REPO,
      base_ref: event.base_ref,
      token: "offline-fixture-token",
      event: {
        action: event.action,
        pull_request: {
          ...(event.number === undefined ? {} : { number: event.number }),
          title: event.title,
          labels: (event.labels ?? []).map((name) => ({ name })),
          head: { sha: event.head, repo: { full_name: event.headRepo ?? REPO } },
        },
      },
    };
    const valueOf = (expression: string): string => {
      const pr = (context.event as Obj).pull_request as Obj;
      if (/^toJSON\(github\.event\.pull_request\.labels\.\*\.name\)$/.test(expression))
        return JSON.stringify((pr.labels as Obj[]).map((l) => l.name));
      const value = evaluateValue(expression, { github: context });
      if (value === null) return ""; // The runner renders a missing property as empty.
      if (typeof value !== "string" && typeof value !== "number")
        throw new Error(`no value for ${expression}`);
      return String(value);
    };
    const substitute = (text: string) =>
      text.replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (_, e: string) => valueOf(e));
    const env: Record<string, string> = {};
    for (const [key, raw] of Object.entries(step[0]!.env ?? {})) env[key] = substitute(String(raw));
    // Async: a synchronous spawn would block the loopback server it calls.
    const child = Bun.spawn(["bash", "-e", "-c", substitute(step[0]!.run!)], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        ...env,
        GITHUB_REPOSITORY: REPO,
        GITHUB_API_URL: server.url.href,
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      },
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr, env };
  }

  test("every trigger of an upper layer diffs against its parent, even when the event names main", async () => {
    pulls = { 12: { status: 200, body: pull(12, LOWER, heads.upper) } };
    expect(types).toEqual(["opened", "edited", "synchronize", "reopened", "labeled", "unlabeled"]);
    for (const action of types)
      for (const base_ref of ["main", LOWER]) {
        const result = await gate({
          action,
          base_ref,
          number: 12,
          head: heads.upper,
          title: "feat(core): chart the next leg",
        });
        expect({ action, base_ref, exit: result.exit, stderr: result.stderr }).toEqual({
          action,
          base_ref,
          exit: 0,
          stderr: "",
        });
        expect(result.stdout).toContain(`Contract base: origin/${LOWER}, declared by PR #12`);
        expect(result.stdout).toContain("not a contract change");
      }
  });

  test("an upper layer's own contract edit still needs its title and label", async () => {
    pulls = { 13: { status: 200, body: pull(13, LOWER, heads.upperOwn) } };
    const plain = await gate({
      action: "edited",
      base_ref: "main",
      number: 13,
      head: heads.upperOwn,
      title: "feat(core): chart the next leg",
    });
    expect(plain.exit).toBe(1);
    expect(plain.stderr).toContain(
      `${OWN} changed, but the title does not start with \`CONTRACT:\`.`,
    );
    expect(plain.stderr).not.toContain(COMPONENT);
    const marked = await gate({
      action: "labeled",
      base_ref: "main",
      number: 13,
      head: heads.upperOwn,
      title: "CONTRACT: feat(core): chart the next leg",
      labels: ["contract"],
    });
    expect([marked.exit, marked.stdout]).toEqual([0, expect.stringContaining("Contract change")]);
  });

  test("an ordinary PR against main is judged as before", async () => {
    pulls = { 14: { status: 200, body: pull(14, "main", heads.lower) } };
    const plain = await gate({
      action: "opened",
      base_ref: "main",
      number: 14,
      head: heads.lower,
      title: "feat(core): widen the harbour",
    });
    expect(plain.exit).toBe(1);
    expect(plain.stderr).toContain(
      `${COMPONENT} changed, but the title does not start with \`CONTRACT:\`.`,
    );
    expect(plain.stdout).toContain(
      "Contract base: origin/main, declared by PR #14; the event agrees.",
    );
    const marked = await gate({
      action: "edited",
      base_ref: "main",
      number: 14,
      head: heads.lower,
      title: "CONTRACT: feat(core): widen the harbour",
      labels: ["contract"],
    });
    expect(marked.exit).toBe(0);
  });

  test("an unreadable or unfetched declared base fails the gate instead of choosing main", async () => {
    pulls = {
      15: { status: 200, body: pull(15, "feat/1665-unfetched", heads.upper) },
      16: { status: 200, body: pull(16, LOWER, heads.upper, "odysseus/brain-kit") },
      17: { status: 200, body: pull(18, LOWER, heads.upper) },
    };
    const cases: [number | undefined, string][] = [
      [undefined, "PR_NUMBER is not a pull request number"],
      [404, "Reading PR #404 failed: HTTP 404"],
      [
        15,
        "PR #15 declares base feat/1665-unfetched, but the checkout has not fetched origin/feat/1665-unfetched",
      ],
      [16, "PR #16 declares a base outside schlessera/brain-kit"],
      [17, "The lookup for PR #17 did not return that pull request"],
    ];
    for (const [number, diagnostic] of cases) {
      const result = await gate({
        action: "edited",
        base_ref: "main",
        number,
        head: heads.upper,
        title: "feat(core): chart the next leg",
      });
      expect({ number, exit: result.exit, diagnostic: result.stderr.includes(diagnostic) }).toEqual(
        { number, exit: 2, diagnostic: true },
      );
      expect(result.stdout).not.toContain("Contract base");
    }
  });

  test("a fork's hostile title stays inert in the emitted contract step", async () => {
    const sentinel = join(repo, "pwned");
    pulls = { 7: { status: 200, body: pull(7, "main", heads.trunk) } };
    const result = await gate({
      action: "opened",
      base_ref: "main",
      number: 7,
      head: heads.trunk,
      headRepo: "odysseus/brain-kit",
      title: `CONTRACT: feat(core): $(touch ${sentinel}) \`touch ${sentinel}\``,
      labels: ["contract", `$(touch ${sentinel})`],
    });
    expect(result.env.PR_TITLE).toContain("$(touch");
    // Nothing in the title or labels was executed.
    expect(existsSync(sentinel)).toBe(false);
    // They were read, judged and rejected as text: the title claims a
    // contract change the empty diff does not make.
    expect(result.stderr).toContain(
      "The title starts with `CONTRACT:`, but docs/integration-contract.md and its authoritative components did not change.",
    );
    expect(result.exit).toBe(1);
  });
});

/** A property path's value, for building step env the way the runner does. */
function evaluateValue(path: string, context: Obj): Json {
  let value: Json = context;
  for (const part of path.split(".")) {
    value =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value[part] ?? null)
        : null;
  }
  return value;
}

describe("the workflow lint refuses unsafe or duplicate execution shapes", () => {
  const original = read("ci.yml");
  test("a valid authoritative workflow passes", () => {
    expect(workflowProblems(original, "ci.yml")).toEqual([]);
  });
  test("duplicate top-level YAML keys cannot hide a malformed workflow", () => {
    expect(workflowProblems(`name: CI\n${original}`, "ci.yml")).toContain(
      "ci.yml: duplicate top-level key name",
    );
  });
  test("an unmapped runner is rejected", () => {
    expect(
      workflowProblems(original.replaceAll("ubuntu-24.04", "depot-ubuntu-24.04"), "ci.yml"),
    ).toContain("ci.yml: changeset: unmapped GitHub-hosted runner");
  });
  test("provider routing cannot omit forks", () => {
    const bad = original.replace(
      "  changeset:\n",
      "  changeset:\n    if: github.event.pull_request.head.repo.full_name == github.repository\n",
    );
    expect(workflowProblems(bad, "ci.yml")).toContain(
      "ci.yml: changeset: provider routing must not exclude contributions",
    );
  });
  test("unexpected triggers fail", () => {
    expect(workflowProblems(original.replace("on:\n", "on:\n  release:\n"), "ci.yml")).toContain(
      "ci.yml: unexpected contribution triggers",
    );
  });
  test("secrets and privileged triggers fail", () => {
    expect(
      workflowProblems(original.replace("bun run lint", "echo ${{ secrets.NPM_TOKEN }}"), "ci.yml"),
    ).toContain("ci.yml: CI must not expose secrets or privileged triggers");
    expect(
      workflowProblems(original.replace("pull_request:", "pull_request_target:"), "ci.yml"),
    ).toContain("ci.yml: CI must not expose secrets or privileged triggers");
  });
  test("persisted checkout credentials fail", () => {
    expect(
      workflowProblems(
        original.replaceAll("persist-credentials: false", "persist-credentials: true"),
        "ci.yml",
      ),
    ).toContain("ci.yml: changeset: checkout credentials must not persist");
  });
  test("fork-controlled run interpolation fails", () => {
    expect(
      workflowProblems(
        original.replace("bun run lint", "echo ${{ github.event.pull_request.title }}"),
        "ci.yml",
      ),
    ).toContain(
      "ci.yml: changeset: untrusted expression in run script: github.event.pull_request.title",
    );
  });
  test("missing jobs and empty phases fail", () => {
    const obj = Bun.YAML.parse(original) as Workflow;
    delete obj.jobs.verify;
    expect(workflowProblems(Bun.YAML.stringify(obj), "ci.yml")).toContain(
      "ci.yml: missing or unexpected CI jobs",
    );
    obj.jobs.changeset.steps = [];
    expect(workflowProblems(Bun.YAML.stringify(obj), "ci.yml")).toContain(
      "ci.yml: changeset: executable steps must be nonempty",
    );
  });
  test("invalid YAML and a missing authoritative file cannot pass", () => {
    expect(workflowProblems("jobs: [", "ci.yml")).toEqual(["ci.yml: invalid YAML"]);
    const dir = mkdtempSync(join(tmpdir(), "ci-workflow-"));
    try {
      expect(checkCIWorkflows(dir)).toContain("ci.yml: missing authoritative GitHub workflow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the contract gate cannot take its base from the event (#2650)", () => {
    const contract = read("contract.yml");
    expect(workflowProblems(contract, "contract.yml")).toEqual([]);
    const problem =
      "contract.yml: contract: the comparison base must be the PR's declared base, read at run time, never the event's";
    const eventBase = contract
      .replace(
        "          EVENT_BASE_REF: ${{ github.base_ref }}\n",
        "          BASE_REF: origin/${{ github.base_ref }}\n",
      )
      .replace('--declared-base "$HEAD_SHA"', '"$BASE_REF" "$HEAD_SHA"');
    expect(workflowProblems(eventBase, "contract.yml")).toContain(problem);
    expect(
      workflowProblems(
        contract.replace(
          "          EVENT_BASE_REF:",
          "          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n          EVENT_BASE_REF:",
        ),
        "contract.yml",
      ),
    ).toContain(problem);
    expect(
      workflowProblems(
        contract.replace("          PR_NUMBER: ${{ github.event.pull_request.number }}\n", ""),
        "contract.yml",
      ),
    ).toContain(problem);
    expect(
      workflowProblems(
        contract.replace("          GH_TOKEN: ${{ github.token }}\n", ""),
        "contract.yml",
      ),
    ).toContain(problem);
  });
  test("an active Depot definition cannot coexist with GitHub CI", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-workflow-"));
    try {
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      mkdirSync(join(dir, ".depot/workflows"), { recursive: true });
      for (const file of CI_WORKFLOWS)
        writeFileSync(join(dir, ".github/workflows", file), read(file));
      writeFileSync(join(dir, ".github/workflows/project-sync.yml"), "");
      writeFileSync(join(dir, ".depot/workflows/ci.yml"), original);
      expect(checkCIWorkflows(dir)).toContain(
        "Active Depot CI workflow definitions must be removed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the workflow directories are read from the shared tree listing: an ignored local file is not a workflow (#5064)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-workflow-tree-"));
    try {
      copyWorkflowTree(dir);
      mkdirSync(join(dir, ".depot/workflows"), { recursive: true });
      writeFileSync(join(dir, ".gitignore"), "*.local.yml\n");
      git(dir, "init", "-q");
      git(dir, "add", ".");
      expect(checkCIWorkflows(dir), "TRACKED_WORKFLOWS_PASS").toEqual([]);
      // GitHub never sees an ignored file, so neither does the gate.
      writeFileSync(
        join(dir, ".github/workflows/odysseus.local.yml"),
        "name: scratch\non: push\njobs: {}\n",
      );
      writeFileSync(join(dir, ".depot/workflows/ithaca.local.yml"), original);
      expect(checkCIWorkflows(dir), "IGNORED_WORKFLOW_FILES_ARE_NOT_ENTRIES").toEqual([]);
      // An untracked file that is not ignored is in the listing, and is one.
      writeFileSync(
        join(dir, ".github/workflows/odysseus.yml"),
        "name: scratch\non: push\njobs: {}\n",
      );
      expect(
        checkCIWorkflows(dir).some((problem) => problem.startsWith("GitHub must contain only")),
        "UNTRACKED_WORKFLOW_IS_AN_ENTRY",
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("independent verification starts after metadata without waiting for packaging", () => {
  expect(ci.jobs.verify!.needs).toBe("changeset");
});

test("workflow guard rejects an omitted complete proof command and aggregate prerequisite", () => {
  const original = read("ci.yml");
  expect(
    workflowProblems(original.replace("bun scripts/ci-proof.ts runtime", "echo omitted"), "ci.yml"),
  ).toContain("ci.yml: runtime: complete proof command is missing");
  const workflow = Bun.YAML.parse(original) as Workflow;
  workflow.jobs.proof!.needs = ["changeset", "verify", "pack"];
  expect(workflowProblems(Bun.YAML.stringify(workflow), "ci.yml")).toContain(
    "ci.yml: proof: aggregate must observe every selected category",
  );
});

test("workflow cannot check out a different tree or impersonate candidate proof from draft or manual runs", () => {
  const text = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  expect(
    workflowProblems(
      text.replace("persist-credentials: false", "persist-credentials: false\n          ref: main"),
      "ci.yml",
    ).join("\n"),
  ).toContain("proof checkout must use the event candidate");
  expect(
    workflowProblems(
      text.replace(
        "name: ${{ github.event_name != 'pull_request' && 'integrated or exhaustive proof' || github.event.pull_request.draft && 'draft gates' || 'proof' }}",
        "name: proof",
      ),
      "ci.yml",
    ).join("\n"),
  ).toContain("must not impersonate candidate confirmation");
  // A draft run's aggregate keeps a distinct name, so its cheap success never stands as a ready PR's proof (#2363).
  expect(
    workflowProblems(
      text.replace("github.event.pull_request.draft && 'draft gates' || ", ""),
      "ci.yml",
    ).join("\n"),
  ).toContain("must not impersonate candidate confirmation");
});

test("browser and layout matrices match the shared shard table (#2414)", () => {
  const text = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  expect(workflowProblems(text, "ci.yml")).toEqual([]);
  const browserMatrix = text.indexOf("shard: [1, 2, 3]\n", text.indexOf("  browser:\n"));
  expect(browserMatrix).toBeGreaterThan(0);
  expect(
    workflowProblems(
      text.slice(0, browserMatrix) +
        "shard: [1, 2]\n" +
        text.slice(browserMatrix + "shard: [1, 2, 3]\n".length),
      "ci.yml",
    ).join("\n"),
  ).toContain("browser: matrix and shard divisor must match PROOF_SHARDS");
  expect(
    workflowProblems(
      text.replace(
        "browser --shard=${{ matrix.shard }}/3",
        "browser --shard=${{ matrix.shard }}/2",
      ),
      "ci.yml",
    ).join("\n"),
  ).toContain("browser: matrix and shard divisor must match PROOF_SHARDS");
  // Layout runs in four shards (#5808): the former three, in the matrix or the divisor, is refused.
  const layoutProblem = "ci.yml: layout: matrix and shard divisor must match PROOF_SHARDS";
  const layoutCommand = "layout --shard=${{ matrix.shard }}/4";
  expect(text.split(layoutCommand), "ONE_LAYOUT_COMMAND").toHaveLength(2);
  const layoutMatrix = text.indexOf("shard: [1, 2, 3, 4]\n", text.indexOf("  layout:\n"));
  expect(layoutMatrix).toBeGreaterThan(0);
  const withLayoutMatrix = (matrix: string) =>
    text.slice(0, layoutMatrix) +
    matrix +
    text.slice(layoutMatrix + "shard: [1, 2, 3, 4]\n".length);
  for (const [label, mutated] of [
    [
      "FORMER_THREE_SHARDS",
      withLayoutMatrix("shard: [1, 2, 3]\n").replace(
        layoutCommand,
        "layout --shard=${{ matrix.shard }}/3",
      ),
    ],
    ["THREE_SHARD_MATRIX", withLayoutMatrix("shard: [1, 2, 3]\n")],
    ["THREE_SHARD_DIVISOR", text.replace(layoutCommand, "layout --shard=${{ matrix.shard }}/3")],
    ["FIVE_SHARD_MATRIX", withLayoutMatrix("shard: [1, 2, 3, 4, 5]\n")],
    ["TWO_SHARD_DIVISOR", text.replace(layoutCommand, "layout --shard=${{ matrix.shard }}/2")],
  ] as const)
    expect(workflowProblems(mutated, "ci.yml"), label).toContain(layoutProblem);
});

test("runtime_host runs one native proof per matrix job, numbered by RUNTIME_HOST_PROOFS (#5808)", () => {
  const text = read("ci.yml"),
    problem =
      "ci.yml: runtime_host: matrix and part divisor must match RUNTIME_HOST_PROOFS, one proof per job",
    upload = "ci.yml: runtime_host: each part must upload its own receipts";
  expect(workflowProblems(text, "ci.yml")).toEqual([]);
  expect(ci.jobs.runtime_host!.strategy, "PARTS_FROM_THE_INVENTORY").toEqual({
    "fail-fast": false,
    matrix: { shard: runtimeHostParts() },
  });
  expect(
    ci.jobs.runtime_host!.steps.find((s) => s.id === "runtime_proof")!.run,
    "ONE_PROOF_PER_JOB",
  ).toBe(
    `bun scripts/ci-proof.ts runtime_host --shard=\${{ matrix.shard }}/${RUNTIME_HOST_PROOFS.length}`,
  );
  // The job's own strategy, found by the comment above it: browser's matrix reads the same.
  const anchor = "each job's divisor is that list's length (#5808).\n";
  const strategy = (body: string) => `${anchor}    strategy:\n${body}    steps:\n`;
  const current = strategy("      fail-fast: false\n      matrix:\n        shard: [1, 2, 3]\n");
  const command = "run: bun scripts/ci-proof.ts runtime_host --shard=${{ matrix.shard }}/3\n";
  const artifact = "name: runtime-host-proof-${{ matrix.shard }}\n";
  for (const site of [current, command, artifact])
    expect(text.split(site), `ONE_SITE: ${site}`).toHaveLength(2);
  const former = text
    .replace(current, `${anchor}    steps:\n`)
    .replace(command, "run: bun scripts/ci-proof.ts runtime_host\n")
    .replace(artifact, "name: runtime-host-proof\n");
  // The former single job running all three proofs serially is refused on both counts.
  expect(workflowProblems(former, "ci.yml"), "FORMER_SINGLE_JOB").toEqual([problem, upload]);
  for (const [label, from, to, refusal] of [
    ["NO_MATRIX", current, `${anchor}    steps:\n`, problem],
    [
      "TWO_PARTS",
      current,
      strategy("      fail-fast: false\n      matrix:\n        shard: [1, 2]\n"),
      problem,
    ],
    [
      "FOUR_PARTS",
      current,
      strategy("      fail-fast: false\n      matrix:\n        shard: [1, 2, 3, 4]\n"),
      problem,
    ],
    [
      "SECOND_MATRIX_DIMENSION",
      current,
      strategy(
        "      fail-fast: false\n      matrix:\n        shard: [1, 2, 3]\n        worker: [1, 2]\n",
      ),
      problem,
    ],
    ["FAIL_FAST", current, strategy("      matrix:\n        shard: [1, 2, 3]\n"), problem],
    ["ALL_PROOFS_IN_EACH_JOB", command, "run: bun scripts/ci-proof.ts runtime_host\n", problem],
    [
      "WRONG_DIVISOR",
      command,
      "run: bun scripts/ci-proof.ts runtime_host --shard=${{ matrix.shard }}/2\n",
      problem,
    ],
    ["SHARED_ARTIFACT", artifact, "name: runtime-host-proof\n", upload],
  ] as const) {
    expect(text.split(from), `ONE_SITE: ${label}`).toHaveLength(2);
    expect(workflowProblems(text.replace(from, to), "ci.yml"), label).toContain(refusal);
  }
});

test("small exact inventories wire bounded planner partitions into actual unit execution", () => {
  expect(ci.jobs.unit!.strategy).toEqual({
    "fail-fast": false,
    matrix: { shard: "${{ fromJSON(needs.changeset.outputs.unit_shards) }}" },
  });
  const step = ci.jobs.unit!.steps.find((s) => s.name === "Complete unit proof")!;
  expect(step.env?.UNIT_SHARDS).toBe("${{ strategy.job-total }}");
  expect(step.run).toBe('bun scripts/ci-proof.ts unit --shard=${{ matrix.shard }}/"$UNIT_SHARDS"');
});

test("a unit matrix or divisor that disagrees with the planner's partition set is refused (#4108)", () => {
  const text = read("ci.yml"),
    problem = "unit: matrix and shard divisor must come from the planner's unit_shards output";
  expect(workflowProblems(text, "ci.yml")).toEqual([]);
  const matrix = "        shard: ${{ fromJSON(needs.changeset.outputs.unit_shards) }}\n";
  for (const [label, from, to] of [
    ["LITERAL_FOUR_MATRIX", matrix, "        shard: [1, 2, 3, 4]\n"],
    ["LITERAL_EIGHT_MATRIX", matrix, "        shard: [1, 2, 3, 4, 5, 6, 7, 8]\n"],
    ["SECOND_MATRIX_DIMENSION", matrix, matrix + "        worker: [1, 2]\n"],
    [
      "LITERAL_DIVISOR",
      'unit --shard=${{ matrix.shard }}/"$UNIT_SHARDS"',
      "unit --shard=${{ matrix.shard }}/4",
    ],
    ["LITERAL_DIVISOR_VALUE", "UNIT_SHARDS: ${{ strategy.job-total }}", "UNIT_SHARDS: 4"],
    [
      "OUTPUT_NOT_FROM_PLANNER",
      "unit_shards: ${{ steps.plan.outputs.unit_shards }}",
      'unit_shards: "[1,2,3,4]"',
    ],
  ] as const) {
    expect(text.split(from), `ONE_SITE: ${label}`).toHaveLength(2);
    expect(workflowProblems(text.replace(from, to), "ci.yml"), label).toContain(
      `ci.yml: ${problem}`,
    );
  }
});

describe("repeated ci.yml steps live once, in a shared local action (#4675, #5259)", () => {
  // Edits one job's block of the workflow text, so the rule is proved on the file's own shape.
  const inJob = (text: string, job: string, edit: (block: string) => string) => {
    const start = text.indexOf(`\n  ${job}:\n`);
    expect(start, `JOB_FOUND: ${job}`).toBeGreaterThan(0);
    const next = text.slice(start + 1).search(/\n  [a-z_]+:\n/);
    const end = next < 0 ? text.length : start + 1 + next;
    const block = text.slice(start, end),
      edited = edit(block);
    expect(edited, `EDIT_APPLIED: ${job}`).not.toBe(block);
    return text.slice(0, start) + edited + text.slice(end);
  };
  /** The tree's actions with one action's text edited. */
  const withAction = (name: string, edit: (text: string) => string) => {
    const text = edit(ACTIONS[name]!.text);
    expect(text, `ACTION_EDIT_APPLIED: ${name}`).not.toBe(ACTIONS[name]!.text);
    return { ...ACTIONS, [name]: { text, action: Bun.YAML.parse(text) as any } };
  };

  test("the current ci.yml passes with no workflow edit", () => {
    expect(workflowProblems(read("ci.yml"), "ci.yml")).toEqual([]);
  });

  test("one diagnostic path list: a job's own paths come first, the shared list and its trailing negations after", () => {
    const upload = (name: string) =>
      String(
        ci.jobs[name]!.steps.find((s) => s.name === "Proof receipts and failure diagnostics")!.with!
          .path,
      )
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    const shared = upload("captures");
    expect(shared, "SHARED_LIST").toContain("packages/ui-react/.vitest-attachments/");
    expect(
      shared.slice(-2).every((line) => line.startsWith("!")),
      "NEGATIONS_LAST",
    ).toBe(true);
    for (const name of ["unit", "runtime", "runtime_host", "browser", "layout", "endurance"])
      expect(upload(name).slice(-shared.length), `SHARED_TAIL:${name}`).toEqual(shared);
    expect(upload("layout"), "OWN_PATHS_KEPT").toContain("tmp/hygiene-proof/");
  });

  test("a job that carries its own copy of a shared step fails naming the job and the action", () => {
    const inlined = inJob(read("ci.yml"), "layout", (block) =>
      block
        .replace(
          "        uses: ./.github/actions/proof-diagnostics\n",
          `        uses: ${pinned("actions/upload-artifact@v7")} # v7\n`,
        )
        .replace("          paths: |\n", "          path: |\n"),
    );
    expect(workflowProblems(inlined, "ci.yml")).toContain(
      "ci.yml: layout: must use the shared ./.github/actions/proof-diagnostics step, not a copy of it",
    );
    const plan = inJob(read("ci.yml"), "captures", (block) =>
      block.replace(
        "        uses: ./.github/actions/plan\n        with:\n          red-main-oid: ${{ needs.changeset.outputs.red_main_oid }}\n",
        "        env:\n          BASE_SHA: ${{ github.event.pull_request.base.sha }}\n          BEFORE_SHA: ${{ github.event.before }}\n          HEAD_SHA: ${{ github.event.pull_request.head.sha || github.sha }}\n          RED_MAIN_OID: ${{ needs.changeset.outputs.red_main_oid }}\n        run: bun scripts/ci-plan.ts\n",
      ),
    );
    expect(workflowProblems(plan, "ci.yml")).toEqual([
      "ci.yml: captures: must use the shared ./.github/actions/plan step, not a copy of it",
    ]);
  });

  test("a diagnostic upload that does not run after a failed step fails", () => {
    const text = inJob(read("ci.yml"), "endurance", (block) =>
      block.replace(
        "        if: always()\n        uses: ./.github/actions/proof-diagnostics\n",
        "        uses: ./.github/actions/proof-diagnostics\n",
      ),
    );
    const problems = workflowProblems(text, "ci.yml");
    expect(problems).toContain(
      "ci.yml: endurance: diagnostic upload must run always(), after a failed step too",
    );
    expect(problems).toContain('ci.yml: endurance: diagnostic upload if must be "always()"');
  });

  test("a different retention in the shared action fails every job that uses it", () => {
    const actions = withAction("proof-diagnostics", (text) =>
      text.replace("        retention-days: 7\n", "        retention-days: 3\n"),
    );
    const problems = workflowProblems(read("ci.yml"), "ci.yml", actions);
    for (const name of [
      "unit",
      "runtime",
      "runtime_host",
      "browser",
      "layout",
      "captures",
      "endurance",
    ])
      expect(problems).toContain(`ci.yml: ${name}: diagnostic upload retention-days must be 7`);
  });

  test("a recompute step without RED_MAIN_OID, or with a different value, fails naming the job", () => {
    const line = "          red-main-oid: ${{ needs.changeset.outputs.red_main_oid }}\n";
    const dropped = inJob(read("ci.yml"), "browser", (block) =>
      block.replace("        with:\n" + line, ""),
    );
    expect(workflowProblems(dropped, "ci.yml")).toContain(
      "ci.yml: browser: planner recompute step lacks RED_MAIN_OID",
    );
    const respelled = inJob(read("ci.yml"), "verify", (block) =>
      block.replace(line, line + "          base-sha: ${{ github.base_ref }}\n"),
    );
    expect(workflowProblems(respelled, "ci.yml")).toContain(
      "ci.yml: verify: planner recompute step must set BASE_SHA to ${{ github.event.pull_request.base.sha }}, as every copy does",
    );
    // The action's own default is the event's candidate; a different one fails every job.
    const actions = withAction("plan", (text) =>
      text.replace(
        "default: ${{ github.event.pull_request.head.sha || github.sha }}",
        "default: ${{ github.sha }}",
      ),
    );
    expect(workflowProblems(read("ci.yml"), "ci.yml", actions)).toContain(
      "ci.yml: unit: planner recompute step must set HEAD_SHA to ${{ github.event.pull_request.head.sha || github.sha }}, as every copy does",
    );
  });

  test("a step whose outputs a job reads cannot be a shared action, which publishes none", () => {
    const text = read("ci.yml"),
      plan = "        run: bun scripts/ci-plan.ts\n      - name: Validate requested candidate";
    expect(text.split(plan), "ONE_SITE").toHaveLength(2);
    const hidden = text
      .replace(
        plan,
        "        uses: ./.github/actions/plan\n      - name: Validate requested candidate",
      )
      .replace(
        /      - name: Plan affected fast and local checks\n        id: plan\n        env:\n(?:          .*\n)+?(?=        uses:)/,
        "      - name: Plan affected fast and local checks\n        id: plan\n",
      );
    expect(workflowProblems(hidden, "ci.yml")).toContain(
      "ci.yml: changeset: step plan's outputs are read, but ./.github/actions/plan publishes none; run the command in the step itself",
    );
  });

  test("an unknown local action, an undeclared input or a missing required one cannot pass unread", () => {
    const text = read("ci.yml");
    expect(
      workflowProblems(
        text.replace(
          "uses: ./.github/actions/workspace-build\n",
          "uses: ./.github/actions/odyssey\n",
        ),
        "ci.yml",
      ),
    ).toContain("ci.yml: local action ./.github/actions/odyssey has no composite steps");
    expect(
      workflowProblems(
        text.replace(
          "          red-main-oid: ${{ needs.changeset.outputs.red_main_oid }}\n",
          "          red-main-old: ${{ needs.changeset.outputs.red_main_oid }}\n",
        ),
        "ci.yml",
      ),
    ).toContain("ci.yml: local action ./.github/actions/plan declares no input red-main-old");
    expect(
      workflowProblems(
        inJob(text, "captures", (block) => block.replace("          name: captures-proof\n", "")),
        "ci.yml",
      ).join("\n"),
    ).toContain("local action ./.github/actions/proof-diagnostics requires input name");
    expect(
      workflowProblems(
        text.replace("uses: ./.github/actions/workspace-build\n", "uses: ./scripts/odyssey\n"),
        "ci.yml",
      ).join("\n"),
    ).toContain("is not a directory under .github/actions/");
  });
});

describe("the shared local actions obey the workflow rules (#5259)", () => {
  test("each action in the tree passes", () => {
    expect(Object.keys(ACTIONS).sort()).toEqual([
      "browser-determinism-diagnostics",
      "build-workspace",
      "determinism-diagnostics",
      "native-host-trace-start",
      "native-host-trace-stop",
      "pack-probe",
      "plan",
      "proof-diagnostics",
      "runtime-summary",
      "setup",
      "workspace-build",
    ]);
    for (const [name, { action, text }] of Object.entries(ACTIONS))
      expect({ name, problems: actionProblems(name, text, action) }).toEqual({
        name,
        problems: [],
      });
  });
  test("an interpolated run step, a missing shell, a secret, a JavaScript action or an unpinned action is refused", () => {
    const { text } = ACTIONS.plan!;
    for (const [label, mutated, problem] of [
      [
        "INTERPOLATED_RUN",
        text.replace(
          "run: bun scripts/ci-plan.ts",
          "run: bun scripts/ci-plan.ts ${{ inputs.head-sha }}",
        ),
        "run steps must not interpolate expressions; pass inputs through env",
      ],
      [
        "NO_SHELL",
        text.replace("    - shell: bash\n      env:", "    - env:"),
        "run steps must declare shell: bash",
      ],
      [
        "SECRET",
        text.replace("BASE_SHA: ${{ inputs.base-sha }}", "BASE_SHA: ${{ secrets.NPM_TOKEN }}"),
        "must not read secrets",
      ],
      [
        "JAVASCRIPT_ACTION",
        text.replace("using: composite", "using: node24"),
        "must be a composite action with steps",
      ],
      [
        "UNPINNED_ACTION",
        ACTIONS.setup!.text.replace(
          `${pinned("oven-sh/setup-bun@v2")} # v2`,
          "oven-sh/setup-bun@v2",
        ),
        "oven-sh/setup-bun@v2",
      ],
    ] as const) {
      expect(mutated, `MUTATION_APPLIED:${label}`).not.toBe(text);
      expect(
        actionProblems("plan", mutated, Bun.YAML.parse(mutated) as any).join("\n"),
        label,
      ).toContain(problem);
    }
  });
  test("the repository lint checks the actions directory", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-actions-"));
    try {
      copyWorkflowTree(root);
      expect(checkCIWorkflows(root), "COPIED_TREE_PASSES").toEqual([]);
      const target = join(root, ".github/actions/setup/action.yml");
      writeFileSync(
        target,
        readFileSync(target, "utf8").replace("    - shell: bash\n", "    - shell: sh\n"),
      );
      expect(checkCIWorkflows(root)).toContain(
        ".github/actions/setup: run steps must declare shell: bash",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("all unit partitions upload incremental memory diagnostics even after proof failure", () => {
  const upload = ci.jobs.unit!.steps.find((s) => s.uses === pinned("actions/upload-artifact@v7"))!;
  expect(upload.if).toBe("always()");
  expect(String(upload.with!.path).split("\n"), "UNIT_MEMORY_DIAGNOSTICS_RETAINED").toContain(
    "tmp/unit-memory.jsonl",
  );
});

test("the determinism job has the unit job's prerequisites and both aggregates observe it (#4109)", () => {
  const original = read("ci.yml");
  const job = ci.jobs.determinism!,
    unit = ci.jobs.unit!;
  const REPEAT =
    'bun scripts/ci-proof.ts determinism --shard=${{ matrix.shard }}/"$DETERMINISM_SHARDS"';
  const runs = (steps: typeof job.steps) => steps.filter((step) => step.run).map(command);
  // Changed files may drive real Chrome: the same install, plan and runtime setup as unit.
  for (const prerequisite of [
    "bun install --frozen-lockfile --backend=copyfile",
    "bun scripts/ci-plan.ts",
    "bash scripts/ci-runtime-setup.sh",
  ]) {
    expect(runs(unit.steps), prerequisite).toContain(prerequisite);
    expect(runs(job.steps), `UNIT_PREREQUISITE:${prerequisite}`).toContain(prerequisite);
  }
  expect(
    runs(job.steps).indexOf("bash scripts/ci-runtime-setup.sh"),
    "SETUP_BEFORE_REPETITION",
  ).toBeLessThan(runs(job.steps).indexOf(REPEAT));
  expect(runs(job.steps), "THE_PARTITION_COMMAND").toContain(REPEAT);
  expect(job.if).toBe(
    "${{ !cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push') && needs.changeset.outputs.determinism == 'true' }}",
  );
  expect((ci.jobs.changeset!.outputs as Obj).determinism).toBe(
    "${{ steps.plan.outputs.determinism }}",
  );
  const feedback = Bun.YAML.parse(read("heavy-feedback.yml")) as Workflow;
  expect(runs(feedback.jobs.determinism!.steps), "DRAFT_HEAVY_FEEDBACK_REPEATS_TOO").toContain(
    REPEAT,
  );
  expect(feedback.jobs.determinism!.strategy, "DRAFT_HEAVY_FEEDBACK_SPLITS_TOO").toEqual(
    job.strategy,
  );
  expect(feedback.jobs.aggregate!.needs).toContain("determinism");
  expect(workflowProblems(original, "ci.yml")).toEqual([]);
  expect(
    workflowProblems(
      original.replace(
        "captures, endurance, determinism, browser_determinism]",
        "captures, endurance, browser_determinism]",
      ),
      "ci.yml",
    ),
    "PROOF_MUST_OBSERVE_IT",
  ).toContain("ci.yml: proof: aggregate must observe every selected category");
  expect(
    workflowProblems(original.replace(`run: ${REPEAT}\n`, "run: echo omitted\n"), "ci.yml"),
  ).toContain("ci.yml: determinism: complete proof command is missing");
  expect(
    workflowProblems(
      original.replace(
        "needs.changeset.outputs.determinism == 'true' }}",
        "needs.changeset.outputs.unit == 'true' }}",
      ),
      "ci.yml",
    ),
  ).toContain("ci.yml: determinism: proof must run on its explicit planner selection alone");
  const withoutSetup =
    original.slice(0, original.indexOf("  determinism:\n")) +
    original
      .slice(original.indexOf("  determinism:\n"))
      .replace(
        "run: bash scripts/ci-runtime-setup.sh\n",
        "run: bash scripts/ci-runtime-setup.sh --native\n",
      );
  expect(workflowProblems(withoutSetup, "ci.yml"), "UNIT_SETUP_REQUIRED").toContain(
    "ci.yml: determinism: environment setup must have its separate 12-minute limit",
  );
});

test("the determinism matrix, divisor and step limit come from the planner and its one owner (#4117)", () => {
  const text = read("ci.yml"),
    job = ci.jobs.determinism!;
  expect(job.strategy).toEqual({
    "fail-fast": false,
    matrix: { shard: "${{ fromJSON(needs.changeset.outputs.determinism_shards) }}" },
  });
  const step = job.steps.find((s) => s.name === "Repeat changed Bun test files under CPU load")!;
  expect(step.env?.DETERMINISM_SHARDS).toBe("${{ strategy.job-total }}");
  expect(step.run).toBe(
    'bun scripts/ci-proof.ts determinism --shard=${{ matrix.shard }}/"$DETERMINISM_SHARDS"',
  );
  expect(step["timeout-minutes"], "STEP_LIMIT_HAS_ONE_OWNER").toBe(
    DETERMINISM_PARTITIONS.stepMinutes,
  );
  expect(
    job.steps.find((s) => s.uses === pinned("actions/upload-artifact@v7"))!.with!.name,
    "ONE_ARTIFACT_PER_PARTITION",
  ).toBe("determinism-proof-${{ matrix.shard }}");
  expect(workflowProblems(text, "ci.yml")).toEqual([]);
  const problem =
    "determinism: matrix and shard divisor must come from the planner's determinism_shards output";
  const matrix = "        shard: ${{ fromJSON(needs.changeset.outputs.determinism_shards) }}\n";
  for (const [label, from, to, refusal] of [
    ["LITERAL_ONE_MATRIX", matrix, "        shard: [1]\n", problem],
    ["LITERAL_MAXIMUM_MATRIX", matrix, "        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\n", problem],
    [
      "UNIT_PARTITIONS_AS_MATRIX",
      matrix,
      "        shard: ${{ fromJSON(needs.changeset.outputs.unit_shards) }}\n",
      problem,
    ],
    ["SECOND_MATRIX_DIMENSION", matrix, matrix + "        worker: [1, 2]\n", problem],
    ["NO_MATRIX", "    strategy:\n      fail-fast: false\n      matrix:\n" + matrix, "", problem],
    [
      "UNPARTITIONED_COMMAND",
      'determinism --shard=${{ matrix.shard }}/"$DETERMINISM_SHARDS"',
      "determinism",
      problem,
    ],
    [
      "LITERAL_DIVISOR",
      'determinism --shard=${{ matrix.shard }}/"$DETERMINISM_SHARDS"',
      "determinism --shard=${{ matrix.shard }}/2",
      problem,
    ],
    [
      "LITERAL_DIVISOR_VALUE",
      "DETERMINISM_SHARDS: ${{ strategy.job-total }}",
      "DETERMINISM_SHARDS: 2",
      problem,
    ],
    [
      "OUTPUT_NOT_FROM_PLANNER",
      "determinism_shards: ${{ steps.plan.outputs.determinism_shards }}",
      'determinism_shards: "[1]"',
      problem,
    ],
    [
      "SHARED_ARTIFACT_NAME",
      "        uses: ./.github/actions/determinism-diagnostics\n        with:\n          shard: ${{ matrix.shard }}",
      "        uses: ./.github/actions/determinism-diagnostics\n        with:\n          shard: shared",
      "determinism: each partition must upload its own receipts",
    ],
    [
      "STEP_LIMIT_NOT_THE_OWNERS",
      "        timeout-minutes: 40\n        env:\n          DETERMINISM_SHARDS:",
      "        timeout-minutes: 60\n        env:\n          DETERMINISM_SHARDS:",
      "determinism: proof must retain its 40-minute limit",
    ],
  ] as const) {
    expect(text.split(from), `ONE_SITE: ${label}`).toHaveLength(2);
    expect(workflowProblems(text.replace(from, to), "ci.yml"), label).toContain(
      `ci.yml: ${refusal}`,
    );
  }
});

test("runtime categories have distinct complete commands and strict aggregate dependencies", () => {
  const original = read("ci.yml");
  expect(
    workflowProblems(
      original.replace(
        "run: bun scripts/ci-proof.ts runtime\n",
        "run: bun scripts/ci-proof.ts runtime_host --shard=${{ matrix.shard }}/3\n",
      ),
      "ci.yml",
    ),
  ).toContain("ci.yml: runtime: complete proof command is missing");
  expect(
    workflowProblems(
      original.replace(
        "run: bun scripts/ci-proof.ts runtime_host --shard=${{ matrix.shard }}/3\n",
        "run: echo omitted\n",
      ),
      "ci.yml",
    ),
  ).toContain("ci.yml: runtime_host: complete proof command is missing");
  expect(
    workflowProblems(
      original.replace("unit, runtime, runtime_host, browser", "unit, runtime, browser"),
      "ci.yml",
    ),
  ).toContain("ci.yml: proof: aggregate must observe every selected category");
});

describe("verify partitioned setup and proof budgets", () => {
  test("verify retains separate one-minute partitions and exact 2+4+1 outer cap", () => {
    const job = ci.jobs.verify!;
    for (const [id, command, minutes] of [
      ["verify_install", "bun install --frozen-lockfile", 1],
      ["verify_plan", "bun scripts/ci-plan.ts", 1],
      ["verify_proof", "bun scripts/ci-runner.ts", 4],
    ] as const) {
      const step = job.steps.find((s) => s.id === id);
      expect(step?.run).toBe(command);
      expect(step?.["timeout-minutes"]).toBe(minutes);
      expect(step?.if).toBeUndefined();
      expect(step?.["continue-on-error"]).toBeUndefined();
    }
    expect(job["timeout-minutes"]).toBe(1 + 1 + 4 + 1);
  });
  test("verify workflow guard refuses missing partitions, wrong equality, omitted proof and conflated summary", () => {
    const mutate = (change: (job: Job) => void) => {
      const workflow = Bun.YAML.parse(read("ci.yml")) as Workflow;
      change(workflow.jobs.verify!);
      return workflowProblems(Bun.YAML.stringify(workflow), "ci.yml");
    };
    for (const id of ["verify_install", "verify_plan", "verify_proof"]) {
      expect(
        mutate((j) => {
          delete j.steps.find((s) => s.id === id)!["timeout-minutes"];
        }),
      ).toContain(
        `ci.yml: verify: ${id} must retain its separate ${id === "verify_proof" ? 4 : 1}-minute limit and command`,
      );
    }
    for (const cap of [6, 8])
      expect(
        mutate((j) => {
          j["timeout-minutes"] = cap;
        }),
      ).toContain("ci.yml: verify: job limit must equal 1+1+4+1 minutes");
    expect(
      mutate((j) => {
        j.steps.find((s) => s.id === "verify_proof")!.run = "echo skipped";
      }),
    ).toContain("ci.yml: verify: verify_proof must retain its separate 4-minute limit and command");
    expect(
      mutate((j) => {
        j.steps.find((s) => s.run === "bun scripts/ci-verify-summary.ts")!.env!.PROOF_OUTCOME =
          "${{ steps.verify_install.outcome }}";
      }),
    ).toContain(
      "ci.yml: verify: always summary must separate raw install, planning and proof outcomes and receipts",
    );
  });
});

test("verify summary keeps raw setup/proof outcomes and refuses missing completion even after step success", () => {
  const job = ci.jobs.verify!;
  const summary = job.steps.find((s) => s.run === "bun scripts/ci-verify-summary.ts")!;
  expect(summary.if).toBe("always()");
  expect(summary.env).toEqual({
    INSTALL_OUTCOME: "${{ steps.verify_install.outcome }}",
    PLAN_OUTCOME: "${{ steps.verify_plan.outcome }}",
    PROOF_OUTCOME: "${{ steps.verify_proof.outcome }}",
    CI_COMMAND_RECEIPTS: "tmp/verify-commands.jsonl",
  });
  const dir = mkdtempSync(join(tmpdir(), "verify-outcomes-"));
  try {
    const receipts = join(dir, "commands.jsonl");
    for (const [install, plan, proof, evidence, code] of [
      ["failure", "skipped", "skipped", "absent", 0],
      ["cancelled", "skipped", "skipped", "absent", 0],
      ["success", "failure", "skipped", "absent", 0],
      ["success", "success", "failure", "unfinished", 0],
      ["success", "success", "cancelled", "unfinished", 0],
      ["success", "success", "success", "absent", 1],
      ["success", "success", "success", "unfinished", 1],
      ["success", "success", "success", "complete", 0],
    ] as const) {
      rmSync(receipts, { force: true });
      if (evidence !== "absent")
        writeFileSync(
          receipts,
          JSON.stringify({ event: "start", id: "one", name: "strict typecheck" }) +
            "\n" +
            (evidence === "complete"
              ? JSON.stringify({ event: "finish", id: "one", exitCode: 0, signal: null }) +
                "\n" +
                JSON.stringify({ event: "complete" }) +
                "\n"
              : ""),
        );
      const output = join(dir, "summary.md");
      writeFileSync(output, "");
      const result = Bun.spawnSync([process.execPath, join(ROOT, "scripts/ci-verify-summary.ts")], {
        cwd: ROOT,
        env: {
          ...process.env,
          INSTALL_OUTCOME: install,
          PLAN_OUTCOME: plan,
          PROOF_OUTCOME: proof,
          CI_COMMAND_RECEIPTS: receipts,
          GITHUB_STEP_SUMMARY: output,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(code);
      const text = readFileSync(output, "utf8");
      expect(text).toContain(`Frozen install (1-minute setup partition): ${install}`);
      expect(text).toContain(`Affected planning (1-minute setup partition): ${plan}`);
      expect(text).toContain(
        `Strict types and selected fast tests (4-minute proof limit): ${proof}`,
      );
      expect(text).toContain(
        `Command completion evidence: ${evidence === "complete" ? "complete" : "missing"}`,
      );
      if (evidence === "unfinished")
        expect(text).toContain("Missing end receipt: strict typecheck; completion unknown");
      expect(text).toContain("forced job cancellation may prevent summary/cleanup");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify successful step requires final marker and zero unsignalled finishes", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-evidence-"));
  try {
    const start = { event: "start", id: "one", name: "strict typecheck" };
    for (const [label, end, marker, expected, message] of [
      [
        "finish without final marker",
        { event: "finish", exitCode: 0, signal: null },
        false,
        1,
        "finished successfully",
      ],
      [
        "nonzero finish",
        { event: "finish", exitCode: 3, signal: null },
        true,
        1,
        "failed (exit 3)",
      ],
      [
        "signal finish",
        { event: "finish", exitCode: 0, signal: "SIGTERM" },
        true,
        1,
        "terminated by signal SIGTERM (exit 0)",
      ],
      [
        "recorded interruption",
        { event: "interrupted", exitCode: 0, signal: null },
        false,
        1,
        "interrupted (exit 0, signal none)",
      ],
      ["start only", null, false, 1, "Missing end receipt: strict typecheck; completion unknown"],
      [
        "complete success",
        { event: "finish", exitCode: 0, signal: null },
        true,
        0,
        "finished successfully",
      ],
    ] as const) {
      const receipts = join(dir, "receipts.jsonl"),
        output = join(dir, "summary.md");
      writeFileSync(
        receipts,
        [start, ...(end ? [{ ...end, id: "one" }] : []), ...(marker ? [{ event: "complete" }] : [])]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
      writeFileSync(output, "");
      const child = Bun.spawnSync([process.execPath, join(ROOT, "scripts/ci-verify-summary.ts")], {
        cwd: ROOT,
        env: {
          ...process.env,
          INSTALL_OUTCOME: "success",
          PLAN_OUTCOME: "success",
          PROOF_OUTCOME: "success",
          CI_COMMAND_RECEIPTS: receipts,
          GITHUB_STEP_SUMMARY: output,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode, `VERIFY_SUCCESS_EVIDENCE: ${label}`).toBe(expected);
      const text = readFileSync(output, "utf8");
      expect(text, `VERIFY_COMMAND_ATTRIBUTION: ${label}`).toContain(message);
      if (end?.event === "interrupted") expect(text).not.toContain("Missing end receipt:");
      expect(text).not.toMatch(/timed out|timeout/i);
      expect(text).toContain(JSON.stringify(start));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the browser repetition job enters the pinned container as the browser jobs do, and both aggregates observe it (#4163)", () => {
  const original = read("ci.yml");
  const job = ci.jobs.browser_determinism!,
    layout = ci.jobs.layout!;
  const REPEAT =
    'bun scripts/ci-proof.ts browser_determinism --shard=${{ matrix.shard }}/"$BROWSER_REPEAT_SHARDS"';
  const runs = (steps: typeof job.steps) => steps.filter((step) => step.run).map(command);
  // A container job: the layout job's install and plan, and no native runtime setup.
  for (const prerequisite of ["bun install --frozen-lockfile", "bun scripts/ci-plan.ts"]) {
    expect(runs(layout.steps), prerequisite).toContain(prerequisite);
    expect(runs(job.steps), `CONTAINER_PREREQUISITE:${prerequisite}`).toContain(prerequisite);
  }
  expect(runs(job.steps)).toEqual([
    "bun install --frozen-lockfile",
    "bun scripts/ci-plan.ts",
    REPEAT,
  ]);
  expect(job.if).toBe(
    "${{ !cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push') && needs.changeset.outputs.browser_determinism == 'true' && needs.build.result == 'success' }}",
  );
  expect((ci.jobs.changeset!.outputs as Obj).browser_determinism).toBe(
    "${{ steps.plan.outputs.browser_determinism }}",
  );
  const feedback = Bun.YAML.parse(read("heavy-feedback.yml")) as Workflow;
  expect(
    runs(feedback.jobs.browser_determinism!.steps),
    "DRAFT_HEAVY_FEEDBACK_REPEATS_TOO",
  ).toContain(REPEAT);
  expect(feedback.jobs.browser_determinism!.strategy, "DRAFT_HEAVY_FEEDBACK_SPLITS_TOO").toEqual(
    job.strategy,
  );
  expect(feedback.jobs.aggregate!.needs).toContain("browser_determinism");
  expect(ci.jobs.proof!.needs).toContain("browser_determinism");
  expect(
    workflowProblems(
      original.replace("endurance, determinism, browser_determinism]", "endurance, determinism]"),
      "ci.yml",
    ),
    "PROOF_MUST_OBSERVE_IT",
  ).toContain("ci.yml: proof: aggregate must observe every selected category");
  expect(
    workflowProblems(original.replace(`run: ${REPEAT}\n`, "run: echo omitted\n"), "ci.yml"),
  ).toContain("ci.yml: browser_determinism: complete proof command is missing");
  expect(
    workflowProblems(
      original.replace(
        "needs.changeset.outputs.browser_determinism == 'true' && needs.build.result == 'success' }}",
        "needs.changeset.outputs.browser == 'true' && needs.build.result == 'success' }}",
      ),
      "ci.yml",
    ),
  ).toContain(
    "ci.yml: browser_determinism: proof must run on its explicit planner selection alone",
  );
  const withoutJob =
    original.slice(0, original.indexOf("  browser_determinism:\n    # A changed")) +
    original.slice(original.indexOf("  proof:\n"));
  expect(workflowProblems(withoutJob, "ci.yml"), "THE_JOB_IS_REQUIRED").toContain(
    "ci.yml: missing or unexpected CI jobs",
  );
});

test("the browser repetition matrix, divisor and step limit come from the planner and its one owner (#4163)", () => {
  const text = read("ci.yml"),
    job = ci.jobs.browser_determinism!;
  expect(job.strategy).toEqual({
    "fail-fast": false,
    matrix: { shard: "${{ fromJSON(needs.changeset.outputs.browser_determinism_shards) }}" },
  });
  const step = job.steps.find(
    (s) => s.name === "Repeat changed browser, layout and story specs under CPU load",
  )!;
  expect(step.env?.BROWSER_REPEAT_SHARDS).toBe("${{ strategy.job-total }}");
  expect(step.run).toBe(
    'bun scripts/ci-proof.ts browser_determinism --shard=${{ matrix.shard }}/"$BROWSER_REPEAT_SHARDS"',
  );
  expect(step["timeout-minutes"], "STEP_LIMIT_HAS_ONE_OWNER").toBe(
    BROWSER_DETERMINISM_PARTITIONS.stepMinutes,
  );
  expect(job["timeout-minutes"], "JOB_COVERS_THE_STEP").toBe(
    BROWSER_DETERMINISM_PARTITIONS.stepMinutes + 5,
  );
  expect(
    job.steps.find((s) => s.uses === pinned("actions/upload-artifact@v7"))!.with!.name,
    "ONE_ARTIFACT_PER_PARTITION",
  ).toBe("browser-determinism-proof-${{ matrix.shard }}");
  expect(workflowProblems(text, "ci.yml")).toEqual([]);
  const problem =
    "browser_determinism: matrix and shard divisor must come from the planner's browser_determinism_shards output";
  const matrix =
    "        shard: ${{ fromJSON(needs.changeset.outputs.browser_determinism_shards) }}\n";
  const command = 'browser_determinism --shard=${{ matrix.shard }}/"$BROWSER_REPEAT_SHARDS"';
  for (const [label, from, to, refusal] of [
    ["LITERAL_ONE_MATRIX", matrix, "        shard: [1]\n", problem],
    [
      "LITERAL_MAXIMUM_MATRIX",
      matrix,
      `        shard: [${Array.from({ length: BROWSER_DETERMINISM_PARTITIONS.max }, (_, index) => index + 1).join(", ")}]\n`,
      problem,
    ],
    [
      "THE_BUN_GATES_PARTITIONS_AS_MATRIX",
      matrix,
      "        shard: ${{ fromJSON(needs.changeset.outputs.determinism_shards) }}\n",
      problem,
    ],
    ["SECOND_MATRIX_DIMENSION", matrix, matrix + "        project: [visual, storybook]\n", problem],
    ["NO_MATRIX", "    strategy:\n      fail-fast: false\n      matrix:\n" + matrix, "", problem],
    ["UNPARTITIONED_COMMAND", command, "browser_determinism", problem],
    ["LITERAL_DIVISOR", command, "browser_determinism --shard=${{ matrix.shard }}/2", problem],
    [
      "LITERAL_DIVISOR_VALUE",
      "BROWSER_REPEAT_SHARDS: ${{ strategy.job-total }}",
      "BROWSER_REPEAT_SHARDS: 2",
      problem,
    ],
    [
      "OUTPUT_NOT_FROM_PLANNER",
      "browser_determinism_shards: ${{ steps.plan.outputs.browser_determinism_shards }}",
      'browser_determinism_shards: "[1]"',
      problem,
    ],
    [
      "SHARED_ARTIFACT_NAME",
      "        uses: ./.github/actions/browser-determinism-diagnostics\n        with:\n          shard: ${{ matrix.shard }}",
      "        uses: ./.github/actions/browser-determinism-diagnostics\n        with:\n          shard: shared",
      "browser_determinism: each partition must upload its own receipts",
    ],
    [
      "STEP_LIMIT_NOT_THE_OWNERS",
      "        timeout-minutes: 20\n        env:\n          BROWSER_REPEAT_SHARDS:",
      "        timeout-minutes: 45\n        env:\n          BROWSER_REPEAT_SHARDS:",
      "browser_determinism: proof must retain its 20-minute limit",
    ],
    [
      "JOB_LIMIT_BELOW_THE_STEP",
      "    # 20 minutes proof (build, image and repeated passes) + 5 minutes for other steps.\n    timeout-minutes: 25\n",
      "    timeout-minutes: 20\n",
      "browser_determinism: job limit must cover proof and 5 minutes of other steps",
    ],
  ] as const) {
    expect(text.split(from), `ONE_SITE: ${label}`).toHaveLength(2);
    expect(workflowProblems(text.replace(from, to), "ci.yml"), label).toContain(
      `ci.yml: ${refusal}`,
    );
  }
});

test("a main push whose metadata job fails still runs its selected proof (#2942)", () => {
  const ci = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { if?: string; steps?: { name?: string; id?: string }[] }>;
  };
  for (const name of [
    "verify",
    "pack",
    "unit",
    "runtime",
    "runtime_host",
    "browser",
    "layout",
    "captures",
    "endurance",
    "determinism",
    "browser_determinism",
  ]) {
    const condition = ci.jobs[name]!.if ?? "";
    // No implicit success(): a status function plus an explicit push alternative.
    expect(condition, `PUSH_PROOF_SURVIVES_METADATA_FAILURE:${name}`).toContain(
      "!cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push')",
    );
  }
  const steps = ci.jobs.changeset!.steps!.map((step) => step.id ?? step.name ?? "");
  const gate = steps.indexOf("Refuse doomed proof while main is red"),
    plan = steps.indexOf("plan");
  expect(gate, "RED_MAIN_GATE_RUNS_FIRST").toBeGreaterThan(-1);
  expect(gate).toBeLessThan(plan);
  // The planner is the only output-producing step, and it precedes every metadata gate that can fail.
  for (const gateStep of [
    "Lint, leakage and contribution workflow guards",
    "Env documentation matches its descriptors",
    "Validate all pending changeset package names",
    "Require a changeset for shipped package changes",
  ])
    expect(steps.indexOf(gateStep), `OUTPUTS_BEFORE_${gateStep}`).toBeGreaterThan(plan);
});

describe("workflow actions are pinned by commit (#4111)", () => {
  const sha = ACTION_PINS["actions/checkout@v7"];
  const workflow = (uses: string) =>
    `name: fixture\non: push\njobs:\n  one:\n    runs-on: ubuntu-24.04\n    steps:\n      - ${uses}\n      - run: echo done\n`;
  test("every workflow and local action in the repository names reviewed commits with their tag comment", () => {
    for (const file of readdirSync(join(ROOT, ".github/workflows")).sort())
      expect({ file, problems: actionPinProblems(read(file), file) }).toEqual({
        file,
        problems: [],
      });
    for (const [name, { text }] of Object.entries(ACTIONS))
      expect({ name, problems: actionPinProblems(text, name) }).toEqual({ name, problems: [] });
  });
  test("a tag, a branch, an unreviewed commit and a missing or wrong tag comment are refused", () => {
    expect(
      actionPinProblems(workflow(`uses: actions/checkout@${sha} # v7`), "fixture.yml"),
    ).toEqual([]);
    for (const [uses, reason] of [
      ["uses: actions/checkout@v7", "ACTION_BY_TAG"],
      ["uses: actions/checkout@main", "ACTION_BY_BRANCH"],
      [`uses: actions/checkout@${"0".repeat(40)} # v7`, "UNREVIEWED_COMMIT"],
      [`uses: actions/checkout@${sha}`, "MISSING_TAG_COMMENT"],
      [`uses: actions/checkout@${sha} # v6`, "WRONG_TAG_COMMENT"],
      [`uses: "actions/checkout@${sha}" # v7`, "QUOTED_REFERENCE"],
      ["uses: ./local-action", "LOCAL_ACTION"],
      ["uses: ./.github/actions/../../odyssey", "LOCAL_ACTION_OUTSIDE_THE_ACTIONS_DIRECTORY"],
      ["uses: ./.github/actions/setup/nested", "NESTED_LOCAL_ACTION"],
      ['uses: "./.github/actions/setup"', "QUOTED_LOCAL_ACTION"],
    ] as const)
      expect(actionPinProblems(workflow(uses), "fixture.yml").length, reason).toBeGreaterThan(0);
    // The repository's own composite actions are the one other reference (#5259).
    expect(
      actionPinProblems(workflow("uses: ./.github/actions/setup"), "fixture.yml"),
      "SHARED_LOCAL_ACTION",
    ).toEqual([]);
  });
  test("a reusable workflow call and a flow-style step cannot carry an unpinned action past the line check", () => {
    expect(
      actionPinProblems(
        "name: fixture\non: push\njobs:\n  call:\n    uses: odysseus/ithaca/.github/workflows/sail.yml@v1\n",
        "fixture.yml",
      ).length,
    ).toBeGreaterThan(0);
    expect(
      actionPinProblems(
        "name: fixture\non: push\njobs:\n  one:\n    runs-on: ubuntu-24.04\n    steps: [{ uses: actions/checkout@v7 }]\n",
        "fixture.yml",
      ).length,
    ).toBeGreaterThan(0);
  });
  test("the repository lint reports an unpinned action in any workflow file", () => {
    const root = mkdtempSync(join(tmpdir(), "action-pins-"));
    try {
      copyWorkflowTree(root);
      expect(checkCIWorkflows(root)).toEqual([]);
      const target = join(root, ".github/workflows/project-sync.yml");
      writeFileSync(
        target,
        readFileSync(target, "utf8").replace(
          `${pinned("actions/checkout@v7")} # v7`,
          "actions/checkout@v7",
        ),
      );
      expect(
        checkCIWorkflows(root).some(
          (problem) =>
            problem.startsWith("project-sync.yml:") && problem.includes("actions/checkout@v7"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("the repository lint reports an unpinned action in a local action", () => {
    const root = mkdtempSync(join(tmpdir(), "action-pins-"));
    try {
      copyWorkflowTree(root);
      const target = join(root, ".github/actions/workspace-build/action.yml");
      writeFileSync(
        target,
        readFileSync(target, "utf8").replace(
          `${pinned("actions/download-artifact@v8")} # v8`,
          "actions/download-artifact@v8",
        ),
      );
      expect(
        checkCIWorkflows(root).some(
          (problem) =>
            problem.startsWith(".github/actions/workspace-build/action.yml:") &&
            problem.includes("actions/download-artifact@v8"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("one workspace build per run feeds every built-package category, which never builds again (#5257)", () => {
  const original = read("ci.yml");
  expect(workflowProblems(original, "ci.yml")).toEqual([]);
  const build = ci.jobs.build!;
  expect(build.steps.filter((s) => s.run).map(command)).toEqual([
    "bun install --frozen-lockfile",
    "if [ -x /usr/bin/time ]; then /usr/bin/time -v bun run build --jobs=2; else bun run build --jobs=2; fi\n",
    `bun scripts/workspace-build-artifact.ts pack tmp/${WORKSPACE_BUILD_ARTIFACT}`,
  ]);
  const upload = build.steps.find((s) => s.uses === pinned("actions/upload-artifact@v7"))!;
  expect(upload.with, "AN_UNZIPPED_TAR_KEEPS_THE_BIN_MODES").toEqual({
    path: `tmp/${WORKSPACE_BUILD_ARTIFACT}`,
    archive: false,
    "if-no-files-found": "error",
    "retention-days": 1,
  });
  for (const name of WORKSPACE_BUILD_CONSUMERS) {
    const steps = ci.jobs[name]!.steps;
    const download = steps.find((s) => s.uses === pinned("actions/download-artifact@v8"));
    expect(download?.with, `DOWNLOADS:${name}`).toEqual({
      name: WORKSPACE_BUILD_ARTIFACT,
      path: "tmp",
    });
    expect(
      steps.some((s) => /\bbun run build\b/.test(s.run ?? "")),
      `NO_SECOND_BUILD:${name}`,
    ).toBe(false);
  }
  const feedback = Bun.YAML.parse(read("heavy-feedback.yml")) as Workflow;
  expect(feedback.jobs.build, "DRAFT_HEAVY_FEEDBACK_BUILDS_ONCE_TOO").toBeDefined();
  for (const [label, from, to, refusal] of [
    [
      "CONSUMER_BUILDS_AGAIN",
      "      - uses: ./.github/actions/pack-probe\n",
      "      - uses: ./.github/actions/pack-probe\n      - run: bun run build --jobs=2\n",
      "pack: must unpack the shared workspace build, not build again",
    ],
    [
      "CONSUMER_SKIPS_THE_UNPACK",
      "      - uses: ./.github/actions/pack-probe\n",
      "      - run: bun scripts/ci-pack.ts\n",
      "pack: must unpack the downloaded workspace build before its proof",
    ],
    [
      "PROOF_WITHOUT_THE_ARCHIVE",
      "          BRAIN_WORKSPACE_BUILD: tmp/workspace-build.tar\n        run: bun scripts/ci-proof.ts endurance\n",
      "          BRAIN_WORKSPACE_BUILD: tmp/other.tar\n        run: bun scripts/ci-proof.ts endurance\n",
      "endurance: must unpack the downloaded workspace build before its proof",
    ],
    [
      "BUILD_MISSES_A_CONSUMER",
      " || needs.changeset.outputs.endurance == 'true' || ",
      " || ",
      "build: must run on metadata whenever a consumer of the shared workspace build is selected",
    ],
    [
      "CONSUMER_IGNORES_A_FAILED_BUILD",
      "needs.changeset.outputs.layout == 'true' && needs.build.result == 'success' }}",
      "needs.changeset.outputs.layout == 'true' }}",
      "layout: proof must run on its explicit planner selection alone",
    ],
  ] as const) {
    expect(original.includes(from), `FIXTURE:${label}`).toBe(true);
    expect(workflowProblems(original.replace(from, to), "ci.yml"), label).toContain(
      `ci.yml: ${refusal}`,
    );
  }
  const zippedBuildAction = {
    ...ACTIONS,
    "build-workspace": {
      ...ACTIONS["build-workspace"]!,
      action: Bun.YAML.parse(
        ACTIONS["build-workspace"]!.text.replace("        archive: false\n", ""),
      ) as (typeof ACTIONS)[string]["action"],
    },
  };
  expect(workflowProblems(original, "ci.yml", zippedBuildAction), "ZIPPED_UPLOAD").toContain(
    "ci.yml: build: must build, pack and upload the unzipped workspace build archive",
  );
});

describe("the server-side merge workflow (#5259, #5620)", () => {
  const text = read("merge.yml");
  test("the workflow in the tree passes", () => {
    expect(mergeWorkflowProblems(text)).toEqual([]);
  });
  test("concurrency places real merges in FIFO merge-main with queue: max and isolates each dry run", () => {
    const workflow = Bun.YAML.parse(text) as Workflow & { concurrency: Obj };
    expect(workflow.concurrency.queue).toBe("max");
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    const group = String(workflow.concurrency.group);
    expect(group).toBe(
      "${{ inputs.dry_run && format('merge-dry-{0}', github.run_id) || 'merge-main' }}",
    );
    // Evaluate the branch condition for real vs dry runs.
    const resolveGroup = (dryRun: boolean, runId: number) =>
      dryRun ? `merge-dry-${runId}` : "merge-main";
    expect(resolveGroup(false, 101)).toBe("merge-main");
    expect(resolveGroup(false, 102)).toBe("merge-main");
    expect(resolveGroup(true, 101)).not.toBe("merge-main");
    expect(resolveGroup(true, 101)).not.toBe(resolveGroup(true, 102));
  });
  for (const [label, from, to, problem] of [
    [
      "PULL_REQUEST_TRIGGER",
      "on:\n  workflow_dispatch:\n",
      "on:\n  pull_request_target:\n  workflow_dispatch:\n",
      "a merge runs only on a manual dispatch",
    ],
    [
      "REAL_MERGE_BY_DEFAULT",
      "        description: Evaluate every gate and merge nothing\n        required: false\n        type: boolean\n        default: true\n",
      "        description: Evaluate every gate and merge nothing\n        required: false\n        type: boolean\n        default: false\n",
      "default to a dry run",
    ],
    [
      "WRITE_TOKEN",
      "  contents: read\n  actions: read\n",
      "  contents: write\n  actions: read\n",
      "the workflow token must stay read-only",
    ],
    [
      "CANCELLABLE_QUEUE",
      "  cancel-in-progress: false\n",
      "  cancel-in-progress: true\n",
      "never cancel each other",
    ],
    ["MISSING_QUEUE_MAX", "  queue: max\n", "", "queue: max"],
    ["SINGLE_QUEUE", "  queue: max\n", "  queue: single\n", "queue: max"],
    [
      "SHARED_DRY_RUN_GROUP",
      "  group: ${{ inputs.dry_run && format('merge-dry-{0}', github.run_id) || 'merge-main' }}\n",
      "  group: merge-main\n",
      "dry runs use a per-run group",
    ],
    [
      "PER_PR_GROUP",
      "  group: ${{ inputs.dry_run && format('merge-dry-{0}', github.run_id) || 'merge-main' }}\n",
      "  group: merge-${{ inputs.pr }}\n",
      "queue FIFO in merge-main",
    ],
    [
      "AMBIGUOUS_RUN_NAME",
      "run-name: ${{ inputs.dry_run && 'Dry-run merge' || 'Merge' }} of PR ${{ inputs.pr }}\n",
      "run-name: Merge of PR ${{ inputs.pr }}\n",
      "distinguish dry runs from real merges",
    ],
    [
      "PR_HEAD_CODE",
      "          persist-credentials: false\n          fetch-depth: 0\n",
      "          persist-credentials: false\n          fetch-depth: 0\n          ref: ${{ inputs.head_sha }}\n",
      "never a PR head",
    ],
    [
      "NO_BRANCH_GUARD",
      "        if: ${{ !inputs.dry_run && github.ref != 'refs/heads/main' }}\n",
      "        if: ${{ !inputs.dry_run && false }}\n",
      "refuse any ref but main",
    ],
    [
      "TOKEN_IN_A_DRY_RUN",
      "        id: token\n        if: ${{ !inputs.dry_run }}\n",
      "        id: token\n",
      "secrets may only mint the merge app's scoped token",
    ],
    [
      "WIDER_TOKEN",
      "          permission-workflows: write\n",
      "          permission-workflows: write\n          permission-administration: write\n",
      "secrets may only mint the merge app's scoped token",
    ],
    [
      "SECRET_ELSEWHERE",
      "          GH_TOKEN: ${{ github.token }}\n",
      "          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n",
      "secrets may only mint the merge app's scoped token",
    ],
    [
      "TOKEN_LEAKS_TO_A_STEP",
      "      - uses: ./.github/actions/setup\n",
      "      - uses: ./.github/actions/setup\n      - name: Ithaca\n        env:\n          T: ${{ steps.token.outputs.token }}\n        run: echo sailing\n",
      "the merge token may reach scripts/merge/land.ts only",
    ],
    [
      "INTERPOLATED_INPUT",
      "          exit 1\n",
      "          echo ${{ inputs.pr }}\n          exit 1\n",
      "untrusted expression in run script: inputs.pr",
    ],
    [
      "MERGE_COMMIT_BY_DEFAULT",
      "        options: [squash, merge]\n        default: squash\n",
      "        options: [squash, merge]\n        default: merge\n",
      "merge_method offers squash, the default, and merge",
    ],
    [
      "REBASE_OFFERED",
      "        options: [squash, merge]\n",
      "        options: [squash, merge, rebase]\n",
      "merge_method offers squash, the default, and merge",
    ],
  ] as const)
    test(`refuses ${label}`, () => {
      expect(text.split(from), `ONE_SITE:${label}`).toHaveLength(2);
      expect(mergeWorkflowProblems(text.replace(from, to)).join("\n"), label).toContain(problem);
    });
});
