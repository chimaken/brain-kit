/** GitHub is the sole CI provider; contributions share read-only workflows. */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BROWSER_DETERMINISM_PARTITIONS,
  DETERMINISM_PARTITIONS,
  PROOF_SHARDS,
  shardNumbers,
  type ShardedDomain,
} from "../proof-shards";
import { FEEDBACK_AGGREGATE } from "../merge/heavy-feedback";
import { expandWorkflow, loadActions, LOCAL_ACTION, type Action } from "../merge/workflow-actions";

/** The categories that run built packages and unpack the run's one workspace build (#5257). */
export const WORKSPACE_BUILD_CONSUMERS = [
  "pack",
  "browser",
  "layout",
  "endurance",
  "browser_determinism",
] as const;
/** The build job's artifact: a tar uploaded unzipped, so the bins keep their modes. */
export const WORKSPACE_BUILD_ARTIFACT = "workspace-build.tar";
import { actionPinProblems, pinned } from "../github/action-pins";
import { listTree } from "../lib/source";

export const CI_WORKFLOWS = ["ci.yml", "contract.yml"] as const;
/** ci.yml's proof categories; draft heavy feedback runs the same jobs (#3272). */
const CATEGORY_JOBS = [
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
] as const;
/** Jobs the category jobs need that are not categories themselves: the run's one workspace build (#5257). */
const SUPPORT_JOBS = ["build"] as const;
export const FEEDBACK_GROUP = "heavy-feedback-${{ github.event.pull_request.number || inputs.pr }}";
const REPOSITORY_ROOT = resolve(import.meta.dir, "../..");
type Actions = Record<string, { action: Action; text: string }>;
const RUN_EXPRESSIONS = new Set([
  "matrix.shard",
  "github.event_name",
  "github.base_ref",
  "github.event.before",
]);
type Step = {
  id?: string;
  name?: string;
  "continue-on-error"?: unknown;
  uses?: string;
  run?: string;
  if?: string;
  "timeout-minutes"?: unknown;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
};
type Workflow = {
  name?: string;
  on?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  jobs?: Record<
    string,
    {
      name?: string;
      "runs-on"?: unknown;
      "timeout-minutes"?: unknown;
      if?: string;
      needs?: unknown;
      permissions?: unknown;
      steps?: Step[];
    }
  >;
};

/**
 * The steps every copy of a job used to repeat (#4675) live once, in a local
 * composite action (#5259); each job that needs one must call it rather than
 * carry a copy. `setup` is every job's but `verify`'s, which times its install
 * separately.
 */
const SHARED_STEPS: Record<string, readonly string[]> = {
  setup: [
    "changeset",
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
  ],
  plan: [
    "verify",
    "unit",
    "runtime",
    "runtime_host",
    "browser",
    "layout",
    "captures",
    "endurance",
    "determinism",
    "browser_determinism",
  ],
  "workspace-build": ["pack", "browser", "layout", "endurance", "browser_determinism"],
  // Started beside setup and waited for before the proof (#5808): the prepared tree reuses what it verifiably built.
  "seed-build": ["unit"],
  "build-workspace": ["build"],
  "pack-probe": ["pack"],
  "runtime-summary": ["unit", "runtime", "runtime_host", "determinism"],
  "native-host-trace-start": ["runtime_host"],
  "native-host-trace-stop": ["runtime_host"],
  "determinism-diagnostics": ["determinism"],
  "browser-determinism-diagnostics": ["browser_determinism"],
  "proof-diagnostics": [
    "unit",
    "runtime",
    "runtime_host",
    "browser",
    "layout",
    "captures",
    "endurance",
  ],
};

/** The unit job's wait for the build started beside its setup; the seed script stops the build before it (#5808). */
export const SEED_WAIT_MINUTES = 5;

/** The seed build's wait step, as written or with its one-step local action expanded. */
export function isSeedWait(step: Step): boolean {
  return (
    (step.uses === "./.github/actions/seed-build" && step.with?.phase === "wait") ||
    (step.run === 'bash scripts/ci-seed-build.sh "$SEED_PHASE"' && step.env?.SEED_PHASE === "wait")
  );
}

/** The diagnostic upload the shared action makes: kept after a failure, with every hidden file, for a week. */
const DIAGNOSTIC_UPLOAD = {
  step: "Proof receipts and failure diagnostics",
  settings: {
    if: "always()",
    "include-hidden-files": true,
    "if-no-files-found": "warn",
    "retention-days": 7,
  },
};

/**
 * The environment of the planner step every proof job reruns on its own
 * checkout (#4675), once its action's inputs are filled in. RED_MAIN_OID makes
 * every job of one run read the same coordination snapshot; a copy without it
 * resolves the ref again by itself.
 */
const PLAN_RECOMPUTE = {
  jobs: SHARED_STEPS.plan!,
  env: {
    BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    BEFORE_SHA: "${{ github.event.before }}",
    HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
    RED_MAIN_OID: "${{ needs.changeset.outputs.red_main_oid }}",
  } as Record<string, string>,
};

/** Problems with the shared steps of ci.yml: each job calls the one action, which runs what it must. */
function sharedStepProblems(raw: Workflow, workflow: Workflow, fail: (message: string) => void) {
  for (const [action, jobs] of Object.entries(SHARED_STEPS))
    for (const name of jobs) {
      if (!raw.jobs?.[name]?.steps?.some((step) => step.uses === `./.github/actions/${action}`))
        fail(`${name}: must use the shared ./.github/actions/${action} step, not a copy of it`);
    }
  for (const name of SHARED_STEPS["proof-diagnostics"]!) {
    if (
      raw.jobs?.[name]?.steps?.find((s) => s.uses === "./.github/actions/proof-diagnostics")?.if !==
      "always()"
    )
      fail(`${name}: diagnostic upload must run always(), after a failed step too`);
    const step = workflow.jobs?.[name]?.steps?.find((s) => s.name === DIAGNOSTIC_UPLOAD.step);
    if (!step?.uses?.startsWith("actions/upload-artifact@")) {
      fail(`${name}: "${DIAGNOSTIC_UPLOAD.step}" upload step is missing`);
      continue;
    }
    for (const [key, value] of Object.entries(DIAGNOSTIC_UPLOAD.settings)) {
      if ((key === "if" ? step.if : step.with?.[key]) !== value)
        fail(`${name}: diagnostic upload ${key} must be ${JSON.stringify(value)}`);
    }
  }
  for (const name of PLAN_RECOMPUTE.jobs) {
    const step = workflow.jobs?.[name]?.steps?.find((s) => s.run === "bun scripts/ci-plan.ts");
    if (!step) {
      fail(`${name}: planner recompute step is missing`);
      continue;
    }
    for (const [key, value] of Object.entries(PLAN_RECOMPUTE.env)) {
      if (!step.env?.[key]) fail(`${name}: planner recompute step lacks ${key}`);
      else if (step.env[key] !== value)
        fail(`${name}: planner recompute step must set ${key} to ${value}, as every copy does`);
    }
  }
}

