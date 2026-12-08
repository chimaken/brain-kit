import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { paneTime, storagePaneFixture } from "../fixtures/storage-pane.js";
import { installConsumerStyles } from "./harness.js";
import {
  scene,
  button,
  row,
  inspect,
  matches,
  accessible,
  named,
  targets,
  primaries,
  disabled,
  live,
  files,
  select,
  host,
} from "./storage-pane-scene.js";

// Find large files, focus handling and the list-only keyboard pass in the storage
// pane, split from storage-pane.layout.tsx (#5266).

installConsumerStyles();

for (const width of [320, 1280])
  test(`Find large files: entry focus, announcement and focus return at ${width}`, async () => {
    await scene("dense", width);
    // Drill first: Back restores the owner and the breadcrumb position.
    await page.getByRole("radio", { name: "Brain" }).click();
    await row("Brain files").click();
    await expect.poll(() => document.activeElement?.textContent).toBe("Brain files");
    await page.getByRole("textbox", { name: "Search this folder" }).fill("att");
    await button("Find large files").click();
    await expect
      .poll(() => document.activeElement, { message: "STORAGE_FIND_FOCUSES_HEADING" })
      .toBe(page.getByRole("heading", { name: "Find large files", exact: true }).element());
    await expect
      .poll(live, { message: "STORAGE_FIND_ANNOUNCED" })
      .toBe("Find large files. 3 matching PDFs.");
    // The mode replaces the owner switch, basis, legend, map and list.
    expect(page.getByRole("radiogroup", { name: "Ownership view" }).elements()).toHaveLength(0);
    expect(
      page.getByRole("combobox", { name: "Size basis" }).elements(),
      "STORAGE_FIND_HIDES_BASIS",
    ).toHaveLength(0);
    expect(page.getByRole("group", { name: /Storage map/ }).elements()).toHaveLength(0);
    expect(
      (
        page
          .getByRole("textbox", { name: "Search matching filenames" })
          .element() as HTMLInputElement
      ).value,
      "STORAGE_FIND_CLEARS_SEARCH",
    ).toBe("");
    // Changing a filter keeps focus on the control and announces the count.
    const larger = page.getByRole("combobox", { name: "Larger than", exact: true });
    (larger.element() as HTMLElement).focus();
    await larger.selectOptions("10");
    await expect.poll(live).toBe("2 matching PDFs");
    expect(document.activeElement).toBe(larger.element());
    expect(primaries(), "STORAGE_FIND_NO_PRIMARY_WITHOUT_SELECTION").toHaveLength(0);
    await accessible(host);
    named(host);
    targets(host);
    await button("Back to overview").click();
    await expect
      .poll(() => document.activeElement, { message: "STORAGE_BACK_FOCUSES_FIND" })
      .toBe(button("Find large files").element());
    await expect.poll(live).toMatch(/^Overview\./);
    expect(
      page.getByRole("radio", { name: "Brain" }).element().getAttribute("aria-checked"),
      "STORAGE_BACK_RESTORES_OWNER",
    ).toBe("true");
    await expect
      .poll(() => host.querySelector("[data-storage-crumb-current]")?.textContent, {
        message: "STORAGE_BACK_RESTORES_CRUMB",
      })
      .toBe("Brain files");
    expect(
      (page.getByRole("textbox", { name: "Search this folder" }).element() as HTMLInputElement)
        .value,
    ).toBe("");
  });
