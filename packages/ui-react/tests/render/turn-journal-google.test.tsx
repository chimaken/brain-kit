import {
  registerTurnJournalGoogleDom,
  unregisterTurnJournalGoogleDom,
} from "./turn-journal-google-dom.js";
registerTurnJournalGoogleDom();
import { afterAll, afterEach, expect, test, vi } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { setImmediate as nodeSetImmediate } from "node:timers";
import type {
  GoogleUndoEntry,
  GoogleUndoListing,
  GoogleUndoResult,
  JournalGoogleAction,
  JournalOutwardAction,
  TurnJournalDetails,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";
import { GoogleUnknownChangesPanel } from "../../src/components/chat/google-unknown-changes.js";
import { undoGoogleInverse } from "../../src/lib/google-undo.js";

// The journal's own words, written out here rather than read from its source (#5599).
const UNDO_ANSWER_LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";
const UNDO_LIST_UNVERIFIED =
  "Brain couldn't check which Gmail changes can be undone, so none offers Undo. Close and reopen the journal to try again.";
const UNDO_HELD = "Undo is held until Brain can check this change again.";
const NOT_HERE = /Undo is not available here yet\.$/;

// The turn journal's two Google classes (#4216): reversible calls in their own
// section, irreversible ones with the outward receipts in the operation's words.
const turnId = "odysseus-journal",
  sessionId = "ithaca",
  draft = "r-8f2c41d9e0b7a6c5";
const summary: TurnJournalSummary = {
  state: "complete",
  changedFiles: 0,
  steeringFiles: 0,
  keptFiles: 0,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: Date.UTC(2026, 6, 12),
};
const reversible = (
  id: number,
  operation: string,
  decision: JournalGoogleAction["decision"],
  target: string | null,
  tainted = false,
  admission: JournalGoogleAction["admission"] = null,
): JournalGoogleAction => ({
  id,
  at: summary.observedAt!,
  callId: `call-${id}`,
  tool: "brain_google_gmail",
  operation,
  effect: "reversible",
  target,
  tainted,
  decision,
  admission,
  revertible: false,
  undoAvailable: false,
});
const outward = (
  id: number,
  decision: JournalOutwardAction["decision"],
  target: string | null,
  operation?: string,
): JournalOutwardAction => ({
  id,
  at: summary.observedAt!,
  tool: operation ? "brain_google_gmail" : "Bash",
  action: operation ? "google_write" : "git_push",
  target,
  decision,
  historyRewrite: false,
  revertible: false,
  ...(operation
    ? { google: { callId: `call-${id}`, operation, effect: "irreversible" as const } }
    : {}),
});

const roots: BrainUiRoot[] = [];
afterEach(() => {
  // A test on its own clock (`ownClock`) goes back to real time: its components are unmounted
  // first, then the timers pending at that moment run once (happy-dom's zero-delay batch timer
  // among them, as `google-read-answered.test.tsx` explains), whatever that throws.
  if (vi.isFakeTimers())
    try {
      cleanup();
      act(() => {
        vi.runOnlyPendingTimers();
      });
    } finally {
      vi.useRealTimers();
    }
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterTurnJournalGoogleDom);

/** The host's two undo routes (#4217), answered by the test; absent, they fail as an older host's would. */
interface UndoRoutes {
  list(init?: RequestInit): Response | Promise<Response>;
  undo(inverseId: string): Response | Promise<Response>;
}

/** A root whose host answers every turn's journal with `extra`, and the undo routes with `undo`. */
function journalRoot(extra: Partial<TurnJournalDetails>, undo?: UndoRoutes) {
  const root = createBrainUiRoot({
    storage: null,
    request: async (input, init) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      if (undo && path === `/api/sessions/${sessionId}/google/inverses`) return undo.list(init);
      if (undo && path === `/api/sessions/${sessionId}/google/inverses/undo`)
        return undo.undo((JSON.parse(String(init?.body)) as { inverseId: string }).inverseId);
      const turn = /\/turns\/([^/]+)\/journal$/.exec(path)?.[1];
      if (turn)
        return Response.json({
          turnId: decodeURIComponent(turn),
          sessionId,
          summary,
          changes: [],
          missing: [],
          ...extra,
        } satisfies TurnJournalDetails);
      if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
      if (path.endsWith("/revert")) return Response.json({ receipt: null });
      throw new Error(`Unexpected journal request: ${path}`);
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession(sessionId);
  return root;
}

/** Each turn's journal, opened, on one root: the chat's journals share its undo (#5599). */
async function openJournals(root: BrainUiRoot, turns: readonly string[]) {
  const view = render(
    <BrainUiProvider root={root}>
      {turns.map((turn) => (
        <div key={turn} data-turn={turn}>
          <TurnJournal turnId={turn} summary={summary} />
        </div>
      ))}
    </BrainUiProvider>,
  );
  for (const trigger of view.getAllByRole("button", { name: /changed file/ }))
    fireEvent.click(trigger);
  await waitFor(() =>
    expect(view.getAllByRole("heading", { name: "What changed" })).toHaveLength(turns.length),
  );
  return view;
}

async function journal(extra: Partial<TurnJournalDetails>, undo?: UndoRoutes) {
  const root = journalRoot(extra, undo);
  const view = await openJournals(root, [turnId]);
  const rows = (heading: string) =>
    [
      ...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li"),
    ].map((li) => li.textContent);
  return { view, rows, root };
}

test("reversible calls get their own section, ahead of the irreversible outward receipts", async () => {
  const { view, rows } = await journal({
    googleActions: [
      reversible(1, "gmail.modify", "allowed", "gmail.modify", true, "session_allowance"),
      reversible(2, "gmail.draft.save", "approved", draft),
    ],
    outwardActions: [
      outward(3, "approved", draft, "gmail.draft.send"),
      outward(4, "refused", "gmail.trash", "gmail.trash"),
      outward(5, "approved", "github.com/odysseus/voyage.git"),
    ],
  });
  const headings = [...view.container.querySelectorAll("h3")].map((h) => h.textContent);
  expect(headings.indexOf("Reversible Google calls"), "REVERSIBLE_SECTION_SHOWN").toBeGreaterThan(
    -1,
  );
  expect(headings.indexOf("Reversible Google calls"), "REVERSIBLE_BEFORE_OUTWARD").toBeLessThan(
    headings.indexOf("Outward actions"),
  );
  expect(rows("Reversible Google calls")).toEqual([
    "Gmail label change · Allowed for this chatReview recommended: the chat had read text other people wrote.",
    `Gmail draft save · Approved on its card · ${draft}`,
  ]);
  expect(rows("Outward actions"), "OUTWARD_GOOGLE_OPERATION_WORDS").toEqual([
    `Gmail send · Approved · ${draft}`,
    "Gmail trash · Refused",
    "Git push · Approved · github.com/odysseus/voyage.git",
  ]);
  const outwardTargets = [
    ...view
      .getByRole("heading", { name: "Outward actions" })
      .closest("section")!
      .querySelectorAll("[data-google-journal-target]"),
  ];
  expect(
    outwardTargets.map((span) => [span.textContent, span.className]),
    "OUTWARD_DRAFT_ID_MONO",
  ).toEqual([[draft, "bk-google-mono-id"]]);
  expect(
    view.queryByRole("button", { name: /Revert|Undo/ }),
    "GOOGLE_ROWS_HAVE_NO_REVERT",
  ).toBeNull();
});

test("an operation outside the five reads Google call plus its id in mono", async () => {
  const { view, rows } = await journal({
    outwardActions: [outward(1, "policy_allowed", "evt-penelope", "calendar.event.delete")],
  });
  expect(rows("Outward actions")).toEqual([
    "Google call calendar.event.delete · Allowed by policy · evt-penelope",
  ]);
  expect(view.container.querySelector("[data-google-operation-id]")?.className).toBe(
    "bk-google-mono-id",
  );
});

test("a Google receipt without operation facts keeps the generic words and its target", async () => {
  const legacy: JournalOutwardAction = {
    ...outward(1, "approved", "gmail.trash", "gmail.trash"),
    google: undefined,
  };
  const unresolved: JournalOutwardAction = { ...outward(2, "declined", null, "gmail.draft.send") };
  const { rows } = await journal({ outwardActions: [legacy, unresolved] });
  expect(rows("Outward actions")).toEqual([
    "Google write · Approved · gmail.trash",
    "Gmail send · Declined · Destination unresolved",
  ]);
});

test("no reversible calls draws no reversible section; a truncated list says so", async () => {
  const empty = await journal({
    googleActions: [],
    outwardActions: [outward(1, "approved", draft, "gmail.draft.send")],
  });
  expect(
    empty.view.queryByRole("heading", { name: "Reversible Google calls" }),
    "EMPTY_REVERSIBLE_HIDDEN",
  ).toBeNull();
  cleanup();
  const truncated = await journal({
    googleActions: [reversible(1, "gmail.modify", "declined", "gmail.modify")],
    googleActionsTruncated: true,
  });
  expect(
    truncated.view.getByText(
      "Showing the first 1,000 reversible Google calls. More remain in the retained governance records.",
    ),
  ).toBeTruthy();
  expect(truncated.rows("Reversible Google calls")).toEqual(["Gmail label change · Declined"]);
});

/* ── Undo (#4217 phase 2) ───────────────────────────────────────────────── */

const entry = (
  callId: string,
  inverseId: string,
  undo: GoogleUndoEntry["undo"],
  operation = "gmail.modify",
): GoogleUndoEntry => ({
  inverseId,
  callId,
  turnId,
  operation,
  createdAt: summary.observedAt!,
  expiresAt: summary.observedAt! + 7 * 86_400_000,
  undo,
});
const listing = (
  inverses: GoogleUndoEntry[],
  changes: GoogleUndoListing["unknown"]["changes"] = [],
): GoogleUndoListing => ({
  inverses,
  truncated: false,
  unknown: { count: changes.reduce((sum, change) => sum + change.count, 0), changes },
});
const LIVE = { available: true, reason: null } as const;
const unavailable = (reason: NonNullable<GoogleUndoEntry["undo"]["reason"]>) => ({
  available: false,
  reason,
});

/**
 * A host whose listing answers are the test's, in order (the last one
 * repeats), and whose undo answers are `answer`'s. It records every read
 * and every undo request.
 */
function undoHost(
  answers: GoogleUndoListing[],
  answer: (inverseId: string) => Response | Promise<Response> = (inverseId) =>
    Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] }),
) {
  const host = { reads: 0, undos: [] as string[] };
  const routes: UndoRoutes = {
    list: () => {
      const next = answers[Math.min(host.reads, answers.length - 1)]!;
      host.reads += 1;
      return Response.json(next);
    },
    undo: (inverseId) => {
      host.undos.push(inverseId);
      return answer(inverseId);
    },
  };
  return { host, routes };
}
const button = (view: Awaited<ReturnType<typeof journal>>["view"], name: string) =>
  view.getByRole("button", { name });
const undoLines = (view: Awaited<ReturnType<typeof journal>>["view"], heading: string) =>
  [...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li")].map(
    (li) => li.querySelector("[data-google-undo]")?.getAttribute("data-google-undo") ?? null,
  );

test("Undo shows only while the listing says the inverse is available", async () => {
  const { routes } = undoHost([
    listing([
      entry("call-1", "inv-1", LIVE),
      entry("call-2", "inv-2", unavailable("expired")),
      entry("call-9", "inv-9", LIVE),
    ]),
  ]);
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.modify", "allowed", "gmail.modify"),
        reversible(3, "gmail.modify", "allowed", "gmail.modify"),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls"), "UNDO_ONLY_WHILE_AVAILABLE").toEqual([
      "available",
      "expired",
      null,
    ]),
  );
  expect(view.queryAllByRole("button", { name: /^Undo this/ })).toHaveLength(1);
  expect(view.getByText("Undo expired after seven days.")).toBeTruthy();
  expect(
    view.getByText(/Undo reverses one in Gmail, once, within seven days\.$/),
    "the journal says Undo is here",
  ).toBeTruthy();
});

