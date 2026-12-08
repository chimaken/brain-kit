import { expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { type StorageScene } from "../fixtures/storage-view.js";
import { paneTime, storagePaneFixture } from "../fixtures/storage-pane.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { installConsumerStyles } from "./harness.js";
import {
  type Fixture,
  scene,
  button,
  row,
  inspect,
  accessible,
  named,
  targets,
  primaries,
  disabled,
  files,
  select,
  about,
  host,
} from "./storage-pane-scene.js";

// The storage pane (#4549): the overview at every width, theme and zoom, each
// explicit state, and the proof matrix whose baselines live under
// __screenshots__/storage-pane.layout.tsx. Removal and focus are in
// storage-pane-removal and storage-pane-focus.layout.tsx.

installConsumerStyles();

for (const width of [320, 1280])
  for (const theme of ["dark", "light"])
    for (const zoom of [1, 2])
      test(`Storage overview ${width} ${theme} ${zoom * 100}%`, async () => {
        const fixture = await scene("dense", width, theme, zoom);
        await expect
          .poll(() => host.querySelectorAll("[data-storage-map-index]").length)
          .toBeGreaterThan(0);
        expect(host.scrollWidth, "STORAGE_NO_HORIZONTAL_OVERFLOW").toBeLessThanOrEqual(
          host.clientWidth + 1,
        );
        expect(
          (page.getByRole("combobox", { name: "Size basis" }).element() as HTMLSelectElement).value,
        ).toBe("allocated");
        // An unknown size is a mark, never 0 and never an empty bar.
        const unknown = row("Native retained store").element();
        expect(unknown.textContent, "STORAGE_UNKNOWN_IS_A_MARK").toContain("? not measured");
        expect(unknown.textContent).not.toMatch(/\b0 (bytes|B)\b/);
        expect(unknown.querySelector(".bk-storage-bar"), "STORAGE_UNKNOWN_HAS_NO_BAR").toBeNull();
        const map = page.getByRole("group", { name: /Storage map/ }).element();
        expect(map.textContent, "STORAGE_UNKNOWN_ALLOCATION_HAS_NO_TILE").not.toContain(
          "Native retained store",
        );
        const tiles = Array.from(map.querySelectorAll<HTMLButtonElement>("button")).sort(
          (a, b) => Number(a.dataset.storageMapIndex) - Number(b.dataset.storageMapIndex),
        );
        expect(tiles.filter((tile) => tile.tabIndex === 0)).toHaveLength(1);
        for (const tile of tiles) {
          const rect = tile.getBoundingClientRect();
          expect(rect.width / zoom).toBeGreaterThanOrEqual(44);
          expect(rect.height / zoom).toBeGreaterThanOrEqual(44);
        }
        if (width === 320) expect(map.querySelectorAll("button").length).toBeLessThanOrEqual(7);
        const first = tiles.find((tile) => tile.tabIndex === 0)!;
        first.focus();
        await userEvent.keyboard("{End}");
        expect(document.activeElement).toBe(tiles.at(-1));
        await userEvent.keyboard("{Home}");
        expect(document.activeElement).toBe(first);
        await accessible(host);
        named(host);
        targets(host, zoom);
        await commands.buttonCapture(`storage-${width}-${theme}-${zoom}-overview`);
        if (width === 1280 && zoom === 1) {
          host.style.filter = "grayscale(1)";
          await commands.buttonCapture(`storage-${theme}-greyscale`);
          host.style.filter = "";
        }
        expect(
          fixture.requests.filter((row) => row.method === "POST"),
          "STORAGE_OPEN_DOES_NOT_SCAN",
        ).toHaveLength(0);
      });
for (const kind of ["empty", "partial", "separate", "unsupported", "never"] as const)
  test(`Storage explicit ${kind} state`, async () => {
    const fixture = await scene(kind);
    if (kind === "never") {
      await expect.poll(() => host.textContent).toContain("Not measured yet");
      expect(
        primaries().map((el) => el.textContent),
        "STORAGE_ONE_PRIMARY",
      ).toEqual(["Measure"]);
      await button("Measure").click();
      await expect.poll(() => host.textContent).toContain("Measuring…");
      await button("Cancel measurement").click();
      await expect.poll(() => host.textContent).toContain("cancelled or revoked");
      expect(fixture.requests.filter((row) => row.method === "POST")).toHaveLength(1);
    }
    if (kind === "empty") {
      expect(host.textContent).toContain("Nothing measurable to draw");
      expect(host.textContent).not.toContain("NaN");
    }
    if (kind === "partial") {
      expect(host.querySelector("[data-storage-status]")?.textContent).toContain("partial");
      await about();
      expect(host.textContent).toContain("permission denied");
    }
    if (kind === "separate")
      expect(
        host.querySelectorAll("[data-volume-id]"),
        "STORAGE_CAPACITY_ID_COUNTED_ONCE",
      ).toHaveLength(2);
    if (kind === "unsupported") {
      await files();
      expect(host.textContent).toContain("Removal isn't available on this host");
      expect(
        host.querySelectorAll('[data-storage-large-files] input[type="checkbox"]'),
        "STORAGE_UNSUPPORTED_HIDES_CHECKBOXES",
      ).toHaveLength(0);
      await inspect("Ithaca-harbor.pdf").click();
      await expect.poll(() => button("Preview").elements().length).toBe(1);
      await expect
        .poll(() => page.getByRole("dialog").element().textContent)
        .toContain("Eligibility: Not verified");
      expect(
        disabled(button("Select file").element()),
        "STORAGE_INELIGIBLE_SELECTION_DISABLED",
      ).toBe(true);
      expect(fixture.requests.some((row) => row.path.endsWith("/reviews"))).toBe(false);
    }
    await commands.buttonCapture(`storage-${kind}`);
  });

type Cell = `${320 | 1280}-${"dark" | "light"}`;
interface MatrixScenario {
  name: string;
  cells: Cell[];
  kind: StorageScene;
  pane?: Parameters<typeof storagePaneFixture>[0] & { now?: number };
  act?: (fixture: Fixture) => Promise<void>;
  /** The element to capture; the pane by default, else the open dialog. */
  dialog?: boolean;
}
const ALL: Cell[] = ["320-dark", "320-light", "1280-dark", "1280-light"];
const MATRIX: MatrixScenario[] = [
  // The approved composition's states (#4549 brief): healthy with no banner,
  // Low with the banner, Very low with a refused tool; filter mode is pdf-filter.
  {
    name: "healthy",
    cells: ALL,
    kind: "dense",
    pane: { state: "healthy" },
    act: async () => {
      await expect.poll(() => host.querySelectorAll("[data-tool-row]").length).toBe(3);
      expect(
        host.querySelector("[data-storage-banner]"),
        "STORAGE_HEALTHY_HAS_NO_BANNER",
      ).toBeNull();
    },
  },
  { name: "dense-overview", cells: ALL, kind: "dense", pane: { state: "low" } },
  {
    name: "very-low-refused",
    cells: ALL,
    kind: "dense",
    pane: { state: "very-low" },
    act: async () => {
      await expect
        .poll(() =>
          host.querySelector("[data-storage-banner]")?.getAttribute("data-storage-banner"),
        )
        .toBe("critical");
      await expect
        .poll(() => host.querySelector("[data-storage-free-up]")?.textContent ?? "", {
          message: "STORAGE_VERY_LOW_SHOWS_REFUSED_TOOL",
        })
        .toContain("not enough free space to pack");
    },
  },
  { name: "separate-tmpfs", cells: ["320-dark", "1280-dark"], kind: "separate" },
  { name: "nearly-empty", cells: ["320-light", "1280-light"], kind: "empty" },
  {
    name: "drill-smaller",
    cells: ["320-dark", "1280-dark"],
    kind: "paged",
    act: async () => {
      for (const name of ["Brain files", "attachments", "papers"]) {
        await row(name).click();
        await expect.poll(() => document.activeElement?.textContent).toBe(name);
      }
    },
  },
  { name: "pdf-filter", cells: ALL, kind: "dense", act: files },
  { name: "partial-eacces", cells: ["320-dark", "1280-dark"], kind: "partial", act: about },
  {
    name: "file-sheet",
    cells: ["320-dark", "320-light", "1280-dark"],
    kind: "alias",
    dialog: true,
    act: async () => {
      await files();
      await inspect("Troy-charts.PDF").click();
      await expect
        .poll(() => page.getByRole("dialog").element().textContent)
        .toContain("Eligibility: shared object");
    },
  },
  {
    name: "review",
    cells: ["320-dark", "1280-dark", "1280-light"],
    kind: "dense",
    dialog: true,
    act: async () => {
      await files();
      await select("Ithaca-harbor.pdf");
      await select("Troy-charts.PDF");
      await button("Review removal").click();
      await expect.poll(() => button("Remove 2 files").elements().length).toBe(1);
    },
  },
  {
    name: "mixed-result",
    cells: ALL,
    kind: "dense",
    dialog: true,
    act: async () => {
      await files();
      await select("Ithaca-harbor.pdf");
      await select("Troy-charts.PDF");
      await button("Review removal").click();
      await expect.poll(() => button("Remove 2 files").elements().length).toBe(1);
      // The owner removes one file and finds the other changed since review.
      await button("Remove 2 files").click();
      // #4549 review F4: the matrix row is the mixed removal result itself.
      await expect
        .poll(() => page.getByRole("dialog").element().textContent, {
          message: "STORAGE_MIXED_RESULT_SHOWN",
        })
        .toContain("1 removed · 0 restored · 1 other outcomes");
      expect(page.getByRole("dialog").element().textContent).toContain("changed since review");
      expect(
        button("Undo removal of attachments/Ithaca-harbor.pdf").elements(),
        "STORAGE_MIXED_RESULT_OFFERS_UNDO",
      ).toHaveLength(1);
    },
  },
  { name: "unsupported", cells: ["320-dark", "1280-dark"], kind: "unsupported", act: files },
  {
    name: "stale-low",
    cells: ["320-dark", "320-light", "1280-dark"],
    kind: "dense",
    pane: { state: "very-low", now: paneTime + 2 * 3_600_000 },
  },
  {
    name: "measuring",
    cells: ["320-dark", "320-light", "1280-dark"],
    kind: "never",
    act: async () => {
      await button("Measure").click();
      await expect.poll(() => host.textContent).toContain("Measuring…");
    },
  },
];
async function matrixScene(s: MatrixScenario, width: number, theme: string, zoom = 1) {
  const pane = s.pane ? storagePaneFixture({ ...s.pane, scene: s.kind }) : null;
  const fixture = await scene(
    s.kind,
    width,
    theme,
    zoom,
    pane ? { request: pane.request, now: s.pane?.now ?? paneTime } : {},
  );
  if (pane)
    await expect
      .poll(() => host.querySelector("[data-storage-history-section] svg"))
      .not.toBeNull();
  await s.act?.(pane?.inventory ?? fixture);
  return fixture;
}
/** Grow the host, and the viewport, to the content so the baseline holds the whole pane. */
async function unroll(width: number) {
  host.style.height = "auto";
  const pane = host.querySelector<HTMLElement>("[data-storage-pane]");
  if (pane) pane.style.overflow = "visible";
  const tall = Math.ceil(host.getBoundingClientRect().height) + 16;
  await commands.formViewport(width, tall);
  await page.viewport(width, tall);
  await document.fonts.ready;
}
for (const s of MATRIX) {
  for (const cell of s.cells) {
    const [width, theme] = cell.split("-") as [string, "dark" | "light"];
    test(`Proof matrix ${s.name} ${cell}`, async () => {
      // The pointer starts outside the frame, not wherever an earlier test's
      // click left it: a control under it would paint its hover into the
      // baseline (#5266).
      await commands.parkPointer();
      await matrixScene(s, Number(width), theme);
      await accessible(host);
      named(host);
      if (!s.dialog) await unroll(Number(width));
      const subject = s.dialog ? page.getByRole("dialog") : page.elementLocator(host);
      await expect(subject).toMatchScreenshot(`storage-${s.name}-${cell}`);
    });
  }
  // The Tab walk presses one real Tab per stop, and each Tab repaints the
  // pane at 200% zoom: drill-smaller's 200-row page takes 11-15 s on an idle
  // runner and about 30 s with every CPU busy. Vitest's 15 s default cut it
  // off under load, and its still-running body then pressed Tab into the
  // next case (#4969). This timeout only catches a hang, so it is sized well
  // above the loaded walk.
  test(
    `Proof matrix ${s.name}: list-only keyboard, 200% zoom at 320, greyscale`,
    { timeout: watchdogMs(120_000) },
    async () => {
      await matrixScene(s, 320, "dark", 2);
      expect(host.scrollWidth, "STORAGE_NO_HORIZONTAL_OVERFLOW_200").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      const root = s.dialog ? (page.getByRole("dialog").element() as HTMLElement) : host;
      targets(root, 2);
      named(root);
      if (!s.dialog) {
        // Every list row is a Tab stop, reached without touching the map. The
        // table is drawn busy before its first page arrives, so wait for the
        // rows wherever there is a breakdown, or the walk checks nothing.
        if (s.kind !== "empty" && s.kind !== "never")
          await expect
            .poll(() => host.querySelectorAll(".bk-storage-row-main").length)
            .toBeGreaterThan(0);
        const rows = Array.from(host.querySelectorAll<HTMLElement>(".bk-storage-row-main"));
        const reached = new Set<Element>();
        (host.querySelector("h2") as HTMLElement).focus();
        for (let i = 0; i < 400 && reached.size < rows.length; i++) {
          await userEvent.keyboard("{Tab}");
          if (document.activeElement && rows.includes(document.activeElement as HTMLElement))
            reached.add(document.activeElement);
        }
        expect(reached.size, "STORAGE_LIST_ONLY_REACHES_EVERY_ROW").toBe(rows.length);
      }
      host.style.filter = "grayscale(1)";
      await commands.buttonCapture(`storage-${s.name}-greyscale`);
      host.style.filter = "";
    },
  );
}
