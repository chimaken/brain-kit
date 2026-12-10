import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type PathLike,
} from "node:fs";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createInboxStore } from "../src/inbox/store.js";
import {
  exportInboxSnapshot,
  restoreInboxSnapshot,
  writeInboxSnapshot,
  type InboxBackup,
} from "../src/inbox/snapshot.js";
import { createInteractiveShares } from "../src/inbox/interactive-share.js";
import { createBrainApplication } from "../src/brain/application.js";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createInboxIntake } from "../src/inbox/intake.js";
import { createInboxBudget, acquireInboxBudgetRun } from "../src/inbox/budget.js";
import { createPrincipal } from "../src/db/principals.js";
import { createActivityStore } from "../src/activity/store.js";
import { escalateInbox } from "../src/inbox/escalate.js";
import { createInboxAction } from "../src/inbox/actions.js";
import { createInboxResolver } from "../src/inbox/resolve.js";
import { recordCompletedCall } from "../src/inbox/yield.js";
import { createInboxRuntime } from "../src/inbox/runtime.js";
import { createInboxCleanup } from "../src/inbox/cleanup.js";
import { createActionNotifier } from "../src/inbox/notify.js";
import { createPushSender } from "../src/activity/push-sender.js";
import { runAutonomousTurn } from "../src/inbox/autonomous-turn.js";
import {
  isCompletedAutonomousToolCall,
  type AgentBackend,
  type InboxActionItem,
  type InboxOperation,
} from "@schlessera/brain-ui-sdk/server";
import { SHARE_STAGING_DIR } from "@schlessera/brain-ui-sdk/protocol";
import { createFixtureApp as createApp } from "./helpers/native-app-fixture.js";
import { testServerConfig } from "./helpers/test-config.js";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import * as modelPricing from "../src/pricing/model-pricing.js";

const cleanup: (() => void | Promise<void>)[] = [];
const AT = Date.UTC(2026, 6, 12, 12),
  YEAR = 365 * 86_400_000;
