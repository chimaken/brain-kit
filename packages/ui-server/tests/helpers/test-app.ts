import { createNativeAppFixture } from "./native-app-fixture.js";
/**
 * Per-test-suite `createApp()` wiring. App-level suites share one real app,
 * while this helper owns the ambient environment and disposable filesystem
 * state needed to boot it safely.
 */
import { mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { bundledClaudeBinary } from "./claude-binary";
import { createApp, type BrainUiApp, type CreateAppOptions } from "../../src/app";

const BASE_ENV = [
  "AUTH_MODE",
  "BRAIN_UI_PASSWORD_HASH",
  "COOKIE_SECRET",
  "ALLOWED_ORIGINS",
  "WEBAUTHN_ORIGINS",
  "TRUST_PROXY",
  "BRAIN_UI_DANGEROUSLY_DISABLE_AUTH",
  "HOST",
  "NODE_ENV",
  "DB_PATH",
  "BRAIN_PATH",
  "BRAIN_UI_PRICING_DISCOVERY",
  "PI_CODING_AGENT_DIR",
  "CLAUDE_CODE_PATH",
  "BRAIN_UI_NATIVE_BRAIN_SOCKET",
  "BRAIN_UI_NATIVE_BRAIN_LEASE_PATH",
  "BRAIN_UI_NATIVE_BRAIN_TIMEOUT_MS",
  "BRAIN_UI_NATIVE_BRAIN_DELTA_BYTES",
] as const;

let nextId = 0;

/**
 * The env each live app saved at boot, oldest first. An app's saved values
 * are what the app before it set, so tearing apps down out of boot order and
 * restoring each one's own values would put a closed app's native socket
 * back (#5005). Only the newest live app restores; an older one hands its
 * saved values to the next app up, which restores them in turn.
 */
const liveEnv: Array<Map<string, string | undefined>> = [];

/** Options used to boot an isolated app for one test suite. */
export interface TestAppOptions {
  /**
   * Environment overrides resolved by `createApp()` at boot. `DB_PATH`,
   * `BRAIN_PATH` and `PI_CODING_AGENT_DIR` are always replaced with
   * helper-owned temporary paths, and pricing discovery is always off, so a
   * suite never reaches the network or the developer's real pi config.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /** Non-config app dependencies or display options needed by the suite. */
  appOptions?: Omit<CreateAppOptions, "config" | "dbPath">;
  /** Runs against the empty brain root before the app boots: a suite that needs a fake `brain` CLI installs it here. */
  prepare?: (brainPath: string, dbPath: string) => void;
}

/** A booted app and the lifecycle helpers an app-level test suite uses. */
export interface TestApp {
  /** The real app handle returned by `createApp()`. */
  readonly app: BrainUiApp;
  /** Helper-owned disposable SQLite path. */
  readonly dbPath: string;
  /** Helper-owned disposable brain root. */
  readonly brainPath: string;
  /** Helper-owned disposable pi agent directory. */
  readonly piAgentDir: string;
  /** Issue a request against the booted app at `http://localhost`. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /**
   * Close the app, remove temporary state, and restore the pre-suite env.
   * Awaits the app's close (a scratch prune in flight is killed first)
   * before removing state. Idempotent so callers may also use it in failure
   * cleanup.
   */
  teardown(): Promise<void>;
}

/**
 * Merge base headers into a request, with per-call headers taking precedence.
 * Neither the base headers nor the request initializer is mutated.
 */
export function withHeaders(base: HeadersInit, init: RequestInit = {}): RequestInit {
  const headers = new Headers(base);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return { ...init, headers };
}

/** Run every step in order even when one throws; return the first error. */
async function settleAll(
  steps: ReadonlyArray<() => unknown>,
): Promise<{ error: unknown } | undefined> {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failure ??= { error };
    }
  }
  return failure;
}

/**
 * Boot one real app for a test suite using a disposable database and brain
 * root. Call once from `beforeAll` and call `teardown` from `afterAll`.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const id = nextId++;
  const stem = `brain-ui-test-app-${process.pid}-${id}`;
  const dbPath = join(tmpdir(), `${stem}.db`);
  const brainPath = join(tmpdir(), `${stem}-brain`);
  const piAgentDir = join(tmpdir(), `${stem}-pi`);
  const envKeys = new Set<string>([...BASE_ENV, ...Object.keys(options.env ?? {})]);
  const saved = new Map<string, string | undefined>();

  for (const key of envKeys) saved.set(key, process.env[key]);

  const restoreEnv = (): void => {
    const index = liveEnv.indexOf(saved);
    if (index === -1) return;
    liveEnv.splice(index, 1);
    const newer = liveEnv[index];
    if (newer) {
      // The newer app saved what this one set; the value from before this one is what must come back.
      for (const [key, value] of saved) newer.set(key, value);
      return;
    }
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  const removeTemporaryState = (): void => {
    for (const suffix of ["", "-shm", "-wal"]) {
      rmSync(dbPath + suffix, { force: true });
    }
    rmSync(brainPath, { recursive: true, force: true });
    rmSync(piAgentDir, { recursive: true, force: true });
    rmSync(dbPath + ".journal", { recursive: true, force: true });
  };

  mkdirSync(brainPath, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  options.prepare?.(brainPath, dbPath);
  liveEnv.push(saved);
  // Everything from here on can throw (the bundled binary lookup, the native
  // fixture, boot): every path out restores the env, or an older app's
  // teardown would hand its values to an entry nobody restores (#5005, #5015).
  let native: ReturnType<typeof createNativeAppFixture> | undefined;
  let app: BrainUiApp;
  try {
    process.env.AUTH_MODE = "none";
    process.env.HOST = "127.0.0.1";
    process.env.NODE_ENV = "test";
    delete process.env.BRAIN_UI_PASSWORD_HASH;
    delete process.env.COOKIE_SECRET;
    delete process.env.ALLOWED_ORIGINS;
    delete process.env.TRUST_PROXY;
    delete process.env.BRAIN_UI_DANGEROUSLY_DISABLE_AUTH;
    // Boot probes the binary a turn would spawn (#211): the one the lockfile installs.
    process.env.CLAUDE_CODE_PATH = bundledClaudeBinary();
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.env.DB_PATH = dbPath;
    process.env.BRAIN_PATH = brainPath;
    process.env.PI_CODING_AGENT_DIR = piAgentDir;
    process.env.BRAIN_UI_PRICING_DISCOVERY = "0";

    native = createNativeAppFixture(brainPath);
    Object.assign(process.env, native.env);
    app = await createApp(options.appOptions);
  } catch (error) {
    // The boot error is the one to report; a cleanup step that also throws
    // must not skip the steps after it, above all the env restore (#5015).
    await settleAll([() => native?.close(), removeTemporaryState, restoreEnv]);
    throw error;
  }
  const fixture = native;

  let tornDown = false;
  return {
    app,
    dbPath,
    brainPath,
    piAgentDir,
    fetch: async (path, init) => app.fetch(new Request(new URL(path, "http://localhost"), init)),
    teardown: async () => {
      if (tornDown) return;
      tornDown = true;
      // Every step runs even when an earlier one throws, so the env is
      // restored after a failed close; the first error is rethrown (#5015).
      const failure = await settleAll([
        () => app.close(),
        () => fixture.close(),
        removeTemporaryState,
        restoreEnv,
      ]);
      if (failure) throw failure.error;
    },
  };
}