test("the listing joins reversible rows by callId, not by position", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-2", "inv-b", LIVE), entry("call-1", "inv-a", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls"), "UNDO_JOINS_BY_CALL_ID").toEqual([
      "undone",
      "available",
    ]),
  );
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos, "UNDO_POSTS_JOINED_INVERSE").toEqual(["inv-b"]));
});

test("a Google receipt joins by its google.callId and offers Undo beside the exception", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-21", "inv-escalated", LIVE, "gmail.draft.save")]),
  ]);
  const { view, rows } = await journal(
    {
      outwardActions: [
        outward(21, "approved", draft, "gmail.draft.save"),
        outward(22, "approved", draft, "gmail.draft.send"),
        outward(23, "approved", "github.com/odysseus/voyage.git"),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Outward actions"), "RECEIPT_JOINS_BY_GOOGLE_CALL_ID").toEqual([
      "available",
      null,
      null,
    ]),
  );
  expect(rows("Outward actions")).toEqual([
    `Gmail draft save · Approved · ${draft}Undo`,
    `Gmail send · Approved · ${draft}`,
    "Git push · Approved · github.com/odysseus/voyage.git",
  ]);
  expect(
    view.getByText(/External actions are irreversible here/).textContent,
    "RECEIPT_EXCEPTION_SAID",
  ).toContain("The exception is a Gmail draft save that replaced a draft's text");
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos).toEqual(["inv-escalated"]));
});

