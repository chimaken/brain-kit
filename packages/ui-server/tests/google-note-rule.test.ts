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
 * The review of the first round (F1–F7) added: every field a write persists
 * is checked, joined as one write; list syntax and every HTML character
 * reference normalise away; a chat whose record is missing or malformed has
 * unknown coverage, never "no mail"; only a delivered result keeps its
 * record; the card shows the exact write; consent binds to the exact input;
 * metadata refuses only as a field.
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
import {
  GOOGLE_NOTE_BODY_ALLOW,
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_NOTE_LIMITS,
  GOOGLE_PERMISSION_INPUT_SCHEMA,
  type GoogleToolCall,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGoogleNoteGuard, type GoogleNoteTurn } from "../src/google/note-guard.js";
import * as notePrints from "../src/google/note-prints.js";

const { createGoogleNotePrints } = notePrints;
import {
  GOOGLE_NOTE_GUIDANCE,
  GOOGLE_NOTE_RUN_WORDS,
  bodyPrints,
  idPrint,
  judgeNoteWrite,
  noteWords,
  noteWriteTexts,
  type NoteRecord,
} from "../src/google/note-rule.js";
import {
  HALL,
  HALL_REPLY,
  SWINE,
  createIthacaMcp,
  ithacaMail,
} from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
const QUOTED =
  "The suitors grow bolder every evening and drink the cellar dry. I have told them the shroud must be finished before I choose, and each night I undo the day's work by lamplight. I do not know how long the trick will hold, and the maids are beginning to talk.";
/** Odysseus's first paragraph, on one line. */
const PARAGRAPH = LETTER.split("\n\n")[0]!.replace(/\n/g, " ");
const run = (from: number, length: number) => WORDS.slice(from, from + length).join(" ");
const record = (...bodies: string[]): NoteRecord => ({
  ids: new Set([idPrint(HALL), idPrint(HALL_REPLY)]),
  bodies: bodies.map((body) => bodyPrints(body)!.windows),
});
const SOURCE = `Source: Gmail, Odysseus, 2026-07-12, "The voyage to Pylos", thread ${HALL}, message ${HALL_REPLY}`;
/** Fifty ordinary words of the owner's own, about the voyage, repeating no mail. */
const OWN_WORDS = Array.from(
  { length: 5 },
  (_, at) =>
    `Day ${at + 1} of planning: the raft needs pitch, the sail needs mending, the water jars need filling, and the crew needs rest.`,
).join(" ");

