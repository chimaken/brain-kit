// Render smoke tests for approval cards and decisions, run lanes, the orbit and permission mirrors: mount the components in happy-dom and
// assert the DOM they produce. Fixtures are minimal and keyless; nothing here
// touches the network. Shared setup: ./smoke-harness.tsx.
//
// The DOM module import MUST stay first: it registers the happy-dom globals
// before the component module bodies run (./dom.ts explains why, and why
// `screen` must not be used).
import { registerSmokeApprovalsDom, unregisterSmokeApprovalsDom } from "./smoke-approvals-dom.js";
registerSmokeApprovalsDom();

import {
  installSmokeHarness,
  PageSocket,
  activityDetail,
  flushPromises,
  installActivityFetch,
  render,
  useChatStore,
} from "./smoke-harness.js";
import { describe, expect, test } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import type { ActivityRunDetail } from "@schlessera/brain-ui-sdk/protocol";
import { RunDetail } from "../../src/components/activity/activity-run-detail.js";
import { SpanEventBlock } from "../../src/components/activity/span-bits.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import type { ToolCall } from "../../src/stores/chat-store.js";
import { ApprovalCard, approvalOutcome } from "../../src/components/activity/approval-card.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { activeChat } from "../../src/stores/chat-store.js";
import { timedSpans as recordedTimedSpans } from "../lane-fixtures.js";
import { recordedLanes as actualRecordedLanes } from "../../src/components/activity/run-lanes.js";
import { laneStart as recordedLaneStart } from "../lane-fixtures.js";
import { parallelSpans as realParallelSpans } from "../orbit-fixtures.js";
import { orbitAgent as mapRecordedOrbitAgent } from "../../src/components/activity/run-orbit.js";
import { SubagentView as PermissionSubagentView } from "../../src/components/chat/subagent-view.js";
import { replyToToolApproval } from "../../src/lib/tool-approval.js";
import type { ClientMessage as PermissionReply } from "@schlessera/brain-ui-sdk/protocol";
import type { SafetyHistoryProjection } from "@schlessera/brain-ui-sdk/protocol";
import { googleApproval } from "../fixtures/google-approval.js";

installSmokeHarness(unregisterSmokeApprovalsDom);

/* ── #147: a card never offers a grant the host will not keep ───────────── */

describe("approval cards follow rememberability (#147)", () => {
  function card(extra: Partial<ToolCall>): ToolCall {
    return {
      id: "t1",
      name: "mcp_proxy_tool",
      input: {},
      inputJson: "{}",
      status: "pending_approval",
      ...extra,
    } as ToolCall;
  }
  // The three states a card can be in. Only the first may offer the button.
  const OFFERED = card({ approvalKind: "tool" });
  const UNKEPT = card({ approvalKind: "tool", approvalRememberable: false });
  const COMMAND = card({ name: "Bash", approvalKind: "command" });

  test("the transcript card drops Always allow when the host will not keep it", () => {
    for (const [tool, offered] of [
      [OFFERED, true],
      [UNKEPT, false],
      [COMMAND, false],
    ] as const) {
      const view = render(<ToolCallTimeline toolCalls={[tool]} onApproval={() => {}} />);
      expect(view.queryByRole("button", { name: /^Always allow/ }) !== null).toBe(offered);
      // Allow and Deny are never what this changes.
      expect(view.getByRole("button", { name: /^Allow/ })).toBeTruthy();
      expect(view.getByRole("button", { name: /^Deny/ })).toBeTruthy();
      view.unmount();
    }
  });

  test("the Actions card drops Always allow when the host will not keep it", () => {
    for (const [tool, offered] of [
      [OFFERED, true],
      [UNKEPT, false],
      [COMMAND, false],
    ] as const) {
      const view = render(
        <ApprovalCard tool={tool} origin="this conversation" keys onDecide={() => {}} />,
      );
      expect(view.queryByRole("button", { name: /Always allow/ }) !== null).toBe(offered);
      expect(view.getByRole("button", { name: /^Allow/ })).toBeTruthy();
      view.unmount();
    }
  });

  test("an always the card could not offer is neither printed nor sent", () => {
    // The button is gone, so this is the guard behind it: whatever reaches
    // the decision, the receipt and the frame follow the card.
    for (const tool of [UNKEPT, COMMAND, undefined]) {
      const { receipt, frame } = approvalOutcome(tool, "t1", true, true);
      expect(receipt.text).toBe("Allowed");
      expect(receipt.effect).toBe("tool_approval");
      expect(frame).toEqual({ type: "tool_approval", toolUseId: "t1", channel: "card" });
    }
    const kept = approvalOutcome(OFFERED, "t1", true, true);
    expect(kept.receipt).toEqual({
      text: "Always allowed",
      target: "mcp_proxy_tool",
      effect: "write_policy",
    });
    expect(kept.frame).toEqual({
      type: "tool_approval",
      toolUseId: "t1",
      always: true,
      channel: "card",
    });
    expect(approvalOutcome(OFFERED, "t1", false, true).frame).toEqual({
      type: "tool_denial",
      toolUseId: "t1",
      message: "Denied by user",
      channel: "card",
    });
  });

  /**
   * Driven from the wire: the frame the host sends, through the socket
   * handler and the store, to the Actions page and the receipt it prints.
   */
  async function actionsFrom(
    frame: Record<string, unknown>,
    before: Record<string, unknown>[] = [],
    options: { openRun?: boolean } = {},
  ) {
    if (options.openRun) {
      history.replaceState(null, "", "#/activity/run-evidence");
    }
    installActivityFetch(
      options.openRun
        ? (url) =>
            url.includes("/activity/runs/run-evidence")
              ? Response.json(activityDetail("run-evidence", "Evidence"))
              : undefined
        : undefined,
    );
    globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({ storage: null });
    const release = root.connection.connect();
    let page: ReturnType<typeof render> | undefined;
    const done = () => {
      page?.unmount();
      release();
      root.dispose();
    };
    try {
      const socket = PageSocket.instances.at(-1)!;
      // Delivering it again is the re-delivery a reconnect produces.
      const card = () =>
        act(() =>
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: "t1",
            toolName: "mcp_proxy_tool",
            input: {},
            kind: "tool",
            ...frame,
          }),
        );
      act(() => {
        socket.open();
        socket.deliver({ type: "text_delta", text: "working" });
        root.connection.flushChatDeltas();
        for (const f of before) socket.deliver(f);
      });
      card();
      page = render(
        <BrainUiProvider root={root}>
          <ActivityPage />
        </BrainUiProvider>,
      );
      await act(flushPromises);
      const approvals = () =>
        socket.sent
          .map((f) => JSON.parse(f) as Record<string, unknown>)
          .filter((f) => f.type === "tool_approval" || f.type === "tool_denial");
      const tools = () =>
        activeChat(root.stores.chat.getState()).messages.flatMap((m) => m.toolCalls);
      return { page, approvals, done, card, tools, socket };
    } catch (error) {
      done();
      throw error;
    }
  }

  for (const [label, key, control, approved, always, receiptText] of [
    ["Allow with Enter", "Enter", /^Allow$/, true, false, "Allowed"],
    ["Deny with Space", " ", /^Deny$/, false, false, "Denied"],
    ["Always allow with Enter", "Enter", /^Always allow/, true, true, "Always allowed"],
    ["shortcut a on the card", "a", null, true, false, "Allowed"],
    ["shortcut d on a control", "d", /^Allow$/, false, false, "Denied"],
  ] as const) {
    test(`Actions ${label} retains focus after a refused send and advances after one accepted retry (#5289, #5365)`, async () => {
      const { page, approvals, done, tools, socket } = await actionsFrom({}, [], { openRun: true });
      try {
        act(() =>
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: "t2",
            toolName: "Write",
            input: {},
            kind: "tool",
          }),
        );
        const evidence = page.getByRole("complementary", { name: "Run evidence" });
        const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
        expect(cards).toHaveLength(2);
        const pressed = control ? page.getAllByRole("button", { name: control })[0]! : cards[0]!;
        pressed.id = "approval-choice";
        cards[1]!.id = "approval-next";
        pressed.focus();
        // Exercise the real kit Button's Enter/Space handler, or the card's
        // single-key handler. A closed socket refuses at the shared WS send.
        socket.readyState = 3;
        fireEvent.keyDown(pressed, { key });
        expect(
          document.activeElement?.id,
          "a refused Actions decision retains the original focus",
        ).toBe("approval-choice");
        expect(tools().find((tool) => tool.id === "t1")!.status).toBe("pending_approval");
        expect(approvals()).toEqual([]);
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(2);
        expect(pressed.isConnected).toBe(true);
        expect(pressed.getAttribute("aria-disabled")).not.toBe("true");
        // The open run's evidence rail mounts the receipt whenever setReceipt runs,
        // so a regression that sets it before the send guard fails here (#5365).
        expect(
          evidence.textContent,
          "a refused Actions decision sets no receipt in Run evidence",
        ).not.toContain("Last decision");
        expect(
          evidence.textContent,
          "a refused Actions decision prints no receipt text in Run evidence",
        ).not.toContain(receiptText);

        socket.readyState = 1;
        fireEvent.keyDown(pressed, { key });
        await act(flushPromises);
        expect(approvals()).toEqual([
          approved
            ? {
                type: "tool_approval",
                toolUseId: "t1",
                ...(always ? { always: true } : {}),
                channel: "card",
              }
            : { type: "tool_denial", toolUseId: "t1", message: "Denied by user", channel: "card" },
        ]);
        expect(tools().find((tool) => tool.id === "t1")!.status).toBe(
          approved ? "approved" : "denied",
        );
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(1);
        expect(
          document.activeElement?.id,
          "an accepted Actions decision advances to the next card",
        ).toBe("approval-next");
        expect(
          evidence.textContent,
          "an accepted Actions decision records its receipt in Run evidence",
        ).toContain("Last decision");
        expect(
          evidence.textContent,
          "an accepted Actions decision prints the expected receipt in Run evidence",
        ).toContain(receiptText);
      } finally {
        done();
      }
    });
  }

  for (const [kind, toolName, hasAlways, choices] of [
    [
      "command",
      "Bash",
      false,
      [
        ["Allow with Enter", "Enter", /^Allow$/, true, false, "Allowed"],
        ["Deny with Space", " ", /^Deny$/, false, false, "Denied"],
      ],
    ],
    [
      "policy",
      "update_governance",
      false,
      [
        ["Allow with Enter", "Enter", /^Allow$/, true, false, "Allowed"],
        ["Deny with Space", " ", /^Deny$/, false, false, "Denied"],
      ],
    ],
    [
      "actor",
      "actor_action",
      true,
      [
        ["Allow with Enter", "Enter", /^Allow$/, true, false, "Allowed"],
        ["Always allow with Enter", "Enter", /^Always allow/, true, true, "Always allowed"],
        ["Deny with Space", " ", /^Deny$/, false, false, "Denied"],
      ],
    ],
  ] as const) {
    for (const [label, key, control, approved, always, receiptText] of choices) {
      test(`Actions ${kind} card ${label} retains focus and prints no receipt on refusal, then accepts retry (#5365)`, async () => {
        const { page, approvals, done, tools, socket } = await actionsFrom({ kind, toolName }, [], {
          openRun: true,
        });
        try {
          act(() =>
            socket.deliver({
              type: "tool_approval_request",
              toolUseId: "t2",
              toolName: "Write",
              input: {},
              kind: "tool",
            }),
          );
          const evidence = page.getByRole("complementary", { name: "Run evidence" });
          const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
          expect(cards).toHaveLength(2);
          expect(
            cards[0]!.textContent?.includes("Always allow") ?? false,
            `${kind} card always-allow availability`,
          ).toBe(hasAlways);
          const pressed = page.getAllByRole("button", { name: control })[0]!;
          pressed.id = "approval-choice";
          cards[1]!.id = "approval-next";
          pressed.focus();
          socket.readyState = 3;
          fireEvent.keyDown(pressed, { key });
          expect(document.activeElement?.id, `refused ${kind} ${label} retains focus`).toBe(
            "approval-choice",
          );
          expect(
            tools().find((tool) => tool.id === "t1")!.status,
            `refused ${kind} ${label} stays pending`,
          ).toBe("pending_approval");
          expect(approvals(), `refused ${kind} ${label} sends nothing`).toEqual([]);
          expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(2);
          expect(pressed.isConnected).toBe(true);
          expect(pressed.getAttribute("aria-disabled")).not.toBe("true");
          expect(evidence.textContent, `refused ${kind} ${label} prints no receipt`).not.toContain(
            "Last decision",
          );
          expect(
            evidence.textContent,
            `refused ${kind} ${label} prints no receipt text`,
          ).not.toContain(receiptText);

          socket.readyState = 1;
          fireEvent.keyDown(pressed, { key });
          await act(flushPromises);
          expect(approvals(), `accepted ${kind} ${label} sends one frame`).toEqual([
            approved
              ? {
                  type: "tool_approval",
                  toolUseId: "t1",
                  ...(always ? { always: true } : {}),
                  channel: "card",
                }
              : {
                  type: "tool_denial",
                  toolUseId: "t1",
                  message: "Denied by user",
                  channel: "card",
                },
          ]);
          expect(tools().find((tool) => tool.id === "t1")!.status).toBe(
            approved ? "approved" : "denied",
          );
          expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(1);
          expect(document.activeElement?.id, `accepted ${kind} ${label} advances focus`).toBe(
            "approval-next",
          );
          expect(evidence.textContent, `accepted ${kind} ${label} records receipt`).toContain(
            "Last decision",
          );
          expect(
            evidence.textContent,
            `accepted ${kind} ${label} prints expected receipt`,
          ).toContain(receiptText);
        } finally {
          done();
        }
      });
    }
  }

  for (const [label, scopes, key, control, approved, scope, hostReceipt] of [
    [
      "Allow once with Enter",
      ["once", "origin", "session"],
      "Enter",
      "Allow once",
      true,
      "once",
      "Allowed once",
    ],
    [
      "Allow for this site with Enter",
      ["once", "origin", "session"],
      "Enter",
      "Allow ithaca.example for this chat",
      true,
      "origin",
      "Allowed ithaca.example for this chat",
    ],
    [
      "Allow all sites with Enter",
      ["once", "origin", "session"],
      "Enter",
      "Allow all sites for this chat",
      true,
      "session",
      "Allowed all sites for this chat",
    ],
    [
      "Deny with Enter",
      ["once", "origin", "session"],
      "Enter",
      "Deny",
      false,
      undefined,
      "Denied · ithaca.example",
    ],
    [
      "shortcut a picks narrowest scope (once)",
      ["once", "origin", "session"],
      "a",
      null,
      true,
      "once",
      "Allowed once",
    ],
    [
      "shortcut a picks narrowest scope (origin)",
      ["origin", "session"],
      "a",
      null,
      true,
      "origin",
      "Allowed ithaca.example for this chat",
    ],
    [
      "shortcut d denies on the card",
      ["once", "origin", "session"],
      "d",
      "Allow once",
      false,
      undefined,
      "Denied · ithaca.example",
    ],
  ] as const) {
    test(`Actions network ${label} retains focus on refusal and waits for host resolution after retry (#5289, #5365)`, async () => {
      const network = {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        scopes: [...scopes],
      };
      const { page, approvals, done, socket } = await actionsFrom(
        {
          toolName: "Network",
          origin: "https://ithaca.example:443",
          revision: "rev-1",
          network,
        },
        [],
        { openRun: true },
      );
      try {
        act(() =>
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: "t2",
            toolName: "Network",
            input: {},
            kind: "tool",
            origin: "https://pylos.example:443",
            network: { ...network, host: "pylos.example" },
          }),
        );
        const evidence = page.getByRole("complementary", { name: "Run evidence" });
        const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
        expect(cards).toHaveLength(2);
        const pressed = control ? page.getAllByRole("button", { name: control })[0]! : cards[0]!;
        pressed.id = "network-choice";
        cards[1]!.id = "network-next";
        pressed.focus();
        socket.readyState = 3;
        fireEvent.keyDown(pressed, { key });
        expect(document.activeElement?.id, `refused network ${label} retains focus`).toBe(
          "network-choice",
        );
        expect(cards[0]!.textContent, `refused network ${label} resets Sending`).not.toContain(
          "Sending…",
        );
        expect(cards[0]!.textContent).toContain("Live approval");
        expect(pressed.getAttribute("aria-disabled")).not.toBe("true");
        expect(approvals(), `refused network ${label} sends nothing`).toEqual([]);
        expect(
          evidence.textContent,
          `refused network ${label} sets no receipt in Run evidence`,
        ).not.toContain("Last decision");
        expect(
          evidence.textContent,
          `refused network ${label} prints no receipt text`,
        ).not.toContain(hostReceipt);

        socket.readyState = 1;
        fireEvent.keyDown(pressed, { key });
        await act(flushPromises);
        const expected = [
          approved
            ? {
                type: "tool_approval",
                toolUseId: "t1",
                revision: "rev-1",
                networkScope: scope,
                channel: "card",
              }
            : {
                type: "tool_denial",
                toolUseId: "t1",
                message: "Denied by user",
                revision: "rev-1",
                channel: "card",
              },
        ];
        expect(approvals(), `accepted network ${label} sends one frame`).toEqual(expected);
        expect(document.activeElement?.id, `accepted network ${label} advances focus`).toBe(
          "network-next",
        );
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(2);
        expect(cards[0]!.textContent).toContain("Sending…");
        expect(cards[0]!.textContent).toContain("waiting on host");
        if (control) expect(pressed.getAttribute("aria-disabled")).toBe("true");
        // Host owns the terminal receipt: Run evidence shows nothing until tool_resolution arrives (#5365).
        expect(
          evidence.textContent,
          `pending host-owned network ${label} prints no premature receipt`,
        ).not.toContain("Last decision");
        expect(
          evidence.textContent,
          `pending host-owned network ${label} prints no premature receipt text`,
        ).not.toContain(hostReceipt);
        // Neither the disabled control nor its card shortcut resends while the
        // host owns the pending decision. Focus remains on the next card.
        fireEvent.keyDown(pressed, { key });
        fireEvent.keyDown(cards[0]!, { key: "a" });
        fireEvent.keyDown(cards[0]!, { key: "d" });
        expect(approvals()).toEqual(expected);
        expect(cards[0]!.textContent).toContain("Sending…");

        act(() =>
          socket.deliver({
            type: "tool_resolution",
            toolUseId: "t1",
            outcome: approved ? "granted" : "denied",
            ...(scope ? { networkScope: scope } : {}),
          }),
        );
        await act(flushPromises);
        expect(cards[0]!.isConnected).toBe(false);
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(1);
        expect(page.queryByText("Sending…")).toBeNull();
        expect(document.activeElement?.id).toBe("network-next");
        expect(approvals()).toEqual(expected);
        expect(
          evidence.textContent,
          `resolved network ${label} records host receipt in Run evidence`,
        ).toContain("Last decision");
        expect(
          evidence.textContent,
          `resolved network ${label} prints expected host receipt`,
        ).toContain(hostReceipt);
      } finally {
        done();
      }
    });
  }

  test("Actions no-frame approval keeps focus when a managed offer omits once (#5289)", async () => {
    // The wire schema permits this offer. The managed-reference card renders
    // only Allow once, but approvalOutcome refuses a scope not advertised.
    const { page, approvals, done } = await actionsFrom({
      toolName: "Network",
      origin: "https://ithaca.example:443",
      network: {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        managedReference: true,
        scopes: [],
      },
    });
    try {
      const pressed = page.getByRole("button", { name: "Allow once" });
      pressed.id = "no-frame-choice";
      pressed.focus();
      fireEvent.keyDown(pressed, { key: "Enter" });
      expect(document.activeElement?.id, "a no-frame decision retains focus").toBe(
        "no-frame-choice",
      );
      expect(approvals()).toEqual([]);
      expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(1);
      expect(page.getByText("Live approval")).toBeTruthy();
      expect(page.queryByText("Sending…")).toBeNull();
      expect(pressed.getAttribute("aria-disabled")).not.toBe("true");
    } finally {
      done();
    }
  });

  /**
   * A Gmail mail card on the Actions pane (#4215) answers through the same
   * focus-restoring `decide` as every other card (#5289): a refused send keeps
   * the pressed control focused and the card pending. Its session standing on
   * a restricted chat is the answer `true` (#5353), which is a mail standing,
   * never a read choice: the accepted frame asks for the session allowance and
   * the store records no Google read answer.
   */
  for (const [label, control, frame, status] of [
    [
      "Allow",
      "[data-kit-approval-actions] [role=button]:nth-child(1)",
      { type: "tool_approval", toolUseId: "t1", channel: "card" },
      "approved",
    ],
    [
      "Deny",
      "[data-kit-approval-actions] [role=button]:nth-child(2)",
      { type: "tool_denial", toolUseId: "t1", message: "Denied by user", channel: "card" },
      "denied",
    ],
    [
      "Allow for this chat",
      "[data-kit-approval-always] [role=button]",
      { type: "tool_approval", toolUseId: "t1", forSession: true, channel: "card" },
      "approved",
    ],
  ] as const) {
    test(`Actions Gmail mail card ${label} retains focus after a refused send, and the accepted retry is never a read choice`, async () => {
      const { page, approvals, done, tools, socket } = await actionsFrom({
        toolName: "brain_google_gmail_modify",
        kind: "google",
        input: googleApproval("gmail.modify", true),
        rememberable: false,
      });
      try {
        act(() =>
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: "t2",
            toolName: "Write",
            input: {},
            kind: "tool",
          }),
        );
        const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
        expect(cards).toHaveLength(2);
        expect(
          cards[0]!.querySelector("[data-google-mail-approval]"),
          "the mail card comes first",
        ).not.toBeNull();
        const pressed = cards[0]!.querySelector<HTMLElement>(control)!;
        expect(pressed, `the ${label} control is on the mail card`).not.toBeNull();
        pressed.id = "mail-choice";
        cards[1]!.id = "approval-next";
        pressed.focus();
        socket.readyState = 3;
        fireEvent.click(pressed);
        expect(document.activeElement?.id, "GOOGLE_MAIL_ACTIONS_REFUSED_KEEPS_FOCUS").toBe(
          "mail-choice",
        );
        expect(approvals()).toEqual([]);
        expect(tools().find((tool) => tool.id === "t1")!.status).toBe("pending_approval");
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(2);

        socket.readyState = 1;
        fireEvent.click(pressed);
        await act(flushPromises);
        expect(approvals(), "GOOGLE_MAIL_ACTIONS_FRAME").toEqual([frame]);
        const tool = tools().find((t) => t.id === "t1")!;
        expect(tool.status).toBe(status);
        expect(tool.googleAnswer, "GOOGLE_MAIL_STANDING_NOT_A_READ_CHOICE").toBeUndefined();
        expect(page.container.querySelectorAll("[data-approval-card]")).toHaveLength(1);
        expect(
          document.activeElement?.id,
          "an accepted mail answer advances to the next card",
        ).toBe("approval-next");
      } finally {
        done();
      }
    });
  }

  test("an unkept card's receipt never says Always allowed, and no always goes on the wire", async () => {
    const { page, approvals, done } = await actionsFrom({ rememberable: false });
    try {
      // Whatever the card offers is what the user can press. Before #147 it
      // offered Always allow here and the receipt printed a policy write the
      // host then refused; now it offers Allow, and the receipt says that.
      const always = page.queryByRole("button", { name: /Always allow/ });
      fireEvent.click(always ?? page.getByRole("button", { name: /^Allow/ }));
      await act(flushPromises);
      expect(page.container.textContent).not.toContain("Always allowed");
      expect(page.getByText("Allowed")).toBeTruthy();
      expect(approvals()).toEqual([{ type: "tool_approval", toolUseId: "t1", channel: "card" }]);
      expect(always === null).toBe(true);
    } finally {
      done();
    }
  });

  test("the marking survives replacing a streamed tool and a re-delivered card", async () => {
    // The approval usually lands on a tool that already streamed, and a
    // reconnect delivers the card again; both replace the stored ToolCall.
    const streamed = [
      { type: "tool_use_start", toolUseId: "t1", toolName: "mcp_proxy_tool" },
      { type: "tool_use_complete", toolUseId: "t1", toolName: "mcp_proxy_tool", input: {} },
    ];
    const { page, done, card, tools } = await actionsFrom({ rememberable: false }, streamed);
    try {
      // One stored tool each time: the card replaced the streamed call rather
      // than appending a second one beside it (which the pending-only Actions
      // list would hide), and the re-delivery replaced it again.
      for (const round of [1, 2]) {
        if (round === 2) card();
        expect(tools().map((t) => [t.id, t.status, t.approvalRememberable])).toEqual([
          ["t1", "pending_approval", false],
        ]);
        expect(page.getAllByRole("button", { name: /^Allow/ })).toHaveLength(1);
        expect(page.queryByRole("button", { name: /Always allow/ }) === null).toBe(true);
      }
    } finally {
      done();
    }
  });

  test("a card the host will keep still offers Always allow and still says so", async () => {
    const { page, approvals, done } = await actionsFrom({});
    try {
      fireEvent.click(page.getByRole("button", { name: /Always allow/ }));
      await act(flushPromises);
      expect(page.getByText("Always allowed")).toBeTruthy();
      expect(approvals()).toEqual([
        { type: "tool_approval", toolUseId: "t1", always: true, channel: "card" },
      ]);
    } finally {
      done();
    }
  });
});

