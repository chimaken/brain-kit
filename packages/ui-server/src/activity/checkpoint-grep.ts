import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { WorkerStableView, WorkerViewResolver } from "./worker-view.js";

/** The read-only checkpoint mounted at the brain path for this strict worker. */
export interface GrepCheckpoint {
  root: string;
  masked: readonly string[];
}

interface ResolvedGrepNote {
  readonly note: string;
  readonly hostPath: string;
}

/** Adapt a legacy `GrepCheckpoint` into the single host view descriptor (G3). */
export function viewFromCheckpoint(
  brainPath: string,
  checkpoint: GrepCheckpoint,
): WorkerStableView {
  const folders: string[] = [];
  const maskPaths: string[] = [];
  for (const entry of checkpoint.masked) {
    if (isAbsolute(entry)) maskPaths.push(entry);
    else folders.push(entry);
  }
  return {
    profile: "strict",
    brainPath,
    checkpointRoot: checkpoint.root,
    ...(folders.length ? { providerMasks: { folders } } : {}),
    ...(maskPaths.length ? { maskPaths } : {}),
  };
}

/** Whether `path` resolves to a proven directory in the worker's stable view (G1, G2, G3). */
export function resolveGrepDirectory(
  path: string,
  resolver: WorkerViewResolver,
  cwd?: string,
): boolean {
  return resolver.resolve(path, cwd).kind === "directory";
}

/** Qualify a single-file call through the single host view resolver (G1, G2, G3). */
export function resolveGrepNote(
  input: unknown,
  resolver: WorkerViewResolver,
  cwd?: string,
): ResolvedGrepNote | undefined {
  if (!input || typeof input !== "object") return;
  const { path, output_mode, offset } = input as Record<string, unknown>;
  if (output_mode !== "content" || offset || typeof path !== "string" || !path) return;
  const resolved = resolver.resolve(path, cwd);
  if (
    resolved.kind !== "file" ||
    !isWithin(resolver.brain, resolved.workerPath, { includeRoot: false })
  )
    return;
  const note = resolved.workerPath.slice(resolver.brain.length + 1);
  if (
    !note.endsWith(".md") ||
    note.length > 1024 ||
    /[\\\u0000-\u001f\u007f]/u.test(note) ||
    note.split("/").some((part) => !part || part.startsWith(".")) ||
    isWithin("workspaces", note)
  )
    return;
  return { note, hostPath: resolved.hostPath };
}

/** Installed Claude Grep returns content with numbered match/context lines
 * and no filename for a single file. Verify the whole delivered envelope and
 * each line against the exact immutable note before attributing that result. */
export function checkpointGrepMatches(
  checkpoint: GrepCheckpoint | string,
  note: string,
  output: string,
): boolean {
  if (Buffer.byteLength(output) > 1_048_576) return false;
  try {
    const result = JSON.parse(output);
    if (
      !result ||
      result.mode !== "content" ||
      result.numFiles !== 0 ||
      !Array.isArray(result.filenames) ||
      result.filenames.length ||
      typeof result.content !== "string" ||
      !result.content ||
      result.numLines !== result.totalLines ||
      Object.keys(result).some(
        (key) =>
          !["mode", "numFiles", "filenames", "content", "numLines", "totalLines"].includes(key),
      )
    )
      return false;
    const path = typeof checkpoint === "string" ? checkpoint : join(checkpoint.root, note);
    if (realpathSync(path) !== path) return false;
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > 1_048_576) return false;
    // Ripgrep consumes a leading UTF-8 BOM before numbering the first line.
    const lines = new TextDecoder("utf-8", { fatal: true })
      .decode(readFileSync(path))
      .split(/\r?\n/);
    const delivered = result.content.split("\n");
    let previous = 0,
      matched = false,
      separator = false;
    if (delivered.length !== result.numLines) return false;
    for (const line of delivered) {
      if (line === "--") {
        if (!previous || separator) return false;
        separator = true;
        continue;
      }
      const numbered = /^([1-9]\d{0,6})([:-])(.*)$/su.exec(line);
      if (!numbered) return false;
      const number = Number(numbered[1]);
      if (separator && number <= previous + 1) return false;
      separator = false;
      if (number <= previous || lines[number - 1] !== numbered[3]) return false;
      if (numbered[2] === ":") matched = true;
      previous = number;
    }
    return matched && !separator;
  } catch {
    return false;
  }
}
