/** Classifies a diff as a proof-system change: one that touches a path in the
 * ruled path set (`scripts/proof-system-paths.json`) or lowers, removes or adds
 * a test timeout or deadline. The serialized lane, the proof-policy epochs and
 * off-main qualification all read this classification (docs/decisions/ci-utility.md,
 * "Proof-system lane", answer 5).
 *
 * A timeout or deadline that is only raised is not a proof-system change
 * (#4191): a watchdog is a catch-all for the worst case, and raising one cannot
 * make a passing test fail (docs/decisions/ci-utility.md, "Test watchdogs are a
 * worst-case catch-all").
 *
 *   bun scripts/proof-system.ts classify --base <sha> --head <sha> [--json]
 *
 * A diff that cannot be computed throws; the command then exits nonzero and
 * never reports `false`. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as TypeScript from "typescript";
import { git } from "./lib/git";

export interface PathSet {
  paths: string[];
  timeoutCheckScope: string[];
}

export type Reason =
  | { kind: "path"; path: string; pattern: string }
  | {
      kind: "timeout-change";
      path: string;
      line: number;
      side: "head" | "base";
      signal: SignalKind;
      name: string;
      from: string | null;
      to: string | null;
    };

export interface Classification {
  schemaVersion: 1;
  base: string;
  head: string;
  proofSystem: boolean;
  reasons: Reason[];
}

export type SignalKind = "constant" | "option" | "call" | "test-argument";
interface Signal {
  kind: SignalKind;
  name: string;
  value: string;
}

const ROOT = join(import.meta.dir, "..");
export const PATH_SET_FILE = join(ROOT, "scripts", "proof-system-paths.json");

export function loadPathSet(file = PATH_SET_FILE): PathSet {
  return parsePathSet(readFileSync(file, "utf8"), file);
}

/** Validates the text of a path-set file; `file` only labels errors. */
export function parsePathSet(text: string, file: string): PathSet {
  const raw = JSON.parse(text);
  const list = (value: unknown, field: string): string[] => {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((x) => typeof x === "string" && x.length > 0)
    ) {
      throw new Error(`${file}: \`${field}\` must be a non-empty list of globs`);
    }
    return value;
  };
  return {
    paths: list(raw?.paths, "paths"),
    timeoutCheckScope: list(raw?.timeoutCheckScope, "timeoutCheckScope"),
  };
}

const firstMatch = (path: string, globs: string[]): string | undefined =>
  globs.find((glob) => new Bun.Glob(glob).match(path));

/** The ruled pattern a repository-relative path matches, if any. */
export function matchProofSystemPath(
  path: string,
  set: PathSet = loadPathSet(),
): string | undefined {
  return firstMatch(path, set.paths);
}

// Numeric expressions such as `5000`, `30_000`, `2.5` or `5 * 60 * 1000`.
const NUM = String.raw`\d[\d_]*(?:\.\d+)?(?:\s*[*+]\s*\d[\d_]*(?:\.\d+)?)*`;
const IDENT = String.raw`[A-Za-z_$][\w$]*`;
// A duration as a test writes it: the number, or the number inside the scaling
// helper (`watchdogMs`, scripts/test-deadlines.ts).
const DURATION = String.raw`(?:watchdogMs\(\s*${NUM}\s*\)|${NUM})`;
const TIMING = /timeout|deadline/i;
const norm = (value: string) => value.replace(/[\s_]/g, "");

/** A signal's normalized value split into what a direction can be read from. */
interface Magnitude {
  scaled: boolean;
  shape: string;
  numbers: number[];
  total: number | null;
}

/**
 * Reads a normalized value as a sum of products of numbers and opaque operands
 * (`30000`, `5*60*1000`, `Date.now()+5000`), optionally inside `watchdogMs(...)`.
 * Anything else (a conditional, a call with arguments, a subtraction) has no
 * readable magnitude.
 */
