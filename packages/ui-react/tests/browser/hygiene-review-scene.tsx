/// <reference types="@vitest/browser-playwright" />
/**
 * The hygiene review scene the hygiene-review*.layout.tsx specs share (#5266):
 * the Activity page and palette over a real hygiene fixture server and its
 * socket, the review reads a test can hold or fail, and the card locators.
 * The viewport, theme, root and host come from the shared browser harness.
 * A spec calls `installHygieneScene()` at its top level, so the scene's
 * `afterEach` teardown belongs to that file, and sets its own poll timeout.
 */
import { afterEach, expect } from "vitest";
import { commands, page } from "vitest/browser";
import { flushSync } from "react-dom";
import type { Root } from "react-dom/client";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { DesktopPalette } from "../../src/components/layout/desktop-palette.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { stopHygieneFixture } from "./hygiene-fixture-stop.ts";
import { createTestRoot, mount, setDocumentTheme, sizeViewport } from "./harness.js";

/** Disposes each test's scene after it, before the harness restores the theme and viewport. */
export function installHygieneScene() {
  afterEach(disposeScene);
}

export let fixture: { id: string; url: string; scratch: string } | undefined;
export let renderer: Root | undefined,
  ui: BrainUiRoot | undefined,
  host: HTMLDivElement | undefined,
  socket: WebSocket | undefined;
export const frames: ClientMessage[] = [];
function createReadState() {
  return {
    reviewReads: 0,
    failedReads: 0,
    holdRead: false,
    releaseRead: undefined as (() => void) | undefined,
    detailsOffline: false,
  };
}
export let reads = createReadState();
export async function disposeScene() {
  const sceneRenderer = renderer,
    sceneUi = ui,
    sceneSocket = socket,
    sceneHost = host,
    sceneFixture = fixture;
  const sceneReads = reads;
  renderer = undefined;
  ui = undefined;
  socket = undefined;
  host = undefined;
  fixture = undefined;
  reads = createReadState();
  sceneReads.releaseRead?.();
  if (sceneRenderer) flushSync(() => sceneRenderer.unmount());
  sceneUi?.dispose();
  sceneSocket?.close();
  sceneHost?.remove();
  if (sceneFixture) await stopHygieneFixture(sceneFixture.id);
  frames.length = 0;
}
export const settle = async () => {
  await new Promise((r) => setTimeout(r, 160));
};
export const set = (patch: Record<string, unknown>) =>
  commands.hygieneServer({ op: "set", id: fixture!.id, patch });
export async function scene(
  patch: Record<string, unknown> = {},
  width = 320,
  theme = "dark",
  height = 1000,
) {
  await sizeViewport(width, height, { outer: false });
  setDocumentTheme(theme);
  const sceneFixture = (fixture = (await commands.hygieneServer({ op: "start" })) as NonNullable<
    typeof fixture
  >);
  await commands.hygieneServer({
    op: "set",
    id: sceneFixture.id,
    patch: { start: true, ...patch },
  });
  const sceneReads = (reads = createReadState());
  const sceneUi = (ui = createTestRoot({
    request: async (url, init) => {
      const path = new URL(url, location.origin).pathname;
      if (path.endsWith("/hygiene/review") && (!init?.method || init.method === "GET")) {
        sceneReads.reviewReads++;
        if (sceneReads.failedReads > 0) {
          sceneReads.failedReads--;
          throw new Error("fixture read unavailable");
        }
        if (sceneReads.holdRead)
          await new Promise<void>((resolve) => {
            sceneReads.releaseRead = resolve;
          });
      }
      if (path.includes("/hygiene/review/details/") && sceneReads.detailsOffline)
        throw new TypeError("Failed to fetch");
      if (path.includes("/hygiene/")) return fetch(url, init);
      if (path.endsWith("/activity/runs")) return Response.json({ live: [], history: [] });
      if (path.endsWith("/activity/inbox")) return Response.json({ intents: [] });
      return new Response("{}", { status: 404 });
    },
  }));
  const sceneSocket = (socket = new WebSocket(sceneFixture.url.replace("http:", "ws:") + "/ws"));
  sceneUi.connection.send = (msg) => {
    if (sceneSocket.readyState !== WebSocket.OPEN) return false;
    frames.push(msg);
    sceneSocket.send(JSON.stringify(msg));
    return true;
  };
  sceneSocket.onmessage = (e) => {
    const p = parseServerMessage(e.data);
    if (!p.ok) throw new Error(p.error);
    sceneUi.connection.handleServerMessage(p.message);
  };
  // Late callbacks keep their original owner, even after it is disposed.
  sceneSocket.onclose = () => sceneUi.stores.inbox.getState().connectionLost();
  await expect.poll(() => sceneUi.stores.inbox.getState().online).toBe(true);
  const mounted = mount({
    style: "height:1000px;display:flex",
    className: "bg-background text-foreground",
  });
  const sceneHost = (host = mounted.host);
  const sceneRenderer = (renderer = mounted.react);
  flushSync(() =>
    sceneRenderer.render(
      <BrainUiProvider root={sceneUi}>
        <ActivityPage />
        <DesktopPalette />
      </BrainUiProvider>,
    ),
  );
  await settle();
  if (
    width >= 1280 &&
    sceneUi.stores.inbox.getState().items &&
    Object.values(sceneUi.stores.inbox.getState().items).some(
      (i) => i.queue === "actions" && i.status === "pending",
    )
  )
    await page.getByRole("button", { name: /^Open finding:/ }).click();
  return sceneHost;
}
export const current = () =>
  host!.querySelector<HTMLElement>("[data-hygiene-detail] [data-hygiene-id]") ??
  host!.querySelector<HTMLElement>("[data-hygiene-id]")!;
export const title = () => current().querySelector<HTMLElement>("[data-hygiene-title]")!;
export async function chooseText() {
  await page.getByRole("radio", { name: "Keep the text, remove the link" }).click();
}
export const apply = () => page.getByRole("button", { name: "Apply fix", exact: true }).click();
export const appliedCalls = (v: unknown) =>
  (v as { calls: string[][] }).calls.filter((c) => c[0] === "resolve" && !c.includes("--dry-run"));
