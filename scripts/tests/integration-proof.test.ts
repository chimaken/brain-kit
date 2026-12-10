import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROOF_JOBS } from "../ci-proof";
import {
  BUILD_CONSUMERS,
  HANDLED_WORKFLOW_JOBS,
  MAX_RUN_JOBS,
  verifyIntegrationProof,
} from "../merge/integration-proof";
import { scanText } from "../checks/check-leakage";
import type { API } from "../proof-api";
import {
  BROWSER_DETERMINISM_PARTITIONS,
  DETERMINISM_PARTITIONS,
  MAX_UNIT_PARTITIONS,
  PROOF_SHARDS,
  runtimeHostParts,
  shardNumbers,
} from "../proof-shards";

const ROOT = resolve(import.meta.dir, "../..");

const candidate = {
  repository: "https://github.com/odysseus/brain-kit",
  pr: 7,
  head: "a".repeat(40),
  base: "b".repeat(40),
};
const job = {
  id: 19,
  name: "changeset",
  status: "completed",
  conclusion: "success",
  run_id: 17,
  head_sha: candidate.head,
};

async function refusal(inventory: unknown): Promise<string> {
  const paths: string[] = [];
  const api: API = {
    async json(path) {
      paths.push(path);
      if (path === "actions/runs/17/attempts/2/jobs?per_page=100") return inventory;
      expect(path).toMatch(
        /^actions\/workflows\/(ci|contract)\.yml\/runs\?event=pull_request&head_sha=a{40}&per_page=10$/,
      );
      return {
        workflow_runs: [
          {
            id: 17,
            run_attempt: 2,
            event: "pull_request",
            head_sha: candidate.head,
            repository: { html_url: candidate.repository },
            head_repository: { html_url: candidate.repository },
            pull_requests: [{ number: candidate.pr }],
            status: "completed",
            conclusion: "success",
          },
        ],
      };
    },
    async log() {
      throw new Error("UNEXPECTED_LOG_READ");
    },
  };
  let message = "";
  try {
    await verifyIntegrationProof("unused", "odysseus/brain-kit", candidate, api, () => {
      throw new Error("UNEXPECTED_CHECKOUT_FETCH");
    });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(paths).toHaveLength(3); // One inventory read; no retry, logs or checkout work.
  expect(scanText("refusal", message)).toEqual([]);
  return message;
}

for (const [predicate, inventory] of [
  ["jobs is not an array", { total_count: 1 }],
  ["total_count differs from jobs.length", { total_count: 2, jobs: [job] }],
  ["jobs.length is zero", { total_count: 0, jobs: [] }],
  // The bound is every proof job at its widest matrix, never a literal a new matrix would outgrow (#4163).
  [
    `jobs.length exceeds ${MAX_RUN_JOBS}`,
    {
      total_count: MAX_RUN_JOBS + 1,
      jobs: Array.from({ length: MAX_RUN_JOBS + 1 }, () => ({ ...job })),
    },
  ],
] as const)
  test(`inventory refuses ${predicate} with count context`, async () => {
    const message = await refusal(inventory);
    expect(message).toContain("Incomplete or failed selected job inventory");
    expect(message).toContain(predicate);
    expect(message).toContain('"run_id":17,"attempt":2');
    expect(message).toContain('"total_count":' + inventory.total_count);
    expect(message).toContain(
      '"page_length":' + ("jobs" in inventory ? inventory.jobs.length : '"unavailable"'),
    );
  });

for (const [predicate, change] of [
  ["job.id is not a safe integer", { id: 1.5 }],
  ["job.run_id differs from run.id", { run_id: 18 }],
  ["job.head_sha differs from candidate.head", { head_sha: "c".repeat(40) }],
  ["job.status is not completed", { status: "in_progress" }],
  ["job.conclusion is not success/skipped", { conclusion: "failure" }],
] as const)
  test(`inventory refuses ${predicate} with offending job metadata`, async () => {
    const offending = { ...job, ...change };
    const message = await refusal({ total_count: 2, jobs: [job, offending] });
    expect(message).toContain(predicate);
    expect(message).toContain('"run_id":17,"attempt":2,"total_count":2,"page_length":2');
    expect(message).toContain('"index":1');
    expect(message).not.toContain('"index":0');
    expect(message).toContain('"job":' + JSON.stringify(offending));
  });

test("valid success/skipped inventory reaches the unchanged aggregate guard", async () => {
  expect(
    await refusal({ total_count: 2, jobs: [job, { ...job, id: 20, conclusion: "skipped" }] }),
  ).toBe("Missing complete candidate aggregate");
});

test("diagnostics redact arbitrary strings and nested metadata without reading logs", async () => {
  const secret = "Bearer fictional-odysseus-secret\n" + "x".repeat(10_000);
  const message = await refusal({
    total_count: secret,
    jobs: [
      {
        id: secret,
        name: secret,
        status: secret,
        conclusion: secret,
        run_id: { secret },
        head_sha: secret,
        raw_log: secret,
      },
    ],
  });
  expect(message).toContain("total_count differs from jobs.length");
  for (const predicate of [
    "job.id is not a safe integer",
    "job.run_id differs from run.id",
    "job.head_sha differs from candidate.head",
    "job.status is not completed",
    "job.conclusion is not success/skipped",
  ])
    expect(message).toContain(predicate);
  expect(message).not.toContain("Bearer");
  expect(message).not.toContain("fictional-odysseus-secret");
  expect(message).not.toContain("raw_log");
  expect(message).toContain('"name":"unrecognized"');
  expect(message.length).toBeLessThan(1800);
});

test("diagnostics bound oversized responses and retain safe shard identities", async () => {
  const message = await refusal({
    total_count: 101,
    jobs: Array.from({ length: 101 }, () => ({ ...job, name: "unit (2)", status: "queued" })),
  });
  const detail = JSON.parse(message.split("inventory: ")[1]!);
  expect(detail.offending).toHaveLength(100);
  expect(detail.omitted_jobs).toBe(1);
  expect(detail.offending[99].job.name).toBe("unit (2)");
});

test("count refusal diagnostics tolerate null jobs and invalid scalar fields", async () => {
  const message = await refusal({ total_count: 3, jobs: [null, {}] });
  expect(message).toContain("total_count differs from jobs.length");
  const detail = JSON.parse(message.split("inventory: ")[1]!);
  expect(detail.offending).toHaveLength(2);
  expect(detail.offending[0].job).toEqual({
    id: "invalid",
    name: "unrecognized",
    status: "unrecognized",
    conclusion: "unrecognized",
    run_id: "invalid",
    head_sha: "invalid",
  });
});

for (const [label, inventory] of [
  ["null", null],
  ["missing", undefined],
  ["boolean", false],
  ["number", 17],
  ["string", "Bearer fictional-odysseus-secret"],
  ["array", []],
] as const)
  test(`inventory shape refusal diagnoses ${label} before dereferencing`, async () => {
    const message = await refusal(inventory);
    expect(message).toStartWith("Incomplete or failed selected job inventory: ");
    const detail = JSON.parse(message.split("inventory: ")[1]!);
    expect(detail.predicates).toContain("inventory is not an object");
    expect(detail).toMatchObject({
      run_id: 17,
      attempt: 2,
      total_count: "invalid",
      page_length: "unavailable",
    });
    expect(message).not.toContain("Bearer");
    expect(message.length).toBeLessThan(1800);
  });

for (const [label, malformed] of [
  ["null", null],
  ["missing", undefined],
  ["boolean", false],
  ["number", 19],
  ["string", "Bearer fictional-odysseus-secret"],
  ["array", []],
  ["array with valid job fields", Object.assign([], job)],
] as const)
  test(`matching-count job shape refusal diagnoses ${label} before dereferencing`, async () => {
    const message = await refusal({ total_count: 2, jobs: [job, malformed] });
    expect(message).toStartWith("Incomplete or failed selected job inventory: ");
    const detail = JSON.parse(message.split("inventory: ")[1]!);
    expect(detail).toMatchObject({
      run_id: 17,
      attempt: 2,
      total_count: 2,
      page_length: 2,
      predicates: [],
    });
    expect(detail.offending).toHaveLength(1);
    expect(detail.offending[0]).toMatchObject({
      index: 1,
      predicates: [
        "job is not an object",
        "job.id is not a safe integer",
        "job.run_id differs from run.id",
        "job.head_sha differs from candidate.head",
        "job.status is not completed",
        "job.conclusion is not success/skipped",
      ],
      job: {
        id: "invalid",
        name: "unrecognized",
        status: "unrecognized",
        conclusion: "unrecognized",
        run_id: "invalid",
        head_sha: "invalid",
      },
    });
    expect(message).not.toContain("Bearer");
    expect(message.length).toBeLessThan(1800);
  });

/** A ready confirmation as the merge path reads it: the aggregate's receipts plus the run's actual job inventory. */
type Repeated = { published?: unknown; ran: readonly (number | string)[]; conclusion?: string };
type BuildOverride = { conclusion?: string; omit?: boolean; duplicate?: boolean };
type ConfirmationOptions = {
  selected?: readonly string[];
  build?: BuildOverride;
  /** The job names a selected `runtime_host` ran; by default one per native proof (#5808). */
  runtimeHost?: readonly string[];
};
async function confirmationOutcome(
  published: unknown,
  ran: readonly number[],
  repeated?: Repeated,
  browser?: Repeated,
  options: ConfirmationOptions = {},
): Promise<string> {
  // Every hosted proof job, so a category added later (determinism, #4109) is part of the inventory.
  const categories: readonly string[] = PROOF_JOBS;
  // `repeated` selects the determinism job and `browser` the browser repetition job: each with its
  // published partition set and the partitions that really ran (#4117, #4163).
  const matrices: Record<string, Repeated | undefined> = {
    determinism: repeated,
    browser_determinism: browser,
  };
  const baseSelected = options.selected ?? ["verify", "pack", "unit"];
  const isSelected = (name: string) => baseSelected.includes(name) || matrices[name] !== undefined;
  const encoded = (value: unknown) =>
    typeof value === "string" || value === null ? value : JSON.stringify(value);
  const checkout = {
    sha: "d".repeat(40),
    tree: "e".repeat(40),
    parents: [candidate.base, candidate.head],
  };
  const selected = {
    selections: Object.fromEntries(categories.map((name) => [name, String(isSelected(name))])),
    results: Object.fromEntries(
      categories.map((name) => [name, isSelected(name) ? "success" : "skipped"]),
    ),
    retained: [],
    unitShards: encoded(published),
    ...(repeated && "published" in repeated
      ? { determinismShards: encoded(repeated.published) }
      : {}),
    ...(browser && "published" in browser
      ? { browserDeterminismShards: encoded(browser.published) }
      : {}),
  };
  let id = 100;
  const entry = (name: string, conclusion = "success") => ({ ...job, id: id++, name, conclusion });
  const buildSelected = BUILD_CONSUMERS.some(isSelected);
  const buildConclusion = options.build?.conclusion ?? (buildSelected ? "success" : "skipped");
  const buildEntries = options.build?.omit
    ? []
    : options.build?.duplicate
      ? [entry("build", buildConclusion), entry("build", buildConclusion)]
      : [entry("build", buildConclusion)];
  const jobs = [
    entry("changeset"),
    entry("proof"),
    ...buildEntries,
    ...categories.flatMap((name) =>
      name === "unit"
        ? isSelected(name)
          ? ran.map((shard) => entry(`unit (${shard})`))
          : [entry(name, "skipped")]
        : matrices[name]
          ? matrices[name]!.ran.map((shard) =>
              entry(
                typeof shard === "number" ? `${name} (${shard})` : shard,
                matrices[name]!.conclusion,
              ),
            )
          : isSelected(name) && (name === "browser" || name === "layout")
            ? shardNumbers(name).map((shard) => entry(`${name} (${shard})`))
            : isSelected(name) && name === "runtime_host"
              ? (options.runtimeHost ?? runtimeHostParts().map((part) => `${name} (${part})`)).map(
                  (part) => entry(part),
                )
              : [entry(name, isSelected(name) ? "success" : "skipped")],
    ),
  ];
  const actual = `[command]/usr/bin/git log -1 --format=%H\n2026-07-12T00:00:00Z ${checkout.sha}\n`;
  const proofLog =
    actual +
    `BRAIN_CANDIDATE_RECEIPT ${JSON.stringify({ event: "ready_for_review", head: candidate.head, base: candidate.base, checkout })}\n` +
    `BRAIN_SELECTED_PROOF_RECEIPT ${JSON.stringify(selected)}\nAll selected hosted proof passed; remaining skips are planner-intended.\n`;
  const api: API = {
    async json(path) {
      if (path === "actions/runs/17/attempts/2/jobs?per_page=100")
        return { total_count: jobs.length, jobs };
      return {
        workflow_runs: [
          {
            id: 17,
            run_attempt: 2,
            event: "pull_request",
            head_sha: candidate.head,
            repository: { html_url: candidate.repository },
            head_repository: { html_url: candidate.repository },
            pull_requests: [{ number: candidate.pr }],
            status: "completed",
            conclusion: "success",
          },
        ],
      };
    },
    async log(jobId) {
      return jobId === jobs[1]!.id ? proofLog : actual;
    },
  };
  // Reaching the checkout fetch means the inventory, partition and per-job checkout guards all accepted the run.
  try {
    await verifyIntegrationProof("unused", "odysseus/brain-kit", candidate, api, (sha) => {
      throw new Error(`ACCEPTED_INVENTORY ${sha}`);
    });
  } catch (error) {
    return (error as Error).message;
  }
  return "verified without fetching the checkout";
}

test("the merge path accepts a confirmation only with exactly its planned unit partitions (#4108)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const differs = "Actual selected job inventory differs from the validated selection",
    identity = "Missing actual unit partition identity";
  expect(await confirmationOutcome(eight, eight), "EIGHT_PLANNED_EIGHT_RAN").toBe(accepted);
  // A narrow inventory plans fewer partitions; the same exactness holds.
  expect(await confirmationOutcome([1, 2, 3], [1, 2, 3]), "THREE_PLANNED_THREE_RAN").toBe(accepted);
  expect(await confirmationOutcome(eight, eight.slice(0, 7)), "DROPPED_LAST_PARTITION").toBe(
    differs,
  );
  expect(await confirmationOutcome(eight, [1, 2, 3, 5, 6, 7, 8]), "DROPPED_MIDDLE_PARTITION").toBe(
    differs,
  );
  expect(await confirmationOutcome(eight, [...eight, 8]), "DUPLICATE_PARTITION").toBe(differs);
  expect(await confirmationOutcome(eight.slice(0, 4), eight), "RAN_MORE_THAN_PLANNED").toBe(
    differs,
  );
  expect(await confirmationOutcome([...eight, 9], [...eight, 9]), "ABOVE_CONFIRMATION_CAP").toBe(
    identity,
  );
  expect(await confirmationOutcome([1, 2, 4, 3, 5, 6, 7, 8], eight), "REORDERED_PLAN").toBe(
    identity,
  );
  expect(
    await confirmationOutcome([2, 3, 4, 5, 6, 7, 8], [2, 3, 4, 5, 6, 7, 8]),
    "PLAN_WITHOUT_FIRST",
  ).toBe(identity);
  expect(await confirmationOutcome([], []), "EMPTY_PLAN").toBe(identity);
  expect(await confirmationOutcome(null, eight), "MISSING_PLAN").toBe(identity);
});

