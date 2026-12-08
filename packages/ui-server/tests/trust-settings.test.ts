import { createGovernancePolicyReader } from "../src/brain/governance-policy.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import * as fs from "node:fs";
import { afterEach, expect, test, spyOn } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  symlinkSync,
  openSync,
  closeSync,
  constants,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { Hono } from "hono";
import { createKeyedLock, BRAIN_LOCK_KEY } from "@schlessera/brain-ui-sdk/server";
import { createTrustSettings, TRUST_PROJECTION_LOCK_KEY } from "../src/brain/trust-settings.js";
import { createTrustSettingsRoutes } from "../src/routes/trust-settings.js";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { authGuard, authRoutes, type AuthRuntime } from "../src/middleware/auth.js";
import { resolveServerConfig } from "../src/config/env.js";
import { resolvePrincipal, isUsablePrincipal } from "../src/db/principals.js";
import type { AppEnv } from "../src/app-env.js";
import { connect } from "node:net";
import { fixtureTls } from "./fixtures/fixture-tls.js";
import { createGitHubReferenceAccess } from "../src/brain/github-reference-access.js";
import { createTrustGitHubIdentity } from "../src/brain/trust-github-identity.js";
import { createPrincipal, revokePrincipal } from "../src/db/principals.js";
import { createReferenceGrant, revokeReferenceGrant } from "../src/db/reference-grants.js";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const initial =
  "---\nschema_version: 1\n# Keep ordinary configuration\nprofiles: {interactive: governed}\nbudgets: {turn: {block_usd: 17}}\n---\nThe voyage policy.\n";
const rule = {
  id: "ithaca",
  label: "Ithaca",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: {
    kind: "web_origin" as const,
    scheme: "https" as const,
    host: "example.org",
    port: 443,
  },
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
async function fixture(patch: Partial<Parameters<typeof createTrustSettings>[0]> = {}) {
  const scratch = join(import.meta.dir, "../../../tmp/trust-settings-tests");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "case-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "context/policies"), { recursive: true });
  const path = join(root, "context/policies/governance.md");
  writeFileSync(path, initial);
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  cleanup.push(async () => {
    await writer.close();
    db.close();
  });
  const lock = createKeyedLock();
  let auth: string | null = "owner-epoch";
  const observations: string[] = [];
  const options = {
    root,
    db,
    writer,
    lock,
    authority: (id: string) => (id === "odysseus" ? auth : null),
    observe: async (id: string, publish: () => void | Promise<void>) => {
      observations.push(id);
      await publish();
    },
    ...patch,
  };
  const settings = createTrustSettings(options);
  const prepare = async (change: unknown = { action: "create", rule }) => {
    const p = await settings.list("odysseus");
    return settings.prepare("odysseus", {
      version: 1,
      expectedTrustRevision: p.revision,
      expectedPolicyHash: p.policyHash,
      change,
    });
  };
  const commit = (p: Awaited<ReturnType<typeof prepare>>, change = {}) =>
    settings.commit("odysseus", {
      version: 1,
      requestId: p.receipt.requestId,
      reviewId: p.review.reviewId,
      reviewedBytesHash: p.review.reviewedBytesHash,
      ...change,
    });
  return {
    root,
    path,
    db,
    writer,
    lock,
    settings,
    options,
    prepare,
    commit,
    observations,
    revoke: () => {
      auth = null;
    },
  };
}
test("real descriptor CRUD is exact, durable and creates no agent turn; readback reflects another device removal", async () => {
  const f = await fixture(),
    draft = await f.prepare();
  expect(draft.review.base).toBe(initial);
  expect(draft.review.proposed).toContain("# Keep ordinary configuration");
  const saved = await f.commit(draft);
  expect(saved.receipt.publication).toBe("proved");
  expect(saved.receipt.enforcement).toBe("unavailable");
  expect(saved.receipt.currentRule).toBe("present");
  expect(readFileSync(f.path, "utf8")).toBe(draft.review.proposed);
  const edit = await f.prepare({
    action: "edit",
    rule: { ...rule, label: "The home harbor", recipientWhileRestricted: true },
  });
  await f.commit(edit);
  expect((await f.settings.list("odysseus")).origins[0]!.recipientWhileRestricted).toBe(true);
  const remove = await f.prepare({ action: "remove", ruleId: rule.id });
  await f.commit(remove);
  expect((await f.settings.read("odysseus", draft.receipt.requestId)).receipt.currentRule).toBe(
    "removed",
  );
  expect((await f.commit(draft)).receipt.currentRule).toBe("removed");
  expect(f.observations).toHaveLength(3);
  expect(f.db.query("SELECT count(*) n FROM sessions").get()).toEqual({ n: 0 });
  expect(f.db.query("SELECT count(*) n FROM policy_proposals").get()).toEqual({ n: 0 });
  expect((await f.settings.list("odysseus")).capabilities.repositoryRules).toBe(false);
});
for (const stage of ["writing", "file_published"])
  test(`readback waiting on a ${stage} commit returns its completed durable receipt`, async () => {
    let ready!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => {
        ready = resolve;
      }),
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
    const f = await fixture({
        checkpoint: async (value) => {
          if (value === stage) {
            ready();
            await held;
          }
        },
      }),
      draft = await f.prepare();
    const pendingCommit = f.commit(draft);
    try {
      await reached;
      const pendingRead = f.settings.read("odysseus", draft.receipt.requestId);
      release();
      const [read, committed] = await Promise.all([pendingRead, pendingCommit]);
      expect(read.receipt, "SETTINGS_READ_AFTER_LOCK_USES_COMPLETED_DURABLE_RECEIPT").toEqual(
        committed.receipt,
      );
      expect(read.receipt.publication).toBe("proved");
    } finally {
      release();
      await pendingCommit.catch(() => {});
    }
  });

test("changed request, foreign principal, arbitrary handles and expired reviews cannot replay", async () => {
  let now = 1000;
  const f = await fixture({ now: () => now }),
    draft = await f.prepare();
  await expect(f.commit(draft, { reviewedBytesHash: "a".repeat(64) })).rejects.toThrow(
    "request_conflict",
  );
  await expect(f.settings.read("telemachus", draft.receipt.requestId)).rejects.toThrow(
    "unauthorized",
  );
  await expect(f.commit(draft, { requestId: "forged" })).rejects.toThrow("unavailable");
  now += 900001;
  await expect(f.commit(draft)).rejects.toThrow("request_expired");
  expect((await f.settings.read("odysseus", draft.receipt.requestId)).review.proposed).toBe(
    draft.review.proposed,
  );
  expect(readFileSync(f.path, "utf8")).toBe(initial);
});
for (const race of ["bytes", "symlink", "ancestor", "inode", "revoke"] as const)
  test(`last publication check refuses ${race} after an async observation wait`, async () => {
    let mutate = () => {};
    const f = await fixture({
      observe: async (_id, publish) => {
        await Promise.resolve();
        mutate();
        publish();
      },
    });
    const draft = await f.prepare();
    let held: number | undefined;
    mutate = () => {
      if (race === "revoke") f.revoke();
      else if (race === "bytes") writeFileSync(f.path, initial + "Other tab.\n");
      else if (race === "ancestor") {
        renameSync(join(f.root, "context"), join(f.root, "previous"));
        symlinkSync(join(f.root, "previous"), join(f.root, "context"));
      } else {
        held = openSync(f.path, constants.O_RDONLY);
        renameSync(f.path, join(f.root, "previous.md"));
        if (race === "symlink") symlinkSync(join(f.root, "previous.md"), f.path);
        else writeFileSync(f.path, initial);
      }
    };
    try {
      const result =
        race === "revoke" ? await f.commit(draft).catch((e) => e) : await f.commit(draft);
      if (race !== "revoke") expect(result.receipt.publication).toBe("not_published");
      else expect(result.message).toBe("unauthorized");
      expect(readFileSync(f.path, "utf8")).toBe(
        race === "bytes" ? initial + "Other tab.\n" : initial,
      );
    } finally {
      if (held !== undefined) closeSync(held);
    }
  });
test("lock waits recheck authority and base; competing drafts retain exact diffs", async () => {
  const f = await fixture(),
    a = await f.prepare(),
    b = await f.prepare({
      action: "create",
      rule: { ...rule, id: "troy", selector: { ...rule.selector, host: "example.net" } },
    });
  const release = await f.lock.acquire(BRAIN_LOCK_KEY);
  const pending = f.commit(a);
  writeFileSync(f.path, initial + "Outside edit.\n");
  release();
  expect((await pending).receipt.reason).toBe("stale_base");
  expect((await f.commit(b)).receipt.publication).toBe("not_published");
  expect((await f.settings.read("odysseus", b.receipt.requestId)).review.proposed).toBe(
    b.review.proposed,
  );
});
test("only trust revision is live; ordinary policy and invalid last-valid trust remain honest", async () => {
  const f = await fixture(),
    reader = createGovernancePolicyReader(f.root),
    ordinary = reader.load(),
    admitted = structuredClone(await f.settings.snapshot()),
    draft = await f.prepare();
  await f.commit(draft);
  const next = await f.settings.snapshot();
  expect(next.revision).not.toBe(admitted.revision);
  expect(admitted.rules).toEqual([]);
  writeFileSync(f.path, readFileSync(f.path, "utf8").replace("block_usd: 17", "block_usd: 19"));
  expect((await f.settings.snapshot()).revision).toBe(next.revision);
  expect(ordinary.policy.budgets.turn.block_usd).toBe(17);
  expect(reader.load().policy.budgets.turn.block_usd).toBe(19);
  writeFileSync(f.path, "invalid");
  const invalid = await f.settings.snapshot();
  expect(invalid.rules).toEqual(next.rules);
  expect(invalid.error).toBe("policy_unavailable");
});
test("exhausted trust revisions refuse new reviews before reserving or publishing policy", async () => {
  const f = await fixture();
  await f.settings.snapshot();
  f.db.exec("UPDATE trust_settings_projection SET revision='18446744073709551615'");
  let error: unknown;
  try {
    await f.prepare();
  } catch (caught) {
    error = caught;
  }
  expect((error as Error)?.message, "TRUST_REVISION_EXHAUSTION_BEFORE_REVIEW").toBe("capacity");
  expect(f.db.query("SELECT count(*) n FROM trust_settings_operations").get()).toEqual({ n: 0 });
  expect(f.observations).toEqual([]);
  expect(readFileSync(f.path, "utf8")).toBe(initial);
});
test("a previously prepared exhausted-revision review cannot publish before failing capacity", async () => {
  const f = await fixture(),
    draft = await f.prepare();
  const row = f.db
    .query("SELECT payload FROM trust_settings_operations WHERE request_id=?")
    .get(draft.receipt.requestId) as { payload: string };
  const payload = JSON.parse(row.payload);
  payload.input.expectedTrustRevision = "18446744073709551615";
  f.db
    .query("UPDATE trust_settings_operations SET payload=? WHERE request_id=?")
    .run(JSON.stringify(payload), draft.receipt.requestId);
  f.db.exec("UPDATE trust_settings_projection SET revision='18446744073709551615'");
  const result = await f.commit(draft).catch((error) => ({ error }));
  expect(readFileSync(f.path, "utf8"), "TRUST_REVISION_EXHAUSTION_BEFORE_PUBLICATION").toBe(
    initial,
  );
  expect(f.observations).toEqual([]);
  expect("receipt" in result && result.receipt.publication).toBe("not_published");
  expect("receipt" in result && result.receipt.reason).toBe("capacity");
});
for (const stage of ["writing", "renamed", "file_published", "committed"])
  test(`real process death at ${stage} never guesses publication or republishes`, async () => {
    const f = await fixture(),
      draft = await f.prepare();
    await Bun.write(join(f.root, "request.json"), JSON.stringify(draft.review));
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/trust-settings-crash.ts"),
        f.root,
        stage,
        draft.receipt.requestId,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 77, stderr: "" });
    const recovered = createTrustSettings(f.options),
      result = await recovered.read("odysseus", draft.receipt.requestId);
    expect(result.receipt.publication).toBe(
      ["writing", "renamed"].includes(stage) ? "unknown" : "proved",
    );
    // Equal bytes planted after a pre-publication death cannot establish its proof.
    writeFileSync(f.path, draft.review.proposed);
    const replay = await recovered.commit("odysseus", {
      version: 1,
      requestId: draft.receipt.requestId,
      reviewId: draft.review.reviewId,
      reviewedBytesHash: draft.review.reviewedBytesHash,
    });
    expect(replay.receipt.publication).toBe(result.receipt.publication);
    expect(f.observations).toHaveLength(0);
  });
