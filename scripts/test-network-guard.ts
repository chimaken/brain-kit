/**
 * Test-only subprocess and transport safeguards; never imported by a
 * published package. No test reaches the network: real fetches, sockets and
 * curl go only to loopback, and Google's Workspace MCP endpoints and its
 * OAuth token endpoint are refused by name. No test process holds its host's
 * credentials: the host-only names are dropped and the XDG bases repointed
 * before any test code loads ({@link isolateHostEnvironment}).
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isIP, Socket } from "node:net";
import { inheritWorkspaceLease } from "./workspace-lease.mjs";

/** Where a guard keeps its shared directory: `<parent>/brain-test-guard-XXXXXX`, holding a file `guard` with exactly the marker. */
const GUARD_DIR = /^brain-test-guard-[A-Za-z0-9]{6}$/;
const GUARD_MARKER =
  "brain-kit offline test guard: the directory holding this file belongs to the test process that made it\n";
/** The variable naming that directory to a guarded descendant. */
const GUARD_DIR_ENV = "BRAIN_TEST_GUARD_DIR";

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Whether `path` is a regular file holding exactly `text`. */
function holdsExactly(path: string, text: string): boolean {
  const stats = lstatOrNull(path);
  if (!stats?.isFile() || stats.size !== Buffer.byteLength(text)) return false;
  try {
    return readFileSync(path, "utf8") === text;
  } catch {
    return false;
  }
}

/**
 * Whether `dir` is a directory a guard made: a `brain-test-guard-XXXXXX`
 * directory that holds the marker, a directory and not a symlink, owned by
 * this user, mode 0700. Anyone else's directory never has that layout.
 */
function isGuardDir(dir: string | undefined): dir is string {
  if (!dir || !GUARD_DIR.test(basename(dir))) return false;
  const stats = lstatOrNull(dir);
  if (!stats?.isDirectory() || (stats.mode & 0o777) !== 0o700 || stats.uid !== process.getuid?.())
    return false;
  return holdsExactly(join(dir, "guard"), GUARD_MARKER);
}

/**
 * ui-sdk's host-only names, which no product subprocess receives
 * (`HOST_ONLY_SECRET_ENV` and `HOST_ONLY_ENV_PREFIXES`,
 * `packages/ui-sdk/src/server/subprocess-env.ts`), and which no test process
 * inherits from its host. A copy rather than an import: this file also runs
 * where only the scripts are (`tests/local-checks.test.ts` copies it into a
 * fixture). `tests/test-network-guard.test.ts` holds both equal to ui-sdk's.
 */
export const GUARD_HOST_ONLY_ENV: readonly string[] = Object.freeze([
  "APIFY_TOKEN",
  "BRAIN_APIFY_LEDGER",
  "BRAIN_UI_GITHUB_TOOLS_TOKEN",
  "BRAIN_UI_MODULE_GITHUB_TOKEN",
  "BRAIN_UI_GOOGLE_HOME",
  "BRAIN_UI_GOOGLE_TOKEN_KEY",
  "BRAIN_GOOGLE_LEDGER",
]);
export const GUARD_HOST_ONLY_ENV_PREFIXES: readonly string[] = Object.freeze([
  "BRAIN_UI_GOOGLE_",
  "BRAIN_GOOGLE_",
]);
const isHostOnlyEnv = (name: string) =>
  GUARD_HOST_ONLY_ENV.includes(name) ||
  GUARD_HOST_ONLY_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));

/**
 * The XDG base directories, and the guard's empty stand-in for each. The
 * standalone `brain google` keeps its token file under `$XDG_DATA_HOME`
 * (plan §10), so a test that inherited a desktop session's bases would
 * otherwise reach the maintainer's own.
 */
const XDG_BASES = Object.freeze({
  XDG_CONFIG_HOME: "config",
  XDG_DATA_HOME: "data",
  XDG_STATE_HOME: "state",
  XDG_CACHE_HOME: "cache",
});
type XdgBase = keyof typeof XDG_BASES;

