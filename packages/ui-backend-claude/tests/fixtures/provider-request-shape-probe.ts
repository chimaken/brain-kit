import { spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import * as workerApi from "@schlessera/brain-host-runtime/internal";
/**
 * Production SDK assembly and hooks through the pinned runtime and Unix relay.
 * captureOffline isolates networking. This probe launches the runtime directly:
 * worker boundary qualification remains in provider-history-probe.ts.
 */
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { sessionPromptContextLocation } from "@schlessera/brain-ui-sdk/server";
import { baseline, legacySdkTurn } from "./legacy-sdk-turn.js";
import { TurnTerminal, TurnFrames } from "../../src/turn-terminal.js";
import { gatedPrompt, promptGateCheck } from "../../src/turn-prompt-gate.js";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { INFERENCE_PLACEHOLDER, startInferenceRelay } from "@schlessera/brain-host-runtime/internal";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { createTurnLockBinding } from "../../src/turn-lock.js";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { SessionRosterIncompatibleError } from "../../src/session-request-shape.js";
import { claudePromptContext } from "../../src/prompt-context.js";
import {
  createFixtureWorkerStartupView,
  prepareFixtureWorkerSandbox,
} from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../../../ui-server/tests/helpers/fixture-native-startup.js";
import { fixtureBrain } from "../../../../tests/fixtures/provider-history-brain.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";

const scratch = process.argv[2]!;

type ToolStep = { name: string; input: object };

function createScenarioTransport(capture: HistoryCapture, mcpReady?: string) {
  let turnIndex = 0;
  let queue: ToolStep[] = [];
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== "/v1/messages") return Response.json({});
      const raw = await request.text(),
        body = JSON.parse(raw);
      const main = body.tools?.some((tool: any) => tool.name === "Read");
      if (main && mcpReady) {
        capture.qualification ??= {};
        capture.qualification.firstRequestBeforeMcpRelease ??= !existsSync(mcpReady);
        writeFileSync(mcpReady, "Odysseus permits MCP startup.");
      }
      const step = main ? queue.shift() : undefined;
      if (step?.name === "CronDelete") {
        const match = /Scheduled one-shot task ([a-z0-9]+)/.exec(JSON.stringify(body.messages));
        if (!match) throw new Error("Missing created fixture job");
        step.input = { id: match[1] };
      }
      const content = step
        ? [{ type: "tool_use", id: `toolu_ithaca_${capture.exchanges.length}`, ...step }]
        : [{ type: "text", text: "Odysseus checks Ithaca." }];
      capture.exchanges.push({
        turn: turnIndex,
        path,
        raw,
        main,
        answer: { role: "assistant", content },
      });
      (capture.calls ??= []).push({
        beta: request.headers.get("anthropic-beta"),
        speed: body.speed,
      });
      const block = content[0]!;
      const events = [
        {
          type: "message_start",
          message: {
            id: `msg_ithaca_${capture.exchanges.length}`,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: step ? { ...block, input: {} } : { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: step
            ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) }
            : { type: "text_delta", text: "Odysseus checks Ithaca." },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const relay = startInferenceRelay({
    upstream: model.url.origin,
    routes: ["/v1/messages"],
    credentials: { "x-api-key": "offline-odysseus" },
  });
  linkSync(relay.socketPath, join(relay.dir, "inference.sock"));
  const proxy = Bun.serve({
    unix: join(relay.dir, "proxy.sock"),
    fetch() {
      return new Response("Unused fixture proxy", { status: 403 });
    },
  });
  chmodSync(join(relay.dir, "proxy.sock"), 0o600);
  return {
    model,
    relay,
    setTurn(index: number, nextQueue: ToolStep[]) {
      turnIndex = index;
      queue = nextQueue;
    },
    close() {
      proxy.stop(true);
      relay.stop();
      model.stop(true);
    },
  };
}

async function runStandardScenario(scenario: string): Promise<HistoryCapture> {
  const brain = fixtureBrain(scratch, scenario),
    home = join(scratch, `home-${scenario}`);
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(brain, "ithaca.ipynb"),
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ id: "raft", cell_type: "markdown", metadata: {}, source: ["Odysseus checks Ithaca."] }],
    }),
  );
  const marker = join(brain, "legacy-metadata"),
    counter = join(brain, "mcp-start-count");
  const mcpReady = scenario === "discovery" ? join(brain, "mcp-ready") : undefined;
  if (scenario.startsWith("legacy")) writeFileSync(marker, "Odysseus keeps the old roster.");
  mkdirSync(join(brain, ".claude"), { recursive: true });
  writeFileSync(
    join(brain, ".claude/settings.json"),
    JSON.stringify({
      enableAllProjectMcpServers: true,
      env: scenario === "legacy-inherited" ? {} : { ENABLE_TOOL_SEARCH: "false" },
    }),
  );
  if (!scenario.startsWith("legacy") && scenario !== "builtins") {
    writeFileSync(
      join(brain, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          brain: {
            command: process.execPath,
            args: [
              resolve(import.meta.dir, "request-shape-mcp.ts"),
              marker,
              ...(mcpReady ? [mcpReady, counter] : []),
            ],
          },
        },
      }),
    );
  }
  const capture: HistoryCapture = { sessions: [], exchanges: [], appends: [], budgets: [], calls: [] };
  const transport = createScenarioTransport(capture, mcpReady);
  try {
    let sessionId: string | undefined;
    const legacy = scenario.startsWith("legacy") || scenario === "builtins";
    if (legacy) {
      sessionId = crypto.randomUUID();
      // This is the pre-upgrade context format: only the old append, no request
      // selection or marker. The first query uses independently frozen inputs.
      if (scenario !== "legacy-no-snapshot")
        claudePromptContext(brain, sessionId).retainAppend(baseline.append);
    }
    const turnCount =
      scenario === "builtins"
        ? 2
        : scenario === "fast-thirdparty" ||
            scenario === "managed-gateway" ||
            scenario === "project-off-unpinned"
          ? 1
          : 3;
    for (let turnIndex = 0; turnIndex < turnCount; turnIndex++) {
      if (turnIndex) rmSync(marker, { force: true });
      // Each diagnostic process starts before its project MCP server is ready.
      // Reset the event latch on resume too, so qualification is not a CPU race.
      if (mcpReady) {
        rmSync(mcpReady, { force: true });
        rmSync(counter, { force: true });
      }
      const nextQueue: ToolStep[] =
        scenario === "discovery" && turnIndex === 0
          ? [
              { name: "ToolSearch", input: { query: "select:mcp__brain__brain_graph", max_results: 1 } },
              { name: "mcp__brain__brain_read", input: { path: "notes/raft.md" } },
            ]
          : scenario === "removed" && turnIndex === 0
            ? [{ name: "SendMessage", input: { to: "athena", message: "Odysseus checks Ithaca." } }]
            : scenario === "builtins" && turnIndex === 1
              ? [
                  { name: "EnterPlanMode", input: {} },
                  { name: "ExitPlanMode", input: {} },
                  { name: "EnterWorktree", input: { name: "ithaca" } },
                  { name: "ExitWorktree", input: { action: "keep" } },
                  {
                    name: "CronCreate",
                    input: { cron: "0 0 12 7 *", prompt: "Odysseus checks Ithaca.", recurring: false },
                  },
                  { name: "CronList", input: {} },
                  { name: "CronDelete", input: { id: "ithaca" } },
                  {
                    name: "ScheduleWakeup",
                    input: {
                      delaySeconds: 3600,
                      reason: "Odysseus checks Ithaca.",
                      prompt: "Odysseus checks Ithaca.",
                      noop: true,
                    },
                  },
                  { name: "RemoteTrigger", input: {} },
                  { name: "Workflow", input: { name: "ithaca" } },
                  { name: "SendMessage", input: { to: "athena", message: "Odysseus checks Ithaca." } },
                  { name: "ListAgents", input: {} },
                  { name: "ReportFindings", input: { findings: [] } },
                  { name: "Read", input: { file_path: join(brain, "ithaca.ipynb") } },
                  {
                    name: "NotebookEdit",
                    input: {
                      notebook_path: join(brain, "ithaca.ipynb"),
                      cell_id: "raft",
                      new_source: "Penelope checks Ithaca.",
                    },
                  },
                ]
              : [];
      transport.setTurn(turnIndex, nextQueue);
      const controller = new AbortController();
      const view = createFixtureWorkerStartupView(brain);
      const turnLock = createTurnLockBinding({
        turn: { pendingReleases: new Map(), ended: false },
        writeLock: createKeyedLock(),
        lockWaitMs: 1000,
        log() {},
      });
      const environment: Record<string, string> = {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ...(legacy || scenario === "authority-upgrade" ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
        ...(scenario === "legacy-inherited"
          ? { ENABLE_TOOL_SEARCH: turnIndex === 0 ? "true" : "false" }
          : {}),
        ...(scenario.endsWith("gateway") ? { ANTHROPIC_BASE_URL: "https://gateway.example.com" } : {}),
      };
      const requestsBeforeAssembly = capture.exchanges.length;
      let turn: ReturnType<typeof createClaudeSdkTurn> | ReturnType<typeof legacySdkTurn>;
      try {
        turn =
          legacy && turnIndex === 0
            ? legacySdkTurn(brain, sessionId!, environment, transport.relay.socketPath, controller)
            : createClaudeSdkTurn({
                brainBridgeInventory: "core-only",
                backend: { brainPath: brain },
                req: {
                  prompt: `Odysseus checks Ithaca step ${turnIndex}.`,
                  sessionId,
                  applicationAuthority:
                    scenario === "authority-upgrade" && turnIndex !== 1 ? undefined : "server",
                  signal: controller.signal,
                  turnId: `ithaca-${turnIndex}`,
                  workerStartupView: view,
                  // #4310: a fast session's speed through production assembly, the same on every turn.
                  ...(scenario === "fast-api" || scenario === "fast-subscription"
                    ? { outputSpeed: "fast" as const }
                    : {}),
                  workerSandbox: prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] }),
                  bridge: {
                    emit() {},
                    checkpointPermission() {},
                    async requestPermission() {
                      return { behavior: "allow" };
                    },
                  },
                },
                profile: {
                  id: "fixture",
                  label: "Fixture",
                  model: "claude-opus-5-5",
                  billing: "api",
                  requiredEnvKeys: [],
                  buildEnv: () => ({}),
                },
                turnEnvironment: environment,
                hostInference: {
                  proxyDir: transport.relay.dir,
                  placeholders: { ANTHROPIC_API_KEY: INFERENCE_PLACEHOLDER },
                },
                abortController: controller,
                allowedTools: ["Read"],
                confirmPatterns: [],
                turnLock,
                log(level, message) {
                  console.error(level, message);
                },
              });
      } catch (error) {
        view.cleanup();
        turnLock.close();
        if (
          scenario !== "authority-upgrade" ||
          turnIndex !== 1 ||
          !(error instanceof SessionRosterIncompatibleError)
        )
          throw error;
        capture.qualification ??= {};
        capture.qualification.authorityRefusal = {
          errorClass: error.errorClass,
          message: error.message,
          before: requestsBeforeAssembly,
          after: capture.exchanges.length,
        };
        continue;
      }
      delete turn.options.spawnClaudeCodeProcess;
      turn.options.env!.ANTHROPIC_UNIX_SOCKET = transport.relay.socketPath;
      (turn.options.settings as any).env.ANTHROPIC_UNIX_SOCKET = transport.relay.socketPath;
      // Route only the transport socket into this direct-runtime probe. Never
      // override production tool-search selection for gateway or removal cases.
      const contextFile = sessionPromptContextLocation(
        process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME!, ".claude"),
        brain,
        sessionId ?? turn.options.sessionId!,
      );
      const hostSnapshotPresent = existsSync(join(contextFile.dir, contextFile.name));
      const savedContext = hostSnapshotPresent
        ? JSON.parse(readFileSync(join(contextFile.dir, contextFile.name), "utf8"))
        : {};
      const initialized = savedContext.claudeRequestShapeInitialized === true;
      capture.qualification ??= {};
      capture.qualification.watchdogMs = watchdogMs(45_000);
      ((capture.qualification.hostSnapshotPresentByTurn ??= []) as boolean[]).push(
        hostSnapshotPresent,
      );
      if (legacy && turnIndex > 0)
        capture.qualification.legacyOriginalSetting =
          savedContext.claudeRequestShape.toolSearch === null ? "unknown" : "known";
      capture.qualification.projectToolSearch = JSON.parse(
        readFileSync(join(brain, ".claude/settings.json"), "utf8"),
      ).env.ENABLE_TOOL_SEARCH;
      if (legacy && turnIndex === 0)
        capture.qualification.baseline = { source: baseline.source, initialized };
      if (legacy)
        turn.options.mcpServers = {
          ...turn.options.mcpServers,
          brain: {
            command: process.execPath,
            args: [resolve(import.meta.dir, "request-shape-mcp.ts"), marker],
          },
        };
      if (scenario === "discovery") {
        // This probe owns only runtime/relay qualification. Replace the lowest
        // worker launch with a real stdio process in the probe's offline namespace;
        // brain-tool-forwarder-runtime.test.ts owns the real worker boundary.
        const launch = spyOn(workerApi, "launchAgentWorkerAsync").mockImplementation(async (input) => {
          const child = spawn(
            process.execPath,
            [resolve(import.meta.dir, "request-shape-mcp.ts"), marker, mcpReady!, counter],
            {
              cwd: brain,
              env: environment,
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          const exited = new Promise<number>((resolveExit, reject) => {
            child.once("error", reject);
            child.once("exit", (code) => resolveExit(code ?? 1));
          });
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            exited,
            kill: () => {
              child.kill("SIGKILL");
            },
            async released() {
              await input.startupView?.cleanup();
            },
          } as never;
        });
        (turn as ReturnType<typeof createClaudeSdkTurn>).startBrainTools!();
        // start() enters its asynchronous launch after this synchronous probe setup.
        await Promise.resolve();
        await Promise.resolve();
        launch.mockRestore();
      }
      capture.qualification.mcpStartup = legacy
        ? "frozen blocking baseline"
        : "project .mcp.json, production non-blocking";
      if (scenario.startsWith("fast-")) {
        // Runtime-condition qualification only: production assembly set the
        // product scenarios' speed above; these emulate refusals it cannot reach.
        if (scenario === "fast-disabled" || scenario === "fast-thirdparty")
          turn.options.settings = { ...(turn.options.settings as object), fastMode: true };
        if (scenario === "fast-disabled") {
          turn.options.env!.CLAUDE_CODE_DISABLE_FAST_MODE = "1";
          (turn.options.settings as any).env.CLAUDE_CODE_DISABLE_FAST_MODE = "1";
        }
        if (scenario === "fast-thirdparty") {
          const cloud = {
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_ACCESS_KEY_ID: "offline-odysseus",
            AWS_SECRET_ACCESS_KEY: "offline-odysseus",
            AWS_REGION: "us-east-1",
          };
          Object.assign(turn.options.env!, cloud);
          Object.assign((turn.options.settings as any).env, cloud);
        }
        if (scenario === "fast-subscription") {
          turn.options.env!.ANTHROPIC_API_KEY = "";
          turn.options.env!.CLAUDE_CODE_OAUTH_TOKEN = INFERENCE_PLACEHOLDER;
          (turn.options.settings as any).env.ANTHROPIC_API_KEY = "";
          (turn.options.settings as any).env.CLAUDE_CODE_OAUTH_TOKEN = INFERENCE_PLACEHOLDER;
        }
      }
      // #4894 round 5 F4 control: without the host pin the runtime resolves the
      // project's own "false", so the pin is what wins in "project-off".
      if (scenario === "project-off-unpinned") {
        delete turn.options.env!.ENABLE_TOOL_SEARCH;
        delete (turn.options.settings as any).env.ENABLE_TOOL_SEARCH;
      }
      turn.options.stderr = (text) => console.error(text);
      capture.appends.push(turn.options.systemPrompt);
      capture.budgets!.push({
        disallowed: turn.options.disallowedTools,
        allowed: turn.options.allowedTools,
        env: turn.options.env?.ENABLE_TOOL_SEARCH,
        settings: (turn.options.settings as any)?.env?.ENABLE_TOOL_SEARCH,
        inheritedRequested: environment.ENABLE_TOOL_SEARCH,
        flagSettings: turn.options.settings,
        mcp: Object.keys(turn.options.mcpServers ?? {}),
        requestedFast: (turn.options.settings as any)?.fastMode,
      });
      const timer = setTimeout(() => controller.abort(), watchdogMs(45_000));
      try {
        let success = false;
        let runtime: ReturnType<typeof query>;
        let gateTerminal: TurnTerminal | undefined;
        let prompt = turn.prompt;
        if (
          scenario === "managed-gateway" ||
          scenario === "discovery" ||
          scenario.startsWith("project-off")
        ) {
          gateTerminal = new TurnTerminal({
            frames: new TurnFrames(
              {
                emit() {},
                async requestPermission() {
                  return {
                    behavior: "deny",
                    message: "Qualification cannot approve permission prompts.",
                  };
                },
              },
              null,
            ),
            hostSignal: new AbortController().signal,
            abortController: controller,
            startedAt: Date.now(),
            pendingFailure: () => null,
          });
          const terminal = gateTerminal;
          prompt = gatedPrompt(turn.prompt, async () => {
            const cli = runtime;
            const check = promptGateCheck({
              queryHandle: Promise.resolve(cli),
              initialize: (value) => value.initializationResult(),
              sdkTurn: turn as ReturnType<typeof createClaudeSdkTurn>,
              relay: undefined,
              terminal,
              runtimeRequirements: [],
              phase: "qualification",
              abortController: controller,
              profileId: "fixture",
              log() {},
              reportActivity() {},
              reportRuntime() {},
            });
            const settings = await (cli as any).getSettings();
            capture.qualification!.effectiveToolSearch = settings.effective?.env?.ENABLE_TOOL_SEARCH;
            capture.qualification!.effectiveDisabledMcpjsonServers =
              settings.effective?.disabledMcpjsonServers;
            const allowed = await check();
            capture.qualification!.promptReleased = allowed;
            capture.qualification!.refusal = terminal.refused;
            return allowed;
          });
        }
        runtime = query({ prompt, options: turn.options });
        for await (const message of runtime) {
          if (message.type === "system" && message.subtype === "init") {
            (capture.rosters ??= []).push(
              JSON.stringify({
                version: message.claude_code_version,
                state: message.fast_mode_state,
                reason: message.fast_mode_disabled_reason,
              }),
            );
            if (scenario === "fast-thirdparty") controller.abort();
          }
          if (message.type === "result") {
            if (message.subtype !== "success") throw new Error(JSON.stringify(message));
            sessionId = message.session_id;
            success = true;
          }
        }
        // The project-off pair records a withheld prompt for the test to judge.
        if ((scenario === "managed-gateway" || scenario.startsWith("project-off")) && gateTerminal?.withheld)
          continue;
        if (!success || !sessionId) throw new Error("Missing successful SDK result");
        capture.sessions.push(sessionId);
      } catch (error) {
        if (
          (scenario === "managed-gateway" || scenario.startsWith("project-off")) &&
          controller.signal.aborted &&
          capture.qualification?.promptReleased === false
        ) {
          /* Expected gate refusal, before any model request. */
        } else if (
          scenario !== "fast-thirdparty" ||
          !controller.signal.aborted ||
          !capture.rosters?.length
        )
          throw error;
      } finally {
        clearTimeout(timer);
        await turn.finishWorker();
        if (scenario === "discovery")
          ((capture.qualification!.brainProcessStarts ??= []) as number[]).push(
            readFileSync(counter, "utf8").trim().split("\n").length,
          );
        view.cleanup();
        turnLock.close();
      }
    }
    return capture;
  } finally {
    transport.close();
  }
}

