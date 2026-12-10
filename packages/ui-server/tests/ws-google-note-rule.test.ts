/**
 * The Google note rule on the real session bridge (#5126): both backends' turns
 * get `googleNoteRule` bound to their chat, and the server application route,
 * which every routed brain write of either backend takes, asks it before
 * anything is applied. A copied mail waits for the owner's note card: allowed,
 * that exact write is applied once; with no owner on screen it is refused with
 * the guidance; what never enters a note is refused with no card; an ordinary
 * write is applied as before.
 */
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import { boundaryPlanner } from "../src/brain/application.js";
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { makeFakeBackend } from "./helpers/fake-backend.js";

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
            gap: null,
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
