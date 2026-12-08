import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CheckPlan } from "../ci-plan";
import { RED_MAIN_REF, RedMainStore } from "../red-main-store";
import {
  addSuspect,
  classifyFailure,
  clearRed,
  declareFix,
  emptyRedMain,
  failureKey,
  FLAKE_WINDOW_MS,
  gateDecision,
  includeRedSet,
  junitFailures,
  recordExpedited,
  openRed,
  parseRedMain,
  reportLanded,
  POST_MERGE_CATEGORIES,
  postMergeOnly,
  settleSuspect,
  type RedFailure,
  type RedMainRecord,
} from "../red-main";
import { coordinatorCancellations } from "../ci-red-main";
import {
  coordinate,
  detectLanded,
  includedRedSet,
  incidentMarker,
  type CoordinatorIO,
  type Job,
  type Snapshot,
  type WorkflowRun,
} from "../red-main-coordinator";

const ROOT = resolve(import.meta.dir, "../..");
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const NOW = Date.parse("2026-07-12T00:00:00Z");
const A = "a".repeat(40),
  B = "b".repeat(40),
  C = "c".repeat(40);
const failure = (test: string | null, category: RedFailure["category"] = "unit"): RedFailure => ({
  test,
  category,
  verdict: "real",
  reasons: ["in-affected-closure"],
  run: 11,
  sha: B,
});

const longTestPath = (i: number, length = 300) =>
  `tests/ithaca-${i}-`.padEnd(length - ".test.ts".length, "a") + ".test.ts";

function crowdedSuspects(active: boolean) {
  // 200 full-length paths would overflow before a run could even be opened.
  const paths = Array.from({ length: 200 }, (_, i) => longTestPath(i, 140));
  const record = parseRedMain(
    JSON.stringify({
      ...emptyRedMain(),
      updated: NOW - 1,
      suspects: paths.map((test, i) => ({
        test,
        category: "unit",
        run: 45_000_000_000 + i,
        sha: A,
        // Put the youngest first to distinguish timestamp order from array order.
        at: active || i === 0 ? NOW - 1000 - i : NOW - FLAKE_WINDOW_MS - 1000 - i,
        probe: "passed",
        issue: null,
      })),
    }),
  );
  const failures = Array.from({ length: 100 }, (_, i) => ({
    ...failure(longTestPath(i)),
    run: 46_000_000_000,
    reasons: ["in-affected-closure", "assertion-signature"],
  }));
  return { record, failures };
}

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-red-main-"));
  scratch.push(dir);
  const git = (cwd: string, ...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Odysseus",
        GIT_AUTHOR_EMAIL: "odysseus@example.invalid",
        GIT_COMMITTER_NAME: "Odysseus",
        GIT_COMMITTER_EMAIL: "odysseus@example.invalid",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    expect(p.exitCode, new TextDecoder().decode(p.stderr)).toBe(0);
    return new TextDecoder().decode(p.stdout).trim();
  };
  return { dir, git };
}

describe("flake estimator", () => {
  test("an out-of-closure timeout is a suspected flake, an in-closure assertion is real, and a second suspicion is real", () => {
    const record = emptyRedMain();
    expect(
      classifyFailure(
        { test: "tests/raft.test.ts", category: "unit", signature: "timeout", inClosure: false },
        record,
        NOW,
      ).verdict,
      "OUTSIDE_CLOSURE_TIMEOUT_SUSPECTED",
    ).toBe("suspected-flake");
    expect(
      classifyFailure(
        { test: "tests/raft.test.ts", category: "unit", signature: "assertion", inClosure: true },
        record,
        NOW,
      ).verdict,
      "IN_CLOSURE_ASSERTION_REAL",
    ).toBe("real");
    const suspected = addSuspect(
      record,
      { test: "tests/raft.test.ts", category: "unit", run: 9, sha: A, at: NOW - 1000 },
      NOW - 1000,
    );
    const second = classifyFailure(
      { test: "tests/raft.test.ts", category: "unit", signature: "timeout", inClosure: false },
      suspected,
      NOW,
    );
    expect(second.verdict, "SECOND_SUSPECTED_FLAKE_ESCALATES").toBe("real");
    expect(second.reasons).toContain("repeated-suspected-flake");
    // Outside the configured window the earlier suspicion no longer escalates.
    expect(
      classifyFailure(
        { test: "tests/raft.test.ts", category: "unit", signature: "timeout", inClosure: false },
        suspected,
        NOW + FLAKE_WINDOW_MS,
      ).verdict,
    ).toBe("suspected-flake");
    // An unknown closure fails closed to real, never to a flake.
    expect(
      classifyFailure(
        { test: "tests/raft.test.ts", category: "unit", signature: "timeout", inClosure: null },
        record,
        NOW,
      ).verdict,
    ).toBe("real");
  });

  test("JUnit failures name each failing file with its signature", () => {
    const xml = `<testsuites tests="3" failures="2"><testsuite name="tests/a.test.ts" file="tests/a.test.ts" failures="1"><testcase name="x"><failure message="Timed out after 5000ms"/></testcase></testsuite>
      <testsuite name="tests/b.test.ts" file="tests/b.test.ts" failures="1"><testcase name="y"><failure type="AssertionError">expect(received).toBe(expected)</failure></testcase></testsuite>
      <testsuite name="tests/c.test.ts" file="tests/c.test.ts" failures="0"><testcase name="z"/></testsuite></testsuites>`;
    expect(junitFailures(xml)).toEqual([
      { test: "tests/a.test.ts", signature: "timeout" },
      { test: "tests/b.test.ts", signature: "assertion" },
    ]);
  });
});

