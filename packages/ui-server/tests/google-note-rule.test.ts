/**
 * The Google note rule (#5126; ruling 7, Nov 30 Q12 and Q15; plan
 * docs/plans/google-workspace.md §10, "Notes"): what a write is checked for
 * (`note-rule.ts`), the content-free record each Google result keeps for its
 * chat (`note-prints.ts`, through the host Gmail tools), and the gate's
 * answers (`note-guard.ts`): a copied mail asks the owner on a card on an
 * interactive turn, and refuses with the guidance where the owner cannot be
 * asked or says no; what never enters a note refuses with no card; a chat
 * with no Google content result writes as before; the record survives a
 * restart.
 *
 * Keyless and offline: the loopback MCP fake and a file-backed SQLite write
 * worker. Odysseus fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { GOOGLE_NOTE_BODY_ALLOW, GOOGLE_PERMISSION_INPUT_SCHEMA, type GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGoogleNoteGuard, type GoogleNoteTurn } from "../src/google/note-guard.js";
import { createGoogleNotePrints } from "../src/google/note-prints.js";
import {
  GOOGLE_NOTE_GUIDANCE, GOOGLE_NOTE_RUN_WORDS, bodyPrints, idPrint, judgeNoteWrite, noteWords, noteWriteTexts, type NoteRecord,
} from "../src/google/note-rule.js";
import { HALL, HALL_REPLY, TRAINING_CONFIRMED, createIthacaMcp, ithacaMail } from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Odysseus's letter to Telemachus, with Penelope's earlier message quoted below it, as Gmail returns a reply. */
const LETTER = [
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the",
  "storehouse behind the palace, and leave the bronze ones for Eumaeus. Mentor will meet you at the harbour with the charts",
  "of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she",
  "will only worry, and her weaving is not done. Nestor keeps an old friendship with our house and will receive you at his",
  "table. Ask him about your father, and listen to every story, even the long ones.",
  "",
  "On Sat, 11 Jul 2026 at 21:40, Penelope wrote:",
  "> The suitors grow bolder every evening and drink the cellar dry. I have told them the shroud must be finished before I",
  "> choose, and each night I undo the day's work by lamplight. I do not know how long the trick will hold, and the maids",
  "> are beginning to talk.",
].join("\n");
const WORDS = noteWords(LETTER);
/** Penelope's quoted paragraph, as she first wrote it: the quoted history counts as mail too. */
const QUOTED = "The suitors grow bolder every evening and drink the cellar dry. I have told them the shroud must be finished before I choose, and each night I undo the day's work by lamplight. I do not know how long the trick will hold, and the maids are beginning to talk.";
const run = (from: number, length: number) => WORDS.slice(from, from + length).join(" ");
const record = (...bodies: string[]): NoteRecord => ({ ids: new Set([idPrint(HALL), idPrint(HALL_REPLY)]), bodies: bodies.map(body => bodyPrints(body)!.windows) });
const SOURCE = `Source: Gmail, Odysseus, 2026-07-12, "The voyage to Pylos", thread ${HALL}, message ${HALL_REPLY}`;

