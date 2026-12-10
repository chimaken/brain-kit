import {
  routineMaintenanceRequest,
  maintenanceResult,
  captureMaintenanceStdout,
  type MaintenanceGitPublication,
} from "./maintenance-git-publication.js";
import { protectedPaths } from "@schlessera/brain-common/internal/protected-paths";
/**
 * The host execution boundary (#1648; docs/decisions/governed-writable-workers.md,
 * "The host execution boundary").
 *
 * > No host process evaluates repository-supplied code, or runs git or the
 * > `brain` CLI against the brain, once a `governed` turn may have changed it.
 *
 * Under `governed` the brain is writable from inside a turn. Its config and
 * whatever the config imports, a `bunfig.toml` preload, an `.env`, git
 * includes, filters and refs are then all agent-writable inputs, and any host
 * process that evaluates them runs what an agent wrote. So while the boundary
 * is in force, every such evaluation runs in a maintenance worker: the same
 * launcher the agent workers use, with the brain writable, the host read-only
 * and its runtime and home directories masked.
 *
 * The boundary is in force when `governed` is available on this host (it is
 * the default profile), and from then on whenever a governed turn has ever
 * run on this brain, a fact kept in the UI database. It is not in force where
 * no governed turn can run: a server whose working directory is
 * inside the brain, or a host without the worker boundary. There the brain is
 * only ever written through the server's own routes, as before 0.42. That
 * legacy host path is refused while a provider folder policy is active (#2284).
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { brainWorkerPath } from "@schlessera/brain-common/internal/worker-areas";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Logger } from "@opentelemetry/api-logs";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  diagnosticInterval,
  observeDiagnostic,
  HOST_GIT_CREDENTIAL_ENV,
  isHostOnlyEnv,
  execWrapperSpawnOptions,
  acquireHostCredentialExclusion,
  type HostCredentialDomain,
  hostProviderCredential,
} from "@schlessera/brain-ui-sdk/internal";
import {
  WorkerStateError,
  workerIdentityHelper,
  CREDENTIAL_FREE_ENV,
  prepareMaintenanceWorker,
  launchMaintenanceWorkerAsync,
  probeNativeMaintenanceWorker,
  restrictedReadPaths,
  runMaintenanceWorker,
  workerHostBoundary,
  type MaintenanceTempKind,
  runMaintenanceWorkerSync,
  workerHostProven,
  hostMaintenanceTempLimits,
  resolveMaintenanceTempLimits,
  type WorkerStateLimits,
  type MaintenanceCommand,
  type WorkerHostProbe,
  prepareNativeWorkerStartupView,
  hasManagedNativeStorage,
  type WorkerStartupView,
  startProviderRelay,
  relayedProviderKeys,
  FIRST_PARTY_PROVIDER_RECIPIENTS,
  type ProviderRelay,
  type ProviderRelayReceipt,
  kernelRealpath,
  privateStateRefusalOf,
  registerWorkerPrivateHomes,
  registerWorkerPrivateState,
  walkForAdmission,
  type WorkerHomeSetting,
  type WorkerPrivateStateEvent,
  type WorkerPrivateStateProvider,
} from "@schlessera/brain-host-runtime/internal";
import {
  createKeyedLock,
  EXEC_KILLER_ENV,
  EXEC_WRAPPER_ENV,
  type KeyedLock,
  killWrapped,
  wrapCommand,
  type ExecWrapperConfig,
} from "@schlessera/brain-ui-sdk/server";
import {
  markUnpinnedHostWriter,
  refuseHostFallback,
  type GateHold,
  type GateMode,
  type WriterGate,
} from "./writer-gate.js";
import {
  governancePolicyReaderFor,
  retainedFolderRoots,
  providerTypeSelectors,
} from "./governance-policy.js";
import type { GovernedStatus, GovernedUnavailableReason } from "@schlessera/brain-ui-sdk/protocol";
import { runMirrorSync, syncMirrorPath } from "./sync-mirror.js";
import {
  moduleRepositoryWorkerAccess,
  type ModuleRepositoryAccess,
} from "./module-repositories.js";
import {
  resolveWorkspacesMount,
  resolveWorkerProtection,
} from "@schlessera/brain-host-runtime/internal";
import { prepareMaintenanceOutput } from "./maintenance-output.js";
import type { PhaseTimer } from "../activity/turn-lifecycle.js";
import {
  evaluateStateBoundary,
  operationalStateMasks,
  operationalStatePaths,
  operationalStateRefusal,
  recordPinnedStatePaths,
  workerIdentitySentinelDirectory,
  type OperationalStateLayout,
  type WorkerProbeState,
} from "./operational-state.js";
import { prepareMaintenanceGit, prepareMaintenanceGitTargets } from "./maintenance-git.js";
import { createScratchIgnoreQuery } from "./scratch-mask-query.js";
import type { GoogleMaskedHome } from "../google/home.js";

/** Why `governed` cannot run on this server. */

type GovernedAvailability =
  | { available: true }
  | { available: false; reason: GovernedUnavailableReason; detail: string };

/** How a command meets the writer gate: not at all (a reader), shared, or exclusively. */
type GateUse = "none" | GateMode;

/** One evaluation of the brain's own code: its working directory is the brain. */
export interface BrainExecution {
  /** Program and arguments. A bare program name is resolved on the worker's PATH. */
  argv: readonly string[];
  /** The environment a credentialed command receives; a credential-free one gets only its plain settings. */
  env: Readonly<Record<string, string | undefined>>;
  /** Whether the command receives credentials (keys, the network, the server's home). */
  credentials: boolean;
  gate: GateUse;
  /** Named on the gate and in errors. */
  purpose: string;
  stdin?: string;
  signal?: AbortSignal;
  /** Host-side Bun options for the old unwrapped path, such as SIGKILL on abort. */
  killSignal?: NodeJS.Signals;
  timeoutMs?: number;
  /** @internal Storage owner operations recheck authority after admission/preparation. */
  assertAuthorized?: () => void;
  /**
   * @internal Distinguish pre-launch owner refusal from an interrupted effect.
   * `launch` calls it once the command's process has started; for a hosted
   * sync, once its mirror lock, startup view and origin probe are done and its
   * first worker starts, so a caller can bound everything before it (#4257).
   */
  onExecute?: () => void;
  /** @internal Combined output bound for an explicitly bounded operation. */
  outputBytes?: number;
  /** @internal A consequence reader discards every worker output, including Git side effects. */
  publish?: false;
  /** @internal Fixed host-selected publication areas, never supplied by a request. */
  outputAreas?: readonly string[];
  /** Existing host files the command may append to (a cron span sink). */
  writeFiles?: readonly string[];
  /** A complete hosted sync: its only credentialed part is the host mirror transport. */
  sync?: boolean;
  /**
   * @internal A hosted sync whose pull changes only the governance policy
   * hands the incoming bytes here instead of failing (#4256); it publishes
   * nothing either way. Absent: the sync refuses and names the waiting change.
   */
  onPolicyChange?: (change: import("./sync-mirror.js").IncomingPolicyChange) => void;
  /**
   * @internal Host-fetched repositories a module cron job may read (#3380): each
   * mirror read-only, with a Git URL rewrite onto it. Never a credential.
   */
  repositories?: readonly ModuleRepositoryAccess[];
  /**
   * @internal The cron runner's module GitHub relay directory for this job
   * (#4259), bound read-only into its worker. It holds no credential.
   */
  githubRelay?: string;
  /** @internal Take the contention lock after writer-gate admission, never before it. */
  lock?: { keyed: import("@schlessera/brain-ui-sdk/server").KeyedLock; key: string };
  /** @internal The turn whose tool started this run: its relayed provider spend is charged there (#1673). */
  turnId?: string;
  /** @internal What its maintenance reservation is for, named by a busy refusal (#3461). Default `sync` for a sync, else `command`. */
  maintenanceKind?: MaintenanceTempKind;
}

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** A maintenance worker killed at its deadline (an abort throws instead). */
  timedOut?: boolean;
  /** Host-owned routine-maintenance publication result; independent of output mode. */
  gitPublication?: MaintenanceGitPublication;
  /** The raw bytes each stream carried, counted before UTF-8 decoding, when the runner knows them (#5088). */
  stdoutBytes?: number;
  stderrBytes?: number;
}

export interface StreamingExecution {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  /**
   * Resolves, never rejects, once the launch has released what it holds,
   * its gate hold and its worker's stdio included (#2863). It follows
   * `exited` and the end of both streams; an owner that closes the gate's
   * database or exits awaits it first. Absent where nothing outlives `exited`.
   */
  settled?: Promise<void>;
  readonly signalCode: string | null;
  /** Settled before exited; cron records this optional result in Activity. */
  readonly gitPublication?: MaintenanceGitPublication;
  kill(signal?: NodeJS.Signals): void;
}

/** Environment names a credential-free maintenance worker keeps: plain settings, never a key or a token. */

/**
 * How each `brain` subcommand the server spawns meets the boundary. Every
 * maintenance worker binds the brain read-write and runs code the brain
 * supplies, so even a "reader" can write: each takes the gate at least
 * shared, and nothing runs beside an exclusive holder. The work a turn may
 * wait on (hygiene, skills, scratch, module settings, the readers) is
 * credential-free and shared. Search is the one credentialed command held
 * shared: it embeds its query with the provider key, and a search must not
 * wait for every running turn. Everything else that holds a key or the
 * network, and any unknown command, is credentialed and exclusive.
 */
