import { afterAll, describe, test, expect, beforeEach } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { useChatStore, activeChat } from "../src/stores/chat-store";
import { runStateForFrame } from "../src/hooks/use-websocket";
import { defaultRoot } from "../src/default-root";

const { handleServerMessage, flushChatDeltas } = defaultRoot.connection;

function reset() {
  // Text deltas are coalesced into the next animation frame when one exists;
  // these assertions read the store directly, so force the frame.
  flushChatDeltas();
  useChatStore.setState({
    buffers: {},
    draft: null,
    pendingDraftId: null,
    activeSessionId: null,
    runStates: {},
  });
}

describe("runStateForFrame", () => {
  test("maps frames to session run states", () => {
    expect(runStateForFrame({ type: "text_delta", text: "x" } as ServerMessage)).toBe("streaming");
    expect(runStateForFrame({ type: "status", status: "queued" } as ServerMessage)).toBe("queued");
    expect(runStateForFrame({ type: "status", status: "idle" } as ServerMessage)).toBe("idle");
    expect(
      runStateForFrame({
        type: "result",
        sessionId: "s",
        costUsd: 0,
        durationMs: 0,
        numTurns: 1,
        isError: false,
      } as ServerMessage),
    ).toBe("idle");
  });
});

describe("session demux (handleServerMessage)", () => {
  beforeEach(reset);
  // The default root outlives this file: leave no selected session or
  // buffers behind for the next file in the process (#3720).
  afterAll(reset);

  test("a pending draft binds only to its own announcement, never another session's result", () => {
    const store = useChatStore.getState();
    const draftId = store.startDraftTurn();
    store.addUserMessage(null, "My new topic");
    handleServerMessage({
      type: "session_info",
      sessionId: "other",
      isNew: true,
      draftId: "foreign-draft",
    });
    handleServerMessage({
      type: "result",
      sessionId: "other",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
    });
    expect(useChatStore.getState().pendingDraftId).toBe(draftId);
    expect(useChatStore.getState().buffers.other).toBeUndefined();
    handleServerMessage({ type: "session_info", sessionId: "mine", isNew: true, draftId });
    expect(
      useChatStore
        .getState()
        .buffers.mine.messages.some((message) => message.content === "My new topic"),
    ).toBe(true);
    expect(useChatStore.getState().pendingDraftId).toBeNull();
  });

  test("a background session's deltas accumulate in its own buffer, not the active transcript", () => {
    const store = useChatStore.getState();
    // Session B has a buffer (opened earlier), session A is in view.
    store.setMessages("B", []);
    store.setActiveSession("A");
    store.startAssistantMessage("A");
    store.appendText("A", "hello from A");

    // A frame for the BACKGROUND session B must not touch A's transcript...
    handleServerMessage({
      type: "text_delta",
      text: "B intrudes",
      sessionId: "B",
    } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    const assistant = activeChat(state).messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("hello from A");
    expect(state.runStates["B"]).toBe("streaming"); // badge updated
    // ...but it DOES accumulate into B's own buffer.
    const bAssistant = state.buffers["B"].messages.find((m) => m.role === "assistant");
    expect(bAssistant?.content).toBe("B intrudes");
    expect(state.buffers["B"].isStreaming).toBe(true);
  });

  test("message_blocks arrives after the result and never reopens a finished session", () => {
    const store = useChatStore.getState();
    store.setMessages("A", []);
    store.setActiveSession("A");
    handleServerMessage({
      type: "text_delta",
      text: "Words.",
      sessionId: "A",
      turnId: "t1",
    } as ServerMessage);
    flushChatDeltas();
    handleServerMessage({
      type: "result",
      sessionId: "A",
      turnId: "t1",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
    } as ServerMessage);
    // An idle session has no badge entry at all.
    expect(useChatStore.getState().runStates["A"]).not.toBe("streaming");
    handleServerMessage({
      type: "message_blocks",
      sessionId: "A",
      turnId: "t1",
      blocks: [
        {
          partIndex: 0,
          start: 0,
          end: 6,
          block: { kind: "quote", quote: "Words." },
          confidence: 0.9,
        },
      ],
    } as ServerMessage);
    const state = useChatStore.getState();
    expect(state.runStates["A"]).not.toBe("streaming");
    const assistant = state.buffers["A"].messages.find((m) => m.role === "assistant");
    expect(assistant?.blocks?.[0]?.block).toEqual({ kind: "quote", quote: "Words." });
  });

  test("a Google answered record leaves every session's run state and queue note as it was (#4207)", () => {
    const store = useChatStore.getState();
    useChatStore.setState({ queueNotes: {} });
    for (const id of ["A", "B", "C"]) store.setMessages(id, []);
    store.setActiveSession("A");
    // A finished, B running, C queued behind other work with the host's note.
    handleServerMessage({
      type: "result",
      sessionId: "A",
      turnId: "t1",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
    } as ServerMessage);
    handleServerMessage({
      type: "text_delta",
      text: "Sailing.",
      sessionId: "B",
      turnId: "t2",
    } as ServerMessage);
    handleServerMessage({
      type: "status",
      status: "queued",
      detail: "Two ahead",
      sessionId: "C",
    } as ServerMessage);
    flushChatDeltas();
    const before = {
      runStates: { ...useChatStore.getState().runStates },
      queueNotes: { ...useChatStore.getState().queueNotes },
    };
    expect(before).toEqual({
      runStates: { B: "streaming", C: "queued" },
      queueNotes: { C: "Two ahead" },
    });
    // Resume replays answered records for finished turns; the live answer arrives mid-turn.
    for (const [sessionId, turnId] of [
      ["A", "t1"],
      ["B", "t2"],
      ["C", "t3"],
    ]) {
      handleServerMessage({
        type: "google_read_answered",
        sessionId,
        turnId,
        answer: {
          id: `answered-${sessionId}`,
          sessionId,
          turnId,
          at: 1783846800000,
          operation: "gmail.search",
          tool: "search_threads",
          choice: "ALLOW_ONCE",
          answeredBy: { kind: "search" },
          approval: {
            request: "read",
            operation: "gmail.search",
            tool: "search_threads",
            arguments: { query: "from:penelope" },
            choices: ["ALLOW_ONCE", "DENY_ONCE"],
            sessionGrant: false,
          },
        },
      } as ServerMessage);
    }
    const after = useChatStore.getState();
    expect(
      { runStates: after.runStates, queueNotes: after.queueNotes },
      "GOOGLE_ANSWERED_NO_RUN_STATE",
    ).toEqual(before);
  });

  test("message_links rewrites the turn's links outside code, never reopens a finished session, and leaves other turns alone (#1698)", () => {
    const store = useChatStore.getState();
    store.setMessages("A", []);
    store.setActiveSession("A");
    const answer =
      "The [report]($BRAIN_WORKER_SCRATCH/report.pdf) and [page 2]($BRAIN_WORKER_SCRATCH/report.pdf#page=2).\n" +
      "`[report]($BRAIN_WORKER_SCRATCH/report.pdf)`";
    handleServerMessage({
      type: "text_delta",
      text: answer,
      sessionId: "A",
      turnId: "t1",
    } as ServerMessage);
    handleServerMessage({
      type: "result",
      sessionId: "A",
      turnId: "t1",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
    } as ServerMessage);
    handleServerMessage({
      type: "text_delta",
      text: "[report]($BRAIN_WORKER_SCRATCH/report.pdf)",
      sessionId: "A",
      turnId: "t2",
    } as ServerMessage);
    handleServerMessage({
      type: "result",
      sessionId: "A",
      turnId: "t2",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
    } as ServerMessage);
    const before = useChatStore.getState().buffers["A"].messages;
    handleServerMessage({
      type: "message_links",
      sessionId: "A",
      turnId: "t1",
      links: [
        { from: "$BRAIN_WORKER_SCRATCH/report.pdf", to: ".brain/scratch/turns/t1/report.pdf" },
        {
          from: "$BRAIN_WORKER_SCRATCH/report.pdf#page=2",
          to: ".brain/scratch/turns/t1/report.pdf#page=2",
        },
      ],
    } as ServerMessage);
    const state = useChatStore.getState();
    expect(state.runStates["A"]).not.toBe("streaming");
    const [first, second] = state.buffers["A"].messages.filter((m) => m.role === "assistant");
    const stored =
      "The [report](.brain/scratch/turns/t1/report.pdf) and [page 2](.brain/scratch/turns/t1/report.pdf#page=2).\n" +
      "`[report]($BRAIN_WORKER_SCRATCH/report.pdf)`";
    expect(first.content).toBe(stored);
    expect(first.parts).toEqual([{ kind: "text", text: stored }]);
    // Another turn's answer is its own, even when it links the same path.
    expect(second).toBe(before.filter((m) => m.role === "assistant")[1]);
    // Links that are not there change nothing, not even the message object.
    handleServerMessage({
      type: "message_links",
      sessionId: "A",
      turnId: "t1",
      links: [{ from: "/tmp/other.pdf", to: "x" }],
    } as ServerMessage);
    expect(useChatStore.getState().buffers["A"].messages).toBe(state.buffers["A"].messages);
  });

  for (const blocksFirst of [true, false])
    test(`classified blocks follow the rewritten links, whichever frame comes first (${blocksFirst ? "blocks" : "links"} first, #1698)`, () => {
      const store = useChatStore.getState();
      store.setMessages("A", []);
      store.setActiveSession("A");
      const link = "$BRAIN_WORKER_SCRATCH/report.pdf";
      const to = ".brain/scratch/turns/t1/report.pdf";
      const quote = "> Sing to me of the man, Muse.";
      const streamed = `See [the report](${link}).\n\n${quote}\n\n[ref]: ${link}\n\n${quote}`;
      handleServerMessage({
        type: "text_delta",
        text: streamed,
        sessionId: "A",
        turnId: "t1",
      } as ServerMessage);
      handleServerMessage({
        type: "result",
        sessionId: "A",
        turnId: "t1",
        costUsd: 0,
        durationMs: 1,
        numTurns: 1,
        isError: false,
      } as ServerMessage);
      const spans = [streamed.indexOf(quote), streamed.lastIndexOf(quote)];
      const blocks = {
        type: "message_blocks",
        sessionId: "A",
        turnId: "t1",
        blocks: spans.map((start) => ({
          partIndex: 0,
          start,
          end: start + quote.length,
          block: { kind: "quote", quote: "Sing to me of the man, Muse." },
          confidence: 0.9,
        })),
      } as ServerMessage;
      // A block the rewrite cuts across is dropped rather than drawn over the wrong text.
      const cut = {
        type: "message_blocks",
        sessionId: "A",
        turnId: "t1",
        blocks: [
          {
            partIndex: 0,
            start: 2,
            end: streamed.indexOf(link) + 3,
            block: { kind: "quote", quote: "x" },
            confidence: 0.9,
          },
        ],
      } as ServerMessage;
      const links = {
        type: "message_links",
        sessionId: "A",
        turnId: "t1",
        links: [{ from: link, to }],
      } as ServerMessage;
      for (const frame of blocksFirst ? [blocks, links] : [links, blocks])
        handleServerMessage(frame);
      const answer = () =>
        useChatStore.getState().buffers["A"].messages.find((m) => m.role === "assistant")!;
      expect(answer().content).toBe(streamed.replaceAll(link, to));
      expect(answer().blocks!.map((b) => answer().content.slice(b.start, b.end))).toEqual([
        quote,
        quote,
      ]);
      handleServerMessage(cut);
      expect(answer().blocks).toEqual([]);
    });

  test("a scoped frame for a session with no buffer only updates its badge", () => {
    useChatStore.getState().setActiveSession("A");
    handleServerMessage({ type: "text_delta", text: "ghost", sessionId: "Z" } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    expect(state.buffers["Z"]).toBeUndefined(); // no partial transcript materialized
    expect(state.runStates["Z"]).toBe("streaming"); // badge still tracked
  });

  test("a frame for the active session updates the transcript", () => {
    const store = useChatStore.getState();
    store.setActiveSession("A");
    store.startAssistantMessage("A");

    handleServerMessage({ type: "text_delta", text: "more A", sessionId: "A" } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    const assistant = activeChat(state).messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("more A");
  });

  test("a queued status for a background session shows the queued badge", () => {
    useChatStore.getState().setActiveSession("A");
    handleServerMessage({ type: "status", status: "queued", sessionId: "B" } as ServerMessage);
    expect(useChatStore.getState().runStates["B"]).toBe("queued");
  });

  test("an unscoped frame (legacy) applies to the active view", () => {
    const store = useChatStore.getState();
    store.setActiveSession("A");
    store.startAssistantMessage("A");
    handleServerMessage({ type: "text_delta", text: "legacy" } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    const assistant = activeChat(state).messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("legacy");
  });

  test("an unscoped frame with no active session applies to the draft", () => {
    handleServerMessage({ type: "text_delta", text: "draft text" } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    const assistant = state.draft?.messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("draft text");
    expect(state.activeSessionId).toBeNull();
  });

  test("a session_info for the ACTIVE session materializes its missing buffer (cold reattach)", () => {
    // PWA relaunch mid-turn: activeSessionId restored from storage, no buffer,
    // no draft. The server's snapshot may skip the history frame entirely
    // (first turn, empty history) — session_info alone must create the buffer
    // so the following deltas render instead of streaming into the void.
    useChatStore.setState({ buffers: {}, draft: null, activeSessionId: "S", runStates: {} });

    handleServerMessage({ type: "session_info", sessionId: "S" } as unknown as ServerMessage);
    handleServerMessage({ type: "text_delta", text: "live", sessionId: "S" } as ServerMessage);
    flushChatDeltas();

    const state = useChatStore.getState();
    expect(state.buffers["S"]).toBeDefined();
    const assistant = state.buffers["S"].messages.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("live");
  });

  test("a user message sent before the buffer exists creates it instead of being dropped", () => {
    useChatStore.setState({ buffers: {}, draft: null, activeSessionId: "S", runStates: {} });
    useChatStore.getState().addUserMessage("S", "typed fast");

    const state = useChatStore.getState();
    expect(state.buffers["S"].messages[0].content).toBe("typed fast");
  });

  test("a session_info frame binds an in-progress draft to its sessionId", () => {
    const store = useChatStore.getState();
    store.addUserMessage(null, "hi");

    handleServerMessage({ type: "session_info", sessionId: "S" } as unknown as ServerMessage);

    const state = useChatStore.getState();
    expect(state.activeSessionId).toBe("S");
    expect(state.draft).toBeNull();
    expect(state.buffers["S"].messages[0].content).toBe("hi");
  });
});

describe("chat store setRunState", () => {
  beforeEach(reset);

  test("streaming/queued are recorded; idle clears the entry", () => {
    const s = useChatStore.getState();
    s.setRunState("x", "streaming");
    expect(useChatStore.getState().runStates["x"]).toBe("streaming");
    s.setRunState("x", "queued");
    expect(useChatStore.getState().runStates["x"]).toBe("queued");
    s.setRunState("x", "idle");
    expect("x" in useChatStore.getState().runStates).toBe(false);
  });
});