/* ── #113: a resolved approval names the channel it was made on ─────────── */

describe("approval decisions in the run detail (#113)", () => {
  test("a decision on the transcript's card is sent as made on the card", async () => {
    globalThis.fetch = (async () =>
      Response.json({
        entries: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        sessions: [],
      })) as unknown as typeof fetch;
    globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({ storage: null });
    const release = root.connection.connect();
    let view: ReturnType<typeof render> | undefined;
    try {
      const socket = PageSocket.instances.at(-1)!;
      act(() => {
        socket.open();
        socket.deliver({ type: "text_delta", text: "working" });
        root.connection.flushChatDeltas();
        for (const toolUseId of ["t1", "t2"]) {
          socket.deliver({
            type: "tool_approval_request",
            toolUseId,
            toolName: "Write",
            input: {},
            kind: "tool",
          });
        }
      });
      view = render(
        <BrainUiProvider root={root}>
          <ChatPage />
        </BrainUiProvider>,
      );
      await act(flushPromises);
      fireEvent.click(view.getAllByRole("button", { name: /^Allow/ })[0]!);
      fireEvent.click(view.getByRole("button", { name: /^Deny/ }));
      const sent = socket.sent
        .map((f) => JSON.parse(f) as Record<string, unknown>)
        .filter((f) => f.type === "tool_approval" || f.type === "tool_denial");
      expect(sent).toEqual([
        { type: "tool_approval", toolUseId: "t1", channel: "card" },
        { type: "tool_denial", toolUseId: "t2", message: "Denied by user", channel: "card" },
      ]);
    } finally {
      view?.unmount();
      release();
      root.dispose();
    }
  });

  test("a decision it cannot read falls back to the raw record, never a sentence", () => {
    for (const payload of [
      { decision: "__proto__" },
      { decision: "allow", channel: "toString" },
      { decision: "allow", channel: "telepathy" },
    ]) {
      const view = render(
        <SpanEventBlock
          event={{ spanId: "t1", eventIndex: 0, ts: 1, eventType: "approval_decision", payload }}
        />,
      );
      expect(view.queryByTestId("approval-decision") === null).toBe(true);
      expect(view.container.textContent).toContain("approval decision");
      expect(view.container.textContent).toContain(JSON.stringify(payload, null, 2));
      view.unmount();
    }
  });

  test("each recorded decision reads as what was decided and how", async () => {
    const decisions = [
      { principalId: "p-1", decision: "deny", requestKind: "tool", channel: "voice" },
      { principalId: "p-1", decision: "always_allow", requestKind: "tool", channel: "card" },
      // Recorded before the channel existed, or by a client that did not say.
      { principalId: "p-1", decision: "allow", requestKind: "command" },
    ];
    const detail: ActivityRunDetail = {
      ...activityDetail("run-113", "Approvals"),
      spans: [
        {
          spanId: "run-113:turn",
          runId: "run-113",
          name: "turn",
          kind: "turn",
          origin: "session",
          startedAt: 1,
          endedAt: 9,
          outcome: "success",
        },
        {
          spanId: "t1",
          runId: "run-113",
          parentSpanId: "run-113:turn",
          name: "execute_tool Write",
          toolName: "Write",
          kind: "tool",
          origin: "session",
          startedAt: 2,
          endedAt: 8,
          outcome: "success",
        },
      ],
      events: decisions.map((payload, eventIndex) => ({
        spanId: "t1",
        eventIndex,
        ts: 3 + eventIndex,
        eventType: "approval_decision",
        payload,
      })),
    };
    const root = createBrainUiRoot({ storage: null, request: async () => Response.json(detail) });
    const view = render(
      <BrainUiProvider root={root}>
        <RunDetail runId="run-113" onBack={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      fireEvent.click(view.getByText("Write"));
      expect(view.container.textContent).toContain("Denied by voice");
      const rows = view.getAllByTestId("approval-decision").map((row) => row.textContent);
      expect(rows).toEqual(["Denied by voice", "Always allowed on the card", "Allowed"]);
    } finally {
      view.unmount();
      root.dispose();
    }
  });
});

test("recorded lanes use one independently computed axis and known wait boundaries", () => {
  const chart = actualRecordedLanes(recordedTimedSpans(), recordedLaneStart + 90000, false);
  expect(chart.lanes).toHaveLength(4);
  expect(chart.start).toBe(recordedLaneStart);
  expect(chart.duration).toBe(60000);
  expect(chart.ticks).toEqual(["0.0s", "20.0s", "40.0s", "1m 0s"]);
  expect(chart.lanes[1]!.segments).toEqual([{ start: 25, width: 50 }]);
  expect(chart.lanes[0]!.segments[0]!.hatch).toBe(true);
  expect(chart.lanes[0]!.segments[0]!.width).toBeCloseTo(100 / 6, 8);
  expect(chart.lanes[0]!.segments[1]!.start).toBeCloseTo(100 / 6, 8);
  expect(chart.lanes[0]!.segments[1]!.width).toBe(50);
});

test("invalid and absent terminal timing never become a live tail or invented approval interval", () => {
  const spans = recordedTimedSpans();
  spans[1] = { ...spans[1]!, waitUntil: recordedLaneStart + 50000 };
  spans[2] = { ...spans[2]!, endedAt: undefined };
  spans[3] = { ...spans[3]!, startedAt: Number.NaN };
  const chart = actualRecordedLanes(spans, recordedLaneStart + 90000, true);
  expect(chart.rows).toHaveLength(4);
  expect(chart.lanes).toHaveLength(2);
  expect(chart.lanes.flatMap((l) => l.segments).filter((s) => s.hatch || s.fade)).toHaveLength(0);
  expect(chart.rows[0]!.missing).toBe("Approval boundary unavailable");
  expect(chart.rows[1]!.missing).toBe("End not recorded");
  expect(chart.rows[2]!.missing).toBe("Start not recorded");
});

test("only recorded-active spans get an advancing open tail, then a real terminal end wins", () => {
  const spans = recordedTimedSpans();
  spans[0] = { ...spans[0]!, endedAt: undefined, outcome: undefined };
  spans[1] = { ...spans[1]!, endedAt: undefined, outcome: undefined };
  const first = actualRecordedLanes(spans, recordedLaneStart + 60000, true);
  const later = actualRecordedLanes(spans, recordedLaneStart + 90000, true);
  expect(first.rows[0]!.active).toBe(true);
  expect(first.lanes[0]!.segments.at(-1)!.fade).toBe(true);
  expect(later.duration).toBe(90000);
  expect(later.rows[0]!.end).toBe(recordedLaneStart + 90000);
  expect(actualRecordedLanes(spans, recordedLaneStart + 90000, false).rows[0]!.missing).toBe(
    "End not recorded",
  );
  spans[1] = { ...spans[1]!, endedAt: recordedLaneStart + 70000, outcome: "denied" };
  const terminal = actualRecordedLanes(spans, recordedLaneStart + 90000, true);
  expect(terminal.rows[0]!.active).toBe(false);
  expect(terminal.rows[0]!.end).toBe(recordedLaneStart + 70000);
  expect(terminal.lanes[0]!.segments.at(-1)!.fade).toBeUndefined();
  expect(terminal.rows[0]!.span.outcome).toBe("denied");
});

for (const variant of ["empty", "pruned", "unsupported"] as const)
  test(`run lanes stay absent for ${variant} data`, async () => {
    const spans = variant === "empty" ? [] : recordedTimedSpans();
    const root = createBrainUiRoot({
      storage: null,
      request: async () =>
        Response.json({
          runId: "crossing-lanes",
          detailPruned: variant === "pruned",
          spans,
          events: [],
          highWaterSeq: 0,
        }),
    });
    root.stores.activity.setState({ supported: variant !== "unsupported" });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <RunDetail runId="crossing-lanes" onBack={() => {}} />
        </BrainUiProvider>,
      );
      if (variant === "pruned")
        await waitFor(() => expect(view.container.textContent).toContain("Trace pruned"));
      else
        await act(async () => {
          await Promise.resolve();
        });
      expect(view.container.querySelector("[data-kit-lane-chart]")).toBeNull();
      expect(view.container.textContent).not.toContain("waiting on you");
    } finally {
      await act(async () => root.dispose());
    }
  });

for (const backend of ["claude", "pi"] as const) {
  test(`${backend} actual run detail mounts truthful subagent orbit and the existing drill-in`, async () => {
    const spans = realParallelSpans();
    const root = createBrainUiRoot({
      storage: null,
      request: async () =>
        Response.json({
          runId: "crossing-run",
          detailPruned: false,
          spans,
          events: [],
          highWaterSeq: 0,
        }),
    });
    try {
      root.stores.activity.setState({ supported: true });
      root.stores.chat.getState().setActiveSession("crossing-chat");
      root.stores.chat.getState().startAssistantMessage("crossing-chat");
      root.stores.chat.getState().requestToolApproval("crossing-chat", "approval-write", "Write", {
        file_path: "voyage/crossing.md",
      });
      root.stores.chat.setState({ backendIds: { "crossing-chat": backend } });
      expect(
        root.stores.chat.getState().buffers["crossing-chat"]!.messages.at(-1)!.toolCalls[0]!.status,
      ).toBe("pending_approval");
      root.stores.chat.getState().setActiveSession("other-chat");
      const view = render(
        <BrainUiProvider root={root}>
          <RunDetail runId="crossing-run" onBack={() => {}} />
        </BrainUiProvider>,
      );
      await waitFor(() =>
        expect(root.stores.activity.getState().spanRun["watch"]).toBe("crossing-run"),
      );
      expect(spans.filter((s) => s.kind === "subagent")).toHaveLength(6);
      expect(view.container.querySelectorAll("[data-kit-agent-orbit]")).toHaveLength(1);
      expect(
        view.getByRole("group", { name: "Agents: 1 needs you, 2 running, 3 ended" }),
      ).toBeTruthy();
      const cancelled = view.container.querySelector('[data-orbit-agent="watch"]')!;
      expect(cancelled.getAttribute("data-orbit-state")).toBe("stopped");
      expect(cancelled.getAttribute("data-orbit-ring")).toBe("2");
      fireEvent.click(view.getByRole("button", { name: "Open researcher · needs approval" }));
      expect(root.stores.ui.getState().activeView).toBe("chat");
      expect(root.stores.chat.getState().activeSessionId).toBe("crossing-chat");
      expect(root.stores.ui.getState().subagentStack).toEqual(["research"]);
    } finally {
      await act(async () => root.dispose());
    }
  });
}

test("all terminal outcomes keep their meaning and beat an older pending approval", () => {
  const span = realParallelSpans().find((s) => s.spanId === "research")!;
  expect(span.subagent?.type).toBe("researcher");
  for (const [outcome, state] of [
    ["success", "done"],
    ["error", "failed"],
    ["timeout", "failed"],
    ["interrupted", "failed"],
    ["denied", "stopped"],
    ["cancelled", "stopped"],
  ] as const) {
    const actual = mapRecordedOrbitAgent(
      { ...span, outcome, endedAt: span.startedAt + 8000 },
      true,
    );
    expect(actual.state).toBe(state);
    expect(actual.meta).toBe(`${outcome} · 8.0s`);
  }
  const unknown = mapRecordedOrbitAgent({ ...span, subagent: undefined }, false);
  expect(unknown.name).toBe("agent");
  expect(unknown.meta).toBeUndefined();
});

for (const variant of ["unsupported", "pruned", "single", "empty"] as const) {
  test(`run orbit is absent for ${variant} data, including cached spans`, async () => {
    const full = realParallelSpans();
    const spans =
      variant === "single"
        ? full.filter((s) => s.spanId === "root" || s.spanId === "coast")
        : variant === "empty"
          ? []
          : full;
    const root = createBrainUiRoot({
      storage: null,
      request: async () =>
        Response.json({
          runId: "crossing-run",
          detailPruned: variant === "pruned",
          spans,
          events: [],
          highWaterSeq: 0,
        }),
    });
    root.stores.activity.setState({ supported: variant !== "unsupported" });
    root.stores.activity.getState().applySnapshot({
      type: "activity_snapshot",
      view: "run",
      runId: "crossing-run",
      spans,
      events: [],
      highWaterSeq: { "crossing-run": 0 },
    });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <RunDetail runId="crossing-run" onBack={() => {}} />
        </BrainUiProvider>,
      );
      if (variant === "pruned")
        await waitFor(() => expect(view.container.textContent).toContain("Trace pruned"));
      expect(view.container.querySelectorAll("[data-kit-agent-orbit]")).toHaveLength(0);
      expect(view.container.textContent).not.toContain("4,812");
    } finally {
      await act(async () => root.dispose());
    }
  });
}

