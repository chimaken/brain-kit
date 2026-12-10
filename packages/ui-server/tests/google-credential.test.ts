/**
 * The host's Google credential (#4206; plan docs/plans/google-workspace.md
 * §8 and §10, "Hosted: an enforced boundary"): the configuration is read
 * once; the Google home is checked at every use and a home, key or token
 * file that fails a check makes Google `unavailable` with its reason while
 * the host boots and serves chats; the probe reports the home, the token
 * file, the account's identity, its scopes and revocation; the transport's
 * access token comes from the encrypted token file and is refreshed in
 * memory; the home is an exact worker mask from boot; and no Google name
 * reaches a child of the host boundary or a cron job.
 *
 * Keyless and offline: the OAuth token endpoint is a fake `fetch`, and the
 * MCP server the loopback fake from packages/common/tests/support.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { spawn as spawnChild } from "node:child_process";
import {
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createGoogleToolsHost } from "../src/google/host.js";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import { createGoogleMcpClient } from "@schlessera/brain-common/internal/google-mcp";
import * as envelope from "../../common/src/google/token/envelope.ts";
import {
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_REVOCATION_FILE,
  GOOGLE_TOKEN_FILE,
  GoogleTokenError,
  writeGoogleTokenFile,
  type GoogleTokenFetch,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import * as hostRuntime from "@schlessera/brain-host-runtime/internal";
import { workerExecHelpers } from "@schlessera/brain-host-runtime";
import type { ExecWrapperConfig, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { workerSystemPaths } from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { fakeMcp } from "../../common/tests/support/google-mcp.ts";
import * as turnJournal from "../src/brain/turn-journal.js";
import * as codeChangeHistory from "../src/brain/code-change-history.js";
import * as hostExecution from "../src/brain/host-execution.js";
import { createApp } from "../src/app.js";
import * as agentBackends from "../src/agent/backend.js";
import {
  createStaticBackendRegistry,
  loadBackendDescriptor,
  type BackendRegistryOptions,
} from "../src/agent/backend.js";
import { createWorkerSpawn } from "../../ui-backend-claude/src/worker-spawn.js";
import { openPiWorkerSession } from "../../ui-backend-pi/src/worker-session.js";
import { workerPrivateHomes } from "../../host-runtime/src/server/worker-private-homes.js";
import { createHostBoundary } from "../src/brain/host-boundary.js";
import { googleHostEnv, resolveCronConfig, subprocessEnv } from "../src/config/env.js";
import { testServerConfig } from "./helpers/test-config";
import { until } from "../../../tests/helpers/until";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { emitEnvironment } from "../src/cron/emit.js";
import { createPrincipal } from "../src/db/principals.js";
import {
  createGoogleCredential,
  GOOGLE_UNAVAILABLE_REASONS,
  type GoogleAvailabilityStatus,
  type GoogleCredentialOptions,
  type GoogleCredentialReport,
  type GoogleUnavailableReason,
} from "../src/google/credential.js";
import {
  BRAIN_GOOGLE_DEFAULT_DIR,
  checkGoogleHome,
  cronGoogleHomes,
  cronWorkerMaskPaths,
  GOOGLE_DEFAULT_DIRS,
  googleHomeAreas,
  googleHomeMask,
  googleHostLayout,
  googleTempAreas,
  googleWorkerMasks,
  googleWorkerMounts,
  type GoogleHomeArea,
  type GoogleHomeCheck,
  type GoogleHomeCheckOptions,
  type GoogleHomeLayout,
  type GoogleHomeMask,
  type GoogleHomeReason,
  type GoogleWorkerMasks,
} from "../src/google/home.js";
import { serverInstallation } from "../src/brain/host-boundary.js";
import * as syncMirror from "../src/brain/sync-mirror.js";
import { syncMirrorPath, syncTransportCommand } from "../src/brain/sync-mirror.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { workerCommand } from "../../host-runtime/src/server/worker-launcher.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
const OTHER_KEY = "antinous-courts-the-queen-of-ithaca-0123456789";
/** Markers for every secret the credential holds: none may reach a log, a status or a file in clear. */
const REFRESH = "1//odysseus-refresh-marker-ithaca-loom-0412";
const SECRET = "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ker-0412";
const ACCESS = "ya29.odysseus-access-marker-0412";
const GOOGLE_NAMES = [
  "BRAIN_UI_GOOGLE_HOME",
  "BRAIN_UI_GOOGLE_TOKEN_KEY",
  "BRAIN_GOOGLE_LEDGER",
  "BRAIN_GOOGLE_HOME",
  "BRAIN_UI_GOOGLE_ITHACA",
] as const;
const leaked = (env: Record<string, string | undefined>) =>
  Object.keys(env).filter(
    (name) => /^(BRAIN_UI_GOOGLE_|BRAIN_GOOGLE_)/.test(name) || String(env[name]).includes(KEY),
  );
/** The registry factory itself, kept before a hosted app's case replaces it with its scripted one. */
const realCreateBackendRegistry = agentBackends.createBackendRegistry;
/** The Bun runtime's directory, which every worker binds, and its parent. */
const RUNTIME = dirname(realpathSync(process.execPath));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1,
  clientId: "ithaca-client.apps.example.com",
  clientSecret: SECRET,
  refreshToken: REFRESH,
  account: { email: "odysseus@example.com", subject: "110248495921238986420" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  connectedAt: "2026-07-12T09:00:00.000Z",
  ...overrides,
});
/** What `brain google connect` (#4208) will leave behind: the sealed token file. */
const connect = (home: string, overrides: Partial<GoogleTokenRecord> = {}, key = KEY) =>
  writeGoogleTokenFile(home, record(overrides), key);

/** A marker and its base64 forms at each byte alignment, standard and URL-safe, and hex. */
function forms(marker: string): string[] {
  const found = new Set([marker, Buffer.from(marker).toString("hex")]);
  for (let shift = 0; shift < 3; shift++) {
    const core = Buffer.concat([Buffer.alloc(shift), Buffer.from(marker)])
      .toString("base64")
      .slice(Math.ceil((shift * 4) / 3) + 1, -4);
    found.add(core);
    found.add(core.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...found];
}
/** Every secret marker form `text` holds. */
const secretsIn = (text: string) =>
  [REFRESH, SECRET, ACCESS, KEY].flatMap((marker) =>
    forms(marker)
      .filter((form) => text.includes(form))
      .map((form) => `${marker.slice(0, 12)}…: ${form.slice(0, 12)}…`),
  );
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesIn(join(dir, entry.name)) : [join(dir, entry.name)],
  );

/** A fake OAuth token endpoint: each call answers the next scripted response. */
function endpoint(...answers: (() => Response | Promise<Response>)[]) {
  const calls: URLSearchParams[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    if (url !== "https://oauth2.googleapis.com/token")
      throw new Error(`unexpected token endpoint ${url}`);
    calls.push(new URLSearchParams(String(init.body)));
    const answer = answers.shift();
    if (!answer) throw new Error("no scripted token answer");
    return answer();
  };
  return { fetch, calls };
}
const granted =
  (token: string, expiresIn = 3599, extra: Record<string, unknown> = {}) =>
  () =>
    Response.json({
      access_token: token,
      expires_in: expiresIn,
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      token_type: "Bearer",
      ...extra,
    });
const refused =
  (error: string, status = 400) =>
  () =>
    Response.json({ error, error_description: "Penelope will not have it" }, { status });
const signal = () => new AbortController().signal;
/** The reason a credential call failed with, or "resolved". */
const failureOf = (pending: Promise<unknown>) =>
  pending.then(
    () => "resolved",
    (error: unknown) =>
      error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
  );

/**
 * A layout under the repository's own tmp directory, outside every temp area:
 * a brain, a database directory, a server home bound into workers, a temp
 * area and a good Google home beside them.
 */
function layout() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-home-")));
  cleanups.push(() => {
    try {
      chmodSync(join(root, "google-home"), 0o700);
    } catch {
      /* gone */
    }
    rmSync(root, { recursive: true, force: true });
  });
  const brain = join(root, "brain"),
    state = join(root, "state"),
    serverHome = join(root, "server-home"),
    temp = join(root, "temp"),
    home = join(root, "google-home");
  for (const path of [brain, state, serverHome, temp]) mkdirSync(path, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const homeLayout: GoogleHomeLayout = {
    brainPath: brain,
    dbPath: join(state, "ui.db"),
    workerMounts: [serverHome],
    tempAreas: [temp],
  };
  return { root, brain, state, serverHome, temp, home, homeLayout };
}

/** The host's Google settings as boot reads them; a null key is none set. */
const env = (home: string | undefined, key: string | null = KEY) =>
  googleHostEnv("/odysseus/state/ui.db", {
    ...(home !== undefined ? { BRAIN_UI_GOOGLE_HOME: home } : {}),
    ...(key !== null ? { BRAIN_UI_GOOGLE_TOKEN_KEY: key } : {}),
  });

/** The masks boot lays, the home held open as the app holds it, closed when the test ends. */
function heldMasks(home: string | undefined, homeLayout: GoogleHomeLayout): GoogleWorkerMasks {
  const masks = googleWorkerMasks(home, homeLayout, { hold: true });
  cleanups.push(() => masks.close());
  return masks;
}
/** One home's mask, held open, closed when the test ends. */
function heldMask(home: string | undefined, areas: readonly GoogleHomeArea[]): GoogleHomeMask {
  const mask = googleHomeMask(home, areas, { hold: true });
  cleanups.push(() => {
    if (typeof mask.descriptor === "number") closeSync(mask.descriptor);
  });
  return mask;
}

/** A credential as boot builds one, with a fake token endpoint unless the test brings its own. */
function credential(
  home: string | undefined,
  homeLayout: GoogleHomeLayout,
  options: Partial<GoogleCredentialOptions> & { key?: string | null } = {},
) {
  const reports: { message: string; report: GoogleCredentialReport }[] = [];
  const token = endpoint();
  const { key, ...rest } = options;
  const google = createGoogleCredential({
    env: env(home, key === undefined ? KEY : key),
    layout: homeLayout,
    masks: rest.masks ?? heldMasks(home, homeLayout),
    fetch: token.fetch,
    report: (message, report) => reports.push({ message, report }),
    ...rest,
  });
  return { google, reports, token };
}

/**
 * A directory strictly inside a system directory that holds nothing workers
 * bind: not /usr/share itself, which holds /etc/localtime's zone file.
 */
function systemDescendant(): string {
  const areas = googleHomeAreas({
    brainPath: "/odysseus-no-brain",
    workerMounts: googleWorkerMounts(undefined),
    tempAreas: [],
  });
  const holdsNone = (path: string) =>
    areas.every((area) => area.path !== path && !area.path.startsWith(`${path}/`));
  return readdirSync("/usr/share")
    .sort()
    .map((name) => join("/usr/share", name))
    .find((path) => lstatSync(path).isDirectory() && holdsNone(path))!;
}

const reasonOf = (status: GoogleAvailabilityStatus): GoogleUnavailableReason | "available" => {
  // Every unavailable answer names one of the published reasons.
  if (status.state === "unavailable")
    expect(GOOGLE_UNAVAILABLE_REASONS, "REASON_IS_PUBLISHED").toContain(status.reason!);
  return status.state === "available" ? "available" : status.reason!;
};

