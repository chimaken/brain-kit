import { codeReceiptTablesExist } from "../db/journal-database.js";
import { createJournalScrub } from "./journal-scrub.js";
/**
 * The turn journal's writes, run on the write worker's connection (#2814).
 * Each procedure is one accounted transaction of `createJournalAccounting`,
 * committed at `synchronous=FULL` before its call resolves on the event loop.
 * The host journal (`turn-journal.ts`) keeps everything else: observation,
 * in-memory turn state and every read.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { JournalRecoveryStatus, JournalVersion } from "@schlessera/brain-ui-sdk/protocol";

import { registerWireErrors } from "../db/write-worker.js";
import { recordGovernanceEvent } from "../governance/events.js";
import { sessionTaint } from "../governance/session-taint.js";
import {
  JournalObjectQuarantined,
  createJournalAccounting,
  JournalStorageUnavailable,
} from "./journal-accounting.js";
import { configurationSet, recordedConfigurationSet } from "./journal-configuration-sets.js";
import {
  createJournalObjects,
  JournalCapacityError,
  type JournalObjectReservation,
} from "./journal-objects.js";
import { INDEX_FAMILY_PATHS, INDEX_PUBLICATION_COPY } from "./native-journal-policy.js";

export const url = import.meta.url;

export interface JournalStoreOptions {
  dbPath: string;
  objectsRoot: string;
  capBytes?: number;
}

/**
 * One statement of an accounted write. A `check` entry refuses the whole
 * write with `refusal` unless its query returns a row.
 */
export type JournalStatement =
  | { sql: string; params?: SQLQueryBindings[] }
  | { check: string; params?: SQLQueryBindings[]; refusal: string };

/** A `check` statement found no row: the write rolled back. */
export class JournalStatementRefused extends Error {}

export const journalStatement = (sql: string, ...params: SQLQueryBindings[]): JournalStatement => ({
  sql,
  params,
});
/** A `check` statement: the whole write is refused with `refusal` unless `sql` returns a row. */
export const journalCheck = (
  sql: string,
  refusal: string,
  ...params: SQLQueryBindings[]
): JournalStatement => ({ check: sql, params, refusal });

/** Journal refusals keep their class and message across the worker boundary. */
registerWireErrors({
  JournalObjectQuarantined: () => new JournalObjectQuarantined(),
  JournalCapacityError: (wire) => new JournalCapacityError(wire.message),
  JournalStorageUnavailable: () => new JournalStorageUnavailable(""),
  JournalStatementRefused: (wire) => new JournalStatementRefused(wire.message),
});

/** What one open's index purge step did (#2903); `null` when it had nothing left to do. */
export interface IndexPurgeResult {
  step: "versions" | "objects";
  versions: number;
  pins: number;
  objects: number;
  bytes: number;
}

/**
 * A recorded change of the brain root's index family, as SQL over
 * `turn_journal_changes` or `turn_journal_revert_paths`, bound to the exact
 * family paths (`?1`, JSON) and the publication-copy GLOB (`?2`): the same
 * set `journalMetadataOnlyPath` names.
 */
const INDEX_PATH = "(path IN (SELECT value FROM json_each(?1)) OR path GLOB ?2)";
/** A version recorded before #2873 with its content facts, as SQL over one JSON column. */
const legacy = (column: string) =>
  `(${column} IS NOT NULL AND json_extract(${column},'$.metadataOnly') IS NOT 1)`;
/** That version without its hash or symlink target, marked metadata-only like a new one. */
const metadataOnly = (column: string) =>
  `CASE WHEN ${legacy(column)} THEN json_set(json_remove(${column},'$.hash','$.target'),'$.metadataOnly',json('true')) ELSE ${column} END`;
const hashes = (table: string, where = "1") =>
  ["before_json", "after_json"]
    .map(
      (column) =>
        `SELECT json_extract(${column},'$.hash') AS hash FROM ${table} WHERE ${where} AND json_extract(${column},'$.hash') IS NOT NULL`,
    )
    .join(" UNION ALL ");
