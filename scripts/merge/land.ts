/**
 * The server-side merge (#5259, Re-ruling 10; #5620 queue and clean refresh).
 * `.github/workflows/merge.yml` runs this from main's own code: real merges
 * queue FIFO in `merge-main` (`queue: max`), while dry runs execute immediately
 * in a per-run group. When `main` advances while a PR waits in the queue, a
 * real merge refreshes the branch with a clean two-parent merge of `main`
 * (`update-branch`, `expected_head_sha`), verifies its parents and tree, waits
 * for fresh hosted checks and merges with the app token.
 *
 *   PR=<n> HEAD_SHA=<sha> ISSUES=owner/repo#N,... [CONFIRM=true | FIXES_MAIN_RUN=<run>] [MERGE_METHOD=squash|merge] [DRY_RUN=true] bun scripts/merge/land.ts
 *
 * `FIXES_MAIN_RUN` is the expedited red-main fix (#2940, ported from
 * `integrate.ts confirm --fixes-main-run`): it declares the PR a fix of the
 * open record, dispatches fix probes at the exact base and head, requests the
 * head's fast invariants, waits for them inside the merge queue, and records
 * the expedited squash on the red-main record.
 *
 * Reads use `GH_TOKEN` (the workflow's read-only token). Only branch refresh,
 * the ready transition, expedited probe/record writes and the merge use
 * `BRAIN_MERGE_TOKEN`, the app installation token: a write made with the
 * workflow's own token starts no downstream workflow run, and every main gate
 * reads those runs. A dry run evaluates every gate, prints what it would do,
 * and writes nothing; it needs no app token.
 */
import {
  verifyIntegrationProof as provedIntegration,
  contractReadiness,
  latestIntegrationRun,
} from "./integration-proof";
import {
  githubServerTime,
  RedMainStore,
  sameCandidate,
  type Candidate,
} from "../red-main/red-main-store";
import {
  checkMilestones,
  exactMainCandidate,
  expeditedEvidence,
  ordinaryMainCandidate,
  probeRuns,
  proofSystemRefusal,
  redMainRefusal,
  reviewRefusal,
  updateRedMain,
  type GateContext,
} from "./merge-gates";
import { expeditedTests } from "../red-main/red-main-expedite";
import { declareFix, recordExpedited } from "../red-main/red-main";
import { receiptFromBody, receiptRefusal } from "../checks/check-receipt";
import { touchesCorePackages } from "./fast-lane";
import { CATEGORIES, type Category } from "../red-main/red-main";
import { isAncestor as gitAncestor } from "../red-main/red-main-cli";
import { reviewGate as recordedReview } from "./review-receipt";
import { classify as classifyProofSystem } from "../proof-system";
import { checkQualification as qualify, readLane as laneAt } from "../proof-system-lane";
import { gitResult } from "../lib/git";
import { gh as runGh } from "../lib/gh";
import type { API } from "../proof-api";

/** How long a `CONFIRM` run waits for the candidate confirmation it requested, inside the workflow's 105-minute limit. */
const CONFIRM_WAIT_MS = 75 * 60_000;
/** How long a stale-base refresh waits for GitHub's async `update-branch` commit to land on the PR (#5620). */
export const UPDATE_WAIT_MS = 2 * 60_000;
const UPDATE_POLL_MS = 5_000;
/** How long a refreshed head waits for GitHub to create its `contract.yml` or `ci.yml` runs after `update-branch` (#5620). */
export const RUN_APPEAR_WAIT_MS = 3 * 60_000;
/** How long a refreshed fast-lane head waits for its `synchronize` CI run to finish (#5620). */
const FAST_CI_WAIT_MS = 20 * 60_000;
/**
 * How long a merge waits for GitHub to close the PR's closing issues. GitHub closes them
 * asynchronously after a merge, and skips them without an error when the merging app lacks
 * Issues write (#5259).
 */
export const CLOSE_WAIT = { attempts: 6, ms: 10_000 };
/** How long it waits for a pending exact-head contract run before requesting confirmation (#3573). */
const CONTRACT_WAIT_MS = 10 * 60_000;
/** How often a waiting merge reads its evidence again. */
const POLL_MS = 60_000;