describe("what a write is checked for", () => {
  test("the threshold is the longest verbatim run: one word under it is clean, the threshold itself is a copy", () => {
    expect(GOOGLE_NOTE_RUN_WORDS, "NOTE_THRESHOLD_FIXED").toBe(40);
    expect(WORDS.length, "the letter is longer than the threshold").toBeGreaterThan(100);
    expect(judgeNoteWrite([`Notes from the harbour. ${run(10, 39)}. More later.`], record(LETTER)), "NOTE_RUN_UNDER_THRESHOLD_CLEAN").toEqual({ kind: "clean" });
    expect(judgeNoteWrite([`Notes from the harbour. ${run(10, 40)}. More later.`], record(LETTER)), "NOTE_RUN_AT_THRESHOLD_COPIES").toEqual({ kind: "copy", words: 40 });
    expect(judgeNoteWrite([LETTER], record(LETTER)), "NOTE_WHOLE_BODY_COPIES").toEqual({ kind: "copy", words: WORDS.length });
  });

  test("facts, a summary, short quotes and a source line are the owner's content", () => {
    const note = [
      "# Voyage to Pylos", "",
      "- Ship provisioned; crew at the harbour at first light (2026-07-12).",
      "- Twenty oars from the storehouse; the bronze ones stay for Eumaeus.",
      "- Mentor brings the charts. Nestor will receive Telemachus.", "",
      "Odysseus asks Telemachus to keep the voyage from the suitors and from Penelope, and to ask Nestor about his father.",
      "> \"Ask him about your father, and listen to every story, even the long ones.\"", "",
      SOURCE,
    ].join("\n");
    expect(judgeNoteWrite([note], record(LETTER)), "NOTE_OWNER_CONTENT_CLEAN").toEqual({ kind: "clean" });
  });

  test("a body's quoted history counts: copying the earlier message from the reply is a copy", () => {
    expect(judgeNoteWrite([QUOTED], record(LETTER)), "NOTE_QUOTED_HISTORY_COPIES").toMatchObject({ kind: "copy" });
  });

  test("the obvious re-encodings of a copied paragraph are still a copy", () => {
    const paragraph = LETTER.split("\n\n")[0]!;
    const encodings: Record<string, string> = {
      upper: paragraph.toUpperCase(),
      rewrapped: paragraph.replace(/\n/g, " ").replace(/ /g, "\n"),
      markdown: paragraph.split(". ").map(sentence => `> **${sentence}**`).join("\n> \n"),
      json: JSON.stringify(paragraph).slice(1, -1).replace(/ /g, "\\u0020"),
      html: `<p>${paragraph.replace(/ /g, "&nbsp;").replace(/,/g, "&#44;")}</p>`,
      percent: encodeURIComponent(paragraph),
      invisible: paragraph.replace(/(\w)(\w)/g, "$1\u200b$2"),
      wide: paragraph.replace(/[A-Za-z]/g, letter => String.fromCharCode(letter.charCodeAt(0) + 0xfee0)),
    };
    for (const [name, encoded] of Object.entries(encodings)) {
      expect(judgeNoteWrite([encoded], record(LETTER)), `NOTE_REENCODED_COPIES ${name}`).toMatchObject({ kind: "copy" });
    }
  });

  test("a copy split over one write's fields is still a copy: a multi-edit's edits, a staged change's files, a capture's title and content", () => {
    const thirds = [run(0, 30), run(30, 30), run(60, 30)];
    expect(judgeNoteWrite(noteWriteTexts("MultiEdit", { file_path: "notes/voyage.md", edits: thirds.map(new_string => ({ old_string: "x", new_string })) })!.texts, record(LETTER)),
      "NOTE_SPLIT_MULTI_EDIT_COPIES").toEqual({ kind: "copy", words: 90 });
    expect(judgeNoteWrite(noteWriteTexts("write_file", { operation: "staged", files: thirds.map((content, at) => ({ path: `notes/part-${at}.md`, expectedBaseHash: null, content })) })!.texts,
      record(LETTER)), "NOTE_SPLIT_STAGED_COPIES").toMatchObject({ kind: "copy" });
    expect(judgeNoteWrite(noteWriteTexts("brain_add", { title: run(0, 30), content: run(30, 30) })!.texts, record(LETTER)), "NOTE_SPLIT_CAPTURE_COPIES")
      .toMatchObject({ kind: "copy" });
  });

  test("residuals, as the plan lists them: a word slipped in every 39 words, or the copy split over two writes, is not caught", () => {
    const interleaved = Array.from({ length: Math.ceil(WORDS.length / 39) }, (_, at) => run(at * 39, 39)).join(" wine ");
    expect(judgeNoteWrite([interleaved], record(LETTER)), "NOTE_RESIDUAL_INTERLEAVED").toEqual({ kind: "clean" });
    expect([judgeNoteWrite([run(0, 39)], record(LETTER)), judgeNoteWrite([run(39, 39)], record(LETTER))], "NOTE_RESIDUAL_SPLIT_WRITES")
      .toEqual([{ kind: "clean" }, { kind: "clean" }]);
  });

  test("what never enters a note refuses, with the guidance", () => {
    const refusal = (value: string) => {
      const verdict = judgeNoteWrite([value], record(LETTER));
      return verdict.kind === "refuse" ? verdict.message : verdict.kind;
    };
    const headers = "Received: from mx.ithaca.example\nDKIM-Signature: v=1; a=rsa-sha256\nSubject: The voyage";
    expect(refusal(headers), "NOTE_RAW_HEADERS_REFUSED").toContain("raw message headers");
    expect(refusal("Content-Type: one header line in prose is not a message"), "NOTE_ONE_HEADER_LINE_CLEAN").toBe("clean");
    for (const field of ["labelIds", "historyId", "internalDate", "attachmentId", "attachmentIds", "internal_date"]) {
      expect(refusal(`The mail's ${field} was kept.`), `NOTE_METADATA_REFUSED ${field}`).toContain("Gmail metadata");
    }
    expect(refusal("Filed under Label_12 in Gmail."), "NOTE_LABEL_ID_REFUSED").toContain("Gmail metadata");
    expect(refusal(`See thread ${HALL} for the details.`), "NOTE_ID_OUTSIDE_SOURCE_REFUSED").toContain("outside a source line");
    expect(refusal(`See thread ${HALL.toUpperCase()}.`), "NOTE_ID_ANY_CASE_REFUSED").toContain("outside a source line");
    expect(refusal("The ship's log is 19a0c3d2e4f5aaaa."), "NOTE_OTHER_HEX_CLEAN").toBe("clean");
    expect(refusal(`Plans for the voyage.\n\n${SOURCE}`), "NOTE_ID_IN_SOURCE_LINE_CLEAN").toBe("clean");
    for (const message of [refusal(headers), refusal("labelIds"), refusal(HALL)]) expect(message, "NOTE_REFUSAL_GUIDES").toContain(GOOGLE_NOTE_GUIDANCE);
  });

  test("the source line has one format, at the end, and holds no address", () => {
    const verdict = (line: string, before = "Plans for the voyage.") => judgeNoteWrite([`${before}\n\n${line}`], record(LETTER));
    for (const line of [
      `Source: Gmail, thread ${HALL}`,
      SOURCE,
      `${SOURCE}, https://mail.google.com/mail/u/0/#inbox/FMfcgzQbfLmZpWvB`,
      `Source: Gmail, Penelope, Queen of Ithaca, 2026-07-11, "Re: the shroud, again", thread ${HALL}, message ${HALL}`,
      `${SOURCE}\nSource: Gmail, Penelope, thread ${HALL}, message ${HALL}`,
    ]) expect(verdict(line), `NOTE_SOURCE_VALID ${line}`).toEqual({ kind: "clean" });
    const refused = (line: string, before?: string) => { const value = verdict(line, before); return value.kind === "refuse" ? value.message : value.kind; };
    expect(refused(`Source: Gmail thread ${HALL}`), "NOTE_SOURCE_MALFORMED").toContain("cannot read");
    expect(refused(`source: gmail, thread ${HALL}`), "NOTE_SOURCE_WRONG_CASE").toContain("cannot read");
    expect(refused(`Source: Gmail, penelope@example.com, thread ${HALL}`), "NOTE_SOURCE_SENDER_ADDRESS").toContain("holding an address");
    expect(refused(`Source: Gmail, thread ${HALL}, message ${HALL_REPLY}, https://mail.google.com/mail/u/0/?compose=odysseus%40example.com`), "NOTE_SOURCE_URL_ADDRESS")
      .toContain("holding an address");
    expect(refused(`Source: Gmail, 2026-02-30, thread ${HALL}`), "NOTE_SOURCE_DATE").toContain("not a calendar date");
    expect(refused(`${SOURCE}\nMore notes after the source line.`), "NOTE_SOURCE_PLACEMENT").toContain("not at the end");
  });

  test("the text a write would put into the brain, by tool, on both backends", () => {
    const input = { content: "c", new_string: "n", new_source: "s", command: "echo", append_content: "a", summary: "m", title: "t", file_path: "notes/a.md", path: "notes/b.md" };
    expect(noteWriteTexts("Write", input), "NOTE_TEXT_CLAUDE_WRITE").toEqual({ texts: ["c"], path: "notes/a.md", card: true });
    expect(noteWriteTexts("Edit", input), "NOTE_TEXT_CLAUDE_EDIT").toEqual({ texts: ["n"], path: "notes/a.md", card: true });
    expect(noteWriteTexts("MultiEdit", { file_path: "notes/a.md", edits: [{ new_string: "x" }, { new_string: "y" }] })).toEqual({ texts: ["x", "y"], path: "notes/a.md", card: true });
    expect(noteWriteTexts("NotebookEdit", { notebook_path: "n.ipynb", new_source: "s" })).toEqual({ texts: ["s"], path: "n.ipynb", card: true });
    expect(noteWriteTexts("mcp__brain__brain_add", input), "NOTE_TEXT_CLAUDE_BRAIN_ADD").toEqual({ texts: ["t", "c"], path: null, card: true });
    expect(noteWriteTexts("mcp__brain__brain_update", input)).toEqual({ texts: ["m", "a"], path: "notes/b.md", card: true });
    expect(noteWriteTexts("write_file", input), "NOTE_TEXT_PI_WRITE").toEqual({ texts: ["c"], path: "notes/b.md", card: true });
    expect(noteWriteTexts("edit_file", input), "NOTE_TEXT_PI_EDIT").toEqual({ texts: ["n"], path: "notes/b.md", card: true });
    for (const shell of ["Bash", "bash"]) expect(noteWriteTexts(shell, input), `NOTE_TEXT_SHELL_NO_CARD ${shell}`).toEqual({ texts: ["echo"], path: null, card: false });
    const application = (value: Record<string, unknown>) => noteWriteTexts("mcp__brain-ui__write_file", value);
    expect(application({ operation: "write", path: "notes/c.md", expectedBaseHash: null, content: "w" }), "NOTE_TEXT_APPLICATION_WRITE").toEqual({ texts: ["w"], path: "notes/c.md", card: true });
    expect(application({ operation: "edit", path: "notes/c.md", expectedBaseHash: null, old_string: "o", new_string: "e" })).toEqual({ texts: ["e"], path: "notes/c.md", card: true });
    expect(application({ operation: "staged", files: [{ path: "notes/c.md", expectedBaseHash: null, content: "s1" }, { path: "notes/d.md", expectedBaseHash: null, content: "s2" }] }))
      .toEqual({ texts: ["s1", "s2"], path: null, card: true });
    expect(application({ operation: "add", content: "body", title: "Voyage" })).toEqual({ texts: ["Voyage", "body"], path: null, card: true });
    expect(application({ operation: "update", path: "notes/c.md", expectedBaseHash: null, append_content: "more" })).toEqual({ texts: ["more"], path: "notes/c.md", card: true });
    expect(application({ operation: "archive", path: "notes/c.md", expectedBaseHash: null }), "NOTE_TEXT_ARCHIVE_NOTHING").toBeNull();
    expect(noteWriteTexts("Read", { file_path: "notes/a.md" }), "NOTE_TEXT_READ_NOTHING").toBeNull();
  });
});

