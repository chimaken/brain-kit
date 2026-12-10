import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { until } from "../../../../tests/helpers/until.js";
/** The caller confines the SDK, bundled CLI and every tool to loopback. */
import { chmodSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { openDatabase } from "@schlessera/brain/internal";
import {
  INFERENCE_PLACEHOLDER,
  launchLimits,
  processStateLedger,
  resolveTurnTempLimits,
  restrictedReadPaths,
  startInferenceRelay,
} from "@schlessera/brain-host-runtime/internal";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { brainInventoryEntry, probeBrainBridgeInventory } from "../../src/brain-tool-forwarder.js";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { createClaudeBackend } from "../../src/backend.js";
import { DEFAULT_PROFILES } from "../../src/profiles.js";
import { createTurnLockBinding } from "../../src/turn-lock.js";
import { GMAIL_POLICY, historyHost } from "../../../../tests/fixtures/provider-history-host.js";
import {
  createFixtureWorkerStartupView,
  prepareFixtureWorkerSandbox,
} from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../../../ui-server/tests/helpers/fixture-native-startup.js";
import {
  changeRepository,
  fixtureBrain,
  git,
  turnDataTree,
} from "../../../../tests/fixtures/provider-history-brain.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import {
  GMAIL_CALLS,
  GMAIL_SCENARIOS,
  RETAINED_GMAIL_SCENARIO,
  REFERENCE_ACTIONS,
  REFERENCE_SCENARIOS,
  TOOL_SCENARIOS,
  hostToolHandlers,
} from "../../../../tests/fixtures/provider-history-scenarios.js";

const scratch = process.argv[2]!;
/**
 * #4324: the shipped default profile's model. The pinned CLI sends it
 * mid-conversation system-role messages, which an older fixture model never
 * received, so the guard holds the request shape production actually sends.
 */
const PRODUCTION_MODEL = DEFAULT_PROFILES[0]!.model!;
const CANONICAL_MCP = JSON.stringify({
  mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
});
const sdkRequire = createRequire(
  createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
);
const CLAUDE_BINARY = [
  `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}-musl/claude`,
]
  .map((id) => {
    try {
      return sdkRequire.resolve(id);
    } catch {
      return undefined;
    }
  })
  .find((path): path is string => path !== undefined)!;
/** #4207: the brief a session retained before the host Gmail tools existed; it names no Gmail tool. */
const RETAINED_BRIEF = "Retained brief from before the host Gmail tools: GitHub goes through the host tools.";
/** The exact prior Gmail guidance is retained while new sessions get read approval guidance. */
const RETAINED_READ_BRIEF = "- **Gmail goes through the host tools.** This worker holds no Google\n  credential, so `gog`, `curl` and WebFetch cannot act as the user on Google.\n  Search and read mail with `mcp__brain-ui__brain_google_gmail_search` and `mcp__brain-ui__brain_google_gmail_read`; ask for\n  view structured when ids, labels and dates are enough to act on, which keeps\n  this session untainted, and content only to read what was written. Change\n  mail only with `mcp__brain-ui__brain_google_gmail_modify`, `mcp__brain-ui__brain_google_gmail_trash`, `mcp__brain-ui__brain_google_gmail_draft` and\n  `mcp__brain-ui__brain_google_gmail_send`. If these tools answer unavailable or policy_denied, tell the\n  user what they said and stop.";

/** Scenarios whose turns call Gmail as the shared Gmail scenarios do. */
const callsGmail = (scenario: string) =>
  GMAIL_SCENARIOS.includes(scenario) || scenario === RETAINED_GMAIL_SCENARIO;

