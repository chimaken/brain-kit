/**
 * Google's read-approval card as markup (#5208, card design D1–D7): a pure
 * function of props. What only a browser can answer (the three-line fold,
 * opening the collapsed request, a tap's answer, geometry) is in the
 * stories' play functions under `stories/google/`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoogleReadApproval } from "@schlessera/brain-ui-sdk/tool-contracts";

import {
  draftRead,
  itemCut,
  itemHostile,
  itemMessage,
  itemMissing,
  itemThread,
  itemUnavailable,
  itemUnknown,
  labelsList,
  messageHostile,
  messageLong,
  messageReadRepeatsQuestion,
  messageRepeatsQuestion,
  noSessionGrant,
  searchRead,
  threadRead,
  threadReadNoResource,
  unknownChoiceBare,
  unknownChoiceLabelled,
} from "../fixtures/google-read-approvals.js";
import {
  GoogleReadApprovalCard,
  googleReadSettledName,
  type GoogleReadItem,
  type GoogleReadRequest,
} from "../src/google/GoogleReadApprovalCard.js";
import { drawnText } from "./_drawn-text.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

/** The choice buttons' accessible names, in order. */
const choices = (doc: Document) =>
  [...doc.querySelectorAll("[data-google-choices] [data-bk-button]")].map((b) =>
    b.getAttribute("aria-label"),
  );

describe("the payload's shape fits the kit's", () => {
  test("compile-time proof (tsc, not this runner): the host's read payload type-checks as the card's request", () => {
    // The proof is the typecheck: this assignment fails `tsc` if the contract drifts from the kit's shape.
    const payload = {
      request: "read",
      ...threadRead,
      choices: [...threadRead.choices],
      labels: [...threadRead.labels!],
    } as GoogleReadApproval;
    const request: GoogleReadRequest = payload;
    expect(request.operation).toBe("gmail.thread.get");
  });
});

describe("Google's message is inert (D2)", () => {
  const doc = draw(<GoogleReadApprovalCard request={messageHostile} />);
  const message = doc.querySelector("[data-google-message]")!;

  test("a link, an image and a tag stay the text Google sent", () => {
    expect(
      message.querySelectorAll("a, img, button, [role='link']").length,
      "GOOGLE_MESSAGE_NO_LINK_OR_IMAGE",
    ).toBe(0);
    const text = message.textContent ?? "";
    expect(text, "GOOGLE_MESSAGE_LINK_AS_TEXT").toContain(
      "[the ledger](https://ithaca-steward.example/ledger)",
    );
    expect(text, "GOOGLE_MESSAGE_IMAGE_AS_TEXT").toContain(
      "![seal](https://ithaca-steward.example/seal.png)",
    );
    expect(text).toContain('<img src="https://ithaca-steward.example/pixel.png">');
  });

  test("each direction-changing character, in bold or not, is drawn as its marker and never reaches the page", () => {
    // Each chip's name, which says nothing about what the chip draws.
    expect(
      [...message.querySelectorAll("[data-hidden-char]")].map((el) =>
        el.getAttribute("data-hidden-char"),
      ),
      "GOOGLE_MESSAGE_BIDI_VISIBLE",
    ).toEqual(["‹U+202E›", "‹U+200F›"]);
    // What a sighted reader sees: the message with each marker drawn where its character was, in the bold part and outside it.
    expect(
      drawnText(message.querySelector("[data-untrusted-text]")!),
      "GOOGLE_MESSAGE_BIDI_DRAWN: the message as drawn",
    ).toBe(
      'Read the thread Invoice for the shroud wool ‹U+202E›txt.exe · see‹U+200F› [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png) <img src="https://ithaca-steward.example/pixel.png">',
    );
    expect(message.textContent, "GOOGLE_MESSAGE_BIDI_REMOVED").not.toContain("\u202E");
    expect(message.textContent).not.toContain("\u200F");
  });

  test("bold is the one markup it keeps, and the text is inside an untrusted block labelled as Google's", () => {
    expect(message.querySelector("strong")?.textContent).toBe(
      "Invoice for the shroud wool ‹U+202E› hidden character: right-to-left override txt.exe",
    );
    expect(message.querySelector("figcaption")?.textContent).toBe("Google's description");
    expect(
      message.querySelector("[data-untrusted-text]"),
      "the message body is an untrusted block",
    ).not.toBeNull();
    expect(
      message.querySelector("[data-untrusted-text]")!.className,
      "GOOGLE_MESSAGE_CLAMPED: three lines, then Show all",
    ).toBe("bk-ut-clamp");
  });

  test("no message, no quoted block", () => {
    const none = draw(<GoogleReadApprovalCard request={{ ...threadRead, message: undefined }} />);
    expect(none.querySelector("[data-google-message]")).toBeNull();
  });
});

