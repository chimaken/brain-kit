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
