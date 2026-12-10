/**
 * The owner's Google disconnect on the host and definite revocation (#5124;
 * plan docs/plans/google-workspace.md §10, "Disconnect, revocation and where
 * Google data lives"; decision record ruling 7): the chat marker written at a
 * chat's first Google result of either view, the admission fence that closes
 * Google before anything is purged, the purge of every G1b host store, the
 * marked chats deleted through the chat-deletion lifecycle unless kept, and
 * an unfinished deletion continued by the next confirm, a failed or
 * impossible revocation that still purges, the credential's memory dropped,
 * and the restriction a refused refresh leaves, kept across a restart. Since
 * #5571: the disconnect kept in the home across a restart, a fence that lifts
 * only on a completed connect, no write or answer after the fence, and only a
 * disconnect's own recorded deletions continued. Since #5594: a connect that
 * has not published its connection keeps Google closed whatever records the
 * home keeps.
 *
 * On a file-backed SQLite write worker with the real credential, Gmail tools,
 * read approvals, governance writes and Activity recorder, the loopback MCP
 * fake and a fake OAuth endpoint. Keyless, offline, Odysseus fixtures only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import {
  createGoogleTokenReader,
  GOOGLE_DISCONNECT_FILE,
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_GENERATION_FILE,
  GOOGLE_REVOCATION_FILE,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_TOKEN_FILE,
  GoogleTokenError,
  readGoogleDisconnectIntent,
  removeGoogleDisconnectIntent,
  removeGoogleRevocation,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
  writeGoogleTokenFile,
  type GoogleTokenFetch,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import { createGoogleMcpClient, type McpFetch } from "@schlessera/brain-common/internal/google-mcp";
import {
  resolveGooglePolicy,
  type GoogleError,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import type {
  AgentBackend,
  PermissionDecision,
  PermissionRequest,
  SessionHistoryRemovalOutcome,
  SessionHistoryRemovalRequest,
} from "@schlessera/brain-ui-sdk/server";
import type { GoogleToolCall, GoogleToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { until } from "../../../tests/helpers/until";
import { prompt, type Step } from "../../common/tests/support/google-mcp.js";
import { createStandaloneGoogle } from "../../core/src/lib/google/standalone.js";
import { googlePolicy } from "../../core/tests/support/google.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import type { AppEnv } from "../src/app-env.js";
import { googleHostEnv } from "../src/config/env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { createGoogleCredential } from "../src/google/credential.js";
import { createGoogleDisconnect, GOOGLE_DISCONNECT_UNREACHABLE } from "../src/google/disconnect.js";
import {
  createGoogleDisconnectStore,
  googleChatAccounts,
  GOOGLE_HOST_STORES,
} from "../src/google/disconnect-store.js";
import { createGoogleNotePrints, googleNoteRecord } from "../src/google/note-prints.js";
import { idPrint } from "../src/google/note-rule.js";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGmailWriteFactories } from "../src/google/gmail-writes.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import type { GoogleWriteFactories } from "../src/google/write-engine.js";
import { GOOGLE_SAFETY } from "./helpers/google-write-fixture.js";
import { googleWorkerMasks, type GoogleHomeLayout } from "../src/google/home.js";
import {
  createGoogleToolsHost,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { createGoogleReadGrants } from "../src/google/read-grants.js";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations.js";
import { createGoogleTrainingGate, type GoogleTrainingGate } from "../src/google/training.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { createGoogleDisconnectRoutes } from "../src/routes/google-disconnect.js";
import { createStatusRoutes } from "../src/routes/health.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import {
  createIthacaMcp,
  HALL,
  HALL_REPLY,
  HALL_TEXT,
  ithacaMail,
  TRAINING_CONFIRMED,
} from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
const REFRESH = "1//odysseus-refresh-marker-ithaca-loom-0412";
/** A value Google gave: the hall thread's subject. No store may hold it after a disconnect. */
const SUBJECT = HALL_TEXT[0]!;
/** Google's read dialog, as the fake MCP server asks it: the host keeps it in an answered read's record. */
const DIALOG = "Penelope waits at the loom";
const POLICY: GooglePolicy = resolveGooglePolicy({
  enabled: true,
  account: "odysseus@example.com",
  services: ["gmail"],
});
const POLICY_HASH = "ithaca-policy";
const SESSION_GRANT = async (): Promise<PermissionDecision> => ({
  behavior: "allow",
  updatedInput: { choice: "ALLOW_ONCE" },
  forSession: true,
});
const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1,
  clientId: "ithaca-client.apps.example.com",
  clientSecret: "GOCSPX-telemachus-client-secret",
  refreshToken: REFRESH,
  account: { email: "odysseus@example.com", subject: "110248495921238986420" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  connectedAt: "2026-07-12T09:00:00.000Z",
  ...overrides,
});

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const capabilities = {
  resume: true,
  permissions: true,
  thinking: true,
  attachments: true,
  askUser: true,
  costReporting: true,
  concurrentSessions: true,
  followUp: true,
};
/** A backend that removes its native history on request, answering each request with the next scripted outcome (default removed). */
function backend(
  calls: SessionHistoryRemovalRequest[] = [],
  outcomes: SessionHistoryRemovalOutcome[] = [],
): AgentBackend {
  return {
    id: "claude",
    capabilities: { ...capabilities, historyRemoval: true },
    async removeSessionHistory(request: SessionHistoryRemovalRequest) {
      calls.push(request);
      return { outcome: outcomes.shift() ?? "removed" };
    },
    async listSessions() {
      return [];
    },
    async getHistory() {
      return [];
    },
  } as unknown as AgentBackend;
}

/** Google's OAuth endpoints: refreshes are granted unless scripted, and each revocation answers the next scripted response (default 200). */
function oauth(
  options: {
    revoke?: (() => Response | Promise<Response>)[];
    refresh?: (() => Response | Promise<Response>)[];
  } = {},
) {
  const calls: string[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push(url);
    if (url === GOOGLE_TOKEN_ENDPOINT)
      return (
        options.refresh?.shift()?.() ??
        Response.json({ access_token: "ya29.loom", expires_in: 3599, token_type: "Bearer" })
      );
    if (url === GOOGLE_REVOKE_ENDPOINT) {
      if (new URLSearchParams(String(init.body)).get("token") !== REFRESH)
        return Response.json({ error: "invalid_token" }, { status: 400 });
      return (options.revoke?.shift() ?? (() => new Response(null, { status: 200 })))();
    }
    throw new Error(`unexpected endpoint ${url}`);
  };
  return { fetch, calls };
}

interface FixtureOptions {
  revoke?: (() => Response | Promise<Response>)[];
  refresh?: (() => Response | Promise<Response>)[];
  /** False: a host with no marker. A function: runs around each mark, `mark` writing it. */
  marked?: false | ((turn: GoogleToolsTurn, mark: () => Promise<void>) => Promise<void>);
  /** The token key the server runs with; null runs it with none. */
  key?: string | null;
  /** Answers the loopback MCP server gives in place of the Ithaca mail's own. */
  mail?: Record<string, Step | Step[]>;
  /** Wraps the MCP transport the tools use. */
  transport?: (fetch: McpFetch) => McpFetch;
  /** The native history removals' outcomes, in order (default removed). */
  removals?: SessionHistoryRemovalOutcome[];
  /** How long a fence waits for the calls it cancelled. */
  fenceDrainMs?: number;
  /** Runs as each content result's taint is recorded. */
  untrusted?: (turn: GoogleToolsTurn) => Promise<void>;
  /** The real training gate (#5127), with no confirmation yet, or another gate, in place of one that admits every call. */
  training?: "unconfirmed" | Pick<GoogleTrainingGate, "admit">;
  /** The turn's training recipient generation (#5550); default one that never changes. */
  generation?: () => number;
  /** Runs once each `google_call` audit line is recorded, before the call goes on (#5573). */
  audited?: (event: GoogleCallAudit) => void | Promise<void>;
  /** Runs before each audit line is recorded, with the line. */
  audit?: (event: GoogleCallAudit) => Promise<void>;
  /** Runs before each result's note rule record is written (#5126). */
  noted?: () => Promise<void>;
  /**
   * Gmail write state (#5756): the grant carries the write scope, the host the production write factories over the
   * same MCP server, and each turn a write surface whose cards the test's `decide` answers.
   */
  writes?: boolean;
}

/**
 * A host as boot builds one: the database, the credential over a good home,
 * the Gmail tools with read approvals, governance audit lines and the
 * Activity store, chat deletion and disconnect.
 */
async function fixture(options: FixtureOptions = {}) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-disconnect-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    serverHome = join(root, "server-home"),
    temp = join(root, "temp"),
    home = join(root, "google-home");
  for (const path of [brain, state, serverHome, temp]) mkdirSync(path, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const dbPath = join(state, "ui.db");
  const layout: GoogleHomeLayout = {
    brainPath: brain,
    dbPath,
    workerMounts: [serverHome],
    tempAreas: [temp],
  };
  await writeGoogleTokenFile(
    home,
    record(options.writes ? { scopes: [...record().scopes, GOOGLE_GMAIL_WRITE_SCOPE] } : {}),
    KEY,
  );
  writeFileSync(join(home, GOOGLE_GENERATION_FILE), "11111111111111111111111111111111\n", {
    mode: 0o600,
  });
  const db = createUiDb(dbPath),
    writer = openSqliteWriter(db);
  const activity = createOffloopActivityStore(db, writer);
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    pricing: { resolve: () => null },
    store: activity,
  });
  cleanups.push(async () => {
    await catalog.settled!();
    await writer.close();
    db.close();
  });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus phone",
    ttlSeconds: 86_400,
  }).id;
  const google = oauth(options);
  const masks = googleWorkerMasks(home, layout, { hold: true });
  cleanups.push(() => masks.close());
  // The real reader, watched: disconnect must drop the record it decrypted.
  const reader = createGoogleTokenReader(),
    forgotten: string[] = [];
  const tokenReader = {
    read: reader.read,
    forget: () => {
      forgotten.push("forget");
      reader.forget();
    },
  };
  const env = googleHostEnv(dbPath, {
    BRAIN_UI_GOOGLE_HOME: home,
    ...(options.key === null ? {} : { BRAIN_UI_GOOGLE_TOKEN_KEY: options.key ?? KEY }),
  });
  const logged: string[] = [];
  const credential = createGoogleCredential({
    env,
    layout,
    masks,
    fetch: google.fetch,
    tokenReader,
    report: (message) => {
      logged.push(message);
    },
  });
  const store = createGoogleDisconnectStore(db, writer);
  // The note rule's record of each result (#5126), as app.ts keeps it.
  const notes = createGoogleNotePrints(db, writer);
  const grants = createGoogleReadGrants(db, writer);
  const governance = createGovernanceWrites(db, writer);
  const mcp = createIthacaMcp(options.mail);
  cleanups.push(() => {
    void mcp.stop();
  });
  const reports: string[] = [],
    withdrawn: string[] = [],
    cards: PermissionRequest[] = [],
    taints: string[] = [];
  let decide: (request: PermissionRequest) => Promise<PermissionDecision> = SESSION_GRANT;
  const mark = (turn: GoogleToolsTurn, account: string) =>
    store.mark(turn.sessionId()!, account, Date.parse("2026-07-12T09:05:00Z"));
  const marked = options.marked;
  const training =
    options.training === "unconfirmed"
      ? createGoogleTrainingGate({
          store: createGoogleTrainingConfirmations(db, writer),
          brainId: "/ithaca/brain",
          principal: () => "owner",
          now: () => Date.parse("2026-07-12T09:00:00Z"),
        })
      : (options.training ?? TRAINING_CONFIRMED);
  // Gmail writes (#5756): the host's write state and the production factories, each recording the signal its turn's
  // write surface carries, so a test can see what the fence did to it.
  const writeState = createGoogleStateWrites(db, writer),
    writeSignals: AbortSignal[] = [];
  let writes: Parameters<typeof createGoogleToolsHost>[0]["writes"];
  if (options.writes) {
    const ledger = openGoogleLedger(join(root, "google-ledger.sqlite"));
    cleanups.push(() => ledger.close());
    const production = createGmailWriteFactories({
      db,
      brainId: "/ithaca/brain",
      ledger: () => ledger,
    });
    const preparedWrites: GoogleWriteFactories = {};
    for (const [operation, factory] of Object.entries(production) as [
      keyof GoogleWriteFactories,
      NonNullable<GoogleWriteFactories[keyof GoogleWriteFactories]>,
    ][])
      preparedWrites[operation] = (turn, call, account, io) => {
        writeSignals.push(turn.write!.signal);
        return factory(turn, call, account, io);
      };
    writes = {
      brainId: "/ithaca/brain",
      hostEpoch: "ithaca-host",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db, writer),
      state: writeState,
      ready: () => true,
      resolveAccount: (account) => credential.resolveAccount(account),
      currentPolicyHash: () => POLICY_HASH,
      currentPolicy: () => POLICY,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "/ithaca/brain", account, draft, epoch, at),
      preparedWrites,
    };
  }
  const tools = createGoogleToolsHost({
    ...(writes ? { writes } : {}),
    training,
    credential,
    fetch: options.transport ? options.transport(mcp.fetch) : mcp.fetch,
    principal: () => "owner",
    untrusted: async (turn) => {
      await options.untrusted?.(turn);
      taints.push(turn.sessionId()!);
    },
    report: (message) => {
      reports.push(message);
    },
    ...(options.fenceDrainMs !== undefined ? { fenceDrainMs: options.fenceDrainMs } : {}),
    readApprovals: {
      store: grants,
      brainId: "/ithaca/brain",
      hostEpoch: "ithaca-host",
      policyHash: () => POLICY_HASH,
      answered: () => {},
    },
    // As app.ts records it: one google_call governance event per call.
    audit: async (scope, event) => {
      await options.audit?.(event);
      await governance.record({
        kind: "google_call",
        payload: event,
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        actor: scope.actor,
        model: null,
        profile: null,
      });
      await options.audited?.(event);
    },
    withdrawCard: (toolUseId) => {
      withdrawn.push(toolUseId);
      return true;
    },
    covered: (turn) => notes.cover(turn.sessionId()!, Date.parse("2026-07-12T09:05:00Z")),
    noted: async (turn, prints) => {
      await options.noted?.();
      return notes.record(turn.sessionId()!, prints, Date.parse("2026-07-12T09:05:00Z"));
    },
    ...(marked === false
      ? {}
      : {
          marked: (turn: GoogleToolsTurn, account: string) =>
            marked ? marked(turn, () => mark(turn, account)) : mark(turn, account),
        }),
  });
  const removals: SessionHistoryRemovalRequest[] = [];
  const history = backend(removals, [...(options.removals ?? [])]);
  const deletion = createChatDeletion({
    catalog,
    backends: async () => [history],
    busy: () => false,
    retired: () => {},
  });
  const disconnect = createGoogleDisconnect({
    db,
    store,
    credential,
    tools,
    deletion,
    report: (message) => {
      reports.push(message);
    },
  });
  /** A chat its owner created, holding its own text. */
  async function chat(sessionId: string, text: string) {
    catalog.persistSessionStub(sessionId, text, null, "claude", owner);
    await catalog.settled!();
    db.prepare("INSERT INTO message_blocks VALUES(?,?,?,?)").run(
      sessionId,
      `hash:${text}`,
      JSON.stringify([{ type: "text", text }]),
      Date.parse("2026-07-12T09:00:00Z"),
    );
  }
  const turn = (sessionId: string): GoogleToolsTurn => ({
    turnId: `turn-${sessionId}`,
    principalId: owner,
    sessionId: () => sessionId,
    posture: "interactive",
    policy: () => POLICY,
    policyHash: () => POLICY_HASH,
    routing: async () => null,
    tainted: () => false,
    isCurrent: () => true,
    trainingRecipient: () => ({
      kind: "model",
      backend: "claude",
      origin: "https://api.anthropic.com",
      billing: "subscription",
      vendor: "anthropic",
    }),
    // The owner is connected to see a training card, under one recipient generation (#5550).
    trainingGeneration: options.generation ?? (() => 1),
    connectedPrincipals: () => [owner],
    requestPermission: (request) => {
      cards.push(request);
      return decide(request);
    },
    ...(writes
      ? {
          write: {
            signal: new AbortController().signal,
            toolName: (name: string) => name,
            isCurrent: () => true,
            safety: () => ({ ...GOOGLE_SAFETY, policyHash: POLICY_HASH }),
            routingNow: () => "allowed" as const,
            record: (...args: Parameters<typeof writeState.commitGoogleDecision>) =>
              writeState.commitGoogleDecision(...args),
            requestPermission: (request: PermissionRequest) => {
              cards.push(request);
              return decide(request);
            },
          },
        }
      : {}),
  });
  const call = (sessionId: string, tool: string, input: unknown) =>
    tools.call(turn(sessionId), { tool, input } as GoogleToolCall);
  /** A tool call as a backend reports it to the turn's Activity recorder (#5125): start, input, result. */
  async function recorded(
    sessionId: string,
    toolUseId: string,
    tool: string,
    input: unknown,
    answer: GoogleToolResult,
  ) {
    const recorder = createTurnRecorder(
      { store: activity },
      { turnId: `turn-${sessionId}-${toolUseId}`, sessionId },
    );
    recorder.observeFrame({
      type: "tool_use_start",
      toolUseId,
      toolName: `mcp__brain-ui__${tool}`,
    });
    recorder.observeFrame({
      type: "tool_use_complete",
      toolUseId,
      toolName: `mcp__brain-ui__${tool}`,
      input: input as Record<string, unknown>,
    });
    recorder.observeFrame({
      type: "tool_result",
      toolUseId,
      output: JSON.stringify(answer),
      isError: !answer.ok,
    });
    recorder.finish(answer.ok ? "success" : "error");
    await recorder.settled();
  }
  /** The owner's training confirmation for the turn's recipient and the policy's account, so a call asks nothing (#5127). */
  const confirmTraining = () =>
    createGoogleTrainingConfirmations(db, writer).confirm({
      id: "ithaca-training-confirmed",
      brainId: "/ithaca/brain",
      recipient: {
        kind: "model",
        backend: "claude",
        origin: "https://api.anthropic.com",
        billing: "subscription",
        vendor: "anthropic",
      },
      account: "odysseus@example.com",
      principalId: owner,
      at: Date.parse("2026-07-12T09:00:00Z"),
    });
  /**
   * A completed connect, as `brain google connect` leaves the home (#5571): the token stored, a new connection marker published,
   * then the kept revocation and, last, the kept disconnect removed.
   */
  async function reconnect(
    over: Partial<GoogleTokenRecord> = {
      refreshToken: "1//odysseus-reconnected-grant",
      connectedAt: "2026-07-12T11:00:00.000Z",
    },
  ) {
    await writeGoogleTokenFile(home, record(over), KEY);
    writeFileSync(join(home, GOOGLE_GENERATION_FILE), `${randomBytes(16).toString("hex")}\n`, {
      mode: 0o600,
    });
    removeGoogleRevocation(home);
    removeGoogleDisconnectIntent(home);
  }
  /** A restart: a new credential and tools host over the same home and database, with an OAuth endpoint and a transport that count what they are sent. */
  function restart() {
    const restarted = oauth();
    const masks = googleWorkerMasks(home, layout, { hold: true });
    cleanups.push(() => masks.close());
    const again = createGoogleCredential({
      env: googleHostEnv(dbPath, { BRAIN_UI_GOOGLE_HOME: home, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY }),
      layout,
      masks,
      fetch: restarted.fetch,
    });
    const requests: string[] = [];
    const host = createGoogleToolsHost({
      training: TRAINING_CONFIRMED,
      credential: again,
      principal: () => "owner",
      untrusted: async () => {},
      fetch: async (url, init) => {
        requests.push(String(url));
        return mcp.fetch(url, init);
      },
      marked: mark,
    });
    return {
      credential: again,
      tools: host,
      oauth: restarted,
      requests,
      call: (sessionId: string, tool: string, input: unknown) =>
        host.call(turn(sessionId), { tool, input } as GoogleToolCall),
    };
  }
  return {
    root,
    home,
    layout,
    dbPath,
    db,
    writer,
    catalog,
    owner,
    google,
    credential,
    logged,
    store,
    grants,
    mcp,
    tools,
    deletion,
    disconnect,
    removals,
    reports,
    withdrawn,
    cards,
    taints,
    forgotten,
    chat,
    turn,
    call,
    recorded,
    reconnect,
    restart,
    confirmTraining,
    writeSignals,
    decide: (next: typeof decide) => {
      decide = next;
    },
  };
}

