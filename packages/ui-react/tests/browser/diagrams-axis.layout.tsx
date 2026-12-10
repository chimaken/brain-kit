import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { commands, page, server, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { DiagramContent } from "../../../module-diagrams/src/ui.js";
import { toStatic } from "../../../module-diagrams/src/render.js";
import { axisExamples } from "../../../module-diagrams/tests/fixtures/axis-examples.js";
import { parkPointer } from "../../../ui-kit/tests/visual/park-pointer.js";
import { BrainUiProvider, createBrainUiRoot, type BrainUiRoot } from "@schlessera/brain-ui-react";
let host: HTMLDivElement,
  render: Root,
  root: BrainUiRoot,
  styles: HTMLStyleElement,
  previousViewport: { width: number; height: number };
beforeAll(async () => {
  previousViewport = await commands.formViewport(1200, 1400);
  styles = document.createElement("style");
  styles.dataset.diagramCaptureConsumer = "";
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
  await parkPointer();
});
afterAll(async () => {
  styles.remove();
  await commands.formViewport(previousViewport.width - 100, previousViewport.height - 120);
});
afterEach(() => {
  if (render) flushSync(() => render.unmount());
  root?.dispose();
  host?.remove();
});
function setup(width = 760) {
  root = createBrainUiRoot({
    storage: null,
    request: async () => Response.json({ renderers: [], enabled: [] }),
  });
  host = document.createElement("div");
  host.style.width = `${width}px`;
  document.body.append(host);
  render = createRoot(host);
}
function mount(source: string, theme: "light" | "dark" | "print") {
  flushSync(() =>
    render.render(
      <BrainUiProvider root={root}>
        <DiagramContent source={source} theme={theme} mode="chat" />
      </BrainUiProvider>,
    ),
  );
}
async function ready() {
  await expect.poll(() => host.querySelector("figure>svg")).not.toBeNull();
  await document.fonts.ready;
}
function inspect(svg: SVGSVGElement) {
  expect(svg.querySelectorAll("text").length, "EXPECTED_AXIS_TEXT_POPULATION").toBeGreaterThan(0);
  const frame = svg.viewBox.baseVal;
  for (const label of svg.querySelectorAll("text")) {
    const box = label.getBBox(),
      matrix = label.getScreenCTM()!,
      scale = Math.min(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
    expect(
      parseFloat(getComputedStyle(label).fontSize) * scale,
      "AXIS_NORMAL_TEXT_FLOOR",
    ).toBeGreaterThanOrEqual(9);
    expect(box.x, "TEXT_LEFT_BOUND").toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, "TEXT_RIGHT_BOUND").toBeLessThanOrEqual(frame.width);
    expect(box.y, "TEXT_TOP_BOUND").toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, "TEXT_BOTTOM_BOUND").toBeLessThanOrEqual(frame.height);
  }
}
for (const [kind, spec] of Object.entries(axisExamples))
  test(`${kind} real light dark print baselines and static parity`, async () => {
    setup(kind === "swimlane" ? 1000 : 760);
    const source = JSON.stringify(spec);
    for (const theme of ["light", "dark", "print"] as const) {
      mount(source, theme);
      await ready();
      const svg = host.querySelector<SVGSVGElement>("figure>svg")!;
      inspect(svg);
      const parsed = new DOMParser().parseFromString(
        await toStatic(source, { theme }),
        "image/svg+xml",
      );
      const geometry = (node: ParentNode) =>
        [...node.querySelectorAll("[data-axis]")].map((e) => [
          e.localName,
          ...["x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "width", "height", "d"].map((key) =>
            e.getAttribute(key),
          ),
        ]);
      expect(geometry(svg), "AXIS_CLIENT_STATIC_GEOMETRY").toEqual(geometry(parsed));
      await expect(page.elementLocator(host)).toMatchScreenshot(`axis-${kind}-${theme}`);
      await commands.diagramCapture('[data-content-renderer="diagram"]', `axis-${kind}-${theme}`);
    }
  });