// #4310 (ruling 2026-11-27): a direct fast turn runs under the runtime's own
// first-party provider policy, pinned by assembly in managedSettings. These
// need a runner without an admin managed tier (a private /etc here). Pinned
// route scenarios release the prompt whatever the gate says, so they prove
// the RUNTIME refuses the route; the unpinned controls show the same route
// reaches the fake upstream without the pin.
//
// The CLI takes its transport socket from its process environment, not from
// a settings `env` block, so the socket pair injects it after assembly (which
// names an inherited socket itself): pinned, the runtime refuses it; unpinned,
// the same socket reaches the fake upstream.
async function runDirectFastScenario(scenario: string): Promise<HistoryCapture> {
  const brain = fixtureBrain(scratch, scenario),
    home = join(scratch, `home-${scenario}`);
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(brain, ".claude"), { recursive: true });
  const qualification: Record<string, unknown> = { watchdogMs: watchdogMs(45_000) };
  const capture: HistoryCapture = {
    sessions: [],
    exchanges: [],
    appends: [],
    budgets: [],
    calls: [],
    qualification,
  };
  const transport = createScenarioTransport(capture);
  try {
    // The relay serves plain HTTP on its socket, as production's relayed turns use it.
    const socketRoute = {
      ANTHROPIC_UNIX_SOCKET: transport.relay.socketPath,
      ANTHROPIC_BASE_URL: "http://localhost",
    };
    const projectEnv = scenario.startsWith("fast-direct-gateway")
      ? { ANTHROPIC_BASE_URL: transport.model.url.origin }
      : scenario === "fast-direct-socket-project"
        ? socketRoute
        : {};
    // The unpinned gateway control carries the pin in project settings only:
    // the gate must refuse it, and the runtime still serves the route.
    writeFileSync(
      join(brain, ".claude/settings.json"),
      JSON.stringify({
        env: projectEnv,
        ...(scenario === "fast-direct-gateway-unpinned"
          ? { allowedProviders: ["anthropic"] }
          : {}),
      }),
    );
    transport.setTurn(0, []);
    const controller = new AbortController();
    const view = createFixtureWorkerStartupView(brain);
    const turnLock = createTurnLockBinding({
      turn: { pendingReleases: new Map(), ended: false },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log() {},
    });
    const environment: Record<string, string> = {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ANTHROPIC_API_KEY: "offline-odysseus",
      ...(scenario === "fast-direct-socket-env" ? socketRoute : {}),
    };
    let turn: ReturnType<typeof createClaudeSdkTurn>;
    try {
      turn = createClaudeSdkTurn({
        backend: { brainPath: brain },
        req: {
          prompt: "Odysseus checks Ithaca fast.",
          applicationAuthority: "server",
          signal: controller.signal,
          turnId: `${scenario}-0`,
          workerStartupView: view,
          outputSpeed: "fast",
          workerSandbox: prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] }),
          bridge: {
            emit() {},
            checkpointPermission() {},
            async requestPermission() {
              return { behavior: "allow" };
            },
          },
        },
        profile: {
          id: "fixture",
          label: "Fixture",
          model: "claude-opus-5-5",
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({}),
        },
        turnEnvironment: environment,
        abortController: controller,
        allowedTools: ["Read"],
        confirmPatterns: [],
        turnLock,
        log() {},
      });
    } catch (error) {
      qualification.assemblyRefusal = {
        errorClass: (error as { errorClass?: unknown }).errorClass,
        message: error instanceof Error ? error.message : String(error),
      };
      view.cleanup();
      turnLock.close();
      return capture;
    }
    delete turn.options.spawnClaudeCodeProcess;
    if (scenario.endsWith("-unpinned")) delete turn.options.managedSettings;
    if (scenario === "fast-direct-socket-injected" || scenario === "fast-direct-socket-unpinned")
      Object.assign(turn.options.env!, socketRoute);
    qualification.managedSettings = turn.options.managedSettings ?? null;
    turn.options.stderr = (text) => console.error(text);
    const release = scenario !== "fast-direct-policy";
    // A released scenario records the gate's verdict without letting it stop
    // the runtime: a withheld prompt aborts the terminal's controller, so the
    // terminal gets its own there, and only the runtime's policy can refuse.
    const terminal = new TurnTerminal({
      frames: new TurnFrames(
        {
          emit() {},
          async requestPermission() {
            return {
              behavior: "deny",
              message: "Qualification cannot approve permission prompts.",
            };
          },
        },
        null,
      ),
      hostSignal: new AbortController().signal,
      abortController: release ? new AbortController() : controller,
      startedAt: Date.now(),
      pendingFailure: () => null,
    });
    let runtime!: ReturnType<typeof query>;
    const prompt = gatedPrompt(turn.prompt, async () => {
      const check = promptGateCheck({
        queryHandle: Promise.resolve(runtime),
        initialize: (value) => value.initializationResult(),
        sdkTurn: turn,
        relay: undefined,
        terminal,
        runtimeRequirements: [],
        phase: "qualification",
        abortController: new AbortController(),
        profileId: "fixture",
        log() {},
        reportActivity() {},
        reportRuntime() {},
      });
      try {
        const settings = await (
          runtime as unknown as {
            getSettings(): Promise<{
              effective?: { allowedProviders?: unknown };
              sources?: Array<{ source?: unknown; settings?: Record<string, unknown> }>;
            }>;
          }
        ).getSettings();
        qualification.effectiveAllowedProviders = settings?.effective?.allowedProviders ?? null;
        qualification.settingsSources = (settings?.sources ?? []).map((entry) => ({
          source: entry.source,
          keys: Object.keys(entry.settings ?? {}).sort(),
          allowedProviders: entry.settings?.allowedProviders ?? null,
        }));
      } catch (error) {
        qualification.settingsError = String(error);
      }
      try {
        qualification.gateAllowed = await check();
      } catch (error) {
        qualification.gateError = String(error);
      }
      qualification.gateRefusal = terminal.refused;
      // The policy scenario has no upstream to reach; route scenarios release
      // regardless, so only the runtime's own policy can stop the request.
      if (!release) controller.abort();
      return release;
    });
    const timer = setTimeout(() => controller.abort(), watchdogMs(45_000));
    const results: unknown[] = [];
    try {
      runtime = query({ prompt, options: turn.options });
      for await (const message of runtime) {
        if (message.type === "system" && message.subtype === "init")
          qualification.init = {
            state: message.fast_mode_state,
            reason: message.fast_mode_disabled_reason,
          };
        if (message.type === "result")
          results.push({
            subtype: message.subtype,
            startup_failure_reason:
              (message as { startup_failure_reason?: unknown }).startup_failure_reason ?? null,
          });
      }
    } catch (error) {
      qualification.streamError =
        error instanceof Error ? error.message.slice(0, 500) : String(error);
    } finally {
      clearTimeout(timer);
      qualification.results = results;
      await turn.finishWorker().catch(() => {});
      view.cleanup();
      turnLock.close();
    }
    return capture;
  } finally {
    transport.close();
  }
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let failure: unknown;
  const worker = async () => {
    while (failure === undefined) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        await run(items[index]!);
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  if (failure !== undefined) throw failure;
}

