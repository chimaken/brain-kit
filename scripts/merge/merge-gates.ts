/**
 * The merge gates both merge paths evaluate (#5259): `integrate.ts` under a
 * client-side lease, and the server-side merge workflow (`scripts/merge/land.ts`,
 * `.github/workflows/merge.yml`) without one. One definition each, so the two
 * paths refuse the same candidates with the same messages.
 */
import type { Candidate, RedMainStore } from "../red-main/red-main-store";
import type { API } from "../proof-api";
import { scanText } from "../checks/check-leakage";
import { latestIntegrationRun } from "./integration-proof";
import { gateDecision, type RedMainRecord } from "../red-main/red-main";
import {
  expeditedProblems,
  expeditedTests,
  fixProbeTitle,
  probeReceipt,
  type FeedbackEvidence,
  type ProbeEvidence,
} from "../red-main/red-main-expedite";
import type { isAncestor as gitAncestor } from "../red-main/red-main-cli";
import type { reviewGate as recordedReview } from "./review-receipt";
import type { classify as classifyProofSystem } from "../proof-system";
import {
  laneRefusal,
  type checkQualification as qualify,
  type readLane as laneAt,
  type MainRun,
} from "../proof-system-lane";

/** What the gates read: the GitHub API and CLI, the coordination store on a full-history checkout, and the checks that read Git. */
export interface GateContext {
  api: API;
  gh(...args: string[]): Promise<string>;
  store: Pick<RedMainStore, "root" | "git" | "read">;
  /** `owner/name` of the authenticated repository. */
  repository: string;
  /** `git cat-file -e <sha>^{commit}` on `cwd`. */
  hasCommit(sha: string, cwd: string): boolean;
  isAncestor: typeof gitAncestor;
  reviewGate: typeof recordedReview;
  classify: typeof classifyProofSystem;
  checkQualification: typeof qualify;
  readLane: typeof laneAt;
}

/** An ordinary open same-repository PR targeting `main`, with `main`'s live tip and whether the recorded base lags it (#5620). */
export async function ordinaryMainCandidate(
  ctx: GateContext,
  pr: number,
): Promise<{ candidate: Candidate; recordedBase: string; staleBase: boolean }> {
  const live = await ctx.api.json(`pulls/${pr}`),
    base = await ctx.api.json("git/ref/heads/main");
  if (
    live.state !== "open" ||
    live.stack ||
    live.base?.ref !== "main" ||
    live.head?.repo?.full_name !== ctx.repository ||
    live.base?.repo?.full_name !== ctx.repository ||
    !/^[a-f0-9]{40}$/.test(live.head?.sha ?? "") ||
    !/^[a-f0-9]{40}$/.test(live.base?.sha ?? "") ||
    !/^[a-f0-9]{40}$/.test(base.object?.sha ?? "")
  ) {
    throw new Error(
      "An open ordinary exact-main candidate is required; refresh stale or unsupported native candidates",
    );
  }
  const mainTip: string = base.object.sha,
    recordedBase: string = live.base.sha;
  return {
    candidate: {
      repository: `https://github.com/${ctx.repository}`,
      pr,
      head: live.head.sha,
      base: mainTip,
    },
    recordedBase,
    staleBase: recordedBase !== mainTip,
  };
}

/** The live PR as an ordinary candidate against main's current tip; anything else is refused. */
export async function exactMainCandidate(ctx: GateContext, pr: number): Promise<Candidate> {
  const { candidate, staleBase } = await ordinaryMainCandidate(ctx, pr);
  if (staleBase)
    throw new Error(
      "An open ordinary exact-main candidate is required; refresh stale or unsupported native candidates",
    );
  return candidate;
}

/**
 * Cooperative merge blocking while red (#2942): a candidate whose merge ref contains
 * the bad commit proceeds only as a declared fix (#3321). Unknown ancestry refuses.
 * Returns the refusal, or null.
 */
export function redMainRefusal(ctx: GateContext, desired: Candidate): string | null {
  const decision = gateDecision({
    record: ctx.store.read().redMain,
    pr: desired.pr,
    contains: (sha) =>
      ctx.isAncestor(sha, desired.base, ctx.store.root) ||
      ctx.isAncestor(sha, desired.head, ctx.store.root),
  });
  return decision.refuse
    ? `${decision.message}; only a declared fix may confirm or merge (bun scripts/merge/integrate.ts declare-fix <pr>)`
    : null;
}

