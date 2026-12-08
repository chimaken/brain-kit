import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { commands } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import type { ToolCall } from "../../src/stores/chat-store.js";
import type { RendererPack } from "@schlessera/brain-ui-sdk/client";

// #5242: a step's rail dot sits on its header's first text line, whatever
// makes the header row taller than the header button.
// A renderer icon that ignores the className it is handed draws at 32px.
function Oar() {
  return (
    <svg data-oar="" width="32" height="32" viewBox="0 0 32 32">
      <rect width="32" height="32" />
    </svg>
  );
}
const sirens: RendererPack = {
  renderers: [
    { match: "odyssey_sirens", label: () => "Steering past the sirens of Anthemoessa" },
    { match: "odyssey_oar", label: () => "Oar", icon: Oar },
    { match: "odyssey_log", label: () => "odyssey_inspect_navigation_log" },
    { match: "odyssey_blank", label: () => "Inspect the fleet navigation log", icon: () => null },
    {
      match: "odyssey_hidden",
      label: () => "Inspect the fleet navigation log",
      icon: ({ className }: { className?: string }) => (
        <svg className={className} style={{ display: "none" }} />
      ),
    },
    { match: "odyssey_fleet", label: () => "odyssey_inspect_navigation_log_for_the_fleet" },
  ],
};

let renderer: Root | undefined,
  root: BrainUiRoot | undefined,
  host: HTMLDivElement | undefined,
  extra: HTMLStyleElement | undefined,
  styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
afterEach(() => {
  document.documentElement.style.fontSize = "";
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  extra?.remove();
  renderer = undefined;
  extra = undefined;
  root = undefined;
  host = undefined;
});

function call(id: string, name: string): ToolCall {
  return { id, name, input: {}, inputJson: "{}", status: "complete", output: `${id} output` };
}
function mount(width: number, calls: ToolCall[], css = "") {
  root = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("no lookup");
    },
  });
  root.renderers.register(sirens);
  host = document.createElement("div");
  host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
  extra = document.createElement("style");
  extra.textContent = css;
  document.head.append(extra);
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={root!}>
        <ToolCallTimeline live toolCalls={calls} onApproval={() => {}} />
      </BrainUiProvider>,
    ),
  );
}
/** Vertical offset of the dot's centre from the centre of the label's first line box. */
function offset(id: string) {
  const entry = host!.querySelector<HTMLElement>(`[data-tool-call="${id}"]`)!;
  const dot = entry.querySelector<HTMLElement>("[data-timeline-dot]")!.getBoundingClientRect();
  const label = entry.querySelector<HTMLElement>("button .font-medium")!;
  const range = document.createRange();
  range.selectNodeContents(label);
  const first = range.getClientRects()[0]!;
  return {
    delta: Math.abs(dot.top + dot.height / 2 - (first.top + first.height / 2)),
    lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
  };
}

// The header row is the button's parent; the dot is never inside it on main.
const TALL = '[data-tool-call="tall"] > div:has(button) { min-height: 44px; }';
function tallPremise() {
  const tall = host!.querySelector<HTMLElement>('[data-tool-call="tall"] > div:has(button)')!;
  expect(
    tall.getBoundingClientRect().height,
    "the premise: the row is taller than its button",
  ).toBeGreaterThan(tall.querySelector("button")!.getBoundingClientRect().height + 8);
}