/** Every table and column that still holds `needle`. */
function holding(db: Database, needle: string): string[] {
  const hits: string[] = [];
  for (const { name } of db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]) {
    for (const { name: column } of db.query(`PRAGMA table_info("${name}")`).all() as {
      name: string;
    }[]) {
      const row = db
        .query(
          `SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0`,
        )
        .get(needle) as { n: number };
      if (row.n) hits.push(`${name}.${column}`);
    }
  }
  return hits.sort();
}

/** Every table the whole-database scan reads. */
function tables(db: Database): string[] {
  return (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

/** Every row of every table that names `sessionId`, as text: the chat as the database holds it. */
function rowsOf(
  db: Database,
  sessionId: string,
  skip: (table: string, row: Record<string, unknown>) => boolean = () => false,
): string[] {
  const rows: string[] = [];
  for (const { name } of db
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[]) {
    const columns = (db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(
      (column) => column.name,
    );
    const where = columns
      .map((column) => `instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0`)
      .join(" OR ");
    for (const row of db
      .query(`SELECT * FROM "${name}" WHERE ${where}`)
      .all(...columns.map(() => sessionId)) as Record<string, unknown>[]) {
      if (!skip(name, row))
        rows.push(
          `${name} ${JSON.stringify(row, (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value))}`,
        );
    }
  }
  return rows.sort();
}

/** Seeds every G1b host store with values the account gave, for `sessionId`. */
function seedStores(db: Database, sessionId: string, owner: string) {
  const at = Date.parse("2026-07-12T09:10:00Z");
  db.prepare(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,policy_hash,granted_at,expires_at,answered_count)
    VALUES(?,?,?,?,?,?,?,?,?,?,0)`).run(
    `grant-${sessionId}`,
    sessionId,
    owner,
    "/ithaca/brain",
    `identity-${HALL}`,
    "gmail.thread.get",
    "epoch",
    "hash",
    at,
    at + 60_000,
  );
  db.prepare(
    "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES(?,?,?,?,?,1)",
  ).run(
    `answer-${sessionId}`,
    sessionId,
    `turn-${sessionId}`,
    at,
    JSON.stringify({ message: `Allow brain-kit to read "${SUBJECT}"?`, threadId: HALL }),
  );
  // A chat's real result may already have named the thread.
  db.prepare(
    "INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
  ).run(
    sessionId,
    "thread",
    HALL,
    at,
    JSON.stringify({ known: true, subject: SUBJECT, sender: "Penelope" }),
  );
  db.prepare(
    "INSERT INTO google_read_item_gaps (session_id,since,cause,detail) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET detail=excluded.detail",
  ).run(sessionId, at, "record_failed", HALL);
  db.prepare(
    "INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES(?,?,?,?,1,'interactive',?)",
  ).run(
    sessionId,
    `turn-${sessionId}`,
    at,
    "google_call",
    JSON.stringify({
      tool: "brain_google_gmail_read",
      operation: "gmail.thread.get",
      view: "content",
      outcome: "returned",
      code: null,
      reason: HALL,
    }),
  );
  // The note rule's record (#5126): a content mark and a body's window hashes.
  db.prepare(
    "INSERT INTO google_note_prints (session_id,kind,key,windows,recorded_at) VALUES(?,?,?,?,?),(?,?,?,?,?) ON CONFLICT DO NOTHING",
  ).run(
    sessionId,
    "content",
    "",
    null,
    at,
    sessionId,
    "body",
    "a".repeat(64),
    new Uint8Array(8).fill(7),
    at,
  );
}

const reviewed = (fixture: { store: { marked(): { sessionId: string }[] } }) =>
  fixture.store.marked().map((chat) => chat.sessionId);

describe("the chat marker", () => {
  test("google marker: a structured and a content result each mark their chat before they return; a refused call marks nothing", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.chat("aeaea", "Circe's island");
    expect(
      await f.call("voyage", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_STRUCTURED_RESULT",
    ).toMatchObject({ ok: true });
    expect(
      await f.call("ogygia", "brain_google_gmail_read", {
        target: "thread",
        id: HALL,
        view: "content",
      }),
      "GOOGLE_CONTENT_RESULT",
    ).toMatchObject({ ok: true });
    // Refused before anything is sent: input the tool does not accept.
    expect(
      await f.call("aeaea", "brain_google_gmail_search", { view: "structured" }),
      "GOOGLE_REFUSED_CALL",
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(
      f.store.marked().map((chat) => [chat.sessionId, chat.markedAt]),
      "GOOGLE_MARKED_CHATS",
    ).toEqual([
      ["ogygia", "2026-07-12T09:05:00.000Z"],
      ["voyage", "2026-07-12T09:05:00.000Z"],
    ]);
    // Each mark names the account the result came from, as the training gate normalizes it (#5547).
    expect(
      f.db.query("SELECT session_id, account FROM google_chat_markers ORDER BY session_id").all(),
      "GOOGLE_MARK_NAMES_THE_ACCOUNT",
    ).toEqual([
      { session_id: "ogygia", account: "odysseus@example.com" },
      { session_id: "voyage", account: "odysseus@example.com" },
    ]);
    // Marked once per account: a later result keeps the first mark.
    await f.store.mark("voyage", "odysseus@example.com", Date.parse("2026-07-12T10:00:00Z"));
    expect(
      f.db.query("SELECT marked_at FROM google_chat_markers WHERE session_id='voyage'").get(),
      "GOOGLE_MARKED_ONCE",
    ).toEqual({ marked_at: Date.parse("2026-07-12T09:05:00Z") });
    // Another account's result is a second mark, and the chat is still listed once, under its first mark.
    await f.store.mark("voyage", "telemachus@example.com", Date.parse("2026-07-12T10:00:00Z"));
    expect(f.store.accounts("voyage"), "GOOGLE_MARK_PER_ACCOUNT").toEqual([
      "odysseus@example.com",
      "telemachus@example.com",
    ]);
    expect(
      f.store.marked().map((chat) => [chat.sessionId, chat.markedAt]),
      "GOOGLE_MARKED_CHATS_ONE_PER_CHAT",
    ).toEqual([
      ["ogygia", "2026-07-12T09:05:00.000Z"],
      ["voyage", "2026-07-12T09:05:00.000Z"],
    ]);
    // Content-free: the mark holds no value Google gave.
    expect(
      holding(f.db, SUBJECT).filter((column) => column.startsWith("google_chat_markers")),
      "GOOGLE_MARKER_CONTENT_FREE",
    ).toEqual([]);
  });

  test("google marker: a result whose chat cannot be marked is withheld, and a retired chat refuses a mark", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    const refused = createGoogleToolsHost({
      training: TRAINING_CONFIRMED,
      credential: f.credential,
      fetch: f.mcp.fetch,
      principal: () => "owner",
      untrusted: async () => {},
      marked: async () => {
        throw new Error("the loom ledger is full");
      },
    });
    const answer = await refused.call(f.turn("voyage"), {
      tool: "brain_google_gmail_search",
      input: { query: "from:penelope", view: "structured" },
    } as GoogleToolCall);
    expect(answer, "GOOGLE_UNMARKED_RESULT_WITHHELD").toEqual({
      ok: false,
      tool: "brain_google_gmail_search",
      error: {
        code: "recording_unavailable",
        reason: "chat_not_marked",
        message: expect.any(String),
      },
    });
    expect(JSON.stringify(answer).includes(HALL), "GOOGLE_WITHHELD_RESULT_CARRIES_NOTHING").toBe(
      false,
    );
    // Retired by its owner: the chat refuses a mark, so a late result for it is withheld too.
    const retired = await f.deletion.delete({
      operationId: "delete-voyage",
      principalId: f.owner,
      target: { sessionId: "voyage" },
      expected: { backendId: "claude", generation: 1 },
    });
    expect(retired.status, "GOOGLE_CHAT_RETIRED").toBe("retired");
    expect(
      await f.store.mark("voyage", "odysseus@example.com", Date.now()).then(
        () => "marked",
        (error: Error) => error.name,
      ),
      "GOOGLE_RETIRED_CHAT_REFUSES_A_MARK",
    ).toBe("ChatRetiredError");
    // The note rule's cover of the chat (#5126) is kept just before its mark, so the retired chat refuses that first.
    expect(
      await f.call("voyage", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_RETIRED_CHAT_GETS_NO_RESULT",
    ).toMatchObject({
      ok: false,
      error: { code: "recording_unavailable", reason: "note_record_unavailable" },
    });
  });

  test("google marker: chat deletion removes the mark with the chat", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers WHERE session_id='voyage'").get(),
      "GOOGLE_MARKED_BEFORE",
    ).toEqual({ n: 1 });
    const prints = () =>
      (
        f.db
          .query("SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id='voyage'")
          .get() as { n: number }
      ).n;
    expect(prints(), "NOTE_PRINTS_KEPT_BEFORE").toBeGreaterThan(0);
    const retired = await f.deletion.delete({
      operationId: "delete-voyage",
      principalId: f.owner,
      target: { sessionId: "voyage" },
      expected: { backendId: "claude", generation: 1 },
    });
    expect(retired, "GOOGLE_DELETED").toMatchObject({
      status: "retired",
      receipt: { status: "removed" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers WHERE session_id='voyage'").get(),
      "GOOGLE_MARK_DELETED_WITH_THE_CHAT",
    ).toEqual({ n: 0 });
    expect(prints(), "NOTE_PRINTS_DELETED_WITH_THE_CHAT").toBe(0);
  });

  test("google marker: migration 110 marks the live chats that received a Google result before it, and no other", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-markers-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "ui.db");
    const before = createUiDb(path);
    const owner = createPrincipal(before, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 86_400,
    }).id;
    const catalog = createSessionCatalog(() => before);
    for (const id of ["voyage", "ogygia", "aeaea", "pylos", "scheria", "ithaca", "hades"])
      catalog.persistSessionStub(id, id, null, "claude", owner);
    await catalog.settled!();
    const event = (sessionId: string, kind: string, payload: object) =>
      before
        .prepare(
          "INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES(?,?,?,?,1,'interactive',?)",
        )
        .run(sessionId, `turn-${sessionId}`, 1000, kind, JSON.stringify(payload));
    event("voyage", "google_call", {
      tool: "brain_google_gmail_search",
      operation: "gmail.search",
      view: "structured",
      outcome: "returned",
      code: null,
      reason: null,
    });
    event("ogygia", "taint", {
      source: "google_result",
      tool: "brain_google_gmail_read",
      detail: "gmail.thread.get thread",
    });
    event("aeaea", "google_call", {
      tool: "brain_google_gmail_search",
      operation: "gmail.search",
      view: null,
      outcome: "refused",
      code: "policy_denied",
      reason: "class_denied",
    });
    event("pylos", "google_call", {
      tool: "gmail_message_body",
      operation: "gmail.message.get",
      view: "content",
      outcome: "returned",
      code: null,
      reason: null,
    });
    before
      .prepare(
        "INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES('scheria','thread',?,2000,'{}')",
      )
      .run(HALL);
    before
      .prepare(
        "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES('a1','ithaca','t',3000,'{}',1)",
      )
      .run();
    event("hades", "google_call", {
      tool: "brain_google_gmail_search",
      operation: "gmail.search",
      view: "structured",
      outcome: "returned",
      code: null,
      reason: null,
    });
    before
      .prepare(
        "INSERT INTO chat_lifecycles (id,kind,principal_id,backend_id,generation,operation_id,retired_at) VALUES('hades','session',?,'claude',2,'delete-hades',4000)",
      )
      .run(owner);
    before
      .prepare(
        "INSERT INTO chat_retired_identities (kind,id,lifecycle_id) VALUES('session','hades','hades')",
      )
      .run();
    // The database as it stood before migration 110.
    before.exec(
      "DROP TABLE google_chat_markers; DROP TABLE google_note_prints; DROP TABLE google_disconnect_deletions; DELETE FROM _migrations WHERE filename='110_google_chat_markers.sql'",
    );
    before.close();
    const after = createUiDb(path);
    cleanups.push(() => after.close());
    // None of those records named the account: each is marked with one the host did not record (#5547), which no confirmation covers.
    expect(
      after
        .query("SELECT session_id, account, marked_at FROM google_chat_markers ORDER BY session_id")
        .all(),
      "GOOGLE_MARKERS_BACKFILLED",
    ).toEqual([
      { session_id: "ithaca", account: "", marked_at: 3000 },
      { session_id: "ogygia", account: "", marked_at: 1000 },
      { session_id: "scheria", account: "", marked_at: 2000 },
      { session_id: "voyage", account: "", marked_at: 1000 },
    ]);
    // Each backfilled chat received Google results before the note rule's record began (#5126 review F4): its coverage is a gap, never "no mail".
    expect(
      after
        .query(
          "SELECT session_id, kind, key, recorded_at FROM google_note_prints ORDER BY session_id",
        )
        .all(),
      "NOTE_HISTORICAL_GAPS_MARKED",
    ).toEqual([
      { session_id: "ithaca", kind: "gap", key: "predates_record", recorded_at: 3000 },
      { session_id: "ogygia", kind: "gap", key: "predates_record", recorded_at: 1000 },
      { session_id: "scheria", kind: "gap", key: "predates_record", recorded_at: 2000 },
      { session_id: "voyage", kind: "gap", key: "predates_record", recorded_at: 1000 },
    ]);
  });
});

describe("disconnect", () => {
  test("google disconnect: after it, no G1b host store, Activity table, the home or the host's memory holds a value the account gave", async () => {
    // The hall thread asks Google's read dialog before each read: the first answered on a card with a session grant, the second by that grant.
    const hall = ithacaMail()[`get_thread ${HALL}`]!;
    const f = await fixture({
      mail: { [`get_thread ${HALL}`]: [{ result: prompt() }, hall, { result: prompt() }, hall] },
    });
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    // The owner's training confirmation for the account (#5547): consent for an account no longer connected goes with it.
    await f.confirmTraining();
    // Through the real paths: the search marks voyage, records its audit line and names its threads, and keeps a cursor in memory.
    const search = await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    const cursor = (search as { result: { next_cursor: string | null } }).result.next_cursor;
    expect(cursor, "GOOGLE_CURSOR_IN_MEMORY").toMatch(/^gc_/);
    // ogygia's first read: the owner's card grants the session, Google's dialog is answered, and the chat's record of the result fails once: a gap.
    const recordItems = f.grants.recordItems;
    let failOnce = true;
    f.grants.recordItems = (...args) => {
      if (!failOnce) return recordItems(...args);
      failOnce = false;
      return Promise.reject(
        Object.assign(new Error("disk full"), { name: "SQLiteError", code: "SQLITE_FULL" }),
      );
    };
    const input = { target: "thread", id: HALL, view: "content" };
    const first = await f.call("ogygia", "brain_google_gmail_read", input);
    expect(first, "GOOGLE_FIRST_READ").toMatchObject({ ok: true });
    // The second read is answered by that grant, and its answered dialog is kept; its result goes through the Activity recorder.
    const second = await f.call("ogygia", "brain_google_gmail_read", input);
    expect(second, "GOOGLE_SECOND_READ").toMatchObject({ ok: true });
    await f.recorded("ogygia", "toolu_hall", "brain_google_gmail_read", input, second);
    // A chat with no mark (its rows predate the marker): disconnect leaves the chat, but no row of the account's.
    await f.chat("pylos", "Nestor's sandy Pylos");
    seedStores(f.db, "pylos", f.owner);
    // A taint is safety evidence, not a value Google gave: it stays.
    f.db
      .prepare(
        "INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES('ogygia','turn-ogygia',1,'taint',1,'interactive',?)",
      )
      .run(
        JSON.stringify({
          source: "google_result",
          tool: "brain_google_gmail_read",
          detail: "gmail.thread.get thread",
        }),
      );
    // The controls: the real paths filled every store, and the scan reaches every Activity table.
    const count = (sql: string) => (f.db.query(sql).get() as { n: number }).n;
    expect(
      {
        grants: count("SELECT COUNT(*) AS n FROM google_read_grants WHERE session_id='ogygia'"),
        answers: count("SELECT COUNT(*) AS n FROM google_read_answers WHERE session_id='ogygia'"),
        items: count(
          "SELECT COUNT(*) AS n FROM google_read_items WHERE session_id IN ('voyage','ogygia')",
        ),
        gaps: count("SELECT COUNT(*) AS n FROM google_read_item_gaps WHERE session_id='ogygia'"),
        // The note rule's record (#5126): ids from both chats' results, and the hall thread's content mark.
        notes: count(
          "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id IN ('voyage','ogygia') AND kind='id'",
        ),
        // The unmarked chat stays, so only the purge empties its record.
        unmarkedNotes: count(
          "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id='pylos'",
        ),
        content: count(
          "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id='ogygia' AND kind='content'",
        ),
        calls: count(
          "SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call' AND session_id IN ('voyage','ogygia')",
        ),
        activity: count("SELECT COUNT(*) AS n FROM activity_events WHERE span_id='toolu_hall'"),
      },
      "GOOGLE_REAL_PATHS_SEEDED",
    ).toEqual({
      grants: 1,
      answers: 1,
      items: expect.any(Number),
      gaps: 1,
      notes: expect.any(Number),
      unmarkedNotes: 2,
      content: 1,
      calls: 3,
      activity: 2,
    });
    expect(
      count(
        "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id IN ('voyage','ogygia') AND kind='id'",
      ),
      "NOTE_PRINTS_RECORDED",
    ).toBeGreaterThan(0);
    expect(
      count("SELECT COUNT(*) AS n FROM google_read_items WHERE session_id IN ('voyage','ogygia')"),
      "GOOGLE_ITEMS_RECORDED",
    ).toBeGreaterThan(0);
    expect(
      tables(f.db).filter((table) => table.startsWith("activity_")),
      "ACTIVITY_TABLES_SCANNED",
    ).toEqual(
      expect.arrayContaining([
        "activity_changes",
        "activity_events",
        "activity_run_rollups",
        "activity_spans",
        "activity_turn_lifecycles",
      ]),
    );
    expect(holding(f.db, HALL), "GOOGLE_EVERY_STORE_SEEDED").toEqual([
      "google_read_answers.answer_json",
      "google_read_grants.account_identity",
      "google_read_item_gaps.detail",
      "google_read_items.item_id",
      "governance_events.payload",
    ]);
    expect(holding(f.db, SUBJECT), "GOOGLE_SUBJECT_SEEDED").toEqual([
      "google_read_answers.answer_json",
      "google_read_items.item_json",
    ]);
    expect(holding(f.db, DIALOG), "GOOGLE_DIALOG_SEEDED").toEqual([
      "google_read_answers.answer_json",
    ]);
    const preview = await f.disconnect.preview();
    expect(preview, "GOOGLE_PREVIEW").toEqual({
      credential: {
        state: "available",
        reason: null,
        account: "odysseus@example.com",
        revocation: null,
      },
      chats: [
        { sessionId: "ogygia", title: "Calypso's island", markedAt: "2026-07-12T09:05:00.000Z" },
        { sessionId: "voyage", title: "Odysseus sets sail", markedAt: "2026-07-12T09:05:00.000Z" },
      ],
      unfinished: [],
      purges: ["google_home", ...GOOGLE_HOST_STORES],
      unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
    });
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: reviewed(f), keep: [] });
    expect(outcome, "GOOGLE_DISCONNECTED").toEqual({
      ok: true,
      result: {
        status: "complete",
        account: "odysseus@example.com",
        revocation: { state: "revoked", reason: null, manualStep: null },
        token: "removed",
        intent: "kept",
        home: { removed: [GOOGLE_TOKEN_FILE, GOOGLE_GENERATION_FILE], failed: [] },
        stores: GOOGLE_HOST_STORES.map((store) => ({ store, outcome: "purged" })),
        unrecordedWrites: 0,
        chats: { deleted: ["ogygia", "voyage"], kept: [], failed: [] },
        unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
      },
    });
    // What survives, listed: no table, Activity's included, holds the thread id, its subject or Google's dialog, though the unmarked chat stays.
    expect(
      f.db.query("SELECT id FROM chat_lifecycles ORDER BY id").all(),
      "GOOGLE_UNMARKED_CHAT_NOT_DELETED",
    ).toEqual([{ id: "ogygia" }, { id: "voyage" }]);
    expect(holding(f.db, HALL), "GOOGLE_NOTHING_HOLDS_THE_THREAD_ID").toEqual([]);
    expect(holding(f.db, SUBJECT), "GOOGLE_NOTHING_HOLDS_THE_SUBJECT").toEqual([]);
    expect(holding(f.db, DIALOG), "GOOGLE_NOTHING_HOLDS_THE_DIALOG").toEqual([]);
    for (const table of [
      "google_read_grants",
      "google_read_answers",
      "google_read_items",
      "google_read_item_gaps",
      "google_chat_markers",
      "google_note_prints",
      "google_training_confirmations",
    ]) {
      expect(
        f.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get(),
        `GOOGLE_STORE_EMPTY: ${table}`,
      ).toEqual({ n: 0 });
    }
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_CALL_EVENTS_PURGED",
    ).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='taint'").get(),
      "GOOGLE_TAINT_KEPT",
    ).toEqual({ n: 1 });
    // Activity keeps its spans (chat deletion leaves them), and they hold only withheld records (#5125).
    expect(
      count("SELECT COUNT(*) AS n FROM activity_events WHERE span_id='toolu_hall'"),
      "ACTIVITY_SPAN_KEPT_WITHHELD",
    ).toBe(2);
    // The home holds only the kept disconnect, content-free, which keeps Google closed until a connect completes (#5571).
    expect(readdirSync(f.home), "GOOGLE_HOME_EMPTY").toEqual([GOOGLE_DISCONNECT_FILE]);
    expect(readGoogleDisconnectIntent(f.home), "GOOGLE_DISCONNECT_KEPT_ENDED").toEqual({
      state: "kept",
      intent: {
        connection: "11111111111111111111111111111111",
        phase: "ended",
        cause: null,
        at: expect.any(String),
      },
    });
    expect(
      f.google.calls.filter((url) => url === GOOGLE_REVOKE_ENDPOINT),
      "GOOGLE_REVOKED_ONCE",
    ).toHaveLength(1);
    // The host's memory: voyage's search cursor is gone, asked for in voyage's own scope once the account is connected again.
    await f.reconnect();
    expect(
      await f.call("voyage", "brain_google_gmail_search", {
        query: "from:penelope",
        cursor,
        view: "structured",
      }),
      "GOOGLE_CURSOR_FORGOTTEN",
    ).toMatchObject({ ok: false, error: { code: "invalid_input", reason: "cursor" } });
  });

  test("google disconnect: every marked chat not kept is deleted through the lifecycle, a kept chat's own rows survive byte-identical (its read grants and google_call audit lines go, as every chat's do), an unmarked chat is untouched", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.chat("aeaea", "Circe's island");
    // Marked by their own results only: a structured search and a content read.
    await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    await f.call("ogygia", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    seedStores(f.db, "ogygia", f.owner);
    // Authority and audit go whatever is kept; the kept chat itself is every other row.
    const chatOnly = (table: string, row: Record<string, unknown>) =>
      table === "google_read_grants" ||
      (table === "governance_events" && row.kind === "google_call");
    const keptBefore = rowsOf(f.db, "ogygia", chatOnly),
      untouchedBefore = rowsOf(f.db, "aeaea");
    expect(
      keptBefore.some((row) => row.startsWith("google_read_items")),
      "GOOGLE_KEPT_CHAT_HOLDS_GOOGLE_DATA",
    ).toBe(true);
    expect(
      keptBefore.some((row) => row.startsWith("google_note_prints")),
      "NOTE_PRINTS_IN_THE_KEPT_CHAT",
    ).toBe(true);
    const outcome = await f.disconnect.confirm(f.owner, {
      reviewed: ["ogygia", "voyage"],
      keep: ["ogygia"],
    });
    expect(outcome, "GOOGLE_DISCONNECTED").toMatchObject({
      ok: true,
      result: {
        status: "complete",
        chats: {
          deleted: ["voyage"],
          kept: [{ sessionId: "ogygia", holdsGoogleData: true }],
          failed: [],
        },
      },
    });
    expect(
      f.removals.map((removal) => removal.sessionId),
      "GOOGLE_MARKED_CHAT_DELETED_THROUGH_THE_LIFECYCLE",
    ).toEqual(["voyage"]);
    expect(
      f.db.query("SELECT id FROM chat_lifecycles").all(),
      "GOOGLE_ONLY_THE_MARKED_CHAT_RETIRED",
    ).toEqual([{ id: "voyage" }]);
    expect(holding(f.db, "Odysseus sets sail"), "GOOGLE_DELETED_CHAT_TEXT_GONE").toEqual([]);
    expect(rowsOf(f.db, "ogygia", chatOnly), "GOOGLE_KEPT_CHAT_BYTE_IDENTICAL").toEqual(keptBefore);
    expect(rowsOf(f.db, "aeaea"), "GOOGLE_UNMARKED_CHAT_UNTOUCHED").toEqual(untouchedBefore);
    expect(
      f.store.marked().map((chat) => chat.sessionId),
      "GOOGLE_KEPT_CHAT_STAYS_MARKED",
    ).toEqual(["ogygia"]);
  });

  test("google disconnect: every training confirmation for the account goes, another account's stays, and a reconnect warns again (#5547)", async () => {
    const f = await fixture({ training: "unconfirmed" });
    // The owner proceeds on a training warning; Google's read cards are answered once.
    f.decide(async (request) =>
      (request.input as { request?: unknown }).request === "training"
        ? { behavior: "allow", updatedInput: { choice: "PROCEED" } }
        : { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } },
    );
    // Confirmed for the account, and for another account the host was never connected to.
    await f.confirmTraining();
    await createGoogleTrainingConfirmations(f.db, f.writer).confirm({
      id: "telemachus-training-confirmed",
      brainId: "/ithaca/brain",
      recipient: {
        kind: "model",
        backend: "claude",
        origin: "https://api.anthropic.com",
        billing: "subscription",
        vendor: "anthropic",
      },
      account: "telemachus@example.com",
      principalId: f.owner,
      at: Date.parse("2026-07-12T09:00:00Z"),
    });
    const accounts = () =>
      (
        f.db.query("SELECT account FROM google_training_confirmations ORDER BY account").all() as {
          account: string;
        }[]
      ).map((row) => row.account);
    expect(accounts(), "GOOGLE_CONFIRMATIONS_SEEDED").toEqual([
      "odysseus@example.com",
      "telemachus@example.com",
    ]);
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: reviewed(f), keep: [] });
    expect(
      accounts().filter((account) => account === "odysseus@example.com"),
      "DISCONNECT_PURGES_ACCOUNT_CONFIRMATIONS",
    ).toEqual([]);
    expect(accounts(), "DISCONNECT_KEEPS_OTHER_ACCOUNT_CONFIRMATIONS").toEqual([
      "telemachus@example.com",
    ]);
    expect(outcome, "GOOGLE_DISCONNECTED").toMatchObject({
      ok: true,
      result: {
        status: "complete",
        stores: expect.arrayContaining([
          { store: "google_training_confirmations", outcome: "purged" },
        ]),
      },
    });
    // Reconnected as a completed connect leaves the home, the same account's first read asks again before anything reaches Google.
    await f.reconnect();
    await f.chat("ithaca", "Home at last");
    const search = await f.call("ithaca", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    expect(
      f.cards
        .filter((card) => (card.input as { request?: unknown }).request === "training")
        .map((card) => (card.input as { account: unknown }).account),
      "RECONNECT_WARNS_AGAIN",
    ).toEqual(["odysseus@example.com"]);
    expect(search, "GOOGLE_RECONNECTED_SEARCH").toMatchObject({ ok: true });
  });

  test("google disconnect: a chat marked since the preview refuses the confirm, and nothing changes", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.chat("ogygia", "Calypso's island");
    await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    const seen = reviewed(f);
    await f.call("ogygia", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    expect(
      await f.disconnect.confirm(f.owner, { reviewed: seen, keep: [] }),
      "GOOGLE_STALE",
    ).toEqual({ ok: false, refused: "stale" });
    expect(
      await f.disconnect.confirm(f.owner, { reviewed: seen, keep: ["ithaca"] }),
      "GOOGLE_KEEP_MUST_BE_REVIEWED",
    ).toEqual({ ok: false, refused: "invalid" });
    expect(await f.disconnect.confirm(f.owner, { reviewed: seen }), "GOOGLE_KEEP_REQUIRED").toEqual(
      { ok: false, refused: "invalid" },
    );
    expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), "GOOGLE_TOKEN_KEPT").toBe(true);
    expect(f.google.calls.includes(GOOGLE_REVOKE_ENDPOINT), "GOOGLE_NOTHING_REVOKED").toBe(false);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get(),
      "GOOGLE_NOTHING_DELETED",
    ).toEqual({ n: 0 });
  });

  test("google disconnect: a revocation Google refuses or cannot take still purges everything locally and says what to do by hand", async () => {
    for (const [name, answer, reason] of [
      ["unavailable", () => new Response(null, { status: 503 }), "revoke_unavailable"],
      [
        "refused",
        () => Response.json({ error: "invalid_request" }, { status: 400 }),
        "revoke_refused",
      ],
    ] as const) {
      const f = await fixture({ revoke: [answer] });
      await f.chat("voyage", "Odysseus sets sail");
      await f.call("voyage", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      });
      seedStores(f.db, "voyage", f.owner);
      const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["voyage"], keep: [] });
      expect(outcome, `GOOGLE_REVOCATION_FAILED_STILL_PURGES: ${name}`).toMatchObject({
        ok: true,
        result: {
          status: "revocation_failed",
          revocation: {
            state: "failed",
            reason,
            manualStep: expect.stringContaining("https://myaccount.google.com/connections"),
          },
          token: "removed",
          stores: GOOGLE_HOST_STORES.map((store) => ({ store, outcome: "purged" })),
          chats: { deleted: ["voyage"], kept: [], failed: [] },
        },
      });
      expect(holding(f.db, HALL), `GOOGLE_NOTHING_LEFT: ${name}`).toEqual([]);
      expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), `GOOGLE_TOKEN_REMOVED: ${name}`).toBe(
        false,
      );
      expect(
        f.reports.some((line) => line.includes("revocation_failed")),
        `GOOGLE_FAILURE_LOGGED: ${name}`,
      ).toBe(true);
    }
  });

  test("google disconnect: through its routes, only the Google owner may preview or confirm it, and a bad request changes nothing", async () => {
    const f = await fixture();
    await f.chat("voyage", "Odysseus sets sail");
    await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    let owner = true,
      principal: { id: string } | null = { id: f.owner };
    const app = new Hono<AppEnv>();
    app.use(async (c, next) => {
      if (principal) c.set("principal", principal as never);
      await next();
    });
    app.route(
      "/api",
      createGoogleDisconnectRoutes({ disconnect: f.disconnect, authorized: () => owner }),
    );
    const post = (body: unknown, type = "application/json") =>
      app.request("/api/google/disconnect", {
        method: "POST",
        headers: { "content-type": type },
        body: JSON.stringify(body),
      });
    owner = false;
    expect((await app.request("/api/google/disconnect")).status, "GOOGLE_PREVIEW_OWNER_ONLY").toBe(
      403,
    );
    expect(
      (await post({ reviewed: ["voyage"], keep: [] })).status,
      "GOOGLE_CONFIRM_OWNER_ONLY",
    ).toBe(403);
    principal = null;
    expect(
      (await app.request("/api/google/disconnect")).status,
      "GOOGLE_PREVIEW_NEEDS_A_PRINCIPAL",
    ).toBe(401);
    principal = { id: f.owner };
    owner = true;
    const preview = await app.request("/api/google/disconnect");
    expect(
      [preview.status, preview.headers.get("cache-control")],
      "GOOGLE_PREVIEW_PRIVATE",
    ).toEqual([200, "private, no-store"]);
    expect(await preview.json(), "GOOGLE_PREVIEW_LISTS_THE_CHAT").toMatchObject({
      chats: [{ sessionId: "voyage" }],
    });
    expect(
      (await post({ reviewed: ["voyage"], keep: [] }, "text/plain")).status,
      "GOOGLE_CONFIRM_JSON_ONLY",
    ).toBe(415);
    const invalid = await post({ reviewed: "voyage" });
    expect([invalid.status, (await invalid.json()).reason], "GOOGLE_CONFIRM_INVALID").toEqual([
      400,
      "invalid",
    ]);
    expect(existsSync(join(f.home, GOOGLE_TOKEN_FILE)), "GOOGLE_NOTHING_CHANGED").toBe(true);
    const done = await post({ reviewed: ["voyage"], keep: [] });
    expect([done.status, (await done.json()).status], "GOOGLE_CONFIRMED").toEqual([
      200,
      "complete",
    ]);
  });
});

describe("unfinished deletions, revocation and the credential's memory", () => {
  test("google disconnect: a chat whose deletion did not finish stays in the next preview, and the next confirm continues it under the same operation", async () => {
    const f = await fixture({ removals: ["partial", "partial"] });
    // The owner's own deletion of another chat, unfinished too: disconnect neither lists nor continues it.
    await f.chat("pylos", "Nestor's sandy Pylos");
    expect(
      await f.deletion.delete({
        operationId: "delete-pylos",
        principalId: f.owner,
        target: { sessionId: "pylos" },
        expected: { backendId: "claude", generation: 1 },
      }),
      "GOOGLE_OWNER_DELETION_UNFINISHED",
    ).toMatchObject({ status: "retired", receipt: { status: "partial" } });
    await f.chat("voyage", "Odysseus sets sail");
    await f.call("voyage", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    const first = await f.disconnect.confirm(f.owner, { reviewed: ["voyage"], keep: [] });
    expect(first, "GOOGLE_PARTIAL_DELETION_REPORTED").toMatchObject({
      ok: true,
      result: {
        status: "partial",
        chats: { deleted: [], failed: [{ sessionId: "voyage", reason: "partial" }] },
      },
    });
    const operation = (
      f.db.query("SELECT operation_id FROM chat_lifecycles WHERE id='voyage'").get() as {
        operation_id: string;
      }
    ).operation_id;
    expect((await f.disconnect.preview()).unfinished, "GOOGLE_UNFINISHED_STAYS_VISIBLE").toEqual([
      { sessionId: "voyage", operationId: operation, cleanup: "partial" },
    ]);
    // The next confirm reviews nothing new: the deletion was already confirmed, so it is continued, not started again.
    const second = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(second, "GOOGLE_RETRY_FINISHES_IT").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { deleted: ["voyage"], kept: [], failed: [] } },
    });
    expect(
      f.removals.map((removal) => [removal.sessionId, removal.operationId]),
      "GOOGLE_RETRY_CONTINUES_THE_SAME_OPERATION",
    ).toEqual([
      ["pylos", "delete-pylos"],
      ["voyage", operation],
      ["voyage", operation],
    ]);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles WHERE id='voyage'").get(),
      "GOOGLE_ONE_LIFECYCLE",
    ).toEqual({ n: 1 });
    expect((await f.disconnect.preview()).unfinished, "GOOGLE_NOTHING_UNFINISHED").toEqual([]);
  });

  test("google disconnect: a kept revocation record that cannot be read restricts reads, but proves nothing, so disconnect still revokes the grant", async () => {
    for (const [name, answer, expected] of [
      [
        "revoked",
        () => new Response(null, { status: 200 }),
        { status: "complete", revocation: { state: "revoked", reason: null, manualStep: null } },
      ],
      [
        "failed",
        () => new Response(null, { status: 503 }),
        {
          status: "revocation_failed",
          revocation: {
            state: "failed",
            reason: "revoke_unavailable",
            manualStep: expect.stringContaining("https://myaccount.google.com/connections"),
          },
        },
      ],
    ] as const) {
      const f = await fixture({ revoke: [answer] });
      writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
      expect(
        await f.credential.status(),
        `GOOGLE_UNREADABLE_RECORD_RESTRICTS: ${name}`,
      ).toMatchObject({ reason: "revoked", revocation: { cause: "record_unreadable" } });
      const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
      expect(outcome, `GOOGLE_UNREADABLE_RECORD_STILL_REVOKES: ${name}`).toMatchObject({
        ok: true,
        result: { ...expected, token: "removed" },
      });
      expect(
        f.google.calls.filter((url) => url === GOOGLE_REVOKE_ENDPOINT),
        `GOOGLE_UNREADABLE_RECORD_REVOKE_SENT: ${name}`,
      ).toHaveLength(1);
      expect(readdirSync(f.home), `GOOGLE_UNREADABLE_RECORD_PURGED: ${name}`).toEqual([
        GOOGLE_DISCONNECT_FILE,
      ]);
    }
  });

  test("google disconnect: without the token key the home's Google files are still removed, and the revocation it could not send says what to do by hand", async () => {
    const f = await fixture({ key: null });
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_NO_KEY_STILL_PURGES_THE_HOME").toEqual({
      ok: true,
      result: {
        status: "revocation_failed",
        account: null,
        revocation: {
          state: "failed",
          reason: "token_key_unset",
          manualStep: expect.stringContaining("https://myaccount.google.com/connections"),
        },
        token: "removed",
        intent: "kept",
        home: {
          removed: [GOOGLE_TOKEN_FILE, GOOGLE_GENERATION_FILE, GOOGLE_REVOCATION_FILE],
          failed: [],
        },
        stores: GOOGLE_HOST_STORES.map((store) => ({ store, outcome: "purged" })),
        unrecordedWrites: 0,
        chats: { deleted: [], kept: [], failed: [] },
        unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
      },
    });
    expect(readdirSync(f.home), "GOOGLE_NO_KEY_HOME_EMPTY").toEqual([GOOGLE_DISCONNECT_FILE]);
    expect(f.google.calls, "GOOGLE_NO_KEY_NOTHING_SENT").toEqual([]);
  });

  test("google disconnect: the credential drops its decrypted record, and a refresh still in flight stores nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      refresh: [
        async () => {
          await held;
          return Response.json({
            access_token: "ya29.held-through-disconnect",
            expires_in: 3599,
            token_type: "Bearer",
          });
        },
      ],
    });
    const pending = f.credential.accessToken(new AbortController().signal).then(
      (token) => token,
      (error: unknown) => (error instanceof GoogleTokenError ? error.reason : String(error)),
    );
    await until(() => f.google.calls.includes(GOOGLE_TOKEN_ENDPOINT), "the held refresh");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_DISCONNECTED").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    release();
    expect(await pending, "GOOGLE_HELD_REFRESH_HANDS_OUT_NOTHING").not.toBe(
      "ya29.held-through-disconnect",
    );
    // The same grant connected again: had the held refresh kept its token, it would be handed out without asking Google.
    await f.reconnect({});
    const refreshes = f.google.calls.filter((url) => url === GOOGLE_TOKEN_ENDPOINT).length;
    expect(
      await f.credential.accessToken(new AbortController().signal),
      "GOOGLE_HELD_REFRESH_KEPT_NOTHING",
    ).toBe("ya29.loom");
    expect(
      f.google.calls.filter((url) => url === GOOGLE_TOKEN_ENDPOINT).length,
      "GOOGLE_REFRESHED_AGAIN",
    ).toBe(refreshes + 1);
    // The reader's last decrypted record went with the disconnect, before this later read opened the file again.
    expect(f.forgotten, "GOOGLE_READER_FORGETS_ON_DISCONNECT").toEqual(["forget"]);
  });
});

describe("the admission fence", () => {
  test("google fence: a result Google returns while confirm runs is withheld and records nothing: no mark, audit line, named item or cursor", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Google answers late and the transport ignores the cancellation, so the answer does arrive after the fence.
    const f = await fixture({
      mail: { search_threads: { ...ithacaMail().search_threads!, wait: held } },
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
    });
    await f.chat("scheria", "The Phaeacians' hall");
    let settled = false;
    const answer = f
      .call("scheria", "brain_google_gmail_search", { query: "from:penelope", view: "structured" })
      .finally(() => {
        settled = true;
      });
    await until(() => f.mcp.callsOf("search_threads").length > 0, "the held search");
    expect(f.store.marked(), "GOOGLE_NOTHING_MARKED_YET").toEqual([]);
    const confirmed = f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    release();
    const outcome = await confirmed;
    expect(settled, "GOOGLE_CONFIRM_WAITED_FOR_THE_CALL").toBe(true);
    const result = await answer;
    expect(result, "GOOGLE_HELD_RESULT_WITHHELD").toEqual({
      ok: false,
      tool: "brain_google_gmail_search",
      error: { code: "unavailable", reason: "disconnected", message: expect.any(String) },
    });
    expect(JSON.stringify(result).includes(HALL), "GOOGLE_HELD_RESULT_CARRIES_NOTHING").toBe(false);
    expect(outcome, "GOOGLE_HELD_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { deleted: [], kept: [], failed: [] } },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers").get(),
      "GOOGLE_HELD_RESULT_MARKS_NOTHING",
    ).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_HELD_RESULT_AUDITS_NOTHING",
    ).toEqual({ n: 0 });
    expect(holding(f.db, HALL), "GOOGLE_HELD_RESULT_KEEPS_NOTHING").toEqual([]);
  });

  test("google fence: a chat a cancelled call marked after the owner's review is reported, never deleted unreviewed", async () => {
    let release!: () => void,
      ended!: () => void,
      marking = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const callEnded = new Promise<void>((resolve) => {
      ended = resolve;
    });
    // The revocation waits for the call: without a fence, its mark would land before the purge reads the marks again.
    const f = await fixture({
      revoke: [
        async () => {
          await callEnded;
          return new Response(null, { status: 200 });
        },
      ],
      marked: async (turn, mark) => {
        if (turn.sessionId() === "aeaea") {
          marking = true;
          await held;
        }
        await mark();
      },
    });
    await f.chat("aeaea", "Circe's island");
    const answer = f
      .call("aeaea", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" })
      .finally(() => ended());
    await until(() => marking, "the read's mark, held");
    expect(f.store.marked(), "GOOGLE_NOT_MARKED_AT_REVIEW").toEqual([]);
    const confirmed = f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    release();
    const [result, outcome] = await Promise.all([answer, confirmed]);
    expect(result, "GOOGLE_MARKED_CALL_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(outcome, "GOOGLE_UNREVIEWED_CHAT_REPORTED").toMatchObject({
      ok: true,
      result: {
        status: "partial",
        chats: { deleted: [], failed: [{ sessionId: "aeaea", reason: "unreviewed" }] },
      },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get(),
      "GOOGLE_UNREVIEWED_CHAT_NOT_DELETED",
    ).toEqual({ n: 0 });
    expect(
      (await f.disconnect.preview()).chats.map((chat) => chat.sessionId),
      "GOOGLE_UNREVIEWED_CHAT_IN_NEXT_PREVIEW",
    ).toEqual(["aeaea"]);
    // Withheld once its mark landed: no taint, and nothing named for the chat.
    expect(f.taints, "GOOGLE_WITHHELD_CALL_TAINTS_NOTHING").toEqual([]);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(),
      "GOOGLE_WITHHELD_CALL_NAMES_NOTHING",
    ).toEqual({ n: 0 });
  });

  test("google fence: a result that arrives after the drain bound and the purge is withheld, and recreates nothing the purge emptied", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      fenceDrainMs: 50,
      mail: { search_threads: { ...ithacaMail().search_threads!, wait: held } },
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
    });
    await f.chat("scheria", "The Phaeacians' hall");
    const answer = f.call("scheria", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    await until(() => f.mcp.callsOf("search_threads").length > 0, "the held search");
    // Confirm stops waiting for the cancelled call and purges while Google still holds the answer.
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_LATE_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    release();
    expect(await answer, "GOOGLE_LATE_RESULT_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers").get(),
      "GOOGLE_LATE_RESULT_MARKS_NOTHING",
    ).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(),
      "GOOGLE_LATE_RESULT_NAMES_NOTHING",
    ).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_LATE_RESULT_AUDITS_NOTHING",
    ).toEqual({ n: 0 });
    expect(
      f.reports.some((line) => line.includes("still ran")),
      "GOOGLE_LATE_DRAIN_BOUND_LOGGED",
    ).toBe(true);
  });

  test("google fence: a call fenced while it records the names its result returned is withheld, and consults nothing more", async () => {
    let release!: () => void,
      entered = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The training gate's rechecks, by stage: the recipient check before the result returns is for a result that may still return.
    const rechecks: string[] = [];
    const f = await fixture({
      training: {
        admit: async () => ({
          ok: true,
          recheck: (stage) => {
            rechecks.push(stage);
            return null;
          },
        }),
      },
    });
    const recordItems = f.grants.recordItems;
    f.grants.recordItems = async (...args) => {
      entered = true;
      await held;
      return recordItems(...args);
    };
    await f.chat("ithaca", "The hall at Ithaca");
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    await until(() => entered, "the names, held");
    const confirmed = f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] });
    release();
    const [result, outcome] = await Promise.all([answer, confirmed]);
    expect(result, "GOOGLE_FENCED_DURING_NAMES_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(outcome, "GOOGLE_FENCED_DURING_NAMES_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { deleted: ["ithaca"] } },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(),
      "GOOGLE_FENCED_DURING_NAMES_PURGED",
    ).toEqual({ n: 0 });
    // Withheld as soon as the names were kept (#5594): the release recheck never ran for it. Each request's own
    // dispatch recheck (#5573) may run; none is a release.
    expect(rechecks.length, "GOOGLE_FENCED_DURING_NAMES_DISPATCHED").toBeGreaterThan(0);
    expect(
      rechecks.filter((stage) => stage !== "dispatch"),
      "GOOGLE_FENCED_DURING_NAMES_NO_RELEASE_RECHECK",
    ).toEqual([]);
  });

  test("google fence: a call fenced while its taint is recorded, past the drain bound, names nothing after the purge, even in a kept chat", async () => {
    let release!: () => void,
      entered = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      fenceDrainMs: 50,
      untrusted: async () => {
        entered = true;
        await held;
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    await until(() => entered, "the taint, held");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(outcome, "GOOGLE_FENCED_DURING_TAINT_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { kept: [{ sessionId: "ithaca" }] } },
    });
    release();
    expect(await answer, "GOOGLE_FENCED_DURING_TAINT_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_read_items").get(),
      "GOOGLE_FENCED_DURING_TAINT_NAMES_NOTHING",
    ).toEqual({ n: 0 });
  });

  // #5573 review F5: the fence is read again after each audit line is written. A call fenced while one was being written
  // returns `disconnected`, never Google's answer nor a training refusal, and writes no further line; the line it wrote
  // before the fence goes with the purge.
  test("google fence: a call fenced while its audit line is written returns nothing of Google's, and its line goes with the purge (#5573)", async () => {
    let confirmed:
      | ReturnType<Awaited<ReturnType<typeof fixture>>["disconnect"]["confirm"]>
      | undefined;
    const lines: string[] = [];
    // The fence goes up inside the line's write, which then ends: no drain bound is needed.
    const f = await fixture({
      audited: (event) => {
        lines.push(event.outcome);
        confirmed ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
      },
    });
    // The disconnect ends before the database closes, whatever the assertions found.
    cleanups.push(async () => {
      await confirmed?.catch(() => {});
    });
    await f.chat("ithaca", "The hall at Ithaca");
    const result = await f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    expect(confirmed, "the fence went up while the line was written").toBeDefined();
    expect(JSON.stringify(result), "GOOGLE_FENCED_DURING_AUDIT_RETURNS_NO_MAIL").not.toContain(
      SUBJECT,
    );
    expect(result, "GOOGLE_FENCED_DURING_AUDIT_DISCONNECTED").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(await confirmed, "GOOGLE_FENCED_DURING_AUDIT_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    expect(lines, "GOOGLE_FENCED_DURING_AUDIT_ONE_LINE").toEqual(["returned"]);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_FENCED_DURING_AUDIT_LINE_PURGED",
    ).toEqual({ n: 0 });
  });

  for (const stage of ["returned", "withheld"] as const) {
    test(`google fence: a call fenced while its ${stage === "returned" ? "line" : "correction"} is written, its recipient changed, returns disconnected, not the training refusal (#5573)`, async () => {
      let generation = 1,
        confirmed:
          | ReturnType<Awaited<ReturnType<typeof fixture>>["disconnect"]["confirm"]>
          | undefined;
      const lines: string[] = [];
      const f = await fixture({
        training: "unconfirmed",
        generation: () => generation,
        audited: (event) => {
          lines.push(event.outcome);
          // The recipient changes while the first line is written, so the call's result is withheld.
          if (event.outcome === "returned") generation++;
          if (event.outcome === stage)
            confirmed ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
        },
      });
      cleanups.push(async () => {
        await confirmed?.catch(() => {});
      });
      await f.confirmTraining();
      await f.chat("ithaca", "The hall at Ithaca");
      const result = await f.call("ithaca", "brain_google_gmail_read", {
        target: "thread",
        id: HALL,
        view: "content",
      });
      expect(confirmed, "the fence went up while the line was written").toBeDefined();
      expect(JSON.stringify(result), "GOOGLE_FENCED_CHANGED_RETURNS_NO_MAIL").not.toContain(
        SUBJECT,
      );
      expect(result, `GOOGLE_FENCE_WINS_OVER_TRAINING_REFUSAL ${stage}`).toMatchObject({
        ok: false,
        error: { code: "unavailable", reason: "disconnected" },
      });
      // Fenced at the first line, the call writes no correction; fenced at the correction, nothing after it.
      expect(lines, `GOOGLE_FENCED_CALL_WRITES_NO_FURTHER_LINE ${stage}`).toEqual(
        stage === "returned" ? ["returned"] : ["returned", "withheld"],
      );
      expect(await confirmed, "the disconnect completes").toMatchObject({
        ok: true,
        result: { status: "complete" },
      });
      expect(
        f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
        "GOOGLE_FENCED_CHANGED_LINES_PURGED",
      ).toEqual({ n: 0 });
    });
  }

  test("google fence: a call whose audit line is held past the drain bound and the purge writes nothing after the purge, even when its recipient changes (#5573)", async () => {
    let release!: () => void,
      entered = false,
      generation = 1;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lines: string[] = [];
    // The first line is recorded, then its write is held while disconnect stops waiting for the call and purges.
    const f = await fixture({
      fenceDrainMs: 50,
      training: "unconfirmed",
      generation: () => generation,
      audited: async (event) => {
        lines.push(event.outcome);
        if (lines.length === 1) {
          entered = true;
          await held;
        }
      },
    });
    await f.confirmTraining();
    await f.chat("ithaca", "The hall at Ithaca");
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    // The held line ends and the call answers before the database closes, whatever the assertions found.
    cleanups.push(async () => {
      release();
      await answer.catch(() => {});
    });
    await until(() => entered, "the audit line, held");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(outcome, "GOOGLE_AUDIT_PAST_PURGE_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { kept: [{ sessionId: "ithaca" }] } },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "the call's first line went with the purge",
    ).toEqual({ n: 0 });
    // The recipient changes after the purge, then the line's write ends.
    generation++;
    release();
    const result = await answer;
    expect(JSON.stringify(result), "GOOGLE_AUDIT_PAST_PURGE_RETURNS_NO_MAIL").not.toContain(
      SUBJECT,
    );
    expect(result, "GOOGLE_AUDIT_PAST_PURGE_DISCONNECTED").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_AUDIT_PAST_PURGE_WRITES_NO_LINE",
    ).toEqual({ n: 0 });
    expect(lines, "GOOGLE_AUDIT_PAST_PURGE_NO_CORRECTION").toEqual(["returned"]);
  });

  test("google fence: a display read fenced while its audit line is written returns no body, and its line goes with the purge (#5573)", async () => {
    let confirmed:
      | ReturnType<Awaited<ReturnType<typeof fixture>>["disconnect"]["confirm"]>
      | undefined;
    const f = await fixture({
      audited: () => {
        confirmed ??= f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
      },
    });
    cleanups.push(async () => {
      await confirmed?.catch(() => {});
    });
    await f.chat("ithaca", "The hall at Ithaca");
    const result = await f.tools.messageBody(f.owner, POLICY, HALL_REPLY, "ithaca", {
      policyHash: POLICY_HASH,
      isCurrent: () => true,
    });
    expect(confirmed, "the fence went up while the line was written").toBeDefined();
    expect(JSON.stringify(result), "GOOGLE_BODY_FENCED_DURING_AUDIT_NO_BODY").not.toContain(
      "I will sail for Pylos",
    );
    expect(result, "GOOGLE_BODY_FENCED_DURING_AUDIT_DISCONNECTED").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(await confirmed, "the disconnect completes").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_BODY_FENCED_LINE_PURGED",
    ).toEqual({ n: 0 });
  });

  test("google fence: a card a running call waits on is withdrawn, and the call keeps nothing", async () => {
    // A short drain bound: were the card's wait never to end, confirm would go on without the call, and the watchdog below names it.
    const f = await fixture({
      fenceDrainMs: 1_000,
      mail: { [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!] },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(() => new Promise<PermissionDecision>(() => {}));
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    await until(() => f.cards.length > 0, "the read card");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    // A watchdog, not a product timing: without the fence the card's wait never ends, and this names that instead of hanging.
    const result = await Promise.race([
      answer,
      Bun.sleep(watchdogMs(5_000)).then(() => "still waiting on the card"),
    ]);
    expect(result as unknown, "GOOGLE_CARD_CALL_WITHHELD").toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "unavailable", reason: "disconnected" }),
      }),
    );
    expect(f.withdrawn, "GOOGLE_PENDING_CARD_WITHDRAWN").toEqual([f.cards[0]!.toolUseId]);
    expect(outcome, "GOOGLE_CARD_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    for (const table of [
      "google_read_grants",
      "google_read_answers",
      "google_read_items",
      "google_chat_markers",
    ]) {
      expect(
        f.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get(),
        `GOOGLE_CARD_CALL_KEEPS_NOTHING: ${table}`,
      ).toEqual({ n: 0 });
    }
  });

  test("google fence: a training card a running call waits on is withdrawn, nothing is confirmed, and Google is sent nothing", async () => {
    // A short drain bound: were the card's wait never to end, confirm would go on without the call, and the watchdog below names it.
    const f = await fixture({ fenceDrainMs: 1_000, training: "unconfirmed" });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(() => new Promise<PermissionDecision>(() => {}));
    const answer = f.call("ithaca", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    await until(() => f.cards.length > 0, "the training card");
    expect(f.cards[0]!.input, "GOOGLE_TRAINING_CARD_RAISED").toMatchObject({ request: "training" });
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    // A watchdog, not a product timing: without the fence the card's wait never ends, and this names that instead of hanging.
    const result = await Promise.race([
      answer,
      Bun.sleep(watchdogMs(5_000)).then(() => "still waiting on the card"),
    ]);
    expect(result as unknown, "GOOGLE_TRAINING_CARD_CALL_WITHHELD").toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "unavailable", reason: "disconnected" }),
      }),
    );
    expect(f.withdrawn, "GOOGLE_TRAINING_CARD_WITHDRAWN").toEqual([f.cards[0]!.toolUseId]);
    expect(outcome, "GOOGLE_TRAINING_CARD_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_training_confirmations").get(),
      "GOOGLE_TRAINING_NOTHING_CONFIRMED",
    ).toEqual({ n: 0 });
    expect(f.mcp.callsOf("search_threads"), "GOOGLE_TRAINING_CARD_NOTHING_SENT").toEqual([]);
  });

  test("google fence: after a disconnect every call and display read refuses and records nothing, until a connect completes", async () => {
    const f = await fixture();
    await f.chat("ithaca", "The hall at Ithaca");
    await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    // The same grant put back by hand, the kept disconnect removed by hand too, is not a reconnect: the fence holds.
    removeGoogleDisconnectIntent(f.home);
    await writeGoogleTokenFile(f.home, record(), KEY);
    expect(
      await f.credential.status(),
      "GOOGLE_HAND_RESTORED_GRANT_AVAILABLE_CONTROL",
    ).toMatchObject({ state: "available" });
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_FENCED_CALL_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      await f.tools.messageBody(f.owner, POLICY, HALL_REPLY, "ithaca", {
        policyHash: POLICY_HASH,
        isCurrent: () => true,
      }),
      "GOOGLE_FENCED_BODY_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      f.mcp.callsOf("search_threads").length + f.mcp.callsOf("get_message").length,
      "GOOGLE_FENCED_NOTHING_SENT",
    ).toBe(0);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "GOOGLE_FENCED_CALL_RECORDS_NOTHING",
    ).toEqual({ n: 0 });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_chat_markers").get(),
      "GOOGLE_FENCED_CALL_MARKS_NOTHING",
    ).toEqual({ n: 0 });
    // Another grant written by hand, with no connect's marker, is no completed connect either.
    await writeGoogleTokenFile(
      f.home,
      record({
        refreshToken: "1//odysseus-hand-written-grant",
        connectedAt: "2026-07-12T10:30:00.000Z",
      }),
      KEY,
    );
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_HAND_WRITTEN_GRANT_STAYS_FENCED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    // A completed connect: the fence lifts by itself.
    await f.reconnect();
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_FENCE_LIFTS_ON_RECONNECT",
    ).toMatchObject({ ok: true });
    expect(
      f.store.marked().map((chat) => chat.sessionId),
      "GOOGLE_MARKED_AGAIN_AFTER_RECONNECT",
    ).toEqual(["ithaca"]);
  });
});

