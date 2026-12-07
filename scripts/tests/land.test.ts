/** The server-side merge (#5259): every merge gate, writes only with the app token. */
import { expect, test } from "bun:test";
import { emptyRedMain, openRed, type RedMainRecord } from "../red-main";
import { fixProbeTitle, PROBE_RECEIPT } from "../red-main-expedite";
import { receiptBlock, type CheckReceipt } from "../check-receipt";
import { CLOSE_WAIT, fastLaneCoverage, landRequest, runLand, type LandIO } from "../land";

const REPO = "odysseus/brain-kit",
  URL = `https://github.com/${REPO}`;
const HEAD = "a".repeat(40),
  BASE = "b".repeat(40),
  SQUASH = "c".repeat(40),
  TREE = "d".repeat(40),
  PROOF_TREE = "e".repeat(40);
const NOW = Date.parse("2026-07-12T00:00:00Z");
const RECEIPT: CheckReceipt = {
  version: 1,
  kind: "brain-check-pr-receipt",
  head: HEAD,
  base: "origin/main",
  mode: "focused",
  startedAt: "2026-07-12T00:00:00Z",
  finishedAt: "2026-07-12T00:01:00Z",
  checks: [
    { name: "all lint and leakage gates", categories: ["changeset"], outcome: "passed" },
    { name: "affected fast invariants", categories: ["verify", "unit"], outcome: "passed" },
  ],
};
const run = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  run_attempt: 1,
  event: "pull_request",
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  repository: { html_url: URL },
  head_repository: { html_url: URL },
  pull_requests: [{ number: 7 }],
  ...extra,
});
const job = (name: string, conclusion: string) => ({ name, status: "completed", conclusion });