/**
 * A step whose outputs a workflow reads must publish them itself. The shared
 * actions declare no outputs, so `GITHUB_OUTPUT` written inside one never
 * reaches `steps.<id>.outputs`, and every reader sees an empty value (#5259).
 */
function hiddenOutputProblems(
  workflow: Workflow,
  actions: Actions,
  fail: (message: string) => void,
) {
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    const read = new Set(
      [...JSON.stringify(job).matchAll(/steps\.([A-Za-z0-9_-]+)\.outputs\./g)].map(
        (match) => match[1]!,
      ),
    );
    for (const step of job.steps ?? []) {
      const action = LOCAL_ACTION.exec(step.uses ?? "")?.[1];
      if (
        action &&
        step.id &&
        read.has(step.id) &&
        !Object.keys((actions[action]?.action as { outputs?: object })?.outputs ?? {}).length
      ) {
        fail(
          `${name}: step ${step.id}'s outputs are read, but ./.github/actions/${action} publishes none; run the command in the step itself`,
        );
      }
    }
  }
}

/**
 * A local composite action runs inside every job that calls it, with that
 * job's token, so it obeys the workflow rules: composite only, bash run steps
 * that interpolate nothing, no secrets, and reviewed action pins.
 */
export function actionProblems(name: string, text: string, action: Action): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`.github/actions/${name}: ${message}`);
  errors.push(...actionPinProblems(text, `.github/actions/${name}/action.yml`));
  if (action?.runs?.using !== "composite" || !action.runs.steps?.length)
    fail("must be a composite action with steps");
  if (/\bsecrets\./.test(text)) fail("must not read secrets");
  for (const step of action?.runs?.steps ?? []) {
    if (step.uses && LOCAL_ACTION.test(step.uses)) fail("must not call another local action");
    if (step.run === undefined) continue;
    if (step.shell !== "bash") fail("run steps must declare shell: bash");
    if (step.run.includes("${{"))
      fail("run steps must not interpolate expressions; pass inputs through env");
  }
  return errors;
}

let repositoryActions: Actions | undefined;
/** This repository's local actions, read once: the default for checking a workflow's text. */
const ownActions = (): Actions => (repositoryActions ??= loadActions(REPOSITORY_ROOT));

/** `workflow` with its local action steps expanded, or a problem naming the step that cannot be. */
function expanded<W extends Workflow>(
  workflow: W,
  actions: Actions,
  fail: (message: string) => void,
): W {
  try {
    return expandWorkflow(workflow, actions);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return workflow;
  }
}

