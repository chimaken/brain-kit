/**
 * The chat policy disc's state (D59 S1–S5) from the safety store, with the
 * conditions the transcript's safety summary used: only a complete, healthy,
 * current read with nothing unresolved or pending is normal.
 */
import { expect, test } from "bun:test";
import type { SafetyHistoryProjection } from "@schlessera/brain-ui-sdk/protocol";
import { deriveChatPolicy } from "../src/components/chat/chat-policy.js";

const session = { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" };
const epoch = {
  id: "epoch_1",
  backendId: "claude",
  startSequence: "0",
  endSequence: null,
  mandatory: [],
  acknowledged: [],
  status: "complete" as const,
  reason: null,
};
function projection(patch: Partial<SafetyHistoryProjection> = {}): SafetyHistoryProjection {
  return {
    session,
    evidenceRevision: "4",
    unresolvedCount: 0,
    earliestUnresolvedId: null,
    pendingCount: 0,
    restriction: "normal",
    reasons: [],
    coverage: { detectorVersion: 1, state: "complete", epochs: [epoch], exclusions: [] },
    ...patch,
  };
}
const ready = {
  allowed: true,
  status: "ready" as const,
  reason: null,
  normal: true,
  openExposure: false,
};

test("S1: only a complete, healthy, current read with nothing unresolved or pending is normal", () => {
  expect(deriveChatPolicy({ ...ready, projection: projection() }).state).toBe("normal");
  expect(
    deriveChatPolicy({ ...ready, normal: false, projection: projection() }).state,
    "a read the store does not call normal is not normal",
  ).toBe("restricted");
  expect(
    deriveChatPolicy({ ...ready, projection: projection({ restriction: "restricted" }) }).state,
  ).toBe("restricted");
});

test("S2: unresolved inputs on complete coverage are inputs to review, with the count", () => {
  const facts = deriveChatPolicy({
    ...ready,
    normal: false,
    projection: projection({
      unresolvedCount: 2,
      restriction: "restricted",
      reasons: ["unresolved"],
    }),
  });
  expect(facts).toMatchObject({ state: "review", count: 2, restricted: true });
  expect(facts.reason).toBe("2 inputs are waiting for review.");
});

test("S3: pending recording or an open delivery is recording", () => {
  expect(
    deriveChatPolicy({
      ...ready,
      projection: projection({
        pendingCount: 1,
        restriction: "restricted",
        reasons: ["recording_pending"],
      }),
    }).state,
  ).toBe("recording");
  expect(
    deriveChatPolicy({
      ...ready,
      openExposure: true,
      projection: projection({ unresolvedCount: 1, restriction: "restricted" }),
    }).state,
  ).toBe("recording");
});

test("S4: a coverage gap, a failed recorder or capacity is restricted for the chat, and outranks recording", () => {
  const gap = projection({
    restriction: "restricted",
    coverage: {
      detectorVersion: 1,
      state: "incomplete",
      epochs: [{ ...epoch, status: "incomplete", endSequence: "3", reason: "detector_lost" }],
      exclusions: [],
    },
  });
  expect(deriveChatPolicy({ ...ready, projection: gap })).toMatchObject({
    state: "restricted",
    newChatGuidance: true,
  });
  const waiting = projection({
    restriction: "restricted",
    coverage: {
      detectorVersion: 1,
      state: "incomplete",
      epochs: [{ ...epoch, status: "incomplete", reason: "missing_detector_acknowledgement" }],
      exclusions: [],
    },
  });
  expect(
    deriveChatPolicy({ ...ready, projection: waiting }),
    "a recorder still starting is recording, not restricted for the chat",
  ).toMatchObject({
    state: "recording",
    newChatGuidance: false,
    reason:
      "Waiting for the host to confirm input recording. This chat stays restricted while it starts.",
  });
  expect(
    deriveChatPolicy({
      ...ready,
      projection: projection({
        restriction: "restricted",
        reasons: ["recording_failed"],
        pendingCount: 1,
      }),
    }),
  ).toMatchObject({
    state: "restricted",
    reason: "Recording is unavailable. Restrictions remain in effect.",
  });
  expect(
    deriveChatPolicy({
      ...ready,
      projection: projection({
        restriction: "restricted",
        reasons: ["capacity"],
        unresolvedCount: 3,
      }),
    }).state,
  ).toBe("restricted");
});

test("S5: no permission, no read, a disconnect or a read in progress is unknown, never normal", () => {
  expect(deriveChatPolicy({ ...ready, allowed: false, projection: projection() }).state).toBe(
    "unknown",
  );
  expect(deriveChatPolicy({ ...ready, status: "loading", projection: null })).toMatchObject({
    state: "unknown",
    reason: "Reading input history.",
  });
  expect(
    deriveChatPolicy({ ...ready, status: "unavailable", reason: "disconnected", projection: null }),
  ).toMatchObject({ state: "unknown", canRefresh: false });
  expect(
    deriveChatPolicy({ ...ready, status: "unavailable", reason: "capacity", projection: null }),
  ).toMatchObject({ state: "unknown", canRefresh: true });
  const last = deriveChatPolicy({
    ...ready,
    status: "partial",
    projection: projection({ unresolvedCount: 1 }),
  });
  expect(last).toMatchObject({ state: "unknown", count: 1 });
  expect(last.reason).toBe("Evidence unavailable · last read · 1 unresolved input.");
});
