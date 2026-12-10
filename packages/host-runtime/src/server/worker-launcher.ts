import { diagnosticInterval } from "@schlessera/brain-ui-sdk/internal";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { maintenanceEnvMasks } from "./maintenance-env-masks.js";
import { registerWorkerRtk } from "./worker-rtk.js";
import {
  createWorkerStatusPipe,
  createWorkerStatusPipeSteps,
  WorkerStatusInterrupted,
} from "./worker-status.js";
import { WORKER_NAMESPACE_SEAL } from "./namespace-qualification.js";
import {
  kernelRealpath,
  privateStateRefusalOf,
  qualifyWorkerNamespaceSteps,
} from "./worker-private-state.js";
import {
  prepareWorkerIdentity,
  workerCleanupUnconfirmed,
  WorkerIdentityCleanupError,
  workerIdentityHelper,
} from "./worker-identity.js";
import { registerIdentityReadRoot } from "./worker-identity-reader.js";
import {
  conformingPrivateSocket,
  createPrivateSocketDirectory,
  verifyPrivateSocketDirectory,
} from "./private-socket-dir.js";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/internal/backend";
import { createWorkerFreezer } from "./worker-freezer.js";
import { readProcStat } from "./proc-identity.js";
import { createWorkerFileObserver, type ObservedWorkerFile } from "./worker-file-observer.js";
import { createWorkerPipes, createWorkerPipesSteps } from "./worker-pipes.js";
import {
  runWorkerStepsAsync,
  runWorkerStepsSync,
  workerStep,
  workerStepSleep,
  workerStepSpawn,
  type WorkerSteps,
} from "./worker-steps.js";
import { DEFAULT_MAINTENANCE_TEMP_BYTES, validWorkerStateBytes } from "./worker-state-limits.js";
import { WORKER_INFERENCE_DIR } from "./inference-relay.js";
import { WORKER_EGRESS_DIR } from "./egress-proxy.js";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/internal/failure-classes";
import {
  resolveScratchMountSteps,
  resolveWorkspacesMount,
  workerProfile,
  WORKER_AREAS,
  WORKER_AREA_ROOT,
  WORKER_DATA_ROOT,
  WORKER_WORKTREE_ROOT,
  WORKER_REFERENCE_ROOT,
  type WorkerArea,
  type WorkerAreaName,
  type WorkerHome,
  type WorkerSandbox,
} from "./worker-sandbox.js";
import { WORKER_EMPTY_HOME, WORKER_XDG_HOME, WORKER_XDG_DIRS } from "./worker-xdg.js";
import {
  limitFailureMessage,
  PRLIMIT_REQUIREMENT,
  prlimitArgs,
  WORKER_LIMITS_ENV,
  workerLimitsPlan,
  type WorkerLimitHit,
  type WorkerLimitReport,
  type WorkerLimitsPlan,
} from "./worker-limits.js";
import { createWorkerCgroup, workerCgroupHostFailed, type WorkerCgroup } from "./worker-cgroup.js";
import { TURN_TEMP_ROOT } from "./worker-turn-temp.js";
import {
  dataTreeMounts,
  resolveWorkerProtection,
  protectedWorkerMounts,
  providerMaskMounts,
  verifyWorkerFolderMountsSteps,
} from "./worker-protection.js";
import { createWorkerStartupView, type WorkerStartupView } from "./worker-startup-view.js";
import {
  consumeNativeMaintenanceMasks,
  transferNativeMaintenanceMasks,
  bindNativeMaintenanceExit,
  bindPreparedWorkerOutputExit,
  type PreparedWorkerOutput,
  type WorkerOutputStorage,
} from "./worker-native-output.js";
import {
  workerFilesystemFilter,
  workerFilesystemFilterRefusal,
} from "./worker-filesystem-filter.js";
import { workerEnvironmentArgs } from "./worker-environment.js";
import { privateHomeMasks, WORKER_BIND_ROLES } from "./worker-private-homes.js";
import {
  PROVIDER_RELAY_KEYS_NAME,
  PROVIDER_RELAY_SOCKET_NAME,
  WORKER_PROVIDER_RELAY_SOCKET,
} from "./provider-relay.js";

/** Concrete first-party worker boundary; not an optional exec wrapper. */
export const WORKER_SCRATCH = "/tmp/brain-worker-scratch";
/**
 * Where a worker's private runtime-state tmpfs is mounted inside its sandbox
 * (#1625). Only that worker's mount namespace holds it.
 */
export const WORKER_STATE = "/tmp/brain-worker-state";
const TMPFS_MAGIC = 0x01021994;
/**
 * Fallback start gate for direct argv consumers and synchronous host probes:
 * reads one server-owned stdin line before becoming the worker command.
 * Closed stdin or any other line ends the worker unstarted. Only the
 * absolute shell and its builtins run here, never a PATH lookup. Reads are
 * byte-sized, so nothing past the gate line is consumed. Live status launches
 * use START_GATE on fd 4 instead, preserving payload stdin. Every
 * separate-identity launch keeps this gate behind its coordinator's
 * --block-fd, which opens on the coordinator's death (#3402): see
 * `identityStartGate`.
 */
const STATE_GATE = [
  "/bin/sh",
  "-c",
  'IFS= read -r go && [ "$go" = go ] || exit 125; exec "$@"',
  "brain-worker-state-gate",
];
/**
 * The start gate of every status-gated live launch (#3392). workerBootstrap's
 * fixed host shell opens the server-held gate FIFO as fd 4 after Bun execve
 * and the inherited-descriptor filter; bubblewrap passes it into the sandbox
 * without `--block-fd`, which would proceed on the writer's EOF. This trusted
 * absolute shell, before any payload process exists, needs one complete `go`
 * line: EOF (a dead server), a partial line or any other line exits 125. It
 * closes fd 4 before the payload exec, so the payload holds no gate
 * descriptor. Only the shell and its builtins run, never a PATH lookup.
 */
const START_GATE = [
  "/bin/sh",
  "-c",
  'IFS= read -r go <&4 && [ "$go" = go ] || exit 125; exec 4<&-; exec "$@"',
  "brain-worker-start-gate",
];
/**
 * The start gate of a direct-spawn maintenance or transport launch (#4301,
 * #5016). Fail-closed like START_GATE: EOF or any other line exits 125, so a
 * server that dies before release never starts the payload (bubblewrap's
 * `--block-fd` would, #3392). It sits before the rlimit prefix, so the
 * payload keeps its limits and prlimit's own diagnostic.
 *
 * The shell starts from bubblewrap's cleared environment (only the `PWD` it
 * sets): the caller's variables are not `--setenv` arguments of this launch
 * but `NAME=VALUE` arguments here, so no loader or shell start-up reads them
 * before release (F34). After release, `env -i` execs the command with
 * exactly those assignments, in bubblewrap's order and with its `PWD` last,
 * byte for byte (F29); they are never sourced or expanded.
 *
 * Arguments: the trusted `env`, the number of assignments, the assignments,
 * then the command, whose first word is always absolute (`workerCommand`
 * refuses any other). Where main's bubblewrap would fail its own `execvp`
 * with ENOENT, the gate prints bubblewrap's diagnostic and exits 1 as it did
 * (F30). Residual difference: any other exec failure of that first program
 * (EACCES, ENOEXEC, ENOTDIR) reports `env`'s diagnostic and 126 or 127
 * instead of bubblewrap's message and 1.
 */
const DIRECT_START_GATE_SCRIPT = [
  "set -f",
  '( IFS= read -r go <&4 && [ "$go" = go ] ) || exit 125',
  "exec 4<&-",
  "env=$1 count=$2; shift 2",
  "seen=0 command=",
  'for argument do if [ "$seen" -lt "$count" ]; then seen=$((seen + 1)); else command=$argument; break; fi; done',
  '[ -e "$command" ] || { printf "bwrap: execvp %s: No such file or directory\\n" "$command" >&2; exit 1; }',
  'exec "$env" -i -- "$@"',
].join("\n");
const DIRECT_START_GATE = ["/bin/sh", "-c", DIRECT_START_GATE_SCRIPT, "brain-worker-start-gate"];
/**
 * A separate-identity payload's own start gate (#3402). The helper protocol
 * gates bubblewrap with `--block-fd` on a pipe whose only writer is the
 * same-UID coordinator, and bubblewrap starts the sandbox on that pipe's
 * end-of-file, so a coordinator that dies before release would start the
 * payload. STATE_GATE in front of every such payload needs one complete `go`
 * line on stdin as well, which only the server writes, and only after the
 * coordinator has confirmed its release. The helper protocol is unchanged: it
 * never constrains the command after `--`.
 */
function identityStartGate(
  argv: string[],
  payload: readonly string[],
  input: Pick<WorkerLaunch, "stateBytes" | "turnTempBytes">,
): void {
  if (!gated(input)) argv.splice(argv.length - payload.length, 0, ...STATE_GATE);
}
/** What the server writes to open the gate. */
const STATE_GATE_OPEN = "go\n";
/** How long a launch waits for bubblewrap to report and mount, like the probe's bound. */
const STATE_SETUP_MS = 5_000;
/** Include the trusted transport wrapper in every start-gate boundary calculation. */
const payloadCommand = (input: WorkerLaunch): readonly string[] =>
  input.egress
    ? [
        process.execPath,
        Bun.resolveSync("./egress-worker-entry", import.meta.dir),
        ...(input.egress.directLoopback ? ["--direct-loopback"] : []),
        ...input.command,
      ]
    : input.command;
export const WORKER_HOST_ROUTE =
  "Use a verified Linux or qualifying WSL2 host with bubblewrap and unprivileged user namespaces.";

export interface WorkerLaunch {
  brainPath: string;
  /**
   * A read-only consumer of the turn's view (#4325): no writable area,
   * workspace or worktree is bound, and every bind that targets the brain or
   * the turn's data tree, including protection pins and indexes, is
   * read-only, whatever the sandbox profile would otherwise make writable.
   */
  readOnlyBrain?: boolean;
  /** Host-owned immutable execution view for snapshot consumers. */
  startupView?: WorkerStartupView;
  /** Async-acquired stage and its owned startup reference, consumed by this launch. */
  preparedOutput?: PreparedWorkerOutput;
  /** Private validated persistent outputs for snapshot consumers. */
  areaOutput?: { source: string; storage?: WorkerOutputStorage };
  /** Server native-write locks held throughout strict output publication. */
  outputLock?: import("@schlessera/brain-ui-sdk/server").KeyedLock;
  /** Mount location only; always a fresh tmpfs, never host-backed writable storage. */
  scratchPath?: string;
  /**
   * The size of the worker's private runtime-state tmpfs at `WORKER_STATE`,
   * in bytes (#1625). A whole number of pages. Absent: no runtime state.
   */
  stateBytes?: number;
  /**
   * Fills the runtime state before the worker's command starts, given a
   * server-side path to the private tmpfs. Only `launchAgentWorker` calls it.
   */
  populateState?: (root: string) => void;
  /** Absolute executable and literal arguments. No shell is inserted. */
  command: readonly string[];
  /** The complete worker environment; nothing is inherited by default. */
  env: Readonly<Record<string, string>>;
  /** Original host HOME when the backend selects another runtime HOME; retained for RTK exclusion. */
  hostHome?: string;
  /**
   * The provider credentials a governed or strict turn worker keeps from
   * `env` (#1666): its own unrelayed inference credentials and the names an
   * operator admits. Every other provider credential is withheld, and the
   * withheld names (never their values) reach the worker as
   * `BRAIN_WITHHELD_KEYS`. Absent: it keeps none. Maintenance, transport and
   * restricted workers ignore it.
   */
  credentialEnv?: readonly string[];
  /**
   * The restricted envelope for untrusted (autonomous) execution (#676): a
   * private network namespace with only loopback, and an explicit read
   * envelope instead of the host root. Absent for interactive and voice turns.
   */
  restricted?: RestrictedEnvelope;
  /** Explicit measured interactive transport; default activation remains gated by #1665. */
  egress?: {
    proxyDir: string;
    /** The worker serves its own loopback relay forwarder (#1665). */ directLoopback?: boolean;
  };
  /**
   * The writable areas resolved by `prepareWorkerSandbox` for this worker
   * (#1626). The same object renders the agent's sandbox note, so the mounts
   * and the note cannot disagree. Absent: only the per-turn scratch is writable.
   */
  sandbox?: WorkerSandbox;
  /**
   * The resource limits this worker runs under (#1660), resolved once by
   * `workerLimitsPlan` so the agent's note and the launch cannot disagree.
   * Absent: the launcher resolves the host's limits itself. No launch runs
   * without them.
   */
  limits?: WorkerLimitsPlan;
  /**
   * The size of the worker's private `/tmp`, its turn temp, in bytes (#1703):
   * a tmpfs of exactly this allowance, holding the scratch path and the XDG
   * directories. A whole number of pages. The server reaches it through a
   * held descriptor (`LaunchedWorker.turnTemp`), so it can promote what the
   * answer links once the worker has exited. Absent: an unsized `/tmp`.
   */
  turnTempBytes?: number;
  /**
   * A maintenance worker (#1648): the server's own work on a brain that
   * agents may write (indexing, application planning, the `brain` CLI, git).
   * The brain is bound read-write, the host stays read-only with its runtime
   * and home directories masked, and nothing but `env` is passed in. Exclusive
   * with `restricted` and `sandbox`.
   */
  maintenance?: MaintenanceEnvelope;
  /** Host Git transport: an empty root, explicit system/runtime mounts, and no brain mount. */
  transport?: {
    mirror: string;
    readPaths: readonly string[];
    writePaths?: readonly string[];
    tempBytes?: number;
    /** False removes the network (#2429). */ network?: boolean;
  };
  /** Trusted maintenance admission attached by the bootstrap before exec. */
  maintenanceReservation?: { id: string; directory: string; statePath?: string };
}

/**
 * Host directories a maintenance worker never sees: runtime state, Unix
 * sockets and every home. Each one becomes an empty private tmpfs; the paths
 * a worker needs from below one are bound back read-only (`readPaths`).
 * `/tmp` is already a fresh tmpfs in every worker, which covers
 * `/tmp/.X11-unix`.
 */
export const HOST_MASKS = ["/run", "/var", "/home", "/root", "/mnt", "/media", "/srv"] as const;
/**
 * Host files covered in every host-view worker (#4259): a container's
 * `/etc/environment` carries the cron runner's environment, its host-only
 * credentials included, for pam_env. A worker's environment is built
 * explicitly and never reads it.
 */
export const HOST_FILE_MASKS = ["/etc/environment"] as const;

/** The private, empty `$HOME` of a credential-free maintenance worker, on its own `/tmp`. */
export const MAINTENANCE_HOME = "/tmp/brain-maintenance-home";
export const MAINTENANCE_XDG_DIRS = {
  ...WORKER_XDG_DIRS,
  XDG_STATE_HOME: "/tmp/brain-maintenance-state",
} as const;

export interface MaintenanceEnvelope {
  git?: { source: string; target: string; entry: string; binary: string };
  /** The server's named output workspace, separate from all configuration inputs. */
  output?: { source: string; target: string; storage?: WorkerOutputStorage };
  /** Agent profiles make the empty host masks read-only. */
  readOnlyMasks?: boolean;
  /** Mount the brain itself read-only: a consumer that only reads (#4325). */
  readOnlyBrain?: boolean;
  /** One sized /tmp for all maintenance temporary writes; never agent turn temp. */
  tempBytes?: number;
  /** The host network namespace. Otherwise a private one with only loopback. */
  network: boolean;
  /**
   * Whether the command receives credentials. A credential-free worker also
   * gets every `.env*` file at the brain root replaced by an empty read-only
   * file, so Bun cannot load the brain's keys into it.
   */
  credentials: boolean;
  /**
   * A credentialed worker whose provider keys the host relays (#1673): its
   * `.env*` files are masked as a credential-free worker's are, so no relayed
   * key reaches it from the brain either.
   */
  maskEnvFiles?: boolean;
  /**
   * The server's private CLI provider relay directory (#1673), bound at
   * {@link WORKER_PROVIDER_RELAY_DIR}; the launcher names its socket in
   * `BRAIN_PROVIDER_RELAY_SOCKET`. Only a credentialed worker gets one.
   */
  providerRelay?: string;
  /**
   * The cron runner's private module GitHub relay directory (#4259), bound
   * read-only at {@link WORKER_MODULE_GITHUB_DIR}; the launcher names its
   * socket in `BRAIN_MODULE_GITHUB_SOCKET`. It holds no credential, so a
   * credential-free worker may get one.
   */
  githubRelay?: string;
  /**
   * The server's home, made visible again below the home masks. Only a
   * credentialed worker gets it (the interim exposure the decision record
   * names): a read-only bind. Writable tool directories live in bounded /tmp.
   */
  home?: { path: string };
  /** Host files and directories bound back read-only after the masks: the runtime, the entry and its packages. */
  readPaths: readonly string[];
  /** Private host directories or regular files masked in addition to {@link HOST_MASKS}. */
  maskPaths?: readonly string[];
  /** Subset of maskPaths that maintenance covers exactly: it runs as the server, not the separate identity. */
  exactMaskPaths?: readonly string[];
  /** Existing host files bound read-write at their own path, such as a cron job's span sink. */
  writeFiles?: readonly string[];
  /** Host-selected writable storage within an otherwise read-only mirror. */
  writeDirectories?: readonly string[];
  /**
   * The launch runs as the separate worker identity, not as the server
   * (`maintenanceLaunch`). A private home behind a directory that identity
   * cannot search stays out of its reach inside a bind that keeps that
   * directory (#5565); absent, the launch runs as the server.
   */
  separateIdentity?: boolean;
}

export interface RestrictedEnvelope {
  /** Host files and directories mounted read-only at their own paths. Nothing else from the host is. */
  readPaths: readonly string[];
  /** Private host directory holding the server-owned inference relay socket. */
  inferenceDir: string;
}

/**
 * The minimal system view of the restricted envelope: binaries, libraries and
 * the dynamic-linker and name-service files they need. No home, run, var,
 * mount or device directory of the host, and no other `/etc` file.
 */
