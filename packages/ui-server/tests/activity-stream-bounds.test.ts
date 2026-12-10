/**
 * The activity stream's run → session memo stays bounded across server
 * uptime (#5263): an ended run is forgotten once newer ones have ended, a
 * live run never is while anyone listens, and nobody listening forgets all.
 */
import { expect, test } from "bun:test";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream, ENDED_RUN_SESSIONS } from "../src/activity/stream.js";
import { createUiDb } from "../src/db/client.js";
import type { WSContext } from "../src/ws/clients.js";

const RUNS = ENDED_RUN_SESSIONS * 4;
const socket = () => {
  const sent: string[] = [];
  return {
    sent,
    ws: { send: (text: string) => sent.push(text), close() {}, readyState: 1 } as WSContext,
  };
};
const deltasFor = (sent: string[], spanId: string) =>
  sent.filter((text) => text.includes("activity_delta") && text.includes(spanId)).length;

function fixture() {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    stream = createActivityStream(store);
  /** One session run: a root that names the session, and a tool span that does not. */
  const run = (runId: string) => {
    store.startSpan({
      spanId: `${runId}:root`,
      runId,
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: "sess-ithaca",
      principalId: "odysseus",
    });
    store.startSpan({
      spanId: `${runId}:tool`,
      runId,
      parentSpanId: `${runId}:root`,
      name: "tool:Read",
      kind: "tool",
      origin: "session",
    });
  };
  return {
    db,
    store,
    stream,
    run,
    close: () => {
      stream.close();
      db.close();
    },
  };
}

test("ended runs are forgotten past the grace bound; a live run keeps matching its session", () => {
  const f = fixture();
  try {
    const watcher = socket();
    f.stream.handleSubscribe(
      watcher.ws,
      { type: "activity_subscribe", view: "session", sessionId: "sess-ithaca" },
      "odysseus",
    );
    f.run("voyage");
    f.stream.pump();
    for (let i = 0; i < RUNS; i++) {
      f.run(`island-${i}`);
      f.store.endSpan(`island-${i}:root`, { outcome: "success" });
      f.stream.pump();
      // A run's last deltas follow its root: the cascade that closes its children.
      f.store.endSpan(`island-${i}:tool`, { outcome: "cancelled" });
      f.stream.pump();
    }
    expect(f.stream.memoizedRuns(), "ENDED_RUN_SESSIONS_STAY_BOUNDED").toBeLessThanOrEqual(
      ENDED_RUN_SESSIONS + 1,
    );
    expect(
      deltasFor(watcher.sent, `island-${RUNS - 1}:tool`),
      "AN_ENDED_RUNS_CASCADE_STILL_REACHES_ITS_SESSION",
    ).toBe(2);
    // The live run's tool span names no session: only the memo matches it.
    f.store.appendEvent("voyage:tool", "progress", { step: "Scylla" });
    f.stream.pump();
    expect(deltasFor(watcher.sent, "voyage:tool"), "A_LIVE_RUN_IS_NEVER_FORGOTTEN").toBe(2);
  } finally {
    f.close();
  }
});

test("with nobody listening the memo empties, and a new session subscriber learns its open runs again", () => {
  const f = fixture();
  try {
    const first = socket();
    f.stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "session", sessionId: "sess-ithaca" },
      "odysseus",
    );
    for (let i = 0; i < 8; i++) f.run(`island-${i}`);
    f.stream.pump();
    expect(f.stream.memoizedRuns()).toBe(8);
    f.stream.dropConnection(first.ws);
    // Unseen by any subscriber: these roots end while nobody listens.
    for (let i = 0; i < 8; i++) f.store.endSpan(`island-${i}:root`, { outcome: "success" });
    f.run("voyage");
    f.stream.pump();
    expect(f.stream.memoizedRuns(), "NOBODY_LISTENING_FORGETS_EVERY_RUN").toBe(0);
    const second = socket();
    f.stream.handleSubscribe(
      second.ws,
      { type: "activity_subscribe", view: "session", sessionId: "sess-ithaca" },
      "odysseus",
    );
    f.store.appendEvent("voyage:tool", "progress", { step: "Charybdis" });
    f.stream.pump();
    expect(deltasFor(second.sent, "voyage:tool"), "SNAPSHOT_RELEARNS_THE_OPEN_RUN").toBeGreaterThan(
      0,
    );
  } finally {
    f.close();
  }
});