export function brainCommandClass(args: readonly string[]): {
  credentials: boolean;
  gate: GateUse;
} {
  const [command] = args;
  switch (command) {
    case "--version":
    case "briefing":
    case "stats":
    case "list":
    case "read":
    case "validate":
    case "skills":
    case "scratch":
      return { credentials: false, gate: "shared" };
    case "hygiene": {
      const sub = args[1] === "--json" || args[1] === "--human" ? args[2] : args[1];
      return sub === "propagation"
        ? { credentials: true, gate: "exclusive" }
        : { credentials: false, gate: "shared" };
    }
    // Automatic plain index is keyword-only. Provider/flagged operations keep
    // the conservative credentialed exclusive envelope.
    // `--json` only shapes its output (#5086).
    case "index":
      return args.slice(1).every((arg) => arg === "--json")
        ? { credentials: false, gate: "shared" }
        : { credentials: true, gate: "exclusive" };
    case "storage":
      return args.length === 3 && args[1] === "pack" && args[2] === "--json"
        ? { credentials: false, gate: "shared" }
        : { credentials: true, gate: "exclusive" };
    case "search":
      return { credentials: true, gate: "shared" };
    // A module action runs the module's own code, which may call out.
    case "module":
      return args.includes("--action")
        ? { credentials: true, gate: "exclusive" }
        : { credentials: false, gate: "shared" };
    default:
      return { credentials: true, gate: "exclusive" };
  }
}

/** The cron jobs the generated crontab names; a module or hand-written job is credentialed and exclusive. */
export function cronJobClass(jobName: string): { credentials: boolean; gate: GateUse } {
  switch (jobName) {
    case "validate":
      return { credentials: false, gate: "shared" };
    case "hygiene":
      return { credentials: false, gate: "shared" };
    default:
      return { credentials: true, gate: "exclusive" };
  }
}

/** Concrete probe object permits test spies, with no production disable flag. */
export const hostExecution = {
  /** The same probe a turn's gate runs, so a test double stands in for both. */
  probe: (brainPath: string, state?: WorkerProbeState): WorkerHostProbe => {
    let directory: string | undefined;
    try {
      directory = workerIdentitySentinelDirectory(brainPath, state);
    } catch (error) {
      return {
        ok: false,
        requirement:
          error instanceof Error
            ? error.message
            : "Worker identity qualification requires trusted server state outside the brain",
      };
    }
    return workerHostBoundary.probe(
      brainPath,
      directory ? { identitySentinelDirectory: directory } : undefined,
    );
  },
  /** A credential-free maintenance worker, network namespace included, which the ordinary probe does not cover. */
  maintenanceProbe: (
    brainPath: string,
    tempLimits: WorkerStateLimits,
    tempDomain: MaintenanceCommand["tempDomain"] | undefined,
    startupView: WorkerStartupView,
    signal?: AbortSignal,
    maskPaths?: readonly string[],
  ): WorkerHostProbe | Promise<WorkerHostProbe> =>
    probeNativeMaintenanceWorker(brainPath, tempLimits, tempDomain, startupView, signal, maskPaths),
  cwd: () => process.cwd(),
};

/** Worker-host status for turn egress (#1665); also stated in docs/hosting/agent-workers.md. */
const TURN_EGRESS_ACTIVE =
  "Governed and strict Claude and pi turns run on their own turn egress proxy and the host inference relay. A pi turn whose credential runs a command, or whose provider and credential type the relay does not carry, is refused.";
const TURN_EGRESS_INACTIVE =
  "This brain is not on managed native storage, which the server requires at boot, so the turn egress relay cannot run and every governed and strict turn is refused.";
/** Whether the brain CLI's paid providers are relayed (#1673): where provider keys live on this host. */
const PROVIDERS_RELAYED =
  "The brain CLI's Gemini, Anthropic and OpenAI image providers go through a metered host relay, in turn and maintenance workers alike, and so does its JeV reranker in turn workers: the host holds their keys, records each request's usage and counts it toward the budgets.";
const PROVIDERS_NOT_RELAYED =
  "The brain CLI's providers are not relayed here: governed and strict turn workers report them unavailable, and maintenance workers still receive the provider keys, so their spend is unmetered.";
/**
 * The keys a credentialed maintenance run reaches only through its relay. The
 * JeV key is not one of them unless the operator lists it: such a run's sync
 * judge and propagation review call TypeSafe directly (`createJevClient`,
 * `packages/core/src/lib/jev.ts`), outside the relay, so the run keeps the key
 * as before. Only turn workers relay JeV reranking (#3792).
 */
const maintenanceRelayedKeys = (origins?: ReadonlyMap<string, readonly string[]>): string[] =>
  relayedProviderKeys(origins).filter(
    (name) => name !== FIRST_PARTY_PROVIDER_RECIPIENTS.typesafe.key || Boolean(origins?.has(name)),
  );
/** Deny direction (#3422): whether `path` is `dir` or below it; a `dir` of `/` holds every absolute path. */
export const within = (dir: string, path: string) =>
  isWithin(dir, path, { trailingSeparator: "boundary" });
/**
 * The kernel's own resolution, as the launcher and qualification resolve the
 * brain: Bun's realpathSync collapses `link/..` lexically (#4973 r4 F43).
 */
const real = (path: string) => {
  try {
    return kernelRealpath(path);
  } catch {
    return resolve(path);
  }
};

/**
 * The masked Google home an operator-configured read path would show a
 * worker, if any (#5350). The launcher binds a read path back over the host
 * masks and lays again only the masks strictly inside it
 * (`runtimeMaskOverlays`, `packages/host-runtime/src/server/worker-launcher.ts`),
 * so a read path that is a home, or lies inside one, puts the home's token
 * file in view. The path is resolved as the launcher resolves what it binds:
 * Bun's realpathSync, which collapses `link/..` lexically.
 */
function googleHomeRead(
  path: string,
  homes: readonly GoogleMaskedHome[],
): GoogleMaskedHome | undefined {
  let bound: string;
  try {
    bound = realpathSync(path);
  } catch {
    return undefined; // Missing: the launcher binds nothing for it either.
  }
  return homes.find((home) => within(home.path, bound));
}

/**
 * The masked Google home a host-placed directory is, lies inside or holds,
 * judged against each home's place as boot masked it (#5540): the directory
 * as it resolves now and as its place is named. A missing directory is no
 * clearance: one the host creates at a masked home's place is that home to
 * every later check, and the boot masks do not move until the server
 * restarts. `path` is the host's own canonical name for the place
 * (`syncMirrorPath` resolves its directory).
 */
function googleHomePlacement(
  path: string,
  homes: readonly GoogleMaskedHome[],
): { home: GoogleMaskedHome; holds: boolean } | undefined {
  const names = new Set<string>([resolve(path)]);
  try {
    names.add(realpathSync(path));
  } catch {
    /* Missing: judged by its place alone. */
  }
  for (const home of homes)
    for (const name of names) {
      if (within(home.path, name)) return { home, holds: false };
      if (within(name, home.path)) return { home, holds: true };
    }
  return undefined;
}

/** A verdict for one preparation only; never retained across turns. */
type OperationalStateCheck = { refusal: ReturnType<typeof operationalStateRefusal> };

/** Whether `governed` can run for this server and brain, and if not, why. */
function governedAvailability(
  input: OperationalStateLayout & {
    workerHost: () => { ok: true } | { ok: false; requirement: string };
  },
  checkedState?: OperationalStateCheck,
): GovernedAvailability {
  const brain = real(input.brainPath);
  const cwd = real(hostExecution.cwd());
  if (within(brain, cwd)) {
    return {
      available: false,
      reason: "server_cwd_in_brain",
      detail: `the server's working directory ${cwd} is inside the brain, so Bun loaded the brain's bunfig.toml and .env into the server itself; start the server from a directory outside the brain`,
    };
  }
  const refusal = checkedState ? checkedState.refusal : operationalStateRefusal(input);
  if (refusal) return refusal;
  const probe = input.workerHost();
  if (!probe.ok)
    return { available: false, reason: "worker_host_unavailable", detail: probe.requirement };
  return { available: true };
}

