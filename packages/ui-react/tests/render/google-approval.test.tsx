import { registerGoogleApprovalDom, unregisterGoogleApprovalDom } from "./google-approval-dom.js";
registerGoogleApprovalDom();
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import * as framerMotion from "framer-motion";
import type { ReactNode } from "react";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  type GoogleMailApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ApprovalCard, approvalOutcome } from "../../src/components/activity/approval-card.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { SubagentView } from "../../src/components/chat/subagent-view.js";
import { ToolPermissionCard } from "../../src/components/chat/tool-permission-card.js";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import { googleMailApprovalProps } from "../../src/components/chat/google-mail-approval.js";
import { activeChat, useChatStore, type ToolCall } from "../../src/stores/chat-store.js";
import { replyToToolApproval } from "../../src/lib/tool-approval.js";
import { createConversationPermissions } from "../../src/voice/conversation-permissions.js";
import { GMAIL_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { googleApproval } from "../fixtures/google-approval.js";

const roots: BrainUiRoot[] = [];
/**
 * The root's provider with animations skipped, as `gmail-tools.test.tsx` draws it: a row that settles
 * animates its details closed, and happy-dom rejects a cancelled animation's `finished` promise, which a
 * test that ends mid-animation would leave to the next. Read through the namespace, for the reason given there.
 */
const MotionConfig = (framerMotion as Partial<typeof framerMotion>).MotionConfig;
const Provided = ({ root, children }: { root: BrainUiRoot; children: ReactNode }) => (
  <BrainUiProvider root={root}>
    {MotionConfig ? <MotionConfig skipAnimations>{children}</MotionConfig> : children}
  </BrainUiProvider>
);
/** A Google read card's choice, or a mail card's standing flag, as a card hands it to the reply path. */
type Choice = boolean | { choice: string; forSession?: boolean };
/** The request the store holds under `id` now: what a card drawn from the current store hands the reply path. */
function held(root: BrainUiRoot, id: string): ToolCall {
  return (
    activeChat(root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === id) ?? {
      id,
      name: "",
      input: {},
      inputJson: "",
      status: "pending_approval",
    }
  );
}
/** Undone after each test, last first: a socket scene's connection lease and the `WebSocket` it replaced. */
const teardowns: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const undo of teardowns.splice(0).reverse()) undo();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterGoogleApprovalDom);
function scene(
  input: Record<string, unknown> = googleApproval(),
  timeline = false,
  sessionId: string | null = null,
  surface?: "actions" | "subagent" | "restored",
) {
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("No approval lookup");
    },
  });
  roots.push(root);
  root.stores.ui.getState().setSingleKeyShortcuts(true);
  if (sessionId) root.stores.chat.getState().setActiveSession(sessionId);
  if (sessionId && surface === "restored") {
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId,
      messages: [{ role: "user", content: "Prepare the voyage home", toolCalls: [] }],
    });
    root.connection.handleServerMessage({
      type: "tool_approval_request",
      sessionId,
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input,
      kind: "google",
      rememberable: false,
    });
  } else {
    root.stores.chat
      .getState()
      .requestToolApproval(
        sessionId,
        "google-card",
        "brain_google_gmail_modify",
        input,
        undefined,
        "google",
        false,
        "turn-ithaca",
      );
  }
  const span = {
    spanId: "ithaca-agent",
    runId: "ithaca-run",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: 0,
  };
  const child = {
    ...span,
    spanId: "google-card",
    parentSpanId: span.spanId,
    kind: "tool" as const,
    name: "gmail",
  };
  root.stores.activity.setState({
    spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
    spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
  });
  const sent: ClientMessage[] = [];
  root.connection.send = (frame) => {
    sent.push(frame);
    return true;
  };
  const reply = (drawn: ToolCall, approved: boolean, always?: boolean, forSession?: Choice) =>
    replyToToolApproval(root, sessionId, root.connection.send, drawn, approved, always, forSession);
  /** A press on a card drawn for the request the store holds now. */
  const decide = (id: string, approved: boolean, always?: boolean, forSession?: Choice) =>
    reply(held(root, id), approved, always, forSession);
  function View() {
    const messages = useChatStore((s) => activeChat(s).messages);
    const calls = messages.flatMap((m) => m.toolCalls);
    if (surface === "subagent") return <SubagentView spanId={span.spanId} onApproval={reply} />;
    if (surface === "actions")
      return (
        <ApprovalCard
          tool={calls[0]!}
          origin="Ithaca"
          keys
          onDecide={(approved, always, scope, choice) => {
            const answer = approvalOutcome(
              calls[0],
              "google-card",
              approved,
              always,
              scope,
              choice,
            );
            if (answer.frame) root.connection.send(answer.frame);
          }}
        />
      );
    return timeline ? (
      <ToolCallTimeline live toolCalls={calls} onApproval={reply} />
    ) : (
      <ToolPermissionCard toolCall={calls[0]!} onApproval={reply} />
    );
  }
  const view = render(
    <BrainUiProvider root={root}>
      <View />
      <textarea data-composer />
    </BrainUiProvider>,
  );
  return {
    root,
    sent,
    view,
    decide,
    card: () => view.container.querySelector<HTMLElement>("[data-approval-card]")!,
  };
}

test.each([false, true])("standing choice uses the exact offered flag, tainted=%s", (tainted) => {
  const input = googleApproval("gmail.modify", tainted);
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(input).success).toBe(true);
  const s = scene(input);
  fireEvent.click(s.view.getByRole("button", { name: tainted ? /for this chat/ : /Always allow/ }));
  expect(s.sent).toEqual([
    {
      type: "tool_approval",
      toolUseId: "google-card",
      channel: "card",
      turnId: "turn-ithaca",
      ...(tainted ? { forSession: true } : { always: true }),
    },
  ]);
});

test.each(["gmail.draft.send", "gmail.trash"] as const)(
  "%s has no allow key or standing choice, but d denies",
  (operation) => {
    const s = scene(googleApproval(operation, true));
    expect(s.view.container.querySelector("[data-kit-approval-card]")).not.toBeNull();
    expect(s.view.queryByRole("button", { name: /Always allow|for this chat/ })).toBeNull();
    fireEvent.keyDown(s.card(), { key: "a" });
    expect(s.sent).toEqual([]);
    fireEvent.keyDown(s.card(), { key: "d" });
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        channel: "card",
        turnId: "turn-ithaca",
        message: "Denied by user",
      },
    ]);
  },
);
test.each(["gmail.draft.send", "gmail.trash"] as const)(
  "%s allows once with neither standing flag",
  (operation) => {
    const s = scene(googleApproval(operation));
    const allow = s.view.container.querySelector<HTMLElement>(
      "[data-kit-approval-actions] [role=button]",
    )!;
    fireEvent.click(allow);
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);
test("a send card maps exactly the send_message fields: From the account, Gmail's signature off, no Reply-To or send-as row", () => {
  const base = googleApproval("gmail.draft.send") as Extract<
    GoogleMailApproval,
    { operation: "gmail.draft.send" }
  >;
  const card = { ...base, payload: { ...base.payload, thread_id: "18abc123" } };
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(card).success).toBe(true);
  const props = googleMailApprovalProps(card);
  expect(props, "MAPPER_SEND_FIELDS").toEqual({
    tainted: false,
    operation: "gmail.draft.send",
    effect: "irreversible",
    threadId: "18abc123",
    recipientMatches: [
      { field: "to", address: "penelope@ithaca.example", entry: "*@ithaca.example" },
    ],
    message: {
      from: { address: "odysseus@ithaca.example", displayName: null },
      to: [{ address: "penelope@ithaca.example", displayName: null }],
      cc: [],
      bcc: [],
      subject: "The voyage home",
      body: "Penelope,\n\nThe crew is ready to sail.\nOdysseus",
    },
  });
  const shown = scene(card).view.container;
  expect(
    shown.querySelector("[data-google-signature-off]")?.textContent,
    "RENDER_SEND_SIGNATURE_OFF",
  ).toBe("Your connected account. Gmail's signature is off.");
  expect(
    [...shown.querySelectorAll(".bk-gma-env > dt")].map((dt) => dt.textContent),
    "RENDER_SEND_NO_REPLY_TO",
  ).toEqual(["From", "To", "Subject", "In reply to"]);
  expect(shown.querySelector("[data-google-thread-id]")?.textContent, "RENDER_SEND_THREAD").toBe(
    "18abc123",
  );
  // A payload with a Reply-To or a send-as is no send card: the schema refuses both before the card.
  const replyTo = {
    ...card,
    payload: {
      ...card.payload,
      message: { ...card.payload.message, reply_to: [card.payload.message.from] },
    },
  };
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(replyTo).success, "SCHEMA_SEND_NO_REPLY_TO").toBe(
    false,
  );
  expect(
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
      ...card,
      payload: { ...card.payload, send_as: card.payload.message.from },
    }).success,
    "SCHEMA_SEND_NO_SEND_AS",
  ).toBe(false);
  expect(
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
      ...card,
      operation: "gmail.draft.delete",
      payload: { draft_id: "r123", digest: "a".repeat(64) },
    }).success,
    "SCHEMA_NO_DRAFT_DELETE",
  ).toBe(false);
});
test("a reply card carries the original Google quotes, and an update card why its undo is unavailable, into the props and onto the screen", () => {
  const base = googleApproval("gmail.draft.save") as Extract<
    GoogleMailApproval,
    { operation: "gmail.draft.save" }
  >;
  const original = "The loom is still not finished.\nCome home before the last of the wool.";
  const reply = {
    ...base,
    payload: {
      ...base.payload,
      action: "reply" as const,
      thread_id: "18abc123",
      quoted_original: {
        appended_by: "google" as const,
        message_id: "18abc123",
        body_text: original,
      },
    },
  };
  const undo = { reason: "snapshot_not_restorable" as const, fields: ["body" as const] };
  const update = {
    ...base,
    effect: "irreversible" as const,
    offers: { allow_always: false, allow_for_session: false },
    payload: {
      ...base.payload,
      action: "update" as const,
      draft_id: "r123",
      undo_unavailable: undo,
    },
  };
  expect([
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(reply).success,
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(update).success,
  ]).toEqual([true, true]);
  expect(googleMailApprovalProps(reply), "MAPPER_QUOTED_ORIGINAL").toMatchObject({
    action: "reply",
    quotedOriginal: { messageId: "18abc123", body: original },
  });
  expect(googleMailApprovalProps(update), "MAPPER_UNDO_UNAVAILABLE").toMatchObject({
    action: "update",
    undoUnavailable: undo,
  });
  // Neither appears where the host sent neither.
  expect(googleMailApprovalProps(base), "MAPPER_NEITHER").toMatchObject({
    quotedOriginal: null,
    undoUnavailable: null,
  });
  const shown = scene(reply);
  const quoted = shown.view.container.querySelector("[data-google-quoted-original]");
  expect(quoted, "RENDER_QUOTED_ORIGINAL").not.toBeNull();
  expect(quoted!.textContent, "RENDER_QUOTED_ORIGINAL_TEXT").toContain(
    "Come home before the last of the wool.",
  );
  expect(quoted!.textContent).toContain("Quoted by Google");
  cleanup();
  expect(
    scene(update).view.container.querySelector("[data-google-undo-unavailable]")?.textContent,
    "RENDER_UNDO_UNAVAILABLE",
  ).toBe("Brain can't undo this: Gmail won't take the draft's old body back as it was.");
});

