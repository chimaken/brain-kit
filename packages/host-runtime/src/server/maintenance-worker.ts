/**
 * Maintenance workers (#1648): the server's own work on a brain that a
 * `governed` turn may have written. Indexing, application planning, every
 * server-spawned `brain` command and every git invocation evaluate files the
 * brain supplies (its config and the config's imports, a `bunfig.toml`
 * preload, an `.env`, git includes, filters and refs). Run on the host, any of
 * them would execute what an agent wrote. Run here, they execute inside the
 * same bubblewrap launcher the agent workers use, with the brain writable and
 * the host read-only, masked and unreachable
 * (docs/decisions/governed-writable-workers.md, "The host execution boundary").
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { closeSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { killWorker, registerWorker, workerStopCompletion } from "./maintenance-worker-kill.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { basename, dirname, join } from "node:path";
import {
  prepareNativeMaintenanceIndex,
  authorizeNativeMaintenanceIndex,
  finishNativeMaintenanceIndex,
  prepareNativeMaintenanceGit,
  authorizeNativeMaintenanceGitWriter,
  finishNativeMaintenanceGit,
  type NativeMaintenanceGitPreparation,
  prepareNativeMaintenanceMasks,
  transferNativeMaintenanceMasks,
  prepareNativeWorkerOutput,
  type WorkerOutputStorage,
} from "./worker-native-output.js";
import { createWorkerPipes, createWorkerPipesSteps, fifoStream } from "./worker-pipes.js";
import {
  MAINTENANCE_HOME,
  MAINTENANCE_XDG_DIRS,
  launchAgentWorkerSteps,
  spawnQualifiedSteps,
  workerBootstrap,
  WorkerHostError,
  WorkerLaunchAborted,
  type LaunchedWorker,
  type WorkerLaunch,
} from "./worker-launcher.js";
import {
  WorkerIdentityCleanupError,
  workerCleanupUnconfirmed,
  workerIdentityHelper,
} from "./worker-identity.js";
import {
  createWorkerStartupView,
  retainWorkerStartupView,
  type WorkerStartupView,
} from "./worker-startup-view.js";
import { hostMaintenanceTempLimits } from "./maintenance-temp-limits.js";
import {
  reserveMaintenanceTemp,
  type MaintenanceTempDomain,
  type MaintenanceTempKind,
} from "./maintenance-temp-budget.js";
import {
  OUTPUT_STAGING_BYTES_ENV,
  resolveMaintenanceTempLimits,
  type WorkerStateLimits,
} from "./worker-state-limits.js";
import { WorkerStateError } from "./worker-state-budget.js";
import {
  kernelRealpath,
  privateStateRefusalOf,
  takeAdmissionWalk,
  walkUnqualifiedLaunch,
} from "./worker-private-state.js";
import { HOST_GIT_CREDENTIAL_ENV, isHostOnlyEnv } from "@schlessera/brain-ui-sdk/internal";
import {
  runWorkerStepsAsync,
  runWorkerStepsSync,
  workerStep,
  workerStepSpawn,
  type WorkerSteps,
} from "./worker-steps.js";
// Declared in the SDK, whose public types name them (#5256).
import type { MaintenanceHost, MaintenanceResult } from "@schlessera/brain-ui-sdk/internal";
export type { MaintenanceHost, MaintenanceResult } from "@schlessera/brain-ui-sdk/internal";

/** Environment names a credential-free maintenance worker keeps: plain settings, never a key or a token. */
export const CREDENTIAL_FREE_ENV = [
  "PATH",
  "BRAIN_PATH",
  "BRAIN_ROOT",
  "NODE_ENV",
  "TZ",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "BRAIN_RERANK_MODE",
  "XDG_BIN_HOME",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
] as const;

