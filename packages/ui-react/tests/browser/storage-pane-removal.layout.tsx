import { expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { storageViewFixture } from "../fixtures/storage-view.js";
import { installConsumerStyles } from "./harness.js";
import {
  ui,
  type Fixture,
  scene,
  replaceRoot,
  button,
  row,
  inspect,
  matches,
  accessible,
  targets,
  disabled,
  files,
  select,
  about,
  host,
} from "./storage-pane-scene.js";

// Selection, removal, receipts, Undo and root replacement in the storage pane,
// split from storage-pane.layout.tsx (#5266).

installConsumerStyles();

test("invalid size filters remove the prior matching file list", async () => {
  await scene();
  await files();
  await page.getByRole("combobox", { name: "Larger than", exact: true }).selectOptions("custom");
  await page.getByRole("textbox", { name: "Larger than (MB)", exact: true }).fill("invalid");
  await expect
    .poll(() => matches().element().textContent, {
      message: "STORAGE_INVALID_FILTER_HAS_NO_OLD_ROWS",
    })
    .not.toContain("Troy-charts.PDF");
  expect(disabled(button("Copy visible file list").element())).toBe(true);
});
test("PDF boundary, file-entry sum and hard-link union remain distinct", async () => {
  await scene("alias", 1280);
  await files();
  const table = matches().element();
  expect(table.textContent).not.toContain("Calypso-notes.pdf");
  expect(table.textContent, "STORAGE_STRICT_PDF_BOUNDARY").not.toContain("Aeaea-boundary.pdf");
  expect(table.textContent).toContain("Troy-charts.PDF");
  await about();
  expect(host.textContent).toContain("101,500,000 bytes");
  expect(host.textContent).toContain("Matching object union: 53.3 MB");
  await inspect("Troy-charts.PDF").click();
  await expect
    .poll(() => page.getByRole("dialog").element().textContent)
    .toContain("Eligibility: shared object");
  expect(disabled(button("Select file").element()), "STORAGE_INELIGIBLE_SELECTION_DISABLED").toBe(
    true,
  );
});
for (const width of [320, 1280])
  test(`Mixed removal, original receipt and fresh Undo review at ${width}`, async () => {
    const fixture = await scene("dense", width);
    await files();
    await select("Ithaca-harbor.pdf");
    await select("Troy-charts.PDF");
    await button("Review removal").click();
    await expect.poll(() => button("Remove 2 files").elements().length).toBe(1);
    expect(page.getByRole("dialog").element().textContent).toContain("Links are not rewritten");
    await accessible(page.getByRole("dialog").element() as HTMLElement);
    targets(page.getByRole("dialog").element());
    await commands.buttonCapture(`storage-${width}-review`);
    fixture.dropNextConfirmation();
    await button("Remove 2 files").click();
    await expect
      .poll(() => page.getByRole("dialog").element().textContent)
      .toContain("1 removed · 0 restored · 1 other outcomes");
    expect(fixture.confirms, "STORAGE_LOST_RESPONSE_NEVER_REPOSTS").toBe(1);
    expect(page.getByRole("dialog").element().textContent).toContain("changed since review");
    await button("Check original receipt").click();
    expect(fixture.confirms).toBe(1);
    await commands.buttonCapture(`storage-${width}-mixed`);
    await button("Undo removal of attachments/Ithaca-harbor.pdf").click();
    await expect.poll(() => button("Restore 1 file").elements().length).toBe(1);
    expect(fixture.requests.some((row) => row.path.endsWith("/undo-reviews"))).toBe(true);
    await button("Restore 1 file").click();
    await expect.poll(() => page.getByRole("dialog").element().textContent).toContain("1 restored");
    expect(fixture.confirms).toBe(2);
    await button("Return to filtered list").click();
    await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
    expect(document.activeElement).toBe(button("Review removal").element());
  });
test("Changed selected versions cannot inherit confirmation", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  fixture.changeVersion();
  await button("Review removal").click();
  await expect
    .poll(() => page.getByRole("dialog").element().textContent)
    .toContain("A selected version changed");
  expect(disabled(button("Remove 1 file").element()), "STORAGE_CHANGED_REVIEW_DISABLED").toBe(true);
  expect(fixture.confirms).toBe(0);
});
test("A verified row selects from its own checkbox as well as from its sheet", async () => {
  await scene();
  await files();
  const box = () => page.getByRole("checkbox", { name: /^Select Ithaca-harbor\.pdf, / });
  // Unverified: the checkbox opens the inspection that verifies it.
  await box().click();
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(1);
  await expect.poll(() => disabled(button("Select file").element())).toBe(false);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  await box().click();
  await expect
    .poll(() => host.textContent, { message: "STORAGE_ROW_SELECTS" })
    .toContain("1 selected");
  await box().click();
  await expect.poll(() => host.textContent).not.toContain("1 selected");
});
test("Drill restores the parent row and retains D52", async () => {
  await scene();
  for (const name of ["Brain files", "attachments", "papers"]) {
    await row(name).click();
    await expect.poll(() => document.activeElement?.textContent).toBe(name);
  }
  await button("attachments").click();
  await expect.poll(() => document.activeElement === row("papers").elements()[0]).toBe(true);
  expect(ui.stores.ui.getState().activeView).not.toBe("storage");
});
test("Account lock and root replacement discard selected versions", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  ui.stores.connection.getState().setVpnStatus("connected", "odysseus");
  await ui.authLock.expire("signed out", true);
  await expect.poll(() => host.querySelector("[data-storage-pane]")).toBeNull();
  replaceRoot(storageViewFixture("never").request);
  await expect.poll(() => host.textContent).toContain("Not measured yet");
  expect(host.textContent).not.toContain("Ithaca-harbor");
  expect(host.textContent).not.toContain("1 selected");
  expect(fixture.confirms).toBe(0);
});