test("a reversible card with no offer has no standing choice", () => {
  const input = googleApproval();
  input.offers = { allow_always: false, allow_for_session: false };
  const s = scene(input);
  expect(s.view.container.textContent).toContain("Only your mailbox");
  expect(s.view.queryByRole("button", { name: /Always allow|for this chat/ })).toBeNull();
  act(() => {
    s.decide("google-card", true, true, true);
  });
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});
test.each(["double press", "key plus press"])(
  "local answer-once guard: %s before the store settles",
  (gesture) => {
    const root = createBrainUiRoot({ storage: null });
    roots.push(root);
    root.stores.ui.getState().setSingleKeyShortcuts(true);
    const replies: unknown[] = [];
    const tool = {
      id: "g",
      name: "brain_google_gmail_modify",
      status: "pending_approval" as const,
      approvalKind: "google" as const,
      input: googleApproval(),
      inputJson: "",
    };
    const view = render(
      <BrainUiProvider root={root}>
        <ToolPermissionCard
          toolCall={tool}
          onApproval={(drawn, ...args) => {
            replies.push([drawn.id, ...args]);
          }}
        />
      </BrainUiProvider>,
    );
    const card = view.container.querySelector<HTMLElement>("[data-approval-card]")!;
    const allow = view.container.querySelector<HTMLElement>(
      "[data-kit-approval-actions] [role=button]",
    )!;
    if (gesture === "double press") fireEvent.click(allow);
    else fireEvent.keyDown(card, { key: "a" });
    fireEvent.click(allow);
    expect(replies).toEqual([["g", true, undefined]]);
  },
);
test("reversible a plus a press sends exactly one frame", () => {
  const s = scene();
  const card = s.card();
  const allow = s.view.container.querySelector<HTMLElement>(
    "[data-kit-approval-actions] [role=button]",
  )!;
  fireEvent.keyDown(card, { key: "a" });
  fireEvent.click(allow);
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
  expect(s.card()).toBeNull();
});
/** The host's end of the socket (#5471): what the real client sent, and the frames the host delivers. */
class HostSocket {
  static last: HostSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url = "") {
    HostSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

/** A `google` card this client reads as neither a read nor a mail write, and that does not name itself a read (#5471). */
const UNREADABLE = { operation: "gmail.modify", payload: { message_ids: ["invalid"] } };
/** A `google` card that names itself a read but does not read as one (#5366, #5483): its `choices` are not a list. */
const UNREADABLE_READ = {
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId: "ithaca-loom-thread" },
  choices: "ALLOW_ONCE",
  sessionGrant: true,
};
/** The chat's one answer to a card it cannot read, as the host receives it: the client echoes the request's turn (#5478). */
const DENIAL: Extract<ClientMessage, { type: "tool_denial" }> = {
  type: "tool_denial",
  toolUseId: "google-card",
  message: "Denied by user",
  channel: "card",
  turnId: "turn-ithaca",
};
/** The words of the kit's card for a Google approval the app cannot read (`GoogleUnreadableApprovalCard`). */
const UNREADABLE_WORDS =
  "Approval needed. This app cannot read what this Google tool would do, so you can only refuse it.";

/**
 * The open chat "ithaca" on a connected client (#5471, #5478). The turn and the card both arrive over the
 * socket, through the real client: a `google` request it cannot read reaches the chat only if the client
 * keeps it. `frame` adds fields to the approval request. The card, its drill-in or its subagent step answers
 * through the chat's reply path (`replyToToolApproval`, as `ChatPage` binds it) and the client's own `send`.
 * The `actions` surface is the Actions pane (#5548): the real `ActivityPage`, which answers through its own
 * `decideApproval` and the same client. With `history`, the chat's history arrives instead of a live turn, so
 * the card is raised with no live turn on screen and the chat marks it restored.
 * `cards` draws every call's chat card on its own, with no timeline (and none of its motion) around them.
 * `answers` is each approval or denial that reached the socket. With `hello`, the host first says its
 * protocol revision, so a host that requires every reply to name its turn (rev 3 on) is known as one.
 */
function socketScene(
  input: Record<string, unknown>,
  surface: "card" | "cards" | "timeline" | "subagent" | "actions",
  frame: Record<string, unknown> = {},
  history = false,
  hello?: number,
) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: HostSocket,
  });
  teardowns.push(() => {
    if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  });
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("No approval lookup");
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession("ithaca");
  teardowns.push(root.connection.connect());
  const socket = HostSocket.last!;
  act(() => {
    socket.open();
    if (hello !== undefined)
      socket.deliver({ type: "server_hello", protocolRev: hello, capabilities: {} });
    if (history)
      socket.deliver({
        type: "session_history",
        sessionId: "ithaca",
        messages: [{ role: "user", content: "Prepare the voyage home" }],
      });
    else {
      socket.deliver({
        type: "text_delta",
        text: "Tidying the hall's mail",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
      });
      root.connection.flushChatDeltas();
    }
    socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input,
      kind: "google",
      ...frame,
    });
  });
  const span = {
    spanId: "ithaca-agent",
    runId: "ithaca-run",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: 0,
  };
  const child = {
    ...span,
    spanId: "google-card",
    parentSpanId: span.spanId,
    kind: "tool" as const,
    name: "gmail",
  };
  root.stores.activity.setState({
    spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
    spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
  });
  const reply = (drawn: ToolCall, approved: boolean, always?: boolean, choice?: Choice) =>
    replyToToolApproval(
      root,
      "ithaca",
      (frame) => root.connection.send(frame),
      drawn,
      approved,
      always,
      choice,
    );
  /** A press on a card drawn for the request the store holds now. */
  const decide = (id: string, approved: boolean, always?: boolean, choice?: Choice) =>
    reply(held(root, id), approved, always, choice);
  function View() {
    const messages = useChatStore((s) => activeChat(s).messages);
    const calls = messages.flatMap((m) => m.toolCalls);
    if (surface === "subagent") return <SubagentView spanId={span.spanId} onApproval={reply} />;
    if (surface === "actions") return <ActivityPage />;
    if (surface === "cards")
      return (
        <>
          {calls.map((call) => (
            <ToolPermissionCard key={call.id} toolCall={call} onApproval={reply} />
          ))}
        </>
      );
    return surface === "timeline" ? (
      <ToolCallTimeline live toolCalls={calls} onApproval={reply} />
    ) : calls[0] ? (
      <ToolPermissionCard toolCall={calls[0]} onApproval={reply} />
    ) : null;
  }
  const view = render(
    <Provided root={root}>
      <View />
      <textarea data-composer />
    </Provided>,
  );
  const answers = () =>
    socket.sent
      .map((frame) => JSON.parse(frame) as ClientMessage)
      .filter((frame) => frame.type === "tool_approval" || frame.type === "tool_denial");
  return {
    root,
    socket,
    view,
    decide,
    answers,
    card: () => view.container.querySelector<HTMLElement>("[data-approval-card]"),
  };
}

test.each(["card", "timeline", "subagent"] as const)(
  "parse failure keeps raw input visible and offers only Deny, which sends one denial (%s)",
  (surface) => {
    const s = socketScene(UNREADABLE, surface);
    const card = s.card();
    expect(card, "UNREADABLE_CARD_DRAWN").not.toBeNull();
    expect(card!.textContent, "UNREADABLE_RAW_INPUT").toContain("invalid");
    expect(card!.textContent, "UNREADABLE_APPROVAL_NEEDED").toContain("Approval needed");
    expect(
      within(card!)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
      "UNREADABLE_ONLY_DENY",
    ).toEqual(["Don't allow"]);
    fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
    expect(s.answers(), "UNREADABLE_DENY_SENDS_ONE_DENIAL").toEqual([DENIAL]);
    expect(s.card(), "UNREADABLE_SETTLED_BY_DENIAL").toBeNull();
  },
);
test.each([
  ["neither shape", UNREADABLE],
  [
    "a read it cannot read",
    { request: "read", operation: "gmail.thread.get", payload: { thread: "invalid" } },
  ],
] as const)(
  "no path sends an approval for a Google card that parses as %s, and its denial still goes",
  (_shape, input) => {
    const s = socketScene(input, "card");
    for (const [always, choice] of [
      [undefined, undefined],
      [true, undefined],
      [undefined, true],
      [true, true],
      [undefined, { choice: "ALLOW_ONCE" }],
    ] as const) {
      let accepted: unknown;
      act(() => {
        accepted = s.decide("google-card", true, always, choice);
      });
      expect(accepted, `UNREADABLE_ALLOW_REFUSED ${JSON.stringify([always, choice])}`).toBe(false);
    }
    expect(s.answers(), "UNREADABLE_NO_APPROVAL_FRAME").toEqual([]);
    expect(s.card(), "UNREADABLE_STILL_ANSWERABLE").not.toBeNull();
    let denied: unknown;
    act(() => {
      denied = s.decide("google-card", false);
    });
    expect(denied, "UNREADABLE_DENIAL_ACCEPTED").toBe(true);
    expect(s.answers(), "UNREADABLE_DENIAL_AFTER_REFUSED_ALLOW").toEqual([DENIAL]);
  },
);
test("a readable mail card on the same socket still offers Allow and sends one approval", () => {
  const s = socketScene(googleApproval(), "card");
  fireEvent.click(
    s.card()!.querySelector<HTMLElement>("[data-kit-approval-actions] [role=button]")!,
  );
  expect(s.answers(), "READABLE_MAIL_ALLOW_SENDS").toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});