const SYSTEM_DIRECTORIES = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];
const SYSTEM_ETC = [
  "ld.so.cache",
  "ld.so.conf",
  "ld.so.conf.d",
  "alternatives",
  "passwd",
  "group",
  "nsswitch.conf",
  "hosts",
  "localtime",
  "os-release",
];
/** What a transport worker binds besides the system view: the resolver and the certificate store. */
const TRANSPORT_ETC = ["/etc/resolv.conf", "/etc/ssl/certs"];

/**
 * The host paths workers see whatever their masks (#4206): the system
 * directories and `/etc` entries a restricted or transport worker binds, a
 * transport's resolver and certificates, and `/proc` and `/dev`, which every
 * worker mounts its own of. A transport launch lays no host mask, so a
 * private directory at or under one of these is in its view, and a mask
 * over one would hide what every worker needs to start.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export function workerSystemPaths(): string[] {
  return [
    ...SYSTEM_DIRECTORIES,
    ...SYSTEM_ETC.map((name) => `/etc/${name}`),
    ...TRANSPORT_ETC,
    "/proc",
    "/dev",
  ];
}

/**
 * The restricted envelope hides the brain's `.git` (maintainer ruling 1A on
 * #676). A read-only mount does not stop `connect()` to a socket a host
 * process listens on inside the envelope, and git's own daemons (fsmonitor)
 * put one there. Masking it also hides hooks and config. A directory becomes
 * an empty read-only tmpfs; a gitlink file is covered by a node it cannot open.
 */
function maskedGit(brain: string): string[] {
  const git = join(brain, ".git");
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(git);
  } catch {
    return [];
  }
  if (info.isDirectory()) return ["--tmpfs", git, "--remount-ro", git];
  if (info.isFile()) return ["--ro-bind", "/dev/null", git];
  throw new WorkerHostError("the brain's .git must be a directory or a gitlink file to be masked");
}

function systemMounts(): string[] {
  const argv: string[] = [];
  for (const path of SYSTEM_DIRECTORIES) {
    if (!existsSync(path)) continue;
    const info = lstatSync(path);
    if (info.isSymbolicLink()) argv.push("--symlink", readlinkSync(path), path);
    else if (info.isDirectory()) argv.push("--ro-bind", path, path);
  }
  for (const name of SYSTEM_ETC) {
    const path = `/etc/${name}`;
    if (existsSync(path)) argv.push("--ro-bind", realpathSync(path), path);
  }
  return argv;
}

function restrictedMounts(envelope: RestrictedEnvelope, brain: string): string[] {
  const argv = systemMounts();
  const seen = new Set<string>();
  for (const requested of envelope.readPaths) {
    if (!isAbsolute(requested)) throw new WorkerHostError("restricted read paths must be absolute");
    const path = realpathSync(requested);
    // The read envelope is explicit. The host root, a home or a whole system
    // tree would make it the old read-only host view under another name.
    if (
      path === "/tmp" ||
      path === "/home" ||
      path === "/etc" ||
      path === "/run" ||
      path === "/var" ||
      path === "/proc" ||
      holds(path, brain)
    ) {
      throw new WorkerHostError(
        `restricted read path ${path} is broader than an explicit envelope`,
      );
    }
    if (seen.has(path)) continue;
    seen.add(path);
    argv.push("--ro-bind", path, path);
  }
  const inference = verifyPrivateSocketDirectory(
    envelope.inferenceDir,
    "relay.sock",
    brain,
    Boolean(workerIdentityHelper()),
  );
  if (!inference)
    throw new WorkerHostError(
      "the inference relay requires its private directory and server-owned socket",
    );
  argv.push("--ro-bind", inference, WORKER_INFERENCE_DIR);
  return argv;
}

/**
 * Whether a launch runs as the separate worker identity (#5565): an agent
 * worker does whenever the host configures one, a maintenance worker only
 * when it says so, and a Git transport never. A malformed configuration
 * proves nothing, so the launch is judged as the server's.
 */
function separateWorkerIdentity(input: WorkerLaunch): boolean {
  if (input.transport || (input.maintenance && input.maintenance.separateIdentity !== true))
    return false;
  try {
    return Boolean(workerIdentityHelper());
  } catch {
    return false;
  }
}

/**
 * The separate worker identity's uid, as a real probe of this brain verified
 * it (`verifiedWorkerIdentity`), or nothing: a configured or inferred uid
 * proves nothing about who may pass a directory (#5565).
 */
function verifiedWorkerUid(brain: string): number | undefined {
  try {
    return verifiedWorkerIdentity(brain)?.workerUid;
  } catch {
    return undefined;
  }
}

/** What each of a Git transport's own binds is, by every name it resolves to (#5540). */
function transportBindRoles(envelope: NonNullable<WorkerLaunch["transport"]>): Map<string, string> {
  const roles = new Map<string, string>();
  const name = (paths: readonly string[], role: string) => {
    for (const path of paths)
      for (const resolved of [normalize(path), ...(existsSync(path) ? [realpathSync(path)] : [])])
        if (!roles.has(resolved)) roles.set(resolved, role);
  };
  name([envelope.mirror], WORKER_BIND_ROLES.transportMirror);
  name(envelope.writePaths ?? [], WORKER_BIND_ROLES.transportRemote);
  name(envelope.readPaths, WORKER_BIND_ROLES.transportRead);
  return roles;
}

/** No bind, including a system bind, may expose the brain or an ancestor of it. */
function transportMounts(
  envelope: NonNullable<WorkerLaunch["transport"]>,
  brain: string,
): string[] {
  const argv = systemMounts();
  for (const requested of [...TRANSPORT_ETC, ...envelope.readPaths]) {
    if (existsSync(requested)) argv.push("--ro-bind", realpathSync(requested), requested);
  }
  for (const requested of [envelope.mirror, ...(envelope.writePaths ?? [])]) {
    const real = realpathSync(requested);
    if (!lstatSync(requested).isDirectory() || real !== normalize(requested))
      throw new WorkerHostError("transport storage must be an unlinked directory");
    argv.push("--bind", real, requested);
  }
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] !== "--bind" && argv[index] !== "--ro-bind") continue;
    const source = realpathSync(argv[index + 1]!);
    if (holds(source, brain) || holds(brain, source))
      throw new WorkerHostError("a transport mount must not expose the brain or its ancestors");
    index += 2;
  }
  argv.push(
    "--dir",
    MAINTENANCE_HOME,
    ...Object.values(MAINTENANCE_XDG_DIRS).flatMap((path) => ["--dir", path]),
    "--dir",
    "/dev/shm",
    "--remount-ro",
    "/dev",
    "--remount-ro",
    "/",
  );
  return argv;
}

export class WorkerHostError extends BackendRequestError {
  readonly errorClass = FIRST_PARTY_FAILURE_CLASSES.worker_host_unsupported;
  /** The probe's named requirement alone, for status reporting (#1632). */
  constructor(readonly requirement: string) {
    super(`Agent worker boundary unavailable: ${requirement}. ${WORKER_HOST_ROUTE}`);
    this.name = "WorkerHostError";
  }
}

/** A host resource limit ended the worker (#1660); the message names the limit. */
export class WorkerResourceLimitError extends BackendRequestError {
  readonly errorClass = FIRST_PARTY_FAILURE_CLASSES.worker_resource_limit;
  constructor(readonly hits: WorkerLimitHit[]) {
    super(limitFailureMessage(hits));
    this.name = "WorkerResourceLimitError";
  }
}

/**
 * A worker runs as the server's kernel uid. For uid 0, the host-global files
 * of its fresh procfs (sysctls such as `kernel.core_pattern`, `/proc/acpi`,
 * `dynamic_debug`, the network namespace's entries under `/proc/<pid>/net`)
 * check only the file mode, so a worker without capabilities could still
 * write them (#1629). A root-run server's worker therefore gets the whole
 * procfs read-only. Other workers keep it writable: they reach no host-global
 * file through it, and nested user namespaces (Chromium's sandbox) need
 * `/proc/self/uid_map` (docs/decisions/container-fresh-proc.md).
 */
function rootProcCover(): string[] {
  return process.getuid?.() === 0 || process.geteuid?.() === 0 ? ["--remount-ro", "/proc"] : [];
}

