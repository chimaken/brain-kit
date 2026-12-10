import preview from "#.storybook/preview";
import { expect, fn, userEvent, within } from "storybook/test";

import * as fx from "../../fixtures/google-settings.js";
import {
  GoogleApprovalList,
  GoogleDisconnectFlow,
  GooglePolicyControls,
  GoogleSettingsSection,
  GoogleTrainingConfirmations,
} from "../../src/index.js";
import { column, desktop, narrow, oneAccount } from "./_google.js";
import {
  blurActive,
  callsOf,
  controlNames,
  drawn,
  holdsTogether,
  unanswered,
} from "./_google-settings.js";

/**
 * Settings › Google (#4218): the account and what its grant allows, Google's
 * MCP endpoints, the restricted state after a revocation, and the section
 * assembled with the policy controls, the remembered approvals (#4212's list,
 * unchanged) and the training confirmations. Every story is drawn at the
 * 680px desktop column and, as `…Narrow`, at 320px.
 */
const meta = preview.meta({
  title: "Google/Settings/Section",
  component: GoogleSettingsSection,
  decorators: [column],
  args: {
    state: "ready" as const,
    account: fx.connected(),
    endpoints: fx.answering(),
    onCheckEndpoints: fn(),
    onOpenDisconnect: fn(),
  },
});

const section = (canvasElement: HTMLElement) => within(drawn(canvasElement));

/** The whole section: account, endpoints, policy, remembered approvals and confirmations. */
export const Assembled = meta.story({
  ...desktop,
  args: {
    children: (
      <>
        <GooglePolicyControls
          policy={fx.policy()}
          checkSendTo={fx.checkSendTo}
          checkHiddenLabel={fx.checkHiddenLabel}
          onPropose={unanswered()}
        />
        <GoogleApprovalList state="ready" accounts={oneAccount()} onRevoke={fn(async () => {})} />
        <GoogleTrainingConfirmations
          state="ready"
          confirmations={fx.confirmations()}
          onWithdraw={unanswered()}
          voice={{ account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }}
          onGiveVoice={unanswered()}
        />
      </>
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 27 });
    const canvas = section(context.canvasElement);
    // The section is the drawn root itself, so it is found from the canvas: `within` searches only below its node.
    await expect(within(context.canvasElement).getByRole("region", { name: "Google" })).toBe(
      drawn(context.canvasElement),
    );
    // The outline a screen reader walks: the section, then each part one level down.
    await expect(
      canvas
        .getAllByRole("heading")
        .map((h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`)
        .slice(0, 5),
    ).toEqual([
      "2 Google",
      "3 Google's MCP endpoints",
      "3 What Brain may do in Gmail",
      "3 Remembered Gmail approvals",
      "3 Doesn't train on your data",
    ]);
    await expect(canvas.getByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` })).toBeTruthy();
  },
});
export const AssembledNarrow = Assembled.extend({ ...narrow });

/** Connected, able to change mail as the policy allows; the endpoint answers. */
export const Connected = meta.story({
  ...desktop,
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-account-email]")!.textContent).toBe(fx.ODYSSEUS);
    await expect(root.querySelector("[data-google-account-connected]")!.textContent).toBe(
      "Connected Mon 6 Jul",
    );
    await expect(
      [...root.querySelectorAll("[data-google-scope]")].map((li) =>
        li.getAttribute("data-google-scope"),
      ),
    ).toEqual(["granted", "granted", "granted", "granted"]);
    await expect(
      root.querySelector("[data-google-write]")!.textContent,
      "the line names the grant, not what is allowed",
    ).toBe("Write permission granted. Brain uses it only for the changes your policy allows.");
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Answering · checked 18:02",
    );
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(
      section(context.canvasElement).getByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` }),
    );
    await expect(
      callsOf(context.args.onOpenDisconnect).length,
      "Disconnect… only opens the flow",
    ).toBe(before + 1);
    blurActive();
  },
});
export const ConnectedNarrow = Connected.extend({ ...narrow });

/** Read-only grant under a policy that allows changes: the missing scope and the command to fix it. */
export const ReadOnlyGrant = meta.story({
  ...desktop,
  args: { account: fx.readOnly() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-scope='missing'] [data-google-scope-status]")!.textContent,
    ).toBe("Not granted · your policy needs it");
    await expect(root.querySelector("[data-google-write='read_only']")!.textContent).toContain(
      "brain google connect --write",
    );
  },
});
export const ReadOnlyGrantNarrow = ReadOnlyGrant.extend({ ...narrow });

/** A write grant the policy doesn't use: granted beyond what the policy needs. */
export const BroaderGrant = meta.story({
  ...desktop,
  args: { account: fx.broader() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-scope='broader'] [data-google-scope-status]")!.textContent,
    ).toBe("Granted · your policy doesn't use it");
    await expect(root.querySelector("[data-google-write]")!.textContent).toBe(
      "Write permission granted. Your policy allows no changes, so Brain doesn't use it.",
    );
  },
});
export const BroaderGrantNarrow = BroaderGrant.extend({ ...narrow });

/**
 * Google revoked access: the cause and date, no Google call runs, and the
 * section offers only the purge. Its one control opens the purge; the
 * endpoints can't be checked, and the rest of the section (here, the policy
 * controls the host passed) is not drawn.
 */
export const Restricted = meta.story({
  ...desktop,
  args: {
    account: fx.restricted(),
    children: (
      <GooglePolicyControls
        policy={fx.policy()}
        checkSendTo={fx.checkSendTo}
        checkHiddenLabel={fx.checkHiddenLabel}
        onPropose={unanswered()}
      />
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    await expect(
      controlNames(drawn(context.canvasElement)),
      "the purge is the one control: no Check again, no children",
    ).toEqual(["Purge and disconnect…"]);
    const canvas = section(context.canvasElement);
    await expect(canvas.getByText("Restricted")).toBeTruthy();
    const note = canvas.getByRole("note", { name: "Access revoked" });
    await expect(note.textContent).toContain("Google revoked Brain's access on Sat 11 Jul");
    await expect(note.textContent).toContain(
      "Google refused to renew Brain's access: it was revoked at Google.",
    );
    await expect(note.textContent).toContain("No Google call runs for this account.");
    await expect(
      canvas.queryByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` }),
      "the purge is the only way out offered",
    ).toBeNull();
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-write], [data-google-scopes]"),
      "a revoked grant's permissions are not claimed",
    ).toBeNull();
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(canvas.getByRole("button", { name: "Purge and disconnect…" }));
    await expect(
      callsOf(context.args.onOpenDisconnect).length,
      "it opens the flow, where the purge is confirmed",
    ).toBe(before + 1);
    blurActive();
  },
});
export const RestrictedNarrow = Restricted.extend({ ...narrow });

