// Refuses a local copy of a test need that has a shared owner (#4835, #4838, #4840, #4837).
//
// Why: a test that waits for a condition, runs Git or boots an app writes the
// same few lines as the next file, and the copies drift apart (bounds,
// environments, flags). A fix to one copy then misses the others. Each rule in
// RULES names one such need, the shape of a local copy and the shared owner a
// test imports instead.
//
// Files that still hold a copy are listed in scripts/checks/test-helper-baseline.json
// with their rule, their exact number of sites and a one-line reason (a
// follow-up slice, or why the copy stays). A file with more sites than its
// entry fails, so a new copy in a listed file is still refused; an entry whose
// file now has fewer sites fails as stale, so the baseline only shrinks.
//
// The scan is textual except for one structural match: a loop that sleeps
// and compares a clock reading or an attempt count with a bound (#5045, #5168),
// which the polling-helper rule reads on the parsed tree. It reads tracked-style
// `.ts` and `.tsx` files under `packages/*/tests` and `tests` below the root it
// is given.

import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import ts from "typescript";
import { declarationOf } from "../lib/scope";
import { hasAsciiUnicodeEscape, parse, parseShallow, treeFiles } from "../lib/source";

interface Site {
  rule: string;
  file: string;
  line: number;
  name: string;
}

interface Rule {
  id: string;
  /** What a site is, for the report. */
  refused: string;
  /** Where the shared owner lives, for the report. */
  instead: string;
  /** Files that are the shared owner (or deliberately another one). */
  allowed: readonly string[];
  /** Globs this rule scans; defaults to `SCANNED`. */
  globs?: readonly string[];
  sites(text: string, file: string): Array<{ line: number; name: string }>;
}

export interface BaselineEntry {
  rule: string;
  file: string;
  count: number;
  reason: string;
}

const SCANNED = [
  "packages/*/tests/**/*.{ts,tsx}",
  "tests/**/*.{ts,tsx}",
  "scripts/tests/**/*.{ts,tsx}",
];
export const BASELINE = "scripts/checks/test-helper-baseline.json";

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * The text of a declaration starting at `start`: up to the bracket that
 * closes its body, or the `;` that ends it, skipping strings and comments.
 */