// #5599: a host that requires every reply to name its turn refuses an answer to a request the client
// holds no turn for. The client keeps that guard; the card says why, stays answerable, and its chat
// asks the host for the request again, whose announcement brings the turn.
test("an unreadable Google approval with no turn says why its answer did not go, asks the host again, and its next answer goes (#5599)", async () => {
  const s = socketScene(UNREADABLE, "card", { turnId: undefined }, false, 5);
  // The chat's history has arrived, so it is not restoring: a resume now is the chat's own request,
  // not the restoration's, which a socket asks once.
  act(() => {
    const chat = s.root.stores.chat.getState();
    chat.setMessages("ithaca", activeChat(chat).messages);
  });
  expect(
    s.root.stores.chat.getState().buffers.ithaca?.historyConfirmed,
    "a confirmed history",
  ).toBe(true);
  const resumes = () =>
    s.socket.sent
      .map((frame) => JSON.parse(frame) as ClientMessage)
      .filter((frame) => frame.type === "session_resume");
  const deny = () => within(s.card()!).getByRole("button", { name: "Don't allow" });
  const unsent = () => s.card()?.querySelector("[data-google-unreadable-unsent]") ?? null;
  const before = resumes().length;
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_DENIAL_NOT_SENT").toEqual([]);
  expect(unsent()?.textContent ?? null, "UNBOUND_CARD_SAYS_WHY").toBe(
    "Your answer wasn't sent: this request came without the turn it belongs to, so the host could not take it. Brain asked the host to send the request again. Press Don't allow again.",
  );
  expect(unsent()?.getAttribute("role"), "UNBOUND_SAID_AS_AN_ALERT").toBe("alert");
  expect(deny().getAttribute("aria-disabled"), "UNBOUND_CARD_STAYS_ANSWERABLE").toBeNull();
  await act(async () => {});
  expect(resumes().slice(before), "UNBOUND_ASKS_HOST_AGAIN").toEqual([
    { type: "session_resume", sessionId: "ithaca" },
  ]);
  // The host announces the pending request again, with its turn.
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input: UNREADABLE,
      kind: "google",
    }),
  );
  expect(unsent(), "UNBOUND_CLEARED_BY_ANNOUNCEMENT").toBeNull();
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_THEN_BOUND_DENIAL_GOES").toEqual([DENIAL]);
  expect(s.card(), "UNBOUND_THEN_SETTLED").toBeNull();
});

// #5478: the socket keeps a Google approval it cannot read, and only that, for its refusal.
test("a Google approval the client cannot read, sent over the socket, reaches the chat as a refuse-only card (#5478)", () => {
  const s = socketScene(UNREADABLE, "card", {
    revision: "ithaca-rev-1",
    rememberable: true,
    description: "Weave the shroud",
    origin: "https://ithaca.example:443",
    sourceToolUseId: "ithaca-step",
    display: { github: { poster: null, target: null } },
  });
  const card = s.card();
  expect(card, "SOCKET_UNREADABLE_CARD_DRAWN").not.toBeNull();
  expect(
    card!.querySelector("[data-google-unreadable-approval]"),
    "SOCKET_UNREADABLE_KIT_CARD",
  ).not.toBeNull();
  expect(
    card!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
    "SOCKET_UNREADABLE_RAW_INPUT",
  ).toContain("invalid");
  expect(
    within(card!)
      .queryAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    "SOCKET_UNREADABLE_ONLY_DENY",
  ).toEqual(["Don't allow"]);
  expect(
    s.root.stores.connection.getState().lastError,
    "SOCKET_UNREADABLE_NOT_REPORTED_DROPPED",
  ).toBeNull();
  // The client kept the request's identity and nothing else of the frame. Its turn is the client's,
  // stamped on the reply below.
  const tool = activeChat(s.root.stores.chat.getState())
    .messages.flatMap((m) => m.toolCalls)
    .find((call) => call.id === "google-card")!;
  expect(
    { kind: tool.approvalKind, revision: tool.approvalRevision, input: tool.input },
    "SOCKET_UNREADABLE_KEPT",
  ).toEqual({ kind: "google", revision: "ithaca-rev-1", input: UNREADABLE });
  expect(
    [
      tool.approvalDescription,
      tool.approvalOrigin,
      tool.approvalSourceToolUseId,
      tool.approvalDisplay,
    ],
    "SOCKET_UNREADABLE_NOTHING_ELSE_KEPT",
  ).toEqual([undefined, undefined, undefined, undefined]);
  fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
  expect(s.answers(), "SOCKET_UNREADABLE_ONE_DENIAL_ECHOES_TURN").toEqual([
    { ...DENIAL, revision: "ithaca-rev-1" },
  ]);
  expect(s.card(), "SOCKET_UNREADABLE_SETTLED").toBeNull();
});
test.each([
  [
    "an approval request of another kind",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-tool",
      toolName: "Write",
      kind: "tool",
      input: "not a record",
    },
  ],
  [
    "a Google request whose input is not a record",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      toolName: "brain_google_gmail_modify",
      kind: "google",
      input: "invalid",
    },
  ],
  [
    "a Google request with no tool name",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      kind: "google",
      input: UNREADABLE,
    },
  ],
  [
    "a readable Google request broken elsewhere",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      toolName: "brain_google_gmail_modify",
      kind: "google",
      input: googleApproval(),
      description: 7,
    },
  ],
  ["another frame", { type: "text_delta", sessionId: "ithaca", turnId: "turn-ithaca", text: 7 }],
] as const)("a malformed frame is still dropped and reported: %s (#5478)", (_name, malformed) => {
  const s = socketScene(googleApproval(), "card");
  act(() => s.root.stores.connection.getState().clearError());
  act(() => s.socket.deliver(malformed));
  expect(s.root.stores.connection.getState().lastError?.code, "MALFORMED_FRAME_REPORTED").toBe(
    "PROTOCOL_ERROR",
  );
  const ids = activeChat(s.root.stores.chat.getState())
    .messages.flatMap((m) => m.toolCalls)
    .map((call) => call.id);
  expect(ids, "MALFORMED_FRAME_DROPPED").toEqual(["google-card"]);
});

