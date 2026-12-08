/** #3070: real adapters/host/application policy with scripted inference and synthetic PCM.
 * A release barrier, not elapsed time, keeps the actual backend task pending. */
import { workerHostBoundary } from "../../../host-runtime/src/server/worker-launcher.js";
// In-process scripted inference has no external worker; containment is separate proof.
workerHostBoundary.probe = () => ({ ok: true });
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createGeminiConversationProvider } from "../../../ui-server/src/voice/gemini-conversation.js";
import { createGptLiveConversationProvider } from "../../../ui-server/src/voice/gpt-live-conversation.js";
import { createClaudeBackend } from "../../../ui-backend-claude/src/backend.js";
import { createStaticBackendRegistry } from "../../../ui-server/src/agent/backend.js";
import { createUiDb } from "../../../ui-server/src/db/client.js";
import { createWsHandlers } from "../../../ui-server/src/ws/connection.js";
import { WsHost } from "../../../ui-server/src/ws/host.js";
import { createSessionCatalog } from "../../../ui-server/src/ws/session-catalog.js";
import { boundaryPlanner } from "../../../ui-server/src/brain/application.js";
import { createNativeAppFixture } from "../../../ui-server/tests/helpers/native-app-fixture.js";
import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { createHostBoundary } from "../../../ui-server/src/brain/host-boundary.js";
import { makeFakeBackend } from "../../../ui-server/tests/helpers/fake-backend.js";
import { testPrincipal } from "../../../ui-server/tests/helpers/principal.js";
import type { WSContext } from "../../../ui-server/src/ws/clients.js";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
const engine = process.argv[2] === "gemini" ? "gemini" : "gpt";
const action = process.argv[3] ?? "permitted";
const delayedIdentity = process.argv[4] === "delayed-identity";
const missingSession = process.argv[5] === "missing-session";
const holdOpening = process.argv[6] === "held-opening";
const holdValidation = process.argv[7] === "held-validation";
// #5198: name a stalled step. Each request's begin and end, and any event-loop
// lag over 250 ms, go to stderr, which the conversationServer command collects
// and a failing test reports. Diagnostics only: nothing here changes a reply.
const bootedAt = performance.now();
const trace = (line: string) => { try { writeSync(2, `+${Math.round(performance.now() - bootedAt)}ms ${line}\n`); } catch { /* best effort */ } };
let tickedAt = bootedAt, requests = 0;
const noteLag = () => { const now = performance.now(), lag = now - tickedAt - 100; tickedAt = now; if (lag > 250) trace(`event loop lagged ${Math.round(lag)}ms`); };
setInterval(noteLag, 100).unref();
let validationCalls = 0, validationHeld = false;
let releaseValidation!: () => void;
const validationReady = new Promise<void>(resolve => { releaseValidation = resolve; });
let opening = false, providerOpens = 0, providerCloses = 0;
let releaseOpening!: () => void;
const pendingHistory: Array<(error: Error) => void> = [];
const openingReady = new Promise<void>(resolve => { releaseOpening = resolve; });
let identify!: () => void;
const identityReady = new Promise<void>(resolve => { identify = resolve; });
const backendSession = (delayedIdentity || missingSession) ? "odysseus-pylos" : "odysseus-ithaca";
const root = mkdtempSync(join(tmpdir(), "odysseus-context-task-"));
cpSync(resolve("packages/core/fixtures/corpus"), root, { recursive: true });
writeFileSync(join(root, "brain.config.ts"), readFileSync(join(root, "brain.config.ts"), "utf8").replace('"@schlessera/brain"', JSON.stringify(resolve("packages/core/src/index.ts"))));
writeFileSync(join(root, "notes/departure-signal.md"), "---\ntitle: Departure signal\ntype: note\n---\nThe departure signal is a bronze owl.\n");
let released = false;
let release!: () => void;
const barrier = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
const tasks: Array<{ prompt: string; started: boolean; completed: boolean; read?: string; captured?: unknown; applied?: unknown }> = [];
const sent: Record<string, any>[] = [];
let remote: Bun.ServerWebSocket<undefined> | undefined;
const upstream = Bun.serve<undefined>({ hostname: "127.0.0.1", port: 0,
  fetch(req, server) { if (server.upgrade(req)) return; return new Response(null, { status: 400 }); },
  websocket: { open(ws) { remote = ws; }, message(ws, bytes) {
    const m = JSON.parse(String(bytes)); sent.push(m);
    if (m.setup) ws.send(JSON.stringify({ setupComplete: {} }));
    if (m.type === "session.start") ws.send(JSON.stringify({ type: "session.started", session: { id: "ithaca-live", model: "gpt-live-1", store: false, delegation: { type: "client" } } }));
    if (m.type === "session.thinking.append" || m.type === "session.commentary.append") {
      ws.send(JSON.stringify({ type: m.type + "ed", event_id: crypto.randomUUID(), client_event_id: m.event_id, start_ms: 3000, end_ms: 3000 }));
    }
    if (m.type === "session.close") ws.send(JSON.stringify({ type: "session.closed", reason: "close_requested" }));
  } },
});
const NativeWebSocket = WebSocket as unknown as new (url: string, options?: Bun.WebSocketOptions) => WebSocket;
Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: class extends NativeWebSocket {
  constructor(_url: string, options?: Bun.WebSocketOptions) { super(`ws://127.0.0.1:${upstream.port}`, options); }
} });
const state = mkdtempSync(join(tmpdir(), "odysseus-context-state-"));
const db = createUiDb(":memory:");
const native = createNativeAppFixture(root);
let activeRequest: Parameters<AgentBackend["startTurn"]>[0];
// Exercise the production Claude runner's SDK-minted identity adoption. Only
// inference is scripted: the runner emits session_info and all scoped frames.
const queryFn = ((params: { options?: Options }) => (async function* () {
  const req = activeRequest;
  const task: typeof tasks[number] = { prompt: req.prompt, started: true, completed: false }; tasks.push(task);
  await identityReady;
  const sessionId = params.options?.resume ?? backendSession;
  yield { type: "system", subtype: "init", session_id: sessionId, apiKeySource: "none" };
  task.read = (await req.bridge.readBrainBase!("notes/departure-signal.md")).content;
  await barrier;
  if (req.signal.aborted) return;
  task.applied = await req.bridge.applyBrain!({ operation: "write", path: tasks.length === 1 ? "notes/contextual-raft.md" : `notes/contextual-raft-${tasks.length}.md`, content: "Odysseus repairs the raft.\n", expectedBaseHash: null });
  yield { type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text: task.read + " The host task has finished." } } };
  yield { type: "result", subtype: "success", session_id: sessionId, total_cost_usd: 0, duration_ms: 1, num_turns: 1 };
  task.completed = true;
})()) as unknown as typeof query;
const production = createClaudeBackend({ brainPath: root, ...(delayedIdentity ? { queryFn, listSessionsFn: (async () => []) as never } : {}), allowedTools: ["Read", "mcp__brain-ui__brain_add", ...(action === "permitted" ? ["mcp__brain-ui__write_file"] : [])] });
const scriptedBackend = makeFakeBackend({ id: "fake", capabilities: { permissions: true }, startTurn: async req => {
  const task: typeof tasks[number] = { prompt: req.prompt, started: true, completed: false }; tasks.push(task);
  if (delayedIdentity) await identityReady;
  req.bridge.emit({ type: "session_info", sessionId: backendSession, isNew: !req.sessionId });
  // The same bridge and production policy as a typed task, never a voice executor.
  task.read = (await req.bridge.readBrainBase!("notes/departure-signal.md")).content;
  await barrier;
  if (req.signal.aborted) return;
  task.applied = await req.bridge.applyBrain!({ operation: "write", path: tasks.length === 1 ? "notes/contextual-raft.md" : `notes/contextual-raft-${tasks.length}.md`, content: "Odysseus repairs the raft.\n", expectedBaseHash: null });
  req.bridge.emit({ type: "text_delta", text: task.read + " The host task has finished." });
  req.bridge.emit({ type: "result", sessionId: backendSession, outcome: "success", isError: false, durationMs: 1, numTurns: 1 });
  task.completed = true;
} });
scriptedBackend.brainApplicationPolicy = production.brainApplicationPolicy;
const backend = delayedIdentity ? production : scriptedBackend;
if (delayedIdentity) {
  const start = production.startTurn.bind(production);
  production.startTurn = req => { activeRequest = req; return start(req); };
}
let historyReads=0;
// Hold ordinary UI restoration independently of the authorized live snapshot.
// The latter must complete before the provider can reach its opening barrier.
if (holdOpening) backend.getHistory = () => ++historyReads === 1 ? new Promise((_, reject) => { pendingHistory.push(reject); }) : Promise.resolve([]);
const provider = engine === "gemini" ? createGeminiConversationProvider("keyless-odyssey-placeholder") : createGptLiveConversationProvider("keyless-odyssey-placeholder");
const open = provider.open.bind(provider);
provider.open = async (...args) => {
  if (holdOpening && !opening) { opening = true; await openingReady; }
  const session = await open(...args); providerOpens++;
  const close = session.close.bind(session);
  session.close = () => { providerCloses++; return close(); };
  return session;
};
const catalog = createSessionCatalog(() => db);
if (!missingSession) {
  catalog.persistSessionStub("odysseus-ithaca", "Odysseus prepares the voyage.", null, backend.id);
  await catalog.settled?.();
}
let holdStartValidation=false;
if (holdValidation) {
  const settled = catalog.settled!.bind(catalog);
  catalog.settled = async () => {
    validationCalls++;
    // Hold admission for the explicitly dispatched start, not an incidental
    // ordinal of storage reads (startup now has its own canonical read).
    if (holdStartValidation) { holdStartValidation=false; validationHeld = true; await validationReady; }
    await settled();
  };
}
const host = new WsHost({ brainPath: root, registry: createStaticBackendRegistry([backend], backend.id), catalog,
  applicationPlanner: boundaryPlanner(createHostBoundary({ brainPath: root, dbPath: join(state, "ui.db"), nativeManager: createNativeBrainManagerClient(native.nativeBrain) })), isPrincipalAuthorized: () => true,
  conversationProvider: provider });
