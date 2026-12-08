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
 *
 * The remaining host effects run the same held and settled arms at their own
 * entry: policy publication, share completion, image mask and markup
 * application, a compute run and a GitHub write (governed Claude turns, the
 * vendor and GitHub faked on loopback), and the Pi web broker over its
 * offline fixture executor. The principal's browser approves every card.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGE_MARKUP_CAPABILITY, SHARE_STAGING_DIR } from "@schlessera/brain-ui-sdk/protocol";
import {
  BRAIN_LOCK_KEY,
  createKeyedLock,
  type BackendBridge,
  type KeyedLock,
} from "@schlessera/brain-ui-sdk/server";
import { watchdogMs } from "../../../scripts/test-deadlines";
import type { ApplicationPlanner } from "../src/brain/application";
import { EVIDENCE_HOLD_MS } from "../src/brain/authority-hold";
import { createGovernancePolicyReader } from "../src/brain/governance-policy";
import { createPolicyProposals } from "../src/brain/policy-proposal";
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
import { handleClientMessage } from "../src/ws/dispatch";
import { handleToolApproval } from "../src/ws/handlers/tool-permission";
import { createGithubToolsHost } from "../src/github/host";
import { createWebBroker } from "../src/web-tools/broker";
import { createChildWebExecutor } from "../src/web-tools/child-executor";
import { createFixtureMaintenanceHost } from "../../host-runtime/tests/helpers/worker-startup-view-fixture";
import { computeFixture } from "./helpers/compute-host-fixture";
import { jpegWithOrientation, png } from "./helpers/markup-images";
import { fakeGithub, GITHUB_TOOLS_SENTINEL, standInFetch } from "./fixtures/github-host-fixture";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence";
import { testAuthorization } from "./helpers/principal";

/** When the test releases a sibling write the effect is still waiting on; not a product timing. */
const RELEASE_AFTER_MS = 300;
/** How long a negative arm lets the effect wait on the write before it changes the wait's cause; not a product timing. */
const PROBE_MS = 100;

const ROUTES = {
  // The hosted composition: inbox tools with interactive shares, as app.ts wires them.
  application: { effect: "application", shares: true, at: "entry" },
  // No inbox tools: the application's own entry check is the first fence.
  "application-bare": { effect: "application", shares: false, at: "entry" },
  "application-locked": { effect: "application", shares: true, at: "lock" },
  "inbox-add": { effect: "inbox", shares: true, at: "entry" },
  "inbox-add-intake": { effect: "inbox", shares: true, at: "intake" },
} as const;
type Route = keyof typeof ROUTES;
const CHANGES = ["recorder-loss", "revoked", "failed-write", "journal", "bound"] as const;
type Change = (typeof CHANGES)[number];
type Arm = "held" | "settled" | Change;
/** One route per first fence: the hosted application's share, the application's own check, and the bridge entry. */
const NEGATIVE_ROUTES = [
  "application",
  "application-bare",
  "inbox-add",
] as const satisfies readonly Route[];
/** Each route's refusal for lost authority, as before #4578. */
const REFUSED = {
  application: {
    kind: "result",
    ok: false,
    code: "authority_revoked",
    message: "This turn no longer has current principal authority to apply changes.",
  },
  inbox: { kind: "error", message: "This turn no longer has current principal authority." },
} as const;
/** Makes the sibling's held taint insert fail once the writer runs it. */
const FAIL_SIBLING_WRITE =
  "CREATE TRIGGER ithaca_notice_lost BEFORE INSERT ON governance_events WHEN NEW.kind='taint' BEGIN SELECT RAISE(FAIL,'Harbour notice unavailable'); END";

const raft = {
  operation: "write" as const,
  path: "notes/ithaca-harbour.md",
  content: "Odysseus moors the raft in Ithaca harbour.\n",
  expectedBaseHash: null,
};
const ledger = {
  text: "Penelope asks Odysseus to check the harbour ledger.",
  idempotencyKey: "ithaca-ledger",
};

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
  | {
      kind: "result";
      ok?: unknown;
      code?: unknown;
      message?: unknown;
      created?: unknown;
      state?: unknown;
      status?: unknown;
      replay?: unknown;
      changes?: number;
    }
  | { kind: "error"; message: string; at: string[] };

