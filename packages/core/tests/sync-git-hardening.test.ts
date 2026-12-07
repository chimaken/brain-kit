/**
 * Failing-first regression tests for:
 * - #5145: sync `git()` coercing signal-killed `exitCode === null` to `0` and
 *   unchecked plumbing `.code` in `sync/pull.ts` and `sync/run.ts`.
 * - #5147 (Option B): always setting `GIT_TERMINAL_PROMPT=0` on sync git calls
 *   and enforcing a 120 s watchdog timeout on remote `fetch`/`push`.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { git } from "../src/lib/sync/git";
import { pendingState } from "../src/lib/sync/merge-state";
import { pull } from "../src/lib/sync/pull";
import { runSync, type PostSyncResult, type SyncEnv } from "../src/lib/sync/run";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { DEFAULT_MEDIA_POLICY } from "../src/lib/media";
import { createSyncJudge } from "../src/lib/sync/judge";

const REAL_GIT = Bun.which("git")!;
const ORIGINAL_PATH = process.env.PATH ?? "";
const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function realGit(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync([REAL_GIT, "-C", cwd, ...args]);
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

/** Create a bare remote + two clones on `main` (Odysseus fixture world). */
function makeSyncedClones(): { remote: string; local: string; peer: string } {
  const base = makeTempDir("odysseus-sync-hardening-");
  const remote = join(base, "remote.git");
  const local = join(base, "local");
  const peer = join(base, "peer");

  mkdirSync(remote);
  realGit(remote, "init", "--bare", "--initial-branch=main");

  mkdirSync(local);
  realGit(local, "init", "-b", "main");
  realGit(local, "config", "user.name", "Odysseus");
  realGit(local, "config", "user.email", "odysseus@ithaca.invalid");
  realGit(local, "remote", "add", "origin", remote);
  writeFileSync(join(local, "notes.md"), "Harbour notes from 2026-07-12.\n");
  realGit(local, "add", "notes.md");
  realGit(local, "commit", "-m", "Initial voyage log");
  realGit(local, "push", "-u", "origin", "main");

  realGit(base, "clone", "--branch", "main", remote, peer);
  realGit(peer, "config", "user.name", "Telemachus");
  realGit(peer, "config", "user.email", "telemachus@ithaca.invalid");

  return { remote, local, peer };
}