function declarationText(text: string, start: number, maxLines = 80): string {
  let depth = 0,
    lines = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n" && ++lines > maxLines) return text.slice(start, i);
    if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = (end < 0 ? text.length : end) - 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0 && c === "}") return text.slice(start, i + 1);
    } else if (c === ";" && depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

const POLL_NAMES = "until|waitFor|waitUntil|eventually|poll";
// A function declaration, or a `const` whose value is a function. A deadline
// such as `const until = Date.now() + 5000` is not a helper.
const POLL_HEAD = new RegExp(
  String.raw`^[ \t]*(?:export\s+)?(?:(?:async\s+)?function\s*\*?\s*(${POLL_NAMES})\b|const\s+(${POLL_NAMES})\s*(?::[^=\n]+)?=\s*(?:async\b|function\b|\(|[A-Za-z_$][\w$]*\s*=>))`,
  "gm",
);
const SLEEPS = /\bsetTimeout\b|\bsetImmediate\b|\bsleep\s*\(/;
const LOOP_KEYWORDS = /\b(?:while|for|do)\b/;
const ATTEMPT_LOOP_MARKER = /\/\/\s*attempt-loop:\s*\S/;
const COMPARES = new Set([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

const some = (node: ts.Node, test: (node: ts.Node) => boolean): boolean =>
  test(node) || ts.forEachChild(node, (child) => some(child, test) || undefined) === true;
/** `Date.now()` or `performance.now()`. */
const isClock = (node: ts.Node) =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === "now" &&
  ts.isIdentifier(node.expression.expression) &&
  (node.expression.expression.text === "Date" || node.expression.expression.text === "performance");
const isWatchdog = (node: ts.Node) =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "watchdogMs";

const BUN_TEST_REGISTRARS = new Set(["test", "it"]);
const BUN_HOOK_REGISTRARS = new Set(["beforeAll", "afterAll", "beforeEach", "afterEach"]);
const BUN_DEFAULT_TIMEOUT = "setDefaultTimeout";
const BUN_TEST_MODIFIERS = new Set([
  "only",
  "skip",
  "todo",
  "failing",
  "concurrent",
  "serial",
  "if",
  "skipIf",
  "each",
]);
const BUN_CURRIED_MODIFIERS = new Set(["each", "if", "skipIf"]);

/**
 * `bun:test` test, hook, and `setDefaultTimeout` timeout arguments wrapped in
 * `watchdogMs(...)` (#5166). `scripts/test-deadline-preload.ts` already scales
 * Bun registrars and `setDefaultTimeout` by `DETERMINISM_PARTITIONS.deadlineFactor`
 * (8x), so passing `watchdogMs(n)` scales twice (64x). Scoped strictly to files
 * that import `"bun:test"` so Vitest specs (where explicit timeouts opt in with
 * `watchdogMs`) are never matched.
 */
function bunRegistrarWatchdogSites(
  file: string,
  text: string,
): Array<{ line: number; name: string }> {
  if (!text.includes("bun:test") || !text.includes("watchdogMs")) return [];
  const source = parse(file, text);
  const testRegistrars = new Set<string>();
  const hookRegistrars = new Set<string>();
  const defaultTimeoutRegistrars = new Set<string>();
  const namespaces = new Set<string>();
  const watchdogNames = new Set<string>(["watchdogMs"]);
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (spec === "bun:test") {
      if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (BUN_TEST_REGISTRARS.has(imported)) testRegistrars.add(el.name.text);
          else if (BUN_HOOK_REGISTRARS.has(imported)) hookRegistrars.add(el.name.text);
          else if (imported === BUN_DEFAULT_TIMEOUT) defaultTimeoutRegistrars.add(el.name.text);
        }
      }
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if ((el.propertyName ?? el.name).text === "watchdogMs") watchdogNames.add(el.name.text);
      }
    }
  }
  if (
    testRegistrars.size === 0 &&
    hookRegistrars.size === 0 &&
    defaultTimeoutRegistrars.size === 0 &&
    namespaces.size === 0
  )
    return [];
  const isWatchdogCall = (node: ts.Node) =>
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    watchdogNames.has(node.expression.text);
  const isScaledBinding = (id: ts.Identifier): boolean => {
    const init = initializerOf(id);
    return init !== undefined && some(init, isWatchdogCall);
  };
  const exprUsesWatchdog = (expr: ts.Expression): boolean =>
    some(expr, isWatchdogCall) || readsIn(expr).some(isScaledBinding);
  const propName = (name: ts.PropertyName): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
      ? name.text
      : undefined;
  const timeoutArgUsesWatchdog = (arg: ts.Expression, objectOnly: boolean): boolean => {
    if (ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && propName(prop.name) === "timeout") {
          if (exprUsesWatchdog(prop.initializer)) return true;
        } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "timeout") {
          if (isScaledBinding(prop.name)) return true;
        }
      }
      return false;
    }
    return objectOnly ? false : exprUsesWatchdog(arg);
  };
  const registrarOf = (
    expr: ts.Expression,
  ): { kind: "test" | "hook" | "defaultTimeout"; name: string } | undefined => {
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    if (ts.isIdentifier(expr)) {
      if (testRegistrars.has(expr.text)) return { kind: "test", name: expr.text };
      if (hookRegistrars.has(expr.text)) return { kind: "hook", name: expr.text };
      if (defaultTimeoutRegistrars.has(expr.text))
        return { kind: "defaultTimeout", name: expr.text };
      return undefined;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      if (ts.isIdentifier(expr.expression) && namespaces.has(expr.expression.text)) {
        const member = expr.name.text;
        if (BUN_TEST_REGISTRARS.has(member))
          return { kind: "test", name: `${expr.expression.text}.${member}` };
        if (BUN_HOOK_REGISTRARS.has(member))
          return { kind: "hook", name: `${expr.expression.text}.${member}` };
        if (member === BUN_DEFAULT_TIMEOUT)
          return { kind: "defaultTimeout", name: `${expr.expression.text}.${member}` };
      }
      if (BUN_TEST_MODIFIERS.has(expr.name.text)) {
        const base = registrarOf(expr.expression);
        if (base?.kind === "test") return { kind: "test", name: `${base.name}.${expr.name.text}` };
      }
      return undefined;
    }
    if (
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      BUN_CURRIED_MODIFIERS.has(expr.expression.name.text)
    ) {
      const base = registrarOf(expr.expression.expression);
      if (base?.kind === "test")
        return { kind: "test", name: `${base.name}.${expr.expression.name.text}` };
    }
    return undefined;
  };
  const found: Array<{ line: number; name: string }> = [];
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const reg = registrarOf(node.expression);
      if (reg) {
        let badArg: ts.Expression | undefined;
        if (reg.kind === "test") {
          if (node.arguments[2] && timeoutArgUsesWatchdog(node.arguments[2], false))
            badArg = node.arguments[2];
          else if (node.arguments[1] && timeoutArgUsesWatchdog(node.arguments[1], true))
            badArg = node.arguments[1];
        } else if (reg.kind === "hook") {
          if (node.arguments[1] && timeoutArgUsesWatchdog(node.arguments[1], false))
            badArg = node.arguments[1];
        } else if (node.arguments[0] && timeoutArgUsesWatchdog(node.arguments[0], false)) {
          badArg = node.arguments[0];
        }
        if (badArg) found.push({ line: lineAt(text, badArg.getStart(source)), name: reg.name });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found.sort((a, b) => a.line - b.line);
}

