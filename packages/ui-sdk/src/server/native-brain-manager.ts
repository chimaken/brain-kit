/**
 * Host-only Btrfs broker for one explicitly provisioned finite store (#1790).
 * Run in a separate trusted service, never in the app or an agent worker.
 * It cannot format, resize, execute repository code or accept caller host paths.
 * Its fixed staging operation mounts one bounded private trusted OverlayFS.
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  constants,
  openSync,
  closeSync,
  fsyncSync,
  fstatSync,
  writeFileSync,
  readFileSync,
  renameSync,
  lstatSync,
  statSync,
  mkdirSync,
  chmodSync,
  chownSync,
  readdirSync,
  realpathSync,
  existsSync,
  unlinkSync,
  rmSync,
  ftruncateSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  nativeCheckpointId,
  nativeManagerRequest,
  nativeManagerFrame,
  NativeBrainManagerError,
  NATIVE_CONTROL_BYTES,
  NATIVE_DATA_CHUNK_BYTES,
  NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
  NATIVE_MANAGER_MAX_DELTA_BYTES,
  NATIVE_REQUEST_BYTES,
  type NativeCheckpoint,
  type NativeManagerReady,
  type NativeManagerRequest,
  type NativeRecoveryRecord,
  type NativeTurnTree,
} from "./native-brain-manager-protocol.js";
import { NATIVE_TREE_REMOVAL, nativeTurnTreeReaders } from "./native-turn-trees.js";
import { startNativeStage } from "./native-brain-stage.js";
import { parseProcStat } from "./proc-identity.js";
import { randomUUID } from "node:crypto";
import {
  nativeCheckpointReaderPath,
  startNativeCheckpointRead,
} from "./native-checkpoint-reader.js";
import { recoverNativeIntents } from "./native-intent-recovery.js";
import { recordNativeRecoveryFailure } from "./native-recovery-diagnostics.js";
import { NativeRecoveryIndex } from "./native-recovery-index.js";
import {
  createNativeReferencePool,
  validateNativeReferencePoolConfig,
  type NativeReferencePool,
  type NativeReferencePoolConfig,
} from "./native-reference-pool.js";
import {
  createNativeIdentityInspector,
  type NativeInspection,
} from "./native-identity-inspector.js";

const BTRFS = "/usr/bin/btrfs",
  PYTHON = "/usr/bin/python3",
  FALLOCATE = "/usr/bin/fallocate";
const ENV = Object.freeze({ PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" });
const BTRFS_MAGIC = 0x9123683e;
/** Interval between transaction-thread wakes while a deleted root awaits its cleaner. */
const RECLAIM_WAKE_MS = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export interface NativeBrainManagerConfig {
  /** Root-owned mount of the configured Btrfs device's top-level tree. */
  storePath: string;
  devicePath: string;
  fsid: string;
  /** Fixed existing store/brain root identity, independent of paths/inodes. */
  brainUuid: string;
  socketPath: string;
  appGid: number;
  /** Fixed app identity and existing configured output-staging bounds. */
  appUid?: number;
  /** Fixed identity used by the configured worker identity helper; never caller-selected. */
  workerUid?: number;
  stageAllowanceBytes?: number;
  stageBudgetBytes?: number;
  capacityBytes: number;
  recoveryReserveBytes: number;
  operationTimeoutMs?: number;
  maxDeltaBytes?: number;
  /** Optional separate Btrfs reference volume (#2428); no consumer is enabled by configuring it. */
  referencePool?: NativeReferencePoolConfig;
}
/**
 * @internal One timed span of a manager operation (#2915), stamped with
 * `performance.timeOrigin + performance.now()` so another process on the host
 * can align it with its own. `lock_wait` names the operation that held the
 * single operation lock when the wait began; `held` spans the lock itself.
 * `request` numbers one operation's spans.
 */
export interface NativeManagerSpan {
  request: number;
  operation: string;
  phase: string;
  startedAt: number;
  endedAt: number;
  holder?: string | null;
}
export interface NativeBrainManagerOptions {
  /** @internal Diagnostic timing only; called synchronously, so it must be cheap. */
  trace?: (span: NativeManagerSpan) => void;
}
type RootInfo = {
  rootId: string;
  uuid: string;
  parentUuid: string;
  receivedUuid: string;
  transaction: string;
  readOnly: boolean;
  fsid: string;
  devices: number;
};
type Intent = NativeRecoveryRecord & { version: 1; sourceUuid: string };
/** Filesystem block every turn-tree allowance is a whole number of. */
const PAGE = 4096;

export function validateNativeBrainManagerConfig(config: NativeBrainManagerConfig): void {
  for (const key of ["storePath", "devicePath", "socketPath"] as const)
    if (
      !isAbsolute(config[key]) ||
      config[key].includes("\0") ||
      config[key].split("/").includes("..")
    )
      throw new NativeBrainManagerError(
        "invalid",
        `Native manager ${key} must be one absolute fixed path.`,
      );
  if (!UUID.test(config.fsid) || !/^[0-9a-f]{32}$/.test(config.brainUuid))
    throw new NativeBrainManagerError(
      "invalid",
      "Native manager needs fixed filesystem and live-subvolume UUIDs.",
    );
  for (const key of ["capacityBytes", "recoveryReserveBytes"] as const)
    if (!Number.isSafeInteger(config[key]) || config[key] <= 0)
      throw new NativeBrainManagerError(
        "invalid",
        `Native manager ${key} requires an explicit finite positive integer.`,
      );
  for (const [name, value] of [
    ["operationTimeoutMs", config.operationTimeoutMs ?? NATIVE_MANAGER_OPERATION_TIMEOUT_MS],
    ["maxDeltaBytes", config.maxDeltaBytes ?? NATIVE_MANAGER_MAX_DELTA_BYTES],
  ] as const)
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new NativeBrainManagerError(
        "invalid",
        `Native manager ${name} must be a finite positive transport bound.`,
      );
  if (
    config.recoveryReserveBytes >= config.capacityBytes ||
    config.recoveryReserveBytes % 4096 !== 0
  )
    throw new NativeBrainManagerError(
      "invalid",
      "Native manager recovery reserve must be whole pages smaller than the configured capacity.",
    );
  if (!Number.isSafeInteger(config.appGid) || config.appGid < 0)
    throw new NativeBrainManagerError(
      "invalid",
      "Native manager needs an explicit app group identity.",
    );
  if (
    config.workerUid !== undefined &&
    (!Number.isSafeInteger(config.workerUid) ||
      config.workerUid <= 0 ||
      config.workerUid >= 0xffffffff ||
      !Number.isSafeInteger(config.appUid) ||
      config.workerUid === config.appUid)
  )
    throw new NativeBrainManagerError(
      "invalid",
      "Native checkpoint reader requires a fixed nonzero worker UID distinct from its fixed app UID.",
    );
  if (
    [config.appUid, config.stageAllowanceBytes, config.stageBudgetBytes].some(
      (value) => value !== undefined,
    )
  ) {
    if (!Number.isSafeInteger(config.appUid) || config.appUid! < 0 || config.appUid! >= 0xffffffff)
      throw new NativeBrainManagerError("invalid", "Native staging requires a fixed app UID.");
    for (const value of [config.stageAllowanceBytes, config.stageBudgetBytes])
      if (!Number.isSafeInteger(value) || value! <= 0 || value! % 4096 !== 0)
        throw new NativeBrainManagerError(
          "invalid",
          "Native staging requires the explicit finite page-aligned output allowance and aggregate budget.",
        );
    if (config.stageAllowanceBytes! > config.stageBudgetBytes!)
      throw new NativeBrainManagerError(
        "invalid",
        "Native stage allowance exceeds its configured aggregate budget.",
      );
  }
  if (config.referencePool !== undefined)
    validateNativeReferencePoolConfig(config.referencePool, config);
}

const unescapeMount = (text: string) =>
  text.replace(/\\(040|011|012|134)/g, (_all, digits: string) =>
    String.fromCharCode(parseInt(digits, 8)),
  );
/** No nested mount is omitted by the live root's checkpoint. */
export function nativeStoreMount(
  mountinfo: string,
  store: string,
  brain: string,
): { options: string[]; source: string; device: string } {
  const rows = mountinfo
    .trim()
    .split("\n")
    .map((line) => {
      const [left, right] = line.split(" - "),
        fields = left!.split(" "),
        fs = right?.split(" ");
      return {
        device: fields[2] ?? "",
        root: unescapeMount(fields[3] ?? ""),
        path: unescapeMount(fields[4] ?? ""),
        options: [...(fields[5] ?? "").split(","), ...(fs?.[2] ?? "").split(",")],
        type: fs?.[0],
        source: unescapeMount(fs?.[1] ?? ""),
      };
    });
  const mounted = rows.filter((row) => row.path === store);
  if (
    mounted.length !== 1 ||
    mounted[0]!.type !== "btrfs" ||
    mounted[0]!.root !== "/" ||
    !mounted[0]!.options.includes("rw")
  )
    throw new NativeBrainManagerError(
      "unsupported",
      "Provision one read-write top-level Btrfs mount at the configured native store; no directory/full-copy fallback exists.",
    );
  if (rows.some((row) => isWithin(brain, row.path)))
    throw new NativeBrainManagerError(
      "unsupported",
      "The managed brain must not contain nested mounts.",
    );
  return mounted[0]!;
}

