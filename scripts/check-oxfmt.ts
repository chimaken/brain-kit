// Runs oxfmt (check-only by default, or --write via `bun run format`) with the
// curated config in .oxfmtrc.json over the staged rollout scope (#5137).
//
// The file list comes from listTree (#5064) rather than oxfmt's own directory
// walk so local runs and CI check the exact same set. Use the root package's
// pinned formatter and launch it with Bun.

import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "path";
import { listTree } from "./lib/source";

/** The extensions oxfmt formats under the staged TypeScript/JavaScript rollout. */
export const FORMATTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * Directories currently enrolled in the oxfmt gate (Option B staged rollout,
 * docs/decisions/code-formatting.md). New stages append globs here and
 * record each bulk-format squash commit in .git-blame-ignore-revs.
 */
export const OXFMT_SCOPE = ["packages/*/src/**"] as const;

/**
 * Listed files of a formatted extension excluded from the gate, each with its
 * reason. Keep these aligned with `.oxfmtrc.json` so every listed file the
 * formatter skips is also excluded from the gate's file list.
 */
export const OXFMT_EXCLUSIONS: ReadonlyArray<{ pattern: string; reason: string }> = [
  {
    pattern: "**/dist/**",
    reason: "generated distribution output is formatted through its source",
  },
  {
    pattern: "**/node_modules/**",
    reason: "installed dependency files belong to upstream packages",
  },
  {
    pattern: "**/fixtures/**",
    reason: "test inputs whose raw layout is part of the fixture under test",
  },
];

/** Argument bytes per oxfmt process: a quarter of macOS's 1 MiB limit and an eighth of Linux's 2 MiB. */
const BATCH_BYTES = 256 * 1024;

/** The files the gate hands to oxfmt, in listing order. */
export function oxfmtFiles(
  root: string,
  scope: readonly string[] = OXFMT_SCOPE,
  exclusions = OXFMT_EXCLUSIONS,
): string[] {
  const excluded = exclusions.map((entry) => new Bun.Glob(entry.pattern));
  const included = scope.map((pattern) => new Bun.Glob(pattern));
  return listTree(root).filter(
    (file) =>
      FORMATTED.test(file) &&
      included.some((glob) => glob.match(file)) &&
      !excluded.some((glob) => glob.match(file)),
  );
}

/** `files` split into consecutive batches of at most `limit` argument bytes each. */
export function batches(files: readonly string[], limit = BATCH_BYTES): string[][] {
  const out: string[][] = [];
  let size = Infinity;
  for (const file of files) {
    const bytes = Buffer.byteLength(file) + 1;
    if (size + bytes > limit) {
      out.push([]);
      size = 0;
    }
    out.at(-1)!.push(file);
    size += bytes;
  }
  return out;
}

function formatterConfigArgs(root: string): string[] {
  // listTree already applies Git's selection rules. Oxfmt's default ignore
  // files could hide tracked sources that listTree deliberately includes.
  return [
    "--config",
    join(root, ".oxfmtrc.json"),
    "--disable-nested-config",
    "--ignore-path",
    devNull,
  ];
}

