/// <reference types="@vitest/browser/matchers" />
/**
 * #4217: Undo in the turn journal, curated paint at 320px and the 680px
 * desktop column, paper and dark. Undo owns the Undo control beside a row and
 * the row it leaves undone; Refused owns the host's explanation under a row;
 * States owns every reason's muted line; Unknown owns the list of changes
 * that may have happened, its ids wrapping in mono. Receipt owns the Google
 * outward receipt's Undo beside the reversible list in one scope, and the
 * receipt it leaves undone; ReceiptRunning owns the receipt's Undoing… with
 * the reversible Undo held; ReceiptRefused owns the host's explanation under
 * a receipt; ReceiptStates owns a receipt's muted reasons; Unverified owns
 * the rows that keep their last word while Undo is held (#5599). Each story's play
 * runs before its capture, so each baseline is the state the play ends in.
 * Review captures include every scenario at both widths.
 */
import { describe, expect, test } from "vitest";
import { commands, page } from "vitest/browser";

import * as stories from "../../stories/google/GoogleJournalUndo.stories.js";

interface Runnable {
  run: (context?: { globals?: Record<string, unknown> }) => Promise<void>;
}
const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;
const STORIES = (Object.entries(stories) as [string, unknown][]).filter(
  (entry): entry is [string, Runnable] =>
    typeof (entry[1] as unknown as Runnable).run === "function",
);

async function runAt(
  story: Runnable,
  width: number,
  theme: "dark" | "light",
  body: (frame: HTMLElement) => Promise<void>,
) {
  const before = { width: window.innerWidth, height: window.innerHeight };
  const outer = await commands.formViewport(width === 320 ? 320 : 760, 1000);
  try {
    await page.viewport(width === 320 ? 320 : 760, 1000);
    await story.run({ globals: { theme } });
    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(getComputedStyle(document.documentElement).colorScheme).toBe(theme);
    const frame = document.querySelector<HTMLElement>("[data-google-journal-frame]")!;
    expect(frame.getBoundingClientRect().width).toBe(width);
    await body(frame);
  } finally {
    await page.viewport(before.width, before.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  }
}

const BASELINES = [
  [stories.UndoNarrow, "google-journal-undo-phone", 320],
  [stories.Undo, "google-journal-undo-desktop", 680],
  [stories.RefusedNarrow, "google-journal-undo-refused-phone", 320],
  [stories.StatesNarrow, "google-journal-undo-states-phone", 320],
  [stories.UnknownNarrow, "google-journal-unknown-phone", 320],
  [stories.ReceiptNarrow, "google-journal-undo-receipt-phone", 320],
  [stories.Receipt, "google-journal-undo-receipt-desktop", 680],
  [stories.ReceiptRunningNarrow, "google-journal-undo-receipt-running-phone", 320],
  [stories.ReceiptRefusedNarrow, "google-journal-undo-receipt-refused-phone", 320],
  [stories.ReceiptStatesNarrow, "google-journal-undo-receipt-states-phone", 320],
  [stories.UnverifiedNarrow, "google-journal-undo-unverified-phone", 320],
] as const;

describe("baselines", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const [story, name, width] of BASELINES) {
      test(`${name}${theme === "light" ? ", on paper" : ""}`, async () => {
        await runAt(story as unknown as Runnable, width, theme, async (frame) => {
          await expect(frame).toMatchScreenshot(
            `${name}${theme === "light" ? "-light" : ""}`,
            TOLERANCE,
          );
        });
      });
    }
  }
});

describe("review captures", () => {
  test("every scenario has both widths", () => {
    expect(STORIES.map(([name]) => name).sort()).toEqual([
      "FocusAfterUndo",
      "FocusAfterUndoNarrow",
      "Receipt",
      "ReceiptNarrow",
      "ReceiptRefused",
      "ReceiptRefusedNarrow",
      "ReceiptRunning",
      "ReceiptRunningNarrow",
      "ReceiptStates",
      "ReceiptStatesNarrow",
      "Refused",
      "RefusedNarrow",
      "States",
      "StatesNarrow",
      "Undo",
      "UndoNarrow",
      "Unknown",
      "UnknownNarrow",
      "Unverified",
      "UnverifiedNarrow",
    ]);
  });
  for (const theme of ["dark", "light"] as const) {
    for (const [name, story] of STORIES) {
      const narrow = name.endsWith("Narrow");
      const base = narrow ? name.slice(0, -"Narrow".length) : name;
      const width = narrow ? 320 : 680;
      test(`${base} at ${width}, ${theme === "light" ? "paper" : "dark"}`, async () => {
        await runAt(story, width, theme, async (frame) => {
          await page.screenshot({
            element: frame,
            path: `../../.vitest-attachments/google-journal-undo/${base}-${theme === "light" ? "paper" : "dark"}-${width}.png`,
          });
        });
      });
    }
  }
});
