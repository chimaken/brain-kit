import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEgressProxy } from "../../host-runtime/src/server/egress-proxy";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { prepareRelayedEgress } from "../src/ws/session-run/backend-entry";
import type { TurnRun } from "../src/ws/session-run/types";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence";
import { createGitHubReferenceAccess } from "../src/brain/github-reference-access";
import { githubReferenceRepository } from "../src/brain/github-reference-identity";
import { createReferenceSources, ReferenceSourceError } from "../src/brain/reference-source";
import type { ReferenceTransport } from "../src/brain/reference-transport";
import { createUiDb } from "../src/db/client";
import { createPrincipal, revokePrincipal } from "../src/db/principals";
import { createReferenceGrant, revokeReferenceGrant } from "../src/db/reference-grants";
import { fixtureTls } from "./fixtures/fixture-tls";
import { referencePoolDouble } from "./helpers/reference-pool-double";
import { createReferenceTools } from "../src/brain/reference-tools";
import { openSqliteWriter } from "../src/db/write-worker";
import { registerReferenceWrites } from "../src/brain/reference-writes";
import { createReferenceWorktrees } from "../src/brain/reference-worktrees";
import { sourceWrites } from "../src/brain/reference-source-writes";
import * as probe from "./fixtures/write-worker-probe";
import { until } from "../../../tests/helpers/until";

const repository = "https://github.com/odysseus/ithaca",
  commit = "a".repeat(40),
  tree = "b".repeat(40),
  brain = "ithaca-brain";
let root: string, tls: ReturnType<typeof fixtureTls>;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-managed-source-"));
  tls = fixtureTls(root, ["api.github.com"]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function fixture(
  options: { private?: boolean; worker?: boolean; repository?: string; neighbor?: boolean } = {},
) {
  const fixtureRepository = options.repository ?? repository,
    location = githubReferenceRepository(fixtureRepository);
  const directory = mkdtempSync(join(root, "source-")),
    db = createUiDb(join(directory, "ui.db"));
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 3600,
  });
  const other = createPrincipal(db, {
    authMethod: "password",
    label: "Telemachus",
    ttlSeconds: 3600,
  });
  const writer = options.worker ? openSqliteWriter(db) : undefined;
  if (writer) registerReferenceWrites(db, writer);
  const credentials: Record<string, string | undefined> = {
    GITHUB_TOKEN: "odysseus-fixture-token",
  };
  const metadata: string[] = [],
    metadataPaths: string[] = [],
    git: unknown[] = [];
  const state = {
    metadataClockStep: 0,
    current: true,
    ownerId: 201,
    clock: Date.now(),
    fetches: 0,
    private: options.private ?? false,
    status: 200,
    invalidAt: 0,
    invalidJsonAt: 0,
    endOnPrivateMetadata: false,
    commit,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    fetch(request) {
      metadata.push(request.headers.get("authorization") ?? "anonymous");
      state.clock += state.metadataClockStep;
      metadataPaths.push(new URL(request.url).pathname);
      if (metadata.length === state.invalidJsonAt)
        return new Response("{", { headers: { "content-type": "application/json" } });
      if (metadata.length === state.invalidAt) return Response.json({ id: "invalid" });
      if (state.status !== 200) return new Response(null, { status: state.status });
      if (state.private && !request.headers.has("authorization"))
        return new Response(null, { status: 404 });
      if (state.endOnPrivateMetadata && request.headers.has("authorization")) state.current = false;
      const selected =
        options.neighbor && new URL(request.url).pathname === "/repos/odysseus/ithaca"
          ? githubReferenceRepository(repository)
          : location;
      return Response.json({
        id: selected.repository === "ithaca" ? 101 : 102,
        owner: { id: state.ownerId, login: "Odysseus" },
        name: selected.repository,
        full_name: `Odysseus/${selected.repository}`,
        clone_url: selected.cloneUrl,
        url: selected.metadataUrl,
        private: state.private,
      });
    },
  });
  const records: unknown[] = [];
  const egress = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    outwardHosts: [],
    maxBytes: 4 * 1048576,
    observe(value) {
      records.push(value);
    },
  });
  const secondEgress = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    outwardHosts: [],
    maxBytes: 4 * 1048576,
    observe() {},
  });
  const transport: ReferenceTransport = {
    async resolve(input) {
      git.push(input);
      return { ok: true, commit: state.commit, ref: `refs/heads/${input.revision}` };
    },
    async fetch(input) {
      git.push(input);
      state.fetches++;
      writeFileSync(join(input.root, "README.md"), "Odysseus charts Ithaca on 2026-07-12.\n");
      writeFileSync(join(input.root, ".reference-commit"), state.commit);
      return { commit: state.commit };
    },
    async checkout() {},
    async tree() {
      return tree;
    },
  };
  const pool = referencePoolDouble(join(directory, "pool"));
  const access = (database = db) =>
    createGitHubReferenceAccess({
      db: database,
      brain,
      credentials,
      transport,
      now: () => state.clock,
      wireTransport: {
        ca: readFileSync(tls.ca, "utf8"),
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        connect: (() => connect({ host: "127.0.0.1", port: server.port! })) as typeof connect,
      },
    });
  const github = access();
  const sourceOptions = {
    db,
    pool,
    transport,
    brain,
    credentials: { GITHUB_TOKEN: "odysseus-fixture-token" },
    github,
    now: () => state.clock,
  };
  const sources = createReferenceSources(sourceOptions);
  const grant = (repositoryPrefix = fixtureRepository) =>
    createReferenceGrant(db, {
      brain,
      principalId: owner.id,
      createdBy: owner.id,
      repositoryPrefix,
      credential: "GITHUB_TOKEN",
      metadataCredentialRecipient: "https://api.github.com",
      now: Date.now(),
    });
  const request = (principalId = owner.id, turnId = "odysseus-turn", proxy = egress) => {
    const input = {
      repository: fixtureRepository,
      revision: "main",
      principalId,
      acquisition: { turnId, egress: proxy, current: () => state.current },
    };
    return sources.request(input);
  };
  return {
    sources,
    sourceOptions,
    request,
    db,
    writer,
    pool,
    transport,
    github,
    credentials,
    owner,
    other,
    grant,
    state,
    egress,
    secondEgress,
    metadata,
    metadataPaths,
    git,
    records,
    restart(database: ReturnType<typeof createUiDb>) {
      return createReferenceSources({ ...sourceOptions, db: database, github: access(database) });
    },
    databasePath: join(directory, "ui.db"),
    async close() {
      await sources.close();
      await writer?.close();
      egress.stop();
      secondEgress.stop();
      server.stop(true);
      db.close();
    },
  };
}