// #5483: a card that names itself a read but does not read as one is drawn by the kit, over the real client.
test.each(["card", "timeline", "subagent"] as const)(
  "a self-named read the app cannot read is the kit's refuse-only card, and Don't allow sends one denial (%s)",
  (surface) => {
    const s = socketScene(UNREADABLE_READ, surface);
    const card = s.card();
    expect(card, "READ_FALLBACK_CARD_DRAWN").not.toBeNull();
    expect(
      card!.querySelector("[data-google-unreadable-approval]"),
      "READ_FALLBACK_KIT_CARD",
    ).not.toBeNull();
    expect(
      card!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
      "READ_FALLBACK_RAW_INPUT",
    ).toContain("ithaca-loom-thread");
    const words = [...card!.querySelectorAll("p")].map((p) => p.textContent ?? "");
    expect(words, "READ_FALLBACK_WORDS").toEqual([UNREADABLE_WORDS]);
    expect(words.join(" "), "READ_FALLBACK_NAMES_NO_SENDER_OR_CAUSE").not.toMatch(
      /\basked\b|\bsent\b|cannot show|\ba read\b|mail|because/i,
    );
    expect(
      within(card!)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
      "READ_FALLBACK_ONLY_DENY",
    ).toEqual(["Don't allow"]);
    fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
    expect(s.answers(), "READ_FALLBACK_ONE_PLAIN_DENIAL").toEqual([DENIAL]);
    expect(s.card(), "READ_FALLBACK_SETTLED").toBeNull();
  },
);
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "a self-named read the app cannot read prints d only with a fine pointer (%p) and setting (%p), and d denies once (#5483)",
  (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = socketScene(UNREADABLE_READ, "timeline");
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      const deny = within(s.card()!).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "READ_FALLBACK_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
      fireEvent.keyDown(s.card()!, { key: "a" });
      expect(s.answers(), "READ_FALLBACK_NO_ALLOW_KEY").toEqual([]);
      fireEvent.keyDown(s.card()!, { key: "d" });
      expect(s.answers(), "READ_FALLBACK_D_DENIES").toEqual(enabled ? [DENIAL] : []);
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);
test.each([true, false])(
  "a self-named read the app cannot read says restored only when the chat marked it, restored=%p (#5483)",
  (restored) => {
    const card = restored
      ? scene(UNREADABLE_READ, false, "ithaca", "restored").card()
      : socketScene(UNREADABLE_READ, "card").card();
    expect(
      card?.querySelector("[data-google-unreadable-approval]"),
      "READ_FALLBACK_KIT_CARD",
    ).not.toBeNull();
    expect(within(card!).queryByText("restored") !== null, "READ_FALLBACK_RESTORED_ON_CARD").toBe(
      restored,
    );
  },
);
// The chat store marks a card raised with no live turn on screen restored; the socket scene's turn is live.
test.each([true, false])(
  "a Google card the app cannot read says restored on the card only when the chat marked it, restored=%p",
  (restored) => {
    const card = restored
      ? scene(UNREADABLE, false, "ithaca", "restored").card()
      : socketScene(UNREADABLE, "card").card();
    expect(card, "UNREADABLE_CARD_DRAWN").not.toBeNull();
    expect(within(card!).queryByText("restored") !== null, "UNREADABLE_RESTORED_ON_CARD").toBe(
      restored,
    );
    expect(
      card!.querySelector("[data-google-unreadable-approval]"),
      "UNREADABLE_KIT_CARD_WIRED",
    ).not.toBeNull();
  },
);
test("parse failure has an unknown effect, so no single-key allow, but d denies", () => {
  const s = scene({ operation: "gmail.draft.send", payload: { message_ids: ["invalid"] } });
  expect(s.view.container.textContent).toContain("Approval needed");
  fireEvent.keyDown(s.card(), { key: "a" });
  expect(s.sent).toEqual([]);
  fireEvent.keyDown(s.card(), { key: "d" });
  expect(s.sent).toEqual([
    {
      type: "tool_denial",
      toolUseId: "google-card",
      channel: "card",
      turnId: "turn-ithaca",
      message: "Denied by user",
    },
  ]);
});
test.each([
  ["answered", "answered on another device"],
  ["ended", "ended with the turn"],
  ["unlisted", ""],
  ["revoked", "no longer yours to answer"],
] as const)("restored Google card closes as %s with no live presentation", (closure, word) => {
  const s = scene(googleApproval(), true);
  expect(s.card()).not.toBeNull();
  act(() => {
    if (closure === "revoked") s.root.stores.chat.getState().revokeRestoredApprovals();
    else
      s.root.stores.chat
        .getState()
        .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure }]);
  });
  expect(s.view.container.textContent).toContain(word || "brain_google_gmail_modify");
  expect(s.view.container.querySelector("[data-kit-approval-card]")).toBeNull();
  expect(s.card()).toBeNull();
  expect(
    s.view.queryByRole("button", { name: /Always allow|for this chat|Archive|Deny/ }),
  ).toBeNull();
  expect(s.view.container.textContent).not.toContain("Approval needed");
  expect(s.decide("google-card", true, true)).toBe(false);
  expect(s.sent).toEqual([]);
});
test("a read-only Google card cannot render controls even outside the timeline", () => {
  const s = scene();
  expect(s.card()).not.toBeNull();
  act(() => {
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure: "ended" }]);
  });
  expect(s.card()).toBeNull();
  expect(s.sent).toEqual([]);
});
test.each([false, true])(
  "dispatch rejects an unoffered or conflicting standing flag, tainted=%s",
  (tainted) => {
    const s = scene(googleApproval("gmail.modify", tainted));
    act(() => {
      s.decide("google-card", true, true, true);
    });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);

test("voice denial followed by a stale card press sends exactly one denial", () => {
  const s = scene(googleApproval(), false, "ithaca");
  const voice = createConversationPermissions(
    s.root,
    s.root.connection.send,
    () => ({ active: true, sessionId: "ithaca", micOn: true, quiet: false, isolated: true }),
    () => {},
    () => {},
  );
  try {
    act(() => {
      voice.frame({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "google-card",
        toolName: "brain_google_gmail_modify",
        kind: "google",
        input: googleApproval(),
      });
      voice.input({
        kind: "input_fragment",
        utteranceId: "refusal",
        sequence: 0,
        origin: "user",
        text: "brain, stop",
        finalization: "final",
        certainty: "known",
        confidence: 1,
      });
    });
    expect(s.decide("google-card", true, true)).toBe(false);
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        turnId: "turn-ithaca",
        channel: "voice",
        message: "Heard “brain, stop”.",
      },
    ]);
    expect(s.card()).toBeNull();
  } finally {
    voice.dispose();
  }
});
test.each(["idle", "cancelled"] as const)(
  "turn %s expires the Google card through the conversation receipt",
  (status) => {
    const s = scene(googleApproval(), true, "ithaca");
    const voice = createConversationPermissions(
      s.root,
      s.root.connection.send,
      () => ({ active: true, sessionId: "ithaca", micOn: true, quiet: false, isolated: true }),
      () => {},
      () => {},
    );
    try {
      act(() => {
        voice.frame({
          type: "tool_approval_request",
          sessionId: "ithaca",
          turnId: "turn-ithaca",
          toolUseId: "google-card",
          toolName: "brain_google_gmail_modify",
          kind: "google",
          input: googleApproval(),
        });
      });
      expect(s.card()).not.toBeNull();
      act(() => {
        voice.frame({ type: "status", sessionId: "ithaca", turnId: "turn-ithaca", status });
      });
      expect(s.card()).toBeNull();
      expect(s.view.container.textContent).toContain(
        status === "cancelled" ? "Cancelled" : "Expired",
      );
      expect(s.sent).toEqual([]);
    } finally {
      voice.dispose();
    }
  },
);
test("a host result withdraws the Google card, and late delivery cannot reopen a closed card", () => {
  const s = scene(googleApproval(), true);
  expect(s.card()).not.toBeNull();
  act(() => {
    s.root.stores.chat.getState().setToolResult(null, "google-card", "Approval expired", true);
  });
  expect(s.card()).toBeNull();
  act(() => {
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure: "ended" }]);
    s.root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        "google-card",
        "brain_google_gmail_modify",
        googleApproval(),
        undefined,
        "google",
      );
  });
  expect(s.view.container.textContent).toContain("ended with the turn");
  expect(s.card()).toBeNull();
  expect(s.sent).toEqual([]);
});
test("send-list refusal uses approved copy in the tool row without changing stored output", () => {
  const s = scene(googleApproval("gmail.draft.send"), true);
  const output = JSON.stringify({
    ok: false,
    tool: GMAIL_TOOL_NAMES.send,
    error: { code: "policy_denied", reason: "recipient_not_allowed", message: "Host refusal" },
  });
  act(() => {
    s.root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        "google-card",
        GMAIL_TOOL_NAMES.send,
        googleApproval("gmail.draft.send"),
        undefined,
        "google",
      );
    s.root.stores.chat.getState().setToolResult(null, "google-card", output, true);
  });
  // Completion collapses the details. Open the actual row to inspect its error.
  fireEvent.click(s.view.container.querySelector("button")!);
  expect(s.view.container.textContent).toContain(
    "Not sent: one recipient isn't on your send list.",
  );
  expect(activeChat(s.root.stores.chat.getState()).messages[0]!.toolCalls[0]!.output).toBe(output);
});
test("the send preview maps the full host payload and label ids stay unnamed", () => {
  const s = scene(googleApproval("gmail.draft.send", true));
  expect(s.view.container.textContent).toContain("penelope@ithaca.example");
  expect(s.view.container.textContent).toContain("*@ithaca.example");
  expect(s.view.container.textContent).toContain("ithaca");
  expect(s.view.container.textContent).toContain("The voyage home");
  expect(s.view.container.textContent).toContain("The crew is ready to sail.");
  expect(s.view.container.querySelector("[data-google-taint-banner]")).not.toBeNull();
  const m = scene();
  expect(m.view.container.textContent).toContain("Label_12");
});

test.each([false, true])(
  "dispatch drops the other taint's standing flag, tainted=%s",
  (tainted) => {
    const s = scene(googleApproval("gmail.modify", tainted));
    act(() => {
      s.decide("google-card", true, tainted || undefined, !tainted || undefined);
    });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);
test("a failed send leaves the card answerable for a later press", () => {
  const s = scene();
  const allow = s.view.container.querySelector<HTMLElement>(
    "[data-kit-approval-actions] [role=button]",
  )!;
  s.root.connection.send = () => false;
  fireEvent.click(allow);
  expect(s.sent).toEqual([]);
  expect(s.card()).not.toBeNull();
  s.root.connection.send = (frame) => {
    s.sent.push(frame);
    return true;
  };
  fireEvent.click(allow);
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "a Google card the app cannot read prints d only with a fine pointer (%p) and setting (%p)",
  (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = scene(UNREADABLE);
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      const deny = within(s.card()).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "UNREADABLE_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);
test.each(["gmail.modify", "gmail.draft.save"] as const)(
  "reversible %s can deny with d",
  (operation) => {
    const s = scene(googleApproval(operation));
    fireEvent.keyDown(s.card(), { key: "d" });
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        message: "Denied by user",
        channel: "card",
        turnId: "turn-ithaca",
      },
    ]);
  },
);
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)("keys print only with a fine pointer (%s) and setting (%s)", (fine, enabled) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(any-pointer: fine)" && fine,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  try {
    const s = scene();
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
    const actions = s.view.container.querySelector("[data-kit-approval-actions]")!;
    expect(
      [...actions.querySelectorAll("[role=button]")].map((button) =>
        / [ad]$/.test(button.querySelector("span")?.textContent ?? ""),
      ),
    ).toEqual([fine && enabled, fine && enabled]);
    if (!enabled) {
      fireEvent.keyDown(s.card(), { key: "a" });
      expect(s.sent).toEqual([]);
      fireEvent.click(actions.querySelector<HTMLElement>("[role=button]")!);
    } else fireEvent.keyDown(s.card(), { key: "a" });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  } finally {
    cleanup();
    if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
    else Reflect.deleteProperty(window, "matchMedia");
  }
});

test.each([false, true])("dispatch drops an unoffered standing flag, tainted=%s", (tainted) => {
  const input = googleApproval("gmail.modify", tainted);
  input.offers = { allow_always: false, allow_for_session: false };
  const s = scene(input);
  act(() => {
    s.decide("google-card", true, !tainted || undefined, tainted || undefined);
  });
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});

test("host tool_resolution withdraws a Google approval without needing its result", () => {
  const s = scene(googleApproval(), true, "ithaca");
  expect(s.card()).not.toBeNull();
  act(() =>
    s.root.connection.handleServerMessage({
      type: "tool_resolution",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      outcome: "expired",
      channel: "card",
      reason: "turn_ended",
    }),
  );
  expect(s.card()).toBeNull();
  expect(s.view.container.textContent).toContain("ended with the turn");
  expect(s.decide("google-card", true)).toBe(false);
  expect(s.sent).toEqual([]);
});

