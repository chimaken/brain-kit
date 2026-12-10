import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createUiDb } from "../src/db/client";
import { createPrincipal, revokePrincipal } from "../src/db/principals";
import { createReferenceGrant, revokeReferenceGrant } from "../src/db/reference-grants";
import {
  createReferenceSources,
  referenceSourceName,
  type ReferenceSourceLease,
} from "../src/brain/reference-source";
import { ReferenceTransportError, type ReferenceTransport } from "../src/brain/reference-transport";
import { referencePoolDouble } from "./helpers/reference-pool-double";
import { markAppPhase, openSqliteWriter } from "../src/db/write-worker";
import { registerReferenceWrites } from "../src/brain/reference-writes";
import { referenceRepository } from "../src/db/reference-grants";

const BRAIN = "ithaca-brain",
  DAY = 86_400,
  TOKEN = "fixture-reference-token";
const PUBLIC = "https://github.com/odysseus/ithaca",
  PRIVATE = "https://github.com/odysseus/penelope-loom";
let root: string, db: Database, clock: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "reference-source-"));
  db = createUiDb(":memory:");
  clock = Date.now();
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const owner = () =>
  createPrincipal(db, { authMethod: "password", label: "Penelope", ttlSeconds: 30 * DAY });
const agent = (by: string, label = "Telemachus") =>
  createPrincipal(db, { authMethod: "delegated", label, createdBy: by, ttlSeconds: 7 * DAY });
const grant = (
  principalId: string,
  by: string,
  prefix = "https://github.com/odysseus",
  credential = "BRAIN_UI_SYNC_GITHUB_TOKEN",
) =>
  createReferenceGrant(db, {
    brain: BRAIN,
    principalId,
    repositoryPrefix: prefix,
    credential,
    createdBy: by,
    now: Date.now(),
  });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/**
 * Every collaborator here is in memory: the scripted transport, the pool double and inline
 * reference writes. One macrotask turn therefore runs all pending work up to its next held
 * barrier, and a step that has not happened after it is waiting on that barrier.
 */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Turn the event loop until `condition` holds; the caller's assertion reports a miss. */
async function until(condition: () => boolean, turns = 100) {
  for (let turn = 0; turn < turns && !condition(); turn++) await drain();
}

/** Scripted repositories: anonymous access only to public ones; the private one needs an accepted fixture token. */
function scripted() {
  const repos = new Map<string, { private: boolean; tip: string }>([
    [PUBLIC, { private: false, tip: "1".repeat(40) }],
    [PRIVATE, { private: true, tip: "2".repeat(40) }],
    ["https://github.com/odysseus/argo", { private: false, tip: "3".repeat(40) }],
    ["https://github.com/odysseus/scylla", { private: false, tip: "4".repeat(40) }],
  ]);
  const state = {
    resolves: [] as { repository: string; token: string | null }[],
    fetches: [] as { repository: string; token: string | null }[],
    active: 0,
    maxActive: 0,
    gate: null as null | ReturnType<typeof deferred>,
    unavailable: false,
    fetchFailure: null as null | Error,
    checkoutFailure: null as null | Error,
    /** Holds a fetch's teardown after it stopped, the way a real worker takes time to exit after an abort. */
    settle: null as null | ReturnType<typeof deferred>,
    events: [] as string[],
    onResolve: null as null | ((token: string | null) => void),
    tokens: new Set<string | null>([TOKEN]),
    /** Holds one fetch until the returned promise settles, so concurrent operations can be released one at a time. */
    hold: null as
      | null
      | ((call: { repository: string; token: string | null }) => Promise<void> | undefined),
  };
  const transport: ReferenceTransport = {
    async resolve({ repository, token }) {
      state.resolves.push({ repository: repository.canonical, token });
      state.onResolve?.(token);
      if (state.unavailable)
        return { ok: false, reason: "unavailable", detail: "fixture network unavailable" };
      const repo = repos.get(repository.canonical);
      if (!repo || (repo.private && !state.tokens.has(token)))
        return { ok: false, reason: "denied", detail: "fatal: repository not found" };
      return { ok: true, commit: repo.tip, ref: "refs/heads/main" };
    },
    async fetch({ repository, token, root: target, signal }) {
      state.fetches.push({ repository: repository.canonical, token });
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        const aborted = () =>
          new Promise<void>((_, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        if (state.gate) await Promise.race([state.gate.promise, aborted()]);
        const held = state.hold?.({ repository: repository.canonical, token });
        if (held) await Promise.race([held, aborted()]);
        if (state.fetchFailure) throw state.fetchFailure;
        const repo = repos.get(repository.canonical)!;
        writeFileSync(join(target, "README.md"), `${repository.canonical}@${repo.tip}\n`);
        return { commit: repo.tip };
      } finally {
        if (state.settle) await state.settle.promise;
        state.active--;
        state.events.push("fetch-settled");
      }
    },
    async checkout() {
      if (state.checkoutFailure) throw state.checkoutFailure;
    },
  };
  return { repos, state, transport };
}

function service(
  options: {
    limits?: Record<string, number>;
    capacityRoots?: number;
    credentials?: Record<string, string>;
  } = {},
) {
  const fixture = scripted();
  const pool = referencePoolDouble(join(root, "pool"), { capacityRoots: options.capacityRoots });
  const originalRelease = pool.poolRelease;
  pool.poolRelease = async (id, signal) => {
    fixture.state.events.push(`release:${id}`);
    return originalRelease(id, signal);
  };
  const sources = createReferenceSources({
    db,
    pool,
    transport: fixture.transport,
    brain: BRAIN,
    credentials: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN, ...options.credentials },
    limits: options.limits,
    now: () => clock,
  });
  return { ...fixture, pool, sources };
}
const read = (lease: ReferenceSourceLease) =>
  readFileSync(join(lease.viewPath, lease.name, "README.md"), "utf8").trim();
const minutes = (count: number) => {
  clock += count * 60_000;
};

