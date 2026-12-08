import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type {
  ClientMessage,
  InboxActionItem,
  InboxQueueItem,
  InboxThread,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { SideRail } from "../../src/components/layout/side-rail.js";
import { MobileTabBar } from "../../src/components/layout/mobile-tab-bar.js";
import {
  createInboxFixtureServer,
  type InboxFixtureServer,
} from "../fixtures/inbox-fixture-server.js";
import { OWNED, describeHit, probeScope, touchFloor } from "./hit-reach.js";

export const DAY = 86_400_000;
export const T0 = Date.now();

class FixtureSocket {
  readyState = 0;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  send() {}
  close() {
    this.readyState = 3;
  }
}

export function thread(id: string, extra: Partial<InboxThread> = {}): InboxThread {
  return {
    id,
    trustClass: "untrusted",
    source: "share",
    status: "open",
    stateMd: `Harbour-fee notice from Ithaca port (${id})\nPenelope forwarded it.`,
    stakes: 1,
    createdAt: T0 - DAY,
    lastSeenAt: T0,
    ...extra,
  };
}

export function decision(
  id: string,
  threadId: string,
  extra: Partial<InboxActionItem> = {},
): InboxActionItem {
  return {
    id,
    dedupKey: id,
    threadId,
    queue: "actions",
    type: "approve",
    status: "pending",
    version: 1,
    createdAt: T0 - 2 * 3_600_000,
    updatedAt: T0,
    expiresAt: T0 + 30 * DAY,
    payload: {
      title: `File the harbour-fee notice into the port ledger? (${id})`,
      detail: "Penelope forwarded the Ithaca port notice.",
    },
    options: [
      {
        id: "approve",
        label: "File it",
        effect: {
          kind: "enqueue",
          payload: {
            instruction: "Append the fee row",
            operation: {
              toolName: "Edit",
              targetPath: "finances/ithaca-port.md",
              input: {
                path: "finances/ithaca-port.md",
                append: "| 2026-07-12 | harbour fee | 12 dr |",
              },
            },
          },
        },
      },
      { id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } },
    ],
    ...extra,
  };
}

export function blockedWork(
  id: string,
  threadId: string,
  by: string,
  extra: Partial<InboxQueueItem> = {},
): InboxQueueItem {
  return {
    id,
    dedupKey: id,
    threadId,
    queue: "queue",
    type: "triage",
    status: "blocked",
    blockedByItemId: by,
    version: 2,
    attempts: 1,
    maxAttempts: 3,
    createdAt: T0 - 3 * 3_600_000,
    updatedAt: T0 - 2 * 3_600_000,
    expiresAt: T0 + 30 * DAY,
    payload: { stagingId: `share-${id}` },
    ...extra,
  } as InboxQueueItem;
}

export interface Device {
  id: string;
  ui: BrainUiRoot;
  host: HTMLDivElement;
  frames: () => ClientMessage[];
  hello: () => Promise<void>;
  reconnect: () => void;
}

export interface DeviceOptions {
  width?: number;
  height?: number;
  theme?: string;
  notices?: unknown[];
  runs?: Record<string, unknown>;
  approval?: boolean;
  stale?: boolean;
}

const devices: Array<{ device: Device; renderer: Root }> = [];
let styles: HTMLStyleElement;
let viewport: { width: number; height: number };
let initialHash: string;

export function registerDurableActionsHooks() {
  beforeAll(async () => {
    initialHash = window.location.hash;
    viewport = { width: window.innerWidth, height: window.innerHeight };
    styles = document.createElement("style");
    styles.textContent = await commands.formConsumerStyles();
    document.head.append(styles);
  });
  afterAll(async () => {
    styles?.remove();
    await page.viewport(viewport.width, viewport.height);
  });
  afterEach(() => {
    disposeDevices();
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search + initialHash,
    );
    document.documentElement.dataset.theme = "dark";
    vi.unstubAllGlobals();
  });
}

export function disposeDevices() {
  for (const { device, renderer } of devices.splice(0)) {
    flushSync(() => renderer.unmount());
    device.ui.dispose();
    device.host.remove();
  }
}

export const settle = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
};

/** Routes the Actions page asks for; every one is keyless fixture data. */
export function api(notices: unknown[] = [], runs: Record<string, unknown> = {}, stale = false) {
  return async (url: string) => {
    const path = new URL(url, "http://fixture.invalid").pathname;
    if (path.endsWith("/models/pricing")) {
      return Response.json({
        enabled: true,
        fetchedAt: T0 - DAY,
        stale,
        source: "snapshot",
        ...(stale ? { error: "pricing unavailable" } : {}),
      });
    }
    if (path.endsWith("/activity/runs")) return Response.json({ live: [], history: [] });
    if (path.endsWith("/activity/inbox")) return Response.json({ intents: notices });
    const run = /\/activity\/runs?\/([^/]+)$/.exec(path);
    if (run && runs[decodeURIComponent(run[1]!)])
      return Response.json(runs[decodeURIComponent(run[1]!)]);
    return new Response("{}", { status: 404 });
  };
}

