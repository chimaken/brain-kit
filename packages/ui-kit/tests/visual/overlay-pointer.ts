/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommand } from "vitest/node";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * A real mouse click at a frame point. Playwright's locator click waits for
 * an `aria-disabled` control to become enabled, so it can never prove that a
 * disabled chip ignores a click; the mouse has no such precondition.
 */
export const overlayMouse: BrowserCommand<[{ x: number; y: number }]> = async (ctx, point) => {
  const frame = await ctx.frame();
  const element = await frame.frameElement();
  const bounds = await element.boundingBox();
  if (!bounds) throw new Error("Overlay test frame has no painted bounds");
  const viewport = await frame.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  // Vitest scales its iframe when the viewport is larger than the host.
  const x = point.x * (bounds.width / viewport.width) + bounds.x;
  const y = point.y * (bounds.height / viewport.height) + bounds.y;
  await ctx.page.mouse.click(x, y);
};

/**
 * Move the real mouse to a page corner outside the test frame. The mouse
 * belongs to the page, not the frame, so an earlier file's click leaves it
 * over whatever a later capture draws there, and that control paints its
 * hover state into the screenshot (#5011).
 */
export const parkPointer: BrowserCommand<[]> = async (ctx) => {
  const bounds = await (await ctx.frame()).frameElement().then((element) => element.boundingBox());
  const viewport = ctx.page.viewportSize();
  if (!bounds || !viewport)
    throw new Error("Parking the pointer needs a painted test frame and a page viewport");
  const corners = [
    [viewport.width - 1, viewport.height - 1],
    [0, 0],
    [viewport.width - 1, 0],
    [0, viewport.height - 1],
  ] as const;
  const outside = corners.find(
    ([x, y]) =>
      x < bounds.x || x >= bounds.x + bounds.width || y < bounds.y || y >= bounds.y + bounds.height,
  );
  if (!outside)
    throw new Error(
      "The test frame covers every page corner; there is nowhere outside it to park the pointer",
    );
  await ctx.page.mouse.move(outside[0], outside[1]);
};

declare module "vitest/browser" {
  interface BrowserCommands {
    overlayMouse(point: { x: number; y: number }): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

/** Compare actual navigation paint with and without destination effects.
 * The active tab/focus stay identical; shadows are absent from hit testing. */
export const destinationPaint: BrowserCommand<
  [string, string, string],
  { same: boolean; stable: boolean }
> = async (ctx, navigation, panel, label) => {
  if (!/^[a-zA-Z0-9-]+$/.test(label)) throw new Error("Invalid destination paint label");
  const nav = ctx.iframe.locator(navigation);
  const overlay = ctx.iframe.locator(panel);
  // Keep this fixed, already z-indexed navigation on a stable rendering layer.
  // Removing a destination otherwise changes one Files glyph-edge sample at
  // its paused 150ms transform (#1938). A zero-depth transform changes neither
  // navigation geometry nor stacking order; clipping mutations still leak.
  const transform = await nav.evaluate((element) => {
    const node = element as HTMLElement;
    const value = node.style.transform;
    node.style.transform = "translateZ(0)";
    return value;
  });
  let visibility: string | undefined;
  try {
    // This crop has no editable field. Playwright's default caret hiding mutates
    // inputs outside it and alternates an LCD glyph-edge pixel in the tab labels
    // (#1910), even in consecutive captures with unchanged overlay visibility.
    // Keep the real opening animations and exact byte comparison intact.
    const painted = await nav.screenshot({ animations: "allow", caret: "initial" });
    const paintedAgain = await nav.screenshot({ animations: "allow", caret: "initial" });
    visibility = await overlay.evaluate((element) => {
      const node = element as HTMLElement;
      const value = node.style.visibility;
      node.style.visibility = "hidden";
      return value;
    });
    const clear = await nav.screenshot({ animations: "allow", caret: "initial" });
    const clearAgain = await nav.screenshot({ animations: "allow", caret: "initial" });
    const same = painted.equals(clear);
    const stable = painted.equals(paintedAgain) && clear.equals(clearAgain);
    if (!same || !stable || /^dark-320-(Sessions|Files)-(0|150)$/.test(label)) {
      // Collect diagnostics only after the original comparison. Reading layout
      // or writing files between successful captures can change the race.
      const afterComparison = await nav.evaluate((nav, panelSelector) => {
        const describe = (element: Element) => {
          const css = getComputedStyle(element);
          return {
            tag: element.tagName,
            class: element.className,
            text: element.textContent?.slice(0, 100),
            rect: element.getBoundingClientRect().toJSON(),
            transform: css.transform,
            opacity: css.opacity,
            visibility: css.visibility,
            zIndex: css.zIndex,
            position: css.position,
            color: css.color,
            background: css.backgroundColor,
            font: css.font,
            hovered: element.matches(":hover"),
            focused: element.matches(":focus"),
          };
        };
        return {
          now: performance.now(),
          viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
          navigation: describe(nav),
          panel: describe(document.querySelector(panelSelector)!),
          tabs: [...nav.querySelectorAll('[role="tab"]')].map(describe),
          active: document.activeElement?.outerHTML.slice(0, 1000),
          fonts: {
            status: document.fonts.status,
            faces: [...document.fonts].map((f) => ({
              family: f.family,
              weight: f.weight,
              status: f.status,
            })),
          },
          animations: document
            .getAnimations()
            .slice(0, 64)
            .map((a) => ({
              time: a.currentTime,
              state: a.playState,
              target: describe((a.effect as KeyframeEffect).target as Element),
              timing: a.effect?.getComputedTiming(),
            })),
        };
      }, panel);
      const directory = resolve(
        ".vitest-attachments/destination-paint",
        `${ctx.project.name.replace(/[^a-z0-9-]/gi, "-")}-${label}`,
      );
      await mkdir(directory, { recursive: true });
      await writeFile(resolve(directory, "painted.png"), painted);
      await writeFile(resolve(directory, "painted-again.png"), paintedAgain);
      await writeFile(resolve(directory, "clear.png"), clear);
      await writeFile(resolve(directory, "clear-again.png"), clearAgain);
      await writeFile(
        resolve(directory, "state.json"),
        JSON.stringify(
          {
            label,
            same,
            stable,
            reference: "visibility:hidden; navigation:translateZ(0)",
            navigation,
            panel,
            paintedBytes: painted.length,
            clearBytes: clear.length,
            afterComparison,
          },
          null,
          2,
        ),
      );
    }
    return { same, stable };
  } finally {
    try {
      if (visibility !== undefined)
        await overlay.evaluate((element, value) => {
          (element as HTMLElement).style.visibility = value;
        }, visibility);
    } finally {
      await nav.evaluate((element, value) => {
        (element as HTMLElement).style.transform = value;
      }, transform);
    }
  }
};

/** Failure-only state captured in the test task, before the command round trip. */
export const destinationMotion: BrowserCommand<[string, unknown], void> = async (
  ctx,
  label,
  state,
) => {
  if (!/^[a-zA-Z0-9-]+$/.test(label)) throw new Error("Invalid destination motion label");
  const directory = resolve(
    ".vitest-attachments/destination-motion",
    ctx.project.name.replace(/[^a-z0-9-]/gi, "-"),
  );
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, `${label}.json`), JSON.stringify(state, null, 2));
};

