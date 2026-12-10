/**
 * The Google note rule on the real session bridge (#5126): both backends' turns
 * get `googleNoteRule` bound to their chat, and the server application route,
 * which every routed brain write of either backend takes, asks it before
 * anything is applied. A copied mail waits for the owner's note card: allowed,
 * that exact write is applied once; with no owner on screen it is refused with
 * the guidance; what never enters a note is refused with no card; an ordinary
 * write is applied as before.
 *
 * #5612 adds: a note card whose owner's last client leaves before it is shown
 * is withdrawn at delivery, never parked for a reconnect; and a share filing
 * the rule refuses while a sibling's evidence write is pending leaves no share
 * reservation and one `google_note_rule` record, while an ordinary filing in
 * the same state still applies.
 */
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import { boundaryPlanner } from "../src/brain/application.js";
import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createKeyedLock,
  type BackendBridge,
  type BrainApplicationResult,
} from "@schlessera/brain-ui-sdk/server";
import { GOOGLE_NOTE_BODY_ALLOW } from "@schlessera/brain-ui-sdk/tool-contracts";
import { until } from "../../../tests/helpers/until";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createUiDb } from "../src/db/client.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { runSession } from "../src/ws/run-session.js";
import { WsHost } from "../src/ws/host.js";
import { createGoogleNoteGuard } from "../src/google/note-guard.js";
import { bodyPrints, idPrint, noteWords } from "../src/google/note-rule.js";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend.js";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { createPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { safetyCatalogCreated } from "../src/governance/safety-store.js";
import { createInboxBridgeTools } from "../src/inbox/bridge-tools.js";
import { createInboxIntake } from "../src/inbox/intake.js";
import { createInboxResolver } from "../src/inbox/resolve.js";
import { registerInboxWrites } from "../src/inbox/write-runtime.js";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence.js";
import { testAuthorization } from "./helpers/principal.js";

const { createFixtureHostBoundary } = installNativeHostFixtures();

const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the storehouse behind the palace, and leave the bronze ones for Eumaeus. Mentor will meet you at the harbour with the charts of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she will only worry, and her weaving is not done.";
const THREAD = "19a0c3d2e4f50601";
const SESSION = "voyage-chat";

