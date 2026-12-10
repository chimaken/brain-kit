// The rules of the citation checker, `scripts/checks/check-citations.ts`, on in-memory
// trees, plus what holds for the real records: no citation into a private
// repository, and the convention's own example is a citation that passes.
//
// Code is cited by symbol and path, never by line (Re-ruling 1,
// docs/decisions/symbol-citations.md). `bun run lint` runs the checker over
// every record under docs/ on every PR; the convention is in
// docs/decisions/README.md#citing-code.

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
  rewriteRecords,
  summarize,
} from "../scripts/checks/check-citations.ts";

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
  // Whether every real citation still names its anchor is `bun run lint`'s
  // job (scripts/lint.ts runs the checker). These hold for the real records
  // whatever the lint does.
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
      1000,
    );
  });

  test("the convention's own example is a symbol-only citation that holds", () => {
    for (const file of [
      "AGENTS.md",
      "docs/decisions/README.md",
      "scripts/checks/check-citations.ts",
    ]) {
      const text = readFileSync(join(ROOT, file), "utf8");
      const example = text.match(/\(`enforcementHook`, `[^`]+`\)/)?.[0];
      expect({ file, example }).toEqual({
        file,
        example: "(`enforcementHook`, `packages/ui-backend-claude/src/permission-hooks.ts`)",
      });
      const [report] = checkRecords([{ doc: file, body: example! }], undefined, {});
      expect({ file, verdict: report.verdict.kind }).toEqual({ file, verdict: "anchored" });
    }
  });

  test("bun run lint runs the checker on every PR, which accepts the root lint passes", () => {
    expect(readFileSync(join(ROOT, "scripts/lint.ts"), "utf8"), "CITATIONS_IN_LINT").toContain(
      '"checks/check-citations.ts"',
    );
    const run = Bun.spawnSync(
      [process.execPath, join(ROOT, "scripts/checks/check-citations.ts"), ROOT],
      {
        cwd: ROOT,
      },
    );
    expect(run.stdout.toString().trim()).toBe(summarize(checkRecords()).join("\n").trim());
  });
});

describe("a symbol-only citation", () => {
  test("passes while its file contains the anchor", () => {
    expect(
      check("(`enforcementHook`, `src/hooks.ts`)").map((r) => r.verdict),
      "SYMBOL_CITATION_PASSES",
    ).toEqual([{ kind: "anchored", file: "src/hooks.ts" }]);
  });

  test("still passes when lines are inserted above the symbol", () => {
    const shifted = SOURCE.replace(
      "export function enforcementHook",
      "\n\n\nexport function enforcementHook",
    );
    const [report] = check("(`enforcementHook`, `src/hooks.ts`)", { "src/hooks.ts": shifted });
    expect(report.verdict.kind, "MOVED_CODE_KEEPS_SYMBOL_CITATION").toBe("anchored");
  });

  test("goes red when the anchor is renamed or deleted", () => {
    const renamed = SOURCE.replace("enforcementHook", "permissionHook");
    const reports = check("(`enforcementHook`, `src/hooks.ts`)", { "src/hooks.ts": renamed });
    expect(
      reports.map((r) => r.verdict),
      "RENAMED_ANCHOR_FAILS",
    ).toEqual([{ kind: "missing", file: "src/hooks.ts" }]);
    const [report] = reports;
    expect(failsCheck(report)).toBe(true);
    expect(describeReport(report)).toContain(
      "names `enforcementHook`, which src/hooks.ts no longer contains",
    );
  });

  test("goes red when the file moves", () => {
    const [report] = check("(`enforcementHook`, `src/hooks.ts`)", { "lib/hooks.ts": SOURCE });
    expect(report.verdict.kind).toBe("unresolved");
  });

  test("a span wrapped onto the next line is still one span", () => {
    const [report] = check("(`export function\nenforcementHook`, `src/hooks.ts`)");
    expect(report.verdict.kind).toBe("anchored");
  });

  test("a shortened path resolves when one file ends with it", () => {
    const [report] = check("(`enforcementHook`, `hooks.ts`)");
    expect(report.verdict).toEqual({ kind: "anchored", file: "src/hooks.ts" });
  });

  test("an ambiguous short path resolves through the full path the record names", () => {
    const files = { "a/hooks.ts": SOURCE, "b/hooks.ts": "" };
    const [ambiguous] = check("(`enforcementHook`, `hooks.ts`)", files);
    expect(ambiguous.verdict.kind).toBe("unresolved");
    const reports = check("See `a/hooks.ts`. (`enforcementHook`, `hooks.ts`)", files);
    expect(reports[0].verdict).toEqual({ kind: "anchored", file: "a/hooks.ts" });
  });

  test("an anchor too short to tell one line from another", () => {
    const [report] = check("(`}`, `src/hooks.ts`)");
    expect(report.verdict.kind).toBe("unanchored");
  });

  test("a file list, a path or a glob is not an anchor", () => {
    for (const body of [
      "`src/a.ts`, `src/hooks.ts`",
      "`notes/voyage-*`, `src/hooks.ts`",
      "`.git/config`, `src/hooks.ts`",
      "`.mcp.json`, `src/hooks.ts`",
      "`node_modules/`, `src/hooks.ts`",
      "`/docs/`, `src/hooks.ts`",
      "`kit/Side Rail.dc.html`, `src/hooks.ts`",
    ]) {
      expect({ body, reports: check(body) }).toEqual({ body, reports: [] });
    }
    // Code that merely looks dotted still anchors.
    expect(
      check("(`redMain.name`, `src/hooks.ts`)", { "src/hooks.ts": "redMain.name\n" })[0]?.verdict
        .kind,
    ).toBe("anchored");
  });

  test("a dotted name that is no file is prose, not a citation", () => {
    expect(check("`EXAMPLE`, `process.env` and `x`, `e.g`")).toEqual([]);
  });
});

describe("a line citation", () => {
  test("into a live file fails, and says how to cite the symbol", () => {
    const reports = check("(`enforcementHook`, `src/hooks.ts:2-4`)");
    expect(
      reports.map((r) => r.verdict),
      "LIVE_LINE_CITATION_FAILS",
    ).toEqual([{ kind: "line", file: "src/hooks.ts", found: [2] }]);
    const [report] = reports;
    expect(failsCheck(report)).toBe(true);
    expect(describeReport(report)).toContain("cite the symbol instead: (`anchor`, `src/hooks.ts`)");
    expect(describeReport(report)).toContain("--write` converts it");
  });

  test("fails however its range is written, and names what --write cannot fix", () => {
    for (const body of [
      "(`export function`, `src/hooks.ts:2,6`)",
      "(`mutatingHook`, `src/hooks.ts:\n6`)",
      "See `src/hooks.ts:2`.",
    ]) {
      expect({ body, kinds: check(body).map((r) => r.verdict.kind) }).toEqual({
        body,
        kinds: ["line"],
      });
    }
    expect(describeReport(check("See `src/hooks.ts:2`.")[0])).toContain("it names no anchor");
    expect(describeReport(check("(`gone`, `src/hooks.ts:2`)")[0])).toContain(
      "its anchor `gone` is not in the file",
    );
  });

  test("a bare `:line` continues the file cited before it", () => {
    const reports = check("(`enforcementHook`, `src/hooks.ts:2`) and (`mutatingHook`, `:6`)");
    expect(reports.map((report) => [report.verdict.kind, report.citation.writtenPath])).toEqual([
      ["line", "src/hooks.ts"],
      ["line", "src/hooks.ts"],
    ]);
  });
});

