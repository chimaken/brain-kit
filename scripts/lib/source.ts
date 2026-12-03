/**
 * The one TypeScript parse the lint gates make (#4673), and the one view of the
 * tree they scan (#4674). A compiler API change (#2311) is adapted here once
 * instead of in every gate.
 *
 * Inside `withSourceCache`, which `bun run lint` wraps around its in-process
 * gates (#5258), each root is listed once and each file's text is parsed once
 * per script kind, however many gates read it. Outside it nothing is kept: a
 * gate run alone, or a test that edits a fixture between scans, reads fresh.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { git, gitResult } from "./git";

/** The script kind a gate parses `file` with when it does not force one. */
function scriptKind(file: string): ts.ScriptKind {
  return /\.[cm]?tsx$|\.jsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?jsx?$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

interface SourceCache { trees: Map<string, readonly string[]>; sources: Map<string, { text: string; source: ts.SourceFile }> }
let cache: SourceCache | undefined;

/**
 * Runs `run` with one tree listing per root and one parse per file text and
 * script kind, shared by every gate it calls. A parse is reused only for the
 * identical text, so a file that changes during the run is parsed again.
 */
export async function withSourceCache<T>(run: () => Promise<T>): Promise<T> {
  const outer = cache;
  cache = outer ?? { trees: new Map(), sources: new Map() };
  try { return await run(); } finally { cache = outer; }
}

/** A source file with parent pointers, its kind chosen by extension unless the caller passes one. */
export function parse(file: string, text: string, kind: ts.ScriptKind = scriptKind(file)): ts.SourceFile {
  const key = `${kind}\u0000${file}`, hit = cache?.sources.get(key);
  if (hit?.text === text) return hit.source;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, kind);
  cache?.sources.set(key, { text, source });
  return source;
}

/**
 * The tree every lint gate but leakage scans (#4674): tracked files plus untracked
 * files that are not ignored, limited to paths that exist in the working tree,
 * sorted. Outside a Git work tree (a fixture directory) it is every file under `root`.
 */
export function listTree(root: string): string[] {
  const listed = cache?.trees.get(root) ?? listUncached(root);
  cache?.trees.set(root, listed);
  return [...listed];
}

function listUncached(root: string): string[] {
  if (gitResult(root, ["rev-parse", "--is-inside-work-tree"]).code !== 0) {
    return [...new Bun.Glob("**").scanSync({ cwd: root, dot: true })].sort();
  }
  const out = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    error: (_args, _code, stderr) => `git ls-files failed: ${stderr}`,
  });
  return [...new Set(out.split("\0").filter(file => file && existsSync(join(root, file))))].sort();
}

/** The listed files that match any of `patterns`. */
export function treeFiles(root: string, patterns: string | readonly string[]): string[] {
  const globs = [patterns].flat().map(pattern => new Bun.Glob(pattern));
  return listTree(root).filter(file => globs.some(glob => glob.match(file)));
}
