/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, test, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider, createBrainUiRoot } from "@schlessera/brain-ui-react";
import { DiagramContent } from "../../../module-diagrams/src/ui.js";
import { rendererSpec } from "../../../module-diagrams/tests/fixtures/renderer-fixture.js";
import { CONTROL_RING, ring } from "../../../ui-kit/stories/_stage.js";
import { heldRootTabLocks } from "./root-tab-locks.js";

// #3397: the framed diagram renderer's header actions as consumer controls
// (`rail-fine` + `rail-coarse`): accessible name, `(any-pointer: coarse)` target
// size and keyboard focus ring. `DiagramContent` reaches ui-react through the
// package (`@schlessera/brain-ui-react/content-figures`), so this spec takes
// ui-react only from the package and loads one copy. They moved here from the
// source-importing overlay-stacking controls, where they loaded a second (#5300).
let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());

function mountFramedDiagram(ctx: TestContext, theme: "dark" | "light", name: string) {
  const beforeTheme = document.documentElement.dataset.theme;
  const ui = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  const host = document.createElement("div");
  host.style.cssText =
    "position:relative;width:280px;margin:24px;padding:8px;background:var(--bk-color-surface);color:var(--bk-color-ink)";
  document.body.append(host);
  const renderer = createRoot(host);
  ctx.onTestFinished(() => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    document.documentElement.dataset.theme = beforeTheme;
  });
  document.documentElement.dataset.theme = theme;
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <DiagramContent source={JSON.stringify(rendererSpec)} theme="light" mode="chat" />
      </BrainUiProvider>,
    ),
  );
  return page.getByRole("button", { name, exact: true });
}

test("one ui-react copy, from the package, holds the root tab lock", async () => {
  expect(await heldRootTabLocks(), "root tab locks held by this document").toHaveLength(1);
});

for (const theme of ["dark", "light"] as const) {
  for (const name of ["Open diagram", "Share diagram"]) {
    test(`framed diagram ${theme} ${name}: name`, async (ctx) => {
      await expect.element(mountFramedDiagram(ctx, theme, name)).toBeInTheDocument();
    });

    test(`framed diagram ${theme} ${name}: target`, async (ctx) => {
      const query = mountFramedDiagram(ctx, theme, name);
      await expect.element(query).toBeInTheDocument();
      const box = query.element().getBoundingClientRect();
      const expected = matchMedia("(any-pointer: coarse)").matches ? 44 : 28;
      expect(box.height, "consumer control target height").toBeGreaterThanOrEqual(expected);
      expect(box.width, "consumer icon target width").toBeGreaterThanOrEqual(expected);
    });

    test(`framed diagram ${theme} ${name}: focus`, async (ctx) => {
      const query = mountFramedDiagram(ctx, theme, name);
      await expect.element(query).toBeInTheDocument();
      const button = query.element() as HTMLButtonElement;
      button.focus();
      await userEvent.keyboard("{ArrowRight}");
      expect(ring(button), "consumer keyboard focus ring").toEqual(CONTROL_RING);
    });
  }
}
