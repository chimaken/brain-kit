/**
 * The card for a Google approval the app cannot read (#5471): its words, the
 * caller's raw input, and one Don't allow that refuses once. Nothing on it
 * allows. Geometry and themes are in the stories' play functions,
 * `stories/google/GoogleUnreadableApprovalCard.stories.tsx`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { GoogleUnreadableApprovalCard } from "../src/google/GoogleUnreadableApprovalCard.js";

const MESSAGE =
  "Approval needed. This app cannot read what this Google tool would do, so you can only refuse it.";
const RAW = (
  <pre data-raw-input="">
    {JSON.stringify({
      operation: "gmail.modify",
      payload: { message_ids: ["ithaca-suitors-ledger"] },
    })}
  </pre>
);
const noop = () => {};

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

/** Every text node under `root`, one by one, so words in neighbouring elements never run together. */
function texts(root: Element): string[] {
  const out: string[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) out.push(node.nodeValue ?? "");
  return out;
}

/** Each button the card drew: its accessible name and its printed label. */
const buttons = (doc: Document) =>
  [...doc.querySelectorAll("[data-bk-button]")].map((b) => ({
    name: b.getAttribute("aria-label"),
    printed: b.querySelector("span")?.textContent ?? "",
  }));

describe("what the card shows", () => {
  test("the words, the caller's raw input and one Don't allow, and nothing that allows", () => {
    const doc = draw(
      <GoogleUnreadableApprovalCard onDeny={noop}>{RAW}</GoogleUnreadableApprovalCard>,
    );
    const card = doc.querySelector("[data-google-unreadable-approval]");
    expect(card, "UNREADABLE_KIT_CARD_DRAWN").not.toBeNull();
    expect(
      [...card!.querySelectorAll("p")].map((p) => p.textContent),
      "UNREADABLE_KIT_MESSAGE",
    ).toContain(MESSAGE);
    expect(
      card!.querySelector("[data-google-unreadable-input] [data-raw-input]")?.textContent ?? "",
      "UNREADABLE_KIT_RAW_INPUT",
    ).toContain("ithaca-suitors-ledger");
    const controls = [
      ...card!.querySelectorAll("button, [role='button'], a[href], input, select, textarea"),
    ];
    expect(
      controls.map((c) => c.getAttribute("aria-label") ?? c.textContent),
      "UNREADABLE_KIT_ONLY_DENY",
    ).toEqual(["Don't allow"]);
    expect(
      texts(card!).filter((text) => /\bAllow\b|Always|for this chat/.test(text)),
      "UNREADABLE_KIT_NO_ALLOW_WORDS",
    ).toEqual([]);
  });

  test("its words claim no sender, no read and no cause the app cannot know, so a self-named read can wear them (#5483)", () => {
    const doc = draw(
      <GoogleUnreadableApprovalCard onDeny={noop}>{RAW}</GoogleUnreadableApprovalCard>,
    );
    const words = [...doc.querySelectorAll("[data-google-unreadable-approval] p")].map(
      (p) => p.textContent ?? "",
    );
    expect(words, "UNREADABLE_KIT_ONLY_ITS_WORDS").toEqual([MESSAGE]);
    expect(words.join(" "), "UNREADABLE_KIT_WORDS_CLAIM_NOTHING").not.toMatch(
      /\basked\b|\bsent\b|\ba read\b|mail|because/i,
    );
  });

  test("Don't allow is the kit's danger button at the 96 x 44 floor", () => {
    const doc = draw(
      <GoogleUnreadableApprovalCard onDeny={noop}>{RAW}</GoogleUnreadableApprovalCard>,
    );
    const deny = doc.querySelector<HTMLElement>(
      "[data-google-unreadable-actions] [data-bk-button]",
    )!;
    expect(deny.style.minHeight, "UNREADABLE_KIT_DENY_44_TALL").toBe("44px");
    expect(deny.style.minWidth, "UNREADABLE_KIT_DENY_96_WIDE").toBe("96px");
  });

  test("the raw input scrolls inside the card past 256px tall, as past its width, and from the keyboard (#5560)", () => {
    const slot = draw(
      <GoogleUnreadableApprovalCard onDeny={noop}>{RAW}</GoogleUnreadableApprovalCard>,
    ).querySelector<HTMLElement>("[data-google-unreadable-input]")!;
    expect(
      [slot.style.maxHeight, slot.style.overflowX, slot.style.overflowY],
      "UNREADABLE_KIT_INPUT_CLAMPED",
    ).toEqual(["256px", "auto", "auto"]);
    expect(slot.getAttribute("tabindex"), "UNREADABLE_KIT_INPUT_KEYBOARD_SCROLLS").toBe("0");
  });

  test("with no raw input, the card draws no empty input slot", () => {
    const doc = draw(<GoogleUnreadableApprovalCard onDeny={noop} />);
    expect(
      doc.querySelector("[data-google-unreadable-input]"),
      "UNREADABLE_KIT_NO_EMPTY_SLOT",
    ).toBeNull();
  });

  test("the deny key the caller passes is printed, and the button's name stays Don't allow", () => {
    expect(
      buttons(draw(<GoogleUnreadableApprovalCard shortcuts={{ deny: "d" }} onDeny={noop} />)),
      "UNREADABLE_KIT_DENY_KEY_PRINTED",
    ).toEqual([{ name: "Don't allow", printed: "Don't allow d" }]);
    expect(
      buttons(draw(<GoogleUnreadableApprovalCard onDeny={noop} />)),
      "UNREADABLE_KIT_NO_KEY_NONE_PRINTED",
    ).toEqual([{ name: "Don't allow", printed: "Don't allow" }]);
  });

  test("a restored card says so in its head, and a live one does not", () => {
    const head = (restored: boolean) =>
      draw(<GoogleUnreadableApprovalCard restored={restored} onDeny={noop} />).querySelector(
        "[data-google-unreadable-approval] > div",
      )?.textContent;
    expect(head(true), "UNREADABLE_KIT_RESTORED_MARKED").toBe("Googlerestored");
    expect(head(false), "UNREADABLE_KIT_LIVE_UNMARKED").toBe("Google");
  });

  test("an answer that never left says why, as an alert under Don't allow, and the card stays answerable (#5599)", () => {
    const doc = draw(
      <GoogleUnreadableApprovalCard unsent onDeny={noop}>
        {RAW}
      </GoogleUnreadableApprovalCard>,
    );
    const alert = doc.querySelector("[data-google-unreadable-unsent]");
    expect(alert?.getAttribute("role"), "UNREADABLE_UNSENT_ALERT").toBe("alert");
    expect(alert?.textContent, "UNREADABLE_UNSENT_WORDS").toBe(
      "Your answer wasn't sent: this request came without the turn it belongs to, so the host could not take it. Brain asked the host to send the request again. Press Don't allow again.",
    );
    const actions = doc.querySelector("[data-google-unreadable-actions]")!;
    expect(actions.compareDocumentPosition(alert!) & 4, "UNREADABLE_UNSENT_UNDER_DENY").toBe(4);
    expect(buttons(doc), "UNREADABLE_UNSENT_STILL_DENIES").toEqual([
      { name: "Don't allow", printed: "Don't allow" },
    ]);
    expect(
      doc.querySelector("[data-bk-button]")!.getAttribute("aria-disabled"),
      "UNREADABLE_UNSENT_PRESSABLE",
    ).toBeNull();
    expect(
      draw(
        <GoogleUnreadableApprovalCard onDeny={noop}>{RAW}</GoogleUnreadableApprovalCard>,
      ).querySelector("[data-google-unreadable-unsent]"),
      "UNREADABLE_SENT_SAYS_NOTHING",
    ).toBeNull();
  });

  test("with no handler, Don't allow is drawn but cannot be pressed", () => {
    const doc = draw(<GoogleUnreadableApprovalCard />);
    expect(buttons(doc), "UNREADABLE_KIT_INERT_DRAWN").toEqual([
      { name: "Don't allow", printed: "Don't allow" },
    ]);
    expect(
      doc.querySelectorAll("[role='button']"),
      "UNREADABLE_KIT_INERT_NOT_PRESSABLE",
    ).toHaveLength(0);
  });
});

