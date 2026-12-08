import { afterAll, afterEach, beforeAll, beforeEach, describe, test, expect } from "bun:test";
import {
  statSync,
  chmodSync,
  cpSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createFixtureApp as createApp } from "./helpers/native-app-fixture.js";
import { installNativeBrainClientFixtures } from "./helpers/native-brain-client-fixture.js";
import type { ServerConfig } from "../src/config/env";
import { testServerConfig } from "./helpers/test-config";
import { createRecordingObservability } from "../src/observability/index";
import { hostProcessAlive, waitForHostProcesses } from "./helpers/host-processes";
import { makeFakeBackend } from "./helpers/fake-backend";
import { createBrainRoutes } from "../src/routes/brain";
import { MIN_BRAIN_CLI_VERSION } from "../src/brain/client";
import { installFakeBrain } from "./helpers/fake-brain-cli";
import { BRAIN_BIN, runCli } from "../../core/tests/cli-harness";
import { registeredVersionDeadline } from "../../ui-sdk/tests/helpers/registered-version-deadline";
import { privateMaintenanceTest } from "./helpers/private-maintenance-test.js";

const {
  createFixtureBrainClient: createBrainClient,
  probeFixtureBrainCliVersion: probeBrainCliVersion,
} = installNativeBrainClientFixtures();

const temporaryRoots: string[] = [];

afterEach(() => {
  while (temporaryRoots.length) {
    rmSync(temporaryRoots.pop()!, { recursive: true, force: true });
  }
});

function temporaryBrain(): string {
  const root = mkdtempSync(join(tmpdir(), "brain-client-test-"));
  temporaryRoots.push(root);
  return root;
}

function appConfig(brainPath: string) {
  return testServerConfig({ brain: brainPath, db: ":memory:" });
}

const registry = () => createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]);

