// The rules of the citation checker, `scripts/check-citations.ts`, on in-memory
// trees, plus the one tree-wide rule that cannot drift with code: no citation
// into a private repository (#303).
//
// Whether every real citation still starts on its anchor is a release check,
// not a merge check (maintainer ruling, 2026-11-03): any PR that moves lines in
// a cited file drifts some other PR's citations, so failing every merge on it
// turned main red for documentation alone. That check is
// `experiments/decision-citations.test.ts`, which the experiment tier runs
// before every publish. The convention is in `docs/decisions/README.md`.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import {
  checkRecords,
  describe as describeReport,
  exceptionMismatches,
  parseCitations,
  ROOT,
  type Tree,
  failing as failsCheck,
  summarize,
} from "../scripts/check-citations.ts";

/** An in-memory tree, so the rules are exercised without touching real files. */
function tree(files: Record<string, string>): Tree {
  return { files: Object.keys(files), lines: (file) => files[file].split("\n") };
}

const SOURCE = [
  "// header",
  "export function enforcementHook() {",
  '  return "ask";',
  "}",
  "",
  "export function mutatingHook() {}",
].join("\n");

function check(record: string, files: Record<string, string> = { "src/hooks.ts": SOURCE }) {
  return checkRecords([{ doc: "docs/decisions/x.md", body: record }], tree(files), {});
}

describe("all documentation", () => {
  // Drift (a citation whose anchor moved, a stale exception, the convention's
  // own example) is a release check, not a merge check: it lives in
  // experiments/decision-citations.test.ts and runs in the experiment tier
  // before every publish (docs/decisions/README.md#citing-code). What stays
  // here cannot drift with code: a citation into a private repository.
  const reports = checkRecords();

  test("no citation points into a private repository (#303)", () => {
    const privateCitations = reports
      .filter((report) => report.verdict.kind === "private")
      .map(describeReport);
    expect(privateCitations).toEqual([]);
  });

  test("the check reads the records at all", () => {
    // A parser that found nothing would pass the test above trivially.
    expect(reports.filter((report) => report.verdict.kind === "anchored").length).toBeGreaterThan(
      100,
    );
  });
});

describe("an anchored citation", () => {
  test("passes while its range starts on the anchor", () => {
    const [report] = check("(`enforcementHook`, `src/hooks.ts:2-4`)");
    expect(report.verdict.kind).toBe("anchored");
  });

  test("goes red when a blank line is inserted above the cited symbol", () => {
    const shifted = SOURCE.replace("export function enforcementHook", "\nexport function enforcementHook");
    const [report] = check("(`enforcementHook`, `src/hooks.ts:2-4`)", { "src/hooks.ts": shifted });
    expect(report.verdict).toEqual({
      kind: "drifted",
      file: "src/hooks.ts",
      range: "2-4",
      found: [3],
    });
    // The message says where the anchor went, which is the whole point of
    // naming it.
    expect(describeReport(report)).toContain("it is at line 3");
  });

  test("goes red when the range starts inside the symbol rather than on it", () => {
    const [report] = check("(`enforcementHook`, `src/hooks.ts:3-4`)");
    expect(report.verdict.kind).toBe("drifted");
  });

  test("checks every range of a list against the same anchor", () => {
    const [report] = check("(`export function`, `src/hooks.ts:2,6`)");
    expect(report.verdict.kind).toBe("anchored");
    const [broken] = check("(`export function`, `src/hooks.ts:2,5`)");
    expect(broken.verdict.kind).toBe("drifted");
  });

  test("a bare `:line` continues the file cited before it", () => {
    const reports = check("(`enforcementHook`, `src/hooks.ts:2`) and (`mutatingHook`, `:6`)");
    expect(reports.map((report) => report.verdict.kind)).toEqual(["anchored", "anchored"]);
  });

  test("a span wrapped onto the next line is still one span", () => {
    // The newline is INSIDE the citation span, as markdown allows.
    const [report] = check("(`export function`, `src/hooks.ts:2,\n6`)");
    expect(report?.citation.ranges).toEqual([
      { start: 2, end: 2 },
      { start: 6, end: 6 },
    ]);
    expect(report.verdict.kind).toBe("anchored");
  });

  test("a shortened path resolves when one file ends with it", () => {
    const [report] = check("(`enforcementHook`, `hooks.ts:2`)");
    expect(report.verdict).toEqual({ kind: "anchored", file: "src/hooks.ts" });
  });

  test("an ambiguous short path resolves through the full path the record names", () => {
    const files = { "a/hooks.ts": SOURCE, "b/hooks.ts": "" };
    const [ambiguous] = check("(`enforcementHook`, `hooks.ts:2`)", files);
    expect(ambiguous.verdict.kind).toBe("unresolved");
    const reports = check("See `a/hooks.ts`. (`enforcementHook`, `hooks.ts:2`)", files);
    expect(reports[0].verdict).toEqual({ kind: "anchored", file: "a/hooks.ts" });
  });
});

