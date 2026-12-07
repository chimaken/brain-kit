import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import { capture, deepNote, voyageNote } from "../../fixtures/google-note-bodies.js";
import { GoogleNoteBodyCard } from "../../src/google/GoogleNoteBodyCard.js";
import { stage } from "../_stage.js";
import { card, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * Brain's note card (#5126; ruling 7, Nov 30 Q12). A write that would put a
 * mail from this chat into the brain word for word, forty words or more in a
 * row, stops here: the card says where it goes, how many words repeat the
 * mail, and that the text is committed and pushed where disconnecting Google
 * cannot remove it, and offers Write it once and Don't write. Answered, it is
 * one line, as the other Google cards are.
 */
const meta = preview.meta({
  title: "Gmail/GoogleNoteBodyCard",
  component: GoogleNoteBodyCard,
  decorators: [stage],
  args: { ...voyageNote, onAnswer: fn() },
});

const choiceNames = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-google-note-choices] [data-bk-button]")].map((b) => b.getAttribute("aria-label") ?? "");
const fact = (root: HTMLElement, name: string) => root.querySelector<HTMLElement>(`[data-google-note-${name}]`)!.textContent;

/** A note about the voyage: where it goes, how much repeats the mail, what writing it means, and the two choices. */
export const Pending = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(canvas.getByRole("group", { name: "Brain asks: Write a whole mail into your brain?" })).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Write a whole mail into your brain?" })).toBeVisible();
    await expect(fact(canvasElement, "path"), "NOTE_CARD_NAMES_PATH").toBe("notes/voyage-to-pylos.md");
    await expect(fact(canvasElement, "words"), "NOTE_CARD_COUNTS_WORDS").toBe("112 words, word for word");
    await expect(fact(canvasElement, "ask"), "NOTE_CARD_SAYS_GIT_HISTORY").toBe(
      "Brain commits and pushes your notes, so the full text stays in your Git history. Disconnecting Google can't remove it.");
    await expect(choiceNames(canvasElement), "NOTE_CARD_TWO_CHOICES").toEqual(["Write it once: this whole mail goes into the note", "Don't write, nothing enters your brain"]);
    await expect(fact(canvasElement, "note"), "NOTE_CARD_ONCE").toBe("Only this write, exactly as it is. A later write asks again.");
  },
});
export const PendingNarrow = Pending.extend({ ...narrow });

/** A deep path and a long letter: the path wraps inside the card at 320px, and the count is grouped. */
export const DeepPath = meta.story({
  args: deepNote,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(fact(canvasElement, "path")).toBe(deepNote.path);
    await expect(fact(canvasElement, "words")).toBe("1,840 words, word for word");
  },
});
export const DeepPathNarrow = DeepPath.extend({ ...narrow });

/** A capture that names no file: the card says so rather than invent a path. */
export const Capture = meta.story({
  args: capture,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(fact(canvasElement, "path"), "NOTE_CARD_UNNAMED_PATH").toBe("A file the write does not name");
  },
});

/** Write it once and Don't write each answer once, with their own value. */
export const Answers = meta.story({
  ...desktop,
  play: async ({ args, canvas }) => {
    await canvas.getByRole("button", { name: "Write it once: this whole mail goes into the note" }).click();
    await expect(args.onAnswer, "NOTE_CARD_WRITE").toHaveBeenLastCalledWith("write");
    await canvas.getByRole("button", { name: "Don't write, nothing enters your brain" }).click();
    await expect(args.onAnswer, "NOTE_CARD_DECLINE").toHaveBeenLastCalledWith("decline");
    await expect(args.onAnswer).toHaveBeenCalledTimes(2);
  },
});

/** Written: one line, no choice offered again. */
export const Written = meta.story({
  args: { answer: "write" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const line = canvasElement.querySelector<HTMLElement>("[data-google-note-line]")!;
    await expect(line.textContent).toBe("Written · Whole mail · notes/voyage-to-pylos.md");
    const text = line.querySelector<HTMLElement>("[data-google-note-line-text]")!;
    await expect(text.getBoundingClientRect().height, "NOTE_ANSWERED_ONE_LINE").toBeLessThan(1.5 * parseFloat(getComputedStyle(text).lineHeight));
    await expect(card(canvasElement).querySelector("[data-google-note-choices]"), "no choice is offered again").toBeNull();
  },
});
export const WrittenNarrow = Written.extend({ ...narrow });

/** Don't write: one line saying nothing was written. */
export const NotWritten = meta.story({
  args: { answer: "decline" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(canvasElement.querySelector("[data-google-note-line]")!.textContent).toBe("Not written · Whole mail · notes/voyage-to-pylos.md");
  },
});
export const NotWrittenNarrow = NotWritten.extend({ ...narrow });

/** Closed with no answer from this screen: its own words, no choice claimed. */
export const Expired = meta.story({
  args: { closed: "expired" },
  ...desktop,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("[data-google-note-line]")!.textContent).toBe("Ended without an answer · Whole mail · notes/voyage-to-pylos.md");
  },
});

/** The answered line opens to the whole card, with what was chosen and no buttons. */
export const WrittenOpen = meta.story({
  args: { answer: "write" },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    const line = canvas.getByRole("button", { name: /^Written/ });
    await expect(line).toHaveAttribute("aria-expanded", "false");
    await line.click();
    await expect(line).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByRole("heading", { name: "Write a whole mail into your brain?" })).toBeVisible();
    await expect(fact(canvasElement, "answer")).toBe("You let this one write go in as it was. A later write asks again.");
    await expect(canvasElement.querySelector("[data-google-note-choices]")).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const WrittenOpenNarrow = WrittenOpen.extend({ ...narrow });