const operation: InboxOperation = {
  toolName: "write",
  targetPath: "notes/harbor.md",
  input: { path: "notes/harbor.md", content: "Odysseus returned." },
};
beforeEach(() => {
  const clock = spyOn(Date, "now").mockReturnValue(AT);
  cleanup.push(() => clock.mockRestore());
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function directory(owner = cleanup) {
  const root = mkdtempSync(join(tmpdir(), "brain-snapshot-"));
  owner.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function connect(path: string, owner = cleanup) {
  const db = createUiDb(path);
  owner.push(() => db.close());
  return db;
}
const config = {
  spendUsd: 100,
  turns: 100,
  emergencySpendUsd: 0,
  emergencyTurns: 0,
  timeZone: "UTC",
  unpricedUsdPerToken: 0.01,
};
const pricing = {
  resolve: () => ({
    input: 0.001,
    output: 0.001,
    cacheRead: 0.001,
    cacheWrite: 0.001,
    estimate: false,
    source: "snapshot" as const,
  }),
};
async function world(owner = cleanup) {
  const root = directory(owner),
    path = join(root, "ui.sqlite"),
    db = connect(path, owner),
    store = createInboxStore(db);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: YEAR / 1000,
  });
  const intake = createInboxIntake(db, root);
  owner.push(() => intake.close());
  const budget = createInboxBudget(db, { config, pricing, maxAutonomousRuns: 20 });
  const activity = createActivityStore(db, { pricing });
  const records = new Map<
    string,
    { itemId: string; threadId: string; stagingId: string; actionId?: string }
  >();
  for (const name of [
    "ready",
    "scheduled",
    "claimed",
    "blocked",
    "snoozed",
    "resolved",
    "settled",
  ]) {
    const result = await intake.share(
      {
        title: `Odysseus: ${name}`,
        files: [
          new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "harbor.png", {
            type: "image/png",
          }),
        ],
      },
      principal,
    );
    const record = {
      itemId: result.itemId,
      threadId: result.threadId,
      stagingId: result.result.id,
      actionId: `action-${name}`,
    };
    records.set(name, record);
    if (name === "ready") continue;
    if (name === "scheduled") {
      const old = store.getItem(record.itemId)!;
      store.commit([
        { kind: "transition", itemId: old.id, expectedVersion: old.version, to: "dropped" },
        {
          kind: "item",
          item: {
            ...old,
            id: "scheduled",
            dedupKey: "scheduled",
            queue: "queue",
            type: "triage",
            status: "scheduled",
            attempts: 0,
            maxAttempts: 3,
            waitUntil: AT + 86_400_000,
            payload: { stagingId: record.stagingId },
          },
        },
      ]);
      continue;
    }
    const runId = `run-${name}`;
    expect(
      budget.claim(
        record.itemId,
        {
          runId,
          principalId: principal.id,
          model: "fixture",
          billingMode: "api",
          purpose: "execute",
          maximumTokens: {
            inputTokens: 1000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
        },
        AT + 600_000,
      ),
    ).not.toBeNull();
    activity.startSpan({
      spanId: runId,
      runId,
      name: "Odysseus fixture",
      kind: "turn",
      origin: "autonomous",
      startedAt: AT,
      attrs: {
        "brain.billing_mode": "api",
        "gen_ai.usage.per_model": {
          fixture: {
            inputTokens: name === "claimed" ? 1500 : 100,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
        },
      },
    });
    if (name === "claimed") {
      recordCompletedCall(db, runId, "finished-write", operation);
      continue;
    }
    if (name === "settled") {
      store.commit([{ kind: "transition", itemId: record.itemId, expectedVersion: 2, to: "done" }]);
    } else {
      const action: InboxActionItem = {
        id: record.actionId,
        dedupKey: record.actionId,
        threadId: record.threadId,
        queue: "actions",
        type: "approve",
        status: "pending",
        version: 1,
        createdAt: AT,
        updatedAt: AT,
        expiresAt: AT + YEAR,
        payload: { title: "Write Odysseus's harbor note?", detail: "Write one exact note." },
        options: [
          {
            id: "approve",
            label: "Write once",
            effect: { kind: "enqueue", payload: { instruction: "Write the note", operation } },
          },
          { id: "later", label: "Later", effect: { kind: "snooze" } },
          { id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } },
        ],
      };
      escalateInbox(db, {
        itemId: record.itemId,
        expectedVersion: 2,
        action,
        allowedOperations: [operation],
        escalation: {
          kind: "permission",
          runId,
          principalId: principal.id,
          stateMd: "Odysseus inspected the harbor.",
          request: { toolUseId: "proposal", toolName: operation.toolName, input: operation.input },
        },
      });
      const resolver = createInboxResolver(db, { allowedOperations: () => [operation] });
      if (name === "snoozed") resolver.snooze(principal.id, action.id);
      if (name === "resolved")
        resolver.resolve(principal.id, {
          type: "inbox_resolve",
          itemId: action.id,
          optionId: "approve",
        });
    }
    activity.endSpan(runId, { outcome: "success" });
    activity.rollupRun(runId);
  }
  // Populate the new durable binding/receipt tables through their real
  // application path, retaining a partial share for same-session recovery.
  const shared = records.get("ready")!,
    interactive = createInteractiveShares(db, root);
  const runId = "interactive-snapshot",
    sessionId = "interactive-snapshot-session";
  const sourceInput = {
    operation: "write" as const,
    path: "notes/share-receipt.md",
    expectedBaseHash: null,
    content: `Odysseus reviews the harbor.\n<!-- share-source:${shared.stagingId} -->\n`,
  };
  interactive.start(principal.id, runId, undefined, shared.stagingId, () => true);
  interactive.bind(runId, sessionId);
  try {
    const apply = createBrainApplication({
      root,
      principalId: principal.id,
      turnId: runId,
      signal: new AbortController().signal,
      policy: { available: ["write"], autoAllowed: ["write"], lock: createKeyedLock() },
      isAuthorized: () => true,
      approve: async () => false,
      record() {},
      planner: {
        planAdd: async () => {
          throw Error("No capture here");
        },
        index: async () => {},
      },
    });
    expect(
      (
        await interactive.apply(
          principal.id,
          runId,
          sessionId,
          () => true,
          sourceInput,
          () => apply({ principalId: principal.id, turnId: runId, input: sourceInput }),
        )
      ).ok,
    ).toBe(true);
  } finally {
    interactive.end(runId);
  }
  store.commit([
    {
      kind: "suppress",
      classKey: "harbor-seen",
      evidenceBoundary: "arrival",
      expiresAt: AT + YEAR,
      reraiseCondition: "New arrival",
    },
    { kind: "heartbeat", name: "inbox-drain", tickAt: AT, changeCursor: store.snapshot().cursor },
  ]);
  // Durable Action notice state: a delivered push episode, frozen attempt
  // history, a client context and its committed digest coverage.
  const ithacaStaging = crypto.randomUUID();
  mkdirSync(join(root, SHARE_STAGING_DIR, ithacaStaging), { recursive: true });
  writeFileSync(join(root, SHARE_STAGING_DIR, ithacaStaging, "route.txt"), "Ithaca lies west.");
  writeFileSync(
    join(root, SHARE_STAGING_DIR, ithacaStaging, "meta.json"),
    JSON.stringify({
      id: ithacaStaging,
      dir: `${SHARE_STAGING_DIR}/${ithacaStaging}`,
      files: [
        { name: "route.txt", path: `${SHARE_STAGING_DIR}/${ithacaStaging}/route.txt`, bytes: 17 },
      ],
    }),
  );
  store.ingest({
    threadId: "ithaca",
    itemId: "ithaca-triage",
    source: "cli",
    dedupKey: "ithaca",
    stagingId: ithacaStaging,
    expiresAt: AT + YEAR,
    stakes: 3,
  });
  store.commit([
    {
      kind: "item",
      item: {
        id: "approve-ithaca",
        dedupKey: "approve-ithaca",
        threadId: "ithaca",
        queue: "actions",
        type: "approve",
        status: "pending",
        version: 1,
        createdAt: AT,
        updatedAt: AT,
        expiresAt: AT + YEAR,
        payload: { title: "Sail for Ithaca?", detail: "Odysseus can leave the harbor at dawn." },
        options: [{ id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } }],
      },
    },
  ]);
  const endpoint = "https://push.example.test/ithaca";
  createPushSender(db, { send: async () => {} }).subscribe(
    { endpoint, keys: { p256dh: "p256dh", auth: "auth" } },
    principal.id,
  );
  const notices = createActionNotifier(db);
  const ctx = (p: { id: string }) => ({ principalId: p.id, clientId: "" });
  notices.reportZone(ctx(principal), "UTC", endpoint, AT);
  notices.enroll(AT);
  const attempt = notices.beginAttempt({ endpoint, principalId: principal.id }, AT + 60_000)!;
  notices.finishAttempt(attempt.attemptId, "success", AT + 60_000);
  store.openReviewThread("hygiene-review");
  const hygiene: InboxActionItem = {
    id: "hygiene-action",
    dedupKey: "hygiene-action",
    threadId: "hygiene-review",
    queue: "actions",
    type: "choose",
    status: "pending",
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    expiresAt: AT + YEAR,
    payload: { title: "Review the Ithaca route", detail: "journeys/return-to-ithaca.md" },
    hygiene: {
      findingId: "ithaca-link",
      fingerprint: "0123456789ab",
      finding: { path: "journeys/return-to-ithaca.md" },
    },
    options: [
      {
        id: "check",
        label: "Done, check again",
        effect: {
          kind: "hygiene",
          operation: "check",
          findingId: "ithaca-link",
          fingerprint: "0123456789ab",
        },
      },
    ],
  };
  createInboxAction(db, hygiene, [], { now: AT, hygiene: true });
  store.commit([
    {
      kind: "hygiene_update",
      itemId: hygiene.id,
      expectedVersion: 1,
      hygiene: { ...hygiene.hygiene!, outcome: { version: 1, status: "still_detected" } },
      options: hygiene.options,
    },
  ]);
  db.query("INSERT INTO hygiene_review VALUES (1, ?)").run(
    JSON.stringify({
      version: 1,
      status: "paused",
      position: 1,
      fixed: 0,
      dismissed: 0,
      snoozed: 0,
      pendingActionId: hygiene.id,
    }),
  );
  db.query(
    "INSERT INTO hygiene_effect_attempts (id, item_id, principal_id, request_json, effect_json, status, result_json) VALUES (?, ?, ?, ?, ?, 'finished', ?)",
  ).run(
    "hygiene-attempt",
    hygiene.id,
    principal.id,
    JSON.stringify({ type: "inbox_resolve", itemId: hygiene.id, optionId: "check" }),
    JSON.stringify(hygiene.options[0]!.effect),
    JSON.stringify({ status: "still_detected", id: "ithaca-link" }),
  );
  // Escalations are push class even at low stakes. Populate digest coverage
  // with the ordinary, unmarked hygiene decision instead of a blocked turn.
  const digest = notices.digest(ctx(principal), AT);
  expect(digest.status).toBe("ready");
  if (digest.status !== "ready") throw new Error("Fixture digest is missing");
  expect(digest.latest?.waiting.map((entry) => entry.itemId)).toEqual([hygiene.id]);
  writeFileSync(join(root, "content.md"), "Odysseus's content stays in git.");
  return { root, path, db, store, principal, budget, records };
}
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function resign(snapshot: InboxBackup): InboxBackup {
  const { checksum: _, ...body } = snapshot;
  return { ...body, checksum: hash(JSON.stringify(body)) };
}
function editImage(snapshot: InboxBackup, edit: (db: Database) => void): InboxBackup {
  const db = Database.deserialize(Buffer.from(snapshot.database.data, "base64"));
  try {
    edit(db);
    const bytes = db.serialize();
    return resign({
      ...snapshot,
      database: { data: bytes.toString("base64"), sha256: hash(bytes) },
    });
  } finally {
    db.close();
  }
}

