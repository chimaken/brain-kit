import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants } from "node:os";
import {
  diskSampler,
  floorProblem,
  headroomProblem,
  PROOF_RESERVE_BYTES,
  type Quotactl,
  readDisk,
  readUserQuota,
  reclaim,
  RECLAIMABLE,
  TURN_FREE_BYTES,
  turnFreeSpaceFloor,
} from "../scripts/ci-disk";
import { SCOPE_FREE_BYTES } from "../packages/ui-server/src/brain/turn-scope";
import {
  requireTurnFreeSpace,
  TurnFixtureFreeSpaceError,
} from "../packages/ui-server/tests/helpers/turn-free-space";

// Run 41505209464, unit (1): the root filesystem the fixture brains used.
const CI_TOTAL = 76_887_154_688,
  CI_FLOOR = 3_844_357_734.4,
  CI_FIXTURE_AVAILABLE = 2_665_242_624,
  CI_TURN_AVAILABLE = 2_618_183_680;
const statfsOf = (total: number, available: number) => () => ({
  blocks: total / 4096,
  bsize: 4096,
  bavail: available / 4096,
});

describe("the runner disk floor is the turn fixtures' floor", () => {
  test("TURN_FREE_BYTES is the production minimum", () => {
    expect(TURN_FREE_BYTES).toBe(SCOPE_FREE_BYTES);
  });
  test("the floor matches requireTurnFreeSpace at, just below and above its boundary", () => {
    expect(turnFreeSpaceFloor(CI_TOTAL)).toBe(CI_FLOOR);
    for (const [total, available] of [
      [CI_TOTAL, 3_844_358_144],
      [CI_TOTAL, CI_FIXTURE_AVAILABLE],
      [8 * 1024 ** 3, TURN_FREE_BYTES],
      [8 * 1024 ** 3, TURN_FREE_BYTES - 4096],
    ]) {
      const reading = readDisk("/odysseus/brain", statfsOf(total, available));
      let helperRefused = false;
      try {
        requireTurnFreeSpace("/odysseus/brain", statfsOf(total, available));
      } catch (error) {
        helperRefused = error instanceof TurnFixtureFreeSpaceError;
      }
      expect(reading.availableBytes < reading.floorBytes, `${total}/${available}`).toBe(
        helperRefused,
      );
    }
  });
});

// The 2026-12-07 attribution (#4017): a 16,410,521,600-byte usrquota tmpfs whose per-user
// hard limit is 80 % of it. At the limit, df still showed 3,282,104,320 bytes available.
const TMPFS_TOTAL = 16_410_521_600,
  QUOTA_LIMIT = 13_128_417_280,
  DF_AVAILABLE_AT_LIMIT = 3_282_104_320,
  GiB = 1024 ** 3;
const quotaFs = (available: number, usedBytes: number) => () => ({
  ...statfsOf(TMPFS_TOTAL, available)(),
  quota: { limitBytes: QUOTA_LIMIT, usedBytes },
});

