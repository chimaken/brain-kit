/// <reference types="@vitest/browser-playwright" />
import { afterAll, afterEach, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { ShareMenu } from "../../src/components/share/share-menu.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { OneTimeAgentCredentialDialog } from "../../src/components/settings/one-time-agent-credential.js";
import { ZoomViewer } from "../../src/components/viewer/zoom-viewer.js";
import { CONTROL_RING, ROW_RING, ring } from "../../../ui-kit/stories/_stage.js";
import { batch3Controls, mountBatch3Control } from "./overlay-stacking-controls.js";
import { heldRootTabLocks } from "./root-tab-locks.js";

// Actual migrated components and shell; only transports and host data are fixtures.
class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    FixtureSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown) {
    flushSync(() => this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
  }
}
/**
 * A mask request only ever arrives from a connected host, and the editor
 * closes only once its reply went out (#5421): open the page's socket and
 * say hello before the mask opens, so Escape's cancel can be sent.
 */
function connectHost() {
  const socket = FixtureSocket.last!;
  socket.open();
  socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: {} });
  return socket;
}
const maskCancels = (socket: FixtureSocket) =>
  socket.sent
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((frame) => frame.type === "mask_error" && frame.code === "cancelled");
const credential = {
  id: "eumaeus",
  label: "Eumaeus",
  cookie: "odysseus-fixture-cookie",
  expiresAt: Date.UTC(2026, 6, 19),
};
let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
afterEach(() => vi.unstubAllGlobals());
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Retain real opening effects before the native click's round trip can outlast them. */
function captureOpeningAnimations(root: HTMLElement, selector: string) {
  let captured: Animation[] = [];
  const observer = new MutationObserver(() => {
    const panel = root.querySelector<HTMLElement>(selector);
    if (!panel) return;
    // Reading forces the inserted panel's CSS effects into existence. Pause
    // in this commit's microtask, before yielding to the driver or another frame.
    captured = panel.getAnimations({ subtree: true });
    for (const animation of captured) animation.pause();
    observer.disconnect();
  });
  observer.observe(root, { childList: true, subtree: true });
  return { take: () => captured, stop: () => observer.disconnect() };
}

async function mount(ctx: TestContext, width = 390) {
  const viewport = { width: innerWidth, height: innerHeight };
  const theme = document.documentElement.dataset.theme;
  const outer = await commands.formViewport(width, 800);
  await page.viewport(width, 800);
  vi.stubGlobal("WebSocket", FixtureSocket);
  const writes: string[] = [];
  const ui = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      if (init?.method === "POST" && path.endsWith("/auth/principals")) {
        writes.push(path);
        return Response.json(credential);
      }
      if (path.endsWith("/agent-policy"))
        return Response.json({
          path: "context/policies/governance.md",
          hash: null,
          source: "default",
          errors: [],
          warnings: [],
          profiles: { interactive: "governed", voice: "strict" },
          protectedPaths: [],
          workerLimits: null,
        });
      return Response.json({
        entries: [],
        sessions: [],
        principals: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        live: [],
        history: [],
        intents: [],
      });
    },
  });
  ui.stores.ui.getState().setTheme("dark");
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0";
  document.body.append(host);
  function Scene() {
    const [zoom, setZoom] = useState(false);
    return (
      <AppShell>
        <ChatPage />
        <button data-test-zoom="" onClick={() => setZoom(true)}>
          View Ithaca route
        </button>
        <button
          data-test-mask=""
          onClick={() =>
            ui.stores.mask
              .getState()
              .open({ requestId: "raft-mask", imagePath: "raft.png", turnId: "raft-turn" })
          }
        >
          Mark raft
        </button>
        <button
          data-test-subagent=""
          onClick={() => ui.stores.ui.getState().pushSubagentView("rigging")}
        >
          Inspect rigging
        </button>
        {zoom && (
          <ZoomViewer
            label="Ithaca route"
            onClose={() => setZoom(false)}
            actions={
              <ShareMenu
                title="Share route"
                options={[{ id: "copy", label: "Copy route", run: async () => true }]}
              />
            }
          >
            <svg width="200" height="100">
              <text x="10" y="50">
                Troy → Ithaca
              </text>
            </svg>
          </ZoomViewer>
        )}
      </AppShell>
    );
  }
  const renderer = createRoot(host);
  ctx.onTestFinished(async () => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    localStorage.removeItem("brain-ui:notice-client");
    document.documentElement.dataset.theme = theme;
    await page.viewport(viewport.width, viewport.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <Scene />
      </BrainUiProvider>,
    ),
  );
  await frame();
  const tab = (name: string) =>
    [...host.querySelectorAll<HTMLElement>('nav[aria-label="Primary"] [role="tab"]')].find(
      (el) => el.textContent?.trim() === name,
    )!;
  const overlay = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  return { host, ui, writes, tab, overlay };
}