function magnitude(value: string): Magnitude | null {
  const helper = /^watchdogMs\((.*)\)$/.exec(value);
  const inner = helper ? helper[1]! : value;
  const operand = String.raw`(?:\d+(?:\.\d+)?|${IDENT}(?:\.${IDENT})*(?:\(\))?)`;
  if (!new RegExp(`^${operand}(?:[*+]${operand})*$`).test(inner)) return null;
  const numbers: number[] = [];
  const shape = inner.replace(/(?<![\w$.])\d+(?:\.\d+)?/g, (digits) => {
    numbers.push(Number(digits));
    return "#";
  });
  const total = /^[#*+]+$/.test(shape)
    ? inner
        .split("+")
        .reduce(
          (sum, term) =>
            sum + term.split("*").reduce((product, factor) => product * Number(factor), 1),
          0,
        )
    : null;
  return { scaled: Boolean(helper), shape, numbers, total };
}

/**
 * Whether `to` is certainly no shorter than `from`: the same or a larger
 * number, or the same expression with no number made smaller, and still read
 * through the scaling helper if it was. A direction that cannot be read is not
 * a raise.
 */
export function raisedOrEqual(from: string, to: string): boolean {
  const before = magnitude(from),
    after = magnitude(to);
  if (!before || !after || (before.scaled && !after.scaled)) return false;
  if (before.total !== null && after.total !== null) return after.total >= before.total;
  return (
    before.shape === after.shape &&
    after.numbers.every((number, index) => number >= before.numbers[index]!)
  );
}

/** `text` up to its first unbalanced closing bracket or unclosed quote: the
 * end of a parameter default (`timeout = 15_000) {`), a destructured default
 * (`timeout = 5 }`) or an assignment written inside a string (`"t = 5"`). */
function balanced(text: string): string {
  let depth = 0;
  let quote: { char: string; at: number } | undefined;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote.char) quote = undefined;
    } else if ("'\"`".includes(char)) quote = { char, at: index };
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char) && --depth < 0) return text.slice(0, index);
  }
  return quote ? text.slice(0, quote.at) : text;
}

/** The timeout and deadline values one source line declares, read syntactically. */
export function timeoutSignals(line: string): Signal[] {
  const signals: Signal[] = [];
  // `const RESTART_DEADLINE_MS = 30_000`, `let fooTimeout: number = A ? 1 : 2`.
  // A type annotation never spans a bracket, and the value is read ahead
  // without consuming it, so an assignment after a parameter or inside a value
  // (`ready = () => { const deadline = Date.now() + 5000; }`) is read too (#5664).
  for (const m of line.matchAll(
    new RegExp(String.raw`\b(${IDENT})\s*(?::\s*[^=;,(){}]+?)?\s*=(?![=>])(?=\s*([^;,]*))`, "g"),
  )) {
    const value = balanced(m[2]!);
    if (TIMING.test(m[1]!) && /\d/.test(value))
      signals.push({ kind: "constant", name: m[1]!, value: norm(value) });
  }
  // `{ timeout: 5000 }`, `deadlineMs: 2_000`.
  for (const m of line.matchAll(
    new RegExp(String.raw`\b(${IDENT})\s*:\s*(${DURATION})(?![\w.])`, "g"),
  )) {
    if (TIMING.test(m[1]!)) signals.push({ kind: "option", name: m[1]!, value: norm(m[2]!) });
  }
  // `setDefaultTimeout(5000)`, `jest.setTimeout(5000)`, `this.timeout(5000)`.
  for (const m of line.matchAll(
    new RegExp(
      String.raw`\b((?:${IDENT}\.)*(?:setDefaultTimeout|setTimeout|timeout))\s*\(\s*(${DURATION})\s*\)`,
      "g",
    ),
  )) {
    signals.push({ kind: "call", name: m[1]!, value: norm(m[2]!) });
  }
  return signals;
}

/** Registrations whose deadline is a positional argument, and its index. */
const REGISTRATIONS: Record<string, number> = {
  test: 2,
  it: 2,
  describe: 2,
  beforeAll: 1,
  afterAll: 1,
  beforeEach: 1,
  afterEach: 1,
};
const SCRIPT = /\.(?:[cm]?[jt]sx?)$/;

/** One Bun test, suite or hook registration and its positional deadline. */
export interface Registration {
  /** The registration's identity: its enclosing registrations, callee, title and ordinal. */
  key: string;
  name: string;
  /** The normalized deadline argument, or null when it has none. */
  value: string | null;
  /** The 1-based line of the deadline argument, or of the call when it has none. */
  line: number;
}

/**
 * The Bun test, suite and hook registrations one source declares, read from
 * its syntax tree rather than line by line (#5634). A registration keeps its
 * identity however the formatter wraps it, and a timer nested in its body
 * (`setTimeout(resolve, 0)`) is never read as its deadline.
 */