// Only immutable JSON survives preparation. No live database, staging path or
// cleanup callback crosses into a refusal case; parsing owns every nested value.
// The module lifetime bounds the cache, and a failed preparation is not cached.
let refusalBaseline: Promise<string> | undefined;
async function prepareRefusalBaseline(): Promise<string> {
  const owner: typeof cleanup = [];
  const errors: unknown[] = [];
  let serialized: string | undefined;
  try {
    const f = await world(owner);
    for (const rows of Object.values(f.store.exportState())) expect(rows.length).toBeGreaterThan(0);
    for (const table of ["principals", "activity_spans", "activity_run_rollups"])
      expect(f.db.query(`SELECT * FROM ${table}`).all().length).toBeGreaterThan(0);
    const snapshot = await exportInboxSnapshot(f.db, f.root, AT);
    expect(snapshot.database.data.length).toBeGreaterThan(0);
    expect(snapshot.directories.length).toBeGreaterThan(0);
    expect(snapshot.files.filter((file) => file.path.endsWith("harbor.png"))).toHaveLength(7);
    serialized = JSON.stringify(snapshot);
  } catch (error) {
    errors.push(error);
  } finally {
    for (const close of owner.reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(errors, "Snapshot fixture preparation or cleanup failed");
  return serialized!;
}
async function refusalSnapshot(): Promise<InboxBackup> {
  refusalBaseline ??= prepareRefusalBaseline().catch((error) => {
    refusalBaseline = undefined;
    throw error;
  });
  return JSON.parse(await refusalBaseline) as InboxBackup;
}

test("operational backup includes a versioned database image instead of audit-only rows", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-snapshot-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const db = createUiDb(join(root, "ui.sqlite"));
  cleanup.push(() => db.close());
  const store = createInboxStore(db, { now: () => 1000 });
  store.commit([{ kind: "heartbeat", name: "inbox-drain", tickAt: 1000, changeCursor: 0 }]);
  expect(store.exportState().inbox_scheduler_heartbeats).toHaveLength(1);
  const snapshot = await exportInboxSnapshot(db, root, 1000);
  expect(snapshot).toMatchObject({ format: "brain-ui-operational-backup", version: 1 });
  const bytes = Buffer.from(snapshot.database.data, "base64");
  expect(hash(bytes), "BACKUP_IMAGE_DIGEST").toBe(snapshot.database.sha256);
  const archived = Database.deserialize(bytes);
  cleanup.push(() => archived.close());
  expect(
    archived.query("SELECT * FROM inbox_scheduler_heartbeats").all(),
    "BACKUP_IMAGE_ROWS",
  ).toEqual([{ name: "inbox-drain", tick_at: 1000, change_cursor: 0 }]);
});

test("populated image restores all logical tables, staging, principals and settled counters", async () => {
  const f = await world(),
    partial = join(f.root, SHARE_STAGING_DIR, `.${f.records.get("ready")!.stagingId}.partial`);
  mkdirSync(partial);
  writeFileSync(join(partial, "bytes.tmp"), "Odysseus's interrupted intake bytes");
  const snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  writeFileSync(join(target, "content.md"), "Odysseus's separately recovered Git content.");
  const archived = Database.deserialize(Buffer.from(snapshot.database.data, "base64"));
  cleanup.push(() => archived.close());
  const expected = f.store.exportState();
  for (const key of Object.keys(expected)) {
    expect(expected[key as keyof typeof expected].length).toBeGreaterThan(0);
    expect(archived.query(`SELECT * FROM ${key} ORDER BY rowid`).all()).toEqual(
      expected[key as keyof typeof expected],
    );
  }
  expect(snapshot.files.filter((file) => file.path.endsWith("harbor.png"))).toHaveLength(7);
  expect(await exportInboxSnapshot(f.db, f.root, AT)).toEqual(snapshot);
  expect(await restoreInboxSnapshot(snapshot, path, target, AT)).toEqual({
    recovered: 1,
    resumed: false,
  });
  const restored = connect(path),
    actual = createInboxStore(restored).exportState();
  const claim = f.records.get("claimed")!;
  expect(actual.inbox_items.filter((row) => row.id !== claim.itemId)).toEqual(
    expected.inbox_items.filter((row) => row.id !== claim.itemId),
  );
  expect(actual.inbox_changes.slice(0, expected.inbox_changes.length)).toEqual(
    expected.inbox_changes,
  );
  expect(actual.inbox_changes).toHaveLength(expected.inbox_changes.length + 2);
  for (const row of actual.inbox_changes.slice(-2))
    expect(row).toMatchObject({
      kind: "upsert_item",
      thread_id: claim.threadId,
      item_id: claim.itemId,
    });
  expect(actual.inbox_thread_sequences.filter((row) => row.thread_id !== claim.threadId)).toEqual(
    expected.inbox_thread_sequences.filter((row) => row.thread_id !== claim.threadId),
  );
  for (const key of Object.keys(expected)) {
    if (
      [
        "inbox_items",
        "inbox_changes",
        "inbox_thread_sequences",
        "inbox_budget_reservations",
      ].includes(key)
    )
      continue;
    expect(actual[key as keyof typeof actual]).toEqual(expected[key as keyof typeof expected]);
  }
  expect(
    restored
      .query(
        "SELECT status, charged_cost_usd, charged_turns, local_day FROM inbox_budget_reservations WHERE run_id = 'run-claimed'",
      )
      .get(),
  ).toEqual({
    status: "released",
    charged_cost_usd: 1.5,
    charged_turns: 1,
    local_day: "2026-07-12",
  });
  expect(restored.query("SELECT * FROM principals").all()).toEqual(
    f.db.query("SELECT * FROM principals").all(),
  );
  expect(restored.query("SELECT * FROM activity_spans ORDER BY rowid").all()).toEqual(
    f.db.query("SELECT * FROM activity_spans ORDER BY rowid").all(),
  );
  expect(restored.query("SELECT * FROM activity_run_rollups ORDER BY rowid").all()).toEqual(
    f.db.query("SELECT * FROM activity_run_rollups ORDER BY rowid").all(),
  );
  for (const file of snapshot.files)
    expect(hash(readFileSync(join(target, SHARE_STAGING_DIR, file.path)))).toBe(file.sha256);
  expect(readFileSync(join(f.root, "content.md"), "utf8")).toBe("Odysseus's content stays in git.");
  expect(readFileSync(join(target, "content.md"), "utf8")).toBe(
    "Odysseus's separately recovered Git content.",
  );
  expect(existsSync(join(target, ".brain-index", "brain.db"))).toBe(false);
  expect(
    restored
      .query("SELECT * FROM inbox_budget_reservations WHERE status = 'settled' ORDER BY id")
      .all(),
  ).toEqual(
    f.db
      .query("SELECT * FROM inbox_budget_reservations WHERE status = 'settled' ORDER BY id")
      .all(),
  );
});

test("restored resolution replay mints no second follow-up and a fixture dispatch cannot repeat a completed write", async () => {
  const f = await world();
  expect(f.store.exportState().inbox_completed_tool_calls).toHaveLength(1);
  const snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(directory(), "ui.sqlite");
  await restoreInboxSnapshot(snapshot, path, target, AT);
  const db = connect(path),
    store = createInboxStore(db),
    resolved = f.records.get("resolved")!;
  const resolver = createInboxResolver(db, { allowedOperations: () => [operation] });
  const before = store.exportState();
  expect(
    resolver.resolve(f.principal.id, {
      type: "inbox_resolve",
      itemId: resolved.actionId!,
      optionId: "approve",
    }).replay,
  ).toBe(true);
  expect(store.exportState()).toEqual(before);
  let starts = 0,
    writes = 0;
  const backend: AgentBackend = {
    id: "fixture",
    capabilities: {
      autonomous: true,
      restrictedAutonomous: true,
      resume: false,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [],
    listSessions: async () => [],
    getHistory: async () => [],
    startTurn: async (request) => {
      starts++;
      if (!isCompletedAutonomousToolCall(request.autonomous, operation.toolName, operation.input)) {
        writes++;
        writeFileSync(join(target, "duplicate-effect.md"), "An unwanted repeated write.");
      }
      request.bridge.emit({
        type: "result",
        sessionId: "ephemeral",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    },
  };
  const id = f.records.get("claimed")!.itemId;
  const at = AT + 60_000;
  const budget = createInboxBudget(db, { config, pricing, now: () => at });
  expect(
    budget.claim(
      id,
      {
        runId: "restored-run",
        principalId: f.principal.id,
        model: "fixture",
        billingMode: "subscription",
        purpose: "retry",
      },
      at + 600_000,
    ),
  ).not.toBeNull();
  const native = createNativeAppFixture(target);
  cleanup.push(native.close);
  await runAutonomousTurn(
    {
      brainPath: target,
      nativeManager: createNativeBrainManagerClient(native.nativeBrain),
      db,
      store: createActivityStore(db),
      backend,
      checkpoint() {},
    },
    {
      turnId: "restored-run",
      principalId: f.principal.id,
      prompt: "Inspect the recovered harbor",
      billingMode: "subscription",
      allowedTools: ["write"],
      systemPromptAppend: "Server instructions",
      signal: new AbortController().signal,
    },
  );
  expect(starts).toBe(1);
  expect(writes).toBe(0);
  expect(existsSync(join(target, "duplicate-effect.md"))).toBe(false);
  expect(store.exportState().inbox_resolutions).toHaveLength(1);
});

test.each([
  ["unsupported", "inbox_snapshot_version"],
  ["database", "inbox_snapshot_checksum"],
  ["staging", "inbox_snapshot_checksum"],
  ["outer-checksum", "inbox_snapshot_checksum"],
  ["missing-staging", "inbox_snapshot_missing_staging"],
  ["relation", "inbox_snapshot_relations"],
  ["reservation", "inbox_snapshot_reservation"],
  ["follow-up", "inbox_snapshot_relations"],
  ["sequence", "inbox_snapshot_relations"],
  ["missing-sequence", "inbox_snapshot_relations"],
  ["missing-resolution", "inbox_snapshot_relations"],
  ["schema", "inbox_snapshot_schema"],
  ["interactive-binding", "inbox_snapshot_interactive_share"],
  ["interactive-receipt", "inbox_snapshot_interactive_share"],
])("refuses %s snapshot before writing a target", async (kind, error) => {
  let snapshot = await refusalSnapshot();
  if (kind === "unsupported") snapshot = { ...snapshot, version: 2 } as unknown as InboxBackup;
  if (kind === "database") snapshot.database.data = snapshot.database.data.slice(0, -4);
  if (kind === "staging") snapshot.files[0]!.data = Buffer.from("tampered").toString("base64");
  if (kind === "outer-checksum") snapshot.createdAt--;
  if (kind === "missing-staging")
    snapshot = resign({
      ...snapshot,
      files: snapshot.files.filter((file) => !file.path.endsWith("harbor.png")),
    });
  if (kind === "relation")
    snapshot = editImage(snapshot, (db) => {
      db.exec(
        "PRAGMA foreign_keys = OFF; DELETE FROM inbox_threads WHERE id = (SELECT thread_id FROM inbox_items LIMIT 1)",
      );
    });
  if (kind === "reservation")
    snapshot = editImage(snapshot, (db) => {
      db.exec("DELETE FROM inbox_budget_reservations WHERE status = 'active'");
    });
  if (kind === "follow-up")
    snapshot = editImage(snapshot, (db) => {
      db.exec("DELETE FROM inbox_items WHERE type = 'execute'");
    });
  if (kind === "sequence")
    snapshot = editImage(snapshot, (db) => {
      db.exec("UPDATE inbox_thread_sequences SET seq = seq + 1");
    });
  if (kind === "missing-sequence")
    snapshot = editImage(snapshot, (db) => {
      db.exec("DELETE FROM inbox_thread_sequences");
    });
  if (kind === "missing-resolution")
    snapshot = editImage(snapshot, (db) => {
      const trigger = db
        .query("SELECT sql FROM sqlite_master WHERE name = 'inbox_resolution_no_delete'")
        .get() as { sql: string };
      db.exec("DROP TRIGGER inbox_resolution_no_delete; DELETE FROM inbox_resolutions");
      db.exec(trigger.sql);
    });
  if (kind === "interactive-binding")
    snapshot = editImage(snapshot, (db) => {
      db.exec("UPDATE inbox_interactive_shares SET principal_id = 'unrelated-principal'");
    });
  if (kind === "interactive-receipt")
    snapshot = editImage(snapshot, (db) => {
      db.exec("UPDATE inbox_share_applications SET operation_key = 'forged-operation'");
    });
  if (kind === "schema")
    snapshot = editImage(snapshot, (db) => {
      db.exec("DROP TRIGGER inbox_thread_provenance_immutable");
    });
  const target = directory(),
    path = join(target, "ui.sqlite");
  await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(error);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(target, SHARE_STAGING_DIR))).toBe(false);
});

test("corruption fixture copies keep nested bytes and metadata private after a dirty copy", async () => {
  const pristine = await refusalSnapshot(),
    dirty = await refusalSnapshot();
  const expected = JSON.stringify(pristine);
  dirty.createdAt--;
  dirty.database.data = "tampered database";
  dirty.database.sha256 = "0".repeat(64);
  dirty.directories.push("tampered directory");
  dirty.files[0]!.data = "tampered staging";
  dirty.files[0]!.sha256 = "0".repeat(64);
  dirty.files[0]!.path = "tampered path";
  dirty.files.pop();
  expect(JSON.stringify(pristine)).toBe(expected);
  const next = await refusalSnapshot();
  expect(JSON.stringify(next)).toBe(expected);
  const target = directory(),
    path = join(target, "ui.sqlite");
  expect(await restoreInboxSnapshot(next, path, target, AT)).toEqual({
    recovered: 1,
    resumed: false,
  });
  for (const file of pristine.files)
    expect(hash(readFileSync(join(target, SHARE_STAGING_DIR, file.path)))).toBe(file.sha256);
});

test("nonempty targets and staging symlinks are refused without changing existing bytes", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  writeFileSync(path, "Keep this database destination");
  await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe("Keep this database destination");
  rmSync(path);
  const foreign = directory();
  mkdirSync(join(target, ".brain-ui"));
  symlinkSync(foreign, join(target, SHARE_STAGING_DIR));
  await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
    "inbox_staging_symlink",
  );
  expect(existsSync(path)).toBe(false);
  expect(await fs.readdir(foreign)).toEqual([]);
});

