/** The shared merge command consumes actual proof, never a green summary alone. */
import { validateCandidate } from "./candidate-proof";
import { checkout, type Checkout } from "../proof-inputs";
import type { Candidate } from "../red-main/red-main-store";
import type { API } from "../proof-api";
import { PROOF_JOBS, proofProblems } from "../ci-proof";
import {
  BROWSER_DETERMINISM_PARTITIONS,
  DETERMINISM_PARTITIONS,
  MAX_UNIT_PARTITIONS,
  PROOF_SHARDS,
  runtimeHostParts,
  shardNumbers,
  unitPartitionLimit,
} from "../proof-shards";
import { coveredCategories } from "../checks/check-receipt";
import type { Category } from "../red-main/red-main";

/** Non-proof jobs in `.github/workflows/ci.yml` that `verifyIntegrationProof` accounts for directly (#5371). */
export const HANDLED_WORKFLOW_JOBS = ["changeset", "build", "proof"] as const;
/** Proof categories whose selection runs `.github/workflows/ci.yml`'s shared `build` job (#5257, #5371). */
export const BUILD_CONSUMERS = [
  "pack",
  "browser",
  "layout",
  "endurance",
  "browser_determinism",
] as const;

/** Proof jobs whose matrix the planner publishes, with the receipt field that carries the published set and its largest size. */
const PLANNED_MATRICES = {
  determinism: { field: "determinismShards", max: DETERMINISM_PARTITIONS.max },
  browser_determinism: {
    field: "browserDeterminismShards",
    max: BROWSER_DETERMINISM_PARTITIONS.max,
  },
} as const;
/**
 * The most jobs one run can list: metadata, the shared build, the aggregate and
 * every proof job at its widest matrix. The inventory is bounded by this rather
 * than by a literal, so a new matrix or a wider one cannot make a complete run
 * look malformed (#4163, #5371).
 */
export const MAX_RUN_JOBS =
  HANDLED_WORKFLOW_JOBS.length +
  PROOF_JOBS.reduce(
    (jobs, name) =>
      jobs +
      (name === "unit"
        ? MAX_UNIT_PARTITIONS
        : name === "runtime_host"
          ? runtimeHostParts().length
          : name in PLANNED_MATRICES
            ? PLANNED_MATRICES[name as keyof typeof PLANNED_MATRICES].max
            : name in PROOF_SHARDS
              ? PROOF_SHARDS[name as keyof typeof PROOF_SHARDS]
              : 1),
    0,
  );

function checkoutFromJob(log: string): string {
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  const index = lines.findIndex((line) => line.includes("git log -1 --format=%H"));
  const value = index < 0 ? undefined : /\b([a-f0-9]{40})\s*$/.exec(lines[index + 1] ?? "")?.[1];
  if (!value) throw new Error("Actual selected job checkout is missing or ambiguous");
  return value;
}

export async function latestIntegrationRun(
  api: API,
  workflow: string,
  candidate: Candidate,
): Promise<any | undefined> {
  const result = await api.json(
    `actions/workflows/${workflow}/runs?event=pull_request&head_sha=${candidate.head}&per_page=10`,
  );
  if (!Array.isArray(result.workflow_runs))
    throw new Error("Missing canonical workflow run inventory");
  const runs: any[] = result.workflow_runs;
  return runs
    .filter(
      (run) =>
        run.event === "pull_request" &&
        run.head_sha === candidate.head &&
        run.repository?.html_url === candidate.repository &&
        run.head_repository?.html_url === candidate.repository &&
        run.pull_requests?.some((pr: { number: number }) => pr.number === candidate.pr),
    )
    .sort((a, b) => b.id - a.id)[0];
}

const metadataObject = (value: unknown): boolean =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type ContractReadiness = { state: "passed" | "pending" | "refused"; message: string };

/**
 * Whether the newest exact-head contract run can serve as the merge path's contract proof (#3573).
 * `confirm` reads it before taking a reservation, so a missing, cancelled or failed newest run is
 * refused before any candidate CI run is spent. An older passing run never stands in for it: the
 * gate reads the PR's title and labels, and a newer event may have changed them.
 */