describe("google host environment", () => {
  test("google: the home, the ledger and the token key are read once at the edge, the key verbatim, and blank values are unset", () => {
    const source: NodeJS.ProcessEnv = {
      BRAIN_UI_GOOGLE_HOME: " /srv/ithaca/google ",
      BRAIN_UI_GOOGLE_TOKEN_KEY: ` ${KEY} `,
      BRAIN_GOOGLE_HOME: "/srv/ithaca/standalone",
    };
    const read = googleHostEnv("/srv/ithaca/state/ui.db", source);
    source.BRAIN_UI_GOOGLE_TOKEN_KEY = "changed-after-boot-changed-after-boot";
    source.BRAIN_UI_GOOGLE_HOME = "/srv/suitors/google";
    expect(
      { home: read.home, ledgerPath: read.ledgerPath, key: read.tokenKey() },
      "GOOGLE_ENV_READ_ONCE",
    ).toEqual({
      home: "/srv/ithaca/google",
      ledgerPath: "/srv/ithaca/state/ui.db.google-ledger.sqlite",
      key: ` ${KEY} `,
    });
    // The standalone CLI's home is not the host's.
    const standalone = googleHostEnv("/srv/ithaca/state/ui.db", {
      BRAIN_GOOGLE_HOME: "/srv/ithaca/standalone",
      BRAIN_GOOGLE_LEDGER: " /srv/ithaca/google.sqlite ",
    });
    expect(
      { home: standalone.home, key: standalone.tokenKey(), ledgerPath: standalone.ledgerPath },
      "GOOGLE_ENV_NO_FALLBACK",
    ).toEqual({
      home: undefined,
      key: undefined,
      ledgerPath: "/srv/ithaca/google.sqlite",
    });
    const blank = googleHostEnv("/d/ui.db", {
      BRAIN_UI_GOOGLE_HOME: "  ",
      BRAIN_UI_GOOGLE_TOKEN_KEY: "",
    });
    expect([blank.home, blank.tokenKey()], "BLANK_IS_UNSET").toEqual([undefined, undefined]);
  });

  test("google: every ui-server subprocess audience drops google names and the token key, whatever the operator extra says", () => {
    const names = [...GOOGLE_NAMES, "CUSTOM_TOKEN"];
    const previous = Object.fromEntries(
      [...names, "BRAIN_UI_SUBPROCESS_ENV_EXTRA"].map((name) => [name, process.env[name]]),
    );
    cleanups.push(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    for (const name of GOOGLE_NAMES) process.env[name] = `${KEY}-${name}`;
    process.env.CUSTOM_TOKEN = "ithaca";
    process.env.BRAIN_UI_SUBPROCESS_ENV_EXTRA = names.join(",");
    for (const audience of ["agent", "cron", "brainCli"] as const) {
      const child = subprocessEnv(audience, {}, names);
      expect(leaked(child), `UI_SERVER_GOOGLE_NAMES_WITHHELD: ${audience}`).toEqual([]);
      expect(
        child.BRAIN_UI_GOOGLE_TOKEN_KEY,
        `UI_SERVER_TOKEN_KEY_WITHHELD: ${audience}`,
      ).toBeUndefined();
      expect(child.CUSTOM_TOKEN, `UI_SERVER_ORDINARY_EXTRA_ADMITTED: ${audience}`).toBe("ithaca");
    }
  });
});

describe("google home validation", () => {
  // Every row: where the configured home points → the reason it is refused.
  type Row = [
    name: string,
    home: (f: ReturnType<typeof layout>) => string | undefined,
    reason: GoogleHomeReason,
    options?: Pick<GoogleHomeCheckOptions, "hostUid">,
  ];
  const rows: Row[] = [
    ["unset", () => undefined, "home_unset"],
    ["a relative path", () => "google-home", "home_relative"],
    [
      "mode 0755",
      (f) => {
        chmodSync(f.home, 0o755);
        return f.home;
      },
      "home_mode",
    ],
    [
      "mode 0750",
      (f) => {
        chmodSync(f.home, 0o750);
        return f.home;
      },
      "home_mode",
    ],
    [
      "owned by another user",
      (f) => f.home,
      "home_owner",
      { hostUid: (process.getuid?.() ?? 0) + 1 },
    ],
    [
      "inside the brain",
      (f) => {
        const home = join(f.brain, ".google");
        mkdirSync(home, { mode: 0o700 });
        return home;
      },
      "home_overlaps_brain",
    ],
    ["holding the brain", (f) => f.root, "home_overlaps_brain"],
    [
      "inside the database directory",
      (f) => {
        const home = join(f.state, "google");
        mkdirSync(home, { mode: 0o700 });
        return home;
      },
      "home_overlaps_database",
    ],
    [
      "inside a worker mount",
      (f) => {
        const home = join(f.serverHome, ".config/google");
        mkdirSync(home, { recursive: true, mode: 0o700 });
        chmodSync(home, 0o700);
        return home;
      },
      "home_overlaps_worker_mount",
    ],
    [
      "holding a worker mount",
      (f) => {
        const home = join(f.root, "outer");
        mkdirSync(home, { mode: 0o700 });
        return home;
      },
      "home_overlaps_worker_mount",
    ],
    // The default inventory: what a transport worker binds whatever its masks.
    [
      "inside a system directory",
      () => "/usr/share/odysseus-google-home",
      "home_overlaps_worker_mount",
    ],
    [
      "inside the certificate store a transport binds",
      () => "/etc/ssl/certs/odysseus-google-home",
      "home_overlaps_worker_mount",
    ],
    ["holding the Bun runtime", () => dirname(RUNTIME), "home_overlaps_worker_mount"],
    ["under /proc", () => "/proc/self", "home_overlaps_worker_mount"],
    // The server's own installation, which every maintenance worker binds back over any mask.
    [
      "inside an installed package directory",
      () => join(ROOT, "node_modules", "odysseus-google-home"),
      "home_overlaps_worker_mount",
    ],
    [
      "inside a temp area",
      (f) => {
        const home = join(f.temp, "google");
        mkdirSync(home, { mode: 0o700 });
        return home;
      },
      "home_overlaps_temp",
    ],
    [
      "a symlink into the brain",
      (f) => {
        const target = join(f.brain, ".google");
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, join(f.root, "linked"));
        return join(f.root, "linked");
      },
      "home_overlaps_brain",
    ],
    [
      "a symlink into a temp area",
      (f) => {
        const target = join(f.temp, "google");
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, join(f.root, "linked"));
        return join(f.root, "linked");
      },
      "home_overlaps_temp",
    ],
    [
      "through a linked parent into a worker mount",
      (f) => {
        symlinkSync(f.serverHome, join(f.root, "parent"));
        mkdirSync(join(f.serverHome, "google"), { mode: 0o700 });
        return join(f.root, "parent/google");
      },
      "home_overlaps_worker_mount",
    ],
    ["missing", (f) => join(f.root, "absent"), "home_missing"],
    [
      "a file",
      (f) => {
        writeFileSync(join(f.root, "file"), "Argos");
        return join(f.root, "file");
      },
      "home_not_directory",
    ],
  ];
  const DEFAULT_INVENTORY = new Set([
    "inside a system directory",
    "inside the certificate store a transport binds",
    "holding the Bun runtime",
    "under /proc",
    "inside an installed package directory",
  ]);
  // "holding a worker mount" needs the worker mount below it; the default-inventory rows the server's own.
  const prepared = (row: Row, f: ReturnType<typeof layout>) => {
    if (row[0] === "holding a worker mount")
      return {
        ...f,
        homeLayout: { ...f.homeLayout, workerMounts: [join(f.root, "outer/server-home")] },
      };
    if (DEFAULT_INVENTORY.has(row[0]))
      return {
        ...f,
        homeLayout: { ...f.homeLayout, workerMounts: googleWorkerMounts(f.serverHome) },
      };
    return f;
  };

  for (const row of rows)
    test(`google: a home ${row[0]} is refused as ${row[2]}, and Google answers unavailable with it`, async () => {
      const f = prepared(row, layout());
      const home = row[1](f);
      const areas = googleHomeAreas(f.homeLayout);
      const check: GoogleHomeCheck = checkGoogleHome(home, areas, {
        ...row[3],
        mask: heldMask(home, areas),
      });
      expect(check.ok ? "ok" : check.reason, `HOME_CHECK: ${row[0]}`).toBe(row[2]);
      if (!check.ok)
        expect(check.detail, "DETAIL_NAMES_THE_SETTING_NOT_THE_PATH").toStartWith(
          "BRAIN_UI_GOOGLE_HOME ",
        );
      if (!check.ok && home) expect(check.detail).not.toContain(f.root);
      // An overlap means a worker may already hold the token: the detail says so.
      if (!check.ok && check.reason.startsWith("home_overlaps_"))
        expect(check.detail, "OVERLAP_TOKEN_EXPOSED").toContain(
          "treat any token stored there as exposed",
        );
      // Through the probe and the transport's token: the same reason, no token file read and Google never asked.
      const { google, token } = credential(home, f.homeLayout, { ...(row[3] ?? {}) });
      const status = await google.status();
      expect(status, `PROBE_UNAVAILABLE: ${row[0]}`).toMatchObject({
        state: "unavailable",
        reason: row[2],
        home: { check: row[2] === "home_unset" ? null : row[2] },
        token: null,
      });
      expect(
        await failureOf(google.accessToken(signal())),
        `NO_TOKEN_FOR_A_REFUSED_HOME: ${row[0]}`,
      ).toBe(row[2]);
      expect(token.calls, `NO_REFRESH_FOR_A_REFUSED_HOME: ${row[0]}`).toEqual([]);
    });

  test("google: a good home passes with its links resolved, and a home that moved after boot is refused", () => {
    const f = layout();
    const link = join(f.root, "linked-home");
    symlinkSync(f.home, link);
    const areas = googleHomeAreas(f.homeLayout);
    const mask = heldMask(f.home, areas);
    expect(checkGoogleHome(f.home, areas, { mask }), "GOOD_HOME_PASSES").toEqual({
      ok: true,
      path: f.home,
    });
    expect(
      checkGoogleHome(link, areas, { mask: heldMask(link, areas) }),
      "LINKED_HOME_RESOLVED",
    ).toEqual({ ok: true, path: f.home });
    const elsewhere = join(f.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    expect(checkGoogleHome(elsewhere, areas, { mask }), "MOVED_HOME_REFUSED").toMatchObject({
      ok: false,
      reason: "home_moved",
    });
    expect(
      checkGoogleHome(f.home, areas, { mask: { path: null } }),
      "UNMASKED_HOME_REFUSED",
    ).toMatchObject({ ok: false, reason: "home_moved" });
  });

  test("google: a home missing at boot and created later is refused until a restart, and never becomes available", async () => {
    const f = layout();
    const later = join(f.root, "later");
    const areas = googleHomeAreas(f.homeLayout);
    const mask: GoogleHomeMask = heldMask(later, areas);
    expect(mask, "NO_MASK_FOR_A_MISSING_HOME").toEqual({ path: null, absentAtBoot: true });
    expect(
      checkGoogleHome(later, areas, { mask }),
      "MISSING_HOME_SAYS_CREATE_BEFORE_START",
    ).toMatchObject({
      ok: false,
      reason: "home_missing",
      detail: expect.stringContaining("exists when the server starts"),
    });
    // Built while the home is missing, as at boot; then the operator creates it right and connects.
    const { google, token } = credential(later, f.homeLayout);
    expect(google.maskPaths, "NOTHING_MASKED_FOR_A_MISSING_HOME").toEqual([]);
    mkdirSync(later, { mode: 0o700 });
    chmodSync(later, 0o700);
    await connect(later);
    expect(checkGoogleHome(later, areas, { mask }), "CREATED_HOME_REFUSED").toMatchObject({
      ok: false,
      reason: "home_created_after_boot",
      detail: expect.stringContaining("did not exist when the server started"),
    });
    for (let call = 0; call < 2; call++) {
      expect(
        await google.status(),
        `CREATED_HOME_UNAVAILABLE_UNTIL_RESTART: ${call}`,
      ).toMatchObject({ state: "unavailable", reason: "home_created_after_boot", token: null });
    }
    expect(
      await failureOf(google.accessToken(signal())),
      "NO_TOKEN_FROM_A_HOME_CREATED_AFTER_BOOT",
    ).toBe("home_created_after_boot");
    expect(token.calls, "NO_REFRESH_FOR_A_HOME_CREATED_AFTER_BOOT").toEqual([]);
    // A restart lays the mask, and the same home is available.
    const restarted = credential(later, f.homeLayout).google;
    expect(restarted.maskPaths, "RESTART_MASKS_IT").toEqual([later]);
    expect(reasonOf(await restarted.status()), "AVAILABLE_AFTER_A_RESTART").toBe("available");
  });

  test("google: a home replaced after boot is refused until a restart, though it has the same path, mode and owner", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(granted(ACCESS));
    const { google } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(reasonOf(await google.status())).toBe("available");
    expect(await google.accessToken(signal()), "TOKEN_BEFORE_THE_REPLACEMENT").toBe(ACCESS);
    rmSync(f.home, { recursive: true });
    mkdirSync(f.home, { mode: 0o700 });
    chmodSync(f.home, 0o700);
    await connect(f.home);
    expect(await google.status(), "REPLACED_HOME_REFUSED").toMatchObject({
      state: "unavailable",
      reason: "home_created_after_boot",
      detail: expect.stringContaining("was replaced after the server started"),
    });
    // Not even the token already held in memory is handed out.
    expect(
      await failureOf(google.accessToken(signal())),
      "NO_CACHED_TOKEN_FROM_A_REPLACED_HOME",
    ).toBe("home_created_after_boot");
    expect(token.calls, "NO_REFRESH_FOR_A_REPLACED_HOME").toHaveLength(1);
  });

  test("google: the directory boot held open tells a replacement from a repair, without a restart", () => {
    const f = layout();
    const areas = googleHomeAreas(f.homeLayout);
    const mask = heldMask(f.home, areas);
    expect(typeof mask.descriptor, "BOOT_HOLDS_THE_HOME_OPEN").toBe("number");
    expect(checkGoogleHome(f.home, areas, { mask }), "HELD_HOME_PASSES").toEqual({
      ok: true,
      path: f.home,
    });
    // A mode or owner repair is the same directory: refused while wrong, accepted once right.
    chmodSync(f.home, 0o755);
    expect(checkGoogleHome(f.home, areas, { mask }), "CHMOD_REFUSED_FOR_ITS_MODE").toMatchObject({
      ok: false,
      reason: "home_mode",
    });
    chmodSync(f.home, 0o700);
    expect(checkGoogleHome(f.home, areas, { mask }), "CHMOD_REPAIR_CLEARS").toEqual({
      ok: true,
      path: f.home,
    });
    // Deleted and made again at the same path, mode and owner: the held descriptor keeps the old inode from being handed to it.
    rmSync(f.home, { recursive: true });
    mkdirSync(f.home, { mode: 0o700 });
    chmodSync(f.home, 0o700);
    expect(checkGoogleHome(f.home, areas, { mask }), "RECREATED_HOME_REFUSED").toMatchObject({
      ok: false,
      reason: "home_created_after_boot",
    });
    // A mask nothing holds open cannot tell them apart, so it is never accepted.
    expect(
      checkGoogleHome(f.home, areas, { mask: googleHomeMask(f.home, areas) }),
      "UNHELD_MASK_REFUSED",
    ).toMatchObject({
      ok: false,
      reason: "home_unresolvable",
      detail: expect.stringContaining("was not held open"),
    });
    const closed = googleWorkerMasks(f.home, f.homeLayout, { hold: true });
    closed.close();
    closed.close();
    expect(closed.home.descriptor, "CLOSE_RELEASES_THE_DESCRIPTOR").toBeNull();
    expect(
      checkGoogleHome(f.home, areas, { mask: closed.home }),
      "CLOSED_MASK_REFUSED",
    ).toMatchObject({ ok: false, reason: "home_unresolvable" });
  });

  /** The open flags the kernel records for one of this process's descriptors. */
  const openFlags = (descriptor: number) =>
    parseInt(
      /^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8"))![1]!,
      8,
    );
  /** Linux's path-only open flag (octal 010000000): a hold that needs no permission on the directory. */
  const O_PATH = 0o10000000;

  test("google: a home the server cannot read at boot (mode 0000) is held, and a repaired mode clears without a restart", async () => {
    const f = layout();
    await connect(f.home);
    chmodSync(f.home, 0o000);
    cleanups.push(() => {
      try {
        chmodSync(f.home, 0o700);
      } catch {
        /* removed already */
      }
    });
    // Boot, as the app does it: the masks hold the home open, then the credential checks it at every use.
    const masks = heldMasks(f.home, f.homeLayout);
    const { google } = credential(f.home, f.homeLayout, { masks });
    expect(reasonOf(await google.status()), "UNREADABLE_HOME_REFUSED_FOR_ITS_MODE").toBe(
      "home_mode",
    );
    chmodSync(f.home, 0o700);
    expect(reasonOf(await google.status()), "UNREADABLE_AT_BOOT_REPAIR_CLEARS").toBe("available");
    const descriptor = masks.home.descriptor;
    if (typeof descriptor !== "number") throw new Error("UNREADABLE_HOME_HELD");
    expect(
      `${fstatSync(descriptor).dev}:${fstatSync(descriptor).ino}`,
      "HELD_DESCRIPTOR_IS_THE_HOME",
    ).toBe(`${lstatSync(f.home).dev}:${lstatSync(f.home).ino}`);
    expect(openFlags(descriptor) & O_PATH, "HELD_BY_PATH_ONLY").toBe(O_PATH);
  });

  test("google: a home another user owns at boot is held, and a repaired owner clears without a restart", () => {
    const f = layout();
    const uid = process.getuid!();
    const areas = googleHomeAreas(f.homeLayout);
    // Without root nothing can be chowned, so the server stands for another user (`hostUid`). The kernel
    // refuses that user every open that reads a 0700 home it does not own, and allows a path-only one.
    const real = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((
      path: fs.PathLike,
      flags: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (String(path) === f.home && typeof flags === "number" && !(flags & O_PATH))
        throw Object.assign(new Error(`EACCES: permission denied, open '${f.home}'`), {
          code: "EACCES",
        });
      return real(path, flags, mode);
    }) as typeof fs.openSync);
    cleanups.push(() => spy.mockRestore());
    const mask = heldMask(f.home, areas);
    const opens = spy.mock.calls.filter(([path]) => String(path) === f.home).length;
    spy.mockRestore();
    expect(opens, "BOOT_OPENED_THE_HOME").toBe(1);
    expect(
      checkGoogleHome(f.home, areas, { hostUid: uid + 1, mask }),
      "FOREIGN_HOME_REFUSED_FOR_ITS_OWNER",
    ).toMatchObject({ ok: false, reason: "home_owner" });
    // Repaired: the home is chowned to the user the server runs as.
    expect(
      checkGoogleHome(f.home, areas, { hostUid: uid, mask }),
      "FOREIGN_OWNER_REPAIR_CLEARS",
    ).toEqual({ ok: true, path: f.home });
    expect(typeof mask.descriptor, "FOREIGN_HOME_HELD").toBe("number");
  });

  test("google: the home boot holds open is close-on-exec, and no child the host spawns holds it", async () => {
    const f = layout();
    const masks = heldMasks(f.home, f.homeLayout);
    const descriptor = masks.home.descriptor;
    if (typeof descriptor !== "number") throw new Error("BOOT_HOLDS_THE_HOME_OPEN");
    const home = lstatSync(f.home),
      id = `${home.dev}:${home.ino}`;
    expect(
      `${fstatSync(descriptor).dev}:${fstatSync(descriptor).ino}`,
      "DESCRIPTOR_IS_THE_HOME",
    ).toBe(id);
    // The kernel's own record of the open: O_CLOEXEC (octal 02000000) is set, so no exec carries it.
    expect(openFlags(descriptor) & 0o2000000, "HELD_HOME_IS_CLOSE_ON_EXEC").toBe(0o2000000);
    // Each child lists the device and inode behind every descriptor it holds.
    const scan = 'for f in /proc/$$/fd/*; do stat -L -c %d:%i "$f" 2>/dev/null; done; exit 0';
    const held = (out: string) => out.trim().split("\n").filter(Boolean);
    const viaBun = Bun.spawnSync(["/bin/sh", "-c", scan], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const viaNode = await new Promise<string>((done, fail) => {
      const child = spawnChild("/bin/sh", ["-c", scan], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.on("error", fail);
      child.on("close", (code) =>
        code === 0 ? done(out) : fail(new Error(`scan exited ${code}`)),
      );
    });
    for (const [via, out] of [
      ["Bun.spawn", viaBun.stdout.toString()],
      ["node:child_process", viaNode],
    ] as const) {
      expect(held(out).length, `CHILD_SCAN_SEES_ITS_DESCRIPTORS: ${via}`).toBeGreaterThanOrEqual(3);
      expect(held(out), `NO_CHILD_HOLDS_THE_HOME: ${via}`).not.toContain(id);
    }
    // The control: handed the descriptor on purpose, the same scan finds the home.
    const handed = Bun.spawnSync(["/bin/sh", "-c", scan], {
      stdio: ["ignore", "pipe", "pipe", descriptor],
    });
    expect(held(handed.stdout.toString()), "HANDED_DESCRIPTOR_FOUND_CONTROL").toContain(id);
  });

  test("google: the default temp areas and worker mounts", () => {
    expect(googleTempAreas(), "GOOGLE_TEMP_AREAS").toEqual(
      expect.arrayContaining([tmpdir(), "/tmp", "/var/tmp", "/dev/shm"]),
    );
    const f = layout();
    const inTemp = mkdtempSync(join(tmpdir(), "odysseus-google-home-"));
    chmodSync(inTemp, 0o700);
    cleanups.push(() => rmSync(inTemp, { recursive: true, force: true }));
    const defaults = googleHomeAreas({ brainPath: f.brain });
    expect(
      checkGoogleHome(inTemp, defaults, { mask: heldMask(inTemp, defaults) }),
      "DEFAULT_TEMP_REFUSED",
    ).toMatchObject({ ok: false, reason: "home_overlaps_temp" });
    // Every host path a worker sees whatever its masks: the server's HOME, the
    // runtime, the server's installation every maintenance worker binds back,
    // and the system paths a transport binds with no mask at all.
    const mounts = googleWorkerMounts("/srv/ithaca/home");
    const installation = serverInstallation();
    expect(installation, "SERVER_INSTALLATION_NAMES_THE_PACKAGE_AND_ITS_MODULES").toEqual(
      expect.arrayContaining([
        join(ROOT, "packages/ui-server"),
        realpathSync(join(ROOT, "node_modules")),
      ]),
    );
    expect(mounts, "WORKER_MOUNTS_NAME_THE_SERVER_HOME_RUNTIME_INSTALLATION_AND_SYSTEM").toEqual([
      ...new Set(["/srv/ithaca/home", RUNTIME, ...installation, ...workerSystemPaths()]),
    ]);
    expect(mounts, "WORKER_MOUNTS_HOLD_THE_SYSTEM_PATHS").toEqual(
      expect.arrayContaining([
        "/usr",
        "/bin",
        "/lib",
        "/etc/passwd",
        "/etc/resolv.conf",
        "/etc/ssl/certs",
        "/proc",
        "/dev",
      ]),
    );
    expect(googleWorkerMounts("/"), "A_ROOT_HOME_IS_NO_MOUNT").toEqual([
      ...new Set([RUNTIME, ...installation, ...workerSystemPaths()]),
    ]);
    expect(
      googleHostLayout({
        brainPath: f.brain,
        dbPath: join(f.state, "ui.db"),
        serverHome: f.serverHome,
      }),
      "HOST_LAYOUT",
    ).toEqual({
      brainPath: f.brain,
      dbPath: join(f.state, "ui.db"),
      workerMounts: googleWorkerMounts(f.serverHome),
      serverHome: f.serverHome,
    });
  });

  test("google: a home inside or holding what the SSH sync transport binds, through any link, is refused and not masked", () => {
    const f = layout();
    // The server's `.ssh` is a link, through another link, to the directory that holds the home.
    const credentials = join(f.root, "ithaca-credentials"),
      home = join(credentials, "google");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    symlinkSync(credentials, join(f.root, "credentials-link"));
    symlinkSync(join(f.root, "credentials-link"), join(f.serverHome, ".ssh"));
    // An agent socket inside another home.
    const agentHome = join(f.root, "agent-home");
    mkdirSync(agentHome, { mode: 0o700 });
    chmodSync(agentHome, 0o700);
    writeFileSync(join(agentHome, "agent.sock"), "");
    const transportEnv = { HOME: f.serverHome, SSH_AUTH_SOCK: join(agentHome, "agent.sock") };
    const withTransport = googleHostLayout({
      brainPath: f.brain,
      dbPath: join(f.state, "ui.db"),
      serverHome: f.serverHome,
      transportEnv,
    });
    // What the transport binds for an SSH remote comes from the same function as the validation's inventory.
    const command = syncTransportCommand({
      brain: f.brain,
      mirror: join(f.state, "mirror.git"),
      remote: "git@github.com:odysseus/ithaca.git",
      env: transportEnv,
      args: [],
    });
    expect(command.transport?.readPaths, "SSH_TRANSPORT_BINDS_ITS_READS").toEqual([
      join(f.serverHome, ".ssh"),
      join(agentHome, "agent.sock"),
    ]);
    expect(withTransport.transportReads, "LAYOUT_LISTS_THE_SSH_READS").toEqual(
      command.transport?.readPaths,
    );
    const areas = googleHomeAreas(withTransport);
    const alias = join(f.root, "alias");
    symlinkSync(credentials, alias);
    for (const [name, configured] of [
      ["the home", home],
      ["the home through another link", join(alias, "google")],
    ] as const) {
      expect(
        checkGoogleHome(configured, areas, { mask: heldMask(configured, areas) }),
        `HOME_INSIDE_THE_LINKED_SSH_REFUSED: ${name}`,
      ).toMatchObject({ ok: false, reason: "home_overlaps_worker_mount" });
    }
    expect(
      checkGoogleHome(agentHome, areas, { mask: heldMask(agentHome, areas) }),
      "HOME_HOLDING_THE_AGENT_SOCKET_REFUSED",
    ).toMatchObject({ ok: false, reason: "home_overlaps_worker_mount" });
    // Refused, and not masked: no mask reaches a transport worker.
    expect(
      googleWorkerMasks(home, withTransport).paths,
      "NO_MASK_INSIDE_THE_LINKED_SSH",
    ).not.toContain(home);
    // The control: the same homes with no SSH transport in the layout pass, and are masked.
    const without = googleHostLayout({
      brainPath: f.brain,
      dbPath: join(f.state, "ui.db"),
      serverHome: f.serverHome,
    });
    const plain = googleHomeAreas(without);
    expect(
      checkGoogleHome(home, plain, { mask: heldMask(home, plain) }),
      "CONTROL_HOME_PASSES_WITHOUT_THE_TRANSPORT",
    ).toEqual({ ok: true, path: home });
    expect(
      checkGoogleHome(agentHome, plain, { mask: heldMask(agentHome, plain) }),
      "CONTROL_AGENT_HOME_PASSES_WITHOUT_THE_TRANSPORT",
    ).toEqual({ ok: true, path: agentHome });
    expect(
      googleWorkerMasks(home, without).paths,
      "CONTROL_HOME_MASKED_WITHOUT_THE_TRANSPORT",
    ).toContain(home);
    // A read that does not resolve is bound by no transport, and refuses nothing.
    rmSync(join(f.serverHome, ".ssh"));
    symlinkSync("loop", join(f.serverHome, "loop"));
    symlinkSync(join(f.serverHome, "loop"), join(f.serverHome, ".ssh"));
    expect(
      syncTransportCommand({
        brain: f.brain,
        mirror: join(f.state, "mirror.git"),
        remote: "git@github.com:odysseus/ithaca.git",
        env: { HOME: f.serverHome },
        args: [],
      }).transport?.readPaths,
      "UNRESOLVABLE_SSH_NOT_BOUND",
    ).toEqual([]);
    const looping = googleHostLayout({
      brainPath: f.brain,
      serverHome: f.serverHome,
      transportEnv: { HOME: f.serverHome },
    });
    expect(() => googleHomeAreas(looping), "UNRESOLVABLE_SSH_NEVER_THROWS").not.toThrow();
    expect(
      googleHomeAreas(looping).filter(
        (area) => area.path.includes("/.ssh") || area.path.endsWith("/loop"),
      ),
      "UNRESOLVABLE_SSH_SKIPPED",
    ).toEqual([]);
  });

  test("google: the worker mask is the home as it resolves at boot, and only where a mask is safe for every launcher to lay", () => {
    const f = layout();
    const link = join(f.root, "linked-home");
    symlinkSync(f.home, link);
    const areas = googleHomeAreas({
      ...f.homeLayout,
      serverHome: f.serverHome,
      workerMounts: googleWorkerMounts(f.serverHome),
    });
    expect(
      areas.filter((area) => area.serverHome).map((area) => area.path),
      "ONE_AREA_IS_THE_SERVER_HOME",
    ).toEqual([f.serverHome]);
    expect(googleHomeMask(link, areas).path, "MASK_IS_RESOLVED_HOME").toBe(f.home);
    // Mode and owner do not make a mask unsafe: a 0755 home is still covered while its check refuses it.
    chmodSync(f.home, 0o755);
    expect(googleHomeMask(f.home, areas).path, "MASK_FOR_A_WRONG_MODE_HOME").toBe(f.home);
    // Strictly inside the server's HOME, the database directory or another temp area: refused by its check, and covered.
    const inHome = join(f.serverHome, "google"),
      inDatabase = join(f.state, "google"),
      inTemp = join(f.temp, "google");
    for (const path of [inHome, inDatabase, inTemp]) mkdirSync(path, { mode: 0o700 });
    expect(googleHomeMask(inHome, areas).path, "MASK_INSIDE_THE_SERVER_HOME").toBe(inHome);
    expect(googleHomeMask(inDatabase, areas).path, "MASK_INSIDE_THE_DATABASE_DIRECTORY").toBe(
      inDatabase,
    );
    expect(googleHomeMask(inTemp, areas).path, "MASK_INSIDE_A_TEMP_AREA").toBe(inTemp);
    // Strictly inside any other worker mount: a system directory (the one holding the dynamic loader `/bin/sh` needs is one),
    // or the server's installation. The mask would hide part of what every worker runs.
    const inSystem = systemDescendant();
    expect(googleHomeMask(inSystem, areas), "NO_MASK_INSIDE_A_SYSTEM_DIRECTORY").toEqual({
      path: null,
    });
    expect(
      googleHomeMask(join(ROOT, "packages/ui-server/src"), areas),
      "NO_MASK_INSIDE_THE_SERVER_INSTALLATION",
    ).toEqual({ path: null });
    // Only the area flagged as the server's HOME has the exception: the same directory, as a plain worker mount, is no place for a mask.
    const unflagged = googleHomeAreas({
      ...f.homeLayout,
      workerMounts: googleWorkerMounts(f.serverHome),
    });
    expect(googleHomeMask(inHome, unflagged), "NO_MASK_INSIDE_A_PLAIN_WORKER_MOUNT").toEqual({
      path: null,
    });
    expect(googleHomeMask("/usr/share", areas), "NO_MASK_HOLDING_A_FILE_WORKERS_BIND").toEqual({
      path: null,
    });
    expect(
      googleHomeMask(join(f.root, "not-yet"), areas),
      "NO_MASK_FOR_A_HOME_NOT_CREATED_YET",
    ).toEqual({ path: null, absentAtBoot: true });
    writeFileSync(join(f.root, "file"), "Argos");
    expect(googleHomeMask(join(f.root, "file"), areas), "NO_MASK_FOR_A_FILE").toEqual({
      path: null,
      absentAtBoot: true,
    });
    expect(googleHomeMask("/bin/sh", areas), "NO_MASK_FOR_THE_SHELL").toEqual({ path: null });
    // Holding an area: the runtime, a system directory, the server's HOME, the database directory.
    expect(googleHomeMask(dirname(RUNTIME), areas), "NO_MASK_HOLDING_THE_RUNTIME").toEqual({
      path: null,
    });
    expect(googleHomeMask("/usr", areas), "NO_MASK_FOR_A_SYSTEM_DIRECTORY").toEqual({ path: null });
    expect(googleHomeMask(f.serverHome, areas), "NO_MASK_AT_THE_SERVER_HOME").toEqual({
      path: null,
    });
    expect(googleHomeMask(f.state, areas), "NO_MASK_AT_THE_DATABASE_DIRECTORY").toEqual({
      path: null,
    });
    // Below a root every worker replaces with its own: in no worker's view, and a mask under /proc breaks every launch.
    // (/proc and /dev are worker mounts too; /tmp, a temp area elsewhere, is not one in this layout.)
    const inTmp = mkdtempSync("/tmp/odysseus-google-home-");
    cleanups.push(() => rmSync(inTmp, { recursive: true, force: true }));
    expect(googleHomeMask(inTmp, areas), "NO_MASK_UNDER_TMP").toEqual({ path: null });
    expect(googleHomeMask("/proc/self", areas), "NO_MASK_UNDER_PROC").toEqual({ path: null });
    expect(googleHomeMask("/dev/shm", areas), "NO_MASK_UNDER_DEV").toEqual({ path: null });
    // The brain, either way round.
    mkdirSync(join(f.brain, ".google"));
    expect(googleHomeMask(join(f.brain, ".google"), areas), "NO_MASK_INSIDE_THE_BRAIN").toEqual({
      path: null,
    });
    expect(googleHomeMask(f.root, areas), "NO_MASK_HOLDING_THE_BRAIN").toEqual({ path: null });
    expect(googleHomeMask(undefined, areas)).toEqual({ path: null });
    expect(googleHomeMask("google-home", areas)).toEqual({ path: null });
  });

  test("google: the standalone default home under the server's HOME is masked where it is, and one linked elsewhere masks the directory it names", () => {
    const f = layout();
    const homeLayout = {
      ...f.homeLayout,
      serverHome: f.serverHome,
      workerMounts: googleWorkerMounts(f.serverHome),
    };
    expect(GOOGLE_DEFAULT_DIRS, "GOOGLE_DEFAULT_DIRS_ARE_THE_STANDALONE_HOME").toEqual([
      ".local/share/brain/google",
    ]);
    expect(
      googleWorkerMasks(f.home, { ...f.homeLayout, serverHome: f.serverHome }).paths,
      "NO_DEFAULT_HOME_NO_MASK",
    ).toEqual([f.home]);
    // gog's old directories are nothing to this host any more: no mask for them.
    for (const old of [".config/gogcli", ".local/share/gogcli"])
      mkdirSync(join(f.serverHome, old), { recursive: true, mode: 0o700 });
    expect(
      googleWorkerMasks(f.home, { ...f.homeLayout, serverHome: f.serverHome }).paths,
      "NO_GOG_DEFAULT_MASKED",
    ).toEqual([f.home]);
    // `brain google`'s own default, as it resolves under HOME.
    const standalone = join(f.serverHome, BRAIN_GOOGLE_DEFAULT_DIR);
    mkdirSync(standalone, { recursive: true, mode: 0o700 });
    expect(
      googleWorkerMasks(f.home, { ...f.homeLayout, serverHome: f.serverHome }).paths,
      "STANDALONE_DEFAULT_MASKED_BESIDE_THE_HOME",
    ).toEqual([f.home, standalone]);
    expect(googleWorkerMasks(undefined, homeLayout).paths, "STANDALONE_DEFAULT_MASKED").toEqual([
      standalone,
    ]);
    // Configured as the home itself: refused, and still covered.
    expect(
      googleWorkerMasks(standalone, homeLayout).paths,
      "REFUSED_DEFAULT_HOME_STILL_MASKED",
    ).toEqual([standalone]);
    // Linked to a directory outside HOME: the target is what `brain google` opens, and root-bound workers see it.
    rmSync(standalone, { recursive: true });
    const target = join(f.root, "ithaca-standalone");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, standalone);
    expect(
      googleWorkerMasks(undefined, homeLayout).paths,
      "LINKED_DEFAULT_TARGET_MASKED_OUTSIDE_HOME",
    ).toEqual([target]);
    // A target where no mask is safe gets none: inside a system directory, or the brain.
    rmSync(standalone);
    symlinkSync(systemDescendant(), standalone);
    expect(
      googleWorkerMasks(undefined, homeLayout).paths,
      "NO_DEFAULT_MASK_INTO_A_SYSTEM_DIRECTORY",
    ).toEqual([]);
    rmSync(standalone);
    symlinkSync(f.brain, standalone);
    expect(
      googleWorkerMasks(undefined, homeLayout).paths,
      "NO_DEFAULT_MASK_INTO_THE_BRAIN",
    ).toEqual([]);
    // A brain that is the server's HOME, or holds the default, has it inside: a mask there would refuse every launch.
    rmSync(standalone);
    mkdirSync(standalone, { mode: 0o700 });
    expect(
      googleWorkerMasks(undefined, { ...homeLayout, brainPath: f.serverHome }).paths,
      "NO_DEFAULT_MASK_IN_A_BRAIN_AT_HOME",
    ).toEqual([]);
    expect(
      googleWorkerMasks(undefined, { ...homeLayout, brainPath: join(f.serverHome, ".local") })
        .paths,
      "NO_DEFAULT_MASK_IN_A_BRAIN_HOLDING_IT",
    ).toEqual([]);
    expect(
      googleWorkerMasks(undefined, f.homeLayout).paths,
      "NO_SERVER_HOME_NO_DEFAULT_MASK",
    ).toEqual([]);
  });
});

