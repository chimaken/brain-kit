import preview from "#.storybook/preview";
import { useRef, useState } from "react";
import { expect, fn, userEvent, waitFor } from "storybook/test";

import { Disclosure } from "../../src/blocks/Disclosure.js";
import {
  ChatPolicyPanel,
  PolicyDisc,
  chatPolicyName,
  type ChatPolicyState,
} from "../../src/chrome/ChatPolicy.js";
import { ChatProfileGroup } from "../../src/chrome/ChatProfileGroup.js";
import { DiscButton, DiscRow } from "../../src/chrome/DiscButton.js";
import { Button } from "../../src/primitives/Button.js";
import { TextButton } from "../../src/primitives/TextButton.js";
import { stage } from "../_stage.js";

/**
 * The chat policy disc and panel (D59). Example content is the Odysseus
 * world on its pinned 2026-07-12: two pages fetched for the raft's sailing
 * notice wait for review.
 */
const meta = preview.meta({
  title: "Chrome/ChatPolicy",
  component: PolicyDisc,
  decorators: [stage],
  args: { state: "normal" as ChatPolicyState, expanded: false, onClick: fn() },
});

const rect = (el: Element) => el.getBoundingClientRect();
const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** S1–S6, in the record's order. S6 is Strict over S4. */
const STATES: { code: string; state: ChatPolicyState; count?: number; strict?: boolean }[] = [
  { code: "S1", state: "normal" },
  { code: "S2", state: "review", count: 2 },
  { code: "S3", state: "recording" },
  { code: "S4", state: "restricted", count: 2 },
  { code: "S5", state: "unknown" },
  { code: "S6", state: "restricted", count: 120, strict: true },
];

function StateGrid() {
  return (
    <div
      data-motion="reduce"
      style={{
        display: "grid",
        gridTemplateColumns: "28px 1fr",
        rowGap: 4,
        alignItems: "center",
        width: "100%",
      }}
    >
      {STATES.map((s) => (
        <div key={s.code} style={{ display: "contents" }}>
          <span
            style={{
              font: "500 9px/1.3 'JetBrains Mono',ui-monospace,monospace",
              color: "var(--bk-color-ink-mute)",
            }}
          >
            {s.code}
          </span>
          <span data-code={s.code}>
            <PolicyDisc
              state={s.state}
              count={s.count}
              strict={s.strict}
              expanded={false}
              onClick={fn()}
            />
          </span>
        </div>
      ))}
    </div>
  );
}

/** The glyph's drawing, which is what "a distinct shape" means here. */
const shape = (button: HTMLElement) => button.querySelector(".bk-disc-glyph svg")?.innerHTML ?? "";

async function assertStates(canvasElement: HTMLElement) {
  const buttons = STATES.map((s) =>
    canvasElement.querySelector<HTMLElement>(`[data-code="${s.code}"] button`)!,
  );
  const shapes = buttons.slice(0, 5).map(shape);
  await expect(new Set(shapes).size, "S1–S5 each draw a different glyph").toBe(5);
  await expect(
    buttons[5]!.querySelector(".bk-disc-pip svg"),
    "S6 adds the lock pip",
  ).not.toBeNull();
  for (const button of buttons.slice(0, 5))
    await expect(button.querySelector(".bk-disc-pip"), "no pip without Strict").toBeNull();
  await expect(buttons[0]).toHaveAccessibleName("Chat policy: normal policy");
  await expect(buttons[1]).toHaveAccessibleName("Chat policy: 2 inputs to review");
  await expect(buttons[2]).toHaveAccessibleName("Chat policy: recording input");
  await expect(buttons[3]).toHaveAccessibleName(
    "Chat policy: restricted for this chat, 2 inputs to review",
  );
  await expect(buttons[4]).toHaveAccessibleName("Chat policy: policy state unknown");
  await expect(buttons[5]).toHaveAccessibleName(
    "Chat policy: restricted for this chat, 120 inputs to review, Strict",
  );
  await expect(
    buttons[1]!.querySelector(".bk-disc-badge")?.textContent,
    "the count is printed at rest",
  ).toBe("2");
  await expect(buttons[5]!.querySelector(".bk-disc-badge")?.textContent, "the badge caps").toBe(
    "99+",
  );
  await expect(
    buttons[0]!.querySelector(".bk-disc-badge"),
    "no badge with nothing to review",
  ).toBeNull();
  for (const button of buttons) {
    const box = rect(button);
    await expect(box.width, "44px target").toBeGreaterThanOrEqual(44);
    await expect(box.height, "44px target").toBe(44);
    await expect(rect(button.firstElementChild!).height, "32px paint").toBe(32);
    await expect(rect(button.firstElementChild!).left, "the paint sits at the box's start").toBe(
      box.left,
    );
  }
  await expect(
    getComputedStyle(buttons[4]!.firstElementChild!).borderTopStyle,
    "unknown has a dashed edge",
  ).toBe("dashed");
}

