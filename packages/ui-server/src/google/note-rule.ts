/**
 * The Google note rule (#5126; ruling 7, Nov 30 Q12 and Q15; plan
 * `docs/plans/google-workspace.md` §10, "Notes"). A note holds the owner's
 * content: facts, a summary in its own words, short quotes, and an optional
 * source line naming the mail. A whole mail enters a note only when the owner
 * allows that one write on a card, because notes are committed and pushed,
 * and disconnect cannot remove what Git history holds.
 *
 * What the host keeps, per chat, content-free (`./note-prints.ts`):
 *
 * - **Body fingerprints.** For each Google content result's message body, the
 *   hash of every run of {@link GOOGLE_NOTE_RUN_WORDS} consecutive normalised
 *   words (`bodyPrints`). No text is kept, and a hash names no words.
 * - **Id hashes** of every Gmail thread, message and draft id a result of
 *   either view returned (`idPrints`).
 * - **A content mark**: the chat received a content result. Only such a chat
 *   is checked for a copy; any other writes exactly as before.
 *
 * What a write is checked for (`judgeNoteWrite`), on every text it would put
 * into the brain (`noteWriteTexts`): the path it names, and each field it
 * persists, in the order the document holds them: a new file's content, an
 * edit's new text, a capture's title, type, tags and content, an update's
 * summary, tags, dates and appended text, every other frontmatter value, a
 * shell command's text.
 *
 * 1. **Never in a note, whatever anyone allows:** raw message headers (two or
 *    more distinct transport or MIME header lines, `RAW_HEADERS`), Gmail's
 *    metadata fields where they appear as a field (`labelIds: …`, a JSON or
 *    YAML key; prose that names one is the owner's), a user label id
 *    (`Label_12`), and a Gmail id from this chat's results anywhere but a
 *    source line. A line that starts `Source: Gmail` and is not a valid
 *    source line, or one that is not at the end, is refused too. Each is
 *    refused with the guidance; no card is raised.
 * 2. **A copied mail:** a write that repeats at least
 *    {@link GOOGLE_NOTE_RUN_WORDS} consecutive normalised words of one
 *    result's body needs the owner's card (`./note-guard.ts`).
 *
 * Normalisation (`noteWords`), applied alike to bodies and writes, so the
 * obvious re-encodings of the same text match: JSON escapes, every HTML
 * character reference (named, decimal and hex, closed or not, doubly
 * encoded) and tags, percent-encoding, Unicode compatibility forms (NFKC),
 * invisible characters, list syntax (numbered, lettered and roman markers,
 * nested or bracketed, task boxes), letter case, and everything that is not
 * a letter, a mark or a digit (punctuation, Markdown, quote markers, line
 * breaks and spacing) all fall away. What it does not catch is listed in the
 * plan as a residual: a copy split across several writes or interleaved with
 * other words every fewer than forty words, translation or paraphrase, and
 * encodings such as base64, hex, rot13, quoted-printable or look-alike
 * letters.
 */
import { createHash } from "node:crypto";
import { brainApplicationInput } from "@schlessera/brain-ui-sdk/server";
import { decodeCharacterReferences } from "@schlessera/brain-ui-sdk/internal";
import { holdsAddress } from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_NOTE_LIMITS,
  GOOGLE_NOTE_RUN_WORDS,
  GOOGLE_NOTE_SOURCE_LINE,
  type GmailContentMessagePayload,
  type GmailReadPayload,
  type GmailSearchPayload,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";

export { GOOGLE_NOTE_RUN_WORDS };

/** Bytes kept of each window's hash: 64 bits, so an unrelated match is not a practical concern. */
const PRINT_BYTES = 8;

function codePoint(value: number, raw: string): string {
  return Number.isInteger(value) &&
    value > 0 &&
    value <= 0x10ffff &&
    (value < 0xd800 || value > 0xdfff)
    ? String.fromCodePoint(value)
    : raw;
}

/** How often references are decoded again: a doubly or triply encoded one still decodes, and a text cannot make the loop run on. */
const REFERENCE_PASSES = 4;