// A link swapped in while the restore runs (#3476) neither receives, loses nor
// redirects bytes: the restore refuses with its existing code instead.
function foreignTree(entries: string[] = []) {
  const foreign = directory();
  writeFileSync(join(foreign, "penelope.txt"), "Penelope's loom stays as woven.");
  for (const entry of entries) {
    if (entry.endsWith("/")) mkdirSync(join(foreign, entry));
    else writeFileSync(join(foreign, entry), "Penelope's unravelled thread.");
  }
  return foreign;
}
function contents(root: string): Record<string, string | null> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true })
      .map(String)
      .sort()
      .map((name) => [
        name,
        lstatSync(join(root, name)).isDirectory() ? null : readFileSync(join(root, name), "utf8"),
      ]),
  );
}
async function swappedRestore(
  snapshot: InboxBackup,
  path: string,
  target: string,
  foreign: string,
) {
  const before = contents(foreign),
    error = await restoreInboxSnapshot(snapshot, path, target, AT).then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(contents(foreign)).toEqual(before);
  expect(String(error)).toContain("inbox_staging_symlink");
}
function swapForLink(visible: string, foreign: string, aside: string) {
  renameSync(visible, aside);
  symlinkSync(foreign, visible);
}

test.each(["staging", "arrival"])(
  "ROOT_SWAP_REFUSED: the %s directory swapped for a link mid-publication refuses and writes nothing through it",
  async (kind) => {
    const f = await world(),
      snapshot = await exportInboxSnapshot(f.db, f.root, AT),
      target = directory(),
      path = join(target, "ui.sqlite");
    const staging = join(target, SHARE_STAGING_DIR),
      arrival = snapshot.files[0]!.path.split("/")[0]!;
    // The foreign tree mirrors the visible layout, so a pathname write through the link would land.
    const foreign = foreignTree(
      kind === "staging" ? snapshot.directories.map((directory) => `${directory}/`) : [],
    );
    const original = fs.link;
    let swapped = false;
    const swap = spyOn(fs, "link").mockImplementation(async (from, to) => {
      await original(from, to);
      if (swapped || String(to) === path) return;
      swapped = true;
      swapForLink(
        kind === "staging" ? staging : join(staging, arrival),
        foreign,
        join(target, "moved-aside"),
      );
    });
    cleanup.push(() => swap.mockRestore());
    await swappedRestore(snapshot, path, target, foreign);
    expect(swapped).toBe(true);
  },
);