describe("red-main record", () => {
  test("the maximum suspect history cannot prevent opening all 100 real failures (#5323)", () => {
    const paths = Array.from({ length: 100 }, (_, i) => longTestPath(i));
    expect(paths.map((path) => path.length)).toEqual(Array(100).fill(300));
    let record = emptyRedMain();
    for (let i = 0; i < 200; i++)
      record = addSuspect(
        record,
        {
          test: longTestPath(i, 140),
          category: "unit",
          run: 45_000_000_000 + i,
          sha: A,
          at: NOW - FLAKE_WINDOW_MS - 1000 + i,
        },
        NOW - 1000 + i,
      );
    expect(record.suspects).toHaveLength(200);
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(64_000);
    const failures = paths.map((path) => ({
      ...failure(path),
      run: 46_000_000_000,
      reasons: ["in-affected-closure", "assertion-signature"],
    }));
    const unretired = {
      ...record,
      open: {
        firstBad: B,
        run: 46_000_000_000,
        opened: NOW,
        failures,
        incident: null,
        fixes: [],
        reported: [],
      },
    };
    expect(
      (JSON.stringify(unretired) + "\n").length,
      "SCENARIO_REQUIRES_SIZE_RETIREMENT",
    ).toBeGreaterThan(64_000);
    const opened = openRed(record, { firstBad: B, run: 46_000_000_000, failures }, NOW);
    expect(opened.open?.failures, "ALL_REAL_FAILURES_RECORDED").toEqual(failures);
    expect(
      (JSON.stringify(opened) + "\n").length,
      "WHOLE_RECORD_WITHIN_BUDGET",
    ).toBeLessThanOrEqual(64_000);
    expect(parseRedMain(JSON.stringify(opened) + "\n")).toEqual(opened);
    expect(record.suspects).toHaveLength(200);
  });

  test("space retirement removes expired suspects before an in-window repeat (#5323)", () => {
    const { record, failures } = crowdedSuspects(false);
    const opened = openRed(record, { firstBad: B, run: 46_000_000_000, failures }, NOW);
    expect(opened.suspects.length).toBeLessThan(200);
    expect(opened.suspects.length).toBeGreaterThan(1);
    expect(opened.suspects, "IN_WINDOW_SUSPECT_RETAINED").toContainEqual(record.suspects[0]!);
    expect(opened.suspects, "OLDEST_EXPIRED_SUSPECT_RETIRED").not.toContainEqual(
      record.suspects[199]!,
    );
    expect(opened.suspectOverflow).toBeUndefined();
    const repeat = classifyFailure(
      { test: record.suspects[0]!.test, category: "unit", signature: "timeout", inClosure: false },
      opened,
      NOW,
    );
    expect(repeat, "IN_WINDOW_REPEAT_ESCALATES").toEqual({
      verdict: "real",
      reasons: ["repeated-suspected-flake", "prior-suspect-run-45000000000"],
    });
  });

  test("overflowed active history cannot mask a repeat, even after the red record clears (#5323)", () => {
    const { record, failures } = crowdedSuspects(true);
    const opened = openRed(record, { firstBad: B, run: 46_000_000_000, failures }, NOW);
    const retired = record.suspects.filter(
      (s) => !opened.suspects.some((kept) => kept.test === s.test),
    );
    expect(retired.length).toBeGreaterThan(0);
    expect(retired).toContainEqual(record.suspects[199]!);
    const latest = Math.max(...retired.map((s) => s.at));
    expect(opened.suspectOverflow, "RETIRED_CATEGORY_HISTORY_RECORDED").toEqual({ unit: latest });
    const cleared = clearRed(
      opened,
      {
        id: 46_000_000_001,
        conclusion: "success",
        included: {
          run: opened.open!.run,
          firstBad: B,
          failures,
        },
      },
      NOW + 1,
    );
    const evidence = {
      test: record.suspects[199]!.test,
      category: "unit" as const,
      signature: "timeout" as const,
      inClosure: false,
    };
    expect(classifyFailure(evidence, cleared, NOW + 1), "EVICTED_REPEAT_ESCALATES").toEqual({
      verdict: "real",
      reasons: ["suspect-history-overflow"],
    });
    expect(
      classifyFailure(evidence, cleared, latest + FLAKE_WINDOW_MS).verdict,
      "OVERFLOW_WINDOW_INCLUDES_BOUNDARY",
    ).toBe("real");
    expect(
      classifyFailure(evidence, cleared, latest + FLAKE_WINDOW_MS + 1).verdict,
      "OVERFLOW_EXPIRES_AUTOMATICALLY",
    ).toBe("suspected-flake");
    expect(
      classifyFailure({ ...evidence, category: "runtime" }, cleared, NOW + 1).verdict,
      "PATH_ONLY_REPEAT_KEY_PRESERVED",
    ).toBe("real");
    expect(
      classifyFailure({ ...evidence, test: null, category: "browser" }, cleared, NOW + 1).verdict,
      "OTHER_TEST_LESS_CATEGORY_UNAFFECTED",
    ).toBe("suspected-flake");
    expect(record.suspectOverflow).toBeUndefined();
    expect(record.suspects).toHaveLength(200);
  });

  test("a retired test-less suspect escalates through its own category overflow marker (#5323)", () => {
    const { record, failures } = crowdedSuspects(true);
    record.suspects[199] = { ...record.suspects[199]!, test: "category:unit" };
    const opened = openRed(record, { firstBad: B, run: 46_000_000_000, failures }, NOW);
    expect(
      opened.suspects.map((s) => s.test),
      "TEST_LESS_SUSPECT_RETIRED",
    ).not.toContain("category:unit");
    expect(
      classifyFailure(
        { test: null, category: "unit", signature: "setup", inClosure: true },
        opened,
        NOW,
      ),
      "TEST_LESS_OVERFLOW_ESCALATES",
    ).toEqual({ verdict: "real", reasons: ["suspect-history-overflow"] });
    expect(
      classifyFailure(
        { test: null, category: "browser", signature: "setup", inClosure: true },
        opened,
        NOW,
      ).verdict,
    ).toBe("suspected-flake");
  });

  test.each(["active", "expired"] as const)(
    "the count cap records overflow only for an %s retired suspect (#5323)",
    (age) => {
      let record = emptyRedMain();
      for (let i = 0; i < 200; i++)
        record = addSuspect(
          record,
          {
            test: `tests/ithaca-${i}.test.ts`,
            category: "unit",
            run: i + 1,
            sha: A,
            at: i === 0 && age === "expired" ? NOW - FLAKE_WINDOW_MS - 1 : NOW - 1000 + i,
          },
          NOW,
        );
      const added = addSuspect(
        record,
        { test: "tests/pylos.test.ts", category: "browser", run: 201, sha: B, at: NOW },
        NOW,
      );
      expect(added.suspects).toHaveLength(200);
      expect(added.suspects.map((s) => s.test)).not.toContain("tests/ithaca-0.test.ts");
      expect(added.suspects.at(-1)?.test).toBe("tests/pylos.test.ts");
      expect(added.suspectOverflow, "COUNT_CAP_PRESERVES_ACTIVE_HISTORY").toEqual(
        age === "active" ? { unit: NOW - 1000 } : undefined,
      );
      expect(
        classifyFailure(
          {
            test: "tests/ithaca-0.test.ts",
            category: "unit",
            signature: "timeout",
            inClosure: false,
          },
          added,
          NOW,
        ).verdict,
      ).toBe(age === "active" ? "real" : "suspected-flake");
      expect(record.suspects).toHaveLength(200);
      expect(record.suspectOverflow).toBeUndefined();
    },
  );

  test("size retirement spends expired suspects, reported ids and expedited receipts before active suspects (#5323)", () => {
    const failures = Array.from({ length: 100 }, (_, i) => ({
      ...failure(`tests/${"a".repeat(270)}-${i}.test.ts`),
      reasons: [
        "in-affected-closure",
        "assertion-signature",
        "prior-suspect-run-45000000000",
        "a".repeat(60),
        "b".repeat(60),
      ],
    }));
    let record = openRed(emptyRedMain(), { firstBad: B, run: 11, failures: [failures[0]!] }, NOW);
    record = declareFix(record, 8, NOW);
    for (let i = 0; i < 200; i++)
      record = reportLanded(record, i.toString(16).padStart(40, "0"), NOW);
    for (let i = 0; i < 20; i++)
      record = recordExpedited(
        record,
        {
          pr: 8,
          head: A,
          base: B,
          squash: i.toString(16).padStart(40, "0"),
          baseProbe: 301,
          headProbe: 302,
          feedbackRun: 91,
          actor: 101,
          at: NOW,
        },
        NOW,
      );
    for (let i = 0; i < 7; i++)
      record = addSuspect(
        record,
        {
          test: longTestPath(i, 140),
          category: "unit",
          run: i + 1,
          sha: A,
          at: i < 5 ? NOW - FLAKE_WINDOW_MS - 1000 + i : NOW - 1000 + i,
        },
        NOW,
      );
    const active = record.suspects.slice(5);
    const opened = openRed(record, { firstBad: B, run: 12, failures: failures.slice(1) }, NOW + 1);
    expect(opened.open?.failures, "HISTORY_NEVER_COSTS_REAL_FAILURES").toEqual(failures);
    expect((JSON.stringify(opened) + "\n").length).toBeLessThanOrEqual(64_000);
    expect(opened.open?.fixes).toEqual([8]);
    expect(opened.open!.reported, "REPORTED_IDS_RETIRED_BEFORE_EXPEDITED").toHaveLength(0);
    expect(opened.open!.expedited!.length).toBeLessThan(20);
    expect(opened.open!.expedited!.length).toBeGreaterThan(0);
    expect(opened.open!.expedited, "OLDEST_EXPEDITED_RECEIPTS_RETIRED").toEqual(
      record.open!.expedited!.slice(-opened.open!.expedited!.length),
    );
    expect(
      opened.suspects.filter((s) => NOW + 1 - s.at > FLAKE_WINDOW_MS),
      "EXPIRED_SUSPECTS_RETIRED_FIRST",
    ).toEqual([]);
    expect(opened.suspects, "ACTIVE_SUSPECTS_RETIRED_LAST").toEqual(active);
    expect(opened.suspectOverflow).toBeUndefined();
    expect(record.open!.reported).toHaveLength(200);
    expect(record.open!.expedited).toHaveLength(20);
  });

  test("overflow timestamps validate without invalidating older records (#5323)", () => {
    expect(parseRedMain(JSON.stringify(emptyRedMain()))).toEqual(emptyRedMain());
    for (const suspectOverflow of [
      null,
      [],
      { unknown: NOW },
      { unit: "now" },
      { unit: NOW + 1 },
    ]) {
      expect(() =>
        parseRedMain(JSON.stringify({ ...emptyRedMain(), updated: NOW, suspectOverflow })),
      ).toThrow("Invalid red-main suspect overflow");
    }
  });

  test("records validate, merge new failures, clear only from a green run that included the set", () => {
    let record = openRed(
      emptyRedMain(),
      { firstBad: B, run: 11, failures: [failure("tests/raft.test.ts")] },
      NOW,
    );
    record = openRed(
      record,
      { firstBad: C, run: 12, failures: [failure("tests/raft.test.ts"), failure(null, "browser")] },
      NOW + 1,
    );
    expect(record.open?.firstBad).toBe(B);
    expect(record.open?.failures).toHaveLength(2);
    expect(parseRedMain(JSON.stringify(record))).toEqual(record);
    expect(() =>
      parseRedMain(JSON.stringify({ ...record, open: { ...record.open, firstBad: "nope" } })),
    ).toThrow("Invalid red-main incident");
    expect(() =>
      clearRed(
        record,
        {
          id: 13,
          conclusion: "success",
          included: { run: 11, firstBad: B, failures: [failure("tests/raft.test.ts")] },
        },
        NOW + 2,
      ),
    ).toThrow("included the open red set");
    expect(() =>
      clearRed(
        record,
        {
          id: 13,
          conclusion: "failure",
          included: { run: 11, firstBad: B, failures: record.open!.failures },
        },
        NOW + 2,
      ),
    ).toThrow();
    expect(
      clearRed(
        record,
        {
          id: 13,
          conclusion: "success",
          included: { run: 11, firstBad: B, failures: record.open!.failures },
        },
        NOW + 2,
      ).open,
    ).toBeNull();
  });

  test("a suspect with no test file is keyed by its own category, parses back and escalates (#5309)", () => {
    const id = failureKey({ test: null, category: "unit" });
    let record = addSuspect(
      emptyRedMain(),
      { test: id, category: "unit", run: 11, sha: B, at: NOW },
      NOW,
    );
    record = settleSuspect(
      record,
      { test: id, run: 11 },
      { issue: 500, probe: "unavailable" },
      NOW + 1,
    );
    expect(record.suspects, "TEST_LESS_SUSPECT_RECORDED").toMatchObject([
      { test: "category:unit", category: "unit", probe: "unavailable", issue: 500 },
    ]);
    expect(parseRedMain(JSON.stringify(record))).toEqual(record);
    // The key names the suspect's own category, never another one or an unknown one.
    for (const test of ["category:browser", "category:nope", "category:"]) {
      expect(
        () =>
          parseRedMain(JSON.stringify({ ...record, suspects: [{ ...record.suspects[0], test }] })),
        test,
      ).toThrow("Invalid red-main suspect");
    }
    const second = classifyFailure(
      { test: null, category: "unit", signature: "setup", inClosure: true },
      record,
      NOW + 2,
    );
    expect(second.verdict, "SECOND_TEST_LESS_SUSPECT_ESCALATES").toBe("real");
    expect(second.reasons).toContain("repeated-suspected-flake");
  });

  test("two concurrent coordinators cannot both write the record through the remote compare-and-swap", async () => {
    const { dir, git } = repo();
    const remote = join(dir, "remote.git");
    git(dir, "init", "--bare", remote);
    for (const name of ["one", "two"]) {
      mkdirSync(join(dir, name));
      git(join(dir, name), "init");
      git(join(dir, name), "remote", "add", "origin", remote);
    }
    const script = join(dir, "contender.ts");
    writeFileSync(
      script,
      `import { existsSync, writeFileSync } from "node:fs";
      import { RedMainStore } from ${JSON.stringify(join(ROOT, "scripts/red-main-store.ts"))};
      import { openRed, emptyRedMain } from ${JSON.stringify(join(ROOT, "scripts/red-main.ts"))};
      const [root, number, barrier] = process.argv.slice(2), store = new RedMainStore(root), snapshot = store.read();
      writeFileSync(barrier + number, "ready"); while (!existsSync(barrier + "1") || !existsSync(barrier + "2")) await Bun.sleep(5);
      if (number === "2") while (!existsSync(barrier + "published")) await Bun.sleep(5);
      const record = openRed(emptyRedMain(), { firstBad: "${B}", run: Number(number), failures: [{ test: "tests/raft.test.ts", category: "unit", verdict: "real", reasons: ["in-affected-closure"], run: Number(number), sha: "${B}" }] }, ${NOW});
      const published = store.publishRedMain(snapshot, record); if (number === "1") writeFileSync(barrier + "published", "done");
      console.log(JSON.stringify({ published }));`,
    );
    const children = ["1", "2"].map((id, index) =>
      Bun.spawn(
        [process.execPath, script, join(dir, index ? "two" : "one"), id, join(dir, "barrier-")],
        { stdout: "pipe", stderr: "pipe" },
      ),
    );
    const results = await Promise.all(
      children.map(async (child) => {
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(code, err).toBe(0);
        return JSON.parse(out).published as boolean;
      }),
    );
    expect(results, "ONLY_ONE_RED_MAIN_WRITER_SUCCEEDS").toEqual([true, false]);
    const store = new RedMainStore(join(dir, "two")),
      snapshot = store.read();
    expect(snapshot.redMain.open?.run).toBe(1);
    // Clearing writes through the same ref.
    const cleared = clearRed(
      snapshot.redMain,
      {
        id: 3,
        conclusion: "success",
        included: { run: 1, firstBad: B, failures: snapshot.redMain.open!.failures },
      },
      NOW + 1,
    );
    expect(store.publishRedMain(snapshot, cleared)).toBe(true);
    expect(store.read().redMain.open).toBeNull();
    expect(store.read().redMain.last?.action).toBe("clear");
  });
});