type Options = {
  env?: Record<string, string>;
  red?: boolean;
  core?: boolean;
  liveHead?: string;
  issueMilestone?: string;
  jobs?: ReturnType<typeof job>[];
  proof?: () => Promise<any>;
  review?: string | null;
  squashTree?: string;
  /** An open record of test-level failures from main run 11, for the expedited path; `category` makes it category-level. */
  fix?: "test" | "category";
  headProbe?: "success" | "failure";
  /** GitHub never closes the closing issue after the merge, as when the merging app lacks Issues write. */
  staysOpen?: boolean;
  /** The candidate changes the proof system; `qualification` and `lane` are what the lane gates answer. */
  proofSystem?: boolean;
  qualification?: string;
  laneClosed?: boolean;
  /** The merged commit's parents, when not the squash's one parent, the base. */
  parents?: readonly string[];
  /** The PR body's check:pr receipt, when not the default passing one. */
  receipt?: CheckReceipt;
};
function fixture(options: Options = {}) {
  const writes: string[][] = [],
    outs: string[] = [],
    errs: string[] = [],
    published: RedMainRecord[] = [];
  let merged = false,
    dispatched = 0,
    readied = false;
  let elapsed = NOW;
  const pull = () => ({
    state: "open",
    draft: true,
    merged,
    merge_commit_sha: merged ? SQUASH : null,
    body:
      receiptBlock(options.receipt ?? RECEIPT) +
      (options.qualification === undefined ? "" : "\n## Off-main qualification\n"),
    milestone: { title: "0.45.0" },
    head: { sha: options.liveHead ?? HEAD, repo: { full_name: REPO } },
    base: { ref: "main", sha: BASE, repo: { full_name: REPO } },
  });
  const replies: Record<string, () => unknown> = {
    "pulls/7": pull,
    "git/ref/heads/main": () => ({ object: { sha: BASE } }),
    "issues/9": () => ({
      milestone: { title: options.issueMilestone ?? "0.45.0" },
      state: merged && !options.staysOpen ? "closed" : "open",
    }),
    [`actions/workflows/contract.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]:
      () => ({ workflow_runs: [run(18)] }),
    [`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]: () => ({
      workflow_runs: [run(17), ...(readied ? [run(23)] : [])],
    }),
    "actions/runs/17/attempts/1/jobs?per_page=100": () => {
      const jobs = options.jobs ?? [
        job("changeset", "success"),
        job("verify", "success"),
        job("unit (1)", "success"),
        job("pack", "skipped"),
        job("proof", "failure"),
      ];
      return { total_count: jobs.length, jobs };
    },
    "actions/workflows/red-main-probe.yml/runs?event=workflow_dispatch&per_page=50": () => ({
      workflow_runs: [
        { id: 5 },
        ...(dispatched >= 2
          ? [
              {
                id: 61,
                run_attempt: 1,
                display_title: fixProbeTitle(11, BASE),
                status: "completed",
                conclusion: "failure",
              },
              {
                id: 62,
                run_attempt: 1,
                display_title: fixProbeTitle(11, HEAD),
                status: "completed",
                conclusion: options.headProbe ?? "success",
              },
            ]
          : []),
      ],
    }),
    "actions/runs/61/attempts/1/jobs?per_page=100": () => ({ jobs: [{ id: 610, name: "probe" }] }),
    "actions/runs/62/attempts/1/jobs?per_page=100": () => ({ jobs: [{ id: 620, name: "probe" }] }),
    "actions/runs/23/attempts/1/jobs?per_page=100": () => ({
      total_count: 2,
      jobs: [
        { id: 230, name: "changeset", status: "completed", conclusion: "success" },
        { id: 231, name: "verify", status: "completed", conclusion: "success" },
      ],
    }),
    [`git/commits/${SQUASH}`]: () => ({
      parents: (options.parents ?? [BASE]).map((sha) => ({ sha })),
      tree: { sha: options.squashTree ?? (options.core ? PROOF_TREE : TREE) },
    }),
  };
  let redMain: RedMainRecord = options.fix
    ? openRed(
        emptyRedMain(),
        {
          firstBad: BASE,
          run: 11,
          failures: [
            {
              test: options.fix === "test" ? "tests/raft.test.ts" : null,
              category: "unit",
              verdict: "real",
              reasons: ["in-affected-closure"],
              run: 11,
              sha: BASE,
            },
          ],
        },
        NOW,
      )
    : options.red
      ? openRed(
          emptyRedMain(),
          {
            firstBad: BASE,
            run: 11,
            failures: [
              {
                test: "tests/raft.test.ts",
                category: "unit",
                verdict: "real",
                reasons: ["in-affected-closure"],
                run: 11,
                sha: BASE,
              },
            ],
          },
          NOW,
        )
      : emptyRedMain();
  const logs: Record<string, string> = {
    "actions/jobs/610/logs": `${PROBE_RECEIPT} ${JSON.stringify({ purpose: "fix", sha: BASE, tests: ["tests/raft.test.ts"], absent: [], exitCode: 1 })}`,
    "actions/jobs/620/logs": `${PROBE_RECEIPT} ${JSON.stringify({ purpose: "fix", sha: HEAD, tests: ["tests/raft.test.ts"], absent: [], exitCode: options.headProbe === "failure" ? 1 : 0 })}`,
    "actions/jobs/230/logs": `{ "cadence": "feedback" }`,
  };
  const snapshot = () => ({ oid: null, redMain });
  const io: LandIO = {
    env: {
      PR: "7",
      HEAD_SHA: HEAD,
      ISSUES: `${REPO}#9`,
      DRY_RUN: "true",
      GITHUB_REF: "refs/heads/main",
      ...options.env,
    },
    async gh(...args) {
      if (args[0] === "repo") return REPO;
      if (args[0] === "pr" && args[1] === "view")
        return JSON.stringify({ closingIssuesReferences: [{ url: `${URL}/issues/9` }] });
      if (args.includes("--include"))
        return `HTTP/2 200\r\ndate: ${new Date(NOW).toUTCString()}\r\n\r\n{}`;
      const path = args.at(-1)!.replace(`repos/${REPO}/`, "");
      if (path in logs) return logs[path]!;
      if (!(path in replies)) throw new Error(`Unexpected read ${path}`);
      return JSON.stringify(replies[path]!());
    },
    async ghWrite(...args) {
      writes.push(args);
      if (args[1] === "merge") merged = true;
      if (args[0] === "api" && args.at(-1)!.startsWith("inputs[tests]=")) dispatched++;
      if (args[0] === "pr" && args[1] === "ready" && !args.includes("--undo")) readied = true;
      return "";
    },
    writeStore: () => ({
      read: snapshot,
      publishRedMain: (_snapshot: unknown, record: RedMainRecord) => {
        published.push(record);
        redMain = record;
        return true;
      },
    }),
    store: () => ({
      root: "/odysseus",
      read: snapshot,
      git(args: string[]) {
        if (args[0] === "remote") return URL;
        if (args[0] === "diff")
          return options.core ? "packages/core/src/raft.ts\nraft.md" : "raft.md";
        return "";
      },
    }),
    // Each wait advances the clock, so a wait that never completes reaches its bound instead of spinning.
    now: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
    },
    out: (line) => outs.push(line),
    err: (line) => errs.push(line),
    hasCommit: () => true,
    mergeTree: () => ({ exitCode: 0, stdout: `${TREE}\n` }),
    isAncestor: () => options.red ?? false,
    reviewGate: async () => options.review ?? null,
    classify: () =>
      ({
        base: BASE,
        head: HEAD,
        proofSystem: options.proofSystem ?? false,
        reasons: options.proofSystem ? [{ kind: "path", path: ".github/workflows/ci.yml" }] : [],
      }) as any,
    checkQualification: async () =>
      options.qualification ? ({ refusal: options.qualification } as any) : ({ runs: [] } as any),
    readLane: async () =>
      (options.laneClosed
        ? {
            open: false,
            state: "closed",
            window: [],
            proofSystemSquash: "9".repeat(40),
            decisive: null,
          }
        : { open: true, state: "open", window: [] }) as any,
    verifyIntegrationProof:
      options.proof ??
      (async () => ({
        run: 21,
        checkout: { tree: PROOF_TREE } as any,
        covered: new Set(["changeset", "verify", "unit"] as const),
      })),
  };
  return { io, writes, outs, errs, published, elapsed: () => elapsed - NOW };
}

