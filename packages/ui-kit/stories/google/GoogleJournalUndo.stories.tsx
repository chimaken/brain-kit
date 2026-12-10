import { useState } from "react";
import preview from "#.storybook/preview";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import {
  GOOGLE_OUTWARD_UNDO_NOTE,
  GoogleJournalCalls,
  GoogleOutwardReceipt,
  GoogleUndoScope,
  GoogleUnknownChanges,
  type GoogleCallUndo,
  type GoogleJournalCall,
  type GoogleJournalCallsProps,
  type GoogleOutwardReceiptProps,
  type GoogleUndoReason,
  type GoogleUnknownChange,
} from "../../src/index.js";
import { UNDO_REASON_WORDS, undoWords } from "../../tests/_undo-words.js";
import { viewportAt } from "../_viewports.js";
import { smallTargets } from "./_gmail.js";

/**
 * Undo in the turn journal (#4217): the reversible calls with their Undo,
 * each state a recorded change can be in, a refusal the host explained, and
 * the changes that may have happened; then the Google outward receipt that
 * keeps an undo (an update of a draft Brain did not create), drawn with the
 * reversible list in one `GoogleUndoScope`, so one undo runs at a time across
 * both lists. Every story is drawn at the 680px desktop journal column and,
 * as `…Narrow`, at 320px.
 */
const HALL = "19a0c3d2e4f50601",
  LOOM = "19a0c3d2e4f50602",
  SWINE = "19a0c3d2e4f50603";
const DRAFT = "r-8f2c41d9e0b7a6c5";
const row = (id: string, overrides: Partial<GoogleJournalCall> = {}): GoogleJournalCall => ({
  id,
  operation: "gmail.modify",
  target: "gmail.modify",
  decision: "allowed",
  admission: "policy",
  tainted: false,
  ...overrides,
});
const LIVE: GoogleJournalCall[] = [
  row("archive", { undo: { inverseId: "inv-archive", available: true, reason: null } }),
  row("draft", {
    operation: "gmail.draft.save",
    target: DRAFT,
    undo: { inverseId: "inv-draft", available: true, reason: null },
  }),
  row("create", {
    operation: "gmail.draft.save",
    target: "gmail.draft.save",
    undo: { inverseId: "inv-create", available: false, reason: "draft_cannot_be_deleted" },
  }),
  row("declined", { decision: "declined", admission: null }),
];
const UNKNOWN: GoogleUnknownChange[] = [
  {
    id: "inv-loom",
    operation: "gmail.modify",
    cause: "write",
    expired: false,
    messageIds: [LOOM, SWINE],
    draftIds: [],
    unnamedDraft: false,
  },
  {
    id: "inv-hall",
    operation: "gmail.modify",
    cause: "undo",
    expired: true,
    messageIds: [HALL],
    draftIds: [],
    unnamedDraft: false,
  },
  {
    id: "inv-new",
    operation: "gmail.draft.save",
    cause: "write",
    expired: false,
    messageIds: [],
    draftIds: [],
    unnamedDraft: true,
  },
];