/** Exercise Chromium's real env() values, rather than replacing CSS geometry. */
export const destinationSafeArea: BrowserCommand<[number], void> = async (ctx, bottom) => {
  const session = await ctx.page.context().newCDPSession(ctx.page);
  try {
    await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom } });
  } finally {
    await session.detach();
  }
};

declare module "vitest/browser" {
  interface BrowserCommands {
    destinationPaint(
      navigation: string,
      panel: string,
      label: string,
    ): Promise<{ same: boolean; stable: boolean }>;
    destinationMotion(label: string, state: unknown): Promise<void>;
    destinationSafeArea(bottom: number): Promise<void>;
  }
}

type FilesImportGate = {
  owner: string;
  arrived: Promise<void>;
  release(): void;
  finished: Promise<void>;
  requests: number;
  timer?: ReturnType<typeof setTimeout>;
};
const filesImportGates = new WeakMap<object, FilesImportGate>();
const filesImportPattern = "**/file-viewer.*";

/** Hold the first real Files chunk beyond the unchanged content poll (#2677). */
export const destinationFilesImportGate: BrowserCommand<
  [string, "hold" | "arrived" | "release" | "stop"],
  number
> = async (ctx, owner, action) => {
  if (action === "hold") {
    if (filesImportGates.has(ctx.page)) throw new Error("A Files import gate is already installed");
    let arrived!: () => void;
    let release!: () => void;
    let finished!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate: FilesImportGate = {
      owner,
      arrived: new Promise<void>((resolve) => {
        arrived = resolve;
      }),
      release: () => release(),
      finished: new Promise<void>((resolve) => {
        finished = resolve;
      }),
      requests: 0,
    };
    filesImportGates.set(ctx.page, gate);
    await ctx.page.route(filesImportPattern, async (route) => {
      gate.requests++;
      arrived();
      try {
        await held;
        await route.continue();
      } finally {
        finished();
      }
    });
    return 0;
  }
  const gate = filesImportGates.get(ctx.page);
  if (!gate) {
    if (action === "stop") return 0;
    throw new Error("The Files import gate is not installed");
  }
  if (gate.owner !== owner) throw new Error("The Files import gate belongs to another test");
  if (action === "arrived") await gate.arrived;
  if (action === "release") {
    // Fixture hold, not a settling wait: omitting the import await must fail
    // the original 1000ms content assertion even with a warm Vite cache.
    gate.timer = setTimeout(gate.release, 1200);
  }
  if (action === "stop") {
    clearTimeout(gate.timer);
    gate.release();
    if (gate.requests) await gate.finished;
    await ctx.page.unroute(filesImportPattern);
    filesImportGates.delete(ctx.page);
  }
  return gate.requests;
};

declare module "vitest/browser" {
  interface BrowserCommands {
    destinationFilesImportGate(
      owner: string,
      action: "hold" | "arrived" | "release" | "stop",
    ): Promise<number>;
  }
}
