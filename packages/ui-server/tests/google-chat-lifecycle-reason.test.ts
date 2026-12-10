/**
 * A turn's lifecycle in a chat that holds Google data keeps the host's fixed
 * reason, never the backend's own text (#5612 item 8, #5537's rule). When the
 * backend's `startTurn` rejects, the rejection's message is the runtime's, and
 * it can repeat what the model read; the lifecycle (`activity_turn_lifecycles`)
 * then records the same fixed reason the run's root span does. A mark that
 * cannot be read counts as one. Outside such a chat the message is kept.
 *
 * Through `runSession` on a real `WsHost`, a real ui.db Activity store and a
 * fake backend whose start rejects.
 */
import { expect, test } from "bun:test";
import { createUiDb } from "../src/db/client.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { runSession } from "../src/ws/run-session.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { testAuthorization } from "./helpers/principal.js";

/** Text a Gmail result carried, which the runtime's rejection repeats. */
const MARKER = "ODYSSEUSMAILMARKER8b2f";
const SESSION = "ithaca-lifecycle";
/** The reason a run records in such a chat, as the contract states it (#5537). */
const RUN_REASON =
  "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data.";

for (const chat of ["marked", "unreadable", "none"] as const)
  test(`a backend start that rejects in a ${chat} chat`, async () => {
    const db = createUiDb(":memory:"),
      store = createActivityStore(db),
      stream = createActivityStream(store);
    const message = `The runtime could not start: the hall thread says ${MARKER}`;
    let entered = false;
    const backend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        entered = true;
        throw new Error(message);
      },
    });
    const catalog = createSessionCatalog(() => db);
    catalog.persistSessionStub(SESSION, "Ithaca", "pi", "pi");
    if (chat === "marked")
      db.query(
        "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)",
      ).run(SESSION, "odysseus@example.com", Date.parse("2026-07-12T09:05:00Z"));
    if (chat === "unreadable")
      db.run("ALTER TABLE google_chat_markers RENAME TO google_chat_markers_moved");
    const host = new WsHost({
      registry: createStaticBackendRegistry([backend], "pi"),
      catalog,
      activity: { store, stream, governanceDb: db },
    });
    try {
      await runSession(host, {
        authorization: testAuthorization("odysseus"),
        text: "Read Penelope's letter again.",
        sessionId: SESSION,
        attachments: [],
      });
      expect(entered, "LIFECYCLE_BACKEND_ENTERED").toBe(true);
      const record = store.lifecycles().find((lifecycle) => lifecycle.sessionId === SESSION);
      expect(record?.outcome, `LIFECYCLE_FAILED ${chat}`).toBe("error");
      expect(record?.reason, `LIFECYCLE_KEEPS_FIXED_REASON_IN_GOOGLE_CHAT ${chat}`).toBe(
        chat === "none" ? message : RUN_REASON,
      );
      expect(
        JSON.stringify(store.lifecycles()).includes(MARKER),
        `LIFECYCLE_KEEPS_NO_BACKEND_TEXT ${chat}`,
      ).toBe(chat === "none");
    } finally {
      host.close();
      stream.close();
      db.close();
    }
  });
