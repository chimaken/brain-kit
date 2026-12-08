import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { retainSettledAdmission, STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import {
  createKeyedLock,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { createPermissionWiring } from "../src/permission-hooks";
import { MUTATING_TOOL_MATCHER } from "../src/tool-policy";
import { createTurnLockBinding } from "../src/turn-lock";
import { git, gitResult } from "../../core/tests/git-fixture";

const ALLOWED_REMOTE_URL = "ssh://git@ithaca.example/odysseus/voyage.git";
const FORBIDDEN_REMOTE_URL = "ssh://git@ithaca.example/suitors/ambush.git";
const OUTWARD_ALLOW = [
  { command: "^git push origin ", remotes: ["ithaca.example/odysseus/*"], index: 0 },
];

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function gitBinaryPath(): string {
  const resolved = Bun.which("git");
  if (!resolved) throw new Error("git binary is required for local Git remote oracle tests");
  return resolved;
}

function createLocalGitOracle(initialRemoteUrl = ALLOWED_REMOTE_URL) {
  const base = mkdtempSync(join(tmpdir(), "odysseus-standing-git-wait-"));
  tempRoots.push(base);
  const brain = join(base, "brain");
  const stateDir = join(base, "state");
  const remotesDir = join(base, "remotes");
  const allowedBare = join(remotesDir, "odysseus", "voyage.git");
  const forbiddenBare = join(remotesDir, "suitors", "ambush.git");
  const oracleLog = join(base, "ssh-oracle.log");
  const oracleScript = join(base, "git-ssh-oracle.sh");

  mkdirSync(brain, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(allowedBare, { recursive: true });
  mkdirSync(forbiddenBare, { recursive: true });

  git(base, "init", "--bare", allowedBare);
  git(base, "init", "--bare", forbiddenBare);
  git(brain, "init", "-b", "main");
  writeFileSync(join(brain, "voyage.md"), "Chart the course to Ithaca.\n");
  git(brain, "add", "voyage.md");
  git(brain, "commit", "-m", "Chart the course");
  git(brain, "remote", "add", "origin", initialRemoteUrl);

  const headSha = git(brain, "rev-parse", "HEAD");
  expect(headSha).toMatch(/^[0-9a-f]{40}$/);

  writeFileSync(
    oracleScript,
    [
      "#!/bin/sh",
      "set -eu",
      'host=""',
      'cmd=""',
      'for arg in "$@"; do',
      '  host="$cmd"',
      '  cmd="$arg"',
      "done",
      'printf \'%s %s\\n\' "$host" "$cmd" >> "$ORACLE_LOG"',
      "repo_rel=$(printf '%s' \"$cmd\" | sed -n \"s/^git-receive-pack '\\(.*\\)'\\$/\\1/p\")",
      'if [ -z "$repo_rel" ]; then',
      '  echo "unexpected remote command: $cmd" >&2',
      "  exit 2",
      "fi",
      'exec git-receive-pack "$REMOTES_DIR$repo_rel"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(oracleScript, 0o755);

  // Live view pointing directly at `brain` so out-of-lock `.git/config` edits
  // are visible to `resolveOutwardGitRemote` just like a live governed turn.
  const maintenance = {
    tempDomain: { statePath: join(stateDir, "maintenance-state.db") },
    startupView: {
      brain,
      root: brain,
      storage: { root: brain, retain() {}, release() {} },
      cleanup() {},
    },
  };

  return {
    brain,
    allowedBare,
    forbiddenBare,
    headSha,
    oracleLog,
    maintenance,
    setOriginUrl(url: string) {
      const configPath = join(brain, ".git/config");
      const current = readFileSync(configPath, "utf8");
      const updated = current.replace(
        /(\[remote "origin"\][\s\S]*?\burl\s*=\s*)[^\n]+/,
        `$1${url}`,
      );
      expect(updated).not.toBe(current);
      writeFileSync(configPath, updated);
    },
    executePush(command: string) {
      const gitBin = gitBinaryPath();
      const child = Bun.spawnSync(["/bin/sh", "-c", command], {
        cwd: brain,
        env: {
          PATH: [dirname(gitBin), "/usr/bin:/bin"].join(":"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSH_VARIANT: "simple",
          GIT_SSH_COMMAND: oracleScript,
          ORACLE_LOG: oracleLog,
          REMOTES_DIR: remotesDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: child.exitCode,
        stdout: child.stdout.toString("utf8"),
        stderr: child.stderr.toString("utf8"),
      };
    },
    bareHead(bareDir: string): string | null {
      const res = gitResult(base, "--git-dir", bareDir, "rev-parse", "--verify", "refs/heads/main");
      return res.code === 0 ? res.stdout.trim() : null;
    },
    oracleLines(): string[] {
      return existsSync(oracleLog)
        ? readFileSync(oracleLog, "utf8").trim().split("\n").filter(Boolean)
        : [];
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createMutableSafety(initial?: Partial<AdmissionSafetySnapshot>) {
  let state: AdmissionSafetySnapshot = {
    evidenceRevision: "1",
    trustRevision: "1",
    authorityEpoch: "1",
    scope: "ithaca",
    policyHash: "odysseus-policy",
    restricted: false,
    recordingAvailable: true,
    authorityCurrent: true,
    ...initial,
  };
  let nextPending: (() => Promise<void>) | undefined;
  const safety: AdmissionSafety = {
    read: () => ({ ...state }),
    *pendingRecording() {
      if (!nextPending) return;
      const run = nextPending;
      nextPending = undefined;
      yield run();
    },
    subscribe: () => () => {},
  };
  return {
    safety,
    read: () => ({ ...state }),
    update(patch: Partial<AdmissionSafetySnapshot>) {
      state = { ...state, ...patch };
    },
    armPending(fn: () => Promise<void>) {
      nextPending = fn;
    },
  };
}

describe("Claude standing-rule Git admission across final waits (#4638)", () => {
  test("dispatch-preparation wait: out-of-lock .git/config change rejects stale standing admission and never dispatches", async () => {
    const oracle = createLocalGitOracle(ALLOWED_REMOTE_URL);
    const mutableSafety = createMutableSafety();
    const controller = new AbortController();
    const requests: PermissionRequest[] = [];
    const log: string[] = [];
    const enteredPrepare = deferred();
    const releasePrepare = deferred();

    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: oracle.maintenance,
        req: {
          prompt: "Push the voyage notes",
          signal: controller.signal,
          workerSandbox: {
            brain: oracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: mutableSafety.safety,
            requestPermission: async (request) => {
              requests.push(request);
              return { behavior: "allow" };
            },
            inputSafety: {
              ready: async () => {},
              begin: async () => {},
              result: async () => {},
              refused: async (id: string, denied?: boolean) => {
                log.push(`refused:${id}:${denied}`);
              },
              prepareDispatch: async (id: string) => {
                log.push(`prepare:${id}`);
                enteredPrepare.resolve();
                await releasePrepare.promise;
                return {
                  commit: (validate) => {
                    const refusal = validate?.();
                    if (refusal) throw new Error(refusal);
                    log.push("commit");
                  },
                  cancel: async () => {
                    log.push("cancel");
                  },
                };
              },
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: oracle.brain,
        turnLock,
        childEnv: {},
        log: () => {},
      });

      const pendingCall = wiring.canUseTool!("Bash", { command: "git push origin main" }, {
        toolUseID: "wait-prepare-1",
        signal: controller.signal,
      } as never);

      await enteredPrepare.promise;
      // Out-of-lock edit of .git/config after standing-rule admission and before final dispatch.
      // Evidence, trust, and authority revisions remain completely unchanged.
      oracle.setOriginUrl(FORBIDDEN_REMOTE_URL);
      releasePrepare.resolve();

      const result = await pendingCall;
      if (result?.behavior === "allow") {
        const effective = result.updatedInput ?? { command: "git push origin main" };
        const pushed = oracle.executePush(String(effective.command));
        expect(pushed.exitCode, pushed.stderr).toBe(0);
      }

      expect(requests.map((r) => r.kind)).toEqual(["tool"]);
      expect(
        oracle.bareHead(oracle.forbiddenBare),
        "CLAUDE_STANDING_GIT_PREPARE_WAIT_NO_DISPATCH",
      ).toBeNull();
      expect(oracle.oracleLines(), "CLAUDE_STANDING_GIT_PREPARE_WAIT_NO_DISPATCH").toEqual([]);
      expect(result, "CLAUDE_STANDING_GIT_PREPARE_WAIT_NO_DISPATCH").toEqual({
        behavior: "deny",
        message: STALE_SAFETY_ADMISSION,
      });
      expect(log).toEqual(["prepare:wait-prepare-1", "cancel", "refused:wait-prepare-1:true"]);
    } finally {
      turnLock.close();
    }
  });

  test("pending-recording wait: out-of-lock .git/config change after prepareDispatch rejects stale standing admission and never dispatches", async () => {
    const oracle = createLocalGitOracle(ALLOWED_REMOTE_URL);
    const mutableSafety = createMutableSafety();
    const controller = new AbortController();
    const requests: PermissionRequest[] = [];
    const log: string[] = [];
    const enteredPending = deferred();
    const releasePending = deferred();

    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: oracle.maintenance,
        req: {
          prompt: "Push the voyage notes",
          signal: controller.signal,
          workerSandbox: {
            brain: oracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: mutableSafety.safety,
            requestPermission: async (request) => {
              requests.push(request);
              return { behavior: "allow" };
            },
            inputSafety: {
              ready: async () => {},
              begin: async () => {},
              result: async () => {},
              refused: async (id: string, denied?: boolean) => {
                log.push(`refused:${id}:${denied}`);
              },
              prepareDispatch: async (id: string) => {
                log.push(`prepare:${id}`);
                // Arm the post-preparation pendingRecording wait inside admitToolDispatch.
                mutableSafety.armPending(async () => {
                  log.push("pending-wait");
                  enteredPending.resolve();
                  await releasePending.promise;
                });
                return {
                  commit: () => {
                    // Intentionally does not re-call validate: only admitToolDispatch's
                    // post-pending validate() check can refuse this stale standing rule.
                    log.push("commit");
                  },
                  cancel: async () => {
                    log.push("cancel");
                  },
                };
              },
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: oracle.brain,
        turnLock,
        childEnv: {},
        log: () => {},
      });

      const pendingCall = wiring.canUseTool!("Bash", { command: "git push origin main" }, {
        toolUseID: "wait-pending-1",
        signal: controller.signal,
      } as never);

      await enteredPending.promise;
      oracle.setOriginUrl(FORBIDDEN_REMOTE_URL);
      releasePending.resolve();

      const result = await pendingCall;
      if (result?.behavior === "allow") {
        const effective = result.updatedInput ?? { command: "git push origin main" };
        const pushed = oracle.executePush(String(effective.command));
        expect(pushed.exitCode, pushed.stderr).toBe(0);
      }

      expect(requests.map((r) => r.kind)).toEqual(["tool"]);
      expect(
        oracle.bareHead(oracle.forbiddenBare),
        "CLAUDE_STANDING_GIT_PENDING_WAIT_NO_DISPATCH",
      ).toBeNull();
      expect(oracle.oracleLines(), "CLAUDE_STANDING_GIT_PENDING_WAIT_NO_DISPATCH").toEqual([]);
      expect(result, "CLAUDE_STANDING_GIT_PENDING_WAIT_NO_DISPATCH").toEqual({
        behavior: "deny",
        message: STALE_SAFETY_ADMISSION,
      });
      expect(log).toEqual([
        "prepare:wait-pending-1",
        "pending-wait",
        "cancel",
        "refused:wait-pending-1:true",
      ]);
    } finally {
      turnLock.close();
    }
  });

  test("unchanged rule-matching remote still dispatches and pushes to the allowed local bare repository", async () => {
    const oracle = createLocalGitOracle(ALLOWED_REMOTE_URL);
    const mutableSafety = createMutableSafety();
    const controller = new AbortController();
    const requests: PermissionRequest[] = [];
    const log: string[] = [];

    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: oracle.maintenance,
        req: {
          prompt: "Push the voyage notes",
          signal: controller.signal,
          workerSandbox: {
            brain: oracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: mutableSafety.safety,
            requestPermission: async (request) => {
              requests.push(request);
              return { behavior: "allow" };
            },
            inputSafety: {
              ready: async () => {},
              begin: async () => {},
              result: async () => {},
              refused: async (id: string) => {
                log.push(`refused:${id}`);
              },
              prepareDispatch: async (id: string) => {
                log.push(`prepare:${id}`);
                mutableSafety.armPending(async () => {
                  log.push("pending-wait");
                });
                return {
                  commit: (validate) => {
                    const refusal = validate?.();
                    if (refusal) throw new Error(refusal);
                    log.push("commit");
                  },
                  cancel: async () => {
                    log.push("cancel");
                  },
                };
              },
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: oracle.brain,
        turnLock,
        childEnv: {},
        log: () => {},
      });

      const result = await wiring.canUseTool!("Bash", { command: "git push origin main" }, {
        toolUseID: "unchanged-1",
        signal: controller.signal,
      } as never);

      expect(requests.map((r) => r.kind)).toEqual(["tool"]);
      expect(result).toEqual({ behavior: "allow" });
      const pushed = oracle.executePush("git push origin main");
      expect(pushed.exitCode, pushed.stderr).toBe(0);
      expect(oracle.oracleLines()).toEqual([
        "git@ithaca.example git-receive-pack '/odysseus/voyage.git'",
      ]);
      expect(oracle.bareHead(oracle.allowedBare)).toBe(oracle.headSha);
      expect(oracle.bareHead(oracle.forbiddenBare)).toBeNull();
      expect(log).toEqual(["prepare:unchanged-1", "pending-wait", "commit"]);
    } finally {
      turnLock.close();
    }
  });

  test("explicit card preserves O2 settled sibling recording while standing-rule admission still rejects settled restriction", async () => {
    // 1. Explicit card for non-rule-matching remote survives verified O2 sibling settlement.
    const explicitOracle = createLocalGitOracle(FORBIDDEN_REMOTE_URL);
    const explicitSafety = createMutableSafety();
    const explicitController = new AbortController();
    const explicitRequests: PermissionRequest[] = [];
    const explicitLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: explicitController.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: explicitOracle.maintenance,
        req: {
          prompt: "Push to the reviewed destination",
          signal: explicitController.signal,
          workerSandbox: {
            brain: explicitOracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: explicitSafety.safety,
            requestPermission: async (request) => {
              explicitRequests.push(request);
              return { behavior: "allow" };
            },
            inputSafety: {
              ready: async () => {},
              begin: async () => {},
              result: async () => {},
              prepareDispatch: async () => {
                explicitSafety.armPending(async () => {
                  const before = explicitSafety.read();
                  explicitSafety.update({ evidenceRevision: "2", restricted: true });
                  retainSettledAdmission(explicitSafety.safety, before, explicitSafety.read());
                });
                return {
                  commit: (validate) => {
                    const refusal = validate?.();
                    if (refusal) throw new Error(refusal);
                  },
                  cancel: async () => {},
                };
              },
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: explicitOracle.brain,
        turnLock: explicitLock,
        childEnv: {},
        log: () => {},
      });

      const explicitResult = await wiring.canUseTool!("Bash", { command: "git push origin main" }, {
        toolUseID: "explicit-o2-1",
        signal: explicitController.signal,
      } as never);
      expect(explicitRequests[0]?.kind).toBe("command");
      expect(explicitRequests[0]?.description).toContain("ithaca.example/suitors/ambush.git");
      expect(explicitResult, "CLAUDE_EXPLICIT_CARD_PRESERVES_O2_SETTLEMENT").toEqual({
        behavior: "allow",
      });
      const pushed = explicitOracle.executePush("git push origin main");
      expect(pushed.exitCode, pushed.stderr).toBe(0);
      expect(explicitOracle.bareHead(explicitOracle.forbiddenBare)).toBe(explicitOracle.headSha);
    } finally {
      explicitLock.close();
    }

    // 2. Standing-rule admission does NOT survive settled restriction (O2 never grants standing authority).
    const standingOracle = createLocalGitOracle(ALLOWED_REMOTE_URL);
    const standingSafety = createMutableSafety();
    const standingController = new AbortController();
    const standingLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: standingController.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: standingOracle.maintenance,
        req: {
          prompt: "Push the voyage notes",
          signal: standingController.signal,
          workerSandbox: {
            brain: standingOracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: standingSafety.safety,
            requestPermission: async () => ({ behavior: "allow" }),
            inputSafety: {
              ready: async () => {},
              begin: async () => {},
              result: async () => {},
              prepareDispatch: async () => {
                standingSafety.armPending(async () => {
                  const before = standingSafety.read();
                  standingSafety.update({ evidenceRevision: "2", restricted: true });
                  retainSettledAdmission(standingSafety.safety, before, standingSafety.read());
                });
                return {
                  commit: (validate) => {
                    const refusal = validate?.();
                    if (refusal) throw new Error(refusal);
                  },
                  cancel: async () => {},
                };
              },
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: standingOracle.brain,
        turnLock: standingLock,
        childEnv: {},
        log: () => {},
      });

      const standingResult = await wiring.canUseTool!("Bash", { command: "git push origin main" }, {
        toolUseID: "standing-o2-1",
        signal: standingController.signal,
      } as never);
      expect(standingResult, "CLAUDE_STANDING_RULE_REJECTS_SETTLED_RESTRICTION").toEqual({
        behavior: "deny",
        message: STALE_SAFETY_ADMISSION,
      });
      expect(standingOracle.bareHead(standingOracle.allowedBare)).toBeNull();
    } finally {
      standingLock.close();
    }
  });

  test("explicit card remains bound to its exact approved action/recipient and still refuses trust changes", async () => {
    const runExplicit = async (options: {
      decision: PermissionDecision;
      changeTrustInPrepare?: boolean;
    }) => {
      const oracle = createLocalGitOracle(FORBIDDEN_REMOTE_URL);
      const mutableSafety = createMutableSafety();
      const controller = new AbortController();
      const turnLock = createTurnLockBinding({
        turn: { ended: false, pendingReleases: new Map() },
        writeLock: createKeyedLock(),
        lockWaitMs: 1000,
        log: () => {},
        admission: { signal: controller.signal },
      });
      try {
        const wiring = createPermissionWiring({
          maintenance: oracle.maintenance,
          req: {
            prompt: "Push to the reviewed destination",
            signal: controller.signal,
            workerSandbox: {
              brain: oracle.brain,
              profile: "governed",
              commandPolicy: {
                hash: "odysseus-policy",
                deny: [],
                confirm: [],
                outwardAllow: OUTWARD_ALLOW,
              },
            } as unknown as WorkerSandbox,
            bridge: {
              emit: () => {},
              admissionSafety: mutableSafety.safety,
              requestPermission: async () => options.decision,
              inputSafety: {
                ready: async () => {},
                begin: async () => {},
                result: async () => {},
                prepareDispatch: async () => {
                  if (options.changeTrustInPrepare) {
                    mutableSafety.update({ trustRevision: "2" });
                  }
                  return {
                    commit: (validate) => {
                      const refusal = validate?.();
                      if (refusal) throw new Error(refusal);
                    },
                    cancel: async () => {},
                  };
                },
              },
            },
          },
          allowedTools: [],
          confirmPatterns: [],
          brainPath: oracle.brain,
          turnLock,
          childEnv: {},
          log: () => {},
        });
        const result = await wiring.canUseTool!("Bash", { command: "git push origin main" }, {
          toolUseID: "explicit-bound-1",
          signal: controller.signal,
        } as never);
        if (result?.behavior === "allow") {
          oracle.executePush(
            String((result.updatedInput ?? { command: "git push origin main" }).command),
          );
        }
        return { result, pushed: oracle.oracleLines().length > 0 };
      } finally {
        turnLock.close();
      }
    };

    const editedRecipient = await runExplicit({
      decision: {
        behavior: "allow",
        updatedInput: { command: "git push ssh://git@ithaca.example/cyclops/cave.git main" },
      },
    });
    expect(editedRecipient.result?.behavior).toBe("deny");
    expect(editedRecipient.pushed).toBe(false);

    const trustChanged = await runExplicit({
      decision: { behavior: "allow" },
      changeTrustInPrepare: true,
    });
    expect(trustChanged.result).toEqual({
      behavior: "deny",
      message: STALE_SAFETY_ADMISSION,
    });
    expect(trustChanged.pushed).toBe(false);
  });

  test("fenced PreToolUse parallel hook without pending recording still rechecks standing Git remote", async () => {
    const oracle = createLocalGitOracle(ALLOWED_REMOTE_URL);
    const mutableSafety = createMutableSafety();
    const controller = new AbortController();

    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });

    try {
      const wiring = createPermissionWiring({
        maintenance: oracle.maintenance,
        req: {
          prompt: "Push the voyage notes",
          signal: controller.signal,
          workerSandbox: {
            brain: oracle.brain,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: OUTWARD_ALLOW,
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: mutableSafety.safety,
            requestPermission: async () => ({ behavior: "allow" }),
          },
        },
        allowedTools: ["Bash"],
        confirmPatterns: [],
        brainPath: oracle.brain,
        turnLock,
        childEnv: {},
        log: () => {},
      });

      const mutating = wiring.hooks!.PreToolUse!.find(
        (group) => group.matcher === MUTATING_TOOL_MATCHER,
      )!.hooks[0]!;
      const enforcement = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
      const hookInput = {
        hook_event_name: "PreToolUse" as const,
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
        tool_use_id: "parallel-fenced-1",
      };

      const mutatingOut = await mutating(hookInput as never, "parallel-fenced-1", {
        signal: controller.signal,
      });
      expect(
        "hookSpecificOutput" in mutatingOut ? mutatingOut.hookSpecificOutput : undefined,
      ).toBeUndefined();

      // Out-of-lock edit of .git/config after mutatingHook admitted via standing rule,
      // before the parallel enforcementHook exits fenced (with zero pendingRecording waits).
      oracle.setOriginUrl(FORBIDDEN_REMOTE_URL);
      const enforcementOut = await enforcement(hookInput as never, "parallel-fenced-1", {
        signal: controller.signal,
      });

      const specific =
        "hookSpecificOutput" in enforcementOut ? enforcementOut.hookSpecificOutput : undefined;
      const denied =
        specific?.hookEventName === "PreToolUse" && specific.permissionDecision === "deny";
      if (!denied) {
        const pushed = oracle.executePush("git push origin main");
        expect(pushed.exitCode, pushed.stderr).toBe(0);
      }
      expect(
        oracle.bareHead(oracle.forbiddenBare),
        "CLAUDE_FENCED_PARALLEL_HOOK_NO_DISPATCH",
      ).toBeNull();
      expect(specific, "CLAUDE_FENCED_PARALLEL_HOOK_NO_DISPATCH").toMatchObject({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: STALE_SAFETY_ADMISSION,
      });
    } finally {
      turnLock.close();
    }
  });
});
