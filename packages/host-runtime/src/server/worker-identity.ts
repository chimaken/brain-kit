/** Host-only identity broker client. No authority from this module enters a payload. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { parseProcStat } from "./proc-identity.js";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { workerIdentityHelperInput } from "@schlessera/brain-ui-sdk/internal/env";
import {
  WORKER_IDENTITY_CLIENT,
  WORKER_IDENTITY_FALLBACK,
  WORKER_IDENTITY_STOP,
  WORKER_IDENTITY_SUPERVISOR,
} from "./worker-identity-program.js";
import {
  runWorkerStepsAsync,
  runWorkerStepsSync,
  workerStep,
  workerStepRun,
  workerStepSleep,
  type WorkerSteps,
} from "./worker-steps.js";

export const WORKER_IDENTITY_HELPER_ENV = "BRAIN_UI_WORKER_IDENTITY_HELPER";
export class WorkerIdentityCleanupError extends Error {
  readonly cleanupUnconfirmed = true;
  constructor(
    message: string,
    readonly close?: () => Promise<void>,
  ) {
    super(message);
    this.name = "WorkerIdentityCleanupError";
  }
}
export function workerCleanupUnconfirmed(
  error: unknown,
): error is { cleanupUnconfirmed: true; close?: () => Promise<void> } {
  return (
    typeof error === "object" &&
    error !== null &&
    "cleanupUnconfirmed" in error &&
    error.cleanupUnconfirmed === true
  );
}
/** Internal malformed/legacy handoff: retain accounting, but no retry can run. */
export function reportStrandedWorkerCleanup(
  backend: "claude" | "pi",
  charge: { bytes: number; turnTempBytes: number },
  error: unknown,
): void {
  try {
    process.stderr.write(
      JSON.stringify({
        kind: "worker_cleanup_stranded",
        backend,
        reason: "missing_retryable_close",
        bytes: charge.bytes,
        turnTempBytes: charge.turnTempBytes,
        errorClass: error instanceof Error ? error.name : "UnknownError",
        message: String(error).slice(0, 2000),
      }) + "\n",
    );
  } catch {
    /* Diagnostics cannot replace the original launch refusal or release its charge. */
  }
}
export interface IdentityRoot {
  name: "state" | "temp";
  path: string;
  bytes: number;
}
/** The supervisor's setup steps, in order, as its progress record names them (#3664). */
const SETUP_STEPS = new Set([
  "started",
  "listening",
  "launch-sent",
  "launch-acked",
  "status-read",
  "mounts-acked",
]);
/** The largest progress record read; the supervisor writes about 60 bytes. */
const SETUP_PROGRESS_BYTES = 128;
interface Ready {
  ok: true;
  workerUid: number;
  worker: { pid: number; start: string };
  roots: Record<string, { fd: number; dev: number; ino: number }>;
}

/** Resolve only trusted host configuration, never a worker's child environment. */
export function workerIdentityHelper(): string | undefined {
  const raw = workerIdentityHelperInput();
  if (raw === undefined || raw === "") return undefined;
  const value = raw.trim();
  if (!value) throw new Error(`${WORKER_IDENTITY_HELPER_ENV} cannot be whitespace`);
  if (!isAbsolute(value))
    throw new Error(`${WORKER_IDENTITY_HELPER_ENV} must be an absolute executable path`);
  const info = lstatSync(value);
  if (!info.isFile() || (info.mode & 0o022) !== 0 || !(info.mode & 0o111) || info.uid !== 0)
    throw new Error(
      `${WORKER_IDENTITY_HELPER_ENV} must name a root-owned executable that is not group/world writable`,
    );
  return realpathSync(value);
}

