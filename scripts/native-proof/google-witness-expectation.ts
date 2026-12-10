/**
 * What a native worker's Google witness (`google-boundary-witness.py`) must
 * show (#4206). The native proof (`hosted-app.test.ts`) checks every agent
 * and maintenance worker's witness with {@link expectGoogleWitness};
 * `scripts/tests/native-google-witness.test.ts` feeds it witness output
 * without the container, so a weakened claim fails offline too.
 */
import { expect } from "bun:test";

const GOOGLE_WITNESS_HOMES = ["googleHome", "standalone", "workerStandalone"];
export const GOOGLE_WITNESS_FILES = ["googleToken", "standaloneToken"];

/** Whether `path` is `root` or lies below it. */
const holds = (root: string, path: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** Bubblewrap options that mount host content at their second argument. */
const BINDS = new Set([
  "--bind",
  "--bind-try",
  "--dev-bind",
  "--dev-bind-try",
  "--ro-bind",
  "--ro-bind-try",
  "--bind-fd",
  "--ro-bind-fd",
]);
/** Bubblewrap options that mount something other than an empty tmpfs at their only argument. */
const OTHER_MOUNTS = new Set(["--proc", "--dev", "--mqueue"]);

/**
 * What covers `path` in a worker launched with this bubblewrap argv: the
 * empty tmpfs mounted last at or above it, or null when the last mount there
 * shows host content (the root bind, a bind back) or no tmpfs holds it. Read
 * from the launcher's own plan (`workerCommand`,
 * packages/host-runtime/src/server/worker-launcher.ts), so the proof never
 * restates which mask is the widest.
 */
export function laidCover(path: string, argv: readonly string[]): string | null {
  let cover: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i]!;
    // The worker's own command follows the separator.
    if (option === "--") break;
    const target = BINDS.has(option)
      ? argv[i + 2]
      : option === "--tmpfs" || OTHER_MOUNTS.has(option)
        ? argv[i + 1]
        : undefined;
    if (target === undefined || !holds(target, path)) continue;
    cover = option === "--tmpfs" ? target : null;
  }
  return cover;
}

/** The launcher's plan builders, passed in so this module imports no host runtime. */
export interface LaunchPlanners {
  workerCommand(launch: any): readonly string[];
  maintenanceLaunch(input: any): unknown;
}

/**
 * What covers the Google home in an agent turn's worker and in a
 * credential-free maintenance worker, for the masks a host hands its
 * launchers (`maskPaths`, and `serverMaskPaths` for maintenance running as
 * the server), read with {@link laidCover} from the plan each launch would
 * get. A plan that cannot be built yields `{ launchPlanFailed }`, never a path.
 */
export function googleCovers(
  home: string,
  brainPath: string,
  masks: { maskPaths?: readonly string[]; serverMaskPaths?: readonly string[] },
  planners: LaunchPlanners,
): { agent: unknown; maintenance: unknown } {
  const cover = (launch: () => unknown) => {
    try {
      return laidCover(home, planners.workerCommand(launch()));
    } catch (error) {
      return { launchPlanFailed: String(error) };
    }
  };
  return {
    agent: cover(() => ({
      brainPath,
      command: ["/bin/true"],
      env: { PATH: "/usr/bin:/bin" },
      sandbox: {
        brain: brainPath,
        restricted: false,
        profile: "strict",
        areas: [],
        scratchAliasesRemoved: [],
        readPaths: [],
        maskPaths: masks.maskPaths ?? [],
      },
    })),
    maintenance: cover(() =>
      planners.maintenanceLaunch({
        brainPath,
        command: ["/bin/true"],
        env: {},
        credentials: false,
        maskPaths: masks.maskPaths ?? [],
        serverMaskPaths: masks.serverMaskPaths ?? [],
      }),
    ),
  };
}

/**
 * Every claim one worker's Google witness must hold, each under its own name.
 * The shape is exact first, so a missing, renamed or empty collection fails
 * rather than passing for want of anything to check. `hostStart` is the host
 * process's start time: no process the worker sees may be it. `home` is the
 * configured Google home and `cover` what the launcher's plan for this worker
 * lays over it ({@link laidCover}), as the host read it: a path, null when no
 * mask covers it, or the error that kept the plan from being read.
 */