export interface LandIO {
  env: Record<string, string | undefined>;
  /** `gh` with the workflow's read token. */
  gh(...args: string[]): Promise<string>;
  /** `gh` with the merge app's token; called only for the ready transition and the merge. */
  ghWrite(...args: string[]): Promise<string>;
  store(): Pick<RedMainStore, "root" | "git" | "read">;
  /** The coordination store pushing with the merge app's token; used only for red-main record writes in a real expedited fix. */
  writeStore(repository: string): Pick<RedMainStore, "read" | "publishRedMain">;
  now(): number;
  sleep(ms: number): Promise<unknown>;
  out(line: string): void;
  err(line: string): void;
  hasCommit(sha: string, cwd: string): boolean;
  /** `git merge-tree --write-tree <base> <head>` on `cwd`. */
  mergeTree(base: string, head: string, cwd: string): { exitCode: number; stdout: string };
  isAncestor: GateContext["isAncestor"];
  reviewGate: GateContext["reviewGate"];
  classify: GateContext["classify"];
  checkQualification: GateContext["checkQualification"];
  readLane: GateContext["readLane"];
  verifyIntegrationProof: typeof provedIntegration;
}

/** The request the workflow dispatch carries; throws on anything malformed. */
export function landRequest(env: Record<string, string | undefined>) {
  const pr = Number(env.PR),
    head = env.HEAD_SHA ?? "";
  if (!/^[1-9]\d{0,9}$/.test(env.PR ?? "") || !Number.isSafeInteger(pr))
    throw new Error("PR must be a positive pull request number");
  if (!/^[a-f0-9]{40}$/.test(head))
    throw new Error("HEAD_SHA must be the exact 40-character head SHA");
  const issues = (env.ISSUES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    !issues.length ||
    issues.length > 100 ||
    issues.some((value) => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/.test(value))
  ) {
    throw new Error(
      "ISSUES must list 1-100 delivered or advanced issues as owner/repo#N, including every closing issue",
    );
  }
  const flag = (name: string) => {
    const value = env[name] ?? "false";
    if (value !== "true" && value !== "false") throw new Error(`${name} must be true or false`);
    return value === "true";
  };
  const fixes = env.FIXES_MAIN_RUN ?? "";
  if (fixes && (!/^[1-9]\d{0,15}$/.test(fixes) || !Number.isSafeInteger(Number(fixes))))
    throw new Error("FIXES_MAIN_RUN must be the open red-main record's main CI run ID");
  const confirm = flag("CONFIRM");
  if (fixes && confirm)
    throw new Error(
      "FIXES_MAIN_RUN and CONFIRM exclude each other: an expedited fix requests its own evidence",
    );
  const method = env.MERGE_METHOD || "squash";
  if (method !== "squash" && method !== "merge")
    throw new Error("MERGE_METHOD must be squash or merge");
  if (method === "merge" && fixes)
    throw new Error("An expedited fix is recorded as a squash; MERGE_METHOD=merge does not apply");
  const dispatcher = Number(env.DISPATCHER_ID);
  return {
    pr,
    head,
    issues,
    dryRun: flag("DRY_RUN"),
    confirm,
    method: method as "squash" | "merge",
    fixesRun: fixes ? Number(fixes) : undefined,
    dispatcher: Number.isSafeInteger(dispatcher) && dispatcher > 0 ? dispatcher : undefined,
  };
}

/** Hosted categories a fast-lane run's successful jobs proved, by job name (`unit (3)` is `unit`). */
export function fastLaneCoverage(
  jobs: readonly { name: string; conclusion: string | null }[],
): Set<Category> {
  const covered = new Set<Category>(["changeset"]);
  for (const job of jobs) {
    const category = job.name.split(" ")[0] as Category;
    if (job.conclusion === "success" && (CATEGORIES as readonly string[]).includes(category))
      covered.add(category);
  }
  return covered;
}

/**
 * The fast lane's hosted evidence (docs/decisions/ci-utility.md, "Fast lane outside the core packages"):
 * the newest CI run on the exact head finished with no failed or cancelled job except the `proof` aggregate,
 * which a ready head without confirmation fails by design. Returns the refusal, or the covered categories.
 */
