// Symbol-only code citations throughout docs/ (Re-ruling 1,
// docs/decisions/symbol-citations.md).
//
//   bun scripts/checks/check-citations.ts          # report every citation's state; `bun run lint` runs this
//   bun scripts/checks/check-citations.ts --write  # convert anchored `path:line` citations to symbol-only form
//
// A line number goes stale silently: after a PR inserts lines above it, the
// pointer names the neighbouring code and a reader who follows it is told
// something confidently wrong. So a record names the symbol and the file, and
// no line:
//
//   (`enforcementHook`, `packages/ui-backend-claude/src/permission-hooks.ts`)
//
// The anchor is the code span immediately before the path, joined to it by a
// comma. The check passes while the file exists and contains the anchor, so
// it holds as code moves within a file and fails when the symbol is renamed or
// deleted, or the file moves. It runs on every PR.
//
// A `path:line` into a live tree file fails, as does a line fragment in a link,
// unless it is a GitHub permalink pinned to a full 40-character commit SHA:
// historical "before" evidence that cannot drift. What the check cannot verify
// (a dependency's installed source, code a record describes as it was) is a
// failure unless it is listed in `CITATION_EXCEPTIONS` with its reason. A
// citation of a private repository fails, whatever an exception says.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { git } from "../lib/git";

export const ROOT = resolve(import.meta.dir, "../..");

/**
 * A file name a citation can use: anything with an extension, or one of the
 * conventional extensionless build files.
 */
const FILE = "(?:[\\w@.-]+/)*(?:[\\w@-][\\w@.-]*\\.[A-Za-z][A-Za-z0-9]*|[A-Z][A-Za-z]*file)";

/** `path:12`, `path:12-40`, `path:12,40-44`, or `:12` continuing the last path. */
const CITATION = new RegExp(`^(${FILE})?:(\\d+(?:-\\d+)?(?:,\\s*\\d+(?:-\\d+)?)*)$`);

/**
 * Anything inside a span that names a line of a file in ANY spelling the
 * strict pattern does not read — `[brain-ui] Dockerfile:12`, `a.ts:12:3`,
 * `a.ts: 12`, `a.ts:2–4`, `"a.ts:2"`, a URL with `#L12` — so it is reported
 * rather than skipped. Matched as "contains", not by shape: a file name (a
 * dot extension, a path, or a `*file`) then a colon and a digit, or `#L` and a
 * digit. CSS such as `flex:1 1 auto` has no file name before its colon.
 */
const LOOSE_CITATION =
  /(?:[\w-]?\.[A-Za-z]\w*|\/[\w.-]+|[A-Z][A-Za-z]*file|\b[A-Z][A-Z0-9_-]{2,})\s*:\s*\d|#L\d/;

/**
 * `[repo] path:12` — a citation into another repository. Only the public
 * repositories of the open-source project may be cited that way (#303); a
 * public record never cites the maintainer's private instance (AGENTS.md,
 * "The five repositories"). Read loosely, so a respelling (`[[brain]]`,
 * `[Schlessera/Brain-UI]`, a path with a space, a URL) is judged rather than
 * slipping through as some other kind of span.
 */
