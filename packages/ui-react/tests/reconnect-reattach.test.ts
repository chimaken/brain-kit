/**
 * A reconnect in the middle of a running turn (#1013). The browser proof is
 * `connection-continuity-runtime.test.ts`; these pin the two rules it found
 * missing, one layer down:
 *
 * - The host greets every new connection with an unscoped `idle`, also while
 *   the session in view is still running beside another one. That greeting
 *   must not end the stream in view. The page reattaches instead, and the
 *   host's scoped answer to that resume decides.
 * - A history replay of a transcript already drawn keeps the messages it
 *   repeats (their ids, so React keeps their nodes, and their times), and a
 *   live answer it continues stays live until the host's status ends it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { resolveObjectURL } from "node:buffer";
import { PROTOCOL_REV, PROTOCOL_REV_CLIENT_ECHO } from "@schlessera/brain-ui-sdk/protocol";
import { shrinkForReplication, HISTORY_CHUNK_BYTES } from "../../ui-server/src/ws/shrink.js";
import { approvalOutcome } from "../src/components/activity/approval-card.js";
import { replyToToolApproval } from "../src/lib/tool-approval.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  frames() {
    return this.sent.map((raw) => JSON.parse(raw) as { type: string; sessionId?: string });
  }
}
const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

/** A current host speaks first, and holds this client to the turn echo (rev 3+). */
const ECHO_HOST_HELLO = { type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} };

const SIRENS = "Setting out: Sail past the Sirens.";
const history = (answer: string) => [
  { role: "user" as const, content: "Hold: Sail past the Sirens", toolCalls: [] },
  { role: "assistant" as const, content: answer, toolCalls: [] },
];

/** Session s1 in view, its turn streaming the opening of an answer. `hello`: the host greets first. */
function running(opening = SIRENS, hello = false) {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  if (hello) socket.deliver(ECHO_HOST_HELLO);
  const chat = root.stores.chat.getState();
  chat.setActiveSession("s1");
  socket.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
  root.stores.chat.getState().startAssistantMessage("s1");
  root.stores.chat.getState().appendText("s1", opening);
  return { root, socket };
}
const buffer = (root: BrainUiRoot) => root.stores.chat.getState().buffers.s1!;

/** The socket closes under the page, and the page connects again. `hello`: the host greets first. */
function reconnect(root: BrainUiRoot, socket: Socket, hello = false): Socket {
  socket.drop();
  root.connection.reconnectNow();
  const next = Socket.instances.at(-1)!;
  expect(next, "a new socket").not.toBe(socket);
  next.open();
  if (hello) next.deliver(ECHO_HOST_HELLO);
  return next;
}

/** A cold reattach opens a placeholder before the host's history arrives. */
function emptyResume() {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  root.stores.chat.getState().setActiveSession("s1");
  socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
  return { root, socket };
}

