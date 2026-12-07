/**
 * Brain's note card as markup (#5126): a pure function of props. A tap's
 * answer and geometry are the stories' play functions under
 * `stories/google/GoogleNoteBodyCard.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoogleNoteBody } from "@schlessera/brain-ui-sdk/tool-contracts";

import { capture, voyageNote } from "../fixtures/google-note-bodies.js";
import { GoogleNoteBodyCard, type GoogleNoteBodyCardProps } from "../src/google/GoogleNoteBodyCard.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}
const text = (doc: Document, name: string) => doc.querySelector(`[data-google-note-${name}]`)?.textContent ?? null;

test("compile-time proof (tsc, not this runner): the host's card payload type-checks as the card's props", () => {
  const payload: GoogleNoteBody = { request: "note_body", ...voyageNote };
  const props: Pick<GoogleNoteBodyCardProps, "path" | "words"> = payload;
  expect(props.path).toBe("notes/voyage-to-pylos.md");
});

describe("the pending card", () => {
  const doc = draw(<GoogleNoteBodyCard {...voyageNote} onAnswer={() => {}} />);
  test("says where the write goes, how much repeats the mail, and that Git history keeps it", () => {
    expect(doc.querySelector("h3")?.textContent, "NOTE_CARD_QUESTION").toBe("Write a whole mail into your brain?");
    expect(text(doc, "path"), "NOTE_CARD_NAMES_PATH").toBe("notes/voyage-to-pylos.md");
    expect(text(doc, "words"), "NOTE_CARD_COUNTS_WORDS").toBe("112 words, word for word");
    expect(text(doc, "ask"), "NOTE_CARD_SAYS_GIT_HISTORY").toBe("Brain commits and pushes your notes, so the full text stays in your Git history. Disconnecting Google can't remove it.");
  });
  test("offers exactly Write it once and Don't write, and says the allowance is for this write only", () => {
    expect([...doc.querySelectorAll("[data-google-note-choices] [data-bk-button]")].map(b => b.getAttribute("aria-label")), "NOTE_CARD_TWO_CHOICES")
      .toEqual(["Write it once: this whole mail goes into the note", "Don't write, nothing enters your brain"]);
    expect(text(doc, "note"), "NOTE_CARD_ONCE").toBe("Only this write, exactly as it is. A later write asks again.");
  });
});

test("a write that names no file says so", () => {
  const doc = draw(<GoogleNoteBodyCard {...capture} />);
  expect(text(doc, "path")).toBe("A file the write does not name");
});

describe("answered, it is one line with no choices", () => {
  for (const [answer, words] of [["write", "Written"], ["decline", "Not written"]] as const) test(answer, () => {
    const doc = draw(<GoogleNoteBodyCard {...voyageNote} answer={answer} />);
    expect(text(doc, "line"), `NOTE_ANSWERED_LINE ${answer}`).toBe(`${words} · Whole mail · notes/voyage-to-pylos.md`);
    expect(doc.querySelector("[data-google-note-choices]"), "NOTE_ANSWERED_NO_CHOICES").toBeNull();
  });
  test("closed elsewhere names no choice", () => {
    const doc = draw(<GoogleNoteBodyCard {...capture} closed="expired" />);
    expect(text(doc, "line")).toBe("Ended without an answer · Whole mail · a new note");
  });
});
