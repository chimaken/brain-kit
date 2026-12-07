/**
 * #4578: a sibling connection's evidence write, reserved on the real FULL
 * SQLite writer, at the host-effect authority checks of the composed bridge
 * (WsHost + runSession, scripted backend, no network).
 *
 * Each route runs under a valid principal, authorization and membership: with
 * the sibling write held pending (`held`) and, as the control, with the same
 * write already settled (`settled`). The held write is released once the
 * effect answers, or after RELEASE_AFTER_MS if it is still waiting. Then the
 * identical call is issued again to expose retries or duplicate effects.
 *
 * `entry` reserves before the call; `lock` reserves once the application
 * holds the brain lock (its inner fence); `intake` reserves after the bridge
 * entry and `inbox_add`'s own check, as intake begins.
 *
 * The negative arms reserve at entry and, while the effect waits on the
 * write, change what that wait depends on: the turn's recorder is lost, its
 * principal is revoked, the sibling's write fails, a journal observation
 * holds the turn, or nothing changes before the wait's bound passes.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARE_STAGING_DIR } from "@schlessera/brain-ui-sdk/protocol";
import { BRAIN_LOCK_KEY, createKeyedLock, type BackendBridge, type KeyedLock } from "@schlessera/brain-ui-sdk/server";
import { watchdogMs } from "../../../scripts/test-deadlines";
import type { ApplicationPlanner } from "../src/brain/application";
import { EVIDENCE_HOLD_MS } from "../src/brain/authority-hold";
import type { TurnJournal } from "../src/brain/turn-journal";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { retainSafetyLoss } from "../src/governance/safety-queue";
import { safetyCatalogCreated } from "../src/governance/safety-store";
import { createInboxBridgeTools } from "../src/inbox/bridge-tools";
import { createInboxIntake } from "../src/inbox/intake";
import { createInboxResolver } from "../src/inbox/resolve";
import { registerInboxWrites } from "../src/inbox/write-runtime";
import { WsHost } from "../src/ws/host";
import { runSession } from "../src/ws/run-session";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence";
import { testAuthorization } from "./helpers/principal";

/** When the test releases a sibling write the effect is still waiting on; not a product timing. */
const RELEASE_AFTER_MS = 300;
/** How long a negative arm lets the effect wait on the write before it changes the wait's cause; not a product timing. */
const PROBE_MS = 100;

const ROUTES = {
  // The hosted composition: inbox tools with interactive shares, as app.ts wires them.
  "application": { effect: "application", shares: true, at: "entry" },
  // No inbox tools: the application's own entry check is the first fence.
  "application-bare": { effect: "application", shares: false, at: "entry" },
  "application-locked": { effect: "application", shares: true, at: "lock" },
  "inbox-add": { effect: "inbox", shares: true, at: "entry" },
  "inbox-add-intake": { effect: "inbox", shares: true, at: "intake" },
} as const;
type Route = keyof typeof ROUTES;
const CHANGES = ["recorder-loss", "revoked", "failed-write", "journal", "bound"] as const;
type Change = typeof CHANGES[number];
type Arm = "held" | "settled" | Change;
/** One route per first fence: the hosted application's share, the application's own check, and the bridge entry. */
const NEGATIVE_ROUTES = ["application", "application-bare", "inbox-add"] as const satisfies readonly Route[];
/** Each route's refusal for lost authority, as before #4578. */
const REFUSED = {
  application: { kind: "result", ok: false, code: "authority_revoked", message: "This turn no longer has current principal authority to apply changes." },
  inbox: { kind: "error", message: "This turn no longer has current principal authority." },
} as const;
/** Makes the sibling's held taint insert fail once the writer runs it. */
const FAIL_SIBLING_WRITE = "CREATE TRIGGER ithaca_notice_lost BEFORE INSERT ON governance_events WHEN NEW.kind='taint' BEGIN SELECT RAISE(FAIL,'Harbour notice unavailable'); END";

const raft = { operation: "write" as const, path: "notes/ithaca-harbour.md", content: "Odysseus moors the raft in Ithaca harbour.\n", expectedBaseHash: null };
const ledger = { text: "Penelope asks Odysseus to check the harbour ledger.", idempotencyKey: "ithaca-ledger" };