function googleHome() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const home = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-note-")));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const temporary = join(home, ".generation.tmp");
  writeFileSync(temporary, "11111111111111111111111111111111\n", { mode: 0o600 });
  renameSync(temporary, join(home, GOOGLE_GENERATION_FILE));
  return home;
}

/** The Gmail tools with the note rule's record on a file-backed write worker, as app.ts builds them. */
function host(options: { path?: string; noted?: "fail" } = {}) {
  const home = googleHome();
  const path = options.path ?? join(home, "ui.db");
  const db = createUiDb(path), writer = openSqliteWriter(db);
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await writer.close(); db.close(); };
  cleanups.push(close);
  const notes = createGoogleNotePrints(db, writer);
  const mail = ithacaMail();
  const thread = mail[`get_thread ${HALL}`]!.data as { messages: { plaintextBody?: string }[] };
  thread.messages[1]!.plaintextBody = LETTER;
  const fake = createIthacaMcp({ [`get_thread ${HALL}`]: { data: thread } });
  cleanups.push(() => { void fake.stop(); });
  const tools = createGoogleToolsHost({ training: TRAINING_CONFIRMED, fetch: fake.fetch, principal: () => "owner", untrusted: async () => {},
    credential: { status: async () => ({ state: "available", reason: null, detail: null, home: { path: home, check: "ok" }, token: { present: true, opens: true },
      account: { email: "odysseus@example.com", subject: null }, scopes: [], connectedAt: "2026-07-12T09:00:00Z", revoked: false }),
    accessToken: async () => "loom", onInvalidToken: async () => true } as never,
    noted: async (turn, prints) => {
      if (options.noted === "fail") throw new Error("the loom ledger is full");
      await notes.record(turn.sessionId()!, prints, Date.parse("2026-07-12T09:05:00Z"));
    } });
  const turn = (session: string): GoogleToolsTurn => ({ turnId: `turn-${session}`, principalId: "odysseus", sessionId: () => session, posture: "interactive",
    policy: () => resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] }), routing: async () => null, tainted: () => false });
  const call = (session: string, tool: string, input: unknown) => tools.call(turn(session), { tool, input } as GoogleToolCall);
  return { db, path, notes, call, close };
}

