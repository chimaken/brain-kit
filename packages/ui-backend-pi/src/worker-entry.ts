import { promptPrefixFingerprint } from "@schlessera/brain-ui-sdk/server";
/** Imported only after the shared launcher's descriptor and namespace gate. */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, SessionManager, FileEntry } from "@earendil-works/pi-coding-agent";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { compileConfirmPatterns } from "@schlessera/brain-ui-sdk/server";
import { TURN_TEMP_ROOT } from "@schlessera/brain-ui-sdk/internal";
import {
  createTurnTempPressure,
  WORKER_DATA_ROOT,
  WORKER_INFERENCE_SOCKET,
  WORKER_SCRATCH,
} from "@schlessera/brain-host-runtime/internal";
import type { PiWorkerInference } from "./autonomous-envelope.js";
import type { PiRelayedInference } from "./host-inference.js";
import { createBrainAccess } from "./brain-access.js";
import { createSessionResources } from "./session-resources.js";
import { createSessionRuntime } from "./native-session-runtime.js";
import { toolLockFromKeyed } from "./tools.js";
import { createPiBridgeTools } from "./bridge-tools.js";
import {
  PI_PIPE_MAX_BYTES,
  PI_WORKER_STATE,
  PiInputSafetyUnavailableError,
  SessionTooLargeError,
  appendedFrameBytes,
  pipeMessages,
  sendPipe,
  safetyResultInput,
  type PiWorkerMessage,
} from "./worker-protocol.js";
import type {
  CreatePiBackendOptions,
  PiSessionLike,
  SessionEnv,
  SessionToolkit,
} from "./backend-options.js";
import { discoversPiExtensions } from "./extension-inspection.js";

interface Init {
  type: "init";
  backend: Pick<
    CreatePiBackendOptions,
    "exec" | "brainPath" | "profiles" | "model" | "loadExtensions" | "systemPromptAppend"
  >;
  env: SessionEnv;
  sessionId: string;
  resume: boolean;
  entries?: FileEntry[];
  profileId?: string;
  agentFiles: Record<string, string>;
  cachedNpmModules?: string;
  /** Rendered by the server from this worker's resolved mounts (#1626). */
  sandboxNote?: string;
  fixedAppend?: string;
  governed?: boolean;
  /** The worker reads its turn's data tree at `WORKER_DATA_ROOT` (#2848). */
  dataTree?: boolean;
  sharedLock?: boolean;
  /** Present for an autonomous turn: pi reaches inference only through the relay socket. */
  inference?: PiWorkerInference;
  /** Present for a governed or strict turn on the turn proxy: the host holds the credential (#1665). */
  relayed?: PiRelayedInference;
}
// performance.now() is relative to this process's timeOrigin, including static imports.
sendPipe(process.stdout, {
  type: "startup_timing",
  phase: "worker_started",
  durationMs: performance.now(),
});
let session: PiSessionLike | undefined;
let initialized = false;
let manager: SessionManager | undefined;
let turn: SessionToolkit;
const controller = new AbortController();
const toolScope = new AsyncLocalStorage<{ id: string; name: string }>();
let nextId = 0;
let authPath: string;
let originalAuth: string | undefined;
/** A relayed worker holds only a placeholder, which must never reach the host's credential file. */
let relayed = false;
const pending = new Map<
  number,
  { resolve: (value: any) => void; reject: (error: Error) => void }
>();
const send = (value: unknown) => sendPipe(process.stdout, value);
function rpc(
  method: Extract<PiWorkerMessage, { type: "rpc" }>["method"],
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
): Promise<any> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ type: "rpc", id, method, toolName, toolCallId, input });
  });
}
let renderedAppend: string | undefined;
let snapshotFailed = false;
/**
 * The transcript the host holds (#4856): the header and entries already sent,
 * by identity, and the size a whole snapshot frame of them has. Undefined
 * until this turn's first transcript frame.
 */
let sent: { header: unknown; entries: unknown[]; bytes: number } | undefined;
/**
 * Sends the transcript: whole for the turn's first frame and whenever the
 * manager's list no longer extends what was sent (upstream branching can
 * rebuild it from the same entries in another order), otherwise only the
 * entries appended since. No new entry sends no frame.
 */
