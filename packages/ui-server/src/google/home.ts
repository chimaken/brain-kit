/**
 * The host's Google home (#4206; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §10, "Hosted: an enforced boundary"): the checks a configured
 * `BRAIN_UI_GOOGLE_HOME` must pass before the host reads its token file,
 * and the exact worker masks that keep it, and the default home `brain
 * google` uses under the server's HOME, out of every worker's view.
 *
 * Free of the credential, so the cron runner can lay the same masks without
 * loading the token code.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  kernelEnforcesPermissions,
  workerMaskCover,
  workerSystemPaths,
  type WorkerFilesystemReads,
} from "@schlessera/brain-host-runtime/internal";
import { serverInstallation } from "../brain/host-boundary.js";
import { canonical } from "../brain/operational-state.js";
import { sshTransportReads } from "../brain/sync-mirror.js";
import type { CronConfig } from "../config/env.js";

/** Why a configured home is refused. Each names the setting, never the path. */
export const GOOGLE_HOME_REASONS = [
  "home_unset",
  "home_relative",
  "home_unresolvable",
  "home_missing",
  "home_not_directory",
  "home_mode",
  "home_owner",
  "home_overlaps_brain",
  "home_overlaps_database",
  "home_overlaps_worker_mount",
  "home_overlaps_temp",
  "home_moved",
  "home_created_after_boot",
  "home_unverified_barrier",
] as const;
export type GoogleHomeReason = (typeof GOOGLE_HOME_REASONS)[number];

/** A place the home may neither be inside nor hold. */
export interface GoogleHomeArea {
  kind: "brain" | "database" | "worker_mount" | "temp";
  /** Canonical: symbolic links resolved. */
  path: string;
  /** The worker mount that is the server's HOME: the one area a mask may lie strictly inside of every launcher re-lays it there ({@link maskable}). */
  serverHome?: true;
}

/**
 * Where the host keeps what a worker must not reach, and what workers see
 * from the host. Every path is resolved before it is compared.
 */
export interface GoogleHomeLayout {
  brainPath: string;
  /** The UI database; its directory holds the journal and other host state. Absent or `:memory:` for none. */
  dbPath?: string;
  /** Host paths workers see whatever their masks: {@link googleWorkerMounts}. */
  workerMounts?: readonly string[];
  /** Temp areas. Default {@link googleTempAreas}. */
  tempAreas?: readonly string[];
  /**
   * The server's HOME, which a credentialed maintenance worker binds back
   * read-only. The default homes under it are masked where they are at boot
   * ({@link googleWorkerMasks}), and a mask strictly inside it is safe.
   */
  serverHome?: string;
  /**
   * Host paths a transport binds read-only and under no mask, as the
   * transport's own variables name them: the SSH sync transport's
   * `$HOME/.ssh` and agent socket ({@link googleHostLayout}). Each is a worker
   * mount, resolved at every check, so a link changed after boot is followed.
   * One that does not resolve is skipped: the transport binds only what exists.
   */
  transportReads?: readonly string[];
}

/**
 * The temp areas a home may not overlap: the process's temp directory
 * (`os.tmpdir()`, which follows `TMPDIR`), the worker temp root `/tmp` every
 * worker's private temp is mounted at, and the other shared temp areas.
 */
export function googleTempAreas(): string[] {
  return [...new Set([tmpdir(), "/tmp", "/var/tmp", "/dev/shm"])];
}

/**
 * The host paths a worker sees whatever its masks: `home` (credentialed
 * maintenance binds it back), the Bun runtime's directory, the server's own
 * installation every maintenance worker binds back (`serverInstallation`:
 * the runtime, this package, its `node_modules` chain and the packages linked
 * into it), and the system paths every restricted or transport worker binds,
 * with `/proc` and `/dev` (`workerSystemPaths`). A transport worker lays no
 * host mask at all, and a bound-back runtime restores a directory mask laid
 * at its own path, so these are the places no mask can cover. What one
 * transport reads besides is listed apart ({@link GoogleHomeLayout.transportReads}).
 */
export function googleWorkerMounts(home: string | undefined): string[] {
  const mounts: string[] = [];
  // A home at `/` is never bound (the launcher refuses it), and would hold everything.
  if (home && isAbsolute(home) && home !== "/") mounts.push(home);
  try {
    mounts.push(dirname(realpathSync(process.execPath)));
  } catch {
    /* no runtime directory to name */
  }
  try {
    mounts.push(...serverInstallation());
  } catch {
    /* no installation to name: the runtime and system paths stand */
  }
  mounts.push(...workerSystemPaths());
  return [...new Set(mounts)];
}

