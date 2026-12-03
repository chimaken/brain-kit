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
const sirens: RendererPack = { renderers: [{ match: "odyssey_sirens", label: () => "Steering past the sirens of Anthemoessa" }] };

let renderer: Root | undefined, root: BrainUiRoot | undefined, host: HTMLDivElement | undefined, extra: HTMLStyleElement | undefined, styles: HTMLStyleElement;
beforeAll(async () => { styles = document.createElement("style"); styles.textContent = await commands.formConsumerStyles(); document.head.append(styles); });
afterAll(() => styles.remove());
afterEach(() => { if (renderer) flushSync(() => renderer!.unmount()); root?.dispose(); host?.remove(); extra?.remove(); renderer = undefined; extra = undefined; root = undefined; host = undefined; });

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

test("the dot centres on the header's text line in a plain row and in a row grown taller than its button", () => {
  // A 44px row is what a safety mark or any 44px sibling makes of it.
  mount(720, [call("plain", "Read"), call("tall", "Grep")], '[data-tool-call="tall"] > div { min-height: 44px; }');
  const tall = host!.querySelector<HTMLElement>('[data-tool-call="tall"] > div')!;
  expect(tall.getBoundingClientRect().height, "the premise: the row is taller than its button").toBe(44);
  expect(offset("plain").delta, "PLAIN_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
  expect(offset("tall").delta, "TALL_ROW_DOT_ON_TEXT").toBeLessThanOrEqual(1);
});

test("a header whose label wraps keeps the dot on its first line", () => {
  mount(200, [call("wrapped", "odyssey_sirens")]);
  const { delta, lines } = offset("wrapped");
  expect(lines, "the premise: the label wraps").toBeGreaterThan(1);
  expect(delta, "WRAPPED_LABEL_DOT_ON_FIRST_LINE").toBeLessThanOrEqual(1);
});