describe("no write or answer after the fence (#5571)", () => {
  test("google fence: a held item-gap retry that outlives the drain bound writes no named item after the purge, even in a kept chat", async () => {
    let release!: () => void,
      entered = false,
      failNames = true,
      failGap = true,
      holdGap = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({ fenceDrainMs: 50 });
    await f.chat("ithaca", "The hall at Ithaca");
    const recordItems = f.grants.recordItems,
      markItemGap = f.grants.markItemGap;
    f.grants.recordItems = (...args) => {
      if (!failNames) return recordItems(...args);
      failNames = false;
      return Promise.reject(
        Object.assign(new Error("disk full"), { name: "SQLiteError", code: "SQLITE_FULL" }),
      );
    };
    f.grants.markItemGap = async (...args) => {
      if (failGap) {
        failGap = false;
        throw Object.assign(new Error("disk full"), { name: "SQLiteError", code: "SQLITE_FULL" });
      }
      if (holdGap) {
        entered = true;
        await held;
      }
      return markItemGap(...args);
    };
    const items = () =>
      (
        f.db
          .query("SELECT COUNT(*) AS n FROM google_read_items WHERE session_id='ithaca'")
          .get() as { n: number }
      ).n;
    // The first read answers, but neither its names nor its gap were saved: the gap is held in memory, retried by the chat's next call.
    expect(
      await f.call("ithaca", "brain_google_gmail_read", {
        target: "thread",
        id: HALL,
        view: "content",
      }),
      "GOOGLE_GAP_HELD_READ",
    ).toMatchObject({ ok: true });
    expect(items(), "GOOGLE_GAP_HELD_NO_NAMES_YET").toBe(0);
    holdGap = true;
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    await until(() => entered, "the held gap retry");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(outcome, "GOOGLE_HELD_GAP_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", chats: { kept: [{ sessionId: "ithaca" }] } },
    });
    release();
    expect(await answer, "GOOGLE_HELD_GAP_CALL_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(items(), "GOOGLE_HELD_GAP_RETRY_NAMES_NOTHING").toBe(0);
  });

  test("google fence: names whose write fails after the fence leave no gap marker behind the purge", async () => {
    let release!: () => void,
      entered = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({ fenceDrainMs: 50 });
    await f.chat("ithaca", "The hall at Ithaca");
    // The names are held past the drain bound, then fail: before the fence, that failure marks the chat's record incomplete.
    f.grants.recordItems = async () => {
      entered = true;
      await held;
      throw Object.assign(new Error("disk full"), { name: "SQLiteError", code: "SQLITE_FULL" });
    };
    const answer = f.call("ithaca", "brain_google_gmail_read", {
      target: "thread",
      id: HALL,
      view: "content",
    });
    await until(() => entered, "the held names");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(outcome, "GOOGLE_FENCED_FAILED_NAMES_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    release();
    expect(await answer, "GOOGLE_FENCED_FAILED_NAMES_WITHHELD").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "disconnected" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_read_item_gaps").get(),
      "GOOGLE_FENCED_FAILED_NAMES_MARK_NO_GAP",
    ).toEqual({ n: 0 });
  });

  test("google fence: a call whose audit line is held past the drain bound returns no result after disconnect reported complete", async () => {
    let release!: () => void,
      entered = false,
      holding = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      fenceDrainMs: 50,
      audit: async () => {
        if (holding) {
          entered = true;
          await held;
        }
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_AUDITED_CALL_CONTROL",
    ).toMatchObject({ ok: true });
    holding = true;
    const answer = f.call("ithaca", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    await until(() => entered, "the held audit line");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(outcome, "GOOGLE_HELD_AUDIT_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    release();
    const result = await answer;
    expect(result, "GOOGLE_HELD_AUDIT_CALL_WITHHELD").toEqual({
      ok: false,
      tool: "brain_google_gmail_search",
      error: { code: "unavailable", reason: "disconnected", message: expect.any(String) },
    });
    expect(JSON.stringify(result).includes(HALL), "GOOGLE_HELD_AUDIT_CALL_CARRIES_NOTHING").toBe(
      false,
    );
  });

  test("google fence: a message body whose audit line is held past the drain bound is not returned after disconnect reported complete", async () => {
    let release!: () => void,
      entered = false,
      holding = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      fenceDrainMs: 50,
      audit: async () => {
        if (holding) {
          entered = true;
          await held;
        }
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    const body = () =>
      f.tools.messageBody(f.owner, POLICY, HALL_REPLY, "ithaca", {
        policyHash: POLICY_HASH,
        isCurrent: () => true,
      });
    expect(await body(), "GOOGLE_AUDITED_BODY_CONTROL").toMatchObject({ ok: true });
    holding = true;
    const answer = body();
    await until(() => entered, "the held audit line");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_HELD_BODY_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete" },
    });
    release();
    expect(await answer, "GOOGLE_HELD_AUDIT_BODY_WITHHELD").toEqual({
      ok: false,
      error: { code: "unavailable", reason: "disconnected", message: expect.any(String) },
    });
  });
});