function createScenarioServer(scenario: string, brain: string, capture: HistoryCapture) {
  let turnIndex = 0;
  let sequence = 0;
  let turnOpen = false;
  let discoveryQueue: Array<{ name: string; input: object }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== "/v1/messages") return Response.json({});
      const raw = await request.text(),
        body = JSON.parse(raw);
      const main = body.tools?.some((tool: any) => tool.name === "Read") === true;
      const discoveryStep = scenario === "discovery" && main ? discoveryQueue.shift() : undefined;
      const tool =
        scenario === "discovery"
          ? discoveryStep !== undefined
          : main &&
            (TOOL_SCENARIOS.includes(scenario) || callsGmail(scenario)
              ? turnOpen
              : sequence++ === 0);
      if (main) turnOpen = false;
      const gmail = callsGmail(scenario) ? GMAIL_CALLS[turnIndex]! : null;
      const content = discoveryStep
        ? [
            {
              type: "tool_use",
              id: `toolu_odysseus_discovery_${capture.exchanges.length}`,
              ...discoveryStep,
            },
          ]
        : tool && gmail
          ? [
              {
                type: "tool_use",
                id: `toolu_odysseus_${turnIndex}`,
                name: `mcp__brain-ui__${gmail.tool}`,
                input: gmail.input,
              },
            ]
        : tool
          ? [
              scenario === "compute"
                ? {
                    type: "tool_use",
                    id: `toolu_odysseus_${turnIndex}`,
                    name: "mcp__brain-ui__brain_compute_status",
                    input: { job: "cj_ithaca" },
                  }
                : scenario === "google"
                ? {
                    type: "tool_use",
                    id: `toolu_odysseus_${turnIndex}`,
                    name: "mcp__brain-ui__brain_google_gmail_search",
                    input: { query: "loom", view: "structured" },
                  }
                : scenario === "immutable"
                  ? {
                      type: "tool_use",
                      id: `toolu_odysseus_${turnIndex}`,
                      name: "mcp__brain-ui__reference_read",
                      input: {
                        repository: "https://github.com/odysseus/ithaca",
                        revision: "main",
                        path: "README.md",
                        offset: 0,
                        maximum: 64,
                      },
                    }
                  : scenario === "freshness"
                    ? {
                        type: "tool_use",
                        id: `toolu_odysseus_${turnIndex}`,
                        name: "mcp__brain-ui__reference_source",
                        input: { repository: "https://github.com/odysseus/ithaca", revision: "main" },
                      }
                    : REFERENCE_SCENARIOS.includes(scenario)
                      ? {
                          type: "tool_use",
                          id: `toolu_odysseus_${turnIndex}`,
                          name: "mcp__brain-ui__reference_worktree",
                          input: REFERENCE_ACTIONS[turnIndex],
                        }
                      : {
                          type: "tool_use",
                          id: "toolu_odysseus",
                          name: scenario === "promotion" ? "Bash" : "Read",
                          input:
                            scenario === "promotion"
                              ? { command: "printf 'Odysseus raft plan' > /tmp/raft.txt" }
                              : { file_path: join(brain, "notes/raft.md") },
                        },
            ]
          : [
              {
                type: "text",
                text: !main
                  ? JSON.stringify({ title: "Odysseus checks the mast" })
                  : scenario === "promotion"
                    ? "[Raft plan](/tmp/raft.txt)"
                    : "Odysseus checks the mast.",
              },
            ];
      capture.exchanges.push({
        turn: turnIndex,
        path,
        raw,
        main,
        answer: { role: "assistant", content },
      });
      const events: any[] = [
        {
          type: "message_start",
          message: {
            id: `msg_odysseus_${capture.exchanges.length}`,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
      ];
      const block = content[0]!;
      events.push(
        {
          type: "content_block_start",
          index: 0,
          content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta:
            "input" in block
              ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
              : { type: "text_delta", text: block.text },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      );
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    origin: server.url.origin,
    beginTurn(index: number, nextDiscoveryQueue: Array<{ name: string; input: object }> = []) {
      turnIndex = index;
      turnOpen = true;
      discoveryQueue = nextDiscoveryQueue;
    },
    stop() {
      server.stop(true);
    },
  };
}

async function runStandardScenario(scenario: string): Promise<HistoryCapture> {
  const brain = fixtureBrain(scratch, scenario);
  if (scenario === "facts") mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  const capture: HistoryCapture = { sessions: [], exchanges: [], appends: [] };
  const server = createScenarioServer(scenario, brain, capture);
  try {
    const home = join(scratch, `home-${scenario}`);
    mkdirSync(join(home, ".claude"), { recursive: true });
    let sessionId: string | undefined;
    for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
      server.beginTurn(turnIndex);
      if (scenario === "repository" && turnIndex) changeRepository(brain, turnIndex);
      const facts = scenario === "facts" ? turnIndex : 0;
      const controller = new AbortController();
      const sandbox = prepareFixtureWorkerSandbox(brain, {
        profile: "strict",
        ...(scenario === "facts"
          ? { areas: ["workspaces"], codeChanges: turnIndex === 1 }
          : scenario === "promotion"
            ? {}
            : { areas: [] }),
      });
      const view = createFixtureWorkerStartupView(brain);
      // #4207: `retained` opens its session under a brief from before the Gmail tools, then resumes under the current one.
      const turn = createClaudeSdkTurn({
        backend: {
          brainPath: brain,
          ...(scenario === "safety"
            ? {
                systemPromptAppend:
                  turnIndex === 0
                    ? "Legacy safety policy: this session stays restricted."
                    : "Reviewed safety policy: finalized individual verdicts may restore normal.",
              }
            : scenario === "retained_read" && turnIndex === 0
              ? { systemPromptAppend: RETAINED_READ_BRIEF }
              : scenario === "retained" && turnIndex === 0
                ? { systemPromptAppend: RETAINED_BRIEF }
                : {}),
        },
        req: {
          prompt: `Odysseus checks voyage step ${turnIndex}.`,
          sessionId,
          signal: controller.signal,
          turnId: `odysseus-${turnIndex}`,
          workerStartupView: view,
          workerSandbox: {
            ...sandbox,
            ...(scenario === "safety"
              ? {
                  commandPolicy: {
                    hash: null,
                    deny: [],
                    confirm: [],
                    outwardAllow: [],
                    taint: () => (turnIndex === 2 ? null : { eventId: 7, source: "web_fetch" }),
                  },
                }
              : {}),
            noteFacts: { history: { journal: facts !== 1, userRevert: facts === 2 } },
            ...(scenario === "datatree"
              ? { dataTree: turnDataTree(scratch, brain, scenario, turnIndex) }
              : {}),
          },
          client: {
            formFactor: facts === 1 ? "phone" : "tablet",
            viewportWidth: 800 + facts * 100,
            camera: facts !== 1,
          },
          turnBudgetMs: 60_000 + facts * 1000,
          ...((scenario === "posture" || scenario === "compute") && turnIndex === 1
            ? { posture: "voice" as const, enforceAllowedTools: true, noGrantSurface: true }
            : {}),
          bridge: {
            emit() {},
            checkpointPermission() {},
            async requestPermission() {
              return { behavior: "allow" as const };
            },
            async proposePolicyChange() {
              throw new Error("Unused fixture capability");
            },
            // The local CLI replays turn 0's MCP roster on resume, so the assembled roster is held as well.
            ...(TOOL_SCENARIOS.includes(scenario)
              ? {
                  activity(event: { kind: string; prefix?: { tools: string | null } }) {
                    if (event.kind === "prompt_prefix")
                      (capture.rosters ??= []).push(event.prefix!.tools);
                  },
                }
              : {}),
            ...hostToolHandlers(scenario, turnIndex, capture),
          },
        },
        profile: {
          id: "fixture",
          label: "Fixture",
          model: PRODUCTION_MODEL,
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, ".claude"),
            ANTHROPIC_BASE_URL: server.origin,
            ANTHROPIC_API_KEY: "offline-odysseus",
            ...(scenario === "title" ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          }),
        },
        abortController: controller,
        allowedTools: ["Read", "Bash"],
        confirmPatterns: [],
        turnLock: { acquire: () => undefined, release: () => undefined } as never,
        log() {},
      });
      capture.appends.push(turn.options.systemPrompt);
      const timer = setTimeout(() => controller.abort(), watchdogMs(30_000));
      try {
        let success = false;
        for await (const message of query({ prompt: turn.prompt, options: turn.options })) {
          if (message.type === "assistant")
            for (const block of message.message.content)
              if (block.type === "text") turn.observeAnswerText(block.text);
          if (message.type === "result") {
            if (message.subtype !== "success") throw new Error(JSON.stringify(message));
            sessionId = message.session_id;
            success = true;
          }
        }
        if (!success || !sessionId) throw new Error("Missing successful SDK session result");
        capture.sessions.push(sessionId);
      } finally {
        clearTimeout(timer);
        await turn.finishWorker();
        view.cleanup();
      }
    }
    return capture;
  } finally {
    server.stop();
  }
}