export function contractReadiness(run: any, head: string): ContractReadiness {
  const fresh =
    "Start a fresh contract run (edit the PR body, or remove and re-add a label), wait for it to pass, then confirm again";
  const untouched = "No reservation was taken and no candidate CI was requested.";
  if (!metadataObject(run))
    return {
      state: "refused",
      message: `No contract run exists for head ${head}. ${fresh}. ${untouched}`,
    };
  const id = Number.isSafeInteger(run.id) ? run.id : "invalid";
  if (run.status !== "completed") {
    const pending = ["queued", "in_progress", "waiting", "requested", "pending"].includes(
      run.status,
    );
    return pending
      ? { state: "pending", message: `Newest contract run ${id} for head ${head} is ${run.status}` }
      : {
          state: "refused",
          message: `Newest contract run ${id} for head ${head} has an unrecognized status. ${fresh}. ${untouched}`,
        };
  }
  if (run.conclusion === "success")
    return { state: "passed", message: `Newest contract run ${id} for head ${head} passed` };
  const conclusion = [
    "failure",
    "cancelled",
    "neutral",
    "timed_out",
    "action_required",
    "stale",
    "startup_failure",
    "skipped",
  ].includes(run.conclusion)
    ? run.conclusion
    : "unrecognized";
  const remedy =
    conclusion === "failure"
      ? "Fix what it reports, or if the finding is stale, start a fresh contract run; then confirm again"
      : fresh;
  return {
    state: "refused",
    message: `Newest contract run ${id} for head ${head} concluded ${conclusion}; an older run cannot stand in for it. ${remedy}. ${untouched}`,
  };
}

/** Only bounded, recognized API metadata enters refusals; never stringify arbitrary values. */
function inventoryDiagnostic(inventory: any, run: any, head: string): string {
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : "invalid";
  const choice = (value: unknown, choices: readonly string[]) =>
    typeof value === "string" && choices.includes(value) ? value : "unrecognized";
  const names = [
    ...HANDLED_WORKFLOW_JOBS,
    ...PROOF_JOBS,
    ...["browser", "layout"].flatMap((name) =>
      shardNumbers(name as "browser" | "layout").map((shard) => `${name} (${shard})`),
    ),
    ...runtimeHostParts().map((part) => `runtime_host (${part})`),
    ...Array.from({ length: MAX_UNIT_PARTITIONS }, (_, index) => `unit (${index + 1})`),
    ...Object.entries(PLANNED_MATRICES).flatMap(([name, matrix]) =>
      Array.from({ length: matrix.max }, (_, index) => `${name} (${index + 1})`),
    ),
  ];
  const fields = metadataObject(inventory) ? inventory : {};
  const jobs = fields.jobs;
  const predicates: string[] = [];
  const offending: unknown[] = [];
  if (!metadataObject(inventory)) predicates.push("inventory is not an object");
  if (!Array.isArray(jobs)) predicates.push("jobs is not an array");
  else {
    if (fields.total_count !== jobs.length) predicates.push("total_count differs from jobs.length");
    if (!jobs.length) predicates.push("jobs.length is zero");
    if (jobs.length > MAX_RUN_JOBS) predicates.push(`jobs.length exceeds ${MAX_RUN_JOBS}`);
    // The endpoint requests at most 100 jobs. Bound diagnostics even for a malformed response.
    for (const [index, value] of jobs.slice(0, 100).entries()) {
      const job = metadataObject(value) ? value : {};
      const failed: string[] = [];
      if (!metadataObject(value)) failed.push("job is not an object");
      if (!Number.isSafeInteger(job.id)) failed.push("job.id is not a safe integer");
      if (job.run_id !== run.id) failed.push("job.run_id differs from run.id");
      if (job.head_sha !== head) failed.push("job.head_sha differs from candidate.head");
      if (job.status !== "completed") failed.push("job.status is not completed");
      if (!["success", "skipped"].includes(job.conclusion))
        failed.push("job.conclusion is not success/skipped");
      if (failed.length)
        offending.push({
          index,
          predicates: failed,
          job: {
            id: number(job.id),
            name: choice(job.name, names),
            status: choice(job.status, [
              "queued",
              "in_progress",
              "completed",
              "waiting",
              "requested",
              "pending",
            ]),
            conclusion: choice(job.conclusion, [
              "success",
              "skipped",
              "failure",
              "cancelled",
              "neutral",
              "timed_out",
              "action_required",
              "stale",
              "startup_failure",
            ]),
            run_id: number(job.run_id),
            head_sha:
              typeof job.head_sha === "string" && /^[a-f0-9]{40}$/.test(job.head_sha)
                ? job.head_sha
                : "invalid",
          },
        });
    }
  }
  return JSON.stringify({
    run_id: number(run.id),
    attempt: number(run.run_attempt),
    total_count: number(fields.total_count),
    page_length: Array.isArray(jobs) ? jobs.length : "unavailable",
    predicates,
    offending,
    ...(Array.isArray(jobs) && jobs.length > 100 ? { omitted_jobs: jobs.length - 100 } : {}),
  });
}