/** Every state at 320, with its code. */
export const States = meta.story({
  parameters: { stageWidth: 320 },
  render: () => <StateGrid />,
  play: async ({ canvasElement }) => assertStates(canvasElement),
});
export const States390 = States.extend({ parameters: { stageWidth: 390 } });
export const States900 = States.extend({ parameters: { stageWidth: 900 } });

/** Recording pulses under normal motion. */
export const RecordingPulse = meta.story({
  args: { state: "recording" },
  play: async ({ canvas }) => {
    const paint = canvas.getByRole("button").firstElementChild!;
    const pulses = paint.getAnimations().filter((a) => a instanceof CSSAnimation);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      await expect(pulses, "reduced motion: no pulse").toHaveLength(0);
    } else {
      await expect(pulses.length, "the recording ring pulses").toBeGreaterThan(0);
    }
  },
});

/** Under reduced motion the recording ring is static. */
export const RecordingReducedMotion = meta.story({
  args: { state: "recording" },
  render: (args) => (
    <div data-motion="reduce">
      <PolicyDisc {...args} />
    </div>
  ),
  play: async ({ canvas }) => {
    const paint = canvas.getByRole("button").firstElementChild!;
    await expect(getComputedStyle(paint).animationName, "no animation under reduced motion").toBe(
      "none",
    );
    await expect(getComputedStyle(paint).boxShadow, "the pending ring stays, static").toMatch(
      /0px 0px 0px 2px/,
    );
    // Only the pulse is an animation; a theme switch may still run the paint's colour transitions.
    await expect(
      paint.getAnimations().filter((a) => a instanceof CSSAnimation),
      "no pulse runs",
    ).toHaveLength(0);
  },
});

/**
 * The transcript's top band at 320: the policy disc top-left, Search and New
 * chat top-right. Focus expands "Chat policy" rightward; it never covers the
 * right-hand discs, and both halves share one vertical band.
 */
export const TopBand = meta.story({
  parameters: { stageWidth: 320 },
  args: { state: "restricted", count: 2 },
  render: (args) => (
    <div
      style={{
        position: "relative",
        width: 320,
        height: 120,
        background: "var(--bk-color-canvas)",
      }}
    >
      <PolicyDisc {...args} style={{ position: "absolute", left: 16, top: 10 }} />
      <DiscRow label="Chat actions" style={{ position: "absolute", right: 16, top: 10 }}>
        <DiscButton
          name="Search the brain"
          icon="search"
          tone="mute"
          label="Search"
          onClick={fn()}
        />
        <DiscButton name="New chat" icon="compose" tone="ink" label="New chat" onClick={fn()} />
      </DiscRow>
    </div>
  ),
  play: async ({ canvas }) => {
    const policy = canvas.getByRole("button", { name: /^Chat policy/ });
    const search = canvas.getByRole("button", { name: "Search the brain" });
    const newChat = canvas.getByRole("button", { name: "New chat" });
    await expect(rect(policy).top, "one vertical band").toBe(rect(newChat).top);
    await expect(rect(policy).height).toBe(rect(newChat).height);
    const before = rect(policy);
    await userEvent.tab();
    await expect(policy).toHaveFocus();
    await Promise.all(
      policy.getAnimations({ subtree: true }).map((animation) => animation.finished),
    );
    const after = rect(policy);
    const label = policy.querySelector(".bk-disc-label")!;
    await expect(rect(label).width, "the act's name is printed").toBeGreaterThan(40);
    await expect(label.textContent, "the label names the act, never the state").toBe("Chat policy");
    await expect(after.left, "it grows rightward").toBe(before.left);
    await expect(after.width).toBeGreaterThan(before.width + 40);
    await expect(intersects(after, rect(search)), "never covers Search").toBe(false);
    await expect(intersects(after, rect(newChat)), "never covers New chat").toBe(false);
  },
});

const reviewRows = [
  { id: "a", tool: "Web fetch", what: "Sailing notice, Ogygia harbour board", when: "06:12" },
  { id: "b", tool: "Web search", what: "Winds east of Ogygia, 12 July", when: "06:31" },
];

