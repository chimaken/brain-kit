/** CI timing collection, explicit local-event publication and the durable archive. Logs are data; no candidate code is executed. */
import { publishEvents } from "./ci-event-publish";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { percentage, seconds, stats } from "./ci-timing-stats";
export { seconds, stats } from "./ci-timing-stats";
import {
  collectPullObservation,
  summarizeThroughput,
  throughputMarkdown,
  validateWorkEvent,
  type PullObservation,
  type WorkEvent,
  type Scenario,
} from "./ci-throughput";
import { mergeLeaseObservations, type ReservationArchive } from "./ci-coordination";
import { TimingClient, TimingBudgetStop } from "./ci-timing-api";
import { seedTimings } from "./ci-timing-seed";
import { gitEpochSource } from "./ci-epochs";
import {
  collectCoordinatorRuns,
  collectRedMainHistory,
  expeditedPRs,
  RED_MAIN_ARCHIVE,
  redIntervals,
  redMainMarkdown,
  summarizeRedMain,
  type CoordinatorObservation,
  type RedMainArchive,
} from "./ci-red-main";
import { resolveRepository } from "./lib/gh";

export interface TimingAPI {
  json(path: string): Promise<any>;
  log(job: number): Promise<string>;
}
interface RawRun {
  id: number;
  run_attempt: number;
  name: string;
  path: string;
  event: string;
  head_sha: string;
  head_branch: string;
  created_at: string;
  run_started_at?: string;
  head_repository?: { full_name: string };
  status: string;
  conclusion: string | null;
  pull_requests?: { number: number }[];
}
interface RawStep {
  name: string;
  number: number;
  status: string;
  conclusion: string | null;
  started_at?: string;
  completed_at?: string;
}
interface RawJob {
  id: number;
  run_id: number;
  run_attempt?: number;
  name: string;
  status: string;
  conclusion: string | null;
  created_at?: string;
  started_at?: string;
  completed_at?: string;
  labels?: string[];
  steps?: RawStep[];
}
export interface TimingJob {
  id: number;
  name: string;
  category: string;
  conclusion: string | null;
  labels: string[];
  execution: "observed" | "excluded" | "retained" | "unobserved";
  createdAt?: string | null;
  startedAt: string | null;
  completedAt: string | null;
  seconds: number | null;
  steps: { number: number; name: string; conclusion: string | null; seconds: number | null }[];
  resource: Resource | null;
  resourceProblem: string | null;
}
interface Resource {
  category: string;
  shard?: string;
  checkout: { sha: string; tree: string; parents: string[] };
  elapsedSeconds: number;
  phases: { name: string; elapsedSeconds: number; success: boolean }[];
  machine: {
    logicalCpus: number;
    totalBytes: number;
    activeCpuSeconds: number;
    sampledPeakUsedBytes: number;
  };
}
export interface TimingSnapshot {
  version: 1 | 2;
  repository: string;
  collectedAt: string;
  run: {
    id: number;
    attempt: number;
    workflow: string;
    path: string;
    event: string;
    head: string;
    branch?: string;
    headRepository?: string;
    createdAt: string;
    startedAt: string | null;
    status: string;
    conclusion: string | null;
    prs: number[];
    attribution: string;
  };
  jobs: TimingJob[];
  problems: string[];
  selection?: { selections: Record<string, string>; retained: string[] };
  selectionProblem?: string;
  context?: { cadence: string; global: boolean; head: string };
  candidate?: {
    head: string;
    base: string;
    checkout: { sha: string; tree: string; parents: string[] };
  };
  evidenceProblem?: string;
}
const WORKFLOWS = ["ci.yml", "contract.yml"];
const CATEGORIES = [
  "verify",
  "pack",
  "unit",
  "browser",
  "layout",
  "captures",
  "runtime",
  "runtime_host",
  "endurance",
];
const SHA = /^[a-f0-9]{40}$/;
const validSeconds = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= 0;
export function category(name: string): string {
  return name
    .replace(/ \(.*\)$/, "")
    .replace(/^(?:integrated or exhaustive proof|draft gates)$/, "proof");
}

/** A timestamp on a cancelled queued job is not evidence of execution. */
export function normalizeJob(job: RawJob): TimingJob {
  const observed = job.steps?.some(
    (step) =>
      ["completed", "in_progress"].includes(step.status) &&
      step.conclusion !== "skipped" &&
      Number.isFinite(Date.parse(step.started_at ?? "")),
  );
  const execution =
    job.conclusion === "skipped" ? "excluded" : observed ? "observed" : "unobserved";
  return {
    id: job.id,
    name: job.name,
    category: category(job.name),
    conclusion: job.conclusion,
    labels: job.labels ?? [],
    execution,
    createdAt: job.created_at ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    seconds: execution === "observed" ? seconds(job.started_at, job.completed_at) : null,
    steps: (job.steps ?? []).map((step) => ({
      number: step.number,
      name: step.name,
      conclusion: step.conclusion,
      seconds: step.conclusion === "skipped" ? null : seconds(step.started_at, step.completed_at),
    })),
    resource: null,
    resourceProblem: null,
  };
}

/** Preserve original checkout identity, but never interpret a timing receipt as proof. */
export function resourceFromLog(log: string, expectedCategory: string): Resource {
  const rows = log.split("\n").filter((line) => line.includes("BRAIN_RESOURCE_RECEIPT "));
  if (rows.length !== 1) throw new Error("Resource receipt missing or ambiguous");
  const value = JSON.parse(rows[0]!.split("BRAIN_RESOURCE_RECEIPT ")[1]!) as Resource;
  if (
    value.category !== expectedCategory ||
    !SHA.test(value.checkout?.sha) ||
    !SHA.test(value.checkout?.tree) ||
    !Array.isArray(value.checkout?.parents) ||
    value.checkout.parents.some((p) => !SHA.test(p)) ||
    !validSeconds(value.elapsedSeconds) ||
    !Array.isArray(value.phases) ||
    value.phases.some(
      (p) =>
        typeof p.name !== "string" ||
        !validSeconds(p.elapsedSeconds) ||
        typeof p.success !== "boolean",
    ) ||
    ![
      value.machine?.logicalCpus,
      value.machine?.totalBytes,
      value.machine?.activeCpuSeconds,
      value.machine?.sampledPeakUsedBytes,
    ].every(validSeconds)
  )
    throw new Error("Invalid resource receipt");
  // Whitelist fields rather than archiving arbitrary log content.
  return {
    category: value.category,
    shard: value.shard,
    checkout: {
      sha: value.checkout.sha,
      tree: value.checkout.tree,
      parents: value.checkout.parents,
    },
    elapsedSeconds: value.elapsedSeconds,
    phases: value.phases.map((p) => ({
      name: p.name,
      elapsedSeconds: p.elapsedSeconds,
      success: p.success,
    })),
    machine: {
      logicalCpus: value.machine.logicalCpus,
      totalBytes: value.machine.totalBytes,
      activeCpuSeconds: value.machine.activeCpuSeconds,
      sampledPeakUsedBytes: value.machine.sampledPeakUsedBytes,
    },
  };
}