/** The name of the function a loop sits in, or the loop kind when it sits in no named function. */
function enclosingName(node: ts.Node, fallback = "deadline loop"): string {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope)) continue;
    if ("name" in scope && scope.name && ts.isIdentifier(scope.name)) return scope.name.text;
    if (ts.isVariableDeclaration(scope.parent) && ts.isIdentifier(scope.parent.name))
      return scope.parent.name.text;
    return fallback;
  }
  return fallback;
}

/** Names a node reads, leaving out property names such as `deadline` in `state.deadline`. */
function readsIn(node: ts.Node): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const walk = (child: ts.Node): void => {
    if (
      ts.isIdentifier(child) &&
      !(ts.isPropertyAccessExpression(child.parent) && child.parent.name === child)
    )
      out.push(child);
    ts.forEachChild(child, walk);
  };
  walk(node);
  return out;
}

const initializerOf = (name: ts.Identifier) => {
  const declaration = declarationOf(name);
  return declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
};

/** The function, or the file, a node sits in. */
const functionOf = (node: ts.Node): ts.Node => {
  let scope = node.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  return scope ?? node;
};

/**
 * Loops that sleep and compare `Date.now()` or `performance.now()` with a
 * bound (#5045): a deadline loop, inline or in a helper of any name. The
 * clock may be read in the comparison or held in a name declared in the
 * loop's own function, such as `now` or `elapsed = Date.now() - start`
 * (#5056). A bound through `watchdogMs`, in the comparison or in the
 * initializer of the declaration a name in it reads (#5054), is a scaled
 * watchdog and passes. A comparison inside a nested function or sleeping loop
 * belongs to that one, and one inside a nested loop that does not sleep to the
 * loop around it, so a site is the innermost sleeping loop.
 */
const CLOCK_CALL = /\b(?:Date|performance)(?:\s|\/\*[\s\S]*?\*\/)*\.(?:\s|\/\*[\s\S]*?\*\/)*now\b/;