test("ambiguous advertisements refuse one source explicitly without private fallback or a global latch", async () => {
  const { sources, state } = service(),
    principal = owner();
  grant(principal.id, principal.id);
  state.onResolve = () => {
    throw new ReferenceTransportError("invalid", "request one unambiguous branch or tag");
  };
  try {
    await expect(
      sources.request({ principalId: principal.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_AMBIGUOUS_SOURCE_ACTIONABLE_REFUSAL",
    ).rejects.toMatchObject({ code: "invalid", message: "request one unambiguous branch or tag" });
    expect(state.resolves).toEqual([{ repository: PUBLIC, token: null }]);
    expect(state.fetches).toEqual([]);
    state.onResolve = null;
    const healthy = await sources.request({
      principalId: principal.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(healthy.stale, "REFERENCE_REFUSAL_CLEARS_ON_UNAMBIGUOUS_RETRY").toBe(false);
    healthy.release();
  } finally {
    await sources.close();
  }
});

test("a ref that moves after resolution is refused before source publication", async () => {
  const { sources, state, repos } = service();
  const principal = owner();
  const held = deferred();
  state.gate = held;
  const pending = sources.request({
    principalId: principal.id,
    repository: PUBLIC,
    revision: "main",
  });
  try {
    await until(() => state.fetches.length === 1);
    expect(state.fetches, "REFERENCE_MOVED_REF_FETCH_REACHED_BARRIER").toHaveLength(1);
    repos.get(PUBLIC)!.tip = "f".repeat(40);
    held.resolve();
    await expect(pending, "REFERENCE_MOVED_REF_NOT_PUBLISHED").rejects.toMatchObject({
      code: "unavailable",
    });
    expect(
      db.query("SELECT * FROM reference_sources WHERE root_id IS NOT NULL").all(),
      "REFERENCE_MOVED_REF_NO_VISIBLE_SOURCE",
    ).toEqual([]);
  } finally {
    held.resolve();
    await pending.then(
      (lease) => lease.release(),
      () => {},
    );
    await sources.close();
  }
});

describe("authority and sharing domains", () => {
  test("public source is shared host-wide and only ever fetched anonymously", async () => {
    const { sources, state } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    grant(telemachus.id, penelope.id);
    const first = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    const second = await sources.request({
      principalId: telemachus.id,
      repository: `${PUBLIC}.git`,
      revision: "main",
    });
    expect(first.domain).toBe("public");
    expect(second.view, "REFERENCE_SOURCE_PUBLIC_SHARED").toBe(first.view);
    expect(state.fetches).toHaveLength(1);
    expect(
      [...state.resolves, ...state.fetches].every((call) => call.token === null),
      "REFERENCE_SOURCE_PUBLIC_NEVER_CREDENTIALED",
    ).toBe(true);
    expect(read(first)).toBe(`${PUBLIC}@${"1".repeat(40)}`);
    expect(first.name).toBe(referenceSourceName(referenceRepository(PUBLIC), "main"));
  });

  test("private source needs a live covering grant and stays inside its principal's domain", async () => {
    const { sources, state } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id),
      eurycleia = agent(penelope.id, "Eurycleia");
    grant(telemachus.id, penelope.id);
    grant(eurycleia.id, penelope.id);
    const mine = await sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    expect(mine.domain).toBe("private");
    expect(state.fetches.at(-1)?.token, "REFERENCE_SOURCE_GRANT_CREDENTIAL_USED").toBe(TOKEN);
    const theirs = await sources.request({
      principalId: eurycleia.id,
      repository: PRIVATE,
      revision: "main",
    });
    expect(theirs.view, "REFERENCE_SOURCE_PRIVATE_DOMAIN_ISOLATED").not.toBe(mine.view);
    expect(
      state.fetches.filter((call) => call.repository === PRIVATE),
      "REFERENCE_SOURCE_PRIVATE_NOT_SHARED",
    ).toHaveLength(2);
    expect(sources.views(telemachus.id).private).toBe(mine.viewPath);
    expect(sources.views(eurycleia.id).private).toBe(theirs.viewPath);
    await expect(
      sources.request({ principalId: penelope.id, repository: PRIVATE, revision: "main" }),
      "REFERENCE_SOURCE_PRINCIPAL_SUBSTITUTION_REFUSED",
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  test("concurrent requests for one private repository by two principals run as separate operations in their own domains", async () => {
    const SECOND = "fixture-reference-token-eurycleia";
    const { sources, state } = service({ credentials: { BRAIN_UI_SKILLS_GITHUB_TOKEN: SECOND } });
    state.tokens.add(SECOND);
    const penelope = owner(),
      telemachus = agent(penelope.id),
      eurycleia = agent(penelope.id, "Eurycleia");
    grant(telemachus.id, penelope.id);
    grant(eurycleia.id, penelope.id, undefined, "BRAIN_UI_SKILLS_GITHUB_TOKEN");
    // Each principal's fetch is held by its own gate, keyed by the credential it carries.
    const gates = new Map([
      [TOKEN, deferred()],
      [SECOND, deferred()],
    ]);
    state.hold = ({ token }) => (token === null ? undefined : gates.get(token)?.promise);
    let theirsSettled = false;
    const mine = sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    const theirs = sources
      .request({ principalId: eurycleia.id, repository: PRIVATE, revision: "main" })
      .finally(() => {
        theirsSettled = true;
      });
    try {
      await until(() => state.fetches.filter((call) => call.repository === PRIVATE).length === 2);
      // The first fetch is still in flight when the second principal asks: both run, each under its own principal's credential.
      expect(
        state.fetches
          .filter((call) => call.repository === PRIVATE)
          .map((call) => call.token)
          .sort(),
        "REFERENCE_SOURCE_PRIVATE_CONCURRENT_NOT_JOINED",
      ).toEqual([SECOND, TOKEN].sort());
      expect(sources.activity()).toEqual({ active: 2, waiting: 0 });
      gates.get(TOKEN)!.resolve();
      const first = await mine;
      // Anything settled by the first domain's operation has settled after this turn.
      await drain();
      expect(theirsSettled, "REFERENCE_SOURCE_PRIVATE_NOT_SETTLED_BY_OTHER_DOMAIN").toBe(false);
      gates.get(SECOND)!.resolve();
      const second = await theirs;
      expect([first.domain, second.domain]).toEqual(["private", "private"]);
      expect(second.view, "REFERENCE_SOURCE_PRIVATE_CONCURRENT_DOMAINS_ISOLATED").not.toBe(
        first.view,
      );
      expect(second.rootId).not.toBe(first.rootId);
      expect(first.viewPath, "REFERENCE_SOURCE_PRIVATE_LEASE_IN_OWN_VIEW").toBe(
        sources.views(telemachus.id).private!,
      );
      expect(second.viewPath, "REFERENCE_SOURCE_PRIVATE_LEASE_IN_OWN_VIEW").toBe(
        sources.views(eurycleia.id).private!,
      );
      expect(read(first)).toBe(`${PRIVATE}@${"2".repeat(40)}`);
      expect(read(second)).toBe(`${PRIVATE}@${"2".repeat(40)}`);
      expect(
        (
          db.query("SELECT domain FROM reference_sources ORDER BY domain").all() as {
            domain: string;
          }[]
        )
          .map((source) => source.domain)
          .filter((domain) => domain !== "public"),
      ).toEqual([`private:${telemachus.id}`, `private:${eurycleia.id}`].sort());
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await Promise.allSettled([mine, theirs]);
    }
  });

  test("a configured host credential alone never authorizes private access", async () => {
    const { sources, state } = service();
    const penelope = owner();
    await expect(
      sources.request({ principalId: penelope.id, repository: PRIVATE, revision: "main" }),
      "REFERENCE_SOURCE_CREDENTIAL_IS_NOT_AUTHORITY",
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(state.resolves.every((call) => call.token === null)).toBe(true);
    expect(state.fetches).toHaveLength(0);
  });

  test("a public-to-private transition withdraws the public copy and never serves it under public authority", async () => {
    const { sources, state, repos, pool } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    const shared = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    shared.release();
    minutes(6);
    repos.get(PUBLIC)!.private = true;
    await expect(
      sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_SOURCE_PUBLIC_TO_PRIVATE_REFUSED",
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(
      existsSync(join(shared.viewPath, shared.name)),
      "REFERENCE_SOURCE_PUBLIC_TO_PRIVATE_UNPUBLISHED",
    ).toBe(false);
    expect(
      [...pool.records.values()].filter((record) => record.state === "sealed"),
      "REFERENCE_SOURCE_PUBLIC_COPY_RELEASED",
    ).toHaveLength(0);
    grant(telemachus.id, penelope.id);
    const now = await sources.request({
      principalId: telemachus.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(now.domain).toBe("private");
    expect(state.fetches.at(-1)?.token).toBe(TOKEN);
  });
});

describe("validation, refresh and stale fallback", () => {
  test("refresh happens only on request, after the cooldown since the last successful refresh", async () => {
    const { sources, state, repos } = service();
    const penelope = owner();
    const first = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    minutes(4);
    const reused = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(state.resolves, "REFERENCE_SOURCE_COOLDOWN_REUSES").toHaveLength(1);
    expect(reused.refreshedAt).toBe(first.refreshedAt);
    repos.get(PUBLIC)!.tip = "5".repeat(40);
    minutes(2);
    const refreshed = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(refreshed.commit).toBe("5".repeat(40));
    expect(read(first), "REFERENCE_SOURCE_REFRESH_REPUBLISHES").toBe(`${PUBLIC}@${"5".repeat(40)}`);
    expect(refreshed.refreshedAt).toBe(clock);
  });

  test("a failed refresh returns the previous authorized revision as stale without advancing its refresh time", async () => {
    const { sources, state, repos } = service({
      limits: { validationMs: 600_000, refreshMs: 300_000 },
    });
    const penelope = owner();
    const first = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    repos.get(PUBLIC)!.tip = "6".repeat(40);
    state.fetchFailure = new Error("fixture fetch failed");
    minutes(6);
    const stale = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(stale, "REFERENCE_SOURCE_STALE_FALLBACK").toMatchObject({
      stale: true,
      commit: "1".repeat(40),
      error: expect.stringContaining("fixture fetch failed"),
    });
    expect(stale.refreshedAt, "REFERENCE_SOURCE_FAILED_REFRESH_KEEPS_TIMESTAMP").toBe(
      first.refreshedAt,
    );
    expect(read(stale)).toBe(`${PUBLIC}@${"1".repeat(40)}`);
  });

  test("expired validation refuses cached bytes when the fresh check cannot succeed", async () => {
    const { sources, state } = service({ limits: { validationMs: 300_000, refreshMs: 600_000 } });
    const penelope = owner();
    const first = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    first.release();
    minutes(6);
    state.unavailable = true;
    await expect(
      sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_SOURCE_EXPIRED_VALIDATION_REFUSES",
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  test("an outage inside still-valid authority reuses the source explicitly stale", async () => {
    const { sources, state } = service({ limits: { validationMs: 600_000, refreshMs: 60_000 } });
    const penelope = owner();
    await sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" });
    minutes(2);
    state.unavailable = true;
    expect(
      await sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_SOURCE_OUTAGE_INSIDE_AUTHORITY",
    ).toMatchObject({ stale: true, error: "fixture network unavailable" });
  });

  test("a failed acquisition never publishes and releases its staging reservation", async () => {
    const { sources, state, pool } = service();
    const penelope = owner();
    state.checkoutFailure = new Error("fixture checkout failed");
    await expect(
      sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_SOURCE_FAILED_ACQUISITION_REFUSES",
    ).rejects.toThrow("fixture checkout failed");
    expect(
      pool.events.filter((event) => event.operation === "publish"),
      "REFERENCE_SOURCE_FAILED_ACQUISITION_UNPUBLISHED",
    ).toHaveLength(0);
    expect([...pool.records.values()].map((record) => record.state)).toEqual(["reclaimed"]);
    expect(db.query("SELECT COUNT(*) AS n FROM reference_roots").get()).toEqual({ n: 0 });
  });
});

describe("admission, cancellation and eviction", () => {
  test("same-source requests in one domain join a single operation", async () => {
    const { sources, state } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    state.gate = deferred();
    const requests = [penelope.id, telemachus.id, penelope.id, telemachus.id].map((principalId) =>
      sources.request({ principalId, repository: PUBLIC, revision: "main" }),
    );
    await until(() => state.fetches.length > 0);
    state.gate.resolve();
    const leases = await Promise.all(requests);
    expect(state.fetches, "REFERENCE_SOURCE_SINGLE_FLIGHT").toHaveLength(1);
    expect(new Set(leases.map((lease) => lease.commit)).size).toBe(1);
  });

  test("at most two acquisitions run host-wide; readers are not admitted operations", async () => {
    const { sources, state } = service();
    const penelope = owner();
    state.gate = deferred();
    const requests = [
      PUBLIC,
      "https://github.com/odysseus/argo",
      "https://github.com/odysseus/scylla",
    ].map((repository) =>
      sources.request({ principalId: penelope.id, repository, revision: "main" }),
    );
    try {
      await until(() => state.fetches.length >= 2);
      expect(sources.activity(), "REFERENCE_SOURCE_TWO_OPERATIONS").toEqual({
        active: 2,
        waiting: 1,
      });
      expect(state.maxActive).toBe(2);
    } finally {
      state.gate.resolve();
      await Promise.allSettled(requests);
    }
    await Promise.all(requests);
    expect(state.maxActive, "REFERENCE_SOURCE_THIRD_WAITED").toBe(2);
    const resolves = state.resolves.length;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      ),
    );
    expect(state.resolves.length, "REFERENCE_SOURCE_READERS_UNCAPPED").toBe(resolves);
  });

  test("an admitted acquisition completes and publishes while an older one is still stalled", async () => {
    const { sources, state } = service();
    const penelope = owner();
    const ARGO = "https://github.com/odysseus/argo";
    const gates = new Map([
      [PUBLIC, deferred()],
      [ARGO, deferred()],
    ]);
    state.hold = ({ repository }) => gates.get(repository)?.promise;
    let stalledSettled = false;
    const stalled = sources
      .request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
      .finally(() => {
        stalledSettled = true;
      });
    // The stalled acquisition is admitted first, so it is the oldest active operation.
    await until(() => state.fetches.some((call) => call.repository === PUBLIC));
    const moving = sources.request({
      principalId: penelope.id,
      repository: ARGO,
      revision: "main",
    });
    try {
      await until(() => state.fetches.some((call) => call.repository === ARGO));
      expect(sources.activity()).toEqual({ active: 2, waiting: 0 });
      gates.get(ARGO)!.resolve();
      const lease = await Promise.race([moving, Bun.sleep(1_000).then(() => null)]);
      expect(lease, "REFERENCE_SOURCE_INDEPENDENT_PROGRESS").not.toBeNull();
      expect(read(lease!), "REFERENCE_SOURCE_INDEPENDENT_PROGRESS_PUBLISHED").toBe(
        `${ARGO}@${"3".repeat(40)}`,
      );
      expect(stalledSettled, "REFERENCE_SOURCE_STALLED_STILL_RUNNING").toBe(false);
      expect(state.active).toBe(1);
      expect(sources.activity()).toEqual({ active: 1, waiting: 0 });
      gates.get(PUBLIC)!.resolve();
      expect(read(await stalled)).toBe(`${PUBLIC}@${"1".repeat(40)}`);
      expect(sources.activity()).toEqual({ active: 0, waiting: 0 });
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await Promise.allSettled([stalled, moving]);
    }
  });

  test("a full admission queue refuses instead of growing", async () => {
    const { sources, state } = service({ limits: { operations: 1, waiters: 1 } });
    const penelope = owner();
    state.gate = deferred();
    const running = sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    const waiting = sources.request({
      principalId: penelope.id,
      repository: "https://github.com/odysseus/argo",
      revision: "main",
    });
    await until(() => state.fetches.length === 1 && sources.activity().waiting === 1);
    const third = sources.request({
      principalId: penelope.id,
      repository: "https://github.com/odysseus/scylla",
      revision: "main",
    });
    // Failure maximum: the refusal settles first on success; the 50 ms branch names a queue that grew.
    const early = await Promise.race([
      third.then(
        () => "admitted",
        (error: { code?: string }) => error.code ?? "error",
      ),
      Bun.sleep(50).then(() => "waiting"),
    ]);
    state.gate.resolve();
    await Promise.allSettled([running, waiting, third]);
    expect(early, "REFERENCE_SOURCE_QUEUE_BOUNDED").toBe("busy");
  });

  test("cancellation releases staging only after the transport worker stopped, and never publishes", async () => {
    const { sources, state, pool } = service();
    const penelope = owner();
    state.gate = deferred();
    state.settle = deferred();
    const controller = new AbortController();
    const request = sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
      signal: controller.signal,
    });
    await until(() => state.fetches.length === 1);
    controller.abort();
    try {
      await expect(request).rejects.toMatchObject({ code: "cancelled" });
      // The aborted fetch is still tearing down: everything else has run, and the reservation is still held.
      await drain();
      expect(state.events, "REFERENCE_SOURCE_RESERVATION_HELD_WHILE_WORKER_TEARS_DOWN").toEqual([]);
    } finally {
      state.settle.resolve();
      state.gate.resolve();
      await sources.close();
    }
    const settled = state.events.indexOf("fetch-settled"),
      released = state.events.findIndex((event) => event.startsWith("release:"));
    expect(settled, "REFERENCE_SOURCE_RESERVATION_HELD_UNTIL_WORKER_STOPS").toBeGreaterThanOrEqual(
      0,
    );
    expect(released, "REFERENCE_SOURCE_RESERVATION_HELD_UNTIL_WORKER_STOPS").toBeGreaterThan(
      settled,
    );
    expect(pool.events.some((event) => event.operation === "publish")).toBe(false);
  });

  test("revocation cancels in-flight private work and withdraws published private source", async () => {
    const { sources, state, pool } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    const record = grant(telemachus.id, penelope.id);
    state.gate = deferred();
    const request = sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    await until(() => state.fetches.some((call) => call.repository === PRIVATE));
    revokeReferenceGrant(db, {
      brain: BRAIN,
      principalId: telemachus.id,
      id: record.id,
      now: Date.now(),
    });
    await sources.revoke({ grantIds: [record.id], principalIds: [] });
    // Failure maximum: on success the refusal settles first and the 2 s branch is never awaited.
    const outcome = await Promise.race([
      request.then(
        () => "published",
        () => "refused",
      ),
      Bun.sleep(2_000).then(() => "running"),
    ]);
    state.gate.resolve();
    expect(outcome, "REFERENCE_SOURCE_REVOCATION_CANCELS_REFRESH").toBe("refused");
    expect(
      pool.events.some((event) => event.operation === "publish"),
      "REFERENCE_SOURCE_REVOKED_NEVER_PUBLISHED",
    ).toBe(false);
    state.gate = null;
    grant(telemachus.id, penelope.id);
    const published = await sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    published.release();
    revokePrincipal(db, telemachus.id, Date.now());
    await sources.revoke({ grantIds: [], principalIds: [telemachus.id] });
    expect(
      existsSync(join(published.viewPath, published.name)),
      "REFERENCE_SOURCE_PRINCIPAL_REVOCATION_WITHDRAWS",
    ).toBe(false);
  });

  test("capacity evicts the least recently used unleased source and never a leased one", async () => {
    const { sources, pool } = service({ capacityRoots: 2 });
    const penelope = owner();
    const ithaca = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    const argo = await sources.request({
      principalId: penelope.id,
      repository: "https://github.com/odysseus/argo",
      revision: "main",
    });
    // Both readers active: nothing may be evicted.
    await expect(
      sources.request({
        principalId: penelope.id,
        repository: "https://github.com/odysseus/scylla",
        revision: "main",
      }),
      "REFERENCE_SOURCE_LEASED_NOT_EVICTED",
    ).rejects.toMatchObject({ code: "capacity" });
    ithaca.release();
    argo.release();
    minutes(1);
    (
      await sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
    ).release();
    const scylla = await sources.request({
      principalId: penelope.id,
      repository: "https://github.com/odysseus/scylla",
      revision: "main",
    });
    expect(existsSync(join(argo.viewPath, argo.name)), "REFERENCE_SOURCE_LRU_EVICTED").toBe(false);
    expect(read(ithaca), "REFERENCE_SOURCE_RECENT_KEPT").toContain(PUBLIC);
    expect(read(scylla)).toContain("scylla");
    expect([...pool.records.values()].filter((record) => record.state === "sealed")).toHaveLength(
      2,
    );
  });

  test("an active reader keeps the superseded revision until it releases; refresh still proceeds", async () => {
    const { sources, repos, pool } = service();
    const penelope = owner();
    const reader = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    repos.get(PUBLIC)!.tip = "7".repeat(40);
    minutes(6);
    (
      await sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
    ).release();
    expect(
      [...pool.records.values()].filter((record) => record.state === "sealed"),
      "REFERENCE_SOURCE_READER_DOES_NOT_BLOCK_REFRESH",
    ).toHaveLength(2);
    reader.release();
    await until(
      () => [...pool.records.values()].filter((record) => record.state === "sealed").length === 1,
    );
    expect(
      [...pool.records.values()].filter((record) => record.state === "sealed"),
      "REFERENCE_SOURCE_SUPERSEDED_RELEASED_AFTER_READERS",
    ).toHaveLength(1);
  });

  test("restart recovery releases interrupted staging and roots the catalog lost", async () => {
    const first = service();
    const penelope = owner();
    const kept = await first.sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    kept.release();
    await first.pool.poolCreate("00000000-0000-4000-8000-0000000002a1", "source", null, 4096);
    db.query(
      "INSERT INTO reference_roots (id, domain, repository, revision, state, created_at) VALUES ('00000000-0000-4000-8000-0000000002a1', 'public', ?, 'main', 'staging', 1)",
    ).run(PUBLIC);
    await first.pool.poolCreate("00000000-0000-4000-8000-0000000002a2", "source", null, 4096);
    const result = await first.sources.recover();
    expect(result.released.sort(), "REFERENCE_SOURCE_RECOVERY_RELEASES_UNPUBLISHED").toEqual([
      "00000000-0000-4000-8000-0000000002a1",
      "00000000-0000-4000-8000-0000000002a2",
    ]);
    expect(read(kept)).toContain(PUBLIC);
  });

  test("invalid repositories and revisions refuse before any transport", async () => {
    const { sources, state } = service();
    const penelope = owner();
    for (const [repository, revision] of [
      ["ssh://git@github.com/odysseus/ithaca", "main"],
      [PUBLIC, "../main"],
      [PUBLIC, "a".repeat(40)],
      [PUBLIC, "-main"],
      [PUBLIC, "main.lock"],
    ])
      await expect(
        sources.request({ principalId: penelope.id, repository, revision }),
        `${repository} ${revision}`,
      ).rejects.toMatchObject({ code: "invalid" });
    expect(state.resolves).toHaveLength(0);
  });
});

describe("review regressions", () => {
  test("withdrawal removes a leased private root from its view by identity, not only by name", async () => {
    const { sources, pool } = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    grant(telemachus.id, penelope.id);
    const reader = await sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    const root = [...pool.records.values()].find((record) => record.view === reader.view)!.id;
    expect(readdirSync(reader.viewPath)).toContain(root);
    revokePrincipal(db, telemachus.id, Date.now());
    await sources.revoke({ grantIds: [], principalIds: [telemachus.id] });
    expect(readdirSync(reader.viewPath), "REFERENCE_SOURCE_WITHDRAWN_IDENTITY_GONE").not.toContain(
      root,
    );
    expect(pool.records.get(root)?.state, "REFERENCE_SOURCE_LEASED_STORAGE_KEPT").toBe("sealed");
    reader.release();
    await until(() => pool.records.get(root)?.state === "reclaimed");
    expect(pool.records.get(root)?.state).toBe("reclaimed");
  });

  test("private authority is read again after admission and before a lease is returned", async () => {
    const { sources, state } = service({
      limits: { operations: 1, refreshMs: 60_000, validationMs: 600_000 },
    });
    const penelope = owner(),
      telemachus = agent(penelope.id);
    grant(telemachus.id, penelope.id);
    (
      await sources.request({ principalId: telemachus.id, repository: PRIVATE, revision: "main" })
    ).release();
    minutes(2);
    // The private refresh waits for admission behind another operation; its principal is revoked meanwhile.
    state.gate = deferred();
    const holding = sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    await until(() => state.fetches.length > 0);
    const queued = sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    await until(() => sources.activity().waiting === 1);
    expect(sources.activity()).toEqual({ active: 1, waiting: 1 });
    revokePrincipal(db, telemachus.id, Date.now());
    const credentialed = state.resolves.filter(
      (call) => call.repository === PRIVATE && call.token,
    ).length;
    state.gate.resolve();
    await holding;
    await expect(queued).rejects.toMatchObject({ code: "unauthorized" });
    // Not even the credentialed check runs once admission finds the authority gone.
    expect(
      state.resolves.filter((call) => call.repository === PRIVATE && call.token).length,
      "REFERENCE_SOURCE_AUTHORITY_RECHECKED_AFTER_ADMISSION",
    ).toBe(credentialed);
    const eurycleia = agent(penelope.id, "Eurycleia");
    grant(eurycleia.id, penelope.id);
    (
      await sources.request({ principalId: eurycleia.id, repository: PRIVATE, revision: "main" })
    ).release();
    minutes(2);
    // Authority ends during the credentialed check, which then confirms the unchanged commit.
    state.onResolve = (token) => {
      if (token) revokePrincipal(db, eurycleia.id, Date.now());
    };
    await expect(
      sources.request({ principalId: eurycleia.id, repository: PRIVATE, revision: "main" }),
      "REFERENCE_SOURCE_PRIVATE_LEASE_RECHECKED",
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  test("an anonymous fetch denial withdraws public source instead of serving it stale", async () => {
    const { sources, state, repos } = service({
      limits: { validationMs: 600_000, refreshMs: 300_000 },
    });
    const penelope = owner();
    const shared = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    shared.release();
    repos.get(PUBLIC)!.tip = "8".repeat(40);
    state.fetchFailure = new ReferenceTransportError("denied", "reference fetch failed: HTTP 403");
    minutes(6);
    await expect(
      sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" }),
      "REFERENCE_SOURCE_FETCH_DENIAL_WITHDRAWS",
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(existsSync(join(shared.viewPath, shared.name))).toBe(false);
  });

  test("restart recovery withdraws private source whose grant was revoked before the withdrawal ran", async () => {
    const first = service();
    const penelope = owner(),
      telemachus = agent(penelope.id);
    const record = grant(telemachus.id, penelope.id);
    const reader = await first.sources.request({
      principalId: telemachus.id,
      repository: PRIVATE,
      revision: "main",
    });
    reader.release();
    revokeReferenceGrant(db, {
      brain: BRAIN,
      principalId: telemachus.id,
      id: record.id,
      now: Date.now(),
    });
    const restarted = createReferenceSources({
      db,
      pool: first.pool,
      transport: first.transport,
      brain: BRAIN,
      credentials: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN },
      now: () => clock,
    });
    await restarted.recover();
    expect(
      existsSync(join(reader.viewPath, reader.name)),
      "REFERENCE_SOURCE_RECOVERY_WITHDRAWS_REVOKED",
    ).toBe(false);
    expect(readdirSync(reader.viewPath)).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM reference_sources").get()).toEqual({ n: 0 });
  });

  test("restart recovery on a read-only app connection commits every catalog change on the write worker (#5262)", async () => {
    // The hosted app: a file database whose reference writes commit on its
    // worker, and whose own connection is read-only once the worker opens.
    db.close();
    db = createUiDb(join(root, "ui.db"));
    const writer = openSqliteWriter(db);
    registerReferenceWrites(db, writer);
    try {
      const first = service();
      const penelope = owner(),
        telemachus = agent(penelope.id);
      const record = grant(telemachus.id, penelope.id);
      const reader = await first.sources.request({
        principalId: telemachus.id,
        repository: PRIVATE,
        revision: "main",
      });
      reader.release();
      revokeReferenceGrant(db, {
        brain: BRAIN,
        principalId: telemachus.id,
        id: record.id,
        now: Date.now(),
      });
      await first.pool.poolCreate("00000000-0000-4000-8000-0000000002c1", "source", null, 4096);
      db.query(
        "INSERT INTO reference_roots (id, domain, repository, revision, state, created_at) VALUES ('00000000-0000-4000-8000-0000000002c1', 'public', ?, 'main', 'staging', 1)",
      ).run(PUBLIC);
      markAppPhase(db, "boot", { queryOnly: true });
      const restarted = createReferenceSources({
        db,
        pool: first.pool,
        transport: first.transport,
        brain: BRAIN,
        credentials: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN },
        now: () => clock,
      });
      const result = await restarted.recover();
      expect(result.retained, "REFERENCE_RECOVERY_ON_READ_ONLY_CONNECTION_RETAINS_NOTHING").toEqual(
        [],
      );
      expect(result.released, "REFERENCE_RECOVERY_ON_READ_ONLY_CONNECTION_RELEASES").toContain(
        "00000000-0000-4000-8000-0000000002c1",
      );
      expect(
        db.query("SELECT COUNT(*) AS n FROM reference_sources").get(),
        "REFERENCE_RECOVERY_UNBINDS_THROUGH_THE_WRITER",
      ).toEqual({ n: 0 });
      expect(
        db
          .query(
            "SELECT COUNT(*) AS n FROM reference_roots WHERE id = '00000000-0000-4000-8000-0000000002c1'",
          )
          .get(),
        "REFERENCE_RECOVERY_SETTLES_THROUGH_THE_WRITER",
      ).toEqual({ n: 0 });
    } finally {
      await writer.close();
    }
  });

  test("a publication whose reply was lost restores the previous revision's name", async () => {
    const { sources, repos, pool } = service({
      limits: { validationMs: 600_000, refreshMs: 300_000 },
    });
    const penelope = owner();
    const first = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    first.release();
    repos.get(PUBLIC)!.tip = "9".repeat(40);
    const publish = pool.poolPublish;
    let lost = false;
    pool.poolPublish = async (...args) => {
      const record = await publish(...args);
      if (!lost) {
        lost = true;
        throw new Error("fixture reply lost");
      }
      return record;
    };
    minutes(6);
    const stale = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    expect(
      existsSync(join(stale.viewPath, stale.name, "README.md")),
      "REFERENCE_SOURCE_LOST_PUBLICATION_RESTORED",
    ).toBe(true);
    expect(stale.stale).toBe(true);
    expect(read(stale)).toBe(`${PUBLIC}@${"1".repeat(40)}`);
  });

  test("restart recovery resumes an interrupted root deletion", async () => {
    const { sources, pool } = service();
    const record = await pool.poolCreate(
      "00000000-0000-4000-8000-0000000002b1",
      "source",
      null,
      4096,
    );
    record.state = "deleting";
    const result = await sources.recover();
    expect(result.released, "REFERENCE_SOURCE_RECOVERY_RESUMES_DELETION").toContain(record.id);
    expect(pool.records.get(record.id)?.state).toBe("reclaimed");
  });

  test("eviction fences its victim before any await so no new lease reaches a removed path", async () => {
    const { sources, pool } = service({ capacityRoots: 2 });
    const penelope = owner();
    (
      await sources.request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
    ).release();
    minutes(1);
    (
      await sources.request({
        principalId: penelope.id,
        repository: "https://github.com/odysseus/argo",
        revision: "main",
      })
    ).release();
    const unpublish = pool.poolUnpublish,
      paused = deferred();
    let pausing = true;
    pool.poolUnpublish = async (...args) => {
      if (pausing) {
        pausing = false;
        await paused.promise;
      }
      return unpublish(...args);
    };
    const third = sources.request({
      principalId: penelope.id,
      repository: "https://github.com/odysseus/scylla",
      revision: "main",
    });
    await until(() => !pausing);
    const raced = sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    // The raced request runs as far as it can while the eviction is held inside its unpublish.
    await drain();
    paused.resolve();
    const [victim] = await Promise.allSettled([raced, third]);
    expect(
      victim.status === "fulfilled" &&
        existsSync(join(victim.value.viewPath, victim.value.name, "README.md")),
      "REFERENCE_SOURCE_EVICTION_FENCED",
    ).toBe(true);
  });

  test("an already-cancelled request is refused without an unobserved rejection", async () => {
    const { sources } = service();
    const penelope = owner();
    const unobserved: unknown[] = [];
    const track = (reason: unknown) => {
      unobserved.push(reason);
    };
    process.on("unhandledRejection", track);
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(
        sources.request({
          principalId: penelope.id,
          repository: PUBLIC,
          revision: "main",
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ code: "cancelled" });
      // Bun reports an unhandled rejection once the microtask queue drains, so a macrotask comes after it.
      await drain();
      expect(unobserved, "REFERENCE_SOURCE_ABORTED_REQUEST_OBSERVED").toEqual([]);
      expect(sources.activity()).toEqual({ active: 0, waiting: 0 });
    } finally {
      process.off("unhandledRejection", track);
    }
  });

  test("close drains in-flight settle(), withdrawals, exposing, and revalidations within shutdown grace without late writes (#5129)", async () => {
    const warnings: string[] = [];
    const log = {
      emit(record: { body?: unknown }) {
        warnings.push(String(record.body ?? ""));
      },
    } as never;

    // 1. In-flight settle() from lease release must drain before close() resolves (no late write on closed db).
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport, repos } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-settle"));
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 600_000, refreshMs: 300_000 },
      });
      const first = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      // Advance clock and tip so a second request supersedes the first root while first lease is still held.
      repos.get(PUBLIC)!.tip = "9".repeat(40);
      clock += 6 * 60_000;
      const second = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      second.release();

      // Hold pool.poolRelease so settle() triggered by first.release() is still in flight when close() runs.
      const releaseGate = deferred();
      let enteredRelease = false;
      const realRelease = pool.poolRelease;
      pool.poolRelease = async (...args) => {
        enteredRelease = true;
        await releaseGate.promise;
        return realRelease(...args);
      };

      first.release();
      await until(() => enteredRelease);

      let closedResolved = false;
      const closing = sources.close().then(() => {
        closedResolved = true;
      });
      await drain();
      expect(closedResolved, "CLOSE_WAITS_FOR_IN_FLIGHT_SETTLE").toBe(false);
      releaseGate.resolve();
      await closing;
      localDb.close();
      await drain();
      expect(warnings, "NO_LATE_SETTLE_WARNING_AFTER_CLOSE").toEqual([]);
    }

    // 2. In-flight revalidation is aborted & drained by close(), and a stalled transport honoring/ignoring abort never writes after grace expires.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport, repos } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-reval"));
      const revalGate = deferred();
      let enteredReval = false;
      const baseResolve = transport.resolve;
      let holdNextResolve = false;
      transport.resolve = async (input) => {
        if (holdNextResolve) {
          enteredReval = true;
          await revalGate.promise;
        }
        return baseResolve(input);
      };
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 60_000, refreshMs: 30_000 },
      });
      const lease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      lease.release();
      // Lapse validation so bindViews triggers revalidate(), then cancel the bind so revalidation continues in background.
      clock += 45_000;
      holdNextResolve = true;
      const bindAbort = new AbortController();
      const binding = sources.bindable(penelope.id, bindAbort.signal).catch(() => {});
      await until(() => enteredReval);
      bindAbort.abort();
      await binding;

      // Close with a bounded shutdown signal; stalled transport that ignores signal must not hang close past grace.
      const grace = new AbortController();
      let closedResolved = false;
      const closing = sources.close(grace.signal).then(() => {
        closedResolved = true;
      });
      await drain();
      expect(closedResolved, "CLOSE_WAITS_FOR_REVALIDATION_WITHIN_GRACE").toBe(false);
      grace.abort(new Error("grace elapsed"));
      await closing;
      expect(closedResolved, "CLOSE_BOUNDED_BY_GRACE_SIGNAL").toBe(true);
      localDb.close();

      // Even if the stalled network call resolves AFTER close() and db.close(), no late DB access or warning fires.
      repos.get(PUBLIC)!.tip = "1".repeat(40);
      revalGate.resolve();
      await drain();
      await drain();
      expect(warnings, "NO_LATE_REVALIDATION_WRITE_AFTER_CLOSE").toEqual([]);
    }

    // 3. In-flight withdrawal / exposing work drains before close() resolves.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const telemachus = createPrincipal(localDb, {
        authMethod: "delegated",
        label: "Telemachus",
        createdBy: penelope.id,
        ttlSeconds: 7 * DAY,
      });
      const grantRecord = createReferenceGrant(localDb, {
        brain: BRAIN,
        principalId: telemachus.id,
        repositoryPrefix: "https://github.com/odysseus",
        credential: "BRAIN_UI_SYNC_GITHUB_TOKEN",
        createdBy: penelope.id,
        now: Date.now(),
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-withdraw"));
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN },
        log,
        now: () => clock,
      });
      const lease = await sources.request({
        principalId: telemachus.id,
        repository: PRIVATE,
        revision: "main",
      });
      lease.release();

      const unpublishGate = deferred();
      let enteredUnpublish = false;
      const realUnpublish = pool.poolUnpublish;
      pool.poolUnpublish = async (...args) => {
        enteredUnpublish = true;
        await unpublishGate.promise;
        return realUnpublish(...args);
      };

      revokeReferenceGrant(localDb, {
        brain: BRAIN,
        principalId: telemachus.id,
        id: grantRecord.id,
        now: Date.now(),
      });
      const revoking = sources.revoke({
        grantIds: [grantRecord.id],
        principalIds: [telemachus.id],
      });
      await until(() => enteredUnpublish);
      expect(enteredUnpublish).toBe(true);

      let closedResolved = false;
      const closing = sources.close().then(() => {
        closedResolved = true;
      });
      await drain();
      expect(closedResolved, "CLOSE_WAITS_FOR_WITHDRAWAL_AND_EXPOSING").toBe(false);
      unpublishGate.resolve();
      await Promise.all([closing, revoking]);
      localDb.close();
      await drain();
      expect(warnings, "NO_LATE_WITHDRAWAL_WARNING_AFTER_CLOSE").toEqual([]);
    }

    const spyLateAccess = (localDb: Database, pool: ReturnType<typeof referencePoolDouble>) => {
      let lateDbQueries = 0,
        latePoolCalls = 0;
      const origQuery = localDb.query.bind(localDb);
      localDb.query = ((...args: Parameters<typeof localDb.query>) => {
        lateDbQueries++;
        return origQuery(...args);
      }) as typeof localDb.query;
      const origRelease = pool.poolRelease,
        origWithdraw = pool.poolWithdraw,
        origUnpublish = pool.poolUnpublish,
        origPublish = pool.poolPublish;
      pool.poolRelease = async (...args) => {
        latePoolCalls++;
        return origRelease(...args);
      };
      pool.poolWithdraw = async (...args) => {
        latePoolCalls++;
        return origWithdraw(...args);
      };
      pool.poolUnpublish = async (...args) => {
        latePoolCalls++;
        return origUnpublish(...args);
      };
      pool.poolPublish = async (...args) => {
        latePoolCalls++;
        return origPublish(...args);
      };
      return () => ({ lateDbQueries, latePoolCalls });
    };

    // 4. Stalled acquire() catch path past grace expiry never touches db or pool once close() marks abandoned.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport, repos } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-abandoned"));
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 60_000, refreshMs: 30_000 },
      });
      const firstLease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      firstLease.release();

      // Advance commit & lapse refresh so a new request enters acquire() -> poolPublish, which we stall and reject after grace expires.
      repos.get(PUBLIC)!.tip = "2".repeat(40);
      clock += 35_000;
      const publishGate = Promise.withResolvers<void>();
      let enteredPublish = false;
      const realPublish = pool.poolPublish;
      pool.poolPublish = async (...args) => {
        enteredPublish = true;
        await publishGate.promise;
        return realPublish(...args);
      };
      const req = sources
        .request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
        .catch(() => {});
      await until(() => enteredPublish);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      // Reject the stalled poolPublish after db.close(); acquire()'s catch cleanup must not touch DB or pool.
      publishGate.reject(new Error("pool stopped after grace"));
      await req;
      await drain();
      await drain();
      expect(late(), "NO_LATE_ACQUIRE_CLEANUP_AFTER_ABANDONED_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
    }

    // 5. Stalled suspendSource() inside exposing past grace expiry never touches db or pool after close().
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport, repos } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-suspend"));
      const baseResolve = transport.resolve;
      let failResolve = false;
      transport.resolve = async (input) =>
        failResolve ? { ok: false, reason: "unavailable", detail: "storm" } : baseResolve(input);
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 60_000, refreshMs: 30_000 },
      });
      // Hold the first lease while acquiring a second commit so reference_roots holds 2 rows for this source when suspendSource() runs.
      const firstLease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      repos.get(PUBLIC)!.tip = "2".repeat(40);
      clock += 35_000;
      const secondLease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      secondLease.release();

      // Lapse validation and fail revalidation so bindable() enters suspendSource() -> hideRecordedRoot() on the first root while a second root remains.
      clock += 45_000;
      failResolve = true;
      const withdrawGate = deferred();
      let enteredWithdraw = false;
      const realWithdraw = pool.poolWithdraw;
      pool.poolWithdraw = async (...args) => {
        if (!enteredWithdraw) {
          enteredWithdraw = true;
          await withdrawGate.promise;
        }
        return realWithdraw(...args);
      };
      const bindAbort = new AbortController();
      const binding = sources.bindable(penelope.id, bindAbort.signal).catch(() => {});
      await until(() => enteredWithdraw);
      bindAbort.abort();
      await binding;

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      // Without the abandoned check in suspendSource(), resolving the first withdraw advances to hideRecordedRoot() on the second root.
      withdrawGate.resolve();
      await drain();
      await drain();
      expect(late(), "NO_LATE_SUSPEND_ACCESS_AFTER_ABANDONED_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
      firstLease.release();
    }

    // 6. Active bindable() without caller abort is cancelled & drained by close() before db.close(), never querying row()/suspendSource() late.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-bindable-reval"));
      const revalGate = deferred();
      let enteredReval = false;
      let holdNext = false;
      const baseResolve = transport.resolve;
      transport.resolve = async (input) => {
        if (holdNext) {
          enteredReval = true;
          await revalGate.promise;
          return { ok: false, reason: "unavailable", detail: "storm" };
        }
        return baseResolve(input);
      };
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 60_000, refreshMs: 30_000 },
      });
      const firstLease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      firstLease.release();

      clock += 45_000;
      holdNext = true;
      let bindError: unknown = null;
      const binding = sources.bindable(penelope.id).catch((err) => {
        bindError = err;
      });
      await until(() => enteredReval);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      await binding;
      expect(bindError, "BINDABLE_CANCELLED_ON_CLOSE").toMatchObject({ code: "cancelled" });
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      revalGate.resolve();
      await drain();
      await drain();
      expect(late(), "NO_LATE_BINDABLE_REVAL_ACCESS_AFTER_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
    }

    // 7. bindable() stalled in poolView() past grace expiry never writes sourceOpenView after close() and db.close().
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-bindable-view"));
      const viewGate = deferred();
      let enteredView = false;
      const realView = pool.poolView;
      pool.poolView = async (...args) => {
        enteredView = true;
        await viewGate.promise;
        return realView(...args);
      };
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
      });
      let bindError: unknown = null;
      const binding = sources.bindable(penelope.id).catch((err) => {
        bindError = err;
      });
      await until(() => enteredView);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      viewGate.resolve();
      await binding;
      await drain();
      await drain();
      expect(bindError, "BINDABLE_REJECTED_WITH_UNAVAILABLE_AFTER_POOL_VIEW_CLOSE").toMatchObject({
        code: "unavailable",
      });
      expect(late(), "NO_LATE_SOURCE_OPEN_VIEW_WRITE_AFTER_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
    }

    // 8. Stalled poolCreate rejecting with capacity past grace expiry never runs evictOne/sourceStage on closed DB.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-capacity"));
      const createGate = Promise.withResolvers<void>();
      let enteredCreate = false;
      const realCreate = pool.poolCreate;
      pool.poolCreate = async (...args) => {
        enteredCreate = true;
        await createGate.promise;
        return realCreate(...args);
      };
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
      });
      const req = sources
        .request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
        .catch(() => {});
      await until(() => enteredCreate);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      createGate.reject(Object.assign(new Error("no room"), { code: "capacity" }));
      await req;
      await drain();
      await drain();
      expect(late(), "NO_LATE_CAPACITY_EVICTION_AFTER_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
    }

    // 9. In-flight revoke() stops cleanly on abandoned without querying a closed DB past grace expiry.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const telemachus = createPrincipal(localDb, {
        authMethod: "delegated",
        label: "Telemachus",
        createdBy: penelope.id,
        ttlSeconds: 7 * DAY,
      });
      const grantRecord = createReferenceGrant(localDb, {
        brain: BRAIN,
        principalId: telemachus.id,
        repositoryPrefix: "https://github.com/odysseus",
        credential: "BRAIN_UI_SYNC_GITHUB_TOKEN",
        createdBy: penelope.id,
        now: Date.now(),
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-revoke"));
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: { BRAIN_UI_SYNC_GITHUB_TOKEN: TOKEN },
        log,
        now: () => clock,
      });
      const firstLease = await sources.request({
        principalId: telemachus.id,
        repository: PRIVATE,
        revision: "main",
      });
      firstLease.release();

      const unpublishGate = deferred();
      let enteredUnpublish = false;
      const realUnpublish = pool.poolUnpublish;
      pool.poolUnpublish = async (...args) => {
        enteredUnpublish = true;
        await unpublishGate.promise;
        return realUnpublish(...args);
      };

      revokeReferenceGrant(localDb, {
        brain: BRAIN,
        principalId: telemachus.id,
        id: grantRecord.id,
        now: Date.now(),
      });
      let revokeError: unknown = null;
      const revoking = sources
        .revoke({ grantIds: [grantRecord.id], principalIds: [telemachus.id] })
        .catch((err) => {
          revokeError = err;
        });
      await until(() => enteredUnpublish);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      unpublishGate.resolve();
      await revoking;
      await drain();
      expect(revokeError, "REVOKE_EXITS_CLEANLY_ON_ABANDONED").toBeNull();
      expect(late(), "NO_LATE_REVOKE_ACCESS_AFTER_ABANDONED_CLOSE").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
      expect(warnings).toEqual([]);
    }

    // 10. Public request() restoring a suspended source rejects & releases its lease if close(signal) runs during restore().
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-public-restore"));
      const baseResolve = transport.resolve;
      let failResolve = false;
      transport.resolve = async (input) =>
        failResolve ? { ok: false, reason: "unavailable", detail: "storm" } : baseResolve(input);
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
        limits: { validationMs: 60_000, refreshMs: 30_000 },
      });
      const firstLease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision: "main",
      });
      firstLease.release();

      // Suspend the public source via a failed bind revalidation.
      clock += 45_000;
      failResolve = true;
      await sources.bindable(penelope.id);
      failResolve = false;

      // Now request the public source again so operate() validates the same commit and restored() calls poolPublish().
      const restoreGate = deferred();
      let enteredRestorePublish = false;
      const realPublish = pool.poolPublish;
      pool.poolPublish = async (...args) => {
        enteredRestorePublish = true;
        await restoreGate.promise;
        return realPublish(...args);
      };
      let restoreResult: unknown = "pending";
      let restoreError: unknown = null;
      const req = sources
        .request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
        .then(
          (l) => {
            restoreResult = l;
            l.release();
          },
          (err) => {
            restoreError = err;
          },
        );
      await until(() => enteredRestorePublish);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      localDb.close();

      restoreGate.resolve();
      await req;
      expect(restoreResult, "PUBLIC_RESTORE_DOES_NOT_RETURN_LEASE_ON_CLOSED_SERVICE").toBe(
        "pending",
      );
      expect(restoreError, "PUBLIC_RESTORE_REJECTS_CLOSED").toMatchObject({ code: "unavailable" });
      expect(warnings, "NO_LATE_PUBLIC_RESTORE_WARNING").toEqual([]);
    }

    // 11. Stalled fetch resolving past grace expiry never invokes transport.checkout() on an abandoned root.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-fetch-checkout"));
      const fetchGate = deferred();
      let enteredFetch = false;
      let lateCheckouts = 0;
      const baseFetch = transport.fetch,
        baseCheckout = transport.checkout;
      transport.fetch = async (input) => {
        enteredFetch = true;
        await fetchGate.promise;
        return baseFetch(input);
      };
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
      });
      const req = sources
        .request({ principalId: penelope.id, repository: PUBLIC, revision: "main" })
        .catch(() => {});
      await until(() => enteredFetch);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      transport.checkout = async (input) => {
        lateCheckouts++;
        return baseCheckout(input);
      };
      const late = spyLateAccess(localDb, pool);
      localDb.close();

      fetchGate.resolve();
      await req;
      await drain();
      expect(lateCheckouts, "NO_LATE_CHECKOUT_AFTER_ABANDONED_FETCH").toBe(0);
      expect(late(), "NO_LATE_DB_OR_POOL_AFTER_ABANDONED_FETCH").toEqual({
        lateDbQueries: 0,
        latePoolCalls: 0,
      });
    }

    // 12. Stalled nativeRoot() pagination in settleView() stops after close(signal) abandons instead of fetching page.next.
    {
      const localDb = createUiDb(":memory:");
      const penelope = createPrincipal(localDb, {
        authMethod: "password",
        label: "Penelope",
        ttlSeconds: 30 * DAY,
      });
      const { transport } = scripted();
      const pool = referencePoolDouble(join(root, "pool-close-native-root"));
      const sources = createReferenceSources({
        db: localDb,
        pool,
        transport,
        brain: BRAIN,
        credentials: {},
        log,
        now: () => clock,
      });
      // Seed an orphan staging row in reference_roots so settleView() calls nativeRoot() -> pool.listPoolRecovery().
      localDb
        .query(
          "INSERT INTO reference_roots (id, domain, repository, revision, state, created_at) VALUES (?, 'public', ?, 'main', 'staging', ?)",
        )
        .run("orphan-staging-root", PUBLIC, clock);

      const pageGate = deferred();
      let pageCalls = 0;
      pool.listPoolRecovery = async (after) => {
        pageCalls++;
        if (after === null) {
          await pageGate.promise;
          return { records: [], next: "page-2" };
        }
        return { records: [], next: null };
      };
      const binding = sources.bindable(penelope.id).catch(() => {});
      await until(() => pageCalls === 1);

      const grace = new AbortController();
      const closing = sources.close(grace.signal);
      await drain();
      grace.abort(new Error("grace elapsed"));
      await closing;
      localDb.close();

      pageGate.resolve();
      await binding;
      await drain();
      await drain();
      expect(pageCalls, "NO_LATE_LIST_POOL_RECOVERY_PAGINATION_AFTER_ABANDONED_CLOSE").toBe(1);
    }
  });
});