test("the merge path accepts selected native host proof only as one job per native proof (#5808)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`,
    differs = "Actual selected job inventory differs from the validated selection";
  const parts = runtimeHostParts().map((part) => `runtime_host (${part})`);
  expect(parts, "ONE_JOB_PER_NATIVE_PROOF").toEqual([
    "runtime_host (1)",
    "runtime_host (2)",
    "runtime_host (3)",
  ]);
  const outcome = (ran?: readonly string[]) =>
    confirmationOutcome(eight, eight, undefined, undefined, {
      selected: ["verify", "pack", "unit", "runtime_host"],
      runtimeHost: ran,
    });
  expect(await outcome(), "EVERY_PART_RAN").toBe(accepted);
  expect(await outcome(["runtime_host"]), "FORMER_SINGLE_JOB").toBe(differs);
  expect(await outcome(parts.slice(0, 2)), "DROPPED_PART").toBe(differs);
  expect(await outcome([...parts, parts[2]!]), "DUPLICATE_PART").toBe(differs);
  expect(await outcome([...parts, "runtime_host (4)"]), "EXTRA_PART").toBe(differs);
  expect(await outcome([...parts, "runtime_host"]), "PARTS_AND_SINGLE_JOB").toBe(differs);
});

test("the merge path accepts a confirmation only with exactly its planned browser repetition partitions (#4163)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    three = [1, 2, 3],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const differs = "Actual selected job inventory differs from the validated selection",
    identity = "Missing actual browser_determinism partition identity";
  const outcome = (published: unknown, ran: readonly (number | string)[]) =>
    confirmationOutcome(eight, eight, undefined, { published, ran });
  expect(await outcome([1], [1]), "ONE_PLANNED_ONE_RAN").toBe(accepted);
  expect(await outcome(three, three), "THREE_PLANNED_THREE_RAN").toBe(accepted);
  expect(await outcome(three, [1, 2]), "DROPPED_LAST_PARTITION").toBe(differs);
  expect(await outcome(three, [1, 3]), "DROPPED_MIDDLE_PARTITION").toBe(differs);
  expect(await outcome(three, [...three, 3]), "DUPLICATE_PARTITION").toBe(differs);
  expect(await outcome([1, 2], three), "RAN_MORE_THAN_PLANNED").toBe(differs);
  // An unpartitioned job, or the Bun gate's partitions under this job's selection, is no planned partition.
  expect(await outcome([1], ["browser_determinism"]), "UNPARTITIONED_JOB_NAME").toBe(differs);
  expect(await outcome([1], ["determinism (1)"]), "ANOTHER_JOBS_PARTITION").toBe(differs);
  const limit = Array.from({ length: BROWSER_DETERMINISM_PARTITIONS.max }, (_, index) => index + 1);
  expect(await outcome(limit, limit), "THE_MAXIMUM_IS_ACCEPTED").toBe(accepted);
  expect(
    await outcome([...limit, limit.length + 1], [...limit, limit.length + 1]),
    "ABOVE_THE_MAXIMUM",
  ).toBe(identity);
  expect(await outcome([2, 1], [1, 2]), "REORDERED_PLAN").toBe(identity);
  expect(await outcome([], []), "EMPTY_PLAN").toBe(identity);
  expect(await outcome(null, [1]), "NULL_PLAN").toBe(identity);
  expect(
    await confirmationOutcome(eight, eight, undefined, { ran: [1] }),
    "RECEIPT_WITHOUT_THE_SET",
  ).toBe(identity);
  expect(
    await confirmationOutcome(eight, eight, undefined, {
      published: [1, 2],
      ran: [1, 2],
      conclusion: "failure",
    }),
    "FAILED_PARTITION",
  ).toContain("Incomplete or failed selected job inventory");
  // Both repetition jobs at their widest, beside eight unit partitions: a complete run, inside the inventory bound.
  const widest = Array.from({ length: DETERMINISM_PARTITIONS.max }, (_, index) => index + 1);
  expect(
    MAX_UNIT_PARTITIONS + widest.length + limit.length + 2,
    "THE_WIDEST_CONFIRMATION_FITS",
  ).toBeLessThanOrEqual(MAX_RUN_JOBS);
  expect(
    await confirmationOutcome(
      eight,
      eight,
      { published: widest, ran: widest },
      { published: limit, ran: limit },
    ),
    "WIDEST_CONFIRMATION_ACCEPTED",
  ).toBe(accepted);
});

