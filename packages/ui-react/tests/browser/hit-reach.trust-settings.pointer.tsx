import { expect, inject, test } from "vitest";
import { commands, page } from "vitest/browser";
import { reach } from "./hit-reach-scene.js";
import { button, trustScene } from "./trust-settings-fixture.js";

// #5188: pointer-reach (`reach()` + native `rankTap`) proof for TrustSettings
// T01–T03 (`rail-fine` + `rail-coarse`). The full T04–T23 state-machine, auth,
// remount, and Security pane tests live 1x in `trust-settings.layout.tsx`.
for (const width of [320, 1280])
  for (const theme of ["dark", "light"]) {
    test(`T01 T02 T03 trust canonical CRUD, exact review and independent permission at ${width} ${theme}`, async (ctx) => {
      const s = await trustScene(ctx, width, theme);
      if (inject("railPointer") === "fine") await button("Add origin").click();
      else {
        const node = button("Add origin").element();
        node.scrollIntoView({ block: "center" });
        const r = node.getBoundingClientRect();
        await commands.rankTap({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      }
      await expect
        .element(page.getByRole("checkbox", { name: /Allow sending data while restricted/ }))
        .not.toBeChecked();
      await page.getByLabelText("Origin", { exact: true }).fill("https://example.org/path");
      await button("Review change").click();
      await expect.element(page.getByRole("alert")).toHaveTextContent("bare HTTP(S) origin");
      await expect
        .element(page.getByLabelText("Origin", { exact: true }))
        .toHaveValue("https://example.org/path");
      await page.getByLabelText("Origin", { exact: true }).fill("https://EXAMPLE.org/");
      await page.getByLabelText("Label", { exact: true }).fill("Ithaca");
      await button("Review change").click();
      await expect.element(button("Save rule")).toBeVisible();
      expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(0);
      expect(s.host.textContent).toContain('"recipientWhileRestricted":false');
      await expect
        .poll(() => document.activeElement?.textContent)
        .toBe("Review exact policy change");
      reach(s.host, "trust review");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      await button("Save rule").click();
      await expect.element(button("Edit https://example.org:443")).toBeVisible();
      expect(s.host.scrollWidth).toBeLessThanOrEqual(width);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      await button("Edit https://example.org:443").click();
      await page.getByLabelText("Label", { exact: true }).fill("Home harbor");
      await page.getByRole("checkbox", { name: /Allow sending data while restricted/ }).click();
      await button("Review change").click();
      await button("Save rule").click();
      await expect.poll(() => s.host.textContent).toContain("Home harbor");
      await button("Remove https://example.org:443").click();
      expect(s.host.textContent).toContain("Historical events remain unchanged");
      await button("Review change").click();
      await button("Remove rule").click();
      await expect.element(button("Add origin")).toBeEnabled();
      expect(s.calls.filter((c) => c.path.includes("safety"))).toHaveLength(0);
      expect(s.host.textContent).toContain("Current rule: removed");
    });
  }
