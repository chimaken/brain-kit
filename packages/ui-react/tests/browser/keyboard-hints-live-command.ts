/// <reference types="@vitest/browser-playwright" />
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { BrowserCommand } from "vitest/node";
import {
  paintedDesignFonts,
  type PaintedFont,
} from "../../../ui-kit/tests/visual/design-font-browser.ts";
import {
  appendDesignFontProbes,
  previewFaces,
} from "../../../ui-kit/tests/visual/design-font-probes.ts";
import { formConsumerStyles } from "../../../ui-kit/tests/visual/form-browser.ts";
import { installWorkerBoundary } from "../../../../scripts/browser-worker-boundary.ts";
import { watchdogMs } from "../../../../scripts/test-deadlines.ts";

declare global {
  interface Window {
    mountKeyboardHintsFixture(): Promise<void>;
    keyboardHintsWorkerBoundary: ReturnType<typeof installWorkerBoundary>;
    keyboardHintsFixture: {
      setFilesOpen(open: boolean): void;
      currentPath(): string | null;
      renderStandalone(): void;
      dispose(): void;
    };
  }
}

function designFontInputs() {
  return {
    css: document.querySelector("style[data-design-fonts]")?.textContent,
    faces: Array.from(
      document.fonts,
      (face) => `${face.family}|${face.weight}|${face.style}`,
    ).sort(),
  };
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
export const keyboardHintsLive: BrowserCommand<[PaintedFont[][]], void> = async (
  ctx,
  expectedFonts,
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
    const { mountKeyboardHints, renderStandaloneHintRail } = await import(${JSON.stringify(`/@fs${scene}`)});
    const { ui, renderer } = mountKeyboardHints(document.querySelector("#scene"));
    window.keyboardHintsFixture = {
      setFilesOpen: open => ui.stores.ui.getState().setFilePanelOpen(open),
      currentPath: () => ui.stores.file.getState().currentPath,
      renderStandalone: () => renderStandaloneHintRail(renderer),
      dispose() {
        try { renderer.unmount(); }
        finally { ui.dispose(); }
      },
    };
  };
</script></body></html>`;
  const context = await ctx.context.browser()!.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  const timeout = watchdogMs(15_000);
  const pageErrors: Error[] = [];
  try {
    await context.addInitScript({
      content: `window.keyboardHintsWorkerBoundary = (${installWorkerBoundary.toString()})(window);`,
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error));
    page.setDefaultTimeout(timeout);
    await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(url, { timeout });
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
    const fontInputs = await page.evaluate(designFontInputs);
    assert.equal(fontInputs.css, fontCss, "locked design font stylesheet");
    const probes = await page.evaluateHandle(appendDesignFontProbes, previewFaces);
    try {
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
    } finally {
      await probes.evaluate((element) => element.remove());
    }

    try {
      await page.evaluate(() => window.mountKeyboardHintsFixture());
      assert.equal(
        await page.evaluate(() => matchMedia("(any-pointer: fine)").matches),
        true,
        "actual fine pointer premise",
      );

      const commands = page.getByRole("button", { name: "All commands" });
      const palette = page.getByRole("dialog", { name: "Command palette" });
      const composerHint = page.locator("[data-composer-hint]");
      await commands.click();
      await palette.waitFor();
      assert.match(await palette.innerText(), /esc/);
      await page.screenshot({
        path: "../../.vitest-attachments/keyboard-hints/1280-live-fine-palette.png",
      });
      const picker = page.getByRole("combobox");
      await picker.fill("Files");
      await picker.press("Enter");
      const tree = page.getByRole("treeitem", { name: /return.md/ });
      await tree.waitFor();
      const files = page.getByRole("region", { name: "Files" });
      assert.match(await files.innerText(), /← → fold/);
      assert.match(await composerHint.innerText(), /⏎/);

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
      await palette.waitFor({ state: "hidden" });
      await page.evaluate(() => window.keyboardHintsFixture.setFilesOpen(true));
      await tree.waitFor();
      await page.screenshot({
        path: "../../.vitest-attachments/keyboard-hints/1280-live-coarse-files.png",
      });
      await tree.press("Enter");
      await page.waitForFunction(
        () => window.keyboardHintsFixture.currentPath() === "voyage/return.md",
      );
      await page.evaluate(() => window.keyboardHintsFixture.renderStandalone());
      const standalone = await page.locator("#scene").innerText();
      assert.match(standalone, /Ithaca/);
      assert.doesNotMatch(standalone, /⌘9/);
    } finally {
      await page.evaluate(() => {
        const boundary = window.keyboardHintsWorkerBoundary;
        try {
          boundary.assert("after keyboard hints case");
        } finally {
          try {
            window.keyboardHintsFixture?.dispose();
          } finally {
            try {
              boundary.assert("after keyboard hints fixture cleanup");
            } finally {
              boundary.restore();
            }
          }
        }
      });
      assert.deepEqual(
        await page.evaluate(designFontInputs),
        fontInputs,
        "design font inputs remain stable through fixture cleanup",
      );
    }
  } finally {
    // The test owns this context. Closing it destroys the emulated page.
    await context.close();
  }
  assert.deepEqual(
    pageErrors.map((error) => error.message),
    [],
    "uncaught errors in the live page",
  );
};

declare module "vitest/browser" {
  interface BrowserCommands {
    keyboardHintsLive(expectedFonts: PaintedFont[][]): Promise<void>;
  }
}