describe("what a write is checked for", () => {
  test("the threshold is the longest verbatim run: one word under it is clean, the threshold itself is a copy", () => {
    expect(GOOGLE_NOTE_RUN_WORDS, "NOTE_THRESHOLD_FIXED").toBe(40);
    expect(WORDS.length, "the letter is longer than the threshold").toBeGreaterThan(100);
    expect(
      judgeNoteWrite([`Notes from the harbour. ${run(10, 39)}. More later.`], record(LETTER)),
      "NOTE_RUN_UNDER_THRESHOLD_CLEAN",
    ).toEqual({ kind: "clean" });
    expect(
      judgeNoteWrite([`Notes from the harbour. ${run(10, 40)}. More later.`], record(LETTER)),
      "NOTE_RUN_AT_THRESHOLD_COPIES",
    ).toEqual({ kind: "copy", words: 40 });
    expect(judgeNoteWrite([LETTER], record(LETTER)), "NOTE_WHOLE_BODY_COPIES").toEqual({
      kind: "copy",
      words: WORDS.length,
    });
  });

  test("facts, a summary, short quotes and a source line are the owner's content", () => {
    const note = [
      "# Voyage to Pylos",
      "",
      "- Ship provisioned; crew at the harbour at first light (2026-07-12).",
      "- Twenty oars from the storehouse; the bronze ones stay for Eumaeus.",
      "- Mentor brings the charts. Nestor will receive Telemachus.",
      "",
      "Odysseus asks Telemachus to keep the voyage from the suitors and from Penelope, and to ask Nestor about his father.",
      '> "Ask him about your father, and listen to every story, even the long ones."',
      "",
      SOURCE,
    ].join("\n");
    expect(judgeNoteWrite([note], record(LETTER)), "NOTE_OWNER_CONTENT_CLEAN").toEqual({
      kind: "clean",
    });
  });

  test("a body's quoted history counts: copying the earlier message from the reply is a copy", () => {
    expect(judgeNoteWrite([QUOTED], record(LETTER)), "NOTE_QUOTED_HISTORY_COPIES").toMatchObject({
      kind: "copy",
    });
  });

  test("the obvious re-encodings of a copied paragraph are still a copy", () => {
    const paragraph = LETTER.split("\n\n")[0]!;
    const encodings: Record<string, string> = {
      upper: paragraph.toUpperCase(),
      rewrapped: paragraph.replace(/\n/g, " ").replace(/ /g, "\n"),
      markdown: paragraph
        .split(". ")
        .map((sentence) => `> **${sentence}**`)
        .join("\n> \n"),
      json: JSON.stringify(paragraph).slice(1, -1).replace(/ /g, "\\u0020"),
      html: `<p>${paragraph.replace(/ /g, "&nbsp;").replace(/,/g, "&#44;")}</p>`,
      percent: encodeURIComponent(paragraph),
      invisible: paragraph.replace(/(\w)(\w)/g, "$1\u200b$2"),
      wide: paragraph.replace(/[A-Za-z]/g, (letter) =>
        String.fromCharCode(letter.charCodeAt(0) + 0xfee0),
      ),
    };
    for (const [name, encoded] of Object.entries(encodings)) {
      expect(
        judgeNoteWrite([encoded], record(LETTER)),
        `NOTE_REENCODED_COPIES ${name}`,
      ).toMatchObject({ kind: "copy" });
    }
  });

  test("list syntax normalises away: a copy rewritten as a numbered, lettered, nested or task list is still a copy (review F3)", () => {
    const sentences = PARAGRAPH.split(/(?<=[.;])\s+/);
    expect(sentences.length, "the paragraph has several sentences").toBeGreaterThan(4);
    const roman = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];
    const lists: Record<string, string> = {
      numbered: sentences.map((sentence, at) => `${at + 1}. ${sentence}`).join("\n"),
      "numbered with a parenthesis": sentences
        .map((sentence, at) => `${at + 1}) ${sentence}`)
        .join("\n"),
      "numbered inline": sentences.map((sentence, at) => `${at + 1}. ${sentence}`).join(" "),
      lettered: sentences
        .map((sentence, at) => `${String.fromCharCode(97 + at)}) ${sentence}`)
        .join("\n"),
      "capital letters": sentences
        .map((sentence, at) => `${String.fromCharCode(65 + at)}. ${sentence}`)
        .join("\n"),
      roman: sentences.map((sentence, at) => `${roman[at]}. ${sentence}`).join("\n"),
      bracketed: sentences.map((sentence, at) => `(${at + 1}) ${sentence}`).join("\n"),
      nested: sentences
        .map(
          (sentence, at) =>
            `${"  ".repeat(at % 3)}- ${Math.floor(at / 2) + 1}.${(at % 2) + 1}. ${sentence}`,
        )
        .join("\n"),
      tasks: sentences.map((sentence, at) => `- [${at % 2 ? "x" : " "}] ${sentence}`).join("\n"),
      "quoted list": sentences.map((sentence, at) => `> ${at + 1}. ${sentence}`).join("\n"),
    };
    for (const [name, list] of Object.entries(lists)) {
      expect(judgeNoteWrite([list], record(LETTER)), `NOTE_LIST_NORMALISED ${name}`).toMatchObject({
        kind: "copy",
      });
    }
    // A body that is itself a numbered list matches its prose copy too: both sides normalise alike.
    expect(
      judgeNoteWrite([PARAGRAPH], record(lists.numbered!)),
      "NOTE_LIST_BODY_MATCHES_PROSE",
    ).toMatchObject({ kind: "copy" });
  });

  test("every HTML character reference decodes: named, decimal and hex, the space variants, an unclosed one and a doubly encoded one (review F3)", () => {
    const encodings: Record<string, string> = {
      ensp: PARAGRAPH.replace(/ /g, "&ensp;"),
      emsp: PARAGRAPH.replace(/ /g, "&emsp;"),
      thinsp: PARAGRAPH.replace(/ /g, "&thinsp;"),
      nbsp: PARAGRAPH.replace(/ /g, "&nbsp;"),
      // Semicolons first, so no reference this inserts is itself encoded again.
      "named punctuation": PARAGRAPH.replace(/;/g, "&semi;")
        .replace(/,/g, "&comma;")
        .replace(/\./g, "&period;")
        .replace(/ /g, "&#32;"),
      "named letters": PARAGRAPH.replace(/e/g, "&#x65;")
        .replace(/a/g, "&#97;")
        .replace(/ /g, "&ThinSpace;"),
      decimal: [...PARAGRAPH].map((character) => `&#${character.codePointAt(0)};`).join(""),
      hex: [...PARAGRAPH]
        .map((character) => `&#x${character.codePointAt(0)!.toString(16)};`)
        .join(""),
      unclosed: PARAGRAPH.replace(/ /g, "&nbsp"),
      "doubly encoded": PARAGRAPH.replace(/ /g, "&amp;ensp;"),
    };
    for (const [name, encoded] of Object.entries(encodings)) {
      expect(
        judgeNoteWrite([encoded], record(LETTER)),
        `NOTE_ENTITY_NORMALISED ${name}`,
      ).toMatchObject({ kind: "copy" });
    }
  });

  test("a copy split over one write's fields is still a copy: a multi-edit's edits, a staged change's files, a capture's title and content", () => {
    const thirds = [run(0, 30), run(30, 30), run(60, 30)];
    expect(
      judgeNoteWrite(
        noteWriteTexts("MultiEdit", {
          file_path: "notes/voyage.md",
          edits: thirds.map((new_string) => ({ old_string: "x", new_string })),
        })!.texts,
        record(LETTER),
      ),
      "NOTE_SPLIT_MULTI_EDIT_COPIES",
    ).toEqual({ kind: "copy", words: 90 });
    expect(
      judgeNoteWrite(
        noteWriteTexts("write_file", {
          operation: "staged",
          files: thirds.map((content, at) => ({
            path: `notes/part-${at}.md`,
            expectedBaseHash: null,
            content,
          })),
        })!.texts,
        record(LETTER),
      ),
      "NOTE_SPLIT_STAGED_COPIES",
    ).toMatchObject({ kind: "copy" });
    expect(
      judgeNoteWrite(
        noteWriteTexts("brain_add", { title: run(0, 30), content: run(30, 30) })!.texts,
        record(LETTER),
      ),
      "NOTE_SPLIT_CAPTURE_COPIES",
    ).toMatchObject({ kind: "copy" });
  });

  test("residuals, as the plan lists them: a word slipped in every 39 words, or the copy split over two writes, is not caught", () => {
    const interleaved = Array.from({ length: Math.ceil(WORDS.length / 39) }, (_, at) =>
      run(at * 39, 39),
    ).join(" wine ");
    expect(judgeNoteWrite([interleaved], record(LETTER)), "NOTE_RESIDUAL_INTERLEAVED").toEqual({
      kind: "clean",
    });
    expect(
      [judgeNoteWrite([run(0, 39)], record(LETTER)), judgeNoteWrite([run(39, 39)], record(LETTER))],
      "NOTE_RESIDUAL_SPLIT_WRITES",
    ).toEqual([{ kind: "clean" }, { kind: "clean" }]);
  });

  test("what never enters a note refuses, with the guidance", () => {
    const refusal = (value: string) => {
      const verdict = judgeNoteWrite([value], record(LETTER));
      return verdict.kind === "refuse" ? verdict.message : verdict.kind;
    };
    const headers =
      "Received: from mx.ithaca.example\nDKIM-Signature: v=1; a=rsa-sha256\nSubject: The voyage";
    expect(refusal(headers), "NOTE_RAW_HEADERS_REFUSED").toContain("raw message headers");
    expect(
      refusal("Content-Type: one header line in prose is not a message"),
      "NOTE_ONE_HEADER_LINE_CLEAN",
    ).toBe("clean");
    expect(refusal("Filed under Label_12 in Gmail."), "NOTE_LABEL_ID_REFUSED").toContain(
      "Gmail metadata",
    );
    expect(
      refusal(`See thread ${HALL} for the details.`),
      "NOTE_ID_OUTSIDE_SOURCE_REFUSED",
    ).toContain("outside a source line");
    expect(refusal(`See thread ${HALL.toUpperCase()}.`), "NOTE_ID_ANY_CASE_REFUSED").toContain(
      "outside a source line",
    );
    expect(refusal("The ship's log is 19a0c3d2e4f5aaaa."), "NOTE_OTHER_HEX_CLEAN").toBe("clean");
    expect(refusal(`Plans for the voyage.\n\n${SOURCE}`), "NOTE_ID_IN_SOURCE_LINE_CLEAN").toBe(
      "clean",
    );
    for (const message of [refusal(headers), refusal("labelIds: [INBOX]"), refusal(HALL)])
      expect(message, "NOTE_REFUSAL_GUIDES").toContain(GOOGLE_NOTE_GUIDANCE);
  });

  test("Gmail metadata refuses where it appears as a field, and never in prose that names it (review F7)", () => {
    const verdict = (value: string) => {
      const answer = judgeNoteWrite([value], record(LETTER));
      return answer.kind === "refuse" ? answer.message : answer.kind;
    };
    for (const prose of [
      "The API documentation explains how historyId works.",
      "Gmail keeps labelIds on every message; the owner never sees them.",
      "Why does internalDate differ from the Date header? Nobody aboard knows.",
      "attachmentIds and attachment_id are what Gmail calls its file handles.",
      "Notes on label_ids, history_id and internal_date: none of them go in a note.",
    ])
      expect(verdict(prose), `NOTE_METADATA_PROSE_CLEAN ${prose}`).toBe("clean");
    for (const field of [
      "historyId: 7741",
      "labelIds: [INBOX, UNREAD]",
      "  - internalDate: 1783846800000",
      "> attachmentId: ANGjdJ8",
      "label_ids = INBOX",
      "Notes\nHistoryId: 7741",
      '{"attachmentIds": ["ANGjdJ8"]}',
      '{ historyId: 7741, snippet: "the ship" }',
      "'internal_date': 1783846800000",
    ])
      expect(verdict(field), `NOTE_METADATA_FIELD_REFUSED ${field}`).toContain("Gmail metadata");
  });

  test("the source line has one format, at the end, and holds no address", () => {
    const verdict = (line: string, before = "Plans for the voyage.") =>
      judgeNoteWrite([`${before}\n\n${line}`], record(LETTER));
    for (const line of [
      `Source: Gmail, thread ${HALL}`,
      SOURCE,
      `${SOURCE}, https://mail.google.com/mail/u/0/#inbox/FMfcgzQbfLmZpWvB`,
      `Source: Gmail, Penelope, Queen of Ithaca, 2026-07-11, "Re: the shroud, again", thread ${HALL}, message ${HALL}`,
      `${SOURCE}\nSource: Gmail, Penelope, thread ${HALL}, message ${HALL}`,
    ])
      expect(verdict(line), `NOTE_SOURCE_VALID ${line}`).toEqual({ kind: "clean" });
    const refused = (line: string, before?: string) => {
      const value = verdict(line, before);
      return value.kind === "refuse" ? value.message : value.kind;
    };
    expect(refused(`Source: Gmail thread ${HALL}`), "NOTE_SOURCE_MALFORMED").toContain(
      "cannot read",
    );
    expect(refused(`source: gmail, thread ${HALL}`), "NOTE_SOURCE_WRONG_CASE").toContain(
      "cannot read",
    );
    expect(
      refused(`Source: Gmail, penelope@example.com, thread ${HALL}`),
      "NOTE_SOURCE_SENDER_ADDRESS",
    ).toContain("holding an address");
    expect(
      refused(
        `Source: Gmail, thread ${HALL}, message ${HALL_REPLY}, https://mail.google.com/mail/u/0/?compose=odysseus%40example.com`,
      ),
      "NOTE_SOURCE_URL_ADDRESS",
    ).toContain("holding an address");
    expect(refused(`Source: Gmail, 2026-02-30, thread ${HALL}`), "NOTE_SOURCE_DATE").toContain(
      "not a calendar date",
    );
    expect(
      refused(`${SOURCE}\nMore notes after the source line.`),
      "NOTE_SOURCE_PLACEMENT",
    ).toContain("not at the end");
  });

  test("the text a write would put into the brain, by tool, on both backends: every field it persists, the path first", () => {
    const input = {
      content: "c",
      new_string: "n",
      new_source: "s",
      command: "echo",
      append_content: "a",
      summary: "m",
      title: "t",
      file_path: "notes/a.md",
      path: "notes/b.md",
    };
    const part = (field: string, text: string) => ({ field, text });
    expect(noteWriteTexts("Write", input), "NOTE_TEXT_CLAUDE_WRITE").toEqual({
      texts: ["notes/a.md", "c"],
      parts: [part("content", "c")],
      path: "notes/a.md",
      card: true,
    });
    expect(noteWriteTexts("Edit", input), "NOTE_TEXT_CLAUDE_EDIT").toEqual({
      texts: ["notes/a.md", "n"],
      parts: [part("new_string", "n")],
      path: "notes/a.md",
      card: true,
    });
    expect(
      noteWriteTexts("MultiEdit", {
        file_path: "notes/a.md",
        edits: [{ new_string: "x" }, { new_string: "y" }],
      }),
      "NOTE_TEXT_CLAUDE_MULTI_EDIT",
    ).toEqual({
      texts: ["notes/a.md", "x", "y"],
      parts: [part("edits[0].new_string", "x"), part("edits[1].new_string", "y")],
      path: "notes/a.md",
      card: true,
    });
    expect(noteWriteTexts("NotebookEdit", { notebook_path: "n.ipynb", new_source: "s" })).toEqual({
      texts: ["n.ipynb", "s"],
      parts: [part("new_source", "s")],
      path: "n.ipynb",
      card: true,
    });
    // A brain write's fields in the order they are checked and shown: frontmatter, its free text (title, summary) last, then the body.
    expect(
      noteWriteTexts("mcp__brain__brain_add", {
        content: "c",
        title: "t",
        type: "voyage",
        tags: "sea, ships",
      }),
      "NOTE_TEXT_CLAUDE_BRAIN_ADD",
    ).toEqual({
      texts: ["voyage", "sea, ships", "t", "c"],
      parts: [
        part("type", "voyage"),
        part("tags", "sea, ships"),
        part("title", "t"),
        part("content", "c"),
      ],
      path: null,
      card: true,
    });
    expect(
      noteWriteTexts("mcp__brain__brain_update", {
        path: "notes/b.md",
        append_content: "a",
        summary: "m",
        status: "active",
        tags: "sea",
        deadline: "2026-07-20",
        next_review: "2026-08-01",
      }),
      "NOTE_TEXT_CLAUDE_BRAIN_UPDATE",
    ).toEqual({
      texts: ["notes/b.md", "active", "sea", "2026-07-20", "2026-08-01", "m", "a"],
      parts: [
        part("status", "active"),
        part("tags", "sea"),
        part("deadline", "2026-07-20"),
        part("next_review", "2026-08-01"),
        part("summary", "m"),
        part("append_content", "a"),
      ],
      path: "notes/b.md",
      card: true,
    });
    expect(
      noteWriteTexts("mcp__brain__brain_archive", { path: "notes/b.md" }),
      "NOTE_TEXT_ARCHIVE_TOOL_NOTHING",
    ).toBeNull();
    expect(noteWriteTexts("write_file", input), "NOTE_TEXT_PI_WRITE").toEqual({
      texts: ["notes/b.md", "c"],
      parts: [part("content", "c")],
      path: "notes/b.md",
      card: true,
    });
    expect(noteWriteTexts("edit_file", input), "NOTE_TEXT_PI_EDIT").toEqual({
      texts: ["notes/b.md", "n"],
      parts: [part("new_string", "n")],
      path: "notes/b.md",
      card: true,
    });
    for (const shell of ["Bash", "bash"]) {
      expect(noteWriteTexts(shell, input), `NOTE_TEXT_SHELL_NO_CARD ${shell}`).toEqual({
        texts: ["echo"],
        parts: [part("command", "echo")],
        path: null,
        card: false,
      });
    }
    const application = (value: Record<string, unknown>) =>
      noteWriteTexts("mcp__brain-ui__write_file", value);
    expect(
      application({ operation: "write", path: "notes/c.md", expectedBaseHash: null, content: "w" }),
      "NOTE_TEXT_APPLICATION_WRITE",
    ).toEqual({
      texts: ["notes/c.md", "w"],
      parts: [part("content", "w")],
      path: "notes/c.md",
      card: true,
    });
    expect(
      application({
        operation: "edit",
        path: "notes/c.md",
        expectedBaseHash: null,
        old_string: "o",
        new_string: "e",
      }),
      "NOTE_TEXT_APPLICATION_EDIT_NEW_TEXT_ONLY",
    ).toEqual({
      texts: ["notes/c.md", "e"],
      parts: [part("new_string", "e")],
      path: "notes/c.md",
      card: true,
    });
    expect(
      application({
        operation: "staged",
        files: [
          { path: "notes/c.md", expectedBaseHash: null, content: "s1" },
          { path: "notes/d.md", expectedBaseHash: null, content: "s2" },
        ],
      }),
      // The files' paths are checked first, so no path sits between two parts of a copy; the card shows each file's path and content in turn.
      "NOTE_TEXT_APPLICATION_STAGED",
    ).toEqual({
      texts: ["notes/c.md", "notes/d.md", "s1", "s2"],
      parts: [
        part("files[0].path", "notes/c.md"),
        part("files[0].content", "s1"),
        part("files[1].path", "notes/d.md"),
        part("files[1].content", "s2"),
      ],
      path: null,
      card: true,
    });
    expect(
      application({
        operation: "add",
        content: "body",
        title: "Voyage",
        tags: ["sea", "ships"],
        target: "notes/e.md",
      }),
      "NOTE_TEXT_APPLICATION_ADD",
    ).toEqual({
      texts: ["notes/e.md", "sea\nships", "Voyage", "body"],
      parts: [part("tags", "sea\nships"), part("title", "Voyage"), part("content", "body")],
      path: "notes/e.md",
      card: true,
    });
    expect(
      application({
        operation: "update",
        path: "notes/c.md",
        expectedBaseHash: null,
        append_content: "more",
      }),
      "NOTE_TEXT_APPLICATION_UPDATE",
    ).toEqual({
      texts: ["notes/c.md", "more"],
      parts: [part("append_content", "more")],
      path: "notes/c.md",
      card: true,
    });
    expect(
      application({ operation: "archive", path: "notes/c.md", expectedBaseHash: null }),
      "NOTE_TEXT_ARCHIVE_NOTHING",
    ).toBeNull();
    expect(
      noteWriteTexts("Read", { file_path: "notes/a.md" }),
      "NOTE_TEXT_READ_NOTHING",
    ).toBeNull();
  });
});