export function workflowProblems(
  text: string,
  file: string,
  actions: Actions = ownActions(),
): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const match of text.matchAll(/^([A-Za-z_-]+):/gm)) {
    if (keys.has(match[1]!)) problems.push(`${file}: duplicate top-level key ${match[1]}`);
    keys.add(match[1]!);
  }
  let workflow: Workflow;
  try {
    workflow = Bun.YAML.parse(text) as Workflow;
  } catch {
    return [`${file}: invalid YAML`];
  }
  if (!workflow || typeof workflow !== "object") return [`${file}: workflow must be a mapping`];
  const fail = (message: string) => problems.push(`${file}: ${message}`);
  if (/\bsecrets\.|\bpull_request_target\b|\bworkflow_run\b/.test(text))
    fail("CI must not expose secrets or privileged triggers");
  // The step checks below read what each job runs: its local actions' steps, inputs filled in.
  const raw = workflow;
  hiddenOutputProblems(raw, actions, fail);
  workflow = expanded(raw, actions, fail);
  const permissions =
    file === "ci.yml" ? { contents: "read", actions: "read" } : { contents: "read" };
  if (JSON.stringify(workflow.permissions) !== JSON.stringify(permissions))
    fail("workflow permissions must be the specified read-only contents/actions scope");
  const expectedTriggers =
    file === "ci.yml"
      ? ["pull_request", "push", "schedule", "workflow_dispatch"]
      : ["pull_request"];
  if (JSON.stringify(Object.keys(workflow.on ?? {}).sort()) !== JSON.stringify(expectedTriggers))
    fail("unexpected contribution triggers");
  const expectedJobs =
    file === "ci.yml"
      ? [
          "browser",
          "browser_determinism",
          "build",
          "captures",
          "changeset",
          "determinism",
          "endurance",
          "layout",
          "pack",
          "proof",
          "runtime",
          "runtime_host",
          "unit",
          "verify",
        ]
      : ["contract"];
  if (JSON.stringify(Object.keys(workflow.jobs ?? {}).sort()) !== JSON.stringify(expectedJobs))
    fail("missing or unexpected CI jobs");
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    if (job["runs-on"] !== "ubuntu-24.04") fail(`${name}: unmapped GitHub-hosted runner`);
    if (job.permissions !== undefined)
      fail(`${name}: job permissions must inherit the read-only workflow token`);
    if (/head\.repo|depot|fork\s*\//i.test(job.if ?? ""))
      fail(`${name}: provider routing must not exclude contributions`);
    if (!job.steps?.length) fail(`${name}: executable steps must be nonempty`);
    const checkouts = job.steps?.filter((step) => step.uses?.startsWith("actions/checkout@")) ?? [];
    if (!checkouts.length) fail(`${name}: checkout is missing`);
    for (const step of checkouts) {
      if (step.with?.["persist-credentials"] !== false)
        fail(`${name}: checkout credentials must not persist`);
      if (
        file === "ci.yml" &&
        ["ref", "repository", "path"].some((key) => step.with?.[key] !== undefined)
      )
        fail(`${name}: proof checkout must use the event candidate`);
    }
    for (const step of job.steps ?? []) {
      for (const match of (step.run ?? "").matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)) {
        if (!RUN_EXPRESSIONS.has(match[1]!))
          fail(`${name}: untrusted expression in run script: ${match[1]}`);
      }
    }
  }
  if (file === "ci.yml") {
    const names = [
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
    ];
    for (const name of names) {
      const job = workflow.jobs?.[name];
      // The categories that run built packages consume the run's one workspace build (#5257);
      // every other category depends only on metadata.
      const consumer = (WORKSPACE_BUILD_CONSUMERS as readonly string[]).includes(name);
      if (
        JSON.stringify(job?.needs) !==
        JSON.stringify(consumer ? ["changeset", "build"] : "changeset")
      ) {
        fail(
          consumer
            ? `${name}: proof must depend only on metadata and the shared workspace build`
            : `${name}: independent proof must depend only on metadata`,
        );
      }
      // The planner's selection alone decides: no second output may skip a selected category (#4107).
      const selection = `needs.changeset.outputs.${name} == 'true'`;
      // Main pushes run selected proof even when the metadata job fails (#2942);
      // PR proof still requires a successful metadata job. A failed or skipped build skips the
      // consumer, and the aggregate refuses a selected category that did not pass.
      if (
        job?.if !==
        `\${{ !cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push') && ${selection}${consumer ? " && needs.build.result == 'success'" : ""} }}`
      )
        fail(`${name}: proof must run on its explicit planner selection alone`);
      if (consumer) {
        const steps = job?.steps ?? [];
        if (steps.some((step) => /\bbun run build\b|scripts\/build\.ts/.test(step.run ?? "")))
          fail(`${name}: must unpack the shared workspace build, not build again`);
        const download = steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
        if (download?.with?.name !== WORKSPACE_BUILD_ARTIFACT || download.with?.path !== "tmp")
          fail(`${name}: must download the shared workspace build into tmp`);
        const unpacks =
          name === "pack"
            ? steps.some(
                (step) =>
                  step.run ===
                  `bun scripts/workspace-build-artifact.ts unpack tmp/${WORKSPACE_BUILD_ARTIFACT}`,
              )
            : steps.some(
                (step) =>
                  step.run?.startsWith(`bun scripts/ci-proof.ts ${name}`) &&
                  step.env?.BRAIN_WORKSPACE_BUILD === `tmp/${WORKSPACE_BUILD_ARTIFACT}`,
              );
        if (
          !unpacks ||
          steps.indexOf(download!) >
            steps.findIndex(
              (step) =>
                step.run?.includes("workspace-build-artifact.ts unpack") ||
                step.run?.startsWith("bun scripts/ci-proof.ts"),
            )
        ) {
          fail(`${name}: must unpack the downloaded workspace build before its proof`);
        }
      }
    }
    // The one workspace build runs whenever any consumer is selected, and uploads the archive they unpack.
    const build = workflow.jobs?.build;
    const anyConsumer = WORKSPACE_BUILD_CONSUMERS.map(
      (name) => `needs.changeset.outputs.${name} == 'true'`,
    ).join(" || ");
    if (
      build?.needs !== "changeset" ||
      build?.if !==
        `\${{ !cancelled() && (needs.changeset.result == 'success' || github.event_name == 'push') && (${anyConsumer}) }}`
    ) {
      fail(
        "build: must run on metadata whenever a consumer of the shared workspace build is selected",
      );
    }
    const buildSteps = build?.steps ?? [];
    const packStep = buildSteps.findIndex(
      (step) =>
        step.run === `bun scripts/workspace-build-artifact.ts pack tmp/${WORKSPACE_BUILD_ARTIFACT}`,
    );
    const upload = buildSteps.findIndex(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.with?.path === `tmp/${WORKSPACE_BUILD_ARTIFACT}` &&
        step.with?.archive === false &&
        step.with?.["if-no-files-found"] === "error",
    );
    if (
      !buildSteps.some((step) => /\bbun run build --jobs=2\b/.test(step.run ?? "")) ||
      packStep < 0 ||
      upload < packStep
    ) {
      fail("build: must build, pack and upload the unzipped workspace build archive");
    }
    const verify = workflow.jobs?.verify;
    const verifySteps = verify?.steps ?? [];
    for (const [id, command, minutes] of [
      ["verify_install", "bun install --frozen-lockfile", 1],
      ["verify_plan", "bun scripts/ci-plan.ts", 1],
      ["verify_proof", "bun scripts/ci-runner.ts", 4],
    ] as const) {
      const step = verifySteps.find((s) => s.id === id);
      if (
        step?.run !== command ||
        step["timeout-minutes"] !== minutes ||
        step.if !== undefined ||
        step["continue-on-error"] !== undefined
      )
        fail(`verify: ${id} must retain its separate ${minutes}-minute limit and command`);
    }
    if (verify?.["timeout-minutes"] !== 1 + 1 + 4 + 1)
      fail("verify: job limit must equal 1+1+4+1 minutes");
    const summary = verifySteps.find((s) => s.run === "bun scripts/ci-verify-summary.ts");
    if (
      summary?.if !== "always()" ||
      summary.env?.INSTALL_OUTCOME !== "${{ steps.verify_install.outcome }}" ||
      summary.env?.PLAN_OUTCOME !== "${{ steps.verify_plan.outcome }}" ||
      summary.env?.PROOF_OUTCOME !== "${{ steps.verify_proof.outcome }}" ||
      summary.env?.CI_COMMAND_RECEIPTS !== "tmp/verify-commands.jsonl" ||
      verifySteps.find((s) => s.id === "verify_proof")?.env?.CI_COMMAND_RECEIPTS !==
        "tmp/verify-commands.jsonl" ||
      verifySteps.indexOf(summary) <= verifySteps.findIndex((s) => s.id === "verify_proof")
    )
      fail(
        "verify: always summary must separate raw install, planning and proof outcomes and receipts",
      );
    // Network prerequisites cannot spend proof capacity; measured basis: docs/decisions/ci-utility.md (#2658).
    // Repeated changed tests need the unit job's prerequisites: they may drive real Chrome (#4109).
    for (const [name, proofMinutes] of [
      ["unit", 30],
      ["runtime", 15],
      ["runtime_host", 45],
      ["determinism", DETERMINISM_PARTITIONS.stepMinutes],
    ] as const) {
      const job = workflow.jobs?.[name];
      const setup = job?.steps?.find(
        (step) =>
          step.run ===
          `bash scripts/ci-runtime-setup.sh${name === "unit" || name === "determinism" ? "" : " --native"}`,
      );
      const command = `bun scripts/ci-proof.ts ${name}`;
      const proof = job?.steps?.find(
        (step) =>
          (step.run === command || step.run?.startsWith(`${command} `)) &&
          !step.run?.includes("--docker-drivers"),
      );
      if (setup?.["timeout-minutes"] !== 12)
        fail(`${name}: environment setup must have its separate 12-minute limit`);
      if (proof?.["timeout-minutes"] !== proofMinutes)
        fail(`${name}: proof must retain its ${proofMinutes}-minute limit`);
      // The unit job waits for the build started beside its setup in a step of its own (#5808).
      const seed = name === "unit" ? job?.steps?.find(isSeedWait) : undefined;
      if (name === "unit" && seed?.["timeout-minutes"] !== SEED_WAIT_MINUTES)
        fail(`unit: the seed build wait must have its separate ${SEED_WAIT_MINUTES}-minute limit`);
      const limit = job?.["timeout-minutes"];
      const seedMinutes = name === "unit" ? SEED_WAIT_MINUTES : 0;
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 12 + seedMinutes + proofMinutes + 3
      )
        fail(`${name}: job limit must cover setup, proof and 3 minutes of other steps`);
    }
    // Matrices, the merge path and the cost refresh share one shard table; a drifted matrix would strand a partition.
    for (const domain of Object.keys(PROOF_SHARDS) as ShardedDomain[]) {
      const job = workflow.jobs?.[domain] as any;
      if (
        JSON.stringify(job?.strategy?.matrix?.shard) !== JSON.stringify(shardNumbers(domain)) ||
        !job?.steps?.some(
          (step: any) =>
            step.run ===
            `bun scripts/ci-proof.ts ${domain} --shard=\${{ matrix.shard }}/${PROOF_SHARDS[domain]}`,
        )
      )
        fail(`${domain}: matrix and shard divisor must match PROOF_SHARDS`);
    }
    // The unit partition count has one owner, UNIT_PARTITIONS, read by the planner per cadence (#4108).
    // A literal matrix, a second matrix dimension or a literal divisor would disagree with it.
    const unit = workflow.jobs?.unit as any,
      changeset = workflow.jobs?.changeset as any;
    const unitProof = unit?.steps?.find((step: Step) => step.id === "runtime_proof");
    if (
      changeset?.outputs?.unit_shards !== "${{ steps.plan.outputs.unit_shards }}" ||
      changeset?.steps?.find((step: Step) => step.id === "plan")?.run !==
        "bun scripts/ci-plan.ts" ||
      JSON.stringify(unit?.strategy?.matrix) !==
        JSON.stringify({ shard: "${{ fromJSON(needs.changeset.outputs.unit_shards) }}" }) ||
      unitProof?.run !==
        'bun scripts/ci-proof.ts unit --shard=${{ matrix.shard }}/"$UNIT_SHARDS"' ||
      unitProof?.env?.UNIT_SHARDS !== "${{ strategy.job-total }}"
    )
      fail("unit: matrix and shard divisor must come from the planner's unit_shards output");
    // The determinism partition set has one owner too, DETERMINISM_PARTITIONS, read by the planner (#4117).
    // A literal matrix or divisor would run a partition of some split the planner did not make.
    const determinism = workflow.jobs?.determinism as any;
    const determinismProof = determinism?.steps?.find((step: Step) => step.id === "runtime_proof");
    if (
      changeset?.outputs?.determinism_shards !== "${{ steps.plan.outputs.determinism_shards }}" ||
      JSON.stringify(determinism?.strategy?.matrix) !==
        JSON.stringify({ shard: "${{ fromJSON(needs.changeset.outputs.determinism_shards) }}" }) ||
      determinismProof?.run !==
        'bun scripts/ci-proof.ts determinism --shard=${{ matrix.shard }}/"$DETERMINISM_SHARDS"' ||
      determinismProof?.env?.DETERMINISM_SHARDS !== "${{ strategy.job-total }}"
    )
      fail(
        "determinism: matrix and shard divisor must come from the planner's determinism_shards output",
      );
    // One artifact name per partition: a shared name fails every upload after the first.
    if (
      !determinism?.steps?.some(
        (step: Step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.name === "determinism-proof-${{ matrix.shard }}",
      )
    )
      fail("determinism: each partition must upload its own receipts");
    // Changed browser specs repeat in planned partitions too, under the same one-owner rule (#4163):
    // the matrix is the planner's output, the divisor is the matrix's own job total, and the step limit is the table's.
    const repeat = workflow.jobs?.browser_determinism as any;
    const repeatProof = repeat?.steps?.find((step: Step) =>
      step.run?.startsWith("bun scripts/ci-proof.ts browser_determinism"),
    );
    if (
      changeset?.outputs?.browser_determinism_shards !==
        "${{ steps.plan.outputs.browser_determinism_shards }}" ||
      JSON.stringify(repeat?.strategy?.matrix) !==
        JSON.stringify({
          shard: "${{ fromJSON(needs.changeset.outputs.browser_determinism_shards) }}",
        }) ||
      repeatProof?.run !==
        'bun scripts/ci-proof.ts browser_determinism --shard=${{ matrix.shard }}/"$BROWSER_REPEAT_SHARDS"' ||
      repeatProof?.env?.BROWSER_REPEAT_SHARDS !== "${{ strategy.job-total }}"
    )
      fail(
        "browser_determinism: matrix and shard divisor must come from the planner's browser_determinism_shards output",
      );
    if (repeatProof?.["timeout-minutes"] !== BROWSER_DETERMINISM_PARTITIONS.stepMinutes)
      fail(
        `browser_determinism: proof must retain its ${BROWSER_DETERMINISM_PARTITIONS.stepMinutes}-minute limit`,
      );
    const repeatLimit = repeat?.["timeout-minutes"];
    if (
      typeof repeatLimit !== "number" ||
      !Number.isInteger(repeatLimit) ||
      repeatLimit < BROWSER_DETERMINISM_PARTITIONS.stepMinutes + 5
    )
      fail("browser_determinism: job limit must cover proof and 5 minutes of other steps");
    if (
      !repeat?.steps?.some(
        (step: Step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.name === "browser-determinism-proof-${{ matrix.shard }}",
      )
    )
      fail("browser_determinism: each partition must upload its own receipts");
    const proof = workflow.jobs?.proof;
    if (
      proof?.name !==
      "${{ github.event_name != 'pull_request' && 'integrated or exhaustive proof' || github.event.pull_request.draft && 'draft gates' || 'proof' }}"
    )
      fail("proof: draft, manual or main runs must not impersonate candidate confirmation");
    if (JSON.stringify(proof?.needs) !== JSON.stringify(["changeset", ...names]))
      fail("proof: aggregate must observe every selected category");
    if (proof?.if !== "${{ always() && !cancelled() }}")
      fail("proof: aggregate must observe failures/skips and reject cancellation");
    for (const category of [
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
      if (
        !workflow.jobs?.[category]?.steps?.some(
          (step) =>
            (step.run === `bun scripts/ci-proof.ts ${category}` ||
              step.run?.startsWith(`bun scripts/ci-proof.ts ${category} `)) &&
            !step.run?.includes("--docker-drivers"),
        )
      )
        fail(`${category}: complete proof command is missing`);
    }
    if (!proof?.steps?.some((step) => step.run === "bun scripts/ci-proof.ts aggregate"))
      fail("proof: executable aggregate is missing");
    const metadata = workflow.jobs?.changeset?.steps ?? [];
    const admission = metadata.findIndex(
      (step) => step.run === "bun scripts/merge/candidate-proof.ts",
    );
    const planning = metadata.findIndex((step) => step.run === "bun scripts/ci-plan.ts");
    const discovery = metadata.findIndex((step) => step.run === "bun scripts/proof-inventory.ts");
    if (
      admission <= planning ||
      discovery <= admission ||
      metadata[admission]?.if !== "steps.plan.outputs.cadence == 'confirmation'" ||
      metadata[admission]?.env?.GH_TOKEN !== "${{ github.token }}"
    )
      fail(
        "metadata: confirmation admission must validate identity after planning and before product discovery",
      );
    sharedStepProblems(raw, workflow, fail);
  }
  if (file === "contract.yml") {
    // The event's base is wrong for native stack layers on some triggers (#2650).
    const steps = workflow.jobs?.contract?.steps ?? [];
    const gate = steps.find((step) =>
      step.run?.startsWith("bun scripts/checks/check-contract-pr.ts"),
    );
    const eventBase = /github\.base_ref|pull_request\.base/;
    if (
      gate?.run !== 'bun scripts/checks/check-contract-pr.ts --declared-base "$HEAD_SHA"' ||
      gate.env?.PR_NUMBER !== "${{ github.event.pull_request.number }}" ||
      gate.env?.GH_TOKEN !== "${{ github.token }}" ||
      steps.some(
        (step) =>
          Object.entries(step.env ?? {}).some(
            ([key, value]) => key !== "EVENT_BASE_REF" && eventBase.test(String(value)),
          ) || eventBase.test(step.run ?? ""),
      )
    ) {
      fail(
        "contract: the comparison base must be the PR's declared base, read at run time, never the event's",
      );
    }
  }
  return problems;
}

/**
 * The entries directly under each of `directories`, from the tree every lint gate
 * reads (#5064): an ignored local file is not one, as GitHub never sees it. A file
 * in a subdirectory makes that subdirectory an entry, as a directory read would.
 */
function treeEntries(root: string, directories: readonly string[]): string[][] {
  const entries = directories.map(() => new Set<string>());
  for (const file of listTree(root))
    directories.forEach((directory, at) => {
      if (file.startsWith(`${directory}/`))
        entries[at]!.add(file.slice(directory.length + 1).split("/")[0]!);
    });
  return entries.map((names) => [...names].sort());
}

export function checkCIWorkflows(root: string): string[] {
  const problems: string[] = [];
  const directory = join(root, ".github/workflows");
  const [files, depotFiles] = treeEntries(root, [".github/workflows", ".depot/workflows"]) as [
    string[],
    string[],
  ];
  // The red-main coordinator and its triage probe are authoritative coordination (#2942).
  const expected = [
    "ci.yml",
    "contract.yml",
    "project-sync.yml",
    "red-main.yml",
    "red-main-probe.yml",
  ];
  if (files.includes("publish-pages.yml")) expected.push("publish-pages.yml");
  if (files.includes("ci-timings.yml")) expected.push("ci-timings.yml");
  if (files.includes("heavy-feedback.yml")) expected.push("heavy-feedback.yml");
  if (files.includes("ci-evidence-archive.yml")) expected.push("ci-evidence-archive.yml");
  if (files.includes("ci-evidence-report.yml")) expected.push("ci-evidence-report.yml");
  if (files.includes("merge.yml")) expected.push("merge.yml");
  if (JSON.stringify(files) !== JSON.stringify(expected.sort()))
    problems.push(
      "GitHub must contain only authoritative CI, contract, project-sync, red-main coordination and optional Pages/timing/archive/report/heavy-feedback/merge workflows",
    );
  // Every workflow, authoritative or not, runs only reviewed action commits (#4111).
  for (const file of files.filter((file) => /\.ya?ml$/.test(file)))
    problems.push(...actionPinProblems(readFileSync(join(directory, file), "utf8"), file));
  if (depotFiles.some((file) => /\.ya?ml$/.test(file)))
    problems.push("Active Depot CI workflow definitions must be removed");
  // The local actions the workflows share (#5259) run with the calling job's token.
  const actions = loadActions(root);
  for (const [name, { action, text }] of Object.entries(actions))
    problems.push(...actionProblems(name, text, action));
  for (const file of CI_WORKFLOWS) {
    const path = join(directory, file);
    if (!existsSync(path)) problems.push(`${file}: missing authoritative GitHub workflow`);
    else problems.push(...workflowProblems(readFileSync(path, "utf8"), file, actions));
  }
  const pages = join(directory, "publish-pages.yml");
  if (existsSync(pages)) problems.push(...publicationWorkflowProblems(readFileSync(pages, "utf8")));
  const feedback = join(directory, "heavy-feedback.yml");
  if (existsSync(feedback) && existsSync(join(directory, "ci.yml")))
    problems.push(
      ...heavyFeedbackWorkflowProblems(
        readFileSync(feedback, "utf8"),
        readFileSync(join(directory, "ci.yml"), "utf8"),
        actions,
      ),
    );
  const timings = join(directory, "ci-timings.yml");
  if (existsSync(timings)) problems.push(...timingWorkflowProblems(readFileSync(timings, "utf8")));
  const archive = join(directory, "ci-evidence-archive.yml");
  if (existsSync(archive)) problems.push(...archiveWorkflowProblems(readFileSync(archive, "utf8")));
  const report = join(directory, "ci-evidence-report.yml");
  if (existsSync(report)) problems.push(...reportWorkflowProblems(readFileSync(report, "utf8")));
  const merge = join(directory, "merge.yml");
  if (existsSync(merge))
    problems.push(...mergeWorkflowProblems(readFileSync(merge, "utf8"), actions));
  return problems;
}

/**
 * The evidence archive (#2955) is the one measurement job with write
 * authority: `contents: write` on that job alone, for the data ref, as
 * docs/decisions/ci-evidence.md rules. It runs trusted default-branch code.
 */
export function archiveWorkflowProblems(text: string): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`ci-evidence-archive.yml: ${message}`);
  let workflow: Workflow;
  try {
    workflow = Bun.YAML.parse(text) as Workflow;
  } catch {
    return ["ci-evidence-archive.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object")
    return ["ci-evidence-archive.yml: workflow must be a mapping"];
  if (
    JSON.stringify(Object.keys(workflow.on ?? {}).sort()) !==
      JSON.stringify(["schedule", "workflow_dispatch"]) ||
    /\bsecrets\.|\bpull_request(?:_target)?\b|\bworkflow_run\b/.test(text)
  )
    fail("archive must use scheduled/manual trusted execution only");
  const schedule = workflow.on?.schedule as { cron?: string }[] | undefined;
  if (
    !Array.isArray(schedule) ||
    schedule.length !== 1 ||
    !/^\d{1,2} \d{1,2} \* \* \*$/.test(schedule[0]?.cron ?? "")
  )
    fail("archive compaction must run once a day");
  if (JSON.stringify(workflow.permissions) !== "{}")
    fail("workflow token must grant nothing; write authority belongs to the archive job alone");
  if (JSON.stringify(Object.keys(workflow.jobs ?? {})) !== JSON.stringify(["archive"]))
    fail("archive workflow must contain only the archive job");
  const job = workflow.jobs?.archive;
  if (JSON.stringify(job?.permissions) !== JSON.stringify({ contents: "write", actions: "read" }))
    fail("archive job may only write contents (the data ref) and read actions");
  if (job?.needs !== undefined || job?.["runs-on"] !== "ubuntu-24.04")
    fail("archive job must be independent on its declared hosted runner");
  const steps = job?.steps ?? [],
    checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  if (
    checkouts.length !== 1 ||
    checkouts[0]?.with?.ref !== "${{ github.event.repository.default_branch }}" ||
    checkouts[0]?.with?.repository !== undefined
  )
    fail("archive must check out trusted default-branch code");
  const archive = steps.find((s) => s.run?.includes("bun scripts/ci-timings.ts archive"));
  if (
    !archive?.run?.includes(
      'bun scripts/ci-timings.ts archive --repo "$ARCHIVE_REPO" --branch "$ARCHIVE_DEFAULT_BRANCH" --request-budget "$ARCHIVE_BUDGET" --reserve 500',
    ) ||
    archive.env?.ARCHIVE_DEFAULT_BRANCH !== "${{ github.event.repository.default_branch }}"
  )
    fail(
      "archive requires the default branch's artifacts, a hard budget and the shared quota reserve",
    );
  for (const step of steps)
    if ((step.run ?? "").includes("${{") || /bun install/.test(step.run ?? ""))
      fail("archive scripts must not interpolate events or install dependencies");
  return errors;
}