async function trap(dialog: HTMLElement) {
  expect(dialog.contains(document.activeElement), "focus enters migrated overlay").toBe(true);
  const stops = [
    ...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]'),
  ].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.matches(':disabled, [aria-disabled="true"]') &&
      el.getClientRects().length > 0,
  );
  expect(stops.length, "real nonempty focus stops").toBeGreaterThan(1);
  stops.at(-1)!.focus();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement, "forward wrap inside migrated overlay").toBe(stops[0]);
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(document.activeElement, "backward wrap inside migrated overlay").toBe(stops.at(-1));
  for (let i = 0; i < stops.length + 2; i++) {
    await userEvent.keyboard("{Tab}");
    expect(dialog.contains(document.activeElement), "Tab stays inside migrated overlay").toBe(true);
  }
}

async function maskReady(dialog: HTMLElement) {
  const image = dialog.querySelector<HTMLImageElement>("img")!;
  await expect
    .poll(() => image.complete && image.naturalWidth === 100 && image.naturalHeight === 60, {
      message: "native raft image is loaded",
    })
    .toBe(true);
  const useArea = dialog.querySelector<HTMLElement>("[data-bk-button]")!;
  // The image load enables this last focus stop in a React commit. Taking
  // trap's snapshot before that commit makes Brush look like the last stop.
  await expect
    .poll(() => useArea.tabIndex, { message: "Use this area joins the focus stops" })
    .toBe(0);
  expect(useArea.getAttribute("aria-disabled"), "loaded mask control is enabled").not.toBe("true");
}

test("Files → More: native sheet wins, Escape closes only the topmost and returns each opener", async (ctx) => {
  // Mutation: restore focus synchronously in Overlay cleanup; Files opener assertion fails.
  const s = await mount(ctx, 320);
  s.tab("Files").focus();
  await userEvent.click(s.tab("Files"));
  const files = s.overlay('[data-panel="Files"]');
  expect(files.contains(document.activeElement), "focus enters Files").toBe(true);
  const moreTab = s.tab("More");
  moreTab.focus();
  await userEvent.click(moreTab);
  const more = s.overlay('[data-overlay-site="more"]');
  expect(more.closest("[inert]"), "late More dialog itself stays live").toBeNull();
  expect(more.matches("dialog:modal"), "More is a native sheet above Files").toBe(true);
  await trap(more);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(s.host.querySelector('[data-overlay-site="more"]'), "only More closed").toBeNull();
  expect(s.ui.stores.ui.getState().filePanelOpen, "Files stays open under More").toBe(true);
  expect(document.activeElement, "More opener returned").toBe(moreTab);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(s.host.querySelector('[data-panel="Files"]'), "second Escape closes Files").toBeNull();
  expect(document.activeElement, "Files opener returned").toBe(s.tab("Files"));
});

for (const width of [390, 800])
  test(`${width}: destination panel keeps navigation live by hit and Tab`, async (ctx) => {
    // Mutation: remove data-bk-keep-live from nav; navigation hit assertion fails.
    const s = await mount(ctx, width);
    const navigation =
      width < 480
        ? s.tab("Sessions").closest("nav")!
        : s.host.querySelector<HTMLElement>("nav[data-bk-keep-live].tablet\\:flex")!;
    const opener =
      width < 480
        ? s.tab("Sessions")
        : navigation.querySelector<HTMLElement>('[role="tab"][aria-label^="Sessions"]')!;
    expect(opener, "live Sessions opener exists").not.toBeNull();
    opener.focus();
    await userEvent.click(opener);
    const panel = s.overlay('[data-panel="Sessions"]');
    expect(panel.contains(document.activeElement), "focus enters destination").toBe(true);
    const box = opener.getBoundingClientRect();
    expect(
      opener.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
      "navigation remains hit-testable",
    ).toBe(true);
    let reached = false;
    for (let i = 0; i < 25; i++) {
      await userEvent.keyboard("{Tab}");
      if (navigation.contains(document.activeElement)) {
        reached = true;
        break;
      }
    }
    expect(reached, "Tab reaches live navigation from panel").toBe(true);
    expect(
      s.host.querySelector("[data-composer]")?.closest("[inert]"),
      "content is inert",
    ).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await frame();
    expect(document.activeElement, "destination opener returned").toBe(opener);
  });

test("Search act panel traps focus and covers the phone bar", async (ctx) => {
  // Mutation: set SlidePanel modal=false for acts; native panel assertion fails.
  const s = await mount(ctx);
  const opener =
    s.host.querySelector<HTMLElement>('[data-bk-button][aria-label="Search the brain"]') ??
    [...s.host.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
      el.textContent?.includes("Search…"),
    )!;
  expect(opener, "real Search opener").toBeTruthy();
  opener.focus();
  await userEvent.click(opener);
  const search = s.overlay('[data-panel="Search"]');
  expect(search.matches("dialog:modal"), "Search is modal").toBe(true);
  await trap(search);
  const box = s.tab("More").getBoundingClientRect();
  expect(
    s.tab("More").contains(document.elementFromPoint(box.x + 10, box.y + 10)),
    "Search makes bar inert",
  ).toBe(false);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(document.activeElement, "Search opener returned").toBe(opener);
});

