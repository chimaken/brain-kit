import { afterEach, expect, inject, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import type { Root } from "react-dom/client";
import type { BrainUiRoot } from "../../src/root.js";
import { verifyDesignFonts } from "../../../ui-kit/tests/visual/design-font-checks.js";
import { mountKeyboardHints, renderStandaloneHintRail } from "./keyboard-hints-scene.js";

let renderer: Root | undefined,
  ui: BrainUiRoot | undefined,
  host: HTMLDivElement | undefined,
  style: HTMLStyleElement | undefined;
let viewport: { width: number; height: number } | undefined,
  outer: { width: number; height: number } | undefined;
const themeBefore = document.documentElement.dataset.theme;
const urlBefore = location.href;
afterEach(async () => {
  if (live) return;
  await commands.rankTouch("touchCancel", []);
  if (renderer) flushSync(() => renderer!.unmount());
  ui?.dispose();
  host?.remove();
  style?.remove();
  renderer = undefined;
  ui = undefined;
  host = undefined;
  style = undefined;
  if (themeBefore === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeBefore;
  history.replaceState(null, "", urlBefore);
  if (viewport) {
    await page.viewport(viewport.width, viewport.height);
    viewport = undefined;
  }
  if (outer) {
    await commands.formViewport(outer.width - 100, outer.height - 120);
    outer = undefined;
  }
});
async function tap(el: HTMLElement) {
  if (inject("railPointer") === "fine") await userEvent.click(el);
  else {
    const rect = el.getBoundingClientRect();
    await commands.rankTap({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  }
}
declare module "vitest" {
  interface ProvidedContext {
    keyboardHintsLive: boolean;
  }
}
const live = inject("keyboardHintsLive") === true;
if (live) {
  test("1280: printed keys follow the real pointer while tap and keyboard actions work", async ({
    task,
  }) => {
    const deadline =
      Number.isFinite(task.timeout) && task.timeout > 0 ? Date.now() + task.timeout : null;
    const verifiedFonts = await verifyDesignFonts();
    await commands.keyboardHintsLive(Object.values(verifiedFonts).flat(), deadline);
  });
} else
  for (const width of [320, 600, 1280]) {
    test(`${width}: printed keys follow the real pointer while tap and keyboard actions work`, async () => {
      const fine = inject("railPointer") !== "coarse";
      expect(matchMedia("(any-pointer: fine)").matches, "actual pointer premise").toBe(fine);
      viewport = { width: innerWidth, height: innerHeight };
      outer = await commands.formViewport(width, 800);
      await page.viewport(width, 800);
      document.documentElement.dataset.theme = "light";
      style = document.createElement("style");
      style.textContent = await commands.formConsumerStyles();
      document.head.append(style);
      host = document.createElement("div");
      document.body.append(host);
      ({ renderer, ui } = mountKeyboardHints(host));
      const composerHint = host.querySelector<HTMLElement>("[data-composer-hint]")!;
      if (width >= 480) {
        const all = page.getByRole("button", { name: "All commands" });
        await tap(all.element() as HTMLElement);
        const dialog = page.getByRole("dialog", { name: "Command palette" });
        await expect.element(dialog).toBeVisible();
        const el = dialog.element() as HTMLElement;
        expect(el.innerText.includes("esc"), "palette Escape hint").toBe(fine);
        expect(el.innerText.includes("⏎"), "palette Enter fallback and footer").toBe(fine);
        expect(el.innerText.includes("⌘4"), "palette explicit destination hint").toBe(fine);
        await page.getByRole("combobox").fill("Graph");
        expect(
          (page.getByRole("option", { name: "Graph" }).element() as HTMLElement).innerText.includes(
            "⏎",
          ),
          "selected-row generated fallback",
        ).toBe(fine);
        await page.getByRole("combobox").fill("");
        expect(el.scrollWidth, "picker fits").toBeLessThanOrEqual(el.clientWidth + 1);
        await page.screenshot({
          path: `../../.vitest-attachments/keyboard-hints/${width}-${inject("railPointer")}-palette.png`,
        });
        if (!fine) {
          const close = page.getByRole("button", { name: "Close commands" });
          expect(
            close.element().getBoundingClientRect().height,
            "touch close target",
          ).toBeGreaterThanOrEqual(44);
          await tap(close.element() as HTMLElement);
          await expect.element(dialog).not.toBeInTheDocument();
          await tap(all.element() as HTMLElement);
        }
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).not.toBeInTheDocument();
        await tap(all.element() as HTMLElement);
        await page.getByRole("combobox").fill("Files");
        await userEvent.keyboard("{Enter}");
      } else {
        await tap(page.getByRole("tab", { name: "Files" }).element() as HTMLElement);
      }
      expect(
        composerHint.getBoundingClientRect().height > 0 && composerHint.innerText.includes("⏎"),
        "composer keys",
      ).toBe(fine);
      await expect.poll(() => ui!.stores.ui.getState().filePanelOpen).toBe(true);
      // The open panel has started the real lazy tree load (#3285). Awaiting it
      // states the dependency; the wait below does not need it, because
      // `expect.element` without a timeout gets the test's remaining time, not
      // `expect.poll`'s 1000 ms. A tree module held for 5 s still passed there.
      await import("../../src/components/files/file-tree.js");
      const tree = page.getByRole("treeitem", { name: /return.md/ });
      await expect.element(tree).toBeVisible();
      if (width >= 900) {
        const files = host.querySelector<HTMLElement>('section[aria-label="Files"]')!;
        expect(files.innerText.includes("← → fold"), "file instruction footer").toBe(fine);
        expect(files.innerText.includes("j / k move"), "single-key instruction footer").toBe(fine);
        (tree.element() as HTMLElement).focus();
        await userEvent.keyboard("j");
        expect(document.activeElement).toBe(
          page.getByRole("treeitem", { name: /circe.md/ }).element(),
        );
        await userEvent.keyboard("k");
        expect(document.activeElement).toBe(tree.element());
        flushSync(() => ui!.stores.ui.getState().setSingleKeyShortcuts(false));
        expect(files.innerText).not.toContain("j / k move");
        expect(files.innerText.includes("← → fold")).toBe(fine);
      }
      await page.screenshot({
        path: `../../.vitest-attachments/keyboard-hints/${width}-${inject("railPointer")}-files.png`,
      });
      // Enter operates the real tree row even when its legend is suppressed.
      (tree.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(() => ui!.stores.file.getState().currentPath).toBe("voyage/return.md");
      // Standalone embedders need the kit's own explicit-key gate too.
      renderStandaloneHintRail(renderer);
      expect(host.innerText).toContain("Ithaca");
      expect(host.innerText.includes("⌘9"), "standalone rail destination key").toBe(fine);
    });
  }