describe("every field a write persists is checked, joined as one write (review F1)", () => {
  const COPY = run(0, 60);
  const verdict = (toolName: string, input: Record<string, unknown>) =>
    judgeNoteWrite(noteWriteTexts(toolName, input)!.texts, record(LETTER));
  const cases: [label: string, toolName: string, input: Record<string, unknown>][] = [
    [
      "add.title",
      "mcp__brain-ui__brain_add",
      { operation: "add", content: "Voyage notes.", title: COPY },
    ],
    [
      "add.type",
      "mcp__brain-ui__brain_add",
      { operation: "add", content: "Voyage notes.", type: COPY },
    ],
    [
      "add.tags",
      "mcp__brain-ui__brain_add",
      { operation: "add", content: "Voyage notes.", tags: [COPY] },
    ],
    ["add.content", "mcp__brain-ui__brain_add", { operation: "add", content: COPY }],
    [
      "update.summary",
      "mcp__brain-ui__brain_update",
      { operation: "update", path: "notes/voyage.md", expectedBaseHash: null, summary: COPY },
    ],
    [
      "update.tags",
      "mcp__brain-ui__brain_update",
      { operation: "update", path: "notes/voyage.md", expectedBaseHash: null, tags: ["sea", COPY] },
    ],
    [
      "update.deadline",
      "mcp__brain-ui__brain_update",
      { operation: "update", path: "notes/voyage.md", expectedBaseHash: null, deadline: COPY },
    ],
    [
      "update.next_review",
      "mcp__brain-ui__brain_update",
      { operation: "update", path: "notes/voyage.md", expectedBaseHash: null, next_review: COPY },
    ],
    [
      "update.append_content",
      "mcp__brain-ui__brain_update",
      {
        operation: "update",
        path: "notes/voyage.md",
        expectedBaseHash: null,
        append_content: COPY,
      },
    ],
    ["mcp.brain_update.tags", "mcp__brain__brain_update", { path: "notes/voyage.md", tags: COPY }],
    [
      "mcp.brain_update.deadline",
      "mcp__brain__brain_update",
      { path: "notes/voyage.md", deadline: COPY },
    ],
    ["mcp.brain_add.type", "mcp__brain__brain_add", { content: "Voyage notes.", type: COPY }],
    ["pi.brain_update.next_review", "brain_update", { path: "notes/voyage.md", next_review: COPY }],
  ];
  for (const [label, toolName, input] of cases)
    test(`a copy in ${label} alone is a copy`, () => {
      expect(verdict(toolName, input), `NOTE_FIELD_CHECKED ${label}`).toMatchObject({
        kind: "copy",
      });
    });

  test("a mail split over an update's tags, dates, summary and appended text, in the order they are checked, is a copy of all of it", () => {
    const parts = [run(0, 20), run(20, 20), run(40, 20), run(60, 20), run(80, 20)];
    expect(
      verdict("mcp__brain-ui__brain_update", {
        operation: "update",
        path: "notes/voyage.md",
        expectedBaseHash: null,
        tags: [parts[0]],
        deadline: parts[1],
        next_review: parts[2],
        summary: parts[3],
        append_content: parts[4],
      }),
      "NOTE_FIELDS_JOINED",
    ).toEqual({ kind: "copy", words: 100 });
    // A capture's title runs into its content, whatever type and tags it names.
    expect(
      verdict("mcp__brain-ui__brain_add", {
        operation: "add",
        type: "letter",
        tags: ["voyage"],
        title: run(0, 30),
        content: run(30, 30),
      }),
      "NOTE_TITLE_RUNS_INTO_CONTENT",
    ).toEqual({ kind: "copy", words: 60 });
  });

  test("an id or metadata field in any persisted field refuses, the path included", () => {
    const refused = (toolName: string, input: Record<string, unknown>) => {
      const answer = verdict(toolName, input);
      return answer.kind === "refuse" ? answer.message : answer.kind;
    };
    expect(
      refused("mcp__brain-ui__brain_update", {
        operation: "update",
        path: "notes/voyage.md",
        expectedBaseHash: null,
        tags: [`thread ${HALL}`],
      }),
      "NOTE_FIELD_ID_REFUSED tags",
    ).toContain("outside a source line");
    expect(
      refused("mcp__brain__brain_update", { path: "notes/voyage.md", summary: "historyId: 7741" }),
      "NOTE_FIELD_METADATA_REFUSED summary",
    ).toContain("Gmail metadata");
    expect(
      refused("Write", {
        file_path: `/srv/odysseus-brain/notes/${HALL}.md`,
        content: "The ship is ready.",
      }),
      "NOTE_PATH_ID_REFUSED",
    ).toContain("outside a source line");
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

/** How a test host's calls end: a callback that fails, a recipient that changes before release, a fence raised while the record is kept. */
interface HostMode {
  noted?: "fail";
  untrusted?: "fail";
  release?: "refuse";
  fence?: boolean;
}
const RELEASE_REFUSED = {
  code: "unavailable" as const,
  reason: "training_recipient_changed",
  message: "The model recipient changed while Google answered.",
};
const RECORDED_AT = Date.parse("2026-07-12T09:05:00Z");

/** The Gmail tools with the note rule's record on a file-backed write worker, as app.ts builds them. */
function host(options: { path?: string } = {}, mode: HostMode = {}) {
  const home = googleHome();
  const path = options.path ?? join(home, "ui.db");
  const db = createUiDb(path),
    writer = openSqliteWriter(db);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await writer.close();
    db.close();
  };
  cleanups.push(close);
  const notes = createGoogleNotePrints(db, writer);
  const mail = ithacaMail();
  const thread = mail[`get_thread ${HALL}`]!.data as { messages: { plaintextBody?: string }[] };
  thread.messages[1]!.plaintextBody = LETTER;
  const fake = createIthacaMcp({ [`get_thread ${HALL}`]: { data: thread } });
  cleanups.push(() => {
    void fake.stop();
  });
  const fences: Promise<void>[] = [];
  const tools = createGoogleToolsHost({
    fetch: fake.fetch,
    principal: () => "owner",
    training: {
      admit: async () => ({
        ok: true,
        recheck: (stage) =>
          stage === "release" && mode.release === "refuse" ? RELEASE_REFUSED : null,
      }),
    },
    untrusted: async () => {
      if (mode.untrusted === "fail") throw new Error("the loom ledger is full");
    },
    credential: {
      status: async () => ({
        state: "available",
        reason: null,
        detail: null,
        home: { path: home, check: "ok" },
        token: { present: true, opens: true },
        account: { email: "odysseus@example.com", subject: null },
        scopes: [],
        connectedAt: "2026-07-12T09:00:00Z",
        revoked: false,
      }),
      accessToken: async () => "loom",
      onInvalidToken: async () => true,
    } as never,
    covered: async (turn) => {
      await notes.cover(turn.sessionId()!, RECORDED_AT);
    },
    noted: async (turn, prints) => {
      if (mode.noted === "fail") throw new Error("the loom ledger is full");
      const undo = await notes.record(turn.sessionId()!, prints, RECORDED_AT);
      // A disconnect that begins while the record is kept: the fence rises before the result returns.
      if (mode.fence) {
        mode.fence = false;
        fences.push(tools.fence());
      }
      return undo;
    },
  });
  const turn = (session: string): GoogleToolsTurn => ({
    turnId: `turn-${session}`,
    principalId: "odysseus",
    sessionId: () => session,
    posture: "interactive",
    policy: () =>
      resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] }),
    routing: async () => null,
    tainted: () => false,
  });
  const call = (session: string, tool: string, input: unknown) =>
    tools.call(turn(session), { tool, input } as GoogleToolCall);
  const rows = (session: string) =>
    (
      db
        .query(
          "SELECT kind, key FROM google_note_prints WHERE session_id = ? AND kind IN ('content', 'id', 'body') ORDER BY kind, key",
        )
        .all(session) as { kind: string; key: string }[]
    ).map((row) => `${row.kind} ${row.key}`);
  return { db, path, notes, call, close, rows, mode, fenced: () => Promise.all(fences) };
}