test("unmanaged bind expiry keeps no fence once nothing holds its sources, and a lease released before it is refused by its durable generation (#5398)", async () => {
  const { sources, state } = service({ limits: { validationMs: 600_000, refreshMs: 900_000 } });
  const penelope = owner();
  const revisions = ["main", ...Array.from({ length: 8 }, (_, i) => `voyage-${i}`)];
  try {
    const released: ReferenceSourceLease[] = [];
    for (const revision of revisions) {
      const lease = await sources.request({
        principalId: penelope.id,
        repository: PUBLIC,
        revision,
      });
      lease.release();
      released.push(lease);
    }
    const held = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: "main",
    });
    // Inside the bind margin, still valid, and the check cannot renew it: bind preparation fences each source's current validation.
    clock += 600_000 - 30_000;
    state.unavailable = true;
    await sources.bindable(penelope.id);
    state.unavailable = false;
    expect(() => held.assertAuthority(), "A_HELD_LEASE_IS_REFUSED_AFTER_BIND_EXPIRY").toThrow(
      "A newer observation invalidated this source's authority.",
    );
    expect(sources.authorityFenceKeys(), "ONLY_THE_HELD_SOURCE_KEEPS_ITS_FENCE").toBe(1);
    held.release();
    expect(sources.authorityFenceKeys(), "UNMANAGED_FENCES_RETURN_TO_EMPTY").toBe(0);
    // A fresh validation restores the same root; the lease released before the fence still names it.
    const victim = released[1]!;
    const renewed = await sources.request({
      principalId: penelope.id,
      repository: PUBLIC,
      revision: victim.revision,
    });
    try {
      expect(renewed.rootId, "REVALIDATION_RESTORES_THE_SAME_ROOT").toBe(victim.rootId);
      expect(
        () => victim.assertAuthority(),
        "A_RELEASED_LEASE_IS_REFUSED_BY_ITS_DURABLE_GENERATION_AFTER_ITS_KEY_IS_FORGOTTEN",
      ).toThrow("A newer durable observation invalidated this source's authority.");
      expect(() => renewed.assertAuthority(), "THE_RENEWED_LEASE_STAYS_VALID").not.toThrow();
    } finally {
      renewed.release();
    }
  } finally {
    await sources.close();
  }
});