for (const backendId of ["claude", "pi"] as const)
  test(`${backendId}: the session bridge binds the note rule to its chat, and the application route asks it first`, async () => {
    expect(noteWords(LETTER).length, "the letter is a paragraph").toBeGreaterThan(60);
    const root = mkdtempSync(join(tmpdir(), "ws-google-note-"));
    cpSync(resolve("packages/core/fixtures/corpus"), root, { recursive: true });
    const config = join(root, "brain.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        '"@schlessera/brain"',
        JSON.stringify(resolve("packages/core/src/index.ts")),
      ),
    );
    const db = createUiDb(":memory:");
    const store = createActivityStore(db, { writer: "note-rule-test" });
    const stream = createActivityStream(store);
    const asked: string[] = [];
    const googleNoteGuard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: (chat) => {
          asked.push(chat);
          return {
            marked: chat === SESSION,
            covered: chat === SESSION,
            content: chat === SESSION,
            gaps: [],
          };
        },
        load: () => ({
          ids: new Set([idPrint(THREAD)]),
          bodies: [bodyPrints(LETTER)!.windows],
          malformed: false,
        }),
        markGap: async () => {},
      },
    });
    let onScreen: string[] = [];
    const results: Record<string, BrainApplicationResult> = {};
    const rules: Record<string, string | null> = {};
    let bridge: BackendBridge | undefined;
    const write = (name: string, content: string) => ({
      operation: "write" as const,
      path: `notes/${name}.md`,
      content,
      expectedBaseHash: null,
    });
    const backend = makeFakeBackend({
      id: backendId,
      startTurn: async (req) => {
        bridge = req.bridge;
        req.bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
        // The rule a backend's own gate asks, bound to this chat: a native write of the letter, with no owner on screen.
        rules.native = await req.bridge.googleNoteRule!({
          toolUseId: "toolu_native",
          toolName: backendId === "claude" ? "Write" : "write_file",
          input:
            backendId === "claude"
              ? { file_path: "notes/native.md", content: LETTER }
              : { path: "notes/native.md", content: LETTER },
        });
        results.unattended = await req.bridge.applyBrain!(
          write("unattended", `# Voyage\n\n${LETTER}\n`),
        );
        results.id = await req.bridge.applyBrain!(write("id", `Thread ${THREAD} has the plan.\n`));
        results.ordinary = await req.bridge.applyBrain!(
          write("ordinary", "Ship provisioned; crew at first light.\n"),
        );
        onScreen = ["odysseus"];
        // The backend names the tool call the application belongs to (review F6): the card names it too.
        results.allowed = await req.bridge.applyBrain!(
          write("allowed", `# Voyage\n\n${LETTER}\n`),
          "toolu_capture",
        );
      },
    });
    backend.brainApplicationPolicy = () => ({
      autoAllowed: ["write"],
      available: ["write"],
      lock: createKeyedLock(),
    });
    const host = new WsHost({
      brainPath: root,
      applicationPlanner: boundaryPlanner(createFixtureHostBoundary({ brainPath: root })),
      registry: createStaticBackendRegistry([backend], backendId),
      catalog: createSessionCatalog(() => db),
      isPrincipalAuthorized: () => true,
      activity: { store, stream },
      googleNoteGuard,
    });
    // The owner's screen, as the client registry reports it.
    (host.clients as unknown as { principalIds: () => string[] }).principalIds = () => onScreen;
    const authorization = host.coordinator.openAuthorization({
      principalId: "odysseus",
      valid: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    try {
      const running = runSession(host, {
        authorization,
        text: "Save the voyage plan",
        attachments: [],
      });
      authorization.release();
      // Before the owner is on screen: the native write and the first three applications are answered without a card.
      await until(() => "ordinary" in results, "the first three applications");
      expect(typeof bridge?.googleNoteRule, `NOTE_BRIDGE_HAS_RULE ${backendId}`).toBe("function");
      expect(rules.native ?? "", `NOTE_BRIDGE_NATIVE_REFUSED ${backendId}`).toContain(
        "no screen of theirs",
      );
      expect(results.unattended, `NOTE_APPLICATION_UNATTENDED_REFUSED ${backendId}`).toMatchObject({
        ok: false,
        code: "google_note_rule",
        changes: [],
      });
      expect(results.unattended!.message).toContain("Save facts, a summary");
      expect(
        existsSync(join(root, "notes/unattended.md")),
        `NOTE_APPLICATION_NOTHING_WRITTEN ${backendId}`,
      ).toBe(false);
      expect(results.id, `NOTE_APPLICATION_ID_REFUSED ${backendId}`).toMatchObject({
        ok: false,
        code: "google_note_rule",
      });
      expect(existsSync(join(root, "notes/id.md"))).toBe(false);
      expect(results.ordinary, `NOTE_APPLICATION_ORDINARY_WRITES ${backendId}`).toMatchObject({
        ok: true,
      });
      expect(readFileSync(join(root, "notes/ordinary.md"), "utf8")).toBe(
        "Ship provisioned; crew at first light.\n",
      );
      // The owner answers the note card the last write raises: write it, once.
      const card = () =>
        [...host.coordinator.pendingApprovals.entries()].find(([id]) =>
          id.startsWith("google-note-"),
        );
      await until(() => card() !== undefined, "the note card");
      const [id, pending] = card()!;
      expect(pending.request.sourceToolUseId, `NOTE_APPLICATION_NAMES_ITS_CALL ${backendId}`).toBe(
        "toolu_capture",
      );
      expect(pending.request, `NOTE_BRIDGE_CARD ${backendId}`).toMatchObject({
        kind: "google",
        input: {
          request: "note_body",
          check: "copy",
          path: "notes/allowed.md",
          preview: [{ field: "content", text: `# Voyage\n\n${LETTER}\n` }],
        },
      });
      const claimed = host.coordinator.claimApproval(id, () => true)!;
      host.coordinator.settleApproval(
        id,
        claimed,
        { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW } },
        { principalId: "odysseus" },
      );
      await running;
      expect(results.allowed, `NOTE_APPLICATION_ALLOWED_WRITES ${backendId}`).toMatchObject({
        ok: true,
      });
      expect(
        readFileSync(join(root, "notes/allowed.md"), "utf8"),
        "NOTE_APPLICATION_EXACT_CONTENT",
      ).toBe(`# Voyage\n\n${LETTER}\n`);
      expect(new Set(asked), `NOTE_BRIDGE_BOUND_TO_CHAT ${backendId}`).toEqual(new Set([SESSION]));
    } finally {
      host.close();
      stream.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

/** The guard on a chat that read the letter: a copy of it, or the thread's id, is what the rule refuses or asks about. */
function letterGuard(session: string, owner = "odysseus") {
  return createGoogleNoteGuard({
    principal: (id) => (id === owner ? "owner" : "not_owner"),
    store: {
      state: (chat) => ({
        marked: chat === session,
        covered: chat === session,
        content: chat === session,
        gaps: [],
      }),
      load: () => ({
        ids: new Set([idPrint(THREAD)]),
        bodies: [bodyPrints(LETTER)!.windows],
        malformed: false,
      }),
      markGap: async () => {},
    },
  });
}

// #5612 item 13: the note card is first shown only while one of the owner's clients is connected.
test("a note card whose owner's last client leaves before it is shown is withdrawn at delivery, not parked for a reconnect", async () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "note-rule-test" });
  const stream = createActivityStream(store);
  let onScreen = ["odysseus"];
  let answer: string | null | "parked" | undefined;
  let parked: string[] = [];
  const backend = makeFakeBackend({
    id: "claude",
    startTurn: async (req) => {
      req.bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      const rule = req.bridge.googleNoteRule!({
        toolUseId: "toolu_native",
        toolName: "Write",
        input: { file_path: "notes/native.md", content: LETTER },
      });
      // A watchdog, not a product timing: a withdrawn card answers at once, a parked one never does.
      answer = await Promise.race([
        rule,
        Bun.sleep(watchdogMs(2000)).then(() => "parked" as const),
      ]);
      parked = [...host.coordinator.pendingApprovals.keys()].filter((id) =>
        id.startsWith("google-note-"),
      );
    },
  });
  const host = new WsHost({
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: () => true,
    activity: { store, stream },
    googleNoteGuard: letterGuard(SESSION),
  });
  (host.clients as unknown as { principalIds: () => string[] }).principalIds = () => onScreen;
  // The owner's phone locks just as the card opens: after the rule saw their screen, before the card is shown.
  const open = host.coordinator.openApproval.bind(host.coordinator);
  host.coordinator.openApproval = (id, entry) => {
    if (id.startsWith("google-note-")) onScreen = [];
    return open(id, entry);
  };
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  try {
    await runSession(host, { authorization, text: "Save the voyage plan", attachments: [] });
    authorization.release();
    expect(parked, "NOTE_CARD_NOT_PARKED").toEqual([]);
    expect(answer ?? "", "NOTE_CARD_WITHDRAWN_AT_DELIVERY").toContain("no screen of theirs");
  } finally {
    host.close();
    stream.close();
    db.close();
  }
});