/** Each turn that recorded an index-family version with a hash, with that hash. */
const indexPins = ["before_json", "after_json"]
  .flatMap((column) => [
    `SELECT turn_id,json_extract(${column},'$.hash') FROM turn_journal_changes WHERE ${INDEX_PATH} AND json_extract(${column},'$.hash') IS NOT NULL`,
    `SELECT o.journal_turn_id,json_extract(p.${column},'$.hash') FROM turn_journal_revert_paths p JOIN turn_journal_revert_operations o ON o.id=p.operation_id
    WHERE ${INDEX_PATH.replaceAll("path", "p.path")} AND json_extract(p.${column},'$.hash') IS NOT NULL`,
  ])
  .join(" UNION ALL ");
/**
 * Every hash a record other than an index-family version still names once
 * those are rewritten: any path's version in history, a revert record or an
 * external memory note, and an attachment removal's retained original, which
 * its Undo restores through the removal turn's pin.
 */
const namedHashes = (
  codeReceipts: boolean,
) => `${hashes("turn_journal_changes")} UNION ALL ${hashes("turn_journal_revert_paths")} UNION ALL ${hashes("turn_journal_claude_memory")}
  ${codeReceipts ? "UNION ALL SELECT pack_hash FROM turn_journal_code_receipts" : ""}
  UNION ALL SELECT json_extract(file.value,'$.retained.hash') FROM turn_journal_storage_operations s, json_each(s.private_versions) file`;

type TurnRow = {
  session_id: string | null;
  actor: "interactive" | "voice" | "user";
  kind: "turn" | "revert";
  model: string | null;
  profile: "strict" | "governed";
  steering_inventory_missing: string;
  configuration_set: string | null;
  missing: string;
};

/** One observed change of a turn, as `observe()` classified it before admission. */
export interface ObservedChange {
  path: string;
  scope: string;
  before: JournalVersion | null;
  after: JournalVersion | null;
}

export interface ObservationRecord {
  turnId: string;
  /** The turn's last used change sequence; each recorded change takes the next. */
  sequence: number;
  at: number;
  userPolicy: boolean;
  changed: ObservedChange[];
  steeringPaths: string[];
  /** Every turn observing this window, this one included. */
  overlaps: string[];
  /** Only turns whose frozen coverage includes this path participate in its conflicts. */
  pathObservers?: Record<string, string[]>;
  /** Changes of this turn's managed worktrees, already in journal path form. */
  worktree: {
    path: string;
    scope: string;
    before: JournalVersion | null;
    after: JournalVersion | null;
  }[];
  steeringUnavailable: string[];
  /** Whether this observation took the configuration inventory; without one its empty set proves nothing brain-wide. */
  steeringInventoried?: boolean;
  unreadable: { path: string; reason?: string; kind?: string; bytes?: number | null; ms: number }[];
}