test("a dry run evaluates every gate, says what it would merge and writes nothing", async () => {
  const { io, writes, outs } = fixture();
  expect(await runLand(io)).toBe(0);
  expect(writes, "NO_WRITE_IN_A_DRY_RUN").toEqual([]);
  const result = JSON.parse(outs[0]!);
  expect(result).toMatchObject({
    dryRun: true,
    wouldMerge: true,
    pr: 7,
    head: HEAD,
    base: BASE,
    lane: "fast",
    proofRun: 17,
    tree: TREE,
  });
  expect(result.gates).toEqual([
    "exact-head candidate on main's tip",
    "main is not red for this candidate",
    "release milestones",
    "recorded independent review where required",
    "proof-system lane",
    "fast lane",
    "exact-head CI, contract run and check:pr receipt",
  ]);
});

test("a real merge from main marks the draft ready, squashes the exact head with the app token and verifies parent and tree", async () => {
  const { io, writes, outs } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes).toEqual([
    ["pr", "ready", "7", "--repo", REPO],
    ["pr", "merge", "7", "--repo", REPO, "--squash", "--match-head-commit", HEAD],
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    lane: "fast",
    issues: { closed: [`${REPO}#9`], open: [] },
  });
});

test("a closing issue GitHub never closes after the merge is reported after a bounded wait, never claimed as delivered", async () => {
  const { io, outs, errs, elapsed } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    staysOpen: true,
  });
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!).issues, "STILL_OPEN_REPORTED").toEqual({
    closed: [],
    open: [`${REPO}#9`],
  });
  expect(errs.join("\n")).toContain(
    `Merged, but GitHub has not closed ${REPO}#9; no delivery is claimed for them`,
  );
  expect(elapsed(), "BOUNDED_WAIT").toBe(CLOSE_WAIT.attempts * CLOSE_WAIT.ms);
});

test("a squash whose tree differs from the proved one is never claimed", async () => {
  const { io, errs } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    squashTree: "f".repeat(40),
  });
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain("Actual squash parent/tree differ");
});