test("Settings mint: credential stays above the drawer, requires acknowledgement, and returns into Settings", async (ctx) => {
  // Mutation: remove the credential saved-acknowledgement guard; disabled Done assertion fails.
  const s = await mount(ctx, 800);
  flushSync(() => {
    s.ui.stores.ui.getState().setSettingsTab("devices");
    s.ui.stores.ui.getState().openPanel("settings");
  });
  // Opening starts the lazy load; retain the poll for the resulting React DOM.
  await import("../../src/components/settings/devices-agents-tab.js");
  await expect.poll(() => s.host.querySelector("#agent-label")).not.toBeNull();
  await userEvent.fill(s.host.querySelector<HTMLInputElement>("#agent-label")!, "Eumaeus");
  const mint = [...s.host.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (el) => el.textContent === "Create agent credential",
  )!;
  mint.focus();
  await userEvent.click(mint);
  await expect.poll(() => s.host.querySelector('[role="alertdialog"]')).not.toBeNull();
  const dialog = s.overlay('[role="alertdialog"]');
  expect(s.writes, "actual mint request").toEqual(["/api/auth/principals"]);
  expect(dialog.closest("[inert]"), "late credential dialog itself stays live").toBeNull();
  expect(dialog.matches("dialog:modal"), "credential in top layer").toBe(true);
  expect(document.activeElement?.textContent, "credential initially focuses Copy").toBe(
    "Copy credential",
  );
  await trap(dialog);
  const done = page.getByRole("button", { name: "Done", exact: true }).element() as HTMLElement;
  expect(done.getAttribute("aria-disabled"), "Done requires saved acknowledgement").toBe("true");
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(
    dialog.isConnected && dialog.matches(":modal"),
    "locked Escape keeps credential open",
  ).toBe(true);
  await userEvent.click(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await userEvent.click(done);
  await frame();
  expect(s.host.querySelector('[role="alertdialog"]')).toBeNull();
  expect(s.ui.stores.ui.getState().settingsPanelOpen, "Settings remains open").toBe(true);
  expect(
    s.overlay('[data-panel="Settings"]').contains(document.activeElement),
    "focus returns into Settings",
  ).toBe(true);
});

test("credential arriving over More wins the top layer; Cmd-K cannot cover it", async (ctx) => {
  // Mutation: delete palette openModal guard; palette exclusion assertion fails.
  const s = await mount(ctx, 800);
  // More is phone-only; resize first, then use a real tap. Afterwards the width
  // permits Cmd-K, so the guard (not the phone-width restriction) is exercised.
  await page.viewport(390, 800);
  await commands.formViewport(390, 800);
  await frame();
  s.tab("More").focus();
  await userEvent.click(s.tab("More"));
  const more = s.overlay('[data-overlay-site="more"]');
  await page.viewport(800, 800);
  await commands.formViewport(800, 800);
  await frame();
  expect(more.matches(":modal"), "sheet remains visible across width change").toBe(true);
  await s.ui.stores.principal.getState().mintAgent("Eumaeus", 7);
  await frame();
  const dialog = s.overlay('[role="alertdialog"]');
  await trap(dialog);
  const copy = page.getByRole("button", { name: "Copy credential", exact: true }).element();
  const box = copy.getBoundingClientRect();
  expect(
    copy.contains(document.elementFromPoint(box.x + 5, box.y + 5)),
    "credential paints over sheet",
  ).toBe(true);
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await frame();
  expect(s.ui.stores.ui.getState().paletteOpen, "palette excluded by existing modal").toBe(false);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(dialog.matches(":modal"), "credential ignores Escape").toBe(true);
  await userEvent.click(dialog.querySelector("input")!);
  await userEvent.click(page.getByRole("button", { name: "Done", exact: true }));
  await frame();
  expect(more.matches(":modal"), "sheet stays open after credential").toBe(true);
  expect(more.contains(document.activeElement), "focus returns to sheet").toBe(true);
});

test("palette respects width, traps focus, returns on dismiss and hands actions focus after closing", async (ctx) => {
  // Mutation: omit the deferred palette action; Search opening assertion fails.
  const s = await mount(ctx, 390);
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await frame();
  expect(s.host.querySelector("[data-palette]"), "no hidden modal below 480").toBeNull();
  await page.viewport(900, 800);
  await commands.formViewport(900, 800);
  await frame();
  const opener = s.host.querySelector<HTMLElement>("button[data-test-zoom]")!;
  opener.focus();
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await frame();
  const palette = s.overlay("[data-palette]");
  expect(document.activeElement, "palette query initially focused").toBe(
    palette.querySelector("input"),
  );
  await trap(palette);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(document.activeElement, "palette dismiss returns opener").toBe(opener);
  await userEvent.keyboard("{Meta>}k{/Meta}");
  await frame();
  await userEvent.fill(s.overlay("[data-palette]").querySelector("input")!, "Search the brain");
  await userEvent.keyboard("{Enter}");
  await frame();
  expect(s.host.querySelector("[data-palette]"), "run closes palette").toBeNull();
  expect(
    s.host.querySelector('[data-panel="Search"]'),
    "deferred action opens Search",
  ).not.toBeNull();
  expect(
    s.overlay('[data-panel="Search"]').contains(document.activeElement),
    "action focuses new Search after close",
  ).toBe(true);
});

for (const site of ["zoom", "mask"] as const)
  test(`${site} fullscreen has a name, traps, closes with Escape and returns focus`, async (ctx) => {
    // Mutation: make the site's onClose a no-op; Escape dismissal assertion fails.
    const s = await mount(ctx);
    const socket = site === "mask" ? connectHost() : undefined;
    if (site === "mask") {
      await commands.overlayImageFixture(true);
      ctx.onTestFinished(() => commands.overlayImageFixture(false));
    }
    const opener = s.host.querySelector<HTMLElement>(`[data-test-${site}]`)!;
    opener.focus();
    await userEvent.click(opener);
    await frame();
    const dialog = s.overlay('[data-bk-overlay="fullscreen"]');
    const name =
      dialog.getAttribute("aria-label") ??
      document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent;
    expect(name?.trim(), "fullscreen resolves a nonempty accessible name").toBe(
      site === "zoom" ? "Ithaca route" : "Mark the area to change",
    );
    if (site === "mask") await maskReady(dialog);
    await trap(dialog);
    if (site === "zoom") {
      const controls = [...dialog.querySelectorAll("button")];
      expect(controls.length, "all zoom controls including Share are covered").toBe(5);
      for (const control of controls) {
        expect(
          control.getAttribute("aria-label"),
          "toolbar control has an accessible name",
        ).toBeTruthy();
        expect(
          control.getBoundingClientRect().width,
          "toolbar target width",
        ).toBeGreaterThanOrEqual(44);
        expect(
          control.getBoundingClientRect().height,
          "toolbar target height",
        ).toBeGreaterThanOrEqual(44);
      }
    }
    if (site === "mask")
      expect(dialog.dataset.theme, "photograph controls pin dark theme").toBe("dark");
    await userEvent.keyboard("{Escape}");
    await frame();
    expect(
      document.querySelector('[data-bk-overlay="fullscreen"]'),
      "Escape dismisses fullscreen",
    ).toBeNull();
    expect(document.activeElement, "fullscreen opener returned").toBe(opener);
    if (socket)
      expect(maskCancels(socket), "Escape sends the mask's cancel with its own turn").toEqual([
        expect.objectContaining({ requestId: "raft-mask", turnId: "raft-turn" }),
      ]);
  });

test("mask fullscreen wraps before and after the native image enables its last control", async (ctx) => {
  const s = await mount(ctx);
  const socket = connectHost();
  await commands.overlayImageFixture(true, true);
  ctx.onTestFinished(() => commands.overlayImageFixture(false));
  const opener = s.host.querySelector<HTMLElement>("[data-test-mask]")!;
  opener.focus();
  await userEvent.click(opener);
  await frame();
  const dialog = s.overlay('[data-bk-overlay="fullscreen"]');
  const useArea = dialog.querySelector<HTMLElement>("[data-bk-button]")!;
  const brush = dialog.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect(
    dialog.querySelector<HTMLImageElement>("img")!.complete,
    "native response remains held",
  ).toBe(false);
  expect(useArea.tabIndex, "loading control is outside the focus stops").toBe(-1);
  expect(useArea.getAttribute("aria-disabled"), "loading control is disabled").toBe("true");
  await trap(dialog);
  await commands.overlayImageRelease();
  await maskReady(dialog);
  brush.focus();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement, "newly enabled control follows Brush instead of wrapping").toBe(
    useArea,
  );
  await trap(dialog);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(dialog.isConnected, "Escape dismisses loaded mask").toBe(false);
  expect(document.activeElement, "loaded mask returns its opener").toBe(opener);
  expect(maskCancels(socket), "loaded mask's Escape sends one cancel").toHaveLength(1);
});