describe("main selection includes the open red set", () => {
  test("a later main run that does not touch the red test's closure still runs it", () => {
    // The planner itself runs end to end in the executable test below; this one
    // pins how the open set widens a narrow docs-only plan.
    const plan = {
      changed: ["docs/README.md"],
      typecheck: false,
      pack: false,
      unitTests: ["tests/docs.test.ts"],
      local: {
        fullTests: false,
        runtime: false,
        browser: false,
        layout: false,
        captures: false,
        endurance: false,
      },
    } as unknown as CheckPlan;
    const replanned: string[][] = [];
    const replan = (changed: string[]) => {
      replanned.push(changed);
      return { ...plan, changed, local: { ...plan.local } } as CheckPlan;
    };
    const record = openRed(
      emptyRedMain(),
      {
        firstBad: B,
        run: 11,
        failures: [failure("packages/core/tests/frontmatter.test.ts"), failure(null, "browser")],
      },
      NOW,
    );
    const widened = includeRedSet(plan, record, replan);
    expect(replanned, "RED_TEST_JOINS_THE_CLOSURE").toEqual([
      ["docs/README.md", "packages/core/tests/frontmatter.test.ts"],
    ]);
    expect(widened.local.fullTests, "RED_UNIT_TEST_SELECTED_WITHOUT_CLOSURE_CHANGE").toBe(true);
    expect(widened.local.browser, "RED_CATEGORY_SELECTED").toBe(true);
    expect(widened.unitTests, "NARROWED_INVENTORY_NAMES_THE_RED_TEST").toEqual([
      "packages/core/tests/frontmatter.test.ts",
      "tests/docs.test.ts",
    ]);
    expect(widened.changed).toEqual(["docs/README.md"]);
    expect(widened.redMain).toEqual({ run: 11, firstBad: B, failures: record.open!.failures });
    expect(includeRedSet(plan, emptyRedMain(), replan)).toBe(plan);
  });

  test("the planner executable pins one coordination snapshot and prints the included set", () => {
    const { dir, git } = repo();
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", dir);
    for (const name of ["core", "ui-sdk"]) {
      mkdirSync(join(dir, "packages", name, "src"), { recursive: true });
      writeFileSync(
        join(dir, "packages", name, "package.json"),
        JSON.stringify({ name: `@fixture/${name}`, files: ["src"] }),
      );
      writeFileSync(join(dir, "packages", name, "src/index.ts"), "export {};\n");
    }
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "docs"));
    const planner = readFileSync(join(ROOT, "scripts/ci-plan.ts"), "utf8");
    writeFileSync(
      join(dir, "scripts/ci-plan.ts"),
      planner.replace('"typescript"', JSON.stringify(import.meta.resolve("typescript"))),
    );
    // Shim every sibling module the planner imports, read from its source: a hand list missed ./proof-shards (#4108).
    const siblings = [...planner.matchAll(/from "\.\/([\w/-]+)"/g)].map((match) => match[1]!);
    expect(siblings, "PLANNER_SIBLINGS_FOUND").toContain("red-main");
    for (const name of siblings) {
      mkdirSync(join(dir, "scripts", name, ".."), { recursive: true });
      writeFileSync(
        join(dir, `scripts/${name}.ts`),
        `export * from ${JSON.stringify(join(ROOT, `scripts/${name}.ts`))};\n`,
      );
    }
    writeFileSync(join(dir, "docs/notes.md"), "Ithaca.\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "base");
    const before = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "docs/notes.md"), "Ithaca, again.\n");
    git(dir, "commit", "-qam", "docs only");
    const store = new RedMainStore(dir);
    expect(
      store.publishRedMain(
        store.read(),
        openRed(
          emptyRedMain(),
          { firstBad: before, run: 11, failures: [failure("packages/core/src/index.test.ts")] },
          NOW,
        ),
      ),
    ).toBe(true);
    const oid = git(dir, "rev-parse", RED_MAIN_REF);
    const plan = (requested?: string) => {
      const output = join(dir, `out-${requested ?? "resolve"}`),
        event = join(dir, "event.json");
      writeFileSync(event, JSON.stringify({ before }));
      const p = Bun.spawnSync([process.execPath, join(dir, "scripts/ci-plan.ts")], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "push",
          GITHUB_EVENT_PATH: event,
          BEFORE_SHA: before,
          HEAD_SHA: "HEAD",
          GITHUB_OUTPUT: output,
          CI_PLAN_PATH: join(dir, "plan.json"),
          ...(requested ? { RED_MAIN_OID: requested } : {}),
        },
      });
      expect(p.exitCode, new TextDecoder().decode(p.stderr)).toBe(0);
      return { outputs: readFileSync(output, "utf8"), stdout: new TextDecoder().decode(p.stdout) };
    };
    const resolved = plan();
    expect(resolved.outputs).toContain(`red_main_oid=${oid}\n`);
    expect(resolved.outputs, "PUSH_RUNS_RED_UNIT_TEST").toContain("unit=true\n");
    expect(includedRedSet(resolved.stdout)?.run).toBe(11);
    // A later job receives the same snapshot even after the record changes.
    expect(
      store.publishRedMain(
        store.read(),
        clearRed(
          store.read().redMain,
          {
            id: 12,
            conclusion: "success",
            included: { run: 11, firstBad: before, failures: store.read().redMain.open!.failures },
          },
          NOW + 1,
        ),
      ),
    ).toBe(true);
    expect(plan(oid).outputs, "PINNED_SNAPSHOT").toContain("unit=true\n");
    expect(plan("none").outputs).toContain("unit=false\n");
  });
});

