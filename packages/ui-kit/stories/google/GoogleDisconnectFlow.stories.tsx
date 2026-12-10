import preview from "#.storybook/preview";
import { expect, fn, userEvent, within } from "storybook/test";

import * as fx from "../../fixtures/google-settings.js";
import { GoogleDisconnectFlow } from "../../src/index.js";
import { column, desktop, narrow } from "./_google.js";
import {
  announces,
  blurActive,
  callsOf,
  drawn,
  holdsTogether,
  unanswered,
} from "./_google-settings.js";

/**
 * Settings › Google: Disconnect (#4218, #5124; ruling 7 with the owner's
 * Q13 exception). The review lists every chat that holds Google data with a
 * Keep switch, what Brain removes and what it can't reach; a confirmation
 * step restates it with exact counts; then the running state and the three
 * answers. Nothing disconnects without the confirmation step. Every story is
 * drawn at the 680px desktop column and, as `…Narrow`, at 320px.
 */
const meta = preview.meta({
  title: "Google/Settings/Disconnect",
  component: GoogleDisconnectFlow,
  decorators: [column],
  args: {
    state: "preview" as const,
    preview: fx.preview(),
    onConfirm: unanswered(),
    onCancel: fn(),
    onRetry: fn(),
    onClose: fn(),
  },
});

const keep = (title: string) => `Keep “${title}”`;

/** The review: three marked chats, all deleted by default; what Brain removes; what it can't reach. */
export const Review = meta.story({
  ...desktop,
  play: async (context) => {
    // Three Keep switches, Continue and Cancel.
    await holdsTogether(context, { controls: 5 });
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    const heading = canvas.getByRole("heading", { name: `Disconnect ${fx.ODYSSEUS}?` });
    await expect(document.activeElement, "the review's heading takes focus").toBe(heading);
    await expect(canvas.getAllByRole("switch").map((s) => s.getAttribute("aria-label"))).toEqual([
      keep("Sort the suitors' letters"),
      keep("Reply to Penelope about the loom"),
      keep("Voyage receipts from Phaeacia"),
    ]);
    for (const toggle of canvas.getAllByRole("switch"))
      await expect(toggle, "deleted unless kept").toHaveAttribute("aria-checked", "false");
    await expect(
      canvas.getByRole("region", { name: "What Brain can't reach" }).textContent,
    ).toContain("Notes in your brain's git history");
    await expect(
      canvas.getByRole("region", { name: "Chats that hold Google data · 3" }).textContent,
    ).toContain("A kept chat still holds its Google data after you disconnect.");
    await expect(
      canvas.queryByRole("button", { name: /^Disconnect/ }),
      "no Disconnect before the confirmation step",
    ).toBeNull();
  },
});
export const ReviewNarrow = Review.extend({ ...narrow });

/**
 * One chat kept: the confirmation restates the counts; only its Disconnect
 * sends `{ reviewed, keep }`, then reads Disconnecting… until the request
 * settles, and what was sent can't be edited meanwhile: Back holds too.
 */