test("a refusal shows the host's message under its row, and Undo stays offered", async () => {
  const refused = "The draft was edited after this change. Nothing was changed.";
  const { routes } = undoHost([listing([entry("call-1", "inv-1", LIVE)])], (inverseId) =>
    Response.json({
      ok: false,
      inverseId,
      error: { code: "policy_denied", reason: "precondition_failed", message: refused },
    } satisfies GoogleUndoResult),
  );
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() =>
    expect(
      view.container.querySelector("[data-google-undo-refusal]")?.textContent,
      "UNDO_REFUSAL_SHOWN",
    ).toBe(refused),
  );
  expect(button(view, "Undo this Gmail label change").getAttribute("aria-disabled")).toBeNull();
});

test("a request the host turned away shows why; a lost answer may have run", async () => {
  let answer: () => Response | Promise<Response> = () =>
    Response.json({ error: "Google undo requires owner access." }, { status: 403 });
  const { routes } = undoHost([listing([entry("call-1", "inv-1", LIVE)])], () => answer());
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const refusal = () =>
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null;
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() =>
    expect(refusal(), "UNDO_TURNED_AWAY_SHOWN").toBe("Google undo requires owner access."),
  );
  answer = () => Promise.reject(new TypeError("network down"));
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await waitFor(() => expect(refusal(), "UNDO_LOST_MAY_HAVE_RUN").toBe(UNDO_ANSWER_LOST));
});

