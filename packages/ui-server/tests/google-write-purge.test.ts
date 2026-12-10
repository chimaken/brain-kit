/**
 * G2's Google stores on a running host (#5128; plan
 * docs/plans/google-workspace.md §7, "Approvals, inverses and undo", and §10,
 * "Disconnect, revocation and where Google data lives"): an expired inverse
 * is pruned within an hour on a running host, not only at start-up, while an
 * `unknown` one stays (#5577), and so does the row of a write still in
 * flight; and the owner's disconnect empties every G2 store the host owns for
 * the disconnected account, in its database and its Google ledger, whatever
 * chat the owner keeps, while another account's rows survive. The standalone
 * inverses in a shared ledger belong to a standalone home, since a standalone
 * write refuses the server's home: their purge is `brain google disconnect`'s
 * (packages/core/tests/google-disconnect.test.ts).
 *
 * The prune runs on a file-backed SQLite write worker under a test clock and
 * scheduler; the disconnect through `createApp` with a Google home, the real
 * credential and a fake OAuth endpoint. Keyless, offline, Odysseus fixtures
 * only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { writeGoogleTokenFile } from "@schlessera/brain-common/internal/google-token";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { googleHostEnv } from "../src/config/env.js";
import { createUiDb } from "../src/db/client.js";
import { ambientPrincipalId } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { GOOGLE_HOST_STORES } from "../src/google/disconnect-store.js";
import * as googleHome from "../src/google/home.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { until } from "../../../tests/helpers/until";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config.js";
import { GOOGLE_TEST_KEY, GOOGLE_WRITE_GRANT } from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
/** The account the host's token names, as Google spelled it; the write path keys its stores by it lower-cased. */
const ODYSSEUS = "odysseus@example.com";
/** Another account whose rows the same database and ledger hold: a disconnect of Odysseus's never touches them. */
const PENELOPE = "penelope@example.com";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch(prefix: string) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, `tmp/${prefix}`)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** One inverse row as the write path stores it; `state` and `json` say what it records. */
function insertInverse(
  db: Database,
  row: {
    session: string;
    id: string;
    account: string;
    state: "prepared" | "confirmed" | "unknown" | "undoing" | "undone";
    operation?: "gmail.modify" | "gmail.draft.save";
    json?: Record<string, unknown>;
    snapshot?: string | null;
    createdAt: number;
    expiresAt: number;
  },
) {
  db.query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,operation,
    decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.session,
    row.id,
    `call-${row.id}`,
    `turn-${row.id}`,
    "odysseus-owner",
    "ithaca-brain",
    row.account,
    row.operation ?? "gmail.modify",
    1,
    row.state,
    JSON.stringify(row.json ?? { kind: "gmail.modify", changes: [] }),
    JSON.stringify({ labels: ["INBOX"] }),
    row.snapshot === undefined || row.snapshot === null
      ? null
      : new TextEncoder().encode(row.snapshot),
    row.createdAt,
    row.expiresAt,
  );
}