describe("the disconnect kept in the home (#5571)", () => {
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) =>
    pending.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
    );

  test("google disconnect: a revocation record the session already loaded as unreadable is not Google's refusal, so disconnect still revokes", async () => {
    const f = await fixture();
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    // The access path loads the record into the session: the call is refused, and Google is sent nothing.
    expect(
      await failure(f.credential.accessToken(signal())),
      "GOOGLE_UNREADABLE_LOADED_REFUSES",
    ).toBe("revoked");
    expect(f.google.calls, "GOOGLE_UNREADABLE_LOADED_SENDS_NOTHING").toEqual([]);
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_UNREADABLE_LOADED_STILL_REVOKES").toMatchObject({
      ok: true,
      result: { status: "complete", revocation: { state: "revoked", reason: null } },
    });
    expect(
      f.google.calls.filter((url) => url === GOOGLE_REVOKE_ENDPOINT),
      "GOOGLE_UNREADABLE_LOADED_REVOKE_SENT",
    ).toHaveLength(1);
  });

  test("google disconnect: the credential keeps the disconnect in the home before it sends Google the revocation", async () => {
    let home = "",
      seen: ReturnType<typeof readGoogleDisconnectIntent> | null = null;
    const f = await fixture({
      revoke: [
        () => {
          seen = readGoogleDisconnectIntent(home);
          return new Response(null, { status: 200 });
        },
      ],
    });
    home = f.home;
    expect(await f.credential.disconnect(), "GOOGLE_CREDENTIAL_DISCONNECTED").toMatchObject({
      revocation: { state: "revoked" },
      token: "removed",
      intent: "kept",
    });
    expect(seen as unknown, "GOOGLE_KEPT_BEFORE_THE_REVOCATION").toEqual({
      state: "kept",
      intent: {
        connection: "11111111111111111111111111111111",
        phase: "started",
        cause: null,
        at: expect.any(String),
      },
    });
  });

  test("google disconnect: kept in the home before the cancelled calls drain, so a restart meanwhile keeps Google closed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      mail: { search_threads: { ...ithacaMail().search_threads!, wait: held } },
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
    });
    await f.chat("scheria", "The Phaeacians' hall");
    const answer = f.call("scheria", "brain_google_gmail_search", {
      query: "from:penelope",
      view: "structured",
    });
    await until(() => f.mcp.callsOf("search_threads").length > 0, "the held search");
    // Confirm waits for the cancelled search; the host restarts before it ends.
    const confirmed = f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    const restarted = f.restart();
    expect(await restarted.credential.status(), "GOOGLE_KEPT_BEFORE_THE_DRAIN").toMatchObject({
      state: "unavailable",
      reason: "disconnected",
      disconnect: { phase: "started", cause: null, at: expect.any(String) },
      token: { present: true, opens: true },
    });
    expect(
      await restarted.call("scheria", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_RESTART_DURING_THE_DRAIN_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      [restarted.requests, restarted.oauth.calls],
      "GOOGLE_RESTART_DURING_THE_DRAIN_SENDS_NOTHING",
    ).toEqual([[], []]);
    release();
    expect(await confirmed, "GOOGLE_DRAINED_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", intent: "kept" },
    });
    await answer;
  });

  test("google disconnect: when the token file cannot be removed, a restart sends Google nothing, from the host's calls or its display reads, until a connect completes", async () => {
    let home = "";
    // The home stops being writable while Google revokes the grant: the token file stays.
    const f = await fixture({
      revoke: [
        async () => {
          chmodSync(home, 0o500);
          return new Response(null, { status: 200 });
        },
      ],
    });
    home = f.home;
    cleanups.push(() => chmodSync(home, 0o700));
    await f.chat("ithaca", "The hall at Ithaca");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_TOKEN_NOT_REMOVED").toMatchObject({
      ok: true,
      result: {
        status: "partial",
        token: "failed",
        intent: "kept",
        revocation: { state: "revoked" },
      },
    });
    chmodSync(home, 0o700);
    expect(existsSync(join(home, GOOGLE_TOKEN_FILE)), "GOOGLE_TOKEN_STILL_THERE").toBe(true);
    const restarted = f.restart();
    expect(await restarted.credential.status(), "GOOGLE_RESTART_STAYS_DISCONNECTED").toMatchObject({
      state: "unavailable",
      reason: "disconnected",
      disconnect: { phase: "started", cause: null },
      account: { email: "odysseus@example.com" },
    });
    expect(
      await restarted.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_RESTART_CALL_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      await restarted.tools.messageBody(f.owner, POLICY, HALL_REPLY, "ithaca", {
        policyHash: POLICY_HASH,
        isCurrent: () => true,
      }),
      "GOOGLE_RESTART_BODY_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      await failure(restarted.credential.accessToken(signal())),
      "GOOGLE_RESTART_NO_TOKEN",
    ).toBe("disconnected");
    expect(
      [restarted.requests, restarted.oauth.calls],
      "GOOGLE_RESTART_SENDS_GOOGLE_NOTHING",
    ).toEqual([[], []]);
    // A completed connect ends it: calls reach Google again.
    await f.reconnect();
    expect(
      await restarted.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_RESTART_RECONNECT_RESUMES",
    ).toMatchObject({ ok: true });
    expect(restarted.requests.length, "GOOGLE_RESTART_RECONNECT_REACHES_GOOGLE").toBeGreaterThan(0);
  });

  test("google disconnect: a kept disconnect that cannot be read restricts as one that can, and nothing is sent", async () => {
    const f = await fixture();
    await f.chat("ithaca", "The hall at Ithaca");
    writeFileSync(join(f.home, GOOGLE_DISCONNECT_FILE), "unravelled by night");
    const restarted = f.restart();
    expect(
      await restarted.credential.status(),
      "GOOGLE_UNREADABLE_DISCONNECT_RESTRICTS",
    ).toMatchObject({
      state: "unavailable",
      reason: "disconnected",
      disconnect: { phase: null, cause: "record_unreadable", at: null },
    });
    expect(
      await restarted.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_UNREADABLE_DISCONNECT_CALL_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(
      [restarted.requests, restarted.oauth.calls],
      "GOOGLE_UNREADABLE_DISCONNECT_SENDS_NOTHING",
    ).toEqual([[], []]);
  });

  test("google disconnect: a token file it cannot remove is kept as the cause, and /api/status shows it to the owner", async () => {
    const f = await fixture();
    // A directory where the token file belongs: it does not open, and unlink refuses it.
    rmSync(join(f.home, GOOGLE_TOKEN_FILE));
    mkdirSync(join(f.home, GOOGLE_TOKEN_FILE));
    writeFileSync(join(f.home, GOOGLE_TOKEN_FILE, "loom"), "woven");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "GOOGLE_TOKEN_DIRECTORY_NOT_REMOVED").toMatchObject({
      ok: true,
      result: { status: "partial", token: "failed", intent: "kept" },
    });
    expect(readGoogleDisconnectIntent(f.home), "GOOGLE_KEPT_CAUSE_TOKEN_NOT_REMOVED").toMatchObject(
      { state: "kept", intent: { phase: "ended", cause: "token_not_removed" } },
    );
    const hono = new Hono<AppEnv>();
    hono.use(async (c, next) => {
      c.set("principal", { id: f.owner, kind: "owner" } as never);
      await next();
    });
    hono.route(
      "/api",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getGoogle: async () => {
          const status = await f.credential.status();
          return {
            state: status.state,
            reason: status.reason,
            revocation: status.revocation ?? null,
            disconnect: status.disconnect ?? null,
          };
        },
      }),
    );
    expect(
      (await (await hono.request("/api/status")).json()).google,
      "GOOGLE_STATUS_SHOWS_THE_DISCONNECT",
    ).toEqual({
      state: "unavailable",
      reason: "disconnected",
      revocation: null,
      disconnect: { phase: "ended", cause: "token_not_removed", at: expect.any(String) },
    });
  });

  test("google disconnect: one that cannot be kept in the home says so, is partial, and never claims to outlive a restart", async () => {
    const f = await fixture();
    // A directory where the record belongs: it cannot be written.
    mkdirSync(join(f.home, GOOGLE_DISCONNECT_FILE));
    writeFileSync(join(f.home, GOOGLE_DISCONNECT_FILE, "loom"), "woven");
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    // Every other step finished: the grant revoked, the token removed, every store emptied. Only the record is missing.
    expect(outcome, "GOOGLE_INTENT_FAILURE_REPORTED").toMatchObject({
      ok: true,
      result: {
        status: "partial",
        intent: "failed",
        token: "removed",
        revocation: { state: "revoked" },
        home: { failed: [] },
        chats: { failed: [] },
      },
    });
    expect(
      outcome.ok && outcome.result.stores.every((store) => store.outcome === "purged"),
      "GOOGLE_INTENT_FAILURE_ONLY_CAUSE",
    ).toBe(true);
    expect(
      f.logged.some((line) => line.includes("could not be kept in the home")),
      "GOOGLE_INTENT_FAILURE_LOGGED",
    ).toBe(true);
  });
});