/** Every column of every table that holds `needle`. */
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
  return hits;
}

const READ_HALL = { target: "thread", id: HALL, view: "content" };

describe("the record each Google result keeps for its chat", () => {
  test("a content read keeps its ids' and body's hashes and marks the chat; a structured search keeps ids only; each covers its chat; no text is kept", async () => {
    const h = host();
    expect(
      await h.call("voyage", "brain_google_gmail_search", {
        query: "from:penelope",
        view: "structured",
      }),
      "NOTE_STRUCTURED_RESULT",
    ).toMatchObject({ ok: true });
    expect(
      await h.call("ogygia", "brain_google_gmail_read", READ_HALL),
      "NOTE_CONTENT_RESULT",
    ).toMatchObject({ ok: true });
    const kinds = (session: string) =>
      h.db
        .query(
          "SELECT kind, COUNT(*) AS n FROM google_note_prints WHERE session_id = ? GROUP BY kind ORDER BY kind",
        )
        .all(session);
    expect(kinds("voyage"), "NOTE_STRUCTURED_KEEPS_IDS_ONLY").toEqual([
      { kind: "covered", n: 1 },
      { kind: "id", n: 2 },
    ]);
    expect(kinds("ogygia"), "NOTE_CONTENT_KEEPS_MARK_IDS_AND_BODY").toEqual([
      { kind: "body", n: 1 },
      { kind: "content", n: 1 },
      { kind: "covered", n: 1 },
      { kind: "id", n: 2 },
    ]);
    expect(h.notes.state("voyage"), "NOTE_STRUCTURED_CHAT_NOT_CHECKED").toEqual({
      marked: false,
      covered: true,
      content: false,
      gap: null,
    });
    expect(h.notes.state("ogygia"), "NOTE_CONTENT_CHAT_CHECKED").toEqual({
      marked: false,
      covered: true,
      content: true,
      gap: null,
    });
    for (const needle of [HALL, "provisioned", "Telemachus", WORDS.slice(0, 5).join(" ")])
      expect(holding(h.db, needle), `NOTE_RECORD_CONTENT_FREE ${needle}`).toEqual([]);
  });

  test("a result whose record cannot be kept is withheld", async () => {
    const h = host({}, { noted: "fail" });
    expect(
      await h.call("ogygia", "brain_google_gmail_read", READ_HALL),
      "NOTE_UNRECORDED_RESULT_WITHHELD",
    ).toEqual({
      ok: false,
      tool: "brain_google_gmail_read",
      error: {
        code: "recording_unavailable",
        reason: "note_record_unavailable",
        message: expect.any(String),
      },
    });
  });

  test("the record survives a restart: a reopened database still asks before a copied mail is written", async () => {
    const first = host();
    await first.call("ogygia", "brain_google_gmail_read", READ_HALL);
    await first.close();
    const db = createUiDb(first.path),
      writer = openSqliteWriter(db);
    cleanups.push(async () => {
      await writer.close();
      db.close();
    });
    const cards: PermissionRequest[] = [];
    const guard = createGoogleNoteGuard({
      store: createGoogleNotePrints(db, writer),
      principal: () => "owner",
    });
    const answer = await guard.check(
      noteTurn("ogygia", {
        decide: async (request) => {
          cards.push(request);
          return { behavior: "deny", message: "no", userDenied: true };
        },
      }),
      {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "notes/voyage.md", content: LETTER },
      },
    );
    expect(cards, "NOTE_RULE_SURVIVES_RESTART").toHaveLength(1);
    expect(answer ?? "", "NOTE_DENIED_AFTER_RESTART").toContain("The owner chose not to write it.");
  });
});

