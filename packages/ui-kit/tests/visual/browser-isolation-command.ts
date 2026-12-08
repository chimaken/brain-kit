/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommand } from "vitest/node";

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportIsolationResult {
  leaked: boolean;
  expected: ViewportSize;
  actual: ViewportSize;
}

/** Capture the shared outer browser window size before a test file runs (#5169). */
export const browserIsolationSnapshot: BrowserCommand<[], ViewportSize> = async (ctx) => {
  const size = ctx.page.viewportSize();
  if (!size) throw new Error("Browser viewport is unavailable");
  return { width: size.width, height: size.height };
};

/**
 * Verify that the outer browser window matches its pre-file baseline. If a file
 * left the window resized (e.g. an unrestored `commands.formViewport` call),
 * restore the baseline immediately so subsequent files in the worker are never
 * poisoned, and report the leak so the offending file fails loudly (#5169).
 */
export const browserIsolationCheckViewport: BrowserCommand<
  [ViewportSize],
  ViewportIsolationResult
> = async (ctx, expected) => {
  const actual = ctx.page.viewportSize();
  if (!actual) throw new Error("Browser viewport is unavailable");
  const leaked = actual.width !== expected.width || actual.height !== expected.height;
  if (leaked) {
    await ctx.page.setViewportSize({ width: expected.width, height: expected.height });
  }
  return {
    leaked,
    expected,
    actual: { width: actual.width, height: actual.height },
  };
};

/** Restore a project's configured reduced-motion media emulation after a leak (#5169). */
export const browserIsolationRestoreMotion: BrowserCommand<
  ["reduce" | "no-preference"],
  void
> = async (ctx, reducedMotion) => {
  await ctx.page.emulateMedia({ reducedMotion });
};

declare module "vitest/browser" {
  interface BrowserCommands {
    browserIsolationSnapshot(): Promise<ViewportSize>;
    browserIsolationCheckViewport(expected: ViewportSize): Promise<ViewportIsolationResult>;
    browserIsolationRestoreMotion(reducedMotion: "reduce" | "no-preference"): Promise<void>;
  }
}
