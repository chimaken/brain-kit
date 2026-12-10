import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";

import {
  GOOGLE_UNDO_WORDS,
  GoogleJournalCalls,
  googleOperationWords,
  type GoogleJournalCall,
  type GoogleJournalCallsProps,
} from "../src/google/GoogleJournalCalls.js";
import {
  GoogleUnknownChanges,
  googleUnknownCount,
  type GoogleUnknownChange,
} from "../src/google/GoogleUnknownChanges.js";
import { UNDO_REASON_WORDS } from "./_undo-words.js";

const call = (overrides: Partial<GoogleJournalCall> = {}): GoogleJournalCall => ({
  id: 1,
  operation: "gmail.modify",
  target: null,
  tainted: false,
  decision: "allowed",
  admission: null,
  ...overrides,
});

function draw(props: GoogleJournalCallsProps) {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(<GoogleJournalCalls {...props} />);
  return document as unknown as Document;
}

const TAINT = "Review recommended: the chat had read text other people wrote.";

describe("googleOperationWords", () => {
  test.each([
    ["gmail.modify", { text: "Gmail label change" }],
    ["gmail.draft.save", { text: "Gmail draft save" }],
    ["gmail.draft.send", { text: "Gmail send" }],
    // Draft delete left the catalog (#4214): an id nobody records reads as any unknown operation.
    ["gmail.draft.delete", { text: "Google call", mono: "gmail.draft.delete" }],
    ["gmail.trash", { text: "Gmail trash" }],
    ["calendar.event.create", { text: "Google call", mono: "calendar.event.create" }],
    ["toString", { text: "Google call", mono: "toString" }],
  ])("%s has operation words", (operation, expected) => {
    expect(googleOperationWords(operation as string)).toEqual(expected);
  });
});

describe("GoogleJournalCalls", () => {
  test.each([
    ["approved", null, "Approved on its card"],
    ["allowed", "policy", "Allowed by policy"],
    ["allowed", "remembered_approval", "Allowed by your Google approvals"],
    ["allowed", "session_allowance", "Allowed for this chat"],
    ["allowed", null, "Allowed"],
    ["declined", null, "Declined"],
    ["refused", null, "Refused"],
  ] as const)("%s with %s reads %s", (decision, admission, words) => {
    const doc = draw({ calls: [call({ decision, admission })] });
    expect(doc.querySelector("li")?.textContent).toBe(`Gmail label change · ${words}`);
  });

  test.each([null, "gmail.modify"])("hides a redundant target %p", (target) => {
    const doc = draw({ calls: [call({ target })] });
    expect(doc.querySelector("li")?.textContent).toBe("Gmail label change · Allowed");
    expect(doc.querySelector("[data-google-journal-target]")).toBeNull();
  });

  test("shows a distinct target in wrapping mono", () => {
    const doc = draw({
      calls: [call({ operation: "gmail.draft.save", target: "r-8f2c41d9e0b7a6c5" })],
    });
    expect(doc.querySelector("li")?.textContent).toBe(
      "Gmail draft save · Allowed · r-8f2c41d9e0b7a6c5",
    );
    const target = doc.querySelector<HTMLElement>("[data-google-journal-target]")!;
    // The paint is `.bk-google-mono-id` in components.css; the stories measure it.
    expect(target.className).toBe("bk-google-mono-id");
  });

  for (const decision of ["allowed", "approved", "declined", "refused"] as const) {
    test.each([false, true])(`tainted=%p on ${decision} only prompts admitted calls`, (tainted) => {
      const doc = draw({ calls: [call({ decision, tainted })] });
      expect(doc.querySelectorAll("li")).toHaveLength(1);
      const expected =
        tainted && (decision === "allowed" || decision === "approved") ? [TAINT] : [];
      expect(
        [...doc.querySelectorAll("[data-google-journal-taint]")].map((el) => el.textContent),
      ).toEqual(expected);
    });
  }

  test.each([false, true])(
    "truncated=%p reports retained extra rows only when requested",
    (truncated) => {
      const doc = draw({ calls: [call()], truncated });
      expect(doc.querySelector("li")?.textContent).toBe("Gmail label change · Allowed");
      expect([...doc.querySelectorAll("section > p")].map((el) => el.textContent)).toEqual([
        "These record each decision, not that Google applied it. Brain recorded how to reverse each admitted change, but restoring local files does not reverse them. Undo is not available here yet.",
        ...(truncated
          ? [
              "Showing the first 1,000 reversible Google calls. More remain in the retained governance records.",
            ]
          : []),
      ]);
    },
  );

  test.each([false, true])("empty calls render nothing, truncated=%p", (truncated) => {
    expect(renderToStaticMarkup(<GoogleJournalCalls calls={[]} truncated={truncated} />)).toBe("");
  });

  test.each([undefined, 2, 3, 4] as const)("heading level %p is semantic", (headingLevel) => {
    const doc = draw({ calls: [call()], headingLevel });
    const headings = doc.querySelectorAll("h2, h3, h4");
    expect(headings).toHaveLength(1);
    expect(headings[0]!.tagName).toBe(`H${headingLevel ?? 3}`);
    expect(headings[0]!.textContent).toBe("Reversible Google calls");
  });

  test("an unknown operation draws its id in mono", () => {
    const doc = draw({ calls: [call({ operation: "calendar.event.create" })] });
    expect(doc.querySelector("li")?.textContent).toBe(
      "Google call calendar.event.create · Allowed",
    );
    const id = doc.querySelector<HTMLElement>("[data-google-operation-id]")!;
    expect(id.textContent).toBe("calendar.event.create");
    expect(id.className).toBe("bk-google-mono-id");
  });
});

