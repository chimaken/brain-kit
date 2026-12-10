/**
 * Google's reads answered without a card, and the chat's read grants, as
 * markup (#5215): a pure function of props. What only a browser can answer
 * (opening the details, the three-line fold, a press, geometry) is in the
 * stories' play functions under `stories/google/`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";

import {
  answeredHostile,
  answeredThread,
  answeredWithheld,
  changeReads,
  changeReadsPartlyWithheld,
  draftReadBack,
  messageGrantEnded,
  searchGrantNearLimit,
  searchHits,
  threadGrant,
} from "../fixtures/google-read-answered.js";
import { accent } from "../src/tokens.js";
import {
  GoogleReadAnsweredLine,
  type GoogleReadAnsweredEntry,
  type GoogleReadGrantState,
} from "../src/google/GoogleReadAnsweredLine.js";
import { GoogleReadGrantList } from "../src/google/GoogleReadGrantList.js";
import { drawnText } from "./_drawn-text.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const endControls = (doc: Document) => [
  ...doc.querySelectorAll("[data-google-read-answered] [data-bk-button]"),
];
const summary = (doc: Document) => doc.querySelector("[data-google-answered-summary]")?.textContent;

describe("the answered record's shape fits the kit's", () => {
  test("compile-time proof (tsc, not this runner): a host record maps onto an entry without a cast", () => {
    const record = {
      id: "answered-loom",
      approval: { ...answeredThread.request, request: "read" },
      choice: "ALLOW_ONCE",
      withheld: { reason: "cancelled" },
    } as unknown as GoogleReadAnswered;
    const entry: GoogleReadAnsweredEntry = {
      id: record.id,
      request: record.approval,
      choice: record.choice,
      withheld: record.withheld,
    };
    expect(entry.request.operation).toBe("gmail.thread.get");
  });
});

describe("the answered line", () => {
  test("one request answered by the session grant: one line that says so, with the first line of Google's message", () => {
    const doc = draw(
      <GoogleReadAnsweredLine
        entries={[answeredThread]}
        answeredBy={{ kind: "grant", grant: "live" }}
        onEndGrant={() => {}}
      />,
    );
    expect(doc.querySelectorAll("[data-google-read-answered]")).toHaveLength(1);
    expect(summary(doc)).toBe(
      "Google asked to read a thread: allowed for this session · Read the thread The loom, again · Penelope · 12 Jul",
    );
    expect(
      doc.querySelector("[data-google-answered-toggle]")!.getAttribute("aria-expanded"),
      "details closed at rest",
    ).toBe("false");
  });

  test("a run of a search's thread reads is one line that counts them and names the search, read by its tool", () => {
    const doc = draw(
      <GoogleReadAnsweredLine
        entries={searchHits}
        answeredBy={{ kind: "search" }}
        onEndGrant={() => {}}
      />,
    );
    expect(summary(doc)).toBe("Google asked to read 3 threads: allowed with the search");
    expect(doc.querySelector("[data-google-read-answered]")!.getAttribute("data-entries")).toBe(
      "3",
    );
  });

  test("a search's own reads offer no control, whatever the consumer passes", () => {
    const doc = draw(
      <GoogleReadAnsweredLine
        entries={searchHits}
        answeredBy={{ kind: "search" }}
        onEndGrant={() => {}}
      />,
    );
    expect(endControls(doc), "SEARCH_NO_END_CONTROL").toHaveLength(0);
    expect(doc.querySelector("[data-google-grant-ended]")).toBeNull();
  });

  test("a change's own reads (#5517) are one line that names the change, with no control, whatever the consumer passes", () => {
    const run = draw(
      <GoogleReadAnsweredLine
        entries={changeReads}
        answeredBy={{ kind: "write" }}
        onEndGrant={() => {}}
      />,
    );
    expect(summary(run), "WRITE_LINE_NAMES_CHANGE").toBe(
      "Google asked to read 2 emails: allowed with the change",
    );
    expect(run.querySelector("[data-google-read-answered]")!.getAttribute("data-answered-by")).toBe(
      "write",
    );
    expect(endControls(run), "WRITE_NO_END_CONTROL").toHaveLength(0);
    expect(run.querySelector("[data-google-grant-ended]")).toBeNull();
    const readBack = draw(
      <GoogleReadAnsweredLine entries={[draftReadBack]} answeredBy={{ kind: "write" }} />,
    );
    expect(summary(readBack)).toBe(
      "Google asked to read a draft: allowed with the change · Read the draft Leaving for Sparta",
    );
  });

  test("the control is offered only for a grant that can still be ended", () => {
    const cases: [GoogleReadGrantState, number, boolean][] = [
      ["live", 1, false],
      ["ending", 1, false],
      ["ended", 0, true],
      ["unknown", 0, false],
    ];
    for (const [grant, controls, endedNote] of cases) {
      const doc = draw(
        <GoogleReadAnsweredLine
          entries={[answeredThread]}
          answeredBy={{ kind: "grant", grant }}
          onEndGrant={() => {}}
        />,
      );
      expect(endControls(doc), `GRANT_CONTROL: ${grant}`).toHaveLength(controls);
      expect(
        doc.querySelector("[data-google-grant-ended]") !== null,
        `GRANT_ENDED_NOTE: ${grant}`,
      ).toBe(endedNote);
    }
    const ending = draw(
      <GoogleReadAnsweredLine
        entries={[answeredThread]}
        answeredBy={{ kind: "grant", grant: "ending" }}
        onEndGrant={() => {}}
      />,
    );
    expect(
      endControls(ending)[0]!.getAttribute("aria-disabled"),
      "an end on its way is inert",
    ).toBe("true");
    const noHandler = draw(
      <GoogleReadAnsweredLine
        entries={[answeredThread]}
        answeredBy={{ kind: "grant", grant: "live" }}
      />,
    );
    expect(endControls(noHandler), "no handler, no control").toHaveLength(0);
  });

  test("Google's words in the line are inert: no link or image, and each direction-changing character drawn as its marker", () => {
    const doc = draw(
      <GoogleReadAnsweredLine
        entries={[answeredHostile]}
        answeredBy={{ kind: "grant", grant: "live" }}
      />,
    );
    const line = doc.querySelector("[data-google-answered-summary]")!;
    expect(line.querySelectorAll("a, img").length, "LINE_NO_LINK_OR_IMAGE").toBe(0);
    // Each chip's name, which says nothing about what the chip draws.
    expect(
      [...line.querySelectorAll("[data-hidden-char]")].map((el) =>
        el.getAttribute("data-hidden-char"),
      ),
      "LINE_BIDI_VISIBLE",
    ).toEqual(["‹U+202E›", "‹U+200F›"]);
    // What a sighted reader sees: Google's first line, without its bold marks, each marker drawn where its character was.
    expect(
      drawnText(line.querySelector("[data-untrusted-field]")!),
      "LINE_BIDI_DRAWN: Google's words as drawn",
    ).toBe(
      'Read the thread Invoice for the shroud wool ‹U+202E›txt.exe · see‹U+200F› [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png) <img src="https://ithaca-steward.example/pixel.png">',
    );
    expect(line.textContent).not.toContain("\u202E");
    expect(line.textContent).toContain("[the ledger](https://ithaca-steward.example/ledger)");
  });

  test("an answer that never left (#5576) reads withheld, drawn in red where an answered line says what answered, and its grant can still be ended", () => {
    const doc = draw(
      <GoogleReadAnsweredLine
        entries={[answeredWithheld]}
        answeredBy={{ kind: "grant", grant: "live" }}
        onEndGrant={() => {}}
      />,
    );
    expect(summary(doc), "WITHHELD_LINE_SAYS_SO").toBe(
      "Google asked to read a thread: withheld · Read the thread The loom, again · Penelope · 12 Jul",
    );
    const line = doc.querySelector("[data-google-read-answered]")!;
    expect(line.getAttribute("data-withheld"), "WITHHELD_LINE_MARKED").toBe("1");
    const outcome = doc.querySelector<HTMLElement>("[data-google-answered-outcome]")!;
    expect(outcome.getAttribute("style"), "WITHHELD_OUTCOME_INK").toContain(accent.red.ink);
    expect(endControls(doc), "WITHHELD_GRANT_STILL_ENDABLE").toHaveLength(1);
    const answered = draw(
      <GoogleReadAnsweredLine
        entries={[answeredThread]}
        answeredBy={{ kind: "grant", grant: "live" }}
      />,
    );
    expect(
      [
        answered.querySelector("[data-google-read-answered]")!.hasAttribute("data-withheld"),
        answered.querySelector("[data-google-answered-outcome]")!.getAttribute("style") ?? "",
      ],
      "ANSWERED_LINE_NOT_WITHHELD",
    ).toEqual([false, "font-weight:600"]);
  });

  test("a run with one of its answers withheld (#5576) still says what answered, and counts the one withheld", () => {
    const doc = draw(
      <GoogleReadAnsweredLine entries={changeReadsPartlyWithheld} answeredBy={{ kind: "write" }} />,
    );
    expect(summary(doc), "PARTLY_WITHHELD_LINE").toBe(
      "Google asked to read 2 emails: allowed with the change, 1 withheld",
    );
    expect(
      doc.querySelector("[data-google-read-answered]")!.getAttribute("data-withheld"),
      "PARTLY_WITHHELD_MARKED",
    ).toBe("1");
    const all = draw(
      <GoogleReadAnsweredLine
        entries={changeReads.map((entry) => ({ ...entry, withheld: { reason: "cancelled" } }))}
        answeredBy={{ kind: "write" }}
      />,
    );
    expect(summary(all), "ALL_WITHHELD_LINE").toBe("Google asked to read 2 emails: withheld");
  });

  test("no entries draws nothing", () => {
    expect(
      renderToStaticMarkup(<GoogleReadAnsweredLine entries={[]} answeredBy={{ kind: "search" }} />),
    ).toBe("");
  });
});

describe("the grant list", () => {
  test("each live grant: its operation, when it was granted and lapses, its count, and an End control", () => {
    const doc = draw(
      <GoogleReadGrantList grants={[threadGrant, searchGrantNearLimit]} onEnd={async () => {}} />,
    );
    const rows = [...doc.querySelectorAll("[data-google-read-grant]")];
    expect(rows.map((row) => row.getAttribute("data-google-read-grant"))).toEqual([
      "grant-threads",
      "grant-search",
    ]);
    expect(rows[0]!.querySelector("[data-google-grant-times]")!.textContent).toBe(
      "Granted Sun 12 Jul 09:14 · lapses Mon 13 Jul 09:14",
    );
    expect(rows[0]!.querySelector("[data-google-grant-count]")!.textContent).toBe(
      "12 of 100 requests answered",
    );
    expect(
      rows.map((row) => row.querySelector("[data-bk-button]")?.getAttribute("aria-label")),
    ).toEqual([
      "End this chat's grant for reading threads",
      "End this chat's grant for searching your mail",
    ]);
  });

  test("a grant near its limit says how many requests are left", () => {
    const doc = draw(
      <GoogleReadGrantList grants={[searchGrantNearLimit]} onEnd={async () => {}} />,
    );
    const row = doc.querySelector("[data-google-read-grant]")!;
    expect(row.hasAttribute("data-near")).toBe(true);
    expect(row.querySelector("[data-google-grant-count]")!.textContent).toBe(
      "96 of 100 requests answered · 4 left",
    );
    const early = draw(<GoogleReadGrantList grants={[threadGrant]} onEnd={async () => {}} />);
    expect(early.querySelector("[data-google-read-grant]")!.hasAttribute("data-near")).toBe(false);
  });

  test("an ended grant keeps its row and offers no control", () => {
    const doc = draw(<GoogleReadGrantList grants={[messageGrantEnded]} onEnd={async () => {}} />);
    const row = doc.querySelector("[data-google-read-grant]")!;
    expect(row.getAttribute("data-state")).toBe("ended");
    expect(row.querySelector("[data-bk-button]"), "LIST_ENDED_NO_CONTROL").toBeNull();
    expect(row.querySelector("[data-google-grant-ended]")!.textContent).toBe("Ended");
  });

  test("an unverified grant offers no control and the list says its check failed", () => {
    const doc = draw(
      <GoogleReadGrantList
        grants={[{ ...threadGrant, state: "unverified" }, messageGrantEnded]}
        onEnd={async () => {}}
      />,
    );
    const [stale] = [...doc.querySelectorAll("[data-google-read-grant]")];
    expect(stale!.getAttribute("data-state")).toBe("unverified");
    expect(stale!.querySelector("[data-bk-button]"), "LIST_UNVERIFIED_NO_CONTROL").toBeNull();
    expect(stale!.querySelector("[data-google-grant-unverified]")!.textContent).toBe("Unconfirmed");
    expect(
      doc.querySelector("[data-google-grants-unverified]"),
      "LIST_UNVERIFIED_NOTICE",
    ).not.toBeNull();
    const live = draw(<GoogleReadGrantList grants={[threadGrant]} onEnd={async () => {}} />);
    expect(
      live.querySelector("[data-google-grants-unverified]"),
      "a confirmed list carries no notice",
    ).toBeNull();
  });

  test("no grants: the empty state", () => {
    const doc = draw(<GoogleReadGrantList grants={[]} onEnd={async () => {}} />);
    expect(doc.querySelector("[data-google-grants-empty]")).not.toBeNull();
    expect(doc.querySelectorAll("[data-google-read-grant]")).toHaveLength(0);
  });
});
