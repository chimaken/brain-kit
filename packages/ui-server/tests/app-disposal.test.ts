/**
 * One disposer stack for a failed start and close() (#2514), proven on the
 * real `createApp` lifecycle with pending work.
 */
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { rejection } from "./helpers/expect-rejection.js";
import { editApifyPolicy } from "../src/apify/settings.js";
import * as ownerReviews from "../src/brain/owner-policy-reviews.js";
import * as operationalState from "../src/brain/operational-state.js";
import * as historyStore from "../src/storage/history-store.js";
import * as nativeLeases from "../src/brain/native-brain-leases.js";
import * as hostExecution from "../src/brain/host-execution.js";
import * as uiDb from "../src/db/client.js";
import * as indexBatches from "../src/brain/index-batch.js";
import * as webHost from "../src/web-tools/host.js";
import * as storageCoordinator from "../src/storage/coordinator.js";
import * as googleHome from "../src/google/home.js";
import * as trustSettingsModule from "../src/brain/trust-settings.js";

function fixture(db: "file" | "ephemeral", env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-app-disposal-")),
    brain = join(root, "brain"),
    path = join(root, "ui.sqlite");
  mkdirSync(brain);
  const native = createNativeAppFixture(brain);
  const config = {
    ...testServerConfig({ brain, db: db === "file" ? path : ":memory:" }, env),
    nativeBrain: native.nativeBrain,
  };
  const registry = createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]);
  const observability = createRecordingObservability();
  return {
    root,
    path,
    config,
    registry,
    observability,
    async close() {
      await native.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The journal root this app's layout chose: an ephemeral one is a fresh temporary directory. */
function observeJournalRoot() {
  const layout = operationalState.privateStateLayout;
  let root: string | undefined;
  const spy = spyOn(operationalState, "privateStateLayout").mockImplementation((input) => {
    const result = layout(input);
    root = result.journalRoot;
    return result;
  });
  return {
    get root() {
      return root!;
    },
    restore: () => spy.mockRestore(),
  };
}

const post = (path: string, body: unknown) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("normal close declines pending Apify and sync policy reviews and records each outcome", async () => {
  const f = fixture("file");
  const families = new Map<string, ReturnType<typeof ownerReviews.createOwnerPolicyReviews>>();
  const create = ownerReviews.createOwnerPolicyReviews;
  const reviews = spyOn(ownerReviews, "createOwnerPolicyReviews").mockImplementation((options) => {
    const family = create(options);
    families.set(options.turnPrefix, family);
    return family;
  });
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(f);
    const response = await app.fetch(
      post("/api/apify/policy", { change: { enabled: true }, base_hash: null }),
    );
    expect(response.status).toBe(200);
    const apify = (await response.json()) as { turn_id: string; review: { state: string } };
    expect(apify.review.state).toBe("pending");
    const owner = app.db.query("SELECT id FROM principals").get() as { id: string };
    const sync = await families
      .get("sync-policy")!
      .propose(
        owner.id,
        () => editApifyPolicy(null, { enabled: true }),
        undefined,
        "Ithaca's incoming sync changes the policy.",
        "The incoming policy did not validate",
      );
    expect(sync.review.state).toBe("pending");
    const closing = app.close();
    await closing;
    expect(app.close(), "REPEATED_CLOSE_SHARES_COMPLETION").toBe(closing);
    const disk = new Database(f.path, { readonly: true });
    try {
      const state = (turnId: string) =>
        (
          JSON.parse(
            (
              disk.query("SELECT review FROM policy_proposals WHERE turn_id = ?").get(turnId) as {
                review: string;
              }
            ).review,
          ) as { state: string }
        ).state;
      expect(state(apify.turn_id), "APP_CLOSE_DECLINES_PENDING_APIFY_REVIEW").toBe("declined");
      expect(state(sync.turn_id), "APP_CLOSE_DECLINES_PENDING_SYNC_POLICY_REVIEW").toBe("declined");
    } finally {
      disk.close();
    }
  } finally {
    // Settle what a red assertion left pending before the database goes.
    for (const family of families.values()) await family.close();
    reviews.mockRestore();
    await app?.close().catch(() => {});
    await f.close();
  }
});

test("normal close joins a pending index flush before the stores it reports to", async () => {
  const f = fixture("file");
  const create = indexBatches.createIndexBatch,
    createDb = uiDb.createUiDb;
  let entered!: () => void,
    fail: ((error: Error) => void) | undefined,
    settled = false;
  const closedDuringFlush: string[] = [];
  const flushing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const spies = [
    // The flush holds until close reaches it; a close that never joins it closes the database underneath.
    spyOn(indexBatches, "createIndexBatch").mockImplementation((options) => {
      const batch = create({
        ...options,
        index: () => {
          entered();
          return new Promise<void>((_resolve, reject) => {
            fail = reject;
          });
        },
      });
      const idle = batch.idle.bind(batch);
      batch.idle = () => {
        setImmediate(() => fail?.(Error("Odysseus index refusal")));
        return idle();
      };
      return batch;
    }),
    spyOn(uiDb, "createUiDb").mockImplementation((...args) => {
      const db = createDb(...args),
        close = db.close.bind(db);
      db.close = (...closeArgs) => {
        if (!settled) closedDuringFlush.push(db.filename);
        return close(...closeArgs);
      };
      return db;
    }),
  ];
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(f);
    const batch = app.wsHost.indexBatch!;
    batch.queue(["notes/ithaca.md"]);
    const waiting = batch
      .barrier()
      .catch((error) => error)
      .finally(() => {
        settled = true;
      });
    await flushing;
    await app.close();
    expect(closedDuringFlush, "APP_CLOSE_JOINS_PENDING_INDEX_FLUSH").toEqual([]);
    expect(await waiting).toBeInstanceOf(indexBatches.IndexFlushError);
  } finally {
    fail?.(Error("Odysseus index teardown"));
    for (const spy of spies) spy.mockRestore();
    await app?.close().catch(() => {});
    await f.close();
  }
});