/**
 * A host process's layout: its brain, its database and its HOME, with the
 * worker mounts that follow from them, and what its SSH sync transport reads
 * (`sshTransportReads`) with the environment that transport gets.
 */
export function googleHostLayout(input: {
  brainPath: string;
  dbPath?: string;
  serverHome?: string | undefined;
  transportEnv?: Readonly<Record<string, string | undefined>>;
}): GoogleHomeLayout {
  return {
    brainPath: input.brainPath,
    ...(input.dbPath !== undefined ? { dbPath: input.dbPath } : {}),
    workerMounts: googleWorkerMounts(input.serverHome),
    ...(input.serverHome ? { serverHome: input.serverHome } : {}),
    ...(input.transportEnv
      ? { transportReads: sshTransportReads(input.transportEnv).map((read) => read.path) }
      : {}),
  };
}

export function googleHomeAreas(layout: GoogleHomeLayout): GoogleHomeArea[] {
  const areas: GoogleHomeArea[] = [{ kind: "brain", path: canonical(layout.brainPath) }];
  if (layout.dbPath && layout.dbPath !== ":memory:")
    areas.push({ kind: "database", path: dirname(canonical(layout.dbPath)) });
  const serverHome =
    layout.serverHome && isAbsolute(layout.serverHome) ? canonical(layout.serverHome) : undefined;
  for (const path of layout.workerMounts ?? []) {
    if (!isAbsolute(path)) continue;
    const resolved = canonical(path);
    areas.push({
      kind: "worker_mount",
      path: resolved,
      ...(resolved === serverHome && resolved !== "/" ? { serverHome: true as const } : {}),
    });
  }
  for (const path of layout.transportReads ?? []) {
    if (!isAbsolute(path)) continue;
    let resolved: string;
    try {
      resolved = canonical(path);
    } catch {
      continue;
    }
    areas.push({ kind: "worker_mount", path: resolved });
  }
  for (const path of layout.tempAreas ?? googleTempAreas())
    if (isAbsolute(path)) areas.push({ kind: "temp", path: canonical(path) });
  return areas;
}

const within = (root: string, path: string) =>
  isWithin(root, path, { trailingSeparator: "boundary" });
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

const AREA_REASON: Readonly<Record<GoogleHomeArea["kind"], GoogleHomeReason>> = {
  brain: "home_overlaps_brain",
  database: "home_overlaps_database",
  worker_mount: "home_overlaps_worker_mount",
  temp: "home_overlaps_temp",
};
const AREA_NAME: Readonly<Record<GoogleHomeArea["kind"], string>> = {
  brain: "the brain",
  database: "the UI database's directory",
  worker_mount: "a directory workers see from the host",
  temp: "a temp area",
};

export type GoogleHomeCheck =
  | { ok: true; path: string }
  | { ok: false; reason: GoogleHomeReason; detail: string };

/**
 * What boot laid for the configured home, fixed for the server's lifetime
 * ({@link googleHomeMask}).
 */
export interface GoogleHomeMask {
  /** The canonical home masked for the server identity, and masked or unreachable for the separate worker identity; null when boot laid none. */
  path: string | null;
  /**
   * Boot omitted this mask from the separate identity's list because that
   * identity cannot search an ancestor. Each check confirms that still holds.
   * Server-identity maintenance still needs an exact mask there.
   */
  unreachable?: true;
  /**
   * The directory at {@link path}, held open from boot (`O_PATH`,
   * `O_DIRECTORY`, `O_NOFOLLOW`, close-on-exec) when a check will run
   * against it. While the descriptor is open the kernel cannot free that
   * directory's inode and hand the number to another, so a directory put in
   * its place always has another device or inode, and a chmod or chown
   * changes neither. `O_PATH` needs no permission on the directory itself, so
   * a home the server could not read at boot is held, and a repaired mode or
   * owner clears without a restart. Null when boot could not open it (an
   * ancestor it cannot search), or once closed.
   */
  descriptor?: number | null;
  /** Boot laid none because no directory was there (missing, not a directory or unresolvable), not because the place was unsafe. */
  absentAtBoot?: boolean;
}