/**
 * The scheduled evidence reports (#2956) read the data ref and main's history
 * and write only their own artifacts: no write authority at all, trusted
 * default-branch code, and an always-uploaded 90-day artifact
 * (docs/decisions/ci-evidence.md). Posting them is a separate job's grant.
 */
export function reportWorkflowProblems(text: string): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`ci-evidence-report.yml: ${message}`);
  let workflow: Workflow;
  try {
    workflow = Bun.YAML.parse(text) as Workflow;
  } catch {
    return ["ci-evidence-report.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object")
    return ["ci-evidence-report.yml: workflow must be a mapping"];
  if (
    JSON.stringify(Object.keys(workflow.on ?? {}).sort()) !==
      JSON.stringify(["schedule", "workflow_dispatch"]) ||
    /\bsecrets\.|\bpull_request(?:_target)?\b|\bworkflow_run\b/.test(text)
  )
    fail("reports must use scheduled/manual trusted execution only");
  const schedule = workflow.on?.schedule as { cron?: string }[] | undefined;
  if (
    !Array.isArray(schedule) ||
    schedule.length !== 1 ||
    !/^\d{1,2} \d{1,2} \* \* \*$/.test(schedule[0]?.cron ?? "")
  )
    fail("reports must run once a day");
  if (JSON.stringify(workflow.permissions) !== "{}") fail("workflow token must grant nothing");
  if (JSON.stringify(Object.keys(workflow.jobs ?? {})) !== JSON.stringify(["report"]))
    fail("report workflow must contain only the report job");
  const job = workflow.jobs?.report;
  if (JSON.stringify(job?.permissions) !== JSON.stringify({ contents: "read" }))
    fail("the report job may only read contents");
  const steps = job?.steps ?? [],
    checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  if (
    checkouts.length !== 1 ||
    checkouts[0]?.with?.ref !== "${{ github.event.repository.default_branch }}" ||
    checkouts[0]?.with?.repository !== undefined ||
    checkouts[0]?.with?.["fetch-depth"] !== 0 ||
    checkouts[0]?.with?.["persist-credentials"] !== false
  )
    fail("reports must check out trusted default-branch code with full history");
  if (
    !steps.some((s) => s.run?.includes("bun scripts/ci-evidence-report.ts --cadence daily")) ||
    !steps.some((s) => s.run?.includes("bun scripts/ci-evidence-report.ts --cadence weekly"))
  )
    fail("reports must generate the daily digest and the weekly report");
  if (
    !steps.some(
      (s) =>
        s.uses === pinned("actions/upload-artifact@v7") &&
        s.if === "always()" &&
        s.with?.["retention-days"] === 90 &&
        s.with?.path === "tmp/ci-evidence/",
    )
  )
    fail("the report artifacts must always be uploaded for 90 days");
  for (const step of steps)
    if ((step.run ?? "").includes("${{") || /bun install/.test(step.run ?? ""))
      fail("report scripts must not interpolate events or install dependencies");
  return errors;
}