/** Prepend a shim `git` executable onto `process.env.PATH` for the duration of `fn`. */
async function withGitShim<T>(
  scriptBody: string,
  fn: (shimDir: string) => T | Promise<T>,
): Promise<T> {
  const shimDir = makeTempDir("odysseus-git-shim-");
  const shimPath = join(shimDir, "git");
  writeFileSync(shimPath, `#!/bin/sh\n${scriptBody}\n`);
  chmodSync(shimPath, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${ORIGINAL_PATH}`;
  try {
    return await fn(shimDir);
  } finally {
    process.env.PATH = prevPath;
  }
}

function makeSyncEnv(root: string): SyncEnv {
  return {
    root,
    taxonomy: buildTaxonomy({}),
    media: DEFAULT_MEDIA_POLICY,
    judge: createSyncJudge({ apiKey: null, mode: "off" }),
    today: "2026-07-12",
    async postSync(): Promise<PostSyncResult> {
      return {
        skills: "ok",
        index: "ok",
        cacheCommit: "clean",
        treeDirty: [],
        branch: "main",
        localHead: realGit(root, "rev-parse", "--short", "HEAD"),
        remoteHead: realGit(root, "rev-parse", "--short", "origin/main"),
        sync: "complete",
        warnings: [],
      };
    },
  };
}

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("sync/git signal and timeout hardening (#5145, #5147)", () => {
  test("git() returns exit code >= 128 (never 0 or 1) when killed by a signal so semantic exit 1 callers stay safe", async () => {
    const { local } = makeSyncedClones();
    await withGitShim(`kill -9 $$`, () => {
      const res = git(local, ["status"]);
      expect(res.code).toBeGreaterThanOrEqual(128);
      expect(res.stderr).toContain("SIGKILL");
    });
  });

  test("runSync() fails cleanly when git grep for conflict markers is killed by a signal", async () => {
    const { local } = makeSyncedClones();
    writeFileSync(join(local, "voyage.md"), "Setting sail from Ithaca.\n");
    realGit(local, "add", "voyage.md");
    realGit(local, "commit", "-m", "Add local commit");

    await withGitShim(
      `case " $* " in
  *" grep -l -z -E "*)
    kill -9 $$
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      async () => {
        const result = await runSync(makeSyncEnv(local));
        expect(result.status).toBe("failed");
        expect(result.reason ?? "").toContain("SIGKILL");
        expect(result.steps.push).toEqual([]);
      },
    );
  });

  test("pendingState() does not report staged=true when git diff --cached --quiet is killed by a signal", async () => {
    const { local, peer } = makeSyncedClones();
    writeFileSync(join(peer, "notes.md"), "Peer edit.\n");
    realGit(peer, "add", "notes.md");
    realGit(peer, "commit", "-m", "Peer edit");
    realGit(peer, "push", "origin", "main");

    // A no-commit squash merge with a clean index exercises `pendingState` in `merge-state.ts`.
    realGit(local, "fetch", "origin", "main");
    realGit(local, "merge", "--squash", "origin/main");
    realGit(local, "reset", "HEAD", "--", "notes.md");

    await withGitShim(
      `case " $* " in
  *" diff --cached --quiet "*)
    kill -9 $$
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const state = pendingState(local);
        expect(state.kind).toBe("none");
      },
    );
  });

  test("pull() returns fetch-failed when git fetch is terminated by a signal", async () => {
    const { local } = makeSyncedClones();
    await withGitShim(
      `for arg in "$@"; do if [ "$arg" = "fetch" ]; then kill -9 $$; fi; done
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local);
        expect(res.status).toBe("fetch-failed");
        expect(res.reason ?? "").toContain("SIGKILL");
      },
    );
  });

  test("runSync() fails cleanly when git push is terminated by a signal", async () => {
    const { local } = makeSyncedClones();
    writeFileSync(join(local, "voyage.md"), "Setting sail from Scheria.\n");
    realGit(local, "add", "voyage.md");
    realGit(local, "commit", "-m", "Add voyage note");

    await withGitShim(
      `for arg in "$@"; do if [ "$arg" = "push" ]; then kill -9 $$; fi; done
exec "${REAL_GIT}" "$@"`,
      async () => {
        const result = await runSync(makeSyncEnv(local));
        expect(result.status).toBe("failed");
        expect(result.steps.push.length).toBeGreaterThan(0);
        expect(result.steps.push.every((p) => p.status === "rejected")).toBe(true);
        expect(result.steps.push[0]!.detail).toContain("SIGKILL");
      },
    );
  });

  test("runSync() does not report up-to-date when rev-parse fails during push", async () => {
    const { local } = makeSyncedClones();
    writeFileSync(join(local, "voyage.md"), "Setting sail from Ithaca.\n");
    realGit(local, "add", "voyage.md");
    realGit(local, "commit", "-m", "Add local commit");
    const marker = join(makeTempDir("odysseus-revparse-"), "after-diff");

    // Fail `rev-parse` once `unpushable()` has run `diff --name-only` right before `pushMain()`.
    await withGitShim(
      `case " $* " in
  *" diff --name-only -z --no-renames --diff-filter=d origin/main HEAD "*)
    : > "${marker}"
    exec "${REAL_GIT}" "$@"
    ;;
  *" rev-parse "*)
    if [ -e "${marker}" ]; then
      echo "simulated rev-parse failure" >&2
      exit 128
    fi
    exec "${REAL_GIT}" "$@"
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      async () => {
        const result = await runSync(makeSyncEnv(local));
        expect(result.steps.push.length).toBeGreaterThan(0);
        expect(result.steps.push[0]!.status).toBe("rejected");
        expect(result.status).toBe("failed");
      },
    );
  });

  test("pull() handles failing git restore when setting tracked derived cache aside (pull.ts:55)", async () => {
    const { local, peer } = makeSyncedClones();
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"one"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Add cache");
    realGit(local, "push", "origin", "main");

    realGit(peer, "pull", "origin", "main");
    writeFileSync(join(peer, "peer-note.md"), "Peer update.\n");
    realGit(peer, "add", "peer-note.md");
    realGit(peer, "commit", "-m", "Peer commit");
    realGit(peer, "push", "origin", "main");

    // Local dirty derived cache so setDerivedCachesAside runs `restore`.
    writeFileSync(
      join(local, ".brain-cache", "contexts.jsonl"),
      '{"k":"a","v":"one"}\n{"k":"b","v":"two"}\n',
    );

    await withGitShim(
      `case " $* " in
  *" restore --source=HEAD --staged --worktree -- .brain-cache/contexts.jsonl "*)
    echo "simulated restore failure" >&2
    exit 1
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local);
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated restore failure");
      },
    );
  });

  test("pull() handles failing git rm --cached when setting untracked derived cache aside (pull.ts:57)", async () => {
    const { local, peer } = makeSyncedClones();
    writeFileSync(join(peer, "peer-note.md"), "Peer update.\n");
    realGit(peer, "add", "peer-note.md");
    realGit(peer, "commit", "-m", "Peer commit");
    realGit(peer, "push", "origin", "main");

    // Untracked derived cache (not in HEAD) so setDerivedCachesAside runs `rm --cached`.
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"u","v":"untracked"}\n');

    await withGitShim(
      `case " $* " in
  *" rm --cached -q --ignore-unmatch -- .brain-cache/contexts.jsonl "*)
    echo "simulated rm-cached failure" >&2
    exit 1
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local);
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated rm-cached failure");
        expect(existsSync(join(local, ".brain-cache", "contexts.jsonl"))).toBe(true);
      },
    );
  });

  test("pull() handles failing git update-index when restoring tracked derived cache after refused merge (pull.ts:68)", async () => {
    const { local, peer } = makeSyncedClones();
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"one"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Add cache");
    realGit(local, "push", "origin", "main");

    realGit(peer, "pull", "origin", "main");
    writeFileSync(join(peer, "notes.md"), "Peer change to notes.\n");
    realGit(peer, "add", "notes.md");
    realGit(peer, "commit", "-m", "Peer edits notes");
    realGit(peer, "push", "origin", "main");

    // Local dirty tracked cache + local dirty notes.md so `merge --ff-only` refuses and calls `putDerivedCachesBack`.
    writeFileSync(
      join(local, ".brain-cache", "contexts.jsonl"),
      '{"k":"a","v":"one"}\n{"k":"local","v":"dirty"}\n',
    );
    writeFileSync(join(local, "notes.md"), "Uncommitted local change to notes.\n");

    await withGitShim(
      `case " $* " in
  *" update-index --add --cacheinfo "*)
    echo "simulated update-index failure" >&2
    exit 1
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local);
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated update-index failure");
      },
    );
  });

  test("pull() handles failing git rm --cached when restoring untracked derived cache after refused merge (pull.ts:69)", async () => {
    const { local, peer } = makeSyncedClones();
    writeFileSync(join(peer, "notes.md"), "Peer change to notes.\n");
    realGit(peer, "add", "notes.md");
    realGit(peer, "commit", "-m", "Peer edits notes");
    realGit(peer, "push", "origin", "main");

    // Untracked derived cache + local dirty notes.md so setAside succeeds (1st rm --cached),
    // the merge refuses and the rollback runs `rm --cached` again (`putDerivedCachesBack`, `pull.ts`).
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"u","v":"untracked"}\n');
    writeFileSync(join(local, "notes.md"), "Uncommitted local change to notes.\n");
    const firstSeen = join(makeTempDir("odysseus-rm-count-"), "seen");

    await withGitShim(
      `case " $* " in
  *" rm --cached -q --ignore-unmatch -- .brain-cache/contexts.jsonl "*)
    if [ -e "${firstSeen}" ]; then
      echo "simulated put-back rm-cached failure" >&2
      exit 1
    fi
    : > "${firstSeen}"
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local);
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated put-back rm-cached failure");
      },
    );
  });

  test("pull() handles failing git add when staging merged derived cache conflicts (pull.ts:241)", async () => {
    const { local, peer } = makeSyncedClones();
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"base"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Base cache");
    realGit(local, "push", "origin", "main");

    realGit(peer, "pull", "origin", "main");
    writeFileSync(join(peer, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"peer"}\n');
    realGit(peer, "add", ".brain-cache/contexts.jsonl");
    realGit(peer, "commit", "-m", "Peer cache edit");
    realGit(peer, "push", "origin", "main");

    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"local"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Local cache edit");

    await withGitShim(
      `case " $* " in
  *" add -- .brain-cache/contexts.jsonl "*)
    echo "simulated cache add failure" >&2
    exit 1
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local, "merge");
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated cache add failure");
      },
    );
  });

  test("pull() handles failing git add when resolving already-pending derived cache conflicts (pull.ts:298)", async () => {
    const { local, peer } = makeSyncedClones();
    mkdirSync(join(local, ".brain-cache"), { recursive: true });
    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"base"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Base cache");
    realGit(local, "push", "origin", "main");

    realGit(peer, "pull", "origin", "main");
    writeFileSync(join(peer, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"peer"}\n');
    realGit(peer, "add", ".brain-cache/contexts.jsonl");
    realGit(peer, "commit", "-m", "Peer cache edit");
    realGit(peer, "push", "origin", "main");

    writeFileSync(join(local, ".brain-cache", "contexts.jsonl"), '{"k":"a","v":"local"}\n');
    realGit(local, "add", ".brain-cache/contexts.jsonl");
    realGit(local, "commit", "-m", "Local cache edit");

    // Pre-create a pending merge conflict on the derived cache.
    realGit(local, "fetch", "origin", "main");
    const mergeAttempt = Bun.spawnSync([
      REAL_GIT,
      "-C",
      local,
      "merge",
      "origin/main",
      "--no-edit",
    ]);
    expect(mergeAttempt.exitCode).not.toBe(0);

    await withGitShim(
      `case " $* " in
  *" add -- .brain-cache/contexts.jsonl "*)
    echo "simulated pending cache add failure" >&2
    exit 1
    ;;
esac
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = pull(local, "merge");
        expect(res.status).toBe("merge-failed");
        expect(res.reason ?? "").toContain("simulated pending cache add failure");
      },
    );
  });

  test("git() always sets GIT_TERMINAL_PROMPT=0 and applies a 120 s timeout on remote fetch/push (#5147 Option B)", async () => {
    const { local } = makeSyncedClones();
    const envLog = join(makeTempDir("odysseus-env-log-"), "prompt.txt");
    await withGitShim(
      `printf '%s' "\${GIT_TERMINAL_PROMPT-UNSET}" > "${envLog}"
exec "${REAL_GIT}" "$@"`,
      () => {
        const res = git(local, ["status"]);
        expect(res.code).toBe(0);
        expect(readFileSync(envLog, "utf8")).toBe("0");
      },
    );

    const calls: Array<{ cmd: unknown; opts: Record<string, unknown> | undefined }> = [];
    const orig = Bun.spawnSync;
    const spy = spyOn(Bun, "spawnSync").mockImplementation(((
      cmd: unknown,
      opts?: Record<string, unknown>,
    ) => {
      calls.push({ cmd, opts });
      return orig(
        cmd as Parameters<typeof Bun.spawnSync>[0],
        opts as Parameters<typeof Bun.spawnSync>[1],
      );
    }) as typeof Bun.spawnSync);
    try {
      git(local, ["fetch", "origin", "main"]);
      git(local, ["push", "origin", "main"]);
      git(local, ["status"]);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toHaveLength(3);
    expect((calls[0]!.opts?.env as Record<string, string> | undefined)?.GIT_TERMINAL_PROMPT).toBe(
      "0",
    );
    expect(calls[0]!.opts?.timeout).toBe(120_000);
    expect((calls[1]!.opts?.env as Record<string, string> | undefined)?.GIT_TERMINAL_PROMPT).toBe(
      "0",
    );
    expect(calls[1]!.opts?.timeout).toBe(120_000);
    expect((calls[2]!.opts?.env as Record<string, string> | undefined)?.GIT_TERMINAL_PROMPT).toBe(
      "0",
    );
    expect(calls[2]!.opts?.timeout).toBeUndefined();
  });

  test("git() terminates a hanging remote fetch when the watchdog timeout expires (#5147)", async () => {
    const { local } = makeSyncedClones();
    await withGitShim(`sleep 2`, () => {
      const start = performance.now();
      const res = (git as (r: string, a: string[], o?: unknown) => ReturnType<typeof git>)(
        local,
        ["fetch", "origin", "main"],
        { timeoutMs: 150 },
      );
      const elapsed = performance.now() - start;
      expect(res.code).not.toBe(0);
      expect(elapsed).toBeLessThan(1_500);
    });
  });
});