test("the dot centres on the header's text line in a plain row and in a row grown taller than its button", () => {
  // A 44px row is what a safety mark or any 44px sibling makes of it.
  mount(720, [call("plain", "Read"), call("tall", "Grep")], TALL);
  tallPremise();
  expect(offset("plain").delta, "PLAIN_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  expect(offset("tall").delta, "TALL_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  // The icon stays centred on the same first line as it was on main.
  for (const id of ["plain", "tall"]) {
    const entry = host!.querySelector<HTMLElement>(`[data-tool-call="${id}"]`)!;
    const icon = entry.querySelector("button > svg")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(entry.querySelector("button .font-medium")!);
    const line = range.getClientRects()[0]!;
    expect(
      Math.abs(icon.top + icon.height / 2 - (line.top + line.height / 2)),
      "ICON_ON_TEXT_LINE",
    ).toBeLessThanOrEqual(0.5);
  }
  // The dot stays a passive mark: pressing it reaches no control.
  for (const id of ["plain", "tall"]) {
    const dot = host!
      .querySelector(`[data-tool-call="${id}"] [data-timeline-dot]`)!
      .getBoundingClientRect();
    expect(
      document
        .elementFromPoint(dot.left + dot.width / 2, dot.top + dot.height / 2)
        ?.closest("button, [role=button]") ?? null,
      "DOT_IS_NOT_A_CONTROL",
    ).toBeNull();
  }
});

test("the dot stays on the text line at a 24px root font", () => {
  document.documentElement.style.fontSize = "24px";
  mount(720, [call("plain", "Read"), call("tall", "Grep")], TALL.replace("44px", "66px"));
  tallPremise();
  expect(offset("plain").delta, "LARGE_ROOT_PLAIN_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  expect(offset("tall").delta, "LARGE_ROOT_TALL_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
});

test("a renderer icon that ignores its size does not move the text line off the dot, and is drawn whole", () => {
  mount(720, [call("oar", "odyssey_oar")]);
  const oar = host!.querySelector<SVGElement>("[data-oar]")!.getBoundingClientRect();
  expect(
    [oar.width, oar.height],
    "the premise: the oversized icon renders at its own size",
  ).toEqual([32, 32]);
  expect(offset("oar").delta, "OVERSIZED_ICON_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  for (const [x, y] of [
    [oar.left + 2, oar.top + 2],
    [oar.right - 2, oar.bottom - 2],
  ]) {
    expect(
      document.elementFromPoint(x!, y!)?.closest("[data-oar]"),
      "OVERSIZED_ICON_NOT_CROPPED",
    ).not.toBeNull();
  }
});

for (const rootPx of [12, 14])
  test(`a pending step's approval badge does not move the text line off the dot at a ${rootPx}px root font`, () => {
    document.documentElement.style.fontSize = `${rootPx}px`;
    mount(720, [{ ...call("tall", "Read"), status: "pending_approval", output: undefined }], TALL);
    tallPremise();
    expect(
      host!.querySelector('[data-tool-call="tall"] button')!.textContent,
      "the premise: the badge renders",
    ).toContain("Approval needed");
    expect(offset("tall").delta, "PENDING_BADGE_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  });

test("a header whose label wraps keeps the dot on its first line", () => {
  mount(200, [call("wrapped", "odyssey_sirens")]);
  const { delta, lines } = offset("wrapped");
  expect(lines, "the premise: the label wraps").toBeGreaterThan(1);
  expect(delta, "WRAPPED_LABEL_DOT_ON_FIRST_LINE").toBeLessThanOrEqual(1);
});

// The header row's last child stands in for a safety mark: a 44px control at
// the row's end. Both cases hold on main's markup, and each fails one wrong
// wrapper: `min-w-0` shrinks the button below contents that fit, `flex-1`
// grows it past its row for an unbreakable label.
const SIBLING =
  '[data-tool-call] > div:has(button)::after { content: ""; display: block; flex: none; width: 44px; height: 44px; }';
test("a header whose contents fit keeps every part inside its button beside a 44px sibling", () => {
  mount(320, [call("log", "odyssey_log")], SIBLING);
  const button = host!.querySelector<HTMLElement>('[data-tool-call="log"] button')!;
  const trailing = button.querySelector(":scope > span.ml-auto")!.getBoundingClientRect();
  expect(trailing.right, "HEADER_PARTS_INSIDE_BUTTON").toBeLessThanOrEqual(
    button.getBoundingClientRect().right + 0.5,
  );
});

test("an unbreakable label never widens the header button past its row", () => {
  mount(320, [call("fleet", "odyssey_fleet")], SIBLING);
  const row = host!
    .querySelector<HTMLElement>('[data-tool-call="fleet"] > div:has(button)')!
    .getBoundingClientRect();
  const button = host!
    .querySelector<HTMLElement>('[data-tool-call="fleet"] button')!
    .getBoundingClientRect();
  expect(button.right, "HEADER_BUTTON_WITHIN_ROW").toBeLessThanOrEqual(row.right + 0.5);
});

for (const id of ["blank", "hidden"])
  test(`a renderer icon that draws nothing (${id}) takes no space before the label`, () => {
    mount(720, [call(id, `odyssey_${id}`)]);
    const button = host!.querySelector<HTMLElement>(`[data-tool-call="${id}"] button`)!;
    const label = button.querySelector<HTMLElement>(".font-medium")!;
    // px-2: the label starts at the button's padding, as a bare null icon left it.
    expect(
      label.getBoundingClientRect().left - button.getBoundingClientRect().left,
      "NULL_ICON_TAKES_NO_GAP",
    ).toBeCloseTo(8, 0);
  });