function trustedDirectory(path: string, expectedMode?: number): void {
  const entry = lstatSync(path);
  if (
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    entry.uid !== 0 ||
    (entry.mode & 0o022) !== 0 ||
    (expectedMode !== undefined && (entry.mode & 0o777) !== expectedMode)
  )
    throw new NativeBrainManagerError(
      "unsupported",
      `Native manager requires a root-owned protected directory: ${path}`,
    );
}
function trustedAncestors(path: string): void {
  for (let current = path; ; current = dirname(current)) {
    trustedDirectory(current);
    if (current === "/") break;
  }
}
function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}
function plainError(error: unknown): NativeBrainManagerError {
  if (error instanceof NativeBrainManagerError) return error;
  return new NativeBrainManagerError(
    ["ENOSPC", "EDQUOT"].includes(errorCode(error) ?? "") ? "capacity" : "unavailable",
    String(error),
  );
}
async function collect(stream: ReadableStream<Uint8Array>, maximum: number): Promise<Uint8Array> {
  const reader = stream.getReader(),
    pieces: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > maximum)
        throw new NativeBrainManagerError(
          "unavailable",
          "Native manager command output exceeded its bound.",
        );
      pieces.push(item.value);
    }
  } finally {
    await reader.cancel();
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const part of pieces) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export async function createNativeBrainManager(
  config: NativeBrainManagerConfig,
  options: NativeBrainManagerOptions = {},
) {
  validateNativeBrainManagerConfig(config);
  if (process.platform !== "linux" || process.arch !== "x64" || process.geteuid?.() !== 0)
    throw new NativeBrainManagerError(
      "unsupported",
      "Native manager requires the separately qualified trusted Linux x86-64 root service; the app and workers remain unprivileged.",
    );
  const fixed = Object.freeze({
      ...config,
      operationTimeoutMs: config.operationTimeoutMs ?? NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
      maxDeltaBytes: config.maxDeltaBytes ?? NATIVE_MANAGER_MAX_DELTA_BYTES,
    }),
    brain = join(fixed.storePath, "brain"),
    privateRoot = join(fixed.storePath, ".brain-native"),
    state = join(privateRoot, "state"),
    roots = join(privateRoot, "checkpoints"),
    reserve = join(privateRoot, "emergency"),
    stages = join(privateRoot, "stages"),
    trees = join(privateRoot, "trees");
  trustedAncestors(fixed.storePath);
  trustedAncestors(dirname(fixed.socketPath));
  if (realpathSync(fixed.storePath) !== fixed.storePath || isWithin(brain, fixed.socketPath))
    throw new NativeBrainManagerError(
      "unsupported",
      "Native store and socket require protected canonical paths outside the live brain.",
    );
  for (const binary of [BTRFS, PYTHON, FALLOCATE]) {
    const executable = statSync(binary);
    if (!executable.isFile() || executable.uid !== 0 || executable.mode & 0o022)
      throw new NativeBrainManagerError(
        "unsupported",
        `Native manager requires trusted system executable ${binary}.`,
      );
  }
  let closed = false,
    pending = Promise.resolve(),
    active = new Set<AbortController>(),
    backingPath: string | undefined;
  const activeStages = new Map<string, Awaited<ReturnType<typeof startNativeStage>>>();
  const stageReservations = new Map<string, { checkpointId: string; allowanceBytes: number }>();
  const checkpointReaders = new Map<string, { checkpointId: string; close(): Promise<void> }>();
  const checkpointDeletes = new Map<string, Promise<{ id: string; state: "deleted" }>>();
  let stagedBytes = 0;
  /** Live turn trees' allowances (#2911), charged from intent creation until observed reclamation. */
  const treeReservations = new Map<string, number>();
  let treeBytes = 0;
  /** The store filesystem's `major:minor` in mountinfo, for the reader census. */
  let storeDevice = "";
  const trace = options.trace,
    clock = () => performance.timeOrigin + performance.now();
  /** The operation holding the lock, for a traced wait behind it. */
  let holder: string | null = null,
    requests = 0;
  async function acquire(
    signal?: AbortSignal,
    operation: string | null = null,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    if (closed) throw new NativeBrainManagerError("unavailable", "Native manager is closing.");
    let release!: () => void;
    const before = pending;
    pending = new Promise<void>((done) => {
      release = done;
    });
    await before;
    if (closed || signal?.aborted) {
      release();
      signal?.throwIfAborted();
      throw new NativeBrainManagerError("unavailable", "Native manager is closing.");
    }
    if (!trace) return release;
    holder = operation;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holder = null;
      release();
    };
  }
  function spawn(command: string[], signal?: AbortSignal) {
    const controller = new AbortController();
    active.add(controller);
    const stop = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error(
            "Native manager transport operation timeout exceeded; configure operationTimeoutMs for this host workload.",
          ),
        ),
      fixed.operationTimeoutMs,
    );
    let child: ReturnType<typeof Bun.spawn>;
    try {
      controller.signal.throwIfAborted();
      child = Bun.spawn(command, {
        env: ENV,
        cwd: "/",
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      active.delete(controller);
      throw error;
    }
    const kill = () => child.kill("SIGKILL");
    controller.signal.addEventListener("abort", kill, { once: true });
    const finished = child.exited.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      controller.signal.removeEventListener("abort", kill);
      active.delete(controller);
    });
    return { child, finished, signal: controller.signal, kill };
  }
  async function command(
    argv: string[],
    signal?: AbortSignal,
    permitFailure = false,
  ): Promise<{ code: number; text: string; errors: string }> {
    const running = spawn(argv, signal);
    try {
      const [output, errors, code] = await Promise.all([
        collect(running.child.stdout as ReadableStream<Uint8Array>, NATIVE_CONTROL_BYTES),
        collect(running.child.stderr as ReadableStream<Uint8Array>, NATIVE_CONTROL_BYTES),
        running.finished,
      ]);
      if (running.signal.aborted)
        throw new NativeBrainManagerError(
          "unknown",
          `Native manager command was interrupted; reconcile recorded intent. ${String(running.signal.reason)}`,
        );
      const text = new TextDecoder("utf-8", { fatal: true }).decode(output),
        detail = new TextDecoder().decode(errors);
      if (code !== 0 && !permitFailure)
        throw new NativeBrainManagerError(
          /No space left on device|Disk quota exceeded/.test(detail) ? "capacity" : "unavailable",
          `Native command refused: ${detail.trim()}`,
        );
      return { code, text, errors: detail };
    } catch (error) {
      running.kill();
      await running.finished;
      throw error;
    }
  }
  // Btrfs queues a deleted root for its cleaner only once the root's last
  // in-memory reference drops. A reference released after delete's
  // --commit-after wake otherwise waits a whole commit interval (30 s by
  // default) for the next transaction-thread pass, and `subvolume sync` only
  // polls. Waking that thread while waiting reclaims a transiently held root
  // promptly; a retained reference still reaches the unchanged deadline.
  async function syncDeleted(rootId: string, signal?: AbortSignal): Promise<void> {
    let settled = false;
    const sync = command([BTRFS, "subvolume", "sync", fixed.storePath, rootId], signal);
    const done = sync.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // Wakes only accelerate reclamation: their failure never decides the outcome,
    // and one still running is cancelled and reaped once the sync settles.
    const wakes = new AbortController(),
      wakeSignal = signal ? AbortSignal.any([signal, wakes.signal]) : wakes.signal;
    while (!settled) {
      await Promise.race([done, Bun.sleep(RECLAIM_WAKE_MS)]);
      if (settled) break;
      const wake = command([BTRFS, "filesystem", "sync", fixed.storePath], wakeSignal, true).then(
        () => {},
        () => {},
      );
      await Promise.race([done, wake]);
      if (settled) {
        wakes.abort();
        await wake;
      }
    }
    await sync;
  }
  // One interpreter for every identity inspection, instead of a fresh launch per inspection (#2872).
  const inspector = createNativeIdentityInspector({
    python: PYTHON,
    env: ENV,
    timeoutMs: fixed.operationTimeoutMs,
    maximumBytes: NATIVE_CONTROL_BYTES,
  });
  /** The same program, path and refusal a fresh `python3 -I -S -c` launch had through `command`. */
  async function inspection(
    program: NativeInspection,
    path: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await inspector.run(program, path, signal);
    if (result.code !== 0)
      throw new NativeBrainManagerError(
        /No space left on device|Disk quota exceeded/.test(result.errors)
          ? "capacity"
          : "unavailable",
        `Native command refused: ${result.errors.trim()}`,
      );
    return result.text;
  }
  async function inspect(path: string, signal?: AbortSignal): Promise<RootInfo> {
    const info = JSON.parse(await inspection("root", path, signal)) as RootInfo;
    if (
      info.fsid !== fixed.fsid ||
      info.devices !== 1 ||
      !/^[0-9a-f]{32}$/.test(info.uuid) ||
      !/^\d+$/.test(info.rootId) ||
      !/^\d+$/.test(info.transaction) ||
      info.receivedUuid !== "0".repeat(32)
    )
      throw new NativeBrainManagerError(
        "unsupported",
        "Native root identity or single-device store cannot be verified.",
      );
    return info;
  }
  async function qualify(signal?: AbortSignal): Promise<RootInfo> {
    trustedDirectory(fixed.storePath);
    const mount = nativeStoreMount(
      readFileSync("/proc/self/mountinfo", "utf8"),
      fixed.storePath,
      brain,
    );
    storeDevice = mount.device;
    // Btrfs emits enabled sync/async discard in mountinfo; nodiscard itself is omitted.
    if (mount.options.some((option) => option === "discard" || option.startsWith("discard=")))
      throw new NativeBrainManagerError(
        "unsupported",
        "Native managed store requires explicitly disabled discard, including for fully allocated loop backing.",
      );
    const device = statSync(fixed.devicePath, { bigint: true });
    if (!device.isBlockDevice())
      throw new NativeBrainManagerError(
        "unsupported",
        "Configure the actual fixed block device, not a directory or image filename.",
      );
    const major = Number((device.rdev >> 8n) & 0xfffn) + Number((device.rdev >> 32n) & 0xfffff000n),
      minor = Number(device.rdev & 0xffn) + Number((device.rdev >> 12n) & 0xffffff00n);
    const sysDevice = `/sys/dev/block/${major}:${minor}`;
    const devices = readdirSync(`/sys/fs/btrfs/${fixed.fsid}/devices`);
    if (
      devices.length !== 1 ||
      readFileSync(
        join(`/sys/fs/btrfs/${fixed.fsid}/devices`, devices[0]!, "dev"),
        "utf8",
      ).trim() !== `${major}:${minor}` ||
      Number(readFileSync(join(sysDevice, "size"), "utf8")) * 512 !== fixed.capacityBytes
    )
      throw new NativeBrainManagerError(
        "unsupported",
        "The configured capacity must equal the actual sole Btrfs device capacity; resize/autogrow is unsupported.",
      );
    if (major === 7) {
      const backing = readFileSync(join(sysDevice, "loop/backing_file"), "utf8").trim();
      if (!isAbsolute(backing))
        throw new NativeBrainManagerError(
          "unsupported",
          "Native loop backing identity is unavailable in this service namespace.",
        );
      trustedAncestors(dirname(backing));
      const file = lstatSync(backing);
      if (
        !file.isFile() ||
        file.uid !== 0 ||
        file.nlink !== 1 ||
        file.mode & 0o022 ||
        file.size !== fixed.capacityBytes ||
        file.blocks * 512 < file.size
      )
        throw new NativeBrainManagerError(
          "unsupported",
          "Native loop storage requires owned fixed fully allocated non-sparse backing; provision it explicitly with discard disabled.",
        );
      const kernelBacking = JSON.parse(await inspection("loop", fixed.devicePath, signal));
      const backingIdentity = lstatSync(backing, { bigint: true });
      if (
        kernelBacking.device !== String(backingIdentity.dev) ||
        kernelBacking.inode !== String(backingIdentity.ino)
      )
        throw new NativeBrainManagerError(
          "unsupported",
          "Native loop kernel backing identity differs from its owned preallocated file.",
        );
      if (
        Number(readFileSync(join(sysDevice, "loop/offset"), "utf8")) !== 0 ||
        Number(readFileSync(join(sysDevice, "loop/sizelimit"), "utf8")) !== 0
      )
        throw new NativeBrainManagerError(
          "unsupported",
          "Native loop offsets and implicit size limits are unsupported.",
        );
      backingPath = backing;
    }
    const root = await inspect(brain, signal);
    if (root.uuid !== fixed.brainUuid || root.readOnly)
      throw new NativeBrainManagerError(
        "unsupported",
        "The fixed live brain subvolume identity changed or is read-only.",
      );
    if ((await command([BTRFS, "subvolume", "list", "-o", brain], signal)).text.trim())
      throw new NativeBrainManagerError(
        "unsupported",
        "Nested brain subvolumes are unsupported and would be omitted by checkpoints.",
      );
    const quotas = await command([BTRFS, "qgroup", "show", "--raw", fixed.storePath], signal, true);
    if (
      quotas.code === 0 ||
      !/quotas? (?:not|is not) enabled|quota not enabled/i.test(quotas.errors)
    )
      throw new NativeBrainManagerError(
        "unsupported",
        "Native store must have qgroups disabled; absence could not be verified.",
      );
    return root;
  }
  /** A refused startup leaves no interpreter behind. */
  const abandon = (error: unknown): never => {
    void inspector.close();
    throw error;
  };
  try {
    await qualify();
    for (const [path, mode] of [
      [privateRoot, 0o710],
      [state, 0o700],
      [roots, 0o750],
      [stages, 0o710],
      [trees, 0o710],
    ] as const) {
      if (!existsSync(path)) {
        mkdirSync(path, { mode });
        chownSync(path, 0, fixed.appGid);
        chmodSync(path, mode);
      }
      trustedDirectory(path, mode);
    }
  } catch (error) {
    abandon(error);
  }
  const stateFd = (() => {
    try {
      return openSync(state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      return abandon(error);
    }
  })();
  let reserveConsumed = false;
  async function ensureReserve(signal?: AbortSignal) {
    if (!existsSync(reserve)) {
      const fd = openSync(
        reserve,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
    }
    const item = lstatSync(reserve);
    if (!item.isFile() || item.uid !== 0 || item.nlink !== 1 || item.mode & 0o077)
      throw new NativeBrainManagerError(
        "unsupported",
        "Native emergency reserve must be one protected owned file.",
      );
    if (
      item.size !== fixed.recoveryReserveBytes ||
      item.blocks * 512 < fixed.recoveryReserveBytes
    ) {
      await command([FALLOCATE, "--length", String(fixed.recoveryReserveBytes), reserve], signal);
      const fd = openSync(reserve, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    const allocated = lstatSync(reserve);
    if (
      allocated.size !== fixed.recoveryReserveBytes ||
      allocated.blocks * 512 < fixed.recoveryReserveBytes
    )
      throw new NativeBrainManagerError(
        "capacity",
        "Native emergency allocation could not be verified.",
      );
    reserveConsumed = false;
  }
  // A full existing store must still serve release/recovery. Ready/checkpoint refuse until rearmed.
  try {
    await ensureReserve();
  } catch (error) {
    if (plainError(error).code !== "capacity") {
      closeSync(stateFd);
      abandon(error);
    }
    reserveConsumed = true;
  }
  let quarantinedIntents = new Set<string>();
  // Historical unreadable stages cannot refer to a native root created after
  // recovery. Keep that proof local to this lifetime, never infer it at restart.
  const createdAfterRecovery = new Set<string>();
  function readIntent(id: string): Intent | null {
    if (quarantinedIntents.has(id))
      throw new NativeBrainManagerError(
        "unknown",
        "Native intent is quarantined; inspect the host-private recovery diagnostics and repair its authoritative receipt before retrying.",
      );
    const path = join(state, `${id}.json`);
    if (!existsSync(path)) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || info.size > NATIVE_CONTROL_BYTES)
        throw Error("Untrusted native intent.");
      const result = JSON.parse(readFileSync(fd, "utf8")) as Intent;
      if (
        (result.kind !== undefined && result.kind !== "stage" && result.kind !== "tree") ||
        result.version !== 1 ||
        result.id !== id ||
        result.sourceUuid !== fixed.brainUuid ||
        !["creating", "sealed", "deleting", "deleted"].includes(result.state)
      )
        throw Error("Invalid native intent.");
      return result;
    } finally {
      closeSync(fd);
    }
  }
  async function writeIntent(intent: Intent) {
    const destination = join(state, `${intent.id}.json`),
      temporary = join(state, `${intent.id}.tmp`),
      bytes = JSON.stringify(intent);
    if (Buffer.byteLength(bytes) > NATIVE_CONTROL_BYTES)
      throw new NativeBrainManagerError("unavailable", "Native intent exceeded its durable bound.");
    const write = () => {
      if (existsSync(temporary)) unlinkSync(temporary);
      const fd = openSync(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, destination);
      fsyncSync(stateFd);
    };
    try {
      write();
    } catch (error) {
      if (!["ENOSPC", "EDQUOT"].includes(errorCode(error) ?? "")) throw plainError(error);
      // Release actual allocated bytes only for intent/reconciliation, never to admit a worker.
      const fd = openSync(reserve, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        ftruncateSync(fd, 0);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      reserveConsumed = true;
      await command([BTRFS, "filesystem", "sync", fixed.storePath]);
      try {
        write();
      } catch (again) {
        throw plainError(again);
      }
    }
    // The durable intent remains authoritative if indexing is interrupted.
    // Rebuild a failed disposable index before admitting the next operation.
    rememberStage(intent);
    try {
      recoveryIndex.remember(intent.id);
    } catch {
      throw new NativeBrainManagerError(
        "unknown",
        "Native intent is durable but recovery indexing failed; rebuilding from durable intents is unavailable; retry the operation.",
      );
    }
  }
  function rememberStage(intent: Intent): void {
    if (intent.kind === "tree") return rememberTree(intent);
    if (intent.kind !== "stage") return;
    const old = stageReservations.get(intent.id);
    if (old) {
      stagedBytes -= old.allowanceBytes;
      stageReservations.delete(intent.id);
    }
    if (intent.state === "deleted") return;
    const request = intent.stageRequest;
    if (
      !request ||
      !nativeCheckpointId.safeParse(request.checkpointId).success ||
      !/^[0-9a-f]{32}$/.test(request.checkpointUuid) ||
      !Number.isSafeInteger(request.allowanceBytes) ||
      request.allowanceBytes <= 0 ||
      request.allowanceBytes % 4096
    )
      throw new NativeBrainManagerError(
        "unknown",
        "Native stage reservation receipt is incomplete; no new stage admission is authorized.",
      );
    stageReservations.set(intent.id, request);
    stagedBytes += request.allowanceBytes;
    if (!Number.isSafeInteger(stagedBytes))
      throw new NativeBrainManagerError(
        "unknown",
        "Native stage reservation accounting overflowed.",
      );
  }
  function rememberTree(intent: Intent): void {
    const old = treeReservations.get(intent.id);
    if (old !== undefined) {
      treeBytes -= old;
      treeReservations.delete(intent.id);
    }
    if (intent.state === "deleted") return;
    const allowance = intent.treeRequest?.allowanceBytes;
    if (!Number.isSafeInteger(allowance) || allowance! <= 0 || allowance! % PAGE)
      throw new NativeBrainManagerError(
        "unknown",
        "Native turn-tree reservation receipt is incomplete; no new tree admission is authorized.",
      );
    treeReservations.set(intent.id, allowance!);
    treeBytes += allowance!;
    if (!Number.isSafeInteger(treeBytes))
      throw new NativeBrainManagerError(
        "unknown",
        "Native turn-tree reservation accounting overflowed.",
      );
  }
  // Recover bounded stage accounting once at service startup; warm admission
  // never rescans all checkpoint tombstones or any live-brain bytes.
  let recoveredIds: string[] = [];
  try {
    const recovered = recoverNativeIntents(state, join(privateRoot, "recovery-diagnostics"), (id) =>
      rememberStage(readIntent(id)!),
    );
    recoveredIds = recovered.ids;
    quarantinedIntents = recovered.quarantined;
  } catch (error) {
    closeSync(stateFd);
    abandon(error);
  }
  // Persist the exact tmpfs cap independently of the mutable intent, before
  // creating its directory/namespace. Never substitute today's configuration
  // for a historical stage's (possibly larger) bound.
  // A turn tree's allowance is persisted the same way, beside its directory (#2911).
  const allowancePath = (id: string, parent = stages) => join(parent, `${id}.allowance`);
  function syncStages(parent = stages): void {
    const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  function recordStageAllowance(id: string, bytes: number, parent = stages): void {
    const fd = openSync(
      allowancePath(id, parent),
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, String(bytes));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncStages(parent);
  }
  function readStageAllowance(id: string, parent = stages): number {
    const fd = openSync(
      allowancePath(id, parent),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.uid !== 0 ||
        info.nlink !== 1 ||
        info.mode & 0o077 ||
        info.size > 16
      )
        throw Error("Untrusted native stage allowance record");
      const value = readFileSync(fd, "utf8"),
        bytes = Number(value);
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(bytes) || bytes % 4096)
        throw Error("Invalid native stage allowance record");
      return bytes;
    } finally {
      closeSync(fd);
    }
  }
  // No directory proves no stage storage: mkdir precedes namespace setup and
  // rmdir follows confirmed close. Invalid protocol IDs cannot own stages.
  // Otherwise retain that identity's independent cap, even on an lstat error.
  // Legacy/damaged caps remain unknown; never guess or release their charge.
  // The same holds for a quarantined identity's turn tree, charged to tree admission (#2911).
  const quarantinedCharge = (parent: string, label: string): number => {
    let bytes = 0;
    for (const id of quarantinedIntents) {
      if (!nativeCheckpointId.safeParse(id).success) continue;
      try {
        lstatSync(join(parent, id));
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
      }
      try {
        const allowance = readStageAllowance(id, parent);
        // Still validate later records, but Infinity already means unknown, not
        // a new arithmetic overflow attributable to each subsequent identity.
        if (Number.isFinite(bytes)) {
          bytes += allowance;
          if (!Number.isSafeInteger(bytes))
            throw Error("Native quarantine capacity exceeds safe accounting range");
        }
      } catch (error) {
        bytes = Infinity;
        recordNativeRecoveryFailure(join(privateRoot, "recovery-diagnostics"), id, label, error);
      }
    }
    return bytes;
  };
  const quarantinedStageBytes = quarantinedCharge(
    stages,
    "native-brain-manager.recoverStageAllowance",
  );
  const quarantinedTreeBytes = quarantinedCharge(
    trees,
    "native-brain-manager.recoverTreeAllowance",
  );
  // This one-time rebuild remains O(history). The private in-memory B-tree
  // is disposable; neither its loss nor a lost reply retires an identity.
  const recoveryIndex = (() => {
    try {
      return new NativeRecoveryIndex(
        recoveredIds,
        () => {
          const ids = readdirSync(state)
            .filter((name) => name.endsWith(".json"))
            .map((name) => name.slice(0, -5));
          for (const id of ids)
            if (!nativeCheckpointId.safeParse(id).success && !quarantinedIntents.has(id))
              throw new NativeBrainManagerError(
                "unknown",
                "Native state contains an unrecognized identity.",
              );
          return ids.filter((id) => nativeCheckpointId.safeParse(id).success);
        },
        (error, log) =>
          recordNativeRecoveryFailure(
            join(privateRoot, "recovery-diagnostics"),
            "recovery-index",
            "native-brain-manager.writeIntent",
            error,
            log,
          ),
      );
    } catch (error) {
      closeSync(stateFd);
      return abandon(error);
    }
  })();
  // The pool qualifies independently: its refusal never blocks brain status or recovery.
  let referencePool: NativeReferencePool | undefined;
  if (fixed.referencePool) {
    try {
      referencePool = await createNativeReferencePool({
        pool: validateNativeReferencePoolConfig(fixed.referencePool, fixed),
        appGid: fixed.appGid,
        command,
        brain: { storePath: fixed.storePath, fsid: fixed.fsid, privatePaths: [privateRoot] },
      });
    } catch (error) {
      recoveryIndex.close();
      closeSync(stateFd);
      abandon(error);
    }
  }
  const pool = () => {
    if (!referencePool)
      throw new NativeBrainManagerError(
        "unsupported",
        "No reference pool volume is configured for this native manager.",
      );
    return referencePool;
  };
  const rootPath = (id: string) => join(roots, id);
  async function verifyOwned(intent: Intent, signal?: AbortSignal): Promise<NativeCheckpoint> {
    if (intent.kind !== undefined)
      throw new NativeBrainManagerError(
        "invalid",
        "A staged namespace or turn tree is not a native checkpoint identity.",
      );
    const info = await inspect(rootPath(intent.id), signal);
    if (
      !info.readOnly ||
      info.parentUuid !== fixed.brainUuid ||
      (intent.checkpoint &&
        (info.uuid !== intent.checkpoint.uuid ||
          info.rootId !== intent.checkpoint.rootId ||
          info.transaction !== intent.checkpoint.transaction))
    )
      throw new NativeBrainManagerError(
        "unknown",
        "Recorded checkpoint native identity or immutability changed; no deletion or use is authorized.",
      );
    return {
      id: intent.id,
      sourceUuid: info.parentUuid,
      path: rootPath(intent.id),
      fsid: fixed.fsid,
      rootId: info.rootId,
      uuid: info.uuid,
      transaction: info.transaction,
      readOnly: true,
    };
  }
  async function reconcile(intent: Intent, signal?: AbortSignal): Promise<Intent> {
    if (intent.kind !== undefined || checkpointDeletes.has(intent.id)) return intent;
    if (intent.state === "creating" && existsSync(rootPath(intent.id))) {
      const checkpoint = await verifyOwned(intent, signal);
      intent = { ...intent, state: "sealed", checkpoint };
      await writeIntent(intent);
    }
    if (intent.state === "deleting" && !existsSync(rootPath(intent.id))) {
      if (!intent.checkpoint)
        throw new NativeBrainManagerError(
          "unknown",
          "Deletion intent lacks its native root identity.",
        );
      await syncDeleted(intent.checkpoint.rootId, signal);
      intent = { ...intent, state: "deleted" };
      await writeIntent(intent);
    }
    return intent;
  }
  function stagingRecoveryRefusal(allowance: number): string | undefined {
    // Status is read at server boot, so the owner restarts both after a repair.
    const restart =
      "then restart the native manager and the server. Waiting for another conversation will not resolve it.";
    if (!Number.isFinite(quarantinedStageBytes))
      return (
        "Native output staging is blocked: a quarantined stage's storage size is unknown. " +
        `Inspect the host-private recovery diagnostics and restore that stage's allowance record from proof of its original size, ${restart}`
      );
    if (
      quarantinedStageBytes > 0 &&
      fixed.stageBudgetBytes !== undefined &&
      quarantinedStageBytes + allowance > fixed.stageBudgetBytes
    )
      return (
        "Native output staging is blocked: quarantined stage storage leaves too little budget for this request. " +
        `Inspect the host-private recovery diagnostics and repair the stage's receipt or confirm its storage is removed, ${restart}`
      );
    return undefined;
  }
  async function ready(signal?: AbortSignal): Promise<NativeManagerReady> {
    const identity = await qualify(signal);
    await ensureReserve(signal);
    const { statfsSync } = await import("node:fs"),
      space = statfsSync(fixed.storePath);
    if (space.type !== BTRFS_MAGIC)
      throw new NativeBrainManagerError("unsupported", "Native store filesystem type changed.");
    return {
      brainPath: brain,
      brainUuid: identity.uuid,
      brainRootId: identity.rootId,
      privatePaths: [
        ...new Set([
          privateRoot,
          dirname(fixed.socketPath),
          fixed.devicePath,
          ...(backingPath ? [backingPath] : []),
          ...(referencePool?.privatePaths ?? []),
        ]),
      ],
      fsid: fixed.fsid,
      capacityBytes: fixed.capacityBytes,
      availableBytes: space.bavail * space.bsize,
      recoveryReserveBytes: fixed.recoveryReserveBytes,
      reserveAllocatedBytes: lstatSync(reserve).blocks * 512,
      ...(quarantinedIntents.size
        ? {
            recovery: {
              quarantinedIntents: quarantinedIntents.size,
              stagingRefusal: stagingRecoveryRefusal(fixed.stageAllowanceBytes ?? 0),
              stagingChargedBytes: Number.isSafeInteger(stagedBytes + quarantinedStageBytes)
                ? stagedBytes + quarantinedStageBytes
                : null,
              diagnosticsPath: join(privateRoot, "recovery-diagnostics"),
            },
          }
        : {}),
    };
  }
  async function run(request: NativeManagerRequest, signal?: AbortSignal): Promise<Response> {
    nativeManagerRequest.parse(request);
    const operation = request.operation,
      waited = trace ? clock() : 0,
      behind = holder,
      id = ++requests;
    const step = trace
      ? (phase: string) => {
          const startedAt = clock();
          return () => trace({ request: id, operation, phase, startedAt, endedAt: clock() });
        }
      : undefined;
    const locked = await acquire(signal, operation);
    if (trace)
      trace({
        request: id,
        operation,
        phase: "lock_wait",
        startedAt: waited,
        endedAt: clock(),
        holder: behind,
      });
    // A streamed send keeps the lock until it ends; `sending` times that part.
    const held = step?.("held");
    let sending: (() => void) | undefined;
    const release = held
      ? () => {
          sending?.();
          sending = undefined;
          held();
          locked();
        }
      : locked;
    let handedToStream = false,
      end: (() => void) | undefined;
    try {
      if (request.operation === "release" && checkpointDeletes.has(request.id)) {
        handedToStream = true;
        release();
        return Response.json(await checkpointDeletes.get(request.id)!);
      }
      if (request.operation === "ready") return Response.json(await ready(signal));
      if (!request.operation.startsWith("pool") && request.operation !== "listPoolRecovery")
        recoveryIndex.ensureAvailable();
      if (request.operation === "poolStatus") return Response.json(await pool().status(signal));
      if (request.operation === "poolGrowth") return Response.json(await pool().growth(signal));
      if (request.operation === "poolCreate")
        return Response.json(await pool().create(request, signal));
      if (request.operation === "poolSeal")
        return Response.json(await pool().seal(request.id, signal));
      if (request.operation === "poolRelease") {
        if ([...checkpointReaders.values()].some((reader) => reader.checkpointId === request.id))
          throw new NativeBrainManagerError(
            "unavailable",
            "Close the checkpoint's active fixed-reader handle before releasing it.",
          );
        return Response.json(await pool().release(request.id, signal));
      }
      if (request.operation === "listPoolRecovery")
        return Response.json(pool().list(request.after));
      if (request.operation === "poolPublish")
        return Response.json(await pool().publish(request, signal));
      if (request.operation === "poolUnpublish") return Response.json(pool().unpublish(request));
      if (request.operation === "poolView") return Response.json(pool().viewOpen(request.view));
      if (request.operation === "poolWithdraw")
        return Response.json(await pool().withdraw(request.id, signal));
      if (request.operation === "poolCheckpoint")
        return Response.json(await pool().checkpoint(request, signal));
      if (request.operation === "poolAccessOpen")
        return Response.json(pool().accessOpen(request.access));
      if (request.operation === "poolAccess")
        return Response.json(await pool().grant(request, signal));
      if (request.operation === "poolPark")
        return Response.json(await pool().park(request.id, signal, request.expectedAccess));
      if (request.operation === "poolAccessClose")
        return Response.json(await pool().accessClose(request.access, signal));
      if (request.operation === "poolDelta") {
        const roots = await pool().deltaRoots(request.from, request.to, signal);
        const response = sendDelta(roots.from, roots.to, signal, release);
        handedToStream = true;
        return response;
      }
      if (request.operation === "cancelCheckpointRead") {
        const reader = checkpointReaders.get(request.id);
        if (reader) await reader.close();
        return Response.json({ id: request.id, closed: true });
      }
      if (request.operation === "readStage") {
        if (fixed.workerUid === undefined || fixed.appUid === undefined)
          throw new NativeBrainManagerError(
            "unsupported",
            "Configure the fixed worker identity before private stage reads.",
          );
        if (checkpointReaders.size >= 8)
          throw new NativeBrainManagerError("unavailable", "Native reader slots are busy.");
        const intent = readIntent(request.id),
          handle = activeStages.get(request.id);
        if (!intent || intent.kind !== "stage" || intent.state !== "sealed" || !handle)
          throw new NativeBrainManagerError(
            "unavailable",
            "Stage reading requires one active manager-owned stage.",
          );
        const maximum = Math.min(
          request.maximum,
          request.action === "file" ? handle.stage.allowanceBytes : fixed.maxDeltaBytes,
        );
        const id = randomUUID(),
          token = randomUUID(),
          socketPath = nativeCheckpointReaderPath(fixed.socketPath, id);
        const reader = await handle.read(
          {
            id,
            token,
            socketPath,
            request: { action: request.action, path: request.path, maximum },
          },
          signal,
        );
        const close = async () => {
          try {
            await reader.close();
          } finally {
            checkpointReaders.delete(id);
          }
        };
        checkpointReaders.set(id, { checkpointId: handle.stage.checkpointId, close });
        if (signal?.aborted) {
          await close();
          signal.throwIfAborted();
        }
        return Response.json({ id, token, socketPath, workerUid: fixed.workerUid, maximum });
      }
      if (request.operation === "readCheckpoint" || request.operation === "poolReadCheckpoint") {
        if (fixed.workerUid === undefined || fixed.appUid === undefined)
          throw new NativeBrainManagerError(
            "unsupported",
            "Configure the native manager's fixed workerUid to match the qualified identity helper before private checkpoint reads.",
          );
        if (checkpointReaders.size >= 8)
          throw new NativeBrainManagerError(
            "unavailable",
            "Native checkpoint reader slots are busy.",
          );
        let checkpoint: { path: string };
        if (request.operation === "poolReadCheckpoint")
          checkpoint = await pool().checkpointPath(request.id, signal);
        else {
          const intent = readIntent(request.id);
          if (!intent || intent.kind !== undefined || intent.state !== "sealed")
            throw new NativeBrainManagerError(
              "unknown",
              "Checkpoint reading requires one retained sealed checkpoint identity.",
            );
          end = step?.("verify");
          checkpoint = await verifyOwned(intent, signal);
          end?.();
        }
        const maximum = Math.min(
          request.maximum,
          request.action === "file" ? fixed.capacityBytes : fixed.maxDeltaBytes,
        );
        const id = randomUUID(),
          token = randomUUID(),
          socketPath = nativeCheckpointReaderPath(fixed.socketPath, id);
        const rootFd = openSync(
          checkpoint.path,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          signal?.throwIfAborted();
          const reader = await startNativeCheckpointRead({
            id,
            token,
            socketPath,
            workerUid: fixed.workerUid,
            maximum,
            rootFd,
            appUid: fixed.appUid,
            appGid: fixed.appGid,
            timeoutMs: fixed.operationTimeoutMs,
            request: { action: request.action, path: request.path, maximum },
          });
          checkpointReaders.set(id, { checkpointId: request.id, close: reader.close });
          void reader.finished.finally(() => checkpointReaders.delete(id)).catch(() => {});
          if (signal?.aborted) {
            await reader.close();
            signal.throwIfAborted();
          }
          return Response.json({ id, token, socketPath, workerUid: fixed.workerUid, maximum });
        } finally {
          closeSync(rootFd);
        }
      }
      if (request.operation === "attestStage") {
        if (fixed.workerUid === undefined || fixed.appUid === undefined)
          throw new NativeBrainManagerError(
            "unsupported",
            "Stage identity authority requires the configured fixed worker identity.",
          );
        if (checkpointReaders.size >= 8)
          throw new NativeBrainManagerError(
            "unavailable",
            "Native descriptor transfer slots are busy.",
          );
        const intent = readIntent(request.id),
          handle = activeStages.get(request.id);
        if (!intent || intent.kind !== "stage" || intent.state !== "sealed" || !handle)
          throw new NativeBrainManagerError(
            "unavailable",
            "Only a live manager-owned stage can authorize a worker mount namespace.",
          );
        const stage = handle.stage;
        const start = parseProcStat(readFileSync(`/proc/${stage.namespacePid}/stat`, "utf8")).start;
        if (
          start !== stage.namespaceStart ||
          stage.appUid !== fixed.appUid ||
          stage.appGid !== fixed.appGid
        )
          throw new NativeBrainManagerError(
            "unavailable",
            "Stage keeper identity changed before attestation.",
          );
        const source = readIntent(stage.checkpointId);
        if (!source || source.kind !== undefined || source.state !== "sealed")
          throw new NativeBrainManagerError(
            "unknown",
            "Stage checkpoint authority is no longer retained.",
          );
        const checkpoint = await verifyOwned(source, signal);
        if (checkpoint.uuid !== stage.checkpointUuid)
          throw new NativeBrainManagerError("unknown", "Stage checkpoint identity changed.");
        const rootFd = openSync(
          checkpoint.path,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          const info = fstatSync(rootFd, { bigint: true });
          const authority = {
            version: 1 as const,
            kind: "brain-worker-stage" as const,
            id: stage.id,
            appUid: stage.appUid,
            appGid: stage.appGid,
            keeper: {
              pid: stage.namespacePid,
              start: stage.namespaceStart,
              mountNamespaceInode: handle.mountNamespaceInode,
            },
            root: {
              path: stage.path + "/merged",
              dev: handle.mergedDevice,
              ino: handle.mergedInode,
            },
            checkpoint: {
              path: checkpoint.path,
              dev: String(info.dev),
              ino: String(info.ino),
              uuid: checkpoint.uuid,
            },
            allowanceBytes: stage.allowanceBytes,
          };
          const id = randomUUID(),
            token = randomUUID(),
            socketPath = nativeCheckpointReaderPath(fixed.socketPath, id);
          const transfer = await startNativeCheckpointRead({
            id,
            token,
            socketPath,
            workerUid: fixed.workerUid,
            maximum: NATIVE_CONTROL_BYTES,
            rootFd,
            appUid: fixed.appUid,
            appGid: fixed.appGid,
            timeoutMs: fixed.operationTimeoutMs,
            request: { action: "authority", authority },
          });
          checkpointReaders.set(id, { checkpointId: checkpoint.id, close: transfer.close });
          void transfer.finished.finally(() => checkpointReaders.delete(id)).catch(() => {});
          if (signal?.aborted) {
            await transfer.close();
            signal.throwIfAborted();
          }
          return Response.json({ id, token, socketPath });
        } finally {
          closeSync(rootFd);
        }
      }
      if (request.operation === "listRecovery") {
        const ids = recoveryIndex.page(request.after);
        const page = ids.slice(0, 64),
          records: NativeRecoveryRecord[] = [];
        let last: string | null = request.after;
        for (const id of page) {
          const record = await reconcile(readIntent(id)!, signal);
          const publicRecord: NativeRecoveryRecord = {
            id: record.id,
            state: record.state,
            ...(record.checkpoint ? { checkpoint: record.checkpoint } : {}),
            ...(record.kind ? { kind: record.kind } : {}),
            ...(record.stage ? { stage: record.stage } : {}),
            ...(record.stageRequest ? { stageRequest: record.stageRequest } : {}),
            ...(record.treeRequest ? { treeRequest: record.treeRequest } : {}),
          };
          if (
            Buffer.byteLength(JSON.stringify({ records: [...records, publicRecord], next: id })) >
            NATIVE_CONTROL_BYTES
          )
            break;
          records.push(publicRecord);
          last = id;
        }
        if (!records.length && page.length)
          throw new NativeBrainManagerError(
            "unavailable",
            "A native recovery record exceeds the control response bound.",
          );
        return Response.json({ records, next: last && ids.some((id) => id > last!) ? last : null });
      }
      if (request.operation === "prepareStage") {
        if (
          fixed.appUid === undefined ||
          fixed.stageAllowanceBytes === undefined ||
          fixed.stageBudgetBytes === undefined
        )
          throw new NativeBrainManagerError(
            "unsupported",
            "Configure fixed appUid and existing output staging allowance/budget before native output admission.",
          );
        if (
          !Number.isSafeInteger(request.allowanceBytes) ||
          request.allowanceBytes % 4096 ||
          request.allowanceBytes > fixed.stageAllowanceBytes
        )
          throw new NativeBrainManagerError(
            "capacity",
            "Requested native staging allowance exceeds its configured finite bound.",
          );
        let intent = readIntent(request.id);
        if (intent && intent.kind !== "stage")
          throw new NativeBrainManagerError(
            "invalid",
            "This identity belongs to a checkpoint, not a stage.",
          );
        if (intent?.state === "deleted" || intent?.state === "deleting")
          throw new NativeBrainManagerError(
            "released",
            "This stage identity was released; it cannot be recreated.",
          );
        if (intent?.state === "sealed") {
          const running = activeStages.get(request.id);
          if (!running)
            throw new NativeBrainManagerError(
              "unavailable",
              "Staged output was lost across broker restart; stop the worker and discard its outputs.",
            );
          if (
            running.stage.checkpointId !== request.checkpointId ||
            running.stage.allowanceBytes !== request.allowanceBytes
          )
            throw new NativeBrainManagerError(
              "invalid",
              "An existing stage cannot change its checkpoint or allowance.",
            );
          return Response.json(running.stage);
        }
        if (intent)
          throw new NativeBrainManagerError(
            "unavailable",
            "Interrupted stage preparation must be released before retry with a new identity.",
          );
        const source = readIntent(request.checkpointId);
        if (!source || source.kind !== undefined || source.state !== "sealed")
          throw new NativeBrainManagerError(
            "unknown",
            "Native staging requires one retained sealed checkpoint.",
          );
        const checkpoint = await verifyOwned(source, signal);
        const recoveryRefusal = stagingRecoveryRefusal(request.allowanceBytes);
        if (recoveryRefusal) throw new NativeBrainManagerError("unknown", recoveryRefusal);
        if (stagedBytes + quarantinedStageBytes + request.allowanceBytes > fixed.stageBudgetBytes)
          throw new NativeBrainManagerError(
            "capacity",
            "Native output staging aggregate budget is busy; nothing ran.",
          );
        const path = join(stages, request.id);
        if (!intent) {
          if (existsSync(path))
            throw new NativeBrainManagerError(
              "unknown",
              "Unrecorded staging storage occupies this identity.",
            );
          intent = {
            version: 1,
            id: request.id,
            sourceUuid: fixed.brainUuid,
            kind: "stage",
            state: "creating",
            stageRequest: {
              checkpointId: request.checkpointId,
              checkpointUuid: checkpoint.uuid,
              allowanceBytes: request.allowanceBytes,
            },
          };
          await writeIntent(intent);
          recordStageAllowance(request.id, request.allowanceBytes);
          mkdirSync(path, { mode: 0o700 });
          syncStages();
        } else if (existsSync(path))
          throw new NativeBrainManagerError(
            "unavailable",
            "Interrupted stage preparation must be released before retry with a new identity.",
          );
        let handle: Awaited<ReturnType<typeof startNativeStage>> | undefined;
        try {
          handle = await startNativeStage({
            id: request.id,
            checkpointId: request.checkpointId,
            checkpointUuid: checkpoint.uuid,
            sourceUuid: fixed.brainUuid,
            path,
            lower: checkpoint.path,
            workerUid: fixed.workerUid,
            appUid: fixed.appUid,
            appGid: fixed.appGid,
            allowanceBytes: request.allowanceBytes,
            timeoutMs: fixed.operationTimeoutMs,
            signal,
          });
          activeStages.set(request.id, handle);
          await writeIntent({ ...intent, state: "sealed", stage: handle.stage });
          return Response.json(handle.stage);
        } catch (error) {
          await handle?.close();
          activeStages.delete(request.id);
          throw plainError(error);
        }
      }
      if (request.operation === "releaseStage") {
        let intent = readIntent(request.id);
        const path = join(stages, request.id);
        if (!intent) {
          if (existsSync(path))
            throw new NativeBrainManagerError(
              "unknown",
              "Unrecorded staged storage cannot be released.",
            );
          await writeIntent({
            version: 1,
            id: request.id,
            sourceUuid: fixed.brainUuid,
            kind: "stage",
            state: "deleted",
          });
          return Response.json({ id: request.id, state: "deleted" });
        }
        if (intent.kind !== "stage")
          throw new NativeBrainManagerError(
            "invalid",
            "This identity belongs to a checkpoint, not a stage.",
          );
        if (intent.state === "deleted") return Response.json({ id: request.id, state: "deleted" });
        await writeIntent({ ...intent, state: "deleting" });
        await activeStages.get(request.id)?.close();
        activeStages.delete(request.id);
        let info;
        try {
          info = lstatSync(path);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
        }
        if (info) {
          if (!info.isDirectory() || info.uid !== 0 || readdirSync(path).length)
            throw new NativeBrainManagerError(
              "unknown",
              "Stage placeholder identity is unsafe; no removal is authorized.",
            );
          const { rmdirSync } = await import("node:fs");
          rmdirSync(path);
        }
        // Confirm directory removal durably before discarding the independent
        // bound; a failed close/removal must retain both accounting receipts.
        syncStages();
        try {
          unlinkSync(allowancePath(request.id));
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
        }
        syncStages();
        await writeIntent({ ...intent, state: "deleted" });
        return Response.json({ id: request.id, state: "deleted" });
      }
      if (request.operation === "inspectStage") {
        const intent = readIntent(request.id),
          handle = activeStages.get(request.id);
        if (intent?.kind !== "stage" || intent.state !== "sealed" || !handle)
          throw new NativeBrainManagerError(
            "unavailable",
            "Staged output is unavailable; stop the worker, discard outputs and release its recorded ownership.",
          );
        const iterator = handle.inspect(signal)[Symbol.asyncIterator]();
        let bytes = 0,
          finished = false;
        const finish = async () => {
          if (!finished) {
            finished = true;
            await iterator.return?.(undefined);
            release();
          }
        };
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await iterator.next();
              if (next.done) {
                controller.enqueue(
                  nativeManagerFrame(
                    2,
                    new TextEncoder().encode(JSON.stringify({ ok: true, exitCode: 0, bytes })),
                  ),
                );
                controller.close();
                await finish();
                return;
              }
              const row = new TextEncoder().encode(JSON.stringify(next.value) + "\n");
              bytes += row.byteLength;
              if (bytes > fixed.maxDeltaBytes)
                throw new NativeBrainManagerError(
                  "capacity",
                  "Stage metadata exceeded its configured transport bound.",
                );
              controller.enqueue(nativeManagerFrame(1, row));
            } catch (error) {
              controller.error(error);
              await finish();
            }
          },
          async cancel() {
            await finish();
          },
        });
        handedToStream = true;
        return new Response(body, {
          headers: {
            "content-type": "application/x-brain-native-stage",
            "x-brain-stage-id": request.id,
            "x-brain-stage-checkpoint": handle.stage.checkpointId,
            "x-brain-stage-lower": handle.stage.checkpointUuid,
          },
        });
      }
      if (request.operation === "prepareTurnTree")
        return Response.json(await prepareTurnTree(request.id, request.allowanceBytes, signal));
      if (request.operation === "releaseTurnTree")
        return Response.json(await releaseTurnTree(request.id, signal));
      if (request.operation === "checkpoint") {
        end = step?.("qualify");
        await qualify(signal);
        end?.();
        let createdNow = false;
        let intent = readIntent(request.id);
        if (intent?.state === "deleting")
          throw new NativeBrainManagerError(
            "released",
            "This checkpoint identity is being reclaimed.",
          );
        if (intent) {
          end = step?.("reconcile");
          intent = await reconcile(intent, signal);
          end?.();
        }
        if (intent?.state === "deleted" || intent?.state === "deleting")
          throw new NativeBrainManagerError(
            "released",
            "This checkpoint identity was released; it cannot be recreated.",
          );
        if (intent?.state === "sealed") return Response.json(await verifyOwned(intent, signal));
        end = step?.("reserve");
        await ensureReserve(signal);
        end?.();
        if (!intent) {
          if (existsSync(rootPath(request.id)))
            throw new NativeBrainManagerError(
              "unknown",
              "An unrecorded checkpoint occupies the requested identity.",
            );
          end = step?.("intent");
          intent = { version: 1, id: request.id, sourceUuid: fixed.brainUuid, state: "creating" };
          await writeIntent(intent);
          end?.();
          createdNow = true;
        }
        if (reserveConsumed)
          throw new NativeBrainManagerError(
            "capacity",
            "Native recovery consumed emergency allocation; rearm capacity before checkpoint admission.",
          );
        signal?.throwIfAborted();
        end = step?.("snapshot");
        await command([BTRFS, "subvolume", "snapshot", "-r", brain, rootPath(request.id)], signal);
        end?.();
        end = step?.("verify");
        const checkpoint = await verifyOwned(intent, signal);
        end?.();
        end = step?.("intent");
        await writeIntent({ ...intent, state: "sealed", checkpoint });
        end?.();
        if (createdNow) createdAfterRecovery.add(request.id);
        return Response.json(checkpoint);
      }
      if (request.operation === "release") {
        // An unreadable receipt may own a stage referring to any checkpoint.
        // No inferred absence can authorize deleting that lower root.
        if (quarantinedIntents.size && !createdAfterRecovery.has(request.id))
          throw new NativeBrainManagerError(
            "unknown",
            "Quarantined native intents may retain historical checkpoint dependencies; repair their receipts before releasing those roots.",
          );
        if ([...checkpointReaders.values()].some((reader) => reader.checkpointId === request.id))
          throw new NativeBrainManagerError(
            "unavailable",
            "Close the checkpoint's active fixed-reader handle before releasing its native view.",
          );
        let intent = readIntent(request.id);
        if (intent?.kind === "stage")
          throw new NativeBrainManagerError(
            "invalid",
            "Use releaseStage for staged namespace ownership.",
          );
        if (intent?.kind === "tree")
          throw new NativeBrainManagerError(
            "invalid",
            "Use releaseTurnTree for turn-tree ownership.",
          );
        if ([...stageReservations.values()].some((stage) => stage.checkpointId === request.id))
          throw new NativeBrainManagerError(
            "unavailable",
            "Release the checkpoint's staged output references before its native view.",
          );
        if (!intent) {
          // Fence a lost/never-arrived creation request using its fixed UUID.
          // An unrecorded existing root still has no verified deletion authority.
          if (existsSync(rootPath(request.id)))
            throw new NativeBrainManagerError(
              "unknown",
              "An unrecorded native root cannot be released.",
            );
          await writeIntent({
            version: 1,
            id: request.id,
            sourceUuid: fixed.brainUuid,
            state: "deleted",
          });
          return Response.json({ id: request.id, state: "deleted" });
        }
        if (intent.state === "deleted") return Response.json({ id: request.id, state: "deleted" });
        if (intent.state === "creating" && !existsSync(rootPath(request.id))) {
          await writeIntent({ ...intent, state: "deleted" });
          return Response.json({ id: request.id, state: "deleted" });
        }
        end = step?.("verify");
        const absent = !existsSync(rootPath(request.id));
        const checkpoint =
          intent.state === "deleting" && absent
            ? intent.checkpoint
            : await verifyOwned(intent, signal);
        if (!checkpoint)
          throw new NativeBrainManagerError(
            "unknown",
            "Deletion intent lacks its native identity.",
          );
        end?.();
        end = step?.("intent");
        await writeIntent({ ...intent, state: "deleting", checkpoint });
        end?.();
        const deletion = Promise.withResolvers<{ id: string; state: "deleted" }>();
        checkpointDeletes.set(request.id, deletion.promise);
        void deletion.promise.catch(() => {});
        // The durable deleting intent fences every use of this identity.
        // Reclamation retains its charge and need not monopolize admission.
        handedToStream = true;
        release();
        try {
          signal?.throwIfAborted();
          if (!absent) {
            end = step?.("delete");
            await command(
              [BTRFS, "subvolume", "delete", "--commit-after", rootPath(request.id)],
              signal,
            );
            end?.();
          }
          end = step?.("sync");
          await syncDeleted(checkpoint.rootId, signal);
          end?.();
          const finishLock = await acquire(signal, "release_commit");
          try {
            end = step?.("intent");
            await writeIntent({ ...intent, state: "deleted", checkpoint });
            end?.();
          } finally {
            finishLock();
          }
          const result = { id: request.id, state: "deleted" as const };
          deletion.resolve(result);
          return Response.json(result);
        } catch (error) {
          deletion.reject(error);
          throw error;
        } finally {
          checkpointDeletes.delete(request.id);
        }
      }
      const from = readIntent(request.from),
        to = readIntent(request.to);
      if (!from || !to || from.state !== "sealed" || to.state !== "sealed")
        throw new NativeBrainManagerError(
          "unknown",
          "Native delta requires two retained sealed checkpoint identities.",
        );
      end = step?.("verify");
      await verifyOwned(from, signal);
      await verifyOwned(to, signal);
      end?.();
      sending = step?.("send");
      const response = sendDelta(rootPath(from.id), rootPath(to.id), signal, release);
      handedToStream = true;
      return response;
    } finally {
      if (!handedToStream) release();
    }
  }
  const treePath = (id: string) => join(trees, id);
  const treeReceipt = (id: string, allowanceBytes: number): NativeTurnTree => ({
    id,
    path: treePath(id),
    allowanceBytes,
  });
  /**
   * Admit one turn's data tree (#2911): an app-owned directory on this volume,
   * outside the live brain and every checkpoint. Its allowance is charged from
   * the durable intent until removal is observed, and admission leaves the
   * live trees' charges plus one emergency reserve's worth of the volume
   * unallocated, so trees never bring checkpoint and intent writes to the
   * reserve. Shared extents are not charged twice; a tree's own growth is.
   */
  async function prepareTurnTree(
    id: string,
    allowanceBytes: number,
    signal?: AbortSignal,
  ): Promise<NativeTurnTree> {
    if (fixed.appUid === undefined)
      throw new NativeBrainManagerError(
        "unsupported",
        "Configure the fixed app UID before native turn-tree admission.",
      );
    if (
      !Number.isSafeInteger(allowanceBytes) ||
      allowanceBytes <= 0 ||
      allowanceBytes % PAGE ||
      allowanceBytes > fixed.capacityBytes
    )
      throw new NativeBrainManagerError(
        "capacity",
        "Requested turn-tree allowance is not whole pages within the managed volume.",
      );
    const intent = readIntent(id),
      path = treePath(id);
    if (intent && intent.kind !== "tree")
      throw new NativeBrainManagerError(
        "invalid",
        "This identity belongs to a checkpoint or stage, not a turn tree.",
      );
    if (intent?.state === "deleted" || intent?.state === "deleting")
      throw new NativeBrainManagerError(
        "released",
        "This turn-tree identity was released; it cannot be recreated.",
      );
    if (intent?.state === "sealed") {
      // A retry after a lost reply receives the same tree, never a different one.
      if (intent.treeRequest?.allowanceBytes !== allowanceBytes)
        throw new NativeBrainManagerError(
          "invalid",
          "An existing turn tree cannot change its allowance.",
        );
      return treeReceipt(id, allowanceBytes);
    }
    if (intent)
      throw new NativeBrainManagerError(
        "unavailable",
        "Interrupted turn-tree preparation must be released before retry with a new identity.",
      );
    if (!Number.isFinite(quarantinedTreeBytes))
      throw new NativeBrainManagerError(
        "unknown",
        "Native turn-tree admission is blocked: a quarantined tree's storage size is unknown. " +
          "Inspect the host-private recovery diagnostics and restore its allowance record from proof of its original size, then restart the native manager and the server.",
      );
    await ensureReserve(signal);
    if (reserveConsumed)
      throw new NativeBrainManagerError(
        "capacity",
        "Native recovery consumed emergency allocation; rearm capacity before turn-tree admission.",
      );
    const { statfsSync } = await import("node:fs"),
      space = statfsSync(fixed.storePath);
    if (space.type !== BTRFS_MAGIC)
      throw new NativeBrainManagerError("unsupported", "Native store filesystem type changed.");
    const available = space.bavail * space.bsize;
    if (treeBytes + quarantinedTreeBytes + allowanceBytes + fixed.recoveryReserveBytes > available)
      throw new NativeBrainManagerError(
        "capacity",
        "The managed volume has no room for another turn's data tree; nothing ran.",
      );
    if (existsSync(path) || existsSync(allowancePath(id, trees)))
      throw new NativeBrainManagerError(
        "unknown",
        "Unrecorded turn-tree storage occupies this identity.",
      );
    const created: Intent = {
      version: 1,
      id,
      sourceUuid: fixed.brainUuid,
      kind: "tree",
      state: "creating",
      treeRequest: { allowanceBytes },
    };
    await writeIntent(created);
    recordStageAllowance(id, allowanceBytes, trees);
    signal?.throwIfAborted();
    // Only the app owns it; the worker identity, in the app's group, can only
    // traverse it to reach the directories the app gives it.
    mkdirSync(path, { mode: 0o700 });
    chownSync(path, fixed.appUid, fixed.appGid);
    chmodSync(path, 0o710);
    syncStages(trees);
    await writeIntent({ ...created, state: "sealed" });
    return treeReceipt(id, allowanceBytes);
  }
  /**
   * Remove one turn tree once no process mounts it. The owner calls this after
   * its workers exit; recovery calls it for a dead owner. The charge stays
   * until removal and a filesystem commit have been observed, and an unknown
   * identity is fenced instead of removed.
   */
  async function releaseTurnTree(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; state: "deleted" }> {
    const intent = readIntent(id),
      path = treePath(id);
    if (!intent) {
      if (existsSync(path))
        throw new NativeBrainManagerError(
          "unknown",
          "Unrecorded turn-tree storage cannot be released.",
        );
      await writeIntent({
        version: 1,
        id,
        sourceUuid: fixed.brainUuid,
        kind: "tree",
        state: "deleted",
      });
      return { id, state: "deleted" };
    }
    if (intent.kind !== "tree")
      throw new NativeBrainManagerError(
        "invalid",
        "This identity belongs to a checkpoint or stage, not a turn tree.",
      );
    if (intent.state === "deleted") return { id, state: "deleted" };
    const readers = nativeTurnTreeReaders(storeDevice, `/${relative(fixed.storePath, path)}`);
    if (readers.length)
      throw new NativeBrainManagerError(
        "unavailable",
        `A worker still mounts this turn tree (${readers.length} process${readers.length === 1 ? "" : "es"}); release it after every reader exits.`,
      );
    await writeIntent({ ...intent, state: "deleting" });
    let info;
    try {
      info = lstatSync(path);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    if (info) {
      if (!info.isDirectory())
        throw new NativeBrainManagerError(
          "unknown",
          "Turn-tree identity is unsafe; no removal is authorized.",
        );
      await command([PYTHON, "-I", "-S", "-c", NATIVE_TREE_REMOVAL, path], signal);
    }
    // The charge is credited only once the freed extents are committed.
    await command([BTRFS, "filesystem", "sync", fixed.storePath], signal);
    syncStages(trees);
    try {
      unlinkSync(allowancePath(id, trees));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    syncStages(trees);
    await writeIntent({ ...intent, state: "deleted" });
    return { id, state: "deleted" };
  }
  /** Stream one metadata-only send between two verified read-only roots; the lock is released when the send ends. */
  function sendDelta(
    parent: string,
    child: string,
    signal: AbortSignal | undefined,
    release: () => void,
  ): Response {
    const running = spawn(
      [BTRFS, "send", "--no-data", "--proto", "1", "-p", parent, child],
      signal,
    );
    const reader = (running.child.stdout as ReadableStream<Uint8Array>).getReader(),
      errors = collect(running.child.stderr as ReadableStream<Uint8Array>, NATIVE_CONTROL_BYTES);
    let bytes = 0,
      finished = false,
      released = false;
    const releaseSend = () => {
      if (!released) {
        released = true;
        release();
      }
    };
    // A stalled/disconnected consumer must not retain the broker lock after its owned command exits.
    void errors.catch(() => running.kill());
    void running.finished.then(releaseSend, releaseSend);
    const finish = async () => {
      if (finished) return;
      finished = true;
      running.kill();
      await running.finished;
      await errors.catch(() => {});
      releaseSend();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const item = await reader.read();
          if (!item.done) {
            bytes += item.value.byteLength;
            if (bytes > fixed.maxDeltaBytes)
              throw new NativeBrainManagerError(
                "capacity",
                "Native send exceeded the maxDeltaBytes transport work bound; configure it for this host workload. This is not a history quota.",
              );
            for (let offset = 0; offset < item.value.byteLength; offset += NATIVE_DATA_CHUNK_BYTES)
              controller.enqueue(
                nativeManagerFrame(1, item.value.slice(offset, offset + NATIVE_DATA_CHUNK_BYTES)),
              );
            return;
          }
          const code = await running.finished,
            detail = new TextDecoder().decode(await errors);
          if (code !== 0 || running.signal.aborted)
            throw new NativeBrainManagerError(
              "unavailable",
              `Native send did not complete: ${detail.trim()}`,
            );
          controller.enqueue(
            nativeManagerFrame(
              2,
              new TextEncoder().encode(JSON.stringify({ ok: true, exitCode: 0, bytes })),
            ),
          );
          controller.close();
          await finish();
        } catch (error) {
          try {
            const known = plainError(error);
            controller.enqueue(
              nativeManagerFrame(
                2,
                new TextEncoder().encode(
                  JSON.stringify({ ok: false, code: known.code, message: known.message }),
                ),
              ),
            );
            controller.close();
          } catch {
            /* A disconnected/cancelled receiver gets no successful completion. */
          } finally {
            await reader.cancel(error);
            await finish();
          }
        }
      },
      async cancel(reason) {
        await reader.cancel(reason);
        await finish();
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-brain-native-delta" } });
  }
  return {
    /** Only an already authenticated Unix endpoint invokes this fixed operation set. */
    run,
    async close() {
      closed = true;
      for (const controller of active) controller.abort();
      await Promise.allSettled([...checkpointDeletes.values()]);
      await inspector.close();
      await pending;
      try {
        for (const reader of checkpointReaders.values()) await reader.close();
        checkpointReaders.clear();
        for (const stage of activeStages.values()) await stage.close();
        activeStages.clear();
      } finally {
        referencePool?.close();
        recoveryIndex.close();
        closeSync(stateFd);
      }
    },
  };
}

/** The fixed bounded Unix transport; trusted boot owns socket authentication and native qualification. */
export function serveNativeBrainRequests(
  socketPath: string,
  manager: Pick<Awaited<ReturnType<typeof createNativeBrainManager>>, "run">,
) {
  return Bun.serve({
    unix: socketPath,
    maxRequestBodySize: NATIVE_REQUEST_BYTES,
    // A stalled `btrfs send` delta may pause longer than Bun's 10 s default;
    // the client's operation deadline bounds it instead. bun-types declares
    // idleTimeout only for hostname servers; the runtime honours it on Unix too.
    ...({ idleTimeout: 0 } as object),
    async fetch(request) {
      try {
        if (
          request.method !== "POST" ||
          new URL(request.url).pathname !== "/native-brain" ||
          request.headers.get("content-type") !== "application/json"
        )
          throw new NativeBrainManagerError(
            "invalid",
            "Native manager accepts fixed JSON operations only.",
          );
        const raw = await request.text();
        if (Buffer.byteLength(raw) > NATIVE_REQUEST_BYTES)
          throw new NativeBrainManagerError("invalid", "Native request exceeded its bound.");
        const parsed = nativeManagerRequest.safeParse(JSON.parse(raw));
        if (!parsed.success)
          throw new NativeBrainManagerError(
            "invalid",
            "Native manager operation or identity is invalid.",
          );
        const response = await manager.run(parsed.data, request.signal);
        if (
          response.headers.get("content-type")?.startsWith("application/json") &&
          Number(response.headers.get("content-length") ?? "0") > NATIVE_CONTROL_BYTES
        )
          throw new NativeBrainManagerError(
            "unavailable",
            "Native control response exceeded its bound.",
          );
        return response;
      } catch (error) {
        const known = plainError(error);
        return Response.json(
          { code: known.code, message: known.message },
          { status: known.code === "invalid" ? 400 : 503 },
        );
      }
    },
  });
}

/**
 * @internal Binds the endpoint and hands it to root:appGid 0660. A failed
 * ownership step stops the server and removes the socket it bound, so the next
 * boot is not refused by an orphaned path.
 */
export function bindNativeBrainSocket(
  socketPath: string,
  appGid: number,
  manager: Parameters<typeof serveNativeBrainRequests>[1],
) {
  if (existsSync(socketPath))
    throw new NativeBrainManagerError(
      "unsupported",
      "Native manager socket already exists; reconcile its service ownership before starting.",
    );
  const server = serveNativeBrainRequests(socketPath, manager);
  try {
    chownSync(socketPath, 0, appGid);
    chmodSync(socketPath, 0o660);
  } catch (error) {
    server.stop(true);
    rmSync(socketPath, { force: true });
    throw error;
  }
  return server;
}

/** Unix socket only; filesystem ownership is authentication, and workers must mask the endpoint. */
export async function serveNativeBrainManager(
  config: NativeBrainManagerConfig,
  options: NativeBrainManagerOptions = {},
) {
  const fixed = Object.freeze({ ...config }),
    manager = await createNativeBrainManager(fixed, options);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = bindNativeBrainSocket(fixed.socketPath, fixed.appGid, manager);
  } catch (error) {
    await manager.close();
    throw error;
  }
  return {
    socketPath: fixed.socketPath,
    async close() {
      server.stop(true);
      await manager.close();
    },
  };
}