const meta = preview.meta({
  title: "Google/Journal undo",
  component: GoogleJournalCalls,
  decorators: [
    (Story, context) => (
      <div
        data-google-journal-frame=""
        style={{
          width: (context.parameters.journalWidth as number | undefined) ?? 680,
          minHeight: 20,
          flex: "none",
          fontSize: 14,
          lineHeight: 1.43,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <Story />
      </div>
    ),
  ],
  args: { calls: LIVE, onUndo: fn(async () => {}) },
  parameters: { journalWidth: 680 },
});
const narrow = { globals: viewportAt(320), parameters: { journalWidth: 320 } };

const INTRO =
  "These record each decision, not that Google applied it. Brain recorded how to reverse each admitted change, but restoring local files does not reverse them. Undo reverses one in Gmail, once, within seven days.";

/** Every pending undo's settle, in the order sent. */
const pending: Array<() => void> = [];
const finishUndo = () => pending.shift()?.();

/**
 * A host that holds each undo until the story settles it, then draws its
 * outcome: the row undone, or the refusal the host explained with the Undo
 * still offered.
 */
function Host({ refuse, ...p }: GoogleJournalCallsProps & { refuse?: string }) {
  const [calls, setCalls] = useState(() => {
    pending.length = 0;
    return p.calls;
  });
  return (
    <GoogleJournalCalls
      {...p}
      calls={calls}
      onUndo={(inverseId) => {
        void p.onUndo?.(inverseId);
        return new Promise<void>((settle) => {
          pending.push(() => {
            setCalls((all) =>
              all.map((call) =>
                call.undo?.inverseId !== inverseId
                  ? call
                  : {
                      ...call,
                      undo: refuse
                        ? { ...call.undo, refusal: refuse }
                        : { inverseId, available: false, reason: "undone" },
                    },
              ),
            );
            settle();
          });
        });
      }}
    />
  );
}

/** The claims every undo story makes: the journal's words, its geometry and its targets. */
async function looksRight(canvasElement: HTMLElement, rows: readonly string[]) {
  const root = canvasElement.querySelector<HTMLElement>("[data-google-journal-calls]")!;
  await expect(
    within(root).getByRole("heading", { name: "Reversible Google calls", level: 3 }),
  ).toBeVisible();
  await expect(root.querySelector("p")!.textContent).toBe(INTRO);
  await expect(
    [...root.querySelectorAll("[data-google-journal-row]")].map((el) => el.textContent),
  ).toEqual(rows);
  await expect(root.scrollWidth, "the journal has no horizontal overflow").toBeLessThanOrEqual(
    root.clientWidth,
  );
  // Measured, not read off a class name (#5599): each Undo's box, and its touch reach with the
  // page's own coarse-pointer rules applied.
  await expect(
    smallTargets(root),
    "every Undo is a 24px box with a 44px touch reach, both ways, measured",
  ).toEqual([]);
  for (const undo of within(root).queryAllByRole("button")) {
    await expect(
      undo.getBoundingClientRect().right,
      "every Undo stays inside the column",
    ).toBeLessThanOrEqual(root.getBoundingClientRect().right);
  }
  return root;
}

const LIVE_ROWS = [
  "Gmail label change · Allowed by policy",
  `Gmail draft save · Allowed by policy · ${DRAFT}`,
  "Gmail draft save · Allowed by policy",
  "Gmail label change · Declined",
];

/**
 * Undo is offered only on the two live rows. One undo at a time: the first
 * press calls the host once and reads Undoing…, every other Undo holds,
 * announced as unavailable, and the status region says so once; when the
 * host settles it, the row says Undone and offers nothing.
 */
export const Undo = meta.story({
  render: (args) => <Host {...args} />,
  play: async ({ canvasElement, args }) => {
    const root = await looksRight(canvasElement, LIVE_ROWS);
    const undos = within(root).getAllByRole("button");
    await expect(
      undos.map((el) => el.getAttribute("aria-label")),
      "Undo only while live",
    ).toEqual(["Undo this Gmail label change", "Undo this Gmail draft save"]);
    await expect(within(root).getByText(undoWords("draft_cannot_be_deleted"))).toBeVisible();
    await expect(
      root.querySelectorAll("li")[3]!.querySelector("[data-google-undo]"),
      "a declined call has no undo line",
    ).toBeNull();
    const calls = (args.onUndo as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const before = calls.length;
    await userEvent.click(undos[0]!);
    await userEvent.click(undos[0]!);
    await userEvent.click(undos[1]!);
    await expect(calls.slice(before), "one undo reaches the host, once").toEqual([["inv-archive"]]);
    await waitFor(() => expect(undos[0]!.textContent).toBe("Undoing…"));
    await expect(undos[1]!.getAttribute("aria-disabled"), "every other Undo holds").toBe("true");
    await expect(root.querySelector("[data-google-request-status]")!.textContent).toBe("Undoing…");
    finishUndo();
    await waitFor(() => expect(within(root).getAllByRole("button")).toHaveLength(1));
    await expect(root.querySelector("[data-google-undo]")!.getAttribute("data-google-undo")).toBe(
      "undone",
    );
    await expect(within(root).getByText("Undone")).toBeVisible();
    await expect(root.querySelector("[data-google-request-status]")!.textContent).toBe("");
    await expect(
      within(root).getByRole("button").getAttribute("aria-disabled"),
      "the hold is released",
    ).toBeNull();
  },
});
export const UndoNarrow = Undo.extend(narrow);

/** The host refused: its explanation is drawn under the row, and Undo stays offered. */
export const Refused = meta.story({
  args: { calls: LIVE.slice(0, 1) },
  render: (args) => (
    <Host
      {...args}
      refuse="Gmail changed since this change, so the undo would not restore it as it was. Nothing was changed. Since then, message 19a0c3d2e4f50601 is in the Inbox again."
    />
  ),
  play: async ({ canvasElement }) => {
    const root = await looksRight(canvasElement, LIVE_ROWS.slice(0, 1));
    await userEvent.click(within(root).getByRole("button"));
    finishUndo();
    const refusal = await waitFor(() => {
      const el = root.querySelector<HTMLElement>("[data-google-undo-refusal]");
      if (!el) throw new Error("no refusal");
      return el;
    });
    await expect(refusal.textContent).toContain(`message ${HALL} is in the Inbox again`);
    await expect(getComputedStyle(refusal).overflowWrap).toBe("anywhere");
    await expect(within(root).getByRole("button").textContent, "Undo stays offered").toBe("Undo");
    await expect(refusal.getBoundingClientRect().right).toBeLessThanOrEqual(
      root.getBoundingClientRect().right,
    );
  },
});
export const RefusedNarrow = Refused.extend(narrow);

/** Every reason, as the tests pin them: a reason the kit drops or adds without words fails there. */
const REASONS: GoogleUndoReason[] = UNDO_REASON_WORDS.map(([reason]) => reason);

/** Every reason a recorded change offers no Undo, in the host's terms; nothing is pressable. */
export const States = meta.story({
  args: {
    calls: REASONS.map((reason, i) =>
      row(`state-${i}`, { undo: { inverseId: `inv-${i}`, available: false, reason } }),
    ),
  },
  play: async ({ canvasElement }) => {
    const root = await looksRight(
      canvasElement,
      REASONS.map(() => "Gmail label change · Allowed by policy"),
    );
    await expect(
      [...root.querySelectorAll("[data-google-undo-state]")].map((el) => el.textContent),
      "each reason's words, as pinned in the tests",
    ).toEqual(REASONS.map(undoWords));
    await expect(within(root).queryAllByRole("button"), "no Undo without a live undo").toHaveLength(
      0,
    );
  },
});
export const StatesNarrow = States.extend(narrow);

const LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";

/**
 * The host's word could not be read again after an undo (#5599): every row
 * keeps what it last said, the one last listed live says Undo is held, the
 * one whose answer was lost keeps that it may have run, and nothing offers
 * Undo until a read succeeds.
 */
export const Unverified = meta.story({
  args: {
    calls: [
      row("archive", {
        undo: { inverseId: "inv-archive", available: true, reason: null, unverified: true },
      }),
      row("loom", {
        undo: {
          inverseId: "inv-loom",
          available: false,
          reason: "undo_outcome_unknown",
          refusal: LOST,
          unverified: true,
        },
      }),
      row("hall", {
        undo: { inverseId: "inv-hall", available: false, reason: "undone", unverified: true },
      }),
    ],
  },
  play: async ({ canvasElement }) => {
    const root = await looksRight(canvasElement, [
      "Gmail label change · Allowed by policy",
      "Gmail label change · Allowed by policy",
      "Gmail label change · Allowed by policy",
    ]);
    await expect(within(root).queryAllByRole("button"), "Undo is withheld everywhere").toHaveLength(
      0,
    );
    await expect(
      [...root.querySelectorAll("[data-google-undo-state]")].map((el) => el.textContent),
      "each row keeps what it last said",
    ).toEqual([
      "Undo is held until Brain can check this change again.",
      undoWords("undo_outcome_unknown"),
      undoWords("undone"),
    ]);
    await expect(
      root.querySelector("[data-google-undo-refusal]")!.textContent,
      "the lost answer still says it may have run",
    ).toBe(LOST);
  },
});
export const UnverifiedNarrow = Unverified.extend(narrow);

/**
 * Undo pressed from the keyboard (#5599): when the host settles it and the row
 * says Undone, focus moves from the Undo that left to those words, never to
 * the page.
 */
export const FocusAfterUndo = meta.story({
  args: { calls: LIVE.slice(0, 1) },
  render: (args) => <Host {...args} />,
  play: async ({ canvasElement, userEvent }) => {
    const root = await looksRight(canvasElement, LIVE_ROWS.slice(0, 1));
    const undo = within(root).getByRole("button", { name: "Undo this Gmail label change" });
    undo.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(undo.textContent).toBe("Undoing…"));
    finishUndo();
    const result = await waitFor(() => {
      const el = root.querySelector<HTMLElement>("[data-google-undo-state]");
      if (!el) throw new Error("no result yet");
      return el;
    });
    await expect(result.textContent).toBe(undoWords("undone"));
    await expect(document.activeElement, "focus is on what the row now says").toBe(result);
    await expect(result.tabIndex, "a focus target, never a tab stop").toBe(-1);
  },
});
export const FocusAfterUndoNarrow = FocusAfterUndo.extend(narrow);

/**
 * The changes that may have happened: a write and an undo whose outcome is
 * unknown, one kept past its seven days, and a draft Gmail never named, with
 * the count of what may have changed. Nothing offers Undo.
 */
export const Unknown = meta.story({
  render: () => <GoogleUnknownChanges changes={UNKNOWN} />,
  play: async ({ canvasElement }) => {
    const root = canvasElement.querySelector<HTMLElement>("[data-google-unknown-changes]")!;
    await expect(
      within(root).getByRole("heading", { name: "Gmail changes that may have happened", level: 3 }),
    ).toBeVisible();
    await expect(root.querySelector("p")!.textContent).toBe(
      "4 messages or drafts may have changed. Brain could not confirm these changes, so they have no undo: check them in Gmail.",
    );
    await expect(
      [...root.querySelectorAll("[data-google-unknown-row]")].map((el) => el.textContent),
    ).toEqual([
      "Gmail label change · may have happened · 2 items",
      "Undo of a Gmail label change · may have run · 1 item",
      "Gmail draft save · may have happened · 1 item",
    ]);
    await expect(
      [...root.querySelectorAll("[data-google-unknown-message]")].map((el) => el.textContent),
    ).toEqual([LOOM, SWINE, HALL]);
    await expect(root.querySelectorAll("[data-google-unknown-expired]")).toHaveLength(1);
    await expect(root.querySelectorAll("[data-google-unknown-unnamed]")).toHaveLength(1);
    await expect(
      within(root).queryAllByRole("button"),
      "an unknown change has no undo",
    ).toHaveLength(0);
    await expect(root.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(root.clientWidth);
  },
});
export const UnknownNarrow = Unknown.extend(narrow);

/* ── The outward receipt that keeps an undo (#4217 phase 2) ─────────────── */

const SENT = "r-3b91d07e5c2a4f86",
  ESCALATED = "r-6e04b8a1f93c2d75";
interface ReceiptRow extends GoogleOutwardReceiptProps {
  id: string;
}
const GIT_PUSH = "Git push · Approved · github.com/odysseus/voyage.git";
const OUTWARD_INTRO =
  "These receipts record approval, not external completion. External actions are irreversible here; restoring local files cannot undo them.";
const receiptRow = (undo?: GoogleCallUndo): ReceiptRow => ({
  id: "escalated",
  operation: "gmail.draft.save",
  target: ESCALATED,
  decision: "approved",
  ...(undo ? { undo } : {}),
});
const RECEIPTS: ReceiptRow[] = [
  { id: "send", operation: "gmail.draft.send", target: SENT, decision: "approved" },
  receiptRow({ inverseId: "inv-escalated", available: true, reason: null }),
];

/**
 * A journal's Google block as ui-react draws it: the reversible calls, then
 * the outward actions, whose Google receipts are kit rows and whose other
 * receipts stay the host's own words, all inside one `GoogleUndoScope`. The
 * host holds each undo until the story settles it, then draws its outcome.
 */
function Journal({
  calls,
  receipts,
  refuse,
  onUndo,
}: {
  calls: readonly GoogleJournalCall[];
  receipts: readonly ReceiptRow[];
  refuse?: string;
  onUndo?: (inverseId: string) => Promise<void>;
}) {
  const [shown, setShown] = useState(() => {
    pending.length = 0;
    return { calls, receipts };
  });
  const outcome = (undo: GoogleCallUndo): GoogleCallUndo =>
    refuse ? { ...undo, refusal: refuse } : { ...undo, available: false, reason: "undone" };
  const run = (inverseId: string) => {
    void onUndo?.(inverseId);
    return new Promise<void>((settle) => {
      pending.push(() => {
        setShown((all) => ({
          calls: all.calls.map((call) =>
            call.undo?.inverseId === inverseId ? { ...call, undo: outcome(call.undo) } : call,
          ),
          receipts: all.receipts.map((row) =>
            row.undo?.inverseId === inverseId ? { ...row, undo: outcome(row.undo) } : row,
          ),
        }));
        settle();
      });
    });
  };
  return (
    <GoogleUndoScope gap={16}>
      {shown.calls.length > 0 ? <GoogleJournalCalls calls={shown.calls} onUndo={run} /> : null}
      <section data-google-outward-frame="" style={{ minWidth: 0 }}>
        <h3 style={{ margin: 0, fontSize: "inherit", fontWeight: 500 }}>Outward actions</h3>
        <p style={{ margin: "8px 0 0" }} data-google-outward-intro="">
          {OUTWARD_INTRO}
          {shown.receipts.some((row) => row.undo) ? ` ${GOOGLE_OUTWARD_UNDO_NOTE}` : ""}
        </p>
        <ul role="list" className="bk-google-journal-list">
          {shown.receipts.map(({ id, ...row }) => (
            <li key={id} style={{ minWidth: 0, wordBreak: "break-all" }}>
              <GoogleOutwardReceipt {...row} onUndo={run} />
            </li>
          ))}
          <li style={{ minWidth: 0, wordBreak: "break-all" }}>{GIT_PUSH}</li>
        </ul>
      </section>
    </GoogleUndoScope>
  );
}

/** The claims every receipt story makes: the outward words, one status region, the geometry and the targets. */
async function receiptLooksRight(canvasElement: HTMLElement, rows: readonly string[]) {
  const frame = canvasElement.querySelector<HTMLElement>("[data-google-journal-frame]")!;
  const outward = frame.querySelector<HTMLElement>("[data-google-outward-frame]")!;
  await expect(
    within(outward).getByRole("heading", { name: "Outward actions", level: 3 }),
  ).toBeVisible();
  await expect(
    outward.querySelector("[data-google-outward-intro]")!.textContent,
    "the exception is said while a receipt keeps an undo",
  ).toBe(`${OUTWARD_INTRO} ${GOOGLE_OUTWARD_UNDO_NOTE}`);
  await expect(
    [...outward.querySelectorAll("[data-google-outward-row]")].map((el) => el.textContent),
  ).toEqual(rows);
  await expect(
    frame.querySelectorAll("[role='status']"),
    "one status region for both lists",
  ).toHaveLength(1);
  await expect(frame.scrollWidth, "the journal has no horizontal overflow").toBeLessThanOrEqual(
    frame.clientWidth,
  );
  // Measured, not read off a class name (#5599): each Undo's box, and its touch reach with the
  // page's own coarse-pointer rules applied.
  await expect(
    smallTargets(frame),
    "every Undo is a 24px box with a 44px touch reach, both ways, measured",
  ).toEqual([]);
  for (const undo of within(frame).queryAllByRole("button")) {
    await expect(
      undo.getBoundingClientRect().right,
      "every Undo stays inside the column",
    ).toBeLessThanOrEqual(frame.getBoundingClientRect().right);
  }
  const status = frame.querySelector<HTMLElement>("[data-google-request-status]")!;
  return { frame, outward, status };
}
const RECEIPT_ROWS = [
  `Gmail send · Approved · ${SENT}`,
  `Gmail draft save · Approved · ${ESCALATED}`,
];
const LIVE_RECEIPT_CALLS = LIVE.slice(0, 1);

/**
 * The escalated draft update's receipt offers Undo in the reversible rows'
 * column and words. One undo at a time across both lists: a press on the
 * receipt calls the host once and reads Undoing…; the reversible Undo holds,
 * announced as unavailable; the one status region says so once; when the
 * host settles it, the receipt says Undone and the hold is released.
 */
export const Receipt = meta.story({
  render: (args) => <Journal calls={LIVE_RECEIPT_CALLS} receipts={RECEIPTS} onUndo={args.onUndo} />,
  play: async ({ canvasElement, args }) => {
    const { frame, outward, status } = await receiptLooksRight(canvasElement, RECEIPT_ROWS);
    const [label, draft] = within(frame).getAllByRole("button");
    await expect(
      [label, draft].map((el) => el!.getAttribute("aria-label")),
      "Undo on the reversible row and on the receipt",
    ).toEqual(["Undo this Gmail label change", "Undo this Gmail draft save"]);
    await expect(outward.contains(draft!), "the receipt's Undo sits under its row").toBe(true);
    const calls = (args.onUndo as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const before = calls.length;
    await userEvent.click(draft!);
    await userEvent.click(label!);
    await userEvent.click(draft!);
    await expect(calls.slice(before), "one undo across both lists").toEqual([["inv-escalated"]]);
    await waitFor(() => expect(draft!.textContent).toBe("Undoing…"));
    await expect(label!.getAttribute("aria-disabled"), "the other list's Undo holds").toBe("true");
    await expect(status.textContent).toBe("Undoing…");
    finishUndo();
    await waitFor(() =>
      expect(outward.querySelector("[data-google-undo]")!.getAttribute("data-google-undo")).toBe(
        "undone",
      ),
    );
    await expect(within(outward).getByText("Undone")).toBeVisible();
    await expect(status.textContent).toBe("");
    await expect(label!.getAttribute("aria-disabled"), "the hold is released").toBeNull();
  },
});
export const ReceiptNarrow = Receipt.extend(narrow);

/** The receipt's undo while it runs: Undoing… on the receipt, the reversible Undo held. */
export const ReceiptRunning = meta.story({
  render: (args) => <Journal calls={LIVE_RECEIPT_CALLS} receipts={RECEIPTS} onUndo={args.onUndo} />,
  play: async ({ canvasElement }) => {
    const { frame, status } = await receiptLooksRight(canvasElement, RECEIPT_ROWS);
    const [label, draft] = within(frame).getAllByRole("button");
    await userEvent.click(draft!);
    await waitFor(() => expect(draft!.textContent).toBe("Undoing…"));
    await expect(draft!.getAttribute("aria-label"), "its name stays the operation's").toBe(
      "Undo this Gmail draft save",
    );
    await expect(label!.getAttribute("aria-disabled")).toBe("true");
    await expect(status.textContent).toBe("Undoing…");
    await expect(
      frame.querySelector("[data-google-request-scope]")!.getAttribute("aria-busy"),
    ).toBe("true");
  },
});
export const ReceiptRunningNarrow = ReceiptRunning.extend(narrow);

const DRAFT_EDITED =
  "The draft was edited after this change: it no longer holds what Brain saved, so restoring the earlier text would overwrite those edits. Nothing was changed.";

/** The host refused the receipt's undo: its explanation under the receipt, Undo still offered. */
export const ReceiptRefused = meta.story({
  render: (args) => (
    <Journal calls={[]} receipts={RECEIPTS} refuse={DRAFT_EDITED} onUndo={args.onUndo} />
  ),
  play: async ({ canvasElement }) => {
    const { outward } = await receiptLooksRight(canvasElement, RECEIPT_ROWS);
    await userEvent.click(within(outward).getByRole("button"));
    finishUndo();
    const refusal = await waitFor(() => {
      const el = outward.querySelector<HTMLElement>("[data-google-undo-refusal]");
      if (!el) throw new Error("no refusal");
      return el;
    });
    await expect(refusal.textContent).toBe(DRAFT_EDITED);
    await expect(getComputedStyle(refusal).overflowWrap).toBe("anywhere");
    await expect(within(outward).getByRole("button").textContent, "Undo stays offered").toBe(
      "Undo",
    );
    await expect(refusal.getBoundingClientRect().right).toBeLessThanOrEqual(
      outward.getBoundingClientRect().right,
    );
  },
});
export const ReceiptRefusedNarrow = ReceiptRefused.extend(narrow);

const RECEIPT_REASONS: GoogleUndoReason[] = [
  "undone",
  "undo_running",
  "expired",
  "snapshot_not_restorable",
  "undo_would_clear",
  "undo_outcome_unknown",
];

/** A receipt's undo in each state it can be in on such a row; nothing is pressable. */
export const ReceiptStates = meta.story({
  render: () => (
    <Journal
      calls={[]}
      receipts={RECEIPT_REASONS.map((reason, i) => ({
        ...receiptRow({ inverseId: `inv-${i}`, available: false, reason }),
        id: `state-${i}`,
      }))}
    />
  ),
  play: async ({ canvasElement }) => {
    const { outward } = await receiptLooksRight(
      canvasElement,
      RECEIPT_REASONS.map(() => `Gmail draft save · Approved · ${ESCALATED}`),
    );
    await expect(
      [...outward.querySelectorAll("[data-google-undo-state]")].map((el) => el.textContent),
      "each reason's words, as pinned in the tests",
    ).toEqual(RECEIPT_REASONS.map(undoWords));
    await expect(
      within(outward).queryAllByRole("button"),
      "no Undo without a live undo",
    ).toHaveLength(0);
  },
});
export const ReceiptStatesNarrow = ReceiptStates.extend(narrow);