/** GitHub limits filtered run searches to 1,000; split instead of truncating. */
export async function discoverRuns(
  api: TimingAPI,
  workflow: string,
  since: string,
  until: string,
): Promise<RawRun[]> {
  if (
    !WORKFLOWS.includes(workflow) ||
    !Number.isFinite(Date.parse(since)) ||
    !Number.isFinite(Date.parse(until)) ||
    Date.parse(until) <= Date.parse(since)
  )
    throw new Error("Invalid workflow/time interval");
  const query = `actions/workflows/${workflow}/runs?per_page=100&created=${encodeURIComponent(`${since}..${until}`)}`;
  const first = await api.json(query + "&page=1");
  if (
    !Number.isSafeInteger(first.total_count) ||
    first.total_count < 0 ||
    !Array.isArray(first.workflow_runs)
  )
    throw new Error("Invalid run inventory");
  if (first.total_count >= 1000) {
    const mid = Math.floor((Date.parse(since) + Date.parse(until)) / 2000) * 1000;
    if (mid <= Date.parse(since) || mid >= Date.parse(until))
      throw new Error("Run search cap cannot be split further");
    return uniqueRuns([
      ...(await discoverRuns(api, workflow, since, new Date(mid).toISOString())),
      ...(await discoverRuns(api, workflow, new Date(mid).toISOString(), until)),
    ]);
  }
  const rows: RawRun[] = [...first.workflow_runs];
  for (let page = 2; rows.length < first.total_count; page++) {
    const next = await api.json(query + `&page=${page}`);
    if (!Array.isArray(next.workflow_runs) || !next.workflow_runs.length)
      throw new Error("Incomplete run pagination");
    rows.push(...next.workflow_runs);
  }
  if (uniqueRuns(rows).length !== first.total_count)
    throw new Error("Incomplete or changing run inventory; recollect the fixed interval");
  return uniqueRuns(rows).filter(
    (run) =>
      Date.parse(run.created_at) >= Date.parse(since) &&
      Date.parse(run.created_at) <= Date.parse(until),
  );
}
function uniqueRuns(rows: RawRun[]): RawRun[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

export async function collectAttempt(
  api: TimingAPI,
  repository: string,
  raw: RawRun,
  attempt: number,
  resources: boolean,
  now = new Date().toISOString(),
): Promise<TimingSnapshot> {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > raw.run_attempt)
    throw new Error("Run attempt identity mismatch");
  const run: RawRun =
    attempt === raw.run_attempt
      ? raw
      : await api.json(`actions/runs/${raw.id}/attempts/${attempt}`);
  if (
    run.id !== raw.id ||
    run.run_attempt !== attempt ||
    !SHA.test(run.head_sha) ||
    !WORKFLOWS.some((w) => run.path === `.github/workflows/${w}`)
  )
    throw new Error("Run attempt identity mismatch");
  const snapshot: TimingSnapshot = {
    version: 2,
    repository,
    collectedAt: now,
    run: {
      id: run.id,
      attempt,
      workflow: run.name,
      path: run.path,
      event: run.event,
      head: run.head_sha,
      branch: run.head_branch,
      headRepository: run.head_repository?.full_name,
      createdAt: run.created_at,
      startedAt: run.run_started_at ?? null,
      status: run.status,
      conclusion: run.conclusion,
      prs: [...new Set((run.pull_requests ?? raw.pull_requests ?? []).map((pr) => pr.number))],
      attribution: "run payload",
    },
    jobs: [],
    problems: [],
  };
  const jobs: RawJob[] = [];
  try {
    for (let page = 1; ; page++) {
      const result = await api.json(
        `actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      );
      if (
        !Array.isArray(result.jobs) ||
        !Number.isSafeInteger(result.total_count) ||
        result.total_count < 0
      )
        throw new Error("Invalid job inventory");
      jobs.push(...result.jobs);
      if (jobs.length >= result.total_count) break;
      if (!result.jobs.length) throw new Error("Incomplete job pagination");
    }
    if (
      new Set(jobs.map((j) => j.id)).size !== jobs.length ||
      jobs.some(
        (j) => j.run_id !== run.id || (j.run_attempt !== undefined && j.run_attempt !== attempt),
      )
    )
      throw new Error("Job identity mismatch");
  } catch (error) {
    snapshot.problems.push(String(error));
    return snapshot;
  }
  if (!jobs.length && run.status === "completed" && run.conclusion !== "cancelled")
    snapshot.problems.push("Completed attempt has no available jobs");
  for (const rawJob of jobs) {
    const job = normalizeJob(rawJob);
    if (
      resources &&
      job.execution === "observed" &&
      CATEGORIES.includes(job.category) &&
      !["verify", "pack"].includes(job.category)
    ) {
      try {
        job.resource = resourceFromLog(await api.log(job.id), job.category);
      } catch (error) {
        job.resourceProblem = String(error);
      }
    }
    snapshot.jobs.push(job);
  }
  if (resources) {
    const metadata = snapshot.jobs.find(
      (j) => j.category === "changeset" && j.execution === "observed",
    );
    if (metadata) {
      try {
        attachTimingEvidence(snapshot, await api.log(metadata.id));
      } catch (e) {
        snapshot.evidenceProblem = String(e);
      }
    }
    const aggregate = snapshot.jobs.find(
      (j) => j.category === "proof" && j.execution === "observed",
    );
    if (aggregate) {
      try {
        const log = await api.log(aggregate.id);
        attachTimingEvidence(snapshot, log);
        const rows = log
          .split("\n")
          .filter((line) => line.includes("BRAIN_SELECTED_PROOF_RECEIPT "));
        if (rows.length !== 1)
          throw new Error("Selected-proof timing metadata missing or ambiguous");
        const receipt = JSON.parse(rows[0]!.split("BRAIN_SELECTED_PROOF_RECEIPT ")[1]!);
        // Always empty since proof retention was retired (#4107); archived runs before it could retain.
        if (
          !Array.isArray(receipt.retained) ||
          receipt.retained.some((c: unknown) => c !== "browser" && c !== "layout") ||
          !CATEGORIES.every((c) => ["true", "false"].includes(receipt.selections?.[c]))
        )
          throw new Error("Invalid selected-proof timing metadata");
        snapshot.selection = {
          selections: Object.fromEntries(CATEGORIES.map((c) => [c, receipt.selections[c]])),
          retained: receipt.retained,
        };
        for (const job of snapshot.jobs)
          if (job.execution === "excluded" && receipt.retained.includes(job.category))
            job.execution = "retained";
      } catch (error) {
        snapshot.selectionProblem = String(error);
      }
    }
  }
  return snapshot;
}

export function attachTimingEvidence(snapshot: TimingSnapshot, log: string): void {
  for (const [marker, kind] of [
    ["BRAIN_TIMING_CONTEXT ", "context"],
    ["BRAIN_CANDIDATE_RECEIPT ", "candidate"],
  ] as const) {
    const rows = log.split("\n").filter((line) => line.includes(marker));
    if (!rows.length) continue;
    if (rows.length !== 1) throw new Error("Ambiguous timing evidence");
    const value = JSON.parse(rows[0]!.split(marker)[1]!);
    if (value.head !== snapshot.run.head) throw new Error("Timing evidence head mismatch");
    if (kind === "context") {
      if (
        !["draft", "feedback", "confirmation", "integrated", "exhaustive"].includes(
          value.cadence,
        ) ||
        typeof value.global !== "boolean"
      )
        throw new Error("Invalid timing context");
      snapshot.context = { cadence: value.cadence, global: value.global, head: value.head };
    } else {
      if (
        !SHA.test(value.head) ||
        !SHA.test(value.base) ||
        !SHA.test(value.checkout?.sha) ||
        !SHA.test(value.checkout?.tree) ||
        JSON.stringify(value.checkout?.parents) !== JSON.stringify([value.base, value.head])
      )
        throw new Error("Invalid candidate timing receipt");
      snapshot.candidate = {
        head: value.head,
        base: value.base,
        checkout: {
          sha: value.checkout.sha,
          tree: value.checkout.tree,
          parents: value.checkout.parents,
        },
      };
    }
  }
}

function executionSeconds(snapshot: TimingSnapshot): number {
  return snapshot.jobs.reduce((sum, job) => sum + (job.seconds ?? 0), 0);
}
function end(snapshot: TimingSnapshot): string | null {
  if (snapshot.run.status !== "completed" || snapshot.problems.length || !snapshot.jobs.length)
    return null;
  const ends = snapshot.jobs
    .filter((job) => job.execution === "observed")
    .map((job) => job.completedAt)
    .filter((v): v is string => Boolean(v) && Number.isFinite(Date.parse(v!)));
  return ends.sort().at(-1) ?? null;
}

/** Overlapping archives/reruns are not additional executions of the same job. */
export function deduplicate(snapshots: TimingSnapshot[]): TimingSnapshot[] {
  const result = new Map<string, TimingSnapshot>();
  for (const snapshot of snapshots) {
    if (
      ![1, 2].includes(snapshot.version) ||
      !/^[\w.-]+\/[\w.-]+$/.test(snapshot.repository) ||
      !Number.isSafeInteger(snapshot.run?.id) ||
      !Number.isSafeInteger(snapshot.run.attempt) ||
      !Array.isArray(snapshot.jobs) ||
      !Array.isArray(snapshot.problems)
    )
      throw new Error("Invalid timing snapshot");
    const key = `${snapshot.repository}/${snapshot.run.id}/${snapshot.run.attempt}`;
    const old = result.get(key);
    if (!old) {
      result.set(key, structuredClone(snapshot));
      continue;
    }
    if (old.run.head !== snapshot.run.head || old.run.path !== snapshot.run.path)
      throw new Error("Conflicting archive identity");
    const newer = Date.parse(old.collectedAt) <= Date.parse(snapshot.collectedAt) ? snapshot : old;
    const older = newer === snapshot ? old : snapshot;
    const merged = structuredClone(newer);
    if (!merged.run.prs.length && older.run.attribution === "exact merged squash SHA") {
      merged.run.prs = older.run.prs;
      merged.run.attribution = older.run.attribution;
    }
    if (!merged.selection && older.selection) merged.selection = older.selection;
    if (!merged.context && older.context) merged.context = older.context;
    if (!merged.candidate && older.candidate) merged.candidate = older.candidate;
    for (const job of merged.jobs) {
      const previous = older.jobs.find((j) => j.id === job.id);
      if (!job.createdAt && previous?.createdAt) {
        job.createdAt = previous.createdAt;
        merged.version = 2;
      }
      if (!job.resource && previous?.resource) {
        job.resource = previous.resource;
        job.resourceProblem = null;
      }
      if (job.execution === "excluded" && merged.selection?.retained.includes(job.category))
        job.execution = "retained";
    }
    result.set(key, merged);
  }
  return [...result.values()].sort((a, b) => a.run.id - b.run.id || a.run.attempt - b.run.attempt);
}

/** Creation-to-start is an observation, not a diagnosis of capacity pressure. */
function runnerSlotWait(snapshots: TimingSnapshot[]) {
  const rows = snapshots.flatMap((s) =>
    s.jobs.map((j) => ({
      workflow: s.run.path,
      category: j.category,
      event:
        s.run.event === "pull_request"
          ? s.context?.cadence === "draft"
            ? "pull_request_draft"
            : ["feedback", "confirmation"].includes(s.context?.cadence ?? "")
              ? "pull_request_ready"
              : "pull_request_unknown"
          : s.run.event === "push" && s.run.branch === "main"
            ? "push_main"
            : s.run.event,
      wait: j.execution === "observed" ? seconds(j.createdAt, j.startedAt) : null,
    })),
  );
  const aggregate = (items: typeof rows) => {
    const values = items.flatMap((r) => (r.wait === null ? [] : [r.wait]));
    return {
      ...stats(values),
      max: values.length ? values.reduce((max, n) => Math.max(max, n), 0) : null,
      unknown: items.length - values.length,
      overFiveMinutes: percentage(values.filter((n) => n > 300).length, values.length),
    };
  };
  const group = (key: "workflow" | "category" | "event") =>
    Object.fromEntries(
      [...new Set(rows.map((r) => r[key]))]
        .sort()
        .map((value) => [value, aggregate(rows.filter((r) => r[key] === value))]),
    );
  return {
    overall: aggregate(rows),
    byWorkflow: group("workflow"),
    byCategory: group("category"),
    byEvent: group("event"),
  };
}

export function summarize(input: TimingSnapshot[]) {
  const snapshots = deduplicate(input),
    ci = snapshots.filter((s) => s.run.path === ".github/workflows/ci.yml");
  if (new Set(snapshots.map((s) => s.repository)).size > 1)
    throw new Error("Report one repository at a time");
  const jobsSeen = new Set<number>();
  for (const snapshot of snapshots)
    for (const job of snapshot.jobs) {
      if (jobsSeen.has(job.id))
        throw new Error(
          "Job appears in more than one attempt; reconcile its original attempt before accounting",
        );
      jobsSeen.add(job.id);
    }
  const buckets = new Map<string, number[]>(),
    steps = new Map<string, number[]>(),
    commands = new Map<string, number[]>();
  const add = (map: Map<string, number[]>, key: string, value: number | null) => {
    if (value !== null) map.set(key, [...(map.get(key) ?? []), value]);
  };
  for (const s of snapshots)
    for (const j of s.jobs) {
      add(buckets, `${s.run.event}/${j.category}`, j.seconds);
      if (j.execution === "observed")
        for (const step of j.steps)
          add(steps, `${s.run.event}/${j.category}/${step.name}`, step.seconds);
      for (const phase of j.resource?.phases ?? [])
        if (phase.success)
          add(commands, `${s.run.event}/${j.category}/${phase.name}`, phase.elapsedSeconds);
    }
  const prs = [...new Set(snapshots.flatMap((s) => s.run.prs))]
    .sort((a, b) => a - b)
    .map((number) => {
      const associated = ci.filter((s) => s.run.prs.length === 1 && s.run.prs[0] === number);
      const pre = associated.filter((s) => s.run.event === "pull_request"),
        post = associated.filter((s) => s.run.event === "push");
      return {
        number,
        preAttempts: pre.length,
        postAttempts: post.length,
        observedPreRunnerSeconds: pre.reduce((sum, s) => sum + executionSeconds(s), 0),
        observedPostRunnerSeconds: post.reduce((sum, s) => sum + executionSeconds(s), 0),
        pairedInWindow: pre.length > 0 && post.length > 0,
      };
    });
  // Historical exhaustive runs are a proxy, not a same-source counterfactual.
  const baseline = ci.filter(
    (s) =>
      ["schedule", "workflow_dispatch"].includes(s.run.event) &&
      s.run.conclusion === "success" &&
      !s.problems.length &&
      CATEGORIES.every((c) => s.jobs.some((j) => j.category === c)) &&
      s.jobs.every(
        (j) => j.execution === "observed" && j.seconds !== null && j.conclusion === "success",
      ),
  );
  const baselineStats = stats(baseline.map(executionSeconds));
  const baselineElapsed = stats(
    baseline.flatMap((s) => {
      const n = seconds(s.run.startedAt, end(s));
      return n === null ? [] : [n];
    }),
  );
  const paired = prs.filter((pr) => pr.pairedInWindow);
  return {
    version: 2,
    runnerSlotWait: runnerSlotWait(snapshots),
    coverage: {
      runAttempts: snapshots.length,
      runs: new Set(snapshots.map((s) => `${s.repository}/${s.run.id}`)).size,
      prs: prs.length,
      pairedPRs: paired.length,
      incompleteAttempts: snapshots.filter((s) => s.problems.length || s.run.status !== "completed")
        .length,
      jobs: snapshots.reduce((n, s) => n + s.jobs.length, 0),
      unobservedJobs: snapshots.flatMap((s) => s.jobs).filter((j) => j.execution === "unobserved")
        .length,
      unobservedCancelledAttempts: snapshots.filter(
        (s) => s.run.conclusion === "cancelled" && !s.jobs.some((j) => j.execution === "observed"),
      ).length,
      observedJobsWithoutDuration: snapshots
        .flatMap((s) => s.jobs)
        .filter((j) => j.execution === "observed" && j.seconds === null).length,
      resourceReceipts: snapshots.flatMap((s) => s.jobs).filter((j) => j.resource).length,
      retainedJobs: snapshots.flatMap((s) => s.jobs).filter((j) => j.execution === "retained")
        .length,
      excludedOrUnresolvedSkippedJobs: snapshots
        .flatMap((s) => s.jobs)
        .filter((j) => j.execution === "excluded").length,
      resourceProblems: snapshots.flatMap((s) => s.jobs).filter((j) => j.resourceProblem).length,
      unattributedCIAttempts: ci.filter(
        (s) => ["pull_request", "push"].includes(s.run.event) && s.run.prs.length !== 1,
      ).length,
    },
    observedRunnerSeconds: snapshots.reduce((sum, s) => sum + executionSeconds(s), 0),
    cancelledAttemptRunnerSeconds: snapshots
      .filter((s) => s.run.conclusion === "cancelled")
      .reduce((sum, s) => sum + executionSeconds(s), 0),
    failedAttemptRunnerSeconds: snapshots
      .filter((s) => s.run.conclusion === "failure")
      .reduce((sum, s) => sum + executionSeconds(s), 0),
    attemptElapsedSeconds: stats(
      snapshots.flatMap((s) => {
        const n = seconds(s.run.startedAt, end(s));
        return n === null ? [] : [n];
      }),
    ),
    initialQueueSeconds: stats(
      snapshots.flatMap((s) => {
        // run.created_at is the original request, not the rerun request.
        if (s.run.attempt !== 1) return [];
        const first = s.jobs
          .filter((j) => j.execution === "observed")
          .map((j) => j.startedAt)
          .filter((v): v is string => !!v)
          .sort()[0];
        const n = seconds(s.run.createdAt, first);
        return n === null ? [] : [n];
      }),
    ),
    ciByEvent: Object.fromEntries(
      [...new Set(ci.map((s) => s.run.event))].sort().map((event) => {
        const rows = ci.filter((s) => s.run.event === event);
        return [
          event,
          {
            attempts: rows.length,
            observedRunnerSeconds: rows.reduce((sum, s) => sum + executionSeconds(s), 0),
            elapsedSeconds: stats(
              rows.flatMap((s) => {
                const n = seconds(s.run.startedAt, end(s));
                return n === null ? [] : [n];
              }),
            ),
          },
        ];
      }),
    ),
    successfulCandidateElapsedSeconds: stats(
      ci
        .filter(
          (s) =>
            s.run.event === "pull_request" &&
            s.run.conclusion === "success" &&
            s.jobs.some((j) => j.name === "proof" && j.conclusion === "success"),
        )
        .flatMap((s) => {
          const n = seconds(s.run.startedAt, end(s));
          return n === null ? [] : [n];
        }),
    ),
    categories: Object.fromEntries(
      [...buckets].sort().map(([key, values]) => [key, stats(values)]),
    ),
    steps: Object.fromEntries([...steps].sort().map(([key, values]) => [key, stats(values)])),
    commands: Object.fromEntries([...commands].sort().map(([key, values]) => [key, stats(values)])),
    prs,
    baseline: {
      label:
        "Historical successful exhaustive-run proxy; different source/queue conditions, not measured savings",
      samples: baseline.map((s) => ({
        run: s.run.id,
        attempt: s.run.attempt,
        head: s.run.head,
        runnerSeconds: executionSeconds(s),
        labels: [...new Set(s.jobs.flatMap((j) => j.labels))].sort(),
      })),
      runnerSeconds: baselineStats,
      elapsedSeconds: baselineElapsed,
      estimatedElapsedPerPRBeforeAndAfter:
        baselineElapsed.median === null ? null : 2 * baselineElapsed.median,
      pairedObservedCIRunnerSeconds: paired.reduce(
        (sum, pr) => sum + pr.observedPreRunnerSeconds + pr.observedPostRunnerSeconds,
        0,
      ),
      onceBeforeAndAfterEstimate:
        baselineStats.median === null ? null : paired.length * 2 * baselineStats.median,
      everyAttemptEstimate:
        baselineStats.median === null
          ? null
          : paired.reduce((sum, pr) => sum + pr.preAttempts + pr.postAttempts, 0) *
            baselineStats.median,
    },
    limitations: [
      "Observed runner time is a lower bound when jobs or execution timestamps are missing; unobserved cancellations are not measured zero.",
      "Averages include failures/cancellations where execution was observed. Successful command averages exclude failed phases.",
      "Windowed PR totals are not complete lifetime cost. Multiple-PR attribution is excluded from per-PR accounting.",
      "Queue is request-to-first-observed-job for first attempts only; dependent-job eligibility/queue is not reconstructed.",
      "Elapsed time ends at the last observed executed job completion, not a measured ready-to-merge or human review interval.",
      "Resource receipts are untrusted timing data, not validated passing proof. CPU/memory are VM-wide, not process peaks.",
      "No local checks, human review, reservation wait or exact counterfactual speedup is inferred.",
    ],
  };
}

export function markdown(report: ReturnType<typeof summarize>): string {
  const minutes = (n: number | null) => (n === null ? "unknown" : (n / 60).toFixed(2));
  return [
    "# CI timing observations",
    "",
    `Run attempts: ${report.coverage.runAttempts}; PRs: ${report.coverage.prs}; paired pre/post PRs: ${report.coverage.pairedPRs}.`,
    `Observed runner minutes: ${minutes(report.observedRunnerSeconds)}; cancelled attempts: ${minutes(report.cancelledAttemptRunnerSeconds)}; failed attempts: ${minutes(report.failedAttemptRunnerSeconds)}.`,
    "",
    "| Event / category | Jobs | Mean min | Median min | p90 min |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.categories).map(
      ([key, value]) =>
        `| ${key.replaceAll("|", "\\|")} | ${value.n} | ${minutes(value.mean)} | ${minutes(value.median)} | ${minutes(value.p90)} |`,
    ),
    "",
    "## Runner-slot wait",
    "",
    "Creation to observed execution start; absent, invalid and unexecuted intervals are unknown. Shares use known jobs only.",
    "",
    "| Cohort | Known jobs | Unknown jobs | Median min | p90 min | Max min | >5 min / known | Share % |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...[
      ["overall", report.runnerSlotWait.overall] as const,
      ...Object.entries(report.runnerSlotWait.byWorkflow).map(
        ([k, v]) => [`workflow/${k}`, v] as const,
      ),
      ...Object.entries(report.runnerSlotWait.byCategory).map(
        ([k, v]) => [`category/${k}`, v] as const,
      ),
      ...Object.entries(report.runnerSlotWait.byEvent).map(([k, v]) => [`event/${k}`, v] as const),
    ].map(
      ([key, v]) =>
        `| ${key.replaceAll("|", "\\|")} | ${v.n} | ${v.unknown} | ${minutes(v.median)} | ${minutes(v.p90)} | ${minutes(v.max)} | ${v.overFiveMinutes.numerator}/${v.overFiveMinutes.denominator} | ${v.overFiveMinutes.percent ?? "unknown"} |`,
    ),
    "",
    "## Approximate full-proof comparison",
    "",
    report.baseline.label + ".",
    "The two-run reference assumes a clean first pass; every-attempt costing is the opposite extreme. Use the explicit throughput scenario for a failure/rework assumption.",
    `Successful exhaustive samples: ${report.baseline.samples.length}; median runner minutes per full run: ${minutes(report.baseline.runnerSeconds.median)}.`,
    `Median full-run attempt elapsed minutes: ${minutes(report.baseline.elapsedSeconds.median)}; estimated combined pre/post elapsed minutes per PR: ${minutes(report.baseline.estimatedElapsedPerPRBeforeAndAfter)} (queue/review differences are not modeled).`,
    `For paired PRs only: observed CI runner minutes ${minutes(report.baseline.pairedObservedCIRunnerSeconds)}; estimated full proof once before and after ${minutes(report.baseline.onceBeforeAndAfterEstimate)}; estimated full proof on every observed attempt ${minutes(report.baseline.everyAttemptEstimate)}.`,
    "",
    "## Coverage",
    "",
    "```json",
    JSON.stringify(report.coverage, null, 2),
    "```",
    "",
    "## Limits",
    "",
    ...report.limitations.map((line) => `- ${line}`),
    "",
  ].join("\n");
}

async function readSnapshots(dir: string): Promise<TimingSnapshot[]> {
  const result: TimingSnapshot[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...(await readSnapshots(path)));
    else if (/^run-\d+-attempt-\d+\.json$/.test(entry.name))
      result.push(await Bun.file(path).json());
  }
  return result;
}
async function readCollections(dir: string): Promise<any[]> {
  const rows: any[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) rows.push(...(await readCollections(join(dir, entry.name))));
    else if (entry.name === "collection.json")
      rows.push(await Bun.file(join(dir, entry.name)).json());
  }
  return rows;
}