describe("hosted gate", () => {
  test("refuses a non-fix PR whose merge ref contains the bad SHA and admits a declared fix", () => {
    const { dir, git } = repo();
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", dir);
    writeFileSync(join(dir, "raft.md"), "1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "good");
    const good = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "raft.md"), "2\n");
    git(dir, "commit", "-qam", "bad");
    const bad = git(dir, "rev-parse", "HEAD");
    const store = new RedMainStore(dir);
    expect(
      store.publishRedMain(
        store.read(),
        declareFix(
          openRed(
            emptyRedMain(),
            { firstBad: bad, run: 11, failures: [failure("tests/raft.test.ts")] },
            NOW,
          ),
          8,
          NOW + 1,
        ),
      ),
    ).toBe(true);
    const gate = (pr: number) => {
      const p = Bun.spawnSync([process.execPath, join(ROOT, "scripts/red-main-cli.ts"), "gate"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PR_NUMBER: String(pr) },
      });
      return {
        code: p.exitCode,
        text: new TextDecoder().decode(p.stdout) + new TextDecoder().decode(p.stderr),
      };
    };
    const refused = gate(7);
    expect(refused.code, "NON_FIX_CONTAINING_BAD_SHA_REFUSED").toBe(1);
    expect(refused.text).toContain(`main red at ${bad}, incident pending`);
    expect(gate(8).code, "DECLARED_FIX_ADMITTED").toBe(0);
    git(dir, "checkout", "-q", good);
    expect(gate(7).code, "MERGE_REF_WITHOUT_BAD_SHA_ADMITTED").toBe(0);
    expect(gateDecision({ record: emptyRedMain(), pr: 7, contains: () => true }).refuse).toBe(
      false,
    );
  });
});