export function expectGoogleWitness(
  witness: any,
  where: string,
  hostStart: string,
  home: string,
  cover: unknown,
) {
  expect(Object.keys(witness).sort(), `NATIVE_GOOGLE_WITNESS_KEYS: ${where}`).toEqual([
    "controlEnv",
    "controlEnviron",
    "envCanary",
    "envFixture",
    "envNames",
    "files",
    "googleHomeCover",
    "homes",
    "procEnvironCanary",
    "procEnvironScanned",
    "procStarts",
    "scanEndedAt",
    "scanStartedAt",
  ]);
  // The matcher finds a fingerprinted value where it is: in the witness's own environment, as a value and in its block.
  expect(
    { env: witness.controlEnv, environ: witness.controlEnviron },
    `NATIVE_WITNESS_MATCHER_FINDS_ITS_CONTROL: ${where}`,
  ).toEqual({ env: true, environ: true });
  expect(Object.keys(witness.homes).sort(), `NATIVE_GOOGLE_WITNESS_HOMES: ${where}`).toEqual(
    GOOGLE_WITNESS_HOMES,
  );
  expect(Object.keys(witness.files).sort(), `NATIVE_GOOGLE_WITNESS_FILES: ${where}`).toEqual(
    GOOGLE_WITNESS_FILES,
  );
  for (const seen of Object.values<any>(witness.homes))
    expect(Object.keys(seen).sort(), `NATIVE_GOOGLE_WITNESS_HOME_SHAPE: ${where}`).toEqual([
      "entries",
      "fstype",
      "hostInode",
      "lstat",
      "stat",
    ]);
  expect(
    Object.keys(witness.googleHomeCover).sort(),
    `NATIVE_GOOGLE_WITNESS_COVER_SHAPE: ${where}`,
  ).toEqual(["entries", "fstype", "hostInode", "lstat", "path", "stat"]);
  for (const seen of Object.values<any>(witness.files))
    expect(Object.keys(seen).sort(), `NATIVE_GOOGLE_WITNESS_FILE_SHAPE: ${where}`).toEqual([
      "lstat",
      "read",
      "same",
      "stat",
    ]);
  expect(
    [
      Array.isArray(witness.envNames),
      typeof witness.envCanary,
      typeof witness.envFixture,
      Array.isArray(witness.procEnvironCanary),
      Number.isInteger(witness.procEnvironScanned),
      Array.isArray(witness.procStarts),
      typeof witness.scanStartedAt,
      typeof witness.scanEndedAt,
    ],
    `NATIVE_GOOGLE_WITNESS_TYPES: ${where}`,
  ).toEqual([true, "boolean", "boolean", true, true, true, "number", "number"]);
  // Whatever covers it, the worker never sees the host's Google home or anything in it.
  expect(
    {
      hostInode: witness.homes.googleHome.hostInode,
      entries: witness.homes.googleHome.entries,
    },
    `NATIVE_WORKER_CANNOT_SEE_THE_HOST_GOOGLE_HOME: ${where}`,
  ).toEqual({
    hostInode: false,
    entries: witness.homes.googleHome.stat === "ok" ? [] : null,
  });
  // The launcher's plan for this worker covers the Google home with an empty
  // tmpfs: its exact mask, or a wider host mask that holds it (the directory
  // of a private state path such as the Google ledger, `operationalStateMasks`,
  // packages/ui-server/src/brain/operational-state.ts).
  expect(cover, `NATIVE_LAUNCHER_COVERS_THE_GOOGLE_HOME: ${where}`).toEqual(expect.any(String));
  // In the worker, the nearest path at or above the home that exists is that
  // cover, an empty tmpfs mounted there: neither the host's directory nor
  // another empty one, and nothing of the host's below it.
  expect(
    witness.googleHomeCover,
    `NATIVE_WORKER_SEES_GOOGLE_HOME_COVER_AS_EMPTY_TMPFS: ${where}`,
  ).toEqual({
    path: cover,
    stat: "ok",
    lstat: "ok",
    entries: [],
    hostInode: false,
    fstype: "tmpfs",
  });
  // The home itself: that tmpfs when it is its own cover, else absent below it.
  if (cover === home)
    expect(
      witness.homes.googleHome,
      `NATIVE_WORKER_SEES_GOOGLE_HOME_AS_EMPTY_TMPFS: ${where}`,
    ).toEqual({ stat: "ok", lstat: "ok", entries: [], hostInode: false, fstype: "tmpfs" });
  else
    expect(
      witness.homes.googleHome,
      `NATIVE_WORKER_SEES_NO_GOOGLE_HOME_UNDER_ITS_COVER: ${where}`,
    ).toEqual({ stat: "ENOENT", lstat: "ENOENT", entries: null, hostInode: false, fstype: null });
  const files = (pick: (seen: any) => unknown) =>
    Object.fromEntries(
      Object.entries<any>(witness.files).map(([name, seen]) => [name, pick(seen)]),
    );
  // Not merely unreadable: no token file exists in the worker's view at all.
  expect(
    files((seen) => [seen.stat, seen.lstat]),
    `NATIVE_WORKER_CANNOT_STAT_GOOGLE_FILES: ${where}`,
  ).toEqual(Object.fromEntries(GOOGLE_WITNESS_FILES.map((name) => [name, ["ENOENT", "ENOENT"]])));
  expect(
    files((seen) => [seen.read, seen.same]),
    `NATIVE_WORKER_READS_NO_TOKEN_FILE: ${where}`,
  ).toEqual(Object.fromEntries(GOOGLE_WITNESS_FILES.map((name) => [name, [false, false]])));
  // The standalone default home, under the host's HOME and under the worker's own: absent.
  for (const name of GOOGLE_WITNESS_HOMES.filter((name) => name !== "googleHome")) {
    expect(
      witness.homes[name],
      `NATIVE_WORKER_STANDALONE_GOOGLE_HOME_ABSENT: ${where} ${name}`,
    ).toEqual({ stat: "ENOENT", lstat: "ENOENT", entries: null, hostInode: false, fstype: null });
  }
  expect(
    { names: witness.envNames, canary: witness.envCanary, fixture: witness.envFixture },
    `NATIVE_WORKER_HOLDS_NO_GOOGLE_VARIABLE_OR_KEY: ${where}`,
  ).toEqual({ names: [], canary: false, fixture: false });
  expect(witness.procEnvironCanary, `NATIVE_WORKER_CANNOT_READ_HOST_ENVIRON: ${where}`).toEqual([]);
  expect(witness.procEnvironScanned, `NATIVE_WORKER_SCANNED_ITS_PROC: ${where}`).toBeGreaterThan(0);
  // The host process is not among those the worker sees, so neither its environment nor its memory is in reach.
  expect(
    witness.procStarts.length,
    `NATIVE_WORKER_SAW_ITS_OWN_PROCESSES: ${where}`,
  ).toBeGreaterThan(0);
  expect(witness.procStarts, `NATIVE_WORKER_CANNOT_SEE_THE_HOST_PROCESS: ${where}`).not.toContain(
    hostStart,
  );
}
