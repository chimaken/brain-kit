import { usageEvents } from "../../ui-backend-claude/tests/helpers/usage-events.js";
import { mockWorkerHostForSdkStream } from "../../ui-backend-claude/tests/helpers/worker-host";
import { until } from "../../../tests/helpers/until";
mockWorkerHostForSdkStream();
/**
 * Session handoff (#61), through the real socket path and both real
 * backend adapters with keyless scripted runtimes: Claude's SDK `query` is a
 * generator, pi's runtime is a scripted session. Covers creation, the
 * idempotent key under a dropped acknowledgement, failed creation and retry,
 * a pending approval that stays on its source, and the preparation run's
 * attribution.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AgentBackend, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

import { createClaudeBackend } from "../../ui-backend-claude/src/backend";
import { createPiBackend, type PiSessionLike } from "../../ui-backend-pi/src/backend";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createActivityStore, type ActivityStore } from "../src/activity/store";
import { createActivityStream, type ActivityStream } from "../src/activity/stream";
import { createRuntimeStatus } from "../src/activity/runtime-status";
import { createUiDb } from "../src/db/client";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { throughTurns } from "../src/ws/handoff";
import { refuseUnlinkedHandoff } from "../src/ws/handoff-links";
import { setup as notePrintWrites } from "../src/google/note-prints";
import type { ProviderExposure } from "../src/brain/governance-policy";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { testPrincipal } from "./helpers/principal";

type Frame = Record<string, any>;

function socket(): WSContext & { frames: Frame[]; drop: boolean } {
  const s = {
    frames: [] as Frame[],
    drop: false,
    readyState: 1,
    close: () => {},
    send(data: string) {
      if (!s.drop) s.frames.push(JSON.parse(data));
    },
  };
  return s as unknown as WSContext & { frames: Frame[]; drop: boolean };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** What one scripted runtime saw and how it should behave next. */
interface Script {
  prompts: string[];
  autonomous: boolean[];
  /** Fail the next interactive start before the runtime names a session. */
  failNext: boolean;
  /** Hold the next interactive start before it names a session. */
  hold?: Promise<void>;
  /** The preparation run's reply, cost (undefined = unknown) and pause. */
  summary: string;
  summaryCost?: number;
  summaryHold?: Promise<void>;
  /** Raise a permission request on the next interactive turn. */
  askPermission: boolean;
  sessions: number;
}

function newScript(): Script {
  return {
    prompts: [],
    autonomous: [],
    failNext: false,
    summary: "Odysseus is sailing home to Ithaca.",
    summaryCost: 0.03,
    askPermission: false,
    sessions: 0,
  };
}

/** Claude with its SDK query replaced by a generator: no network, no key. */
function claudeAdapter(brainPath: string, script: Script, sourceHistory: unknown[]): AgentBackend {
  const queryFn = ((params: { options?: Options }) =>
    (async function* () {
      // The prompt stays unread: reading it would run the subscription gate,
      // which needs a real CLI handshake. `counted` records what was handed over.
      const nonpersistent = params.options?.persistSession === false;
      script.autonomous.push(nonpersistent);
      if (nonpersistent) {
        yield { type: "system", subtype: "init", session_id: "claude-prep" };
        await script.summaryHold;
        yield {
          type: "stream_event",
          session_id: "claude-prep",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: script.summary },
          },
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: "claude-prep",
          duration_ms: 1,
          num_turns: 1,
          ...(script.summaryCost !== undefined ? { total_cost_usd: script.summaryCost } : {}),
        };
        return;
      }
      await script.hold;
      if (script.failNext) {
        script.failNext = false;
        throw new Error("Claude runtime refused to start");
      }
      const id = `claude-${++script.sessions}`;
      yield { type: "system", subtype: "init", session_id: id };
      if (script.askPermission) {
        script.askPermission = false;
        await params.options!.canUseTool!("mcp__brain__write", { path: "plans/ithaca.md" }, {
          signal: new AbortController().signal,
          toolUseID: "source-write",
        } as never);
      }
      yield {
        type: "stream_event",
        session_id: id,
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Continuing." } },
      };
      yield* usageEvents(id, "claude-probe", 1000, 0);
      yield {
        type: "result",
        subtype: "success",
        session_id: id,
        total_cost_usd: 0.01,
        duration_ms: 1,
        num_turns: 1,
        modelUsage: {
          "claude-probe": {
            inputTokens: 1000,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      };
    })()) as unknown as typeof query;
  return createClaudeBackend({
    brainPath,
    queryFn,
    listSessionsFn: (async () => []) as never,
    getSessionMessagesFn: (async () => sourceHistory) as never,
  });
}

/** pi with its runtime replaced by scripted sessions: no network, no key. */
function piAdapter(brainPath: string, script: Script): AgentBackend {
  const session = (id: string): PiSessionLike => {
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    let cost = 0;
    return {
      sessionId: id,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async prompt(text: string) {
        script.prompts.push(text);
        script.autonomous.push(false);
        for (const listener of listeners)
          listener({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "Continuing.", contentIndex: 0 },
          } as unknown as AgentSessionEvent);
        cost = 0.02;
      },
      async abort() {},
      getSessionStats: () => ({ cost }),
      dispose() {},
    };
  };
  return createPiBackend({
    brainPath,
    sessionDir: join(brainPath, ".pi-sessions"),
    model: "anthropic/claude-sonnet-4-6",
    sessionFactory: {
      newSession: async () => {
        await script.hold;
        if (script.failNext) {
          script.failNext = false;
          throw new Error("pi runtime refused to start");
        }
        return session(`pi-${++script.sessions}`);
      },
      openSession: async () => {
        throw new Error("fixture does not resume");
      },
    },
  } as never);
}

/** Count the starts that reach each real adapter. */
function counted(backend: AgentBackend, starts: StartTurnRequest[]): AgentBackend {
  return {
    ...backend,
    startTurn: (req) => {
      starts.push(req);
      return backend.startTurn(req);
    },
  };
}

interface Rig {
  readonly host: WsHost;
  /** A new host on the same database, catalog and backends: everything the process held is gone. */
  restart(): void;
  db: ReturnType<typeof createUiDb>;
  store: ActivityStore;
  stream: ActivityStream;
  brain: string;
  scripts: { claude: Script; pi: Script };
  starts: { claude: StartTurnRequest[]; pi: StartTurnRequest[] };
  open(): WSContext & { frames: Frame[]; drop: boolean };
  send(ws: WSContext, frame: Frame): void;
  close(ws: WSContext): void;
}

let teardown: (() => void) | null = null;
afterEach(() => {
  teardown?.();
  teardown = null;
});

const SOURCE_HISTORY = [
  { type: "user", uuid: "source-user-1", message: { content: "Plan the return to Ithaca." } },
  {
    type: "assistant",
    uuid: "source-assistant-1",
    message: {
      model: "fixture",
      content: [{ type: "text", text: "Sail past the Sirens, then Scylla." }],
    },
  },
  { type: "user", uuid: "source-user-2", message: { content: "Who keeps the house meanwhile?" } },
  {
    type: "assistant",
    uuid: "source-assistant-2",
    message: { model: "fixture", content: [{ type: "text", text: "Penelope, with Telemachus." }] },
  },
];

interface RigOptions {
  cap?: number;
  /** Exercise host recording with a controlled backend terminal path. */
  startTurn?: (request: StartTurnRequest) => Promise<void>;
  /** Hold the provider roster read (billing resolution) until released. */
  rosterHold?: () => Promise<void> | undefined;
  /** What earlier turns of each session showed provider recipients (#2695); no other admission runs. */
  exposures?: (sessionIds: readonly string[]) => ProviderExposure[];
  /** Whether a session's history may hold a folder hidden from a run with no proven recipient (#2726). */
  unprovenHistory?: (sessionId: string) => boolean;
  /** Replace the catalog's handoff write. */
  recordHandoff?: (
    fallback: NonNullable<ReturnType<typeof createSessionCatalog>["recordHandoff"]>,
  ) => ReturnType<typeof createSessionCatalog>["recordHandoff"];
  /** Give Activity the server database, so a run's recorder reads its chat's Google mark (#5537). */
  governanceDb?: boolean;
  /** Where the host keeps auth failures for /api/status. */
  runtime?: ReturnType<typeof createRuntimeStatus>;
  /** The host's turn timeout. */
  turnTimeoutMs?: number;
}