test("subagent Escape pops one level without remounting and focuses the new Back button", async (ctx) => {
  // Mutation: close the whole stack on Escape; one-level stack assertion fails.
  const s = await mount(ctx);
  const opener = s.host.querySelector<HTMLElement>("[data-test-subagent]")!;
  opener.focus();
  await userEvent.click(opener);
  await frame();
  const dialog = s.overlay('[data-bk-overlay="fullscreen"]');
  flushSync(() => s.ui.stores.ui.getState().pushSubagentView("sail"));
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(s.ui.stores.ui.getState().subagentStack, "Escape pops one level").toEqual(["rigging"]);
  expect(s.overlay('[data-bk-overlay="fullscreen"]'), "same overlay remains mounted").toBe(dialog);
  expect(document.activeElement, "new level Back focused").toBe(
    dialog.querySelector('[aria-label="Back"]'),
  );
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(document.activeElement, "level-one opener returned").toBe(opener);
});

for (const destination of ["files", "settings"] as const)
  test(`${destination} pane: Escape respects inner prevention and modal stacking`, async (ctx) => {
    // Mutations: delete the pane listener, ignore defaultPrevented, or ignore openModal.
    // The guards below are dispatched as synthetic (untrusted) Escapes, which
    // never raise a close request: they are the keydown fallback's guards, so
    // the test runs where that fallback is the path, without CloseWatcher
    // (#2577). The watcher path's guards are in close-requests.pointer.tsx.
    const closeWatcher = Object.getOwnPropertyDescriptor(window, "CloseWatcher");
    Reflect.deleteProperty(window, "CloseWatcher");
    ctx.onTestFinished(() => {
      if (closeWatcher) Object.defineProperty(window, "CloseWatcher", closeWatcher);
    });
    const s = await mount(ctx, 1280);
    flushSync(() => {
      if (destination === "settings") s.ui.stores.ui.getState().setSettingsTab("appearance");
      s.ui.stores.ui.getState().openPanel(destination);
    });
    await frame();
    const title = destination === "files" ? "Files" : "Settings";
    const pane = () => s.host.querySelector<HTMLElement>(`section[aria-label="${title}"]`);
    expect(pane(), "pane is open").not.toBeNull();
    const prevented = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    prevented.preventDefault();
    document.dispatchEvent(prevented);
    await frame();
    expect(pane(), "inner prevented Escape keeps pane open").not.toBeNull();
    if (destination === "settings") {
      flushSync(() => s.ui.stores.principal.setState({ mintPending: true }));
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await frame();
      expect(pane(), "protected Settings pane keeps Escape inert").not.toBeNull();
      flushSync(() => s.ui.stores.principal.setState({ mintPending: false }));
    }
    flushSync(() => s.ui.stores.ui.getState().setPaletteOpen(true));
    await frame();
    const palette = s.overlay('[aria-label="Command palette"]');
    expect(palette.closest("[inert]"), "late palette dialog itself stays live").toBeNull();
    // A document-targeted Escape cannot bypass the modal; real focus Escape closes it.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await frame();
    expect(pane(), "document Escape under modal keeps pane open").not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await frame();
    expect(
      s.host.querySelector('[aria-label="Command palette"]'),
      "Escape closes palette only",
    ).toBeNull();
    expect(pane(), "pane stays open after modal Escape").not.toBeNull();
    pane()!.focus();
    await userEvent.keyboard("{Escape}");
    await frame();
    expect(pane(), "Escape closes desktop pane").toBeNull();
  });

