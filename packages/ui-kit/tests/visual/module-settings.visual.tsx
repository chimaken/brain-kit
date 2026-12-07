import { expect, onTestFinished, test } from "vitest";
import { commands, page } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ModuleSettingsSnapshot } from "@schlessera/brain-ui-sdk";
import { createBrainUiRoot } from "../../../ui-react/src/root.js";
import { BrainUiProvider, useRootStore } from "../../../ui-react/src/root-context.js";
import { SettingsPanel } from "../../../ui-react/src/components/settings/settings-panel.js";
import snapshotFixture from "./fixtures/module-settings.json";
import catalogFixture from "./fixtures/module-settings-catalog.json";
import { SettingsFields } from "../../../ui-react/src/components/settings/module-settings-fields.js";
import {
  createModuleSettingsSession,
  revealInvalidItems,
  savedDraft,
} from "../../../ui-react/src/components/settings/module-settings-state.js";
import { useStore } from "zustand";

function Shell() {
  const open = useRootStore("ui", (s) => s.settingsPanelOpen);
  const close = useRootStore("ui", (s) => s.setSettingsPanelOpen);
  return <SettingsPanel open={open} onClose={() => close(false)} />;
}
function button(doc: Document, label: string): HTMLElement {
  const found = [
    ...doc.querySelectorAll<HTMLElement>('button,[role="button"],[role="switch"]'),
  ].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
/** An editable item's expansion toggle, found by its title (#3253). */
function itemToggle(doc: Document, title: string): HTMLElement {
  const found = [...doc.querySelectorAll<HTMLElement>("[data-item-card-toggle]")].find(
    (toggle) => toggle.querySelector("[title]")?.textContent === title,
  );
  if (!found) throw new Error(`Missing item: ${title}`);
  return found;
}
function openItem(doc: Document, title: string) {
  const toggle = itemToggle(doc, title);
  if (toggle.getAttribute("aria-expanded") !== "true") flushSync(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
}
/** Choose an item's action from its separate actions menu. */
function itemAction(doc: Document, title: string, action: string) {
  flushSync(() => button(doc, `Actions for ${title}`).click());
  const item = [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent === action,
  );
  if (!item) throw new Error(`Missing action: ${action} for ${title}`);
  flushSync(() => item.click());
}
function enter(doc: Document, id: string, value: string) {
  const input = doc.getElementById(id) as HTMLInputElement;
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(
    doc.defaultView!.HTMLInputElement.prototype,
    "value",
  )!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new doc.defaultView!.Event("input", { bubbles: true }));
  });
}

// Every case on this page shares the viewport, the capture target and the
// import gate. Vitest rejects a timed-out case without cancelling its callback,
// then awaits the case's test-finished hooks, under the hook timeout, before
// the next case starts. A case therefore keeps its fixture until its own
// callback has cleaned up, and a fixture whose cleanup never drained refuses
// every later acquisition instead of letting two cases share the page (#2440).
let liveFixture: string | null = null;
let fixtures = 0;
async function settingsFixture(width: number) {
  if (liveFixture)
    throw new Error(
      `Module settings fixture ${liveFixture} did not finish its cleanup; refusing a new fixture`,
    );
  const owner = `fixture-${++fixtures}`;
  liveFixture = owner;
  let releasing = false;
  let drained!: () => void;
  let failed!: (error: unknown) => void;
  const cleanup = new Promise<void>((resolve, reject) => {
    drained = resolve;
    failed = reject;
  });
  cleanup.catch(() => {}); // Reported once, below or by the callback, never as an unhandled rejection.
  let draining!: () => void;
  const drainStarted = new Promise<void>((resolve) => {
    draining = resolve;
  });
  const frame = { width: window.innerWidth, height: window.innerHeight };
  let browser: { width: number; height: number } | undefined;
  const iframe = document.createElement("iframe");
  /** Run the case's own teardown, then return the shared page; only a complete cleanup frees it. */
  async function release(teardown: () => void | Promise<void>) {
    releasing = true;
    try {
      try {
        await teardown();
      } finally {
        iframe.remove();
        if (browser) {
          await page.viewport(frame.width, frame.height);
          await commands.formViewport(browser.width - 100, browser.height - 120);
        }
      }
    } catch (error) {
      failed(error);
      throw error;
    }
    liveFixture = null;
    drained();
  }
  onTestFinished(({ signal }) => {
    draining();
    // A timed-out callback may still be running: wait for its own cleanup, whose failure only this hook can report.
    if (signal.aborted) return cleanup;
    // A settled callback already reported a failed release; an undrained fixture still refuses later cases.
    if (releasing) return cleanup.catch(() => {});
    // A settled callback that failed before reaching its release left only the page behind.
    return release(() => {});
  });
  iframe.dataset.moduleSettings = owner;
  iframe.style.cssText = `width:${width}px;height:800px;border:0`;
  browser = await commands.formViewport(width, 800);
  await page.viewport(width, 800);
  document.body.append(iframe);
  return {
    owner,
    iframe,
    doc: iframe.contentDocument!,
    release,
    drainStarted,
    capture: (name: string) => commands.moduleSettingsScreenshot(owner, name),
  };
}