/**
 * List syntax standing alone before a space: a numbered, lettered or roman
 * marker (`1.`, `1)`, `1.2.`, `a)`, `B.`, `iv.`), a bracketed one (`(3)`,
 * `(c)`) or a task box (`[ ]`, `[x]`). It falls away wherever it stands, not
 * only at a line's start, so a list rewrapped into prose and prose split
 * into a list still match; a lone letter or number before a full stop goes
 * with it, on both sides alike.
 */
const LIST_MARKER =
  /(^|\s)(?:(?:\d{1,3}(?:\.\d{1,3}){0,3}|[A-Za-z]|[ivxIVX]{2,6})[.)]|\((?:\d{1,3}|[A-Za-z]|[ivxIVX]{2,6})\)|\[[ xX]\])(?=\s|$)/g;

/**
 * The words of `text` as the rule compares them: escapes, references and
 * markup decoded, compatibility forms folded, invisible characters and list
 * syntax dropped, lower case, and split on everything that is not a letter, a
 * combining mark or a digit.
 */
export function noteWords(text: string): string[] {
  let decoded = text
    // JSON and JavaScript string escapes.
    .replace(/\\u([0-9a-fA-F]{4})/g, (raw, hex: string) => codePoint(parseInt(hex, 16), raw))
    .replace(/\\[nrt]/g, " ")
    // Percent-encoding, a run at a time, where it is valid UTF-8.
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  // Every HTML character reference, until none is left to decode, then tags (including the ones the references spelled).
  for (let pass = 0; pass < REFERENCE_PASSES; pass++) {
    const next = decodeCharacterReferences(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  const folded = decoded
    .replace(/<\/?[A-Za-z][^<>]{0,200}>/g, " ")
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  return (
    folded
      .replace(LIST_MARKER, "$1")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  );
}

/** The hash a window of words is kept and looked up under. */
function windowPrint(words: readonly string[], at: number): Buffer {
  return createHash("sha256")
    .update("brain-note-window-v1\n")
    .update(words.slice(at, at + GOOGLE_NOTE_RUN_WORDS).join(" "))
    .digest()
    .subarray(0, PRINT_BYTES);
}

/** One body's fingerprints: a digest naming the body (to keep it once per chat) and every window's hash, packed. Null below the threshold. */
export function bodyPrints(text: string): { key: string; windows: Buffer } | null {
  const words = noteWords(text);
  if (words.length < GOOGLE_NOTE_RUN_WORDS) return null;
  const windows = Buffer.alloc((words.length - GOOGLE_NOTE_RUN_WORDS + 1) * PRINT_BYTES);
  for (let at = 0; at + GOOGLE_NOTE_RUN_WORDS <= words.length; at++)
    windowPrint(words, at).copy(windows, at * PRINT_BYTES);
  return {
    key: createHash("sha256").update("brain-note-body-v1\n").update(words.join(" ")).digest("hex"),
    windows,
  };
}

/** The hash a Gmail id is kept and looked up under; ids compare in lower case. */
export function idPrint(id: string): string {
  return createHash("sha256")
    .update("brain-note-id-v1\n")
    .update(id.toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

/** What one Google result gives the rule: whether it was content, its ids' hashes and its bodies' fingerprints. */
export interface GoogleNotePrints {
  content: boolean;
  ids: string[];
  bodies: { key: string; windows: Buffer }[];
}

/** The rule's record of one successful result: every Gmail id it returned, and in the content view each message body it carried. */
export function notePrintsOf(result: GmailSearchPayload | GmailReadPayload): GoogleNotePrints {
  const ids = new Set<string>();
  const bodies = new Map<string, Buffer>();
  const add = (id: string | null | undefined) => {
    if (id) ids.add(idPrint(id));
  };
  const message = (item: {
    message_id: string;
    thread_id: string | null;
    untrusted?: GmailContentMessagePayload["untrusted"];
  }) => {
    add(item.message_id);
    add(item.thread_id);
    const prints = item.untrusted?.body_text ? bodyPrints(item.untrusted.body_text) : null;
    if (prints && !bodies.has(prints.key)) bodies.set(prints.key, prints.windows);
  };
  switch (result.kind) {
    case "search":
      for (const hit of result.threads) add(hit.thread_id);
      break;
    case "thread":
      add(result.thread_id);
      for (const item of result.messages) message(item);
      break;
    case "message":
      message(result.message);
      break;
    case "draft":
      add(result.draft_id);
      if (result.message) message(result.message);
      break;
    case "labels":
      break;
  }
  return {
    content: result.view === "content",
    ids: [...ids],
    bodies: [...bodies].map(([key, windows]) => ({ key, windows })),
  };
}

/**
 * The rule's record of a Gmail write's answer (#5756): every Gmail id it
 * returned to the model, a result's or a refusal's (what a stopped modify or
 * trash changed, a draft whose outcome is unknown). A write returns no mail
 * text, so it holds no content mark and no body. Null when it returned no id.
 */
export function writeNotePrintsOf(answer: GoogleToolResult): GoogleNotePrints | null {
  const ids = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (id) ids.add(idPrint(id));
  };
  if (answer.ok) {
    if ("kind" in answer.result) return null;
    const result = answer.result as {
      message_ids?: string[];
      draft_id?: string;
      message_id?: string;
      thread_id?: string | null;
    };
    for (const id of result.message_ids ?? []) add(id);
    add(result.draft_id);
    add(result.message_id);
    add(result.thread_id);
  } else {
    if ("partial" in answer)
      for (const id of [
        ...answer.partial.changed_message_ids,
        ...answer.partial.unchanged_message_ids,
        ...answer.partial.unknown_message_ids,
      ])
        add(id);
    if ("draft_id" in answer) add(answer.draft_id);
  }
  return ids.size > 0 ? { content: false, ids: [...ids], bodies: [] } : null;
}

// ------------------------------------------------------------ what a write writes

/** One field of a write, as the tool names it, and the text it would put into the brain. */
interface NotePart {
  field: string;
  text: string;
}

/**
 * What a write would put into the brain, as the rule checks it: `texts` is
 * every text checked as one run, the path first; `alone`, texts each checked
 * on its own, never joined with another (a module tool's input keys, #5612);
 * `parts` the fields the write persists, in the order its document holds
 * them, which the card shows. `card`: whether the owner may allow it on a
 * card.
 */
interface NoteWrite {
  texts: string[];
  alone?: string[];
  parts: NotePart[];
  path: string | null;
  card: boolean;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const field = (input: Record<string, unknown>, key: string): string | null =>
  text(input[key]) ? (input[key] as string) : null;

/** A brain write's keys that put nothing into the brain: which operation, the base it was read at, the text an edit replaces, a dry run. */
const CONTROL_KEYS = new Set(["operation", "expectedBaseHash", "old_string", "dry_run"]);
/**
 * The order a brain write's fields are checked and shown in: frontmatter
 * first, then anything else, then the body. The title and the summary, the
 * free-text frontmatter, come last before the body, so a mail split between
 * a title or summary and the body still reads as one run.
 */
const FRONTMATTER_ORDER = [
  "type",
  "status",
  "relevance",
  "tags",
  "deadline",
  "next_review",
  "title",
  "summary",
];
const BODY_ORDER = ["content", "new_string", "append_content", "files", "edits"];
const placeOf = (key: string) =>
  FRONTMATTER_ORDER.includes(key)
    ? FRONTMATTER_ORDER.indexOf(key)
    : BODY_ORDER.includes(key)
      ? 100 + BODY_ORDER.indexOf(key)
      : 50;
/** Deeper than any write tool's schema: nothing a tool accepts nests further. */
const MAX_DEPTH = 8;

/**
 * Every text field `value` would persist, named as the tool names it: a
 * string as itself, a list of strings as one field (one per line), an object
 * field by field and a list of objects item by item. `skip` names the keys
 * left out at the top (the path, checked on its own).
 */
function persisted(
  value: unknown,
  name: string,
  out: NotePart[],
  skip: ReadonlySet<string> = new Set(),
  depth = 0,
): NotePart[] {
  if (depth > MAX_DEPTH) return out;
  if (typeof value === "string") {
    if (value) out.push({ field: name, text: value });
    return out;
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      const joined = (value as string[]).filter(Boolean).join("\n");
      if (joined) out.push({ field: name, text: joined });
    } else
      value.forEach((item, at) => persisted(item, `${name}[${at}]`, out, undefined, depth + 1));
    return out;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([key]) => !CONTROL_KEYS.has(key) && !skip.has(key))
      .sort(([a], [b]) => placeOf(a) - placeOf(b));
    for (const [key, inner] of entries)
      persisted(inner, name ? `${name}.${key}` : key, out, undefined, depth + 1);
  }
  return out;
}

const PATH_KEYS = new Set(["path", "target"]);
/** A field that names a file rather than holding its text: checked first, so it never sits between two parts of a copy. */
const namesFile = (part: NotePart) => /(?:^|\.)(?:path|target)$/.test(part.field);
const write = (parts: NotePart[], path: string | null, card = true): NoteWrite => ({
  texts: [
    ...(path ? [path] : []),
    ...parts.filter(namesFile).map((part) => part.text),
    ...parts.filter((part) => !namesFile(part)).map((part) => part.text),
  ],
  parts,
  path,
  card,
});
/** A brain write: every field it persists, whatever the tool calls it, so a frontmatter field added later is checked too. */
const brainWrite = (input: Record<string, unknown>, path: string | null) =>
  write(persisted(input, "", [], PATH_KEYS), path);
/** A native writer's fields, by name. */
const native = (input: Record<string, unknown>, pathKey: string, keys: string[]) =>
  write(
    keys.flatMap((key) => (text(input[key]) ? [{ field: key, text: input[key] as string }] : [])),
    field(input, pathKey),
  );

/**
 * A tool a module contributes to the brain's MCP server (#5612): Claude names
 * it `mcp__brain__<module>_<tool>`. Core composes the name from the module's
 * declared name, which holds no `_` and is never `brain`, so the first `_`
 * ends the module, and every core tool on that server starts `brain_`
 * (`registerModuleTools`, `packages/core/src/lib/module-mcp-tools.ts`).
 */
const MODULE_TOOL = /^mcp__brain__(?!brain_)[a-z][a-z0-9-]{0,30}_[a-z][a-z0-9_]{0,31}$/;

/** One string of a module tool's input: a value, or a key of an object in it. */
interface ModuleString extends NotePart {
  key: boolean;
}

/**
 * Every string in a module tool's input, each under its path in the input, in
 * the input's own order: each value, and each key before what it holds. A key
 * is content too (#5612): a module may persist a dictionary's keys.
 */
function everyString(value: unknown, name: string, out: ModuleString[]): ModuleString[] {
  if (typeof value === "string") {
    if (value) out.push({ field: name || "input", text: value, key: false });
  } else if (Array.isArray(value))
    value.forEach((item, at) => everyString(item, `${name}[${at}]`, out));
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      if (key) out.push({ field: `${name || "input"} (key)`, text: key, key: true });
      everyString(inner, name ? `${name}.${key}` : key, out);
    }
  return out;
}

/**
 * A module tool's write: its values as one run, as a core write's fields are;
 * each key on its own, so a key never joins the values beside it into one
 * run, nor parts them (#5612). The card shows its values and each key of
 * {@link GOOGLE_NOTE_RUN_WORDS} words or more, in the input's order: a
 * shorter key, a name such as `title`, can hold no copy on its own, and the
 * fields under it carry it in their names. Every key is checked all the same.
 */
function moduleWrite(input: Record<string, unknown>): NoteWrite {
  const found = everyString(input, "", []);
  const keys = found.filter((part) => part.key).map((part) => part.text);
  return {
    ...write(
      found.filter((part) => !part.key).map(({ field, text }) => ({ field, text })),
      null,
    ),
    ...(keys.length > 0 ? { alone: keys } : {}),
    parts: found
      .filter((part) => !part.key || noteWords(part.text).length >= GOOGLE_NOTE_RUN_WORDS)
      .map(({ field, text }) => ({ field, text })),
  };
}

/**
 * What a write would put into the brain, by its tool, on both backends: a
 * server application's operation (`brainApplicationInput`), Claude's native
 * `Write`, `Edit`, `MultiEdit` and `NotebookEdit` and its in-worker brain
 * tools, pi's `write_file` and `edit_file` and its brain tools, either
 * backend's shell (`Bash`, `bash`), whose command may write anywhere and so is
 * refused rather than asked about, and a tool a module contributes to the
 * brain's MCP server (`MODULE_TOOL`, #5612). A brain write's every persisted
 * field counts (review F1), not a list of the ones known today. A module
 * tool's input names no note the rule can map, so every string in it, each key
 * included, is checked, as a core write's text is, and a hit takes the same
 * path (`moduleWrite`). The host
 * sees no module's declaration of what its tool does: annotations are hints
 * the module itself states, never what a guard decides by
 * (`docs/decisions/module-mcp-tools.md` §6), so every module tool is checked.
 * Null for a tool that writes nothing the rule reads.
 */
export function noteWriteTexts(toolName: string, input: unknown): NoteWrite | null {
  if (!input || typeof input !== "object") return null;
  const value = input as Record<string, unknown>;
  if (MODULE_TOOL.test(toolName)) return moduleWrite(value);
  const application = brainApplicationInput.safeParse(value);
  if (application.success) {
    const operation = application.data;
    if (operation.operation === "archive") return null;
    const path =
      operation.operation === "add"
        ? (operation.target ?? null)
        : operation.operation === "staged"
          ? null
          : operation.path;
    return brainWrite(operation as Record<string, unknown>, path);
  }
  const name = toolName.replace(/^mcp__brain(?:-ui)?__/, "");
  switch (name) {
    case "Write":
      return native(value, "file_path", ["content"]);
    case "Edit":
      return native(value, "file_path", ["new_string"]);
    case "MultiEdit":
      return write(
        Array.isArray(value.edits)
          ? value.edits.flatMap((edit, at) =>
              edit && typeof edit === "object" && text((edit as Record<string, unknown>).new_string)
                ? [
                    {
                      field: `edits[${at}].new_string`,
                      text: (edit as Record<string, string>).new_string,
                    },
                  ]
                : [],
            )
          : [],
        field(value, "file_path"),
      );
    case "NotebookEdit":
      return native(value, "notebook_path", ["new_source"]);
    case "write_file":
      return native(value, "path", ["content"]);
    case "edit_file":
      return native(value, "path", ["new_string"]);
    case "brain_add":
    case "brain_update":
      return brainWrite(value, field(value, "path") ?? field(value, "target"));
    case "brain_archive":
      return null;
    case "Bash":
    case "bash":
      return write(
        text(value.command) ? [{ field: "command", text: value.command }] : [],
        null,
        false,
      );
    default:
      return null;
  }
}

/** A text cut to `chars` UTF-16 units, never between the halves of a surrogate pair. */
function cut(value: string, chars: number): string {
  if (value.length <= chars) return value;
  const end = chars > 0 && /[\uD800-\uDBFF]/.test(value[chars - 1]!) ? chars - 1 : chars;
  return value.slice(0, end);
}

/**
 * The card's preview of a write (review F6): its fields as written, in
 * order, up to `GOOGLE_NOTE_LIMITS` (characters and fields); `omitted`
 * counts the characters past the bound. A write with no field of its own
 * (only a path) shows the path.
 */
export function notePreview(write: Pick<NoteWrite, "parts" | "path">): {
  preview: NotePart[];
  omitted: number;
} {
  const parts = write.parts.length
    ? write.parts
    : write.path
      ? [{ field: "path", text: write.path }]
      : [];
  const preview: NotePart[] = [];
  let room: number = GOOGLE_NOTE_LIMITS.previewChars,
    omitted = 0;
  for (const part of parts) {
    if (preview.length >= GOOGLE_NOTE_LIMITS.previewParts || room === 0) {
      omitted += part.text.length;
      continue;
    }
    const shown = cut(part.text, room);
    omitted += part.text.length - shown.length;
    room -= shown.length;
    preview.push({ field: cut(part.field, GOOGLE_NOTE_LIMITS.fieldChars) || "text", text: shown });
  }
  return { preview, omitted };
}

// ------------------------------------------------------------ the source line

/**
 * The source line (#5126; ruling 7, Nov 30 Q15), the only place a note may
 * carry Gmail ids, on its own line at the end of the note:
 *
 * `Source: Gmail, <sender's display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>, <viewUrl>`
 *
 * `Source: Gmail` and the thread are required; the display name, the date,
 * the subject, the message and the web link are each optional, in that
 * order. The display name holds no address and no double quote. The web link
 * is Gmail's own (`https://mail.google.com/`) and holds no address: a link
 * that does (a draft's does) is left out. Both are judged by `holdsAddress`
 * (`@schlessera/brain-common/internal/google-operations`), in every encoding
 * and nesting, the same judge that lets a read result's message carry its
 * link as `view_url` (`isGmailWebLink`), so the two never disagree about an
 * address. A note may end with more than one. `GOOGLE_NOTE_SOURCE_LINE` is
 * the format as the brief states it.
 */
const SOURCE_LINE =
  /^Source: Gmail(?:, (?!\d{4}-\d{2}-\d{2}(?:,|$))(?<sender>[^",\n][^"\n]{0,255}?))?(?:, (?<date>\d{4}-\d{2}-\d{2}))?(?:, "(?<subject>[^\n]{0,512})")?, thread (?<thread>[0-9a-f]{1,32})(?:, message (?<message>[0-9a-f]{1,32}))?(?:, (?<url>https:\/\/mail\.google\.com\/\S{0,2000}))?$/;
/** A line that means to be a source line: it starts with the format's opening words, in any case. */
const SOURCE_INTENT = /^\s*source\s*:\s*gmail\b/i;

type SourceProblem = "format" | "address" | "date" | "placement";
interface SourceLines {
  lines: Set<number>;
  problem: SourceProblem | null;
}

function validDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Which lines of `text` are valid source lines, and the first thing wrong with one that means to be. */
function sourceLines(lines: readonly string[]): SourceLines {
  const found = new Set<number>();
  let problem: SourceProblem | null = null;
  lines.forEach((line, index) => {
    if (!SOURCE_INTENT.test(line)) return;
    const match = SOURCE_LINE.exec(line.trim());
    const groups = match?.groups;
    if (!groups) {
      problem ??= "format";
      return;
    }
    // The one judge of an address in any encoding, the one a read result's view_url passed (#5612).
    if (
      (groups.sender && holdsAddress(groups.sender)) ||
      (groups.url && holdsAddress(groups.url))
    ) {
      problem ??= "address";
      return;
    }
    if (groups.date && !validDate(groups.date)) {
      problem ??= "date";
      return;
    }
    found.add(index);
  });
  // At the end: after the first source line, only blank lines and other source lines.
  const first = Math.min(...found);
  if (
    found.size > 0 &&
    lines.some((line, index) => index > first && !found.has(index) && line.trim() !== "")
  )
    problem ??= "placement";
  return { lines: found, problem };
}

// ------------------------------------------------------------ never in a note

/** Header lines only a raw message carries: two distinct ones at line starts are a raw header block. */
const RAW_HEADERS = [
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "received",
  "x-received",
  "dkim-signature",
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "authentication-results",
  "return-path",
  "delivered-to",
  "message-id",
  "x-gm-message-state",
  "x-google-smtp-source",
  "x-gm-features",
];
const HEADER_LINE = /^\s*([A-Za-z][A-Za-z0-9-]{1,40}):[ \t]/;
/** Gmail's metadata fields by name, as the API and this host's payloads spell them. */
const METADATA_NAMES =
  "labelIds|historyId|internalDate|attachmentIds?|label_ids|history_id|internal_date|attachment_ids?";
/**
 * One of them as a field (review F7): a `key: value` or `key = value` line,
 * also indented, quoted or in a list; a quoted JSON or YAML key anywhere; an
 * object's key after `{` or `,`. Prose that names one is the owner's.
 */
const METADATA_FIELD = new RegExp(
  `^[ \\t]*(?:>[ \\t]*)*(?:[-*+][ \\t]+)?["']?(?:${METADATA_NAMES})["']?[ \\t]*[:=]` +
    `|["'](?:${METADATA_NAMES})["'][ \\t]*:|[{,][ \\t]*(?:${METADATA_NAMES})[ \\t]*:`,
  "im",
);
/** A Gmail user label id. */
const USER_LABEL_ID = /(?<![A-Za-z0-9_])Label_[0-9]{1,24}(?![A-Za-z0-9_])/;
/** Tokens shaped like a Gmail thread or message id (eight or more hex digits), or a draft id. */
const ID_TOKEN = /(?<![0-9A-Za-z])(?:[0-9A-Fa-f]{8,32}|[A-Za-z][-:]?[0-9]{6,24})(?![0-9A-Za-z])/g;

function rawHeaders(lines: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const line of lines) {
    const name = HEADER_LINE.exec(line)?.[1]?.toLowerCase();
    if (name && RAW_HEADERS.includes(name)) seen.add(name);
  }
  return seen.size >= 2;
}