for (const surface of ["card", "timeline", "restored", "actions", "subagent"] as const)
  for (const shape of ["read", "mail"] as const)
    test(`google shape renders ${shape} in ${surface}`, () => {
      const input =
        shape === "read"
          ? {
              request: "read",
              operation: "gmail.thread.get",
              tool: "get_thread",
              arguments: { threadId: "18abc123" },
              choices: ["ALLOW_ONCE", "DENY_ONCE"],
              sessionGrant: true,
            }
          : googleApproval();
      const s = scene(
        input,
        surface === "timeline" || surface === "restored",
        surface === "restored" ? "ithaca" : null,
        surface === "card" || surface === "timeline" ? undefined : surface,
      );
      expect(
        s.view.container.querySelector("[data-google-read-approval]") !== null,
        "GOOGLE_READ_RENDER_ROUTE",
      ).toBe(shape === "read");
      expect(
        s.view.container.querySelector("[data-kit-approval-card]") !== null,
        "GOOGLE_MAIL_RENDER_ROUTE",
      ).toBe(shape === "mail");
      act(() => {
        s.decide(
          "google-card",
          true,
          shape === "read",
          shape === "mail" ? { choice: "ALLOW_ONCE" } : undefined,
        );
      });
      expect(s.sent, "GOOGLE_UI_CROSS_ANSWER_NO_FRAME").toEqual([]);
      if (shape === "read" && (surface === "timeline" || surface === "restored")) {
        fireEvent.click(s.view.getByRole("button", { name: /^Allow once$/ }));
        expect(s.sent, "GOOGLE_READ_ALLOW_ONCE_SENDS_ITS_CHOICE").toEqual([
          {
            type: "tool_approval",
            toolUseId: "google-card",
            updatedInput: { choice: "ALLOW_ONCE" },
            turnId: "turn-ithaca",
            channel: "card",
          },
        ]);
        expect(
          s.view.container.querySelector("[data-google-read-approval][data-answered]")
            ?.textContent ?? "",
          "GOOGLE_READ_TIMELINE_RECEIPT",
        ).toContain("Allowed once");
      }
      if (surface === "actions") {
        const tool = activeChat(s.root.stores.chat.getState()).messages.flatMap(
          (m) => m.toolCalls,
        )[0]!;
        expect(
          approvalOutcome(
            tool,
            tool.id,
            true,
            shape === "read",
            undefined,
            shape === "mail" ? { choice: "ALLOW_ONCE" } : undefined,
          ).frame,
          "GOOGLE_ACTIONS_CROSS_ANSWER_NO_FRAME",
        ).toBeNull();
      }
    });

/* ── #5548: the Actions pane draws a Google approval the client cannot read as the chat does ── */

/** Settles the page's own loads, which this scene's root refuses. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
/** A card's buttons by accessible name: the kit's deny key, when printed, is a hint after the label. */
const buttonNames = (card: HTMLElement) =>
  within(card)
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);
/** Both Google requests this client cannot read, each with a value of its raw input. */
const PANE_UNREADABLE = [
  ["neither shape", UNREADABLE, "invalid"],
  ["a self-named read", UNREADABLE_READ, "ithaca-loom-thread"],
] as const;

test.each(PANE_UNREADABLE)(
  "the Actions pane draws a Google approval the client cannot read (%s) as the kit's refuse-only card, with its raw input (#5548)",
  async (_shape, input, raw) => {
    const s = socketScene(input, "actions");
    await settle();
    const card = s.card();
    expect(card, "PANE_UNREADABLE_CARD_DRAWN").not.toBeNull();
    const kit = card!.querySelector<HTMLElement>("[data-google-unreadable-approval]");
    expect(kit, "PANE_UNREADABLE_KIT_CARD").not.toBeNull();
    expect(
      kit!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
      "PANE_UNREADABLE_RAW_INPUT",
    ).toContain(raw);
    expect(
      [...kit!.querySelectorAll("p")].map((p) => p.textContent ?? ""),
      "PANE_UNREADABLE_WORDS",
    ).toEqual([UNREADABLE_WORDS]);
    expect(buttonNames(card!), "PANE_UNREADABLE_ONLY_DENY").toEqual(["Don't allow"]);
    expect(card!.textContent, "PANE_UNREADABLE_ORIGIN_KEPT").toContain("session ithaca");
    expect(s.answers(), "PANE_UNREADABLE_NOTHING_SENT_YET").toEqual([]);
  },
);

test.each(PANE_UNREADABLE)(
  "Don't allow on the Actions pane sends the chat's plain denial for a Google approval the client cannot read (%s), frame for frame (#5548)",
  async (_shape, input) => {
    const frame = { revision: "ithaca-rev-1" };
    const chat = socketScene(input, "card", frame);
    fireEvent.click(within(chat.card()!).getByRole("button", { name: "Don't allow" }));
    expect(chat.answers(), "CHAT_DENIAL_IS_PLAIN").toEqual([
      { ...DENIAL, revision: "ithaca-rev-1" },
    ]);
    const pane = socketScene(input, "actions", frame);
    await settle();
    fireEvent.click(within(pane.card()!).getByRole("button", { name: "Don't allow" }));
    await settle();
    expect(pane.answers(), "PANE_DENIAL_IS_CHATS").toEqual(chat.answers());
    const tool = activeChat(pane.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect(tool?.status, "PANE_UNREADABLE_DENIED").toBe("denied");
    expect(pane.card(), "PANE_UNREADABLE_SETTLED").toBeNull();
  },
);

test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "the Actions pane's card for a Google approval the client cannot read prints d only with a fine pointer (%p) and setting (%p), and d denies once as in the chat (#5548)",
  async (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = socketScene(UNREADABLE, "actions");
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      await settle();
      const deny = within(s.card()!).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "PANE_UNREADABLE_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
      fireEvent.keyDown(s.card()!, { key: "a" });
      expect(s.answers(), "PANE_UNREADABLE_NO_ALLOW_KEY").toEqual([]);
      fireEvent.keyDown(s.card()!, { key: "d" });
      expect(s.answers(), "PANE_UNREADABLE_D_DENIES").toEqual(enabled ? [DENIAL] : []);
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);

test.each([true, false])(
  "the Actions pane's card for a Google approval the client cannot read says restored only when the chat marked it, restored=%p (#5548)",
  async (restored) => {
    const s = socketScene(UNREADABLE, "actions", {}, restored);
    await settle();
    const tool = activeChat(s.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect(tool?.restored === true, "PANE_UNREADABLE_CHAT_MARKED_RESTORED").toBe(restored);
    const kit = s.card()?.querySelector<HTMLElement>("[data-google-unreadable-approval]");
    expect(kit, "PANE_UNREADABLE_KIT_CARD").not.toBeNull();
    expect(within(kit!).queryByText("restored") !== null, "PANE_UNREADABLE_RESTORED_ON_CARD").toBe(
      restored,
    );
  },
);

test.each([
  [
    "read",
    {
      request: "read",
      operation: "gmail.thread.get",
      tool: "get_thread",
      arguments: { threadId: "ithaca-loom-thread" },
      choices: ["ALLOW_ONCE", "DENY_ONCE"],
      sessionGrant: true,
    },
    "[data-google-read-approval]",
    (card: HTMLElement) => within(card).getByRole("button", { name: "Allow once" }),
    {
      type: "tool_approval",
      toolUseId: "google-card",
      updatedInput: { choice: "ALLOW_ONCE" },
      channel: "card",
      turnId: "turn-ithaca",
    },
  ],
  [
    "mail",
    googleApproval(),
    "[data-google-mail-approval]",
    (card: HTMLElement) =>
      card.querySelector<HTMLElement>("[data-kit-approval-actions] [role=button]")!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
] as const)(
  "a readable Google %s approval on the Actions pane is unchanged: its own kit card, and its answer as before (#5548)",
  async (shape, input, own, allow, sent) => {
    const s = socketScene(input, "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(true));
    await settle();
    const card = s.card()!;
    expect(card.querySelector(own), "PANE_READABLE_OWN_KIT_CARD").not.toBeNull();
    expect(
      card.querySelector("[data-google-unreadable-approval]"),
      "PANE_READABLE_NOT_UNREADABLE",
    ).toBeNull();
    if (shape === "read") {
      // A read card answers only with Google's choices, never a single key; the `d` bound above is the unreadable card's alone.
      fireEvent.keyDown(card, { key: "a" });
      fireEvent.keyDown(card, { key: "d" });
      expect(s.answers(), "PANE_READABLE_NO_SINGLE_KEY").toEqual([]);
    }
    fireEvent.click(allow(card));
    await settle();
    expect(s.answers(), "PANE_READABLE_ANSWER_SENDS").toEqual([sent]);
  },
);

/* ── #5560: a pane decision rereads its request, raw input is plain and bounded, single keys skip repeats and compositions ── */

/** A fine or coarse pointer for one test, undone after it. */
function pointer(fine: boolean) {
  const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(any-pointer: fine)" && fine,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  teardowns.push(() => {
    if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
    else Reflect.deleteProperty(window, "matchMedia");
  });
}
/** A mail card's own buttons: its allow, then its refusal. */
const mailButtons = (card: HTMLElement) => [
  ...card.querySelectorAll<HTMLElement>("[data-kit-approval-actions] [role=button]"),
];
/** The host raises the same card again, as `revision` and with `input`. */
const reraise = (input: Record<string, unknown>, revision: string) => ({
  type: "tool_approval_request",
  sessionId: "ithaca",
  turnId: "turn-ithaca",
  toolUseId: "google-card",
  toolName: "brain_google_gmail_modify",
  input,
  kind: "google",
  revision,
});

test.each(["card", "actions"] as const)(
  "two presses of a mail card's refusal that land before the page redraws send one denial (%s) (#5560)",
  async (surface) => {
    const s = socketScene(googleApproval(), surface);
    await settle();
    const deny = mailButtons(s.card()!)[1]!;
    // Both presses reach the card as it was drawn: the first answer has not redrawn the page yet.
    act(() => {
      deny.click();
      deny.click();
    });
    await settle();
    expect(s.answers(), "STALE_DENIAL_SENDS_ONCE").toEqual([DENIAL]);
  },
);

test("two presses of a network card's Allow once on the Actions pane, both before it redraws as Sending, send one approval (#5560)", async () => {
  const s = socketScene(googleApproval(), "actions");
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "ithaca-net",
      toolName: "Network",
      input: {},
      kind: "tool",
      origin: "https://ithaca.example:443",
      revision: "net-rev-1",
      network: {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        scopes: ["once"],
      },
    }),
  );
  await settle();
  const allowOnce = s.view.getByRole("button", { name: "Allow once" });
  // The first press marks the card Sending in the store; the second lands on the card as it was drawn before that.
  act(() => {
    allowOnce.click();
    allowOnce.click();
  });
  await settle();
  expect(s.answers(), "PANE_STALE_NETWORK_ALLOW_SENDS_ONCE").toEqual([
    {
      type: "tool_approval",
      toolUseId: "ithaca-net",
      revision: "net-rev-1",
      networkScope: "once",
      channel: "card",
      turnId: "turn-ithaca",
    },
  ]);
});