describe("a GitHub permalink pinned to a full commit SHA", () => {
  const SHA = "96f52cc68f3af993b33878ee2ffcf62d1f8f083d";
  const pinned = `https://github.com/schlessera/brain-kit/blob/${SHA}/src/hooks.ts#L2`;

  test("passes with a line fragment and no exception, in any link spelling", () => {
    for (const body of [
      `See [the hook](${pinned}).`,
      `See <a href="${pinned}">the hook</a>.`,
      `[hook]: ${pinned}`,
      `See \`${pinned}\`.`,
      `See [the template](https://github.com/schlessera/brain-template/blob/${SHA}/brain.config.ts#L3).`,
      `See [upstream](https://github.com/oven-sh/bun/blob/${SHA}/src/cli.zig#L12-L20).`,
    ]) {
      const reports = check(body);
      expect({
        body,
        kinds: reports.map((r) => r.verdict.kind),
        fails: reports.map(failsCheck),
      }).toEqual({ body, kinds: ["pinned"], fails: [false] });
    }
  });

  test("a branch or short SHA is not pinned", () => {
    for (const ref of ["main", SHA.slice(0, 12)]) {
      const [report] = check(
        `See [the hook](https://github.com/schlessera/brain-kit/blob/${ref}/src/hooks.ts#L2).`,
      );
      expect({ ref, kind: report.verdict.kind }).toEqual({ ref, kind: "unanchored" });
    }
  });

  test("into a private repository fails, whatever an exception says", () => {
    for (const repo of ["brain-ui", "brain", "Brain-UI"]) {
      const url = `https://github.com/schlessera/${repo}/blob/${SHA}/Dockerfile#L12`;
      const reports = checkRecords(
        [{ doc: "docs/decisions/x.md", body: `See [it](${url}).` }],
        tree({}),
        {
          [`docs/decisions/x.md|${url}`]: "tried to excuse it",
        },
      );
      expect({
        repo,
        kinds: reports.map((r) => r.verdict.kind),
        fails: reports.map(failsCheck),
      }).toEqual({ repo, kinds: ["private"], fails: [true] });
    }
  });

  test("an exception for a pinned permalink is stale", () => {
    const body = `See [the hook](${pinned}).`;
    const exceptions = { [`docs/decisions/x.md|${pinned}`]: "verified historical link" };
    const reports = checkRecords([{ doc: "docs/decisions/x.md", body }], tree({}), exceptions);
    expect(exceptionMismatches(reports, exceptions), "PINNED_NEEDS_NO_EXCEPTION").toEqual([
      { key: `docs/decisions/x.md|${pinned}`, expected: 1, actual: 0 },
    ]);
  });
});