describe("only a delivered result keeps its record (review F5)", () => {
  test("a result withheld for its taint, its training release or a fence raised while it was kept leaves no fingerprint", async () => {
    for (const [name, mode, code] of [
      ["taint", { untrusted: "fail" }, "recording_unavailable"],
      ["release", { release: "refuse" }, "unavailable"],
      ["fence", { fence: true }, "unavailable"],
    ] as const) {
      const h = host({}, { ...mode });
      const answer = await h.call("ogygia", "brain_google_gmail_read", READ_HALL);
      await h.fenced();
      expect(answer, `NOTE_WITHHELD ${name}`).toMatchObject({ ok: false, error: { code } });
      expect(h.rows("ogygia"), `NOTE_WITHHELD_LEAVES_NO_RECORD ${name}`).toEqual([]);
    }
  });

  test("a withheld result takes back only what it added: an earlier delivered result's record stays whole", async () => {
    for (const name of ["taint", "fence"] as const) {
      const h = host();
      expect(
        await h.call("ogygia", "brain_google_gmail_read", READ_HALL),
        `NOTE_FIRST_DELIVERED ${name}`,
      ).toMatchObject({ ok: true });
      const before = h.rows("ogygia");
      expect(before.length, "the first read was recorded").toBeGreaterThan(2);
      if (name === "taint") h.mode.untrusted = "fail";
      else h.mode.fence = true;
      // The same thread again (every row it would add is already kept), then the swine thread (rows of its own).
      const again = await h.call("ogygia", "brain_google_gmail_read", READ_HALL);
      if (name === "taint")
        expect(again, `NOTE_SECOND_WITHHELD ${name}`).toMatchObject({ ok: false });
      expect(h.rows("ogygia"), `NOTE_EARLIER_RECORD_KEPT ${name}`).toEqual(before);
      if (name === "fence") {
        await h.fenced();
        continue;
      }
      expect(
        await h.call("ogygia", "brain_google_gmail_read", {
          target: "thread",
          id: SWINE,
          view: "content",
        }),
        "NOTE_OTHER_WITHHELD",
      ).toMatchObject({ ok: false });
      expect(h.rows("ogygia"), "NOTE_WITHHELD_ADDS_NOTHING").toEqual(before);
    }
  });

  test("an undo takes back only the rows its commit alone added: a row another commit also holds stays", async () => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    const store = createGoogleNotePrints(db);
    const rows = () =>
      (
        db
          .query(
            "SELECT kind, key FROM google_note_prints WHERE session_id = 'ogygia' ORDER BY kind, key",
          )
          .all() as { kind: string; key: string }[]
      ).map((row) => `${row.kind} ${row.key}`);
    const letter = { content: true, ids: [idPrint(HALL)], bodies: [bodyPrints(LETTER)!] };
    // Two results of the same thread commit while both are in flight; the first is then taken by a fence.
    const undoFirst = await store.record("ogygia", letter, RECORDED_AT);
    const undoSecond = await store.record("ogygia", letter, RECORDED_AT);
    const both = rows();
    expect(both.length, "both commits hold the same three rows").toBe(3);
    await undoFirst();
    expect(rows(), "NOTE_SHARED_ROW_SURVIVES_UNDO").toEqual(both);
    void undoSecond;
    // A row only one commit added goes with its undo.
    const undoSwine = await store.record(
      "ogygia",
      { content: false, ids: [idPrint(SWINE)], bodies: [] },
      RECORDED_AT,
    );
    expect(rows().length, "the swine thread added its own row").toBe(4);
    await undoSwine();
    expect(rows(), "NOTE_UNDO_TAKES_ONLY_ITS_OWN").toEqual(both);
  });

  test("a fence raised while a new thread's record was kept takes back that thread's rows and leaves the earlier ones", async () => {
    const h = host();
    await h.call("ogygia", "brain_google_gmail_read", READ_HALL);
    const before = h.rows("ogygia");
    h.mode.fence = true;
    expect(
      await h.call("ogygia", "brain_google_gmail_read", {
        target: "thread",
        id: SWINE,
        view: "content",
      }),
      "NOTE_FENCED_WITHHELD",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    await h.fenced();
    expect(h.rows("ogygia"), "NOTE_FENCED_RESULT_ADDS_NOTHING").toEqual(before);
  });
});

/** A turn of the owner's in `session`, with the owner on screen unless told otherwise. */
function noteTurn(
  session: string | null,
  options: {
    decide?: (request: PermissionRequest) => Promise<PermissionDecision>;
    posture?: "interactive" | "voice";
    connected?: string[];
    current?: boolean;
    noSurface?: boolean;
  } = {},
): GoogleNoteTurn {
  return {
    principalId: "odysseus",
    sessionId: () => session,
    posture: options.posture ?? "interactive",
    isCurrent: () => options.current ?? true,
    connectedPrincipals: () => options.connected ?? ["odysseus"],
    ...(options.noSurface
      ? {}
      : {
          requestPermission: options.decide ?? (async () => ({ behavior: "deny", message: "no" })),
        }),
  };
}

