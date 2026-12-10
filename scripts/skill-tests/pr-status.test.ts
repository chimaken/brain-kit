import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gh } from "../github/issue-queue";
import { failingLines, main, summarizeChecks } from "../github/pr-status";
import { RECEIPT_START } from "../checks/check-receipt";
import { reviewComment, REVIEW_START } from "../merge/review-receipt";
import { EXPECTED_FAILURE_PREFIX } from "../expected-failure-log";

const REPO = "schlessera/brain-kit";
const HEAD = "a".repeat(40),
  BASE = "b".repeat(40),
  OLD_BASE = "c".repeat(40),
  MERGE = "d".repeat(40);
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (name: string, status: string, conclusion: string | null) => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
});

describe("reading a head's checks", () => {
  test("passed, skipped, pending and failed are counted apart, and failures are named", () => {
    const summary = summarizeChecks([
      run("lint", "COMPLETED", "SUCCESS"),
      run("pack", "COMPLETED", "SKIPPED"),
      run("unit (1)", "IN_PROGRESS", null),
      run("layout", "COMPLETED", "FAILURE"),
      run("browser", "COMPLETED", "CANCELLED"),
      { __typename: "StatusContext", context: "deploy", state: "PENDING" },
    ]);
    expect(summary).toEqual({
      total: 6,
      passed: 1,
      skipped: 1,
      pending: ["unit (1)", "deploy"],
      failed: [
        { name: "layout", conclusion: "failure" },
        { name: "browser", conclusion: "cancelled" },
      ],
      proof: "absent",
    });
  });

  test("no rows is not green", () => {
    expect(summarizeChecks([])).toMatchObject({ total: 0, passed: 0, proof: "absent" });
  });

  test.each([
    ["SUCCESS", "COMPLETED", "passed"],
    ["FAILURE", "COMPLETED", "failed"],
    [null, "QUEUED", "pending"],
    // A skipped or cancelled proof proves nothing.
    ["SKIPPED", "COMPLETED", "failed"],
    ["CANCELLED", "COMPLETED", "failed"],
  ] as const)("a proof check that ended %s is %s", (conclusion, status, expected) => {
    expect(summarizeChecks([run("proof", status, conclusion)]).proof).toBe(expected);
  });
});