/**
 * Keeps a test process away from its host's credentials. It drops every
 * host-only name `env` holds ({@link GUARD_HOST_ONLY_ENV}: the Google home,
 * its token key, the ledgers, every `BRAIN_UI_GOOGLE_*` and `BRAIN_GOOGLE_*`
 * name and the other host-only secrets), before any test code loads, so no
 * test holds the host's Google home or token key; a test that needs one
 * sets a synthetic value itself. It points each XDG base `env` holds at an
 * empty 0700 directory of its own, so a `brain google` a test starts finds
 * neither the host's standalone home nor a token in it; `HOME` is the
 * preload's test home.
 *
 * A test process makes the directory under `parent`; its descendants share
 * it. A `BRAIN_TEST_GUARD_DIR` that names a directory a guard made
 * ({@link isGuardDir}) is kept, and the spawn wrapper hands this process's
 * directory to every guarded Bun child, even one started with another
 * environment. Only the maker's `dispose` removes it, so a descendant killed
 * with SIGKILL, which runs no exit hook, leaves nothing behind.
 *
 * A descendant drops and repoints exactly as the maker does. Nothing in its
 * environment says what a test chose: Bun reads `.env`, `.env.local` and the
 * like, an explicit `--env-file` and one in `BUN_OPTIONS` before any preload
 * runs, expands variables in them, and `bun run` hands its script the
 * environment without running a preload at all. So the spawn wrapper writes
 * the host-only names and XDG bases a guarded Bun child is given into a file
 * of its own ({@link recordChosenEnv}) and passes only its path; the
 * child's guard applies those values over whatever it dropped or repointed,
 * and only from a file the wrapper could have written
 * ({@link readChosenEnv}). A synthetic value a test chose survives; one a
 * dotenv file supplied does not, and a forged path names nothing a guard did
 * not write.
 */
export function isolateHostEnvironment(
  env: Record<string, string | undefined>,
  parent: string,
): { dir: string; xdg: Readonly<Record<XdgBase, string>>; dispose(): void } {
  const inherited = env[GUARD_DIR_ENV];
  const descendant = isGuardDir(inherited);
  const chosen = env[CHOSEN_ENV];
  delete env[CHOSEN_ENV];
  for (const name of Object.keys(env)) if (isHostOnlyEnv(name)) delete env[name];
  let dir: string;
  let dispose = () => {};
  if (descendant) {
    dir = inherited;
  } else {
    dir = mkdtempSync(join(parent, "brain-test-guard-"));
    // 0700 whatever the umask: a descendant checks the mode before it shares it.
    chmodSync(dir, 0o700);
    for (const kind of Object.values(XDG_BASES))
      mkdirSync(join(dir, "xdg", kind), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, CHOSEN_DIR), { mode: 0o700 });
    chmodSync(join(dir, CHOSEN_DIR), 0o700);
    writeFileSync(join(dir, "guard"), GUARD_MARKER, { mode: 0o600 });
    const made = dir;
    dispose = () => rmSync(made, { recursive: true, force: true });
  }
  const xdg = Object.fromEntries(
    Object.entries(XDG_BASES).map(([name, kind]) => [name, join(dir, "xdg", kind)]),
  ) as Record<XdgBase, string>;
  for (const name of Object.keys(XDG_BASES) as XdgBase[]) if (name in env) env[name] = xdg[name];
  if (descendant) Object.assign(env, readChosenEnv(chosen, dir));
  env[GUARD_DIR_ENV] = dir;
  return { dir, xdg, dispose };
}

/** The path of the file holding what a guarded Bun child's spawner chose; the child's guard reads and removes it. */
const CHOSEN_ENV = "BRAIN_TEST_GUARD_CHOSEN_ENV";
/** Where the spawn wrapper writes those files: in the guard's own 0700 directory, and nothing else writes there. */
const CHOSEN_DIR = "chosen";
let chosenFiles = 0;

/** The names a chosen-environment file may restore: host-only names and the XDG bases. */
const restorable = (name: string) =>
  isHostOnlyEnv(name) || Object.prototype.hasOwnProperty.call(XDG_BASES, name);