function rig(options: RigOptions = {}): Rig {
  const brain = mkdtempSync(join(tmpdir(), "brain-handoff-"));
  mkdirSync(join(brain, "plans"), { recursive: true });
  writeFileSync(join(brain, "plans", "ithaca.md"), "# Ithaca\n");
  mkdirSync(join(brain, ".git"), { recursive: true });
  writeFileSync(join(brain, ".git", "config"), "");
  const scripts = { claude: newScript(), pi: newScript() };
  const starts = { claude: [] as StartTurnRequest[], pi: [] as StartTurnRequest[] };
  const adapter = claudeAdapter(brain, scripts.claude, SOURCE_HISTORY);
  const claude = counted(
    options.startTurn ? { ...adapter, startTurn: options.startTurn } : adapter,
    starts.claude,
  );
  const pi = counted(piAdapter(brain, scripts.pi), starts.pi);
  const db = createUiDb(":memory:");
  const pricing = {
    resolve: () => ({
      input: 0.00001,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      estimate: false,
      source: "snapshot" as const,
    }),
  };
  const store = createActivityStore(db, { writer: "handoff-test", pricing });
  const stream = createActivityStream(store);
  const registry = createStaticBackendRegistry([claude, pi], "claude");
  const catalog = createSessionCatalog(() => db, undefined, undefined, { pricing, store });
  if (options.recordHandoff)
    catalog.recordHandoff = options.recordHandoff(catalog.recordHandoff!.bind(catalog));
  const makeHost = () =>
    new WsHost({
      brainPath: brain,
      isPrincipalAuthorized: (id) => id === testPrincipal().id,
      ...(options.turnTimeoutMs ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
      registry: options.rosterHold
        ? {
            ...registry,
            listAllProviders: async (o) => {
              await options.rosterHold!();
              return registry.listAllProviders(o);
            },
          }
        : registry,
      catalog,
      activity: {
        store,
        stream,
        ...(options.governanceDb ? { governanceDb: db } : {}),
        ...(options.runtime ? { runtime: options.runtime } : {}),
      },
      maxConcurrentSessions: () => options.cap ?? 4,
      ...(options.exposures || options.unprovenHistory
        ? {
            governedTurns: {
              exposures: async (ids: readonly string[]) => (options.exposures ?? (() => []))(ids),
              unprovenHistory: async (id: string) => (options.unprovenHistory ?? (() => false))(id),
              async bindSession() {},
              refresh() {},
              async close() {},
              async begin(): Promise<never> {
                throw new Error("No turn is admitted in this rig");
              },
              facts(): never {
                throw new Error("No turn is admitted in this rig");
              },
            },
          }
        : {}),
    });
  let host = makeHost();
  // One handler set per socket: each owns its connection state, like a real upgrade.
  const handlersFor = new Map<WSContext, ReturnType<typeof createWsHandlers>>();
  teardown = () => {
    host.close();
    stream.close();
    db.close();
    rmSync(brain, { recursive: true, force: true });
  };
  return {
    get host() {
      return host;
    },
    restart() {
      host.close();
      host = makeHost();
    },
    db,
    store,
    stream,
    brain,
    scripts,
    starts,
    open() {
      const ws = socket();
      const handlers = createWsHandlers(host, testPrincipal());
      handlersFor.set(ws, handlers);
      handlers.onOpen(undefined as never, ws);
      return ws;
    },
    send(ws, frame) {
      handlersFor.get(ws)!.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    },
    close(ws) {
      handlersFor.get(ws)!.onClose({ code: 1006 } as CloseEvent, ws);
    },
  };
}

/** A settled source session owned by `backendId`, as the catalog records one. */
function seedSource(r: Rig, backendId: "claude" | "pi", id = `source-${backendId}`): string {
  r.host.catalog.persistSessionStub(
    id,
    "Ithaca return",
    backendId === "claude" ? "claude" : "default",
    backendId,
  );
  r.db.prepare("UPDATE sessions SET total_cost_usd = 0.5, num_turns = 4 WHERE id = ?").run(id);
  return id;
}

function row(r: Rig, id: string) {
  return r.db
    .query(
      "SELECT id, total_cost_usd AS cost, num_turns AS turns, backend_id AS backendId, handoff_from AS handoffFrom, handoff_id AS handoffId FROM sessions WHERE id = ?",
    )
    .get(id) as {
    id: string;
    cost: number;
    turns: number;
    backendId: string;
    handoffFrom: string | null;
    handoffId: string | null;
  } | null;
}

function handoffRows(r: Rig, handoffId: string) {
  return r.db.query("SELECT id FROM sessions WHERE handoff_id = ?").all(handoffId) as {
    id: string;
  }[];
}

const PAIRS = [
  { source: "claude", destination: "claude", profile: "claude" },
  { source: "pi", destination: "pi", profile: "default" },
  { source: "claude", destination: "pi", profile: "default" },
  { source: "pi", destination: "claude", profile: "claude" },
] as const;

for (const pair of PAIRS)
  describe(`${pair.source} → ${pair.destination}`, () => {
    function chat(sourceSessionId: string, handoffId: string, extra: Frame = {}): Frame {
      return {
        type: "chat_message",
        text: "Odysseus is sailing home; Penelope keeps the house.",
        providerId: pair.profile,
        requestId: `req-${handoffId}`,
        handoff: { handoffId, sourceSessionId, references: ["plans/ithaca.md"] },
        ...extra,
      };
    }

    test("creates a distinct linked session whose first message is exactly the reviewed text plus references", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      const ws = r.open();
      r.send(ws, chat(source, "h-create-0001"));
      await until(() =>
        ws.frames.some((f) => f.type === "result" || f.code === "HANDOFF_REJECTED"),
      );
      expect(ws.frames.filter((f) => f.code === "HANDOFF_REJECTED")).toEqual([]);

      const info = ws.frames.find((f) => f.type === "session_info")!;
      expect(info.backendId).toBe(pair.destination);
      expect(info.requestId).toBe("req-h-create-0001");
      expect(info.sessionId).not.toBe(source);
      expect(r.starts[pair.destination]).toHaveLength(1);
      if (pair.source !== pair.destination) expect(r.starts[pair.source]).toHaveLength(0);
      expect(r.starts[pair.destination][0]!.sessionId).toBeUndefined();
      const expected =
        "Odysseus is sailing home; Penelope keeps the house.\n\nReferences:\n- plans/ithaca.md";
      expect(r.starts[pair.destination].map((start) => start.prompt)).toEqual([expected]);
      if (pair.destination === "pi") expect(r.scripts.pi.prompts).toEqual([expected]);

      const destination = row(r, info.sessionId)!;
      expect(destination).toMatchObject({
        backendId: pair.destination,
        handoffFrom: source,
        handoffId: "h-create-0001",
      });
      // Its own turn only: no historical totals copied across.
      expect(destination.turns).toBe(1);
      expect(destination.cost).toBeCloseTo(pair.destination === "claude" ? 0.01 : 0.02, 6);
      // The source is untouched in every field this flow could reach.
      expect(row(r, source)).toMatchObject({
        cost: 0.5,
        turns: 4,
        backendId: pair.source,
        handoffFrom: null,
        handoffId: null,
      });
      const sourceRow = r.db
        .query("SELECT source FROM message_sources WHERE session_id = ?")
        .get(info.sessionId) as { source: string } | null;
      expect(sourceRow?.source).toBe("handoff");
    });

    // #4310 F2: the destination is a new conversation and takes the requested speed.
    test("a fast handoff starts its destination at fast speed and stores it, or refuses by name on a backend without it", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      const ws = r.open();
      r.send(ws, chat(source, "h-fast-0001", { outputSpeed: "fast" }));
      await until(() => ws.frames.some((f) => f.type === "result" || f.type === "error"));
      if (pair.destination === "claude") {
        expect(
          r.starts.claude.map((start) => start.outputSpeed),
          "HANDOFF_DESTINATION_RUNS_FAST",
        ).toEqual(["fast"]);
        const info = ws.frames.find((f) => f.type === "session_info")!;
        await r.host.catalog.settled?.();
        expect(
          (
            r.db
              .query("SELECT output_speed AS speed FROM sessions WHERE id = ?")
              .get(info.sessionId) as { speed: string }
          ).speed,
          "HANDOFF_DESTINATION_STORES_FAST",
        ).toBe("fast");
      } else {
        expect(r.starts.pi, "HANDOFF_FAST_ON_PI_NEVER_STARTS").toHaveLength(0);
        expect(
          ws.frames.find((f) => f.type === "error"),
          "HANDOFF_FAST_ON_PI_NAMED",
        ).toMatchObject({ failure: { errorClass: "fast_output_unavailable" } });
      }
    });

    test("a dropped acknowledgement is recovered by status, and a retry with the same key never creates a second session or turn", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      const first = r.open();
      const greeted = first.frames.length;
      first.drop = true; // the ack and every frame after it are lost
      r.send(first, chat(source, "h-dropped-0001"));
      await until(
        () => handoffRows(r, "h-dropped-0001").length === 1 && !r.host.coordinator.isTurnActive(),
      );
      expect(first.frames).toHaveLength(greeted);
      r.close(first);

      const second = r.open();
      r.send(second, { type: "handoff_status", handoffId: "h-dropped-0001" });
      await until(() => second.frames.some((f) => f.type === "handoff_receipt"));
      const created = handoffRows(r, "h-dropped-0001")[0]!.id;
      expect(second.frames.find((f) => f.type === "handoff_receipt")).toEqual({
        type: "handoff_receipt",
        handoffId: "h-dropped-0001",
        state: "created",
        sessionId: created,
      });

      r.send(second, chat(source, "h-dropped-0001"));
      await until(() => second.frames.filter((f) => f.type === "handoff_receipt").length === 2);
      expect(second.frames.filter((f) => f.type === "handoff_receipt").at(-1)).toEqual({
        type: "handoff_receipt",
        handoffId: "h-dropped-0001",
        state: "created",
        sessionId: created,
      });
      expect(r.starts[pair.destination]).toHaveLength(1);
      expect(r.scripts[pair.destination].sessions).toBe(1);
      expect(handoffRows(r, "h-dropped-0001")).toHaveLength(1);
      expect(second.frames.some((f) => f.type === "session_info")).toBe(false);
    });

    test("a retry racing an unacknowledged creation answers pending and starts nothing", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      const held = gate();
      r.scripts[pair.destination].hold = held.promise;
      const ws = r.open();
      r.send(ws, chat(source, "h-racing-0001"));
      await until(() => r.starts[pair.destination].length === 1);
      r.send(ws, chat(source, "h-racing-0001"));
      r.send(ws, { type: "handoff_status", handoffId: "h-racing-0001" });
      await until(() => ws.frames.filter((f) => f.type === "handoff_receipt").length === 2);
      expect(ws.frames.filter((f) => f.type === "handoff_receipt").map((f) => f.state)).toEqual([
        "pending",
        "pending",
      ]);
      held.open();
      await until(() => ws.frames.some((f) => f.type === "result"));
      r.send(ws, { type: "handoff_status", handoffId: "h-racing-0001" });
      await until(() => ws.frames.filter((f) => f.type === "handoff_receipt").length === 3);
      // A status frame for the finished turn may follow the receipt, so read the last receipt itself.
      expect(ws.frames.filter((f) => f.type === "handoff_receipt").at(-1)).toMatchObject({
        type: "handoff_receipt",
        handoffId: "h-racing-0001",
        state: "created",
        sessionId: handoffRows(r, "h-racing-0001")[0]!.id,
      });
      expect(r.starts[pair.destination]).toHaveLength(1);
      expect(handoffRows(r, "h-racing-0001")).toHaveLength(1);
    });

    test("a failed creation leaves nothing behind, and Try again creates exactly one session", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      r.scripts[pair.destination].failNext = true;
      const ws = r.open();
      r.send(ws, chat(source, "h-failed-0001"));
      await until(
        () =>
          ws.frames.some((f) => f.type === "error" && f.requestId === "req-h-failed-0001") &&
          !r.host.coordinator.isTurnActive(),
      );
      expect(handoffRows(r, "h-failed-0001")).toHaveLength(0);
      r.send(ws, { type: "handoff_status", handoffId: "h-failed-0001" });
      await until(() => ws.frames.some((f) => f.type === "handoff_receipt"));
      expect(ws.frames.find((f) => f.type === "handoff_receipt")).toEqual({
        type: "handoff_receipt",
        handoffId: "h-failed-0001",
        state: "none",
      });
      expect(row(r, source)).toMatchObject({ cost: 0.5, turns: 4, handoffFrom: null });

      r.send(ws, chat(source, "h-failed-0001"));
      await until(() => ws.frames.some((f) => f.type === "result"));
      expect(handoffRows(r, "h-failed-0001")).toHaveLength(1);
      expect(r.starts[pair.destination]).toHaveLength(2);
      expect(r.scripts[pair.destination].sessions).toBe(1);
    });

    test("refuses before starting anything: unavailable profile, unknown source, unreadable or missing references, over-long text, an existing session", async () => {
      const r = rig();
      const source = seedSource(r, pair.source);
      const ws = r.open();
      const cases: Frame[] = [
        chat(source, "h-refuse-0001", { providerId: "unavailable-profile" }),
        chat("not-a-session", "h-refuse-0002"),
        chat(source, "h-refuse-0003", {
          handoff: {
            handoffId: "h-refuse-0003",
            sourceSessionId: source,
            references: [".git/config"],
          },
        }),
        chat(source, "h-refuse-0004", {
          handoff: {
            handoffId: "h-refuse-0004",
            sourceSessionId: source,
            references: ["plans/penelope.md"],
          },
        }),
        chat(source, "h-refuse-0005", {
          handoff: {
            handoffId: "h-refuse-0005",
            sourceSessionId: source,
            references: ["../outside.md"],
          },
        }),
        chat(source, "h-refuse-0006", { text: "x".repeat(4001) }),
        chat(source, "h-refuse-0007", { sessionId: source }),
      ];
      for (const frame of cases) r.send(ws, frame);
      await until(
        () => ws.frames.filter((f) => f.code === "HANDOFF_REJECTED").length === cases.length,
      );
      const messages = Object.fromEntries(
        ws.frames.filter((f) => f.code === "HANDOFF_REJECTED").map((f) => [f.requestId, f.message]),
      );
      expect(messages["req-h-refuse-0001"]).toContain("Choose an available profile");
      expect(messages["req-h-refuse-0002"]).toContain("isn't known");
      expect(messages["req-h-refuse-0003"]).toContain(".git/config");
      expect(messages["req-h-refuse-0004"]).toContain("plans/penelope.md");
      expect(messages["req-h-refuse-0005"]).toContain("../outside.md");
      expect(messages["req-h-refuse-0006"]).toContain("4000");
      expect(messages["req-h-refuse-0007"]).toContain("new chat");
      expect(r.starts.claude.length + r.starts.pi.length).toBe(0);
      expect(r.host.coordinator.handoffs.size).toBe(0);
    });
  });

