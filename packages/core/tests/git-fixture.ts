/**
 * Git helpers for tests that need a brain inside a real repository. Not a
 * test file itself. Commits use a fixed fictional identity, so no host git
 * config is needed, and none is read: every child runs with the system and
 * global configuration files ignored, so an ambient signing, hooks or
 * default-branch setting never reaches a fixture.
 *
 * This is the one Git runner for test files: `scripts/checks/check-test-helpers.ts`
 * refuses a local `function git(` or `const git =` anywhere else.
 */

import { afterEach, beforeEach, expect } from "bun:test";

/** Command-scoped, so they outrank repository and environment-scoped configuration too (#3485). */
const FIXTURE_FLAGS = [
  "-c",
  "user.name=Odysseus",
  "-c",
  "user.email=odysseus@example.invalid",
  "-c",
  "commit.gpgSign=false",
  "-c",
  "tag.gpgSign=false",
  "-c",
  "tag.forceSignAnnotated=false",
];

/**
 * The child environment: the test process's own, which keeps the
 * `GIT_CONFIG_COUNT` entries the test preload adds, with the system and
 * global configuration files switched off.
 */
function fixtureEnv(): Record<string, string | undefined> {
  return { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

/** Run Git in `root` without asserting success, for callers where failing is the point. */
export function gitResult(
  root: string,
  ...args: string[]
): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...FIXTURE_FLAGS, "-C", root, ...args], {
    env: fixtureEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  return {
    code: proc.exitCode ?? 1,
    stdout: decoder.decode(proc.stdout),
    stderr: decoder.decode(proc.stderr),
  };
}

/** Run Git in `root`, fail the test unless it exits 0, and return its trimmed output. */
export function git(root: string, ...args: string[]): string {
  const { code, stdout, stderr } = gitResult(root, ...args);
  expect(code, `git ${args.join(" ")}: ${stderr}`).toBe(0);
  return stdout.trim();
}

/** Make `root` a repository on `main` holding everything in it as one commit. */
export function initBrainRepo(root: string): void {
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
}

/** `git count-objects -v`'s loose-object count. */
export function looseCount(root: string): number {
  return Number(git(root, "count-objects", "-v").match(/^count: (\d+)$/m)![1]);
}

/** Every ref with the object it points at, sorted. */
export function refs(root: string): string[] {
  return git(root, "for-each-ref", "--format=%(refname) %(objectname)")
    .split("\n")
    .filter(Boolean)
    .sort();
}

/**
 * Make `root` a repository with one commit, a tag and a filter-branch style
 * backup ref (unless `backup` is false), all packed, so it starts with no
 * loose objects at all.
 */
export function initRepo(root: string, opts: { backup?: boolean } = {}): void {
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  git(root, "tag", "v1");
  if (opts.backup !== false) git(root, "update-ref", "refs/original/refs/heads/main", "HEAD");
  git(root, "repack", "-a", "-d", "-q");
  git(root, "prune-packed");
  expect(looseCount(root)).toBe(0);
}

/** Write `n` distinct loose blobs; returns each one's object id and content. */
export function writeLooseBlobs(root: string, n: number): { oid: string; content: string }[] {
  const blobs: { oid: string; content: string }[] = [];
  for (let i = 0; i < n; i++) {
    const content = `loose blob ${i}\n`;
    const proc = Bun.spawnSync(["git", "-C", root, "hash-object", "-w", "--stdin"], {
      stdin: new TextEncoder().encode(content),
      stdout: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    blobs.push({ oid: new TextDecoder().decode(proc.stdout).trim(), content });
  }
  return blobs;
}

/** Assert every blob is still in the object store with its exact content. */
export function expectBlobsIntact(root: string, blobs: { oid: string; content: string }[]): void {
  expect(blobs.length).toBeGreaterThan(0);
  for (const { oid, content } of blobs) {
    const proc = Bun.spawnSync(["git", "-C", root, "cat-file", "blob", oid], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, `blob ${oid} is gone: ${new TextDecoder().decode(proc.stderr)}`).toBe(0);
    expect(new TextDecoder().decode(proc.stdout)).toBe(content);
  }
}

/** Every reflog entry of every ref, so a test can show none was expired. */
export function reflogs(root: string): string[] {
  return git(root, "reflog", "show", "--all", "--format=%gd %H %gs")
    .split("\n")
    .filter(Boolean)
    .sort();
}

/**
 * `env` with commit and tag signing disabled at command scope, for a fixture
 * whose product commands commit too. The entries go after any inherited
 * `GIT_CONFIG_COUNT` ones, so they outrank global, repository and earlier
 * environment configuration without touching the host's settings.
 */
export function withoutSigning(env: Record<string, string>): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "commit.gpgSign",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
    [`GIT_CONFIG_KEY_${count + 1}`]: "tag.gpgSign",
    [`GIT_CONFIG_VALUE_${count + 1}`]: "false",
  };
}

/**
 * Opt one test file into unsigned fixture and product commits, including
 * in-process Git children. Unlike a preload override, this runs only where
 * requested; signing-policy tests keep their original environment (#3485).
 */
export function withoutSigningForEach(): void {
  let before: Record<string, string> = {};
  beforeEach(() => {
    before = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[0].startsWith("GIT_CONFIG_") && entry[1] !== undefined,
      ),
    );
    Object.assign(process.env, withoutSigning(before));
  });
  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_CONFIG_") && !(key in before)) delete process.env[key];
    }
    Object.assign(process.env, before);
  });
}