const HEAD = "${{ inputs.head_sha }}";

/**
 * ci.yml's job as draft heavy feedback runs it (#3272): it checks out the
 * requested head and plans it against the admitted PR base. Nothing else differs.
 */
function feedbackJob<J extends { steps?: Step[] }>(job: J): J {
  const copy = structuredClone(job);
  for (const step of copy.steps ?? []) {
    if (step.uses?.startsWith("actions/checkout@")) step.with = { ...step.with, ref: HEAD };
    if (step.uses === "./.github/actions/plan")
      step.with = {
        "base-sha": "${{ needs.changeset.outputs.base_sha }}",
        "head-sha": HEAD,
        "feedback-pr": "${{ inputs.pr }}",
      };
  }
  return copy;
}

/** Draft heavy feedback (#3272): ci.yml's own category jobs, per-PR cancellation, never `proof`. */
export function heavyFeedbackWorkflowProblems(
  text: string,
  ciText: string,
  actions: Actions = ownActions(),
): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`heavy-feedback.yml: ${message}`);
  let workflow: Workflow & { concurrency?: Record<string, unknown> };
  try {
    workflow = Bun.YAML.parse(text) as typeof workflow;
  } catch {
    return ["heavy-feedback.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object")
    return ["heavy-feedback.yml: workflow must be a mapping"];
  // Feedback runs the same jobs and pins as confirmation: each is ci.yml's, read from ci.yml itself.
  let ci: Workflow | undefined;
  try {
    ci = Bun.YAML.parse(ciText) as Workflow;
  } catch {
    fail("cannot read ci.yml's category jobs");
  }
  for (const name of [...SUPPORT_JOBS, ...CATEGORY_JOBS]) {
    const own = ci?.jobs?.[name];
    if (!own || !Bun.deepEquals(workflow.jobs?.[name], feedbackJob(own), true)) {
      fail(
        `${name}: must be ci.yml's ${name} job, checking out the requested head and planning it against the admitted PR base; edit both files`,
      );
    }
  }
  if (/\bsecrets\.|\bpull_request_target\b|\bworkflow_run\b/.test(text))
    fail("feedback must not expose secrets or privileged triggers");
  if (
    JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read", actions: "read" })
  )
    fail("token must stay read-only");
  if (
    JSON.stringify(Object.keys(workflow.on ?? {}).sort()) !==
    JSON.stringify(["pull_request", "workflow_dispatch"])
  )
    fail("only a dispatch requests feedback; pull_request only cancels it");
  const inputs = (workflow.on?.workflow_dispatch as any)?.inputs;
  if (inputs?.pr?.required !== true || inputs?.head_sha?.required !== true)
    fail("dispatch must name the PR and its exact head");
  if (
    workflow.concurrency?.group !== FEEDBACK_GROUP ||
    workflow.concurrency?.["cancel-in-progress"] !== true
  )
    fail("at most one draft heavy run per PR: per-PR group with cancel-in-progress");
  hiddenOutputProblems(workflow, actions, fail);
  const jobs = expanded(workflow, actions, fail).jobs ?? {};
  // A job's check name is its `name`, or its id when unnamed.
  if (
    Object.entries(jobs).some(
      ([id, job]) =>
        String(job.name ?? id)
          .trim()
          .toLowerCase() === "proof",
    )
  )
    fail("feedback must never be named proof");
  if (jobs.aggregate?.name !== FEEDBACK_AGGREGATE)
    fail(`aggregate must be named ${FEEDBACK_AGGREGATE}`);
  if (JSON.stringify(jobs.aggregate?.needs) !== JSON.stringify(["changeset", ...CATEGORY_JOBS]))
    fail("aggregate must observe every selected category");
  if (
    !jobs.aggregate?.steps?.some(
      (step) => step.run === "bun scripts/merge/heavy-feedback.ts aggregate",
    ) ||
    jobs.aggregate?.steps?.some((step) =>
      /ci-proof\.ts aggregate|candidate-proof/.test(step.run ?? ""),
    )
  )
    fail("aggregate must report feedback without candidate receipts");
  const admission = jobs.changeset?.steps ?? [];
  const admit = admission.findIndex(
    (step) => step.run === "bun scripts/merge/heavy-feedback.ts admit",
  );
  const headCheckout = admission.findIndex(
    (step) =>
      step.uses?.startsWith("actions/checkout@") && step.with?.ref === "${{ inputs.head_sha }}",
  );
  if (admit < 0 || headCheckout <= admit)
    fail("admission must refuse a stale, ready, closed or foreign head before checking it out");
  // Feedback on a head that contains main's recorded bad commit is doomed too (#2942).
  const gate = admission.findIndex(
    (step) =>
      step.run === "bun scripts/red-main-cli.ts gate" && step.env?.PR_NUMBER === "${{ inputs.pr }}",
  );
  const plan = admission.findIndex(
    (step) =>
      step.id === "plan" &&
      step.run === "bun scripts/ci-plan.ts" &&
      step.env?.HEAD_SHA === HEAD &&
      step.env?.BASE_SHA === "${{ steps.admit.outputs.base_sha }}" &&
      step.env?.FEEDBACK_PR === "${{ inputs.pr }}",
  );
  if (gate <= headCheckout || plan <= gate)
    fail("admission must refuse a head while main is red, then plan it against the admitted base");
  for (const [name, job] of Object.entries(jobs)) {
    if (job["runs-on"] !== "ubuntu-24.04") fail(`${name}: unmapped GitHub-hosted runner`);
    if (job.permissions !== undefined)
      fail(`${name}: job permissions must inherit the read-only workflow token`);
    for (const step of job.steps ?? []) {
      if (
        step.uses?.startsWith("actions/checkout@") &&
        step.with?.["persist-credentials"] !== false
      )
        fail(`${name}: checkout credentials must not persist`);
      for (const match of (step.run ?? "").matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g))
        if (!RUN_EXPRESSIONS.has(match[1]!))
          fail(`${name}: untrusted expression in run script: ${match[1]}`);
    }
  }
  return errors;
}

