/**
 * The git plumbing `brain sync` runs on: one synchronous call per command.
 * Nothing here throws; a caller reads `code` and decides what a failure means.
 */

import { existsSync } from "fs";
import { constants as osConstants } from "os";
import { join } from "path";
import { inheritedEnv } from "../../config/env.js";

/** Default watchdog timeout (ms) for remote sync git operations (`fetch`, `push`). */
export const SYNC_REMOTE_TIMEOUT_MS = 120_000;

export interface GitOptions {
  /** Keep raw stdout (e.g. NUL-separated `-z` output) without trimming. */
  raw?: boolean;
  /** Watchdog timeout in milliseconds. Remote `fetch`/`push` default to `SYNC_REMOTE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
  /** Signal that terminated the git subprocess, when it did not exit normally. */
  signal?: string;
}

const REMOTE_SUBCOMMANDS = new Set(["fetch", "push", "pull", "ls-remote", "clone"]);

function gitSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return undefined;
    if (
      arg === "-c" ||
      arg === "-C" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--config-env"
    ) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

/** Whether a `git` executable is on PATH. Spawning a missing one throws. */
export function gitInstalled(): boolean {
  return Bun.which("git") !== null;
}

/** Whether `root` has a git directory. Without git on PATH only a `.git` entry counts. */
export function isGitRepo(root: string): boolean {
  if (existsSync(join(root, ".git"))) return true;
  if (!gitInstalled()) return false;
  const proc = Bun.spawnSync(["git", "-C", root, "rev-parse", "--git-dir"], {
    env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0" }),
  });
  return proc.exitCode === 0 && !proc.signalCode;
}

/** One git config value, trimmed; empty when it is unset or there is no git to ask. */
export function gitConfig(root: string, key: string): string {
  if (!gitInstalled()) return "";
  return git(root, ["config", "--get", key]).stdout;
}

/** Run `git -C root …`. stdout is trimmed unless `raw`, which keeps NUL-separated output intact. */
export function git(
  root: string,
  args: string[],
  rawOrOpts: boolean | GitOptions = false,
): GitResult {
  const opts = typeof rawOrOpts === "boolean" ? { raw: rawOrOpts } : rawOrOpts;
  const raw = opts.raw ?? false;
  const sub = gitSubcommand(args);
  const timeout =
    opts.timeoutMs ?? (sub && REMOTE_SUBCOMMANDS.has(sub) ? SYNC_REMOTE_TIMEOUT_MS : undefined);
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0" }),
    ...(timeout !== undefined ? { timeout } : {}),
  });
  const stdoutText = proc.stdout ? new TextDecoder().decode(proc.stdout) : "";
  const stderrText = proc.stderr ? new TextDecoder().decode(proc.stderr).trim() : "";
  const signal = proc.signalCode ?? undefined;
  const signalNumber = signal ? (osConstants.signals as Record<string, number>)[signal] : undefined;
  const code =
    proc.exitCode !== null && !signal
      ? proc.exitCode
      : signalNumber !== undefined
        ? 128 + signalNumber
        : 128;
  let stderr = stderrText;
  if (code !== 0 && !stderr) {
    if (signal) stderr = `git ${sub ?? "command"} terminated by signal ${signal}`;
    else if (proc.exitCode === null) stderr = "git failed to execute";
  } else if (signal && !stderr.includes(signal)) {
    stderr = `${stderr} (terminated by signal ${signal})`;
  }
  return {
    stdout: raw ? stdoutText : stdoutText.trim(),
    stderr,
    code,
    ...(signal ? { signal } : {}),
  };
}

/**
 * The paths the index holds unmerged, once each. `-z` because without it git
 * quotes and escapes a non-ASCII or unusual path (`core.quotePath`), and the
 * quoted form names no file `git show` can find.
 */
export function unmergedPaths(root: string): string[] {
  return git(root, ["diff", "--name-only", "-z", "--diff-filter=U"], true)
    .stdout.split("\0")
    .filter(Boolean);
}

export function currentBranch(root: string): string {
  return git(root, ["branch", "--show-current"]).stdout || "(detached HEAD)";
}

/**
 * Absolute path of `name` under the git directory. `--git-path` follows a
 * linked worktree to its own `.git/worktrees/<name>/` directory, where a
 * plain `join(root, ".git", name)` would name a file that is not there.
 */
export function gitPath(root: string, name: string): string {
  return git(root, ["rev-parse", "--path-format=absolute", "--git-path", name]).stdout;
}

/** True when `ref` resolves to an object. */
export function refExists(root: string, ref: string): boolean {
  return git(root, ["rev-parse", "-q", "--verify", ref]).code === 0;
}

/** True when `ancestor` is reachable from `descendant` (a commit is its own ancestor). */
export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
}
