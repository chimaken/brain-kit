/**
 * Direct keyless verification of Pi 1.8.0 private internals, symlink locking,
 * extension cache invalidation, CacheWarmer pinning and offline OpenRouter
 * catalog isolation (#5638).
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { startEgressProxy } from "@schlessera/brain-host-runtime/internal";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";

import { createBrainAccess } from "../src/brain-access.js";
import { invalidateExtensionCache } from "../src/extension-cache.js";
import { piRelayOrigin, preparePiHostInference } from "../src/host-inference.js";
import { createSessionRuntime } from "../src/native-session-runtime.js";
import { createSessionResources } from "../src/session-resources.js";
import { toolLockFromKeyed } from "../src/tools.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("invalidateExtensionCache returns true and clears Pi 1.8.0 cached extension modules", async () => {
  const root = tempDir("odysseus-pi-ext-cache-");
  const cwd = join(root, "brain");
  const agentDir = join(root, "agent");
  const extDir = join(agentDir, "extensions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(extDir, { recursive: true });

  const configPath = join(root, "route.txt");
  const seenPath = join(root, "seen.log");
  writeFileSync(configPath, "ithaca-v1");
  // Reads config once at module evaluation time, mirroring pi-web-access config caching.
  writeFileSync(
    join(extDir, "route-ext.ts"),
    [
      'import { appendFileSync, readFileSync } from "node:fs";',
      `const value = readFileSync(${JSON.stringify(configPath)}, "utf8").trim();`,
      `appendFileSync(${JSON.stringify(seenPath)}, value + "\\n");`,
      "export default function () {}",
      "",
    ].join("\n"),
  );

  const loadOnce = async () => {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    return loader.getExtensions();
  };

  const first = await loadOnce();
  expect(first.errors).toEqual([]);
  expect(first.extensions.length).toBe(1);

  writeFileSync(configPath, "ithaca-v2");
  // Without invalidating the cache, Pi reuses the cached module and does not re-evaluate.
  await loadOnce();
  expect(await Bun.file(seenPath).text()).toBe("ithaca-v1\n");

  expect(await invalidateExtensionCache(), "EXTENSION_CACHE_INVALIDATED").toBe(true);
  await loadOnce();
  expect(await Bun.file(seenPath).text()).toBe("ithaca-v1\nithaca-v2\n");
});

test("preparePiHostInference handles Pi 1.8.0 symlinked auth.json locking, command-key refusal, relay and settlement", async () => {
  const root = tempDir("odysseus-pi-symlink-auth-");
  const brain = join(root, "brain");
  const agent = join(root, "agent");
  const outside = join(root, "outside");
  mkdirSync(brain, { recursive: true });
  mkdirSync(agent, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const egress = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    outwardHosts: [],
    maxBytes: 1024 * 1024,
    observe() {},
  });
  cleanups.push(() => {
    void egress.stop();
  });

  // 1. Symlinked auth.json pointing into the brain is refused before reading credentials.
  const inBrainAuth = join(brain, "leaked-auth.json");
  writeFileSync(inBrainAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-odysseus-1" } }));
  symlinkSync(inBrainAuth, join(agent, "auth.json"));
  await expect(
    preparePiHostInference({
      provider: "openai",
      modelId: "gpt-6.1-sol",
      agentDir: agent,
      brainPath: brain,
      egress,
      environment: {},
    }),
  ).rejects.toThrow("auth.json is linked into the brain");
  rmSync(join(agent, "auth.json"));

  // 2. Symlinked auth.json outside the brain with a command-sourced key is refused under lock
  //    without executing the command (Pi 1.8.0 AuthStorage uses symlink-following lockSync).
  const sentinel = join(root, "cmd-ran");
  const externalAuth = join(outside, "real-auth.json");
  writeFileSync(
    externalAuth,
    JSON.stringify({
      openai: { type: "api_key", key: `!touch ${JSON.stringify(sentinel)}` },
    }),
  );
  symlinkSync(externalAuth, join(agent, "auth.json"));
  await expect(
    preparePiHostInference({
      provider: "openai",
      modelId: "gpt-6.1-sol",
      agentDir: agent,
      brainPath: brain,
      egress,
      environment: {},
    }),
  ).rejects.toThrow("runs a command");
  expect(existsSync(sentinel), "COMMAND_KEY_NEVER_EXECUTED").toBe(false);

  // 3. Symlinked auth.json outside the brain with a literal key locks cleanly, relays the
  //    host credential to the configured loopback origin, cleans up and settles writes.
  const seenAuths: Array<string | null> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seenAuths.push(req.headers.get("authorization"));
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  cleanups.push(() => {
    void upstream.stop(true);
  });

  writeFileSync(
    externalAuth,
    JSON.stringify({
      openai: { type: "api_key", key: "sk-odysseus-symlink-key" },
    }),
  );
  writeFileSync(
    join(agent, "models.json"),
    JSON.stringify({
      providers: {
        openai: { baseUrl: `${upstream.url.origin}/v1` },
      },
    }),
  );
  const previousOrigins = process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS;
  process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = `openai=${upstream.url.origin}`;
  cleanups.push(() => {
    if (previousOrigins === undefined) delete process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS;
    else process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = previousOrigins;
  });

  const prepared = await preparePiHostInference({
    provider: "openai",
    modelId: "gpt-6.1-sol",
    agentDir: agent,
    brainPath: brain,
    recipientOrigin: upstream.url.origin,
    egress,
    environment: {},
  });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          socketPath: join(egress.dir, "inference.sock"),
          method: "POST",
          path: "/v1/responses",
          headers: { "content-type": "application/json", "content-length": 2 },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(status).toBe(200);
    expect(seenAuths).toEqual(["Bearer sk-odysseus-symlink-key"]);
  } finally {
    prepared.stop();
    await prepared.settle();
  }
  expect(existsSync(join(egress.dir, "inference.sock"))).toBe(false);
});

test("OpenRouter withPersonalizedCatalog makes zero outbound fetches under offline ModelRuntime options", async () => {
  const root = tempDir("odysseus-pi-openrouter-offline-");
  const agent = join(root, "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(
    join(agent, "auth.json"),
    JSON.stringify({ openrouter: { type: "api_key", key: "sk-or-odysseus-fixture" } }),
  );

  const originalFetch = globalThis.fetch;
  const originalOffline = process.env.PI_OFFLINE;
  const fetches: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    fetches.push(url);
    throw new Error(`Unexpected outbound fetch: ${url}`);
  }) as unknown as typeof fetch;
  cleanups.push(() => {
    globalThis.fetch = originalFetch;
    if (originalOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = originalOffline;
  });

  // Even when PI_OFFLINE is unset, allowModelNetwork: false + refreshOnCreate: false
  // must prevent OpenRouter's withPersonalizedCatalog from fetching remotely.
  delete process.env.PI_OFFLINE;
  const runtimeUnset = await ModelRuntime.create({
    authPath: join(agent, "auth.json"),
    modelsPath: join(agent, "models.json"),
    modelsStorePath: join(agent, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  expect(runtimeUnset.getModels("openrouter").length).toBeGreaterThan(0);
  await runtimeUnset.refresh({ allowNetwork: false });
  expect(
    await piRelayOrigin({
      provider: "openrouter",
      modelId: runtimeUnset.getModels("openrouter")[0]!.id,
      agentDir: agent,
    }),
  ).toBe("https://openrouter.ai");

  process.env.PI_OFFLINE = "1";
  const runtimeOffline = await ModelRuntime.create({
    authPath: join(agent, "auth.json"),
    modelsPath: join(agent, "models.json"),
    modelsStorePath: join(agent, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  await runtimeOffline.refresh({ allowNetwork: false });
  expect(fetches, "OPENROUTER_OFFLINE_ZERO_FETCHES").toEqual([]);
});

test("createSessionRuntime pins getCacheWarmingMode to off even after setCacheWarmingMode on Pi 1.8.0", async () => {
  const root = tempDir("odysseus-pi-cache-warmer-");
  const brain = join(root, "brain");
  const agent = join(root, "agent");
  mkdirSync(brain, { recursive: true });
  mkdirSync(agent, { recursive: true });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  cleanups.push(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  });

  const backend = {
    brainPath: brain,
    profiles: [{ id: "sol", label: "Sol", vendor: "openai", model: "gpt-6.1-sol" }],
    loadExtensions: false,
  };
  const resources = createSessionResources({
    backend,
    brain: createBrainAccess(brain),
    lock: toolLockFromKeyed(createKeyedLock()),
    allowedTools: new Set<string>(),
    confirmPatterns: [],
    loadExtensions: false,
    managedToolSafety: true,
  });
  const runtime = createSessionRuntime({
    backend,
    sessionDir: join(root, "sessions"),
    resources,
    toolSafety: {
      permission: async () => {
        throw new Error("unused");
      },
      result: async () => {
        throw new Error("unused");
      },
      stop() {},
    },
    sessionId: crypto.randomUUID(),
    observeManager: () => {},
    modelRuntimeOptions: { allowModelNetwork: false, refreshOnCreate: false },
  });
  const caps = {
    askUser: false,
    askUserList: false,
    askUserRank: false,
    location: false,
    activity: false,
    mask: false,
  };
  const { session } = await runtime.newSession("sol", { caps });
  try {
    const sm = (session as unknown as { settingsManager: SettingsManager }).settingsManager;
    expect(sm.getCacheWarmingMode()).toBe("off");
    sm.setCacheWarmingMode("streaming");
    expect(sm.getCacheWarmingMode(), "CACHE_WARMING_PINNED_OFF_STREAMING").toBe("off");
    sm.setCacheWarmingMode("idle");
    expect(sm.getCacheWarmingMode(), "CACHE_WARMING_PINNED_OFF_IDLE").toBe("off");
  } finally {
    session.dispose();
  }
});
