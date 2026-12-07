import { watchdogMs } from "../../../../scripts/test-deadlines.js";
/** Native Pi workers and Responses serialization, inside the caller's offline namespace. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPiBackend } from "../../src/backend.js";
import { prepareFixtureWorkerSandbox } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { startFixtureTurn } from "../../../../tests/fixtures/worker-input-fixture.js";
import { changeRepository, fixtureBrain, git, turnDataTree } from "../../../../tests/fixtures/provider-history-brain.js";
import { GMAIL_POLICY, historyHost } from "../../../../tests/fixtures/provider-history-host.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { GMAIL_CALLS, GMAIL_SCENARIOS, REFERENCE_ACTIONS, REFERENCE_SCENARIOS, TOOL_SCENARIOS, hostToolHandlers } from "../../../../tests/fixtures/provider-history-scenarios.js";

const scratch = process.argv[2]!;
const captures: Captures = {};
let capture: HistoryCapture;
let turnIndex = 0, sequence = 0, turnOpen = false;
/** #4207: the brief a session retained before the host Gmail tools existed; it names no Gmail tool. */
const RETAINED_BRIEF = "Retained brief from before the host Gmail tools: GitHub goes through the host tools.";
/** The exact prior Gmail guidance is retained while new sessions get read approval guidance. */
const RETAINED_READ_BRIEF = "- **Gmail goes through the host tools.** This worker holds no Google\n  credential, so `gog`, `curl` and WebFetch cannot act as the user on Google.\n  Search and read mail with `brain_google_gmail_search` and `brain_google_gmail_read`; ask for\n  view structured when ids, labels and dates are enough to act on, which keeps\n  this session untainted, and content only to read what was written. Change\n  mail only with `brain_google_gmail_modify`, `brain_google_gmail_trash`, `brain_google_gmail_draft` and\n  `brain_google_gmail_send`. If these tools answer unavailable or policy_denied, tell the\n  user what they said and stop.";
let scenario = "", brain = "";
/** #5550: a resumed session pinned to another profile than the one it started on; its turns call Gmail as the shared scenarios do. */
const RESUME_SCENARIO = "gmail_resume";
const callsGmail = (name: string) => GMAIL_SCENARIOS.includes(name) || name === RESUME_SCENARIO;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path !== "/v1/responses") throw new Error(`Unexpected Pi endpoint: ${path}`);
  const raw = await request.text();
  const tool = TOOL_SCENARIOS.includes(scenario) || callsGmail(scenario) ? turnOpen : sequence === 0;
  sequence++; turnOpen = false;
  const id = `msg_odysseus_${sequence}`;
  const gmail = callsGmail(scenario) ? GMAIL_CALLS[turnIndex]! : null;
  const answer = tool && gmail ? { type: "function_call", id: "fc_odysseus", call_id: `call_odysseus_${turnIndex}`, name: gmail.tool, arguments: JSON.stringify(gmail.input) }
    : tool ? { type: "function_call", id: "fc_odysseus", call_id: `call_odysseus_${turnIndex}`,
    name: scenario === "compute" ? "brain_compute_status" : scenario === "google" ? "brain_google_gmail_search" : scenario === "immutable" ? "reference_read" : scenario === "freshness" ? "reference_source" : REFERENCE_SCENARIOS.includes(scenario) ? "reference_worktree" : scenario === "promotion" ? "bash" : "read_file",
    arguments: JSON.stringify(scenario === "compute" ? { job: "cj_ithaca" } : scenario === "google" ? { query: "loom", view: "structured" } : scenario === "immutable" ? { repository: "https://github.com/odysseus/ithaca", revision: "main", path: "README.md", offset: 0, maximum: 64 } : scenario === "freshness" ? { repository: "https://github.com/odysseus/ithaca", revision: "main" }
      : REFERENCE_SCENARIOS.includes(scenario) ? REFERENCE_ACTIONS[turnIndex] : scenario === "promotion" ? { command: "printf 'Odysseus raft plan' > /tmp/raft.txt" } : { path: "notes/raft.md" }) }
    : { type: "message", role: "assistant", content: [{ type: "output_text", text: scenario === "promotion" ? "[Raft plan](/tmp/raft.txt)" : "Odysseus checks the mast.", annotations: [] }], status: "completed", id };
  capture.exchanges.push({ turn: turnIndex, path, raw, main: true, answer });
  const response = { id: `resp_odysseus_${sequence}`, object: "response", status: "completed", model: "gpt-4o-mini", output: [answer],
    usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: tool ? { ...answer, arguments: "" } : { ...answer, content: [] } },
    ...(tool ? [{ type: "response.function_call_arguments.delta", item_id: "fc_odysseus", output_index: 0, delta: answer.arguments }]
      : [{ type: "response.content_part.added", item_id: id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: id, output_index: 0, content_index: 0, delta: answer.content![0]!.text }]),
    { type: "response.output_item.done", output_index: 0, item: answer },
    { type: "response.completed", response },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
} });
mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.json"), JSON.stringify({ providers: { openai: { baseUrl: `${server.url.origin}/v1`, apiKey: "offline-odysseus" } } }));
// The hosted turn runs on the host inference relay (#3314), which sends openai's
// credential only to an origin the operator lists for it: here, the loopback stub.
process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = `openai=${server.url.origin}`;
try {
  for (scenario of ["control", "repository", "facts", "promotion", "reference", "renewal", "freshness", "immutable", "datatree", "compute", "google", "safety", "retained", "retained_read"]) {
    brain = fixtureBrain(scratch, scenario);
    if (scenario === "facts") mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
    capture = captures[scenario] = { sessions: [], exchanges: [], appends: [] };
    let backend = createPiBackend({ brainPath: brain, sessionDir: join(scratch, `sessions-${scenario}`), loadExtensions: false,
      profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }], confirmBashPatterns: [] });
    let sessionId: string | undefined;
    sequence = 0;
    for (turnIndex = 0; turnIndex < 3; turnIndex++) {
      if (scenario === "safety") backend = createPiBackend({ brainPath: brain, sessionDir: join(scratch, `sessions-${scenario}`), loadExtensions: false,
        systemPromptAppend: turnIndex === 0 ? "Legacy safety policy: this session stays restricted." : "Reviewed safety policy: finalized individual verdicts may restore normal.",
        profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }], confirmBashPatterns: [] });
      // #4207: `retained` opens its session under a brief from before the Gmail tools, then resumes under the current one.
      if (scenario === "retained" || scenario === "retained_read") backend = createPiBackend({ brainPath: brain, sessionDir: join(scratch, `sessions-${scenario}`), loadExtensions: false,
        ...(turnIndex === 0 ? { systemPromptAppend: scenario === "retained_read" ? RETAINED_READ_BRIEF : RETAINED_BRIEF } : {}),
        profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }], confirmBashPatterns: [] });
      turnOpen = true;
      if (scenario === "repository" && turnIndex) changeRepository(brain, turnIndex);
      const facts = scenario === "facts" ? turnIndex : 0;
      const controller = new AbortController();
      const sandbox = prepareFixtureWorkerSandbox(brain, { profile: "strict", ...(scenario === "facts" ? { areas: ["workspaces"], codeChanges: turnIndex === 1 } : scenario === "promotion" ? {} : { areas: [] }) });
      const frames: ServerMessage[] = [];
      const timer = setTimeout(() => controller.abort(), watchdogMs(30_000));
      try {
        await startFixtureTurn(backend, brain, { prompt: `Odysseus checks voyage step ${turnIndex}.`, profileId: "fixture", sessionId,
          signal: controller.signal, turnId: `odysseus-${turnIndex}`,
          workerSandbox: { ...sandbox, ...(scenario === "safety" ? { commandPolicy: { hash: null, deny: [], confirm: [], outwardAllow: [],
            taint: () => turnIndex === 2 ? null : { eventId: 7, source: "web_fetch" } } } : {}), noteFacts: { history: { journal: facts !== 1, userRevert: facts === 2 } },
            ...(scenario === "datatree" ? { dataTree: turnDataTree(scratch, brain, scenario, turnIndex) } : {}) },
          client: { formFactor: facts === 1 ? "phone" : "tablet", viewportWidth: 800 + facts * 100, camera: facts !== 1 }, turnBudgetMs: 60_000 + facts * 1000,
          bridge: { emit(frame) { frames.push(frame); }, async requestPermission() { return { behavior: "allow" as const }; },
            ...hostToolHandlers(scenario, turnIndex, capture) },
        });
        const result = frames.findLast(f => f.type === "result");
        if (!result || result.outcome !== "success") throw new Error(JSON.stringify(frames));
        sessionId = result.sessionId;
        capture.sessions.push(sessionId);
      } finally { clearTimeout(timer); }
    }
  }
  // Unsupported voice must stop before session acquisition or inference.
  const voiceCapture = captures.control!;
  const requestCount = () => Object.values(captures).reduce((count, value) => count + value.exchanges.length, 0);
  const before = requestCount();
  let message = "";
  const voiceBackend = createPiBackend({ brainPath: brain, loadExtensions: false });
  try { await voiceBackend.startTurn({ prompt: "Check the voyage", signal: new AbortController().signal,
    posture: "voice", noGrantSurface: true, enforceAllowedTools: true,
    bridge: { emit() {}, async requestPermission() { throw new Error("Voice permission unexpectedly reached"); } } }); }
  catch (error) { message = String(error); }
  voiceCapture.voiceRefusal = { message, before, after: requestCount() };
  scenario = "budget";
  brain = fixtureBrain(scratch, scenario);
    if (scenario === "facts") mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  capture = captures[scenario] = { sessions: [], exchanges: [], appends: [] };
  sequence = 0;
  const hosted = historyHost(brain, createPiBackend({ brainPath: brain, sessionDir: join(scratch, "sessions-budget"), loadExtensions: false,
    profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }], confirmBashPatterns: [] }));
  try {
    for (turnIndex = 0; turnIndex < 3; turnIndex++) {
      if (turnIndex) changeRepository(brain, turnIndex);
      if (turnIndex === 1) mkdirSync(join(brain, "workspaces"));
      capture.sessions.push(await hosted.turn(`Odysseus checks voyage step ${turnIndex}.`,
        { formFactor: turnIndex === 1 ? "phone" : "tablet", viewportWidth: 800 + turnIndex * 100, camera: turnIndex !== 1 }, capture.sessions.at(-1)));
    }
    capture.budgets = hosted.receipts();
  } finally { await hosted.close(); }
  // #5268: the same hosted search-then-read turns on one Gmail-enabled brain, with and without the naming record.
  brain = fixtureBrain(scratch, "gmail");
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  writeFileSync(join(brain, "context/policies/governance.md"), GMAIL_POLICY);
  git(brain, "add", "."); git(brain, "commit", "-m", "Odysseus lets Brain read the mail");
  for (scenario of GMAIL_SCENARIOS) {
    capture = captures[scenario] = { sessions: [], exchanges: [], appends: [], receiver: server.url.origin };
    sequence = 0;
    const gmailHost = historyHost(brain, createPiBackend({ brainPath: brain, sessionDir: join(scratch, `sessions-${scenario}`), loadExtensions: false,
      profiles: [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" }], confirmBashPatterns: [] }),
      { gmail: { record: scenario === "gmail_named" } });
    try {
      for (turnIndex = 0; turnIndex < 3; turnIndex++) {
        turnOpen = true;
        capture.sessions.push(await gmailHost.turn(`Odysseus checks the mail, step ${turnIndex}.`,
          { formFactor: "tablet", viewportWidth: 800, camera: true }, capture.sessions.at(-1)));
      }
      capture.gmail = gmailHost.gmail();
    } finally { await gmailHost.close(); }
  }
  // #5550: the session starts on the API-key profile, which then leaves the roster. Its next turn falls back
  // to the backend's first profile, the Codex login, which pi's own classification (`classifyBilling`,
  // packages/ui-backend-pi/src/module.ts) calls a subscription and which the turn now names. A resumed pi
  // session runs its saved model whatever the profile, so that turn still sends to the saved openai model on
  // its key: the training recipient names that, and the first turn's confirmation covers it.
  scenario = RESUME_SCENARIO;
  capture = captures[scenario] = { sessions: [], exchanges: [], appends: [], receiver: server.url.origin };
  sequence = 0;
  const resumeProfiles = [{ id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" as const },
    { id: "codex", label: "Codex", vendor: "openai-codex", model: "gpt-5.3-codex-spark", thinkingLevel: "off" as const }];
  const resumeHost = historyHost(brain, createPiBackend({ brainPath: brain, sessionDir: join(scratch, `sessions-${scenario}`), loadExtensions: false,
    profiles: () => resumeProfiles, confirmBashPatterns: [] }),
  { gmail: { record: true }, classifyBilling: profile => profile.vendor === "openai-codex" ? "subscription" : "api" });
  try {
    for (turnIndex = 0; turnIndex < 2; turnIndex++) {
      turnOpen = true;
      capture.sessions.push(await resumeHost.turn(`Odysseus checks the mail, step ${turnIndex}.`,
        { formFactor: "tablet", viewportWidth: 800, camera: true }, capture.sessions.at(-1)));
      // The session's pinned profile leaves the roster before its next turn.
      if (turnIndex === 0) { resumeProfiles.shift(); resumeHost.host.registry.invalidateProfiles(); }
    }
    capture.gmail = resumeHost.gmail();
  } finally { await resumeHost.close(); }
  writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
} finally { server.stop(true); }