describe("reading a job log", () => {
  const log = [
    "2026-07-12T09:00:00.0000000Z \u001b[32m(pass)\u001b[0m the ship > counts the oars [0.12ms]",
    "2026-07-12T09:00:01.0000000Z \u001b[31m(fail)\u001b[0m the ship > reefs the sail [4.01ms]",
    "2026-07-12T09:00:01.1000000Z error: expect(received).toBe(expected)",
    "2026-07-12T09:00:02.0000000Z 412 pass",
    "2026-07-12T09:00:03.0000000Z ##[error]Process completed with exit code 1.",
  ].join("\n");

  test("only failing lines are kept, without timestamps or colour", () => {
    expect(failingLines(log)).toEqual([
      "(fail) the ship > reefs the sail [4.01ms]",
      "error: expect(received).toBe(expected)",
      "##[error]Process completed with exit code 1.",
    ]);
  });

  test("a deliberate expected-failure control's lines are left out, and counted", () => {
    // #2921: runtime_host's retained-namespace control fails by design in every
    // run, green or red; its lines were read as the job's failure six times.
    const control = [
      "2026-07-12T09:00:00.0000000Z Verifying the deliberately retained index namespace reproduces the expected failure.",
      `2026-07-12T09:00:01.0000000Z ${EXPECTED_FAILURE_PREFIX}{"kind": "command", "code": 1, "stderr": "error: NATIVE_AUTOMATIC_INDEX_COMPLETED: AbortError"}`,
      `2026-07-12T09:00:01.1000000Z ${EXPECTED_FAILURE_PREFIX}\u001b[31merror\u001b[0m: Native hosted proof failed (1); inspect run-pi-uid0-Ithaca.`,
      "2026-07-12T09:00:02.0000000Z Verified expected automatic-index failure, namespace correlation and owned cleanup; all four healthy cells remain qualified.",
      "2026-07-12T09:00:03.0000000Z error: Identity fixture mutation anchor changed",
      "2026-07-12T09:00:03.1000000Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    expect(failingLines(control)).toEqual([
      "error: Identity fixture mutation anchor changed",
      "##[error]Process completed with exit code 1.",
      "(2 lines of a deliberate expected-failure control left out)",
    ]);
  });

  test("what a command printed after the runner stopped it is left out, and counted (#5043)", () => {
    const receipt = (value: Record<string, unknown>) =>
      `BRAIN_CHECK_COMMAND ${JSON.stringify({ at: "2026-07-12T09:00:40.000Z", ...value })}`;
    const stopped = [
      `2026-07-12T09:00:40.0000000Z \u001b[31m(fail)\u001b[0m the ship > reefs the sail [4.01ms]`,
      `2026-07-12T09:00:40.1000000Z ${receipt({ event: "finish", id: "b", name: "complete unit worker 2/2", exitCode: 1, signal: null })}`,
      `2026-07-12T09:00:40.1010000Z ${receipt({ event: "stop", id: "a", name: "complete unit worker 1/2", failed: "complete unit worker 2/2", signal: "SIGTERM" })}`,
      "2026-07-12T09:00:40.1500000Z error: goto: Target page, context or browser has been closed",
      "2026-07-12T09:00:40.1510000Z \u001b[31m(fail)\u001b[0m drafts > 900 desktop [7577.00ms]",
      "2026-07-12T09:00:40.1550000Z \u001b[31m(fail)\u001b[0m drafts > 1440 desktop [4.00ms]",
      `2026-07-12T09:00:41.2000000Z ${receipt({ event: "interrupted", id: "a", name: "complete unit worker 1/2", exitCode: null, signal: "SIGKILL" })}`,
      "2026-07-12T09:00:41.3000000Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    expect(failingLines(stopped)).toEqual([
      "(fail) the ship > reefs the sail [4.01ms]",
      "##[error]Process completed with exit code 1.",
      "(3 failing lines printed by a command the runner had stopped left out: fallout of the stop)",
    ]);
  });

  test("a long failure is cut, and says by how much", () => {
    const many = Array.from({ length: 12 }, (_, index) => `(fail) case ${index}`).join("\n");
    expect(failingLines(many, 10)).toEqual([
      ...Array.from({ length: 10 }, (_, index) => `(fail) case ${index}`),
      "(+2 more failing lines)",
    ]);
  });
});

/**
 * Answers the `gh` calls of one pull request that changes the files in
 * `changed`; `overrides` replaces single answers. It caps the two file lists
 * where GitHub does: `gh pr view --json files` returns the first 100, and
 * `pulls/<n>/files` returns the first 3000, one page of 30 unless the call
 * asks for more per page and for every page.
 */