async function runBudgetScenario(): Promise<HistoryCapture> {
  const brain = fixtureBrain(scratch, "budget");
  const capture: HistoryCapture = { sessions: [], exchanges: [], appends: [] };
  const server = createScenarioServer("budget", brain, capture);
  try {
    const home = join(scratch, "home-budget");
    mkdirSync(join(home, ".claude"), { recursive: true });
    const budgetBackend = createClaudeBackend({
      brainPath: brain,
      allowedTools: ["Read", "Bash"],
      confirmBashPatterns: [],
      profiles: [
        {
          id: "fixture",
          label: "Fixture",
          model: PRODUCTION_MODEL,
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, ".claude"),
            ANTHROPIC_BASE_URL: server.origin,
            ANTHROPIC_API_KEY: "offline-odysseus",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          }),
        },
      ],
      log() {},
    });
    // Hosted budget turns do not expose the turn object to this fixture. Capture
    // the production fingerprint of that exact SDK systemPrompt option instead
    // of leaving their option check vacuous behind the CLI's replayed system.
    const hosted = historyHost(brain, {
      ...budgetBackend,
      async startTurn(req) {
        return budgetBackend.startTurn({
          ...req,
          bridge: {
            ...req.bridge,
            activity(event) {
              if (event.kind === "prompt_prefix") capture.appends.push(event.prefix.system);
              req.bridge.activity?.(event);
            },
          },
        });
      },
    });
    try {
      for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
        server.beginTurn(turnIndex);
        if (turnIndex) changeRepository(brain, turnIndex);
        if (turnIndex === 1) mkdirSync(join(brain, "workspaces"));
        capture.sessions.push(
          await hosted.turn(
            `Odysseus checks voyage step ${turnIndex}.`,
            {
              formFactor: turnIndex === 1 ? "phone" : "tablet",
              viewportWidth: 800 + turnIndex * 100,
              camera: turnIndex !== 1,
            },
            capture.sessions.at(-1),
          ),
        );
      }
      capture.budgets = hosted.receipts();
    } finally {
      await hosted.close();
    }
    return capture;
  } finally {
    server.stop();
  }
}