test("the listing is read again after each undo, and the row shows what it now says", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-1", "inv-1", LIVE)]),
    listing([entry("call-1", "inv-1", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.reads, "UNDO_REREADS_LISTING").toBe(2));
  await waitFor(() => expect(view.getByText("Undone")).toBeTruthy());
  expect(view.queryByRole("button", { name: /^Undo this/ })).toBeNull();
});

test("a failed read after an undo leaves nothing offering Undo and says so", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () =>
      reads++ === 0
        ? Response.json(listing([entry("call-1", "inv-1", LIVE)]))
        : Response.json(
            { error: "Google undo storage is temporarily unavailable." },
            { status: 503 },
          ),
    undo: (inverseId) =>
      Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] }),
  };
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() =>
    expect(view.queryByText(UNDO_LIST_UNVERIFIED), "UNDO_UNVERIFIED_SAID").not.toBeNull(),
  );
  expect(view.queryByRole("button", { name: /^Undo this/ }), "UNDO_UNVERIFIED_NONE").toBeNull();
});

test("a listing the host does not offer here leaves the journal without Undo, once its request has failed", async () => {
  for (const [status, error] of [
    [404, "Not found"],
    [403, "Google undo requires owner access."],
  ] as const) {
    let reads = 0;
    let fail: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const routes: UndoRoutes = {
      list: async () => {
        reads++;
        await settled;
        return Response.json({ error }, { status });
      },
      undo: () => {
        throw new Error("no undo was offered");
      },
    };
    const { view, rows } = await journal(
      { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
      routes,
    );
    await waitFor(() => expect(reads, `LISTING_REQUEST_MADE ${status}`).toBe(1));
    expect(
      view.queryByText(NOT_HERE),
      `LISTING_PENDING_CLAIMS_NOTHING ${status}: undo is not called unavailable before the host says so`,
    ).toBeNull();
    fail();
    await waitFor(() =>
      expect(view.queryByText(NOT_HERE), `LISTING_NOT_OFFERED_SAID ${status}`).not.toBeNull(),
    );
    expect(rows("Reversible Google calls"), `LISTING_NOT_OFFERED_NO_UNDO ${status}`).toEqual([
      "Gmail label change · Allowed",
    ]);
    expect(view.queryByText(UNDO_LIST_UNVERIFIED)).toBeNull();
    cleanup();
  }
});

test("a listing the host cannot give now says it could not be checked, and offers no Undo", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () => {
      reads++;
      return Response.json(
        { error: "Google undo storage is temporarily unavailable." },
        { status: 503 },
      );
    },
    undo: () => {
      throw new Error("no undo was offered");
    },
  };
  const { view, rows } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() =>
    expect(view.queryByText(UNDO_LIST_UNVERIFIED), "LISTING_UNAVAILABLE_SAID").not.toBeNull(),
  );
  expect(reads, "LISTING_UNAVAILABLE_REQUEST_MADE").toBe(1);
  expect(view.queryByText(NOT_HERE), "LISTING_UNAVAILABLE_NOT_CALLED_UNOFFERED").toBeNull();
  expect(rows("Reversible Google calls"), "LISTING_UNAVAILABLE_NO_UNDO").toEqual([
    "Gmail label change · Allowed",
  ]);
});

test("the unknown changes are the chat's, drawn once beside its read grants, never in a turn journal (#5599)", async () => {
  const { routes } = undoHost([
    listing(
      [entry("call-1", "inv-1", unavailable("outcome_unknown"))],
      [
        {
          inverseId: "inv-1",
          callId: "call-1",
          turnId,
          operation: "gmail.modify",
          cause: "write",
          expired: false,
          messageIds: ["19a0c3d2e4f50602", "19a0c3d2e4f50603"],
          draftIds: [],
          unnamedDraft: false,
          count: 2,
        },
        {
          inverseId: "inv-0",
          callId: "call-0",
          turnId: "odysseus-earlier",
          operation: "gmail.modify",
          cause: "undo",
          expired: true,
          messageIds: ["19a0c3d2e4f50601"],
          draftIds: [],
          unnamedDraft: false,
          count: 1,
        },
      ],
    ),
  ]);
  const { view, root } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls")).toEqual(["outcome_unknown"]),
  );
  expect(
    view.queryByRole("heading", { name: "Gmail changes that may have happened" }),
    "JOURNAL_DRAWS_NO_UNKNOWN_LIST",
  ).toBeNull();
  cleanup();
  // The chat's own list, with no journal open: drawn once, with its count.
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() =>
    expect(
      panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "CHAT_UNKNOWN_LIST_WITHOUT_JOURNAL",
    ).toHaveLength(1),
  );
  const count = panel.container.querySelector("[data-google-unknown-count]")!;
  expect(count.getAttribute("data-google-unknown-count"), "UNKNOWN_LIST_COUNT").toBe("3");
  expect(count.textContent).toMatch(/^3 messages or drafts may have changed\./);
  expect(
    panel.container.querySelectorAll("[data-google-unknown-change]"),
    "UNKNOWN_LIST_ROWS",
  ).toHaveLength(2);
  expect(panel.getByText("19a0c3d2e4f50601")).toBeTruthy();
  cleanup();
  // Beside two open journals of the chat, it is still drawn once.
  const both = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
      <TurnJournal turnId="odysseus-one" summary={summary} />
      <TurnJournal turnId="odysseus-two" summary={summary} />
    </BrainUiProvider>,
  );
  for (const trigger of both.getAllByRole("button", { name: /changed file/ }))
    fireEvent.click(trigger);
  await waitFor(() =>
    expect(both.getAllByRole("heading", { name: "What changed" })).toHaveLength(2),
  );
  await waitFor(() =>
    expect(
      both.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "CHAT_UNKNOWN_LIST_ONCE",
    ).toHaveLength(1),
  );
});