/** The merge app's token: minted only for a real merge, scoped to what a squash of any PR needs. */
const MERGE_TOKEN_STEP = {
  uses: pinned("actions/create-github-app-token@v3"),
  if: "${{ !inputs.dry_run }}",
  with: {
    "client-id": "${{ secrets.MERGE_APP_CLIENT_ID }}",
    "private-key": "${{ secrets.MERGE_APP_PRIVATE_KEY }}",
    "permission-contents": "write",
    "permission-pull-requests": "write",
    // A squash that changes .github/workflows/ needs it.
    "permission-workflows": "write",
    // An expedited fix dispatches its red-main fix probes (#2940).
    "permission-actions": "write",
    // Without it GitHub silently skips a merged PR's closing keywords.
    "permission-issues": "write",
  },
};

/** Real merges serialize FIFO in `merge-main`; read-only dry runs use a per-run group (#5620). */
const MERGE_CONCURRENCY_GROUP =
  "${{ inputs.dry_run && format('merge-dry-{0}', github.run_id) || 'merge-main' }}";
/** The run-name `heavy-feedback.ts` reads to tell a dry run from a real merge (#5620). */
const MERGE_RUN_NAME = "${{ inputs.dry_run && 'Dry-run merge' || 'Merge' }} of PR ${{ inputs.pr }}";