describe("pressing Don't allow", () => {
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

  function mount(onDeny: () => void): HTMLElement {
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    root = createRoot(host);
    act(() =>
      root!.render(
        <GoogleUnreadableApprovalCard shortcuts={{ deny: "d" }} onDeny={onDeny}>
          {RAW}
        </GoogleUnreadableApprovalCard>,
      ),
    );
    return host;
  }

  test("a press calls the handler once, and a key press on the button does too", () => {
    let denied = 0;
    const host = mount(() => {
      denied += 1;
    });
    const deny = [...host.querySelectorAll<HTMLElement>("[role='button']")];
    expect(
      deny.map((b) => b.getAttribute("aria-label")),
      "UNREADABLE_KIT_ONE_PRESSABLE",
    ).toEqual(["Don't allow"]);
    act(() => deny[0]!.click());
    expect(denied, "UNREADABLE_KIT_DENY_CALLS_ONCE").toBe(1);
    act(() => {
      deny[0]!.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
      );
    });
    expect(denied, "UNREADABLE_KIT_ENTER_CALLS_ONCE_MORE").toBe(2);
  });

  // #5560: a held key's repeats, or a key inside a composition, are not presses.
  test("Enter or Space held down, or pressed inside a composition, on Don't allow calls nothing", () => {
    let denied = 0;
    const host = mount(() => {
      denied += 1;
    });
    const deny = host.querySelector<HTMLElement>("[role='button']")!;
    for (const key of ["Enter", " "]) {
      for (const init of [{ repeat: true }, { isComposing: true }]) {
        act(() => {
          deny.dispatchEvent(
            new win.KeyboardEvent("keydown", { key, bubbles: true, ...init }) as unknown as Event,
          );
        });
      }
    }
    expect(denied, "UNREADABLE_KIT_HELD_OR_COMPOSING_NOTHING").toBe(0);
    act(() => {
      deny.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: " ", bubbles: true }) as unknown as Event,
      );
    });
    expect(denied, "UNREADABLE_KIT_FRESH_SPACE_ONCE").toBe(1);
  });
});