describe("google availability probe", () => {
  test("google: configuration and token-file rows each answer unavailable with their own reason, never a throw, and never ask Google", async () => {
    const f = layout();
    await connect(f.home);
    const sealed = JSON.parse(readFileSync(join(f.home, GOOGLE_TOKEN_FILE), "utf8"));
    type Row = [
      name: string,
      prepare: () => void,
      options: { key?: string | null },
      reason: GoogleUnavailableReason,
      token: GoogleAvailabilityStatus["token"],
    ];
    const write = (text: string) => () =>
      writeFileSync(join(f.home, GOOGLE_TOKEN_FILE), text, { mode: 0o600 });
    const flip = (value: string) => {
      const bytes = Buffer.from(value, "base64");
      bytes[0]! ^= 1;
      return bytes.toString("base64");
    };
    const rows: Row[] = [
      ["no key", () => {}, { key: null }, "token_key_unset", null],
      ["a short key", () => {}, { key: "odysseus-short-key" }, "token_key_short", null],
      [
        "a wrong key",
        () => {},
        { key: OTHER_KEY },
        "token_key_mismatch",
        { present: true, opens: false },
      ],
      [
        "a changed byte",
        write(JSON.stringify({ ...sealed, ct: flip(sealed.ct) })),
        {},
        "token_key_mismatch",
        { present: true, opens: false },
      ],
      [
        "a newer envelope",
        write(JSON.stringify({ ...sealed, v: 2 })),
        {},
        "token_unsupported",
        { present: true, opens: false },
      ],
      [
        "not a token file",
        write("Odysseus was here"),
        {},
        "token_malformed",
        { present: true, opens: false },
      ],
      [
        "no token file",
        () => rmSync(join(f.home, GOOGLE_TOKEN_FILE), { force: true }),
        {},
        "token_missing",
        { present: false, opens: false },
      ],
    ];
    for (const [name, prepare, options, reason, token] of rows) {
      prepare();
      const { google, token: google_, reports } = credential(f.home, f.homeLayout, options);
      const status = await google.status().then(
        (value) => value,
        (error: unknown) => ({ threw: String(error) }),
      );
      expect(status, `TOKEN_ROW: ${name}`).toEqual({
        state: "unavailable",
        reason,
        detail: expect.any(String),
        home: { path: f.home, check: "ok" },
        token,
        account: null,
        scopes: null,
        writeScope: null,
        connectedAt: null,
        revoked: false,
        revocation: null,
        disconnect: null,
      });
      expect(await failureOf(google.accessToken(signal())), `NO_ACCESS_TOKEN: ${name}`).toBe(
        reason,
      );
      expect(google_.calls, `NO_REFRESH: ${name}`).toEqual([]);
      expect(
        reports.map((line) => line.report),
        `REASON_LOGGED: ${name}`,
      ).toEqual([{ severity: "WARN", state: "unavailable", reason }]);
    }
    expect(
      await credential(f.home, f.homeLayout, { key: null }).google.status(),
      "KEY_DETAIL_SAYS_HOW",
    ).toMatchObject({ detail: expect.stringContaining("openssl rand -base64 32") });
  });

  test("google: a good home with a token file is available, and reports the home, the token file, the identity and the scopes, never a secret", async () => {
    const f = layout();
    await connect(f.home);
    const { google, reports } = credential(f.home, f.homeLayout);
    const status = await google.status();
    expect(status, "GOOGLE_AVAILABLE").toEqual({
      state: "available",
      reason: null,
      detail: null,
      home: { path: f.home, check: "ok" },
      token: { present: true, opens: true },
      account: { email: "odysseus@example.com", subject: "110248495921238986420" },
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      writeScope: false,
      connectedAt: "2026-07-12T09:00:00.000Z",
      revoked: false,
      revocation: null,
      disconnect: null,
    });
    expect(
      secretsIn(JSON.stringify(status) + JSON.stringify(reports)),
      "STATUS_AND_LOG_HOLD_NO_SECRET",
    ).toEqual([]);
    expect(reports, "AVAILABILITY_LOGGED_ONCE").toEqual([
      {
        message: "Google is available on this host.",
        report: { severity: "INFO", state: "available", reason: null },
      },
    ]);
    await google.status();
    expect(reports, "UNCHANGED_AVAILABILITY_NOT_LOGGED_AGAIN").toHaveLength(1);
    // The control: the scan finds what it looks for.
    expect(secretsIn(JSON.stringify(record())).length, "SECRET_SCAN_CONTROL").toBeGreaterThan(0);
  });

  test("google: the probe reports whether the grant holds the Gmail write scope, and a write's identity read refuses a read-only grant (#5518)", async () => {
    const f = layout();
    await connect(f.home);
    const { google, token } = credential(f.home, f.homeLayout);
    expect(
      await google.status("odysseus@example.com"),
      "HOST_STATUS_READ_ONLY_GRANT",
    ).toMatchObject({ state: "available", writeScope: false });
    expect(
      await google.resolveAccount("odysseus@example.com"),
      "HOST_WRITE_IDENTITY_REFUSES_READ_ONLY",
    ).toEqual({
      ok: false,
      error: {
        code: "unavailable",
        reason: "write_scope_missing",
        message: expect.stringContaining("brain google connect --write"),
      },
    });
    // Read again before a re-preparation, after the first preparation's reads went: it says only what holds either way (#5563).
    const scopeless = (await google.resolveAccount("odysseus@example.com")) as {
      error: { message: string };
    };
    expect(
      [
        /nothing was sent|sent nothing/i.test(scopeless.error.message),
        scopeless.error.message.includes("nothing was changed"),
      ],
      "WRITE_SCOPE_MISSING_NOTHING_CHANGED",
    ).toEqual([false, true]);
    // A reconnect with --write is seen on the next call, as any reconnect is.
    await connect(f.home, {
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        GOOGLE_GMAIL_WRITE_SCOPE,
        "openid",
        "email",
      ],
    });
    expect(await google.status("odysseus@example.com"), "HOST_STATUS_WRITE_GRANT").toMatchObject({
      state: "available",
      writeScope: true,
    });
    expect(
      await google.resolveAccount("odysseus@example.com"),
      "HOST_WRITE_IDENTITY_WITH_WRITE_SCOPE",
    ).toEqual({ ok: true, value: "odysseus@example.com" });
    expect(token.calls, "WRITE_SCOPE_CHECK_CONTACTS_NOTHING").toEqual([]);
  });

  test("google: the transport gets an access token on each request, refreshed only when needed, and a 401 with invalid_token refreshes and retries once", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(granted("ya29.odysseus-1"), granted("ya29.odysseus-2"));
    const { google } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    const fake = fakeMcp({ steps: { list_labels: [{}, { status: 401 }] } });
    cleanups.push(() => fake.stop());
    const client = createGoogleMcpClient({
      server: "gmail",
      account: "odysseus@example.com",
      fetch: fake.fetch,
      accessToken: google.accessToken,
      onInvalidToken: google.onInvalidToken,
    });
    expect((await client.execute("gmail.labels.list", {})).ok, "FIRST_READ").toBe(true);
    expect((await client.execute("gmail.labels.list", {})).ok, "READ_AFTER_A_401").toBe(true);
    expect(
      fake.requests.map((request) => request.headers.get("authorization")),
      "BEARER_ON_EACH_REQUEST",
    ).toEqual([
      "Bearer ya29.odysseus-1",
      "Bearer ya29.odysseus-1",
      "Bearer ya29.odysseus-1",
      "Bearer ya29.odysseus-2",
    ]);
    expect(
      token.calls.map((form) => Object.fromEntries(form)),
      "STORED_REFRESH_TOKEN_SENT_EACH_TIME",
    ).toEqual(
      Array(2).fill({
        grant_type: "refresh_token",
        client_id: "ithaca-client.apps.example.com",
        client_secret: SECRET,
        refresh_token: REFRESH,
      }),
    );
    expect(await google.status(), "A_401_ALONE_DOES_NOT_RESTRICT").toMatchObject({
      state: "available",
      revoked: false,
    });
  });

  test("google: a refresh Google refuses as revoked restricts the account: the probe reports it, and no later call contacts Google", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(granted("ya29.odysseus-1"), refused("invalid_grant"));
    const { google, reports } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    const fake = fakeMcp({ steps: { list_labels: [{ status: 401 }] } });
    cleanups.push(() => fake.stop());
    const client = createGoogleMcpClient({
      server: "gmail",
      account: "odysseus@example.com",
      fetch: fake.fetch,
      accessToken: google.accessToken,
      onInvalidToken: google.onInvalidToken,
    });
    expect(
      await client.execute("gmail.labels.list", {}),
      "REVOKED_AFTER_A_REFUSED_REFRESH",
    ).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "unavailable", reason: "revoked" }),
    });
    expect(await google.status(), "PROBE_REPORTS_REVOKED").toEqual({
      state: "unavailable",
      reason: "revoked",
      detail: expect.stringContaining("revoked"),
      home: { path: f.home, check: "ok" },
      token: { present: true, opens: true },
      account: { email: "odysseus@example.com", subject: "110248495921238986420" },
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      writeScope: false,
      connectedAt: "2026-07-12T09:00:00.000Z",
      revoked: true,
      revocation: { cause: "refresh_refused", at: expect.any(String), kept: true },
      disconnect: null,
    });
    const requests = fake.requests.length;
    expect(await failureOf(google.accessToken(signal())), "LATER_TOKEN_REFUSED").toBe("revoked");
    expect(await google.onInvalidToken(signal()), "LATER_INVALID_TOKEN_IS_REVOKED").toBe(true);
    expect((await client.execute("gmail.labels.list", {})).ok, "LATER_READ_REFUSED").toBe(false);
    expect([token.calls.length, fake.requests.length], "NOTHING_SENT_AFTER_REVOCATION").toEqual([
      2,
      requests,
    ]);
    expect(
      reports
        .filter((line) => line.report.reason === "revoked")
        .map((line) => line.report.severity),
      "REVOCATION_LOGGED_ONCE",
    ).toEqual(["WARN"]);
    expect(secretsIn(JSON.stringify(reports)), "LOG_HOLDS_NO_SECRET").toEqual([]);
  });

  test("google: a reconnect to another account clears the revocation, and the probe and the transport follow the new grant at once; a disconnect fails the next call", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(
      granted("ya29.odysseus"),
      refused("invalid_grant"),
      granted("ya29.telemachus"),
    );
    const { google, reports } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(await google.accessToken(signal()), "FIRST_ACCOUNT").toBe("ya29.odysseus");
    expect(await google.onInvalidToken(signal()), "REVOKED").toBe(true);
    expect(await google.status(), "REVOKED_REPORTED").toMatchObject({
      state: "unavailable",
      reason: "revoked",
      revoked: true,
      account: { email: "odysseus@example.com" },
    });
    // Reconnected from the host's shell: another account's grant in the same home.
    const telemachus = {
      refreshToken: "1//telemachus-refresh-marker-pylos-0412",
      account: { email: "telemachus@example.com", subject: "110248495921238986421" },
    };
    await connect(f.home, telemachus);
    expect(await google.status(), "PROBE_SEES_THE_NEW_GRANT").toMatchObject({
      state: "available",
      reason: null,
      revoked: false,
      account: { email: "telemachus@example.com" },
    });
    // Each token names the connection it was issued under, as the probe reports it (#5563).
    const named: unknown[] = [];
    expect(
      await google.accessToken(signal(), undefined, (identity) => named.push(identity)),
      "TRANSPORT_USES_THE_NEW_GRANT",
    ).toBe("ya29.telemachus");
    const probed = await google.status();
    expect(named, "TOKEN_NAMES_ITS_CONNECTION").toEqual([
      { account: probed.account, connectedAt: probed.connectedAt },
    ]);
    expect(
      token.calls.map((form) => form.get("refresh_token")),
      "EACH_REFRESH_ITS_OWN_GRANT",
    ).toEqual([REFRESH, REFRESH, telemachus.refreshToken]);
    expect(
      reports.map((line) => line.report.reason),
      "REVOCATION_AND_ITS_CLEARING_LOGGED",
    ).toEqual(expect.arrayContaining(["revoked", "revocation_cleared"]));
    expect(secretsIn(JSON.stringify(reports)), "LOG_HOLDS_NO_SECRET").toEqual([]);
    expect(JSON.stringify(reports), "NEW_GRANT_NOT_LOGGED").not.toContain(
      "telemachus-refresh-marker",
    );
    // Disconnected (#5124 deletes the token file): the cached token is not handed out.
    rmSync(join(f.home, GOOGLE_TOKEN_FILE));
    expect(await failureOf(google.accessToken(signal())), "DISCONNECT_FAILS_THE_NEXT_CALL").toBe(
      "token_missing",
    );
    expect(await google.status(), "DISCONNECT_PROBED").toMatchObject({
      state: "unavailable",
      reason: "token_missing",
      token: { present: false, opens: false },
    });
    expect(token.calls, "NO_REFRESH_AFTER_DISCONNECT").toHaveLength(3);
  });

  test("google: the host never writes the token file across refreshes, a rotation and a revocation, keeps only the revocation beside it, and logs a rotation once without the token", async () => {
    const f = layout();
    await connect(f.home);
    const file = join(f.home, GOOGLE_TOKEN_FILE);
    const bytes = readFileSync(file),
      mtime = statSync(file, { bigint: true }).mtimeNs;
    // Every way node:fs writes, opens for writing, renames or removes, watched for the Google home.
    const writes: string[] = [];
    const inHome = (path: unknown) =>
      String(path).startsWith(`${f.home}/`) || String(path) === f.home;
    const fdInHome = (fd: number) => {
      try {
        return inHome(fs.readlinkSync(`/proc/self/fd/${fd}`));
      } catch {
        return false;
      }
    };
    const WRITE_FLAGS =
      fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC;
    // Each write names the file it touches, so the revocation record (#5124) is told apart from the token file.
    const touched = (name: string, args: any[]) =>
      basename(
        name === "writeSync"
          ? fs.readlinkSync(`/proc/self/fd/${args[0]}`)
          : String(name === "renameSync" ? args[1] : args[0]),
      );
    const watch = <
      K extends "openSync" | "writeSync" | "renameSync" | "unlinkSync" | "writeFileSync",
    >(
      name: K,
      written: (...args: any[]) => boolean,
    ) => {
      const real = fs[name] as (...args: any[]) => any;
      const spy = spyOn(fs, name).mockImplementation(((...args: any[]) => {
        if (written(...args)) writes.push(`${name} ${touched(name, args)}`);
        return real(...args);
      }) as never);
      cleanups.push(() => spy.mockRestore());
    };
    watch(
      "openSync",
      (path, flags) => inHome(path) && typeof flags === "number" && (flags & WRITE_FLAGS) !== 0,
    );
    watch("writeSync", (fd) => typeof fd === "number" && fdInHome(fd));
    watch("renameSync", (from, to) => inHome(from) || inHome(to));
    watch("unlinkSync", (path) => inHome(path));
    watch("writeFileSync", (path) => inHome(path));
    const token = endpoint(
      granted("ya29.odysseus-1", 3599, { refresh_token: "1//odysseus-rotated-on-the-host" }),
      granted("ya29.odysseus-2"),
      refused("invalid_grant"),
    );
    const { google, reports } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(await google.accessToken(signal()), "REFRESHED_WITH_A_ROTATION").toBe("ya29.odysseus-1");
    expect(await google.onInvalidToken(signal()), "REFRESHED_AGAIN").toBe(false);
    expect(await google.accessToken(signal()), "SECOND_TOKEN").toBe("ya29.odysseus-2");
    expect(await google.onInvalidToken(signal()), "REVOKED").toBe(true);
    expect(await google.status(), "REVOKED_REPORTED").toMatchObject({
      state: "unavailable",
      reason: "revoked",
    });
    expect(
      token.calls.map((form) => form.get("refresh_token")),
      "ROTATED_TOKEN_SENT_FROM_MEMORY",
    ).toEqual([REFRESH, "1//odysseus-rotated-on-the-host", "1//odysseus-rotated-on-the-host"]);
    // The one write in the home keeps Google's refusal (#5124): a temporary file renamed to the record, never the token file.
    expect(
      writes.filter(
        (write) => !/ (?:\.revocation-[a-f0-9]{24}\.tmp|revocation\.json)$/.test(write),
      ),
      "ONLY_THE_REVOCATION_RECORD_WRITTEN_IN_THE_HOME",
    ).toEqual([]);
    expect(writes.at(-1), "THE_REVOCATION_IS_KEPT").toBe(`renameSync ${GOOGLE_REVOCATION_FILE}`);
    expect(
      [readFileSync(file).equals(bytes), statSync(file, { bigint: true }).mtimeNs === mtime],
      "TOKEN_FILE_BYTES_AND_MTIME_UNCHANGED",
    ).toEqual([true, true]);
    const rotations = reports.filter((line) => line.report.reason === "refresh_token_rotated");
    expect(
      rotations.map((line) => line.report.severity),
      "ROTATION_WARNED_ONCE",
    ).toEqual(["WARN"]);
    expect(rotations[0]!.message, "ROTATION_WARNING_SAYS_WHAT_TO_DO").toContain(
      "held in memory only",
    );
    expect(JSON.stringify(reports), "ROTATED_TOKEN_NOT_LOGGED").not.toContain(
      "odysseus-rotated-on-the-host",
    );
    expect(secretsIn(JSON.stringify(reports)), "LOG_HOLDS_NO_SECRET").toEqual([]);
    // The control: the watch sees a write into the home.
    await connect(f.home, { refreshToken: "1//control" });
    expect(writes.length, "WATCH_SEES_A_WRITE_CONTROL").toBeGreaterThan(0);
  });

  /** Waits until `count()` reaches `at`, so a test acts while an operation is pending. */
  async function untilCount(count: () => number, at: number) {
    await until(
      () => count() >= at,
      () => `${count()} of ${at}`,
      10_000,
    );
    expect(count(), "PENDING_STATE_REACHED").toBe(at);
  }

  test("google: a token whose refresh was pending when the home became unsafe is not handed out", async () => {
    const f = layout();
    await connect(f.home);
    const answer = Promise.withResolvers<void>();
    const token = endpoint(async () => {
      await answer.promise;
      return granted("ya29.odysseus")();
    });
    const { google } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    const pending = google.accessToken(signal()).then(
      (issued) => `handed out ${issued}`,
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    await untilCount(() => token.calls.length, 1);
    chmodSync(f.home, 0o755);
    answer.resolve();
    expect(await pending, "UNSAFE_HOME_MID_FLIGHT").toBe("home_mode");
    chmodSync(f.home, 0o700);
  });

  /**
   * A credential whose access-token cache is primed, its token file then
   * rewritten with the same grant (a new file, so it is decrypted again),
   * and an access call paused inside that decryption.
   */
  async function primedAndPaused(
    f: ReturnType<typeof layout>,
    ...more: (() => Response | Promise<Response>)[]
  ) {
    await connect(f.home);
    const token = endpoint(granted("ya29.cached", 3600), ...more);
    const { google, reports } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(await google.accessToken(signal()), "CACHE_PRIMED").toBe("ya29.cached");
    await connect(f.home);
    const gate = Promise.withResolvers<void>();
    let decryptions = 0,
      gated = false;
    const real = envelope.openGoogleToken;
    const spy = spyOn(envelope, "openGoogleToken").mockImplementation(
      async (...args: Parameters<typeof real>) => {
        decryptions++;
        if (!gated) {
          gated = true;
          await gate.promise;
        }
        return real(...args);
      },
    );
    cleanups.push(() => spy.mockRestore());
    const pending = google.accessToken(signal()).then(
      (issued) => `handed out ${issued}`,
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    await untilCount(() => decryptions, 1);
    return { google, token, reports, pending, release: () => gate.resolve() };
  }

  test("google: with a primed cache, a token file deleted while it is being decrypted fails the call as token_missing and hands out no token", async () => {
    const f = layout();
    const paused = await primedAndPaused(f);
    rmSync(join(f.home, GOOGLE_TOKEN_FILE));
    paused.release();
    expect(await paused.pending, "DELETED_MID_DECRYPTION").toBe("token_missing");
    expect(paused.token.calls, "NO_REFRESH").toHaveLength(1);
  });

  test("google: with a primed cache, a home made unsafe while the token file is being decrypted fails the call with the home's reason", async () => {
    const f = layout();
    const paused = await primedAndPaused(f);
    chmodSync(f.home, 0o755);
    paused.release();
    expect(await paused.pending, "UNSAFE_HOME_MID_DECRYPTION").toBe("home_mode");
    chmodSync(f.home, 0o700);
  });

  test("google: with a primed cache, a token file replaced by another grant while it is being decrypted never hands out the old account's token", async () => {
    const f = layout();
    const paused = await primedAndPaused(f, granted("ya29.telemachus", 3600));
    await connect(f.home, {
      refreshToken: "1//telemachus-refresh-marker-pylos-0412",
      account: { email: "telemachus@example.com" },
    });
    paused.release();
    const answer = await paused.pending;
    expect(answer, "OLD_TOKEN_NEVER_HANDED_OUT").not.toBe("handed out ya29.cached");
    expect(["token_changed", "handed out ya29.telemachus"], "REPLACED_MID_DECRYPTION").toContain(
      answer,
    );
    expect(await paused.google.accessToken(signal()), "NEXT_CALL_SERVES_THE_NEW_GRANT").toBe(
      "ya29.telemachus",
    );
  });

  // The reviewer's sequences: a newer probe completes first and finds the file fine, then the file changes, then the
  // older, slower access call completes. It answers what it finds itself, never the newer probe's earlier state.
  test("google: an access call outlasting a newer probe that succeeded fails as token_missing when the file is deleted after that probe", async () => {
    const f = layout();
    const paused = await primedAndPaused(f);
    expect(await paused.google.status(), "NEWER_PROBE_SUCCEEDS").toMatchObject({
      state: "available",
    });
    rmSync(join(f.home, GOOGLE_TOKEN_FILE));
    paused.release();
    expect(await paused.pending, "OLDER_CALL_ANSWERS_WHAT_IT_FOUND").toBe("token_missing");
    expect(paused.token.calls, "NO_REFRESH").toHaveLength(1);
  });

  test("google: an access call outlasting a newer probe that succeeded fails with the home's reason when the home is made unsafe after that probe", async () => {
    const f = layout();
    const paused = await primedAndPaused(f);
    expect(await paused.google.status(), "NEWER_PROBE_SUCCEEDS").toMatchObject({
      state: "available",
    });
    chmodSync(f.home, 0o755);
    paused.release();
    expect(await paused.pending, "OLDER_CALL_FAILS_WITH_THE_HOME_REASON").toBe("home_mode");
    chmodSync(f.home, 0o700);
  });

  test("google: an access call outlasting a newer probe that succeeded never hands out the old token when the file is reconnected after that probe", async () => {
    const f = layout();
    const paused = await primedAndPaused(f, granted("ya29.telemachus", 3600));
    expect(await paused.google.status(), "NEWER_PROBE_SUCCEEDS").toMatchObject({
      state: "available",
    });
    await connect(f.home, {
      refreshToken: "1//telemachus-refresh-marker-pylos-0412",
      account: { email: "telemachus@example.com" },
    });
    paused.release();
    const answer = await paused.pending;
    expect(answer, "OLD_TOKEN_NEVER_HANDED_OUT_AFTER_A_NEWER_PROBE").not.toBe(
      "handed out ya29.cached",
    );
    expect(
      ["token_changed", "handed out ya29.telemachus"],
      "RECONNECTED_AFTER_THE_PROBE",
    ).toContain(answer);
    expect(await paused.google.accessToken(signal()), "NEXT_CALL_SERVES_THE_NEW_GRANT").toBe(
      "ya29.telemachus",
    );
  });

  test("google: availability is published in completion order: the log and status() end on the state of the last inspection to complete", async () => {
    const f = layout();
    await connect(f.home);
    const gate = Promise.withResolvers<void>();
    let decryptions = 0,
      gated = false;
    const real = envelope.openGoogleToken;
    const spy = spyOn(envelope, "openGoogleToken").mockImplementation(
      async (...args: Parameters<typeof real>) => {
        decryptions++;
        if (!gated) {
          gated = true;
          await gate.promise;
        }
        return real(...args);
      },
    );
    cleanups.push(() => spy.mockRestore());
    const { google, reports } = credential(f.home, f.homeLayout);
    const older = google.status();
    await untilCount(() => decryptions, 1);
    // A newer probe completes while the home is unsafe; the home is repaired before the older one completes.
    chmodSync(f.home, 0o755);
    expect(await google.status(), "NEWER_PROBE_SEES_THE_UNSAFE_HOME").toMatchObject({
      reason: "home_mode",
    });
    chmodSync(f.home, 0o700);
    gate.resolve();
    expect(await older, "OLDER_PROBE_REPORTS_WHAT_IT_FOUND").toMatchObject({ state: "available" });
    expect(
      reports.map((line) => line.report.reason ?? line.report.state),
      "LOG_ENDS_ON_THE_LAST_TO_COMPLETE",
    ).toEqual(["home_mode", "available"]);
    expect(await google.status(), "STATUS_AGREES").toMatchObject({ state: "available" });
    expect(reports, "NO_FURTHER_LINE_FOR_THE_SAME_STATE").toHaveLength(2);
  });

  test("google: a failure the transport meets is logged once, with no status() before it", async () => {
    const f = layout();
    const { google, reports } = credential(f.home, f.homeLayout);
    expect(await failureOf(google.accessToken(signal())), "NO_TOKEN_FILE").toBe("token_missing");
    expect(await failureOf(google.accessToken(signal())), "NO_TOKEN_FILE_AGAIN").toBe(
      "token_missing",
    );
    expect(
      reports.map((line) => line.report),
      "ACCESS_FAILURE_LOGGED_ONCE",
    ).toEqual([{ severity: "WARN", state: "unavailable", reason: "token_missing" }]);
    expect(reports[0]!.message, "ACCESS_FAILURE_LOG_SAYS_WHY").toContain(
      "Google is unavailable on this host (token_missing)",
    );
    // A wrong key met on the rejected-token path, and an unsafe home met on the token path.
    await connect(f.home);
    const wrong = credential(f.home, f.homeLayout, { key: OTHER_KEY });
    expect(await failureOf(wrong.google.onInvalidToken(signal())), "WRONG_KEY").toBe(
      "token_key_mismatch",
    );
    expect(
      wrong.reports.map((line) => line.report.reason),
      "INVALID_TOKEN_PATH_LOGGED",
    ).toEqual(["token_key_mismatch"]);
    const open = credential(f.home, f.homeLayout);
    chmodSync(f.home, 0o755);
    expect(await failureOf(open.google.accessToken(signal())), "UNSAFE_HOME").toBe("home_mode");
    chmodSync(f.home, 0o700);
    expect(
      open.reports.map((line) => line.report.reason),
      "UNSAFE_HOME_LOGGED",
    ).toEqual(["home_mode"]);
    expect(
      secretsIn(JSON.stringify([reports, wrong.reports, open.reports])),
      "LOG_HOLDS_NO_SECRET",
    ).toEqual([]);
  });

  test("google: a transient or other OAuth failure fails only that call and records nothing; the next call tries again", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(
      () => new Response(null, { status: 503 }),
      refused("invalid_client", 401),
      granted("ya29.odysseus-1"),
    );
    const { google, reports } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(await failureOf(google.accessToken(signal())), "TRANSIENT_FAILURE").toBe(
      "refresh_unavailable",
    );
    expect(await failureOf(google.onInvalidToken(signal())), "OAUTH_ERROR_FAILS_THE_CALL").toBe(
      "oauth_invalid_client",
    );
    expect(await google.status(), "NOTHING_RECORDED").toMatchObject({
      state: "available",
      revoked: false,
    });
    expect(await google.accessToken(signal()), "NEXT_CALL_TRIES_AGAIN").toBe("ya29.odysseus-1");
    expect(
      reports.filter((line) => line.report.severity === "WARN").map((line) => line.report.reason),
      "EACH_FAILURE_LOGGED",
    ).toEqual(["refresh_unavailable", "oauth_invalid_client"]);
  });

  test("google: the home and key are checked on every use, a cached token's included, and a repair is used on the next call", async () => {
    const f = layout();
    await connect(f.home);
    const token = endpoint(granted("ya29.odysseus-1"));
    const { google } = credential(f.home, f.homeLayout, { fetch: token.fetch });
    expect(await google.accessToken(signal())).toBe("ya29.odysseus-1");
    chmodSync(f.home, 0o755);
    expect(
      await failureOf(google.accessToken(signal())),
      "OPEN_HOME_REFUSED_WITH_A_CACHED_TOKEN",
    ).toBe("home_mode");
    expect(
      await failureOf(google.onInvalidToken(signal())),
      "OPEN_HOME_REFUSED_ON_A_REJECTED_TOKEN",
    ).toBe("home_mode");
    expect(reasonOf(await google.status()), "OPEN_HOME_PROBED").toBe("home_mode");
    chmodSync(f.home, 0o700);
    expect(await google.accessToken(signal()), "REPAIRED_HOME_USES_THE_CACHED_TOKEN").toBe(
      "ya29.odysseus-1",
    );
    expect(reasonOf(await google.status()), "REPAIRED_HOME_AVAILABLE").toBe("available");
    expect(token.calls, "ONE_REFRESH_IN_ALL").toHaveLength(1);
  });

  test("google: a probe step that throws answers probe_failed, and the next call recovers", async () => {
    const f = layout();
    await connect(f.home);
    const real = heldMasks(f.home, f.homeLayout);
    let broken = true;
    const masks = {
      get home() {
        if (broken) throw new Error(`the loom snapped at ${f.root}`);
        return real.home;
      },
      paths: real.paths,
      close: () => real.close(),
    };
    const { google, reports } = credential(f.home, f.homeLayout, {
      masks: masks as GoogleWorkerMasks,
    });
    const status = await google.status().then(
      (value) => value,
      (error: unknown) => ({ threw: String(error) }),
    );
    expect(status, "PROBE_FAILED").toMatchObject({
      state: "unavailable",
      reason: "probe_failed",
      detail: expect.not.stringContaining(f.root),
    });
    expect(JSON.stringify(reports), "PROBE_FAILURE_TEXT_NOT_LOGGED").not.toContain(f.root);
    broken = false;
    expect(reasonOf(await google.status()), "RECOVERS").toBe("available");
  });
});