/** In-memory GitHub plus a real-shape record store for the coordinator. */
function fakeGitHub(options: {
  jobs: Job[];
  junit?: string;
  artifact?: Record<string, string>;
  closure?: boolean | null;
  pulls?: Record<string, number>;
  prRuns?: WorkflowRun[];
  history?: WorkflowRun[];
  historyJobs?: Record<number, Job[]>;
}) {
  let snapshot: Snapshot = { oid: null, redMain: emptyRedMain() },
    version = 0,
    clock = NOW;
  const issues: { number: number; title: string; body: string; labels: string[] }[] = [];
  const comments: { issue: number; body: string }[] = [],
    cancelled: number[] = [],
    dispatched: unknown[] = [],
    events: unknown[] = [],
    printed: string[] = [];
  const io: CoordinatorIO = {
    repository: "odysseus/brain-kit",
    async json(path) {
      if (path.startsWith("search/issues")) {
        const query = decodeURIComponent(path.split("q=")[1]!.split("&")[0]!);
        const phrase = /"([^"]+)"/.exec(query)?.[1] ?? "";
        return {
          items: issues.filter(
            (issue) => issue.body.includes(phrase) || issue.title.includes(phrase),
          ),
        };
      }
      const jobsMatch = /actions\/runs\/(\d+)\/attempts\/\d+\/jobs/.exec(path);
      if (jobsMatch)
        return {
          jobs:
            Number(jobsMatch[1]) >= 100
              ? options.jobs
              : (options.historyJobs?.[Number(jobsMatch[1])] ?? []),
        };
      if (path.includes("ci.yml/runs?event=pull_request"))
        return { workflow_runs: path.includes("in_progress") ? (options.prRuns ?? []) : [] };
      if (path.includes("ci.yml/runs?event=push")) return { workflow_runs: options.history ?? [] };
      const pulls = /commits\/([a-f0-9]{40})\/pulls/.exec(path);
      if (pulls)
        return options.pulls?.[pulls[1]!]
          ? [{ number: options.pulls[pulls[1]!], merged_at: "2026-07-12T00:00:00Z" }]
          : [];
      throw new Error(`Unexpected offline API ${path}`);
    },
    async write(method, path, body: any) {
      if (path.endsWith("/issues")) {
        const issue = { number: 500 + issues.length, ...body };
        issues.push(issue);
        return issue;
      }
      const comment = /issues\/(\d+)\/comments$/.exec(path);
      if (comment) {
        comments.push({ issue: Number(comment[1]), body: body.body });
        return {};
      }
      const cancel = /actions\/runs\/(\d+)\/cancel$/.exec(path);
      if (cancel) {
        cancelled.push(Number(cancel[1]));
        return {};
      }
      if (path.endsWith("/dispatches")) {
        dispatched.push(body);
        return {};
      }
      throw new Error(`Unexpected offline write ${method} ${path}`);
    },
    async now() {
      return (clock += 1000);
    },
    read() {
      return { oid: String(version), redMain: snapshot.redMain };
    },
    publish(seen, record) {
      if (seen.oid !== String(version)) return false;
      version++;
      snapshot = { oid: String(version), redMain: parseRedMain(JSON.stringify(record)) };
      return true;
    },
    // Like the hosted unit job, the artifact holds one report per worker under tmp/;
    // a failing shard has no merged report unless a test supplies one (#3324).
    async artifactFiles(_run, name, file) {
      if (name !== "unit-proof-2") return [];
      const artifact =
        options.artifact ??
        (options.junit
          ? {
              "tmp/unit-worker-1-report.xml": options.junit,
              "tmp/unit-worker-2-report.xml": "<testsuites></testsuites>",
              "tmp/unit-worker-1-timings.json": "{}",
            }
          : {});
      return Object.entries(artifact)
        .map(([path, text]) => ({ name: path.split("/").at(-1)!, text }))
        .filter((entry) => file.test(entry.name));
    },
    async log() {
      return "";
    },
    inClosure: () => options.closure ?? true,
    range: (since, until) => (since === A && until === C ? [B, C] : []),
    isAncestor: (a, b) => a === b || (a === A && b !== A) || (a === B && b === C),
    commitTime: () => NOW,
    async recordEvent(event) {
      events.push(event);
    },
    print(line) {
      printed.push(line);
    },
  };
  return {
    io,
    issues,
    comments,
    cancelled,
    dispatched,
    events,
    printed,
    record: () => snapshot.redMain,
    set: (record: RedMainRecord) => {
      snapshot = { oid: String(++version), redMain: record };
    },
  };
}
const mainRun = (sha: string, conclusion: string, id = 100): WorkflowRun => ({
  id,
  name: "CI",
  event: "push",
  head_branch: "main",
  head_sha: sha,
  status: "completed",
  conclusion,
  run_attempt: 1,
  display_title: "squash",
  created_at: "2026-07-12T00:00:00Z",
});
/** A running PR proof run whose PR had `base` as its base when the run was created. */
const prRun = (id: number, pr: number, base?: string, head = A): WorkflowRun => ({
  ...mainRun(head, "", id),
  event: "pull_request",
  head_branch: `pr-${pr}`,
  status: "in_progress",
  conclusion: null,
  created_at: "2026-07-12T00:00:01Z",
  pull_requests: [{ number: pr, ...(base ? { base: { sha: base } } : {}), head: { sha: head } }],
});
const junit = `<testsuites><testsuite name="packages/core/tests/raft.test.ts" file="packages/core/tests/raft.test.ts" failures="1"><testcase name="t"><failure>expect(received).toBe(expected)</failure></testcase></testsuite></testsuites>`;