describe("a reconnect while the turn in view runs", () => {
  for (const closure of ["answered", "ended", "revoked"] as const) {
    test(`a late pending frame after history cannot revive an approval closed as ${closure}`, () => {
      const { root, socket } = running();
      root.stores.chat.getState().finishAssistantMessage("s1");
      const request = {
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "wax-turn",
        toolUseId: "wax-closed",
        toolName: "Bash",
        input: { command: "seal --ears crew" },
        kind: "command",
      };
      socket.deliver(request);
      root.stores.chat
        .getState()
        .closeRestoredApprovals("s1", [{ toolUseId: request.toolUseId, closure }]);
      expect(
        buffer(root)
          .messages.flatMap((m) => m.toolCalls)
          .find((t) => t.id === request.toolUseId)?.readOnly,
        "the closed card is populated before reconnect",
      ).toBe(closure);
      const next = reconnect(root, socket);
      next.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
      next.deliver(request);
      expect(
        buffer(root)
          .messages.flatMap((m) => m.toolCalls)
          .filter(
            (t) => t.id === request.toolUseId && t.status === "pending_approval" && !t.readOnly,
          ),
        "a late request never restores controls on a closed card",
      ).toHaveLength(0);
      expect(
        next.frames().filter((frame) => ["tool_approval", "tool_denial"].includes(frame.type)),
        "a closed replay sends no decision",
      ).toHaveLength(0);
    });
  }
  test("a restored approval redelivered after user-only history survives the host's running status", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    const request = {
      type: "tool_approval_request",
      sessionId: "s1",
      turnId: "wax-turn",
      toolUseId: "wax-pending",
      toolName: "Bash",
      input: { command: "seal --ears crew" },
      kind: "command",
    };
    socket.deliver(request);
    const pending = () =>
      buffer(root)
        .messages.flatMap((m) => m.toolCalls)
        .filter((t) => t.id === request.toolUseId && t.status === "pending_approval");
    expect(pending(), "the initial restored request is populated").toHaveLength(1);
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
    next.deliver(request);
    expect(pending(), "the host redelivered the original pending request").toHaveLength(1);
    next.deliver({ type: "status", sessionId: "s1", turnId: request.turnId, status: "thinking" });
    expect(pending(), "post-history running status retains the redelivered approval").toHaveLength(
      1,
    );
    expect(pending()[0]!.approvalTurnId).toBe(request.turnId);
    expect(
      next.frames().filter((frame) => ["tool_approval", "tool_denial"].includes(frame.type)),
      "replay never decides",
    ).toHaveLength(0);
  });

  for (const anchor of [false, true])
    test(`recovered tools preserve neighboring text boundaries (${anchor ? "separate" : "coalesced"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      if (anchor) {
        chat.startToolCall("s1", "wax-a", "Bash");
        chat.completeToolCall("s1", "wax-a", "Bash", {});
      }
      chat.appendText("s1", " The crew rowed past Scylla.");
      chat.startToolCall("s1", "wax-c", "Bash");
      chat.completeToolCall("s1", "wax-c", "Bash", {});
      chat.appendText("s1", " Rope held. Live oars.");
      const old = buffer(root).messages.at(-1)!;
      const ids = anchor ? ["wax-a", "wax-b", "wax-c"] : ["wax-b", "wax-c"];
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS + " The crew rowed past Scylla. Rope held.",
            toolCalls: ids.map((id) => ({ id, name: "Bash", input: {} })),
            parts: [
              { kind: "text", text: SIRENS },
              ...(anchor ? [{ kind: "tool", toolIndex: 0 }] : []),
              { kind: "tool", toolIndex: anchor ? 1 : 0 },
              { kind: "text", text: " The crew rowed past Scylla." },
              { kind: "tool", toolIndex: anchor ? 2 : 1 },
              { kind: "text", text: " Rope held." },
            ],
          },
        ],
      });
      const got = buffer(root).messages.at(-1)!;
      expect(
        got.parts.map((p) => (p.kind === "tool" ? got.toolCalls[p.toolIndex]!.id : p.text)),
        "the recovered tool keeps its surrounding text boundaries",
      ).toEqual([
        SIRENS,
        ...(anchor ? ["wax-a"] : []),
        "wax-b",
        " The crew rowed past Scylla.",
        "wax-c",
        " Rope held. Live oars.",
      ]);
      expect(got.id).toBe(old.id);
    });
  test("a completed complementary replay keeps every already drawn tool", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    for (const id of ["wax-a", "wax-c"]) {
      chat.startToolCall("s1", id, "Bash");
      chat.completeToolCall("s1", id, "Bash", {});
    }
    chat.finishAssistantMessage("s1");
    const old = buffer(root).messages.at(-1)!;
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          turnId: "turn-1",
          toolCalls: ["wax-a", "wax-b"].map((id) => ({ id, name: "Bash", input: {} })),
        },
      ],
    });
    const got = buffer(root).messages.at(-1)!;
    expect(
      got.parts.filter((p) => p.kind === "tool").map((p) => got.toolCalls[p.toolIndex]!.id),
      "completed recovery retains the already drawn cards",
    ).toEqual(["wax-a", "wax-b", "wax-c"]);
    expect(got.id).toBe(old.id);
    expect(got.isStreaming).toBe(false);
  });

  for (const split of [false, true])
    test(`clipped later progress keeps a short opening and drawn suffix (${split ? "split" : "coalesced"})`, () => {
      const { root, socket } = running("Row on.");
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      if (split) chat.appendThinking("s1", "Hold fast.");
      chat.appendText("s1", "C".repeat(80000));
      const old = buffer(root).messages.at(-1)!;
      const parts = split
        ? [
            { kind: "text", text: "Row on." + "B".repeat(30000) },
            { kind: "thinking", text: "Hold fast." },
            { kind: "text", text: "C".repeat(300000) },
          ]
        : [{ kind: "text", text: "Row on." + "B".repeat(30000) + "C".repeat(300000) }];
      const replay = shrinkForReplication(
        {
          role: "assistant",
          content: "Row on." + "B".repeat(30000) + "C".repeat(300000),
          toolCalls: [],
          parts,
        },
        HISTORY_CHUNK_BYTES,
      );
      expect(replay.parts.at(-1)!.text).toContain("chars elided]");
      if (split) expect(replay.parts[0]!.text).not.toContain("chars elided]");
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], replay],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "later clipped progress retains the drawn answer",
      ).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toContain("C".repeat(80000));
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
      expect(buffer(root).messages.at(-1)!.content).toEndWith("C".repeat(80000) + " Landed.");
    });
  for (const inHistory of [false, true])
    for (const longer of [false, true])
      test(`a retained approval is revalidated before it can be answered (${inHistory ? "reported" : "omitted"}, ${longer ? "stored" : "live"} base)`, () => {
        const { root, socket } = running();
        socket.deliver({
          type: "tool_approval_request",
          sessionId: "s1",
          turnId: "turn-1",
          toolUseId: "wax-1",
          toolName: "Bash",
          input: { command: "check wax" },
          description: "Check the wax",
        });
        expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
        const old = buffer(root).messages.at(-1)!;
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: SIRENS + (longer ? " Past Scylla." : ""),
              toolCalls: inHistory
                ? [{ id: "wax-1", name: "Bash", input: { command: "check wax" } }]
                : [],
            },
          ],
        });
        const tool = buffer(root).messages.at(-1)!.toolCalls[0]!;
        expect(
          buffer(root)
            .messages.at(-1)!
            .toolCalls.map((t) => t.id),
        ).toEqual(["wax-1"]);
        if (inHistory)
          expect(tool.status, "a reported tool cannot keep stale live approval controls").toBe(
            "complete",
          );
        else {
          expect(tool.status).toBe("pending_approval");
          expect(
            tool.restored,
            "an omitted approval needs recovery evidence before answering",
          ).toBe(true);
          expect(tool.approvalTurnId).toBeUndefined();
        }
        expect(tool.output).toBeUndefined();
        expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
        // A genuinely pending approval is explicitly replayed by the host.
        next.deliver({
          type: "tool_approval_request",
          sessionId: "s1",
          turnId: "turn-1",
          toolUseId: "wax-1",
          toolName: "Bash",
          input: { command: "check wax" },
          description: "Check the wax",
        });
        expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
        expect(buffer(root).messages.at(-1)!.toolCalls).toHaveLength(1);
      });

  for (const longer of [false, true])
    test(`after reconnect replay omits an approval, answering before host re-announcement is refused and leaves the card pending (${longer ? "history copy kept" : "drawn copy kept"})`, () => {
      const { root, socket } = running();
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      // Reconnect once and let the host re-announce so the streaming card carries a card-local approvalTurnId before the tested reconnect.
      const mid = reconnect(root, socket);
      mid.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content: SIRENS, toolCalls: [] }],
      });
      mid.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(
        buffer(root).messages.at(-1)!.toolCalls[0]!.approvalTurnId,
        "card carries approvalTurnId before the tested reconnect",
      ).toBe("turn-1");

      const next = reconnect(root, mid);
      next.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV_CLIENT_ECHO,
        capabilities: {},
      });
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          { role: "assistant", content: SIRENS + (longer ? " Past Scylla." : ""), toolCalls: [] },
        ],
      });
      const retained = buffer(root).messages.at(-1)!.toolCalls[0]!;
      expect(retained.restored).toBe(true);
      expect(
        retained.approvalTurnId,
        "mergeLive clears pre-reconnect approvalTurnId until host re-announces",
      ).toBeUndefined();

      const replies = () =>
        next
          .frames()
          .filter((f) => f.type === "tool_approval" || f.type === "tool_denial") as Record<
          string,
          unknown
        >[];
      for (const approved of [true, false]) {
        expect(
          replyToToolApproval(
            root,
            "s1",
            (message) => root.connection.send(message),
            buffer(root).messages.at(-1)!.toolCalls[0]!,
            approved,
          ),
          `transcript ${approved ? "approval" : "denial"} without a known turn is refused`,
        ).toBe(false);
        expect(replies(), "refused transcript reply sends no frame").toEqual([]);
        expect(
          buffer(root).messages.at(-1)!.toolCalls[0]!.status,
          "card stays pending after refused transcript reply",
        ).toBe("pending_approval");

        const { frame } = approvalOutcome(
          buffer(root).messages.at(-1)!.toolCalls[0],
          "wax-1",
          approved,
        );
        expect(frame).not.toBeNull();
        expect(
          root.connection.send(frame!),
          `actions ${approved ? "approval" : "denial"} without a known turn is refused`,
        ).toBe(false);
        expect(replies(), "refused actions reply sends no frame").toEqual([]);
        expect(
          buffer(root).messages.at(-1)!.toolCalls[0]!.status,
          "card stays pending after refused actions reply",
        ).toBe("pending_approval");
      }

      // Once the host announces the pending request again, the card's turn and echo are restored and answering succeeds.
      next.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(
        replyToToolApproval(
          root,
          "s1",
          (message) => root.connection.send(message),
          buffer(root).messages.at(-1)!.toolCalls[0]!,
          true,
        ),
        "reply succeeds after host re-announces",
      ).toBe(true);
      expect(replies()).toEqual([
        { type: "tool_approval", toolUseId: "wax-1", turnId: "turn-1", channel: "card" },
      ]);
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("approved");
    });

  for (const mode of ["user-only", "bounded-tools"] as const)
    test(`after reconnect ${mode} replay omits a pending approval, answering before host re-announcement is refused`, () => {
      const { root, socket } = running();
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      const mid = reconnect(root, socket);
      mid.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content: SIRENS, toolCalls: [] }],
      });
      mid.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.approvalTurnId).toBe("turn-1");

      const next = reconnect(root, mid);
      next.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV_CLIENT_ECHO,
        capabilities: {},
      });
      if (mode === "user-only") {
        next.deliver({ type: "session_history", sessionId: "s1", messages: [history(SIRENS)[0]] });
      } else {
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: `${SIRENS}\n…[1 tool calls elided]`,
              toolCalls: [],
              parts: [
                { kind: "text", text: SIRENS },
                { kind: "text", text: "\n…[1 tool calls elided]" },
              ],
            },
          ],
        });
      }
      const retained = buffer(root).messages.at(-1)!.toolCalls[0]!;
      expect(retained.restored, `${mode} replay marks retained approval restored`).toBe(true);
      expect(
        retained.approvalTurnId,
        `${mode} replay clears pre-reconnect approvalTurnId`,
      ).toBeUndefined();
      expect(
        replyToToolApproval(
          root,
          "s1",
          (message) => root.connection.send(message),
          buffer(root).messages.at(-1)!.toolCalls[0]!,
          true,
        ),
        `${mode} replay refuses reply without a host-confirmed turn`,
      ).toBe(false);
      expect(
        next.frames().filter((f) => f.type === "tool_approval" || f.type === "tool_denial"),
      ).toEqual([]);
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
    });

  test("longer but lagging history cannot erase newer drawn text", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    chat.appendText("s1", " Rope held.");
    const old = buffer(root).messages.at(-1)!;
    const missed = "Wax for the crew. ".repeat(200);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS + missed).map((m) => ({ ...m, turnId: "turn-1" })),
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "a longer snapshot cannot discard newer drawn text",
    ).toBe(old.content);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
    expect(buffer(root).messages.at(-1)!.content).toBe(old.content + " Landed.");
    // Once storage catches up, its complete copy fills the missed gap.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS + missed + " Rope held. Landed.").map((m) => ({
        ...m,
        turnId: "turn-1",
      })),
    });
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(buffer(root).messages.at(-1)!.content).toBe(SIRENS + missed + " Rope held. Landed.");
  });

  for (const proven of [false, true])
    test(`complementary tools retain the answer across another replay (${proven ? "proven" : "legacy"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      for (const id of ["wax-a", "wax-c"]) {
        chat.startToolCall("s1", id, "Bash");
        chat.completeToolCall("s1", id, "Bash", {});
      }
      chat.appendText("s1", " Live oars.");
      const old = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket);
      const send = (ids: string[]) =>
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: SIRENS,
              toolCalls: ids.map((id) => ({ id, name: "Bash", input: {} })),
              parts: [
                { kind: "text", text: SIRENS },
                ...ids.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              ],
              ...(proven ? { turnId: "turn-1" } : {}),
            },
          ],
        });
      send(["wax-a", "wax-b"]);
      expect(
        buffer(root).messages.at(-1)!.id,
        "complementary progress retains the drawn answer",
      ).toBe(old.id);
      expect(
        buffer(root)
          .messages.at(-1)!
          .toolCalls.map((t) => t.id),
        "missed tools precede newer live progress",
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        buffer(root)
          .messages.at(-1)!
          .parts.filter((p) => p.kind === "tool")
          .map((p) => buffer(root).messages.at(-1)!.toolCalls[p.toolIndex]!.id),
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      send(["wax-a", "wax-b", "wax-c"]);
      expect(
        buffer(root).messages.at(-1)!.id,
        "the next full replay still keeps the drawn answer",
      ).toBe(old.id);
    });
  for (const proven of [false, true])
    test(`a turn ending before history returns keeps its recovered interior progress (${proven ? "proven" : "legacy"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      chat.appendText("s1", " Rowing again. Landed.");
      chat.finishAssistantMessage("s1");
      const old = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket);
      const text = `${SIRENS} Missed tide. Rowing again. Landed.`;
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: text,
            toolCalls: [],
            ...(proven ? { turnId: "turn-1" } : {}),
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "completed interior recovery retains the drawn answer",
      ).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toBe(text);
      expect(buffer(root).isStreaming).toBe(false);
    });

  for (const bounded of [false, true])
    for (const proven of [false, true]) {
      test(`an interior outage gap keeps its answer and stream (${bounded ? "bounded" : "plain"}, ${proven ? "proven" : "legacy"})`, () => {
        const { root, socket } = running();
        const first = bounded ? "Crew rowed. ".repeat(4000) : " Crew rowed. ";
        const late = bounded ? "Rope held. ".repeat(4000) : "Rope held. ";
        const missed = bounded ? "Wax checked. ".repeat(18000) : "Wax checked. ";
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        root.stores.chat.getState().appendText("s1", first + late);
        const old = buffer(root).messages.at(-1)!;
        const input = {
          role: "assistant",
          content: `${SIRENS}${first}${missed}${late}`,
          toolCalls: [],
          parts: [
            { kind: "text", text: SIRENS + first },
            { kind: "text", text: missed },
            { kind: "text", text: late },
          ],
          ...(proven ? { turnId: "turn-1" } : {}),
        };
        const replay = bounded ? shrinkForReplication(input, HISTORY_CHUNK_BYTES) : input;
        if (bounded)
          expect(replay.content, "the real host clipped the gap fixture").toContain(
            "chars elided]",
          );
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [history(SIRENS)[0], replay],
        });
        expect(buffer(root).messages.at(-1)!.id, "an interior gap keeps the original answer").toBe(
          old.id,
        );
        expect(buffer(root).messages.at(-1)!.content).toStartWith(SIRENS + first);
        expect(buffer(root).messages.at(-1)!.content).toEndWith(late);
        expect(buffer(root).messages.at(-1)!.content.split(late)).toHaveLength(2);
        expect(buffer(root).messages.at(-1)!.turnId).toBe(proven ? "turn-1" : undefined);
        next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
        const merged = buffer(root).messages.at(-1)!.content;
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
        expect(buffer(root).messages).toHaveLength(2);
        expect(buffer(root).messages.at(-1)!.content).toBe(`${merged} Landed.`);
      });
    }
  test("a clipped interior gap in one stored text part retains the drawn answer", () => {
    const { root, socket } = running();
    const first = "A".repeat(20000),
      missed = "B".repeat(200000),
      late = "C".repeat(60000);
    root.stores.chat.getState().appendText("s1", first + late);
    const old = buffer(root).messages.at(-1)!;
    const whole = SIRENS + first + missed + late;
    const replay = shrinkForReplication(
      { role: "assistant", content: whole, toolCalls: [], parts: [{ kind: "text", text: whole }] },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.parts[0]!.text).toContain("chars elided]");
    expect(replay.parts[0]!.text).not.toContain(late);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.id,
      "clipped interior gap retains the answer identity",
    ).toBe(old.id);
    expect(buffer(root).messages.at(-1)!.content).toContain(late);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toEndWith(late + " Landed.");
    next.deliver({ type: "status", sessionId: "s1", status: "idle" });
    const terminal = shrinkForReplication(
      {
        role: "assistant",
        content: whole + " Landed.",
        toolCalls: [],
        parts: [{ kind: "text", text: whole + " Landed." }],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(terminal.parts[0]!.text).toContain("chars elided]");
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], terminal],
    });
    expect(
      buffer(root).messages.at(-1)!.id,
      "terminal bounded replay retains the drawn answer",
    ).toBe(old.id);
    expect(
      buffer(root).messages.at(-1)!.content,
      "terminal bounded replay keeps the already drawn suffix",
    ).toEndWith(late + " Landed.");
    expect(buffer(root).isStreaming).toBe(false);
  });
  for (const longer of [false, true])
    test(`a missed interior tool retains answer identity and chronological tool indices (${longer ? "live" : "stored"} base)`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      for (const id of ["wax-a", "wax-c"]) {
        chat.startToolCall("s1", id, "Bash");
        chat.completeToolCall("s1", id, "Bash", { command: id });
      }
      chat.appendThinking("s1", "Hold fast.");
      if (longer) chat.appendText("s1", " Live oars.");
      const old = buffer(root).messages.at(-1)!;
      expect(
        old.toolCalls.map((t) => t.id),
        "the drawn cards are nonempty and have the interior gap",
      ).toEqual(["wax-a", "wax-c"]);
      const tools = ["wax-a", "wax-b", "wax-c"].map((id) => ({
        id,
        name: "Bash",
        input: { command: id },
      }));
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS,
            thinking: "Hold fast.",
            toolCalls: tools,
            parts: [
              { kind: "text", text: SIRENS },
              ...tools.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              { kind: "thinking", text: "Hold fast." },
            ],
          },
        ],
      });
      const merged = buffer(root).messages.at(-1)!;
      expect(merged.id, "interior tool gap retains the answer identity").toBe(old.id);
      expect(
        merged.parts.filter((p) => p.kind === "tool").map((p) => merged.toolCalls[p.toolIndex]!.id),
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        merged.toolCalls.map((t) => t.id),
        "flat tool order agrees with drawn chronological cards",
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        merged.parts.filter((p) => p.kind === "thinking").map((p) => p.text),
        "thinking is drawn once after its retained tool neighbor",
      ).toEqual(["Hold fast."]);
      expect(merged.parts.findIndex((p) => p.kind === "thinking")).toBe(4);
      expect(merged.thinking).toBe("Hold fast.");
      next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS,
            thinking: "Hold fast.",
            toolCalls: tools,
            parts: [
              { kind: "text", text: SIRENS },
              ...tools.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              { kind: "thinking", text: "Hold fast." },
            ],
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "a second tool-gap replay retains the drawn answer",
      ).toBe(old.id);
      next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
    });
  test("clipped text across a missed thinking block does not duplicate live text", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(5000),
      last = "Rope for me. ".repeat(18000);
    root.stores.chat.getState().appendText("s1", first + last);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${last.slice(0, 170000)}`,
        thinking: "Hold fast.",
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "thinking", text: "Hold fast." },
          { kind: "text", text: last.slice(0, 170000) },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(
      replay.parts.filter((p) => p.kind === "text").every((p) => p.text.includes("chars elided]")),
    ).toBe(true);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "thinking boundaries do not duplicate clipped text",
    ).toBe(old.content);
    expect(buffer(root).messages.at(-1)!.parts).toEqual([
      { kind: "text", text: SIRENS + first },
      { kind: "thinking", text: "Hold fast." },
      { kind: "text", text: last },
    ]);
  });
  test("bounded Claude text split across entries keeps a coalesced live answer", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(2500);
    const live = "Rope for me. ".repeat(18000);
    const stored = live.slice(0, 170000);
    root.stores.chat.getState().appendText("s1", first + live);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${stored}`,
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "text", text: stored },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.parts[1]!.text, "the second stored block is actually clipped").toContain(
      "chars elided]",
    );
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "clipped split text keeps the coalesced answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("two clipped stored blocks do not duplicate a coalesced live part", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(5000);
    const second = "Rope for me. ".repeat(18000);
    root.stores.chat.getState().appendText("s1", first + second);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${second.slice(0, 170000)}`,
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "text", text: second.slice(0, 170000) },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(
      replay.parts.every((p) => p.text.includes("chars elided]")),
      "both stored blocks are actually clipped",
    ).toBe(true);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "multiple clipped blocks do not duplicate drawn text",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.content).toBe(old.content);
  });
  test("a clipped aggregate retains newly received tool and trailing text parts", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", "Row through the strait. ".repeat(5000));
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${old.content} Landed.`,
        toolCalls: [
          { id: "wax-1", name: "Bash", input: {}, output: "The wax held. ".repeat(30000) },
        ],
        parts: [
          { kind: "text", text: old.content },
          { kind: "tool", toolIndex: 0 },
          { kind: "text", text: " Landed." },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "the aggregate is actually clipped").toContain("chars elided]");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "new replay text survives aggregate restoration",
    ).toBe(`${old.content} Landed.`);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(
      buffer(root)
        .messages.at(-1)!
        .parts.map((p) => p.kind),
    ).toEqual(["text", "tool", "text"]);
  });
  test("a replay completes tool input before its output arrives", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendToolInput("s1", '{"command":"check');
    expect(
      buffer(root).messages.at(-1)!.toolCalls[0]!.inputJson,
      "a real partial input is guarded",
    ).not.toBe("");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [{ id: "wax-1", name: "Bash", input: { command: "check wax" } }],
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.toolCalls[0]!.input,
      "replayed completed input replaces partial input",
    ).toEqual({ command: "check wax" });
    next.deliver({
      type: "tool_result",
      sessionId: "s1",
      toolUseId: "wax-1",
      output: "The wax held.",
      isError: false,
    });
    expect(buffer(root).messages.at(-1)!.toolCalls[0]!).toMatchObject({
      input: { command: "check wax" },
      output: "The wax held.",
      status: "complete",
    });
  });
  test("bounded legacy history without parts keeps text before its tool", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", " Row through the strait.".repeat(20_000));
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "legacy fixture is actually clipped").toContain("chars elided]");
    expect(replay).not.toHaveProperty("parts");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "clipped legacy parts keep the drawn answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("reopening a background failure preserves its failure and retry handle", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const old = buffer(root).messages.at(-1)!;
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    const failure = { errorClass: "server_error", message: "The harbour did not answer." };
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [],
          turnId: "turn-1",
          failure,
          retryOfTurnId: "turn-1",
        },
      ],
    });
    next.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(
      buffer(root).messages.at(-1)!.failure,
      "replayed terminal failure survives the live text merge",
    ).toEqual(failure);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(
      root.connection.retryTurn("turn-1"),
      "the recovered failure still offers a working retry",
    ).toBe("sent");
    expect(next.frames().filter((f) => f.type === "retry_turn")).toHaveLength(1);
  });
  test("an ordinary background resume ends the old answer when the host names a new turn", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [],
          turnId: "turn-1",
        },
      ],
    });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "ordinary resume finishes the old turn's answer").toBe(false);
    next.deliver({
      type: "text_delta",
      sessionId: "s1",
      turnId: "turn-2",
      text: "Bound to the mast.",
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      history(SIRENS)[0].content,
      SIRENS,
      "Bound to the mast.",
    ]);
  });
  test("an ordinary background history failure keeps the correlated live answer", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    const answer = buffer(root).messages.at(-1)!;
    next.deliver({
      type: "error",
      sessionId: "s1",
      code: "SESSION_LOAD_ERROR",
      message: "The harbour did not answer.",
    });
    expect(buffer(root).isStreaming, "a quiet failed history read cannot end the answer").toBe(
      true,
    );
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    next.deliver({ type: "status", sessionId: "s1", turnId: "turn-1", status: "idle" });
    expect(buffer(root).isStreaming, "the host's terminal evidence ends the answer").toBe(false);
  });
  test("bounded part arrays keep new trailing text carried by the aggregate", () => {
    const { root, socket } = running();
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${old.content} Landed.`,
        toolCalls: old.toolCalls,
        parts: [...old.parts, { kind: "text", text: " Landed." }],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content).toContain("Landed.");
    expect(
      replay.parts.some((p) => p.kind === "text" && p.text === " Landed."),
      "the actual array bound omitted the new part",
    ).toBe(false);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "aggregate progress survives a clipped parts array",
    ).toBe(`${old.content} Landed.`);
    expect(buffer(root).messages.at(-1)!.parts).toEqual([
      ...old.parts,
      { kind: "text", text: " Landed." },
    ]);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  for (const claude of [false, true])
    for (const trailing of ["", " Landed."]) {
      test(`a completed bounded answer keeps every tool part and trailing text (${trailing ? "text" : "tools"}, ${claude ? "Claude separators" : "plain"})`, () => {
        const { root, socket } = running();
        for (let i = 0; i < 150; i++) {
          root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
          root.stores.chat
            .getState()
            .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
        }
        if (trailing) root.stores.chat.getState().appendText("s1", trailing);
        root.stores.chat.getState().finishAssistantMessage("s1");
        const old = buffer(root).messages.at(-1)!;
        expect(buffer(root).isStreaming).toBe(false);
        const replay = shrinkForReplication(
          {
            role: "assistant",
            content: claude
              ? old.parts
                  .filter((p) => p.kind === "text")
                  .map((p) => p.text)
                  .join("\n\n")
              : old.content,
            toolCalls: old.toolCalls,
            parts: old.parts,
          },
          HISTORY_CHUNK_BYTES,
        );
        expect(replay.toolCalls.length, "the completed fixture is genuinely bounded").toBeLessThan(
          150,
        );
        if (claude && trailing)
          expect(
            replay.content.startsWith(old.content),
            "Claude aggregate separators actually differ",
          ).toBe(false);
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [history(SIRENS)[0], replay],
        });
        expect(
          buffer(root).messages.at(-1)!.parts,
          "completed replay keeps all drawn parts",
        ).toEqual(old.parts);
        expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
        expect(buffer(root).isStreaming).toBe(false);
      });
    }
  test("a completed clipped aggregate keeps its drawn trailing block", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", "Row through the strait. ".repeat(5000));
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    root.stores.chat.getState().appendText("s1", " Landed.");
    root.stores.chat.getState().finishAssistantMessage("s1");
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls, parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content).toContain("chars elided]");
    expect(replay.parts.some((p) => p.kind === "text" && p.text === " Landed.")).toBe(false);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "completed clipped aggregate keeps the known trailing block",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  for (const completed of [false, true])
    test(`a ${completed ? "completed" : "live"} bounded replay fills an interior tool gap while retaining its drawn suffix`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      for (let i = 0; i < 150; i++) {
        chat.startToolCall("s1", `wax-${i}`, "Bash");
        chat.setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
      }
      chat.appendText("s1", " The mast held.");
      if (completed) chat.finishAssistantMessage("s1");
      const old = buffer(root).messages.at(-1)!;
      const missed = { ...old.toolCalls[0]!, id: "wax-missed" };
      const tools = [old.toolCalls[0]!, missed, ...old.toolCalls.slice(1)];
      const parts = [
        { kind: "text" as const, text: old.parts[0]!.kind === "text" ? old.parts[0]!.text : "" },
        ...tools.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
        { kind: "text" as const, text: " The mast held." },
      ];
      const replay = shrinkForReplication(
        { role: "assistant", content: old.content, toolCalls: tools, parts },
        HISTORY_CHUNK_BYTES,
      );
      expect(replay.content, "actual replication elided tools").toContain("tool calls elided]");
      expect(
        replay.parts.some((p) => p.kind === "text" && p.text === " The mast held."),
        "actual replication omitted the drawn suffix",
      ).toBe(false);
      expect(
        replay.toolCalls.some((t) => t.id === missed.id),
        "the newly recovered interior card is in the bounded prefix",
      ).toBe(true);
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], replay],
      });
      const answer = buffer(root).messages.at(-1)!;
      expect(answer.id, "a bounded interior tool gap retains the answer identity").toBe(old.id);
      expect(
        answer.parts.filter((p) => p.kind === "tool").map((p) => answer.toolCalls[p.toolIndex]!.id),
        "bounded recovery retains chronological cards",
      ).toEqual(tools.map((t) => t.id));
      expect(answer.content, "bounded recovery retains the drawn text").toBe(old.content);
      expect(buffer(root).isStreaming).toBe(!completed);
      if (completed) return;
      next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
      next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
      expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toBe(old.content + " Landed.");
    });
  test("a size-bounded tool array keeps the tool cards already drawn", () => {
    const { root, socket } = running();
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls, parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.toolCalls.length, "the actual shrinker omitted tool cards").toBeLessThan(
      old.toolCalls.length,
    );
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "elided tools do not replace the answer").toBe(old.id);
    expect(buffer(root).messages.at(-1)!.parts, "elided tools keep chronological parts").toEqual(
      old.parts,
    );
    expect(buffer(root).messages.at(-1)!.toolCalls).toEqual(old.toolCalls);
  });
  test("a bounded stored tool prefix keeps the unstored live tool and trailing text", () => {
    const { root, socket } = running();
    for (let i = 0; i < 149; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const stored = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: stored.content,
        toolCalls: stored.toolCalls,
        parts: stored.parts,
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.toolCalls.length, "the stored prefix is actually bounded").toBeLessThan(149);
    root.stores.chat.getState().startToolCall("s1", "wax-live", "Bash");
    root.stores.chat.getState().appendText("s1", " The mast held.");
    const old = buffer(root).messages.at(-1)!;
    expect(old.toolCalls).toHaveLength(150);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "a bounded stored prefix keeps the live answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    expect(
      buffer(root)
        .messages.at(-1)!
        .toolCalls.map((t) => t.id),
    ).toEqual(old.toolCalls.map((t) => t.id));
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("Claude thinking separators preserve every chronological part", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax for the crew.");
    root.stores.chat.getState().appendText("s1", " Keep rowing.");
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendThinking("s1", "Rope for me.");
    root.stores.chat.getState().appendText("s1", " Landed.");
    const old = buffer(root).messages.at(-1)!;
    expect(old.parts.filter((p) => p.kind === "thinking")).toHaveLength(2);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS} Keep rowing.\n\n Landed.`,
          thinking: "Wax for the crew.\n\nRope for me.",
          toolCalls: old.toolCalls,
          parts: old.parts,
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "thinking separators do not reorder text or tools",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  test("longer thinking merges in its original slot around text and tools", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax.");
    root.stores.chat.getState().appendText("s1", " Keep rowing.");
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendThinking("s1", "Rope.");
    root.stores.chat.getState().appendText("s1", " Landed. More drawn text.");
    const old = buffer(root).messages.at(-1)!;
    const parts = old.parts.map((p) =>
      p.kind === "thinking" ? { ...p, text: `${p.text} Hold fast.` } : p,
    );
    const last = parts.at(-1)!;
    if (last.kind === "text") last.text = " Landed.";
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS} Keep rowing. Landed.`,
          thinking: "Wax. Hold fast.\n\nRope. Hold fast.",
          toolCalls: old.toolCalls,
          parts,
        },
      ],
    });
    const expected = old.parts.map((p) =>
      p.kind === "thinking" ? { ...p, text: `${p.text} Hold fast.` } : p,
    );
    expect(
      buffer(root).messages.at(-1)!.parts,
      "longer thinking stays at each chronological slot",
    ).toEqual(expected);
  });
  test("a size-bounded history keeps the full answer already drawn and continues it", () => {
    const { root, socket } = running();
    const text = " Row through the strait.".repeat(20_000);
    root.stores.chat.getState().appendText("s1", text);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: [], parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "the real host shrinker clipped the fixture").toContain("chars elided]");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "the bounded replay keeps the drawn answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("Claude's aggregate separators around a tool do not replace a live answer", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " Landed.");
    const old = buffer(root).messages.at(-1)!;
    const next = reconnect(root, socket);
    // buildSessionHistory joins assistant entries with two newlines in
    // content; its chronological parts retain the original text blocks.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS}\n\n Landed.`,
          toolCalls: [{ id: "wax-1", name: "Bash", input: {} }],
          parts: [
            { kind: "text", text: SIRENS },
            { kind: "tool", toolIndex: 0 },
            { kind: "text", text: " Landed." },
          ],
        },
      ],
    });
    expect(buffer(root).messages.at(-1)!.id, "the live answer's node survives Claude history").toBe(
      old.id,
    );
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Row on." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${SIRENS} Landed. Row on.`);
  });
  test("the host's unscoped greeting does not end it; the page reattaches and the host's answer decides", () => {
    const { root, socket } = running();
    const before = buffer(root).messages.map((m) => m.id);
    const next = reconnect(root, socket);
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the page reattaches",
    ).toEqual([{ type: "session_resume", sessionId: "s1" }]);

    // Two sessions run on the host, so it greets without a snapshot.
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming, "the greeting is not this session's idle").toBe(true);

    // The host's answer to the resume: the history so far, then running.
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    next.deliver({
      type: "status",
      sessionId: "s1",
      status: "thinking",
      detail: "Session in progress",
    });
    expect(buffer(root).isStreaming, "still running").toBe(true);
    expect(
      buffer(root).messages.map((m) => m.id),
      "the drawn messages are kept",
    ).toEqual(before);

    // The rest of the answer streams into the same message, and the turn ends.
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a turn that ended while the page was away is ended by the host's scoped idle", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Landed.`),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "idle", detail: "Session loaded" });
    expect(buffer(root).isStreaming).toBe(false);
    expect(buffer(root).messages.at(-1)).toMatchObject({
      content: `${SIRENS} Landed.`,
      isStreaming: false,
    });
  });

  test("a turn that ended away, with a queued follow-up now running, ends the kept answer; the new turn's text is its own", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    // The answer in view belongs to turn-1, still streaming as far as the page knows.
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    // The host: turn-1 ended, the follow-up's user message, and turn-2 running.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        ...history(SIRENS),
        { role: "assistant", content: "Rowing on. Landed.", toolCalls: [], turnId: "turn-1" },
        { role: "user", content: "Then bind me to the mast", toolCalls: [] },
      ],
    });
    expect(buffer(root).isStreaming, "a message after the answer ends it").toBe(false);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const messages = buffer(root).messages;
    expect(messages.map((m) => m.content).slice(-3)).toEqual([
      "Rowing on. Landed.",
      "Then bind me to the mast",
      "Bound.",
    ]);
  });

  for (const empty of [false, true])
    for (const status of ["thinking", "tool_executing", "idle", "cancelled"] as const) {
      test(`a stale snapshot status cannot end a newer delivered answer (${empty ? "empty history" : "failed history"}, ${status})`, () => {
        const { root, socket } = running();
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        const next = reconnect(root, socket);
        next.deliver({
          type: "result",
          sessionId: "s1",
          turnId: "turn-1",
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
        const answer = buffer(root).messages.at(-1)!;
        expect(answer).toMatchObject({ content: "Bound.", turnId: "turn-2", isStreaming: true });
        if (empty) next.deliver({ type: "session_history", sessionId: "s1", messages: [] });
        next.deliver({ type: "status", sessionId: "s1", turnId: "turn-1", status });
        expect(buffer(root).isStreaming, "stale snapshot status cannot end the newer answer").toBe(
          true,
        );
        expect(
          root.stores.chat.getState().runStates.s1,
          "stale status cannot settle newer work",
        ).toBe("streaming");
        next.deliver({ type: "status", sessionId: "s1", turnId: "turn-2", status: "thinking" });
        expect(
          buffer(root).isStreaming,
          "a running status cannot prune an empty lagging replay",
        ).toBe(true);
        next.deliver({
          type: "text_delta",
          sessionId: "s1",
          turnId: "turn-2",
          text: " Rope held.",
        });
        expect(
          buffer(root).messages.at(-1)!.id,
          "the subsequent delta reaches the same newer answer",
        ).toBe(answer.id);
        expect(buffer(root).messages.at(-1)!.content).toBe("Bound. Rope held.");
      });
    }
  test("a failed history read cannot end a turn newly delivered on this socket", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const next = reconnect(root, socket);
    next.deliver({
      type: "result",
      sessionId: "s1",
      turnId: "turn-1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const answer = buffer(root).messages.at(-1)!;
    expect(answer.turnId).toBe("turn-2");
    next.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "History unavailable",
      sessionId: "s1",
    });
    expect(buffer(root).isStreaming, "a late load error cannot end a freshly delivered turn").toBe(
      true,
    );
    expect(
      root.stores.connection.getState().lastError?.code,
      "the history error remains observable",
    ).toBe("SESSION_LOAD_ERROR");
    expect(root.stores.chat.getState().runStates.s1).toBe("streaming");
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    expect(buffer(root).messages.at(-1)!.content).toBe("Bound. Rope held.");
  });

  test("a kept answer whose turn the host reports replaced ends, though nothing follows it yet", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        ...history(SIRENS),
        { role: "assistant", content: "Rowing on.", toolCalls: [], turnId: "turn-1" },
      ],
    });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "turn-1's answer is over").toBe(false);
  });

  test("a quiet reattach history error waits for terminal evidence", () => {
    const { root, socket } = running();
    // An answer that knows its turn: a turnless load error is not drawn on it.
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming).toBe(true);
    const answer = buffer(root).messages.at(-1)!;
    next.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "Failed to load session",
      sessionId: "s1",
    });
    expect(buffer(root).isStreaming, "a failed quiet reattach cannot end its answer").toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    next.deliver({
      type: "result",
      sessionId: "s1",
      turnId: "turn-1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a history that stops before the answer being written keeps it, and the turn's end replays the whole", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    const before = buffer(root).messages.map((m) => m.id);
    // A backend that keeps an answer only once it ends: the history so far is the question.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(
      buffer(root).messages.map((m) => m.id),
      "the answer on screen stays",
    ).toEqual(before);
    expect(buffer(root).messages.at(-1)).toMatchObject({ content: SIRENS, isStreaming: true });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the reattach, then the turn's end",
    ).toHaveLength(2);
  });

  test("a replay that names no turn leaves the answer turnless (D52's seen needs a host-proven turn), and a new turn still ends it", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Bound.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Bound.", toolCalls: [] }],
    });
    expect(
      buffer(root).messages.at(-1)!.turnId,
      "no turn the history did not prove",
    ).toBeUndefined();
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Row on." });
    expect(
      buffer(root)
        .messages.map((m) => [m.content, m.turnId ?? null])
        .slice(-2),
    ).toEqual([
      ["Bound.", null],
      ["Row on.", "turn-2"],
    ]);
  });

  test("a second drop before any new text still knows the answer's turn", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const first = reconnect(root, socket);
    first.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Rowing.", toolCalls: [] }],
    });
    first.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
    const second = reconnect(root, first);
    second.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    second.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    second.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "New turn." });
    expect(
      buffer(root)
        .messages.map((m) => m.content)
        .slice(-2),
    ).toEqual(["Rowing.", "New turn."]);
  });

  test("an answer that started while the history was read is not the reattached one", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const next = reconnect(root, socket);
    // Before the resume's answer: turn-1 ends and turn-2's answer opens.
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const opened = buffer(root).messages.at(-1)!.id;
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "turn-2's own answer runs on").toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: " Fast." });
    expect(buffer(root).messages.at(-1)).toMatchObject({ id: opened, content: "Bound. Fast." });
  });

  test("a queued status while reattaching names no running turn: the new-turn check still applies after it", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", sessionId: "s1", status: "queued", detail: "1 waiting" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Rowing.", toolCalls: [] }],
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    expect(
      buffer(root)
        .messages.map((m) => m.content)
        .slice(-2),
    ).toEqual(["Rowing.", "Bound."]);
  });

  test("a tool the host saw finish while the page was away is finished on the page too", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [
            {
              id: "wax-1",
              name: "Bash",
              input: { command: "seal --ears crew" },
              output: "Ears sealed.",
              isError: false,
            },
          ],
        },
      ],
    });
    const tool = buffer(root).messages.at(-1)!.toolCalls[0]!;
    expect(tool).toMatchObject({ id: "wax-1", output: "Ears sealed.", status: "complete" });
  });

  test("a question the host saw answered while the page was away is answered on the page too", () => {
    const { root, socket } = running();
    const rank = {
      id: "rank-1",
      name: "mcp__brain-ui__ask_user_rank",
      input: {
        prompt: "Order raft supplies",
        items: [
          { id: "rope", label: "Rope" },
          { id: "timber", label: "Timber" },
        ],
      },
    };
    root.stores.chat.getState().setAskUserRankRequest("s1", "rank-1", {
      prompt: "Order raft supplies",
      items: [
        { id: "rope", label: "Rope" },
        { id: "timber", label: "Timber" },
      ],
    });
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [
            {
              ...rank,
              output: JSON.stringify({ order: ["timber", "rope"], unchanged: false }),
              isError: false,
            },
          ],
        },
      ],
    });
    const exchange = buffer(root)
      .messages.at(-1)!
      .askUserExchanges?.find((e) => e.requestId === "rank-1");
    expect(exchange?.order, "the host's answer").toEqual(["timber", "rope"]);
  });

  test("thinking after a newly replayed tool stays after that tool", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", " More drawn text.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          thinking: "The wax held.",
          toolCalls: [{ id: "wax-1", name: "Bash", input: {} }],
          parts: [
            { kind: "text", text: SIRENS },
            { kind: "tool", toolIndex: 0 },
            { kind: "thinking", text: "The wax held." },
          ],
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "thinking stays after its newly replayed tool",
    ).toEqual([
      { kind: "text", text: `${SIRENS} More drawn text.` },
      { kind: "tool", toolIndex: 0 },
      { kind: "thinking", text: "The wax held." },
    ]);
  });
  test("longer thinking from the host shows even when the page has more text", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          thinking: "Wax for the crew.",
          toolCalls: [],
          parts: [
            { kind: "thinking", text: "Wax for the crew." },
            { kind: "text", text: SIRENS },
          ],
        },
      ],
    });
    const last = buffer(root).messages.at(-1)!;
    expect(last.content).toBe(`${SIRENS} And more the host has not stored.`);
    expect(
      last.parts
        .filter((p) => p.kind === "thinking")
        .map((p) => (p as { text: string }).text)
        .join(""),
    ).toBe("Wax for the crew.");
  });

  test("thinking the page drew stays drawn when the history's text is as long", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax for the crew, rope for me.");
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    const last = buffer(root).messages.at(-1)!;
    expect(
      last.parts
        .filter((p) => p.kind === "thinking")
        .map((p) => (p as { text: string }).text)
        .join(""),
    ).toBe("Wax for the crew, rope for me.");
  });

  test("text the page missed and a tool it already drew are both kept", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " Later oars.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Past Scylla. Later oars.`),
    });
    const last = buffer(root).messages.at(-1)!;
    expect(
      last.parts
        .filter((p) => p.kind === "text")
        .map((p) => p.text)
        .join(""),
      "the drawn parts include recovered interior text exactly once",
    ).toBe(`${SIRENS} Past Scylla. Later oars.`);
    expect(last.content).toBe(`${SIRENS} Past Scylla. Later oars.`);
    expect(last.toolCalls.map((t) => t.id)).toEqual(["wax-1"]);
    expect(last.parts.filter((p) => p.kind === "tool")).toHaveLength(1);
    expect(
      last.parts.filter((p) => p.kind === "tool").map((p) => last.toolCalls[p.toolIndex]?.id),
      "the retained part references its actual drawn card",
    ).toEqual(["wax-1"]);
  });

  test("a replay in chunks that splits just before the answer draws it once", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    const before = buffer(root).messages.map((m) => m.id);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(
      buffer(root).messages.map((m) => m.id),
      "one answer, the one on screen",
    ).toEqual(before);
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
  });

  for (const chunked of [false, true])
    for (const proven of [false, true]) {
      test(`history inserts a peer's missing user before the live answer (${chunked ? "split" : "single"}, ${proven ? "proven" : "legacy"})`, () => {
        // Both answers have the same opening: only the live tail may move.
        const { root, socket } = running("Bound.");
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        const next = reconnect(root, socket);
        next.deliver({
          type: "result",
          sessionId: "s1",
          turnId: "turn-1",
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
        const before = buffer(root).messages;
        const answer = before.at(-1)!;
        const received = [
          ...history("Bound."),
          { role: "user", content: "Then bind me to the mast", toolCalls: [] },
          {
            role: "assistant",
            content: "Bound.",
            toolCalls: [],
            ...(proven ? { turnId: "turn-2" } : {}),
          },
        ];
        let text = "Bound.";
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: chunked ? received.slice(0, -1) : received,
        });
        expect(
          buffer(root).messages.at(-1)!.id,
          "the inserted user cannot unmount the streaming answer",
        ).toBe(answer.id);
        expect(buffer(root).isStreaming, "inserting the peer's user is not terminal evidence").toBe(
          true,
        );
        if (chunked) {
          expect(
            buffer(root).messages.at(-1)!.turnId,
            "the unreceived answer carries no history proof",
          ).toBeUndefined();
          next.deliver({
            type: "text_delta",
            sessionId: "s1",
            turnId: "turn-2",
            text: " Rope held.",
          });
          text += " Rope held.";
          next.deliver({
            type: "session_history",
            sessionId: "s1",
            append: true,
            messages: received.slice(-1),
          });
        }
        expect(
          buffer(root)
            .messages.slice(0, 2)
            .map((m) => m.id),
          "repeated older text keeps its own rows",
        ).toEqual(before.slice(0, 2).map((m) => m.id));
        expect(buffer(root).messages.at(-1)).toMatchObject({
          id: answer.id,
          timestamp: answer.timestamp,
          content: text,
          isStreaming: true,
          streamTurnId: "turn-2",
        });
        expect(
          buffer(root).messages.at(-1)!.turnId,
          "only history proves the turn for seen tracking",
        ).toBe(proven ? "turn-2" : undefined);
        next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
        next.deliver({
          type: "text_delta",
          sessionId: "s1",
          turnId: "turn-2",
          text: " Rowing again.",
        });
        expect(buffer(root).messages.at(-1)).toMatchObject({
          id: answer.id,
          content: `${text} Rowing again.`,
          isStreaming: true,
        });
        expect(buffer(root).messages.map((m) => m.content)).toEqual([
          "Hold: Sail past the Sirens",
          "Bound.",
          "Then bind me to the mast",
          `${text} Rowing again.`,
        ]);
      });
    }

  for (const chunked of [false, true]) {
    test(`a cold reattach placeholder cannot hide a replayed failure (${chunked ? "split" : "single"})`, () => {
      const { root, socket } = emptyResume();
      const placeholder = buffer(root).messages.at(-1)!;
      expect(placeholder).toMatchObject({ content: "", parts: [], isStreaming: true });
      expect(placeholder.turnId).toBeUndefined();
      const failure = {
        errorClass: "session_too_large",
        message: "Conversation exceeds runtime state capacity",
      };
      const received = [history("")[0], { role: "assistant", content: "", toolCalls: [], failure }];
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: chunked ? received.slice(0, 1) : received,
      });
      expect(
        buffer(root).isStreaming,
        "an uncorrelated empty placeholder is not a delivered peer answer",
      ).toBe(false);
      if (chunked)
        socket.deliver({
          type: "session_history",
          sessionId: "s1",
          append: true,
          messages: received.slice(1),
        });
      expect(buffer(root).messages.at(-1)).toMatchObject({ failure, isStreaming: false });
      expect(buffer(root).messages.at(-1)!.id).not.toBe(placeholder.id);
      expect(buffer(root).messages).toHaveLength(2);
    });
  }

  for (const progress of ["text", "thinking", "tools", "turn", "streamTurn"] as const) {
    test(`a peer's live ${progress} survives its user arriving in history`, () => {
      const { root, socket } = emptyResume();
      const chat = root.stores.chat.getState();
      if (progress === "text") chat.appendText("s1", "Bound.");
      if (progress === "thinking") chat.appendThinking("s1", "Mind the reef.");
      if (progress === "tools") chat.startToolCall("s1", "wax-1", "Bash");
      if (progress === "turn" || progress === "streamTurn") chat.stampTurn("s1", "turn-2");
      const received = {
        role: "assistant",
        content: progress === "text" ? "Bound." : "",
        ...(progress === "thinking" ? { thinking: "Mind the reef." } : {}),
        toolCalls: progress === "tools" ? [{ id: "wax-1", name: "Bash", input: {} }] : [],
      };
      if (progress === "streamTurn") {
        socket.deliver({ type: "session_history", sessionId: "s1", messages: [received] });
        expect(buffer(root).messages.at(-1)!.turnId).toBeUndefined();
        expect(buffer(root).messages.at(-1)!.streamTurnId).toBe("turn-2");
      }
      const answer = buffer(root).messages.at(-1)!;
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history("")[0], received],
      });
      expect(buffer(root).messages.at(-1)).toMatchObject({
        id: answer.id,
        content: answer.content,
        isStreaming: true,
      });
      expect(buffer(root).messages.at(-1)!.thinking).toBe(answer.thinking || undefined);
      expect(
        buffer(root)
          .messages.at(-1)!
          .toolCalls.map((t) => t.id),
      ).toEqual(answer.toolCalls.map((t) => t.id));
      expect(buffer(root).isStreaming).toBe(true);
      expect(buffer(root).messages).toHaveLength(2);
    });
  }

  for (const mismatch of ["turn", "prefix", "tools"] as const) {
    test(`a peer's inserted user does not identify a live answer with a different ${mismatch}`, () => {
      const { root, socket } = running();
      root.stores.chat.getState().stampTurn("s1", "turn-1");
      const next = reconnect(root, socket);
      next.deliver({
        type: "result",
        sessionId: "s1",
        turnId: "turn-1",
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
      next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
      if (mismatch === "tools") root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
      const answer = buffer(root).messages.at(-1)!;
      const prefix = history(SIRENS);
      if (mismatch === "prefix") prefix[0]!.content = "Hold: Sail past Scylla";
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          ...prefix,
          { role: "user", content: "Then bind me to the mast", toolCalls: [] },
          {
            role: "assistant",
            content: "Bound.",
            toolCalls: mismatch === "tools" ? [{ id: "wax-2", name: "Bash", input: {} }] : [],
            ...(mismatch === "turn" ? { turnId: "turn-3" } : {}),
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "an incompatible replay keeps its own message identity",
      ).not.toBe(answer.id);
      expect(buffer(root).isStreaming).toBe(false);
      expect(buffer(root).messages).toHaveLength(4);
      if (mismatch === "tools")
        expect(
          buffer(root)
            .messages.at(-1)!
            .toolCalls.map((t) => t.id),
        ).toEqual(["wax-2"]);
    });
  }

  test("a first chunk that stops early still leaves the turn's end to replay the whole", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const next = reconnect(root, socket);
    // A first chunk that ends before the question on screen, then the rest.
    next.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    expect(
      buffer(root).messages.at(-1)!.turnId,
      "an unreceived live answer carries no history proof",
    ).toBeUndefined();
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the reattach, then the turn's end",
    ).toHaveLength(2);
  });

  test("a history with the same text but less of the answer's tools keeps the tool on screen", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    expect(
      buffer(root)
        .messages.at(-1)!
        .toolCalls.map((t) => t.id),
    ).toEqual(["wax-1"]);
    expect(buffer(root).isStreaming).toBe(true);
  });

  test("a page ahead of the host's stored answer keeps what it has drawn", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history("Setting out:") });
    expect(buffer(root).messages.at(-1)).toMatchObject({ content: SIRENS, isStreaming: true });
  });

  test("a refusal of another request while reattaching is not the resume failing", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    next.deliver({
      type: "error",
      code: "ATTACHMENT_REJECTED",
      message: "Too large",
      sessionId: "s1",
      requestId: "req-1",
    });
    expect(buffer(root).isStreaming, "the answer still runs").toBe(true);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming, "and the greeting is still not its idle").toBe(true);
  });

  test("once the host has answered, a later unscoped idle is the session in view's again", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "status", status: "idle" });
    expect(buffer(root).isStreaming).toBe(false);
  });
});