test("late palette over a destination drawer remains live and closes before the drawer", async (ctx) => {
  // Mutation: let the destination inert walker mark the newly inserted modal itself.
  const s = await mount(ctx, 800);
  flushSync(() => {
    s.ui.stores.ui.getState().setSettingsTab("devices");
    s.ui.stores.ui.getState().openPanel("settings");
  });
  await frame();
  await expect
    .poll(() => s.host.querySelector("#agent-label"), {
      message: "Settings fixture finishes before palette",
    })
    .not.toBeNull();
  const drawer = s.overlay('[data-panel="Settings"]');
  expect(
    drawer.matches('section[data-bk-overlay="panel"]'),
    "destination drawer is non-modal",
  ).toBe(true);
  expect(
    s.host.querySelector("[data-composer]")?.closest("[inert]"),
    "destination walker has marked background content",
  ).not.toBeNull();
  const opener = drawer.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
  expect(opener, "selected Settings tab exists before palette").not.toBeNull();
  opener.focus();
  flushSync(() => s.ui.stores.ui.getState().setPaletteOpen(true));
  await frame();
  const palette = s.overlay('[aria-label="Command palette"]');
  expect(
    palette.closest("[inert]"),
    "late palette above destination drawer itself stays live",
  ).toBeNull();
  expect(palette.matches("dialog:modal"), "palette above drawer is native modal").toBe(true);
  await trap(palette);
  await userEvent.keyboard("{Escape}");
  await frame();
  expect(
    s.host.querySelector('[aria-label="Command palette"]'),
    "Escape dismisses palette above drawer",
  ).toBeNull();
  expect(drawer.isConnected, "destination drawer survives palette Escape").toBe(true);
  expect(document.activeElement, "palette returns to the drawer opener").toBe(opener);
});