describe("GoogleJournalCalls with undo (#4217)", () => {
  const onUndo = async () => {};
  const live = (inverseId = "inv-1") => ({ inverseId, available: true, reason: null });

  test("without onUndo nothing about undo is drawn, whatever the rows carry", () => {
    const doc = draw({ calls: [call({ undo: live() })] });
    expect(doc.querySelector("[data-google-undo]"), "JOURNAL_UNDO_NEEDS_HOST").toBeNull();
    expect(doc.querySelector("section > p")!.textContent).toContain(
      "Undo is not available here yet.",
    );
  });

  test("Undo is offered only on a live row; a row without an undo draws no undo line", () => {
    const doc = draw({
      onUndo,
      calls: [
        call({ id: 1, undo: live() }),
        call({ id: 2, undo: { inverseId: "inv-2", available: false, reason: "expired" } }),
        call({ id: 3, decision: "declined" }),
      ],
    });
    const rows = [...doc.querySelectorAll("section > div li, section li")].filter((li) =>
      li.querySelector("[data-google-journal-row]"),
    );
    expect(
      rows.map(
        (li) => li.querySelector("[data-google-undo]")?.getAttribute("data-google-undo") ?? null,
      ),
      "JOURNAL_UNDO_ONLY_LIVE",
    ).toEqual(["available", "expired", null]);
    const buttons = [...doc.querySelectorAll("[role='button']")];
    expect(
      buttons.map((el) => [el.textContent, el.getAttribute("aria-label")]),
      "JOURNAL_UNDO_BUTTON",
    ).toEqual([["Undo", "Undo this Gmail label change"]]);
    expect(buttons[0]!.className, "JOURNAL_UNDO_REACH").toContain("bk-hit");
    expect(doc.querySelector("section > p")!.textContent).toContain(
      "Undo reverses one in Gmail, once, within seven days.",
    );
    expect(
      doc.querySelector("[data-google-request-status]")!.textContent,
      "JOURNAL_UNDO_STATUS_REGION",
    ).toBe("");
  });

  test("every reason the host lists has its words pinned here", () => {
    expect(
      Object.keys(GOOGLE_UNDO_WORDS).sort(),
      "JOURNAL_UNDO_REASONS_ALL_PINNED: a reason added or removed needs its words here",
    ).toEqual(UNDO_REASON_WORDS.map(([reason]) => reason).sort());
  });

  test.each(UNDO_REASON_WORDS)("reason %s draws its words and no Undo", (reason, words) => {
    const doc = draw({
      onUndo,
      calls: [call({ undo: { inverseId: "inv-1", available: false, reason } })],
    });
    expect(
      doc.querySelector("[data-google-undo-state]")!.textContent,
      "JOURNAL_UNDO_REASON_WORDS",
    ).toBe(words);
    expect(doc.querySelectorAll("[role='button']")).toHaveLength(0);
  });

  test("a refusal the host passes is drawn under its row, as worded, with Undo still offered", () => {
    const doc = draw({
      onUndo,
      calls: [
        call({
          undo: {
            ...live(),
            refusal: "The draft was edited after this change. Nothing was changed.",
          },
        }),
      ],
    });
    expect(
      doc.querySelector("[data-google-undo-refusal]")!.textContent,
      "JOURNAL_UNDO_REFUSAL",
    ).toBe("The draft was edited after this change. Nothing was changed.");
    expect(doc.querySelectorAll("[role='button']")).toHaveLength(1);
  });
});