test("live approval and terminal frames update the same orbit without an announcement region", async () => {
  const spans = realParallelSpans();
  const root = createBrainUiRoot({
    storage: null,
    request: async () =>
      Response.json({
        runId: "crossing-run",
        detailPruned: false,
        spans,
        events: [],
        highWaterSeq: 0,
      }),
  });
  root.stores.activity.setState({ supported: true });
  root.stores.chat.getState().setActiveSession("crossing-chat");
  root.stores.chat.getState().startAssistantMessage("crossing-chat");
  try {
    const view = render(
      <BrainUiProvider root={root}>
        <RunDetail runId="crossing-run" onBack={() => {}} />
      </BrainUiProvider>,
    );
    await waitFor(() =>
      expect(view.container.querySelector("[data-kit-agent-orbit]")).toBeTruthy(),
    );
    const orbit = view.container.querySelector("[data-kit-agent-orbit]")!;
    expect(orbit.getAttribute("aria-label")).toBe("Agents: 0 needs you, 3 running, 3 ended");
    act(() =>
      root.stores.chat.getState().requestToolApproval("crossing-chat", "approval-write", "Write", {
        file_path: "voyage/crossing.md",
      }),
    );
    expect(orbit.getAttribute("aria-label")).toBe("Agents: 1 needs you, 2 running, 3 ended");
    act(() =>
      root.connection.handleServerMessage({
        type: "activity_delta",
        runId: "crossing-run",
        seq: 1,
        span: { ...spans.find((s) => s.spanId === "research")!, outcome: "denied" },
      }),
    );
    expect(orbit.getAttribute("aria-label")).toBe("Agents: 0 needs you, 2 running, 4 ended");
    expect(
      orbit.querySelector('[data-orbit-agent="research"]')?.getAttribute("data-orbit-state"),
    ).toBe("stopped");
    expect(orbit.querySelectorAll('[aria-live],[role="status"]')).toHaveLength(0);
  } finally {
    await act(async () => root.dispose());
  }
});

const permissionTool: ToolCall = {
  id: "permission-original",
  name: "Edit",
  input: {
    file_path: "knowledge/scylla.md",
    old_string: "Risk six men.",
    new_string: "Keep the crossing visible.",
  },
  inputJson: "{}",
  status: "pending_approval",
  approvalKind: "tool",
};

for (const location of ["main", "subagent"] as const) {
  test(`${location} actual pending permission uses the kit ApprovalCard and original nonempty diff`, () => {
    const root = createBrainUiRoot({ storage: null });
    const decisions: unknown[] = [];
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        permissionTool.id,
        permissionTool.name,
        permissionTool.input,
        undefined,
        "tool",
      );
    const span = {
      spanId: "permission-agent",
      runId: "permission-run",
      sessionId: "permission-session",
      origin: "session" as const,
      kind: "subagent" as const,
      name: "Agent",
      startedAt: 0,
    };
    const child = {
      ...span,
      spanId: permissionTool.id,
      parentSpanId: span.spanId,
      kind: "tool" as const,
      name: "Edit",
    };
    root.stores.activity.setState({
      spans: { "permission-run": { [span.spanId]: span, [child.spanId]: child } },
      spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
    });
    try {
      const onApproval = (drawn: ToolCall, ...args: unknown[]) =>
        decisions.push([drawn.id, ...args]);
      const view = render(
        <BrainUiProvider root={root}>
          {location === "main" ? (
            <ToolCallTimeline toolCalls={[permissionTool]} onApproval={onApproval} />
          ) : (
            <PermissionSubagentView spanId={span.spanId} onApproval={onApproval} />
          )}
        </BrainUiProvider>,
      );
      expect(activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls).toHaveLength(1);
      expect(view.container.textContent).toContain("Edit");
      expect(permissionTool.input.old_string).not.toBe("");
      expect(permissionTool.input.new_string).not.toBe("");
      expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(1);
      const card = view.container.querySelector("[data-kit-approval-card]")!;
      expect(card.textContent).toContain("knowledge/scylla.md");
      expect(card.textContent).toContain("Risk six men.");
      expect(card.textContent).toContain("Keep the crossing visible.");
      fireEvent.click(view.getByRole("button", { name: /^Allow(?:$| )/ }));
      expect(decisions).toEqual([[permissionTool.id, true, undefined]]);
    } finally {
      root.dispose();
    }
  });
}

function permissionMirror(root: ReturnType<typeof createBrainUiRoot>) {
  const span = {
    spanId: "permission-agent",
    runId: "permission-run",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: 0,
  };
  const child = {
    ...span,
    spanId: permissionTool.id,
    parentSpanId: span.spanId,
    kind: "tool" as const,
    name: "Edit",
  };
  root.stores.activity.setState({
    spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
    spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
  });
  return span;
}

for (const location of ["main", "subagent"] as const) {
  test(`${location} refused tool permission keeps its original control for a later explicit decision`, () => {
    const root = createBrainUiRoot({ storage: null });
    const accepted: PermissionReply[] = [];
    let connected = false;
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        permissionTool.id,
        permissionTool.name,
        permissionTool.input,
        undefined,
        "tool",
      );
    const span = permissionMirror(root);
    const decide = (drawn: ToolCall, approved: boolean, always?: boolean) =>
      replyToToolApproval(
        root,
        null,
        (message) => {
          if (!connected) return false;
          accepted.push(message);
          return true;
        },
        drawn,
        approved,
        always,
      );
    function Pending() {
      const calls = useChatStore((s) => activeChat(s).messages.at(-1)?.toolCalls ?? []);
      return (
        <>
          {location === "main" ? (
            <ToolCallTimeline live toolCalls={calls} onApproval={decide} />
          ) : (
            <PermissionSubagentView spanId={span.spanId} onApproval={decide} />
          )}
          <textarea data-composer aria-label="continue after permission" />
        </>
      );
    }
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <Pending />
        </BrainUiProvider>,
      );
      const allow = view.getByRole("button", { name: /^Allow(?:$| )/ });
      allow.focus();
      fireEvent.click(allow);
      expect(
        activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls[0]!.status,
        "a refused send leaves the original request pending",
      ).toBe("pending_approval");
      expect(accepted).toEqual([]);
      expect(
        view.getByRole("button", { name: /^Allow(?:$| )/ }),
        "the same explicit control remains usable",
      ).toBe(allow);
      expect(document.activeElement, "a refused decision retains focus").toBe(allow);
      connected = true;
      fireEvent.click(allow);
      expect(accepted, "one later explicit decision is accepted").toEqual([
        { type: "tool_approval", toolUseId: permissionTool.id, channel: "card" },
      ]);
      expect(activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls[0]!.status).toBe(
        "approved",
      );
      expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(0);
      expect(document.activeElement).toBe(view.getByLabelText("continue after permission"));
    } finally {
      root.dispose();
    }
  });
}

test("duplicate main and subagent controls send the original request once and share its resolved state", () => {
  const root = createBrainUiRoot({ storage: null });
  const replies: PermissionReply[] = [];
  root.stores.chat
    .getState()
    .requestToolApproval(
      null,
      permissionTool.id,
      permissionTool.name,
      permissionTool.input,
      undefined,
      "tool",
    );
  const span = permissionMirror(root);
  const send = (message: PermissionReply) => {
    replies.push(message);
    return true;
  };
  const decide = (drawn: ToolCall, approved: boolean, always?: boolean) =>
    replyToToolApproval(root, null, send, drawn, approved, always);
  function Both() {
    const calls = useChatStore((s) => activeChat(s).messages.at(-1)?.toolCalls ?? []);
    return (
      <>
        <ToolCallTimeline live toolCalls={calls} onApproval={decide} />
        <PermissionSubagentView spanId={span.spanId} onApproval={decide} />
        <textarea data-composer aria-label="continue" />
      </>
    );
  }
  try {
    const view = render(
      <BrainUiProvider root={root}>
        <Both />
      </BrainUiProvider>,
    );
    expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(2);
    const allow = view.getAllByRole("button", { name: /^Allow(?:$| )/ });
    const deny = view.getAllByRole("button", { name: /^Deny/ });
    expect(allow).toHaveLength(2);
    act(() => {
      fireEvent.click(allow[0]!);
      fireEvent.click(deny[1]!);
    });
    expect(replies).toEqual([
      { type: "tool_approval", toolUseId: permissionTool.id, channel: "card" },
    ]);
    expect(activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls[0]!.status).toBe(
      "approved",
    );
    expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(0);
    expect(document.activeElement).toBe(view.getByLabelText("continue"));
  } finally {
    root.dispose();
  }
});

for (const [choice, approved, always] of [
  ["Allow", true, undefined],
  ["Deny", false, undefined],
  ["Always allow", true, true],
] as const) {
  test(`${choice} on the subagent retains its exact request and eligibility`, () => {
    const root = createBrainUiRoot({ storage: null });
    const replies: PermissionReply[] = [];
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        permissionTool.id,
        permissionTool.name,
        permissionTool.input,
        undefined,
        "tool",
      );
    const span = permissionMirror(root);
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <PermissionSubagentView
            spanId={span.spanId}
            onApproval={(id, ok, keep) =>
              replyToToolApproval(
                root,
                null,
                (message) => {
                  replies.push(message);
                  return true;
                },
                id,
                ok,
                keep,
              )
            }
          />
        </BrainUiProvider>,
      );
      fireEvent.click(
        view.getByRole("button", {
          name:
            choice === "Always allow"
              ? /^Always allow/
              : choice === "Allow"
                ? /^Allow(?:$| )/
                : /^Deny/,
        }),
      );
      expect(replies).toEqual([
        approved
          ? {
              type: "tool_approval",
              toolUseId: permissionTool.id,
              ...(always ? { always: true } : {}),
              channel: "card",
            }
          : {
              type: "tool_denial",
              toolUseId: permissionTool.id,
              message: "Denied by user",
              channel: "card",
            },
      ]);
    } finally {
      root.dispose();
    }
  });
}

test("an ordinary subagent card still matches its own id when source metadata is wrong (#5288)", () => {
  const root = createBrainUiRoot({ storage: null });
  const replies: PermissionReply[] = [];
  root.stores.chat
    .getState()
    .requestToolApproval(
      null,
      permissionTool.id,
      permissionTool.name,
      permissionTool.input,
      undefined,
      "tool",
      undefined,
      undefined,
      undefined,
      { sourceToolUseId: "step-hall" },
    );
  const span = permissionMirror(root);
  try {
    const view = render(
      <BrainUiProvider root={root}>
        <PermissionSubagentView
          spanId={span.spanId}
          onApproval={(drawn, ok, keep) =>
            replyToToolApproval(
              root,
              null,
              (message) => {
                replies.push(message);
                return true;
              },
              drawn,
              ok,
              keep,
            )
          }
        />
      </BrainUiProvider>,
    );
    expect(
      view.container.querySelectorAll("[data-kit-approval-card]"),
      "OWN_ID_SURVIVES_WRONG_SOURCE",
    ).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: /^Allow(?:$| )/ }));
    expect(replies).toEqual([
      { type: "tool_approval", toolUseId: permissionTool.id, channel: "card" },
    ]);
  } finally {
    root.dispose();
  }
});

for (const kind of ["command", "tool"] as const) {
  test(`${kind} unrememberable subagent has no Always allow action`, () => {
    const root = createBrainUiRoot({ storage: null });
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        permissionTool.id,
        permissionTool.name,
        permissionTool.input,
        undefined,
        kind,
        false,
      );
    const span = permissionMirror(root);
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <PermissionSubagentView spanId={span.spanId} onApproval={() => {}} />
        </BrainUiProvider>,
      );
      expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(1);
      expect(view.queryByRole("button", { name: /^Always allow/ }) !== null).toBe(false);
    } finally {
      root.dispose();
    }
  });
}

test("a stale Always allow callback cannot remember a command or a host-refused grant", () => {
  for (const [kind, rememberable] of [
    ["command", true],
    ["tool", false],
  ] as const) {
    const root = createBrainUiRoot({ storage: null });
    const replies: PermissionReply[] = [];
    try {
      root.stores.chat
        .getState()
        .requestToolApproval(
          null,
          permissionTool.id,
          permissionTool.name,
          permissionTool.input,
          undefined,
          kind,
          rememberable,
        );
      replyToToolApproval(
        root,
        null,
        (message) => {
          replies.push(message);
          return true;
        },
        activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls[0]!,
        true,
        true,
      );
      expect(replies).toEqual([
        { type: "tool_approval", toolUseId: permissionTool.id, channel: "card" },
      ]);
    } finally {
      root.dispose();
    }
  }
});

test("restored closed subagent requests have no decision controls and stale callbacks send nothing", () => {
  const root = createBrainUiRoot({ storage: null });
  const replies: PermissionReply[] = [];
  try {
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        permissionTool.id,
        permissionTool.name,
        permissionTool.input,
        undefined,
        "tool",
      );
    const span = permissionMirror(root);
    root.stores.chat
      .getState()
      .closeRestoredApprovals(null, [{ toolUseId: permissionTool.id, closure: "answered" }]);
    const tool = activeChat(root.stores.chat.getState()).messages.at(-1)!.toolCalls[0]!;
    expect(tool.restored).toBe(true);
    expect(tool.readOnly).toBe("answered");
    const view = render(
      <BrainUiProvider root={root}>
        <PermissionSubagentView
          spanId={span.spanId}
          onApproval={(drawn, ok, keep) =>
            replyToToolApproval(
              root,
              null,
              (message) => {
                replies.push(message);
                return true;
              },
              drawn,
              ok,
              keep,
            )
          }
        />
      </BrainUiProvider>,
    );
    expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(0);
    replyToToolApproval(
      root,
      null,
      (message) => {
        replies.push(message);
        return true;
      },
      tool,
      true,
      true,
    );
    expect(replies).toEqual([]);
  } finally {
    root.dispose();
  }
});

/* ── #5208: Google's approval of a read answers with exactly the owner's choice ── */

