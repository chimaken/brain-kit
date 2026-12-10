/**
 * The journal's Undo pieces beside the reversible list (#4217 phase 2): the
 * Undo control on its own, the Google outward receipt row and its Undo, and
 * the one request hold a `GoogleUndoScope` gives every Undo inside it, as
 * markup and as a live tree. What only a browser can answer (the 320px and
 * 680px layouts, both themes, real targets) is the stories' in
 * `stories/google/GoogleJournalUndo.stories.tsx`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { GoogleJournalCalls, type GoogleJournalCall } from "../src/google/GoogleJournalCalls.js";
import {
  GOOGLE_OUTWARD_UNDO_NOTE,
  GoogleOutwardReceipt,
  type GoogleOutwardReceiptProps,
} from "../src/google/GoogleOutwardReceipt.js";
import {
  GoogleUndoControl,
  GoogleUndoScope,
  type GoogleCallUndo,
} from "../src/google/GoogleUndoControl.js";
import { UNDO_REASON_WORDS } from "./_undo-words.js";

const DRAFT = "r-8f2c41d9e0b7a6c5";
const live = (inverseId: string): GoogleCallUndo => ({ inverseId, available: true, reason: null });
const noop = async () => {};

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}
const receipt = (overrides: Partial<GoogleOutwardReceiptProps> = {}) => (
  <GoogleOutwardReceipt
    operation="gmail.draft.save"
    target={DRAFT}
    decision="approved"
    {...overrides}
  />
);

describe("GoogleOutwardReceipt", () => {
  test.each([
    ["policy_allowed", "Allowed by policy"],
    ["approved", "Approved"],
    ["declined", "Declined"],
    ["refused", "Refused"],
  ] as const)("%s reads %s, in the words the outward rows always used", (decision, words) => {
    const doc = draw(receipt({ operation: "gmail.draft.send", decision }));
    expect(doc.body.textContent, "RECEIPT_WORDS").toBe(`Gmail send · ${words} · ${DRAFT}`);
    expect(doc.querySelector("[data-google-journal-target]")!.className).toBe("bk-google-mono-id");
  });

  test("a target that is the operation id is left out; an unknown one is unresolved", () => {
    expect(
      draw(receipt({ operation: "gmail.trash", target: "gmail.trash" })).body.textContent,
    ).toBe("Gmail trash · Approved");
    expect(draw(receipt({ operation: "gmail.draft.send", target: null })).body.textContent).toBe(
      "Gmail send · Approved · Destination unresolved",
    );
  });

  test("an operation outside the catalog reads Google call with its id in mono", () => {
    const doc = draw(receipt({ operation: "calendar.event.delete", target: "evt-penelope" }));
    expect(doc.body.textContent).toBe(
      "Google call calendar.event.delete · Approved · evt-penelope",
    );
    expect(doc.querySelector("[data-google-operation-id]")!.className).toBe("bk-google-mono-id");
  });

  test("without onUndo nothing about undo is drawn, whatever the receipt carries", () => {
    const doc = draw(receipt({ undo: live("inv-escalated") }));
    expect(doc.querySelector("[data-google-undo]"), "RECEIPT_UNDO_NEEDS_HOST").toBeNull();
    expect(doc.querySelectorAll("[role='button']")).toHaveLength(0);
  });

  test("a live undo offers Undo, named for its operation, with the kit's reach; the stories measure it", () => {
    const doc = draw(receipt({ undo: live("inv-escalated"), onUndo: noop }));
    const buttons = [...doc.querySelectorAll("[role='button']")];
    expect(
      buttons.map((el) => [el.textContent, el.getAttribute("aria-label")]),
      "RECEIPT_UNDO_BUTTON",
    ).toEqual([["Undo", "Undo this Gmail draft save"]]);
    expect(buttons[0]!.className, "RECEIPT_UNDO_REACH").toContain("bk-hit");
    expect(doc.querySelector("[data-google-undo]")!.getAttribute("data-google-undo")).toBe(
      "available",
    );
  });

  test.each(UNDO_REASON_WORDS)(
    "reason %s draws its words under the receipt and no Undo",
    (reason, words) => {
      const doc = draw(
        receipt({ undo: { inverseId: "inv-escalated", available: false, reason }, onUndo: noop }),
      );
      expect(
        doc.querySelector("[data-google-undo-state]")!.textContent,
        "RECEIPT_UNDO_REASON",
      ).toBe(words);
      expect(doc.querySelectorAll("[role='button']")).toHaveLength(0);
    },
  );

  test("a refusal is drawn under the receipt, as worded, with Undo still offered", () => {
    const words = "The draft was edited after this change. Nothing was changed.";
    const doc = draw(receipt({ undo: { ...live("inv-escalated"), refusal: words }, onUndo: noop }));
    expect(
      doc.querySelector("[data-google-undo-refusal]")!.textContent,
      "RECEIPT_UNDO_REFUSAL",
    ).toBe(words);
    expect(doc.querySelectorAll("[role='button']")).toHaveLength(1);
  });

  test("a row whose word cannot be read again keeps its outcome and refusal, and withholds only Undo (#5599)", () => {
    const lost =
      "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";
    const doc = draw(
      <>
        {receipt({ undo: { ...live("inv-escalated"), unverified: true }, onUndo: noop })}
        {receipt({
          undo: {
            inverseId: "inv-loom",
            available: false,
            reason: "undo_outcome_unknown",
            refusal: lost,
            unverified: true,
          },
          onUndo: noop,
        })}
      </>,
    );
    expect(doc.querySelectorAll("[role='button']"), "UNDO_UNVERIFIED_WITHHELD").toHaveLength(0);
    expect(
      [...doc.querySelectorAll("[data-google-undo]")].map((el) => [
        el.getAttribute("data-google-undo"),
        el.textContent,
      ]),
      "UNDO_UNVERIFIED_KEEPS_OUTCOME",
    ).toEqual([
      ["unverified", "Undo is held until Brain can check this change again."],
      ["undo_outcome_unknown", "An undo may have run. Check it in Gmail; it will not run again."],
    ]);
    expect(
      [...doc.querySelectorAll("[data-google-undo-refusal]")].map((el) => el.textContent),
      "UNDO_UNVERIFIED_KEEPS_REFUSAL",
    ).toEqual([lost]);
  });

  test("the undo's words wrap between words inside a row that breaks anywhere", () => {
    // ui-react draws an outward row `break-all` so its targets wrap; the undo's prose must not split words.
    const doc = draw(
      <div style={{ wordBreak: "break-all" }}>
        {receipt({
          undo: {
            inverseId: "inv-gone",
            available: false,
            reason: "expired",
            refusal: "Nothing was changed.",
          },
          onUndo: noop,
        })}
      </div>,
    );
    for (const selector of ["[data-google-undo]", "[data-google-undo-refusal]"]) {
      const style = (doc.querySelector(selector) as HTMLElement).style;
      expect(
        [style.wordBreak, style.overflowWrap],
        `UNDO_WORDS_WRAP_BETWEEN_WORDS ${selector}`,
      ).toEqual(["normal", "anywhere"]);
    }
  });

  test("the outward section's exception says what Undo does there", () => {
    expect(GOOGLE_OUTWARD_UNDO_NOTE).toBe(
      "The exception is a Gmail draft save that replaced a draft's text: Undo puts the earlier text back in Gmail, once, within seven days.",
    );
  });
});

/* ── Live tree ──────────────────────────────────────────────────────────── */

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function render(element: ReactElement) {
  if (!root) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(element));
}
function control(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>("[role='button']")].find(
    (el) => el.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`no control named ${name}`);
  return found;
}
const click = (el: HTMLElement) => act(async () => el.click());
const regions = () => [...document.querySelectorAll("[role='status']")];