test("the merge path accepts a confirmation only with exactly its planned determinism partitions (#4117)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    nine = [...eight, 9],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const differs = "Actual selected job inventory differs from the validated selection",
    identity = "Missing actual determinism partition identity";
  const outcome = (published: unknown, ran: readonly (number | string)[]) =>
    confirmationOutcome(eight, eight, { published, ran });
  // An unsplit selection is one partition; the largest observed selection plans nine.
  expect(await outcome([1], [1]), "ONE_PLANNED_ONE_RAN").toBe(accepted);
  expect(await outcome(nine, nine), "NINE_PLANNED_NINE_RAN").toBe(accepted);
  expect(await outcome(nine, nine.slice(0, 8)), "DROPPED_LAST_PARTITION").toBe(differs);
  expect(await outcome(nine, [1, 2, 3, 5, 6, 7, 8, 9]), "DROPPED_MIDDLE_PARTITION").toBe(differs);
  expect(await outcome(nine, [...nine, 9]), "DUPLICATE_PARTITION").toBe(differs);
  expect(await outcome([1, 2], [1, 2, 3]), "RAN_MORE_THAN_PLANNED").toBe(differs);
  // The job as it was before the matrix: its one name is no planned partition.
  expect(await outcome([1], ["determinism"]), "UNPARTITIONED_JOB_NAME").toBe(differs);
  const limit = Array.from({ length: DETERMINISM_PARTITIONS.max }, (_, index) => index + 1);
  expect(await outcome(limit, limit), "THE_MAXIMUM_IS_ACCEPTED").toBe(accepted);
  expect(
    await outcome([...limit, limit.length + 1], [...limit, limit.length + 1]),
    "ABOVE_THE_MAXIMUM",
  ).toBe(identity);
  expect(await outcome([2, 1], [1, 2]), "REORDERED_PLAN").toBe(identity);
  expect(await outcome([2, 3], [2, 3]), "PLAN_WITHOUT_FIRST").toBe(identity);
  expect(await outcome([], []), "EMPTY_PLAN").toBe(identity);
  expect(await outcome(null, [1]), "NULL_PLAN").toBe(identity);
  expect(await confirmationOutcome(eight, eight, { ran: [1] }), "RECEIPT_WITHOUT_THE_SET").toBe(
    identity,
  );
  // A failed partition never reaches the partition check: the inventory itself is refused.
  expect(
    await confirmationOutcome(eight, eight, {
      published: [1, 2],
      ran: [1, 2],
      conclusion: "failure",
    }),
    "FAILED_PARTITION",
  ).toContain("Incomplete or failed selected job inventory");
  // Unselected, the job is one intentional skip and no partition set is read.
  expect(await confirmationOutcome(eight, eight), "UNSELECTED_SKIPS_ONCE").toBe(accepted);
});