export interface MaintenanceCommand {
  /** Combined stdout/stderr ceiling for a bounded host operation. */
  outputBytes?: number;
  /** Trusted, resolved host limits; separate from agent turn temp and output staging. */
  tempLimits?: WorkerStateLimits;
  /** Existing host operational-state identity; absent standalone callers use their private domain. */
  tempDomain?: MaintenanceTempDomain;
  /** What the reservation is for, named by a busy refusal (#3461); default `command`. */
  tempKind?: MaintenanceTempKind;
  brainPath: string;
  startupView?: WorkerStartupView;
  /** Host-chosen output workspace; never mounted over the configuration view. */
  output?: { source: string; target: string; storage?: WorkerOutputStorage };
  /** A server-built Git adapter: immutable config and program inputs, writable metadata. */
  git?: { source: string; target: string; entry: string; binary: string };
  /** Absolute executable and literal arguments, run with the brain as working directory. */
  command: readonly string[];
  /** The complete environment. `PATH` gains the server's Bun directory first. */
  env: Readonly<Record<string, string | undefined>>;
  /** Credentialed: network, the server's home and the brain's `.env*`. Credential-free: none of them. */
  credentials: boolean;
  /** A credentialed command whose provider keys the host relays (#1673): mask the brain's `.env*` as well. */
  maskEnvFiles?: boolean;
  /** The server's CLI provider relay directory for a credentialed command (#1673). */
  providerRelay?: string;
  /** The cron runner's module GitHub relay directory for a module job (#4259); it holds no credential. */
  githubRelay?: string;
  /** The host network. Defaults to `credentials`. */
  network?: boolean;
  /** The server's home, shown to a credentialed worker. */
  home?: string;
  /** More host paths the command needs below a masked directory. */
  readPaths?: readonly string[];
  /** More private host directories or regular files to mask, such as the server's database directory. */
  maskPaths?: readonly string[];
  /** Exact private paths needed when running as the server, even when the separate identity cannot reach them. */
  serverMaskPaths?: readonly string[];
  /** Existing host files the command may append to, such as a span sink. */
  writeFiles?: readonly string[];
  /** Host-selected storage only: writable object/ref directories of a private sync mirror. */
  writeDirectories?: readonly string[];
  /** Host-selected Git overrides, applied after environment filtering. Never contains credentials. */
  gitConfig?: readonly (readonly [string, string])[];
  /** Credentialed host transport; replaces the maintenance envelope and never binds the brain. */
  transport?: NonNullable<WorkerLaunch["transport"]>;
}

const preparedMaintenanceCommands = new WeakMap<MaintenanceCommand, WorkerLaunch>();
const maintenanceIndexWriters = new WeakMap<
  MaintenanceCommand,
  NonNullable<Awaited<ReturnType<typeof prepareNativeMaintenanceIndex>>>
>();
const maintenanceGitWriters = new WeakMap<MaintenanceCommand, NativeMaintenanceGitPreparation>();
/** @internal Freeze only the concrete Git adapter through the existing owned writable stage. */
export async function prepareMaintenanceGitInput(
  input: MaintenanceCommand,
  signal?: AbortSignal,
): Promise<NonNullable<MaintenanceCommand["git"]>> {
  if (!input.git || input.credentials || !input.output)
    throw Error("Concrete maintenance Git input requires its owned credential-free stage");
  const preparation = await prepareNativeMaintenanceGit(
    maintenanceLaunch({ ...input, git: undefined }),
    input.git,
    signal,
  );
  if (!preparation) return input.git;
  const entry = Bun.resolveSync("./maintenance-git-input", import.meta.dir);
  const writer = {
    ...input,
    git: undefined,
    command: [
      process.execPath,
      "--config=/dev/null",
      "--no-env-file",
      entry,
      String(preparation.manifest.maximum),
    ],
    readPaths: [...(input.readPaths ?? []), entry],
    stdin: JSON.stringify(preparation.manifest),
    signal,
    timeoutMs: 5000,
  };
  maintenanceGitWriters.set(writer, preparation);
  let receipt: Parameters<typeof finishNativeMaintenanceGit>[1];
  try {
    const result = await runMaintenanceWorker(writer);
    if (result.exitCode !== 0 || result.killed)
      throw Error("Concrete maintenance Git input preparation refused");
    try {
      receipt = JSON.parse(result.stdout);
    } catch {
      throw Error("Concrete maintenance Git input receipt refused");
    }
  } catch (error) {
    await finishNativeMaintenanceGit(preparation, undefined, signal).catch(() => {});
    throw error;
  }
  return finishNativeMaintenanceGit(preparation, receipt, signal);
}
/** @internal Prepare the existing attested stage's masks immediately before one synchronous launch. */
export async function prepareMaintenanceWorker(
  input: MaintenanceCommand,
  signal?: AbortSignal,
): Promise<void> {
  preparedMaintenanceCommands.delete(input);
  signal?.throwIfAborted();
  const launch = maintenanceLaunch(input);
  const indexWriter = maintenanceIndexWriters.get(input);
  if (indexWriter) authorizeNativeMaintenanceIndex(launch, indexWriter);
  else if (!maintenanceGitWriters.has(input)) {
    // The existing fixed Git installer touches no SQLite files; its private
    // generation must survive until its own first-party command consumes it.
    const preparation = await prepareNativeMaintenanceIndex(launch);
    if (preparation) {
      let succeeded = false;
      try {
        const entry = Bun.resolveSync("./maintenance-index-input", import.meta.dir);
        const control = {
          ...input,
          git: undefined,
          command: [
            process.execPath,
            "--config=/dev/null",
            "--no-env-file",
            entry,
            String(preparation.maximum),
          ],
          readPaths: [...(input.readPaths ?? []), entry],
          stdin: "",
          signal,
          timeoutMs: 30000,
        };
        maintenanceIndexWriters.set(control, preparation);
        const result = await runMaintenanceWorker(control);
        succeeded =
          result.exitCode === 0 && !result.killed && result.stdout.trim() === '{"prepared":true}';
        if (!succeeded)
          throw Error("Disposable index preparation command refused: " + result.stderr);
      } catch (error) {
        try {
          finishNativeMaintenanceIndex(preparation, false);
        } catch {
          /* Poisoning cannot replace the primary refusal. */
        }
        throw error;
      }
      finishNativeMaintenanceIndex(preparation, succeeded);
    }
  }
  const writer = maintenanceGitWriters.get(input);
  if (writer) authorizeNativeMaintenanceGitWriter(launch, writer);
  await prepareNativeMaintenanceMasks(launch, signal);
  preparedMaintenanceCommands.set(input, launch);
}