test.each([
  [
    "one this app cannot read",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
  ],
  [
    "another mail write",
    googleApproval("gmail.trash"),
    (card: HTMLElement) => mailButtons(card)[1]!,
  ],
] as const)(
  "an Allow or a refusal on the Actions pane that lands after the host replaced its request with %s sends nothing, and the redrawn card answers the new request (#5560)",
  async (_change, input, refusal) => {
    const s = socketScene(googleApproval(), "actions", { revision: "ithaca-rev-1" });
    await settle();
    const [allow, deny] = mailButtons(s.card()!);
    // The new request arrives, and both presses land on the card as it was drawn before it. The app could
    // refuse an Allow of a request it cannot read for that reason alone; only the drawn request stops the
    // refusal from denying a request nobody saw.
    act(() => {
      s.socket.deliver(reraise(input, "ithaca-rev-2"));
      allow!.click();
      deny!.click();
    });
    await settle();
    expect(s.answers(), "PANE_STALE_PRESS_SENDS_NOTHING").toEqual([]);
    const tool = activeChat(s.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect([tool?.status, tool?.approvalRevision], "PANE_CHANGED_REQUEST_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
    fireEvent.click(refusal(s.card()!));
    await settle();
    expect(s.answers(), "PANE_REDRAWN_CARD_ANSWERS_NEW_REQUEST").toEqual([
      { ...DENIAL, revision: "ithaca-rev-2" },
    ]);
  },
);

/** A long command, one line per voyage: a Google request this app cannot read may carry anything. */
const LONG_COMMAND = `unweave ${"the shroud by night\n".repeat(200)}`;
/** Raw input nothing on this side vouches for (#5560): a repository path and markup, a long command, many fields. */
const HOSTILE = [
  [
    "a path and markup",
    { operation: "gmail.modify", note: "notes/ithaca.md", markup: "<img src=x onerror=alert(1)>" },
  ],
  ["a long command", { operation: "gmail.modify", command: LONG_COMMAND, note: "notes/ithaca.md" }],
  [
    "many fields",
    {
      operation: "gmail.modify",
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`suitor_${i + 1}`, `notes/suitor-${i + 1}.md`]),
      ),
    },
  ],
] as const;
/** How many of a raw input's fields a card draws before it counts the rest. */
const RAW_FIELDS = 12;
/** How many characters of one raw value a card draws before it counts the rest. */
const RAW_VALUE_CAP = 4_000;

for (const [where, surface, read] of [
  ["the chat", "card", false],
  ["the chat's read fallback", "card", true],
  ["the Actions pane", "actions", false],
] as const) {
  test.each(HOSTILE)(
    `raw input with %s renders as bounded plain text in ${where} (#5560)`,
    async (_shape, hostile) => {
      const input: Record<string, unknown> = read ? { request: "read", ...hostile } : hostile;
      const s = socketScene(input, surface);
      await settle();
      const region = s.card()?.querySelector<HTMLElement>("[data-google-unreadable-input]") ?? null;
      expect(region, "RAW_INPUT_REGION_DRAWN").not.toBeNull();
      expect(region!.querySelectorAll("a, [href]").length, "RAW_INPUT_NO_LINK").toBe(0);
      expect(region!.querySelector("img"), "RAW_INPUT_MARKUP_ESCAPED").toBeNull();
      expect(
        [region!.style.maxHeight, region!.style.overflowY],
        "RAW_INPUT_HEIGHT_CLAMPED",
      ).toEqual(["256px", "auto"]);
      const fields = Object.keys(input);
      const drawn = [...region!.querySelectorAll("[data-plain-input-field]")].map(
        (row) => row.firstElementChild?.textContent,
      );
      expect(drawn, "RAW_INPUT_FIELDS_UP_TO_CAP").toEqual(
        fields.slice(0, RAW_FIELDS).map((key) => `${key}:`),
      );
      expect(
        region!.querySelector("[data-plain-input-more]")?.textContent ?? null,
        "RAW_INPUT_REST_COUNTED",
      ).toBe(fields.length > RAW_FIELDS ? `${fields.length - RAW_FIELDS} more fields` : null);
      for (const [key, value] of Object.entries(input).slice(0, RAW_FIELDS)) {
        expect(region!.textContent, `RAW_INPUT_VALUE_AS_TEXT ${key}`).toContain(
          String(value).slice(0, RAW_VALUE_CAP),
        );
      }
    },
  );
}

test.each(["cards", "actions"] as const)(
  "a held d, or a d inside a composition, denies at most the focused one of two pending cards, once (%s) (#5560)",
  async (surface) => {
    const s = socketScene(UNREADABLE, surface);
    act(() =>
      s.socket.deliver({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "google-card-2",
        toolName: "brain_google_gmail_modify",
        input: UNREADABLE,
        kind: "google",
      }),
    );
    await settle();
    const cards = () => [...s.view.container.querySelectorAll<HTMLElement>("[data-approval-card]")];
    expect(cards().length, "TWO_PENDING_CARDS").toBe(2);
    act(() => cards()[0]!.focus());
    // A d that is part of an IME composition is text being typed, never an answer.
    fireEvent.keyDown(cards()[0]!, { key: "d", isComposing: true });
    expect(s.answers(), "COMPOSING_D_DENIES_NOTHING").toEqual([]);
    // A held d: one press, then the key's repeats, wherever focus went after the first answer.
    fireEvent.keyDown(cards()[0]!, { key: "d" });
    for (let i = 0; i < 3; i++)
      fireEvent.keyDown(document.activeElement!, { key: "d", repeat: true });
    await settle();
    expect(
      s.answers().map((frame) => frame.toolUseId),
      "HELD_D_DENIES_FOCUSED_CARD_ONCE",
    ).toEqual(["google-card"]);
    expect(cards().length, "OTHER_CARD_STILL_PENDING").toBe(1);
  },
);

test.each([
  ["gmail.modify", true, true],
  ["gmail.modify", false, true],
  ["gmail.modify", true, false],
  ["gmail.trash", true, true],
  ["gmail.trash", false, true],
] as const)(
  "the Actions pane's %s card prints only keys it binds, only with a fine pointer (%p) and setting (%p) (#5560)",
  async (operation, fine, enabled) => {
    pointer(fine);
    const s = socketScene(googleApproval(operation), "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
    await settle();
    const card = s.card()!;
    const printed = mailButtons(card)
      .map((button) => / ([ad])$/.exec(button.querySelector("span")?.textContent ?? "")?.[1])
      .filter(Boolean);
    const bound = operation === "gmail.modify" ? ["a", "d"] : ["d"];
    expect(printed, "PANE_MAIL_PRINTS_ONLY_BOUND_KEYS").toEqual(fine && enabled ? bound : []);
    // An irreversible card has no allow key, printed or bound (M4).
    fireEvent.keyDown(card, { key: "a" });
    const allowed: Extract<ClientMessage, { type: "tool_approval" }>[] =
      operation === "gmail.modify" && enabled
        ? [
            {
              type: "tool_approval",
              toolUseId: "google-card",
              channel: "card",
              turnId: "turn-ithaca",
            },
          ]
        : [];
    expect(s.answers(), "PANE_MAIL_A_AS_BOUND").toEqual(allowed);
    if (allowed.length === 0) {
      fireEvent.keyDown(card, { key: "d" });
      expect(s.answers(), "PANE_MAIL_D_AS_BOUND").toEqual(enabled ? [DENIAL] : []);
    }
  },
);

/* ── #5560 review round: every card answers only the request it drew, settled Google rows stay inert, Enter and Space answer once ── */

/** The same JSON value with every object's fields in the reverse order. */
function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, field]) => [key, reordered(field)]),
  );
}
/** The request the store holds for the card now: its status and revision. */
const standing = (s: ReturnType<typeof socketScene>) => {
  const tool = held(s.root, "google-card");
  return [tool.status, tool.approvalRevision];
};
/** A Google read card for one thread, as the host raises it. */
const readFor = (threadId: string) => ({
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId },
  choices: ["ALLOW_ONCE", "DENY_ONCE"],
  sessionGrant: true,
});
/** Each way a chat mail card can allow: its Allow, its standing choice, and its `a`. */
const ALLOW_GESTURES = [
  ["Allow", (card: HTMLElement) => fireEvent.click(mailButtons(card)[0]!)],
  [
    "the standing choice",
    (card: HTMLElement) =>
      fireEvent.click(within(card).getByRole("button", { name: /Always allow/ })),
  ],
  ["a", (card: HTMLElement) => fireEvent.keyDown(card, { key: "a" })],
] as const;

