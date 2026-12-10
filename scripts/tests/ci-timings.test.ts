import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attributePR,
  collectAttempt,
  deduplicate,
  discoverRuns,
  markdown,
  normalizeJob,
  resourceFromLog,
  seconds,
  stats,
  summarize,
  type TimingAPI,
  type TimingSnapshot,
} from "../ci-timings";
import { timingWorkflowProblems } from "../checks/check-ci-workflows";

const sha = "a".repeat(40),
  tree = "b".repeat(40);
const start = "2026-07-12T10:00:00Z",
  finish = "2026-07-12T10:01:00Z";
const rawRun = {
  id: 12,
  run_attempt: 1,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  head_sha: sha,
  head_branch: "feat/ithaca",
  created_at: start,
  run_started_at: start,
  status: "completed",
  conclusion: "success",
  pull_requests: [{ number: 42 }],
};
function job(id = 1, name = "unit (1)") {
  return {
    id,
    run_id: 12,
    run_attempt: 1,
    name,
    status: "completed",
    conclusion: "success",
    started_at: start,
    completed_at: finish,
    labels: ["ubuntu-24.04"],
    steps: [
      {
        name: "Complete unit proof",
        number: 1,
        status: "completed",
        conclusion: "success",
        started_at: start,
        completed_at: finish,
      },
    ],
  };
}
function snapshot(id = 12): TimingSnapshot {
  return {
    version: 1,
    repository: "odysseus/chronicle",
    collectedAt: finish,
    run: {
      id,
      attempt: 1,
      workflow: "CI",
      path: rawRun.path,
      event: "pull_request",
      head: sha,
      createdAt: start,
      startedAt: start,
      status: "completed",
      conclusion: "success",
      prs: [42],
      attribution: "run payload",
    },
    jobs: [normalizeJob(job())],
    problems: [],
  };
}
const resource = {
  category: "unit",
  checkout: { sha, tree, parents: [sha] },
  elapsedSeconds: 20,
  phases: [{ name: "suite", elapsedSeconds: 20, success: true }],
  machine: { logicalCpus: 4, totalBytes: 1000, activeCpuSeconds: 42, sampledPeakUsedBytes: 500 },
};

test("queued cancellation timestamps do not become consumed runner minutes", () => {
  const queued = normalizeJob({ ...job(), conclusion: "cancelled", steps: [] });
  expect(queued.execution).toBe("unobserved");
  expect(queued.seconds).toBeNull();
  const s = snapshot();
  s.run.conclusion = "cancelled";
  s.jobs = [queued];
  expect(summarize([s]).cancelledAttemptRunnerSeconds).toBe(0);
  expect(summarize([s]).coverage.unobservedJobs).toBe(1);
  const running = normalizeJob({ ...job(), conclusion: "cancelled" });
  expect(running.execution).toBe("observed");
  expect(running.seconds).toBe(60);
  s.jobs = [running, { ...queued, id: 2, completedAt: "2026-07-12T11:00:00Z" }];
  expect(summarize([s]).attemptElapsedSeconds.median).toBe(60);
});

test("unknown and excluded durations remain distinct from measured zero", () => {
  expect(seconds(start, start)).toBe(0);
  expect(seconds(undefined, finish)).toBeNull();
  expect(seconds(finish, start)).toBeNull();
  expect(normalizeJob({ ...job(), conclusion: "skipped" }).execution).toBe("excluded");
  expect(normalizeJob({ ...job(), completed_at: undefined }).seconds).toBeNull();
  expect(stats([])).toEqual({ n: 0, mean: null, median: null, p90: null });
  expect(stats([0, 10, 20, 30])).toEqual({ n: 4, mean: 15, median: 15, p90: 30 });
});

