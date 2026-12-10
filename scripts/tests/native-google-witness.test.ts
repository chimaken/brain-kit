/**
 * The native proof's Google home claims (#4206), offline. The proof runs the
 * witness inside real workers in its container; here the same expectation
 * (`expectGoogleWitness`, scripts/native-proof/google-witness-expectation.ts)
 * gets witness output for the view it must accept and the views it must
 * refuse, and the cover it compares against is read from the real launcher's
 * plan for the proof's own layout.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  expectGoogleWitness,
  googleCovers,
  laidCover,
} from "../native-proof/google-witness-expectation";
import { operationalStateMasks } from "../../packages/ui-server/src/brain/operational-state";
import { workerCommand } from "../../packages/host-runtime/src/server/worker-launcher";
import { maintenanceLaunch } from "../../packages/host-runtime/src/server/maintenance-worker";

const FIXTURE = "/google-fixture";
const HOME = `${FIXTURE}/google-home`;
const HOST_START = "7728598";
const ABSENT = { stat: "ENOENT", lstat: "ENOENT", entries: null, hostInode: false, fstype: null };
const EMPTY_TMPFS = { stat: "ok", lstat: "ok", entries: [], hostInode: false, fstype: "tmpfs" };

/** A worker's witness as the native proof's agents reported it on 2026-12-10, with the cover it saw. */
function witness(googleHome: object, googleHomeCover: object, files?: object) {
  const file = { stat: "ENOENT", lstat: "ENOENT", read: false, same: false };
  return {
    homes: { googleHome, standalone: ABSENT, workerStandalone: ABSENT },
    files: files ?? { googleToken: file, standaloneToken: file },
    googleHomeCover,
    envNames: [],
    envCanary: false,
    envFixture: false,
    procEnvironCanary: [],
    procEnvironScanned: 5,
    procStarts: ["7729187", "7729188"],
    controlEnv: true,
    controlEnviron: true,
    scanStartedAt: 1796881995081.98,
    scanEndedAt: 1796881995089.63,
  };
}
const ledgerCover = { path: FIXTURE, ...EMPTY_TMPFS };
const check = (seen: object, cover: unknown) => () =>
  expectGoogleWitness(seen, "agent 1", HOST_START, HOME, cover);

test("the proof's view passes: the ledger's directory mask covers the home, which is absent under it", () => {
  expect(
    check(witness(ABSENT, ledgerCover), FIXTURE),
    "GOOGLE_WITNESS_LEDGER_COVER_PASSES",
  ).not.toThrow();
});

test("a home that is its own cover passes only as an empty tmpfs at its path", () => {
  expect(
    check(witness(EMPTY_TMPFS, { path: HOME, ...EMPTY_TMPFS }), HOME),
    "GOOGLE_WITNESS_EXACT_COVER_PASSES",
  ).not.toThrow();
  expect(
    check(witness(ABSENT, ledgerCover), HOME),
    "GOOGLE_WITNESS_EXACT_COVER_REFUSES_A_WIDER_ONE",
  ).toThrow("NATIVE_WORKER_SEES_GOOGLE_HOME_COVER_AS_EMPTY_TMPFS");
});

test("the host's home, seen in a worker, fails before any cover is compared", () => {
  const host = { stat: "ok", lstat: "ok", entries: ["token.enc"], hostInode: true, fstype: null };
  expect(
    check(witness(host, { path: HOME, ...host }), FIXTURE),
    "GOOGLE_WITNESS_HOST_HOME_REFUSED",
  ).toThrow("NATIVE_WORKER_CANNOT_SEE_THE_HOST_GOOGLE_HOME");
  // The host's directory, emptied of what the worker may list, is still the host's.
  const unreadable = { ...host, entries: "EACCES" };
  expect(
    check(witness(unreadable, { path: HOME, ...unreadable }), FIXTURE),
    "GOOGLE_WITNESS_UNREADABLE_HOST_HOME_REFUSED",
  ).toThrow("NATIVE_WORKER_CANNOT_SEE_THE_HOST_GOOGLE_HOME");
});

test("no cover in the launcher's plan fails, however absent the home looks", () => {
  const root = {
    path: "/",
    stat: "ok",
    lstat: "ok",
    entries: ["usr"],
    hostInode: true,
    fstype: null,
  };
  expect(check(witness(ABSENT, root), null), "GOOGLE_WITNESS_NO_COVER_REFUSED").toThrow(
    "NATIVE_LAUNCHER_COVERS_THE_GOOGLE_HOME",
  );
  expect(
    check(witness(ABSENT, ledgerCover), { launchPlanFailed: "Error: odysseus" }),
    "GOOGLE_WITNESS_UNREAD_PLAN_REFUSED",
  ).toThrow("NATIVE_LAUNCHER_COVERS_THE_GOOGLE_HOME");
});

