// Runs oxfmt (check-only by default, or --write via `bun run format`) with the
// curated config in .oxfmtrc.json over the listed JavaScript and TypeScript files.
//
// The file list comes from listTree (#5064) rather than oxfmt's own directory
// walk so local runs and CI check the exact same set. Use the root package's
// pinned formatter and launch it with Bun.

import {
  type BigIntStats,
  accessSync,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "path";
import { gitResult } from "../lib/git";
import { listTree } from "../lib/source";

/** The JavaScript and TypeScript extensions the formatter checks. */
export const FORMATTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Every listed JavaScript and TypeScript file, subject to OXFMT_EXCLUSIONS. */
export const OXFMT_SCOPE = ["**"] as const;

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
  const inScope = (file: string): boolean =>
    FORMATTED.test(extname(file)) &&
    included.some((glob) => glob.match(file)) &&
    !excluded.some((glob) => glob.match(file));
  return listTree(root, { includeLinks: inScope }).filter(inScope);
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

function inodeKey({ dev, ino }: BigIntStats): string {
  return `${dev}:${ino}`;
}

function requireUnchangedSource(path: string, before: BigIntStats): void {
  if (!sameSource(before, lstatSync(path, { bigint: true })) || realpathSync(path) !== path) {
    throw new Error("source changed during formatting");
  }
}

function readSource(path: string): { before: BigIntStats; contents: Buffer } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("expected a regular source file");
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

/** Test hooks at the two publication boundaries of `writeSource`. */
export interface PublicationHooks {
  /** After the checked descriptor opens, before the pre-write checks. */
  opened?(path: string): void;
  /** After the pre-write checks pass, immediately before the write. */
  checked?(path: string): void;
}

/**
 * Publish formatted bytes over a source that an editor may still be saving.
 *
 * `bun run format` assumes exclusive write access to the files it publishes.
 * Without that, POSIX offers no lock that editors honour, so the guarantee is
 * best effort:
 *
 * 1. A change detected before the write (the descriptor's `fstat` and the
 *    path's `lstat` against the identity read at the start) fails the run
 *    and leaves the file as the editor saved it.
 * 2. A file-replacing save (a temporary file renamed over the path) survives
 *    on disk. The write lands on the old, now unlinked inode, and the
 *    post-write inode check fails the run.
 * 3. An in-place save that lands between the pre-write checks and the write
 *    is not detected and is overwritten. Pinned oxfmt, prettier and gofmt
 *    share this limit.
 *
 * Publishing through a sibling temporary file and `renameSync` would close
 * case 3 only by giving up case 2 and every file's inode (#5583).
 */
function writeSource(
  path: string,
  before: BigIntStats,
  original: Buffer,
  formatted: Buffer,
  hooks: PublicationHooks = {},
): void {
  if (before.nlink !== 1n) throw new Error("source shares an inode with another path");
  // Write through the checked descriptor. This preserves file metadata and
  // cannot overwrite a later save that replaced the path with another inode.
  const writable = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    hooks.opened?.(path);
    if (!sameSource(before, fstatSync(writable, { bigint: true }))) {
      throw new Error("source changed during formatting");
    }
    requireUnchangedSource(path, before);
    hooks.checked?.(path);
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
    const current = lstatSync(path, { bigint: true });
    if (
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.nlink !== before.nlink ||
      realpathSync(path) !== path
    ) {
      throw new Error("source changed during formatting");
    }
  } finally {
    closeSync(writable);
  }
}

function realpathIfResolved(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code;
    if (reason === "ENOENT" || reason === "ENOTDIR" || reason === "ELOOP") return undefined;
    throw error;
  }
}

