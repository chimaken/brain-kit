import { expect, test } from "vitest";
import { OWNED, describeHit, edgeOwners } from "./hit-reach.js";
import {
  BUTTON_ROWS,
  button,
  card,
  click,
  coarse,
  migrationScene,
  pillsReach,
  registerDurableActionsHooks,
  stolen,
} from "./durable-actions-fixture.js";

// #5187: native pointer target (#1379) and pill/reason reach (#4086) assertions
// for durable Actions run in `rail-fine` + `rail-coarse`; functional, name,
// focus, pricing, and raw-trace tests stay 1x in `durable-actions.layout.tsx`.
registerDurableActionsHooks();

for (const theme of ["dark", "light"] as const) {
  for (const row of BUTTON_ROWS) {
    test(`activity button row ${row} ${theme}: pointer target`, async () => {
      const { locator } = await migrationScene(row, theme);
      const el = locator.element() as HTMLElement;
      const box = el.getBoundingClientRect();
      const isCoarse = coarse();
      if (el.classList.contains("bk-hit")) {
        // #3252: a reaching Button keeps its kit paint; under a coarse pointer
        // its 44px target, probed 1px inside each edge, is its own.
        expect(el.style.minHeight, `row ${row} does not draw a 44px box`).not.toBe("44px");
        el.scrollIntoView({ block: "center" });
        expect(
          edgeOwners(el, isCoarse ? 44 : 0),
          `row ${row} owns each edge of its target`,
        ).toEqual(OWNED);
        return;
      }
      const small = [3, 8].includes(row) && !isCoarse;
      const floor = small ? 28 : 44;
      expect(
        { width: box.width >= floor, height: box.height >= floor },
        `row ${row} target at least ${floor}px`,
      ).toEqual({
        width: true,
        height: true,
      });
    });
  }
}

for (const width of [320, 1280]) {
  test(`dismissal reasons reach 44px past the kit pill at ${width}px`, async () => {
    const { d } = await migrationScene(14, "dark", width);
    const group = d.host.querySelector<HTMLElement>(
      '[role="group"][aria-label^="Dismissal reason"]',
    );
    expect(group, "the dismiss confirm is open").not.toBeNull();
    const chips = pillsReach(group!, "button[aria-pressed]", "dismissal reasons", 29.5);
    // At 320px the four reasons wrap, so the coarse row gap is exercised.
    const rows = new Set(chips.map((chip) => Math.round(chip.getBoundingClientRect().top))).size;
    if (width === 320) expect(rows, "the reasons wrap at 320px").toBeGreaterThan(1);
    expect(
      stolen(group!.closest<HTMLElement>("[data-dismiss-confirm]")!),
      "every control in the confirm owns its edges",
    ).toEqual([]);
    // Pressed state and names are unchanged.
    const chip = button(group!, "Don't ask again");
    await click(chip);
    expect(chip.getAttribute("aria-pressed"), "a reason presses").toBe("true");
    expect(
      button(card(d, "a-one"), "Dismiss with reason: Don't ask again"),
      "the commit names the reason",
    ).toBeTruthy();
  });

  test(`activity lens pills reach 44px past their paint at ${width}px`, async () => {
    const { d } = await migrationScene(3, "dark", width);
    const lens = [...d.host.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
      (tab.textContent ?? "").startsWith("needs you "),
    );
    expect(lens, "the lens row renders").toBeDefined();
    const list = lens!.closest<HTMLElement>('[role="tablist"]')!;
    pillsReach(list, '[role="tab"]', "lens", 20.5);
    expect(stolen(list), "every lens pill owns its edges").toEqual([]);
    // Its neighbours: every control within one 44px target of the row keeps
    // its own edges. (Controls further down can sit under the phone's fixed
    // tab bar, which is not this row's reach.)
    const band = list.getBoundingClientRect();
    const near = [
      ...list.parentElement!.querySelectorAll<HTMLElement>('button, a[href], [role="button"]'),
    ].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.bottom > band.top - 44 && r.top < band.bottom + 44;
    });
    for (const el of near) {
      expect(
        edgeOwners(el, coarse() && el.classList.contains("bk-hit") ? 44 : 0),
        `${describeHit(el)} beside the lens row`,
      ).toEqual(OWNED);
    }
  });
}