for (const [surface, history] of [
  ["card", false],
  ["timeline", false],
  ["subagent", false],
  ["card", true],
] as const) {
  const where = history ? "a restored chat card" : `the chat's ${surface}`;
  test.each(ALLOW_GESTURES)(
    `%s on ${where} that lands after the host replaced its mail write with another sends nothing, and the redrawn card answers the new request (#5560)`,
    async (_gesture, press) => {
      const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" }, history);
      const card = s.card()!;
      act(() => {
        s.socket.deliver(reraise(googleApproval("gmail.trash"), "ithaca-rev-2"));
        press(card);
      });
      await settle();
      expect(s.answers(), "CHAT_STALE_ALLOW_SENDS_NOTHING").toEqual([]);
      expect(standing(s), "CHAT_CHANGED_REQUEST_STILL_PENDING").toEqual([
        "pending_approval",
        "ithaca-rev-2",
      ]);
      fireEvent.click(mailButtons(s.card()!)[1]!);
      expect(s.answers(), "CHAT_REDRAWN_CARD_ANSWERS_NEW_REQUEST").toEqual([
        { ...DENIAL, revision: "ithaca-rev-2" },
      ]);
    },
  );
}

test.each([
  ["one this app cannot read", UNREADABLE],
  ["another mail write", googleApproval("gmail.trash")],
] as const)(
  "a refusal on a chat mail card that lands after the host replaced it with %s denies nothing (#5560)",
  async (_change, input) => {
    const s = socketScene(googleApproval(), "card", { revision: "ithaca-rev-1" });
    const deny = mailButtons(s.card()!)[1]!;
    act(() => {
      s.socket.deliver(reraise(input, "ithaca-rev-2"));
      deny.click();
    });
    await settle();
    expect(s.answers(), "CHAT_STALE_DENIAL_DENIES_NOTHING").toEqual([]);
    expect(standing(s), "CHAT_REPLACEMENT_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
  },
);

/** One field of the request changed, its revision not: each is still another request. */
const SAME_REVISION_CHANGES = [
  [
    "its input",
    {
      input: {
        ...googleApproval(),
        payload: {
          message_ids: ["18abc999"],
          add_label_ids: ["Label_12"],
          remove_label_ids: ["INBOX"],
        },
      },
    },
  ],
  ["its tool", { toolName: "brain_google_gmail_draft" }],
  ["its kind", { kind: "tool" }],
] as const;
for (const surface of ["card", "actions"] as const) {
  test.each(SAME_REVISION_CHANGES)(
    `an Allow that lands after the host changed only %s, under the same revision, sends nothing (${surface}) (#5560)`,
    async (_field, change) => {
      const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" });
      await settle();
      const allow = mailButtons(s.card()!)[0]!;
      act(() => {
        s.socket.deliver({ ...reraise(googleApproval(), "ithaca-rev-1"), ...change });
        allow.click();
      });
      await settle();
      expect(s.answers(), "SAME_REVISION_CHANGE_SENDS_NOTHING").toEqual([]);
      expect(standing(s), "SAME_REVISION_CHANGE_STILL_PENDING").toEqual([
        "pending_approval",
        "ithaca-rev-1",
      ]);
    },
  );
  test(`an Allow that lands after the host raised the same request again, its fields in another order, still answers it (${surface}) (#5560)`, async () => {
    const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" });
    await settle();
    const allow = mailButtons(s.card()!)[0]!;
    act(() => {
      s.socket.deliver(
        reraise(reordered(googleApproval()) as Record<string, unknown>, "ithaca-rev-1"),
      );
      allow.click();
    });
    await settle();
    expect(s.answers(), "REORDERED_INPUT_IS_SAME_REQUEST").toEqual([
      {
        type: "tool_approval",
        toolUseId: "google-card",
        channel: "card",
        turnId: "turn-ithaca",
        revision: "ithaca-rev-1",
      },
    ]);
  });
}

test.each(["card", "timeline"] as const)(
  "a Google read choice that lands after the host asked about another thread sends nothing, and the redrawn card answers the new one (%s) (#5560)",
  async (surface) => {
    const s = socketScene(readFor("ithaca-loom-thread"), surface, { revision: "ithaca-rev-1" });
    const allowOnce = within(s.card()!).getByRole("button", { name: "Allow once" });
    act(() => {
      s.socket.deliver(reraise(readFor("ithaca-suitors-thread"), "ithaca-rev-2"));
      allowOnce.click();
    });
    await settle();
    expect(s.answers(), "CHAT_STALE_READ_CHOICE_SENDS_NOTHING").toEqual([]);
    expect(standing(s), "CHAT_READ_REPLACEMENT_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
    fireEvent.click(within(s.card()!).getByRole("button", { name: "Allow once" }));
    expect(s.answers(), "CHAT_REDRAWN_READ_CARD_ANSWERS").toEqual([
      {
        type: "tool_approval",
        toolUseId: "google-card",
        updatedInput: { choice: "ALLOW_ONCE" },
        revision: "ithaca-rev-2",
        turnId: "turn-ithaca",
        channel: "card",
      },
    ]);
  },
);

/** A mail card's Allow, and the refusal of a card that only refuses. */
const mailAllow = (card: HTMLElement) => mailButtons(card)[0]!;
const dontAllow = (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" });
const readAllowOnce = (card: HTMLElement) =>
  within(card).getByRole("button", { name: "Allow once" });
/** What a card a refused press can leave focus on is called (#5579): an approval of its tool, or a read card's own question. */
const TOOL_CARD = "Approval: brain_google_gmail_modify";
const READ_CARD = "Google asks: Read this email thread?";

test.each([
  [
    "card",
    "a mail write",
    "one this app cannot read",
    googleApproval(),
    UNREADABLE,
    mailAllow,
    TOOL_CARD,
  ],
  [
    "card",
    "one this app cannot read",
    "a mail write",
    UNREADABLE,
    googleApproval(),
    dontAllow,
    TOOL_CARD,
  ],
  [
    "actions",
    "a mail write",
    "one this app cannot read",
    googleApproval(),
    UNREADABLE,
    mailAllow,
    TOOL_CARD,
  ],
  [
    "actions",
    "one this app cannot read",
    "a mail write",
    UNREADABLE,
    googleApproval(),
    dontAllow,
    TOOL_CARD,
  ],
  // #5579: a read card and a mail card are different components, in the timeline and behind the direct card.
  [
    "card",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "card",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "timeline",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "timeline",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "card",
    "a read it cannot read",
    "a read",
    UNREADABLE_READ,
    readFor("ithaca-loom-thread"),
    dontAllow,
    READ_CARD,
  ],
  [
    "card",
    "a read",
    "a read it cannot read",
    readFor("ithaca-loom-thread"),
    UNREADABLE_READ,
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "actions",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "actions",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
] as const)(
  "in the %s, a refused press on %s redrawn as %s leaves focus on the card, named as the card, never on the page (#5560, #5579)",
  async (surface, _from, _to, drawn, replacement, control, name) => {
    const s = socketScene(drawn, surface, { revision: "ithaca-rev-1" });
    await settle();
    const pressed = control(s.card()!);
    act(() => pressed.focus());
    expect(document.activeElement === pressed, "PRESSED_CONTROL_FOCUSED").toBe(true);
    act(() => {
      s.socket.deliver(reraise(replacement, "ithaca-rev-2"));
      pressed.click();
    });
    await settle();
    expect(s.answers(), "REFUSED_PRESS_SENDS_NOTHING").toEqual([]);
    expect(pressed.isConnected, "PRESSED_CONTROL_REDRAWN_AWAY").toBe(false);
    const focused = document.activeElement;
    expect(
      focused === s.card()
        ? "the card"
        : !focused || focused === document.body
          ? "the page"
          : focused.outerHTML.slice(0, 80),
      "REFUSED_PRESS_FOCUS_ON_CARD",
    ).toBe("the card");
    // The element focus came back to is announced as the card: a group, by the card's name.
    const named = within(s.view.container).queryAllByRole("group", { name });
    expect(
      named.includes(focused as HTMLElement)
        ? name
        : `${focused?.getAttribute("role")} "${focused?.getAttribute("aria-label") ?? ""}"`,
      "REFUSED_PRESS_FOCUS_NAMED",
    ).toBe(name);
  },
);

/** The chat's group around a read card, whatever state the card is in. */
const readRow = (s: ReturnType<typeof socketScene>) =>
  s.view.container.querySelector<HTMLElement>("[data-google-read-row]")!;
/** The name a group is announced by: its role and its label, as the transcript reads it. */
const announced = (s: ReturnType<typeof socketScene>, element: HTMLElement) =>
  within(s.view.container).queryAllByRole("group").includes(element)
    ? element.getAttribute("aria-label")
    : `${element.getAttribute("role")} "${element.getAttribute("aria-label") ?? ""}"`;

test.each([
  ["timeline", "Allow once", "Google read approval: allowed once, read thread"],
  [
    "timeline",
    "Allow for this session, Brain",
    "Google read approval: allowed for this session, read thread",
  ],
  ["timeline", "Don't allow", "Google read approval: not allowed, read thread"],
] as const)(
  "in the %s, a read card answered %p is a group named by its outcome and what was read, never as still asking (#5588)",
  async (surface, press, name) => {
    const s = socketScene(readFor("ithaca-loom-thread"), surface);
    await settle();
    expect(announced(s, readRow(s)), "READ_ROW_PENDING_NAME").toBe(READ_CARD);
    fireEvent.click(within(s.card()!).getByRole("button", { name: press }));
    await settle();
    expect(
      readRow(s).querySelector("[data-google-read-approval][data-answered]"),
      "READ_ROW_ANSWERED",
    ).not.toBeNull();
    expect(announced(s, readRow(s)), "READ_ROW_ANSWERED_NAME").toBe(name);
  },
);

test("a read card the host closed is a group named by how it closed and what was read, in the words its line draws (#5588)", async () => {
  const s = socketScene(readFor("ithaca-loom-thread"), "timeline");
  await settle();
  act(() =>
    s.socket.deliver({
      type: "tool_resolution",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      outcome: "expired",
      channel: "card",
      reason: "turn_ended",
    }),
  );
  await settle();
  expect(
    readRow(s).querySelector("[data-google-answered-text]")!.textContent,
    "READ_ROW_CLOSED_LINE",
  ).toMatch(/^Ended without an answer · Read thread/);
  expect(announced(s, readRow(s)), "READ_ROW_CLOSED_NAME").toBe(
    "Google read approval: ended without an answer, read thread",
  );
});

/** A row's own header button, which opens its details. */
const openRow = (s: ReturnType<typeof socketScene>, id: string) =>
  fireEvent.click(s.view.container.querySelector<HTMLElement>(`[data-tool-call="${id}"] button`)!);
/** Raw input with a repository path and markup in it: as a Google row's, it must stay text. */
const LURE = {
  operation: "gmail.modify",
  note: "notes/ithaca.md",
  markup: "<img src=x onerror=alert(1)>",
};

test.each([
  [
    "a Gmail write it refused",
    "brain_google_gmail_modify",
    googleApproval(),
    (card: HTMLElement) => mailButtons(card)[1]!,
    "Label_12",
  ],
  [
    "an unknown Google tool it refused",
    "brain_google_calendar_insert",
    LURE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    "notes/ithaca.md",
  ],
] as const)(
  "once settled, %s keeps its raw input as plain text in its row (#5560)",
  async (_what, toolName, input, refusal, shown) => {
    const s = socketScene(input, "timeline", { toolName });
    fireEvent.click(refusal(s.card()!));
    await settle();
    expect(s.card(), "SETTLED_GOOGLE_ROW_CARD_GONE").toBeNull();
    openRow(s, "google-card");
    const row = s.view.container.querySelector<HTMLElement>('[data-tool-call="google-card"]')!;
    expect(row.querySelector("[data-plain-input]"), "SETTLED_GOOGLE_ROW_PLAIN").not.toBeNull();
    expect(row.querySelectorAll("a, [href]").length, "SETTLED_GOOGLE_ROW_NO_LINK").toBe(0);
    expect(row.querySelector("img"), "SETTLED_GOOGLE_ROW_MARKUP_ESCAPED").toBeNull();
    expect(row.textContent, "SETTLED_GOOGLE_ROW_INPUT_SHOWN").toContain(shown);
  },
);

test("a restored Google card closed by the host keeps its raw input as plain text in its row (#5560)", () => {
  const s = scene(LURE, true, "ithaca", "restored");
  expect(s.card(), "RESTORED_GOOGLE_CARD_DRAWN").not.toBeNull();
  act(() =>
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals("ithaca", [{ toolUseId: "google-card", closure: "ended" }]),
  );
  expect(s.card(), "RESTORED_GOOGLE_CARD_CLOSED").toBeNull();
  // A closed card stays pending in the store, so its row stays open.
  const row = s.view.container.querySelector<HTMLElement>('[data-tool-call="google-card"]')!;
  expect(row.querySelector("[data-plain-input]"), "SETTLED_GOOGLE_ROW_PLAIN").not.toBeNull();
  expect(row.querySelectorAll("a, [href]").length, "SETTLED_GOOGLE_ROW_NO_LINK").toBe(0);
});

test.each([
  ["a Gmail write", "mcp__brain-ui__brain_google_gmail_modify", true],
  ["another tool", "ithaca_ledger", false],
] as const)(
  "a row restored from history for %s draws its input as plain text only if it is a Google tool's (#5560)",
  async (_what, name, google) => {
    const root = createBrainUiRoot({ storage: null });
    roots.push(root);
    root.stores.chat.getState().setActiveSession("ithaca");
    act(() =>
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: "ithaca",
        messages: [
          { role: "user", content: "Tidy the hall's mail", toolCalls: [] },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "stored", name, input: { note: "notes/ithaca.md" }, output: "done" }],
            parts: [{ kind: "tool", toolIndex: 0 }],
          },
        ],
      }),
    );
    function View() {
      const messages = useChatStore((s) => activeChat(s).messages);
      return (
        <ToolCallTimeline
          live
          toolCalls={messages.flatMap((m) => m.toolCalls)}
          onApproval={() => false}
        />
      );
    }
    const view = render(
      <Provided root={root}>
        <View />
      </Provided>,
    );
    fireEvent.click(view.container.querySelector<HTMLElement>('[data-tool-call="stored"] button')!);
    const row = view.container.querySelector<HTMLElement>('[data-tool-call="stored"]')!;
    expect(
      row.querySelector("[data-plain-input]") !== null,
      "HISTORY_ROW_PLAIN_ONLY_FOR_GOOGLE",
    ).toBe(google);
    expect(row.querySelectorAll("a[href]").length > 0, "HISTORY_ROW_LINKS_ONLY_FOR_OTHERS").toBe(
      !google,
    );
  },
);

