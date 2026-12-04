// A chat policy panel with nothing to review draws no "To review" section: the
// Gmail allowances (#4212) live under While restricted, so they never keep an
// empty review heading alive in the states where main draws none.
import {
  registerChatPolicyDom,
  unregisterChatPolicyDom,
} from "./chat-policy-dom.js";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type { SafetyHistoryProjection } from "@schlessera/brain-ui-sdk/protocol";
import { ChatPolicyControl } from "../../src/components/chat/chat-policy.js";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";

beforeAll(registerChatPolicyDom);
afterAll(unregisterChatPolicyDom);
afterEach(cleanup);
const controller = { open: true, target: null, openAt() {}, close() {} };
const projection: SafetyHistoryProjection = {
  session: {
    sessionId: "ithaca",
    historyOwnerId: "odysseus",
    historyGeneration: "1",
  },
  evidenceRevision: "1",
  unresolvedCount: 0,
  earliestUnresolvedId: null,
  pendingCount: 0,
  restriction: "normal",
  reasons: [],
  coverage: {
    detectorVersion: 1,
    state: "complete",
    epochs: [],
    exclusions: [],
  },
};
for (const [what, patch] of [
  [
    "unsupported",
    {
      supported: false,
      status: "unavailable",
      reason: null,
      projection: null,
      normal: false,
    },
  ],
  [
    "still reading",
    {
      supported: true,
      status: "loading",
      reason: null,
      projection: null,
      normal: false,
    },
  ],
  [
    "disconnected, last read normal",
    {
      supported: true,
      status: "unavailable",
      reason: "disconnected",
      projection,
      normal: false,
    },
  ],
] as const)
  test(`CHAT_POLICY_NO_EMPTY_REVIEW: ${what} draws no To review section`, () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async () => Response.json({ allowances: [] }),
    });
    root.stores.chat.setState({ activeSessionId: "ithaca" });
    root.authLock.state.setState({ phase: "active" } as never);
    act(() => root.stores.safety.setState(patch as never));
    const view = render(
      <BrainUiProvider root={root}>
        <ChatPolicyControl
          controller={controller}
          phone={false}
          onNewChat={() => {}}
          canShow={() => false}
          onShow={() => {}}
        />
      </BrainUiProvider>
    );
    expect(
      view.container.querySelector("[data-policy-panel]"),
      "the panel is open"
    ).not.toBeNull();
    expect(
      view.container.querySelector('[data-policy-slot="review"]'),
      "CHAT_POLICY_NO_EMPTY_REVIEW"
    ).toBeNull();
    root.dispose();
  });
