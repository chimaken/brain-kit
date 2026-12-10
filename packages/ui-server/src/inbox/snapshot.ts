/** Complete operational backup. Content Markdown and brain.db are never opened. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import type { Database } from "bun:sqlite";
import { deserializeSqlite, openSqlite } from "../db/open.js";
import { readSnapshot } from "../db/write-worker.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync } from "node:fs";
import { link, lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { brainApplicationInput } from "@schlessera/brain-ui-sdk/server";
import { COMPLETE_SHARE_INPUT_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import { SHARE_STAGING_DIR } from "@schlessera/brain-ui-sdk/protocol";
import {
  JOURNAL_CODE_TABLES,
  JOURNAL_CODE_GUARDS,
  JOURNAL_CHANGE_PATH_INDEX,
  JOURNAL_CONFLICT_TABLES,
  JOURNAL_CONFLICT_GUARDS,
  JOURNAL_OBJECT_REFS_INDEX,
  JOURNAL_SCRUB_QUARANTINE,
  JOURNAL_SCRUB_GUARDS,
  JOURNAL_SCHEMA,
  journalDatabasePath,
} from "../db/journal-database.js";
import type { InboxQueueItem } from "@schlessera/brain-ui-sdk/protocol";
import { pauseRestoredSchedules, validateScheduleRelations } from "../schedules/recovery.js";
import { invalidateRestoredStorage, parseStoredHistory } from "../storage/history-store.js";
import {
  clientInboxResolveSchema,
  hygieneEffectSchema,
  hygieneReviewStateSchema,
  inboxItemSchema,
  inboxOptionSchema,
  v1ResolutionEffectSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { createUiDb } from "../db/client.js";
import { createInboxStore } from "./store.js";
import { failInboxWork, inboxIdentity } from "./actions.js";
import { settleInboxBudgetRun } from "./budget.js";
import { assertInboxRecoveryReady } from "./recovery-gate.js";
import {
  at as within,
  makeDirectory,
  openEntry,
  openStagingRoot,
  StagingTopologyError,
  verifyEntry,
  type StagingDirectory,
  type StagingRoot,
} from "../share/staging-fs.js";

const hash = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const bytesSchema = z.object({ data: z.string(), sha256: digestSchema }).strict();
const snapshotSchema = z
  .object({
    format: z.literal("brain-ui-operational-backup"),
    version: z.literal(1),
    createdAt: z.number().int().nonnegative().safe(),
    recoveryPointHours: z.literal(24),
    database: bytesSchema,
    directories: z.array(z.string()),
    files: z.array(bytesSchema.extend({ path: z.string() }).strict()),
    checksum: digestSchema,
  })
  .strict();
export type InboxBackup = z.infer<typeof snapshotSchema>;
const ID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const directoryPattern = new RegExp(`^(?:${ID}|\\.${ID}\\.partial)$`);

function decode(value: z.infer<typeof bytesSchema>): Buffer {
  const bytes = Buffer.from(value.data, "base64");
  if (bytes.toString("base64") !== value.data || hash(bytes) !== value.sha256)
    throw new Error("inbox_snapshot_checksum");
  return bytes;
}
function encode(bytes: Uint8Array): z.infer<typeof bytesSchema> {
  return { data: Buffer.from(bytes).toString("base64"), sha256: hash(bytes) };
}
function image(db: Database): Buffer {
  // sqlite3_deserialize cannot open WAL images. Normalize only this copy, as
  // documented by https://www.sqlite.org/c3ref/deserialize.html; live WAL stays intact.
  const normalized = (bytes: Buffer) => {
    bytes[18] = bytes[19] = 1;
    return bytes;
  };
  return readSnapshot(db, () => {
    const bytes = normalized(db.serialize());
    const journal = journalAttached(db)
      ? (
          db
            .query(
              `SELECT type, name, tbl_name, sql FROM ${JOURNAL_SCHEMA}.sqlite_schema WHERE name GLOB 'turn_journal_*' AND sql IS NOT NULL ORDER BY rowid`,
            )
            .all() as (SchemaRow & { sql: string })[]
        ).filter((row) => !derivedJournalIndex(row))
      : [];
    if (!journal.length) return bytes;
    // The whole UI database includes the journal's own file (#2789). It
    // travels in the image's UI database, where releases before the split
    // kept it; a restored database moves it out again on its first start.
    const copy = deserializeSqlite(bytes);
    try {
      copy.exec("PRAGMA foreign_keys = OFF");
      copy.transaction(() => {
        for (const row of journal)
          if (row.type === "table") {
            copy.exec(row.sql);
            const columns = (
              db
                .query(`SELECT name FROM pragma_table_info(?, '${JOURNAL_SCHEMA}')`)
                .all(row.name) as { name: string }[]
            ).length;
            const insert = copy.prepare(
              `INSERT INTO "${row.name}" VALUES (${Array(columns).fill("?").join(",")})`,
            );
            for (const values of db
              .query(`SELECT * FROM ${JOURNAL_SCHEMA}."${row.name}" ORDER BY rowid`)
              .values())
              insert.run(...(values as never[]));
          }
        for (const row of journal) if (row.type !== "table") copy.exec(row.sql);
      })();
      return normalized(copy.serialize());
    } finally {
      copy.close();
    }
  });
}
type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };
/** Exact derived indices only; reused names cannot hide altered schema or triggers. */
const derivedJournalIndex = (row: SchemaRow) =>
  row.type === "index" &&
  [
    { ...JOURNAL_OBJECT_REFS_INDEX, table: "turn_journal_object_refs" },
    { ...JOURNAL_CHANGE_PATH_INDEX, table: "turn_journal_changes" },
  ].some(
    (index) => row.name === index.name && row.tbl_name === index.table && row.sql === index.sql,
  );