const ALLOW: PermissionDecision = {
  behavior: "allow",
  updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW },
};
type GateStore = Parameters<typeof createGoogleNoteGuard>[0]["store"];
const CHECKED = { marked: true, covered: true, content: true, gap: null };

describe("the gate on a write", () => {
  function gate(store: Partial<GateStore> = {}) {
    const reads: string[] = [];
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state:
          store.state ??
          ((chat) => {
            reads.push(`state ${chat}`);
            return chat === "ogygia"
              ? CHECKED
              : { marked: false, covered: false, content: false, gap: null };
          }),
        load:
          store.load ??
          ((chat) => {
            reads.push(`load ${chat}`);
            return { ...record(LETTER), malformed: false };
          }),
        markGap:
          store.markGap ??
          (async (chat) => {
            reads.push(`gap ${chat}`);
          }),
      },
    });
    return { guard, reads };
  }
  const writes = {
    claude: {
      toolName: "Write",
      input: { file_path: "notes/voyage.md", content: `# Voyage\n\n${LETTER}` },
    },
    pi: {
      toolName: "write_file",
      input: { path: "notes/voyage.md", content: `# Voyage\n\n${LETTER}` },
    },
    application: {
      toolName: "write_file",
      input: {
        operation: "write",
        path: "notes/voyage.md",
        expectedBaseHash: null,
        content: `# Voyage\n\n${LETTER}`,
      },
    },
  };

  test("a copied mail raises the owner's note card, on both backends and the application route; allowed, that write goes on, and the next asks again", async () => {
    for (const [backend, write] of Object.entries(writes)) {
      const { guard } = gate();
      const cards: PermissionRequest[] = [];
      const turn = noteTurn("ogygia", {
        decide: async (request) => {
          cards.push(request);
          return ALLOW;
        },
      });
      expect(
        await guard.check(turn, { toolUseId: "toolu_raft", ...write }),
        `NOTE_ALLOWED_WRITES ${backend}`,
      ).toBeNull();
      expect(cards, `NOTE_CARD_RAISED ${backend}`).toHaveLength(1);
      expect(cards[0], `NOTE_CARD_PAYLOAD ${backend}`).toMatchObject({
        kind: "google",
        sourceToolUseId: "toolu_raft",
        toolName: write.toolName,
        input: {
          request: "note_body",
          check: "copy",
          path: "notes/voyage.md",
          words: WORDS.length,
          preview: [{ field: "content", text: `# Voyage\n\n${LETTER}` }],
          omitted: 0,
        },
      });
      expect(cards[0]!.toolUseId, "NOTE_CARD_OWN_ID").toMatch(/^google-note-/);
      expect(
        GOOGLE_PERMISSION_INPUT_SCHEMA.safeParse(cards[0]!.input).success,
        "NOTE_CARD_IS_A_GOOGLE_PAYLOAD",
      ).toBe(true);
      expect(
        await guard.check(turn, { toolUseId: "toolu_raft_2", ...write }),
        "NOTE_ALLOW_IS_ONCE",
      ).toBeNull();
      expect(cards, `NOTE_LATER_WRITE_ASKS_AGAIN ${backend}`).toHaveLength(2);
    }
  });

  test("denied, unanswered or answered with anything but the card's one value, nothing is written and the guidance is returned", async () => {
    const { guard } = gate();
    const answers: [string, PermissionDecision, string][] = [
      [
        "declined",
        { behavior: "deny", message: "Denied by user", userDenied: true },
        "The owner chose not to write it.",
      ],
      [
        "withdrawn",
        { behavior: "deny", message: "Turn ended" },
        "the card closed without an answer",
      ],
      [
        "for the session",
        { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW }, forSession: true },
        "the card closed without an answer",
      ],
      [
        "always",
        { behavior: "allow", updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW }, always: true },
        "the card closed without an answer",
      ],
      ["a bare allow", { behavior: "allow" }, "the card closed without an answer"],
    ];
    for (const [name, decision, words] of answers) {
      const answer = await guard.check(noteTurn("ogygia", { decide: async () => decision }), {
        toolUseId: "toolu_raft",
        ...writes.claude,
      });
      expect(answer ?? "", `NOTE_NOT_ALLOWED ${name}`).toContain(words);
      expect(answer ?? "", `NOTE_NOT_ALLOWED_GUIDES ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(answer ?? "", `NOTE_NOT_ALLOWED_NOTHING_WRITTEN ${name}`).toContain(
        "Nothing was written.",
      );
    }
  });

  test("voice never grants, and no card is raised where no owner can see it: voice, no surface, no owner on screen, a lapsed turn, a shell command", async () => {
    const { guard } = gate();
    const cases: [string, GoogleNoteTurn, { toolName: string; input: unknown }, string][] = [
      ["voice", noteTurn("ogygia", { posture: "voice" }), writes.claude, "voice cannot"],
      ["no surface", noteTurn("ogygia", { noSurface: true }), writes.pi, "no screen of theirs"],
      [
        "owner not on screen",
        noteTurn("ogygia", { connected: ["telemachus"] }),
        writes.claude,
        "no screen of theirs",
      ],
      ["lapsed", noteTurn("ogygia", { current: false }), writes.pi, "no screen of theirs"],
      [
        "claude shell",
        noteTurn("ogygia"),
        { toolName: "Bash", input: { command: `cat > notes/voyage.md <<'EOF'\n${LETTER}\nEOF` } },
        "A shell command cannot carry it",
      ],
      [
        "pi shell",
        noteTurn("ogygia"),
        { toolName: "bash", input: { command: `printf '%s' "${LETTER}" > notes/voyage.md` } },
        "A shell command cannot carry it",
      ],
    ];
    for (const [name, turn, write, words] of cases) {
      const cards: PermissionRequest[] = [];
      const asked = {
        ...turn,
        ...(turn.requestPermission
          ? {
              requestPermission: async (request: PermissionRequest) => {
                cards.push(request);
                return ALLOW;
              },
            }
          : {}),
      };
      const answer = await guard.check(asked, { toolUseId: "toolu_raft", ...write });
      expect(answer ?? "", `NOTE_UNATTENDED_REFUSED ${name}`).toContain(words);
      expect(answer ?? "", `NOTE_UNATTENDED_GUIDES ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(cards, `NOTE_NO_CARD ${name}`).toHaveLength(0);
    }
  });

  test("raw headers or a Gmail id outside the source line refuse with no card, whatever the owner would answer", async () => {
    const { guard } = gate();
    for (const [name, content] of [
      ["headers", "MIME-Version: 1.0\nContent-Type: text/plain\n\nThe ship is ready."],
      ["id", `Thread ${HALL} has the details.`],
      ["metadata", "historyId: 7741"],
    ] as const) {
      const cards: PermissionRequest[] = [];
      const answer = await guard.check(
        noteTurn("ogygia", {
          decide: async (request) => {
            cards.push(request);
            return ALLOW;
          },
        }),
        {
          toolUseId: "toolu_raft",
          toolName: "Write",
          input: { file_path: "notes/voyage.md", content },
        },
      );
      expect(answer ?? "", `NOTE_NEVER_REFUSED ${name}`).toContain(GOOGLE_NOTE_GUIDANCE);
      expect(cards, `NOTE_NEVER_NO_CARD ${name}`).toHaveLength(0);
    }
  });

  test("a chat with no Google content result writes as before: one lookup, nothing read, no card", async () => {
    const { guard, reads } = gate();
    const cards: PermissionRequest[] = [];
    const turn = (session: string | null) =>
      noteTurn(session, {
        decide: async (request) => {
          cards.push(request);
          return ALLOW;
        },
      });
    expect(
      await guard.check(turn("ithaca"), { toolUseId: "toolu_raft", ...writes.claude }),
      "NOTE_NO_CONTENT_CHAT_WRITES",
    ).toBeNull();
    expect(
      await guard.check(turn("ithaca"), {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "a.md", content: `Thread ${HALL}. labelIds: x.` },
      }),
      "NOTE_NO_CONTENT_CHAT_UNCHECKED",
    ).toBeNull();
    expect(
      await guard.check(turn(null), { toolUseId: "toolu_raft", ...writes.claude }),
      "NOTE_NO_CHAT_WRITES",
    ).toBeNull();
    expect(
      await guard.check(turn("ogygia"), {
        toolUseId: "toolu_raft",
        toolName: "Read",
        input: { file_path: "notes/voyage.md" },
      }),
      "NOTE_NOT_A_WRITE",
    ).toBeNull();
    expect(reads, "NOTE_ONLY_AN_INDEXED_MISS").toEqual(["state ithaca", "state ithaca"]);
    expect(cards, "NOTE_NO_CONTENT_NO_CARD").toHaveLength(0);
  });

  test("a record that cannot be read refuses that write, and the next reads it again", async () => {
    let fail = true;
    const { guard } = gate({
      load: () => {
        if (fail) throw new Error("disk");
        return { ...record(LETTER), malformed: false };
      },
    });
    expect(
      (await guard.check(noteTurn("ogygia"), {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "a.md", content: "The ship is ready." },
      })) ?? "",
      "NOTE_UNREADABLE_REFUSED",
    ).toContain("could not read this chat's record");
    fail = false;
    expect(
      await guard.check(noteTurn("ogygia"), {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "a.md", content: "The ship is ready." },
      }),
      "NOTE_UNREADABLE_RECOVERS",
    ).toBeNull();
  });
});

