import { Database } from "bun:sqlite";
import { decideGoogleCall } from "../src/google/decision.js";
import { resolveGooglePolicy } from "../src/google/policy.js";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  existsSync,
  renameSync,
} from "node:fs";
import { resolve } from "node:path";
import { openGoogleLedger } from "../src/google/ledger.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function scratch() {
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-common-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test("Google ledger persists scoped approvals and revokes across connections", () => {
  const path = resolve(scratch(), "approvals.db"),
    first = openGoogleLedger(path),
    second = openGoogleLedger(path);
  cleanups.push(
    () => first.close(),
    () => second.close(),
  );
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  first.remember(scope, "gmail.modify", ["archive"], 1);
  expect(second.approvals(scope)).toMatchObject([
    { ...scope, operation: "gmail.modify", entity: "archive", approved_at: 1 },
  ]);
  for (const field of ["brain_id", "principal_id", "account_identity"])
    expect(second.approvals({ ...scope, [field]: "aeaea" }), "GOOGLE_LEDGER_SCOPE").toHaveLength(0);
  const id = first.list("ithaca")[0]!.id;
  expect(second.revoke("ithaca", id, "penelope")).toBe(false);
  expect(second.revoke("ithaca", id, "odysseus")).toBe(true);
  expect(first.approvals(scope), "GOOGLE_LEDGER_REVOKED").toHaveLength(0);
});