/** Identity used by the asynchronous launcher; synchronous maintenance always uses the server. */
function maintenanceIdentity(input: MaintenanceCommand): "server" | "separate" {
  return workerIdentityHelper() && !input.credentials && !input.transport ? "separate" : "server";
}

/** The launch for one maintenance command: the worker sees the Bun that runs this server, and nothing else of its runtime. */
export function maintenanceLaunch(
  input: MaintenanceCommand,
  identity: "server" | "separate" = maintenanceIdentity(input),
): WorkerLaunch {
  const bun = realpathSync(process.execPath);
  const env: Record<string, string> = {};
  // A credential-free command gets plain settings only, whatever its caller passed.
  for (const [key, value] of Object.entries(input.env)) {
    // Host-only secrets and every BRAIN_UI_GOOGLE_* or BRAIN_GOOGLE_* name never, transports included (#4206).
    if (isHostOnlyEnv(key)) continue;
    if (!input.transport && HOST_GIT_CREDENTIAL_ENV.includes(key)) continue;
    if (
      value !== undefined &&
      (input.credentials || (CREDENTIAL_FREE_ENV as readonly string[]).includes(key))
    )
      env[key] = value;
  }
  env.PATH = [dirname(bun), env.PATH].filter(Boolean).join(":");
  if (input.gitConfig) {
    env.GIT_CONFIG_COUNT = String(input.gitConfig.length);
    input.gitConfig.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    });
  }
  if (input.output) {
    env.BRAIN_ROOT = input.output.target;
    env.BRAIN_WORKER_DATA_ROOT = input.output.target;
    env.BRAIN_WORKER_CONFIG_ROOT = input.brainPath;
    // The stage's size and the host setting behind it, as data: a write that
    // runs out of space can then name the limit an operator raises (#3357).
    if (input.output.storage)
      env.BRAIN_WORKER_OUTPUT_ALLOWANCE = JSON.stringify({
        bytes: input.output.storage.allowanceBytes,
        setting: OUTPUT_STAGING_BYTES_ENV,
      });
  }
  if (input.git) {
    env.BRAIN_MAINTENANCE_GIT = `${input.git.target}/config.json`;
    env.PATH = `${input.git.target}/bin:${env.PATH}`;
  }
  env.TMPDIR = "/tmp";
  Object.assign(env, MAINTENANCE_XDG_DIRS);
  if (!input.credentials) {
    // The home is masked; tools that want one get a private, empty directory.
    env.HOME = MAINTENANCE_HOME;
    // No Bun process in the worker loads an `.env`, whatever the brain links
    // it to at the moment it starts; the masks below cover the files too.
    env.BUN_OPTIONS = "--no-env-file";
    // No agent can log in here (#3243): `brain sync` reports judgment
    // unavailable instead of launching a runner that can only fail.
    env.BRAIN_AGENT_RUNNER_UNAVAILABLE = "1";
  }
  const home = input.credentials && input.home ? realpathSync(input.home) : undefined;
  // Credentials do not determine identity: synchronous maintenance always
  // runs as the server. Transports use an explicit view without the host root.
  const serverMaskPaths = identity === "server" ? (input.serverMaskPaths ?? []) : [];
  return {
    brainPath: input.brainPath,
    ...(input.startupView ? { startupView: input.startupView } : {}),
    command: input.command,
    env,
    ...(input.transport
      ? {
          transport: {
            ...input.transport,
            tempBytes: (input.tempLimits
              ? resolveMaintenanceTempLimits(input.tempLimits)
              : hostMaintenanceTempLimits()
            ).allowanceBytes,
          },
        }
      : {
          maintenance: {
            tempBytes: (input.tempLimits
              ? resolveMaintenanceTempLimits(input.tempLimits)
              : hostMaintenanceTempLimits()
            ).allowanceBytes,
            network: input.network ?? input.credentials,
            credentials: input.credentials,
            ...(input.credentials && input.maskEnvFiles ? { maskEnvFiles: true } : {}),
            ...(input.credentials && input.providerRelay
              ? { providerRelay: input.providerRelay }
              : {}),
            ...(input.githubRelay ? { githubRelay: input.githubRelay } : {}),
            ...(home ? { home: { path: home } } : {}),
            readPaths: [process.execPath, ...(input.readPaths ?? [])],
            ...(input.maskPaths || serverMaskPaths.length
              ? { maskPaths: [...new Set([...(input.maskPaths ?? []), ...serverMaskPaths])] }
              : {}),
            ...(serverMaskPaths.length ? { exactMaskPaths: serverMaskPaths } : {}),
            ...(input.writeFiles ? { writeFiles: input.writeFiles } : {}),
            ...(input.writeDirectories ? { writeDirectories: input.writeDirectories } : {}),
            ...(input.output ? { output: input.output } : {}),
            ...(input.git ? { git: input.git } : {}),
            ...(identity === "separate" ? { separateIdentity: true } : {}),
          },
        }),
  };
}