function ensureCommit(ctx: GateContext, sha: string) {
  if (!ctx.hasCommit(sha, ctx.store.root)) ctx.store.git(["fetch", "origin", sha]);
}

/** The main-push CI run at one squash: the newest of at most ten, one API read. */
export async function mainRunAt(
  ctx: Pick<GateContext, "api">,
  sha: string,
): Promise<MainRun | null> {
  const runs =
    (
      await ctx.api.json(
        `actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=10`,
      )
    ).workflow_runs ?? [];
  const run = runs.filter((r: any) => r.head_sha === sha).sort((a: any, b: any) => b.id - a.id)[0];
  return run ? { id: run.id, status: run.status, conclusion: run.conclusion ?? null } : null;
}

/**
 * Proof-system lane (#3269, #3271): a proof-system candidate needs off-main qualification on the PR
 * and an open stability window. Product candidates are never refused here. A declared red-main fix,
 * expedited or confirmed ordinarily, is exempt: a fix that waited for the window it repairs could never land.
 * Returns the refusal, or null.
 */
export async function proofSystemRefusal(
  ctx: GateContext,
  desired: Candidate,
  fixesRun: number | undefined,
): Promise<string | null> {
  if (fixesRun !== undefined || ctx.store.read().redMain.open?.fixes.includes(desired.pr))
    return null;
  for (const sha of [desired.base, desired.head]) ensureCommit(ctx, sha);
  const from = ctx.store.git(["merge-base", desired.base, desired.head]);
  const candidateClass = ctx.classify(from, desired.head, { cwd: ctx.store.root });
  if (!candidateClass.proofSystem) return null;
  const problems: string[] = [];
  const qualification = await ctx.checkQualification({
    body: (await ctx.api.json(`pulls/${desired.pr}`)).body,
    repository: ctx.repository,
    head: desired.head,
    cwd: ctx.store.root,
    ensure: (sha) => ensureCommit(ctx, sha),
    async readRun(id) {
      const run = await ctx.api.json(`actions/runs/${id}`).catch(() => null);
      return run
        ? {
            id,
            headSha: run.head_sha ?? null,
            repository: run.repository?.full_name ?? null,
            status: run.status ?? null,
            conclusion: run.conclusion ?? null,
          }
        : null;
    },
  });
  if ("refusal" in qualification) problems.push(qualification.refusal);
  const lane = laneRefusal(
    await ctx.readLane(desired.base, (sha) => mainRunAt(ctx, sha), { cwd: ctx.store.root }),
  );
  if (lane) problems.push(lane);
  const paths = [...new Set(candidateClass.reasons.map((reason) => reason.path))].join(", ");
  return problems.length
    ? `Proof-system candidate refused (${paths}): ${problems.join(". ")}`
    : null;
}

/**
 * The recorded independent review of a core-package candidate (#4110); returns the refusal or null.
 * A candidate outside the core packages is never asked, and its comments are never read.
 */
export function reviewRefusal(ctx: GateContext, desired: Candidate): Promise<string | null> {
  return ctx.reviewGate(ctx.store.root, desired, async () => {
    const bodies: string[] = [];
    for (let page = 1; ; page++) {
      const batch: Array<{ body?: string | null }> = await ctx.api.json(
        `issues/${desired.pr}/comments?per_page=100&page=${page}`,
      );
      bodies.push(...batch.map((comment) => comment.body ?? ""));
      if (batch.length < 100) return bodies;
    }
  });
}

/** The PR and every delivered or advanced issue carry one release milestone, and the list names every closing issue; throws otherwise. */
export async function checkMilestones(ctx: GateContext, pr: number, issueRefs: string[]) {
  const live = await ctx.api.json(`pulls/${pr}`);
  if (!live.milestone?.title) throw new Error("PR release milestone required");
  const closing = JSON.parse(
    await ctx.gh(
      "pr",
      "view",
      String(pr),
      "--repo",
      ctx.repository,
      "--json",
      "closingIssuesReferences",
    ),
  ).closingIssuesReferences;
  const required: string[] = closing.map((issue: { url: string }) => {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(issue.url);
    if (!match) throw new Error("Unknown closing-issue identity");
    return `${match[1]}#${match[2]}`;
  });
  if (!issueRefs.length || required.some((ref) => !issueRefs.includes(ref)))
    throw new Error("Explicit delivered/advanced issues must include every closing issue");
  for (const ref of issueRefs) {
    const [repo, number] = ref.split("#"),
      issue = JSON.parse(await ctx.gh("api", `repos/${repo}/issues/${number}`));
    if (issue.milestone?.title !== live.milestone.title)
      throw new Error(`Release milestone mismatch: ${ref}`);
  }
}