export async function mountDevice(
  deviceServer: InboxFixtureServer,
  id: string,
  opts: DeviceOptions = {},
): Promise<Device> {
  vi.stubGlobal("WebSocket", FixtureSocket);
  await page.viewport(opts.width ?? 320, opts.height ?? 800);
  document.documentElement.dataset.theme = opts.theme ?? "dark";
  const host = document.createElement("div");
  host.dataset.theme = opts.theme ?? "dark";
  host.style.height = `${opts.height ?? 800}px`;
  host.style.display = "flex";
  host.style.flexDirection = "column";
  // The app's own ground: translucent tints are measured against it.
  host.className = "bg-background text-foreground";
  document.body.append(host);
  const ui = createBrainUiRoot({
    storage: null,
    request: api(opts.notices, opts.runs, opts.stale),
  });
  ui.stores.connection.setState({ wsStatus: "connected" } as never);
  const client = deviceServer.connect(id, (msg: ServerMessage) =>
    ui.connection.handleServerMessage(msg),
  );
  // Retained senders act only on this original fixture, even after UI disposal.
  ui.connection.send = (msg: ClientMessage) => deviceServer.receive(id, msg);
  if (opts.approval) {
    ui.stores.chat.setState({
      draft: {
        isStreaming: true,
        askUser: null,
        lastTouched: 0,
        messages: [
          {
            id: "m1",
            role: "assistant",
            content: "",
            isStreaming: true,
            timestamp: T0,
            parts: [],
            toolCalls: [
              {
                id: "tool-live",
                name: "Write",
                input: { file_path: "journeys/ogygia.md", content: "Raft lashings checked." },
                inputJson: "{}",
                status: "pending_approval",
                approvalKind: "tool",
              },
            ],
          },
        ],
      },
    } as never);
  }
  const renderer = createRoot(host);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <div data-rail="">
          <SideRail />
        </div>
        <div data-bar="">
          <MobileTabBar />
        </div>
        <ActivityPage />
      </BrainUiProvider>,
    ),
  );
  const dev: Device = {
    id,
    ui,
    host,
    frames: () => client.sent,
    hello: async () => {
      ui.connection.handleServerMessage({
        type: "server_hello",
        protocolRev: 2,
        capabilities: { inbox: true },
      });
      await settle();
    },
    reconnect: () => {
      deviceServer.reconnect(id);
      ui.connection.send = (msg) => deviceServer.receive(id, msg);
    },
  };
  devices.push({ device: dev, renderer });
  await dev.hello();
  return dev;
}