/**
 * The server-side merge (#5259, #5620): a manual dispatch whose real merges
 * queue FIFO in one `merge-main` group (`queue: max`, never cancelling) while
 * read-only dry runs execute immediately in a per-run group. It runs the
 * dispatch ref's code (main's, for a real merge) with a read-only workflow
 * token. Its one secret use mints the app token, only outside a dry run, and
 * that token reaches only `scripts/merge/land.ts`.
 */
export function mergeWorkflowProblems(text: string, actions: Actions = ownActions()): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`merge.yml: ${message}`);
  let workflow: Workflow & { "run-name"?: string; concurrency?: Record<string, unknown> };
  try {
    workflow = Bun.YAML.parse(text) as typeof workflow;
  } catch {
    return ["merge.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object") return ["merge.yml: workflow must be a mapping"];
  if (/\bpull_request(?:_target)?\b|\bworkflow_run\b/.test(text))
    fail("a merge runs only on a manual dispatch");
  if (JSON.stringify(Object.keys(workflow.on ?? {})) !== JSON.stringify(["workflow_dispatch"]))
    fail("a merge runs only on a manual dispatch");
  if (workflow["run-name"] !== MERGE_RUN_NAME)
    fail(
      "run-name must distinguish dry runs from real merges so heavy feedback yields only to real merges",
    );
  const inputs = (workflow.on?.workflow_dispatch as any)?.inputs ?? {};
  if (
    !["pr", "head_sha", "issues"].every((name) => inputs[name]?.required === true) ||
    inputs.dry_run?.type !== "boolean" ||
    inputs.dry_run?.default !== true ||
    inputs.confirm?.type !== "boolean"
  ) {
    fail("dispatch must name the PR, its exact head and its issues, and default to a dry run");
  }
  if (
    inputs.merge_method &&
    (inputs.merge_method.default !== "squash" ||
      JSON.stringify(inputs.merge_method.options) !== JSON.stringify(["squash", "merge"]))
  ) {
    fail(
      "a merge squashes unless asked for a merge commit: merge_method offers squash, the default, and merge",
    );
  }
  if (
    JSON.stringify(workflow.permissions) !==
    JSON.stringify({ contents: "read", actions: "read", "pull-requests": "read", issues: "read" })
  )
    fail("the workflow token must stay read-only; only the app token writes");
  if (
    workflow.concurrency?.group !== MERGE_CONCURRENCY_GROUP ||
    workflow.concurrency?.queue !== "max" ||
    workflow.concurrency?.["cancel-in-progress"] !== false
  ) {
    fail(
      "real merges must queue FIFO in merge-main with queue: max and never cancel each other, while dry runs use a per-run group",
    );
  }
  if (JSON.stringify(Object.keys(workflow.jobs ?? {})) !== JSON.stringify(["merge"]))
    fail("the workflow must contain only the merge job");
  const job = workflow.jobs?.merge;
  if (
    job?.["runs-on"] !== "ubuntu-24.04" ||
    job?.permissions !== undefined ||
    job?.needs !== undefined
  )
    fail("the merge job runs on its declared hosted runner with the workflow token");
  const raw = job?.steps ?? [];
  const steps = expanded({ jobs: { merge: { steps: raw } } } as Workflow, actions, fail).jobs!
    .merge!.steps!;
  const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
  if (
    checkouts.length !== 1 ||
    ["ref", "repository", "path"].some((key) => checkouts[0]?.with?.[key] !== undefined) ||
    checkouts[0]?.with?.["persist-credentials"] !== false
  ) {
    fail(
      "the merge must check out the dispatch ref's own code once, without credentials, never a PR head",
    );
  }
  const guard = raw.findIndex(
    (step) =>
      step.if === "${{ !inputs.dry_run && github.ref != 'refs/heads/main' }}" &&
      /exit 1/.test(step.run ?? ""),
  );
  if (guard < 0 || guard > raw.findIndex((step) => step.uses?.startsWith("actions/checkout@")))
    fail("a real merge must refuse any ref but main before checking out");
  const secretSteps = raw.filter((step) => /\bsecrets\./.test(JSON.stringify(step)));
  if (
    /\bsecrets\./.test(
      JSON.stringify({
        ...workflow,
        jobs: { merge: { ...job, steps: raw.filter((step) => !secretSteps.includes(step)) } },
      }),
    ) ||
    secretSteps.length !== 1 ||
    !Bun.deepEquals(
      { uses: secretSteps[0]!.uses, if: secretSteps[0]!.if, with: secretSteps[0]!.with },
      MERGE_TOKEN_STEP,
      true,
    ) ||
    secretSteps[0]!.id !== "token"
  ) {
    fail("secrets may only mint the merge app's scoped token, outside a dry run");
  }
  const land = raw.at(-1);
  if (
    land?.run !== "bun scripts/merge/land.ts" ||
    land.env?.BRAIN_MERGE_TOKEN !== "${{ steps.token.outputs.token }}" ||
    land.env?.GH_TOKEN !== "${{ github.token }}" ||
    land.if !== undefined
  ) {
    fail("the last step must run scripts/merge/land.ts with the read token and the merge token");
  }
  if (raw.slice(0, -1).some((step) => JSON.stringify(step).includes("steps.token.outputs")))
    fail("the merge token may reach scripts/merge/land.ts only");
  for (const step of steps)
    for (const match of (step.run ?? "").matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g))
      fail(`untrusted expression in run script: ${match[1]}`);
  return errors;
}