for (const [label, options, refusal] of [
  [
    "REAL_MERGE_FROM_A_BRANCH",
    {
      env: {
        DRY_RUN: "false",
        BRAIN_MERGE_TOKEN: "ghs_odysseus",
        GITHUB_REF: "refs/heads/odyssey",
      },
    },
    "A real merge runs only from main's workflow",
  ],
  [
    "REAL_MERGE_WITHOUT_THE_APP_TOKEN",
    { env: { DRY_RUN: "false" } },
    "needs the merge app's token",
  ],
  [
    "HEAD_MOVED",
    { liveHead: "9".repeat(40) },
    `its head is ${"9".repeat(40)}, not the requested ${HEAD}`,
  ],
  ["RED_MAIN", { red: true }, "only a declared fix may confirm or merge"],
  ["MILESTONE_MISMATCH", { issueMilestone: "0.46.0" }, `Release milestone mismatch: ${REPO}#9`],
  [
    "MISSING_REVIEW",
    { review: "No recorded independent review" },
    "No recorded independent review",
  ],
  [
    "FAILED_FAST_LANE_JOB",
    { jobs: [job("changeset", "success"), job("unit (2)", "failure"), job("proof", "failure")] },
    "has failed, cancelled or unfinished jobs: unit (2) (failure)",
  ],
  [
    "CANCELLED_FAST_LANE_JOB",
    { jobs: [job("changeset", "success"), job("verify", "cancelled")] },
    "verify (cancelled)",
  ],
  [
    "CORE_PACKAGE_WITHOUT_CONFIRMATION",
    {
      core: true,
      proof: async () => {
        throw new Error("Missing complete candidate aggregate");
      },
    },
    "Missing complete candidate aggregate",
  ],
] as const)
  test(`refuses before any write: ${label}`, async () => {
    const { io, writes, errs, outs } = fixture(options as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
    expect(outs).toEqual([]);
  });

test("a core-package candidate merges on its exact-head confirmation proof, never on the fast lane's evidence", async () => {
  const { io, outs } = fixture({ core: true });
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!)).toMatchObject({ lane: "full", proofRun: 21, tree: PROOF_TREE });
  // A dry run that would request confirmation evaluates every other gate and requests nothing.
  const confirming = fixture({
    core: true,
    env: { CONFIRM: "true" },
    proof: async () => {
      throw new Error("UNEXPECTED_PROOF_READ");
    },
  });
  expect(await runLand(confirming.io)).toBe(0);
  expect(JSON.parse(confirming.outs[0]!).gates).toContain(
    "would request ready confirmation and wait for it",
  );
  expect(confirming.writes).toEqual([]);
});

test("the request names a PR, its exact head and every issue, and flags only true or false", () => {
  const env = { PR: "7", HEAD_SHA: HEAD, ISSUES: `${REPO}#9, ${REPO}#10` };
  expect(landRequest(env)).toEqual({
    pr: 7,
    head: HEAD,
    issues: [`${REPO}#9`, `${REPO}#10`],
    dryRun: false,
    confirm: false,
    method: "squash",
    fixesRun: undefined,
    dispatcher: undefined,
  });
  expect(landRequest({ ...env, MERGE_METHOD: "merge" }).method).toBe("merge");
  expect(() => landRequest({ ...env, MERGE_METHOD: "rebase" })).toThrow(
    "MERGE_METHOD must be squash or merge",
  );
  expect(() => landRequest({ ...env, MERGE_METHOD: "merge", FIXES_MAIN_RUN: "11" })).toThrow(
    "An expedited fix is recorded as a squash",
  );
  expect(landRequest({ ...env, FIXES_MAIN_RUN: "11", DISPATCHER_ID: "101" })).toMatchObject({
    fixesRun: 11,
    dispatcher: 101,
  });
  expect(() => landRequest({ ...env, FIXES_MAIN_RUN: "main" })).toThrow("FIXES_MAIN_RUN must be");
  expect(() => landRequest({ ...env, FIXES_MAIN_RUN: "11", CONFIRM: "true" })).toThrow(
    "exclude each other",
  );
  expect(() => landRequest({ ...env, PR: "7; true" })).toThrow("positive pull request number");
  expect(() => landRequest({ ...env, HEAD_SHA: "main" })).toThrow("exact 40-character head SHA");
  expect(() => landRequest({ ...env, ISSUES: "" })).toThrow("ISSUES must list");
  expect(() => landRequest({ ...env, ISSUES: "ithaca" })).toThrow("ISSUES must list");
  expect(() => landRequest({ ...env, DRY_RUN: "yes" })).toThrow("DRY_RUN must be true or false");
});

test("fast-lane coverage counts only the categories whose jobs passed", () => {
  expect(
    [
      ...fastLaneCoverage([
        job("unit (1)", "success"),
        job("browser (2)", "failure"),
        job("pack", "skipped"),
        job("determinism (1)", "success"),
      ]),
    ].sort(),
  ).toEqual(["changeset", "unit"]);
});

