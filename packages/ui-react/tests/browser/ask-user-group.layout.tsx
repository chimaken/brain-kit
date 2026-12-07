import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { AskUserCard } from "../../src/components/chat/ask-user-card.js";
import type { AskUserQuestion } from "@schlessera/brain-ui-sdk/protocol";

/**
 * Grouped ask-user cards rendered with ui-react's real consumer stylesheet
 * (`tokens.css`, never `theme.css`) must keep the 44 px touch-target rules for
 * both option rows (`.bk-ask-group [data-group-option] > .bk-row`) and the
 * inline Other field (`.bk-ask-group .bk-field`) (#5159).
 */

let renderer: Root | undefined;
let root: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined;
let styles: HTMLStyleElement;
let viewport: { width: number; height: number };
let outer: { width: number; height: number } | undefined;
let themeBefore: string | undefined;

const QUESTIONS: AskUserQuestion[] = [
  {
    header: "Harbour",
    question: "Which harbour first?",
    multiSelect: false,
    options: [
      { label: "Ithaca", description: "" },
      { label: "Pylos", description: "" },
    ],
  },
  {
    header: "Supplies",
    question: "What goes aboard the raft?",
    multiSelect: true,
    options: [
      { label: "Oars", description: "Seasoned pine" },
      { label: "Water", description: "" },
    ],
  },
];

beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});

afterAll(() => styles.remove());

beforeEach(() => {
  viewport = { width: innerWidth, height: innerHeight };
  themeBefore = document.documentElement.dataset.theme;
});

afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = undefined;
  root = undefined;
  host = undefined;
  if (themeBefore === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeBefore;
  await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
});

for (const width of [320, 1280] as const) {
  for (const theme of ["dark", "light"] as const) {
    test(`${theme} ${width}: grouped AskUserCard options and Other field meet the 44 px touch target`, async () => {
      outer = await commands.formViewport(width, 900);
      await page.viewport(width, 900);
      document.documentElement.dataset.theme = theme;

      root = createBrainUiRoot({ storage: null });
      host = document.createElement("div");
      host.style.cssText = `width:${Math.min(width, 720)}px;background:var(--bk-color-canvas);color:var(--bk-color-ink);padding:12px;box-sizing:border-box`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() => {
        renderer!.render(
          <BrainUiProvider root={root!}>
            <AskUserCard
              requestId="req-ithaca-group"
              questions={QUESTIONS}
              onSubmit={() => {}}
              onCancel={() => {}}
            />
          </BrainUiProvider>,
        );
      });

      const group = host.querySelector<HTMLElement>(".bk-ask-group");
      expect(group, "GROUPED_CARD_RENDERED").not.toBeNull();

      const rows = [...group!.querySelectorAll<HTMLElement>("[data-group-option] > .bk-row")];
      expect(rows.length, "ALL_GROUP_OPTIONS_RENDERED").toBe(6);
      for (const row of rows) {
        expect(getComputedStyle(row).minHeight, `OPTION_MIN_HEIGHT (${row.textContent})`).toBe(
          "44px",
        );
        expect(
          getComputedStyle(row).overflowWrap,
          `OPTION_OVERFLOW_WRAP (${row.textContent})`,
        ).toBe("anywhere");
        expect(
          row.getBoundingClientRect().height,
          `OPTION_HEIGHT (${row.textContent})`,
        ).toBeGreaterThanOrEqual(44);
      }

      // Open the inline Other field on the first section to verify `.bk-ask-group .bk-field`.
      const otherOption = rows[2]!;
      await userEvent.click(otherOption);
      const field = group!.querySelector<HTMLElement>(".bk-field");
      expect(field, "OTHER_FIELD_RENDERED").not.toBeNull();
      expect(getComputedStyle(field!).minHeight, "OTHER_FIELD_MIN_HEIGHT").toBe("44px");
      expect(field!.getBoundingClientRect().height, "OTHER_FIELD_HEIGHT").toBeGreaterThanOrEqual(
        44,
      );
    });
  }
}