test("the chat's list draws nothing when there is no change, or the host offers no undo here", async () => {
  for (const routes of [
    undoHost([listing([entry("call-1", "inv-1", LIVE)])]).routes,
    {
      list: () => Response.json({ error: "Google undo requires owner access." }, { status: 403 }),
      undo: () => {
        throw new Error("no undo was offered");
      },
    } satisfies UndoRoutes,
  ]) {
    let reads = 0;
    const counted: UndoRoutes = {
      list: () => {
        reads++;
        return routes.list();
      },
      undo: routes.undo,
    };
    const root = journalRoot({}, counted);
    const panel = render(
      <BrainUiProvider root={root}>
        <GoogleUnknownChangesPanel />
      </BrainUiProvider>,
    );
    await waitFor(() => expect(reads, "CHAT_UNKNOWN_LIST_READ").toBe(1));
    await new Promise((settle) => setTimeout(settle, 20));
    expect(panel.container.innerHTML, "CHAT_UNKNOWN_LIST_EMPTY").toBe("");
    cleanup();
  }
});

test("a second Undo cannot start while one runs, across both lists", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [
      listing([
        entry("call-1", "inv-1", LIVE),
        entry("call-21", "inv-escalated", LIVE, "gmail.draft.save"),
      ]),
    ],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const { view } = await journal(
    {
      googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")],
      outwardActions: [outward(21, "approved", draft, "gmail.draft.save")],
    },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await waitFor(() =>
    expect(button(view, "Undo this Gmail draft save").getAttribute("aria-disabled")).toBe("true"),
  );
  expect(host.undos, "ONE_UNDO_AT_A_TIME").toEqual(["inv-1"]);
  expect(
    [...view.container.querySelectorAll("[data-google-request-status]")].map(
      (el) => el.textContent,
    ),
    "ONE_STATUS_REGION",
  ).toEqual(["Undoing…"]);
  pending.shift()!();
  await waitFor(() =>
    expect(button(view, "Undo this Gmail draft save").getAttribute("aria-disabled")).toBeNull(),
  );
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos).toEqual(["inv-1", "inv-escalated"]));
  pending.shift()!();
  await waitFor(() =>
    expect(button(view, "Undo this Gmail label change").getAttribute("aria-disabled")).toBeNull(),
  );
});

/* ── One chat's undo, shared by its journals (#5599) ────────────────────── */

/** The rows of the journal drawn for `turn`. */
const inTurn = (view: Awaited<ReturnType<typeof openJournals>>, turn: string) =>
  within(view.container.querySelector<HTMLElement>(`[data-turn="${turn}"]`)!);

test("a failed read after an undo keeps each row's outcome and refusal, and withholds only Undo", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () =>
      reads++ === 0
        ? Response.json(listing([entry("call-1", "inv-1", LIVE), entry("call-2", "inv-2", LIVE)]))
        : Response.json(
            { error: "Google undo storage is temporarily unavailable." },
            { status: 503 },
          ),
    undo: () => Promise.reject(new TypeError("network down")),
  };
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.modify", "allowed", "gmail.modify"),
      ],
    },
    routes,
  );
  await waitFor(() => expect(view.getAllByRole("button", { name: /^Undo this/ })).toHaveLength(2));
  fireEvent.click(view.getAllByRole("button", { name: /^Undo this/ })[0]!);
  await waitFor(() => expect(view.queryByText(UNDO_LIST_UNVERIFIED)).not.toBeNull());
  expect(
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null,
    "REREAD_FAILED_KEEPS_REFUSAL",
  ).toBe(UNDO_ANSWER_LOST);
  expect(
    [...view.container.querySelectorAll("[data-google-undo-state]")].map((el) => el.textContent),
    "REREAD_FAILED_ROWS_SAY_HELD",
  ).toEqual([UNDO_HELD, UNDO_HELD]);
  expect(
    view.queryAllByRole("button", { name: /^Undo this/ }),
    "REREAD_FAILED_WITHHOLDS_UNDO",
  ).toHaveLength(0);
});