test("REAP_SWAP_REFUSED: an arrival swapped for a link while leftovers are reaped removes nothing behind it", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  const arrival = join(realpathSync(target), SHARE_STAGING_DIR, snapshot.directories[0]!);
  const foreign = foreignTree([`.meta.json.${crypto.randomUUID()}.partial`]),
    original = fs.readdir;
  let swapped = false;
  const swap = spyOn(fs, "readdir").mockImplementation((async (dir: PathLike, options?: never) => {
    if (!swapped && (String(dir) === arrival || String(dir).startsWith("/proc/self/fd/"))) {
      swapped = true;
      swapForLink(arrival, foreign, join(target, "moved-aside"));
    }
    return original(dir, options);
  }) as typeof fs.readdir);
  cleanup.push(() => swap.mockRestore());
  await swappedRestore(snapshot, path, target, foreign);
  expect(swapped).toBe(true);
});

test("LINKED_ARRIVAL_RESUME_REFUSED: a resumed restore refuses an arrival planted as a link and reaps nothing behind it", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  const original = fs.link;
  const crash = spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (String(to).endsWith("harbor.png")) throw new Error("fixture interrupted staging");
    return original(from, to);
  });
  try {
    await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
      "fixture interrupted staging",
    );
  } finally {
    crash.mockRestore();
  }
  const foreign = foreignTree([`.meta.json.${crypto.randomUUID()}.partial`]);
  swapForLink(
    join(target, SHARE_STAGING_DIR, snapshot.directories[0]!),
    foreign,
    join(target, "moved-aside"),
  );
  await swappedRestore(snapshot, path, target, foreign);
  const db = connect(path);
  expect(db.query("SELECT status FROM inbox_recovery_state").get()).toEqual({ status: "pending" });
});

test("a populated UI target and an edited pending database are both preserved on refusal", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  const db = connect(path),
    store = createInboxStore(db);
  store.commit([{ kind: "heartbeat", name: "Preserve Odysseus", tickAt: AT, changeCursor: 0 }]);
  const before = store.exportState();
  await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
    "inbox_restore_nonempty",
  );
  expect(store.exportState()).toEqual(before);
  const interrupted = directory(),
    interruptedPath = join(interrupted, "ui.sqlite");
  const copy = Database.deserialize(Buffer.from(snapshot.database.data, "base64"));
  try {
    copy
      .query("INSERT INTO inbox_recovery_state VALUES (1, ?, ?, 'pending', NULL)")
      .run(snapshot.checksum, interrupted);
    copy.query("UPDATE inbox_scheduler_heartbeats SET change_cursor = 999").run();
    writeFileSync(interruptedPath, copy.serialize());
  } finally {
    copy.close();
  }
  const edited = connect(interruptedPath),
    prior = createInboxStore(edited).exportState();
  await expect(restoreInboxSnapshot(snapshot, interruptedPath, interrupted, AT)).rejects.toThrow(
    "inbox_restore_nonempty",
  );
  expect(createInboxStore(edited).exportState()).toEqual(prior);
  expect(existsSync(join(interrupted, SHARE_STAGING_DIR))).toBe(false);
});

