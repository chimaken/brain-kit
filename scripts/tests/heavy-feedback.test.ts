/** Draft heavy feedback (#3272): exact live draft head, bounded yielding, never proof. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  admit,
  FEEDBACK_AGGREGATE,
  feedbackProblems,
  feedbackRequest,
  isMergeDryRun,
  requireLiveDraftHead,
  yieldReason,
} from "../merge/heavy-feedback";
import { FEEDBACK_GROUP, heavyFeedbackWorkflowProblems } from "../checks/check-ci-workflows";
import { expandWorkflow, loadActions } from "../merge/workflow-actions";
import { requestHeavyFeedback, type GH } from "../merge/request-heavy-feedback";
import { verifyIntegrationProof } from "../merge/integration-proof";
import type { API } from "../proof-api";

const ROOT = resolve(import.meta.dir, "../..");
const REPO = "odysseus/brain-kit";
const HEAD = "a".repeat(40),
  BASE = "b".repeat(40);
const request = { repository: REPO, pr: 7, head: HEAD };
const draft = {
  state: "open",
  draft: true,
  head: { sha: HEAD, repo: { full_name: REPO } },
  base: { sha: BASE, repo: { full_name: REPO } },
};

function fake(replies: Record<string, unknown>, paths: string[] = []): API {
  return {
    async json(path) {
      paths.push(path);
      if (!(path in replies)) throw new Error(`Unexpected request ${path}`);
      const reply = replies[path];
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply() : reply;
    },
    async log() {
      throw new Error("UNEXPECTED_LOG_READ");
    },
  };
}
const MERGES = "actions/workflows/merge.yml/runs?per_page=100";
const runs = (ids: number[]) => ({ workflow_runs: ids.map((id) => ({ id })) });
const idle = (pull: unknown = draft, others: number[] = []) => ({
  "pulls/7": pull,
  [MERGES]: { workflow_runs: [{ id: 30, status: "completed" }] },
  "actions/workflows/heavy-feedback.yml/runs?event=workflow_dispatch&status=in_progress&per_page=100":
    runs([41, ...others]),
  "actions/workflows/heavy-feedback.yml/runs?event=workflow_dispatch&status=queued&per_page=100":
    runs([]),
});

test("the live-head check admits only an open same-repository draft at the requested head", async () => {
  expect(await requireLiveDraftHead(fake({ "pulls/7": draft }), request)).toEqual({
    base: BASE,
    head: HEAD,
  });
  for (const [label, pull, message] of [
    [
      "MISMATCHED_SHA",
      { ...draft, head: { ...draft.head, sha: "c".repeat(40) } },
      "differs from the requested",
    ],
    ["READY_PR", { ...draft, draft: false }, "is ready"],
    ["CLOSED_PR", { ...draft, state: "closed" }, "is not open"],
    [
      "FOREIGN_HEAD",
      { ...draft, head: { ...draft.head, repo: { full_name: "suitor/brain-kit" } } },
      "is not a branch of",
    ],
  ] as const) {
    await expect(requireLiveDraftHead(fake({ "pulls/7": pull }), request), label).rejects.toThrow(
      message,
    );
  }
});

test("workflow inputs must be a positive PR number and an exact SHA", () => {
  const env = { FEEDBACK_PR: "7", FEEDBACK_HEAD_SHA: HEAD, GITHUB_REPOSITORY: REPO };
  expect(feedbackRequest(env)).toEqual(request);
  expect(() => feedbackRequest({ ...env, FEEDBACK_PR: "7; true" })).toThrow("positive PR number");
  expect(() => feedbackRequest({ ...env, FEEDBACK_HEAD_SHA: "main" })).toThrow(
    "exact 40-character head SHA",
  );
});

test("admission yields to a queued or running real merge, ignores dry runs and fails closed on unrecognized titles (#5259, #5620)", async () => {
  for (const status of ["queued", "in_progress", "waiting"]) {
    const merging = {
      ...idle(),
      [MERGES]: {
        workflow_runs: [
          { id: 33, status, display_title: "Merge of PR 7" },
          { id: 30, status: "completed" },
        ],
      },
    };
    expect(await yieldReason(fake(merging), 41), `YIELDS_TO_A_${status.toUpperCase()}_MERGE`).toBe(
      "the merge workflow is merging (run 33)",
    );
  }
  // Unfinished dry-run merge dispatches write nothing and must not block draft heavy feedback.
  const dryOnly = {
    ...idle(),
    [MERGES]: {
      workflow_runs: [
        { id: 34, status: "in_progress", display_title: "Dry-run merge of PR 7" },
        { id: 35, status: "queued", display_title: "Dry-run merge of PR 12" },
        { id: 30, status: "completed", display_title: "Merge of PR 4" },
      ],
    },
  };
  expect(await yieldReason(fake(dryOnly), 41), "DRY_RUN_DOES_NOT_BLOCK_FEEDBACK").toBeUndefined();
  // When both a dry run and a real merge are unfinished, only the real merge blocks admission.
  const mixed = {
    ...idle(),
    [MERGES]: {
      workflow_runs: [
        { id: 34, status: "in_progress", display_title: "Dry-run merge of PR 7" },
        { id: 36, status: "in_progress", display_title: "Merge of PR 9" },
      ],
    },
  };
  expect(await yieldReason(fake(mixed), 41), "MIXED_NAMES_ONLY_REAL_MERGE").toBe(
    "the merge workflow is merging (run 36)",
  );
  // Fail closed when a run title is absent or malformed.
  for (const [label, run] of [
    ["MISSING_TITLE", { id: 37, status: "in_progress" }],
    [
      "MALFORMED_DRY_RUN",
      { id: 38, status: "in_progress", display_title: "Dry-run merge of PR 7; extra" },
    ],
    ["ZERO_PR", { id: 39, status: "in_progress", display_title: "Dry-run merge of PR 0" }],
  ] as const) {
    expect(isMergeDryRun(run), label).toBe(false);
    expect(
      await yieldReason(fake({ ...idle(), [MERGES]: { workflow_runs: [run] } }), 41),
      `FAIL_CLOSED:${label}`,
    ).toBe(`the merge workflow is merging (run ${run.id})`);
  }
  expect(await yieldReason(fake(idle()), 41), "FINISHED_MERGES_ADMIT").toBeUndefined();
  expect(await yieldReason(fake(idle(draft, [52])), 41), "ONE_OTHER_RUN_FILLS_THE_SLOTS").toContain(
    "52",
  );
  expect(
    await yieldReason(fake({ ...idle(), [MERGES]: {} }), 41).catch(String),
    "UNREADABLE_QUEUE_FAILS_CLOSED",
  ).toContain("Missing merge workflow run inventory");
  // One list call per check: the shared API budget pays for every poll.
  const paths: string[] = [];
  await yieldReason(fake(idle(), paths), 41);
  expect(
    paths.filter((path) => path.includes("merge.yml")),
    "ONE_MERGE_LIST_CALL",
  ).toEqual([MERGES]);
});

test("a waiting admission rechecks the live head and stays bounded", async () => {
  let clock = 0;
  const waits: string[] = [];
  const options = {
    ownRun: 41,
    clock: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    log: (line: string) => waits.push(line),
    waitMs: 90_000,
    pollMs: 30_000,
  };
  await expect(
    admit(() => fake(idle(draft, [52])), request, options),
    "BOUNDED_WAIT",
  ).rejects.toThrow("yielded for the whole admission window");
  expect(waits).toHaveLength(3);
  clock = 0;
  let polls = 0;
  const pushedWhileWaiting = () =>
    ++polls > 1 ? { ...draft, head: { ...draft.head, sha: "c".repeat(40) } } : draft;
  await expect(
    admit(() => fake(idle(pushedWhileWaiting, [52])), request, options),
    "PUSH_REFUSES_WAITING_RUN",
  ).rejects.toThrow("differs from the requested");
  expect(await admit(() => fake(idle()), request, options)).toEqual({ base: BASE, head: HEAD });
});

test("the request script reads the live head, dispatches it from the default branch and returns the run identity", async () => {
  const calls: { args: string[]; input?: string }[] = [];
  const gh =
    (pull: unknown): GH =>
    async (args, input) => {
      calls.push({ args, input });
      if (args.join(" ") === `api repos/${REPO}/pulls/7`) return JSON.stringify(pull);
      if (args.join(" ") === `api repos/${REPO}`) return JSON.stringify({ default_branch: "main" });
      // Like GitHub, the dispatch answers with an empty body unless the request asks for its run details.
      if (
        args.join(" ") ===
        `api --method POST repos/${REPO}/actions/workflows/heavy-feedback.yml/dispatches --input -`
      )
        return JSON.parse(input!).return_run_details !== true
          ? ""
          : JSON.stringify({
              workflow_run_id: 99,
              run_url: `https://api.github.com/repos/${REPO}/actions/runs/99`,
              html_url: `https://github.com/${REPO}/actions/runs/99`,
            });
      throw new Error(`Unexpected gh ${args.join(" ")}`);
    };
  expect(await requestHeavyFeedback(gh(draft), REPO, 7)).toEqual({
    pr: 7,
    head: HEAD,
    base: BASE,
    workflow: "heavy-feedback.yml",
    run: 99,
    url: `https://github.com/${REPO}/actions/runs/99`,
    api: `https://api.github.com/repos/${REPO}/actions/runs/99`,
  });
  expect(JSON.parse(calls.at(-1)!.input!)).toEqual({
    ref: "main",
    inputs: { pr: "7", head_sha: HEAD },
    return_run_details: true,
  });
  calls.length = 0;
  await expect(
    requestHeavyFeedback(gh({ ...draft, draft: false }), REPO, 7),
    "READY_REQUEST_REFUSED",
  ).rejects.toThrow("is ready");
  expect(
    calls.some((call) => call.args.includes("POST")),
    "NO_DISPATCH_AFTER_REFUSAL",
  ).toBe(false);
});

test("the feedback aggregate requires its own cadence and every selected category", () => {
  const outputs = {
    cadence: "feedback-heavy",
    verify: "true",
    pack: "false",
    unit: "true",
    browser: "false",
    layout: "false",
    captures: "false",
    runtime: "false",
    runtime_host: "false",
    endurance: "false",
    determinism: "true",
    browser_determinism: "true",
  };
  const needs: Record<string, { result: string; outputs?: Record<string, string> }> = {
    changeset: { result: "success", outputs },
    verify: { result: "success" },
    unit: { result: "success" },
    determinism: { result: "success" },
    browser_determinism: { result: "success" },
    ...Object.fromEntries(
      ["pack", "browser", "layout", "captures", "runtime", "runtime_host", "endurance"].map(
        (name) => [name, { result: "skipped" }],
      ),
    ),
  };
  expect(feedbackProblems(needs)).toEqual([]);
  // Draft heavy feedback repeats the changed Bun tests too (#4109).
  expect(
    feedbackProblems({ ...needs, determinism: { result: "skipped" } }),
    "FEEDBACK_REQUIRES_SELECTED_DETERMINISM",
  ).toEqual(["determinism: selected proof did not pass (skipped)"]);
  // And its changed browser, layout and story specs, in the pinned container (#4163).
  expect(
    feedbackProblems({ ...needs, browser_determinism: { result: "skipped" } }),
    "FEEDBACK_REQUIRES_SELECTED_BROWSER_REPETITION",
  ).toEqual(["browser_determinism: selected proof did not pass (skipped)"]);
  expect(feedbackProblems({ ...needs, browser_determinism: { result: "failure" } })).toEqual([
    "browser_determinism: selected proof did not pass (failure)",
  ]);
  expect(feedbackProblems({ ...needs, unit: { result: "failure" } })).toEqual([
    "unit: selected proof did not pass (failure)",
  ]);
  expect(
    feedbackProblems({
      ...needs,
      changeset: { result: "success", outputs: { ...outputs, cadence: "confirmation" } },
    }),
  ).toEqual(["admission did not plan a feedback-heavy selection"]);
});

test("feedback runs ci.yml's proof topology: a runtime_host or layout job of the former shape is refused (#5808)", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const text = readFileSync(join(ROOT, ".github/workflows/heavy-feedback.yml"), "utf8");
  expect(heavyFeedbackWorkflowProblems(text, ci)).toEqual([]);
  const workflow = Bun.YAML.parse(text) as any;
  expect(workflow.jobs.runtime_host.strategy, "ONE_JOB_PER_NATIVE_PROOF").toEqual({
    "fail-fast": false,
    matrix: { shard: [1, 2, 3] },
  });
  expect(workflow.jobs.layout.strategy.matrix.shard, "FOUR_LAYOUT_SHARDS").toEqual([1, 2, 3, 4]);
  const mirror = (name: string) =>
    `heavy-feedback.yml: ${name}: must be ci.yml's ${name} job, checking out the requested head and planning it against the admitted PR base; edit both files`;
  for (const [label, from, to, name] of [
    [
      "NO_RUNTIME_HOST_MATRIX",
      "(#5808).\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [1, 2, 3]\n",
      "(#5808).\n",
      "runtime_host",
    ],
    [
      "ALL_NATIVE_PROOFS_IN_ONE_JOB",
      "run: bun scripts/ci-proof.ts runtime_host --shard=${{ matrix.shard }}/3\n",
      "run: bun scripts/ci-proof.ts runtime_host\n",
      "runtime_host",
    ],
    [
      "SHARED_NATIVE_ARTIFACT",
      "name: runtime-host-proof-${{ matrix.shard }}\n",
      "name: runtime-host-proof\n",
      "runtime_host",
    ],
    [
      "THREE_LAYOUT_SHARDS",
      "        shard: [1, 2, 3, 4]\n",
      "        shard: [1, 2, 3]\n",
      "layout",
    ],
    [
      "THREE_LAYOUT_DIVISOR",
      "layout --shard=${{ matrix.shard }}/4",
      "layout --shard=${{ matrix.shard }}/3",
      "layout",
    ],
  ] as const) {
    expect(text.split(from), `ONE_SITE: ${label}`).toHaveLength(2);
    expect(heavyFeedbackWorkflowProblems(text.replace(from, to), ci), label).toContain(
      mirror(name),
    );
  }
});

test("the workflow is ci.yml's category jobs with per-PR cancellation and an aggregate never named proof", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const text = readFileSync(join(ROOT, ".github/workflows/heavy-feedback.yml"), "utf8");
  expect(heavyFeedbackWorkflowProblems(text, ci)).toEqual([]);
  const workflow = Bun.YAML.parse(text) as any,
    source = Bun.YAML.parse(ci) as any;
  // The steps each job runs, its local actions (#5259) expanded.
  const runs = expandWorkflow(workflow, loadActions(ROOT)) as any;
  expect(workflow.concurrency).toEqual({
    group: "heavy-feedback-${{ github.event.pull_request.number || inputs.pr }}",
    "cancel-in-progress": true,
  });
  expect(FEEDBACK_GROUP).toBe(workflow.concurrency.group);
  expect(workflow.jobs.aggregate.name).toBe(FEEDBACK_AGGREGATE);
  expect(
    Object.entries(workflow.jobs).map(([id, job]: [string, any]) => job.name ?? id),
  ).not.toContain("proof");
  expect(workflow.on.pull_request.types, "PUSH_CANCELS_FEEDBACK").toContain("synchronize");
  // Feedback on a head containing main's recorded bad commit is refused like proof (#2942).
  const admission = runs.jobs.changeset.steps.map((step: any) => step.run ?? step.uses);
  expect(admission.indexOf("bun scripts/red-main-cli.ts gate"), "RED_MAIN_GATE").toBeGreaterThan(
    admission.lastIndexOf(
      'bun install --frozen-lockfile ${INSTALL_BACKEND:+--backend="$INSTALL_BACKEND"}',
    ),
  );
  expect(admission.indexOf("bun scripts/red-main-cli.ts gate"), "GATE_BEFORE_PLAN").toBeLessThan(
    admission.indexOf("bun scripts/ci-plan.ts"),
  );
  expect(
    workflow.jobs.changeset.steps.find(
      (step: any) => step.run === "bun scripts/red-main-cli.ts gate",
    ).env,
  ).toEqual({ PR_NUMBER: "${{ inputs.pr }}" });
  expect(
    heavyFeedbackWorkflowProblems(
      text.replace(
        "run: bun scripts/red-main-cli.ts gate",
        "run: bun scripts/red-main-cli.ts noop",
      ),
      ci,
    ).join("\n"),
    "GATE_REQUIRED",
  ).toContain("admission must refuse a head while main is red");
  for (const name of ["unit", "runtime_host", "browser"]) {
    // Only the checkout ref and the planner's inputs differ.
    const pins = (job: any) =>
      job.steps
        .filter((step: any) => step.uses)
        .map((step: any) =>
          step.uses === "./.github/actions/plan"
            ? step.uses
            : `${step.uses} ${JSON.stringify({ ...step.with, ref: undefined })}`,
        );
    expect(pins(workflow.jobs[name]), `${name}_SAME_PINS`).toEqual(pins(source.jobs[name]));
    expect(workflow.jobs[name].steps.map((step: any) => step.run ?? step.uses)).toEqual(
      source.jobs[name].steps.map((step: any) => step.run ?? step.uses),
    );
    expect(workflow.jobs[name]["timeout-minutes"]).toBe(source.jobs[name]["timeout-minutes"]);
  }
  for (const [label, mutated, problem] of [
    [
      "NO_CANCELLATION",
      text.replace("cancel-in-progress: true", "cancel-in-progress: false"),
      "at most one draft heavy run per PR",
    ],
    [
      "GLOBAL_GROUP",
      text.replace(FEEDBACK_GROUP, "heavy-feedback"),
      "at most one draft heavy run per PR",
    ],
    [
      "NAMED_PROOF",
      text.replace(`name: ${FEEDBACK_AGGREGATE}`, "name: proof"),
      "never be named proof",
    ],
    // A composite action publishes no outputs: admission's selection would be empty and every category skipped.
    [
      "PLAN_OUTPUTS_HIDDEN",
      text.replace(
        "        env:\n          BASE_SHA: ${{ steps.admit.outputs.base_sha }}\n          HEAD_SHA: ${{ inputs.head_sha }}\n          FEEDBACK_PR: ${{ inputs.pr }}\n        run: bun scripts/ci-plan.ts\n",
        "        uses: ./.github/actions/plan\n        with:\n          base-sha: ${{ steps.admit.outputs.base_sha }}\n          head-sha: ${{ inputs.head_sha }}\n          feedback-pr: ${{ inputs.pr }}\n",
      ),
      "changeset: step plan's outputs are read, but ./.github/actions/plan publishes none",
    ],
    [
      "DRIFTED_LIMIT",
      text.replace("timeout-minutes: 45", "timeout-minutes: 44"),
      "unit: must be ci.yml's unit job",
    ],
    [
      "DRIFTED_PIN",
      text.replace('          node-version: "24"', '          node-version: "22"'),
      "pack: must be ci.yml's pack job",
    ],
    [
      "INLINED_COPY",
      text.replace(
        "      - name: Download the shared workspace build\n        uses: ./.github/actions/workspace-build\n",
        "      - name: Download the shared workspace build\n        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8\n        with:\n          name: workspace-build.tar\n          path: tmp\n",
      ),
      "pack: must be ci.yml's pack job",
    ],
    [
      "MAIN_CHECKOUT",
      text.replace(
        "          ref: ${{ inputs.head_sha }}\n          persist-credentials: false\n          fetch-depth: 0\n      # Native source freezes",
        "          persist-credentials: false\n          fetch-depth: 0\n      # Native source freezes",
      ),
      "unit: must be ci.yml's unit job",
    ],
  ] as const) {
    expect(mutated, `MUTATION_APPLIED:${label}`).not.toBe(text);
    expect(heavyFeedbackWorkflowProblems(mutated, ci).join("\n"), label).toContain(problem);
  }
  // A change to a category job in ci.yml alone leaves feedback stale.
  expect(
    heavyFeedbackWorkflowProblems(
      text,
      ci.replace("timeout-minutes: 45", "timeout-minutes: 44"),
    ).join("\n"),
    "CI_EDIT_ALONE",
  ).toContain("unit: must be ci.yml's unit job");
});

test("the merge gate refuses a PR whose only heavy evidence is a draft heavy feedback run", async () => {
  const candidate = { repository: `https://github.com/${REPO}`, pr: 7, head: HEAD, base: BASE };
  const run = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    run_attempt: 1,
    event: "pull_request",
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    repository: { html_url: candidate.repository },
    head_repository: { html_url: candidate.repository },
    pull_requests: [{ number: 7 }],
    ...extra,
  });
  const job = (name: string, conclusion = "success") => ({
    id: name.length,
    name,
    status: "completed",
    conclusion,
    run_id: 17,
    head_sha: HEAD,
  });
  const paths: string[] = [];
  const api = fake(
    {
      // The draft ci.yml run passed its cheap gates and skipped every heavy category.
      [`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]: {
        workflow_runs: [run(17)],
      },
      [`actions/workflows/contract.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]: {
        workflow_runs: [run(18)],
      },
      "actions/runs/17/attempts/1/jobs?per_page=100": {
        total_count: 3,
        jobs: [job("changeset"), job("draft gates"), job("unit", "skipped")],
      },
      // The feedback run ran the heavy categories, but the gate never reads it.
      [`actions/workflows/heavy-feedback.yml/runs?event=workflow_dispatch&head_sha=${HEAD}&per_page=10`]:
        { workflow_runs: [run(21, { event: "workflow_dispatch", pull_requests: [] })] },
    },
    paths,
  );
  await expect(
    verifyIntegrationProof("unused", REPO, candidate, api, () => {
      throw new Error("UNEXPECTED_CHECKOUT_FETCH");
    }),
    "FEEDBACK_IS_NOT_MERGE_EVIDENCE",
  ).rejects.toThrow("Missing complete candidate aggregate");
  expect(paths.some((path) => path.includes("heavy-feedback"))).toBe(false);
});
