import { useState } from "react";
import preview from "#.storybook/preview";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import {
  GOOGLE_UNDO_WORDS,
  GoogleJournalCalls,
  GoogleUnknownChanges,
  type GoogleJournalCall,
  type GoogleJournalCallsProps,
  type GoogleUndoReason,
  type GoogleUnknownChange,
} from "../../src/index.js";
import { viewportAt } from "../_viewports.js";

/**
 * Undo in the turn journal (#4217): the reversible calls with their Undo,
 * each state a recorded change can be in, a refusal the host explained, and
 * the changes that may have happened. Every story is drawn at the 680px
 * desktop journal column and, as `…Narrow`, at 320px.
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
  for (const undo of within(root).queryAllByRole("button")) {
    await expect(
      undo.classList.contains("bk-hit"),
      "every Undo reaches 44px under a coarse pointer",
    ).toBe(true);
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
    await expect(within(root).getByText(GOOGLE_UNDO_WORDS.draft_cannot_be_deleted)).toBeVisible();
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

const REASONS = Object.keys(GOOGLE_UNDO_WORDS) as GoogleUndoReason[];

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
    ).toEqual(REASONS.map((reason) => GOOGLE_UNDO_WORDS[reason]));
    await expect(within(root).queryAllByRole("button"), "no Undo without a live undo").toHaveLength(
      0,
    );
  },
});
export const StatesNarrow = States.extend(narrow);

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