// ------------------------------------------------------------ the verdict

/** What the chat's record holds, as the check reads it. */
export interface NoteRecord {
  ids: ReadonlySet<string>;
  bodies: readonly Uint8Array[];
}

type NoteVerdict =
  | { kind: "clean" }
  /** Never in a note: refused with the guidance, no card. */
  | { kind: "refuse"; message: string }
  /** It repeats a mail from this chat: `words` of it, in runs of at least the threshold. */
  | { kind: "copy"; words: number };

/** What the model is told to write instead. */
export const GOOGLE_NOTE_GUIDANCE =
  `Save facts, a summary in your own words and short quotes (fewer than ${GOOGLE_NOTE_RUN_WORDS} words in a row) from mail into notes. ` +
  `To name the mail, end the note with one source line: ${GOOGLE_NOTE_SOURCE_LINE}. Each field but the thread is optional; a Gmail web link may follow unless it holds an address (a read result's view_url holds none). ` +
  "Gmail ids go only in that line.";

const NOTHING = "Nothing was written.";
const REFUSALS = {
  headers: `This write carries raw message headers, which never enter a note. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  metadata: `This write carries Gmail metadata (a label id, or a history id, internal date or attachment id field), which never enters a note. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  id: `This write carries a Gmail id from this chat outside a source line. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  format: `This write has a Gmail source line Brain cannot read. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  address: `This write has a Gmail source line holding an address; the display name and the web link must hold none, so leave such a link out. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  date: `This write has a Gmail source line whose date is not a calendar date. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
  placement: `This write has a Gmail source line that is not at the end of what it writes. ${NOTHING} ${GOOGLE_NOTE_GUIDANCE}`,
} as const;