test("boot failure after the shared scan starts unwinds the close order: history flushed, ephemeral state removed, native leases before host execution and the database", async () => {
  const f = fixture("ephemeral"),
    journal = observeJournalRoot(),
    order: string[] = [];
  const failure = Error("Odysseus late startup refusal"),
    historyFailure = Error("Odysseus history cleanup refusal");
  const createHistory = historyStore.createStorageHistory,
    createLeases = nativeLeases.createNativeBrainLeaseManager;
  const createExecution = hostExecution.createHostExecution,
    createDb = uiDb.createUiDb,
    createMasks = googleHome.googleWorkerMasks;
  const spies: { mockRestore(): void }[] = [
    spyOn(googleHome, "googleWorkerMasks").mockImplementation((...args) => {
      const masks = createMasks(...args),
        close = masks.close;
      return {
        ...masks,
        close: () => {
          order.push("google-masks");
          close();
        },
      };
    }),
    spyOn(historyStore, "createStorageHistory").mockImplementation((...args) => {
      const history = createHistory(...args),
        flush = history.flush,
        close = history.close;
      history.flush = () => {
        order.push("history-flush");
        return flush();
      };
      history.close = () => {
        order.push("history-close");
        close();
        throw historyFailure;
      };
      return history;
    }),
    spyOn(nativeLeases, "createNativeBrainLeaseManager").mockImplementation(async (...args) => {
      const manager = await createLeases(...args),
        close = manager.close.bind(manager);
      manager.close = async () => {
        order.push("native-leases");
        await close();
      };
      return manager;
    }),
    spyOn(hostExecution, "createHostExecution").mockImplementation((...args) => {
      const execution = createExecution(...args),
        release = execution.release.bind(execution);
      execution.release = () => {
        order.push("host-execution");
        return release();
      };
      return execution;
    }),
    spyOn(uiDb, "createUiDb").mockImplementation((...args) => {
      const db = createDb(...args),
        close = db.close.bind(db);
      db.close = (...closeArgs) => {
        order.push("db");
        return close(...closeArgs);
      };
      return db;
    }),
  ];
  // Storage history and the shared scan have started, and the scan's cache exists
  // beside the journal; the coordinator that would sample them refuses.
  spies.push(
    spyOn(storageCoordinator, "createStorageCoordinator").mockImplementation(() => {
      mkdirSync(`${journal.root}.storage-cache`, { recursive: true });
      writeFileSync(
        join(`${journal.root}.storage-cache`, "00000000-0000-4000-8000-000000000000.partial"),
        "Ithaca",
      );
      throw failure;
    }),
  );
  try {
    const error = await rejection(createApp(f));
    expect(error, "BOOT_CLEANUP_FAILURE_IS_OBSERVABLE").toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([failure, historyFailure]);
    expect(
      order.filter((step) => step.startsWith("history")),
      "BOOT_FAILURE_FLUSHES_STORAGE_HISTORY_BEFORE_CLOSE",
    ).toEqual(["history-flush", "history-close"]);
    // The Google masks (#4206) close once, last: no worker can still see under them.
    expect(
      order.filter((step) => !step.startsWith("history")),
      "BOOT_FAILURE_CLOSES_NATIVE_LEASES_BEFORE_HOST_EXECUTION_AND_DATABASE_THEN_GOOGLE_MASKS",
    ).toEqual(["native-leases", "host-execution", "db", "google-masks"]);
    expect(existsSync(journal.root), "BOOT_FAILURE_REMOVES_EPHEMERAL_JOURNAL").toBe(false);
    expect(
      existsSync(`${journal.root}.storage-cache`),
      "BOOT_FAILURE_REMOVES_EPHEMERAL_STORAGE_CACHE",
    ).toBe(false);
  } finally {
    for (const spy of spies) spy.mockRestore();
    journal.restore();
    if (journal.root)
      for (const path of [
        journal.root,
        `${journal.root}.storage-cache`,
        `${journal.root}.web-executor`,
      ])
        rmSync(path, { recursive: true, force: true });
    await f.close();
  }
});