const STANDARD_SCENARIOS = [
  "legacy",
  "legacy-no-snapshot",
  "legacy-inherited",
  "gateway",
  "project-off",
  "project-off-unpinned",
  "authority-upgrade",
  "removed",
  "builtins",
  "fast-api",
  "fast-subscription",
  "fast-disabled",
  "fast-thirdparty",
] as const;

const DIRECT_FAST_SCENARIOS = [
  "fast-direct-policy",
  "fast-direct-socket-env",
  "fast-direct-socket-project",
  "fast-direct-gateway",
  "fast-direct-socket-injected",
  "fast-direct-socket-unpinned",
  "fast-direct-gateway-unpinned",
] as const;

const restore = replaceNativeStartupAcquisitionForFixture();
try {
  const captures: Captures = {};
  if (process.env.REQUEST_SHAPE_MANAGED_GATEWAY) {
    captures["managed-gateway"] = await runStandardScenario("managed-gateway");
  } else {
    // Run discovery solo first because it spies on workerApi.launchAgentWorkerAsync.
    const results = new Map<string, HistoryCapture>();
    results.set("discovery", await runStandardScenario("discovery"));
    const tasks: Array<{ scenario: string; run: () => Promise<HistoryCapture> }> = [
      ...STANDARD_SCENARIOS.map((scenario) => ({
        scenario,
        run: () => runStandardScenario(scenario),
      })),
      ...DIRECT_FAST_SCENARIOS.map((scenario) => ({
        scenario,
        run: () => runDirectFastScenario(scenario),
      })),
    ];
    const concurrency = Math.min(6, Math.max(2, availableParallelism()));
    await runPool(tasks, concurrency, async ({ scenario, run }) => {
      results.set(scenario, await run());
    });
    for (const scenario of ["discovery", ...STANDARD_SCENARIOS, ...DIRECT_FAST_SCENARIOS]) {
      captures[scenario] = results.get(scenario)!;
    }
  }
  writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
} finally {
  restore();
}
