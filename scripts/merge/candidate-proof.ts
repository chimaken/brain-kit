/** Exact merge-candidate validation; feedback never authorizes merging. */
import {
  browserDeterminismShards,
  determinismShards,
  planFromEnvironment,
  proofCadence,
  proofSelections,
  redMainSnapshot,
  unitShards,
} from "../ci-plan";
import type { RedMainRecord } from "../red-main/red-main";
import { checkout, type Checkout } from "../proof-inputs";
import { GitHubProofAPI, type API } from "../proof-api";

const CONFIRMATION_REQUIRED =
  "Candidate confirmation required: convert this PR to draft, then mark ready for review after the final push.";

export async function validateCandidate(
  root: string,
  event: any,
  env: NodeJS.ProcessEnv,
  api?: API,
  actual: Checkout = checkout(root),
): Promise<void> {
  const cadence = proofCadence(env, event);
  // Draft heavy feedback is never proof; only an exact-head ready confirmation is (#3272).
  if (cadence === "feedback-heavy")
    throw new Error(`Draft heavy feedback is never proof. ${CONFIRMATION_REQUIRED}`);
  if (cadence === "feedback") throw new Error(CONFIRMATION_REQUIRED);
  if (cadence === "draft") return requireLiveDraft(event, api);
  if (cadence !== "confirmation") return;
  const pr = event.pull_request;
  if (
    !Number.isSafeInteger(pr?.number) ||
    pr.number < 1 ||
    !pr.base?.ref ||
    !pr.head?.sha ||
    !pr.base?.sha ||
    actual.sha !== env.GITHUB_SHA ||
    JSON.stringify(actual.parents) !== JSON.stringify([pr.base.sha, pr.head.sha])
  ) {
    throw new Error("Candidate checkout does not match the requested head/base merge identity");
  }
  if (!api)
    throw new Error("Candidate confirmation requires live read-only GitHub identity verification");
  const live = await api.json(`pulls/${pr.number}`);
  const base = await api.json(`git/ref/heads/${encodeURIComponent(pr.base.ref)}`);
  const commit = await api.json(`git/commits/${actual.sha}`);
  if (
    live.state !== "open" ||
    live.draft !== false ||
    live.head?.sha !== pr.head.sha ||
    live.base?.ref !== pr.base.ref ||
    live.base?.repo?.full_name !== env.GITHUB_REPOSITORY ||
    base.object?.sha !== pr.base.sha
  ) {
    throw new Error(
      "Candidate became stale: the live PR head, readiness or base changed; request confirmation again",
    );
  }
  if (
    commit.sha !== actual.sha ||
    commit.tree?.sha !== actual.tree ||
    JSON.stringify(commit.parents?.map((parent: any) => parent.sha)) !==
      JSON.stringify(actual.parents)
  ) {
    throw new Error("Candidate checkout differs from immutable GitHub commit evidence");
  }
  console.log(
    `BRAIN_CANDIDATE_RECEIPT ${JSON.stringify({ event: event.action, head: pr.head.sha, base: pr.base.sha, checkout: actual })}`,
  );
}

/** Draft gates pass only while the PR is still a draft at this head. A draft run
 * queued after the ready event cancels its confirmation run, so the payload alone
 * cannot tell a cheap draft from a ready PR (#2363). */
async function requireLiveDraft(event: any, api?: API): Promise<void> {
  const pr = event.pull_request;
  if (!Number.isSafeInteger(pr?.number) || pr.number < 1 || !pr.head?.sha)
    throw new Error("Draft proof is missing its PR identity");
  if (!api) throw new Error("Draft proof requires live read-only GitHub readiness verification");
  const live = await api.json(`pulls/${pr.number}`);
  if (live.state !== "open" || live.draft !== true || live.head?.sha !== pr.head.sha) {
    throw new Error(
      `Draft proof is stale: the live PR is ready, closed or at another head. ${CONFIRMATION_REQUIRED}`,
    );
  }
}

/**
 * A main push is planned with the red-main set the metadata job read (#3541):
 * re-planning without it refuses every push whose open incident widens the selection.
 */
export function validateSelections(
  root: string,
  event: any,
  env: NodeJS.ProcessEnv,
  outputs: Record<string, string> | undefined,
  redMain: (oid: string | undefined) => RedMainRecord | null = (oid) =>
    redMainSnapshot(root, oid).record,
): void {
  const cadence = proofCadence(env, event);
  if (outputs?.cadence !== cadence)
    throw new Error("Candidate selection cadence is missing or inconsistent");
  if (env.GITHUB_EVENT_NAME === "push" && !outputs?.red_main_oid)
    throw new Error("Main proof is missing its red-main coordination snapshot");
  const record = env.GITHUB_EVENT_NAME === "push" ? redMain(outputs!.red_main_oid) : null;
  const plan = planFromEnvironment(
    root,
    {
      ...env,
      BASE_SHA: event.pull_request?.base?.sha,
      BEFORE_SHA: event.before,
      HEAD_SHA: event.pull_request?.head?.sha ?? env.GITHUB_SHA,
    },
    record,
  );
  plan.cadence = cadence;
  const selections = proofSelections(plan);
  for (const [category, selected] of Object.entries(selections)) {
    if (outputs?.[category] !== String(selected))
      throw new Error(`${category}: required candidate selection differs from actual inputs`);
  }
  // The matrix ran the partitions the metadata job published; they must be the planned set (#4108).
  if (selections.unit && outputs?.unit_shards !== JSON.stringify(unitShards(plan)))
    throw new Error("unit: published partition set differs from the planned one");
  // A dropped or added partition would leave a selected file unrepeated, or repeat one the plan put elsewhere (#4117).
  if (
    selections.determinism &&
    outputs?.determinism_shards !== JSON.stringify(determinismShards(plan))
  )
    throw new Error("determinism: published partition set differs from the planned one");
  // The same for changed browser specs: every pair runs in exactly one published partition (#4163).
  if (
    selections.browser_determinism &&
    outputs?.browser_determinism_shards !== JSON.stringify(browserDeterminismShards(plan))
  )
    throw new Error("browser_determinism: published partition set differs from the planned one");
}

export async function requireCandidate(
  root: string,
  event: any,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (env.GITHUB_ACTIONS !== "true") return; // Local aggregate fixtures have no hosted identity.
  const api =
    env.GH_TOKEN && env.GITHUB_REPOSITORY
      ? new GitHubProofAPI(env.GITHUB_REPOSITORY, env.GH_TOKEN)
      : undefined;
  await validateCandidate(root, event, env, api);
}

if (import.meta.main) {
  try {
    const event = process.env.GITHUB_EVENT_PATH
      ? await Bun.file(process.env.GITHUB_EVENT_PATH).json()
      : {};
    await requireCandidate(process.cwd(), event, process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