/** Every column of every table that holds `needle`. */
function holding(db: Database, needle: string): string[] {
  const hits: string[] = [];
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    for (const { name: column } of db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]) {
      const row = db.query(`SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0`).get(needle) as { n: number };
      if (row.n) hits.push(`${name}.${column}`);
    }
  }
  return hits;
}

describe("the record each Google result keeps for its chat", () => {
  test("a content read keeps its ids' and body's hashes and marks the chat; a structured search keeps ids only; no text is kept", async () => {
    const h = host();
    expect(await h.call("voyage", "brain_google_gmail_search", { query: "from:penelope", view: "structured" }), "NOTE_STRUCTURED_RESULT").toMatchObject({ ok: true });
    expect(await h.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" }), "NOTE_CONTENT_RESULT").toMatchObject({ ok: true });
    const kinds = (session: string) => h.db.query("SELECT kind, COUNT(*) AS n FROM google_note_prints WHERE session_id = ? GROUP BY kind ORDER BY kind").all(session);
    expect(kinds("voyage"), "NOTE_STRUCTURED_KEEPS_IDS_ONLY").toEqual([{ kind: "id", n: 2 }]);
    expect(kinds("ogygia"), "NOTE_CONTENT_KEEPS_MARK_IDS_AND_BODY").toEqual([{ kind: "body", n: 1 }, { kind: "content", n: 1 }, { kind: "id", n: 2 }]);
    expect(h.notes.active("voyage"), "NOTE_STRUCTURED_CHAT_NOT_CHECKED").toBe(false);
    expect(h.notes.active("ogygia"), "NOTE_CONTENT_CHAT_CHECKED").toBe(true);
    for (const needle of [HALL, "provisioned", "Telemachus", WORDS.slice(0, 5).join(" ")]) expect(holding(h.db, needle), `NOTE_RECORD_CONTENT_FREE ${needle}`).toEqual([]);
  });

  test("a result whose record cannot be kept is withheld", async () => {
    const h = host({ noted: "fail" });
    expect(await h.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" }), "NOTE_UNRECORDED_RESULT_WITHHELD")
      .toEqual({ ok: false, tool: "brain_google_gmail_read", error: { code: "recording_unavailable", reason: "note_record_unavailable", message: expect.any(String) } });
  });

  test("the record survives a restart: a reopened database still asks before a copied mail is written", async () => {
    const first = host();
    await first.call("ogygia", "brain_google_gmail_read", { target: "thread", id: HALL, view: "content" });
    await first.close();
    const db = createUiDb(first.path), writer = openSqliteWriter(db);
    cleanups.push(async () => { await writer.close(); db.close(); });
    const cards: PermissionRequest[] = [];
    const guard = createGoogleNoteGuard({ store: createGoogleNotePrints(db, writer), principal: () => "owner" });
    const answer = await guard.check(noteTurn("ogygia", { decide: async request => { cards.push(request); return { behavior: "deny", message: "no", userDenied: true }; } }),
      { toolUseId: "toolu_raft", toolName: "Write", input: { file_path: "notes/voyage.md", content: LETTER } });
    expect(cards, "NOTE_RULE_SURVIVES_RESTART").toHaveLength(1);
    expect(answer ?? "", "NOTE_DENIED_AFTER_RESTART").toContain("The owner chose not to write it.");
  });
});

/** A turn of the owner's in `session`, with the owner on screen unless told otherwise. */
function noteTurn(session: string | null, options: { decide?: (request: PermissionRequest) => Promise<PermissionDecision>; posture?: "interactive" | "voice";
  connected?: string[]; current?: boolean; noSurface?: boolean } = {}): GoogleNoteTurn {
  return { principalId: "odysseus", sessionId: () => session, posture: options.posture ?? "interactive", isCurrent: () => options.current ?? true,
    connectedPrincipals: () => options.connected ?? ["odysseus"], ...(options.noSurface ? {} : { requestPermission: options.decide ?? (async () => ({ behavior: "deny", message: "no" })) }) };
}

describe("the gate on a write", () => {
  const ALLOW: PermissionDecision = { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW } };
  function gate(store: Partial<{ active(chat: string): boolean; load(chat: string): NoteRecord }> = {}) {
    const reads: string[] = [];
    const guard = createGoogleNoteGuard({ principal: id => id === "odysseus" ? "owner" : "not_owner", store: {
      active: store.active ?? (chat => { reads.push(`active ${chat}`); return chat === "ogygia"; }),
      load: store.load ?? (chat => { reads.push(`load ${chat}`); return record(LETTER); }) } });
    return { guard, reads };
  }
  const writes = {
    claude: { toolName: "Write", input: { file_path: "notes/voyage.md", content: `# Voyage\n\n${LETTER}` } },
    pi: { toolName: "write_file", input: { path: "notes/voyage.md", content: `# Voyage\n\n${LETTER}` } },
    application: { toolName: "write_file", input: { operation: "write", path: "notes/voyage.md", expectedBaseHash: null, content: `# Voyage\n\n${LETTER}` } },
  };

  test("a copied mail raises the owner's note card, on both backends and the application route; allowed, that write goes on, and the next asks again", async () => {
    for (const [backend, write] of Object.entries(writes)) {
      const { guard } = gate();
      const cards: PermissionRequest[] = [];
      const turn = noteTurn("ogygia", { decide: async request => { cards.push(request); return ALLOW; } });
      expect(await guard.check(turn, { toolUseId: "toolu_raft", ...write }), `NOTE_ALLOWED_WRITES ${backend}`).toBeNull();
      expect(cards, `NOTE_CARD_RAISED ${backend}`).toHaveLength(1);
      expect(cards[0], `NOTE_CARD_PAYLOAD ${backend}`).toMatchObject({ kind: "google", sourceToolUseId: "toolu_raft", toolName: write.toolName,
        input: { request: "note_body", path: "notes/voyage.md", words: WORDS.length } });
      expect(cards[0]!.toolUseId, "NOTE_CARD_OWN_ID").toMatch(/^google-note-/);
      expect(GOOGLE_PERMISSION_INPUT_SCHEMA.safeParse(cards[0]!.input).success, "NOTE_CARD_IS_A_GOOGLE_PAYLOAD").toBe(true);
      expect(JSON.stringify(cards[0]!.input).includes("Telemachus"), "NOTE_CARD_CARRIES_NO_MAIL_TEXT").toBe(false);
      expect(await guard.check(turn, { toolUseId: "toolu_raft_2", ...write }), "NOTE_ALLOW_IS_ONCE").toBeNull();
      expect(cards, `NOTE_LATER_WRITE_ASKS_AGAIN ${backend}`).toHaveLength(2);
    }
  });

  test("denied, unanswered or answered with anything but the card's one value, nothing is written and the guidance is returned", async () => {
    const { guard } = gate();
    const answers: [string, PermissionDecision, string][] = [
      ["declined", { behavior: "deny", message: "Denied by user", userDenied: true }, "The owner chose not to write it."],
      ["withdrawn", { behavior: "deny", message: "Turn ended" }, "the card closed without an answer"],
      ["for the session", { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW }, forSession: true }, "the card closed without an answer"],
      ["always", { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW }, always: true }, "the card closed without an answer"],
      ["a bare allow", { behavior: "allow" }, "the card closed without an answer"],
    ];
    for (const [name, decision, words] of answers) {
      const answer = await guard.check(noteTurn("ogygia", { decide: async () => decision }), { toolUseId: "toolu_raft", ...writes.claude });
      expect(answer ?? "", `NOTE_NOT_ALLOWED ${name}`).toContain(words);
      expect(answer ?? "", `NOTE_NOT_ALLOWED_GUIDES ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(answer ?? "", `NOTE_NOT_ALLOWED_NOTHING_WRITTEN ${name}`).toContain("Nothing was written.");
    }
  });

  test("voice never grants, and no card is raised where no owner can see it: voice, no surface, no owner on screen, a lapsed turn, a shell command", async () => {
    const { guard } = gate();
    const cases: [string, GoogleNoteTurn, { toolName: string; input: unknown }, string][] = [
      ["voice", noteTurn("ogygia", { posture: "voice" }), writes.claude, "voice cannot"],
      ["no surface", noteTurn("ogygia", { noSurface: true }), writes.pi, "no screen of theirs"],
      ["owner not on screen", noteTurn("ogygia", { connected: ["telemachus"] }), writes.claude, "no screen of theirs"],
      ["lapsed", noteTurn("ogygia", { current: false }), writes.pi, "no screen of theirs"],
      ["claude shell", noteTurn("ogygia"), { toolName: "Bash", input: { command: `cat > notes/voyage.md <<'EOF'\n${LETTER}\nEOF` } }, "A shell command cannot carry a whole mail"],
      ["pi shell", noteTurn("ogygia"), { toolName: "bash", input: { command: `printf '%s' "${LETTER}" > notes/voyage.md` } }, "A shell command cannot carry a whole mail"],
    ];
    for (const [name, turn, write, words] of cases) {
      const cards: PermissionRequest[] = [];
      const asked = { ...turn, ...(turn.requestPermission ? { requestPermission: async (request: PermissionRequest) => { cards.push(request); return ALLOW; } } : {}) };
      const answer = await guard.check(asked, { toolUseId: "toolu_raft", ...write });
      expect(answer ?? "", `NOTE_UNATTENDED_REFUSED ${name}`).toContain(words);
      expect(answer ?? "", `NOTE_UNATTENDED_GUIDES ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(cards, `NOTE_NO_CARD ${name}`).toHaveLength(0);
    }
  });

  test("raw headers or a Gmail id outside the source line refuse with no card, whatever the owner would answer", async () => {
    const { guard } = gate();
    for (const [name, content] of [["headers", "MIME-Version: 1.0\nContent-Type: text/plain\n\nThe ship is ready."], ["id", `Thread ${HALL} has the details.`],
      ["metadata", "historyId 7741"]] as const) {
      const cards: PermissionRequest[] = [];
      const answer = await guard.check(noteTurn("ogygia", { decide: async request => { cards.push(request); return ALLOW; } }),
        { toolUseId: "toolu_raft", toolName: "Write", input: { file_path: "notes/voyage.md", content } });
      expect(answer ?? "", `NOTE_NEVER_REFUSED ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(cards, `NOTE_NEVER_NO_CARD ${name}`).toHaveLength(0);
    }
  });

  test("a chat with no Google content result writes as before: one lookup, nothing read, no card", async () => {
    const { guard, reads } = gate();
    const cards: PermissionRequest[] = [];
    const turn = (session: string | null) => noteTurn(session, { decide: async request => { cards.push(request); return ALLOW; } });
    expect(await guard.check(turn("ithaca"), { toolUseId: "toolu_raft", ...writes.claude }), "NOTE_NO_CONTENT_CHAT_WRITES").toBeNull();
    expect(await guard.check(turn("ithaca"), { toolUseId: "toolu_raft", toolName: "Write", input: { file_path: "a.md", content: `Thread ${HALL}. labelIds.` } }), "NOTE_NO_CONTENT_CHAT_UNCHECKED").toBeNull();
    expect(await guard.check(turn(null), { toolUseId: "toolu_raft", ...writes.claude }), "NOTE_NO_CHAT_WRITES").toBeNull();
    expect(await guard.check(turn("ogygia"), { toolUseId: "toolu_raft", toolName: "Read", input: { file_path: "notes/voyage.md" } }), "NOTE_NOT_A_WRITE").toBeNull();
    expect(reads, "NOTE_ONLY_AN_INDEXED_MISS").toEqual(["active ithaca", "active ithaca"]);
    expect(cards, "NOTE_NO_CONTENT_NO_CARD").toHaveLength(0);
  });

  test("a record that cannot be read refuses that write, and the next reads it again", async () => {
    let fail = true;
    const { guard } = gate({ load: () => { if (fail) throw new Error("disk"); return record(LETTER); } });
    expect(await guard.check(noteTurn("ogygia"), { toolUseId: "toolu_raft", toolName: "Write", input: { file_path: "a.md", content: "The ship is ready." } }) ?? "", "NOTE_UNREADABLE_REFUSED")
      .toContain("could not read this chat's record");
    fail = false;
    expect(await guard.check(noteTurn("ogygia"), { toolUseId: "toolu_raft", toolName: "Write", input: { file_path: "a.md", content: "The ship is ready." } }), "NOTE_UNREADABLE_RECOVERS").toBeNull();
  });
});

describe("indexed miss", () => {
  test("the activity lookup is answered from the primary key", () => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    const plan = (db.query("EXPLAIN QUERY PLAN SELECT 1 AS hit FROM google_note_prints WHERE session_id = ? AND kind = 'content' LIMIT 1").all("ithaca") as { detail: string }[])
      .map(row => row.detail).join(" ");
    expect(plan, "NOTE_ACTIVE_LOOKUP_INDEXED").toMatch(/SEARCH google_note_prints USING PRIMARY KEY \(session_id=\? AND kind=\?\)/);
  });
});