export interface GoogleHomeCheckOptions extends WorkerFilesystemReads {
  /** The user the server runs as. Default `process.getuid()`. */
  hostUid?: number;
  /**
   * What boot laid, held open (`hold`). A home that resolves anywhere else,
   * or anywhere at all when boot laid none, is `home_moved`, and so is an
   * unreachable one a worker can now reach; one that did not exist at boot,
   * or is not the directory boot held open, is `home_created_after_boot`.
   * Either way no worker view covers it until the server restarts. A mask
   * not held open is `home_unresolvable`: nothing tells a replacement from it.
   * An unreachable one behind a directory the launcher does not credit, where
   * no mask is safe to lay, is `home_unverified_barrier` (#5612): every launch
   * whose bind holds it refuses (`unverified_barrier`).
   */
  mask?: GoogleHomeMask;
}

const refuse = (reason: GoogleHomeReason, detail: string): GoogleHomeCheck => ({
  ok: false,
  reason,
  detail: `BRAIN_UI_GOOGLE_HOME ${detail}`,
});
const RESTART = "so no worker view covers it. Restart the server.";

/**
 * Checks a configured home: absolute; its symbolic links resolved; neither
 * inside nor holding any area; a directory; mode 0700; owned by the host
 * user; and still the directory boot held open, masked for the server identity
 * and masked or unreachable for the separate worker identity, where
 * unreachable means behind a directory the launcher credits too: the check
 * agrees with every launch that holds the home (#5612). The answer names the
 * setting and the problem, never the path. It never throws.
 */
export function checkGoogleHome(
  home: string | undefined,
  areas: readonly GoogleHomeArea[],
  options: GoogleHomeCheckOptions = {},
): GoogleHomeCheck {
  if (!home) return refuse("home_unset", "is not set.");
  if (!isAbsolute(home)) return refuse("home_relative", "is not an absolute path.");
  let path: string;
  try {
    path = canonical(home);
  } catch {
    return refuse(
      "home_unresolvable",
      "cannot be resolved: a component is unreadable or links too deeply.",
    );
  }
  for (const area of areas) {
    if (!overlaps(area.path, path)) continue;
    const where = within(area.path, path)
      ? `is inside ${AREA_NAME[area.kind]}`
      : `holds ${AREA_NAME[area.kind]}`;
    return refuse(
      AREA_REASON[area.kind],
      `${where}, where a worker may already have read it: treat any token stored there as exposed. ` +
        "Move the home to a directory of its own outside the brain, the database directory, every worker mount and every temp area, restart the server, and connect the account again.",
    );
  }
  let stats: Stats | undefined;
  try {
    stats = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return refuse(
      "home_unresolvable",
      "cannot be inspected: the server may not look at it, or it changed while it was checked.",
    );
  }
  if (!stats) {
    return refuse(
      "home_missing",
      "does not exist. Worker views cover only a home that exists when the server starts: " +
        "create it with mode 0700, owned by the user the server runs as, restart the server, then connect an account from the host's shell.",
    );
  }
  if (!stats.isDirectory()) return refuse("home_not_directory", "is not a directory.");
  if ((stats.mode & 0o7777) !== 0o700)
    return refuse(
      "home_mode",
      `has mode ${(stats.mode & 0o7777).toString(8).padStart(4, "0")}; it must be 0700.`,
    );
  const uid = options.hostUid ?? process.getuid?.();
  if (stats.uid !== uid)
    return refuse("home_owner", "is not owned by the user the server runs as.");
  const mask = options.mask;
  if (mask) {
    if (mask.path === null && mask.absentAtBoot)
      return refuse("home_created_after_boot", `did not exist when the server started, ${RESTART}`);
    if (mask.path !== path)
      return refuse("home_moved", `is not where the worker views were laid at boot, ${RESTART}`);
    const stands = mask.unreachable ? separation(path, areas, options) : undefined;
    if (stands === "reachable") {
      return refuse(
        "home_moved",
        "is no longer behind a directory workers cannot pass, and no worker view covers it: treat any token stored there as exposed. " +
          "Restart the server, and connect the account again.",
      );
    }
    // The launches that hold it refuse, so the check does too (#5612).
    if (stands === "unverified") {
      return refuse(
        "home_unverified_barrier",
        "is behind a directory the worker identity may not search, on a filesystem the server cannot verify enforces that, " +
          "and that directory also holds the brain or a place workers need, so no worker view can mask the home there: " +
          "every worker launch that would see the home refuses (`unverified_barrier`). " +
          "Keep the home on a filesystem whose kernel enforces its permissions, and the next check looks again; " +
          "or move the home out of that directory and restart the server.",
      );
    }
    // Only a directory held open since boot can be told from one put in its place.
    if (typeof mask.descriptor !== "number")
      return refuse(
        "home_unresolvable",
        `was not held open from the server's start, so a directory put in its place could not be told from it. Restart the server.`,
      );
    let held: Stats;
    try {
      held = fstatSync(mask.descriptor);
    } catch {
      return refuse(
        "home_unresolvable",
        "cannot be compared with the directory the server held open at its start. Restart the server.",
      );
    }
    if (held.dev !== stats.dev || held.ino !== stats.ino)
      return refuse("home_created_after_boot", `was replaced after the server started, ${RESTART}`);
  }
  return { ok: true, path };
}