const EXTERNAL_CITATION = /^\[+([^\]]*)\]+\s*\(?\s*(\S.*?(?::\s*\d|#L\d).*?)\)?$/;

/** A path inside the named repository, and its lines: `scripts/a b.sh:4-9`. */
const EXTERNAL_PATH = /^([^:]+?):(\d+(?:\s*[-,]\s*\d+)*)$/;

/** The repositories a `[repo] path:line` citation may name. */
const CITABLE_REPOS = new Set(["brain-template", "brain-hosting-template"]);

/**
 * The repository a bracket names, or undefined when it names none of the
 * project's: `[Schlessera/Brain-UI]`, `[ brain-ui ]` and
 * `[https://github.com/schlessera/brain-ui.git/]` are one repository, while
 * `[data-x]` and `[server]` are CSS and log text, not a repository.
 */
function repoIdentity(prefix: string): string | undefined {
  const id = prefix
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/|git@)?(?:www\.)?(?:github\.com[/:])?(?:schlessera\/)?/, "")
    .replace(/(?:\.git)?\/*$/, "");
  return /^brain(?:-[a-z0-9-]+)?$/.test(id) ? id : undefined;
}

/** A span that is only a path: the second half of a symbol-only citation. */
const PATH_ONLY = new RegExp(`^(${FILE})$`);

/**
 * A path a record can only mean as a file: it has a directory, or a source or
 * document extension. `process.env` or `e.g` spelled in a span after a comma
 * are not files, so a name without either counts only when the tree has it.
 */
const FILE_LIKE =
  /\/|\.(?:[cm]?[jt]sx?|jsonl?|jsonc|md|mdx|ya?ml|toml|sh|py|css|html|sql|txt|lock|png|svg|jpe?g|webp|gif|ico|woff2?|wasm|xml|csv)$/;

/**
 * A GitHub permalink pinned to a full commit SHA. Its line fragment names a
 * line of that commit, which never moves.
 */
const PINNED_URL = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|tree)\/[0-9a-f]{40}\//i;

/** A span that names a file: `a.ts` in `a.ts`, `b.ts` is a list item, while `redMain.name` is code. */
function isFileName(span: string): boolean {
  return PATH_ONLY.test(span) && FILE_LIKE.test(span);
}

/**
 * A span shaped like a path, a directory or a glob (`notes/voyage-*`,
 * `.git/config`, `.mcp.json`, `/docs/`, `kit/Side Rail.dc.html`) is an item of
 * a file list, never an anchor. Quoted routes and CSS selectors (`"/ws"`,
 * `.bk-plink-label`) still anchor.
 */
const PATH_OR_GLOB =
  /^(?=[\w@.*{},\/-]+$)(?:[^/]+\/|.*\*|\.[\w-]+\.|.*\/$)|^[\w@.-]+\/[^"'`()]*\.[A-Za-z]\w*$/;

/** A citation anywhere in prose, outside a code span. */
const BARE_CITATION = new RegExp(
  `(?<![\\w\`/.-])(${FILE}|[\\w@.-]+/[\\w@./-]*[\\w@-]|[A-Z][A-Z0-9_-]+|\\.[\\w.-]+)[ \\t]*:[ \\t]*\\n?[ \\t]*\\d+`,
  "g",
);

/**
 * A `#L12` line fragment anywhere in prose — an inline or reference link, an
 * HTML `href` in any spelling, an autolink, a bare path — which cannot carry
 * an anchor either.
 */
const LINE_LINK = /([^\s"'<>()[\]`]+)#L\d+/gi;

interface Citation {
  /** The record, repo-relative. */
  doc: string;
  /** 1-based line in the record where the citation span starts. */
  line: number;
  /** The citation as written, without backticks. */
  text: string;
  /** The path as written, or the path it continues for a bare `:12`. */
  path: string | undefined;
  ranges: { start: number; end: number }[];
  /** The code span immediately before it, joined by a comma. */
  anchor: string | undefined;
  /** Written outside a code span, so it cannot carry an anchor. */
  bare?: boolean;
  /** A span that cites a line in a shape this check cannot read. */
  unreadable?: boolean;
  /** For an extensionless `name:12`: the name, which must be a file to count. */
  fileName?: string;
  /** For `[repo] path:12`: the other repository it cites. */
  repo?: string;
  /** A symbol-only citation: an anchor and a path, no line. */
  symbol?: boolean;
  /** The path as the span spells it, which `--write` keeps when it drops the lines. */
  writtenPath?: string;
  /** Exact character span (including backticks) in the original record body, when parsed from a code span. */
  spanStart?: number;
  spanEnd?: number;
}

type Verdict =
  /** A symbol-only citation whose file contains its anchor. */
  | { kind: "anchored"; file: string }
  /** A line link into a GitHub permalink pinned to a full commit SHA: history, accepted. */
  | { kind: "pinned"; url: string }
  /** A `path:line` into a live tree file. `found` lists the lines holding its anchor, if it has one. */
  | { kind: "line"; file: string; found: number[] }
  /** A symbol-only citation whose file no longer contains its anchor. */
  | { kind: "missing"; file: string }
  /** Cites a public repository of the project: accepted, not verifiable here. */
  | { kind: "external"; repo: string }
  /** Cites a private repository: never accepted, whatever an exception says. */
  | { kind: "private"; repo: string; reason: string }
  | { kind: "unanchored"; reason: string }
  | { kind: "unresolved"; reason: string };

/** Fenced blocks blanked to same-length spaces, so both line numbers and character offsets survive. */
function withoutFences(body: string): string {
  const lines = body.split("\n");
  let fence: string | undefined;
  return lines
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
        return " ".repeat(line.length);
      }
      if (marker) {
        fence = marker;
        return " ".repeat(line.length);
      }
      return line;
    })
    .join("\n");
}

/** Every citation in one record, in order. */
export function parseCitations(doc: string, body: string): Citation[] {
  const text = withoutFences(body);
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
  const citations: Citation[] = [];
  // Code spans, with what separates each from the one before it.
  // A span may wrap onto the next line, as markdown allows, but not across a
  // blank one.
  const spans = [...text.matchAll(/`((?:[^`\n]|\n(?![ \t]*\n))+)`/g)];
  // Every span's text normalised once, the same way for the span and for its
  // neighbours. A wrap right after the colon (`hooks.ts:` then `12`) is still
  // one citation.
  const contents = spans.map((span) =>
    span[1]
      .replace(/:[ \t]*\n\s*(?=\d)/g, ":")
      .replace(/\s+/g, " ")
      .trim(),
  );
  /** Whether a span is a citation, or a line number continuing one. */
  const citationish: boolean[] = [];
  let lastPath: string | undefined;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    const content = contents[i];
    const match = content.match(CITATION);
    // A line number right after a citation, joined by `/` or a comma
    // (`chat-store.ts:364`/`228`, and any chain of them), is another line of
    // that file in a shape the check cannot anchor. So is a `:12:3` with a
    // column. Both are reported, not skipped.
    const before = spans[i - 1];
    const continuesCitation =
      /^:?\d+(?:\s*[-,:\u2013\u2014]\s*\d+)*$/.test(content) &&
      before !== undefined &&
      citationish[i - 1] &&
      /^\s*\)?\s*(?:\/|,|and)\s*$/.test(text.slice(before.index! + before[0].length, span.index));
    // Any other span that starts with a colon and a line number: `:4:2`,
    // `: 20`, `:20–24`.
    const lineWithColumn = !match && /^:\s*\d/.test(content);
    citationish[i] =
      Boolean(match) || continuesCitation || lineWithColumn || LOOSE_CITATION.test(content);
    const external = content.match(EXTERNAL_CITATION);
    const repo = external ? repoIdentity(external[1]) : undefined;
    if (external && repo !== undefined) {
      citationish[i] = true;
      const target = external[2].trim().match(EXTERNAL_PATH);
      citations.push({
        doc,
        line: lineAt(span.index!),
        text: content,
        path: target?.[1],
        ranges: [],
        anchor: undefined,
        repo,
      });
      continue;
    }
    if (!match && (continuesCitation || lineWithColumn)) {
      citations.push({
        doc,
        line: lineAt(span.index!),
        text: content,
        path: undefined,
        ranges: [],
        anchor: undefined,
        unreadable: true,
      });
      continue;
    }
    if (!match) {
      // `anchor`, `path`: a symbol-only citation. A span that is itself a path
      // or a citation is not an anchor: `a.ts`, `b.ts` is a list of files.
      const symbolPath = content.match(PATH_ONLY)?.[1];
      const previous = spans[i - 1];
      if (symbolPath && previous) {
        const between = text.slice(previous.index! + previous[0].length, span.index);
        const candidate = contents[i - 1];
        if (
          /^,\s*$/.test(between) &&
          !citationish[i - 1] &&
          !isFileName(candidate) &&
          !PATH_OR_GLOB.test(candidate)
        ) {
          citations.push({
            doc,
            line: lineAt(span.index!),
            text: content,
            path: symbolPath,
            ranges: [],
            anchor: candidate,
            symbol: true,
            spanStart: span.index!,
            spanEnd: span.index! + span[0].length,
          });
          continue;
        }
      }
      // Something that cites a line but is not a shape this check reads —
      // `[brain-ui] scripts/entrypoint.sh:59-85`, a path with a space — is
      // reported, not skipped.
      // A lowercase extensionless name (`post-commit:12`) cannot be told
      // from CSS (`flex-shrink:0`) by shape, so it is kept as a candidate and
      // reported only if a file in the tree has that name.
      const bareName = content.match(/^([\w@-]+)\s*:\s*\d+(?:\s*[-,\u2013]\s*\d+)*$/)?.[1];
      // A URL's host and port are not a file and a line.
      // Nor is a bare `host.tld:port` (`CONNECT to api.github.com:443`).
      const withoutHosts = content
        .replace(/[a-z][\w+.-]*:\/\/[^/\s#?]*/gi, "//host")
        .replace(/\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|ai)(?=:\d)/gi, "host");
      const loose = LOOSE_CITATION.test(withoutHosts);
      if (loose || bareName) {
        citations.push({
          doc,
          line: lineAt(span.index!),
          text: content,
          path: undefined,
          ranges: [],
          anchor: undefined,
          unreadable: true,
          ...(loose ? {} : { fileName: bareName }),
        });
      }
      continue;
    }
    const path = match[1] ?? lastPath;
    if (match[1]) lastPath = match[1];
    const ranges = match[2].split(",").map((part) => {
      const [start, end] = part.trim().split("-").map(Number);
      return { start, end: end ?? start };
    });
    let anchor: string | undefined;
    const previous = spans[i - 1];
    if (previous) {
      const between = text.slice(previous.index! + previous[0].length, span.index);
      const candidate = contents[i - 1];
      if (/^,\s*$/.test(between) && !CITATION.test(candidate)) anchor = candidate;
    }
    citations.push({
      doc,
      line: lineAt(span.index!),
      text: span[1].replace(/\s+/g, " ").trim(),
      path,
      ranges,
      anchor,
      writtenPath: path,
      spanStart: span.index!,
      spanEnd: span.index! + span[0].length,
    });
  }
  // Citations written in prose, outside any code span.
  const prose = text.replace(/`((?:[^`\n]|\n(?![ \t]*\n))+)`/g, (span) =>
    span.replace(/[^\n]/g, " "),
  );
  for (const match of [...prose.matchAll(BARE_CITATION), ...prose.matchAll(LINE_LINK)]) {
    citations.push({
      doc,
      line: lineAt(match.index!),
      text: match[0],
      path: match[1],
      ranges: [],
      anchor: undefined,
      bare: true,
    });
  }
  return citations.sort((a, b) => a.line - b.line);
}

/** The files a citation can resolve into, and their lines. */
export interface Tree {
  files: string[];
  lines(file: string): string[];
}

let workingTree: Tree | undefined;

/** One checkout, read on demand. */
function repoTree(rootDir: string = ROOT): Tree {
  if (rootDir === ROOT && workingTree) return workingTree;
  const cache = new Map<string, string[]>();
  const built: Tree = {
    files: walkRepo(rootDir),
    lines(file) {
      if (!cache.has(file)) cache.set(file, readFileSync(join(rootDir, file), "utf8").split("\n"));
      return cache.get(file)!;
    },
  };
  if (rootDir === ROOT) workingTree = built;
  return built;
}

/**
 * The files git would show: tracked, plus new files not yet ignored. Build
 * output and `node_modules` are not citable and must not make a short path
 * ambiguous.
 */
function walkRepo(rootDir: string = ROOT): string[] {
  const out = git(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    error: (_args, _code, stderr) => `git ls-files failed: ${stderr}`,
  });
  const files = out.split("\0").filter(Boolean);
  // `--cached` still lists a file deleted in the working tree.
  return [...new Set(files)].filter((file) => existsSync(join(rootDir, file)));
}

interface TreeIndex {
  fileSet: Set<string>;
  bySuffix: Map<string, string[]>;
}

function indexTree(files: readonly string[]): TreeIndex {
  const fileSet = new Set(files);
  const bySuffix = new Map<string, string[]>();
  const add = (key: string, file: string) => {
    let list = bySuffix.get(key);
    if (!list) bySuffix.set(key, (list = []));
    list.push(file);
  };
  for (const file of files) {
    add(file, file);
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      add(file.slice(slash + 1), file);
    }
  }
  return { fileSet, bySuffix };
}

/**
 * The repo file a cited path names.
 *
 * A full path resolves as written. A shortened one (`permission-hooks.ts`,
 * `ws/turns.ts`) resolves when exactly one file in the tree ends with it, or
 * when the record has already cited exactly one such file in full. Anything
 * else is unresolved — never a guess.
 */
function resolveCitedPath(
  path: string,
  citedInDoc: string[],
  tree: Tree = repoTree(),
  index: TreeIndex = indexTree(tree.files),
): { file: string } | { reason: string } {
  if (index.fileSet.has(path)) return { file: path };
  const suffix = (file: string) => file === path || file.endsWith(`/${path}`);
  const inDoc = [
    ...new Set(citedInDoc.filter((cited) => index.fileSet.has(cited) && suffix(cited))),
  ];
  if (inDoc.length === 1) return { file: inDoc[0] };
  const candidates = index.bySuffix.get(path) ?? [];
  if (candidates.length === 1) return { file: candidates[0] };
  if (candidates.length === 0) return { reason: `no file in the tree ends with ${path}` };
  return { reason: `${path} is ambiguous: ${candidates.slice(0, 4).join(", ")}` };
}

/** An anchor has to be able to tell one line from another. */
function anchorTooWeak(anchor: string): boolean {
  return anchor.trim().length < 4 || !/[A-Za-z0-9]/.test(anchor);
}

/**
 * A line link's verdict when it is a GitHub permalink: pinned history is
 * accepted unless it points into a private repository, which never is.
 */
function pinnedLink(text: string): Verdict | undefined {
  const url = text.match(/https?:\/\/\S+/)?.[0];
  const pinned = url?.match(PINNED_URL);
  if (!url || !pinned) return undefined;
  const repo = pinned[1]!.toLowerCase() === "schlessera" ? repoIdentity(pinned[2]!) : undefined;
  if (repo !== undefined && repo !== "brain-kit" && !CITABLE_REPOS.has(repo)) {
    return {
      kind: "private",
      repo,
      reason: `links ${repo}, which is not a public repository of the project; a public record never cites one`,
    };
  }
  return { kind: "pinned", url };
}

/** Where a citation stands against the tree. */
function checkCitation(
  citation: Citation,
  citedInDoc: string[],
  tree: Tree = repoTree(),
  index?: TreeIndex,
): Verdict {
  if (citation.bare || citation.unreadable) {
    const link = /#L\d/i.test(citation.text) ? pinnedLink(citation.text) : undefined;
    if (link) return link;
  }
  if (citation.bare) return { kind: "unanchored", reason: "written outside a code span" };
  if (citation.repo !== undefined) {
    if (citation.repo === "brain-kit") {
      return {
        kind: "unresolved",
        reason: "names this repository; cite the path without a prefix",
      };
    }
    if (!CITABLE_REPOS.has(citation.repo)) {
      return {
        kind: "private",
        repo: citation.repo,
        reason: `cites ${citation.repo}, which is not a public repository of the project; a public record never cites one`,
      };
    }
    // Only a path inside the named repository is that repository's: a URL or
    // a `../` could point anywhere, whatever the prefix says.
    const path = citation.path;
    if (!path || /:\/\/|^\/|(?:^|\/)\.\.(?:\/|$)/.test(path)) {
      return { kind: "unresolved", reason: `not a \`path:line\` inside ${citation.repo}` };
    }
    return { kind: "external", repo: citation.repo };
  }
  if (citation.unreadable) {
    return {
      kind: "unresolved",
      reason: "not a `path:line` this check can read: another repository, or a bare line number",
    };
  }
  if (!citation.path)
    return { kind: "unresolved", reason: "a bare line number with no file before it" };
  const resolved = resolveCitedPath(citation.path, citedInDoc, tree, index);
  if ("reason" in resolved) return { kind: "unresolved", reason: resolved.reason };
  const lines = tree.lines(resolved.file);
  const found =
    citation.anchor && !anchorTooWeak(citation.anchor)
      ? lines.flatMap((line, i) => (line.includes(citation.anchor!) ? [i + 1] : []))
      : [];
  if (!citation.symbol) return { kind: "line", file: resolved.file, found };
  if (anchorTooWeak(citation.anchor!)) {
    return { kind: "unanchored", reason: `anchor \`${citation.anchor}\` is too short to locate` };
  }
  return found.length
    ? { kind: "anchored", file: resolved.file }
    : { kind: "missing", file: resolved.file };
}

/**
 * Citations that cannot carry a checkable anchor, each with the reason.
 *
 * Keyed `<record>|<citation as written>`. An entry here is a claim about one
 * citation; if the citation changes, the entry stops matching and the check
 * says so. An entry covers exactly as many identical citations as it
 * declares, so a new one cannot borrow an old one's reason.
 */
/**
 * An exception's reason, or its reason and how many citations it covers.
 * A bare reason covers exactly one: a second identical citation in the same
 * record is a new pointer, and it must not inherit the first one's excuse.
 */
type CitationException = string | { reason: string; occurrences: number };

const CITATION_EXCEPTIONS: Record<string, CitationException> = {
  // A dependency's installed source, at the version the record measured.
  ...Object.fromEntries(
    [
      "node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:1887-1889",
      "sdk.d.ts:5590",
      "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs:228",
      "sdk.mjs:127",
      "node_modules/@anthropic-ai/claude-agent-sdk/package.json:6-29",
      "sdk.d.ts:5585",
      "sdk.d.ts:3484",
      "sdk.d.ts:23",
    ].map((cited) => [
      `docs/decisions/claude-code-runtime.md|${cited}`,
      "the Claude Agent SDK's installed package, not in this tree",
    ]),
  ),
  "docs/decisions/session-principals.md|hono/utils/cookie.js:79-89":
    "hono's installed cookie utility, not in this tree",

  // The code the record describes as it stood before the change the record
  // decided. That code is gone or now does the opposite, so there is nothing
  // current to anchor to, and re-pointing would make the record claim
  // something about code it never described.
  "docs/decisions/design-kit/state-architecture.md|chat-page.tsx:142,158,168":
    "the static getState call sites this audit found were since fixed",
  "docs/decisions/design-kit/state-architecture.md|composer.tsx:205":
    "the static store access this audit found was since fixed",
  "docs/decisions/design-kit/state-architecture.md|pi-accounts.tsx:71":
    "the static store access this audit found was since fixed",
  "docs/decisions/design-kit/state-architecture.md|span-bits.tsx:88":
    "the default-store static this audit found was since fixed",
  "docs/decisions/design-kit/state-architecture.md|activity-store.ts:261,270":
    "activity-store.ts is now a re-export shim; the cited logic moved and no longer touches a default store",
  "docs/decisions/design-kit/state-architecture.md|chat-store.ts:364":
    "chat-store.ts is now a shim; the cited localStorage read moved behind an injected env.storage()",
  "docs/decisions/design-kit/state-architecture.md|provider-store.ts:44":
    "provider-store.ts is now a shim; the cited read moved behind an injected env.storage()",
  "docs/decisions/design-kit/state-architecture.md|228":
    "the guard line paired with chat-store.ts:364; chat-store.ts is now a shim",
  "docs/decisions/design-kit/state-architecture.md|8":
    "the guard line paired with provider-store.ts:44; provider-store.ts is now a shim",
  "docs/decisions/design-kit/state-architecture.md|26":
    "the guard line paired with file-store.ts:135; file-store.ts is now a shim",
  "docs/decisions/design-kit/state-architecture.md|file-store.ts:135":
    "file-store.ts is now a shim; the cited read moved behind an injected env.storage()",
  "docs/decisions/design-kit/state-architecture.md|components/chat/renderers/index.ts:10":
    "the module-level registration latch this audit found was since removed",
  "docs/decisions/design-kit/show-block-brief.md|packages/ui-backend-claude/src/ask-user-tool.ts:111":
    "records the call as it was before D44; it now passes alwaysLoad",
  "docs/decisions/claude-code-runtime.md|packages/ui-backend-claude/src/model-discovery.ts:86-104":
    "model discovery preferring the API key; #253 made it prefer the subscription token",
  "docs/decisions/claude-code-runtime.md|packages/core/src/providers/agents/cli-runners.ts:37-43":
    "the Claude runner spawning with the inherited environment; #253 moved it to a cleared, handshake-checked session",
  "docs/decisions/claude-code-runtime.md|cli-runners.ts:66-72":
    "the Claude streaming runner spawning with the inherited environment, replaced by #253",
  "docs/decisions/claude-code-runtime.md|packages/core/src/lib/registry.ts:40":
    "the completion registry building providers with no options; #253 added completions.apiKeyEnv",
  "docs/decisions/claude-code-runtime.md|packages/core/src/lib/config.ts:166-171":
    "the completions schema as it stood when this was written, with only provider and fallback; #253 added completions.apiKeyEnv",
  "docs/decisions/hardening.md|backend.ts:1039":
    "describes getBackendForSession substituting the default, which the fix replaced with a throw",
  "docs/decisions/session-principals.md|middleware/auth.ts:253": {
    reason: "the epoch-bearing cookie mint, replaced by principal cookies",
    occurrences: 2,
  },
  "docs/decisions/session-principals.md|auth.ts:265-296": {
    reason: "epoch cookie verification, replaced by resolveCookiePrincipal",
    occurrences: 2,
  },
  "docs/decisions/session-principals.md|auth.ts:321": "bumpSessionsEpoch, which was removed",
  "docs/decisions/session-principals.md|auth.ts:302-318":
    "the global sessionsEpoch settings row, which was removed",
  "docs/decisions/session-principals.md|auth.ts:321-330":
    "the global epoch revoke, replaced by per-principal revocation",
  "docs/decisions/session-principals.md|auth.ts:221-237":
    "isWsAuthorized returning a boolean; it now returns a principal",
  "docs/decisions/session-principals.md|app.ts:280-294":
    "the request log without an actor; it now logs the principal",
  "docs/decisions/session-principals.md|ws/connection.ts:262-264":
    "the upgrade ignoring the request context; it now reads the principal",
  "docs/decisions/session-principals.md|ws/connection.ts:84":
    "clients.add without an identity; it now carries the principal",
  "docs/decisions/session-principals.md|ws/connection.ts:173":
    "onMessage dispatching without a re-check; it now re-checks authorization",
  "docs/decisions/session-principals.md|ws/run-session.ts:136-144":
    "the recorder built without an actor; it now receives the principal",
  "docs/decisions/session-principals.md|ws/turns.ts:55-77":
    "RunningTurn without an actor; it now carries principalId",
  "docs/decisions/session-principals.md|passkeys.ts:578-586":
    "passkey delete bumping the global epoch; it now revokes by credential",
  "docs/decisions/session-principals.md|activity/stream.ts:153":
    "the subscription registry keyed on the wrapper, since fixed",
  "docs/decisions/session-principals.md|stream.ts:326":
    "the subscribe-by-wrapper leak, since fixed",
  "docs/decisions/session-principals.md|stream.ts:354": "the drop-by-wrapper leak, since fixed",
  "docs/decisions/session-principals.md|cron/run-job.ts:113":
    "cron writing spans with no principal; it now sets one",
  "docs/decisions/session-principals.md|src/index.ts:44-45":
    "root exports of bumpSessionsEpoch, which was removed",
};

/** Every markdown file under `docs/`, including plans and investigations. */
function documentationRecords(rootDir: string = ROOT): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    const abs = join(rootDir, dir);
    if (!existsSync(abs)) return;
    for (const name of readdirSync(abs)) {
      const path = `${dir}/${name}`;
      if (statSync(join(rootDir, path)).isDirectory()) walk(path);
      else if (name.endsWith(".md")) found.push(path);
    }
  };
  walk("docs");
  return found.sort();
}

