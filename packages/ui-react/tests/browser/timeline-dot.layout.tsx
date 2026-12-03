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
function Oar() { return <svg data-oar="" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" /></svg>; }
const sirens: RendererPack = { renderers: [
  { match: "odyssey_sirens", label: () => "Steering past the sirens of Anthemoessa" },
  { match: "odyssey_oar", label: () => "Oar", icon: Oar },
  { match: "odyssey_log", label: () => "odyssey_inspect_navigation_log" },
] };

let renderer: Root | undefined, root: BrainUiRoot | undefined, host: HTMLDivElement | undefined, extra: HTMLStyleElement | undefined, styles: HTMLStyleElement;
beforeAll(async () => { styles = document.createElement("style"); styles.textContent = await commands.formConsumerStyles(); document.head.append(styles); });
afterAll(() => styles.remove());
afterEach(() => { document.documentElement.style.fontSize = ""; if (renderer) flushSync(() => renderer!.unmount()); root?.dispose(); host?.remove(); extra?.remove(); renderer = undefined; extra = undefined; root = undefined; host = undefined; });

function call(id: string, name: string): ToolCall {
  return { id, name, input: {}, inputJson: "{}", status: "complete", output: `${id} output` };
}
function mount(width: number, calls: ToolCall[], css = "") {
  root = createBrainUiRoot({ storage: null, request: async () => { throw new Error("no lookup"); } });
  root.renderers.register(sirens);
  host = document.createElement("div"); host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
  extra = document.createElement("style"); extra.textContent = css; document.head.append(extra);
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() => renderer!.render(<BrainUiProvider root={root!}><ToolCallTimeline live toolCalls={calls} onApproval={() => {}} /></BrainUiProvider>));
}
/** Vertical offset of the dot's centre from the centre of the label's first line box. */
function offset(id: string) {
  const entry = host!.querySelector<HTMLElement>(`[data-tool-call="${id}"]`)!;
  const dot = entry.querySelector<HTMLElement>("[data-timeline-dot]")!.getBoundingClientRect();
  const label = entry.querySelector<HTMLElement>("button .font-medium")!;
  const range = document.createRange(); range.selectNodeContents(label);
  const first = range.getClientRects()[0]!;
  return { delta: Math.abs((dot.top + dot.height / 2) - (first.top + first.height / 2)), lines: new Set([...range.getClientRects()].map(r => Math.round(r.top))).size };
}

// The header row is the button's parent; the dot is never inside it on main.
const TALL = '[data-tool-call="tall"] > div:has(button) { min-height: 44px; }';
function tallPremise() {
  const tall = host!.querySelector<HTMLElement>('[data-tool-call="tall"] > div:has(button)')!;
  expect(tall.getBoundingClientRect().height, "the premise: the row is taller than its button").toBeGreaterThan(tall.querySelector("button")!.getBoundingClientRect().height + 8);
}

test("the dot centres on the header's text line in a plain row and in a row grown taller than its button", () => {
  // A 44px row is what a safety mark or any 44px sibling makes of it.
  mount(720, [call("plain", "Read"), call("tall", "Grep")], TALL);
  tallPremise();
  expect(offset("plain").delta, "PLAIN_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  expect(offset("tall").delta, "TALL_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  // The dot stays a passive mark: pressing it reaches no control.
  for (const id of ["plain", "tall"]) {
    const dot = host!.querySelector(`[data-tool-call="${id}"] [data-timeline-dot]`)!.getBoundingClientRect();
    expect(document.elementFromPoint(dot.left + dot.width / 2, dot.top + dot.height / 2)?.closest("button, [role=button]") ?? null, "DOT_IS_NOT_A_CONTROL").toBeNull();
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
  expect([oar.width, oar.height], "the premise: the oversized icon renders at its own size").toEqual([32, 32]);
  expect(offset("oar").delta, "OVERSIZED_ICON_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  for (const [x, y] of [[oar.left + 2, oar.top + 2], [oar.right - 2, oar.bottom - 2]]) {
    expect(document.elementFromPoint(x!, y!)?.closest("[data-oar]"), "OVERSIZED_ICON_NOT_CROPPED").not.toBeNull();
  }
});

for (const rootPx of [12, 14]) test(`a pending step's approval badge does not move the text line off the dot at a ${rootPx}px root font`, () => {
  document.documentElement.style.fontSize = `${rootPx}px`;
  mount(720, [{ ...call("tall", "Read"), status: "pending_approval", output: undefined }], TALL);
  tallPremise();
  expect(host!.querySelector('[data-tool-call="tall"] button')!.textContent, "the premise: the badge renders").toContain("Approval needed");
  expect(offset("tall").delta, "PENDING_BADGE_DOT_ON_TEXT").toBeLessThanOrEqual(1);
});

test("a header whose label wraps keeps the dot on its first line", () => {
  mount(200, [call("wrapped", "odyssey_sirens")]);
  const { delta, lines } = offset("wrapped");
  expect(lines, "the premise: the label wraps").toBeGreaterThan(1);
  expect(delta, "WRAPPED_LABEL_DOT_ON_FIRST_LINE").toBeLessThanOrEqual(1);
});

test("a header narrower than its contents keeps every part inside the button", () => {
  // A long unbreakable label in a narrow column: the header must not shrink
  // below its contents, or its trailing parts slide under the row's sibling.
  mount(200, [call("log", "odyssey_log")]);
  const button = host!.querySelector<HTMLElement>('[data-tool-call="log"] button')!;
  const check = button.querySelector(":scope > span.ml-auto")!.getBoundingClientRect();
  expect(check.right, "HEADER_PARTS_INSIDE_BUTTON").toBeLessThanOrEqual(button.getBoundingClientRect().right + 0.5);
});