/**
 * Writes the host-only names and XDG bases `env` holds into a new 0600 file
 * in the guard's directory `dir`, and returns its path; undefined
 * when there are none. The spawn wrapper calls it for every guarded Bun
 * child, with the environment that child is about to get.
 *
 * An XDG base that already names the guard's own directory needs no record:
 * the child's guard repoints it there anyway. When the file cannot be
 * written, as inside a sandbox that mounts the guard's directory read-only,
 * there is no record and the child keeps none of the values, as a Bun a
 * shell starts keeps none; the spawn itself goes ahead.
 */
export function recordChosenEnv(
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
): string | undefined {
  const guardOwn = (name: string, value: string) =>
    Object.prototype.hasOwnProperty.call(XDG_BASES, name) &&
    value === join(dir, "xdg", XDG_BASES[name as XdgBase]);
  const chosen = Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && restorable(entry[0]) && !guardOwn(entry[0], entry[1]),
    ),
  );
  if (Object.keys(chosen).length === 0) return undefined;
  const path = join(
    dir,
    CHOSEN_DIR,
    `${process.pid}-${++chosenFiles}-${randomBytes(8).toString("hex")}.json`,
  );
  try {
    writeFileSync(path, JSON.stringify(chosen), { mode: 0o600, flag: "wx" });
  } catch {
    return undefined;
  }
  return path;
}

/**
 * The values a chosen-environment file holds, or none: only from a regular
 * 0600 file owned by this user, directly in the 0700 records directory of
 * the guard's directory `dir` (a symbolic link, a FIFO or a path through
 * `..` names none), and only for the names {@link recordChosenEnv} writes.
 */
export function readChosenEnv(path: string | undefined, dir: string): Record<string, string> {
  const records = join(dir, CHOSEN_DIR);
  if (!path || dirname(path) !== records) return {};
  const own = (stats: ReturnType<typeof lstatOrNull>, mode: number) =>
    stats !== null && stats.uid === process.getuid?.() && (stats.mode & 0o777) === mode;
  const folder = lstatOrNull(records),
    file = lstatOrNull(path);
  if (!folder?.isDirectory() || !own(folder, 0o700) || !file?.isFile() || !own(file, 0o600))
    return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && restorable(entry[0]),
    ),
  );
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const socketLoopback = (host: string) =>
  host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
let installed: { assertNoEscapes(): void; disposeGuardDir(): void } | undefined;

/** Test-owned repositories must not acquire detached writers behind a fixture. */
function testGitEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > 2_147_483_645) {
    throw new Error("Test Git environment requires a valid GIT_CONFIG_COUNT");
  }
  // Repeated preload/child propagation must not grow the inherited config.
  if (
    count >= 2 &&
    env[`GIT_CONFIG_KEY_${count - 2}`] === "maintenance.auto" &&
    env[`GIT_CONFIG_VALUE_${count - 2}`] === "false" &&
    env[`GIT_CONFIG_KEY_${count - 1}`] === "gc.auto" &&
    env[`GIT_CONFIG_VALUE_${count - 1}`] === "0"
  )
    return { ...env };
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "maintenance.auto",
    [`GIT_CONFIG_VALUE_${count}`]: "false",
    [`GIT_CONFIG_KEY_${count + 1}`]: "gc.auto",
    [`GIT_CONFIG_VALUE_${count + 1}`]: "0",
  };
}