export function registrationDeadlines(source: string, file: string): Registration[] {
  // Loaded on demand: most callers classify diffs without a test file.
  const ts: typeof TypeScript = require("typescript");
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const duration = new RegExp(`^${DURATION}$`);
  const compact = (node: TypeScript.Node) => node.getText(tree).replace(/\s/g, "");
  const registrations: Registration[] = [];
  const visit = (node: TypeScript.Node, scope: string, ordinals: Map<string, number>): void => {
    if (ts.isCallExpression(node) && !ts.isCallExpression(node.parent)) {
      // The callee chain, such as `test.each(rows)` or `it.skipIf(slow)`, down to its root name.
      const members: string[] = [];
      let callee: TypeScript.Expression = node.expression;
      while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee)) {
        if (ts.isPropertyAccessExpression(callee)) {
          members.unshift(callee.name.text);
          callee = callee.expression;
        } else {
          members.unshift("()");
          callee = callee.expression;
        }
      }
      const name = ts.isIdentifier(callee) ? callee.text : undefined;
      const index = name === undefined ? undefined : REGISTRATIONS[name];
      if (name !== undefined && index !== undefined) {
        const [first] = node.arguments;
        const title =
          index === 1 || !first
            ? ""
            : ts.isStringLiteralLike(first)
              ? JSON.stringify(first.text)
              : compact(first);
        const base = `${scope}/${[name, ...members].join(".")}(${title})`;
        const ordinal = ordinals.get(base) ?? 0;
        ordinals.set(base, ordinal + 1);
        const key = `${base}#${ordinal}`;
        const argument = node.arguments[index];
        const value = argument && duration.test(compact(argument)) ? norm(compact(argument)) : null;
        const at = argument ?? node;
        registrations.push({
          key,
          name,
          value,
          line: tree.getLineAndCharacterOfPosition(at.getStart(tree)).line + 1,
        });
        const inner = new Map<string, number>();
        node.forEachChild((child) => visit(child, key, inner));
        return;
      }
    }
    node.forEachChild((child) => visit(child, scope, ordinals));
  };
  visit(tree, "", new Map());
  return registrations;
}

interface DiffLine {
  side: "head" | "base";
  line: number;
  text: string;
  edit: boolean;
  hunk: number;
}

/** Added and removed lines of a `git diff --unified=0` patch for one file.
 * `edit` marks a line whose hunk both removes and adds lines, i.e. rewrites
 * existing lines rather than only inserting or deleting them. `hunk` numbers
 * the hunk a line belongs to. */
export function changedLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let base = 0,
    head = 0,
    hunk: DiffLine[] | null = null,
    hunks = 0;
  const flush = () => {
    if (!hunk) return;
    const edit = hunk.some((l) => l.side === "base") && hunk.some((l) => l.side === "head");
    for (const line of hunk) lines.push({ ...line, edit });
  };
  for (const text of patch.split("\n")) {
    const header = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      flush();
      base = Number(header[1]);
      head = Number(header[2]);
      hunk = [];
      hunks++;
      continue;
    }
    if (!hunk) continue;
    if (text.startsWith("-"))
      hunk.push({ side: "base", line: base++, text: text.slice(1), edit: false, hunk: hunks });
    else if (text.startsWith("+"))
      hunk.push({ side: "head", line: head++, text: text.slice(1), edit: false, hunk: hunks });
  }
  flush();
  return lines;
}

type Located = Signal & { line: number; edit: boolean; hunk: number };

/** Timeout or deadline signals that are lowered, removed or added between the
 * removed and added lines of one file. A signal moved unchanged within the
 * file is not a change; a changed value is reported once, at its head line,
 * with both values.
 *
 * A value rewritten in place to one that is certainly no shorter is a raised
 * watchdog and is not reported (#4191, `raisedOrEqual`). In place means the
 * same hunk: a value that disappears from one test while a larger one appears
 * in another is a removal and an addition, never a raise.
 *
 * Only existing budgets count: an unmatched signal is a change when its hunk
 * rewrites existing lines, or when it is a file-wide default call
 * (`setDefaultTimeout(N)`) inserted into or deleted from a file present on both
 * sides. A new test or file that sets its own timeout, or a deleted one, does
 * not change any existing test's timeout. */