describe("the rest of Google's request is collapsed (D4)", () => {
  test("Google's question, the raw choice values, the tool and the ids are not on the card until it is opened", () => {
    const doc = draw(<GoogleReadApprovalCard request={threadRead} />);
    const text = doc.body.textContent ?? "";
    for (const hidden of [
      threadRead.question!,
      "ALLOW_ONCE",
      "ALLOW_RESOURCE_ALWAYS",
      "DENY_ONCE",
      "get_thread",
      "19a1c0de0f2b4a01",
    ]) {
      expect(text, `GOOGLE_REQUEST_COLLAPSED: ${hidden}`).not.toContain(hidden);
    }
    const toggle = doc.querySelector("[data-google-request-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(doc.getElementById(toggle.getAttribute("aria-controls")!)?.hasAttribute("hidden")).toBe(
      true,
    );
  });
});

describe("every choice, in Google's order, one tap each (D5, D6)", () => {
  test("Brain's labels state each Always choice's scope, and the session choice sits right after Allow once", () => {
    expect(
      choices(draw(<GoogleReadApprovalCard request={threadRead} onAnswer={() => {}} />)),
      "SESSION_AFTER_ALLOW_ONCE",
    ).toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "Always allow this thread, Google account",
      "Always allow reading any thread, Google account",
      "Don't allow",
    ]);
    expect(
      choices(draw(<GoogleReadApprovalCard request={searchRead} onAnswer={() => {}} />)),
    ).toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "Always allow searching your mail, Google account",
      "Don't allow",
    ]);
  });

  test("Google's order is kept, whatever it is", () => {
    const reordered = {
      ...threadReadNoResource,
      choices: ["DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_ONCE"],
      labels: undefined,
    };
    expect(
      choices(draw(<GoogleReadApprovalCard request={reordered} onAnswer={() => {}} />)),
      "GOOGLE_ORDER_KEPT",
    ).toEqual([
      "Don't allow",
      "Always allow reading any thread, Google account",
      "Allow once",
      "Allow for this session, Brain",
    ]);
  });

  test("a value Brain does not know shows Google's label, its hidden character said in words, or the raw value; none is hidden", () => {
    expect(
      choices(draw(<GoogleReadApprovalCard request={unknownChoiceLabelled} onAnswer={() => {}} />)),
      "UNKNOWN_CHOICE_SHOWN",
    ).toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "Always allow mail from hidden character: right-to-left override example.ithaca, Google's words",
      "Don't allow",
    ]);
    const doc = draw(
      <GoogleReadApprovalCard request={unknownChoiceLabelled} onAnswer={() => {}} />,
    );
    const shown =
      [...doc.querySelectorAll("[data-google-choices] [data-bk-button]")][2]!.textContent ?? "";
    expect(shown, "UNKNOWN_LABEL_BIDI_VISIBLE").toContain("‹U+202E›");
    expect(shown).not.toContain("\u202E");
    expect(
      choices(draw(<GoogleReadApprovalCard request={unknownChoiceBare} onAnswer={() => {}} />)),
    ).toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "ALLOW_TEAM_ALWAYS, Google's words",
      "Don't allow",
    ]);
  });

  test("the session choice is offered only where the host can record it and Google offers Allow once", () => {
    expect(
      choices(draw(<GoogleReadApprovalCard request={noSessionGrant} onAnswer={() => {}} />)),
      "SESSION_NEEDS_GRANT",
    ).not.toContain("Allow for this session, Brain");
    const noOnce = {
      ...threadRead,
      choices: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      labels: undefined,
    };
    expect(
      choices(draw(<GoogleReadApprovalCard request={noOnce} onAnswer={() => {}} />)),
      "SESSION_NEEDS_ALLOW_ONCE",
    ).toEqual(["Always allow reading any thread, Google account", "Don't allow"]);
  });

  test("the Always note follows the last Always choice, and each Always choice is described by it", () => {
    const doc = draw(<GoogleReadApprovalCard request={threadRead} onAnswer={() => {}} />);
    const list = doc.querySelector("[data-google-choices]")!;
    const kids = [...list.children];
    const note = list.querySelector("[data-google-always-note]")!;
    expect(kids.indexOf(note), "after Always allow reading any thread, before Don't allow").toBe(4);
    const always = [...list.querySelectorAll("[data-bk-button]")].filter((b) =>
      b.getAttribute("aria-label")?.endsWith("Google account"),
    );
    expect(always.map((b) => b.getAttribute("aria-describedby"))).toEqual([note.id, note.id]);
  });
});

