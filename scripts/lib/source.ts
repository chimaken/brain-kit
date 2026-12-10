/**
 * The one TypeScript parse the lint gates make (#4673), and the one view of the
 * tree they scan (#4674). A compiler API change (#2311) is adapted here once
 * instead of in every gate.
 *
 * Inside `withSourceCache`, which `bun run lint` wraps around its in-process
 * gates (#5258), each root is listed once and each file's text is parsed once
 * per script kind, however many gates read it, until the parses kept reach
 * `PARSE_CACHE_TEXT_LENGTH` of source text (#5321). Outside it nothing is kept:
 * a gate run alone, or a test that edits a fixture between scans, reads fresh.
 */
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { git, gitResult } from "./git";

/** The script kind a gate parses `file` with when it does not force one. */
function scriptKind(file: string): ts.ScriptKind {
  return /\.[cm]?tsx$|\.jsx$/.test(file)
    ? ts.ScriptKind.TSX
    : /\.[cm]?jsx?$/.test(file)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
}

/**
 * The most source text, in characters, whose parses one run keeps (#5321). A
 * kept tree costs about thirty times its text in heap, and a run that kept
 * every parse peaked at 2.2 GB. Parses are kept first come, never evicted for
 * another file: a tree evicted after living a while is garbage the collector
 * reclaims late, so trading kept trees raises the peak instead of bounding it.
 * `bun run lint` runs the gates whose files most other gates read first, so
 * those are the parses kept.
 */
export const PARSE_CACHE_TEXT_LENGTH = 9_000_000;

interface SourceTree {
  files: readonly string[];
  linkCandidates: readonly string[];
}

interface SourceCache {
  trees: Map<string, SourceTree>;
  sources: Map<string, { text: string; source: ts.SourceFile }>;
  /** The text length of every parse in `sources`. */
  kept: number;
}
let cache: SourceCache | undefined;

/**
 * Runs `run` with one tree listing per root and one parse per file text and
 * script kind, shared by every gate it calls while the kept parses fit
 * `PARSE_CACHE_TEXT_LENGTH`. A parse is reused only for the identical text, so
 * a file that changes during the run is parsed again.
 */
export async function withSourceCache<T>(run: () => Promise<T>): Promise<T> {
  const outer = cache;
  cache = outer ?? { trees: new Map(), sources: new Map(), kept: 0 };
  try {
    return await run();
  } finally {
    cache = outer;
  }
}

const ASCII_UNICODE_ESCAPE =
  /\\u(?:00(?:24|3[0-9]|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])|\{(?:24|3[0-9]|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])\})/;

const ASCII_STRING_ESCAPE =
  /\\(?:u(?:00(?:2[4dDfF]|3[0-9aA]|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])|\{(?:2[4dDfF]|3[0-9aA]|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])\})|x(?:2[4dDfF]|3[0-9aA]|4[1-9a-fA-F]|5[0-9aAfF]|6[1-9a-fA-F]|7[0-9aA])|\r?\n)/;

