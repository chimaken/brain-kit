import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_LIMITS,
  type DialogueEvidence,
  type DialoguePage,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { DialogueJournal } from "../src/ws/dialogue.js";
import type { DialogueOwner } from "../src/ws/dialogue-storage.js";
import * as controls from "./helpers/dialogue-test-writes.js";
import { storageDeadlineClock } from "./helpers/storage-deadline-clock.js";

type Queue = { count: number; bytes: number };
function queues(journal: DialogueJournal): Map<DialogueOwner, Queue> {
  // Observe retirement without adding a production diagnostic or admission seam.
  return (journal as unknown as { queues: Map<DialogueOwner, Queue> }).queues;
}
const opening = {
  conversationId: "ithaca",
  principalId: "odysseus",
  epoch: 1,
  providerId: "gemini-live",
};
function evidence(
  sequence: number,
  text = "The mast is ready.",
): Extract<DialogueEvidence, { kind: "voice" }> {
  return {
    kind: "voice",
    conversationId: "ithaca",
    epoch: 1,
    providerId: "gemini-live",
    event: {
      kind: "unassigned_input_fragment",
      sequence,
      text,
      timing: { kind: "unavailable" },
      finalization: "unknown",
    },
  };
}
async function fixture() {
  // Each case holds the native writer while it fills the admission bound with
  // up to 256 writes, and every write's real 10 s storage budget runs from its
  // submission until the worker drains the queue after release. How long that
  // takes depends on the host's load. The budget is not what these cases claim,
  // so it fires only when a case expires it, never because a host was slow (#3561).
  const clock = storageDeadlineClock({ manual: true });
  const dir = mkdtempSync(join(tmpdir(), "odysseus-queue-adoption-"));
  const db = createUiDb(join(dir, "ui.db")),
    writer = openSqliteWriter(db);
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    pricing: { resolve: () => null },
    store: createOffloopActivityStore(db, writer),
  });
  const control = writer.channel({ url: controls.url, setup: controls.setup }, {});
  const failures: string[] = [],
    pages: DialoguePage[] = [];
  const journal = new DialogueJournal(
    catalog,
    (page) => pages.push(page),
    (_owner, cause) => failures.push(cause),
  );
  const holds: { gate: Int32Array; done: Promise<unknown> }[] = [];
  const release = () => {
    for (const { gate } of holds) {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    }
  };
  return {
    db,
    writer,
    catalog,
    journal,
    failures,
    pages,
    release,
    control,
    /** Every armed budget was cleared by its write settling, none by the clock. */
    budgetsSettled() {
      expect(clock.registered, "STORAGE_BUDGET_ARMED_DURING_HOLD").toBeGreaterThan(0);
      expect(clock.pending, "STORAGE_BUDGET_CLEARED_BY_SETTLEMENT").toBe(0);
    },
    async hold() {
      const gate = new Int32Array(new SharedArrayBuffer(8));
      const done = control.call("hold", gate);
      holds.push({ gate, done });
      const deadline = Date.now() + 2000;
      while (!Atomics.load(gate, 1)) {
        if (Date.now() > deadline) throw Error("native writer did not hold");
        await Bun.sleep(1);
      }
      expect(writer.offloop).toBe(true);
    },
    async close() {
      try {
        release();
        await Promise.all(holds.map((h) => h.done));
        await journal.settled();
        await catalog.settled!();
        await control.close();
        await writer.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      } finally {
        clock.restore();
      }
    },
  };
}

for (const merge of [false, true])
  test(`native adoption retires idle queue bookkeeping merge=${merge}`, async () => {
    const f = await fixture();
    try {
      if (merge) {
        await f.catalog.dialogueOpen!({ ...opening, conversationId: "troy", sessionId: "voyage" });
        await f.catalog.dialogueClose!("troy", "odysseus", 1, false);
      }
      const owner = (await f.journal.open(opening))!;
      await f.hold();
      f.journal.bind("ithaca", "odysseus", "voyage");
      const saved: boolean[] = [];
      expect(f.journal.voice("ithaca", evidence(0), (value) => saved.push(value))).toBe(true);
      expect(owner.id).toBe("ithaca");
      f.release();
      await f.journal.settled(true);
      expect(owner.id).toBe(merge ? "troy" : "ithaca");
      expect(saved).toEqual([true]);
      expect(queues(f.journal).size, "DRAINED_QUEUE_RETIRES_AFTER_ADOPTION").toBe(0);
      expect(f.pages[0]!.ownerId).toBe(owner.id);
      expect(f.pages[0]!.records[0]!.evidence).toEqual(evidence(0));
      expect(
        (await f.catalog.dialogueRead!("odysseus", { sessionId: "voyage" }))!.records,
      ).toHaveLength(1);
      expect(f.failures).toEqual([]);
      // A new batch has fresh capacity; the bound is never a lifetime capture cap.
      f.journal.voice("ithaca", evidence(1), (value) => saved.push(value));
      f.journal.close("ithaca", "odysseus", 1);
      await f.journal.settled(true);
      expect(saved).toEqual([true, true]);
      expect(queues(f.journal).size).toBe(0);
      expect(
        f.db.query("SELECT closed FROM dialogue_conversations WHERE id='ithaca'").get(),
      ).toEqual({ closed: 1 });
      f.budgetsSettled();
    } finally {
      await f.close();
    }
  });