test("filtered run discovery paginates and splits GitHub's search cap", async () => {
  const calls: string[] = [];
  const api: TimingAPI = {
    json: async (path) => {
      calls.push(path);
      const range = decodeURIComponent(path.split("created=")[1]!.split("&")[0]!);
      if (range === `${start}..${finish}`) return { total_count: 1000, workflow_runs: [] };
      return {
        total_count: 1,
        workflow_runs: [{ ...rawRun, created_at: "2026-07-12T10:00:30.000Z" }],
      };
    },
    log: async () => {
      throw new Error("not used");
    },
  };
  expect((await discoverRuns(api, "ci.yml", start, finish)).map((r) => r.id)).toEqual([12]);
  expect(calls.length).toBe(3);
  let pages = 0;
  api.json = async () => ({
    total_count: 2,
    workflow_runs: [{ ...rawRun, id: ++pages, created_at: start }],
  });
  expect((await discoverRuns(api, "ci.yml", start, finish)).length).toBe(2);
  expect(pages).toBe(2);
});

test("attempt-specific job pagination, resource identity and missing evidence", async () => {
  const api: TimingAPI = {
    json: async (path) => {
      if (!path.includes("/jobs?")) return rawRun;
      return { total_count: 2, jobs: [job(path.endsWith("page=1") ? 1 : 2)] };
    },
    log: async () => `2026-07-12T10:01:00Z BRAIN_RESOURCE_RECEIPT ${JSON.stringify(resource)}\n`,
  };
  const s = await collectAttempt(api, "odysseus/chronicle", rawRun, 1, true, finish);
  expect(s.jobs.length).toBe(2);
  expect(s.jobs[0]!.resource?.checkout.tree).toBe(tree);
  expect(s.run.prs).toEqual([42]);
  expect(s.problems).toEqual([]);
  api.log = async () => "no receipt after cancellation";
  expect(
    (await collectAttempt(api, "odysseus/chronicle", rawRun, 1, true)).jobs[0]!.resourceProblem,
  ).toContain("missing");
  await expect(collectAttempt(api, "odysseus/chronicle", rawRun, 2, false)).rejects.toThrow(
    "identity mismatch",
  );
  api.json = async (path) =>
    path.includes("/jobs?") ? { total_count: 1, jobs: [{ ...job(), run_id: 99 }] } : rawRun;
  expect((await collectAttempt(api, "odysseus/chronicle", rawRun, 1, false)).problems[0]).toContain(
    "identity mismatch",
  );
});

test("resource parsing rejects ambiguous, invalid and wrong-category receipts", () => {
  const line = `BRAIN_RESOURCE_RECEIPT ${JSON.stringify(resource)}`;
  expect(resourceFromLog(line, "unit").elapsedSeconds).toBe(20);
  expect(() => resourceFromLog(line + "\n" + line, "unit")).toThrow("ambiguous");
  expect(() => resourceFromLog(line, "browser")).toThrow("Invalid");
  expect(() =>
    resourceFromLog(line.replace('"elapsedSeconds":20', '"elapsedSeconds":-1'), "unit"),
  ).toThrow("Invalid");
});

test("overlapping archives deduplicate attempts and retain richer command data", () => {
  const rich = snapshot();
  rich.jobs[0]!.resource = resource;
  const later = snapshot();
  later.collectedAt = "2026-07-12T11:00:00Z";
  expect(deduplicate([rich, later])[0]!.jobs[0]!.resource).toEqual(resource);
  expect(summarize([rich, later]).observedRunnerSeconds).toBe(60);
  const rerun = snapshot();
  rerun.run.attempt = 2;
  rerun.jobs[0]!.id = 2;
  expect(summarize([rich, rerun]).coverage.runAttempts).toBe(2);
  expect(summarize([rich, rerun]).observedRunnerSeconds).toBe(120);
  const bad = snapshot();
  bad.run.head = tree;
  expect(() => deduplicate([rich, bad])).toThrow("Conflicting archive");
});