test("sequence uses readable derived phone layout and unsafe content opens the full viewer", async () => {
  setup(320);
  mount(JSON.stringify(axisExamples.sequence), "dark");
  await ready();
  const svg = host.querySelector<SVGSVGElement>("figure>svg")!;
  expect(svg.viewBox.baseVal.width).toBe(320);
  inspect(svg);
  expect(host.scrollWidth).toBeLessThanOrEqual(320);
  // The Chromium reference includes the viewer button's hover state.
  const viewerButton =
    server.browser === "chromium"
      ? page.getByRole("button", { name: "Open diagram" }).element()
      : undefined;
  if (viewerButton) await userEvent.hover(viewerButton);
  await expect(page.elementLocator(host)).toMatchScreenshot("axis-sequence-320-dark");
  if (viewerButton) await userEvent.unhover(viewerButton);
  await commands.diagramCapture('[data-content-renderer="diagram"]', "axis-sequence-320-dark");
  const unsafe = structuredClone(axisExamples.sequence);
  unsafe.nodes.push({ id: "penelope", label: "Penelope" }, { id: "athena", label: "Athena" });
  mount(JSON.stringify(unsafe), "light");
  await expect.poll(() => host.querySelector("[data-diagram-summary]")).not.toBeNull();
  expect(host.querySelector("figure>svg")).toBeNull();
  const opener = host.querySelector<HTMLButtonElement>('button[aria-label="Open diagram"]')!;
  expect(opener.getBoundingClientRect().height).toBeGreaterThanOrEqual(
    matchMedia("(any-pointer: coarse)").matches ? 44 : 28,
  );
  await userEvent.click(opener);
  await expect
    .poll(() => document.querySelector('[aria-label="Diagram viewer"] svg.bk-diagram'))
    .not.toBeNull();
  inspect(document.querySelector<SVGSVGElement>('[aria-label="Diagram viewer"] svg.bk-diagram')!);
  await userEvent.keyboard("{Escape}");
});

test("axis handoff masks clear every step and tips attach at the boundary", async () => {
  setup(1000);
  mount(JSON.stringify(axisExamples.swimlane), "light");
  await ready();
  const svg = host.querySelector<SVGSVGElement>("figure>svg")!;
  const steps = [...svg.querySelectorAll<SVGRectElement>('[data-axis="step"]')].map((e) =>
    e.getBBox(),
  );
  for (const label of svg.querySelectorAll<SVGTextElement>("[data-edge-label]")) {
    const bounds = label.getBBox(),
      mask = svg
        .querySelector<SVGRectElement>(`[data-edge-mask="${label.dataset.edgeLabel}"]`)!
        .getBBox();
    expect(bounds.x).toBeGreaterThanOrEqual(mask.x);
    expect(bounds.x + bounds.width, "HANDOFF_LABEL_INSIDE_OPAQUE_MASK").toBeLessThanOrEqual(
      mask.x + mask.width,
    );
    for (const step of steps)
      expect(
        bounds.x < step.x + step.width &&
          bounds.x + bounds.width > step.x &&
          bounds.y < step.y + step.height &&
          bounds.y + bounds.height > step.y,
        "HANDOFF_LABEL_MUST_NOT_OVERLAP_STEP",
      ).toBe(false);
  }
  for (const edge of svg.querySelectorAll<SVGGElement>("[data-diagram-edge]")) {
    const path = edge.querySelector<SVGPathElement>("path")!,
      tip = path.getPointAtLength(path.getTotalLength());
    expect(
      steps.some((s) => Math.abs(tip.x - s.x) < 0.01 && tip.y > s.y && tip.y < s.y + s.height),
      "HANDOFF_TIP_AT_TARGET_BOUNDARY",
    ).toBe(true);
  }
});
for (const kind of ["alt", "opt", "loop"] as const)
  test(`sequence ${kind} frame and guard retain readable operand spacing`, async () => {
    setup();
    const source = JSON.stringify({
      ...axisExamples.sequence,
      axis: {
        ...axisExamples.sequence.axis,
        fragments: [
          {
            kind,
            from: 0,
            to: 2,
            guard: "ORDER READY",
            ...(kind === "alt" ? { elseAt: 2, elseGuard: "WAIT" } : {}),
          },
        ],
      },
    });
    mount(source, "light");
    await ready();
    const svg = host.querySelector<SVGSVGElement>("figure>svg")!;
    inspect(svg);
    expect(svg.querySelector('[data-axis="fragment"]')).not.toBeNull();
    const labels = [...svg.querySelectorAll<SVGTextElement>("text")];
    const operator = labels.find((t) => t.textContent === kind.toUpperCase())!.getBBox(),
      guard = labels.find((t) => t.textContent === "ORDER READY")!.getBBox(),
      message = labels.find((t) => t.textContent === "RELEASE ORDER")!.getBBox();
    expect(message.y, "GUARD_BEFORE_FIRST_MESSAGE_LABEL").toBeGreaterThanOrEqual(
      guard.y + guard.height + 16,
    );
    expect(guard.x).toBeGreaterThan(operator.x + operator.width);
    expect(svg.querySelectorAll('[data-axis="fragment-divider"]').length).toBe(
      kind === "alt" ? 1 : 0,
    );
    await expect(page.elementLocator(host)).toMatchScreenshot(`axis-sequence-${kind}`);
    await commands.diagramCapture('[data-content-renderer="diagram"]', `axis-sequence-${kind}`);
  });

