/** Hosted runner disk provisioning and free-space attribution (#3256).
 *
 * Fixtures that run real turns share the product's free-space floor:
 * `max(5% of total, SCOPE_FREE_BYTES)` on the brain's filesystem
 * (`check`, packages/ui-server/src/brain/turn-scope.ts). The hosted unit
 * runner keeps its brains under the root filesystem's /tmp, where three
 * copies of the frozen install, two worker trees, Chrome and the pinned
 * container image compete with preinstalled toolchains no job here uses.
 * When that left less than the floor, turns stopped and tests failed as
 * product failures (`provenBy: null`).
 *
 *   bun scripts/ci-disk.ts reclaim   # unit setup: remove unused toolchains,
 *                                    # record and require proof headroom
 *
 * `reclaim` removes only the fixed `RECLAIMABLE` directories, then refuses
 * to continue (an infrastructure setup failure) unless the fixtures' floor
 * plus `PROOF_RESERVE_BYTES` remains. `diskSampler` follows the same
 * filesystem through proof so a dip below the floor is reported by name.
 *
 * Every reading counts this user's block quota on the same filesystem
 * (`readUserQuota`, #4017): a `usrquota` tmpfs refuses writes with EDQUOT
 * while statfs still reports the rest of the filesystem as available. */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

/** The production minimum, `SCOPE_FREE_BYTES` in turn-scope.ts; tests pin equality. */
export const TURN_FREE_BYTES = 2 * 1024 ** 3;

/** What the unit proof itself writes after setup, with margin (#3256 qualification):
 * two worker copies of the frozen install, worker trees and builds, the pinned
 * lease image and fixture brains. */
export const PROOF_RESERVE_BYTES = 12 * 1024 ** 3;

/** Preinstalled hosted-image toolchains that no brain-kit job uses. Never a
 * path the proof reads: Chrome, Docker, Bun, Node and apt stay intact. */
export const RECLAIMABLE = [
  "/usr/local/lib/android",
  "/usr/share/dotnet",
  "/opt/ghc",
  "/usr/local/.ghcup",
  "/opt/hostedtoolcache/CodeQL",
  "/usr/share/swift",
] as const;

/** This user's block quota on a filesystem. Writes fail with EDQUOT ("Disk
 * quota exceeded") once every process of the user together holds `limitBytes`;
 * `df` and statfs do not show it. */
export interface UserQuota {
  limitBytes: number;
  usedBytes: number;
}

/** A reading's quota, with what it leaves: `limitBytes - usedBytes`, never below 0. */
export interface QuotaReading extends UserQuota {
  headroomBytes: number;
}

/** `availableBytes` is the smaller of statfs available bytes and `quota.headroomBytes`. */
export interface DiskReading {
  path: string;
  totalBytes: number;
  availableBytes: number;
  floorBytes: number;
  quota?: QuotaReading;
}

/** A filesystem reading: statfs, plus this user's quota there when it has one. */
export type Statfs = (path: string) => {
  blocks: number;
  bsize: number;
  bavail: number;
  quota?: UserQuota;
};

/** `quotactl_fd(2)` through libc's `syscall(2)`: 0 once `dqblk` holds a
 * `struct if_dqblk`, otherwise the errno. */
export type Quotactl = (fd: number, cmd: number, id: number, dqblk: Uint8Array) => number;

/** `quotactl_fd` in the syscall table x64 and arm64 share since Linux 5.1. */
const SYS_QUOTACTL_FD = 443;
/** `QCMD(Q_GETQUOTA, USRQUOTA)`: `(0x800007 << 8) | 0`, as an unsigned int. */
export const Q_GETQUOTA_USRQUOTA = 0x800007 * 2 ** 8;
/** `struct if_dqblk`: eight u64 fields and a u32 `dqb_valid`, padded to 8 bytes. */
const IF_DQBLK_BYTES = 72;
/** The unit of `dqb_bhardlimit`; `dqb_curspace` is in bytes. */
const QIF_DQBLKSIZE = 1024;
/** No quota for this user on this filesystem: quotas are off (ESRCH), the
 * filesystem or kernel has none (ENOSYS), it has no user quota type or cannot
 * map the user (EINVAL), or the descriptor does not support it (ENOTTY). */
const NO_QUOTA = new Set([
  constants.errno.ESRCH,
  constants.errno.ENOSYS,
  constants.errno.EINVAL,
  constants.errno.ENOTTY,
]);

let libc: Quotactl | null | undefined;
/** Linux x64 and arm64 only, through bun:ffi on demand; elsewhere there is no
 * `quotactl_fd` to ask, which reads as no quota. */
