/**
 * The shared browser-test harness (#5266): what a ui-react browser spec needs
 * around its subject, written once. It owns
 *
 * - the consumer stylesheet, installed for the calling spec file
 *   (`installConsumerStyles`, called at the file's top level so the hooks
 *   belong to that file rather than to whichever file first imported this
 *   module);
 * - the page and runner viewport (`sizeViewport`) and the document theme
 *   (`setDocumentTheme`) for one test;
 * - the root a test renders into (`createTestRoot`, `mount`);
 * - the axe check (`expectNoAxeViolations`);
 * - an offline scene page that closes with its test (`openOwnedScene`).
 *
 * Every per-test change is undone when its test finishes, through Vitest's
 * `onTestFinished` stack: in reverse order of setup, after the file's
 * `afterEach` hooks, and every step runs even when an earlier one throws. A
 * spec's own `ctx.onTestFinished` callbacks share that stack, so a scene
 * disposed by its spec still tears down before the host it was mounted in.
 */
import axe from "axe-core";
import { StrictMode, type ReactNode } from "react";
import { afterAll, beforeAll, expect, onTestFinished } from "vitest";
import { commands, page } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { createBrainUiRoot, type BrainUiRoot, type BrainUiRootOptions } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { openScene, type SceneHandle } from "./offline/scene.ts";

/** Installs the consumer styles for the calling spec file and removes them after it. */
export function installConsumerStyles() {
  let styles: HTMLStyleElement;
  beforeAll(async () => {
    styles = document.createElement("style");
    styles.textContent = await commands.formConsumerStyles();
    document.head.append(styles);
  });
  afterAll(() => styles.remove());
}

/**
 * Sizes the page for this test. With `outer` (the default) the runner's outer
 * frame grows to fit as well, so a wide layout is drawn at its own size rather
 * than scaled down to fit the runner. Both return to their earlier sizes when
 * the test finishes.
 */
export async function sizeViewport(
  width: number,
  height: number,
  options: { outer?: boolean } = {},
) {
  const previous = { width: innerWidth, height: innerHeight };
  const outer = options.outer === false ? undefined : await commands.formViewport(width, height);
  onTestFinished(async () => {
    await page.viewport(previous.width, previous.height);
    // formViewport returns the outer page's size; passing it back unchanged
    // would grow the page by the margins on every call (#3502).
    if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  await page.viewport(width, height);
}

/** Sets `<html data-theme>` for this test and restores the earlier value when it finishes. */
export function setDocumentTheme(theme: string) {
  const previous = document.documentElement.dataset.theme;
  onTestFinished(() => {
    if (previous === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = previous;
  });
  document.documentElement.dataset.theme = theme;
}

/**
 * A brain-ui root with no persisted storage unless asked, disposed when the
 * test finishes unless the spec already disposed it.
 */
export function createTestRoot(options: BrainUiRootOptions = {}): BrainUiRoot {
  const root = createBrainUiRoot({ storage: null, ...options });
  const dispose = root.dispose;
  let disposed = false;
  root.dispose = () => {
    if (disposed) return;
    disposed = true;
    dispose();
  };
  onTestFinished(() => root.dispose());
  return root;
}

export interface Mounted {
  /** The element React renders into, attached to `document.body`. */
  host: HTMLDivElement;
  /** The React root itself, for a spec that renders inside its own `flushSync`. */
  react: Root;
  /** Renders synchronously, inside the root's provider when the mount has one. */
  render(node: ReactNode, options?: { strict?: boolean }): void;
  /** Unmounts now; the end of the test then only removes the host. */
  unmount(): void;
}

/**
 * Attaches a host to the page and a React root to it. When the test finishes
 * the root unmounts (unless the spec already did) and the host leaves the page.
 */
export function mount(
  options: { root?: BrainUiRoot; style?: string; className?: string } = {},
): Mounted {
  const host = document.createElement("div");
  if (options.style) host.style.cssText = options.style;
  if (options.className) host.className = options.className;
  document.body.append(host);
  const react: Root = createRoot(host);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    flushSync(() => react.unmount());
  };
  onTestFinished(() => {
    unmount();
    host.remove();
  });
  return {
    host,
    react,
    render(node, { strict = false } = {}) {
      const provided = options.root ? (
        <BrainUiProvider root={options.root}>{node}</BrainUiProvider>
      ) : (
        node
      );
      flushSync(() => react.render(strict ? <StrictMode>{provided}</StrictMode> : provided));
    },
    unmount,
  };
}

/**
 * Runs axe on `element` and expects no violation. A failure lists each rule
 * with the nodes it found and axe's summary of what to fix.
 */
export async function expectNoAxeViolations(
  element: Element,
  options: axe.RunOptions = {},
  message = "axe violations",
) {
  const { violations } = await axe.run(element, options);
  expect(
    violations.map((violation) => ({
      id: violation.id,
      nodes: violation.nodes.map((node) => ({ target: node.target, summary: node.failureSummary })),
    })),
    message,
  ).toEqual([]);
}

/**
 * Opens an offline scene page (`offline/scene.ts`) that closes when the test
 * finishes, unless the test already closed it; a sibling tab opened from it is
 * owned the same way and closes before its opener.
 */
export async function openOwnedScene(module: URL): Promise<SceneHandle> {
  return owned(await openScene(module));
}

function owned(scene: SceneHandle): SceneHandle {
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await scene.close();
  };
  onTestFinished(close);
  return {
    ...scene,
    close,
    async sibling(copySession) {
      return owned(await scene.sibling(copySession));
    },
  };
}