describe("what the check cannot verify is reported, not skipped", () => {
  test("a citation into a file that does not exist", () => {
    const [report] = check("(`enforcementHook`, `src/missing.ts:2`)");
    expect(report.verdict.kind).toBe("unresolved");
    const [symbol] = check("(`enforcementHook`, `src/missing.ts`)");
    expect(symbol.verdict.kind).toBe("unresolved");
  });

  test("a citation written outside a code span", () => {
    const [report] = check("It lives at src/hooks.ts:2 today.");
    expect(report.verdict.kind).toBe("unanchored");
  });

  test("a citation into a public repository of the project is accepted, not verified (#303)", () => {
    const [report] = check(
      "(`entrypoint`, `[brain-hosting-template] scripts/entrypoint.sh:59-85`)",
    );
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
    for (const text of [
      "[brain-ui]Dockerfile:12",
      "[brain-ui](Dockerfile:12)",
      "[Brain] notes/x.md:1",
    ]) {
      const reports = checkRecords(
        [{ doc: "docs/decisions/x.md", body: `(\`a\`, \`${text}\`)` }],
        tree({}),
        {
          [`docs/decisions/x.md|${text}`]: "tried to excuse it",
        },
      );
      expect({ text, fails: reports.map(failsCheck) }).toEqual({ text, fails: [true] });
    }
  });

  test("a bracket that names no repository of the project is not a citation into one (#303)", () => {
    for (const span of [
      "`[data-x] { flex:1 }`",
      "`[server] http://localhost:3000`",
      "`[x] foo:1`",
    ]) {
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
      expect({ prefix, kinds }).toEqual({
        prefix,
        kinds: [{ kind: "external", repo: "brain-template" }],
      });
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
    const run = Bun.spawnSync(["bun", join(ROOT, "scripts/checks/check-citations.ts")], {
      cwd: ROOT,
    });
    const expected = summarize(checkRecords()).join("\n");
    expect(expected).toContain("citation(s):");
    expect(run.stdout.toString().trim()).toBe(expected.trim());
  });

  test("a citation of an extensionless file", () => {
    const [report] = check("(`FROM oven/bun`, `Dockerfile`)", { Dockerfile: "FROM oven/bun\n" });
    expect(report.verdict.kind).toBe("anchored");
    const [line] = check("(`FROM oven/bun`, `Dockerfile:1`)", { Dockerfile: "FROM oven/bun\n" });
    expect(line.verdict.kind).toBe("line");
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
    expect(report?.verdict.kind).toBe("line");
  });

  test("a bare line number continuing a citation is reported", () => {
    const reports = check("(`enforcementHook`, `src/hooks.ts:2`/`4`)");
    expect(reports.map((r) => [r.citation.text, r.verdict.kind])).toEqual([
      ["src/hooks.ts:2", "line"],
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
        .filter((r) => r.verdict.kind !== "line")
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
        .filter((r) => r.verdict.kind !== "line")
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
    expect(check("See `post-commit:12`.", files).map((r) => r.verdict.kind)).toEqual([
      "unresolved",
    ]);
    expect(check("See `flex-shrink:0` and `gap:10`.", files)).toEqual([]);
  });

  test("a URL with a port is not a citation", () => {
    expect(
      check("Serve on `http://localhost:6006/mcp` or `https://example.invalid:8443/x`."),
    ).toEqual([]);
  });

  test("a bare host and port in log text is not a citation", () => {
    expect(check("The card names it (`CONNECT to api.github.com:443`).")).toEqual([]);
  });

  test("CSS and ratios in code spans are not citations", () => {
    expect(check("`gap: 18` and `flex:1 1 auto` and `min-height:0`")).toEqual([]);
  });

  test("a ratio or a port is not a citation", () => {
    expect(
      check("Contrast is 4.5:1 in prose, `localhost:6006/mcp` and `width:100%` in code."),
    ).toEqual([]);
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

describe("--write converts line citations to symbol-only form", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("keeps the path as written, drops the lines, and leaves what a person must repair", () => {
    const doc = [
      "Range: (`enforcementHook`, `src/hooks.ts:2-4`).",
      "Continuation: (`mutatingHook`, `:6`).",
      "Short and wrapped: (`export function`, `hooks.ts:\n2,6`).",
      "Excepted: (`enforcementHook`, `src/hooks.ts:2`).",
      "Gone: (`retiredHook`, `src/hooks.ts:9`).",
      "No anchor: `src/hooks.ts:6`.",
      "Already symbol-only: (`mutatingHook`, `src/hooks.ts`).",
    ].join("\n");
    const result = rewriteRecords(
      [{ doc: "docs/decisions/x.md", body: doc }],
      tree({ "src/hooks.ts": SOURCE }),
      { "docs/decisions/x.md|src/hooks.ts:2": "describes the hook before #1" },
    );
    expect(result.records[0]!.body, "CONVERTS_ONLY_ANCHORED_LINE_CITATIONS").toBe(
      [
        "Range: (`enforcementHook`, `src/hooks.ts`).",
        "Continuation: (`mutatingHook`, `src/hooks.ts`).",
        "Short and wrapped: (`export function`, `hooks.ts`).",
        "Excepted: (`enforcementHook`, `src/hooks.ts:2`).",
        "Gone: (`retiredHook`, `src/hooks.ts:9`).",
        "No anchor: `src/hooks.ts:6`.",
        "Already symbol-only: (`mutatingHook`, `src/hooks.ts`).",
      ].join("\n"),
    );
    expect(result.rewrites.map((r) => [r.line, r.before, r.after])).toEqual([
      [1, "src/hooks.ts:2-4", "src/hooks.ts"],
      [2, ":6", "src/hooks.ts"],
      [3, "hooks.ts: 2,6", "hooks.ts"],
    ]);
    expect(result.reportsAfter.filter((r) => r.citation.symbol).map((r) => r.verdict.kind)).toEqual(
      ["anchored", "anchored", "anchored", "anchored"],
    );
    expect(result.reportsAfter.filter(failsCheck).map((r) => r.citation.text)).toEqual([
      "src/hooks.ts:9",
      "src/hooks.ts:6",
    ]);
  });

  test("the command rewrites files on disk and exits 0 only when nothing fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-citations-write-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "docs/decisions"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/voyage.ts"),
      ["// 1", "export function sailHome() {", "  return 'Ithaca';", "}"].join("\n") + "\n",
    );
    const docPath = join(dir, "docs/decisions/voyage.md");
    writeFileSync(docPath, "See (`sailHome`, `src/voyage.ts:2-4`).\n");
    expect(Bun.spawnSync(["git", "init", "--quiet"], { cwd: dir }).exitCode).toBe(0);
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(ROOT, "scripts/checks/check-citations.ts"), ...args], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });

    const read = run("--root", dir);
    expect(read.exitCode, "READ_ONLY_EXITS_1_ON_A_LINE_CITATION").toBe(1);
    expect(readFileSync(docPath, "utf8")).toBe("See (`sailHome`, `src/voyage.ts:2-4`).\n");

    const write = run("--write", "--root", dir);
    const out = write.stdout.toString();
    expect(write.exitCode, `${out}${write.stderr.toString()}`).toBe(0);
    expect(readFileSync(docPath, "utf8")).toBe("See (`sailHome`, `src/voyage.ts`).\n");
    expect(out).toContain("Converted 1 citation(s) to symbol-only form");
    expect(out).toContain("`src/voyage.ts:2-4` -> `src/voyage.ts`");
    expect(run(dir).exitCode, "A_BARE_ROOT_IS_ACCEPTED").toBe(0);

    writeFileSync(docPath, "See (`sailAway`, `src/voyage.ts:2`).\n");
    const stuck = run("--write", "--root", dir);
    expect(stuck.exitCode, "UNCONVERTIBLE_REMAINING_EXITS_1").toBe(1);
    expect(readFileSync(docPath, "utf8")).toBe("See (`sailAway`, `src/voyage.ts:2`).\n");
  });
});