interface Report {
  citation: Citation;
  verdict: Verdict;
  exception?: string;
}

/** Every citation in the given records, checked against the tree. */
export function checkRecords(
  records: { doc: string; body: string }[] = documentationRecords().map((doc) => ({
    doc,
    body: readFileSync(join(ROOT, doc), "utf8"),
  })),
  tree: Tree = repoTree(),
  exceptions: Record<string, CitationException> = CITATION_EXCEPTIONS,
): Report[] {
  const index = indexTree(tree.files);
  const reports: Report[] = [];
  for (const { doc, body } of records) {
    const citations = parseCitations(doc, body);
    // Full paths the record names anywhere, citation or not, disambiguate the
    // shortened ones: a record that says `packages/ui-server/src/middleware/auth.ts`
    // once can say `auth.ts:321` after it.
    const named = [...body.matchAll(/`((?:[\w@.-]+\/)+[\w@.-]+\.\w+)(?::[\d,\s-]+)?`/g)].map(
      (m) => m[1],
    );
    const cited = [
      ...new Set(
        [...named, ...citations.flatMap((c) => (c.path && !c.bare ? [c.path] : []))].filter((p) =>
          index.fileSet.has(p),
        ),
      ),
    ];
    for (const citation of citations) {
      if (citation.fileName && !index.bySuffix.has(citation.fileName)) {
        continue;
      }
      // `anchor`, `name.ext` where the name is no file in the tree and has no
      // directory or source extension is prose (`process.env`), not a citation.
      if (
        citation.symbol &&
        !FILE_LIKE.test(citation.path!) &&
        !index.bySuffix.has(citation.path!)
      ) {
        continue;
      }
      const verdict = checkCitation(citation, cited, tree, index);
      const entry = exceptions[`${doc}|${citation.text}`];
      const exception = typeof entry === "string" ? entry : entry?.reason;
      reports.push({ citation, verdict, exception });
    }
  }
  return reports;
}