/** The launch's limits, or the host's. A malformed configuration is a named host requirement. */
export function launchLimits(input: Pick<WorkerLaunch, "limits">): WorkerLimitsPlan {
  if (input.limits) return input.limits;
  try {
    return workerLimitsPlan();
  } catch (error) {
    throw new WorkerHostError(
      `${WORKER_LIMITS_ENV} is malformed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The trusted first program inside the worker's namespaces: `prlimit` sets
 * every rlimit, soft and hard, then execs the worker command. It runs inside
 * so that `RLIMIT_NPROC` counts only the worker's own tasks (worker-limits.ts).
 */
function rlimitPrefix(plan: WorkerLimitsPlan): string[] {
  if (!plan.rlimits.length) return [];
  if (!plan.prlimit) throw new WorkerHostError(PRLIMIT_REQUIREMENT);
  return [plan.prlimit, ...prlimitArgs(plan.rlimits), "--"];
}

/** Where a relayed maintenance worker reaches the CLI provider relay (#1673). */
export const WORKER_PROVIDER_RELAY_DIR = "/run/brain-providers";
/** Where a module cron job's worker reaches the host GitHub relay (#4259). */
export const WORKER_MODULE_GITHUB_DIR = "/run/brain-github";
/** The variable naming that relay's socket inside the worker. */
export { MODULE_GITHUB_SOCKET_ENV } from "./worker-environment.js";
/**
 * A private server-owned directory holding one server-owned socket, outside
 * the brain: never a path a worker or the brain could have supplied.
 */
function serverSocketDirectory(
  requested: string,
  socket: string,
  brain: string,
  purpose = "the provider relay",
): string {
  const directory = verifyPrivateSocketDirectory(
    requested,
    socket,
    brain,
    Boolean(workerIdentityHelper()),
  );
  if (directory) return directory;
  throw new WorkerHostError(`${purpose} requires its private server-owned directory and socket`);
}

/**
 * What a maintenance worker's mask over `path` (canonical) actually covers:
 * `path` itself, unless a separate worker identity is configured and an
 * ancestor is one that identity cannot search. Then the highest such ancestor
 * is covered with an empty tmpfs instead, never its real contents: a worker
 * of another user could not pass it anyway. The launcher refuses the launch
 * when that wider cover overlaps the brain or the runtime (#4206 lets the
 * host's Google masks skip such a path only for the separate identity;
 * server-identity maintenance uses an exact mask instead).
 *
 * Throws {@link WorkerHostError} when an ancestor changed or is linked, or an
 * unsearchable ancestor is not server-owned.
 *
 * @internal First-party implementation; no compatibility guarantee.
 */
export function workerMaskCover(path: string): string {
  if (!workerIdentityHelper()) return path;
  const serverUid = process.getuid?.(),
    sharedGid = process.getgid?.();
  let covered = path;
  for (let parent = dirname(path); parent !== "/"; parent = dirname(parent)) {
    const info = lstatSync(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(parent) !== parent) {
      throw new WorkerHostError("a private mask ancestor changed or is linked");
    }
    // The verified helper keeps only the server's primary shared group.
    const searchable = info.gid === sharedGid ? info.mode & 0o010 : info.mode & 0o001;
    if (searchable) continue;
    if (info.uid !== serverUid)
      throw new WorkerHostError("a private mask ancestor is not server-owned");
    covered = parent;
  }
  return covered;
}

/**
 * The mounts of a maintenance worker (#1648), after the read-only host root:
 * the host masks, the runtime bound back below them, the server's home for a
 * credentialed worker, then the brain read-write. A credential-free worker
 * gets the brain's `.env*` files covered, so Bun loads no key into it.
 */
function maintenanceMounts(
  envelope: MaintenanceEnvelope,
  brain: string,
  egressMounts: readonly string[] = [],
): string[] {
  const masks: string[] = [];
  const fileMasks = new Set<string>();
  // Every mask as asked, before nested ones fold into an ancestor.
  const resolved: string[] = [];
  const coverageRoot = (path: string): string => {
    const covered = envelope.exactMaskPaths?.includes(path) ? path : workerMaskCover(path);
    if (
      covered !== path &&
      (holds(covered, brain) ||
        holds(brain, covered) ||
        envelope.readPaths.some((requested) => {
          const runtime = realpathSync(requested);
          return holds(covered, runtime) || holds(runtime, covered);
        }))
    )
      throw new WorkerHostError("a private mask ancestor overlaps the brain or required runtime");
    return covered;
  };
  for (const requested of [...HOST_MASKS, ...HOST_FILE_MASKS, ...(envelope.maskPaths ?? [])]) {
    if (!isAbsolute(requested))
      throw new WorkerHostError("maintenance worker masks must be absolute paths");
    let path: string;
    try {
      path = realpathSync(requested);
    } catch {
      continue;
    }
    const info = statSync(path);
    if (!info.isDirectory() && !info.isFile()) continue;
    // Masking `/` is refused for itself, not as a holder of the brain: a mask
    // over another ancestor of the brain is allowed, as the brain is bound back.
    if (path === "/" || holds(brain, path)) {
      throw new WorkerHostError(
        `a maintenance worker cannot mask ${path}: it is the brain, inside it or the root`,
      );
    }
    // Host /tmp is already absent behind the worker's private tmpfs. A
    // second operational mask would replace its capacity and writable mode.
    if (within(TURN_TEMP_ROOT, path)) continue;
    if (info.isFile()) fileMasks.add(path);
    else resolved.push(path);
    if (masks.some((mask) => within(mask, path))) continue;
    const covered = coverageRoot(path);
    if (info.isFile() && covered === path) continue;
    if (covered !== path) resolved.push(covered);
    if (masks.some((mask) => within(mask, covered))) continue;
    for (let i = masks.length - 1; i >= 0; i--) if (within(covered, masks[i]!)) masks.splice(i, 1);
    masks.push(covered);
  }
  const masked = (path: string) =>
    within(TURN_TEMP_ROOT, path) || masks.some((mask) => within(mask, path));
  const argv = masks.flatMap((mask) => ["--tmpfs", mask]);
  const readOnlyMasks = new Set(masks);
  const bound = new Set<string>();
  const bindBack = (requested: string) => {
    if (!isAbsolute(requested))
      throw new WorkerHostError("maintenance worker read paths must be absolute");
    let real: string;
    try {
      real = realpathSync(requested);
    } catch {
      return;
    }
    for (const path of new Set([real, normalize(requested)])) {
      if (!masked(path) || bound.has(path)) continue;
      bound.add(path);
      // A path reached through a link (a `latest` install alias) gets the
      // file it names bound at the linked path too.
      argv.push("--ro-bind", real, path);
    }
  };
  for (const path of envelope.readPaths) bindBack(path);
  if (envelope.providerRelay) {
    if (!envelope.credentials)
      throw new WorkerHostError(
        "only a credentialed maintenance worker reaches the provider relay",
      );
    argv.push(
      "--ro-bind",
      serverSocketDirectory(envelope.providerRelay, "relay.sock", brain),
      WORKER_PROVIDER_RELAY_DIR,
    );
  }
  if (envelope.githubRelay)
    argv.push(
      "--ro-bind",
      serverSocketDirectory(envelope.githubRelay, "github.sock", brain, "the module GitHub relay"),
      WORKER_MODULE_GITHUB_DIR,
    );
  // The resolver configuration, when it links into a masked directory (a
  // systemd-resolved `resolv.conf` under `/run`), stays readable for a
  // networked command. Only that one regular file: any other link from
  // `/etc` into a mask could re-expose a socket or a secret.
  if (envelope.network) {
    try {
      if (lstatSync("/etc/resolv.conf").isSymbolicLink() && statSync("/etc/resolv.conf").isFile())
        bindBack("/etc/resolv.conf");
    } catch {
      /* No resolver configuration: nothing to bind. */
    }
  }
  if (envelope.home) {
    if (!envelope.credentials)
      throw new WorkerHostError("only a credentialed maintenance worker sees the server's home");
    const home = realpathSync(envelope.home.path);
    // `/` is refused for itself: a home that holds the brain is ordinary, but
    // one at `/` would bind the whole host back over the masks.
    if (home === "/" || holds(brain, home))
      throw new WorkerHostError("the server's home must be a directory outside the brain");
    argv.push("--ro-bind", home, home);
    // A mask inside the home (the UI database's directory below it) is laid
    // again over the home just bound back.
    for (const mask of resolved)
      if (mask !== home && within(home, mask)) {
        argv.push("--tmpfs", mask);
        readOnlyMasks.add(mask);
      }
  }
  argv.push(envelope.readOnlyBrain ? "--ro-bind" : "--bind", brain, brain);
  if (!envelope.credentials) argv.push("--dir", MAINTENANCE_HOME);
  if (!envelope.credentials || envelope.maskEnvFiles)
    argv.push(...maintenanceEnvMasks(brain, brain));
  for (const requested of envelope.writeFiles ?? []) {
    const real = realpathSync(requested);
    if (!lstatSync(real).isFile() || holds(brain, real))
      throw new WorkerHostError(
        "a maintenance worker's writable file must be a regular file outside the brain",
      );
    argv.push("--bind", real, real);
  }
  for (const requested of envelope.writeDirectories ?? []) {
    const info = lstatSync(requested);
    const real = realpathSync(requested);
    if (!info.isDirectory() || info.isSymbolicLink() || holds(brain, real) || holds(real, brain)) {
      throw new WorkerHostError(
        "a maintenance worker's writable storage must be an unlinked directory outside the brain",
      );
    }
    argv.push("--bind", real, real);
  }
  // Required private regular files (including native loop backing) need a
  // file mount, not tmpfs. Apply after every permitted bind-back so neither
  // HOME nor a runtime directory can restore their original bytes.
  for (const file of fileMasks) argv.push("--ro-bind", "/dev/null", file);
  argv.push(...egressMounts);
  if (envelope.readOnlyMasks || envelope.tempBytes !== undefined) {
    for (const mask of readOnlyMasks) argv.push("--remount-ro", mask);
  }
  if (envelope.tempBytes !== undefined) {
    argv.push(
      ...Object.values(MAINTENANCE_XDG_DIRS).flatMap((path) => ["--dir", path]),
      "--dir",
      "/dev/shm",
      "--remount-ro",
      "/dev",
    );
  }
  return argv;
}

/** The only argv builder used by both live workers and the actual host probe. */
export function workerCommand(
  input: WorkerLaunch,
  /**
   * Given, the launch's variables are written here as `NAME=VALUE`, with
   * bubblewrap's own `PWD` last, instead of as `--setenv` arguments: a direct
   * start gate restores them after release (#5016 F34).
   */
  environment?: string[],
  /** Mount the namespace seal: only a launch that is qualified gets it (#4973 r4 F51). */
  seal = false,
): string[] {
  if (
    input.startupView &&
    input.sandbox?.profile === "governed" &&
    !input.restricted &&
    !input.maintenance
  ) {
    throw new WorkerHostError(
      "governed workers require their shared live brain; an immutable startupView cannot be mounted over that writable root",
    );
  }
  if (process.platform !== "linux") throw new WorkerHostError("Linux namespaces are required");
  const bwrap = Bun.which("bwrap");
  if (!bwrap) throw new WorkerHostError("bubblewrap is missing");
  if (!isAbsolute(input.brainPath) || !input.command[0] || !isAbsolute(input.command[0])) {
    throw new WorkerHostError("an absolute brain path and worker executable are required");
  }
  // The kernel's resolution, as qualification and the host boundary use (#4973 r4 F43).
  const brain = kernelRealpath(input.brainPath);
  const scratch = input.scratchPath ? realpathSync(normalize(input.scratchPath)) : WORKER_SCRATCH;
  if (!isAbsolute(scratch) || holds(brain, scratch) || holds(scratch, brain) || brain === "/tmp") {
    throw new WorkerHostError(
      "scratch must be a separate location outside the authoritative brain and its ancestors",
    );
  }
  if (input.turnTempBytes !== undefined) {
    validWorkerStateBytes(input.turnTempBytes, "the worker's turn-temp allowance");
    // Scratch lives in the sized /tmp; anywhere else would be a tmpfs of its own, unsized.
    if (!within(TURN_TEMP_ROOT, scratch) || scratch === TURN_TEMP_ROOT) {
      throw new WorkerHostError("scratch must be inside the worker's size-limited /tmp");
    }
  }
  if (input.stateBytes !== undefined) {
    validWorkerStateBytes(input.stateBytes, "the worker's runtime-state allowance");
    if (
      isWithin(WORKER_STATE, brain) ||
      isWithin(WORKER_STATE, scratch) ||
      isWithin(scratch, WORKER_STATE)
    ) {
      throw new WorkerHostError(
        "runtime state must be a separate location outside the brain and scratch",
      );
    }
  }
  const maintenance = input.maintenance;
  let preparedMaintenanceMasks: string[] | undefined;
  try {
    preparedMaintenanceMasks = consumeNativeMaintenanceMasks(input);
  } catch {
    throw new WorkerHostError(
      "native maintenance requires fresh masks from its retained attested stage",
    );
  }
  const transport = input.transport;
  if (
    input.egress &&
    (maintenance ||
      transport ||
      input.restricted ||
      !input.sandbox?.profile ||
      input.sandbox.profile === "restricted")
  ) {
    throw new WorkerHostError(
      "egress transport belongs only to a governed or strict interactive worker",
    );
  }
  let egressMounts: string[] = [];
  // The CLI provider relay (#1673) lives beside the proxy, linked by the server,
  // with the names of the operator-listed keys it holds.
  let providerRelay = false;
  let relayedKeyNames: string[] = [];
  if (input.egress) {
    const separateIdentity = Boolean(workerIdentityHelper());
    const serverUid = process.getuid?.();
    const directory = verifyPrivateSocketDirectory(
      input.egress.proxyDir,
      "proxy.sock",
      brain,
      separateIdentity,
    );
    if (!directory)
      throw new WorkerHostError(
        "egress transport requires its private server-owned proxy directory and socket",
      );
    egressMounts = ["--ro-bind", directory, WORKER_EGRESS_DIR];
    // A non-conforming provider-relay socket withholds the relay; it does not refuse the launch.
    try {
      providerRelay = conformingPrivateSocket(
        lstatSync(join(directory, PROVIDER_RELAY_SOCKET_NAME)),
        separateIdentity,
      );
    } catch {
      /* No relay: the CLI's providers stay withheld. */
    }
    if (providerRelay) {
      try {
        const keysPath = join(directory, PROVIDER_RELAY_KEYS_NAME),
          keysInfo = lstatSync(keysPath);
        if (
          keysInfo.isFile() &&
          keysInfo.uid === serverUid &&
          (keysInfo.mode & 0o022) === 0 &&
          keysInfo.size <= 64 * 1024
        ) {
          relayedKeyNames = readFileSync(keysPath, "utf8")
            .split("\n")
            .filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name));
        }
      } catch {
        /* No listed custom keys. */
      }
    }
  }
  if (
    transport &&
    (input.startupView ||
      maintenance ||
      input.restricted ||
      input.sandbox ||
      input.stateBytes !== undefined ||
      input.turnTempBytes !== undefined)
  ) {
    throw new WorkerHostError("a transport worker has no brain execution envelope or agent state");
  }
  if (
    maintenance &&
    (input.restricted ||
      input.sandbox ||
      input.stateBytes !== undefined ||
      input.turnTempBytes !== undefined)
  ) {
    throw new WorkerHostError(
      "a maintenance worker has no restricted envelope, writable areas, agent runtime state or turn temp",
    );
  }
  const tempBytes = maintenance
    ? (maintenance.tempBytes ?? DEFAULT_MAINTENANCE_TEMP_BYTES)
    : transport
      ? (transport.tempBytes ?? DEFAULT_MAINTENANCE_TEMP_BYTES)
      : input.turnTempBytes;
  if (maintenance || transport) {
    validWorkerStateBytes(
      tempBytes,
      "maintenance temporary-write allowance",
      DEFAULT_MAINTENANCE_TEMP_BYTES,
    );
    if (!within(TURN_TEMP_ROOT, scratch) || scratch === TURN_TEMP_ROOT)
      throw new WorkerHostError("maintenance scratch must be inside its size-limited /tmp");
  }
  const sized = tempBytes !== undefined;
  const requestedDataTree = !maintenance && !transport ? input.sandbox?.dataTree : undefined;
  // Both mask owners apply at the new read alias, even for a direct caller
  // whose copied-tree descriptor omits the provider mask list.
  const dataTree =
    requestedDataTree && input.sandbox?.providerMasks
      ? {
          ...requestedDataTree,
          masked: [
            ...new Set([
              ...(requestedDataTree.masked ?? []),
              ...input.sandbox.providerMasks.folders,
            ]),
          ],
        }
      : requestedDataTree;
  if (
    input.sandbox?.dataTree &&
    (maintenance || transport || workerProfile(input.sandbox) === "governed" || !input.startupView)
  )
    throw new WorkerHostError(
      "a turn data tree belongs only to a worker on an immutable startup view",
    );
  let workspaceSource: string | undefined;
  if (
    dataTree &&
    input.startupView &&
    input.sandbox?.areas.some(
      (area) => area.name === "workspaces" && !area.mount.writable && area.mount.readOnlyPath,
    )
  ) {
    const sealed = resolveWorkspacesMount(input.startupView.root);
    if (
      sealed.writable ||
      !sealed.readOnlyPath ||
      sealed.readOnlyPath !== join(input.startupView.root, "workspaces")
    )
      throw new WorkerHostError(
        "The immutable workspace source is absent or unqualified; retry admission with a refreshed checkpoint.",
      );
    workspaceSource = sealed.readOnlyPath;
  }
  const emptyHome = !input.restricted && input.env.HOME === WORKER_EMPTY_HOME;
  const reservedRuntimePaths = [
    "/proc",
    "/dev",
    scratch,
    WORKER_STATE,
    ...(emptyHome ? [WORKER_EMPTY_HOME] : []),
    WORKER_AREA_ROOT,
    WORKER_DATA_ROOT,
    WORKER_WORKTREE_ROOT,
    WORKER_REFERENCE_ROOT,
    WORKER_XDG_HOME,
    WORKER_INFERENCE_DIR,
    WORKER_EGRESS_DIR,
    WORKER_PROVIDER_RELAY_DIR,
    WORKER_MODULE_GITHUB_DIR,
    MAINTENANCE_HOME,
    ...Object.values(MAINTENANCE_XDG_DIRS),
    "/tmp/brain-maintenance-output",
    ...(maintenance?.output ? [maintenance.output.target] : []),
    ...(transport ? [transport.mirror, ...(transport.writePaths ?? [])] : []),
  ];
  const runtimeEntries = input.command.filter(
    (path, index) =>
      isAbsolute(path) &&
      existsSync(path) &&
      (index === 0 ||
        !reservedRuntimePaths.some(
          (reserved) =>
            holds(reserved, runtimeCanonicalName(path)) ||
            holds(runtimeCanonicalName(path), reserved),
        )),
  );
  const runtimePaths = input.restricted?.readPaths ??
    transport?.readPaths ??
    maintenance?.readPaths ??
    input.sandbox?.readPaths ?? [...restrictedReadPaths(runtimeEntries), ...runtimeEntries];
  // Validate names before stat/mount planning too: a missing executable under
  // a reserved mount needs an actionable refusal, never a later exit 127.
  for (const path of [
    ...runtimePaths,
    ...(isAbsolute(input.command[0] ?? "") ? [input.command[0]!] : []),
  ]) {
    validateRuntimePlacement(path, reservedRuntimePaths);
  }
  const writable = sandboxMounts(
    input,
    brain,
    scratch,
    input.stateBytes !== undefined ? WORKER_STATE : undefined,
  );
  // A strict writer has a second alias for every staged writable area. Repeat
  // folder masks there too, including a mask that covers the whole area.
  const stagedProviderMaskRoots =
    input.areaOutput && input.sandbox && workerProfile(input.sandbox) === "strict"
      ? [
          ...new Set(
            input.sandbox.areas
              .filter((area) => area.mount.writable)
              .flatMap((area) => {
                const target = `${WORKER_AREA_ROOT}/${area.name}`;
                return (input.sandbox?.providerMasks?.folders ?? []).flatMap((folder) =>
                  isWithin(folder, area.rel)
                    ? [target]
                    : isWithin(area.rel, folder)
                      ? [join(target, folder.slice(area.rel.length + 1))]
                      : [],
                );
              }),
          ),
        ].filter(
          (path, _at, roots) => !roots.some((other) => other !== path && isWithin(other, path)),
        )
      : [];
  const runtimeViewMounts = [
    ...(input.restricted ? restrictedMounts(input.restricted, brain) : []),
    ...(transport
      ? transportMounts(transport, brain)
      : maintenance
        ? maintenanceMounts(maintenance, brain)
        : input.sandbox?.profile
          ? maintenanceMounts(
              {
                network: true,
                credentials: false,
                readOnlyMasks: true,
                ...(input.readOnlyBrain ? { readOnlyBrain: true } : {}),
                readPaths: [...runtimePaths, ...(input.egress ? egressWorkerReadPaths() : [])],
                maskPaths: input.sandbox.maskPaths,
              },
              brain,
              egressMounts,
            )
          : ["--ro-bind", brain, brain]),
  ];
  const argv = [
    bwrap,
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    // Explicit maintainer approval on #1708: maintenance commands cannot
    // create nested user namespaces; startup asserts that enforcement.
    ...(maintenance || transport ? ["--disable-userns", "--assert-userns-disabled"] : []),
    ...(input.restricted ||
    input.egress ||
    (maintenance && !maintenance.network) ||
    transport?.network === false
      ? ["--unshare-net"]
      : []),
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    // The restricted envelope starts from an empty root; others see the host read-only.
    ...(input.restricted || transport ? [] : ["--ro-bind", "/", "/"]),
    // Turn temp: a private tmpfs of exactly the allowance (#1703). Nothing on
    // the host backs it, and no other worker's namespace can see it.
    "--proc",
    "/proc",
    ...rootProcCover(),
    "--dev",
    "/dev",
    ...(sized
      ? ["--size", String(tempBytes), "--tmpfs", TURN_TEMP_ROOT]
      : ["--tmpfs", TURN_TEMP_ROOT]),
    ...runtimeViewMounts,
    // Preserve existing masked-file overlays by never rebinding an already
    // restored runtime. Add only missing temporary paths and explicit aliases.
    ...temporaryRuntimeMounts(runtimePaths, runtimeViewMounts, Boolean(input.restricted)),
    ...runtimeMaskOverlays(runtimePaths, maintenance?.maskPaths ?? input.sandbox?.maskPaths ?? []),
    // Strict restores the old read-only brain after the common masks/runtime view.
    ...(input.startupView
      ? ["--ro-bind", input.startupView.root, brain]
      : !maintenance && input.sandbox?.profile === "strict"
        ? ["--ro-bind", brain, brain]
        : []),
    ...(input.restricted ? maskedGit(brain) : []),
    ...(maintenance?.output
      ? ["--bind", maintenance.output.source, maintenance.output.target]
      : []),
    ...(input.startupView && maintenance && (!maintenance.credentials || maintenance.maskEnvFiles)
      ? maintenanceEnvMasks(
          input.startupView.root,
          brain,
          maintenance.output ? [{ from: brain, to: maintenance.output.target }] : [],
        )
      : []),
    ...(maintenance?.output && (!maintenance.credentials || maintenance.maskEnvFiles)
      ? (preparedMaintenanceMasks ??
        maintenanceEnvMasks(maintenance.output.source, brain, [
          { from: brain, to: maintenance.output.target },
        ]))
      : []),
    ...(maintenance?.git
      ? [
          "--ro-bind",
          maintenance.git.source,
          maintenance.git.target,
          "--ro-bind",
          maintenance.git.entry,
          maintenance.git.entry,
          "--ro-bind",
          maintenance.git.binary,
          maintenance.git.binary,
          "--bind",
          join(maintenance.output!.source, ".git"),
          `${maintenance.output!.target}/.git`,
          "--ro-bind",
          join(maintenance.git.source, "empty-config"),
          `${maintenance.output!.target}/.git/config`,
          ...["hooks", "info", "modules"].flatMap((name) => {
            const source = join(input.startupView!.root, ".git", name);
            const target = `${maintenance.output!.target}/.git/${name}`;
            return existsSync(source)
              ? ["--ro-bind", source, target]
              : ["--tmpfs", target, "--remount-ro", target];
          }),
        ]
      : []),
    ...(sized ? ["--dir", scratch] : ["--tmpfs", scratch]),
    ...(input.readOnlyBrain ? [] : writable.binds),
    ...writable.readOnlyBinds,
    // Workspace ancestor pins stay read-only; quarantine child masks come last.
    ...(input.sandbox?.profile === "governed" && input.sandbox.protection
      ? protectedWorkerMounts(
          brain,
          input.sandbox.protection,
          input.sandbox.retainedFolders,
          writable.workspaceReadOnly ? ["workspaces"] : [],
        )
      : []),
    // Strict already mounts startup code read-only. Restore no live ancestors:
    // only overlay failed checkout masks after its writable workspace bind.
    ...(input.sandbox?.profile === "strict" && input.sandbox.protection
      ? protectedWorkerMounts(WORKER_AREA_ROOT, {
          paths: input.sandbox.protection.paths.filter(
            (path) => path.mode === "mask_directory" && path.rel.startsWith("workspaces/"),
          ),
          ancestors: [],
        })
      : []),
    ...(input.sandbox?.providerMasks && !maintenance && !transport
      ? providerMaskMounts(brain, input.startupView?.root ?? brain, input.sandbox.providerMasks)
      : []),
    ...stagedProviderMaskRoots.flatMap((path) => ["--tmpfs", path, "--remount-ro", path]),
    // The turn's data tree: brain tools read documents and the index there,
    // configuration from the frozen view above (#2848).
    ...(dataTree ? dataTreeMounts(brain, WORKER_DATA_ROOT, dataTree, workspaceSource) : []),
    "--clearenv",
  ];
  // Last: neither a complete view nor a protected-path bind may restore a
  // secret over an earlier mask. The masks are about reads, not writes.
  if (!maintenance) {
    const clear = argv.pop();
    const copies =
      input.areaOutput && input.sandbox && workerProfile(input.sandbox) === "strict"
        ? input.sandbox.areas
            .filter((area) => area.mount.writable)
            .map((area) => ({
              from: join(brain, area.rel),
              to: `${WORKER_AREA_ROOT}/${area.name}`,
            }))
        : [];
    if (workspaceSource)
      copies.push({ from: join(brain, "workspaces"), to: join(WORKER_DATA_ROOT, "workspaces") });
    // An agent worker's host view covers the host files too (#4259); a restricted or transport root has none of them.
    const hostFiles =
      input.restricted || transport
        ? []
        : HOST_FILE_MASKS.flatMap((path) => {
            try {
              return statSync(path).isFile() ? ["--ro-bind", "/dev/null", path] : [];
            } catch {
              return [];
            }
          });
    const envMasks = maintenanceEnvMasks(input.startupView?.root ?? brain, brain, copies);
    const hidden = [
      ...stagedProviderMaskRoots,
      ...(input.sandbox?.providerMasks?.folders ?? []).map((rel) => join(brain, rel)),
      ...(dataTree?.masked ?? []).map((rel) => join(WORKER_DATA_ROOT, rel)),
    ];
    // A provider mask already hides the target. Do not create a secret-mask
    // mountpoint inside its empty read-only tree; every other alias is masked.
    for (let at = 0; at < envMasks.length;) {
      const directory = envMasks[at] === "--tmpfs",
        count = directory ? 4 : 3;
      const target = envMasks[at + (directory ? 1 : 2)]!;
      if (!hidden.some((root) => isWithin(root, target)))
        argv.push(...envMasks.slice(at, at + count));
      at += count;
    }
    argv.push(...hostFiles, clear!);
  }
  // A read-only consumer (#4325): whatever the mounts above made writable
  // inside the brain or the turn's data tree (governed ancestor and
  // retained-folder pins, writable indexes, any later helper) is read-only.
  // This one pass over the finished mount section is the invariant.
  if (input.readOnlyBrain) {
    for (let at = 0; at < argv.length - 2; at++) {
      if (argv[at] !== "--bind") continue;
      const target = argv[at + 2]!;
      if (
        target === brain ||
        isWithin(brain, target) ||
        target === WORKER_DATA_ROOT ||
        isWithin(WORKER_DATA_ROOT, target)
      )
        argv[at] = "--ro-bind";
      at += 2;
    }
  }

  // A private tmpfs of exactly the allowance. Nothing on the host backs it,
  // and no other worker's namespace can see it (#1625). It lands on top of
  // the turn-temp /tmp and is not part of it.
  if (input.stateBytes !== undefined)
    argv.push("--size", String(input.stateBytes), "--tmpfs", WORKER_STATE);
  // HOME writes must fail with EROFS without consuming transcript/state space (#2984).
  if (emptyHome) argv.push("--tmpfs", WORKER_EMPTY_HOME, "--remount-ro", WORKER_EMPTY_HOME);
  // No bind of the finished plan may show a private home any host in this
  // process named (#5540, #5565), whatever envelope, backend or registry
  // asked for it: a bind that is one, or reaches one now behind a symbolic
  // link, at its place or where it now resolves, refuses the launch, whatever
  // path a caller canonicalized (#5580), as does one that holds one where the
  // server cannot look at the bind's source or the home (#5589); one that
  // holds one gets the home's mask after every other mount, unless the table
  // already hides it there, except in a Git transport, where it refuses: a
  // mask never changes what the transport does.
  const separateIdentity = separateWorkerIdentity(input);
  const workerUid = separateIdentity ? verifiedWorkerUid(brain) : undefined;
  argv.push(
    ...privateHomeMasks(brain, argv, {
      separateIdentity,
      ...(workerUid === undefined ? {} : { workerUid }),
      ...(transport ? { transport: true, roles: transportBindRoles(transport) } : {}),
    }),
  );
  // The last mount option: once it is read-only in the sandbox's table,
  // bubblewrap has built every bind, mask and HOME of this launch (#4301).
  if (seal) argv.push("--tmpfs", WORKER_NAMESPACE_SEAL, "--remount-ro", WORKER_NAMESPACE_SEAL);
  // A governed or strict turn worker holds no provider credential its own
  // inference does not need (#1666); the CLI's providers name what is missing.
  const setenv = [
    ...workerEnvironmentArgs({
      env: input.env,
      ...(input.credentialEnv ? { credentialEnv: input.credentialEnv } : {}),
      turnProfile:
        !maintenance &&
        !transport &&
        !input.restricted &&
        (input.sandbox?.profile === "governed" || input.sandbox?.profile === "strict"),
      transport: Boolean(transport),
      relayedKeyNames,
      ...(providerRelay
        ? { providerRelaySocket: WORKER_PROVIDER_RELAY_SOCKET }
        : maintenance?.providerRelay
          ? { providerRelaySocket: `${WORKER_PROVIDER_RELAY_DIR}/relay.sock` }
          : {}),
      ...(dataTree ? { dataTree: { root: WORKER_DATA_ROOT, configRoot: brain } } : {}),
      ...(maintenance?.githubRelay
        ? { githubSocket: `${WORKER_MODULE_GITHUB_DIR}/github.sock` }
        : {}),
    }),
    ...writable.env,
    "--setenv",
    "BRAIN_WORKER_SCRATCH",
    scratch,
  ];
  const chdir = transport ? transport.mirror : brain;
  if (environment) {
    for (let at = 0; at < setenv.length; at += 3) {
      if (setenv[at] !== "--setenv")
        throw new WorkerHostError("the worker environment is not a list of --setenv arguments");
      // The one boundary for a variable's name: empty or holding "=", it has
      // no NAME=VALUE form (main's bubblewrap refused it too) (#5016 r3 F56).
      const name = setenv[at + 1]!;
      if (!name || name.includes("="))
        throw new WorkerHostError(
          `the worker environment names an invalid variable ${JSON.stringify(name)}: empty or containing "="`,
        );
      environment.push(`${name}=${setenv[at + 2]}`);
    }
    // bubblewrap sets PWD to its --chdir after every --setenv.
    environment.push(`PWD=${chdir}`);
  } else argv.push(...setenv);
  argv.push(
    "--chdir",
    chdir,
    "--",
    ...rlimitPrefix(launchLimits(input)),
    ...(gated(input) ? [...STATE_GATE] : []),
    ...payloadCommand(input),
  );
  const outputStorage = input.areaOutput?.storage ?? maintenance?.output?.storage;
  if (outputStorage) {
    const storage = outputStorage;
    const nsenter = Bun.which("nsenter");
    if (!nsenter)
      throw new WorkerHostError("util-linux nsenter is required for bounded output staging");
    // Resolve these sources inside the trusted keeper's mount namespace. The
    // worker receives no server descriptor and still gets its own fresh namespaces.
    for (let i = 0; i < argv.length - 2; i++) {
      if (["--bind", "--ro-bind"].includes(argv[i]!) && isWithin(storage.root, argv[i + 1]!)) {
        argv[i + 1] =
          argv[i + 1] === storage.root
            ? storage.mount
            : `${storage.mount}/${argv[i + 1]!.slice(storage.root.length + 1)}`;
      }
    }
    return filtered([
      nsenter,
      "--user",
      "--mount",
      "--preserve-credentials",
      "--target",
      String(storage.namespacePid),
      "--",
      ...argv,
    ]);
  }
  return filtered(argv);

  function filtered(command: string[]): string[] {
    if (input.transport) return command;
    try {
      return workerFilesystemFilter(brain, command);
    } catch (error) {
      throw new WorkerHostError(error instanceof Error ? error.message : String(error));
    }
  }
}

/** Whether `path` is `dir` or lies below it. */
export const within = (dir: string, path: string) => isWithin(dir, path);
/**
 * {@link within} in the deny direction (#3422): a `dir` of `/` holds every
 * absolute path, so a refusal of "the brain or its ancestors" refuses `/`
 * without a check of its own.
 */
export const holds = (dir: string, path: string) =>
  isWithin(dir, path, { trailingSeparator: "boundary" });

/** Resolve aliases even when the final installed entry is not present yet. */
function runtimeCanonicalName(requested: string): string {
  let parent = normalize(requested);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(parent), ...tail);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const next = dirname(parent);
      if (next === parent) throw error;
      tail.unshift(parent.slice(next === "/" ? 1 : next.length + 1));
      parent = next;
    }
  }
}
function validateRuntimePlacement(requested: string, reserved: readonly string[]): void {
  if (!isAbsolute(requested)) throw new WorkerHostError("owned runtime paths must be absolute");
  for (const path of new Set([normalize(requested), runtimeCanonicalName(requested)])) {
    const conflict = reserved.find(
      (privatePath) => holds(path, privatePath) || holds(privatePath, path),
    );
    if (conflict)
      throw new WorkerHostError(
        `owned runtime path ${requested} (${path}) collides with reserved private worker path ${conflict}; install the runtime in a separate noncolliding directory`,
      );
  }
}
function temporaryRuntimeMounts(
  paths: readonly string[],
  existing: readonly string[],
  explicitAliases: boolean,
): string[] {
  const bindings = new Map<string, string>();
  const restored: Array<{ source: string; target: string }> = [];
  const aliases: Array<{ source: string; target: string }> = [];
  for (let index = 0; index < existing.length - 2; index++) {
    const option = existing[index]!;
    if (!["--bind", "--ro-bind", "--symlink"].includes(option)) continue;
    const source = existing[index + 1]!,
      target = existing[index + 2]!;
    if (option === "--symlink")
      aliases.push({ source: isAbsolute(source) ? source : join(dirname(target), source), target });
    else restored.push({ source, target });
    index += 2;
  }
  const supplied = (requested: string, real: string): boolean => {
    let path = requested;
    // Follow only aliases installed in this view, not arbitrary host aliases.
    for (let depth = 0; depth <= aliases.length; depth++) {
      const alias = aliases.find(({ target }) => within(target, path));
      if (!alias) break;
      path = alias.source + path.slice(alias.target.length);
      if (depth === aliases.length) return false;
    }
    return restored.some(({ source, target }) => {
      if (!within(target, path)) return false;
      try {
        return realpathSync(source + path.slice(target.length)) === real;
      } catch {
        return false;
      }
    });
  };
  for (const requested of paths) {
    let real: string;
    try {
      real = realpathSync(requested);
    } catch {
      continue;
    }
    for (const path of new Set([real, normalize(requested)])) {
      if (
        (within(TURN_TEMP_ROOT, path) || (explicitAliases && path !== real)) &&
        !supplied(path, real)
      ) {
        bindings.set(path, real);
        restored.push({ source: real, target: path });
      }
    }
  }
  return [...bindings].flatMap(([path, real]) => ["--ro-bind", real, path]);
}
/** A narrow runtime bind cannot restore an operational secret beneath it. */
function runtimeMaskOverlays(paths: readonly string[], masks: readonly string[]): string[] {
  const overlays = new Map<string, boolean>();
  for (const requested of paths) {
    let real: string;
    try {
      real = realpathSync(requested);
    } catch {
      continue;
    }
    for (const mask of masks) {
      let privatePath: string, directory: boolean;
      try {
        privatePath = realpathSync(mask);
        directory = statSync(privatePath).isDirectory();
      } catch {
        continue;
      }
      // Parent masks intentionally permit only the explicit runtime below
      // them. Private descendants and individual files must remain hidden.
      if (!within(real, privatePath) || (directory && real === privatePath)) continue;
      for (const root of new Set([real, normalize(requested)]))
        overlays.set(root + privatePath.slice(real.length), directory);
    }
  }
  // Overlay children first so an empty read-only parent never requires a
  // later mountpoint to be created inside it.
  return [...overlays]
    .sort(([a], [b]) => b.split("/").length - a.split("/").length)
    .flatMap(([path, directory]) =>
      directory ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path],
    );
}

/**
 * Whether the worker's command waits behind the start gate: it does whenever
 * the server must reach a private tmpfs before any worker code runs.
 */
const gated = (input: Pick<WorkerLaunch, "stateBytes" | "turnTempBytes">) =>
  input.stateBytes !== undefined || input.turnTempBytes !== undefined;

/**
 * The bubblewrap arguments for a resolved sandbox, re-checked against this
 * launch: the brain, envelope and writable directory identities must match.
 * The backend chooses runtime HOME separately; the deprecated planning
 * `home` input does not select or validate it.
 */
function sandboxMounts(
  input: WorkerLaunch,
  brain: string,
  scratch: string,
  state: string | undefined,
) {
  const out = {
    binds: [] as string[],
    readOnlyBinds: [] as string[],
    env: [] as string[],
    workspaceReadOnly: false,
  };
  const sandbox = input.sandbox;
  if (!sandbox) return out;
  if (sandbox.brain !== brain || sandbox.restricted !== Boolean(input.restricted)) {
    throw new WorkerHostError("the worker sandbox was resolved for another brain or envelope");
  }
  if (sandbox.restricted && (sandbox.areas.length || sandbox.home)) {
    throw new WorkerHostError("a restricted worker has no writable areas or home");
  }
  // Direct callers must receive the same sealing as resolver-produced plans.
  const areas =
    sandbox.profile === "governed" && !sandbox.areas.some((area) => area.name === "workspaces")
      ? [
          ...sandbox.areas,
          {
            name: "workspaces" as const,
            rel: WORKER_AREAS.workspaces,
            mount: resolveWorkspacesMount(brain),
          },
        ]
      : sandbox.areas;
  for (const { name, rel, mount } of areas) {
    // The note names each area by `rel`; it must be the area's own path.
    if (rel !== WORKER_AREAS[name])
      throw new WorkerHostError(`the ${name} area is not at ${WORKER_AREAS[name]}/`);
    if (!mount.writable) {
      if (name === "workspaces" && sandbox.profile === "governed") {
        const qualified = resolveWorkspacesMount(brain);
        if (mount.missing) {
          // Absence needs no overlay. Creation remains ordinary journaled content.
          if (qualified.writable || !qualified.missing)
            throw new WorkerHostError("workspaces/ appeared before launch; retry admission");
        } else {
          if (
            !mount.readOnlyPath ||
            qualified.writable ||
            qualified.readOnlyPath !== mount.readOnlyPath
          )
            throw new WorkerHostError(
              "the read-only workspaces area could not be qualified at launch",
            );
          out.readOnlyBinds.push("--ro-bind", mount.readOnlyPath, join(brain, rel));
          out.workspaceReadOnly = true;
        }
      }
      continue;
    }
    const path = mount.path;
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (
      path !== join(brain, rel) ||
      !info?.isDirectory() ||
      realpathSync(path) !== path ||
      holds(path, scratch) ||
      holds(scratch, path) ||
      (state !== undefined && (holds(path, state) || holds(state, path)))
    ) {
      throw new WorkerHostError(
        `the writable ${name} area must be a real directory at its own path inside the brain`,
      );
    }
    out.binds.push(
      "--bind",
      input.areaOutput ? join(input.areaOutput.source, rel) : path,
      input.sandbox?.profile === "governed" ? path : `${WORKER_AREA_ROOT}/${name}`,
    );
  }
  // The host home stays read-only; each backend selects its runtime HOME.
  // Temporary tool writes use the per-turn XDG directories (#1703).
  if (sandbox.home?.mode === "xdg") {
    out.binds.push(...Object.values(WORKER_XDG_DIRS).flatMap((dir) => ["--dir", dir]));
    out.env.push(
      ...Object.entries(WORKER_XDG_DIRS).flatMap(([key, dir]) => ["--setenv", key, dir]),
    );
  }
  // Managed worktrees (#2430): the whole access generation, so a grant appears
  // and a parked worktree disappears without a mount in the running namespace.
  // The generation is root-owned: the worker cannot add entries beside a grant.
  // A pool directory (a worktree generation or a reference view) binds only
  // into an interactive governed or strict worker, and only from the pool.
  const rootOwnedPoolDirectory = (source: string, noun: string): void => {
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (
      sandbox.restricted ||
      input.restricted ||
      input.maintenance ||
      input.transport ||
      workerProfile(sandbox) === "restricted"
    )
      throw new WorkerHostError(`only an interactive governed or strict worker binds a ${noun}`);
    if (
      !isAbsolute(source) ||
      !info?.isDirectory() ||
      realpathSync(source) !== normalize(source) ||
      info.uid !== 0 ||
      (info.mode & 0o7777) !== 0o755 ||
      holds(brain, source) ||
      holds(source, brain)
    )
      throw new WorkerHostError(
        `a ${noun} must be its pool's root-owned directory outside the brain`,
      );
  };
  if (sandbox.worktrees) {
    const source = sandbox.worktrees.source;
    rootOwnedPoolDirectory(source, "managed worktree generation");
    out.binds.push("--bind", source, WORKER_WORKTREE_ROOT);
  }
  // Shared reference source (#2432): each domain's whole view, read-only, so a
  // refresh swaps the name a later lookup resolves and nothing is pinned.
  for (const domain of ["public", "private"] as const) {
    const source = sandbox.references?.[domain];
    if (!source) continue;
    rootOwnedPoolDirectory(source, "reference source view");
    out.binds.push("--ro-bind", source, `${WORKER_REFERENCE_ROOT}/${domain}`);
  }
  return out;
}