test("a second journal of the chat shows the first one's undo running, and both learn its outcome", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const view = await openJournals(root, ["odysseus-one", "odysseus-two"]);
  const one = inTurn(view, "odysseus-one"),
    two = inTurn(view, "odysseus-two");
  fireEvent.click(await waitFor(() => one.getByRole("button", { name: /^Undo this/ })));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  await waitFor(() =>
    expect(
      two.queryByRole("button", { name: /^Undo this/ }),
      "SECOND_JOURNAL_OFFERS_NO_RUNNING_UNDO",
    ).toBeNull(),
  );
  expect(two.getByText("Undo running…"), "SECOND_JOURNAL_SEES_RUNNING").toBeTruthy();
  expect(
    one.getByRole("button", { name: /^Undo this/ }).textContent,
    "FIRST_JOURNAL_KEEPS_ITS_UNDOING",
  ).toBe("Undoing…");
  host.reads = 0;
  // The host now lists it undone: one read after the undo answers both journals.
  routes.list = () => Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  pending.shift()!();
  await waitFor(() =>
    expect(one.queryByText("Undone"), "FIRST_JOURNAL_LEARNS_OUTCOME").not.toBeNull(),
  );
  await waitFor(() =>
    expect(two.queryByText("Undone"), "SECOND_JOURNAL_LEARNS_OUTCOME").not.toBeNull(),
  );
});

test("a journal reopened while its undo's request is in flight shows it running, then its outcome", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const first = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => first.getByRole("button", { name: /^Undo this/ })));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  cleanup();
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(host.reads).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(again.queryByText("Undo running…"), "REOPENED_SEES_RUNNING").not.toBeNull(),
  );
  expect(again.queryByRole("button", { name: /^Undo this/ }), "REOPENED_OFFERS_NO_UNDO").toBeNull();
  routes.list = () => Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  pending.shift()!();
  await waitFor(() =>
    expect(again.queryByText("Undone"), "REOPENED_LEARNS_OUTCOME").not.toBeNull(),
  );
  expect(host.undos, "REOPENED_POSTS_NOTHING_MORE").toEqual(["inv-1"]);
});

test("the listing is read again just after the earliest live undo expires", async () => {
  const soon = { ...entry("call-1", "inv-1", LIVE), expiresAt: Date.now() + 150 };
  const { host, routes } = undoHost([
    listing([soon]),
    listing([{ ...soon, undo: unavailable("expired") }]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() => expect(view.queryByRole("button", { name: /^Undo this/ })).not.toBeNull());
  await waitFor(
    () =>
      expect(view.queryByText("Undo expired after seven days."), "EXPIRY_REREAD").not.toBeNull(),
    { timeout: 3_000 },
  );
  expect(host.reads, "EXPIRY_ONE_REREAD").toBe(2);
  expect(view.queryByRole("button", { name: /^Undo this/ })).toBeNull();
});

test("an undo running from elsewhere is read again until it has finished", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-1", "inv-1", unavailable("undo_running"))]),
    listing([entry("call-1", "inv-1", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() => expect(view.queryByText("Undo running…")).not.toBeNull());
  await waitFor(
    () => expect(view.queryByText("Undone"), "RUNNING_ELSEWHERE_LEARNS_OUTCOME").not.toBeNull(),
    { timeout: 4_000 },
  );
  expect(host.reads, "RUNNING_ELSEWHERE_REREAD").toBe(2);
});

test("a second press for an undo already running joins it, and posts nothing more", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot({}, routes);
  const first = undoGoogleInverse(root, sessionId, "inv-1");
  const second = undoGoogleInverse(root, sessionId, "inv-1");
  await waitFor(() => expect(host.undos, "UNDO_JOINED_ONE_POST").toEqual(["inv-1"]));
  expect(second, "UNDO_JOINED_SAME_REQUEST").toBe(first);
  pending.shift()!();
  await first;
  expect(host.undos, "UNDO_JOINED_NOT_REPOSTED").toEqual(["inv-1"]);
});

/* ── No request strands the chat's undo (#5599) ─────────────────────────── */

/** A live entry that stays live for a day, so no expiry read joins the test's own reads. */
const future = (
  callId: string,
  inverseId: string,
  operation = "gmail.modify",
): GoogleUndoEntry => ({
  ...entry(callId, inverseId, LIVE, operation),
  expiresAt: Date.now() + 86_400_000,
});
const requestStatus = (view: Awaited<ReturnType<typeof openJournals>>) =>
  [...view.container.querySelectorAll("[data-google-request-status]")].map((el) => el.textContent);

/**
 * Lets answers already given arrive and draw, on the event loop's own turns:
 * `setImmediate`, which the test's clock does not fake (its `setTimeout` is
 * the global one, faked with it).
 */
async function settle() {
  for (let turn = 0; turn < 10; turn++)
    await act(async () => {
      await new Promise<void>((resolve) => nodeSetImmediate(resolve));
    });
}

/**
 * A clock the test moves. The listing's and the undo's deadlines are
 * watchdogs, not timings the screen promises, so a test moves far past them
 * rather than to them, and `waitFor`, which polls on timers, gives way to
 * `settle`.
 */
function ownClock() {
  vi.useFakeTimers();
  return {
    pass: async (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      await settle();
    },
  };
}

/** One journal of `turnId`, opened on the test's clock. */
async function openOnClock(root: BrainUiRoot) {
  const view = render(
    <BrainUiProvider root={root}>
      <TurnJournal turnId={turnId} summary={summary} />
    </BrainUiProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: /changed file/ }));
  await settle();
  expect(view.getAllByRole("heading", { name: "What changed" })).toHaveLength(1);
  return view;
}