test("refusal diagnostics name every partition a confirmation can plan", async () => {
  const repeated = await refusal({
    total_count: 2,
    jobs: [
      job,
      { ...job, id: 21, name: `determinism (${DETERMINISM_PARTITIONS.max})`, status: "queued" },
    ],
  });
  expect(JSON.parse(repeated.split("inventory: ")[1]!).offending[0].job.name).toBe(
    `determinism (${DETERMINISM_PARTITIONS.max})`,
  );
  const message = await refusal({
    total_count: 2,
    jobs: [job, { ...job, id: 20, name: "unit (8)", status: "queued" }],
  });
  expect(JSON.parse(message.split("inventory: ")[1]!).offending[0].job.name).toBe("unit (8)");
  const buildFailed = await refusal({
    total_count: 2,
    jobs: [job, { ...job, id: 22, name: "build", conclusion: "failure" }],
  });
  expect(JSON.parse(buildFailed.split("inventory: ")[1]!).offending[0].job.name).toBe("build");
});

test("confirmations selecting a build consumer accept build:success and refuse skipped, missing or duplicate build (#5371)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const differs = "Actual selected job inventory differs from the validated selection";
  for (const consumer of ["pack", "browser", "layout", "endurance"] as const) {
    const selected = ["verify", "unit", consumer];
    expect(
      await confirmationOutcome(eight, eight, undefined, undefined, { selected }),
      `${consumer}:BUILD_SUCCESS`,
    ).toBe(accepted);
    expect(
      await confirmationOutcome(eight, eight, undefined, undefined, {
        selected,
        build: { conclusion: "skipped" },
      }),
      `${consumer}:BUILD_SKIPPED`,
    ).toBe(differs);
    expect(
      await confirmationOutcome(eight, eight, undefined, undefined, {
        selected,
        build: { omit: true },
      }),
      `${consumer}:BUILD_MISSING`,
    ).toBe(differs);
    expect(
      await confirmationOutcome(eight, eight, undefined, undefined, {
        selected,
        build: { duplicate: true },
      }),
      `${consumer}:BUILD_DUPLICATE`,
    ).toBe(differs);
  }
  const browserOnly = { published: [1, 2], ran: [1, 2] };
  expect(
    await confirmationOutcome(eight, eight, undefined, browserOnly, {
      selected: ["verify", "unit"],
    }),
    "browser_determinism:BUILD_SUCCESS",
  ).toBe(accepted);
  expect(
    await confirmationOutcome(eight, eight, undefined, browserOnly, {
      selected: ["verify", "unit"],
      build: { conclusion: "skipped" },
    }),
    "browser_determinism:BUILD_SKIPPED",
  ).toBe(differs);
  expect(
    await confirmationOutcome(eight, eight, undefined, browserOnly, {
      selected: ["verify", "unit"],
      build: { omit: true },
    }),
    "browser_determinism:BUILD_MISSING",
  ).toBe(differs);
  expect(
    await confirmationOutcome(eight, eight, undefined, browserOnly, {
      selected: ["verify", "unit"],
      build: { duplicate: true },
    }),
    "browser_determinism:BUILD_DUPLICATE",
  ).toBe(differs);
});

