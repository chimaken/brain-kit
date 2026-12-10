/**
 * Every interval this package starts is unref'd (#5263).
 *
 * An interval is background work: a keepalive, a heartbeat, a revocation
 * poll. A referenced one keeps the process alive after everything else has
 * finished, so a closed test app, a cron runner or a server whose shutdown
 * misses one clear never exits. `.unref?.()` makes the handle stop counting
 * towards that without changing when it fires.
 *
 * AST-based: each `setInterval(...)` call, bare or through an object such as
 * an injected `timers.setInterval(...)`, must have its handle's `.unref` call
 * in the same enclosing function. A call whose handle has no name (a timer
 * factory that returns it) is exempt only with the reason its caller unrefs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join, relative, resolve } from "path";
import ts from "typescript";

const SRC = resolve(import.meta.dir, "../src");
/** File → why its unnamed interval handle is unref'd elsewhere. */
const EXEMPT: Record<string, string> = {
  "inbox/runtime.ts": "the injected timer factory returns the handle; arm() unrefs it",
};

const isIntervalCall = (node: ts.CallExpression) =>
  ts.isIdentifier(node.expression)
    ? node.expression.text === "setInterval"
    : ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setInterval";

/** The function (or file) whose body must unref a handle created inside it. */
function enclosingScope(node: ts.Node): ts.Node {
  for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at;
  return node.getSourceFile();
}

/** Each `setInterval(...)` call: its handle name (null when it has none) and the scope that must unref it. */
function intervalHandles(
  file: string,
  text: string,
): { line: number; handle: string | null; scope: string }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const found: { line: number; handle: string | null; scope: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isIntervalCall(node)) {
      let outer: ts.Node = node;
      while (ts.isAsExpression(outer.parent) || ts.isParenthesizedExpression(outer.parent))
        outer = outer.parent;
      const parent = outer.parent;
      const handle =
        ts.isVariableDeclaration(parent) && parent.initializer === outer
          ? parent.name.getText(source)
          : ts.isBinaryExpression(parent) &&
              parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              parent.right === outer
            ? parent.left.getText(source)
            : null;
      found.push({
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        handle,
        scope: enclosingScope(node).getText(source),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** `file:line` of each interval that is not unref'd. */
function referencedIntervals(file: string, text: string, exempt: boolean): string[] {
  return intervalHandles(file, text)
    .filter(({ handle, scope }) => (handle === null ? !exempt : !scope.includes(`${handle}.unref`)))
    .map(({ line, handle }) => `${file}:${line} (${handle ?? "unnamed handle"})`);
}

describe("background intervals", () => {
  test("the detector flags a referenced interval and accepts an unref'd one", () => {
    const fixture = `
      const kept = setInterval(() => {}, 100);
      let poll: ReturnType<typeof setInterval> | undefined;
      poll = setInterval(() => {}, 100) as ReturnType<typeof setInterval>;
      const released = setInterval(() => {}, 100);
      released.unref?.();
      const factory = () => setInterval(() => {}, 100);
      function watch() { const timer = setInterval(() => {}, 100); timer.unref?.(); }
      function poll() { const timer = setInterval(() => {}, 100); }
      const injected = timers.setInterval(() => {}, 100);
      const owned = globalThis.setInterval(() => {}, 100);
      owned.unref();
    `;
    expect(referencedIntervals("f.ts", fixture, false)).toEqual([
      "f.ts:2 (kept)",
      "f.ts:4 (poll)",
      "f.ts:7 (unnamed handle)",
      "f.ts:9 (timer)",
      "f.ts:10 (injected)",
    ]);
    expect(referencedIntervals("f.ts", fixture, true)).toEqual([
      "f.ts:2 (kept)",
      "f.ts:4 (poll)",
      "f.ts:9 (timer)",
      "f.ts:10 (injected)",
    ]);
  });

  test("no interval in src keeps the process alive", () => {
    const offenders: string[] = [];
    let intervals = 0;
    for (const path of new Bun.Glob("**/*.ts").scanSync(SRC)) {
      const file = join(SRC, path),
        text = readFileSync(file, "utf8");
      if (!text.includes("setInterval(")) continue;
      const name = relative(SRC, file);
      intervals += intervalHandles(name, text).length;
      offenders.push(...referencedIntervals(name, text, name in EXEMPT));
    }
    // A scan that finds nothing proves nothing.
    expect(intervals).toBeGreaterThan(10);
    expect(offenders, "EVERY_BACKGROUND_INTERVAL_IS_UNREFD").toEqual([]);
  });
});