export function setup(db: Database, options: JournalStoreOptions) {
  const accounting = createJournalAccounting(db, options.dbPath, { capBytes: options.capBytes });
  // Refusing this optional migration must never prevent recovery/expiry.
  accounting.ensureObjectRefIndex();
  accounting.ensureChangePathIndex();
  let conflictsReady = false;
  try {
    conflictsReady = accounting.ensureConflictTables();
  } catch (error) {
    if (!(error instanceof JournalCapacityError || error instanceof JournalStorageUnavailable))
      throw error;
  }
  const objects = createJournalObjects(options.objectsRoot, accounting);
  const scrub = createJournalScrub(db, options.objectsRoot, accounting);
  const reservations = new Map<string, JournalObjectReservation>();
  const temporary = new Map<string, { release(): void }>();
  const pin = (turnId: string, entry: JournalVersion | null) => {
    if (entry?.hash)
      db.query("INSERT OR IGNORE INTO turn_journal_object_refs VALUES (?,?)").run(
        turnId,
        entry.hash,
      );
  };
  /**
   * Removes every present object nothing pins or reserves; what it freed.
   * Each list is read once: pins are keyed by turn, so searching them per
   * object scanned every pin for every object.
   */
  const collect = () => {
    const unused = db
      .query(
        "SELECT hash,bytes FROM turn_journal_objects WHERE state='present' AND hash NOT IN (SELECT hash FROM turn_journal_object_refs) AND hash NOT IN (SELECT hash FROM turn_journal_reservations WHERE hash IS NOT NULL)",
      )
      .all() as { hash: string; bytes: number }[];
    for (const row of unused) {
      objects.has(row.hash); // Validate type/link count; absence still needs the retry barrier.
      objects.remove(row.hash);
      db.query("DELETE FROM turn_journal_object_quarantine WHERE hash=?").run(row.hash);
      db.query("DELETE FROM turn_journal_objects WHERE hash=?").run(row.hash);
    }
    return { objects: unused.length, bytes: unused.reduce((sum, row) => sum + row.bytes, 0) };
  };
  /** Stores a configuration set once, by its hash, and returns that hash (#3257). */
  const storeConfigurationSet = (paths: Iterable<string>) => {
    const set = configurationSet(paths);
    db.query(
      "INSERT OR IGNORE INTO turn_journal_configuration_sets (hash,paths,count) VALUES (?,?,?)",
    ).run(set.hash, JSON.stringify(set.paths), set.paths.length);
    return set.hash;
  };
  const configurationPaths = (hash: string) => {
    const row = db
      .query("SELECT paths FROM turn_journal_configuration_sets WHERE hash=?")
      .get(hash) as { paths: string } | null;
    return row ? (JSON.parse(row.paths) as string[]) : undefined;
  };
  const purgeState = () =>
    (
      db.query("SELECT index_purge FROM turn_journal_allocation WHERE id=1").get() as {
        index_purge: number;
      }
    ).index_purge;
  const turnContext = (turnId: string) => {
    const row = db.query("SELECT * FROM turn_journal_turns WHERE turn_id=?").get(turnId) as TurnRow;
    const taint = sessionTaint(db, turnId, row.session_id);
    return { row, taint };
  };
  // Only operation writes consume these connection-local deltas. Receipt-only
  // operations therefore leave every active history cache untouched.
  db.exec(
    "CREATE TEMP TABLE IF NOT EXISTS journal_operation_changes (turn_id TEXT PRIMARY KEY, reset INTEGER NOT NULL)",
  );
  for (const [event, references, reset] of [
    ["INSERT", ["NEW"], 0],
    ["UPDATE", ["OLD", "NEW"], 1],
    ["DELETE", ["OLD"], 1],
  ] as const) {
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS journal_operation_${event} AFTER ${event} ON ${"journal"}.turn_journal_changes BEGIN ${references
        .map(
          (reference) =>
            `INSERT INTO journal_operation_changes VALUES (${reference}.turn_id,${reset}) ON CONFLICT(turn_id) DO UPDATE SET reset=max(reset,excluded.reset);`,
        )
        .join(" ")} END`,
    );
  }
  const runStatements = (list: JournalStatement[]) =>
    list.map((statement) => {
      if ("check" in statement) {
        if (!db.query(statement.check).get(...(statement.params ?? [])))
          throw new JournalStatementRefused(statement.refusal);
        return 0;
      }
      return db.query(statement.sql).run(...(statement.params ?? [])).changes;
    });
  return {
    ensureCodeReceiptTables: () => accounting.ensureCodeReceiptTables(),
    /** Statements in order, as one accounted transaction; the changes each made. */
    statements(list: JournalStatement[]): number[] {
      return accounting.write(() => runStatements(list));
    },
    operationStatements(list: JournalStatement[]) {
      return accounting.write(() => {
        db.exec("DELETE FROM journal_operation_changes");
        const changes = runStatements(list);
        const turns = db.query("SELECT turn_id,reset FROM journal_operation_changes").all() as {
          turn_id: string;
          reset: number;
        }[];
        return { changes, turns };
      });
    },
    bindModel(turnId: string, sessionId: string | null, model: string): boolean {
      return accounting.write(() => {
        const row = db
          .query("SELECT session_id,ended_at FROM turn_journal_turns WHERE turn_id=?")
          .get(turnId) as { session_id: string | null; ended_at: number | null } | null;
        if (!row || row.ended_at !== null || row.session_id !== sessionId) return false;
        db.query("UPDATE turn_journal_turns SET model=? WHERE turn_id=? AND ended_at IS NULL").run(
          model,
          turnId,
        );
        return true;
      });
    },
    scrubObjects() {
      return scrub.run();
    },
    collectObjects(): void {
      const indexed = accounting.ensureObjectRefIndex();
      accounting.write(collect);
      // A near-cap journal may only have room once this collection freed
      // object bytes. Retry without making that space depend on the index.
      if (!indexed) accounting.ensureObjectRefIndex();
    },
    /**
     * One step of the one-time purge of index-family bytes that releases
     * before #2873 retained (#2903), run at each open until it is done. Each
     * step is one accounted commit, so a crash leaves the previous step's
     * state and the next open resumes from it.
     *
     * The first step rewrites every recorded index-family version, in history
     * and in revert records, to the metadata-only form a new one has, without
     * its hash or symlink target, so no row names an object any more. It then
     * drops the pin each ended turn holds on an object its own index version
     * named. A hash any other record still names (`namedHashes`), at any path
     * or in any turn, keeps every pin: its object holds authoritative content
     * too. A turn that has not ended keeps its pins, since its process may
     * still be recording, and so does any other turn's pin.
     *
     * The second step collects the objects that left unreferenced, as an
     * ordinary collection does: a crash between removing a file and
     * committing leaves only an unreferenced row, which the step removes on
     * resume.
     */
    purgeIndexVersions(): IndexPurgeResult | null {
      if (purgeState() === 0) {
        const result = accounting.write(() => {
          // Under the write lock: another process opening the same journal may have run it.
          if (purgeState() !== 0) return null;
          const family = JSON.stringify(INDEX_FAMILY_PATHS);
          db.exec(
            "CREATE TEMP TABLE IF NOT EXISTS journal_index_purge (turn_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (turn_id, hash)) WITHOUT ROWID",
          );
          db.exec("DELETE FROM temp.journal_index_purge");
          db.query(`INSERT OR IGNORE INTO temp.journal_index_purge ${indexPins}`).run(
            family,
            INDEX_PUBLICATION_COPY,
          );
          let versions = 0;
          for (const table of ["turn_journal_changes", "turn_journal_revert_paths"]) {
            db.query(`UPDATE ${table} SET before_json=${metadataOnly("before_json")},after_json=${metadataOnly("after_json")}
              WHERE ${INDEX_PATH} AND (${legacy("before_json")} OR ${legacy("after_json")})`).run(
              family,
              INDEX_PUBLICATION_COPY,
            );
            // Bun 1.4.2's run().changes includes the accounting triggers' writes.
            // SQLite changes() counts only the index-version rows just updated.
            versions += (db.query("SELECT changes() AS n").get() as { n: number }).n;
          }
          // Index versions name no hash any more: whatever still does is another record's content.
          db.exec(
            `DELETE FROM temp.journal_index_purge WHERE hash IN (${namedHashes(codeReceiptTablesExist(db))})`,
          );
          // Only the pin of the turn that recorded the index version: a pin
          // any other turn holds, for whatever reason, keeps its object.
          const pins = db
            .query(`DELETE FROM turn_journal_object_refs WHERE (turn_id,hash) IN (SELECT turn_id,hash FROM temp.journal_index_purge)
            AND EXISTS (SELECT 1 FROM turn_journal_turns t WHERE t.turn_id=turn_journal_object_refs.turn_id AND t.ended_at IS NOT NULL)`)
            .run().changes;
          db.exec("DROP TABLE temp.journal_index_purge");
          db.query("UPDATE turn_journal_allocation SET index_purge=? WHERE id=1").run(pins ? 1 : 2);
          return { step: "versions" as const, versions, pins, objects: 0, bytes: 0 };
        });
        if (result) return result;
      }
      if (purgeState() !== 1) return null;
      // Removing an object row checks the pins' foreign key, which also
      // scans every pin per object. This commit removes only objects it found
      // unpinned under the same write lock, so it runs without enforcement,
      // a connection setting that changes only outside a transaction.
      const enforced = (db.query("PRAGMA foreign_keys").get() as { foreign_keys: number })
        .foreign_keys;
      db.exec("PRAGMA foreign_keys = OFF");
      try {
        return accounting.write(() => {
          if (purgeState() !== 1) return null;
          const freed = collect();
          db.query("UPDATE turn_journal_allocation SET index_purge=2 WHERE id=1").run();
          return { step: "objects" as const, versions: 0, pins: 0, ...freed };
        });
      } finally {
        db.exec(`PRAGMA foreign_keys = ${enforced ? "ON" : "OFF"}`);
      }
    },
    /**
     * One step of moving per-turn configuration arrays recorded before #3257
     * into stored sets, run at each open until none is left. Each step is one
     * accounted commit of at most `limit` turns; returns how many it moved.
     * A legacy empty array stays as it is: it reads as "no set recorded".
     */
    migrateConfigurationSets(limit = 500): number {
      return accounting.write(() => {
        const rows = db
          .query(
            "SELECT turn_id,steering_inventory_missing FROM turn_journal_turns WHERE steering_inventory_missing!='[]' LIMIT ?",
          )
          .all(limit) as { turn_id: string; steering_inventory_missing: string }[];
        // A nonempty legacy array proves an inventory was taken.
        for (const row of rows)
          db.query(
            "UPDATE turn_journal_turns SET configuration_set=?,steering_inventory_missing='[]',configuration_inventoried=1 WHERE turn_id=?",
          ).run(
            storeConfigurationSet(JSON.parse(row.steering_inventory_missing) as string[]),
            row.turn_id,
          );
        return rows.length;
      });
    },
    /** The changes of one turn's observation window; the turn's last sequence after them. */
    recordObservation(record: ObservationRecord): number {
      const { turnId, at } = record;
      const steering = new Set(record.steeringPaths);
      let sequence = record.sequence;
      if (!conflictsReady) {
        conflictsReady = accounting.ensureConflictTables();
        if (!conflictsReady) throw new JournalCapacityError();
      }
      accounting.write(() => {
        const { row: metadata, taint } = turnContext(turnId);
        for (const item of record.changed) {
          sequence++;
          const approvedPolicy =
            record.userPolicy && item.path === "context/policies/governance.md";
          const classification = approvedPolicy
            ? "policy"
            : steering.has(item.path)
              ? "steering"
              : "content";
          const actor = approvedPolicy || metadata.kind === "revert" ? "user" : "agent";
          const restricted = classification === "steering" && actor === "agent" && taint !== null;
          const source = restricted && taint!.eventId > 0 ? taint!.eventId : null;
          const overlappingTurnIds = (record.pathObservers?.[item.path] ?? record.overlaps).filter(
            (id) => id !== turnId,
          );
          db.query(
            "INSERT INTO turn_journal_changes (turn_id,sequence,path,scope,before_json,after_json,class,actor,overlaps,taint_source_event_id,effective_taint) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          ).run(
            turnId,
            sequence,
            item.path,
            item.scope,
            item.before ? JSON.stringify(item.before) : null,
            item.after ? JSON.stringify(item.after) : null,
            classification,
            actor,
            JSON.stringify(overlappingTurnIds),
            source,
            restricted ? 1 : 0,
          );
          if (classification === "steering")
            recordGovernanceEvent(db, {
              kind: "steering_change",
              sessionId: metadata.session_id,
              turnId,
              actor: actor === "user" ? "user" : metadata.actor,
              model: metadata.model,
              profile: metadata.profile,
              at,
              dedupeKey: `${turnId}:${sequence}`,
              payload: {
                path: item.path,
                sequence,
                beforeHash: item.before?.hash ?? null,
                afterHash: item.after?.hash ?? null,
                taintSourceEventId: source,
                overlappingTurnIds,
                ...(restricted ? { tainted: true } : {}),
              },
            });
          pin(turnId, item.before);
          pin(turnId, item.after);
          // The owner's own first baseline marks rows produced by this
          // relation-backed writer. Earlier legacy rows keep their stored
          // conflict lists, including empty lists, when this turn continues.
          db.query(
            "INSERT OR IGNORE INTO turn_journal_path_peers (turn_id,path,peer_id,first_sequence,after_json) VALUES (?,?,?,?,?)",
          ).run(
            turnId,
            item.path,
            turnId,
            sequence,
            item.after ? JSON.stringify(item.after) : "null",
          );
          // Solo writes need no history lookup. One peer baseline detects a
          // conflict; one per-path boundary serves all subsequent versions.
          for (const other of overlappingTurnIds) {
            const after = item.after ? JSON.stringify(item.after) : "null";
            db.query(
              "INSERT OR IGNORE INTO turn_journal_path_peers (turn_id,path,peer_id,first_sequence,after_json) VALUES (?,?,?,?,?)",
            ).run(turnId, item.path, other, sequence, after);
            const first = db
              .query(
                "SELECT first_sequence,after_json FROM turn_journal_path_peers WHERE turn_id=? AND path=? AND peer_id=?",
              )
              .get(turnId, item.path, other) as { first_sequence: number; after_json: string };
            if (first.after_json !== after)
              db.query(`INSERT INTO turn_journal_path_conflicts (turn_id,path,first_sequence) VALUES (?,?,?)
              ON CONFLICT(turn_id,path) DO UPDATE SET first_sequence=min(first_sequence,excluded.first_sequence)`).run(
                turnId,
                item.path,
                first.first_sequence,
              );
          }
        }
        // Intentional worktree edits are editable workspace content of their holding turn only.
        for (const change of record.worktree) {
          sequence++;
          db.query(
            "INSERT INTO turn_journal_changes (turn_id,sequence,path,scope,before_json,after_json,class,actor,overlaps,taint_source_event_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
          ).run(
            turnId,
            sequence,
            change.path,
            change.scope,
            change.before ? JSON.stringify(change.before) : null,
            change.after ? JSON.stringify(change.after) : null,
            "content",
            metadata.kind === "revert" ? "user" : "agent",
            "[]",
            null,
          );
          pin(turnId, change.before);
          pin(turnId, change.after);
        }
        // Every observation records the turn's set, the empty one included,
        // and the set accumulates across the turn's observations.
        const recorded = recordedConfigurationSet(metadata, configurationPaths).paths;
        db.query(
          "UPDATE turn_journal_turns SET configuration_set=?,steering_inventory_missing='[]',configuration_inventoried=max(configuration_inventoried,?) WHERE turn_id=?",
        ).run(
          storeConfigurationSet([...recorded, ...record.steeringUnavailable]),
          record.steeringInventoried ? 1 : 0,
          turnId,
        );
        if (record.unreadable.length) {
          const missing = new Map<string, object>(
            (JSON.parse(metadata.missing) as { path: string; reason: string }[]).map((item) => [
              item.path,
              item,
            ]),
          );
          for (const item of record.unreadable) {
            const { ms, ...known } = item;
            missing.set(item.path, known);
            if (item.reason === "retained_object_corrupt") continue; // Quarantine already owns the durable cause.
            const signature =
              `journal_reader:${item.kind ?? "unknown"}:${item.bytes ?? "unknown"}:${item.path}`.slice(
                0,
                1000,
              );
            recordGovernanceEvent(db, {
              kind: "roadblock",
              sessionId: metadata.session_id,
              turnId,
              actor: metadata.actor,
              model: metadata.model,
              profile: metadata.profile,
              at,
              dedupeKey: `journal-reader:${turnId}:${item.path}`,
              payload: {
                category: "permission_denied",
                family: "journal_reader",
                signature,
                failures: [{ toolCallId: null, signature, category: "permission_denied" }],
                resolution: null,
                remedy: "capability",
                waste: { tokens: null, costUsd: null, ms },
                eventIds: [],
              },
            });
          }
          db.query("UPDATE turn_journal_turns SET state='partial',missing=? WHERE turn_id=?").run(
            JSON.stringify([...missing.values()]),
            turnId,
          );
        }
      });
      return sequence;
    },
    /** A saved or recovered native memory note, as one steering change at `sequence`. */
    recordClaudeMemory(
      turnId: string,
      sequence: number,
      path: string,
      target: { directory: string; device: string; inode: string; note: string },
      before: JournalVersion | null,
      after: JournalVersion | null,
      at: number,
    ): void {
      accounting.write(() => {
        const { row: metadata, taint: found } = turnContext(turnId);
        const actor = metadata.actor === "user" ? "user" : "agent";
        const taint = actor === "agent" ? found : null;
        const source = taint && taint.eventId > 0 ? taint.eventId : null;
        db.query(
          "INSERT INTO turn_journal_changes (turn_id,sequence,path,scope,before_json,after_json,class,actor,overlaps,taint_source_event_id,effective_taint) VALUES (?,?,?,?,?,?,'steering',?,'[]',?,?)",
        ).run(
          turnId,
          sequence,
          path,
          "claude_memory",
          before ? JSON.stringify(before) : null,
          after ? JSON.stringify(after) : null,
          actor,
          source,
          taint ? 1 : 0,
        );
        db.query(
          "INSERT OR REPLACE INTO turn_journal_claude_memory VALUES (?,?,?,?,?,?,?,?,?)",
        ).run(
          turnId,
          path,
          target.directory,
          target.device,
          target.inode,
          target.note,
          before ? JSON.stringify(before) : null,
          after ? JSON.stringify(after) : null,
          "saved",
        );
        pin(turnId, before);
        pin(turnId, after);
        recordGovernanceEvent(db, {
          kind: "steering_change",
          sessionId: metadata.session_id,
          turnId,
          actor: metadata.actor,
          model: metadata.model,
          profile: metadata.profile,
          at,
          dedupeKey: `${turnId}:${sequence}`,
          payload: {
            path,
            sequence,
            beforeHash: before?.hash ?? null,
            afterHash: after?.hash ?? null,
            taintSourceEventId: source,
            overlappingTurnIds: [],
            ...(taint ? { tainted: true } : {}),
          },
        });
      });
    },
    /** False when the turn has no record to mark. */
    markMemoryUnconfirmed(turnId: string, path: string): boolean {
      return accounting.write(() => {
        const row = db
          .query("SELECT missing FROM turn_journal_turns WHERE turn_id=?")
          .get(turnId) as { missing: string } | null;
        if (!row) return false;
        const missing = (JSON.parse(row.missing) as { path: string; reason: string }[]).filter(
          (item) => item.path !== path,
        );
        missing.push({ path, reason: "memory_persistence_unconfirmed" });
        db.query("UPDATE turn_journal_turns SET state='partial',missing=? WHERE turn_id=?").run(
          JSON.stringify(missing),
          turnId,
        );
        return true;
      });
    },
    reserveBatch(
      entries: { bytes: number; hash: string; turnIds?: readonly string[] }[],
    ): (string | null)[] {
      return accounting.reserveBatch(entries);
    },
    finishBatch(
      entries: { id: string; hash: string; bytes: number; turnIds?: readonly string[] }[],
      turnIds: string[],
    ): void {
      accounting.finishBatch(entries, turnIds);
    },
    cancelBatchReservation(id: string): void {
      accounting.cancelBatchReservation(id, objects);
    },
    reserve(bytes: number, hash: string): string {
      // This ledger commits on this connection: its reservation is synchronous.
      const reservation = accounting.reserve(bytes, hash) as JournalObjectReservation;
      reservations.set(reservation.id!, reservation);
      return reservation.id!;
    },
    finishReservation(id: string, hash: string, bytes: number, duplicate: boolean): void {
      const reservation = reservations.get(id);
      if (!reservation) throw new JournalStorageUnavailable("the content reservation is unknown");
      reservation.finish(hash, bytes, duplicate);
      reservations.delete(id);
    },
    cancelReservation(id: string): void {
      const reservation = reservations.get(id);
      if (!reservation) throw new JournalStorageUnavailable("the content reservation is unknown");
      reservation.cancel();
      reservations.delete(id);
    },
    reserveTemporary(bytes: number): string {
      const reservation = accounting.reserveTemporary(bytes);
      temporary.set(reservation.id, reservation);
      return reservation.id;
    },
    releaseTemporary(id: string): void {
      temporary.get(id)?.release();
      temporary.delete(id);
    },
    /** A read lease; with `ownerTurnId`, only while that ended turn still owns the object. */
    openRead(hash: string, ownerTurnId?: string): string {
      return accounting.openRead(
        hash,
        ownerTurnId === undefined
          ? undefined
          : () => {
              if (
                !db
                  .query(
                    "SELECT 1 FROM turn_journal_object_refs r JOIN turn_journal_turns t ON t.turn_id=r.turn_id WHERE r.turn_id=? AND r.hash=? AND t.state IN ('complete','partial') AND t.ended_at IS NOT NULL",
                  )
                  .get(ownerTurnId, hash)
              )
                throw new JournalStorageUnavailable(
                  "original retention ownership expired before admission",
                );
            },
      );
    },
    releaseRead(id: string): void {
      accounting.releaseRead(id);
    },
    recover(): JournalRecoveryStatus {
      return accounting.recover(objects);
    },
    usage(): number {
      return accounting.usage();
    },
    close(): void {
      scrub.close();
      objects.close();
    },
  };
}
