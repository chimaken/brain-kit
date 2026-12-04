import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import { messageGrantEnded, searchGrantNearLimit, threadGrant } from "../../fixtures/google-read-answered.js";
import { GoogleReadGrantList } from "../../src/google/GoogleReadGrantList.js";
import { stage } from "../_stage.js";
import { desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * The chat's live Google read grants (#5215), beside its other grants: each
 * one's operation, when it was granted and lapses, how many of its 100
 * requests it has answered, and the control that ends it.
 */
const meta = preview.meta({
  title: "Gmail/GoogleReadGrantList",
  component: GoogleReadGrantList,
  decorators: [stage],
  args: { grants: [threadGrant, searchGrantNearLimit], onEnd: fn() },
});

const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-google-read-grant]")];

/** Two live grants: each row's operation, times and count, and its End control. */
export const Live = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(canvas.getByRole("region", { name: "Google read grants for this chat" })).toBeVisible();
    const [threads] = rows(canvasElement);
    await expect(threads!.querySelector("[data-google-grant-times]")!.textContent).toBe("Granted Sun 12 Jul 09:14 · lapses Mon 13 Jul 09:14");
    await expect(threads!.querySelector("[data-google-grant-count]")!.textContent).toBe("12 of 100 requests answered");
    await expect(threads!.querySelector("time")!.getAttribute("dateTime")).toBe("2026-07-12T09:14:00+03:00");
    await expect(canvas.getByRole("button", { name: "End this chat's grant for reading threads" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "End this chat's grant for searching your mail" })).toBeVisible();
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
    await expect(row!.querySelector("[data-google-grant-count]")!.textContent).toBe("96 of 100 requests answered · 4 left");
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
    await expect(ended!.querySelector("[data-google-grant-times]")!.textContent, "an ended grant no longer lapses").toBe("Granted Sun 12 Jul 08:02");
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
      "No read grants in this chat.Choosing \"Allow for this session\" on a Google read card adds one, for up to 24 hours or 100 requests.",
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
    await expect(stale!.querySelector("[data-google-grant-unverified]")!.textContent).toBe("Unconfirmed");
    await expect(stale!.hasAttribute("data-near"), "an unconfirmed count claims no urgency").toBe(false);
    await expect(ended!.dataset.state).toBe("ended");
    await expect(canvasElement.querySelector("[data-google-grants-unverified]")!.textContent).toBe(UNVERIFIED_NOTE);
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const UnverifiedNarrow = Unverified.extend({ ...narrow });

/** Each End sends its own grant's id, once per press; a row being ended is inert. */
export const EndOnce = meta.story({
  args: { grants: [threadGrant, { ...searchGrantNearLimit, state: "ending" }] },
  ...desktop,
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "End this chat's grant for reading threads" }));
    await expect(args.onEnd, "LIST_END_ONCE").toHaveBeenCalledTimes(1);
    await expect(args.onEnd).toHaveBeenLastCalledWith("grant-threads");
    const ending = canvas.getByRole("button", { name: "End this chat's grant for searching your mail" });
    await expect(ending).toHaveAttribute("aria-disabled", "true");
    ending.click();
    await expect(args.onEnd, "an end on its way is not sent again").toHaveBeenCalledTimes(1);
  },
});