/**
 * Exceptions whose count does not match the citations that need them: `0`
 * means the entry is stale, more than declared means a second identical
 * citation is borrowing an excuse written for the first.
 */
export function exceptionMismatches(
  reports: Report[],
  exceptions: Record<string, CitationException> = CITATION_EXCEPTIONS,
): { key: string; expected: number; actual: number }[] {
  const actual = new Map<string, number>();
  for (const report of reports) {
    // An exception never covers an external or pinned citation, which needs
    // none, or a private one, which none may excuse, so an entry for any of
    // them is stale.
    const kind = report.verdict.kind;
    if (passes(kind) || kind === "private" || !report.exception) continue;
    const key = `${report.citation.doc}|${report.citation.text}`;
    actual.set(key, (actual.get(key) ?? 0) + 1);
  }
  return Object.entries(exceptions).flatMap(([key, entry]) => {
    const expected = typeof entry === "string" ? 1 : entry.occurrences;
    const found = actual.get(key) ?? 0;
    return found === expected ? [] : [{ key, expected, actual: found }];
  });
}

/** The verdicts that pass on their own, needing no exception. */
function passes(kind: Verdict["kind"]): boolean {
  return kind === "anchored" || kind === "external" || kind === "pinned";
}

/**
 * Whether a report fails the check: anything that does not pass on its own
 * and that no exception covers, and a citation of a private repository, always.
 */