describe("approvals and running work stay on the source", () => {
  test("a pending source approval is untouched by a handoff and still answerable afterwards", async () => {
    const r = rig();
    r.scripts.claude.askPermission = true;
    const ws = r.open();
    r.send(ws, { type: "chat_message", text: "Write the plan down.", providerId: "claude" });
    await until(() => ws.frames.some((f) => f.type === "tool_approval_request"));
    const source = ws.frames.find((f) => f.type === "session_info")!.sessionId as string;
    const pending = [...r.host.coordinator.pendingApprovals.values()];
    expect(pending).toHaveLength(1);
    expect(pending[0]!.turn.sessionId).toBe(source);

    r.send(ws, {
      type: "chat_message",
      text: "Write the plan down later.",
      providerId: "default",
      requestId: "req-approve",
      handoff: { handoffId: "h-approval-0001", sourceSessionId: source, references: [] },
    });
    await until(
      () => handoffRows(r, "h-approval-0001").length === 1 && r.host.coordinator.running.size === 1,
    );
    // Same request, same turn, still pending; nothing of it reached pi.
    expect([...r.host.coordinator.pendingApprovals.values()]).toEqual(pending);
    expect(r.scripts.pi.prompts).toEqual(["Write the plan down later."]);
    expect(
      ws.frames.filter((f) => f.type === "tool_approval_request").map((f) => f.sessionId),
    ).toEqual([source]);

    r.send(ws, {
      type: "tool_denial",
      toolUseId: "source-write",
      message: "Not yet.",
      turnId: pending[0]!.turnId,
    });
    await until(() => !r.host.coordinator.isTurnActive());
    expect(r.host.coordinator.pendingApprovals.size).toBe(0);
  });
});

