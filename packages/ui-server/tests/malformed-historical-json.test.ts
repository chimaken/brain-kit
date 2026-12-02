/** Per-record containment for malformed historical JSON columns (#5132). */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/app.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createActivityStore } from "../src/activity/store.js";
import { JOURNAL_SCHEMA } from "../src/db/journal-database.js";
import { createReferenceSources } from "../src/brain/reference-source.js";
import type { ReferenceTransport } from "../src/brain/reference-transport.js";
import { createReferenceWorktrees, referenceWorktreeDependents } from "../src/brain/reference-worktrees.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { getSetting } from "../src/db/settings.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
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
      const first = await createApp({ config, registry, observability: createRecordingObservability() });
      await first.close();

      // Seed one malformed interrupted turn row and one valid interrupted turn row with dead PIDs.
      const db = createUiDb(dbPath);
      db.query(`UPDATE ${JOURNAL_SCHEMA}.turn_journal_allocation SET writing = 1 WHERE id = 1`).run();
      db.query(
        `INSERT INTO ${JOURNAL_SCHEMA}.turn_journal_turns
          (turn_id, session_id, actor, model, profile, policy_hash, pid, pid_start, started_at, ended_at, state, missing, failure)
         VALUES
          ('corrupt-turn', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1000, NULL, 'recording', '{not-json', ''),
          ('valid-turn', 'ithaca', 'interactive', NULL, 'governed', 'hash-1', 999999, 'dead-start', 1001, NULL, 'recording', '[]', '')`,
      ).run();
      db.query(`UPDATE ${JOURNAL_SCHEMA}.turn_journal_allocation SET writing = 0 WHERE id = 1`).run();
      db.close();

      // Reboot: createApp must boot cleanly, quarantine the malformed row, record durable notice, and recover the valid row.
      const obs = createRecordingObservability();
      const second = await createApp({ config, registry, observability: obs });
      try {
        const rows = second.db
          .query("SELECT turn_id, state, ended_at, missing, failure FROM turn_journal_turns WHERE turn_id IN ('corrupt-turn', 'valid-turn') ORDER BY turn_id")
          .all() as Array<{ turn_id: string; state: string; ended_at: number | null; missing: string; failure: string }>;
        expect(rows).toHaveLength(2);
        const corrupt = rows.find(r => r.turn_id === "corrupt-turn")!;
        const valid = rows.find(r => r.turn_id === "valid-turn")!;
        expect(corrupt.state, "CORRUPT_TURN_MARKED_PARTIAL").toBe("partial");
        expect(corrupt.ended_at).not.toBeNull();
        expect(corrupt.failure).toBe("missing_json_malformed");
        expect(JSON.parse(corrupt.missing)).toEqual(
          expect.arrayContaining([
            { path: ".", reason: "missing_json_malformed" },
            { path: ".", reason: "interrupted_observation" },
          ]),
        );
        expect(valid.state, "VALID_TURN_STILL_RECOVERED").toBe("partial");
        expect(valid.ended_at).not.toBeNull();
        expect(JSON.parse(valid.missing)).toEqual([{ path: ".", reason: "interrupted_observation" }]);
        const notice = getSetting<Record<string, unknown> | null>(second.db, "journal.cleanup.lastFailure", null);
        expect(notice, "DURABLE_DIAGNOSTIC_NOTICE_RECORDED").toMatchObject({
          kind: "turn_missing_invalid",
          turnId: "corrupt-turn",
          errorClass: "missing_json_malformed",
        });
      } finally {
        await second.close();
      }
    } finally {
      await native.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sweepOwnOrphans quarantines one malformed activity_turn_lifecycles row and still sweeps valid orphans", () => {
    const db = createUiDb(":memory:");
    try {
      const store = createActivityStore(db, { writer: "odysseus-server" });
      store.startSpan({
        spanId: "span-root",
        runId: "run-orphan",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "ithaca",
      });
      // Insert a corrupt open lifecycle row BEFORE a valid open lifecycle row.
      db.query("INSERT INTO activity_turn_lifecycles (turn_id, session_id, accepted_at, ended_at, record) VALUES (?, ?, ?, NULL, ?)")
        .run("turn-corrupt", "ithaca", 100, "{broken-lifecycle-json");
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
      const corrupt = store.lifecycle("turn-corrupt");
      expect(corrupt, "CORRUPT_LIFECYCLE_QUARANTINED_DURABLY").toMatchObject({
        turnId: "turn-corrupt",
        outcome: "interrupted",
        reason: "lifecycle_record_malformed",
      });
      expect(corrupt?.endedAt).not.toBeNull();
      const valid = store.lifecycle("turn-valid");
      expect(valid, "VALID_LIFECYCLE_STILL_SWEPT").toMatchObject({
        turnId: "turn-valid",
        outcome: "interrupted",
        reason: "server restarted",
      });
      expect(store.getSpan("span-root")?.outcome, "OPEN_SESSION_SPAN_STILL_SWEPT").toBe("interrupted");
    } finally {
      db.close();
    }
  });

  test("reference-worktrees list and reconcile tolerate one malformed cleanup JSON cell without deleting it", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-malformed-worktree-"));
    const db = createUiDb(":memory:");
    const clock = Date.now();
    try {
      const principal = createPrincipal(db, { authMethod: "password", label: "Penelope", ttlSeconds: 3600 });
      const repo = "https://github.com/odysseus/ithaca";
      const transport: ReferenceTransport = {
        async resolve() { return { ok: true, commit: "1".repeat(40), ref: "refs/heads/main" }; },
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
        dependents: rootId => referenceWorktreeDependents(db, rootId),
      });
      const warnings: string[] = [];
      const worktrees = createReferenceWorktrees({
        db,
        pool,
        sources,
        now: () => clock,
        log: { emit(record: { body?: unknown }) { warnings.push(String(record.body ?? "")); } } as never,
      });

      const badTree = await worktrees.allocate({ principalId: principal.id, repository: repo, revision: "main" });
      const goodTree = await worktrees.allocate({ principalId: principal.id, repository: repo, revision: "main" });
      // Release both and corrupt the first row's cleanup JSON cell while leaving the second eligible for clean removal.
      db.query("UPDATE reference_worktrees SET state = 'released', holder = NULL, cleanup = '{not-json' WHERE id = ?").run(badTree.id);
      db.query("UPDATE reference_worktrees SET state = 'released', holder = NULL, cleanup = ? WHERE id = ?").run(
        JSON.stringify({ eligible: true, reason: "clean", assessedAt: clock }),
        goodTree.id,
      );

      // Inventory read succeeds: corrupt row reports cleanup=null and valid row still parses cleanly.
      const listed = worktrees.list(principal.id);
      expect(listed.find(w => w.id === badTree.id)?.cleanup, "CORRUPT_CLEANUP_READS_AS_NULL").toBeNull();
      expect(listed.find(w => w.id === goodTree.id)?.cleanup?.eligible, "VALID_CLEANUP_STILL_READS").toBe(true);

      // Reconcile must not throw, must NOT auto-delete the corrupt worktree, and MUST still remove the valid clean one.
      await worktrees.reconcile();
      const badCleanup = db.query("SELECT state FROM reference_worktree_cleanups WHERE worktree_id = ?").get(badTree.id) as { state: string } | null;
      const goodCleanup = db.query("SELECT state FROM reference_worktree_cleanups WHERE worktree_id = ?").get(goodTree.id) as { state: string } | null;
      expect(badCleanup, "CORRUPT_WORKTREE_NOT_AUTO_DELETED").toBeNull();
      expect(goodCleanup?.state, "VALID_CLEAN_WORKTREE_STILL_REMOVED").toBe("reclaimed");
      expect(warnings.some(msg => msg.includes(badTree.id)), "CORRUPT_CLEANUP_LOGGED_WARNING").toBe(true);
      await sources.close();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
