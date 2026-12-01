import { aroundAll, aroundEach, expect, inject } from "vitest";
import { commands } from "vitest/browser";
import { diffAndRestoreStorage, snapshotStorage } from "./browser-isolation-helpers.ts";

declare module "vitest" {
  interface ProvidedContext {
    browserIsolation: "full" | "stories";
    expectedReducedMotion: "reduce" | "no-preference";
  }
}

const currentReducedMotion = (): "reduce" | "no-preference" =>
  matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference";

const mode = inject("browserIsolation");
const expectedReducedMotion = inject("expectedReducedMotion");

function rethrowWithLeak(failed: boolean, runError: unknown, leakMessage: string | null): void {
  if (!failed && !leakMessage) return;
  if (!failed) throw new Error(leakMessage!);
  if (!leakMessage) throw runError;
  const original = runError instanceof Error ? runError.message : String(runError);
  throw new Error(`${original} (plus ${leakMessage})`, { cause: runError });
}

if (mode === "full") {
  // Wrap each test outside beforeEach/afterEach/onTestFinished so per-test cleanups
  // run first; any remaining storage or reduced-motion drift is restored immediately
  // and reported loudly against the offending test (#5169).
  aroundEach(async (runTest, ctx) => {
    const localBefore = snapshotStorage(localStorage);
    const sessionBefore = snapshotStorage(sessionStorage);
    let failed = false;
    let runError: unknown;
    try {
      await runTest();
    } catch (error) {
      failed = true;
      runError = error;
    }
    const problems: string[] = [];
    const localLeaks = diffAndRestoreStorage(localStorage, localBefore);
    if (localLeaks.length) problems.push(`localStorage leaked key(s) [${localLeaks.join(", ")}]`);
    const sessionLeaks = diffAndRestoreStorage(sessionStorage, sessionBefore);
    if (sessionLeaks.length) problems.push(`sessionStorage leaked key(s) [${sessionLeaks.join(", ")}]`);
    const actualMotion = currentReducedMotion();
    if (actualMotion !== expectedReducedMotion) {
      await commands.browserIsolationRestoreMotion(expectedReducedMotion);
      problems.push(`prefers-reduced-motion drifted to "${actualMotion}" (expected "${expectedReducedMotion}")`);
    }
    rethrowWithLeak(
      failed,
      runError,
      problems.length
        ? `Browser isolation leak after "${ctx.task.name}" in ${ctx.task.file.name}: ${problems.join("; ")}`
        : null,
    );
  });

  // Wrap each test file outside beforeAll/afterAll so file-level viewport, storage,
  // and reduced-motion baselines are verified after every teardown hook (#5169).
  aroundAll(async (runSuite, suite) => {
    const fileName =
      typeof (suite as { name?: unknown } | undefined)?.name === "string"
        ? (suite as { name: string }).name
        : expect.getState().testPath ?? location.pathname;
    const baselineViewport = await commands.browserIsolationSnapshot();
    const fileLocal = snapshotStorage(localStorage);
    const fileSession = snapshotStorage(sessionStorage);
    const initialMotion = currentReducedMotion();
    if (initialMotion !== expectedReducedMotion) {
      await commands.browserIsolationRestoreMotion(expectedReducedMotion);
      throw new Error(
        `Browser isolation baseline drifted before ${fileName}: prefers-reduced-motion was "${initialMotion}" (expected "${expectedReducedMotion}")`,
      );
    }
    let failed = false;
    let runError: unknown;
    try {
      await runSuite();
    } catch (error) {
      failed = true;
      runError = error;
    }
    const problems: string[] = [];
    const viewport = await commands.browserIsolationCheckViewport(baselineViewport);
    if (viewport.leaked) {
      problems.push(
        `outer viewport drifted from ${viewport.expected.width}x${viewport.expected.height} to ${viewport.actual.width}x${viewport.actual.height} (auto-restored)`,
      );
    }
    const localLeaks = diffAndRestoreStorage(localStorage, fileLocal);
    if (localLeaks.length) problems.push(`localStorage leaked key(s) [${localLeaks.join(", ")}]`);
    const sessionLeaks = diffAndRestoreStorage(sessionStorage, fileSession);
    if (sessionLeaks.length) problems.push(`sessionStorage leaked key(s) [${sessionLeaks.join(", ")}]`);
    const finalMotion = currentReducedMotion();
    if (finalMotion !== expectedReducedMotion) {
      await commands.browserIsolationRestoreMotion(expectedReducedMotion);
      problems.push(`prefers-reduced-motion drifted to "${finalMotion}" (expected "${expectedReducedMotion}")`);
    }
    rethrowWithLeak(
      failed,
      runError,
      problems.length ? `Browser isolation leak in ${fileName}: ${problems.join("; ")}` : null,
    );
  });
} else if (mode !== "stories") {
  throw new Error(`Unknown browser isolation mode: ${String(mode)}`);
}