test("Back to overview with a selection asks before discarding it", async () => {
  await scene("dense", 1280);
  await files();
  await select("Ithaca-harbor.pdf");
  expect(
    primaries().map((el) => el.getAttribute("aria-label")),
    "STORAGE_SELECTION_ONE_PRIMARY",
  ).toEqual(["Review removal"]);
  await button("Back to overview").click();
  const group = page.getByRole("group", { name: "Discard selection" });
  await expect.poll(() => group.element().textContent).toContain("Discard 1 selected file?");
  expect(document.activeElement, "STORAGE_CONFIRM_FOCUSES_KEEP").toBe(
    button("Keep selection").element(),
  );
  await button("Keep selection").click();
  await expect.poll(() => document.activeElement).toBe(button("Back to overview").element());
  expect(host.textContent, "STORAGE_KEEP_RETAINS_SELECTION").toContain("1 selected");
  expect(
    page.getByRole("heading", { name: "Find large files", exact: true }).elements(),
  ).toHaveLength(1);
  await button("Back to overview").click();
  await button("Discard").click();
  await expect.poll(() => document.activeElement).toBe(button("Find large files").element());
  await button("Find large files").click();
  await expect.poll(() => matches().elements().length).toBe(1);
  expect(host.textContent, "STORAGE_DISCARD_CLEARS_SELECTION").not.toContain("1 selected");
});
// #4549 review F1: the mode lists files by file size, its own basis, in its
// own order; the overview's sort, direction and basis never leak into it.
test("Find large files asks for its own file-size order, not the overview's", async () => {
  const fixture = await scene("dense", 1280);
  const contents = page.getByRole("table", { name: /^Contents of / });
  await contents.getByRole("button", { name: "Name", exact: true }).click();
  await expect
    .poll(() =>
      contents.getByRole("columnheader", { name: /^Name/ }).element().getAttribute("aria-sort"),
    )
    .toBe("ascending");
  await files();
  const asked = () =>
    fixture.requests.filter((value) => value.path.endsWith("/entries")).at(-1)?.query;
  expect(asked(), "STORAGE_FIND_OWN_ORDER").toMatchObject({
    sort: "size",
    direction: "desc",
    metric: "logical",
  });
  const size = () =>
    matches().getByRole("columnheader", { name: /^Size/ }).element().getAttribute("aria-sort");
  expect(size()).toBe("descending");
  // The header stays a sortable control, and what it shows is what was asked.
  await matches().getByRole("button", { name: "Size", exact: true }).click();
  await expect.poll(() => asked()?.direction, { message: "STORAGE_FIND_SORTABLE" }).toBe("asc");
  expect(asked()).toMatchObject({ sort: "size", metric: "logical" });
  await expect.poll(size).toBe("ascending");
  await expect
    .poll(
      () => matches().element().querySelector('.bk-storage-body > [role="row"]')?.textContent ?? "",
    )
    .toContain("Sirens-score.pdf");
});
// #4549 review F4: an inspection asked for while another action is pending
// opens nothing, and a late response never reopens or replaces a sheet.
test("Inspecting while an inspection is pending opens no sheet, and a closed sheet stays closed", async () => {
  const fixture = await scene();
  await files();
  const release = fixture.deferInspection();
  await inspect("Ithaca-harbor.pdf").click();
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  await inspect("Troy-charts.PDF").click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(page.getByRole("dialog").elements(), "STORAGE_BUSY_INSPECTION_OPENS_NOTHING").toHaveLength(
    0,
  );
  const verified = () =>
    page
      .getByRole("checkbox", { name: /^Select Ithaca-harbor\.pdf, / })
      .element()
      .getAttribute("aria-label");
  const before = verified();
  release();
  await expect.poll(verified).not.toBe(before);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(page.getByRole("dialog").elements(), "STORAGE_LATE_INSPECTION_STAYS_CLOSED").toHaveLength(
    0,
  );
  // Once nothing is pending, inspection opens and settles as before.
  await inspect("Troy-charts.PDF").click();
  await expect.poll(() => disabled(button("Select file").element())).toBe(false);
});
// #4549 review F5: an action that removes its own focused control moves
// focus to a surviving one, never to the document body.
test("Clear, Show new measurement and paging keep focus on the pane", async () => {
  const fixture = await scene("paged", 1280);
  await button("Find large files").click();
  await expect.poll(() => matches().elements()[0]?.textContent ?? "").toContain("Ithaca-chart-");
  (button("Next 200 items").element() as HTMLElement).focus();
  await button("Next 200 items").click();
  await expect
    .poll(
      () =>
        document.activeElement?.getAttribute("role") === "button" &&
        document.activeElement.textContent,
      { message: "STORAGE_NEXT_KEEPS_FOCUS" },
    )
    .toBe("First 200 items");
  await button("First 200 items").click();
  await expect
    .poll(
      () =>
        document.activeElement?.getAttribute("role") === "button" &&
        document.activeElement.textContent,
      { message: "STORAGE_FIRST_KEEPS_FOCUS" },
    )
    .toBe("Next 200 items");
  await select("Ithaca-chart-204.pdf");
  await button("Clear").click();
  await expect.poll(() => host.textContent).not.toContain("1 selected");
  await expect
    .poll(() => document.activeElement, { message: "STORAGE_CLEAR_KEEPS_FOCUS" })
    .toBe(page.getByRole("heading", { name: "Find large files", exact: true }).element());
  await button("Measure again").click();
  await expect
    .poll(() => button("Show new measurement").elements().length, { timeout: 4000 })
    .toBe(1);
  await button("Show new measurement").click();
  await expect
    .poll(() => document.activeElement, { message: "STORAGE_SHOW_KEEPS_FOCUS" })
    .toBe(page.getByRole("heading", { name: "Storage", exact: true, level: 2 }).element());
  expect(fixture.requests.some((value) => value.path === "/api/storage/scans")).toBe(true);
});
test("The default state has exactly one primary-tone button", async () => {
  const fixture = storagePaneFixture({ state: "low" });
  await scene("dense", 1280, "dark", 1, { request: fixture.request, now: paneTime });
  await expect.poll(() => host.querySelector("[data-storage-banner]")).not.toBeNull();
  await expect.poll(() => host.querySelectorAll("[data-tool-row]").length).toBe(3);
  expect(
    primaries().map((el) => el.textContent),
    "STORAGE_ONE_PRIMARY",
  ).toEqual(["Find large files"]);
});
test("Each rendered volume card shows its own Trend and Runway, never another volume's", async () => {
  // The data volume falls 1.2 GB/day with a 14-day short window; the backups
  // disk falls 100 MB/day and is not running out in either window.
  const fixture = storagePaneFixture({ state: "low" });
  await scene("dense", 1280, "dark", 1, { request: fixture.request, now: paneTime });
  await expect.poll(() => host.querySelectorAll("[data-volume-id]").length).toBe(2);
  const cards = Array.from(host.querySelectorAll("[data-volume-id]")).map((card) => ({
    id: card.getAttribute("data-volume-id"),
    text: card.textContent ?? "",
  }));
  const data = fixture.guidance.capacities[0]!.identity,
    disk = fixture.guidance.capacities[1]!.identity;
  expect(cards.map((card) => card.id)).toEqual([data, disk]);
  const [first, second] = cards as [(typeof cards)[0], (typeof cards)[0]];
  expect(first.text, "STORAGE_CARD_OWN_TREND").toContain("−1.2 GB/day");
  expect(first.text, "STORAGE_CARD_OWN_RUNWAY").toContain("~14 days");
  expect(second.text, "STORAGE_CARD_OWN_TREND").toContain("−100 MB/day");
  expect(second.text, "STORAGE_CARD_OWN_RUNWAY").toContain("not projected · not running out");
  expect(second.text, "STORAGE_CARD_NOT_ANOTHER_VOLUMES_FIGURES").not.toMatch(
    /−1\.2 GB\/day|~14 days/,
  );
});
test("Opening the pane announces no empty selection that could talk over the mode", async () => {
  await scene("dense", 1280);
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(live(), "STORAGE_NO_EMPTY_SELECTION_ANNOUNCEMENT").not.toContain("0 selected");
  await files();
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(live(), "STORAGE_FIND_ANNOUNCEMENT_STANDS").toBe("Find large files. 3 matching PDFs.");
  await select("Ithaca-harbor.pdf");
  await expect.poll(live).toMatch(/^1 selected; /);
});
test("List-only keyboard pass: drill, go up, find, inspect, select and review without the map", async () => {
  await scene("dense", 1280);
  // The table is drawn busy before its first page arrives; wait for the row.
  await expect.poll(() => row("Brain files").elements().length).toBe(1);
  row("Brain files").element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement?.textContent).toBe("Brain files");
  (host.querySelector(".bk-storage-body button") as HTMLElement).focus();
  await userEvent.keyboard("{Backspace}");
  await expect.poll(() => document.activeElement === row("Brain files").elements()[0]).toBe(true);
  (button("Find large files").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => matches().elements()[0]?.textContent ?? "")
    .toContain("Ithaca-harbor.pdf");
  const target = inspect("Ithaca-harbor.pdf").element() as HTMLElement;
  target.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => disabled(button("Select file").element())).toBe(false);
  (button("Select file").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  expect(host.textContent).toContain("1 selected");
  (button("Review removal").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => button("Remove 1 file").elements().length).toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  expect(document.activeElement, "STORAGE_ESCAPE_RETURNS_FOCUS").toBe(
    button("Review removal").element(),
  );
});

// ── The storage.md proof matrix, as real-browser baselines (#4549) ──
// Each scenario: its baseline cells, a list-only keyboard pass (every row
// reachable by Tab, no map needed), 200% zoom at 320, a greyscale capture
// and the accessible-name review.