export interface PrepareWorkerSandboxOptions {
  /** @internal Host-only admission diagnostic. */
  timing?: (name: string) => () => void;
  profile?: "governed" | "strict";
  protectedPaths?: readonly string[];
  /** Literal existing provider folder roots to retain read-write, with every ancestor. */
  folderPaths?: readonly string[];
  appearedPaths?: readonly string[];
  readPaths?: readonly string[];
  maskPaths?: readonly string[];
  maintenance?: import("./maintenance-worker.js").MaintenanceHost;
  restricted?: boolean;
  /** Which writable areas this worker gets. Default: all of them. */
  areas?: readonly WorkerAreaName[];
  /** Opt in to writable workspace mounts and their alias scan. Default: inspection only. */
  codeChanges?: boolean;
  /** Preserve separately qualified historical wording for toolless/read-only handoffs. */
  legacyWorkspaceNote?: boolean;
}

/**
 * Resolves this worker's writable areas and home once. The backends pass the
 * result to the launcher and render the agent's note from the same object. A
 * restricted (autonomous) turn gets none of them: its envelope is unchanged.
 */
export function prepareWorkerSandbox(
  brainPath: string,
  options: PrepareWorkerSandboxOptions = {},
): WorkerSandbox {
  return runWorkerStepsSync(prepareWorkerSandboxSteps(brainPath, options));
}

/**
 * The same sandbox, awaiting the scratch check's git worker instead of
 * blocking the event loop while a loaded host starts it (#2416).
 */
export function prepareWorkerSandboxAsync(
  brainPath: string,
  options: PrepareWorkerSandboxOptions = {},
): Promise<WorkerSandbox> {
  return runWorkerStepsAsync(prepareWorkerSandboxSteps(brainPath, options));
}