function libcQuotactl(): Quotactl | undefined {
  if (libc !== undefined) return libc ?? undefined;
  if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) {
    libc = null;
    return undefined;
  }
  const { dlopen, ptr, read } = createRequire(import.meta.url)(
    "bun:ffi",
  ) as typeof import("bun:ffi");
  const api = dlopen("libc.so.6", {
    syscall: { args: ["i64", "i64", "i64", "i64", "ptr"], returns: "i64" },
    __errno_location: { args: [], returns: "ptr" },
  });
  libc = (fd, cmd, id, dqblk) =>
    Number(api.symbols.syscall(SYS_QUOTACTL_FD, fd, cmd, id, ptr(dqblk))) === 0
      ? 0
      : read.i32(api.symbols.__errno_location()!, 0) || -1;
  return libc;
}

/** This user's block quota on the filesystem holding `path` (#4017), or
 * undefined when it has none: a missing quota, an unsupported filesystem or a
 * zero hard limit is no limit. Any other `quotactl_fd` error throws, naming it. */
export function readUserQuota(
  path: string,
  quotactl: Quotactl | undefined = libcQuotactl(),
): UserQuota | undefined {
  if (!quotactl) return undefined;
  const dqblk = new Uint8Array(IF_DQBLK_BYTES);
  const fd = openSync(path, "r");
  let errno: number;
  try {
    errno = quotactl(fd, Q_GETQUOTA_USRQUOTA, process.geteuid!(), dqblk);
  } finally {
    closeSync(fd);
  }
  if (NO_QUOTA.has(errno)) return undefined;
  if (errno !== 0) {
    const name =
      Object.entries(constants.errno).find(([, value]) => value === errno)?.[0] ?? `errno ${errno}`;
    throw Object.assign(
      new Error(
        `Cannot read this user's quota on the filesystem holding ${path}: quotactl_fd failed with ${name}`,
      ),
      { errno },
    );
  }
  const [hardLimitBlocks, , usedBytes] = new BigUint64Array(dqblk.buffer, 0, 3);
  if (!hardLimitBlocks) return undefined;
  return { limitBytes: Number(hardLimitBlocks) * QIF_DQBLKSIZE, usedBytes: Number(usedBytes) };
}

/** statfs and this user's quota on the same filesystem: the default reading. */
export function readFilesystem(path: string): ReturnType<Statfs> {
  const { blocks, bsize, bavail } = statfsSync(path);
  return { blocks, bsize, bavail, quota: readUserQuota(path) };
}

export function turnFreeSpaceFloor(totalBytes: number): number {
  return Math.max(totalBytes * 0.05, TURN_FREE_BYTES);
}