test("credential focus fallback finds Settings outside its own parent", async (ctx) => {
  // Mutation: scope the fallback query to dialog.parentElement.
  const viewport = { width: innerWidth, height: innerHeight };
  const outer = await commands.formViewport(1280, 800);
  await page.viewport(1280, 800);
  const ui = createBrainUiRoot({
    storage: null,
    request: async () => Response.json({ principals: [], providers: [], models: [], backends: {} }),
  });
  ui.stores.ui.getState().setSettingsTab("appearance");
  const host = document.createElement("div");
  document.body.append(host);
  const opener = document.createElement("button");
  opener.textContent = "Mint Eumaeus credential";
  host.append(opener);
  opener.focus();
  const renderer = createRoot(host.appendChild(document.createElement("div")));
  ctx.onTestFinished(async () => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    await page.viewport(viewport.width, viewport.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <SettingsPanel open onClose={() => {}} />
        <div data-credential-host="">
          <OneTimeAgentCredentialDialog />
        </div>
      </BrainUiProvider>,
    ),
  );
  await frame();
  opener.focus();
  flushSync(() => ui.stores.principal.setState({ oneTimeCredential: credential }));
  const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
  expect(dialog, "credential opens in its own parent").not.toBeNull();
  expect(
    dialog.parentElement!.querySelector('[aria-label="Settings"]'),
    "Settings is outside the credential parent",
  ).toBeNull();
  opener.disabled = true;
  await userEvent.click(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await userEvent.click(page.getByRole("button", { name: "Done", exact: true }));
  await frame();
  const selected = host.querySelector<HTMLElement>(
    '[aria-label="Settings"] [role="tab"][aria-selected="true"]',
  )!;
  expect(selected, "selected Settings tab exists").not.toBeNull();
  expect(document.activeElement, "credential fallback finds Settings through ownerDocument").toBe(
    selected,
  );
});

// #5300: the spec loads ui-react from source only. A second copy would add a
// second `defaultRoot`, whose tab-key rewrite races the isolation baseline.
test("one ui-react copy holds the root tab lock", async () => {
  expect(await heldRootTabLocks(), "root tab locks held by this document").toHaveLength(1);
});

// #1379 batch 3: accessible name and keyboard focus ring run once in `ui-react-layout`;
// pointer-dependent target sizing and coarse reveal live in `overlay-stacking.pointer.tsx` (#5189).
for (const theme of ["dark", "light"] as const)
  for (const control of batch3Controls)
    for (const property of ["name", "focus"] as const) {
      test(`batch 3 ${theme} ${control.site}: ${property}`, async (ctx) => {
        const query = await mountBatch3Control(ctx, theme, control);
        await expect.element(query).toBeInTheDocument();
        const button = query.element() as HTMLButtonElement;
        if (property === "focus") {
          if (control.reveal) await userEvent.hover(document.body, { position: { x: 1, y: 1 } });
          button.focus();
          await userEvent.keyboard("{ArrowRight}");
          expect(ring(button), "consumer keyboard focus ring").toEqual(
            control.row ? ROW_RING : CONTROL_RING,
          );
          if (control.reveal)
            await expect
              .poll(() => getComputedStyle(button.closest<HTMLElement>(".opacity-0")!).opacity, {
                message: "focus-within reveals media control",
              })
              .toBe("1");
        }
      });
    }

// #1433: the actual unrecoverable credential remains protected above More.
test("credential swipe is bounded and lower More is inert", async (ctx) => {
  const s = await mount(ctx, 320);
  await userEvent.click(s.tab("More"));
  const lower = s
    .overlay('[data-overlay-site="more"]')
    .querySelector<HTMLElement>(".bk-overlay-surface")!;
  flushSync(() => s.ui.stores.principal.setState({ oneTimeCredential: credential }));
  await frame();
  const dialog = s.overlay('[role="alertdialog"]');
  const sheet = dialog.querySelector<HTMLElement>(".bk-overlay-surface")!;
  const focus = document.activeElement;
  expect(focus?.textContent, "credential focuses Copy").toContain("Copy credential");
  const r = sheet.getBoundingClientRect();
  const p = { x: r.left + 80, y: r.top + 20 };
  await commands.sheetInput("pen", [
    { type: "down", ...p, t: 0 },
    { type: "move", x: p.x, y: p.y + 200, t: 200 },
  ]);
  expect(new DOMMatrix(getComputedStyle(sheet).transform).m42, "credential rubber-band bound").toBe(
    12,
  );
  expect(document.activeElement, "credential keeps Copy focus").toBe(focus);
  await commands.sheetInput("pen", [{ type: "up", x: p.x, y: p.y + 200, t: 400 }]);
  await frame();
  expect(s.ui.stores.principal.getState().oneTimeCredential, "credential state retained").toEqual(
    credential,
  );
  expect(new DOMMatrix(getComputedStyle(lower).transform).m42, "lower sheet does not move").toBe(0);
  // Native input is hit-tested against the top layer. Also deliver a lower
  // DOM event to prove Overlay's own topmost guard, independent of inertness.
  let pointerId = 0;
  dialog.addEventListener(
    "pointerdown",
    (event) => {
      pointerId = event.pointerId;
    },
    { once: true },
  );
  await commands.sheetInput("pen", [{ type: "down", ...p, t: 0 }]);
  ctx.onTestFinished(() => commands.sheetInput("pen", [{ type: "up", ...p, t: 500 }]));
  const l = lower.getBoundingClientRect();
  for (const [type, y] of [
    ["pointerdown", l.top + 20],
    ["pointermove", l.top + 150],
  ] as const)
    lower.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "pen",
        pointerId,
        clientX: l.left + 80,
        clientY: y,
      }),
    );
  expect(new DOMMatrix(getComputedStyle(lower).transform).m42, "lower guard rejects tracking").toBe(
    0,
  );
  await commands.sheetInput("pen", [{ type: "up", ...p, t: 400 }]);
  expect(s.overlay('[data-overlay-site="more"]'), "lower More retained").not.toBeNull();
});