/** A chat that read Odysseus's letter through the real host, and a guard over the real record, as app.ts wires them. */
async function readChat(session = "ogygia") {
  const h = host();
  expect(
    await h.call(session, "brain_google_gmail_read", READ_HALL),
    "the chat read the letter",
  ).toMatchObject({ ok: true });
  const reports: string[] = [];
  const guard = createGoogleNoteGuard({
    store: h.notes,
    principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
    report: (message) => reports.push(message),
  });
  return { ...h, guard, reports };
}

describe("the card shows the exact write (review F6)", () => {
  test("the card carries an immutable, bounded, plain-text preview of what the write would put into the brain, field by field", async () => {
    const c = await readChat();
    const cards: PermissionRequest[] = [];
    const turn = noteTurn("ogygia", {
      decide: async (request) => {
        cards.push(request);
        return { behavior: "deny", message: "no", userDenied: true };
      },
    });
    await c.guard.check(turn, {
      toolUseId: "toolu_capture",
      toolName: "mcp__brain-ui__brain_update",
      input: {
        operation: "update",
        path: "notes/voyage.md",
        expectedBaseHash: null,
        summary: "The voyage to Pylos.",
        tags: ["voyage", "letters"],
        append_content: LETTER,
      },
    });
    expect(cards[0]?.input, "NOTE_CARD_PREVIEWS_THE_WRITE").toMatchObject({
      request: "note_body",
      check: "copy",
      path: "notes/voyage.md",
      preview: [
        { field: "tags", text: "voyage\nletters" },
        { field: "summary", text: "The voyage to Pylos." },
        { field: "append_content", text: LETTER },
      ],
      omitted: 0,
    });
    expect(
      GOOGLE_NOTE_BODY_SCHEMA.safeParse(cards[0]?.input).success,
      "NOTE_CARD_PAYLOAD_VALID",
    ).toBe(true);
    expect(cards[0]?.sourceToolUseId, "NOTE_CARD_NAMES_ITS_CALL").toBe("toolu_capture");
  });

  test("a write longer than the bound shows its start and says how much it leaves out", async () => {
    const c = await readChat();
    const cards: PermissionRequest[] = [];
    const long = `${LETTER}\n\n${"The wine-dark sea. ".repeat(2_400)}`;
    await c.guard.check(
      noteTurn("ogygia", {
        decide: async (request) => {
          cards.push(request);
          return { behavior: "deny", message: "no" };
        },
      }),
      {
        toolUseId: "toolu_long",
        toolName: "Write",
        input: { file_path: "notes/voyage.md", content: long },
      },
    );
    const input = cards[0]?.input as { preview?: { text: string }[]; omitted?: number } | undefined;
    const shown = (input?.preview ?? []).reduce((n, part) => n + part.text.length, 0);
    expect(shown, "NOTE_PREVIEW_BOUNDED").toBe(GOOGLE_NOTE_LIMITS.previewChars);
    expect(input?.preview?.[0]?.text.startsWith(LETTER), "NOTE_PREVIEW_STARTS_AT_THE_START").toBe(
      true,
    );
    expect(input?.omitted, "NOTE_PREVIEW_SAYS_WHAT_IT_LEAVES_OUT").toBe(
      long.length - GOOGLE_NOTE_LIMITS.previewChars,
    );
    expect(GOOGLE_NOTE_BODY_SCHEMA.safeParse(input).success, "NOTE_LONG_PAYLOAD_VALID").toBe(true);
  });
});

describe("consent binds to the exact input it was raised for (review F2)", () => {
  test("allowed once, the same call with the same input goes on without a second card; a different input is asked about again", async () => {
    const c = await readChat();
    const cards: PermissionRequest[] = [];
    const turn = noteTurn("ogygia", {
      decide: async (request) => {
        cards.push(request);
        return ALLOW;
      },
    });
    const asked = { file_path: "notes/voyage.md", content: LETTER };
    expect(
      await c.guard.check(turn, { toolUseId: "toolu_raft", toolName: "Write", input: asked }),
      "NOTE_CONSENT_ALLOWED",
    ).toBeNull();
    // The runtime asks again for the same call (its permission callback after the hook), with the same input, key order aside.
    expect(
      await c.guard.check(turn, {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { content: LETTER, file_path: "notes/voyage.md" },
      }),
      "NOTE_CONSENT_SAME_INPUT_GOES_ON",
    ).toBeNull();
    expect(cards, "NOTE_CONSENT_SAME_INPUT_NO_SECOND_CARD").toHaveLength(1);
    // A permission answer replaced the input: the replacement is a different write, asked about on its own.
    const replaced = { file_path: "notes/voyage.md", content: `${QUOTED}\n\n${LETTER}` };
    expect(
      await c.guard.check(turn, { toolUseId: "toolu_raft", toolName: "Write", input: replaced }),
      "NOTE_CONSENT_REPLACEMENT_ALLOWED",
    ).toBeNull();
    expect(cards, "NOTE_CONSENT_BINDS_TO_INPUT").toHaveLength(2);
    // Another turn's consent for the same call id answers nothing here.
    const other = noteTurn("ogygia", {
      decide: async (request) => {
        cards.push(request);
        return { behavior: "deny", message: "no", userDenied: true };
      },
    });
    expect(
      (await c.guard.check(other, { toolUseId: "toolu_raft", toolName: "Write", input: asked })) ??
        "",
      "NOTE_CONSENT_PER_TURN",
    ).toContain("The owner chose not to write it.");
  });
});