describe("brain CLI invocation", () => {
  test("a stats embeddings count the CLI could not take reaches the HTTP body as null, not 0", async () => {
    // `brain stats --json` reports `embeddings: null` when the brain has a
    // vector table this host cannot count (#169). The client and route pass
    // the object through; neither may coerce the unknown into a number.
    const root = temporaryBrain();
    installFakeBrain(root, {
      body:
        `console.log(JSON.stringify({ documents: 3, byType: { note: 3 }, byStatus: { active: 3 }, ` +
        `byRelevance: {}, tags: 0, links: 0, brokenLinks: 0, chunks: 3, embeddings: null, ` +
        `health: { embeddingCoverage: null } }));\n`,
    });
    const brain = createBrainClient({ brainPath: root });

    const stats = (await brain.stats()) as unknown as Record<string, unknown>;
    expect(stats.embeddings).toBeNull();

    const app = createBrainRoutes({
      brain,
      brainPath: root,
      keyterms: { brainPath: root, cacheDir: root, limit: 10 },
      exec: {},
    });
    const response = await app.request("/brain/stats");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toHaveProperty("embeddings", null);

    // And a count that was taken passes through as the number it is.
    installFakeBrain(root, {
      body: `console.log(JSON.stringify({ documents: 3, chunks: 3, embeddings: 7 }));\n`,
    });
    expect(((await brain.stats()) as unknown as Record<string, unknown>).embeddings).toBe(7);
    expect(await (await app.request("/brain/stats")).json()).toHaveProperty("embeddings", 7);
  });

  test("stats history runs `brain stats --history` and the route passes its nulls through", async () => {
    const root = temporaryBrain();
    const capture = join(root, "argv.jsonl");
    installFakeBrain(root, {
      body:
        `import { appendFileSync } from "fs";\n` +
        `appendFileSync(process.env.BRAIN_WORKER_DATA_ROOT ? process.env.BRAIN_WORKER_DATA_ROOT + "/argv.jsonl" : ${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
        `console.log(JSON.stringify({ dates: ["2026-09-01", "2026-09-02"], documents: [3, 4], ` +
        `health: { orphans: [null, 1] } }));\n`,
    });
    const brain = createBrainClient({ brainPath: root });
    const app = createBrainRoutes({
      brain,
      brainPath: root,
      keyterms: { brainPath: root, cacheDir: root, limit: 10 },
      exec: {},
    });

    const response = await app.request("/brain/stats/history");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dates: ["2026-09-01", "2026-09-02"],
      documents: [3, 4],
      health: { orphans: [null, 1] },
    });
    expect(JSON.parse(readFileSync(capture, "utf8").trim())).toEqual(["stats", "--history"]);

    // A CLI that predates --history exits 1: the route says so as a 500.
    installFakeBrain(root, {
      body: `console.error("Unknown flag: --history"); process.exit(1);\n`,
    });
    const old = await app.request("/brain/stats/history");
    expect(old.status).toBe(500);
    expect(((await old.json()) as { error: string }).error).toContain("Unknown flag: --history");
  });

  test("places flags before -- and a --prefixed search query after it", async () => {
    const root = temporaryBrain();
    const capture = join(root, "argv.jsonl");
    installFakeBrain(root, {
      body:
        `import { appendFileSync } from "fs";\n` +
        `appendFileSync(process.env.BRAIN_WORKER_DATA_ROOT ? process.env.BRAIN_WORKER_DATA_ROOT + "/argv.jsonl" : ${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
        `console.log(JSON.stringify({ results: [], warnings: [] }));\n`,
    });

    await createBrainClient({ brainPath: root }).search("--weird query", {
      type: "note",
      limit: 2,
    });

    expect(JSON.parse(readFileSync(capture, "utf8").trim())).toEqual([
      "search",
      "--type",
      "note",
      "--limit",
      "2",
      "--",
      "--weird query",
    ]);
  });
});

describe("search cancellation and deadlines", () => {
  async function waitUntil(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for subprocess state");
      await Bun.sleep(10);
    }
  }

  /** Actual host PID of the CLI, rather than the worker's PID namespace ID. */
  function pidIn(path: string): number | null {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        if (args[1] === path) return Number(pid);
      } catch {
        /* The process may have exited. */
      }
    }
    return null;
  }

  function running(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function stalledBrain() {
    const root = temporaryBrain();
    const pidPath = join(root, "node_modules/.bin/brain");
    installFakeBrain(root, {
      body: `
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `,
    });
    return { root, pidPath };
  }

  test("an already cancelled search never starts the CLI", async () => {
    const { root, pidPath } = stalledBrain();
    await expect(
      createBrainClient({ brainPath: root }).search("query", {
        signal: AbortSignal.abort(),
      }),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(pidIn(pidPath)).toBeNull();
  });

  test("aborting a running search reaps a CLI that ignores SIGTERM", async () => {
    const { root, pidPath } = stalledBrain();
    const controller = new AbortController();
    const result = createBrainClient({ brainPath: root })
      .search("query", { signal: controller.signal })
      .then(
        () => null,
        (error: Error) => error,
      );
    try {
      await waitUntil(() => pidIn(pidPath) !== null);
      const pid = pidIn(pidPath)!;
      controller.abort();
      expect(await result).toHaveProperty("name", "AbortError");
      expect(running(pid)).toBe(false);
    } finally {
      controller.abort();
      await result;
    }
  });

  test("aborting a running hygiene preview scan reaps a CLI that ignores SIGTERM (#2781)", async () => {
    const { root, pidPath } = stalledBrain();
    const controller = new AbortController();
    const result = createBrainClient({ brainPath: root }).hygiene!(
      ["media", "delete", "media-x", "--expect-fingerprint", "f", "--dry-run"],
      { signal: controller.signal },
    ).then(
      () => null,
      (error: Error) => error,
    );
    try {
      await waitUntil(() => pidIn(pidPath) !== null);
      const pid = pidIn(pidPath)!;
      controller.abort();
      expect(await result, "HYGIENE_SCAN_ABORTED").toHaveProperty("name", "AbortError");
      expect(running(pid), "HYGIENE_SCAN_REAPED").toBe(false);
    } finally {
      controller.abort();
      await result;
    }
  });

  test("HTTP search deadlines return 504 and reap the stalled process", async () => {
    const { root, pidPath } = stalledBrain();
    const brain = createBrainClient({ brainPath: root, searchTimeoutMs: 1_500 });
    const app = createBrainRoutes({
      brain,
      brainPath: root,
      keyterms: { brainPath: root, cacheDir: root, limit: 10 },
      exec: {},
    });
    const pending = app.request("/brain/search?q=query");
    await waitUntil(() => pidIn(pidPath) !== null);
    const pid = pidIn(pidPath)!;
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toHaveProperty("error", expect.stringContaining("timed out"));
    expect(running(pid)).toBe(false);
  });

  test("a real HTTP disconnect propagates through Hono to the search process", async () => {
    const { root, pidPath } = stalledBrain();
    const brain = createBrainClient({ brainPath: root });
    const app = createBrainRoutes({
      brain,
      brainPath: root,
      keyterms: { brainPath: root, cacheDir: root, limit: 10 },
      exec: {},
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${server.port}/brain/search?q=query`, {
      signal: controller.signal,
    }).catch((error: Error) => error);
    try {
      await waitUntil(() => pidIn(pidPath) !== null);
      const pid = pidIn(pidPath)!;
      controller.abort();
      await response;
      await waitUntil(() => !running(pid));
    } finally {
      controller.abort();
      await response;
      await server.stop(true);
    }
  });
});

describe("brain CLI version probe", () => {
  test("a 0.40.0 brain repo pin refuses app creation and names the package floor", async () => {
    if (
      await privateMaintenanceTest(
        import.meta.path,
        "a 0.40.0 brain repo pin refuses app creation and names the package floor",
      )
    )
      return;
    const root = temporaryBrain();
    installFakeBrain(root, { version: "0.40.0" });
    const observability = createRecordingObservability();

    await expect(
      createApp({
        config: appConfig(root),
        observability,
        registry: registry(),
      }),
    ).rejects.toThrow(
      new RegExp(
        `brain CLI version 0\\.40\\.0.*version ${MIN_BRAIN_CLI_VERSION.replaceAll(".", "\\.")}.*bump the brain repo's @schlessera/brain pin`,
      ),
    );
  });

  test("the first compatible CLI release boots", async () => {
    if (await privateMaintenanceTest(import.meta.path, "the first compatible CLI release boots"))
      return;
    const root = temporaryBrain();
    installFakeBrain(root);
    const app = await createApp({
      config: appConfig(root),
      observability: createRecordingObservability(),
      registry: registry(),
    });
    await app.close();
  });

  test("boot gives the index directory the brain root's mode, before any maintenance worker creates it", async () => {
    if (
      await privateMaintenanceTest(
        import.meta.path,
        "boot gives the index directory the brain root's mode, before any maintenance worker creates it",
      )
    )
      return;
    // A worker identity creates directories under its own umask inside a
    // staged view whose root mode is not the brain's. The server creates the
    // index directory itself, so every later worker can write sidecars there.
    const root = temporaryBrain();
    chmodSync(root, 0o2775);
    installFakeBrain(root);
    const app = await createApp({
      config: appConfig(root),
      observability: createRecordingObservability(),
      registry: registry(),
    });
    try {
      expect(
        statSync(join(root, ".brain-index")).mode & 0o7777,
        "BOOT_INDEX_DIRECTORY_TAKES_ROOT_MODE",
      ).toBe(0o2775);
    } finally {
      await app.close();
    }
  });

  test("a malformed version string warns and still boots", async () => {
    if (
      await privateMaintenanceTest(
        import.meta.path,
        "a malformed version string warns and still boots",
      )
    )
      return;
    // "0.32.9-.." is not SemVer: the prerelease identifiers are empty. A loose
    // prerelease pattern would parse it as a real 0.32.9 prerelease and refuse
    // to boot; the contract is that anything unparseable warns and continues.
    const root = temporaryBrain();
    installFakeBrain(root, { version: "0.32.9-.." });
    const observability = createRecordingObservability();

    const app = await createApp({
      config: appConfig(root),
      observability,
      registry: registry(),
    });

    expect(observability.logs.count({ scope: "brain", severity: "WARN" })).toBe(1);
    await app.close();
  });

  test("an unresolvable CLI warns and still boots", async () => {
    if (await privateMaintenanceTest(import.meta.path, "an unresolvable CLI warns and still boots"))
      return;
    const root = temporaryBrain();
    const observability = createRecordingObservability();
    const app = await createApp({
      config: appConfig(root),
      observability,
      registry: registry(),
    });

    expect(
      observability.logs.count({
        scope: "brain",
        severity: "WARN",
        body: "version probe failed",
      }),
    ).toBe(1);
    await app.close();
  });
});

describe("brain CLI client over the keyless Odysseus corpus", () => {
  let brainSearch: ReturnType<typeof createBrainClient>["search"];
  let brainBriefing: ReturnType<typeof createBrainClient>["briefing"];
  let brainStats: ReturnType<typeof createBrainClient>["stats"];
  let brainList: ReturnType<typeof createBrainClient>["list"];
  let brainRead: ReturnType<typeof createBrainClient>["read"];
  let brainValidate: ReturnType<typeof createBrainClient>["validate"];

  // Every case below only reads, so one indexed copy of the corpus serves
  // them all; the per-test afterEach must not remove it.
  let root: string;
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "brain-client-test-"));
    cpSync(resolve(import.meta.dir, "../../core/fixtures/corpus"), root, { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(
      resolve(import.meta.dir, "../../../node_modules/@schlessera"),
      join(root, "node_modules/@schlessera"),
    );
    const harness = resolve(import.meta.dir, "../../core/tests/cli-harness.ts");
    installFakeBrain(root, {
      body: `
      import { keylessEnv } from ${JSON.stringify(harness)};
      const child = Bun.spawn([process.execPath, ${JSON.stringify(BRAIN_BIN)}, ...process.argv.slice(2)], {
        cwd: ${JSON.stringify(root)}, env: keylessEnv(${JSON.stringify(root)}),
        stdin: "ignore", stdout: "inherit", stderr: "inherit",
      });
      process.exit(await child.exited);
    `,
    });
    const indexed = await runCli(root, ["index", "--json"]);
    expect(indexed.code, indexed.stderr).toBe(0);
  });

  // The native fixture behind each client is released after every test.
  beforeEach(() => {
    const client = createBrainClient({ brainPath: root });
    brainSearch = client.search;
    brainBriefing = client.briefing;
    brainStats = client.stats;
    brainList = client.list;
    brainRead = client.read;
    brainValidate = client.validate;
  });

  describe("brainSearch", () => {
    test("returns results for a known query", async () => {
      const { results, warnings } = await brainSearch("identity");
      expect(results).toBeArray();
      expect(results.length).toBeGreaterThan(0);
      expect(warnings).toBeArray();
    });

    test("results have expected shape", async () => {
      const { results } = await brainSearch("identity", { limit: 1 });
      const result = results[0];
      expect(result).toHaveProperty("path");
      expect(result).toHaveProperty("title");
      expect(result).toHaveProperty("type");
      expect(result).toHaveProperty("score");
    });

    test("respects limit option", async () => {
      const { results } = await brainSearch("identity", { limit: 2 });
      expect(results).toHaveLength(2);
    });

    test("respects type filter", async () => {
      const { results } = await brainSearch("identity", {
        type: "identity",
        limit: 5,
      });
      for (const r of results) {
        expect(r.type).toBe("identity");
      }
      expect(results.length).toBeGreaterThan(0);
    });

    test("returns empty array for nonsense query", async () => {
      const { results } = await brainSearch("xyzzyplughfoo123nonsense");
      expect(results).toEqual([]);
    });
  });

  describe("brainStats", () => {
    test("returns document count", async () => {
      const stats = await brainStats();
      expect(stats.documents).toBeGreaterThan(0);
    });

    test("returns type breakdown", async () => {
      const stats = await brainStats();
      expect(stats.byType).toBeDefined();
      expect(typeof stats.byType).toBe("object");
      expect(Object.keys(stats.byType).length).toBeGreaterThan(0);
    });

    test("returns status breakdown", async () => {
      const stats = await brainStats();
      expect(stats.byStatus.active).toBeGreaterThan(0);
    });

    test("includes expected types", async () => {
      const stats = await brainStats();
      expect(stats.byType.identity).toBeGreaterThan(0);
      expect(stats.byType.project).toBeGreaterThan(0);
    });
  });

  describe("brainBriefing", () => {
    test("returns non-empty string", async () => {
      const content = await brainBriefing();
      expect(content).toContain("## Current Focus");
    });
  });

  describe("brainList", () => {
    test("returns documents", async () => {
      const results = await brainList({ limit: 3 });
      expect(results).toBeArray();
      expect(results.length).toBeGreaterThan(0);
    });

    test("documents have expected fields", async () => {
      const results = await brainList({ limit: 1 });
      const doc = results[0];
      expect(doc).toHaveProperty("path");
      expect(doc).toHaveProperty("title");
      expect(doc).toHaveProperty("type");
    });

    test("filters by type", async () => {
      const results = await brainList({ type: "identity", limit: 5 });
      for (const doc of results) {
        expect(doc.type).toBe("identity");
      }
      expect(results.length).toBeGreaterThan(0);
    });

    test("respects limit", async () => {
      const results = await brainList({ limit: 2 });
      expect(results).toHaveLength(2);
    });
  });

  describe("brainRead", () => {
    test("reads a known document", async () => {
      const content = await brainRead("me/identity.md");
      expect(content).toContain('title: "Odysseus - Identity"');
    });

    test("throws for nonexistent path", async () => {
      await expect(brainRead("nonexistent/file.md")).rejects.toThrow();
    });
  });

  describe("brainValidate", () => {
    test("returns validation output", async () => {
      const output = await brainValidate();
      expect(JSON.parse(output)).toMatchObject({
        ok: true,
        issues: expect.arrayContaining([
          expect.objectContaining({
            file: "context/current-focus.md",
            message: "Unresolved wiki-link: [[does-not-exist]]",
          }),
        ]),
      });
    });
  });
});

