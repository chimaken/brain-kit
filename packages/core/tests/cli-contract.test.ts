/**
 * CLI contract tests. Spawns the real bin against a temp copy of the fixture
 * corpus (keyless) and asserts the stable `--json` envelope shapes and exit
 * codes from docs/integration-contract.md.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "fs";
import { availableParallelism, tmpdir } from "os";
import { join } from "path";

import { cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { git, withoutSigning } from "./git-fixture";
import { googleCommandDeps } from "../src/cli/commands/google.ts";
import { runCliInProcess } from "./cli-in-process-runner.ts";
import { createStandaloneGoogle } from "../src/lib/google/standalone.ts";
import { fakeMcp } from "../../common/tests/support/google-mcp.ts";
import {
  googleFixture,
  googlePolicy,
  fakeTokenFetch,
  GOOGLE_TEST_KEY,
  GOOGLE_TEST_RECORD,
} from "./support/google.ts";
import { writeGoogleTokenFile } from "@schlessera/brain-common/internal/google-token";
import { packageVersion } from "../src/package-version";

const MAX_CONCURRENT_CLI = Math.max(2, Math.min(4, availableParallelism()));
let activeReaders = 0;
let activeWriter = false;
const readWaiters: Array<() => void> = [];
const writeWaiters: Array<() => void> = [];

function pumpCliSlots() {
  if (activeWriter) return;
  if (activeReaders === 0 && writeWaiters.length > 0) {
    activeWriter = true;
    writeWaiters.shift()!();
    return;
  }
  while (
    writeWaiters.length === 0 &&
    activeReaders < MAX_CONCURRENT_CLI &&
    readWaiters.length > 0
  ) {
    activeReaders++;
    readWaiters.shift()!();
  }
}

async function withCliSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeWriter || writeWaiters.length > 0 || activeReaders >= MAX_CONCURRENT_CLI) {
    await new Promise<void>((resolve) => readWaiters.push(resolve));
  } else {
    activeReaders++;
  }
  try {
    return await fn();
  } finally {
    activeReaders--;
    pumpCliSlots();
  }
}

async function withExclusiveCliSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeWriter || activeReaders > 0) {
    await new Promise<void>((resolve) => writeWaiters.push(resolve));
  } else {
    activeWriter = true;
  }
  try {
    return await fn();
  } finally {
    activeWriter = false;
    pumpCliSlots();
  }
}

let root: string;

beforeAll(async () => {
  root = makeTempBrain();
  const idx = await runCli(root, ["index", "--json"]);
  expect(idx.code).toBe(0);
});

afterAll(() => cleanup(root));

describe("search", () => {
  test.concurrent("FTS mode returns the { results, warnings } envelope", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "search",
        "navigation",
        "--mode",
        "fts",
        "--json",
      ]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(Array.isArray(out.results)).toBe(true);
      expect(Array.isArray(out.warnings)).toBe(true);
      expect(out.results.length).toBeGreaterThan(0);
      const first = out.results[0];
      for (const field of ["path", "title", "type", "snippet", "score"]) {
        expect(first).toHaveProperty(field);
      }
    }));

  test.concurrent("a result carries the document's deadline and freshness fields", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["search", "raft", "--mode", "fts", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      const status = out.results.find(
        (r: { path: string }) => r.path === "projects/active/raft/status.md",
      );
      expect(status).toBeDefined();
      expect(status.deadline).toBe("2026-07-29");
      expect(status.updated).toBe("2026-06-30");
    }));

  test.concurrent("--chunks adds each result's matching chunks; without it the results carry none", () =>
    withCliSlot(async () => {
      const withChunks = JSON.parse(
        (await runCli(root, ["search", "pine deck", "--mode", "fts", "--chunks", "--json"])).stdout,
      );
      const first = withChunks.results[0];
      expect(first.chunks.length).toBeGreaterThan(0);
      const source = readFileSync(join(root, first.path), "utf-8");
      for (const chunk of first.chunks) {
        expect(Object.keys(chunk).sort()).toEqual([
          "chunk_index",
          "content",
          "heading",
          "path",
          "score",
        ]);
        expect(chunk.path).toBe(first.path);
        // The chunk's heading is one of the file's own section headings.
        if (chunk.heading !== "(intro)")
          expect(source).toMatch(
            new RegExp(`^## ${chunk.heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"),
          );
      }
      const without = JSON.parse(
        (await runCli(root, ["search", "pine deck", "--mode", "fts", "--json"])).stdout,
      );
      expect(without.results.map((r: { path: string }) => r.path)).toEqual(
        withChunks.results.map((r: { path: string }) => r.path),
      );
      for (const r of without.results) expect(r).not.toHaveProperty("chunks");
    }));

  test.concurrent("--chunks on a filter-only search gives each result an empty chunks list", () =>
    withCliSlot(async () => {
      const out = JSON.parse(
        (await runCli(root, ["search", "--type", "note", "--chunks", "--json"])).stdout,
      );
      expect(out.results.length).toBeGreaterThan(0);
      for (const r of out.results) expect(r.chunks).toEqual([]);
    }));

  test.concurrent("hybrid mode without a key degrades to FTS with a warning", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "search",
        "star guide",
        "--mode",
        "hybrid",
        "--json",
      ]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(Array.isArray(out.results)).toBe(true);
      expect(out.warnings.some((w: string) => /vector search/i.test(w))).toBe(true);
    }));

  test.concurrent("no query and no filter is a usage error (exit 1)", () =>
    withCliSlot(async () => {
      const { code } = await runCli(root, ["search", "--json"]);
      expect(code).toBe(1);
    }));

  test.concurrent("--deadline-from with --sort deadline puts the next deadline first", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "search",
        "status",
        "--deadline-from",
        "2026-07-12",
        "--sort",
        "deadline",
        "--json",
      ]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(Array.isArray(out.warnings)).toBe(true);
      expect(out.results[0]?.path).toBe("projects/active/raft/status.md");
    }));

  test.concurrent("an invalid date is a usage error (exit 1) naming the flag, not an empty result", () =>
    withCliSlot(async () => {
      for (const args of [
        ["--updated-since", "2026-02-30"],
        ["--deadline-to", "tomorrow"],
        ["--deadline-from"],
      ]) {
        const { stdout, stderr, code } = await runCli(root, [
          "search",
          "status",
          ...args,
          "--json",
        ]);
        expect({ args, code }).toEqual({ args, code: 1 });
        expect(stderr).toContain(args[0]!);
        expect(stdout).not.toContain("results");
      }
    }));

  test.concurrent("an unknown --sort is a usage error (exit 1)", () =>
    withCliSlot(async () => {
      const { stderr, code } = await runCli(root, [
        "search",
        "status",
        "--sort",
        "newest",
        "--json",
      ]);
      expect(code).toBe(1);
      expect(stderr).toContain("--sort");
    }));
});

// #1352: flag values go through one typed accessor (cli/flags.ts). A malformed
// one is a usage error (exit 1, message on stderr, nothing on stdout) in both
// output modes, and is refused before any query runs.
describe("malformed flag values", () => {
  const whole = (flag: string, got: string) =>
    `--${flag} must be a whole number of 1 or more, got ${got}`;
  const invalid: Array<[string, string[], string]> = [
    ["search --limit abc", ["search", "raft", "--limit", "abc"], whole("limit", '"abc"')],
    ["search --limit 0", ["search", "raft", "--limit", "0"], whole("limit", '"0"')],
    ["search --limit -5", ["search", "raft", "--limit", "-5"], whole("limit", '"-5"')],
    ["search --limit 1.5", ["search", "raft", "--limit", "1.5"], whole("limit", '"1.5"')],
    ["search --limit 10abc", ["search", "raft", "--limit", "10abc"], whole("limit", '"10abc"')],
    [
      "search --mode bogus",
      ["search", "raft", "--mode", "bogus"],
      '--mode must be one of fts, vector, hybrid, got "bogus"',
    ],
    ["a bare search --type", ["search", "raft", "--type"], "--type needs a value"],
    [
      "search --tag before another flag",
      ["search", "raft", "--tag", "--mode", "fts"],
      "--tag needs a value",
    ],
    [
      "list --tag before another flag",
      ["list", "--tag", "--status", "active"],
      "--tag needs a value",
    ],
    [
      "context --max-tokens abc",
      ["context", "raft", "--max-tokens", "abc"],
      whole("max-tokens", '"abc"'),
    ],
    ["briefing --limit abc", ["briefing", "--limit", "abc"], whole("limit", '"abc"')],
    // These two were usage errors before #1352 and keep their messages.
    [
      "search --sort bogus",
      ["search", "raft", "--sort", "bogus"],
      '--sort must be one of score, updated, deadline, got "bogus"',
    ],
    [
      "a malformed search --updated-since",
      ["search", "raft", "--updated-since", "yesterday"],
      '--updated-since needs a date written YYYY-MM-DD, got "yesterday"',
    ],
  ];
  for (const mode of ["--json", "--human"]) {
    for (const [what, args, message] of invalid) {
      test.concurrent(`${what} is a usage error in ${mode} mode, with no output`, () =>
        withCliSlot(async () => {
          const { stdout, stderr, code } = await runCli(root, [...args, mode]);
          expect({ code, stdout, stderr: stderr.trim() }).toEqual({
            code: 1,
            stdout: "",
            stderr: message,
          });
        }));
    }
  }

  // Without an index, a query fails with "Database not found". A malformed
  // flag reports itself instead, so it is refused before any query is tried.
  test.concurrent("a malformed flag is refused before the database is opened", async () => {
    const unindexed = makeTempBrain();
    try {
      const [valid, badResults, add] = await Promise.all([
        withCliSlot(() => runCli(unindexed, ["search", "raft", "--limit", "5", "--json"])),
        Promise.all(
          invalid
            .filter(([, args]) => args[0] !== "list")
            .map(([what, args, message]) =>
              withCliSlot(async () => ({
                what,
                message,
                bad: await runCli(unindexed, [...args, "--json"]),
              })),
            ),
        ),
        withCliSlot(() => runCli(unindexed, ["add", "Penelope weaves by day", "--tags", "--json"])),
      ]);
      expect({ code: valid.code, stderr: valid.stderr.trim() }).toEqual({
        code: 1,
        stderr: "Database not found. Run `brain index` first.",
      });
      for (const { what, message, bad } of badResults) {
        expect({ what, code: bad.code, stdout: bad.stdout, stderr: bad.stderr.trim() }).toEqual({
          what,
          code: 1,
          stdout: "",
          stderr: message,
        });
      }
      expect({ code: add.code, stdout: add.stdout, stderr: add.stderr.trim() }).toEqual({
        code: 1,
        stdout: "",
        stderr: "--tags needs a value",
      });
      expect(existsSync(join(unindexed, "brain.db"))).toBe(false);
    } finally {
      cleanup(unindexed);
    }
  });

  const paths = async (args: string[]) => {
    const { stdout, stderr, code } = await runCli(root, [
      "search",
      "raft",
      "--mode",
      "fts",
      ...args,
      "--json",
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return (JSON.parse(stdout) as { results: Array<{ path: string }> }).results.map((r) => r.path);
  };

  test.concurrent("a repeated --limit keeps its last value", () =>
    withCliSlot(async () => {
      const seven = await paths(["--limit", "7"]);
      expect(seven).toHaveLength(7);
      expect(await paths(["--limit", "5", "--limit", "7"])).toEqual(seven);
    }));

  test.concurrent("valid values keep their results: --limit 50 and --mode fts", () =>
    withCliSlot(async () => {
      const all = await paths(["--limit", "50"]);
      // The corpus has fewer than 20 raft matches, so 50 and the default agree.
      expect(all.length).toBeGreaterThan(7);
      expect(all.length).toBeLessThan(20);
      expect(await paths([])).toEqual(all);
    }));
});

describe("read", () => {
  test.concurrent("prints the whole file with no flag", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["read", "me/identity.md"]);
      expect(code).toBe(0);
      expect(stdout).toBe(readFileSync(join(root, "me/identity.md"), "utf-8") + "\n");
    }));

  test.concurrent("--section prints that section and no other", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "read",
        "me/identity.md",
        "--section",
        "How to Work With Odysseus",
      ]);
      expect(code).toBe(0);
      expect(stdout.startsWith("## How to Work With Odysseus\n")).toBe(true);
      expect(stdout).toContain("Name the cost and the next action");
      expect(stdout).not.toContain("## Current Identity");
    }));

  test.concurrent("--max-tokens over the file's size prints the outline, not the body", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["read", "me/identity.md", "--max-tokens", "50"]);
      expect(code).toBe(0);
      expect(stdout).toContain(
        "- ## Current Identity (~173 tokens)\n- ## How to Work With Odysseus (~51 tokens)\n",
      );
      expect(stdout).toContain('--section "<heading>"');
      expect(stdout).not.toContain("Name the cost");
    }));

  test.concurrent("an unknown --section is a usage error naming the available headings", () =>
    withCliSlot(async () => {
      const { stderr, code } = await runCli(root, [
        "read",
        "me/identity.md",
        "--section",
        "No Such Heading",
      ]);
      expect(code).toBe(1);
      expect(stderr).toContain(
        'available headings: "Current Identity", "How to Work With Odysseus"',
      );
    }));

  test.concurrent("--max-tokens must be a positive safe integer", async () => {
    const badChecks = await Promise.all(
      ["0", "-3", "1.5", "many", "9007199254740992"].map((bad) =>
        withCliSlot(async () => ({
          bad,
          code: (await runCli(root, ["read", "me/identity.md", "--max-tokens", bad])).code,
        })),
      ),
    );
    for (const check of badChecks) {
      expect(check).toEqual({ bad: check.bad, code: 1 });
    }
    const { code } = await withCliSlot(() =>
      runCli(root, ["read", "me/identity.md", "--max-tokens", "9007199254740991"]),
    );
    expect(code).toBe(0);
  });
});

describe("audit", () => {
  test.concurrent("returns the { issues, errors, warnings, infos, mustFix, informational } envelope", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["audit", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(Array.isArray(out.issues)).toBe(true);
      // The fixture corpus is dated, so it always has stale documents: an empty
      // list would pass every per-issue check below without running one.
      expect(out.issues.length).toBeGreaterThan(0);
      for (const issue of out.issues) {
        expect(typeof issue.path).toBe("string");
        // A path is a real document or a parenthesised sentinel, never both.
        if (issue.path.startsWith("(")) {
          expect(["(corpus)", "(module)"]).toContain(issue.path);
        } else {
          expect(existsSync(join(root, issue.path))).toBe(true);
        }
        expect(["error", "warning", "info"]).toContain(issue.severity);
        expect(typeof issue.category).toBe("string");
        expect(typeof issue.message).toBe("string");
        if ("suggestion" in issue) expect(typeof issue.suggestion).toBe("string");
        // Assets are excluded — no issue should point at a binary asset.
        expect(issue.path).not.toMatch(/\.(png|pdf|jpe?g)$/i);
      }
      expect(
        out.issues.some((i: { suggestion?: string }) => typeof i.suggestion === "string"),
      ).toBe(true);
      // The fixture's tags are mostly singletons, so the corpus-wide check fires.
      expect(out.issues.find((i: { category: string }) => i.category === "tag-noise")?.path).toBe(
        "(corpus)",
      );

      const count = (severity: string) =>
        out.issues.filter((i: { severity: string }) => i.severity === severity).length;
      expect(out.errors).toBe(count("error"));
      expect(out.warnings).toBe(count("warning"));
      expect(out.infos).toBe(count("info"));
      // #394: must-fix and informational totals, over the same findings.
      expect(out.mustFix).toBe(out.errors + out.warnings);
      expect(out.informational).toBe(out.infos);
      expect(out.warnings).toBeGreaterThan(0);
      expect(out.infos).toBeGreaterThan(0);
    }));

  test.concurrent("groups the fixture's markers per document, both info, with count and examples (#394)", () =>
    withCliSlot(async () => {
      const { stdout } = await runCli(root, ["audit", "--json"]);
      const markers = (JSON.parse(stdout).issues as Array<{ category: string }>).filter(
        (i) => i.category === "todo" || i.category === "verify",
      );
      expect(markers).toEqual([
        // Documents in path order.
        expect.objectContaining({
          category: "verify",
          path: "notes/quick-note-eagle.md",
          severity: "info",
          count: 1,
          examples: ["[VERIFY: confirm who saw the eagle and whether the report is first-hand]"],
        }),
        expect.objectContaining({
          category: "todo",
          path: "notes/quick-note-water.md",
          severity: "info",
          count: 1,
          examples: ["[TODO: measure the cask opening before cutting the blank]"],
        }),
      ]);
    }));

  test.concurrent("reports the fixture's broken links as warnings, the same ones brain validate reports (#394)", () =>
    withCliSlot(async () => {
      const audited = JSON.parse((await runCli(root, ["audit", "--json"])).stdout).issues as Array<{
        category: string;
        path: string;
        severity: string;
        message: string;
      }>;
      const broken = audited
        .filter((i) => i.category === "broken-link")
        .map((i) => [i.path, i.severity, i.message]);
      expect(broken).toEqual([
        ["context/current-focus.md", "warning", "Unresolved wiki-link: [[does-not-exist]]"],
        ["notes/quick-note-eagle.md", "warning", "Unresolved wiki-link: [[does-not-exist]]"],
      ]);
      const validated = JSON.parse((await runCli(root, ["validate", "--json"])).stdout)
        .issues as Array<{
        file: string;
        level: string;
        message: string;
      }>;
      expect(
        validated
          .filter((i) => i.message.includes("wiki-link"))
          .map((i) => [i.file, i.level, i.message]),
      ).toEqual(broken);
    }));
  test.concurrent("reports the fixture's one drifted fact, on long-bio.md (#392)", () =>
    withCliSlot(async () => {
      const { stdout } = await runCli(root, ["audit", "--json"]);
      const drift = (
        JSON.parse(stdout).issues as Array<{ category: string; path: string; message: string }>
      ).filter((i) => i.category === "fact-drift");
      expect(drift).toEqual([
        expect.objectContaining({
          path: "me/basics/long-bio.md",
          message: "troy_fell: found 2015, canonical 2016",
        }),
      ]);
    }));

  test.concurrent("the fixture corpus repeats no paragraph (#431)", () =>
    withCliSlot(async () => {
      const { stdout } = await runCli(root, ["audit", "--json"]);
      const issues = JSON.parse(stdout).issues as Array<{ category: string }>;
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.filter((i) => i.category === "repeated-text")).toEqual([]);
    }));
});

describe("index", () => {
  test("emits an IndexStats object", () =>
    withExclusiveCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["index", "--json"]);
      expect(code).toBe(0);
      const stats = JSON.parse(stdout);
      for (const field of [
        "total",
        "added",
        "updated",
        "deleted",
        "unchanged",
        "chunks",
        "embeddings",
        "assets",
        "graphMs",
        "graphNodes",
      ]) {
        expect(typeof stats[field]).toBe("number");
      }
      expect(stats.total).toBeGreaterThan(0);
    }));
});

describe("list", () => {
  test.concurrent("returns a plain array of documents", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["list", "--type", "health", "--json"]);
      expect(code).toBe(0);
      const results = JSON.parse(stdout);
      expect(Array.isArray(results)).toBe(true);
      expect(results.length).toBeGreaterThan(0);
      for (const doc of results) {
        expect(doc.type).toBe("health");
        for (const field of ["path", "title", "relevance", "status", "updated", "snippet"]) {
          expect(typeof doc[field]).toBe("string");
        }
        // Nullable: no summary in the frontmatter, no tags on the document.
        for (const field of ["summary", "tags"]) {
          expect(doc).toHaveProperty(field);
          expect(doc[field] === null || typeof doc[field] === "string").toBe(true);
        }
        // A filter has no query to rank against.
        expect(doc.score).toBe(0);
      }
      // Every health fixture is tagged, so this is the comma-joined form.
      expect(results[0].tags).toContain(", ");
    }));

  test.concurrent("a document's deadline is listed, and null where it sets none", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "list",
        "--type",
        "project",
        "--limit",
        "100",
        "--json",
      ]);
      expect(code).toBe(0);
      const results = JSON.parse(stdout) as Array<{ path: string; deadline: string | null }>;
      const status = results.find((d) => d.path === "projects/active/raft/status.md");
      expect(status?.deadline).toBe("2026-07-29");
      expect(results.some((d) => d.deadline === null)).toBe(true);
    }));
});

// #3643: --path-prefix, --overview and --cursor print one bounded page of the
// shared paged listing; without them the bare array above is unchanged.
describe("list paged discovery", () => {
  type Page = {
    documents: Array<Record<string, unknown>>;
    next_cursor: string | null;
    total: number;
    warnings: string[];
  };
  const paged = async (args: string[]) => {
    const { stdout, stderr, code } = await runCli(root, ["list", ...args, "--json"]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return JSON.parse(stdout) as Page;
  };

  test.concurrent("prints { documents, next_cursor, total, warnings } and pages to the end", () =>
    withCliSlot(async () => {
      const first = await paged([
        "--path-prefix",
        "projects/active/raft",
        "--overview",
        "--limit",
        "2",
      ]);
      expect(Object.keys(first)).toEqual(["documents", "next_cursor", "total", "warnings"]);
      expect(first.documents).toHaveLength(2);
      expect(first.next_cursor).toBeString();
      const rest = await paged([
        "--path-prefix",
        "projects/active/raft",
        "--overview",
        "--limit",
        "100",
        "--cursor",
        first.next_cursor!,
      ]);
      expect(rest.next_cursor).toBeNull();
      const paths = [...first.documents, ...rest.documents].map((d) => d.path);
      expect(paths.length).toBe(first.total);
      expect(new Set(paths).size).toBe(first.total);
      expect(paths.every((p) => (p as string).startsWith("projects/active/raft/"))).toBe(true);
      const status = [...first.documents, ...rest.documents].find(
        (d) => d.path === "projects/active/raft/status.md",
      );
      expect(status).toMatchObject({
        updated: "2026-06-30",
        deadline: "2026-07-29",
        summary: "Latest planning check and next action for leaving Ogygia",
      });
      expect(typeof status!.indexed_body_bytes).toBe("number");
    }));

  test.concurrent("a bad prefix or cursor is a usage error with no output", () =>
    withCliSlot(async () => {
      for (const [args, message] of [
        [
          ["--path-prefix", "../outside"],
          "--path-prefix: path_prefix must be a root-relative folder",
        ],
        [["--cursor", "nope"], "--cursor: cursor is not a cursor this listing issued"],
      ] as const) {
        const { stdout, stderr, code } = await runCli(root, ["list", ...args, "--json"]);
        expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
        expect(stderr).toContain(message);
      }
    }));

  test.concurrent("--overview does not swallow the next argument", () =>
    withCliSlot(async () => {
      const page = await paged(["--overview", "--type", "health", "--limit", "1"]);
      expect(page.documents[0]!.type).toBe("health");
    }));
});

// #1351: --limit is a whole number from 1 to 100, default 20. Anything else is
// a usage error that runs no query, in both output modes.
describe("list --limit", () => {
  const listed = async (args: string[]) => {
    const { stdout, stderr, code } = await runCli(root, ["list", ...args, "--json"]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return JSON.parse(stdout) as unknown[];
  };

  test.concurrent("omitted, it lists 20; 1 and 100 are accepted", () =>
    withCliSlot(async () => {
      const all = await listed(["--limit", "100"]);
      // The corpus holds more than the default, so 20 is the limit, not the corpus.
      expect(all.length).toBeGreaterThan(20);
      expect(all.length).toBeLessThanOrEqual(100);
      expect(await listed([])).toHaveLength(20);
      expect(await listed(["--limit", "1"])).toHaveLength(1);
    }));

  const MESSAGE = "--limit must be a whole number from 1 to 100";
  const invalid: Array<[string, string[]]> = [
    ["a non-number", ["--limit", "abc"]],
    ["a number with trailing text", ["--limit", "10abc"]],
    ["a fraction", ["--limit", "1.5"]],
    ["zero", ["--limit", "0"]],
    ["a negative", ["--limit", "-1"]],
    ["101", ["--limit", "101"]],
    ["a missing value", ["--limit"]],
    ["a value-less flag before another flag", ["--limit", "--type", "health"]],
  ];
  for (const mode of ["--json", "--human"]) {
    for (const [what, args] of invalid) {
      test.concurrent(`${what} is a usage error in ${mode} mode, with no output`, () =>
        withCliSlot(async () => {
          const { stdout, stderr, code } = await runCli(root, ["list", ...args, mode]);
          expect({ code, stdout, stderr: stderr.trim() }).toEqual({
            code: 1,
            stdout: "",
            stderr: MESSAGE,
          });
        }));
    }
  }

  // Without an index, a query fails with "Database not found". An invalid
  // limit reports itself instead, so it is refused before any query is tried.
  test.concurrent("an invalid limit is refused before the database is opened", () =>
    withCliSlot(async () => {
      const unindexed = makeTempBrain();
      try {
        const valid = await runCli(unindexed, ["list", "--limit", "5", "--json"]);
        expect({ code: valid.code, stderr: valid.stderr.trim() }).toEqual({
          code: 1,
          stderr: "Database not found. Run `brain index` first.",
        });
        for (const value of ["10abc", "101"]) {
          const bad = await runCli(unindexed, ["list", "--limit", value, "--json"]);
          expect({ code: bad.code, stdout: bad.stdout, stderr: bad.stderr.trim() }).toEqual({
            code: 1,
            stdout: "",
            stderr: MESSAGE,
          });
        }
      } finally {
        cleanup(unindexed);
      }
    }));
});

describe("add", () => {
  test.concurrent("reports the capture it wrote", () =>
    withCliSlot(async () => {
      const brain = makeTempBrain();
      try {
        const { stdout, code } = await runCli(brain, [
          "add",
          "--type",
          "note",
          "--title",
          "Contract capture",
          "--json",
          "--",
          "Moonrise over the ridge.",
        ]);
        expect(code).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.action).toBe("created");
        expect(out.path).toBe("notes/contract-capture.md");
        expect(out.title).toBe("Contract capture");
        expect(out.type).toBe("note");
        expect(out.indexed).toBe(true);
        // Present only when indexing failed after the file was written.
        expect(out).not.toHaveProperty("indexError");
      } finally {
        cleanup(brain);
      }
    }));

  test.concurrent("reports a capture whose reindex failed, with the reason", () =>
    withCliSlot(async () => {
      const brain = makeTempBrain();
      try {
        expect((await runCli(brain, ["index", "--json"])).code).toBe(0);
        // Refuse every new document row, so the file is written and the
        // reindex after it throws.
        const db = new Database(join(brain, ".brain-index", "brain.db"));
        db.run(
          "CREATE TRIGGER refuse_index BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'contract test: index refused'); END",
        );
        db.close();

        const { stdout, code } = await runCli(brain, [
          "add",
          "--type",
          "note",
          "--title",
          "Refused capture",
          "--json",
          "--",
          "Clouds all night.",
        ]);
        expect(code).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.action).toBe("created");
        expect(out.path).toBe("notes/refused-capture.md");
        expect(readFileSync(join(brain, out.path), "utf-8")).toContain("Clouds all night.");
        expect(out.indexed).toBe(false);
        expect(out.indexError).toBe("contract test: index refused");
      } finally {
        cleanup(brain);
      }
    }));
});

describe("sync", () => {
  // Bare `brain sync` runs the whole sync and hands the agent only what the
  // rules left — here a file nothing could classify. Human mode prints the
  // report, then the agent's text; machine mode one `{ run, agent }` result
  // (#290). A stub runner stands in so nothing real is launched.
  test.concurrent("human mode: the report, then the agent's text; machine mode: one result", () =>
    withCliSlot(async () => {
      const brain = makeTempBrain({ empty: true });
      const remote = mkdtempSync(join(tmpdir(), "brain-contract-remote-"));
      // Signing is switched off per command (#3485): an environment-scoped
      // GIT_CONFIG_COUNT outranks the repository-local setting below, and both
      // the fixture's commit and the one `brain sync` makes would try to sign.
      const unsigned = withoutSigning(keylessEnv(brain));
      try {
        writeFileSync(
          join(brain, "brain.config.ts"),
          `import { defineConfig } from "@schlessera/brain";
export default defineConfig({
  agentRunner: {
    id: "stub",
    capabilities: { streaming: false, skills: true },
    async run(prompt: string) { return "stub agent ran " + prompt; },
  },
});
`,
        );
        writeFileSync(
          join(brain, ".gitignore"),
          "node_modules\nbrain.db\nbrain.db-*\n.agents/skills/\n.claude/skills/\n",
        );
        Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", remote]);
        git(brain, "init", "-q", "-b", "main");
        git(brain, "config", "user.name", "Odysseus");
        git(brain, "config", "user.email", "odysseus@example.test");
        git(brain, "config", "commit.gpgsign", "false");
        git(brain, "add", "-A");
        git(brain, "commit", "-qm", "fixture");
        git(brain, "remote", "add", "origin", remote);
        git(brain, "push", "-q", "origin", "main");
        writeFileSync(join(brain, "survey.xyz"), "eagle survey grid\n");

        // An output flag is not a verb: `--human` is the text…
        const human = await runCli(brain, ["sync", "--human"], unsigned);
        expect(human.code).toBe(0);
        expect(human.stdout).toStartWith("brain sync: complete\n");
        expect(human.stdout).toContain("  unknown: survey.xyz\n");
        expect(human.stdout).toEndWith("\nstub agent ran /sync\n");
        expect(() => JSON.parse(human.stdout)).toThrow();

        // …and `--json`, or a stdout that is not a terminal, the one result.
        for (const flags of [[], ["--json"]]) {
          const { stdout, code } = await runCli(brain, ["sync", ...flags], unsigned);
          expect(code).toBe(0);
          const body = JSON.parse(stdout);
          expect(body.run.status).toBe("complete");
          expect(body.run.report).toContain("  unknown: survey.xyz");
          // The stub reports no runtime: invoked, and nothing claimed for it.
          expect(body.agent).toEqual({
            invoked: true,
            runner: "stub",
            outcome: "success",
            runtime: null,
            text: "stub agent ran /sync",
          });
        }

        const unknown = await runCli(brain, ["sync", "--not-a-flag"], unsigned);
        expect(unknown.code).toBe(1);
        expect(unknown.stderr).toContain("Unknown flag: --not-a-flag");
      } finally {
        cleanup(brain);
        cleanup(remote);
      }
    }));
});

describe("module list", () => {
  test.concurrent("returns the { enabled, available } payload the cron emitter reads", () =>
    withCliSlot(async () => {
      const brain = makeTempBrain({ empty: true });
      try {
        mkdirSync(join(brain, "modules/stub"), { recursive: true });
        writeFileSync(
          join(brain, "modules/stub/module.ts"),
          `import { defineModule } from "@schlessera/brain";
import { z } from "zod";
export default defineModule({
  name: "stub",
  configSchema: z.object({}).strict(),
  setup: () => ({
    taxonomy: { types: { stubnote: { dir: "stubnotes" } } },
    commands: { stub: async () => ({ summary: "stub", async run() { return 0; } }) },
    tools: {
      second: async () => { throw new Error("list must not import tool definitions"); },
      first: async () => { throw new Error("list must not import tool definitions"); },
    },
    cron: [{ name: "stub-nightly", schedule: "0 3 * * *", command: "stub run" }],
  }),
});
`,
        );
        writeFileSync(
          join(brain, "modules/stub/package.json"),
          JSON.stringify({ name: "stub", description: "A stub module" }),
        );
        writeFileSync(
          join(brain, "package.json"),
          JSON.stringify({ dependencies: { "@schlessera/brain-module-example": "^1.0.0" } }),
        );
        writeFileSync(
          join(brain, "brain.config.ts"),
          `import { defineConfig } from "@schlessera/brain";
export default defineConfig({ modules: { "./modules/stub": {}, "./modules/empty": {} } });
`,
        );
        mkdirSync(join(brain, "modules/empty"), { recursive: true });
        writeFileSync(
          join(brain, "modules/empty/module.ts"),
          'export default { name: "empty", setup: () => ({}) };',
        );

        const { stdout, code } = await runCli(brain, ["module", "list", "--json"]);
        expect(code).toBe(0);
        const out = JSON.parse(stdout);
        expect(out.enabled).toHaveLength(2);
        const [mod, empty] = out.enabled;
        expect(mod.name).toBe("stub");
        expect(mod.key).toBe("./modules/stub");
        expect(mod.description).toBe("A stub module");
        expect(mod.types).toEqual(["stubnote"]);
        expect(mod.commands).toEqual(["stub"]);
        expect(mod.tools).toEqual(["stub_second", "stub_first"]);
        expect(empty.name).toBe("empty");
        expect(empty.tools).toEqual([]);
        expect(mod.cron).toEqual([
          { name: "stub-nightly", schedule: "0 3 * * *", command: "stub run" },
        ]);

        // Declared in package.json, not enabled, and not installed.
        expect(out.available).toEqual([
          { key: "@schlessera/brain-module-example", description: null, enabled: false },
        ]);
      } finally {
        cleanup(brain);
      }
    }));
});

describe("init --check", () => {
  test.concurrent("emits the preflight object", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["init", "--check", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(typeof out.bun.version).toBe("string");
      expect(out.bun.ok).toBe(true);
      expect(typeof out.git.repo).toBe("boolean");
      expect(typeof out.hooksPath.set).toBe("boolean");
      expect(out.hooksPath).toHaveProperty("value");
      expect(out.config).toMatchObject({ exists: true, valid: true, initialized: true });
      expect(typeof out.config.path).toBe("string");
      expect(out.contentDirs.present.length).toBeGreaterThan(0);
      expect(Array.isArray(out.contentDirs.missing)).toBe(true);
      // Keyless harness: both are reported, as absent.
      expect(out.keys).toEqual({ GEMINI_API_KEY: false, ANTHROPIC_API_KEY: false });
    }));
});

describe("graph", () => {
  test("compute --json emits the rebuild summary", () =>
    withExclusiveCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["graph", "compute", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      for (const field of [
        "nodes",
        "edges",
        "brokenLinks",
        "components",
        "communities",
        "reachable",
        "durationMs",
      ]) {
        expect(typeof out[field]).toBe("number");
      }
      expect(out.nodes).toBeGreaterThan(0);
      expect(out).toHaveProperty("root");
      expect(typeof out.layoutSkipped).toBe("boolean");
    }));

  test("stats --json emits counts, the algorithm settings and communities", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["graph", "stats", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(typeof out.computedAt).toBe("string");
      for (const field of ["nodes", "edges", "brokenLinks", "components", "reachable"]) {
        expect(typeof out[field]).toBe("number");
      }
      expect(out).toHaveProperty("root");
      expect(typeof out.layoutSkipped).toBe("boolean");
      expect(typeof out.algo).toBe("object");
      expect(out.algo).not.toBeNull();
      expect(out.communities.length).toBeGreaterThan(0);
    }));

  test("export --json emits { nodes, edges, truncated } for the three view modes", async () => {
    const exports = await Promise.all(
      [
        ["--mode", "clusters"],
        ["--mode", "discovery"],
        ["--mode", "local", "--center", "me/identity.md"],
      ].map((args) => withCliSlot(() => runCli(root, ["graph", "export", ...args, "--json"]))),
    );
    for (const { stdout, code } of exports) {
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(Array.isArray(out.nodes)).toBe(true);
      expect(Array.isArray(out.edges)).toBe(true);
      expect(typeof out.truncated).toBe("boolean");
    }
  });

  test("export --mode maintenance --json emits the findings", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "graph",
        "export",
        "--mode",
        "maintenance",
        "--json",
      ]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(out.staleDays).toBe(180);
      expect(out).toHaveProperty("root");
      for (const field of ["orphans", "unreachable", "brokenLinks", "stale"]) {
        expect(Array.isArray(out[field])).toBe(true);
      }
      expect(out.orphans.length).toBeGreaterThan(0);
    }));
});

describe("briefing", () => {
  test.concurrent("runs and emits mechanical text (exit 0)", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["briefing"]);
      expect(code).toBe(0);
      expect(stdout).toContain("## Current Focus");
    }));
});

describe("context", () => {
  test.concurrent("emits plain-text markdown, not JSON", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, [
        "context",
        "navigation",
        "--max-tokens",
        "1000",
      ]);
      expect(code).toBe(0);
      expect(() => JSON.parse(stdout)).toThrow();
      expect(stdout).toContain("##");
    }));
});

describe("validate", () => {
  test.concurrent("exits 0 on the clean corpus", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["validate", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      expect(out.ok).toBe(true);
      expect(out.errors).toBe(0);
    }));
});

describe("okf", () => {
  test("exports the indexed fixture scope with repeated excludes and checks it", () =>
    withExclusiveCliSlot(async () => {
      const exported = await runCli(root, [
        "okf",
        "export",
        "--exclude",
        "health",
        "--exclude",
        "journal",
        "--no-assets",
        "--json",
      ]);
      expect(exported.code).toBe(0);
      const report = JSON.parse(exported.stdout);
      expect(report.filesExported).toBeGreaterThan(0);
      expect(report.assetsCopied).toBe(0);
      expect(report.topLevelDirectories).not.toContain("health");
      expect(report.topLevelDirectories).not.toContain("journal");

      const checked = await runCli(root, ["okf", "check", "--json"]);
      expect(checked.code).toBe(0);
      expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, errors: 0 });
    }));
});

describe("eval", () => {
  // The set lives outside the brain root so it cannot change any count the
  // other tests in this file pin.
  test.concurrent("returns the { schema_version, meta, rows, per_query, warnings } envelope", () =>
    withCliSlot(async () => {
      const dir = mkdtempSync(join(tmpdir(), "brain-eval-set-"));
      try {
        const set = join(dir, "retrieval.jsonl");
        writeFileSync(
          set,
          [
            {
              id: "scope",
              q: "star bearings orientation",
              class: "exact",
              expected: ["studies/star-bearings.md"],
            },
            { id: "none", q: "star guide", class: "no-answer", expected: [] },
          ]
            .map((q) => JSON.stringify(q))
            .join("\n"),
        );
        const { stdout, code } = await runCli(root, [
          "eval",
          "--set",
          set,
          "--mode",
          "fts",
          "--json",
        ]);
        expect(code).toBe(0);
        const out = JSON.parse(stdout);
        expect(Object.keys(out).sort()).toEqual([
          "meta",
          "per_query",
          "rows",
          "schema_version",
          "warnings",
        ]);
        expect(out.schema_version).toBe(1);
        expect(Object.keys(out.meta).sort()).toEqual([
          "documents",
          "embedding_model",
          "k",
          "modes",
          "now",
          "pool",
          "queries",
          "rerank",
          "reranker",
          "set",
          "set_sha256",
          "source",
          "version",
        ]);
        expect(out.meta).toMatchObject({
          version: packageVersion(),
          queries: 2,
          modes: ["fts"],
          k: [1, 3, 10],
        });
        expect(out.rows.length).toBeGreaterThan(0);
        for (const row of out.rows) {
          expect(Object.keys(row).sort()).toEqual([
            "class",
            "current_first",
            "hit_at",
            "mode",
            "mrr_at_10",
            "n",
            "oracle",
            "top1_score_median",
          ]);
        }
        expect(out.per_query).toHaveLength(2);
        for (const query of out.per_query) {
          expect(Object.keys(query).sort()).toEqual([
            "class",
            "current_first",
            "expected",
            "hit_at",
            "id",
            "mode",
            "q",
            "rank",
            "rr",
            "top",
            "top1_score",
          ]);
        }
        expect(out.warnings).toEqual([]);
      } finally {
        cleanup(dir);
      }
    }));
});

describe("stats", () => {
  // The additive guarantee, at the machine surface: `brain stats --json` grew
  // `health` and `size`, and every field a consumer already reads is still
  // there under the same name. A rename fails here. Every one keeps its type
  // too, except `embeddings`, which became `number | null` in 0.37.0 (#169);
  // it is a number here because this corpus's vector table can be counted.
  test.concurrent("keeps every pre-existing field and adds the health/size blocks", () =>
    withCliSlot(async () => {
      const { stdout, code } = await runCli(root, ["stats", "--json"]);
      expect(code).toBe(0);
      const out = JSON.parse(stdout);

      for (const field of ["documents", "tags", "links", "brokenLinks", "chunks", "embeddings"]) {
        expect(typeof out[field]).toBe("number");
      }
      for (const field of ["byType", "byStatus", "byRelevance"]) {
        expect(typeof out[field]).toBe("object");
        expect(out[field]).not.toBeNull();
        expect(Array.isArray(out[field])).toBe(false);
      }

      // This link-bearing fixture has a known numeric ratio; malformed JSON
      // values (including a missing field) must fail at the machine boundary.
      expect(out.health.brokenLinkRate).toBeCloseTo(2 / 37, 10);
      // The keyless fixture has no embedding coverage. Full coverage and the
      // absent/empty-table null states also remain in cli-vector-stats.test.ts.
      expect(out.health.embeddingCoverage).toBeNull();
      for (const field of ["stale", "orphans", "untagged"]) {
        expect(typeof out.health[field]).toBe("number");
      }
      expect(typeof out.health.thresholds.coverageFloor).toBe("number");
      expect(typeof out.health.thresholds.brokenLinkCeiling).toBe("number");

      expect(typeof out.size.corpus.bytes).toBe("number");
      expect(typeof out.size.corpus.files).toBe("number");
      expect(out.size.corpus.files).toBeGreaterThan(0);
      expect(typeof out.size.db.tables.documents).toBe("number");
      expect(out.size.db.bytes).toBeGreaterThan(0);
    }));
});

describe("output mode + exit codes", () => {
  test.concurrent("non-TTY stdout defaults to JSON without --json", () =>
    withCliSlot(async () => {
      const { stdout } = await runCli(root, ["stats"]);
      expect(() => JSON.parse(stdout)).not.toThrow();
    }));

  test.concurrent("--human forces non-JSON output", () =>
    withCliSlot(async () => {
      const { stdout } = await runCli(root, ["stats", "--human"]);
      expect(() => JSON.parse(stdout)).toThrow();
      expect(stdout).toContain("Brain Statistics");
    }));

  test.concurrent("global surface is discoverable and unknown commands exit 1", async () => {
    const [help, vLong, vShort, nestedVersion, bogus] = await Promise.all([
      withCliSlot(() => runCli(root, ["--help"])),
      withCliSlot(() => runCli(root, ["--version"])),
      withCliSlot(() => runCli(root, ["-v"])),
      withCliSlot(() => runCli(root, ["add", "-v"])),
      withCliSlot(() => runCli(root, ["bogus-command"])),
    ]);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/^\s*mcp\s+Start the stdio MCP server$/m);

    // The chat server parses this as SemVer and refuses to boot below its
    // minimum, so it is the bare version and a newline, nothing else.
    for (const version of [vLong, vShort]) {
      expect(version.code).toBe(0);
      expect(version.stdout).toBe(`${packageVersion()}\n`);
    }

    expect(nestedVersion.stdout.trim()).not.toMatch(/^\d+\.\d+\.\d+$/);

    expect(bogus.code).toBe(1);
    expect(bogus.stderr).toContain("Unknown command");
  });

  test.concurrent("unknown flag exits 1", () =>
    withCliSlot(async () => {
      const { code } = await runCli(root, ["search", "x", "--not-a-flag"]);
      expect(code).toBe(1);
    }));

  test.concurrent("an unknown rerank mode is a usage error, not a silent fallback", () =>
    withCliSlot(async () => {
      const { code, stderr } = await runCli(root, [
        "search",
        "navigation",
        "--mode",
        "fts",
        "--rerank",
        "title",
        "--json",
      ]);
      expect(code).toBe(1);
      expect(stderr).toMatch(/Unknown rerank mode "title"/);
    }));

  test.concurrent("--rerank jev without a key keeps the lifecycle ordering and says so", () =>
    withCliSlot(async () => {
      const enabledRoot = makeTempBrain();
      try {
        writeFileSync(
          join(enabledRoot, "brain.config.ts"),
          "export default { reranker: { enabled: true } };\n",
        );
        expect((await runCli(enabledRoot, ["index", "--json"])).code).toBe(0);
        const res = await runCli(enabledRoot, [
          "search",
          "navigation",
          "--mode",
          "fts",
          "--rerank",
          "jev",
          "--json",
        ]);
        expect(res.code).toBe(0);
        const out = JSON.parse(res.stdout);
        expect(out.results.length).toBeGreaterThan(0);
        expect(
          out.warnings.some((w: string) =>
            /rerank "jev" unavailable: TYPESAFE_API_KEY not set/.test(w),
          ),
        ).toBe(true);
      } finally {
        cleanup(enabledRoot);
      }
    }));

  test.concurrent("--rerank-dry-run prints the jev request without a key and sends nothing", () =>
    withCliSlot(async () => {
      const res = await runCli(root, [
        "search",
        "navigation",
        "--mode",
        "fts",
        "--rerank",
        "jev",
        "--rerank-dry-run",
        "--json",
      ]);
      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out.warnings.some((w: string) => /rerank dry run \(jev:/.test(w))).toBe(true);
      const preview = JSON.parse(res.stderr.slice(res.stderr.indexOf("{")));
      expect(preview.url).toBe("https://api.typesafe.ai/v1/systemone");
      expect(preview.apiKeyEnv).toBe("TYPESAFE_API_KEY");
      expect(preview.questions.ranking.type).toBe("choice");
    }));

  test.concurrent("brain eval refuses --rerank jev it cannot run instead of scoring the fallback", () =>
    withCliSlot(async () => {
      const dir = mkdtempSync(join(tmpdir(), "brain-eval-set-"));
      try {
        const set = join(dir, "retrieval.jsonl");
        writeFileSync(
          set,
          JSON.stringify({
            id: "scope",
            q: "star bearings orientation",
            class: "exact",
            expected: ["studies/star-bearings.md"],
          }),
        );
        const res = await runCli(root, [
          "eval",
          "--set",
          set,
          "--mode",
          "fts",
          "--rerank",
          "jev",
          "--json",
        ]);
        expect(res.code).toBe(2);
        expect(res.stderr).toMatch(/--rerank jev cannot run/);
      } finally {
        cleanup(dir);
      }
    }));
});

/** Google machine envelopes through the bin and the CLI runner with a loopback MCP fake. */
describe("google", () => {
  let brain: string, home: string;
  const ROOT_UID = String(statSync("/").uid);
  beforeEach(() => {
    brain = makeTempBrain();
    home = mkdtempSync(join(tmpdir(), "brain-google-home-"));
    chmodSync(home, 0o700);
  });
  afterEach(() => {
    cleanup(brain);
    cleanup(home);
  });
  const google = (args: string[], env: Record<string, string> = {}) =>
    runCli(brain, ["google", ...args, "--json"], {
      BRAIN_GOOGLE_HOME: home,
      BRAIN_UI_GOOGLE_HOME: "",
      BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
      ...env,
    });

  test("google status reports local credential facts without evaluating repository config", async () => {
    writeFileSync(join(brain, "brain.config.ts"), 'throw new Error("must not evaluate config");\n');
    const result = await google(["status"]);
    expect(result.code).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({
      ok: true,
      operation: "status",
      data: {
        state: "unavailable",
        reason: "not_enabled",
        boundary: "standalone",
        home: { path: home, exists: true, ok: true },
        policy: { enabled: false },
        statement: expect.stringContaining("inside this boundary"),
      },
    });
    // `revocation` since #5124: a definite revocation's cause, null here; `disconnect` since #5571: a kept disconnect, null here.
    expect(Object.keys(out.data).sort()).toEqual([
      "account",
      "boundary",
      "connectedAt",
      "disconnect",
      "home",
      "policy",
      "reason",
      "revocation",
      "scopes",
      "state",
      "statement",
      "token",
    ]);
    expect(out.data.revocation, "GOOGLE_STATUS_NO_REVOCATION").toBeNull();
  });

  test("google connect and Gmail reads return unavailable envelopes without an account", async () => {
    for (const [args, operation] of [
      [["connect"], "connect"],
      [["gmail", "search", "from:penelope"], "gmail.search"],
    ] as const) {
      const result = await google([...args]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        operation,
        error: {
          code: "unavailable",
          reason: operation === "connect" ? "no_account" : "not_enabled",
        },
      });
    }
  });

  test("google CLI reads use the MCP fake and preserve success and refusal envelopes", async () => {
    googlePolicy(brain);
    await writeGoogleTokenFile(home, GOOGLE_TEST_RECORD, GOOGLE_TEST_KEY);
    const fake = fakeMcp(),
      saved = googleCommandDeps.create;
    googleCommandDeps.create = (root) =>
      createStandaloneGoogle({
        terminal: null,
        root,
        env: {
          BRAIN_GOOGLE_HOME: home,
          BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
          BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
        },
        fetch: fake.fetch,
        tokenFetch: fakeTokenFetch,
      });
    try {
      for (const [args, operation, kind] of [
        [["gmail", "search", "from:penelope"], "gmail.search", "search"],
        [["gmail", "read", "thread", "abc1"], "gmail.thread.get", "thread"],
        [["gmail", "read", "message", "abc2"], "gmail.message.get", "message"],
        [["gmail", "read", "draft", "r-12"], "gmail.draft.get", "draft"],
        [["gmail", "labels"], "gmail.labels.list", "labels"],
      ] as const) {
        const result = await runCliInProcess(brain, ["google", ...args, "--json"]);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, operation, data: { kind } });
        expect(Object.keys(JSON.parse(result.stdout)).sort()).toEqual(["data", "ok", "operation"]);
      }
      googlePolicy(brain, "  modes:\n    read: deny\n");
      const count = fake.requests.length;
      const denied = await runCliInProcess(brain, ["google", "gmail", "labels", "--json"]);
      expect(denied.code).toBe(1);
      expect(JSON.parse(denied.stdout)).toMatchObject({
        ok: false,
        operation: "gmail.labels.list",
        error: { code: "policy_denied", reason: "class_denied" },
      });
      expect(fake.requests).toHaveLength(count);
      googlePolicy(brain);
      const bad = fakeMcp({ tools: [] });
      try {
        googleCommandDeps.create = (root) =>
          createStandaloneGoogle({
            terminal: null,
            root,
            env: {
              BRAIN_GOOGLE_HOME: home,
              BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
              BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
            },
            fetch: bad.fetch,
            tokenFetch: fakeTokenFetch,
          });
        const result = await runCliInProcess(brain, ["google", "gmail", "labels", "--json"]);
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: false,
          operation: "gmail.labels.list",
          error: { code: "transport_incompatible", reason: "catalog_mismatch" },
        });
      } finally {
        bad.stop();
      }
    } finally {
      googleCommandDeps.create = saved;
      fake.stop();
    }
  });

  test("google status selects the host home and reports an unsafe standalone home", async () => {
    expect(
      JSON.parse((await google(["status"], { BRAIN_UI_GOOGLE_HOME: home })).stdout).data,
    ).toMatchObject({
      boundary: "host",
      statement: expect.stringContaining("does not check"),
      home: { source: "BRAIN_UI_GOOGLE_HOME", hostCheck: "not_checked" },
    });
    expect(
      JSON.parse((await google(["status"], { BRAIN_GOOGLE_HOME: join(brain, "google") })).stdout)
        .data.home,
    ).toMatchObject({ ok: false, reason: "home_inside_brain" });
  });

  test("google CLI search reports omissions only on stderr and keeps JSON stdout byte-identical", async () => {
    googlePolicy(brain, "  gmail:\n    hidden_labels: [Label_12]\n");
    await writeGoogleTokenFile(home, GOOGLE_TEST_RECORD, GOOGLE_TEST_KEY);
    const fake = fakeMcp({
      respond: (name, args) =>
        name === "search_threads"
          ? {
              data: {
                threads:
                  args.query === "empty"
                    ? []
                    : args.query === "visible"
                      ? [{ id: "abc3" }]
                      : args.query === "mixed"
                        ? [{ id: "abc1" }, { id: "abc3" }]
                        : args.query === "double"
                          ? [{ id: "abc1" }, { id: "abc2" }, { id: "abc3" }]
                          : [{ id: "abc1" }],
              },
            }
          : name === "get_thread"
            ? args.threadId === "abc3"
              ? {
                  data: {
                    id: "abc3",
                    messageCount: 1,
                    messages: [{ id: "abc31", labelIds: ["INBOX"] }],
                  },
                }
              : { result: { isError: true } }
            : undefined,
    });
    const saved = googleCommandDeps.create;
    googleCommandDeps.create = (root) =>
      createStandaloneGoogle({
        terminal: null,
        root,
        env: {
          BRAIN_GOOGLE_HOME: home,
          BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
          BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
        },
        fetch: fake.fetch,
        tokenFetch: fakeTokenFetch,
      });
    const search = (query: string) =>
      runCliInProcess(brain, [
        "google",
        "gmail",
        "search",
        query,
        "--view",
        "structured",
        "--json",
      ]);
    try {
      const empty = await search("empty"),
        visible = await search("visible");
      expect([empty.code, visible.code, empty.stderr, visible.stderr]).toEqual([0, 0, "", ""]);
      expect(JSON.parse(visible.stdout).data.threads).toMatchObject([{ thread_id: "abc3" }]);
      for (const [query, expected] of [
        ["only", empty],
        ["mixed", visible],
      ] as const) {
        const result = await search(query);
        expect([result.code, result.stdout]).toEqual([0, expected.stdout]);
        expect(result.stderr).toBe(
          "Gmail search omitted 1 unreadable hit: upstream_error/tool_error.\n",
        );
      }
      const double = await search("double");
      expect([double.code, double.stdout]).toEqual([0, visible.stdout]);
      expect(double.stderr).toBe(
        "Gmail search omitted 2 unreadable hits: upstream_error/tool_error, upstream_error/tool_error.\n",
      );
      googlePolicy(brain);
      const open = await search("only");
      expect([open.code, open.stdout, open.stderr]).toEqual([0, empty.stdout, ""]);
    } finally {
      googleCommandDeps.create = saved;
      fake.stop();
    }
  });

  test("doctor's google-home check still reports placement", async () => {
    const result = await runCli(brain, ["doctor", "--json"], {
      BRAIN_GOOGLE_ROOT_UID: ROOT_UID,
      BRAIN_GOOGLE_HOME: join(brain, "state/google"),
    });
    expect(result.code).toBe(0);
    expect(
      JSON.parse(result.stdout).checks.find((check: { id: string }) => check.id === "google-home"),
    ).toMatchObject({ status: "fail", fix: expect.stringContaining("BRAIN_GOOGLE_HOME") });
  });
});

for (const mode of ["--json", "--human"])
  test(`google CLI ${mode} escapes terminal controls without changing mail values`, async () => {
    const f = googleFixture();
    await f.token();
    const subject = "Penelope\u001b\u009b\u0007\u202e\u2028\u2029\u{e0001} at the loom";
    const fake = fakeMcp({
      steps: {
        get_message: [{ data: { id: "abc2", threadId: "abc1", labelIds: ["INBOX"], subject } }],
      },
    });
    const saved = googleCommandDeps.create;
    googleCommandDeps.create = () =>
      f.service({ fetch: fake.fetch, tokenFetch: fakeTokenFetch, terminal: null });
    try {
      const result = await runCliInProcess(f.root, [
        "google",
        "gmail",
        "read",
        "message",
        "abc2",
        mode,
      ]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("\\u009b");
      expect(result.stdout).toContain("\\u202e");
      expect(result.stdout).not.toMatch(/[\u0080-\u009f\p{Cf}\u2028\u2029]/u);
      const parsed = JSON.parse(result.stdout);
      expect((mode === "--json" ? parsed.data : parsed).message.untrusted.subject).toBe(subject);
    } finally {
      googleCommandDeps.create = saved;
      fake.stop();
      f.dispose();
    }
  });