/** A stand-in for the consumer's queue: the kit only draws the slot. */
function ReviewQueue() {
  return (
    <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {reviewRows.map((row) => (
        <li
          key={row.id}
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto",
            gap: 6,
            alignItems: "center",
            padding: "4px 8px",
          }}
        >
          <span
            style={{
              font: "400 12px/1.5 'Plus Jakarta Sans',system-ui,sans-serif",
              color: "var(--bk-color-ink)",
              overflowWrap: "anywhere",
            }}
          >
            {row.what}
            <span
              style={{
                display: "block",
                font: "400 10.5px/1.4 'JetBrains Mono',ui-monospace,monospace",
                color: "var(--bk-color-ink-mute)",
              }}
            >
              {row.tool} · {row.when}
            </span>
          </span>
          <span style={{ display: "flex", gap: 8, flex: "none" }}>
            <TextButton
              label="Accept"
              tone="link"
              ariaLabel={`Accept ${row.what}`}
              onClick={fn()}
            />
            <TextButton
              label="Show in chat"
              tone="meta"
              ariaLabel={`Show ${row.what} in chat`}
              onClick={fn()}
            />
          </span>
        </li>
      ))}
    </ol>
  );
}

const chatFacts = {
  profile: "governed" as const,
  limits: [
    { name: "Spend per turn", value: "0.40 USD", onHit: "asks you first" },
    { name: "Outward actions", value: "ask first while restricted" },
  ],
  onProfile: fn(),
};

function Panel({
  phone,
  state = "restricted",
  count = 2,
  strict,
}: {
  phone: boolean;
  state?: ChatPolicyState;
  count?: number;
  strict?: boolean;
}) {
  const disc = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const restricted = state === "restricted";
  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: phone ? 640 : 560,
        background: "var(--bk-color-canvas)",
      }}
    >
      <PolicyDisc
        ref={disc}
        state={state}
        count={count}
        strict={strict}
        expanded={open}
        controls="policy-panel"
        onClick={() => setOpen((v) => !v)}
        style={{ position: "absolute", left: 16, top: 10 }}
      />
      <p
        data-outside=""
        style={{
          position: "absolute",
          right: 16,
          bottom: 16,
          margin: 0,
          font: "400 12px/1.5 'Plus Jakarta Sans',system-ui,sans-serif",
          color: "var(--bk-color-ink-dim)",
        }}
      >
        Transcript
      </p>
      <ChatPolicyPanel
        id="policy-panel"
        open={open}
        phone={phone}
        anchor={disc}
        state={state}
        count={count}
        strict={strict}
        reason={
          restricted
            ? "The recording of one fetched page could not be completed, so accepting cannot restore normal."
            : "Two fetched pages are in the model's context and not yet reviewed."
        }
        effects={
          restricted || state === "review" ? (
            <ul
              style={{
                margin: 0,
                padding: "0 8px 0 26px",
                font: "400 12px/1.5 'Plus Jakarta Sans',system-ui,sans-serif",
                color: "var(--bk-color-ink)",
              }}
            >
              <li>
                Recognised outward actions (visible git pushes, GitHub writes, outward tools, and
                curl or wget sends) ask you first, even ones your policy allows; in a voice turn
                they are refused.
              </li>
              <li>Changes to skills, instructions or memory are flagged in the journal.</li>
              <li>
                Web access is limited to the untrusted allow-list, sites this chat already
                contacted, sources you allow sending to while restricted, connections you approve
                when asked, hosts named by a read the extraction check approved, and the host's own
                model-provider relays.
              </li>
            </ul>
          ) : undefined
        }
        review={<ReviewQueue />}
        accepted={
          <div style={{ padding: "0 8px" }}>
            <Disclosure label="3 accepted · 1 from a trusted source · 2 by you">
              <p style={{ margin: 0 }}>
                Crew ledger, Ithaca muster roll · accepted by you at 05:58
              </p>
            </Disclosure>
          </div>
        }
        chat={<ChatProfileGroup chat={{ ...chatFacts, profile: strict ? "strict" : "governed" }} />}
        footer={
          <>
            {restricted ? (
              <Button label="Start a new chat" tone="primary" size="sm" onClick={fn()} />
            ) : null}
            <TextButton label="Manage trusted sources" tone="link" onClick={fn()} />
            <div style={{ flexBasis: "100%" }}>
              <Disclosure label="What the record covers">
                <p style={{ margin: 0 }}>
                  Coverage describes the host's supported detectors. It does not verify content
                  safety.
                </p>
              </Disclosure>
            </div>
          </>
        }
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

