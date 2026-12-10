import preview from "#.storybook/preview";
import { expect, fn, within } from "storybook/test";

import {
  GoogleUnreadableApprovalCard,
  type GoogleUnreadableApprovalCardProps,
} from "../../src/index.js";
import { color, font } from "../../src/tokens.js";
import { stage } from "../_stage.js";
import { cards, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * A Google approval the app cannot read (#5471): the words, the raw input as
 * the caller draws it, and Don't allow. Nothing on it allows: the host
 * refuses any approval of such a request. A request that names itself a read
 * but does not read as one gets the same card and the same words (#5483).
 */

/** A request the app reads as neither a mail read nor a mail write: invented for the story, in the Odysseus world. */
const RAW_INPUT = {
  operation: "gmail.modify",
  payload: { message_ids: ["ithaca-suitors-ledger"], label: "Suitors/Unanswered" },
};

/** Stands in for the caller's raw input view: the input as JSON, wrapped. */
function RawInput() {
  return (
    <pre
      data-story-raw-input=""
      style={{
        margin: 0,
        font: `400 11.5px/1.5 ${font.mono}`,
        color: color.inkDim,
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
      }}
    >
      {JSON.stringify(RAW_INPUT, null, 2)}
    </pre>
  );
}

const meta = preview.meta({
  title: "Google/Unreadable approval card",
  component: GoogleUnreadableApprovalCard,
  decorators: [stage],
  args: { onDeny: fn() },
  render: (args) => (
    <GoogleUnreadableApprovalCard {...(args as GoogleUnreadableApprovalCardProps)}>
      <RawInput />
    </GoogleUnreadableApprovalCard>
  ),
});

const MESSAGE =
  "Approval needed. This app cannot read what this Google tool would do, so you can only refuse it.";

/** Every text node under `root`, one by one, so words in neighbouring elements never run together. */
function texts(root: HTMLElement): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) out.push(node.nodeValue ?? "");
  return out;
}

/** Every control on the card the story drew: buttons, links and form fields, named or not. */
const controls = (card: HTMLElement) => [
  ...card.querySelectorAll<HTMLElement>(
    "button, [role='button'], a[href], input, select, textarea",
  ),
];

/** What every state shows: the words, the raw input, one Don't allow that refuses once, and nothing that allows. */
async function refusesOnly(
  canvasElement: HTMLElement,
  onDeny: unknown,
  userEvent: { click: (element: Element) => Promise<void> },
  needle = "ithaca-suitors-ledger",
) {
  const card = cards(canvasElement)[0]!;
  await expect(within(card).getByText(MESSAGE)).toBeVisible();
  await expect(
    card.querySelector("[data-google-unreadable-input] [data-story-raw-input]")?.textContent ?? "",
    "the raw input sits in the card",
  ).toContain(needle);
  await expect(
    controls(card).map((c) => c.getAttribute("aria-label") ?? c.textContent),
    "one control, and it refuses",
  ).toEqual(["Don't allow"]);
  await expect(
    texts(card).filter((text) => /\bAllow\b|Always|for this chat/.test(text)),
    "no word on the card allows",
  ).toEqual([]);
  const deny = within(card).getByRole("button", { name: "Don't allow" });
  await expect(
    deny.getBoundingClientRect().height,
    "Don't allow is at least 44px tall",
  ).toBeGreaterThanOrEqual(44);
  await userEvent.click(deny);
  await expect(onDeny, "Don't allow refuses once").toHaveBeenCalledTimes(1);
}

/** Pending, with the raw input and no key printed. */
export const Pending = meta.story({
  ...desktop,
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await refusesOnly(canvasElement, args.onDeny, userEvent);
    await expect(
      cards(canvasElement)[0]!.querySelector("[data-bk-button] span")?.textContent,
      "no key printed",
    ).toBe("Don't allow");
  },
});
export const PendingNarrow = Pending.extend({ ...narrow });

/** With a fine pointer and single keys on: the deny key is printed, and the accessible name stays "Don't allow". */
export const DenyKeyPrinted = meta.story({
  args: { shortcuts: { deny: "d" } },
  ...desktop,
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(
      cards(canvasElement)[0]!.querySelector("[data-bk-button] span")?.textContent,
      "the key is printed",
    ).toBe("Don't allow d");
    await refusesOnly(canvasElement, args.onDeny, userEvent);
  },
});

/** A card the host handed back after a reload: the head says so. */
export const Restored = meta.story({
  args: { restored: true },
  ...desktop,
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(within(cards(canvasElement)[0]!).getByText("restored")).toBeVisible();
    await refusesOnly(canvasElement, args.onDeny, userEvent);
  },
});
export const RestoredNarrow = Restored.extend({ ...narrow });

const UNSENT =
  "Your answer wasn't sent: this request came without the turn it belongs to, so the host could not take it. Brain asked the host to send the request again. Press Don't allow again.";

/**
 * Don't allow was pressed and the answer never left (#5599): the request came
 * without the turn it belongs to. The card says so, as an alert under Don't
 * allow, and stays answerable.
 */
export const Unsent = meta.story({
  args: { unsent: true },
  ...desktop,
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const card = cards(canvasElement)[0]!;
    const alert = within(card).getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert.textContent, "it says why the answer did not go").toBe(UNSENT);
    const deny = within(card).getByRole("button", { name: "Don't allow" });
    await expect(
      alert.getBoundingClientRect().top,
      "under Don't allow, where the press was",
    ).toBeGreaterThanOrEqual(deny.getBoundingClientRect().bottom);
    await expect(deny.getAttribute("aria-disabled"), "and Don't allow stays pressable").toBeNull();
    await refusesOnly(canvasElement, args.onDeny, userEvent);
  },
});
export const UnsentNarrow = Unsent.extend({ ...narrow });