/** A host that holds each undo until the test settles it. */
function undoHost() {
  const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const onUndo = mock(
    (_inverseId: string) =>
      new Promise<void>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  return { onUndo, pending };
}
const REVERSIBLE: GoogleJournalCall = {
  id: "archive",
  operation: "gmail.modify",
  target: "gmail.modify",
  tainted: false,
  decision: "allowed",
  admission: "policy",
  undo: live("inv-archive"),
};
const LABEL = "Undo this Gmail label change",
  DRAFT_SAVE = "Undo this Gmail draft save";

function journal(onUndo: (inverseId: string) => Promise<void>) {
  return (
    <GoogleUndoScope gap={12}>
      <GoogleJournalCalls calls={[REVERSIBLE]} onUndo={onUndo} />
      <section>
        <ul>
          <li>{receipt({ undo: live("inv-escalated"), onUndo })}</li>
        </ul>
      </section>
    </GoogleUndoScope>
  );
}

describe("GoogleUndoScope: one undo at a time across both lists (#4217)", () => {
  test("the scope keeps the one status region; the list inside it draws none of its own", async () => {
    await render(journal(noop));
    expect(regions(), "UNDO_SCOPE_ONE_STATUS_REGION").toHaveLength(1);
    expect(regions()[0]!.textContent).toBe("");
    expect(document.querySelector("[data-google-request-scope]")!.getAttribute("style")).toContain(
      "gap: 12px",
    );
  });

  test("a press on one list holds every Undo in the other until the host settles", async () => {
    const { onUndo, pending } = undoHost();
    await render(journal(onUndo));
    await click(control(DRAFT_SAVE));
    await click(control(LABEL));
    await click(control(DRAFT_SAVE));
    expect(onUndo.mock.calls, "UNDO_ONE_AT_A_TIME_ACROSS_LISTS").toEqual([["inv-escalated"]]);
    expect(control(DRAFT_SAVE).textContent, "UNDO_RUNNING_WORDS").toBe("Undoing…");
    expect(control(LABEL).getAttribute("aria-disabled"), "UNDO_OTHER_LIST_HELD").toBe("true");
    expect(control(LABEL).textContent).toBe("Undo");
    expect(
      regions().map((el) => el.textContent),
      "UNDO_SCOPE_ANNOUNCES_ONCE",
    ).toEqual(["Undoing…"]);
    expect(document.querySelector("[data-google-request-scope]")!.getAttribute("aria-busy")).toBe(
      "true",
    );

    await act(async () => pending[0]!.resolve());
    expect(control(LABEL).getAttribute("aria-disabled"), "UNDO_SCOPE_RELEASED").toBeNull();
    expect(control(DRAFT_SAVE).textContent).toBe("Undo");
    expect(regions()[0]!.textContent).toBe("");

    await click(control(LABEL));
    expect(onUndo.mock.calls, "UNDO_NEXT_RUNS_AFTER_SETTLE").toEqual([
      ["inv-escalated"],
      ["inv-archive"],
    ]);
    expect(control(DRAFT_SAVE).getAttribute("aria-disabled")).toBe("true");
    await act(async () => pending[1]!.reject(new Error("refused")));
    expect(control(DRAFT_SAVE).getAttribute("aria-disabled"), "UNDO_RELEASED_ON_REJECT").toBeNull();
  });

  test("a list outside any scope keeps a scope of its own", async () => {
    const { onUndo } = undoHost();
    await render(<GoogleJournalCalls calls={[REVERSIBLE]} onUndo={onUndo} />);
    expect(regions(), "JOURNAL_OWN_SCOPE").toHaveLength(1);
    await click(control(LABEL));
    await click(control(LABEL));
    expect(onUndo.mock.calls).toEqual([["inv-archive"]]);
    expect(regions()[0]!.textContent).toBe("Undoing…");
  });

  test("when Undo leaves the row while it holds focus, focus moves to what the row now says (#5599)", async () => {
    const view = (undo: GoogleCallUndo) => (
      <>
        <GoogleUndoControl undo={undo} operationWords="Gmail draft save" onUndo={noop} />
        <button type="button" data-elsewhere="">
          Elsewhere
        </button>
      </>
    );
    const state = () => document.querySelector<HTMLElement>("[data-google-undo-state]");
    for (const [name, after, words] of [
      ["undone", { inverseId: "inv-escalated", available: false, reason: "undone" }, "Undone"],
      [
        "unverified",
        { ...live("inv-escalated"), unverified: true },
        "Undo is held until Brain can check this change again.",
      ],
    ] as const) {
      await render(view(live("inv-escalated")));
      await act(async () => control(DRAFT_SAVE).focus());
      expect(document.activeElement, `UNDO_FOCUS_ON_UNDO ${name}`).toBe(control(DRAFT_SAVE));
      await render(view(after));
      expect(state()?.textContent).toBe(words);
      expect(document.activeElement, `UNDO_FOCUS_MOVES_TO_RESULT ${name}`).toBe(state());
      expect(state()!.getAttribute("tabindex"), "a focus target, never a tab stop").toBe("-1");
      await act(async () => root!.unmount());
      root = undefined;
    }
    const undone = { inverseId: "inv-escalated", available: false, reason: "undone" } as const;
    // Focus the owner moves elsewhere as Undo leaves stays there, before its blur is even settled.
    await render(view(live("inv-escalated")));
    await act(async () => control(DRAFT_SAVE).focus());
    const elsewhere = document.querySelector<HTMLElement>("[data-elsewhere]")!;
    act(() => {
      elsewhere.focus();
      root!.render(view(undone));
    });
    expect(document.activeElement, "UNDO_FOCUS_ELSEWHERE_STAYS").toBe(elsewhere);
    await act(async () => root!.unmount());
    root = undefined;
    // Focus the owner took away, then dropped, is not pulled back to the row.
    await render(view(live("inv-escalated")));
    await act(async () => control(DRAFT_SAVE).focus());
    await act(async () => document.querySelector<HTMLElement>("[data-elsewhere]")!.focus());
    await act(async () => document.querySelector<HTMLElement>("[data-elsewhere]")!.blur());
    await render(view(undone));
    expect(document.activeElement, "UNDO_FOCUS_LEFT_NOT_PULLED_BACK").toBe(document.body);
  });

  test("a control outside any scope holds only itself and calls the host once", async () => {
    const { onUndo } = undoHost();
    await render(
      <GoogleUndoControl
        undo={live("inv-escalated")}
        operationWords="Gmail draft save"
        onUndo={onUndo}
      />,
    );
    await click(control(DRAFT_SAVE));
    await click(control(DRAFT_SAVE));
    expect(onUndo.mock.calls, "UNDO_CONTROL_OWN_HOLD").toEqual([["inv-escalated"]]);
    expect(control(DRAFT_SAVE).textContent).toBe("Undoing…");
  });
});