test("an absent database with surviving SQLite sidecars is not an empty restore target", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const target = directory(),
      path = join(target, "ui.sqlite"),
      sidecar = path + suffix;
    writeFileSync(sidecar, "Odysseus's existing SQLite sidecar");
    await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
      "inbox_restore_nonempty",
    );
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(sidecar, "utf8")).toBe("Odysseus's existing SQLite sidecar");
  }
});

test("expired leases and legacy runless reservations reconcile without moving admission days or erasing charges", async () => {
  const f = await world();
  const row = f.db
    .query("SELECT * FROM inbox_budget_reservations WHERE run_id = 'run-claimed'")
    .get() as Record<string, string | number | null>;
  const legacy = {
    ...row,
    id: "legacy",
    operation_key: "legacy",
    run_id: null,
    item_id: f.records.get("ready")!.itemId,
    attempt: 0,
    local_day: "2026-07-11",
    reserved_cost_usd: 2,
    reserved_turns: 2,
    pricing_json: null,
    runtime_acquired_at: null,
  };
  const keys = Object.keys(legacy);
  f.db
    .query(
      `INSERT INTO inbox_budget_reservations (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    )
    .run(...Object.values(legacy));
  const snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  expect(await restoreInboxSnapshot(snapshot, path, target, AT + 600_001)).toEqual({
    recovered: 1,
    resumed: false,
  });
  const db = connect(path);
  expect(
    db
      .query(
        "SELECT status, charged_cost_usd, charged_turns, local_day FROM inbox_budget_reservations WHERE id = 'legacy'",
      )
      .get(),
  ).toEqual({ status: "released", charged_cost_usd: 2, charged_turns: 2, local_day: "2026-07-11" });
  expect(
    db
      .query(
        "SELECT status, charged_cost_usd, charged_turns, local_day FROM inbox_budget_reservations WHERE run_id = 'run-claimed'",
      )
      .get(),
  ).toEqual({
    status: "released",
    charged_cost_usd: 1.5,
    charged_turns: 1,
    local_day: "2026-07-12",
  });
  expect(createInboxStore(db).getItem(f.records.get("claimed")!.itemId)).toMatchObject({
    status: "ready",
    attempts: 1,
  });
});

test("missing source staging and concurrent database/staging writes never replace the last good backup", async () => {
  const f = await world(),
    output = join(directory(), "backup.json");
  await writeInboxSnapshot(f.db, f.root, output);
  const previous = readFileSync(output);
  const missing = join(f.root, SHARE_STAGING_DIR, f.records.get("ready")!.stagingId, "harbor.png");
  rmSync(missing);
  await expect(writeInboxSnapshot(f.db, f.root, output)).rejects.toThrow(
    "inbox_snapshot_missing_staging",
  );
  expect(readFileSync(output)).toEqual(previous);
  writeFileSync(missing, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  const original = fs.open;
  let changed = false;
  const race = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    if (!changed) {
      changed = true;
      f.store.commit([
        { kind: "heartbeat", name: "racing-writer", tickAt: AT + 1, changeCursor: 0 },
      ]);
    }
    return original(...args);
  });
  try {
    await expect(writeInboxSnapshot(f.db, f.root, output)).rejects.toThrow(
      "inbox_snapshot_changed",
    );
  } finally {
    race.mockRestore();
  }
  expect(changed).toBe(true);
  expect(readFileSync(output)).toEqual(previous);
  expect(statSync(output).mode & 0o777).toBe(0o600);
});

test.each(["database", "staging"])(
  "export refuses a %s destination reached through a directory alias",
  async (kind) => {
    const f = await world(),
      alias = join(directory(), "alias");
    const parent =
      kind === "database"
        ? f.root
        : join(f.root, SHARE_STAGING_DIR, f.records.get("ready")!.stagingId);
    symlinkSync(parent, alias);
    const name = kind === "database" ? "ui.sqlite" : "harbor.png",
      original = readFileSync(join(parent, name));
    await expect(writeInboxSnapshot(f.db, f.root, join(alias, name))).rejects.toThrow(
      "inbox_snapshot_destination",
    );
    expect(readFileSync(join(parent, name))).toEqual(original);
  },
);

test("export protects both a linked source entry and its physical database", async () => {
  const f = await world(),
    link = join(f.root, "linked.sqlite");
  symlinkSync(f.path, link);
  const db = new Database(link, { readonly: true });
  cleanup.push(() => db.close());
  for (const target of [link, f.path])
    await expect(writeInboxSnapshot(db, f.root, target)).rejects.toThrow(
      "inbox_snapshot_destination",
    );
  expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  expect(f.store.exportState().inbox_completed_tool_calls).toHaveLength(1);
});

test("interrupted staging holds runtime, claim and acquisition gates, then resumes exactly once", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  const original = fs.link;
  let interrupted = false;
  const crash = spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (String(to).endsWith("harbor.png")) {
      interrupted = true;
      throw new Error("fixture interrupted staging");
    }
    return original(from, to);
  });
  try {
    await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
      "fixture interrupted staging",
    );
  } finally {
    crash.mockRestore();
  }
  expect(interrupted).toBe(true);
  const db = connect(path),
    before = createInboxStore(db).exportState();
  expect(db.query("SELECT status FROM inbox_recovery_state").get()).toEqual({ status: "pending" });
  let starts = 0;
  expect(() =>
    createInboxRuntime(db, {
      log: { emit() {}, enabled: () => false },
      dispatch: async () => {
        starts++;
      },
    }),
  ).toThrow("inbox_restore_pending");
  const budget = createInboxBudget(db, { config, pricing });
  expect(() =>
    budget.claim(
      f.records.get("ready")!.itemId,
      {
        runId: "premature",
        principalId: f.principal.id,
        model: "fixture",
        billingMode: "subscription",
        purpose: "execute",
      },
      AT + 600_000,
    ),
  ).toThrow("inbox_restore_pending");
  expect(() => acquireInboxBudgetRun(db, "run-claimed", f.principal.id, AT)).toThrow(
    "inbox_restore_pending",
  );
  expect(starts).toBe(0);
  expect(createInboxStore(db).exportState()).toEqual(before);
  expect(await restoreInboxSnapshot(snapshot, path, target, AT)).toEqual({
    resumed: true,
    recovered: 1,
  });
  expect(db.query("SELECT status FROM inbox_recovery_state").get()).toEqual({ status: "ready" });
  const after = createInboxStore(db).exportState();
  await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
    "inbox_restore_nonempty",
  );
  expect(createInboxStore(db).exportState()).toEqual(after);
  const cleaner = createInboxCleanup(db, target);
  cleanup.push(() => cleaner.close());
  expect(await cleaner.sweep()).toBe(0);
});

test("app boot closes a pending restore database before allocating pricing or background resources", async () => {
  const f = await world();
  f.db
    .query("INSERT INTO inbox_recovery_state VALUES (1, ?, ?, 'pending', NULL)")
    .run("a".repeat(64), f.root);
  // A resumed restore compares the database with its image: a refused boot writes nothing.
  const rows = () =>
    JSON.stringify([
      f.db.query("SELECT * FROM principals ORDER BY id").all(),
      f.db.query("SELECT * FROM settings ORDER BY key").all(),
    ]);
  const before = rows();
  const factory = spyOn(modelPricing, "createModelPricing"),
    close = Database.prototype.close;
  let closed = 0,
    error: unknown;
  const closing = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    if (this.filename === f.path) closed++;
    return close.apply(this, args);
  });
  const backend = makeFakeBackend({ id: "fixture" });
  try {
    try {
      mkdirSync(join(f.root, "brain"), { recursive: true });
      const app = await createApp({
        config: testServerConfig({ brain: join(f.root, "brain"), db: f.path }),
        registry: createStaticBackendRegistry([backend], backend.id),
        observability: createRecordingObservability(),
      });
      await app.close();
    } catch (caught) {
      error = caught;
    }
    expect(factory.mock.calls).toHaveLength(0);
    // Two handles, both closed: the host boundary's reconciliation of an
    // existing database (#1648), then the boot's own.
    expect(closed).toBe(2);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("inbox_restore_pending");
    expect(rows(), "PENDING_RESTORE_BOOT_WRITES_NOTHING").toBe(before);
  } finally {
    closing.mockRestore();
    factory.mockRestore();
  }
});

test("an app boot refused on an interrupted restore leaves it resumable (#5262)", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT),
    target = directory(),
    path = join(target, "ui.sqlite");
  const original = fs.link;
  const crash = spyOn(fs, "link").mockImplementation(async (from, to) => {
    if (String(to).endsWith("harbor.png")) throw new Error("fixture interrupted staging");
    return original(from, to);
  });
  try {
    await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
      "fixture interrupted staging",
    );
  } finally {
    crash.mockRestore();
  }
  const brain = directory();
  const backend = makeFakeBackend({ id: "fixture" });
  let error: unknown;
  try {
    const app = await createApp({
      config: testServerConfig({ brain, db: path }),
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
    });
    await app.close();
  } catch (caught) {
    error = caught;
  }
  expect((error as Error | undefined)?.message, "BOOT_REFUSES_A_PENDING_RESTORE").toBe(
    "inbox_restore_pending",
  );
  expect(
    await restoreInboxSnapshot(snapshot, path, target, AT),
    "REFUSED_BOOT_LEAVES_THE_RESTORE_RESUMABLE",
  ).toEqual({ resumed: true, recovered: 1 });
});

test("a pending gate stops a live drain and compensation before changing ledgers or staged bytes", async () => {
  const f = await world(),
    runtime = createInboxRuntime(f.db, { log: { emit() {}, enabled: () => false } });
  cleanup.push(() => runtime.close());
  await runtime.ready;
  const record = f.records.get("ready")!,
    old = f.store.getItem(record.itemId)!;
  f.store.commit([
    { kind: "transition", itemId: old.id, expectedVersion: old.version, to: "dropped" },
    {
      kind: "item",
      item: {
        ...old,
        id: "compensate",
        dedupKey: "compensate",
        queue: "queue",
        type: "cleanup_pending",
        payload: { stagingId: record.stagingId },
        status: "ready",
        version: 1,
        attempts: 0,
        maxAttempts: 3,
      },
    },
  ]);
  f.db
    .query("INSERT INTO inbox_recovery_state VALUES (1, ?, ?, 'pending', NULL)")
    .run("a".repeat(64), f.root);
  const before = f.store.exportState(),
    file = join(f.root, SHARE_STAGING_DIR, record.stagingId, "harbor.png"),
    bytes = readFileSync(file);
  const result = await runtime.tick();
  expect(f.store.exportState()).toEqual(before);
  expect(result).toMatchObject({ failed: true, claimed: 0, recovered: 0 });
  const cleaner = createInboxCleanup(f.db, f.root);
  cleanup.push(() => cleaner.close());
  await expect(cleaner.sweep()).rejects.toThrow("inbox_restore_pending");
  expect(readFileSync(file)).toEqual(bytes);
  expect(f.store.exportState()).toEqual(before);
});

const crashBoundaries = ["export", "restore-image", "staging", "reconcile", "committed"];
const crashPublications = crashBoundaries.flatMap((mode) =>
  ["complete", "empty", "partial"].map((publication) => [mode, publication] as const),
);

async function waitForCrashBoundary(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  ready: string,
  mode: string,
  timeoutMs = 10_000,
  observed?: string,
) {
  const incomplete = new Set<string>();
  let token: string | undefined;
  let exited = false;
  let reached = false;
  try {
    await until(
      () => {
        try {
          token = readFileSync(ready, "utf8");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
          token = undefined;
        }
        exited = child.exitCode !== null || child.signalCode !== null;
        if (exited) return true;
        if (token === mode) {
          reached = true;
          return true;
        }
        if (token !== undefined) {
          incomplete.add(token);
          if (observed) writeFileSync(observed, token);
        }
        return false;
      },
      `crash boundary ${mode}`,
      timeoutMs,
    );
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("until: timed out"))) throw error;
  }
  if (reached) return incomplete;
  const reason = exited ? "child exited" : "deadline exceeded";
  if (!exited) child.kill("SIGKILL");
  const exit = await child.exited;
  throw new Error(
    `Crash boundary ${mode} not reached (${reason}; token=${JSON.stringify(token) ?? "missing"}; exit=${exit}; signal=${child.signalCode}): ${await new Response(child.stderr).text()}`,
  );
}

test.each(["empty", "wrong", "missing"])(
  "crash readiness rejects %s publication at the deadline and reaps the child",
  async (publication) => {
    const ready = join(directory(), "ready"),
      mode = "reconcile";
    const script =
      publication === "missing"
        ? ""
        : `require('node:fs').writeFileSync(process.argv[1], ${JSON.stringify(publication === "empty" ? "" : "export")});`;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `${script} console.error('readiness-control'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
        ready,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    cleanup.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    });
    const error = await waitForCrashBoundary(child, ready, mode, 1_000).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      `Crash boundary reconcile not reached (deadline exceeded; token=${publication === "missing" ? "missing" : JSON.stringify(publication === "empty" ? "" : "export")}`,
    );
    expect((error as Error).message).toContain("exit=137; signal=SIGKILL): readiness-control");
    expect(await child.exited).toBe(137);
    expect(child.signalCode).toBe("SIGKILL");
  },
);