describe("google and the host", () => {
  /** A real app on the fixture native manager, with a fake backend whose one turn runs `script`. */
  /**
   * `registries`, when given, receives what boot hands the host's own backend
   * registry factory (#5540); the factory then answers with the scripted
   * backend, and the backend runtime probes answer with none.
   */
  async function hostedApp(
    google: (paths: { root: string; brain: string }) => Record<string, string>,
    script: (app: Awaited<ReturnType<typeof createApp>>) => Promise<void>,
    fetch?: GoogleTokenFetch,
    registries?: BackendRegistryOptions[],
  ) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-host-google-"))),
      brain = join(root, "brain");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await createFixtureBrain(ROOT, brain);
    const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
    const previous: Record<string, string | undefined> = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    for (const name of names) delete process.env[name];
    // Whatever else a case sets (the server's HOME) is restored too.
    const settings = google({ root, brain });
    for (const name of Object.keys(settings))
      if (!(name in previous)) previous[name] = process.env[name];
    Object.assign(process.env, settings);
    let finished = false,
      scriptError: unknown;
    let app!: Awaited<ReturnType<typeof createApp>>;
    const backend = makeFakeBackend({
      id: "claude",
      startTurn: async ({ bridge }) => {
        await bridge.inputSafety!.ready("claude", 1);
        bridge.emit({ type: "session_info", sessionId: "sess-ithaca-google", isNew: true });
        try {
          await script(app);
        } catch (error) {
          scriptError = error;
        } finally {
          bridge.emit({
            type: "result",
            sessionId: "sess-ithaca-google",
            outcome: "success",
            durationMs: 1,
            numTurns: 1,
            isError: false,
          });
          finished = true;
        }
      },
    });
    const observability = createRecordingObservability();
    const native = createNativeJournalFixture(brain, root),
      broker = native.serve();
    const registry = createStaticBackendRegistry([backend], backend.id);
    const factory = registries
      ? [
          spyOn(agentBackends, "assertBackendResolvable").mockReturnValue([]),
          spyOn(agentBackends, "probeBackendRuntimes").mockResolvedValue([]),
          spyOn(agentBackends, "createBackendRegistry").mockImplementation((options) => {
            registries.push(options);
            return registry;
          }),
        ]
      : [];
    try {
      app = await createApp({
        config: testServerConfig(
          { brain, db: join(root, "ui.db") },
          {
            BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
            AUTH_MODE: "password",
            BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("the bow only Odysseus can string"),
            COOKIE_SECRET: "odysseus-google-cookie-secret-0123456789",
          },
        ),
        ...(registries ? {} : { registry }),
        observability,
        ...(fetch ? { googleOverrides: { fetch } } : {}),
      });
      const sent: string[] = [];
      try {
        const principal = seedServingDb(app.db, (seeding) =>
          createPrincipal(seeding, {
            authMethod: "password",
            label: "Odysseus Google",
            ttlSeconds: 60,
          }),
        );
        const handlers = createWsHandlers(app.wsHost, principal),
          ws = {
            send: (text: string) => {
              sent.push(text);
            },
            close() {},
            readyState: 1,
          } as WSContext;
        await handlers.onOpen(undefined as never, ws);
        handlers.onMessage(
          {
            data: JSON.stringify({
              type: "chat_message",
              text: "Odysseus asks whether Google is connected.",
              requestId: "google-request",
            }),
          } as MessageEvent,
          ws,
        );
        await until(
          () => finished && !app.isTurnActive(),
          () => `turn did not finish: ${sent.join("\n")}`,
          45_000,
        );
        if (scriptError) throw scriptError;
        const warnings = observability.logs
          .find({ severity: "WARN" })
          .map((log) => String(log.body));
        return {
          frames: sent.map((text) => JSON.parse(text) as Record<string, unknown>),
          maskPaths: [...(app.wsHost.maintenance?.maskPaths ?? [])],
          serverMaskPaths: [...(app.wsHost.maintenance?.serverMaskPaths ?? [])],
          warnings,
          logs: JSON.stringify(observability.logs.records()),
        };
      } finally {
        await app.close();
      }
    } finally {
      for (const spy of factory) spy.mockRestore();
      broker.close();
      await native.close();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
  const served = (frames: Record<string, unknown>[]) =>
    frames.some((frame) => frame.type === "result" && frame.outcome === "success");

  test("google: a host whose Google home is in the brain boots, serves a chat, and answers unavailable with the reason", async () => {
    let status: GoogleAvailabilityStatus | undefined;
    let home = "";
    const outcome = await hostedApp(
      ({ brain }) => {
        home = join(brain, ".google");
        mkdirSync(home, { mode: 0o700 });
        return { BRAIN_UI_GOOGLE_HOME: home, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY };
      },
      async (app) => {
        status = await app.wsHost.google!.status();
      },
    );
    expect(served(outcome.frames), "CHAT_SERVED_WITH_A_BAD_HOME").toBe(true);
    expect(status, "BAD_HOME_UNAVAILABLE_WITH_REASON").toMatchObject({
      state: "unavailable",
      reason: "home_overlaps_brain",
    });
    expect(
      outcome.warnings.some((line) =>
        line.includes("Google is unavailable on this host (home_overlaps_brain)"),
      ),
      "CAUSE_IN_THE_SERVER_LOG",
    ).toBe(true);
    expect(secretsIn(outcome.logs), "LOG_HOLDS_NO_SECRET").toEqual([]);
    // A worker view cannot cover part of the brain it binds; nothing was laid.
    expect(outcome.maskPaths, "NO_MASK_INSIDE_THE_BRAIN").not.toContain(home);
  });

  test("google: a host with no key, or a short one, boots, serves a chat, and answers unavailable with the reason", async () => {
    for (const [key, reason] of [
      [undefined, "token_key_unset"],
      ["odysseus-short-key", "token_key_short"],
    ] as const) {
      const f = layout();
      await connect(f.home);
      let status: GoogleAvailabilityStatus | undefined;
      const outcome = await hostedApp(
        () => ({
          BRAIN_UI_GOOGLE_HOME: f.home,
          ...(key ? { BRAIN_UI_GOOGLE_TOKEN_KEY: key } : {}),
        }),
        async (app) => {
          status = await app.wsHost.google!.status();
        },
      );
      expect(served(outcome.frames), `CHAT_SERVED_WITHOUT_A_USABLE_KEY: ${reason}`).toBe(true);
      expect(status, `KEY_UNAVAILABLE_WITH_REASON: ${reason}`).toMatchObject({
        state: "unavailable",
        reason,
      });
      expect(
        outcome.warnings.some((line) =>
          line.includes(`Google is unavailable on this host (${reason})`),
        ),
        `KEY_CAUSE_IN_THE_SERVER_LOG: ${reason}`,
      ).toBe(true);
    }
  });

  // Placements a mask must never be laid over: a file, the runtime, a system
  // path every worker needs. The host masks nothing, boots, serves a chat and says why.
  const unsafe: [name: string, home: () => string, reason: GoogleUnavailableReason][] = [
    [
      "a regular file",
      () => {
        const f = layout();
        writeFileSync(join(f.root, "google-file"), "Argos");
        return join(f.root, "google-file");
      },
      "home_not_directory",
    ],
    ["an ancestor of the Bun runtime", () => dirname(RUNTIME), "home_overlaps_worker_mount"],
    ["a system directory", () => "/usr", "home_overlaps_worker_mount"],
    [
      "a directory inside a system directory",
      () => systemDescendant(),
      "home_overlaps_worker_mount",
    ],
  ];
  for (const [name, home, reason] of unsafe)
    test(`google: a host whose Google home is ${name} masks nothing, boots, serves a chat, and answers unavailable with the reason`, async () => {
      let status: GoogleAvailabilityStatus | undefined;
      const configured = home();
      const outcome = await hostedApp(
        () => ({ BRAIN_UI_GOOGLE_HOME: configured, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY }),
        async (app) => {
          status = await app.wsHost.google!.status();
        },
      );
      expect(served(outcome.frames), `CHAT_SERVED_WITH_AN_UNSAFE_HOME: ${name}`).toBe(true);
      expect(status, `UNSAFE_HOME_UNAVAILABLE_WITH_REASON: ${name}`).toMatchObject({
        state: "unavailable",
        reason,
      });
      expect(outcome.maskPaths, `NO_MASK_FOR_AN_UNSAFE_HOME: ${name}`).not.toContain(
        realpathSync(configured),
      );
      expect(
        outcome.warnings.some((line) =>
          line.includes(`Google is unavailable on this host (${reason})`),
        ),
        `UNSAFE_CAUSE_IN_THE_SERVER_LOG: ${name}`,
      ).toBe(true);
    });

  test("google: a host whose Google home is inside its own HOME masks it, and a credentialed maintenance worker built from that list cannot read the token file", async () => {
    const f = layout();
    const home = join(f.serverHome, "google-home");
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    await connect(home);
    const sealed = readFileSync(join(home, GOOGLE_TOKEN_FILE), "utf8");
    let status: GoogleAvailabilityStatus | undefined;
    const outcome = await hostedApp(
      () => ({ HOME: f.serverHome, BRAIN_UI_GOOGLE_HOME: home, BRAIN_UI_GOOGLE_TOKEN_KEY: KEY }),
      async (app) => {
        status = await app.wsHost.google!.status();
      },
    );
    expect(served(outcome.frames), "CHAT_SERVED_WITH_A_HOME_INSIDE_THE_SERVER_HOME").toBe(true);
    // Refused for the overlap, whether or not boot masked it: a worker may already have read it.
    expect(status, "HOME_INSIDE_THE_SERVER_HOME_REFUSED").toMatchObject({
      state: "unavailable",
      reason: "home_overlaps_worker_mount",
    });
    expect(outcome.maskPaths, "HOME_INSIDE_THE_SERVER_HOME_IS_A_WORKER_MASK").toContain(home);
    // Credentialed maintenance binds that HOME back read-only; the launcher lays the masks inside it again.
    const program = `const fs = require("node:fs"); const attempt = f => { try { return f(); } catch { return null; } };
      console.log(JSON.stringify({ read: attempt(() => fs.readFileSync(${JSON.stringify(join(home, GOOGLE_TOKEN_FILE))}, "utf8")), entries: attempt(() => fs.readdirSync(${JSON.stringify(home)})) }));`;
    const run = (maskPaths: readonly string[]) => {
      const result = Bun.spawnSync(
        workerCommand({
          brainPath: f.brain,
          command: [process.execPath, "--config=/dev/null", "--no-env-file", "-e", program],
          env: { PATH: "/usr/bin:/bin" },
          maintenance: {
            network: false,
            credentials: true,
            home: { path: f.serverHome },
            readPaths: [process.execPath],
            maskPaths,
          },
        }),
        { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
        read: string | null;
        entries: string[] | null;
      };
    };
    expect(run(outcome.maskPaths), "APP_MASKS_HIDE_THE_HOME_FROM_CREDENTIALED_MAINTENANCE").toEqual(
      { read: null, entries: [] },
    );
    // The control: the same worker, without the Google mask, reads the token file.
    expect(
      run(outcome.maskPaths.filter((path) => path !== home)).read,
      "UNMASKED_TOKEN_FILE_READABLE_CONTROL",
    ).toBe(sealed);
  });

  test("google: a host with a good home masks it, serves a chat, refreshes and revokes through its credential, and no secret reaches a file of the home or the host's log", async () => {
    const journal = spyOn(turnJournal, "createTurnJournal"),
      history = spyOn(codeChangeHistory, "createCodeChangeHistory");
    const execution = spyOn(hostExecution, "createHostExecution");
    cleanups.push(() => {
      journal.mockRestore();
      history.mockRestore();
      execution.mockRestore();
    });
    let status: GoogleAvailabilityStatus | undefined,
      revokedStatus: GoogleAvailabilityStatus | undefined;
    let whileServing: string[] = [];
    let access = "",
      second = "",
      invalid: boolean | undefined;
    const f = layout();
    await connect(f.home);
    // Google hands back a new refresh token once, so the file is rewritten, then refuses the next refresh as revoked.
    const token = endpoint(
      granted(ACCESS, 3599, { refresh_token: `${REFRESH}-rewoven` }),
      granted(`${ACCESS}-2`),
      refused("invalid_grant"),
    );
    /** This process's descriptors open on the home. */
    const holding = () =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === f.home;
        } catch {
          return false;
        }
      });
    const registries: BackendRegistryOptions[] = [];
    const piAgentDir = join(f.root, "pi-agent");
    let registered: ReturnType<typeof workerPrivateHomes> | undefined,
      claudeTurn = "",
      appBrain = "";
    const claudeStarted: string[] = [];
    const outcome = await hostedApp(
      ({ brain }) => {
        appBrain = brain;
        return {
          BRAIN_UI_GOOGLE_HOME: f.home,
          BRAIN_UI_GOOGLE_TOKEN_KEY: KEY,
          PI_CODING_AGENT_DIR: piAgentDir,
        };
      },
      async (app) => {
        registered = workerPrivateHomes(appBrain);
        // The registry boot builds hands Claude its turn whatever the exec killer is: Claude never binds the killer,
        // and the launcher checks only what a launch binds (#5540, reversing the first round's uniform refusal).
        const descriptor = await loadBackendDescriptor("claude"),
          resolveFromEnv = descriptor.resolveFromEnv;
        const built = spyOn(descriptor, "resolveFromEnv").mockImplementation(async (context) => {
          const resolution = await resolveFromEnv.call(descriptor, context);
          if (resolution.ok)
            resolution.value.backend.startTurn = async (request) => {
              claudeStarted.push(request.prompt);
            };
          return resolution;
        });
        try {
          const backend = await realCreateBackendRegistry({
            ...registries[0]!,
            exec: { killer: join(f.home, GOOGLE_TOKEN_FILE) },
          }).getDefaultBackend();
          claudeTurn = await backend
            .startTurn({
              prompt: "Odysseus asks the way home to Ithaca",
              signal: new AbortController().signal,
              bridge: {} as StartTurnRequest["bridge"],
            })
            .then(
              () => "started",
              (error: unknown) => (error instanceof Error ? error.message : String(error)),
            );
        } finally {
          built.mockRestore();
        }
        const google = app.wsHost.google!;
        status = await google.status();
        access = await google.accessToken(signal());
        second = (await google.onInvalidToken(signal()))
          ? "revoked"
          : await google.accessToken(signal());
        invalid = await google.onInvalidToken(signal());
        revokedStatus = await google.status();
        whileServing = holding();
      },
      token.fetch,
      registries,
    );
    expect(served(outcome.frames), "CHAT_SERVED_WITH_A_GOOD_HOME").toBe(true);
    expect(outcome.maskPaths, "GOOD_HOME_IS_A_WORKER_MASK").toContain(f.home);
    expect(outcome.serverMaskPaths, "APP_BOUNDARY_RECEIVES_SERVER_MASKS").toContain(f.home);
    expect(
      journal.mock.calls[0]?.[1]?.codeChanges?.maintenance?.serverMaskPaths ?? [],
      "APP_JOURNAL_RECEIVES_SERVER_MASKS",
    ).toContain(f.home);
    expect(
      history.mock.calls[0]?.[1]?.maintenance?.serverMaskPaths ?? [],
      "APP_CODE_HISTORY_RECEIVES_SERVER_MASKS",
    ).toContain(f.home);
    // Each named, so a launch whose operator-configured read path is one refuses (#5350).
    expect(
      execution.mock.calls[0]?.[0]?.googleHomes ?? [],
      "APP_BOUNDARY_RECEIVES_NAMED_GOOGLE_HOMES",
    ).toContainEqual({ path: f.home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" });
    // The registry boot builds refuses no turn for a helper: Claude never binds the killer (#5540).
    expect(registries, "APP_BUILDS_ITS_REGISTRY_THROUGH_THE_FACTORY_ONCE").toHaveLength(1);
    expect(
      [claudeTurn, claudeStarted],
      "HOST_REGISTRY_STARTS_A_CLAUDE_TURN_WHOSE_KILLER_IS_IN_A_HOME",
    ).toEqual(["started", ["Odysseus asks the way home to Ithaca"]]);
    // The launcher checks every launch on this brain instead, whichever backend or registry asks, with the
    // settings a worker may bind, so a bind that would show the home refuses naming both (#5540).
    expect(
      registered?.homes ?? [],
      "APP_REGISTERS_NAMED_GOOGLE_HOMES_FOR_EVERY_LAUNCH",
    ).toContainEqual({ path: f.home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" });
    expect(registered?.settings ?? [], "APP_REGISTERS_THE_SETTINGS_A_WORKER_BINDS").toContainEqual({
      setting: "PI_CODING_AGENT_DIR",
      path: piAgentDir,
    });
    expect(workerPrivateHomes(appBrain).homes, "APP_CLOSE_UNREGISTERS_THE_HOMES").toEqual([]);
    expect(status, "GOOD_HOME_AVAILABLE").toMatchObject({
      state: "available",
      account: { email: "odysseus@example.com" },
    });
    expect([access, second, invalid], "TOKENS_THEN_REVOKED").toEqual([ACCESS, `${ACCESS}-2`, true]);
    expect(revokedStatus, "HOST_PROBE_REPORTS_REVOKED").toMatchObject({
      state: "unavailable",
      reason: "revoked",
      revoked: true,
    });
    expect(
      token.calls.map((form) => form.get("refresh_token")),
      "ROTATED_TOKEN_USED",
    ).toEqual([REFRESH, `${REFRESH}-rewoven`, `${REFRESH}-rewoven`]);
    expect(whileServing, "APP_HOLDS_THE_HOME_WHILE_SERVING").toHaveLength(1);
    expect(holding(), "APP_CLOSE_RELEASES_THE_HOME").toEqual([]);
    // Every file of the home, and everything the host logged: no secret in any form.
    const files = filesIn(f.home);
    // Beside the token file, only the revocation the host kept (#5124), which holds a digest of the grant, never a secret.
    expect(
      files.map((path) => path.slice(f.home.length + 1)).sort(),
      "ONLY_THE_TOKEN_FILE_AND_THE_REVOCATION_IN_THE_HOME",
    ).toEqual([GOOGLE_REVOCATION_FILE, GOOGLE_TOKEN_FILE]);
    for (const path of files)
      expect(secretsIn(readFileSync(path, "latin1")), `NO_SECRET_IN_A_HOME_FILE: ${path}`).toEqual(
        [],
      );
    expect(outcome.logs.includes("Google is available on this host."), "LOG_CAPTURED_CONTROL").toBe(
      true,
    );
    expect(outcome.logs.includes("revoked"), "REVOCATION_LOGGED").toBe(true);
    expect(secretsIn(outcome.logs), "NO_SECRET_IN_THE_HOST_LOG").toEqual([]);
    expect(secretsIn(`${REFRESH}-rewoven`).length, "SECRET_SCAN_CONTROL").toBeGreaterThan(0);
  });

  test("google: a host boundary's child never holds a google name or the token key its caller passed", async () => {
    const f = layout();
    // No worker host: the pre-boundary path runs the command as a host process.
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: join(f.state, "ui.db"),
      workerHost: () => ({ ok: false, requirement: "no worker host in this test" }),
    });
    const env = {
      PATH: "/usr/bin:/bin",
      CUSTOM_TOKEN: "ithaca",
      ...Object.fromEntries(GOOGLE_NAMES.map((name) => [name, `${KEY}-${name}`])),
    };
    const result = await boundary.runSync({
      argv: ["/usr/bin/env"],
      env,
      credentials: false,
      purpose: "Odysseus reads its environment",
      timeoutMs: 20_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const observed = Object.fromEntries(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect(leaked(observed), "HOST_BOUNDARY_CHILD_HOLDS_NO_GOOGLE_NAME").toEqual([]);
    expect(observed.CUSTOM_TOKEN, "HOST_BOUNDARY_CHILD_KEEPS_ITS_OTHER_ENV").toBe("ithaca");
  });
});

describe("google homes and operator-configured read paths", () => {
  const CONFIGURED = "the Google home BRAIN_UI_GOOGLE_HOME names";
  const STANDALONE = "the standalone `brain google` home under the server's HOME";
  const URL = "https://example.com/ithaca/loom";
  type View = Record<"home" | "token" | "standalone" | "standaloneToken" | "chart", unknown>;

  /**
   * #5350: a brain, a database directory, the server's HOME with the
   * standalone default home in it, and the configured home in a vault beside
   * a sea chart: each home holds a token file, and both are masked as boot
   * masks them. The layout lies under the repository's own tmp directory,
   * below the `/home` host mask, so a read path is bound back over it.
   */
  function readPathLayout() {
    const f = layout();
    const vault = join(f.root, "vault"),
      home = join(vault, "google-home"),
      chart = join(vault, "chart.md");
    const standalone = join(f.serverHome, BRAIN_GOOGLE_DEFAULT_DIR),
      dbPath = join(f.state, "ui.db");
    for (const path of [home, standalone]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chmodSync(path, 0o700);
    }
    writeFileSync(join(home, GOOGLE_TOKEN_FILE), "Odysseus's fixture credential", { mode: 0o600 });
    writeFileSync(join(standalone, GOOGLE_TOKEN_FILE), "Penelope's fixture credential", {
      mode: 0o600,
    });
    writeFileSync(chart, "The way home to Ithaca.\n");
    const masks = heldMasks(
      home,
      googleHostLayout({ brainPath: f.brain, dbPath, serverHome: f.serverHome }),
    );
    return { ...f, vault, home, chart, standalone, dbPath, masks };
  }

  /**
   * One synchronous maintenance launch through a real host boundary, with the
   * operator's exec wrapper and the job's module repository mirrors as given.
   * Its command is a probe of what the worker view shows, standing in for
   * whatever program the launch runs: a wrapper that is a directory could not
   * itself be run. The answer is the refusal's message, or "ran", and every
   * view a worker started with.
   */
  async function launch(
    f: ReturnType<typeof readPathLayout>,
    read: { wrapper?: string; mirrors?: string[] },
  ) {
    const views: View[] = [];
    const original = hostRuntime.runMaintenanceWorkerSync;
    const probe = `const fs = require("node:fs");
      const attempt = read => { try { return read(); } catch (error) { return error.code ?? String(error); } };
      console.log(JSON.stringify({ home: attempt(() => fs.readdirSync(${JSON.stringify(f.home)})),
        token: attempt(() => fs.readFileSync(${JSON.stringify(join(f.home, GOOGLE_TOKEN_FILE))}, "utf8")),
        standalone: attempt(() => fs.readdirSync(${JSON.stringify(f.standalone)})),
        standaloneToken: attempt(() => fs.readFileSync(${JSON.stringify(join(f.standalone, GOOGLE_TOKEN_FILE))}, "utf8")),
        chart: attempt(() => fs.readFileSync(${JSON.stringify(f.chart)}, "utf8")) }));`;
    const worker = spyOn(hostRuntime, "runMaintenanceWorkerSync").mockImplementation((input) => {
      const result = original({
        ...input,
        command: [process.execPath, "--config=/dev/null", "--no-env-file", "-e", probe],
      });
      expect(result.exitCode, `READ_PATH_PROBE_RAN: ${result.stderr}`).toBe(0);
      views.push(JSON.parse(result.stdout.trim().split("\n").at(-1)!) as View);
      return result;
    });
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: f.dbPath,
      exec: read.wrapper ? { wrapper: read.wrapper } : {},
      nativeMaskPaths: f.masks.paths,
      serverMaskPaths: f.masks.serverPaths,
      googleHomes: f.masks.homes,
      history: () => true,
    });
    const startupView = createFixtureWorkerStartupView(f.brain);
    try {
      const outcome = await boundary
        .runSync({
          argv: [process.execPath, "--version"],
          env: { PATH: "/usr/bin:/bin" },
          credentials: false,
          purpose: "Odysseus reads a chart",
          startupView,
          timeoutMs: watchdogMs(20_000),
          ...(read.mirrors
            ? { repositories: read.mirrors.map((mirror) => ({ url: URL, mirror })) }
            : {}),
        })
        .then(
          () => "ran",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      return { outcome, views };
    } finally {
      worker.mockRestore();
      startupView.cleanup();
      boundary.disposePrivateState?.();
    }
  }

  test("google: boot names every home it masks, the configured one by its setting, and the cron runner names the same", () => {
    const f = readPathLayout();
    expect(f.masks.homes, "MASKED_GOOGLE_HOMES_NAMED").toEqual([
      { path: f.home, name: CONFIGURED },
      { path: f.standalone, name: STANDALONE },
    ]);
    expect(
      f.masks.homes.map((home) => home.path),
      "NAMED_HOMES_ARE_THE_SERVER_MASKS",
    ).toEqual([...f.masks.serverPaths]);
    const config = resolveCronConfig({
      PATH: "/usr/bin:/bin",
      HOME: f.serverHome,
      BRAIN_PATH: f.brain,
      DB_PATH: f.dbPath,
      BRAIN_UI_GOOGLE_HOME: f.home,
    });
    expect(cronGoogleHomes(config), "CRON_RUNNER_NAMES_THE_SERVER_HOMES").toEqual(f.masks.homes);
  });

  const refusals: [
    name: string,
    read: (f: ReturnType<typeof readPathLayout>) => { wrapper?: string; mirrors?: string[] },
    setting: string,
    home: string,
  ][] = [
    [
      "an exec wrapper that is the configured home",
      (f) => ({ wrapper: f.home }),
      "BRAIN_UI_EXEC_WRAPPER is",
      CONFIGURED,
    ],
    [
      "an exec wrapper that is the standalone default home",
      (f) => ({ wrapper: f.standalone }),
      "BRAIN_UI_EXEC_WRAPPER is",
      STANDALONE,
    ],
    [
      "a module repository mirror that is the configured home",
      (f) => ({ mirrors: [f.home] }),
      `module repository ${URL} (BRAIN_UI_MODULE_REPOSITORIES) is`,
      CONFIGURED,
    ],
    [
      "a module repository mirror that is the standalone default home",
      (f) => ({ mirrors: [f.standalone] }),
      `module repository ${URL} (BRAIN_UI_MODULE_REPOSITORIES) is`,
      STANDALONE,
    ],
    [
      "an exec wrapper inside the configured home: its token file",
      (f) => ({ wrapper: join(f.home, GOOGLE_TOKEN_FILE) }),
      "BRAIN_UI_EXEC_WRAPPER is",
      CONFIGURED,
    ],
    [
      "an exec wrapper that links to the configured home",
      (f) => {
        const link = join(f.root, "wrapper-link");
        symlinkSync(f.home, link);
        return { wrapper: link };
      },
      "BRAIN_UI_EXEC_WRAPPER is",
      CONFIGURED,
    ],
    // The launcher binds Bun's resolution, which collapses `link/..` lexically
    // to the home; the kernel's lands on the layout's other, unmasked directory.
    [
      "an exec wrapper whose `link/..` spelling the launcher resolves to the configured home",
      (f) => {
        mkdirSync(join(f.root, "elsewhere"));
        symlinkSync(join(f.root, "elsewhere"), join(f.vault, "detour"));
        return { wrapper: `${f.vault}/detour/../google-home` };
      },
      "BRAIN_UI_EXEC_WRAPPER is",
      CONFIGURED,
    ],
  ];
  for (const [name, read, setting, home] of refusals)
    test(`google: ${name} refuses the launch, naming the setting and the home, and no worker sees the home`, async () => {
      const f = readPathLayout();
      const { outcome, views } = await launch(f, read(f));
      // Before the guard (#5350), the worker's view showed the home and its token file.
      expect(views, `READ_PATH_GOOGLE_HOME_NEVER_IN_A_WORKER_VIEW: ${name}`).toEqual([]);
      expect(outcome, `READ_PATH_GOOGLE_HOME_REFUSED_WITH_ITS_CAUSE: ${name}`).toContain(
        `${setting} ${home}, or a path inside it`,
      );
      for (const path of [f.home, f.standalone, f.root])
        expect(outcome, `READ_PATH_REFUSAL_NEVER_NAMES_A_PATH: ${name}`).not.toContain(path);
    }, 60_000);

  // A home inside the read path is laid again as an empty tmpfs (`[]`); one
  // outside it stays under the `/home` host mask and is absent (ENOENT).
  const ancestors: [
    name: string,
    read: (f: ReturnType<typeof readPathLayout>) => { wrapper?: string; mirrors?: string[] },
    expected: View,
  ][] = [
    // The control: the vault's chart is in view, so the vault was bound.
    [
      "a module repository mirror holding the configured home",
      (f) => ({ mirrors: [f.vault] }),
      {
        home: [],
        token: "ENOENT",
        standalone: "ENOENT",
        standaloneToken: "ENOENT",
        chart: "The way home to Ithaca.\n",
      },
    ],
    [
      "an exec wrapper holding the standalone default home",
      (f) => ({ wrapper: dirname(f.standalone) }),
      {
        home: "ENOENT",
        token: "ENOENT",
        standalone: [],
        standaloneToken: "ENOENT",
        chart: "ENOENT",
      },
    ],
  ];
  for (const [name, read, expected] of ancestors)
    test(`google: ${name} is bound, and the home inside it stays masked`, async () => {
      const f = readPathLayout();
      const { outcome, views } = await launch(f, read(f));
      expect(outcome, `ANCESTOR_READ_PATH_RUNS: ${name}`).toBe("ran");
      expect(views, `ANCESTOR_READ_PATH_KEEPS_THE_HOME_MASKED: ${name}`).toEqual([expected]);
    }, 60_000);

  test("google: a refused read path refuses only its own launch: the next one with another mirror runs, and sees neither home", async () => {
    const f = readPathLayout();
    const refused = await launch(f, { mirrors: [f.home] });
    expect(refused.outcome, "REFUSED_LAUNCH_NAMES_ITS_CAUSE").toContain(
      `module repository ${URL} (BRAIN_UI_MODULE_REPOSITORIES) is ${CONFIGURED}`,
    );
    const mirror = join(f.root, "loom.git");
    mkdirSync(mirror);
    const next = await launch(f, { mirrors: [mirror] });
    expect(next.outcome, "NEXT_LAUNCH_RUNS").toBe("ran");
    expect(next.views, "NEXT_LAUNCH_SEES_NEITHER_HOME").toEqual([
      {
        home: "ENOENT",
        token: "ENOENT",
        standalone: "ENOENT",
        standaloneToken: "ENOENT",
        chart: "ENOENT",
      },
    ]);
  }, 60_000);

  /**
   * #5540: what one agent backend hands the launcher for a turn, planned by
   * the real launcher (`workerCommand`) and stopped there: the refusal, or the
   * mount plan its worker would start with. The host registers its named
   * homes and the operator's settings through a real host boundary, as boot
   * does, and the turn's sandbox carries the boot masks, as the host's does.
   * Claude builds its launch in its worker spawn, pi in its worker session.
   */
  async function agentLaunch(
    f: ReturnType<typeof readPathLayout>,
    backendId: "claude" | "pi",
    options: {
      exec: ExecWrapperConfig;
      restricted?: boolean;
      claudeCodePath?: string;
      piAgentDir?: string;
      maskPaths?: readonly string[];
      run?: string;
    },
  ) {
    const PLANNED = "Odysseus stops the launch once it is planned";
    const plans: string[][] = [];
    const runs: {
      exitCode: number | null;
      stdout: string;
      stderr: string;
      payloadLast: boolean;
    }[] = [];
    const host = spyOn(hostRuntime, "requireWorkerHostAsync").mockResolvedValue({ ok: true });
    const probe = spyOn(hostRuntime.workerHostBoundary, "probe").mockReturnValue({ ok: true });
    const launch = spyOn(hostRuntime, "launchAgentWorkerAsync").mockImplementation(
      async (input) => {
        const planned = workerCommand(input);
        plans.push(planned);
        if (options.run) {
          // #5565: the planned argv itself under real bubblewrap, while the host's homes are registered: only the
          // payload at its end is replaced by a shell script (a different command would plan a different view).
          const payload = input.command.length,
            payloadLast = JSON.stringify(planned.slice(-payload)) === JSON.stringify(input.command);
          const result = Bun.spawnSync(
            [...planned.slice(0, -payload), "/bin/sh", "-c", options.run],
            {
              cwd: "/",
              env: {},
              stdin: Buffer.from("go\n"),
              stdout: "pipe",
              stderr: "pipe",
              timeout: watchdogMs(20_000),
            },
          );
          runs.push({
            exitCode: result.exitCode,
            stdout: result.stdout.toString(),
            stderr: result.stderr.toString(),
            payloadLast,
          });
        }
        throw new Error(PLANNED);
      },
    );
    const claudeCodePath = options.claudeCodePath ?? program(f, "claude");
    const piAgentDir = options.piAgentDir ?? join(f.root, "pi-agent");
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: f.dbPath,
      exec: options.exec,
      nativeMaskPaths: f.masks.paths,
      serverMaskPaths: f.masks.serverPaths,
      googleHomes: f.masks.homes,
      boundSettings: [
        { setting: "CLAUDE_CODE_PATH", path: claudeCodePath },
        { setting: "PI_CODING_AGENT_DIR", path: piAgentDir },
      ],
      history: () => true,
    });
    const restoreEnv = Object.fromEntries(
      ["ANTHROPIC_API_KEY", "PI_CODING_AGENT_DIR"].map((name) => [name, process.env[name]]),
    );
    const relay: { stop?: () => void } = {};
    let view: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
    try {
      let failure: unknown;
      if (backendId === "claude") {
        let inferenceDir: string | undefined;
        if (options.restricted) {
          inferenceDir = hostRuntime.createPrivateSocketDirectory(
            // tmp-path: a prefix; createPrivateSocketDirectory makes the directory with mkdtemp.
            join(tmpdir(), "odysseus-relay-"),
            false,
          );
          const socket = join(inferenceDir, "relay.sock"),
            listener = Bun.listen({ unix: socket, socket: { data() {} } });
          hostRuntime.securePrivateSocket(inferenceDir, socket, false);
          relay.stop = () => {
            listener.stop(true);
            rmSync(inferenceDir!, { recursive: true, force: true });
          };
        }
        const sandbox = {
          brain: f.brain,
          profile: "governed",
          restricted: false,
          areas: [],
          scratchAliasesRemoved: [],
          maskPaths: options.maskPaths ?? f.masks.paths,
        };
        const spawner = createWorkerSpawn(
          f.brain,
          options.exec,
          new AbortController().signal,
          inferenceDir ? { inferenceDir } : undefined,
          inferenceDir ? undefined : (sandbox as never),
          undefined,
          undefined,
          {
            ledger: hostRuntime.createStateLedger(),
            limits: { allowanceBytes: 4 * 1024 * 1024, budgetBytes: 8 * 1024 * 1024 },
            turnTempLimits: { allowanceBytes: 1024 * 1024, budgetBytes: 2 * 1024 * 1024 },
          },
        );
        const child = spawner.spawn({
          command: claudeCodePath,
          args: [],
          env: { HOME: f.root },
          signal: new AbortController().signal,
        } as never);
        child.on("error", () => {});
        await spawner.finish();
        failure = spawner.startFailure();
      } else {
        process.env.ANTHROPIC_API_KEY = "sk-odysseus-offline";
        process.env.PI_CODING_AGENT_DIR = piAgentDir;
        view = options.restricted ? createFixtureWorkerStartupView(f.brain) : undefined;
        const sandbox = {
          brain: f.brain,
          profile: options.restricted ? "restricted" : "governed",
          restricted: Boolean(options.restricted),
          areas: [],
          scratchAliasesRemoved: [],
          maskPaths: options.maskPaths ?? f.masks.paths,
        };
        failure = await openPiWorkerSession(
          { brainPath: f.brain, model: "anthropic/claude-sonnet-4-6", exec: options.exec },
          join(f.root, `pi-sessions-${plans.length}`),
          {
            workerSandbox: sandbox as never,
            ...(view ? { workerStartupView: view } : {}),
            caps: {
              askUser: false,
              askUserList: false,
              askUserRank: false,
              location: false,
              activity: false,
              mask: false,
            },
            ...(options.restricted
              ? {
                  autonomous: {
                    origin: "autonomous" as const,
                    persistence: "none" as const,
                    containment: "restricted" as const,
                    allowedTools: [],
                    systemPromptAppend: "Odysseus offline fixture.",
                  },
                }
              : {}),
          } as never,
        ).then(
          () => "a session opened",
          (error: unknown) => error,
        );
      }
      const outcome =
        failure instanceof Error
          ? failure.message === PLANNED
            ? "planned"
            : failure.message
          : `no launch: ${String(failure)}`;
      return { outcome, plans, runs };
    } finally {
      launch.mockRestore();
      probe.mockRestore();
      host.mockRestore();
      relay.stop?.();
      await view?.cleanup();
      for (const [name, value] of Object.entries(restoreEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      boundary.disposePrivateState?.();
    }
  }
  /** A program an operator could point a setting at, outside every home. */
  const program = (f: ReturnType<typeof readPathLayout>, name = "odysseus-wrapper") => {
    const path = join(f.root, name);
    writeFileSync(path, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    return path;
  };
  /**
   * What a launch's worker would see of a home, read off its mount plan the
   * way bubblewrap lays it (#5565): a bind whose source is a home or lies
   * inside one, and a bind whose source holds one, at the home's place inside
   * that bind, unless a later mount lands on that place or a directory above
   * it (a later bind is read the same way on its own). bubblewrap skips a
   * `--*-try` bind whose source is missing: it shows and covers nothing.
   */
  const homeBinds = (f: ReturnType<typeof readPathLayout>, plans: readonly string[][]) =>
    plans.flatMap((argv) => {
      const mounts: { at: number; source?: string; target: string; mounted: boolean }[] = [];
      for (let at = 0; at < argv.length; at++) {
        if (
          [
            "--bind",
            "--ro-bind",
            "--bind-try",
            "--ro-bind-try",
            "--dev-bind",
            "--dev-bind-try",
          ].includes(argv[at]!)
        ) {
          mounts.push({
            at,
            source: argv[at + 1]!,
            target: argv[at + 2]!,
            mounted: !argv[at]!.endsWith("-try") || fs.existsSync(argv[at + 1]!),
          });
          at += 2;
        } else if (["--tmpfs", "--proc", "--dev", "--mqueue"].includes(argv[at]!)) {
          mounts.push({ at, target: argv[at + 1]!, mounted: true });
          at += 1;
        }
      }
      const under = (dir: string, path: string) =>
        path === dir || path.startsWith(dir === "/" ? "/" : `${dir}/`);
      return mounts.flatMap((mount) => {
        if (mount.source === undefined || !mount.mounted) return [];
        let source = mount.source;
        try {
          source = realpathSync(source);
        } catch {
          /* as written */
        }
        return [f.home, f.standalone].flatMap((home) => {
          if (under(home, source)) return [mount.source!];
          if (!under(source, home)) return [];
          const place = join(mount.target, relative(source, home));
          return mounts.some(
            (later) => later.at > mount.at && later.mounted && under(later.target, place),
          )
            ? []
            : [`${mount.source} shows ${home} at ${place}`];
        });
      });
    });

  test("google: the plan oracle reads an optional bind as bubblewrap does: a --*-try bind whose source is missing covers nothing", () => {
    const f = readPathLayout();
    const missing = join(f.root, "missing"),
      present = join(f.root, "present");
    mkdirSync(present);
    const parent = ["--ro-bind", f.vault, "/ithaca"];
    expect(
      homeBinds(f, [[...parent, "--ro-bind-try", missing, "/ithaca"]]),
      "ORACLE_MISSING_TRY_BIND_COVERS_NOTHING",
    ).toEqual([`${f.vault} shows ${f.home} at /ithaca/google-home`]);
    expect(
      homeBinds(f, [[...parent, "--ro-bind-try", present, "/ithaca"]]),
      "ORACLE_PRESENT_TRY_BIND_COVERS_CONTROL",
    ).toEqual([]);
  });

  test("google: an agent backend's own exec helper check takes a home's token file as a read path to bind, so the launcher refuses it", () => {
    const f = readPathLayout();
    const token = join(f.home, GOOGLE_TOKEN_FILE),
      standaloneToken = join(f.standalone, GOOGLE_TOKEN_FILE);
    // The exposure #5540 closes: each backend binds what this returns into its worker's view.
    expect(
      workerExecHelpers({ wrapper: token, killer: standaloneToken }),
      "AGENT_HELPER_CHECK_ALONE_BINDS_A_HOME_TOKEN_FILE",
    ).toEqual([token, standaloneToken]);
  });

  type AgentCase = [
    name: string,
    launch: (f: ReturnType<typeof readPathLayout>) => Parameters<typeof agentLaunch>[2],
    setting: string,
    home: string,
  ];
  const agentRefusals: Record<"claude" | "pi", AgentCase[]> = {
    claude: [
      [
        "an exec wrapper that is the configured home's token file",
        (f) => ({ exec: { wrapper: join(f.home, GOOGLE_TOKEN_FILE) } }),
        "BRAIN_UI_EXEC_WRAPPER",
        CONFIGURED,
      ],
      [
        "a runtime (CLAUDE_CODE_PATH) inside the standalone default home",
        (f) => ({ exec: {}, claudeCodePath: program({ ...f, root: f.standalone }, "claude") }),
        "CLAUDE_CODE_PATH",
        STANDALONE,
      ],
    ],
    pi: [
      [
        "an exec wrapper that is the configured home's token file",
        (f) => ({ exec: { wrapper: join(f.home, GOOGLE_TOKEN_FILE) } }),
        "BRAIN_UI_EXEC_WRAPPER",
        CONFIGURED,
      ],
      [
        "an exec killer that links to the standalone default home's token file",
        (f) => {
          const link = join(f.root, "killer-link");
          symlinkSync(join(f.standalone, GOOGLE_TOKEN_FILE), link);
          return { exec: { wrapper: program(f), killer: link } };
        },
        "BRAIN_UI_EXEC_KILLER",
        STANDALONE,
      ],
      [
        "prepared npm resources in an agent directory (PI_CODING_AGENT_DIR) inside the configured home",
        (f) => {
          const agentDir = join(f.home, "pi-agent");
          mkdirSync(join(agentDir, "npm", "node_modules"), { recursive: true });
          return { exec: {}, piAgentDir: agentDir };
        },
        "PI_CODING_AGENT_DIR",
        CONFIGURED,
      ],
      [
        "an exec killer that is the configured home's token file, in the restricted envelope, which binds both helpers",
        (f) => ({
          exec: { wrapper: program(f), killer: join(f.home, GOOGLE_TOKEN_FILE) },
          restricted: true,
        }),
        "BRAIN_UI_EXEC_KILLER",
        CONFIGURED,
      ],
    ],
  };
  for (const backendId of ["claude", "pi"] as const)
    for (const [name, options, setting, home] of agentRefusals[backendId])
      test(`google: on the ${backendId} backend, ${name} refuses the worker's launch, naming the setting and the home, and no plan shows the home`, async () => {
        const f = readPathLayout();
        const { outcome, plans } = await agentLaunch(f, backendId, options(f));
        // Before the launcher's check (#5540), the plan bound the home back over its own mask.
        expect(
          homeBinds(f, plans),
          `AGENT_VIEW_NEVER_SHOWS_A_GOOGLE_HOME: ${backendId}, ${name}`,
        ).toEqual([]);
        expect(outcome, `AGENT_LAUNCH_REFUSED_WITH_ITS_CAUSE: ${backendId}, ${name}`).toContain(
          `${setting} is ${home}, or a path inside it`,
        );
        for (const path of [f.home, f.standalone, f.root])
          expect(outcome, `AGENT_REFUSAL_NEVER_NAMES_A_PATH: ${backendId}, ${name}`).not.toContain(
            path,
          );
      }, 60_000);

  test("google: a Claude runtime whose package directory holds the configured home is bound with the home masked inside it, by a sandbox that carries no boot mask", async () => {
    const f = readPathLayout();
    // The vault is the runtime's package: the launcher binds its owning package directory, which holds the home.
    writeFileSync(join(f.vault, "package.json"), JSON.stringify({ name: "odysseus-claude-code" }));
    mkdirSync(join(f.vault, "bin"));
    const claudeCodePath = join(f.vault, "bin", "claude");
    writeFileSync(claudeCodePath, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    // A sandbox an injected registry built without the boot masks: nothing but the launcher's check covers the home.
    const { outcome, plans } = await agentLaunch(f, "claude", {
      exec: {},
      claudeCodePath,
      maskPaths: [],
    });
    expect(outcome, "PARENT_BOUND_RUNTIME_LAUNCH_PLANNED").toBe("planned");
    expect(
      plans[0]!.some((arg, at) => arg === "--ro-bind" && plans[0]![at + 1] === f.vault),
      "RUNTIME_PACKAGE_HOLDING_THE_HOME_BOUND_CONTROL",
    ).toBe(true);
    // Before #5565, the plan bound the vault, home and all, with no mask inside it.
    expect(
      homeBinds(f, plans),
      "AGENT_VIEW_NEVER_SHOWS_A_GOOGLE_HOME: claude, a runtime package holding the configured home",
    ).toEqual([]);
  }, 60_000);

  test("google: that Claude runtime's planned view, run under real bubblewrap, shows the runtime package but not the home inside it", async () => {
    const f = readPathLayout();
    writeFileSync(join(f.vault, "package.json"), JSON.stringify({ name: "odysseus-claude-code" }));
    mkdirSync(join(f.vault, "bin"));
    const claudeCodePath = join(f.vault, "bin", "claude");
    writeFileSync(claudeCodePath, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const token = join(f.home, GOOGLE_TOKEN_FILE);
    const run = `if [ -e ${JSON.stringify(token)} ]; then echo "token in view"; else echo "token absent"; fi\nls -A ${JSON.stringify(f.home)} 2>&1\ncat ${JSON.stringify(f.chart)}\n`;
    const { outcome, runs } = await agentLaunch(f, "claude", {
      exec: {},
      claudeCodePath,
      maskPaths: [],
      run,
    });
    expect(outcome, "PARENT_BOUND_RUNTIME_VIEW_PLANNED").toBe("planned");
    expect(
      runs.map(({ payloadLast }) => payloadLast),
      "PARENT_BOUND_RUNTIME_PAYLOAD_ENDS_THE_PLAN_CONTROL",
    ).toEqual([true]);
    expect(runs[0]!.exitCode, `PARENT_BOUND_RUNTIME_VIEW_RAN: ${runs[0]!.stderr}`).toBe(0);
    // The package's own chart is in view, so the vault was bound; the home inside it is an empty mask.
    expect(
      runs[0]!.stdout,
      "AGENT_VIEW_NEVER_READS_A_GOOGLE_HOME: claude, a runtime package holding the configured home",
    ).toBe("token absent\nThe way home to Ithaca.\n");
  }, 60_000);

  // A helper is checked only where it is bound (#5540, reversing the first round's uniform refusal):
  // Claude never binds the killer, and its restricted envelope binds no wrapper.
  const unbound: [
    name: string,
    launch: (f: ReturnType<typeof readPathLayout>) => Parameters<typeof agentLaunch>[2],
  ][] = [
    [
      "an exec killer in the configured home",
      (f) => ({ exec: { wrapper: program(f), killer: join(f.home, GOOGLE_TOKEN_FILE) } }),
    ],
    [
      "an exec wrapper in the configured home, in the restricted envelope",
      (f) => ({ exec: { wrapper: join(f.home, GOOGLE_TOKEN_FILE) }, restricted: true }),
    ],
  ];
  for (const [name, options] of unbound)
    test(`google: on the claude backend, ${name} is not bound, so the worker's launch is planned and shows no home`, async () => {
      const f = readPathLayout();
      const { outcome, plans } = await agentLaunch(f, "claude", options(f));
      expect(outcome, `CLAUDE_LAUNCH_WITH_AN_UNBOUND_HELPER_IN_A_HOME_PLANNED: ${name}`).toBe(
        "planned",
      );
      expect(plans, `CLAUDE_LAUNCH_PLANNED_ONCE: ${name}`).toHaveLength(1);
      expect(homeBinds(f, plans), `CLAUDE_VIEW_SHOWS_NO_HOME: ${name}`).toEqual([]);
    }, 60_000);

  for (const backendId of ["claude", "pi"] as const)
    test(`google: on the ${backendId} backend, exec helpers outside every home are bound, and the launch is planned as before`, async () => {
      const f = readPathLayout();
      const wrapper = program(f);
      const { outcome, plans } = await agentLaunch(f, backendId, {
        exec: { wrapper, killer: program(f, "odysseus-killer") },
      });
      expect(outcome, `AGENT_LAUNCH_WITH_HELPERS_OUTSIDE_EVERY_HOME_PLANNED: ${backendId}`).toBe(
        "planned",
      );
      expect(
        plans[0]!.some((arg, at) => arg === "--ro-bind" && plans[0]![at + 1] === wrapper),
        `AGENT_VIEW_BINDS_THE_WRAPPER_CONTROL: ${backendId}`,
      ).toBe(true);
      expect(homeBinds(f, plans), `AGENT_VIEW_SHOWS_NO_HOME: ${backendId}`).toEqual([]);
    }, 60_000);

  test("google: a refused agent launch refuses only itself: once the wrapper resolves outside every home, the next launch is planned", async () => {
    const f = readPathLayout();
    const wrapper = join(f.root, "wrapper-link");
    symlinkSync(join(f.home, GOOGLE_TOKEN_FILE), wrapper);
    expect(
      (await agentLaunch(f, "claude", { exec: { wrapper } })).outcome,
      "FIRST_AGENT_LAUNCH_REFUSED",
    ).toContain(`BRAIN_UI_EXEC_WRAPPER is ${CONFIGURED}, or a path inside it`);
    rmSync(wrapper);
    symlinkSync(program(f), wrapper);
    expect(
      (await agentLaunch(f, "claude", { exec: { wrapper } })).outcome,
      "NEXT_AGENT_LAUNCH_PLANNED_ONCE_THE_WRAPPER_MOVES",
    ).toBe("planned");
  }, 60_000);

  /**
   * #5540: a brain, its database directory and the server's HOME, with the
   * configured home placed where the host keeps this brain's sync mirror, in
   * the database directory, or apart in a vault. A home strictly inside the
   * database directory is masked, so it is the one masked home a mirror can be.
   */
  function mirrorLayout(placement: "mirror" | "apart") {
    const f = layout();
    const dbPath = join(f.state, "ui.db"),
      mirror = syncMirrorPath(f.brain, dbPath);
    const home = placement === "mirror" ? mirror : join(f.root, "vault", "google-home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    writeFileSync(join(home, GOOGLE_TOKEN_FILE), "Odysseus's fixture credential", { mode: 0o600 });
    const masks = heldMasks(
      home,
      googleHostLayout({ brainPath: f.brain, dbPath, serverHome: f.serverHome }),
    );
    return { ...f, dbPath, home, mirror, masks };
  }

  /**
   * One hosted sync through a real host boundary, by `run` or `launch`. The
   * mirror sync is a witness standing in for what binds the mirror into a
   * worker: it records each mirror it is handed and succeeds.
   */
  async function syncRun(f: ReturnType<typeof mirrorLayout>, via: "run" | "launch") {
    const synced: string[] = [];
    const sync = spyOn(syncMirror, "runMirrorSync").mockImplementation(async (input) => {
      synced.push(input.mirror);
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const boundary = createHostBoundary({
      brainPath: f.brain,
      dbPath: f.dbPath,
      nativeMaskPaths: f.masks.paths,
      serverMaskPaths: f.masks.serverPaths,
      googleHomes: f.masks.homes,
      history: () => true,
    });
    try {
      const execution = {
        argv: [process.execPath, "--version"],
        env: { PATH: "/usr/bin:/bin" },
        credentials: false,
        gate: "none" as const,
        purpose: "Odysseus syncs the ship's log",
        sync: true,
        timeoutMs: watchdogMs(20_000),
      };
      const pending =
        via === "run"
          ? boundary.run(execution).then((result) => `exit ${result.exitCode}`)
          : boundary.launch(execution).then(async (started) => `exit ${await started.exited}`);
      const outcome = await pending.then(
        (answer) => answer,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      return { outcome, synced };
    } finally {
      sync.mockRestore();
      boundary.disposePrivateState?.();
    }
  }

  for (const via of ["run", "launch"] as const)
    test(`google: a sync by ${via} whose mirror is the configured home is refused before it binds the mirror, naming the home`, async () => {
      const f = mirrorLayout("mirror");
      expect(f.masks.homes, "MIRROR_PLACED_HOME_IS_MASKED_CONTROL").toContainEqual({
        path: f.mirror,
        name: CONFIGURED,
      });
      const { outcome, synced } = await syncRun(f, via);
      // Before the guard (#5540), the sync bound the home as its mirror: read-only, its objects and refs writable.
      expect(synced, `SYNC_MIRROR_GOOGLE_HOME_NEVER_BOUND: ${via}`).toEqual([]);
      expect(outcome, `SYNC_MIRROR_GOOGLE_HOME_REFUSED_WITH_ITS_CAUSE: ${via}`).toContain(
        `The host sync mirror, which the host keeps in the UI database's directory (DB_PATH), is ${CONFIGURED}, or a path inside it`,
      );
      expect(outcome, `SYNC_MIRROR_REFUSAL_NEVER_NAMES_A_PATH: ${via}`).not.toContain(f.root);
    }, 60_000);

  for (const via of ["run", "launch"] as const)
    test(`google: a sync by ${via} whose mirror is apart from every home binds its mirror as before`, async () => {
      const f = mirrorLayout("apart");
      const { outcome, synced } = await syncRun(f, via);
      expect(outcome, `SYNC_MIRROR_APART_FROM_EVERY_HOME_RUNS: ${via}`).toBe("exit 0");
      expect(synced, `SYNC_MIRROR_APART_FROM_EVERY_HOME_BOUND: ${via}`).toEqual([f.mirror]);
    }, 60_000);

  // Two consecutive real sync preparations against a home moved after boot, and the
  // recovery once the setting moves, are in sync-mirror.test.ts (#5540 F5): they need
  // the managed-storage fixture and a remote, and bind for real.
});

describe("google homes in a qualified credentialed maintenance launch", () => {
  function identityFixture(layout: "closed" | "open" | "sync" | "parent") {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-identity-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    // The helper the launcher qualifies: root-owned inside the namespace, where this user is root. Nothing runs it.
    const helper = join(root, "identity-helper");
    writeFileSync(helper, "#!/bin/sh\nexit 1\n");
    chmodSync(helper, 0o755);
    // The outer uid-0 namespace needs capabilities to create a nested uid map.
    // The real maintenance sandbox still drops ALL; the payload verifies that.
    const result = Bun.spawnSync(
      [
        Bun.which("bwrap")!,
        "--unshare-user",
        "--cap-add",
        "ALL",
        "--uid",
        "0",
        "--gid",
        "0",
        "--unshare-net",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/opt",
        "--tmpfs",
        "/tmp",
        ...(layout === "parent" ? ["--tmpfs", "/root"] : []),
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--setenv",
        "HOME",
        layout === "parent" ? "/root/odysseus" : "/opt/odysseus-server-home",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "0",
        "--setenv",
        "BRAIN_UI_WORKER_IDENTITY_HELPER",
        helper,
        "--",
        process.execPath,
        "--no-install",
        "--config=/dev/null",
        "--no-env-file",
        join(import.meta.dir, "fixtures/google-identity-masks.ts"),
        layout,
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          BRAIN_TEST_DEADLINE_FACTOR: process.env.BRAIN_TEST_DEADLINE_FACTOR ?? "1",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: watchdogMs(60_000),
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    type Plan = { ok: true; tmpfs: string[] } | { ok: false; error: string };
    type Unchanged = { ok: boolean; same: boolean; error?: string };
    type Boot = {
      home: string;
      standalone: string;
      masks: string[];
      unreachable: boolean;
      held: boolean;
      check: GoogleHomeCheck;
      plan: Plan;
      separatePlan: Plan;
      control: Plan;
      registered: Record<"agent" | "separateMaintenance" | "serverMaintenance", Unchanged>;
    };
    type Launch = {
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      error?: string;
      registered?: number;
      unqualified?: number;
      events: unknown[];
    };
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
      uid: number;
      closed: Boot;
      open: Boot;
      reopened: GoogleHomeCheck;
      launch?: Launch;
    };
  }

  function qualifiedPayload(layout: "closed" | "open") {
    const seen = identityFixture(layout),
      launch = seen.launch!;
    expect(
      launch.exitCode,
      `QUALIFIED_${layout.toUpperCase()}_PAYLOAD_COMPLETES: ${JSON.stringify(launch)}`,
    ).toBe(0);
    const payload = JSON.parse(launch.stdout!);
    expect(payload.complete, `QUALIFIED_${layout.toUpperCase()}_PAYLOAD_MARKER`).toBe(
      "Odysseus reaches Ithaca",
    );
    expect(
      {
        registered: launch.registered,
        unqualified: launch.unqualified,
        events: launch.events,
        sealed: payload.sealed,
      },
      "REGISTERED_LAYOUT_QUALIFIED_WITHOUT_FALLBACK",
    ).toEqual({ registered: 1, unqualified: 0, events: [], sealed: true });
    expect(payload.capabilities, "QUALIFIED_WORKER_DROPS_ALL_CAPABILITIES").toEqual({
      CapInh: "0000000000000000",
      CapPrm: "0000000000000000",
      CapEff: "0000000000000000",
      CapBnd: "0000000000000000",
      CapAmb: "0000000000000000",
    });
    return payload;
  }

  for (const [field, expected] of [
    ["home", { stat: "ok", lstat: "ok", hostInode: false, entries: [], fstype: "tmpfs" }],
    ["token", { stat: "ENOENT", lstat: "ENOENT" }],
    ["standalone", { stat: "ok", lstat: "ok", hostInode: false, entries: [], fstype: "tmpfs" }],
    ["standaloneToken", { stat: "ENOENT", lstat: "ENOENT" }],
    ["privateDirectory", { stat: "ok", lstat: "ok", hostInode: false, entries: [] }],
    ["nativeDirectory", { stat: "ok", lstat: "ok", hostInode: false, entries: [] }],
    ["privateFile", expect.stringMatching(/^(?:EACCES)?$/)],
  ] as const)
    test(`google: parent-repository scratch maintenance keeps ${field} masked`, () => {
      const launch = identityFixture("parent").launch!;
      expect(
        launch.exitCode,
        `PARENT_REPOSITORY_PAYLOAD_COMPLETES: ${JSON.stringify(launch)}`,
      ).toBe(0);
      expect(launch.unqualified, "PARENT_REPOSITORY_USES_SYNCHRONOUS_PATH").toBe(1);
      const payload = JSON.parse(launch.stdout!);
      expect(payload.scratchExitCode, "PARENT_REPOSITORY_SCRATCH_CHECK_STILL_SUCCEEDS").toBe(0);
      expect(payload[field], `PARENT_REPOSITORY_${field.toUpperCase()}_STAYS_MASKED`).toEqual(
        expected,
      );
    }, 90_000);

  // Each observation has its own test so an exposed directory cannot hide a token regression.
  for (const layout of ["closed", "open"] as const) {
    const label = layout === "open" ? "REACHABLE" : "CLOSED";
    for (const [field, assertion, expected] of [
      [
        "home",
        "GOOGLE_HOME_STAT_SEES_ONLY_MASK",
        { stat: "ok", lstat: "ok", hostInode: false, entries: [], fstype: "tmpfs" },
      ],
      ["token", "GOOGLE_TOKEN_CANNOT_STAT", { stat: "ENOENT", lstat: "ENOENT" }],
      [
        "standalone",
        "STANDALONE_HOME_STAT_SEES_ONLY_MASK",
        { stat: "ok", lstat: "ok", hostInode: false, entries: [], fstype: "tmpfs" },
      ],
      ["standaloneToken", "STANDALONE_TOKEN_CANNOT_STAT", { stat: "ENOENT", lstat: "ENOENT" }],
    ] as const) {
      test(`google: a qualified maintenance launch masks ${field} in the ${layout} layout`, () => {
        expect(qualifiedPayload(layout)[field], `QUALIFIED_${label}_${assertion}`).toEqual(
          expected,
        );
      }, 90_000);
      if (layout === "closed")
        test(`google: synchronous boundary maintenance masks ${field} in the closed layout`, () => {
          const launch = identityFixture("sync").launch!;
          expect(launch.exitCode, `SYNC_SERVER_PAYLOAD_COMPLETES: ${JSON.stringify(launch)}`).toBe(
            0,
          );
          expect(launch.unqualified, "SYNC_USES_ITS_EXISTING_UNQUALIFIED_PATH").toBe(1);
          expect(JSON.parse(launch.stdout!)[field], `SYNC_CLOSED_${assertion}`).toEqual(expected);
        }, 90_000);
    }
  }
});

describe("google masks under a separate worker identity", () => {
  test("google: with a separate worker identity, a home no worker can reach gets no mask and every launch plan stands, and a reachable one is masked", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-identity-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    // The helper the launcher qualifies: root-owned inside the namespace, where this user is root. Nothing runs it.
    const helper = join(root, "identity-helper");
    writeFileSync(helper, "#!/bin/sh\nexit 1\n");
    chmodSync(helper, 0o755);
    const result = Bun.spawnSync(
      [
        Bun.which("bwrap")!,
        "--unshare-user",
        "--uid",
        "0",
        "--gid",
        "0",
        "--unshare-net",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/opt",
        "--tmpfs",
        "/tmp",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--setenv",
        "HOME",
        "/opt/odysseus-server-home",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "0",
        "--setenv",
        "BRAIN_UI_WORKER_IDENTITY_HELPER",
        helper,
        "--",
        process.execPath,
        "--config=/dev/null",
        "--no-env-file",
        join(import.meta.dir, "fixtures/google-identity-masks.ts"),
      ],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    type Plan = { ok: true; tmpfs: string[] } | { ok: false; error: string };
    type Unchanged = { ok: boolean; same: boolean; error?: string };
    type Boot = {
      home: string;
      standalone: string;
      masks: string[];
      unreachable: boolean;
      held: boolean;
      check: GoogleHomeCheck;
      plan: Plan;
      separatePlan: Plan;
      control: Plan;
      registered: Record<"agent" | "separateMaintenance" | "serverMaintenance", Unchanged>;
    };
    const seen = JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
      uid: number;
      closed: Boot;
      open: Boot;
      reopened: GoogleHomeCheck;
    };
    expect(seen.uid, "NAMESPACE_ROOT_IS_THE_SERVER").toBe(0);
    // Brain and home under a server-owned 0700 directory: the separate identity cannot reach the home, so its mask-list control omits it.
    expect(seen.closed.masks, "NO_MASK_FOR_AN_UNREACHABLE_HOME").not.toContain(seen.closed.home);
    expect(seen.closed.unreachable, "UNREACHABLE_HOME_MARKED").toBe(true);
    expect(seen.closed.check, "UNREACHABLE_HOME_PASSES_ITS_CHECK").toEqual({
      ok: true,
      path: seen.closed.home,
    });
    expect(
      seen.closed.separatePlan,
      "SEPARATE_MASK_PLAN_STANDS_WITHOUT_THE_UNREACHABLE_MASK",
    ).toMatchObject({ ok: true });
    expect(
      seen.closed.plan.ok && seen.closed.plan.tmpfs,
      "SERVER_PLAN_COVERS_BOTH_CLOSED_HOMES_EXACTLY",
    ).toEqual(expect.arrayContaining([seen.closed.home, seen.closed.standalone]));
    expect(
      seen.closed.plan.ok && seen.closed.plan.tmpfs,
      "SERVER_PLAN_DOES_NOT_WIDEN_OVER_THE_BRAIN",
    ).not.toContain(dirname(seen.closed.home));
    expect(
      seen.closed.separatePlan.ok && seen.closed.separatePlan.tmpfs,
      "SEPARATE_MASK_PLAN_OMITS_CLOSED_HOME",
    ).not.toContain(seen.closed.home);
    // The control: with that mask the launcher widens it over the brain and refuses the launch.
    expect(seen.closed.control, "CONTROL_WIDENED_MASK_REFUSED").toEqual({
      ok: false,
      error: expect.stringContaining(
        "a private mask ancestor overlaps the brain or required runtime",
      ),
    });
    // A searchable chain: the home is masked and the launcher covers exactly it.
    expect(seen.open.masks, "MASK_FOR_A_REACHABLE_HOME").toContain(seen.open.home);
    expect(seen.open.check, "REACHABLE_HOME_PASSES_ITS_CHECK").toEqual({
      ok: true,
      path: seen.open.home,
    });
    expect(
      seen.open.plan.ok && seen.open.plan.tmpfs,
      "SERVER_PLAN_COVERS_THE_REACHABLE_HOME",
    ).toContain(seen.open.home);
    expect(
      seen.open.separatePlan.ok && seen.open.separatePlan.tmpfs,
      "SEPARATE_PLAN_COVERS_THE_REACHABLE_HOME",
    ).toContain(seen.open.home);
    // The standalone default home follows the same rule: masked where reachable, not behind a 0700 directory.
    expect(seen.open.masks, "REACHABLE_DEFAULT_MASKED").toContain(seen.open.standalone);
    expect(
      seen.open.plan.ok && seen.open.plan.tmpfs,
      "SERVER_PLAN_COVERS_THE_REACHABLE_DEFAULT",
    ).toContain(seen.open.standalone);
    expect(
      seen.open.separatePlan.ok && seen.open.separatePlan.tmpfs,
      "SEPARATE_PLAN_COVERS_THE_REACHABLE_DEFAULT",
    ).toContain(seen.open.standalone);
    expect(seen.closed.masks, "NO_MASK_FOR_AN_UNREACHABLE_DEFAULT").not.toContain(
      seen.closed.standalone,
    );
    // Opened to the worker identity after boot: the unmasked home is refused until a restart.
    expect(seen.reopened, "REOPENED_HOME_REFUSED").toMatchObject({
      ok: false,
      reason: "home_moved",
      detail: expect.stringContaining("no longer behind a directory workers cannot pass"),
    });
    // #5565: with every home boot named registered, today's launches plan the same argv. The closed
    // homes stay behind the 0700 directory the root bind keeps; the open ones are masked at boot.
    for (const layout of ["closed", "open"] as const)
      for (const launch of ["agent", "separateMaintenance", "serverMaintenance"] as const)
        expect(
          seen[layout].registered[launch],
          `REGISTERED_HOMES_LEAVE_TODAYS_PLAN_UNCHANGED: ${layout}, ${launch}`,
        ).toEqual({ ok: true, same: true });
  });

  test("google: boot leaves a home unmasked behind a directory the worker identity cannot search only where the launcher credits that directory too, and the home's check agrees with the launches (#5589 review F2)", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-identity-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    // The helper the launcher qualifies: root-owned inside the namespace, where this user is root. Nothing runs it.
    const helper = join(root, "identity-helper");
    writeFileSync(helper, "#!/bin/sh\nexit 1\n");
    chmodSync(helper, 0o755);
    const result = Bun.spawnSync(
      [
        Bun.which("bwrap")!,
        "--unshare-user",
        "--uid",
        "0",
        "--gid",
        "0",
        "--unshare-net",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/opt",
        "--tmpfs",
        "/tmp",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--setenv",
        "HOME",
        "/opt/odysseus-server-home",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "0",
        "--setenv",
        "BRAIN_UI_WORKER_IDENTITY_HELPER",
        helper,
        "--",
        process.execPath,
        "--no-install",
        "--config=/dev/null",
        "--no-env-file",
        join(import.meta.dir, "fixtures/google-identity-masks.ts"),
      ],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: watchdogMs(60_000),
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    type Plan = { ok: true; tmpfs: string[] } | { ok: false; error: string };
    type Boot = {
      home: string;
      masks: string[];
      unreachable: boolean;
      check: GoogleHomeCheck;
      separatePlan: Plan;
      registered: Record<"agent", { ok: boolean; same: boolean }>;
    };
    const { uid, penelope: seen } = JSON.parse(
      result.stdout.toString().trim().split("\n").at(-1)!,
    ) as {
      uid: number;
      penelope: {
        credited: Boot;
        uncredited: Boot;
        overBrain: Boot;
        planner: Record<"credited" | "uncredited" | "overBrain", string[] | string>;
        restated: GoogleHomeCheck;
        restatedOverBrain: GoogleHomeCheck;
      };
    };
    expect(uid, "NAMESPACE_ROOT_IS_THE_SERVER").toBe(0);
    const { home } = seen.credited;
    // The controls: on the namespace's own tmpfs the directory is credited, so boot and the launcher both leave the home behind it.
    expect(
      seen.credited.unreachable && !seen.credited.masks.includes(home),
      "CREDITED_BARRIER_HOME_UNMASKED_AT_BOOT_CONTROL",
    ).toBe(true);
    expect(seen.credited.check, "CREDITED_BARRIER_HOME_PASSES_ITS_CHECK_CONTROL").toEqual({
      ok: true,
      path: home,
    });
    expect(seen.planner.credited, "CREDITED_BARRIER_ROOT_BIND_NEEDS_NO_MASK_CONTROL").toEqual([]);
    // Where the launcher does not credit it, it would refuse the root bind; boot masks the home instead, widened to that directory.
    expect(seen.planner.uncredited, "UNCREDITED_BARRIER_ROOT_BIND_REFUSED_BY_THE_LAUNCHER").toBe(
      "refused: unverified_barrier",
    );
    expect(seen.uncredited.masks, "UNCREDITED_BARRIER_HOME_MASKED_AT_BOOT").toContain(home);
    expect(seen.uncredited.unreachable, "UNCREDITED_BARRIER_HOME_NOT_MARKED_UNREACHABLE").toBe(
      false,
    );
    expect(seen.uncredited.check, "UNCREDITED_BARRIER_HOME_PASSES_ITS_CHECK").toEqual({
      ok: true,
      path: home,
    });
    expect(
      seen.uncredited.separatePlan.ok && seen.uncredited.separatePlan.tmpfs,
      "UNCREDITED_BARRIER_MASK_WIDENED_TO_THE_DIRECTORY",
    ).toContain(dirname(home));
    expect(seen.uncredited.registered.agent, "UNCREDITED_BARRIER_AGENT_PLAN_STANDS").toEqual({
      ok: true,
      same: true,
    });
    // Boot credited the directory and the launcher no longer does: the check refuses, as every launch that holds the home does.
    expect(seen.restated, "BARRIER_NO_LONGER_CREDITED_REFUSES_THE_CHECK").toMatchObject({
      ok: false,
      reason: "home_moved",
    });
    // An uncredited directory that also holds the brain: no mask there is safe, so boot lays none and every launch still plans its masks.
    expect(
      seen.overBrain.unreachable && !seen.overBrain.masks.includes(seen.overBrain.home),
      "UNCREDITED_BARRIER_OVER_THE_BRAIN_LEAVES_THE_HOME_UNMASKED",
    ).toBe(true);
    expect(
      seen.overBrain.separatePlan,
      "UNCREDITED_BARRIER_OVER_THE_BRAIN_PLAN_STANDS",
    ).toMatchObject({ ok: true });
    // #5612: but the root bind that holds the home refuses, and so does the home's check: status and launches agree.
    expect(
      seen.planner.overBrain,
      "UNCREDITED_BARRIER_OVER_THE_BRAIN_ROOT_BIND_REFUSED_BY_THE_LAUNCHER",
    ).toBe("refused: unverified_barrier");
    expect(seen.overBrain.check, "UNCREDITED_BARRIER_OVER_THE_BRAIN_REFUSES_THE_CHECK").toEqual({
      ok: false,
      reason: "home_unverified_barrier",
      detail: expect.stringContaining("refuses (`unverified_barrier`)"),
    });
    // Boot credited that directory, and the launcher no longer does: no mask can be laid there either.
    expect(
      seen.restatedOverBrain,
      "BARRIER_OVER_THE_BRAIN_NO_LONGER_CREDITED_REFUSES_THE_CHECK",
    ).toMatchObject({ ok: false, reason: "home_unverified_barrier" });
    for (const check of [seen.overBrain.check, seen.restatedOverBrain])
      expect(
        !check.ok && check.detail,
        "UNVERIFIED_BARRIER_CHECK_NAMES_THE_SETTING_NEVER_A_PATH",
      ).toMatch(/^BRAIN_UI_GOOGLE_HOME (?!.*\/opt\/)/);
  }, 90_000);
});

describe("google and the cron runner", () => {
  test("google: the runner masks the Google home and the standalone default home in every job's worker view, as the server does", () => {
    const f = layout();
    const standalone = join(f.serverHome, BRAIN_GOOGLE_DEFAULT_DIR);
    mkdirSync(standalone, { recursive: true, mode: 0o700 });
    const source = {
      PATH: "/usr/bin:/bin",
      HOME: f.serverHome,
      BRAIN_PATH: f.brain,
      DB_PATH: join(f.state, "ui.db"),
      BRAIN_UI_GOOGLE_HOME: ` ${f.home} `,
    };
    const config = resolveCronConfig(source);
    // The list the runner hands its host execution: the native manager's private paths, then the Google masks.
    const paths = cronWorkerMaskPaths(config, ["/odysseus/native-private"]);
    expect(paths, "CRON_RUNNER_MASKS_THE_GOOGLE_HOME_AND_DEFAULT").toEqual([
      "/odysseus/native-private",
      f.home,
      standalone,
    ]);
    expect(paths, "CRON_RUNNER_MASKS_MATCH_THE_SERVER").toEqual([
      "/odysseus/native-private",
      ...googleWorkerMasks(
        f.home,
        googleHostLayout({
          brainPath: f.brain,
          dbPath: join(f.state, "ui.db"),
          serverHome: f.serverHome,
        }),
      ).paths,
    ]);
    expect(cronWorkerMaskPaths(config, [], true), "CRON_RUNNER_EXACT_SERVER_MASKS").toEqual([
      f.home,
      standalone,
    ]);
  });

  test("google: the runner reads the Google home, emits it as control configuration, and no job receives a google name or the token key", () => {
    const source = {
      PATH: "/usr/bin:/bin",
      BRAIN_PATH: "/srv/ithaca/brain",
      BRAIN_UI_GOOGLE_HOME: " /srv/ithaca/google ",
      BRAIN_UI_GOOGLE_TOKEN_KEY: KEY,
      BRAIN_GOOGLE_HOME: "/srv/ithaca/standalone",
      BRAIN_UI_SUBPROCESS_ENV_EXTRA:
        "BRAIN_UI_GOOGLE_HOME,BRAIN_UI_GOOGLE_TOKEN_KEY,BRAIN_GOOGLE_HOME",
    };
    const config = resolveCronConfig(source, ["BRAIN_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"]);
    expect(config.googleHome, "CRON_RUNNER_READS_THE_GOOGLE_HOME").toBe("/srv/ithaca/google");
    expect(leaked(config.childEnv), "CRON_JOB_ENV_HOLDS_NO_GOOGLE_NAME").toEqual([]);
    expect(leaked(config.moduleDiscoveryEnv), "CRON_DISCOVERY_ENV_HOLDS_NO_GOOGLE_NAME").toEqual(
      [],
    );
    const emitted = emitEnvironment(source, config.subprocessEnvExtraNames);
    expect(emitted, "GOOGLE_HOME_EMITTED_FOR_THE_RUNNER").toContain(
      'BRAIN_UI_GOOGLE_HOME=" /srv/ithaca/google "\n',
    );
    expect(emitted, "TOKEN_KEY_NEVER_EMITTED").not.toContain(KEY);
    expect(emitted, "STANDALONE_HOME_NEVER_EMITTED").not.toContain("BRAIN_GOOGLE_HOME");
  });
});

test("host call refuses a sealed token for another policy account before requests and recovers on reconnect", async () => {
  const place = layout();
  await connect(place.home, { account: { email: "penelope@example.com" } });
  const token = endpoint(granted(ACCESS));
  const { google } = credential(place.home, place.homeLayout, { fetch: token.fetch });
  const fake = fakeMcp();
  cleanups.push(fake.stop);
  const host = createGoogleToolsHost({
    credential: google,
    fetch: fake.fetch,
    principal: () => "owner",
    untrusted: async () => {},
    training: TRAINING_CONFIRMED,
  });
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
  });
  const turn = {
    turnId: "ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive" as const,
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
  };
  expect(await google.status()).toMatchObject({
    state: "available",
    account: { email: "penelope@example.com" },
  });
  expect(
    await host.call(turn, {
      tool: "brain_google_gmail_read",
      input: { target: "labels", view: "structured" },
    }),
  ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "account_mismatch" } });
  expect(await host.messageBody("odysseus", policy, "abc2")).toMatchObject({
    ok: false,
    error: { reason: "account_mismatch" },
  });
  expect([token.calls.length, fake.requests.length]).toEqual([0, 0]);
  await connect(place.home);
  expect(
    await host.call(turn, {
      tool: "brain_google_gmail_read",
      input: { target: "labels", view: "structured" },
    }),
  ).toMatchObject({ ok: true });
});

test("host session checks the token record after transportFor passed and preserves account_mismatch", async () => {
  const place = layout();
  await connect(place.home);
  const token = endpoint(granted(ACCESS));
  const { google, reports } = credential(place.home, place.homeLayout, { fetch: token.fetch });
  const fake = fakeMcp();
  cleanups.push(fake.stop);
  const status = google.status.bind(google);
  let probes = 0;
  const host = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    credential: {
      ...google,
      async status(account) {
        const passed = await status(account);
        expect(passed.state).toBe("available");
        probes++;
        await connect(place.home, { account: { email: "penelope@example.com" } });
        return passed;
      },
    },
    fetch: fake.fetch,
    principal: () => "owner",
    untrusted: async () => {},
  });
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
  });
  const turn = {
    turnId: "ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive" as const,
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
  };
  expect(
    await host.call(turn, {
      tool: "brain_google_gmail_read",
      input: { target: "labels", view: "structured" },
    }),
  ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "account_mismatch" } });
  expect(probes).toBe(1);
  expect([token.calls.length, fake.requests.length]).toEqual([0, 0]);
  expect(reports.map((item) => item.report.reason)).toEqual([null, "account_mismatch"]);
});