describe("a history replay of a transcript already drawn", () => {
  test("a sent image keeps its live preview and URL until the message is removed", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const previewUrl = URL.createObjectURL(new Blob(["sail"]));
    chat.addUserMessage("s1", "Chart the harbour", "typed", [
      { previewUrl, mediaType: "image/png" },
    ]);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        { role: "user", content: "Hold: Sail past the Sirens (corrected)", toolCalls: [] },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.attachments?.[0]?.previewUrl,
      "an updated prefix does not drop an unreceived image",
    ).toBe(previewUrl);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: [
        history(SIRENS)[1],
        { role: "user", content: "Chart the harbour", toolCalls: [], attachmentCount: 1 },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.attachments?.[0]?.previewUrl,
      "sent preview survives replay",
    ).toBe(previewUrl);
    expect(resolveObjectURL(previewUrl), "the retained URL was not revoked").toBeDefined();
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    socket.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(
      resolveObjectURL(previewUrl),
      "removing the message still releases the URL",
    ).toBeUndefined();
  });
  test("a partial matching replay keeps its drawn suffix until the host settles it", () => {
    const { root, socket } = running();
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    const before = buffer(root).messages.map((m) => m.id);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    expect(
      buffer(root).messages.map((m) => m.id),
      "the suffix stays between chunks",
    ).toEqual(before);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(1),
    });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages.map((m) => m.id)).toEqual(before);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages, "a genuinely shorter authoritative history settles").toHaveLength(
      1,
    );
    expect(buffer(root).replay, "the completed replay is released").toBeUndefined();
  });

  test("keeps the ids and times of the messages it repeats, and replaces the ones it changes", () => {
    const { root } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const [user, answer] = buffer(root).messages;
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: "s1",
      messages: [
        { role: "user", content: "Hold: Sail past the Sirens", toolCalls: [] },
        { role: "assistant", content: "Rowed past Scylla instead.", toolCalls: [] },
      ],
    });
    const [replayedUser, replayedAnswer] = buffer(root).messages;
    expect(replayedUser).toMatchObject({ id: user!.id, timestamp: user!.timestamp });
    expect(replayedAnswer!.id, "a different answer is a different message").not.toBe(answer!.id);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a tool-only answer replaced by another request's is a different message, though neither has text", () => {
    const { root } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const ask = (id: string) => ({
      id,
      name: "mcp__brain-ui__ask_user_rank",
      input: { prompt: "Order raft supplies", items: [{ id: "rope", label: "Rope" }] },
    });
    const replay = (id: string, turnId: string) =>
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: "s1",
        messages: [
          { role: "user", content: "Hold: Sail past the Sirens", toolCalls: [] },
          {
            role: "assistant",
            content: "",
            toolCalls: [ask(id)],
            parts: [{ kind: "tool", toolIndex: 0 }],
            turnId,
          } as never,
        ],
      });
    replay("rank-1", "turn-1");
    const first = buffer(root).messages[1]!.id;
    replay("rank-1", "turn-1");
    expect(buffer(root).messages[1]!.id, "the same request is the same message").toBe(first);
    replay("rank-2", "turn-1");
    expect(buffer(root).messages[1]!.id, "another request is another message").not.toBe(first);
    const second = buffer(root).messages[1]!.id;
    replay("rank-2", "turn-2");
    expect(buffer(root).messages[1]!.id, "another turn is another message").not.toBe(second);
  });

  test("a replay of a session that was not streaming does not start one", () => {
    const { root } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Landed.`),
    });
    expect(buffer(root).isStreaming).toBe(false);
    expect(buffer(root).messages.at(-1)!.isStreaming).toBe(false);
  });
});

/**
 * An approval answered across a reconnect (#5404, #5391). The host discards a
 * reply that names no turn (rev 3's echo rule), and a reconnect clears the
 * turns the client remembered. So an answer names the turn its request did, or
 * it does not go out: the card stays pending until the host announces the
 * request again. Answers go through the transcript's own path, the real
 * client and its socket.
 */
describe("an approval answered across a reconnect", () => {
  const decisions = (socket: Socket) =>
    socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.type === "tool_approval" || frame.type === "tool_denial");
  const card = (root: BrainUiRoot, id: string) =>
    buffer(root)
      .messages.flatMap((m) => m.toolCalls)
      .find((t) => t.id === id)!;
  const request = (toolUseId: string) => ({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "turn-1",
    toolUseId,
    toolName: "Bash",
    input: { command: "seal --ears crew" },
    description: "Seal the crew's ears",
  });
  const answer = (root: BrainUiRoot, toolUseId: string, approved: boolean) =>
    replyToToolApproval(
      root,
      "s1",
      (message) => root.connection.send(message),
      card(root, toolUseId),
      approved,
    );

  /** Cards restored after a reload: the answer is drawn and finished, then the host announces each request. */
  function restoredCards(...ids: string[]) {
    const { root, socket } = running(SIRENS, true);
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    chat.finishAssistantMessage("s1");
    for (const id of ids) socket.deliver(request(id));
    for (const id of ids) {
      expect(card(root, id), `${id} is a restored card that knows its turn`).toMatchObject({
        status: "pending_approval",
        restored: true,
        approvalTurnId: "turn-1",
      });
    }
    return { root, socket };
  }

  test("a restored card's approval and denial name its own turn when the client has none to echo", () => {
    const { root, socket } = restoredCards("wax-allow", "wax-deny");
    // The reconnect clears the client's remembered turns; nothing is replayed yet.
    const next = reconnect(root, socket, true);
    expect(
      answer(root, "wax-allow", true),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: the approval is sent",
    ).toBe(true);
    expect(
      answer(root, "wax-deny", false),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: the denial is sent",
    ).toBe(true);
    expect(
      decisions(next),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: each reply names the card's turn",
    ).toEqual([
      { type: "tool_approval", toolUseId: "wax-allow", turnId: "turn-1", channel: "card" },
      {
        type: "tool_denial",
        toolUseId: "wax-deny",
        message: "Denied by user",
        turnId: "turn-1",
        channel: "card",
      },
    ]);
  });

  test("a live card answered before its request is announced again is refused, and stays pending", () => {
    const { root, socket } = running(SIRENS, true);
    socket.deliver(request("wax-live"));
    expect(
      card(root, "wax-live").approvalTurnId,
      "a card raised while its answer streams has no turn of its own",
    ).toBeUndefined();
    const next = reconnect(root, socket, true);
    expect(
      answer(root, "wax-live", true),
      "TRANSCRIPT_UNBOUND_REPLY_REFUSED: the page learns the answer did not go out",
    ).toBe(false);
    expect(decisions(next), "nothing goes out without a turn").toEqual([]);
    expect(card(root, "wax-live").status, "the card still waits for a decision").toBe(
      "pending_approval",
    );
    next.deliver(request("wax-live"));
    expect(answer(root, "wax-live", true), "announced again, the card takes the answer").toBe(true);
    expect(decisions(next), "the answer names the announced turn").toEqual([
      { type: "tool_approval", toolUseId: "wax-live", turnId: "turn-1", channel: "card" },
    ]);
    expect(card(root, "wax-live").status, "the card is decided").toBe("approved");
  });

  for (const kept of ["drawn", "history"] as const) {
    test(`a pending card the replay omits, with the ${kept} copy kept, takes an answer only once announced again`, () => {
      const { root, socket } = restoredCards("wax-1");
      const drawn = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket, true);
      // The replay repeats the drawn answer, or carries more of it, and not the card.
      const content = kept === "history" ? `${SIRENS} Past Scylla.` : SIRENS;
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content, toolCalls: [] }],
      });
      const merged = buffer(root).messages.at(-1)!;
      expect(
        [merged.id, merged.content],
        `the drawn message is kept, with the ${kept} copy's text`,
      ).toEqual([drawn.id, content]);
      expect(card(root, "wax-1"), "the omitted card is kept, pending and restored").toMatchObject({
        status: "pending_approval",
        restored: true,
      });
      expect(
        card(root, "wax-1").approvalTurnId,
        "MERGE_LIVE_DROPS_OMITTED_CARD_TURN: it waits to be announced again",
      ).toBeUndefined();
      expect(
        answer(root, "wax-1", false),
        "TRANSCRIPT_REPLAYED_UNBOUND_REPLY_REFUSED: the page learns the answer did not go out",
      ).toBe(false);
      expect(decisions(next), "nothing goes out without a turn").toEqual([]);
      expect(card(root, "wax-1").status, "the card still waits for a decision").toBe(
        "pending_approval",
      );
      next.deliver(request("wax-1"));
      expect(answer(root, "wax-1", false), "announced again, the card takes the answer").toBe(true);
      expect(decisions(next), "the answer names the announced turn").toEqual([
        {
          type: "tool_denial",
          toolUseId: "wax-1",
          message: "Denied by user",
          turnId: "turn-1",
          channel: "card",
        },
      ]);
    });
  }
});