const handlers = createWsHandlers(host, testPrincipal());
const frames: ServerMessage[] = [];
// #3263: the latest `conversation_work` receipt the host sent for each request.
// A task's result text reaches the client before the host settles the work:
// settlement waits for the turn's index refresh, egress and journal
// finalization, and delivery then waits for the provider's acknowledgement.
// A step with `settledWork` waits on that actual publication, not elapsed time.
const receipts = new Map<string, { state: string; delivery: string }>();
const receiptWaiters = new Set<() => void>();
const workSettled = () => receipts.size > 0 && [...receipts.values()].every(r => r.state !== "queued" && r.state !== "running" && r.delivery !== "pending");
const ws = { send: (data: string) => {
  const frame = JSON.parse(data) as ServerMessage; frames.push(frame);
  if (frame.type === "conversation_work") { receipts.set(frame.requestId, frame); for (const wake of receiptWaiters) wake(); }
} } as WSContext;
/** Failure maximum only: below the 15 s browser test timeout, so the unchanged
 * client assertion reports the receipt it actually holds instead of a hang. */
const awaitSettledWork = (deadlineMs = 5000) => new Promise<"settled" | "deadline">(resolve => {
  if (workSettled()) return resolve("settled");
  const finish = (result: "settled" | "deadline") => { clearTimeout(timer); receiptWaiters.delete(wake); resolve(result); };
  const wake = () => { if (workSettled()) finish("settled"); };
  const timer = setTimeout(() => finish("deadline"), deadlineMs);
  receiptWaiters.add(wake);
});
await handlers.onOpen(undefined as never, ws);
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const request = ++requests, began = performance.now(); trace(`req ${request} begin`);
  const body = await req.json() as { client: unknown[]; provider: unknown[]; release?: boolean; identify?: boolean; failHistory?: boolean; releaseOpening?: boolean; releaseValidation?: boolean; settledWork?: boolean };
  for (const frame of body.client) {
    if(holdValidation && !validationHeld && (frame as {type?:string}).type === "conversation_start") holdStartValidation=true;
    handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    await Promise.resolve(); // run this frame's actual dispatch before the next
  }
  await Bun.sleep(10); // transport drain only; task completion requires the explicit barrier
  for (const frame of body.provider) remote!.send(JSON.stringify(frame));
  if (body.failHistory) for (const reject of pendingHistory.splice(0)) reject(new Error("Odysseus history is temporarily unreadable."));
  if (body.releaseOpening) releaseOpening();
  if (body.releaseValidation) releaseValidation();
  if (body.identify) identify();
  if (body.release) release();
  // Kept, pacing only: the reply is a snapshot, and tests poll "step" until
  // their condition holds, so this drain only batches more frames into it.
  await Bun.sleep(10);
  const settledWork = body.settledWork ? await awaitSettledWork() : undefined;
  const reply = Response.json({ settledWork, frames: frames.splice(0), sent: sent.splice(0), tasks, released, opening, validationHeld, validationCalls, historyPending: pendingHistory.length > 0, providerOpens, providerCloses, missingChatExists: catalog.hasSession!("odysseus-ithaca"), effect: existsSync(join(root, "notes/contextual-raft.md")) });
  trace(`req ${request} end ${Math.round(performance.now() - began)}ms`);
  return reply;
} });
process.on("SIGTERM", async () => { noteLag(); trace("stopping"); releaseValidation(); releaseOpening(); release(); await host.close(); for (const reject of pendingHistory.splice(0)) reject(new Error("Odysseus history fixture closed.")); db.close(); await native.close(); remote?.close(); upstream.stop(true); server.stop(true); rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); process.exit(0); });
console.log(JSON.stringify({ url: `http://127.0.0.1:${server.port}` }));
