import { watchdogMs } from "../../../../scripts/test-deadlines.js";
/** Native Pi workers and Responses serialization, inside the caller's offline namespace. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { createPiBackend } from "../../src/backend.js";
import { prepareFixtureWorkerSandbox } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { startFixtureTurn } from "../../../../tests/fixtures/worker-input-fixture.js";
import {
  changeRepository,
  fixtureBrain,
  git,
  turnDataTree,
} from "../../../../tests/fixtures/provider-history-brain.js";
import { GMAIL_POLICY, historyHost } from "../../../../tests/fixtures/provider-history-host.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import {
  GMAIL_CALLS,
  GMAIL_SCENARIOS,
  RETAINED_GMAIL_SCENARIO,
  REFERENCE_ACTIONS,
  REFERENCE_SCENARIOS,
  TOOL_SCENARIOS,
  hostToolHandlers,
} from "../../../../tests/fixtures/provider-history-scenarios.js";

/** #4207: the brief a session retained before the host Gmail tools existed; it names no Gmail tool. */
const RETAINED_BRIEF = "Retained brief from before the host Gmail tools: GitHub goes through the host tools.";
/** The exact prior Gmail guidance is retained while new sessions get read approval guidance. */
const RETAINED_READ_BRIEF = "- **Gmail goes through the host tools.** This worker holds no Google\n  credential, so `gog`, `curl` and WebFetch cannot act as the user on Google.\n  Search and read mail with `brain_google_gmail_search` and `brain_google_gmail_read`; ask for\n  view structured when ids, labels and dates are enough to act on, which keeps\n  this session untainted, and content only to read what was written. Change\n  mail only with `brain_google_gmail_modify`, `brain_google_gmail_trash`, `brain_google_gmail_draft` and\n  `brain_google_gmail_send`. If these tools answer unavailable or policy_denied, tell the\n  user what they said and stop.";
/** #5550: a resumed session pinned to another profile than the one it started on; its turns call Gmail as the shared scenarios do. */
const RESUME_SCENARIO = "gmail_resume";
/**
 * #5573: sessions on a login, whose turns call Gmail as the shared scenarios do: an Anthropic login profile
 * and a resumed Codex session. pi's own profile classification and the relay's class of what it sends
 * disagree on both.
 */
const LOGIN_SCENARIOS = ["gmail_anthropic_login", "gmail_codex_resume"];
const callsGmail = (name: string) => GMAIL_SCENARIOS.includes(name) || name === RESUME_SCENARIO || LOGIN_SCENARIOS.includes(name)
  || name === RETAINED_GMAIL_SCENARIO;
/** The fictional logins the relay holds for the login scenarios (#5573); none is a real credential. */
const jwt = (account: string, label: string) => ["{\"alg\":\"none\"}", JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })]
  .map(part => Buffer.from(part).toString("base64").replace(/=+$/, "")).join(".") + `.${label}`;
const CODEX_LOGIN = jwt("odysseus-account", "odysseus-codex-signature");
const ANTHROPIC_LOGIN = "sk-ant-oat01-odysseus-history-login";

const STANDARD_SCENARIOS = [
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
  "google",
  "safety",
  "retained",
  "retained_read",
];
/**
 * `gmail` names the shard unit that runs every Gmail scenario on one brain: GMAIL_SCENARIOS, then the
 * resumed and login sessions. Its login scenarios rewrite the shard's auth.json, models.json and credential
 * origins, so a shard runs that unit after every other.
 */