type Changed = string | { path: string; previous: string };
function github(
  overrides: Record<string, { code?: number; stdout: string }> = {},
  changed: readonly Changed[] = ["packages/ithaca/tests/oars.test.ts", "docs/voyage.md"],
): Gh {
  const view: Record<string, unknown> = {
    state: "OPEN",
    isDraft: false,
    headRefOid: HEAD,
    baseRefName: "main",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    body: `Refs #12\n\n${RECEIPT_START}\n{}\n`,
    files: changed
      .slice(0, 100)
      .map((file) => ({ path: typeof file === "string" ? file : file.path })),
    changedFiles: changed.length,
    statusCheckRollup: [
      run("proof", "COMPLETED", "SUCCESS"),
      run("unit (1)", "COMPLETED", "SUCCESS"),
    ],
  };
  const answers: Record<string, { code?: number; stdout: string }> = {
    "run list": {
      stdout: JSON.stringify([
        {
          databaseId: 7,
          workflowName: "CI",
          event: "pull_request",
          attempt: 1,
          status: "completed",
          conclusion: "failure",
        },
      ]),
    },
    [`repos/${REPO}/git/ref/heads/main`]: { stdout: `${BASE}\n` },
    [`repos/${REPO}/git/ref/pull/42/merge`]: { stdout: `${MERGE}\n` },
    [`repos/${REPO}/issues/42/comments`]: {
      stdout: `${JSON.stringify("Odysseus builds a raft.")}\n`,
    },
    [`repos/${REPO}/git/commits/${MERGE}`]: { stdout: JSON.stringify([BASE, HEAD]) },
    [`repos/${REPO}/compare/${OLD_BASE}...${BASE}`]: {
      stdout: JSON.stringify(["packages/ithaca/tests/oars.test.ts", "packages/pylos/src/sands.ts"]),
    },
    "run view": {
      stdout: JSON.stringify({
        jobs: [
          {
            databaseId: 70,
            name: "unit (1)",
            conclusion: "failure",
            steps: [
              { name: "Set up", conclusion: "success" },
              { name: "Run unit proof", conclusion: "failure" },
            ],
          },
          { databaseId: 71, name: "lint", conclusion: "success", steps: [] },
          { databaseId: 72, name: "layout", conclusion: "failure", steps: [] },
        ],
      }),
    },
    [`repos/${REPO}/actions/jobs/70/logs`]: {
      stdout: "2026-07-12T09:00:01.0000000Z (fail) the ship > reefs the sail\nall quiet\n",
    },
    [`repos/${REPO}/actions/jobs/72/logs`]: { code: 1, stdout: "" },
    ...overrides,
  };
  return (args) => {
    const [key = "", query = ""] =
      args[0] === "api"
        ? args.find((arg) => arg.startsWith("repos/"))!.split("?")
        : [`${args[0]} ${args[1]}`];
    let answer = answers[key];
    // Like `gh`, the view holds only the fields the call names.
    if (!answer && key === "pr view")
      answer = {
        stdout: JSON.stringify(
          Object.fromEntries(
            args[args.indexOf("--json") + 1]!.split(",").map((field) => [field, view[field]]),
          ),
        ),
      };
    if (!answer && key === `repos/${REPO}/pulls/42/files`) {
      const listed = changed.slice(0, 3000),
        page = Math.min(Number(new URLSearchParams(query).get("per_page") ?? 30), 100);
      // Like `gh`, each entry prints as the call's `--jq` selects: its `filename` alone, or with the `previous_filename` a rename has.
      const jq = args[args.indexOf("--jq") + 1],
        entry = (file: Changed) =>
          typeof file === "string"
            ? { filename: file }
            : { filename: file.path, previous_filename: file.previous };
      const select =
        jq === ".[] | .filename | tojson"
          ? (file: Changed) => entry(file).filename
          : jq === ".[] | [.filename, (.previous_filename // empty)] | tojson"
            ? (file: Changed) => Object.values(entry(file))
            : undefined;
      if (!select) throw Error(`the fake does not know the --jq program ${jq}`);
      answer = {
        stdout: (args.includes("--paginate") ? listed : listed.slice(0, page))
          .map((file) => JSON.stringify(select(file)))
          .join("\n"),
      };
    }
    return answer
      ? {
          code: answer.code ?? 0,
          stdout: answer.stdout,
          stderr: answer.code ? "gh: Not Found (HTTP 404)" : "",
        }
      : { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}
async function status(gh: Gh, ...argv: string[]) {
  const out: string[] = [];
  const code = await main(["42", ...argv], { gh, out: (text) => out.push(text) });
  return { code, lines: out.length, json: JSON.parse(out.join("\n")) };
}

describe("one pull request's state", () => {
  test("the head, the live base, the merge commit's parents, the receipt and the proof come back in one line", async () => {
    const result = await status(github());
    expect([result.code, result.lines]).toEqual([0, 1]);
    expect(result.json).toEqual({
      pr: 42,
      state: "OPEN",
      draft: false,
      head: HEAD,
      baseRef: "main",
      liveBase: BASE,
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      review: null,
      mergeRef: { sha: MERGE, parents: [BASE, HEAD], current: true },
      receipt: true,
      reviewRecord: null,
      proof: "passed",
      checks: { total: 2, passed: 2, skipped: 0, pending: [], failed: [] },
      runs: [
        {
          id: 7,
          workflow: "CI",
          event: "pull_request",
          attempt: 1,
          status: "completed",
          conclusion: "failure",
        },
      ],
    });
  });

  test("the newest recorded review is summarized, and an unreadable one is reported, not hidden", async () => {
    const comments = (...bodies: string[]) => ({
      [`repos/${REPO}/issues/42/comments`]: {
        stdout: bodies.map((body) => JSON.stringify(body)).join("\n"),
      },
    });
    const review = (head: string, findings: Array<{ summary: string }> = []) =>
      reviewComment({
        version: 1,
        kind: "brain-review-receipt",
        pr: 42,
        head,
        base: BASE,
        reviewer: "agent",
        outcome: findings.length ? "findings" : "no-findings",
        findings,
      });
    const newest = await status(
      github(
        comments(
          review(OLD_BASE),
          "A later remark.",
          review(HEAD, [{ summary: "The mast is not lashed." }]),
        ),
      ),
    );
    expect(newest.json.reviewRecord).toEqual({
      head: HEAD,
      reviewer: "agent",
      findings: 1,
      undisposed: 1,
    });
    const broken = await status(github(comments(review(HEAD), `${REVIEW_START}\nno block end`)));
    expect(broken.json.reviewRecord).toEqual({ unreadable: "Unterminated review record block" });
  });

  test("a merge commit that still has the old base as its parent is not current", async () => {
    const stale = await status(
      github({
        [`repos/${REPO}/git/commits/${MERGE}`]: { stdout: JSON.stringify([OLD_BASE, HEAD]) },
      }),
    );
    expect(stale.json.mergeRef).toEqual({ sha: MERGE, parents: [OLD_BASE, HEAD], current: false });
  });

  test("a pull request with no merge commit, for example a conflicted one, reports none", async () => {
    expect(
      (await status(github({ [`repos/${REPO}/git/ref/pull/42/merge`]: { code: 1, stdout: "" } })))
        .json.mergeRef,
    ).toBeNull();
  });

  test("an unchanged head and base pass the recheck", async () => {
    const result = await status(github(), "--expect-head", HEAD, "--expect-base", BASE);
    expect([result.code, result.json.unchanged, result.json.baseGained]).toEqual([
      0,
      { head: true, base: true },
      undefined,
    ]);
  });

  test("a moved base fails the recheck and names what it gained and what overlaps this pull request", async () => {
    const result = await status(github(), "--expect-head", HEAD, "--expect-base", OLD_BASE);
    expect([result.code, result.json.unchanged]).toEqual([1, { head: true, base: false }]);
    expect(result.json.baseGained).toEqual({
      files: 2,
      overlapsThisPr: ["packages/ithaca/tests/oars.test.ts"],
    });
  });

  // #4114: `gh pr view --json files` returns the first 100 files, so an overlap past them read as none.
  test("a moved base's overlap is named when it lies past the first hundred files the pull request changes", async () => {
    const changed = [
      ...Array.from({ length: 149 }, (_, index) => `packages/ithaca/src/oar-${index}.ts`),
      "packages/pylos/src/sands.ts",
    ];
    const result = await status(github({}, changed), "--expect-base", OLD_BASE);
    expect(result.json.baseGained).toEqual({
      files: 2,
      overlapsThisPr: ["packages/pylos/src/sands.ts"],
    });
  });

  // #4152: both of GitHub's file lists name a renamed file by its new path, so a base that changed the old one read as no overlap.
  test("a moved base's change to a path the pull request renames away from is named as an overlap", async () => {
    const changed = [
      "docs/voyage.md",
      { path: "packages/pylos/src/shore.ts", previous: "packages/pylos/src/sands.ts" },
    ];
    const result = await status(github({}, changed), "--expect-base", OLD_BASE);
    expect(result.json.baseGained).toEqual({
      files: 2,
      overlapsThisPr: ["packages/pylos/src/sands.ts"],
    });
  });

  test("a rename's two paths count as one file read, so a cut list still says that it is incomplete", async () => {
    // 3001 files, of which GitHub lists 3000; one listed file is a rename, so the list holds 3001 paths.
    const changed = [
      { path: "packages/pylos/src/shore.ts", previous: "packages/pylos/src/sands.ts" },
      ...Array.from({ length: 3000 }, (_, index) => `packages/ithaca/src/oar-${index}.ts`),
    ];
    const result = await status(github({}, changed), "--expect-base", OLD_BASE);
    expect(result.json.baseGained).toEqual({
      files: 2,
      overlapsThisPr: ["packages/pylos/src/sands.ts"],
      overlapIncomplete: ["read 3000 of the 3001 files this pull request changes"],
    });
  });

  test("an overlap list read from fewer files than the pull request changes says that it is incomplete", async () => {
    // The pull request's file list ends at 3000 files; the overlapping file is the 3001st.
    const changed = [
      ...Array.from({ length: 3000 }, (_, index) => `packages/ithaca/src/oar-${index}.ts`),
      "packages/pylos/src/sands.ts",
    ];
    const result = await status(github({}, changed), "--expect-base", OLD_BASE);
    expect(result.json.baseGained).toEqual({
      files: 2,
      overlapsThisPr: [],
      overlapIncomplete: ["read 3000 of the 3001 files this pull request changes"],
    });
  });

  test("an overlap list read from a comparison at GitHub's 300-file limit says that it is incomplete", async () => {
    const gained = [
      "docs/voyage.md",
      ...Array.from({ length: 299 }, (_, index) => `packages/pylos/src/dune-${index}.ts`),
    ];
    const result = await status(
      github({
        [`repos/${REPO}/compare/${OLD_BASE}...${BASE}`]: { stdout: JSON.stringify(gained) },
      }),
      "--expect-base",
      OLD_BASE,
    );
    expect(result.json.baseGained).toEqual({
      files: 300,
      overlapsThisPr: ["docs/voyage.md"],
      overlapIncomplete: [
        "the base gained 300 files or more, and GitHub's comparison lists only the first 300",
      ],
    });
  });

  test("a moved head fails the recheck", async () => {
    expect((await status(github(), "--expect-head", "e".repeat(40))).code).toBe(1);
  });
});

describe("what failed", () => {
  test("failed jobs are named with their failed steps; logs are saved and only their failing lines printed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-pr-status-"));
    scratch.push(dir);
    const result = await status(github(), "--failures", "--logs", dir);
    expect(result.json).toEqual({
      pr: 42,
      head: HEAD,
      failedJobs: [
        {
          run: 7,
          job: 70,
          name: "unit (1)",
          failedSteps: ["Run unit proof"],
          log: join(dir, "job-70.log"),
          failing: ["(fail) the ship > reefs the sail"],
        },
        {
          run: 7,
          job: 72,
          name: "layout",
          failedSteps: [],
          failing: ["(no log: the job did not execute; read its check-run annotations)"],
        },
      ],
    });
    expect(readFileSync(join(dir, "job-70.log"), "utf8")).toContain("all quiet");
  });

  test("without --logs nothing is downloaded", async () => {
    const calls: string[][] = [];
    const gh = github();
    const result = await status((args) => {
      calls.push(args);
      return gh(args);
    }, "--failures");
    expect(
      result.json.failedJobs.map((job: { name: string; log?: string }) => [job.name, job.log]),
    ).toEqual([
      ["unit (1)", undefined],
      ["layout", undefined],
    ]);
    expect(calls.some((args) => args.join(" ").includes("/logs"))).toBe(false);
  });
});