test.each([
  [
    "the chat's mail card",
    "card",
    googleApproval(),
    (card: HTMLElement) => mailButtons(card)[0]!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
  [
    "the chat's card for a request it cannot read",
    "card",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    DENIAL,
  ],
  [
    "the chat's read card",
    "card",
    readFor("ithaca-loom-thread"),
    (card: HTMLElement) => within(card).getByRole("button", { name: "Allow once" }),
    {
      type: "tool_approval",
      toolUseId: "google-card",
      updatedInput: { choice: "ALLOW_ONCE" },
      turnId: "turn-ithaca",
      channel: "card",
    },
  ],
  [
    "the pane's mail card",
    "actions",
    googleApproval(),
    (card: HTMLElement) => mailButtons(card)[0]!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
  [
    "the pane's card for a request it cannot read",
    "actions",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    DENIAL,
  ],
] as const)(
  "Enter or Space held down, or pressed inside a composition, on %s answers nothing; a fresh Enter answers once (#5560)",
  async (_where, surface, input, control, answer) => {
    const s = socketScene(input, surface);
    await settle();
    const button = control(s.card()!);
    act(() => button.focus());
    for (const key of ["Enter", " "]) {
      fireEvent.keyDown(button, { key, repeat: true });
      expect(s.answers(), `HELD_${key === "Enter" ? "ENTER" : "SPACE"}_ANSWERS_NOTHING`).toEqual(
        [],
      );
      fireEvent.keyDown(button, { key, isComposing: true });
      expect(
        s.answers(),
        `COMPOSING_${key === "Enter" ? "ENTER" : "SPACE"}_ANSWERS_NOTHING`,
      ).toEqual([]);
    }
    fireEvent.keyDown(button, { key: "Enter" });
    await settle();
    expect(s.answers(), "FRESH_ENTER_ANSWERS_ONCE").toEqual([answer]);
  },
);

test("the pane's network card Allow once ignores a held or composing Enter, and a fresh one answers once (#5560)", async () => {
  const s = socketScene(googleApproval(), "actions");
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "ithaca-net",
      toolName: "Network",
      input: {},
      kind: "tool",
      origin: "https://ithaca.example:443",
      revision: "net-rev-1",
      network: {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        scopes: ["once"],
      },
    }),
  );
  await settle();
  const allowOnce = s.view.getByRole("button", { name: "Allow once" });
  act(() => allowOnce.focus());
  fireEvent.keyDown(allowOnce, { key: "Enter", repeat: true });
  fireEvent.keyDown(allowOnce, { key: "Enter", isComposing: true });
  expect(s.answers(), "PANE_NETWORK_HELD_OR_COMPOSING_ENTER_NOTHING").toEqual([]);
  fireEvent.keyDown(allowOnce, { key: "Enter" });
  await settle();
  expect(s.answers(), "PANE_NETWORK_FRESH_ENTER_ONCE").toEqual([
    {
      type: "tool_approval",
      toolUseId: "ithaca-net",
      revision: "net-rev-1",
      networkScope: "once",
      channel: "card",
      turnId: "turn-ithaca",
    },
  ]);
});

test.each([
  ["once, origin and session", ["once", "origin", "session"], "allow once"],
  ["origin and session", ["origin", "session"], "allow this site"],
  ["session only", ["session"], "allow all sites"],
] as const)(
  "the pane's network card with %s prints the scope a selects, and a selects it (#5560)",
  async (_scopes, scopes, hint) => {
    pointer(true);
    const s = socketScene(googleApproval(), "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(true));
    act(() =>
      s.socket.deliver({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "ithaca-net",
        toolName: "Network",
        input: {},
        kind: "tool",
        origin: "https://ithaca.example:443",
        revision: "net-rev-1",
        network: { transport: "http", scheme: "https", host: "ithaca.example", port: 443, scopes },
      }),
    );
    await settle();
    const card = [...s.view.container.querySelectorAll<HTMLElement>("[data-approval-card]")].find(
      (el) => el.textContent?.includes("Network"),
    )!;
    const printed = card.querySelector('[aria-hidden="true"] span')?.textContent ?? "";
    expect(printed, "NETWORK_HINT_NAMES_SELECTED_SCOPE").toBe(`${hint} a`);
    fireEvent.keyDown(card, { key: "a" });
    await settle();
    expect(
      s.answers().map((frame) => (frame.type === "tool_approval" ? frame.networkScope : null)),
      "NETWORK_A_SELECTS_HINTED_SCOPE",
    ).toEqual([scopes[0]]);
  },
);

test("a raw value past the cap puts only the cap in the page, and counts the rest (#5560)", async () => {
  // Under the client's frame cap, far over the value cap.
  const huge = "Penelope weaves by day. ".repeat(40_000);
  const s = socketScene({ operation: "gmail.modify", shroud: huge }, "card");
  const region = s.card()!.querySelector<HTMLElement>("[data-google-unreadable-input]")!;
  const field = [...region.querySelectorAll("[data-plain-input-field]")].find(
    (row) => row.firstElementChild?.textContent === "shroud:",
  )!;
  const value = field.lastElementChild!;
  const cut = value.querySelector("[data-plain-input-cut]");
  expect(
    (value.textContent ?? "").length - (cut?.textContent ?? "").length,
    "RAW_VALUE_CAPPED",
  ).toBe(RAW_VALUE_CAP);
  expect(cut?.textContent, "RAW_VALUE_REST_COUNTED").toBe(
    ` … ${huge.length - RAW_VALUE_CAP} more characters`,
  );
  expect(value.textContent!.startsWith(huge.slice(0, RAW_VALUE_CAP)), "RAW_VALUE_START_SHOWN").toBe(
    true,
  );
  expect(region.textContent!.length, "RAW_INPUT_DOM_BOUNDED").toBeLessThan(RAW_VALUE_CAP + 200);
});
