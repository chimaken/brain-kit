import preview from "#.storybook/preview";
import { expect, userEvent, within } from "storybook/test";

import * as fx from "../../fixtures/google-settings.js";
import { GooglePolicyControls } from "../../src/index.js";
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
 * Settings › Google: what Brain may do in Gmail (#4218). The three class
 * modes, the per-operation overrides, who Brain may send to and the hidden
 * labels. Every control only proposes: the checked mode and the listed
 * entries stay the host's until the owner approves the review. No story's
 * host answers a proposal, so once a story proposes, every control holds,
 * busy, as it does while a real host's request runs. Every story is drawn at
 * the 680px desktop column and, as `…Narrow`, at 320px.
 */
const meta = preview.meta({
  title: "Google/Settings/Policy controls",
  component: GooglePolicyControls,
  decorators: [column],
  args: {
    policy: fx.policy(),
    checkSendTo: fx.checkSendTo,
    checkHiddenLabel: fx.checkHiddenLabel,
    onPropose: unanswered(),
  },
});

const groupOf = (root: HTMLElement, effect: string) =>
  root.querySelector<HTMLElement>(`[data-google-class="${effect}"] [role="radiogroup"]`)!;
const checkedIn = (group: HTMLElement) =>
  within(group)
    .getAllByRole("radio")
    .filter((radio) => radio.getAttribute("aria-checked") === "true")
    .map((radio) => radio.textContent);
const last = (spy: unknown) => callsOf(spy).at(-1)?.[0];

/** The owner's policy at rest: reads allowed, changes ask, two overrides, three recipients, two hidden labels. */
export const Policy = meta.story({
  ...desktop,
  play: async (context) => {
    // Seven mode segments, Per operation, three Remove, two Unhide, two fields and two Add.
    await holdsTogether(context, { controls: 17 });
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    await expect(canvas.getByRole("heading", { name: "What Brain may do in Gmail" })).toBeTruthy();
    // Each class is a radio group named by its title and described by what falls in it.
    await expect(
      canvas.getByRole("radiogroup", { name: "Reading mail" }),
    ).toHaveAccessibleDescription(
      "Searching, reading and listing labels. A read has no card to ask with, so it is allowed or denied.",
    );
    await expect(checkedIn(groupOf(root, "read"))).toEqual(["Allow"]);
    await expect(checkedIn(groupOf(root, "reversible"))).toEqual(["Ask"]);
    await expect(checkedIn(groupOf(root, "irreversible"))).toEqual(["Ask"]);
    await expect(
      within(groupOf(root, "irreversible")).queryByRole("radio", { name: "Allow" }),
      "an irreversible change is never offered Allow",
    ).toBeNull();
    await expect(
      within(groupOf(root, "read")).queryByRole("radio", { name: "Ask" }),
      "a read is never offered Ask",
    ).toBeNull();
    await expect(
      canvas.getByRole("button", { name: "Per operation, 2 set" }).getAttribute("aria-expanded"),
    ).toBe("false");
    await expect(
      canvas.getAllByRole("button", { name: /^Remove / }).map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Remove self", "Remove *@ithaca.example", "Remove penelope@example.com"]);
    await expect(
      canvas.getAllByRole("button", { name: /^Unhide / }).map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Unhide Label_7", "Unhide Label_31"]);
    await expect(canvas.getByRole("textbox", { name: "Recipient to add" })).toBeTruthy();
    await expect(canvas.getByRole("textbox", { name: "Label id to hide" })).toBeTruthy();
  },
});
export const PolicyNarrow = Policy.extend({ ...narrow });

/**
 * The arrows only move focus; Space proposes the complete modes object, and
 * the host's mode stays checked. Until the proposal settles every control
 * holds, busy, with Proposing… under the modes, and a tap proposes nothing
 * more: one gesture, one proposal.
 */
export const ChooseMode = meta.story({
  ...desktop,
  play: async (context) => {
    await holdsTogether(context, { controls: 17 });
    const root = drawn(context.canvasElement);
    const reversible = groupOf(root, "reversible");
    const before = callsOf(context.args.onPropose).length;
    // Keyboard: one tab stop per group, on the checked mode; the arrows walk without proposing.
    const ask = within(reversible).getByRole("radio", { name: "Ask" });
    ask.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(document.activeElement).toBe(
      within(reversible).getByRole("radio", { name: "Allow" }),
    );
    await userEvent.keyboard("{ArrowRight}");
    await expect(document.activeElement, "→ wraps").toBe(
      within(reversible).getByRole("radio", { name: "Deny" }),
    );
    await expect(callsOf(context.args.onPropose).length, "walking proposes nothing").toBe(before);
    await userEvent.keyboard(" ");
    await expect(callsOf(context.args.onPropose).length).toBe(before + 1);
    await expect(
      last(context.args.onPropose),
      "Space proposes the focused mode: the complete modes object",
    ).toEqual({ modes: { read: "allow", reversible: "deny", irreversible: "ask" } });
    await expect(
      checkedIn(reversible),
      "the host's value stays checked until the owner approves",
    ).toEqual(["Ask"]);
    // Held while the proposal runs: every group unavailable, the controls busy, Proposing… under the modes, announced once.
    await expect(
      within(root)
        .getAllByRole("radiogroup")
        .map((group) => group.getAttribute("aria-disabled")),
      "every mode holds",
    ).toEqual(["true", "true", "true"]);
    await expect(within(root).getByRole("button", { name: "Remove self" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(
      root.querySelector("[data-google-policy-modes] [data-google-policy-proposing]")!.textContent,
      "Proposing… under the modes",
    ).toBe("Proposing…");
    await announces(root, "Proposing…");
    await userEvent.click(within(reversible).getByRole("radio", { name: "Allow" }));
    await expect(
      callsOf(context.args.onPropose).length,
      "nothing more until the proposal settles",
    ).toBe(before + 1);
    blurActive();
  },
});
export const ChooseModeNarrow = ChooseMode.extend({ ...narrow });

/** Per operation, unfolded: each operation offers Default and its class's modes; Default removes its override. */
export const Operations = meta.story({
  ...desktop,
  play: async (context) => {
    const root = drawn(context.canvasElement);
    const toggle = within(root).getByRole("button", { name: "Per operation, 2 set" });
    await userEvent.click(toggle);
    await expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The folded 17, and each operation's Default and its class's modes: 29 more.
    await holdsTogether(context, { controls: 46 });
    const rows = [...root.querySelectorAll<HTMLElement>("[data-google-operation]")];
    await expect(rows.map((row) => row.getAttribute("data-google-operation"))).toEqual([
      "gmail.search",
      "gmail.thread.get",
      "gmail.message.get",
      "gmail.draft.get",
      "gmail.labels.list",
      "gmail.modify",
      "gmail.trash",
      "gmail.draft.save",
      "gmail.draft.send",
    ]);
    const trash = within(root.querySelector<HTMLElement>("[data-google-operation='gmail.trash']")!);
    await expect(trash.getByRole("radiogroup", { name: "Trash" })).toHaveAccessibleDescription(
      "Now: Deny, set here",
    );
    await userEvent.click(trash.getByRole("radio", { name: "Default: Ask, as its class" }));
    await expect(last(context.args.onPropose), "the complete map, without trash").toEqual({
      operations: { "gmail.modify": "allow" },
    });
    blurActive();
  },
});
export const OperationsNarrow = Operations.extend({ ...narrow });

/** Enter in the field adds: the whole new list, trimmed. */
export const AddByEnter = meta.story({
  ...desktop,
  play: async (context) => {
    await holdsTogether(context, { controls: 17 });
    const field = within(drawn(context.canvasElement)).getByRole("textbox", {
      name: "Recipient to add",
    });
    await userEvent.type(field, " telemachus@example.com {Enter}");
    await expect(last(context.args.onPropose)).toEqual({
      send_to: ["self", "*@ithaca.example", "penelope@example.com", "telemachus@example.com"],
    });
    await expect(
      (field as HTMLInputElement).value,
      "what was typed stays until the host's list holds it",
    ).toBe(" telemachus@example.com ");
    blurActive();
  },
});
export const AddByEnterNarrow = AddByEnter.extend({ ...narrow });

/** A refused entry: the field says why beside it, keeps the text and focus, and nothing is proposed. Typing again clears it. */
export const RefusedInPlace = meta.story({
  ...desktop,
  play: async (context) => {
    const root = drawn(context.canvasElement);
    const field = within(root).getByRole("textbox", {
      name: "Recipient to add",
    }) as HTMLInputElement;
    const before = callsOf(context.args.onPropose).length;
    await userEvent.type(field, "Telemachus <telemachus@example.com>");
    await userEvent.click(within(root).getByRole("button", { name: "Add recipient" }));
    await holdsTogether(context, { controls: 17 });
    await expect(callsOf(context.args.onPropose).length, "nothing is proposed").toBe(before);
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAccessibleDescription(
      "Use self, *@domain for exactly one domain, or one plain address.",
    );
    await expect(document.activeElement, "focus is back in the field").toBe(field);
    await expect(field.value).toBe("Telemachus <telemachus@example.com>");
    await expect(within(root).getByRole("alert").textContent).toBe(
      "Use self, *@domain for exactly one domain, or one plain address.",
    );
    await userEvent.type(field, "x");
    await expect(field.getAttribute("aria-invalid"), "typing clears the refusal").toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "Telemachus <telemachus@example.com>");
    await userEvent.click(within(root).getByRole("button", { name: "Add recipient" }));
    blurActive();
  },
});
export const RefusedInPlaceNarrow = RefusedInPlace.extend({ ...narrow });

/** A proposal awaits review: the review sits under its key, and every control holds still. */
export const Pending = meta.story({
  ...desktop,
  args: {
    pending: "send_to",
    review: (
      <div
        style={{
          padding: 10,
          border: "1px dashed currentColor",
          borderRadius: 8,
          font: "500 12px/1.4 'Plus Jakarta Sans',sans-serif",
        }}
        data-story-review=""
      >
        The container's policy review goes here.
      </div>
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 17 });
    const root = drawn(context.canvasElement);
    const pending = root.querySelector<HTMLElement>("[data-google-policy-pending='send_to']")!;
    await expect(within(pending).getByRole("status").textContent).toBe(
      "Proposed. Nothing changes until you approve it.",
    );
    await expect(
      pending.querySelector("[data-story-review]"),
      "the review is under the recipients",
    ).not.toBeNull();
    const before = callsOf(context.args.onPropose).length;
    await userEvent.click(
      within(groupOf(root, "reversible")).getByRole("radio", { name: "Allow" }),
    );
    await userEvent.click(within(root).getByRole("button", { name: "Remove self" }));
    await userEvent.click(within(root).getByRole("button", { name: "Unhide Label_7" }));
    await expect(
      callsOf(context.args.onPropose).length,
      "nothing proposes while one awaits review",
    ).toBe(before);
    await expect(within(root).getByRole("button", { name: "Remove self" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    blurActive();
  },
});
export const PendingNarrow = Pending.extend({ ...narrow });

/** The policy file has errors: everything is read-only and says why. */
export const ReadOnly = meta.story({
  ...desktop,
  args: {
    editable: false,
    readOnlyReason:
      "Your policy file has errors, so nothing can be proposed. Fix it in the policy file first.",
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 17 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-policy-readonly]")!.textContent).toContain(
      "Your policy file has errors",
    );
    const before = callsOf(context.args.onPropose).length;
    await userEvent.click(within(groupOf(root, "read")).getByRole("radio", { name: "Deny" }));
    await expect(callsOf(context.args.onPropose).length).toBe(before);
    blurActive();
  },
});
export const ReadOnlyNarrow = ReadOnly.extend({ ...narrow });

/** The defaults: nobody to send to, nothing hidden. */
export const Defaults = meta.story({
  ...desktop,
  args: { policy: fx.defaultPolicy() },
  play: async (context) => {
    // Seven mode segments, Per operation, two fields and two Add: no entry yet.
    await holdsTogether(context, { controls: 12 });
    const root = drawn(context.canvasElement);
    await expect(root.textContent).toContain("Nobody yet, so Brain can't send mail.");
    await expect(root.textContent).toContain("No label is hidden.");
    await expect(
      within(root).getByRole("button", { name: "Per operation, none set" }),
    ).toBeTruthy();
  },
});
export const DefaultsNarrow = Defaults.extend({ ...narrow });

/** Long recipients with no break opportunity wrap inside their rows. */
export const LongEntries = meta.story({
  ...desktop,
  args: { policy: fx.longEntries() },
  play: async (context) => {
    await holdsTogether(context, { controls: 17 });
    const entries = [
      ...drawn(context.canvasElement).querySelectorAll<HTMLElement>(
        "[data-google-entries='send_to'] [data-google-title]",
      ),
    ];
    const longest = entries.at(-1)!;
    await expect(
      longest.getClientRects().length > 1 || longest.getBoundingClientRect().height > 20,
      "the long address wraps",
    ).toBe(true);
  },
});
export const LongEntriesNarrow = LongEntries.extend({ ...narrow });
