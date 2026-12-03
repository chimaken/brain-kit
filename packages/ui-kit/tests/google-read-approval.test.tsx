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
  messageHostile, messageLong, noSessionGrant, searchRead, threadRead, threadReadNoResource, unknownChoiceBare, unknownChoiceLabelled,
} from "../fixtures/google-read-approvals.js";
import { GoogleReadApprovalCard, type GoogleReadRequest } from "../src/google/GoogleReadApprovalCard.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

/** The choice buttons' accessible names, in order. */
const choices = (doc: Document) =>
  [...doc.querySelectorAll("[data-google-choices] [data-bk-button]")].map((b) => b.getAttribute("aria-label"));

describe("the payload's shape fits the kit's", () => {
  test("compile-time proof (tsc, not this runner): the host's read payload type-checks as the card's request", () => {
    // The proof is the typecheck: this assignment fails `tsc` if the contract drifts from the kit's shape.
    const payload = { request: "read", ...threadRead, choices: [...threadRead.choices], labels: [...threadRead.labels!] } as GoogleReadApproval;
    const request: GoogleReadRequest = payload;
    expect(request.operation).toBe("gmail.thread.get");
  });
});

describe("Google's message is inert (D2)", () => {
  const doc = draw(<GoogleReadApprovalCard request={messageHostile} />);
  const message = doc.querySelector("[data-google-message]")!;

  test("a link, an image and a tag stay the text Google sent", () => {
    expect(message.querySelectorAll("a, img, button, [role='link']").length, "GOOGLE_MESSAGE_NO_LINK_OR_IMAGE").toBe(0);
    const text = message.textContent ?? "";
    expect(text, "GOOGLE_MESSAGE_LINK_AS_TEXT").toContain("[the ledger](https://ithaca-steward.example/ledger)");
    expect(text, "GOOGLE_MESSAGE_IMAGE_AS_TEXT").toContain("![seal](https://ithaca-steward.example/seal.png)");
    expect(text).toContain('<img src="https://ithaca-steward.example/pixel.png">');
  });

  test("each direction-changing character, in bold or not, is drawn as its marker and never reaches the page", () => {
    expect([...message.querySelectorAll("[data-hidden-char]")].map((el) => el.getAttribute("data-hidden-char")), "GOOGLE_MESSAGE_BIDI_VISIBLE")
      .toEqual(["‹U+202E›", "‹U+200F›"]);
    expect(message.textContent, "GOOGLE_MESSAGE_BIDI_REMOVED").not.toContain("\u202E");
    expect(message.textContent).not.toContain("\u200F");
  });

  test("bold is the one markup it keeps, and the text is inside an untrusted block labelled as Google's", () => {
    expect(message.querySelector("strong")?.textContent).toBe("Invoice for the shroud wool ‹U+202E› hidden character: right-to-left override txt.exe");
    expect(message.querySelector("figcaption")?.textContent).toBe("Google's description");
    expect(message.querySelector("[data-untrusted-text]"), "the message body is an untrusted block").not.toBeNull();
    expect(message.querySelector("[data-untrusted-text]")!.className, "GOOGLE_MESSAGE_CLAMPED: three lines, then Show all").toBe("bk-ut-clamp");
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
    for (const hidden of [threadRead.question!, "ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "DENY_ONCE", "get_thread", "19a1c0de0f2b4a01"]) {
      expect(text, `GOOGLE_REQUEST_COLLAPSED: ${hidden}`).not.toContain(hidden);
    }
    const toggle = doc.querySelector("[data-google-request-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(doc.getElementById(toggle.getAttribute("aria-controls")!)?.hasAttribute("hidden")).toBe(true);
  });
});

describe("every choice, in Google's order, one tap each (D5, D6)", () => {
  test("Brain's labels state each Always choice's scope, and the session choice sits right after Allow once", () => {
    expect(choices(draw(<GoogleReadApprovalCard request={threadRead} onAnswer={() => {}} />)), "SESSION_AFTER_ALLOW_ONCE").toEqual([
      "Allow once",
      "Allow for this session, Brain",
      "Always allow this thread, Google account",
      "Always allow reading any thread, Google account",
      "Don't allow",
    ]);
    expect(choices(draw(<GoogleReadApprovalCard request={searchRead} onAnswer={() => {}} />))).toEqual([
      "Allow once", "Allow for this session, Brain", "Always allow searching your mail, Google account", "Don't allow",
    ]);
  });

  test("Google's order is kept, whatever it is", () => {
    const reordered = { ...threadReadNoResource, choices: ["DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_ONCE"], labels: undefined };
    expect(choices(draw(<GoogleReadApprovalCard request={reordered} onAnswer={() => {}} />)), "GOOGLE_ORDER_KEPT").toEqual([
      "Don't allow", "Always allow reading any thread, Google account", "Allow once", "Allow for this session, Brain",
    ]);
  });

  test("a value Brain does not know shows Google's label, its hidden character said in words, or the raw value; none is hidden", () => {
    expect(choices(draw(<GoogleReadApprovalCard request={unknownChoiceLabelled} onAnswer={() => {}} />)), "UNKNOWN_CHOICE_SHOWN").toEqual([
      "Allow once", "Allow for this session, Brain",
      "Always allow mail from hidden character: right-to-left override example.ithaca, Google's words", "Don't allow",
    ]);
    const doc = draw(<GoogleReadApprovalCard request={unknownChoiceLabelled} onAnswer={() => {}} />);
    const shown = [...doc.querySelectorAll("[data-google-choices] [data-bk-button]")][2]!.textContent ?? "";
    expect(shown, "UNKNOWN_LABEL_BIDI_VISIBLE").toContain("‹U+202E›");
    expect(shown).not.toContain("\u202E");
    expect(choices(draw(<GoogleReadApprovalCard request={unknownChoiceBare} onAnswer={() => {}} />))).toEqual([
      "Allow once", "Allow for this session, Brain", "ALLOW_TEAM_ALWAYS, Google's words", "Don't allow",
    ]);
  });

  test("the session choice is offered only where the host can record it and Google offers Allow once", () => {
    expect(choices(draw(<GoogleReadApprovalCard request={noSessionGrant} onAnswer={() => {}} />)), "SESSION_NEEDS_GRANT").not.toContain("Allow for this session, Brain");
    const noOnce = { ...threadRead, choices: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"], labels: undefined };
    expect(choices(draw(<GoogleReadApprovalCard request={noOnce} onAnswer={() => {}} />)), "SESSION_NEEDS_ALLOW_ONCE").toEqual([
      "Always allow reading any thread, Google account", "Don't allow",
    ]);
  });

  test("the Always note follows the last Always choice, and each Always choice is described by it", () => {
    const doc = draw(<GoogleReadApprovalCard request={threadRead} onAnswer={() => {}} />);
    const list = doc.querySelector("[data-google-choices]")!;
    const kids = [...list.children];
    const note = list.querySelector("[data-google-always-note]")!;
    expect(kids.indexOf(note), "after Always allow reading any thread, before Don't allow").toBe(4);
    const always = [...list.querySelectorAll("[data-bk-button]")].filter((b) => b.getAttribute("aria-label")?.endsWith("Google account"));
    expect(always.map((b) => b.getAttribute("aria-describedby"))).toEqual([note.id, note.id]);
  });
});

describe("the taint banner and the answered line", () => {
  test("a tainted chat's card carries the banner; an untainted one does not", () => {
    expect(draw(<GoogleReadApprovalCard request={threadRead} tainted />).querySelector("[data-google-taint]")?.textContent).toContain("didn't write");
    expect(draw(<GoogleReadApprovalCard request={threadRead} />).querySelector("[data-google-taint]")).toBeNull();
  });

  test("answered, the card is one line: the choice, the operation and Google's first line, with no choice offered again (D7)", () => {
    const doc = draw(<GoogleReadApprovalCard request={threadRead} answer={{ choice: "ALLOW_ONCE" }} onAnswer={() => {}} />);
    expect(doc.querySelector("[data-google-answered-line]")?.textContent).toBe("Allowed once · Read thread · Read the thread The loom, again · Penelope · 12 Jul");
    expect(doc.querySelector("[data-google-choices]")).toBeNull();
    const session = draw(<GoogleReadApprovalCard request={searchRead} answer={{ choice: "ALLOW_ONCE", forSession: true }} />);
    expect(session.querySelector("[data-google-answered-line]")?.textContent).toMatch(/^Allowed for this session · Mail search · /);
    const denied = draw(<GoogleReadApprovalCard request={threadRead} answer={{ choice: "DENY_ONCE" }} />);
    expect(denied.querySelector("[data-google-answered-line]")?.textContent).toMatch(/^Not allowed · Read thread/);
  });

  test("the line names an Always choice's scope, and quotes Google's label for a value Brain does not know", () => {
    const line = (request: GoogleReadRequest, choice: string) =>
      draw(<GoogleReadApprovalCard request={request} answer={{ choice }} />).querySelector("[data-google-answered-line]")?.textContent;
    expect(line(threadRead, "ALLOW_RESOURCE_ALWAYS"), "ANSWERED_SCOPE_RESOURCE").toMatch(/^Always allowed this thread · Read thread · /);
    expect(line(threadRead, "ALLOW_TOOL_ALWAYS"), "ANSWERED_SCOPE_TOOL").toMatch(/^Always allowed reading any thread · Read thread · /);
    expect(line(searchRead, "ALLOW_TOOL_ALWAYS")).toMatch(/^Always allowed searching your mail · Mail search · /);
    expect(line(unknownChoiceLabelled, "ALLOW_DOMAIN_ALWAYS"), "ANSWERED_UNKNOWN_QUOTES_LABEL")
      .toMatch(/^Chose Always allow mail from ‹U\+202E› hidden character: right-to-left override example\.ithaca · Read thread · /);
  });

  test("the line carries only the first line of Google's message", () => {
    const text = draw(<GoogleReadApprovalCard request={messageLong} answer={{ choice: "ALLOW_ONCE" }} />).querySelector("[data-google-answered-line]")?.textContent;
    expect(text, "ANSWERED_FIRST_LINE").toBe("Allowed once · Read thread · Read the thread The loom, again · Penelope · 12 Jul");
  });

  test("settled without an answer from this screen, the line says how and names no choice", () => {
    const elsewhere = draw(<GoogleReadApprovalCard request={threadRead} closed="answered" onAnswer={() => {}} />);
    expect(elsewhere.querySelector("[data-google-answered-line]")?.textContent).toMatch(/^Answered on another device · Read thread · /);
    expect(elsewhere.querySelector("[data-google-choices]"), "nothing can be answered again").toBeNull();
    for (const [closed, words] of [["expired", "Ended without an answer"], ["ended", "Ended with the turn"], ["revoked", "No longer yours to answer"], ["unlisted", "No longer waiting"]] as const) {
      const doc = draw(<GoogleReadApprovalCard request={searchRead} closed={closed} />);
      expect(doc.querySelector("[data-google-answered-line]")?.textContent, `CLOSED_WORDS: ${closed}`).toBe(`${words} · Mail search · Search mail for from:penelope after:2026/07/01`);
    }
    const both = draw(<GoogleReadApprovalCard request={threadRead} answer={{ choice: "ALLOW_ONCE" }} closed="ended" />);
    expect(both.querySelector("[data-google-answered-line]")?.textContent, "an answer given here wins").toMatch(/^Allowed once · /);
  });
});