export function failing(report: Report): boolean {
  if (report.verdict.kind === "private") return true;
  return !passes(report.verdict.kind) && !report.exception;
}

export function describe(report: Report): string {
  const { citation, verdict } = report;
  const where = `${citation.doc}:${citation.line} \`${citation.text}\``;
  switch (verdict.kind) {
    case "anchored":
      return `${where} anchored on \`${citation.anchor}\``;
    case "pinned":
      return `${where} is a commit-pinned permalink`;
    case "line":
      return (
        `${where} cites a line of ${verdict.file}; cite the symbol instead: (\`anchor\`, \`${citation.writtenPath ?? verdict.file}\`)` +
        (citation.anchor === undefined
          ? " — it names no anchor"
          : verdict.found.length
            ? ` — \`bun scripts/checks/check-citations.ts --write\` converts it`
            : ` — its anchor \`${citation.anchor}\` is not in the file`)
      );
    case "missing":
      return `${where} names \`${citation.anchor}\`, which ${verdict.file} no longer contains`;
    case "external":
      return `${where} cites ${verdict.repo}, not verifiable from this tree`;
    case "unanchored":
    case "unresolved":
    case "private":
      return `${where} ${verdict.kind}: ${verdict.reason}`;
  }
}

/** What the command prints: each failure, the counts, each stale exception. */
export function summarize(
  reports: Report[],
  exceptions: Record<string, CitationException> = CITATION_EXCEPTIONS,
): string[] {
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  for (const report of reports) {
    const kind = report.verdict.kind;
    const key = report.exception && kind !== "private" && !passes(kind) ? "exception" : kind;
    counts[key] = (counts[key] ?? 0) + 1;
    if (failing(report)) lines.push(describe(report));
  }
  lines.push(`\n${reports.length} citation(s): ${JSON.stringify(counts)}`);
  for (const { key, expected, actual } of exceptionMismatches(reports, exceptions)) {
    lines.push(`exception ${key} declares ${expected} citation(s), matches ${actual}`);
  }
  return lines;
}