const journalAttached = (db: Database) =>
  (db.query("PRAGMA database_list").all() as { name: string }[]).some(
    (row) => row.name === JOURNAL_SCHEMA,
  );
/** Recovery commands open the UI file directly; its journal file, once it exists, belongs to it. */
function attachJournalFile(db: Database): void {
  if (journalAttached(db) || !db.filename || db.filename === ":memory:") return;
  const path = journalDatabasePath(db.filename);
  if (existsSync(path)) db.query(`ATTACH DATABASE ? AS ${JOURNAL_SCHEMA}`).run(path);
}
/** The live layout keeps the journal in its own file; an image keeps it with the UI database. */
function schema(db: Database, journal = false): SchemaRow[] {
  const rows = db
    .query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    .all() as SchemaRow[];
  if (journal && journalAttached(db))
    rows.push(
      ...(
        db
          .query(
            `SELECT type, name, tbl_name, sql FROM ${JOURNAL_SCHEMA}.sqlite_master WHERE name GLOB 'turn_journal_*'`,
          )
          .all() as SchemaRow[]
      ).filter((row) => !derivedJournalIndex(row)),
    );
  return rows.sort((a, b) =>
    a.type === b.type ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.type < b.type ? -1 : 1,
  );
}
function logicalState(db: Database): unknown[] {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'inbox_recovery_state'")
    .all() as { name: string }[];
  // Either layout: the journal's tables in the UI database, or moved into its own file.
  if (journalAttached(db))
    tables.push(
      ...(db
        .query(
          `SELECT name FROM ${JOURNAL_SCHEMA}.sqlite_master WHERE type = 'table' AND name GLOB 'turn_journal_*'`,
        )
        .all() as { name: string }[]),
    );
  return tables
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name }) => [
      name,
      db.query(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all(),
    ]);
}
function validateDatabase(db: Database): void {
  const expected = createUiDb(":memory:");
  try {
    const actual = schema(db, true);
    const admitted = JOURNAL_CONFLICT_TABLES.filter((table) =>
      actual.some((row) => row.type === "table" && row.name === table.name),
    );
    if (admitted.length && admitted.length !== JOURNAL_CONFLICT_TABLES.length)
      throw new Error("inbox_snapshot_schema");
    // Both absent is an older image. When present, compare canonical SQL and
    // preserve every row; runtime admission never weakens schema validation.
    for (const table of admitted)
      expected.exec(table.sql.replace("CREATE TABLE ", "CREATE TABLE journal."));
    const guards = JOURNAL_CONFLICT_GUARDS.filter((guard) =>
      actual.some((row) => row.type === "trigger" && row.name === guard.name),
    );
    if (
      guards.length &&
      (admitted.length !== JOURNAL_CONFLICT_TABLES.length ||
        guards.length !== JOURNAL_CONFLICT_GUARDS.length)
    )
      throw new Error("inbox_snapshot_schema");
    for (const guard of guards)
      expected.exec(guard.sql.replace("CREATE TRIGGER ", "CREATE TRIGGER journal."));
    const codeTables = JOURNAL_CODE_TABLES.filter((table) =>
      actual.some((row) => row.type === "table" && row.name === table.name),
    );
    if (codeTables.length && codeTables.length !== JOURNAL_CODE_TABLES.length)
      throw new Error("inbox_snapshot_schema");
    for (const table of codeTables)
      expected.exec(table.sql.replace("CREATE TABLE ", "CREATE TABLE journal."));
    const codeGuards = JOURNAL_CODE_GUARDS.filter((guard) =>
      actual.some((row) => row.type === "trigger" && row.name === guard.name),
    );
    if (
      codeGuards.length &&
      (codeTables.length !== JOURNAL_CODE_TABLES.length ||
        codeGuards.length !== JOURNAL_CODE_GUARDS.length)
    )
      throw new Error("inbox_snapshot_schema");
    for (const guard of codeGuards)
      expected.exec(guard.sql.replace("CREATE TRIGGER ", "CREATE TRIGGER journal."));
    const scrub = actual.some(
      (row) => row.type === "table" && row.name === JOURNAL_SCRUB_QUARANTINE.name,
    );
    if (scrub) expected.exec(JOURNAL_SCRUB_QUARANTINE.sql);
    const scrubGuards = JOURNAL_SCRUB_GUARDS.filter((guard) =>
      actual.some((row) => row.type === "trigger" && row.name === guard.name),
    );
    if (scrubGuards.length && (!scrub || scrubGuards.length !== JOURNAL_SCRUB_GUARDS.length))
      throw new Error("inbox_snapshot_schema");
    for (const guard of scrubGuards)
      expected.exec(guard.sql.replace("CREATE TRIGGER ", "CREATE TRIGGER journal."));
    if (
      JSON.stringify(actual) !== JSON.stringify(schema(expected, true)) ||
      JSON.stringify(db.query("SELECT filename FROM _migrations ORDER BY filename").all()) !==
        JSON.stringify(expected.query("SELECT filename FROM _migrations ORDER BY filename").all())
    )
      throw new Error("inbox_snapshot_schema");
  } finally {
    expected.close();
  }
  if (
    JSON.stringify(db.query("PRAGMA integrity_check").all()) !== '[{"integrity_check":"ok"}]' ||
    db.query("PRAGMA foreign_key_check").all().length
  )
    throw new Error("inbox_snapshot_relations");
  for (const row of db.query("SELECT payload_json FROM storage_history").all() as Array<{
    payload_json: string;
  }>)
    parseStoredHistory(row.payload_json);
  const store = createInboxStore(db),
    state = store.exportState();
  store.snapshot();
  const items = new Map(
    state.inbox_items.map((row) => [
      row.id,
      inboxItemSchema.parse(JSON.parse(row.data_json as string)),
    ]),
  );
  for (const row of state.inbox_items) {
    const item = items.get(row.id)!;
    const pairs = {
      id: item.id,
      thread_id: item.threadId,
      dedup_key: item.dedupKey,
      queue: item.queue,
      type: item.type,
      status: item.status,
      version: item.version,
      expires_at: item.expiresAt,
      wait_until: item.waitUntil ?? null,
      run_id: item.runId ?? null,
      ...(item.queue === "queue"
        ? {
            attempts: item.attempts,
            max_attempts: item.maxAttempts,
            claimed_at: item.claimedAt ?? null,
            lease_until: item.leaseUntil ?? null,
            blocked_by_item_id: item.blockedByItemId ?? null,
          }
        : {}),
    };
    if (Object.entries(pairs).some(([key, value]) => row[key] !== value))
      throw new Error("inbox_snapshot_projection");
    if (item.queue === "actions" && item.hygiene?.outcome?.status === "superseded") {
      const replacement = items.get(item.hygiene.outcome.supersededBy ?? "");
      if (
        item.status !== "dropped" ||
        !replacement ||
        replacement.queue !== "actions" ||
        !replacement.hygiene ||
        replacement.hygiene.findingId !== item.hygiene.findingId ||
        replacement.hygiene.fingerprint === item.hygiene.fingerprint ||
        replacement.id !==
          inboxIdentity("hygiene-refresh", item.id, replacement.hygiene.fingerprint)
      )
        throw new Error("inbox_snapshot_hygiene_relations");
    }
    if (item.queue === "queue" && item.status === "blocked") {
      const blocker = items.get(item.blockedByItemId!);
      if (
        !blocker ||
        blocker.queue !== "actions" ||
        blocker.type === "fyi" ||
        blocker.threadId !== item.threadId ||
        !["pending", "snoozed"].includes(blocker.status)
      )
        throw new Error("inbox_snapshot_relations");
    }
    if (
      row.deleted_at === null &&
      item.queue === "queue" &&
      item.type !== "cleanup_pending" &&
      item.status === "claimed" &&
      !state.inbox_budget_reservations.some(
        (r) => r.run_id === item.runId && r.status === "active",
      ) &&
      !state.inbox_interactive_shares.some(
        (r) => r.item_id === item.id && r.run_id === item.runId && r.completion_json === null,
      )
    )
      throw new Error("inbox_snapshot_reservation");
  }
  for (const row of state.inbox_interactive_shares) {
    const item = items.get(row.item_id),
      intake = state.inbox_intake_receipts.find((r) => r.item_id === row.item_id);
    if (
      !item ||
      item.queue !== "queue" ||
      item.type !== "triage" ||
      !intake ||
      intake.source !== "share" ||
      intake.staging_id !== row.staging_id ||
      intake.principal_id !== row.principal_id ||
      (item.status === "claimed" && item.runId !== row.run_id) ||
      (row.completion_json !== null && item.status !== "done")
    )
      throw new Error("inbox_snapshot_interactive_share");
    if (row.completion_json !== null) {
      const completion = COMPLETE_SHARE_INPUT_SCHEMA.parse(
        JSON.parse(row.completion_json as string),
      );
      if (
        !completion.receiptIds.every((id) =>
          state.inbox_share_applications.some(
            (r) => r.item_id === row.item_id && r.id === id && r.result_json !== null,
          ),
        )
      )
        throw new Error("inbox_snapshot_interactive_share");
    }
  }
  for (const row of state.inbox_share_applications) {
    const input = brainApplicationInput.safeParse(JSON.parse(row.input_json as string));
    if (
      !state.inbox_interactive_shares.some((r) => r.item_id === row.item_id) ||
      !input.success ||
      row.operation_key !==
        hash(
          JSON.stringify(input.data, (key, value) =>
            key === "expectedBaseHash" ? undefined : value,
          ),
        )
    )
      throw new Error("inbox_snapshot_interactive_share");
  }
  for (const row of state.inbox_action_contexts) {
    const action = items.get(row.item_id);
    const revisions = state.hygiene_action_revisions
      .filter((r) => r.item_id === row.item_id)
      .sort((a, b) => Number(b.version) - Number(a.version));
    const expectedOptions =
      action?.queue === "actions" && action.hygiene && revisions.length
        ? revisions[0]!.options_json
        : row.options_json;
    if (!action || action.queue !== "actions" || JSON.stringify(action.options) !== expectedOptions)
      throw new Error("inbox_snapshot_relations");
  }
  for (const row of state.hygiene_action_revisions) {
    const action = items.get(row.item_id);
    const options = z.array(inboxOptionSchema).parse(JSON.parse(row.options_json as string));
    if (
      !action ||
      action.queue !== "actions" ||
      !action.hygiene ||
      Number(row.version) > action.version ||
      !options.length
    )
      throw new Error("inbox_snapshot_hygiene_relations");
  }
  for (const row of state.hygiene_effect_attempts) {
    const request = clientInboxResolveSchema.parse(JSON.parse(row.request_json as string));
    const effect = hygieneEffectSchema.parse(JSON.parse(row.effect_json as string));
    const action = items.get(row.item_id);
    const receipt =
      action?.status === "dropped" ? items.get(inboxIdentity("retired", action.id)) : null;
    const retiredDuringDispatch =
      action?.queue === "actions" &&
      action.hygiene &&
      receipt?.queue === "actions" &&
      receipt.type === "fyi" &&
      receipt.threadId === action.threadId;
    if (
      !action ||
      action.queue !== "actions" ||
      !action.hygiene ||
      request.itemId !== action.id ||
      effect.findingId !== action.hygiene.findingId ||
      effect.fingerprint !== action.hygiene.fingerprint ||
      (row.status === "started" && action.status !== "pending" && !retiredDuringDispatch) ||
      (effect.operation === "snooze" && !Number.isSafeInteger(row.wait_until))
    )
      throw new Error("inbox_snapshot_hygiene_relations");
  }
  for (const row of state.hygiene_review) {
    const review = hygieneReviewStateSchema.parse(JSON.parse(row.data_json as string));
    const action = review.pendingActionId ? items.get(review.pendingActionId) : null;
    if (
      review.pendingActionId &&
      (!action ||
        action.queue !== "actions" ||
        !action.hygiene ||
        !["pending", "snoozed"].includes(action.status))
    )
      throw new Error("inbox_snapshot_hygiene_relations");
    if (review.pauseReason) {
      const retired = items.get(review.pauseReason.retiredActionId),
        receipt = items.get(review.pauseReason.retirementReceiptId);
      if (
        review.pendingActionId ||
        !retired ||
        retired.queue !== "actions" ||
        !retired.hygiene ||
        retired.status !== "dropped" ||
        review.pauseReason.retirementReceiptId !== inboxIdentity("retired", retired.id) ||
        !receipt ||
        receipt.queue !== "actions" ||
        receipt.type !== "fyi" ||
        receipt.threadId !== retired.threadId
      )
        throw new Error("inbox_snapshot_hygiene_relations");
    }
  }
  for (const row of state.inbox_resolutions) {
    const action = items.get(row.item_id);
    const effect = v1ResolutionEffectSchema.parse(JSON.parse(row.effect_json as string));
    if (
      !action ||
      action.queue !== "actions" ||
      !["resolved", "dismissed"].includes(action.status) ||
      JSON.stringify(action.options.find((o) => o.id === row.option_id)?.effect) !==
        JSON.stringify(effect)
    )
      throw new Error("inbox_snapshot_relations");
    if (effect.kind === "enqueue") {
      const id = inboxIdentity("follow-up", action.id, row.option_id as string),
        followUp = items.get(id);
      if (
        !followUp ||
        followUp.dedupKey !== id ||
        followUp.threadId !== action.threadId ||
        followUp.queue !== "queue" ||
        followUp.type !== "execute" ||
        JSON.stringify(followUp.payload) !== JSON.stringify(effect.payload)
      )
        throw new Error("inbox_snapshot_relations");
    }
  }
  for (const item of items.values()) {
    if (
      item.queue === "actions" &&
      item.type !== "fyi" &&
      ["resolved", "dismissed"].includes(item.status) &&
      !state.inbox_resolutions.some((row) => row.item_id === item.id)
    )
      throw new Error("inbox_snapshot_relations");
  }
  for (const row of state.inbox_budget_reservations) {
    if (
      row.status === "active" &&
      row.run_id &&
      state.inbox_budget_reservations.filter((r) => r.run_id === row.run_id).length !== 1
    )
      throw new Error("inbox_snapshot_reservation");
  }
  const counters = db
    .query(
      "SELECT thread_id, MAX(seq) AS seq FROM inbox_changes GROUP BY thread_id ORDER BY thread_id",
    )
    .all();
  if (
    JSON.stringify(counters) !==
    JSON.stringify(
      db.query("SELECT thread_id, seq FROM inbox_thread_sequences ORDER BY thread_id").all(),
    )
  )
    throw new Error("inbox_snapshot_relations");
  validateScheduleRelations(db);
}
function requiredStaging(db: Database): Set<string> {
  const state = createInboxStore(db).exportState(),
    active = new Set<string>();
  for (const row of state.inbox_items) {
    const item = inboxItemSchema.parse(JSON.parse(row.data_json as string));
    if (
      row.deleted_at === null &&
      ((item.queue === "queue" &&
        item.type !== "cleanup_pending" &&
        ["scheduled", "ready", "claimed", "blocked", "failed"].includes(item.status)) ||
        (item.queue === "actions" &&
          item.type !== "fyi" &&
          ["pending", "snoozed"].includes(item.status)))
    )
      active.add(item.threadId);
  }
  const ids = new Set<string>();
  for (const row of state.inbox_items) {
    const item = inboxItemSchema.parse(JSON.parse(row.data_json as string));
    if (item.queue === "queue" && item.type === "triage" && active.has(item.threadId))
      ids.add(item.payload.stagingId);
  }
  return ids;
}
async function stagingRoot(brainRoot: string): Promise<string> {
  const brain = await realpath(brainRoot),
    parent = join(brain, ".brain-ui");
  try {
    if ((await realpath(parent)) !== parent) throw new Error("inbox_staging_symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const root = join(brain, SHARE_STAGING_DIR);
  try {
    if ((await realpath(root)) !== root) throw new Error("inbox_staging_symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return root;
}
async function readRegular(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new Error("inbox_staging_file");
    const bytes = await file.readFile(),
      after = await file.stat();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      bytes.length !== after.size
    )
      throw new Error("inbox_snapshot_changed");
    return bytes;
  } finally {
    await file.close();
  }
}
async function collect(root: string): Promise<Pick<InboxBackup, "directories" | "files">> {
  let directories: string[];
  try {
    directories = (await readdir(root)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { directories: [], files: [] };
    throw error;
  }
  const files: InboxBackup["files"] = [];
  for (const directory of directories) {
    const dir = join(root, directory);
    if (
      !directoryPattern.test(directory) ||
      !(await lstat(dir)).isDirectory() ||
      (await realpath(dir)) !== dir
    )
      throw new Error("inbox_staging_directory");
    for (const name of (await readdir(dir)).sort())
      files.push({ ...encode(await readRegular(join(dir, name))), path: `${directory}/${name}` });
  }
  return { directories, files };
}
function checkStaging(db: Database, staging: Pick<InboxBackup, "directories" | "files">): void {
  const paths = new Set<string>();
  if (
    new Set(staging.directories).size !== staging.directories.length ||
    staging.directories.some((d) => !directoryPattern.test(d))
  )
    throw new Error("inbox_snapshot_staging");
  if (
    JSON.stringify(staging.directories) !== JSON.stringify([...staging.directories].sort()) ||
    JSON.stringify(staging.files.map((f) => f.path)) !==
      JSON.stringify(staging.files.map((f) => f.path).sort())
  )
    throw new Error("inbox_snapshot_staging");
  for (const file of staging.files) {
    const [dir, name, extra] = file.path.split("/");
    if (
      !staging.directories.includes(dir) ||
      !name ||
      name === "." ||
      name === ".." ||
      extra !== undefined ||
      name.includes("\\") ||
      name.includes("\u0000") ||
      paths.has(file.path)
    )
      throw new Error("inbox_snapshot_staging");
    paths.add(file.path);
    decode(file);
  }
  for (const id of requiredStaging(db)) {
    const meta = staging.files.find((f) => f.path === `${id}/meta.json`);
    if (!staging.directories.includes(id) || !meta)
      throw new Error("inbox_snapshot_missing_staging");
    const manifest = JSON.parse(decode(meta).toString("utf8")) as {
      id: string;
      dir: string;
      files: { name: string; path: string; bytes: number }[];
    };
    if (
      manifest.id !== id ||
      manifest.dir !== `${SHARE_STAGING_DIR}/${id}` ||
      !Array.isArray(manifest.files) ||
      manifest.files.some((f) => {
        const file = staging.files.find((entry) => entry.path === `${id}/${f.name}`);
        return (
          !file ||
          f.name !== basename(f.name) ||
          f.path !== `${manifest.dir}/${f.name}` ||
          decode(file).length !== f.bytes
        );
      })
    )
      throw new Error("inbox_snapshot_missing_staging");
  }
}
export async function exportInboxSnapshot(
  db: Database,
  brainRoot: string,
  at = Date.now(),
): Promise<InboxBackup> {
  attachJournalFile(db);
  assertInboxRecoveryReady(db);
  const database = image(db),
    copy = deserializeSqlite(database);
  try {
    validateDatabase(copy);
    const root = await stagingRoot(brainRoot),
      staging = await collect(root);
    checkStaging(copy, staging);
    // Do not hold SQLite's write lock over filesystem I/O. Changed input fails
    // visibly and the daily host can retry without publishing a partial backup.
    if (
      hash(image(db)) !== hash(database) ||
      JSON.stringify(await collect(root)) !== JSON.stringify(staging)
    )
      throw new Error("inbox_snapshot_changed");
    const body = snapshotSchema.omit({ checksum: true }).parse({
      format: "brain-ui-operational-backup",
      version: 1,
      createdAt: at,
      recoveryPointHours: 24,
      database: encode(database),
      ...staging,
    });
    return snapshotSchema.parse({ ...body, checksum: hash(JSON.stringify(body)) });
  } finally {
    copy.close();
  }
}
function validateSnapshot(input: unknown): { snapshot: InboxBackup; db: Database } {
  if (typeof input === "object" && input !== null && "version" in input && input.version !== 1)
    throw new Error("inbox_snapshot_version");
  const snapshot = snapshotSchema.parse(input),
    { checksum, ...body } = snapshot;
  if (hash(JSON.stringify(body)) !== checksum) throw new Error("inbox_snapshot_checksum");
  const db = deserializeSqlite(decode(snapshot.database));
  try {
    validateDatabase(db);
    assertInboxRecoveryReady(db);
    checkStaging(db, snapshot);
    return { snapshot, db };
  } catch (error) {
    db.close();
    throw error;
  }
}
async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
async function publish(path: string, bytes: Uint8Array, replace: boolean): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.partial`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
    await file.close();
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await file.close();
    await rm(temporary, { force: true });
  }
}
export async function writeInboxSnapshot(
  db: Database,
  brainRoot: string,
  path: string,
): Promise<InboxBackup> {
  // Rename addresses the final directory entry, so canonicalize its parent
  // without following the destination's final symlink. Protect both the
  // source entry and its physical database when the source itself is a link.
  const requested = resolve(path),
    sourcePath = resolve(db.filename),
    staging = await stagingRoot(brainRoot);
  const target = join(await realpath(dirname(requested)), basename(requested));
  const sources = [
    join(await realpath(dirname(sourcePath)), basename(sourcePath)),
    await realpath(sourcePath),
  ];
  // The journal file and whatever it links to are live state too.
  const journals = [
    ...new Set(sources.flatMap((source) => [`${source}.journal.db`, journalDatabasePath(source)])),
  ];
  const physicalJournals = await Promise.all(
    journals.map((path) => realpath(path).catch(() => path)),
  );
  if (
    [...sources, ...journals, ...physicalJournals]
      .flatMap((source) => [source, `${source}-wal`, `${source}-shm`, `${source}-journal`])
      .includes(target) ||
    isWithin(staging, target, { separator: sep })
  )
    throw new Error("inbox_snapshot_destination");
  const snapshot = await exportInboxSnapshot(db, brainRoot);
  await publish(target, Buffer.from(JSON.stringify(snapshot) + "\n"), true);
  return snapshot;
}
/** The staging helper's link refusal keeps the restore's existing refusal code. */
async function refuseLinks<T>(action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof StagingTopologyError) throw new Error("inbox_staging_symlink");
    throw error;
  }
}
/** No-clobber publication inside an open arrival directory, never through a link (#3476). */
async function publishStaged(
  dir: StagingDirectory,
  name: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporary = within(dir, `.${name}.${randomUUID()}.partial`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(bytes);
    await file.sync();
    await file.close();
    await link(temporary, within(dir, name));
    fsyncSync(dir.fd);
  } finally {
    await file.close();
    await rm(temporary, { force: true });
  }
}
/** The staged tree as `collect` reports it, read only through the open descriptors. */
async function collectStaged(
  staging: StagingRoot,
  arrivals: Map<string, StagingDirectory>,
): Promise<Pick<InboxBackup, "directories" | "files">> {
  const directories = (await readdir(within(staging.dir, "."))).sort(),
    files: InboxBackup["files"] = [];
  for (const directory of directories) {
    const dir = arrivals.get(directory);
    if (!dir) throw new Error("inbox_restore_staging_changed");
    for (const name of (await readdir(within(dir, "."))).sort())
      files.push({ ...encode(await readRegular(within(dir, name))), path: `${directory}/${name}` });
  }
  return { directories, files };
}
/**
 * Recreate the snapshot's staged arrivals. Every mutation goes through
 * directory descriptors opened without following links from the brain's
 * canonical root (`openStagingRoot`, `packages/ui-server/src/share/staging-fs.ts`),
 * so a link swapped in for `.brain-ui/inbox` or an arrival at any point
 * cannot redirect a write or a removal. The visible chain is re-verified
 * before each change and at the end, so such a swap refuses the restore.
 */
async function restoreStaging(snapshot: InboxBackup, brainRoot: string): Promise<void> {
  const staging = (await refuseLinks(() => openStagingRoot(brainRoot, true, 0o700)))!;
  const arrivals = new Map<string, StagingDirectory>();
  const partial = new RegExp(`^${ID}\\.partial$`);
  const verify = () =>
    refuseLinks(() => {
      staging.verify();
      for (const [name, dir] of arrivals) verifyEntry(staging.dir, name, dir);
    });
  try {
    for (const directory of snapshot.directories) {
      const dir = await refuseLinks(() => {
        try {
          return makeDirectory(staging.dir, directory, 0o700);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          return openEntry(staging.dir, directory);
        }
      });
      arrivals.set(directory, dir);
      // Only this pending restore could have produced these private temp files
      // in an initially empty staging root. Reap a crash mid-publication before
      // retrying its no-clobber write; preserve every other arriving file.
      const prefixes = snapshot.files
        .filter((file) => isWithin(directory, file.path, { includeRoot: false }))
        .map((file) => `.${basename(file.path)}.`);
      for (const name of await readdir(within(dir, "."))) {
        if (
          prefixes.some(
            (prefix) => name.startsWith(prefix) && partial.test(name.slice(prefix.length)),
          )
        ) {
          if (!(await lstat(within(dir, name))).isFile())
            throw new Error("inbox_restore_staging_changed");
          await rm(within(dir, name));
        }
      }
      await verify();
    }
    for (const file of snapshot.files) {
      const [directory, name] = file.path.split("/") as [string, string],
        dir = arrivals.get(directory)!,
        bytes = decode(file);
      await verify();
      try {
        await publishStaged(dir, name, bytes);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          hash(await readRegular(within(dir, name))) !== file.sha256
        )
          throw error;
      }
    }
    if (
      JSON.stringify(await collectStaged(staging, arrivals)) !==
      JSON.stringify({ directories: snapshot.directories, files: snapshot.files })
    )
      throw new Error("inbox_restore_staging_changed");
    await verify();
    staging.sync();
  } finally {
    for (const dir of arrivals.values()) closeSync(dir.fd);
    staging.close();
  }
}
export async function restoreInboxSnapshot(
  input: unknown,
  dbPath: string,
  brainRoot: string,
  at = Date.now(),
): Promise<{ recovered: number; resumed: boolean }> {
  const checked = validateSnapshot(input),
    { snapshot } = checked;
  let db = checked.db,
    resumed = false;
  try {
    const root = await stagingRoot(brainRoot),
      brain = await realpath(brainRoot),
      target = resolve(dbPath);
    if (at < snapshot.createdAt) throw new Error("inbox_restore_clock");
    try {
      if (!(await lstat(target)).isFile()) throw new Error("inbox_restore_nonempty");
      const existing = openSqlite(target, { readwrite: true });
      try {
        attachJournalFile(existing);
        const state = existing.query("SELECT * FROM inbox_recovery_state WHERE id = 1").get() as {
          status: string;
          snapshot_checksum: string;
          brain_root: string;
        } | null;
        if (
          state?.status !== "pending" ||
          state.snapshot_checksum !== snapshot.checksum ||
          state.brain_root !== brain
        )
          throw new Error("inbox_restore_nonempty");
        validateDatabase(existing);
        if (JSON.stringify(logicalState(existing)) !== JSON.stringify(logicalState(db)))
          throw new Error("inbox_restore_nonempty");
      } catch {
        existing.close();
        throw new Error("inbox_restore_nonempty");
      }
      db.close();
      db = existing;
      resumed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A journal file left beside the target would pair another installation's history with this one.
      for (const suffix of [
        "-wal",
        "-shm",
        "-journal",
        ".journal.db",
        ".journal.db-wal",
        ".journal.db-shm",
      ]) {
        try {
          await lstat(target + suffix);
          throw new Error("inbox_restore_nonempty");
        } catch (sidecarError) {
          if ((sidecarError as NodeJS.ErrnoException).code !== "ENOENT") throw sidecarError;
        }
      }
      try {
        if ((await readdir(root)).length) throw new Error("inbox_restore_nonempty");
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code !== "ENOENT") throw readError;
      }
      db.query(
        "INSERT INTO inbox_recovery_state VALUES (1, ?, ?, 'pending', NULL) ON CONFLICT(id) DO UPDATE SET snapshot_checksum = excluded.snapshot_checksum, brain_root = excluded.brain_root, status = 'pending', restored_at = NULL",
      ).run(snapshot.checksum, brain);
      await publish(target, image(db), false);
      db.close();
      db = openSqlite(target, { readwrite: true });
    }
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
    await restoreStaging(snapshot, brainRoot);
    const recovered = db
      .transaction(() => {
        const rows = db
          .query(
            "SELECT run_id, id FROM inbox_budget_reservations WHERE status = 'active' ORDER BY id",
          )
          .all() as { run_id: string | null; id: string }[];
        for (const row of rows) {
          if (row.run_id) settleInboxBudgetRun(db, row.run_id, "released", at);
          else
            db.query(
              "UPDATE inbox_budget_reservations SET status = 'released', charged_cost_usd = reserved_cost_usd, charged_turns = reserved_turns, settled_at = ? WHERE id = ?",
            ).run(at, row.id);
        }
        const store = createInboxStore(db, { now: () => at });
        const claims = db
          .query(
            "SELECT id FROM inbox_items WHERE queue = 'queue' AND status = 'claimed' AND deleted_at IS NULL ORDER BY id",
          )
          .all() as { id: string }[];
        for (const row of claims)
          failInboxWork(db, row.id, (store.getItem(row.id) as InboxQueueItem).version, at);
        pauseRestoredSchedules(db, at);
        invalidateRestoredStorage(db, at);
        // Retained text is historical. Old cursors/native epochs and incomplete
        // delivery cannot acquire authority in the restored installation.
        db.exec("UPDATE dialogue_owners SET generation=generation+1,coverage='partial'");
        db.exec("UPDATE dialogue_conversations SET closed=1");
        db.query(
          "UPDATE inbox_recovery_state SET status = 'ready', restored_at = ? WHERE id = 1",
        ).run(at);
        return claims.length;
      })
      .immediate();
    return { recovered, resumed };
  } finally {
    db.close();
  }
}