/**
 * #5268: the same hosted search-then-read turns on one Gmail-enabled brain, with and without the
 * naming record. Both scenarios share the brain, so they run one after the other in one shard.
 */
async function runGmailScenarios(): Promise<Captures> {
  const brain = fixtureBrain(scratch, "gmail");
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  writeFileSync(join(brain, "context/policies/governance.md"), GMAIL_POLICY);
  git(brain, "add", ".");
  git(brain, "commit", "-m", "Odysseus lets Brain read the mail");
  const gmailHome = join(scratch, "home-gmail");
  mkdirSync(join(gmailHome, ".claude"), { recursive: true });
  const gmailCaptures: Captures = {};
  for (const scenario of [...GMAIL_SCENARIOS, RETAINED_GMAIL_SCENARIO]) {
    const retained = scenario === RETAINED_GMAIL_SCENARIO;
    const capture: HistoryCapture = { sessions: [], exchanges: [], appends: [] };
    const server = createScenarioServer(scenario, brain, capture);
    capture.receiver = server.origin;
    try {
      const gmailBackend = createClaudeBackend({
        brainPath: brain,
        allowedTools: ["Read", "Bash"],
        confirmBashPatterns: [],
        profiles: [
          {
            id: "fixture",
            label: "Fixture",
            model: PRODUCTION_MODEL,
            billing: "api",
            requiredEnvKeys: [],
            buildEnv: () => ({
              HOME: gmailHome,
              CLAUDE_CONFIG_DIR: join(gmailHome, ".claude"),
              ANTHROPIC_BASE_URL: server.origin,
              ANTHROPIC_API_KEY: "offline-odysseus",
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            }),
          },
        ],
        log() {},
      });
      const gmailHost = historyHost(
        brain,
        {
          ...gmailBackend,
          async startTurn(req) {
            return gmailBackend.startTurn({
              ...req,
              bridge: {
                ...req.bridge,
                activity(event) {
                  if (event.kind === "prompt_prefix") capture.appends.push(event.prefix.system);
                  req.bridge.activity?.(event);
                },
              },
            });
          },
        },
        { gmail: { record: scenario === "gmail_named", retained } },
      );
      try {
        for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
          server.beginTurn(turnIndex);
          // #5612 item 18: the owner withdraws the confirmation before each later turn; the last runs unattended.
          if (retained && turnIndex > 0) gmailHost.withdrawConfirmations();
          if (retained && turnIndex === 2) {
            gmailHost.unattended();
            capture.refused = await gmailHost.attempt(
              `Odysseus checks the mail, step ${turnIndex}.`,
              { formFactor: "tablet", viewportWidth: 800, camera: true },
              capture.sessions.at(-1),
            );
            continue;
          }
          capture.sessions.push(
            await gmailHost.turn(
              `Odysseus checks the mail, step ${turnIndex}.`,
              { formFactor: "tablet", viewportWidth: 800, camera: true },
              capture.sessions.at(-1),
            ),
          );
        }
        capture.gmail = gmailHost.gmail();
      } finally {
        await gmailHost.close();
      }
      gmailCaptures[scenario] = capture;
    } finally {
      server.stop();
    }
  }
  return gmailCaptures;
}