/**
 * The environment of every child the spawn wrapper starts and of every Bun
 * Shell command: `--no-env-file` is added to BUN_OPTIONS, which every Bun
 * reads, so a Bun the child starts reads no `.env` from its working
 * directory (#4489). That covers a Bun a shell starts, and one that `bun run`,
 * `bun x` or a package script run by name starts, which run no preload. An explicit `--env-file` still loads; a guarded
 * descendant sanitizes what it holds either way ({@link isolateHostEnvironment}).
 *
 * Only `--no-env-file` is added, not the child preload. The preload drops
 * every host-only name and takes back only what a record names, and the
 * wrapper writes a record only for a Bun it starts itself; a Bun a shell
 * starts would find none, so a test's chosen values would be lost.
 * BUN_OPTIONS also reaches `bun install` and `bun build`, which a guard
 * preload must not change. Network access by such a child is outside this
 * guard (#3672).
 *
 * The code under test that refuses a runtime override in BUN_OPTIONS takes
 * a value of only `--no-env-file` as none: `attemptCiBuild`
 * (`scripts/ci-build-operation.ts`) and the native diagram export's boundary
 * (`assertNativeExportOverrides`,
 * `packages/module-diagrams/tests/fixtures/export-native-boundary.ts`). The
 * test process's own environment is left alone.
 *
 * It is appended to any other value, even one that seems to hold it: the
 * text may be a quoted value or the argument of another option, and Bun
 * takes the flag twice without complaint.
 */
export function testBunOptions(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const options = env.BUN_OPTIONS?.trim() ?? "";
  if (options === "--no-env-file") return { ...env };
  return { ...env, BUN_OPTIONS: options ? `${options} --no-env-file` : "--no-env-file" };
}

/** Set while the guard is installed, so maintainer-only scripts can refuse to run under it. */
export const NETWORK_GUARD_INSTALLED = Symbol.for("brain-kit.test-network-guard.installed");