describe("the fence lifts only on a completed connect (#5571)", () => {
  test("google fence: a grant that was unreadable when the fence went up and becomes readable again does not lift it", async () => {
    const f = await fixture();
    await f.chat("ithaca", "The hall at Ithaca");
    chmodSync(join(f.home, GOOGLE_TOKEN_FILE), 0o000);
    expect(await f.credential.status(), "GOOGLE_FENCED_WHILE_UNREADABLE_CONTROL").toMatchObject({
      reason: "token_unreadable",
    });
    await f.tools.fence();
    chmodSync(join(f.home, GOOGLE_TOKEN_FILE), 0o600);
    expect(await f.credential.status(), "GOOGLE_READABLE_AGAIN_CONTROL").toMatchObject({
      state: "available",
    });
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_READABLE_AGAIN_STAYS_FENCED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    expect(f.mcp.callsOf("search_threads"), "GOOGLE_READABLE_AGAIN_SENDS_NOTHING").toEqual([]);
    await f.reconnect();
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_COMPLETED_CONNECT_LIFTS",
    ).toMatchObject({ ok: true });
  });

  test("google fence: a fence that could not read the connection marker it closed takes the purged home's, and the next completed connect lifts it", async () => {
    const f = await fixture();
    await f.chat("ithaca", "The hall at Ithaca");
    chmodSync(join(f.home, GOOGLE_GENERATION_FILE), 0o000);
    expect(
      await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] }),
      "GOOGLE_UNKNOWN_MARKER_DISCONNECTED",
    ).toMatchObject({ ok: true, result: { status: "complete" } });
    await f.reconnect();
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_UNKNOWN_MARKER_LIFTS_ON_RECONNECT",
    ).toMatchObject({ ok: true });
  });
});

