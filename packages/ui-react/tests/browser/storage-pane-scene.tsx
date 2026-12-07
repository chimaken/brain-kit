/**
 * The storage pane scene the storage-pane*.layout.tsx specs share (#4549,
 * split by #5266): a StorageTab over a storage fixture at a width, theme and
 * zoom, with the date pinned, and the pane's locators and proof helpers. The
 * viewport, theme, root and host come from the shared browser harness and
 * return to their earlier state when each test finishes; a spec calls
 * `installConsumerStyles()` at its top level.
 */
import { expect, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import type { BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { StorageTab } from "../../src/components/settings/storage-tab.js";
import { storageViewFixture, type StorageScene } from "../fixtures/storage-view.js";
import {
  createTestRoot,
  expectNoAxeViolations,
  mount,
  setDocumentTheme,
  sizeViewport,
  type Mounted,
} from "./harness.js";

export let ui: BrainUiRoot, host: HTMLDivElement;
let mounted: Mounted;
export type Fixture = ReturnType<typeof storageViewFixture>;
export async function scene(
  kind: StorageScene = "dense",
  width = 320,
  theme = "dark",
  zoom = 1,
  options: { request?: Fixture["request"]; now?: number } = {},
) {
  // The runner's outer frame grows with the viewport, so a wide layout is
  // drawn at its own size rather than scaled down to fit the runner.
  await sizeViewport(width * zoom, 800 * zoom);
  const zoomBefore = document.documentElement.style.zoom;
  onTestFinished(() => {
    document.documentElement.style.zoom = zoomBefore;
  });
  document.documentElement.style.zoom = String(zoom);
  setDocumentTheme(theme);
  onTestFinished(() => {
    delete document.body.dataset.buttonGallery;
  });
  document.body.dataset.buttonGallery = "";
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(options.now ?? Date.UTC(2026, 6, 12, 9, 41));
  const fixture = storageViewFixture(kind);
  ui = createTestRoot({ request: options.request ?? fixture.request });
  mounted = mount({
    style: `display:flex;width:${width}px;height:800px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`,
  });
  host = mounted.host;
  mounted.render(
    <BrainUiProvider root={ui}>
      <StorageTab active />
    </BrainUiProvider>,
  );
  if (!options.request)
    await expect
      .poll(() => fixture.requests.some((row) => row.path === "/api/storage/removals"))
      .toBe(true);
  if (kind !== "never")
    await expect
      .poll(() => page.getByRole("table", { name: /^Contents of / }).elements().length)
      .toBe(1);
  return fixture;
}
/** Renders the pane over a fresh root on `request`, then disposes the old root: a root replacement. */
export function replaceRoot(request: Fixture["request"]) {
  const old = ui;
  ui = createTestRoot({ request });
  mounted.render(
    <BrainUiProvider root={ui}>
      <StorageTab active />
    </BrainUiProvider>,
  );
  old.dispose();
}
export const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const button = (name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
/** A breakdown row: the whole row is one button named after its entry. */
export const row = (name: string) =>
  page
    .getByRole("table", { name: /^Contents of / })
    .getByRole("button", { name: new RegExp(`^${escape(name)}, `) });
/** A Find large files row's content half, which inspects its file. */
export const inspect = (name: string) => button(new RegExp(`^${escape(name)}, .*inspect$`));
export const matches = () => page.getByRole("table", { name: /^Matching PDFs/ });
export const accessible = (element: HTMLElement) =>
  expectNoAxeViolations(
    element,
    { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } },
    "STORAGE_ACCESSIBLE",
  );
/** Every control names itself: the accessible-name review, mechanised. */
export function named(element: Element) {
  for (const control of element.querySelectorAll<HTMLElement>(
    '[role="button"],button,select,input,[role="radio"],[role="switch"]',
  )) {
    const labelledBy = control.getAttribute("aria-labelledby");
    const label =
      control.getAttribute("aria-label") ??
      (labelledBy
        ? labelledBy
            .split(" ")
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ")
        : null) ??
      (control.id ? document.querySelector(`label[for="${control.id}"]`)?.textContent : null) ??
      control.closest("label")?.textContent ??
      control.textContent;
    expect(label?.trim(), `STORAGE_CONTROL_NAMED ${control.outerHTML.slice(0, 120)}`).toBeTruthy();
  }
}
export function targets(element: Element, zoom = 1) {
  for (const control of element.querySelectorAll<HTMLElement>(
    '[role="button"],button,select,input',
  )) {
    const target = control.matches('input[type="checkbox"],input[type="radio"]')
      ? (control.closest("label") ?? control)
      : control;
    const box = target.getBoundingClientRect();
    // An inline text action paints at text size and reaches 44px through an
    // absolutely positioned ::before; measure that reach, not the paint.
    const before = getComputedStyle(target, "::before");
    const reach = (side: string) =>
      before.position === "absolute"
        ? Math.max(0, -parseFloat(before.getPropertyValue(side)) || 0)
        : 0;
    const r = {
      height: box.height + (reach("top") + reach("bottom")) * zoom,
      width: box.width + (reach("left") + reach("right")) * zoom,
    };
    // A reaching control (#3252) keeps its paint; its 44px coarse-pointer
    // target is probed edge by edge in hit-reach.settings.pointer.tsx. This
    // project runs under a fine pointer, which has no 44px floor.
    if (target.classList.contains("bk-hit")) {
      expect(target.style.minHeight, "STORAGE_ACTION_NOT_INFLATED").not.toBe("44px");
      continue;
    }
    const what = `${target.tagName} ${target.className} ${(target.getAttribute("aria-label") ?? target.textContent ?? "").slice(0, 40)}`;
    expect(r.height / zoom, `STORAGE_ACTION_TARGET_HEIGHT ${what}`).toBeGreaterThanOrEqual(44);
    expect(r.width / zoom, `STORAGE_ACTION_TARGET_WIDTH ${what}`).toBeGreaterThanOrEqual(44);
  }
}
/** Primary-tone buttons on screen: the kit paints primary with its own border token. */
export const primaries = () =>
  Array.from(host.querySelectorAll<HTMLElement>("[data-bk-button]")).filter((el) =>
    (el.getAttribute("style") ?? "").includes("button-border-primary"),
  );
export const disabled = (element: Element) =>
  element.getAttribute("aria-disabled") === "true" ||
  (element as HTMLButtonElement).disabled === true;
export const live = () => host.querySelector('[aria-live="polite"]')!.textContent;
export async function files() {
  await button("Find large files").click();
  await expect
    .poll(() => matches().elements()[0]?.textContent ?? "")
    .toContain("Ithaca-harbor.pdf");
}
export async function select(name: string) {
  await inspect(name).click();
  await expect.poll(() => disabled(button("Select file").element())).toBe(false);
  await button("Select file").click();
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
}
export async function about() {
  if (button("About these numbers").elements().length) await button("About these numbers").click();
  else await page.getByRole("button", { name: /About these numbers/ }).click();
}