function snapshot(): boolean {
  if (snapshotFailed) return false;
  try {
    if (!manager) return true;
    const header = manager.getHeader(),
      entries = manager.getEntries();
    if (
      sent &&
      header === sent.header &&
      entries.length >= sent.entries.length &&
      sent.entries.every((entry, index) => entries[index] === entry)
    ) {
      if (entries.length === sent.entries.length) return true;
      const added = entries.slice(sent.entries.length),
        bytes = sent.bytes + appendedFrameBytes(added);
      if (bytes > PI_PIPE_MAX_BYTES) throw new SessionTooLargeError();
      send({ type: "transcript_append", base: sent.entries.length + 1, entries: added });
      sent = { header, entries, bytes };
    } else {
      sent = { header, entries, bytes: send({ type: "snapshot", entries: [header, ...entries] }) };
    }
    return true;
  } catch (error) {
    if (!(error instanceof SessionTooLargeError)) throw error;
    // Subscribers and queued microtasks have no prompt rejection handler.
    // Send one bounded terminal error; the parent tears down this worker.
    snapshotFailed = true;
    controller.abort();
    send({ type: "error", message: error.message, errorClass: error.errorClass });
    return false;
  }
}
/**
 * After each tool call, the one-time warning past 80% of turn temp and the
 * out-of-space message, both naming `turn_temp` (#1703), read from this
 * worker's own size-limited `/tmp`. Its size is the allowance it was mounted
 * with. Absent when the turn has no `turn_temp` tool.
 */
function turnTempPressure(env: SessionEnv): (() => string | undefined) | undefined {
  if (!env.caps.turnTemp) return undefined;
  let allowance: number;
  try {
    const fs = statfsSync(TURN_TEMP_ROOT);
    allowance = fs.blocks * fs.bsize;
  } catch {
    return undefined;
  }
  const check = createTurnTempPressure(allowance, "turn_temp");
  return () => {
    try {
      const fs = statfsSync(TURN_TEMP_ROOT);
      return check({
        usedBytes: (fs.blocks - fs.bfree) * fs.bsize,
        freeBytes: fs.bavail * fs.bsize,
      });
    } catch {
      return undefined;
    }
  };
}