interface Counts {
  applicationResults: number;
  /** What Activity records for each application that refused. */
  applicationRefusals: { code?: string; message?: string }[];
  applicationChanges: number;
  harbourNote: boolean;
  inboxItems: number;
  stagedArrivals: number;
  permissionRequests: number;
}
interface WaitChange {
  waiting: boolean;
  atChange: Counts;
  heldPastEvidenceBound?: boolean;
  underObservation?: Counts;
  reasons?: string[];
}

type Outcome =
  | { kind: "result"; ok?: unknown; code?: unknown; message?: unknown; created?: unknown; changes?: number }
  | { kind: "error"; message: string; at: string[] };

async function outcome(effect: Promise<unknown>): Promise<Outcome> {
  try {
    const value = await effect as Record<string, unknown>;
    return { kind: "result", ok: value.ok, code: value.code, message: value.message, created: value.created,
      ...(Array.isArray(value.changes) ? { changes: value.changes.length } : {}) };
  } catch (error) {
    // The first product frames name the guard that threw.
    const at = String((error as Error)?.stack ?? "").split("\n").slice(1).map(line => line.trim())
      .filter(line => line.includes("/packages/ui-server/src/")).slice(0, 4).map(line => line.replace(/^.*\/packages\//, "packages/"));
    return { kind: "error", message: error instanceof Error ? error.message : String(error), at };
  }
}

/** A journal observation the test begins and ends; `idle()` waits for it, as the journal's own does. */
function observingJournal() {
  let held = 0, tail: Promise<unknown> = Promise.resolve();
  const journal = {
    isHeld: () => held > 0,
    async idle() {
      let waiting: Promise<unknown>;
      do { waiting = tail; await waiting; } while (waiting !== tail);
    },
    observe: async () => {},
    toolStarted() {},
    toolEnded: async () => {},
    summary: () => ({ state: "unknown" }),
    bindSession: async () => {},
    finish: async () => {},
  };
  const observe = () => {
    held++;
    const { promise, resolve } = Promise.withResolvers<void>();
    tail = Promise.all([tail, promise]);
    return () => { held--; resolve(); };
  };
  return { journal: journal as unknown as TurnJournal, observe };
}

async function voyage(route: Route, arm: Arm) {
  const spec = ROUTES[route];
  const root = mkdtempSync(join(tmpdir(), "odysseus-host-effect-")), brain = join(root, "brain");
  mkdirSync(brain);
  const db = createUiDb(join(root, "ui.db")), writer = openSqliteWriter(db);
  // The hosted inbox commits on the app's single writer (#3001), the one the sibling holds.
  registerInboxWrites(db, writer);
  const writes = createGovernanceWrites(db, writer);
  const principal = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });
  // An earlier, finished turn created Ithaca, as live-safety-admission's fixture does.
  await writes.safetyBegin({ turnId: "voyage", bindingId: crypto.randomUUID(), sessionId: null, principalId: principal.id, backendId: "claude", at: 0, restricted: false });
  db.query("INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('ithaca',0,0,'claude')").run();
  db.query("INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca',?,0)").run(principal.id);
  safetyCatalogCreated(db, "ithaca", principal.id, "voyage");
  await writes.bind("voyage", "ithaca");
  await writes.safetyEnd("voyage");
  const store = createActivityStore(db), stream = createActivityStream(store);
  const intake = createInboxIntake(db, brain);
  const armed: { at?: "lock" | "intake"; run?: () => Promise<void> } = {};
  const take = (at: "lock" | "intake") => {
    if (armed.at !== at) return undefined;
    const run = armed.run; armed.at = undefined; armed.run = undefined;
    return run;
  };
  const gatedIntake: typeof intake = { ...intake, conversation: (async (...args: Parameters<typeof intake.conversation>) => {
    await take("intake")?.();
    return intake.conversation(...args);
  }) as typeof intake.conversation };
  const indexed: string[][] = [];
  const planner: ApplicationPlanner = {
    planAdd: async () => { throw new Error("Capture planning is outside this test."); },
    index: async (_root, _signal, paths) => { indexed.push([...(paths ?? [])]); },
  };
  let authorized = true;
  const observing = arm === "journal" ? observingJournal() : undefined;
  let observation: Awaited<ReturnType<typeof drive>> | undefined, failure: unknown;
  const backend = makeFakeBackend({ id: "claude", async startTurn(req) {
    try {
      await req.bridge.inputSafety!.ready("claude", 1);
      req.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: false });
      observation = await drive(req.bridge);
    } catch (error) { failure = error; }
    req.bridge.emit(resultFrame("ithaca"));
  } });
  backend.brainApplicationPolicy = () => ({ autoAllowed: ["write"], available: ["write"], lock: createKeyedLock() });
  const host = new WsHost({ brainPath: brain, applicationPlanner: planner, registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db), isPrincipalAuthorized: id => authorized && id === principal.id,
    ...(spec.shares ? { inboxTools: createInboxBridgeTools(db, gatedIntake, createInboxResolver(db, { allowedOperations: () => [] }), brain) } : {}),
    ...(observing ? { journal: observing.journal } : {}),
    activity: { store, stream, governanceDb: db, governanceWrites: writes } });
  const frames: { type: string }[] = [];
  host.clients.add({ send(text: string) { frames.push(JSON.parse(text)); } }, principal.id);
  // Host effects take the host's worker lock; `lock` reserves as the application's body begins under it.
  const base = host.workerLock;
  (host as { workerLock: KeyedLock }).workerLock = Object.assign(Object.create(base) as KeyedLock, {
    withLock: ((key, body, options) => base.withLock(key, async () => {
      if (key === BRAIN_LOCK_KEY) await take("lock")?.();
      return body();
    }, options)) as KeyedLock["withLock"] });

  const staged = () => {
    const dir = join(brain, SHARE_STAGING_DIR);
    return existsSync(dir) ? readdirSync(dir).filter(name => !name.startsWith(".")).length : 0;
  };
  const counts = (): Counts => {
    const events = db.query("SELECT event_type, payload FROM activity_events WHERE event_type LIKE 'brain_application%'").all() as { event_type: string; payload: string }[];
    const results = events.filter(e => e.event_type === "brain_application").map(e => (JSON.parse(e.payload) as { v: { ok: boolean; code?: string; message?: string } }).v);
    return {
      applicationResults: results.length,
      applicationRefusals: results.filter(result => !result.ok).map(({ code, message }) => ({ code, message })),
      applicationChanges: events.filter(e => e.event_type === "brain_application_change").length,
      harbourNote: existsSync(join(brain, raft.path)),
      inboxItems: (db.query("SELECT COUNT(*) AS n FROM inbox_items").get() as { n: number }).n,
      stagedArrivals: staged(),
      permissionRequests: frames.filter(frame => frame.type === "tool_approval_request").length,
    };
  };

  async function drive(bridge: BackendBridge) {
    const own = db.query("SELECT id, turn_id FROM safety_collections WHERE turn_id <> 'voyage'").get() as { id: string; turn_id: string };
    let release: (() => Promise<void>) | undefined;
    let facts: Record<string, unknown> | undefined;
    const reserve = async () => {
      // The turn's own sibling connection: same turn, binding and session.
      release = await holdSiblingEvidence(writer, writes, own.turn_id, own.id, "ithaca");
      if (arm === "settled") { await release(); release = undefined; }
      const read = bridge.admissionSafety?.read();
      facts = {
        recordingAvailable: writes.recordingAvailable(own.turn_id, "ithaca"),
        bridgeRecordingAvailable: read?.recordingAvailable, bridgeRecordingPending: read?.recordingPending,
        reasons: writes.safety(own.turn_id, "ithaca").reasons,
        principalAuthorized: host.isPrincipalAuthorized(principal.id),
      };
    };
    if (spec.at === "entry") await reserve();
    else { armed.at = spec.at; armed.run = reserve; }
    const issue = () => spec.effect === "application" ? bridge.applyBrain!(raft) : bridge.inboxAdd!(ledger);
    const before = counts();
    const started = performance.now();
    const first = outcome(issue());
    let answeredMs: number | undefined;
    void first.then(() => { answeredMs = Math.round(performance.now() - started); });
    const answeredWithin = (ms: number) => Promise.race([first.then(() => true), Bun.sleep(ms).then(() => false)]);
    let changed: WaitChange | undefined;
    if (arm === "held" || arm === "settled") await answeredWithin(RELEASE_AFTER_MS);
    else {
      // The effect is still waiting on the pending write when the wait's cause changes.
      changed = { waiting: !(await answeredWithin(PROBE_MS)), atChange: counts() };
      if (arm === "recorder-loss") retainSafetyLoss(db, own.turn_id);
      if (arm === "revoked") authorized = false;
      if (arm === "failed-write") {
        db.exec(FAIL_SIBLING_WRITE);
        await release!().catch(() => {});
        release = undefined;
      }
      if (arm === "journal") {
        const end = observing!.observe();
        await release!();
        release = undefined;
        // The write has settled; past its bound, the observation alone still holds the effect.
        const left = EVIDENCE_HOLD_MS + PROBE_MS - (performance.now() - started);
        changed.heldPastEvidenceBound = !(await answeredWithin(Math.max(left, PROBE_MS)));
        changed.underObservation = counts();
        end();
      }
      changed.reasons = writes.safety(own.turn_id, "ithaca").reasons;
      // Below the held writer's own watchdog, so an effect that never answers fails an assertion here.
      await answeredWithin(watchdogMs(10000));
    }
    const answeredBeforeRelease = answeredMs !== undefined;
    const atRelease = counts();
    await release?.();
    const firstOutcome = await first;
    const afterRelease = counts();
    // The identical call again: a refusal's retry, or a duplicate of a commit.
    const reissued = await outcome(issue());
    const afterReissue = counts();
    return { route, arm, interleavedAt: spec.at, interleaved: facts !== undefined, facts, before, first: firstOutcome,
      answeredBeforeRelease, answeredMs, changed, atRelease, afterRelease, reissued, afterReissue };
  }

  try {
    await runSession(host, { authorization: testAuthorization(principal.id), text: "Moor the raft in Ithaca", attachments: [], sessionId: "ithaca" });
    if (failure) throw failure;
    return { ...observation!, afterTurn: counts(), indexRuns: indexed.length };
  } finally {
    host.close(); stream.close(); await intake.close(); await writer.close(); db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const committed = (route: Route, c: { applicationChanges: number; inboxItems: number }) =>
  ROUTES[route].effect === "application" ? c.applicationChanges : c.inboxItems;
const succeeded = (route: Route, x: Outcome) => x.kind === "result" && (ROUTES[route].effect === "application" ? x.ok === true : x.created === true);

/** Shows the whole observation when an assertion fails. */
function check(o: unknown, assertions: () => void) {
  try { assertions(); }
  catch (error) { console.log(`HOST_EFFECT_OBSERVATION ${JSON.stringify(o)}`); throw error; }
}

function preconditions(o: Awaited<ReturnType<typeof voyage>>, arm: Arm) {
  // The sibling reached its boundary under valid authority.
  expect(o.interleaved, "SIBLING_WRITE_REACHED_ITS_BOUNDARY").toBe(true);
  expect(o.facts!.principalAuthorized, "PRINCIPAL_STAYS_AUTHORIZED").toBe(true);
  expect(o.facts!.recordingAvailable, "RECORDING_PENDING_ONLY_IN_THE_HELD_ARMS").toBe(arm === "settled");
  if (arm !== "settled") {
    expect(o.facts!.reasons, "SIBLING_WRITE_IS_PENDING").toContain("recording_pending");
    expect(o.facts!.reasons, "SIBLING_WRITE_IS_HEALTHY").not.toContain("recording_failed");
  }
}

for (const route of Object.keys(ROUTES) as Route[]) for (const arm of ["settled", "held"] as const) {
  test(`#4578 ${route}: a sibling's ${arm} evidence write at the host-effect authority check`, async () => {
    const o = await voyage(route, arm);
    check(o, () => {
      preconditions(o, arm);
      // Recording stays a precondition: nothing commits on unknown input.
      if (arm === "held") expect(committed(route, o.atRelease), "HOST_EFFECT_NOTHING_COMMITS_UNDER_PENDING_EVIDENCE").toBe(0);
      // Nothing retries on its own once the writer settles, and the identical
      // call again never duplicates a committed effect.
      expect(committed(route, o.afterRelease), "NO_AUTOMATIC_RETRY_AFTER_RELEASE").toBe(succeeded(route, o.first) ? 1 : 0);
      expect(committed(route, o.afterReissue), "NO_DUPLICATE_EFFECT_ON_REISSUE").toBe(1);
      // A healthy sibling's pending evidence alone is not lost authority: the
      // effect waits for it to settle, like the control, and commits once.
      expect(o.first, "HOST_EFFECT_PENDING_SIBLING_EVIDENCE_IS_NOT_LOST_AUTHORITY")
        .toMatchObject(ROUTES[route].effect === "application" ? { kind: "result", ok: true } : { kind: "result", created: true });
      expect(committed(route, o.afterRelease), "HOST_EFFECT_COMMITS_ONCE_AFTER_SETTLEMENT").toBe(1);
    });
  });
}

for (const route of NEGATIVE_ROUTES) for (const change of CHANGES) {
  test(`#4578 ${route}: ${change} while the effect waits on a sibling's pending evidence write`, async () => {
    const o = await voyage(route, change);
    const effect = ROUTES[route].effect;
    check(o, () => {
      preconditions(o, change);
      expect(o.changed!.waiting, "EFFECT_WAITS_ON_THE_PENDING_WRITE").toBe(true);
      expect(committed(route, o.changed!.atChange), "NOTHING_COMMITS_WHILE_IT_WAITS").toBe(0);
      if (change === "journal") {
        // A journal observation holds the effect as before: its bound, not the
        // evidence write's, decides when it gives up, and nothing commits under it.
        expect(o.changed!.heldPastEvidenceBound, "JOURNAL_HOLD_OUTLASTS_THE_EVIDENCE_BOUND").toBe(true);
        expect(committed(route, o.changed!.underObservation!), "NOTHING_COMMITS_UNDER_A_JOURNAL_OBSERVATION").toBe(0);
        expect(succeeded(route, o.first), "EFFECT_COMMITS_AFTER_THE_OBSERVATION").toBe(true);
        expect(committed(route, o.afterReissue), "JOURNAL_HOLD_COMMITS_ONCE").toBe(1);
        return;
      }
      // Each refuses as lost authority did before, without waiting for the write.
      expect(o.answeredBeforeRelease, "EFFECT_REFUSES_WHILE_THE_WRITE_IS_STILL_HELD").toBe(true);
      expect(o.first, "EFFECT_REFUSES_AS_LOST_AUTHORITY").toMatchObject(REFUSED[effect]);
      if (o.first.kind === "error") expect(o.first.at[0], "REFUSING_FENCE").toContain("ws/bridge-capabilities/context.ts");
      expect(committed(route, o.afterRelease), "NOTHING_COMMITS_AFTER_A_REFUSAL").toBe(0);
      if (effect === "application") {
        // The hosted application's refusal is recorded like the bare one's.
        expect(o.afterRelease.applicationRefusals, "APPLICATION_REFUSAL_RECORDED_IN_ACTIVITY")
          .toEqual([{ code: REFUSED.application.code, message: REFUSED.application.message }]);
      }
      if (change === "bound") {
        // The wait lasted its bound and gave up while the write was still pending.
        expect(o.answeredMs!, "EFFECT_WAITS_FOR_THE_BOUND").toBeGreaterThanOrEqual(EVIDENCE_HOLD_MS);
        expect(committed(route, o.afterReissue), "A_FRESH_CALL_COMMITS_ONCE_THE_WRITE_SETTLED").toBe(1);
      } else {
        // Loss, revocation and a failed write end the wait at once, not at its bound.
        expect(o.answeredMs!, "CHANGE_ENDS_THE_WAIT_BEFORE_ITS_BOUND").toBeLessThan(EVIDENCE_HOLD_MS);
        expect(committed(route, o.afterReissue), "A_FRESH_CALL_STILL_REFUSES").toBe(0);
        if (change === "failed-write") expect(o.changed!.reasons, "SIBLING_WRITE_FAILED").toContain("recording_failed");
      }
    });
  });
}
