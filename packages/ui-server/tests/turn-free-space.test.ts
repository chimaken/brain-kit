import { describe, expect, test } from "bun:test";
import { requireTurnFreeSpace, TurnFixtureFreeSpaceError } from "./helpers/turn-free-space.js";

const GiB = 1024 ** 3;
const brainPath = "/tmp/odysseus/brain";
const stats = (total: number, available: number) => ({
  blocks: total,
  bsize: 1,
  bavail: available,
});

describe("turn fixture free-space prerequisite", () => {
  test("just below the 2 GiB floor refuses with path, bytes and a TMPDIR remedy", () => {
    let failure: unknown;
    try {
      requireTurnFreeSpace(brainPath, () => stats(3 * GiB, 2 * GiB - 1));
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(TurnFixtureFreeSpaceError);
    expect(failure).toMatchObject({
      name: "TurnFixtureFreeSpaceError",
      brainPath: brainPath,
      availableBytes: 2 * GiB - 1,
      requiredBytes: 2 * GiB,
    });
    expect((failure as Error).message).toContain(brainPath);
    expect((failure as Error).message).toContain("2147483647 available bytes");
    expect((failure as Error).message).toContain("at least 2147483648 bytes");
    expect((failure as Error).message).toContain("Point TMPDIR");
    expect((failure as Error).message).toContain("more free space");
  });

  test("at the 2 GiB floor passes", () => {
    expect(() => requireTurnFreeSpace(brainPath, () => stats(3 * GiB, 2 * GiB))).not.toThrow();
  });

  test("5% dominates on a large filesystem even with more than 2 GiB available", () => {
    expect(
      () => requireTurnFreeSpace(brainPath, () => stats(100 * GiB, 3 * GiB)),
      "5% dominates",
    ).toThrow(TurnFixtureFreeSpaceError);
  });

  test("at the 5% floor passes", () => {
    expect(() => requireTurnFreeSpace(brainPath, () => stats(100 * GiB, 5 * GiB))).not.toThrow();
  });

  test("stats the brain path and counts available blocks with their block size", () => {
    const paths: string[] = [];
    expect(() =>
      requireTurnFreeSpace(brainPath, (path) => {
        paths.push(path);
        return { blocks: (3 * GiB) / 4096, bsize: 4096, bavail: (2 * GiB) / 4096 - 1 };
      }),
    ).toThrow("2147479552 available bytes");
    expect(paths).toEqual([brainPath]);
  });

  // #4017: a usrquota tmpfs refuses writes at this user's limit while statfs still shows the rest free.
  const quotaStats = (total: number, available: number, limitBytes: number, usedBytes: number) => ({
    ...stats(total, available),
    quota: { limitBytes, usedBytes },
  });

  test("an exhausted per-user quota refuses while statfs shows space, naming the quota", () => {
    let failure: unknown;
    try {
      requireTurnFreeSpace(brainPath, () => quotaStats(16 * GiB, 3 * GiB, 12 * GiB, 12 * GiB));
    } catch (error) {
      failure = error;
    }
    expect(failure, "TURN_FLOOR_COUNTS_QUOTA").toBeInstanceOf(TurnFixtureFreeSpaceError);
    expect(failure).toMatchObject({
      availableBytes: 0,
      requiredBytes: 2 * GiB,
      quota: { limitBytes: 12 * GiB, usedBytes: 12 * GiB, headroomBytes: 0 },
    });
    expect((failure as Error).message).toContain("0 bytes of per-user quota headroom");
    expect((failure as Error).message).toContain("df does not show it");
    expect((failure as Error).message).toContain(
      "Point TMPDIR at owned, adequately provisioned storage",
    );
  });

  test("quota headroom at the floor passes; statfs still binds when it is the smaller", () => {
    expect(() =>
      requireTurnFreeSpace(brainPath, () => quotaStats(16 * GiB, 3 * GiB, 12 * GiB, 10 * GiB)),
    ).not.toThrow();
    let failure: unknown;
    try {
      requireTurnFreeSpace(brainPath, () => quotaStats(16 * GiB, 2 * GiB - 1, 12 * GiB, 0));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ availableBytes: 2 * GiB - 1, quota: undefined });
    expect((failure as Error).message).toContain("more free space");
  });

  test("statfs failure propagates instead of claiming capacity", () => {
    const failure = new Error("Odysseus brain is unavailable");
    expect(() =>
      requireTurnFreeSpace(brainPath, () => {
        throw failure;
      }),
    ).toThrow(failure);
  });
});