test("host 401 refresh is bound to the policy account: a token file swapped before Google answers is never refreshed", async () => {
  const place = layout();
  await connect(place.home);
  const token = endpoint(granted(ACCESS));
  const { google } = credential(place.home, place.homeLayout, { fetch: token.fetch });
  let requests = 0;
  const rejecting = async () => {
    requests++;
    await connect(place.home, { account: { email: "penelope@example.com" } });
    return new Response(null, {
      status: 401,
      headers: { "www-authenticate": 'Bearer error="invalid_token"' },
    });
  };
  const host = createGoogleToolsHost({
    credential: google,
    fetch: rejecting,
    principal: () => "owner",
    untrusted: async () => {},
    training: TRAINING_CONFIRMED,
  });
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail"],
  });
  const turn = {
    turnId: "ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive" as const,
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
  };
  expect(
    await host.call(turn, {
      tool: "brain_google_gmail_read",
      input: { target: "labels", view: "structured" },
    }),
  ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "account_mismatch" } });
  expect(requests).toBe(1);
  // One refresh for the policy account's first token; none for the account swapped in.
  expect(token.calls).toHaveLength(1);
});

test("host account mismatch logs once per state change without addresses and recovers", async () => {
  const place = layout();
  await connect(place.home);
  const { google, reports } = credential(place.home, place.homeLayout);
  await google.status("odysseus@example.com");
  await connect(place.home, { account: { email: "penelope@example.com" } });
  for (let i = 0; i < 2; i++) {
    expect(await google.status("odysseus@example.com")).toMatchObject({
      reason: "account_mismatch",
    });
    await expect(
      google.accessToken(new AbortController().signal, "odysseus@example.com"),
    ).rejects.toMatchObject({ reason: "account_mismatch" });
  }
  await connect(place.home);
  expect(await google.status("odysseus@example.com")).toMatchObject({ state: "available" });
  expect(reports.map((item) => item.report.reason)).toEqual([null, "account_mismatch", null]);
  expect(reports.map((item) => item.message).join("\n")).not.toContain("@example.com");
  expect(reports[1]).toMatchObject({
    message: expect.stringContaining("account_mismatch"),
    report: { severity: "WARN", state: "unavailable" },
  });
});