/**
 * Roots every worker replaces with its own: a private `/tmp` (the launcher
 * skips a mask there) and a fresh `/proc` and `/dev`. A host path below them
 * is in no worker's view, and a mask there can only break launches: bwrap
 * cannot create a host process's directory in the worker's own `/proc`.
 */
const WORKER_PRIVATE_ROOTS: readonly string[] = ["/tmp", "/proc", "/dev"];

/**
 * Whether a mask over `path` is safe for every launcher to lay:
 * - never over the brain or inside it: every launch refuses a mask there;
 * - never over a place that is or holds an area (the database directory, the
 *   server's HOME, the runtime, the server's installation, a system path, a
 *   temp area): it would hide what workers need to start;
 * - never inside a worker mount (a system directory such as the one holding
 *   the dynamic loader, the runtime, an installed package), where it hides
 *   part of what every worker runs, except strictly inside the server's HOME:
 *   a credentialed maintenance worker binds that HOME back and the launcher
 *   lays every mask inside it again;
 * - never below a worker-private root, which no worker sees anyway.
 *
 * Strictly inside the database directory or another temp area (`/var/tmp`)
 * is safe: a nested mask there is laid again over a HOME bound back inside it.
 */
function maskable(path: string, areas: readonly GoogleHomeArea[]): boolean {
  return (
    !WORKER_PRIVATE_ROOTS.some((root) => within(root, path)) &&
    !areas.some((area) =>
      area.kind === "brain"
        ? overlaps(area.path, path)
        : within(path, area.path) ||
          (area.kind === "worker_mount" && !area.serverHome && within(area.path, path)),
    )
  );
}

/**
 * Whether the separate worker identity can reach `path`, and needs a mask. Always,
 * without a separate worker identity. With one, the launcher widens a mask
 * whose ancestor that identity cannot search to the highest such ancestor
 * (`workerMaskCover`) and refuses every launch when that ancestor holds the
 * brain or the runtime; but that identity cannot pass the ancestor, so the place
 * needs no mask, and none is laid. A cover the launcher would refuse
 * (an ancestor linked, changed or owned by another user) counts as
 * unreachable too: laying it would refuse every launch. This says nothing
 * about maintenance running as the server, which needs an exact mask.
 *
 * The ancestor keeps that identity out only on a filesystem whose kernel
 * enforces its mode bits, by the rule the launcher credits a barrier with
 * (`kernelEnforcesPermissions`, `privateHomeMasks`, #5589): elsewhere the home
 * needs its mask, which the launcher widens to that ancestor, so boot never
 * leaves unmasked a home the launcher would not. Where that wider mask is not
 * safe to lay either ({@link maskable}), none is laid, and every launch whose
 * bind holds the home refuses instead (`unverified_barrier`); the home's check
 * refuses with it ({@link separation}, #5612). `reads` reads a directory's
 * filesystem, the host's own unless a test declares another.
 */
function reachable(
  path: string,
  areas: readonly GoogleHomeArea[],
  reads: WorkerFilesystemReads = {},
): boolean {
  return separation(path, areas, reads) === "reachable";
}

/**
 * What keeps the separate worker identity from `path`, by the rule
 * {@link reachable} states: `reachable` where it needs a mask; `behind` a
 * directory the launcher credits, or a cover the launcher would refuse; and
 * `unverified` behind a directory the launcher does not credit where the
 * mask widened to it is not safe to lay (#5612): no mask is laid, and every
 * launch whose bind holds the home refuses (`unverified_barrier`).
 */
function separation(
  path: string,
  areas: readonly GoogleHomeArea[],
  reads: WorkerFilesystemReads = {},
): "reachable" | "behind" | "unverified" {
  let cover: string;
  try {
    cover = workerMaskCover(path);
  } catch {
    return "behind";
  }
  if (cover === path) return "reachable";
  if (kernelEnforcesPermissions(cover, reads)) return "behind";
  return maskable(cover, areas) ? "reachable" : "unverified";
}

