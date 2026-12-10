/**
 * Brain's note card as markup (#5126): a pure function of props. A tap's
 * answer, the preview's scrolling and geometry are the stories' play
 * functions under `stories/google/GoogleNoteBodyCard.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GOOGLE_NOTE_BODY_SCHEMA,
  type GoogleNoteBody,
} from "@schlessera/brain-ui-sdk/tool-contracts";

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
} from "../fixtures/google-note-bodies.js";
import { GoogleNoteBodyCard } from "../src/google/GoogleNoteBodyCard.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}
const text = (doc: Document, name: string) =>
  doc.querySelector(`[data-google-note-${name}]`)?.textContent ?? null;
const parts = (doc: Document) =>
  [...doc.querySelectorAll("[data-google-note-part]")].map((part) => ({
    field: part.querySelector("[data-google-note-part-field]")?.textContent ?? null,
    text: part.querySelector("[data-google-note-part-text]")?.textContent ?? null,
  }));

describe("the host's payload is the card", () => {
  // Each fixture is a payload as the host raises it: the contract the host builds the card with parses it, and the card draws every field.
  for (const [name, fixture] of Object.entries({
    voyageNote,
    updateNote,
    deepNote,
    capture,
    unverifiedNote,
    fullRecordNote,
    sourcedNote,
  }))
    test(name, () => {
      const parsed = GOOGLE_NOTE_BODY_SCHEMA.safeParse({ request: "note_body", ...fixture });
      expect(parsed.success, `NOTE_FIXTURE_IS_A_HOST_PAYLOAD ${name}`).toBe(true);
      const { request: _request, ...payload } = parsed.data as GoogleNoteBody;
      const doc = draw(<GoogleNoteBodyCard {...payload} onAnswer={() => {}} />);
      expect(
        parts(doc).map((part) => part.text),
        `NOTE_CARD_SHOWS_THE_WRITE ${name}`,
      ).toEqual(payload.preview.map((part) => part.text));
      expect(
        parts(doc).map((part) => part.field),
        `NOTE_CARD_NAMES_EACH_FIELD ${name}`,
      ).toEqual(payload.preview.length > 1 ? payload.preview.map((part) => part.field) : [null]);
      expect(text(doc, "path"), `NOTE_CARD_NAMES_PATH ${name}`).toBe(
        payload.path ?? "A file the write does not name",
      );
      expect(text(doc, "omitted"), `NOTE_CARD_SAYS_WHAT_IS_LEFT_OUT ${name}`).toBe(
        payload.omitted
          ? `Cut to fit · ${payload.omitted.toLocaleString("en")} more characters not shown`
          : null,
      );
    });
});

describe("the pending card", () => {
  const doc = draw(<GoogleNoteBodyCard {...voyageNote} onAnswer={() => {}} />);
  test("says where the write goes, how much repeats the mail, and that Git history keeps it", () => {
    expect(doc.querySelector("h3")?.textContent, "NOTE_CARD_QUESTION").toBe(
      "Write a whole mail into your brain?",
    );
    expect(text(doc, "path"), "NOTE_CARD_NAMES_PATH").toBe("notes/voyage-to-pylos.md");
    expect(text(doc, "words"), "NOTE_CARD_COUNTS_WORDS").toBe("112 words, word for word");
    expect(text(doc, "ask"), "NOTE_CARD_SAYS_GIT_HISTORY").toBe(
      "Brain commits and pushes your notes, so the full text stays in your Git history. Disconnecting Google can't remove it.",
    );
  });
  test("shows the write itself as plain text in a scroll region the keyboard reaches", () => {
    const region = doc.querySelector<HTMLElement>("[data-google-note-preview]");
    expect(region?.getAttribute("role"), "NOTE_PREVIEW_IS_A_REGION").toBe("region");
    expect(region?.getAttribute("aria-label"), "NOTE_PREVIEW_NAMED").toBe(
      "The write, exactly as it would enter your brain",
    );
    expect(region?.getAttribute("tabindex"), "NOTE_PREVIEW_KEYBOARD_REACHABLE").toBe("0");
    expect(region?.classList.contains("bk-ut-pre"), "NOTE_PREVIEW_SCROLLS_PAST_A_HEIGHT").toBe(
      true,
    );
    expect(
      region?.querySelector("a, img, input, textarea, [contenteditable]"),
      "NOTE_PREVIEW_INERT",
    ).toBeNull();
    expect(parts(doc)[0]?.text, "NOTE_PREVIEW_VERBATIM").toBe(
      `# Voyage to Pylos\n\n${VOYAGE_LETTER}`,
    );
  });
  test("offers exactly Write it once and Don't write, and says the allowance is for this write only", () => {
    expect(
      [...doc.querySelectorAll("[data-google-note-choices] [data-bk-button]")].map((b) =>
        b.getAttribute("aria-label"),
      ),
      "NOTE_CARD_TWO_CHOICES",
    ).toEqual([
      "Write it once: this whole mail goes into the note",
      "Don't write, nothing enters your brain",
    ]);
    expect(text(doc, "note"), "NOTE_CARD_ONCE").toBe(
      "Only this write, exactly as it is. A later write asks again.",
    );
  });
});

test("markup in the write stays text: a tag, a link and an image are shown as written, never drawn", () => {
  const doc = draw(
    <GoogleNoteBodyCard
      {...voyageNote}
      preview={[
        {
          field: "content",
          text: "<img src=x onerror=alert(1)> [the charts](https://ithaca.example) <b>Pylos</b>",
        },
      ]}
    />,
  );
  expect(parts(doc)[0]?.text, "NOTE_PREVIEW_PLAIN_TEXT").toBe(
    "<img src=x onerror=alert(1)> [the charts](https://ithaca.example) <b>Pylos</b>",
  );
  expect(
    doc.querySelector(
      "[data-google-note-preview] img, [data-google-note-preview] b, [data-google-note-preview] a",
    ),
    "NOTE_PREVIEW_NO_MARKUP",
  ).toBeNull();
});

test("a write Brain cannot check says so: its record of the chat's mail is incomplete, and the text is unchecked", () => {
  const doc = draw(<GoogleNoteBodyCard {...unverifiedNote} onAnswer={() => {}} />);
  expect(doc.querySelector("h3")?.textContent, "NOTE_UNVERIFIED_QUESTION").toBe(
    "Write this into your brain unchecked?",
  );
  expect(text(doc, "why"), "NOTE_UNVERIFIED_WHY").toBe(
    "Brain can't tell whether this write copies a mail: its record of the mail this chat read is incomplete. Read the text below before it goes in.",
  );
  expect(text(doc, "words"), "NOTE_UNVERIFIED_COUNTS").toBe("58 words, unchecked");
  expect(
    [...doc.querySelectorAll("[data-google-note-choices] [data-bk-button]")].map((b) =>
      b.getAttribute("aria-label"),
    ),
    "NOTE_UNVERIFIED_CHOICES",
  ).toEqual([
    "Write it once: this text goes into the note unchecked",
    "Don't write, nothing enters your brain",
  ]);
});

test("a write that names no file says so", () => {
  const doc = draw(<GoogleNoteBodyCard {...capture} />);
  expect(text(doc, "path")).toBe("A file the write does not name");
});

describe("answered, it is one line with no choices", () => {
  for (const [answer, words] of [
    ["write", "Written"],
    ["decline", "Not written"],
  ] as const)
    test(answer, () => {
      const doc = draw(<GoogleNoteBodyCard {...voyageNote} answer={answer} />);
      expect(text(doc, "line"), `NOTE_ANSWERED_LINE ${answer}`).toBe(
        `${words} · Whole mail · notes/voyage-to-pylos.md`,
      );
      expect(
        doc.querySelector("[data-google-note-choices]"),
        "NOTE_ANSWERED_NO_CHOICES",
      ).toBeNull();
    });
  test("an unchecked write's line says so", () => {
    const doc = draw(<GoogleNoteBodyCard {...unverifiedNote} answer="write" />);
    expect(text(doc, "line"), "NOTE_ANSWERED_LINE unverified").toBe(
      "Written · Unchecked write · notes/raft-plans.md",
    );
  });
  test("closed elsewhere names no choice", () => {
    const doc = draw(<GoogleNoteBodyCard {...capture} closed="expired" />);
    expect(text(doc, "line")).toBe("Ended without an answer · Whole mail · a new note");
  });
});

// #5612 item 13: a chat whose record of its mail is full, as the host's card says it.
test("a write Brain cannot check because the chat's record is full says that cause, and only an unchecked card does", () => {
  const full = draw(<GoogleNoteBodyCard {...fullRecordNote} onAnswer={() => {}} />);
  expect(text(full, "why"), "NOTE_FULL_RECORD_WHY").toBe(
    "Brain can't tell whether this write copies a mail: this chat has read more mail than its record can hold. Read the text below before it goes in.",
  );
  const incomplete = draw(
    <GoogleNoteBodyCard {...unverifiedNote} record="incomplete" onAnswer={() => {}} />,
  );
  expect(text(incomplete, "why"), "NOTE_INCOMPLETE_RECORD_WHY").toBe(
    "Brain can't tell whether this write copies a mail: its record of the mail this chat read is incomplete. Read the text below before it goes in.",
  );
  const copy = draw(<GoogleNoteBodyCard {...voyageNote} record="full" onAnswer={() => {}} />);
  expect(text(copy, "why"), "NOTE_FULL_RECORD_ONLY_UNCHECKED").toBe(
    "This write repeats a mail from this chat word for word. Notes hold facts, a summary in your words and short quotes; a whole mail goes in only if you say so.",
  );
  const answered = draw(<GoogleNoteBodyCard {...fullRecordNote} answer="write" />);
  expect(answered.querySelector("[data-google-note-line]")?.textContent).toBe(
    "Written · Unchecked write · notes/raft-plans.md",
  );
});

// #5612 item 11: a note's source line ends with Gmail's web link; the card shows it as text.
test("a source line's web link is shown as the text it is, never as a link", () => {
  const doc = draw(<GoogleNoteBodyCard {...sourcedNote} onAnswer={() => {}} />);
  expect(parts(doc)[0]?.text?.endsWith(SOURCE_LINE), "NOTE_CARD_SHOWS_THE_SOURCE_LINE").toBe(true);
  expect(doc.querySelector("[data-google-note-preview] a"), "NOTE_CARD_LINK_IS_TEXT").toBeNull();
});
