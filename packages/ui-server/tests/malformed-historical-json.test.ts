/** Per-record containment for malformed historical JSON columns (#5132). */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/app.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createActivityStore } from "../src/activity/store.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { JOURNAL_SCHEMA } from "../src/db/journal-database.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createReferenceSources } from "../src/brain/reference-source.js";
import type { ReferenceTransport } from "../src/brain/reference-transport.js";
import {
  createReferenceWorktrees,
  referenceWorktreeDependents,
} from "../src/brain/reference-worktrees.js";
import { createReferenceWorktreeHygiene } from "../src/brain/reference-worktree-hygiene.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { getSetting } from "../src/db/settings.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { referencePoolDouble } from "./helpers/reference-pool-double.js";
import { testServerConfig } from "./helpers/test-config.js";

describe("malformed historical JSON containment (#5132)", () => {
  test("createApp boots past a malformed turn_journal_turns.missing row while recovering valid interrupted turns", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-malformed-journal-"));
    const brain = join(root, "brain");
    const dbPath = join(root, "ui.sqlite");
    mkdirSync(brain);
    const native = createNativeAppFixture(brain);
    const config = { ...testServerConfig({ brain, db: dbPath }), nativeBrain: native.nativeBrain };
    const registry = createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]);
    try {
      // Boot once cleanly to initialize ui.sqlite and journal.db schemas, then close.
      const first = await createApp({
        config,
        registry,
        observability: createRecordingObservability(),
      });
      await first.close();

      // Seed one malformed interrupted turn row and one valid interrupted turn row with dead PIDs.
      const db = createUiDb(dbPath);
      db.query(
        `UPDATE ${JOURNAL_SCHEMA}.turn_journal_allocation SET writing = 1 WHERE id = 1`,
      ).run();
      db.query(
        `INSERT INTO ${JOURNAL_SCHEMA}.turn_journal_turns
          (turn_id, session_id, actor, model, profile, policy_hash, pid, pid_start, started_at, ended_at, state, missing, failure)
         VALUES
          ('corrupt-turn', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1000, NULL, 'recording', '{not-json', ''),
          ('corrupt-null-item', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1001, NULL, 'recording', '[null]', ''),
          ('corrupt-missing-path', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1002, NULL, 'recording', '[{"reason":"only-reason"}]', ''),
          ('completed-null-item', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1003, 1004, 'recorded', '[null]', ''),
          ('valid-turn', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1005, NULL, 'recording', '[]', '')`,
      ).run();
      db.query(
        `INSERT INTO ${JOURNAL_SCHEMA}.turn_journal_claude_memory
         VALUES ('completed-null-item', 'memory/ithaca.md', 'memory', '0', '1', '', NULL, NULL, 'pending')`,
      ).run();
      db.query(
        `UPDATE ${JOURNAL_SCHEMA}.turn_journal_allocation SET writing = 0 WHERE id = 1`,
      ).run();
      db.close();

      // Reboot: createApp must boot cleanly, quarantine malformed rows, record durable notice, and recover the valid row.
      const obs = createRecordingObservability();
      const second = await createApp({ config, registry, observability: obs });
      try {
        const rows = second.db
          .query(
            "SELECT turn_id, state, ended_at, missing, failure FROM turn_journal_turns WHERE turn_id IN ('corrupt-turn', 'corrupt-null-item', 'corrupt-missing-path', 'valid-turn') ORDER BY turn_id",
          )
          .all() as Array<{
          turn_id: string;
          state: string;
          ended_at: number | null;
          missing: string;
          failure: string;
        }>;
        expect(rows).toHaveLength(4);
        for (const badId of ["corrupt-turn", "corrupt-null-item", "corrupt-missing-path"]) {
          const bad = rows.find((r) => r.turn_id === badId)!;
          expect(bad.state, `CORRUPT_TURN_MARKED_PARTIAL_${badId}`).toBe("partial");
          expect(bad.ended_at).not.toBeNull();
          expect(bad.failure).toBe("missing_json_malformed");
          expect(JSON.parse(bad.missing)).toEqual(
            expect.arrayContaining([
              { path: ".", reason: "missing_json_malformed" },
              { path: ".", reason: "interrupted_observation" },
            ]),
          );
        }
        const valid = rows.find((r) => r.turn_id === "valid-turn")!;
        expect(valid.state, "VALID_TURN_STILL_RECOVERED").toBe("partial");
        expect(valid.ended_at).not.toBeNull();
        expect(JSON.parse(valid.missing)).toEqual([
          { path: ".", reason: "interrupted_observation" },
        ]);
        const notice = getSetting<Record<string, unknown> | null>(
          second.db,
          "journal.cleanup.lastFailure",
          null,
        );
        expect(notice, "DURABLE_DIAGNOSTIC_NOTICE_RECORDED").toMatchObject({
          kind: "turn_missing_invalid",
          errorClass: "journal_unavailable",
        });
      } finally {
        await second.close();
      }
      // Direct details() read on a completed row with a structurally invalid missing array must also fall back safely.
      const readDb = createUiDb(dbPath);
      const readNative = createNativeJournalFixture(brain, join(root, "native-read"));
      const readJournal = createTurnJournal(readDb, {
        nativeManager: readNative.manager,
        brainPath: brain,
        dbPath,
        objectsRoot: join(root, "journal-objects"),
      });
      try {
        await readJournal.ready;
        const detail = readJournal.details("ithaca", "completed-null-item");
        expect(detail?.missing, "DETAILS_READ_SAFE_ON_COMPLETED_MALFORMED_ARRAY").toEqual(
          expect.arrayContaining([
            { path: ".", reason: "missing_json_malformed" },
            { path: "memory/ithaca.md", reason: "memory_persistence_unconfirmed" },
          ]),
        );
      } finally {
        await readJournal.close();
        await readNative.close();
        readDb.close();
      }
    } finally {
      await native.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sweepOwnOrphans quarantines one malformed activity_turn_lifecycles row and still sweeps valid orphans", () => {
    const db = createUiDb(":memory:");
    try {
      const obs = createRecordingObservability();
      const store = createActivityStore(db, {
        writer: "odysseus-server",
        log: obs.logger("activity"),
      });
      store.startSpan({
        spanId: "span-root",
        runId: "run-orphan",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "ithaca",
      });
      // Insert corrupt open lifecycle rows (invalid syntax, malformed structure, wrong turnId) BEFORE a valid open lifecycle row.
      db.query(
        "INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, NULL, ?)",
      ).run("turn-corrupt", "ithaca", 100, "{broken-lifecycle-json");
      db.query(
        "INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, NULL, ?)",
      ).run(
        "turn-struct-bad",
        "ithaca",
        110,
        JSON.stringify({
          lifecycleId: "lifecycle:turn-struct-bad",
          turnId: "turn-struct-bad",
          sessionId: "ithaca",
          acceptedAt: 110,
          holds: "not-an-array",
        }),
      );
      db.query(
        "INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, NULL, ?)",
      ).run(
        "turn-wrong-id",
        "ithaca",
        120,
        JSON.stringify({
          lifecycleId: "lifecycle:turn-valid",
          turnId: "turn-valid",
          sessionId: "ithaca",
          acceptedAt: 120,
          holds: [],
          hostEvents: [],
        }),
      );
      store.writeLifecycle({
        recorderSettledAt: null,
        idleEmittedAt: null,
        holds: [],
        hostEvents: [],
        skippedPhases: [],
        lifecycleId: "lifecycle:turn-valid",
        turnId: "turn-valid",
        sessionId: "ithaca",
        backendRunId: null,
        acceptedAt: 200,
        dequeuedAt: null,
        governedStartedAt: null,
        governedAcquiredAt: null,
        budgetStartedAt: null,
        budgetAdmittedAt: null,
        journalStartedAt: null,
        journalBeganAt: null,
        backendInvokedAt: null,
        firstRelayRequestAt: null,
        backendMissingEvidence: [],
        backendEvidenceOmitted: 0,
        firstFrameAt: null,
        failureObservedAt: null,
        endedAt: null,
        outcome: null,
        reason: null,
        totalElapsedMs: null,
        timeToFirstFrameMs: null,
        queueWaitMs: null,
        governedAdmissionMs: null,
        budgetAdmissionMs: null,
        journalBeginMs: null,
        backendStartupMs: null,
        subPhases: [],
        openSubPhases: [],
      });

      const closed = store.sweepOwnOrphans();
      expect(closed).toBeGreaterThanOrEqual(1);
      for (const badId of ["turn-corrupt", "turn-struct-bad", "turn-wrong-id"]) {
        const quarantined = store.lifecycle(badId);
        expect(quarantined, `CORRUPT_LIFECYCLE_QUARANTINED_${badId}`).toMatchObject({
          turnId: badId,
          outcome: "interrupted",
          reason: "lifecycle_record_malformed",
        });
        expect(quarantined?.endedAt).not.toBeNull();
      }
      const valid = store.lifecycle("turn-valid");
      expect(valid, "VALID_LIFECYCLE_STILL_SWEPT").toMatchObject({
        turnId: "turn-valid",
        outcome: "interrupted",
        reason: "server restarted",
        acceptedAt: 200,
      });
      expect(store.getSpan("span-root")?.outcome, "OPEN_SESSION_SPAN_STILL_SWEPT").toBe(
        "interrupted",
      );
      const warnTurns = obs.logs
        .find({ severity: "WARN", attributes: { "error.type": "lifecycle_record_malformed" } })
        .map((entry) => entry.attributes["turn.id"]);
      expect(warnTurns, "QUARANTINE_WARNS_EMITTED_THROUGH_OBSERVABILITY").toEqual(
        expect.arrayContaining(["turn-corrupt", "turn-struct-bad", "turn-wrong-id"]),
      );
    } finally {
      db.close();
    }
  });

  test("offloop sweepOwnOrphans forwards quarantine WARN logs from the SQLite write worker", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-malformed-offloop-"));
    const db = createUiDb(join(root, "ui.sqlite"));
    const writer = openSqliteWriter(db);
    try {
      const obs = createRecordingObservability();
      const store = createOffloopActivityStore(db, writer, {
        writer: "odysseus-server",
        log: obs.logger("activity"),
      });
      db.query(
        "INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, NULL, ?)",
      ).run("turn-offloop-corrupt", "ithaca", 300, "{broken-offloop-json");
      const closed = await store.sweepOwnOrphans();
      expect(closed).toBeGreaterThanOrEqual(1);
      expect(
        store.lifecycle("turn-offloop-corrupt"),
        "OFFLOOP_CORRUPT_LIFECYCLE_QUARANTINED",
      ).toMatchObject({
        turnId: "turn-offloop-corrupt",
        outcome: "interrupted",
        reason: "lifecycle_record_malformed",
      });
      const warnTurns = obs.logs
        .find({ severity: "WARN", attributes: { "error.type": "lifecycle_record_malformed" } })
        .map((entry) => entry.attributes["turn.id"]);
      expect(warnTurns, "OFFLOOP_QUARANTINE_WARN_FORWARDED").toEqual(["turn-offloop-corrupt"]);
    } finally {
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reference-worktrees list and reconcile tolerate one malformed cleanup JSON cell without deleting it", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-malformed-worktree-"));
    const db = createUiDb(":memory:");
    const clock = Date.now();
    try {
      const principal = createPrincipal(db, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 3600,
      });
      const repo = "https://github.com/odysseus/ithaca";
      const transport: ReferenceTransport = {
        async resolve() {
          return { ok: true, commit: "1".repeat(40), ref: "refs/heads/main" };
        },
        async fetch({ root: target }) {
          writeFileSync(join(target, "odyssey.md"), "Sing, Muse.\n");
          return { commit: "1".repeat(40) };
        },
        async checkout() {},
      };
      const pool = referencePoolDouble(join(root, "pool"));
      const sources = createReferenceSources({
        db,
        pool,
        transport,
        brain: "ithaca-brain",
        credentials: {},
        now: () => clock,
        dependents: (rootId) => referenceWorktreeDependents(db, rootId),
      });
      const warnings: string[] = [];
      const worktrees = createReferenceWorktrees({
        db,
        pool,
        sources,
        now: () => clock,
        log: {
          emit(record: { body?: unknown }) {
            warnings.push(String(record.body ?? ""));
          },
        } as never,
      });

      const badTree = await worktrees.allocate({
        principalId: principal.id,
        repository: repo,
        revision: "main",
      });
      const goodTree = await worktrees.allocate({
        principalId: principal.id,
        repository: repo,
        revision: "main",
      });
      // Release both and corrupt the first row's cleanup JSON cell while leaving the second eligible for clean removal.
      db.query(
        "UPDATE reference_worktrees SET state = 'released', holder = NULL, cleanup = '{not-json' WHERE id = ?",
      ).run(badTree.id);
      db.query(
        "UPDATE reference_worktrees SET state = 'released', holder = NULL, cleanup = ? WHERE id = ?",
      ).run(JSON.stringify({ eligible: true, reason: "clean", assessedAt: clock }), goodTree.id);

      // Inventory read succeeds: corrupt row reports cleanup=null and valid row still parses cleanly.
      const listed = worktrees.list(principal.id);
      expect(
        listed.find((w) => w.id === badTree.id)?.cleanup,
        "CORRUPT_CLEANUP_READS_AS_NULL",
      ).toBeNull();
      expect(
        listed.find((w) => w.id === goodTree.id)?.cleanup?.eligible,
        "VALID_CLEANUP_STILL_READS",
      ).toBe(true);

      // Reconcile must not throw, must NOT auto-delete the corrupt worktree, and MUST still remove the valid clean one.
      await worktrees.reconcile();
      const badCleanup = db
        .query("SELECT state FROM reference_worktree_cleanups WHERE worktree_id = ?")
        .get(badTree.id) as { state: string } | null;
      const goodCleanup = db
        .query("SELECT state FROM reference_worktree_cleanups WHERE worktree_id = ?")
        .get(goodTree.id) as { state: string } | null;
      expect(badCleanup, "CORRUPT_WORKTREE_NOT_AUTO_DELETED").toBeNull();
      expect(goodCleanup?.state, "VALID_CLEAN_WORKTREE_STILL_REMOVED").toBe("reclaimed");
      expect(
        warnings.some((msg) => msg.includes(badTree.id)),
        "CORRUPT_CLEANUP_LOGGED_WARNING",
      ).toBe(true);

      // Worktree hygiene detection/reconciliation/display must also tolerate the corrupt cleanup JSON and still classify a valid retained worktree.
      const retainedTree = await worktrees.allocate({
        principalId: principal.id,
        repository: repo,
        revision: "main",
      });
      writeFileSync(
        join(pool.records.get(retainedTree.id)!.path!, "retained.md"),
        "Unfinished voyage notes.\n",
      );
      db.query(
        "UPDATE reference_worktrees SET state = 'released', holder = NULL, cleanup = ? WHERE id = ?",
      ).run(
        JSON.stringify({
          reason: "released",
          assessedAt: clock,
          owner: "none",
          work: "unpreserved",
          changedPaths: 1,
          unverifiedPaths: 0,
          sample: ["retained.md"],
          digest: "abc123",
          error: null,
          eligible: false,
        }),
        retainedTree.id,
      );
      const core = await import("@schlessera/brain/internal");
      const hygiene = createReferenceWorktreeHygiene({
        db,
        worktrees,
        core: async () => core,
        now: () => clock,
        brainPath: root,
      });
      const detected = await hygiene.reconcile();
      const byWorktree = new Map([...detected.values()].map((d) => [d.item.row.id, d]));
      const badDetected = byWorktree.get(badTree.id)!;
      expect(badDetected?.kind, "HYGIENE_CLASSIFIES_CORRUPT_CLEANUP_AS_UNKNOWN").toBe("unknown");
      expect(
        byWorktree.get(retainedTree.id)?.kind,
        "HYGIENE_STILL_DETECTS_VALID_RETAINED_WORKTREE",
      ).toBe("retained");
      const badDetails = await hygiene.details(
        badDetected.finding.id,
        badDetected.finding.fingerprint,
      );
      expect(badDetails.status, "HYGIENE_DETAILS_TOLERATES_CORRUPT_CLEANUP").toBe("details");
      const nextCard = (await hygiene.run(["next"])) as {
        finding: { handlers?: Array<{ name: string }> } | null;
      };
      expect(nextCard.finding, "HYGIENE_NEXT_DISPLAY_TOLERATES_CORRUPT_CLEANUP").not.toBeNull();
      await sources.close();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