test("a journal reopened after its listing read stalled reads again instead of joining it", async () => {
  const signals: (AbortSignal | null)[] = [];
  const routes: UndoRoutes = {
    list: (init) => {
      signals.push(init?.signal ?? null);
      return signals.length === 1
        ? new Promise<Response>(() => {})
        : Response.json(listing([future("call-1", "inv-1")]));
    },
    undo: () => {
      throw new Error("no undo was pressed");
    },
  };
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await openJournals(root, [turnId]);
  await waitFor(() => expect(signals).toHaveLength(1));
  cleanup();
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(signals.length, "REOPEN_READS_AGAIN").toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(
      again.queryByRole("button", { name: "Undo this Gmail label change" }),
      "REOPEN_DRAWS_NEW_LISTING",
    ).not.toBeNull(),
  );
  expect(signals[0]?.aborted, "ABANDONED_READ_CANCELLED").toBe(true);
});

test("a listing read that never answers is cancelled at its deadline and says it could not check", async () => {
  const clock = ownClock();
  const signals: (AbortSignal | null)[] = [];
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    {
      list: (init) => {
        signals.push(init?.signal ?? null);
        return new Promise<Response>(() => {});
      },
      undo: () => {
        throw new Error("no undo was offered");
      },
    },
  );
  const view = await openOnClock(root);
  expect(signals, "STALLED_READ_MADE").toHaveLength(1);
  expect(
    view.queryByText(UNDO_LIST_UNVERIFIED)?.textContent ?? null,
    "STALLED_READ_PENDING_SAYS_NOTHING",
  ).toBeNull();
  await clock.pass(10 * 60_000);
  expect(view.queryByText(UNDO_LIST_UNVERIFIED), "READ_DEADLINE_SAYS_UNCHECKED").not.toBeNull();
  expect(
    view.queryByText(NOT_HERE)?.textContent ?? null,
    "READ_DEADLINE_NOT_CALLED_UNOFFERED",
  ).toBeNull();
  expect(signals[0]?.aborted, "READ_DEADLINE_CANCELS").toBe(true);
});

test("a journal reopened while its undo's request stalls shows the outcome the host lists, not running", async () => {
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1")])],
    () => new Promise<Response>(() => {}),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const first = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => button(first, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  cleanup();
  // The host finished it; this screen never heard back.
  routes.list = () => {
    host.reads++;
    return Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  };
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(host.reads).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(again.queryByText("Undone"), "LISTING_WINS_OVER_RUNNING").not.toBeNull(),
  );
  expect(
    again.queryByText("Undo running…")?.textContent ?? null,
    "LISTING_WINS_NOT_RUNNING",
  ).toBeNull();
  expect(host.undos, "LISTING_WINS_POSTS_NOTHING_MORE").toEqual(["inv-1"]);
});

test("the journal that started a stalled undo stops saying Undoing… once the listing shows it finished", async () => {
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1"), future("call-2", "inv-2", "gmail.draft.save")])],
    () => new Promise<Response>(() => {}),
  );
  const root = journalRoot(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  const view = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  expect(requestStatus(view)).toEqual(["Undoing…"]);
  // The chat's list reads the listing while the undo's request still has no answer.
  routes.list = () =>
    Response.json(
      listing([
        entry("call-1", "inv-1", unavailable("undone")),
        future("call-2", "inv-2", "gmail.draft.save"),
      ]),
    );
  render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(view.queryByText("Undone")).not.toBeNull());
  await waitFor(() => expect(requestStatus(view), "LISTING_WINS_RELEASES_UNDOING").toEqual([""]));
  expect(
    button(view, "Undo this Gmail draft save").getAttribute("aria-disabled"),
    "LISTING_WINS_FREES_OTHER_UNDO",
  ).toBeNull();
  expect(host.undos).toEqual(["inv-1"]);
});