interface PullIdentity {
  number: number;
  head: string;
  branch: string;
  repository: string | null;
  merge: string | null;
  updatedAt?: string;
}
export function attributePR(snapshot: TimingSnapshot, pulls: PullIdentity[]): void {
  if (snapshot.run.event === "push") {
    const matches = pulls.filter((p) => p.merge === snapshot.run.head);
    snapshot.run.prs = [...new Set(matches.map((p) => p.number))];
    snapshot.run.attribution = matches.length
      ? "exact merged squash SHA"
      : "unresolved exact squash lookup";
  } else if (snapshot.run.event === "pull_request" && !snapshot.run.prs.length) {
    const exact = pulls.filter((p) => p.head === snapshot.run.head);
    const branch = pulls.filter(
      (p) =>
        snapshot.run.headRepository &&
        p.repository === snapshot.run.headRepository &&
        p.branch === snapshot.run.branch,
    );
    const matches = exact.length ? exact : branch;
    const numbers = [...new Set(matches.map((p) => p.number))];
    if (numbers.length === 1) {
      snapshot.run.prs = numbers;
      snapshot.run.attribution = exact.length
        ? "exact PR head SHA"
        : "unique PR repository/branch (historical head not independently verified)";
    }
  }
}

async function pullIdentities(api: TimingAPI, since: string): Promise<PullIdentity[]> {
  const rows: PullIdentity[] = [];
  for (let page = 1; ; page++) {
    const pulls = await api.json(
      `pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    if (!Array.isArray(pulls)) throw new Error("Invalid PR identity inventory");
    for (const p of pulls)
      rows.push({
        number: p.number,
        head: p.head.sha,
        branch: p.head.ref,
        repository: p.head.repo?.full_name ?? null,
        merge: p.merged_at ? p.merge_commit_sha : null,
        updatedAt: p.updated_at,
      });
    if (pulls.length < 100 || Date.parse(pulls.at(-1).updated_at) < Date.parse(since)) break;
  }
  return rows;
}
interface LifecycleAcquisition {
  version: 1;
  repository: string;
  collectedAt: string;
  expectedPRs: number[];
  errors: { pr: number; problem: string }[];
}
async function readOperationalData(dir: string): Promise<{
  pulls: PullObservation[];
  events: WorkEvent[];
  acquisitions: LifecycleAcquisition[];
  reservations: ReservationArchive[];
  redMain: RedMainArchive[];
  coordinator: CoordinatorObservation[];
}> {
  const pulls: PullObservation[] = [],
    events: WorkEvent[] = [];
  const acquisitions: LifecycleAcquisition[] = [],
    reservations: ReservationArchive[] = [];
  const redMain: RedMainArchive[] = [],
    coordinator: CoordinatorObservation[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const children = await readOperationalData(path);
      pulls.push(...children.pulls);
      events.push(...children.events);
      acquisitions.push(...children.acquisitions);
      reservations.push(...children.reservations);
      redMain.push(...children.redMain);
      coordinator.push(...children.coordinator);
    } else if (/^pull-\d+\.json$/.test(entry.name)) pulls.push(await Bun.file(path).json());
    else if (/^event-[\w-]+\.json$/.test(entry.name))
      events.push(validateWorkEvent(await Bun.file(path).json()));
    else if (entry.name === "enrichment.json") acquisitions.push(await Bun.file(path).json());
    else if (entry.name === "reservations.json") reservations.push(await Bun.file(path).json());
    else if (entry.name === RED_MAIN_ARCHIVE) redMain.push(await Bun.file(path).json());
    else if (COORDINATOR_FILE.test(entry.name)) coordinator.push(await Bun.file(path).json());
  }
  return { pulls: newestPulls(pulls), events, acquisitions, reservations, redMain, coordinator };
}
function newestPulls(pulls: PullObservation[]): PullObservation[] {
  const unique = new Map<string, PullObservation>();
  for (const p of pulls) {
    const key = `${p.repository}/${p.number}`,
      old = unique.get(key);
    if (!old || p.collectedAt > old.collectedAt) unique.set(key, p);
  }
  return [...unique.values()];
}
/**
 * Report inputs from the durable data ref on `remote` (#2955). With an explicit
 * Legacy monthly and daily run partitions share the reader's deterministic
 * run/attempt join. With an explicit window, months from one before `since` through one after `until` are read, so
 * a cohort's earlier PR attempts and later main proof stay in view.
 */
export async function archiveInputs(
  remote: string,
  repository: string,
  since?: string,
  until?: string,
  root = process.cwd(),
): Promise<ReportInputs & { head: string | null }> {
  const { GitArchiveStore, readArchive } = await import("./ci-archive");
  const shift = (at: string, months: number) => {
    const d = new Date(at);
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    return d.toISOString().slice(0, 7);
  };
  const range = since && until ? ([shift(since, -1), shift(until, 1)] as const) : null;
  const { head, rows } = await readArchive(
    new GitArchiveStore(root, remote),
    repository,
    range ? (m) => m >= range[0] && m <= range[1] : undefined,
  );
  if (!head) throw new Error("The archive ref does not exist on that remote");
  return {
    head,
    snapshots: rows.run as TimingSnapshot[],
    collections: rows.collection,
    operational: {
      pulls: newestPulls(rows.pull as PullObservation[]),
      events: rows.event as WorkEvent[],
      acquisitions: rows.enrichment as LifecycleAcquisition[],
      reservations: rows.reservations as ReservationArchive[],
      redMain: rows["red-main"] as RedMainArchive[],
      coordinator: rows.coordinator as CoordinatorObservation[],
    },
  };
}
const COORDINATOR_FILE = /^coordinator-\d+-attempt-\d+\.json$/;

export function lifecycleCoverage(input: LifecycleAcquisition[], pulls: PullObservation[]) {
  if (!input.length) return null;
  const scopes = [...new Map(input.map((s) => [JSON.stringify(s), s])).values()].sort(
    (a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt),
  );
  const expected = new Set<number>(),
    latest = new Map<number, { pr: number; problem: string } | null>();
  const discoveryErrors: { pr: number; problem: string }[] = [];
  for (const scope of scopes) {
    if (
      scope.version !== 1 ||
      !stampForWindow(scope.collectedAt) ||
      !Array.isArray(scope.expectedPRs) ||
      scope.expectedPRs.some((pr) => !Number.isSafeInteger(pr) || pr < 1) ||
      !Array.isArray(scope.errors) ||
      scope.errors.some(
        (e) => !Number.isSafeInteger(e.pr) || e.pr < 0 || typeof e.problem !== "string",
      )
    )
      throw new Error("Invalid lifecycle acquisition archive");
    // Another archive's discovery window cannot establish the missing cohort.
    discoveryErrors.push(...scope.errors.filter((e) => e.pr === 0));
    for (const pr of scope.expectedPRs) {
      expected.add(pr);
      latest.set(pr, scope.errors.find((e) => e.pr === pr) ?? null);
    }
  }
  const expectedPRs = [...expected].sort((a, b) => a - b);
  return {
    version: 1,
    repository: scopes[0]!.repository,
    collectedAt: scopes.at(-1)!.collectedAt,
    expectedPRs,
    errors: [...discoveryErrors, ...[...latest.values()].filter((e) => e !== null)],
    missingPRs: expectedPRs.filter((pr) => !pulls.some((p) => p.number === pr)),
    scopes,
  };
}

export function reservationCoverage(input: ReservationArchive[]) {
  if (!input.length) return null;
  const archives = [...new Map(input.map((s) => [JSON.stringify(s), s])).values()].sort(
    (a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt),
  );
  for (const archive of archives)
    if (
      archive.version !== 1 ||
      !stampForWindow(archive.collectedAt) ||
      archive.sourceRef !== "refs/heads/brain-integration-reservation" ||
      !Array.isArray(archive.leases) ||
      (archive.error === undefined
        ? !SHA.test(archive.sourceHead ?? "")
        : typeof archive.error !== "string" ||
          archive.sourceHead !== null ||
          archive.leases.length !== 0)
    )
      throw new Error("Invalid reservation archive");
  return {
    scopes: archives.map(({ repository, collectedAt, sourceRef, sourceHead, error }) => ({
      repository,
      collectedAt,
      sourceRef,
      sourceHead,
      error,
    })),
    complete: archives.every((a) => a.error === undefined),
    observed: archives.some((a) => a.error === undefined),
    leases: mergeLeaseObservations(archives.flatMap((a) => a.leases)),
  };
}
/** Report inputs already loaded, as from the durable archive, instead of read from `dir`. */
export interface ReportInputs {
  snapshots: TimingSnapshot[];
  collections: any[];
  operational: Awaited<ReturnType<typeof readOperationalData>>;
}
async function writeReport(
  dir: string,
  history: string,
  scenario?: Scenario,
  inputs?: ReportInputs,
) {
  const snapshots = inputs?.snapshots ?? (await readSnapshots(dir)),
    rawCollections = inputs?.collections ?? (await readCollections(dir));
  const collections = [
    ...new Map(rawCollections.map((c) => [c.id ?? JSON.stringify(c), c])).values(),
  ];
  const observed = new Set(snapshots.map((s) => `${s.repository}/${s.run.id}/${s.run.attempt}`));
  const missing = new Set<string>();
  for (const c of collections)
    for (const r of c.expected ?? [])
      for (let attempt = 1; attempt <= r.attempts; attempt++) {
        const key = `${c.repository}/${r.run}/${attempt}`;
        if (!observed.has(key)) missing.add(key);
      }
  const basic = summarize(snapshots),
    operational = inputs?.operational ?? (await readOperationalData(dir));
  if (
    new Set(
      [
        ...snapshots,
        ...collections,
        ...operational.pulls,
        ...operational.events,
        ...operational.acquisitions,
        ...operational.reservations,
        ...operational.redMain,
        ...operational.coordinator,
      ].map((s) => s.repository),
    ).size > 1
  )
    throw new Error("Report one repository at a time");
  const analysisPath = join(dir, "analysis-window.json"),
    scenarioPath = join(dir, "scenario.json");
  const intervals = collections.filter((c) => stampForWindow(c.since) && stampForWindow(c.until));
  const window = (await Bun.file(analysisPath).exists())
    ? await Bun.file(analysisPath).json()
    : intervals.length
      ? {
          since: intervals.map((c) => c.since).sort()[0],
          until: intervals
            .map((c) => c.until)
            .sort()
            .at(-1),
          source: "bounding collection interval; archive gaps must be reviewed",
        }
      : null;
  scenario ??= (await Bun.file(scenarioPath).exists())
    ? await Bun.file(scenarioPath).json()
    : { failedPRFraction: 0.3, additionalPushes: 2, failedRunCostFraction: 1 };
  const lifecycleAcquisition = lifecycleCoverage(operational.acquisitions, operational.pulls);
  const reservationAcquisition = reservationCoverage(operational.reservations);
  const redMain = summarizeRedMain({
    archives: operational.redMain,
    coordinator: operational.coordinator,
    snapshots: deduplicate(snapshots),
    pulls: operational.pulls,
  });
  const report = {
    ...basic,
    lifecycleAcquisition,
    reservationAcquisition,
    redMain,
    throughput:
      window && operational.pulls.length
        ? summarizeThroughput(
            deduplicate(snapshots),
            operational.pulls,
            operational.events,
            window,
            {
              runnerSeconds: basic.baseline.runnerSeconds.median,
              elapsedSeconds: basic.baseline.elapsedSeconds.median,
              samples: basic.baseline.samples.length,
            },
            scenario!,
            reservationAcquisition?.complete ? reservationAcquisition.leases : undefined,
            gitEpochSource(process.cwd(), history),
            expeditedPRs(operational.redMain),
          )
        : null,
    collectionCoverage: {
      missingAttempts: [...missing],
      scopes: collections.map((c) => ({
        repository: c.repository,
        since: c.since,
        until: c.until,
        requestedRun: c.requestedRun,
        collectedAt: c.collectedAt,
        status: c.status,
        errors: c.errors,
        requestBudget: c.requestBudget,
        seed: c.seed,
      })),
    },
  };
  await Bun.write(join(dir, "summary.json"), JSON.stringify(report, null, 2) + "\n");
  await Bun.write(
    join(dir, "summary.md"),
    (report.throughput
      ? "# Reliable integration measurements\n\n" +
        throughputMarkdown(report.throughput) +
        `\nLifecycle acquisition errors: ${lifecycleAcquisition?.errors.length ?? "unknown"}.\n` +
        `Missing requested lifecycle PRs: ${lifecycleAcquisition?.missingPRs.length ?? "unknown"}.\n\n`
      : "") +
      markdown(report).replace(
        "# CI timing observations",
        report.throughput ? "## CI timing detail" : "# CI timing observations",
      ) +
      (report.throughput
        ? ""
        : "\nPR lifecycle throughput is unknown until enrichment and an analysis window are available.\n") +
      `\nPartial collection scopes: ${collections.filter((c) => c.status !== "completed").length}; budget stops: ${collections.filter((c) => c.requestBudget?.stopped).length}; seed gaps: ${collections.filter((c) => c.seed?.error).length}.\n` +
      `Reservation acquisition gaps: ${reservationAcquisition?.scopes.filter((s) => s.error !== undefined).length ?? "unknown"}.\n` +
      `\nMissing discovered attempts: ${missing.size}. See summary.json for collection windows and acquisition errors.\n` +
      redMainMarkdown(redMain),
  );
  return report;
}
const stampForWindow = (s: unknown): s is string =>
  typeof s === "string" && Number.isFinite(Date.parse(s));

async function enrich(
  dir: string,
  api: TimingAPI,
  repository: string,
  evidence: boolean,
  identities: PullIdentity[] | null = null,
) {
  const snapshots = await readSnapshots(dir),
    scope = await readCollections(dir);
  const since =
    scope
      .map((c) => c.since)
      .filter(stampForWindow)
      .sort()[0] ?? snapshots.map((s) => s.run.createdAt).sort()[0];
  let indexed: number[] = identities?.map((p) => p.number) ?? [];
  const errors: { pr: number; problem: string }[] = [];
  if (since && identities === null) {
    try {
      indexed = (await pullIdentities(api, since)).map((p) => p.number);
    } catch (e) {
      errors.push({ pr: 0, problem: `PR index unavailable: ${String(e)}` });
    }
  }
  const ids = [
    ...new Set([
      ...indexed,
      ...snapshots.filter((s) => s.repository === repository).flatMap((s) => s.run.prs),
    ]),
  ];
  let index = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (index < ids.length) {
        if (api instanceof TimingClient && api.budget.stopped) break;
        const pr = ids[index++]!;
        try {
          const path = join(dir, `pull-${pr}.json`),
            identity = identities?.find((p) => p.number === pr);
          const previous: PullObservation | null = (await Bun.file(path).exists())
            ? await Bun.file(path).json()
            : null;
          if (previous && previous.repository !== repository)
            throw new Error("PR archive belongs to another repository");
          if (
            !evidence &&
            previous &&
            !previous.problems.length &&
            (previous.mergedAt ||
              (identity &&
                previous.head === identity.head &&
                Date.parse(identity.updatedAt ?? "") <= Date.parse(previous.collectedAt)))
          )
            continue;
          const p = await collectPullObservation(api, repository, pr);
          await Bun.write(path, JSON.stringify(p, null, 2) + "\n");
          errors.push(...p.problems.map((problem) => ({ pr, problem })));
          if (!evidence) continue;
          const pre = snapshots
            .filter(
              (s) =>
                s.repository === repository &&
                s.run.event === "pull_request" &&
                s.run.prs.includes(pr) &&
                s.run.head === p.head &&
                s.run.conclusion === "success" &&
                (!p.mergedAt || Date.parse(s.run.createdAt) <= Date.parse(p.mergedAt)),
            )
            .sort((a, b) => b.run.id - a.run.id || b.run.attempt - a.run.attempt);
          const latest = pre.find((s) =>
            s.jobs.some((j) => j.name === "proof" && j.conclusion === "success"),
          );
          if (latest) {
            try {
              attachTimingEvidence(
                latest,
                await api.log(latest.jobs.find((j) => j.name === "proof")!.id),
              );
            } catch (e) {
              latest.evidenceProblem = String(e);
            }
            await Bun.write(
              join(dir, `run-${latest.run.id}-attempt-${latest.run.attempt}.json`),
              JSON.stringify(latest, null, 2) + "\n",
            );
          }
        } catch (e) {
          errors.push({ pr, problem: String(e) });
        }
      }
    }),
  );
  await Bun.write(
    join(dir, "enrichment.json"),
    JSON.stringify(
      { version: 1, repository, collectedAt: new Date().toISOString(), expectedPRs: ids, errors },
      null,
      2,
    ),
  );
  return errors;
}
const budgetProblem = (problem: string) => problem.includes("TimingBudgetStop:");

if (import.meta.main) {
  try {
    const args = process.argv.slice(2),
      mode = args.shift();
    const options = new Map<string, string>();
    let resources = false,
      redMain = false;
    while (args.length) {
      const flag = args.shift()!;
      if (flag === "--resources") {
        resources = true;
        continue;
      }
      if (flag === "--reservations")
        throw new Error(
          "--reservations retired with the client-side lease (#5259); archived reservation history stays readable",
        );
      if (flag === "--red-main") {
        redMain = true;
        continue;
      }
      if (
        ![
          "--repo",
          "--since",
          "--until",
          "--run",
          "--out",
          "--event",
          "--scenario",
          "--seed",
          "--request-budget",
          "--reserve",
          "--history",
          "--from-archive",
          "--dir",
          "--branch",
        ].includes(flag) ||
        !args.length ||
        options.has(flag)
      )
        throw new Error("Invalid timing option");
      options.set(flag, args.shift()!);
    }
    if (
      mode === "publish" &&
      (resources ||
        redMain ||
        [...options.keys()].some((flag) => !["--repo", "--out"].includes(flag)))
    )
      throw new Error("Publish accepts only --repo and --out");
    if (
      mode === "archive" &&
      (resources ||
        redMain ||
        [...options.keys()].some(
          (flag) =>
            !["--repo", "--dir", "--branch", "--request-budget", "--reserve"].includes(flag),
        ))
    )
      throw new Error(
        "Archive accepts only --repo, --dir, --branch, --request-budget and --reserve",
      );
    if (options.has("--from-archive") && mode !== "report")
      throw new Error("--from-archive applies to report only");
    if (["--dir", "--branch"].some((flag) => options.has(flag)) && mode !== "archive")
      throw new Error("--dir and --branch apply to archive only");
    const dir = resolve(options.get("--out") ?? "tmp/ci-timings");
    // Proof-policy epochs read this ref's first-parent history from the local checkout.
    const history = options.get("--history") ?? "origin/main";
    await mkdir(dir, { recursive: true });
    const repository = resolveRepository({ flag: options.get("--repo") });
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository");
    const api = new TimingClient(
      repository,
      Number(options.get("--request-budget") ?? 200),
      Number(options.get("--reserve") ?? 500),
    );
    let redHistory: RedMainArchive | null = null;
    if (redMain) {
      if (!options.has("--since")) throw new Error("Red-main history requires --since");
      try {
        redHistory = collectRedMainHistory(repository, options.get("--since")!);
      } catch (error) {
        redHistory = {
          version: 1,
          repository,
          collectedAt: new Date().toISOString(),
          sourceRef: "refs/heads/brain-red-main",
          sourceHead: null,
          since: options.get("--since")!,
          incidents: [],
          flakes: [],
          error: String(error),
        };
      }
      await Bun.write(join(dir, RED_MAIN_ARCHIVE), JSON.stringify(redHistory, null, 2) + "\n");
    }
    if (options.has("--scenario"))
      await Bun.write(
        join(dir, "scenario.json"),
        JSON.stringify(await Bun.file(options.get("--scenario")!).json(), null, 2),
      );
    if (options.has("--since") && options.has("--until"))
      await Bun.write(
        join(dir, "analysis-window.json"),
        JSON.stringify({
          since: options.get("--since"),
          until: options.get("--until"),
          source: "explicit analysis interval",
        }),
      );
    if (mode === "archive") {
      // Writes only refs/heads/brain-ci-metrics on origin; inputs are screened before any push.
      const archive = await import("./ci-archive"),
        store = new archive.GitArchiveStore(process.cwd());
      let result;
      if (options.has("--dir")) {
        const batch = await archive.directoryBatch(resolve(options.get("--dir")!), repository),
          published = await archive.publishBatch(store, repository, batch);
        result = {
          head: published.head,
          commits: published.committed ? 1 : 0,
          sources: 0,
          pending: 0,
          files: published.files,
          refused: published.refused,
          stopped: null,
        };
      } else
        result = await archive.compactArtifacts({
          store,
          api,
          repository,
          branch: options.get("--branch") ?? "main",
        });
      console.log(JSON.stringify(result));
      // A refused record is excluded and named; everything else is already published.
      if (result.refused.length) process.exitCode = 1;
    } else if (mode === "publish") {
      console.log(JSON.stringify(await publishEvents({ root: process.cwd(), dir, repository })));
    } else if (mode === "record") {
      if (!options.has("--event")) throw new Error("Record requires --event JSON-file");
      const input = await Bun.file(options.get("--event")!).json();
      if (input.repository && input.repository !== repository)
        throw new Error("Event repository differs from --repo");
      const event = validateWorkEvent({
        ...input,
        version: 1,
        repository,
        id: input.id ?? crypto.randomUUID(),
        at: input.at ?? new Date().toISOString(),
      });
      const path = join(dir, `event-${event.id}.json`);
      try {
        await writeFile(path, JSON.stringify(event, null, 2) + "\n", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (
          JSON.stringify(validateWorkEvent(await Bun.file(path).json())) !== JSON.stringify(event)
        )
          throw new Error("Event ID already exists with different content");
      }
      console.log(`Recorded ${event.id}`);
    } else if (mode === "enrich") {
      if ((await enrich(dir, api, repository, resources)).some((e) => !budgetProblem(e.problem)))
        process.exitCode = 1;
      await writeReport(dir, history);
      console.log(`Enriched ${dir}`);
    } else if (mode === "report") {
      const inputs = options.has("--from-archive")
        ? await archiveInputs(
            options.get("--from-archive")!,
            repository,
            options.get("--since"),
            options.get("--until"),
          )
        : undefined;
      await writeReport(dir, history, undefined, inputs);
      console.log(
        inputs
          ? `Report from archive ${inputs.head} written to ${dir}`
          : `Report written to ${dir}`,
      );
    } else if (mode === "collect") {
      const cutoff = options.get("--until") ?? new Date(Date.now() - 15 * 60000).toISOString();
      const since = options.get("--since");
      if (!options.has("--run") && !since) throw new Error("Collection requires --run or --since");
      if (options.has("--run") && !/^[1-9]\d*$/.test(options.get("--run")!))
        throw new Error("Invalid run ID");
      const runs: RawRun[] = [];
      const errors: { run: number; attempt: number; error: string }[] = [];
      const collection = {
        version: 1,
        id: crypto.randomUUID(),
        repository,
        collectedAt: new Date().toISOString(),
        status: "collecting",
        since: since ?? null,
        until: cutoff,
        requestedRun: options.get("--run") ?? null,
        expected: [] as { run: number; attempts: number }[],
        resourcesRequested: resources,
        errors,
        requestBudget: api.budget,
        seed: null as Awaited<ReturnType<typeof seedTimings>> | null,
      };
      await Bun.write(join(dir, "collection.json"), JSON.stringify(collection, null, 2) + "\n");
      const collectionArchive = join(dir, "collections", collection.id, "collection.json");
      await Bun.write(collectionArchive, JSON.stringify(collection, null, 2) + "\n");
      if (options.has("--seed")) {
        if (!since) throw new Error("Seeding requires --since");
        collection.seed = await seedTimings(
          api,
          repository,
          options.get("--seed")!,
          since,
          cutoff,
          dir,
        );
      }
      if (options.has("--run")) {
        try {
          runs.push(await api.json(`actions/runs/${options.get("--run")}`));
        } catch (error) {
          errors.push({ run: Number(options.get("--run")), attempt: 0, error: String(error) });
        }
      } else
        for (const workflow of WORKFLOWS) {
          try {
            runs.push(...(await discoverRuns(api, workflow, since!, cutoff)));
          } catch (error) {
            errors.push({
              run: 0,
              attempt: 0,
              error: `${workflow} discovery unavailable: ${String(error)}`,
            });
          }
        }
      collection.expected = runs.map((r) => ({ run: r.id, attempts: r.run_attempt }));
      console.log(
        `Discovered ${runs.length} runs; API requests are serialized within the shared request budget`,
      );
      let next = 0,
        done = 0;
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          while (next < runs.length) {
            if (api.budget.stopped) break;
            const raw = runs[next++]!;
            for (let attempt = 1; attempt <= raw.run_attempt; attempt++) {
              const path = join(dir, `run-${raw.id}-attempt-${attempt}.json`);
              const previous: TimingSnapshot | null = (await Bun.file(path).exists())
                ? await Bun.file(path).json()
                : null;
              if (previous && previous.repository !== repository)
                throw new Error("Output directory belongs to another repository");
              if (previous && !previous.run.branch) {
                previous.run.branch = raw.head_branch;
                previous.run.headRepository = raw.head_repository?.full_name;
                await Bun.write(path, JSON.stringify(previous, null, 2) + "\n");
              }
              if (
                previous?.repository === repository &&
                previous.run.status === "completed" &&
                !previous.problems.length &&
                (!resources ||
                  previous.jobs.every(
                    (j) =>
                      !CATEGORIES.includes(j.category) ||
                      ["verify", "pack"].includes(j.category) ||
                      j.execution !== "observed" ||
                      j.resource,
                  ))
              )
                continue;
              try {
                const fresh = await collectAttempt(api, repository, raw, attempt, resources);
                await Bun.write(
                  path,
                  JSON.stringify(previous ? deduplicate([previous, fresh])[0] : fresh, null, 2) +
                    "\n",
                );
              } catch (error) {
                errors.push({ run: raw.id, attempt, error: String(error) });
              }
            }
            done++;
            if (done % 100 === 0) console.log(`Collected ${done}/${runs.length} runs`);
          }
        }),
      );
      // Link main pushes only by exact squash identity, never by time proximity.
      const snapshots = await readSnapshots(dir);
      let pulls: PullIdentity[] = [];
      if (!options.has("--run")) {
        try {
          pulls = await pullIdentities(api, since!);
          for (const s of snapshots)
            if (s.repository === repository) {
              if (s.run.event === "push" && s.run.attribution === "exact merged squash SHA")
                continue;
              attributePR(s, pulls);
              await Bun.write(
                join(dir, `run-${s.run.id}-attempt-${s.run.attempt}.json`),
                JSON.stringify(s, null, 2) + "\n",
              );
            }
        } catch (error) {
          errors.push({
            run: 0,
            attempt: 0,
            error: `PR attribution unavailable: ${String(error)}`,
          });
        }
      }
      const main = snapshots.filter(
        (s) =>
          s.repository === repository &&
          s.run.event === "push" &&
          s.run.attribution !== "exact merged squash SHA",
      );
      const byHead = new Map<string, number[]>();
      for (const s of main) {
        let numbers = byHead.get(s.run.head);
        if (!numbers) {
          try {
            const pulls = await api.json(`commits/${s.run.head}/pulls?per_page=100`);
            numbers = pulls
              .filter(
                (p: any) =>
                  p.merged_at &&
                  p.merge_commit_sha === s.run.head &&
                  p.base?.repo?.full_name === repository,
              )
              .map((p: any) => p.number);
            byHead.set(s.run.head, numbers!);
          } catch (error) {
            numbers = [];
            errors.push({
              run: s.run.id,
              attempt: s.run.attempt,
              error: `Squash attribution unavailable: ${String(error)}`,
            });
          }
        }
        s.run.prs = numbers!;
        s.run.attribution = numbers!.length
          ? "exact merged squash SHA"
          : "unresolved exact squash lookup";
        await Bun.write(
          join(dir, `run-${s.run.id}-attempt-${s.run.attempt}.json`),
          JSON.stringify(s, null, 2) + "\n",
        );
      }
      // Coordinator logs only for the hours main was red; a gap stays a red-main coverage gap, never zero cancellations.
      if (redHistory && !redHistory.error) {
        const intervals = redIntervals(redHistory, since ?? redHistory.since, cutoff);
        redHistory.coordinatorScope = { intervals, status: "completed", error: null };
        try {
          const known = async (run: number, attempt: number) => {
            const file = Bun.file(join(dir, `coordinator-${run}-attempt-${attempt}.json`));
            return (await file.exists()) ? ((await file.json()) as CoordinatorObservation) : null;
          };
          for (const row of await collectCoordinatorRuns(api, repository, intervals, known))
            await Bun.write(
              join(dir, `coordinator-${row.run}-attempt-${row.attempt}.json`),
              JSON.stringify(row, null, 2) + "\n",
            );
        } catch (error) {
          redHistory.coordinatorScope = { intervals, status: "partial", error: String(error) };
        }
        await Bun.write(join(dir, RED_MAIN_ARCHIVE), JSON.stringify(redHistory, null, 2) + "\n");
      }
      const enrichmentErrors = await enrich(dir, api, repository, false, pulls);
      if (api.budget.stopped)
        errors.push({
          run: 0,
          attempt: 0,
          error: String(new TimingBudgetStop(api.budget.stopped)),
        });
      const incomplete = (await readSnapshots(dir)).some(
        (s) => s.problems.length || s.run.status !== "completed",
      );
      collection.status =
        errors.length || enrichmentErrors.length || incomplete ? "partial" : "completed";
      await Bun.write(join(dir, "collection.json"), JSON.stringify(collection, null, 2) + "\n");
      await Bun.write(collectionArchive, JSON.stringify(collection, null, 2) + "\n");
      const report = await writeReport(dir, history);
      console.log(
        JSON.stringify({ directory: dir, coverage: report.coverage, errors: errors.length }),
      );
      if (
        errors.some((e) => !budgetProblem(e.error)) ||
        enrichmentErrors.some((e) => !budgetProblem(e.problem)) ||
        (await readSnapshots(dir)).some((s) => s.problems.some((p) => !budgetProblem(p))) ||
        (!api.budget.stopped && report.collectionCoverage.missingAttempts.length)
      )
        process.exitCode = 1;
    } else
      throw new Error(
        "usage: bun scripts/ci-timings.ts collect|enrich|report|record|publish|archive [--since ISO --until ISO] [--run ID] [--resources] [--seed DEFAULT_BRANCH] [--request-budget N --reserve N] [--red-main] [--event JSON] [--scenario JSON] [--history REF] [--from-archive REMOTE] [--dir DIR] [--branch DEFAULT_BRANCH] [--repo owner/repo] [--out DIR]",
      );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
