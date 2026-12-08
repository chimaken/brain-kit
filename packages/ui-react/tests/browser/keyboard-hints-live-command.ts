/// <reference types="@vitest/browser-playwright" />
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import {
  paintedDesignFonts,
  type PaintedFont,
} from "../../../ui-kit/tests/visual/design-font-browser.ts";
import {
  appendDesignFontProbes,
  previewFaces,
} from "../../../ui-kit/tests/visual/design-font-probes.ts";
import {
  diffAndRestoreStorage,
  snapshotStorage,
} from "../../../ui-kit/tests/visual/browser-isolation-helpers.ts";
import { formConsumerStyles } from "../../../ui-kit/tests/visual/form-browser.ts";
import { installWorkerBoundary } from "../../../../scripts/browser-worker-boundary.ts";
import { watchdogMs } from "../../../../scripts/test-deadlines.ts";

declare global {
  interface Window {
    mountKeyboardHintsFixture(): Promise<void>;
    keyboardHintsWorkerBoundary: ReturnType<typeof installWorkerBoundary>;
    keyboardHintsFixture: {
      filesOpen(): boolean;
      setFilesOpen(open: boolean): void;
      setSingleKeyShortcuts(enabled: boolean): void;
      currentPath(): string | null;
      renderStandalone(): void;
      dispose(): void;
      checkIsolation: ReturnType<typeof captureKeyboardHintsIsolation>;
    };
  }
}

function designFontInputs(style: Element) {
  if (
    !(style instanceof HTMLStyleElement) ||
    !style.isConnected ||
    style !== document.querySelector("style[data-design-fonts]") ||
    !style.sheet
  )
    throw new Error("Locked design font stylesheet must stay installed");
  return {
    css: style.textContent,
    rules: Array.from(style.sheet.cssRules, (rule) => rule.cssText),
    faces: Array.from(
      document.fonts,
      (face) => `${face.family}|${face.weight}|${face.style}`,
    ).sort(),
  };
}

function captureKeyboardHintsIsolation(
  snapshot: typeof snapshotStorage,
  restore: typeof diffAndRestoreStorage,
) {
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reducedMotion()) throw new Error("Keyboard hints live context requires reduced motion");
  // The shared runner takes its baseline with the ambient root's tab ID present.
  sessionStorage.setItem("brain-ui:work-tab:root:", crypto.randomUUID());
  const local = snapshot(localStorage);
  const session = snapshot(sessionStorage);
  return () => ({
    localStorage: restore(localStorage, local),
    sessionStorage: restore(sessionStorage, session),
    reducedMotion: reducedMotion(),
    viewport: { width: innerWidth, height: innerHeight },
  });
}

function paintedFontIdentities(targets: PaintedFont[][]): string[][] {
  return targets.map((fonts) =>
    fonts
      .filter((font) => font.glyphCount > 0)
      .map((font) => `${font.familyName}|${font.postScriptName}|${font.isCustomFont}`)
      .sort(),
  );
}