export const ConfirmKeepingOne = meta.story({
  ...desktop,
  play: async (context) => {
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    const before = callsOf(context.args.onConfirm).length;
    await userEvent.click(
      canvas.getByRole("switch", { name: keep("Reply to Penelope about the loom") }),
    );
    await expect(
      canvas.getByRole("switch", { name: keep("Reply to Penelope about the loom") }),
    ).toHaveAttribute("aria-checked", "true");
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(callsOf(context.args.onConfirm).length, "Continue never disconnects").toBe(before);
    const heading = canvas.getByRole("heading", { name: `Disconnect ${fx.ODYSSEUS} now?` });
    await expect(document.activeElement, "the confirmation's heading takes focus").toBe(heading);
    await expect(root.querySelector("[data-google-disconnect-keeps]")!.textContent).toBe(
      "Keeps 1 chat, which still holds its Google data: “Reply to Penelope about the loom”",
    );
    await holdsTogether(context, { controls: 2 });
    const disconnect = canvas.getByRole("button", { name: "Disconnect and delete 2 chats" });
    await userEvent.click(disconnect);
    await expect(callsOf(context.args.onConfirm).at(-1)).toEqual([
      { reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: ["chat-loom"] },
    ]);
    await expect(disconnect.textContent, "held while it runs").toBe("Disconnecting…");
    await expect(disconnect, "its name stays").toHaveAccessibleName(
      "Disconnect and delete 2 chats",
    );
    await expect(disconnect).toHaveAttribute("aria-disabled", "true");
    await announces(root, "Disconnecting…");
    await userEvent.click(disconnect);
    await expect(
      callsOf(context.args.onConfirm).length,
      "a second press before the request settles disconnects nothing",
    ).toBe(before + 1);
    const back = canvas.getByRole("button", { name: "Back" });
    await expect(back, "what was sent can't be edited").toHaveAttribute("aria-disabled", "true");
    await userEvent.click(back);
    await expect(
      canvas.queryAllByRole("switch"),
      "Back holds: the Keep switches stay out of reach",
    ).toHaveLength(0);
    await expect(
      root.querySelector("[data-google-disconnect-keeps]")!.textContent,
      "the confirmation still shows what was sent",
    ).toBe("Keeps 1 chat, which still holds its Google data: “Reply to Penelope about the loom”");
    blurActive();
  },
});
export const ConfirmKeepingOneNarrow = ConfirmKeepingOne.extend({ ...narrow });

/** Back returns to the review with every choice as it was; the keyboard reaches every switch. */
export const BackKeepsChoices = meta.story({
  ...desktop,
  play: async (context) => {
    const canvas = within(drawn(context.canvasElement));
    const phaeacia = canvas.getByRole("switch", { name: keep("Voyage receipts from Phaeacia") });
    phaeacia.focus();
    await userEvent.keyboard(" ");
    await expect(phaeacia, "Space keeps it").toHaveAttribute("aria-checked", "true");
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await expect(document.activeElement).toBe(
      canvas.getByRole("heading", { name: `Disconnect ${fx.ODYSSEUS}?` }),
    );
    await expect(
      canvas.getByRole("switch", { name: keep("Voyage receipts from Phaeacia") }),
    ).toHaveAttribute("aria-checked", "true");
    await holdsTogether(context, { controls: 5 });
    blurActive();
  },
});
export const BackKeepsChoicesNarrow = BackKeepsChoices.extend({ ...narrow });

/** After Google revoked access: the same flow purges, and nothing is sent to Google. */
export const Purge = meta.story({
  ...desktop,
  args: { preview: fx.revokedPreview() },
  play: async (context) => {
    await holdsTogether(context, { controls: 5 });
    const canvas = within(drawn(context.canvasElement));
    await expect(
      canvas.getByRole("heading", { name: `Purge ${fx.ODYSSEUS}'s Google data?` }),
    ).toBeTruthy();
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-disconnect-summary]")!.textContent,
    ).toContain("Nothing is sent to Google: access is already revoked.");
    blurActive();
  },
});
export const PurgeNarrow = Purge.extend({ ...narrow });

/** A chat title with no break opportunity wraps inside its row; no chats at all says so. */
export const LongTitle = meta.story({
  ...desktop,
  args: { preview: fx.longTitlePreview() },
  play: async (context) => {
    await holdsTogether(context, { controls: 6 });
    const title = drawn(context.canvasElement).querySelector<HTMLElement>(
      "[data-google-disconnect-chat='chat-accounts'] [data-google-title]",
    )!;
    await expect(title.textContent).toBe(fx.LONG_TITLE);
    await expect(title.getBoundingClientRect().height, "it wraps").toBeGreaterThan(20);
  },
});
export const LongTitleNarrow = LongTitle.extend({ ...narrow });