test("confirmations with no build consumer accept build:skipped and refuse build:success or missing build (#5371)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8],
    accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const differs = "Actual selected job inventory differs from the validated selection";
  const noConsumer = { selected: ["verify", "unit"] as const };
  expect(
    await confirmationOutcome(eight, eight, undefined, undefined, noConsumer),
    "NO_CONSUMER:BUILD_SKIPPED",
  ).toBe(accepted);
  expect(
    await confirmationOutcome(eight, eight, undefined, undefined, {
      ...noConsumer,
      build: { conclusion: "success" },
    }),
    "NO_CONSUMER:BUILD_SUCCESS",
  ).toBe(differs);
  expect(
    await confirmationOutcome(eight, eight, undefined, undefined, {
      ...noConsumer,
      build: { omit: true },
    }),
    "NO_CONSUMER:BUILD_MISSING",
  ).toBe(differs);
});

test("a failed build job is refused as an incomplete or failed inventory (#5371)", async () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8];
  const failed = await confirmationOutcome(eight, eight, undefined, undefined, {
    selected: ["verify", "unit", "pack"],
    build: { conclusion: "failure" },
  });
  expect(failed, "BUILD_FAILED_INVENTORY").toContain("Incomplete or failed selected job inventory");
  expect(
    JSON.parse(failed.split("inventory: ")[1]!).offending[0].job.name,
    "BUILD_FAILED_NAMED",
  ).toBe("build");
});