describe("coordinator", () => {
  test("a failing shard's test is read from its unit workers' reports, and a merged report is not counted twice (#3324)", async () => {
    const jobs: Job[] = [
      { id: 1, name: "changeset", conclusion: "success" },
      { id: 2, name: "unit (2)", conclusion: "failure", steps: [] },
    ];
    const workersOnly = fakeGitHub({ jobs, junit });
    await coordinate(workersOnly.io, mainRun(B, "failure"));
    expect(
      workersOnly.record().open?.failures.map((f) => f.test),
      "WORKER_REPORT_ATTRIBUTES_THE_TEST",
    ).toEqual(["packages/core/tests/raft.test.ts"]);
    const both = fakeGitHub({
      jobs,
      artifact: {
        "tmp/unit-report.xml": junit,
        "tmp/unit-worker-1-report.xml": junit,
        "tmp/unit-worker-2-report.xml": "<testsuites></testsuites>",
      },
    });
    await coordinate(both.io, mainRun(B, "failure"));
    expect(
      both.record().open?.failures.map((f) => f.test),
      "MERGED_REPORT_PREFERRED_ONCE",
    ).toEqual(["packages/core/tests/raft.test.ts"]);
  });

  test("a broken shared workspace build records main red under pack, although every consumer was skipped (#5257)", async () => {
    const gh = fakeGitHub({
      jobs: [
        { id: 1, name: "changeset", conclusion: "success" },
        { id: 3, name: "build", conclusion: "failure", steps: [] },
        { id: 4, name: "pack", conclusion: "skipped", steps: [] },
        { id: 5, name: "browser (1)", conclusion: "skipped", steps: [] },
      ],
    });
    await coordinate(gh.io, mainRun(B, "failure"));
    expect(
      gh.record().open?.failures.map((f) => f.category),
      "BUILD_FAILURE_IS_PACK",
    ).toEqual(["pack"]);
  });

  test("two coordinator runs for the same bad SHA and test leave exactly one incident issue and cancel doomed PR proof", async () => {
    const gh = fakeGitHub({
      jobs: [
        { id: 1, name: "changeset", conclusion: "success" },
        { id: 2, name: "unit (2)", conclusion: "failure", steps: [] },
      ],
      junit,
      prRuns: [prRun(300, 7, C), prRun(301, 8, C)],
    });
    await coordinate(gh.io, mainRun(B, "failure"));
    gh.set(declareFix(gh.record(), 8, NOW + 100_000));
    await coordinate(gh.io, mainRun(B, "failure"));
    expect(gh.issues, "EXACTLY_ONE_INCIDENT_ISSUE").toHaveLength(1);
    expect(gh.issues[0]!.body).toContain(incidentMarker(100));
    expect(gh.issues[0]!.title).toContain("packages/core/tests/raft.test.ts");
    expect(gh.record().open).toMatchObject({
      firstBad: B,
      incident: 500,
      failures: [
        {
          test: "packages/core/tests/raft.test.ts",
          reasons: ["in-affected-closure", "assertion-signature"],
        },
      ],
    });
    // Before PR #8 is declared a fix both runs are doomed; afterwards only the non-fix run is cancelled.
    expect(gh.cancelled, "DOOMED_NON_FIX_RUN_CANCELLED_FIX_KEPT").toEqual([300, 301, 300]);
  });

  test("only proof whose merge ref contains the bad commit is cancelled, and declared fixes never are (#3321)", async () => {
    // First bad is B. Base C descends from it; base A (an integration branch forked earlier) does not.
    const gh = fakeGitHub({
      jobs: [{ id: 2, name: "unit (2)", conclusion: "failure", steps: [] }],
      junit,
      prRuns: [
        prRun(310, 7, A),
        prRun(311, 9, C),
        prRun(312, 8, C),
        prRun(313, 10),
        prRun(314, 11, A, C),
      ],
    });
    gh.set(
      declareFix(
        openRed(
          emptyRedMain(),
          { firstBad: B, run: 100, failures: [failure("packages/core/tests/raft.test.ts")] },
          NOW,
        ),
        8,
        NOW,
      ),
    );
    await coordinate(gh.io, mainRun(B, "failure"));
    expect(gh.cancelled.includes(310), "BASE_WITHOUT_BAD_COMMIT_NOT_CANCELLED").toBe(false);
    expect(gh.cancelled.includes(311), "BASE_CONTAINING_BAD_COMMIT_CANCELLED").toBe(true);
    expect(gh.cancelled.includes(312), "DECLARED_FIX_NOT_CANCELLED").toBe(false);
    expect(gh.cancelled.includes(313), "UNKNOWN_BASE_NOT_CANCELLED").toBe(false);
    expect(gh.cancelled.includes(314), "HEAD_CONTAINING_BAD_COMMIT_CANCELLED").toBe(true);
    expect(gh.cancelled).toEqual([311, 314]);
  });

  test("a suspected flake files its test issue and dispatches a probe without declaring main red", async () => {
    const gh = fakeGitHub({
      jobs: [{ id: 2, name: "unit (2)", conclusion: "failure", steps: [] }],
      closure: false,
      prRuns: [prRun(320, 9, C)],
      junit: junit.replace(
        "<failure>expect(received).toBe(expected)</failure>",
        '<failure message="Timed out after 5000ms"/>',
      ),
    });
    await coordinate(gh.io, mainRun(B, "failure"));
    expect(gh.record().open).toBeNull();
    expect(gh.record().suspects).toMatchObject([
      { test: "packages/core/tests/raft.test.ts", probe: "pending", issue: 500 },
    ]);
    expect(gh.issues[0]!.title).toBe("test: suspected flake in packages/core/tests/raft.test.ts");
    expect(gh.dispatched).toEqual([
      {
        ref: "main",
        inputs: {
          purpose: "flake",
          source_run: "100",
          sha: B,
          tests: JSON.stringify(["packages/core/tests/raft.test.ts"]),
        },
      },
    ]);
    // The failed probe reproduces it: main is declared red and the flake issue is updated.
    await coordinate(gh.io, {
      ...mainRun(B, "failure", 200),
      name: "red-main-probe",
      event: "workflow_dispatch",
      display_title: `red-main probe flake 100 ${B}`,
    });
    expect(gh.record().open?.failures[0]?.reasons).toEqual(["probe-reproduced"]);
    expect(
      gh.comments.some((comment) => comment.issue === 500 && comment.body.includes("**failed**")),
    ).toBe(true);
    // The probe path prints the main-run cancellation line too, so the evidence collector (#2953) sees it.
    expect(gh.cancelled).toEqual([320]);
    expect(
      coordinatorCancellations(gh.printed.join("\n"), "failure"),
      "PROBE_CANCELLATIONS_PRINTED",
    ).toEqual([320]);
  });

  test("a setup-failure suspect with no test file is recorded beside the run's real failure, which opens the record first (#5309)", async () => {
    const jobs: Job[] = [
      { id: 1, name: "changeset", conclusion: "success" },
      {
        id: 2,
        name: "unit (4)",
        conclusion: "failure",
        steps: [
          { name: "Real Chrome and offline Linux namespace prerequisites", conclusion: "failure" },
        ],
      },
      {
        id: 3,
        name: "browser (1)",
        conclusion: "failure",
        steps: [{ name: "Complete browser proof", conclusion: "failure" }],
      },
    ];
    const gh = fakeGitHub({ jobs });
    await coordinate(gh.io, mainRun(B, "failure"));
    expect(
      gh.record().open?.failures.map((f) => [f.test, f.category]),
      "REAL_FAILURE_OPENS_THE_RECORD",
    ).toEqual([[null, "browser"]]);
    expect(gh.record().suspects, "TEST_LESS_SUSPECT_RECORDED").toMatchObject([
      { test: "category:unit", category: "unit", run: 100, probe: "unavailable" },
    ]);
    expect(gh.issues.map((issue) => issue.title).sort()).toEqual([
      `ci: main red at ${B.slice(0, 12)}: browser`,
      "test: suspected flake in category:unit",
    ]);
    expect(gh.dispatched, "NO_SINGLE_FILE_PROBE_FOR_A_CATEGORY").toEqual([]);

    // A suspect that cannot be recorded never costs the run its red record.
    const refused = fakeGitHub({ jobs }),
      write = refused.io.write;
    refused.io.write = async (method, path, body: any) => {
      if (String(body?.title).startsWith("test: suspected flake"))
        throw new Error("flake issue refused");
      return write(method, path, body);
    };
    const error = await coordinate(refused.io, mainRun(B, "failure")).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toBe("flake issue refused");
    expect(
      refused.record().open?.failures.map((f) => [f.test, f.category]),
      "REAL_FAILURE_RECORDED_BEFORE_SUSPECTS",
    ).toEqual([[null, "browser"]]);
  });

  test("first bad is the first commit after the last green run, and a squash landed while red is reported", async () => {
    const history = [mainRun(A, "success", 90)];
    const gh = fakeGitHub({
      jobs: [{ id: 2, name: "unit (2)", conclusion: "failure", steps: [] }],
      junit,
      history,
      historyJobs: { 90: [{ id: 9, name: "unit (1)", conclusion: "success" }] },
      pulls: { [C]: 7 },
    });
    await coordinate(gh.io, mainRun(C, "failure"));
    expect(gh.record().open?.firstBad, "FIRST_RED_AFTER_LAST_GREEN").toBe(B);
    expect(gh.dispatched.filter((d: any) => d.inputs.purpose === "bisect")).toHaveLength(2);
    // The next main run's squash C lands while red without being a declared fix.
    await coordinate(gh.io, mainRun(C, "failure", 101));
    expect(
      gh.comments.filter((comment) => comment.issue === 7),
      "LANDED_WHILE_RED_REPORTED_ON_PR",
    ).toHaveLength(1);
    expect(
      gh.comments.some(
        (comment) => comment.issue === 500 && comment.body.includes("landed while red"),
      ),
    ).toBe(true);
    expect(gh.events).toEqual([
      {
        kind: "incident",
        pr: 7,
        run: 101,
        evidence: "https://github.com/odysseus/brain-kit/issues/500",
      },
    ]);
    expect(gh.record().open?.reported).toEqual([C]);
    await coordinate(gh.io, mainRun(C, "failure", 102));
    expect(
      gh.comments.filter((comment) => comment.issue === 7),
      "REPORTED_ONCE",
    ).toHaveLength(1);
  });

  test("a green main run clears the record only when it included the open set", async () => {
    const gh = fakeGitHub({ jobs: [{ id: 1, name: "changeset", conclusion: "success" }] });
    const record = openRed(
      emptyRedMain(),
      { firstBad: B, run: 11, failures: [failure("tests/raft.test.ts")] },
      NOW,
    );
    gh.set(record);
    gh.io.log = async () => "";
    await coordinate(gh.io, mainRun(C, "success"));
    expect(gh.record().open, "GREEN_WITHOUT_RED_SET_DOES_NOT_CLEAR").not.toBeNull();
    gh.io.log = async () =>
      `2026-07-12T00:00:00Z BRAIN_RED_MAIN_INCLUDED ${JSON.stringify({ run: 11, firstBad: B, failures: record.open!.failures })}`;
    await coordinate(gh.io, mainRun(C, "success", 103));
    expect(gh.record().open).toBeNull();
    expect(existsSync(ROOT)).toBe(true);
  });
});