/** Original process identity; PID alone never authenticates a retained launch. */
function processIdentity(pid: number): { pid: number; start: string } {
  return { pid, start: parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8")).start };
}

/** Construct the coordinator argv after the unchanged worker-entry descriptor filter. */
export function prepareWorkerIdentity(
  helper: string,
  argv: string[],
  roots: IdentityRoot[],
  cgroup?: string,
  stage?: { identityTicketFd?: number; namespacePid: number; namespaceStart?: string },
  view?: string,
) {
  const python = ["/usr/bin/python3", "/bin/python3"].find((path) => {
    try {
      return lstatSync(realpathSync(path)).isFile();
    } catch {
      return false;
    }
  });
  if (!python) throw new Error("worker_identity_requires_system_python");
  const directory = mkdtempSync(join(tmpdir(), "brain-worker-identity-"));
  const socket = join(directory, "control"),
    readyPath = join(directory, "ready");
  const secret = crypto.randomUUID();
  const launch = crypto.randomUUID(),
    server = { ...processIdentity(process.pid), uid: process.getuid?.() };
  let open = true;
  let supervisorIdentity: { pid: number; start: string } | undefined;
  const supervisionLostSteps = function* (): WorkerSteps<void> {
    if (supervisorIdentity === undefined) return;
    // This is our same-UID supervisor. Its kernel-bound launch death path
    // terminates the different-UID worker even when control RPC is lost.
    const stop = yield* workerStepRun(
      [
        python,
        "-I",
        "-S",
        "-c",
        WORKER_IDENTITY_STOP,
        String(supervisorIdentity.pid),
        supervisorIdentity.start,
      ],
      { env: {}, stdin: "ignore", timeout: 2_000 },
    );
    if (stop.exitCode !== 0)
      throw new WorkerIdentityCleanupError(
        `worker_identity_supervisor_stop_unconfirmed: ${stop.stderr.slice(0, 300)}`,
      );
  };
  const fallbackSteps = function* (operations: ("signal" | "cleanup")[]): WorkerSteps<void> {
    if (!supervisorIdentity) throw new Error("worker_identity_supervisor_identity_lost");
    const supervisor = supervisorIdentity;
    try {
      const receipt = JSON.parse(readFileSync(`${readyPath}.cleanup`, "utf8")) as {
        ok?: boolean;
        complete?: boolean;
        launch?: string;
        supervisor?: { pid: number; start: string };
      };
      if (
        receipt.ok === true &&
        receipt.complete === true &&
        receipt.launch === launch &&
        receipt.supervisor?.pid === supervisor.pid &&
        receipt.supervisor.start === supervisor.start
      )
        return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    yield* supervisionLostSteps();
    const cleanup = yield* workerStepRun(
      [
        python,
        "-I",
        "-S",
        "-c",
        WORKER_IDENTITY_FALLBACK,
        JSON.stringify({
          helper,
          base: { version: 1, launch, server, supervisor },
          operations,
        }),
      ],
      { env: {}, stdin: "ignore", timeout: 12_000 },
    );
    if (cleanup.exitCode !== 0)
      throw new WorkerIdentityCleanupError(
        `worker_identity_cleanup_unconfirmed: ${cleanup.stderr.slice(0, 300)}`,
      );
  };
  const requestSteps = function* <T extends object>(
    operation: string,
    input: object = {},
  ): WorkerSteps<T> {
    if (!open) throw new Error("worker_identity_control_closed");
    const command = [
      python,
      "-I",
      "-S",
      "-c",
      WORKER_IDENTITY_CLIENT,
      socket,
      JSON.stringify({ secret, operation, ...input }),
    ];
    const options = {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 7_000,
    } as const;
    const result = yield* workerStep<{ exitCode: number | null; stdout: Buffer; stderr: Buffer }>(
      () => Bun.spawnSync(command, options),
      async () => {
        const child = Bun.spawn(command, options);
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).arrayBuffer(),
          new Response(child.stderr).arrayBuffer(),
          child.exited,
        ]);
        return {
          exitCode: child.exitCode,
          stdout: Buffer.from(stdout),
          stderr: Buffer.from(stderr),
        };
      },
    );
    if (result.exitCode !== 0) {
      yield* supervisionLostSteps();
      throw new Error(`worker_identity_control_lost: ${result.stderr.toString().slice(0, 300)}`);
    }
    const reply: unknown = JSON.parse(result.stdout.toString());
    if (!reply || typeof reply !== "object" || !("ok" in reply) || reply.ok !== true)
      throw new Error(`worker_identity_operation_failed: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply as T;
  };
  const request = <T extends object>(operation: string, input: object = {}): T =>
    runWorkerStepsSync(requestSteps<T>(operation, input));
  const requestAsync = async <T extends object>(
    operation: string,
    input: object = {},
    signal?: AbortSignal,
  ): Promise<T> => {
    signal?.throwIfAborted();
    if (!open) throw new Error("worker_identity_control_closed");
    const child = Bun.spawn(
      [
        python,
        "-I",
        "-S",
        "-c",
        WORKER_IDENTITY_CLIENT,
        socket,
        JSON.stringify({ secret, operation, ...input }),
      ],
      { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    // The asynchronous request never stops its supervisor synchronously:
    // the stop is awaited off the event loop on both the cancellation and
    // the failure path (#4894 round 7 F3).
    let cancellationFailure: unknown,
      cancelled = false,
      stopping: Promise<void> | undefined;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try {
        child.kill("SIGKILL");
      } catch (error) {
        cancellationFailure = error;
      }
      stopping = runWorkerStepsAsync(supervisionLostSteps()).catch((error: unknown) => {
        cancellationFailure = error;
      });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const [code, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      await stopping;
      if (cancellationFailure) throw cancellationFailure;
      signal?.throwIfAborted();
      if (code !== 0) {
        await runWorkerStepsAsync(supervisionLostSteps());
        throw new Error(`worker_identity_control_lost: ${errors.slice(0, 300)}`);
      }
      const reply: unknown = JSON.parse(output);
      if (!reply || typeof reply !== "object" || !("ok" in reply) || reply.ok !== true)
        throw new Error(`worker_identity_operation_failed: ${JSON.stringify(reply).slice(0, 300)}`);
      return reply as T;
    } catch (error) {
      await stopping;
      if (cancellationFailure) throw cancellationFailure;
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };
  function* readySteps(supervisor: number, deadline: number): WorkerSteps<Ready> {
    supervisorIdentity = processIdentity(supervisor);
    for (;;) {
      try {
        const result = JSON.parse(readFileSync(readyPath, "utf8")) as
          | Ready
          | { ok: false; reason: string };
        if (!result.ok) throw new Error(result.reason);
        if (
          !Number.isSafeInteger(result.workerUid) ||
          result.workerUid <= 0 ||
          result.workerUid >= 0xffffffff ||
          result.workerUid === process.getuid?.()
        )
          throw new Error("worker_identity_wrong_uid");
        if (
          !Number.isSafeInteger(result.worker?.pid) ||
          result.worker.pid <= 1 ||
          typeof result.worker.start !== "string" ||
          !/^[0-9]+$/.test(result.worker.start)
        )
          throw new Error("worker_identity_malformed_worker_identity");
        if (Object.keys(result.roots).length !== roots.length)
          throw new Error("worker_identity_unexpected_mount_handles");
        for (const root of roots) {
          const receipt = result.roots[root.name];
          if (
            !receipt ||
            !Number.isSafeInteger(receipt.fd) ||
            receipt.fd < 3 ||
            !Number.isSafeInteger(receipt.dev) ||
            !Number.isSafeInteger(receipt.ino)
          )
            throw new Error("worker_identity_missing_mount_handle");
          // This alias belongs to our same-uid coordinator, not the cross-UID payload.
          const descriptor = openSync(
            `/proc/${supervisor}/fd/${receipt.fd}`,
            constants.O_RDONLY | constants.O_DIRECTORY,
          );
          try {
            const info = fstatSync(descriptor),
              space = statfsSync(`/proc/self/fd/${descriptor}`);
            if (
              info.dev !== receipt.dev ||
              info.ino !== receipt.ino ||
              space.type !== 0x01021994 ||
              space.blocks * space.bsize !== root.bytes
            )
              throw new Error("worker_identity_substituted_mount");
          } finally {
            closeSync(descriptor);
          }
        }
        return result;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        processIdentity(supervisor);
        if (Date.now() >= deadline) throw new Error("worker_identity_setup_timed_out");
      }
      yield* workerStepSleep(1);
    }
  }
  const closeSteps = function* (): WorkerSteps<void> {
    if (!open) return;
    try {
      yield* requestSteps("close");
    } catch (error) {
      if (!supervisorIdentity) throw error;
      yield* fallbackSteps(["signal", "cleanup"]);
    }
    // Failed cleanup retains authority and accounting. A later close may
    // obtain a fresh authenticated receipt after outstanding IO has drained.
    open = false;
    rmSync(directory, { recursive: true, force: true });
  };
  /** Independently authorized termination: the broker's kill, or its fallback when control is lost. */
  const terminateSteps = function* (): WorkerSteps<void> {
    try {
      yield* requestSteps("signal", { signal: "KILL" });
    } catch {
      yield* fallbackSteps(["signal"]);
    }
  };
  return {
    command: [
      python,
      "-I",
      "-S",
      "-c",
      WORKER_IDENTITY_SUPERVISOR,
      JSON.stringify({
        helper,
        argv,
        roots,
        cgroup,
        socket,
        ready: readyPath,
        secret,
        ...(view ? { view } : {}),
        ...(stage
          ? {
              stage: {
                ...(stage.identityTicketFd === undefined
                  ? {}
                  : { ticketSource: `/proc/${process.pid}/fd/${stage.identityTicketFd}` }),
                keeper: { pid: stage.namespacePid, start: stage.namespaceStart },
              },
            }
          : {}),
        bwrap: Bun.which("bwrap"),
        server,
        launch,
      }),
    ],
    ready: (supervisor: number, deadline: number): Ready =>
      runWorkerStepsSync(readySteps(supervisor, deadline)),
    /** `ready`, waiting through steps so an asynchronous caller keeps its event loop (#2416). */
    readySteps,
    request,
    /** `request`, with the same deadline and failures, as a step (#2416). */
    requestSteps,
    requestAsync,
    /**
     * The gated worker's own view of the launch's authorized path (#2696); close it before release.
     * Both waits are steps, so an asynchronous launch keeps its event loop (#2844).
     */
    brainView() {
      let held = false;
      return {
        *open(): WorkerSteps<number> {
          if (!supervisorIdentity) throw new Error("worker_identity_supervisor_identity_lost");
          const receipt = yield* requestSteps<{ fd: number; dev: number; ino: number }>("view");
          held = true;
          if (!Number.isSafeInteger(receipt.fd) || receipt.fd < 3)
            throw new Error("worker_identity_missing_view_handle");
          // This alias belongs to our same-uid coordinator, not the cross-UID payload.
          const descriptor = openSync(
            `/proc/${supervisorIdentity.pid}/fd/${receipt.fd}`,
            constants.O_RDONLY | constants.O_DIRECTORY,
          );
          const info = fstatSync(descriptor);
          if (info.dev !== receipt.dev || info.ino !== receipt.ino) {
            closeSync(descriptor);
            throw new Error("worker_identity_substituted_view");
          }
          return descriptor;
        },
        *close(): WorkerSteps<void> {
          if (held) {
            held = false;
            yield* requestSteps("unview");
          }
        },
      };
    },
    terminate() {
      runWorkerStepsSync(terminateSteps());
    },
    /** `terminate` as steps, so a separate-UID exit observer keeps its event loop (#4894 round 8 F3). */
    terminateSteps,
    /**
     * The supervisor's last recorded setup step, for a readiness timeout's
     * detail (#3664). Read before close removes the directory; never follows
     * a link, never blocks and never reads more than the bound.
     */
    setupProgress(spawnedAt: number): string {
      let fd: number | undefined;
      try {
        fd = openSync(
          `${readyPath}.progress`,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        if (!fstatSync(fd).isFile()) return "step: refused (not a regular file)";
        const chunk = Buffer.alloc(SETUP_PROGRESS_BYTES + 1),
          length = readSync(fd, chunk, 0, chunk.length, 0);
        if (length > SETUP_PROGRESS_BYTES) return "step: refused (oversized)";
        const record = JSON.parse(chunk.subarray(0, length).toString("utf8")) as {
          step?: unknown;
          ms?: unknown;
          wallMs?: unknown;
        } | null;
        if (
          !record ||
          typeof record.step !== "string" ||
          !SETUP_STEPS.has(record.step) ||
          !Number.isSafeInteger(record.ms) ||
          (record.ms as number) < 0 ||
          !Number.isSafeInteger(record.wallMs)
        )
          return "step: refused (malformed)";
        return `step: ${record.step}, ms: ${record.ms as number}, sinceSpawnMs: ${(record.wallMs as number) - spawnedAt}`;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT"
          ? "step: none"
          : code === "ELOOP"
            ? "step: refused (symlink)"
            : error instanceof SyntaxError
              ? "step: refused (malformed)"
              : "step: refused (unreadable)";
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
    close() {
      runWorkerStepsSync(closeSteps());
    },
    /** `close`, with the same refusal and fallback cleanup, as steps (#2844). */
    closeSteps,
    discard() {
      open = false;
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