async function initialize(init: Init): Promise<void> {
  const started = performance.now();
  const timing = (phase: string, durationMs: number) =>
    send({ type: "startup_timing", phase, durationMs });
  const state = PI_WORKER_STATE;
  mkdirSync(state, { recursive: true });
  authPath = join(state, "auth.json");
  originalAuth = init.agentFiles["auth.json"];
  for (const name of ["auth.json", "models.json", "settings.json"]) {
    if (init.agentFiles[name] !== undefined)
      writeFileSync(join(state, name), init.agentFiles[name]!);
  }
  if (init.cachedNpmModules) {
    mkdirSync(join(state, "npm"));
    symlinkSync(init.cachedNpmModules, join(state, "npm", "node_modules"));
  }
  const forwarder = (socket: string) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        return fetch(`http://localhost${url.pathname}${url.search}`, {
          method: request.method,
          headers: request.headers,
          body:
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : await request.arrayBuffer(),
          unix: socket,
        } as RequestInit);
      },
    });
  if (init.inference) {
    // This trusted entry runs before pi or any tool initializes. The worker's
    // network namespace holds only loopback; this port forwards to the server's
    // relay socket, the one route out. pi holds a placeholder, never the key.
    const forward = forwarder(WORKER_INFERENCE_SOCKET);
    writeFileSync(
      join(state, "models.json"),
      JSON.stringify({
        providers: {
          [init.inference.provider]: {
            baseUrl: `http://127.0.0.1:${forward.port}${init.inference.basePath}`,
            apiKey: init.inference.placeholder,
          },
        },
      }),
    );
  }
  if (init.relayed) {
    // The same loopback route to the host relay, inside the turn proxy's
    // namespace; the launcher exempts only loopback from the proxy variables.
    // pi's auth.json holds only a placeholder shaped like the host credential.
    relayed = true;
    const forward = forwarder(init.relayed.socket);
    writeFileSync(
      join(state, "auth.json"),
      JSON.stringify({ [init.relayed.provider]: init.relayed.credential }),
    );
    writeFileSync(
      join(state, "models.json"),
      JSON.stringify({
        providers: {
          [init.relayed.provider]: {
            ...init.relayed.providerConfig,
            baseUrl: `http://127.0.0.1:${forward.port}${init.relayed.basePath}`,
          },
        },
      }),
    );
  }
  const resources = createSessionResources({
    backend: init.backend,
    // A strict turn's brain tools read its data tree (#2848); configuration
    // still loads from the frozen view at the brain path.
    brain: createBrainAccess(init.dataTree ? WORKER_DATA_ROOT : init.backend.brainPath),
    lock: init.sharedLock
      ? {
          async withKey(key, fn) {
            if (key === null) return fn();
            const scope = toolScope.getStore();
            if (!scope) throw new Error("A shared lock needs the active tool call");
            const { lockId } = await rpc("lock", scope.name, scope.id, { key });
            try {
              return await fn();
            } finally {
              await rpc("unlock", scope.name, scope.id, { lockId });
            }
          },
        }
      : toolLockFromKeyed(createKeyedLock()),
    allowedTools: new Set(),
    confirmPatterns: compileConfirmPatterns([], () => {}),
    loadExtensions: discoversPiExtensions(init.backend),
    // pi settings changes stay in scratch; source settings/extensions remain read-only.
    settingsSnapshot: init.agentFiles["settings.json"] ?? "{}",
    ...(init.relayed?.transport ? { pinnedSettings: { transport: init.relayed.transport } } : {}),
    requireInstalledPackages: true,
    ...(init.governed
      ? {
          directWrites: true,
          ...(init.env.autonomous
            ? {}
            : {
                nativeFileObservation: async (phase: string, path: string, id: string) => {
                  const scope = toolScope.getStore();
                  if (!scope || scope.id !== id)
                    throw new Error("A file observation needs the active native tool call");
                  await rpc("fileObservation", scope.name, id, { phase, path });
                },
              }),
        }
      : { shellCwd: init.dataTree ? WORKER_DATA_ROOT : WORKER_SCRATCH }),
    ...(init.sandboxNote ? { sandboxNote: init.sandboxNote } : {}),
    fixedAppend: init.fixedAppend,
    observeAppend: (append) => {
      renderedAppend = append;
    },
    managedToolSafety: true,
  });
  const buildResources = resources.build;
  resources.build = async (...args) => {
    const start = performance.now();
    try {
      return await buildResources(...args);
    } finally {
      timing("resources", performance.now() - start);
    }
  };
  const buildToolkit = resources.buildToolkit;
  resources.buildToolkit = (caps) => {
    turn = buildToolkit(caps);
    const bridgeNames = new Set(
      createPiBridgeTools({
        brainPath: init.backend.brainPath,
        turn: turn.turnContext,
        capabilities: caps,
      }).map((t) => t.name),
    );
    turn.tools = turn.tools.map((tool) =>
      bridgeNames.has(tool.name)
        ? {
            ...tool,
            execute: (id, input) => rpc("bridge", tool.name, id, input as Record<string, unknown>),
          }
        : tool,
    );
    const pressure = turnTempPressure(init.env);
    turn.tools = turn.tools.map((tool) => ({
      ...tool,
      execute: async (id, input, signal, update, context) => {
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try {
          result = await toolScope.run({ id, name: tool.name }, () =>
            tool.execute(id, input, signal, update, context),
          );
        } catch (error) {
          const message = pressure?.();
          if (message)
            throw new Error(
              `${error instanceof Error ? error.message : String(error)}\n\n${message}`,
            );
          throw error;
        }
        const message = pressure?.();
        return message
          ? {
              ...result,
              content: [...(result.content ?? []), { type: "text" as const, text: message }],
            }
          : result;
      },
    }));
    turn.turnContext.signal = controller.signal;
    // No missing-route fallback may execute a legacy brain writer.
    turn.turnContext.bridge = {
      emit() {
        throw new Error("Workers cannot emit privileged bridge frames");
      },
      requestPermission() {
        throw new Error("Use the server permission RPC");
      },
      commitToolAdmission: async (id, name, input) => {
        await rpc("admission", name, id, input);
      },
      applyBrain: (input) =>
        rpc(
          "apply",
          toolScope.getStore()?.name ?? "",
          toolScope.getStore()?.id ?? "",
          input as unknown as Record<string, unknown>,
        ),
      readBrainBase: (path) =>
        rpc("readBase", "brain_read_base", toolScope.getStore()?.id ?? "", { path }),
    };
    return turn;
  };
  const runtime = createSessionRuntime({
    backend: init.backend,
    resources,
    sessionDir: state,
    toolSafety: {
      permission: (name, id, input) => rpc("permission", name, id, input),
      // Initialization is awaited by the same loop that consumes RPC answers.
      // Refuse startup one-way; the typed error makes the host retain loss.
      unavailable: async () => {
        if (initialized) await rpc("safetyUnavailable", "", "", {});
      },
      result: async (name, id, content, complete, failed, details) => {
        const result = await rpc(
          "safetyResult",
          name,
          id,
          safetyResultInput(name, content, complete, failed, details),
        );
        return result.workspaceNote;
      },
      stop: () => controller.abort(),
    },
    sessionId: init.sessionId,
    entries: init.entries,
    observeManager: (sm) => {
      manager = sm;
    },
    modelRuntimeOptions: {
      authPath: join(state, "auth.json"),
      modelsPath: join(state, "models.json"),
      modelsStorePath: join(state, "models-cache.json"),
    },
  });
  const opening = performance.now();
  const opened = init.resume
    ? await runtime.openSession(init.sessionId, init.env)
    : await runtime.newSession(init.profileId, init.env);
  timing("session", performance.now() - opening);
  timing("initialize", performance.now() - started);
  session = opened.session;
  session.subscribe((event) => {
    if (snapshotFailed) return;
    if (
      event.type === "message_end" ||
      event.type === "tool_execution_start" ||
      event.type === "tool_execution_end" ||
      event.type === "auto_retry_start"
    ) {
      send({ type: "event", event });
    } else if (event.type === "message_update") {
      // The host reads a delta's text only. The upstream event also carries the
      // whole answer so far, twice (`message`, `partial`), and must not cross.
      const { assistantMessageEvent: update } = event;
      if (update.type === "text_delta" || update.type === "thinking_delta") {
        send({
          type: "event",
          event: {
            type: "message_update",
            assistantMessageEvent: { type: update.type, delta: update.delta },
          },
        });
      }
    }
    // pi's internal subscriber appends before this subscriber is called.
    if (event.type === "entry_appended") snapshot();
    else if (event.type === "message_end" || event.type === "tool_execution_end")
      queueMicrotask(snapshot);
  });
  send({
    type: "ready",
    sessionId: session.sessionId,
    append: renderedAppend,
    ...(session.model ? { model: session.model } : {}),
    ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
    levels: session.getAvailableThinkingLevels?.() ?? [],
    cost: session.getSessionStats().cost,
    // Before any model-directed code runs: the host's evidence for an extension-free worker (#2874).
    loadedExtensions: opened.loadedExtensions,
  });
}