test("an undo whose answer never arrives may have run, and is never posted again by itself", async () => {
  const clock = ownClock();
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1")])],
    () => new Promise<Response>(() => {}),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const view = await openOnClock(root);
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await settle();
  expect(host.undos).toEqual(["inv-1"]);
  expect(button(view, "Undo this Gmail label change").textContent).toBe("Undoing…");
  await clock.pass(10 * 60_000);
  await clock.pass(10 * 60_000);
  expect(host.undos, "LATE_UNDO_NEVER_REPOSTED").toEqual(["inv-1"]);
  expect(
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null,
    "LATE_UNDO_MAY_HAVE_RUN",
  ).toBe(UNDO_ANSWER_LOST);
  expect(host.reads, "LATE_UNDO_READS_LISTING_AGAIN").toBe(2);
  expect(requestStatus(view), "LATE_UNDO_RELEASED").toEqual([""]);
});

test("an undo's read that a newer read overtakes keeps its Undo held until a fresh listing lands", async () => {
  const both = [future("call-1", "inv-a"), future("call-2", "inv-b", "gmail.draft.save")];
  const reads: Array<(response: Response) => void> = [];
  const posts: Array<() => void> = [];
  const undos: string[] = [];
  let first = true;
  const routes: UndoRoutes = {
    list: () => {
      if (!first) return new Promise<Response>((resolve) => reads.push(resolve));
      first = false;
      return Response.json(listing(both));
    },
    undo: (inverseId) => {
      undos.push(inverseId);
      return new Promise<Response>((resolve) =>
        posts.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        ),
      );
    },
  };
  const root = journalRoot(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  const view = await openJournals(root, ["odysseus-one", "odysseus-two"]);
  const one = inTurn(view, "odysseus-one"),
    two = inTurn(view, "odysseus-two");
  fireEvent.click(
    await waitFor(() => one.getByRole("button", { name: "Undo this Gmail label change" })),
  );
  await waitFor(() => expect(undos).toEqual(["inv-a"]));
  fireEvent.click(two.getByRole("button", { name: "Undo this Gmail draft save" }));
  await waitFor(() => expect(undos).toEqual(["inv-a", "inv-b"]));
  posts[0]!();
  await waitFor(() => expect(reads).toHaveLength(1));
  posts[1]!();
  await waitFor(() => expect(reads).toHaveLength(2));
  // The first undo's read answers after the second's has left, with the listing from before either ran.
  reads[0]!(Response.json(listing(both)));
  await settle();
  expect(
    one.getByRole("button", { name: "Undo this Gmail label change" }).textContent,
    "OVERTAKEN_READ_KEEPS_HOLD",
  ).toBe("Undoing…");
  expect(
    two.queryByRole("button", { name: "Undo this Gmail label change" })?.textContent ?? null,
    "OVERTAKEN_READ_OFFERS_NO_STALE_UNDO",
  ).toBeNull();
  fireEvent.click(one.getByRole("button", { name: "Undo this Gmail label change" }));
  await settle();
  expect(undos, "OVERTAKEN_READ_NO_SECOND_POST").toEqual(["inv-a", "inv-b"]);
  // The newer read started after both answers: its listing releases both.
  reads[1]!(
    Response.json(
      listing([
        entry("call-1", "inv-a", unavailable("undone")),
        entry("call-2", "inv-b", unavailable("undone"), "gmail.draft.save"),
      ]),
    ),
  );
  await waitFor(() =>
    expect(one.queryAllByText("Undone"), "FRESH_LISTING_RELEASES").toHaveLength(2),
  );
  await waitFor(() => expect(two.queryAllByText("Undone")).toHaveLength(2));
  expect(requestStatus(view), "FRESH_LISTING_RELEASES_UNDOING").toEqual(["", ""]);
  expect(undos).toEqual(["inv-a", "inv-b"]);
});

test("a later failure of another kind replaces 'not available here' with the failed check", async () => {
  for (const [kind, later] of [
    [
      "503",
      () =>
        Response.json(
          { error: "Google undo storage is temporarily unavailable." },
          { status: 503 },
        ),
    ],
    ["unreadable", () => Response.json({ inverses: "none" })],
    ["network", () => Promise.reject(new TypeError("network down"))],
  ] as const) {
    let reads = 0;
    const routes: UndoRoutes = {
      list: () =>
        reads++ === 0
          ? Response.json({ error: "Google undo requires owner access." }, { status: 403 })
          : later(),
      undo: () => {
        throw new Error("no undo was offered");
      },
    };
    const root = journalRoot(
      { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
      routes,
    );
    const first = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(first.queryByText(NOT_HERE), `FIRST_NOT_OFFERED ${kind}`).not.toBeNull(),
    );
    cleanup();
    const again = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(
        again.queryByText(UNDO_LIST_UNVERIFIED),
        `LATER_FAILURE_UNVERIFIED ${kind}`,
      ).not.toBeNull(),
    );
    expect(reads, `LATER_FAILURE_READ ${kind}`).toBe(2);
    expect(
      again.queryByText(NOT_HERE)?.textContent ?? null,
      `LATER_FAILURE_REPLACES_NOT_OFFERED ${kind}`,
    ).toBeNull();
    cleanup();
  }
});