async function outcome(effect: Promise<unknown>): Promise<Outcome> {
  try {
    const value = (await effect) as Record<string, unknown>;
    return {
      kind: "result",
      ok: value.ok,
      code: value.code,
      message: value.message,
      created: value.created,
      state: value.state,
      status: value.status,
      replay: value.replay,
      ...(Array.isArray(value.changes) ? { changes: value.changes.length } : {}),
    };
  } catch (error) {
    // The first product frames name the guard that threw.
    const at = String((error as Error)?.stack ?? "")
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.includes("/packages/ui-server/src/"))
      .slice(0, 4)
      .map((line) => line.replace(/^.*\/packages\//, "packages/"));
    return { kind: "error", message: error instanceof Error ? error.message : String(error), at };
  }
}

/** A journal observation the test begins and ends; `idle()` waits for it, as the journal's own does. */
function observingJournal() {
  let held = 0,
    tail: Promise<unknown> = Promise.resolve();
  const journal = {
    isHeld: () => held > 0,
    async idle() {
      let waiting: Promise<unknown>;
      do {
        waiting = tail;
        await waiting;
      } while (waiting !== tail);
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
    return () => {
      held--;
      resolve();
    };
  };
  return { journal: journal as unknown as TurnJournal, observe };
}

/** A brain, the app's database on its real FULL writer, and Ithaca: a chat an earlier, finished turn created. */
async function harbour(backendId: "claude" | "pi") {
  const root = mkdtempSync(join(tmpdir(), "odysseus-host-effect-")),
    brain = join(root, "brain");
  mkdirSync(brain);
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  // The hosted inbox commits on the app's single writer (#3001), the one the sibling holds.
  registerInboxWrites(db, writer);
  const writes = createGovernanceWrites(db, writer);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  // As live-safety-admission's fixture does.
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: principal.id,
    backendId,
    at: 0,
    restricted: false,
  });
  db.query(
    "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('ithaca',0,0,?)",
  ).run(backendId);
  db.query(
    "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca',?,0)",
  ).run(principal.id);
  safetyCatalogCreated(db, "ithaca", principal.id, "voyage");
  await writes.bind("voyage", "ithaca");
  await writes.safetyEnd("voyage");
  const store = createActivityStore(db),
    stream = createActivityStream(store);
  /** This turn's own safety collection: the one a sibling connection of the turn shares. */
  const own = () =>
    db.query("SELECT id, turn_id FROM safety_collections WHERE turn_id <> 'voyage'").get() as {
      id: string;
      turn_id: string;
    };
  return { root, brain, db, writer, writes, principal, store, stream, own };
}