test("generic module fields render every leaf kind, discover new schema fields and retain complete unsupported values", async () => {
  const fixture = await settingsFixture(320);
  const doc = fixture.doc;
  doc.body.style.margin = "0";
  const host = doc.createElement("div");
  host.style.width = "320px";
  doc.body.append(host);
  // Application preflight and theme variables belong only to this consumer.
  const style = doc.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  doc.head.append(style);
  const snapshot = catalogFixture as ModuleSettingsSnapshot;
  const store = createModuleSettingsSession();
  store.setState({ snapshot, draft: snapshot.overrides });
  function Fixture() {
    const session = useStore(store);
    return <SettingsFields snapshot={snapshot} session={session} store={store} />;
  }
  const react = createRoot(host);
  try {
    flushSync(() => react.render(<Fixture />));
    expect(
      [...host.querySelectorAll("[data-setting-path]")]
        .map((field) => field.getAttribute("data-setting-path"))
        .sort(),
    ).toEqual(
      [
        "title",
        "count",
        "toggle",
        "mode",
        "choices",
        "tags",
        "weights",
        "nested",
        "nested.note",
        "items",
        "items.0.name",
        "items.0.count",
        "items.1.name",
        "items.1.count",
        "addedLater",
        "unsupported",
      ].sort(),
    );
    expect((doc.getElementById("module-setting-addedLater") as HTMLInputElement).value).toBe(
      "Found from schema",
    );
    expect(host.textContent).toContain("Keeps everything");
    expect(host.textContent).toContain("Edited outside Settings");
    expect(host.querySelector('[role="radiogroup"][aria-label="Travel"]')).not.toBeNull();
    const navigator = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    flushSync(() => navigator.click());
    flushSync(() => button(doc, "Signal").click());
    enter(doc, "module-setting-title", "Return to Ithaca");
    enter(doc, "module-setting-count", "7");
    enter(doc, "module-setting-addedLater", "Edited without metadata");
    flushSync(() => button(doc, "Move Crew down").click());
    flushSync(() => button(doc, "Add Items item").click());
    const draft = savedDraft(store.getState());
    expect(draft).toMatchObject({
      title: "Return to Ithaca",
      count: 7,
      toggle: true,
      choices: ["navigator"],
      addedLater: "Edited without metadata",
      unsupported: snapshot.overrides.unsupported,
    });
    expect(draft.items).toEqual([
      { name: "Fleet", count: 2 },
      { name: "Crew", count: 3 },
      { name: "", count: 1 },
    ]);
    expect(
      host.scrollWidth,
      [...host.querySelectorAll<HTMLElement>("*")]
        .filter((el) => el.getBoundingClientRect().right > host.getBoundingClientRect().right + 1)
        .map((el) => `${el.tagName} ${el.getAttribute("aria-label") ?? el.className}`)
        .join("\n"),
    ).toBeLessThanOrEqual(320);
  } finally {
    await fixture.release(() => flushSync(() => react.unmount()));
  }
});

