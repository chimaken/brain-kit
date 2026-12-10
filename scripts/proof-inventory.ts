/** Discovered product proof ownership, with source assertion/scenario locations. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { FAST_TESTS } from "./ci-plan";
import { discoverTests, TEST_ROOTS } from "./test-shards";
import { browserInventory, type Spec } from "./proof-inputs";
import { readBrowserCosts } from "./browser-shards";

export type Domain = "fast" | "unit" | "browser" | "layout" | "endurance";
const fast = new Set(Object.values(FAST_TESTS).flat());
export function browserDomain(spec: Spec): Domain {
  if (spec.project === "ui-react-endurance") return "endurance";
  if (spec.project === "ui-react-layout") return "layout";
  return "browser";
}
export function assertInventory(specs: readonly Spec[], leaves: readonly string[]): void {
  const keys = specs.map((spec) => `${spec.project}::${spec.file}`);
  if (keys.length !== new Set(keys).size) throw new Error("Duplicate proof scenario ownership");
  for (const file of leaves)
    if (!specs.some((spec) => spec.file === file))
      throw new Error(`Undiscovered browser scenario: ${file}`);
  for (const spec of specs) {
    if (spec.file.endsWith(".endurance.tsx") !== (browserDomain(spec) === "endurance"))
      throw new Error(`Wrong endurance ownership: ${spec.project}::${spec.file}`);
  }
}

const SCENARIO_CALLEE =
  /^(test|it)(?:\.(?:each|for|skip|todo|only|concurrent|sequential|fails|skipIf|runIf))*$/;
const ASSERTION_CALLEE = /^(?:expect|assert)(?:\.|\(|$)/;
const INTERESTING_ROOTS = new Set(["test", "it", "expect", "assert"]);

function rootCalleeName(expr: ts.Expression): string | undefined {
  let current: ts.Expression = expr;
  for (;;) {
    if (ts.isIdentifier(current)) return current.text;
    if (
      ts.isPropertyAccessExpression(current) ||
      ts.isCallExpression(current) ||
      ts.isElementAccessExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isExpressionWithTypeArguments(current)
    ) {
      current = current.expression;
      continue;
    }
    return undefined;
  }
}

/** Locations are declarations, not a fabricated expansion of runtime parameter tables.
 * The project/file plus source location identifies each default execution instance.
 * Shared helper assertions stay explicit instead of being attributed to one caller. */
export function sourceAssertions(
  source: string,
  file: string,
): { scenarios: { line: number; declaration: string }[]; assertions: number[] } {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const scenarios: { line: number; declaration: string }[] = [];
  const assertions: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const rootName = rootCalleeName(node.expression);
      if (rootName !== undefined && INTERESTING_ROOTS.has(rootName)) {
        const callee = node.expression.getText(ast);
        const isScenario = SCENARIO_CALLEE.test(callee) && node.arguments.length > 0;
        const isAssertion = ASSERTION_CALLEE.test(callee);
        if (isScenario || isAssertion) {
          const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
          if (isScenario) scenarios.push({ line, declaration: node.arguments[0]!.getText(ast) });
          if (isAssertion) assertions.push(line);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { scenarios, assertions: [...new Set(assertions)].sort((a, b) => a - b) };
}

export async function proofInventory(root: string) {
  // Start Vitest's child-process discovery first so Bun test discovery and AST
  // scanning overlap with it in the main process.
  const specsPromise = browserInventory(root);
  const sources = new Map<string, string>();
  const readSource = (file: string): string => {
    let text = sources.get(file);
    if (text === undefined) {
      text = readFileSync(join(root, file), "utf8");
      sources.set(file, text);
    }
    return text;
  };
  const parsed = new Map<string, ReturnType<typeof sourceAssertions>>();
  const assertionsFor = (file: string) => {
    let info = parsed.get(file);
    if (!info) {
      info = sourceAssertions(readSource(file), file);
      parsed.set(file, info);
    }
    return info;
  };
  const costs = readBrowserCosts(join(root, "scripts/browser-shard-costs.json"));
  const bunRows = discoverTests(root, TEST_ROOTS).map((file) => {
    const key = `bun::${file}`;
    const info = assertionsFor(file);
    return {
      key,
      file,
      domain: fast.has(file) ? ("fast" as const) : ("unit" as const),
      scenarios: info.scenarios,
      assertions: info.assertions,
      measuredSeconds: costs.seconds[key] ?? null,
    };
  });
  const leaves = [
    ...new Bun.Glob("packages/**/*.{layout,offline,endurance,visual,pointer}.tsx").scanSync({
      cwd: root,
    }),
  ].sort();
  const specs = await specsPromise;
  assertInventory(specs, leaves);
  // A side-effect import would execute a moved scenario in two projects.
  const checkedSpecs = new Set<string>();
  for (const spec of specs) {
    if (checkedSpecs.has(spec.file)) continue;
    checkedSpecs.add(spec.file);
    const source = readSource(spec.file);
    if (/from\s*["'][^"']*\.endurance|import\s*["'][^"']*\.endurance/.test(source))
      throw new Error(`Imported endurance scenario: ${spec.file}`);
  }
  const specRows = specs.map((spec) => {
    const key = `${spec.project}::${spec.file}`;
    const info = assertionsFor(spec.file);
    return {
      key,
      file: spec.file,
      domain: browserDomain(spec),
      scenarios: info.scenarios,
      assertions: info.assertions,
      measuredSeconds: costs.seconds[key] ?? null,
    };
  });
  const rows = [...bunRows, ...specRows];
  if (rows.length !== new Set(rows.map((row) => row.key)).size)
    throw new Error("Duplicate proof inventory key");
  return {
    version: 1,
    rows,
    unmeasuredBrowserSpecs: rows
      .filter(
        (row) =>
          ["browser", "layout", "endurance"].includes(row.domain) && row.measuredSeconds === null,
      )
      .map((row) => row.key),
  };
}
if (import.meta.main) {
  try {
    const root = resolve(import.meta.dir, "..");
    const inventory = await proofInventory(root);
    await Bun.write(
      join(root, "tmp/proof-inventory.json"),
      JSON.stringify(inventory, null, 2) + "\n",
    );
    console.log(
      `Discovered ${inventory.rows.length} product execution instances; ${inventory.unmeasuredBrowserSpecs.length} browser costs remain explicitly unmeasured (never excluded). See tmp/proof-inventory.json.`,
    );
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