describe("a Google read card answers with exactly the chosen value (#5208)", () => {
  const READ = {
    request: "read",
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: { threadId: "19a1c0de0f2b4a01", messageFormat: "full" },
    choices: ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
    labels: ["Allow", "Always allow this thread", "Always allow", "Don't allow"],
    message: "Read the thread **The loom, again** · Penelope · 12 Jul",
    question: "Allow Brain to run get_thread?",
    sessionGrant: true,
  };
  const ID = "google-read-loom";

  /**
   * Wire delivery retains the causing step independently of the synthetic card id.
   * `"transcript"` draws the last message the way the chat page does (`MessageBubble`, each step in a
   * `ToolCallTimelineCell`); `"main"` draws the bare timeline. With `composer`, the chat's composer
   * follows, where focus goes once the card is answered. With `chat`, the owner has that saved chat
   * open (#5392): its frames carry its id and its answers name it, as `ChatPage.handleToolApproval`
   * does; without, the draft. `reconnect` closes the socket under the page and connects again;
   * `socket` is the current one, and `sent` reads every socket the card has had. `"page"` draws the
   * real `ChatPage` instead (#5405), which answers through its own `handleToolApproval` and draws its
   * own composer; `composer` then adds nothing. `next` is the composer focus moves on to.
   */
  function subagentCard(
    location: "main" | "transcript" | "subagent" | "page",
    composer = false,
    chat: string | null = null,
  ) {
    installActivityFetch();
    globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({ storage: null });
    if (chat) root.stores.chat.getState().setActiveSession(chat);
    const release = root.connection.connect();
    const socket = PageSocket.instances.at(-1)!;
    const sockets = () => PageSocket.instances.slice(PageSocket.instances.indexOf(socket));
    const current = () => sockets().at(-1)!;
    const scope = chat ? { sessionId: chat } : {};
    const agent = {
      spanId: "agent-loom",
      runId: "run-ithaca",
      kind: "subagent" as const,
      origin: "session" as const,
      name: "Agent",
      startedAt: 0,
    };
    const step = {
      ...agent,
      spanId: "step-loom",
      parentSpanId: agent.spanId,
      kind: "tool" as const,
      name: "brain_google_gmail_read",
    };
    const other = { ...agent, spanId: "agent-hall" };
    const otherStep = { ...step, spanId: "step-hall", parentSpanId: other.spanId };
    const mainStep = { ...step, spanId: "step-main", parentSpanId: "turn-ithaca" };
    const spans = [agent, step, other, otherStep, mainStep];
    root.stores.activity.setState({
      spans: { [agent.runId]: Object.fromEntries(spans.map((s) => [s.spanId, s])) },
      spanRun: Object.fromEntries(spans.map((s) => [s.spanId, s.runId])),
    });
    act(() => {
      socket.open();
      socket.deliver({
        type: "text_delta",
        text: "Reading the loom correspondence",
        turnId: "turn-ithaca",
        ...scope,
      });
      root.connection.flushChatDeltas();
    });
    const raise = (id: string, sourceToolUseId?: string, input: Record<string, unknown> = READ) =>
      act(() =>
        current().deliver({
          type: "tool_approval_request",
          toolUseId: id,
          toolName: "brain_google_gmail_read",
          kind: "google",
          input,
          turnId: "turn-ithaca",
          ...(sourceToolUseId ? { sourceToolUseId } : {}),
          ...scope,
        }),
      );
    const decide = (
      drawn: ToolCall,
      approved: boolean,
      always?: boolean,
      google?: boolean | { choice: string; forSession?: boolean },
    ) =>
      replyToToolApproval(
        root,
        chat,
        (frame) => root.connection.send(frame),
        drawn,
        approved,
        always,
        google,
      );
    function Pending() {
      const last = useChatStore((s) => activeChat(s).messages.at(-1));
      const calls = last?.toolCalls ?? [];
      const surface =
        location === "main" ? (
          <ToolCallTimeline live toolCalls={calls} onApproval={decide} />
        ) : location === "transcript" ? (
          last ? (
            <MessageBubble
              message={last}
              onToolApproval={decide}
              onAskUserSubmit={() => {}}
              onAskUserCancel={() => {}}
              onAskUserListSubmit={() => {}}
            />
          ) : null
        ) : (
          <PermissionSubagentView spanId={agent.spanId} onApproval={decide} />
        );
      return composer ? (
        <>
          {surface}
          <textarea data-composer aria-label="continue" />
        </>
      ) : (
        surface
      );
    }
    const view = render(
      <BrainUiProvider root={root}>
        {location === "page" ? <ChatPage /> : <Pending />}
      </BrainUiProvider>,
    );
    const next = () =>
      location === "page"
        ? view.container.querySelector<HTMLElement>("[data-composer] textarea")!
        : view.getByLabelText("continue");
    const sent = () =>
      sockets()
        .flatMap((s) => s.sent)
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.type === "tool_approval" || frame.type === "tool_denial");
    /** Whether the page connected again on a new socket. */
    const reconnect = () => {
      const before = current();
      act(() => {
        before.close();
        root.connection.reconnectNow();
        current().open();
      });
      return current() !== before;
    };
    return {
      root,
      view,
      raise,
      sent,
      reconnect,
      next,
      get socket() {
        return current();
      },
      done: () => {
        view.unmount();
        release();
        root.dispose();
      },
    };
  }

  // #5127: Brain's training warning arrives as a `google` card with `request: "training"`. It answers Proceed
  // (`tool_approval` with exactly `{ choice: "PROCEED" }`) or Don't send (`tool_denial`), from the transcript
  // and the step's drill-in alike, and the transcript's card settles to one line saying which.
  test("Brain's training warning answers Proceed or Don't send, and settles to one line (#5127)", () => {
    const WARNING = {
      request: "training",
      recipient: {
        kind: "model",
        backend: "claude",
        origin: "https://api.anthropic.com",
        billing: "subscription",
        vendor: "anthropic",
      },
      account: "odysseus@example.com",
    };
    const TRAINING_ID = "google-training-loom";
    for (const [name, frame, line] of [
      [
        "Proceed: Anthropic does not train on my data",
        {
          type: "tool_approval",
          toolUseId: TRAINING_ID,
          turnId: "turn-ithaca",
          updatedInput: { choice: "PROCEED" },
          channel: "card",
        },
        "Confirmed · Gmail to Anthropic · odysseus@example.com",
      ],
      [
        "Don't send, nothing reaches Google",
        {
          type: "tool_denial",
          toolUseId: TRAINING_ID,
          turnId: "turn-ithaca",
          message: "Denied by user",
          channel: "card",
        },
        "Not sent · Gmail to Anthropic · odysseus@example.com",
      ],
    ] as const)
      for (const location of ["main", "subagent"] as const) {
        const card = subagentCard(location);
        try {
          card.raise(TRAINING_ID, "step-loom", WARNING);
          expect(
            card.view.container.querySelectorAll("[data-google-training-warning]"),
            `TRAINING_CARD_DRAWN ${location}`,
          ).toHaveLength(1);
          expect(
            card.view.container.querySelectorAll("[data-google-read-approval]"),
            "it is not drawn as Google's read card",
          ).toHaveLength(0);
          fireEvent.click(card.view.getByRole("button", { name }));
          expect(card.sent(), `TRAINING_FRAME ${location} ${name}`).toEqual([frame]);
          if (location === "main")
            expect(
              card.view.container.querySelector("[data-google-training-line]")?.textContent,
              `TRAINING_ANSWERED_LINE ${name}`,
            ).toBe(line);
        } finally {
          card.done();
        }
      }
    // The Actions pane builds the same Proceed frame, and nothing for a value the warning does not offer.
    const tool = {
      id: TRAINING_ID,
      name: "brain_google_gmail_read",
      input: WARNING,
      inputJson: JSON.stringify(WARNING),
      status: "pending_approval",
      approvalKind: "google",
      approvalTurnId: "turn-ithaca",
    } as unknown as ToolCall;
    expect(
      approvalOutcome(tool, TRAINING_ID, true, undefined, undefined, { choice: "PROCEED" }).frame,
      "TRAINING_ACTIONS_FRAME",
    ).toEqual({
      type: "tool_approval",
      toolUseId: TRAINING_ID,
      updatedInput: { choice: "PROCEED" },
      turnId: "turn-ithaca",
      channel: "card",
    });
    expect(
      approvalOutcome(tool, TRAINING_ID, true, undefined, undefined, { choice: "ALLOW_ONCE" })
        .frame,
      "TRAINING_ACTIONS_REFUSES_READ_VALUES",
    ).toBeNull();
    expect(
      approvalOutcome(tool, TRAINING_ID, true, undefined, undefined, {
        choice: "PROCEED",
        forSession: true,
      }).frame,
    ).toBeNull();
  });

  // #5126: Brain's note card arrives as a `google` card with `request: "note_body"`. It answers Write it once
  // (`tool_approval` with exactly `{ choice: "WRITE_ONCE" }`) or Don't write (`tool_denial`), from the transcript
  // and the step's drill-in alike, and the transcript's card settles to one line saying which.
  test("Brain's note card answers Write it once or Don't write, and settles to one line (#5126)", () => {
    const LETTER =
      "Telemachus, the ship is provisioned and the crew will be at the harbour at first light.";
    const NOTE = {
      request: "note_body",
      check: "copy",
      path: "notes/voyage-to-pylos.md",
      words: 112,
      preview: [{ field: "content", text: `# Voyage\n\n${LETTER}` }],
      omitted: 0,
    };
    const NOTE_ID = "google-note-loom";
    for (const [name, frame, line] of [
      [
        "Write it once: this whole mail goes into the note",
        {
          type: "tool_approval",
          toolUseId: NOTE_ID,
          turnId: "turn-ithaca",
          updatedInput: { choice: "WRITE_ONCE" },
          channel: "card",
        },
        "Written · Whole mail · notes/voyage-to-pylos.md",
      ],
      [
        "Don't write, nothing enters your brain",
        {
          type: "tool_denial",
          toolUseId: NOTE_ID,
          turnId: "turn-ithaca",
          message: "Denied by user",
          channel: "card",
        },
        "Not written · Whole mail · notes/voyage-to-pylos.md",
      ],
    ] as const)
      for (const location of ["main", "subagent"] as const) {
        const card = subagentCard(location);
        try {
          card.raise(NOTE_ID, "step-loom", NOTE);
          expect(
            card.view.container.querySelectorAll("[data-google-note-card]"),
            `NOTE_CARD_DRAWN ${location}`,
          ).toHaveLength(1);
          // The card shows the exact write it asks about (review F6), wherever it is drawn.
          expect(
            card.view.container.querySelector(
              "[data-google-note-preview] [data-google-note-part-text]",
            )?.textContent,
            `NOTE_PREVIEW_DRAWN ${location}`,
          ).toBe(`# Voyage\n\n${LETTER}`);
          expect(
            card.view.container.querySelectorAll(
              "[data-google-read-approval], [data-google-training-warning]",
            ),
            "it is not drawn as another Google card",
          ).toHaveLength(0);
          fireEvent.click(card.view.getByRole("button", { name }));
          expect(card.sent(), `NOTE_FRAME ${location} ${name}`).toEqual([frame]);
          if (location === "main")
            expect(
              card.view.container.querySelector("[data-google-note-line]")?.textContent,
              `NOTE_ANSWERED_LINE ${name}`,
            ).toBe(line);
        } finally {
          card.done();
        }
      }
    // The Actions pane builds the same frame, and nothing for a value the note card does not offer.
    const tool = {
      id: NOTE_ID,
      name: "Write",
      input: NOTE,
      inputJson: JSON.stringify(NOTE),
      status: "pending_approval",
      approvalKind: "google",
      approvalTurnId: "turn-ithaca",
    } as unknown as ToolCall;
    // The Actions pane draws the same card, the write included.
    const pane = render(
      <ApprovalCard tool={tool} origin="this conversation" keys onDecide={() => {}} />,
    );
    try {
      expect(
        pane.container.querySelector(
          "[data-google-note-card] [data-google-note-preview] [data-google-note-part-text]",
        )?.textContent,
        "NOTE_PREVIEW_DRAWN actions",
      ).toBe(`# Voyage\n\n${LETTER}`);
      expect(
        pane.container.querySelector("[data-google-note-preview]")?.getAttribute("tabindex"),
        "NOTE_PREVIEW_KEYBOARD_REACHABLE actions",
      ).toBe("0");
    } finally {
      pane.unmount();
    }
    expect(
      approvalOutcome(tool, NOTE_ID, true, undefined, undefined, { choice: "WRITE_ONCE" }).frame,
      "NOTE_ACTIONS_FRAME",
    ).toEqual({
      type: "tool_approval",
      toolUseId: NOTE_ID,
      updatedInput: { choice: "WRITE_ONCE" },
      turnId: "turn-ithaca",
      channel: "card",
    });
    expect(
      approvalOutcome(tool, NOTE_ID, true, undefined, undefined, { choice: "PROCEED" }).frame,
      "NOTE_ACTIONS_REFUSES_OTHER_VALUES",
    ).toBeNull();
    expect(
      approvalOutcome(tool, NOTE_ID, true, undefined, undefined, {
        choice: "WRITE_ONCE",
        forSession: true,
      }).frame,
    ).toBeNull();
  });

  test("a Google read raised during a subagent step is answerable in its drill-in (#5288)", () => {
    const card = subagentCard("subagent");
    try {
      card.raise(ID, "step-loom");
      expect(
        card.view.container.querySelectorAll("[data-google-read-approval]"),
        "GOOGLE_SUBAGENT_CARD",
      ).toHaveLength(1);
      fireEvent.click(card.view.getByRole("button", { name: "Allow once" }));
      expect(card.sent(), "GOOGLE_SUBAGENT_ANSWER").toEqual([
        {
          type: "tool_approval",
          toolUseId: ID,
          turnId: "turn-ithaca",
          updatedInput: { choice: "ALLOW_ONCE" },
          channel: "card",
        },
      ]);
      expect(card.view.container.querySelectorAll("[data-google-read-approval]")).toHaveLength(0);
    } finally {
      card.done();
    }
  });

  test("a read raised during a subagent step shows the mail it names in that drill-in (#5268 with #5288)", () => {
    for (const [item, state] of [
      [
        {
          known: true,
          subject: "The loom, again",
          sender: "Penelope",
          date: "2026-07-12T18:02:00.000Z",
        },
        "named",
      ],
      [{ known: false, reason: "unavailable" }, "unavailable"],
    ] as const) {
      const card = subagentCard("subagent");
      try {
        card.raise(ID, "step-loom", { ...READ, message: "Allow Brain to run get_thread?", item });
        expect(
          card.view.container.querySelectorAll("[data-google-read-approval]"),
          "the card is in the step's drill-in",
        ).toHaveLength(1);
        expect(
          card.view.container.querySelector("[data-google-item]")?.getAttribute("data-google-item"),
          `SUBAGENT_CARD_ITEM: ${state}`,
        ).toBe(state);
        if (state === "named")
          expect(card.view.container.querySelector("[data-google-item-subject]")?.textContent).toBe(
            "The loom, again",
          );
      } finally {
        card.done();
      }
    }
  });

  test("the Google subagent and transcript cards send identical frames for every offered choice (#5288)", () => {
    for (const [name, choice, forSession] of [
      ["Allow once", "ALLOW_ONCE", false],
      ["Allow for this session, Brain", "ALLOW_ONCE", true],
      ["Always allow this thread, Google account", "ALLOW_RESOURCE_ALWAYS", false],
      ["Always allow reading any thread, Google account", "ALLOW_TOOL_ALWAYS", false],
      ["Don't allow", "DENY_ONCE", false],
    ] as const) {
      const frames = [];
      for (const location of ["main", "subagent"] as const) {
        const card = subagentCard(location);
        try {
          card.raise(ID, "step-loom");
          fireEvent.click(card.view.getByRole("button", { name }));
          expect(card.sent(), `GOOGLE_MIRROR_FRAME: ${location} ${choice}`).toEqual([
            {
              type: "tool_approval",
              toolUseId: ID,
              turnId: "turn-ithaca",
              updatedInput: { choice },
              ...(forSession ? { forSession: true } : {}),
              channel: "card",
            },
          ]);
          frames.push(card.sent());
        } finally {
          card.done();
        }
      }
      expect(frames[1]).toEqual(frames[0]);
    }
  });

  test("a Google drill-in excludes main-turn, sibling and unassociated cards even with the same tool name (#5288)", () => {
    const card = subagentCard("subagent");
    try {
      card.raise(ID, "step-loom");
      card.raise("google-read-main", "step-main");
      card.raise("google-read-hall", "step-hall");
      card.raise("google-read-unknown");
      expect(
        activeChat(card.root.stores.chat.getState())
          .messages.at(-1)!
          .toolCalls.filter((t) => t.approvalKind === "google"),
      ).toHaveLength(4);
      expect(
        card.view.container.querySelectorAll("[data-google-read-approval]"),
        "GOOGLE_SUBAGENT_ISOLATION",
      ).toHaveLength(1);
      fireEvent.click(card.view.getByRole("button", { name: "Allow once" }));
      expect(card.sent()).toEqual([
        {
          type: "tool_approval",
          toolUseId: ID,
          turnId: "turn-ithaca",
          updatedInput: { choice: "ALLOW_ONCE" },
          channel: "card",
        },
      ]);
      expect(
        card.view.container.querySelectorAll("[data-google-read-approval]"),
        "GOOGLE_OTHER_CARDS_STAY_OUTSIDE",
      ).toHaveLength(0);
    } finally {
      card.done();
    }
  });

  /** A root holding one pending Google read card, a socket that accepts, and the transcript drawing it. */
  function mount(input: Record<string, unknown> = READ) {
    const root = createBrainUiRoot({ storage: null });
    const sent: PermissionReply[] = [];
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        ID,
        "brain_google_gmail_read",
        input,
        "Allow Google to complete this mail read?",
        "google",
      );
    const decide = (
      drawn: ToolCall,
      approved: boolean,
      always?: boolean,
      google?: boolean | { choice: string; forSession?: boolean },
    ) =>
      replyToToolApproval(
        root,
        null,
        (message) => {
          sent.push(message);
          return true;
        },
        drawn,
        approved,
        always,
        google,
      );
    function Pending() {
      const calls = useChatStore((s) => activeChat(s).messages.at(-1)?.toolCalls ?? []);
      return (
        <>
          <ToolCallTimeline live toolCalls={calls} onApproval={decide} />
          <textarea data-composer aria-label="continue" />
        </>
      );
    }
    const view = render(
      <BrainUiProvider root={root}>
        <Pending />
      </BrainUiProvider>,
    );
    const tool = () =>
      activeChat(root.stores.chat.getState())
        .messages.at(-1)!
        .toolCalls.find((t) => t.id === ID)!;
    return { root, sent, view, tool };
  }

  test("each choice sends its own value, unchanged, and nothing else", () => {
    for (const [name, choice] of [
      ["Allow once", "ALLOW_ONCE"],
      ["Always allow this thread, Google account", "ALLOW_RESOURCE_ALWAYS"],
      ["Always allow reading any thread, Google account", "ALLOW_TOOL_ALWAYS"],
      ["Don't allow", "DENY_ONCE"],
    ] as const) {
      const { root, sent, view, tool } = mount();
      try {
        expect(
          view.container.querySelectorAll("[data-google-read-approval]"),
          "the kit card, not the generic one",
        ).toHaveLength(1);
        expect(view.container.querySelectorAll("[data-kit-approval-card]")).toHaveLength(0);
        fireEvent.click(view.getByRole("button", { name }));
        expect(sent, `GOOGLE_EXACT_CHOICE: ${choice}`).toEqual([
          { type: "tool_approval", toolUseId: ID, updatedInput: { choice }, channel: "card" },
        ]);
        expect(tool().status).toBe(choice === "DENY_ONCE" ? "denied" : "approved");
        expect(tool().googleAnswer).toEqual({ choice });
        expect(
          view.container.querySelector("[data-google-answered-line]"),
          "the card is one line once answered",
        ).not.toBeNull();
      } finally {
        view.unmount();
        root.dispose();
      }
    }
  });

  test("the session choice sends Allow once and asks the host to record the grant", () => {
    const { root, sent, view, tool } = mount();
    try {
      fireEvent.click(view.getByRole("button", { name: "Allow for this session, Brain" }));
      expect(sent, "GOOGLE_SESSION_GRANT").toEqual([
        {
          type: "tool_approval",
          toolUseId: ID,
          updatedInput: { choice: "ALLOW_ONCE" },
          forSession: true,
          channel: "card",
        },
      ]);
      expect(tool().googleAnswer).toEqual({ choice: "ALLOW_ONCE", forSession: true });
      expect(view.container.querySelector("[data-google-answered-line]")!.textContent).toMatch(
        /^Allowed for this session · Read thread · /,
      );
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("a bare allow, a choice the card did not offer, or a session grant the host did not offer sends nothing", () => {
    for (const [input, approved, google] of [
      [READ, true, undefined],
      [READ, true, { choice: "ALLOW_OWNER_ALWAYS" }],
      [READ, true, { choice: "ALLOW_TOOL_ALWAYS", forSession: true }],
      [{ ...READ, sessionGrant: false }, true, { choice: "ALLOW_ONCE", forSession: true }],
    ] as const) {
      const { root, sent, view, tool } = mount(input);
      try {
        expect(
          replyToToolApproval(
            root,
            null,
            (message) => {
              sent.push(message);
              return true;
            },
            tool(),
            approved,
            undefined,
            google,
          ),
          "GOOGLE_REFUSED_ANSWER",
        ).toBe(false);
        expect(sent).toEqual([]);
        expect(tool().status).toBe("pending_approval");
      } finally {
        view.unmount();
        root.dispose();
      }
    }
  });

  /** A live card (raised while the turn streams, not restored), its sends, and the transcript drawing it. */
  function live(connected: () => boolean = () => true) {
    const root = createBrainUiRoot({ storage: null });
    const sent: PermissionReply[] = [];
    root.stores.chat.getState().startAssistantMessage(null, "turn-loom");
    root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        ID,
        "brain_google_gmail_read",
        READ,
        undefined,
        "google",
        undefined,
        "turn-loom",
      );
    const decide = (
      drawn: ToolCall,
      approved: boolean,
      always?: boolean,
      google?: boolean | { choice: string; forSession?: boolean },
    ) =>
      replyToToolApproval(
        root,
        null,
        (message) => {
          if (!connected()) return false;
          sent.push(message);
          return true;
        },
        drawn,
        approved,
        always,
        google,
      );
    function Pending() {
      const calls = useChatStore((s) => activeChat(s).messages.at(-1)?.toolCalls ?? []);
      return (
        <>
          <ToolCallTimeline live toolCalls={calls} onApproval={decide} />
          <textarea data-composer aria-label="continue" />
        </>
      );
    }
    const view = render(
      <BrainUiProvider root={root}>
        <Pending />
      </BrainUiProvider>,
    );
    const tool = () =>
      activeChat(root.stores.chat.getState())
        .messages.at(-1)!
        .toolCalls.find((t) => t.id === ID)!;
    const line = () =>
      view.container.querySelector("[data-google-answered-line]")?.textContent ?? null;
    const resolve = (outcome: "granted" | "denied" | "expired" | "unknown") =>
      act(() =>
        root.stores.chat
          .getState()
          .applyToolResolution({ type: "tool_resolution", toolUseId: ID, outcome }),
      );
    return {
      root,
      sent,
      view,
      tool,
      line,
      resolve,
      done: () => {
        view.unmount();
        root.dispose();
      },
    };
  }

  test("a refused send leaves the mounted card pending, and a later tap is sent once", () => {
    let connected = false;
    const card = live(() => connected);
    try {
      expect(card.tool().restored, "a live card, not a restored one").toBeUndefined();
      const allow = card.view.getByRole("button", { name: "Allow once" });
      allow.focus();
      fireEvent.click(allow);
      expect(card.sent).toEqual([]);
      expect(card.tool().status, "REFUSED_SEND_STAYS_PENDING").toBe("pending_approval");
      expect(
        card.view.getByRole("button", { name: "Allow once" }),
        "the same control is still there",
      ).toBe(allow);
      expect(document.activeElement, "a refused decision keeps focus").toBe(allow);
      connected = true;
      fireEvent.click(allow);
      expect(card.sent, "REFUSED_SEND_RETRIES_ONCE").toEqual([
        {
          type: "tool_approval",
          toolUseId: ID,
          updatedInput: { choice: "ALLOW_ONCE" },
          channel: "card",
        },
      ]);
      expect(card.line()).toMatch(/^Allowed once · /);
      expect(document.activeElement, "focus moves on to the composer").toBe(
        card.view.getByLabelText("continue"),
      );
    } finally {
      card.done();
    }
  });

  test("a live card the host closes without an answer from here says how, and names no choice", () => {
    for (const [outcome, words] of [
      ["granted", "Answered on another device"],
      ["denied", "Answered on another device"],
      ["expired", "Ended without an answer"],
      ["unknown", "No longer waiting"],
    ] as const) {
      const card = live();
      try {
        card.resolve(outcome);
        expect(card.line(), `LIVE_CLOSURE: ${outcome}`).toMatch(
          new RegExp(`^${words} · Read thread · `),
        );
        expect(card.view.container.querySelector("[data-google-choices]")).toBeNull();
      } finally {
        card.done();
      }
    }
  });

  test("an answer given here is withdrawn when the host says the card had already closed, and kept when it was taken", () => {
    const late = live();
    try {
      fireEvent.click(
        late.view.getByRole("button", { name: "Always allow this thread, Google account" }),
      );
      expect(late.line()).toMatch(/^Always allowed this thread · /);
      late.resolve("expired");
      expect(late.line(), "RECONCILE_LATE_ANSWER").toMatch(/^Ended without an answer · /);
      expect(late.tool().googleAnswer).toBeUndefined();
    } finally {
      late.done();
    }
    const taken = live();
    try {
      fireEvent.click(taken.view.getByRole("button", { name: "Don't allow" }));
      taken.resolve("granted");
      expect(taken.line(), "RECONCILE_TAKEN_ANSWER").toMatch(/^Not allowed · Read thread · /);
      expect(taken.tool().googleAnswer).toEqual({ choice: "DENY_ONCE" });
    } finally {
      taken.done();
    }
  });

  test("a restored card closed by recovery takes the host's closure", () => {
    for (const [closure, words] of [
      ["answered", "Answered on another device"],
      ["ended", "Ended with the turn"],
      ["revoked", "No longer yours to answer"],
      ["unlisted", "No longer waiting"],
    ] as const) {
      const { root, view } = mount();
      try {
        act(() =>
          root.stores.chat.getState().closeRestoredApprovals(null, [{ toolUseId: ID, closure }]),
        );
        expect(
          view.container.querySelector("[data-google-answered-line]")?.textContent,
          `RESTORED_CLOSURE: ${closure}`,
        ).toMatch(new RegExp(`^${words} · `));
      } finally {
        view.unmount();
        root.dispose();
      }
    }
  });

  test("a restored card the host resolves takes the same words as a live one, and an unknown outcome claims nothing", () => {
    for (const [outcome, words] of [
      ["unknown", "No longer waiting"],
      ["expired", "Ended without an answer"],
      ["granted", "Answered on another device"],
    ] as const) {
      const { root, view, tool } = mount();
      try {
        expect(tool().restored).toBe(true);
        act(() =>
          root.stores.chat
            .getState()
            .applyToolResolution({ type: "tool_resolution", toolUseId: ID, outcome }),
        );
        expect(
          view.container.querySelector("[data-google-answered-line]")?.textContent,
          `RESTORED_RESOLUTION: ${outcome}`,
        ).toMatch(new RegExp(`^${words} · `));
        expect(
          view.container.querySelector("[data-google-choices]"),
          "nothing can be answered after the host resolved it",
        ).toBeNull();
      } finally {
        view.unmount();
        root.dispose();
      }
    }
  });

  test("from the socket to the wire: the Actions pane answers a delivered card with exactly the chosen value", async () => {
    globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({ storage: null });
    const release = root.connection.connect();
    let page: ReturnType<typeof render> | undefined;
    try {
      const socket = PageSocket.instances.at(-1)!;
      act(() => {
        socket.open();
        socket.deliver({ type: "text_delta", text: "Reading the loom thread." });
        root.connection.flushChatDeltas();
        socket.deliver({
          type: "tool_approval_request",
          toolUseId: ID,
          toolName: "brain_google_gmail_read",
          input: READ,
          kind: "google",
          description: "Allow Google to complete this mail read?",
        });
      });
      page = render(
        <BrainUiProvider root={root}>
          <ActivityPage />
        </BrainUiProvider>,
      );
      await act(flushPromises);
      expect(
        page.container.querySelectorAll("[data-google-read-approval]"),
        "the delivered frame reaches the Actions pane as the kit card",
      ).toHaveLength(1);
      fireEvent.keyDown(page.container.querySelector("[data-approval-card]")!, { key: "a" });
      const replies = () =>
        socket.sent
          .map((f) => JSON.parse(f) as Record<string, unknown>)
          .filter((f) => f.type === "tool_approval" || f.type === "tool_denial");
      expect(replies(), "no single-key answer on a Google card").toEqual([]);
      fireEvent.click(page.getByRole("button", { name: "Allow for this session, Brain" }));
      await act(flushPromises);
      expect(replies(), "ACTIONS_WIRE_FRAME").toEqual([
        {
          type: "tool_approval",
          toolUseId: ID,
          updatedInput: { choice: "ALLOW_ONCE" },
          forSession: true,
          channel: "card",
        },
      ]);
      expect(
        activeChat(root.stores.chat.getState())
          .messages.flatMap((m) => m.toolCalls)
          .find((t) => t.id === ID)?.googleAnswer,
      ).toEqual({ choice: "ALLOW_ONCE", forSession: true });
      expect(page.container.textContent).toContain("Allowed for this session");
      act(() => socket.deliver({ type: "tool_resolution", toolUseId: ID, outcome: "expired" }));
      await act(flushPromises);
      expect(page.container.textContent, "ACTIONS_RECEIPT_WITHDRAWN").toContain(
        "Ended without an answer",
      );
      expect(page.container.textContent).not.toContain("Allowed for this session");
    } finally {
      page?.unmount();
      release();
      root.dispose();
    }
  });

  /**
   * `READ` with three more choices (#5375): the two Always values Google
   * documents that no other fixture offers, which take Brain's labels whatever
   * Google calls them, and a value Brain does not know, drawn with Google's label.
   */
  const MORE_CHOICES = {
    ...READ,
    choices: [...READ.choices, "ALLOW_OWNER_ALWAYS", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_UNTIL_ITHACA"],
    labels: [
      ...READ.labels,
      "Always allow this owner",
      "Always allow this audience",
      "Allow until the ship reaches Ithaca",
    ],
  };

  /**
   * A card restored from history (#5383). The turn's message is history by
   * the time the host delivers the card again (#1259), so `requestToolApproval`
   * marks it restored and keeps the turn its request named as `approvalTurnId`.
   * The request enters where the SDK hands frames on
   * (`connection.handleServerMessage`), so the SDK, which also remembers a
   * request's turn and echoes it, holds none for this one, as when its
   * bounded request map has dropped the request (#5391). A turn in the frame
   * can only be the card's own. With `sourceToolUseId`, the card names the
   * subagent step that caused it, so that step's drill-in draws it (#5392).
   */
  function restoreGoogleCard(
    root: ReturnType<typeof createBrainUiRoot>,
    input: Record<string, unknown>,
    turnId: string | undefined,
    sourceToolUseId?: string,
  ) {
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage(chat.activeSessionId);
    root.connection.handleServerMessage({
      type: "tool_approval_request",
      toolUseId: ID,
      toolName: "brain_google_gmail_read",
      kind: "google",
      input,
      description: "Allow Google to complete this mail read?",
      ...(turnId ? { turnId } : {}),
      ...(sourceToolUseId ? { sourceToolUseId } : {}),
    });
  }

  /**
   * A card in a turn shell (#5392, R3). The answer is finished and the
   * owner's follow-up is the chat's last message, as when a replay ends on
   * the user's message (D52 §4), so no assistant message can hold the request
   * of the follow-up's turn: `requestToolApproval` opens a turn shell for it,
   * marks the card restored and keeps the turn its request named. As in
   * `restoreGoogleCard`, the request enters where the SDK hands frames on, so
   * the SDK holds no turn for it and a turn in the frame can only be the card's own.
   */
  function shellGoogleCard(
    root: ReturnType<typeof createBrainUiRoot>,
    input: Record<string, unknown>,
    turnId: string,
  ) {
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage(chat.activeSessionId);
    chat.addUserMessage(chat.activeSessionId, "And the shroud thread after it.");
    root.connection.handleServerMessage({
      type: "tool_approval_request",
      toolUseId: ID,
      toolName: "brain_google_gmail_read",
      kind: "google",
      input,
      description: "Allow Google to complete this mail read?",
      turnId,
    });
  }

  /** What the history replay of a reconciled answer holds (#5392, R4): the drawn text, or more of it. */
  const RECONCILED_TEXT = {
    drawn: "Reading the loom correspondence",
    history: "Reading the loom correspondence, then the shroud thread.",
  } as const;

  /**
   * A refused answer on the Actions pane, one row per control (#5355, #5366,
   * #5375): each Google choice `READ` offers, the "Don't allow" the card falls
   * back to when its input does not parse, and the choices only
   * `MORE_CHOICES` offers. Each row's send is refused once, then retried with
   * the socket open. The frame, resolution and receipt are what
   * `approvalOutcome` and `googleReceipt` give that control. The #5383 rows
   * press their control with Enter or Space, or answer a card restored from
   * history, whose frame carries the turn the restored record keeps, if any.
   * The #5392 rows press the session choice, the `MORE_CHOICES` values and the
   * fallback with Enter or Space; answer a restored malformed card, whose
   * plain denial carries the restored record's turn (`approvalOutcome`);
   * answer a card another open chat raised, which `decideApproval` resolves
   * on that chat's buffer and whose frame carries the turn the client echoes
   * from the request it received; and answer a card in a turn shell. The
   * #5405 row answers another chat's card that a reconnect's history replay
   * kept, which keeps no turn, after the reconnect left the SDK none to echo.
   */
  const REFUSED_ACTIONS_ANSWERS: ReadonlyArray<{
    /** The row's tag in every assertion name. */
    row: string;
    title: string;
    control: string;
    input: Record<string, unknown>;
    /** This row's card is put in the store, where the socket handler puts a Google card the client keeps but cannot read (#5478). */
    fromStore?: true;
    /** The card's input does not parse, so it offers only the fallback "Don't allow" (#5392: a restored card). */
    fallback?: true;
    /** Pressed with this key, through the kit `Button`'s own handler, rather than clicked (#5383). */
    key?: "Enter" | " ";
    /** Restored from history, with the turn its request named, if any (#5383). */
    restored?: { turnId?: string };
    /** Raised in a turn shell, by a request naming this turn (#5392, `shellGoogleCard`). */
    shell?: { turnId: string };
    /** Raised by this other saved chat, open on this device but not in view, while its turn runs (#5392). */
    chat?: string;
    /**
     * With `chat`: restored with its turn, then kept by the history replay that follows a reconnect, which holds
     * the drawn text and not the card (#5405, C2). `mergeLive` keeps the drawn copy, and the card keeps no turn.
     */
    reconciled?: true;
    frame: Extract<PermissionReply, { type: "tool_approval" | "tool_denial" }>;
    status: "approved" | "denied";
    answer: { choice: string; forSession?: boolean } | undefined;
    receipt: { text: string; target: string; effect: string };
  }> = [
    {
      row: "ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      input: READ,
      title:
        "the Actions pane keeps a Google read card and its focus when the answer cannot be sent, and sends the retry once (#5355)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE", forSession: true },
      receipt: {
        text: "Allowed for this session",
        target: "brain_google_gmail_read",
        effect: "google_read",
      },
    },
    {
      row: "ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      title:
        'the Actions pane keeps a Google read card and its focus when "Allow once" cannot be sent, and sends the retry once (#5366)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      receipt: { text: "Allowed once", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow this thread" cannot be sent, and sends the retry once (#5366)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow reading any thread" cannot be sent, and sends the retry once (#5366)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "DENY_ONCE",
      control: "Don't allow",
      input: READ,
      title:
        'the Actions pane keeps a Google read card and its focus when "Don\'t allow" cannot be sent, and sends the retry once (#5366)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "DENY_ONCE" },
        channel: "card",
      },
      status: "denied",
      answer: { choice: "DENY_ONCE" },
      receipt: { text: "Not allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fromStore: true,
      title:
        'the Actions pane keeps a malformed Google read card and its focus when its fallback "Don\'t allow" cannot be sent, and sends the retry once (#5366)',
      frame: { type: "tool_denial", toolUseId: ID, message: "Denied by user", channel: "card" },
      status: "denied",
      answer: undefined,
      receipt: { text: "Denied", target: "brain_google_gmail_read", effect: "tool_denial" },
    },
    {
      row: "ALLOW_OWNER_ALWAYS",
      control: "Always allow this owner's items, Google account",
      input: MORE_CHOICES,
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow this owner\'s items" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_OWNER_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_OWNER_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "ALLOW_AUDIENCE_ALWAYS",
      control: "Always allow for this audience, Google account",
      input: MORE_CHOICES,
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow for this audience" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_AUDIENCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_AUDIENCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "ALLOW_UNTIL_ITHACA",
      control: "Allow until the ship reaches Ithaca, Google's words",
      input: MORE_CHOICES,
      title:
        "the Actions pane keeps a Google read card and its focus when a choice Brain does not know cannot be sent, and sends the retry once (#5375)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_UNTIL_ITHACA" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_UNTIL_ITHACA" },
      receipt: { text: "Answered", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Enter ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      key: "Enter",
      title:
        'the Actions pane keeps a Google read card and its focus when "Allow once" pressed with Enter cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      receipt: { text: "Allowed once", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Space DENY_ONCE",
      control: "Don't allow",
      input: READ,
      key: " ",
      title:
        'the Actions pane keeps a Google read card and its focus when "Don\'t allow" pressed with Space cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "DENY_ONCE" },
        channel: "card",
      },
      status: "denied",
      answer: { choice: "DENY_ONCE" },
      receipt: { text: "Not allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Enter ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      key: "Enter",
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow this thread" pressed with Enter cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Space ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      key: " ",
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow reading any thread" pressed with Space cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions restored with a turn ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      restored: { turnId: "turn-ithaca" },
      title:
        "the Actions pane keeps a Google read card restored from history and its focus when an answer cannot be sent, and the retry carries the card's own turn (#5383)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions restored without a turn ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      restored: {},
      title:
        "the Actions pane keeps a Google read card restored from history with no turn and its focus when an answer cannot be sent, and the retry names no turn (#5383)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      receipt: { text: "Allowed once", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Space ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      input: READ,
      key: " ",
      title:
        'the Actions pane keeps a Google read card and its focus when "Allow for this session" pressed with Space cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE", forSession: true },
      receipt: {
        text: "Allowed for this session",
        target: "brain_google_gmail_read",
        effect: "google_read",
      },
    },
    {
      row: "Actions keyboard Enter ALLOW_OWNER_ALWAYS",
      control: "Always allow this owner's items, Google account",
      input: MORE_CHOICES,
      key: "Enter",
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow this owner\'s items" pressed with Enter cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_OWNER_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_OWNER_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Space ALLOW_AUDIENCE_ALWAYS",
      control: "Always allow for this audience, Google account",
      input: MORE_CHOICES,
      key: " ",
      title:
        'the Actions pane keeps a Google read card and its focus when "Always allow for this audience" pressed with Space cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_AUDIENCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_AUDIENCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Enter ALLOW_UNTIL_ITHACA",
      control: "Allow until the ship reaches Ithaca, Google's words",
      input: MORE_CHOICES,
      key: "Enter",
      title:
        "the Actions pane keeps a Google read card and its focus when a choice Brain does not know pressed with Enter cannot be sent, and sends the retry once (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_UNTIL_ITHACA" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_UNTIL_ITHACA" },
      receipt: { text: "Answered", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions keyboard Enter fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fromStore: true,
      key: "Enter",
      title:
        'the Actions pane keeps a malformed Google read card and its focus when its fallback "Don\'t allow" pressed with Enter cannot be sent, and sends the retry once (#5392)',
      frame: { type: "tool_denial", toolUseId: ID, message: "Denied by user", channel: "card" },
      status: "denied",
      answer: undefined,
      receipt: { text: "Denied", target: "brain_google_gmail_read", effect: "tool_denial" },
    },
    {
      row: "Actions restored with a turn fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fallback: true,
      restored: { turnId: "turn-ithaca" },
      title:
        "the Actions pane keeps a malformed Google read card restored from history and its focus when its fallback \"Don't allow\" cannot be sent, and the retried denial carries the card's own turn (#5392)",
      frame: {
        type: "tool_denial",
        toolUseId: ID,
        message: "Denied by user",
        turnId: "turn-ithaca",
        channel: "card",
      },
      status: "denied",
      answer: undefined,
      receipt: { text: "Denied", target: "brain_google_gmail_read", effect: "tool_denial" },
    },
    {
      row: "Actions another chat ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      chat: "sparta00",
      title:
        "the Actions pane keeps another chat's Google read card and its focus when an answer cannot be sent, and the retry carries that chat's turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-sparta",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions turn shell ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      shell: { turnId: "turn-shroud" },
      title:
        "the Actions pane keeps a Google read card in a turn shell and its focus when an answer cannot be sent, and the retry carries the card's own turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-shroud",
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      receipt: { text: "Allowed once", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "Actions another chat reconciled ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      chat: "sparta00",
      reconciled: true,
      title:
        "the Actions pane keeps another chat's Google read card a reconnect's history replay kept, and its focus, when an answer cannot be sent, and the retry names no turn (#5405)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
  ];

  for (const row of REFUSED_ACTIONS_ANSWERS)
    test(row.title, async () => {
      const named = (name: string) => `${name}: ${row.row}`;
      // A run's detail is open, so its evidence rail draws the last decision's
      // receipt even while cards are still pending in the list.
      installActivityFetch((url) =>
        url.includes("/activity/runs/run-5355?")
          ? Response.json(activityDetail("run-5355", "Loom thread read"))
          : undefined,
      );
      history.replaceState(null, "", "#/activity/run-5355");
      globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
      const root = createBrainUiRoot({ storage: null });
      const release = root.connection.connect();
      let page: ReturnType<typeof render> | undefined;
      try {
        const first = PageSocket.instances.at(-1)!;
        // The page's socket: a new one once a reconnect has replaced it (#5405).
        let socket = first;
        /** With `reconciled`: the drawn message's id, and the turn the card was restored with, before the reconnect. */
        let drawn: string | undefined, restoredTurn: string | undefined;
        // 1. The row's Google read card, then a second approval card for focus to move on to.
        act(() => {
          socket.open();
          socket.deliver({ type: "text_delta", text: "Reading the loom thread." });
          root.connection.flushChatDeltas();
          const chat = root.stores.chat.getState();
          if (row.restored) restoreGoogleCard(root, row.input, row.restored.turnId);
          else if (row.shell) shellGoogleCard(root, row.input, row.shell.turnId);
          else if (row.chat) {
            // Another saved chat, open on this device: its history opens its buffer,
            // and its own turn raises the card while the draft stays in view.
            const scope = { sessionId: row.chat, turnId: "turn-sparta" };
            socket.deliver({ type: "session_history", sessionId: row.chat, messages: [] });
            socket.deliver({
              type: "text_delta",
              text: "Reading the loom thread for Sparta.",
              ...scope,
            });
            root.connection.flushChatDeltas();
            // #5405, C2: the turn's message is history by the time the host delivers the card (#1259), so it is restored with its request's turn.
            if (row.reconciled) chat.finishAssistantMessage(row.chat);
            socket.deliver({
              type: "tool_approval_request",
              toolUseId: ID,
              toolName: "brain_google_gmail_read",
              input: row.input,
              kind: "google",
              description: "Allow Google to complete this mail read?",
              ...scope,
            });
            if (row.reconciled) {
              const buffer = root.stores.chat.getState().buffers[row.chat]!;
              drawn = buffer.messages.at(-1)!.id;
              restoredTurn = buffer.messages
                .flatMap((m) => m.toolCalls)
                .find((t) => t.id === ID)?.approvalTurnId;
              // The socket closes under the page and the page connects again: the SDK forgets every request's turn.
              socket.close();
              root.connection.reconnectNow();
              socket = PageSocket.instances.at(-1)!;
              socket.open();
              // The host replays the chat's history, which holds the drawn text and not the card.
              socket.deliver({
                type: "session_history",
                sessionId: row.chat,
                messages: [
                  {
                    role: "assistant",
                    content: "Reading the loom thread for Sparta.",
                    toolCalls: [],
                    turnId: "turn-sparta",
                  },
                ],
              });
            }
          } else if (row.fromStore)
            chat.requestToolApproval(
              chat.activeSessionId,
              ID,
              "brain_google_gmail_read",
              row.input,
              "Allow Google to complete this mail read?",
              "google",
            );
          else
            socket.deliver({
              type: "tool_approval_request",
              toolUseId: ID,
              toolName: "brain_google_gmail_read",
              input: row.input,
              kind: "google",
              description: "Allow Google to complete this mail read?",
            });
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: "t2",
            toolName: "Write",
            input: {},
            kind: "tool",
          });
        });
        page = render(
          <BrainUiProvider root={root}>
            <ActivityPage />
          </BrainUiProvider>,
        );
        await act(flushPromises);
        const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
        expect(cards, named("both cards are listed")).toHaveLength(2);
        if (row.fromStore || row.fallback) {
          expect(
            cards[0]!.querySelector("[data-google-read-approval]"),
            named("input that does not parse draws no kit card"),
          ).toBeNull();
          // The fallback is the kit's unreadable card, as in the chat (#5548), which may print its deny key after the label.
          expect(
            cards[0]!.querySelector("[data-google-unreadable-approval]"),
            named("the fallback is the kit's unreadable card"),
          ).not.toBeNull();
          expect(
            [...cards[0]!.querySelectorAll('[role="button"]')].map(
              (b) => b.getAttribute("aria-label") ?? b.textContent,
            ),
            named("the fallback offers only Don't allow"),
          ).toEqual(["Don't allow"]);
        } else {
          expect(
            cards[0]!.querySelector("[data-google-read-approval]"),
            named("the Google read card comes first"),
          ).not.toBeNull();
        }
        const pressed = page.getByRole("button", { name: row.control });
        expect(
          cards[0]!.contains(pressed),
          named("the pressed control is on the Google card"),
        ).toBe(true);
        pressed.id = "google-choice";
        cards[1]!.id = "google-next";
        const replies = () =>
          socket.sent
            .map((f) => JSON.parse(f) as PermissionReply)
            .filter((f) => f.type === "tool_approval" || f.type === "tool_denial");
        /** The buffer holding the card: the chat in view, or the other chat that raised it (#5392). */
        const holder = () =>
          row.chat
            ? root.stores.chat.getState().buffers[row.chat]!
            : activeChat(root.stores.chat.getState());
        const tool = () =>
          holder()
            .messages.flatMap((m) => m.toolCalls)
            .find((t) => t.id === ID)!;
        if (row.restored) {
          expect(tool().restored, named("the card is restored from history")).toBe(true);
          expect(
            tool().approvalTurnId,
            named("the restored record keeps the turn its request named"),
          ).toBe(row.restored.turnId);
        }
        if (row.shell) {
          expect(
            holder().messages.find((m) => m.toolCalls.some((t) => t.id === ID))?.turnShell,
            named("the card opens a turn shell"),
          ).toBe(true);
          expect(tool().restored, named("the shell's card is marked restored")).toBe(true);
          expect(
            tool().approvalTurnId,
            named("the shell's card keeps the turn its request named"),
          ).toBe(row.shell.turnId);
        }
        if (row.chat) {
          expect(
            root.stores.chat.getState().activeSessionId,
            named("the draft stays in view"),
          ).toBeNull();
          expect(
            activeChat(root.stores.chat.getState()).messages.some((m) =>
              m.toolCalls.some((t) => t.id === ID),
            ),
            named("the card is not the draft's"),
          ).toBe(false);
          if (row.reconciled) {
            expect(
              socket !== first && PageSocket.instances.at(-1) === socket,
              named("the page connected again on a new socket"),
            ).toBe(true);
            expect(
              restoredTurn,
              named("the card was restored with the turn its request named"),
            ).toBe("turn-sparta");
            const kept = holder().messages;
            expect(
              kept.length === 1 && kept[0]!.id === drawn,
              named("GOOGLE_ACTIONS_REPLAY_KEEPS_THE_DRAWN_MESSAGE"),
            ).toBe(true);
            expect(tool().status, named("the replay keeps the card pending")).toBe(
              "pending_approval",
            );
            expect(tool().restored, named("the kept card is marked restored")).toBe(true);
            expect(
              tool().approvalTurnId,
              named("GOOGLE_ACTIONS_KEPT_CARD_HAS_NO_TURN"),
            ).toBeUndefined();
          } else
            expect(
              tool().restored,
              named("the other chat's card is live, not restored"),
            ).toBeUndefined();
          expect(cards[0]!.textContent, named("the card names the chat that raised it")).toContain(
            `session ${row.chat}`,
          );
        }
        // A click, or the key on the control itself, so the kit Button's own handler runs (#5289).
        const press = () =>
          row.key ? fireEvent.keyDown(pressed, { key: row.key }) : fireEvent.click(pressed);
        const evidence = () =>
          page!.container.querySelector<HTMLElement>('aside[aria-label="Run evidence"]')
            ?.textContent ?? null;
        /** A receipt as `InlineToast` prints it: the words, what they name, the effect. */
        const receiptOf = (toast: Element | undefined) => {
          const words = toast?.children[1];
          return {
            text: words?.firstChild?.textContent,
            target: words?.lastElementChild?.textContent,
            effect: toast?.children[2]?.textContent,
          };
        };
        const rail = 'aside[aria-label="Run evidence"]';
        /** The rail's last-decision receipt. */
        const lastDecision = () =>
          receiptOf([...page!.container.querySelectorAll(`${rail} [aria-live="polite"]`)].at(-1));
        /** The list's own toasts, outside the rail, which repeats the same receipt. */
        const listToasts = () =>
          [...page!.container.querySelectorAll('[aria-live="polite"]')].filter(
            (el) => !el.closest(rail),
          );
        expect(evidence(), named("the run's evidence rail is drawn")).toContain("Trace");
        expect(evidence(), named("no decision yet")).not.toContain("Last decision");

        // 2. The socket closes: the shared WS send refuses every frame.
        socket.readyState = 3;
        // 3. The row's control is pressed.
        pressed.focus();
        press();
        // 4. Nothing sent, nothing recorded, no receipt, the card still pending, focus kept.
        expect(replies(), named("a refused Google answer puts nothing on the wire")).toEqual([]);
        expect(tool().status, named("GOOGLE_ACTIONS_REFUSED_STAYS_PENDING")).toBe(
          "pending_approval",
        );
        expect(
          tool().googleAnswer,
          named("a refused Google answer records no answer"),
        ).toBeUndefined();
        expect(evidence(), named("GOOGLE_ACTIONS_REFUSED_NO_RECEIPT")).not.toContain(
          "Last decision",
        );
        expect(
          page.container.querySelectorAll("[data-approval-card]"),
          named("both cards stay"),
        ).toHaveLength(2);
        expect(
          page.getByRole("button", { name: row.control }),
          named("the same control is still there"),
        ).toBe(pressed);
        expect(document.activeElement?.id, named("GOOGLE_ACTIONS_REFUSED_KEEPS_FOCUS")).toBe(
          "google-choice",
        );

        // 5. The socket reopens, and the same control is pressed again.
        socket.readyState = 1;
        press();
        await act(flushPromises);
        // 6. Exactly one frame with the row's payload, its resolution and receipt, focus on the next card.
        expect(replies(), named("GOOGLE_ACTIONS_RETRY_SENT_ONCE")).toEqual([row.frame]);
        expect(tool().status, named("the accepted answer resolves the card")).toBe(row.status);
        expect(
          tool().googleAnswer,
          named("the resolution records exactly the chosen value"),
        ).toEqual(row.answer);
        expect(
          page.container.querySelectorAll("[data-approval-card]"),
          named("only the second card is left"),
        ).toHaveLength(1);
        expect(document.activeElement?.id, named("GOOGLE_ACTIONS_ACCEPTED_MOVES_FOCUS")).toBe(
          "google-next",
        );
        expect(
          lastDecision(),
          named("the evidence rail draws the accepted answer's receipt"),
        ).toEqual(row.receipt);
        // The receipt is drawn once the list drains: the reader stays on Needs
        // you, the second card is answered elsewhere, and the toast names the answer.
        fireEvent.click(page.getByRole("tab", { name: /^needs you/ }));
        act(() => socket.deliver({ type: "tool_resolution", toolUseId: "t2", outcome: "granted" }));
        await act(flushPromises);
        expect(
          page.container.querySelectorAll("[data-approval-card]"),
          named("the list drains once the second card closes"),
        ).toHaveLength(0);
        expect(listToasts().map(receiptOf), named("GOOGLE_ACTIONS_RECEIPT")).toEqual([row.receipt]);
        expect(replies(), named("closing the second card sends nothing more")).toHaveLength(1);
      } finally {
        page?.unmount();
        release();
        root.dispose();
      }
    });

  /** What the transcript's answered line says after its first words: the operation and the first line of Google's message. */
  const LINE_AFTER = " · Read thread · Read the thread The loom, again · Penelope · 12 Jul";

  /**
   * A refused answer on the transcript and in a subagent's drill-in (#5375),
   * one row per control. Both draw `GoogleReadApproval`, answered through
   * `replyToToolApproval` and the root's shared send, as the chat page does.
   * Each row's send is refused once, then retried with the socket open. A
   * choice's frame is what `googleReadApprovalFrame` gives it, with the turn
   * the client echoes from the request it received; the fallback's is the
   * plain denial, and its card never came through the client, so no turn is
   * echoed. The line is what the kit card's `answeredWords` gives the choice,
   * or `Chose` and the drawn label for a value Brain does not know. The
   * drill-in draws only pending cards and the fallback draws nothing once
   * answered: no line. The #5383 rows press their control with Enter or
   * Space, or answer a card restored from history, whose frame carries the
   * turn the restored record keeps, if any, and no echoed one. The #5392 rows
   * press the session choice, the `MORE_CHOICES` values and the fallback with
   * Enter or Space; answer a restored malformed card, whose plain denial
   * `replyToToolApproval` builds without the restored record's turn; answer
   * in the drill-in by key and on a restored card; answer in a saved chat;
   * answer a card in a turn shell; and answer a card that a reconnect's
   * history replay kept (`mergeLive`), which keeps no turn of its own, after
   * the reconnect left the SDK no turn to echo. The #5405 rows answer such a
   * card once the host has announced it again, which the store's holder
   * branch of `requestToolApproval` keeps restored and gives the new
   * request's turn; and answer a card on the real `ChatPage`, whose own
   * `handleToolApproval` tells the card whether its answer was refused.
   */
  const REFUSED_CARD_ANSWERS: ReadonlyArray<{
    /** `"chat page"` draws the real `ChatPage` (#5405), whose transcript draws the card. */
    surface: "transcript" | "drill-in" | "chat page";
    /** The row's tag in every assertion name, after its surface. */
    row: string;
    title: string;
    control: string;
    input: Record<string, unknown>;
    /** This row's card is put in the store, where the socket handler puts a Google card the client keeps but cannot read (#5478). */
    fromStore?: true;
    /** The card's input does not parse, so it offers only the fallback "Don't allow" (#5392: a restored card). */
    fallback?: true;
    /** Pressed with this key, through the kit `Button`'s own handler, rather than clicked (#5383). */
    key?: "Enter" | " ";
    /** Restored from history, with the turn its request named, if any (#5383). */
    restored?: { turnId?: string };
    /** Raised in a turn shell, by a request naming this turn (#5392, `shellGoogleCard`). */
    shell?: { turnId: string };
    /** The saved chat in view, rather than the draft (#5392). */
    chat?: string;
    /**
     * Restored with its turn, then kept by the history replay that follows a
     * reconnect, which lacks it (#5392, R4): the replay holds the drawn text,
     * so `mergeLive` keeps the drawn copy, or more, so it keeps the history's.
     */
    reconciled?: keyof typeof RECONCILED_TEXT;
    /**
     * Once the replay kept it, the host announces the card again with this turn (#5405, C1). The store already
     * holds it, so its holder branch of `requestToolApproval` answers: the card stays restored and takes the turn.
     */
    again?: string;
    frame: Extract<PermissionReply, { type: "tool_approval" | "tool_denial" }>;
    status: "approved" | "denied";
    answer: { choice: string; forSession?: boolean } | undefined;
    /** The answered line drawn in the card's place, or `null` where the surface draws none. */
    line: string | null;
  }> = [
    {
      surface: "transcript",
      row: "ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      input: READ,
      title:
        'the transcript keeps a Google read card and its focus when "Allow for this session" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE", forSession: true },
      line: `Allowed for this session${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      title:
        'the transcript keeps a Google read card and its focus when "Always allow this thread" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      title:
        'the transcript keeps a Google read card and its focus when "Always allow reading any thread" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: `Always allowed reading any thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "DENY_ONCE",
      control: "Don't allow",
      input: READ,
      title:
        'the transcript keeps a Google read card and its focus when "Don\'t allow" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "DENY_ONCE" },
        channel: "card",
      },
      status: "denied",
      answer: { choice: "DENY_ONCE" },
      line: `Not allowed${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fromStore: true,
      title:
        'the transcript keeps a malformed Google read card and its focus when its fallback "Don\'t allow" cannot be sent, and sends the retry once (#5375)',
      frame: { type: "tool_denial", toolUseId: ID, message: "Denied by user", channel: "card" },
      status: "denied",
      answer: undefined,
      line: null,
    },
    {
      surface: "transcript",
      row: "ALLOW_OWNER_ALWAYS",
      control: "Always allow this owner's items, Google account",
      input: MORE_CHOICES,
      title:
        'the transcript keeps a Google read card and its focus when "Always allow this owner\'s items" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_OWNER_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_OWNER_ALWAYS" },
      line: `Always allowed this owner's items${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "ALLOW_AUDIENCE_ALWAYS",
      control: "Always allow for this audience, Google account",
      input: MORE_CHOICES,
      title:
        'the transcript keeps a Google read card and its focus when "Always allow for this audience" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_AUDIENCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_AUDIENCE_ALWAYS" },
      line: `Always allowed for this audience${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "ALLOW_UNTIL_ITHACA",
      control: "Allow until the ship reaches Ithaca, Google's words",
      input: MORE_CHOICES,
      title:
        "the transcript keeps a Google read card and its focus when a choice Brain does not know cannot be sent, and sends the retry once (#5375)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_UNTIL_ITHACA" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_UNTIL_ITHACA" },
      line: `Chose Allow until the ship reaches Ithaca${LINE_AFTER}`,
    },
    {
      surface: "drill-in",
      row: "ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      input: READ,
      title:
        'a subagent\'s drill-in keeps a Google read card and its focus when "Allow for this session" cannot be sent, and sends the retry once (#5375)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE", forSession: true },
      line: null,
    },
    {
      surface: "drill-in",
      row: "fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fromStore: true,
      title:
        "a subagent's drill-in keeps a malformed Google read card and its focus when its fallback \"Don't allow\" cannot be sent, and sends the retry once (#5375)",
      frame: { type: "tool_denial", toolUseId: ID, message: "Denied by user", channel: "card" },
      status: "denied",
      answer: undefined,
      line: null,
    },
    {
      surface: "transcript",
      row: "keyboard Enter ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      key: "Enter",
      title:
        'the transcript keeps a Google read card and its focus when "Allow once" pressed with Enter cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      line: `Allowed once${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Space DENY_ONCE",
      control: "Don't allow",
      input: READ,
      key: " ",
      title:
        'the transcript keeps a Google read card and its focus when "Don\'t allow" pressed with Space cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "DENY_ONCE" },
        channel: "card",
      },
      status: "denied",
      answer: { choice: "DENY_ONCE" },
      line: `Not allowed${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Enter ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      key: "Enter",
      title:
        'the transcript keeps a Google read card and its focus when "Always allow this thread" pressed with Enter cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Space ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      key: " ",
      title:
        'the transcript keeps a Google read card and its focus when "Always allow reading any thread" pressed with Space cannot be sent, and sends the retry once (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: `Always allowed reading any thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "restored with a turn ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      restored: { turnId: "turn-ithaca" },
      title:
        "the transcript keeps a Google read card restored from history and its focus when an answer cannot be sent, and the retry carries the card's own turn (#5383)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "restored without a turn ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      restored: {},
      title:
        "the transcript keeps a Google read card restored from history with no turn and its focus when an answer cannot be sent, and the retry names no turn (#5383)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      line: `Allowed once${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Enter ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      input: READ,
      key: "Enter",
      title:
        'the transcript keeps a Google read card and its focus when "Allow for this session" pressed with Enter cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE", forSession: true },
      line: `Allowed for this session${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Space ALLOW_OWNER_ALWAYS",
      control: "Always allow this owner's items, Google account",
      input: MORE_CHOICES,
      key: " ",
      title:
        'the transcript keeps a Google read card and its focus when "Always allow this owner\'s items" pressed with Space cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_OWNER_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_OWNER_ALWAYS" },
      line: `Always allowed this owner's items${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Enter ALLOW_AUDIENCE_ALWAYS",
      control: "Always allow for this audience, Google account",
      input: MORE_CHOICES,
      key: "Enter",
      title:
        'the transcript keeps a Google read card and its focus when "Always allow for this audience" pressed with Enter cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_AUDIENCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_AUDIENCE_ALWAYS" },
      line: `Always allowed for this audience${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Space ALLOW_UNTIL_ITHACA",
      control: "Allow until the ship reaches Ithaca, Google's words",
      input: MORE_CHOICES,
      key: " ",
      title:
        "the transcript keeps a Google read card and its focus when a choice Brain does not know pressed with Space cannot be sent, and sends the retry once (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_UNTIL_ITHACA" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_UNTIL_ITHACA" },
      line: `Chose Allow until the ship reaches Ithaca${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "keyboard Space fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fromStore: true,
      key: " ",
      title:
        'the transcript keeps a malformed Google read card and its focus when its fallback "Don\'t allow" pressed with Space cannot be sent, and sends the retry once (#5392)',
      frame: { type: "tool_denial", toolUseId: ID, message: "Denied by user", channel: "card" },
      status: "denied",
      answer: undefined,
      line: null,
    },
    {
      surface: "transcript",
      row: "restored with a turn fallback Don't allow",
      control: "Don't allow",
      input: { ...READ, choices: [] },
      fallback: true,
      restored: { turnId: "turn-ithaca" },
      title:
        "the transcript keeps a malformed Google read card restored from history and its focus when its fallback \"Don't allow\" cannot be sent, and the retried denial carries the card's own turn (#5392, #5404)",
      frame: {
        type: "tool_denial",
        toolUseId: ID,
        message: "Denied by user",
        turnId: "turn-ithaca",
        channel: "card",
      },
      status: "denied",
      answer: undefined,
      line: null,
    },
    {
      surface: "drill-in",
      row: "keyboard Enter ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      key: "Enter",
      title:
        'a subagent\'s drill-in keeps a Google read card and its focus when "Allow once" pressed with Enter cannot be sent, and sends the retry once (#5392)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      line: null,
    },
    {
      surface: "drill-in",
      row: "keyboard Space DENY_ONCE",
      control: "Don't allow",
      input: READ,
      key: " ",
      title:
        "a subagent's drill-in keeps a Google read card and its focus when \"Don't allow\" pressed with Space cannot be sent, and sends the retry once (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "DENY_ONCE" },
        channel: "card",
      },
      status: "denied",
      answer: { choice: "DENY_ONCE" },
      line: null,
    },
    {
      surface: "drill-in",
      row: "restored with a turn ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      restored: { turnId: "turn-ithaca" },
      title:
        "a subagent's drill-in keeps a Google read card restored from history and its focus when an answer cannot be sent, and the retry carries the card's own turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: null,
    },
    {
      surface: "transcript",
      row: "saved chat ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      chat: "ithaca00",
      title:
        "a saved chat's transcript keeps a Google read card and its focus when an answer cannot be sent, and sends the retry once (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "turn shell ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      shell: { turnId: "turn-shroud" },
      title:
        "the transcript keeps a Google read card in a turn shell and its focus when an answer cannot be sent, and the retry carries the card's own turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-shroud",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "saved chat reconciled, drawn copy kept, ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      chat: "ithaca00",
      reconciled: "drawn",
      title:
        "a saved chat's transcript keeps a Google read card a reconnect's history replay kept from the drawn copy, and its focus, when an answer cannot be sent, and the retry names no turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      line: `Allowed once${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "saved chat reconciled, history's copy kept, ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      input: READ,
      chat: "ithaca00",
      reconciled: "history",
      title:
        "a saved chat's transcript keeps a Google read card a reconnect's history replay added to the history's copy, and its focus, when an answer cannot be sent, and the retry names no turn (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: `Always allowed reading any thread${LINE_AFTER}`,
    },
    {
      surface: "transcript",
      row: "saved chat reconciled, announced again, ALLOW_RESOURCE_ALWAYS",
      control: "Always allow this thread, Google account",
      input: READ,
      chat: "ithaca00",
      reconciled: "drawn",
      again: "turn-ithaca",
      title:
        "a saved chat's transcript keeps a Google read card the host announced again after a reconnect's history replay kept it, and its focus, when an answer cannot be sent, and the retry carries the turn the new request named (#5405)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_RESOURCE_ALWAYS" },
      line: `Always allowed this thread${LINE_AFTER}`,
    },
    {
      surface: "chat page",
      row: "ALLOW_ONCE",
      control: "Allow once",
      input: READ,
      title:
        'the chat page keeps a Google read card and its focus when "Allow once" cannot be sent, and sends the retry once (#5405)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        channel: "card",
      },
      status: "approved",
      answer: { choice: "ALLOW_ONCE" },
      line: `Allowed once${LINE_AFTER}`,
    },
  ];

  for (const row of REFUSED_CARD_ANSWERS)
    test(row.title, async () => {
      const named = (name: string) => `${name}: ${row.surface} ${row.row}`;
      const card = subagentCard(
        row.surface === "transcript"
          ? "transcript"
          : row.surface === "chat page"
            ? "page"
            : "subagent",
        true,
        row.chat ?? null,
      );
      try {
        const tool = () =>
          activeChat(card.root.stores.chat.getState())
            .messages.flatMap((m) => m.toolCalls)
            .find((t) => t.id === ID)!;
        // 1. The row's Google read card: raised during the subagent's step, restored from history,
        // in a turn shell, or kept by a history replay.
        if (row.restored) {
          const { turnId } = row.restored;
          act(() =>
            restoreGoogleCard(
              card.root,
              row.input,
              turnId,
              row.surface === "drill-in" ? "step-loom" : undefined,
            ),
          );
        } else if (row.shell) {
          const { turnId } = row.shell;
          act(() => shellGoogleCard(card.root, row.input, turnId));
        } else if (row.reconciled) {
          // The turn's message is history, and the host delivers the card again (#1259):
          // restored, with its request's turn, which the SDK also records.
          act(() => card.root.stores.chat.getState().finishAssistantMessage(row.chat!));
          card.raise(ID, "step-loom", row.input);
          expect(tool().restored, named("the card is restored from history")).toBe(true);
          expect(
            tool().approvalTurnId,
            named("the restored record keeps the turn its request named"),
          ).toBe("turn-ithaca");
          const drawn = activeChat(card.root.stores.chat.getState()).messages.at(-1)!;
          // The socket closes under the page and the page connects again: the SDK
          // forgets every request's turn. The host then replays the chat's history,
          // which has the answer and not the card.
          expect(card.reconnect(), named("the page connects again on a new socket")).toBe(true);
          act(() =>
            card.socket.deliver({
              type: "session_history",
              sessionId: row.chat,
              messages: [
                {
                  role: "assistant",
                  content: RECONCILED_TEXT[row.reconciled!],
                  toolCalls: [],
                  turnId: "turn-ithaca",
                },
              ],
            }),
          );
          const kept = activeChat(card.root.stores.chat.getState()).messages;
          expect(
            kept.length === 1 && kept[0]!.id === drawn.id,
            named("the replay keeps the drawn message"),
          ).toBe(true);
          expect(kept[0]!.content, named(`the kept message is the ${row.reconciled} copy`)).toBe(
            RECONCILED_TEXT[row.reconciled],
          );
          expect(tool().status, named("the replay keeps the card pending")).toBe(
            "pending_approval",
          );
          expect(tool().restored, named("the kept card is marked restored")).toBe(true);
          if (row.again) {
            expect(
              tool().approvalTurnId,
              named("the kept card has no turn before it is announced again"),
            ).toBeUndefined();
            // The host announces the card again (#5405, C1). As in `restoreGoogleCard`, the request enters where
            // the SDK hands frames on, so the SDK holds no turn for it, as when its bounded request map has dropped
            // the request (#5391): a turn in the frame can only be the one the store gave the card.
            act(() =>
              card.root.connection.handleServerMessage({
                type: "tool_approval_request",
                toolUseId: ID,
                toolName: "brain_google_gmail_read",
                kind: "google",
                input: row.input,
                turnId: row.again!,
                sourceToolUseId: "step-loom",
                sessionId: row.chat!,
              }),
            );
            const held = activeChat(card.root.stores.chat.getState()).messages;
            expect(
              held.length === 1 &&
                held[0]!.id === drawn.id &&
                held[0]!.toolCalls.filter((t) => t.id === ID).length === 1,
              named("GOOGLE_CARD_AGAIN_HELD_IN_PLACE"),
            ).toBe(true);
            expect(tool().status, named("the card announced again is still pending")).toBe(
              "pending_approval",
            );
            expect(tool().restored, named("GOOGLE_CARD_AGAIN_STAYS_RESTORED")).toBe(true);
            expect(tool().approvalTurnId, named("GOOGLE_CARD_AGAIN_TAKES_THE_NEW_TURN")).toBe(
              row.again,
            );
          }
        } else if (row.fromStore) {
          // What the socket handler stores for a Google card the client keeps but cannot read (#5478).
          act(() => {
            const chat = card.root.stores.chat.getState();
            chat.requestToolApproval(
              chat.activeSessionId,
              ID,
              "brain_google_gmail_read",
              row.input,
              undefined,
              "google",
              undefined,
              "turn-ithaca",
              undefined,
              { sourceToolUseId: "step-loom" },
            );
          });
        } else {
          card.raise(ID, "step-loom", row.input);
        }
        /** The card as its surface draws it: pending, or answered in its place. */
        const own = () =>
          card.view.container.querySelector<HTMLElement>(`[data-tool-use-id="${ID}"]`);
        const line = () => own()?.querySelector("[data-google-answered-line]")?.textContent ?? null;
        if (row.restored) {
          expect(tool().restored, named("the card is restored from history")).toBe(true);
          expect(
            tool().approvalTurnId,
            named("the restored record keeps the turn its request named"),
          ).toBe(row.restored.turnId);
        }
        if (row.shell) {
          expect(
            activeChat(card.root.stores.chat.getState()).messages.at(-1)?.turnShell,
            named("the card opens a turn shell"),
          ).toBe(true);
          expect(tool().restored, named("the shell's card is marked restored")).toBe(true);
          expect(
            tool().approvalTurnId,
            named("the shell's card keeps the turn its request named"),
          ).toBe(row.shell.turnId);
        }
        if (row.chat) {
          expect(
            card.root.stores.chat.getState().activeSessionId,
            named("the saved chat is in view"),
          ).toBe(row.chat);
          expect(
            card.root.stores.chat
              .getState()
              .buffers[row.chat]!.messages.some((m) => m.toolCalls.some((t) => t.id === ID)),
            named("the card is the saved chat's"),
          ).toBe(true);
        }
        expect(own(), named("the card is drawn on its surface")).not.toBeNull();
        if (row.fromStore || row.fallback) {
          expect(
            own()!.querySelector("[data-google-read-approval]"),
            named("input that does not parse draws no kit card"),
          ).toBeNull();
          // The fallback is the kit's unreadable card (#5483), which may print its deny key after the label.
          expect(
            [...own()!.querySelectorAll('[role="button"]')].map(
              (b) => b.getAttribute("aria-label") ?? b.textContent,
            ),
            named("the fallback offers only Don't allow"),
          ).toEqual(["Don't allow"]);
        } else {
          expect(
            own()!.querySelector("[data-google-read-approval]"),
            named("the kit card is drawn"),
          ).not.toBeNull();
        }
        const pressed = card.view.getByRole("button", { name: row.control });
        expect(own()!.contains(pressed), named("the pressed control is on the Google card")).toBe(
          true,
        );
        pressed.id = "google-choice";
        card.next().id = "google-next";
        // A click, or the key on the control itself, so the kit Button's own handler runs (#5289).
        const press = () =>
          row.key ? fireEvent.keyDown(pressed, { key: row.key }) : fireEvent.click(pressed);

        // 2. The socket closes: the shared WS send refuses every frame.
        card.socket.readyState = 3;
        // 3. The row's control is pressed.
        pressed.focus();
        press();
        // 4. Nothing sent, nothing recorded, no answered line, the card still pending, focus kept.
        expect(card.sent(), named("a refused Google answer puts nothing on the wire")).toEqual([]);
        expect(tool().status, named("GOOGLE_CARD_REFUSED_STAYS_PENDING")).toBe("pending_approval");
        expect(
          tool().googleAnswer,
          named("a refused Google answer records no answer"),
        ).toBeUndefined();
        // The answered line takes the card's own place, so the card being drawn is where it would show.
        expect(
          own(),
          named("the card is still drawn where its answered line would be"),
        ).not.toBeNull();
        expect(line(), named("GOOGLE_CARD_REFUSED_NO_RECEIPT")).toBeNull();
        expect(
          card.view.getByRole("button", { name: row.control }),
          named("the same control is still there"),
        ).toBe(pressed);
        expect(document.activeElement?.id, named("GOOGLE_CARD_REFUSED_KEEPS_FOCUS")).toBe(
          "google-choice",
        );

        // 5. The socket reopens, and the same control is pressed again.
        card.socket.readyState = 1;
        press();
        await act(flushPromises);
        // 6. Exactly one frame with the row's payload, its resolution and line, focus on the composer.
        expect(card.sent(), named("GOOGLE_CARD_RETRY_SENT_ONCE")).toEqual([row.frame]);
        expect(tool().status, named("the accepted answer resolves the card")).toBe(row.status);
        expect(
          tool().googleAnswer,
          named("the resolution records exactly the chosen value"),
        ).toEqual(row.answer);
        expect(
          card.view.container.querySelectorAll("[data-approval-card]"),
          named("nothing is left to answer"),
        ).toHaveLength(0);
        expect(document.activeElement?.id, named("GOOGLE_CARD_ACCEPTED_MOVES_FOCUS")).toBe(
          "google-next",
        );
        if (row.line === null)
          expect(own(), named("the surface draws no answered line")).toBeNull();
        else expect(line(), named("GOOGLE_CARD_RECEIPT")).toBe(row.line);
      } finally {
        card.done();
      }
    });

  /** The first of two pending Google read cards (#5383): another thread, raised before the row's card. */
  const FIRST_ID = "google-read-shroud";
  const SHROUD = {
    ...READ,
    arguments: { threadId: "19a1c0de0f2b4a02", messageFormat: "full" },
    message: "Read the thread **The shroud, unwoven** · Penelope · 13 Jul",
  };

  /**
   * Two pending Google read cards, and the second one's answer refused
   * (#5383), on the Actions pane and the transcript. The first card must stay
   * as it was: pending, unanswered, nothing sent for it. Focus follows
   * `focusAfterDecision`: back on the pressed control after the refusal,
   * then to the next card, else the previous one, which here is the first
   * Google card. The frame, receipt and line are the rules' for the second
   * card alone, as in the one-card rows; on the transcript the frame carries
   * the turn the client echoes from the request it received. The two choices
   * are the ones whose scope would also cover the first card's read. The
   * #5392 row draws both cards in the subagent's drill-in, which draws only
   * pending cards, so the answered card leaves no line.
   */
  const REFUSED_SECOND_ACTIONS_ANSWERS: ReadonlyArray<{
    /** The row's tag in every assertion name, after its surface and case. */
    row: string;
    title: string;
    control: string;
    frame: Extract<PermissionReply, { type: "tool_approval" }>;
    answer: { choice: string; forSession?: boolean };
    receipt: { text: string; target: string; effect: string };
  }> = [
    {
      row: "ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      title:
        'the Actions pane keeps both of two Google read cards when the second one\'s "Always allow reading any thread" cannot be sent, and the retry answers only that one (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      receipt: { text: "Always allowed", target: "brain_google_gmail_read", effect: "google_read" },
    },
    {
      row: "ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      title:
        'the Actions pane keeps both of two Google read cards when the second one\'s "Allow for this session" cannot be sent, and the retry answers only that one (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      answer: { choice: "ALLOW_ONCE", forSession: true },
      receipt: {
        text: "Allowed for this session",
        target: "brain_google_gmail_read",
        effect: "google_read",
      },
    },
  ];
  const REFUSED_SECOND_CARD_ANSWERS: ReadonlyArray<{
    /** A subagent's drill-in, which draws only pending cards (#5392); the transcript otherwise. */
    surface?: "drill-in";
    /** The row's tag in every assertion name, after its surface and case. */
    row: string;
    title: string;
    control: string;
    frame: Extract<PermissionReply, { type: "tool_approval" }>;
    answer: { choice: string; forSession?: boolean };
    /** The second card's answered line, or `null` where the surface draws none. */
    line: string | null;
  }> = [
    {
      row: "ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      title:
        'the transcript keeps both of two Google read cards when the second one\'s "Always allow reading any thread" cannot be sent, and the retry answers only that one (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: `Always allowed reading any thread${LINE_AFTER}`,
    },
    {
      row: "ALLOW_ONCE forSession",
      control: "Allow for this session, Brain",
      title:
        'the transcript keeps both of two Google read cards when the second one\'s "Allow for this session" cannot be sent, and the retry answers only that one (#5383)',
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_ONCE" },
        forSession: true,
        channel: "card",
      },
      answer: { choice: "ALLOW_ONCE", forSession: true },
      line: `Allowed for this session${LINE_AFTER}`,
    },
    {
      surface: "drill-in",
      row: "ALLOW_TOOL_ALWAYS",
      control: "Always allow reading any thread, Google account",
      title:
        "a subagent's drill-in keeps both of two Google read cards when the second one's \"Always allow reading any thread\" cannot be sent, and the retry answers only that one (#5392)",
      frame: {
        type: "tool_approval",
        toolUseId: ID,
        turnId: "turn-ithaca",
        updatedInput: { choice: "ALLOW_TOOL_ALWAYS" },
        channel: "card",
      },
      answer: { choice: "ALLOW_TOOL_ALWAYS" },
      line: null,
    },
  ];

  for (const row of REFUSED_SECOND_ACTIONS_ANSWERS)
    test(row.title, async () => {
      const named = (name: string) => `${name}: Actions two Google cards ${row.row}`;
      installActivityFetch((url) =>
        url.includes("/activity/runs/run-5355?")
          ? Response.json(activityDetail("run-5355", "Loom thread read"))
          : undefined,
      );
      history.replaceState(null, "", "#/activity/run-5355");
      globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
      const root = createBrainUiRoot({ storage: null });
      const release = root.connection.connect();
      let page: ReturnType<typeof render> | undefined;
      try {
        const socket = PageSocket.instances.at(-1)!;
        // 1. Two Google read cards: the first, then the row's.
        act(() => {
          socket.open();
          socket.deliver({ type: "text_delta", text: "Reading the shroud and loom threads." });
          root.connection.flushChatDeltas();
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: FIRST_ID,
            toolName: "brain_google_gmail_read",
            input: SHROUD,
            kind: "google",
            description: "Allow Google to complete this mail read?",
          });
          socket.deliver({
            type: "tool_approval_request",
            toolUseId: ID,
            toolName: "brain_google_gmail_read",
            input: READ,
            kind: "google",
            description: "Allow Google to complete this mail read?",
          });
        });
        page = render(
          <BrainUiProvider root={root}>
            <ActivityPage />
          </BrainUiProvider>,
        );
        await act(flushPromises);
        const cards = page.container.querySelectorAll<HTMLElement>("[data-approval-card]");
        expect(cards, named("both Google cards are listed")).toHaveLength(2);
        expect(
          [...cards].map((c) => c.querySelector("[data-google-read-approval]") !== null),
          named("both are the kit card"),
        ).toEqual([true, true]);
        expect(
          cards[0]!.textContent,
          named("the first card asks about the first thread"),
        ).toContain("The shroud, unwoven");
        expect(
          cards[1]!.textContent,
          named("the second card asks about the row's thread"),
        ).toContain("The loom, again");
        const pressed = within(cards[1]!).getByRole("button", { name: row.control });
        const other = within(cards[0]!).getByRole("button", { name: row.control });
        pressed.id = "google-choice";
        cards[0]!.id = "google-next";
        const replies = () =>
          socket.sent
            .map((f) => JSON.parse(f) as PermissionReply)
            .filter((f) => f.type === "tool_approval" || f.type === "tool_denial");
        const tool = (id: string) =>
          activeChat(root.stores.chat.getState())
            .messages.flatMap((m) => m.toolCalls)
            .find((t) => t.id === id)!;
        /** The first card as the store holds it: pending and unanswered until the host closes it. */
        const first = () => ({
          status: tool(FIRST_ID).status,
          answer: tool(FIRST_ID).googleAnswer,
        });
        /** Where each card's copy of the control sits among the page's: the first card's, then the second's. */
        const controls = () =>
          page!
            .getAllByRole("button", { name: row.control })
            .map((b) => (b === other ? "first" : b === pressed ? "second" : "other"));
        const evidence = () =>
          page!.container.querySelector<HTMLElement>('aside[aria-label="Run evidence"]')
            ?.textContent ?? null;
        const receiptOf = (toast: Element | undefined) => {
          const words = toast?.children[1];
          return {
            text: words?.firstChild?.textContent,
            target: words?.lastElementChild?.textContent,
            effect: toast?.children[2]?.textContent,
          };
        };
        const rail = 'aside[aria-label="Run evidence"]';
        const lastDecision = () =>
          receiptOf([...page!.container.querySelectorAll(`${rail} [aria-live="polite"]`)].at(-1));
        const listToasts = () =>
          [...page!.container.querySelectorAll('[aria-live="polite"]')].filter(
            (el) => !el.closest(rail),
          );
        expect(controls(), named("each card has its own control")).toEqual(["first", "second"]);
        expect(evidence(), named("no decision yet")).not.toContain("Last decision");

        // 2. The socket closes: the shared WS send refuses every frame.
        socket.readyState = 3;
        // 3. The second card's control is pressed.
        pressed.focus();
        fireEvent.click(pressed);
        // 4. Nothing sent, nothing recorded, no receipt, both cards still pending, focus kept.
        expect(replies(), named("a refused Google answer puts nothing on the wire")).toEqual([]);
        expect(tool(ID).status, named("GOOGLE_ACTIONS_REFUSED_STAYS_PENDING")).toBe(
          "pending_approval",
        );
        expect(
          tool(ID).googleAnswer,
          named("a refused Google answer records no answer"),
        ).toBeUndefined();
        expect(first(), named("GOOGLE_ACTIONS_REFUSED_FIRST_CARD_UNTOUCHED")).toEqual({
          status: "pending_approval",
          answer: undefined,
        });
        expect(evidence(), named("GOOGLE_ACTIONS_REFUSED_NO_RECEIPT")).not.toContain(
          "Last decision",
        );
        expect(
          page.container.querySelectorAll("[data-approval-card]"),
          named("both cards stay"),
        ).toHaveLength(2);
        expect(controls(), named("both controls are still there")).toEqual(["first", "second"]);
        expect(document.activeElement?.id, named("GOOGLE_ACTIONS_REFUSED_KEEPS_FOCUS")).toBe(
          "google-choice",
        );

        // 5. The socket reopens, and the same control is pressed again.
        socket.readyState = 1;
        fireEvent.click(pressed);
        await act(flushPromises);
        // 6. One frame, for the second card only; its resolution and receipt; focus on the first card.
        expect(replies(), named("GOOGLE_ACTIONS_RETRY_SENT_ONCE")).toEqual([row.frame]);
        expect(tool(ID).status, named("the accepted answer resolves the card")).toBe("approved");
        expect(
          tool(ID).googleAnswer,
          named("the resolution records exactly the chosen value"),
        ).toEqual(row.answer);
        expect(first(), named("GOOGLE_ACTIONS_ACCEPTED_FIRST_CARD_UNTOUCHED")).toEqual({
          status: "pending_approval",
          answer: undefined,
        });
        const left = page.container.querySelectorAll("[data-approval-card]");
        expect(
          left.length === 1 && left[0] === cards[0],
          named("only the first card is left"),
        ).toBe(true);
        expect(controls(), named("the first card's control is still there")).toEqual(["first"]);
        expect(document.activeElement?.id, named("GOOGLE_ACTIONS_ACCEPTED_MOVES_FOCUS")).toBe(
          "google-next",
        );
        expect(
          lastDecision(),
          named("the evidence rail draws the accepted answer's receipt"),
        ).toEqual(row.receipt);
        // The receipt is drawn once the list drains: the reader stays on Needs
        // you, the first card is answered elsewhere, and the toast still names the second's answer.
        fireEvent.click(page.getByRole("tab", { name: /^needs you/ }));
        act(() =>
          socket.deliver({ type: "tool_resolution", toolUseId: FIRST_ID, outcome: "granted" }),
        );
        await act(flushPromises);
        expect(
          page.container.querySelectorAll("[data-approval-card]"),
          named("the list drains once the first card closes"),
        ).toHaveLength(0);
        expect(listToasts().map(receiptOf), named("GOOGLE_ACTIONS_RECEIPT")).toEqual([row.receipt]);
        expect(replies(), named("closing the first card sends nothing more")).toHaveLength(1);
      } finally {
        page?.unmount();
        release();
        root.dispose();
      }
    });

  for (const row of REFUSED_SECOND_CARD_ANSWERS)
    test(row.title, async () => {
      const surface = row.surface ?? "transcript";
      const named = (name: string) => `${name}: ${surface} two Google cards ${row.row}`;
      const card = subagentCard(surface === "drill-in" ? "subagent" : "transcript", true);
      try {
        // 1. Two Google read cards raised during the subagent's step: the first, then the row's.
        card.raise(FIRST_ID, "step-loom", SHROUD);
        card.raise(ID, "step-loom", READ);
        /** A card as the transcript draws it: pending, or answered in its place. */
        const drawn = (id: string) =>
          card.view.container.querySelector<HTMLElement>(`[data-tool-use-id="${id}"]`);
        const line = (id: string) =>
          drawn(id)?.querySelector("[data-google-answered-line]")?.textContent ?? null;
        const tool = (id: string) =>
          activeChat(card.root.stores.chat.getState())
            .messages.flatMap((m) => m.toolCalls)
            .find((t) => t.id === id)!;
        /** The first card as the store and the transcript hold it: pending, unanswered, no line. */
        const first = () => ({
          status: tool(FIRST_ID).status,
          answer: tool(FIRST_ID).googleAnswer,
          line: line(FIRST_ID),
        });
        expect(
          [FIRST_ID, ID].map(
            (id) => drawn(id)?.querySelector("[data-google-read-approval]") != null,
          ),
          named("both kit cards are drawn"),
        ).toEqual([true, true]);
        expect(
          drawn(FIRST_ID)!.hasAttribute("data-approval-card"),
          named("the first card's root is where focus moves on to"),
        ).toBe(true);
        const pressed = within(drawn(ID)!).getByRole("button", { name: row.control });
        const other = within(drawn(FIRST_ID)!).getByRole("button", { name: row.control });
        pressed.id = "google-choice";
        drawn(FIRST_ID)!.id = "google-next";
        card.view.getByLabelText("continue").id = "google-composer";
        /** Where each card's copy of the control sits in the transcript: the first card's, then the second's. */
        const controls = () =>
          card.view
            .getAllByRole("button", { name: row.control })
            .map((b) => (b === other ? "first" : b === pressed ? "second" : "other"));
        expect(controls(), named("the row's card comes second, each with its own control")).toEqual(
          ["first", "second"],
        );

        // 2. The socket closes: the shared WS send refuses every frame.
        card.socket.readyState = 3;
        // 3. The second card's control is pressed.
        pressed.focus();
        fireEvent.click(pressed);
        // 4. Nothing sent, nothing recorded, no answered line, both cards still pending, focus kept.
        expect(card.sent(), named("a refused Google answer puts nothing on the wire")).toEqual([]);
        expect(tool(ID).status, named("GOOGLE_CARD_REFUSED_STAYS_PENDING")).toBe(
          "pending_approval",
        );
        expect(
          tool(ID).googleAnswer,
          named("a refused Google answer records no answer"),
        ).toBeUndefined();
        expect(first(), named("GOOGLE_CARD_REFUSED_FIRST_CARD_UNTOUCHED")).toEqual({
          status: "pending_approval",
          answer: undefined,
          line: null,
        });
        expect(
          drawn(ID),
          named("the card is still drawn where its answered line would be"),
        ).not.toBeNull();
        expect(line(ID), named("GOOGLE_CARD_REFUSED_NO_RECEIPT")).toBeNull();
        expect(controls(), named("both controls are still there")).toEqual(["first", "second"]);
        expect(document.activeElement?.id, named("GOOGLE_CARD_REFUSED_KEEPS_FOCUS")).toBe(
          "google-choice",
        );

        // 5. The socket reopens, and the same control is pressed again.
        card.socket.readyState = 1;
        fireEvent.click(pressed);
        await act(flushPromises);
        // 6. One frame, for the second card only; its resolution and line; focus on the first card.
        expect(card.sent(), named("GOOGLE_CARD_RETRY_SENT_ONCE")).toEqual([row.frame]);
        expect(tool(ID).status, named("the accepted answer resolves the card")).toBe("approved");
        expect(
          tool(ID).googleAnswer,
          named("the resolution records exactly the chosen value"),
        ).toEqual(row.answer);
        expect(first(), named("GOOGLE_CARD_ACCEPTED_FIRST_CARD_UNTOUCHED")).toEqual({
          status: "pending_approval",
          answer: undefined,
          line: null,
        });
        const left = card.view.container.querySelectorAll("[data-approval-card]");
        expect(
          left.length === 1 && left[0] === drawn(FIRST_ID),
          named("only the first card is left to answer"),
        ).toBe(true);
        expect(controls(), named("the first card's control is still there")).toEqual(["first"]);
        expect(document.activeElement?.id, named("GOOGLE_CARD_ACCEPTED_MOVES_FOCUS")).toBe(
          "google-next",
        );
        if (row.line === null)
          expect(drawn(ID), named("the surface draws no answered line")).toBeNull();
        else expect(line(ID), named("GOOGLE_CARD_RECEIPT")).toBe(row.line);
      } finally {
        card.done();
      }
    });

  test("the transcript card's banner follows the open chat's restriction, held through a disconnect", () => {
    const card = live();
    const projection = (restriction: "normal" | "restricted"): SafetyHistoryProjection => ({
      session: { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" },
      evidenceRevision: "4",
      unresolvedCount: restriction === "restricted" ? 1 : 0,
      earliestUnresolvedId: null,
      pendingCount: 0,
      restriction,
      reasons: restriction === "restricted" ? ["unresolved"] : [],
      coverage: {
        detectorVersion: 1,
        state: "complete",
        epochs: [
          {
            id: "epoch_1",
            backendId: "claude",
            startSequence: "0",
            endSequence: null,
            mandatory: [],
            acknowledged: [],
            status: "complete",
            reason: null,
          },
        ],
        exclusions: [],
      },
    });
    const banner = () => card.view.container.querySelector("[data-google-taint]");
    const safety = () => card.root.stores.safety.getState();
    try {
      expect(banner(), "no projection: nothing claimed").toBeNull();
      act(() =>
        card.root.stores.safety.setState({
          supported: true,
          status: "ready",
          reason: null,
          normal: false,
          projection: projection("restricted"),
        }),
      );
      expect(
        banner(),
        "TRANSCRIPT_TAINT_FOLLOWS_RESTRICTION: a read of a restricted chat",
      ).not.toBeNull();
      act(() => safety().begin("refresh-2"));
      expect(safety().projection, "a refresh clears the store's projection").toBeNull();
      expect(banner(), "TAINT_HELD_THROUGH_REFRESH").not.toBeNull();
      act(() => safety().disconnected());
      expect(banner(), "TAINT_HELD_THROUGH_DISCONNECT").not.toBeNull();
      act(() =>
        card.root.stores.safety.setState({
          status: "ready",
          reason: null,
          normal: true,
          projection: projection("normal"),
        }),
      );
      expect(banner(), "a normal chat carries no banner").toBeNull();
    } finally {
      card.done();
    }
  });

  test("the Actions pane banners only the open chat's card, when that chat is restricted", async () => {
    const root = createBrainUiRoot({ storage: null });
    const chat = root.stores.chat.getState();
    for (const id of ["ithaca00", "sparta00"]) chat.setMessages(id, []);
    chat.setActiveSession("ithaca00");
    chat.requestToolApproval(
      "ithaca00",
      "google-read-ithaca",
      "brain_google_gmail_read",
      READ,
      undefined,
      "google",
    );
    chat.requestToolApproval(
      "sparta00",
      "google-read-sparta",
      "brain_google_gmail_read",
      READ,
      undefined,
      "google",
    );
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      normal: false,
      projection: {
        session: { sessionId: "ithaca00", historyOwnerId: "odysseus", historyGeneration: "1" },
        evidenceRevision: "4",
        unresolvedCount: 1,
        earliestUnresolvedId: null,
        pendingCount: 0,
        restriction: "restricted",
        reasons: ["unresolved"],
        coverage: {
          detectorVersion: 1,
          state: "complete",
          epochs: [
            {
              id: "epoch_1",
              backendId: "claude",
              startSequence: "0",
              endSequence: null,
              mandatory: [],
              acknowledged: [],
              status: "complete",
              reason: null,
            },
          ],
          exclusions: [],
        },
      },
    });
    const page = render(
      <BrainUiProvider root={root}>
        <ActivityPage />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      const cards = [
        ...page.container.querySelectorAll<HTMLElement>("[data-approval-card]"),
      ].filter((card) => card.querySelector("[data-google-read-approval]"));
      expect(
        cards
          .map((card) => (card.textContent?.includes("session ithaca00") ? "ithaca" : "sparta"))
          .sort(),
      ).toEqual(["ithaca", "sparta"]);
      const bannered = cards
        .filter((card) => card.querySelector("[data-google-taint]"))
        .map((card) => (card.textContent?.includes("session ithaca00") ? "ithaca" : "sparta"));
      expect(bannered, "ACTIONS_TAINT_OPEN_CHAT_ONLY").toEqual(["ithaca"]);
    } finally {
      page.unmount();
      root.dispose();
    }
  });

  test("the Actions card carries the taint banner only when told its chat is restricted", () => {
    const tool = {
      id: ID,
      name: "brain_google_gmail_read",
      input: READ,
      inputJson: "{}",
      status: "pending_approval",
      approvalKind: "google",
    } as ToolCall;
    for (const tainted of [true, false]) {
      const view = render(
        <ApprovalCard
          tool={tool}
          origin="this conversation"
          keys
          tainted={tainted}
          onDecide={() => {}}
        />,
      );
      try {
        expect(
          view.container.querySelector("[data-google-taint]") !== null,
          `ACTIONS_TAINT: ${tainted}`,
        ).toBe(tainted);
      } finally {
        view.unmount();
      }
    }
  });

  test("the item the host named reaches the card wherever it is drawn: the transcript, a subagent's view and the Actions pane (#5268)", () => {
    const NAMED = {
      ...READ,
      message: "Allow Brain to run get_thread?",
      item: {
        known: true,
        subject: "The loom, again",
        sender: "Penelope",
        date: "2026-07-12T18:02:00.000Z",
      },
    };
    const UNKNOWN = {
      ...READ,
      message: "Allow Brain to run get_thread?",
      item: { known: false, reason: "not_returned" },
    };
    const UNAVAILABLE = {
      ...READ,
      message: "Allow Brain to run get_thread?",
      item: { known: false, reason: "unavailable" },
    };
    /** One pending card holding `input`, drawn in `place`. */
    function draw(place: "transcript" | "subagent" | "actions", input: Record<string, unknown>) {
      if (place === "actions") {
        const tool = {
          id: ID,
          name: "brain_google_gmail_read",
          input,
          inputJson: "{}",
          status: "pending_approval",
          approvalKind: "google",
        } as ToolCall;
        const view = render(
          <ApprovalCard tool={tool} origin="this conversation" keys onDecide={() => {}} />,
        );
        return { view, done: () => view.unmount() };
      }
      if (place === "transcript") {
        const card = mount(input);
        return {
          view: card.view,
          done: () => {
            card.view.unmount();
            card.root.dispose();
          },
        };
      }
      const root = createBrainUiRoot({ storage: null });
      root.stores.chat
        .getState()
        .requestToolApproval(
          null,
          ID,
          "brain_google_gmail_read",
          input,
          "Allow Google to complete this mail read?",
          "google",
        );
      const span = {
        spanId: "loom-agent",
        runId: "loom-run",
        sessionId: "loom-session",
        origin: "session" as const,
        kind: "subagent" as const,
        name: "Agent",
        startedAt: 0,
      };
      const child = {
        ...span,
        spanId: ID,
        parentSpanId: span.spanId,
        kind: "tool" as const,
        name: "brain_google_gmail_read",
      };
      root.stores.activity.setState({
        spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
        spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
      });
      const view = render(
        <BrainUiProvider root={root}>
          <PermissionSubagentView spanId={span.spanId} onApproval={() => {}} />
        </BrainUiProvider>,
      );
      return {
        view,
        done: () => {
          view.unmount();
          root.dispose();
        },
      };
    }
    for (const place of ["transcript", "subagent", "actions"] as const) {
      const named = draw(place, NAMED);
      try {
        expect(
          named.view.container.querySelectorAll("[data-google-read-approval]"),
          `${place}: the kit card`,
        ).toHaveLength(1);
        const item = named.view.container.querySelector("[data-google-item]");
        expect(item?.getAttribute("data-google-item"), `ITEM_REACHES_CARD: ${place}`).toBe("named");
        expect(item!.querySelector("[data-google-item-subject]")?.textContent).toBe(
          "The loom, again",
        );
        expect(item!.querySelector("[data-google-item-sender]")?.textContent).toBe("Penelope");
        const time = item!.querySelector("time")!;
        expect(time.getAttribute("datetime"), "the host's instant, formatted for the reader").toBe(
          "2026-07-12T18:02:00.000Z",
        );
        expect(
          time.textContent,
          "ITEM_DATE_FORMATTED: a reader's date with its time, as a message header shows",
        ).toMatch(/^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}( \d{4})? \d{2}:\d{2}$/);
      } finally {
        named.done();
      }
      const unknown = draw(place, UNKNOWN);
      try {
        expect(
          unknown.view.container.querySelector("[data-google-item]")?.textContent,
          `ITEM_UNKNOWN_REACHES_CARD: ${place}`,
        ).toBe("Not from this chat's results. Brain can't say which thread this is.");
      } finally {
        unknown.done();
      }
      const unavailable = draw(place, UNAVAILABLE);
      try {
        expect(
          unavailable.view.container.querySelector("[data-google-item]")?.textContent,
          `ITEM_UNAVAILABLE_REACHES_CARD: ${place}`,
        ).toBe("Brain can't name this thread: its record of this chat's results is incomplete.");
      } finally {
        unavailable.done();
      }
    }
  });

  test("the Actions pane draws the same card and builds the same frame", () => {
    const tool = {
      id: ID,
      name: "brain_google_gmail_read",
      input: READ,
      inputJson: "{}",
      status: "pending_approval",
      approvalKind: "google",
    } as ToolCall;
    const decided: unknown[][] = [];
    const view = render(
      <ApprovalCard
        tool={tool}
        origin="this conversation"
        keys
        onDecide={(...args) => {
          decided.push(args);
        }}
      />,
    );
    try {
      expect(view.container.querySelectorAll("[data-google-read-approval]")).toHaveLength(1);
      expect(view.queryByRole("button", { name: /^Allow$/ }), "no bare Allow").toBeNull();
      fireEvent.click(
        view.getByRole("button", { name: "Always allow this thread, Google account" }),
      );
      expect(decided).toEqual([[true, undefined, undefined, { choice: "ALLOW_RESOURCE_ALWAYS" }]]);
      expect(
        approvalOutcome(tool, ID, true, undefined, undefined, { choice: "ALLOW_RESOURCE_ALWAYS" })
          .frame,
        "GOOGLE_ACTIONS_FRAME",
      ).toEqual({
        type: "tool_approval",
        toolUseId: ID,
        updatedInput: { choice: "ALLOW_RESOURCE_ALWAYS" },
        channel: "card",
      });
      expect(
        approvalOutcome(tool, ID, true).frame,
        "a bare allow from the Actions pane sends nothing",
      ).toBeNull();
    } finally {
      view.unmount();
    }
  });
});