test("parallel elapsed time, total runner time and full-run estimates stay separate", () => {
  const pre = snapshot();
  pre.jobs.push(normalizeJob(job(2, "browser (1)")));
  const post = snapshot(13);
  post.run.event = "push";
  post.jobs = [normalizeJob(job(3))];
  const exhaustive = snapshot(14);
  exhaustive.run.event = "schedule";
  exhaustive.run.prs = [];
  exhaustive.jobs = [
    "verify",
    "pack",
    "unit",
    "browser",
    "layout",
    "captures",
    "runtime",
    "runtime_host",
    "endurance",
  ].map((c, i) => normalizeJob(job(10 + i, c)));
  const report = summarize([pre, post, exhaustive]);
  expect(report.observedRunnerSeconds).toBe(720);
  expect(report.attemptElapsedSeconds.median).toBe(60);
  expect(report.baseline.pairedObservedCIRunnerSeconds).toBe(180);
  expect(report.baseline.runnerSeconds.median).toBe(540);
  expect(report.baseline.onceBeforeAndAfterEstimate).toBe(1080);
  expect(report.categories["pull_request/unit"]?.mean).toBe(60);
  expect(summarize([pre]).baseline.onceBeforeAndAfterEstimate).toBeNull();
  expect(markdown(report)).toContain("not measured savings");
  exhaustive.jobs[0]!.execution = "excluded";
  expect(summarize([pre, exhaustive]).baseline.samples).toEqual([]);
});

test("collection workflow reads trusted code with a read-only token and no candidate execution", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/ci-timings.yml", import.meta.url),
    "utf8",
  );
  expect(workflow).toContain("ref: ${{ github.event.repository.default_branch }}");
  expect(workflow).toContain("persist-credentials: false");
  expect(workflow).not.toContain("write");
  expect(workflow).not.toContain("secrets.");
  expect(workflow).not.toContain("bun install");
  expect(workflow).not.toContain("workflow_run.head_sha");
  expect(workflow).toContain("retention-days: 90");
  expect(timingWorkflowProblems(workflow)).toEqual([]);
  expect(timingWorkflowProblems(workflow.replace("actions: read", "actions: write"))).toContain(
    "ci-timings.yml: measurement token must remain read-only",
  );
  expect(
    timingWorkflowProblems(
      workflow.replace(
        "github.event.repository.default_branch",
        "github.event.pull_request.head.sha",
      ),
    ),
  ).toContain(
    "ci-timings.yml: collector must check out trusted default-branch code without credentials",
  );
  expect(
    timingWorkflowProblems(workflow.replace("  schedule:", "  workflow_run:\n  schedule:")),
  ).toContain("ci-timings.yml: measurement must use scheduled/manual trusted execution only");
  for (const unsafe of [
    workflow.replace("--request-budget 200", "--request-budget 1000"),
    workflow.replace("--reserve 500", "--reserve 0"),
    workflow.replace('--seed "$TIMING_DEFAULT_BRANCH" ', ""),
    workflow.replace("--red-main", "--resources --red-main"),
    // Red-main evidence (#2953) is part of every scheduled collection.
    workflow.replace(" --red-main", ""),
  ]) {
    expect(timingWorkflowProblems(unsafe)).toContain(
      "ci-timings.yml: timing collection requires seeded acquisition, a hard budget/reserve and no scheduled resource logs",
    );
  }
  expect(timingWorkflowProblems(workflow.replace('"43 * * * *"', '"43 6 * * *"'))).toContain(
    "ci-timings.yml: timing collection must remain hourly and incremental",
  );
});

