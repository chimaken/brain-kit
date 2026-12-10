import { createNativeAppFixture } from "./native-app-fixture.js";
import { spyOn } from "bun:test";
import { Hono } from "hono";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_INDEX_SOURCE, installFakeBrain } from "./fake-brain-cli";
import type { SpeechProvider } from "@schlessera/brain-ui-sdk/server";

import { createApp, type CreateAppOptions } from "../../src/app";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { testServerConfig } from "./test-config";
import { createRecordingObservability } from "../../src/observability";
import { makeFakeBackend } from "./fake-backend";

/**
 * The fixture publishes argv diagnostics through the validated maintenance
 * output, while its startup input remains frozen.
 */
export const CLI_LOG = ".brain-fixture-cli.jsonl";

const routeCapture = new AsyncLocalStorage<{ record(app: Hono): void }>();
let routeObserverRefs = 0;
let routeObserver: ReturnType<typeof spyOn<typeof Hono.prototype, "route">> | undefined;

function acquireRouteObserver(): () => void {
  if (routeObserverRefs++ === 0) {
    const originalRoute = Hono.prototype.route;
    routeObserver = spyOn(Hono.prototype, "route").mockImplementation(function (
      this: Hono,
      ...args
    ) {
      const result = Reflect.apply(originalRoute, this, args);
      routeCapture.getStore()?.record(result);
      return result;
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--routeObserverRefs === 0) {
      routeObserver?.mockRestore();
      routeObserver = undefined;
    }
  };
}

/** A real composition root with disposable files and no vendor discovery. */
export async function httpContractApp(
  options: {
    env?: Record<string, string>;
    staticRoot?: boolean;
    renderer?: CreateAppOptions["renderer"];
    registry?: CreateAppOptions["registry"];
    speechProvider?: SpeechProvider;
    speechProviders?: SpeechProvider[];
    defaultSpeechProviderId?: string;
    /** Live-conversation registration (#3616), passed through unchanged. */
    live?: Pick<
      CreateAppOptions,
      "conversationProvider" | "conversationProviders" | "defaultConversationProviderId"
    >;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "brain-http-contract-"));
  const brainPath = join(root, "brain");
  const staticRoot = join(root, "static");
  mkdirSync(join(brainPath, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(brainPath, "notes"));
  mkdirSync(staticRoot);
  writeFileSync(
    join(brainPath, "notes", "arrival.md"),
    "# Arrival\n\nOdysseus reaches the harbor.\n",
  );
  writeFileSync(
    join(staticRoot, "index.html"),
    "<!doctype html><title>Contract fixture</title><main>Harbor</main>",
  );
  writeFileSync(join(staticRoot, "fixture.css"), "main { color: #123456; }");
  // Resolve the same repo-local executable as production; startup/prune stay
  // keyless, and tests may replace this fixture to exercise CLI pass-through.
  installFakeBrain(brainPath, {
    body: `import { appendFileSync } from "node:fs";
if (!args.includes("--version") && args[0] !== "scratch") appendFileSync(process.env.BRAIN_WORKER_DATA_ROOT ? process.env.BRAIN_WORKER_DATA_ROOT + ${JSON.stringify("/" + CLI_LOG)} : ${JSON.stringify(join(brainPath, CLI_LOG))}, JSON.stringify(args) + "\\n");
if (args[0] === "search") console.log(JSON.stringify({results:[{path:"notes/arrival.md",title:"Arrival",type:"note",relevance:"high",score:1,snippet:"Odysseus reaches the harbor."}],warnings:["Fixture uses keyless retrieval"]}));
else if (args[0] === "list") console.log(JSON.stringify([{path:"notes/arrival.md",title:"Arrival",type:"note",status:"active",relevance:"high",tags:null,score:0,snippet:"",summary:null,updated:"2026-09-28"}]));
else if (args[0] === "module" && args[1] === "list") console.log(JSON.stringify({enabled:[],available:[]}));
else if (args[0] === "stats") console.log(JSON.stringify(args.includes("--history") ? {history:[{date:"2026-09-28",documents:1,embeddings:null}]} : {documents:1,embeddings:null}));
else if (args[0] === "briefing") console.log("Arrival: Odysseus reaches the harbor.");
else if (args[0] === "add") console.log(JSON.stringify({action:"created",path:"notes/arrival.md",title:"Arrival",type:"note",indexed:false,indexError:"Fixture indexing is unavailable"}));
else if (args[0] === "sync") console.log("Fixture sync complete");
// A completed index publishes its database and prints its envelope (#5086).
else if (args[0] === "index") ${FAKE_INDEX_SOURCE}`,
  });
  const native = createNativeAppFixture(brainPath);
  // Each independent app owns its existing state-path admission domain.
  const config = testServerConfig(
    { brain: brainPath, db: join(root, "ui.db") },
    {
      VOICE_PROVIDER: "webspeech",
      BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS: "https://inference.example",
      ...options.env,
      ...native.env,
    },
  );
  const observability = createRecordingObservability();
  const backend = makeFakeBackend({
    id: "fixture",
    sessions: [
      {
        id: "fixture-session",
        title: "Arrival",
        createdAt: 1,
        lastActiveAt: 2,
        totalCostUsd: 0,
        numTurns: 1,
      },
    ],
    histories: {
      "fixture-session": [
        { role: "assistant", content: "Odysseus reaches the harbor.", toolCalls: [] },
      ],
    },
  });

  // Observe the Hono instance actually used by createApp, preserving every
  // real mount. Its public routes collection includes direct /ws and SPA
  // handlers as well as the routers; no production inspection seam is needed.
  let mounted: Hono | undefined;
  const releaseRouteObserver = acquireRouteObserver();
  let app: Awaited<ReturnType<typeof createApp>>;
  try {
    const appOptions: CreateAppOptions & { speechProvider?: SpeechProvider } = {
      config,
      observability,
      speechProviders: options.speechProviders,
      defaultSpeechProviderId: options.defaultSpeechProviderId,
      registry: options.registry ?? createStaticBackendRegistry([backend]),
      ...(options.speechProvider ? { speechProvider: options.speechProvider } : {}),
      ...options.live,
      ...(options.staticRoot ? { staticRoot } : {}),
      ...(options.renderer ? { renderer: options.renderer } : {}),
    };
    app = await routeCapture.run(
      {
        record(candidate) {
          mounted = candidate;
        },
      },
      async () => {
        const created = await createApp(appOptions);
        // Mount contracts exercise an idle supported handler. Join the real boot
        // maintenance pass so its intentionally full reservation cannot race a
        // synchronous schedule Git query; no budget or worker guard is replaced.
        await created.wsHost.scratchPrune?.();
        return created;
      },
    );
  } catch (error) {
    await native.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  } finally {
    releaseRouteObserver();
  }
  if (!mounted) {
    await app.close();
    await native.close();
    rmSync(root, { recursive: true, force: true });
    throw new Error("createApp did not mount any real routers");
  }
  const routes = mounted.routes.map(({ method, path }) => ({
    method,
    path: path === "*" ? "/*" : path,
  }));
  return {
    app,
    root,
    brainPath,
    staticRoot,
    routes,
    observability,
    fetch: (path: string, init?: RequestInit) =>
      app.fetch(new Request(new URL(path, "http://localhost"), init)),
    async close() {
      try {
        await app.close();
      } finally {
        await native.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

export type HttpContractApp = Awaited<ReturnType<typeof httpContractApp>>;