export function installNetworkGuard(): { assertNoEscapes(): void; disposeGuardDir(): void } {
  if (installed) return installed;
  (globalThis as Record<symbol, unknown>)[NETWORK_GUARD_INSTALLED] = true;
  Object.assign(process.env, testGitEnvironment(process.env));
  // A launcher-owned resource root outlives this process and is removed with the run.
  const guardDir = isolateHostEnvironment(
    process.env,
    process.env.BRAIN_TEST_RESOURCE_ROOT ?? tmpdir(),
  );
  const escapes: string[] = [];
  let reported = 0;
  const message = () => `Offline test guard: attempted real network access\n${escapes.join("\n")}`;
  function refuse(detail: string): never {
    escapes.push(detail);
    throw new Error(message());
  }
  function permitted(url: URL): void {
    if (/mcp\.googleapis\.com$/i.test(url.hostname)) refuse("fetch Google Workspace MCP endpoint");
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token")
      refuse("fetch Google OAuth token endpoint");
    if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK.has(url.hostname)) {
      refuse(`fetch ${url.href}`);
    }
  }

  // Bun's net.connect/createConnection and tls.connect (including saved
  // factory references) all dispatch through this shared Socket method.
  const nativeSocketConnect = Socket.prototype.connect;
  Object.defineProperty(Socket.prototype, "connect", {
    ...Object.getOwnPropertyDescriptor(Socket.prototype, "connect"),
    value: function offlineSocketConnect(this: Socket, ...args: unknown[]) {
      // Bun factories pass an already-normalized [options, callback] array;
      // direct Socket/TLSSocket callers use the public overloads instead.
      const values = Array.isArray(args[0]) ? args[0] : args;
      const first = values[0];
      const options = (
        typeof first === "object" && first !== null
          ? first
          : typeof first === "string" && Number.isNaN(Number(first))
            ? { path: first }
            : { port: first, host: typeof values[1] === "string" ? values[1] : "localhost" }
      ) as {
        host?: string;
        port?: unknown;
        path?: string;
        socket?: unknown;
        fd?: number;
      };
      // Unix paths and adoption/TLS upgrades of an existing socket open no
      // new TCP destination. SNI on an adopted socket is not its address.
      if (!options.path && !options.socket && options.fd == null) {
        const host = options.host ?? "localhost";
        if (!socketLoopback(host)) refuse(`socket.connect ${host}:${options.port}`);
      }
      return Reflect.apply(nativeSocketConnect, this, args);
    },
  });
  const nativeBunConnect = Bun.connect;
  Object.defineProperty(Bun, "connect", {
    ...Object.getOwnPropertyDescriptor(Bun, "connect"),
    value: async function offlineBunConnect(
      options: Bun.TCPSocketConnectOptions<unknown> | Bun.UnixSocketOptions<unknown>,
    ) {
      if ("hostname" in options && !socketLoopback(options.hostname)) {
        refuse(`Bun.connect ${options.hostname}:${options.port}`);
      }
      return "hostname" in options ? nativeBunConnect(options) : nativeBunConnect(options);
    },
  });

  const nativeFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async function offlineFetch(
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) {
    let request = new Request(input, init);
    permitted(new URL(request.url));
    // A loopback destination routed through an external proxy is not local.
    if ((init as (RequestInit & { proxy?: unknown }) | undefined)?.proxy)
      refuse(`fetch proxy for ${request.url}`);
    const mode = request.redirect;
    // A Unix socket never leaves the host; `new Request` drops Bun's `unix`
    // option, so every hop passes it on or a socket request becomes TCP.
    const unix = (init as (RequestInit & { unix?: string }) | undefined)?.unix;
    for (let hop = 0; ; hop++) {
      const replay = request.clone();
      let replayBody = replay.body;
      try {
        const response = await nativeFetch(request, {
          redirect: "manual",
          ...(unix ? { unix } : {}),
        } as RequestInit);
        const location = REDIRECTS.has(response.status) ? response.headers.get("location") : null;
        if (mode === "manual" || location === null) {
          if (hop) Object.defineProperty(response, "redirected", { value: true });
          return response;
        }
        await response.body?.cancel();
        if (mode === "error") throw new TypeError("Fetch redirect mode is error");
        if (hop === 20) throw new TypeError("Fetch redirected more than 20 times");
        const next = new URL(location, request.url);
        permitted(next);
        const headers = new Headers(request.headers);
        if (next.origin !== new URL(request.url).origin) {
          for (const name of ["authorization", "cookie", "proxy-authorization"])
            headers.delete(name);
        }
        const rewrite =
          (response.status === 303 && request.method !== "HEAD") ||
          ([301, 302].includes(response.status) && request.method === "POST");
        if (rewrite) {
          for (const name of [
            "content-type",
            "content-length",
            "content-encoding",
            "content-language",
            "content-location",
          ])
            headers.delete(name);
        }
        request = new Request(next, {
          method: rewrite ? "GET" : replay.method,
          headers,
          body: rewrite ? undefined : replay.body,
          signal: replay.signal,
          credentials: replay.credentials,
          redirect: mode,
        });
        // The next request now owns the replay stream. A rewrite has no body.
        if (!rewrite) replayBody = null;
      } finally {
        // Cancelling one tee branch can wait for its unread sibling. Initiate
        // disposal without awaiting it or replacing the transport error.
        void replayBody?.cancel().catch(() => {});
      }
    }
  }, nativeFetch);

  const childPreload = join(import.meta.dir, "test-network-child-preload.ts");
  for (const key of ["spawn", "spawnSync"] as const) {
    const native = Bun[key];
    Bun[key] = ((...args: unknown[]) => {
      const first = args[0] as string[] | { cmd: string[] };
      const cmd = Array.isArray(first) ? first : first.cmd;
      const executable = String(cmd[0]);
      if (basename(executable) === "curl") refuse(`${key} ${cmd.join(" ")}`);
      const guardedBun = basename(executable) === "bun" || executable === process.execPath;
      if (guardedBun) {
        // Bun treats `bun --preload FILE test` as a package script. Keep the
        // builtin/subcommand first so child tests remain child tests. Nor
        // does the child read a `.env` file from its working directory, so a
        // name the guard leaves alone (HOME, a D-Bus address) comes only from
        // its spawner. Nothing relies on that: an explicit `--env-file` or one
        // in BUN_OPTIONS still loads, and the child's guard sanitizes what it
        // holds either way.
        const index = ["test", "run"].includes(cmd[1] ?? "") ? 2 : 1;
        const guarded = [
          ...cmd.slice(0, index),
          "--no-env-file",
          "--preload",
          childPreload,
          ...cmd.slice(index),
        ];
        args[0] = Array.isArray(first) ? guarded : { ...first, cmd: guarded };
      }
      // Resource ownership follows children even when a test replaces env or
      // cwd. Existing extra stdio channels keep their original descriptor ids.
      const defaultStderr = key === "spawnSync" ? "pipe" : "inherit";
      // The trusted worker bootstrap refuses inherited authority. Keep the
      // actual output owner in its ancestor, never pass its writable lock fd
      // into a pipe-only boundary. This is test coordination, not a worker flag.
      const pipeOnly = /\/host-runtime\/(src|dist)\/server\/worker-entry\.(ts|js)$/.test(
        cmd[1] ?? "",
      );
      const options = (Array.isArray(first) ? (args[1] ?? {}) : args[0]) as {
        env?: Record<string, string | undefined>;
      };
      // Fixture helpers often replace env completely, including provider-history
      // probes. Carry test Git policy through those children as well as shells.
      // Every child carries `--no-env-file` to the Bun it starts.
      const childEnv = testBunOptions(testGitEnvironment(options.env ?? process.env));
      // A guarded Bun child keeps this process's guard directory rather than
      // make one. Its guard drops every host-only name and repoints every XDG
      // base, then takes back what this spawn gave it from the file recorded here.
      if (guardedBun) {
        childEnv[GUARD_DIR_ENV] = guardDir.dir;
        const chosen = recordChosenEnv(childEnv, guardDir.dir);
        if (chosen) childEnv[CHOSEN_ENV] = chosen;
        else delete childEnv[CHOSEN_ENV];
      }
      const inherited = inheritWorkspaceLease(
        { ...options, env: childEnv },
        defaultStderr,
        pipeOnly,
      );
      if (Array.isArray(first)) args[1] = inherited;
      else args[0] = inherited;
      const result = Reflect.apply(native, Bun, args);
      return result;
    }) as typeof Bun.spawn & typeof Bun.spawnSync;
  }

  // Bun Shell does not go through Bun.spawn. Every command gets the test
  // environment's BUN_OPTIONS, and again whenever `.env()` replaces its
  // environment: on one command, or as `Bun.$`'s defaults, which hand back
  // the guarded `Bun.$` so a chain through them stays guarded.
  type Shell = ReturnType<typeof Bun.$>;
  type Env = Record<string, string | undefined>;
  const nativeShell = Bun.$;
  const defaults: { env?: Env } = {};
  const guardedShell: typeof Bun.$ = new Proxy(nativeShell, {
    apply(target, self, args: unknown[]) {
      const shell = Reflect.apply(target, self, args) as Shell;
      // A Bun the command starts reads no `.env`, whichever environment it is given (#4489).
      Reflect.apply(shell.env as (value: unknown) => Shell, shell, [
        testBunOptions(defaults.env ?? process.env),
      ]);
      const native = shell.env as (value: unknown) => Shell;
      Object.defineProperty(shell, "env", {
        configurable: true,
        writable: true,
        value(this: Shell, value: unknown) {
          return Reflect.apply(native, this, [
            testBunOptions((value as Env | undefined) ?? process.env),
          ]);
        },
      });
      return shell;
    },
    get(target, key, receiver) {
      if (key === "env" || key === "cwd" || key === "nothrow" || key === "throws") {
        return (...args: unknown[]) => {
          // A copy, as Bun keeps one: a later change to the caller's object reaches no command.
          if (key === "env") defaults.env = args[0] ? { ...(args[0] as Env) } : undefined;
          Reflect.apply(target[key] as (...rest: unknown[]) => unknown, target, args);
          return guardedShell;
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  Object.defineProperty(Bun, "$", {
    ...Object.getOwnPropertyDescriptor(Bun, "$"),
    value: guardedShell,
  });

  installed = {
    assertNoEscapes() {
      if (escapes.length > reported) {
        reported = escapes.length;
        throw new Error(message());
      }
    },
    disposeGuardDir: guardDir.dispose,
  };
  // Ordinary Bun children have no test hooks. A caught error, including one
  // followed by process.exit(0), must still make that process unsuccessful.
  process.on("exit", () => {
    guardDir.dispose();
    if (escapes.length) {
      console.error(message());
      process.exit(1);
    }
  });
  return installed;
}