const REEXPORT_HEAD =
  /\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+(?:type(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+)?(?:\*|\{)/;

const IMPORT_DECLARATION_HEAD = /\bimport(?:\s|\/\*|\/\/|["'{*])/;

/**
 * Whether `text` contains an ASCII identifier character (`$`, `0-9`, `A-Z`, `_`, `a-z`)
 * written as a JavaScript Unicode escape (`\u00XX` or `\u{XX}`). Excludes control-byte
 * escapes such as `\u0000` and `\u001b`.
 */
export function hasAsciiUnicodeEscape(text: string): boolean {
  return text.includes("\\u") && ASCII_UNICODE_ESCAPE.test(text);
}

/**
 * Whether `text` contains a JavaScript string escape that can spell a printable
 * ASCII token character (`-`, `.`, `/`, `:`, `$`, `0-9`, `A-Z`, `_`, `a-z`)
 * without its literal bytes (`\u00XX`, `\u{XX}`, `\xXX`, or a line continuation).
 */
export function hasAsciiStringEscape(text: string): boolean {
  return text.includes("\\") && ASCII_STRING_ESCAPE.test(text);
}

/** Whether `text` may hold a re-export declaration (`export { ... }`, `export *`). */
export function hasReexportHead(text: string): boolean {
  return text.includes("export") && REEXPORT_HEAD.test(text);
}

/** Whether `text` may hold a top-level static `import` declaration. */
export function hasImportDeclarationHead(text: string): boolean {
  return text.includes("import") && IMPORT_DECLARATION_HEAD.test(text);
}

/**
 * Returns the byte offset immediately after the file's leading block of
 * top-level static `import` declarations (skipping leading directive strings
 * such as `"use strict"`), or `-1` if an `import` construct requires a full
 * parse (`import()`, `import.meta`, `import x = ...`, or incomplete syntax).
 *
 * When the returned offset `end >= 0` and `IMPORT_DECLARATION_HEAD` does not
 * match `text.slice(end)`, slicing `text.slice(0, end)` contains every static
 * `ImportDeclaration` in the file.
 */
export function leadingImportsEnd(text: string): number {
  const scanner = ts.createScanner(ts.ScriptTarget.ESNext, true, ts.LanguageVariant.Standard, text);
  let pos = 0;
  let tok = scanner.scan();
  while (tok === ts.SyntaxKind.StringLiteral) {
    tok = scanner.scan();
    if (tok === ts.SyntaxKind.SemicolonToken) tok = scanner.scan();
    pos = scanner.getTokenPos();
  }
  while (tok === ts.SyntaxKind.ImportKeyword) {
    let sawSpec = false;
    let braceDepth = 0;
    tok = scanner.scan();
    if (tok === ts.SyntaxKind.DotToken || tok === ts.SyntaxKind.OpenParenToken) return -1;
    while (tok !== ts.SyntaxKind.EndOfFileToken) {
      if (tok === ts.SyntaxKind.EqualsToken && braceDepth === 0) return -1;
      if (tok === ts.SyntaxKind.OpenBraceToken) braceDepth++;
      else if (tok === ts.SyntaxKind.CloseBraceToken) braceDepth = Math.max(0, braceDepth - 1);
      else if (tok === ts.SyntaxKind.StringLiteral && braceDepth === 0) {
        sawSpec = true;
        pos = scanner.getTextPos();
        tok = scanner.scan();
        if (
          tok === ts.SyntaxKind.WithKeyword ||
          (tok === ts.SyntaxKind.Identifier && scanner.getTokenValue() === "assert")
        ) {
          tok = scanner.scan();
          if (tok !== ts.SyntaxKind.OpenBraceToken) return -1;
          let depth = 1;
          tok = scanner.scan();
          while (depth > 0 && tok !== ts.SyntaxKind.EndOfFileToken) {
            if (tok === ts.SyntaxKind.OpenBraceToken) depth++;
            else if (tok === ts.SyntaxKind.CloseBraceToken) depth--;
            if (depth === 0) pos = scanner.getTextPos();
            tok = scanner.scan();
          }
          if (depth !== 0) return -1;
        }
        if (tok === ts.SyntaxKind.SemicolonToken) {
          pos = scanner.getTextPos();
          tok = scanner.scan();
        }
        break;
      }
      tok = scanner.scan();
    }
    if (!sawSpec) return -1;
  }
  return pos;
}

/** A source file with parent pointers, its kind chosen by extension unless the caller passes one. */
export function parse(
  file: string,
  text: string,
  kind: ts.ScriptKind = scriptKind(file),
): ts.SourceFile {
  const key = `${kind}\u0000${file}`,
    hit = cache?.sources.get(key);
  if (hit?.text === text) return hit.source;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, kind);
  if (!cache) return source;
  const kept = cache.kept - (hit?.text.length ?? 0);
  if (kept + text.length <= PARSE_CACHE_TEXT_LENGTH) {
    cache.sources.set(key, { text, source });
    cache.kept = kept + text.length;
  } else if (hit) {
    cache.sources.delete(key);
    cache.kept = kept;
  }
  return source;
}

/**
 * A source file for callers that do not read `node.parent`. Reuses a cached
 * parent-bearing parse when one already exists for the identical text; on a
 * miss, skips wiring parent pointers (roughly half the parse cost) and leaves
 * the shared cache budget for parent-reading gates.
 */
export function parseShallow(
  file: string,
  text: string,
  kind: ts.ScriptKind = scriptKind(file),
): ts.SourceFile {
  const hit = cache?.sources.get(`${kind}\u0000${file}`);
  if (hit?.text === text) return hit.source;
  return ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, false, kind);
}

/**
 * The tree every lint gate but leakage scans (#4674): tracked files plus untracked
 * files that are not ignored, sorted. Outside Git it is every file under `root`.
 * Callers can scope link inspection to paths they validate, including dangling links.
 */
export function listTree(
  root: string,
  { includeLinks }: { includeLinks?: (file: string) => boolean } = {},
): string[] {
  const listed = cache?.trees.get(root) ?? listUncached(root);
  cache?.trees.set(root, listed);
  if (!includeLinks) return [...listed.files];
  const absoluteRoot = resolve(root);
  const links = listed.linkCandidates.filter((file) => {
    if (!includeLinks(file)) return false;
    const leaf = join(absoluteRoot, file);
    for (let path = leaf; path !== absoluteRoot; path = dirname(path)) {
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry?.isSymbolicLink()) return true;
      } catch (error) {
        // Inspect the ancestors of a missing entry for directory links. Other
        // errors stay visible to the caller at the scoped source path.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return true;
      }
    }
    return false;
  });
  return [...listed.files, ...links].sort();
}

function listUncached(root: string): SourceTree {
  const files: string[] = [],
    linkCandidates: string[] = [];
  if (gitResult(root, ["rev-parse", "--is-inside-work-tree"]).code !== 0) {
    for (const file of new Bun.Glob("**").scanSync({ cwd: root, dot: true, onlyFiles: false })) {
      try {
        const entry = lstatSync(join(root, file), { throwIfNoEntry: false });
        if (entry?.isFile()) files.push(file);
        else if (entry?.isSymbolicLink()) linkCandidates.push(file);
      } catch {
        linkCandidates.push(file);
      }
    }
    return { files: files.sort(), linkCandidates };
  }

  const out = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    error: (_args, _code, stderr) => `git ls-files failed: ${stderr}`,
  });
  for (const file of new Set(out.split("\0").filter(Boolean))) {
    (existsSync(join(root, file)) ? files : linkCandidates).push(file);
  }
  return { files: files.sort(), linkCandidates };
}

/** The listed files that match any of `patterns`. */
export function treeFiles(root: string, patterns: string | readonly string[]): string[] {
  const globs = [patterns].flat().map((pattern) => new Bun.Glob(pattern));
  return listTree(root).filter((file) => globs.some((glob) => glob.match(file)));
}