// #5612 item 24: on the landing the rule runs inside the application's wait for pending evidence and before the
// share reservation (#4578); a share filing it refuses reserves nothing, and an ordinary one still files.
test("a share filing the rule refuses while a sibling's evidence write is pending reserves nothing and is recorded once; an ordinary filing in the same state applies", async () => {
  const root = mkdtempSync(join(tmpdir(), "ws-google-note-share-")),
    brain = join(root, "brain");
  mkdirSync(brain);
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  registerInboxWrites(db, writer);
  const writes = createGovernanceWrites(db, writer);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  // Ithaca: a chat an earlier, finished turn created, as the #4578 fixture has it.
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: principal.id,
    backendId: "claude",
    at: 0,
    restricted: false,
  });
  db.query(
    "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('ithaca',0,0,'claude')",
  ).run();
  db.query(
    "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca',?,0)",
  ).run(principal.id);
  safetyCatalogCreated(db, "ithaca", principal.id, "voyage");
  await writes.bind("voyage", "ithaca");
  await writes.safetyEnd("voyage");
  const store = createActivityStore(db),
    stream = createActivityStream(store);
  const intake = createInboxIntake(db, brain);
  const shared = await intake.share(
    { text: "Odysseus files the harbour letters", files: [] },
    principal as never,
  );
  const reservations = () =>
    (
      db.query("SELECT input_json FROM inbox_share_applications").all() as { input_json: string }[]
    ).map((row) => (JSON.parse(row.input_json) as { path: string }).path);
  let observed:
    | {
        pending: string[];
        atRelease: string[];
        refused: Awaited<ReturnType<NonNullable<BackendBridge["applyBrain"]>>>;
        ordinary: Awaited<ReturnType<NonNullable<BackendBridge["applyBrain"]>>>;
      }
    | undefined;
  let failure: unknown;
  const backend = makeFakeBackend({
    id: "claude",
    async startTurn(req) {
      try {
        await req.bridge.inputSafety!.ready("claude", 1);
        req.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: false });
        const staging = (
          db.query("SELECT staging_id FROM inbox_interactive_shares").get() as {
            staging_id: string;
          }
        ).staging_id;
        const own = db
          .query("SELECT id, turn_id FROM safety_collections WHERE turn_id <> 'voyage'")
          .get() as { id: string; turn_id: string };
        // The turn's own sibling connection holds an evidence write pending.
        const release = await holdSiblingEvidence(writer, writes, own.turn_id, own.id, "ithaca");
        const pending = writes.safety(own.turn_id, "ithaca").reasons;
        // A filing that copies the letter, with no screen of the owner's to ask on, and an ordinary filing.
        const refused = req.bridge.applyBrain!(
          {
            operation: "write",
            path: "notes/harbour-letter.md",
            expectedBaseHash: null,
            content: `${LETTER}\n<!-- share-source:${staging} -->\n`,
          },
          "toolu_share_letter",
        );
        const ordinary = req.bridge.applyBrain!({
          operation: "write",
          path: "notes/harbour-ledger.md",
          expectedBaseHash: null,
          content: `Odysseus files the harbour ledger.\n<!-- share-source:${staging} -->\n`,
        });
        await Bun.sleep(100);
        const atRelease = reservations();
        await release();
        observed = { pending, atRelease, refused: await refused, ordinary: await ordinary };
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
    applicationPlanner: {
      planAdd: async () => {
        throw new Error("Capture planning is outside this test.");
      },
      index: async () => {},
    },
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: (id) => id === principal.id,
    inboxTools: createInboxBridgeTools(
      db,
      intake,
      createInboxResolver(db, { allowedOperations: () => [] }),
      brain,
    ),
    activity: { store, stream, governanceDb: db, governanceWrites: writes },
    googleNoteGuard: letterGuard("ithaca", principal.id),
  });
  // No screen of the owner's is connected: the copy is refused rather than asked about.
  (host.clients as unknown as { principalIds: () => string[] }).principalIds = () => [];
  try {
    await runSession(host, {
      authorization: testAuthorization(principal.id),
      text: "File the harbour letters",
      attachments: [],
      sessionId: "ithaca",
      shareId: shared.result.id,
    });
    if (failure) throw failure;
    const o = observed!;
    expect(o.pending, "NOTE_SHARE_EVIDENCE_PENDING").toContain("recording_pending");
    expect(o.atRelease, "NOTE_SHARE_NOTHING_RESERVED_WHILE_PENDING").toEqual([]);
    expect(o.refused, "NOTE_SHARE_RULE_REFUSES").toMatchObject({
      ok: false,
      code: "google_note_rule",
      changes: [],
    });
    expect(reservations(), "NOTE_SHARE_REFUSAL_LEAVES_NO_RESERVATION").toEqual([
      "notes/harbour-ledger.md",
    ]);
    expect(existsSync(join(brain, "notes/harbour-letter.md")), "NOTE_SHARE_NOTHING_WRITTEN").toBe(
      false,
    );
    const refusals = (
      db
        .query("SELECT payload FROM activity_events WHERE event_type = 'brain_application'")
        .all() as { payload: string }[]
    ).filter(
      (row) => (JSON.parse(row.payload) as { v: { code?: string } }).v.code === "google_note_rule",
    );
    expect(refusals, "NOTE_SHARE_RULE_RECORDED_ONCE").toHaveLength(1);
    expect(o.ordinary, "NOTE_SHARE_ORDINARY_APPLIES").toMatchObject({ ok: true });
    expect(
      (o.ordinary as { shareReceiptId?: string }).shareReceiptId,
      "NOTE_SHARE_ORDINARY_RESERVED",
    ).toBeString();
    expect(readFileSync(join(brain, "notes/harbour-ledger.md"), "utf8")).toContain(
      "Odysseus files the harbour ledger.",
    );
  } finally {
    host.close();
    stream.close();
    await intake.close();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