test("prepare and terminal write failures publish nothing or retain unknown, never replay", async () => {
  const f = await fixture();
  f.db.exec(
    "CREATE TRIGGER reject_prepare BEFORE INSERT ON trust_settings_operations BEGIN SELECT RAISE(ABORT,'write failed'); END",
  );
  await expect(f.prepare()).rejects.toThrow("write failed");
  expect(readFileSync(f.path, "utf8")).toBe(initial);
  f.db.exec("DROP TRIGGER reject_prepare");
  const draft = await f.prepare();
  f.db.exec(
    "CREATE TRIGGER reject_proof BEFORE UPDATE ON trust_settings_operations WHEN NEW.proof IS NOT NULL BEGIN SELECT RAISE(ABORT,'proof failed'); END",
  );
  expect((await f.commit(draft)).receipt.publication).toBe("unknown");
  expect((await f.commit(draft)).receipt.publication).toBe("unknown");
  expect(f.observations).toHaveLength(1);
});
test("outstanding capacity and unsupported repository identities refuse before publication", async () => {
  const f = await fixture();
  for (let n = 0; n < 32; n++) await f.prepare();
  let capacity: unknown;
  try {
    await f.prepare();
  } catch (error) {
    capacity = error;
  }
  expect((capacity as Error)?.message).toBe("capacity");
  expect(f.observations).toEqual([]);
  let unavailable: unknown;
  try {
    await f.prepare({
      action: "create",
      rule: {
        ...rule,
        selector: { kind: "github_owner", host: "github.com", owner: "odysseus", ownerId: "1" },
      },
    });
  } catch (error) {
    unavailable = error;
  }
  expect((unavailable as Error)?.message).toBe("repository_identity_unavailable");
});
test("real HTTP login/owner/CSRF boundary rejects ambient, agent, forged-card and revoked commits", async () => {
  const f = await fixture(),
    password = "ithaca-harbor-test",
    secret = "fictional-cookie-secret-for-ithaca-tests";
  const config = resolveServerConfig({
    AUTH_MODE: "password",
    BRAIN_UI_PASSWORD_HASH: await Bun.password.hash(password),
    COOKIE_SECRET: secret,
  });
  const auth: AuthRuntime = { ...config.auth, host: "127.0.0.1" };
  let mode: "password" | "none" = "password";
  const settings = createTrustSettings({
    ...f.options,
    authority: (id) => {
      const p = resolvePrincipal(f.db, id);
      return mode === "password" && p?.kind === "owner" && isUsablePrincipal(p, Date.now())
        ? JSON.stringify([p.id, p.createdAt, p.expiresAt])
        : null;
    },
  });
  const app = new Hono<AppEnv>();
  app.route("/api", authRoutes("password", auth, { db: f.db, revoker: { revokePrincipals() {} } }));
  app.use("/api/*", async (c, next) => authGuard(mode, auth, f.db)(c, next));
  app.route("/api", createTrustSettingsRoutes({ settings, trustProxy: false }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  cleanup.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const request = (path: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/trust-settings${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie, "content-type": "application/json", origin: base, ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const p = (await (await request("")).json()) as { revision: string; policyHash: string | null };
  const body = {
    version: 1,
    expectedTrustRevision: p.revision,
    expectedPolicyHash: p.policyHash,
    change: { action: "create", rule },
  };
  expect((await request("/prepare", body, { origin: "" })).status).toBe(403);
  expect(
    (
      await request("/prepare", body, {
        origin: "https://example.net",
        "sec-fetch-site": "same-origin",
      })
    ).status,
  ).toBe(403);
  expect(
    (await request("/prepare", { ...body, principalId: "odysseus", channel: "card" })).status,
  ).toBe(400);
  const preparedResponse = await request("/prepare", body);
  expect(preparedResponse.status).toBe(200);
  const draft = (await preparedResponse.json()) as Awaited<ReturnType<typeof f.prepare>>;
  const commit = {
    version: 1,
    requestId: draft.receipt.requestId,
    reviewId: draft.review.reviewId,
    reviewedBytesHash: draft.review.reviewedBytesHash,
  };
  mode = "none";
  const ambient = await request("");
  expect(ambient.status).toBe(200);
  expect(((await ambient.json()) as { mutationAllowed: boolean }).mutationAllowed).toBe(false);
  expect((await request("/ithaca-review")).status).toBe(403);
  expect((await request("/commit", commit)).status).toBe(403);
  mode = "password";
  f.db.exec("UPDATE principals SET kind='agent'");
  const agentView = await request("");
  expect(agentView.status).toBe(200);
  expect(((await agentView.json()) as { mutationAllowed: boolean }).mutationAllowed).toBe(false);
  expect((await request("/prepare", body)).status).toBe(403);
  expect((await request("/commit", commit)).status).toBe(403);
  f.db.exec("UPDATE principals SET kind='owner',revoked_at=1");
  expect((await request("/commit", commit)).status).toBe(401);
  expect(readFileSync(f.path, "utf8")).toBe(initial);
  expect(p.policyHash).toBe(hash(initial));
});
test("real journal observes a Settings operation as user policy without fabricating a turn", async () => {
  const f = await fixture(),
    objects = mkdtempSync(join(f.root, "../objects-"));
  cleanup.push(() => rmSync(objects, { recursive: true, force: true }));
  const native = createNativeJournalFixture(f.root, objects);
  cleanup.push(() => native.close());
  const journal = createTurnJournal(f.db, {
    nativeManager: native.manager,
    brainPath: f.root,
    dbPath: join(f.root, "ui.db"),
    objectsRoot: objects,
  });
  cleanup.push(() => journal.close());
  const settings = createTrustSettings({
    ...f.options,
    observe: (id, write) => journal.observeSettingsPolicy(id, write),
  });
  const p = await settings.list("odysseus");
  const draft = await settings.prepare("odysseus", {
    version: 1,
    expectedTrustRevision: p.revision,
    expectedPolicyHash: p.policyHash,
    change: { action: "create", rule },
  });
  const saved = await settings.commit("odysseus", {
    version: 1,
    requestId: draft.receipt.requestId,
    reviewId: draft.review.reviewId,
    reviewedBytesHash: draft.review.reviewedBytesHash,
  });
  expect(saved.receipt.publication).toBe("proved");
  expect(f.db.query("SELECT count(*) n FROM turn_journal_turns").get()).toEqual({ n: 0 });
  expect(f.db.query("SELECT count(*) n FROM policy_proposals").get()).toEqual({ n: 0 });
});
test("empty defaults prepare without side effects and publish missing policy ancestors", async () => {
  const f = await fixture();
  rmSync(join(f.root, "context"), { recursive: true });
  const p = await f.settings.list("odysseus");
  expect(p.rules).toEqual([]);
  expect(p.policyHash).toBeNull();
  const draft = await f.prepare();
  expect(draft.review.base).toBeNull();
  expect(() => readFileSync(f.path)).toThrow();
  const recovered = createTrustSettings(f.options);
  expect((await recovered.read("odysseus", draft.receipt.requestId)).receipt.stage).toBe(
    "prepared",
  );
  expect((await f.commit(draft)).receipt.publication).toBe("proved");
});

test("real process death after prepared commit retains a readable draft and no file effect", async () => {
  const f = await fixture(),
    p = await f.settings.list("odysseus");
  await Bun.write(
    join(f.root, "request.json"),
    JSON.stringify({
      input: {
        version: 1,
        expectedTrustRevision: p.revision,
        expectedPolicyHash: p.policyHash,
        change: { action: "create", rule },
      },
    }),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/trust-settings-crash.ts"),
      f.root,
      "prepared",
      "unused",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 77, stderr: "" });
  const row = f.db.query("SELECT request_id FROM trust_settings_operations").get() as {
    request_id: string;
  };
  expect((await f.settings.read("odysseus", row.request_id)).receipt.stage).toBe("prepared");
  expect(readFileSync(f.path, "utf8")).toBe(initial);
});

const repositoryRule = {
  ...rule,
  id: "ithaca-source",
  selector: {
    kind: "github_repository" as const,
    host: "github.com" as const,
    owner: "odysseus",
    repository: "ithaca",
    repositoryId: "101",
  },
};
const ownerRule = {
  ...rule,
  id: "ithaca-owner",
  selector: {
    kind: "github_owner" as const,
    host: "github.com" as const,
    owner: "odysseus",
    ownerId: "201",
  },
};

async function githubFixture(patch: Partial<Parameters<typeof createTrustSettings>[0]> = {}) {
  const f = await fixture(),
    owner = createPrincipal(f.db, { authMethod: "password", label: "Penelope", ttlSeconds: 3600 });
  const state = {
    owner: "odysseus",
    ownerId: "201",
    repository: "ithaca",
    repositoryId: "101",
    private: false,
    status: 200,
  };
  const requests: { path: string; authorization: string | null }[] = [];
  const tls = fixtureTls(join(f.root, "tls"), ["api.github.com"]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    fetch(request) {
      const path = new URL(request.url).pathname,
        authorization = request.headers.get("authorization");
      requests.push({ path, authorization });
      if (state.status !== 200) return new Response(null, { status: state.status });
      if (path.startsWith("/users/"))
        return Response.json({
          id: state.ownerId,
          login: state.owner,
          type: "User",
          url: `https://api.github.com/users/${state.owner}`,
          html_url: `https://github.com/${state.owner}`,
        });
      if (state.private && !authorization) return new Response(null, { status: 404 });
      return Response.json({
        id: state.repositoryId,
        owner: { id: state.ownerId, login: state.owner },
        name: state.repository,
        full_name: `${state.owner}/${state.repository}`,
        clone_url: `https://github.com/${state.owner}/${state.repository}.git`,
        url: `https://api.github.com/repos/${state.owner}/${state.repository}`,
        private: state.private,
      });
    },
  });
  cleanup.push(() => server.stop(true));
  const access = createGitHubReferenceAccess({
    db: f.db,
    brain: "ithaca-brain",
    credentials: { GITHUB_TOKEN: "odysseus-fixture-token" },
    transport: {
      async resolve() {
        throw new Error("Settings cannot discover Git refs");
      },
      async fetch() {
        throw new Error("Settings cannot fetch Git");
      },
      async checkout() {
        throw new Error("Settings cannot check out source");
      },
    },
    wireTransport: {
      ca: readFileSync(tls.ca, "utf8"),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      connect: (() => connect({ host: "127.0.0.1", port: server.port! })) as typeof connect,
    },
  });
  const github = createTrustGitHubIdentity({ root: f.root, access });
  const options = {
    ...f.options,
    github,
    authority: (id: string) => {
      const p = resolvePrincipal(f.db, id);
      return id === owner.id && p?.kind === "owner" && isUsablePrincipal(p, Date.now())
        ? "owner-epoch"
        : null;
    },
    ...patch,
  };
  const settings = createTrustSettings(options);
  const prepare = async (change: unknown = { action: "create", rule: repositoryRule }) => {
    const p = await settings.list(owner.id);
    return settings.prepare(owner.id, {
      version: 1,
      expectedTrustRevision: p.revision,
      expectedPolicyHash: p.policyHash,
      change,
    });
  };
  const commit = (draft: Awaited<ReturnType<typeof prepare>>) =>
    settings.commit(owner.id, {
      version: 1,
      requestId: draft.receipt.requestId,
      reviewId: draft.review.reviewId,
      reviewedBytesHash: draft.review.reviewedBytesHash,
    });
  const grant = () =>
    createReferenceGrant(f.db, {
      brain: "ithaca-brain",
      principalId: owner.id,
      createdBy: owner.id,
      repositoryPrefix: "https://github.com/odysseus",
      credential: "GITHUB_TOKEN",
      metadataCredentialRecipient: "https://api.github.com",
      now: Date.now(),
    });
  return {
    ...f,
    owner,
    options,
    settings,
    github,
    state,
    requests,
    prepare,
    commit,
    grant,
    childMetadata: { principalId: owner.id, port: server.port!, ca: tls.ca },
  };
}

for (const selected of [repositoryRule, ownerRule])
  test(`actual TLS metadata and protected publication support ${selected.selector.kind} CRUD without a turn`, async () => {
    const f = await githubFixture();
    const pending = f
      .prepare({ action: "create", rule: selected })
      .then((draft) => f.commit(draft));
    await expect(
      pending,
      "SETTINGS_GITHUB_CRUD_USES_HOST_METADATA_AND_REAL_PUBLICATION",
    ).resolves.toMatchObject({
      receipt: { publication: "proved", currentRule: "present", enforcement: "unavailable" },
    });
    const saved = await pending,
      approval = await f.settings.repositoryApproval(selected.id);
    expect(approval, "SETTINGS_APPROVED_OWNER_COMES_FROM_PROVED_PUBLICATION").toMatchObject({
      identity: { selector: selected.selector, ownerId: "201" },
      proof: { reviewedBytesHash: saved.review.reviewedBytesHash, principal: f.owner.id },
    });
    expect(saved.review.includesFutureRepositories).toBe(selected.selector.kind === "github_owner");
    expect(f.requests).toHaveLength(2);
    expect(f.requests.every((request) => request.authorization === null)).toBe(true);
    const edited = await f.prepare({
      action: "edit",
      rule: { ...selected, label: "The home harbor" },
    });
    expect((await f.commit(edited)).receipt.publication).toBe("proved");
    expect((await f.settings.read(f.owner.id, saved.receipt.requestId)).receipt.currentRule).toBe(
      "changed",
    );
    const observed = f.requests.length;
    f.state.status = 500;
    await f.commit(await f.prepare({ action: "remove", ruleId: selected.id }));
    expect(f.requests).toHaveLength(observed);
    expect(await f.settings.repositoryApproval(selected.id)).toBeNull();
    expect((await f.settings.read(f.owner.id, saved.receipt.requestId)).receipt.currentRule).toBe(
      "removed",
    );
    expect(f.db.query("SELECT count(*) n FROM sessions").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT count(*) n FROM policy_proposals").get()).toEqual({ n: 0 });
  });

for (const change of ["repository_id", "owner_id", "rename", "transfer", "unavailable"] as const)
  test(`a reviewed repository cannot publish after ${change} metadata changes`, async () => {
    const f = await githubFixture(),
      draft = await f.prepare();
    expect(await f.settings.repositoryApproval(repositoryRule.id)).toBeNull();
    if (change === "repository_id") f.state.repositoryId = "102";
    else if (change === "owner_id") f.state.ownerId = "202";
    else if (change === "rename") f.state.repository = "fleet";
    else if (change === "transfer") f.state.owner = "penelope";
    else f.state.status = 500;
    const result = await f.commit(draft);
    expect(result.receipt.publication, "SETTINGS_METADATA_CHANGE_CANNOT_INHERIT_REVIEW").toBe(
      "not_published",
    );
    expect(readFileSync(f.path, "utf8")).toBe(initial);
    expect(await f.settings.repositoryApproval(repositoryRule.id)).toBeNull();
    expect(result.review.proposed).toBe(draft.review.proposed);
  });

test("a private Settings publication retains the actual selected grant through its final fence", async () => {
  const f = await githubFixture();
  f.state.private = true;
  const grant = f.grant();
  const draft = await f.prepare();
  const settings = createTrustSettings({
    ...f.options,
    github: {
      async resolve(input) {
        const observed = await f.github.resolve(input);
        revokeReferenceGrant(f.db, {
          brain: "ithaca-brain",
          principalId: f.owner.id,
          id: grant.id,
          now: Date.now(),
        });
        return observed;
      },
    },
  });
  const result = await settings.commit(f.owner.id, {
    version: 1,
    requestId: draft.receipt.requestId,
    reviewId: draft.review.reviewId,
    reviewedBytesHash: draft.review.reviewedBytesHash,
  });
  expect(
    result.receipt.publication,
    "SETTINGS_FINAL_GRANT_FENCE_PRECEDES_PROTECTED_PUBLICATION",
  ).toBe("not_published");
  expect(readFileSync(f.path, "utf8")).toBe(initial);
  expect(await f.settings.repositoryApproval(repositoryRule.id)).toBeNull();
  expect(f.requests.map((request) => request.authorization)).toEqual([
    null,
    "Bearer odysseus-fixture-token",
    null,
    "Bearer odysseus-fixture-token",
  ]);
});

test("equal policy bytes and prepared metadata are not approved-owner publication evidence", async () => {
  const f = await githubFixture(),
    draft = await f.prepare();
  writeFileSync(f.path, draft.review.proposed);
  expect((await f.settings.snapshot()).rules).toEqual([repositoryRule]);
  expect(
    await f.settings.repositoryApproval(repositoryRule.id),
    "SETTINGS_EQUAL_BYTES_DO_NOT_PROVE_OWNER_APPROVAL",
  ).toBeNull();
  expect((await f.commit(draft)).receipt.publication).toBe("not_published");
});

test("publication proof and owner-boundary recording commit atomically and survive operation pruning", async () => {
  const f = await githubFixture(),
    draft = await f.prepare();
  f.db.exec(
    "CREATE TRIGGER reject_boundary BEFORE INSERT ON trust_settings_github_boundaries BEGIN SELECT RAISE(ABORT,'boundary failed'); END",
  );
  const result = await f.commit(draft);
  expect(result.receipt.publication, "SETTINGS_BOUNDARY_FAILURE_RETAINS_UNKNOWN_PUBLICATION").toBe(
    "unknown",
  );
  expect(await f.settings.repositoryApproval(repositoryRule.id)).toBeNull();
  expect((await f.commit(draft)).receipt.publication).toBe("unknown");
  f.db.exec("DROP TRIGGER reject_boundary");
  const corrected = await f.prepare({
    action: "edit",
    rule: { ...repositoryRule, label: "The home harbor" },
  });
  expect((await f.commit(corrected)).receipt.publication).toBe("proved");
  const before = await f.settings.repositoryApproval(repositoryRule.id);
  expect(before).not.toBeNull();
  f.db.exec("DELETE FROM trust_settings_operations");
  const restarted = createTrustSettings(f.options);
  expect(
    await restarted.repositoryApproval(repositoryRule.id),
    "SETTINGS_OWNER_APPROVAL_SURVIVES_BOUNDED_RECEIPT_PRUNING",
  ).toEqual(before);
});

test("an observer that never invokes its publication callback cannot manufacture proof", async () => {
  const f = await fixture({ observe: async () => {} }),
    draft = await f.prepare();
  expect(
    (await f.commit(draft)).receipt.publication,
    "SETTINGS_MISSING_PUBLICATION_CALLBACK_IS_NOT_PROOF",
  ).toBe("not_published");
  expect(readFileSync(f.path, "utf8")).toBe(initial);
});

for (const stage of ["writing", "renamed", "file_published", "committed"])
  test(`GitHub owner-boundary recovery after real process death at ${stage} uses durable publication proof`, async () => {
    const f = await githubFixture(),
      draft = await f.prepare();
    writeFileSync(join(f.root, "request.json"), JSON.stringify(draft.review));
    writeFileSync(join(f.root, "github-fixture.json"), JSON.stringify(f.childMetadata));
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/trust-settings-crash.ts"),
        f.root,
        stage,
        draft.receipt.requestId,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 77, stderr: "" });
    const recovered = createTrustSettings(f.options),
      result = await recovered.read(f.owner.id, draft.receipt.requestId);
    const proved = stage === "file_published" || stage === "committed";
    expect(result.receipt.publication).toBe(proved ? "proved" : "unknown");
    const approval = await recovered.repositoryApproval(repositoryRule.id);
    expect(approval !== null, "SETTINGS_CRASH_OWNER_APPROVAL_REQUIRES_DURABLE_PROOF").toBe(proved);
    if (proved)
      expect(approval).toMatchObject({
        identity: { ownerId: "201", selector: repositoryRule.selector },
        proof: { reviewedBytesHash: draft.review.reviewedBytesHash, principal: f.owner.id },
      });
    const count = f.requests.length;
    expect((await f.commit(draft)).receipt.publication).toBe(result.receipt.publication);
    expect(f.requests, "SETTINGS_CRASH_REPLAY_NEVER_REPEATS_METADATA_OR_PUBLICATION").toHaveLength(
      count,
    );
  });

test("metadata after a journal wait rechecks the live owner before touching the policy", async () => {
  let ready!: () => void, release!: () => void;
  const reached = new Promise<void>((resolve) => {
      ready = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  const f = await githubFixture({
      observe: async (_id, publish) => {
        ready();
        await held;
        await publish();
      },
    }),
    draft = await f.prepare();
  const pending = f.commit(draft);
  try {
    await reached;
    revokePrincipal(f.db, f.owner.id, Date.now());
    release();
    const rejected = await pending.then(
      () => null,
      (error) => error,
    );
    expect(rejected, "SETTINGS_REVOKED_OWNER_AFTER_JOURNAL_WAIT_CANNOT_PUBLISH").toMatchObject({
      message: "unauthorized",
    });
    expect(f.requests).toHaveLength(1);
    expect(readFileSync(f.path, "utf8")).toBe(initial);
    expect(f.db.query("SELECT count(*) n FROM trust_settings_github_boundaries").get()).toEqual({
      n: 0,
    });
  } finally {
    release();
    await pending.catch(() => {});
  }
});

test("real HTTP GitHub Settings CRUD compares browser IDs with fresh host metadata", async () => {
  const f = await githubFixture(),
    password = "ithaca-settings-test",
    secret = "fictional-cookie-secret-for-ithaca-tests";
  const config = resolveServerConfig({
    AUTH_MODE: "password",
    BRAIN_UI_PASSWORD_HASH: await Bun.password.hash(password),
    COOKIE_SECRET: secret,
  });
  const auth: AuthRuntime = { ...config.auth, host: "127.0.0.1" };
  const settings = createTrustSettings({
    ...f.options,
    authority: (id) => {
      const p = resolvePrincipal(f.db, id);
      return p?.kind === "owner" && isUsablePrincipal(p, Date.now()) ? "owner-epoch" : null;
    },
  });
  const app = new Hono<AppEnv>();
  app.route("/api", authRoutes("password", auth, { db: f.db, revoker: { revokePrincipals() {} } }));
  app.use("/api/*", authGuard("password", auth, f.db));
  app.route("/api", createTrustSettingsRoutes({ settings, trustProxy: false }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  cleanup.push(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const request = (path: string, body?: unknown) =>
    fetch(`${base}/api/trust-settings${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, "content-type": "application/json", origin: base },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const p = (await (await request("")).json()) as { revision: string; policyHash: string | null };
  const body = {
    version: 1,
    expectedTrustRevision: p.revision,
    expectedPolicyHash: p.policyHash,
    change: { action: "create", rule: repositoryRule },
  };
  const forged = await request("/prepare", {
    ...body,
    change: {
      action: "create",
      rule: { ...repositoryRule, selector: { ...repositoryRule.selector, repositoryId: "999" } },
    },
  });
  expect(forged.status, "SETTINGS_HTTP_BROWSER_ID_CANNOT_SELF_VERIFY").toBe(503);
  const prepared = await request("/prepare", body);
  expect(prepared.status).toBe(200);
  const draft = (await prepared.json()) as Awaited<ReturnType<typeof f.prepare>>;
  expect(draft.review.repositoryIdentity).toMatchObject({
    ownerId: "201",
    selector: repositoryRule.selector,
  });
  const committed = await request("/commit", {
    version: 1,
    requestId: draft.receipt.requestId,
    reviewId: draft.review.reviewId,
    reviewedBytesHash: draft.review.reviewedBytesHash,
  });
  expect(committed.status).toBe(200);
  expect(((await committed.json()) as typeof draft).receipt.publication).toBe("proved");
  expect(f.requests).toHaveLength(3);
});

test("the actual journal retains its Settings window through asynchronous publication", async () => {
  const f = await fixture(),
    objects = mkdtempSync(join(f.root, "../objects-"));
  cleanup.push(() => rmSync(objects, { recursive: true, force: true }));
  const native = createNativeJournalFixture(f.root, objects);
  cleanup.push(() => native.close());
  const journal = createTurnJournal(f.db, {
    nativeManager: native.manager,
    brainPath: f.root,
    dbPath: join(f.root, "ui.db"),
    objectsRoot: objects,
  });
  cleanup.push(() => journal.close());
  let ready!: () => void, release!: () => void, timer: ReturnType<typeof setTimeout> | undefined;
  const reached = new Promise<void>((resolve) => {
      ready = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  const first = journal.observeSettingsPolicy("ithaca-first", async () => {
    ready();
    await held;
  });
  await reached;
  const second = journal.observeSettingsPolicy("ithaca-second", () => {});
  try {
    const result = await Promise.race([
      second.then(() => "advanced"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("held"), 1000);
      }),
    ]);
    expect(result, "SETTINGS_JOURNAL_WINDOW_INCLUDES_ASYNC_PUBLICATION").toBe("held");
  } finally {
    if (timer) clearTimeout(timer);
    release();
    await Promise.allSettled([first, second]);
  }
});

test("Settings HTTP admission bounds queued lock waiters and recovers when requests finish", async () => {
  const f = await githubFixture(),
    app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", f.owner);
    await next();
  });
  app.route("/api", createTrustSettingsRoutes({ settings: f.settings, trustProxy: false }));
  const release = await f.lock.acquire(BRAIN_LOCK_KEY);
  const pending = Array.from({ length: 32 }, () =>
    app.request("http://localhost/api/trust-settings"),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const excess = app.request("http://localhost/api/trust-settings");
  try {
    const result = await Promise.race([
      Promise.resolve(excess).then((response) => response.status),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1000);
      }),
    ]);
    expect(result, "SETTINGS_HTTP_QUEUE_REFUSES_BEFORE_ANOTHER_LOCK_WAIT").toBe(503);
    expect(await (await excess).json()).toMatchObject({ code: "busy", retryable: true });
  } finally {
    if (timer) clearTimeout(timer);
    release();
    await Promise.allSettled([...pending, excess]);
  }
  expect(
    (await app.request("http://localhost/api/trust-settings")).status,
    "SETTINGS_HTTP_BUSY_CLEARS_WHEN_WAITERS_DRAIN",
  ).toBe(200);
  expect(f.requests).toEqual([]);
});

test("qualified origin removal notifies live fences at the durable revision before its enforced receipt", async () => {
  const f = await fixture({ originEnforcement: true });
  const draft = await f.prepare();
  const added = await f.commit(draft);
  expect(added.receipt).toMatchObject({ stage: "committed", enforcement: "enforced" });
  const removing = await f.prepare({ action: "remove", ruleId: rule.id });
  const fences: { rules: unknown[]; revision: string }[] = [];
  // The policy watch may fence the published removal first (restricted, at the old revision); the durable revision must follow before the receipt.
  const release = f.settings.live.subscribe(() => {
    const p = f.settings.live.read();
    fences.push({ rules: p.rules, revision: p.revision });
  });
  try {
    const removed = await f.commit(removing);
    expect(fences.at(-1), "ENFORCED_REMOVAL_JOINS_LIVE_FENCE").toEqual({
      rules: [],
      revision: "2",
    });
    expect(fences.every((fence) => fence.rules.length === 0)).toBe(true);
    expect(removed.receipt).toMatchObject({
      stage: "committed",
      enforcement: "enforced",
      currentRule: "removed",
    });
    expect(removed.capabilities).toMatchObject({
      originRules: true,
      recipientRules: true,
      repositoryRules: false,
    });
  } finally {
    release();
  }
});

test("post-publication invalid policy cannot claim an enforced origin removal", async () => {
  let invalidate = false,
    target = "";
  const f = await fixture({
    originEnforcement: true,
    checkpoint: (stage) => {
      if (invalidate && stage === "file_published")
        writeFileSync(target, "---\nschema_version: invalid\n---\n");
    },
  });
  target = f.path;
  await f.commit(await f.prepare());
  const removal = await f.prepare({ action: "remove", ruleId: rule.id });
  invalidate = true;
  const saved = await f.commit(removal);
  expect(saved.receipt, "INVALID_CURRENT_POLICY_NEVER_CLAIMS_REMOVAL_ENFORCED").toMatchObject({
    publication: "proved",
    stage: "partial",
    enforcement: "unavailable",
    currentRule: "unknown",
  });
  expect(f.settings.live.read().rules[0]?.id).toBe(rule.id);
});

test("review: valid trust edits outside Settings cannot remain silently active", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  writeFileSync(f.path, initial);
  expect(f.settings.live.read().rules, "OUTSIDE_PUBLICATION_FENCES_STALE_TRUST").toEqual([]);
  expect(f.settings.live.read().ruleInstances[rule.id]).toBeUndefined();
  await f.settings.live.refresh();
  expect(f.settings.live.read().rules).toEqual([]);
});

test("review: real alternate policy publication refreshes durable trust under the same brain lock", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const { createPolicyProposals } = await import("../src/brain/policy-proposal.js");
  const service = createPolicyProposals({
    root: f.root,
    db: f.db,
    writer: f.writer,
    lock: f.lock,
    observeUserPolicy: (_id, write) => write(),
    recordEvent: () => {},
    afterPublication: () => f.settings.refreshLocked(),
  });
  const result = await service.propose(
    {
      principalId: "odysseus",
      turnId: "alternate-policy",
      sessionId: () => null,
      signal: new AbortController().signal,
      isAuthorized: () => true,
      isAvailable: () => true,
      approve: async () => true,
      emit() {},
    },
    "remove-origin",
    { content: initial, rationale: "Remove future source trust." },
  );
  expect(result.state).toBe("updated");
  expect(f.settings.live.read().rules, "ALTERNATE_POLICY_WRITER_REMOVAL_IS_LIVE").toEqual([]);
  expect(f.settings.live.revision()).toBe("2");
});

test("review3: live trust evidence uses verified bytes after an unrelated policy edit", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const before = f.settings.live.read();
  const changed = readFileSync(f.path, "utf8").replace("block_usd: 17", "block_usd: 19");
  writeFileSync(f.path, changed);
  const current = f.settings.live.read();
  expect(current.rules).toEqual(before.rules);
  expect(current.revision).toBe(before.revision);
  expect(current.policyHash, "LIVE_ADMISSION_HASH_NAMES_VERIFIED_POLICY_BYTES").toBe(hash(changed));
  expect(current.policyHash).not.toBe(before.policyHash);
});

test("review4: oversized policy retains last-valid live trust with honest error", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const before = f.settings.live.read();
  writeFileSync(f.path, "x".repeat(1024 * 1024 + 1));
  await f.settings.live.refresh();
  expect(f.settings.live.read(), "UNREADABLE_POLICY_RETAINS_LAST_VALID_TRUST").toMatchObject({
    ...before,
    error: "policy_unavailable",
  });
  expect(f.settings.live.revision()).toBe(before.revision);
});

for (const host of ["example.org", "127.0.0.1", "[::1]", "xn--bcher-kva.example"])
  for (const kind of ["web_origin", "tunnel_authority"] as const)
    test(`review4: Settings accepts enforced canonical ${kind} ${host}`, async () => {
      const f = await fixture({ originEnforcement: true });
      const selector =
        kind === "web_origin"
          ? { kind, scheme: "https" as const, host, port: 443 }
          : { kind, host, port: 443 };
      const draft = await f.prepare({ action: "create", rule: { ...rule, selector } });
      const saved = await f.commit(draft);
      expect(saved.receipt).toMatchObject({ enforcement: "enforced" });
      expect(f.settings.live.read().rules[0]?.selector).toEqual(selector);
    });

test("review5: malformed live policy reports an error before any refresh", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const before = f.settings.live.read(),
    valid = readFileSync(f.path, "utf8");
  writeFileSync(f.path, "---\nschema_version: [\n---\n");
  expect(f.settings.live.read(), "MALFORMED_LIVE_POLICY_REPORTS_ERROR").toMatchObject({
    ...before,
    error: "policy_unavailable",
  });
  writeFileSync(f.path, valid);
  expect(f.settings.live.read()).toMatchObject({ ...before, error: null });
});
for (const refreshing of [false, true])
  test(`review5: removal during anchored verification fences ${refreshing ? "refresh" : "read"}`, async () => {
    const f = await fixture({ originEnforcement: true });
    await f.commit(await f.prepare());
    writeFileSync(f.path, readFileSync(f.path, "utf8") + "\n");
    const read = fs.readSync;
    let swapped = false;
    const spy = spyOn(fs, "readSync").mockImplementation(((
      ...args: Parameters<typeof fs.readSync>
    ) => {
      const n = Reflect.apply(read, fs, args);
      if (n > 0 && !swapped) {
        swapped = true;
        renameSync(f.path, f.path + ".old");
        writeFileSync(f.path, initial);
      }
      return n;
    }) as typeof fs.readSync);
    try {
      if (refreshing) {
        const current = await f.settings.live.refresh();
        expect(current.rules, "LOCKED_RETRY_NEVER_RETAINS_REMOVED_RULE").toEqual([]);
        expect(current.revision).toBe("2");
      } else
        expect(
          () => f.settings.live.read(),
          "CHANGED_DURING_VERIFICATION_NEVER_RETAINS_RULE",
        ).toThrow();
      expect(swapped).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
test("review5: unchanged large policy uses a cheap per-chunk revision fence", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  writeFileSync(f.path, readFileSync(f.path, "utf8") + "\n" + "Ithaca. ".repeat(12000));
  const p = f.settings.live.read();
  const read = fs.readSync;
  let reads = 0;
  const spy = spyOn(fs, "readSync").mockImplementation(((
    ...args: Parameters<typeof fs.readSync>
  ) => {
    reads++;
    return Reflect.apply(read, fs, args);
  }) as typeof fs.readSync);
  try {
    for (let i = 0; i < 16; i++) expect(f.settings.live.revision()).toBe(p.revision);
    expect(reads, "UNCHANGED_CHUNKS_NEVER_REREAD_POLICY").toBe(0);
    writeFileSync(f.path, initial);
    expect(f.settings.live.read().rules, "CHEAP_FENCE_STILL_DETECTS_REMOVAL").toEqual([]);
    expect(reads).toBeGreaterThan(0);
  } finally {
    spy.mockRestore();
  }
});

test("review5: refresh rechecks current generation after its durable projection wait", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  writeFileSync(f.path, readFileSync(f.path, "utf8") + "\nIthaca.");
  const probe = await import("./fixtures/write-worker-probe");
  const channel = f.writer.channel(probe, { table: "trust_refresh_wait" });
  await channel.ready;
  const active = new Int32Array(new SharedArrayBuffer(4));
  const slow = channel.call("slow", "Calypso", 100, active);
  await Atomics.waitAsync(active, 0, 0).value;
  let entered!: () => void;
  const reached = new Promise<void>((r) => {
    entered = r;
  });
  const read = fs.readSync;
  const spy = spyOn(fs, "readSync").mockImplementation(((
    ...args: Parameters<typeof fs.readSync>
  ) => {
    const n = Reflect.apply(read, fs, args);
    if (n > 0) queueMicrotask(entered);
    return n;
  }) as typeof fs.readSync);
  const pending = f.settings.live.refresh();
  try {
    await reached;
  } finally {
    spy.mockRestore();
  }
  writeFileSync(f.path, "---\nschema_version: [\n---\n");
  await slow;
  expect(
    (await pending).error,
    "REFRESH_NEVER_REPORTS_HEALTHY_AFTER_POLICY_CHANGES_DURING_COMMIT",
  ).toBe("policy_unavailable");
});

test("review7: a second reader recovers after the writer commits the same file generation", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const second = createTrustSettings({ ...f.options, originEnforcement: true });
  expect(second.live.read().rules).toHaveLength(1);
  writeFileSync(f.path, initial);
  expect(second.live.read().rules).toEqual([]);
  await f.settings.live.refresh();
  expect(second.live.read().rules, "SECOND_READER_RECOVERS_WITHOUT_EXPLICIT_REFRESH").toEqual([]);
  expect(second.live.revision()).toBe("2");
});

/** Counts withLock calls per key; a live refresh that queues resolves `queued[key]`. */
function countLocks(lock: ReturnType<typeof createKeyedLock>) {
  const original = lock.withLock.bind(lock),
    calls: Record<string, number> = {};
  const queued: Record<string, Promise<void>> = {},
    resolvers: Record<string, () => void> = {};
  for (const key of [BRAIN_LOCK_KEY, TRUST_PROJECTION_LOCK_KEY])
    queued[key] = new Promise<void>((resolve) => {
      resolvers[key] = resolve;
    });
  lock.withLock = (key, fn, options) => {
    calls[key] = (calls[key] ?? 0) + 1;
    resolvers[key]?.();
    return original(key, fn, options);
  };
  return { calls: (key: string) => calls[key] ?? 0, queued: (key: string) => queued[key]! };
}

test("unchanged durable trust refresh queues neither the held brain lock nor the trust projection lock", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const committed = f.settings.live.read();
  const release = await f.lock.acquire(BRAIN_LOCK_KEY);
  const locks = countLocks(f.lock);
  let pending: ReturnType<typeof f.settings.live.refresh> | undefined;
  try {
    pending = f.settings.live.refresh();
    expect(locks.calls(BRAIN_LOCK_KEY), "UNCHANGED_REFRESH_NEVER_QUEUES_BRAIN_LOCK").toBe(0);
    expect(
      locks.calls(TRUST_PROJECTION_LOCK_KEY),
      "UNCHANGED_REFRESH_NEVER_QUEUES_TRUST_PROJECTION_LOCK",
    ).toBe(0);
    expect(await pending).toEqual(committed);
    expect(f.lock.heldKeys).toContain(BRAIN_LOCK_KEY);
  } finally {
    release();
    await pending;
  }
});

test("changed out-of-band trust refresh completes while the brain lock stays held", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const before = f.settings.live.read();
  writeFileSync(f.path, initial);
  const release = await f.lock.acquire(BRAIN_LOCK_KEY);
  const locks = countLocks(f.lock);
  try {
    const outcome = await Promise.race([
      f.settings.live.refresh(),
      locks.queued(BRAIN_LOCK_KEY).then(() => "queued" as const),
    ]);
    expect(outcome, "CHANGED_POLICY_REFRESH_NEVER_QUEUES_BRAIN_LOCK").not.toBe("queued");
    expect(outcome).toMatchObject({
      rules: [],
      policyHash: hash(initial),
      error: null,
      revision: String(BigInt(before.revision) + 1n),
    });
    expect(locks.calls(TRUST_PROJECTION_LOCK_KEY)).toBe(1);
    expect(f.lock.heldKeys).toContain(BRAIN_LOCK_KEY);
    expect(
      f.settings.live.read().ruleInstances[rule.id],
      "REMOVED_RULE_KEEPS_NO_INSTANCE",
    ).toBeUndefined();
  } finally {
    release();
  }
});

test("diverged trust refresh queues the held trust projection lock and publishes a new revision after release", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const before = f.settings.live.read();
  writeFileSync(f.path, initial);
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  const locks = countLocks(f.lock);
  let completed = false;
  const pending = f.settings.live.refresh().then((value) => {
    completed = true;
    return value;
  });
  try {
    expect(
      locks.calls(TRUST_PROJECTION_LOCK_KEY),
      "CHANGED_POLICY_QUEUES_TRUST_PROJECTION_LOCK",
    ).toBe(1);
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(f.lock.heldKeys).toContain(TRUST_PROJECTION_LOCK_KEY);
  } finally {
    release();
  }
  const after = await pending;
  expect(after.rules).toEqual([]);
  expect(BigInt(after.revision)).toBe(BigInt(before.revision) + 1n);
});

test("errored durable trust row queues the held trust projection lock even when its policy hash matches disk", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const valid = readFileSync(f.path, "utf8"),
    healthy = f.settings.live.read();
  writeFileSync(f.path, "---\nschema_version: [\n---\n");
  await f.settings.live.refresh();
  writeFileSync(f.path, valid);
  const errored = f.db.query("SELECT policy_hash, error FROM trust_settings_projection").get();
  expect(errored).toEqual({ policy_hash: hash(valid), error: "policy_unavailable" });
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  const locks = countLocks(f.lock);
  let completed = false;
  const pending = f.settings.live.refresh().then((value) => {
    completed = true;
    return value;
  });
  try {
    expect(
      locks.calls(TRUST_PROJECTION_LOCK_KEY),
      "ERRORED_ROW_WITH_MATCHING_HASH_QUEUES_TRUST_PROJECTION_LOCK",
    ).toBe(1);
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(f.lock.heldKeys).toContain(TRUST_PROJECTION_LOCK_KEY);
  } finally {
    release();
  }
  expect(await pending).toEqual(healthy);
  expect(f.db.query("SELECT error FROM trust_settings_projection").get()).toEqual({ error: null });
});

test("missing durable trust row without a policy file queues the held trust projection lock", async () => {
  const f = await fixture({ originEnforcement: true });
  rmSync(f.path);
  expect(f.db.query("SELECT count(*) n FROM trust_settings_projection").get()).toEqual({ n: 0 });
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  const locks = countLocks(f.lock);
  let completed = false;
  const pending = f.settings.live.refresh().then((value) => {
    completed = true;
    return value;
  });
  try {
    expect(
      locks.calls(TRUST_PROJECTION_LOCK_KEY),
      "MISSING_ROW_IS_NOT_DURABLE_EVIDENCE_AND_QUEUES_TRUST_PROJECTION_LOCK",
    ).toBe(1);
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(f.lock.heldKeys).toContain(TRUST_PROJECTION_LOCK_KEY);
  } finally {
    release();
  }
  expect(await pending).toMatchObject({ revision: "0", rules: [], policyHash: null, error: null });
  expect(
    f.db.query("SELECT revision, policy_hash, error FROM trust_settings_projection").get(),
  ).toEqual({ revision: "0", policy_hash: null, error: null });
});

test("a Settings commit holds the trust projection lock from its base check through its own projection", async () => {
  let paused!: () => void, resume!: () => void;
  const reached = new Promise<void>((resolve) => {
      paused = resolve;
    }),
    held = new Promise<void>((resolve) => {
      resume = resolve;
    });
  const f = await fixture({
    originEnforcement: true,
    checkpoint: async (stage) => {
      if (stage === "renamed") {
        paused();
        await held;
      }
    },
  });
  const draft = await f.prepare(),
    committing = f.commit(draft);
  let refreshing: Promise<unknown> | undefined;
  try {
    await reached;
    expect(readFileSync(f.path, "utf8")).toBe(draft.review.proposed);
    // Nothing else holds the key: the paused commit itself must.
    expect(f.lock.heldKeys, "COMMIT_PUBLICATION_SERIALIZES_TRUST_PROJECTION").toContain(
      TRUST_PROJECTION_LOCK_KEY,
    );
    const locks = countLocks(f.lock);
    let completed = false;
    refreshing = f.settings.live.refresh().then((value) => {
      completed = true;
      return value;
    });
    expect(locks.calls(TRUST_PROJECTION_LOCK_KEY)).toBe(1);
    await Promise.resolve();
    expect(completed).toBe(false);
  } finally {
    resume();
    await Promise.allSettled([committing, refreshing]);
  }
  const saved = await committing,
    live = (await refreshing) as { revision: string };
  expect(saved.receipt).toMatchObject({ stage: "committed", publishedTrustRevision: "1" });
  expect(live.revision, "LIVE_REFRESH_OBSERVES_THE_COMMITTED_REVISION").toBe("1");
  const proof = JSON.parse(
    (
      f.db
        .query("SELECT proof FROM trust_settings_operations WHERE request_id=?")
        .get(draft.receipt.requestId) as { proof: string }
    ).proof,
  );
  expect(proof).toMatchObject({ expectedTrustRevision: "0", publishedTrustRevision: "1" });
});

for (const policy of ["unchanged", "changed"] as const)
  test(`ADMISSION_NEVER_WAITS_ON_HELD_INDEX_LOCK with ${policy} trust policy`, async () => {
    const f = await fixture({ originEnforcement: true });
    await f.commit(await f.prepare());
    const before = f.settings.live.read();
    if (policy === "changed") writeFileSync(f.path, initial);
    const { WsHost } = await import("../src/ws/host");
    const { runSession } = await import("../src/ws/run-session");
    const { createSessionCatalog } = await import("../src/ws/session-catalog");
    const { createStaticBackendRegistry } = await import("../src/agent/backend");
    const { makeFakeBackend } = await import("./helpers/fake-backend");
    const { testAuthorization } = await import("./helpers/principal");
    let started = 0,
      admitted: ReturnType<typeof f.settings.live.read> | undefined;
    const locks = countLocks(f.lock);
    const governance = createGovernancePolicyReader(f.root).load();
    const backend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        started++;
        admitted = f.settings.live.read();
      },
    });
    const host = new WsHost({
      registry: createStaticBackendRegistry([backend], "pi"),
      catalog: createSessionCatalog(() => f.db),
      originTrust: f.settings.live,
      governedTurns: {
        async begin() {
          return {
            sandbox: { profile: "strict", areas: [], noteFacts: {} },
            policy: governance,
            async end() {
              return null;
            },
          };
        },
        refresh() {},
        async close() {},
        async bindSession() {},
        async exposures() {
          return [];
        },
        facts() {
          return { policyProfile: "strict", policy: governance };
        },
      } as never,
    });
    const release = await f.lock.acquire(BRAIN_LOCK_KEY);
    const running = runSession(host, {
      authorization: testAuthorization(),
      text: "Plan Ithaca",
      attachments: [],
    });
    try {
      const finished = await Promise.race([
        running.then(() => true),
        locks.queued(BRAIN_LOCK_KEY).then(() => false),
      ]);
      expect(started, "ADMISSION_NEVER_WAITS_ON_HELD_INDEX_LOCK").toBe(1);
      expect(finished, "SESSION_FINISHES_BEFORE_INDEX_LOCK_RELEASE").toBe(true);
      expect(f.lock.heldKeys).toContain(BRAIN_LOCK_KEY);
      expect(admitted, "ADMISSION_OBSERVES_THE_CURRENT_DURABLE_TRUST").toMatchObject(
        policy === "unchanged"
          ? before
          : {
              rules: [],
              policyHash: hash(initial),
              error: null,
              revision: String(BigInt(before.revision) + 1n),
            },
      );
    } finally {
      release();
      await running;
      host.close();
    }
  });

/** Real proxy, two trusted streaming origins and a governed turn subscribed to `trust`. */
async function activeTurn(
  f: Awaited<ReturnType<typeof fixture>>,
  trust: ReturnType<typeof createTrustSettings>["live"],
) {
  const { request } = await import("node:http");
  const { prepareTurnEgress } = await import("../src/brain/turn-egress");
  const { createGovernanceWrites } = await import("../src/governance/event-writes");
  const { connectedSafetySession } = await import("./helpers/connected-safety");
  const { createEffectiveSafety } = await import("../src/governance/effective-safety");
  const { resolveGovernancePolicy } =
    await import("@schlessera/brain-common/internal/governance-policy");
  const serve = () => {
    const state = { hits: 0, streams: [] as ReadableStreamDefaultController<Uint8Array>[] };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        state.hits++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              state.streams.push(c);
              c.enqueue(new TextEncoder().encode("first"));
            },
          }),
        );
      },
    });
    return {
      server,
      state,
      send: (text: string) => {
        for (const stream of state.streams)
          try {
            stream.enqueue(new TextEncoder().encode(text));
          } catch {
            /* Closed. */
          }
      },
    };
  };
  const ithaca = serve(),
    argo = serve();
  const source = (id: string, port: number) => ({
    ...rule,
    id,
    selector: { kind: "web_origin" as const, scheme: "http" as const, host: "127.0.0.1", port },
  });
  const removed = source("ithaca", ithaca.server.port!),
    kept = source("argo", argo.server.port!);
  await f.commit(await f.prepare({ action: "create", rule: removed }));
  await f.commit(await f.prepare({ action: "create", rule: kept }));
  connectedSafetySession(f.db, "voyage", "turn-voyage");
  const writes = createGovernanceWrites(f.db, f.writer),
    controller = new AbortController();
  const safety = createEffectiveSafety(f.db, {
    turnId: "turn-voyage",
    sessionId: () => "voyage",
    policyHash: null,
    writes,
    trust,
    authority: () => ({ current: true, epoch: "1" }),
  });
  const proxy = await prepareTurnEgress({
    policy: resolveGovernancePolicy({ schema_version: 1 }),
    trust,
    controller,
    turnId: "turn-voyage",
    sessionId: () => "voyage",
    model: () => null,
    profile: "governed",
    origin: "interactive",
    governanceDb: f.db,
    governanceWrites: writes,
    record: writes.record,
    bridge: {
      emit() {},
      requestPermission: async () => ({ behavior: "deny", message: "Athena declines" }),
      admissionSafety: safety,
    },
  });
  const connections: Promise<void>[] = [];
  const through = (url: string) => {
    let body = "";
    const waiters: [string, () => void][] = [];
    const closed = new Promise<void>((resolve) => {
      const req = request({ socketPath: proxy.socketPath, path: url }, (res) => {
        res.on("data", (chunk) => {
          body += chunk.toString();
          for (const [text, wake] of waiters) if (body.includes(text)) wake();
        });
        res.on("close", resolve);
        res.on("error", () => resolve());
      });
      req.on("error", () => resolve());
      req.end();
    });
    connections.push(closed);
    const saw = (text: string) =>
      new Promise<void>((resolve) => {
        if (body.includes(text)) resolve();
        else waiters.push([text, resolve]);
      });
    return {
      closed,
      saw,
      receives: (text: string) =>
        Promise.race([saw(text).then(() => true), closed.then(() => false)]),
    };
  };
  const relay = async () => {
    const operation = proxy.inference(
      "POST",
      new URL("https://api.anthropic.com/v1/messages"),
      new AbortController().signal,
    );
    try {
      return await operation.admit();
    } finally {
      operation.finish("completed");
    }
  };
  const close = async () => {
    proxy.stop();
    await Promise.all(connections);
    await proxy.settled();
    ithaca.server.stop(true);
    argo.server.stop(true);
  };
  const onlyKept = () =>
    writeFileSync(
      f.path,
      `---\n${JSON.stringify({ schema_version: 1, taint: { trusted_sources: [kept] } })}\n---\nThe voyage policy.\n`,
    );
  /** This turn's durable egress receipts for one origin port, once at least one is recorded. */
  const receipts = async (port: number) => {
    const read = () =>
      queryGovernanceEvents(f.db, {
        turnId: "turn-voyage",
        kinds: ["egress_connection"],
        limit: 100,
      })
        .map((event) => event.payload as Record<string, unknown>)
        .filter((payload) => payload.port === port);
    const deadline = Date.now() + watchdogMs(5000);
    while (!read().length && Date.now() < deadline) await Bun.sleep(10);
    return read();
  };
  /** The removed origin has exactly one receipt, the source-trust revocation; the kept origin has none. */
  const expectRevoked = async (name: string) => {
    expect(await receipts(ithaca.server.port!), name).toMatchObject([
      { outcome: "cancelled", reason: "source_trust_changed", trustedSource: true },
    ]);
    expect((await receipts(ithaca.server.port!)).length).toBe(1);
    expect(
      queryGovernanceEvents(f.db, {
        turnId: "turn-voyage",
        kinds: ["egress_connection"],
        limit: 100,
      }).filter((event) => (event.payload as Record<string, unknown>).port === argo.server.port),
      "KEPT_SOURCE_HAS_NO_TERMINAL_RECEIPT",
    ).toEqual([]);
  };
  return {
    ithaca,
    argo,
    removed,
    kept,
    through,
    relay,
    close,
    onlyKept,
    controller,
    expectRevoked,
  };
}
const ended = (closed: Promise<void>) =>
  Promise.race([closed.then(() => true), Bun.sleep(watchdogMs(5000)).then(() => false)]);

test("an out-of-band source removal during an active turn fences only the removed source, with no further read", async () => {
  const f = await fixture({ originEnforcement: true });
  const turn = await activeTurn(f, f.settings.live);
  let release: (() => void) | undefined;
  try {
    const a = turn.through(turn.ithaca.server.url.href),
      b = turn.through(turn.argo.server.url.href);
    await Promise.all([a.saw("first"), b.saw("first")]);
    const before = f.settings.live.read(),
      birth = before.ruleInstances[turn.kept.id];
    expect(await turn.relay()).toBe(true);
    // A concurrent publication holds the projection while the hand edit lands;
    // nothing reads trust afterwards except the turn's own policy watch.
    release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
    turn.onlyKept();
    expect(await ended(a.closed), "REMOVED_SOURCE_ENDS_WITHOUT_ANOTHER_TRUST_READ").toBe(true);
    await turn.expectRevoked("REMOVED_SOURCE_RECEIPT_IS_SOURCE_TRUST_CHANGED");
    const uncertain = f.settings.live.read();
    expect(uncertain, "UNCERTAIN_VIEW_KEEPS_ONLY_UNCHANGED_DURABLE_RULES").toMatchObject({
      revision: before.revision,
      policyHash: before.policyHash,
      rules: [turn.kept],
    });
    expect(uncertain.ruleInstances[turn.removed.id]).toBeUndefined();
    turn.argo.send("second");
    expect(await b.receives("second"), "UNRELATED_SOURCE_SURVIVES_UNCERTAINTY").toBe(true);
    expect(await turn.relay(), "RELAY_ADMITTED_WHILE_UNCERTAIN").toBe(true);
    release();
    release = undefined;
    await Bun.sleep(0);
    const recoveredAt = watchdogMs(5000) + Date.now();
    while (f.settings.live.read().revision === before.revision && Date.now() < recoveredAt)
      await Bun.sleep(10);
    const recovered = f.settings.live.read();
    expect(recovered, "AUTOMATIC_RECOVERY_PUBLISHES_THE_EDIT").toMatchObject({
      rules: [turn.kept],
      revision: String(BigInt(before.revision) + 1n),
      error: null,
    });
    expect(recovered.ruleInstances[turn.removed.id]).toBeUndefined();
    expect(recovered.ruleInstances[turn.kept.id], "UNRELATED_SOURCE_KEEPS_ITS_INSTANCE").toBe(
      birth,
    );
    turn.argo.send("third");
    expect(await b.receives("third"), "UNRELATED_SOURCE_SURVIVES_RECOVERY").toBe(true);
    expect(await turn.relay(), "RELAY_ADMITTED_AFTER_RECOVERY").toBe(true);
    const after = turn.through(turn.argo.server.url.href);
    expect(await after.receives("first"), "UNRELATED_SOURCE_ADMITS_AFTER_RECOVERY").toBe(true);
    expect(turn.controller.signal.aborted).toBe(false);
  } finally {
    release?.();
    await turn.close();
  }
});

test("a healthy source chunk and a relay during an unreconciled out-of-band edit keep their admission", async () => {
  const f = await fixture({ originEnforcement: true });
  const turn = await activeTurn(f, f.settings.live);
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  try {
    const b = turn.through(turn.argo.server.url.href);
    await b.saw("first");
    turn.onlyKept();
    // The relay's admission is the first trust read after the edit.
    expect(await turn.relay(), "RELAY_ADMITTED_WHILE_UNCERTAIN").toBe(true);
    turn.argo.send("second");
    expect(await b.receives("second"), "UNRELATED_SOURCE_CHUNK_SURVIVES_UNCERTAINTY").toBe(true);
  } finally {
    release();
    await turn.close();
  }
});

test("a removed source's next chunk is refused with the exact source-trust receipt", async () => {
  const f = await fixture({ originEnforcement: true });
  const turn = await activeTurn(f, f.settings.live);
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  try {
    const a = turn.through(turn.ithaca.server.url.href);
    await a.saw("first");
    turn.onlyKept();
    // This received chunk is the first trust read after the edit.
    turn.ithaca.send("second");
    expect(await a.receives("second"), "REMOVED_SOURCE_CHUNK_IS_REFUSED").toBe(false);
    await turn.expectRevoked("REMOVED_SOURCE_CHUNK_RECEIPT_IS_SOURCE_TRUST_CHANGED");
  } finally {
    release();
    await turn.close();
  }
});

test("a removal observed then restored before the projection still ends the observed source", async () => {
  const f = await fixture({ originEnforcement: true });
  const turn = await activeTurn(f, f.settings.live);
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  try {
    const a = turn.through(turn.ithaca.server.url.href);
    await a.saw("first");
    const valid = readFileSync(f.path, "utf8"),
      birth = f.settings.live.read().ruleInstances[turn.removed.id];
    turn.onlyKept();
    expect(f.settings.live.read().ruleInstances[turn.removed.id]).toBeUndefined();
    expect(await ended(a.closed), "OBSERVED_REMOVAL_ENDS_ITS_SOURCE_BEFORE_ANY_PROJECTION").toBe(
      true,
    );
    await turn.expectRevoked("OBSERVED_REMOVAL_RECEIPT_IS_SOURCE_TRUST_CHANGED");
    writeFileSync(f.path, valid);
    expect(
      f.settings.live.read().ruleInstances[turn.removed.id],
      "RESTORED_RULE_WAS_NEVER_DURABLY_REMOVED",
    ).toBe(birth);
  } finally {
    release();
    await turn.close();
  }
});

test("a peer reader's projection notifies this reader's own fences", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const peer = createTrustSettings({ ...f.options, originEnforcement: true });
  const seen: (string | undefined)[] = [];
  const unsubscribe = f.settings.live.subscribe(() => {
    seen.push(f.settings.live.read().ruleInstances[rule.id]);
  });
  try {
    writeFileSync(f.path, initial);
    await peer.live.refresh();
    expect(f.settings.live.read().revision).toBe("2");
    await Promise.resolve();
    expect(seen.length, "PEER_PROJECTION_NOTIFIES_THIS_READERS_FENCES").toBe(1);
    expect(seen[0], "NOTIFIED_FENCE_SEES_THE_REMOVAL").toBeUndefined();
  } finally {
    unsubscribe();
  }
});

test("two live readers reconcile one out-of-band edit once, behind a bounded lock wait that retries by itself", async () => {
  let clock = 1_000_000;
  const f = await fixture({ originEnforcement: true, now: () => clock, recoveryWaitMs: 50 });
  await f.commit(await f.prepare());
  const second = createTrustSettings({ ...f.options, originEnforcement: true });
  const before = f.settings.live.read();
  expect(second.live.read()).toEqual(before);
  const waits: Promise<unknown>[] = [],
    original = f.lock.withLock.bind(f.lock);
  f.lock.withLock = (key, fn, options) => {
    const pending = original(key, fn, options);
    if (key === TRUST_PROJECTION_LOCK_KEY) waits.push(pending);
    return pending;
  };
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  try {
    writeFileSync(f.path, initial);
    for (let i = 0; i < 8; i++) {
      expect(f.settings.live.read()).toMatchObject({ revision: before.revision, rules: [] });
      expect(second.live.read().rules).toEqual([]);
    }
    expect(waits.length, "ONE_RECOVERY_PER_READER_WHILE_UNCERTAIN").toBe(2);
    const settled = Promise.allSettled(waits).then((results) =>
      results.map((result) => result.status),
    );
    expect(
      await Promise.race([settled, Bun.sleep(watchdogMs(5000)).then(() => "still waiting")]),
      "RECOVERY_LOCK_WAIT_IS_BOUNDED",
    ).toEqual(["rejected", "rejected"]);
    expect(f.lock.heldKeys, "TIMED_OUT_RECOVERY_NEVER_RELEASES_THE_HOLDER").toContain(
      TRUST_PROJECTION_LOCK_KEY,
    );
    expect(f.settings.live.read().rules, "STILL_RESTRICTED_AFTER_A_FAILED_RECOVERY").toEqual([]);
    expect(waits.length, "FAILED_RECOVERY_WAITS_FOR_ITS_RETRY_DELAY").toBe(2);
  } finally {
    release();
  }
  // No further read and no clock advance: each reader's retry timer reconciles.
  const next = String(BigInt(before.revision) + 1n);
  const durable = () =>
    (f.db.query("SELECT revision FROM trust_settings_projection").get() as { revision: string })
      .revision;
  const deadline = Date.now() + watchdogMs(5000);
  while (durable() !== next && Date.now() < deadline) await Bun.sleep(10);
  expect(durable(), "FAILED_RECOVERY_RETRIES_WITHOUT_ANOTHER_READ").toBe(next);
  await Promise.allSettled(waits);
  expect(f.settings.live.read()).toMatchObject({ rules: [], revision: next, error: null });
  expect(second.live.read().revision, "TWO_READERS_PUBLISH_ONE_REVISION").toBe(next);
});

test("a live recovery queued behind a Settings publication adds no second revision", async () => {
  let paused!: () => void, resume!: () => void;
  const reached = new Promise<void>((resolve) => {
      paused = resolve;
    }),
    held = new Promise<void>((resolve) => {
      resume = resolve;
    });
  const f = await fixture({
    originEnforcement: true,
    checkpoint: async (stage) => {
      if (stage === "renamed") {
        paused();
        await held;
      }
    },
  });
  const draft = await f.prepare(),
    committing = f.commit(draft);
  const waits: Promise<unknown>[] = [],
    original = f.lock.withLock.bind(f.lock);
  try {
    await reached;
    f.lock.withLock = (key, fn, options) => {
      const pending = original(key, fn, options);
      if (key === TRUST_PROJECTION_LOCK_KEY) waits.push(pending);
      return pending;
    };
    expect(f.settings.live.read(), "PUBLISHED_RULE_WAITS_FOR_ITS_PROJECTION").toMatchObject({
      revision: "0",
      rules: [],
    });
    expect(waits.length).toBe(1);
  } finally {
    resume();
    await Promise.allSettled([committing, ...waits]);
  }
  const saved = await committing;
  await Promise.all(waits);
  expect(saved.receipt).toMatchObject({ stage: "committed", publishedTrustRevision: "1" });
  expect(f.settings.live.read(), "RECOVERY_BEHIND_PUBLICATION_ADDS_NO_REVISION").toMatchObject({
    revision: "1",
    rules: [rule],
  });
});

for (const timeout of [false, true])
  test(`review10: turn trust refresh releases governed resources before the lock holder on ${timeout ? "timeout" : "cancel"}`, async () => {
    const f = await fixture({ originEnforcement: true });
    const { WsHost } = await import("../src/ws/host");
    const { runSession } = await import("../src/ws/run-session");
    const { createSessionCatalog } = await import("../src/ws/session-catalog");
    const { createStaticBackendRegistry } = await import("../src/agent/backend");
    const { makeFakeBackend } = await import("./helpers/fake-backend");
    const { testAuthorization } = await import("./helpers/principal");
    await f.commit(await f.prepare());
    writeFileSync(f.path, initial);
    let held = 0,
      entered!: () => void,
      started = 0;
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    const original = f.lock.withLock.bind(f.lock);
    f.lock.withLock = (key, fn, opts) => {
      if (key === TRUST_PROJECTION_LOCK_KEY) entered();
      return original(key, fn, opts);
    };
    const policy = createGovernancePolicyReader(f.root).load();
    const backend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        started++;
      },
    });
    const host = new WsHost({
      registry: createStaticBackendRegistry([backend], "pi"),
      catalog: createSessionCatalog(() => f.db),
      turnTimeoutMs: 5000,
      originTrust: f.settings.live,
      governedTurns: {
        async begin() {
          held++;
          return {
            sandbox: { profile: "strict", areas: [], noteFacts: {} },
            policy,
            async end() {
              held--;
              return null;
            },
          };
        },
        refresh() {},
        async close() {},
        async bindSession() {},
        async exposures() {
          return [];
        },
        facts() {
          return { policyProfile: "strict", policy };
        },
      } as never,
    });
    const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
    let running: Promise<void> | undefined;
    try {
      running = runSession(host, {
        authorization: testAuthorization(),
        text: "Plan Ithaca",
        attachments: [],
      });
      await reached;
      if (!timeout) host.coordinator.cancelAll("Odysseus cancels");
      const done = await Promise.race([
        running.then(() => true),
        Bun.sleep(timeout ? 6000 : 200).then(() => false),
      ]);
      expect(done, "CANCELLED_REFRESH_NEVER_WAITS_FOR_UNRELATED_HOLDER").toBe(true);
      expect(held).toBe(0);
      expect(host.coordinator.isTurnActive()).toBe(false);
      expect(started).toBe(0);
      expect(f.lock.heldKeys).toContain(TRUST_PROJECTION_LOCK_KEY);
    } finally {
      release();
      await running;
      host.close();
    }
  });

for (const transition of ["remove", "disable", "retarget"] as const)
  test(`review12: two publishers retire source instances across ${transition}`, async () => {
    const f = await fixture({ originEnforcement: true });
    const { request } = await import("node:http");
    const { prepareTurnEgress } = await import("../src/brain/turn-egress");
    const { createGovernanceWrites } = await import("../src/governance/event-writes");
    const { connectedSafetySession } = await import("./helpers/connected-safety");
    const { createEffectiveSafety } = await import("../src/governance/effective-safety");
    const { resolveGovernancePolicy } =
      await import("@schlessera/brain-common/internal/governance-policy");
    let stream!: ReadableStreamDefaultController<Uint8Array>,
      first!: () => void,
      second!: () => void;
    const received = new Promise<void>((r) => {
        first = r;
      }),
      later = new Promise<void>((r) => {
        second = r;
      });
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              stream = c;
              c.enqueue(new TextEncoder().encode("first"));
            },
          }),
        ),
    });
    const source = {
      ...rule,
      selector: {
        kind: "web_origin" as const,
        scheme: "http" as const,
        host: "127.0.0.1",
        port: origin.port!,
      },
    };
    await f.commit(await f.prepare({ action: "create", rule: source }));
    const publisher = createTrustSettings({ ...f.options, originEnforcement: true });
    connectedSafetySession(f.db, "voyage", "turn-voyage");
    const writes = createGovernanceWrites(f.db, f.writer),
      controller = new AbortController(),
      safety = createEffectiveSafety(f.db, {
        turnId: "turn-voyage",
        sessionId: () => "voyage",
        policyHash: null,
        writes,
        trust: f.settings.live,
        authority: () => ({ current: true, epoch: "1" }),
      });
    const proxy = await prepareTurnEgress({
      policy: resolveGovernancePolicy({ schema_version: 1 }),
      trust: f.settings.live,
      controller,
      turnId: "turn-voyage",
      sessionId: () => "voyage",
      model: () => null,
      profile: "governed",
      origin: "interactive",
      governanceDb: f.db,
      governanceWrites: writes,
      record: writes.record,
      bridge: {
        emit() {},
        requestPermission: async () => ({ behavior: "deny", message: "Athena declines" }),
        admissionSafety: safety,
      },
    });
    const closed = new Promise<void>((resolve, reject) => {
      const req = request({ socketPath: proxy.socketPath, path: origin.url.href }, (res) => {
        res.on("data", (b) => {
          first();
          if (b.toString().includes("second")) second();
        });
        res.on("close", resolve);
        res.on("error", () => resolve());
      });
      req.on("error", reject);
      req.end();
    });
    const publish = async (change: unknown) => {
      const p = await publisher.list("odysseus"),
        draft = await publisher.prepare("odysseus", {
          version: 1,
          expectedTrustRevision: p.revision,
          expectedPolicyHash: p.policyHash,
          change,
        });
      return publisher.commit("odysseus", {
        version: 1,
        requestId: draft.receipt.requestId,
        reviewId: draft.review.reviewId,
        reviewedBytesHash: draft.review.reviewedBytesHash,
      });
    };
    try {
      await received;
      const birth = f.settings.live.read().ruleInstances[source.id];
      expect(
        (await publish({ action: "edit", rule: { ...source, recipientWhileRestricted: true } }))
          .receipt.enforcement,
      ).toBe("enforced");
      expect(
        f.settings.live.read().ruleInstances[source.id],
        "RECIPIENT_ONLY_EDIT_PRESERVES_SOURCE_INSTANCE",
      ).toBe(birth);
      if (transition === "retarget") {
        // Settings intentionally requires remove/add for retargeting. Another valid policy
        // writer can edit the same descriptor in place; no remove/create masks this case.
        const edit = (host: string) =>
          writeFileSync(
            f.path,
            `---\n${JSON.stringify({ schema_version: 1, taint: { trusted_sources: [{ ...source, selector: { ...source.selector, host } }] } })}\n---\nThe voyage policy.\n`,
          );
        edit("troy.example.org");
        await publisher.live.refresh();
        const retargeted = f.settings.live.read();
        expect(retargeted.rules.map((r) => r.id)).toEqual([source.id]);
        expect(retargeted.rules[0]!.selector).toMatchObject({ host: "troy.example.org" });
        expect(
          retargeted.ruleInstances[source.id],
          "SELECTOR_EDIT_RETIRES_OLD_INSTANCE_IN_PLACE",
        ).not.toBe(birth);
        edit(source.selector.host);
        await publisher.live.refresh();
      } else {
        const retired =
          transition === "remove"
            ? { action: "remove", ruleId: source.id }
            : {
                action: "edit",
                rule: { ...source, incomingContent: false, recipientWhileRestricted: true },
              };
        expect((await publish(retired)).receipt.enforcement).toBe("enforced");
        expect(
          (await publish({ action: transition === "remove" ? "create" : "edit", rule: source }))
            .receipt.enforcement,
        ).toBe("enforced");
      }
      expect(
        f.settings.live.read().ruleInstances[source.id],
        "RESTORED_SOURCE_IS_A_NEW_INSTANCE",
      ).not.toBe(birth);
      try {
        stream.enqueue(new TextEncoder().encode("second"));
      } catch {
        /* the stream may be closed already */
      }
      expect(
        await Promise.race([later.then(() => true), closed.then(() => false)]),
        "RECREATED_ID_NEVER_RESUMES_OLD_SOURCE_INSTANCE",
      ).toBe(false);
      expect(controller.signal.aborted).toBe(false);
      expect(JSON.stringify(await publisher.list("odysseus"))).not.toContain("ruleInstances");
    } finally {
      proxy.stop();
      await closed;
      await proxy.settled();
      origin.stop(true);
    }
  });

test("authenticated read-only callers can inspect sanitized trust lists without publication authority", async () => {
  const f = await fixture();
  const owner = createPrincipal(f.db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const reader = createPrincipal(f.db, {
    authMethod: "delegated",
    label: "Eumaeus",
    createdBy: owner.id,
    ttlSeconds: 3600,
  });
  const view = await f.settings.list(reader.id);
  expect(view.mutationAllowed).toBe(false);
  expect(view.rules).toEqual([]);
  expect((await f.settings.list("odysseus")).mutationAllowed).toBe(true);
  await expect(
    f.settings.prepare(reader.id, {
      version: 1,
      expectedTrustRevision: view.revision,
      expectedPolicyHash: view.policyHash,
      change: { action: "create", rule },
    }),
  ).rejects.toThrow("unauthorized");
});

for (const transition of ["revoke-owner", "revoke-agent", "expire-owner", "delete-owner"] as const)
  test(`F1 list refuses ${transition} while waiting on the brain lock`, async () => {
    const root = mkdtempSync(join(import.meta.dir, "../../../tmp/trust-settings-tests/read-race-"));
    const db = createUiDb(":memory:"),
      lock = createKeyedLock();
    cleanup.push(() => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(join(root, "context/policies"), { recursive: true });
    writeFileSync(
      join(root, "context/policies/governance.md"),
      `---\nschema_version: 1\ntaint: ${JSON.stringify({ trusted_sources: [rule] })}\n---\nThe voyage policy.\n`,
    );
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    const reader =
      transition === "revoke-agent"
        ? createPrincipal(db, {
            authMethod: "delegated",
            label: "Eumaeus",
            createdBy: owner.id,
            ttlSeconds: 3600,
          })
        : owner;
    const settings = createTrustSettings({
      root,
      db,
      lock,
      observe: async (_id, publish) => {
        await publish();
      },
      authority: (id) => {
        const p = resolvePrincipal(db, id);
        return p?.kind === "owner" && isUsablePrincipal(p, Date.now()) ? p.id : null;
      },
    });
    expect((await settings.list(reader.id)).rules).toHaveLength(1);
    const release = await lock.acquire(BRAIN_LOCK_KEY);
    const pending = settings.list(reader.id);
    try {
      if (transition === "delete-owner")
        db.query("DELETE FROM principals WHERE id=?").run(reader.id);
      else if (transition === "expire-owner")
        db.query("UPDATE principals SET expires_at=0 WHERE id=?").run(reader.id);
      else expect(revokePrincipal(db, reader.id, Date.now())).toEqual([reader.id]);
      const current = resolvePrincipal(db, reader.id);
      expect(current !== null && isUsablePrincipal(current, Date.now())).toBe(false);
    } finally {
      release();
    }
    let refusal: string | null = null;
    try {
      await pending;
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toBe("unauthorized");
  });

test("round2 F4 list exposes stable observation instances and retires reused IDs", async () => {
  const f = await fixture();
  await f.commit(await f.prepare());
  const first = await f.settings.list("odysseus");
  expect("instances" in first).toBe(true);
  const birth = first.instances[rule.id];
  expect(typeof birth).toBe("string");
  await f.commit(
    await f.prepare({
      action: "create",
      rule: { ...rule, id: "argo", selector: { ...rule.selector, host: "troy.example.org" } },
    }),
  );
  expect((await f.settings.list("odysseus")).instances[rule.id]).toBe(birth);
  await f.commit(await f.prepare({ action: "remove", ruleId: rule.id }));
  await f.commit(await f.prepare());
  expect((await f.settings.list("odysseus")).instances[rule.id]).not.toBe(birth);
});

test("close() clears the policy watch a subscription armed", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const watches: unknown[] = [],
    cleared: unknown[] = [];
  const realInterval = globalThis.setInterval,
    realClear = globalThis.clearInterval;
  const arm = spyOn(globalThis, "setInterval").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    const handle = realInterval(fn, ms);
    if (ms === 1_000) watches.push(handle);
    return handle;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(((
    handle?: Parameters<typeof clearInterval>[0],
  ) => {
    cleared.push(handle);
    realClear(handle);
  }) as typeof clearInterval);
  const unsubscribe = f.settings.live.subscribe(() => {});
  try {
    expect(watches.length, "SUBSCRIPTION_ARMS_ONE_POLICY_WATCH").toBe(1);
    f.settings.close();
    expect(cleared, "CLOSE_CLEARS_THE_POLICY_WATCH").toContain(watches[0]);
  } finally {
    unsubscribe();
    arm.mockRestore();
    clear.mockRestore();
    for (const handle of watches) realClear(handle as ReturnType<typeof setInterval>);
  }
});

/** The recovery retry timers a reader arms (TRUST_RECOVERY_RETRY_MS) and the handles cleared, observed on the globals. */
function observeRetryTimers() {
  const armed: unknown[] = [],
    cleared: unknown[] = [];
  const realTimeout = globalThis.setTimeout,
    realClear = globalThis.clearTimeout;
  const arm = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
    const handle = realTimeout(fn, ms);
    if (ms === 1_000) armed.push(handle);
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((
    handle?: Parameters<typeof clearTimeout>[0],
  ) => {
    cleared.push(handle);
    realClear(handle);
  }) as typeof clearTimeout);
  return {
    armed,
    cleared,
    restore() {
      arm.mockRestore();
      clear.mockRestore();
    },
  };
}

/** Hold the projection lock across an out-of-band edit, so one live read's recovery waits and fails. */
async function failingRecovery() {
  const f = await fixture({ originEnforcement: true, recoveryWaitMs: 50 });
  await f.commit(await f.prepare());
  const waits: Promise<unknown>[] = [],
    original = f.lock.withLock.bind(f.lock);
  f.lock.withLock = (key, fn, options) => {
    const pending = original(key, fn, options);
    if (key === TRUST_PROJECTION_LOCK_KEY) waits.push(pending);
    return pending;
  };
  const release = await f.lock.acquire(TRUST_PROJECTION_LOCK_KEY);
  writeFileSync(f.path, initial);
  expect(f.settings.live.read().rules).toEqual([]);
  expect(waits.length).toBe(1);
  return { f, waits, release };
}

test("close() clears a failed recovery's armed retry timer", async () => {
  const timers = observeRetryTimers();
  try {
    const { f, waits, release } = await failingRecovery();
    try {
      expect(
        (await Promise.allSettled(waits)).map((result) => result.status),
        "RECOVERY_FAILED",
      ).toEqual(["rejected"]);
    } finally {
      release();
    }
    expect(timers.armed.length, "FAILED_RECOVERY_ARMS_ONE_RETRY").toBe(1);
    f.settings.close();
    expect(timers.cleared, "CLOSE_CLEARS_THE_ARMED_RETRY_TIMER").toContain(timers.armed[0]);
  } finally {
    timers.restore();
  }
});

test("a recovery that fails after close() arms no retry timer", async () => {
  const timers = observeRetryTimers();
  try {
    const { f, waits, release } = await failingRecovery();
    try {
      f.settings.close();
      expect(
        (await Promise.allSettled(waits)).map((result) => result.status),
        "RECOVERY_FAILED_AFTER_CLOSE",
      ).toEqual(["rejected"]);
    } finally {
      release();
    }
    expect(timers.armed, "CLOSED_READER_ARMS_NO_RETRY").toEqual([]);
  } finally {
    timers.restore();
  }
});

test("a closed reader's reads and subscriptions start no reconciliation and no policy watch", async () => {
  const f = await fixture({ originEnforcement: true });
  await f.commit(await f.prepare());
  const waits: Promise<unknown>[] = [],
    original = f.lock.withLock.bind(f.lock);
  f.lock.withLock = (key, fn, options) => {
    const pending = original(key, fn, options);
    if (key === TRUST_PROJECTION_LOCK_KEY) waits.push(pending);
    return pending;
  };
  const watches: unknown[] = [],
    realInterval = globalThis.setInterval;
  const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    const handle = realInterval(fn, ms);
    if (ms === 1_000) watches.push(handle);
    return handle;
  }) as typeof setInterval);
  let unsubscribe: (() => void) | undefined;
  try {
    f.settings.close();
    writeFileSync(f.path, initial);
    expect(f.settings.live.read().rules, "CLOSED_READER_STAYS_RESTRICTED").toEqual([]);
    expect(waits.length, "CLOSED_READER_READ_STARTS_NO_RECONCILIATION").toBe(0);
    unsubscribe = f.settings.live.subscribe(() => {});
    expect(watches.length, "CLOSED_READER_SUBSCRIPTION_STARTS_NO_WATCH").toBe(0);
  } finally {
    unsubscribe?.();
    intervals.mockRestore();
    for (const handle of watches) clearInterval(handle as ReturnType<typeof setInterval>);
  }
});

test("receipt read reports host-clock review.expired verdict across expiry boundary and terminal stages", async () => {
  let now = 10_000;
  const f = await fixture({ now: () => now }),
    draft = await f.prepare();
  expect(draft.review.expired, "PREPARED_REVIEW_NOT_EXPIRED_AT_CREATION").toBe(false);

  // Exact expiry boundary matches commit()'s `r.expires_at < now()` check (not expired yet).
  now += 900_000;
  const atBoundary = await f.settings.read("odysseus", draft.receipt.requestId);
  expect(atBoundary.receipt.stage).toBe("prepared");
  expect(atBoundary.receipt.publication).toBe("not_published");
  expect(atBoundary.review.expired, "REVIEW_NOT_EXPIRED_AT_EXACT_BOUNDARY").toBe(false);

  // One millisecond past the host's expiry window proves the prepared review expired on host time.
  now += 1;
  const afterExpiry = await f.settings.read("odysseus", draft.receipt.requestId);
  expect(afterExpiry.receipt.stage).toBe("prepared");
  expect(afterExpiry.receipt.publication).toBe("not_published");
  expect(afterExpiry.review.expired, "REVIEW_EXPIRED_ON_HOST_CLOCK").toBe(true);
  await expect(f.commit(draft)).rejects.toThrow("request_expired");
  expect(readFileSync(f.path, "utf8")).toBe(initial);

  // Proved publication retains its proved receipt after the review window elapses.
  const second = await f.prepare();
  const committed = await f.commit(second);
  expect(committed.receipt.publication).toBe("proved");
  expect(committed.review.expired).toBe(false);
  now += 900_001;
  const afterCommitExpiry = await f.settings.read("odysseus", second.receipt.requestId);
  expect(afterCommitExpiry.receipt.publication).toBe("proved");
  expect(afterCommitExpiry.review.expired).toBe(true);
});
