import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import {
  messageGrantEnded,
  searchGrantNearLimit,
  threadGrant,
} from "../../fixtures/google-read-answered.js";
import { GoogleReadGrantList } from "../../src/google/GoogleReadGrantList.js";
import { stage } from "../_stage.js";
import { desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";
import { announcesRequest } from "./_google.js";
import { unanswered } from "./_google-settings.js";

/**
 * The chat's live Google read grants (#5215), beside its other grants: each
 * one's operation, when it was granted and lapses, how many of its 100
 * requests it has answered, and the control that ends it.
 */
const meta = preview.meta({
  title: "Gmail/GoogleReadGrantList",
  component: GoogleReadGrantList,
  decorators: [stage],
  // A host that has its answer at once: each end settles as soon as it is sent.
  args: { grants: [threadGrant, searchGrantNearLimit], onEnd: fn(async () => {}) },
});

/** The list the story drew. */
const listOf = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-google-read-grants]")!;

const rows = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>("[data-google-read-grant]"),
];

/** Two live grants: each row's operation, times and count, and its End control. */
export const Live = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByRole("region", { name: "Google read grants for this chat" }),
    ).toBeVisible();
    const [threads] = rows(canvasElement);
    await expect(threads!.querySelector("[data-google-grant-times]")!.textContent).toBe(
      "Granted Sun 12 Jul 09:14 · lapses Mon 13 Jul 09:14",
    );
    await expect(threads!.querySelector("[data-google-grant-count]")!.textContent).toBe(
      "12 of 100 requests answered",
    );
    await expect(threads!.querySelector("time")!.getAttribute("dateTime")).toBe(
      "2026-07-12T09:14:00+03:00",
    );
    await expect(
      canvas.getByRole("button", { name: "End this chat's grant for reading threads" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "End this chat's grant for searching your mail" }),
    ).toBeVisible();
    await announcesRequest(listOf(canvasElement), null);
  },
});
export const LiveNarrow = Live.extend({ ...narrow });

/** A grant four requests from its limit says how many are left, in gold. */
export const NearLimit = meta.story({
  args: { grants: [searchGrantNearLimit] },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const [row] = rows(canvasElement);
    await expect(row!.hasAttribute("data-near")).toBe(true);
    await expect(row!.querySelector("[data-google-grant-count]")!.textContent).toBe(
      "96 of 100 requests answered · 4 left",
    );
  },
});
export const NearLimitNarrow = NearLimit.extend({ ...narrow });

/** An ended grant keeps its row, says so, and offers nothing to press. */
export const Ended = meta.story({
  args: { grants: [messageGrantEnded, threadGrant] },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    const [ended, live] = rows(canvasElement);
    await expect(ended!.dataset.state).toBe("ended");
    await expect(ended!.querySelector("[data-bk-button]"), "LIST_ENDED_NO_CONTROL").toBeNull();
    await expect(ended!.querySelector("[data-google-grant-ended]")!.textContent).toBe("Ended");
    await expect(
      ended!.querySelector("[data-google-grant-times]")!.textContent,
      "an ended grant no longer lapses",
    ).toBe("Granted Sun 12 Jul 08:02");
    await expect(live!.querySelector("[data-bk-button]")).not.toBeNull();
  },
});
export const EndedNarrow = Ended.extend({ ...narrow });

/** No grants: the list says so, and how one is added. */
export const Empty = meta.story({
  args: { grants: [] },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvasElement.querySelector("[data-google-grants-empty]")!.textContent).toBe(
      'No read grants in this chat.Choosing "Allow for this session" on a Google read card adds one, for up to 24 hours or 100 requests.',
    );
  },
});
export const EmptyNarrow = Empty.extend({ ...narrow });

const UNVERIFIED_NOTE =
  "Brain couldn't check these grants with the host just now. Any of them may have ended; none can be ended from here until the check succeeds.";

