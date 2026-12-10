// Render test for a replayed message's source (#549): a user message the
// host replays with `source: "voice-dictate"` keeps its spoken mark (#3700:
// the kit's inline amber mic), and one replayed without a source renders as
// typed, with no mark. The frame goes through the
// real client handler into the store, and the stored message is rendered by
// the component the transcript uses. Queries come from `render()`, never
// `screen` — see tests/render/dom.ts for why.
import { registerMessageSourceDom, unregisterMessageSourceDom } from "./message-source-dom.js";
registerMessageSourceDom();

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";

import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { defaultRoot } from "../../src/default-root.js";
import { useChatStore } from "../../src/stores/chat-store.js";

const { flushChatDeltas, handleServerMessage } = defaultRoot.connection;

afterEach(cleanup);
// The default root's chat store outlives this file: hand the next file a fresh one
// (#3720: a leaked active session and backend scope changed another file's renderer).
afterAll(() => useChatStore.setState(useChatStore.getInitialState(), true));
afterAll(unregisterMessageSourceDom);

beforeEach(() => {
  flushChatDeltas();
  useChatStore.setState({
    buffers: {},
    draft: null,
    pendingDraftId: null,
    activeSessionId: null,
    runStates: {},
  });
});

const noop = () => {};

/** Replay `messages` as the host sends them, then render each stored user message. */
function replayAndRender(messages: SessionHistoryMessage[]) {
  useChatStore.getState().setActiveSession("s1");
  handleServerMessage({ type: "session_history", sessionId: "s1", messages });
  const stored = useChatStore.getState().buffers["s1"]!.messages.filter((m) => m.role === "user");
  // The frame reached the store: without this, a badge-free render would
  // pass for an empty transcript.
  expect(stored).toHaveLength(messages.filter((m) => m.role === "user").length);
  return stored.map((message) =>
    render(
      <MessageBubble
        message={message}
        onToolApproval={noop}
        onAskUserSubmit={noop}
        onAskUserCancel={noop}
        onAskUserListSubmit={noop}
      />,
    ),
  );
}

describe("a replayed user message keeps its source", () => {
  test("a dictated message shows the spoken mark after replay", () => {
    const [dictated] = replayAndRender([
      { role: "user", content: "Buy oat milk", toolCalls: [], source: "voice-dictate" },
      { role: "assistant", content: "Added.", toolCalls: [] },
    ]);
    expect(dictated!.container.textContent).toContain("Buy oat milk");
    expect(dictated!.getByRole("img", { name: "Spoken by you" })).toBeTruthy();
    expect(
      dictated!.container.querySelectorAll(".bk-spoken-mark"),
      "one mark, inline in the turn",
    ).toHaveLength(1);
  });

  test("a message replayed without a source renders as typed, with no badge", () => {
    const [typed] = replayAndRender([{ role: "user", content: "Buy oat milk", toolCalls: [] }]);
    expect(typed!.container.textContent).toContain("Buy oat milk");
    expect(typed!.queryByRole("img", { name: /^Spoken by/ })).toBeNull();
    expect(
      typed!.container.querySelector(".bk-spoken-turn"),
      "a legacy turn is a plain bubble",
    ).toBeNull();
    expect(useChatStore.getState().buffers["s1"]!.messages[0]!.source).toBe("typed");
  });
});