export function timeoutChanges(
  patch: string,
  path: { base: string; head: string },
  existing = true,
  registrations?: { base: Registration[]; head: Registration[] },
): Reason[] {
  const removed: Located[] = [],
    added: Located[] = [];
  const lines = changedLines(patch);
  for (const line of lines) {
    for (const signal of timeoutSignals(line.text)) {
      (line.side === "base" ? removed : added).push({
        ...signal,
        line: line.line,
        edit: line.edit,
        hunk: line.hunk,
      });
    }
  }
  const deadlines = registrations ? registrationChanges(registrations, path, lines) : undefined;
  if (deadlines) {
    removed.push(...deadlines.removed);
    added.push(...deadlines.added);
  }
  const key = (s: Signal) => `${s.kind}\0${s.name}\0${s.value}`;
  const unmatchedAdded = added.filter((signal) => {
    const index = removed.findIndex((other) => key(other) === key(signal));
    if (index < 0) return true;
    removed.splice(index, 1);
    return false;
  });
  const counts = (signal: Located) => signal.edit || (existing && signal.kind === "call");
  const reasons: Reason[] = unmatchedAdded.filter(counts).flatMap((signal): Reason[] => {
    const partner = (sameHunk: boolean) =>
      removed.findIndex(
        (other) =>
          counts(other) &&
          other.kind === signal.kind &&
          other.name === signal.name &&
          (!sameHunk || other.hunk === signal.hunk),
      );
    const inPlace = partner(true),
      index = inPlace < 0 ? partner(false) : inPlace;
    const previous = index < 0 ? null : removed.splice(index, 1)[0]!.value;
    if (inPlace >= 0 && raisedOrEqual(previous!, signal.value)) return [];
    return [
      {
        kind: "timeout-change",
        path: path.head,
        line: signal.line,
        side: "head",
        signal: signal.kind,
        name: signal.name,
        from: previous,
        to: signal.value,
      },
    ];
  });
  if (deadlines) reasons.push(...deadlines.reasons);
  for (const signal of removed.filter(counts)) {
    reasons.push({
      kind: "timeout-change",
      path: path.base,
      line: signal.line,
      side: "base",
      signal: signal.kind,
      name: signal.name,
      from: signal.value,
      to: null,
    });
  }
  return reasons;
}

/**
 * Compares the deadlines of registrations present on both sides by identity,
 * so a rewrapped call keeps its deadline and a removed or lowered one is found
 * on any line (#5634). A raise follows the watchdog ruling (`raisedOrEqual`).
 * A registration on one side only (a new, deleted or retitled test) is handed
 * back as a line signal when its deadline sits on a changed line, so the
 * hunk rules of `timeoutChanges` decide it as before.
 */
function registrationChanges(
  registrations: { base: Registration[]; head: Registration[] },
  path: { base: string; head: string },
  lines: DiffLine[],
): { reasons: Reason[]; removed: Located[]; added: Located[] } {
  const changed = new Map(lines.map((line) => [`${line.side}:${line.line}`, line]));
  const heads = new Map(registrations.head.map((entry) => [entry.key, entry]));
  const matched = new Set<string>();
  const reasons: Reason[] = [];
  const removals: Reason[] = [];
  const reason = (
    entry: Registration,
    side: "head" | "base",
    from: string | null,
    to: string | null,
  ): Reason => ({
    kind: "timeout-change",
    path: side === "head" ? path.head : path.base,
    line: entry.line,
    side,
    signal: "test-argument",
    name: entry.name,
    from,
    to,
  });
  for (const before of registrations.base) {
    const after = heads.get(before.key);
    if (!after) continue;
    matched.add(before.key);
    if (before.value === after.value) continue;
    if (after.value === null) removals.push(reason(before, "base", before.value, null));
    else if (before.value === null || !raisedOrEqual(before.value, after.value))
      reasons.push(reason(after, "head", before.value, after.value));
  }
  const unmatched = (entries: Registration[], side: "head" | "base"): Located[] =>
    entries.flatMap((entry) => {
      const line = changed.get(`${side}:${entry.line}`);
      if (matched.has(entry.key) || entry.value === null || !line) return [];
      return [
        {
          kind: "test-argument",
          name: entry.name,
          value: entry.value,
          line: entry.line,
          edit: line.edit,
          hunk: line.hunk,
        },
      ];
    });
  return {
    reasons: [...reasons, ...removals],
    removed: unmatched(registrations.base, "base"),
    added: unmatched(registrations.head, "head"),
  };
}

function resolveCommit(cwd: string, rev: string): string {
  if (!rev || rev.startsWith("-")) throw new Error(`Invalid revision: ${JSON.stringify(rev)}`);
  return git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], {
    quotePath: false,
  }).trim();
}

interface Change {
  base: string;
  head: string;
  existing: boolean;
}

function changedFiles(cwd: string, base: string, head: string): Change[] {
  const fields = git(
    cwd,
    ["diff", "--name-status", "-z", "-M", "--no-ext-diff", base, head, "--"],
    { quotePath: false },
  ).split("\0");
  if (fields.at(-1) === "") fields.pop();
  const changes: Change[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]!;
    if (/^[RC]/.test(status)) {
      changes.push({ base: fields[i]!, head: fields[i + 1]!, existing: status.startsWith("R") });
      i += 2;
    } else if (/^[AMDT]$/.test(status)) {
      changes.push({
        base: fields[i]!,
        head: fields[i]!,
        existing: status === "M" || status === "T",
      });
      i += 1;
    } else throw new Error(`Unrecognised git diff status ${JSON.stringify(status)}`);
  }
  return changes;
}