async function syncAuth(): Promise<void> {
  if (relayed || controller.signal.aborted || !existsSync(authPath)) return;
  const content = readFileSync(authPath, "utf8");
  if (content === originalAuth) return;
  await rpc("syncAuth", "", "", { content });
  originalAuth = content;
}

try {
  // Initialization is awaited in this loop. Prompt must run concurrently so
  // permission answers, follow-ups and cancellation can still arrive.
  for await (const raw of pipeMessages(process.stdin)) {
    const msg = raw as any;
    if (!initialized) {
      if (msg.type !== "init") throw new Error("Pi worker requires initialization");
      await initialize(msg);
      initialized = true;
    } else if (msg.type === "answer") {
      const waiting = pending.get(msg.id);
      if (!waiting) throw new Error("Unsolicited server answer");
      pending.delete(msg.id);
      if (msg.error) waiting.reject(new Error(msg.error));
      else waiting.resolve(msg.value);
    } else if (msg.type === "thinking") {
      session!.setThinkingLevel!(msg.level, { persist: false });
    } else if (msg.type === "abort") {
      controller.abort();
      await session!.abort();
    } else if (msg.type === "prompt") {
      send({
        type: "prompt_prefix",
        prefix: promptPrefixFingerprint({
          tools: session!.agent?.state.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
          system: session!.systemPrompt,
          model: session!.model?.id,
          thinking: session!.thinkingLevel,
          gitStatusIncluded: null,
        }),
      });
      void session!
        .prompt(msg.text, msg.options)
        .then(
          async () => {
            await syncAuth();
            if (snapshot()) send({ type: "done", cost: session!.getSessionStats().cost });
          },
          async (error) => {
            await syncAuth();
            if (snapshot())
              send({ type: "done", cost: session!.getSessionStats().cost, error: String(error) });
          },
        )
        .catch((error) => {
          if (!snapshotFailed) send({ type: "error", message: String(error) });
        });
    } else if (msg.type === "followUp") {
      // A refused follow-up fails the turn like a refused prompt; never an unhandled rejection.
      void session!
        .prompt(msg.text, { ...msg.options, streamingBehavior: "followUp" })
        .catch((error) => {
          if (!snapshotFailed) send({ type: "error", message: String(error) });
        });
    } else throw new Error("Unknown server message");
  }
} catch (error) {
  send({
    type: "error",
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof PiInputSafetyUnavailableError
      ? { errorClass: "input_safety_unavailable" }
      : {}),
  });
} finally {
  await session?.abort();
  (session as AgentSession | undefined)?.dispose();
  process.exit(0);
}
