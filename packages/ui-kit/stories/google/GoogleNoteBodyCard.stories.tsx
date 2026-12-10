import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import {
  SOURCE_LINE,
  VOYAGE_LETTER,
  capture,
  deepNote,
  fullRecordNote,
  sourcedNote,
  unverifiedNote,
  updateNote,
  voyageNote,
} from "../../fixtures/google-note-bodies.js";
import { GoogleNoteBodyCard } from "../../src/google/GoogleNoteBodyCard.js";
import { stage } from "../_stage.js";
import { card, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * Brain's note card (#5126; ruling 7, Nov 30 Q12). A write that would put a
 * mail from this chat into the brain word for word, forty words or more in a
 * row, stops here: the card says where it goes, how many words repeat the
 * mail, shows the write itself as plain text in a region that scrolls past a
 * height and takes keyboard focus, says the text is committed and pushed
 * where disconnecting Google cannot remove it, and offers Write it once and
 * Don't write. A write Brain cannot check (its record of the chat's mail is
 * incomplete) says so instead. Answered, it is one line, as the other Google
 * cards are.
 */
const meta = preview.meta({
  title: "Gmail/GoogleNoteBodyCard",
  component: GoogleNoteBodyCard,
  decorators: [stage],
  args: { ...voyageNote, onAnswer: fn() },
});

const choiceNames = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-google-note-choices] [data-bk-button]")].map(
    (b) => b.getAttribute("aria-label") ?? "",
  );
const fact = (root: HTMLElement, name: string) =>
  root.querySelector<HTMLElement>(`[data-google-note-${name}]`)!.textContent;
const region = (root: HTMLElement) =>
  root.querySelector<HTMLElement>("[data-google-note-preview]")!;
const partTexts = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("[data-google-note-part-text]")].map(
    (part) => part.textContent,
  );

/** The preview is the write as plain text, in a region the keyboard reaches and that scrolls past a height rather than growing the card. */
async function showsTheWrite(root: HTMLElement, texts: string[]) {
  const preview = region(root);
  await expect(partTexts(root), "NOTE_CARD_SHOWS_THE_WRITE").toEqual(texts);
  await expect(preview, "NOTE_PREVIEW_IS_A_NAMED_REGION").toHaveAccessibleName(
    "The write, exactly as it would enter your brain",
  );
  preview.focus();
  await expect(document.activeElement, "NOTE_PREVIEW_KEYBOARD_REACHABLE").toBe(preview);
  // `bk-ut-pre`'s 240px, with its padding and border.
  await expect(
    preview.getBoundingClientRect().height,
    "NOTE_PREVIEW_HEIGHT_BOUNDED",
  ).toBeLessThanOrEqual(260);
  await expect(getComputedStyle(preview).whiteSpace, "NOTE_PREVIEW_KEEPS_LINE_BREAKS").toBe(
    "pre-wrap",
  );
}

/** A note about the voyage: where it goes, how much repeats the mail, what writing it means, and the two choices. */
export const Pending = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("group", { name: "Brain asks: Write a whole mail into your brain?" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("heading", { name: "Write a whole mail into your brain?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "path"), "NOTE_CARD_NAMES_PATH").toBe(
      "notes/voyage-to-pylos.md",
    );
    await expect(fact(canvasElement, "words"), "NOTE_CARD_COUNTS_WORDS").toBe(
      "112 words, word for word",
    );
    await expect(fact(canvasElement, "ask"), "NOTE_CARD_SAYS_GIT_HISTORY").toBe(
      "Brain commits and pushes your notes, so the full text stays in your Git history. Disconnecting Google can't remove it.",
    );
    await expect(choiceNames(canvasElement), "NOTE_CARD_TWO_CHOICES").toEqual([
      "Write it once: this whole mail goes into the note",
      "Don't write, nothing enters your brain",
    ]);
    await expect(fact(canvasElement, "note"), "NOTE_CARD_ONCE").toBe(
      "Only this write, exactly as it is. A later write asks again.",
    );
    await showsTheWrite(canvasElement, [`# Voyage to Pylos\n\n${VOYAGE_LETTER}`]);
  },
});
export const PendingNarrow = Pending.extend({ ...narrow });

/** An update spread over several fields: each is shown under its own name, in the order the write puts them. */
export const Fields = meta.story({
  args: updateNote,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      [...canvasElement.querySelectorAll("[data-google-note-part-field]")].map(
        (name) => name.textContent,
      ),
      "NOTE_CARD_NAMES_EACH_FIELD",
    ).toEqual(["tags", "summary", "append_content"]);
    await showsTheWrite(
      canvasElement,
      updateNote.preview.map((part) => part.text),
    );
  },
});
export const FieldsNarrow = Fields.extend({ ...narrow });