test("axis semantic nodes retain keyboard wiki navigation and incident highlighting", async () => {
  setup();
  const spec = structuredClone(axisExamples.sequence);
  Object.assign(spec.nodes[0]!, { link: "[[raft-build]]" });
  const paths: string[] = [];
  root.stores.file.setState({
    wikilinkMap: { "raft-build": "notes/raft-build.md" },
    wikilinkLoaded: true,
    openFile: async (path) => {
      paths.push(path);
    },
  });
  mount(JSON.stringify(spec), "light");
  await ready();
  const svg = host.querySelector<SVGSVGElement>("figure>svg")!,
    node = svg.querySelector<SVGGElement>('[data-diagram-node="zeus"]')!;
  expect(node, "AXIS_LINKED_NODE_METADATA").not.toBeNull();
  node.focus();
  await expect.poll(() => document.activeElement).toBe(node);
  expect(getComputedStyle(node.querySelector(".bk-diagram-node-focus")!).visibility).toBe(
    "visible",
  );
  expect(svg.querySelector("[data-highlighted]"), "AXIS_INCIDENT_EDGE_HIGHLIGHT").not.toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(paths).toEqual(["notes/raft-build.md"]);
  const name = [...svg.querySelectorAll("text")].find((t) => t.textContent === "Zeus")!;
  const hitRect = name.getBoundingClientRect(),
    point = { x: hitRect.x + hitRect.width / 2, y: hitRect.y + hitRect.height / 2 },
    hit = document.elementFromPoint(point.x, point.y);
  expect(node.contains(hit), "AXIS_NAME_HIT_TARGET").toBe(true);
  await commands.overlayMouse(point);
  expect(paths, "AXIS_NAME_CLICK_NAVIGATES").toEqual([
    "notes/raft-build.md",
    "notes/raft-build.md",
  ]);
  const activations = [...svg.querySelectorAll<SVGRectElement>('[data-axis="activation"]')],
    lifelines = [...svg.querySelectorAll<SVGLineElement>('[data-axis="lifeline"]')];
  for (const bar of activations) {
    const box = bar.getBBox();
    expect(box.width).toBe(8);
    expect(
      lifelines.some((l) => Math.abs(Number(l.getAttribute("x1")) - box.x - 4) < 0.001),
      "ACTIVATION_CENTERED_ON_LIFELINE",
    ).toBe(true);
  }
  for (const message of svg.querySelectorAll<SVGLineElement>('line[data-axis="message"]')) {
    for (const key of ["x1", "x2"]) {
      const x = Number(message.getAttribute(key));
      expect(
        lifelines.some((l) => Math.abs(Math.abs(Number(l.getAttribute("x1")) - x) - 4) < 0.001),
        "MESSAGE_MEETS_ACTIVATION_EDGE",
      ).toBe(true);
    }
  }
});