test("More swipe restores its tab and leaves Files open", async (ctx) => {
  const s = await mount(ctx, 320);
  await userEvent.click(s.tab("Files"));
  await userEvent.click(s.tab("More"));
  const more = s.overlay('[data-overlay-site="more"]');
  const sheet = more.querySelector<HTMLElement>(".bk-overlay-surface")!;
  const r = sheet.getBoundingClientRect();
  const p = { x: r.left + 80, y: r.top + 20 };
  await commands.sheetInput("touch", [
    { type: "down", ...p, t: 0 },
    { type: "move", x: p.x, y: p.y + 121, t: 200 },
    { type: "up", x: p.x, y: p.y + 121, t: 400 },
  ]);
  await frame();
  expect(
    document.querySelector('[data-overlay-site="more"]'),
    "More swipe closes only More",
  ).toBeNull();
  expect(s.overlay('[data-panel="Files"]'), "Files remains open").not.toBeNull();
  expect(document.activeElement, "More tab receives swipe return focus").toBe(s.tab("More"));
});

test("destination opening references survive native completion before sampling", async (ctx) => {
  const s = await mount(ctx, 320);
  s.ui.stores.ui.getState().setTheme("light");
  await commands.dictationMotion("no-preference");
  ctx.onTestFinished(() => commands.dictationMotion("reduce"));
  const selector = '[data-panel="Sessions"]';
  const opening = captureOpeningAnimations(s.host, selector);
  ctx.onTestFinished(opening.stop);
  await userEvent.click(s.tab("Sessions"));
  const captured = opening.take();
  const nativeOpenings = (animations: Animation[]) =>
    animations.filter(
      (animation) =>
        animation instanceof CSSAnimation &&
        ["bk-overlay-fade", "bk-overlay-panel"].includes(animation.animationName),
    );
  const effects = nativeOpenings(captured);
  expect(effects.length, "both real scrim and surface openings were captured").toBe(2);
  expect(
    effects.map((animation) => animation.playState),
    "openings pause before activation returns",
  ).toEqual(["paused", "paused"]);
  // Recreate the late-sample condition with native completion, without a sleep
  // or an invented animation: completed fill-none effects leave getAnimations.
  for (const animation of effects) animation.play();
  await Promise.all(effects.map((animation) => animation.finished));
  expect(
    nativeOpenings(s.overlay(selector).getAnimations({ subtree: true })),
    "completed native openings leave the live set",
  ).toHaveLength(0);
  expect(opening.take(), "opening references survive a sample after native completion").toEqual(
    captured,
  );
  for (const animation of opening.take()) {
    animation.pause();
    animation.currentTime = 0;
  }
  await frame();
  expect(
    nativeOpenings(s.overlay(selector).getAnimations({ subtree: true })),
    "retained native effects can still be sought for paint proof",
  ).toHaveLength(2);
});