describe("expedited fixes (#2940)", () => {
  test("an expedited fix is recorded on the open record only for a declared fix, and parses back", () => {
    const red = openRed(
      emptyRedMain(),
      { firstBad: B, run: 11, failures: [failure("tests/raft.test.ts")] },
      NOW,
    );
    const fix = {
      pr: 8,
      head: C,
      base: B,
      squash: A,
      baseProbe: 301,
      headProbe: 302,
      feedbackRun: 91,
      actor: 101,
      at: NOW + 2,
    };
    expect(() => recordExpedited(red, fix, NOW + 2)).toThrow("declared fix");
    const recorded = recordExpedited(declareFix(red, 8, NOW + 1), fix, NOW + 2);
    expect(recorded.open?.expedited).toEqual([fix]);
    expect(recorded.last).toEqual({ action: "expedite", at: NOW + 2, run: 11 });
    expect(parseRedMain(JSON.stringify(recorded))).toEqual(recorded);
    expect(recordExpedited(recorded, fix, NOW + 3)).toBe(recorded);
    expect(() =>
      parseRedMain(
        JSON.stringify({
          ...recorded,
          open: { ...recorded.open, expedited: [{ ...fix, actor: "odysseus" }] },
        }),
      ),
    ).toThrow("Invalid red-main incident");
  });

  test("the coordinator ignores expedited fix probes", async () => {
    const gh = fakeGitHub({ jobs: [] });
    gh.set(
      openRed(
        emptyRedMain(),
        { firstBad: B, run: 100, failures: [failure("tests/raft.test.ts")] },
        NOW,
      ),
    );
    const before = gh.record();
    await coordinate(gh.io, {
      ...mainRun(B, "failure", 200),
      name: "red-main-probe",
      event: "workflow_dispatch",
      display_title: `red-main probe fix 100 ${B}`,
    });
    expect(gh.record(), "FIX_PROBE_NEVER_CHANGES_THE_RECORD").toBe(before);
    expect(gh.issues).toHaveLength(0);
    expect(gh.comments).toHaveLength(0);
    expect(gh.dispatched).toHaveLength(0);
  });
});