/**
 * Every brain CLI launch goes through the host's exec wrapper, not only the
 * agent's tool spawns. The CLI imports the repository's `brain.config.ts` and
 * its repo-resolved modules — agent-writable executable inputs — so a search
 * executes repository code exactly as a tool call does. An independent review
 * of the first version of this seam found these two spawns still launching
 * directly, which left the privilege boundary with a hole the size of the
 * whole read path.
 */
describe("the exec wrapper covers the shared CLI client", () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.BRAIN_UI_EXEC_WRAPPER;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.BRAIN_UI_EXEC_WRAPPER;
    else process.env.BRAIN_UI_EXEC_WRAPPER = previous;
  });

  function installWrapper(root: string): string {
    const log = join(root, "wrapper-argv.log");
    const wrapper = join(root, "wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "\${BRAIN_WORKER_DATA_ROOT:-${root}}/wrapper-argv.log"\nexec "$@"\n`,
      {
        mode: 0o755,
      },
    );
    chmodSync(wrapper, 0o755);
    return log;
  }

  test("a search runs through the wrapper, with the CLI as its argument", async () => {
    const root = temporaryBrain();
    installFakeBrain(root, {
      body: `console.log(JSON.stringify({ results: [], warnings: [] }));\n`,
    });
    const log = installWrapper(root);
    previous = process.env.BRAIN_UI_EXEC_WRAPPER;
    process.env.BRAIN_UI_EXEC_WRAPPER = join(root, "wrapper.sh");

    await createBrainClient({ brainPath: root }).search("anything", {
      signal: AbortSignal.timeout(20_000),
    });

    const argv = readFileSync(log, "utf-8").split("\n").filter(Boolean);
    // argv[0] of the recorded line is the program the wrapper was asked to
    // run — the brain CLI — and "search" is among the arguments it kept.
    expect(argv[0]).toContain("brain");
    expect(argv).toContain("search");
  }, 30_000);

  /**
   * A brain whose CLI answers --version, search and sync, and two logging
   * wrappers: `ambient`, named by the process environment, and `configured`.
   * Boots an app on `config(configured wrapper)`, searches and syncs, and
   * returns the argv lines each wrapper saw.
   */
  async function wrappersSeenByApp(config: (root: string, configured: string) => ServerConfig) {
    const root = temporaryBrain();
    installFakeBrain(root, {
      body:
        `if (args.includes("search")) console.log(JSON.stringify({ results: [], warnings: [] }));\n` +
        `else console.log("synced");\n`,
    });
    const wrapperAt = (name: string) => {
      const wrapper = join(root, `${name}.sh`);
      writeFileSync(
        wrapper,
        `#!/bin/sh\nprintf '%s\\n' "$@" >> "\${BRAIN_WORKER_DATA_ROOT:-${root}}/${name}.log"\nexec "$@"\n`,
      );
      chmodSync(wrapper, 0o755);
      return { wrapper, log: join(root, `${name}.log`) };
    };
    const configured = wrapperAt("configured");
    const ambient = wrapperAt("ambient");
    previous = process.env.BRAIN_UI_EXEC_WRAPPER;
    process.env.BRAIN_UI_EXEC_WRAPPER = ambient.wrapper;

    const app = await createApp({
      config: config(root, configured.wrapper),
      observability: createRecordingObservability(),
      registry: registry(),
    });
    try {
      const search = await app.fetch(new Request("http://localhost/api/brain/search?q=anything"));
      expect(search.status).toBe(200);
      const sync = await app.fetch(
        new Request("http://localhost/api/brain/sync", { method: "POST" }),
      );
      expect(await sync.text()).toContain("synced");
    } finally {
      await app.close();
    }
    const lines = (log: string) => (existsSync(log) ? readFileSync(log, "utf-8").split("\n") : []);
    return { configured: lines(configured.log), ambient: lines(ambient.log) };
  }

  const wrapperConfig = (root: string, wrapper: string) =>
    testServerConfig({ brain: root, db: ":memory:" }, { BRAIN_UI_EXEC_WRAPPER: wrapper });

  test("an app spawns through its configured wrapper, not the ambient one (#1363)", async () => {
    if (
      await privateMaintenanceTest(
        import.meta.path,
        "an app spawns through its configured wrapper, not the ambient one (#1363)",
      )
    )
      return;
    // Two apps in one process must not share a privilege boundary: the
    // wrapper comes from the config handed to createApp, even while the
    // process environment names a different one.
    const seen = await wrappersSeenByApp(wrapperConfig);
    expect(seen.configured).toContain("--version");
    expect(seen.configured).toContain("search");
    expect(seen.configured).toContain("sync");
    expect(seen.ambient).toEqual([]);
  }, 30_000);

  test("a config without exec keeps the ambient wrapper rather than spawning unwrapped", async () => {
    if (
      await privateMaintenanceTest(
        import.meta.path,
        "a config without exec keeps the ambient wrapper rather than spawning unwrapped",
      )
    )
      return;
    // A configuration built before `ServerConfig.exec` existed must not lose
    // its wrapper: createApp resolves the ambient one at the edge.
    const seen = await wrappersSeenByApp((root, wrapper) => {
      const { exec: _omitted, ...legacy } = wrapperConfig(root, wrapper);
      return legacy;
    });
    expect(seen.ambient).toContain("search");
    expect(seen.ambient).toContain("sync");
    expect(seen.configured).toEqual([]);
  }, 30_000);

  test("with no wrapper configured the CLI is launched directly", async () => {
    const root = temporaryBrain();
    installFakeBrain(root, {
      body: `console.log(JSON.stringify({ results: [], warnings: [] }));\n`,
    });
    const log = installWrapper(root);
    previous = process.env.BRAIN_UI_EXEC_WRAPPER;
    delete process.env.BRAIN_UI_EXEC_WRAPPER;

    await createBrainClient({ brainPath: root }).search("anything", {
      signal: AbortSignal.timeout(20_000),
    });

    expect(existsSync(log)).toBe(false);
  }, 30_000);

  test("a probe that times out does not orphan the CLI behind its wrapper", async () => {
    // spawnSync's timeout kills the process it started, which with a
    // supervising wrapper is the wrapper — the CLI it launched keeps running.
    const root = temporaryBrain();
    const marker = `odysseus-wrapper-child-${root.split("/").at(-1)}`;
    installFakeBrain(root);

    const wrapper = join(root, "supervise.sh");
    writeFileSync(wrapper, `#!/bin/sh\n/bin/sh -c 'sleep 300; :' '${marker}' &\nsleep 300\n`, {
      mode: 0o755,
    });
    chmodSync(wrapper, 0o755);
    // Deliver the registered 5s policy only after the native wrapper child exists.
    const clock = registeredVersionDeadline("maintenance");
    try {
      const pending = clock.track(
        probeBrainCliVersion(root, createRecordingObservability().logger("test"), {
          exec: { wrapper },
        }),
      );
      const pids = await waitForHostProcesses(marker);
      expect(pids.length).toBeGreaterThan(0);
      expect(pids.some(hostProcessAlive), "VERSION_PROBE_NATIVE_WRAPPER_PENDING_AT_DEADLINE").toBe(
        true,
      );
      await clock.expire();
      await pending;
      clock.assertSettled();
      const deadline = Date.now() + 10_000;
      const alive = () => pids.some(hostProcessAlive);
      while (alive() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(alive(), "VERSION_PROBE_WRAPPER_CHILD_REAPED").toBe(false);
    } finally {
      await clock.dispose();
    }
  }, 60_000);

  test("the version probe goes through it too, so a broken wrapper fails at boot", async () => {
    const root = temporaryBrain();
    installFakeBrain(root);
    const log = installWrapper(root);

    await probeBrainCliVersion(root, createRecordingObservability().logger("test"), {
      exec: { wrapper: join(root, "wrapper.sh") },
    });

    expect(readFileSync(log, "utf-8")).toContain("--version");
  }, 30_000);
});

