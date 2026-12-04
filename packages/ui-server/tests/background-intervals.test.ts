/**
 * Every interval this package starts is unref'd (#5263).
 *
 * An interval is background work: a keepalive, a heartbeat, a revocation
 * poll. A referenced one keeps the process alive after everything else has
 * finished, so a closed test app, a cron runner or a server whose shutdown
 * misses one clear never exits. `.unref?.()` makes the handle stop counting
 * towards that without changing when it fires.
 *
 * AST-based: each `setInterval(...)` call's handle must have an `.unref` call
 * on the same name in the same file. A call whose handle has no name (a timer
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

/** The handle name each `setInterval(...)` call is assigned to, or null when it has none. */
function intervalHandles(file: string, text: string): { line: number; handle: string | null }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const found: { line: number; handle: string | null }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "setInterval") {
      let outer: ts.Node = node;
      while (ts.isAsExpression(outer.parent) || ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
      const parent = outer.parent;
      const handle = ts.isVariableDeclaration(parent) && parent.initializer === outer
        ? parent.name.getText(source)
        : ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === outer
          ? parent.left.getText(source)
          : null;
      found.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, handle });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** `file:line` of each interval that is not unref'd. */
function referencedIntervals(file: string, text: string, exempt: boolean): string[] {
  return intervalHandles(file, text)
    .filter(({ handle }) => handle === null ? !exempt : !text.includes(`${handle}.unref`))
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
    `;
    expect(referencedIntervals("f.ts", fixture, false)).toEqual([
      "f.ts:2 (kept)", "f.ts:4 (poll)", "f.ts:7 (unnamed handle)",
    ]);
    expect(referencedIntervals("f.ts", fixture, true)).toEqual(["f.ts:2 (kept)", "f.ts:4 (poll)"]);
  });

  test("no interval in src keeps the process alive", () => {
    const offenders: string[] = [];
    let intervals = 0;
    for (const path of new Bun.Glob("**/*.ts").scanSync(SRC)) {
      const file = join(SRC, path), text = readFileSync(file, "utf8");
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