describe("the taint banner and the answered line", () => {
  test("a tainted chat's card carries the banner; an untainted one does not", () => {
    expect(
      draw(<GoogleReadApprovalCard request={threadRead} tainted />).querySelector(
        "[data-google-taint]",
      )?.textContent,
    ).toContain("didn't write");
    expect(
      draw(<GoogleReadApprovalCard request={threadRead} />).querySelector("[data-google-taint]"),
    ).toBeNull();
  });

  test("answered, the card is one line: the choice, the operation and Google's first line, with no choice offered again (D7)", () => {
    const doc = draw(
      <GoogleReadApprovalCard
        request={threadRead}
        answer={{ choice: "ALLOW_ONCE" }}
        onAnswer={() => {}}
      />,
    );
    expect(doc.querySelector("[data-google-answered-line]")?.textContent).toBe(
      "Allowed once · Read thread · Read the thread The loom, again · Penelope · 12 Jul",
    );
    expect(doc.querySelector("[data-google-choices]")).toBeNull();
    const session = draw(
      <GoogleReadApprovalCard
        request={searchRead}
        answer={{ choice: "ALLOW_ONCE", forSession: true }}
      />,
    );
    expect(session.querySelector("[data-google-answered-line]")?.textContent).toMatch(
      /^Allowed for this session · Mail search · /,
    );
    const denied = draw(
      <GoogleReadApprovalCard request={threadRead} answer={{ choice: "DENY_ONCE" }} />,
    );
    expect(denied.querySelector("[data-google-answered-line]")?.textContent).toMatch(
      /^Not allowed · Read thread/,
    );
  });

  test("the line names an Always choice's scope, and quotes Google's label for a value Brain does not know", () => {
    const line = (request: GoogleReadRequest, choice: string) =>
      draw(<GoogleReadApprovalCard request={request} answer={{ choice }} />).querySelector(
        "[data-google-answered-line]",
      )?.textContent;
    expect(line(threadRead, "ALLOW_RESOURCE_ALWAYS"), "ANSWERED_SCOPE_RESOURCE").toMatch(
      /^Always allowed this thread · Read thread · /,
    );
    expect(line(threadRead, "ALLOW_TOOL_ALWAYS"), "ANSWERED_SCOPE_TOOL").toMatch(
      /^Always allowed reading any thread · Read thread · /,
    );
    expect(line(searchRead, "ALLOW_TOOL_ALWAYS")).toMatch(
      /^Always allowed searching your mail · Mail search · /,
    );
    expect(
      line(unknownChoiceLabelled, "ALLOW_DOMAIN_ALWAYS"),
      "ANSWERED_UNKNOWN_QUOTES_LABEL",
    ).toMatch(
      /^Chose Always allow mail from ‹U\+202E› hidden character: right-to-left override example\.ithaca · Read thread · /,
    );
  });

  test("the line carries only the first line of Google's message", () => {
    const text = draw(
      <GoogleReadApprovalCard request={messageLong} answer={{ choice: "ALLOW_ONCE" }} />,
    ).querySelector("[data-google-answered-line]")?.textContent;
    expect(text, "ANSWERED_FIRST_LINE").toBe(
      "Allowed once · Read thread · Read the thread The loom, again · Penelope · 12 Jul",
    );
  });

  test("settled without an answer from this screen, the line says how and names no choice", () => {
    const elsewhere = draw(
      <GoogleReadApprovalCard request={threadRead} closed="answered" onAnswer={() => {}} />,
    );
    expect(elsewhere.querySelector("[data-google-answered-line]")?.textContent).toMatch(
      /^Answered on another device · Read thread · /,
    );
    expect(
      elsewhere.querySelector("[data-google-choices]"),
      "nothing can be answered again",
    ).toBeNull();
    for (const [closed, words] of [
      ["expired", "Ended without an answer"],
      ["ended", "Ended with the turn"],
      ["revoked", "No longer yours to answer"],
      ["unlisted", "No longer waiting"],
    ] as const) {
      const doc = draw(<GoogleReadApprovalCard request={searchRead} closed={closed} />);
      expect(
        doc.querySelector("[data-google-answered-line]")?.textContent,
        `CLOSED_WORDS: ${closed}`,
      ).toBe(`${words} · Mail search · Search mail for from:penelope after:2026/07/01`);
    }
    const both = draw(
      <GoogleReadApprovalCard
        request={threadRead}
        answer={{ choice: "ALLOW_ONCE" }}
        closed="ended"
      />,
    );
    expect(
      both.querySelector("[data-google-answered-line]")?.textContent,
      "an answer given here wins",
    ).toMatch(/^Allowed once · /);
  });
});

