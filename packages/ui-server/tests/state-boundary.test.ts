/**
 * Filesystem/subvolume operational-state boundary admission (#4301).
 * Proves every host condition, fingerprint invalidation, symlink-retarget
 * pinning, fail-closed walk fallback, zero warm directory reads in boundary
 * mode, and the 2026-11-28 rule that boundary admissions mint no walk receipt.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseMountinfo,
  takeAdmissionWalk,
  type MountRow,
} from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import * as operationalState from "../src/brain/operational-state.js";
import {
  evaluateStateBoundary,
  observePathIdentity,
  recordPinnedStatePaths,
  SUPPORTED_BOUNDARY_FSTYPES,
  type PathIdentity,
  type StateBoundaryOptions,
} from "../src/brain/operational-state.js";
import { createHostBoundary, hostExecution } from "../src/brain/host-boundary.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-state-boundary-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain");
  const stateDir = join(root, "state");
  const journalDir = join(stateDir, "ui.db.journal");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(journalDir, { recursive: true });
  const dbPath = join(stateDir, "ui.db");
  writeFileSync(dbPath, "odysseus-db\n");
  writeFileSync(`${dbPath}-wal`, "odysseus-wal\n");
  writeFileSync(join(journalDir, "obj-001"), "odysseus-journal-object\n");
  return { root, brain, stateDir, journalDir, dbPath };
}

function mountRow(
  overrides: Partial<MountRow> & Pick<MountRow, "id" | "parent" | "sb" | "point" | "fstype">,
): MountRow {
  return {
    root: "/",
    options: ["rw", "relatime"],
    source: "/dev/vda1",
    superOptions: "rw",
    ...overrides,
  };
}

function syntheticHost(
  f: ReturnType<typeof makeFixture>,
  overrides: {
    brainFstype?: string;
    brainSb?: string;
    brainDev?: bigint;
    brainRoot?: string;
    stateFstype?: string;
    stateSb?: string;
    stateDev?: bigint;
    stateRoot?: string;
    stateDirIno?: bigint;
    walIno?: bigint;
    extraMounts?: MountRow[];
    hasBrainBoundary?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): StateBoundaryOptions {
  const rootRow = mountRow({ id: 1, parent: 0, sb: "8:1", point: "/", fstype: "ext4" });
  const brainRow = mountRow({
    id: 20,
    parent: 1,
    sb: overrides.brainSb ?? "0:42",
    point: f.brain,
    fstype: overrides.brainFstype ?? "btrfs",
    root: overrides.brainRoot ?? "/brain",
  });
  const stateRow = mountRow({
    id: 21,
    parent: 1,
    sb: overrides.stateSb ?? "0:42",
    point: f.stateDir,
    fstype: overrides.stateFstype ?? "btrfs",
    root: overrides.stateRoot ?? "/state",
  });
  const rows: MountRow[] = [rootRow, brainRow, stateRow, ...(overrides.extraMounts ?? [])];
  const brainDev = overrides.brainDev ?? 42n;
  const stateDev = overrides.stateDev ?? 43n;
  const observeIdentity = (path: string, table: readonly MountRow[]): PathIdentity => {
    const inBrain = path === f.brain || path.startsWith(`${f.brain}/`);
    const inState = path === f.stateDir || path.startsWith(`${f.stateDir}/`);
    const row = table.find((r) => r.id === (inBrain ? 20 : inState ? 21 : 1))!;
    const existed =
      path === f.brain ||
      path === f.stateDir ||
      path === f.journalDir ||
      path === f.dbPath ||
      path === `${f.dbPath}-wal`;
    const isDirectory =
      path === f.brain || path === f.stateDir || path === f.journalDir || !existed;
    const ino =
      path === f.brain
        ? 256n
        : path === f.stateDir
          ? (overrides.stateDirIno ?? 256n)
          : path === `${f.dbPath}-wal`
            ? (overrides.walIno ?? 901n)
            : 500n;
    return {
      target: existed ? path : f.stateDir,
      existed,
      dev: inBrain ? brainDev : inState ? stateDev : 99n,
      ino,
      isDirectory,
      mntId: row.id,
      row,
    };
  };
  return {
    platform: overrides.platform ?? "linux",
    hasBrainBoundary: () => overrides.hasBrainBoundary ?? true,
    readMountinfo: () => rows,
    observeIdentity,
  };
}

describe("evaluateStateBoundary host conditions (#4301)", () => {
  test("qualifies sibling Btrfs subvolumes and distinct local filesystems", () => {
    const f = makeFixture();
    const layout = {
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths: [{ setting: "turn journal", path: f.journalDir }],
    };
    const siblingBtrfs = evaluateStateBoundary(layout, syntheticHost(f));
    expect(siblingBtrfs.kind, "SIBLING_BTRFS_SUBVOLUMES_QUALIFY").toBe("qualified");

    const distinctExt4 = evaluateStateBoundary(
      layout,
      syntheticHost(f, { stateFstype: "ext4", stateSb: "8:2", stateDev: 2050n }),
    );
    expect(distinctExt4.kind, "DISTINCT_FILESYSTEMS_QUALIFY").toBe("qualified");
    if (siblingBtrfs.kind === "qualified" && distinctExt4.kind === "qualified") {
      expect(siblingBtrfs.fingerprint).not.toBe(distinctExt4.fingerprint);
    }
  });

  test("fails closed to walk for every unsupported or shared host condition", () => {
    const f = makeFixture();
    const layout = {
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths: [{ setting: "turn journal", path: f.journalDir }],
    };

    expect(
      evaluateStateBoundary(layout, syntheticHost(f, { platform: "darwin" })),
      "NON_LINUX_WALKS",
    ).toMatchObject({ kind: "walk", reason: "unsupported_platform" });

    expect(
      evaluateStateBoundary(layout, syntheticHost(f, { hasBrainBoundary: false })),
      "MISSING_BRAIN_BOUNDARY_WALKS",
    ).toMatchObject({ kind: "walk", reason: "brain_boundary" });

    expect(
      evaluateStateBoundary(layout, syntheticHost(f, { stateDev: 42n })),
      "SHARED_DEVICE_WALKS",
    ).toMatchObject({ kind: "walk", reason: "shared_volume" });

    expect(
      evaluateStateBoundary(
        layout,
        syntheticHost(f, {
          brainFstype: "ext4",
          stateFstype: "ext4",
          brainSb: "8:5",
          stateSb: "8:5",
          brainDev: 10n,
          stateDev: 11n,
        }),
      ),
      "SHARED_NON_BTRFS_SUPERBLOCK_WALKS",
    ).toMatchObject({ kind: "walk", reason: "shared_volume" });

    for (const fstype of ["overlay", "fuse.sshfs", "nfs4"]) {
      expect(SUPPORTED_BOUNDARY_FSTYPES.has(fstype)).toBe(false);
      expect(
        evaluateStateBoundary(layout, syntheticHost(f, { stateFstype: fstype, stateSb: "0:77" })),
        `UNSUPPORTED_FSTYPE_${fstype}_WALKS`,
      ).toMatchObject({ kind: "walk", reason: "unsupported_filesystem" });
    }

    // Nested Btrfs subvolume backing paths on the same superblock fail closed to walk even with distinct st_dev.
    expect(
      evaluateStateBoundary(layout, syntheticHost(f, { brainRoot: "/", stateRoot: "/state" })),
      "BTRFS_BRAIN_ANCESTOR_ROOT_WALKS",
    ).toMatchObject({ kind: "walk", reason: "mount_alias" });
    expect(
      evaluateStateBoundary(
        layout,
        syntheticHost(f, { brainRoot: "/brain", stateRoot: "/brain/sub" }),
      ),
      "BTRFS_NESTED_STATE_SUBVOLUME_WALKS",
    ).toMatchObject({ kind: "walk", reason: "mount_alias" });
    expect(
      evaluateStateBoundary(layout, syntheticHost(f, { brainRoot: "/brain", stateRoot: "/" })),
      "BTRFS_STATE_ANCESTOR_ROOT_WALKS",
    ).toMatchObject({ kind: "walk", reason: "mount_alias" });

    // Descendant mount inside brain aliasing state's superblock.
    expect(
      evaluateStateBoundary(
        layout,
        syntheticHost(f, {
          stateFstype: "ext4",
          stateSb: "8:9",
          stateDev: 99n,
          extraMounts: [
            mountRow({
              id: 30,
              parent: 20,
              sb: "8:9",
              point: join(f.brain, "alias"),
              fstype: "ext4",
            }),
          ],
        }),
      ),
      "BRAIN_DESCENDANT_MOUNT_ALIAS_WALKS",
    ).toMatchObject({ kind: "walk", reason: "mount_alias" });

    // Descendant mount inside state aliasing brain's superblock.
    expect(
      evaluateStateBoundary(
        layout,
        syntheticHost(f, {
          stateFstype: "ext4",
          stateSb: "8:9",
          stateDev: 99n,
          extraMounts: [
            mountRow({
              id: 31,
              parent: 21,
              sb: "0:42",
              point: join(f.journalDir, "alias"),
              fstype: "btrfs",
            }),
          ],
        }),
      ),
      "STATE_DESCENDANT_MOUNT_ALIAS_WALKS",
    ).toMatchObject({ kind: "walk", reason: "mount_alias" });

    // Recycled/moved mnt_id whose mount point is not an ancestor of target fails closed to identity_read_failed.
    expect(
      evaluateStateBoundary(layout, {
        ...syntheticHost(f),
        observeIdentity: (path, rows) => {
          const base = syntheticHost(f).observeIdentity!(path, rows);
          if (path === f.dbPath) {
            return { ...base, row: { ...base.row, point: "/unrelated/moved-mount" } };
          }
          return base;
        },
      }),
      "NON_PREFIX_MOUNT_POINT_WALKS",
    ).toMatchObject({ kind: "walk", reason: "identity_read_failed" });

    // Failed identity reads always fail closed to walk.
    expect(
      evaluateStateBoundary(layout, { ...syntheticHost(f), readMountinfo: () => undefined }),
      "EMPTY_MOUNTINFO_WALKS",
    ).toMatchObject({ kind: "walk", reason: "identity_read_failed" });

    expect(
      evaluateStateBoundary(layout, {
        ...syntheticHost(f),
        observeIdentity: () => {
          throw new Error("EACCES reading fdinfo");
        },
      }),
      "IDENTITY_READ_ERROR_WALKS",
    ).toMatchObject({ kind: "walk", reason: "identity_read_failed" });
  });

  test("refuses symlink or lexical containment inside brain even when boundary identity would qualify", () => {
    const f = makeFixture();
    const link = join(f.stateDir, "link-into-brain");
    symlinkSync(join(f.brain, "notes"), link);
    const verdict = evaluateStateBoundary(
      { brainPath: f.brain, privateStatePaths: [{ setting: "turn journal", path: link }] },
      syntheticHost(f),
    );
    expect(verdict, "SYMLINK_CONTAINMENT_STILL_REFUSED").toMatchObject({
      kind: "refused",
      refusal: { available: false, reason: "private_state_in_brain" },
    });
  });

  test("an unreadable earlier path never hides a later confirmed in-brain containment refusal, and otherwise delegates to walk retry", () => {
    const f = makeFixture();
    const loopA = join(f.stateDir, "loop-a");
    const loopB = join(f.stateDir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const inBrain = join(f.brain, "notes", "secret-state");

    // Earlier symlink loop must NOT hide a later confirmed in-brain exposure.
    const confirmed = evaluateStateBoundary(
      {
        brainPath: f.brain,
        privateStatePaths: [
          { setting: "unreadable loop", path: loopA },
          { setting: "turn journal", path: inBrain },
        ],
      },
      syntheticHost(f),
    );
    expect(confirmed, "UNREADABLE_EARLIER_PATH_DOES_NOT_HIDE_EXPOSURE").toMatchObject({
      kind: "refused",
      refusal: { available: false, reason: "private_state_in_brain" },
    });

    // Without a confirmed containment refusal, canonical() error delegates to walk (preserving operationalStateRefusal's 3-attempt retry).
    const delegated = evaluateStateBoundary(
      {
        brainPath: f.brain,
        privateStatePaths: [{ setting: "unreadable loop", path: loopA }],
      },
      syntheticHost(f),
    );
    expect(delegated, "CANONICAL_ERROR_DELEGATES_TO_WALK_RETRY").toMatchObject({
      kind: "walk",
      reason: "identity_read_failed",
    });
  });

  test("fingerprint stays stable for unrelated mounts and WAL inode churn, but changes on relevant mount or config changes", () => {
    const f = makeFixture();
    const layout = {
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths: [{ setting: "turn journal", path: f.journalDir }],
    };
    const base = evaluateStateBoundary(layout, syntheticHost(f));
    expect(base.kind).toBe("qualified");
    if (base.kind !== "qualified") throw new Error("expected qualified");

    // Unrelated mount elsewhere on host does not invalidate fingerprint.
    const unrelated = evaluateStateBoundary(
      layout,
      syntheticHost(f, {
        extraMounts: [
          mountRow({ id: 40, parent: 1, sb: "8:88", point: "/mnt/unrelated", fstype: "ext4" }),
        ],
      }),
    );
    expect(unrelated).toEqual(base);

    // SQLite WAL file inode rotation on the same separate volume does not force unnecessary walks.
    const walRotated = evaluateStateBoundary(layout, syntheticHost(f, { walIno: 999n }));
    expect(walRotated).toEqual(base);

    // Benign descendant mount under brain changes fingerprint -> forces requalification walk.
    const benignMount = evaluateStateBoundary(
      layout,
      syntheticHost(f, {
        stateFstype: "ext4",
        stateSb: "8:2",
        stateDev: 2050n,
        extraMounts: [
          mountRow({ id: 41, parent: 20, sb: "8:77", point: join(f.brain, "sub"), fstype: "ext4" }),
        ],
      }),
    );
    const baseExt4 = evaluateStateBoundary(
      layout,
      syntheticHost(f, { stateFstype: "ext4", stateSb: "8:2", stateDev: 2050n }),
    );
    expect(benignMount.kind).toBe("qualified");
    expect(baseExt4.kind).toBe("qualified");
    if (benignMount.kind === "qualified" && baseExt4.kind === "qualified") {
      expect(benignMount.fingerprint, "BENIGN_DESCENDANT_MOUNT_CHANGES_FINGERPRINT").not.toBe(
        baseExt4.fingerprint,
      );
    }

    // Benign descendant mount under a state directory root also changes fingerprint -> forces requalification walk.
    const benignStateMount = evaluateStateBoundary(
      layout,
      syntheticHost(f, {
        stateFstype: "ext4",
        stateSb: "8:2",
        stateDev: 2050n,
        extraMounts: [
          mountRow({
            id: 42,
            parent: 21,
            sb: "8:78",
            point: join(f.journalDir, "sub"),
            fstype: "ext4",
          }),
        ],
      }),
    );
    expect(benignStateMount.kind).toBe("qualified");
    if (benignStateMount.kind === "qualified" && baseExt4.kind === "qualified") {
      expect(
        benignStateMount.fingerprint,
        "BENIGN_STATE_DESCENDANT_MOUNT_CHANGES_FINGERPRINT",
      ).not.toBe(baseExt4.fingerprint);
    }

    // Changing store configuration changes fingerprint.
    const addedStore = evaluateStateBoundary(
      {
        ...layout,
        privateStatePaths: [
          ...layout.privateStatePaths,
          { setting: "BRAIN_UI_COMPUTE_STATE_DIR", path: join(f.stateDir, "compute") },
        ],
      },
      syntheticHost(f),
    );
    expect(addedStore.kind).toBe("qualified");
    if (addedStore.kind === "qualified") {
      expect(addedStore.fingerprint, "STORE_CONFIG_CHANGE_CHANGES_FINGERPRINT").not.toBe(
        base.fingerprint,
      );
    }

    // Swapping a state directory inode changes fingerprint.
    const swappedDir = evaluateStateBoundary(layout, syntheticHost(f, { stateDirIno: 9999n }));
    expect(swappedDir.kind).toBe("qualified");
    if (swappedDir.kind === "qualified") {
      expect(swappedDir.fingerprint, "DIRECTORY_INODE_SWAP_CHANGES_FINGERPRINT").not.toBe(
        base.fingerprint,
      );
    }
  });
});

describe("observePathIdentity on real Linux /proc (#4301)", () => {
  test.skipIf(process.platform !== "linux")(
    "reads descriptor-anchored dev, ino, mnt_id and falls back to existing ancestor",
    () => {
      const f = makeFixture();
      const rows = parseMountinfo(readFileSync("/proc/self/mountinfo", "utf8"))!;
      expect(rows.length).toBeGreaterThan(0);

      const existing = observePathIdentity(f.dbPath, rows);
      expect(existing.existed).toBe(true);
      expect(existing.isDirectory).toBe(false);
      expect(existing.target).toBe(f.dbPath);
      expect(existing.row.id).toBe(existing.mntId);

      const absent = observePathIdentity(join(f.stateDir, "not-created-yet", "child.db"), rows);
      expect(absent.existed).toBe(false);
      expect(absent.isDirectory).toBe(true);
      expect(absent.target).toBe(f.stateDir);

      // Recycled/moved mnt_id whose row.point no longer contains target is refused.
      const movedRows = rows.map((row) =>
        row.id === existing.mntId ? { ...row, point: "/unrelated/moved-mount" } : row,
      );
      expect(
        () => observePathIdentity(f.dbPath, movedRows),
        "OBSERVE_IDENTITY_REFUSES_NON_PREFIX_MOUNT",
      ).toThrow("does not contain");

      const link = join(f.stateDir, "db-link");
      symlinkSync(f.dbPath, link);
      // observePathIdentity refuses a symlink via O_PATH|O_NOFOLLOW + fstatSync().isSymbolicLink().
      expect(() => observePathIdentity(link, rows), "OBSERVE_IDENTITY_REFUSES_SYMLINK").toThrow(
        "symbolic link",
      );
      // Canonical resolution happens before observePathIdentity in evaluateStateBoundary; verify recordPinnedStatePaths tracks canonical targets monotonically.
      const pinned = new Map<string, string>();
      expect(recordPinnedStatePaths({ brainPath: f.brain, dbPath: link }, pinned)).toEqual([]);
      expect(pinned.has(f.dbPath)).toBe(true);
      expect(pinned.has(`${f.dbPath}-wal`)).toBe(true);
      expect(pinned.has(`${f.dbPath}-shm`)).toBe(true);
      expect(pinned.has(`${f.dbPath}-journal`)).toBe(true);
    },
  );
});

describe("createHostBoundary stateBoundary lifecycle (#4301)", () => {
  test("walks once on initial qualification, skips warm walks in boundary mode, requalifies on change, and mints no walk receipt when boundary skipped the walk", async () => {
    const f = makeFixture();
    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true });
    const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(async () => ({
      ok: true,
    }));
    let evalResult: ReturnType<typeof evaluateStateBoundary> = {
      kind: "qualified",
      fingerprint: "fp-initial",
      resolvedPaths: [],
    };
    const evalSpy = spyOn(operationalState, "evaluateStateBoundary").mockImplementation(
      () => evalResult,
    );
    const walkSpy = spyOn(operationalState, "operationalStateRefusal");
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths: [{ setting: "turn journal", path: f.journalDir }],
      exec: {},
    });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view1 = createFixtureWorkerStartupView(f.brain);
    const view2 = createFixtureWorkerStartupView(f.brain);
    const view3 = createFixtureWorkerStartupView(f.brain);
    cleanups.push(() => {
      void view1.cleanup();
      void view2.cleanup();
      void view3.cleanup();
    });
    try {
      const scanCounts: Array<{ name: string; scans: number; entries: number }> = [];
      const timer = (name: string) => {
        let meta: { aliasScan?: { scans: number; entries: number } } | undefined;
        const end = () => {
          if (meta?.aliasScan) scanCounts.push({ name, ...meta.aliasScan });
        };
        end.annotate = (value: Record<string, unknown>) => {
          meta = value as typeof meta;
        };
        return end;
      };

      // 1. Cold admission: boundary_private_state walks once to qualify fp-initial;
      //    boundary_recheck matches fp-initial and does zero walks.
      const first = await boundary.prepare(undefined, view1, timer);
      expect(first).toEqual({ available: true });
      expect(walkSpy, "INITIAL_QUALIFICATION_WALKS_ONCE").toHaveBeenCalledTimes(1);
      expect(boundary.privateStateStatus?.().stateBoundary).toMatchObject({
        mode: "boundary",
        checkedAt: expect.any(Number),
      });
      expect(boundary.privateStateStatus?.().stateBoundary.reason).toBeUndefined();
      expect(scanCounts.find((s) => s.name === "boundary_private_state")!.scans).toBeGreaterThan(0);
      expect(scanCounts.find((s) => s.name === "boundary_recheck")).toEqual({
        name: "boundary_recheck",
        scans: 0,
        entries: 0,
      });

      // 2. Warm admission in boundary mode: zero directory reads and NO walk receipt minted (2026-11-28 ruling).
      scanCounts.length = 0;
      const warm = await boundary.prepare(undefined, view2, timer);
      expect(warm).toEqual({ available: true });
      expect(walkSpy, "WARM_BOUNDARY_ADMISSION_ZERO_WALKS").toHaveBeenCalledTimes(1);
      expect(scanCounts, "WARM_BOUNDARY_ADMISSION_ZERO_SCANS").toEqual([
        { name: "boundary_private_state", scans: 0, entries: 0 },
      ]);
      expect(takeAdmissionWalk(view2), "BOUNDARY_MODE_NEVER_MINTS_WALK_RECEIPT").toBeUndefined();

      // 3. Relevant mount or config change (new fingerprint): requalifies with ONE walk, then warm again.
      evalResult = { kind: "qualified", fingerprint: "fp-after-benign-mount", resolvedPaths: [] };
      const requal = await boundary.prepare(undefined, view3, timer);
      expect(requal).toEqual({ available: true });
      expect(walkSpy, "CHANGED_FINGERPRINT_REQUALIFIES_ONCE").toHaveBeenCalledTimes(2);
      expect(takeAdmissionWalk(view3), "REQUALIFYING_WALK_MINTS_RECEIPT").toBeDefined();

      // Next warm admission after requalification skips walk again.
      const warmAgain = await boundary.prepare(undefined, view2, timer);
      expect(warmAgain).toEqual({ available: true });
      expect(walkSpy, "WARM_AFTER_REQUALIFICATION_ZERO_WALKS").toHaveBeenCalledTimes(2);

      // 4. Moving state onto brain's volume falls back to walk mode with explicit reason.
      evalResult = { kind: "walk", reason: "shared_volume", detail: "shared dev" };
      const fallback = await boundary.prepare(undefined, view2, timer);
      expect(fallback).toEqual({ available: true });
      expect(walkSpy, "SHARED_VOLUME_FALLS_BACK_TO_WALK").toHaveBeenCalledTimes(3);
      expect(boundary.privateStateStatus?.().stateBoundary).toMatchObject({
        mode: "walk",
        reason: "shared_volume",
      });
    } finally {
      evalSpy.mockRestore();
      walkSpy.mockRestore();
      maintenance.mockRestore();
      probe.mockRestore();
    }
  });

  test("retargeting a DB symlink after qualification forces a requalification walk that catches an alias on the old DB (#4301)", async () => {
    const f = makeFixture();
    const dirA = join(f.root, "state-a");
    const dirB = join(f.root, "state-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    const dbA = join(dirA, "ui.db");
    const dbB = join(dirB, "ui.db");
    writeFileSync(dbA, "odysseus-open-db\n");
    writeFileSync(dbB, "odysseus-retargeted-db\n");
    const dbLink = join(f.root, "current-ui.db");
    symlinkSync(dbA, dbLink);

    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true });
    const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(async () => ({
      ok: true,
    }));
    // Real evaluateStateBoundary logic with synthetic distinct mount identities so
    // fingerprint tracks the actual pinned + current canonical paths.
    const realEval = operationalState.evaluateStateBoundary;
    const evalSpy = spyOn(operationalState, "evaluateStateBoundary").mockImplementation(
      (layout, opts) =>
        realEval(layout, {
          ...opts,
          platform: "linux",
          hasBrainBoundary: () => true,
          readMountinfo: () => [
            mountRow({ id: 1, parent: 0, sb: "8:1", point: "/", fstype: "ext4" }),
            mountRow({
              id: 20,
              parent: 1,
              sb: "0:42",
              point: f.brain,
              fstype: "btrfs",
              root: "/brain",
            }),
            mountRow({ id: 21, parent: 1, sb: "8:2", point: dirA, fstype: "ext4" }),
            mountRow({ id: 22, parent: 1, sb: "8:3", point: dirB, fstype: "ext4" }),
          ],
          observeIdentity: (path, rows) => {
            const id =
              path === f.brain || path.startsWith(`${f.brain}/`)
                ? 20
                : path === dirA || path.startsWith(`${dirA}/`)
                  ? 21
                  : path === dirB || path.startsWith(`${dirB}/`)
                    ? 22
                    : 1;
            const row = rows.find((r) => r.id === id)!;
            return {
              target: path,
              existed: true,
              dev: BigInt(id),
              ino: BigInt(id * 10),
              isDirectory: path === f.brain || path === dirA || path === dirB,
              mntId: id,
              row,
            };
          },
        }),
    );
    const boundary = createHostBoundary({ brainPath: f.brain, dbPath: dbLink, exec: {} });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view = createFixtureWorkerStartupView(f.brain);
    cleanups.push(() => {
      void view.cleanup();
    });
    try {
      // Qualify with dbLink -> dirA/ui.db.
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("boundary");

      // Retarget symlink to dirB/ui.db AND hard-link the previously open dirA/ui.db into brain.
      unlinkSync(dbLink);
      symlinkSync(dbB, dbLink);
      linkSync(dbA, join(f.brain, "notes", "aliased-open-db.md"));

      // Next admission detects the changed canonical set, walks BOTH dirB and pinned dirA, and refuses!
      const refused = await boundary.prepare(undefined, view);
      expect(refused, "RETARGETED_SYMLINK_STILL_CATCHES_OLD_OPEN_DB_ALIAS").toMatchObject({
        available: false,
        reason: "database_in_brain",
      });
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("walk");
    } finally {
      evalSpy.mockRestore();
      maintenance.mockRestore();
      probe.mockRestore();
    }
  });

  test("fingerprint shift during the qualifying walk re-walks the post-shift layout, refuses an introduced alias, and never mints a receipt", async () => {
    const f = makeFixture();
    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true });
    const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(async () => ({
      ok: true,
    }));
    let call = 0;
    const evalSpy = spyOn(operationalState, "evaluateStateBoundary").mockImplementation(() => ({
      kind: "qualified",
      fingerprint: `fp-${++call}`,
      resolvedPaths: [],
    }));
    const realWalk = operationalState.operationalStateRefusal;
    let walkCount = 0;
    const walkSpy = spyOn(operationalState, "operationalStateRefusal").mockImplementation(
      (layout, counts) => {
        walkCount++;
        const res = realWalk(layout, counts);
        // Simulate an alias appearing during the first qualifying walk right before post-walk check.
        if (walkCount === 1) linkSync(f.dbPath, join(f.brain, "notes", "shifted-alias.md"));
        return res;
      },
    );
    const boundary = createHostBoundary({ brainPath: f.brain, dbPath: f.dbPath, exec: {} });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view = createFixtureWorkerStartupView(f.brain);
    cleanups.push(() => {
      void view.cleanup();
    });
    try {
      const refused = await boundary.prepare(undefined, view);
      expect(refused, "POST_SHIFT_WALK_REFUSES_INTRODUCED_ALIAS").toMatchObject({
        available: false,
        reason: "database_in_brain",
      });
      expect(walkCount, "POST_SHIFT_LAYOUT_IS_WALKED_AGAIN").toBe(2);
      expect(boundary.privateStateStatus?.().stateBoundary).toMatchObject({
        mode: "walk",
        reason: "state_paths_changed",
      });
      expect(takeAdmissionWalk(view), "SHIFTED_WALK_NEVER_MINTS_RECEIPT").toBeUndefined();

      // Remove the alias and verify a clean shift still re-walks and withholds the receipt.
      unlinkSync(join(f.brain, "notes", "shifted-alias.md"));
      walkSpy.mockRestore();
      const result = await boundary.prepare(undefined, view);
      expect(result).toEqual({ available: true });
      expect(boundary.privateStateStatus?.().stateBoundary).toMatchObject({
        mode: "walk",
        reason: "state_paths_changed",
      });
      expect(
        takeAdmissionWalk(view),
        "CLEAN_SHIFTED_WALK_STILL_NEVER_MINTS_RECEIPT",
      ).toBeUndefined();
    } finally {
      walkSpy.mockRestore();
      evalSpy.mockRestore();
      maintenance.mockRestore();
      probe.mockRestore();
    }
  });

  test("real evaluateStateBoundary requalifies once when a benign mount appears under a state root or an absent state root is created (#4301)", async () => {
    const f = makeFixture();
    const absentCompute = join(f.stateDir, "compute");
    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true });
    const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(async () => ({
      ok: true,
    }));
    let extraMounts: MountRow[] = [];
    const realEval = operationalState.evaluateStateBoundary;
    const evalSpy = spyOn(operationalState, "evaluateStateBoundary").mockImplementation(
      (layout, opts) => {
        const host = syntheticHost(f, {
          stateFstype: "ext4",
          stateSb: "8:2",
          stateDev: 2050n,
          extraMounts,
        });
        const baseObserve = host.observeIdentity!;
        return realEval(layout, {
          ...opts,
          ...host,
          observeIdentity: (path, rows) => {
            const observed = baseObserve(path, rows);
            if (path === absentCompute) {
              const present = existsSync(path);
              return {
                ...observed,
                target: present ? path : f.stateDir,
                existed: present,
                isDirectory: true,
                ino: present ? 777n : observed.ino,
              };
            }
            return observed;
          },
        });
      },
    );
    const walkSpy = spyOn(operationalState, "operationalStateRefusal");
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths: [
        { setting: "turn journal", path: f.journalDir },
        { setting: "BRAIN_UI_COMPUTE_STATE_DIR", path: absentCompute },
      ],
      exec: {},
    });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view = createFixtureWorkerStartupView(f.brain);
    cleanups.push(() => {
      void view.cleanup();
    });
    try {
      // 1. Initial qualification walks once (absentCompute does not exist yet).
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy).toHaveBeenCalledTimes(1);
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("boundary");

      // Warm admission does zero walks.
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy).toHaveBeenCalledTimes(1);

      // 2. Benign descendant mount under journalDir forces ONE requalification walk.
      extraMounts = [
        mountRow({
          id: 45,
          parent: 21,
          sb: "8:79",
          point: join(f.journalDir, "sub"),
          fstype: "ext4",
        }),
      ];
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy, "BENIGN_STATE_DESCENDANT_MOUNT_REQUALIFIES").toHaveBeenCalledTimes(2);
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("boundary");

      // Warm admission after benign mount does zero walks.
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy).toHaveBeenCalledTimes(2);

      // 3. Creating previously absent state root forces ONE requalification walk.
      mkdirSync(absentCompute, { recursive: true });
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy, "CREATED_ABSENT_STATE_ROOT_REQUALIFIES").toHaveBeenCalledTimes(3);
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("boundary");

      // Warm admission after creation returns to zero walks.
      expect(await boundary.prepare(undefined, view)).toEqual({ available: true });
      expect(walkSpy).toHaveBeenCalledTimes(3);
    } finally {
      walkSpy.mockRestore();
      evalSpy.mockRestore();
      maintenance.mockRestore();
      probe.mockRestore();
    }
  });

  test("fixing a state symlink that transiently pointed inside the brain recovers without restart (#4301)", async () => {
    const f = makeFixture();
    const dbLink = join(f.root, "transient-ui.db");
    const inBrainTarget = join(f.brain, "notes", "transient.db");
    writeFileSync(inBrainTarget, "transient\n");
    symlinkSync(inBrainTarget, dbLink);

    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true });
    const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(async () => ({
      ok: true,
    }));
    const realEval = operationalState.evaluateStateBoundary;
    const evalSpy = spyOn(operationalState, "evaluateStateBoundary").mockImplementation(
      (layout, opts) =>
        realEval(layout, {
          ...opts,
          ...syntheticHost(f, { stateFstype: "ext4", stateSb: "8:2", stateDev: 2050n }),
        }),
    );
    const boundary = createHostBoundary({ brainPath: f.brain, dbPath: dbLink, exec: {} });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view = createFixtureWorkerStartupView(f.brain);
    cleanups.push(() => {
      void view.cleanup();
    });
    try {
      // Refused while symlink points inside brain, without pinning the in-brain target.
      expect(
        await boundary.prepare(undefined, view),
        "TRANSIENT_IN_BRAIN_SYMLINK_REFUSED",
      ).toMatchObject({
        available: false,
        reason: "database_in_brain",
      });

      // Fix symlink back to valid outside DB -> next admission recovers cleanly without restart.
      unlinkSync(dbLink);
      symlinkSync(f.dbPath, dbLink);
      expect(
        await boundary.prepare(undefined, view),
        "FIXED_SYMLINK_RECOVERS_WITHOUT_RESTART",
      ).toEqual({
        available: true,
      });
      expect(boundary.privateStateStatus?.().stateBoundary.mode).toBe("boundary");
    } finally {
      evalSpy.mockRestore();
      maintenance.mockRestore();
      probe.mockRestore();
    }
  });
});