async function voyage(route: Route, arm: Arm) {
  const spec = ROUTES[route];
  const {
    root,
    brain,
    db,
    writer,
    writes,
    principal,
    store,
    stream,
    own: ownCollection,
  } = await harbour("claude");
  const intake = createInboxIntake(db, brain);
  const armed: { at?: "lock" | "intake"; run?: () => Promise<void> } = {};
  const take = (at: "lock" | "intake") => {
    if (armed.at !== at) return undefined;
    const run = armed.run;
    armed.at = undefined;
    armed.run = undefined;
    return run;
  };
  const gatedIntake: typeof intake = {
    ...intake,
    conversation: (async (...args: Parameters<typeof intake.conversation>) => {
      await take("intake")?.();
      return intake.conversation(...args);
    }) as typeof intake.conversation,
  };
  const indexed: string[][] = [];
  const planner: ApplicationPlanner = {
    planAdd: async () => {
      throw new Error("Capture planning is outside this test.");
    },
    index: async (_root, _signal, paths) => {
      indexed.push([...(paths ?? [])]);
    },
  };
  let authorized = true;
  const observing = arm === "journal" ? observingJournal() : undefined;
  let observation: Awaited<ReturnType<typeof drive>> | undefined, failure: unknown;
  const backend = makeFakeBackend({
    id: "claude",
    async startTurn(req) {
      try {
        await req.bridge.inputSafety!.ready("claude", 1);
        req.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: false });
        observation = await drive(req.bridge);
      } catch (error) {
        failure = error;
      }
      req.bridge.emit(resultFrame("ithaca"));
    },
  });
  backend.brainApplicationPolicy = () => ({
    autoAllowed: ["write"],
    available: ["write"],
    lock: createKeyedLock(),
  });
  const host = new WsHost({
    brainPath: brain,
    applicationPlanner: planner,
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: (id) => authorized && id === principal.id,
    ...(spec.shares
      ? {
          inboxTools: createInboxBridgeTools(
            db,
            gatedIntake,
            createInboxResolver(db, { allowedOperations: () => [] }),
            brain,
          ),
        }
      : {}),
    ...(observing ? { journal: observing.journal } : {}),
    activity: { store, stream, governanceDb: db, governanceWrites: writes },
  });
  const frames: { type: string }[] = [];
  host.clients.add(
    {
      send(text: string) {
        frames.push(JSON.parse(text));
      },
    },
    principal.id,
  );
  // Host effects take the host's worker lock; `lock` reserves as the application's body begins under it.
  const base = host.workerLock;
  (host as { workerLock: KeyedLock }).workerLock = Object.assign(Object.create(base) as KeyedLock, {
    withLock: ((key, body, options) =>
      base.withLock(
        key,
        async () => {
          if (key === BRAIN_LOCK_KEY) await take("lock")?.();
          return body();
        },
        options,
      )) as KeyedLock["withLock"],
  });

  const staged = () => {
    const dir = join(brain, SHARE_STAGING_DIR);
    return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".")).length : 0;
  };
  const counts = (): Counts => {
    const events = db
      .query(
        "SELECT event_type, payload FROM activity_events WHERE event_type LIKE 'brain_application%'",
      )
      .all() as { event_type: string; payload: string }[];
    const results = events
      .filter((e) => e.event_type === "brain_application")
      .map(
        (e) => (JSON.parse(e.payload) as { v: { ok: boolean; code?: string; message?: string } }).v,
      );
    return {
      applicationResults: results.length,
      applicationRefusals: results
        .filter((result) => !result.ok)
        .map(({ code, message }) => ({ code, message })),
      applicationChanges: events.filter((e) => e.event_type === "brain_application_change").length,
      harbourNote: existsSync(join(brain, raft.path)),
      inboxItems: (db.query("SELECT COUNT(*) AS n FROM inbox_items").get() as { n: number }).n,
      stagedArrivals: staged(),
      permissionRequests: frames.filter((frame) => frame.type === "tool_approval_request").length,
    };
  };

  async function drive(bridge: BackendBridge) {
    const own = ownCollection();
    let release: (() => Promise<void>) | undefined;
    let facts: Record<string, unknown> | undefined;
    const reserve = async () => {
      // The turn's own sibling connection: same turn, binding and session.
      release = await holdSiblingEvidence(writer, writes, own.turn_id, own.id, "ithaca");
      if (arm === "settled") {
        await release();
        release = undefined;
      }
      const read = bridge.admissionSafety?.read();
      facts = {
        recordingAvailable: writes.recordingAvailable(own.turn_id, "ithaca"),
        bridgeRecordingAvailable: read?.recordingAvailable,
        bridgeRecordingPending: read?.recordingPending,
        reasons: writes.safety(own.turn_id, "ithaca").reasons,
        principalAuthorized: host.isPrincipalAuthorized(principal.id),
      };
    };
    if (spec.at === "entry") await reserve();
    else {
      armed.at = spec.at;
      armed.run = reserve;
    }
    const issue = () =>
      spec.effect === "application" ? bridge.applyBrain!(raft) : bridge.inboxAdd!(ledger);
    const before = counts();
    const started = performance.now();
    const first = outcome(issue());
    let answeredMs: number | undefined;
    void first.then(() => {
      answeredMs = Math.round(performance.now() - started);
    });
    const answeredWithin = (ms: number) =>
      Promise.race([first.then(() => true), Bun.sleep(ms).then(() => false)]);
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
    return {
      route,
      arm,
      interleavedAt: spec.at,
      interleaved: facts !== undefined,
      facts,
      before,
      first: firstOutcome,
      answeredBeforeRelease,
      answeredMs,
      changed,
      atRelease,
      afterRelease,
      reissued,
      afterReissue,
    };
  }

  try {
    await runSession(host, {
      authorization: testAuthorization(principal.id),
      text: "Moor the raft in Ithaca",
      attachments: [],
      sessionId: "ithaca",
    });
    if (failure) throw failure;
    return { ...observation!, afterTurn: counts(), indexRuns: indexed.length };
  } finally {
    host.close();
    stream.close();
    await intake.close();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const committed = (route: Route, c: { applicationChanges: number; inboxItems: number }) =>
  ROUTES[route].effect === "application" ? c.applicationChanges : c.inboxItems;
const succeeded = (route: Route, x: Outcome) =>
  x.kind === "result" &&
  (ROUTES[route].effect === "application" ? x.ok === true : x.created === true);

/** Shows the whole observation when an assertion fails. */
function check(o: unknown, assertions: () => void) {
  try {
    assertions();
  } catch (error) {
    console.log(`HOST_EFFECT_OBSERVATION ${JSON.stringify(o)}`);
    throw error;
  }
}

function preconditions(o: Awaited<ReturnType<typeof voyage>>, arm: Arm) {
  // The sibling reached its boundary under valid authority.
  expect(o.interleaved, "SIBLING_WRITE_REACHED_ITS_BOUNDARY").toBe(true);
  expect(o.facts!.principalAuthorized, "PRINCIPAL_STAYS_AUTHORIZED").toBe(true);
  expect(o.facts!.recordingAvailable, "RECORDING_PENDING_ONLY_IN_THE_HELD_ARMS").toBe(
    arm === "settled",
  );
  if (arm !== "settled") {
    expect(o.facts!.reasons, "SIBLING_WRITE_IS_PENDING").toContain("recording_pending");
    expect(o.facts!.reasons, "SIBLING_WRITE_IS_HEALTHY").not.toContain("recording_failed");
  }
}

for (const route of Object.keys(ROUTES) as Route[])
  for (const arm of ["settled", "held"] as const) {
    test(`#4578 ${route}: a sibling's ${arm} evidence write at the host-effect authority check`, async () => {
      const o = await voyage(route, arm);
      check(o, () => {
        preconditions(o, arm);
        // Recording stays a precondition: nothing commits on unknown input.
        if (arm === "held")
          expect(
            committed(route, o.atRelease),
            "HOST_EFFECT_NOTHING_COMMITS_UNDER_PENDING_EVIDENCE",
          ).toBe(0);
        // Nothing retries on its own once the writer settles, and the identical
        // call again never duplicates a committed effect.
        expect(committed(route, o.afterRelease), "NO_AUTOMATIC_RETRY_AFTER_RELEASE").toBe(
          succeeded(route, o.first) ? 1 : 0,
        );
        expect(committed(route, o.afterReissue), "NO_DUPLICATE_EFFECT_ON_REISSUE").toBe(1);
        // A healthy sibling's pending evidence alone is not lost authority: the
        // effect waits for it to settle, like the control, and commits once.
        expect(o.first, "HOST_EFFECT_PENDING_SIBLING_EVIDENCE_IS_NOT_LOST_AUTHORITY").toMatchObject(
          ROUTES[route].effect === "application"
            ? { kind: "result", ok: true }
            : { kind: "result", created: true },
        );
        expect(committed(route, o.afterRelease), "HOST_EFFECT_COMMITS_ONCE_AFTER_SETTLEMENT").toBe(
          1,
        );
      });
    });
  }

for (const route of NEGATIVE_ROUTES)
  for (const change of CHANGES) {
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
          expect(o.changed!.heldPastEvidenceBound, "JOURNAL_HOLD_OUTLASTS_THE_EVIDENCE_BOUND").toBe(
            true,
          );
          expect(
            committed(route, o.changed!.underObservation!),
            "NOTHING_COMMITS_UNDER_A_JOURNAL_OBSERVATION",
          ).toBe(0);
          expect(succeeded(route, o.first), "EFFECT_COMMITS_AFTER_THE_OBSERVATION").toBe(true);
          expect(committed(route, o.afterReissue), "JOURNAL_HOLD_COMMITS_ONCE").toBe(1);
          return;
        }
        // Each refuses as lost authority did before, without waiting for the write.
        expect(o.answeredBeforeRelease, "EFFECT_REFUSES_WHILE_THE_WRITE_IS_STILL_HELD").toBe(true);
        expect(o.first, "EFFECT_REFUSES_AS_LOST_AUTHORITY").toMatchObject(REFUSED[effect]);
        if (o.first.kind === "error")
          expect(o.first.at[0], "REFUSING_FENCE").toContain("ws/bridge-capabilities/context.ts");
        expect(committed(route, o.afterRelease), "NOTHING_COMMITS_AFTER_A_REFUSAL").toBe(0);
        if (effect === "application") {
          // The hosted application's refusal is recorded like the bare one's.
          expect(
            o.afterRelease.applicationRefusals,
            "APPLICATION_REFUSAL_RECORDED_IN_ACTIVITY",
          ).toEqual([{ code: REFUSED.application.code, message: REFUSED.application.message }]);
        }
        if (change === "bound") {
          // The wait lasted its bound and gave up while the write was still pending.
          expect(o.answeredMs!, "EFFECT_WAITS_FOR_THE_BOUND").toBeGreaterThanOrEqual(
            EVIDENCE_HOLD_MS,
          );
          expect(
            committed(route, o.afterReissue),
            "A_FRESH_CALL_COMMITS_ONCE_THE_WRITE_SETTLED",
          ).toBe(1);
        } else {
          // Loss, revocation and a failed write end the wait at once, not at its bound.
          expect(o.answeredMs!, "CHANGE_ENDS_THE_WAIT_BEFORE_ITS_BOUND").toBeLessThan(
            EVIDENCE_HOLD_MS,
          );
          expect(committed(route, o.afterReissue), "A_FRESH_CALL_STILL_REFUSES").toBe(0);
          if (change === "failed-write")
            expect(o.changed!.reasons, "SIBLING_WRITE_FAILED").toContain("recording_failed");
        }
      });
    });
  }