/** Writes the red-main record on the coordination ref, rereading and retrying a concurrent update; a record that fails the leakage gate is never published. */
export async function updateRedMain(
  store: Pick<RedMainStore, "read" | "publishRedMain">,
  clock: () => Promise<number>,
  sleep: (ms: number) => Promise<unknown>,
  update: (record: RedMainRecord, now: number) => RedMainRecord,
): Promise<RedMainRecord> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = store.read(),
      record = update(snapshot.redMain, await clock());
    if (record === snapshot.redMain) return record;
    if (scanText("coordination", JSON.stringify(record)).length)
      throw new Error("Public coordination state failed the leakage gate");
    if (store.publishRedMain(snapshot, record)) return record;
    await sleep(100 * 2 ** attempt);
  }
  throw new Error("Concurrent coordination update; bounded retries exhausted");
}

/** The newest fifty fix, flake and bisect probe dispatches (#2940). */
export async function probeRuns(ctx: GateContext): Promise<any[]> {
  return (
    (
      await ctx.api.json(
        `actions/workflows/red-main-probe.yml/runs?event=workflow_dispatch&per_page=50`,
      )
    ).workflow_runs ?? []
  );
}

async function fixProbe(
  ctx: GateContext,
  source: number,
  sha: string,
  after = 0,
): Promise<ProbeEvidence | null> {
  const run = (await probeRuns(ctx))
    .filter((r) => r.display_title === fixProbeTitle(source, sha) && r.id > after)
    .sort((a, b) => b.id - a.id)[0];
  if (!run) return null;
  if (run.status !== "completed")
    return { run: run.id, status: run.status, conclusion: null, receipt: null };
  const jobs =
    (await ctx.api.json(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`))
      .jobs ?? [];
  const job = jobs.find((entry: { name: string }) => entry.name === "probe");
  return {
    run: run.id,
    status: "completed",
    conclusion: run.conclusion,
    receipt: job ? probeReceipt(await ctx.api.log(job.id)) : null,
  };
}

async function feedbackEvidence(
  ctx: GateContext,
  desired: Candidate,
): Promise<FeedbackEvidence | null> {
  const run = await latestIntegrationRun(ctx.api, "ci.yml", desired);
  if (!run) return null;
  const jobs =
    (await ctx.api.json(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`))
      .jobs ?? [];
  const find = (name: string) => jobs.find((job: { name: string }) => job.name === name);
  const done = (job: any) => (job?.status === "completed" ? (job.conclusion as string) : null);
  const changeset = find("changeset");
  const cadence = done(changeset)
    ? (/"cadence":\s*"(\w+)"/.exec(await ctx.api.log(changeset.id))?.[1] ?? null)
    : null;
  return { run: run.id, cadence, changeset: done(changeset), verify: done(find("verify")) };
}

/**
 * Expedited fix evidence for the exact candidate (#2940): fix probes newer than `after` red at the
 * exact base and green at the exact head, and the exact head's fast invariants. Throws the ruling's refusals.
 */
export async function expeditedEvidence(
  ctx: GateContext,
  desired: Candidate,
  fixesRun: number,
  after = { probe: 0, run: 0 },
) {
  const tests = expeditedTests(ctx.store.read().redMain, fixesRun);
  for (const sha of [desired.head, desired.base])
    if (!ctx.hasCommit(sha, ctx.store.root)) ctx.store.git(["fetch", "origin", sha]);
  const deleted = ctx.store
    .git([
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=D",
      `${desired.base}...${desired.head}`,
    ])
    .split("\n")
    .filter(Boolean);
  const run = await feedbackEvidence(ctx, desired),
    feedback = run && run.run > after.run ? run : null;
  const [baseProbe, headProbe] = [
    await fixProbe(ctx, fixesRun, desired.base, after.probe),
    await fixProbe(ctx, fixesRun, desired.head, after.probe),
  ];
  return {
    tests,
    baseProbe,
    headProbe,
    feedback,
    problems: expeditedProblems({
      tests,
      base: desired.base,
      head: desired.head,
      deleted,
      baseProbe,
      headProbe,
      feedback,
    }),
  };
}
