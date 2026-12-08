/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, test } from "vitest";
import { commands, userEvent } from "vitest/browser";
import { batch3Controls, mountBatch3Control } from "./overlay-stacking-controls.js";
import { heldRootTabLocks } from "./root-tab-locks.js";

// #1379 batch 3 target & coarse-reveal proof (`rail-fine` + `rail-coarse`, #5189):
// `(any-pointer: coarse)` `.bk-icon-btn[data-size="sm"]` sizing and `(pointer: coarse)`
// CopyButton reveal opacity. All pointer-independent stacking, focus, swipe, motion,
// and paint assertions run 1x in `overlay-stacking.layout.tsx` (`ui-react-layout`).
let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());

// #5300: the controls load ui-react from source only. A second copy would add a
// second `defaultRoot`, whose tab-key rewrite races the isolation baseline.
test("one ui-react copy holds the root tab lock", async () => {
  expect(await heldRootTabLocks(), "root tab locks held by this document").toHaveLength(1);
});

for (const theme of ["dark", "light"] as const) {
  for (const control of batch3Controls) {
    if (control.row) continue;
    test(`batch 3 ${theme} ${control.site}: target`, async (ctx) => {
      const query = await mountBatch3Control(ctx, theme, control);
      await expect.element(query).toBeInTheDocument();
      const button = query.element() as HTMLButtonElement;
      const box = button.getBoundingClientRect();
      const expected = control.sm && !matchMedia("(any-pointer: coarse)").matches ? 28 : 44;
      expect(box.height, "consumer control target height").toBeGreaterThanOrEqual(expected);
      if (control.sm || control.site.startsWith("track")) {
        expect(box.width, "consumer icon target width").toBeGreaterThanOrEqual(expected);
      }
      if (control.reveal && matchMedia("(pointer: coarse)").matches) {
        await userEvent.hover(document.body, { position: { x: 1, y: 1 } });
        const wrapper = button.closest<HTMLElement>(".opacity-0")!;
        if (control.coarseReveal) {
          expect(getComputedStyle(wrapper).opacity, "coarse copy wrapper reveals control").toBe(
            "1",
          );
        } else {
          await expect
            .poll(() => getComputedStyle(wrapper).opacity, {
              message: "media toolbar stays concealed at rest",
            })
            .toBe("0");
          button.focus();
          await userEvent.keyboard("{ArrowRight}");
          await expect
            .poll(() => getComputedStyle(wrapper).opacity, {
              message: "coarse keyboard focus reveals media control",
            })
            .toBe("1");
        }
        const reach = button.getBoundingClientRect();
        expect(
          button.contains(
            document.elementFromPoint(reach.x + reach.width / 2, reach.y + reach.height / 2),
          ),
          "coarse target is reachable",
        ).toBe(true);
      }
    });
  }
}