/** Give generated TypeScript the same formatting as the tracked-file gate before writing it. */
export function formatGeneratedTypeScript(root: string, file: string, source: string): string {
  const formatter = join(root, "node_modules/.bin/oxfmt");
  const result = Bun.spawnSync(
    [process.execPath, formatter, ...formatterConfigArgs(root), "--stdin-filepath", file],
    { stdin: Buffer.from(source), stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(`Could not format generated ${file}. ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

function sameSource(before: BigIntStats, current: BigIntStats): boolean {
  return (
    current.isFile() &&
    current.dev === before.dev &&
    current.ino === before.ino &&
    current.ctimeNs === before.ctimeNs &&
    current.mtimeNs === before.mtimeNs &&
    current.size === before.size &&
    current.nlink === before.nlink
  );
}

function requireUnchangedSource(path: string, before: BigIntStats): void {
  if (!sameSource(before, lstatSync(path, { bigint: true })) || realpathSync(path) !== path) {
    throw new Error("source changed during formatting");
  }
}

function readSource(path: string, writing: boolean): { before: BigIntStats; contents: Buffer } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("expected a regular source file");
    if (writing && before.nlink !== 1n) throw new Error("source shares an inode with another path");
    requireUnchangedSource(path, before);
    const contents = readFileSync(fd);
    requireUnchangedSource(path, before);
    return { before, contents };
  } finally {
    closeSync(fd);
  }
}

function writeContents(fd: number, contents: Buffer): void {
  let offset = 0;
  while (offset < contents.length) {
    const written = writeSync(fd, contents, offset, contents.length - offset, offset);
    if (written === 0) throw new Error("could not write formatted source");
    offset += written;
  }
  ftruncateSync(fd, contents.length);
}

function replaceSource(
  path: string,
  before: BigIntStats,
  original: Buffer,
  formatted: Buffer,
): void {
  // Renaming uses the directory's permissions. Check that the source itself
  // can be opened for writing before replacing it.
  const writable = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    let staging: string;
    try {
      staging = mkdtempSync(join(dirname(path), ".oxfmt-"));
    } catch (error) {
      // The pinned formatter can write a writable file in a read-only
      // directory. In that case bind the write to its original inode.
      const reason = (error as NodeJS.ErrnoException).code;
      if (reason !== "EACCES" && reason !== "EPERM" && reason !== "EROFS") throw error;
      if (!sameSource(before, fstatSync(writable, { bigint: true }))) {
        throw new Error("source changed during formatting");
      }
      requireUnchangedSource(path, before);
      try {
        writeContents(writable, formatted);
      } catch (writeError) {
        try {
          writeContents(writable, original);
        } catch (restoreError) {
          throw new Error(
            `Could not format source (${String(writeError)}) or restore it (${String(restoreError)})`,
          );
        }
        throw writeError;
      }
      return;
    }
    try {
      // Rename within the directory without following a substituted symlink
      // or writing through a hard link.
      const replacement = join(staging, "source");
      writeFileSync(replacement, formatted);
      chmodSync(replacement, Number(before.mode & 0o777n));
      requireUnchangedSource(path, before);
      renameSync(replacement, path);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    closeSync(writable);
  }
}

export function runOxfmt(
  root: string,
  mode: "check" | "write",
  options: {
    binary?: string[];
    scope?: readonly string[];
    exclusions?: ReadonlyArray<{ pattern: string; reason: string }>;
  } = {},
): number {
  const files = oxfmtFiles(
    root,
    options.scope ?? OXFMT_SCOPE,
    options.exclusions ?? OXFMT_EXCLUSIONS,
  );
  if (files.length === 0) {
    console.error("check-oxfmt: no files matched OXFMT_SCOPE — refusing to pass an empty gate.");
    return 1;
  }
  const command = options.binary ?? [
    process.execPath,
    join(import.meta.dir, "../node_modules/.bin/oxfmt"),
  ];
  const canonicalRoot = realpathSync(root);
  const selectedPaths = new Set(files.map((file) => join(canonicalRoot, file)));
  const aliases: { file: string; path: string; target: string }[] = [];
  const sources: {
    file: string;
    path: string;
    staged: string;
    before: BigIntStats;
    contents: Buffer;
  }[] = [];
  let refused = false;
  const report = (file: string, problem: unknown): void => {
    refused = true;
    const message = problem instanceof Error ? problem.message : String(problem);
    console.error(`check-oxfmt: ${file}: ${message}`);
  };

  // Give oxfmt regular copies. It opens its arguments after the process starts,
  // so validating the original paths alone cannot prevent a redirected write.
  const scratch = mkdtempSync(join(tmpdir(), "brain-oxfmt-"));
  try {
    // Resolve config globs against the staged tree, including when TMPDIR
    // itself sits under an excluded directory in the checkout.
    copyFileSync(join(canonicalRoot, ".oxfmtrc.json"), join(scratch, ".oxfmtrc.json"));
    const configArgs = formatterConfigArgs(scratch);
    for (const file of files) {
      const path = join(canonicalRoot, file);
      try {
        const target = realpathSync(path);
        if (!selectedPaths.has(target)) throw new Error("links outside the selected source files");
        if (path !== target) {
          aliases.push({ file, path, target });
          continue;
        }
        const source = readSource(path, mode === "write");
        const staged = join(scratch, file);
        mkdirSync(dirname(staged), { recursive: true });
        writeFileSync(staged, source.contents);
        sources.push({ file, path, staged, ...source });
      } catch (error) {
        report(file, error);
      }
    }
    if (sources.length === 0) return 1;
    const stagedPaths = sources.map(({ file }) => `./${file}`);
    const invoke = (flag: "--check" | "--write", paths = stagedPaths, quiet = false): number => {
      let code = 0;
      for (const batch of batches(paths)) {
        const result = Bun.spawnSync([...command, flag, ...configArgs, ...batch], {
          cwd: scratch,
          stdout: quiet ? "pipe" : "inherit",
          stderr: quiet ? "pipe" : "inherit",
        });
        if (result.exitCode !== 0) code = result.exitCode ?? 1;
      }
      return code;
    };

    let code = invoke(mode === "write" ? "--write" : "--check");
    let verificationFailed = false;
    if (mode === "write") {
      // A parse error leaves that copy unchanged, while oxfmt can still
      // format its neighbors. Verify the changed copies before publishing.
      const toVerify =
        code === 0
          ? stagedPaths
          : sources
              .filter(({ staged, contents }) => !contents.equals(readFileSync(staged)))
              .map(({ file }) => `./${file}`);
      if (toVerify.length > 0 && invoke("--check", toVerify, true) !== 0) {
        // Oxfmt 0.81.0 needs a second pass for some densely packed files.
        const rewritten = invoke("--write", toVerify);
        const verification = invoke("--check", toVerify);
        verificationFailed = verification !== 0;
        code ||= rewritten || verification;
      }
    }

    const plannedSources = new Map<string, Buffer>();
    for (const { file, path, staged, contents } of sources) {
      try {
        let planned = contents;
        if (mode === "write") {
          const formatted = readFileSync(staged);
          if (
            !contents.equals(formatted) &&
            (!verificationFailed || invoke("--check", [`./${file}`], true) === 0)
          ) {
            planned = formatted;
          }
        }
        plannedSources.set(path, planned);
      } catch (error) {
        report(file, error);
      }
    }

    // Validate the target's bytes at each alias's logical path. For example,
    // a .ts alias of a .tsx target must parse under the .ts grammar.
    const stagedAliases: string[] = [];
    for (const { file, target } of aliases) {
      try {
        const contents = plannedSources.get(target);
        if (!contents) throw new Error("alias target was unavailable for formatting");
        const staged = join(scratch, file);
        mkdirSync(dirname(staged), { recursive: true });
        writeFileSync(staged, contents);
        stagedAliases.push(`./${file}`);
      } catch (error) {
        report(file, error);
      }
    }
    if (stagedAliases.length > 0) {
      const aliasStatus = invoke("--check", stagedAliases);
      code ||= aliasStatus;
    }
    for (const { file, path, target } of aliases) {
      try {
        if (realpathSync(path) !== target) throw new Error("alias changed during formatting");
      } catch (error) {
        report(file, error);
      }
    }
    // Check the originals after the last formatter invocation, including
    // alias checks and individual retries, before applying any output.
    for (const { file, path, before, contents } of sources) {
      const formatted = plannedSources.get(path);
      if (!formatted) continue;
      try {
        requireUnchangedSource(path, before);
        if (mode === "write" && !contents.equals(formatted)) {
          replaceSource(path, before, contents, formatted);
        }
      } catch (error) {
        report(file, error);
      }
    }
    return code || Number(refused);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function lintGate(root: string): number {
  return runOxfmt(root, "check");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const target = args.find((arg) => !arg.startsWith("--"));
  process.exit(runOxfmt(resolve(target ?? join(import.meta.dir, "..")), write ? "write" : "check"));
}