function canSearch(directory: string): boolean {
  try {
    accessSync(directory, constants.X_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return false;
    throw error;
  }
}

function reverseAliasCandidates(root: string): Array<{ file: string; lookupPath: string }> {
  const paths = new Map(
    listTree(root, { includeLinks: () => true }).map((file) => [file, join(root, file)]),
  );
  const pending = [{ directory: "", resolved: root, inFixture: false }];
  const seenDirectories = new Set<string>();
  const seenFixtures = new Set<string>();
  // A directory can be reached through both an ordinary path and a fixture
  // path. Read its entries once for each view to bound directory cycles.
  while (pending.length > 0) {
    const { directory, resolved, inFixture } = pending.pop()!;
    const seen = inFixture ? seenFixtures : seenDirectories;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    // Ordinary directories need search access to expose reachable descendants.
    // Git-listed paths have already been collected.
    if (!inFixture && !canSearch(resolved)) continue;
    for (const entry of readdirSync(resolved, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      const fixture = inFixture || entry.name === "fixtures";
      const path = join(resolved, entry.name);
      // Resolve each fixture entry from the directory we already reached.
      if (fixture) paths.set(file, path);
      if (entry.isDirectory()) {
        pending.push({ directory: file, resolved: path, inFixture: fixture });
      } else if (entry.isSymbolicLink()) {
        const target = realpathIfResolved(path);
        if (target && lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
          pending.push({ directory: file, resolved: target, inFixture: fixture });
        }
      }
    }
  }
  return [...paths.keys()].sort().map((file) => ({ file, lookupPath: paths.get(file)! }));
}

export function runOxfmt(
  root: string,
  mode: "check" | "write",
  options: {
    binary?: string[];
    scope?: readonly string[];
    exclusions?: ReadonlyArray<{ pattern: string; reason: string }>;
    publication?: PublicationHooks;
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
    join(import.meta.dir, "../../node_modules/.bin/oxfmt"),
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

  let config: Buffer;
  try {
    config = readFileSync(join(canonicalRoot, ".oxfmtrc.json"));
  } catch (error) {
    report(".oxfmtrc.json", error);
    return 1;
  }

  // Give oxfmt regular copies. It opens its arguments after the process starts,
  // so validating the original paths alone cannot prevent a redirected write.
  const scratch = mkdtempSync(resolve(tmpdir(), "brain-oxfmt-"));
  try {
    // Resolve config globs against the staged tree, including when TMPDIR
    // itself sits under an excluded directory in the checkout.
    writeFileSync(join(scratch, ".oxfmtrc.json"), config);
    const configArgs = formatterConfigArgs(scratch);
    const scratchPrefix = `${scratch}${sep}`;
    const canonicalScratchPrefix = `${realpathSync(scratch)}${sep}`;
    const checkoutPaths = (output: Buffer): string =>
      output.toString().replaceAll(canonicalScratchPrefix, "").replaceAll(scratchPrefix, "");
    for (const file of files) {
      const path = join(canonicalRoot, file);
      try {
        const target = realpathSync(path);
        if (!selectedPaths.has(target)) throw new Error("links outside the selected source files");
        if (path !== target) {
          aliases.push({ file, path, target });
          continue;
        }
        const source = readSource(path);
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
          stdout: "pipe",
          stderr: "pipe",
        });
        if (!quiet) {
          process.stdout.write(checkoutPaths(result.stdout));
          process.stderr.write(checkoutPaths(result.stderr));
        }
        if (result.exitCode !== 0) code = result.exitCode ?? 1;
      }
      return code;
    };

    const formatToFixedPoint = (paths: string[], quiet = false): number => {
      const firstPass = invoke("--write", paths, quiet);
      if (firstPass !== 0 || invoke("--check", paths, true) === 0) return firstPass;
      // Oxfmt 0.81.0 needs a second pass for some densely packed files.
      return invoke("--write", paths, quiet) || invoke("--check", paths, quiet);
    };

    let code = mode === "write" ? formatToFixedPoint(stagedPaths) : invoke("--check");
    const plannedSources = new Map<string, Buffer>();
    for (const { file, path, staged, contents } of sources) {
      try {
        let planned = contents;
        if (mode === "write") {
          const formatted = readFileSync(staged);
          if (!contents.equals(formatted)) {
            if (code === 0) {
              planned = formatted;
            } else {
              // A failed invocation can leave truncated but valid-looking
              // output. Retry from the original bytes before trusting it.
              writeFileSync(staged, contents);
              if (formatToFixedPoint([`./${file}`], true) === 0) planned = readFileSync(staged);
            }
          }
        }
        plannedSources.set(path, planned);
      } catch (error) {
        report(file, error);
      }
    }

    // Validate the target's bytes at each alias's logical path. For example,
    // a .ts alias of a .tsx target must parse under the .ts grammar.
    const stagedAliases: { argument: string; target: string }[] = [];
    for (const { file, target } of aliases) {
      try {
        const contents = plannedSources.get(target);
        if (!contents) throw new Error("alias target was unavailable for formatting");
        const staged = join(scratch, file);
        mkdirSync(dirname(staged), { recursive: true });
        writeFileSync(staged, contents);
        stagedAliases.push({ argument: `./${file}`, target });
      } catch (error) {
        plannedSources.delete(target);
        report(file, error);
      }
    }
    if (stagedAliases.length > 0) {
      const aliasStatus = invoke(
        "--check",
        stagedAliases.map(({ argument }) => argument),
      );
      code ||= aliasStatus;
      if (mode === "write" && aliasStatus !== 0) {
        // A rejecting alias and its target share the same bytes. Withhold
        // that target's output and keep independent targets eligible.
        for (const { argument, target } of stagedAliases) {
          if (invoke("--check", [argument], true) !== 0) plannedSources.delete(target);
        }
      }
    }
    for (const { file, path, target } of aliases) {
      try {
        const currentTarget = realpathSync(path);
        if (currentTarget !== target) {
          plannedSources.delete(currentTarget);
          report(file, "alias changed during formatting");
        }
      } catch (error) {
        plannedSources.delete(target);
        report(file, error);
      }
    }
    if (mode === "write") {
      const changedByInode = new Map<string, string[]>();
      const changedUnder = new Map<string, string[]>();
      for (const { path, before, contents } of sources) {
        const planned = plannedSources.get(path);
        if (!planned || contents.equals(planned)) continue;
        const key = inodeKey(before);
        const shared = changedByInode.get(key);
        if (shared) shared.push(path);
        else changedByInode.set(key, [path]);
        // A directory alias exposes every descendant, including outputs
        // whose own path is enrolled and has no symlink.
        let location = dirname(path);
        while (true) {
          const changed = changedUnder.get(location);
          if (changed) changed.push(path);
          else changedUnder.set(location, [path]);
          const parent = dirname(location);
          if (parent === location) break;
          location = parent;
        }
      }
      if (changedUnder.size > 0) {
        const checkedAliases = new Map(aliases.map(({ path, target }) => [path, target]));
        const gitCheckout =
          gitResult(canonicalRoot, ["rev-parse", "--is-inside-work-tree"]).code === 0;
        const installedPackage = gitCheckout ? undefined : new Bun.Glob("**/node_modules/{*,@*/*}");
        const workspaceRoot = join(canonicalRoot, "packages");
        let candidates: ReturnType<typeof reverseAliasCandidates>;
        try {
          candidates = reverseAliasCandidates(canonicalRoot);
        } catch (error) {
          report("write alias scan", error);
          return code || 1;
        }
        for (const { file, lookupPath } of candidates) {
          const path = join(canonicalRoot, file);
          let target: string | undefined;
          let identity: BigIntStats | undefined;
          try {
            target = realpathIfResolved(lookupPath);
            if (!target) continue;
            identity = lstatSync(target, { bigint: true, throwIfNoEntry: false });
          } catch (error) {
            // An unreadable alias could share any of the proposed writes.
            report(file, error);
            return code || 1;
          }
          if (!identity) continue;
          // A bind mount can expose a file at a different path with the same inode.
          const isFile = identity.isFile();
          const changed = isFile
            ? changedByInode.get(inodeKey(identity))
            : changedUnder.get(target);
          if (!changed) continue;
          // Bun's installed workspace links expose the same workspace by name.
          if (
            identity.isDirectory() &&
            dirname(target) === workspaceRoot &&
            installedPackage?.match(file) &&
            !file.split(sep).includes("fixtures")
          ) {
            continue;
          }
          // A checked projection has already accepted its target bytes.
          const unchecked = changed.filter((source) => {
            const projection = isFile ? path : join(path, relative(target, source));
            return projection !== source && checkedAliases.get(projection) !== source;
          });
          if (unchecked.length === 0) continue;
          for (const source of unchecked) plannedSources.delete(source);
          report(file, "unchecked alias shares a selected source's bytes");
        }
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
          writeSource(path, before, contents, formatted, options.publication);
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
  process.exit(
    runOxfmt(resolve(target ?? join(import.meta.dir, "../..")), write ? "write" : "check"),
  );
}