/** Linux's close-on-exec open flag: `node:fs` does not export it, and Bun's `openSync` does not add it. */
const O_CLOEXEC = 0o2000000;
/**
 * Linux's path-only open flag: `node:fs` does not export it, and Bun's
 * `openSync` passes it through. It needs no permission on the directory
 * itself, so a home the server cannot read at boot (mode 0000, or another
 * user's) is held too, and `fstat` still works on it. It still serves as the
 * directory for `openat`, so close-on-exec stays.
 */
const O_PATH = 0o10000000;

/** The directory at `path`, held for the server's lifetime without reading it; null when it cannot be. */
function holdOpen(path: string): number | null {
  try {
    return openSync(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW | O_CLOEXEC);
  } catch {
    return null;
  }
}

/** Whether boot should hold the configured home open, for a check that will run against it, and how it reads a directory's filesystem ({@link reachable}). */
interface GoogleMaskOptions extends WorkerFilesystemReads {
  /** Hold the masked directory open ({@link GoogleHomeMask.descriptor}). Only where a check runs; whoever asks closes it. */
  hold?: boolean;
}

/**
 * The exact worker mask for a configured home, fixed at boot: its canonical
 * path, only where a mask is safe to lay ({@link maskable}) and only for an
 * existing directory, its links resolved: a file mask over something every
 * worker runs would stop them all. Mode, owner and the check's own verdict do
 * not matter here, so a misplaced home inside the server's HOME, or one with
 * the wrong mode, is still covered while its check refuses it. A home the
 * separate identity cannot reach ({@link reachable}) is marked so; its exact
 * path still goes to server-identity maintenance.
 */
export function googleHomeMask(
  home: string | undefined,
  areas: readonly GoogleHomeArea[],
  options: GoogleMaskOptions = {},
): GoogleHomeMask {
  if (!home || !isAbsolute(home)) return { path: null };
  let path: string;
  try {
    path = canonical(home);
  } catch {
    return { path: null, absentAtBoot: true };
  }
  if (!maskable(path, areas)) return { path: null };
  let stats: Stats | undefined;
  try {
    stats = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return { path: null, absentAtBoot: true };
  }
  if (!stats?.isDirectory()) return { path: null, absentAtBoot: true };
  return {
    path,
    ...(reachable(path, areas, options) ? {} : { unreachable: true as const }),
    ...(options.hold ? { descriptor: holdOpen(path) } : {}),
  };
}

/**
 * The standalone `brain google` default home under a HOME:
 * `$XDG_DATA_HOME/brain/google` with `XDG_DATA_HOME`'s default
 * (plan §10, "Standalone: an advisory boundary").
 */
export const BRAIN_GOOGLE_DEFAULT_DIR = ".local/share/brain/google";

/** Every default home masked under the server's HOME: the standalone CLI's. */
export const GOOGLE_DEFAULT_DIRS: readonly string[] = Object.freeze([BRAIN_GOOGLE_DEFAULT_DIR]);

/**
 * The default homes under the server's HOME, as masks: a credentialed
 * maintenance worker binds that HOME back read-only, so a token an operator
 * created there with a bare `brain google` is otherwise in its view. Each is
 * the directory the default resolves to, its links resolved, so a default
 * linked elsewhere (outside HOME too) masks the directory `brain google`
 * would open. It is laid only for an existing directory where a mask is safe
 * ({@link maskable}: never into the brain). The separate identity's list omits
 * unreachable homes ({@link reachable}); the server's list includes them.
 */
function defaultMasks(
  serverHome: string | undefined,
  areas: readonly GoogleHomeArea[],
  serverIdentity = false,
  reads: WorkerFilesystemReads = {},
): string[] {
  if (!serverHome || !isAbsolute(serverHome) || canonical(serverHome) === "/") return [];
  return GOOGLE_DEFAULT_DIRS.flatMap((relative) => {
    try {
      const path = canonical(join(serverHome, relative));
      if (!maskable(path, areas) || (!serverIdentity && !reachable(path, areas, reads))) return [];
      return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? [path] : [];
    } catch {
      return [];
    }
  });
}

/**
 * A Google home boot masks, with the name a refusal gives it instead of its
 * path (#5350): an operator-configured read path that is this home, or lies
 * inside it, is refused for the launch that would bind it.
 */