describe("a connect keeps the disconnect until it completes (#5571)", () => {
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) =>
    pending.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
    );
  /**
   * `brain google connect` run against the host's home from its shell, the remote flow: the attempt is started, then completed
   * from the redirect, with Google's code exchange answered offline.
   */
  function brainGoogle(f: Awaited<ReturnType<typeof fixture>>) {
    googlePolicy(f.layout.brainPath);
    const credentials = join(f.root, "desktop.json");
    writeFileSync(
      credentials,
      JSON.stringify({
        installed: { client_id: record().clientId, client_secret: record().clientSecret },
      }),
    );
    const now = Date.parse("2026-07-12T11:00:00Z"),
      urls: URL[] = [];
    const claims = {
      iss: "https://accounts.google.com",
      aud: record().clientId,
      exp: now / 1000 + 3600,
      email_verified: true,
      email: "odysseus@example.com",
      sub: "110248495921238986420",
    };
    const exchange: GoogleTokenFetch = async () =>
      Response.json({
        refresh_token: "1//odysseus-reconnected-grant",
        access_token: "ya29.unused",
        token_type: "Bearer",
        scope: "https://www.googleapis.com/auth/gmail.readonly openid email",
        id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.loom-signature`,
      });
    const command = () =>
      createStandaloneGoogle({
        root: f.layout.brainPath,
        terminal: null,
        oauth: { fetch: exchange, now: () => now },
        stderr: (line) => {
          urls.push(new URL(line));
        },
        env: {
          BRAIN_UI_GOOGLE_HOME: f.home,
          BRAIN_UI_GOOGLE_TOKEN_KEY: KEY,
          BRAIN_GOOGLE_ROOT_UID: String(statSync("/").uid),
        },
      });
    return {
      command,
      async connect() {
        const service = command();
        expect(
          await service.connect({ write: false, remote: true, credentials }),
          "GOOGLE_CONNECT_STARTED_CONTROL",
        ).toMatchObject({ ok: true, data: { state: "pending" } });
        const auth = urls.at(-1)!,
          redirect = new URL(auth.searchParams.get("redirect_uri")!);
        redirect.search = new URLSearchParams({
          state: auth.searchParams.get("state")!,
          code: "loom-auth-code",
        }).toString();
        return structuredClone(
          await service.connect({ write: false, remote: true, authUrl: redirect.href }),
        );
      },
    };
  }

  /** The step of connect a test makes fail: storing the token, publishing the new connection marker, or removing the kept disconnect, the last step. */
  function failAt(home: string, step: "token" | "marker" | "removal") {
    const rename = fs.renameSync,
      unlink = fs.unlinkSync;
    if (step === "removal")
      return spyOn(fs, "unlinkSync").mockImplementation((path) => {
        if (path === join(home, GOOGLE_DISCONNECT_FILE))
          throw Object.assign(new Error("the loom holds it"), { code: "EACCES" });
        return unlink(path);
      });
    return spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (step === "token" && to === join(home, GOOGLE_TOKEN_FILE))
        throw new Error("the loom cannot store the token");
      if (
        step === "marker" &&
        to === join(home, GOOGLE_GENERATION_FILE) &&
        readFileSync(from, "utf8") !== "connecting\n"
      )
        throw new Error("the loom cannot mark it");
      return rename(from, to);
    });
  }

  for (const step of ["token", "marker", "removal"] as const)
    test(`google connect: one that fails at the ${step} over a kept disconnect leaves a restarted host and brain google refusing, and the next connect opens Google`, async () => {
      const label = `GOOGLE_HOST_${step.toUpperCase()}_FAILURE`;
      const f = await fixture();
      await f.chat("ithaca", "The hall at Ithaca");
      // The owner's disconnect could not remove the token file: the old grant is still in the home, closed by the kept record alone.
      writeGoogleDisconnectIntent(
        f.home,
        {
          connection: "11111111111111111111111111111111",
          phase: "ended",
          cause: "token_not_removed",
        },
        new Date("2026-07-12T09:30:00Z"),
      );
      const google = brainGoogle(f);
      const spy = failAt(f.home, step);
      cleanups.push(() => spy.mockRestore());
      const failed = await google.connect();
      spy.mockRestore();
      expect(failed, `${label}_REFUSED`).toMatchObject({
        ok: false,
        error: { reason: step === "removal" ? "disconnect_record" : "connect_failed" },
      });
      // What the connect left (#5594): the new grant once its token was stored, and the new marker once it was published.
      const stored = await createGoogleTokenReader().read(f.home, KEY);
      expect(stored.ok && stored.record.refreshToken, `${label}_STORED_GRANT`).toBe(
        step === "token" ? REFRESH : "1//odysseus-reconnected-grant",
      );
      const marker = readFileSync(join(f.home, GOOGLE_GENERATION_FILE), "utf8");
      expect(
        step === "removal"
          ? /^[a-f0-9]{32}\n$/.test(marker) && marker !== "11111111111111111111111111111111\n"
          : marker === "connecting\n",
        `${label}_PUBLISHED_GENERATION`,
      ).toBe(true);
      const restarted = f.restart();
      expect(await restarted.credential.status(), `${label}_STAYS_CLOSED`).toMatchObject({
        state: "unavailable",
        reason: "disconnected",
      });
      expect(
        existsSync(join(f.home, GOOGLE_DISCONNECT_FILE)),
        `${label}_KEEPS_THE_DISCONNECT`,
      ).toBe(true);
      expect(await f.credential.status(), `${label}_RUNNING_HOST_STAYS_CLOSED`).toMatchObject({
        state: "unavailable",
        reason: "disconnected",
      });
      expect(
        await restarted.call("ithaca", "brain_google_gmail_search", {
          query: "from:penelope",
          view: "structured",
        }),
        `${label}_CALL_REFUSED`,
      ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
      expect(await failure(restarted.credential.accessToken(signal())), `${label}_NO_TOKEN`).toBe(
        "disconnected",
      );
      expect([restarted.requests, restarted.oauth.calls], `${label}_SENDS_GOOGLE_NOTHING`).toEqual([
        [],
        [],
      ]);
      expect(await google.command().status(), `${label}_BRAIN_GOOGLE_STAYS_CLOSED`).toMatchObject({
        ok: true,
        data: { boundary: "host", reason: "disconnected" },
      });
      // Another connect completes it: Google opens again for the restarted host and for brain google.
      expect(await google.connect(), `${label}_NEXT_CONNECT`).toMatchObject({
        ok: true,
        data: { account: "odysseus@example.com" },
      });
      expect(
        await restarted.call("ithaca", "brain_google_gmail_search", {
          query: "from:penelope",
          view: "structured",
        }),
        `${label}_NEXT_CONNECT_OPENS`,
      ).toMatchObject({ ok: true });
      expect(
        await google.command().status(),
        `${label}_NEXT_CONNECT_OPENS_BRAIN_GOOGLE`,
      ).toMatchObject({ ok: true, data: { state: "available" } });
    });

  test("google connect: one whose marker cannot be published over a revocation of the old grant alone leaves the running host, a restarted host and brain google refusing, and the next connect opens Google (#5594)", async () => {
    const f = await fixture();
    await f.chat("ithaca", "The hall at Ithaca");
    // A revocation that failed earlier: Google refused the old grant, and no disconnect is kept.
    writeGoogleRevocation(f.home, record(), new Date("2026-07-12T09:20:00Z"));
    expect(await f.credential.status(), "GOOGLE_REVOCATION_ONLY_CONTROL").toMatchObject({
      state: "unavailable",
      reason: "revoked",
    });
    const google = brainGoogle(f);
    const spy = failAt(f.home, "marker");
    cleanups.push(() => spy.mockRestore());
    const failed = await google.connect();
    spy.mockRestore();
    expect(failed, "GOOGLE_REVOCATION_ONLY_MARKER_FAILURE_REFUSED").toMatchObject({
      ok: false,
      error: { reason: "connect_failed" },
    });
    // The new grant is stored, and the old one's revocation no longer applies to it: only the unpublished connection holds Google closed.
    const stored = await createGoogleTokenReader().read(f.home, KEY);
    expect(stored.ok && stored.record.refreshToken, "GOOGLE_REVOCATION_ONLY_NEW_GRANT_STORED").toBe(
      "1//odysseus-reconnected-grant",
    );
    const restarted = f.restart();
    const command = await google.command().status();
    // The running host, a restarted host and brain google in the host's home.
    expect(
      [
        (await f.credential.status()).reason,
        (await restarted.credential.status()).reason,
        command.ok ? (command.data as { reason: string | null }).reason : command.error.reason,
      ],
      "GOOGLE_REVOCATION_ONLY_STAYS_CLOSED",
    ).toEqual(["connect_incomplete", "connect_incomplete", "connect_incomplete"]);
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_REVOCATION_ONLY_RUNNING_HOST_CALL_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "connect_incomplete" } });
    expect(
      await restarted.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_REVOCATION_ONLY_CALL_REFUSED",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "connect_incomplete" } });
    expect(
      await failure(restarted.credential.accessToken(signal())),
      "GOOGLE_REVOCATION_ONLY_NO_TOKEN",
    ).toBe("connect_incomplete");
    expect(
      [f.mcp.callsOf("search_threads"), f.google.calls, restarted.requests, restarted.oauth.calls],
      "GOOGLE_REVOCATION_ONLY_SENDS_GOOGLE_NOTHING",
    ).toEqual([[], [], [], []]);
    // Another connect completes it: Google opens again with the new grant, for both hosts and for brain google.
    expect(await google.connect(), "GOOGLE_REVOCATION_ONLY_NEXT_CONNECT").toMatchObject({
      ok: true,
      data: { account: "odysseus@example.com" },
    });
    expect(
      existsSync(join(f.home, GOOGLE_REVOCATION_FILE)),
      "GOOGLE_REVOCATION_ONLY_NEXT_CONNECT_CLEARS",
    ).toBe(false);
    expect(
      await restarted.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_REVOCATION_ONLY_NEXT_CONNECT_OPENS",
    ).toMatchObject({ ok: true });
    expect(
      await f.call("ithaca", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "GOOGLE_REVOCATION_ONLY_NEXT_CONNECT_OPENS_RUNNING_HOST",
    ).toMatchObject({ ok: true });
    expect(
      await google.command().status(),
      "GOOGLE_REVOCATION_ONLY_NEXT_CONNECT_OPENS_BRAIN_GOOGLE",
    ).toMatchObject({ ok: true, data: { state: "available" } });
  });
});

describe("a disconnect's own deletions (#5571)", () => {
  test("google disconnect: a deletion whose operation id only looks like a disconnect's is neither listed nor continued", async () => {
    const f = await fixture({ removals: ["partial"] });
    await f.chat("pylos", "Nestor's sandy Pylos");
    expect(
      await f.deletion.delete({
        operationId: "google-disconnect:chosen-by-the-caller",
        principalId: f.owner,
        target: { sessionId: "pylos" },
        expected: { backendId: "claude", generation: 1 },
      }),
      "GOOGLE_FORGED_DELETION_UNFINISHED",
    ).toMatchObject({ status: "retired", receipt: { status: "partial" } });
    expect((await f.disconnect.preview()).unfinished, "GOOGLE_FORGED_OPERATION_NOT_LISTED").toEqual(
      [],
    );
    expect(
      await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] }),
      "GOOGLE_FORGED_OPERATION_NOT_CONTINUED",
    ).toMatchObject({
      ok: true,
      result: { status: "complete", chats: { deleted: [], failed: [] } },
    });
    expect(
      f.removals.map((removal) => removal.operationId),
      "GOOGLE_FORGED_OPERATION_RUN_ONCE",
    ).toEqual(["google-disconnect:chosen-by-the-caller"]);
  });
});

describe("definite revocation", () => {
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) =>
    pending.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
    );

  test("google revocation: a 401 whose refresh Google refuses restricts the account durably; after a restart no call reaches Google, and the cause shows", async () => {
    const f = await fixture({
      refresh: [
        () => Response.json({ access_token: "ya29.loom", expires_in: 3599, token_type: "Bearer" }),
        () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      ],
    });
    const mcp = createIthacaMcp({ list_labels: { status: 401 } });
    cleanups.push(() => {
      void mcp.stop();
    });
    const client = createGoogleMcpClient({
      server: "gmail",
      account: "odysseus@example.com",
      fetch: mcp.fetch,
      accessToken: f.credential.accessToken,
      onInvalidToken: f.credential.onInvalidToken,
    });
    expect(
      await client.execute("gmail.labels.list", {}),
      "GOOGLE_REVOKED_BY_A_REFUSED_REFRESH",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "revoked" } });
    expect(existsSync(join(f.home, GOOGLE_REVOCATION_FILE)), "GOOGLE_REVOCATION_KEPT").toBe(true);
    // A restart: a new credential over the same home, with an endpoint that would answer anything.
    const restarted = oauth();
    const masks = googleWorkerMasks(f.home, f.layout, { hold: true });
    cleanups.push(() => masks.close());
    const again = createGoogleCredential({
      env: googleHostEnv(f.dbPath, {
        BRAIN_UI_GOOGLE_HOME: f.home,
        BRAIN_UI_GOOGLE_TOKEN_KEY: KEY,
      }),
      layout: f.layout,
      masks,
      fetch: restarted.fetch,
    });
    expect(await again.status(), "GOOGLE_RESTART_RESTRICTED").toMatchObject({
      state: "unavailable",
      reason: "revoked",
      revoked: true,
      revocation: { cause: "refresh_refused", at: expect.any(String), kept: true },
      account: { email: "odysseus@example.com" },
    });
    expect(await failure(again.accessToken(signal())), "GOOGLE_RESTART_NO_TOKEN").toBe("revoked");
    expect(await again.onInvalidToken(signal()), "GOOGLE_RESTART_INVALID_TOKEN_IS_REVOKED").toBe(
      true,
    );
    expect(restarted.calls, "GOOGLE_RESTART_NO_GOOGLE_CALL").toEqual([]);
    // The state is kept until the owner confirms the purge, which then sends nothing to Google either.
    await f.chat("voyage", "Odysseus sets sail");
    await f.store.mark("voyage", "odysseus@example.com", Date.parse("2026-07-12T09:05:00Z"));
    const disconnect = createGoogleDisconnect({
      db: f.db,
      store: f.store,
      credential: again,
      tools: f.tools,
      deletion: f.deletion,
    });
    expect(await disconnect.preview(), "GOOGLE_PREVIEW_SHOWS_THE_CAUSE").toMatchObject({
      credential: {
        state: "unavailable",
        reason: "revoked",
        revocation: { cause: "refresh_refused", kept: true },
      },
      chats: [{ sessionId: "voyage" }],
    });
    expect(
      await disconnect.confirm(f.owner, { reviewed: ["voyage"], keep: [] }),
      "GOOGLE_PURGE_AFTER_REVOCATION",
    ).toMatchObject({
      ok: true,
      result: {
        status: "complete",
        revocation: { state: "already_revoked", reason: null, manualStep: null },
        chats: { deleted: ["voyage"] },
      },
    });
    expect(restarted.calls, "GOOGLE_PURGE_SENDS_NOTHING_TO_GOOGLE").toEqual([]);
    expect(readdirSync(f.home), "GOOGLE_REVOCATION_PURGED_WITH_THE_HOME").toEqual([
      GOOGLE_DISCONNECT_FILE,
    ]);
  });

  test("google revocation: only the refused grant is restricted, a reconnect recovers, and a kept record that cannot be read restricts", async () => {
    const f = await fixture();
    writeGoogleRevocation(f.home, record(), new Date("2026-07-12T09:30:00Z"));
    expect(await f.credential.status(), "GOOGLE_RESTRICTED").toMatchObject({
      reason: "revoked",
      revocation: { cause: "refresh_refused", at: "2026-07-12T09:30:00.000Z", kept: true },
    });
    expect(
      await failure(f.credential.accessToken(signal())),
      "GOOGLE_NO_TOKEN_WHILE_RESTRICTED",
    ).toBe("revoked");
    // Reconnected: another grant in the same home. The old record no longer applies to it.
    await writeGoogleTokenFile(
      f.home,
      record({ refreshToken: "1//odysseus-reconnected-grant" }),
      KEY,
    );
    expect(await f.credential.status(), "GOOGLE_RECONNECT_RECOVERS").toMatchObject({
      state: "available",
      reason: null,
      revoked: false,
      revocation: null,
    });
    expect(await f.credential.accessToken(signal()), "GOOGLE_RECONNECT_TOKEN").toBe("ya29.loom");
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    expect(await f.credential.status(), "GOOGLE_UNREADABLE_RECORD_RESTRICTS").toMatchObject({
      state: "unavailable",
      reason: "revoked",
      revocation: { cause: "record_unreadable", at: null, kept: true },
    });
  });
});

describe("the host's status", () => {
  test("google status field: the restriction's cause reaches the owner's /api/status, and nothing does for anyone else or when it cannot be read", async () => {
    const f = await fixture();
    writeGoogleRevocation(f.home, record(), new Date("2026-07-12T09:30:00Z"));
    const owner = f.owner;
    const app = (principal: string | null) => {
      const hono = new Hono<AppEnv>();
      hono.use(async (c, next) => {
        if (principal) c.set("principal", { id: principal, kind: "owner" } as never);
        await next();
      });
      // As app.ts wires it: the Google owner only, the credential's own probe.
      hono.route(
        "/api",
        createStatusRoutes({
          sourceCommit: "dev",
          getCronStatus: () => [],
          isTurnActive: () => false,
          getGoogle: async (id) => {
            if (id !== owner) return undefined;
            const status = await f.credential.status();
            return {
              state: status.state,
              reason: status.reason,
              revocation: status.revocation ?? null,
              disconnect: status.disconnect ?? null,
            };
          },
        }),
      );
      return hono;
    };
    expect(
      (await (await app(owner).request("/api/status")).json()).google,
      "GOOGLE_STATUS_SHOWS_THE_CAUSE",
    ).toEqual({
      state: "unavailable",
      reason: "revoked",
      revocation: { cause: "refresh_refused", at: "2026-07-12T09:30:00.000Z", kept: true },
      disconnect: null,
    });
    expect(
      "google" in (await (await app("penelope").request("/api/status")).json()),
      "GOOGLE_STATUS_OWNER_ONLY",
    ).toBe(false);
    const failing = new Hono<AppEnv>().route(
      "/api",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getGoogle: async () => {
          throw new Error("the loom ledger is unreadable");
        },
      }),
    );
    const hono = new Hono<AppEnv>();
    hono.use(async (c, next) => {
      c.set("principal", { id: owner, kind: "owner" } as never);
      await next();
    });
    hono.route("/", failing);
    const answer = await hono.request("/api/status");
    expect(
      [answer.status, "google" in (await answer.json())],
      "GOOGLE_STATUS_FAILURE_OMITS_THE_FIELD",
    ).toEqual([200, false]);
  });
});

/** The hall message, pre-read and archived through the fake MCP server; `write` replaces the archive's answer. */
function archiveMail(write: Step = { data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] } }) {
  const hall = (ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] })
    .messages[0]!;
  return { [`get_message ${HALL}`]: { data: hall }, [`update_message_labels ${HALL}`]: write };
}
const ARCHIVE = { message_ids: [HALL], remove_label_ids: ["INBOX"] };
/** The owner's plain Allow on a write card. */
const ALLOW = async (): Promise<PermissionDecision> => ({ behavior: "allow" });
/** This chat's `google_call` audit lines. */
const callLines = (db: Database, sessionId: string) =>
  (
    db
      .query("SELECT payload FROM governance_events WHERE kind='google_call' AND session_id=?")
      .all(sessionId) as { payload: string }[]
  ).map((row) => JSON.parse(row.payload) as GoogleCallAudit);

describe("Gmail writes (#5756)", () => {
  test("google write: a write that reached Google marks its chat with the account and records the ids it returned; disconnect lists the chat and deletes it (#5756)", async () => {
    const f = await fixture({ writes: true, mail: archiveMail() });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    expect(
      await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE),
      "WRITE_REACHED_GOOGLE",
    ).toMatchObject({ ok: true, operation: "gmail.modify", result: { message_ids: [HALL] } });
    expect(f.mcp.callsOf("update_message_labels"), "WRITE_SENT_ONCE").toHaveLength(1);
    expect(googleChatAccounts(f.db, "ithaca"), "WRITE_MARKS_CHAT_WITH_ACCOUNT").toEqual([
      "odysseus@example.com",
    ]);
    // The note rule's record holds what the model received from the write: the Gmail ids it returned.
    expect(googleNoteRecord(f.db, "ithaca").ids.has(idPrint(HALL)), "WRITE_RESULT_NOTED").toBe(
      true,
    );
    expect(
      (await f.disconnect.preview()).chats.map((chat) => chat.sessionId),
      "WRITE_CHAT_IN_PREVIEW",
    ).toEqual(["ithaca"]);
    expect(
      await f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] }),
      "WRITE_CHAT_DELETED",
    ).toMatchObject({ ok: true, result: { chats: { deleted: ["ithaca"], failed: [] } } });
  });

  test("google write: a write whose pre-read returned mail marks its chat even when the owner declines it (#5756)", async () => {
    const f = await fixture({ writes: true, mail: archiveMail() });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(async () => ({ behavior: "deny", message: "Keep it in the inbox" }));
    expect(
      await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE),
      "PREREAD_WRITE_DECLINED",
    ).toMatchObject({ ok: false, error: { code: "approval_declined", reason: "declined" } });
    expect(f.mcp.callsOf("get_message"), "PREREAD_WRITE_READ").toHaveLength(1);
    expect(f.mcp.callsOf("update_message_labels"), "PREREAD_WRITE_SENT_NOTHING").toEqual([]);
    expect(googleChatAccounts(f.db, "ithaca"), "PREREAD_MARKS_CHAT").toEqual([
      "odysseus@example.com",
    ]);
  });

  test("google write: a declined write whose chat cannot be marked keeps its own answer, since it returns no Gmail id (#5756)", async () => {
    const f = await fixture({
      writes: true,
      mail: archiveMail(),
      marked: async () => {
        throw new Error("The chat's marker is unwritable.");
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(async () => ({ behavior: "deny", message: "Keep it in the inbox" }));
    expect(
      await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE),
      "UNMARKED_DECLINED_KEEPS_ITS_ANSWER",
    ).toMatchObject({ ok: false, error: { code: "approval_declined", reason: "declined" } });
    expect(
      f.reports.some((line) => line.includes("not recorded for its chat")),
      "UNMARKED_DECLINED_REPORTED",
    ).toBe(true);
  });

  test("google write: one the fence takes after its request left answers outcome-unknown, never that it did nothing, and records its line (#5756)", async () => {
    const held = Promise.withResolvers<void>();
    const f = await fixture({
      writes: true,
      mail: archiveMail({
        data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] },
        wait: held.promise,
      }),
      // Google holds the write it received, whatever happens to the host's request.
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    const answer = f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    await until(() => f.mcp.callsOf("update_message_labels").length > 0, "the held write");
    const fenced = f.tools.fence();
    held.resolve();
    await fenced;
    const result = await answer;
    expect(result, "WRITE_FENCED_OUTCOME_UNKNOWN").toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: { code: "outcome_unknown", reason: "cancelled", message: expect.any(String) },
    });
    expect(JSON.stringify(result), "WRITE_FENCED_NEVER_DID_NOTHING").not.toContain("did nothing");
    expect(callLines(f.db, "ithaca"), "WRITE_FENCED_AUDITED").toEqual([
      expect.objectContaining({
        tool: "brain_google_gmail_modify",
        operation: "gmail.modify",
        view: null,
        outcome: "refused",
        code: "outcome_unknown",
        reason: "cancelled",
        decision: "approved",
        callId: expect.any(String),
      }),
    ]);
    // The fence keeps nothing else of the call: no mark, and no record of its ids.
    expect(googleChatAccounts(f.db, "ithaca"), "WRITE_FENCED_MARKS_NOTHING").toEqual([]);
    expect(
      JSON.stringify(callLines(f.db, "ithaca")),
      "WRITE_FENCED_LINE_CONTENT_FREE",
    ).not.toContain(HALL_TEXT[0]!);
  });

  test("google write: one still running when the purge began writes no line after it, and the disconnect's answer says why (#5756)", async () => {
    const held = Promise.withResolvers<void>();
    const f = await fixture({
      writes: true,
      fenceDrainMs: 50,
      mail: archiveMail({
        data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] },
        wait: held.promise,
      }),
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    const answer = f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    await until(() => f.mcp.callsOf("update_message_labels").length > 0, "the held write");
    // Confirm stops waiting for the cancelled write and purges while Google still holds it.
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    expect(outcome, "DISCONNECT_NAMES_UNRECORDED_WRITE").toMatchObject({
      ok: true,
      result: { status: "complete", unrecordedWrites: 1 },
    });
    held.resolve();
    expect(await answer, "WRITE_AFTER_PURGE_OUTCOME_UNKNOWN").toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", reason: "cancelled" },
    });
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='google_call'").get(),
      "WRITE_AFTER_PURGE_NO_LINE",
    ).toEqual({ n: 0 });
    expect(
      f.reports.some((line) => line.includes("audit line")),
      "DISCONNECT_LOGS_UNRECORDED_WRITE",
    ).toBe(true);
  });

  test("google write: a disconnect during a pending write approval settles the card and aborts the engine's signal, and Google receives no write (#5756)", async () => {
    // A short drain bound: were the card's wait never to end, confirm would go on without the call, and the watchdog below names it.
    const f = await fixture({ writes: true, fenceDrainMs: 1_000, mail: archiveMail() });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(() => new Promise<PermissionDecision>(() => {}));
    const answer = f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    await until(() => f.cards.length > 0, "the write card");
    expect(f.cards[0]!.input, "FENCED_WRITE_CARD_RAISED").toMatchObject({
      operation: "gmail.modify",
    });
    const outcome = await f.disconnect.confirm(f.owner, { reviewed: [], keep: [] });
    // A watchdog, not a product timing: without the fence the card's wait never ends, and this names that instead of hanging.
    const result = await Promise.race([
      answer,
      Bun.sleep(watchdogMs(5_000)).then(() => "still waiting on the card"),
    ]);
    expect(f.withdrawn, "FENCED_WRITE_CARD_WITHDRAWN").toEqual([f.cards[0]!.toolUseId]);
    expect(
      f.writeSignals.length > 0 && f.writeSignals.every((signal) => signal.aborted),
      "FENCED_WRITE_SIGNAL_ABORTED",
    ).toBe(true);
    expect(result as unknown, "FENCED_WRITE_DID_NOTHING").toEqual(
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "unavailable", reason: "disconnected" }),
      }),
    );
    expect(f.mcp.callsOf("update_message_labels"), "FENCED_WRITE_NOTHING_SENT").toEqual([]);
    expect(outcome, "FENCED_WRITE_CONFIRM_COMPLETE").toMatchObject({
      ok: true,
      result: { status: "complete", unrecordedWrites: 0 },
    });
  });
});

describe("Gmail writes: one ending for a write the fence takes (#5756 review F2)", () => {
  /**
   * How a write the fence took once its request reached Google was accounted for: the `outcome_unknown/cancelled`
   * lines the host wrote, each seen as it was written (the purge empties the store, and one written after the purge
   * may find its chat deleted), and the disconnect's count.
   */
  const accounted = (lines: GoogleCallAudit[], unrecorded: { unrecordedWrites: number }) => [
    lines.filter((line) => line.code === "outcome_unknown" && line.reason === "cancelled").length,
    unrecorded.unrecordedWrites,
  ];
  /** The disconnect's answer. */
  const answered = async (confirming: Promise<unknown> | undefined) => {
    const outcome = (await confirming) as {
      ok: boolean;
      result?: { unrecordedWrites: number };
    };
    expect(outcome, "FENCED_ENDING_DISCONNECT_ANSWERED").toMatchObject({ ok: true });
    return outcome.result!;
  };
  const OUTCOME_UNKNOWN = {
    ok: false,
    tool: "brain_google_gmail_modify",
    error: { code: "outcome_unknown", reason: "cancelled", message: expect.any(String) },
  } as const;

  test("google write: one the fence takes while its ids are recorded for the note rule records its line once, and the disconnect counts nothing (#5756 review F2)", async () => {
    const lines: GoogleCallAudit[] = [];
    let noting = async () => {};
    const f = await fixture({
      writes: true,
      mail: archiveMail(),
      noted: () => noting(),
      audit: async (event) => {
        lines.push(event);
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    // The owner confirms a disconnect while the write's ids are being recorded; confirm waits for the call to end.
    let confirming: Promise<unknown> | undefined;
    noting = async () => {
      confirming ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] });
    };
    const result = await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    const disconnected = await answered(confirming);
    expect(f.mcp.callsOf("update_message_labels"), "NOTED_FENCE_WRITE_SENT").toHaveLength(1);
    expect(result, "NOTED_FENCE_OUTCOME_UNKNOWN").toEqual(OUTCOME_UNKNOWN);
    expect(accounted(lines, disconnected), "NOTED_FENCE_LINE_NOT_COUNT").toEqual([1, 0]);
  });

  test("google write: one the fence takes while its ids are recorded, still running when the purge began, is counted and records no line (#5756 review F2)", async () => {
    const lines: GoogleCallAudit[] = [];
    let noting = async () => {};
    const f = await fixture({
      writes: true,
      fenceDrainMs: 50,
      mail: archiveMail(),
      noted: () => noting(),
      audit: async (event) => {
        lines.push(event);
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    // The record is held until the whole disconnect ran: confirm stops waiting for the call and purges past it.
    let confirming: Promise<unknown> | undefined;
    noting = async () => {
      confirming ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] });
      await confirming;
    };
    const result = await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    const disconnected = await answered(confirming);
    expect(result, "NOTED_PURGE_OUTCOME_UNKNOWN").toEqual(OUTCOME_UNKNOWN);
    expect(accounted(lines, disconnected), "NOTED_PURGE_COUNT_NOT_LINE").toEqual([0, 1]);
  });

  test("google write: one the fence takes while its own line is written records its cancellation once after it, and the disconnect counts nothing (#5756 review F2)", async () => {
    const lines: GoogleCallAudit[] = [];
    let beforeLine = async () => {};
    const f = await fixture({
      writes: true,
      mail: archiveMail(),
      audit: async (event) => {
        lines.push(event);
        await beforeLine();
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    // The owner confirms a disconnect while the write's line is being written.
    let confirming: Promise<unknown> | undefined;
    beforeLine = async () => {
      confirming ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] });
    };
    const result = await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    const disconnected = await answered(confirming);
    expect(result, "AUDIT_FENCE_OUTCOME_UNKNOWN").toEqual(OUTCOME_UNKNOWN);
    expect(accounted(lines, disconnected), "AUDIT_FENCE_LINE_NOT_COUNT").toEqual([1, 0]);
    // The line it was writing, then its cancellation: one call's.
    expect(
      lines.map((line) => [line.outcome, line.code, line.reason]),
      "AUDIT_FENCE_LINES",
    ).toEqual([
      ["returned", null, null],
      ["refused", "outcome_unknown", "cancelled"],
    ]);
    expect(new Set(lines.map((line) => line.callId)).size, "AUDIT_FENCE_ONE_CALL").toBe(1);
  });

  test("google write: one the fence takes while the correction of its withheld result is written records its cancellation once (#5756 review F2)", async () => {
    const lines: GoogleCallAudit[] = [];
    let changed = false,
      beforeLine = async () => {};
    const CHANGED: GoogleError = {
      code: "policy_denied",
      reason: "training_recipient_unknown",
      message: "The model provider changed.",
    };
    const f = await fixture({
      writes: true,
      mail: archiveMail(),
      training: { admit: async () => ({ ok: true, recheck: () => (changed ? CHANGED : null) }) },
      audit: async (event) => {
        lines.push(event);
        await beforeLine();
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    // The recipient changes while the write's line is written; the owner confirms a disconnect while its correction is.
    let confirming: Promise<unknown> | undefined;
    beforeLine = async () => {
      if (!changed) changed = true;
      else confirming ??= f.disconnect.confirm(f.owner, { reviewed: ["ithaca"], keep: [] });
    };
    const result = await f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    const disconnected = await answered(confirming);
    expect(result, "CORRECTION_FENCE_OUTCOME_UNKNOWN").toEqual(OUTCOME_UNKNOWN);
    expect(accounted(lines, disconnected), "CORRECTION_FENCE_LINE_NOT_COUNT").toEqual([1, 0]);
    expect(
      lines.map((line) => [line.outcome, line.code, line.reason]),
      "CORRECTION_FENCE_LINES",
    ).toEqual([
      ["returned", null, null],
      ["withheld", "policy_denied", "training_recipient_unknown"],
      ["refused", "outcome_unknown", "cancelled"],
    ]);
  });

  test("google write: one whose cancellation line is being written when the purge begins is not counted as well (#5756 review F2)", async () => {
    const held = Promise.withResolvers<void>();
    const lines: GoogleCallAudit[] = [];
    let beforeLine = async () => {};
    const f = await fixture({
      writes: true,
      mail: archiveMail({
        data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] },
        wait: held.promise,
      }),
      // Google holds the write it received, whatever happens to the host's request.
      transport: (fetch) => (url, init) => fetch(url, { ...init, signal: null }),
      audit: async (event) => {
        lines.push(event);
        await beforeLine();
      },
    });
    await f.chat("ithaca", "The hall at Ithaca");
    f.decide(ALLOW);
    const answer = f.call("ithaca", "brain_google_gmail_modify", ARCHIVE);
    await until(() => f.mcp.callsOf("update_message_labels").length > 0, "the held write");
    // The purge begins while the cancelled write's line is on its way, as one does once the drain bound passed.
    let purged: { unrecordedWrites: number } | undefined;
    beforeLine = async () => {
      purged ??= f.tools.purge();
    };
    const fenced = f.tools.fence();
    held.resolve();
    await fenced;
    expect(await answer, "PURGE_DURING_LINE_OUTCOME_UNKNOWN").toEqual(OUTCOME_UNKNOWN);
    expect(purged, "PURGE_DURING_LINE_PURGED").toBeDefined();
    expect(accounted(lines, purged!), "PURGE_DURING_LINE_NOT_COUNTED").toEqual([1, 0]);
  });
});