describe("per-user quota (#4017)", () => {
  test("readDisk reports the quota headroom when it is smaller than statfs available", () => {
    const exhausted = readDisk("/tmp", quotaFs(DF_AVAILABLE_AT_LIMIT, QUOTA_LIMIT));
    expect(exhausted.availableBytes, "QUOTA_HEADROOM_IS_AVAILABLE").toBe(0);
    expect(exhausted.quota).toEqual({
      limitBytes: QUOTA_LIMIT,
      usedBytes: QUOTA_LIMIT,
      headroomBytes: 0,
    });
    expect(readDisk("/tmp", quotaFs(DF_AVAILABLE_AT_LIMIT, QUOTA_LIMIT - GiB)).availableBytes).toBe(
      GiB,
    );
    expect(
      readDisk("/tmp", quotaFs(DF_AVAILABLE_AT_LIMIT, QUOTA_LIMIT + GiB)).quota?.headroomBytes,
      "over the limit leaves none",
    ).toBe(0);
  });
  test("statfs available stays the limit when it is smaller, and without a quota", () => {
    expect(readDisk("/tmp", quotaFs(GiB, 0)).availableBytes).toBe(GiB);
    expect(readDisk("/tmp", statfsOf(TMPFS_TOTAL, DF_AVAILABLE_AT_LIMIT))).toEqual({
      path: "/tmp",
      totalBytes: TMPFS_TOTAL,
      availableBytes: DF_AVAILABLE_AT_LIMIT,
      floorBytes: TURN_FREE_BYTES,
    });
  });

  const dqblk =
    (hardLimitBlocks: bigint, usedBytes: bigint): Quotactl =>
    (_fd, _cmd, _id, buffer) => {
      new BigUint64Array(buffer.buffer, 0, 3).set([hardLimitBlocks, hardLimitBlocks, usedBytes]);
      return 0;
    };
  test("readUserQuota asks quotactl_fd for this user's quota and reads struct if_dqblk", () => {
    const calls: { fd: number; cmd: number; id: number; bytes: number }[] = [];
    const quota = readUserQuota(tmpdir(), (fd, cmd, id, buffer) => {
      calls.push({ fd, cmd, id, bytes: buffer.byteLength });
      return dqblk(BigInt(QUOTA_LIMIT / 1024), 1_810_882_560n)(fd, cmd, id, buffer);
    });
    expect(quota).toEqual({ limitBytes: QUOTA_LIMIT, usedBytes: 1_810_882_560 });
    expect(calls).toEqual([
      { fd: expect.any(Number), cmd: 0x80000700, id: process.geteuid!(), bytes: 72 },
    ]);
    expect(
      readUserQuota(tmpdir(), dqblk(0n, 4096n)),
      "a zero hard limit is no limit",
    ).toBeUndefined();
  });
  test("a missing quota or an unsupported filesystem is no limit; any other error is named", () => {
    for (const errno of ["ESRCH", "ENOSYS", "EINVAL", "ENOTTY"] as const)
      expect(
        readUserQuota(tmpdir(), () => constants.errno[errno]),
        errno,
      ).toBeUndefined();
    expect(() => readUserQuota(tmpdir(), () => constants.errno.EPERM)).toThrow(
      "quotactl_fd failed with EPERM",
    );
  });
  test("the platform's quotactl_fd answers for TMPDIR without an error", () => {
    const quota = readUserQuota(tmpdir());
    console.info(JSON.stringify({ tmpdir: tmpdir(), quota: quota ?? null }));
    if (quota) expect(quota.limitBytes).toBeGreaterThan(0);
  });
});

describe("attribution", () => {
  test("the CI receipt is named as runner disk exhaustion, not a product result", () => {
    const problem = floorProblem("/tmp", CI_TURN_AVAILABLE, CI_FLOOR);
    expect(problem).toContain("fell to 2618183680 available bytes");
    expect(problem).toContain("below the turn-fixture free-space floor of 3844357734.4 bytes");
    expect(problem).toContain("runner disk exhaustion (#3256)");
    expect(floorProblem("/tmp", CI_FLOOR, CI_FLOOR)).toBeUndefined();
  });
  test("setup refuses the CI runner's free space before proof starts", () => {
    const failing = readDisk("/tmp", statfsOf(CI_TOTAL, CI_FIXTURE_AVAILABLE));
    expect(headroomProblem(failing)).toContain("runner provisioning failure, not a test result");
    const exact = readDisk("/tmp", statfsOf(CI_TOTAL, 0));
    expect(
      headroomProblem({ ...exact, availableBytes: CI_FLOOR + PROOF_RESERVE_BYTES }),
    ).toBeUndefined();
    expect(
      headroomProblem({ ...exact, availableBytes: CI_FLOOR + PROOF_RESERVE_BYTES - 1 }),
    ).toBeDefined();
  });
  test("the proof sampler keeps the minimum across a dip and a transient statfs failure", () => {
    const values = [20e9, CI_TURN_AVAILABLE, -1, 15e9];
    let index = 0;
    const sampler = diskSampler("/tmp", () => {
      const available = values[Math.min(index++, values.length - 1)]!;
      if (available < 0) throw new Error("transient");
      return statfsOf(CI_TOTAL, available)();
    });
    for (let i = 0; i < 3; i++) sampler.sample();
    expect(sampler.summary()).toEqual({
      path: "/tmp",
      totalBytes: CI_TOTAL,
      floorBytes: CI_FLOOR,
      startAvailableBytes: 20e9,
      minimumAvailableBytes: CI_TURN_AVAILABLE,
      endAvailableBytes: 15e9,
      samples: 3,
      belowFloor: true,
    });
  });
});