for (const theme of ["dark", "light"])
  for (const width of [320, 1440])
    for (const purpose of ["presentation", "transaction"] as const) {
      const behavior =
        purpose === "presentation"
          ? "pristine presentation"
          : "source-preserving edits and guarded navigation";
      test(`module settings: ${behavior} in ${theme} at ${width}px`, async () => {
        const fixture = await settingsFixture(width);
        const { iframe, doc } = fixture;
        doc.documentElement.dataset.theme = theme;
        doc.body.style.cssText = "margin:0";
        const style = doc.createElement("style");
        style.textContent = await commands.formConsumerStyles();
        doc.head.append(style);
        const host = doc.createElement("div");
        doc.body.append(host);
        let snapshot = structuredClone(snapshotFixture) as ModuleSettingsSnapshot & {
          values: Record<string, unknown>;
          inherited: Record<string, unknown>;
        };
        const saves: Array<{ values: Record<string, unknown>; revision: string | null }> = [];
        let reject: "validation" | "conflict" | "network" | null = null;
        let moduleListRequests = 0;
        const coldImport = purpose === "presentation" && theme === "dark" && width === 320;
        const ui = createBrainUiRoot({
          storage: null,
          request: async (url, init) => {
            const path = new URL(url, "http://fixture.example").pathname;
            if (path.endsWith("/modules")) {
              moduleListRequests++;
              return Response.json({
                enabled: [
                  {
                    name: "jobs",
                    key: snapshot.key,
                    state: "active",
                    settings: true,
                    description: "Find the next voyage",
                  },
                  {
                    name: "broken",
                    key: "./broken",
                    state: "unavailable",
                    settings: false,
                    error: "Repair the module config",
                  },
                ],
                available: [],
              });
            }
            if (path.endsWith("/settings/preview"))
              return Response.json({
                ...snapshot,
                notes: [{ key: "scoring.groups", text: "Highest possible score 25" }],
              });
            if (init?.method === "PUT") {
              const values = JSON.parse(String(init.body)).values;
              if (reject === "network") throw new Error("Connection interrupted. Retry Save.");
              if (reject === "validation")
                return Response.json(
                  {
                    error: "Review the highlighted settings",
                    errors: [{ path: "scoring.groups.0.name", message: "Name is required" }],
                  },
                  { status: 422 },
                );
              if (reject === "conflict") {
                snapshot = {
                  ...snapshot,
                  overrides: { ...snapshot.overrides, queries: ["saved elsewhere"] },
                  revision: '"fixture-remote"',
                };
                return Response.json({ error: "Changed elsewhere" }, { status: 409 });
              }
              saves.push({ values, revision: new Headers(init.headers).get("If-Match") });
              snapshot = {
                ...snapshot,
                overrides: values,
                revision: '"fixture-next"',
                changed: true,
                commit: "abcdef0123456789",
              };
            }
            return Response.json(snapshot);
          },
        });
        const react = createRoot(host);
        try {
          if (coldImport) await commands.moduleSettingsImportGate(fixture.owner, "hold");
          ui.stores.ui.getState().openSettings("modules");
          flushSync(() =>
            react.render(
              <BrainUiProvider root={ui}>
                <Shell />
              </BrainUiProvider>,
            ),
          );
          expect(ui.stores.ui.getState().settingsTab).toBe("modules");
          expect(button(doc, "Modules").getAttribute("aria-selected")).toBe("true");
          if (coldImport) {
            expect(await commands.moduleSettingsImportGate(fixture.owner, "arrived")).toBe(1);
            expect(doc.querySelector("[data-module-settings-editor]")).toBeNull();
            expect(moduleListRequests).toBe(0);
            await commands.moduleSettingsImportGate(fixture.owner, "release");
          }
          // The real lazy import has already started. Await its code separately:
          // Vite cold transforms are not part of the list-response DOM budget.
          await import("../../../ui-react/src/components/settings/modules-tab.js");
          await expect.poll(() => doc.body.textContent).toContain("Configure Jobs");
          expect(moduleListRequests).toBe(1);
          // Pristine surfaces own their captures; the transaction starts from its own fresh editor.
          if (purpose === "presentation") {
            expect(button(doc, "View Broken").getAttribute("aria-disabled")).not.toBe("true");
            flushSync(() => button(doc, "View Broken").click());
            await expect.poll(() => doc.body.textContent).toContain("This detail is read-only");
            expect(doc.body.textContent).toContain("Repair the module config");
            expect(doc.querySelector("[data-setting-path]")).toBeNull();
            flushSync(() => button(doc, "Back to modules").click());
            await fixture.capture(`${width === 320 ? "mobile" : "desktop"}-${theme}-list`);
          }
          flushSync(() => button(doc, "Configure Jobs").click());
          // Editable items start collapsed: "first item open" hid errors in later items (#3253).
          await expect.poll(() => doc.querySelector("[data-item-card-toggle]")).not.toBeNull();
          expect(itemToggle(doc, "Navigation").getAttribute("aria-expanded")).toBe("false");
          expect(doc.getElementById("module-setting-scoring.groups.0.name")).toBeNull();
          openItem(doc, "Navigation");
          expect(
            (doc.getElementById("module-setting-scoring.compensationBenchmark") as HTMLInputElement)
              .value,
          ).toBe("120000.00");
          expect(doc.querySelector('input[aria-label="USD weight"]')).not.toBeNull();
          expect(doc.querySelector('input[aria-label="Add Queries"]')).not.toBeNull();
          expect(doc.body.textContent).toContain("saved but not run");
          expect(doc.body.textContent).toContain("set in brain config");
          expect(button(doc, "Score location").getAttribute("aria-checked")).toBe("false");
          expect(doc.documentElement.scrollWidth).toBeLessThanOrEqual(width);
          let name = doc.getElementById("module-setting-scoring.groups.0.name")!;
          expect(name.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
          const editor = doc.querySelector<HTMLElement>("[data-module-settings-editor]")!;
          if (purpose === "presentation") {
            await new Promise((resolve) => setTimeout(resolve, 350));
            await fixture.capture(width === 320 ? `mobile-${theme}` : `desktop-${theme}`);
            for (const [section, path] of [
              ["tiers", "scoring.groups.0.tiers"],
              ["sources", "boards"],
              ["storage", "opportunitiesDir"],
            ]) {
              const field = doc.querySelector<HTMLElement>(`[data-setting-path="${path}"]`)!;
              editor.scrollTop +=
                field.getBoundingClientRect().top - editor.getBoundingClientRect().top;
              await new Promise((resolve) => requestAnimationFrame(resolve));
              expect(editor.scrollTop).toBeGreaterThan(0);
              await fixture.capture(`${width === 320 ? "mobile" : "desktop"}-${theme}-${section}`);
            }
            editor.scrollTop = 0;
          } else {
            editor.scrollTop = 0;
            // Switching style twice must retain both source forms and their casing.
            flushSync(() => button(doc, "One keyword list").click());
            expect(doc.body.textContent).toContain("tiers will be removed");
            flushSync(() => button(doc, "Graded tiers").click());
            expect(doc.body.textContent).not.toContain("Unsaved changes");
            enter(doc, "module-setting-scoring.groups.0.name", "Fleet navigation");
            expect(doc.body.textContent).toContain("Unsaved changes");
            await fixture.capture(`${width === 320 ? "mobile" : "desktop"}-${theme}-dirty`);
            expect(ui.stores.ui.getState().settingsNavigationProtected).toBe(true);
            flushSync(() => ui.stores.ui.getState().closeAllPanels());
            expect(ui.stores.ui.getState().settingsPanelOpen).toBe(true);
            expect(doc.body.textContent).toContain("Keep your unsaved changes?");
            flushSync(() => button(doc, "Keep editing").click());
            editor.scrollTop = editor.scrollHeight;
            reject = "network";
            flushSync(() => button(doc, "Save").click());
            await expect.poll(() => doc.body.textContent).toContain("Connection interrupted");
            expect(doc.querySelector("[data-module-settings-lifecycle]")?.textContent).toContain(
              "Connection interrupted",
            );
            expect((name as HTMLInputElement).value).toBe("Fleet navigation");
            reject = "validation";
            // A refused Save opens the collapsed item holding the error, then focuses the field.
            flushSync(() => itemToggle(doc, "Fleet navigation").click());
            expect(doc.getElementById("module-setting-scoring.groups.0.name")).toBeNull();
            flushSync(() => button(doc, "Save").click());
            await expect.poll(() => doc.body.textContent).toContain("Name is required");
            expect(itemToggle(doc, "Fleet navigation").getAttribute("aria-expanded")).toBe("true");
            name = doc.getElementById("module-setting-scoring.groups.0.name")!;
            expect(name.getAttribute("aria-invalid")).toBe("true");
            await expect
              .poll(() => doc.activeElement?.id)
              .toBe("module-setting-scoring.groups.0.name");
            // Collapsed again, the error stays on the header.
            flushSync(() => itemToggle(doc, "Fleet navigation").click());
            expect(itemToggle(doc, "Fleet navigation").textContent).toContain("1 to fix");
            expect(
              itemToggle(doc, "Fleet navigation")
                .closest("[data-item-card]")!
                .hasAttribute("data-invalid"),
            ).toBe(true);
            openItem(doc, "Fleet navigation");
            name = doc.getElementById("module-setting-scoring.groups.0.name")!;
            const lifecycleTop = doc
              .querySelector("[data-module-settings-lifecycle]")!
              .getBoundingClientRect().top;
            expect(name.getBoundingClientRect().bottom).toBeLessThan(lifecycleTop);
            expect(
              doc
                .getElementById("module-setting-scoring.groups.0.name-error")!
                .getBoundingClientRect().bottom,
            ).toBeLessThan(lifecycleTop);
            await fixture.capture(`${width === 320 ? "mobile" : "desktop"}-${theme}-validation`);
            enter(doc, "module-setting-scoring.groups.0.name", "Fleet navigation revised");
            reject = null;
            flushSync(() => button(doc, "Save").click());
            await expect.poll(() => saves.length).toBe(1);
            const scoring = saves[0]!.values.scoring as {
              groups: Array<Record<string, unknown>>;
              compensationBenchmark: unknown;
              location?: unknown;
              queueThreshold?: unknown;
            };
            expect(scoring.groups[0]).toMatchObject({
              name: "Fleet navigation revised",
              keywords: ["LegacyCase"],
              tiers: [
                { points: 25, keywords: ["Navigation", "Harbor"] },
                { points: 15, keywords: ["Sailing"] },
              ],
            });
            expect(scoring.compensationBenchmark).toBe("12000000");
            expect(scoring.location).toBeUndefined();
            expect(scoring.queueThreshold).toBeUndefined();
            expect(saves[0]!.revision).toBe('"fixture-original"');
            await expect
              .poll(() => ui.stores.ui.getState().settingsNavigationProtected)
              .toBe(false);
            expect(doc.body.textContent).toContain("commit abcdef0");
            expect(doc.querySelector("[data-module-settings-lifecycle]")?.textContent).toContain(
              "commit abcdef0",
            );
            expect(doc.documentElement.scrollWidth).toBeLessThanOrEqual(width);

            enter(doc, "module-setting-queries", "Unsaved query in progress");
            expect(ui.stores.ui.getState().settingsNavigationProtected).toBe(true);
            flushSync(() => ui.stores.ui.getState().setSettingsTab("accounts"));
            expect(ui.stores.ui.getState().settingsTab).toBe("modules");
            expect(doc.body.textContent).toContain("Keep your unsaved changes?");
            flushSync(() => button(doc, "Keep editing").click());
            flushSync(() => button(doc, "Discard").click());
            expect((doc.getElementById("module-setting-queries") as HTMLInputElement).value).toBe(
              "",
            );

            // A resize remounts the pane/drawer body; the draft and its guard survive.
            enter(doc, "module-setting-scoring.groups.0.name", "Across the breakpoint");
            const resized = width === 320 ? 1440 : 320;
            iframe.style.width = `${resized}px`;
            await page.viewport(resized, 800);
            await commands.formViewport(resized, 800);
            await expect
              .poll(
                () =>
                  (
                    doc.getElementById(
                      "module-setting-scoring.groups.0.name",
                    ) as HTMLInputElement | null
                  )?.value,
              )
              .toBe("Across the breakpoint");
            expect(ui.stores.ui.getState().settingsNavigationProtected).toBe(true);
            reject = "conflict";
            flushSync(() => button(doc, "Save").click());
            await expect
              .poll(() => doc.querySelector('[aria-label="Review conflicting settings"]'))
              .not.toBeNull();
            expect(doc.querySelector("[data-module-settings-lifecycle]")?.textContent).toContain(
              "Settings changed elsewhere",
            );
            flushSync(() => button(doc, "Review").click());
            expect(doc.activeElement?.getAttribute("aria-label")).toBe(
              "Review conflicting settings",
            );
            await new Promise((resolve) => requestAnimationFrame(resolve));
            await fixture.capture(`${resized === 320 ? "mobile" : "desktop"}-${theme}-conflict`);
            const reviewed = button(doc, "Save reviewed settings");
            expect(reviewed.getAttribute("aria-disabled")).toBe("true");
            const radios = [
              ...doc.querySelectorAll<HTMLInputElement>('input[type="radio"][name^="conflict-"]'),
            ].filter((input) => input.parentElement?.textContent?.includes("Use yours"));
            expect(radios.length).toBeGreaterThan(0);
            for (const radio of radios) flushSync(() => radio.click());
            reject = null;
            flushSync(() => reviewed.click());
            await expect.poll(() => saves.length).toBe(2);
            expect(saves[1]!.revision).toBe('"fixture-remote"');
            expect(
              (saves[1]!.values.scoring as { groups: Array<{ name: string }> }).groups[0]!.name,
            ).toBe("Across the breakpoint");
          }
        } finally {
          await fixture.release(async () => {
            if (coldImport) await commands.moduleSettingsImportGate(fixture.owner, "stop");
            flushSync(() => react.unmount());
            ui.dispose();
          });
        }
      });
    }

test("jobs nested drafts preserve tiers through reorder, reject extra currency decimals and keep optional values absent", async () => {
  const fixture = await settingsFixture(320);
  const doc = fixture.doc;
  doc.body.style.margin = "0";
  const host = doc.createElement("div");
  host.style.width = "320px";
  doc.body.append(host);
  // Application preflight and theme variables belong only to this consumer.
  const style = doc.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  doc.head.append(style);
  const snapshot = structuredClone(snapshotFixture) as ModuleSettingsSnapshot;
  const store = createModuleSettingsSession();
  store.setState({ snapshot, draft: snapshot.overrides });
  function Fixture() {
    const session = useStore(store);
    return <SettingsFields snapshot={snapshot} session={session} store={store} />;
  }
  const react = createRoot(host);
  try {
    flushSync(() => react.render(<Fixture />));
    const original = savedDraft(store.getState());
    openItem(doc, "Navigation");
    enter(doc, "module-setting-scoring.groups.0.tiers.0.points", "24");
    const expected = structuredClone(original);
    (
      (expected.scoring as { groups: Array<Record<string, unknown>> }).groups[0]!.tiers as Array<{
        points: number;
      }>
    )[0]!.points = 24;
    expect(savedDraft(store.getState())).toEqual(expected);
    // An invalid amount remains editable; correcting it stores whole EUR cents.
    enter(doc, "module-setting-scoring.compensationBenchmark", "120000.001");
    expect(host.textContent).toContain("Use at most 2 decimals");
    expect(
      (doc.getElementById("module-setting-scoring.compensationBenchmark") as HTMLInputElement)
        .value,
    ).toBe("120000.001");
    enter(doc, "module-setting-scoring.compensationBenchmark", "120000.01");
    expect(host.textContent).not.toContain("Use at most 2 decimals");
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).compensationBenchmark,
    ).toBe(12000001);
    flushSync(() => button(doc, "Score location").click());
    // Turning the optional record on seeds each required leaf from its kind: a number starts at 1, tags start empty.
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).location,
      "Score location seeds a complete location record",
    ).toEqual({ weight: 1, preferred: [], excluded: [] });
    flushSync(() => button(doc, "Score location").click());
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).location,
    ).toBeUndefined();
    flushSync(() => button(doc, "One keyword list").click());
    enter(doc, "module-setting-scoring.groups.0.keywords", "Pending case");
    flushSync(() => button(doc, "Add group").click());
    itemAction(doc, "Navigation", "Move down");
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).groups[1],
    ).toMatchObject({ keywords: ["LegacyCase"] });
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).groups[1].tiers,
    ).toBeUndefined();
    expect(store.getState().pendingInputs["scoring.groups.1.keywords"]).toBe("Pending case");
    itemAction(doc, "Navigation", "Remove…");
    expect(host.textContent).toContain("Remove Navigation?");
    flushSync(() => button(doc, "Keep").click());
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).groups,
    ).toHaveLength(2);
    itemAction(doc, "Navigation", "Remove…");
    const removal = button(doc, "Remove");
    expect(removal.getAttribute("aria-disabled")).not.toBe("true");
    flushSync(() => removal.click());
    expect(
      (
        savedDraft(store.getState()).scoring as {
          groups: Array<Record<string, unknown>>;
          compensationBenchmark?: unknown;
          location?: unknown;
        }
      ).groups,
    ).toHaveLength(1);
    expect(Object.keys(store.getState().pendingInputs)).not.toContain("scoring.groups.1.keywords");
    expect(Object.keys(store.getState().variants)).not.toContain("scoring.groups.1");
  } finally {
    await fixture.release(() => flushSync(() => react.unmount()));
  }
});