test.each(["exit", "signal"])(
  "crash readiness reports a child stopped by %s, its token, exit code and stderr",
  async (failure) => {
    const ready = join(directory(), "ready");
    const stop = failure === "exit" ? "process.exit(23)" : "process.kill(process.pid, 'SIGKILL')";
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `require('node:fs').writeFileSync(process.argv[1], 'reconcile'); console.error('boundary child failed'); ${stop};`,
        ready,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    await child.exited;
    const exit = failure === "exit" ? 23 : 137,
      signal = failure === "exit" ? "null" : "SIGKILL";
    await expect(waitForCrashBoundary(child, ready, "reconcile")).rejects.toThrow(
      `Crash boundary reconcile not reached (child exited; token="reconcile"; exit=${exit}; signal=${signal}): boundary child failed`,
    );
    expect(await child.exited).toBe(exit);
  },
);

test.each(crashPublications)(
  "SIGKILL at %s with %s readiness leaves a usable backup or a resumable closed restore",
  async (mode, publication) => {
    const f = await world(),
      snapshot = await exportInboxSnapshot(f.db, f.root, AT),
      output = join(directory(), "backup.json");
    writeFileSync(output, JSON.stringify(snapshot));
    const previous = readFileSync(output),
      source = f.store.exportState();
    const target = directory(),
      path = join(target, "ui.sqlite"),
      ready = join(target, "ready");
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/inbox-snapshot-worker.ts"),
        mode,
        mode === "export" ? f.path : path,
        mode === "export" ? f.root : target,
        output,
        ready,
        String(AT),
        publication,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    cleanup.push(async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    });
    const incomplete = await waitForCrashBoundary(
      child,
      ready,
      mode,
      10_000,
      publication === "complete" ? undefined : `${ready}.observed`,
    );
    expect(readFileSync(ready, "utf8")).toBe(mode);
    if (publication !== "complete")
      expect(incomplete.has(publication === "empty" ? "" : mode.slice(0, -1))).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(f.store.exportState()).toEqual(source);
    if (mode === "export") {
      expect(readFileSync(output)).toEqual(previous);
      expect(
        await restoreInboxSnapshot(JSON.parse(readFileSync(output, "utf8")), path, target, AT),
      ).toEqual({ recovered: 1, resumed: false });
    } else {
      const db = connect(path),
        store = createInboxStore(db);
      if (mode === "committed") {
        expect(db.query("SELECT status FROM inbox_recovery_state").get()).toEqual({
          status: "ready",
        });
        const before = store.exportState();
        await expect(restoreInboxSnapshot(snapshot, path, target, AT)).rejects.toThrow(
          "inbox_restore_nonempty",
        );
        expect(store.exportState()).toEqual(before);
      } else {
        // Even death after settlements/claim transitions but before COMMIT leaves
        // the entire original ledger and projections intact, with dispatch shut.
        expect(store.exportState()).toEqual(source);
        expect(db.query("SELECT status FROM inbox_recovery_state").get()).toEqual({
          status: "pending",
        });
        expect(() =>
          createInboxRuntime(db, {
            log: { emit() {}, enabled: () => false },
            dispatch: async () => {},
          }),
        ).toThrow("inbox_restore_pending");
        expect(await restoreInboxSnapshot(snapshot, path, target, AT)).toEqual({
          recovered: 1,
          resumed: true,
        });
      }
      expect(store.getItem(f.records.get("claimed")!.itemId)).toMatchObject({
        status: "ready",
        attempts: 1,
        waitUntil: AT + 60_000,
      });
      expect(
        db
          .query(
            "SELECT status, charged_cost_usd, charged_turns FROM inbox_budget_reservations WHERE run_id = 'run-claimed'",
          )
          .get(),
      ).toEqual({ status: "released", charged_cost_usd: 1.5, charged_turns: 1 });
      expect(store.exportState().inbox_resolutions).toHaveLength(1);
      expect(store.exportState().inbox_items.filter((row) => row.type === "execute")).toHaveLength(
        1,
      );
      expect(store.exportState().inbox_completed_tool_calls).toEqual(
        source.inbox_completed_tool_calls,
      );
      for (const file of snapshot.files)
        expect(hash(readFileSync(join(target, SHARE_STAGING_DIR, file.path)))).toBe(file.sha256);
    }
  },
);