describe("what the check cannot verify is reported, not skipped", () => {
  test("a citation into a file that does not exist", () => {
    const [report] = check("(`enforcementHook`, `src/missing.ts:2`)");
    expect(report.verdict.kind).toBe("unresolved");
  });

  test("a citation with no anchor", () => {
    const [report] = check("See `src/hooks.ts:2-4`.");
    expect(report.verdict.kind).toBe("unanchored");
  });

  test("an anchor too short to tell one line from another", () => {
    const [report] = check("(`}`, `src/hooks.ts:4`)");
    expect(report.verdict.kind).toBe("unanchored");
  });

  test("a citation written outside a code span", () => {
    const [report] = check("It lives at src/hooks.ts:2 today.");
    expect(report.verdict.kind).toBe("unanchored");
  });

  test("a citation into a public repository of the project is accepted, not verified (#303)", () => {
    const [report] = check("(`entrypoint`, `[brain-hosting-template] scripts/entrypoint.sh:59-85`)");
    expect(report.verdict).toEqual({ kind: "external", repo: "brain-hosting-template" });
    expect(failsCheck(report)).toBe(false);
    const [template] = check("(`init`, `[brain-template] brain.config.ts:3`)");
    expect(template.verdict.kind).toBe("external");
  });

  test("a citation into a private repository fails, and no exception excuses it (#303)", () => {
    const [report] = check("(`entrypoint`, `[brain-ui] scripts/entrypoint.sh:59-85`)");
    expect(report.verdict.kind).toBe("private");
    expect(failsCheck({ ...report, exception: "any reason" })).toBe(true);
    const [other] = check("(`note`, `[brain] notes/x.md:1`)");
    expect(other.verdict.kind).toBe("private");
  });

  test("a respelled private prefix is still private (#303)", () => {
    for (const span of [
      "`[[brain]] notes/x.md:1`",
      "`[Brain-UI] scripts/entrypoint.sh:59`",
      "`[schlessera/brain-ui] Dockerfile:12`",
      "`[ brain ] docs/a file.md:1`",
      "`[brain-ui] https://example.com/x#L3`",
      "`[brain-ui]Dockerfile:12`",
      "`[brain-ui](Dockerfile:12)`",
      "`[https://github.com/schlessera/brain.git/] notes/x.md:1`",
    ]) {
      const kinds = check(`(\`entrypoint\`, ${span})`).map((r) => r.verdict.kind);
      expect({ span, kinds }).toEqual({ span, kinds: ["private"] });
    }
  });

  test("a private citation in any spelling fails even with an exception (#303)", () => {
    for (const text of ["[brain-ui]Dockerfile:12", "[brain-ui](Dockerfile:12)", "[Brain] notes/x.md:1"]) {
      const reports = checkRecords([{ doc: "docs/decisions/x.md", body: `(\`a\`, \`${text}\`)` }], tree({}), {
        [`docs/decisions/x.md|${text}`]: "tried to excuse it",
      });
      expect({ text, fails: reports.map(failsCheck) }).toEqual({ text, fails: [true] });
    }
  });

  test("a bracket that names no repository of the project is not a citation into one (#303)", () => {
    for (const span of ["`[data-x] { flex:1 }`", "`[server] http://localhost:3000`", "`[x] foo:1`"]) {
      const kinds = check(`See ${span}.`).map((r) => r.verdict.kind);
      expect({ span, private: kinds.includes("private") || kinds.includes("external") }).toEqual({
        span,
        private: false,
      });
    }
  });

  test("a public prefix is read in any spelling, and only a path inside it is external (#303)", () => {
    for (const prefix of [
      "Brain-Template",
      "schlessera/brain-template",
      "https://github.com/schlessera/brain-template",
      "https://github.com/schlessera/brain-template/",
      "https://github.com/Schlessera/brain-template.git",
      "git@github.com:schlessera/brain-template.git",
    ]) {
      const kinds = check(`(\`init\`, \`[${prefix}] brain.config.ts:3\`)`).map((r) => r.verdict);
      expect({ prefix, kinds }).toEqual({ prefix, kinds: [{ kind: "external", repo: "brain-template" }] });
    }
    const [spaced] = check("(`init`, `[brain-template] docs/a file.md:3`)");
    expect(spaced.verdict.kind).toBe("external");
    for (const span of [
      "`[brain-template] https://github.com/schlessera/brain/blob/main/x.md:3`",
      "`[brain-template] ../brain/x.md:3`",
      "`[brain-template] /etc/x.conf:3`",
      "`[brain-template] x.md#L3`",
    ]) {
      const kinds = check(`(\`init\`, ${span})`).map((r) => r.verdict.kind);
      expect({ span, kinds }).toEqual({ span, kinds: ["unresolved"] });
    }
    const [self] = check("(`enforcementHook`, `[brain-kit] src/hooks.ts:2`)");
    expect(self.verdict.kind).toBe("unresolved");
  });

  test("an exception for an external or private citation is stale, and the summary says what each is (#303)", () => {
    const body = "(`entrypoint`, `[brain-ui] a.sh:1`) and (`init`, `[brain-template] b.ts:2`)";
    const exceptions = {
      "docs/decisions/x.md|[brain-ui] a.sh:1": "tried to excuse it",
      "docs/decisions/x.md|[brain-template] b.ts:2": "needs none",
    };
    const reports = checkRecords([{ doc: "docs/decisions/x.md", body }], tree({}), exceptions);
    expect(reports.map((r) => [r.verdict.kind, Boolean(r.exception)])).toEqual([
      ["private", true],
      ["external", true],
    ]);
    expect(exceptionMismatches(reports, exceptions)).toEqual([
      { key: "docs/decisions/x.md|[brain-ui] a.sh:1", expected: 1, actual: 0 },
      { key: "docs/decisions/x.md|[brain-template] b.ts:2", expected: 1, actual: 0 },
    ]);
    expect(summarize(reports, exceptions)).toEqual([
      "docs/decisions/x.md:1 `[brain-ui] a.sh:1` private: cites brain-ui, which is not a public repository of the project; a public record never cites one",
      '\n2 citation(s): {"private":1,"external":1}',
      "exception docs/decisions/x.md|[brain-ui] a.sh:1 declares 1 citation(s), matches 0",
      "exception docs/decisions/x.md|[brain-template] b.ts:2 declares 1 citation(s), matches 0",
    ]);
    expect(describeReport(reports[1])).toBe(
      "docs/decisions/x.md:1 `[brain-template] b.ts:2` cites brain-template, not verifiable from this tree",
    );
  });

  test("the command prints the summary of the real records (#303)", () => {
    const run = Bun.spawnSync(["bun", join(ROOT, "scripts/check-citations.ts")], { cwd: ROOT });
    const expected = summarize(checkRecords()).join("\n");
    expect(expected).toContain("citation(s):");
    expect(run.stdout.toString().trim()).toBe(expected.trim());
  });

  test("a citation of an extensionless file", () => {
    const [report] = check("(`FROM oven/bun`, `Dockerfile:1`)", { Dockerfile: "FROM oven/bun\n" });
    expect(report.verdict.kind).toBe("anchored");
    const [external] = check("(`FROM`, `[brain-hosting-template] Dockerfile:217-231`)");
    expect(external.verdict.kind).toBe("external");
  });

  test("a markdown or HTML link to a line", () => {
    const [report] = check("See [the hook](../../src/hooks.ts#L2).");
    expect(report.verdict.kind).toBe("unanchored");
    const [html] = check('See <a href="../../src/hooks.ts#L2">the hook</a>.');
    expect(html?.verdict.kind).toBe("unanchored");
  });

  test("a line-and-column or #L citation in a span", () => {
    for (const span of ["`src/hooks.ts:2:3`", "`src/hooks.ts#L2`", "`src/hooks.ts#L2-L4`"]) {
      const reports = check(`(\`enforcementHook\`, ${span})`);
      expect({ span, kinds: reports.map((r) => r.verdict.kind) }).toEqual({
        span,
        kinds: ["unresolved"],
      });
    }
  });

  test("an exception covers only the occurrences it declares", () => {
    const body = "See `src/missing.ts:2`. Again `src/missing.ts:2`.";
    const reports = checkRecords([{ doc: "docs/decisions/x.md", body }], tree({}), {
      "docs/decisions/x.md|src/missing.ts:2": "removed upstream",
    });
    expect(
      exceptionMismatches(reports, { "docs/decisions/x.md|src/missing.ts:2": "removed upstream" }),
    ).toEqual([{ key: "docs/decisions/x.md|src/missing.ts:2", expected: 1, actual: 2 }]);
    expect(
      exceptionMismatches(reports, {
        "docs/decisions/x.md|src/missing.ts:2": { reason: "removed upstream", occurrences: 2 },
      }),
    ).toEqual([]);
    // Too few is a mismatch too: a stale entry, or one that over-declares.
    expect(
      exceptionMismatches(reports, {
        "docs/decisions/x.md|src/missing.ts:2": { reason: "removed upstream", occurrences: 3 },
        "docs/decisions/x.md|src/gone.ts:1": "removed upstream",
      }),
    ).toEqual([
      { key: "docs/decisions/x.md|src/missing.ts:2", expected: 3, actual: 2 },
      { key: "docs/decisions/x.md|src/gone.ts:1", expected: 1, actual: 0 },
    ]);
  });

  test("a line fragment in any link spelling, and a bare path with a line", () => {
    for (const body of [
      'See <a href = "src/hooks.ts#L2">it</a>.',
      "See <A HREF=src/hooks.ts#L2>it</A>.",
      "[hook]: src/hooks.ts#L2",
      "See <https://example.invalid/hooks.ts#L2>.",
      "It is at src/hooks.ts#L2 today.",
      "It is at bin/brain:12 today.",
    ]) {
      const reports = check(body);
      expect({ body, kinds: reports.map((r) => r.verdict.kind) }).toEqual({
        body,
        kinds: ["unanchored"],
      });
    }
  });

  test("a citation wrapped right after its colon is still read", () => {
    const [report] = check("(`enforcementHook`, `src/hooks.ts:\n2-4`)");
    expect(report?.verdict.kind).toBe("anchored");
  });

  test("a bare line number continuing a citation is reported", () => {
    const reports = check("(`enforcementHook`, `src/hooks.ts:2`/`4`)");
    expect(reports.map((r) => [r.citation.text, r.verdict.kind])).toEqual([
      ["src/hooks.ts:2", "anchored"],
      ["4", "unresolved"],
    ]);
  });

  test("every line number chained onto a citation is reported, however written", () => {
    for (const [body, rest] of [
      ["(`enforcementHook`, `src/hooks.ts:2`/`4`/`6`)", ["4", "6"]],
      ["(`enforcementHook`, `src/hooks.ts:2`/`4,6`)", ["4,6"]],
      ["(`enforcementHook`, `src/hooks.ts:\n2`)/`4`", ["4"]],
      ["(`enforcementHook`, `src/hooks.ts:\n2`/`4`)", ["4"]],
      ["(`enforcementHook`, `src/hooks.ts:2`) and `:4:2`", [":4:2"]],
      ["`[brain-ui] Dockerfile:12`/`14`", ["[brain-ui] Dockerfile:12", "14"]],
      ["(`enforcementHook`, `src/hooks.ts:2`)/`4\u20136`", ["4\u20136"]],
      ["(`enforcementHook`, `src/hooks.ts:2`) and later `: 20`", [": 20"]],
      ["(`enforcementHook`, `src/hooks.ts:2`) and later `:20\u201324`", [":20\u201324"]],
    ] as [string, string[]][]) {
      const reported = check(body)
        .filter((r) => r.verdict.kind !== "anchored")
        .map((r) => r.citation.text);
      expect({ body, reported }).toEqual({ body, reported: rest });
    }
  });

  test("a line citation in any spelling inside a span is reported", () => {
    for (const span of [
      "https://github.com/org/repo/blob/main/src/hooks.ts#L2",
      "src/hooks.ts:2/4",
      "src/hooks.ts:2\u20134",
      "src/hooks.ts: 2",
      '"src/hooks.ts:2"',
      "LICENSE:12",
      ".gitignore:12",
    ]) {
      const kinds = check(`See \`${span}\`.`).map((r) => r.verdict.kind);
      expect({ span, kinds }).toEqual({ span, kinds: ["unresolved"] });
    }
  });

  test("a continuation after a comma or 'and' is reported", () => {
    for (const body of [
      "(`enforcementHook`, `src/hooks.ts:2`), `4`",
      "(`enforcementHook`, `src/hooks.ts:2`) and `4`",
    ]) {
      const reported = check(body)
        .filter((r) => r.verdict.kind !== "anchored")
        .map((r) => r.citation.text);
      expect({ body, reported }).toEqual({ body, reported: ["4"] });
    }
  });

  test("a prose citation wrapped after its colon is reported", () => {
    expect(check("It lives at src/hooks.ts:\n2 today.").map((r) => r.verdict.kind)).toEqual([
      "unanchored",
    ]);
  });

  test("a root file with no extension or directory, in prose", () => {
    for (const body of ["See LICENSE:12.", "See .gitignore:12.", "See src/hooks.ts : 2."]) {
      expect({ body, kinds: check(body).map((r) => r.verdict.kind) }).toEqual({
        body,
        kinds: ["unanchored"],
      });
    }
  });

  test("an extensionless file name counts when the file exists, and CSS does not", () => {
    const files = { "src/hooks.ts": SOURCE, "hooks/post-commit": "#!/bin/sh\n" };
    expect(check("See `post-commit:12`.", files).map((r) => r.verdict.kind)).toEqual(["unresolved"]);
    expect(check("See `flex-shrink:0` and `gap:10`.", files)).toEqual([]);
  });

  test("a URL with a port is not a citation", () => {
    expect(check("Serve on `http://localhost:6006/mcp` or `https://example.invalid:8443/x`.")).toEqual(
      [],
    );
  });

  test("CSS and ratios in code spans are not citations", () => {
    expect(check("`gap: 18` and `flex:1 1 auto` and `min-height:0`")).toEqual([]);
  });

  test("a ratio or a port is not a citation", () => {
    expect(check("Contrast is 4.5:1 in prose, `localhost:6006/mcp` and `width:100%` in code.")).toEqual(
      [],
    );
  });

  test("a listed exception is carried with its reason, not turned into a pass", () => {
    const [report] = checkRecords(
      [{ doc: "docs/decisions/x.md", body: "See `src/missing.ts:2`." }],
      tree({}),
      { "docs/decisions/x.md|src/missing.ts:2": "removed upstream" },
    );
    expect(report.verdict.kind).toBe("unresolved");
    expect(report.exception).toBe("removed upstream");
  });
});