function* prepareWorkerSandboxSteps(
  brainPath: string,
  options: PrepareWorkerSandboxOptions,
): WorkerSteps<WorkerSandbox> {
  let brain: string;
  try {
    brain = realpathSync(brainPath);
  } catch {
    // Nothing to bind; the launch itself refuses a missing brain.
    const reason = "the brain directory does not exist";
    return {
      brain: brainPath,
      restricted: Boolean(options.restricted),
      scratchAliasesRemoved: [],
      areas: options.restricted
        ? []
        : (options.areas ?? (Object.keys(WORKER_AREAS) as WorkerAreaName[])).map((name) => ({
            name,
            rel: WORKER_AREAS[name],
            mount: { writable: false, reason, missing: true },
          })),
      ...(options.restricted ? {} : { home: { mode: "xdg" } }),
    };
  }
  if (options.restricted) return { brain, restricted: true, areas: [], scratchAliasesRemoved: [] };
  // Freeze the existing-directory qualification before protection can prepare parents.
  let workspaceMount: ReturnType<typeof resolveWorkspacesMount>;
  const step = (name: string) => diagnosticInterval(() => options.timing?.(name));
  const workspacesChecked = step("sandbox_workspaces");
  try {
    workspaceMount = resolveWorkspacesMount(brain);
  } catch (error) {
    workspaceMount = {
      writable: false,
      reason: `workspaces/ could not be checked (${(error as Error).message})`,
    };
  }
  workspacesChecked?.();
  let preparedScratch:
    | Awaited<ReturnType<typeof import("./worker-sandbox.js").resolveScratchMount>>
    | undefined;
  const wantsScratch = options.areas?.includes("scratch") ?? true;
  if (wantsScratch) {
    const end = step("sandbox_scratch");
    try {
      preparedScratch = yield* resolveScratchMountSteps(brain, options.maintenance);
    } catch (error) {
      // A launch refused for private state is the scratch check's verdict, not a read-only scratch (F40).
      if (privateStateRefusalOf(error)) throw error;
      preparedScratch = {
        mount: {
          writable: false,
          reason: `.brain/scratch/ could not be checked (${(error as Error).message})`,
        },
        removed: [],
      };
    }
    end?.();
  }
  // Qualification never creates its own prerequisite. Scratch cleanup precedes
  // the original writer alias scan, as before inspection became the default.
  if (
    options.codeChanges &&
    !workspaceMount.writable &&
    workspaceMount.readOnlyPath &&
    (options.areas?.includes("workspaces") ?? true)
  ) {
    const end = step("sandbox_code_workspaces");
    workspaceMount = resolveWorkspacesMount(brain, undefined, true);
    end?.();
  }
  let legacyWorkspaces: typeof workspaceMount | undefined;
  if (options.legacyWorkspaceNote) {
    const end = step("sandbox_legacy_workspaces");
    legacyWorkspaces = yield* workerStep(
      () => resolveWorkspacesMount(brain, undefined, true),
      async () => {
        const module = Bun.resolveSync("./worker-mount-scan", import.meta.dir);
        const program = `import {resolveWorkspacesMount} from ${JSON.stringify(module)}; console.log(JSON.stringify(resolveWorkspacesMount(process.argv[1],undefined,true)));`;
        const process = Bun.spawn(
          [globalThis.process.execPath, "--no-env-file", "--eval", program, brain],
          { cwd: "/", env: {}, stdout: "pipe", stderr: "pipe" },
        );
        const [output, error, exit] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
          process.exited,
        ]);
        if (exit !== 0)
          throw new WorkerHostError(`Historical workspace qualification failed: ${error}`);
        return JSON.parse(output) as typeof workspaceMount;
      },
    );
    end?.();
  }
  const protectedMounts = options.profile === "governed" ? step("sandbox_protection") : undefined;
  const resolved =
    options.profile === "governed"
      ? resolveWorkerProtection(brain, {
          paths: options.protectedPaths,
          appeared: options.appearedPaths,
          folderPaths: options.folderPaths,
          readOnlyRoots: workspaceMount.writable ? [] : ["workspaces"],
        })
      : undefined;
  protectedMounts?.();
  const areas: WorkerArea[] = [];
  let removed: string[] = [];
  const requestedAreas = options.areas ?? (Object.keys(WORKER_AREAS) as WorkerAreaName[]);
  // A governed brain stays writable elsewhere even with an empty writable-area
  // list. Always seal its workspace root unless that area was explicitly requested.
  const areaNames =
    options.profile === "governed" && !requestedAreas.includes("workspaces")
      ? [...requestedAreas, "workspaces" as const]
      : requestedAreas;
  for (const name of areaNames) {
    if (name === "scratch") {
      const scratch = preparedScratch!;
      removed = scratch.removed;
      areas.push({ name, rel: WORKER_AREAS[name], mount: scratch.mount });
    } else areas.push({ name, rel: WORKER_AREAS[name], mount: workspaceMount });
  }
  // No per-turn home overlay: bubblewrap resolves an overlay's upper
  // directory on the host, where no size-limited mount can hold it (#1703).
  const home: WorkerHome = { mode: "xdg" };
  const workspace = areas.find((area) => area.name === "workspaces");
  // An unqualified root cannot be restored over a writable brain. Keep the
  // entire immutable view when a symlink or mount topology prevents sealing it.
  const workspaceFallback =
    options.profile === "governed" &&
    workspace &&
    !workspace.mount.writable &&
    !workspace.mount.missing &&
    !workspace.mount.readOnlyPath
      ? workspace.mount.reason
      : undefined;
  return {
    brain,
    restricted: false,
    codeChanges: options.codeChanges === true,
    areas,
    scratchAliasesRemoved: removed,
    ...(legacyWorkspaces ? { noteFacts: { legacyWorkspaces } } : {}),
    ...(options.folderPaths?.length
      ? { retainedFolders: Object.freeze([...options.folderPaths]) }
      : {}),
    ...(options.profile
      ? {
          profile: resolved?.reason || workspaceFallback ? ("strict" as const) : options.profile,
          ...(resolved ? { protection: resolved.protection } : {}),
          ...(resolved?.reason || workspaceFallback
            ? { fallbackReason: resolved?.reason ?? workspaceFallback }
            : {}),
          readPaths: options.readPaths,
          maskPaths: options.maskPaths,
        }
      : {}),
    // Profile workers never restore the host home over its mask.
    home,
  };
}

/**
 * Private trusted bootstrap. It validates/clears descriptors, joins the
 * worker's cgroup when it has one, then resets signal dispositions and execs the launcher.
 */
export function workerBootstrap(
  input: WorkerLaunch,
  cgroup?: string,
  status?: { source: string; gateSource: string },
  /** A direct spawn's gate goes before the rlimit prefix (#4301). */
  direct = false,
  /**
   * Whether the launch is qualified, and so carries the namespace seal: the
   * agent launcher and the direct spawn. Synchronous maintenance and the
   * fixed probes keep main's argv (#4973 r4 F51).
   */
  seal = direct,
): { command: string[]; env: Record<string, string>; payload: WorkerLaunchPayload } {
  // Resolve using this package's source/build output, never the brain's module resolver.
  const entry = Bun.resolveSync("./worker-entry", import.meta.dir);
  const { limits: _limits, populateState: _populate, ...launch } = input;
  // A direct gate restores the launch's variables itself after release (#5016 F34).
  const environment =
    direct && status !== undefined && !gated(input) ? ([] as string[]) : undefined;
  let argv = workerCommand(input, environment, seal);
  if (status !== undefined) {
    if (
      ![status.source, status.gateSource].every((source) =>
        new RegExp(`^/proc/${process.pid}/fd/[0-9]+$`).test(source),
      )
    )
      throw new WorkerHostError("invalid trusted worker status source");
    const bwrap = argv.indexOf(Bun.which("bwrap")!);
    if (bwrap < 0)
      throw new WorkerHostError("worker status requires the trusted bubblewrap launch");
    argv.splice(bwrap + 1, 0, "--json-status-fd", "3");
    // Every status-qualified launch waits on START_GATE, including commands
    // without state, in place of the stdin gate. The PID cannot exit/recycle
    // before verification and freezer setup: bubblewrap's reaper outlives
    // its blocked gate shell.
    const payloadStart = argv.length - payloadCommand(input).length;
    if (environment) {
      const env = ["/usr/bin/env", "/bin/env"].find((path) => existsSync(path));
      if (!env)
        throw new WorkerHostError("GNU coreutils env is required for the direct start gate");
      // `env` reads a first word holding "=" as one more assignment (#5016 r3 F55).
      const first = argv[payloadStart - rlimitPrefix(launchLimits(input)).length]!;
      if (first.includes("="))
        throw new WorkerHostError(
          `the direct start gate cannot run ${JSON.stringify(first)}: a command whose first word contains "="`,
        );
      argv.splice(
        payloadStart - rlimitPrefix(launchLimits(input)).length,
        0,
        ...DIRECT_START_GATE,
        env,
        String(environment.length),
        ...environment,
      );
    } else if (gated(input))
      argv.splice(payloadStart - STATE_GATE.length, STATE_GATE.length, ...START_GATE);
    else argv.splice(payloadStart, 0, ...START_GATE);
    // Bun execve closes descriptors above stdio. Reopen only these host-owned
    // FIFOs after the unchanged bootstrap filter. bubblewrap keeps the status
    // writer out of its sandbox child; the gate reader reaches only
    // START_GATE, which closes it before the payload exec.
    argv = [
      "/bin/sh",
      "-c",
      'exec 3>"$1"; exec 4<"$2"; shift 2; exec "$@"',
      "brain-worker-status",
      status.source,
      status.gateSource,
      ...argv,
    ];
  }
  const payload: WorkerLaunchPayload = { ...launch, argv, ...(cgroup ? { cgroup } : {}) };
  return {
    command: [process.execPath, entry],
    env: { BRAIN_WORKER_LAUNCH: JSON.stringify(payload) },
    payload,
  };
}

/** The identity helper's optional enrollment after its roots: the cgroup, the output stage and a retained brain view. */
type IdentityEnrollment =
  Parameters<typeof prepareWorkerIdentity> extends [string, string[], unknown, ...infer Rest]
    ? Rest
    : never;

/** What `workerBootstrap` serializes into `BRAIN_WORKER_LAUNCH`: the launch, its bubblewrap argv and its cgroup. */
type WorkerLaunchPayload = Omit<WorkerLaunch, "limits" | "populateState"> & {
  argv: string[];
  cgroup?: string;
};

/**
 * Hands a separate-UID launch to the identity helper: checks the start gate
 * in the bubblewrap argv, enrolls the runtime-state and turn-temp roots, and
 * rewrites the serialized launch so the bootstrap starts the helper's
 * supervisor instead. The helper enrolls only the payload, so the payload's
 * cgroup is left to the coordination outside it.
 */
function withIdentity(
  boot: ReturnType<typeof workerBootstrap>,
  helper: string,
  payloadArgv: readonly string[],
  input: Pick<WorkerLaunch, "stateBytes" | "turnTempBytes">,
  ...enroll: IdentityEnrollment
): ReturnType<typeof prepareWorkerIdentity> {
  const { payload } = boot;
  identityStartGate(payload.argv, payloadArgv, input);
  const broker = prepareWorkerIdentity(
    helper,
    payload.argv,
    [
      ...(input.stateBytes === undefined
        ? []
        : [{ name: "state" as const, path: WORKER_STATE, bytes: input.stateBytes }]),
      ...(input.turnTempBytes === undefined
        ? []
        : [{ name: "temp" as const, path: TURN_TEMP_ROOT, bytes: input.turnTempBytes }]),
    ],
    ...enroll,
  );
  payload.argv = broker.command;
  delete payload.cgroup;
  boot.env.BRAIN_WORKER_LAUNCH = JSON.stringify(payload);
  return broker;
}

/** The spawned outer process, described without Bun's types so the published surface stays node-clean. */
export interface SpawnedWorkerProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
}

/** A direct-spawn launch held at its start gate, then released (#4301). */
export interface GatedWorkerSpawn {
  child: SpawnedWorkerProcess;
  /** When the spawn happened, on the monotonic `performance.now()` clock; a caller's deadline counts from here (#5016 F33). */
  spawnedAt: number;
  /** The caller's deadline on the same clock (spawn plus the timeout as Bun's timers normalize it), or absent: a timeout of zero or none waits as long as the child runs. */
  deadline?: number;
  /** The sandbox's PID, absent when bubblewrap exited before reporting it: no payload started. */
  pid?: number;
  /** The caller's deadline passed before release: the launch was stopped unreleased. */
  timedOut?: boolean;
  /**
   * Close the start-gate status channel. It also closes by itself once the
   * child exits, whichever way the launch returned (#5016 F25); calling it
   * again is harmless.
   */
  close(): void;
}

/**
 * The delay Bun's `setTimeout` actually waits for `ms`: anything outside
 * 1..2^31-1, NaN and Infinity included, is 1 ms (#5016 F32). A gated
 * launch's deadline normalizes before it subtracts setup time, so the
 * remaining timer is what main's would have been.
 */
export function workerTimerDelay(ms: number): number {
  return ms >= 1 && ms <= 2_147_483_647 ? ms : 1;
}

/**
 * An abort that stopped a gated launch before release. It carries the
 * caller's reason, which the launcher rethrows as given once cleanup is
 * done; no cleanup classifier ever reads the reason itself (#5016 F27).
 */
export class WorkerLaunchAborted extends Error {
  constructor(readonly reason: unknown) {
    super("the worker launch was aborted before release");
    this.name = "WorkerLaunchAborted";
  }
}

/** How long a bubblewrap that stopped reporting is given to exit on its own before the gate failure is its host's. */
const SUPERVISOR_EXIT_BOUND_MS = 250;
/**
 * Whether the spawned supervisor has exited, or does so within `boundMs`;
 * "interrupted" once the caller's abort or deadline arrives first (#5016 F26).
 */
function* supervisorGoneSteps(
  child: SpawnedWorkerProcess,
  boundMs: number,
  interrupted: () => boolean,
): WorkerSteps<boolean | "interrupted"> {
  const until = performance.now() + boundMs;
  for (;;) {
    // readProcStat treats ENOENT and ESRCH (reaped between open and read) as gone (#5016 r3 F59).
    const stat = readProcStat(child.pid);
    if (stat === undefined || ["Z", "X", "x"].includes(stat.state)) return true;
    if (interrupted()) return "interrupted";
    if (performance.now() >= until) return false;
    yield* workerStepSleep(5);
  }
}

/**
 * Spawn a caller-command launch behind DIRECT_START_GATE and release it
 * (#4301): the direct-spawn maintenance and transport launches. Every caller
 * runs as the server, so the status pipe belongs to the spawning UID. A
 * bubblewrap that exits before its PID is verified, or before its gate
 * could be written, never opened the gate; its own exit code and stderr
 * stand, as they did before the gate existed. A gate step that fails while
 * bubblewrap is still alive stops the sandbox and throws `WorkerHostError`
 * (#5016 F31); the gate shell exits 125 if the server dies first.
 */