test("Dense folder pages preserve the full measured subtotal and query before paging", async () => {
  const fixture = await scene("paged", 320);
  for (const name of ["Brain files", "attachments", "papers"]) {
    await row(name).click();
    await expect.poll(() => document.activeElement?.textContent).toBe(name);
  }
  const table = page.getByRole("table", { name: /^Contents of / });
  const rows = () => table.element().querySelectorAll('.bk-storage-body > [role="row"]').length;
  expect(rows()).toBe(200);
  expect(host.textContent).toContain("205 items");
  expect(table.element().textContent).toContain("Ithaca-chart-204.pdf");
  await button("Next 200 items").click();
  await expect.poll(rows).toBe(5);
  expect(host.textContent).toContain("205 items");
  // The last page has no Next: focus moves to First, never to the body (#4549 review F5).
  await expect
    .poll(() => document.activeElement, { message: "STORAGE_BREAKDOWN_NEXT_KEEPS_FOCUS" })
    .toBe(button("First 200 items").element());
  await page.getByRole("textbox", { name: "Search this folder" }).fill("chart-204");
  await expect.poll(rows).toBe(1);
  expect(table.element().textContent).toContain("Ithaca-chart-204.pdf");
  expect(fixture.requests.some((row) => row.path.endsWith("/tree"))).toBe(true);
});
test("Refresh preserves focused rows and requires explicit adoption before clearing selection", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  await button("Measure again").click();
  const focused = inspect("Troy-charts.PDF").element() as HTMLElement;
  focused.focus();
  await expect
    .poll(() => button("Show new measurement").elements().length, {
      timeout: 4000,
    })
    .toBe(1);
  expect(document.activeElement, "STORAGE_REFRESH_RETAINS_ROW_FOCUS").toBe(focused);
  expect(host.textContent).toContain("1 selected");
  await button("Show new measurement").click();
  await expect.poll(() => host.textContent).not.toContain("1 selected");
  expect(
    fixture.requests.filter((row) => row.path.endsWith("/reviews")),
    "STORAGE_INSPECTION_DOES_NOT_CREATE_REVIEW",
  ).toHaveLength(0);
});
test("Maintenance lost response keeps its identity and cancellation reads the owner receipt", async () => {
  const fixture = await scene("maintenance");
  await page.getByRole("button", { name: "Run Pack Git objects" }).click();
  await expect
    .poll(() => host.querySelector("[data-tool-list]")?.textContent)
    .toContain("response unconfirmed");
  const writes = () =>
    fixture.requests.filter(
      (row) => row.method === "POST" && row.path === "/api/storage/maintenance",
    );
  expect(writes()).toHaveLength(1);
  expect(
    button("Run Pack Git objects").elements(),
    "STORAGE_UNCONFIRMED_OFFERS_NO_RERUN",
  ).toHaveLength(0);
  await button("Check maintenance receipt").click();
  await expect.poll(() => button("Cancel Pack Git objects").elements().length).toBe(1);
  await button("Cancel Pack Git objects").click();
  await expect
    .poll(() => host.querySelector("[data-tool-list]")?.textContent)
    .toContain("Cancelled");
  expect(writes(), "STORAGE_MAINTENANCE_DOES_NOT_REPOST").toHaveLength(1);
  await page.getByRole("button", { name: /Measured before → after/ }).click();
  expect(host.textContent).toContain("Measured before → after");
  expect(host.textContent).toContain("Other writes may change these values");
});