test("Google ledger deletion and replacement never retain old authority", () => {
  const root = scratch(),
    path = resolve(root, "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  expect(ledger.approvals(scope)).toHaveLength(1);
  rmSync(path);
  expect(ledger.approvals(scope), "GOOGLE_DELETED_LEDGER_EMPTY").toEqual([]);
  expect(existsSync(path)).toBe(false);
  ledger.remember(scope, "gmail.modify", ["label:STARRED"], 2);
  const replacement = resolve(root, "replacement.sqlite"),
    other = openGoogleLedger(replacement);
  other.remember(scope, "gmail.modify", ["label:IMPORTANT"], 3);
  other.close();
  renameSync(replacement, path);
  expect(
    ledger.approvals(scope).map((r) => r.entity),
    "GOOGLE_REPLACED_LEDGER_CURRENT",
  ).toEqual(["label:IMPORTANT"]);
});
test("Google v1 ledger upgrades on remember without losing approvals", () => {
  const path = resolve(scratch(), "ledger.sqlite");
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  const old = new Database(path);
  try {
    old.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO meta VALUES('schema_version','1');
      CREATE TABLE remembered_approvals(id TEXT PRIMARY KEY,principal_id TEXT,brain_id TEXT,account_identity TEXT,
        operation TEXT,entity TEXT,approved_at INTEGER,UNIQUE(principal_id,brain_id,account_identity,operation,entity));
      INSERT INTO remembered_approvals VALUES('kept','odysseus','ithaca','odysseus@example.com','gmail.modify','archive',1);`);
  } finally {
    old.close();
  }
  chmodSync(path, 0o600);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.remember(scope, "gmail.modify", ["label:STARRED"], 2);
  expect(ledger.approvals(scope), "GOOGLE_V1_LEDGER_APPROVALS_KEPT").toEqual(
    expect.arrayContaining([
      { id: "kept", ...scope, operation: "gmail.modify", entity: "archive", approved_at: 1 },
      {
        id: expect.any(String),
        ...scope,
        operation: "gmail.modify",
        entity: "label:STARRED",
        approved_at: 2,
      },
    ]),
  );
  const db = new Database(path, { readonly: true });
  try {
    expect(
      db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(),
      "GOOGLE_V1_LEDGER_NEW_TABLES",
    ).toEqual([
      { name: "meta" },
      { name: "remembered_approvals" },
      { name: "sent_digests" },
      { name: "standalone_inverses" },
    ]);
    expect(db.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({
      value: "1",
    });
  } finally {
    db.close();
  }
});

test("Google ledger refuses incompatible schema versions", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.remember(
    { brain_id: "ithaca", principal_id: "odysseus", account_identity: "odysseus@example.com" },
    "gmail.modify",
    ["archive"],
    1,
  );
  const db = new Database(path);
  db.query("UPDATE meta SET value='999' WHERE key='schema_version'").run();
  db.close();
  expect(() => ledger.list("ithaca"), "GOOGLE_LEDGER_SCHEMA_GATE").toThrow("schema version");
});
test("Google decision independently ignores remembered grants under taint", () => {
  const decision = decideGoogleCall(
    resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] }),
    {
      operation: "gmail.modify",
      input: { message_ids: ["19a0c3d2e4f50601"], remove_label_ids: ["INBOX"] },
    },
    {
      principal: "owner",
      posture: "voice",
      tainted: true,
      routing: "allowed",
      turn_reversible_items: 0,
      remembered_approvals: [{ operation: "gmail.modify", entity: "archive" }],
    },
  );
  expect(decision, "GOOGLE_DECISION_TAINT_GUARD").toMatchObject({
    outcome: "refused",
    error: { reason: "voice_posture" },
  });
});

test("Google missing ledger reads do not create state", () => {
  const path = resolve(scratch(), "absent/ledger.sqlite"),
    ledger = openGoogleLedger(path);
  expect(ledger.list("ithaca")).toEqual([]);
  expect(existsSync(path), "GOOGLE_READ_NEVER_CREATES").toBe(false);
  ledger.close();
});

test("Google ledger persists in a 0755 directory and refuses writable parents", () => {
  const root = scratch(),
    path = resolve(root, "ledger.sqlite");
  chmodSync(root, 0o755);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  expect(
    () => ledger.remember(scope, "gmail.modify", ["archive"], 1),
    "GOOGLE_LEDGER_0755_PERSISTENCE",
  ).not.toThrow();
  expect(ledger.approvals(scope), "GOOGLE_LEDGER_0755_PERSISTENCE").toHaveLength(1);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  chmodSync(root, 0o775);
  expect(() => ledger.approvals(scope), "GOOGLE_LEDGER_WRITABLE_PARENT").toThrow(
    "not writable by others",
  );
});

test("Google send digest is durable, account scoped and atomically reserved", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    first = openGoogleLedger(path),
    second = openGoogleLedger(path),
    digest = "a".repeat(64);
  cleanups.push(
    () => first.close(),
    () => second.close(),
  );
  expect(first.sentDigest("odysseus@example.com", digest)).toBeNull();
  expect(
    first.reserveSentDigest("odysseus@example.com", digest, 1),
    "DIGEST_FIRST_RESERVATION",
  ).toBe(true);
  expect(
    second.reserveSentDigest("odysseus@example.com", digest, 2),
    "DIGEST_ATOMIC_DUPLICATE",
  ).toBe(false);
  expect(second.sentDigest("odysseus@example.com", digest), "DIGEST_PENDING_DURABLE").toBe(
    "pending",
  );
  expect(second.sentDigest("penelope@example.com", digest), "DIGEST_ACCOUNT_SCOPE").toBeNull();
  second.confirmSentDigest("odysseus@example.com", digest);
  expect(first.sentDigest("odysseus@example.com", digest), "DIGEST_CONFIRMED_DURABLE").toBe("sent");
  expect(first.reserveSentDigest("odysseus@example.com", digest, 3), "DIGEST_SENT_NO_REPLAY").toBe(
    false,
  );
  expect(
    () => first.confirmSentDigest("penelope@example.com", digest),
    "DIGEST_CONFIRM_REQUIRES_PENDING",
  ).toThrow();
  const absent = openGoogleLedger(resolve(scratch(), "missing.sqlite"));
  try {
    expect(
      () => absent.confirmSentDigest("odysseus@example.com", digest),
      "DIGEST_CONFIRM_REQUIRES_STORE",
    ).toThrow();
  } finally {
    absent.close();
  }
});

test("Google send digest unreadable state refuses without blocking unrelated approvals", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "b".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  const db = new Database(path);
  try {
    db.exec("PRAGMA ignore_check_constraints=ON");
    db.query("UPDATE sent_digests SET state='unknown-corrupt'").run();
  } finally {
    db.close();
  }
  expect(
    () => ledger.sentDigest("odysseus@example.com", digest),
    "DIGEST_CORRUPT_FAIL_CLOSED",
  ).toThrow("Unreadable");
  expect(
    ledger.sentDigest("penelope@example.com", digest),
    "DIGEST_CORRUPT_OTHER_ACCOUNT",
  ).toBeNull();
  expect(ledger.list("ithaca")).toEqual([]);
});

test("Google send digest retry clears its cause atomically across connections", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "c".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  ledger.failSentDigest("odysseus@example.com", digest, "mcp/not_dispatched");
  expect(ledger.sentDigest("odysseus@example.com", digest)).toBeNull();
  expect(
    ledger.reserveSentDigest("odysseus@example.com", digest, 3),
    "DIGEST_FAILED_REACQUIRED",
  ).toBe(true);
  const second = openGoogleLedger(path);
  try {
    expect(second.reserveSentDigest("odysseus@example.com", digest, 4), "DIGEST_RETRY_ATOMIC").toBe(
      false,
    );
  } finally {
    second.close();
  }
  ledger.failSentDigest("odysseus@example.com", digest, "outcome_unknown/error");
  expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_GENERIC_UNKNOWN_RETAINED").toBe(
    "pending",
  );
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 5)).toBe(false);
  ledger.confirmSentDigest("odysseus@example.com", digest);
  expect(ledger.sentDigest("odysseus@example.com", digest)).toBe("sent");
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 6)).toBe(false);
});

// Exit 2 is gog's usage class, but a Go panic after the request also exits 2.
test("Google send digest failed with exit 2 stays pending", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "d".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  ledger.failSentDigest("odysseus@example.com", digest, "transport_incompatible/usage");
  expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_USAGE_RETAINED").toBe(
    "pending",
  );
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 2)).toBe(false);
});

test("Google ledger made before sends still reads approvals without a sent_digests table", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  const db = new Database(path);
  try {
    db.exec("DROP TABLE sent_digests");
  } finally {
    db.close();
  }
  expect(ledger.approvals(scope), "PRE_SEND_APPROVALS_READABLE").toMatchObject([
    { ...scope, operation: "gmail.modify", entity: "archive" },
  ]);
  expect(ledger.sentDigest(scope.account_identity, "a".repeat(64))).toBeNull();
  expect(ledger.reserveSentDigest(scope.account_identity, "a".repeat(64), 2)).toBe(true);
  expect(ledger.approvals(scope)).toHaveLength(1);
});

// Re-derived for the MCP transport (#4657): only its proof that nothing was dispatched releases. The retired
// process transport's pre-request pairs no longer do, so a row that carries one stays pending.
for (const cause of [
  "transport_incompatible/spawn_failed",
  "unavailable/config",
  "unavailable/credential",
  "outcome_unknown/connection",
  "mcp/dispatched",
])
  test(`Google send digest pending with ${cause} is never released`, () => {
    const path = resolve(scratch(), "ledger.sqlite"),
      ledger = openGoogleLedger(path),
      digest = "e".repeat(64);
    cleanups.push(() => ledger.close());
    ledger.reserveSentDigest("odysseus@example.com", digest, 1);
    ledger.failSentDigest("odysseus@example.com", digest, cause);
    expect(
      [
        ledger.sentDigest("odysseus@example.com", digest),
        ledger.reserveSentDigest("odysseus@example.com", digest, 2),
      ],
      `DIGEST_ONLY_MCP_PROOF_RELEASES ${cause}`,
    ).toEqual(["pending", false]);
  });

for (const reason of ["spawn_failed", "usage", "config"])
  test(`Google unknown send cannot release on a colliding ${reason} reason`, () => {
    const path = resolve(scratch(), "ledger.sqlite"),
      ledger = openGoogleLedger(path),
      digest = "d".repeat(64);
    cleanups.push(() => ledger.close());
    ledger.reserveSentDigest("odysseus@example.com", digest, 1);
    ledger.failSentDigest("odysseus@example.com", digest, `outcome_unknown/${reason}`);
    expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_UNKNOWN_CODE_RETAINED").toBe(
      "pending",
    );
    expect(ledger.reserveSentDigest("odysseus@example.com", digest, 2)).toBe(false);
  });

test("Google ledger records a standalone modify's changes in call order and settles every interrupted one to exactly those, a draft create too (#5520, #5577)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  // A ledger that never held a standalone write has nothing to settle, and settling creates nothing.
  expect(
    [ledger.settleInterruptedStandalone(), existsSync(path)],
    "STANDALONE_SETTLE_NO_LEDGER",
  ).toEqual([{ settled: 0, unreadable: [] }, false]);
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  const old = new Database(path);
  try {
    old.exec("DROP TABLE standalone_inverses");
  } finally {
    old.close();
  }
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLE_PRE_STANDALONE_LEDGER").toEqual({
    settled: 0,
    unreadable: [],
  });
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const prepare = (id: string, operation: "gmail.modify" | "gmail.draft.save" = "gmail.modify") =>
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation,
      inverse:
        operation === "gmail.modify"
          ? { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) }
          : { kind: "gmail.draft.delete", created_by_brain_kit: true },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  prepare("interrupted");
  prepare("untouched");
  prepare("draft", "gmail.draft.save");
  prepare("thrown");
  prepare("whole");
  expect(
    () => ledger.recordStandaloneChange("interrupted", "loom"),
    "STANDALONE_RECORD_ONLY_NEXT",
  ).toThrow("A modify records only its next planned message as changed");
  ledger.recordStandaloneChange("interrupted", "hall");
  ledger.recordStandaloneChange("interrupted", "loom");
  expect(
    () => ledger.recordStandaloneChange("draft", "hall"),
    "STANDALONE_RECORD_MODIFY_ONLY",
  ).toThrow("Only a prepared, live modify inverse records a change");
  ledger.recordStandaloneChange("thrown", "hall");
  ledger.settleStandalone("thrown", "unknown");
  for (const id of ["hall", "loom", "swine"]) ledger.recordStandaloneChange("whole", id);
  ledger.settleStandalone("whole", "confirmed");
  // "thrown" already settled unknown in its own run; "interrupted" and "untouched", whose first call may have run, are left prepared,
  // and so is "draft", a create whose id Google may have answered with (#5577).
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLED_COUNT").toEqual({
    settled: 3,
    unreadable: [],
  });
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLE_IDEMPOTENT").toEqual({
    settled: 0,
    unreadable: [],
  });
  const db = new Database(path, { readonly: true });
  try {
    const rows = (
      db.query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY id").all() as {
        id: string;
        state: string;
        inverse_json: string;
      }[]
    ).map((row) => [row.id, row.state, JSON.parse(row.inverse_json)]);
    expect(rows, "STANDALONE_SETTLED_TO_RECORDED").toEqual([
      ["draft", "unknown", { kind: "gmail.draft.delete", created_by_brain_kit: true }],
      [
        "interrupted",
        "unknown",
        {
          kind: "gmail.modify",
          changes: [undo("hall"), undo("loom")],
          unknown_message_ids: ["swine"],
        },
      ],
      [
        "thrown",
        "unknown",
        { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom", "swine"] },
      ],
      [
        "untouched",
        "unknown",
        { kind: "gmail.modify", changes: [], unknown_message_ids: ["hall", "loom", "swine"] },
      ],
      [
        "whole",
        "confirmed",
        { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) },
      ],
    ]);
  } finally {
    db.close();
  }
  expect(
    () => ledger.recordStandaloneChange("interrupted", "swine"),
    "STANDALONE_SETTLED_RECORDS_NOTHING",
  ).toThrow("Only a prepared, live modify inverse records a change");
});

test("Google ledger settles an interrupted write with an unreadable record unknown as stored, names it, and settles the others (#5592)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  ledger.prepareStandalone({
    id: "interrupted",
    brain_id: "ithaca",
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
    precondition: {},
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  ledger.recordStandaloneChange("interrupted", "hall");
  // One record that is not JSON, one that is not a modify's shape, and a draft create's that is not JSON either.
  const corrupt = '{"kind":"gmail.modify","changes":[',
    misshapen = JSON.stringify({ kind: "gmail.modify", changes: "hall" }),
    draft = '{"kind":"gmail.draft.delete"';
  const db = new Database(path);
  try {
    for (const [id, operation, json] of [
      ["corrupt", "gmail.modify", corrupt],
      ["misshapen", "gmail.modify", misshapen],
      ["draft", "gmail.draft.save", draft],
    ])
      db.query(
        "INSERT INTO standalone_inverses VALUES(?,'ithaca','odysseus@example.com',?,'prepared',?,'{}',?,?)",
      ).run(id, operation, json, Date.now(), Date.now() + 60_000);
  } finally {
    db.close();
  }
  // One unreadable record never stops the settlement: a throw here is the failure this asserts against.
  const settled = (() => {
    try {
      return ledger.settleInterruptedStandalone();
    } catch (cause) {
      return String(cause);
    }
  })();
  expect(
    typeof settled === "string" ? settled : [settled.settled, [...settled.unreadable].sort()],
    "STANDALONE_UNREADABLE_NAMED",
  ).toEqual([4, ["corrupt", "draft", "misshapen"]]);
  const read = new Database(path, { readonly: true });
  try {
    expect(
      read.query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY id").all(),
      "STANDALONE_UNREADABLE_KEPT_AS_STORED",
    ).toEqual([
      { id: "corrupt", state: "unknown", inverse_json: corrupt },
      { id: "draft", state: "unknown", inverse_json: draft },
      {
        id: "interrupted",
        state: "unknown",
        inverse_json: JSON.stringify({
          kind: "gmail.modify",
          changes: [undo("hall")],
          unknown_message_ids: ["loom"],
        }),
      },
      { id: "misshapen", state: "unknown", inverse_json: misshapen },
    ]);
  } finally {
    read.close();
  }
});

test("Google ledger keeps an unknown standalone inverse past its expiry, with its recorded changes, and removes the settled ones (#5577)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const prepare = (id: string, at = Date.now()) =>
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
      precondition: {},
      created_at: at,
      expires_at: at + 60_000,
    });
  // A write that died after its first call, and one that confirmed.
  prepare("orphan");
  prepare("settled");
  ledger.recordStandaloneChange("orphan", "hall");
  ledger.settleStandalone("settled", "confirmed");
  // Both outlive their seven days before the next write.
  const day = 86_400_000,
    now = Date.now();
  const aged = new Database(path);
  try {
    aged
      .query("UPDATE standalone_inverses SET created_at=?, expires_at=?")
      .run(now - 8 * day, now - day);
  } finally {
    aged.close();
  }
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_EXPIRED_ORPHAN_SETTLED").toEqual({
    settled: 1,
    unreadable: [],
  });
  // The next write's preparation removes expired inverses: only the record that a change may have happened stays.
  prepare("next", now);
  const db = new Database(path, { readonly: true });
  try {
    expect(
      (
        db
          .query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY created_at")
          .all() as { id: string; state: string; inverse_json: string }[]
      ).map((row) => [row.id, row.state, JSON.parse(row.inverse_json)]),
      "STANDALONE_EXPIRY_KEEPS_UNKNOWN",
    ).toEqual([
      [
        "orphan",
        "unknown",
        { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom"] },
      ],
      ["next", "prepared", { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) }],
    ]);
  } finally {
    db.close();
  }
});

test("Google ledger refuses to settle a standalone write as confirmed or unknown once its store is gone, and withdraws without one", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  for (const id of ["confirmed", "unknown"])
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: [undo("hall")] },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  // A store that went missing after the write dispatched: its undo record is lost, and settling must say so.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  const outcomes = (["confirmed", "unknown", "withdrawn"] as const).map((state) => {
    try {
      ledger.settleStandalone(state, state);
      return "settled";
    } catch (error) {
      return (error as Error).message;
    }
  });
  expect(outcomes, "STANDALONE_SETTLE_MISSING_STORE_THROWS").toEqual([
    "Standalone inverse store is missing",
    "Standalone inverse store is missing",
    "settled",
  ]);
  expect(existsSync(path), "STANDALONE_SETTLE_CREATES_NOTHING").toBe(false);
});