// #1771: pixel comparison catches shadows that never participate in hit tests.
for (const theme of ["dark", "light"] as const)
  for (const width of [320, 390])
    for (const name of ["Sessions", "Settings", "Files"] as const)
      test(`${theme} ${width} ${name}: destination effects never shade navigation`, async (ctx) => {
        const s = await mount(ctx, width);
        s.ui.stores.ui.getState().setTheme(theme);
        await commands.destinationSafeArea(34);
        await commands.dictationMotion("no-preference");
        ctx.onTestFinished(async () => {
          await commands.destinationSafeArea(0);
          await commands.dictationMotion("reduce");
        });
        await frame();
        const navigation = 'nav[aria-label="Primary"]:visible';
        const nav = s.tab("Chat").closest("nav")!;
        expect(getComputedStyle(nav).paddingBottom, "native bottom safe area").toBe("34px");
        const motionTrace: unknown[] = [];
        const traceMotion = (event: Event) => {
          const animation = event as AnimationEvent;
          const target = event.target as HTMLElement;
          if (!target.matches(".bk-overlay-surface, .bk-overlay-scrim")) return;
          motionTrace.push({
            type: event.type,
            at: performance.now(),
            panel: target.closest("[data-panel]")?.getAttribute("data-panel"),
            target: target.className,
            name: animation.animationName,
            elapsed: animation.elapsedTime,
            connected: target.isConnected,
            animations: target
              .getAnimations()
              .slice(0, 8)
              .map((value) => ({
                state: value.playState,
                currentTime: value.currentTime,
                startTime: value.startTime,
                timing: value.effect?.getComputedTiming(),
              })),
          });
          if (motionTrace.length > 32) motionTrace.shift();
        };
        for (const type of ["animationstart", "animationend", "animationcancel"])
          document.addEventListener(type, traceMotion, true);
        ctx.onTestFinished(() => {
          for (const type of ["animationstart", "animationend", "animationcancel"])
            document.removeEventListener(type, traceMotion, true);
        });
        const selector = `[data-panel="${name}"]`;
        const opening = captureOpeningAnimations(s.host, selector);
        ctx.onTestFinished(opening.stop);
        const activationAt = performance.now();
        if (name === "Settings") {
          s.ui.stores.ui.getState().setSettingsTab("devices");
          await userEvent.click(s.tab("More"));
          await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
        } else await userEvent.click(s.tab(name));
        const activationReturnedAt = performance.now();
        await frame();
        opening.stop();
        const panel = s.overlay(selector);
        const surface = panel.querySelector<HTMLElement>(".bk-overlay-surface")!;
        const animations = opening.take();
        if (animations.length === 0) {
          const state = {
            name,
            theme,
            width,
            activationAt,
            activationReturnedAt,
            sampledAt: performance.now(),
            connected: panel.isConnected,
            reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
            styles: [
              panel,
              ...panel.querySelectorAll<HTMLElement>(".bk-overlay-surface, .bk-overlay-scrim"),
            ].map((element) => {
              const css = getComputedStyle(element);
              return {
                target: element.className,
                name: css.animationName,
                duration: css.animationDuration,
                delay: css.animationDelay,
                fill: css.animationFillMode,
              };
            }),
            animations: animations.map((animation) => ({
              state: animation.playState,
              currentTime: animation.currentTime,
              startTime: animation.startTime,
              timing: animation.effect?.getComputedTiming(),
            })),
            events: [...motionTrace],
          };
          const label = `${theme}-${width}-${name}`;
          console.error(
            "DESTINATION_MOTION",
            label,
            "empty animation set; preserving native state",
          );
          try {
            await commands.destinationMotion(label, state);
          } catch (error) {
            console.error("DESTINATION_MOTION capture failed", String(error));
          }
        }
        expect(animations.length, "real opening animations are enabled").toBeGreaterThan(0);
        for (const animation of animations) animation.pause();
        const originalTransform = nav.style.transform;
        for (const time of [0, 150, 300]) {
          for (const animation of animations) animation.currentTime = time;
          const paint = await commands.destinationPaint(
            navigation,
            selector,
            `${theme}-${width}-${name}-${time}`,
          );
          expect(nav.style.transform, "paint reference restores the navigation transform").toBe(
            originalTransform,
          );
          expect(
            getComputedStyle(panel).visibility,
            "destination stays painted after comparison",
          ).toBe("visible");
          expect(paint.stable, `${name} NAVIGATION_CAPTURE_STABLE at ${time}ms`).toBe(true);
          expect(paint.same, `${name} NAVIGATION_PAINT_UNSHADED at ${time}ms`).toBe(true);
        }
        expect(surface.getBoundingClientRect().bottom, "pane ends above safe-area bar").toBe(
          nav.getBoundingClientRect().top,
        );
        for (const tab of ["Chat", "Sessions", "Actions", "Files", "More"]) {
          const target = s.tab(tab);
          const box = target.getBoundingClientRect();
          expect(
            target.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            ),
            `${tab} hit target above pane effects`,
          ).toBe(true);
        }
        // Native keyboard activation replaces the destination and closes instantly.
        s.tab("Chat").focus();
        await userEvent.keyboard("{Enter}");
        await frame();
        expect(s.host.querySelector(selector), "destination closes on keyboard Chat").toBeNull();
        expect(
          s.tab("Chat").getAttribute("aria-selected"),
          "keyboard activation selects Chat",
        ).toBe("true");
      });
