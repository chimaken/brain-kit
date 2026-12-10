import { watchdogMs } from "../../../../scripts/test-deadlines.js";
/** Native Pi workers and Responses serialization, inside the caller's offline namespace. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { createPiBackend } from "../../src/backend.js";
import { prepareFixtureWorkerSandbox } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { startFixtureTurn } from "../../../../tests/fixtures/worker-input-fixture.js";
import {
  changeRepository,
  fixtureBrain,
  turnDataTree,
} from "../../../../tests/fixtures/provider-history-brain.js";
import { historyHost } from "../../../../tests/fixtures/provider-history-host.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import {
  REFERENCE_ACTIONS,
  REFERENCE_SCENARIOS,
  TOOL_SCENARIOS,
  hostToolHandlers,
} from "../../../../tests/fixtures/provider-history-scenarios.js";

const ALL_SCENARIOS = [
  "control",
  "repository",
  "facts",
  "promotion",
  "reference",
  "renewal",
  "freshness",
  "immutable",
  "datatree",
  "compute",
  "safety",
  "budget",
] as const;

const scratch = process.argv[2]!;
const shardMode = process.argv[3] === "--shard";

async function runShard(shardScenarios: readonly string[], outFile: string) {
  const captures: Captures = {};
  let capture: HistoryCapture;
  let turnIndex = 0,
    sequence = 0,
    turnOpen = false;
  let scenario = "",
    brain = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== "/v1/responses") throw new Error(`Unexpected Pi endpoint: ${path}`);
      const raw = await request.text();
      const tool = TOOL_SCENARIOS.includes(scenario) ? turnOpen : sequence === 0;
      sequence++;
      turnOpen = false;
      const id = `msg_odysseus_${sequence}`;
      const answer = tool
        ? {
            type: "function_call",
            id: "fc_odysseus",
            call_id: `call_odysseus_${turnIndex}`,
            name:
              scenario === "compute"
                ? "brain_compute_status"
                : scenario === "immutable"
                  ? "reference_read"
                  : scenario === "freshness"
                    ? "reference_source"
                    : REFERENCE_SCENARIOS.includes(scenario)
                      ? "reference_worktree"
                      : scenario === "promotion"
                        ? "bash"
                        : "read_file",
            status: "completed",
            arguments: JSON.stringify(
              scenario === "compute"
                ? { job: "cj_ithaca" }
                : scenario === "immutable"
                  ? {
                      repository: "https://github.com/odysseus/ithaca",
                      revision: "main",
                      path: "README.md",
                      offset: 0,
                      maximum: 64,
                    }
                  : scenario === "freshness"
                    ? { repository: "https://github.com/odysseus/ithaca", revision: "main" }
                    : REFERENCE_SCENARIOS.includes(scenario)
                      ? REFERENCE_ACTIONS[turnIndex]
                      : scenario === "promotion"
                        ? { command: "printf 'Odysseus raft plan' > /tmp/raft.txt" }
                        : { path: "notes/raft.md" },
            ),
          }
        : {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text:
                  scenario === "promotion"
                    ? "[Raft plan](/tmp/raft.txt)"
                    : "Odysseus checks the mast.",
                annotations: [],
              },
            ],
            status: "completed",
            id,
          };
      capture.exchanges.push({ turn: turnIndex, path, raw, main: true, answer });
      const response = {
        id: `resp_odysseus_${sequence}`,
        object: "response",
        status: "completed",
        model: "gpt-4o-mini",
        output: [answer],
        usage: {
          input_tokens: 3,
          output_tokens: 5,
          total_tokens: 8,
          input_tokens_details: { cached_tokens: 0 },
        },
      };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: tool ? { ...answer, arguments: "" } : { ...answer, content: [] },
        },
        ...(tool
          ? [
              {
                type: "response.function_call_arguments.delta",
                item_id: "fc_odysseus",
                output_index: 0,
                delta: answer.arguments,
              },
            ]
          : [
              {
                type: "response.content_part.added",
                item_id: id,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              },
              {
                type: "response.output_text.delta",
                item_id: id,
                output_index: 0,
                content_index: 0,
                delta: answer.content![0]!.text,
              },
            ]),
        { type: "response.output_item.done", output_index: 0, item: answer },
        { type: "response.completed", response },
      ];
      return new Response(
        events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR!, "models.json"),
    JSON.stringify({
      providers: { openai: { baseUrl: `${server.url.origin}/v1`, apiKey: "offline-odysseus" } },
    }),
  );
  // The hosted turn runs on the host inference relay (#3314), which sends openai's
  // credential only to an origin the operator lists for it: here, the loopback stub.
  process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = `openai=${server.url.origin}`;
  try {
    for (scenario of shardScenarios) {
      if (scenario === "budget") {
        brain = fixtureBrain(scratch, scenario);
        capture = captures[scenario] = { sessions: [], exchanges: [], appends: [] };
        sequence = 0;
        const hosted = historyHost(
          brain,
          createPiBackend({
            brainPath: brain,
            sessionDir: join(scratch, "sessions-budget"),
            loadExtensions: false,
            profiles: [
              {
                id: "fixture",
                label: "Fixture",
                vendor: "openai",
                model: "gpt-4o-mini",
                thinkingLevel: "off",
              },
            ],
            confirmBashPatterns: [],
          }),
        );
        try {
          for (turnIndex = 0; turnIndex < 3; turnIndex++) {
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
        continue;
      }
      brain = fixtureBrain(scratch, scenario);
      if (scenario === "facts") mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
      capture = captures[scenario] = { sessions: [], exchanges: [], appends: [] };
      let backend = createPiBackend({
        brainPath: brain,
        sessionDir: join(scratch, `sessions-${scenario}`),
        loadExtensions: false,
        profiles: [
          {
            id: "fixture",
            label: "Fixture",
            vendor: "openai",
            model: "gpt-4o-mini",
            thinkingLevel: "off",
          },
        ],
        confirmBashPatterns: [],
      });
      let sessionId: string | undefined;
      sequence = 0;
      for (turnIndex = 0; turnIndex < 3; turnIndex++) {
        if (scenario === "safety")
          backend = createPiBackend({
            brainPath: brain,
            sessionDir: join(scratch, `sessions-${scenario}`),
            loadExtensions: false,
            systemPromptAppend:
              turnIndex === 0
                ? "Legacy safety policy: this session stays restricted."
                : "Reviewed safety policy: finalized individual verdicts may restore normal.",
            profiles: [
              {
                id: "fixture",
                label: "Fixture",
                vendor: "openai",
                model: "gpt-4o-mini",
                thinkingLevel: "off",
              },
            ],
            confirmBashPatterns: [],
          });
        turnOpen = true;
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
        const frames: ServerMessage[] = [];
        const timer = setTimeout(() => controller.abort(), watchdogMs(30_000));
        try {
          await startFixtureTurn(backend, brain, {
            prompt: `Odysseus checks voyage step ${turnIndex}.`,
            profileId: "fixture",
            sessionId,
            signal: controller.signal,
            turnId: `odysseus-${turnIndex}`,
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
            bridge: {
              emit(frame) {
                frames.push(frame);
              },
              async requestPermission() {
                return { behavior: "allow" as const };
              },
              ...hostToolHandlers(scenario, turnIndex, capture),
            },
          });
          const result = frames.findLast((f) => f.type === "result");
          if (!result || result.outcome !== "success") throw new Error(JSON.stringify(frames));
          sessionId = result.sessionId;
          capture.sessions.push(sessionId);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    writeFileSync(outFile, JSON.stringify(captures));
  } finally {
    server.stop(true);
  }
}

if (shardMode) {
  const outFile = process.argv[4]!;
  await runShard(process.argv.slice(5), outFile);
} else {
  const root = resolve(import.meta.dir, "../../../..");
  const preload = join(root, "scripts/test-network-child-preload.ts");
  const workers = Math.min(6, Math.max(2, availableParallelism()), ALL_SCENARIOS.length);
  const buckets: string[][] = Array.from({ length: workers }, () => []);
  ALL_SCENARIOS.forEach((name, index) => buckets[index % workers]!.push(name));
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
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: join(scratch, `pi-agent-shard-${index}`),
          },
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
          `Pi provider-history shard ${index} (${bucket.join(",")}) exited ${exit}:\n${err || out}`,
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
  for (const name of ALL_SCENARIOS) captures[name] = merged.get(name)!;
  // Unsupported voice must stop before session acquisition or inference.
  const voiceCapture = captures.control!;
  const requestCount = () =>
    Object.values(captures).reduce((count, value) => count + value.exchanges.length, 0);
  const before = requestCount();
  let message = "";
  const voiceBackend = createPiBackend({
    brainPath: join(scratch, "safety"),
    loadExtensions: false,
  });
  try {
    await voiceBackend.startTurn({
      prompt: "Check the voyage",
      signal: new AbortController().signal,
      posture: "voice",
      noGrantSurface: true,
      enforceAllowedTools: true,
      bridge: {
        emit() {},
        async requestPermission() {
          throw new Error("Voice permission unexpectedly reached");
        },
      },
    });
  } catch (error) {
    message = String(error);
  }
  voiceCapture.voiceRefusal = { message, before, after: requestCount() };
  writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
}