describe("handoff preparation", () => {
  test("runs one nonpersistent, toolless summary on the source's backend, attributed and priced on the source", async () => {
    const r = rig();
    const source = seedSource(r, "claude");
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-prepare-0001",
      sourceSessionId: source,
      turns: 1,
    });
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    const draft = ws.frames.find((f) => f.type === "handoff_draft")!;
    expect(draft).toMatchObject({
      handoffId: "h-prepare-0001",
      state: "ready",
      text: "Odysseus is sailing home to Ithaca.",
      costUsd: 0.03,
    });

    expect(r.starts.claude).toHaveLength(1);
    const start = r.starts.claude[0]!;
    expect(start.sessionId).toBeUndefined();
    expect(start.autonomous).toMatchObject({
      origin: "autonomous",
      persistence: "none",
      allowedTools: [],
    });
    expect(start).toMatchObject({
      enforceAllowedTools: true,
      noGrantSurface: true,
      profileId: "claude",
    });
    expect(r.scripts.claude.autonomous).toEqual([true]);
    // The snapshot boundary: only the first turn reaches the model.
    expect(start.prompt).toContain("Plan the return to Ithaca.");
    expect(start.prompt).toContain("Sail past the Sirens");
    expect(start.prompt).not.toContain("Penelope");
    expect(r.starts.pi).toHaveLength(0);

    // One run on the source session, named for what it was, with its cost.
    const run = r.db
      .query(
        "SELECT name, session_id AS sessionId, cost_usd AS cost, outcome, failure_reason AS failureReason FROM activity_run_rollups WHERE run_id = ?",
      )
      .get(draft.runId) as {
      name: string;
      sessionId: string;
      cost: number | null;
      outcome: string;
      failureReason: string | null;
    } | null;
    expect(run).toEqual({
      name: "handoff preparation",
      sessionId: source,
      cost: 0.03,
      outcome: "success",
      failureReason: null,
    });
    // The cost joins the source's total; it is not a turn of its conversation.
    expect(row(r, source)).toMatchObject({ turns: 4 });
    expect(row(r, source)!.cost).toBeCloseTo(0.53, 6);
    expect(r.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  test("a conversation that showed provider folders gets no drafted summary, since the summary route proves no recipient (#2695)", async () => {
    const r = rig({
      exposures: (ids) =>
        ids.includes("source-claude")
          ? [{ recipient: "anthropic", visible: ["me"], hidden: [] }]
          : [],
    });
    const source = seedSource(r, "claude");
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-exposed-0001",
      sourceSessionId: source,
      turns: 1,
    });
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    expect(
      ws.frames.find((f) => f.type === "handoff_draft"),
      "EXPOSED_SOURCE_SUMMARY_REFUSED",
    ).toMatchObject({
      handoffId: "h-exposed-0001",
      state: "failed",
      message: expect.stringContaining("reserves for anthropic"),
    });
    expect(r.starts.claude, "EXPOSED_SOURCE_SUMMARY_NEVER_RUNS").toHaveLength(0);
  });

  test("a chat whose history the server cannot prove kept provider folders hidden gets no drafted summary (#2726)", async () => {
    const asked: string[] = [];
    const r = rig({
      unprovenHistory: (id) => {
        asked.push(id);
        return true;
      },
    });
    const source = seedSource(r, "claude");
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-unproven-0001",
      sourceSessionId: source,
      turns: 1,
    });
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    expect(
      ws.frames.find((f) => f.type === "handoff_draft"),
      "UNPROVEN_SOURCE_SUMMARY_REFUSED",
    ).toMatchObject({
      handoffId: "h-unproven-0001",
      state: "failed",
      message: expect.stringContaining("Start a new conversation instead"),
    });
    expect(r.starts.claude, "UNPROVEN_SOURCE_SUMMARY_NEVER_RUNS").toHaveLength(0);
    expect(asked, "SUMMARY_ASKS_FOR_THE_SOURCE_LINEAGE").toEqual([source]);
  });

  test.each(["throw", "empty", "result", "error frame"] as const)(
    "a failed %s handoff records the message sent to its client",
    async (mode) => {
      const message = "The fictional summary provider failed.";
      const r = rig({
        startTurn: async ({ bridge }) => {
          if (mode === "throw") throw new Error(message);
          if (mode === "error frame")
            bridge.emit({ type: "error", code: "BACKEND_ERROR", message });
          bridge.emit({
            type: "result",
            sessionId: "summary",
            durationMs: 1,
            numTurns: 1,
            isError: mode === "result",
            outcome: mode === "result" ? "error" : "success",
            ...(mode === "result" ? { failure: { errorClass: "server_error", message } } : {}),
          });
        },
      });
      const source = seedSource(r, "claude");
      const ws = r.open();
      r.send(ws, {
        type: "handoff_prepare",
        handoffId: "h-failure-0001",
        sourceSessionId: source,
        turns: 1,
      });
      await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
      const draft = ws.frames.find((f) => f.type === "handoff_draft")!;
      expect(draft).toMatchObject({
        state: "failed",
        message: mode === "empty" ? "The summary came back empty." : message,
      });
      expect(
        r.db
          .query(
            "SELECT outcome, failure_reason AS failureReason FROM activity_run_rollups WHERE run_id = ?",
          )
          .get(draft.runId),
      ).toEqual({ outcome: "error", failureReason: draft.message });
    },
  );

  test("an ordinary chat result failure records its provider message", async () => {
    const message = "The fictional chat provider failed.";
    const r = rig({
      startTurn: async ({ bridge, sessionId }) => {
        bridge.emit({ type: "session_info", sessionId: sessionId!, isNew: false });
        bridge.emit({
          type: "result",
          sessionId: sessionId!,
          durationMs: 1,
          numTurns: 1,
          isError: true,
          outcome: "error",
          failure: { errorClass: "server_error", message },
        });
      },
    });
    const source = seedSource(r, "claude");
    const ws = r.open();
    r.send(ws, { type: "chat_message", sessionId: source, text: "Continue the voyage." });
    await until(() => ws.frames.some((f) => f.type === "result"));
    expect(
      r.db
        .query(
          "SELECT outcome, failure_reason AS failureReason FROM activity_run_rollups WHERE session_id = ?",
        )
        .get(source),
    ).toEqual({ outcome: "error", failureReason: message });
  });

  test("an unknown cost stays unknown, never $0", async () => {
    const r = rig();
    const source = seedSource(r, "claude");
    r.scripts.claude.summaryCost = undefined;
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-unknown-0001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    const draft = ws.frames.find((f) => f.type === "handoff_draft")!;
    expect(draft.state).toBe("ready");
    expect("costUsd" in draft).toBe(false);
    const run = r.db
      .query("SELECT cost_usd AS cost FROM activity_run_rollups WHERE run_id = ?")
      .get(draft.runId) as { cost: number | null };
    expect(run.cost).toBeNull();
    expect(row(r, source)!.cost).toBe(0.5);
  });

  test("stopping the run answers cancelled; a disconnect aborts it", async () => {
    const r = rig();
    const source = seedSource(r, "claude");
    const held = gate();
    r.scripts.claude.summaryHold = held.promise;
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-stop-00001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(
      () => r.host.coordinator.handoffPreparations.size === 1 && r.starts.claude.length === 1,
    );
    r.send(ws, { type: "handoff_prepare_cancel", handoffId: "h-stop-00001" });
    held.open();
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    expect(ws.frames.find((f) => f.type === "handoff_draft")).toMatchObject({ state: "cancelled" });
    expect(r.host.coordinator.handoffPreparations.size).toBe(0);
    const cancelled = ws.frames.find((f) => f.type === "handoff_draft")!;
    expect(
      r.db
        .query(
          "SELECT outcome, failure_reason AS failureReason FROM activity_run_rollups WHERE run_id = ?",
        )
        .get(cancelled.runId),
    ).toEqual({ outcome: "cancelled", failureReason: null });

    const again = gate();
    r.scripts.claude.summaryHold = again.promise;
    const other = r.open();
    r.send(other, {
      type: "handoff_prepare",
      handoffId: "h-stop-00002",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => r.starts.claude.length === 2);
    const signal = r.starts.claude[1]!.signal;
    r.close(other);
    expect(signal.aborted).toBe(true);
    again.open();
  });

  test("a backend that cannot run a nonpersistent summary answers failed, and nothing runs", async () => {
    const r = rig();
    const source = seedSource(r, "pi");
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-pi-000001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
    expect(ws.frames.find((f) => f.type === "handoff_draft")).toMatchObject({
      state: "failed",
      message: "pi can't draft a summary on this server.",
    });
    expect(r.starts.pi.length + r.starts.claude.length).toBe(0);
    expect(r.db.query("SELECT COUNT(*) AS n FROM activity_run_rollups").get()).toEqual({ n: 0 });
  });
});

