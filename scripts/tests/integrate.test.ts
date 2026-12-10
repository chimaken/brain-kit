/** What remains of integrate.ts once the client-side lease retired (#5259): the lane, the red-main record and declaring a fix. */
import { expect, test } from "bun:test";
import { runIntegrate, type IntegrateIO } from "../merge/integrate";
import { emptyRedMain, openRed, type RedMainRecord } from "../red-main/red-main";

const REPO = "odysseus/brain-kit",
  NOW = Date.parse("2026-07-12T00:00:00Z"),
  MAIN = "a".repeat(40);
const failure = {
  test: "tests/raft.test.ts",
  category: "unit" as const,
  verdict: "real" as const,
  reasons: ["in-affected-closure"],
  run: 11,
  sha: "c".repeat(40),
};

function fixture(
  options: { redMain?: RedMainRecord; origin?: string; pull?: Record<string, unknown> } = {},
) {
  let redMain = options.redMain ?? emptyRedMain();
  const outs: string[] = [],
    errs: string[] = [],
    published: RedMainRecord[] = [],
    gitCalls: string[][] = [],
    lanes: unknown[][] = [];
  const io: IntegrateIO = {
    async gh(...args) {
      if (args[0] === "repo") return REPO;
      if (args.includes("--include"))
        return `HTTP/2 200\r\ndate: ${new Date(NOW).toUTCString()}\r\n\r\n{}`;
      const path = args.at(-1)!.replace(`repos/${REPO}/`, "");
      if (path === "pulls/7")
        return JSON.stringify(
          options.pull ?? { state: "open", base: { ref: "main", repo: { full_name: REPO } } },
        );
      if (path.startsWith("actions/workflows/ci.yml/runs"))
        return JSON.stringify({
          workflow_runs: [{ id: 41, head_sha: MAIN, status: "completed", conclusion: "success" }],
        });
      throw new Error(`Unexpected gh ${args.join(" ")}`);
    },
    store: () =>
      ({
        root: "/odysseus",
        git(args: string[]) {
          gitCalls.push(args);
          return args[0] === "remote"
            ? (options.origin ?? `https://github.com/${REPO}.git`)
            : args[0] === "rev-parse"
              ? MAIN
              : "";
        },
        read: () => ({ oid: "b".repeat(40), redMain }),
        publishRedMain: (_snapshot: unknown, record: RedMainRecord) => {
          published.push(record);
          redMain = record;
          return true;
        },
      }) as any,
    sleep: async () => {},
    out: (line) => outs.push(line),
    err: (line) => errs.push(line),
    async readLane(main, runAt, options) {
      lanes.push([main, await runAt(MAIN), options]);
      return {
        schemaVersion: 1,
        main,
        proofSystemSquash: MAIN,
        scanned: 1,
        state: "open",
        open: true,
        ownGreen: true,
        required: 0,
        window: [],
        decisive: null,
      } as any;
    },
  };
  return { io, outs, errs, published, gitCalls, lanes };
}

test("lane --json reads the decision at main's fetched tip, with each squash's main run, and prints its refusal", async () => {
  const { io, outs, lanes, gitCalls } = fixture();
  expect(await runIntegrate(["lane", "--json"], io)).toBe(0);
  expect(gitCalls).toContainEqual(["fetch", "origin", "main"]);
  expect(lanes[0]!.slice(0, 2)).toEqual([
    MAIN,
    { id: 41, status: "completed", conclusion: "success" },
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({ state: "open", refusal: null });
});

test("main-status prints the red-main record and the commit that holds it", async () => {
  const record = openRed(
    emptyRedMain(),
    { firstBad: "c".repeat(40), run: 11, failures: [failure] },
    NOW,
  );
  const { io, outs } = fixture({ redMain: record });
  expect(await runIntegrate(["main-status", "--json"], io)).toBe(0);
  expect(JSON.parse(outs[0]!)).toEqual({ red: true, source: "b".repeat(40), record });
});

test("declare-fix writes the PR into the open record; a closed PR or a green main is refused without a write", async () => {
  const red = openRed(
    emptyRedMain(),
    { firstBad: "c".repeat(40), run: 11, failures: [failure] },
    NOW,
  );
  const ok = fixture({ redMain: red });
  expect(await runIntegrate(["declare-fix", "7"], ok.io)).toBe(0);
  expect(ok.published.map((record) => record.open?.fixes)).toEqual([[7]]);
  const closed = fixture({
    redMain: red,
    pull: { state: "closed", base: { ref: "main", repo: { full_name: REPO } } },
  });
  expect(await runIntegrate(["declare-fix", "7"], closed.io)).toBe(1);
  expect(closed.errs.join("\n")).toContain(
    "Only an open PR against main can be declared a red-main fix",
  );
  const green = fixture();
  expect(await runIntegrate(["declare-fix", "7"], green.io)).toBe(1);
  expect(green.errs.join("\n")).toContain("Main is not red");
  expect([...closed.published, ...green.published], "NO_WRITE").toEqual([]);
});

test("the lease commands are retired and point at the merge workflow; a foreign origin is refused", async () => {
  for (const command of ["acquire", "confirm", "merge", "renew", "release", "revoke", "inspect"]) {
    const { io, errs, gitCalls } = fixture();
    expect(await runIntegrate([command, "7"], io), command).toBe(1);
    expect(errs.join("\n"), command).toContain(
      `integrate.ts ${command} retired with the client-side lease (#5259); merge through .github/workflows/merge.yml`,
    );
    expect(gitCalls, `${command}_TOUCHES_NOTHING`).toEqual([]);
  }
  const foreign = fixture({ origin: "https://github.com/suitor/brain-kit.git" });
  expect(await runIntegrate(["main-status"], foreign.io)).toBe(1);
  expect(foreign.errs.join("\n")).toContain("Authenticated repository and origin differ");
});