async function fastLaneEvidence(
  api: API,
  desired: Candidate,
): Promise<{ refusal: string } | { run: number; covered: Set<Category> }> {
  const run = await latestIntegrationRun(api, "ci.yml", desired);
  if (!run) return { refusal: `No CI run exists for head ${desired.head}` };
  if (run.status !== "completed")
    return {
      refusal: `Newest CI run ${run.id} for head ${desired.head} is ${run.status}; dispatch again once it completes`,
    };
  const inventory = await api.json(
    `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  const jobs: Array<{ name: string; status: string; conclusion: string | null }> = Array.isArray(
    inventory?.jobs,
  )
    ? inventory.jobs
    : [];
  if (!jobs.length || inventory.total_count !== jobs.length)
    return { refusal: `Newest CI run ${run.id} has no complete job inventory` };
  const failed = jobs.filter(
    (job) =>
      job.name !== "proof" &&
      (job.status !== "completed" || !["success", "skipped"].includes(job.conclusion ?? "")),
  );
  if (failed.length)
    return {
      refusal: `Newest CI run ${run.id} for head ${desired.head} has failed, cancelled or unfinished jobs: ${failed.map((job) => `${job.name} (${job.conclusion ?? job.status})`).join(", ")}`,
    };
  if (!jobs.some((job) => job.name === "changeset" && job.conclusion === "success"))
    return { refusal: `Newest CI run ${run.id} has no passing metadata job` };
  return { run: run.id, covered: fastLaneCoverage(jobs) };
}

/** Runs one server-side merge; resolves to the exit code: 0 merged or a passing dry run, 1 refused. */
export async function runLand(io: LandIO): Promise<number> {
  const gates: string[] = [],
    pass = (gate: string) => {
      gates.push(gate);
    };
  try {
    const request = landRequest(io.env);
    if (!request.dryRun) {
      // A real merge runs only main's own gate code with the app's token.
      if (io.env.GITHUB_REF !== "refs/heads/main")
        throw new Error(
          `A real merge runs only from main's workflow, not ${io.env.GITHUB_REF ?? "an unknown ref"}; dispatch a dry run to test a branch`,
        );
      if (!io.env.BRAIN_MERGE_TOKEN)
        throw new Error(
          "A real merge needs the merge app's token (BRAIN_MERGE_TOKEN); a dry run needs none",
        );
    }
    const repository = await io.gh(
      "repo",
      "view",
      "--json",
      "nameWithOwner",
      "--jq",
      ".nameWithOwner",
    );
    const store = io.store();
    const remote = store
      .git(["remote", "get-url", "origin"])
      .replace(/^git@github.com:/, "https://github.com/")
      .replace(/\.git$/, "");
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      remote !== `https://github.com/${repository}`
    )
      throw new Error("Authenticated repository and origin differ");
    const api: API = {
      async json(path) {
        return JSON.parse(await io.gh("api", `repos/${repository}/${path}`));
      },
      async log(id) {
        return io.gh(
          "api",
          "--allow-escape-sequences",
          `repos/${repository}/actions/jobs/${id}/logs`,
        );
      },
    };
    const ctx: GateContext = {
      api,
      gh: io.gh,
      store,
      repository,
      hasCommit: io.hasCommit,
      isAncestor: io.isAncestor,
      reviewGate: io.reviewGate,
      classify: io.classify,
      checkQualification: io.checkQualification,
      readLane: io.readLane,
    };
    const clock = async () =>
      githubServerTime(
        await io.gh(
          "api",
          "--include",
          "-H",
          "Cache-Control: no-cache",
          `repos/${repository}/git/ref/heads/main?merge_clock=${io.now()}`,
        ),
      );
    const initial = await ordinaryMainCandidate(ctx, request.pr);
    if (initial.candidate.head !== request.head) {
      throw new Error(
        `PR #${request.pr} moved: its head is ${initial.candidate.head}, not the requested ${request.head}; dispatch again for the new head`,
      );
    }
    let expectedHead = request.head;
    /** The candidate must still be the expected head on main's current tip. */
    const live = async (): Promise<Candidate> => {
      const current = await exactMainCandidate(ctx, request.pr);
      if (current.head !== expectedHead)
        throw new Error(
          `PR #${request.pr} moved: its head is ${current.head}, not the requested ${expectedHead}; dispatch again for the new head`,
        );
      return current;
    };
    const refuse = (refusal: string | null) => {
      if (refusal) throw new Error(refusal);
    };
    const cleanTree = (candidate: Candidate, message: string) => {
      for (const sha of [candidate.base, candidate.head])
        if (!io.hasCommit(sha, store.root)) store.git(["fetch", "origin", sha]);
      const merged = io.mergeTree(candidate.base, candidate.head, store.root);
      const sha = merged.stdout.split("\n")[0]?.trim() ?? "";
      if (merged.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(message);
      return sha;
    };

    let desired = initial.candidate;
    const staleBase = initial.staleBase;
    pass(
      staleBase
        ? "ordinary candidate behind main's tip (clean refresh eligible)"
        : "exact-head candidate on main's tip",
    );
    if (request.fixesRun !== undefined) {
      return await landExpedited(
        io,
        { ...request, fixesRun: request.fixesRun },
        {
          ctx,
          api,
          store,
          repository,
          desired,
          clock,
          live,
          pass,
          gates,
          staleBase,
          recordedBase: initial.recordedBase,
          setHead: (head) => {
            expectedHead = head;
          },
          cleanTree,
        },
      );
    }
    refuse(redMainRefusal(ctx, desired));
    pass("main is not red for this candidate");
    await checkMilestones(ctx, desired.pr, request.issues);
    pass("release milestones");
    const body = (await api.json(`pulls/${desired.pr}`)).body;
    if (!receiptFromBody(body)) throw new Error(receiptRefusal("", new Set())!);
    refuse(await reviewRefusal(ctx, desired));
    pass("recorded independent review where required");
    refuse(await proofSystemRefusal(ctx, desired, undefined));
    pass("proof-system lane");
    for (const sha of [desired.base, desired.head])
      if (!io.hasCommit(sha, store.root)) store.git(["fetch", "origin", sha]);
    const paths = store
      .git(["diff", "--name-only", "--no-renames", `${desired.base}...${desired.head}`])
      .split("\n")
      .filter(Boolean);
    const lane = touchesCorePackages(paths) ? "full" : "fast";
    pass(`${lane} lane`);

    let refreshed = false,
      updatedFrom: string | undefined;
    if (staleBase) {
      const refreshTree = cleanTree(desired, "The head does not merge cleanly onto main's tip");
      if (request.dryRun) {
        pass("would auto-update onto main's tip (clean merge)");
        pass(
          lane === "full"
            ? "would request ready confirmation and wait for it after branch refresh"
            : "would wait for refreshed exact-head CI, contract run and check:pr receipt",
        );
        io.out(
          JSON.stringify({
            dryRun: true,
            wouldMerge: true,
            wouldUpdateBranch: true,
            staleBase: initial.recordedBase,
            method: request.method,
            pr: desired.pr,
            head: desired.head,
            base: desired.base,
            lane,
            proofRun: null,
            tree: refreshTree,
            gates,
          }),
        );
        return 0;
      }
      updatedFrom = desired.head;
      desired = await refreshStaleBase(io, ctx, desired, refreshTree);
      expectedHead = desired.head;
      refreshed = true;
      pass("refreshed PR branch cleanly onto main's tip");
      // Re-verify the clean merge kept both the review record and proof-system qualification valid.
      refuse(await reviewRefusal(ctx, desired));
      refuse(await proofSystemRefusal(ctx, desired, undefined));
    }

    let tree: string | undefined, proofRun: number | undefined;
    if (lane === "fast") {
      if (refreshed) {
        await waitForContract(io, api, desired, live, true);
        await waitForFastLaneCI(io, api, desired, live);
      } else {
        const contract = contractReadiness(
          await latestIntegrationRun(api, "contract.yml", desired),
          desired.head,
        );
        if (contract.state !== "passed") throw new Error(contract.message);
      }
      const evidence = await fastLaneEvidence(api, desired);
      if ("refusal" in evidence) throw new Error(evidence.refusal);
      refuse(receiptRefusal(body, evidence.covered));
      pass("exact-head CI, contract run and check:pr receipt");
      tree = cleanTree(desired, "The head does not merge cleanly onto main's tip");
      proofRun = evidence.run;
    } else if (request.confirm && request.dryRun) {
      pass("would request ready confirmation and wait for it");
    } else {
      if (request.confirm || refreshed)
        await requestConfirmation(io, api, desired, live, refreshed);
      const proof = await io.verifyIntegrationProof(store.root, repository, desired, api, (sha) => {
        store.git(["fetch", "origin", sha]);
      });
      refuse(receiptRefusal(body, proof.covered));
      pass("exact-head confirmation proof and check:pr receipt");
      tree = proof.checkout.tree;
      proofRun = proof.run;
    }

    if (request.dryRun) {
      io.out(
        JSON.stringify({
          dryRun: true,
          wouldMerge: true,
          method: request.method,
          pr: desired.pr,
          head: desired.head,
          base: desired.base,
          lane,
          proofRun: proofRun ?? null,
          tree: tree ?? null,
          gates,
        }),
      );
      return 0;
    }
    // Read everything that can change once more, immediately before the merge.
    const squash = await mergeExactHead(
      io,
      { ctx, api, store, repository, desired, clock, live, pass, gates },
      tree!,
      request.issues,
      request.method,
    );
    const issues = await closingIssueStates(io, ctx, desired.pr);
    io.out(
      JSON.stringify({
        merged: true,
        sha: squash,
        method: request.method,
        pr: desired.pr,
        issues,
        head: desired.head,
        base: desired.base,
        ...(updatedFrom ? { updatedFrom } : {}),
        lane,
        proofRun: proofRun ?? null,
        gates,
        mainProof: "pending; the squash's own main-push run is the post-merge proof",
      }),
    );
    return 0;
  } catch (error) {
    io.err(
      `Merge refused after ${gates.length ? gates.join(", ") : "no gate"}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

type Landing = {
  ctx: GateContext;
  api: API;
  store: Pick<RedMainStore, "root" | "git" | "read">;
  repository: string;
  desired: Candidate;
  clock(): Promise<number>;
  live(): Promise<Candidate>;
  pass(gate: string): void;
  gates: string[];
};
type ExpeditedLanding = Landing & {
  staleBase: boolean;
  recordedBase: string;
  setHead(head: string): void;
  cleanTree(candidate: Candidate, message: string): string;
};

/**
 * The expedited red-main fix (#2940, ruling 7 of #2938), ported from `integrate.ts confirm
 * --fixes-main-run`: a declared fix of the open record's test-level failures merges once fix
 * probes show those files red on the exact base and green on the exact head, and the head's
 * fast invariants pass. It skips the receipt, review and proof-system gates exactly as the
 * client path does. The next main run, which includes the red set, is the complete backstop.
 */
async function landExpedited(
  io: LandIO,
  request: ReturnType<typeof landRequest> & { fixesRun: number },
  landing: ExpeditedLanding,
): Promise<number> {
  const {
    ctx,
    api,
    store,
    repository,
    clock,
    live,
    pass,
    gates,
    staleBase,
    recordedBase,
    setHead,
    cleanTree,
  } = landing;
  let desired = landing.desired;
  const refuse = (refusal: string | null) => {
    if (refusal) throw new Error(refusal);
  };
  const tests = expeditedTests(store.read().redMain, request.fixesRun);
  pass(`expedited fix of the open red-main record's failing test files (${tests.join(", ")})`);
  const simulated = declareFix(store.read().redMain, desired.pr, await clock());
  refuse(
    redMainRefusal(
      { ...ctx, store: { ...store, read: () => ({ ...store.read(), redMain: simulated }) } },
      desired,
    ),
  );
  if (!request.dryRun && !request.dispatcher)
    throw new Error("An expedited fix records its dispatcher's numeric GitHub ID (DISPATCHER_ID)");
  await checkMilestones(ctx, desired.pr, request.issues);
  const preTree = staleBase
    ? cleanTree(desired, "The fix head does not merge cleanly onto the exact base")
    : undefined;
  if (request.dryRun) {
    pass("declared fix of the open red-main record");
    pass("release milestones");
    if (staleBase) pass("would auto-update onto main's tip (clean merge)");
    pass(
      "would dispatch fix probes at the exact base and head, request the head's fast invariants and wait for them",
    );
    io.out(
      JSON.stringify({
        dryRun: true,
        wouldMerge: true,
        ...(staleBase ? { wouldUpdateBranch: true, staleBase: recordedBase, tree: preTree } : {}),
        expedited: { fixesMainRun: request.fixesRun, tests },
        pr: desired.pr,
        head: desired.head,
        base: desired.base,
        gates,
      }),
    );
    return 0;
  }
  let updatedFrom: string | undefined;
  if (staleBase) {
    updatedFrom = desired.head;
    desired = await refreshStaleBase(io, ctx, desired, preTree!);
    setHead(desired.head);
    pass("refreshed PR branch cleanly onto main's tip");
  }
  await updateRedMain(
    io.writeStore(repository),
    clock,
    (ms) => io.sleep(ms),
    (record, now) => declareFix(record, desired.pr, now),
  );
  refuse(redMainRefusal(ctx, desired));
  pass("declared fix of the open red-main record");
  pass("release milestones");
  const after = {
    probe: Math.max(0, ...(await probeRuns(ctx)).map((run) => run.id)),
    run: (await latestIntegrationRun(api, "ci.yml", desired))?.id ?? 0,
  };
  for (const sha of [desired.base, desired.head])
    await io.ghWrite(
      "api",
      "--method",
      "POST",
      `repos/${repository}/actions/workflows/red-main-probe.yml/dispatches`,
      "-f",
      "ref=main",
      "-f",
      "inputs[purpose]=fix",
      "-f",
      `inputs[source_run]=${request.fixesRun}`,
      "-f",
      `inputs[sha]=${sha}`,
      "-f",
      `inputs[tests]=${JSON.stringify(tests)}`,
    );
  // A fresh ready request runs the exact-head affected fast invariants; the rest of that run is not waited for.
  if (!(await api.json(`pulls/${desired.pr}`)).draft)
    await io.ghWrite("pr", "ready", String(desired.pr), "--repo", repository, "--undo");
  await io.ghWrite("pr", "ready", String(desired.pr), "--repo", repository);
  let evidence: Awaited<ReturnType<typeof expeditedEvidence>> | undefined;
  for (const started = io.now(); ; await io.sleep(POLL_MS)) {
    if (io.now() - started >= CONFIRM_WAIT_MS)
      throw new Error(
        `Expedited fix evidence did not complete within ${CONFIRM_WAIT_MS / 60_000} minutes`,
      );
    if (!sameCandidate(await live(), desired))
      throw new Error("Candidate changed while its expedited evidence ran");
    evidence = await expeditedEvidence(ctx, desired, request.fixesRun, after);
    const pending =
      [evidence.baseProbe, evidence.headProbe].some((probe) => probe?.status !== "completed") ||
      !evidence.feedback ||
      evidence.feedback.changeset === null ||
      (evidence.feedback.changeset === "success" && evidence.feedback.verify === null);
    if (!pending) break;
  }
  if (evidence.problems.length)
    throw new Error(`Expedited fix proof refused: ${evidence.problems.join("; ")}`);
  pass(
    "fix probes red on the exact base and green on the exact head, and the head's fast invariants",
  );
  // The squash must equal the exact base merged with the exact probed head.
  const tree = cleanTree(desired, "The fix head does not merge cleanly onto the exact base");
  const squash = await mergeExactHead(io, { ...landing, desired }, tree, request.issues, "squash");
  await updateRedMain(
    io.writeStore(repository),
    clock,
    (ms) => io.sleep(ms),
    (record, now) =>
      recordExpedited(
        record,
        {
          pr: desired.pr,
          head: desired.head,
          base: desired.base,
          squash,
          baseProbe: evidence!.baseProbe!.run,
          headProbe: evidence!.headProbe!.run,
          feedbackRun: evidence!.feedback!.run,
          actor: request.dispatcher!,
          at: now,
        },
        now,
      ),
  );
  const issues = await closingIssueStates(io, ctx, desired.pr);
  io.out(
    JSON.stringify({
      merged: true,
      sha: squash,
      pr: desired.pr,
      issues,
      head: desired.head,
      base: desired.base,
      ...(updatedFrom ? { updatedFrom } : {}),
      lane: "expedited",
      expedited: {
        fixesMainRun: request.fixesRun,
        baseProbe: evidence.baseProbe!.run,
        headProbe: evidence.headProbe!.run,
        feedbackRun: evidence.feedback!.run,
        backstop:
          "the next main run includes the open red set; only its green result clears the record",
      },
      gates,
    }),
  );
  return 0;
}

/**
 * Clean-merges `main`'s live tip into a queued PR whose base fell behind while it waited (#5620).
 * Uses GitHub's atomic `update-branch` endpoint pinned to `expected_head_sha` with the merge app
 * token, then verifies the new commit is strictly the two-parent clean automatic merge of
 * `[previousHead, base]` with the exact tree computed locally by `git merge-tree`.
 */
async function refreshStaleBase(
  io: LandIO,
  ctx: GateContext,
  desired: Candidate,
  expectedTree: string,
): Promise<Candidate> {
  const { api, store, repository } = ctx;
  const previousHead = desired.head,
    base = desired.base;
  if (io.isAncestor(base, previousHead, store.root)) {
    for (const started = io.now(); ;) {
      const current = await ordinaryMainCandidate(ctx, desired.pr);
      if (current.candidate.head !== previousHead)
        throw new Error(
          `PR #${desired.pr} moved while waiting for base metadata: head is ${current.candidate.head}, not ${previousHead}`,
        );
      if (current.candidate.base !== base)
        throw new Error(
          `main moved while refreshing PR #${desired.pr}: tip is ${current.candidate.base}, not ${base}`,
        );
      if (!current.staleBase) return current.candidate;
      if (io.now() - started >= UPDATE_WAIT_MS)
        throw new Error(
          `PR #${desired.pr} already contains main ${base.slice(0, 12)}, but GitHub's recorded PR base did not catch up within ${UPDATE_WAIT_MS / 60_000} minutes`,
        );
      await io.sleep(UPDATE_POLL_MS);
    }
  }
  await io.ghWrite(
    "api",
    "--method",
    "PUT",
    `repos/${repository}/pulls/${desired.pr}/update-branch`,
    "-f",
    `expected_head_sha=${previousHead}`,
  );
  for (const started = io.now(); ;) {
    const current = await ordinaryMainCandidate(ctx, desired.pr);
    if (current.candidate.base !== base)
      throw new Error(
        `main moved while refreshing PR #${desired.pr}: tip is ${current.candidate.base}, not ${base}`,
      );
    if (current.candidate.head !== previousHead) {
      const newHead = current.candidate.head;
      const commit = await api.json(`git/commits/${newHead}`);
      const parents: string[] = Array.isArray(commit?.parents)
        ? commit.parents.map((p: { sha?: string }) => p.sha ?? "")
        : [];
      if (
        parents.length !== 2 ||
        parents[0] !== previousHead ||
        parents[1] !== base ||
        commit?.tree?.sha !== expectedTree
      ) {
        throw new Error(
          `PR #${desired.pr} refresh produced unexpected commit ${newHead} (parents ${parents.join(",") || "none"}, tree ${String(commit?.tree?.sha)}); expected clean merge of ${previousHead} and ${base} with tree ${expectedTree}`,
        );
      }
      if (!current.staleBase) {
        if (!io.hasCommit(newHead, store.root)) store.git(["fetch", "origin", newHead]);
        return current.candidate;
      }
    }
    if (io.now() - started >= UPDATE_WAIT_MS)
      throw new Error(
        `PR #${desired.pr} branch update onto ${base.slice(0, 12)} did not complete within ${UPDATE_WAIT_MS / 60_000} minutes`,
      );
    await io.sleep(UPDATE_POLL_MS);
  }
}

/** Waits for the exact head's newest contract run to pass; newly refreshed heads allow a bounded appearance window (#5620). */
async function waitForContract(
  io: LandIO,
  api: API,
  desired: Candidate,
  live: () => Promise<Candidate>,
  newlyRefreshed: boolean,
) {
  for (const started = io.now(); ;) {
    if (!sameCandidate(await live(), desired))
      throw new Error("Candidate changed while waiting for contract run");
    const run = await latestIntegrationRun(api, "contract.yml", desired);
    const readiness = contractReadiness(run, desired.head);
    if (readiness.state === "passed") return;
    const elapsed = io.now() - started;
    if (!run && newlyRefreshed && elapsed < RUN_APPEAR_WAIT_MS) {
      await io.sleep(UPDATE_POLL_MS);
      continue;
    }
    if (readiness.state === "refused" || elapsed >= CONTRACT_WAIT_MS)
      throw new Error(readiness.message);
    await io.sleep(POLL_MS);
  }
}

/** Waits for a newly refreshed fast-lane head's `synchronize` CI run to appear and finish (#5620). */
async function waitForFastLaneCI(
  io: LandIO,
  api: API,
  desired: Candidate,
  live: () => Promise<Candidate>,
) {
  for (const started = io.now(); ;) {
    if (!sameCandidate(await live(), desired))
      throw new Error("Candidate changed while waiting for fast-lane CI run");
    const run = await latestIntegrationRun(api, "ci.yml", desired);
    const elapsed = io.now() - started;
    if (!run) {
      if (elapsed >= RUN_APPEAR_WAIT_MS)
        throw new Error(
          `No CI run appeared for refreshed head ${desired.head} within ${RUN_APPEAR_WAIT_MS / 60_000} minutes`,
        );
      await io.sleep(UPDATE_POLL_MS);
      continue;
    }
    if (run.status === "completed") return;
    if (elapsed >= FAST_CI_WAIT_MS)
      throw new Error(
        `Fast-lane CI run ${run.id} for refreshed head ${desired.head} did not complete within ${FAST_CI_WAIT_MS / 60_000} minutes`,
      );
    await io.sleep(POLL_MS);
  }
}

/**
 * The PR's closing issues after its merge, once GitHub has had a bounded wait to close them.
 * An issue still open is reported, never claimed as delivered.
 */
async function closingIssueStates(
  io: LandIO,
  ctx: GateContext,
  pr: number,
): Promise<{ closed: string[]; open: string[] }> {
  const closing =
    JSON.parse(
      await ctx.gh(
        "pr",
        "view",
        String(pr),
        "--repo",
        ctx.repository,
        "--json",
        "closingIssuesReferences",
      ),
    ).closingIssuesReferences ?? [];
  const refs: string[] = closing.map((issue: { url: string }) => {
    const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(issue.url);
    if (!match) throw new Error("Unknown closing-issue identity");
    return `${match[1]}#${match[2]}`;
  });
  for (let attempt = 0; ; attempt++) {
    const open: string[] = [];
    for (const ref of refs) {
      const [repo, number] = ref.split("#");
      if (JSON.parse(await ctx.gh("api", `repos/${repo}/issues/${number}`)).state !== "closed")
        open.push(ref);
    }
    if (!open.length || attempt === CLOSE_WAIT.attempts) {
      if (open.length)
        io.err(
          `Merged, but GitHub has not closed ${open.join(", ")}; no delivery is claimed for them. Close them by hand and check the merge app's Issues write`,
        );
      return { closed: refs.filter((ref) => !open.includes(ref)), open };
    }
    await io.sleep(CLOSE_WAIT.ms);
  }
}

/**
 * Rereads what can change, merges the exact head with the app token, and verifies the result's
 * parents, tree, ancestry and milestones; returns its commit. A squash, the rule, has the exact base
 * as its one parent. A merge commit, only for the test-health-push epic landing that keeps each
 * batch one revertable commit, has the exact base first and the exact head second. Both have the proved tree.
 */
async function mergeExactHead(
  io: LandIO,
  landing: Landing,
  tree: string,
  issues: string[],
  method: "squash" | "merge",
): Promise<string> {
  const { ctx, api, store, repository, desired, live } = landing;
  const refuse = (refusal: string | null) => {
    if (refusal) throw new Error(refusal);
  };
  if (!sameCandidate(await live(), desired)) throw new Error("Candidate changed before merge");
  refuse(redMainRefusal(ctx, desired));
  if ((await api.json(`pulls/${desired.pr}`)).draft)
    await io.ghWrite("pr", "ready", String(desired.pr), "--repo", repository);
  await io.ghWrite(
    "pr",
    "merge",
    String(desired.pr),
    "--repo",
    repository,
    `--${method}`,
    "--match-head-commit",
    desired.head,
  );
  const merged = await api.json(`pulls/${desired.pr}`);
  if (!merged.merged || !merged.merge_commit_sha)
    throw new Error("Merge not complete; no delivery claim");
  const commit = await api.json(`git/commits/${merged.merge_commit_sha}`);
  const parents = method === "squash" ? [desired.base] : [desired.base, desired.head];
  if (
    JSON.stringify(commit.parents?.map((parent: { sha: string }) => parent.sha)) !==
      JSON.stringify(parents) ||
    commit.tree?.sha !== tree
  ) {
    throw new Error(
      `Actual ${method === "squash" ? "squash" : "merge commit"} parent/tree differ; reconcile actual main before claiming completion`,
    );
  }
  store.git(["fetch", "origin", "main"]);
  store.git(["merge-base", "--is-ancestor", merged.merge_commit_sha, "origin/main"]);
  await checkMilestones(ctx, desired.pr, issues);
  return merged.merge_commit_sha;
}

/**
 * Requests ready confirmation for a full-lane candidate and waits for that run, inside the merge
 * group, so no other workflow merge can move main meanwhile. A failed run refuses without retry.
 */
async function requestConfirmation(
  io: LandIO,
  api: API,
  desired: Candidate,
  live: () => Promise<Candidate>,
  newlyRefreshed = false,
) {
  await waitForContract(io, api, desired, live, newlyRefreshed);
  const previous = await latestIntegrationRun(api, "ci.yml", desired);
  const repository = desired.repository.replace("https://github.com/", "");
  if (!(await api.json(`pulls/${desired.pr}`)).draft)
    await io.ghWrite("pr", "ready", String(desired.pr), "--repo", repository, "--undo");
  await io.ghWrite("pr", "ready", String(desired.pr), "--repo", repository);
  for (const started = io.now(); io.now() - started < CONFIRM_WAIT_MS; await io.sleep(POLL_MS)) {
    if (!sameCandidate(await live(), desired))
      throw new Error("Candidate changed while its confirmation ran");
    const run = await latestIntegrationRun(api, "ci.yml", desired);
    if (!(run?.id > (previous?.id ?? 0) && run.status === "completed")) continue;
    const jobs = await api.json(
      `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
    );
    const metadata = jobs.jobs?.find((job: { name: string }) => job.name === "changeset");
    if (/"cadence":\s*"(?:draft|feedback)"/.test(metadata ? await api.log(metadata.id) : ""))
      continue;
    if (run.conclusion !== "success")
      throw new Error(`Candidate proof ${run.conclusion} in run ${run.id}; no retry`);
    return;
  }
  throw new Error(
    `Candidate confirmation did not complete within ${CONFIRM_WAIT_MS / 60_000} minutes`,
  );
}

function processLandIo(): LandIO {
  const read = (...args: string[]) =>
    runGh(args, { trim: true, error: (_args, _code, stderr) => stderr.trim() });
  return {
    env: process.env,
    gh: read,
    ghWrite: (...args) =>
      runGh(args, {
        trim: true,
        env: { GH_TOKEN: process.env.BRAIN_MERGE_TOKEN ?? "" },
        error: (_args, _code, stderr) => stderr.trim(),
      }),
    store: () => new RedMainStore(process.cwd()),
    // The checkout keeps no credentials; only a red-main record write pushes, with the app token.
    writeStore: (repository) =>
      new RedMainStore(
        process.cwd(),
        `https://x-access-token:${process.env.BRAIN_MERGE_TOKEN ?? ""}@github.com/${repository}.git`,
      ),
    now: () => Date.now(),
    sleep: (ms) => Bun.sleep(ms),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    hasCommit: (sha, cwd) => gitResult(cwd, ["cat-file", "-e", `${sha}^{commit}`]).code === 0,
    mergeTree(base, head, cwd) {
      const merged = gitResult(cwd, ["merge-tree", "--write-tree", base, head]);
      return { exitCode: merged.code, stdout: merged.stdout };
    },
    isAncestor: gitAncestor,
    reviewGate: recordedReview,
    classify: classifyProofSystem,
    checkQualification: qualify,
    readLane: laneAt,
    verifyIntegrationProof: provedIntegration,
  };
}

if (import.meta.main) process.exitCode = await runLand(processLandIo());