describe("review findings: authority, admission and fail-closed idempotency", () => {
  test("a principal revoked while billing resolves never starts the summary model", async () => {
    let hold: Promise<void> | undefined;
    const r = rig({ rosterHold: () => hold });
    const source = seedSource(r, "claude");
    const ws = r.open();
    const roster = gate();
    hold = roster.promise;
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-revoke-0001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => r.host.coordinator.handoffPreparations.size === 1);
    await Bun.sleep(20); // history read done; now parked in billing resolution
    r.host.revokePrincipals(["test-principal"], 4001, "revoked");
    roster.open();
    await until(() => r.host.coordinator.handoffPreparations.size === 0);
    expect(r.starts.claude).toHaveLength(0);
  });

  test("a running preparation counts against the session cap for ordinary chat", async () => {
    const r = rig({ cap: 1 });
    const source = seedSource(r, "claude");
    const held = gate();
    r.scripts.claude.summaryHold = held.promise;
    const ws = r.open();
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-capped-0001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => r.starts.claude.length === 1);
    r.send(ws, {
      type: "chat_message",
      text: "Meanwhile, the harbour fees?",
      providerId: "default",
      requestId: "req-capped",
    });
    await until(() => ws.frames.some((f) => f.requestId === "req-capped"));
    expect(ws.frames.find((f) => f.requestId === "req-capped")).toMatchObject({
      type: "error",
      code: "SESSION_LIMIT",
    });
    expect(r.starts.pi).toHaveLength(0);
    held.open();
  });

  test("a disconnect aborts the run but keeps its slot until the backend has unwound", async () => {
    const r = rig({ cap: 1 });
    const source = seedSource(r, "claude");
    const held = gate();
    r.scripts.claude.summaryHold = held.promise;
    const first = r.open();
    r.send(first, {
      type: "handoff_prepare",
      handoffId: "h-unwind-0001",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => r.starts.claude.length === 1);
    r.close(first);
    expect(r.starts.claude[0]!.signal.aborted).toBe(true);
    expect(r.host.coordinator.handoffPreparations.size).toBe(1);
    const second = r.open();
    r.send(second, {
      type: "handoff_prepare",
      handoffId: "h-unwind-0002",
      sourceSessionId: source,
      turns: 2,
    });
    await until(() => second.frames.some((f) => f.type === "handoff_draft"));
    expect(second.frames.find((f) => f.type === "handoff_draft")).toMatchObject({
      state: "failed",
      message: "The server is busy, so no summary was drafted.",
    });
    held.open();
    await until(() => r.host.coordinator.handoffPreparations.size === 0);
  });

  for (const pair of PAIRS)
    test(`${pair.source} → ${pair.destination}: a destination whose link could not be stored is still found by its key`, async () => {
      const r = rig({ recordHandoff: () => async () => false });
      const source = seedSource(r, pair.source);
      const ws = r.open();
      const frame = {
        type: "chat_message",
        text: "Odysseus is sailing home.",
        providerId: pair.profile,
        requestId: "req-unrecorded",
        handoff: { handoffId: "h-unrecorded-01", sourceSessionId: source, references: [] },
      };
      r.send(ws, frame);
      await until(
        () => ws.frames.some((f) => f.type === "result") && !r.host.coordinator.isTurnActive(),
      );
      const created = ws.frames.find((f) => f.type === "session_info")!.sessionId;
      r.send(ws, { type: "handoff_status", handoffId: "h-unrecorded-01" });
      r.send(ws, { ...frame, requestId: "req-unrecorded-2" });
      await until(() => ws.frames.filter((f) => f.type === "handoff_receipt").length === 2);
      expect(
        ws.frames.filter((f) => f.type === "handoff_receipt").map((f) => [f.state, f.sessionId]),
      ).toEqual([
        ["created", created],
        ["created", created],
      ]);
      expect(r.starts[pair.destination]).toHaveLength(1);
    });
});

// #5612 item 7: the summary run's recorder reads its source chat's Google mark as every turn's does (#5537), and in a
// chat that holds Google data its failure keeps the host's fixed reason, never the backend's text, in Activity. The
// client that asked is still told what the backend said.
describe("a summary run of a chat that holds Google data keeps no backend text in Activity (#5612 item 7)", () => {
  const MARKER = "ODYSSEUSMAILMARKER7c1d";
  const RUN_REASON =
    "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data.";
  /** Every Activity table that holds `text` anywhere. */
  const activityHolding = (r: Rig, text: string) =>
    (
      r.db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'activity%'")
        .all() as { name: string }[]
    )
      .map((row) => row.name)
      .filter((table) =>
        JSON.stringify(r.db.query(`SELECT * FROM "${table}"`).all()).includes(text),
      );

  test.each(["throw", "result", "error frame", "unreadable mark", "unmarked"] as const)(
    "a failed summary run (%s)",
    async (mode) => {
      const message = `The fictional summary provider failed on ${MARKER}.`;
      const r = rig({
        governanceDb: true,
        startTurn: async ({ bridge }) => {
          if (mode === "throw" || mode === "unreadable mark" || mode === "unmarked")
            throw new Error(message);
          if (mode === "error frame")
            bridge.emit({ type: "error", code: "BACKEND_ERROR", message });
          bridge.emit({
            type: "result",
            sessionId: "summary",
            durationMs: 1,
            numTurns: 1,
            isError: mode === "result",
            outcome: mode === "result" ? "error" : "success",
            ...(mode === "result" ? { failure: { errorClass: "server_error", message } } : {}),
          });
        },
      });
      const source = seedSource(r, "claude");
      if (mode === "unreadable mark")
        r.db.run("ALTER TABLE google_chat_markers RENAME TO google_chat_markers_moved");
      else if (mode !== "unmarked")
        r.db
          .query(
            "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)",
          )
          .run(source, "odysseus@example.com", Date.parse("2026-07-12T09:05:00Z"));
      const ws = r.open();
      r.send(ws, {
        type: "handoff_prepare",
        handoffId: "h-google-0001",
        sourceSessionId: source,
        turns: 1,
      });
      await until(() => ws.frames.some((f) => f.type === "handoff_draft"));
      const draft = ws.frames.find((f) => f.type === "handoff_draft")!;
      expect(draft, `HANDOFF_CLIENT_STILL_TOLD ${mode}`).toMatchObject({
        state: "failed",
        message,
      });
      const rollup = () =>
        r.db
          .query(
            "SELECT outcome, failure_reason AS failureReason FROM activity_run_rollups WHERE run_id = ?",
          )
          .get(draft.runId) as { outcome: string; failureReason: string | null } | null;
      await until(() => rollup() !== null);
      expect(rollup(), `HANDOFF_RUN_FIXED_REASON_IN_GOOGLE_CHAT ${mode}`).toEqual({
        outcome: "error",
        failureReason: mode === "unmarked" ? message : RUN_REASON,
      });
      expect(activityHolding(r, MARKER), `HANDOFF_RUN_KEEPS_NO_BACKEND_TEXT ${mode}`).toEqual(
        mode === "unmarked" ? expect.arrayContaining(["activity_run_rollups"]) : [],
      );
      if (mode === "unreadable mark")
        expect(
          r.db
            .query(
              "SELECT session_id AS sessionId FROM governance_events WHERE kind = 'google_mark_unreadable'",
            )
            .all(),
          "HANDOFF_RUN_UNREADABLE_MARK_RECORDED",
        ).toEqual([{ sessionId: source }]);
    },
  );
});

/** A backend start that names its chat (a new one per handoff) and answers. */
function answering(): (request: StartTurnRequest) => Promise<void> {
  let created = 0;
  return async ({ bridge, sessionId }) => {
    const id = sessionId ?? `destination-ithaca-${++created}`;
    bridge.emit({ type: "session_info", sessionId: id, isNew: !sessionId });
    bridge.emit({
      type: "result",
      sessionId: id,
      durationMs: 1,
      numTurns: 1,
      isError: false,
      outcome: "success",
    });
  };
}