for (const bound of ["count", "bytes"] as const)
  test(`native alias adoption cannot split active ${bound} admission`, async () => {
    const f = await fixture();
    let releaseCallbacks!: () => void;
    const callbacks = new Promise<void>((resolve) => {
      releaseCallbacks = resolve;
    });
    const append = f.catalog.dialogueAppend!;
    // Keep genuinely committed callbacks pending while adoption's acknowledgement
    // changes the shared owner ID. The second hold keeps new native writes pending.
    f.catalog.dialogueAppend = async (input) => {
      const row = await append(input);
      await callbacks;
      return row;
    };
    try {
      await f.catalog.dialogueOpen!({ ...opening, conversationId: "troy", sessionId: "voyage" });
      await f.catalog.dialogueClose!("troy", "odysseus", 1, false);
      const owner = (await f.journal.open(opening))!;
      await f.hold();
      f.journal.bind("ithaca", "odysseus", "voyage");
      const text = bound === "bytes" ? "船".repeat(2000) : "mast";
      let count = 0,
        bytes = 0;
      const expected: DialogueEvidence[] = [],
        saved: boolean[] = [];
      const submit = () => {
        const e = evidence(count++, text);
        expected.push(e);
        bytes += Buffer.byteLength(JSON.stringify(e));
        expect(f.journal.voice("ithaca", e, (value) => saved.push(value))).toBe(true);
      };
      // Both halves of this batch must be charged to one stable owner.
      for (let i = 0; i < 100; i++) submit();
      f.release();
      await f.catalog.settled!();
      expect(owner.id).toBe("troy");
      await f.hold();
      while (
        count < CONVERSATION_LIMITS.maxPendingDialogueObservations &&
        bytes + Buffer.byteLength(JSON.stringify(evidence(count, text))) <=
          CONVERSATION_LIMITS.maxPendingDialogueBytes
      )
        submit();
      f.journal.voice("ithaca", evidence(count, text), (value) => saved.push(value));
      expect(f.failures, "ADOPTION_CANNOT_RESET_PENDING_ADMISSION").toEqual(["queue_pressure"]);
      expect(queues(f.journal).size, "ONE_ACTIVE_QUEUE_ACROSS_ALIAS").toBe(1);
      expect(queues(f.journal).get(owner)).toEqual({ count, bytes });
      if (bound === "count") expect(count).toBe(CONVERSATION_LIMITS.maxPendingDialogueObservations);
      if (bound === "bytes")
        expect(count).toBeLessThan(CONVERSATION_LIMITS.maxPendingDialogueObservations);
      expect(bytes).toBeLessThanOrEqual(CONVERSATION_LIMITS.maxPendingDialogueBytes);
      f.journal.close("ithaca", "odysseus", 1);
      f.release();
      releaseCallbacks();
      await f.journal.settled();
      expect(saved).toEqual([...Array(count).fill(true), false]);
      expect(queues(f.journal).size, "PRESSURED_QUEUE_RETIRES").toBe(0);
      expect(f.pages.flatMap((page) => page.records).map((row) => row.evidence)).toEqual(expected);
      expect(f.db.query("SELECT COUNT(*) AS n FROM dialogue_records").get()).toEqual({ n: count });
      expect(f.db.query("SELECT coverage FROM dialogue_owners").get()).toEqual({
        coverage: "partial",
      });
      expect((await f.catalog.dialogueRead!("odysseus", { sessionId: "voyage" }))!.coverage).toBe(
        "partial",
      );
      await expect(f.journal.settled(true)).rejects.toThrow("pending writes exceeded");
      f.budgetsSettled();
    } finally {
      f.release();
      releaseCallbacks();
      await f.close();
    }
  });