/** A request whose input is one long line, as a caller may draw it unwrapped. */
const WIDE_INPUT = {
  operation: "gmail.modify",
  payload: {
    message_ids: ["ithaca-suitors-ledger"],
    label: "Suitors/Unanswered/Antinous-Eurymachus-Amphinomus-Ctesippus-Leodes-Agelaus",
  },
};

/**
 * At 320px, an unwrapped raw input wider than the card scrolls sideways inside
 * it: nothing shows past the card's edge, and none of the input is cut off.
 */
export const WideRawInputNarrow = meta.story({
  ...narrow,
  render: (args) => (
    <GoogleUnreadableApprovalCard {...(args as GoogleUnreadableApprovalCardProps)}>
      <pre
        data-story-raw-input=""
        style={{
          margin: 0,
          font: `400 11.5px/1.5 ${font.mono}`,
          color: color.inkDim,
          whiteSpace: "pre",
        }}
      >
        {JSON.stringify(WIDE_INPUT)}
      </pre>
    </GoogleUnreadableApprovalCard>
  ),
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const slot = cards(canvasElement)[0]!.querySelector<HTMLElement>(
      "[data-google-unreadable-input]",
    )!;
    await expect(slot.scrollWidth, "the wide input is wider than the card").toBeGreaterThan(
      slot.clientWidth,
    );
    await expect(["auto", "scroll"], "the reader can scroll it sideways").toContain(
      getComputedStyle(slot).overflowX,
    );
    await expect(slot.tabIndex, "and reach it by keyboard").toBe(0);
    await expect(slot.textContent, "none of the input is cut off").toBe(JSON.stringify(WIDE_INPUT));
    await refusesOnly(canvasElement, args.onDeny, userEvent);
  },
});

/** A request whose raw input runs long, one message per suitor: invented for the story, in the Odysseus world. */
const TALL_INPUT = {
  operation: "gmail.modify",
  payload: {
    message_ids: Array.from({ length: 40 }, (_, i) => `ithaca-suitor-${i + 1}`),
    label: "Suitors/Unanswered",
  },
};

/**
 * A raw input taller than the card allows (#5560) scrolls down inside it: the
 * input stops at 256px, the reader can scroll it from the keyboard, none of it
 * is cut off, and Don't allow stays in reach below it.
 */
export const TallRawInput = meta.story({
  ...desktop,
  render: (args) => (
    <GoogleUnreadableApprovalCard {...(args as GoogleUnreadableApprovalCardProps)}>
      <pre
        data-story-raw-input=""
        style={{
          margin: 0,
          font: `400 11.5px/1.5 ${font.mono}`,
          color: color.inkDim,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {JSON.stringify(TALL_INPUT, null, 2)}
      </pre>
    </GoogleUnreadableApprovalCard>
  ),
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const slot = cards(canvasElement)[0]!.querySelector<HTMLElement>(
      "[data-google-unreadable-input]",
    )!;
    await expect(
      slot.getBoundingClientRect().height,
      "the input stops at 256px",
    ).toBeLessThanOrEqual(256);
    await expect(slot.scrollHeight, "the tall input is taller than its region").toBeGreaterThan(
      slot.clientHeight,
    );
    await expect(["auto", "scroll"], "the reader can scroll it down").toContain(
      getComputedStyle(slot).overflowY,
    );
    await expect(slot.tabIndex, "and reach it by keyboard").toBe(0);
    await expect(slot.textContent, "none of the input is cut off").toBe(
      JSON.stringify(TALL_INPUT, null, 2),
    );
    await refusesOnly(canvasElement, args.onDeny, userEvent, "ithaca-suitor-40");
  },
});
export const TallRawInputNarrow = TallRawInput.extend({ ...narrow });

/**
 * A request that names itself a read (`request: "read"`) but does not read as
 * one: invented for the story, in the Odysseus world. Its `choices` are not
 * Google's list, so the app cannot show the read card.
 */
const SELF_NAMED_READ = {
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId: "ithaca-loom-thread" },
  choices: "ALLOW_ONCE",
  sessionGrant: true,
};

/**
 * A self-named read the app cannot read (#5483): the same words, which name
 * no sender, no read and no cause, the raw input and Don't allow only.
 */
export const SelfNamedRead = meta.story({
  ...desktop,
  render: (args) => (
    <GoogleUnreadableApprovalCard {...(args as GoogleUnreadableApprovalCardProps)}>
      <pre
        data-story-raw-input=""
        style={{
          margin: 0,
          font: `400 11.5px/1.5 ${font.mono}`,
          color: color.inkDim,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {JSON.stringify(SELF_NAMED_READ, null, 2)}
      </pre>
    </GoogleUnreadableApprovalCard>
  ),
  play: async ({ canvasElement, args, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const words = [...cards(canvasElement)[0]!.querySelectorAll("p")].map((p) => p.textContent);
    await expect(words, "the words are the unreadable card's, and only those").toEqual([MESSAGE]);
    await expect(words.join(" "), "they name no sender, no read and no cause").not.toMatch(
      /\basked\b|\bsent\b|\ba read\b|mail|because/i,
    );
    await refusesOnly(canvasElement, args.onDeny, userEvent, "ithaca-loom-thread");
  },
});
export const SelfNamedReadNarrow = SelfNamedRead.extend({ ...narrow });