describe("reclaim", () => {
  test("removes only present reclaimable toolchains and records before/after", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-disk-"));
    try {
      const removed: string[][] = [];
      let available = CI_FIXTURE_AVAILABLE;
      const record = await reclaim({
        root,
        path: "/tmp",
        exists: (path) => path !== "/usr/share/swift",
        statfs: () => statfsOf(CI_TOTAL, available)(),
        remove: async (paths) => {
          removed.push(paths);
          available += 30 * 1024 ** 3;
        },
      });
      expect(removed).toEqual([RECLAIMABLE.filter((path) => path !== "/usr/share/swift")]);
      expect(record.reclaimedBytes).toBe(30 * 1024 ** 3);
      expect(record.problem).toBeNull();
      expect(
        JSON.parse(readFileSync(join(root, "tmp/runner-disk.json"), "utf8")).after.availableBytes,
      ).toBe(available);
      const short = await reclaim({
        root,
        path: "/tmp",
        exists: () => false,
        statfs: statfsOf(CI_TOTAL, CI_FIXTURE_AVAILABLE),
        remove: async () => {},
      });
      expect(short.problem).toContain("runner provisioning failure");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("skips toolchain removal when initial headroom already satisfies floor + reserve (#5163)", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-disk-sufficient-"));
    try {
      const removedCalls: string[][] = [];
      const plenty = 80 * 1024 ** 3;
      const record = await reclaim({
        root,
        path: "/tmp",
        exists: () => true,
        statfs: statfsOf(120 * 1024 ** 3, plenty),
        remove: async (paths) => {
          removedCalls.push(paths);
        },
      });
      expect(removedCalls, "RECLAIM_SKIPPED_WHEN_HEADROOM_SATISFIED").toEqual([]);
      expect(record.removed).toEqual([]);
      expect(record.reclaimedBytes).toBe(0);
      expect(record.problem).toBeNull();
      expect(record.before.availableBytes).toBe(plenty);
      expect(record.after.availableBytes).toBe(plenty);
      const written = JSON.parse(readFileSync(join(root, "tmp/runner-disk.json"), "utf8"));
      expect(written.removed).toEqual([]);
      expect(written.before.availableBytes).toBe(plenty);
      expect(written.after.availableBytes).toBe(plenty);
      expect(written.problem).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("never removes a path the proof uses", () => {
    for (const path of RECLAIMABLE) {
      expect(path).toMatch(/^\/(usr|opt)\//);
      for (const kept of [
        "/usr/bin",
        "/usr/lib",
        "/opt/google",
        "/usr/local/bin",
        "/var/lib/docker",
        "/opt/hostedtoolcache/node",
      ])
        expect(kept.startsWith(path) || path === kept).toBe(false);
    }
  });
});

describe("wiring", () => {
  const root = join(import.meta.dir, "..");
  test("unit setup reclaims and requires headroom before installing packages; native setup does not", () => {
    const setup = readFileSync(join(root, "scripts/ci-runtime-setup.sh"), "utf8");
    const reclaimAt = setup.indexOf("bun scripts/ci-disk.ts reclaim");
    expect(reclaimAt).toBeGreaterThan(0);
    // Match the package-index refresh by command and verb, so apt options between them do not hide it.
    const aptUpdateAt = setup.search(/sudo apt-get\b[^\n]*\supdate\b/);
    expect(aptUpdateAt, "APT_UPDATE_PRESENT").toBeGreaterThan(0);
    expect(reclaimAt).toBeLessThan(aptUpdateAt);
    expect(setup.lastIndexOf('if [ "${1:-}" != "--native" ]; then', reclaimAt)).toBeGreaterThan(0);
    // Overlapping reclaim and apt must wait and propagate non-zero exit from either (#5163).
    expect(setup, "RECLAIM_WAIT_AND_PROPAGATE").toContain('wait "$RECLAIM_PID"');
    expect(setup, "APT_STATUS_PROPAGATE").toContain(
      'if [ "$APT_STATUS" -ne 0 ]; then exit "$APT_STATUS"; fi',
    );
    expect(setup, "RECLAIM_STATUS_PROPAGATE").toContain(
      'if [ "$RECLAIM_STATUS" -ne 0 ]; then exit "$RECLAIM_STATUS"; fi',
    );
  });
  test("proof records the fixtures' disk and names a dip below the floor", () => {
    const proof = readFileSync(join(root, "scripts/ci-proof.ts"), "utf8");
    expect(proof).toContain("disk: disk.summary()");
    expect(proof).toMatch(
      /\bfloorProblem\(\s*resources\.disk\.path\s*,\s*resources\.disk\.minimumAvailableBytes\s*,\s*resources\.disk\.floorBytes\s*,?\s*\)/,
    );
  });
});