/** Own the page whose native pointer gets changed so repetition starts with a fine pointer. */
export const keyboardHintsLive: BrowserCommand<[PaintedFont[][], number | null], void> = async (
  ctx,
  expectedFonts,
  deadline,
) => {
  const origin = new URL(ctx.page.url()).origin;
  const url = `${origin}/keyboard-hints-live`;
  const scene = resolve("../ui-react/tests/browser/keyboard-hints-scene.tsx");
  const styles = await formConsumerStyles(ctx);
  const fontCss = await ctx.triggerCommand("designFonts");
  const html = `<!doctype html><html data-theme="light"><head><style data-design-fonts>${fontCss}</style></head>
<body style="margin:0"><div id="scene"></div>
<script>window.__vitest_browser_runner__ = { wrapDynamicImport: load => load() };</script>
<script type="module">
  window.mountKeyboardHintsFixture = async () => {
    const boundary = window.keyboardHintsWorkerBoundary;
    if (!boundary || typeof window.recordKeyboardHintsWorkerAttempt !== "function")
      throw new Error("Keyboard hints live Worker boundary was not installed");
    boundary.assert("before keyboard hints product imports");
    const checkIsolation = (${captureKeyboardHintsIsolation.toString()})(
      ${snapshotStorage.toString()}, ${diffAndRestoreStorage.toString()}
    );
    const { mountKeyboardHints, renderStandaloneHintRail } = await import(${JSON.stringify(`/@fs${scene}`)});
    const { ui, renderer } = mountKeyboardHints(document.querySelector("#scene"));
    window.keyboardHintsFixture = {
      filesOpen: () => ui.stores.ui.getState().filePanelOpen,
      setFilesOpen: open => ui.stores.ui.getState().setFilePanelOpen(open),
      setSingleKeyShortcuts: enabled => ui.stores.ui.getState().setSingleKeyShortcuts(enabled),
      currentPath: () => ui.stores.file.getState().currentPath,
      renderStandalone: () => renderStandaloneHintRail(renderer),
      checkIsolation,
      dispose() {
        try { renderer.unmount(); }
        finally { ui.dispose(); }
      },
    };
  };
</script></body></html>`;
  const viewport = { width: 1280, height: 800 };
  const context = await ctx.context.browser()!.newContext({
    viewport,
    reducedMotion: "reduce",
  });
  const remaining = deadline === null ? Number.POSITIVE_INFINITY : deadline - Date.now();
  // Keep most of a short deadline for the case while leaving time for a capture and close.
  const captureTimeout = Math.min(
    watchdogMs(1_000, ctx.project.config.env),
    Math.max(1, Math.floor(remaining / 10)),
  );
  const closeAllowance = Math.min(
    watchdogMs(500, ctx.project.config.env),
    Math.max(1, Math.floor(remaining / 20)),
  );
  const timeout = deadline === null ? 0 : Math.max(1, remaining - captureTimeout - closeAllowance);
  const timeoutReason = "Keyboard hints live fixture timed out";
  let page: Page | undefined;
  let timedClose: Promise<void> | undefined;
  const pageErrors: Error[] = [];
  const workerAttempts: string[] = [];
  const assertNoPageErrors = () =>
    assert.deepEqual(
      pageErrors.map((error) => error.message),
      [],
      "uncaught errors in the live page",
    );
  let failureCapture: Promise<void> | undefined;
  const attachments = "../../.vitest-attachments/keyboard-hints";
  let lastLiveCapture: Buffer | undefined;
  const captureFailure = () => {
    failureCapture ??= (async () => {
      let liveCapture: Buffer | undefined;
      if (page && !page.isClosed()) {
        let captureTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Read the compositor frame even when the page is waiting for fonts.
          const frame = context
            .newCDPSession(page)
            .then((session) => session.send("Page.captureScreenshot", { format: "png" }));
          const limit = new Promise<never>((_, reject) => {
            captureTimer = setTimeout(
              () => reject(new Error("Keyboard hints live failure capture timed out")),
              captureTimeout,
            ).unref();
          });
          const { data } = await Promise.race([frame, limit]);
          liveCapture = Buffer.from(data, "base64");
        } catch (error) {
          console.error("Could not capture the live keyboard hints failure", error);
        } finally {
          clearTimeout(captureTimer);
        }
      }
      // An error reported during close can still use the last visible frame.
      const capture = liveCapture ?? lastLiveCapture;
      if (!capture) return;
      try {
        await mkdir(attachments, { recursive: true });
        await writeFile(`${attachments}/1280-live-failure.png`, capture);
      } catch (error) {
        console.error("Could not save the live keyboard hints failure capture", error);
      }
    })();
    return failureCapture;
  };
  // Playwright's locator deadline does not cover evaluate, including the scene
  // import. Make a bounded capture before closing the context to interrupt it.
  const watchdog = timeout
    ? setTimeout(() => {
        timedClose = captureFailure().then(() => context.close({ reason: timeoutReason }));
        void timedClose.catch(() => {});
      }, timeout).unref()
    : undefined;
  let failure: { error: unknown } | undefined;
  const recordFailure = (error: unknown, stage: string) => {
    if (failure) console.error(stage, error);
    else failure = { error };
    return captureFailure();
  };
  try {
    await context.exposeFunction("recordKeyboardHintsWorkerAttempt", (resource: string) => {
      workerAttempts.push(resource);
    });
    await context.addInitScript({
      content: `window.keyboardHintsWorkerBoundary = (${installWorkerBoundary.toString()})(
        window, resource => window.recordKeyboardHintsWorkerAttempt(resource)
      );`,
    });
    page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error));
    page.setDefaultTimeout(timeout);
    await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(url, { timeout });
    const fontStyle = await page.locator("style[data-design-fonts]").elementHandle();
    await page.addStyleTag({ content: styles });
    await page.evaluate(async (faces) => {
      for (const { family, weight, style } of faces) {
        const loaded = await document.fonts.load(
          `${style} ${weight} 16px '${family}'`,
          "Odysseus 09:12 accepted",
        );
        if (!loaded.length || !loaded.every((face) => face.status === "loaded"))
          throw new Error(`Required design font did not load: ${family} ${style} ${weight}`);
      }
      await document.fonts.ready;
    }, previewFaces);
    const fontInputs = await fontStyle.evaluate(designFontInputs);
    assert.equal(fontInputs.css, fontCss, "locked design font stylesheet");
    const probes = await page.evaluateHandle(appendDesignFontProbes, previewFaces);
    const actualFonts = await paintedDesignFonts(
      page,
      page.mainFrame(),
      "[data-design-font-checks] span",
    );
    assert.deepEqual(
      paintedFontIdentities(actualFonts),
      paintedFontIdentities(expectedFonts),
      "painted design fonts match the verified runner faces",
    );
    // A failed font check leaves its probes visible until the context closes.
    await probes.evaluate((element) => element.remove());

    assertNoPageErrors();
    await page.evaluate(() => window.mountKeyboardHintsFixture());
    try {
      assert.equal(
        await page.evaluate(() => matchMedia("(any-pointer: fine)").matches),
        true,
        "actual fine pointer premise",
      );

      const commands = page.getByRole("button", { name: "All commands" });
      const palette = page.getByRole("dialog", { name: "Command palette" });
      const composerHint = page.locator("[data-composer-hint]");
      const picker = page.getByRole("combobox");
      await commands.click();
      await palette.waitFor();
      const paletteText = await palette.innerText();
      assert.match(paletteText, /esc/, "palette Escape hint");
      assert.match(paletteText, /⏎/, "palette Enter fallback and footer");
      assert.match(paletteText, /⌘4/, "palette explicit destination hint");
      await picker.fill("Graph");
      assert.match(
        await page.getByRole("option", { name: "Graph" }).innerText(),
        /⏎/,
        "selected-row generated fallback",
      );
      await picker.fill("");
      assert.ok(
        await palette.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        "picker fits",
      );
      lastLiveCapture = await page.screenshot({
        path: `${attachments}/1280-live-fine-palette.png`,
      });
      await page.keyboard.press("Escape");
      await palette.waitFor({ state: "detached" });
      await commands.click();
      await picker.fill("Files");
      await picker.press("Enter");
      assert.ok(
        await composerHint.evaluate(
          (element) =>
            element.getBoundingClientRect().height > 0 &&
            (element as HTMLElement).innerText.includes("⏎"),
        ),
        "visible composer keys before touch emulation",
      );
      await page.waitForFunction(() => window.keyboardHintsFixture.filesOpen());
      const tree = page.getByRole("treeitem", { name: /return.md/ });
      await tree.waitFor();
      const files = page.getByRole("region", { name: "Files" });
      const instructions = await files.innerText();
      assert.match(instructions, /← → fold/, "file instruction footer");
      assert.match(instructions, /j \/ k move/, "single-key instruction footer");
      await tree.focus();
      await page.keyboard.press("j");
      assert.ok(
        await page
          .getByRole("treeitem", { name: /circe.md/ })
          .evaluate((row) => row === document.activeElement),
        "j focuses the next file",
      );
      await page.keyboard.press("k");
      assert.ok(
        await tree.evaluate((row) => row === document.activeElement),
        "k focuses the previous file",
      );
      await page.evaluate(() => window.keyboardHintsFixture.setSingleKeyShortcuts(false));
      await files.getByText("j / k move", { exact: false }).waitFor({ state: "hidden" });
      assert.match(await files.innerText(), /← → fold/, "arrow-key instructions remain");

      const session = await context.newCDPSession(page);
      await session.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
      await page.waitForFunction(
        () =>
          matchMedia("(any-pointer: coarse)").matches && !matchMedia("(any-pointer: fine)").matches,
      );
      await page.waitForFunction(() => {
        const panel = document.querySelector<HTMLElement>('section[aria-label="Files"]');
        return panel !== null && !panel.innerText.includes("← → fold");
      });
      assert.equal(
        await composerHint.evaluate((element) => element.getBoundingClientRect().height),
        0,
      );
      await page.evaluate(() => window.keyboardHintsFixture.setFilesOpen(false));
      await commands.click();
      await palette.waitFor();
      assert.doesNotMatch(await palette.innerText(), /esc|⏎|⌘/);
      await page.keyboard.press("Escape");
      await palette.waitFor({ state: "detached" });
      await page.evaluate(() => window.keyboardHintsFixture.setFilesOpen(true));
      await tree.waitFor();
      lastLiveCapture = await page.screenshot({
        path: `${attachments}/1280-live-coarse-files.png`,
      });
      await tree.press("Enter");
      await page.waitForFunction(
        () => window.keyboardHintsFixture.currentPath() === "voyage/return.md",
      );
      await page.evaluate(() => window.keyboardHintsFixture.renderStandalone());
      const standalone = await page.locator("#scene").innerText();
      assert.match(standalone, /Ithaca/);
      assert.doesNotMatch(standalone, /⌘9/);
      await page.evaluate(() =>
        window.keyboardHintsWorkerBoundary.assert("after keyboard hints case"),
      );
      assertNoPageErrors();
    } catch (error) {
      await recordFailure(error, "The live keyboard hints case failed");
    }
    if (!timedClose) {
      try {
        await page.evaluate(() => {
          const fixture = window.keyboardHintsFixture;
          if (!fixture) throw new Error("Keyboard hints live fixture is missing during cleanup");
          fixture.dispose();
        });
        assert.deepEqual(
          await fontStyle.evaluate(designFontInputs),
          fontInputs,
          "design font inputs remain stable through fixture cleanup",
        );
        const isolation = await page.evaluate(() => window.keyboardHintsFixture.checkIsolation());
        assert.deepEqual(
          isolation,
          { localStorage: [], sessionStorage: [], reducedMotion: true, viewport },
          "browser isolation remains stable through keyboard hints fixture cleanup",
        );
      } catch (error) {
        await recordFailure(error, "Could not clean up the live keyboard hints fixture");
      }
      // Check deferred teardown work and keep the boundary installed until the page closes.
      await page.evaluate(() =>
        window.keyboardHintsWorkerBoundary.assert("after keyboard hints fixture cleanup"),
      );
    }
    assertNoPageErrors();
  } catch (error) {
    await recordFailure(error, "The live keyboard hints page failed");
  } finally {
    clearTimeout(watchdog);
    await (timedClose ?? context.close()).catch((error: unknown) =>
      recordFailure(error, "Could not close the live keyboard hints context"),
    );
  }
  if (failure) throw failure.error;
  if (timedClose || workerAttempts.length || pageErrors.length) await captureFailure();
  assert.ok(!timedClose, timeoutReason);
  assert.deepEqual(workerAttempts, [], "Worker attempts in the live keyboard hints context");
  assertNoPageErrors();
};

declare module "vitest/browser" {
  interface BrowserCommands {
    keyboardHintsLive(expectedFonts: PaintedFont[][], deadline: number | null): Promise<void>;
  }
}