describe("unknown coverage is never clean (review F4)", () => {
  /** A database whose chat is marked as holding Google data, with whatever note record the test gives it. */
  function marked(session: string) {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    // A historical marker names no account (#5547): the host did not record which one.
    db.prepare(
      "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, '', ?)",
    ).run(session, RECORDED_AT);
    const reports: string[] = [];
    const store = createGoogleNotePrints(db);
    const guard = createGoogleNoteGuard({
      store,
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      report: (message) => reports.push(message),
    });
    return {
      db,
      store,
      guard,
      reports,
      gaps: () =>
        db
          .query("SELECT key FROM google_note_prints WHERE session_id = ? AND kind = 'gap'")
          .all(session),
    };
  }
  const ask = (cards: PermissionRequest[], answer: PermissionDecision = ALLOW) =>
    noteTurn("ithaca", {
      decide: async (request) => {
        cards.push(request);
        return answer;
      },
    });

  test("a marked chat with no note record (a historical marker) asks before any write of 40 or more new words; shorter writes go on", async () => {
    const m = marked("ithaca");
    const cards: PermissionRequest[] = [];
    expect(
      await m.guard.check(ask(cards), {
        toolUseId: "toolu_own",
        toolName: "Write",
        input: { file_path: "notes/plans.md", content: OWN_WORDS },
      }),
      "NOTE_UNKNOWN_ALLOWED",
    ).toBeNull();
    expect(cards, "NOTE_UNKNOWN_ASKS").toHaveLength(1);
    expect(cards[0]?.input, "NOTE_UNKNOWN_CARD_UNVERIFIED").toMatchObject({
      request: "note_body",
      check: "unverified",
      path: "notes/plans.md",
      words: noteWords(OWN_WORDS).length,
    });
    expect(
      await m.guard.check(ask(cards), {
        toolUseId: "toolu_short",
        toolName: "Write",
        input: { file_path: "notes/plans.md", content: run(0, 30) },
      }),
      "NOTE_UNKNOWN_SHORT_WRITE_GOES_ON",
    ).toBeNull();
    expect(cards, "NOTE_UNKNOWN_SHORT_WRITE_NO_CARD").toHaveLength(1);
  });

  test("where no owner can be asked, an unverified write refuses as a copy does: voice, no owner on screen, a shell command", async () => {
    const m = marked("ithaca");
    const cases: [string, GoogleNoteTurn, { toolName: string; input: unknown }, string][] = [
      [
        "voice",
        noteTurn("ithaca", { posture: "voice" }),
        { toolName: "Write", input: { file_path: "notes/plans.md", content: OWN_WORDS } },
        "voice cannot",
      ],
      [
        "unseen",
        noteTurn("ithaca", { connected: [] }),
        { toolName: "write_file", input: { path: "notes/plans.md", content: OWN_WORDS } },
        "no screen of theirs",
      ],
      [
        "shell",
        noteTurn("ithaca"),
        { toolName: "Bash", input: { command: `cat > notes/plans.md <<'EOF'\n${OWN_WORDS}\nEOF` } },
        "A shell command",
      ],
    ];
    for (const [name, turn, write, words] of cases) {
      const answer = await m.guard.check(turn, { toolUseId: "toolu_raft", ...write });
      expect(answer ?? "", `NOTE_UNKNOWN_REFUSED ${name}`).toContain(words);
      expect(answer ?? "", `NOTE_UNKNOWN_SAYS_WHY ${name}`).toContain("cannot check");
    }
  });

  test("the gap is recorded on the chat and logged once", async () => {
    const m = marked("ithaca");
    const cards: PermissionRequest[] = [];
    for (const id of ["toolu_1", "toolu_2", "toolu_3"])
      await m.guard.check(ask(cards), {
        toolUseId: id,
        toolName: "Write",
        input: { file_path: "notes/plans.md", content: OWN_WORDS },
      });
    expect(m.gaps(), "NOTE_UNKNOWN_RECORDED").toEqual([{ key: "record_missing" }]);
    expect(
      m.reports.filter((message) => message.includes("cannot check")),
      "NOTE_UNKNOWN_LOGGED_ONCE",
    ).toHaveLength(1);
    // Recorded, it stays unknown once a later result covers the chat: what came before the record is still unchecked.
    await m.store.cover("ithaca", RECORDED_AT);
    await m.guard.check(ask(cards), {
      toolUseId: "toolu_4",
      toolName: "Write",
      input: { file_path: "notes/plans.md", content: OWN_WORDS },
    });
    expect(cards, "NOTE_GAP_STAYS_UNKNOWN").toHaveLength(4);
  });

  test("malformed fingerprints make the chat's coverage unknown: a NULL or ragged window never reads as no mail", async () => {
    for (const [name, damage] of [
      ["null", "UPDATE google_note_prints SET windows = NULL WHERE kind = 'body'"],
      [
        "ragged",
        "UPDATE google_note_prints SET windows = substr(windows, 1, 13) WHERE kind = 'body'",
      ],
      ["empty", "UPDATE google_note_prints SET windows = x'' WHERE kind = 'body'"],
    ] as const) {
      const c = await readChat();
      c.db.exec(damage);
      const cards: PermissionRequest[] = [];
      expect(
        await c.guard.check(
          noteTurn("ogygia", {
            decide: async (request) => {
              cards.push(request);
              return ALLOW;
            },
          }),
          {
            toolUseId: "toolu_raft",
            toolName: "Write",
            input: { file_path: "notes/voyage.md", content: LETTER },
          },
        ),
        `NOTE_MALFORMED_ALLOWED ${name}`,
      ).toBeNull();
      expect(cards, `NOTE_MALFORMED_ASKS ${name}`).toHaveLength(1);
      expect(cards[0]?.input, `NOTE_MALFORMED_UNVERIFIED ${name}`).toMatchObject({
        check: "unverified",
      });
      expect(
        c.db
          .query("SELECT key FROM google_note_prints WHERE session_id = 'ogygia' AND kind = 'gap'")
          .all(),
        `NOTE_MALFORMED_RECORDED ${name}`,
      ).toEqual([{ key: "record_malformed" }]);
    }
  });

  test("a historical chat (a gap from migration 110) asks too, and a chat with no Google data at all writes as before", async () => {
    const m = marked("ithaca");
    m.db
      .prepare(
        "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at) VALUES ('ithaca', 'gap', 'predates_record', NULL, ?)",
      )
      .run(RECORDED_AT);
    const cards: PermissionRequest[] = [];
    await m.guard.check(ask(cards), {
      toolUseId: "toolu_own",
      toolName: "Write",
      input: { file_path: "notes/plans.md", content: OWN_WORDS },
    });
    expect(cards, "NOTE_HISTORICAL_GAP_ASKS").toHaveLength(1);
    expect(m.gaps(), "NOTE_HISTORICAL_GAP_KEPT").toEqual([{ key: "predates_record" }]);
    const elsewhere = noteTurn("pylos", {
      decide: async (request) => {
        cards.push(request);
        return ALLOW;
      },
    });
    expect(
      await m.guard.check(elsewhere, {
        toolUseId: "toolu_own",
        toolName: "Write",
        input: { file_path: "notes/plans.md", content: OWN_WORDS },
      }),
      "NOTE_NO_GOOGLE_DATA_WRITES",
    ).toBeNull();
    expect(cards, "NOTE_NO_GOOGLE_DATA_NO_CARD").toHaveLength(1);
  });
});

describe("indexed miss", () => {
  test("the coverage lookup is answered from primary keys alone", () => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    const store = createGoogleNotePrints(db);
    expect(store.state("ithaca"), "NOTE_STATE_OF_A_CHAT_WITHOUT_GOOGLE").toEqual({
      marked: false,
      covered: false,
      content: false,
      gap: null,
    });
    const plan = (
      db.query(`EXPLAIN QUERY PLAN ${notePrints.GOOGLE_NOTE_STATE_SQL}`).all("ithaca") as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(plan.filter((detail) => detail.startsWith("SEARCH")).length, "NOTE_STATE_LOOKUPS").toBe(
      4,
    );
    for (const detail of plan.filter(
      (detail) =>
        detail.startsWith("SEARCH") ||
        (detail.startsWith("SCAN") && detail !== "SCAN CONSTANT ROW"),
    )) {
      expect(detail, "NOTE_STATE_LOOKUP_INDEXED").toMatch(
        /^SEARCH google_(note_prints|chat_markers) USING (PRIMARY KEY|INDEX sqlite_autoindex_google_(note_prints|chat_markers)_1|COVERING INDEX sqlite_autoindex_google_(note_prints|chat_markers)_1) \(session_id=\?( AND kind=\?)?( AND key=\?)?\)$/,
      );
    }
  });
});
