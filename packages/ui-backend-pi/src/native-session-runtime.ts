import { installPiToolSafety, refusePiInput, type PiToolSafety } from "./tool-safety.js";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";

import type { CreatePiBackendOptions, PiSessionLike, SessionEnv } from "./backend-options.js";
import { resolveModelSpec, toModel } from "./profiles.js";
import type { TurnContext } from "./turn-context.js";
import type { createSessionResources } from "./session-resources.js";

/** An opened session, and what its loader loaded (`loadedPiExtensions`, #2874). */
export interface OpenedNativeSession {
  session: PiSessionLike;
  turnContext: TurnContext;
  loadedExtensions: number;
}

export interface SessionRuntime {
  newSession(profileId: string | undefined, env: SessionEnv): Promise<OpenedNativeSession>;
  openSession(sessionId: string, env: SessionEnv): Promise<OpenedNativeSession>;
}

export function createSessionRuntime(options: {
  backend: CreatePiBackendOptions;
  toolSafety: PiToolSafety;
  sessionDir: string;
  resources: ReturnType<typeof createSessionResources>;
  sessionId: string;
  entries?: import("@earendil-works/pi-coding-agent").FileEntry[];
  observeManager: (manager: SessionManager) => void;
  modelRuntimeOptions: import("@earendil-works/pi-coding-agent").CreateModelRuntimeOptions;
}): SessionRuntime {
  const { backend, resources } = options;
  const brainPath = backend.brainPath;

  async function load(toolkit: ReturnType<typeof resources.buildToolkit>, env: SessionEnv) {
    let loaded: Awaited<ReturnType<typeof resources.build>>;
    try {
      loaded = await resources.build(toolkit, env);
    } catch {
      return refusePiInput(options.toolSafety);
    }
    // Pi 0.99.2 CacheWarmer calls this public method dynamically, including
    // during refresh validation. applyOverrides is insufficient: the installed
    // getter reads globalSettings, not effective settings. Pin the worker-local
    // method so reload()/setCacheWarmingMode() cannot enable direct dispatch.
    loaded.settingsManager.getCacheWarmingMode = () => "off";
    if (unqualifiedResources(loaded.loader)) await refusePiInput(options.toolSafety);
    return loaded;
  }

  return {
    async newSession(profileId, env) {
      // A bad profile throws BackendRequestError before anything is emitted.
      const spec = resolveModelSpec(backend, profileId);
      const toolkit = resources.buildToolkit(env.caps);
      // A declared model missing from the catalog fails instead of falling back.
      const declaredModel = toModel(spec);
      const sm = SessionManager.inMemory(brainPath, { id: options.sessionId }, options.entries);
      options.observeManager(sm);
      const loaded = await load(toolkit, env);
      // Native discovery owns models/auth/cache paths and per-request auth.
      // Select from the SAME configured runtime that performs inference.
      const modelRuntime = await ModelRuntime.create(options.modelRuntimeOptions);
      const model = declaredModel
        ? modelRuntime.getModel(declaredModel.provider, declaredModel.id)
        : undefined;
      if (
        declaredModel &&
        (!model || model.provider !== declaredModel.provider || model.id !== declaredModel.id)
      ) {
        throw new BackendRequestError(
          `Cannot resolve configured model "${declaredModel.provider}/${declaredModel.id}". ` +
            "Restore the declared built-in model in pi's native configuration.",
        );
      }
      const { session } = await createAgentSession({
        cwd: brainPath,
        noTools: "builtin",
        customTools: toolkit.tools,
        sessionManager: sm,
        resourceLoader: loaded.loader,
        settingsManager: loaded.settingsManager,
        modelRuntime,
        ...(model ? { model } : {}),
        ...(spec?.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
      });
      installPiToolSafety(session.agent, options.toolSafety, () =>
        unqualifiedResources(loaded.loader, session),
      );
      return {
        session,
        turnContext: toolkit.turnContext,
        loadedExtensions: loadedPiExtensions(loaded.loader, session),
      };
    },

    async openSession(sessionId, env) {
      const toolkit = resources.buildToolkit(env.caps);
      if (!options.entries || sessionId !== options.sessionId) {
        throw new BackendRequestError(`Cannot resume unknown session: ${sessionId}`);
      }
      const sm = SessionManager.inMemory(brainPath, { id: options.sessionId }, options.entries);
      options.observeManager(sm);
      const loaded = await load(toolkit, env);
      const modelRuntime = await ModelRuntime.create(options.modelRuntimeOptions);
      const { session, modelFallbackMessage } = await createAgentSession({
        cwd: brainPath,
        noTools: "builtin",
        customTools: toolkit.tools,
        sessionManager: sm,
        resourceLoader: loaded.loader,
        settingsManager: loaded.settingsManager,
        modelRuntime,
      });
      // Resumed sessions stay pinned to their saved model — no model override.
      // pi otherwise silently substitutes another configured model when the
      // saved one is unavailable (catalog change, missing/expired credential).
      // Refuse: continuing would run on a different model, and possibly a
      // different provider and billing, under the session's pinned identity.
      if (modelFallbackMessage) {
        try {
          session.dispose();
        } catch {
          // Best-effort: the rejection below is the primary signal.
        }
        throw new BackendRequestError(
          `Cannot resume on the session's saved model: ${modelFallbackMessage} ` +
            "Restore the credential (e.g. `pi login`) or start a new conversation.",
        );
      }
      installPiToolSafety(session.agent, options.toolSafety, () =>
        unqualifiedResources(loaded.loader, session),
      );
      return {
        session,
        turnContext: toolkit.turnContext,
        loadedExtensions: loadedPiExtensions(loaded.loader, session),
      };
    },
  };
}

/**
 * What a session's loader loaded: every extension, every extension load error
 * and every path its extension runner holds (#2874). The worker reports this
 * count before its prompt. Pi changes the set only in `AgentSession.reload()`,
 * which a managed worker reaches only through a loaded extension's
 * `ctx.reload()`, so zero stays zero for the worker's lifetime.
 */
export function loadedPiExtensions(loader: ResourceLoader, session?: AgentSession): number {
  const result = loader.getExtensions();
  return (
    result.extensions.length +
    result.errors.length +
    (session?.extensionRunner.getExtensionPaths().length ?? 0)
  );
}

/** No extension identity/name/path is exempt: all extension code can add input
 * outside the collector. Failed extension loading is unknown coverage too. */
function unqualifiedResources(loader: ResourceLoader, session?: AgentSession): boolean {
  return loadedPiExtensions(loader, session) > 0;
}