function deadlineLoops(
  file: string,
  text: string,
): Array<{ index: number; line: number; name: string }> {
  if (!SLEEPS.test(text) || !LOOP_KEYWORDS.test(text)) return [];
  const source = parse(file, text);
  const hasClock =
    ((text.includes("Date") || text.includes("performance")) &&
      text.includes("now") &&
      CLOCK_CALL.test(text)) ||
    hasAsciiUnicodeEscape(text);
  let lines: string[] | undefined;
  const lineText = (line: number) => (lines ??= text.split("\n"))[line - 1]!;
  const found: Array<{ index: number; line: number; name: string }> = [];
  const sleeps = (loop: ts.Node) => SLEEPS.test(text.slice(loop.getStart(source), loop.end));
  const scaledName = (name: ts.Identifier) => {
    const initializer = initializerOf(name);
    return initializer !== undefined && some(initializer, isWatchdog);
  };
  /** The initializer of a name that holds a clock reading taken in the loop's own function. */
  const clockReading = (name: ts.Identifier, loop: ts.Node) => {
    const declaration = declarationOf(name);
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !declaration.initializer ||
      functionOf(declaration) !== functionOf(loop)
    )
      return undefined;
    return some(declaration.initializer, isClock) ? declaration.initializer : undefined;
  };
  // A clock reading through a name keeps a bound it was derived from: `remaining = deadline - Date.now()`.
  const unscaled = (comparison: ts.Node, loop: ts.Node) =>
    ![comparison, ...readsIn(comparison).map((name) => clockReading(name, loop))].some(
      (part) => part !== undefined && (some(part, isWatchdog) || readsIn(part).some(scaledName)),
    );
  const clockComparisons = (loop: ts.IterationStatement) => {
    const out: ts.BinaryExpression[] = [];
    const walk = (node: ts.Node): void => {
      if (
        node !== loop &&
        (ts.isFunctionLike(node) || (ts.isIterationStatement(node, false) && sleeps(node)))
      )
        return;
      if (
        ts.isBinaryExpression(node) &&
        COMPARES.has(node.operatorToken.kind) &&
        (some(node, isClock) ||
          readsIn(node).some((name) => clockReading(name, loop) !== undefined))
      )
        out.push(node);
      ts.forEachChild(node, walk);
    };
    walk(loop);
    return out;
  };
  const hasNestedSleepingLoop = (loop: ts.IterationStatement): boolean => {
    let nested = false;
    const walk = (node: ts.Node): void => {
      if (nested) return;
      if (node !== loop && ts.isFunctionLike(node)) return;
      if (node !== loop && ts.isIterationStatement(node, false) && sleeps(node)) {
        nested = true;
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(loop);
    return nested;
  };
  const hasEarlyExit = (loop: ts.IterationStatement): boolean => {
    let exited = false;
    const walk = (node: ts.Node): void => {
      if (exited) return;
      if (
        node !== loop &&
        (ts.isFunctionLike(node) ||
          ts.isIterationStatement(node, false) ||
          ts.isSwitchStatement(node))
      )
        return;
      if (ts.isBreakStatement(node) || ts.isReturnStatement(node)) {
        exited = true;
        return;
      }
      ts.forEachChild(node, walk);
    };
    walk(loop.statement);
    return exited;
  };
  const isAttemptPollingLoop = (loop: ts.IterationStatement, line: number): boolean => {
    if (!ts.isForStatement(loop) && !ts.isWhileStatement(loop)) return false;
    if (hasNestedSleepingLoop(loop)) return false;
    if (
      ATTEMPT_LOOP_MARKER.test(lineText(line)) ||
      (line > 1 && ATTEMPT_LOOP_MARKER.test(lineText(line - 1)))
    )
      return false;
    const cond = ts.isForStatement(loop) ? loop.condition : loop.expression;
    if (!cond) return false;
    // Bound must compare against a count, and the loop must poll a condition
    // either in the loop guard (`&&` / `||`) or via an early `break` / `return`.
    const comparisons: ts.BinaryExpression[] = [];
    const findComp = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && COMPARES.has(node.operatorToken.kind))
        comparisons.push(node);
      ts.forEachChild(node, findComp);
    };
    findComp(cond);
    if (comparisons.length === 0) return false;
    const hasCompoundGuard = some(
      cond,
      (n) =>
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          n.operatorToken.kind === ts.SyntaxKind.BarBarToken),
    );
    if (!hasCompoundGuard && !hasEarlyExit(loop)) return false;
    // Opt-in through watchdogMs in the loop condition or sleep expression passes.
    if (some(cond, isWatchdog) || readsIn(cond).some(scaledName)) return false;
    if (
      some(
        loop.statement,
        (n) =>
          ts.isCallExpression(n) &&
          SLEEPS.test(n.getText(source)) &&
          (some(n, isWatchdog) || readsIn(n).some(scaledName)),
      )
    )
      return false;
    return true;
  };
  const loops = (node: ts.Node): void => {
    if (ts.isIterationStatement(node, false) && sleeps(node)) {
      const clockHits = hasClock ? clockComparisons(node) : [];
      if (clockHits.some((comparison) => unscaled(comparison, node))) {
        const index = node.getStart(source);
        found.push({
          index,
          line: lineAt(text, index),
          name: enclosingName(node, "deadline loop"),
        });
      } else if (clockHits.length === 0) {
        const index = node.getStart(source);
        const line = lineAt(text, index);
        if (isAttemptPollingLoop(node, line)) {
          found.push({ index, line, name: enclosingName(node, "attempt loop") });
        }
      }
    }
    ts.forEachChild(node, loops);
  };
  loops(source);
  return found;
}