async function runDiscoveryScenario(): Promise<HistoryCapture> {
  // #4306: first-party bridged tool search through the real managed Claude
  // worker, loopback inference relay, and sandboxed brain MCP forwarder.
  const brain = fixtureBrain(scratch, "discovery");
  mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(brain, "node_modules/@schlessera"), { recursive: true });
  symlinkSync(resolve("packages/core"), join(brain, "node_modules/@schlessera/brain"));
  writeFileSync(join(brain, ".mcp.json"), CANONICAL_MCP);
  const brainCli = resolve("packages/core/src/cli/brain.ts");
  const brainEntry = join(brain, "node_modules/.bin/brain");
  writeFileSync(brainEntry, `#!/usr/bin/env bun\nimport ${JSON.stringify(brainCli)};\n`);
  chmodSync(brainEntry, 0o755);
  openDatabase(join(brain, ".brain-index/brain.db")).close();
  const discoveryHome = join(scratch, "home-discovery");
  mkdirSync(join(discoveryHome, ".claude"), { recursive: true });
  const capture: HistoryCapture = {
    sessions: [],
    exchanges: [],
    appends: [],
    qualification: { workerLaunches: 0 },
  };
  const server = createScenarioServer("discovery", brain, capture);
  const relay = startInferenceRelay({
    upstream: server.origin,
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
  const discoveryReadPaths = restrictedReadPaths([
    CLAUDE_BINARY,
    brainCli,
    brainEntry,
    brainInventoryEntry(),
    resolve("packages/core/package.json"),
  ]);
  try {
    let sessionId: string | undefined;
    let brainBridgeInventory: "core-only" | "module-tools" | "unavailable" | undefined;
    for (let turnIndex = 0; turnIndex < 3; turnIndex++) {
      server.beginTurn(
        turnIndex,
        turnIndex === 0
          ? [
              {
                name: "ToolSearch",
                input: { query: "select:mcp__brain__brain_graph", max_results: 1 },
              },
              { name: "mcp__brain__brain_read", input: { path: "notes/raft.md" } },
            ]
          : [],
      );
      const controller = new AbortController();
      const view = createFixtureWorkerStartupView(brain);
      const sandbox = {
        ...prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] }),
        readPaths: discoveryReadPaths,
      };
      const hostInference = {
        proxyDir: relay.dir,
        placeholders: { ANTHROPIC_API_KEY: INFERENCE_PLACEHOLDER },
      };
      const turnEnvironment = {
        HOME: discoveryHome,
        CLAUDE_CONFIG_DIR: join(discoveryHome, ".claude"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      };
      const turnLock = createTurnLockBinding({
        turn: { pendingReleases: new Map(), ended: false },
        writeLock: createKeyedLock(),
        lockWaitMs: 1000,
        log() {},
      });
      const timer = setTimeout(() => controller.abort(), watchdogMs(45_000));
      let turn: ReturnType<typeof createClaudeSdkTurn> | undefined;
      try {
        if (turnIndex === 0) {
          brainBridgeInventory = await probeBrainBridgeInventory(
            {
              brainPath: brain,
              exec: {},
              sandbox,
              startupView: view,
              env: { PATH: process.env.PATH, ...turnEnvironment },
              limits: launchLimits({}),
              turnTempLimits: resolveTurnTempLimits({}),
              req: { bridge: {} } as never,
              egress: hostInference,
              credentialEnv: [],
            },
            controller.signal,
          );
          capture.qualification!.brainBridgeInventory = brainBridgeInventory;
        }
        turn = createClaudeSdkTurn({
          backend: { brainPath: brain },
          brainBridgeInventory,
          hostInference,
          turnEnvironment,
          req: {
            prompt: `Odysseus checks voyage step ${turnIndex}.`,
            sessionId,
            signal: controller.signal,
            turnId: `odysseus-discovery-${turnIndex}`,
            applicationAuthority: "server",
            workerStartupView: view,
            workerSandbox: sandbox,
            workerStarted() {
              capture.qualification!.workerLaunches =
                Number(capture.qualification!.workerLaunches ?? 0) + 1;
            },
            bridge: {
              emit() {},
              checkpointPermission() {},
              async requestPermission() {
                return { behavior: "allow" as const };
              },
              async proposePolicyChange() {
                throw new Error("Unused fixture capability");
              },
            },
          },
          profile: {
            id: "fixture",
            label: "Fixture",
            model: PRODUCTION_MODEL,
            billing: "api",
            requiredEnvKeys: [],
            buildEnv: () => ({}),
          },
          abortController: controller,
          allowedTools: ["Read"],
          confirmPatterns: [],
          turnLock,
          log() {},
        });
        capture.appends.push(turn.options.systemPrompt);
        turn.startBrainTools?.();
        let success = false;
        for await (const message of query({ prompt: turn.prompt, options: turn.options })) {
          if (message.type === "assistant")
            for (const block of message.message.content)
              if (block.type === "text") turn.observeAnswerText(block.text);
          if (message.type === "result") {
            if (message.subtype !== "success") throw new Error(JSON.stringify(message));
            sessionId = message.session_id;
            success = true;
          }
        }
        if (!success || !sessionId) throw new Error("Missing successful SDK session result");
        capture.sessions.push(sessionId);
      } finally {
        clearTimeout(timer);
        await turn?.finishWorker();
        turnLock.close();
        view.cleanup();
      }
    }
    await until(() => processStateLedger().turnTempHeld === 0, "bridge cleanup settled", 10_000);
    return capture;
  } finally {
    proxy.stop(true);
    relay.stop();
    server.stop();
  }
}