for (const bound of ["count", "bytes"] as const)
  for (const merge of [false, true])
    test(`canonical archive keeps its combined ${bound} admission budget across owner references merge=${merge}`, async () => {
      const f = await fixture();
      let releaseCallbacks!: () => void;
      const callbacks = new Promise<void>((resolve) => {
        releaseCallbacks = resolve;
      });
      const append = f.catalog.dialogueAppend!;
      f.catalog.dialogueAppend = async (input) => {
        const row = await append(input);
        await callbacks;
        return row;
      };
      try {
        const target = (await f.journal.open({
          ...opening,
          conversationId: "troy",
          sessionId: "voyage",
        }))!;
        const source = (await f.journal.open({
          ...opening,
          ...(merge ? {} : { sessionId: "voyage" }),
        }))!;
        expect(source).not.toBe(target);
        await f.hold();
        const saved: boolean[] = [];
        const text = bound === "bytes" ? "船".repeat(2000) : "mast";
        let count = 0,
          bytes = 0;
        const submit = (conversationId: string) => {
          const e = { ...evidence(count++, text), conversationId };
          bytes += Buffer.byteLength(JSON.stringify(e));
          f.journal.voice(conversationId, e, (value) => saved.push(value));
        };
        for (let i = 0; i < 100; i++) submit("troy");
        if (merge) f.journal.bind("ithaca", "odysseus", "voyage");
        while (
          count < CONVERSATION_LIMITS.maxPendingDialogueObservations &&
          bytes + Buffer.byteLength(JSON.stringify(evidence(count, text))) <=
            CONVERSATION_LIMITS.maxPendingDialogueBytes
        )
          submit("ithaca");
        f.release();
        await f.catalog.settled!();
        expect(source.id).toBe(target.id);
        expect(f.failures).toEqual([]);
        f.journal.voice("ithaca", evidence(count, text), (value) => saved.push(value));
        expect(f.failures, "CANONICAL_ARCHIVE_BUDGET_CANNOT_SPLIT_BETWEEN_REFERENCES").toEqual([
          "queue_pressure",
        ]);
        releaseCallbacks();
        await f.journal.settled();
        expect(saved).toEqual([...Array(count).fill(true), false]);
        expect(queues(f.journal).size, "ALL_CANONICAL_QUEUE_ENTRIES_RETIRE").toBe(0);
        expect(f.db.query("SELECT COUNT(*) AS n FROM dialogue_records").get()).toEqual({
          n: count,
        });
        if (bound === "bytes")
          expect(count).toBeLessThan(CONVERSATION_LIMITS.maxPendingDialogueObservations);
        f.budgetsSettled();
      } finally {
        f.release();
        releaseCallbacks();
        await f.close();
      }
    });

for (const merge of [false, true])
  test(`native rejected writes retire drained queue entries after adoption merge=${merge}`, async () => {
    const f = await fixture();
    try {
      if (merge) {
        await f.catalog.dialogueOpen!({ ...opening, conversationId: "troy", sessionId: "voyage" });
        await f.catalog.dialogueClose!("troy", "odysseus", 1, false);
      }
      const owner = (await f.journal.open(opening))!;
      await f.control.call("quota");
      await f.hold();
      f.journal.bind("ithaca", "odysseus", "voyage");
      const saved: boolean[] = [];
      for (let i = 0; i < 30; i++)
        f.journal.voice("ithaca", evidence(i, "mast ".repeat(390)), (value) => saved.push(value));
      f.release();
      await f.journal.settled();
      await expect(f.journal.settled(true)).rejects.toThrow("full");
      expect(saved).toHaveLength(30);
      expect(saved).toContain(false);
      expect(f.failures).toEqual(["storage_error"]);
      expect(owner.id).toBe(merge ? "troy" : "ithaca");
      expect(owner.coverage).toBe("partial");
      expect(queues(f.journal).size, "REJECTED_WRITE_QUEUE_RETIRES_AFTER_ADOPTION").toBe(0);
      expect(f.db.query("SELECT COUNT(*) AS n FROM dialogue_records").get()).toEqual({
        n: saved.filter(Boolean).length,
      });
      expect(f.pages.flatMap((page) => page.records).map((row) => row.sequence)).toEqual(
        Array.from({ length: saved.filter(Boolean).length }, (_, i) => i + 1),
      );
      expect((await f.catalog.dialogueRead!("odysseus", { sessionId: "voyage" }))!.coverage).toBe(
        "partial",
      );
      f.budgetsSettled();
    } finally {
      await f.close();
    }
  });

