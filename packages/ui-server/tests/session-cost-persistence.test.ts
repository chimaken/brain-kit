import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { createSessionCatalog } from "../src/ws/session-catalog";

describe("session cost persistence", () => {
  let db: Database, root: string;

  // A private directory per test: no fixed path another run or file can share.
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "odysseus-session-cost-"));
    db = createUiDb(join(root, "ui.db"));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function upsertSession(id: string, title: string, costUsd: number, numTurns: number) {
    createSessionCatalog(() => db).persistSession(
      {
        type: "result",
        sessionId: id,
        costUsd,
        numTurns,
        durationMs: 1,
        isError: false,
        outcome: "success",
      },
      title,
      "fixture-profile",
      "fixture-backend",
    );
  }

  test("inserts new session on first result", () => {
    upsertSession("s1", "Hello brain", 0.05, 3);

    const row = db.query("SELECT * FROM sessions WHERE id = 's1'").get() as any;
    expect(row).not.toBeNull();
    expect(row.title).toBe("Hello brain");
    expect(row.total_cost_usd).toBeCloseTo(0.05);
    expect(row.num_turns).toBe(3);
  });

  test("accumulates cost on subsequent results", () => {
    upsertSession("s1", "First query", 0.03, 2);
    upsertSession("s1", "Second query", 0.07, 1);

    const row = db.query("SELECT * FROM sessions WHERE id = 's1'").get() as any;
    expect(row.total_cost_usd).toBeCloseTo(0.1);
    expect(row.num_turns).toBe(3);
  });

  test("updates last_active_at on each result", () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_000);
    try {
      upsertSession("s1", "Query", 0.01, 1);
      expect(
        (db.query("SELECT last_active_at FROM sessions WHERE id = 's1'").get() as any)
          .last_active_at,
      ).toBe(1_000);
      clock.mockReturnValue(2_000);
      upsertSession("s1", "Query 2", 0.01, 1);
      expect(
        (db.query("SELECT last_active_at FROM sessions WHERE id = 's1'").get() as any)
          .last_active_at,
      ).toBe(2_000);
    } finally {
      clock.mockRestore();
    }
  });

  test("preserves original title (does not overwrite)", () => {
    upsertSession("s1", "Original question", 0.01, 1);
    upsertSession("s1", "Follow-up question", 0.02, 1);

    const row = db.query("SELECT title FROM sessions WHERE id = 's1'").get() as any;
    // ON CONFLICT DO UPDATE doesn't update title, so original is preserved
    expect(row.title).toBe("Original question");
  });

  test("handles zero-cost results", () => {
    upsertSession("s1", "Free query", 0, 0);
    const row = db.query("SELECT * FROM sessions WHERE id = 's1'").get() as any;
    expect(row.total_cost_usd).toBe(0);
    expect(row.num_turns).toBe(0);
  });

  test("multiple sessions tracked independently", () => {
    upsertSession("s1", "Session 1", 0.05, 2);
    upsertSession("s2", "Session 2", 0.1, 3);

    const r1 = db.query("SELECT total_cost_usd FROM sessions WHERE id = 's1'").get() as any;
    const r2 = db.query("SELECT total_cost_usd FROM sessions WHERE id = 's2'").get() as any;
    expect(r1.total_cost_usd).toBeCloseTo(0.05);
    expect(r2.total_cost_usd).toBeCloseTo(0.1);
  });

  test("owned session stub acquires an immediate write lock so a concurrent writer cannot cause SQLITE_BUSY_SNAPSHOT (#5562)", () => {
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus device",
      ttlSeconds: 3600,
    });
    const peer = createUiDb(join(root, "ui.db"));
    peer.exec("PRAGMA busy_timeout = 0");
    let peerBlockedByWriteLock = false;
    let interleaved = false;
    const originalQuery = db.query.bind(db);
    const querySpy = spyOn(db, "query").mockImplementation(((sql: string) => {
      const statement = originalQuery(sql);
      if (!interleaved && sql === "SELECT 1 FROM sessions WHERE id=?") {
        interleaved = true;
        const originalGet = statement.get.bind(statement);
        statement.get = ((...args: unknown[]) => {
          const result = originalGet(...(args as []));
          // On a deferred transaction, `db` only holds a read snapshot here, so
          // `peer` commits and advances WAL, causing `db`'s subsequent INSERT to
          // throw SQLITE_BUSY immediately (ignoring busy_timeout). Under BEGIN
          // IMMEDIATE, `db` already holds the write lock so `peer` is blocked.
          try {
            peer
              .query(
                "INSERT INTO sessions (id, title, created_at, last_active_at, total_cost_usd, num_turns, provider_id, backend_id) VALUES ('peer-session', 'Peer', 1, 1, 0, 0, NULL, 'fixture')",
              )
              .run();
          } catch {
            peerBlockedByWriteLock = true;
          }
          return result;
        }) as typeof statement.get;
      }
      return statement;
    }) as typeof db.query);
    try {
      createSessionCatalog(() => db).persistSessionStub(
        "fixture-session",
        "Odysseus reaches the harbor.",
        "fixture",
        "fixture",
        owner.id,
      );
    } finally {
      querySpy.mockRestore();
      peer.close();
    }
    expect(interleaved).toBe(true);
    expect(
      db
        .query("SELECT principal_id FROM chat_session_owners WHERE session_id = 'fixture-session'")
        .get(),
    ).toEqual({ principal_id: owner.id });
    expect(peerBlockedByWriteLock).toBe(true);
  });
});