export function readDisk(path = tmpdir(), statfs: Statfs = readFilesystem): DiskReading {
  const fs = statfs(path);
  const totalBytes = fs.blocks * fs.bsize,
    availableBytes = fs.bavail * fs.bsize,
    floorBytes = turnFreeSpaceFloor(totalBytes);
  if (!fs.quota) return { path, totalBytes, availableBytes, floorBytes };
  const { limitBytes, usedBytes } = fs.quota,
    headroomBytes = Math.max(0, limitBytes - usedBytes);
  return {
    path,
    totalBytes,
    availableBytes: Math.min(availableBytes, headroomBytes),
    floorBytes,
    quota: { limitBytes, usedBytes, headroomBytes },
  };
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

const quotaState = ({ limitBytes, usedBytes, headroomBytes }: QuotaReading) =>
  `limit ${limitBytes} bytes (${gib(limitBytes)}), used ${usedBytes} bytes (${gib(usedBytes)}), headroom ${headroomBytes} bytes (${gib(headroomBytes)})`;

/** check:pr's report of TMPDIR's quota, printed whenever one exists. */
export function quotaSummary(reading: DiskReading): string | undefined {
  return (
    reading.quota &&
    `TMPDIR ${reading.path}: per-user quota ${quotaState(reading.quota)}; ` +
      `turn-fixture floor ${reading.floorBytes} bytes (${gib(reading.floorBytes)}).`
  );
}

/** check:pr's refusal: this user's quota on TMPDIR's filesystem leaves less
 * than the turn-fixture floor the fast invariants need (#4017). */
export function quotaProblem(reading: DiskReading): string | undefined {
  if (!reading.quota || reading.quota.headroomBytes >= reading.floorBytes) return undefined;
  return (
    `Per-user quota on the filesystem holding TMPDIR (${reading.path}) is nearly exhausted: ${quotaState(reading.quota)}. ` +
    `The fast invariants' turn fixtures need ${reading.floorBytes} bytes (${gib(reading.floorBytes)}) there. ` +
    'Every process of this user counts against the quota, and df does not show it: writes fail with "Disk quota exceeded" ' +
    "while free space remains. Point TMPDIR at owned, adequately provisioned storage, then rerun check:pr."
  );
}

/** The setup refusal: a named infrastructure prerequisite, never a test failure. */
export function headroomProblem(
  reading: DiskReading,
  reserve = PROOF_RESERVE_BYTES,
): string | undefined {
  const required = reading.floorBytes + reserve;
  if (reading.availableBytes >= required) return undefined;
  return (
    `Runner disk at ${reading.path} has ${reading.availableBytes} available bytes (${gib(reading.availableBytes)}); ` +
    `unit proof needs ${required} (turn-fixture floor ${reading.floorBytes} = max(5% of ${reading.totalBytes}, ${TURN_FREE_BYTES}) ` +
    `plus a ${reserve}-byte proof reserve). This is a runner provisioning failure, not a test result.`
  );
}

/** A proof that dipped below the floor ran its turn fixtures on a runner that
 * could not admit turns; any failure there is attributed to the runner. */
export function floorProblem(
  path: string,
  minimumAvailableBytes: number,
  floorBytes: number,
): string | undefined {
  if (minimumAvailableBytes >= floorBytes) return undefined;
  return (
    `Runner disk at ${path} fell to ${minimumAvailableBytes} available bytes (${gib(minimumAvailableBytes)}) during proof, ` +
    `below the turn-fixture free-space floor of ${floorBytes} bytes (${gib(floorBytes)}). Turns stop at that floor, ` +
    "so turn-dependent test failures in this job are runner disk exhaustion (#3256), not product results."
  );
}

/** One-second sampling of the fixtures' filesystem during proof. */
export function diskSampler(path = tmpdir(), statfs: Statfs = readFilesystem) {
  const first = readDisk(path, statfs);
  let minimum = first.availableBytes,
    last = first.availableBytes,
    samples = 1;
  const sample = () => {
    try {
      const reading = readDisk(path, statfs);
      last = reading.availableBytes;
      minimum = Math.min(minimum, last);
      samples++;
    } catch {
      /* A transient statfs failure leaves the recorded minimum intact. */
    }
  };
  return {
    sample,
    summary: () => ({
      path,
      totalBytes: first.totalBytes,
      floorBytes: first.floorBytes,
      startAvailableBytes: first.availableBytes,
      minimumAvailableBytes: minimum,
      endAvailableBytes: last,
      samples,
      belowFloor: minimum < first.floorBytes,
    }),
  };
}

export async function reclaim(options: {
  root: string;
  path?: string;
  remove?: (paths: string[]) => Promise<void>;
  exists?: (path: string) => boolean;
  statfs?: Statfs;
  summary?: string;
}) {
  const path = options.path ?? tmpdir();
  const exists = options.exists ?? existsSync;
  const before = readDisk(path, options.statfs);
  const needsReclaim = headroomProblem(before) !== undefined;
  const removed = needsReclaim ? RECLAIMABLE.filter((dir) => exists(dir)) : [];
  const started = performance.now();
  if (removed.length) await (options.remove ?? removeAll)([...removed]);
  const elapsedSeconds = (performance.now() - started) / 1000;
  const after = removed.length ? readDisk(path, options.statfs) : before;
  const problem = headroomProblem(after);
  const record = {
    path,
    removed,
    elapsedSeconds,
    before,
    after,
    reserveBytes: PROOF_RESERVE_BYTES,
    reclaimedBytes: after.availableBytes - before.availableBytes,
    problem: problem ?? null,
  };
  mkdirSync(join(options.root, "tmp"), { recursive: true });
  writeFileSync(join(options.root, "tmp/runner-disk.json"), JSON.stringify(record, null, 2));
  console.log(`BRAIN_RUNNER_DISK ${JSON.stringify(record)}`);
  if (options.summary)
    appendFileSync(
      options.summary,
      `Runner disk at ${path}: ${gib(before.availableBytes)} available before, ${gib(after.availableBytes)} after removing ` +
        `${removed.length} unused toolchain(s) in ${elapsedSeconds.toFixed(1)} s; turn-fixture floor ${gib(after.floorBytes)}.\n`,
    );
  return record;
}

async function removeAll(paths: string[]) {
  const children = paths.map((path) =>
    Bun.spawn(["sudo", "rm", "-rf", "--one-file-system", "--", path], {
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  const codes = await Promise.all(children.map((child) => child.exited));
  const failed = paths.filter((_, index) => codes[index] !== 0);
  if (failed.length)
    throw new Error(`Could not remove unused runner toolchains: ${failed.join(", ")}`);
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "reclaim" || rest.length) {
    console.error("usage: bun scripts/ci-disk.ts reclaim");
    process.exit(2);
  }
  const record = await reclaim({
    root: join(import.meta.dir, ".."),
    summary: process.env.GITHUB_STEP_SUMMARY || undefined,
  });
  if (record.problem) {
    console.error(`::error title=Runner disk below unit proof headroom::${record.problem}`);
    process.exit(1);
  }
}