export interface HostBoundary {
  /** Internal trusted admission settings, shared with hosted startup and short Git helpers. */
  readonly maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  readonly brainPath: string;
  /** Whether brain execution runs in maintenance workers. */
  isolated(): boolean;
  /** @internal Unregister this boundary's private-state layout from launch qualification (#4301). */
  disposePrivateState?(): void;
  /**
   * @internal A check boot deferred because a launch was refused for private
   * state (#4301): `prepare`, `run`, `launch` and `runSync` repeat it first,
   * until it passes. It returns the refusal while still refused, and throws
   * the version requirement error once the version is known and fails.
   */
  deferPreflight?(
    check: (gate: "shared" | "none", signal: AbortSignal) => Promise<Error | undefined>,
  ): void;
  /** @internal Run a deferred boot check now, for a launch outside the boundary (an autonomous private index, F37). */
  awaitPreflight?(signal?: AbortSignal): Promise<void>;
  /** @internal Live launch-qualification diagnostics for status (#4301 F8). */
  privateStateStatus?(): {
    stateBoundary: NonNullable<GovernedStatus["stateBoundary"]>;
    refusal?: { reason: GovernedUnavailableReason; detail: string };
    diagnostic?: unknown;
  };
  governed(startupView?: WorkerStartupView): GovernedAvailability;
  /** Qualifies maintenance with a fresh native input lease, then awaits release. */
  prepare(
    signal?: AbortSignal,
    startupView?: WorkerStartupView,
    timing?: PhaseTimer,
  ): Promise<GovernedAvailability>;
  /** Both, as `/api/status` reports them. */
  status(): GovernedStatus;
  /** Runs one command to completion, inside a maintenance worker while the boundary is in force. */
  run(
    execution: BrainExecution & {
      /** Cancel only before execution admission; a granted owner drains publication and cleanup. */
      admissionSignal?: AbortSignal;
    },
  ): Promise<ExecutionResult>;
  /** The same, with live output, for a streamed sync or a cron job. */
  launch(execution: BrainExecution): Promise<StreamingExecution>;
  /**
   * A short query run with a synchronous spawn (git `check-ignore`). Takes no
   * gate; settles after the host fallback check commits off the event loop (#2850).
   */
  runSync(
    execution: Omit<BrainExecution, "gate" | "signal" | "stdin"> & {
      timeoutMs: number;
      startupView?: WorkerStartupView;
    },
  ): Promise<ExecutionResult>;
  /** Runs `fn` while holding the gate, when there is one. */
  withGate<T>(
    mode: GateMode,
    purpose: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

export interface HostBoundaryOptions {
  /** @internal Trusted server-state placement passed by the autonomous owner. */
  identitySentinelDirectory?: string;
  /** Trusted shared host credential state; omitted server/cron instances use the per-UID domain. */
  credentialDomain?: HostCredentialDomain;
  /** The one configured host manager; never discovered through the repository. */
  nativeManager?: Parameters<typeof prepareNativeWorkerStartupView>[1];
  /**
   * @internal The CLI provider relay for credentialed maintenance (#1673).
   * Supplied only where the host relays the CLI's providers (managed native
   * storage). A relayed run holds none of the relayed keys and none of the
   * brain's `.env*`; its requests are metered against the turn whose tool
   * started it, or its UTC day otherwise.
   */
  providerRelay?: {
    origins?: ReadonlyMap<string, readonly string[]>;
    admit(
      turnId: string | null,
    ):
      | { allowed: true }
      | { allowed: false; message: string }
      | Promise<{ allowed: true } | { allowed: false; message: string }>;
    observe(turnId: string | null, attempt: ProviderRelayReceipt): void;
  };
  profile?: "governed" | "strict";
  /** Resolved once at the server/cron host edge. */
  maintenanceTemp?: WorkerStateLimits;
  brainPath: string;
  exec?: ExecWrapperConfig;
  /** The UI database file; its directory is masked from every maintenance worker. */
  dbPath?: string;
  privateStatePaths?: OperationalStateLayout["privateStatePaths"];
  /** Exact root-private paths verified by the configured native manager. */
  nativeMaskPaths?: readonly string[];
  /** Additional exact masks for maintenance using the server identity. */
  serverMaskPaths?: readonly string[];
  /**
   * The Google homes boot masks, named (#5350). A launch whose
   * operator-configured read path (the exec wrapper, a module repository's
   * mirror) is one of them, or lies inside one, is refused.
   */
  googleHomes?: readonly GoogleMaskedHome[];
  /**
   * Operator settings besides the exec helpers whose paths a worker may bind
   * (`CLAUDE_CODE_PATH`, `PI_CODING_AGENT_DIR`), so the launcher's refusal of
   * a bind that would show a Google home names the setting (#5540).
   */
  boundSettings?: readonly WorkerHomeSetting[];
  /** The writer gate, once the database is open. */
  gate?: () => WriterGate | null;
  /** Whether a governed turn has ever started on this brain: the durable record in the UI database. */
  history?: () => boolean;
  /** Launch-qualification diagnostics for this brain's layout (#4301); never a verdict another launch reads. */
  privateStateEvents?: (event: WorkerPrivateStateEvent) => void;
  /** The latest ordinary worker host probe the server recorded; absent, the boundary probes once itself. */
  workerHost?: () => WorkerHostProbe | undefined;
  /** Refuse gated work while no gate is attached, instead of running it ungated (the cron runner). */
  requireGate?: boolean;
  /** The server's home, which a credentialed worker sees. */
  home?: string;
  log?: Logger;
}

/** The program a worker runs, made absolute: in the brain, the server's Bun, or on the worker's PATH. */
function absoluteArgv(brain: string, argv: readonly string[], path: string): string[] {
  const [program, ...args] = argv;
  if (!program) throw new Error("a maintenance command needs a program");
  // The server's own Bun, however it is named (a `latest` alias), is the binary the worker is given.
  if (isAbsolute(program))
    return [real(program) === real(process.execPath) ? real(process.execPath) : program, ...args];
  if (program === "bun") return [realpathSync(process.execPath), ...args];
  if (program.includes("/")) return [join(brain, program), ...args];
  const found = Bun.which(program, { PATH: path });
  if (!found)
    throw new Error(
      `Cannot run ${JSON.stringify(program)} in a maintenance worker: it is not on the worker's PATH (${path})`,
    );
  return [found, ...args];
}

/** The server's maintenance program; `bun` resolves its source, the build its output. */
export const MAINTENANCE_ENTRY = Bun.resolveSync("./maintenance-entry", import.meta.dir);

/** Cancelling an output reader discards output; it cannot interrupt lifecycle cleanup. */
function syncOutput() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    stream,
    write(text: string) {
      if (!closed && text) controller.enqueue(new TextEncoder().encode(text));
    },
    close() {
      if (!closed) {
        closed = true;
        controller.close();
      }
    },
  };
}

let serverRuntime: string[] | undefined;
/** Preserve streaming/backpressure; cancellation discards while still draining native output. */
function credentialOutput(stream: ReadableStream<Uint8Array>, kill: () => void) {
  const reader = stream.getReader();
  let finished = false,
    discarded = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let reading: ReturnType<typeof reader.read> | undefined;
  const next = () =>
    (reading ??= reader.read().finally(() => {
      reading = undefined;
    }));
  const finish = () => {
    if (!finished) {
      finished = true;
      reader.releaseLock();
      resolveDone();
    }
  };
  return {
    done,
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const result = await next();
          if (result.done) {
            finish();
            if (!discarded) controller.close();
          } else if (!discarded) controller.enqueue(result.value);
        } catch (error) {
          kill();
          finish();
          if (!discarded) controller.error(error);
        }
      },
      async cancel() {
        discarded = true;
        try {
          while (!finished) {
            if ((await next()).done) finish();
          }
        } catch {
          kill();
          finish();
        }
      },
    }),
  };
}

/** Process exit alone need not mean its descendants released inherited output descriptors. */
function retainExecutionAdmission(
  execution: StreamingExecution,
  hold: { release(): void | Promise<void> } | undefined,
): StreamingExecution {
  if (!hold) return execution;
  const kill = () => execution.kill("SIGKILL");
  const stdout = credentialOutput(execution.stdout, kill),
    stderr = credentialOutput(execution.stderr, kill);
  const released = Promise.allSettled([execution.exited, stdout.done, stderr.done]).then(() =>
    hold.release(),
  );
  // Settled once this admission is released too, and whatever the launch itself still held.
  const settled = Promise.allSettled([released, execution.settled]).then(() => {});
  return {
    stdout: stdout.stream,
    stderr: stderr.stream,
    exited: execution.exited,
    settled,
    get signalCode() {
      return execution.signalCode;
    },
    get gitPublication() {
      return execution.gitPublication;
    },
    kill: execution.kill,
  };
}
/**
 * What a child of the boundary is handed: its run's environment without any
 * host-only secret or BRAIN_UI_GOOGLE_* or BRAIN_GOOGLE_* name (#4206), on
 * the host fallback path as in a worker, whatever its caller put in it.
 */
function childEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isHostOnlyEnv(name)));
}

/**
 * The server's own installation, read-only: this package with the
 * `node_modules` chain it resolves from and the packages linked into it, as
 * the restricted envelope's read paths are built. Where that sits below a
 * masked directory (an install under a home), each path is bound back; where
 * it does not, it is visible anyway. The maintenance entry imports core from
 * here. Only the server chooses these paths. Neither an argument (a search
 * query can look like a path) nor a path the brain supplies (a CLI link in
 * its `node_modules`) earns a bind: either would let something other than
 * the server choose what of the host the worker sees. Every maintenance
 * worker binds these, so the Google home check counts them among the host
 * paths workers see (#4206).
 */
export function serverInstallation(): string[] {
  return (serverRuntime ??= restrictedReadPaths([MAINTENANCE_ENTRY]));
}

// Maintenance readers can write derived projections and frozen Git objects
// into their private outputs. Serialize that lifecycle per canonical brain,
// including across independently constructed clients; governed peers still
// use the existing gate and publication revalidation.
const OUTPUT_LOCK = Symbol.for("@schlessera/brain-ui-server/maintenance-output-lock");
const outputSlot = globalThis as { [OUTPUT_LOCK]?: KeyedLock };
const outputLock = (outputSlot[OUTPUT_LOCK] ??= createKeyedLock());
// Reuse only a completed successful maintenance qualification for the same
// brain, admission domain and limits. Independent clients must not probe
// before their shared output lock while another qualified client is running.
const MAINTENANCE_PROBES = Symbol.for("@schlessera/brain-ui-server/maintenance-probes");
const probeSlot = globalThis as {
  [MAINTENANCE_PROBES]?: Map<string, Extract<WorkerHostProbe, { ok: true }>>;
};
const passedMaintenanceProbes = (probeSlot[MAINTENANCE_PROBES] ??= new Map());