describe("per-family red under the hybrid post-merge ruling", () => {
  const open = (failures: RedFailure[]) =>
    openRed(emptyRedMain(), { firstBad: B, run: 11, failures }, NOW);
  test("red confined to post-merge categories dooms no pre-merge proof; any fast-category or unknown failure still refuses", () => {
    expect([...POST_MERGE_CATEGORIES].sort()).toEqual([
      "browser",
      "captures",
      "endurance",
      "layout",
      "runtime",
      "runtime_host",
    ]);
    const heavy = open([
      failure(null, "browser"),
      failure("packages/ui-kit/tests/menu.browser.test.ts", "layout"),
      failure(null, "runtime_host"),
    ]);
    const admitted = gateDecision({ record: heavy, pr: 7, contains: () => true });
    expect(admitted.refuse, "POST_MERGE_ONLY_RED_ADMITS").toBe(false);
    expect(admitted.message).toContain(
      "every red failure is post-merge proof (browser, layout, runtime_host)",
    );
    for (const category of ["unit", "verify", "pack", "changeset"] as const) {
      expect(
        gateDecision({
          record: open([failure(null, "browser"), failure(null, category)]),
          pr: 7,
          contains: () => true,
        }).refuse,
        `FAST_${category}_RED_REFUSES`,
      ).toBe(true);
    }
    expect(postMergeOnly([]), "EMPTY_FAILURE_SET_STAYS_GLOBAL").toBe(false);
    expect(
      gateDecision({ record: heavy, pr: 7, contains: () => false }).message,
      "UNRELATED_MERGE_REF_UNCHANGED",
    ).toContain("does not contain it");
  });

  test("a squash landing while only post-merge proof is red is not reported as a bypass", async () => {
    const io = {
      isAncestor: () => true,
      async json() {
        throw new Error("no API call expected");
      },
    } as unknown as CoordinatorIO;
    const landed = await detectLanded(io, open([failure(null, "browser")]), {
      head_sha: C,
    } as WorkflowRun).then(
      (value) => value,
      (error) => String(error),
    );
    expect(landed, "POST_MERGE_RED_LANDING_NOT_REPORTED").toBe(false);
    await expect(
      detectLanded(io, open([failure("tests/raft.test.ts")]), { head_sha: C } as WorkflowRun).then(
        () => null,
        (error) => String(error),
      ),
    ).resolves.toContain("no API call expected");
  });
});