// The remaining host-effect routes: each one's own entry, held and settled.

const GOVERNANCE = "context/policies/governance.md";
/** The frozen policy of the governed turns below: GitHub writes may reach Ithaca's tracker. */
const VOYAGE_POLICY =
  "---\nschema_version: 1\noutward:\n  github:\n    repositories: [odysseus/ithaca]\n---\nOdysseus approves what leaves Ithaca.\n";
const PROPOSED_POLICY = VOYAGE_POLICY.replace("Odysseus approves", "Penelope and Odysseus approve");
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

type Harbour = Awaited<ReturnType<typeof harbour>>;
interface Crew extends Harbour {
  host: WsHost;
  /** Every web call the fixture executor received. */
  webCalls(): number;
  github?: ReturnType<typeof fakeGithub>;
  compute?: ReturnType<typeof computeFixture>;
}
interface Shore {
  host?: Partial<ConstructorParameters<typeof WsHost>[0]>;
  shareId?: string;
  github?: ReturnType<typeof fakeGithub>;
  compute?: ReturnType<typeof computeFixture>;
  close?(): Promise<unknown> | unknown;
}
interface EffectRoute {
  backend: "claude" | "pi";
  /** The turn runs governed under VOYAGE_POLICY, with a frozen policy and a worker profile. */
  governed?: true;
  /** Brain files, a share to file and host services the route needs. */
  setup?(h: Harbour): Promise<Shore>;
  /** Runs before the sibling's write is reserved; its result reaches `issue`. */
  prepare?(bridge: BackendBridge, crew: Crew): Promise<unknown>;
  issue(bridge: BackendBridge, crew: Crew, prepared: unknown, attempt: number): Promise<unknown>;
  /** The route's committed effects so far. */
  committed(crew: Crew): number;
  succeeded(result: Outcome): boolean;
  /** An identical call again replays or dedupes; otherwise a second call is a second effect and is not made. */
  idempotent?: true;
}