export async function verifyIntegrationProof(
  root: string,
  repository: string,
  candidate: Candidate,
  api: API,
  fetchCheckout: (sha: string) => void,
): Promise<{ run: number; checkout: Checkout; covered: Set<Category> }> {
  const run = await latestIntegrationRun(api, "ci.yml", candidate);
  const contract = await latestIntegrationRun(api, "contract.yml", candidate);
  if (
    run?.status !== "completed" ||
    run.conclusion !== "success" ||
    contract?.status !== "completed" ||
    contract.conclusion !== "success"
  )
    throw new Error("Complete current-candidate CI and contract proof required");
  const inventory = await api.json(
    `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (!metadataObject(inventory))
    throw new Error(
      `Incomplete or failed selected job inventory: ${inventoryDiagnostic(inventory, run, candidate.head)}`,
    );
  const jobs: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string;
    run_id: number;
    head_sha: string;
  }> = inventory.jobs;
  if (
    !Array.isArray(jobs) ||
    inventory.total_count !== jobs.length ||
    !jobs.length ||
    jobs.length > MAX_RUN_JOBS ||
    jobs.some(
      (job) =>
        !metadataObject(job) ||
        !Number.isSafeInteger(job.id) ||
        job.run_id !== run.id ||
        job.head_sha !== candidate.head ||
        job.status !== "completed" ||
        !["success", "skipped"].includes(job.conclusion),
    )
  )
    throw new Error(
      `Incomplete or failed selected job inventory: ${inventoryDiagnostic(inventory, run, candidate.head)}`,
    );
  const proofs = jobs.filter((job) => job.name === "proof" && job.conclusion === "success");
  if (proofs.length !== 1) throw new Error("Missing complete candidate aggregate");
  const proofLog = await api.log(proofs[0].id);
  const receipts = proofLog.split("\n").filter((line) => line.includes("BRAIN_CANDIDATE_RECEIPT "));
  if (
    receipts.length !== 1 ||
    !proofLog.includes("All selected hosted proof passed; remaining skips are planner-intended.")
  )
    throw new Error("Missing source-bound selected-proof receipt");
  const selectedLines = proofLog
    .split("\n")
    .filter((line) => line.includes("BRAIN_SELECTED_PROOF_RECEIPT "));
  if (selectedLines.length !== 1)
    throw new Error("Fresh structured selected-proof receipt required");
  const selected = JSON.parse(selectedLines[0]!.split("BRAIN_SELECTED_PROOF_RECEIPT ")[1]!) as {
    selections: Record<string, string>;
    results: Record<string, string>;
    retained?: unknown;
    unitShards: string | null;
    determinismShards?: string | null;
    browserDeterminismShards?: string | null;
  };
  // Retention is retired (#4107): a receipt naming a retained category is not fresh proof.
  if (
    selected.retained !== undefined &&
    (!Array.isArray(selected.retained) || selected.retained.length)
  )
    throw new Error("Retained proof is retired: every selected category must run fresh");
  const needs = {
    changeset: { result: "success", outputs: selected.selections },
    ...Object.fromEntries(PROOF_JOBS.map((name) => [name, { result: selected.results[name] }])),
  };
  if (proofProblems(needs).length)
    throw new Error("Selected proof did not satisfy the aggregate policy");
  const buildSelected = BUILD_CONSUMERS.some((name) => selected.selections[name] === "true");
  const expected = [
    "changeset:success",
    `build:${buildSelected ? "success" : "skipped"}`,
    "proof:success",
  ];
  for (const name of PROOF_JOBS) {
    const fresh = selected.selections[name] === "true";
    if (fresh && (name === "browser" || name === "layout"))
      expected.push(...shardNumbers(name).map((shard) => `${name} (${shard}):success`));
    // One job per native proof (#5808): every part must have run, as its own job.
    else if (fresh && name === "runtime_host")
      expected.push(...runtimeHostParts().map((part) => `${name} (${part}):success`));
    else if (fresh && name === "unit") {
      const shards: unknown = JSON.parse(selected.unitShards ?? "null");
      // Only a ready confirmation reaches the merge path, so its cap bounds the planned set (#4108).
      if (
        !Array.isArray(shards) ||
        !shards.length ||
        shards.length > unitPartitionLimit("confirmation") ||
        shards.some((value, index) => value !== index + 1)
      )
        throw new Error("Missing actual unit partition identity");
      expected.push(...shards.map((index) => `unit (${index}):success`));
    } else if (fresh && name in PLANNED_MATRICES) {
      // The aggregate validated this published set against the plan; every one of its partitions must have run (#4117, #4163).
      const matrix = PLANNED_MATRICES[name as keyof typeof PLANNED_MATRICES];
      const shards: unknown = JSON.parse(selected[matrix.field] ?? "null");
      if (
        !Array.isArray(shards) ||
        !shards.length ||
        shards.length > matrix.max ||
        shards.some((value, index) => value !== index + 1)
      )
        throw new Error(`Missing actual ${name} partition identity`);
      expected.push(...shards.map((index) => `${name} (${index}):success`));
    } else expected.push(`${name}:${fresh ? "success" : "skipped"}`);
  }
  if (
    JSON.stringify(jobs.map((job) => `${job.name}:${job.conclusion}`).sort()) !==
    JSON.stringify(expected.sort())
  )
    throw new Error("Actual selected job inventory differs from the validated selection");
  const receipt = JSON.parse(receipts[0]!.split("BRAIN_CANDIDATE_RECEIPT ")[1]!) as {
    event: string;
    head: string;
    base: string;
    checkout: Checkout;
  };
  if (
    !["opened", "reopened", "ready_for_review"].includes(receipt.event) ||
    receipt.head !== candidate.head ||
    receipt.base !== candidate.base
  )
    throw new Error("Proof does not bind this requested candidate");
  for (const job of jobs.filter((job) => job.conclusion === "success")) {
    if (
      checkoutFromJob(job.id === proofs[0].id ? proofLog : await api.log(job.id)) !==
      receipt.checkout.sha
    )
      throw new Error("Selected job ran a different checkout");
  }
  fetchCheckout(receipt.checkout.sha);
  if (JSON.stringify(checkout(root, receipt.checkout.sha)) !== JSON.stringify(receipt.checkout))
    throw new Error("Local immutable checkout differs from job evidence");
  await validateCandidate(
    root,
    {
      action: receipt.event,
      pull_request: {
        number: candidate.pr,
        draft: false,
        head: { sha: candidate.head },
        base: { ref: "main", sha: candidate.base },
      },
    },
    {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: receipt.checkout.sha,
      GITHUB_REPOSITORY: repository,
    },
    api,
    receipt.checkout,
  );
  return { run: run.id, checkout: receipt.checkout, covered: coveredCategories(selected) };
}
