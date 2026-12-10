import {
  registerTurnJournalGoogleDom,
  unregisterTurnJournalGoogleDom,
} from "./turn-journal-google-dom.js";
registerTurnJournalGoogleDom();
import { afterAll, afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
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
import {
  UNDO_ANSWER_LOST,
  UNDO_LIST_UNVERIFIED,
} from "../../src/components/chat/turn-journal-google.js";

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
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterTurnJournalGoogleDom);

/** The host's two undo routes (#4217), answered by the test; absent, they fail as an older host's would. */
interface UndoRoutes {
  list(): Response | Promise<Response>;
  undo(inverseId: string): Response | Promise<Response>;
}

async function journal(extra: Partial<TurnJournalDetails>, undo?: UndoRoutes) {
  const details: TurnJournalDetails = {
    turnId,
    sessionId,
    summary,
    changes: [],
    missing: [],
    ...extra,
  };
  const root = createBrainUiRoot({
    storage: null,
    request: async (input, init) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      if (undo && path === `/api/sessions/${sessionId}/google/inverses`) return undo.list();
      if (undo && path === `/api/sessions/${sessionId}/google/inverses/undo`)
        return undo.undo((JSON.parse(String(init?.body)) as { inverseId: string }).inverseId);
      if (path.endsWith("/journal")) return Response.json(details);
      if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
      if (path.endsWith("/revert")) return Response.json({ receipt: null });
      throw new Error(`Unexpected journal request: ${path}`);
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession(sessionId);
  const view = render(
    <BrainUiProvider root={root}>
      <TurnJournal turnId={turnId} summary={summary} />
    </BrainUiProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: /changed file/ }));
  await waitFor(() => expect(view.getByRole("heading", { name: "What changed" })).toBeTruthy());
  const rows = (heading: string) =>
    [
      ...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li"),
    ].map((li) => li.textContent);
  return { view, rows };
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

test("a listing the host cannot give leaves the journal as it was, without Undo", async () => {
  const routes: UndoRoutes = {
    list: () =>
      Response.json({ error: "Gmail undo is not available on this host." }, { status: 503 }),
    undo: () => {
      throw new Error("no undo was offered");
    },
  };
  const { view, rows } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() => expect(view.getByText(/Undo is not available here yet\.$/)).toBeTruthy());
  expect(rows("Reversible Google calls"), "LISTING_FAILURE_NO_UNDO").toEqual([
    "Gmail label change · Allowed",
  ]);
});

test("the unknown changes render from the listing with their count", async () => {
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
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() =>
    expect(
      view.getByRole("heading", { name: "Gmail changes that may have happened" }),
    ).toBeTruthy(),
  );
  const count = view.container.querySelector("[data-google-unknown-count]")!;
  expect(count.getAttribute("data-google-unknown-count"), "UNKNOWN_LIST_COUNT").toBe("3");
  expect(count.textContent).toMatch(/^3 messages or drafts may have changed\./);
  expect(
    view.container.querySelectorAll("[data-google-unknown-change]"),
    "UNKNOWN_LIST_ROWS",
  ).toHaveLength(2);
  expect(view.getByText("19a0c3d2e4f50601")).toBeTruthy();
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