describe("GoogleUnknownChanges (#4217)", () => {
  const change = (overrides: Partial<GoogleUnknownChange> = {}): GoogleUnknownChange => ({
    id: "inv-1",
    operation: "gmail.modify",
    cause: "write",
    expired: false,
    messageIds: ["19a0c3d2e4f50602"],
    draftIds: [],
    unnamedDraft: false,
    ...overrides,
  });
  const drawUnknown = (changes: GoogleUnknownChange[]) => {
    const { document } = new Window();
    document.body.innerHTML = renderToStaticMarkup(<GoogleUnknownChanges changes={changes} />);
    return document as unknown as Document;
  };

  test("renders nothing when there are none", () => {
    expect(
      renderToStaticMarkup(<GoogleUnknownChanges changes={[]} />),
      "UNKNOWN_EMPTY_NOTHING",
    ).toBe("");
  });

  test("counts every message and draft that may have changed, the unnamed draft included", () => {
    const changes = [
      change({ messageIds: ["19a0c3d2e4f50602", "19a0c3d2e4f50603"] }),
      change({
        id: "inv-2",
        operation: "gmail.draft.save",
        messageIds: [],
        draftIds: ["r-8f2c41d9e0b7a6c5"],
      }),
      change({ id: "inv-3", operation: "gmail.draft.save", messageIds: [], unnamedDraft: true }),
    ];
    expect(changes.map(googleUnknownCount)).toEqual([2, 1, 1]);
    const doc = drawUnknown(changes);
    expect(
      doc.querySelector("[data-google-unknown-count]")!.getAttribute("data-google-unknown-count"),
      "UNKNOWN_COUNT",
    ).toBe("4");
    expect(doc.querySelector("p")!.textContent).toBe(
      "4 messages or drafts may have changed. Brain could not confirm these changes, so they have no undo: check them in Gmail.",
    );
    expect(
      [...doc.querySelectorAll("[data-google-unknown-draft]")].map((el) => el.textContent),
      "UNKNOWN_DRAFT_IDS",
    ).toEqual(["r-8f2c41d9e0b7a6c5"]);
    expect(doc.querySelectorAll("[data-google-unknown-unnamed]"), "UNKNOWN_UNNAMED").toHaveLength(
      1,
    );
  });

  test("an undo whose outcome is unknown and an expired record say so; nothing is pressable", () => {
    const doc = drawUnknown([change({ cause: "undo", expired: true })]);
    expect(doc.querySelector("[data-google-unknown-row]")!.textContent, "UNKNOWN_UNDO_ROW").toBe(
      "Undo of a Gmail label change · may have run · 1 item",
    );
    expect(doc.querySelector("[data-google-unknown-expired]")!.textContent).toBe(
      "Kept past its seven days as the record of what may have changed.",
    );
    expect(doc.querySelector("p")!.textContent).toMatch(/^1 message or draft may have changed\./);
    expect(doc.querySelectorAll("[role='button'], button, a")).toHaveLength(0);
  });
});