interface CitationRewrite {
  doc: string;
  line: number;
  anchor: string;
  file: string;
  before: string;
  after: string;
}

/**
 * Convert every `path:line` citation whose file still contains its anchor to
 * symbol-only form: the span keeps the path as written and drops the lines.
 * A citation covered by an exception, without an anchor, or whose anchor is
 * gone from the file is left for a person to repair.
 */
export function rewriteRecords(
  records: { doc: string; body: string }[],
  tree: Tree = repoTree(),
  exceptions: Record<string, CitationException> = CITATION_EXCEPTIONS,
): {
  records: { doc: string; body: string }[];
  rewrites: CitationRewrite[];
  reportsAfter: Report[];
} {
  const reports = checkRecords(records, tree, exceptions);
  const rewrites: CitationRewrite[] = [];
  const updatedRecords = records.map((record) => {
    const edits = reports.flatMap(({ citation, verdict, exception }) => {
      if (
        citation.doc !== record.doc ||
        exception ||
        verdict.kind !== "line" ||
        !verdict.found.length
      )
        return [];
      if (
        !citation.anchor ||
        !citation.writtenPath ||
        citation.spanStart === undefined ||
        citation.spanEnd === undefined
      ) {
        return [];
      }
      return [
        {
          spanStart: citation.spanStart,
          spanEnd: citation.spanEnd,
          replacement: `\`${citation.writtenPath}\``,
          rewrite: {
            doc: citation.doc,
            line: citation.line,
            anchor: citation.anchor,
            file: verdict.file,
            before: citation.text,
            after: citation.writtenPath,
          },
        },
      ];
    });
    if (!edits.length) return record;
    let body = record.body;
    for (const edit of [...edits].sort((a, b) => b.spanStart - a.spanStart)) {
      body = body.slice(0, edit.spanStart) + edit.replacement + body.slice(edit.spanEnd);
    }
    rewrites.push(...edits.map((edit) => edit.rewrite));
    return { doc: record.doc, body };
  });
  const reportsAfter = checkRecords(updatedRecords, tree, exceptions);
  return { records: updatedRecords, rewrites, reportsAfter };
}