// #3253: repeated editable records are item cards. Their errors show while
// collapsed, a refused Save opens them, and focus follows add, remove and a
// reseed that takes the focused record away. Expansion follows the record.
for (const width of [320, 1440])
  test(`${width}: editable items keep errors, focus and expansion with the record`, async () => {
    const fixture = await settingsFixture(width);
    const doc = fixture.doc;
    doc.body.style.margin = "0";
    const host = doc.createElement("div");
    host.style.width = `${width}px`;
    doc.body.append(host);
    const style = doc.createElement("style");
    style.textContent = await commands.formConsumerStyles();
    doc.head.append(style);
    const snapshot = structuredClone(snapshotFixture) as ModuleSettingsSnapshot;
    const store = createModuleSettingsSession();
    store.setState({ snapshot, draft: snapshot.overrides });
    function Fixture() {
      const session = useStore(store);
      return <SettingsFields snapshot={snapshot} session={session} store={store} />;
    }
    const react = createRoot(host);
    const status = () =>
      host.querySelector('[data-setting-path="scoring.groups"] [role="status"]')?.textContent;
    try {
      flushSync(() => react.render(<Fixture />));
      const navigation = itemToggle(doc, "Navigation");
      expect(navigation.getAttribute("aria-expanded"), "collapsed by default").toBe("false");
      expect(navigation.getAttribute("role")).toBe("button");
      expect(navigation.getBoundingClientRect().height, "44px header").toBeGreaterThanOrEqual(44);
      const menu = button(doc, "Actions for Navigation");
      expect(navigation.contains(menu), "the menu is a separate target").toBe(false);
      expect(
        menu.getBoundingClientRect().left - navigation.getBoundingClientRect().right,
        "8px between the targets",
      ).toBeGreaterThanOrEqual(8);

      // An error in a collapsed record shows on its header.
      flushSync(() =>
        store.setState({ localErrors: { "scoring.groups.0.name": "Name is required" } }),
      );
      expect(navigation.getAttribute("aria-expanded")).toBe("false");
      expect(navigation.textContent).toContain("1 to fix");
      expect(navigation.closest("[data-item-card]")!.hasAttribute("data-invalid")).toBe(true);
      // A refused Save's reveal opens it, exactly as ModulesTab applies it.
      flushSync(() => store.setState((s) => ({ openItems: revealInvalidItems(s) })));
      expect(navigation.getAttribute("aria-expanded")).toBe("true");
      expect(
        doc.getElementById("module-setting-scoring.groups.0.name")!.getAttribute("aria-invalid"),
      ).toBe("true");
      flushSync(() => store.setState({ localErrors: {} }));
      expect(navigation.textContent).not.toContain("to fix");

      // Add opens the new record and focuses its first field.
      flushSync(() => button(doc, "Add group").click());
      await expect.poll(() => doc.activeElement?.id).toBe("module-setting-scoring.groups.1.name");
      const added = itemToggle(doc, "Untitled scoring groups 2");
      expect(added.getAttribute("aria-expanded")).toBe("true");

      // Expansion follows the record when it moves; focus returns to its menu.
      // An untitled record is numbered by position, so it is renamed by the move.
      flushSync(() => navigation.click());
      itemAction(doc, "Untitled scoring groups 2", "Move up");
      expect(
        [...doc.querySelectorAll("[data-item-card-toggle] [title]")].map(
          (title) => title.textContent,
        ),
      ).toEqual(["Untitled scoring groups 1", "Navigation"]);
      expect(itemToggle(doc, "Untitled scoring groups 1").getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(itemToggle(doc, "Navigation").getAttribute("aria-expanded")).toBe("false");
      await expect
        .poll(() => doc.activeElement?.getAttribute("aria-label"))
        .toBe("Actions for Untitled scoring groups 1");

      // Remove keeps its inline confirmation, then hands focus to the next header.
      itemAction(doc, "Untitled scoring groups 1", "Remove…");
      expect(host.textContent).toContain("Remove Untitled scoring groups 1?");
      await expect.poll(() => doc.activeElement?.textContent).toBe("Keep");
      flushSync(() => button(doc, "Remove").click());
      await expect.poll(() => doc.activeElement).toBe(itemToggle(doc, "Navigation"));
      expect(status()).toBe("Removed Untitled scoring groups 1.");
      // Expansion survived the removal with its record: Navigation stays closed.
      expect(itemToggle(doc, "Navigation").getAttribute("aria-expanded")).toBe("false");

      // A reseed that takes the focused record away returns focus to the list heading.
      flushSync(() =>
        store.setState((s) => ({
          draft: {
            ...s.draft,
            scoring: { ...(s.draft.scoring as Record<string, unknown>), groups: [] },
          },
        })),
      );
      await expect.poll(() => doc.activeElement?.id).toBe("module-setting-scoring.groups-label");
      expect(status()).toBe("Scoring groups changed: 0 items.");
      // With nothing left, a removal's fallback is Add; here Add is still reachable.
      expect(button(doc, "Add group")).toBeTruthy();
      await fixture.capture(`items-${width === 320 ? "mobile" : "desktop"}-empty`);
    } finally {
      await fixture.release(() => flushSync(() => react.unmount()));
    }
  });

test("modules show loading, retry and empty states, and separate migration, dormancy and declared actions", async () => {
  const fixture = await settingsFixture(320);
  const doc = fixture.doc;
  doc.documentElement.dataset.theme = "dark";
  doc.body.style.margin = "0";
  const host = doc.createElement("div");
  doc.body.append(host);
  const style = doc.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  doc.head.append(style);
  const scoring = structuredClone(snapshotFixture.overrides.scoring);
  let snapshot = structuredClone(snapshotFixture) as ModuleSettingsSnapshot & {
    values: Record<string, unknown>;
    inherited: Record<string, unknown>;
  };
  delete snapshot.overrides.scoring;
  delete snapshot.values.scoring;
  delete snapshot.inherited.scoring;
  let list: "waiting" | "error" | "empty" | "ready" = "waiting";
  let releaseList!: () => void;
  const waiting = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let holdAction = false;
  let releaseAction!: () => void;
  const actionWait = new Promise<void>((resolve) => {
    releaseAction = resolve;
  });
  const operations: Array<{ path: string; revision: string | null }> = [];
  const ui = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(url, "http://fixture.example").pathname;
      if (path.endsWith("/modules")) {
        if (list === "waiting") {
          await waiting;
          return Response.json({ error: "Try the connection again" }, { status: 500 });
        }
        if (list === "error")
          return Response.json({ error: "Try the connection again" }, { status: 500 });
        return Response.json({
          enabled:
            list === "empty"
              ? []
              : [{ name: "jobs", key: snapshot.key, settings: true, state: snapshot.state }],
          available: [],
        });
      }
      if (path.endsWith("/migration/preview"))
        return Response.json({
          module: "jobs",
          revision: '"migration-preview"',
          source: "career/criteria.md",
          original: scoring,
          values: { scoring },
          moved: scoring,
          summary: "1 group and 2 tiers carried over; parsed rules are identical.",
          parserEquivalent: true,
          warnings: ["Unknown scoring keys stay in the criteria document."],
        });
      if (init?.method === "POST") {
        operations.push({ path, revision: new Headers(init.headers).get("If-Match") });
        if (path.endsWith("/migration")) {
          snapshot = {
            ...snapshot,
            values: { ...snapshot.values, scoring },
            overrides: { ...snapshot.overrides, scoring },
            revision: '"migrated"',
            changed: true,
            commit: "abcdef01",
          };
          return Response.json(snapshot);
        }
        if (path.endsWith("/state")) {
          const state = JSON.parse(String(init.body)).state;
          snapshot = { ...snapshot, state, revision: '"after-state"' };
          return Response.json({
            module: "jobs",
            state,
            context: { left: ["jobs-search"], entered: [] },
          });
        }
        if (path.includes("/actions/")) {
          if (holdAction) await actionWait;
          return Response.json({ updated: 3 });
        }
      }
      return Response.json(snapshot);
    },
  });
  const react = createRoot(host);
  try {
    ui.stores.ui.getState().openSettings("modules");
    flushSync(() =>
      react.render(
        <BrainUiProvider root={ui}>
          <Shell />
        </BrainUiProvider>,
      ),
    );
    expect(ui.stores.ui.getState().settingsTab).toBe("modules");
    expect(button(doc, "Modules").getAttribute("aria-selected")).toBe("true");
    await import("../../../ui-react/src/components/settings/modules-tab.js");
    await expect.poll(() => host.querySelector('[aria-label="Loading modules"]')).not.toBeNull();
    await fixture.capture("mobile-dark-loading");
    releaseList();
    await expect.poll(() => host.textContent).toContain("Try the connection again");
    list = "empty";
    flushSync(() => button(doc, "Retry").click());
    await expect.poll(() => host.textContent).toContain("No modules are configured");
    await fixture.capture("mobile-dark-empty");
    list = "ready";
    flushSync(() => ui.stores.ui.getState().setSettingsPanelOpen(false));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    flushSync(() => ui.stores.ui.getState().setSettingsPanelOpen(true));
    await expect.poll(() => host.textContent).toContain("Configure Jobs");
    flushSync(() => button(doc, "Configure Jobs").click());
    await expect.poll(() => host.textContent).toContain("Preview migration");
    flushSync(() => button(doc, "Preview migration").click());
    await expect.poll(() => host.querySelector('[aria-label="Migration preview"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Migration preview"]')?.textContent).toContain(
      "Navigation",
    );
    expect(host.textContent).toContain("1 group and 2 tiers carried over");
    // A read-only preview item has no actions menu and still opens.
    expect(doc.querySelector('[aria-label="Migration preview"] [aria-haspopup="menu"]')).toBeNull();
    openItem(doc, "Navigation");
    const readonlyName = doc.getElementById(
      "module-setting-scoring.groups.0.name",
    ) as HTMLInputElement;
    expect(readonlyName.disabled).toBe(true);
    await fixture.capture("mobile-dark-migration");
    flushSync(() => button(doc, "Move scoring rules").click());
    await expect.poll(() => host.textContent).toContain("commit abcdef0");
    expect(operations).toEqual([
      { path: "/api/modules/jobs/migration", revision: '"migration-preview"' },
    ]);
    openItem(doc, "Navigation");
    enter(doc, "module-setting-scoring.groups.0.name", "Unsaved voyage");
    expect(button(doc, "Make dormant").getAttribute("aria-disabled")).toBe("true");
    expect(button(doc, "Rescore now").getAttribute("aria-disabled")).toBe("true");
    flushSync(() => button(doc, "Discard").click());
    flushSync(() => button(doc, "Make dormant").click());
    expect(host.textContent).toContain("Make Jobs dormant?");
    const editor = doc.querySelector<HTMLElement>("[data-module-settings-editor]")!;
    editor.scrollTop = editor.scrollHeight;
    await fixture.capture("mobile-dark-state-confirmation");
    flushSync(() => button(doc, "Confirm").click());
    await expect.poll(() => host.textContent).toContain("Jobs is dormant");
    expect(button(doc, "Rescore now").getAttribute("aria-disabled")).toBe("true");
    openItem(doc, "Navigation");
    expect(
      (doc.getElementById("module-setting-scoring.groups.0.name") as HTMLInputElement).value,
    ).toBe("Navigation");
    flushSync(() => button(doc, "Activate module").click());
    flushSync(() => button(doc, "Confirm").click());
    await expect.poll(() => host.textContent).toContain("Jobs is active");
    holdAction = true;
    flushSync(() => button(doc, "Rescore now").click());
    expect(host.textContent).toContain("Rescore all jobs");
    flushSync(() => button(doc, "Confirm").click());
    await expect.poll(() => ui.stores.ui.getState().settingsNavigationProtected).toBe(true);
    flushSync(() => ui.stores.ui.getState().closeAllPanels());
    expect(ui.stores.ui.getState().settingsPanelOpen).toBe(true);
    expect(host.textContent).toContain("Wait for this operation");
    releaseAction();
    await expect.poll(() => host.textContent).toContain('Action finished: {"updated":3}');
    expect(operations.map((op) => op.path)).toEqual([
      "/api/modules/jobs/migration",
      "/api/modules/jobs/state",
      "/api/modules/jobs/state",
      "/api/modules/jobs/actions/rescore",
    ]);
    expect(
      host.scrollWidth,
      [...host.querySelectorAll<HTMLElement>("*")]
        .filter((el) => el.getBoundingClientRect().right > host.getBoundingClientRect().right + 1)
        .map((el) => `${el.tagName} ${el.getAttribute("aria-label") ?? el.className}`)
        .join("\n"),
    ).toBeLessThanOrEqual(320);
  } finally {
    await fixture.release(() => {
      releaseAction();
      releaseList();
      flushSync(() => react.unmount());
      ui.dispose();
    });
  }
});