const EFFECTS = {
  "policy-publication": {
    backend: "claude",
    async setup(h) {
      mkdirSync(join(h.brain, "context/policies"), { recursive: true });
      writeFileSync(join(h.brain, GOVERNANCE), VOYAGE_POLICY);
      return {
        host: {
          policyProposals: createPolicyProposals({
            root: h.brain,
            db: h.db,
            writer: h.writer,
            lock: createKeyedLock(),
            observeUserPolicy: (_id, write) => write(),
            recordEvent: (review, turn) =>
              h.writes.record({
                kind: "policy_change",
                turnId: turn.turnId,
                sessionId: turn.sessionId(),
                actor: "user",
                model: null,
                profile: null,
                payload: {
                  requestId: review.requestId,
                  baseHash: review.baseHash,
                  proposedHash: review.proposedHash,
                  sections: review.sections,
                  outcome: "updated",
                },
              }),
          }),
        },
      };
    },
    issue: (bridge, _crew, _prepared, attempt) =>
      bridge.proposePolicyChange!(`policy-${attempt}`, {
        content: PROPOSED_POLICY,
        rationale: "Penelope shares the approvals.",
      }),
    committed: (crew) =>
      (
        crew.db
          .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind='policy_change'")
          .get() as { n: number }
      ).n,
    succeeded: (result) => result.kind === "result" && result.state === "updated",
  },
  "share-completion": {
    backend: "claude",
    async setup(h) {
      const intake = createInboxIntake(h.db, h.brain);
      const shared = await intake.share(
        { text: "Odysseus files the harbour ledger", files: [] },
        h.principal as never,
      );
      return {
        shareId: shared.result.id,
        close: () => intake.close(),
        host: {
          inboxTools: createInboxBridgeTools(
            h.db,
            intake,
            createInboxResolver(h.db, { allowedOperations: () => [] }),
            h.brain,
          ),
        },
      };
    },
    async prepare(bridge, crew) {
      const staging = (
        crew.db.query("SELECT staging_id FROM inbox_interactive_shares").get() as {
          staging_id: string;
        }
      ).staging_id;
      const filed = await bridge.applyBrain!({
        operation: "write",
        path: "notes/harbour-ledger.md",
        expectedBaseHash: null,
        content: `Odysseus files the harbour ledger.\n<!-- share-source:${staging} -->\n`,
      });
      if (!filed.ok || !filed.shareReceiptId)
        throw new Error(`The share's filing did not commit: ${JSON.stringify(filed)}`);
      return filed.shareReceiptId;
    },
    issue: (bridge, _crew, receipt) =>
      bridge.completeShare!({ receiptIds: [receipt as string], files: [] }),
    committed: (crew) =>
      (
        crew.db
          .query(
            "SELECT COUNT(*) AS n FROM inbox_interactive_shares WHERE completion_json IS NOT NULL",
          )
          .get() as { n: number }
      ).n,
    succeeded: (result) =>
      result.kind === "result" && result.status === "done" && result.replay === false,
    idempotent: true,
  },
  "image-mask": {
    backend: "claude",
    async setup(h) {
      mkdirSync(join(h.brain, "assets"));
      writeFileSync(join(h.brain, "assets/raft.png"), SIGNATURE);
      return {};
    },
    prepare: (bridge) => bridge.requestMask!("assets/raft.png", "Mark the raft's sail."),
    issue: (bridge, _crew, png) =>
      bridge.applyImageMask!({
        imagePath: "assets/raft.png",
        maskPath: "assets/raft-mask.png",
        png: png as Uint8Array,
      }),
    committed: (crew) =>
      (
        crew.db
          .query(
            "SELECT COUNT(*) AS n FROM activity_events WHERE event_type = 'brain_application_change'",
          )
          .get() as { n: number }
      ).n,
    succeeded: (result) => result.kind === "result" && result.ok === true,
  },
  "image-markup": {
    backend: "claude",
    async setup(h) {
      mkdirSync(join(h.brain, "photos"));
      mkdirSync(join(h.brain, ".brain/scratch"), { recursive: true });
      writeFileSync(join(h.brain, ".gitignore"), ".brain/scratch/\n");
      writeFileSync(join(h.brain, "photos/raft-at-ithaca.jpg"), jpegWithOrientation(64, 48, 6));
      const maintenance = createFixtureMaintenanceHost(h.brain);
      return { host: { maintenance }, close: () => maintenance.cleanup() };
    },
    issue: (bridge) =>
      bridge.requestImageMarkup!({
        imagePath: "photos/raft-at-ithaca.jpg",
        instruction: "Mark where the raft moors.",
      }),
    committed: (crew) =>
      existsSync(join(crew.brain, ".brain/scratch/markup"))
        ? readdirSync(join(crew.brain, ".brain/scratch/markup")).length
        : 0,
    succeeded: (result) => result.kind === "result",
  },
  compute: {
    backend: "claude",
    governed: true,
    async setup(h) {
      const compute = computeFixture({ db: h.db });
      return { host: { computeTools: compute.host }, compute, close: () => compute.close() };
    },
    async prepare(_bridge, crew) {
      await crew.compute!.begin(crew.own().turn_id, "ithaca");
    },
    issue: (bridge, _crew, _prepared, attempt) =>
      bridge.compute!({
        tool: "brain_compute_run",
        toolUseId: `toolu_ithaca_${attempt}`,
        input: {
          provider: "boat-small",
          argv: ["write", "out/log.txt", "Ithaca in sight"],
          artifacts: [{ path: "out/log.txt" }],
        },
      }),
    committed: (crew) =>
      (crew.db.query("SELECT COUNT(*) AS n FROM compute_hosted_jobs").get() as { n: number }).n,
    succeeded: (result) => result.kind === "result" && result.ok === true,
  },
  "github-write": {
    backend: "claude",
    governed: true,
    async setup() {
      const github = fakeGithub();
      return {
        host: {
          githubTools: createGithubToolsHost({
            token: () => GITHUB_TOOLS_SENTINEL,
            fetch: standInFetch(github),
            untrusted: async () => {},
          }),
        },
        github,
        close: () => github.stop(),
      };
    },
    issue: (bridge) =>
      bridge.github!({
        tool: "brain_github_issue_create",
        input: { repository: "odysseus/ithaca", title: "Bar the hall doors" },
      }),
    committed: (crew) => crew.github!.seen.filter((request) => request.method === "POST").length,
    succeeded: (result) => result.kind === "result" && result.ok === true,
  },
  "pi-web": {
    backend: "pi",
    governed: true,
    async setup(h) {
      const calls = join(h.root, "web");
      mkdirSync(calls);
      const broker = createWebBroker({
        admittedProviders: () => [],
        executor: createChildWebExecutor({
          launch: {
            command: [process.execPath, WEB_EXECUTOR],
            env: { PATH: process.env.PATH!, WEB_FIXTURE_DIR: calls },
          },
        }),
      });
      return { host: { webTools: broker }, close: () => broker.close() };
    },
    issue: (bridge, _crew, _prepared, attempt) =>
      bridge.webAccess!({
        tool: "web_search",
        input: { query: "Ithaca harbour" },
        toolCallId: `call-${attempt}`,
      }),
    committed: (crew) => crew.webCalls(),
    succeeded: (result) => result.kind === "result" && result.ok === true,
  },
} satisfies Record<string, EffectRoute>;
type Effect = keyof typeof EFFECTS;
const WEB_EXECUTOR = join(import.meta.dir, "fixtures/web-executor.ts");