const EXPEDITED = {
  DRY_RUN: "false",
  BRAIN_MERGE_TOKEN: "ghs_odysseus",
  FIXES_MAIN_RUN: "11",
  DISPATCHER_ID: "101",
};

test("an expedited fix declares itself, dispatches both fix probes with the app token, waits for them and its fast invariants, then squashes and records it", async () => {
  const { io, writes, outs, published } = fixture({ fix: "test", red: true, env: EXPEDITED });
  expect(await runLand(io)).toBe(0);
  expect(
    writes
      .filter((args) => args[0] === "api")
      .map((args) => args.find((arg) => arg.startsWith("inputs[sha]="))),
    "PROBES_AT_BASE_AND_HEAD",
  ).toEqual([`inputs[sha]=${BASE}`, `inputs[sha]=${HEAD}`]);
  expect(
    writes
      .filter((args) => args[0] === "api")
      .every(
        (args) =>
          args.includes("inputs[purpose]=fix") &&
          args.includes("inputs[source_run]=11") &&
          args.includes(`inputs[tests]=${JSON.stringify(["tests/raft.test.ts"])}`),
      ),
  ).toBe(true);
  expect(writes.at(-1), "EXACT_HEAD_SQUASH").toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--squash",
    "--match-head-commit",
    HEAD,
  ]);
  expect(
    published.map((record) => record.last?.action),
    "DECLARED_THEN_RECORDED",
  ).toEqual(["declare-fix", "expedite"]);
  expect(published.at(-1)!.open!.expedited).toEqual([
    {
      pr: 7,
      head: HEAD,
      base: BASE,
      squash: SQUASH,
      baseProbe: 61,
      headProbe: 62,
      feedbackRun: 23,
      actor: 101,
      at: NOW,
    },
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    lane: "expedited",
    expedited: { fixesMainRun: 11, baseProbe: 61, headProbe: 62, feedbackRun: 23 },
  });
});

test("an expedited dry run evaluates the gates as a declared fix would pass them, and writes nothing", async () => {
  const { io, writes, outs, published } = fixture({
    fix: "test",
    red: true,
    env: { FIXES_MAIN_RUN: "11" },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes).toEqual([]);
  expect(published).toEqual([]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    dryRun: true,
    wouldMerge: true,
    expedited: { fixesMainRun: 11, tests: ["tests/raft.test.ts"] },
  });
});