test("the widest confirmation including build fits inside MAX_RUN_JOBS (#5371)", async () => {
  const accepted = `ACCEPTED_INVENTORY ${"d".repeat(40)}`;
  const maxUnit = Array.from({ length: MAX_UNIT_PARTITIONS }, (_, index) => index + 1);
  const maxDet = Array.from({ length: DETERMINISM_PARTITIONS.max }, (_, index) => index + 1);
  const maxBrowserDet = Array.from(
    { length: BROWSER_DETERMINISM_PARTITIONS.max },
    (_, index) => index + 1,
  );
  const widestCount =
    HANDLED_WORKFLOW_JOBS.length +
    maxUnit.length +
    PROOF_SHARDS.browser +
    PROOF_SHARDS.layout +
    runtimeHostParts().length +
    maxDet.length +
    maxBrowserDet.length +
    PROOF_JOBS.filter(
      (name) =>
        ![
          "unit",
          "browser",
          "layout",
          "runtime_host",
          "determinism",
          "browser_determinism",
        ].includes(name),
    ).length;
  expect(widestCount, "WIDEST_CONFIRMATION_MATCHES_MAX_RUN_JOBS").toBe(MAX_RUN_JOBS);
  expect(
    await confirmationOutcome(
      maxUnit,
      maxUnit,
      { published: maxDet, ran: maxDet },
      { published: maxBrowserDet, ran: maxBrowserDet },
      { selected: PROOF_JOBS },
    ),
    "WIDEST_CONFIRMATION_WITH_BUILD_ACCEPTED",
  ).toBe(accepted);
});

test("every job in .github/workflows/ci.yml is accounted for by verifyIntegrationProof (#5371)", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { if?: string }>;
  };
  const ciJobs = Object.keys(workflow.jobs).sort();
  const accounted = [...new Set([...HANDLED_WORKFLOW_JOBS, ...PROOF_JOBS])].sort();
  expect(ciJobs, "CI_YML_JOBS_MATCH_VERIFIER").toEqual(accounted);
  const buildIf = workflow.jobs.build?.if ?? "";
  const consumersInCi = [...buildIf.matchAll(/needs\.changeset\.outputs\.([a-z_]+)\s*==\s*'true'/g)]
    .map((match) => match[1])
    .sort();
  expect(consumersInCi, "BUILD_CONSUMERS_MATCH_CI_YML").toEqual([...BUILD_CONSUMERS].sort());
});