test("native report CLI persists statistics and missing-acquisition evidence offline", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-timings-"));
  try {
    writeFileSync(join(dir, "run-12-attempt-1.json"), JSON.stringify(snapshot()));
    writeFileSync(
      join(dir, "collection.json"),
      JSON.stringify({
        repository: "odysseus/chronicle",
        since: "2026-07-12T00:00:00Z",
        until: "2026-07-13T00:00:00Z",
        expected: [{ run: 12, attempts: 2 }],
        errors: [{ run: 12, attempt: 2, error: "unavailable" }],
        status: "completed",
      }),
    );
    writeFileSync(
      join(dir, "pull-42.json"),
      JSON.stringify({
        version: 1,
        repository: "odysseus/chronicle",
        number: 42,
        collectedAt: finish,
        createdAt: start,
        mergedAt: finish,
        closedAt: finish,
        head: sha,
        merge: tree,
        baseBranch: "main",
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        timeline: [],
        problems: [],
      }),
    );
    const child = Bun.spawnSync(
      [process.execPath, "scripts/ci-timings.ts", "report", "--out", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(child.exitCode).toBe(0);
    const report = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(report.observedRunnerSeconds).toBe(60);
    expect(report.throughput.coverage.mergedInWindow).toBe(1);
    expect(report.throughput.velocity.firstPassGreen.percent).toBeNull();
    expect(report.collectionCoverage.missingAttempts).toEqual(["odysseus/chronicle/12/2"]);
    expect(report.collectionCoverage.scopes[0].errors[0].error).toBe("unavailable");
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(
      "Missing discovered attempts: 1",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("job reuse across attempts is refused instead of charged twice", () => {
  const first = snapshot(),
    second = snapshot();
  second.run.attempt = 2;
  expect(() => summarize([first, second])).toThrow("more than one attempt");
});

test("historical attribution requires an exact commit or unique repository/branch", () => {
  const s = snapshot();
  s.run.prs = [];
  s.run.headRepository = "odysseus/chronicle";
  s.run.branch = "feat/ithaca";
  const pulls = [
    {
      number: 42,
      head: tree,
      branch: "feat/ithaca",
      repository: "odysseus/chronicle",
      merge: "c".repeat(40),
    },
  ];
  attributePR(s, pulls);
  expect(s.run.prs).toEqual([42]);
  expect(s.run.attribution).toContain("historical head not independently verified");
  s.run.prs = [];
  attributePR(s, [...pulls, { ...pulls[0]!, number: 43 }]);
  expect(s.run.prs).toEqual([]);
  s.run.event = "push";
  attributePR(s, pulls);
  expect(s.run.prs).toEqual([]);
  s.run.head = "c".repeat(40);
  attributePR(s, pulls);
  expect(s.run.prs).toEqual([42]);
  expect(s.run.attribution).toBe("exact merged squash SHA");
});

test("retained browser timing metadata stays distinct from a fresh execution or exclusion", async () => {
  const selection = {
    selections: Object.fromEntries(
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
      ].map((c) => [c, c === "browser" ? "true" : "false"]),
    ),
    retained: ["browser"],
  };
  const api: TimingAPI = {
    json: async () => ({
      total_count: 2,
      jobs: [{ ...job(1, "browser (1)"), conclusion: "skipped", steps: [] }, job(2, "proof")],
    }),
    log: async () => `BRAIN_SELECTED_PROOF_RECEIPT ${JSON.stringify(selection)}`,
  };
  const s = await collectAttempt(api, "odysseus/chronicle", rawRun, 1, true, finish);
  expect(s.jobs[0]!.execution).toBe("retained");
  expect(s.jobs[0]!.seconds).toBeNull();
  expect(summarize([s]).coverage.retainedJobs).toBe(1);
  expect(summarize([s]).observedRunnerSeconds).toBe(60);
});

test("a cancelled attempt with an explicitly empty job inventory remains unobserved", async () => {
  const api: TimingAPI = { json: async () => ({ total_count: 0, jobs: [] }), log: async () => "" };
  const s = await collectAttempt(
    api,
    "odysseus/chronicle",
    { ...rawRun, conclusion: "cancelled" },
    1,
    false,
    finish,
  );
  expect(s.problems).toEqual([]);
  expect(summarize([s]).coverage.unobservedCancelledAttempts).toBe(1);
  expect(summarize([s]).attemptElapsedSeconds.n).toBe(0);
});

test("native report joins overlapping downloaded reservation and acquisition archives", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-downloaded-archives-"));
  const repository = "odysseus/chronicle",
    acquired = Date.parse(start);
  const lease = {
    id: "1".repeat(32),
    pr: 42,
    head: sha,
    base: tree,
    acquired,
    expires: acquired + 300000,
    cap: acquired + 3600000,
    endedAt: null,
    ending: "expiry-inferred",
    sources: [sha],
  };
  try {
    for (const [i, collectedAt] of [finish, "2026-07-12T11:00:00Z"].entries()) {
      const archive = join(dir, String(i));
      mkdirSync(archive);
      writeFileSync(join(archive, "run-12-attempt-1.json"), JSON.stringify(snapshot()));
      writeFileSync(
        join(archive, "collection.json"),
        JSON.stringify({
          id: String(i),
          repository,
          since: "2026-07-12T00:00:00Z",
          until: "2026-07-13T00:00:00Z",
          expected: [{ run: 12, attempts: 1 }],
          errors: [],
        }),
      );
      writeFileSync(
        join(archive, "enrichment.json"),
        JSON.stringify({
          version: 1,
          repository,
          collectedAt,
          expectedPRs: i ? [42] : [42, 43],
          errors: i
            ? []
            : [
                { pr: 42, problem: "temporarily unavailable" },
                { pr: 0, problem: "PR index incomplete" },
              ],
        }),
      );
      writeFileSync(
        join(archive, "reservations.json"),
        JSON.stringify({
          version: 1,
          repository,
          collectedAt,
          sourceRef: "refs/heads/brain-integration-reservation",
          sourceHead: i ? tree : sha,
          leases: [
            {
              ...lease,
              ...(i
                ? {
                    expires: acquired + 540000,
                    endedAt: acquired + 360000,
                    ending: "release",
                    sources: [tree],
                  }
                : {}),
            },
          ],
        }),
      );
    }
    writeFileSync(
      join(dir, "1", "pull-42.json"),
      JSON.stringify({
        version: 1,
        repository,
        number: 42,
        collectedAt: finish,
        createdAt: start,
        mergedAt: finish,
        closedAt: finish,
        head: sha,
        merge: tree,
        baseBranch: "main",
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        timeline: [],
        problems: [],
      }),
    );
    const invoke = () =>
      Bun.spawnSync([process.execPath, "scripts/ci-timings.ts", "report", "--out", dir], {
        stdout: "pipe",
        stderr: "pipe",
      });
    expect(invoke().exitCode).toBe(0);
    const report = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(report.throughput.reservation?.activeWallSeconds).toBe(360);
    expect(report.observedRunnerSeconds).toBe(60);
    expect(report.lifecycleAcquisition.expectedPRs).toEqual([42, 43]);
    expect(report.lifecycleAcquisition.errors).toEqual([{ pr: 0, problem: "PR index incomplete" }]);
    expect(report.lifecycleAcquisition.missingPRs).toEqual([43]);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain(
      "Missing requested lifecycle PRs: 1",
    );
    expect(report.lifecycleAcquisition.scopes).toHaveLength(2);
    expect(report.lifecycleAcquisition.scopes[0].errors).toHaveLength(2);
    expect(report.reservationAcquisition.leases[0].sources).toEqual([sha, tree]);
    expect(report.reservationAcquisition.scopes.map((s: any) => s.sourceHead)).toEqual([sha, tree]);
    mkdirSync(join(dir, "2"));
    writeFileSync(
      join(dir, "2", "reservations.json"),
      JSON.stringify({
        version: 1,
        repository,
        collectedAt: finish,
        sourceRef: "refs/heads/brain-integration-reservation",
        sourceHead: null,
        leases: [],
        error: "Reservation ref unavailable",
      }),
    );
    expect(invoke().exitCode).toBe(0);
    const partial = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(partial.throughput.reservation).toBeNull();
    expect(partial.reservationAcquisition.complete).toBe(false);
    expect(partial.reservationAcquisition.leases[0].sources).toEqual([sha, tree]);
    writeFileSync(
      join(dir, "1", "reservations.json"),
      JSON.stringify({
        version: 1,
        repository,
        collectedAt: finish,
        sourceHead: tree,
        sourceRef: "refs/heads/brain-integration-reservation",
        leases: [{ ...lease, pr: 43 }],
      }),
    );
    const conflict = invoke();
    expect(conflict.exitCode).toBe(1);
    expect(new TextDecoder().decode(conflict.stderr)).toContain("Conflicting lease history");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner-slot wait preserves creation time and legacy unknowns", async () => {
  const created = "2026-07-12T10:00:00Z",
    started = "2026-07-12T10:03:30Z";
  const api: TimingAPI = {
    json: async () => ({
      total_count: 1,
      jobs: [{ ...job(), created_at: created, started_at: started }],
    }),
    log: async () => "",
  };
  const fresh = await collectAttempt(api, "odysseus/chronicle", rawRun, 1, false);
  expect(fresh.version).toBe(2);
  expect(fresh.jobs[0]!.createdAt).toBe(created);
  fresh.context = { cadence: "draft", global: false, head: sha };
  const legacy = snapshot(13);
  legacy.jobs[0]!.id = 2;
  delete legacy.jobs[0]!.createdAt;
  const report = summarize([fresh, legacy]);
  expect(report.runnerSlotWait.overall).toEqual({
    n: 1,
    mean: 210,
    median: 210,
    p90: 210,
    max: 210,
    unknown: 1,
    overFiveMinutes: { numerator: 0, denominator: 1, percent: 0 },
  });
  expect(report.runnerSlotWait.byWorkflow[rawRun.path]!.unknown).toBe(1);
  expect(report.runnerSlotWait.byCategory.unit!.median).toBe(210);
  expect(report.runnerSlotWait.byEvent.pull_request_draft!.n).toBe(1);
  expect(report.runnerSlotWait.byEvent.pull_request_unknown!.unknown).toBe(1);
  expect(markdown(report)).toContain("Runner-slot wait");
  expect(markdown(report)).toContain("unknown");
});

test("runner-slot wait cohorts keep strict threshold, real zero and unexecuted unknowns", () => {
  const inputs = [0, 300, 301, 900].map((wait, i) => {
    const s = snapshot(20 + i);
    s.version = 2;
    s.jobs[0]!.id = 20 + i;
    s.jobs[0]!.createdAt = start;
    s.jobs[0]!.startedAt = new Date(Date.parse(start) + wait * 1000).toISOString();
    s.run.event = ["pull_request", "push", "workflow_dispatch", "pull_request"][i]!;
    s.run.branch = "main";
    s.context = { cadence: "confirmation", global: false, head: sha };
    return s;
  });
  const queued = snapshot(30);
  queued.jobs = [
    normalizeJob({ ...job(30), created_at: start, steps: [], conclusion: "cancelled" }),
  ];
  const r = summarize([...inputs, queued]).runnerSlotWait;
  expect(r.overall).toEqual({
    n: 4,
    mean: 375.25,
    median: 300.5,
    p90: 900,
    max: 900,
    unknown: 1,
    overFiveMinutes: { numerator: 2, denominator: 4, percent: 50 },
  });
  expect(r.byEvent.pull_request_ready!.n).toBe(2);
  expect(r.byEvent.push_main!.median).toBe(300);
  expect(r.byEvent.workflow_dispatch!.median).toBe(301);
});

test("native report reads v2 slot waits with legacy archives and rejects unknown versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "slot-wait-"));
  try {
    const s = snapshot();
    s.version = 2;
    s.jobs[0]!.createdAt = start;
    s.jobs[0]!.startedAt = "2026-07-12T10:03:30Z";
    writeFileSync(join(dir, "run-12-attempt-1.json"), JSON.stringify(s));
    const legacy = snapshot(13);
    legacy.jobs[0]!.id = 2;
    delete legacy.jobs[0]!.createdAt;
    writeFileSync(join(dir, "run-13-attempt-1.json"), JSON.stringify(legacy));
    const child = Bun.spawnSync(
      [process.execPath, "scripts/ci-timings.ts", "report", "--out", dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(child.exitCode).toBe(0);
    const r = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(r.version).toBe(2);
    expect(r.runnerSlotWait.overall.median).toBe(210);
    expect(r.runnerSlotWait.overall.unknown).toBe(1);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toContain("3.50");
    expect(() => deduplicate([{ ...s, version: 3 } as unknown as TimingSnapshot])).toThrow(
      "Invalid timing snapshot",
    );
    const older = structuredClone(s);
    older.collectedAt = start;
    const newer = structuredClone(s);
    newer.version = 1;
    delete newer.jobs[0]!.createdAt;
    expect(deduplicate([older, newer])[0]!.jobs[0]!.createdAt).toBe(start);
    expect(deduplicate([older, newer])[0]!.version).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