test("managed source publishes actual metadata, turn bytes and sealed root/tree facts in one catalog transaction", async () => {
  const f = await fixture();
  try {
    const lease = await f.request();
    try {
      expect(readFileSync(join(lease.viewPath, lease.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      const record = f.pool.records.get(lease.rootId)!;
      expect(
        f.db.query("SELECT * FROM reference_acquisitions WHERE root_id = ?").get(lease.rootId),
        "REFERENCE_MANAGED_ROOT_MAPPING",
      ).toMatchObject({
        brain,
        principal_id: f.owner.id,
        turn_id: "odysseus-turn",
        repository_id: "101",
        owner_id: "201",
        owner: "odysseus",
        repository_name: "ithaca",
        ref: "refs/heads/main",
        commit_id: commit,
        tree_id: tree,
        native_root_id: record.root!.rootId,
        native_uuid: record.root!.uuid,
        native_generation: record.root!.otransid,
        grant_id: null,
      });
      expect(f.egress.usedBytes(), "REFERENCE_SOURCE_CHARGES_ACTUAL_TURN").toBeGreaterThan(0);
      expect(f.metadata, "REFERENCE_SOURCE_FINAL_IDENTITY_REVALIDATED").toEqual([
        "anonymous",
        "anonymous",
      ]);
      expect(
        f.git.every((input) => (input as { wire?: unknown }).wire !== undefined),
        "REFERENCE_SOURCE_NEVER_BYPASSES_WIRE",
      ).toBe(true);
    } finally {
      lease.release();
    }
  } finally {
    await f.close();
  }
});

test("managed GitHub requests without an admitted turn budget refuse before any source transport", async () => {
  const f = await fixture();
  try {
    await expect(
      f.sources.request({ principalId: f.owner.id, repository, revision: "main" }),
      "REFERENCE_SOURCE_REQUIRES_REAL_TURN",
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(f.git).toEqual([]);
    expect(f.metadata).toEqual([]);
  } finally {
    await f.close();
  }
});

test("managed acquisition refuses a keeper without permanent withdrawal before fetching source bytes", async () => {
  const f = await fixture(),
    create = f.pool.poolCreate;
  f.pool.poolCreate = async (...args) => {
    const record = await create(...args);
    delete record.publicationRevoked;
    return record;
  };
  try {
    await expect(
      f.request(),
      "MANAGED_SOURCE_REQUIRES_NATIVE_WITHDRAWAL_SUPPORT",
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(f.state.fetches).toBe(0);
    expect(f.pool.events.filter((event) => event.operation === "publish")).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a cached shared root still uses the requesting principal and turn's own metadata budget", async () => {
  const f = await fixture();
  try {
    const first = await f.request();
    const second = await f.request(f.other.id, "telemachus-turn", f.secondEgress);
    try {
      expect(first.rootId).toBe(second.rootId);
      expect(
        second.identityObservation,
        "CACHED_ROOT_RETAINS_REQUESTING_TURN_IDENTITY",
      ).toMatchObject({
        brain,
        principalId: f.other.id,
        turnId: "telemachus-turn",
        rootId: second.rootId,
        identity: { repositoryId: "101", ownerId: "201" },
        ref: "refs/heads/main",
        commit,
      });
      expect(second.identityObservation!.operationId).not.toBe(
        first.identityObservation!.operationId,
      );
      expect(Object.isFrozen(second.identityObservation)).toBe(true);
      expect(Object.isFrozen(second.identityObservation!.identity)).toBe(true);
      expect(f.state.fetches).toBe(1);
      expect(
        f.secondEgress.usedBytes(),
        "REFERENCE_SOURCE_CACHE_CANNOT_BORROW_TURN_BUDGET",
      ).toBeGreaterThan(0);
      expect(f.metadata).toHaveLength(4);
    } finally {
      first.release();
      second.release();
    }
  } finally {
    await f.close();
  }
});

for (const phase of ["fetch", "seal"] as const)
  for (const { owner, refresh } of [
    { owner: "same service", refresh: false },
    { owner: "another service", refresh: false },
    { owner: "another service", refresh: true },
  ] as const)
    test(`a concurrent bind from ${owner} preserves an unpublished managed source during ${phase}${refresh ? " with an expired source" : ""}`, async () => {
      const f = await fixture(),
        otherDb = createUiDb(f.databasePath),
        otherSources = f.restart(otherDb);
      let previousRoot: string | undefined;
      if (refresh) {
        const previous = await f.request();
        previousRoot = previous.rootId;
        previous.release();
        f.state.clock += 400_000;
        f.state.commit = "c".repeat(40);
      }
      const arrived = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>(),
        fetch = f.transport.fetch,
        seal = f.pool.poolSeal;
      const pause = async () => {
        arrived.resolve();
        await resume.promise;
      };
      if (phase === "fetch")
        f.transport.fetch = async (input) => {
          const result = await fetch(input);
          await pause();
          return result;
        };
      else
        f.pool.poolSeal = async (...args) => {
          const result = await seal(...args);
          await pause();
          return result;
        };
      const pending = f.request().then(
        (lease) => ({ lease, error: undefined }),
        (error) => ({ lease: undefined, error }),
      );
      try {
        await arrived.promise;
        const staging = [...f.pool.records.values()].find(
          (record) => record.purpose === "source" && record.id !== previousRoot,
        )!;
        expect(staging.view).toBeNull();
        expect(staging.publicationRevoked).toBe(false);
        const view = await (owner === "same service" ? f.sources : otherSources).bindable(
          f.other.id,
        );
        expect(existsSync(join(view.public, staging.id, "README.md"))).toBe(false);
        expect(staging.publicationRevoked, "BIND_PRESERVES_UNPUBLISHED_SOURCE_AUTHORITY").toBe(
          false,
        );
        resume.resolve();
        const result = await pending;
        expect(
          result.error,
          "CONCURRENT_BIND_DOES_NOT_CANCEL_VALID_SOURCE_PUBLICATION",
        ).toBeUndefined();
        expect(result.lease!.rootId).toBe(staging.id);
        expect(existsSync(join(view.public, result.lease!.name, "README.md"))).toBe(true);
      } finally {
        resume.resolve();
        const result = await pending;
        result.lease?.release();
        f.transport.fetch = fetch;
        f.pool.poolSeal = seal;
        await otherSources.close();
        otherDb.close();
        await f.close();
      }
    });

test("a bind withdraws staging already exposed without a source catalog receipt", async () => {
  const f = await fixture();
  let held: Awaited<ReturnType<typeof f.request>> | undefined;
  try {
    held = await f.request();
    // Reconstruct the durable state after native publication but before its
    // catalog receipt: the sealed root is in a view and its row is staging.
    f.db.query("DELETE FROM reference_sources WHERE root_id = ?").run(held.rootId);
    f.db.query("DELETE FROM reference_acquisitions WHERE root_id = ?").run(held.rootId);
    f.db.query("UPDATE reference_roots SET state = 'staging' WHERE id = ?").run(held.rootId);
    expect(existsSync(join(held.viewPath, held.rootId, "README.md"))).toBe(true);
    await f.sources.bindable(f.other.id);
    expect(
      existsSync(join(held.viewPath, held.rootId, "README.md")),
      "PUBLISHED_STAGING_ROOT_MUST_BE_HIDDEN_BEFORE_BIND",
    ).toBe(false);
    expect(existsSync(join(held.viewPath, held.name, "README.md"))).toBe(false);
    expect(f.pool.records.get(held.rootId)!.publicationRevoked).toBe(true);
  } finally {
    held?.release();
    await f.close();
  }
});

test("a publisher cannot commit a fresh lease after another service retires its exposed staging root", async () => {
  const f = await fixture(),
    otherDb = createUiDb(f.databasePath),
    otherSources = f.restart(otherDb);
  const arrived = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>(),
    publish = f.pool.poolPublish;
  f.pool.poolPublish = async (...args) => {
    const record = structuredClone(await publish(...args));
    arrived.resolve();
    await resume.promise;
    return record;
  };
  const pending = f.request().then(
    (lease) => ({ lease, error: undefined }),
    (error) => ({ lease: undefined, error }),
  );
  try {
    await arrived.promise;
    await otherSources.bindable(f.other.id);
    resume.resolve();
    const result = await pending;
    expect(result.lease, "RETIRED_STAGING_CANNOT_COMMIT_AN_AUTHORITATIVE_LEASE").toBeUndefined();
    expect(result.error).toMatchObject({ code: "unavailable" });
    expect(f.db.query("SELECT root_id FROM reference_sources").get()).toBeNull();
  } finally {
    resume.resolve();
    const result = await pending;
    result.lease?.release();
    f.pool.poolPublish = publish;
    await otherSources.close();
    otherDb.close();
    await f.close();
  }
});

for (const wait of ["seal", "native-publication"] as const)
  test(`an older managed acquisition cannot replace a newer revision after ${wait}`, async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      seal = f.pool.poolSeal,
      publish = f.pool.poolPublish;
    let paused = false,
      fresh: Awaited<ReturnType<typeof f.request>> | undefined,
      exposedOlder = false;
    const pause = async () => {
      if (!paused) {
        paused = true;
        arrived.resolve();
        await resume.promise;
      }
    };
    if (wait === "seal")
      f.pool.poolSeal = async (...args) => {
        const record = await seal(...args);
        await pause();
        return record;
      };
    else
      f.pool.poolPublish = async (...args) => {
        const older = !paused;
        await pause();
        const record = await publish(...args);
        if (older) exposedOlder = true;
        return record;
      };
    const older = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    try {
      await arrived.promise;
      f.state.commit = "c".repeat(40);
      fresh = await otherSources.request({
        principalId: f.other.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "telemachus-newer-source-revision",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      expect(fresh.commit).toBe(f.state.commit);
      resume.resolve();
      const result = await older;
      expect(
        (
          f.db.query("SELECT commit_id FROM reference_sources WHERE domain = 'public'").get() as {
            commit_id: string;
          }
        ).commit_id,
        "OLDER_ACQUISITION_CANNOT_ROLL_BACK_NEWER_COMMIT",
      ).toBe(f.state.commit);
      expect(result.lease, "SUPERSEDED_ACQUISITION_RETURNS_NO_FRESH_LEASE").toBeUndefined();
      expect(exposedOlder, "DELAYED_NATIVE_PUBLICATION_CANNOT_REPLACE_NEWER_ROOT").toBe(false);
      expect(readFileSync(join(fresh.viewPath, fresh.name, ".reference-commit"), "utf8")).toBe(
        f.state.commit,
      );
    } finally {
      resume.resolve();
      (await older).lease?.release();
      fresh?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

test("recovering a same-commit publication conflict still contains a later private grant loss", async () => {
  const f = await fixture({ private: true }),
    issued = f.grant(),
    otherDb = createUiDb(f.databasePath),
    otherSources = f.restart(otherDb);
  const arrived = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>(),
    seal = f.pool.poolSeal,
    publish = f.pool.poolPublish;
  let paused = false,
    fresh: Awaited<ReturnType<typeof f.request>> | undefined;
  f.pool.poolSeal = async (...args) => {
    const record = await seal(...args);
    if (!paused) {
      paused = true;
      arrived.resolve();
      await resume.promise;
    }
    return record;
  };
  const older = f.request().then(
    (lease) => ({ lease, error: undefined }),
    (error) => ({ lease: undefined, error }),
  );
  try {
    await arrived.promise;
    fresh = await otherSources.request({
      principalId: f.owner.id,
      repository,
      revision: "main",
      acquisition: {
        turnId: "penelope-same-commit-publication",
        egress: f.secondEgress,
        current: () => true,
      },
    });
    f.pool.poolPublish = async (...args) => {
      const record = await publish(...args);
      if (args[0] === fresh!.rootId)
        revokeReferenceGrant(f.db, {
          brain,
          principalId: f.owner.id,
          id: issued.id,
          now: Date.now(),
        });
      return record;
    };
    resume.resolve();
    const outcome = await older;
    expect(outcome.lease).toBeUndefined();
    expect(
      existsSync(join(fresh.viewPath, fresh.rootId, "README.md")),
      "RECOVERED_CONFLICT_STILL_CONTAINS_LATER_GRANT_REVOCATION",
    ).toBe(false);
    expect(() => fresh!.assertAuthority()).toThrow();
  } finally {
    resume.resolve();
    (await older).lease?.release();
    fresh?.release();
    await otherSources.close();
    otherDb.close();
    await f.close();
  }
});

test("a retained worktree endpoint must still name its canonical authority key before dispatch", async () => {
  const f = await fixture();
  try {
    await expect(
      f.sources.request({
        principalId: f.owner.id,
        repositoryKey: repository,
        repositoryUrl: "https://github.com/odysseus/return-home",
        revision: "main",
        acquisition: {
          turnId: "odysseus-mismatched-retained-endpoint",
          egress: f.egress,
          current: () => true,
        },
      }),
      "RETAINED_ENDPOINT_MUST_MATCH_AUTHORITY_KEY",
    ).rejects.toMatchObject({ code: "invalid" });
    expect(f.metadata).toEqual([]);
    expect(f.git).toEqual([]);
  } finally {
    await f.close();
  }
});

test("pre-proxy bind preparation with expired GitHub authority withholds source without network", async () => {
  const f = await fixture();
  try {
    const lease = await f.request();
    lease.release();
    f.state.clock += 400_000;
    const count = f.git.length,
      metadata = f.metadata.length;
    await f.sources.bindable(f.owner.id);
    expect(f.git.length, "REFERENCE_BIND_NEVER_SPENDS_UNBOUND_NETWORK").toBe(count);
    expect(f.metadata.length).toBe(metadata);
    expect(
      existsSync(join(lease.viewPath, lease.name, "README.md")),
      "REFERENCE_BIND_WITHHOLDS_EXPIRED_MANAGED_SOURCE",
    ).toBe(false);
  } finally {
    await f.close();
  }
});

for (const change of ["turn", "grant", "owner", "root"] as const)
  test(`managed source refuses ${change} change while sealing before actual publication`, async () => {
    const f = await fixture({ private: change === "grant" }),
      grant = change === "grant" ? f.grant() : null;
    const seal = f.pool.poolSeal;
    f.pool.poolSeal = async (id, signal) => {
      const result = await seal(id, signal);
      if (change === "turn") f.state.current = false;
      if (change === "grant")
        revokeReferenceGrant(f.db, {
          brain,
          principalId: f.owner.id,
          id: grant!.id,
          now: Date.now(),
        });
      if (change === "owner") f.state.ownerId = 202;
      if (change === "root") result.root = null;
      return result;
    };
    try {
      await expect(f.request(), "REFERENCE_MANAGED_FINAL_PUBLICATION_FENCE").rejects.toThrow();
      expect(
        f.pool.events.filter((event) => event.operation === "publish"),
        "REFERENCE_MANAGED_REFUSAL_HAS_NO_FILE_EFFECT",
      ).toEqual([]);
      expect(f.db.query("SELECT * FROM reference_acquisitions").all()).toEqual([]);
    } finally {
      await f.close();
    }
  });

test("the host tool attaches only its admitted turn's budget and expires it at turn end", async () => {
  const f = await fixture(),
    tools = createReferenceTools({ sources: f.sources });
  try {
    await tools.begin("odysseus-tool-turn", {
      principalId: f.owner.id,
      posture: "interactive",
      generation: null,
    });
    const call = { tool: "reference_source" as const, input: { repository, revision: "main" } };
    expect(await tools.call("odysseus-tool-turn", f.owner.id, call)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    expect(() =>
      tools.attachEgress("odysseus-tool-turn", f.other.id, {
        egress: f.egress,
        current: () => true,
      }),
    ).toThrow();
    tools.attachEgress("odysseus-tool-turn", f.owner.id, {
      egress: f.egress,
      current: () => f.state.current,
    });
    expect(() =>
      tools.attachEgress("odysseus-tool-turn", f.owner.id, {
        egress: f.secondEgress,
        current: () => true,
      }),
    ).toThrow();
    const result = await tools.call("odysseus-tool-turn", f.owner.id, call);
    expect(result, "REFERENCE_TOOL_USES_ACTUAL_HOST_TURN").toMatchObject({
      ok: true,
      source: { domain: "public", commit },
    });
    expect(f.db.query("SELECT turn_id FROM reference_acquisitions").get()).toEqual({
      turn_id: "odysseus-tool-turn",
    });
    tools.end("odysseus-tool-turn");
    expect(await tools.call("odysseus-tool-turn", f.owner.id, call)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
  } finally {
    tools.end("odysseus-tool-turn");
    await f.close();
  }
});

for (const phase of ["entry", "resolve", "revocation"] as const)
  test(`managed source waits for a sibling reservation on the host turn at ${phase}`, async () => {
    const f = await fixture(),
      writer = openSqliteWriter(f.db),
      writes = createGovernanceWrites(f.db, writer);
    const tools = createReferenceTools({ sources: f.sources }),
      controller = new AbortController();
    const turnId = "odysseus-tool-turn",
      bindingId = crypto.randomUUID(),
      observed = Promise.withResolvers<void>();
    const firstTunnelClosed = Promise.withResolvers<void>();
    const recording = {
      ...writes,
      async record(...args: Parameters<typeof writes.record>) {
        const result = await writes.record(...args);
        if (args[0].kind === "egress_connection") firstTunnelClosed.resolve();
        return result;
      },
      recordingAvailable(...args: Parameters<typeof writes.recordingAvailable>) {
        const available = writes.recordingAvailable(...args);
        if (!available) observed.resolve();
        return available;
      },
    };
    let epoch = "1";
    const safety = createEffectiveSafety(f.db, {
      turnId,
      sessionId: () => null,
      policyHash: null,
      writes: recording,
      authority: () => ({ current: !controller.signal.aborted, epoch }),
    });
    const policy = resolveGovernancePolicy({
      schema_version: 1,
      taint: { egress: { allow: ["github.com", "api.github.com"] } },
    });
    const run = {
      host: {
        referenceTools: tools,
        activity: { governanceWrites: recording, governanceDb: f.db },
        coordinator: { networkRefusal() {} },
      },
      turn: { turnId, principalId: f.owner.id },
      backend: { id: "claude" },
      abortController: controller,
      stops: {},
      origin: "interactive",
      mainModel: null,
      held: {
        referenceTurn: true,
        governedHold: { sandbox: { profile: "governed" }, policy: { hash: null, policy } },
      },
    } as unknown as TurnRun;
    let settle: (() => Promise<void>) | undefined;
    try {
      await writes.safetyBegin({
        turnId,
        bindingId,
        principalId: f.owner.id,
        backendId: "claude",
        sessionId: null,
        at: 0,
      });
      await writes.safetyReady(turnId, "claude", 1);
      await tools.begin(turnId, {
        principalId: f.owner.id,
        posture: "interactive",
        generation: null,
      });
      await prepareRelayedEgress(
        run,
        {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          admissionSafety: safety,
        },
        undefined,
      );
      if (phase === "resolve") {
        const resolve = f.transport.resolve;
        f.transport.resolve = async (input) => {
          const result = await resolve(input);
          // The metadata tunnel has its own explicit Network approval. Finish
          // that operation before interleaving a new occurrence at Git resolution.
          await firstTunnelClosed.promise;
          settle = await holdSiblingEvidence(writer, writes, turnId, bindingId);
          return result;
        };
      } else settle = await holdSiblingEvidence(writer, writes, turnId, bindingId);
      const request = tools.call(turnId, f.owner.id, {
        tool: "reference_source",
        input: { repository, revision: "main" },
      });
      await Promise.race([observed.promise, request]);
      expect(f.metadata).toEqual(phase === "resolve" ? ["anonymous"] : []);
      if (phase === "revocation") epoch = "2";
      await settle!();
      if (phase === "revocation") {
        expect(await request).toMatchObject({ ok: false, code: "unavailable" });
        expect(f.metadata).toEqual([]);
        return;
      }
      expect(await request, "SETTLED_SIBLING_AT_REFERENCE_ENTRY").toMatchObject({
        ok: true,
        source: { domain: "public", commit },
      });
      expect(f.metadata).toEqual(["anonymous", "anonymous"]);
    } finally {
      await settle?.();
      tools.end(turnId);
      await run.held.providerRelay?.stop();
      run.held.turnEgress?.stop();
      await run.held.turnEgress?.settled();
      await writer.close();
      await f.close();
    }
  });

test("worker-owned publication persists acquisition facts across a fresh database connection and service restart", async () => {
  const f = await fixture({ worker: true });
  try {
    const lease = await f.request(),
      id = lease.rootId;
    lease.release();
    const original = f.db.query("SELECT * FROM reference_acquisitions").get();
    await f.sources.close();
    const db = createUiDb(f.databasePath),
      restarted = f.restart(db);
    try {
      const metadata = f.metadata.length;
      await restarted.recover();
      expect(f.metadata.length, "REFERENCE_RESTART_NEVER_SPENDS_UNBOUND_NETWORK").toBe(metadata);
      expect(
        db.query("SELECT * FROM reference_acquisitions WHERE root_id = ?").get(id),
        "REFERENCE_ACQUISITION_SURVIVES_RESTART",
      ).toEqual(original);
      expect(db.query("SELECT root_id FROM reference_sources").get()).toEqual({ root_id: id });
    } finally {
      await restarted.close();
      db.close();
    }
  } finally {
    await f.close();
  }
});

for (const changed of ["uuid", "generation", "commit", "brain"] as const)
  test(`restart refuses a retained managed root with a contradictory ${changed}`, async () => {
    const f = await fixture();
    try {
      const lease = await f.request(),
        id = lease.rootId;
      lease.release();
      await f.sources.close();
      const record = f.pool.records.get(id)!;
      if (changed === "uuid") record.root = { ...record.root!, uuid: "another-root" };
      if (changed === "generation") record.root = { ...record.root!, otransid: "2" };
      if (changed === "commit")
        f.db.query("UPDATE reference_sources SET commit_id = ?").run("c".repeat(40));
      if (changed === "brain")
        f.db.query("UPDATE reference_acquisitions SET brain = 'troy-brain'").run();
      const restarted = f.restart(f.db);
      try {
        await restarted.recover();
        expect(
          f.db.query("SELECT * FROM reference_sources").all(),
          "REFERENCE_RESTART_REFUSES_CONTRADICTORY_ROOT",
        ).toEqual([]);
        expect(record.state).toBe("reclaimed");
      } finally {
        await restarted.close();
      }
    } finally {
      await f.close();
    }
  });

test("two concurrent public requesters cannot join the first turn's in-flight acquisition", async () => {
  const f = await fixture();
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  const fetch = f.transport.fetch;
  let calls = 0;
  f.transport.fetch = async (input) => {
    if (++calls === 1) {
      entered();
      await held;
    }
    return fetch(input);
  };
  const first = f.request();
  try {
    await reached;
    const second = await f.request(f.other.id, "telemachus-turn", f.secondEgress);
    try {
      expect(
        f.secondEgress.usedBytes(),
        "REFERENCE_CONCURRENT_REQUEST_PAYS_OWN_BUDGET",
      ).toBeGreaterThan(0);
      expect(calls, "REFERENCE_CONCURRENT_REQUEST_NEVER_JOINS_FOREIGN_TURN").toBe(2);
    } finally {
      second.release();
    }
    release();
    (await first).release();
  } finally {
    release();
    await first.then(
      (lease) => lease.release(),
      () => {},
    );
    await f.close();
  }
});

test("authority lost after native publication removes the name and acquisition rather than returning bytes", async () => {
  const f = await fixture(),
    publish = f.pool.poolPublish;
  let path = "";
  f.pool.poolPublish = async (...args) => {
    const result = await publish(...args);
    path = result.path!;
    f.state.current = false;
    return result;
  };
  try {
    await expect(f.request(), "REFERENCE_POST_MANAGER_AUTHORITY_FENCE").rejects.toThrow();
    expect(existsSync(path), "REFERENCE_POST_MANAGER_FAILURE_REMOVES_ROOT").toBe(false);
    expect(f.db.query("SELECT * FROM reference_acquisitions").all()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a changed native root reply cannot be recorded as the root sealed before the publication wait", async () => {
  const f = await fixture(),
    publish = f.pool.poolPublish;
  let path = "";
  f.pool.poolPublish = async (...args) => {
    const result = await publish(...args);
    path = result.path!;
    result.root = { ...result.root!, uuid: "a-different-native-root" };
    return result;
  };
  try {
    await expect(
      f.request(),
      "REFERENCE_NATIVE_PUBLICATION_ROOT_MUST_MATCH_SEAL",
    ).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    expect(f.db.query("SELECT * FROM reference_acquisitions").all()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("principal revocation committed with the async publication receipt withdraws the just-published root", async () => {
  const f = await fixture({ worker: true }),
    publish = f.pool.poolPublish;
  let path = "";
  f.pool.poolPublish = async (...args) => {
    const result = await publish(...args);
    path = result.path!;
    return result;
  };
  f.db.exec(`CREATE TRIGGER odysseus_revoke_at_publication AFTER INSERT ON reference_acquisitions
    BEGIN UPDATE principals SET revoked_at = 1 WHERE id = NEW.principal_id; END`);
  try {
    await expect(f.request(), "REFERENCE_POST_DATABASE_AUTHORITY_FENCE").rejects.toThrow();
    expect(existsSync(path), "REFERENCE_POST_DATABASE_FAILURE_REMOVES_ROOT").toBe(false);
    expect(f.db.query("SELECT * FROM reference_acquisitions").all()).toEqual([]);
    expect(f.db.query("SELECT * FROM reference_sources WHERE root_id IS NOT NULL").all()).toEqual(
      [],
    );
  } finally {
    await f.close();
  }
});

for (const wait of ["coverage", "native-grant"] as const)
  test(`managed worktree access fences acquiring-turn loss after its own ${wait} wait`, async () => {
    const f = await fixture();
    const context = {
      turnId: "odysseus-worktree-turn",
      egress: f.egress,
      current: () => f.state.current,
    };
    const worktrees = createReferenceWorktrees({
      db: f.db,
      pool: f.pool,
      sources: f.sources,
      coverage: async () => {
        if (wait === "coverage") f.state.current = false;
      },
    });
    let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
    try {
      const item = await worktrees.allocate({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: context,
      });
      generation = await worktrees.openGeneration({
        principalId: f.owner.id,
        turnId: context.turnId,
        profile: "governed",
      });
      const access = f.pool.poolAccess;
      f.pool.poolAccess = async (...args) => {
        const result = await access(...args);
        if (wait === "native-grant") f.state.current = false;
        return result;
      };
      await expect(
        worktrees.access({
          worktreeId: item.id,
          principalId: f.owner.id,
          generation: generation.id,
          acquisition: context,
        }),
        "REFERENCE_WORKTREE_FINAL_TURN_FENCE",
      ).rejects.toThrow();
      expect(
        f.pool.records.get(item.id)!.access,
        "REFERENCE_WORKTREE_STALE_GRANT_PARKED",
      ).toBeNull();
    } finally {
      if (generation) await worktrees.closeGeneration(generation.id);
      await worktrees.close();
      await f.close();
    }
  });
describe("live managed authority", () => {
  test("anonymous public refusal is fenced before a private retry ends its turn", async () => {
    const f = await fixture();
    let held: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      held = await f.request();
      expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      f.state.private = true;
      f.grant();
      f.state.endOnPrivateMetadata = true;
      await expect(f.request()).rejects.toThrow();
      const views = await f.sources.bindable(f.other.id);
      expect(
        existsSync(join(views.public, held.name, "README.md")),
        "PRIVATE_RETRY_TURN_END_CANNOT_UNDO_ANONYMOUS_REFUSAL",
      ).toBe(false);
      expect(
        existsSync(join(views.public, held.rootId, "README.md")),
        "ANONYMOUS_REFUSAL_REMOVES_PUBLIC_ROOT_IDENTITY",
      ).toBe(false);
    } finally {
      held?.release();
      await f.close();
    }
  });

  for (const malformed of ["schema", "json"] as const)
    test(`initial ${malformed} metadata failure survives a turn ending during access shutdown`, async () => {
      const f = await fixture();
      let held: Awaited<ReturnType<typeof f.request>> | undefined;
      try {
        held = await f.request();
        expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
          "Odysseus",
        );
        if (malformed === "schema") f.state.invalidAt = f.metadata.length + 1;
        else f.state.invalidJsonAt = f.metadata.length + 1;
        const open = f.github.open;
        f.github.open = async (input) => {
          try {
            return await open(input);
          } finally {
            f.state.current = false;
          }
        };
        await expect(f.request()).rejects.toThrow();
        const views = await f.sources.bindable(f.other.id);
        expect(
          existsSync(join(views.public, held.name, "README.md")),
          "INITIAL_METADATA_FAILURE_SURVIVES_ACCESS_SHUTDOWN",
        ).toBe(false);
        expect(
          existsSync(join(views.public, held.rootId, "README.md")),
          "INITIAL_METADATA_FAILURE_HIDES_ROOT_IDENTITY",
        ).toBe(false);
      } finally {
        held?.release();
        await f.close();
      }
    });

  test("older failed publication cleanup cannot unpublish a newly validated source", async () => {
    const f = await fixture(),
      releaseStarted = Promise.withResolvers<void>(),
      resumeRelease = Promise.withResolvers<void>();
    let held: Awaited<ReturnType<typeof f.request>> | undefined,
      current: typeof held,
      failedId = "",
      failed = false,
      pending: Promise<unknown> | undefined;
    const publish = f.pool.poolPublish,
      release = f.pool.poolRelease;
    try {
      held = await f.request();
      const nextCommit = "c".repeat(40),
        fetch = f.transport.fetch;
      f.transport.resolve = async () => ({ ok: true, commit: nextCommit, ref: "refs/heads/main" });
      f.transport.fetch = async (input) => {
        await fetch(input);
        return { commit: nextCommit };
      };
      f.pool.poolPublish = async (...args) => {
        const result = await publish(...args);
        if (!failed) {
          failed = true;
          failedId = args[0];
          f.state.current = false;
        }
        return result;
      };
      f.pool.poolRelease = async (...args) => {
        if (args[0] === failedId) {
          releaseStarted.resolve();
          await resumeRelease.promise;
        }
        return release(...args);
      };
      pending = f.request().then(
        (lease) => {
          lease.release();
          return null;
        },
        (error) => error,
      );
      await releaseStarted.promise;
      current = await f.sources.request({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "odysseus-new-valid-source",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      expect(readFileSync(join(current.viewPath, current.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      resumeRelease.resolve();
      expect(await pending).toBeInstanceOf(Error);
      expect(
        existsSync(join(current.viewPath, current.name, "README.md")),
        "OLDER_FAILED_PUBLICATION_CANNOT_UNPUBLISH_NEW_VALID_SOURCE",
      ).toBe(true);
    } finally {
      resumeRelease.resolve();
      await pending;
      current?.release();
      held?.release();
      await f.close();
    }
  });

  for (const prefix of ["https://github.com/Odysseus", "https://github.com/Odysseus/Ithaca.GIT"])
    for (const retained of [false, true])
      test(`a ${retained ? "retained" : "new"} mixed-case GitHub grant covers ${prefix}`, async () => {
        const f = await fixture({ private: true }),
          issued = f.grant(prefix);
        try {
          // Retained rows contain canonical keys, with legacy path casing.
          if (retained)
            f.db
              .query("UPDATE reference_grants SET repository_prefix = ? WHERE id = ?")
              .run(
                issued.repositoryPrefix
                  .replace("/odysseus", "/Odysseus")
                  .replace("/ithaca", "/Ithaca"),
                issued.id,
              );
          expect(
            f.sources.covers({ principalId: f.owner.id, repository }),
            "MIXED_CASE_GITHUB_GRANT_COVERS_TRANSPORT_IDENTITY",
          ).toBe(true);
          const lease = await f.request();
          try {
            expect(lease.domain).toBe("private");
            expect(readFileSync(join(lease.viewPath, lease.name, "README.md"), "utf8")).toContain(
              "Odysseus",
            );
          } finally {
            lease.release();
          }
          expect(
            f.sources.covers({
              principalId: f.owner.id,
              repository: "https://github.com/odysseus-crew/ithaca",
            }),
          ).toBe(false);
        } finally {
          await f.close();
        }
      });

  for (const managed of [true, false])
    test(`${managed ? "managed" : "legacy"} publication authority loss hides files before staging release`, async () => {
      const f = await fixture({ private: true }),
        issued = f.grant(),
        releaseStarted = Promise.withResolvers<void>(),
        resumeRelease = Promise.withResolvers<void>();
      if (!managed)
        f.transport.resolve = async (input) =>
          input.token
            ? { ok: true, commit, ref: "refs/heads/main" }
            : { ok: false, reason: "denied", detail: "A live private grant is required." };
      const sources = managed
        ? f.sources
        : createReferenceSources({ ...f.sourceOptions, github: undefined });
      const publish = f.pool.poolPublish,
        release = f.pool.poolRelease;
      let path = "";
      f.pool.poolPublish = async (...args) => {
        const result = await publish(...args);
        path = join(result.path!, "README.md");
        revokeReferenceGrant(f.db, {
          brain,
          principalId: f.owner.id,
          id: issued.id,
          now: Date.now(),
        });
        return result;
      };
      f.pool.poolRelease = async (...args) => {
        releaseStarted.resolve();
        await resumeRelease.promise;
        return release(...args);
      };
      const pending = sources
        .request({
          principalId: f.owner.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "odysseus-post-publication-denial",
            egress: f.egress,
            current: () => f.state.current,
          },
        })
        .then(
          (lease) => {
            lease.release();
            return null;
          },
          (error) => error,
        );
      try {
        await releaseStarted.promise;
        expect(existsSync(path), "PUBLICATION_DENIAL_HIDES_ROOT_BEFORE_STORAGE_CLEANUP").toBe(
          false,
        );
        resumeRelease.resolve();
        expect(await pending).toMatchObject({ code: "unauthorized" });
      } finally {
        resumeRelease.resolve();
        await pending;
        if (!managed) await sources.close();
        await f.close();
      }
    });

  for (const final of [false, true])
    test(`suspension from ${final ? "final" : "initial"} incomplete metadata survives restart`, async () => {
      const f = await fixture({ worker: final });
      let held: Awaited<ReturnType<typeof f.request>> | undefined,
        restarted: typeof f.sources | undefined;
      try {
        held = await f.request();
        held.release();
        f.state.invalidAt = f.metadata.length + (final ? 2 : 1);
        await expect(f.request()).rejects.toThrow();
        expect(existsSync(join(held.viewPath, held.name, "README.md"))).toBe(false);
        await f.sources.close();
        restarted = f.restart(f.db);
        await restarted.recover();
        const count = f.metadata.length,
          views = await restarted.bindable(f.other.id);
        expect(
          existsSync(join(views.public, held.name, "README.md")),
          "RESTART_CANNOT_REEXPOSE_UNCERTAIN_SOURCE_AUTHORITY",
        ).toBe(false);
        expect(f.metadata.length, "RESTART_BIND_DOES_NOT_BORROW_NETWORK_BUDGET").toBe(count);
        f.state.invalidAt = 0;
        const restored = await restarted.request({
          principalId: f.owner.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "odysseus-restarted-validation",
            egress: f.egress,
            current: () => f.state.current,
          },
        });
        try {
          expect(
            readFileSync(join(restored.viewPath, restored.name, "README.md"), "utf8"),
          ).toContain("Odysseus");
        } finally {
          restored.release();
        }
      } finally {
        held?.release();
        await restarted?.close();
        await f.close();
      }
    });

  test("a request without network allowance cannot invalidate another turn's cached authority", async () => {
    const f = await fixture(),
      remaining = f.secondEgress.remainingBytes;
    let held: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      held = await f.request();
      const observations = f.metadata.length;
      f.secondEgress.remainingBytes = () => 0;
      await expect(
        f.request(f.other.id, "odysseus-budget-refusal", f.secondEgress),
      ).rejects.toMatchObject({ code: "capacity" });
      expect(f.metadata.length).toBe(observations);
      expect(
        existsSync(join(held.viewPath, held.name, "README.md")),
        "BUDGET_REFUSAL_IS_NOT_A_REPOSITORY_AUTHORITY_OBSERVATION",
      ).toBe(true);
    } finally {
      f.secondEgress.remainingBytes = remaining;
      held?.release();
      await f.close();
    }
  });

  test("a malformed refresh hides the previous source before staging cleanup or turn cancellation", async () => {
    const f = await fixture(),
      releaseStarted = Promise.withResolvers<void>(),
      resumeRelease = Promise.withResolvers<void>(),
      release = f.pool.poolRelease;
    let held: Awaited<ReturnType<typeof f.request>> | undefined,
      request: Promise<unknown> | undefined;
    const controller = new AbortController();
    try {
      held = await f.request();
      const nextCommit = "c".repeat(40),
        fetch = f.transport.fetch;
      f.transport.resolve = async () => ({ ok: true, commit: nextCommit, ref: "refs/heads/main" });
      f.transport.fetch = async (input) => {
        await fetch(input);
        return { commit: nextCommit };
      };
      f.state.invalidAt = f.metadata.length + 2;
      f.pool.poolRelease = async (...args) => {
        releaseStarted.resolve();
        await resumeRelease.promise;
        return release(...args);
      };
      request = f.sources
        .request({
          principalId: f.owner.id,
          repository,
          revision: "main",
          signal: controller.signal,
          acquisition: {
            turnId: "odysseus-malformed-refresh",
            egress: f.egress,
            current: () => f.state.current,
          },
        })
        .then(
          (lease) => {
            lease.release();
            return null;
          },
          (error) => error,
        );
      await releaseStarted.promise;
      expect(
        existsSync(join(held.viewPath, held.name, "README.md")),
        "MALFORMED_REFRESH_HIDES_CACHE_BEFORE_STAGING_CLEANUP",
      ).toBe(false);
      f.state.current = false;
      controller.abort();
      resumeRelease.resolve();
      expect(await request).toBeInstanceOf(Error);
      expect(
        existsSync(join(held.viewPath, held.rootId, "README.md")),
        "TURN_END_CANNOT_RESTORE_KNOWN_INVALID_METADATA",
      ).toBe(false);
    } finally {
      resumeRelease.resolve();
      await request;
      held?.release();
      await f.close();
    }
  });

  for (const malformed of ["schema", "json"] as const)
    test(`malformed final ${malformed} metadata withholds a cached public source`, async () => {
      const f = await fixture();
      let held: Awaited<ReturnType<typeof f.request>> | undefined;
      try {
        held = await f.request();
        expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
          "Odysseus",
        );
        if (malformed === "schema") f.state.invalidAt = f.metadata.length + 2;
        else f.state.invalidJsonAt = f.metadata.length + 2;
        await expect(f.request(), "FINAL_METADATA_REFUSES_THE_REVALIDATION").rejects.toThrow();
        const views = await f.sources.bindable(f.other.id);
        expect(
          existsSync(join(views.public, held.name, "README.md")),
          "MALFORMED_FINAL_METADATA_WITHHOLDS_CACHED_NAME",
        ).toBe(false);
        expect(
          existsSync(join(views.public, held.rootId, "README.md")),
          "MALFORMED_FINAL_METADATA_WITHHOLDS_CACHED_ROOT",
        ).toBe(false);
        f.state.invalidAt = 0;
        f.state.invalidJsonAt = 0;
        const recovered = await f.request();
        try {
          expect(recovered.rootId, "VALID_METADATA_ACQUIRES_NEW_PUBLICATION_AUTHORITY").not.toBe(
            held.rootId,
          );
          expect(
            readFileSync(join(recovered.viewPath, recovered.name, "README.md"), "utf8"),
          ).toContain("Odysseus");
        } finally {
          recovered.release();
        }
      } finally {
        held?.release();
        await f.close();
      }
    });

  for (const alias of [
    "https://github.com/Odysseus/Ithaca",
    "https://GITHUB.COM/Odysseus/Ithaca.git",
  ])
    test(`GitHub authority withdrawal covers the URL alias ${alias}`, async () => {
      const f = await fixture();
      let held: Awaited<ReturnType<typeof f.request>> | undefined;
      try {
        held = await f.sources.request({
          principalId: f.owner.id,
          repository: alias,
          revision: "main",
          acquisition: {
            turnId: "odysseus-alias-turn",
            egress: f.egress,
            current: () => f.state.current,
          },
        });
        expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
          "Odysseus",
        );
        f.state.private = true;
        await expect(f.request()).rejects.toMatchObject({ code: "unauthorized" });
        const views = await f.sources.bindable(f.other.id);
        expect(
          existsSync(join(views.public, held.name, "README.md")),
          "GITHUB_ALIAS_CANNOT_BYPASS_PUBLIC_WITHDRAWAL",
        ).toBe(false);
        expect(
          existsSync(join(views.public, held.rootId, "README.md")),
          "GITHUB_ALIAS_ROOT_CANNOT_BYPASS_WITHDRAWAL",
        ).toBe(false);
      } finally {
        held?.release();
        await f.close();
      }
    });

  test("GitHub URL aliases share the transport's canonical cache identity", async () => {
    const f = await fixture();
    let first: Awaited<ReturnType<typeof f.request>> | undefined, second: typeof first;
    try {
      first = await f.sources.request({
        principalId: f.owner.id,
        repository: "https://github.com/Odysseus/Ithaca.git",
        revision: "main",
        acquisition: {
          turnId: "odysseus-canonical-alias",
          egress: f.egress,
          current: () => f.state.current,
        },
      });
      second = await f.request(f.other.id, "odysseus-canonical-second", f.secondEgress);
      expect(first.repository, "GITHUB_CACHE_USES_TRANSPORT_CANONICAL_IDENTITY").toBe(repository);
      expect(second.rootId, "GITHUB_ALIASES_REUSE_THE_SAME_SEALED_ROOT").toBe(first.rootId);
      expect(f.state.fetches, "GITHUB_ALIASES_DO_NOT_FETCH_DUPLICATE_ROOTS").toBe(1);
      expect(readFileSync(join(second.viewPath, second.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
    } finally {
      second?.release();
      first?.release();
      await f.close();
    }
  });

  test("authority withdrawal also fences an already stored noncanonical GitHub catalog key", async () => {
    const f = await fixture();
    let held: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      held = await f.request();
      // Simulate disposable catalog state retained from an earlier service.
      f.db.transaction(() => {
        f.db
          .query("UPDATE reference_sources SET repository = ? WHERE repository = ?")
          .run("https://github.com/Odysseus/Ithaca", repository);
        f.db
          .query("UPDATE reference_roots SET repository = ? WHERE repository = ?")
          .run("https://github.com/Odysseus/Ithaca", repository);
      })();
      expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      f.state.private = true;
      await expect(f.request()).rejects.toMatchObject({ code: "unauthorized" });
      const views = await f.sources.bindable(f.other.id);
      expect(
        existsSync(join(views.public, held.name, "README.md")),
        "STORED_GITHUB_ALIAS_IS_FENCED",
      ).toBe(false);
    } finally {
      held?.release();
      await f.close();
    }
  });

  for (const initialPrivate of [false, true])
    test(`a retained ${initialPrivate ? "private" : "public"} worktree alias uses the actual transport's grant scope`, async () => {
      const f = await fixture({ private: initialPrivate });
      f.grant();
      const context = {
        turnId: "odysseus-retained-alias-turn",
        egress: f.egress,
        current: () => f.state.current,
      };
      const worktrees = createReferenceWorktrees({
        db: f.db,
        pool: f.pool,
        sources: f.sources,
        coverage: async () => {},
      });
      let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
      try {
        const item = await worktrees.allocate({
          principalId: f.owner.id,
          repository,
          revision: "main",
          acquisition: context,
        });
        f.db
          .query("UPDATE reference_worktrees SET repository = ? WHERE id = ?")
          .run("https://github.com/Odysseus/Ithaca", item.id);
        f.state.private = true;
        generation = await worktrees.openGeneration({
          principalId: f.owner.id,
          turnId: context.turnId,
          profile: "governed",
        });
        await expect(
          worktrees.access({
            worktreeId: item.id,
            principalId: f.owner.id,
            generation: generation.id,
            acquisition: context,
          }),
          "RETAINED_ALIAS_USES_LIVE_CANONICAL_GRANT",
        ).resolves.toMatchObject({ generation: generation.id });
        expect(readFileSync(join(generation.path, item.id, "README.md"), "utf8")).toContain(
          "Odysseus",
        );
      } finally {
        if (generation) await worktrees.closeGeneration(generation.id);
        await worktrees.close();
        await f.close();
      }
    });

  test("incomplete metadata hides a first native publication before delayed storage release", async () => {
    const f = await fixture(),
      arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      observed = Promise.withResolvers<void>();
    const releaseStarted = Promise.withResolvers<void>(),
      resumeRelease = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish,
      release = f.pool.poolRelease,
      open = f.github.open;
    let path = "",
      id = "",
      released = false;
    f.pool.poolPublish = async (...args) => {
      const result = await publish(...args);
      path = join(result.path!, "README.md");
      id = args[0];
      arrived.resolve();
      await resume.promise;
      return result;
    };
    f.pool.poolRelease = async (...args) => {
      if (args[0] === id && !released) {
        released = true;
        releaseStarted.resolve();
        await resumeRelease.promise;
      }
      return release(...args);
    };
    const earlier = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    let later:
      | Promise<{ lease: Awaited<ReturnType<typeof f.request>> | undefined; error: unknown }>
      | undefined;
    try {
      await arrived.promise;
      expect(readFileSync(path, "utf8")).toContain("Odysseus");
      f.state.invalidAt = f.metadata.length + 1;
      f.github.open = async (input) => {
        try {
          return await open(input);
        } finally {
          observed.resolve();
        }
      };
      later = f.request().then(
        (lease) => ({ lease, error: undefined }),
        (error) => ({ lease: undefined, error }),
      );
      await observed.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      resume.resolve();
      await releaseStarted.promise;
      const current = await later;
      current.lease?.release();
      expect(current.error).toMatchObject({ code: "unavailable" });
      expect(existsSync(path), "INCOMPLETE_METADATA_HIDES_NATIVE_EXPOSURE_WITHOUT_CATALOG").toBe(
        false,
      );
      resumeRelease.resolve();
      expect((await earlier).error).toMatchObject({ code: "unauthorized" });
    } finally {
      resume.resolve();
      resumeRelease.resolve();
      (await earlier).lease?.release();
      (await later)?.lease?.release();
      await f.close();
    }
  });

  test("private revocation waits for an in-flight first publication with no catalog row", async () => {
    const f = await fixture({ private: true }),
      issued = f.grant(),
      arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const publish = f.pool.poolPublish,
      release = f.pool.poolRelease,
      releaseStarted = Promise.withResolvers<void>(),
      resumeRelease = Promise.withResolvers<void>();
    let publishedPath = "",
      publishedId = "",
      releasePaused = false,
      revocation: Promise<void> | undefined;
    f.pool.poolPublish = async (...args) => {
      const result = await publish(...args);
      publishedPath = join(result.path!, "README.md");
      publishedId = args[0];
      arrived.resolve();
      await resume.promise;
      return result;
    };
    f.pool.poolRelease = async (...args) => {
      if (args[0] === publishedId && !releasePaused) {
        releasePaused = true;
        releaseStarted.resolve();
        await resumeRelease.promise;
      }
      return release(...args);
    };
    const request = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    try {
      await arrived.promise;
      expect(readFileSync(publishedPath, "utf8")).toContain("Odysseus");
      expect(f.db.query("SELECT 1 FROM reference_sources").get()).toBeNull();
      revokeReferenceGrant(f.db, {
        brain,
        principalId: f.owner.id,
        id: issued.id,
        now: Date.now(),
      });
      let finished = false;
      revocation = f.sources.revoke({ grantIds: [issued.id], principalIds: [] }).then(() => {
        finished = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished, "PRIVATE_REVOCATION_WAITS_FOR_DISPATCHED_PUBLICATION").toBe(false);
      resume.resolve();
      await releaseStarted.promise;
      await revocation;
      expect(
        existsSync(publishedPath),
        "PRIVATE_REVOCATION_HIDES_FIRST_PUBLICATION_BEFORE_RETURNING",
      ).toBe(false);
      resumeRelease.resolve();
      const result = await request;
      expect(result.error).toMatchObject({ code: "unauthorized" });
      result.lease?.release();
    } finally {
      resume.resolve();
      resumeRelease.resolve();
      await revocation;
      (await request).lease?.release();
      await f.close();
    }
  });

  test("concurrent private requests do not inherit another request's public fence", async () => {
    const f = await fixture({ private: true });
    f.grant();
    const secondOpened = Promise.withResolvers<void>(),
      resumeSecond = Promise.withResolvers<void>(),
      open = f.github.open;
    let openings = 0,
      first: Awaited<ReturnType<typeof f.request>> | undefined,
      second: typeof first;
    f.github.open = async (input) => {
      const index = ++openings,
        access = await open(input);
      if (index === 2) {
        secondOpened.resolve();
        await resumeSecond.promise;
      }
      return access;
    };
    const earlier = f.request(),
      later = f.request(f.owner.id, "odysseus-second-private-turn", f.secondEgress);
    void later.catch(() => {});
    try {
      await secondOpened.promise;
      first = await earlier;
      resumeSecond.resolve();
      second = await later;
      expect(first.domain).toBe("private");
      expect(second.domain).toBe("private");
      expect(f.egress.usedBytes()).toBeGreaterThan(0);
      expect(f.secondEgress.usedBytes()).toBeGreaterThan(0);
    } finally {
      resumeSecond.resolve();
      first ??= await earlier.catch(() => undefined);
      second ??= await later.catch(() => undefined);
      second?.release();
      first?.release();
      await f.close();
    }
  });

  for (const olderRevision of ["main", "return-home"])
    for (const outcome of ["private", "denied", "unavailable"] as const)
      test(`an older first public publication of ${olderRevision} cannot survive newer ${outcome} metadata authority`, async () => {
        const f = await fixture(),
          arrived = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>(),
          observed = Promise.withResolvers<void>();
        const publish = f.pool.poolPublish,
          open = f.github.open;
        let paused = false,
          publicName = "",
          publicRootId = "",
          first: Awaited<ReturnType<typeof f.request>> | undefined,
          second: Awaited<ReturnType<typeof f.request>> | undefined;
        f.pool.poolPublish = async (...args) => {
          const result = await publish(...args);
          if (!paused) {
            paused = true;
            publicName = args[2];
            publicRootId = args[0];
            expect(
              readFileSync(join(result.path!, "README.md"), "utf8"),
              "OLDER_PUBLIC_NATIVE_PUBLICATION_HAS_READABLE_FILES",
            ).toContain("Odysseus");
            arrived.resolve();
            await resume.promise;
          }
          return result;
        };
        let earlier:
          | Promise<{ lease?: Awaited<ReturnType<typeof f.request>>; error?: unknown }>
          | undefined;
        try {
          earlier = f.sources
            .request({
              principalId: f.owner.id,
              repository,
              revision: olderRevision,
              acquisition: {
                turnId: "odysseus-earlier-public-turn",
                egress: f.egress,
                current: () => f.state.current,
              },
            })
            .then(
              (lease) => ({ lease }),
              (error) => ({ error }),
            );
          await arrived.promise;
          expect(
            f.db.query("SELECT 1 FROM reference_sources").get(),
            "FIRST_PUBLIC_PUBLICATION_HAS_NO_CATALOG_ROW_YET",
          ).toBeNull();
          f.state.private = true;
          if (outcome !== "denied") f.grant();
          if (outcome === "unavailable") f.credentials.GITHUB_TOKEN = undefined;
          f.github.open = async (input) => {
            try {
              return await open({
                ...input,
                withdrawPublic: async () => {
                  observed.resolve();
                  await input.withdrawPublic?.();
                },
              });
            } finally {
              observed.resolve();
            }
          };
          const later = f.request().then(
            (lease) => ({ lease, error: undefined }),
            (error) => ({ lease: undefined, error }),
          );
          await observed.promise;
          // The public withdrawal has started before the older native reply
          // arrives; no wall-clock race or external I/O.
          await new Promise<void>((resolve) => setImmediate(resolve));
          resume.resolve();
          const old = await earlier,
            current = await later;
          first = old.lease;
          second = current.lease;
          if (outcome === "private") expect(second?.domain).toBe("private");
          else
            expect(current.error).toMatchObject({
              code: outcome === "denied" ? "unauthorized" : "unavailable",
            });
          const views = await f.sources.bindable(f.other.id);
          expect(
            existsSync(join(views.public, publicName, "README.md")),
            "LATE_PUBLIC_PUBLICATION_CANNOT_REEXPOSE_SOURCE",
          ).toBe(false);
          expect(
            existsSync(join(views.public, publicRootId, "README.md")),
            "LATE_PUBLIC_PUBLICATION_CANNOT_EXPOSE_ROOT_IDENTITY",
          ).toBe(false);
          expect(
            f.db
              .query(
                "SELECT 1 FROM reference_sources WHERE domain = 'public' AND root_id IS NOT NULL",
              )
              .get(),
            "LATE_PUBLIC_PUBLICATION_CANNOT_RECREATE_PUBLIC_CATALOG",
          ).toBeNull();
          expect(old.error, "OLDER_PUBLIC_PUBLICATION_IS_FENCED_BY_NEWER_AUTHORITY").toMatchObject({
            code: "unauthorized",
          });
        } finally {
          resume.resolve();
          first ??= (await earlier)?.lease;
          second?.release();
          first?.release();
          await f.close();
        }
      });

  test("a private metadata observation withdraws every cached public revision of that repository", async () => {
    const f = await fixture();
    let first: Awaited<ReturnType<typeof f.request>> | undefined,
      other: typeof first,
      current: typeof first;
    try {
      first = await f.request();
      other = await f.sources.request({
        principalId: f.owner.id,
        repository,
        revision: "return-home",
        acquisition: {
          turnId: "odysseus-other-revision",
          egress: f.egress,
          current: () => f.state.current,
        },
      });
      expect(readFileSync(join(other.viewPath, other.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      f.state.private = true;
      f.grant();
      current = await f.request();
      const views = await f.sources.bindable(f.other.id);
      expect(
        existsSync(join(views.public, first.name, "README.md")),
        "PRIVATE_METADATA_FENCES_REQUESTED_PUBLIC_REVISION",
      ).toBe(false);
      expect(
        existsSync(join(views.public, other.name, "README.md")),
        "PRIVATE_METADATA_FENCES_OTHER_PUBLIC_REVISIONS",
      ).toBe(false);
    } finally {
      current?.release();
      other?.release();
      first?.release();
      await f.close();
    }
  });

  for (const refusal of ["metadata", "git-denial", "missing-ref"] as const)
    test(`a known public source is hidden from another principal after ${refusal} refuses it`, async () => {
      const f = await fixture();
      let held: Awaited<ReturnType<typeof f.request>> | undefined;
      try {
        held = await f.request();
        const path = join(held.viewPath, held.name, "README.md");
        expect(readFileSync(path, "utf8"), "PUBLIC_SOURCE_WAS_PUBLISHED_BEFORE_REFUSAL").toContain(
          "Odysseus",
        );
        if (refusal === "metadata") f.state.private = true;
        else
          f.transport.resolve = async () => ({
            ok: false,
            reason: refusal === "git-denial" ? "denied" : "missing",
            detail: "The published source is no longer available anonymously.",
          });
        await expect(
          f.request(),
          "MANAGED_PUBLIC_AUTHORITY_REFUSAL_IS_REPORTED",
        ).rejects.toMatchObject({ code: refusal === "missing-ref" ? "missing" : "unauthorized" });
        const views = await f.sources.bindable(f.other.id);
        expect(
          existsSync(join(views.public, held.name, "README.md")),
          "MANAGED_PUBLIC_REFUSAL_FENCES_OTHER_PRINCIPALS",
        ).toBe(false);
        expect(existsSync(path), "MANAGED_PUBLIC_REFUSAL_WITHDRAWS_NAME_WITH_A_HELD_LEASE").toBe(
          false,
        );
      } finally {
        held?.release();
        await f.close();
      }
    });

  for (const status of [401, 403, 404])
    test(`a private cached source is hidden after metadata returns ${status}`, async () => {
      const f = await fixture({ private: true });
      f.grant();
      let held: Awaited<ReturnType<typeof f.request>> | undefined;
      try {
        held = await f.request();
        expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
          "Odysseus",
        );
        f.state.status = status;
        await expect(
          f.request(),
          "MANAGED_PRIVATE_METADATA_REFUSAL_IS_AUTHORITY_LOSS",
        ).rejects.toMatchObject({ code: "unauthorized" });
        const views = await f.sources.bindable(f.owner.id);
        expect(
          existsSync(join(views.private, held.name, "README.md")),
          "MANAGED_PRIVATE_METADATA_REFUSAL_WITHDRAWS_COPY",
        ).toBe(false);
      } finally {
        held?.release();
        await f.close();
      }
    });

  for (const loss of ["credential", "recipient", "principal", "expiry"] as const)
    for (const closeFails of [false, true])
      test(`source authority lost to ${loss} during ${closeFails ? "failed" : "successful"} wire shutdown is contained`, async () => {
        const f = await fixture({ private: loss === "credential" || loss === "recipient" });
        if (loss === "credential" || loss === "recipient") f.grant();
        let held: Awaited<ReturnType<typeof f.request>> | undefined, delivered: typeof held;
        try {
          held = await f.request();
          expect(readFileSync(join(held.viewPath, held.name, "README.md"), "utf8")).toContain(
            "Odysseus",
          );
          const open = f.github.open;
          f.github.open = async (input) => {
            const access = await open(input);
            return Object.freeze({
              ...access,
              async close() {
                await access.close();
                if (loss === "credential") f.credentials.GITHUB_TOKEN = undefined;
                else if (loss === "recipient")
                  f.db
                    .query("UPDATE reference_grants SET metadata_credential_recipient = NULL")
                    .run();
                else if (loss === "principal") revokePrincipal(f.db, f.owner.id, Date.now());
                else f.state.clock += 400_000;
                if (closeFails) throw new Error("Wire shutdown did not complete.");
              },
            });
          };
          const outcome = await f.request().then(
            (lease) => ({ lease, error: undefined }),
            (error) => ({ lease: undefined, error }),
          );
          delivered = outcome.lease;
          expect(delivered, "SOURCE_MUST_NOT_RETURN_ALREADY_INVALID_AUTHORITY").toBeUndefined();
          expect(
            existsSync(join(held.viewPath, held.name, "README.md")),
            "WIRE_SHUTDOWN_FAILURE_CONTAINS_INVALID_SOURCE_NAME",
          ).toBe(false);
          expect(
            existsSync(join(held.viewPath, held.rootId, "README.md")),
            "WIRE_SHUTDOWN_FAILURE_CONTAINS_INVALID_SOURCE_ROOT",
          ).toBe(false);
          expect(outcome.error).toMatchObject({
            code: loss === "expiry" ? "unavailable" : "unauthorized",
          });
        } finally {
          delivered?.release();
          held?.release();
          await f.close();
        }
      });

  test("expiry during an older wire shutdown cannot suspend a newer validation", async () => {
    const f = await fixture(),
      closing = Promise.withResolvers<void>(),
      resumeClose = Promise.withResolvers<void>();
    let held: Awaited<ReturnType<typeof f.request>> | undefined,
      current: typeof held,
      older: Promise<{ lease: typeof held; error: unknown }> | undefined;
    try {
      held = await f.request();
      const open = f.github.open;
      let openings = 0;
      f.github.open = async (input) => {
        const access = await open(input),
          paused = ++openings === 1;
        return Object.freeze({
          ...access,
          async close() {
            await access.close();
            if (paused) {
              closing.resolve();
              await resumeClose.promise;
            }
          },
        });
      };
      older = f.request().then(
        (lease) => ({ lease, error: undefined }),
        (error) => ({ lease: undefined, error }),
      );
      await closing.promise;
      f.state.clock += 400_000;
      current = await f.request(f.other.id, "telemachus-newer-validation", f.secondEgress);
      resumeClose.resolve();
      const outcome = await older;
      outcome.lease?.release();
      expect(outcome.error, "OLDER_EXPIRED_LEASE_IS_NOT_RETURNED").toMatchObject({
        code: "unavailable",
      });
      expect(
        existsSync(join(current.viewPath, current.name, "README.md")),
        "OLDER_EXPIRY_CANNOT_HIDE_NEW_VALIDATION",
      ).toBe(true);
      expect(readFileSync(join(current.viewPath, current.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      expect(
        () => current!.assertAuthority(),
        "NEW_VALIDATION_SURVIVES_OLDER_SHUTDOWN_EXPIRY",
      ).not.toThrow();
    } finally {
      resumeClose.resolve();
      (await older)?.lease?.release();
      current?.release();
      held?.release();
      await f.close();
    }
  });

  test("a revoked private grant during wire shutdown refuses and hides the cached source", async () => {
    const f = await fixture({ private: true }),
      issued = f.grant();
    let held: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      held = await f.request();
      const open = f.github.open;
      f.github.open = async (input) => {
        const access = await open(input);
        return Object.freeze({
          ...access,
          async close() {
            await access.close();
            revokeReferenceGrant(f.db, {
              brain,
              principalId: f.owner.id,
              id: issued.id,
              now: Date.now(),
            });
          },
        });
      };
      await expect(
        f.request(),
        "MANAGED_PRIVATE_SHUTDOWN_RECHECKS_AUTHORITY",
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect(
        existsSync(join(held.viewPath, held.name, "README.md")),
        "MANAGED_PRIVATE_SHUTDOWN_WITHDRAWS_COPY",
      ).toBe(false);
    } finally {
      held?.release();
      await f.close();
    }
  });

  test("a newly private acquisition removes the prior public copy before returning private access", async () => {
    const f = await fixture();
    let old: Awaited<ReturnType<typeof f.request>> | undefined,
      current: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      old = await f.request();
      expect(existsSync(join(old.viewPath, old.name, "README.md"))).toBe(true);
      f.state.private = true;
      f.grant();
      current = await f.request();
      expect(current.domain, "PRIVATE_TRANSITION_USES_ITS_OWN_GRANTED_DOMAIN").toBe("private");
      expect(readFileSync(join(current.viewPath, current.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      const views = await f.sources.bindable(f.other.id);
      expect(
        existsSync(join(views.public, old.name, "README.md")),
        "MANAGED_PRIVATE_TRANSITION_WITHDRAWS_PUBLIC_COPY",
      ).toBe(false);
    } finally {
      current?.release();
      old?.release();
      await f.close();
    }
  });

  for (const outcome of ["foreign-refusal", "lost-reply", "foreign-before-cleanup"] as const)
    test(`failed worktree access cleans only its own native generation after ${outcome}`, async () => {
      const f = await fixture();
      const context = {
        turnId: "odysseus-competing-worktree",
        egress: f.egress,
        current: () => f.state.current,
      };
      const worktrees = createReferenceWorktrees({
        db: f.db,
        pool: f.pool,
        sources: f.sources,
        coverage: async () => {},
      });
      let first: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined,
        other: typeof first;
      try {
        const item = await worktrees.allocate({
          principalId: f.owner.id,
          repository,
          revision: "main",
          acquisition: context,
        });
        first = await worktrees.openGeneration({
          principalId: f.owner.id,
          turnId: context.turnId,
          profile: "governed",
        });
        other = await worktrees.openGeneration({
          principalId: f.owner.id,
          turnId: "odysseus-other-process",
          profile: "governed",
        });
        const access = f.pool.poolAccess,
          park = f.pool.poolPark;
        if (outcome === "foreign-refusal") {
          await access(item.id, other.id);
          expect(readFileSync(join(other.path, item.id, "README.md"), "utf8")).toContain(
            "Odysseus",
          );
        } else {
          f.pool.poolAccess = async (...args) => {
            await access(...args);
            throw Object.assign(new Error("The native reply was lost."), { code: "unavailable" });
          };
        }
        if (outcome === "foreign-before-cleanup") {
          let changed = false;
          f.pool.poolPark = async (...args) => {
            if (!changed) {
              changed = true;
              await park(item.id);
              await access(item.id, other!.id);
            }
            return park(...args);
          };
        }
        await expect(
          worktrees.access({
            worktreeId: item.id,
            principalId: f.owner.id,
            generation: first.id,
            acquisition: context,
          }),
        ).rejects.toMatchObject({
          code: outcome === "foreign-refusal" ? "invalid" : "unavailable",
        });
        if (outcome === "lost-reply") {
          expect(
            f.pool.records.get(item.id)!.access,
            "LOST_NATIVE_REPLY_STILL_PARKS_OWN_GRANT",
          ).toBeNull();
          expect(
            existsSync(join(first.path, item.id, "README.md")),
            "LOST_NATIVE_REPLY_HIDES_OWN_FILES",
          ).toBe(false);
        } else {
          expect(
            f.pool.records.get(item.id)!.access,
            "FAILED_ACCESS_CANNOT_PARK_FOREIGN_NATIVE_HOLDER",
          ).toBe(other.id);
          expect(
            readFileSync(join(other.path, item.id, "README.md"), "utf8"),
            "FAILED_ACCESS_PRESERVES_OTHER_GENERATION_FILES",
          ).toContain("Odysseus");
        }
      } finally {
        if (first) await worktrees.closeGeneration(first.id);
        if (other) await worktrees.closeGeneration(other.id);
        await worktrees.close();
        await f.close();
      }
    });

  test("a stored suffix worktree cannot borrow its neighbor's grant after revocation", async () => {
    const suffix = `${repository}.git.git`,
      f = await fixture({ private: true, repository: suffix, neighbor: true }),
      issued = f.grant();
    f.grant(repository);
    const context = {
      turnId: "odysseus-literal-source-worktree",
      egress: f.egress,
      current: () => true,
    };
    const worktrees = createReferenceWorktrees({
      db: f.db,
      pool: f.pool,
      sources: f.sources,
      coverage: async () => {},
    });
    let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
    try {
      const item = await worktrees.allocate({
        principalId: f.owner.id,
        repository: suffix,
        revision: "main",
        acquisition: context,
      });
      expect(item.repository).toBe(`${repository}.git`);
      generation = await worktrees.openGeneration({
        principalId: f.owner.id,
        turnId: context.turnId,
        profile: "governed",
      });
      revokeReferenceGrant(f.db, {
        brain,
        principalId: f.owner.id,
        id: issued.id,
        now: Date.now(),
      });
      await f.sources.revoke({ grantIds: [issued.id], principalIds: [] });
      const sent = f.metadataPaths.length,
        git = f.git.length;
      await expect(
        worktrees.access({
          worktreeId: item.id,
          principalId: f.owner.id,
          generation: generation.id,
          acquisition: context,
        }),
        "STORED_WORKTREE_KEY_CANNOT_BORROW_NEIGHBOR_GRANT",
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect(f.metadataPaths.length, "REVOKED_SUFFIX_WORKTREE_SENDS_NO_NEIGHBOR_METADATA").toBe(
        sent,
      );
      expect(f.git.length).toBe(git);
      expect(existsSync(join(generation.path, item.id, "README.md"))).toBe(false);
    } finally {
      if (generation) await worktrees.closeGeneration(generation.id);
      await worktrees.close();
      await f.close();
    }
  });

  test("another service restores a freshly validated root hidden by bind expiry", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    let held: Awaited<ReturnType<typeof f.request>> | undefined, current: typeof held;
    try {
      held = await f.request();
      held.release();
      f.state.clock += 400_000;
      await f.sources.bindable(f.owner.id);
      expect(f.pool.records.get(held.rootId)?.view).toBeNull();
      current = await otherSources.request({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "odysseus-other-owner-restore",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      expect(() => current!.assertAuthority()).not.toThrow();
      expect(
        existsSync(join(current.viewPath, current.name, "README.md")),
        "FRESH_SHARED_CACHE_LEASE_HAS_PUBLISHED_BYTES",
      ).toBe(true);
      expect(current.rootId, "WITHDRAWN_ROOT_AUTHORITY_IS_NEVER_REUSED").not.toBe(held.rootId);
    } finally {
      current?.release();
      held?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  for (const invalidation of ["suspension", "withdrawal"] as const)
    test(`a bind rechecks a replacement published by another owner after local ${invalidation}`, async () => {
      const f = await fixture(),
        otherDb = createUiDb(f.databasePath),
        otherSources = f.restart(otherDb);
      let old: Awaited<ReturnType<typeof f.request>> | undefined, fresh: typeof old;
      try {
        old = await f.request();
        if (invalidation === "suspension") {
          old.release();
          f.state.clock += 400_000;
          await f.sources.bindable(f.owner.id);
        } else {
          f.state.private = true;
          await expect(f.request()).rejects.toMatchObject({ code: "unauthorized" });
          f.state.private = false;
        }
        expect(existsSync(join(old.viewPath, old.rootId, "README.md"))).toBe(false);
        fresh = await otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-replacement-validation",
            egress: f.secondEgress,
            current: () => true,
          },
        });
        expect(fresh.rootId).not.toBe(old.rootId);
        await f.sources.bindable(f.owner.id);
        expect(existsSync(join(fresh.viewPath, fresh.name, "README.md"))).toBe(true);
        f.state.clock += 400_000;
        expect(() => fresh!.assertAuthority()).toThrow();
        const metadata = f.metadata.length;
        await f.sources.bindable(f.owner.id);
        expect(
          existsSync(join(fresh.viewPath, fresh.name, "README.md")),
          "BIND_RECHECKS_REPLACEMENT_VALIDATION_AFTER_LOCAL_WITHHOLDING",
        ).toBe(false);
        expect(existsSync(join(fresh.viewPath, fresh.rootId, "README.md"))).toBe(false);
        expect(f.metadata.length, "BIND_REVALIDATION_SPENDS_NO_UNBOUND_NETWORK").toBe(metadata);
      } finally {
        fresh?.release();
        old?.release();
        await otherSources.close();
        otherDb.close();
        await f.close();
      }
    });

  test("a bind rechecks legacy validation renewed on the same root by another owner", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      options = { ...f.sourceOptions, github: undefined };
    const first = createReferenceSources(options),
      second = createReferenceSources({ ...options, db: otherDb });
    const resolve = f.transport.resolve,
      input = { principalId: f.owner.id, repository, revision: "main" };
    let old: Awaited<ReturnType<typeof first.request>> | undefined, fresh: typeof old;
    try {
      old = await first.request(input);
      old.release();
      f.state.clock += 400_000;
      f.transport.resolve = async () => ({
        ok: false,
        reason: "unavailable",
        detail: "The sea route is unavailable.",
      });
      await first.bindable(f.owner.id);
      f.transport.resolve = resolve;
      fresh = await second.request(input);
      await second.recover();
      expect(fresh.rootId).toBe(old.rootId);
      expect(existsSync(join(fresh.viewPath, fresh.name, "README.md"))).toBe(true);
      await first.bindable(f.owner.id);
      f.state.clock += 400_000;
      f.transport.resolve = async () => ({
        ok: false,
        reason: "unavailable",
        detail: "The sea route is unavailable.",
      });
      await first.bindable(f.owner.id);
      expect(
        existsSync(join(fresh.viewPath, fresh.name, "README.md")),
        "BIND_RECHECKS_RENEWED_VALIDATION_ON_THE_SAME_ROOT",
      ).toBe(false);
    } finally {
      fresh?.release();
      old?.release();
      await first.close();
      await second.close();
      otherDb.close();
      await f.close();
    }
  });

  test("a settled suspension replaces a failed withdrawal mark before legacy validation is renewed", async () => {
    const f = await fixture(),
      issued = f.grant(),
      otherDb = createUiDb(f.databasePath),
      options = { ...f.sourceOptions, github: undefined };
    const first = createReferenceSources(options),
      second = createReferenceSources({ ...options, db: otherDb });
    const resolve = f.transport.resolve,
      input = { principalId: f.owner.id, repository, revision: "main" };
    f.transport.resolve = async (value) =>
      value.token
        ? resolve(value)
        : { ok: false, reason: "denied", detail: "A private chart needs its grant." };
    let old: Awaited<ReturnType<typeof first.request>> | undefined, fresh: typeof old;
    try {
      old = await first.request(input);
      revokeReferenceGrant(f.db, {
        brain,
        principalId: f.owner.id,
        id: issued.id,
        now: Date.now(),
      });
      f.db.exec("PRAGMA query_only = ON");
      const fault = await first.revoke({ grantIds: [issued.id], principalIds: [] }).then(
        () => undefined,
        (error) => error,
      );
      expect(fault).toBeInstanceOf(Error);
      f.db.exec("PRAGMA query_only = OFF");
      f.grant();
      await first.bindable(f.owner.id);
      expect(
        existsSync(join(old.viewPath, old.name, "README.md")),
        "BIND_RETRIES_UNCONFIRMED_WITHDRAWAL_HIDING",
      ).toBe(false);
      fresh = await second.request(input);
      await second.recover();
      expect(fresh.rootId).toBe(old.rootId);
      expect(existsSync(join(fresh.viewPath, fresh.name, "README.md"))).toBe(true);
      f.state.clock += 400_000;
      f.transport.resolve = async () => ({
        ok: false,
        reason: "unavailable",
        detail: "The sea route is unavailable.",
      });
      await first.bindable(f.owner.id);
      expect(
        existsSync(join(fresh.viewPath, fresh.name, "README.md")),
        "SETTLED_SUSPENSION_CONSUMES_THE_OLDER_WITHDRAWAL_MARK",
      ).toBe(false);
    } finally {
      f.db.exec("PRAGMA query_only = OFF");
      fresh?.release();
      old?.release();
      await first.close();
      await second.close();
      otherDb.close();
      await f.close();
    }
  });

  for (const phase of ["catalog snapshot", "suspension commit"] as const)
    test(`recovery preserves validation committed by another owner before ${phase}`, async () => {
      const f = await fixture(),
        otherDb = createUiDb(f.databasePath),
        first = createReferenceSources({ ...f.sourceOptions, github: undefined });
      const descriptor = Object.getOwnPropertyDescriptor(f.db, "query"),
        query = f.db.query.bind(f.db);
      let held: Awaited<ReturnType<typeof first.request>> | undefined,
        injected = false;
      try {
        held = await first.request({ principalId: f.owner.id, repository, revision: "main" });
        held.release();
        f.state.clock += 400_000;
        const renew = () => {
          injected = true;
          expect(
            sourceWrites(otherDb).sourceValidate(
              f.state.clock,
              f.state.clock,
              "refs/heads/main",
              "public",
              repository,
              "main",
              undefined,
              held!.rootId,
            ),
          ).toBe(true);
        };
        f.db.query = ((sql: string) => {
          const statement = query(sql);
          if (
            phase === "catalog snapshot" &&
            sql === "SELECT * FROM reference_sources WHERE root_id IS NOT NULL"
          ) {
            const all = statement.all.bind(statement);
            statement.all = ((...args: unknown[]) => {
              const snapshot = all(...(args as []));
              statement.all = all;
              renew();
              return snapshot;
            }) as typeof statement.all;
          }
          if (
            phase === "suspension commit" &&
            sql.startsWith("UPDATE reference_sources SET validated_at = 0")
          ) {
            const run = statement.run.bind(statement);
            statement.run = ((...args: unknown[]) => {
              statement.run = run;
              renew();
              return run(...(args as []));
            }) as typeof statement.run;
          }
          return statement;
        }) as typeof f.db.query;
        await first.recover();
        expect(injected).toBe(true);
        expect(
          existsSync(join(held.viewPath, held.name, "README.md")),
          "RECOVERY_PRESERVES_VALIDATION_COMMITTED_AFTER_ITS_SNAPSHOT",
        ).toBe(true);
        expect(f.db.query("SELECT validated_at FROM reference_sources").get()).toEqual({
          validated_at: f.state.clock,
        });
      } finally {
        if (descriptor) Object.defineProperty(f.db, "query", descriptor);
        else Reflect.deleteProperty(f.db, "query");
        held?.release();
        await first.close();
        otherDb.close();
        await f.close();
      }
    });

  for (const phase of ["failed scan", "expiry transaction"] as const)
    test(`bind expiry preserves another owner's renewal committed after ${phase}`, async () => {
      const f = await fixture(),
        otherDb = createUiDb(f.databasePath);
      const queryDescriptor = Object.getOwnPropertyDescriptor(f.db, "query"),
        transactionDescriptor = Object.getOwnPropertyDescriptor(f.db, "transaction");
      const query = f.db.query.bind(f.db),
        transaction = f.db.transaction.bind(f.db);
      let held: Awaited<ReturnType<typeof f.request>> | undefined,
        injected = false;
      const renew = () => {
        injected = true;
        sourceWrites(otherDb).sourceValidate(
          f.state.clock,
          f.state.clock,
          "refs/heads/main",
          "public",
          repository,
          "main",
          undefined,
          held!.rootId,
        );
      };
      try {
        held = await f.request();
        f.state.clock += 400_000;
        if (phase === "failed scan")
          f.db.query = ((sql: string) => {
            const statement = query(sql);
            if (
              !injected &&
              sql ===
                "SELECT * FROM reference_sources WHERE domain = ? AND repository = ? AND revision = ?"
            ) {
              const get = statement.get.bind(statement);
              statement.get = ((...args: unknown[]) => {
                const snapshot = get(...(args as []));
                statement.get = get;
                if (!injected) queueMicrotask(renew);
                return snapshot;
              }) as typeof statement.get;
            }
            return statement;
          }) as typeof f.db.query;
        else
          f.db.transaction = ((fn: (...args: unknown[]) => unknown) => {
            if (!injected) renew();
            return transaction(fn);
          }) as typeof f.db.transaction;
        await f.sources.bindable(f.other.id);
        expect(injected).toBe(true);
        expect(
          f.db.query("SELECT validated_at FROM reference_sources").get(),
          "EXPIRY_TRANSACTION_PRESERVES_NEWER_VALIDATION",
        ).toEqual({ validated_at: f.state.clock });
        expect(f.pool.records.get(held.rootId)!.publicationRevoked).toBe(false);
        expect(existsSync(join(held.viewPath, held.rootId, "README.md"))).toBe(true);
      } finally {
        if (queryDescriptor) Object.defineProperty(f.db, "query", queryDescriptor);
        else Reflect.deleteProperty(f.db, "query");
        if (transactionDescriptor)
          Object.defineProperty(f.db, "transaction", transactionDescriptor);
        else Reflect.deleteProperty(f.db, "transaction");
        held?.release();
        otherDb.close();
        await f.close();
      }
    });

  test("recovery preserves a retired managed publication until fresh acquisition replaces it", async () => {
    const f = await fixture();
    let old: Awaited<ReturnType<typeof f.request>> | undefined, fresh: typeof old;
    try {
      old = await f.request();
      f.state.clock += 400_000;
      await f.sources.bindable(f.other.id);
      await f.sources.recover();
      expect(
        sourceWrites(f.db).sourceValidate(
          f.state.clock,
          f.state.clock,
          "refs/heads/main",
          "public",
          repository,
          "main",
          undefined,
          old.rootId,
        ),
        "RECOVERY_CANNOT_REVIVE_RETIRED_VALIDATION",
      ).toBe(false);
      old.release();
      fresh = await f.request();
      expect(fresh.rootId).not.toBe(old.rootId);
      expect(existsSync(join(fresh.viewPath, fresh.name, "README.md"))).toBe(true);
    } finally {
      fresh?.release();
      old?.release();
      await f.close();
    }
  });

  for (const failure of ["catalog write", "native withdrawal"] as const)
    test(`a bind retries ${failure} failure after another owner republishes a previously hidden legacy root`, async () => {
      const f = await fixture(),
        issued = f.grant(),
        otherDb = createUiDb(f.databasePath),
        options = { ...f.sourceOptions, github: undefined };
      const first = createReferenceSources(options),
        second = createReferenceSources({ ...options, db: otherDb });
      const resolve = f.transport.resolve,
        withdraw = f.pool.poolWithdraw,
        input = { principalId: f.owner.id, repository, revision: "main" };
      const authorized = async (value: Parameters<typeof resolve>[0]) =>
        value.token
          ? resolve(value)
          : {
              ok: false as const,
              reason: "denied" as const,
              detail: "A private chart needs its grant.",
            };
      f.transport.resolve = authorized;
      let old: Awaited<ReturnType<typeof first.request>> | undefined,
        fresh: typeof old,
        withdrawCalls = 0;
      try {
        old = await first.request(input);
        old.release();
        f.state.clock += 400_000;
        f.transport.resolve = async () => ({
          ok: false,
          reason: "unavailable",
          detail: "The sea route is unavailable.",
        });
        await first.bindable(f.owner.id);
        expect(existsSync(join(old.viewPath, old.rootId, "README.md"))).toBe(false);
        f.transport.resolve = authorized;
        fresh = await second.request(input);
        await second.recover();
        expect(fresh.rootId).toBe(old.rootId);
        expect(existsSync(join(fresh.viewPath, fresh.rootId, "README.md"))).toBe(true);
        revokeReferenceGrant(f.db, {
          brain,
          principalId: f.owner.id,
          id: issued.id,
          now: Date.now(),
        });
        if (failure === "catalog write") f.db.exec("PRAGMA query_only = ON");
        f.pool.poolWithdraw = async (...args) => {
          withdrawCalls++;
          if (failure === "native withdrawal" && withdrawCalls === 1)
            throw new Error("The keeper reply was unavailable.");
          return withdraw(...args);
        };
        const fault = await first.revoke({ grantIds: [issued.id], principalIds: [] }).then(
          () => undefined,
          (error) => error,
        );
        expect(fault).toBeInstanceOf(Error);
        f.db.exec("PRAGMA query_only = OFF");
        f.state.clock += 400_000;
        const before = withdrawCalls;
        await first.bindable(f.owner.id);
        expect(
          existsSync(join(fresh.viewPath, fresh.rootId, "README.md")),
          "BIND_RETRIES_HIDING_AFTER_FOREIGN_LEGACY_REPUBLICATION",
        ).toBe(false);
        expect(existsSync(join(fresh.viewPath, fresh.name, "README.md"))).toBe(false);
        expect(
          withdrawCalls,
          "OLD_HIDING_CONFIRMATION_CANNOT_SKIP_THE_NEW_NATIVE_WITHDRAWAL",
        ).toBeGreaterThan(before);
      } finally {
        f.db.exec("PRAGMA query_only = OFF");
        f.pool.poolWithdraw = withdraw;
        fresh?.release();
        old?.release();
        await first.close();
        await second.close();
        otherDb.close();
        await f.close();
      }
    });

  test("startup recovery keeps durably suspended metadata hidden from already-bound views", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    let held: Awaited<ReturnType<typeof f.request>> | undefined;
    try {
      held = await f.request();
      held.release();
      f.state.status = 503;
      await expect(f.request()).rejects.toMatchObject({ code: "unavailable" });
      const path = join(held.viewPath, held.name, "README.md"),
        metadata = f.metadata.length;
      expect(existsSync(path)).toBe(false);
      const publish = f.pool.poolPublish;
      let publications = 0;
      f.pool.poolPublish = async (...args) => {
        publications++;
        return publish(...args);
      };
      await otherSources.recover();
      expect(publications, "RECOVERY_PERFORMS_NO_UNVALIDATED_PUBLICATION").toBe(0);
      expect(f.metadata.length).toBe(metadata);
      expect(existsSync(path), "RECOVERY_CANNOT_REEXPOSE_SUSPENDED_SOURCE").toBe(false);
      expect(f.pool.records.get(held.rootId)?.view).toBeNull();
    } finally {
      held?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  test("a delayed cached restoration cannot republish after another owner observes private metadata", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish;
    let held: Awaited<ReturnType<typeof f.request>> | undefined,
      observerHeld: typeof held,
      older: Promise<{ lease?: typeof held; error?: unknown }> | undefined,
      exposed = false;
    try {
      held = await f.request();
      held.release();
      observerHeld = await otherSources.request({
        principalId: f.other.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "telemachus-held-source",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      f.state.clock += 400_000;
      await f.sources.bindable(f.owner.id);
      f.pool.poolPublish = async (...args) => {
        arrived.resolve();
        await resume.promise;
        const result = await publish(...args);
        exposed = true;
        return result;
      };
      older = f.request().then(
        (lease) => ({ lease }),
        (error) => ({ error }),
      );
      await arrived.promise;
      f.state.private = true;
      await expect(
        otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-restoration-fence",
            egress: f.secondEgress,
            current: () => true,
          },
        }),
      ).rejects.toMatchObject({ code: "unauthorized" });
      resume.resolve();
      const result = await older;
      expect(result.lease).toBeUndefined();
      expect(exposed, "DELAYED_RESTORATION_CANNOT_EXPOSE_REVOKED_PUBLIC_SOURCE").toBe(false);
    } finally {
      resume.resolve();
      (await older)?.lease?.release();
      observerHeld?.release();
      held?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  test("a delayed recovery publication cannot expose a retained root after completed revocation", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish;
    let observer: Awaited<ReturnType<typeof f.request>> | undefined,
      recovery: Promise<unknown> | undefined,
      exposed = false;
    try {
      (await f.request()).release();
      observer = await otherSources.request({
        principalId: f.other.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "telemachus-retained-public-root",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      f.pool.poolPublish = async (...args) => {
        arrived.resolve();
        await resume.promise;
        const record = await publish(...args);
        exposed = true;
        return record;
      };
      recovery = f.sources.recover();
      await arrived.promise;
      f.state.private = true;
      await expect(
        otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-completed-revocation",
            egress: f.secondEgress,
            current: () => true,
          },
        }),
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect(f.pool.records.get(observer.rootId)?.publicationRevoked).toBe(true);
      expect(existsSync(join(observer.viewPath, observer.rootId, "README.md"))).toBe(false);
      resume.resolve();
      await recovery;
      expect(exposed, "NATIVE_WITHDRAWAL_REFUSES_DELAYED_RETAINED_ROOT_PUBLICATION").toBe(false);
    } finally {
      resume.resolve();
      await recovery;
      observer?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  for (const observation of ["private", "unknown"] as const)
    test(`an older ${observation} invalidation cannot remove a fresh publication from another owner`, async () => {
      const f = await fixture(),
        otherDb = createUiDb(f.databasePath),
        otherSources = f.restart(otherDb);
      const arrived = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      const unpublish = f.pool.poolUnpublish,
        withdraw = f.pool.poolWithdraw;
      let paused = false,
        old: Awaited<ReturnType<typeof f.request>> | undefined,
        fresh: typeof old,
        invalidating: Promise<unknown> | undefined;
      const pause = async () => {
        if (!paused) {
          paused = true;
          arrived.resolve();
          await resume.promise;
        }
      };
      try {
        old = await f.request();
        f.pool.poolUnpublish = async (...args) => {
          await pause();
          return unpublish(...args);
        };
        f.pool.poolWithdraw = async (...args) => {
          const record = await withdraw(...args);
          await pause();
          return record;
        };
        if (observation === "private") f.state.private = true;
        else f.state.status = 503;
        invalidating = f.request().then(
          (lease) => {
            lease.release();
            return undefined;
          },
          (error) => error,
        );
        await arrived.promise;
        f.state.private = false;
        f.state.status = 200;
        fresh = await otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-newer-authorized-publication",
            egress: f.secondEgress,
            current: () => true,
          },
        });
        resume.resolve();
        await invalidating;
        expect(
          () => fresh!.assertAuthority(),
          "OLD_INVALIDATION_PRESERVES_FRESH_AUTHORITY",
        ).not.toThrow();
        expect(
          existsSync(join(fresh.viewPath, fresh.name, "README.md")),
          "OLD_INVALIDATION_PRESERVES_FRESH_PUBLICATION",
        ).toBe(true);
      } finally {
        resume.resolve();
        await invalidating;
        fresh?.release();
        old?.release();
        await otherSources.close();
        otherDb.close();
        await f.close();
      }
    });

  for (const observation of ["private", "unknown"] as const)
    for (const revision of ["main", "return-home"])
      test(`another source service fences a first ${revision} publication after ${observation} metadata`, async () => {
        const f = await fixture(),
          otherDb = createUiDb(f.databasePath),
          otherSources = f.restart(otherDb);
        const arrived = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>(),
          publish = f.pool.poolPublish;
        let path = "",
          paused = false;
        f.pool.poolPublish = async (...args) => {
          const result = await publish(...args);
          if (!paused) {
            paused = true;
            path = join(result.path!, "README.md");
            arrived.resolve();
            await resume.promise;
          }
          return result;
        };
        const older = f.sources
          .request({
            principalId: f.owner.id,
            repository,
            revision,
            acquisition: {
              turnId: "odysseus-first-publication",
              egress: f.egress,
              current: () => true,
            },
          })
          .then(
            (lease) => ({ lease, error: undefined }),
            (error) => ({ lease: undefined, error }),
          );
        try {
          await arrived.promise;
          expect(readFileSync(path, "utf8")).toContain("Odysseus");
          expect(f.db.query("SELECT 1 FROM reference_sources").get()).toBeNull();
          if (observation === "private") f.state.private = true;
          else f.state.status = 503;
          await expect(
            otherSources.request({
              principalId: f.other.id,
              repository,
              revision: "main",
              acquisition: {
                turnId: "telemachus-newer-metadata",
                egress: f.secondEgress,
                current: () => true,
              },
            }),
          ).rejects.toMatchObject({
            code: observation === "private" ? "unauthorized" : "unavailable",
          });
          expect(existsSync(path), "OTHER_SERVICE_HIDES_PENDING_FIRST_PUBLICATION").toBe(false);
          resume.resolve();
          const result = await older;
          expect(result.lease, "DURABLE_FENCE_REFUSES_OLDER_FIRST_PUBLICATION").toBeUndefined();
          expect(result.error).toMatchObject({ code: "unauthorized" });
          expect(
            f.db.query("SELECT 1 FROM reference_sources WHERE root_id IS NOT NULL").get(),
            "OLDER_PUBLICATION_CANNOT_RECREATE_CATALOG",
          ).toBeNull();
        } finally {
          resume.resolve();
          (await older).lease?.release();
          await otherSources.close();
          otherDb.close();
          await f.close();
        }
      });

  test("another source owner revokes the grant of a first private publication before its catalog receipt", async () => {
    const f = await fixture({ private: true }),
      issued = f.grant(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish;
    let path = "";
    f.pool.poolPublish = async (...args) => {
      const result = await publish(...args);
      path = join(result.path!, "README.md");
      arrived.resolve();
      await resume.promise;
      return result;
    };
    const older = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    try {
      await arrived.promise;
      expect(f.db.query("SELECT 1 FROM reference_sources").get()).toBeNull();
      revokeReferenceGrant(otherDb, {
        brain,
        principalId: f.owner.id,
        id: issued.id,
        now: Date.now(),
      });
      await otherSources.revoke({ grantIds: [issued.id], principalIds: [] });
      expect(existsSync(path), "OTHER_OWNER_REVOCATION_HIDES_PENDING_PRIVATE_PUBLICATION").toBe(
        false,
      );
      resume.resolve();
      expect((await older).error).toMatchObject({ code: "unauthorized" });
    } finally {
      resume.resolve();
      (await older).lease?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  test("another source owner retires a sealed staging identity before its delayed native publication", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish;
    let exposed = false,
      id = "";
    f.pool.poolPublish = async (...args) => {
      id = args[0];
      arrived.resolve();
      await resume.promise;
      const result = await publish(...args);
      exposed = true;
      return result;
    };
    const older = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    try {
      await arrived.promise;
      f.state.status = 503;
      await expect(
        otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-delayed-native-observation",
            egress: f.secondEgress,
            current: () => true,
          },
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(f.pool.records.get(id)?.state, "INVALIDATED_SEALED_STAGING_IDENTITY_IS_RETIRED").toBe(
        "reclaimed",
      );
      resume.resolve();
      const result = await older;
      expect(result.lease).toBeUndefined();
      expect(result.error).toBeDefined();
      expect(exposed, "DELAYED_NATIVE_PUBLICATION_CANNOT_EXPOSE_INVALIDATED_ROOT").toBe(false);
    } finally {
      resume.resolve();
      (await older).lease?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  test("an older fenced publisher cannot hide another service's fresh replacement", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const arrived = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      publish = f.pool.poolPublish;
    let paused = false,
      current: Awaited<ReturnType<typeof f.request>> | undefined;
    f.pool.poolPublish = async (...args) => {
      const result = await publish(...args);
      if (!paused) {
        paused = true;
        arrived.resolve();
        await resume.promise;
      }
      return result;
    };
    const older = f.request().then(
      (lease) => ({ lease, error: undefined }),
      (error) => ({ lease: undefined, error }),
    );
    try {
      await arrived.promise;
      f.state.status = 503;
      await expect(
        otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-unknown-observation",
            egress: f.secondEgress,
            current: () => true,
          },
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
      f.state.status = 200;
      current = await otherSources.request({
        principalId: f.other.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "telemachus-new-valid-publication",
          egress: f.secondEgress,
          current: () => true,
        },
      });
      resume.resolve();
      const result = await older;
      expect(result.error).toMatchObject({ code: "unauthorized" });
      expect(
        existsSync(join(current.viewPath, current.name, "README.md")),
        "OLDER_FENCED_PUBLISHER_PRESERVES_OTHER_SERVICE_PUBLICATION",
      ).toBe(true);
      expect(readFileSync(join(current.viewPath, current.name, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
      expect(
        () => current!.assertAuthority(),
        "OLDER_CLEANUP_CANNOT_REVOKE_NEW_PUBLICATION",
      ).not.toThrow();
    } finally {
      resume.resolve();
      (await older).lease?.release();
      current?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  test("fresh validation cannot revive another service's invalidated older lease", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    let held: Awaited<ReturnType<typeof f.request>> | undefined, current: typeof held;
    const request = () =>
      otherSources.request({
        principalId: f.other.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "telemachus-shared-validation",
          egress: f.secondEgress,
          current: () => true,
        },
      });
    try {
      held = await f.request();
      f.state.status = 503;
      await expect(request()).rejects.toMatchObject({ code: "unavailable" });
      f.state.status = 200;
      current = await request();
      expect(current.rootId).not.toBe(held.rootId);
      expect(
        () => held!.assertAuthority(),
        "DURABLE_GENERATION_CANNOT_REVIVE_INVALIDATED_LEASE",
      ).toThrow();
      expect(
        () => current!.assertAuthority(),
        "NEW_DURABLE_GENERATION_RETAINS_VALID_LEASE",
      ).not.toThrow();
    } finally {
      current?.release();
      held?.release();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  for (const observation of ["private", "unknown", "replacement"] as const)
    for (const wait of ["coverage", "native-grant", "held-refresh"] as const)
      test(`another source service's ${observation} observation fences a worktree during ${wait}`, async () => {
        const f = await fixture(),
          otherDb = createUiDb(f.databasePath),
          otherSources = f.restart(otherDb);
        const context = {
          turnId: "odysseus-shared-source-authority",
          egress: f.egress,
          current: () => f.state.current,
        };
        const invalidate = async () => {
          if (observation === "private") f.state.private = true;
          else if (observation === "unknown") f.state.status = 503;
          else f.state.ownerId = 202;
          const pending = otherSources.request({
            principalId: f.other.id,
            repository,
            revision: "main",
            acquisition: {
              turnId: "telemachus-other-source-owner",
              egress: f.secondEgress,
              current: () => true,
            },
          });
          if (observation === "replacement") (await pending).release();
          else
            await expect(pending).rejects.toMatchObject({
              code: observation === "private" ? "unauthorized" : "unavailable",
            });
          if (observation === "unknown")
            expect(
              otherDb
                .query("SELECT validated_at FROM reference_sources WHERE domain = 'public'")
                .get(),
              "OTHER_SERVICE_SUSPENSION_IS_DURABLE",
            ).toEqual({ validated_at: 0 });
        };
        const worktrees = createReferenceWorktrees({
          db: f.db,
          pool: f.pool,
          sources: f.sources,
          coverage: async () => {
            if (wait === "coverage") await invalidate();
          },
        });
        let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
        try {
          const item = await worktrees.allocate({
            principalId: f.owner.id,
            repository,
            revision: "main",
            acquisition: context,
          });
          generation = await worktrees.openGeneration({
            principalId: f.owner.id,
            turnId: context.turnId,
            profile: "governed",
          });
          if (wait === "native-grant") {
            const access = f.pool.poolAccess;
            f.pool.poolAccess = async (...args) => {
              const result = await access(...args);
              await invalidate();
              return result;
            };
          }
          if (wait === "held-refresh") {
            await worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            });
            const request = f.sources.request;
            f.sources.request = async (input) => {
              const lease = await request(input);
              await invalidate();
              return lease;
            };
          }
          await expect(
            worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            }),
            "WORKTREE_RECHECKS_OTHER_SERVICE_DURABLE_AUTHORITY",
          ).rejects.toMatchObject({
            code: observation === "unknown" ? "unavailable" : "unauthorized",
          });
          expect(
            f.pool.records.get(item.id)!.access,
            "OTHER_SERVICE_INVALIDATION_PARKS_WORKTREE",
          ).toBeNull();
          expect(
            existsSync(join(generation.path, item.id, "README.md")),
            "OTHER_SERVICE_INVALIDATION_HIDES_WORKTREE_FILES",
          ).toBe(false);
          expect(
            worktrees.get({ worktreeId: item.id, principalId: f.owner.id }).generation,
          ).toBeNull();
        } finally {
          if (generation) await worktrees.closeGeneration(generation.id);
          await worktrees.close();
          await otherSources.close();
          otherDb.close();
          await f.close();
        }
      });

  test("another service's valid check preserves the waiting source lease", async () => {
    const f = await fixture(),
      otherDb = createUiDb(f.databasePath),
      otherSources = f.restart(otherDb);
    const context = {
      turnId: "odysseus-shared-valid-authority",
      egress: f.egress,
      current: () => f.state.current,
    };
    const worktrees = createReferenceWorktrees({
      db: f.db,
      pool: f.pool,
      sources: f.sources,
      coverage: async () => {
        const lease = await otherSources.request({
          principalId: f.other.id,
          repository,
          revision: "main",
          acquisition: {
            turnId: "telemachus-valid-source-check",
            egress: f.secondEgress,
            current: () => true,
          },
        });
        lease.release();
      },
    });
    let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
    try {
      const item = await worktrees.allocate({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: context,
      });
      generation = await worktrees.openGeneration({
        principalId: f.owner.id,
        turnId: context.turnId,
        profile: "governed",
      });
      await worktrees.access({
        worktreeId: item.id,
        principalId: f.owner.id,
        generation: generation.id,
        acquisition: context,
      });
      expect(
        readFileSync(join(generation.path, item.id, "README.md"), "utf8"),
        "OTHER_SERVICE_VALIDATION_PRESERVES_AUTHORIZED_WORKTREE",
      ).toContain("Odysseus");
    } finally {
      if (generation) await worktrees.closeGeneration(generation.id);
      await worktrees.close();
      await otherSources.close();
      otherDb.close();
      await f.close();
    }
  });

  for (const observation of ["private", "unknown"] as const)
    for (const wait of ["coverage", "native-grant", "held-refresh"] as const)
      test(`a public worktree cannot outlive newer ${observation} authority during ${wait}`, async () => {
        const f = await fixture();
        const context = {
          turnId: "odysseus-public-worktree",
          egress: f.egress,
          current: () => f.state.current,
        };
        const invalidate = async () => {
          if (observation === "private") f.state.private = true;
          else f.state.status = 503;
          await expect(
            f.request(f.other.id, "telemachus-newer-authority", f.secondEgress),
          ).rejects.toMatchObject({
            code: observation === "private" ? "unauthorized" : "unavailable",
          });
        };
        const worktrees = createReferenceWorktrees({
          db: f.db,
          pool: f.pool,
          sources: f.sources,
          coverage: async () => {
            if (wait === "coverage") await invalidate();
          },
        });
        let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
        try {
          const item = await worktrees.allocate({
            principalId: f.owner.id,
            repository,
            revision: "main",
            acquisition: context,
          });
          generation = await worktrees.openGeneration({
            principalId: f.owner.id,
            turnId: context.turnId,
            profile: "governed",
          });
          if (wait === "native-grant") {
            const access = f.pool.poolAccess;
            f.pool.poolAccess = async (...args) => {
              const result = await access(...args);
              await invalidate();
              return result;
            };
          }
          if (wait === "held-refresh") {
            await worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            });
            expect(readFileSync(join(generation.path, item.id, "README.md"), "utf8")).toContain(
              "Odysseus",
            );
            const request = f.sources.request;
            f.sources.request = async (input) => {
              const lease = await request(input);
              if (input.principalId === f.owner.id) await invalidate();
              return lease;
            };
          }
          await expect(
            worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            }),
            "PUBLIC_WORKTREE_RECHECKS_NEWER_SOURCE_AUTHORITY",
          ).rejects.toMatchObject({
            code: observation === "private" ? "unauthorized" : "unavailable",
          });
          expect(
            f.pool.records.get(item.id)!.access,
            "INVALIDATED_PUBLIC_WORKTREE_IS_PARKED",
          ).toBeNull();
          expect(
            existsSync(join(generation.path, item.id, "README.md")),
            "INVALIDATED_PUBLIC_WORKTREE_FILES_ARE_HIDDEN",
          ).toBe(false);
          expect(
            worktrees.get({ worktreeId: item.id, principalId: f.owner.id }).generation,
            "INVALIDATED_PUBLIC_WORKTREE_HOLDER_IS_CLEARED",
          ).toBeNull();
        } finally {
          if (generation) await worktrees.closeGeneration(generation.id);
          await worktrees.close();
          await f.close();
        }
      });

  for (const authority of ["principal", "credential"] as const)
    test(`worktree coverage cannot outlive its acquiring ${authority} after wire shutdown`, async () => {
      const f = await fixture({ private: authority === "credential" });
      if (authority === "credential") f.grant();
      const context = {
        turnId: "odysseus-live-worktree-authority",
        egress: f.egress,
        current: () => f.state.current,
      };
      const worktrees = createReferenceWorktrees({
        db: f.db,
        pool: f.pool,
        sources: f.sources,
        coverage: async () => {
          if (authority === "principal") revokePrincipal(f.db, f.owner.id, Date.now());
          else f.credentials.GITHUB_TOKEN = undefined;
        },
      });
      let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
      try {
        const item = await worktrees.allocate({
          principalId: f.owner.id,
          repository,
          revision: "main",
          acquisition: context,
        });
        generation = await worktrees.openGeneration({
          principalId: f.owner.id,
          turnId: context.turnId,
          profile: "governed",
        });
        await expect(
          worktrees.access({
            worktreeId: item.id,
            principalId: f.owner.id,
            generation: generation.id,
            acquisition: context,
          }),
          "WORKTREE_RETAINS_LIVE_AUTHORITY_AFTER_WIRE_SHUTDOWN",
        ).rejects.toMatchObject({ code: "unauthorized" });
        expect(
          f.pool.records.get(item.id)!.access,
          "LOST_ACQUISITION_AUTHORITY_CANNOT_MOUNT_WORKTREE",
        ).toBeNull();
        expect(
          existsSync(join(generation.path, item.id, "README.md")),
          "LOST_ACQUISITION_AUTHORITY_HIDES_WORKTREE_FILES",
        ).toBe(false);
      } finally {
        if (generation) await worktrees.closeGeneration(generation.id);
        await worktrees.close();
        await f.close();
      }
    });

  for (const wait of ["native-create", "checkpoint"] as const)
    test(`a public allocation cannot outlive newer private authority during ${wait}`, async () => {
      const f = await fixture();
      const context = {
        turnId: "odysseus-public-allocation",
        egress: f.egress,
        current: () => f.state.current,
      };
      const worktrees = createReferenceWorktrees({
        db: f.db,
        pool: f.pool,
        sources: f.sources,
        coverage: async () => {},
      });
      const invalidate = async () => {
        f.state.private = true;
        await expect(
          f.request(f.other.id, "telemachus-newer-authority", f.secondEgress),
        ).rejects.toMatchObject({ code: "unauthorized" });
      };
      try {
        if (wait === "native-create") {
          const create = f.pool.poolCreate;
          f.pool.poolCreate = async (...args) => {
            const result = await create(...args);
            if (args[1] === "worktree") await invalidate();
            return result;
          };
        } else {
          const checkpoint = f.pool.poolCheckpoint;
          f.pool.poolCheckpoint = async (...args) => {
            const result = await checkpoint(...args);
            await invalidate();
            return result;
          };
        }
        await expect(
          worktrees.allocate({
            principalId: f.owner.id,
            repository,
            revision: "main",
            acquisition: context,
          }),
          "PUBLIC_ALLOCATION_RECHECKS_NEWER_SOURCE_AUTHORITY",
        ).rejects.toMatchObject({ code: "unauthorized" });
        expect(worktrees.list(f.owner.id), "INVALIDATED_PUBLIC_ALLOCATION_IS_DISCARDED").toEqual(
          [],
        );
        expect(
          [...f.pool.records.values()].filter(
            (record) => record.purpose === "worktree" && record.state !== "reclaimed",
          ),
          "INVALIDATED_PUBLIC_ALLOCATION_LEAVES_NO_ROOT",
        ).toEqual([]);
      } finally {
        await worktrees.close();
        await f.close();
      }
    });

  for (const initialPrivate of [true, false])
    for (const wait of [
      "coverage",
      "native-grant",
      "grant-write",
      "held-refresh",
      "held-write",
    ] as const)
      test(`a ${initialPrivate ? "private" : "public-to-private"} worktree loses mounted access when its grant is revoked during ${wait}`, async () => {
        const f = await fixture({ private: initialPrivate }),
          issued = f.grant();
        const revoke = () => {
          expect(
            revokeReferenceGrant(f.db, {
              brain,
              principalId: f.owner.id,
              id: issued.id,
              now: Date.now(),
            }),
          ).not.toBeNull();
        };
        const context = {
          turnId: "odysseus-private-worktree",
          egress: f.egress,
          current: () => f.state.current,
        };
        const worktrees = createReferenceWorktrees({
          db: f.db,
          pool: f.pool,
          sources: f.sources,
          coverage: async () => {
            if (wait === "coverage") revoke();
          },
        });
        let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
        try {
          const item = await worktrees.allocate({
            principalId: f.owner.id,
            repository,
            revision: "main",
            acquisition: context,
          });
          generation = await worktrees.openGeneration({
            principalId: f.owner.id,
            turnId: context.turnId,
            profile: "governed",
          });
          if (wait.startsWith("held-")) {
            await worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            });
            expect(
              existsSync(join(generation.path, item.id, "README.md")),
              "PRIVATE_WORKTREE_WAS_GRANTED_BEFORE_REVOCATION",
            ).toBe(true);
          }
          f.state.private = true;
          if (wait.endsWith("write"))
            f.db
              .exec(`CREATE TRIGGER odysseus_revoke_during_worktree_grant AFTER UPDATE OF holder ON reference_worktrees
          WHEN NEW.holder IS NOT NULL BEGIN UPDATE reference_grants SET revoked_at = 1 WHERE revoked_at IS NULL; END`);
          if (wait === "native-grant") {
            const access = f.pool.poolAccess;
            f.pool.poolAccess = async (...args) => {
              const result = await access(...args);
              revoke();
              return result;
            };
          }
          if (wait === "held-refresh") {
            const request = f.sources.request;
            f.sources.request = async (input) => {
              const result = await request(input);
              revoke();
              return result;
            };
          }
          await expect(
            worktrees.access({
              worktreeId: item.id,
              principalId: f.owner.id,
              generation: generation.id,
              acquisition: context,
            }),
            "MANAGED_PRIVATE_WORKTREE_RECHECKS_POST_WAIT_GRANT",
          ).rejects.toMatchObject({ code: "unauthorized" });
          expect(
            f.pool.records.get(item.id)!.access,
            "MANAGED_PRIVATE_WORKTREE_REVOKED_MOUNT_IS_PARKED",
          ).toBeNull();
          expect(
            existsSync(join(generation.path, item.id, "README.md")),
            "MANAGED_PRIVATE_WORKTREE_REVOKED_FILES_ARE_HIDDEN",
          ).toBe(false);
          expect(
            worktrees.get({ worktreeId: item.id, principalId: f.owner.id }).generation,
            "MANAGED_PRIVATE_WORKTREE_REVOKED_HOLDER_IS_CLEARED",
          ).toBeNull();
        } finally {
          if (generation) await worktrees.closeGeneration(generation.id);
          await worktrees.close();
          await f.close();
        }
      });

  test("a public-to-private worktree can still be accessed while its private grant remains live", async () => {
    const f = await fixture();
    f.grant();
    const context = {
      turnId: "odysseus-transition-worktree",
      egress: f.egress,
      current: () => f.state.current,
    };
    const worktrees = createReferenceWorktrees({
      db: f.db,
      pool: f.pool,
      sources: f.sources,
      coverage: async () => {},
    });
    let generation: Awaited<ReturnType<typeof worktrees.openGeneration>> | undefined;
    try {
      const item = await worktrees.allocate({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: context,
      });
      f.state.private = true;
      generation = await worktrees.openGeneration({
        principalId: f.owner.id,
        turnId: context.turnId,
        profile: "governed",
      });
      const accessed = await worktrees.access({
        worktreeId: item.id,
        principalId: f.owner.id,
        generation: generation.id,
        acquisition: context,
      });
      expect(accessed.generation).toBe(generation.id);
      expect(readFileSync(join(generation.path, item.id, "README.md"), "utf8")).toContain(
        "Odysseus",
      );
    } finally {
      if (generation) await worktrees.closeGeneration(generation.id);
      await worktrees.close();
      await f.close();
    }
  });

  for (const wait of ["native-create", "checkpoint", "activation-write"] as const)
    test(`a private allocation is discarded when its grant is revoked during ${wait}`, async () => {
      const f = await fixture({ private: true }),
        issued = f.grant();
      const context = {
        turnId: "odysseus-private-allocation",
        egress: f.egress,
        current: () => f.state.current,
      };
      const worktrees = createReferenceWorktrees({
        db: f.db,
        pool: f.pool,
        sources: f.sources,
        coverage: async () => {},
      });
      const revoke = () => {
        expect(
          revokeReferenceGrant(f.db, {
            brain,
            principalId: f.owner.id,
            id: issued.id,
            now: Date.now(),
          }),
        ).not.toBeNull();
      };
      try {
        if (wait === "native-create") {
          const create = f.pool.poolCreate;
          f.pool.poolCreate = async (...args) => {
            const result = await create(...args);
            if (args[1] === "worktree") revoke();
            return result;
          };
        }
        if (wait === "checkpoint") {
          const checkpoint = f.pool.poolCheckpoint;
          f.pool.poolCheckpoint = async (...args) => {
            const result = await checkpoint(...args);
            revoke();
            return result;
          };
        }
        if (wait === "activation-write")
          f.db
            .exec(`CREATE TRIGGER odysseus_revoke_at_worktree_activation AFTER UPDATE OF state ON reference_worktrees
          WHEN NEW.state = 'active' BEGIN UPDATE reference_grants SET revoked_at = 1 WHERE revoked_at IS NULL; END`);
        await expect(
          worktrees.allocate({
            principalId: f.owner.id,
            repository,
            revision: "main",
            acquisition: context,
          }),
          "MANAGED_PRIVATE_ALLOCATION_RECHECKS_POST_WAIT_GRANT",
        ).rejects.toMatchObject({ code: "unauthorized" });
        expect(
          worktrees.list(f.owner.id),
          "MANAGED_PRIVATE_REVOKED_ALLOCATION_IS_DISCARDED",
        ).toEqual([]);
        expect(
          [...f.pool.records.values()].filter(
            (record) => record.purpose === "worktree" && record.state !== "reclaimed",
          ),
          "MANAGED_PRIVATE_REVOKED_ALLOCATION_LEAVES_NO_ROOT",
        ).toEqual([]);
      } finally {
        await worktrees.close();
        await f.close();
      }
    });
});

test("identity observation time precedes delayed publication and lease waits", async () => {
  const f = await fixture(),
    observedAt = f.state.clock,
    publish = f.pool.poolPublish;
  f.state.metadataClockStep = 10;
  f.pool.poolPublish = async (...args) => {
    f.state.clock += 1000;
    return publish(...args);
  };
  try {
    const lease = await f.request();
    try {
      expect(
        lease.identityObservation!.observedAt,
        "IDENTITY_TIME_COMES_FROM_METADATA_RESPONSE",
      ).toBe(observedAt + 20);
      expect(f.state.clock).toBeGreaterThan(observedAt);
    } finally {
      lease.release();
    }
  } finally {
    await f.close();
  }
});

test("close(signal) does not spin when managedRequest awaits pendingRecording after inner work settles (#5129)", async () => {
  const f = await fixture();
  let published = false;
  let stallOnOuter = false;
  const publish = f.pool.poolPublish;
  f.pool.poolPublish = async (...args) => {
    const out = await publish(...args);
    published = true;
    return out;
  };
  const stallEntered = Promise.withResolvers<void>();
  const stallRelease = Promise.withResolvers<void>();
  let pendingAfterPublish = 0;
  try {
    const req = f.sources
      .request({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "odysseus-close-outer-pending",
          egress: f.egress,
          current: () => true,
          pendingRecording: () => {
            // inner's final settledCurrent() runs once after publish; the next call is outer's post-inner await!
            if (published && ++pendingAfterPublish === 2 && !stallOnOuter) {
              stallOnOuter = true;
              stallEntered.resolve();
              return [stallRelease.promise];
            }
            return [];
          },
        },
      })
      .then(
        (lease) => {
          lease.release();
        },
        () => {},
      );

    await stallEntered.promise;
    const grace = new AbortController();
    const timer = setTimeout(() => grace.abort(new Error("grace elapsed")), 25);
    const started = performance.now();
    await f.sources.close(grace.signal);
    clearTimeout(timer);
    // If close() spun on already-settled inner operation.promise, setTimeout would never fire.
    expect(performance.now() - started, "CLOSE_RESPECTS_GRACE_WITHOUT_MICROTASK_SPIN").toBeLessThan(
      2000,
    );
    expect(grace.signal.aborted, "GRACE_MACROTASK_FIRED").toBe(true);

    stallRelease.resolve();
    await req;
  } finally {
    stallRelease.resolve();
    await f.close();
  }
});

test("close(signal) rejects managedRequest stalled in initial pendingRecording without touching closed DB (#5129)", async () => {
  const f = await fixture();
  const entryStall = Promise.withResolvers<void>();
  const entryEntered = Promise.withResolvers<void>();
  let entryError: unknown = null;
  let resumedAfterYield = false;
  let cleanupRan = false;
  try {
    const req = f.sources
      .request({
        principalId: f.owner.id,
        repository,
        revision: "main",
        acquisition: {
          turnId: "odysseus-close-entry-pending",
          egress: f.egress,
          current: () => true,
          pendingRecording: function* () {
            entryEntered.resolve();
            try {
              yield entryStall.promise;
              resumedAfterYield = true;
              // Production pendingRecording reads safety from db after yield; must never run once abandoned.
              f.db.query("SELECT 1").get();
            } finally {
              // Production effective-safety.ts clears its timer and listener in finally; must run on abandonment.
              cleanupRan = true;
            }
          },
        },
      })
      .then(
        (lease) => {
          lease.release();
        },
        (err) => {
          entryError = err;
        },
      );

    await entryEntered.promise;
    const grace = new AbortController();
    const timer = setTimeout(() => grace.abort(new Error("grace elapsed")), 25);
    await f.sources.close(grace.signal);
    clearTimeout(timer);
    // Close DB via fixture teardown path before releasing stalled initial pendingRecording.
    f.db.close();
    entryStall.resolve();
    await req;
    expect(resumedAfterYield, "PENDING_RECORDING_GENERATOR_NOT_RESUMED_AFTER_ABANDONED").toBe(
      false,
    );
    expect(cleanupRan, "PENDING_RECORDING_GENERATOR_FINALLY_CLEANUP_RAN").toBe(true);
    expect(entryError, "MANAGED_REQUEST_REJECTS_CLOSED_BEFORE_DB_ACCESS").toMatchObject({
      code: "cancelled",
    });
  } finally {
    entryStall.resolve();
    await f.close().catch(() => {});
  }
});

test("authority fences return to empty once no lease or acquisition holds their sources (#5398)", async () => {
  const f = await fixture(),
    resolve = f.transport.resolve;
  try {
    const revisions = Array.from({ length: 12 }, (_, i) => `voyage-${i}`);
    for (const [i, revision] of revisions.entries()) {
      const acquisition = (turnId: string) => ({
        turnId,
        egress: f.egress,
        current: () => f.state.current,
      });
      const held = await f.sources.request({
        principalId: f.owner.id,
        repository,
        revision,
        acquisition: acquisition(`odysseus-${revision}`),
      });
      try {
        // Alternate a revision withdrawal (both domains) with a repository-wide denial.
        f.transport.resolve = async () => ({
          ok: false,
          reason: i % 2 ? "denied" : "missing",
          detail: "Poseidon sank this revision.",
        });
        await expect(
          f.sources.request({
            principalId: f.owner.id,
            repository,
            revision,
            acquisition: acquisition(`odysseus-fence-${revision}`),
          }),
        ).rejects.toMatchObject({ code: i % 2 ? "unauthorized" : "missing" });
        f.transport.resolve = resolve;
        expect(() => held.assertAuthority(), "A_HELD_LEASE_IS_FENCED").toThrow(
          ReferenceSourceError,
        );
        expect(f.sources.authorityFenceKeys(), "A_LIVE_LEASE_KEEPS_ITS_FENCE").toBeGreaterThan(0);
      } finally {
        f.transport.resolve = resolve;
        held.release();
      }
      expect(() => held.assertAuthority(), "A_RELEASED_LEASE_STAYS_REFUSED").toThrow(
        ReferenceSourceError,
      );
    }
    await f.sources.bindable(f.other.id);
    expect(f.sources.authorityFenceKeys(), "AUTHORITY_FENCES_RETURN_TO_EMPTY").toBe(0);
  } finally {
    f.transport.resolve = resolve;
    await f.close();
  }
});

test("an acquisition that captured a key before its fence is still refused, and a withdrawn released lease stays refused (#5398)", async () => {
  const f = await fixture(),
    arrived = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>(),
    observed = Promise.withResolvers<void>();
  const publish = f.pool.poolPublish,
    open = f.github.open;
  let earlier:
      | Promise<{ lease?: Awaited<ReturnType<typeof f.request>>; error?: unknown }>
      | undefined,
    later: typeof earlier;
  try {
    const released = await f.request();
    released.release();
    expect(f.sources.authorityFenceKeys(), "NOTHING_HOLDS_A_RELEASED_SOURCE").toBe(0);
    f.pool.poolPublish = async (...args) => {
      const result = await publish(...args);
      arrived.resolve();
      await resume.promise;
      return result;
    };
    earlier = f.sources
      .request({
        principalId: f.owner.id,
        repository,
        revision: "return-home",
        acquisition: {
          turnId: "odysseus-earlier-public-turn",
          egress: f.egress,
          current: () => f.state.current,
        },
      })
      .then(
        (lease) => ({ lease }),
        (error) => ({ error }),
      );
    await arrived.promise;
    f.pool.poolPublish = publish;
    // Its public and private revision and repository keys.
    expect(f.sources.authorityFenceKeys(), "AN_IN_FLIGHT_ACQUISITION_HOLDS_ITS_KEYS").toBe(4);
    // A newer private observation fences every public revision of the repository.
    f.state.private = true;
    f.grant();
    f.github.open = async (input) => {
      try {
        return await open({
          ...input,
          withdrawPublic: async () => {
            observed.resolve();
            await input.withdrawPublic?.();
          },
        });
      } finally {
        observed.resolve();
      }
    };
    later = f.request().then(
      (lease) => ({ lease }),
      (error) => ({ error }),
    );
    await observed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    resume.resolve();
    expect((await earlier).error, "A_CAPTURE_BEFORE_THE_FENCE_IS_REFUSED").toMatchObject({
      code: "unauthorized",
    });
    (await later).lease?.release();
    await f.sources.bindable(f.other.id);
    expect(f.sources.authorityFenceKeys(), "FENCES_FORGOTTEN_ONCE_NOTHING_HOLDS_THEM").toBe(0);
    // Withdrawn and gone from the catalog; the unmanaged bind-expiry test proves the durable refusal alone.
    expect(() => released.assertAuthority(), "A_WITHDRAWN_RELEASED_LEASE_STAYS_REFUSED").toThrow(
      "This source publication is no longer authoritative.",
    );
  } finally {
    resume.resolve();
    f.pool.poolPublish = publish;
    f.github.open = open;
    (await earlier)?.lease?.release();
    (await later)?.lease?.release();
    await f.close();
  }
});

test("an in-flight acquisition is refused by a fence whose durable generation has not committed yet (#5398)", async () => {
  const f = await fixture({ worker: true }),
    sealed = Promise.withResolvers<string>(),
    resume = Promise.withResolvers<void>(),
    denied = Promise.withResolvers<void>();
  const fenced = Promise.withResolvers<"refused" | "revalidated">();
  const seal = f.pool.poolSeal,
    resolve = f.transport.resolve,
    open = f.github.open;
  const entered = new Int32Array(new SharedArrayBuffer(4)),
    release = new Int32Array(new SharedArrayBuffer(4));
  const unblock = () => {
    Atomics.store(release, 0, 1);
    Atomics.notify(release, 0);
  };
  let earlier:
      | Promise<{ lease?: Awaited<ReturnType<typeof f.request>>; error?: unknown }>
      | undefined,
    later: typeof earlier,
    gate: Promise<unknown> | undefined;
  try {
    // The earlier acquisition's own wire: its abort is the fence refusing it, its next revalidation is the fence missed.
    f.github.open = async (input) => {
      f.github.open = open;
      input.signal?.addEventListener("abort", () => fenced.resolve("refused"), { once: true });
      const access = await open(input);
      return Object.freeze({
        ...access,
        async revalidate() {
          fenced.resolve("revalidated");
          return access.revalidate();
        },
      });
    };
    f.pool.poolSeal = async (...args) => {
      const record = await seal(...args);
      sealed.resolve(args[0]);
      await resume.promise;
      return record;
    };
    earlier = f.request().then(
      (lease) => ({ lease }),
      (error) => ({ error }),
    );
    const staging = await sealed.promise;
    f.pool.poolSeal = seal;
    expect(f.sources.authorityFenceKeys(), "THE_PAUSED_ACQUISITION_HOLDS_ITS_KEYS").toBe(4);
    // Hold the write worker: the fence's durable generation stays uncommitted.
    const held = f.writer!.channel(probe, { table: "odysseus_log" });
    await held.ready;
    gate = held.call("gate", entered, release);
    await Atomics.waitAsync(entered, 0, 0).value;
    // Another turn's Git denial fences the repository in both domains; metadata stays public.
    f.transport.resolve = async () => {
      denied.resolve();
      return { ok: false, reason: "denied", detail: "Poseidon closed the harbour." };
    };
    later = f.request(f.other.id, "telemachus-denied-turn", f.secondEgress).then(
      (lease) => ({ lease }),
      (error) => ({ error }),
    );
    await denied.promise;
    await new Promise<void>((next) => setImmediate(next));
    f.transport.resolve = resolve;
    // A third acquisition holds the same keys while it waits for admission, then gives up:
    // another holder's release must not forget a key the paused acquisition still holds.
    const cancel = new AbortController();
    const waiting = f.sources
      .request({
        principalId: f.other.id,
        repository,
        revision: "main",
        signal: cancel.signal,
        acquisition: {
          turnId: "telemachus-waiting-turn",
          egress: f.secondEgress,
          current: () => true,
        },
      })
      .then(
        () => "admitted",
        (error) => error,
      );
    await until(
      () => f.sources.activity().waiting === 1,
      "the third acquisition waiting for admission",
    );
    cancel.abort();
    expect(await waiting, "THE_WAITING_ACQUISITION_RELEASES_ITS_HOLDS").toMatchObject({
      code: "cancelled",
    });
    resume.resolve();
    expect(await fenced.promise, "IN_PROCESS_FENCE_REFUSES_BEFORE_THE_DURABLE_COMMIT").toBe(
      "refused",
    );
    unblock();
    await gate;
    expect((await earlier).error, "FENCED_CAPTURE_IS_REFUSED").toMatchObject({
      code: "unauthorized",
    });
    expect(
      f.pool.events.filter((event) => event.operation === "publish" && event.id === staging),
      "FENCED_ACQUISITION_NEVER_PUBLISHES",
    ).toEqual([]);
    expect((await later).error).toMatchObject({ code: "unauthorized" });
    await f.sources.bindable(f.other.id);
    expect(f.sources.authorityFenceKeys(), "WINDOW_FENCES_FORGOTTEN_AFTER_COMMIT").toBe(0);
  } finally {
    unblock();
    resume.resolve();
    f.pool.poolSeal = seal;
    f.transport.resolve = resolve;
    f.github.open = open;
    await gate?.catch(() => {});
    (await earlier)?.lease?.release();
    (await later)?.lease?.release();
    await f.close();
  }
});
