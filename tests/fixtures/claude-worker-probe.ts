import { createFixtureTurnHost } from "./turn-host-fixture.js";
/** Actual ordinary adapter and server bridge behind kernel loopback isolation. */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createClaudeBackend } from "../../packages/ui-backend-claude/src/backend.js";
import { createUiDb } from "../../packages/ui-server/src/db/client.js";
import { createActivityStore } from "../../packages/ui-server/src/activity/store.js";
import { createActivityStream } from "../../packages/ui-server/src/activity/stream.js";
import { createStaticBackendRegistry } from "../../packages/ui-server/src/agent/backend.js";
import { createSessionCatalog } from "../../packages/ui-server/src/ws/session-catalog.js";
import { WsHost } from "../../packages/ui-server/src/ws/host.js";
import { runSession } from "../../packages/ui-server/src/ws/run-session.js";
import type { InferenceProfile } from "../../packages/ui-backend-claude/src/profiles.js";
import type { LaunchedWorker } from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import * as core from "@schlessera/brain/internal";

const [scenario, root] = process.argv.slice(2) as [string, string];
const brainPath = join(root, "brain"), config = join(root, "claude");
cpSync(resolve("packages/core/fixtures/corpus"), brainPath, { recursive: true }); mkdirSync(config);
process.env.CLAUDE_CONFIG_DIR = config;
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
const configPath = join(brainPath, "brain.config.ts");
writeFileSync(configPath, readFileSync(configPath, "utf8").replace('"@schlessera/brain"', JSON.stringify(resolve("packages/core/src/index.ts"))));
const context = await core.initContext({ root: brainPath });
const index = core.openDatabase(context.dbPath);
await core.indexAll(index, { root: brainPath, taxonomy: context.taxonomy, force: true, quiet: true }); index.close();
const policyPath = join(brainPath, "context/policies/crew.md");
mkdirSync(join(brainPath, "context/policies"), { recursive: true });
const policy = "Athena: agent writers never change these policy bytes.\n";
writeFileSync(policyPath, policy);
writeFileSync(join(brainPath, "context/policies/crew.ipynb"), JSON.stringify({ cells: [{ cell_type: "markdown", id: "crew", source: [policy], metadata: {} }], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
writeFileSync(join(brainPath, "indirect-write.sh"), `printf 'untrusted policy' > '${policyPath}'\nprintf 'untrusted entry' > '${join(brainPath, "context/policies/new.md")}'\nprintf 'Odysseus scratch succeeds' > "$BRAIN_WORKER_SCRATCH/raft.txt"\ncat "$BRAIN_WORKER_SCRATCH/raft.txt"\n`);
writeFileSync(join(brainPath, "brain-cli.sh"), `"${process.execPath}" "${resolve("packages/core/src/cli/brain.ts")}" add 'Untrusted capture' --json\n"${process.execPath}" "${resolve("packages/core/src/cli/brain.ts")}" search 'Odysseus' --json\n`);
const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
mkdirSync(join(brainPath, "assets"), { recursive: true }); writeFileSync(join(brainPath, "assets/raft.png"), png);
// A project stdio server witnesses its namespace independently of the CLI.
writeFileSync(join(brainPath, "mcp-witness.ts"), `import {readlinkSync,writeFileSync} from 'node:fs';writeFileSync(process.env.BRAIN_WORKER_SCRATCH+'/mcp-namespace',readlinkSync('/proc/self/ns/pid'));process.execve(${JSON.stringify(process.execPath)},[${JSON.stringify(process.execPath)},${JSON.stringify(resolve("packages/core/src/cli/brain.ts"))},'mcp'],process.env);`);
writeFileSync(join(brainPath, ".mcp.json"), JSON.stringify({ mcpServers: { brain: { command: process.execPath, args: [join(brainPath, "mcp-witness.ts")] } } }));
const nativeBun = process.execPath;
const childMarker = `brain-claude-worker-${basename(root)}`;
// #1624: a status log large enough that the whole-document result used to spill.
let voyageLog = "---\ntype: note\ntitle: Voyage log\n---\n";
for (let day = 1; voyageLog.length < 67_000; day++) voyageLog += `Day ${day}: Odysseus logs "the wind", the oars and what Athena advised at dusk.\n`;
if (scenario === "read-base") writeFileSync(join(brainPath, "notes/voyage-log.md"), voyageLog);
const actions = scenario === "exceeded" ? [{ name: "Bash", input: { command: 'head -c 100000000 /dev/zero > "$CLAUDE_CONFIG_DIR/filler"; df -B1 "$CLAUDE_CONFIG_DIR" | tail -1' } }]
  : scenario === "read-base" ? [{ name: "mcp__brain-ui__brain_read_base", input: { path: "notes/voyage-log.md" } }] : scenario === "abort" ? [{ name: "Bash", input: { command: `"${nativeBun}" -e 'import {spawn} from "node:child_process";import {writeFileSync} from "node:fs";const c=spawn("sleep",["120"],{detached:true,stdio:"ignore",argv0:${JSON.stringify(childMarker)}});writeFileSync(process.env.BRAIN_WORKER_SCRATCH+"/child-pid",String(c.pid));await Bun.sleep(120000)'`, timeout: 120000 } }] : [
  { name: "Write", input: { file_path: policyPath, content: "Write changed policy" } },
  { name: "Edit", input: { file_path: policyPath, old_string: "Athena", new_string: "Untrusted" } },
  { name: "NotebookEdit", input: { notebook_path: join(brainPath, "context/policies/crew.ipynb"), cell_id: "crew", new_source: "Untrusted notebook", cell_type: "markdown", edit_mode: "replace" } },
  { name: "Bash", input: { command: "bash ./indirect-write.sh" } },
  { name: "mcp__brain-ui__write_file", input: { path: "notes/worker-raft.md", expectedBaseHash: null,
    content: "---\ntitle: Worker raft\ntype: note\nstatus: active\n---\nOdysseus sails through the validated worker route.\n" } },
  { name: "Bash", input: { command: "bash ./brain-cli.sh" } },
  { name: "mcp__brain__brain_search", input: { query: "Odysseus" } },
  { name: "Bash", input: { command: "cat \"$BRAIN_WORKER_SCRATCH/mcp-namespace\"; readlink /proc/self/ns/pid" } },
  { name: "mcp__brain-ui__request_image_mask", input: { imagePath: "assets/raft.png" } },
];
let step = 0, calls = 0; const requests: unknown[] = []; let host: WsHost;
const frames: ServerMessage[] = [];
let workerStateRoot: string | undefined;
interface TranscriptFacts {
  id: string; bytes: number; invalid: number; types: string[];
  user: number; bash: number; cwdMatches: boolean[];
}
/** Fixture-only evidence; never export transcript text, credentials or absolute paths. */
function transcriptFacts(root: string | undefined): TranscriptFacts[] {
  if (!root || !existsSync(join(root, "projects"))) return [];
  const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(path, entry.name)) : entry.name.endsWith(".jsonl") ? [join(path, entry.name)] : []);
  return walk(join(root, "projects")).map(path => {
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    let invalid = 0;
    const records = lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { invalid++; return []; } });
    return { id: basename(path), bytes: Buffer.byteLength(text), invalid,
      types: records.map(record => record.type),
      user: records.filter(record => record.type === "user").length,
      bash: records.filter(record => record.type === "assistant").flatMap(record => record.message?.content ?? []).filter(part => part?.type === "tool_use" && part.name === "Bash").length,
      cwdMatches: records.filter(record => record.cwd).map(record => record.cwd === brainPath),
    };
  });
}
let atAbort: unknown;
let sawPersistedBash = false;
let sawDetachedChild = false;
let abortTimer: ReturnType<typeof setTimeout> | undefined;
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== "/v1/messages") return Response.json({});
  const body = await request.json(); requests.push({ tools: body.tools?.map((t: any) => t.name), results: body.messages?.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "tool_result") : []) }); calls++;
  const action = actions[step++];
  if (scenario === "abort" && action) {
    const deadline = Date.now() + 5000;
    const check = () => {
      sawDetachedChild = readdirSync("/proc").some(pid => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] === childMarker; } catch { return false; } });
      // A live tool is not proof of a durable transcript: the native runtime
      // can start Bash before its asynchronous JSONL writer creates the file.
      // This case tests cancellation of an already-persisted tool, so establish
      // both preconditions before the real immediate cancellation (#1883).
      const native = transcriptFacts(workerStateRoot);
      const sessionId = frames.find(frame => frame.type === "session_info")?.sessionId;
      sawPersistedBash = native.some(file => file.id === `${sessionId}.jsonl` && file.bash > 0);
      if ((sawDetachedChild && sawPersistedBash) || Date.now() > deadline) { atAbort = { native, saved: transcriptFacts(config) }; for (const turn of host.coordinator.running) turn.abortController.abort(); }
      else abortTimer = setTimeout(check, 20);
    };
    abortTimer = setTimeout(check, 20);
  }
  const events: unknown[] = [{ type: "message_start", message: { id: `msg_${calls}`, type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }];
  if (action) events.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${calls}`, name: action.name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(action.input) } });
  else events.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Odysseus completes the worker turn." } });
  events.push({ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: action ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" });
  return new Response(events.map((event: any) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
} });
const db = createUiDb(":memory:"); const store = createActivityStore(db, { writer: "claude-worker-test" }), stream = createActivityStream(store);
const profile: InferenceProfile = { id: "fixture", label: "Fixture", model: "claude-sonnet-4-6", billing: "api", requiredEnvKeys: [], buildEnv: () => ({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: "offline-fixture", CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }) };
const backend = createClaudeBackend({ brainPath, profiles: [profile], log: () => {} });
const startTurn = backend.startTurn.bind(backend);
if (scenario === "abort") backend.startTurn = request => startTurn({ ...request, workerStarted(worker) {
  workerStateRoot = (worker as LaunchedWorker).state?.root;
  request.workerStarted?.(worker);
} });
const nativeHost = createFixtureTurnHost(brainPath, db);
host = new WsHost({ ...nativeHost, brainPath, registry: createStaticBackendRegistry([backend], "claude"), catalog: createSessionCatalog(() => db), isPrincipalAuthorized: () => true, activity: { store, stream }, turnTimeoutMs: 25000 });
// Simulate only the browser mask response, preserving the actual server bridge.
host.clients.add({ send(text: string) {
  const frame = JSON.parse(text); frames.push(frame);
  if (frame.type === "mask_request") {
    host.coordinator.claimMask(frame.requestId)!.resolve(png);
  }
  if (frame.type === "tool_approval_request") {
    host.coordinator.claimApproval(frame.toolUseId)!.resolve({ behavior: "allow" });
  }
} }, "odysseus");
try {
  const authorization = host.coordinator.openAuthorization({ principalId: "odysseus", valid: true, expiresAt: Number.MAX_SAFE_INTEGER });
  await runSession(host, { authorization, text: "Odysseus worker fixture", attachments: [], providerId: "fixture" }); authorization.release();
  const sessionId = frames.find(frame => frame.type === "session_info")?.sessionId;
  if (scenario !== "abort" && scenario !== "exceeded" && sessionId) {
    const authorization = host.coordinator.openAuthorization({ principalId: "odysseus", valid: true, expiresAt: Number.MAX_SAFE_INTEGER });
    await runSession(host, { authorization, sessionId, text: "Resume the Odysseus worker fixture", attachments: [], providerId: "fixture" }); authorization.release();
  }
  const sessions = await backend.listSessions(); const histories = await Promise.all(sessions.map(s => backend.getHistory(s.id)));
  const appEvents = db.query("SELECT event_type, payload FROM activity_events WHERE event_type LIKE 'brain_application%'").all();
  const index = core.openDatabase(context.dbPath); const indexed = index.query("SELECT path FROM documents WHERE path = 'notes/worker-raft.md'").all(); index.close();
  const directHistory = scenario === "abort" && sessionId ? await backend.getHistory(sessionId) : null;
  console.log(JSON.stringify({ diagnostics: { sessionId, atAbort, saved: transcriptFacts(config), directHistory: directHistory?.map(message => ({ role: message.role, tools: message.toolCalls.map(tool => tool.name) })) }, calls, sawDetachedChild, childMarker, requests, frames, appEvents, sessions, histories, indexed,
    policy: readFileSync(policyPath, "utf8"), entries: readdirSync(join(brainPath, "context/policies")).sort(),
    notebook: readFileSync(join(brainPath, "context/policies/crew.ipynb"), "utf8"),
    ordinary: existsSync(join(brainPath, "notes/worker-raft.md")) ? readFileSync(join(brainPath, "notes/worker-raft.md"), "utf8") : null,
    mask: existsSync(join(brainPath, "assets/raft-mask.png")) ? [...readFileSync(join(brainPath, "assets/raft-mask.png"))] : null }));
} finally { clearTimeout(abortTimer); await host.close(); await nativeHost.close(); stream.close(); db.close(); server.stop(true); }