const panelOf = (root: HTMLElement) =>
  root.ownerDocument.querySelector<HTMLElement>("[data-policy-panel]");

async function assertPanel(canvasElement: HTMLElement, variant: "sheet" | "popover") {
  const disc = canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!;
  await userEvent.click(disc);
  await waitFor(() =>
    expect(panelOf(canvasElement)?.dataset.policyPanel, `opens as a ${variant}`).toBe(variant),
  );
  await expect(disc).toHaveAttribute("aria-expanded", "true");
  const panel = panelOf(canvasElement)!;
  await expect(panel).toHaveAccessibleName(/^Restricted for this chat/);
  await waitFor(() =>
    expect(
      panel.ownerDocument.activeElement?.hasAttribute("data-policy-heading"),
      "focus moves to the title",
    ).toBe(true),
  );
  const slots = [...panel.querySelectorAll<HTMLElement>("[data-policy-slot]")].map(
    (el) => el.dataset.policySlot,
  );
  await expect(slots, "P2–P6 in order").toEqual([
    "effects",
    "review",
    "accepted",
    "chat",
    "footer",
  ]);
  await expect(
    panel
      .querySelector("[data-policy-header]")!
      .compareDocumentPosition(panel.querySelector("[data-policy-slot]")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    "P1 first",
  ).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(panelOf(canvasElement), "Escape closes it").toBeNull());
  await waitFor(() => expect(disc, "focus returns to the disc").toHaveFocus());
  await userEvent.click(disc);
  await waitFor(() => expect(panelOf(canvasElement)).not.toBeNull());
  if (variant === "popover") {
    await userEvent.click(canvasElement.querySelector<HTMLElement>("[data-outside]")!);
  } else {
    const scrim = canvasElement.ownerDocument.querySelector<HTMLElement>(
      "[data-policy-panel] .bk-overlay-scrim",
    )!;
    scrim.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  }
  await waitFor(() => expect(panelOf(canvasElement), "an outside press closes it").toBeNull());
  await waitFor(() => expect(disc, "focus returns to the disc").toHaveFocus());
}

/** Below 480px the panel is a bottom sheet. */
export const PanelSheet = meta.story({
  parameters: { stageWidth: 320 },
  render: () => <Panel phone />,
  play: async ({ canvasElement }) => assertPanel(canvasElement, "sheet"),
});
export const PanelSheet390 = PanelSheet.extend({ parameters: { stageWidth: 390 } });

/** From 480px it is a popover hanging from the disc. */
export const PanelPopover = meta.story({
  parameters: { stageWidth: 900 },
  render: () => <Panel phone={false} />,
  play: async ({ canvasElement }) => {
    await assertPanel(canvasElement, "popover");
    const disc = canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!;
    await userEvent.click(disc);
    await waitFor(() => expect(panelOf(canvasElement)).not.toBeNull());
    const panel = panelOf(canvasElement)!;
    await waitFor(() =>
      expect(rect(panel).top, "it hangs below the disc").toBeGreaterThanOrEqual(rect(disc).bottom),
    );
    await expect(Math.round(rect(panel).left), "aligned with the disc").toBe(
      Math.round(rect(disc).left),
    );
  },
});

/** The panel open, for review and the visual baseline: S2, Governed. */
export const PanelOpen = meta.story({
  parameters: { stageWidth: 900 },
  render: () => <Panel phone={false} state="review" />,
  play: async ({ canvasElement }) => {
    await userEvent.click(
      canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!,
    );
    await waitFor(() => expect(panelOf(canvasElement)).not.toBeNull());
    // Inputs waiting for review restrict the chat, so P2 is drawn in S2 too.
    await expect(
      panelOf(canvasElement)!.querySelector("[data-policy-slot='effects']"),
      "S2 is restricted",
    ).not.toBeNull();
  },
});
export const PanelOpenSheet = PanelOpen.extend({
  parameters: { stageWidth: 390 },
  render: () => <Panel phone state="review" />,
});

/** The accessible name helper, as a consumer would use it in a live region. */
export const NameHelper = meta.story({
  play: async () => {
    await expect(chatPolicyName("review", { count: 1 })).toBe("Chat policy: 1 input to review");
    await expect(chatPolicyName("normal", { strict: true })).toBe(
      "Chat policy: normal policy, Strict",
    );
  },
});