export function* spawnQualifiedSteps(
  input: WorkerLaunch,
  stdio: { stdin: number; stdout: number; stderr: number },
  onSpawn?: (child: SpawnedWorkerProcess) => void,
  /**
   * `timeoutMs` counts from the spawn on the monotonic clock, as Bun's timer
   * would normalize it, and zero (or none) disables it: a launch whose setup
   * outlasts it is stopped unreleased, as the caller's own timer would have,
   * and reported `timedOut`. An abort seen before release stops the sandbox
   * and throws `WorkerLaunchAborted` with its reason. Both are checked while
   * the PID is awaited and while a silent supervisor is given time to exit.
   * Neither ever starts the payload.
   *
   * `stop` is the caller's registered cancellation path, which freezes the
   * supervisor and enumerates its children before it kills it (#5016 F28);
   * without one, the status channel's own freeze-then-kill stops it.
   */
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    stop?: (child: SpawnedWorkerProcess) => void;
  } = {},
): WorkerSteps<GatedWorkerSpawn> {
  const status = yield* createWorkerStatusPipeSteps();
  let child: ReturnType<typeof Bun.spawn> | undefined,
    stopped = false;
  /**
   * The one terminal close of the status channel: it never throws and never
   * rejects, so no exit callback or cleanup path can leave an unhandled
   * rejection, and a caller's own error is never replaced (#5016 r3 F61).
   */
  const closeStatus = (supervisor?: SpawnedWorkerProcess): Promise<void> => {
    try {
      return status.close(supervisor).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  };
  const stop = (supervisor: SpawnedWorkerProcess) => {
    if (options.stop) options.stop(supervisor);
    else void closeStatus(supervisor);
  };
  try {
    const boot = workerBootstrap(input, undefined, status, true);
    const delay = options.timeoutMs ? workerTimerDelay(options.timeoutMs) : undefined;
    child = Bun.spawn(boot.command, { cwd: "/", env: boot.env, ...stdio });
    const spawnedAt = performance.now();
    const deadline = delay !== undefined ? spawnedAt + delay : undefined;
    onSpawn?.(child);
    const supervisor = child;
    const close = () => {
      void closeStatus(supervisor);
    };
    // Registered before any return: whoever drops the result, the channel closes with the child (F25).
    void supervisor.exited.then(close, close);
    const timedOut = () => deadline !== undefined && performance.now() >= deadline;
    const interrupted = () => Boolean(options.signal?.aborted) || timedOut();
    const result = (extra: Partial<GatedWorkerSpawn> = {}): GatedWorkerSpawn => ({
      child: supervisor,
      spawnedAt,
      ...(deadline !== undefined ? { deadline } : {}),
      ...extra,
      close,
    });
    const interruption = (pid?: number): GatedWorkerSpawn => {
      if (options.signal?.aborted) {
        stopped = true;
        throw new WorkerLaunchAborted(options.signal.reason);
      }
      // Stopped as the caller's timer stops a running launch, never released.
      stop(supervisor);
      return result({ ...(pid ? { pid } : {}), timedOut: true });
    };
    /** Bubblewrap that is gone, or goes, failed its own setup: its exit stands. A live one is its host's failure. */
    function* gateFailure(error: unknown): WorkerSteps<GatedWorkerSpawn> {
      const gone = yield* supervisorGoneSteps(supervisor, SUPERVISOR_EXIT_BOUND_MS, interrupted);
      if (gone === "interrupted") return interruption();
      if (gone) {
        close();
        return result();
      }
      stopped = true;
      throw new WorkerHostError(error instanceof Error ? error.message : String(error));
    }
    let pid: number;
    try {
      pid = yield* status.childPidSteps(
        child.pid,
        performance.now() + STATE_SETUP_MS,
        interrupted,
        () => performance.now(),
      );
    } catch (error) {
      if (error instanceof WorkerStatusInterrupted) return interruption();
      return yield* gateFailure(error);
    }
    status.closeWriter();
    if (interrupted()) return interruption(pid);
    // The caller's abort and deadline end the mount-table wait too, and win
    // over anything it finds (#4973 r4 F46).
    try {
      yield* qualifyWorkerNamespaceSteps(
        pid,
        kernelRealpath(input.brainPath),
        Date.now() + Math.max(0, spawnedAt + STATE_SETUP_MS - performance.now()),
        {
          site: input.transport ? "transport" : "maintenance",
          masked: launchMasked(input),
          ...launchDescription(input, boot.env),
          launcher: "spawnQualifiedSteps",
          interrupted,
        },
      );
    } catch (error) {
      if (interrupted()) return interruption(pid);
      throw error;
    }
    if (interrupted()) return interruption(pid);
    try {
      status.release();
    } catch (error) {
      return yield* gateFailure(error);
    }
    return result({ pid });
  } catch (error) {
    // Freeze and enumerate before any kill (F28); the fallback kill follows,
    // so observing the gated tree never skips it.
    // Nothing here replaces the original error (F61).
    try {
      if (child) stop(child);
    } catch {
      /* The fallback kill and the close below still run. */
    }
    // An unreleased start gate closes only after its sandbox is dead (#3387).
    const gateClosed = closeStatus(child);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    // An abort, a live gate failure or a private-state refusal leaves as
    // itself once its sandbox is gone and, for an asynchronous caller, its
    // gate descriptors are closed.
    if (child && (stopped || privateStateRefusalOf(error))) {
      yield* awaitWorkerExitSteps(child);
      yield* workerStep(
        () => undefined,
        () => gateClosed,
      );
    }
    throw error;
  }
}

/** What a launch was given, for an exposure's diagnostic only (#4301). */
function launchDescription(
  input: WorkerLaunch,
  env: Record<string, string>,
): { masks: readonly string[]; tmpfs: string[]; staged: boolean } {
  let tmpfs: string[] = [];
  try {
    const argv = (JSON.parse(env.BRAIN_WORKER_LAUNCH ?? "{}") as { argv?: string[] }).argv ?? [];
    tmpfs = argv.flatMap((arg, at) => (arg === "--tmpfs" && argv[at + 1] ? [argv[at + 1]!] : []));
  } catch {
    /* Diagnostic only. */
  }
  return {
    masks: input.maintenance?.maskPaths ?? input.sandbox?.maskPaths ?? [],
    tmpfs,
    staged: Boolean(input.maintenance?.output?.storage || input.areaOutput?.storage),
  };
}

/** Whether a launch names private host paths to mask (#4301 Q1). */
function launchMasked(input: WorkerLaunch): boolean {
  return Boolean(input.maintenance?.maskPaths?.length || input.sandbox?.maskPaths?.length);
}

/**
 * Wait for a spawned launch's outer process to exit. Only an asynchronous
 * caller waits; a synchronous one returns at once and Bun's event loop
 * observes the exit, as before the gate existed.
 */
export function awaitWorkerExitSteps(
  child: SpawnedWorkerProcess,
): WorkerSteps<{ exitCode: number | null }> {
  return workerStep(
    () => ({ exitCode: child.exitCode }),
    async () => {
      await child.exited.catch(() => undefined);
      return { exitCode: child.exitCode };
    },
  );
}

/**
 * A failed separate-UID supervisor/control path, which is never eligible for
 * publication: independently authorized termination, then the broker close,
 * both awaited off the event loop (#2854, #4894 round 8 F3). Always rejects,
 * with the close's refusal or the original failure.
 */
export async function settleFailedSupervision(
  broker: { terminateSteps(): WorkerSteps<void> },
  release: () => Promise<void>,
  error: unknown,
): Promise<never> {
  await runWorkerStepsAsync(broker.terminateSteps());
  try {
    await release();
  } catch (failure) {
    throw new WorkerIdentityCleanupError(
      `${(failure as Error).message}; original failure: ${String(error)}`,
    );
  }
  throw error;
}

/** How close to a worker's death its own memory limit and an OOM kill must be to have caused it. */
const FATAL_OOM_WINDOW_MS = 1_000;

/** A worker's private runtime state, reachable from the server through one held descriptor (#1625). */
export interface WorkerStateHandle {
  /**
   * A server-side path to the tmpfs root. It stays valid after the worker and
   * its namespace are gone, until `close()`.
   */
  readonly root: string;
  /** The tmpfs's size and the bytes still free in it, read now. */
  space(): { total: number; free: number };
  /**
   * Idempotent. The tmpfs is freed once the worker is gone and this is closed.
   * A separate-UID worker's last handle also closes its identity broker, and
   * waits for it; a cleanup it cannot confirm throws and can be retried.
   */
  close(): void;
  /**
   * `close`, awaiting a separate-UID worker's broker cleanup through the
   * asynchronous step driver instead of blocking the event loop (#2854). It
   * resolves only once the cleanup is confirmed, and rejects, retryably,
   * while it is not. Closing a handle that is not the worker's last does not
   * wait for the others.
   */
  closeAsync(): Promise<void>;
}

export type LaunchedWorker = ReturnType<ReturnType<typeof createWorkerPipes>["streams"]> & {
  /** Host-held configuration view used by this worker; valid until it exits. */
  readonly configurationRoot?: string;
  /** Host-held actual file views, valid only while this worker runs. */
  observeFile?: (path: string) => ObservedWorkerFile | undefined;
  pid: number;
  exited: Promise<number>;
  /** Resolves once no descriptor of this worker's stdio remains open in this process, once its streams have ended (#2862). */
  released(): Promise<void>;
  kill(signal?: NodeJS.Signals): void;
  /**
   * The same signal without blocking the event loop: a separate-UID worker is
   * signalled through its broker's asynchronous request (#4894 round 5 F1).
   */
  killAsync?(signal?: NodeJS.Signals): Promise<void>;
  /** True means the existing worker control acknowledged the stop; void has no timing confirmation. */
  freeze(): boolean | void;
  /** True means the existing worker control acknowledged the resume; void has no timing confirmation. */
  resume(): boolean | void;
  /** The resource limits this launch was given (#1660). */
  limits: WorkerLimitsPlan;
  /** Which limits it has hit so far and, once it has exited, whether one ended it. */
  limitReport(): WorkerLimitReport;
  /** Present when the launch asked for runtime state. */
  state?: WorkerStateHandle;
  /**
   * The worker's private `/tmp`, present when the launch asked for a
   * turn-temp allowance (#1703). Same shape as `state`: its root stays valid
   * after the worker is gone, until `close()`.
   */
  turnTemp?: WorkerStateHandle;
};

/** Whether a process has exited: gone, or a zombie its parent has not reaped yet. */
function exited(pid: number): boolean {
  try {
    const stat = readProcStat(pid);
    return stat === undefined || stat.state === "Z";
  } catch {
    return true;
  }
}

/**
 * Opens one of the worker's private tmpfs mounts from outside, through the
 * sandbox's root. bubblewrap reports the sandbox before it mounts anything,
 * so this waits until the path is a tmpfs of exactly the allowance that
 * `accept` takes for the mount of its own; until then it would still name a
 * host directory, or nothing. `noun` names the mount in every refusal.
 */
function* openPrivateTmpfsSteps(
  bwrap: number,
  pid: number,
  options: {
    mount: string;
    bytes: number;
    deadline: number;
    accept: (root: string, dev: number) => boolean;
    noun: string;
  },
): WorkerSteps<number> {
  const { mount, bytes, deadline, accept, noun } = options;
  const path = `/proc/${pid}/root${mount}`;
  let last = "it never appeared";
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const root = `/proc/self/fd/${fd}`;
      const fs = statfsSync(root);
      const dev = fstatSync(fd).dev;
      if (fs.type === TMPFS_MAGIC && fs.blocks * fs.bsize === bytes && accept(root, dev)) return fd;
      last = "it was not yet the private tmpfs";
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "EACCES" ||
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        if (fd !== undefined) closeSync(fd);
        throw new WorkerHostError(
          `the server cannot reach its worker's private ${noun} through /proc (is bubblewrap installed setuid, or /proc mounted with hidepid?)`,
        );
      }
      last = (error as Error).message;
    }
    if (fd !== undefined) closeSync(fd);
    const tmpfs = `${noun.replaceAll(" ", "-")} tmpfs`;
    if (exited(pid) || exited(bwrap))
      throw new WorkerHostError(
        `bubblewrap exited before it mounted the worker's private ${tmpfs} (${last})`,
      );
    if (Date.now() > deadline)
      throw new WorkerHostError(`the worker's private ${tmpfs} was not mounted in time (${last})`);
    yield* workerStepSleep(1);
  }
}

/** The worker's runtime-state tmpfs: a mount of its own, and empty. */
function openPrivateStateSteps(
  bwrap: number,
  pid: number,
  bytes: number,
  deadline: number,
): WorkerSteps<number> {
  return openPrivateTmpfsSteps(bwrap, pid, {
    mount: WORKER_STATE,
    bytes,
    deadline,
    noun: "runtime state",
    accept: (root, dev) => dev !== statSync(`${root}/..`).dev && readdirSync(root).length === 0,
  });
}

/**
 * The worker's turn-temp tmpfs (#1703). Until bubblewrap has switched to the
 * sandbox's root, the path names the server's own `/tmp`, so it must also be
 * on another device than that. Nothing in the worker has run yet: its
 * command waits behind the start gate.
 */
function openPrivateTurnTempSteps(
  bwrap: number,
  pid: number,
  bytes: number,
  deadline: number,
): WorkerSteps<number> {
  let hostTmp: number | undefined;
  try {
    hostTmp = statSync(TURN_TEMP_ROOT).dev;
  } catch {
    hostTmp = undefined;
  }
  return openPrivateTmpfsSteps(bwrap, pid, {
    mount: TURN_TEMP_ROOT,
    bytes,
    deadline,
    noun: "turn temp",
    accept: (root, dev) => dev !== hostTmp && dev !== statSync(`${root}/..`).dev,
  });
}

/**
 * A held private tmpfs, as `LaunchedWorker.state` and `.turnTemp` expose it.
 * `release` runs after its descriptor is closed, in the caller's form.
 */
function heldTmpfs(
  fd: number,
  release?: { sync(): void; async(): Promise<void> },
): WorkerStateHandle {
  const root = `/proc/self/fd/${fd}`;
  let open = true;
  let released = false;
  // One awaited close at a time per handle: a repeat waits for its own first
  // close, never for another handle's broker close.
  let closing: Promise<void> | undefined;
  const closeDescriptor = () => {
    if (open) {
      closeSync(fd);
      open = false;
    }
  };
  return {
    root,
    space() {
      const fs = statfsSync(root);
      return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
    },
    close() {
      if (released) return;
      // A failed owned-tree cleanup can be retried, but only a new successful
      // cleanup receipt releases ownership/accounting. The FD closes once.
      closeDescriptor();
      release?.sync();
      released = true;
    },
    closeAsync() {
      if (released) return Promise.resolve();
      return (closing ??= (async () => {
        closeDescriptor();
        await release?.async();
        released = true;
      })().catch((error: unknown) => {
        closing = undefined;
        throw error;
      }));
    },
  };
}

/** Populate as the server, then grant the configured shared group access before payload start. */
function shareInitialWorkerState(root: string): void {
  const visit = (path: string, depth: number) => {
    if (depth > 128) throw new WorkerHostError("runtime state exceeds its directory bound");
    for (const name of readdirSync(path)) {
      const file = join(path, name),
        info = lstatSync(file);
      if (info.isDirectory()) {
        chmodSync(file, 0o2770);
        visit(file, depth + 1);
      } else if (info.isFile() && info.nlink === 1) chmodSync(file, 0o660);
      else throw new WorkerHostError("runtime state contains an alias or special file");
    }
  };
  visit(root, 0);
}