test("module settings capture and import gate refuse a page that still holds another case's fixture", async () => {
  const fixture = await settingsFixture(320);
  const leaked = document.createElement("iframe");
  leaked.dataset.moduleSettings = "fixture-leaked";
  // A command that accepts the wrong owner may wait for an element or gate forever; bound it so the refusal assertion fails instead.
  const refused = (command: Promise<unknown>) =>
    Promise.race([
      command,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("The command did not refuse within 2000 ms")), 2000),
      ),
    ]);
  try {
    await expect(
      refused(commands.moduleSettingsScreenshot("fixture-leaked", "ownership-control")),
    ).rejects.toThrow(
      `Module settings capture ownership-control belongs to fixture-leaked, but the page holds fixtures [${fixture.owner}]`,
    );
    document.body.append(leaked);
    await expect(refused(fixture.capture("ownership-control"))).rejects.toThrow(
      `Module settings capture ownership-control belongs to ${fixture.owner}, but the page holds fixtures [${fixture.owner}, fixture-leaked]`,
    );
    await commands.moduleSettingsImportGate(fixture.owner, "hold");
    for (const action of ["arrived", "release", "stop"] as const) {
      await expect(
        refused(commands.moduleSettingsImportGate("fixture-leaked", action)),
      ).rejects.toThrow(`Module import gate belongs to ${fixture.owner}, not fixture-leaked`);
    }
  } finally {
    await fixture.release(async () => {
      await commands.moduleSettingsImportGate(fixture.owner, "stop");
      leaked.remove();
    });
  }
});