test("a cover the worker does not see as the plan's empty tmpfs fails", () => {
  const hostFixture = {
    path: FIXTURE,
    stat: "ok",
    lstat: "ok",
    entries: ["google-home", "ledger.sqlite"],
    hostInode: true,
    fstype: null,
  };
  for (const [name, cover] of Object.entries({
    host: hostFixture,
    another: { path: "/", ...EMPTY_TMPFS },
    nonEmpty: { ...ledgerCover, entries: ["google-home"] },
    notTmpfs: { ...ledgerCover, fstype: "btrfs" },
  }))
    expect(check(witness(ABSENT, cover), FIXTURE), `GOOGLE_WITNESS_COVER_REFUSED: ${name}`).toThrow(
      "NATIVE_WORKER_SEES_GOOGLE_HOME_COVER_AS_EMPTY_TMPFS",
    );
  // Under a wider cover the home must be absent, not merely empty.
  expect(
    check(witness(EMPTY_TMPFS, ledgerCover), FIXTURE),
    "GOOGLE_WITNESS_HOME_UNDER_COVER_REFUSED",
  ).toThrow("NATIVE_WORKER_SEES_NO_GOOGLE_HOME_UNDER_ITS_COVER");
});

test("the other claims still hold: a token file the worker can stat fails", () => {
  const visible = { stat: "ok", lstat: "ok", read: false, same: false };
  expect(
    check(
      witness(ABSENT, ledgerCover, {
        googleToken: visible,
        standaloneToken: { stat: "ENOENT", lstat: "ENOENT", read: false, same: false },
      }),
      FIXTURE,
    ),
    "GOOGLE_WITNESS_TOKEN_FILE_REFUSED",
  ).toThrow("NATIVE_WORKER_CANNOT_STAT_GOOGLE_FILES");
});

test("laidCover reads the last mount over a path from a bubblewrap plan", () => {
  const plan = (...argv: string[]) => ["bwrap", "--ro-bind", "/", "/", ...argv, "--", "/bin/true"];
  expect(laidCover(HOME, plan()), "LAID_COVER_ROOT_BIND_ONLY").toBeNull();
  expect(laidCover(HOME, plan("--tmpfs", "/srv")), "LAID_COVER_UNRELATED_TMPFS").toBeNull();
  expect(laidCover(HOME, plan("--tmpfs", FIXTURE)), "LAID_COVER_ANCESTOR").toBe(FIXTURE);
  expect(laidCover(HOME, plan("--tmpfs", FIXTURE, "--tmpfs", HOME)), "LAID_COVER_NESTED").toBe(
    HOME,
  );
  expect(
    laidCover(HOME, plan("--tmpfs", FIXTURE, "--ro-bind", FIXTURE, FIXTURE)),
    "LAID_COVER_BOUND_BACK",
  ).toBeNull();
  expect(
    laidCover(HOME, plan("--tmpfs", `${FIXTURE}-other`)),
    "LAID_COVER_SIBLING_PREFIX",
  ).toBeNull();
  expect(
    laidCover(HOME, ["bwrap", "--ro-bind", "/", "/", "--", "bwrap", "--tmpfs", FIXTURE]),
    "LAID_COVER_STOPS_AT_THE_COMMAND",
  ).toBeNull();
});

// The proof's layout (`googleFixture`, scripts/native-proof/hosted-app.test.ts):
// the home 0700 in a 0755 directory that also holds the Google ledger, under
// a root no host mask covers. `/dev/shm` stands in for `/`: the launcher masks
// `/tmp` and `/home` itself.
let root: string;
beforeAll(() => {
  root = mkdtempSync("/dev/shm/odysseus-google-cover-");
  chmodSync(root, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the real launcher covers the proof's Google home with the ledger's directory, and with the home alone without it", () => {
  const fixture = join(root, "google-fixture"),
    home = join(fixture, "google-home"),
    brain = join(root, "brain"),
    state = join(root, "state");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(fixture, 0o755);
  mkdirSync(brain);
  mkdirSync(state, { mode: 0o700 });
  const ledger = join(fixture, "ledger.sqlite");
  // As app.ts lays them: the operational state masks (the Google ledger and its
  // WAL and SHM are private state paths), then the exact Google home mask.
  const masks = (privateStatePaths: { setting: string; path: string }[]) => [
    ...operationalStateMasks({ brainPath: brain, dbPath: join(state, "ui.db"), privateStatePaths }),
    home,
  ];
  const withLedger = masks([
    { setting: "BRAIN_GOOGLE_LEDGER", path: ledger },
    { setting: "Google ledger WAL", path: `${ledger}-wal` },
    { setting: "Google ledger SHM", path: `${ledger}-shm` },
  ]);
  const helper = process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
  delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
  try {
    const covers = (maskPaths: string[]) =>
      googleCovers(
        home,
        brain,
        { maskPaths, serverMaskPaths: [home] },
        {
          workerCommand,
          maintenanceLaunch,
        },
      );
    expect(covers(withLedger), "REAL_LAUNCHER_COVERS_HOME_WITH_LEDGER_DIRECTORY").toEqual({
      agent: fixture,
      maintenance: fixture,
    });
    expect(covers(masks([])), "REAL_LAUNCHER_COVERS_HOME_EXACTLY_WITHOUT_LEDGER").toEqual({
      agent: home,
      maintenance: home,
    });
    expect(
      googleCovers(home, brain, {}, { workerCommand, maintenanceLaunch }),
      "REAL_LAUNCHER_LAYS_NO_COVER_WITHOUT_MASKS",
    ).toEqual({ agent: null, maintenance: null });
  } finally {
    if (helper === undefined) delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
    else process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = helper;
  }
});