async function landing(name: Effect, arm: "held" | "settled") {
  const route: EffectRoute = EFFECTS[name];
  const h = await harbour(route.backend);
  if (route.governed) {
    mkdirSync(join(h.brain, "context/policies"), { recursive: true });
    writeFileSync(join(h.brain, GOVERNANCE), VOYAGE_POLICY);
  }
  const extra: Shore = (await route.setup?.(h)) ?? {};
  const policy = route.governed ? createGovernancePolicyReader(h.brain).load() : undefined;
  let observation: Awaited<ReturnType<typeof drive>> | undefined, failure: unknown;
  const backend = makeFakeBackend({
    id: route.backend,
    async startTurn(req) {
      try {
        await req.bridge.inputSafety!.ready(route.backend, 1);
        req.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: false });
        observation = await drive(req.bridge);
      } catch (error) {
        failure = error;
      }
      req.bridge.emit(resultFrame("ithaca"));
    },
  });
  backend.brainApplicationPolicy = () => ({
    autoAllowed: ["write"],
    available: ["write"],
    lock: createKeyedLock(),
  });
  const host = new WsHost({
    brainPath: h.brain,
    applicationPlanner: {
      planAdd: async () => {
        throw new Error("Capture planning is outside this test.");
      },
      index: async () => {},
    },
    registry: createStaticBackendRegistry([backend], route.backend),
    catalog: createSessionCatalog(() => h.db),
    isPrincipalAuthorized: (id) => id === h.principal.id,
    ...(policy
      ? {
          governedTurns: {
            async begin() {
              return {
                sandbox: { profile: "governed", noteFacts: {}, areas: [] },
                policy,
                async end() {
                  return null;
                },
              };
            },
            refresh() {},
            async close() {},
            async bindSession() {},
            async exposures() {
              return [];
            },
            facts() {
              return { policyProfile: "governed", policy };
            },
          } as never,
        }
      : {}),
    activity: { store: h.store, stream: h.stream, governanceDb: h.db, governanceWrites: h.writes },
    ...extra.host,
  });
  const crew: Crew = {
    ...h,
    host,
    github: extra.github,
    compute: extra.compute,
    webCalls: () => {
      const log = join(h.root, "web/calls.jsonl");
      return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
    },
  };
  // The principal's browser: it approves every card, draws the mask and marks up the image.
  const authorization = testAuthorization(h.principal.id);
  const connection = { principal: h.principal as never, authorization, protocolRev: 3 };
  const cards: string[] = [];
  const ws = {
    send(text: string) {
      const frame = JSON.parse(text) as Record<string, any>;
      if (frame.type === "tool_approval_request") {
        cards.push(frame.toolUseId);
        void handleToolApproval({ host, ws, requireEcho: true, connection } as never, {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
        });
      }
      if (frame.type === "mask_request")
        void handleClientMessage(
          host,
          ws,
          {
            type: "mask_response",
            requestId: frame.requestId,
            turnId: frame.turnId,
            maskPng: Buffer.from([...SIGNATURE, 1]).toString("base64"),
          },
          connection as never,
        );
      if (frame.type === "markup_request")
        host.coordinator
          .claimMarkup(frame.requestId)
          ?.resolve({
            notes: ["moor here"],
            marks: { pen: 1, arrow: 0, ellipse: 0, text: 1 },
            png: png(frame.width, frame.height, {
              pixel: (x) => (x === 7 ? [255, 59, 48, 255] : [0, 0, 0, 0]),
            }),
          });
    },
  };
  host.clients.add(ws, h.principal.id);
  host.clients.setCapabilities(ws, { toolResolution: true, [IMAGE_MARKUP_CAPABILITY]: true });

  async function drive(bridge: BackendBridge) {
    const prepared = await route.prepare?.(bridge, crew);
    const own = h.own();
    // The turn's own sibling connection: same turn, binding and session.
    let release: (() => Promise<void>) | undefined = await holdSiblingEvidence(
      h.writer,
      h.writes,
      own.turn_id,
      own.id,
      "ithaca",
    );
    if (arm === "settled") {
      await release();
      release = undefined;
    }
    const facts = {
      recordingAvailable: h.writes.recordingAvailable(own.turn_id, "ithaca"),
      reasons: h.writes.safety(own.turn_id, "ithaca").reasons,
    };
    const before = route.committed(crew);
    const first = outcome(route.issue(bridge, crew, prepared, 1));
    const answeredBeforeRelease = await Promise.race([
      first.then(() => true),
      Bun.sleep(RELEASE_AFTER_MS).then(() => false),
    ]);
    const atRelease = route.committed(crew);
    await release?.();
    const firstOutcome = await first;
    const afterRelease = route.committed(crew);
    const reissued = route.idempotent
      ? await outcome(route.issue(bridge, crew, prepared, 2))
      : undefined;
    return {
      effect: name,
      arm,
      facts,
      before,
      first: firstOutcome,
      answeredBeforeRelease,
      atRelease,
      afterRelease,
      reissued,
      afterReissue: route.committed(crew),
      cards: cards.length,
    };
  }

  try {
    await runSession(host, {
      authorization,
      text: "Moor the raft in Ithaca",
      attachments: [],
      sessionId: "ithaca",
      ...(extra.shareId ? { shareId: extra.shareId } : {}),
    });
    if (failure) throw failure;
    return { ...observation!, afterTurn: route.committed(crew), cardsAfterTurn: cards.length };
  } finally {
    host.close();
    h.stream.close();
    await extra.close?.();
    await h.writer.close();
    h.db.close();
    rmSync(h.root, { recursive: true, force: true });
  }
}