/** What bubblewrap wrote to the worker's stderr so far, read without waiting. */
function launchDiagnostics(stderr: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(`/proc/self/fd/${stderr}`, constants.O_RDONLY | constants.O_NONBLOCK);
    const chunk = Buffer.alloc(4096);
    return chunk.subarray(0, readSync(fd, chunk)).toString("utf8").trim().slice(0, 400);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * All three protocol channels are new pipes. No stdio/extra-fd override exists.
 * `limitReport()` says which limits the worker has hit so far and, once it
 * has exited, whether one of them ended it (#1660). A worker with runtime
 * state (#1625) starts its command only after its private tmpfs is mounted,
 * verified and populated.
 */
export function launchAgentWorker(input: WorkerLaunch): LaunchedWorker {
  return runWorkerStepsSync(launchAgentWorkerSteps(input));
}

/**
 * The same launch, awaiting bubblewrap's setup (its status, private mounts
 * and folder qualification) instead of blocking the event loop while a
 * loaded host performs it (#2416). The worker's command still starts only
 * when the gate is released, after every check.
 */
export function launchAgentWorkerAsync(input: WorkerLaunch): Promise<LaunchedWorker> {
  return runWorkerStepsAsync(launchAgentWorkerSteps(input));
}

/** The launch as steps, for a caller that drives it inside its own steps (#2790). */
export function* launchAgentWorkerSteps(input: WorkerLaunch): WorkerSteps<LaunchedWorker> {
  let startupView = input.preparedOutput?.view ?? input.startupView;
  const areaOutput: PreparedWorkerOutput | undefined = input.preparedOutput;
  // The launch inputs: the area output, then the startup view unless the
  // caller's prepared output owns it. The view is attempted even when the
  // area cleanup rejects. Before launch the area output is the caller's
  // prepared output too, so the two early refusals release the same way.
  const releaseLaunchInputs = async (): Promise<void> => {
    try {
      await areaOutput?.cleanup();
    } finally {
      if (!input.preparedOutput) await startupView?.cleanup();
    }
  };
  let plan: WorkerLimitsPlan;
  try {
    plan = launchLimits(input);
  } catch (error) {
    void releaseLaunchInputs().catch(() => {
      /* Native broker keeps the recoverable checkpoint identity. */
    });
    throw error;
  }
  let cgroup: WorkerCgroup | undefined;
  if (plan.cgroup.available) {
    try {
      cgroup = createWorkerCgroup(plan.cgroup, plan.limits);
    } catch (error) {
      // This launch was promised its cgroup limits, so it does not run without
      // them. Later plans, the status and the agent's note say they are absent.
      const reason =
        (error as NodeJS.ErrnoException).code ??
        (error instanceof Error ? error.message : String(error));
      workerCgroupHostFailed(reason);
      void releaseLaunchInputs().catch(() => {
        /* Native broker keeps the recoverable checkpoint identity. */
      });
      throw new WorkerHostError(
        `the worker's cgroup could not be created (${reason}); the next turn runs without cgroup limits and says so`,
      );
    }
  }
  let pipes: ReturnType<typeof createWorkerPipes> | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let stateFd: number | undefined, tempFd: number | undefined;
  let status: ReturnType<typeof createWorkerStatusPipe> | undefined;
  let identityBroker: ReturnType<typeof prepareWorkerIdentity> | undefined;
  let identityFinished = false,
    identityReferences = 0;
  /** A setup timeout's last recorded supervisor step, read before close removes it (#3664). */
  let setupProgress = "";
  let completeMaintenanceSetup: (() => void) | undefined;
  let failMaintenanceSetup: ((error: unknown) => void) | undefined;
  const identityHandles: WorkerStateHandle[] = [];
  const identityReaders: ReturnType<typeof registerIdentityReadRoot>[] = [];
  // The broker closes once its worker has finished and its last handle is
  // released. One close is in flight at a time, whoever asks: the last handle,
  // the worker's exit with no handle held, or a failed supervision. A close
  // that cannot confirm the cleanup retains the broker and its readers'
  // accounting, and the next request tries again (#2854).
  let identityClosing: Promise<void> | undefined;
  const identityReleasable = () =>
    identityBroker !== undefined && identityFinished && identityReferences === 0;
  function* closeIdentitySteps(): WorkerSteps<void> {
    try {
      yield* identityBroker!.closeSteps();
    } catch (error) {
      throw workerCleanupUnconfirmed(error)
        ? error
        : new WorkerIdentityCleanupError(`worker_identity_cleanup_unconfirmed: ${String(error)}`);
    }
    for (const reader of identityReaders) reader.confirmCleanup();
  }
  const releaseIdentity = () => {
    if (!identityReleasable()) return;
    if (identityClosing)
      throw new WorkerIdentityCleanupError(
        "worker_identity_cleanup_unconfirmed: an awaited close is still in flight",
      );
    runWorkerStepsSync(closeIdentitySteps());
  };
  const releaseIdentityAsync = (): Promise<void> => {
    if (!identityReleasable()) return Promise.resolve();
    return (identityClosing ??= runWorkerStepsAsync(closeIdentitySteps()).finally(() => {
      identityClosing = undefined;
    }));
  };
  try {
    startupView ??=
      input.sandbox?.profile === "governed"
        ? undefined
        : createWorkerStartupView(realpathSync(input.brainPath), {
            omitGit: Boolean(input.restricted),
          });
    const configurationRoot = startupView?.root ?? realpathSync(input.brainPath);
    const areas =
      input.sandbox?.areas.filter((area) => area.mount.writable).map((area) => area.rel) ?? [];
    // Writable areas publish only through output the caller prepared; no
    // host can stage it here, so the launch is refused before any spawn.
    if (startupView && areas.length && !areaOutput)
      throw new WorkerHostError(
        "a prepared output for the worker's writable areas (preparedOutput)",
      );
    const resolvedInput = {
      ...input,
      ...(startupView ? { startupView } : {}),
      ...(areaOutput ? { areaOutput: areaOutput.output } : {}),
    };
    transferNativeMaintenanceMasks(input, resolvedInput);
    input = resolvedInput;
    const brain = realpathSync(input.brainPath);
    const observeFile = createWorkerFileObserver({
      brain,
      configurationRoot: startupView?.root ?? brain,
      areas: (input.sandbox?.areas ?? []).flatMap((area) =>
        area.mount.writable
          ? [
              {
                rel: area.rel,
                worker:
                  input.sandbox?.profile === "governed"
                    ? join(brain, area.rel)
                    : join(WORKER_AREA_ROOT, area.name),
                host: input.areaOutput ? join(input.areaOutput.source, area.rel) : area.mount.path,
              },
            ]
          : [],
      ),
      maskPaths: input.sandbox?.maskPaths,
    });
    pipes = yield* createWorkerPipesSteps();
    const helper = workerIdentityHelper();
    if (!helper) status = yield* createWorkerStatusPipeSteps();
    if (input.maintenance?.output?.storage && !input.maintenance.credentials) {
      // Bind before bootstrap or spawn: setup failures must also settle the
      // existing stage owner's drain through confirmed broker cleanup.
      const setupDrain = new Promise<void>((resolve, reject) => {
        completeMaintenanceSetup = resolve;
        failMaintenanceSetup = reject;
      });
      bindNativeMaintenanceExit(input, setupDrain);
    }
    const bootInput = { ...input, limits: plan };
    transferNativeMaintenanceMasks(input, bootInput);
    const boot = workerBootstrap(bootInput, cgroup?.path, status, false, true);
    // The helper enrolls only the payload launch. Coordination stays outside its cgroup.
    if (helper)
      identityBroker = withIdentity(
        boot,
        helper,
        payloadCommand(input),
        input,
        cgroup?.path,
        input.areaOutput?.storage ?? input.maintenance?.output?.storage,
        input.sandbox?.profile === "governed" && input.sandbox.retainedFolders?.length
          ? brain
          : undefined,
      );
    child = Bun.spawn(boot.command, {
      env: boot.env,
      stdin: pipes.child[0],
      stdout: pipes.child[1],
      stderr: pipes.child[2],
    });
    pipes.closeChild();
    let state: WorkerStateHandle | undefined, turnTemp: WorkerStateHandle | undefined;
    const deadline = Date.now() + STATE_SETUP_MS;
    let pid: number;
    let identityReady: ReturnType<NonNullable<typeof identityBroker>["ready"]> | undefined;
    try {
      identityReady = identityBroker
        ? yield* identityBroker.readySteps(child.pid, deadline)
        : undefined;
    } catch (error) {
      const requirement = error instanceof Error ? error.message : String(error);
      if (requirement === "worker_identity_setup_timed_out")
        setupProgress = identityBroker!.setupProgress(deadline - STATE_SETUP_MS);
      throw new WorkerHostError(requirement);
    }
    try {
      pid = identityReady?.worker.pid ?? (yield* status!.childPidSteps(child.pid, deadline));
    } catch (error) {
      throw new WorkerHostError(error instanceof Error ? error.message : String(error));
    }
    status?.closeWriter();
    const statusChannel = status,
      supervisor = child;
    void child.exited.finally(() => {
      statusChannel?.killOrphan();
      statusChannel?.close(supervisor);
    });
    const freezer = identityBroker
      ? {
          freeze: () => {
            identityBroker!.request("signal", { signal: "STOP" });
            return true;
          },
          resume: () => {
            identityBroker!.request("signal", { signal: "CONT" });
            return true;
          },
        }
      : createWorkerFreezer(pid);
    const openIdentityRoot = (name: "state" | "temp") => {
      const receipt = identityReady!.roots[name]!;
      return openSync(
        `/proc/${child!.pid}/fd/${receipt.fd}`,
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
    };
    const holdIdentityRoot = (fd: number, name: "state" | "temp") => {
      identityReferences++;
      const reader = registerIdentityReadRoot(
        `/proc/self/fd/${fd}`,
        name,
        name === "state" ? input.stateBytes! : input.turnTempBytes!,
        identityBroker!.request,
        identityBroker!.requestAsync,
      );
      identityReaders.push(reader);
      // The reference is dropped once, however often a failed close is retried.
      let dropped = false;
      const drop = () => {
        if (!dropped) {
          dropped = true;
          reader.close();
          identityReferences--;
        }
      };
      const handle = heldTmpfs(fd, {
        sync: () => {
          drop();
          releaseIdentity();
        },
        async: () => {
          drop();
          return releaseIdentityAsync();
        },
      });
      identityHandles.push(handle);
      return handle;
    };
    if (input.stateBytes !== undefined) {
      // Runtime state is bubblewrap's last mount, so once it is there the sandbox is complete.
      stateFd = identityBroker
        ? openIdentityRoot("state")
        : yield* openPrivateStateSteps(child.pid, pid, input.stateBytes, deadline);
      state = identityBroker ? holdIdentityRoot(stateFd, "state") : heldTmpfs(stateFd);
      if (identityBroker) stateFd = undefined;
      input.populateState?.(state.root);
      if (identityBroker) shareInitialWorkerState(state.root);
    }
    if (input.turnTempBytes !== undefined) {
      tempFd = identityBroker
        ? openIdentityRoot("temp")
        : yield* openPrivateTurnTempSteps(child.pid, pid, input.turnTempBytes, deadline);
      turnTemp = identityBroker ? holdIdentityRoot(tempFd, "temp") : heldTmpfs(tempFd);
      if (identityBroker) tempFd = undefined;
    }
    if (input.sandbox?.profile === "governed")
      yield* verifyWorkerFolderMountsSteps(
        brain,
        input.sandbox.protection,
        input.sandbox.retainedFolders,
        pid,
        deadline,
        input.sandbox.providerMasks,
        identityBroker?.brainView(),
      );
    // Every envelope, before release: no host private state reachable here (#4301).
    // The registry's own key: Bun's realpathSync can name another path (F35).
    yield* qualifyWorkerNamespaceSteps(pid, kernelRealpath(input.brainPath), deadline, {
      site: input.maintenance ? "maintenance" : "agent",
      masked: launchMasked(input),
      ...launchDescription(input, boot.env),
      launcher: "launchAgentWorkerSteps",
    });
    // Release the gate: the worker's command starts only now.
    // A separate identity opens both keys: the coordinator's gate, then STATE_GATE's line.
    if (identityBroker) {
      yield* identityBroker.requestSteps("release");
      writeSync(pipes.parent[0], STATE_GATE_OPEN);
    } else status!.release();
    stateFd = tempFd = undefined;
    const streams = pipes.streams();
    let killed = false;
    let final: WorkerLimitReport | undefined;
    // When the worker's own memory limit last fired and an OOM kill last
    // happened, from a fresh cgroup's zero counters. A worker's death (exit
    // 137) is the limit's doing only if both happened just before it: a
    // command the limit killed earlier, which the worker survived, is not.
    const memory = { counters: { oom: 0, oomKill: 0 }, limitAt: -Infinity, killAt: -Infinity };
    const watchMemory = () => {
      if (!cgroup) return;
      const now = cgroup.memoryCounters(),
        at = performance.now();
      if (now.oom > memory.counters.oom) memory.limitAt = at;
      if (now.oomKill > memory.counters.oomKill) memory.killAt = at;
      memory.counters = now;
    };
    const memoryWatch = cgroup ? setInterval(watchMemory, FATAL_OOM_WINDOW_MS / 4) : undefined;
    memoryWatch?.unref?.();
    // The rlimits make a step fail inside the worker (EAGAIN, ENOMEM, SIGXFSZ)
    // without a record the server can read; the cgroup counts its hits.
    const report = (exitCode?: number | null): WorkerLimitReport => {
      if (final) return final;
      const hits = cgroup?.hits() ?? [];
      let fatal = false;
      if (exitCode === 137 && !killed) {
        watchMemory();
        const recent = performance.now() - FATAL_OOM_WINDOW_MS;
        fatal = memory.limitAt >= recent && memory.killAt >= recent;
      }
      return { hits, fatal };
    };
    const spawned = child;
    // A separate-UID worker's exit settles once its broker is closed, when no
    // handle holds it, and never waits for a held handle: a backend releases
    // its handles only after the exit. A failed supervision is terminated
    // before the close. Either close's refusal is the exit's (#2854).
    let exitReleaseRefused = false;
    const workerExit = identityBroker
      ? identityWorkerExit(
          () => identityBroker!.requestSteps<IdentityWorkerStatus>("status"),
          spawned.exited,
          {
            finished: () => identityFinished,
            finish: () => {
              identityFinished = true;
            },
            release: () =>
              releaseIdentityAsync().catch((error: unknown) => {
                exitReleaseRefused = true;
                throw error;
              }),
          },
        ).catch(async (error: unknown) => {
          // The worker exited and only its broker's close was refused.
          if (exitReleaseRefused) throw error;
          return settleFailedSupervision(identityBroker!, releaseIdentityAsync, error);
        })
      : spawned.exited;
    if (input.preparedOutput) bindPreparedWorkerOutputExit(input.preparedOutput, workerExit);
    void workerExit.then(
      () => completeMaintenanceSetup?.(),
      (error) => failMaintenanceSetup?.(error),
    );
    const exited = workerExit.then(
      async (code) => {
        clearInterval(memoryWatch);
        final = report(code);
        if (cgroup) final.peak = cgroup.peak();
        cgroup?.remove();
        try {
          if (areaOutput && input.outputLock) await areaOutput.publishLocked(input.outputLock);
          else await areaOutput?.publish();
        } finally {
          await releaseLaunchInputs();
        }
        return code;
      },
      async (error) => {
        clearInterval(memoryWatch);
        // A failed supervisor/control path is never eligible for publication; the
        // worker's exit has already terminated it and closed its broker.
        cgroup?.remove();
        await releaseLaunchInputs();
        throw error;
      },
    );
    const launched = {
      ...streams,
      configurationRoot,
      observeFile,
      pid: spawned.pid,
      exited,
      released: pipes.released,
      limits: plan,
      limitReport: () => report(),
      freeze: () => (cgroup ? cgroup.freeze() : freezer.freeze()),
      resume: () => (cgroup ? cgroup.resume() : freezer.resume()),
      kill: (signal?: NodeJS.Signals) => {
        killed = true;
        if (identityBroker)
          identityBroker.request("signal", { signal: (signal ?? "SIGTERM").replace(/^SIG/, "") });
        else spawned.kill(signal);
      },
      killAsync: async (signal?: NodeJS.Signals) => {
        killed = true;
        if (identityBroker)
          await identityBroker.requestAsync("signal", {
            signal: (signal ?? "SIGTERM").replace(/^SIG/, ""),
          });
        else spawned.kill(signal);
      },
      ...(state ? { state } : {}),
      ...(turnTemp ? { turnTemp } : {}),
    };
    registerWorkerRtk(launched, pid, input);
    return launched;
  } catch (error) {
    identityFinished = false;
    for (const handle of identityHandles) handle.close();
    let cleanupFailure: unknown;
    try {
      if (child) {
        if (identityBroker) yield* identityBroker.closeSteps();
      } else identityBroker?.discard();
    } catch (failure) {
      cleanupFailure = failure;
    }
    if (!cleanupFailure) for (const reader of identityReaders) reader.confirmCleanup();
    // An unreleased start gate closes only after its sandbox is dead (#3387).
    status?.close(child);
    child?.kill("SIGKILL");
    if (stateFd !== undefined) closeSync(stateFd);
    if (tempFd !== undefined) closeSync(tempFd);
    const diagnostics =
      error instanceof WorkerHostError && pipes ? launchDiagnostics(pipes.parent[2]) : "";
    // The recorded step leads: a supervisor's own failure line may follow it, and need not name one.
    const detail = [setupProgress, diagnostics].filter(Boolean).join("; ").slice(0, 400);
    pipes?.cleanup();
    if (cleanupFailure) {
      // Keep native ownership/recovery intent and admission held: cleanup
      // was not verified, so no publication or successful release is implied.
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> =>
        (closing ??= (async () => {
          // This is the failed launch's original broker, with its authenticated
          // launch identity. A signal or supervisor exit is not confirmation.
          if (child) await runWorkerStepsAsync(closeIdentitySteps());
          else identityBroker?.discard();
          await child?.exited;
          cgroup?.remove();
          // Not `releaseLaunchInputs`: this stops at the first rejection, so a
          // retried close repeats the whole sequence.
          await areaOutput?.cleanup();
          if (!input.preparedOutput) await startupView?.cleanup();
        })().catch((failure: unknown) => {
          closing = undefined;
          throw failure;
        }));
      const failure = Object.assign(
        new WorkerIdentityCleanupError(
          `worker_identity_setup_cleanup_unconfirmed: ${String(cleanupFailure)}; original failure: ${String(error)}${detail ? ` (${detail})` : ""}`,
          close,
        ),
        { cause: error },
      );
      failMaintenanceSetup?.(failure);
      throw failure;
    }
    completeMaintenanceSetup?.();
    cgroup?.remove();
    if (child)
      void child.exited.finally(releaseLaunchInputs).catch(() => {
        /* Native broker retains unresolved release intent for recovery. */
      });
    else {
      void releaseLaunchInputs().catch(() => {
        /* No child ran; durable ownership retains unresolved release intent. */
      });
    }
    if (detail) {
      throw new WorkerHostError(
        NO_TMPFS_SIZE.test(diagnostics)
          ? `bubblewrap 0.7 or later, for the worker's size-limited tmpfs mounts (${diagnostics})`
          : `${(error as WorkerHostError).requirement} (${detail})`,
      );
    }
    throw error;
  }
}

/** What a separate-UID worker's supervisor reports about it. */
export interface IdentityWorkerStatus {
  exited: boolean;
  code: number | null;
  failure?: string;
}

/**
 * A separate-UID worker's exit code, as its supervisor reports it. The
 * supervisor is asked every 100 ms for the worker's whole life, so each
 * request waits through the asynchronous step driver (#2790): a synchronous
 * broker request would hold the server's event loop for as long as a loaded
 * host takes to answer it, every time. One request is in flight at a time,
 * and the supervisor's own exit ends the polling as before.
 *
 * An ordinary exit settles once `release` has: its refusal to confirm the
 * broker's cleanup is the exit's (#2854). A failed supervision is refused
 * without it, so its owner can terminate the worker first.
 */
export function identityWorkerExit(
  status: () => WorkerSteps<IdentityWorkerStatus>,
  supervisor: Promise<number>,
  supervision: { finished(): boolean; finish(): void; release(): Promise<void> },
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      timer = setTimeout(() => {
        timer = undefined;
        runWorkerStepsAsync(status())
          .then(
            (result) => {
              if (supervision.finished()) return;
              if (!result.exited) {
                poll();
                return;
              }
              supervision.finish();
              if (result.failure) {
                reject(
                  new WorkerHostError(`worker_identity_supervision_failed: ${result.failure}`),
                );
                return;
              }
              const code =
                result.code !== null && result.code < 0 ? 128 - result.code : (result.code ?? 1);
              return supervision.release().then(() => resolve(code));
            },
            (error) => {
              if (supervision.finished()) return;
              supervision.finish();
              reject(error);
            },
          )
          .catch((error) => {
            // A release that cannot confirm cleanup refuses the exit.
            supervision.finish();
            reject(error);
          });
      }, 100);
    };
    poll();
    void supervisor.then((code) => {
      if (!supervision.finished()) {
        clearTimeout(timer);
        supervision.finish();
        reject(new WorkerHostError(`worker_identity_supervisor_lost (${code})`));
      }
    });
  });
}

export type WorkerHostProbe =
  | { ok: true; identity?: "separate_uid"; workerUid?: number }
  | { ok: false; requirement: string };

/**
 * bubblewrap's own refusal when the kernel will not mount a fresh procfs for
 * the worker's PID namespace. Inside a user namespace the kernel allows that
 * mount only while the parent /proc has no masked or covered paths, and
 * Docker masks several by default (docs/decisions/container-fresh-proc.md).
 */
const FRESH_PROC_REFUSED = /Can't mount proc on \S+: Operation not permitted/;
const FRESH_PROC_REQUIREMENT =
  "the kernel refused the worker a fresh /proc because the parent /proc has masked or covered paths;" +
  " in Docker, run the container with --security-opt systempaths=unconfined";

export interface WorkerHostProbeOptions {
  /** Trusted database parent for the ownership sentinel; never supplied by repository content. */
  identitySentinelDirectory?: string;
  profile?: "governed" | "strict";
  /** Also establish the restricted envelope: a private network namespace and an explicit read envelope. */
  restricted?: boolean;
  /**
   * Also mount a private runtime-state tmpfs of this many bytes behind the
   * start gate, and check its size from inside (#1625). Needs bubblewrap 0.7
   * or later for `--size`.
   */
  stateBytes?: number;
  /**
   * Also mount the worker's `/tmp` as a private tmpfs of this many bytes
   * behind the start gate, and check its size from inside (#1703). Needs
   * bubblewrap 0.7 or later for `--size`.
   */
  turnTempBytes?: number;
}

/** bubblewrap before 0.7 does not know `--size`. */
const NO_TMPFS_SIZE = /--size/;
/** Brains whose ordinary worker boundary a real probe has proven in this process. */
const proven = new Set<string>();
const verifiedIdentities = new Map<string, { helper: string; workerUid: number }>();

/** Facts from actual successful qualification, never a configured or inferred UID. */
export function verifiedWorkerIdentity(
  brainPath: string,
): { identity: "separate_uid"; workerUid: number } | undefined {
  const helper = workerIdentityHelper();
  if (!helper) return undefined;
  const verified = verifiedIdentities.get(realpathSync(brainPath));
  return verified?.helper === helper
    ? { identity: "separate_uid", workerUid: verified.workerUid }
    : undefined;
}

/**
 * Whether a real probe has passed for this brain in this process. The host
 * execution boundary (#1648) holds from the first pass on: a host that can
 * run a governed turn never again evaluates the brain's code itself.
 */
export function workerHostProven(brainPath: string): boolean {
  try {
    return proven.has(realpathSync(brainPath));
  } catch {
    return false;
  }
}

/** Runs the real launcher before each turn; a version/OS check is insufficient. */
export function probeWorkerHost(
  brainPath: string,
  options: WorkerHostProbeOptions = {},
): WorkerHostProbe {
  return runWorkerStepsSync(probeWorkerHostSteps(brainPath, options));
}

/**
 * The same probe, awaiting the probe worker instead of blocking the event
 * loop: a loaded host can take seconds to start it (#2416).
 */
export function probeWorkerHostAsync(
  brainPath: string,
  options: WorkerHostProbeOptions = {},
): Promise<WorkerHostProbe> {
  return runWorkerStepsAsync(probeWorkerHostSteps(brainPath, options));
}

function* probeWorkerHostSteps(
  brainPath: string,
  options: WorkerHostProbeOptions,
): WorkerSteps<WorkerHostProbe> {
  let fixture: string | undefined;
  let relayDir: string | undefined;
  let identitySentinel: string | undefined;
  let verifiedWorkerUid: number | undefined;
  let identityRelay: ReturnType<typeof Bun.spawn> | undefined;
  let privateRelay: ReturnType<typeof Bun.serve> | undefined;
  try {
    if (process.platform !== "linux") throw new Error("Linux namespaces are required");
    brainPath = realpathSync(brainPath);
    const identityHelper = workerIdentityHelper();
    if (identityHelper) {
      identitySentinel = mkdtempSync(
        join(options.identitySentinelDirectory ?? brainPath, ".worker-identity-sentinel-"),
      );
      chmodSync(identitySentinel, 0o700);
      writeFileSync(join(identitySentinel, "sentinel"), "Odysseus: private server bytes.\n", {
        mode: 0o600,
      });
    }
    // The host owns this disposable sentinel on the configured brain filesystem.
    // Even a broken launcher can only change these newly minted fixture bytes.
    fixture = mkdtempSync(join(brainPath, ".worker-host-probe-"));
    if (identityHelper) chmodSync(fixture, 0o2770);
    const target = join(fixture, "sentinel");
    const golden = "Odysseus: authoritative bytes.\n";
    writeFileSync(target, golden);
    const writableTarget = join(fixture, "writable");
    const sandbox: WorkerSandbox | undefined =
      options.profile && !options.restricted
        ? {
            brain: brainPath,
            restricted: false,
            profile: options.profile,
            areas: [],
            scratchAliasesRemoved: [],
            protection: {
              ancestors: [normalize(fixture.slice(brainPath.length + 1))],
              paths: [
                {
                  rel: target.slice(brainPath.length + 1),
                  reason: "probe sentinel",
                  mode: "read_only",
                },
              ],
            },
            readPaths: [process.execPath, ...(identitySentinel ? [identitySentinel] : [])],
          }
        : undefined;
    let restricted: RestrictedEnvelope | undefined;
    if (options.restricted || identityHelper) {
      relayDir = createPrivateSocketDirectory(
        join(identityHelper ? realpathSync(tmpdir()) : tmpdir(), "brain-inference-probe-"),
        Boolean(identityHelper),
      );
      if (options.restricted)
        restricted = {
          readPaths: [process.execPath, ...(identitySentinel ? [identitySentinel] : [])],
          inferenceDir: relayDir,
        };
      if (identityHelper) {
        const python = ["/usr/bin/python3", "/bin/python3"].find(existsSync);
        if (!python) throw new WorkerHostError("worker_identity_requires_system_python");
        identityRelay = Bun.spawn(
          [
            python,
            "-I",
            "-S",
            "-c",
            "import os,socket,sys\ns=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)\ns.bind(sys.argv[1]);os.chmod(sys.argv[1],0o660);s.listen(1)\nready=os.open(sys.argv[1]+'.ready',os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600);os.close(ready)\nc,_=s.accept();c.recv(4096);c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 6\\r\\nConnection: close\\r\\n\\r\\nithaca');c.close();s.close()",
            join(relayDir, "relay.sock"),
          ],
          { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        const relayDeadline = Date.now() + STATE_SETUP_MS;
        while (!existsSync(join(relayDir, "relay.sock.ready"))) {
          if (Date.now() >= relayDeadline)
            throw new WorkerHostError("worker_identity_relay_probe_unavailable");
          yield* workerStepSleep(1);
        }
        const directoryInfo = lstatSync(relayDir),
          socketInfo = lstatSync(join(relayDir, "relay.sock"));
        if (
          realpathSync(relayDir) !== relayDir ||
          !directoryInfo.isDirectory() ||
          directoryInfo.uid !== process.getuid!() ||
          directoryInfo.gid !== process.getgid!() ||
          (directoryInfo.mode & 0o7777) !== 0o750 ||
          !conformingPrivateSocket(socketInfo, true)
        ) {
          throw new WorkerHostError("worker_identity_relay_probe_invalid");
        }
        if (sandbox)
          (sandbox as { readPaths: readonly string[] }).readPaths = [
            ...sandbox.readPaths!,
            relayDir,
          ];
      } else {
        privateRelay = Bun.serve({
          unix: join(relayDir, "relay.sock"),
          fetch: () => new Response("ithaca"),
        });
        chmodSync(join(relayDir, "relay.sock"), 0o600);
      }
    }
    // The worker must see each rlimit the plan sets, as its hard limit (#1660).
    const limits = launchLimits({});
    const rows = {
      processes: "Max processes",
      data: "Max data size",
      file_size: "Max file size",
      open_files: "Max open files",
    };
    const expected = limits.rlimits.map(({ limit, value }) => [rows[limit], value] as const);
    const program = `import {writeFileSync,readFileSync,existsSync} from "node:fs";
      const table=readFileSync("/proc/self/limits","utf8").split("\\n");
      ${
        identitySentinel
          ? `if(process.getuid()===0||process.getuid()===${process.getuid?.()}) process.exit(8);
      let privateDenied=false;try{readFileSync(${JSON.stringify(join(identitySentinel, "sentinel"))})}catch(error){privateDenied=error.code==='EACCES'}
      if(!privateDenied)process.exit(9);`
          : ""
      }
      ${
        identityHelper
          ? `const relayResponse=await fetch('http://relay/probe',{unix:${JSON.stringify(options.restricted ? `${WORKER_INFERENCE_DIR}/relay.sock` : join(relayDir!, "relay.sock"))}});
      if(relayResponse.status!==200||await relayResponse.text()!=='ithaca')process.exit(10);`
          : ""
      }
      for(const [row,value] of ${JSON.stringify(expected)}){
        const fields=(table.find(l=>l.startsWith(row))??"").slice(row.length).trim().split(/\\s+/);
        if(fields[0]!==String(value)||fields[1]!==String(value)) process.exit(5);
      }
      let denied=false; try {writeFileSync(${JSON.stringify(target)},"changed")} catch {denied=true}
      const scratch=process.env.BRAIN_WORKER_SCRATCH+"/positive";
      writeFileSync(scratch,"Odysseus: scratch works.");
      if(!denied || readFileSync(scratch,"utf8")!=="Odysseus: scratch works.") process.exit(1);
      ${options.profile === "governed" && !options.restricted ? `writeFileSync(${JSON.stringify(writableTarget)},"Odysseus: governed works.");` : ""}
      ${options.profile === "strict" && !options.restricted ? `let strictDenied=false;try{writeFileSync(${JSON.stringify(writableTarget)},'unexpected')}catch(error){strictDenied=error.code==='EROFS'}if(!strictDenied)process.exit(11);` : ""}
      ${
        options.restricted
          ? `const links=readFileSync("/proc/net/dev","utf8").split("\\n").slice(2).map(l=>l.split(":")[0].trim()).filter(Boolean);
      if(links.join()!=="lo") process.exit(2);
      if(!existsSync(${JSON.stringify(WORKER_INFERENCE_DIR)})) process.exit(4);`
          : ""
      }
      ${
        options.stateBytes !== undefined
          ? `const state=require("node:fs").statfsSync(${JSON.stringify(WORKER_STATE)});
      if(state.type!==${TMPFS_MAGIC}||state.blocks*state.bsize!==${Number(options.stateBytes)}) process.exit(6);
      writeFileSync(${JSON.stringify(`${WORKER_STATE}/identity-positive`)},'ithaca');
      if(readFileSync(${JSON.stringify(`${WORKER_STATE}/identity-positive`)},'utf8')!=='ithaca')process.exit(6);`
          : ""
      }
      ${
        options.turnTempBytes !== undefined
          ? `const temp=require("node:fs").statfsSync(${JSON.stringify(TURN_TEMP_ROOT)});
      if(temp.type!==${TMPFS_MAGIC}||temp.blocks*temp.bsize!==${Number(options.turnTempBytes)}) process.exit(7);`
          : ""
      }
      console.log("worker-boundary-pass");`;
    // The probe starts outside the brain and loads no `.env`: the brain's own
    // `bunfig.toml` or `.env` must never decide whether the boundary holds (#1648).
    const probeCommand = [
      "/bin/sh",
      "-c",
      'cd / && exec "$0" --no-env-file -e "$1"',
      process.execPath,
      program,
    ];
    const boot = workerBootstrap({
      brainPath,
      command: probeCommand,
      env: {},
      restricted,
      limits,
      sandbox,
      ...(options.stateBytes !== undefined ? { stateBytes: options.stateBytes } : {}),
      ...(options.turnTempBytes !== undefined ? { turnTempBytes: options.turnTempBytes } : {}),
    });

    const pipes = yield* createWorkerPipesSteps();
    let broker: ReturnType<typeof prepareWorkerIdentity> | undefined;
    try {
      // Opens the start gate up front; the probe has nothing to copy in.
      let child: { exitCode: number | null };
      if (identityHelper) {
        const { payload } = boot;
        if (!sandbox && !restricted) {
          // Only this minted qualification channel is restored over private /tmp.
          // Do not route it through installed-package closure discovery or change
          // the no-profile ordinary worker into a governed/strict envelope.
          const bwrapIndex = payload.argv.indexOf(Bun.which("bwrap")!);
          const separator = bwrapIndex < 0 ? -1 : payload.argv.indexOf("--", bwrapIndex);
          if (separator < 0 || !relayDir)
            throw new WorkerHostError("worker_identity_relay_probe_invalid");
          payload.argv.splice(separator, 0, "--ro-bind", relayDir, relayDir);
        }
        broker = withIdentity(boot, identityHelper, probeCommand, options);
        const supervisor = Bun.spawn(boot.command, {
          env: boot.env,
          stdin: pipes.child[0],
          stdout: pipes.child[1],
          stderr: pipes.child[2],
        });
        const deadline = Date.now() + 10_000;
        verifiedWorkerUid = (yield* broker.readySteps(supervisor.pid, deadline)).workerUid;
        yield* broker.requestSteps("release");
        writeSync(pipes.parent[0], STATE_GATE_OPEN);
        for (;;) {
          const result = yield* broker.requestSteps<{
            exited: boolean;
            code: number | null;
            failure?: string;
          }>("status");
          if (result.failure)
            throw new WorkerHostError(`worker_identity_supervision_failed: ${result.failure}`);
          if (result.exited) {
            child = { exitCode: result.code };
            break;
          }
          if (Date.now() >= deadline) throw new WorkerHostError("worker_identity_probe_timed_out");
          yield* workerStepSleep(10);
        }
        yield* broker.closeSteps();
        broker = undefined;
      } else {
        if (gated(options)) writeSync(pipes.parent[0], STATE_GATE_OPEN);
        child = yield* workerStepSpawn(boot.command, {
          env: boot.env,
          stdin: pipes.child[0],
          stdout: pipes.child[1],
          stderr: pipes.child[2],
          timeout: 5_000,
        });
      }
      pipes.closeChild();
      pipes.closeInput();
      const output = readFileSync(pipes.parent[1], "utf8");
      const errors = readFileSync(pipes.parent[2], "utf8");
      if (
        child.exitCode !== 0 ||
        output.trim() !== "worker-boundary-pass" ||
        readFileSync(target, "utf8") !== golden ||
        (options.profile === "governed" &&
          !options.restricted &&
          (!existsSync(writableTarget) ||
            readFileSync(writableTarget, "utf8") !== "Odysseus: governed works."))
      ) {
        const detail = errors.trim().slice(0, 400);
        const filesystemRefusal = workerFilesystemFilterRefusal(errors);
        if (filesystemRefusal) throw new WorkerHostError(filesystemRefusal);
        if (FRESH_PROC_REFUSED.test(errors))
          throw new Error(`${FRESH_PROC_REQUIREMENT} (${detail})`);
        if (gated(options) && NO_TMPFS_SIZE.test(errors)) {
          throw new Error(
            `bubblewrap 0.7 or later, for the worker's size-limited tmpfs mounts (${detail})`,
          );
        }
        const what =
          child.exitCode === 2
            ? "a private network namespace with only loopback"
            : child.exitCode === 4
              ? "the inference relay mount"
              : child.exitCode === 5
                ? "the worker's resource limits (prlimit)"
                : child.exitCode === 6
                  ? "a private, size-limited runtime-state tmpfs"
                  : child.exitCode === 7
                    ? "a private, size-limited turn-temp /tmp"
                    : child.exitCode === 8
                      ? "worker_identity_wrong_uid"
                      : child.exitCode === 9
                        ? "worker_identity_private_sentinel_readable"
                        : child.exitCode === 10
                          ? "worker_identity_relay_unreachable"
                          : child.exitCode === 11
                            ? "worker_identity_strict_brain_writable"
                            : "bubblewrap namespaces, read-only brain, writable scratch or pipe/descriptor validation";
        throw new Error(`${what} failed (${detail})`);
      }
    } finally {
      try {
        if (broker) yield* broker.closeSteps();
      } finally {
        pipes.cleanup();
      }
    }
    if (!options.restricted) proven.add(brainPath);
    if (identityHelper && verifiedWorkerUid !== undefined)
      verifiedIdentities.set(brainPath, { helper: identityHelper, workerUid: verifiedWorkerUid });
    return {
      ok: true,
      ...(verifiedWorkerUid === undefined
        ? {}
        : { identity: "separate_uid" as const, workerUid: verifiedWorkerUid }),
    };
  } catch (error) {
    verifiedIdentities.delete(brainPath);
    return {
      ok: false,
      requirement:
        error instanceof WorkerHostError
          ? error.requirement
          : error instanceof Error
            ? error.message
            : String(error),
    };
  } finally {
    if (fixture) rmSync(fixture, { recursive: true, force: true });
    identityRelay?.kill("SIGKILL");
    privateRelay?.stop(true);
    if (relayDir) rmSync(relayDir, { recursive: true, force: true });
    if (identitySentinel) rmSync(identitySentinel, { recursive: true, force: true });
  }
}

/** Concrete probe object permits test spies, with no production disable flag. */
export const workerHostBoundary = {
  probe: probeWorkerHost,
  /**
   * The probe for a caller that can await it. A replaced `probe` answers
   * here too, so one test double stands in for both forms.
   */
  async probeAsync(
    brainPath: string,
    options: WorkerHostProbeOptions = {},
  ): Promise<WorkerHostProbe> {
    return workerHostBoundary.probe === probeWorkerHost
      ? probeWorkerHostAsync(brainPath, options)
      : workerHostBoundary.probe(brainPath, options);
  },
};
function requiredWorkerHost(probe: () => WorkerHostProbe): Extract<WorkerHostProbe, { ok: true }> {
  let result: WorkerHostProbe;
  try {
    result = probe();
  } catch (error) {
    if (error instanceof WorkerHostError) throw error;
    throw new WorkerHostError(error instanceof Error ? error.message : String(error));
  }
  if (!result.ok) throw new WorkerHostError(result.requirement);
  return result;
}
export function requireWorkerHost(
  brainPath: string,
  options: WorkerHostProbeOptions = {},
): Extract<WorkerHostProbe, { ok: true }> {
  return requiredWorkerHost(() => workerHostBoundary.probe(brainPath, options));
}
/** `requireWorkerHost` for a caller that can await the probe (#2416). */
export async function requireWorkerHostAsync(
  brainPath: string,
  options: WorkerHostProbeOptions = {},
): Promise<Extract<WorkerHostProbe, { ok: true }>> {
  let result: WorkerHostProbe;
  try {
    result = await workerHostBoundary.probeAsync(brainPath, options);
  } catch (error) {
    return requiredWorkerHost(() => {
      throw error;
    });
  }
  return requiredWorkerHost(() => result);
}

/**
 * The read envelope a restricted worker needs to run code that lives in
 * installed packages: the Bun runtime, every `node_modules` directory on each
 * entry's ancestor chain, the targets of linked workspace packages in them,
 * and each entry's own package. No sibling file of an install root (for
 * example an `.env` beside `node_modules`) and no home directory is included.
 */
let egressWorkerRuntime: readonly string[] | undefined;
/**
 * The egress wrapper's read envelope: this server's runtime and its egress
 * entry, both fixed for the life of the process, so the install is walked
 * once (#4861). Each call returns its own array.
 */
export function egressWorkerReadPaths(): string[] {
  return [
    ...(egressWorkerRuntime ??= restrictedReadPaths([
      process.execPath,
      Bun.resolveSync("./egress-worker-entry", import.meta.dir),
    ])),
  ];
}

export function restrictedReadPaths(entries: readonly string[]): string[] {
  const paths = new Set<string>([realpathSync(process.execPath)]);
  for (const entry of entries) {
    const real = realpathSync(entry);
    let dir = dirname(real);
    let owner: string | undefined;
    for (;;) {
      if (!owner && existsSync(join(dir, "package.json"))) owner = dir;
      const modules = join(dir, "node_modules");
      if (existsSync(modules) && lstatSync(modules).isDirectory()) {
        paths.add(realpathSync(modules));
        for (const name of readdirSync(modules)) {
          const entries =
            name.startsWith("@") && lstatSync(join(modules, name)).isDirectory()
              ? readdirSync(join(modules, name)).map((child) => join(modules, name, child))
              : [join(modules, name)];
          for (const path of entries)
            if (lstatSync(path).isSymbolicLink() && existsSync(path)) paths.add(realpathSync(path));
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    paths.add(owner ?? real);
    // Retain the installed entry's spelling and any aliased package ancestor
    // too. Its canonical closure alone cannot execute a name hidden by /tmp.
    paths.add(normalize(entry));
    for (let named = dirname(normalize(entry)); named !== "/"; named = dirname(named)) {
      if (paths.has(realpathSync(named))) paths.add(named);
    }
  }
  return [...paths];
}