function markGoogle(r: Rig, sessionId: string): void {
  r.db
    .query("INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)")
    .run(sessionId, "odysseus@example.com", Date.parse("2026-07-12T09:05:00Z"));
}

function markers(r: Rig, sessionId: string) {
  return r.db
    .query("SELECT account FROM google_chat_markers WHERE session_id = ? ORDER BY account")
    .all(sessionId);
}

function notePrints(r: Rig, sessionId: string) {
  return (
    r.db
      .query(
        "SELECT kind, key, windows, recorded_at AS recordedAt, owner FROM google_note_prints WHERE session_id = ? ORDER BY kind, key",
      )
      .all(sessionId) as { windows: Uint8Array | null }[]
  ).map((row) => ({
    ...row,
    windows: row.windows ? Buffer.from(row.windows).toString("hex") : null,
  }));
}

function handoffChat(sourceSessionId: string, handoffId: string): Frame {
  return {
    type: "chat_message",
    text: "Odysseus is sailing home; Penelope keeps the house.",
    providerId: "claude",
    requestId: `req-${handoffId}`,
    handoff: { handoffId, sourceSessionId, references: [] },
  };
}

// #5612 item 19: the destination carries the source's Google note record (#5126) with its marks, in the same write,
// so the note rule knows what the destination's summary may quote instead of treating its coverage as unknown.
describe("a handoff copies its source's Google note record with the marks (#5612 item 19)", () => {
  test("the destination holds the source's prints, owned by no commit, and its coverage is known", async () => {
    const r = rig({ startTurn: answering() });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const at = Date.parse("2026-07-12T09:05:00Z");
    const insert = r.db.query(
      "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insert.run(source, "covered", "", null, at, null);
    insert.run(source, "content", "", null, at, "0b7a1c3e-1c55-4a5e-9b8e-6f1d2c3b4a59");
    insert.run(source, "id", "a".repeat(32), null, at, "0b7a1c3e-1c55-4a5e-9b8e-6f1d2c3b4a59");
    insert.run(source, "body", "b".repeat(64), new Uint8Array(16).fill(7), at, null);
    const ws = r.open();
    r.send(ws, handoffChat(source, "h-prints-0001"));
    await until(
      () => ws.frames.some((f) => f.type === "result") && !r.host.coordinator.isTurnActive(),
    );
    const destination = ws.frames.find((f) => f.type === "session_info")!.sessionId as string;
    await until(() => row(r, destination)?.handoffFrom === source);
    expect(markers(r, destination), "HANDOFF_CARRIES_THE_MARKS").toEqual([
      { account: "odysseus@example.com" },
    ]);
    expect(notePrints(r, destination), "HANDOFF_COPIES_NOTE_PRINTS").toEqual(
      notePrints(r, source).map((print) => ({ ...print, owner: null })),
    );
    const state = r.db
      .query(
        "SELECT EXISTS (SELECT 1 FROM google_note_prints WHERE session_id = ?1 AND kind = 'covered') AS covered, EXISTS (SELECT 1 FROM google_note_prints WHERE session_id = ?1 AND kind = 'gap') AS gap",
      )
      .get(destination);
    expect(state, "HANDOFF_DESTINATION_COVERAGE_KNOWN").toEqual({ covered: 1, gap: 0 });
  });
});

// #5612 item 16: a destination whose link (and so its Google marks) could not be recorded is refused for its own
// model turns until a write records it; each such turn first retries the write, so it recovers by itself. The source
// and every other chat run as before.
describe("a handoff destination whose link could not be recorded (#5612 item 16)", () => {
  const REFUSAL =
    "The server couldn't record which chat this one was handed off from, and that record carries what the earlier chat holds, so this chat can't continue yet. Send your message again to retry.";

  test("is refused with a stable reason until a retried write records the link and the source's marks", async () => {
    let writes = 0,
      failing = 2;
    const r = rig({
      startTurn: answering(),
      recordHandoff:
        (fallback) =>
        async (...args) => {
          writes++;
          if (failing > 0) {
            failing--;
            return false;
          }
          return fallback(...args);
        },
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    /** Sends one chat message and waits for the turn it starts to end: its result, or the error that refused it. */
    const turn = async (sessionId: string, requestId: string) => {
      const before = ws.frames.length;
      r.send(ws, { type: "chat_message", sessionId, text: "What did Penelope say?", requestId });
      await until(
        () =>
          ws.frames.slice(before).some((f) => f.type === "result" || f.type === "error") &&
          !r.host.coordinator.isTurnActive(),
      );
      return ws.frames.slice(before);
    };
    r.send(ws, handoffChat(source, "h-unlinked-0001"));
    await until(
      () => ws.frames.some((f) => f.type === "result") && !r.host.coordinator.isTurnActive(),
    );
    const destination = ws.frames.find((f) => f.type === "session_info")!.sessionId as string;
    await until(() => writes === 1);
    expect(markers(r, destination), "HANDOFF_UNLINKED_DESTINATION_UNMARKED").toEqual([]);
    const starts = r.starts.claude.length;

    // The destination's next turn retries the write, which fails again: the turn is refused before the backend.
    const refused = await turn(destination, "req-dest-2");
    expect(r.starts.claude.length, "HANDOFF_UNLINKED_DESTINATION_REFUSED").toBe(starts);
    expect(writes, "HANDOFF_UNLINKED_RETRIES_ON_NEXT_TURN").toBe(2);
    expect(refused.find((f) => f.type === "error")?.message, "HANDOFF_UNLINKED_STABLE_REASON").toBe(
      REFUSAL,
    );

    // The source is not refused meanwhile.
    const sourceTurn = await turn(source, "req-source");
    expect(
      sourceTurn.some((f) => f.type === "result" && f.sessionId === source),
      "HANDOFF_UNLINKED_SOURCE_RUNS",
    ).toBe(true);
    expect(writes, "HANDOFF_UNLINKED_SOURCE_WRITES_NOTHING").toBe(2);

    // The next destination turn's retry succeeds: the turn runs, and the link and the marks are recorded.
    const recovered = await turn(destination, "req-dest-3");
    expect(writes, "HANDOFF_RETRIED_WRITE_RECORDS").toBe(3);
    expect(
      recovered.some((f) => f.type === "result" && f.sessionId === destination),
      "HANDOFF_RECOVERED_DESTINATION_RUNS",
    ).toBe(true);
    expect(row(r, destination)?.handoffFrom, "HANDOFF_RECOVERED_LINK").toBe(source);
    expect(markers(r, destination), "HANDOFF_RECOVERED_MARKS").toEqual([
      { account: "odysseus@example.com" },
    ]);
    // Once recorded, a later turn writes nothing again.
    await turn(destination, "req-dest-4");
    expect(writes, "HANDOFF_RECORDED_LINK_NOT_REWRITTEN").toBe(3);
  });
});

// #5612 part A2's review (F1–F5): a handoff destination's Google provenance never depends on the source's current
// rows or on process memory, the hold on an unlinked destination binds every entry point that hands its history to a
// provider, its wait is bounded, and a copied print that collides with the destination's own is shared.
describe("a handoff destination's Google provenance never reads as clean (#5612 A2 review)", () => {
  const REFUSAL =
    "The server couldn't record which chat this one was handed off from, and that record carries what the earlier chat holds, so this chat can't continue yet. Send your message again to retry.";
  const RUN_REASON =
    "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data.";
  /** Text the source's Gmail result carried, which the destination's runtime repeats. */
  const MAIL = "ODYSSEUSMAILMARKERa2f9";
  const AT = Date.parse("2026-07-12T09:05:00Z");

  /** One chat message to `sessionId`; resolves with the frames its turn produced once it ended, or after `ms`. */
  async function turnIn(
    r: Rig,
    ws: ReturnType<Rig["open"]>,
    sessionId: string,
    requestId: string,
    ms = 5_000,
  ) {
    const before = ws.frames.length;
    r.send(ws, { type: "chat_message", sessionId, text: "What did Penelope say?", requestId });
    const ended = () =>
      ws.frames.slice(before).some((f) => f.type === "result" || f.type === "error") &&
      !r.host.coordinator.isTurnActive();
    await until(ended, "the turn's end", ms).catch(() => {});
    return { frames: ws.frames.slice(before), ended: ended() };
  }

  /** A handoff from `source` whose destination's first turn has ended; its session id. */
  async function handedOff(r: Rig, ws: ReturnType<Rig["open"]>, source: string, key: string) {
    const before = ws.frames.length;
    r.send(ws, handoffChat(source, key));
    await until(
      () =>
        ws.frames.slice(before).some((f) => f.type === "result" || f.type === "error") &&
        !r.host.coordinator.isTurnActive(),
    );
    return ws.frames.slice(before).find((f) => f.type === "session_info")!.sessionId as string;
  }

  // With the source's marks deleted after the handoff read what it inherits and before the first run starts (the
  // roster read that routes the destination), what the destination inherited still counts.
  for (const mode of ["source kept", "source deleted mid-run"] as const)
    test(`F1: the destination's first run keeps no backend text before its own mark commits (${mode})`, async () => {
      const runtime = createRuntimeStatus();
      const write = gate();
      const source = "source-claude";
      let rosterReads = 0;
      const r: Rig = rig({
        governanceDb: true,
        runtime,
        rosterHold: () => {
          if (++rosterReads >= 2 && mode === "source deleted mid-run")
            r.db.query("DELETE FROM google_chat_markers WHERE session_id = ?").run(source);
          return undefined;
        },
        startTurn: async ({ bridge, sessionId }) => {
          const id = sessionId ?? "destination-ithaca-f1";
          bridge.emit({ type: "session_info", sessionId: id, isNew: !sessionId });
          bridge.activity?.({
            kind: "auth_failure",
            errorClass: "authentication_failed",
            message: `The login was refused while quoting ${MAIL}`,
          });
          throw new Error(`The runtime stopped while quoting ${MAIL}`);
        },
        recordHandoff:
          (fallback) =>
          async (...args) => {
            await write.promise;
            return fallback(...args);
          },
      });
      seedSource(r, "claude", source);
      markGoogle(r, source);
      const ws = r.open();
      const destination = await handedOff(r, ws, source, "h-f1-0001");
      expect(markers(r, destination), "F1_DESTINATION_MARK_NOT_YET_COMMITTED").toEqual([]);
      const lifecycle = r.store.lifecycles().find((record) => record.sessionId === destination);
      expect(lifecycle?.reason, `F1_DESTINATION_LIFECYCLE_FIXED_REASON ${mode}`).toBe(RUN_REASON);
      const kept = JSON.stringify([
        runtime.snapshot().lastAuthFailure,
        runtime.subscriptionAuthFailure(),
      ]);
      expect(kept.includes("authentication_failed"), "F1_DESTINATION_STATUS_KEEPS_CLASS").toBe(
        true,
      );
      expect(kept.includes(MAIL), `F1_DESTINATION_STATUS_TEXT_WITHHELD ${mode}`).toBe(false);
      expect(markers(r, source).length, `F1_SOURCE_MARKS ${mode}`).toBe(
        mode === "source kept" ? 1 : 0,
      );
      write.open();
      await until(() => row(r, destination)?.handoffFrom === source);
    });

  test("F1: a first run that fails before the destination is named keeps no backend text", async () => {
    const runtime = createRuntimeStatus();
    const r = rig({
      governanceDb: true,
      runtime,
      startTurn: async ({ bridge }) => {
        bridge.activity?.({
          kind: "auth_failure",
          errorClass: "authentication_failed",
          message: `The login was refused while quoting ${MAIL}`,
        });
        throw new Error(`The runtime stopped before naming the chat while quoting ${MAIL}`);
      },
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    r.send(ws, handoffChat(source, "h-f1-unnamed-0001"));
    await until(
      () => ws.frames.some((f) => f.type === "error") && !r.host.coordinator.isTurnActive(),
    );
    const lifecycle = r.store.lifecycles().find((record) => record.sessionId === null);
    expect(lifecycle?.reason, "F1_UNNAMED_LIFECYCLE_FIXED_REASON").toBe(RUN_REASON);
    const kept = JSON.stringify([
      runtime.snapshot().lastAuthFailure,
      runtime.subscriptionAuthFailure(),
    ]);
    expect(kept.includes(MAIL), "F1_UNNAMED_STATUS_TEXT_WITHHELD").toBe(false);
  });

  test("F2: a summary or a new handoff from a destination whose link no write recorded is refused until one does", async () => {
    let writes = 0,
      failing = true;
    const r = rig({
      startTurn: answering(),
      recordHandoff:
        (fallback) =>
        async (...args) => {
          writes++;
          return failing ? false : fallback(...args);
        },
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-chain-0001");
    await until(() => writes === 1);
    const starts = r.starts.claude.length;

    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-chain-prep-1",
      sourceSessionId: destination,
      turns: 1,
    });
    await until(() =>
      ws.frames.some((f) => f.type === "handoff_draft" && f.handoffId === "h-chain-prep-1"),
    );
    const draft = ws.frames.find(
      (f) => f.type === "handoff_draft" && f.handoffId === "h-chain-prep-1",
    )!;
    expect(draft, "F2_SUMMARY_FROM_UNLINKED_REFUSED").toMatchObject({
      state: "failed",
      message: REFUSAL,
    });
    expect(r.starts.claude.length, "F2_SUMMARY_FROM_UNLINKED_NO_RUN").toBe(starts);
    expect(writes, "F2_SUMMARY_RETRIES_THE_SOURCE_LINK").toBe(2);

    const before = ws.frames.length;
    r.send(ws, handoffChat(destination, "h-chain-0002"));
    await until(() =>
      ws.frames.slice(before).some((f) => f.type === "error" || f.type === "result"),
    );
    expect(
      ws.frames.slice(before).find((f) => f.type === "error"),
      "F2_HANDOFF_FROM_UNLINKED_REFUSED",
    ).toMatchObject({ code: "HANDOFF_REJECTED", message: REFUSAL });
    expect(r.starts.claude.length, "F2_HANDOFF_FROM_UNLINKED_NO_TURN").toBe(starts);
    expect(handoffRows(r, "h-chain-0002"), "F2_HANDOFF_FROM_UNLINKED_NO_CHAT").toEqual([]);

    // Once a retried write records the link, the destination's summary runs and carries its marks.
    failing = false;
    r.send(ws, {
      type: "handoff_prepare",
      handoffId: "h-chain-prep-2",
      sourceSessionId: destination,
      turns: 1,
    });
    await until(() =>
      ws.frames.some((f) => f.type === "handoff_draft" && f.handoffId === "h-chain-prep-2"),
    );
    expect(row(r, destination)?.handoffFrom, "F2_SUMMARY_RETRY_RECORDS_LINK").toBe(source);
    expect(markers(r, destination), "F2_SUMMARY_RETRY_RECORDS_MARKS").toEqual([
      { account: "odysseus@example.com" },
    ]);
    expect(r.starts.claude.length, "F2_SUMMARY_RUNS_ONCE_RECORDED").toBe(starts + 1);
  });

  test("F2: after a restart, a destination whose link no write recorded holds Google data from an unknown account", async () => {
    const r = rig({ startTurn: answering(), recordHandoff: () => async () => false });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-restart-0001");
    await until(() =>
      (
        r.db.query("SELECT source FROM message_sources WHERE session_id = ?").all(destination) as {
          source: string;
        }[]
      ).some((m) => m.source === "handoff"),
    );
    expect(markers(r, destination), "F2_RESTART_UNMARKED_BEFORE").toEqual([]);
    r.restart();
    const after = r.open();
    // A durable check that cannot be read refuses that turn only; the next one checks again.
    const catalog = r.host.catalog;
    const check = catalog.unlinkedHandoff!;
    catalog.unlinkedHandoff = () => {
      throw new Error("The Ithaca catalog could not be read.");
    };
    const unchecked = await turnIn(r, after, destination, "req-unchecked");
    expect(
      unchecked.frames.find((f) => f.type === "error")?.message,
      "F2_RESTART_UNCHECKED_REFUSED",
    ).toBe(
      "The server couldn't check whether this chat was handed off from another one, so it can't continue yet. Send your message again to retry.",
    );
    catalog.unlinkedHandoff = check;
    // The unknown account's mark not stored: the turn is refused, and the next one writes it again.
    const unknown = catalog.recordUnknownHandoff!;
    catalog.recordUnknownHandoff = async () => false;
    const unstored = await turnIn(r, after, destination, "req-unstored");
    expect(
      unstored.frames.find((f) => f.type === "error")?.message,
      "F2_RESTART_UNSTORED_MARK_REFUSED",
    ).toBe(REFUSAL);
    catalog.recordUnknownHandoff = unknown;
    const { frames } = await turnIn(r, after, destination, "req-after-restart");
    expect(markers(r, destination), "F2_RESTART_MARKED_UNKNOWN_ACCOUNT").toEqual([{ account: "" }]);
    expect(
      frames.some((f) => f.type === "result" && f.sessionId === destination),
      "F2_RESTART_TURN_RUNS_UNDER_THE_MARK",
    ).toBe(true);
    // A chat that is no handoff destination is not marked by the same check.
    const plain = await turnIn(r, after, source, "req-source-after-restart");
    expect(plain.ended, "F2_RESTART_SOURCE_RUNS").toBe(true);
    expect(markers(r, source), "F2_RESTART_SOURCE_MARKS_UNCHANGED").toEqual([
      { account: "odysseus@example.com" },
    ]);
  });

  test("F3: a source whose Google record cannot be read leaves its destination holding Google data from an unknown account", async () => {
    const r = rig({ startTurn: answering() });
    const source = seedSource(r, "claude");
    r.host.catalog.handoffProvenance = () => {
      throw new Error("The Ithaca record could not be read.");
    };
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-unreadable-0001");
    await until(() => row(r, destination)?.handoffFrom === source);
    expect(markers(r, destination), "F3_UNREADABLE_SOURCE_UNKNOWN_ACCOUNT").toEqual([
      { account: "" },
    ]);
  });

  test("F3: a retry after the source is deleted records what the handoff inherited, not the source's rows now", async () => {
    let failing = 1;
    const r = rig({
      startTurn: answering(),
      recordHandoff:
        (fallback) =>
        async (...args) =>
          failing-- > 0 ? false : fallback(...args),
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const insert = r.db.query(
      "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insert.run(source, "covered", "", null, AT, null);
    insert.run(source, "id", "c".repeat(32), null, AT, null);
    const inherited = notePrints(r, source).map((print) => ({ ...print, owner: null }));
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-deleted-0001");
    await until(() => failing <= 0);
    // The source chat is deleted: its Google marks and note record go with it (`chat-store-cleanup.ts`).
    r.db.query("DELETE FROM google_chat_markers WHERE session_id = ?").run(source);
    r.db.query("DELETE FROM google_note_prints WHERE session_id = ?").run(source);
    const { frames } = await turnIn(r, ws, destination, "req-after-delete");
    expect(row(r, destination)?.handoffFrom, "F3_RETRY_RECORDS_LINK").toBe(source);
    expect(markers(r, destination), "F3_RETRY_KEEPS_INHERITED_MARKS").toEqual([
      { account: "odysseus@example.com" },
    ]);
    expect(notePrints(r, destination), "F3_RETRY_KEEPS_INHERITED_PRINTS").toEqual(inherited);
    expect(
      frames.some((f) => f.type === "result" && f.sessionId === destination),
      "F3_DESTINATION_RUNS_ONCE_RECORDED",
    ).toBe(true);
  });

  test("F4: a link write that never settles refuses the destination's turn at its bound and frees the slot", async () => {
    let writes = 0;
    const r = rig({
      cap: 1,
      turnTimeoutMs: 400,
      startTurn: answering(),
      recordHandoff:
        (fallback) =>
        async (...args) => {
          writes++;
          if (writes <= 2) return new Promise<boolean>(() => {});
          return fallback(...args);
        },
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-stalled-0001");
    await until(() => writes === 1);

    const stalled = await turnIn(r, ws, destination, "req-stalled-1", 3_000);
    expect(stalled.ended, "F4_STALLED_WRITE_TURN_ENDS").toBe(true);
    expect(
      stalled.frames.find((f) => f.type === "error")?.message,
      "F4_STALLED_WRITE_STABLE_REASON",
    ).toBe(REFUSAL);
    // The slot is free: with a cap of one, the source runs.
    const other = await turnIn(r, ws, source, "req-source-after-stall", 3_000);
    expect(
      other.frames.some((f) => f.type === "result" && f.sessionId === source),
      "F4_SLOT_FREED",
    ).toBe(true);
    // The next destination turn retries the write; it stalls too and is refused again, then one records.
    const again = await turnIn(r, ws, destination, "req-stalled-2", 3_000);
    expect(writes, "F4_NEXT_TURN_RETRIES").toBe(2);
    expect(again.frames.find((f) => f.type === "error")?.message, "F4_HOLD_STAYS").toBe(REFUSAL);
    const recovered = await turnIn(r, ws, destination, "req-stalled-3", 3_000);
    expect(writes, "F4_THIRD_WRITE").toBe(3);
    expect(
      recovered.frames.some((f) => f.type === "result" && f.sessionId === destination),
      "F4_RECOVERS_ONCE_RECORDED",
    ).toBe(true);
    expect(markers(r, destination), "F4_RECOVERED_MARKS").toEqual([
      { account: "odysseus@example.com" },
    ]);
  });

  test("F4: a destination turn cancelled while it waits for the link stops waiting", async () => {
    const r = rig({
      startTurn: answering(),
      recordHandoff: () => () => new Promise<boolean>(() => {}),
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-cancelled-0001");
    const abort = new AbortController();
    const waiting = refuseUnlinkedHandoff(r.host, destination, abort.signal);
    abort.abort();
    const outcome = await Promise.race([
      waiting.then((refusal) => refusal?.message ?? "admitted"),
      new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 1_000)),
    ]);
    expect(outcome, "F4_CANCELLED_WAIT_REFUSES").toBe(REFUSAL);
    expect(
      r.host.coordinator.handoffLinks.has(destination),
      "F4_CANCELLED_WAIT_KEEPS_THE_HOLD",
    ).toBe(true);
  });

  test("F5: a copied print that collides with the destination's own is shared, so taking the destination's result back keeps it", async () => {
    const write = gate();
    const r = rig({
      startTurn: answering(),
      recordHandoff:
        (fallback) =>
        async (...args) => {
          await write.promise;
          return fallback(...args);
        },
    });
    const source = seedSource(r, "claude");
    markGoogle(r, source);
    const id = "d".repeat(32);
    r.db
      .query(
        "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, 'id', ?, NULL, ?, NULL)",
      )
      .run(source, id, AT);
    const ws = r.open();
    const destination = await handedOff(r, ws, source, "h-collide-0001");
    // Before the link lands, a result the destination read commits the same id under its own commit.
    const commit = "5d0c9a51-0c1e-4f7e-8a43-1d2b3c4d5e6f";
    notePrintWrites(r.db).record(
      destination,
      { content: false, ids: [id], bodies: [] },
      AT,
      commit,
    );
    write.open();
    await until(() => row(r, destination)?.handoffFrom === source);
    const owner = () =>
      (
        r.db
          .query(
            "SELECT owner FROM google_note_prints WHERE session_id = ? AND kind = 'id' AND key = ?",
          )
          .get(destination, id) as { owner: string | null } | null
      )?.owner;
    expect(owner(), "F5_COLLIDING_PRINT_SHARED").toBeNull();
    // The destination's own result is taken back: the inherited print stays.
    notePrintWrites(r.db).forget(destination, commit);
    expect(owner(), "F5_TAKEBACK_KEEPS_INHERITED_PRINT").toBeNull();
  });
});

describe("the snapshot boundary counts turns", () => {
  test("a reply replayed as several assistant steps stays whole", () => {
    const m = (role: "user" | "assistant", content: string) => ({ role, content, toolCalls: [] });
    // pi replays each model call of one reply; a live client shows one bubble.
    const history = [
      m("user", "Plan the return."),
      m("assistant", "Reading the chart."),
      m("assistant", "Sirens, then Scylla."),
      m("user", "Who keeps the house?"),
      m("assistant", "Penelope."),
    ];
    expect(throughTurns(history, 1).map((x) => x.content)).toEqual([
      "Plan the return.",
      "Reading the chart.",
      "Sirens, then Scylla.",
    ]);
    expect(throughTurns(history, 2)).toHaveLength(5);
    expect(throughTurns(history, 0)).toEqual([]);
  });
});