const USAGE = `Usage: bun scripts/checks/check-citations.ts [--write] [--root <dir> | <dir>] [--help]

Check symbol-only code citations under docs/: (\`anchor\`, \`path\`).

Options:
  --write       Convert each \`path:line\` citation whose file still contains its
                anchor to symbol-only form, in place. Skips CITATION_EXCEPTIONS,
                citations without an anchor, and anchors no longer in the file.
                Review the result: it does not check that the record's claim
                about the code still holds.
  --root <dir>  Check (or rewrite) a repository root other than this checkout.
                A bare <dir> means the same, as \`bun run lint\` passes it.
  --help, -h    Show this help.`;

if (import.meta.main) {
  const args = process.argv.slice(2);
  let write = false;
  let rootDir = ROOT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--write") write = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--root" && args[i + 1]) {
      rootDir = resolve(args[++i]!);
    } else if (!arg.startsWith("-") && rootDir === ROOT) {
      rootDir = resolve(arg);
    } else {
      console.error(`Unknown argument: ${arg}\n\n${USAGE}`);
      process.exit(2);
    }
  }
  const exceptions = rootDir === resolve(ROOT) ? CITATION_EXCEPTIONS : {};
  const tree = repoTree(rootDir);
  const docs = documentationRecords(rootDir).map((doc) => ({
    doc,
    body: readFileSync(join(rootDir, doc), "utf8"),
  }));
  if (!write) {
    const reports = checkRecords(docs, tree, exceptions);
    for (const line of summarize(reports, exceptions)) console.log(line);
    if (reports.some(failing) || exceptionMismatches(reports, exceptions).length > 0)
      process.exitCode = 1;
  } else {
    const { records: updated, rewrites, reportsAfter } = rewriteRecords(docs, tree, exceptions);
    for (let i = 0; i < updated.length; i++) {
      if (updated[i]!.body !== docs[i]!.body) {
        writeFileSync(join(rootDir, updated[i]!.doc), updated[i]!.body, "utf8");
      }
    }
    if (rewrites.length > 0) {
      console.log(`Converted ${rewrites.length} citation(s) to symbol-only form:`);
      for (const r of rewrites) {
        console.log(
          `  ${r.doc}:${r.line} (\`${r.anchor}\`): \`${r.before}\` -> \`${r.after}\` (${r.file})`,
        );
      }
      console.log(
        "Review the records: a conversion does not check that the cited behaviour still matches the claim.",
      );
    } else {
      console.log("No line citation to convert.");
    }
    for (const line of summarize(reportsAfter, exceptions)) console.log(line);
    if (reportsAfter.some(failing) || exceptionMismatches(reportsAfter, exceptions).length > 0) {
      process.exitCode = 1;
    }
  }
}