test("boot failure before the disposer exists still closes the Google masks, once (#4206)", async () => {
  const f = fixture("ephemeral"),
    journal = observeJournalRoot(),
    closed: string[] = [];
  const failure = Error("Odysseus lease manager refusal"),
    createMasks = googleHome.googleWorkerMasks;
  const spies: { mockRestore(): void }[] = [
    spyOn(googleHome, "googleWorkerMasks").mockImplementation((...args) => {
      const masks = createMasks(...args),
        close = masks.close;
      return {
        ...masks,
        close: () => {
          closed.push("google-masks");
          close();
        },
      };
    }),
    spyOn(nativeLeases, "createNativeBrainLeaseManager").mockImplementation(async () => {
      throw failure;
    }),
  ];
  try {
    expect(await rejection(createApp(f)), "BOOT_REFUSAL_IS_THE_LEASE_FAILURE").toBe(failure);
    expect(closed, "PRE_DISPOSER_FAILURE_CLOSES_GOOGLE_MASKS_ONCE").toEqual(["google-masks"]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    journal.restore();
    if (journal.root)
      for (const path of [
        journal.root,
        `${journal.root}.storage-cache`,
        `${journal.root}.web-executor`,
      ])
        rmSync(path, { recursive: true, force: true });
    await f.close();
  }
});

test("normal close closes the host web tools and removes their ephemeral executor state", async () => {
  const f = fixture("ephemeral", { AGENT_BACKEND: "pi" }),
    journal = observeJournalRoot();
  const create = webHost.createHostWebTools;
  let closes = 0;
  const tools = spyOn(webHost, "createHostWebTools").mockImplementation((options) => {
    const broker = create(options),
      close = broker.close.bind(broker);
    broker.close = async () => {
      closes++;
      await close();
    };
    return broker;
  });
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(f);
    expect(app.wsHost.webTools, "PI_WEB_TOOLS_CONSTRUCTED").toBeDefined();
    expect(existsSync(`${journal.root}.web-executor`)).toBe(true);
    await app.close();
    expect(closes, "APP_CLOSE_CLOSES_HOST_WEB_TOOLS").toBe(1);
    expect(
      existsSync(`${journal.root}.web-executor`),
      "APP_CLOSE_REMOVES_EPHEMERAL_WEB_EXECUTOR_STATE",
    ).toBe(false);
    expect(existsSync(journal.root)).toBe(false);
  } finally {
    tools.mockRestore();
    journal.restore();
    await app?.close().catch(() => {});
    if (journal.root) rmSync(`${journal.root}.web-executor`, { recursive: true, force: true });
    await f.close();
  }
});

test("normal close closes the trust settings reader and its policy timers", async () => {
  const f = fixture("file");
  const create = trustSettingsModule.createTrustSettings;
  let closes = 0;
  const settings = spyOn(trustSettingsModule, "createTrustSettings").mockImplementation(
    (options) => {
      const created = create(options),
        close = created.close.bind(created);
      created.close = () => {
        closes++;
        close();
      };
      return created;
    },
  );
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(f);
    await app.close();
    expect(closes, "APP_CLOSE_CLOSES_TRUST_SETTINGS").toBe(1);
  } finally {
    settings.mockRestore();
    await app?.close().catch(() => {});
    await f.close();
  }
});