// A real Vitest timeout: the rejected case's callback keeps running, captures
// and cleans up while the runner drains its test-finished hook. The next case
// must neither start beside it nor see its iframe.
const overlap: string[] = [];
const moduleFixtures = () =>
  [...document.querySelectorAll("iframe[data-module-settings]")]
    .map((iframe) => iframe.getAttribute("data-module-settings"))
    .join(", ");
let timedOutOwner = "";
test.fails(
  "module settings overlap control: a timed-out case keeps its fixture through its own cleanup",
  { timeout: 1000 },
  async ({ signal }) => {
    const timedOut = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => {
        overlap.push(`${timedOutOwner} timed out`);
        resolve();
      }),
    );
    // Registered before the fixture, so it runs after the fixture's drain and before test.fails clears the errors.
    onTestFinished(({ task }) => {
      overlap.push(
        `${timedOutOwner} finished: ${(task.result?.errors ?? []).map((error) => error.message.split("\n")[0]).join(" | ")}`,
      );
    });
    const fixture = await settingsFixture(320);
    timedOutOwner = fixture.owner;
    overlap.push(`${fixture.owner} acquired [${moduleFixtures()}]`);
    try {
      await timedOut;
      // Continue once the runner is draining, or after a bound far beyond any failure screenshot when nothing drains.
      await Promise.race([
        fixture.drainStarted,
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      overlap.push(`${fixture.owner} continued [${moduleFixtures()}]`);
      await fixture.capture("overlap-prior");
      overlap.push(`${fixture.owner} captured`);
    } finally {
      await fixture.release(() => {
        overlap.push(`${fixture.owner} cleaning up`);
      });
    }
  },
);
test("module settings overlap control: the next case acquires only after that cleanup", async () => {
  const fixture = await settingsFixture(1440).catch((error: Error) => {
    overlap.push(`next case refused: ${error.message}`);
    return null;
  });
  try {
    if (fixture) {
      overlap.push(`${fixture.owner} acquired [${moduleFixtures()}]`);
      await fixture.capture("overlap-next");
      overlap.push(`${fixture.owner} captured`);
    }
    const prior = timedOutOwner;
    const next = `fixture-${Number(prior.slice("fixture-".length)) + 1}`;
    expect(overlap, "fixture ownership order").toEqual([
      `${prior} acquired [${prior}]`,
      `${prior} timed out`,
      `${prior} continued [${prior}]`,
      `${prior} captured`,
      `${prior} cleaning up`,
      `${prior} finished: Test timed out in 1000ms.`,
      `${next} acquired [${next}]`,
      `${next} captured`,
    ]);
  } finally {
    await fixture?.release(() => {});
  }
});