/** The longest a deferred boot check may wait for its gate and its probe (#4301 F38). */
const PREFLIGHT_BOUND_MS = 30_000;
/** Marks the executions a deferred boot check makes itself (#4301 F1). */
const preflightContext = new AsyncLocalStorage<true>();

export function createHostBoundary(options: HostBoundaryOptions): HostBoundary {
  const maintenanceTemp = options.maintenanceTemp
    ? resolveMaintenanceTempLimits(options.maintenanceTemp)
    : hostMaintenanceTempLimits();
  const brain = real(options.brainPath);
  if (options.credentialDomain) {
    const credentialState = real(options.credentialDomain.directory);
    if (within(brain, credentialState) || within(credentialState, brain))
      throw new Error("Host credential state must be separate from repository input.");
  }
  const tempDomain =
    options.dbPath && options.dbPath !== ":memory:"
      ? { statePath: resolve(options.dbPath) }
      : undefined;
  const exec = options.exec ?? {};
  let mirror: string | undefined;
  let probed: WorkerHostProbe | undefined;
  // The latest ordinary probe: the server's own record when it keeps one,
  // otherwise one probe of this boundary's.
  // A passing ordinary probe still needs a maintenance worker that starts,
  // private network namespace and all: governed is unavailable without one.
  // A pass is kept; a failure is asked again after a minute.
  let maintenance: { probe: WorkerHostProbe; at: number } | undefined;
  let maintenanceResourceRefused = false;
  const maintenanceKey = JSON.stringify([
    brain,
    tempDomain ? real(tempDomain.statePath) : null,
    maintenanceTemp.allowanceBytes,
    maintenanceTemp.budgetBytes,
  ]);
  const workerHost = (startupView?: WorkerStartupView): WorkerHostProbe => {
    const ordinary = options.workerHost?.() ?? (probed ??= hostExecution.probe(brain, options));
    if (!ordinary.ok) return ordinary;
    if (!maintenance || (!maintenance.probe.ok && Date.now() - maintenance.at > 60_000)) {
      try {
        const known = passedMaintenanceProbes.get(maintenanceKey);
        if (!known && !startupView)
          return {
            ok: false,
            requirement:
              "a prepared native maintenance probe input is required; await boundary.prepare() before admission",
          };
        const checked = known ?? {
          ok: false as const,
          requirement: "native maintenance qualification requires awaited boundary.prepare()",
        };
        maintenanceResourceRefused = false;
        maintenance = { probe: checked, at: Date.now() };
        if (checked.ok) passedMaintenanceProbes.set(maintenanceKey, checked);
      } catch (error) {
        if (!(error instanceof WorkerStateError)) throw error;
        // Capacity says nothing about host capability. Do not cache this as a
        // containment failure or select host execution; next admission retries.
        maintenanceResourceRefused = true;
        return { ok: false, requirement: error.message };
      }
    }
    return maintenance.probe;
  };
  const layout = {
    brainPath: brain,
    dbPath: options.dbPath,
    privateStatePaths: options.privateStatePaths,
  };
  // Monotonically retain previously resolved canonical state paths (and SQLite
  // sidecars) so symlink retargeting cannot drop an already-open DB (#4301).
  const pinnedStatePaths = new Map<string, string>();
  let qualifiedFingerprint: string | null = null;
  // In memory only: what status reports. A launch's result changes nothing for any other turn (#4301).
  const stateBoundary: {
    mode: "boundary" | "walk";
    reason?: string;
    checkedAt: number | null;
    lastRefusal?: { at: number; reason: string; path?: string };
    ownershipOnly?: string[];
  } = { mode: "walk", checkedAt: null };
  const setBoundaryMode = (mode: "boundary" | "walk", reason?: string) => {
    stateBoundary.mode = mode;
    if (reason) stateBoundary.reason = reason;
    else delete stateBoundary.reason;
  };
  const boundaryStatus = () => ({ stateBoundary: { ...stateBoundary } });
  const layoutWithPinned = () => {
    const extra = recordPinnedStatePaths(layout, pinnedStatePaths);
    return {
      extra,
      walkLayout: extra.length
        ? { ...layout, privateStatePaths: [...(layout.privateStatePaths ?? []), ...extra] }
        : layout,
    };
  };
  const checkOperationalState = (checkOptions?: {
    aliasScan?: { scans: number; entries: number };
    recordCheckedAt?: boolean;
  }): OperationalStateCheck & { walked: boolean } => {
    const { extra, walkLayout } = layoutWithPinned();
    const first = evaluateStateBoundary(layout, extra.length ? { pinnedPaths: extra } : undefined);
    if (checkOptions?.recordCheckedAt) stateBoundary.checkedAt = Date.now();
    if (first.kind === "refused") {
      qualifiedFingerprint = null;
      setBoundaryMode("walk");
      return { refusal: first.refusal, walked: false };
    }
    if (first.kind === "walk") {
      qualifiedFingerprint = null;
      const refusal = operationalStateRefusal(walkLayout, checkOptions?.aliasScan);
      setBoundaryMode("walk", first.reason);
      return { refusal, walked: !refusal };
    }
    if (qualifiedFingerprint === first.fingerprint) {
      setBoundaryMode("boundary");
      return { refusal: undefined, walked: false };
    }
    const refusal = operationalStateRefusal(walkLayout, checkOptions?.aliasScan);
    if (refusal) {
      qualifiedFingerprint = null;
      setBoundaryMode("walk");
      return { refusal, walked: false };
    }
    const { extra: extraAfter, walkLayout: walkLayoutAfter } = layoutWithPinned();
    const second = evaluateStateBoundary(
      layout,
      extraAfter.length ? { pinnedPaths: extraAfter } : undefined,
    );
    if (second.kind === "refused") {
      qualifiedFingerprint = null;
      setBoundaryMode("walk");
      return { refusal: second.refusal, walked: false };
    }
    if (second.kind === "qualified" && second.fingerprint === first.fingerprint) {
      qualifiedFingerprint = second.fingerprint;
      setBoundaryMode("boundary");
      return { refusal: undefined, walked: true };
    }
    qualifiedFingerprint = null;
    setBoundaryMode("walk", second.kind === "walk" ? second.reason : "state_paths_changed");
    // Layout shifted during or after the walk: walk the post-shift layout so an
    // alias or unreadable path introduced during the shift is refused rather than
    // admitted on the stale walk, and withhold any admission walk receipt.
    const postShiftRefusal = operationalStateRefusal(walkLayoutAfter, checkOptions?.aliasScan);
    return { refusal: postShiftRefusal, walked: false };
  };
  const governed = (startupView?: WorkerStartupView, checkedState?: OperationalStateCheck) =>
    governedAvailability(
      { ...layout, workerHost: () => workerHost(startupView) },
      checkedState ?? checkOperationalState(),
    );
  const prepareInput = (signal?: AbortSignal) => {
    if (!options.nativeManager)
      throw new Error(
        "Maintenance execution requires the configured native managed-storage manager; full-copy fallback is unavailable.",
      );
    signal?.throwIfAborted();
    return prepareNativeWorkerStartupView(brain, options.nativeManager, signal);
  };
  // Sticky: a host whose worker boundary a real probe proved could have run a
  // governed turn, so a later failing probe never hands the brain's code back
  // to the host. Only a server that never could run one keeps it there.
  const isolated = () => {
    // Configured managed mode never hands executable repository inputs to
    // the host because a capability probe or native preparation failed.
    if (options.nativeManager) return true;
    if (options.history?.() === true) return true;
    const availability = governed();
    return (
      availability.available ||
      (availability.reason === "worker_host_unavailable" &&
        (maintenanceResourceRefused || workerHostProven(brain)))
    );
  };

  const maskPaths = [
    ...operationalStateMasks({
      brainPath: brain,
      dbPath: options.dbPath,
      privateStatePaths: options.privateStatePaths,
    }),
    ...(options.nativeMaskPaths ?? []),
  ];
  const serverMaskPaths = options.serverMaskPaths ?? [];
  const googleHomes = options.googleHomes ?? [];
  // Every launch in this process, whichever brain, backend, registry or
  // envelope asks for it, is checked against the named homes: the launcher
  // refuses a bind that is one or lies inside one, reaches one now behind a
  // symbolic link (where it now resolves included), or holds one in a Git
  // transport, naming the setting and the home, and otherwise masks one a
  // bind holds (#5540, #5565, #5580;
  // `privateHomeMasks`, `packages/host-runtime/src/server/worker-private-homes.ts`).
  const disposePrivateHomes = googleHomes.length
    ? registerWorkerPrivateHomes(brain, {
        homes: googleHomes,
        settings: [
          ...(exec.wrapper ? [{ setting: EXEC_WRAPPER_ENV, path: exec.wrapper }] : []),
          ...(exec.killer ? [{ setting: EXEC_KILLER_ENV, path: exec.killer }] : []),
          ...(options.boundSettings ?? []),
        ],
      })
    : () => {};
  /**
   * This brain's sync mirror, for a sync run about to bind it (#5540). A sync
   * binds the mirror read-only, and its `objects` and `refs` writable, after
   * `command` has checked the operator's read paths (`runMirrorSync`,
   * `packages/ui-server/src/brain/sync-mirror.ts`), and its Git transport
   * binds it writable in a view that masks nothing. The mirror lies in the UI
   * database's directory, where a masked Google home may lie too; a mirror
   * that is one, lies inside one or holds one refuses this sync run before it
   * binds or creates anything. It is judged by where it is placed against the
   * homes as boot masked them (`googleHomePlacement`), not only by what is
   * there now: a home moved away leaves its masked place, and a sync that
   * recreated the mirror there would only be refused again by the next run.
   * The mirror stays where it is.
   */
  const syncMirror = (): string => {
    mirror ??= syncMirrorPath(brain, options.dbPath);
    const placed = googleHomePlacement(mirror, googleHomes);
    if (placed)
      throw new Error(
        `The host sync mirror, which the host keeps in the UI database's directory (DB_PATH), ${placed.holds ? "holds" : "is"} ${placed.home.name}${placed.holds ? "" : ", or a path inside it"}: ` +
          "a sync worker would see its token file, so nothing ran. Keep every Google home out of the UI database's directory.",
      );
    return mirror;
  };
  // Every launch for this brain is qualified against the same layout, resolved per launch (#4301).
  const stateLayout = {
    brainPath: brain,
    dbPath: options.dbPath,
    privateStatePaths: options.privateStatePaths,
  };
  // A boundary with no layout and no masks (a temporary CLI-version or planner
  // boundary) declares nothing to qualify; equal layouts are one registry entry (F13).
  const declaresState = Boolean(
    options.dbPath ||
    options.privateStatePaths?.length ||
    maskPaths.length ||
    serverMaskPaths.length,
  );
  // Kept: an admission's receipt skips this boundary's own layout, which its prepare walks itself (#4973 r7).
  const ownPrivateState: WorkerPrivateStateProvider = {
    roots: () => operationalStatePaths(layoutWithPinned().walkLayout),
    walk: () => {
      const refusal = operationalStateRefusal(layoutWithPinned().walkLayout);
      return refusal
        ? {
            reason: refusal.reason as
              | "private_state_in_brain"
              | "database_in_brain"
              | "private_state_unverified",
            detail: refusal.detail,
          }
        : undefined;
    },
    report: (event) => {
      if (event.kind === "refused")
        stateBoundary.lastRefusal = {
          at: Date.now(),
          reason: event.reason,
          ...(event.exposure ? { path: event.exposure.name } : {}),
        };
      if (event.kind === "ownership_only")
        stateBoundary.ownershipOnly = [...new Set(event.entries.map((entry) => entry.name))];
      options.privateStateEvents?.(event);
    },
  };
  const disposePrivateState = !declaresState
    ? () => {}
    : registerWorkerPrivateState(
        brain,
        ownPrivateState,
        JSON.stringify([stateLayout.dbPath ?? null, stateLayout.privateStatePaths ?? []]),
      );
  /**
   * The admission probe's last private-state refusal, for status only (F14):
   * no admission reads it, and a passing probe clears it.
   */
  let probeRefusal: { reason: GovernedUnavailableReason; detail: string } | undefined;
  /** The refused probe's evidence, for diagnosis only: never served by status (#4301). */
  let probeDiagnostic: unknown;
  let deferredPreflight:
      | ((gate: "shared" | "none", signal: AbortSignal) => Promise<Error | undefined>)
      | undefined,
    pendingPreflight: Promise<void> | undefined;
  /**
   * Repeat a deferred boot check before any execution. A caller that holds no
   * writer gate (`gate: "none"`, such as a revert under its own exclusive hold)
   * runs its own ungated check and never joins a pending gated one, which
   * would wait on the hold it keeps (F19). Gated callers share one check at
   * `gate: "shared"` (F1); only the check's own executions, marked by its async
   * context, pass through. A pass clears it, a version failure keeps it.
   */
  async function preflight(gate: GateUse, signal?: AbortSignal): Promise<void> {
    if (!deferredPreflight || preflightContext.getStore()) return;
    signal?.throwIfAborted();
    const check = deferredPreflight;
    // Bounded: a gated probe never waits forever behind a writer's hold (F38).
    const run = (mode: "shared" | "none", probeSignal: AbortSignal) =>
      preflightContext.run(true, async () => {
        const refused = await check(mode, probeSignal);
        if (refused) throw refused;
        if (deferredPreflight === check) deferredPreflight = undefined;
      });
    if (gate === "none")
      return run(
        "none",
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(PREFLIGHT_BOUND_MS)])
          : AbortSignal.timeout(PREFLIGHT_BOUND_MS),
      );
    const pending = (pendingPreflight ??= run(
      "shared",
      AbortSignal.timeout(PREFLIGHT_BOUND_MS),
    ).finally(() => {
      pendingPreflight = undefined;
    }));
    // Each caller waits only as long as its own signal allows.
    if (!signal) return pending;
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }
  /**
   * A credentialed run's own CLI provider relay (#1673), where the host relays
   * providers; the caller stops it once the worker has exited.
   */
  const providerRelayFor = (execution: BrainExecution): ProviderRelay | undefined => {
    const relay = options.providerRelay;
    // A hosted sync's local phase runs credential-free; only its mirror transport holds a credential.
    if (!relay || !execution.credentials || execution.sync) return undefined;
    const turnId = execution.turnId ?? null;
    return startProviderRelay({
      ...(relay.origins ? { origins: relay.origins } : {}),
      credential: (name) => runCredential(execution, name),
      admit: () => relay.admit(turnId),
      observe: (attempt) => relay.observe(turnId, attempt),
    });
  };
  /**
   * The key a credentialed run would have held: its server-built environment.
   * Only a custom key the operator listed comes from the server's own
   * environment: a built-in key outside this run's audience stays out of reach.
   */
  const runCredential = (
    execution: Pick<BrainExecution, "env">,
    name: string,
  ): string | undefined =>
    execution.env[name] ||
    (relayedProviderKeys().includes(name) ? undefined : hostProviderCredential(name));
  const command = (
    execution: BrainExecution | Parameters<HostBoundary["runSync"]>[0],
    startupView?: WorkerStartupView,
    relay?: ProviderRelay,
  ): MaintenanceCommand => {
    const path = brainWorkerPath(brain, execution.env.PATH);
    const env = childEnv(
      execution.credentials
        ? execution.env
        : Object.fromEntries(CREDENTIAL_FREE_ENV.map((name) => [name, execution.env[name]])),
    );
    env.PATH = path;
    // Git credentials belong only to fixed host transports and installers,
    // including while provider-credentialed maintenance remains an interim exposure.
    for (const name of HOST_GIT_CREDENTIAL_ENV) delete env[name];
    // A relayed run holds no relayed key: it learns their names and reaches
    // them through the relay. Keys the relay does not carry stay (#1673).
    if (relay) {
      for (const name of maintenanceRelayedKeys(options.providerRelay?.origins)) delete env[name];
      const held = maintenanceRelayedKeys(options.providerRelay?.origins).filter((name) =>
        Boolean(runCredential(execution, name)),
      );
      if (held.length) env.BRAIN_WITHHELD_KEYS = held.join(",");
      else delete env.BRAIN_WITHHELD_KEYS;
    }
    if (execution.credentials && options.home) env.HOME = options.home;
    const argv = absoluteArgv(brain, execution.argv, path);
    // The wrapper runs inside the worker; one that is not there fails here, as a host spawn of it would.
    if (exec.wrapper && !existsSync(exec.wrapper))
      throw new Error(`The exec wrapper ${exec.wrapper} does not exist`);
    // An operator-configured read path that is a masked Google home, or lies
    // inside one, refuses this launch only, checked as it resolves now (#5350).
    // Re-laying the home's mask over it instead would leave the read path
    // empty: the launch would still fail, with no cause to show for it.
    const wrapperHome = exec.wrapper ? googleHomeRead(exec.wrapper, googleHomes) : undefined;
    if (wrapperHome)
      throw new Error(
        `BRAIN_UI_EXEC_WRAPPER is ${wrapperHome.name}, or a path inside it: a maintenance worker would see its token file, so nothing ran. ` +
          "Point BRAIN_UI_EXEC_WRAPPER at a program outside every Google home.",
      );
    for (const repository of execution.repositories ?? []) {
      const mirrorHome = googleHomeRead(repository.mirror, googleHomes);
      if (mirrorHome)
        throw new Error(
          `The host mirror of module repository ${repository.url} (BRAIN_UI_MODULE_REPOSITORIES) is ${mirrorHome.name}, or a path inside it: ` +
            "a maintenance worker would see its token file, so nothing ran. Keep every Google home out of the UI database's directory, where the host keeps its mirrors.",
        );
    }
    const repositories = execution.repositories?.length
      ? moduleRepositoryWorkerAccess(execution.repositories)
      : undefined;
    return {
      brainPath: brain,
      ...(startupView ? { startupView } : {}),
      tempLimits: maintenanceTemp,
      tempKind:
        ("maintenanceKind" in execution && execution.maintenanceKind) ||
        ("sync" in execution && execution.sync ? "sync" : "command"),
      ...("outputBytes" in execution && execution.outputBytes
        ? { outputBytes: execution.outputBytes }
        : {}),
      ...(tempDomain ? { tempDomain } : {}),
      // The operator's exec wrapper runs inside the worker, as it does for agent workers.
      command: wrapCommand(argv, exec.wrapper),
      env,
      credentials: execution.credentials,
      ...(relay ? { providerRelay: relay.dir, maskEnvFiles: true } : {}),
      ...("githubRelay" in execution && execution.githubRelay
        ? { githubRelay: execution.githubRelay }
        : {}),
      ...(execution.credentials && options.home ? { home: options.home } : {}),
      readPaths: [
        ...(exec.wrapper ? [exec.wrapper] : []),
        ...serverInstallation(),
        ...(repositories?.readPaths ?? []),
      ],
      ...(repositories ? { gitConfig: repositories.gitConfig } : {}),
      maskPaths,
      ...(serverMaskPaths.length ? { serverMaskPaths } : {}),
      ...(execution.writeFiles?.length ? { writeFiles: execution.writeFiles } : {}),
    };
  };
  async function holdGate(
    mode: GateMode,
    purpose: string,
    signal?: AbortSignal,
  ): Promise<GateHold | null> {
    const gate = options.gate?.();
    if (gate) return gate.acquire(mode, purpose, { signal });
    if (options.requireGate)
      throw new Error(
        `${purpose} needs the brain's writer gate, and the UI database that holds it is unavailable`,
      );
    return null;
  }
  async function withGate<T>(
    mode: GateMode,
    purpose: string,
    fn: (hold: GateHold | null) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const hold = await holdGate(mode, purpose, signal);
    try {
      return await fn(hold);
    } finally {
      await hold?.release();
    }
  }
  const gated = <T>(execution: BrainExecution, fn: (hold: GateHold | null) => Promise<T>) =>
    execution.gate === "none"
      ? fn(null)
      : withGate(execution.gate, execution.purpose, fn, execution.signal);
  // Writer admission comes first. A running turn's host auth reader takes
  // only this credential exclusion and never asks for an exclusive writer.
  const credentialHold = (execution: BrainExecution, mirrorTransport = false) =>
    execution.credentials && !mirrorTransport
      ? acquireHostCredentialExclusion({
          domain: options.credentialDomain,
          signal: execution.signal,
          timeoutMs: execution.timeoutMs ?? 30_000,
        })
      : Promise.resolve(undefined);
  const credentialed = async <T>(
    execution: BrainExecution,
    fn: () => Promise<T>,
    mirrorTransport = false,
  ): Promise<T> => {
    const hold = await credentialHold(execution, mirrorTransport);
    try {
      return await fn();
    } finally {
      hold?.release();
    }
  };

  // A gated host writer is refused inside its gate transaction. An ungated
  // one (`gate: none`, runSync) still checks every active writer's retained
  // plan when a gate exists; with no gate at all, only the policy is known.
  const policyReader = governancePolicyReaderFor(brain);
  // Each settles once its check has committed (#2850); nothing spawns before.
  const admitHost = async (hold: GateHold | null) => {
    if (hold) return markUnpinnedHostWriter(hold);
    const gate = options.gate?.();
    if (gate) await gate.assertUngatedHostFallback();
    else refuseHostFallback(policyReader.load());
  };
  /** After a host writer's admission commits: what was checked before it still holds, or nothing spawns. */
  const stillHostFallback = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (isolated())
      throw new Error(
        "The brain's worker boundary changed while this host writer was being admitted; nothing ran. Retry.",
      );
  };

  /** The pre-boundary path: a host process with the brain as its working directory. */
  function hostSpawn(execution: BrainExecution) {
    const signal = execution.signal;
    const proc = Bun.spawn(wrapCommand(execution.argv, exec.wrapper), {
      cwd: brain,
      stdin: execution.stdin !== undefined ? new TextEncoder().encode(execution.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv(execution.env),
      ...(signal && !exec.wrapper ? { signal, killSignal: execution.killSignal ?? "SIGKILL" } : {}),
      ...execWrapperSpawnOptions(exec.wrapper),
    });
    const onAbort = () => killWrapped(proc, exec, "SIGKILL");
    if (signal && exec.wrapper) signal.addEventListener("abort", onAbort, { once: true });
    void proc.exited.finally(() => signal?.removeEventListener("abort", onAbort));
    return proc;
  }

  return {
    brainPath: brain,
    maintenance: {
      tempLimits: maintenanceTemp,
      maskPaths,
      ...(serverMaskPaths.length ? { serverMaskPaths } : {}),
      ...(tempDomain ? { tempDomain } : {}),
      scratchIgnoreQuery: createScratchIgnoreQuery({
        brainPath: brain,
        nativeManager: options.nativeManager,
        lock: outputLock,
        maintenance: {
          tempLimits: maintenanceTemp,
          maskPaths,
          ...(serverMaskPaths.length ? { serverMaskPaths } : {}),
          ...(tempDomain ? { tempDomain } : {}),
        },
      }),
    },
    isolated,
    disposePrivateState: () => {
      disposePrivateState();
      disposePrivateHomes();
    },
    privateStateStatus: () => ({
      ...boundaryStatus(),
      ...(probeRefusal && !passedMaintenanceProbes.has(maintenanceKey)
        ? { refusal: probeRefusal, diagnostic: probeDiagnostic }
        : {}),
    }),
    deferPreflight(check) {
      deferredPreflight = check;
    },
    awaitPreflight: (signal) => preflight("shared", signal),
    governed,
    async prepare(signal, preparedView, timing) {
      signal?.throwIfAborted();
      try {
        await preflight("shared", signal);
      } catch (error) {
        const refusal = privateStateRefusalOf(error);
        if (refusal)
          return { available: false as const, reason: refusal.reason, detail: refusal.message };
        throw error;
      }
      const checkState = (name: string) => {
        const aliasScan = timing ? { scans: 0, entries: 0 } : undefined;
        let end: ReturnType<PhaseTimer> | undefined;
        observeDiagnostic(() => (end = timing?.(name)));
        const checked = checkOperationalState({ aliasScan, recordCheckedAt: true });
        if (aliasScan) observeDiagnostic(() => end?.annotate?.({ aliasScan }));
        observeDiagnostic(() => end?.());
        return checked;
      };
      /**
       * When admission walked this layout, every other layout of the brain is
       * walked too, and the admission's view gets a one-shot receipt its first
       * synchronous launch redeems instead of walking (#4973 r7). When admission
       * proved isolation via `"boundary"` mode without walking, no walk receipt
       * is minted so synchronous maintenance launches still walk (#4301 ruling
       * 2026-11-28).
       */
      const admitted = (decision: GovernedAvailability, walked: boolean): GovernedAvailability => {
        if (!preparedView || !walked) return decision;
        try {
          walkForAdmission(preparedView, brain, ownPrivateState);
        } catch (error) {
          const refusal = privateStateRefusalOf(error);
          if (refusal)
            return { available: false as const, reason: refusal.reason, detail: refusal.message };
          throw error;
        }
        return decision;
      };
      const checkedState = checkState("boundary_private_state");
      // Private-state refusal precedes the cwd shortcut. Only the synchronous
      // warm return may reuse this verdict; cold returns must recheck.
      if (checkedState.refusal) return checkedState.refusal;
      // Capability proof is already complete. A maintenance output operation
      // has its own lease and must not delay this cached admission fact.
      if (passedMaintenanceProbes.has(maintenanceKey))
        return admitted(governed(undefined, checkedState), checkedState.walked);
      const recheck = () => {
        const fresh = checkState("boundary_recheck");
        return fresh.refusal ?? admitted(governed(undefined, fresh), fresh.walked);
      };
      const acquired = diagnosticInterval(() => timing?.("boundary_output_lock"));
      return outputLock.withLock(
        brain,
        async () => {
          acquired?.();
          signal?.throwIfAborted();
          const ordinary =
            options.workerHost?.() ?? (probed ??= hostExecution.probe(brain, options));
          if (!ordinary.ok) return recheck();
          if (
            passedMaintenanceProbes.has(maintenanceKey) ||
            (maintenance &&
              !maintenanceResourceRefused &&
              !maintenance.probe.ok &&
              Date.now() - maintenance.at <= 60_000)
          )
            return recheck();
          const view = preparedView ?? (await prepareInput(signal));
          let endProbe: (() => void) | undefined;
          try {
            signal?.throwIfAborted();
            endProbe = diagnosticInterval(() => timing?.("boundary_maintenance_probe"));
            const checked = await hostExecution.maintenanceProbe(
              brain,
              maintenanceTemp,
              tempDomain,
              view,
              signal,
              maskPaths,
            );
            endProbe();
            endProbe = undefined;
            maintenanceResourceRefused = false;
            maintenance = { probe: checked, at: Date.now() };
            if (checked.ok) {
              passedMaintenanceProbes.set(maintenanceKey, checked);
              probeRefusal = undefined;
            }
            return recheck();
          } catch (error) {
            // A private-state refusal answers this admission only; nothing is stored (#4301).
            const refusal = privateStateRefusalOf(error);
            if (refusal) {
              endProbe?.();
              probeRefusal = { reason: refusal.reason, detail: refusal.message };
              probeDiagnostic = refusal.diagnostic;
              return { available: false as const, ...probeRefusal };
            }
            if (!(error instanceof WorkerStateError)) throw error;
            signal?.throwIfAborted();
            endProbe?.();
            // A transient resource refusal keeps the UI available and execution
            // isolated. The next explicit preparation retries immediately.
            maintenanceResourceRefused = true;
            maintenance = { probe: { ok: false, requirement: error.message }, at: Date.now() };
            return recheck();
          } finally {
            if (!preparedView) await view.cleanup();
          }
        },
        { signal },
      );
    },
    status: () => {
      const availability = governed();
      if (!availability.available && availability.reason === "private_state_unverified")
        return { hostExecution: "worker", ...availability, ...boundaryStatus() };
      // Refused for exposure and never qualified since: that cause, and no strict fallback (F14).
      if (probeRefusal && !passedMaintenanceProbes.has(maintenanceKey))
        return { hostExecution: "worker", available: false, ...probeRefusal, ...boundaryStatus() };
      const ordinary = options.workerHost?.() ?? (probed ??= hostExecution.probe(brain, options));
      let configuredIdentity = false;
      try {
        configuredIdentity = Boolean(workerIdentityHelper());
      } catch {
        configuredIdentity = true;
      }
      const identity =
        ordinary.ok && ordinary.identity === "separate_uid"
          ? { identity: "separate_uid" as const, workerUid: ordinary.workerUid }
          : configuredIdentity
            ? {}
            : { identity: "shared_uid" as const };
      const policy = policyReader.load();
      const folderPaths = retainedFolderRoots(policy.policy).filter((path) => {
        if (![".brain-index", ".brain-cache"].includes(path)) return true;
        try {
          return lstatSync(join(brain, path), { throwIfNoEntry: false }) !== undefined;
        } catch {
          return true;
        }
      });
      const protection = resolveWorkerProtection(brain, {
        paths: protectedPaths(policy.policy),
        readOnlyRoots: ["workspaces"],
        folderPaths,
        prepare: false,
      });
      let workspaceFallback: string | undefined;
      try {
        const workspace = resolveWorkspacesMount(brain);
        if (!workspace.writable && !workspace.missing && !workspace.readOnlyPath)
          workspaceFallback = workspace.reason;
      } catch {
        workspaceFallback = "workspaces/ could not be qualified";
      }
      const fallback = protection.reason ?? workspaceFallback;
      const unresolvedTypes = providerTypeSelectors(policy.policy).length > 0;
      const profile =
        options.profile === "strict" ||
        policy.policy.profiles.interactive === "strict" ||
        !availability.available ||
        fallback
          ? "strict"
          : "governed";
      const qualifiedProfile = profile === "strict" || !unresolvedTypes ? profile : undefined;
      return {
        hostExecution: isolated() ? "worker" : "host",
        ...availability,
        ...(qualifiedProfile ? { profile: qualifiedProfile } : {}),
        protectedPaths: protection.protection.paths.map(({ rel, mode, reason }) => ({
          path: rel,
          mode,
          reason,
        })),
        ...(fallback
          ? { profileFallback: fallback }
          : unresolvedTypes && !qualifiedProfile
            ? {
                profileFallback:
                  "Provider type folder qualification is unresolved in read-only status; each admission resolves it on its checkpoint.",
              }
            : {}),
        ...identity,
        ...(qualifiedProfile
          ? {
              configurationView:
                qualifiedProfile === "governed" ? ("live" as const) : ("startup" as const),
            }
          : {}),
        egress: hasManagedNativeStorage(brain)
          ? {
              active: true,
              detail: `${TURN_EGRESS_ACTIVE} ${options.providerRelay ? PROVIDERS_RELAYED : PROVIDERS_NOT_RELAYED}`,
            }
          : { active: false, detail: TURN_EGRESS_INACTIVE },
        ...boundaryStatus(),
      };
    },
    withGate,
    async run(execution) {
      const admissionSignal = execution.admissionSignal
        ? execution.signal
          ? AbortSignal.any([execution.signal, execution.admissionSignal])
          : execution.admissionSignal
        : execution.signal;
      // Cancellation and authority first: a refused or cancelled call never waits on the deferred check (F38).
      admissionSignal?.throwIfAborted();
      execution.assertAuthorized?.();
      await preflight(execution.gate, admissionSignal);
      const admission = { ...execution, signal: admissionSignal };
      admissionSignal?.throwIfAborted();
      execution.assertAuthorized?.();
      return gated(admission, async (hold) => {
        admissionSignal?.throwIfAborted();
        if (!isolated()) {
          const result = await credentialed(admission, async () => {
            admissionSignal?.throwIfAborted();
            // Another shared turn can establish sticky worker history while
            // credential exclusion waits. Release credentials before rerouting.
            if (isolated()) return undefined;
            if (execution.outputBytes !== undefined || execution.publish === false)
              throw Error("Bounded Storage maintenance requires the qualified worker boundary");
            execution.assertAuthorized?.();
            await admitHost(hold);
            stillHostFallback(admissionSignal);
            execution.assertAuthorized?.();
            execution.onExecute?.();
            const proc = hostSpawn(execution);
            const completion = [
              new Response(proc.stdout).arrayBuffer(),
              new Response(proc.stderr).arrayBuffer(),
              proc.exited,
            ] as const;
            try {
              const [out, err, exitCode] = await Promise.all(completion);
              execution.signal?.throwIfAborted();
              const decode = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);
              return {
                stdout: decode(out),
                stderr: decode(err),
                exitCode,
                stdoutBytes: out.byteLength,
                stderrBytes: err.byteLength,
              };
            } catch (error) {
              // A read can reject without a caller signal. Kill the command and
              // settle every native pipe/exit before releasing credential access;
              // descendants may still own the other inherited output descriptor.
              try {
                killWrapped(proc, exec, "SIGKILL");
              } finally {
                await Promise.allSettled(completion);
              }
              throw error;
            }
          });
          if (result) return result;
        }
        return credentialed(
          admission,
          async () => {
            if (execution.sync)
              return outputLock.withLock(
                brain,
                () =>
                  runMirrorSync({
                    log: options.log,
                    nativeManager: options.nativeManager,
                    folderPaths: hold?.folderPaths,
                    command: command(execution),
                    transportEnv: execution.env,
                    mirror: syncMirror(),
                    ...(execution.onPolicyChange
                      ? { onPolicyChange: execution.onPolicyChange }
                      : {}),
                    ...(execution.signal ? { signal: execution.signal } : {}),
                    ...(execution.timeoutMs ? { timeoutMs: execution.timeoutMs } : {}),
                  }),
                { signal: admissionSignal },
              );
            const run = async () => {
              admissionSignal?.throwIfAborted();
              execution.assertAuthorized?.();
              prepareMaintenanceGitTargets(brain);
              const view = await prepareInput(execution.signal);
              let outputs: Awaited<ReturnType<typeof prepareMaintenanceOutput>> | undefined;
              let relay: ProviderRelay | undefined;
              try {
                execution.signal?.throwIfAborted();
                outputs = await prepareMaintenanceOutput(brain, {
                  startupView: view,
                  folderPaths: hold?.folderPaths,
                  signal: execution.signal,
                  areas: execution.outputAreas,
                });
                relay = providerRelayFor(execution);
                const routine = routineMaintenanceRequest(execution.argv);
                const launch = command(
                  routine ? { ...execution, argv: routine.argv } : execution,
                  undefined,
                  relay,
                );
                const git = await prepareMaintenanceGit(
                  launch,
                  outputs,
                  execution.signal,
                  options.log,
                );
                execution.signal?.throwIfAborted();
                execution.assertAuthorized?.();
                const result = await runMaintenanceWorker(
                  {
                    ...launch,
                    startupView: outputs.view,
                    output: outputs.output,
                    ...(git ? { git } : {}),
                    stdin: execution.stdin,
                    ...(execution.signal ? { signal: execution.signal } : {}),
                    ...(execution.timeoutMs ? { timeoutMs: execution.timeoutMs } : {}),
                    ...(execution.outputBytes ? { outputBytes: execution.outputBytes } : {}),
                  },
                  () => {
                    execution.assertAuthorized?.();
                    execution.onExecute?.();
                  },
                );
                const report = routine
                  ? maintenanceResult(result.exitCode, result.stdout, routine.human)
                  : undefined;
                const reason = result.killed
                  ? "maintenance_interrupted"
                  : execution.publish === false
                    ? "publication_disabled"
                    : (report?.reason ?? null);
                if (
                  report
                    ? reason !== null
                    : execution.maintenanceKind === "git" && result.exitCode !== 0
                )
                  outputs.discardGit();
                if (!result.killed && execution.publish !== false) {
                  execution.assertAuthorized?.();
                  if (execution.lock) await outputs.publishLocked(execution.lock.keyed);
                  else await outputs.publish();
                }
                return {
                  stdout: report?.stdout ?? result.stdout,
                  stderr: result.stderr,
                  exitCode: result.exitCode,
                  ...(result.killed ? { timedOut: true } : {}),
                  // Raw byte counts describe what the worker printed; a routine report rewrites stdout.
                  ...(report
                    ? {}
                    : {
                        ...(result.stdoutBytes !== undefined
                          ? { stdoutBytes: result.stdoutBytes }
                          : {}),
                        ...(result.stderrBytes !== undefined
                          ? { stderrBytes: result.stderrBytes }
                          : {}),
                      }),
                  ...(report
                    ? {
                        gitPublication: {
                          state: reason ? ("discarded" as const) : ("published" as const),
                          reason,
                        },
                      }
                    : {}),
                };
              } finally {
                await relay?.stop();
                try {
                  await outputs?.cleanup();
                } finally {
                  await view.cleanup();
                }
              }
            };
            return outputLock.withLock(
              brain,
              () =>
                execution.lock
                  ? execution.lock.keyed.withLock(execution.lock.key, run, {
                      signal: admissionSignal,
                    })
                  : run(),
              { signal: admissionSignal },
            );
          },
          execution.sync === true,
        );
      });
    },
    async launch(execution) {
      execution.signal?.throwIfAborted();
      execution.assertAuthorized?.();
      await preflight(execution.gate, execution.signal);
      execution.signal?.throwIfAborted();
      const hold =
        execution.gate === "none"
          ? null
          : await holdGate(execution.gate, execution.purpose, execution.signal);
      let hostFallback: boolean;
      try {
        execution.signal?.throwIfAborted();
        hostFallback = !isolated();
      } catch (error) {
        hold?.release();
        throw error;
      }
      if (hostFallback) {
        let credential: Awaited<ReturnType<typeof acquireHostCredentialExclusion>> | undefined;
        try {
          credential = await credentialHold(execution);
          execution.signal?.throwIfAborted();
          if (isolated()) {
            credential?.release();
            credential = undefined;
          } else {
            if (execution.publish === false)
              throw Error("A discarded read requires the qualified worker boundary");
            await admitHost(hold);
            stillHostFallback(execution.signal);
            const proc = hostSpawn(execution);
            execution.onExecute?.();
            const admitted = credential;
            return retainExecutionAdmission(
              {
                stdout: proc.stdout,
                stderr: proc.stderr,
                exited: proc.exited,
                get signalCode() {
                  return proc.signalCode;
                },
                kill: (signal?: NodeJS.Signals) => killWrapped(proc, exec, signal ?? "SIGTERM"),
              },
              admitted || hold
                ? {
                    async release() {
                      try {
                        admitted?.release();
                      } finally {
                        await hold?.release();
                      }
                    },
                  }
                : undefined,
            );
          }
        } catch (error) {
          try {
            credential?.release();
          } finally {
            hold?.release();
          }
          throw error;
        }
      }
      let credential: Awaited<ReturnType<typeof acquireHostCredentialExclusion>> | undefined;
      let releaseOutput: () => void;
      try {
        credential = await credentialHold(execution, execution.sync === true);
        execution.signal?.throwIfAborted();
        releaseOutput = await outputLock.acquire(brain, { signal: execution.signal });
      } catch (error) {
        credential?.release();
        hold?.release();
        execution.signal?.throwIfAborted();
        throw error;
      }
      if (execution.sync) {
        try {
          // An abort can arrive while the gate is resolving. Check it before
          // preparation; attaching a listener alone would miss that event.
          execution.signal?.throwIfAborted();
          const selectedCommand = command(execution);
          const selectedMirror = syncMirror();
          const abort = new AbortController();
          const stdout = syncOutput();
          const stderr = syncOutput();
          let signalCode: string | null = null;
          const onAbort = () => abort.abort(execution.signal?.reason);
          execution.signal?.addEventListener("abort", onAbort, { once: true });
          const exited = runMirrorSync({
            log: options.log,
            nativeManager: options.nativeManager,
            folderPaths: hold?.folderPaths,
            command: selectedCommand,
            transportEnv: execution.env,
            mirror: selectedMirror,
            signal: abort.signal,
            ...(execution.onExecute ? { onExecute: execution.onExecute } : {}),
            ...(execution.onPolicyChange ? { onPolicyChange: execution.onPolicyChange } : {}),
            ...(execution.timeoutMs ? { timeoutMs: execution.timeoutMs } : {}),
          })
            .then(
              (result) => {
                stdout.write(result.stdout);
                stderr.write(result.stderr);
                return result.exitCode;
              },
              (error) => {
                stderr.write(error instanceof Error ? error.message : String(error));
                return 1;
              },
            )
            .finally(async () => {
              try {
                stdout.close();
              } finally {
                try {
                  stderr.close();
                } finally {
                  try {
                    execution.signal?.removeEventListener("abort", onAbort);
                  } finally {
                    try {
                      releaseOutput();
                    } finally {
                      await hold?.release();
                    }
                  }
                }
              }
            });
          return {
            stdout: stdout.stream,
            stderr: stderr.stream,
            exited,
            get signalCode() {
              return signalCode;
            },
            kill(signal: NodeJS.Signals = "SIGTERM") {
              signalCode = signal;
              abort.abort(new Error(`sync killed by ${signal}`));
            },
          };
        } catch (error) {
          try {
            releaseOutput();
          } finally {
            try {
              credential?.release();
            } finally {
              hold?.release();
            }
          }
          throw error;
        }
      }
      const routine = routineMaintenanceRequest(execution.argv);
      let worker: Awaited<ReturnType<typeof launchMaintenanceWorkerAsync>>;
      let outputs: Awaited<ReturnType<typeof prepareMaintenanceOutput>> | undefined;
      let view: WorkerStartupView | undefined;
      let relay: ProviderRelay | undefined;
      try {
        execution.signal?.throwIfAborted();
        prepareMaintenanceGitTargets(brain);
        view = await prepareInput(execution.signal);
        execution.signal?.throwIfAborted();
        outputs = await prepareMaintenanceOutput(brain, {
          startupView: view,
          folderPaths: hold?.folderPaths,
          signal: execution.signal,
          areas: execution.outputAreas,
        });
        relay = providerRelayFor(execution);
        const launch = command(
          routine ? { ...execution, argv: routine.argv } : execution,
          undefined,
          relay,
        );
        const git = await prepareMaintenanceGit(launch, outputs, execution.signal, options.log);
        execution.signal?.throwIfAborted();
        // The caller's abort reaches the closed start gate too (#4301): a cancelled command never starts.
        const maintenance = {
          ...launch,
          startupView: outputs.view,
          output: outputs.output,
          ...(git ? { git } : {}),
          ...(execution.signal ? { signal: execution.signal } : {}),
        };
        await prepareMaintenanceWorker(maintenance, execution.signal);
        execution.signal?.throwIfAborted();
        worker = await launchMaintenanceWorkerAsync(maintenance);
        execution.onExecute?.();
      } catch (error) {
        await relay?.stop();
        try {
          await outputs?.cleanup();
        } finally {
          try {
            await view?.cleanup();
          } finally {
            try {
              releaseOutput();
            } finally {
              try {
                credential?.release();
              } finally {
                hold?.release();
              }
            }
          }
        }
        throw error;
      }
      void worker.input(execution.stdin ?? "");
      let signalCode: string | null = null;
      const report = routine ? captureMaintenanceStdout(worker.stdout) : undefined;
      let gitPublication: MaintenanceGitPublication | undefined;
      const exited = worker.exited
        .then(async (code) => {
          const completed = await report?.finish(code, routine!.human);
          const reason = signalCode
            ? "maintenance_interrupted"
            : execution.publish === false
              ? "publication_disabled"
              : (completed?.reason ?? null);
          if (completed ? reason !== null : execution.maintenanceKind === "git" && code !== 0)
            outputs!.discardGit();
          if (!signalCode && execution.publish !== false) {
            if (execution.lock) await outputs!.publishLocked(execution.lock.keyed);
            else await outputs!.publish();
          }
          if (completed) {
            gitPublication = { state: reason ? "discarded" : "published", reason };
            report!.send(completed.stdout);
          }
          return code;
        })
        .catch((error) => {
          report?.fail(error);
          throw error;
        })
        .finally(async () => {
          report?.cancel();
          await relay?.stop();
          try {
            await outputs!.cleanup();
          } finally {
            await view!.cleanup();
          }
        });
      // The launch settles, freeing its output slot and gate hold, only once no
      // descriptor on the worker's stdio is open here, Bun's own duplicates
      // included (#2863). That waits behind `exited`, never inside it: a caller
      // that drains the streams only after the exit still can, and the wait is bounded.
      const settled = exited
        .then(
          () => worker.released(),
          () => worker.released(),
        )
        .finally(async () => {
          try {
            releaseOutput();
          } finally {
            await hold?.release();
          }
        })
        .catch((error) => {
          try {
            options.log?.emit({
              severityText: "WARN",
              body: "maintenance launch release refused",
              attributes: { error: String(error) },
            });
          } catch {
            /* Logging cannot fail the settlement. */
          }
        });
      const kill = (signal: NodeJS.Signals = "SIGTERM") => {
        signalCode = signal;
        worker.kill(signal);
      };
      execution.signal?.addEventListener("abort", () => kill("SIGKILL"), { once: true });
      // An abort accepted while the launch was awaited still stops the worker.
      if (execution.signal?.aborted) kill("SIGKILL");
      return retainExecutionAdmission(
        {
          stdout: report?.stream ?? worker.stdout,
          stderr: worker.stderr,
          exited,
          settled,
          get signalCode() {
            return signalCode;
          },
          get gitPublication() {
            return gitPublication;
          },
          kill,
        },
        credential,
      );
    },
    async runSync(execution) {
      // Synchronous maintenance holds no writer gate of its own.
      await preflight("none");
      if (execution.credentials)
        throw new Error("Credentialed maintenance requires asynchronous execution.");
      if (!isolated()) {
        if (execution.publish === false)
          throw Error("A discarded read requires the qualified worker boundary");
        await admitHost(null);
        stillHostFallback();
        const result = Bun.spawnSync([...execution.argv], {
          cwd: brain,
          env: childEnv(execution.env),
          stdout: "pipe",
          stderr: "pipe",
          timeout: execution.timeoutMs,
        });
        return {
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
          exitCode: result.exitCode ?? 1,
        };
      }
      if (!execution.startupView)
        throw new Error(
          "A synchronous maintenance reader requires its caller's prepared immutable startupView; native preparation must be awaited before runSync.",
        );
      const result = runMaintenanceWorkerSync({
        ...command({ ...execution, gate: "none" } as BrainExecution, execution.startupView),
        timeoutMs: execution.timeoutMs,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    },
  };
}