export const NoChats = meta.story({
  ...desktop,
  args: { preview: fx.noChatsPreview() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    await expect(within(drawn(context.canvasElement)).queryAllByRole("switch")).toHaveLength(0);
    await expect(drawn(context.canvasElement).textContent).toContain("No chat holds Google data.");
  },
});
export const NoChatsNarrow = NoChats.extend({ ...narrow });

/** Running: busy, announced once, and nothing to press. */
export const Running = meta.story({
  ...desktop,
  args: { state: "running" as const },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    const root = drawn(context.canvasElement);
    await announces(root, "Disconnecting…");
    await expect(
      within(root).getAllByRole("status"),
      "the flow's one status region, and no other",
    ).toHaveLength(1);
    await expect(within(root).queryAllByRole("switch")).toHaveLength(0);
  },
});
export const RunningNarrow = Running.extend({ ...narrow });

/** Complete: the kept chat still holds its Google data, and says so. */
export const Complete = meta.story({
  ...desktop,
  args: { state: "done" as const, answer: fx.complete() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const canvas = within(drawn(context.canvasElement));
    await expect(document.activeElement).toBe(
      canvas.getByRole("heading", { name: `Disconnected ${fx.ODYSSEUS}` }),
    );
    await expect(canvas.getByRole("region", { name: "Kept chats" }).textContent).toContain(
      "Each still holds its Google data.",
    );
    await expect(canvas.queryByRole("button", { name: "Preview again" })).toBeNull();
  },
});
export const CompleteNarrow = Complete.extend({ ...narrow });

/** Revocation failed: everything here is done, and the manual step is in the host's words. */
export const RevocationFailed = meta.story({
  ...desktop,
  args: { state: "done" as const, answer: fx.revocationFailed() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(
      within(root).getByRole("heading", {
        name: "Disconnected here, but Google may still allow access",
      }),
    ).toBeTruthy();
    await expect(root.querySelector("[data-google-disconnect-manual]")!.textContent).toContain(
      "Remove brain-kit's access by hand at https://myaccount.google.com/connections.",
    );
  },
});
export const RevocationFailedNarrow = RevocationFailed.extend({ ...narrow });

/** Partial: what didn't finish, and Preview again, which only reads. */
export const Partial = meta.story({
  ...desktop,
  args: { state: "done" as const, answer: fx.partial() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const canvas = within(drawn(context.canvasElement));
    await expect(canvas.getByRole("region", { name: "What didn't finish" }).textContent).toContain(
      "“Voyage receipts from Phaeacia” · busy",
    );
    const before = {
      retry: callsOf(context.args.onRetry).length,
      confirm: callsOf(context.args.onConfirm).length,
    };
    await userEvent.click(canvas.getByRole("button", { name: "Preview again" }));
    await expect(callsOf(context.args.onRetry).length).toBe(before.retry + 1);
    await expect(callsOf(context.args.onConfirm).length, "Preview again confirms nothing").toBe(
      before.confirm,
    );
    blurActive();
  },
});
export const PartialNarrow = Partial.extend({ ...narrow });

/** A refused preview or confirm: the host's reason, Try again and Cancel. */
export const Refused = meta.story({
  ...desktop,
  args: {
    state: "failed" as const,
    error: "A chat was marked since the preview. Preview again before you disconnect.",
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    await expect(within(drawn(context.canvasElement)).getByRole("alert").textContent).toBe(
      "A chat was marked since the preview. Preview again before you disconnect.",
    );
  },
});
export const RefusedNarrow = Refused.extend({ ...narrow });

/** The preview is loading. */
export const Loading = meta.story({
  ...desktop,
  args: { state: "loading" as const, preview: null },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    await expect(drawn(context.canvasElement).querySelector("[aria-busy='true']")).not.toBeNull();
  },
});
export const LoadingNarrow = Loading.extend({ ...narrow });