const SHARD_UNITS = [...STANDARD_SCENARIOS, "budget", "gmail"];
const ALL_SCENARIOS = [...STANDARD_SCENARIOS, "budget", ...GMAIL_SCENARIOS, RETAINED_GMAIL_SCENARIO, RESUME_SCENARIO, ...LOGIN_SCENARIOS];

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
      // OpenAI Responses, Codex's Responses below the configured /v1 base, and Anthropic Messages (#5573).
      if (!["/v1/responses", "/v1/codex/responses", "/v1/messages"].includes(path))
        throw new Error(`Unexpected Pi endpoint: ${path}`);
      const bytes = Buffer.from(await request.arrayBuffer());
      const raw = (
        request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes
      ).toString();
      const tool = TOOL_SCENARIOS.includes(scenario) || callsGmail(scenario) ? turnOpen : sequence === 0;
      sequence++;
      turnOpen = false;
      const id = `msg_odysseus_${sequence}`;
      const gmail = callsGmail(scenario) ? GMAIL_CALLS[turnIndex]! : null;
      if (path === "/v1/messages") return messagesReply(raw, tool, gmail);
      const answer = tool && gmail
        ? {
            type: "function_call",
            id: "fc_odysseus",
            call_id: `call_odysseus_${turnIndex}`,
            name: gmail.tool,
            status: "completed",
            arguments: JSON.stringify(gmail.input),
          }
        : tool
        ? {
            type: "function_call",
            id: "fc_odysseus",
            call_id: `call_odysseus_${turnIndex}`,
            name:
              scenario === "compute"
                ? "brain_compute_status"
                : scenario === "google"
                ? "brain_google_gmail_search"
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
                : scenario === "google"
                ? { query: "loom", view: "structured" }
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
  /** An Anthropic Messages answer (#5573): the turn's Gmail call, or its closing text. */
  function messagesReply(raw: string, tool: boolean, gmail: (typeof GMAIL_CALLS)[number] | null): Response {
    const model = (JSON.parse(raw) as { model: string }).model;
    const block = tool && gmail
      ? { type: "tool_use", id: `toolu_odysseus_${turnIndex}`, name: gmail.tool, input: gmail.input }
      : { type: "text", text: "Odysseus checks the mast." };
    capture.exchanges.push({ turn: turnIndex, path: "/v1/messages", raw, main: true, answer: { role: "assistant", content: [block] } });
    const events = [
      { type: "message_start", message: { id: `msg_odysseus_${sequence}`, type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: block.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(gmail!.input) }
        : { type: "text_delta", text: "Odysseus checks the mast." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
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
    // The `gmail` unit rewrites this shard's login state, so it runs after every other unit (SHARD_UNITS).
    for (scenario of [...shardScenarios.filter((unit) => unit !== "gmail"), ...shardScenarios.filter((unit) => unit === "gmail")]) {
      if (scenario === "gmail") {
        await runGmailUnit();
        continue;
      }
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
        // #4207: `retained` opens its session under a brief from before the Gmail tools, then resumes under the current one.
        if (scenario === "retained" || scenario === "retained_read")
          backend = createPiBackend({
            brainPath: brain,
            sessionDir: join(scratch, `sessions-${scenario}`),
            loadExtensions: false,
            ...(turnIndex === 0
              ? { systemPromptAppend: scenario === "retained_read" ? RETAINED_READ_BRIEF : RETAINED_BRIEF }
              : {}),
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

  async function runGmailUnit() {
    // #5268: the same hosted search-then-read turns on one Gmail-enabled brain, with and without the naming record.
    brain = fixtureBrain(scratch, "gmail");
    mkdirSync(join(brain, "context/policies"), { recursive: true });
    writeFileSync(join(brain, "context/policies/governance.md"), GMAIL_POLICY);
    git(brain, "add", ".");
    git(brain, "commit", "-m", "Odysseus lets Brain read the mail");
    for (scenario of [...GMAIL_SCENARIOS, RETAINED_GMAIL_SCENARIO]) {
      const retained = scenario === RETAINED_GMAIL_SCENARIO;
      capture = captures[scenario] = { sessions: [], exchanges: [], appends: [], receiver: server.url.origin };
      sequence = 0;
      const gmailHost = historyHost(
        brain,
        createPiBackend({
          brainPath: brain,
          sessionDir: join(scratch, `sessions-${scenario}`),
          loadExtensions: false,
          profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }],
          confirmBashPatterns: [],
        }),
        { gmail: { record: scenario === "gmail_named", retained } },
      );
      try {
        for (turnIndex = 0; turnIndex < 3; turnIndex++) {
          turnOpen = true;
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
    }
    // #5550: the session starts on the API-key profile, which then leaves the roster. Its next turn falls back
    // to the backend's first profile, the Codex login, which pi's own classification (`classifyBilling`,
    // packages/ui-backend-pi/src/module.ts) calls a subscription and which the turn now names. A resumed pi
    // session runs its saved model whatever the profile, so that turn still sends to the saved openai model on
    // its key: the training recipient names that, and the first turn's confirmation covers it.
    scenario = RESUME_SCENARIO;
    capture = captures[scenario] = { sessions: [], exchanges: [], appends: [], receiver: server.url.origin };
    sequence = 0;
    const resumeProfiles = [
      { id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" as const },
      { id: "codex", label: "Codex", vendor: "openai-codex", model: "gpt-5.6-luna", thinkingLevel: "off" as const },
    ];
    const resumeHost = historyHost(
      brain,
      createPiBackend({
        brainPath: brain,
        sessionDir: join(scratch, `sessions-${scenario}`),
        loadExtensions: false,
        profiles: () => resumeProfiles,
        confirmBashPatterns: [],
      }),
      { gmail: { record: true }, classifyBilling: (profile) => (profile.vendor === "openai-codex" ? "subscription" : "api") },
    );
    try {
      for (turnIndex = 0; turnIndex < 2; turnIndex++) {
        turnOpen = true;
        capture.sessions.push(
          await resumeHost.turn(
            `Odysseus checks the mail, step ${turnIndex}.`,
            { formFactor: "tablet", viewportWidth: 800, camera: true },
            capture.sessions.at(-1),
          ),
        );
        // The session's pinned profile leaves the roster before its next turn.
        if (turnIndex === 0) {
          resumeProfiles.shift();
          resumeHost.host.registry.invalidateProfiles();
        }
      }
      capture.gmail = resumeHost.gmail();
    } finally {
      await resumeHost.close();
    }
    // #5573: the same Gmail turns on a login. pi's own classification (`classifyBilling`, packages/ui-backend-pi/src/module.ts)
    // calls every vendor but openai-codex api, and a resumed session's admission names no profile; the relay sends a
    // login in both, so the recipient is a subscription in both: on the Anthropic login's first turn, and on the
    // resumed turn of the Codex session.
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({
        "openai-codex": { type: "oauth", access: CODEX_LOGIN, refresh: "odysseus-codex-refresh", expires: Date.now() + 3_600_000, accountId: "odysseus-account" },
        anthropic: { type: "oauth", access: ANTHROPIC_LOGIN, refresh: "odysseus-anthropic-refresh", expires: Date.now() + 3_600_000 },
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          openai: { baseUrl: `${server.url.origin}/v1`, apiKey: "offline-odysseus" },
          "openai-codex": { baseUrl: `${server.url.origin}/v1` },
          anthropic: { baseUrl: server.url.origin },
        },
      }),
    );
    process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = ["openai", "openai-codex", "anthropic"]
      .map((provider) => `${provider}=${server.url.origin}`)
      .join(";");
    const loginProfiles: Record<string, { id: string; label: string; vendor: string; model: string; thinkingLevel: "off" }> = {
      gmail_anthropic_login: { id: "fixture", label: "Claude login", vendor: "anthropic", model: "claude-haiku-4-5", thinkingLevel: "off" },
      gmail_codex_resume: { id: "fixture", label: "Codex", vendor: "openai-codex", model: "gpt-5.6-luna", thinkingLevel: "off" },
    };
    for (scenario of LOGIN_SCENARIOS) {
      capture = captures[scenario] = { sessions: [], exchanges: [], appends: [], receiver: server.url.origin };
      sequence = 0;
      const loginHost = historyHost(
        brain,
        createPiBackend({
          brainPath: brain,
          sessionDir: join(scratch, `sessions-${scenario}`),
          loadExtensions: false,
          profiles: [loginProfiles[scenario]!],
          confirmBashPatterns: [],
        }),
        { gmail: { record: true }, classifyBilling: (profile) => (profile.vendor === "openai-codex" ? "subscription" : "api") },
      );
      try {
        for (turnIndex = 0; turnIndex < 2; turnIndex++) {
          turnOpen = true;
          capture.sessions.push(
            await loginHost.turn(
              `Odysseus checks the mail, step ${turnIndex}.`,
              { formFactor: "tablet", viewportWidth: 800, camera: true },
              capture.sessions.at(-1),
            ),
          );
        }
        capture.gmail = loginHost.gmail();
      } finally {
        await loginHost.close();
      }
    }
  }
}

if (shardMode) {
  const outFile = process.argv[4]!;
  await runShard(process.argv.slice(5), outFile);
} else {
  const root = resolve(import.meta.dir, "../../../..");
  const preload = join(root, "scripts/test-network-child-preload.ts");
  const workers = Math.min(6, Math.max(2, availableParallelism()), SHARD_UNITS.length);
  const buckets: string[][] = Array.from({ length: workers }, () => []);
  SHARD_UNITS.forEach((name, index) => buckets[index % workers]!.push(name));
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