// #3215: a fresh owner object (inactive-conversation bind, or adoptTurn's
// lookup) carries its provisional ID until the alias settles. Its reserved
// session already names the canonical archive, so admission must share it.
function backendEvidence(turnId: string, start: number, text: string): DialogueEvidence {
  return {
    kind: "backend",
    turnId,
    start,
    end: start + text.length,
    text,
    digest: Bun.SHA256.hash(text, "hex"),
  };
}
for (const route of ["inactive-bind", "adopt-turn"] as const)
  for (const bound of ["count", "bytes"] as const)
    for (const outstanding of [true, false])
      test(`fresh-owner ${route} shares ${bound} admission with its canonical target outstanding=${outstanding}`, async () => {
        const f = await fixture();
        try {
          // A provisional archive with no session, retired from live ingress.
          await f.catalog.dialogueOpen!(opening);
          await f.catalog.dialogueClose!("ithaca", "odysseus", 1, false);
          const target = (await f.journal.open({
            ...opening,
            conversationId: "troy",
            sessionId: "voyage",
          }))!;
          await f.hold();
          const text = bound === "bytes" ? "船".repeat(2000) : "mast";
          const voiceText = bound === "bytes" ? "帆".repeat(2000) : "mast";
          let count = 0,
            bytes = 0,
            offset = 0;
          const expected: DialogueEvidence[] = [],
            saved: boolean[] = [];
          const charge = (e: DialogueEvidence) => {
            count++;
            bytes += Buffer.byteLength(JSON.stringify(e));
            expected.push(e);
          };
          // The canonical target's own observations are still waiting on the writer.
          if (outstanding)
            for (let i = 0; i < 100; i++) {
              const e = { ...evidence(i, voiceText), conversationId: "troy" };
              charge(e);
              expect(f.journal.voice("troy", e, (value) => saved.push(value))).toBe(true);
            }
          if (route === "inactive-bind") f.journal.bind("ithaca", "odysseus", "voyage");
          else {
            f.journal.adoptTurn("mast-turn", "ithaca", "odysseus");
            f.journal.backend({
              type: "session_info",
              sessionId: "voyage",
              isNew: false,
              turnId: "mast-turn",
            } as ServerMessage);
            charge({ kind: "request", turnId: "mast-turn" });
          }
          const next = () => backendEvidence("mast-turn", offset, text);
          const delta = () => {
            f.journal.backend({
              type: "text_delta",
              sessionId: "voyage",
              turnId: "mast-turn",
              text,
            } as ServerMessage);
            offset += text.length;
          };
          while (
            count < CONVERSATION_LIMITS.maxPendingDialogueObservations &&
            bytes + Buffer.byteLength(JSON.stringify(next())) <=
              CONVERSATION_LIMITS.maxPendingDialogueBytes
          ) {
            charge(next());
            delta();
          }
          expect(f.failures).toEqual([]);
          delta();
          expect(f.failures, "FRESH_OWNER_ALIAS_CANNOT_SPLIT_PENDING_ADMISSION").toEqual([
            "queue_pressure",
          ]);
          let pendingCount = 0,
            pendingBytes = 0;
          for (const queued of queues(f.journal).values()) {
            pendingCount += queued.count;
            pendingBytes += queued.bytes;
          }
          expect({ pendingCount, pendingBytes }).toEqual({
            pendingCount: count,
            pendingBytes: bytes,
          });
          if (bound === "count")
            expect(count).toBe(CONVERSATION_LIMITS.maxPendingDialogueObservations);
          else expect(count).toBeLessThan(CONVERSATION_LIMITS.maxPendingDialogueObservations);
          expect(bytes).toBeLessThanOrEqual(CONVERSATION_LIMITS.maxPendingDialogueBytes);
          f.release();
          await f.journal.settled();
          await expect(f.journal.settled(true)).rejects.toThrow("pending writes exceeded");
          expect(target.id).toBe("troy");
          expect(saved).toEqual(Array(outstanding ? 100 : 0).fill(true));
          expect(queues(f.journal).size, "FRESH_OWNER_QUEUES_RETIRE").toBe(0);
          const rows = f.db
            .query("SELECT owner_id, identity, payload FROM dialogue_records ORDER BY sequence")
            .all() as { owner_id: string; identity: string; payload: string }[];
          expect(
            rows.map((row) => JSON.parse(row.payload)),
            "ADMITTED_IN_ORDER_UNDER_CANONICAL_ARCHIVE",
          ).toEqual(expected);
          expect(new Set(rows.map((row) => row.owner_id))).toEqual(new Set(["troy"]));
          expect(new Set(rows.map((row) => row.identity)).size, "NO_EFFECT_REPLAY").toBe(count);
          expect(f.pages.flatMap((page) => page.records).map((row) => row.evidence)).toEqual(
            expected,
          );
          expect(
            f.db.query("SELECT owner_id FROM dialogue_aliases WHERE id='ithaca'").get(),
          ).toEqual({ owner_id: "troy" });
          // Settled callbacks return capacity: the bound is never a lifetime cap.
          const failures = f.failures.length;
          for (let i = 0; i < 100; i++) delta();
          await f.journal.settled();
          expect(f.failures.length, "SETTLED_CALLBACKS_RESTORE_ADMISSION").toBe(failures);
          expect(f.db.query("SELECT COUNT(*) AS n FROM dialogue_records").get()).toEqual({
            n: count + 100,
          });
          expect(queues(f.journal).size).toBe(0);
          f.budgetsSettled();
        } finally {
          await f.close();
        }
      });