describe("parseCitations", () => {
  test("ignores a citation inside a fenced block", () => {
    expect(parseCitations("x.md", "```\nsrc/hooks.ts:2\n`src/hooks.ts:3`\n```\n")).toEqual([]);
  });

  test("does not take a citation for an anchor", () => {
    const [, second] = parseCitations("x.md", "`src/a.ts:1`, `src/b.ts:2`");
    expect(second.anchor).toBeUndefined();
  });

  test("does not take a span joined by anything but a comma for an anchor", () => {
    const [citation] = parseCitations("x.md", "`enforcementHook` in `src/hooks.ts:2`");
    expect(citation.anchor).toBeUndefined();
  });
});

describe("--write mechanical drift shifting (#5158)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("rewriteRecords shifts uniquely anchored ranges by exact delta and skips exceptions, multi-match, and non-drifted", async () => {
    const mod = await import("../scripts/check-citations.ts") as Record<string, unknown>;
    expect(typeof mod.rewriteRecords, "REWRITE_RECORDS_EXPORTED").toBe("function");
    const rewriteRecords = mod.rewriteRecords as (
      records: { doc: string; body: string }[],
      tree: Tree,
      exceptions: Record<string, string | { reason: string; occurrences: number }>
    ) => {
      records: { doc: string; body: string }[];
      rewrites: Array<{ doc: string; line: number; anchor: string; file: string; before: string; after: string }>;
      reportsAfter: ReturnType<typeof checkRecords>;
    };

    const shiftedSource = [
      "// header",
      "// line 2 added",
      "// line 3 added",
      "// line 4 added",
      "export function enforcementHook() {",
      '  return "ask";',
      "}",
      "",
      "export function mutatingHook() {}",
      "const duplicateAnchor = 1;",
      "const duplicateAnchor = 2;",
    ].join("\n");

    const doc = [
      "Unique range: (`enforcementHook`, `src/hooks.ts:2-4`).",
      "Unique continuation: (`mutatingHook`, `:6`).",
      "Ambiguous: (`duplicateAnchor`, `src/hooks.ts:1`).",
      "Excepted: (`enforcementHook`, `src/hooks.ts:2`).",
      "Already anchored: (`enforcementHook`, `src/hooks.ts:5`).",
    ].join("\n");

    const result = rewriteRecords(
      [{ doc: "docs/decisions/x.md", body: doc }],
      tree({ "src/hooks.ts": shiftedSource }),
      { "docs/decisions/x.md|src/hooks.ts:2": "pinned historical exception" }
    );

    expect(result.rewrites, "ONLY_UNIQUELY_ANCHORED_NON_EXCEPTED_DRIFT_REWRITTEN").toEqual([
      {
        doc: "docs/decisions/x.md",
        line: 1,
        anchor: "enforcementHook",
        file: "src/hooks.ts",
        before: "src/hooks.ts:2-4",
        after: "src/hooks.ts:5-7",
      },
      {
        doc: "docs/decisions/x.md",
        line: 2,
        anchor: "mutatingHook",
        file: "src/hooks.ts",
        before: ":6",
        after: ":9",
      },
    ]);

    expect(result.records[0]!.body).toBe(
      [
        "Unique range: (`enforcementHook`, `src/hooks.ts:5-7`).",
        "Unique continuation: (`mutatingHook`, `:9`).",
        "Ambiguous: (`duplicateAnchor`, `src/hooks.ts:1`).",
        "Excepted: (`enforcementHook`, `src/hooks.ts:2`).",
        "Already anchored: (`enforcementHook`, `src/hooks.ts:5`).",
      ].join("\n")
    );
  });

  test("CLI --write shifts drifted files on disk, prints review summary, and exits 0 only when no failures remain", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-citations-write-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "docs/decisions"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/voyage.ts"),
      ["// 1", "// 2", "// 3", "export function sailHome() {", "  return 'Ithaca';", "}"].join("\n") + "\n"
    );
    const docPath = join(dir, "docs/decisions/voyage.md");
    writeFileSync(docPath, "See (`sailHome`, `src/voyage.ts:1-3`).\n");

    const init = Bun.spawnSync(["git", "init", "--quiet"], { cwd: dir });
    expect(init.exitCode).toBe(0);

    // Without --write: strictly read-only, exits 1 because drifted.
    const dryRun = Bun.spawnSync([process.execPath, join(ROOT, "scripts/check-citations.ts"), "--root", dir], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(dryRun.exitCode, "READ_ONLY_EXITS_1_ON_DRIFT").toBe(1);
    expect(readFileSync(docPath, "utf8"), "READ_ONLY_NEVER_MODIFIES_DOC").toBe(
      "See (`sailHome`, `src/voyage.ts:1-3`).\n"
    );

    // With --write: rewrites uniquely anchored range, prints review list, exits 0.
    const writeRun = Bun.spawnSync(
      [process.execPath, join(ROOT, "scripts/check-citations.ts"), "--write", "--root", dir],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" }
    );
    const out = writeRun.stdout.toString();
    expect(writeRun.exitCode, `WRITE_MODE_EXITS_0: ${out} ${writeRun.stderr.toString()}`).toBe(0);
    expect(readFileSync(docPath, "utf8")).toBe("See (`sailHome`, `src/voyage.ts:4-6`).\n");
    expect(out).toContain("docs/decisions/voyage.md:1");
    expect(out).toContain("src/voyage.ts:1-3");
    expect(out).toContain("src/voyage.ts:4-6");
    expect(out).toContain("review");

    // Add an ambiguous citation and verify --write exits non-zero when unrewritten failures remain.
    writeFileSync(
      join(dir, "src/voyage.ts"),
      ["// 1", "export function sailHome() {}", "export function sailHome() {}"].join("\n") + "\n"
    );
    writeFileSync(docPath, "See (`sailHome`, `src/voyage.ts:1`).\n");
    const ambigRun = Bun.spawnSync(
      [process.execPath, join(ROOT, "scripts/check-citations.ts"), "--write", "--root", dir],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" }
    );
    expect(ambigRun.exitCode, "AMBIGUOUS_REMAINING_EXITS_1").toBe(1);
    expect(readFileSync(docPath, "utf8"), "AMBIGUOUS_NOT_MODIFIED").toBe(
      "See (`sailHome`, `src/voyage.ts:1`).\n"
    );
  });
});