export function cards(d: Device): HTMLElement[] {
  return [...d.host.querySelectorAll<HTMLElement>("[data-decision-list] [data-decision-card]")];
}
export function card(d: Device, id: string): HTMLElement {
  const el = d.host.querySelector<HTMLElement>(`[data-decision-list] [data-decision-id="${id}"]`);
  if (!el) throw new Error(`no card ${id}`);
  return el;
}
export function button(scope: HTMLElement, name: string | RegExp): HTMLElement {
  const all = [...scope.querySelectorAll<HTMLElement>('[role="button"], [role="tab"], button')];
  const match = all.find((b) => {
    const label = b.getAttribute("aria-label") ?? b.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
  if (!match) {
    throw new Error(
      `no button ${name} in ${all.map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`,
    );
  }
  return match;
}
export async function click(el: HTMLElement) {
  el.click();
  await settle();
}
export function badges(d: Device): string[] {
  const read = (sel: string) => {
    const tab = [...d.host.querySelectorAll<HTMLElement>(sel + ' [role="tab"]')].find((t) =>
      (t.getAttribute("aria-label") ?? t.textContent ?? "").startsWith("Actions"),
    );
    if (!tab) throw new Error("no Actions tab in " + sel);
    return (tab.textContent ?? "").replace("Actions", "").replace(/⌘\d/, "").trim() || "0";
  };
  const chip = /needs you (\d+)/.exec(d.host.textContent ?? "")?.[1] ?? "?";
  const heading = d.host.querySelector("[data-needs-you-count]")?.textContent?.split(" ")[0] ?? "?";
  return [read("[data-rail]"), read("[data-bar]"), chip, heading];
}
export async function key(target: HTMLElement, k: string) {
  target.focus();
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  await settle();
}
export function noOverflow(el: HTMLElement) {
  const out: string[] = [];
  for (const node of el.querySelectorAll<HTMLElement>("*")) {
    if (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === "visible") {
      out.push(node.tagName + "." + node.className);
    }
  }
  expect(
    document.documentElement.scrollWidth,
    "no page-level horizontal overflow",
  ).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);
  return out;
}

export const PRICING_NAME = "Pricing refresh is failing — costs may use stale rates. Open Settings";
export const BUTTON_ROWS = [1, 2, 3, 4, 5, 6, 8, 9, 12, 13, 14, 15, 16, 17] as const;
export type ButtonRow = (typeof BUTTON_ROWS)[number];

export async function migrationScene(row: ButtonRow, theme: "dark" | "light", width = 320) {
  const server = createInboxFixtureServer();
  server.seed(thread("t-harbour"), [
    decision("a-one", "t-harbour"),
    decision("a-two", "t-harbour"),
    blockedWork("q-ready", "t-harbour", "none", {
      status: "ready",
      blockedByItemId: undefined,
      attempts: 0,
    }),
    blockedWork("q-run", "t-harbour", "none", {
      status: "failed",
      blockedByItemId: undefined,
      runId: "run-raft",
    }),
  ]);
  const notice = {
    id: 7,
    runId: "run-sweep",
    spanId: null,
    kind: "failure",
    tag: "t",
    title: "Nightly sweep failed",
    body: "",
    status: "sent",
    acknowledged: false,
    createdAt: T0,
  };
  const runs = {
    "run-raft": {
      runId: "run-raft",
      detailPruned: false,
      highWaterSeq: 0,
      spans: [
        {
          spanId: "raft-turn",
          runId: "run-raft",
          name: "Raft inspection",
          kind: "turn",
          origin: "cron",
          startedAt: T0,
          endedAt: T0 + 1000,
          outcome: "success",
        },
      ],
      events: [],
    },
  };
  const d = await mountDevice(server, "button-scene", {
    theme,
    width,
    stale: true,
    notices: [notice],
    runs,
  });
  const name =
    row === 1
      ? PRICING_NAME
      : row === 2
        ? "Open the queue, 2 items"
        : row === 3
          ? "Refresh"
          : row === 4
            ? "1 new · show"
            : row === 5
              ? "Dismiss all"
              : row === 6
                ? "Queue: 1 ready · 0 blocked · 1 failed"
                : row === 8
                  ? "Back"
                  : row === 9
                    ? "Raw trace · 1 span"
                    : row === 12
                      ? "Queue ▸"
                      : row === 13
                        ? `Details: ${decision("a-one", "t-harbour").payload.title}`
                        : row === 14
                          ? "Don't ask again"
                          : row === 17
                            ? "Back to Queue"
                            : "Back to Actions";
  if (row === 4) {
    server.stall();
    await click(button(card(d, "a-one"), "Approve: Edit finances/ithaca-port.md"));
    server.putThread(thread("t-urgent", { stakes: 3, deadline: Date.now() + 3_600_000 }));
    server.putItem(decision("a-urgent", "t-urgent"));
    await settle();
  } else if (row === 6) {
    await click(button(d.host, /^running /));
  } else if (row === 12) {
    await click(button(card(d, "a-one"), "Approve: Edit finances/ithaca-port.md"));
  } else if (row === 14) {
    await click(button(card(d, "a-one"), /^Dismiss: /));
  } else if (row === 15) {
    await click(button(card(d, "a-one"), /^Details: /));
  } else if ([8, 9, 16, 17].includes(row)) {
    await click(button(d.host, "Open the queue, 2 items"));
    if (row === 17) await page.getByRole("button", { name: /triage · share-q-ready/ }).click();
    if (row === 8 || row === 9)
      await page.getByRole("button", { name: /triage · share-q-run/ }).click();
  }
  await settle();
  return { d, name, locator: page.getByRole("button", { name, exact: true }) };
}

// #4086 (ruled on #3531): the Actions lens row and the dismissal reasons keep
// their kit paint and reach 44px past it under a coarse pointer, instead of
// drawing a 44px pill. Each pill carries `.bk-hit`, keeps its paint height and
// meets the touch floor, and no control near it loses an edge to its reach.
export function pillsReach(scope: HTMLElement, selector: string, label: string, paint: number) {
  const pills = [...scope.querySelectorAll<HTMLElement>(selector)];
  expect(pills.length, `${label}: renders`).toBeGreaterThan(1);
  for (const pill of pills) {
    const name = describeHit(pill);
    expect(pill.classList.contains("bk-hit"), `${name}: carries the hit-area utility`).toBe(true);
    expect(pill.getBoundingClientRect().height, `${name}: keeps its kit paint`).toBeCloseTo(
      paint,
      0,
    );
    expect(touchFloor(pill), `${name}: meets the touch floor`).toBe("met");
  }
  return pills;
}
export const coarse = () => matchMedia("(any-pointer: coarse)").matches;
export const stolen = (scope: ParentNode) =>
  probeScope(scope).filter((row) => JSON.stringify(row.owners) !== JSON.stringify(OWNED));