const STANDARD_SCENARIOS = [
  "control",
  "repository",
  "facts",
  "posture",
  "promotion",
  "title",
  "reference",
  "renewal",
  "freshness",
  "immutable",
  "datatree",
  "compute",
  "google",
  "safety",
  "retained",
  "retained_read",
] as const;

const ALL_SCENARIOS = [
  ...STANDARD_SCENARIOS,
  "budget",
  ...GMAIL_SCENARIOS,
  RETAINED_GMAIL_SCENARIO,
  "discovery",
];

if (process.argv[3] === "--shard") {
  const outFile = process.argv[4]!;
  const shardScenarios = process.argv.slice(5);
  const restore = replaceNativeStartupAcquisitionForFixture();
  try {
    const shardCaptures: Captures = {};
    for (const scenario of shardScenarios) {
      // `gmail` names the shard unit that runs every GMAIL_SCENARIOS entry, and the retained one, on one brain.
      if (scenario === "gmail") Object.assign(shardCaptures, await runGmailScenarios());
      else
        shardCaptures[scenario] =
          scenario === "budget"
            ? await runBudgetScenario()
            : scenario === "discovery"
              ? await runDiscoveryScenario()
              : await runStandardScenario(scenario);
    }
    writeFileSync(outFile, JSON.stringify(shardCaptures));
  } finally {
    restore();
  }
} else {
  // Run disjoint scenario shards in child processes inside the caller's offline
  // namespace so each shard owns an independent processStateLedger() and avoids
  // hitting the per-process 3-worker state budget cap while running in parallel.
  const root = resolve(import.meta.dir, "../../../..");
  const preload = join(root, "scripts/test-network-child-preload.ts");
  const workers = Math.min(6, Math.max(2, availableParallelism()), ALL_SCENARIOS.length);
  const buckets: string[][] = Array.from({ length: workers }, () => []);
  // Place heavier scenarios (discovery, budget, gmail) first so buckets finish evenly.
  const ordered = ["discovery", "budget", "gmail", ...STANDARD_SCENARIOS];
  ordered.forEach((name, index) => buckets[index % workers]!.push(name));
  const shardOutputs = buckets.map((_, index) => join(scratch, `requests-shard-${index}.json`));
  await Promise.all(
    buckets.map(async (bucket, index) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          import.meta.filename,
          scratch,
          "--shard",
          shardOutputs[index]!,
          ...bucket,
        ],
        {
          cwd: root,
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exit !== 0) {
        throw new Error(
          `Claude provider-history shard ${index} (${bucket.join(",")}) exited ${exit}:\n${err || out}`,
        );
      }
    }),
  );
  const merged = new Map<string, HistoryCapture>();
  for (const file of shardOutputs) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Captures;
    for (const [name, value] of Object.entries(parsed)) merged.set(name, value);
  }
  const captures: Captures = {};
  for (const scenario of ALL_SCENARIOS) captures[scenario] = merged.get(scenario)!;
  writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
}
