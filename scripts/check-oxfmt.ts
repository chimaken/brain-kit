// Runs oxfmt (check-only by default, or --write via `bun run format`) with the
// curated config in .oxfmtrc.json over the staged rollout scope (#5137).
//
// Mirrors scripts/check-oxlint.ts: `bun x` resolves the oxfmt pinned in the
// root package.json (spelled `bun x` rather than `bunx` so environments without
// the bunx symlink still work), and the file list comes from `listTree`
// (#5064) rather than oxfmt's own directory walk so local runs and CI check
// the exact same set.

import { lstatSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "path";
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
  const command = options.binary ?? ["bun", "x", "oxfmt"];
  const canonicalRoot = realpathSync(root);
  const configArgs = formatterConfigArgs(canonicalRoot);
  const selectedPaths = new Set(files.map((file) => join(canonicalRoot, file)));
  const directPaths: string[] = [];
  const resolvedInputs: { file: string; path: string; target: string }[] = [];
  for (const file of files) {
    const path = join(canonicalRoot, file);
    const target = realpathSync(path);
    if (!selectedPaths.has(target)) {
      console.error(`check-oxfmt: ${file} links outside the selected source files.`);
      return 1;
    }
    resolvedInputs.push({ file, path, target });
    // An in-scope alias is covered by formatting its already selected target.
    if (path === target) directPaths.push(`./${file}`);
  }
  const inputsStillMatch = (): boolean => {
    for (const { file, path, target } of resolvedInputs) {
      const source = lstatSync(path, { throwIfNoEntry: false });
      if (!source || realpathSync(path) !== target) {
        console.error(`check-oxfmt: the selected source path changed at ${file}.`);
        return false;
      }
      if (path !== target) continue;
      if (!source.isFile()) {
        console.error(`check-oxfmt: expected a regular source file at ${file}.`);
        return false;
      }
      if (mode === "write" && source.nlink > 1) {
        console.error(
          `check-oxfmt: ${file} shares an inode with another path. Formatting requires a separate source file.`,
        );
        return false;
      }
    }
    return true;
  };
  const pathBatches = batches(directPaths);
  const invoke = (flag: "--check" | "--write", quiet = false): number | null => {
    let code = 0;
    for (const batch of pathBatches) {
      // Recheck the selection, including aliases that are covered by another
      // argument, before reusing the path batch.
      if (!inputsStillMatch()) return null;
      const run = Bun.spawnSync([...command, flag, ...configArgs, ...batch], {
        cwd: canonicalRoot,
        stdout: quiet ? "pipe" : "inherit",
        stderr: quiet ? "pipe" : "inherit",
      });
      if (run.exitCode !== 0) code = run.exitCode ?? 1;
    }
    return inputsStillMatch() ? code : null;
  };
  if (mode === "check") return invoke("--check") ?? 1;
  const pass1 = invoke("--write");
  if (pass1 !== 0) return pass1 ?? 1;
  // oxfmt 0.81.0 takes two passes to reach a fixed point on a handful of densely
  // packed files; verify silently and run one stabilizing pass when needed so a
  // single `bun run format` leaves `bun run format:check` green.
  const verified = invoke("--check", true);
  if (verified === null) return 1;
  if (verified === 0) return 0;
  const pass2 = invoke("--write");
  return (pass2 !== 0 ? pass2 : invoke("--check")) ?? 1;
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