test("hygiene reads business refusals on exit 1 but rejects an abnormal CLI exit", async () => {
  const root = temporaryBrain();
  installFakeBrain(root, {
    body: 'console.log(JSON.stringify({status:"refused",id:"ithaca-link",reason:"stale-fingerprint"})); process.exit(1);\n',
  });
  const brain = createBrainClient({ brainPath: root });
  expect(await brain.hygiene!(["resolve", "--", "ithaca-link"])).toMatchObject({
    status: "refused",
  });
  installFakeBrain(root, {
    body: 'console.log(JSON.stringify({status:"fixed",id:"ithaca-link"})); process.exit(2);\n',
  });
  await expect(brain.hygiene!(["resolve", "--", "ithaca-link"])).rejects.toThrow("exit 2");
});

test("a failed module call names the module command that ran, never hygiene (#4723)", async () => {
  const root = temporaryBrain();
  installFakeBrain(root, {
    body: 'console.error("the module loom is tangled"); process.exit(2);\n',
  });
  const brain = createBrainClient({ brainPath: root });
  for (const [operation, command] of [
    ["get", "module settings"],
    ["enable", "module enable"],
    ["disable", "module disable"],
  ] as const) {
    const error = await brain.moduleSettings!("ithaca", operation).catch((e: Error) => e);
    expect(error, operation).toBeInstanceOf(Error);
    expect((error as Error).message, operation).toStartWith(
      `brain ${command} failed (exit 2): the module loom is tangled`,
    );
    expect((error as Error).message, operation).not.toContain("hygiene");
  }
});

test("hygiene output that is not JSON is reported as unreadable", async () => {
  const root = temporaryBrain();
  installFakeBrain(root, {
    body: 'console.log("not a hygiene report"); console.error("half a report"); process.exit(1);\n',
  });
  await expect(
    createBrainClient({ brainPath: root }).hygiene!(["resolve", "--", "ithaca-link"]),
  ).rejects.toThrow("brain hygiene returned unreadable output (exit 1): half a report");
});