for (const name of Object.keys(EFFECTS) as Effect[])
  for (const arm of ["settled", "held"] as const) {
    test(`#4578 ${name}: a sibling's ${arm} evidence write at the host-effect authority check`, async () => {
      const o = await landing(name, arm);
      const route: EffectRoute = EFFECTS[name];
      check(o, () => {
        expect(o.facts.recordingAvailable, "RECORDING_PENDING_ONLY_IN_THE_HELD_ARM").toBe(
          arm === "settled",
        );
        if (arm === "held") {
          expect(o.facts.reasons, "SIBLING_WRITE_IS_PENDING").toContain("recording_pending");
          expect(o.facts.reasons, "SIBLING_WRITE_IS_HEALTHY").not.toContain("recording_failed");
          // Recording stays a precondition: nothing commits on unknown input.
          expect(o.atRelease - o.before, "HOST_EFFECT_NOTHING_COMMITS_UNDER_PENDING_EVIDENCE").toBe(
            0,
          );
        }
        // A healthy sibling's pending evidence alone is not lost authority: the
        // effect waits for it to settle, like the control, and commits once.
        expect(o.first, "HOST_EFFECT_PENDING_SIBLING_EVIDENCE_IS_NOT_LOST_AUTHORITY").toSatisfy(
          route.succeeded,
        );
        expect(o.afterRelease - o.before, "HOST_EFFECT_COMMITS_ONCE_AFTER_SETTLEMENT").toBe(1);
        // Nothing retries on its own, and an identical call again never duplicates the effect.
        expect(o.afterTurn - o.before, "NO_AUTOMATIC_RETRY_OR_DUPLICATE_EFFECT").toBe(1);
        expect(o.cardsAfterTurn, "NO_LATE_APPROVAL_CARD").toBe(o.cards);
      });
    });
  }