/** A write Brain cannot check: the chat's record of its mail is incomplete, so the card says so and shows the text to read instead. */
export const Unverified = meta.story({
  args: unverifiedNote,
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("heading", { name: "Write this into your brain unchecked?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "why"), "NOTE_UNVERIFIED_WHY").toBe(
      "Brain can't tell whether this write copies a mail: its record of the mail this chat read is incomplete. Read the text below before it goes in.",
    );
    await expect(fact(canvasElement, "words"), "NOTE_UNVERIFIED_COUNTS").toBe(
      "58 words, unchecked",
    );
    await expect(choiceNames(canvasElement), "NOTE_UNVERIFIED_CHOICES").toEqual([
      "Write it once: this text goes into the note unchecked",
      "Don't write, nothing enters your brain",
    ]);
    await showsTheWrite(
      canvasElement,
      unverifiedNote.preview.map((part) => part.text),
    );
  },
});
export const UnverifiedNarrow = Unverified.extend({ ...narrow });

/** A write Brain cannot check because this chat has read more mail than its record holds (#5612): the card names that cause. */
export const UnverifiedFull = meta.story({
  args: fullRecordNote,
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("heading", { name: "Write this into your brain unchecked?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "why"), "NOTE_FULL_RECORD_WHY").toBe(
      "Brain can't tell whether this write copies a mail: this chat has read more mail than its record can hold. Read the text below before it goes in.",
    );
    await showsTheWrite(
      canvasElement,
      fullRecordNote.preview.map((part) => part.text),
    );
  },
});
export const UnverifiedFullNarrow = UnverifiedFull.extend({ ...narrow });

/** A note that ends with its source line (#5612): Gmail's web link is the text it is, never a link, and wraps inside the card at 320px. */
export const SourceLine = meta.story({
  args: sourcedNote,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await showsTheWrite(
      canvasElement,
      sourcedNote.preview.map((part) => part.text),
    );
    await expect(region(canvasElement).textContent, "NOTE_CARD_SHOWS_THE_SOURCE_LINE").toContain(
      SOURCE_LINE,
    );
    await expect(region(canvasElement).querySelector("a"), "NOTE_CARD_LINK_IS_TEXT").toBeNull();
  },
});
export const SourceLineNarrow = SourceLine.extend({ ...narrow });

/** A deep path and a long letter: the path wraps inside the card at 320px, and the count is grouped. */
export const DeepPath = meta.story({
  args: deepNote,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(fact(canvasElement, "path")).toBe(deepNote.path);
    await expect(fact(canvasElement, "words")).toBe("1,840 words, word for word");
    await showsTheWrite(
      canvasElement,
      deepNote.preview.map((part) => part.text),
    );
    await expect(fact(canvasElement, "omitted"), "NOTE_CARD_SAYS_WHAT_IS_LEFT_OUT").toBe(
      "Cut to fit · 9,412 more characters not shown",
    );
    // Twelve days of letters are longer than the region: they scroll inside it, and the card does not grow.
    await expect(region(canvasElement).scrollHeight, "NOTE_PREVIEW_SCROLLS").toBeGreaterThan(
      region(canvasElement).clientHeight,
    );
  },
});
export const DeepPathNarrow = DeepPath.extend({ ...narrow });

/** A capture that names no file: the card says so rather than invent a path. */
export const Capture = meta.story({
  args: capture,
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(fact(canvasElement, "path"), "NOTE_CARD_UNNAMED_PATH").toBe(
      "A file the write does not name",
    );
  },
});

/** Write it once and Don't write each answer once, with their own value. */
export const Answers = meta.story({
  ...desktop,
  play: async ({ args, canvas }) => {
    await canvas
      .getByRole("button", { name: "Write it once: this whole mail goes into the note" })
      .click();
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
    await expect(text.getBoundingClientRect().height, "NOTE_ANSWERED_ONE_LINE").toBeLessThan(
      1.5 * parseFloat(getComputedStyle(text).lineHeight),
    );
    await expect(
      card(canvasElement).querySelector("[data-google-note-choices]"),
      "no choice is offered again",
    ).toBeNull();
  },
});
export const WrittenNarrow = Written.extend({ ...narrow });

/** Don't write: one line saying nothing was written. */
export const NotWritten = meta.story({
  args: { answer: "decline" },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(canvasElement.querySelector("[data-google-note-line]")!.textContent).toBe(
      "Not written · Whole mail · notes/voyage-to-pylos.md",
    );
  },
});
export const NotWrittenNarrow = NotWritten.extend({ ...narrow });

/** Closed with no answer from this screen: its own words, no choice claimed. */
export const Expired = meta.story({
  args: { closed: "expired" },
  ...desktop,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("[data-google-note-line]")!.textContent).toBe(
      "Ended without an answer · Whole mail · notes/voyage-to-pylos.md",
    );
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
    await expect(
      canvas.getByRole("heading", { name: "Write a whole mail into your brain?" }),
    ).toBeVisible();
    await expect(fact(canvasElement, "answer")).toBe(
      "You let this one write go in as it was. A later write asks again.",
    );
    await expect(canvasElement.querySelector("[data-google-note-choices]")).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const WrittenOpenNarrow = WrittenOpen.extend({ ...narrow });
