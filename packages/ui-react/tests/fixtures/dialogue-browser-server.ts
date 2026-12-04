import { storageDeadlineClock } from "../../../ui-server/tests/helpers/storage-deadline-clock.js";
import { workerHostBoundary } from "../../../host-runtime/src/server/worker-launcher.js";
// Scripted in-process inference launches no worker. Containment has separate
// native proof; keep actual host admission, adapters and storage here.
workerHostBoundary.probe = () => ({ ok: true });
/** Durable transcript fixture: real adapters, host, SQLite file/write worker; inference is scripted. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../../../ui-server/src/db/client.js";
import { openSqliteWriter } from "../../../ui-server/src/db/write-worker.js";
import { createOffloopActivityStore } from "../../../ui-server/src/activity/store-writes.js";
import { createSessionCatalog } from "../../../ui-server/src/ws/session-catalog.js";
import { createStaticBackendRegistry } from "../../../ui-server/src/agent/backend.js";
import { WsHost } from "../../../ui-server/src/ws/host.js";
import { createWsHandlers } from "../../../ui-server/src/ws/connection.js";
import { createGeminiConversationProvider } from "../../../ui-server/src/voice/gemini-conversation.js";
import { createGptLiveConversationProvider } from "../../../ui-server/src/voice/gpt-live-conversation.js";
import { makeFakeBackend } from "../../../ui-server/tests/helpers/fake-backend.js";
import { testPrincipal } from "../../../ui-server/tests/helpers/principal.js";
import type {
  SessionHistoryMessage,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { WSContext } from "../../../ui-server/src/ws/clients.js";
const root = mkdtempSync(join(tmpdir(), "odysseus-dialogue-browser-"));
const dbPath = join(root, "ui.db");
let db = createUiDb(dbPath),
  writer = openSqliteWriter(db);
let engine = process.argv[2] === "gemini" ? "gemini" : "gpt";
let frames: ServerMessage[] = [];
const sent: unknown[] = [],
  ingress: unknown[] = [];
let tasks = 0;
let providerOpens=0;
let quotaApplied = false, pressureApplied = false;
let heldWrites: {control:Int32Array;done:Promise<unknown>;channel:{close():Promise<void>}}|undefined;
let deadlineClock:ReturnType<typeof storageDeadlineClock>|undefined;
async function releaseHeldWrites() {
  if (!heldWrites) return;
  Atomics.store(heldWrites.control,0,1);Atomics.notify(heldWrites.control,0);
  await heldWrites.done;await heldWrites.channel.close();heldWrites=undefined;
  deadlineClock?.restore();deadlineClock=undefined;
}
let complete: (() => void) | undefined;
let emitPrefix: ((text:string)=>void) | undefined;
const history: SessionHistoryMessage[] = [];
let backendTailQuota = false, multipart = false, failResult = false;
let FACT = "The departure signal is a bronze owl.";
const backend = makeFakeBackend({
  id: "fake",
  startTurn: async (req) => {
    tasks++;
    req.bridge.emit({
      type: "session_info",
      sessionId: "odysseus-ithaca",
      isNew: !req.sessionId,
    });
    history.push({ role: "user", content: req.prompt, toolCalls: [] });
    let prefix=""; emitPrefix=text=>{prefix+=text;req.bridge.emit({type:"text_delta",text});};
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
    if(failResult){failResult=false;throw Error("The Ithaca calculation failed.");}
    const failTail=backendTailQuota, useMultipart=multipart, reply=FACT;
    const first = useMultipart ? "The mast is ready. " : "";
    if (useMultipart) {
      req.bridge.emit({ type: "text_delta", text: first });
      req.bridge.emit({ type: "tool_use_start", toolUseId: "mast-read", toolName: "Read" });
    }
    await host.historySettled();
    if (failTail) {
      const controls = await import("../../../ui-server/tests/helpers/dialogue-test-writes.js");
      const q = writer.channel({url:controls.url,setup:controls.setup},{});
      await q.call("quota"); await q.close(); quotaApplied = true;
    }
    req.bridge.emit({ type: "text_delta", text: reply });
    if (useMultipart) {
      const {buildSessionHistory} = await import("../../../ui-backend-claude/src/history.js");
      const getNative = (async () => [{type:"assistant",uuid:"mast-native-answer",message:{content:[{type:"text",text:first},{type:"tool_use",id:"mast-read",name:"Read",input:{path:"notes/mast.md"}},{type:"text",text:reply}]}}]) as unknown as Parameters<typeof buildSessionHistory>[1];
      history.push(...await buildSessionHistory("odysseus-ithaca",getNative,root));
    } else history.push({ role: "assistant", content: prefix+reply, toolCalls: [] });
    req.bridge.emit({
      type: "result",
      sessionId: "odysseus-ithaca",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
  },
});
backend.getHistory = async (id) => (id === "odysseus-ithaca" ? history : []);
let remote: Bun.ServerWebSocket<undefined> | undefined;
const upstream = Bun.serve<undefined>({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response(null, { status: 400 });
  },
  websocket: {
    open(ws) {
      remote = ws;
    },
    message(ws, bytes) {
      const m = JSON.parse(String(bytes));
      sent.push(m);
      if (m.setup) ws.send(JSON.stringify({ setupComplete: {} }));
      if (m.type === "session.start")
        ws.send(
          JSON.stringify({
            type: "session.started",
            session: {
              id: "ithaca-live",
              model: "gpt-live-1",
              store: false,
              delegation: { type: "client" },
            },
          })
        );
      if (
        m.type === "session.thinking.append" ||
        m.type === "session.commentary.append"
      )
        ws.send(
          JSON.stringify({
            type: m.type + "ed",
            event_id: crypto.randomUUID(),
            client_event_id: m.event_id,
            start_ms: 3000,
            end_ms: 3000,
          })
        );
      if (m.type === "session.close")
        ws.send(
          JSON.stringify({ type: "session.closed", reason: "close_requested" })
        );
    },
  },
});
const Native = WebSocket as unknown as new (
  url: string,
  options?: Bun.WebSocketOptions
) => WebSocket;
Object.defineProperty(globalThis, "WebSocket", {
  configurable: true,
  value: class extends Native {
    constructor(_url: string, options?: Bun.WebSocketOptions) {
      super(`ws://127.0.0.1:${upstream.port}`, options);
    }
  },
});
function makeHost() {
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer, store: createOffloopActivityStore(db, writer), pricing: { resolve: () => null },
  });
  // Exercise an actual durable catalog without optional task/epoch recovery.
  if (process.argv[5] === "no-native-history") {
    catalog.saveConversationTask = undefined;
    catalog.saveConversationEpoch = undefined;
  }
  const provider=engine === "gemini" ? createGeminiConversationProvider("keyless-odyssey-placeholder") : createGptLiveConversationProvider("keyless-odyssey-placeholder");
  const open=provider.open.bind(provider);provider.open=(...args)=>{providerOpens++;return open(...args);};
  return new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], "fake"),
    catalog,
    isPrincipalAuthorized: () => true,
    conversationProvider: provider,
  });
}
let host = makeHost(),
  handlers = createWsHandlers(host, testPrincipal());
function fixtureSocket(){const sink=frames;return {send:(data:string)=>sink.push(JSON.parse(data))} as WSContext;}
let ws=fixtureSocket();
let parallel: {handlers:ReturnType<typeof createWsHandlers>;ws:WSContext;frames:ServerMessage[]}|undefined;
await handlers.onOpen(undefined as never, ws);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const body = (await req.json()) as {
      client?: unknown[];
      holdWrites?:boolean; expireWrites?:boolean; releaseWrites?:boolean;
      provider?: unknown[];
      release?: boolean;
      quota?: boolean;
      pressure?: boolean;
      finishDuring?: number;
      resultText?: string;
      backendTailQuota?: boolean;
      multipart?: boolean;
      backendPrefix?: string;
      seedLegacyVoice?: boolean;
      seedTypedHistory?: boolean;
      takeover?: boolean;
      parallelStarts?: boolean;
      parallelLeave?: boolean;
      restart?: boolean;
      engine?: string;
      failSource?: boolean;
      failResult?: boolean;
      evictReceipts?: boolean;
    };
    if(body.releaseWrites) await releaseHeldWrites();
    if(body.holdWrites){
      const controls=await import("../../../ui-server/tests/helpers/dialogue-test-writes.js");
      const channel=writer.channel(controls,{}),control=new Int32Array(new SharedArrayBuffer(8));
      const done=channel.call("holdUntilReleased",control);heldWrites={channel,control,done};
      const end=Date.now()+2000;while(!Atomics.load(control,1)){if(Date.now()>end)throw Error("browser writer did not hold");await Bun.sleep(1);}
      deadlineClock=storageDeadlineClock();
    }
    if (body.restart) {
      await closeHost();
      await writer.close();
      quotaApplied = false; pressureApplied = false;
      db.close();
      db = createUiDb(dbPath);
      writer = openSqliteWriter(db);
      if (body.engine) engine = body.engine;
      host = makeHost();
      handlers = createWsHandlers(host, testPrincipal());
      await handlers.onOpen(undefined as never, ws);
    }
    if(body.failSource)db.exec("CREATE TRIGGER fail_contextual_source BEFORE INSERT ON message_sources WHEN NEW.source='voice-context' BEGIN SELECT RAISE(FAIL,'fictional source write unavailable'); END;");
    if(body.evictReceipts){
      const row=db.query("SELECT receipt FROM conversation_tasks WHERE receipt IS NOT NULL ORDER BY rowid LIMIT 1").get() as {receipt:string};
      const receipt=JSON.parse(row.receipt);
      for(let i=0;i<65;i++)await host.catalog.saveConversationTask!(testPrincipal().id,{...receipt,nativeHandle:`retained-${i}`,taskId:`retained-${i}`,requestId:`retained-${i}`});
    }
    if(body.takeover){frames=[];ws=fixtureSocket();handlers=createWsHandlers(host,testPrincipal());await handlers.onOpen(undefined as never,ws);}
    if(body.parallelStarts && body.client?.some(frame=>(frame as {type?:string}).type==="conversation_start")){const sink:ServerMessage[]=[];parallel={handlers:createWsHandlers(host,testPrincipal()),ws:{send:(data:string)=>sink.push(JSON.parse(data))} as WSContext,frames:sink};await parallel.handlers.onOpen(undefined as never,parallel.ws);parallel.handlers.onMessage({data:JSON.stringify({type:"client_hello",protocolRev:5,capabilities:{sessionDialogue:true}})} as MessageEvent,parallel.ws);}
    for (const frame of body.client ?? []) {
      handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
      if(body.parallelStarts && (frame as {type?:string}).type==="conversation_start") parallel!.handlers.onMessage({data:JSON.stringify({...frame as object,requestId:"pylos-parallel",disclosed:host.conversations!.profile(true)})} as MessageEvent,parallel!.ws);
    }
    if(body.parallelLeave && parallel){const opened=parallel.frames.find(f=>f.type==="conversation_opened");if(opened?.type!=="conversation_opened")throw Error("Parallel conversation did not open");parallel.handlers.onMessage({data:JSON.stringify({type:"conversation_stop",conversationId:opened.conversationId})} as MessageEvent,parallel.ws);}
    // Kept, pacing only: each client frame's dispatch starts on a microtask
    // and has no completion handle (createWsHandlers onMessage). The browser
    // tests poll "step" replies until their condition holds, so this drain
    // only lets one reply carry the frames' effects; it decides no outcome.
    await Bun.sleep(10);
    if(body.backendPrefix) emitPrefix?.(body.backendPrefix);
    if (body.seedTypedHistory) {
      if (history.length) throw Error("Typed history fixture must be seeded once before work");
      history.push({role:"user",content:"Plan Telemachus's crossing.",toolCalls:[]}, {role:"assistant",content:"Keep the blue sail ready.",toolCalls:[]});
      host.catalog.persistSessionStub("odysseus-ithaca","Plan Telemachus's crossing.",null,"fake");
      host.catalog.recordMessageSource!("odysseus-ithaca","Plan Telemachus's crossing.","typed");
      await host.catalog.settled?.();
    }
    if(body.seedLegacyVoice) await host.catalog.saveConversationEpoch!({id:"old-voice",principalId:testPrincipal().id,epoch:1,sessionId:"odysseus-ithaca"});
    let releaseQuota: (() => Promise<void>) | undefined;
    if (body.pressure) pressureApplied=true;
    if (body.quota || body.pressure) {
      const controls = await import(
        "../../../ui-server/tests/helpers/dialogue-test-writes.js"
      );
      const q = writer.channel(
        { url: controls.url, setup: controls.setup },
        {}
      );
      if (body.quota) { await q.call("quota"); quotaApplied = true; }
      const control = new Int32Array(new SharedArrayBuffer(8));
      const hold = q.call("hold", control);
      const deadline = Date.now() + 2000;
      while (!Atomics.load(control, 1)) {
        if (Date.now() > deadline)
          throw Error("quota writer did not enter hold");
        await Bun.sleep(1);
      }
      releaseQuota = async () => {
        Atomics.store(control, 0, 1);
        Atomics.notify(control, 0);
        await hold;
        await q.close();
      };
    }
    let delivered=0;
    for (const frame of body.provider ?? []) {
      // Kept, pacing for the interleaving under test: the task completes during
      // delivery, between two provider frames. Tests poll for the outcome.
      if(body.finishDuring===delivered){if(body.resultText)FACT=body.resultText;complete?.();await Bun.sleep(5);}
      ingress.push(frame);delivered++;
      if (remote?.readyState === WebSocket.OPEN) remote.send(JSON.stringify(frame));
      // Pace transport consumption while the real writer remains held, so
      // pressure reaches the journal rather than the adapter's event queue.
      if (body.pressure || body.finishDuring!==undefined) await Bun.sleep(1);
    }
    if (body.resultText) FACT=body.resultText;
    backendTailQuota=body.backendTailQuota===true; multipart=body.multipart===true;
    failResult=body.failResult===true;
    if (body.release) complete?.();
    // Kept, pacing under the held writer, as above: the adapter consumes these
    // frames while the quota or pressure hold is still in place. Tests poll
    // for the outcome; historySettled below is the barrier when no writes are held.
    await Bun.sleep(20);
    await releaseQuota?.();
    if(body.expireWrites){deadlineClock?.expire();await new Promise<void>(resolve=>setImmediate(resolve));}
    if(!heldWrites) await host.historySettled();
    const rows = db
      .query(
        "SELECT sequence,owner_id,identity,payload FROM dialogue_records ORDER BY sequence"
      )
      .all();
    return Response.json({
      frames: frames.splice(0),
      sent: sent.splice(0),
      ingress,
      rows,
      tasks, providerOpens, activeTurn:host.coordinator.isTurnActive(),
      firstReceiptState:db.query("SELECT json_extract(receipt,'$.state') AS state FROM conversation_tasks ORDER BY rowid LIMIT 1").get(),
      carrier:history.find(m=>m.role==="user")?.content,
      contextualSources:(db.query("SELECT COUNT(*) AS n FROM message_sources WHERE source='voice-context'").get() as {n:number}).n,
      nativeAssistantCount:history.filter(m=>m.role==="assistant").length,
      receiptCounts:db.query("SELECT COUNT(*) AS identities,COUNT(receipt) AS retained FROM conversation_tasks").get(),
      parallelFrames:parallel?.frames,
      conversations:db.query("SELECT id,epoch,closed FROM dialogue_conversations ORDER BY id").all(),
      owners:db.query("SELECT id,coverage FROM dialogue_owners ORDER BY id").all(),
      dbPath,
    });
  },
});
async function closeHost() {
  try {
    await host.close();
  } catch (error) {
    const expected = error instanceof Error &&
      (quotaApplied && /full/i.test(error.message) || pressureApplied && error.message === "Dialogue pending writes exceeded their bound");
    if (!expected && !(error instanceof Error && error.name==="StorageSettlementIndeterminate")) throw error;
  }
}
process.on("SIGTERM", async () => {
  await releaseHeldWrites();
  complete?.();
  await Promise.allSettled([...host.turnTasks]);
  await closeHost();
  await writer.close();
  db.close();
  remote?.close();
  upstream.stop(true);
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
});
console.log(JSON.stringify({ url: `http://127.0.0.1:${server.port}` }));