/** The latest check with the host failed: what it last said stays, unconfirmed, with nothing to press; an ended row stays ended. */
export const Unverified = meta.story({
  args: { grants: [{ ...searchGrantNearLimit, state: "unverified" }, messageGrantEnded] },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    const [stale, ended] = rows(canvasElement);
    await expect(stale!.dataset.state).toBe("unverified");
    await expect(stale!.querySelector("[data-bk-button]"), "UNVERIFIED_NO_CONTROL").toBeNull();
    await expect(stale!.querySelector("[data-google-grant-unverified]")!.textContent).toBe(
      "Unconfirmed",
    );
    await expect(stale!.hasAttribute("data-near"), "an unconfirmed count claims no urgency").toBe(
      false,
    );
    await expect(ended!.dataset.state).toBe("ended");
    await expect(canvasElement.querySelector("[data-google-grants-unverified]")!.textContent).toBe(
      UNVERIFIED_NOTE,
    );
    // The failed check is what the list's one status region holds (#5584): the drawn notice, once.
    await announcesRequest(listOf(canvasElement), null);
    await expect(
      listOf(canvasElement).querySelector("[role='status']")!.textContent,
      "the region holds the drawn notice",
    ).toBe(UNVERIFIED_NOTE);
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const UnverifiedNarrow = Unverified.extend({ ...narrow });

/**
 * An End sends its own grant's id, once: a click and then Enter end once, and
 * while that end runs (a host that has not answered) every End holds, the one
 * being ended reads Ending…, and the list's status region says Ending…
 * (#5584).
 */
export const EndOnce = meta.story({
  args: { onEnd: unanswered() },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent }) => {
    const threads = canvas.getByRole("button", {
      name: "End this chat's grant for reading threads",
    });
    const search = canvas.getByRole("button", {
      name: "End this chat's grant for searching your mail",
    });
    await userEvent.click(threads);
    await userEvent.keyboard("{Enter}");
    await expect(args.onEnd, "LIST_END_ONCE").toHaveBeenCalledTimes(1);
    await expect(args.onEnd).toHaveBeenLastCalledWith("grant-threads");
    await expect(threads.textContent, "the grant being ended reads Ending…").toBe("Ending…");
    await expect(
      [threads, search].map((end) => end.getAttribute("aria-disabled")),
      "every End holds",
    ).toEqual(["true", "true"]);
    await expect(
      [threads, search].map((end) => end.tabIndex),
      "a held End keeps its tab stop",
    ).toEqual([0, 0]);
    await announcesRequest(listOf(canvasElement), "Ending…");
    await userEvent.click(search);
    await expect(args.onEnd, "an end while another runs is not sent").toHaveBeenCalledTimes(1);
    (document.activeElement as HTMLElement | null)?.blur?.();
  },
});

/**
 * The host says an end is on its way: that grant's End reads Ending…, every
 * End holds, still focusable, and the list's status region says Ending…
 * (#5584).
 */
export const Ending = meta.story({
  args: { grants: [threadGrant, { ...searchGrantNearLimit, state: "ending" }] },
  ...desktop,
  play: async ({ args, canvas, canvasElement, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    const threads = canvas.getByRole("button", {
      name: "End this chat's grant for reading threads",
    });
    const ending = canvas.getByRole("button", {
      name: "End this chat's grant for searching your mail",
    });
    await expect(
      [threads.textContent, ending.textContent],
      "only the grant being ended reads Ending…",
    ).toEqual(["End", "Ending…"]);
    await expect(
      [threads, ending].map((end) => end.getAttribute("aria-disabled")),
      "every End holds",
    ).toEqual(["true", "true"]);
    await expect(
      [threads, ending].map((end) => end.tabIndex),
      "a held End keeps its tab stop",
    ).toEqual([0, 0]);
    await announcesRequest(listOf(canvasElement), "Ending…");
    // Counted, not asserted absent: a subject run keeps its spies.
    const ends = () => (args.onEnd as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    const before = ends();
    await userEvent.click(threads);
    await userEvent.click(ending);
    await expect(ends(), "nothing is sent while an end is on its way").toBe(before);
    (document.activeElement as HTMLElement | null)?.blur?.();
  },
});
export const EndingNarrow = Ending.extend({ ...narrow });