// The libraries a test can launch a browser with, and the calls that launch one.
const BROWSER_LIBRARIES = new Set([
  "playwright",
  "playwright-core",
  "@playwright/test",
  "puppeteer",
  "puppeteer-core",
]);
const BROWSER_LAUNCHES = new Set(["launch", "launchPersistentContext", "launchServer"]);

/**
 * Calls that launch a browser through a value bound from Playwright or
 * Puppeteer (#5043): `chromium.launch(…)`, `puppeteer.launch(…)`,
 * `pw.chromium.launch(…)` or an imported `launch(…)`. A binding comes from a
 * static import, `import()` or `require()` of the library. A call through any
 * other value, such as a product launcher a test injects or wraps, is not a
 * site: what it launches is the product's behaviour.
 */
function browserLaunches(file: string, text: string): Array<{ line: number; name: string }> {
  if (
    !/playwright|puppeteer/.test(text) ||
    (!text.includes("launch") && !hasAsciiUnicodeEscape(text))
  )
    return [];
  const source = parseShallow(file, text);
  // Local names bound to a library or to one of its exports, with the export's name.
  const bound = new Map<string, string>();
  const isLibrary = (node: ts.Expression): boolean => {
    while (
      ts.isAwaitExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      (ts.isPropertyAccessExpression(node) && node.name.text === "default")
    )
      node = node.expression;
    return (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]!) &&
      BROWSER_LIBRARIES.has(node.arguments[0].text)
    );
  };
  const bind = (name: ts.BindingName, exported: string) => {
    if (ts.isIdentifier(name)) {
      bound.set(name.text, exported);
      return;
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const key =
        element.propertyName && ts.isIdentifier(element.propertyName)
          ? element.propertyName.text
          : undefined;
      bind(element.name, key ?? (ts.isIdentifier(element.name) ? element.name.text : exported));
    }
  };
  const found: Array<{ line: number; name: string }> = [];
  const walk = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      BROWSER_LIBRARIES.has(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) bound.set(clause.name.text, "default");
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) bound.set(bindings.name.text, "*");
        else if (bindings)
          for (const element of bindings.elements)
            if (!element.isTypeOnly)
              bound.set(element.name.text, (element.propertyName ?? element.name).text);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && isLibrary(node.initializer)) {
      bind(node.name, "*");
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let root: ts.Expression = callee;
      while (ts.isPropertyAccessExpression(root)) root = root.expression;
      const launches = ts.isPropertyAccessExpression(callee)
        ? BROWSER_LAUNCHES.has(callee.name.text)
        : ts.isIdentifier(callee) && BROWSER_LAUNCHES.has(bound.get(callee.text) ?? "");
      if (launches && ts.isIdentifier(root) && bound.has(root.text))
        found.push({ line: lineAt(text, node.getStart(source)), name: callee.getText(source) });
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

// `resolveServerConfig({ … })` with both keys a test app boots with.
const BOOT_CONFIG = /\bresolveServerConfig\s*\(\s*\{/g;
// A path built under the shared temp root. Only `mkdtemp` makes one that is
// unpredictable; anything else needs a `// tmp-path: <reason>` marker.
const TMP_PATH = /\b(?:join|resolve)\(\s*(?:os\.)?tmpdir\(\)\s*,/g;
const MKDTEMP_ARGUMENT = /\bmkdtemp(?:Sync)?\(\s*$/;
const TMP_PATH_MARKER = /\/\/\s*tmp-path:\s*\S/;
// A Git runner named `git`: a function declaration or a `const` binding.
const GIT_RUNNER =
  /^[ \t]*(?:export\s+)?(?:async\s+)?(?:function\s+git\s*\(|const\s+git\s*(?::[^=\n]+)?=(?!=))/gm;
const configKeys = (literal: string) =>
  new Set([...literal.matchAll(/\b([A-Z][A-Z0-9_]{3,})\s*:/g)].map((match) => match[1]!));

const RULES: readonly Rule[] = [
  {
    id: "polling-helper",
    refused: "a local polling helper that sleeps in its loop",
    instead:
      "wait with `until` from tests/helpers/until.ts, whose bound is a watchdog the load gate scales",
    allowed: ["tests/helpers/until.ts", "tests/helpers/planning-control.ts"],
    sites(text, file) {
      if (!SLEEPS.test(text)) return [];
      const found: Array<{ line: number; name: string }> = [];
      const helpers: Array<[number, number]> = [];
      for (const match of text.matchAll(POLL_HEAD)) {
        const declaration = declarationText(text, match.index!);
        if (!SLEEPS.test(declaration)) continue;
        found.push({ line: lineAt(text, match.index!), name: match[1] ?? match[2]! });
        helpers.push([match.index!, match.index! + declaration.length]);
      }
      // A deadline loop under any name; one inside a helper found above is that helper's site.
      for (const loop of deadlineLoops(file, text)) {
        if (!helpers.some(([start, end]) => loop.index >= start && loop.index < end))
          found.push({ line: loop.line, name: loop.name });
      }
      return found.sort((a, b) => a.line - b.line);
    },
  },
  {
    id: "boot-config",
    refused: "a hand-written boot config literal (`resolveServerConfig({ AUTH_MODE, HOST, … })`)",
    instead:
      "build it with `testServerConfig` from packages/ui-server/tests/helpers/test-config.ts, which turns every vendor discovery off",
    allowed: ["packages/ui-server/tests/helpers/test-config.ts"],
    sites(text) {
      if (!text.includes("resolveServerConfig")) return [];
      const found: Array<{ line: number; name: string }> = [];
      for (const match of text.matchAll(BOOT_CONFIG)) {
        const keys = configKeys(declarationText(text, match.index! + match[0].length - 1));
        if (keys.has("AUTH_MODE") && keys.has("HOST"))
          found.push({ line: lineAt(text, match.index!), name: "resolveServerConfig" });
      }
      return found;
    },
  },
  {
    id: "git-runner",
    refused: "a local Git runner (`function git(` or `const git =`)",
    instead:
      "run Git with `git` or `gitResult` from packages/core/tests/git-fixture.ts, which ignores the host's system and global Git configuration",
    allowed: ["packages/core/tests/git-fixture.ts"],
    sites(text) {
      if (!text.includes("git")) return [];
      return [...text.matchAll(GIT_RUNNER)].map((match) => ({
        line: lineAt(text, match.index!),
        name: "git",
      }));
    },
  },
  {
    id: "tmp-path",
    refused: "a path under tmpdir() that mkdtemp did not make",
    instead:
      "make the directory with `tempDirs` from tests/helpers/temp.ts, or mark a path that must stay with `// tmp-path: <reason>` on the line or the line above",
    allowed: ["tests/helpers/temp.ts"],
    sites(text) {
      if (!text.includes("tmpdir")) return [];
      const matches = [...text.matchAll(TMP_PATH)];
      if (matches.length === 0) return [];
      const lines = text.split("\n");
      const found: Array<{ line: number; name: string }> = [];
      for (const match of matches) {
        const line = lineAt(text, match.index!);
        const before = text.slice(text.lastIndexOf("\n", match.index!) + 1, match.index!);
        if (
          MKDTEMP_ARGUMENT.test(before) ||
          TMP_PATH_MARKER.test(lines[line - 1]!) ||
          (line > 1 && TMP_PATH_MARKER.test(lines[line - 2]!))
        )
          continue;
        found.push({ line, name: match[0].replace(/\s+/g, "").replace(/,$/, "") });
      }
      return found;
    },
  },
  {
    id: "browser-launch",
    refused:
      "a direct Playwright or Puppeteer browser launch, whose default SIGTERM/SIGHUP handlers close the browser under a stopped worker's live case",
    instead:
      "launch with `launchTestBrowser` or `launchTestPuppeteer` from tests/helpers/browser-launch.ts, which turn those handlers off so a stop signal ends the worker",
    allowed: ["tests/helpers/browser-launch.ts"],
    sites(text, file) {
      return browserLaunches(file, text);
    },
  },
  {
    id: "bun-timeout-watchdog",
    refused:
      "`watchdogMs(...)` passed as a `bun:test` test, hook, or `setDefaultTimeout` timeout argument (double-scaled 64x under determinism)",
    instead:
      "pass the plain base duration `n`; scripts/test-deadline-preload.ts already scales Bun test/hook registrars and `setDefaultTimeout` by the determinism deadline factor",
    allowed: [],
    globs: [...SCANNED, "**/*.test.{ts,tsx}"],
    sites(text, file) {
      return bunRegistrarWatchdogSites(file, text);
    },
  },
];

export function scanSource(file: string, text: string, rules: readonly Rule[] = RULES): Site[] {
  return rules.flatMap((rule) =>
    rule.allowed.includes(file)
      ? []
      : rule.sites(text, file).map((site) => ({ rule: rule.id, file, ...site })),
  );
}

function testFiles(root: string, globs: readonly string[] = SCANNED): string[] {
  return treeFiles(root, globs).filter((file) => !/(^|\/)(node_modules|dist)\//.test(file));
}

/** Shape problems in a baseline: an unknown rule, a missing reason, a duplicate, the wrong order. */
export function baselineProblems(
  entries: readonly BaselineEntry[],
  rules: readonly Rule[] = RULES,
): string[] {
  const problems: string[] = [];
  const ids = new Set(rules.map((rule) => rule.id));
  const key = (entry: BaselineEntry) => `${entry.rule}\u0000${entry.file}`;
  entries.forEach((entry, index) => {
    const where = `${BASELINE} entry ${index + 1} (${entry.rule} ${entry.file})`;
    if (!ids.has(entry.rule))
      problems.push(`${where}: no rule is named ${JSON.stringify(entry.rule)}`);
    if (typeof entry.reason !== "string" || entry.reason.trim().length < 10)
      problems.push(`${where}: needs a one-line reason`);
    if (!Number.isSafeInteger(entry.count) || entry.count < 1)
      problems.push(`${where}: count must be a positive whole number`);
    const previous = entries[index - 1];
    if (previous && key(previous) >= key(entry))
      problems.push(`${where}: entries are sorted by rule, then file, with no duplicates`);
  });
  return problems;
}

interface Report {
  /** Sites in files with no baseline entry, or in a file over its entry. */
  findings: Site[];
  /** Baseline entries whose file holds a different number of sites. */
  miscounted: Array<{ rule: string; file: string; expected: number; actual: number }>;
  problems: string[];
}

export function readBaseline(root: string): BaselineEntry[] {
  const path = resolve(root, BASELINE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as BaselineEntry[]) : [];
}

export function scanTree(
  root: string,
  baseline: readonly BaselineEntry[] = readBaseline(root),
  rules: readonly Rule[] = RULES,
): Report {
  const filesByGlobs = new Map<string, string[]>();
  const contents = new Map<string, string>();
  const readCached = (file: string): string => {
    let text = contents.get(file);
    if (text === undefined) {
      text = readFileSync(resolve(root, file), "utf8");
      contents.set(file, text);
    }
    return text;
  };
  const sites: Site[] = [];
  for (const rule of rules) {
    const globs = rule.globs ?? SCANNED;
    const key = globs.join("\u0000");
    let files = filesByGlobs.get(key);
    if (!files) {
      files = testFiles(root, globs);
      filesByGlobs.set(key, files);
    }
    for (const file of files) {
      if (rule.allowed.includes(file)) continue;
      for (const site of rule.sites(readCached(file), file))
        sites.push({ rule: rule.id, file, ...site });
    }
  }
  sites.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule),
  );
  const listed = new Map(baseline.map((entry) => [`${entry.rule}\u0000${entry.file}`, entry]));
  const byEntry = new Map<string, Site[]>();
  for (const site of sites) {
    const key = `${site.rule}\u0000${site.file}`;
    byEntry.set(key, [...(byEntry.get(key) ?? []), site]);
  }
  const findings: Site[] = [],
    miscounted: Report["miscounted"] = [];
  for (const [key, found] of byEntry) {
    const entry = listed.get(key);
    if (!entry || found.length > entry.count) findings.push(...found);
  }
  for (const entry of baseline) {
    const actual = byEntry.get(`${entry.rule}\u0000${entry.file}`)?.length ?? 0;
    if (actual < entry.count)
      miscounted.push({ rule: entry.rule, file: entry.file, expected: entry.count, actual });
  }
  return { findings, miscounted, problems: baselineProblems(baseline, rules) };
}

/** The gate as `bun run lint` runs it in process: prints what the standalone run prints and returns its exit code. */
export function lintGate(root: string): number {
  const { findings, miscounted, problems } = scanTree(root);
  if (findings.length === 0 && miscounted.length === 0 && problems.length === 0) {
    console.log("No test file holds a new local copy of a shared test helper.");
    return 0;
  }
  for (const rule of RULES) {
    const mine = findings.filter((site) => site.rule === rule.id);
    if (mine.length === 0) continue;
    console.error(`${rule.refused} (${rule.id}); ${rule.instead}:`);
    for (const site of mine) console.error(`  ${site.file}:${site.line}: ${site.name}`);
  }
  for (const entry of miscounted) {
    console.error(
      `  ${entry.file}: ${BASELINE} records ${entry.expected} ${entry.rule} site(s), found ${entry.actual}; ` +
        "the entry is stale: lower its count, or remove it when none is left",
    );
  }
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    `\n${findings.length + miscounted.length + problems.length} finding(s). A copy that must stay local goes in ${BASELINE} with its reason.`,
  );
  return 1;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? process.cwd())));