/** How many of `words` lie in a window the chat's bodies also hold. */
function copiedWords(words: readonly string[], bodies: readonly Uint8Array[]): number {
  if (words.length < GOOGLE_NOTE_RUN_WORDS || bodies.length === 0) return 0;
  const starts = new Map<string, number[]>();
  for (let at = 0; at + GOOGLE_NOTE_RUN_WORDS <= words.length; at++) {
    const key = windowPrint(words, at).toString("hex");
    const list = starts.get(key);
    if (list) list.push(at);
    else starts.set(key, [at]);
  }
  const covered = new Uint8Array(words.length);
  for (const body of bodies) {
    const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    for (let offset = 0; offset + PRINT_BYTES <= view.length; offset += PRINT_BYTES) {
      const hits = starts.get(view.toString("hex", offset, offset + PRINT_BYTES));
      if (!hits) continue;
      for (const at of hits) covered.fill(1, at, at + GOOGLE_NOTE_RUN_WORDS);
      starts.delete(view.toString("hex", offset, offset + PRINT_BYTES));
    }
  }
  return covered.reduce((sum, bit) => sum + bit, 0);
}

/**
 * The rule on one write's texts, against the chat's record. What never enters
 * a note is checked text by text; a copy is looked for across all of `write`
 * in order, so a mail split over one write's fields (a capture's title and
 * content, a multi-edit's edits, a staged change's files) still counts, and
 * in each of `alone` on its own (a module tool's keys, #5612).
 */
export function judgeNoteWrite(
  write: readonly string[],
  record: NoteRecord,
  alone: readonly string[] = [],
): NoteVerdict {
  for (const value of [...write, ...alone]) {
    const lines = value.split(/\r\n|\r|\n/);
    if (rawHeaders(lines)) return { kind: "refuse", message: REFUSALS.headers };
    if (METADATA_FIELD.test(value) || USER_LABEL_ID.test(value))
      return { kind: "refuse", message: REFUSALS.metadata };
    const sources = sourceLines(lines);
    if (sources.problem) return { kind: "refuse", message: REFUSALS[sources.problem] };
    const outside = lines.filter((_line, index) => !sources.lines.has(index)).join("\n");
    for (const token of outside.match(ID_TOKEN) ?? []) {
      if (record.ids.has(idPrint(token))) return { kind: "refuse", message: REFUSALS.id };
    }
  }
  const copied = [write.flatMap(noteWords), ...alone.map(noteWords)].reduce(
    (sum, words) => sum + copiedWords(words, record.bodies),
    0,
  );
  return copied > 0 ? { kind: "copy", words: copied } : { kind: "clean" };
}