describe("a settled card's name (#5588)", () => {
  test("says the outcome in the line's own words, then what was read: never the question it asked", () => {
    const cases: [GoogleReadRequest, Parameters<typeof googleReadSettledName>[1], string][] = [
      [threadRead, { choice: "ALLOW_ONCE" }, "Google read approval: allowed once, read thread"],
      [
        searchRead,
        { choice: "ALLOW_ONCE", forSession: true },
        "Google read approval: allowed for this session, mail search",
      ],
      [threadRead, { choice: "DENY_ONCE" }, "Google read approval: not allowed, read thread"],
      [
        threadRead,
        { choice: "ALLOW_RESOURCE_ALWAYS" },
        "Google read approval: always allowed this thread, read thread",
      ],
      [threadRead, "answered", "Google read approval: answered on another device, read thread"],
      [searchRead, "expired", "Google read approval: ended without an answer, mail search"],
      // A value Brain does not know is named by Google's label, as the line quotes it, its hidden character spoken.
      [
        unknownChoiceLabelled,
        { choice: "ALLOW_DOMAIN_ALWAYS" },
        "Google read approval: chose Always allow mail from hidden character: right-to-left override example.ithaca, read thread",
      ],
      [
        unknownChoiceBare,
        { choice: "ALLOW_TEAM_ALWAYS" },
        "Google read approval: chose ALLOW_TEAM_ALWAYS, read thread",
      ],
    ];
    for (const [request, settled, name] of cases)
      expect(
        googleReadSettledName(request, settled),
        `SETTLED_NAME: ${JSON.stringify(settled)}`,
      ).toBe(name);
  });
});