/** Both sides' registrations of a script whose changed lines could touch a deadline. */
function registrationsOf(
  cwd: string,
  base: string,
  head: string,
  change: Change,
  patch: string,
): { base: Registration[]; head: Registration[] } | undefined {
  if (!SCRIPT.test(change.base) || !SCRIPT.test(change.head)) return undefined;
  // Every deadline change adds or removes a line holding a digit.
  if (!changedLines(patch).some((line) => /\d/.test(line.text))) return undefined;
  const read = (rev: string, file: string) =>
    registrationDeadlines(git(cwd, ["show", `${rev}:${file}`], { quotePath: false }), file);
  return { base: read(base, change.base), head: read(head, change.head) };
}

export interface ClassifyOptions {
  cwd?: string;
  pathSet?: PathSet;
}

/** Whether `base..head` is a proof-system change, and why. Throws whenever the
 * diff cannot be computed, so a caller never mistakes a failure for `false`. */
export function classify(
  base: string,
  head: string,
  options: ClassifyOptions = {},
): Classification {
  const cwd = options.cwd ?? process.cwd();
  const set = options.pathSet ?? loadPathSet();
  const baseSha = resolveCommit(cwd, base),
    headSha = resolveCommit(cwd, head);
  const reasons: Reason[] = [];
  const seen = new Set<string>();
  const changes = changedFiles(cwd, baseSha, headSha);
  for (const change of changes) {
    for (const path of new Set([change.base, change.head])) {
      const pattern = matchProofSystemPath(path, set);
      if (pattern && !seen.has(path)) {
        seen.add(path);
        reasons.push({ kind: "path", path, pattern });
      }
    }
  }
  for (const change of changes) {
    if (
      !firstMatch(change.base, set.timeoutCheckScope) &&
      !firstMatch(change.head, set.timeoutCheckScope)
    )
      continue;
    const patch = git(
      cwd,
      [
        "diff",
        "--unified=0",
        "-M",
        "--no-color",
        "--no-ext-diff",
        "--text",
        baseSha,
        headSha,
        "--",
        ...new Set([`:(literal)${change.base}`, `:(literal)${change.head}`]),
      ],
      { quotePath: false },
    );
    reasons.push(
      ...timeoutChanges(
        patch,
        change,
        change.existing,
        change.existing ? registrationsOf(cwd, baseSha, headSha, change, patch) : undefined,
      ),
    );
  }
  return {
    schemaVersion: 1,
    base: baseSha,
    head: headSha,
    proofSystem: reasons.length > 0,
    reasons,
  };
}

export function formatClassification(result: Classification): string {
  const lines = [
    `${result.proofSystem ? "proof-system change" : "not a proof-system change"} (${result.base.slice(0, 12)}..${result.head.slice(0, 12)})`,
  ];
  for (const reason of result.reasons) {
    lines.push(
      reason.kind === "path"
        ? `  path ${reason.path} (matches ${reason.pattern})`
        : `  timeout-change ${reason.path}:${reason.line} (${reason.side}) ${reason.name} ${reason.from ?? "(none)"} -> ${reason.to ?? "(none)"}`,
    );
  }
  return lines.join("\n");
}

const USAGE = "usage: bun scripts/proof-system.ts classify --base <sha> --head <sha> [--json]";

export function main(
  argv: string[],
  cwd = process.cwd(),
): { code: number; stdout: string; stderr: string } {
  const [command, ...rest] = argv;
  const options: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--json") json = true;
    else if ((arg === "--base" || arg === "--head") && rest[i + 1] !== undefined)
      options[arg.slice(2)] = rest[++i]!;
    else
      return { code: 2, stdout: "", stderr: `Unknown argument ${JSON.stringify(arg)}\n${USAGE}\n` };
  }
  if (command !== "classify" || !options.base || !options.head)
    return { code: 2, stdout: "", stderr: `${USAGE}\n` };
  try {
    const result = classify(options.base, options.head, { cwd });
    return {
      code: 0,
      stdout: `${json ? JSON.stringify(result, null, 2) : formatClassification(result)}\n`,
      stderr: "",
    };
  } catch (error) {
    return {
      code: 1,
      stdout: "",
      stderr: `proof-system: cannot classify ${options.base}..${options.head}: ${(error as Error).message}\n`,
    };
  }
}

if (import.meta.main) {
  const { code, stdout, stderr } = main(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(code);
}