/** Measurement is scheduled trusted code with no product-proof authority. */
export function timingWorkflowProblems(text: string): string[] {
  const errors: string[] = [],
    fail = (message: string) => errors.push(`ci-timings.yml: ${message}`);
  let workflow: Workflow;
  try {
    workflow = Bun.YAML.parse(text) as Workflow;
  } catch {
    return ["ci-timings.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object")
    return ["ci-timings.yml: workflow must be a mapping"];
  if (
    JSON.stringify(Object.keys(workflow.on ?? {}).sort()) !==
      JSON.stringify(["schedule", "workflow_dispatch"]) ||
    /\bsecrets\.|\bpull_request(?:_target)?\b|\bworkflow_run\b/.test(text)
  )
    fail("measurement must use scheduled/manual trusted execution only");
  if (
    JSON.stringify(workflow.permissions) !==
    JSON.stringify({ contents: "read", actions: "read", "pull-requests": "read" })
  )
    fail("measurement token must remain read-only");
  if (JSON.stringify(Object.keys(workflow.jobs ?? {})) !== JSON.stringify(["collect"]))
    fail("measurement must contain only the collector job");
  const job = workflow.jobs?.collect;
  if (
    job?.permissions !== undefined ||
    job?.needs !== undefined ||
    job?.["runs-on"] !== "ubuntu-24.04"
  )
    fail("collector must be independent on its declared hosted runner");
  const steps = job?.steps ?? [],
    checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  if (
    checkouts.length !== 1 ||
    checkouts[0]?.with?.ref !== "${{ github.event.repository.default_branch }}" ||
    checkouts[0]?.with?.["persist-credentials"] !== false ||
    checkouts[0]?.with?.repository !== undefined
  )
    fail("collector must check out trusted default-branch code without credentials");
  if (JSON.stringify(workflow.on?.schedule) !== JSON.stringify([{ cron: "43 * * * *" }]))
    fail("timing collection must remain hourly and incremental");
  const collection = steps.find((s) => s.run?.includes("bun scripts/ci-timings.ts collect"));
  if (
    !collection?.run?.includes(
      'bun scripts/ci-timings.ts collect --repo "$TIMING_REPO" --since "$since" --seed "$TIMING_DEFAULT_BRANCH" --request-budget 200 --reserve 500 --red-main',
    ) ||
    /--resources\b/.test(collection.run) ||
    collection.env?.TIMING_DEFAULT_BRANCH !== "${{ github.event.repository.default_branch }}"
  )
    fail(
      "timing collection requires seeded acquisition, a hard budget/reserve and no scheduled resource logs",
    );
  for (const step of steps)
    if ((step.run ?? "").includes("${{") || /bun install/.test(step.run ?? ""))
      fail("collector scripts must not interpolate events or install candidate dependencies");
  if (
    !steps.some(
      (s) =>
        s.uses === pinned("actions/upload-artifact@v7") &&
        s.if === "always()" &&
        s.with?.["retention-days"] === 90 &&
        s.with?.path === "tmp/ci-timings/",
    )
  )
    fail("bounded always-upload timing archive missing");
  return errors;
}

/** Publication has its own narrowly scoped deploy token; contribution CI stays read-only. */
export function publicationWorkflowProblems(text: string): string[] {
  const errors: string[] = [];
  const fail = (message: string) => errors.push(`publish-pages.yml: ${message}`);
  let workflow: Workflow;
  try {
    workflow = Bun.YAML.parse(text) as Workflow;
  } catch {
    return ["publish-pages.yml: invalid YAML"];
  }
  if (!workflow || typeof workflow !== "object")
    return ["publish-pages.yml: workflow must be a mapping"];
  if (/\bsecrets\.|\bpull_request(?:_target)?\b|\bworkflow_run\b/.test(text))
    fail("publication must not run privileged contribution events or read secrets");
  if (JSON.stringify(workflow.permissions) !== JSON.stringify({ contents: "read" }))
    fail("build token must be contents: read only");
  if (
    JSON.stringify(Object.keys(workflow.jobs ?? {}).sort()) !==
    JSON.stringify(["artifact", "deploy"])
  )
    fail("publication must separate artifact and deploy jobs");
  const artifact = workflow.jobs?.artifact;
  const deploy = workflow.jobs?.deploy as
    | (NonNullable<Workflow["jobs"]>[string] & { needs?: unknown })
    | undefined;
  if (artifact?.permissions !== undefined) fail("artifact job must inherit read-only permissions");
  if (
    JSON.stringify(deploy?.permissions) !== JSON.stringify({ pages: "write", "id-token": "write" })
  )
    fail("only deploy may receive the Pages/OIDC token");
  if (deploy?.needs !== "artifact" || deploy.if !== "needs.artifact.outputs.publish == 'true'")
    fail("deploy must depend on successful, selected artifact verification");
  const steps = artifact?.steps ?? [];
  const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
  if (!checkouts.length || checkouts.some((step) => step.with?.["persist-credentials"] !== false))
    fail("checkout credentials must not persist");
  const upload = steps.findIndex(
    (step) => step.uses === pinned("actions/upload-pages-artifact@v4"),
  );
  for (const command of [
    "bun website/scripts/check.ts",
    "bun website/scripts/verify-publication.ts",
  ]) {
    const check = steps.findIndex((step) => step.run === command);
    if (check < 0 || upload < 0 || check >= upload)
      fail("browser and identity checks must precede Pages artifact upload");
  }
  return errors;
}

if (import.meta.main) {
  const problems = checkCIWorkflows(resolve(import.meta.dir, "../.."));
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(
    "GitHub CI workflows cover all contributions with read-only execution; Depot CI is disabled.",
  );
}