export interface MaintenanceWorker {
  /** Writes the command's whole input, then closes its stdin. */
  input(data: string | AsyncIterable<Uint8Array>): Promise<void>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  pid: number;
  /** Outer monitor exit; runMaintenanceWorker also awaits namespace-owned output EOF. */
  exited: Promise<number>;
  /** Resolves once no descriptor of the worker's stdio remains open in this process, once its streams have ended (#2862). */
  released(): Promise<void>;
  kill(signal?: NodeJS.Signals): void;
  /** @internal A gated direct spawn's deadline, counted from its spawn, and whether it passed before release (#4301). */
  gate?: { deadline?: number; timedOut?: boolean };
}

/** Shared host state can never be writable repository input. */
function tempDomain(input: MaintenanceCommand): MaintenanceTempDomain | undefined {
  if (!input.tempDomain) return undefined;
  let statePath: string;
  try {
    statePath = realpathSync(input.tempDomain.statePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    statePath = join(
      realpathSync(dirname(input.tempDomain.statePath)),
      basename(input.tempDomain.statePath),
    );
  }
  const brain = realpathSync(input.brainPath);
  const parent = dirname(statePath);
  if (isWithin(brain, parent))
    throw new WorkerHostError(
      "maintenance admission state must be outside the authoritative brain",
    );
  return { statePath };
}

/**
 * Starts a maintenance worker and hands back its streams. The trusted
 * bootstrap starts outside the brain, so no Bun configuration the brain holds
 * reaches the launcher process either.
 */
export function launchMaintenanceWorker(input: MaintenanceCommand): MaintenanceWorker {
  return runWorkerStepsSync(launchMaintenanceWorkerSteps(input));
}

/**
 * The same launch, awaiting a separate-UID helper worker's setup instead of
 * blocking the event loop while a loaded host performs it (#2790). Everything
 * before the first wait, admission included, still runs when it is called.
 */
export function launchMaintenanceWorkerAsync(
  input: MaintenanceCommand,
): Promise<MaintenanceWorker> {
  return runWorkerStepsAsync(launchMaintenanceWorkerSteps(input));
}

function* launchMaintenanceWorkerSteps(input: MaintenanceCommand): WorkerSteps<MaintenanceWorker> {
  const limits = input.tempLimits
    ? resolveMaintenanceTempLimits(input.tempLimits)
    : hostMaintenanceTempLimits();
  const reservation = reserveMaintenanceTemp(limits, tempDomain(input), input.tempKind);
  let startupView: WorkerStartupView | undefined;
  let pipes: ReturnType<typeof createWorkerPipes> | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let helperWorker: LaunchedWorker | undefined;
  let executionView: WorkerStartupView | undefined;
  let helperCompletion: Promise<number> | undefined;
  try {
    startupView =
      input.startupView ??
      (input.transport ? undefined : createWorkerStartupView(realpathSync(input.brainPath)));
    const identity = maintenanceIdentity(input);
    const launch = {
      ...maintenanceLaunch({ ...input, startupView, tempLimits: limits }, identity),
      maintenanceReservation: reservation,
    };
    const prepared = preparedMaintenanceCommands.get(input);
    preparedMaintenanceCommands.delete(input);
    maintenanceGitWriters.delete(input);
    if (prepared) transferNativeMaintenanceMasks(prepared, launch);
    if (identity === "separate") {
      // launchAgentWorker consumes one execution reference. The maintenance
      // owner keeps its stage and immutable checkpoint across later commands.
      executionView = retainWorkerStartupView(startupView!);
      const helperLaunch = { ...launch, startupView: executionView };
      transferNativeMaintenanceMasks(launch, helperLaunch);
      const running = (helperWorker = yield* launchAgentWorkerSteps(helperLaunch));
      const complete = async () => {
        if (!input.startupView) await startupView?.cleanup();
        reservation.release();
      };
      helperCompletion = running.exited.then(
        async (code) => {
          await complete();
          return code;
        },
        async (error) => {
          if (!workerCleanupUnconfirmed(error)) await complete();
          throw error;
        },
      );
      // These are the launcher's concrete Node pipe streams. Converting them
      // keeps the maintenance stream/abort callers and their EOF drain intact.
      return {
        async input(data) {
          try {
            await pipeline(Readable.from(typeof data === "string" ? [data] : data), running.stdin);
          } catch {
            /* A command that exits without consuming its input. */
          }
        },
        stdout: Readable.toWeb(running.stdout) as unknown as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(running.stderr) as unknown as ReadableStream<Uint8Array>,
        pid: running.pid,
        exited: helperCompletion,
        released: running.released,
        kill: (signal) => running.kill(signal),
      };
    }
    pipes = yield* createWorkerPipesSteps();
    // The payload starts only once the host releases its start gate (#4301).
    // The caller's deadline counts from the spawn, through the gate (#4301).
    const gated = yield* spawnQualifiedSteps(
      launch,
      { stdin: pipes.child[0], stdout: pipes.child[1], stderr: pipes.child[2] },
      // The launcher's own Bun child, typed structurally on its published surface.
      (spawned) => {
        child = spawned as ReturnType<typeof Bun.spawn>;
        registerWorker(child);
      },
      {
        signal: (input as { signal?: AbortSignal }).signal,
        timeoutMs: (input as { timeoutMs?: number }).timeoutMs,
        // The registered cancellation path: freeze, enumerate the children, then kill (#5016 F28).
        stop: (spawned) => killWorker(spawned as ReturnType<typeof Bun.spawn>, "SIGKILL"),
      },
    );
    pipes.closeChild();
    const ends = pipes.take();
    let inputClosed = false;
    const closeInput = () => {
      if (!inputClosed) {
        inputClosed = true;
        closeSync(ends.stdin);
      }
    };
    const running = child!;
    return {
      async input(data) {
        try {
          // Bun's file sink polls the FIFO as well, so a large input waits for
          // the worker to read without holding a thread.
          const sink = Bun.file(ends.stdin).writer();
          // A large input's write settles later; await it here so a worker
          // that exits unread fails this try rather than the server.
          if (typeof data === "string") {
            if (data) await sink.write(data);
          } else for await (const chunk of data) await sink.write(chunk);
          await sink.end();
        } catch {
          /* A command that never reads its input. */
        } finally {
          closeInput();
        }
      },
      stdout: fifoStream(ends.stdout),
      stderr: fifoStream(ends.stderr),
      pid: running.pid,
      exited: running.exited.then(async (code) => {
        await workerStopCompletion(running);
        try {
          closeInput();
        } finally {
          try {
            if (!input.startupView) startupView?.cleanup();
          } finally {
            reservation.release();
          }
        }
        return code;
      }),
      released: pipes.released,
      kill: (signal?: NodeJS.Signals) => killWorker(running, signal),
      gate: {
        ...(gated.deadline !== undefined ? { deadline: gated.deadline } : {}),
        ...(gated.timedOut ? { timedOut: true } : {}),
      },
    };
  } catch (error) {
    if (helperWorker) {
      try {
        helperWorker.kill("SIGKILL");
      } finally {
        // Completion preserves unconfirmed ownership and admission failures.
        void helperCompletion?.catch(() => {});
      }
      throw error;
    }
    // The caller's abort reason is never classified: it leaves as given, after cleanup (#5016 F27).
    const aborted = error instanceof WorkerLaunchAborted ? error : undefined;
    if (!aborted && workerCleanupUnconfirmed(error)) throw error;
    if (executionView) {
      // The helper launcher may already have begun dropping this idempotent
      // reference. Keep admission until both owned references are released.
      void Promise.resolve(executionView.cleanup())
        .then(async () => {
          if (!input.startupView) await startupView?.cleanup();
          reservation.release();
        })
        .catch(() => {
          /* The broker retains unresolved native cleanup intent. */
        });
      throw error;
    }
    if (child) {
      const running = child;
      killWorker(running, "SIGKILL");
      // A synchronous launch can fail after spawn. Its late cleanup still owns
      // admission until the asynchronous stop and the actual outer exit join.
      // A synchronously reaped child rejects `exited`; its exit is already confirmed.
      const cleanup = Promise.all([
        running.exited.catch(() => undefined),
        workerStopCompletion(running),
      ])
        .then(() => {
          try {
            pipes?.cleanup();
          } finally {
            try {
              if (!input.startupView) startupView?.cleanup();
            } finally {
              reservation.release();
            }
          }
        })
        .catch(() => {
          /* Unconfirmed cleanup retains ownership. */
        });
      // An abort's or a gate failure's sandbox has already been stopped: it
      // leaves as itself, once what the launch owns is released (an
      // asynchronous caller waits for that).
      if (
        aborted ||
        privateStateRefusalOf(error) ||
        (input as { signal?: AbortSignal }).signal?.aborted ||
        error instanceof WorkerHostError
      ) {
        yield* workerStep(
          () => undefined,
          () => cleanup,
        );
        throw aborted ? aborted.reason : error;
      }
      throw Object.assign(
        new WorkerIdentityCleanupError("maintenance_worker_launch_cleanup_pending"),
        { cause: error },
      );
    }
    try {
      pipes?.cleanup();
    } finally {
      try {
        if (!input.startupView) startupView?.cleanup();
      } finally {
        reservation.release();
      }
    }
    throw aborted ? aborted.reason : error;
  }
}

/** Runs one maintenance command to completion. An abort or the deadline kills the whole worker. */
export async function runMaintenanceWorker(
  input: MaintenanceCommand & {
    stdin?: string | AsyncIterable<Uint8Array>;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  beforeLaunch?: () => void,
): Promise<MaintenanceResult> {
  input.signal?.throwIfAborted();
  if (
    input.outputBytes !== undefined &&
    (!Number.isSafeInteger(input.outputBytes) ||
      input.outputBytes < 1 ||
      input.outputBytes > 64 * 1024 * 1024)
  )
    throw Error("Invalid maintenance output limit");
  await prepareMaintenanceWorker(input, input.signal);
  input.signal?.throwIfAborted();
  // The host revalidates current authority and records entry only after all
  // asynchronous preparation; its synchronous refusal must precede launch.
  beforeLaunch?.();
  const worker = await launchMaintenanceWorkerAsync(input);
  let killed = false;
  const kill = () => {
    killed = true;
    worker.kill("SIGKILL");
  };
  let releasing: Promise<void> | undefined;
  const released = () => (releasing ??= worker.released());
  input.signal?.addEventListener("abort", kill, { once: true });
  // An abort accepted while the launch was awaited still stops the worker.
  if (input.signal?.aborted) kill();
  // A gated launch's deadline counts from its spawn: the timer gets what is
  // left, and a deadline that passed before release reports killed (#4301).
  if (worker.gate?.timedOut) kill();
  const timer = input.timeoutMs
    ? setTimeout(
        kill,
        worker.gate?.deadline !== undefined
          ? Math.max(0, worker.gate.deadline - performance.now())
          : input.timeoutMs,
      )
    : undefined;
  let bytes = 0;
  const raw = { stdout: 0, stderr: 0 };
  const collect = async (stream: ReadableStream<Uint8Array>, name: keyof typeof raw) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) {
      bytes += chunk.byteLength;
      raw[name] += chunk.byteLength;
      if (bytes > (input.outputBytes ?? Infinity)) {
        kill();
        continue;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  const stdoutRead = collect(worker.stdout, "stdout"),
    stderrRead = collect(worker.stderr, "stderr");
  const inputWrite = worker.input(input.stdin ?? "");
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      stdoutRead,
      stderrRead,
      worker.exited,
      inputWrite,
    ]);
    // Ended streams can still hold Bun's duplicate descriptors (#2862); an
    // abort that lands while they close still refuses the result.
    await released();
    input.signal?.throwIfAborted();
    return { stdout, stderr, exitCode, killed, stdoutBytes: raw.stdout, stderrBytes: raw.stderr };
  } catch (error) {
    kill();
    await Promise.allSettled([stdoutRead, stderrRead, worker.exited, inputWrite]);
    await released();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener("abort", kill);
  }
}