describe("the hourly inverse prune (#5128)", () => {
  /** A scheduler the test fires by hand: each check the host registered, its interval and whether it was cancelled. */
  function scheduler() {
    const checks: { check: () => void; ms: number; cancelled: boolean }[] = [];
    return {
      checks,
      every: (check: () => void, ms: number) => {
        const entry = { check, ms, cancelled: false };
        checks.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    };
  }

  test("google inverse prune: within one hourly pass on a running host an expired inverse and its snapshot are gone, an expired unknown one, a write still in flight and an unexpired one stay", async () => {
    const root = scratch("odysseus-google-prune-");
    const db = createUiDb(join(root, "ui.db")),
      writer = openSqliteWriter(db);
    cleanups.push(async () => {
      await writer.close();
      db.close();
    });
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
    // An hour ago by the wall clock, so a start-up prune on the wall clock finds nothing expired either.
    const written = Date.now() - HOUR;
    // A draft save confirmed with the previous draft's snapshot, a modify whose outcome is unknown, both expiring
    // seven days after their write, and a modify one millisecond younger.
    insertInverse(db, {
      session: "ithaca",
      id: "fleece",
      account: ODYSSEUS,
      state: "confirmed",
      operation: "gmail.draft.save",
      json: { kind: "gmail.draft.save", action: "restore_snapshot" },
      snapshot: "The loom is unwoven by night.",
      createdAt: written,
      expiresAt: written + WEEK,
    });
    insertInverse(db, {
      session: "ithaca",
      id: "siren",
      account: ODYSSEUS,
      state: "unknown",
      json: { kind: "gmail.modify", changes: [], unknown_message_ids: ["19a0c3d2e4f50601"] },
      createdAt: written,
      expiresAt: written + WEEK,
    });
    insertInverse(db, {
      session: "ithaca",
      id: "loom",
      account: ODYSSEUS,
      state: "confirmed",
      createdAt: written + 1,
      expiresAt: written + WEEK + 1,
    });
    let now = written + HOUR;
    const clock = scheduler();
    const startup = await initializeGoogleWrites(
      createGoogleStateWrites(db, writer),
      () => {},
      async () => {},
      { now: () => now, every: clock.every },
    );
    cleanups.push(() => startup.close());
    const rows = () =>
      (
        db.query("SELECT inverse_id AS id FROM google_inverses ORDER BY inverse_id").all() as {
          id: string;
        }[]
      ).map((row) => row.id);
    expect(startup.ready(), "GOOGLE_PRUNE_HOST_READY").toBe(true);
    expect(rows(), "GOOGLE_PRUNE_NOTHING_BEFORE_EXPIRY").toEqual(["fleece", "loom", "siren"]);
    expect(
      clock.checks.map((entry) => entry.ms),
      "GOOGLE_PRUNE_SCHEDULED_HOURLY",
    ).toEqual([HOUR]);
    // A write of this process still in flight: start-up settled what a stopped process left, so its prepared
    // row is this write's own, and it settles the row itself.
    insertInverse(db, {
      session: "ithaca",
      id: "aeolus",
      account: ODYSSEUS,
      state: "prepared",
      createdAt: written,
      expiresAt: written + WEEK,
    });
    // The host keeps running past the expiry: the next hourly pass, and nothing else, removes the expired inverse.
    now = written + WEEK;
    await Promise.resolve(clock.checks[0]!.check());
    expect(rows(), "GOOGLE_PRUNE_EXPIRED_GONE_WITHIN_AN_HOUR").toEqual(["aeolus", "loom", "siren"]);
    expect(
      db.query("SELECT state FROM google_inverses WHERE inverse_id='siren'").get(),
      "GOOGLE_PRUNE_KEEPS_UNKNOWN",
    ).toEqual({ state: "unknown" });
    expect(
      db.query("SELECT state FROM google_inverses WHERE inverse_id='aeolus'").get(),
      "GOOGLE_PRUNE_KEEPS_A_WRITE_IN_FLIGHT",
    ).toEqual({ state: "prepared" });
    expect(
      db.query("SELECT COUNT(*) AS n FROM google_inverses WHERE snapshot IS NOT NULL").get(),
      "GOOGLE_PRUNE_SNAPSHOT_GONE",
    ).toEqual({ n: 0 });
    startup.close();
    expect(clock.checks[0]!.cancelled, "GOOGLE_PRUNE_STOPS_ON_CLOSE").toBe(true);
  });

  test("google inverse prune: no hourly pass runs before host start has settled the writes a stopped process left, and a failed pass is logged and tried again an hour later", async () => {
    let settling = true,
      failing = true;
    const pruned: number[] = [],
      logged: string[] = [];
    const clock = scheduler();
    // The settlement must run before any prune: an expired write a stopped process left becomes unknown and is kept (#5577).
    const state = {
      clearSendLocksAtHostStart: async () => {},
      settleInterruptedInversesAtHostStart: async () => {
        if (settling) throw new Error("the loom is busy");
        return { settled: 0, unreadable: [] };
      },
      pruneExpiredInverses: async (at: number) => {
        if (pruned.length > 0 && failing) {
          failing = false;
          throw new Error("the shroud is tangled");
        }
        pruned.push(at);
        return 0;
      },
    } as unknown as Parameters<typeof initializeGoogleWrites>[0];
    const startup = await initializeGoogleWrites(
      state,
      (message) => {
        logged.push(message);
      },
      async () => {},
      { now: () => 7, every: clock.every },
    );
    cleanups.push(() => startup.close());
    expect(startup.ready(), "GOOGLE_PRUNE_NOT_READY").toBe(false);
    expect(clock.checks.length, "GOOGLE_PRUNE_SCHEDULED").toBe(1);
    await Promise.resolve(clock.checks[0]!.check());
    expect(pruned, "GOOGLE_PRUNE_WAITS_FOR_SETTLEMENT").toEqual([]);
    settling = false;
    // Start-up's own retry, after its one-second backoff.
    await until(() => startup.ready(), "GOOGLE_PRUNE_RECOVERS_READY: writes ready again", 10_000);
    expect(pruned, "GOOGLE_PRUNE_AT_START").toEqual([7]);
    await Promise.resolve(clock.checks[0]!.check());
    expect(
      logged.filter((line) => line.includes("prune")),
      "GOOGLE_PRUNE_FAILURE_LOGGED",
    ).toEqual([expect.stringContaining("the next pass is in an hour")]);
    await Promise.resolve(clock.checks[0]!.check());
    expect(pruned, "GOOGLE_PRUNE_NEXT_PASS_RUNS").toEqual([7, 7]);
  }, 30_000);
});

describe("disconnect purges G2's stores (#5128)", () => {
  /** Sets an environment variable for this test, restored afterwards. */
  function env(name: string, value: string | undefined) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    cleanups.push(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  /**
   * A no-auth host as boot builds one, with a Google home whose token names Odysseus's account as Google spelled it,
   * the ledger beside its database, two chats and every G2 store holding rows of Odysseus's and of Penelope's account.
   */
  async function host(options: { key?: boolean } = {}) {
    const root = scratch("odysseus-google-purge-");
    // The database in a directory of its own: a Google home inside the database's directory is refused.
    const brain = join(root, "brain"),
      home = join(root, "google-home"),
      dbPath = join(root, "data", "ui.db");
    mkdirSync(brain);
    mkdirSync(join(root, "data"), { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    await writeGoogleTokenFile(
      home,
      {
        version: 1,
        clientId: "ithaca-client.apps.example.com",
        clientSecret: "loom-client",
        refreshToken: "loom-refresh",
        account: { email: "Odysseus@Example.com" },
        scopes: [...GOOGLE_WRITE_GRANT],
        connectedAt: "2026-07-12T09:00:00Z",
      },
      GOOGLE_TEST_KEY,
    );
    env("BRAIN_UI_GOOGLE_HOME", home);
    env("BRAIN_UI_GOOGLE_TOKEN_KEY", options.key === false ? undefined : GOOGLE_TEST_KEY);
    env("BRAIN_GOOGLE_LEDGER", undefined);
    // Boot's worker masks are #4206's: here the home is placed where no worker mount reaches it.
    const layout = spyOn(googleHome, "googleHostLayout").mockImplementation((input) => ({
      brainPath: input.brainPath,
      ...(input.dbPath ? { dbPath: input.dbPath } : {}),
      workerMounts: [],
    }));
    cleanups.push(() => layout.mockRestore());
    const backend = makeFakeBackend({ id: "claude" });
    const app = await createFixtureApp({
      config: testServerConfig({ brain, db: dbPath }),
      observability: createRecordingObservability(),
      registry: createStaticBackendRegistry([backend], backend.id),
      // Google's revocation endpoint accepts the grant.
      googleOverrides: { fetch: async () => new Response(null, { status: 200 }) },
    });
    cleanups.push(() => app.close());
    const owner = ambientPrincipalId("none", "No authentication");
    for (const [id, title] of [
      ["ithaca", "Ithaca"],
      ["aeaea", "Aeaea"],
    ] as const)
      app.wsHost.catalog.persistSessionStub(id, title, null, "claude", owner);
    await app.wsHost.catalog.settled?.();
    // Seeded once the host serves: its start cleared the previous process's allowances and send locks.
    const now = Date.now();
    seedServingDb(app.db, (db) => {
      // Ithaca holds Google data and the owner keeps it: none of these rows is its content.
      db.query(
        "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES ('ithaca', 'Odysseus@example.com', ?)",
      ).run(now);
      insertInverse(db, {
        session: "ithaca",
        id: "fleece",
        account: ODYSSEUS,
        state: "confirmed",
        operation: "gmail.draft.save",
        json: { kind: "gmail.draft.save", action: "restore_snapshot" },
        snapshot: "The loom is unwoven by night.",
        createdAt: now,
        expiresAt: now + WEEK,
      });
      // A modify whose outcome is unknown, its unknown list, and an undo's recorded state (#4217).
      insertInverse(db, {
        session: "aeaea",
        id: "siren",
        account: ODYSSEUS,
        state: "unknown",
        json: { kind: "gmail.modify", changes: [], unknown_message_ids: ["19a0c3d2e4f50601"] },
        createdAt: now,
        expiresAt: now + WEEK,
      });
      insertInverse(db, {
        session: "aeaea",
        id: "bow",
        account: ODYSSEUS,
        state: "undone",
        json: {
          kind: "gmail.modify",
          changes: [],
          undo: { call_id: "undo-bow", started_at: now, dispatching: true, outcome: "done" },
        },
        createdAt: now,
        expiresAt: now + WEEK,
      });
      insertInverse(db, {
        session: "aeaea",
        id: "shroud",
        account: PENELOPE,
        state: "confirmed",
        createdAt: now,
        expiresAt: now + WEEK,
      });
      for (const [session, account] of [
        ["ithaca", ODYSSEUS],
        ["aeaea", PENELOPE],
      ] as const) {
        db.query(`INSERT INTO google_session_allowances (session_id,principal_id,brain_id,account_identity,operation,entity,
          host_epoch,policy_hash,granted_card_id,granted_at,expires_at,remaining_items) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          session,
          owner,
          "ithaca-brain",
          account,
          "gmail.modify",
          "INBOX",
          "ithaca-epoch",
          "ithaca-policy",
          `card-${session}`,
          now,
          now + HOUR,
          99,
        );
        db.query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
          created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          session,
          `card-${session}`,
          `turn-${session}`,
          owner,
          "ithaca-brain",
          account,
          `r-${session}`,
          "ithaca-epoch",
          now,
          now + HOUR,
        );
      }
    });
    const ledgerPath = googleHostEnv(dbPath).ledgerPath!;
    const ledger = openGoogleLedger(ledgerPath);
    for (const account of [ODYSSEUS, PENELOPE]) {
      ledger.remember(
        { principal_id: owner, brain_id: "ithaca-brain", account_identity: account },
        "gmail.modify",
        ["INBOX"],
        now,
      );
      const digest = (account === ODYSSEUS ? "a" : "b").repeat(64);
      ledger.reserveSentDigest(account, digest, now);
      ledger.confirmSentDigest(account, digest);
    }
    // `brain google gmail modify`'s record in the same ledger, made through a standalone home connected to the same
    // account (a standalone write refuses the server's home, #5128): that grant's undo record, which only
    // `brain google disconnect` in that home purges.
    ledger.prepareStandalone({
      id: "standalone-bow",
      brain_id: "ithaca-brain",
      account_identity: ODYSSEUS,
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: [] },
      precondition: { labels: ["INBOX"] },
      created_at: now,
      expires_at: now + WEEK,
    });
    ledger.close();
    /** The accounts each host store still holds a row of, and those of Ithaca's rows. */
    const accounts = (sql: string) =>
      (app.db.query(sql).all() as { account: string }[]).map((row) => row.account);
    const ledgerAccounts = (table: string) => {
      const read = new Database(ledgerPath, { readonly: true });
      try {
        return (
          read
            .query(`SELECT account_identity AS account FROM ${table} ORDER BY account_identity`)
            .all() as { account: string }[]
        ).map((row) => row.account);
      } finally {
        read.close();
      }
    };
    const request = (method: "GET" | "POST", body?: unknown) =>
      app.fetch(
        new Request("http://localhost/api/google/disconnect", {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
      );
    return {
      app,
      ledgerPath,
      request,
      inverses: () =>
        accounts(
          "SELECT DISTINCT account_identity AS account FROM google_inverses ORDER BY account_identity",
        ),
      allowances: () =>
        accounts(
          "SELECT DISTINCT account_identity AS account FROM google_session_allowances ORDER BY account_identity",
        ),
      locks: () => accounts("SELECT DISTINCT account FROM google_send_locks ORDER BY account"),
      ithaca: () =>
        accounts(`SELECT account_identity AS account FROM google_inverses WHERE session_id='ithaca'
          UNION ALL SELECT account_identity FROM google_session_allowances WHERE session_id='ithaca'
          UNION ALL SELECT account FROM google_send_locks WHERE session_id='ithaca'`),
      approvals: () => ledgerAccounts("remembered_approvals"),
      digests: () => ledgerAccounts("sent_digests"),
      standalone: () => ledgerAccounts("standalone_inverses"),
    };
  }

  /** What the purge empties, in order: #5124's home and G1b stores, then G2's. */
  const PURGES = [
    "google_home",
    ...GOOGLE_HOST_STORES,
    "google_inverses",
    "google_session_allowances",
    "google_send_locks",
    "google_remembered_approvals",
    "google_sent_digests",
  ];

  test("google disconnect: no G2 store keeps a row of the disconnected account, the kept chat's included, and another account's rows survive", async () => {
    const h = await host();
    expect(h.inverses(), "BEFORE_INVERSES").toEqual([ODYSSEUS, PENELOPE]);
    const preview = (await (await h.request("GET")).json()) as { purges: string[] };
    expect(preview.purges, "DISCONNECT_PREVIEW_LISTS_G2_STORES").toEqual(PURGES);
    const answer = await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(answer.status, "DISCONNECT_ANSWERS").toBe(200);
    const result = (await answer.json()) as {
      status: string;
      account: string;
      stores: { store: string; outcome: string }[];
      chats: unknown;
    };
    // Inverses with their snapshots, the undo state each keeps and its unknown list: columns of the row (#4217).
    expect(h.inverses(), "DISCONNECT_PURGES_INVERSES").toEqual([PENELOPE]);
    expect(h.allowances(), "DISCONNECT_PURGES_SESSION_ALLOWANCES").toEqual([PENELOPE]);
    expect(h.locks(), "DISCONNECT_PURGES_SEND_LOCKS").toEqual([PENELOPE]);
    expect(h.approvals(), "DISCONNECT_PURGES_REMEMBERED_APPROVALS").toEqual([PENELOPE]);
    expect(h.digests(), "DISCONNECT_PURGES_SENT_DIGESTS").toEqual([PENELOPE]);
    // None of them is chat content: a chat the owner keeps keeps none of them (#5124's ruling, D3).
    expect(h.ithaca(), "KEPT_CHAT_KEEPS_NO_G2_ROW").toEqual([]);
    // The server's disconnect ends the server's grant only: another grant's undo record, same account or not, stays.
    expect(h.standalone(), "HOST_LEAVES_THE_STANDALONE_HOMES_INVERSES").toEqual([ODYSSEUS]);
    expect(result, "DISCONNECT_REPORTS_G2_STORES").toMatchObject({
      status: "complete",
      account: "Odysseus@Example.com",
      stores: PURGES.slice(1).map((store) => ({ store, outcome: "purged" })),
      chats: { deleted: [], kept: [{ sessionId: "ithaca", holdsGoogleData: true }], failed: [] },
    });
  }, 60_000);

  test("google disconnect: an account it cannot name empties every G2 store, as #5124's account-scoped store does", async () => {
    // Without the token key the token never opens, so the disconnected account is unknown.
    const h = await host({ key: false });
    const answer = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; account: string | null };
    expect(answer, "UNKNOWN_ACCOUNT_ANSWER").toMatchObject({
      status: "revocation_failed",
      account: null,
    });
    expect(
      [h.inverses(), h.allowances(), h.locks(), h.approvals(), h.digests()],
      "UNKNOWN_ACCOUNT_PURGES_EVERY_ROW",
    ).toEqual([[], [], [], [], []]);
  }, 60_000);

  test("google disconnect: a ledger it cannot open leaves the answer partial with the database purged, and the next confirm finishes it", async () => {
    const h = await host();
    // A ledger readable by others is refused before it is opened.
    chmodSync(h.ledgerPath, 0o644);
    const first = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; stores: { store: string; outcome: string }[] };
    expect(first.status, "LEDGER_FAILURE_IS_PARTIAL").toBe("partial");
    expect(
      first.stores.filter((store) => store.outcome === "failed").map((store) => store.store),
      "LEDGER_FAILURE_NAMES_ITS_STORES",
    ).toEqual(["google_remembered_approvals", "google_sent_digests"]);
    expect(
      [h.inverses(), h.allowances(), h.locks()],
      "LEDGER_FAILURE_STILL_PURGES_THE_DATABASE",
    ).toEqual([[PENELOPE], [PENELOPE], [PENELOPE]]);
    chmodSync(h.ledgerPath, 0o600);
    const second = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string };
    // The token is gone now, so the account is unknown and the rest of each store goes with it.
    expect(second.status, "RECONFIRM_FINISHES").toBe("complete");
    expect([h.approvals(), h.digests()], "RECONFIRM_FINISHES_LEDGER_PURGE").toEqual([[], []]);
  }, 60_000);
});