/** The kept record can't be read, and this restriction lives only in memory. Still only the purge. */
export const RestrictedUnreadable = meta.story({
  ...desktop,
  args: { account: fx.restrictedUnreadable() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(controlNames(root), "the purge is the one control").toEqual([
      "Purge and disconnect…",
    ]);
    await expect(root.querySelector("[data-google-restricted-cause]")!.textContent).toBe(
      "Brain kept a record that Google revoked its access, and can't read that record now.",
    );
    await expect(root.querySelector("[data-google-restricted-unkept]")).not.toBeNull();
  },
});
export const RestrictedUnreadableNarrow = RestrictedUnreadable.extend({ ...narrow });

/** Restricted, with the purge open in the section's place: the open flow is the one thing drawn after the account. */
export const PurgeOpen = meta.story({
  ...desktop,
  args: {
    account: fx.restricted(),
    disconnect: (
      <GoogleDisconnectFlow
        state="preview"
        preview={fx.revokedPreview()}
        onConfirm={unanswered()}
        onCancel={fn()}
      />
    ),
  },
  play: async (context) => {
    // The purge, and the flow's three Keep switches, Continue and Cancel.
    await holdsTogether(context, { controls: 6 });
    const canvas = section(context.canvasElement);
    await expect(
      canvas.getByRole("heading", { name: `Purge ${fx.ODYSSEUS}'s Google data?` }),
    ).toBeTruthy();
    await expect(
      canvas.queryByRole("button", { name: "Check again" }),
      "no endpoint check while restricted",
    ).toBeNull();
  },
});
export const PurgeOpenNarrow = PurgeOpen.extend({ ...narrow });

/** Unavailable for another reason: the host's own detail and its reason code. */
export const Unavailable = meta.story({
  ...desktop,
  args: { account: fx.unavailable(), endpoints: fx.unchecked() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-unavailable='token_key_mismatch']")!.textContent,
    ).toContain("BRAIN_UI_GOOGLE_TOKEN_KEY");
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Not checked yet",
    );
  },
});
export const UnavailableNarrow = Unavailable.extend({ ...narrow });

/** No account is connected: how to connect one, and no endpoint in use. */
export const NotConnected = meta.story({
  ...desktop,
  args: { account: fx.notConnected(), endpoints: [] },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    const canvas = section(context.canvasElement);
    await expect(canvas.getByText("Not connected")).toBeTruthy();
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-account-card='none']")!.textContent,
    ).toContain("brain google connect");
  },
});
export const NotConnectedNarrow = NotConnected.extend({ ...narrow });

/** The endpoint didn't answer, and a check is on its way: Checking…, pressed once. */
export const EndpointDown = meta.story({
  ...desktop,
  args: { endpoints: fx.notAnswering(), checking: true },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const canvas = section(context.canvasElement);
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-endpoint-state]")!.textContent,
    ).toBe("Not answering · checked 18:02");
    const checking = canvas.getByRole("button", { name: "Checking…" });
    await expect(checking).toHaveAttribute("aria-disabled", "true");
    const before = callsOf(context.args.onCheckEndpoints).length;
    await userEvent.click(checking);
    await expect(
      callsOf(context.args.onCheckEndpoints).length,
      "a check in flight is not asked again",
    ).toBe(before);
    blurActive();
  },
});
export const EndpointDownNarrow = EndpointDown.extend({ ...narrow });

/** The endpoint refused the check's request (#4218 wiring): told apart from one that didn't answer. */
export const EndpointRefused = meta.story({
  ...desktop,
  args: { endpoints: fx.refusedEndpoint() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-endpoint]")).toHaveAttribute(
      "data-google-endpoint",
      "refused",
    );
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Refused Brain's request · checked 18:02",
    );
    await expect(
      section(context.canvasElement).getByRole("button", { name: "Check again" }),
    ).toBeTruthy();
  },
});
export const EndpointRefusedNarrow = EndpointRefused.extend({ ...narrow });

/** Loading, and a read that failed. */
export const Loading = meta.story({
  ...desktop,
  args: { state: "loading" as const },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    await expect(drawn(context.canvasElement).querySelector("[aria-busy='true']")).not.toBeNull();
  },
});
export const LoadingNarrow = Loading.extend({ ...narrow });

export const Failed = meta.story({
  ...desktop,
  args: { state: "failed" as const, onRetry: fn() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    await expect(section(context.canvasElement).getByRole("alert").textContent).toBe(
      "Couldn't load Google settings. Nothing has changed.",
    );
  },
});
export const FailedNarrow = Failed.extend({ ...narrow });