test("recovery export CLI waits for a short exclusive database lock", async () => {
  const root = directory(),
    path = join(root, "ui.sqlite"),
    output = join(root, "backup.json"),
    db = connect(path);
  db.query("INSERT INTO inbox_scheduler_heartbeats VALUES ('Odysseus', ?, 7)").run(AT);
  db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/bin/brain-ui-inbox.ts"),
      "export",
      "--db",
      path,
      "--brain-root",
      root,
      "--file",
      output,
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  cleanup.push(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  });
  await Bun.sleep(250);
  const earlyExit = child.exitCode;
  db.exec("COMMIT");
  const [exit, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exit, err, result: JSON.parse(out) }).toMatchObject({
    exit: 0,
    err: "",
    result: { schema_version: 1, ok: true, command: "export" },
  });
  expect(earlyExit).toBeNull();
  const snapshot = JSON.parse(readFileSync(output, "utf8"));
  expect(snapshot.database.data.length).toBeGreaterThan(0);
  const restoredRoot = directory(),
    restoredPath = join(restoredRoot, "ui.sqlite");
  expect(
    await restoreInboxSnapshot(snapshot, restoredPath, restoredRoot, snapshot.createdAt),
  ).toEqual({ recovered: 0, resumed: false });
  expect(connect(restoredPath).query("SELECT * FROM inbox_scheduler_heartbeats").all()).toEqual([
    { name: "Odysseus", tick_at: AT, change_cursor: 7 },
  ]);
});

test("backup refuses a hygiene attempt naming another Action and a missing pending review pointer", async () => {
  const f = await world(),
    snapshot = await exportInboxSnapshot(f.db, f.root, AT);
  for (const mode of ["attempt", "pointer"]) {
    const corrupt = editImage(snapshot, (db) => {
      if (mode === "attempt") {
        db.exec("DROP TRIGGER hygiene_attempt_identity_immutable");
        db.query(
          "UPDATE hygiene_effect_attempts SET request_json = ? WHERE id = 'hygiene-attempt'",
        ).run(
          JSON.stringify({ type: "inbox_resolve", itemId: "approve-ithaca", optionId: "check" }),
        );
        // Restore identical schema: this proves the relation guard, not schema drift.
        const original = f.db
          .query("SELECT sql FROM sqlite_master WHERE name = 'hygiene_attempt_identity_immutable'")
          .get() as { sql: string };
        db.exec(original.sql);
      } else
        db.query("UPDATE hygiene_review SET data_json = ? WHERE singleton = 1").run(
          JSON.stringify({
            version: 1,
            status: "paused",
            position: 1,
            fixed: 0,
            dismissed: 0,
            snoozed: 0,
            pendingActionId: "missing-action",
          }),
        );
    });
    const target = directory();
    await expect(
      restoreInboxSnapshot(corrupt, join(target, "ui.sqlite"), target, AT),
    ).rejects.toThrow("inbox_snapshot_hygiene_relations");
  }
});