describe("the item line names the mail from this chat's own results (#5268)", () => {
  /** The card's own children, in order: where the item sits between Brain's question and Google's message. */
  const order = (doc: Document) =>
    [...doc.querySelector("[data-google-read-approval]")!.children]
      .map((el) =>
        el.matches("h3")
          ? "question"
          : el.matches("[data-google-item]")
            ? "item"
            : el.matches("[data-google-message]")
              ? "google"
              : null,
      )
      .filter(Boolean);

  test("a thread read names its subject, sender and date under Brain's question and before Google's message", () => {
    const doc = draw(
      <GoogleReadApprovalCard
        request={messageRepeatsQuestion}
        item={itemThread}
        onAnswer={() => {}}
      />,
    );
    const item = doc.querySelector("[data-google-item]");
    expect(item?.getAttribute("data-google-item"), "ITEM_NAMED").toBe("named");
    expect(order(doc), "ITEM_UNDER_QUESTION_BEFORE_GOOGLE").toEqual(["question", "item", "google"]);
    expect(item!.querySelector("figcaption")?.textContent).toBe("From this chat's results");
    expect(item!.querySelector("[data-google-item-subject]")?.textContent, "ITEM_SUBJECT").toBe(
      "The loom, again",
    );
    expect(item!.querySelector("[data-google-item-sender]")?.textContent, "ITEM_SENDER").toBe(
      "Penelope",
    );
    const time = item!.querySelector("time");
    expect(time?.textContent, "ITEM_DATE").toBe("Sun 12 Jul 18:02");
    expect(time?.getAttribute("datetime")).toBe("2026-07-12T18:02:00Z");
  });

  test("a message read names its email the same way", () => {
    const item = draw(
      <GoogleReadApprovalCard request={messageReadRepeatsQuestion} item={itemMessage} />,
    ).querySelector("[data-google-item]")!;
    expect(item, "ITEM_DRAWN").not.toBeNull();
    expect(item.getAttribute("data-google-item")).toBe("named");
    expect(item.querySelector("[data-google-item-subject]")?.textContent).toBe(
      "Pigs, and a stranger at the hut",
    );
    expect(item.querySelector("[data-google-item-sender]")?.textContent).toBe("Eumaeus");
    expect(item.querySelector("time")?.textContent).toBe("Fri 10 Jul 07:40");
  });

  test("an id this chat's results never returned says so plainly and names nothing", () => {
    for (const [request, noun] of [
      [messageRepeatsQuestion, "thread"],
      [messageReadRepeatsQuestion, "email"],
    ] as const) {
      const doc = draw(<GoogleReadApprovalCard request={request} item={itemUnknown} />);
      const item = doc.querySelector("[data-google-item]");
      expect(item?.getAttribute("data-google-item"), `ITEM_UNKNOWN: ${noun}`).toBe("unknown");
      expect(item!.textContent, "ITEM_UNKNOWN_WORDS").toBe(
        `Not from this chat's results. Brain can't say which ${noun} this is.`,
      );
      expect(
        item!.querySelector("[data-untrusted-field], time"),
        "nothing named, nothing untrusted",
      ).toBeNull();
      expect(order(doc)).toEqual(["question", "item", "google"]);
    }
  });

  test("when the chat's record is incomplete the card says Brain can't name the mail, never that it is not from this chat (review F1)", () => {
    for (const [request, noun] of [
      [messageRepeatsQuestion, "thread"],
      [messageReadRepeatsQuestion, "email"],
    ] as const) {
      const doc = draw(<GoogleReadApprovalCard request={request} item={itemUnavailable} />);
      const item = doc.querySelector("[data-google-item]");
      expect(item?.getAttribute("data-google-item"), `ITEM_UNAVAILABLE: ${noun}`).toBe(
        "unavailable",
      );
      expect(item!.textContent, "ITEM_UNAVAILABLE_WORDS").toBe(
        `Brain can't name this ${noun}: its record of this chat's results is incomplete.`,
      );
      expect(item!.textContent, "ITEM_UNAVAILABLE_NOT_A_PROVENANCE_CLAIM").not.toContain(
        "Not from this chat's results",
      );
      expect(
        item!.querySelector("[data-untrusted-field], time"),
        "nothing named, nothing untrusted",
      ).toBeNull();
      expect(order(doc)).toEqual(["question", "item", "google"]);
    }
  });

  test("the item is inert: a link, an image and a tag stay the text, and each direction-changing character is drawn as its marker", () => {
    const item = draw(
      <GoogleReadApprovalCard request={messageRepeatsQuestion} item={itemHostile} />,
    ).querySelector("[data-google-item]")!;
    expect(item, "ITEM_DRAWN").not.toBeNull();
    expect(
      item.querySelectorAll("a, img, button, [role='link']").length,
      "ITEM_NO_LINK_OR_IMAGE",
    ).toBe(0);
    const subject = item.querySelector("[data-google-item-subject]")!.textContent ?? "";
    const sender = item.querySelector("[data-google-item-sender]")!.textContent ?? "";
    expect(subject, "ITEM_LINK_AS_TEXT").toContain(
      "[the ledger](https://ithaca-steward.example/ledger)",
    );
    expect(subject, "ITEM_IMAGE_AS_TEXT").toContain(
      "![seal](https://ithaca-steward.example/seal.png)",
    );
    expect(sender).toContain("[the steward](https://ithaca-steward.example/)");
    expect(sender).toContain('<img src="https://ithaca-steward.example/pixel.png">');
    // Each chip's name, which says nothing about what the chip draws.
    expect(
      [...item.querySelectorAll("[data-hidden-char]")].map((el) =>
        el.getAttribute("data-hidden-char"),
      ),
      "ITEM_BIDI_VISIBLE",
    ).toEqual(["‹U+202E›", "‹U+2067›", "‹U+2069›", "‹U+200F›"]);
    // What a sighted reader sees: the subject and the sender, each marker drawn where its character was.
    expect(
      ["[data-google-item-subject]", "[data-google-item-sender]"].map((slot) =>
        drawnText(item.querySelector(slot)!),
      ),
      "ITEM_BIDI_DRAWN: the subject and the sender as drawn",
    ).toEqual([
      "Invoice for the shroud wool ‹U+202E›txt.exe [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png)",
      'Antinous ‹U+2067›[the steward](https://ithaca-steward.example/)‹U+2069› <img src="https://ithaca-steward.example/pixel.png"> ‹U+200F›',
    ]);
    for (const char of ["\u202E", "\u2067", "\u2069", "\u200F"])
      expect(item.textContent, "ITEM_BIDI_REMOVED").not.toContain(char);
    expect(
      item.querySelectorAll(
        "[data-google-item-subject] [data-untrusted-field], [data-google-item-sender] [data-untrusted-field]",
      ).length,
      "subject and sender each sit in an untrusted field",
    ).toBe(2);
  });

  test("a missing subject or sender says so, as a Gmail row does", () => {
    const none = draw(
      <GoogleReadApprovalCard request={messageRepeatsQuestion} item={itemMissing} />,
    ).querySelector("[data-google-item]")!;
    expect(none, "ITEM_DRAWN").not.toBeNull();
    expect(none.querySelector("[data-google-item-subject]")?.textContent, "ITEM_NO_SUBJECT").toBe(
      "— no subject",
    );
    expect(none.querySelector("[data-google-item-sender]")?.textContent, "ITEM_NO_SENDER").toBe(
      "— sender not given",
    );
    expect(none.querySelector("time")?.textContent).toBe("Sun 12 Jul 18:02");
    const undated = draw(
      <GoogleReadApprovalCard
        request={messageRepeatsQuestion}
        item={{ ...itemThread, sender: null, date: null }}
      />,
    ).querySelector("[data-google-item]")!;
    expect(undated.querySelector("[data-google-item-subject]")?.textContent).toBe(
      "The loom, again",
    );
    expect(
      undated.querySelector("[data-google-item-meta]")?.textContent,
      "no date, no separator",
    ).toBe("— sender not given");
  });

  test("a subject or sender the host cut says so", () => {
    const item = draw(
      <GoogleReadApprovalCard request={messageRepeatsQuestion} item={itemCut} />,
    ).querySelector("[data-google-item]")!;
    expect(item, "ITEM_DRAWN").not.toBeNull();
    expect(item.querySelector("[data-google-item-subject]")?.textContent, "ITEM_CUT").toBe(
      "The loom, again (cut)",
    );
    expect(item.querySelector("[data-google-item-sender]")?.textContent).toBe("Penelope (cut)");
  });

  test("a search, draft or label read is unchanged, whatever item it is given", () => {
    for (const request of [searchRead, draftRead, labelsList]) {
      const plain = renderToStaticMarkup(
        <GoogleReadApprovalCard request={request} onAnswer={() => {}} />,
      );
      expect(
        renderToStaticMarkup(
          <GoogleReadApprovalCard request={request} item={itemThread} onAnswer={() => {}} />,
        ),
        `ITEM_ONLY_FOR_READS: ${request.operation}`,
      ).toBe(plain);
    }
    expect(
      draw(<GoogleReadApprovalCard request={threadRead} />).querySelector("[data-google-item]"),
      "no item given, none drawn",
    ).toBeNull();
  });

  test("answered, the one line keeps its words (D7) whatever the item", () => {
    const line = (item?: GoogleReadItem) =>
      draw(
        <GoogleReadApprovalCard
          request={threadRead}
          item={item}
          answer={{ choice: "ALLOW_ONCE" }}
        />,
      ).querySelector("[data-google-answered-line]")?.textContent;
    expect(line(itemThread), "ANSWERED_LINE_UNCHANGED").toBe(line());
    expect(line(itemUnknown)).toBe(line());
    expect(line(itemUnavailable)).toBe(line());
  });
});