for (const [label, options, refusal] of [
  [
    "MAIN_NOT_RED",
    { env: { FIXES_MAIN_RUN: "11" } },
    "Main is not red: --fixes-main-run needs an open red-main record",
  ],
  [
    "ANOTHER_RUN",
    { fix: "test", red: true, env: { FIXES_MAIN_RUN: "12" } },
    "--fixes-main-run 12 does not match the open red-main record's run 11",
  ],
  [
    "CATEGORY_LEVEL_FAILURES",
    { fix: "category", red: true, env: { FIXES_MAIN_RUN: "11" } },
    "Category-level red failures (unit)",
  ],
  [
    "NO_DISPATCHER",
    { fix: "test", red: true, env: { ...EXPEDITED, DISPATCHER_ID: "" } },
    "DISPATCHER_ID",
  ],
] as const)
  test(`an expedited fix refuses before any write: ${label}`, async () => {
    const { io, writes, errs, published } = fixture(options as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
    expect(published).toEqual([]);
  });

test("a fix head whose probe is still red is refused after its evidence and never merged", async () => {
  const { io, writes, errs } = fixture({
    fix: "test",
    red: true,
    headProbe: "failure",
    env: EXPEDITED,
  });
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain(
    "Expedited fix proof refused: the failing tests were not shown green on the fix head",
  );
  expect(
    writes.some((args) => args[1] === "merge"),
    "NO_MERGE",
  ).toBe(false);
});

test("expedited evidence that never completes is refused at its bound, never merged", async () => {
  const { io, writes, errs } = fixture({ fix: "test", red: true, env: EXPEDITED });
  const write = io.ghWrite;
  // The probes are dispatched but never appear.
  io.ghWrite = async (...args) => (args[0] === "api" ? "" : write(...args));
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain("Expedited fix evidence did not complete within 75 minutes");
  expect(writes.some((args) => args[1] === "merge")).toBe(false);
});

// The shared gates (`scripts/merge-gates.ts`) through the merge workflow: the cases integrate.ts's own suites proved
// until the lease retired (#3269, #3271, #2940).
for (const [label, options, refusal] of [
  [
    "PROOF_SYSTEM_WITHOUT_QUALIFICATION",
    { proofSystem: true, qualification: "No Off-main qualification run" },
    "Proof-system candidate refused (.github/workflows/ci.yml): No Off-main qualification run",
  ],
  [
    "PROOF_SYSTEM_LANE_CLOSED",
    { proofSystem: true, laneClosed: true },
    "Proof-system lane closed:",
  ],
  [
    "UNCOVERED_LOCAL_SKIP",
    {
      receipt: {
        ...RECEIPT,
        checks: [
          ...RECEIPT.checks,
          { name: "packed consumer checks", categories: ["pack"], outcome: "skipped" },
        ],
      },
    },
    "Local checks recorded as not run are not covered by exact-head hosted proof: packed consumer checks (skipped; needs pack)",
  ],
] as const)
  test(`refuses before any write: ${label}`, async () => {
    const { io, writes, errs } = fixture(options as unknown as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
  });

test("a proof-system candidate with qualification and an open lane passes the lane gate; a local skip its hosted proof covered is accepted", async () => {
  const qualified = fixture({ proofSystem: true });
  expect(await runLand(qualified.io)).toBe(0);
  expect(JSON.parse(qualified.outs[0]!).gates).toContain("proof-system lane");
  const covered = fixture({
    receipt: {
      ...RECEIPT,
      checks: [
        ...RECEIPT.checks,
        { name: "strict typecheck", categories: ["verify"], outcome: "skipped" },
      ],
    },
  });
  expect(await runLand(covered.io), "COVERED_SKIP_ACCEPTED").toBe(0);
});

test("a declared red-main fix skips the proof-system lane through the ordinary path, as the ruling exempts it", async () => {
  const red = openRed(
    emptyRedMain(),
    {
      firstBad: BASE,
      run: 11,
      failures: [
        {
          test: "tests/raft.test.ts",
          category: "unit",
          verdict: "real",
          reasons: ["in-affected-closure"],
          run: 11,
          sha: BASE,
        },
      ],
    },
    NOW,
  );
  const { io, outs } = fixture({
    red: true,
    proofSystem: true,
    laneClosed: true,
    qualification: "No Off-main qualification run",
  });
  io.store = () =>
    ({
      root: "/odysseus",
      read: () => ({ oid: null, redMain: { ...red, open: { ...red.open!, fixes: [7] } } }),
      git: (args: string[]) => (args[0] === "remote" ? URL : "raft.md"),
    }) as any;
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!).gates).toContain("proof-system lane");
});

test("merge_method=merge lands a merge commit with the exact base first and the exact head second, and the proved tree", async () => {
  const MERGE = { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus", MERGE_METHOD: "merge" };
  const ok = fixture({ env: MERGE, parents: [BASE, HEAD] });
  expect(await runLand(ok.io)).toBe(0);
  expect(ok.writes.at(-1), "MERGE_COMMIT_OF_THE_EXACT_HEAD").toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--merge",
    "--match-head-commit",
    HEAD,
  ]);
  expect(JSON.parse(ok.outs[0]!)).toMatchObject({ merged: true, method: "merge", sha: SQUASH });
  for (const [label, options] of [
    ["PARENTS_SWAPPED", { parents: [HEAD, BASE] }],
    ["ONE_PARENT", { parents: [BASE] }],
    ["OTHER_TREE", { parents: [BASE, HEAD], squashTree: "f".repeat(40) }],
  ] as const) {
    const refused = fixture({ env: MERGE, ...options });
    expect(await runLand(refused.io), label).toBe(1);
    expect(refused.errs.join("\n"), label).toContain("Actual merge commit parent/tree differ");
  }
  // A squash still has the base as its only parent.
  const squash = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    parents: [BASE, HEAD],
  });
  expect(await runLand(squash.io), "SQUASH_WITH_TWO_PARENTS_REFUSED").toBe(1);
  expect(squash.errs.join("\n")).toContain("Actual squash parent/tree differ");
});