/** Native writable qualification prepares asynchronously and awaits ownership cleanup. */
export async function probeNativeMaintenanceWorker(
  brainPath: string,
  tempLimits: WorkerStateLimits | undefined,
  tempDomain: MaintenanceTempDomain | undefined,
  startupView: WorkerStartupView,
  signal?: AbortSignal,
  /** The host's own masks: the probe sees what every maintenance worker of this host sees (#4301 F2). */
  maskPaths?: readonly string[],
): Promise<{ ok: true } | { ok: false; requirement: string }> {
  let outputs: Awaited<ReturnType<typeof prepareNativeWorkerOutput>> | undefined;
  try {
    outputs = await prepareNativeWorkerOutput(realpathSync(brainPath), { startupView, signal });
    const result = await runMaintenanceWorker({
      brainPath,
      startupView: outputs.view,
      output: { ...outputs.output, target: "/tmp/brain-maintenance-output" },
      command: ["/bin/sh", "-c", 'printf "qualified" > "$BRAIN_ROOT/.brain-maintenance-probe"'],
      env: { PATH: "/usr/bin:/bin" },
      credentials: false,
      tempKind: "probe",
      ...(tempLimits ? { tempLimits } : {}),
      ...(tempDomain ? { tempDomain } : {}),
      ...(maskPaths?.length ? { maskPaths } : {}),
      signal,
      timeoutMs: 5_000,
    });
    if (result.exitCode === 0) return { ok: true };
    return {
      ok: false,
      requirement: `a credential-free maintenance worker could not start (${result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`})`,
    };
  } catch (error) {
    // A private-state refusal is not an unavailable host (#4301).
    if (signal?.aborted || error instanceof WorkerStateError || privateStateRefusalOf(error))
      throw error;
    return {
      ok: false,
      requirement: `a credential-free maintenance worker could not start (${error instanceof Error ? error.message : String(error)})`,
    };
  } finally {
    await outputs?.cleanup();
  }
}

const EMPTY_REPOSITORY = "/tmp/brain-empty-repository";

/**
 * Exit code of `git <args>` run against the brain, with the brain as working
 * directory, always in a credential-free maintenance worker (#1648). Git
 * reads the brain's configuration, its includes and its ignore files, and
 * its only callers serve a turn, which needs the worker boundary anyway; so
 * the server never runs it on the host against the brain. Where no worker
 * can run, the answer is 127, a refusal. The brain is named a safe directory
 * on the command line: the worker sees no home, and the server already
 * trusts the brain it serves. `emptyRepository` asks through a fresh empty
 * repository inside the worker, for a brain outside any repository.
 */
export function brainGitSync(
  brain: string,
  args: readonly string[],
  options: {
    emptyRepository?: boolean;
    timeoutMs?: number;
    tempKind?: MaintenanceTempKind;
  } & MaintenanceHost = {},
): number {
  return runWorkerStepsSync(brainGitSteps(brain, args, options));
}

/** `brainGitSync` as steps, for a caller that can await the worker (#2416). */
export function* brainGitSteps(
  brain: string,
  args: readonly string[],
  options: {
    emptyRepository?: boolean;
    timeoutMs?: number;
    tempKind?: MaintenanceTempKind;
  } & MaintenanceHost = {},
): WorkerSteps<number> {
  const git = Bun.which("git");
  if (!git) return 127;
  const root = realpathSync(brain);
  // A brain inside a parent repository: the worker sees that repository
  // read-only, so git answers about the brain as it does on the host. Found
  // by looking, never by running git here. The command stays the server's
  // own, with no network and no credential beside it.
  let parent: string | undefined;
  for (
    let dir = dirname(root);
    !options.emptyRepository && !parent && !existsSync(join(root, ".git"));
    dir = dirname(dir)
  ) {
    if (existsSync(join(dir, ".git"))) parent = dir;
    if (dir === "/") break;
  }
  const safe = [
    "-c",
    `safe.directory=${root}`,
    ...(parent ? ["-c", `safe.directory=${parent}`] : []),
  ];
  const command = options.emptyRepository
    ? [
        "/bin/sh",
        "-c",
        'r="$1"; shift; "$0" init -q --bare "$r" >/dev/null 2>&1 && exec "$0" --git-dir="$r" --work-tree=. "$@"',
        git,
        EMPTY_REPOSITORY,
        ...safe,
        ...args,
      ]
    : [git, ...safe, ...args];
  try {
    return (yield* runMaintenanceWorkerSteps({
      ...options,
      brainPath: brain,
      command,
      ...(parent ? { readPaths: [parent] } : {}),
      env: {
        PATH: [dirname(git), "/usr/bin:/bin"].join(":"),
        GIT_DISCOVERY_ACROSS_FILESYSTEM: "1",
      },
      credentials: false,
      tempKind: options.tempKind ?? "git",
      timeoutMs: options.timeoutMs ?? 10_000,
    })).exitCode;
  } catch (error) {
    if (error instanceof WorkerStateError || privateStateRefusalOf(error)) throw error;
    return 127;
  }
}

/**
 * The synchronous form, for a short query on a synchronous path (a git
 * `check-ignore`). No input is passed; the deadline is required.
 */
export function runMaintenanceWorkerSync(
  input: MaintenanceCommand & { timeoutMs: number },
): MaintenanceResult {
  return runWorkerStepsSync(runMaintenanceWorkerSteps(input));
}

function* runMaintenanceWorkerSteps(
  input: MaintenanceCommand & { timeoutMs: number },
): WorkerSteps<MaintenanceResult> {
  // The turn admission's one-shot receipt, spent before anything can wait or retry (#4973 r7).
  const receipt = takeAdmissionWalk(input.startupView);
  const limits = input.tempLimits
    ? resolveMaintenanceTempLimits(input.tempLimits)
    : hostMaintenanceTempLimits();
  const reservation = reserveMaintenanceTemp(limits, tempDomain(input), input.tempKind);
  let startupView: WorkerStartupView | undefined;
  let pipes: ReturnType<typeof createWorkerPipes> | undefined;
  try {
    startupView =
      input.startupView ??
      (input.transport ? undefined : createWorkerStartupView(realpathSync(input.brainPath)));
    const launch = {
      ...maintenanceLaunch({ ...input, startupView, tempLimits: limits }, "server"),
      maintenanceReservation: reservation,
    };
    // Synchronous callers cannot prepare an unreadable protected stage.
    // workerCommand refuses that stage before any payload or helper starts.
    preparedMaintenanceCommands.delete(input);
    // Synchronous maintenance is not qualified; it walks here unless it is its
    // admission's first launch with an unchanged receipt, and is always
    // counted (#4301 path O5, #4973 r4 F42, F50, r7; qualification in #5026).
    walkUnqualifiedLaunch(
      "synchronous-maintenance",
      kernelRealpath(input.brainPath),
      Boolean(launch.maintenance?.maskPaths?.length),
      receipt,
    );
    const boot = workerBootstrap(launch);
    pipes = yield* createWorkerPipesSteps();
    const child = yield* workerStepSpawn(boot.command, {
      cwd: "/",
      env: boot.env,
      stdin: pipes.child[0],
      stdout: pipes.child[1],
      stderr: pipes.child[2],
      timeout: input.timeoutMs,
    });
    pipes.closeChild();
    pipes.closeInput();
    return {
      stdout: readFileSync(pipes.parent[1], "utf8"),
      stderr: readFileSync(pipes.parent[2], "utf8"),
      exitCode: child.exitCode ?? 1,
      killed: child.exitCode === null,
    };
  } finally {
    try {
      pipes?.cleanup();
    } finally {
      try {
        if (!input.startupView) startupView?.cleanup();
      } finally {
        reservation.release();
      }
    }
  }
}
