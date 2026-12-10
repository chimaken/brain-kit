/**
 * The React ratchet (scripts/checks/check-react-ratchet.ts, #5265): `react/refs` and
 * `react/set-state-in-effect` are held at zero in every ui-react and ui-kit file
 * the baseline does not list, at most at its count in a file it does, and the
 * baseline only shrinks.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { tempDirs } from "../../tests/helpers/temp";
import {
  BASELINE,
  compare,
  lintGate,
  lintSites,
  type BaselineEntry,
  type Site,
} from "../checks/check-react-ratchet";

const ROOT = resolve(import.meta.dir, "../..");
/** The pinned binary, run directly: the test preload rewrites a spawned `bun x` into a package-script lookup. */
const OXLINT = [join(ROOT, "node_modules/.bin/oxlint")];
const tempDir = tempDirs();

const site = (file: string, line: number, rule = "react/refs"): Site => ({
  rule,
  file,
  line,
  column: 5,
  message: "Cannot access refs during render",
});
const entry = (file: string, count: number, rule = "react/refs"): BaselineEntry => ({
  rule,
  file,
  count,
  reason: "grandfathered at #5265; fix incrementally, no big-bang sweep",
});

const HELM = "packages/ui-react/src/helm.tsx";
const SAIL = "packages/ui-kit/src/sail.tsx";

describe("the comparison with the baseline", () => {
  test("a site in a file with no entry is a finding", () => {
    const report = compare([site(HELM, 3)], [entry(SAIL, 1)]);
    expect(report.findings, "UNLISTED_SITE_FAILS").toEqual([site(HELM, 3)]);
  });

  test("an entry for the other rule does not cover a site in the same file", () => {
    const report = compare([site(HELM, 3)], [entry(HELM, 1, "react/set-state-in-effect")]);
    expect(report.findings, "ENTRY_IS_PER_RULE").toEqual([site(HELM, 3)]);
  });

  test("a file over its entry's count fails and names every site in it", () => {
    const report = compare([site(HELM, 3), site(HELM, 9)], [entry(HELM, 1)]);
    expect(report.findings, "INCREASE_FAILS").toEqual([site(HELM, 3), site(HELM, 9)]);
    expect(report.stale, "NOT_STALE").toEqual([]);
  });

  test("a file under its entry's count fails as stale", () => {
    const report = compare([site(HELM, 3)], [entry(HELM, 2)]);
    expect(report.findings, "NO_FINDING").toEqual([]);
    expect(report.stale, "DECREASE_IS_STALE").toEqual([
      { rule: "react/refs", file: HELM, expected: 2, actual: 1 },
    ]);
  });

  test("an entry whose file is gone, or holds no site any more, fails as stale", () => {
    const report = compare([], [entry(HELM, 1)]);
    expect(report.stale, "GONE_IS_STALE").toEqual([
      { rule: "react/refs", file: HELM, expected: 1, actual: 0 },
    ]);
  });

  test("a file at exactly its entry's count passes", () => {
    const report = compare([site(HELM, 3), site(HELM, 9)], [entry(HELM, 2)]);
    expect(report, "EQUAL_PASSES").toEqual({ findings: [], stale: [], problems: [] });
  });

  test("an entry with no reason, an unknown rule or out of order is a baseline problem", () => {
    const report = compare(
      [site(HELM, 3), site(SAIL, 4)],
      [{ ...entry(SAIL, 1), reason: "" }, entry(HELM, 1), entry(HELM, 1, "react/purity")],
    );
    expect(report.findings, "COUNTS_STILL_MATCH").toEqual([]);
    expect(report.problems, "SHAPE_PROBLEMS").toEqual([
      `${BASELINE} entry 1 (react/refs ${SAIL}): needs a one-line reason`,
      `${BASELINE} entry 3 (react/purity ${HELM}): the ratchet has no rule named "react/purity"`,
      `${BASELINE} entry 3 (react/purity ${HELM}): entries are sorted by rule, then file, with no duplicates`,
    ]);
  });
});

/** A tree holding one render-phase ref read in ui-react, and the same file in ui-server, which the ratchet does not cover. */
function tree(baseline: BaselineEntry[]): string {
  const root = tempDir("react-ratchet-");
  const oar = [
    'import { useRef } from "react";',
    "",
    "export function Oar() {",
    "  const strokes = useRef(0);",
    "  return <span>{strokes.current}</span>;",
    "}",
    "",
  ].join("\n");
  for (const [file, text] of Object.entries({
    "packages/ui-react/src/chat/oar.tsx": oar,
    "packages/ui-server/src/oar.tsx": oar,
    [BASELINE]: JSON.stringify(baseline),
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

/** Runs the gate with the pinned oxlint and returns its exit code and what it printed. */
function runGate(root: string): { code: number; out: string } {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  try {
    return { code: lintGate(root, OXLINT), out: lines.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test("the real oxlint run fails on a new render-phase ref read naming its site, and passes once the baseline lists it", () => {
  const refused = runGate(tree([]));
  expect(refused.out, "SITE_NAMED").toContain(
    "packages/ui-react/src/chat/oar.tsx:5:17: react/refs: Cannot access refs during render",
  );
  expect(refused.out, "OUT_OF_SCOPE_NOT_COUNTED").not.toContain("packages/ui-server/src/oar.tsx");
  expect(refused.code, "NEW_SITE_FAILS").toBe(1);

  const listed = runGate(tree([entry("packages/ui-react/src/chat/oar.tsx", 1)]));
  expect(listed.out, "SUMMARY").toBe(
    "React ratchet: 0 of 1 ui-react/ui-kit files held at zero; 1 grandfathered entries in 1 files (sites: react/refs 1, react/set-state-in-effect 0).",
  );
  expect(listed.code, "LISTED_SITE_PASSES").toBe(0);
});

test("only the two ratcheted rules are counted, whatever else oxlint reports", () => {
  // A stand-in for oxlint that reports one ratcheted site among other rules' diagnostics.
  const root = tempDir("react-ratchet-stub-");
  const report = {
    diagnostics: [
      {
        code: "react(jsx-key)",
        message: "Missing key",
        filename: HELM,
        labels: [{ span: { line: 2, column: 3 } }],
      },
      {
        code: "eslint(no-empty)",
        message: "Empty block",
        filename: HELM,
        labels: [{ span: { line: 4, column: 1 } }],
      },
      {
        code: "react(refs)",
        message: "Cannot access refs during render",
        filename: HELM,
        labels: [{ span: { line: 3, column: 5 } }],
      },
    ],
  };
  writeFileSync(
    join(root, "oxlint-stub.ts"),
    `console.log(${JSON.stringify(JSON.stringify(report))});\n`,
  );
  expect(
    lintSites(root, [HELM], [process.execPath, join(root, "oxlint-stub.ts")]),
    "OTHER_RULES_NOT_COUNTED",
  ).toEqual([site(HELM, 3)]);
});