// #4549 review F2: a control that changes or leaves while focused never drops
// focus to the body. The tool row keeps its action button through Run,
// Check receipt and Cancel; a control that does leave hands focus on.
test("Free up space and the status alert keep focus while their controls change or leave", async () => {
  await scene("maintenance");
  const list = () => host.querySelector("[data-tool-list]")!;
  const inList = () =>
    document.activeElement !== document.body && list().contains(document.activeElement);
  const press = async (name: string) => {
    (button(name).element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  };
  await press("Run Pack Git objects");
  await expect.poll(() => list().textContent).toContain("response unconfirmed");
  // The row's own button stays, held, and keeps focus: not a neighbour.
  const action = () => document.activeElement?.getAttribute("aria-label");
  expect(action(), "STORAGE_RUN_KEEPS_FOCUS").toBe("Try again Pack Git objects");
  // The error's own button leaves with the error it checks.
  await press("Check measurement status");
  await expect.poll(() => host.querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement, "STORAGE_CHECK_STATUS_KEEPS_FOCUS").toBe(
    page.getByRole("heading", { name: "Storage", exact: true, level: 2 }).element(),
  );
  await press("Check maintenance receipt");
  await expect.poll(() => button("Cancel Pack Git objects").elements().length).toBe(1);
  expect(inList(), "STORAGE_CHECK_RECEIPT_KEEPS_FOCUS").toBe(true);
  // Check receipt leaves once the run is over: focus stays in its row.
  (button("Check maintenance receipt").element() as HTMLElement).focus();
  (button("Cancel Pack Git objects").element() as HTMLElement).click();
  await expect.poll(() => list().textContent).toContain("Cancelled");
  await expect.poll(() => button("Check maintenance receipt").elements().length).toBe(0);
  expect(inList(), "STORAGE_LEAVING_CHECK_RECEIPT_KEEPS_FOCUS").toBe(true);
  // Cancel pressed from the keyboard, in a second run.
  await press("Try again Pack Git objects");
  await expect.poll(() => list().textContent).toContain("response unconfirmed");
  await press("Check maintenance receipt");
  await expect.poll(() => button("Cancel Pack Git objects").elements().length).toBe(1);
  await press("Cancel Pack Git objects");
  await expect.poll(() => list().textContent).toContain("Cancelled");
  expect(action(), "STORAGE_CANCEL_KEEPS_FOCUS").toBe("Try again Pack Git objects");
});
test("Show all children leaves with the smaller items, and focus stays on the list", async () => {
  await scene("paged", 1280);
  for (const name of ["Brain files", "attachments", "papers"]) {
    await row(name).click();
    await expect.poll(() => document.activeElement?.textContent).toBe(name);
  }
  const smaller = () => host.querySelector<HTMLElement>('[aria-label$="Open list."]');
  await expect.poll(smaller).not.toBeNull();
  smaller()!.click();
  await expect
    .poll(() => page.getByRole("button", { name: "Show all children" }).elements().length)
    .toBe(1);
  (page.getByRole("button", { name: "Show all children" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => page.getByRole("button", { name: "Show all children" }).elements().length)
    .toBe(0);
  expect(document.activeElement, "STORAGE_SHOW_ALL_KEEPS_FOCUS").toBe(
    host.querySelector("[data-storage-list-heading]"),
  );
});
test("Cancellation keeps acknowledged removal and stops the remaining selection", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  await select("Troy-charts.PDF");
  fixture.holdNextConfirmation();
  await button("Review removal").click();
  await button("Remove 2 files").click();
  await expect.poll(() => button("Cancel remaining files").elements().length).toBe(1);
  await button("Cancel remaining files").click();
  await expect
    .poll(() => page.getByRole("dialog").element().textContent)
    .toContain("Operation cancelled");
  expect(fixture.receipt?.items.map((item) => item.state)).toEqual(["removed", "not-started"]);
  expect(fixture.confirms).toBe(1);
});
// #4549 review (sixth round): a removal still running keeps its selection,
// and Review removal is held while it runs. Closing its dialog must leave the
// receipt reachable, for status and Cancel, without clearing the selection.
test("A running removal's receipt stays reachable beside its retained selection", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  await select("Troy-charts.PDF");
  fixture.holdNextConfirmation();
  await button("Review removal").click();
  await button("Remove 2 files").click();
  await expect.poll(() => button("Cancel remaining files").elements().length).toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  expect(host.textContent).toContain("2 selected");
  await expect
    .poll(() => button("View removal receipt").elements().length, {
      message: "STORAGE_RUNNING_RECEIPT_WITH_SELECTION",
    })
    .toBe(1);
  await button("View removal receipt").click();
  await expect.poll(() => button("Cancel remaining files").elements().length).toBe(1);
});
// #4549 review (seventh round): when that removal finishes, its receipt line
// leaves the selection bar. Focus on it moves to a surviving control there.
test("A finishing removal hands focus from its receipt line to the selection bar", async () => {
  const fixture = await scene();
  await files();
  await select("Ithaca-harbor.pdf");
  await select("Troy-charts.PDF");
  fixture.holdNextConfirmation();
  await button("Review removal").click();
  await button("Remove 2 files").click();
  await expect.poll(() => button("Cancel remaining files").elements().length).toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
  await expect.poll(() => button("View removal receipt").elements().length).toBe(1);
  (button("View removal receipt").element() as HTMLElement).focus();
  fixture.finishHeldRemoval();
  await expect.poll(() => button("View removal receipt").elements().length).toBe(0);
  const active = document.activeElement;
  expect(
    active === document.body ? "body" : "control",
    "STORAGE_FINISHED_RECEIPT_KEEPS_FOCUS",
  ).toBe("control");
  expect(host.querySelector("[data-storage-large-files]")?.contains(active)).toBe(true);
});
test("A late old-root inspection cannot populate the replacement root", async () => {
  const oldFixture = await scene();
  await files();
  await select("Troy-charts.PDF");
  const release = oldFixture.deferInspection();
  await inspect("Ithaca-harbor.pdf").click();
  await expect
    .poll(() => oldFixture.requests.filter((row) => row.path.endsWith("/inspection")).length)
    .toBe(2);
  replaceRoot(storageViewFixture("never").request);
  release();
  await expect
    .poll(() => host.textContent, {
      message: "STORAGE_ROOT_REPLACEMENT_DROPS_OLD_SELECTION",
    })
    .toContain("Not measured yet");
  expect(host.textContent).not.toContain("Troy-charts");
  expect(page.getByRole("dialog").elements()).toHaveLength(0);
  expect(oldFixture.confirms).toBe(0);
});

test("Hard-link alias stays named in the list without acquiring map area", async () => {
  await scene("alias", 1280);
  for (const name of ["Brain files", "attachments", "papers"]) {
    await row(name).click();
    await expect.poll(() => document.activeElement?.textContent).toBe(name);
  }
  await page.getByRole("combobox", { name: "Size basis" }).selectOptions("logical");
  await expect
    .poll(() => host.querySelector("[data-storage-list-heading]")?.textContent)
    .toMatch(/file size$/);
  const map = page.getByRole("group", { name: /Storage map/ }).element();
  expect(map.textContent, "STORAGE_ALIAS_NO_SECOND_AREA").not.toContain("Troy-charts");
  expect(page.getByRole("table", { name: /^Contents of / }).element().textContent).toContain(
    "Troy-charts.PDF",
  );
});
// A database and its sidecars are one item (#4546, maintainer 2026-11-26):
// one map tile and one list row at the combined size, no sidecar of its own.
test("A folded database is one tile and one row in the real pane", async () => {
  const fixture = storageViewFixture("dense");
  const wal = "f".repeat(31) + "1";
  const request: Fixture["request"] = async (url, init) => {
    const response = await fixture.request(url, init);
    const query = new URL(url, "http://fixture.invalid");
    if (!query.pathname.endsWith("/tree") || query.searchParams.get("parentId")) return response;
    const page = await response.json();
    const base = page.nodes.find((node: { name: string }) => node.name === "App state");
    const size = { logical: 1_500_000_000, allocated: 1_500_000_000, coverage: "complete" };
    page.nodes.push({
      ...base,
      id: wal,
      rootId: wal,
      name: "App state-wal",
      totals: size,
      area: size,
    });
    page.totals.allocated += size.allocated;
    page.totals.logical += size.logical;
    page.matched += 1;
    return Response.json(page);
  };
  await scene("dense", 1280, "dark", 1, { request });
  const map = () => page.getByRole("group", { name: /Storage map/ }).element();
  await expect.poll(() => map().querySelector('[aria-label^="App state, "]')).not.toBeNull();
  expect(
    map().querySelector('[aria-label^="App state-wal, "]'),
    "STORAGE_SIDECAR_NO_TILE",
  ).toBeNull();
  const list = () => page.getByRole("table", { name: /^Contents of / }).element();
  await expect.poll(() => list().textContent).toContain("with -wal");
  expect(row("App state-wal").elements(), "STORAGE_SIDECAR_NO_ROW").toHaveLength(0);
});
// #4549 review F2 (third round): a row's links come from its removal
// inspection. An inspection that did not check every reference leaves the
// count unknown, never "no links"; a complete one states its count.
for (const complete of [false, true])
  test(`A row reads its links from ${complete ? "a complete" : "an incomplete"} inspection`, async () => {
    const fixture = storageViewFixture("dense");
    const request: Fixture["request"] = async (url, init) => {
      const response = await fixture.request(url, init);
      if (!new URL(url, "http://fixture.invalid").pathname.endsWith("/inspection")) return response;
      return Response.json({ ...(await response.json()), complete });
    };
    await scene("dense", 1280, "dark", 1, { request });
    await files();
    await select("Ithaca-harbor.pdf");
    await select("Troy-charts.PDF");
    const links = (name: string) => inspect(name).element().textContent ?? "";
    expect(
      [links("Ithaca-harbor.pdf"), links("Troy-charts.PDF")].map(
        (text) => /\? links unknown|no links|\d+ links?/.exec(text)?.[0],
      ),
      "STORAGE_ROW_LINKS",
    ).toEqual(complete ? ["2 links", "no links"] : ["? links unknown", "? links unknown"]);
  });
// #4601: the inspect sheet and the review dialog read a file's links by the
// rows' rule. An empty list from an inspection that did not check every
// reference, or from a file refused as consequences_incomplete, is unknown
// coverage, never "No references found".
for (const coverage of ["incomplete", "refused", "complete"] as const)
  test(`The inspect sheet and review read a link-free file from ${coverage === "complete" ? "a complete" : coverage === "refused" ? "a consequences_incomplete" : "an incomplete"} inspection`, async () => {
    const fixture = storageViewFixture("dense");
    const complete = coverage !== "incomplete";
    const request: Fixture["request"] = async (url, init) => {
      const response = await fixture.request(url, init);
      const path = new URL(url, "http://fixture.invalid").pathname;
      if (path.endsWith("/inspection")) {
        const body = await response.json();
        const files = body.files.map((file: { reason: string | null; eligible: boolean }) =>
          coverage === "refused"
            ? { ...file, eligible: false, reason: "consequences_incomplete" }
            : file,
        );
        return Response.json({ ...body, complete, files });
      }
      if (!path.startsWith("/api/storage/removals")) return response;
      // A review's coverage, wherever its receipt is returned.
      const body = await response
        .clone()
        .json()
        .catch(() => null);
      if (!body || typeof body !== "object") return response;
      const covered = (receipt: { review?: object } | null | undefined) =>
        receipt?.review ? { ...receipt, review: { ...receipt.review, complete } } : receipt;
      return Response.json(
        "latest" in body ? { ...body, latest: covered(body.latest) } : covered(body),
        { status: response.status },
      );
    };
    await scene("dense", 1280, "dark", 1, { request });
    await files();
    await inspect("Troy-charts.PDF").click();
    const sheet = () => page.getByRole("dialog").element().textContent ?? "";
    await expect.poll(sheet).toContain("Current source review:");
    if (coverage === "complete") {
      expect(sheet(), "STORAGE_SHEET_NONE_FOUND").toContain(
        "No references found in the checked scope.",
      );
    } else {
      expect(sheet(), "STORAGE_SHEET_LINKS_UNKNOWN").not.toContain("No references found");
      expect(sheet(), "STORAGE_SHEET_LINKS_UNKNOWN").toContain(
        "Links unknown: not every reference was checked.",
      );
    }
    if (coverage === "refused") return;
    await button("Select file").click();
    await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
    await button("Review removal").click();
    const review = () => page.getByRole("dialog").element().textContent ?? "";
    await expect.poll(review).toContain("Troy-charts.PDF");
    if (complete) {
      expect(review(), "STORAGE_REVIEW_NONE_FOUND").toContain(
        "No references found in checked scope; other consumers remain unknown.",
      );
    } else {
      expect(review(), "STORAGE_REVIEW_LINKS_UNKNOWN").not.toContain("No references found");
      expect(review(), "STORAGE_REVIEW_LINKS_UNKNOWN").toContain(
        "Links unknown: not every reference was checked; other consumers remain unknown.",
      );
    }
  });
// #4549 review F1 (third round): inventory expires after ten minutes while
// removal receipts persist, so the last removal's receipt and its Undo stay
// reachable when no measurement is current, as they were before the overhaul.
test("The last removal's receipt and Undo stay reachable without a current measurement", async () => {
  const fixture = storageViewFixture("never");
  const id = "f".repeat(31) + "2";
  await fixture.request("/api/storage/removals/reviews", {
    method: "POST",
    body: JSON.stringify({ id, paths: ["attachments/Ithaca-harbor.pdf"] }),
  });
  await fixture.request("/api/storage/removals", {
    method: "POST",
    body: JSON.stringify({ id, fingerprint: "a".repeat(64) }),
  });
  expect(fixture.receipt?.items.map((item) => item.undoAvailable)).toEqual([true]);
  await scene("never", 320, "dark", 1, { request: fixture.request });
  await expect
    .poll(() => host.querySelector("[data-storage-status]")?.getAttribute("data-storage-status"))
    .toBe("never");
  await expect
    .poll(() => button("View removal receipt").elements().length, {
      message: "STORAGE_RECEIPT_WITHOUT_SNAPSHOT",
    })
    .toBe(1);
  expect(host.querySelector("[data-storage-last-removal]")?.textContent).toContain(
    "Last removal: partial",
  );
  await button("View removal receipt").click();
  await expect
    .poll(() => button("Undo removal of attachments/Ithaca-harbor.pdf").elements().length)
    .toBe(1);
  await button("Undo removal of attachments/Ithaca-harbor.pdf").click();
  await expect
    .poll(() => button("Restore 1 file").elements().length, {
      message: "STORAGE_UNDO_WITHOUT_SNAPSHOT",
    })
    .toBe(1);
});
// #4549 review (fourth round): the server can report removal unavailable
// while it still holds the last receipt. Receipt access does not depend on
// removal capability, so Find large files still offers it.
test("The last removal's receipt stays reachable when removal becomes unavailable", async () => {
  const fixture = storageViewFixture("unsupported");
  const id = "f".repeat(31) + "3";
  await fixture.request("/api/storage/removals/reviews", {
    method: "POST",
    body: JSON.stringify({ id, paths: ["attachments/Ithaca-harbor.pdf"] }),
  });
  await fixture.request("/api/storage/removals", {
    method: "POST",
    body: JSON.stringify({ id, fingerprint: "a".repeat(64) }),
  });
  expect(fixture.receipt?.state).toBeTruthy();
  await scene("unsupported", 1280, "dark", 1, { request: fixture.request });
  await files();
  await expect.poll(() => host.textContent).toContain("Removal isn't available on this host");
  await expect
    .poll(() => button("View removal receipt").elements().length, {
      message: "STORAGE_RECEIPT_WHEN_REMOVAL_UNAVAILABLE",
    })
    .toBe(1);
  expect(host.querySelectorAll('[data-storage-large-files] input[type="checkbox"]')).toHaveLength(
    0,
  );
});
test("Unsupported removal still permits copying the visible filtered list", async () => {
  await scene("unsupported");
  await files();
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied = "";
  try {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    await button("Copy visible file list").click();
    await expect.poll(() => copied).toContain("attachments/Troy-charts.PDF\t48200000 bytes");
    expect(copied).not.toContain("Aeaea-boundary");
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

// ── #4549: Find large files mode, its focus rules and the composed pane ──