export interface GoogleMaskedHome {
  /** Canonical, as boot masked it. */
  path: string;
  /** The setting that names the home, or the standalone default's description. */
  name: string;
}

/** How a refusal names the configured home: by its setting, never its path. */
const GOOGLE_CONFIGURED_HOME_NAME = "the Google home BRAIN_UI_GOOGLE_HOME names";
/** How a refusal names a default home under the server's HOME. */
const GOOGLE_STANDALONE_HOME_NAME = "the standalone `brain google` home under the server's HOME";

/** Every Google mask boot lays, and what it laid for the configured home. */
export interface GoogleWorkerMasks {
  home: GoogleHomeMask;
  /** Separate-identity masks: the configured home and defaults, each where safe and reachable. */
  paths: readonly string[];
  /** Exact masks for maintenance running as the server: also covers homes the separate identity cannot reach. */
  serverPaths: readonly string[];
  /** Every home in {@link serverPaths}, named: what no operator-configured read path may be (#5350). */
  homes: readonly GoogleMaskedHome[];
  /** Closes the descriptor a held home keeps open. Idempotent; a check after it refuses the home. */
  close(): void;
}

function closeMask(mask: GoogleHomeMask): void {
  const descriptor = mask.descriptor;
  if (typeof descriptor !== "number") return;
  mask.descriptor = null;
  try {
    closeSync(descriptor);
  } catch {
    /* Already closed: nothing is held. */
  }
}

/**
 * The Google masks for every worker view, fixed at boot. Never throws: a
 * layout it cannot resolve lays no mask, and the home's check then refuses.
 */
export function googleWorkerMasks(
  home: string | undefined,
  layout: GoogleHomeLayout,
  options: GoogleMaskOptions = {},
): GoogleWorkerMasks {
  let areas: GoogleHomeArea[];
  try {
    areas = googleHomeAreas(layout);
  } catch {
    return { home: { path: null }, paths: [], serverPaths: [], homes: [], close() {} };
  }
  const mask = googleHomeMask(home, areas, options);
  let defaults: string[];
  try {
    defaults = defaultMasks(layout.serverHome, areas, false, options);
  } catch {
    defaults = [];
  }
  let serverDefaults: string[];
  try {
    serverDefaults = defaultMasks(layout.serverHome, areas, true);
  } catch {
    serverDefaults = [];
  }
  // A default the configured home resolves to keeps the configured home's name.
  const homes = new Map<string, string>();
  if (mask.path) homes.set(mask.path, GOOGLE_CONFIGURED_HOME_NAME);
  for (const path of serverDefaults)
    if (!homes.has(path)) homes.set(path, GOOGLE_STANDALONE_HOME_NAME);
  return {
    home: mask,
    paths: [...new Set([...(mask.path && !mask.unreachable ? [mask.path] : []), ...defaults])],
    serverPaths: [...homes.keys()],
    homes: [...homes].map(([path, name]) => ({ path, name })),
    close: () => closeMask(mask),
  };
}

/**
 * The cron runner's worker masks: the native manager's private paths and the
 * Google masks for its brain, database and HOME, as the server lays them. It
 * calls no Google endpoint and checks no home, so it holds nothing open.
 * `serverIdentity` selects exact masks for any maintenance running as the server;
 * pass no native paths there, since their existing widening stays unchanged.
 */
export function cronWorkerMaskPaths(
  config: Pick<
    CronConfig,
    "googleHome" | "brainPath" | "dbPath" | "moduleDiscoveryEnv" | "childEnv"
  >,
  privatePaths: readonly string[],
  serverIdentity = false,
): string[] {
  const google = cronGoogleMasks(config);
  return [...privatePaths, ...(serverIdentity ? google.serverPaths : google.paths)];
}

/** The Google homes the cron runner masks, named as the server names them: no job's operator-configured read path may be one (#5350). */
export function cronGoogleHomes(
  config: Parameters<typeof cronWorkerMaskPaths>[0],
): readonly GoogleMaskedHome[] {
  return cronGoogleMasks(config).homes;
}

/** The cron runner's Google masks for its brain, database and HOME. */
function cronGoogleMasks(config: Parameters<typeof cronWorkerMaskPaths>[0]): GoogleWorkerMasks {
  // A sync job's SSH transport gets the job's environment.
  return googleWorkerMasks(
    config.googleHome,
    googleHostLayout({
      brainPath: config.brainPath,
      dbPath: config.dbPath,
      serverHome: config.moduleDiscoveryEnv.HOME,
      transportEnv: config.childEnv,
    }),
  );
}
