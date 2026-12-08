import { describe, test, expect, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env";
import {
  resolveAuthMode,
  assertAuthConfig,
  authGuard,
  authRoutes,
  createLoginRateLimiter,
  isWsAuthorized,
  resetVerificationReservations,
  sanitizeLoginLabel,
  type AuthMode,
  type AuthRuntime,
} from "../src/middleware/auth";
import { resolveServerConfig } from "../src/config/env";
import {
  createRecordingObservability,
  type RecordingObservability,
} from "../src/observability/index";
import { createUiDb } from "../src/db/client";
import { clientIp } from "../src/middleware/tailscale";
import { createPrincipal, resolvePrincipal } from "../src/db/principals";

const PASSWORD = "correct horse battery staple";
let HASH = "";
const DB = createUiDb(":memory:");
const SECRET = "test-cookie-secret-0123456789abcdef";

/**
 * Configuration is injected, not ambient: build an AuthRuntime from an
 * explicit env record through the real resolver, so these tests exercise the
 * same resolution path production uses — with zero process.env mutation.
 */
function auth(env: Record<string, string | undefined> = {}): AuthRuntime {
  const config = resolveServerConfig(env);
  return { ...config.auth, host: config.host };
}

beforeAll(async () => {
  HASH = await Bun.password.hash(PASSWORD);
});

afterAll(() => DB.close());

beforeEach(() => {
  DB.exec("DELETE FROM principals");
});

const CAN_BIND_LOOPBACK = (() => {
  try {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok"),
    });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
})();

describe("resolveAuthMode", () => {
  test("honors an explicit AUTH_MODE", () => {
    for (const mode of ["password", "tailscale", "proxy", "none"] as AuthMode[]) {
      expect(resolveAuthMode(auth({ AUTH_MODE: mode }))).toBe(mode);
    }
  });

  test("defaults to password when a hash is present", () => {
    expect(resolveAuthMode(auth({ BRAIN_UI_PASSWORD_HASH: HASH }))).toBe("password");
  });

  test("defaults to tailscale with no hash", () => {
    expect(resolveAuthMode(auth())).toBe("tailscale");
  });

  test("an unknown AUTH_MODE falls back to auto-detection", () => {
    expect(resolveAuthMode(auth({ AUTH_MODE: "carrier-pigeon" }))).toBe("tailscale");
    expect(
      resolveAuthMode(auth({ AUTH_MODE: "carrier-pigeon", BRAIN_UI_PASSWORD_HASH: HASH })),
    ).toBe("password");
  });
});

describe("assertAuthConfig", () => {
  test("password mode requires hash + cookie secret", () => {
    expect(() => assertAuthConfig("password", auth())).toThrow(/BRAIN_UI_PASSWORD_HASH/);
    expect(() => assertAuthConfig("password", auth({ BRAIN_UI_PASSWORD_HASH: HASH }))).toThrow(
      /COOKIE_SECRET/,
    );
    expect(() =>
      assertAuthConfig("password", auth({ BRAIN_UI_PASSWORD_HASH: HASH, COOKIE_SECRET: SECRET })),
    ).not.toThrow();
  });

  test("none refuses a non-loopback host regardless of NODE_ENV", () => {
    for (const nodeEnv of ["production", "development", undefined]) {
      expect(() => assertAuthConfig("none", auth({ NODE_ENV: nodeEnv, HOST: "0.0.0.0" }))).toThrow(
        /refuses to start/,
      );
    }
  });

  test("none refuses when HOST is unset (fail closed)", () => {
    expect(() => assertAuthConfig("none", auth())).toThrow(/refuses to start/);
  });

  test("none is allowed on a loopback host", () => {
    expect(() =>
      assertAuthConfig("none", auth({ NODE_ENV: "production", HOST: "127.0.0.1" })),
    ).not.toThrow();
  });

  test("none on a non-loopback host requires the explicit escape hatch", () => {
    expect(() =>
      assertAuthConfig("none", auth({ HOST: "0.0.0.0", BRAIN_UI_DANGEROUSLY_DISABLE_AUTH: "1" })),
    ).not.toThrow();
  });

  test("proxy mode refuses to boot without TRUST_PROXY", () => {
    expect(() => assertAuthConfig("proxy", auth())).toThrow(/TRUST_PROXY/);
    expect(() => assertAuthConfig("proxy", auth({ TRUST_PROXY: "1" }))).not.toThrow();
  });
});

function passwordAuth(): AuthRuntime {
  return auth({
    BRAIN_UI_PASSWORD_HASH: HASH,
    COOKIE_SECRET: SECRET,
    // Read x-forwarded-for so each test can use a distinct rate-limit bucket.
    TRUST_PROXY: "1",
  });
}

function passwordApp() {
  const runtime = passwordAuth();
  const app = new Hono<AppEnv>();
  app.route(
    "/api",
    authRoutes("password", runtime, { db: DB, revoker: { revokePrincipals() {} } }),
  );
  app.use("/api/*", authGuard("password", runtime, DB));
  app.get("/api/secret", (c) => c.json({ ok: true, principal: c.get("principal") }));
  // Un-guarded probe so isWsAuthorized can be tested with a real Hono context.
  app.get("/wscheck", async (c) =>
    c.json({ principal: await isWsAuthorized(c, "password", runtime, DB) }),
  );
  return app;
}

describe("password login + guard", () => {
  test("guard blocks an unauthenticated request with 401", async () => {
    const app = passwordApp();
    const res = await app.request("/api/secret");
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.authRequired).toBe(true);
  });

  test("wrong password is rejected", async () => {
    const app = passwordApp();
    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.1" },
      body: JSON.stringify({ password: "nope" }),
    });
    expect(res.status).toBe(401);
  });

  test("correct password sets a cookie that unlocks the guard", async () => {
    const app = passwordApp();
    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Test Browser/1.0",
        "x-forwarded-for": "10.0.0.2",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie");
    expect(setCookie).toContain("brain_ui_session=");
    expect(setCookie?.toLowerCase()).toContain("httponly");

    const cookie = setCookie!.split(";")[0];
    const ok = await app.request("/api/secret", { headers: { cookie } });
    expect(ok.status).toBe(200);
    const guarded = await ok.json();
    expect(guarded.principal.kind).toBe("owner");
    expect(guarded.principal.authMethod).toBe("password");
    expect(guarded.principal.credentialId).toBeNull();
    expect(guarded.principal.label).toBe("Test Browser/1.0");
    expect(DB.query("SELECT kind, auth_method, credential_id FROM principals").all()).toEqual([
      { kind: "owner", auth_method: "password", credential_id: null },
    ]);

    // The same cookie authorizes a WebSocket upgrade.
    const wsRes = await app.request("/wscheck", { headers: { cookie } });
    expect((await wsRes.json()).principal.id).toBe(guarded.principal.id);
  });

  test("login labels bound and sanitize the User-Agent with a non-empty fallback", async () => {
    const app = passwordApp();
    const cases = [
      { userAgent: "x".repeat(300), expected: "x".repeat(64) },
      { userAgent: undefined, expected: "Unknown device" },
    ];

    // Fetch rejects control-bearing header values before middleware sees them,
    // so exercise the pure boundary with the same client-controlled string.
    expect(sanitizeLoginLabel("Browser\u0000\tTest\u007f")).toBe("BrowserTest");
    expect(sanitizeLoginLabel("\u0000\t\u007f")).toBe("Unknown device");
    // A string with nothing alphanumeric is a useless device hint, so it takes
    // the fallback rather than being shown as-is: a real probe with
    // `User-Agent: (((` was otherwise labelled "(((".
    expect(sanitizeLoginLabel("(((")).toBe("Unknown device");
    expect(sanitizeLoginLabel("-- //")).toBe("Unknown device");
    expect(sanitizeLoginLabel("Safari 18")).toBe("Safari 18");
    expect(sanitizeLoginLabel(42)).toBe("Unknown device");

    for (const [index, { userAgent, expected }] of cases.entries()) {
      const requestHeaders: Record<string, string> = {
        "content-type": "application/json",
        "x-forwarded-for": `10.0.1.${index + 1}`,
      };
      if (userAgent !== undefined) requestHeaders["user-agent"] = userAgent;

      const response = await app.request("/api/auth/login", {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect(response.status).toBe(200);
      expect(
        DB.prepare("SELECT label FROM principals ORDER BY created_at DESC LIMIT 1").get(),
      ).toEqual({ label: expected });
      DB.exec("DELETE FROM principals");
    }
  });

  test("repeated successful logins prune terminal principal rows", async () => {
    const app = passwordApp();
    const retainedPast = Date.now() - 30 * 24 * 60 * 60 * 1_000 - 1;

    for (let index = 0; index < 5; index++) {
      const response = await app.request("/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `10.0.2.${index + 1}`,
        },
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect(response.status).toBe(200);
      if (index < 4) {
        DB.prepare("UPDATE principals SET revoked_at = ? WHERE revoked_at IS NULL").run(
          retainedPast,
        );
      }
    }

    expect(DB.query("SELECT COUNT(*) AS count FROM principals").get()).toEqual({
      count: 1,
    });
  });

  test("the live-principal cap returns 503 without creating a session", async () => {
    for (let index = 0; index < 100; index++) {
      createPrincipal(DB, {
        authMethod: "password",
        label: `Existing device ${index}`,
        ttlSeconds: 3_600,
      });
    }

    const response = await appLogin(passwordApp(), "10.0.3.1");
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.json()).toEqual({
      error: "Session capacity reached. Sign out another device and try again.",
    });
    expect(DB.query("SELECT COUNT(*) AS count FROM principals").get()).toEqual({
      count: 100,
    });
  });

  test("login is rate limited per client IP", async () => {
    const app = passwordApp();
    const attempt = () =>
      app.request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.9.9.9" },
        body: JSON.stringify({ password: "wrong" }),
      });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await attempt()).status);
    // 5 allowed (401), then the bucket empties (429).
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
  });

  test("bounds concurrent password verification per client IP", async () => {
    const runtime = passwordAuth();
    const app = new Hono();
    let entered = 0;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let twoEntered!: () => void;
    const enteredTwo = new Promise<void>((resolve) => {
      twoEntered = resolve;
    });

    app.route(
      "/api",
      authRoutes("password", runtime, {
        db: DB,
        revoker: { revokePrincipals() {} },
        verifyPassword: async () => {
          entered++;
          active++;
          maxActive = Math.max(maxActive, active);
          if (entered === 2) twoEntered();
          await gate;
          active--;
          return false;
        },
      }),
    );

    const requests = Array.from({ length: 6 }, () => login(app, "wrong", "10.9.9.10"));
    await Promise.race([
      enteredTwo,
      Bun.sleep(250).then(() => {
        throw new Error("two requests did not enter the injected verifier");
      }),
    ]);
    expect(entered).toBe(2);
    expect(maxActive).toBe(2);

    release();
    const statuses = await Promise.all(requests.map(async (request) => (await request).status));
    expect(statuses.filter((status) => status === 401)).toHaveLength(2);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
  });
});

async function appLogin(app: Hono<AppEnv>, ip: string): Promise<Response> {
  return app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ password: PASSWORD }),
  });
}

describe("login limiter storage", () => {
  beforeEach(() => resetVerificationReservations());

  test("a client-derived key cannot overwrite the global password bucket", async () => {
    const runtime = passwordAuth();
    const app = new Hono();
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    let markDelayedEntered!: () => void;
    const delayedEntered = new Promise<void>((resolve) => {
      markDelayedEntered = resolve;
    });

    app.route(
      "/api",
      authRoutes("password", runtime, {
        db: DB,
        revoker: { revokePrincipals() {} },
        verifyPassword: async (password) => {
          if (password === "delayed") {
            markDelayedEntered();
            await delayedGate;
          }
          return password === PASSWORD;
        },
      }),
    );

    // `global` used to produce the same `pw:global` key as the process-wide
    // bucket. Hold this failure in verification while other source keys fill
    // the global budget, reproducing the ordering that could clamp it back to 5.
    const collidingFailure = login(app, "delayed", "global");
    await delayedEntered;

    try {
      for (let index = 0; index < 100; index++) {
        expect((await login(app, "wrong", `other-${index}`)).status).toBe(401);
      }
      expect((await login(app, PASSWORD, "blocked-before-release")).status).toBe(429);

      releaseDelayed();
      expect((await collidingFailure).status).toBe(401);

      // Finishing the colliding request must not reduce the saturated global
      // counter and reopen verification for a fresh source key.
      expect((await login(app, PASSWORD, "blocked-after-release")).status).toBe(429);
    } finally {
      releaseDelayed();
      await collidingFailure;
    }
  });

  test("evicts old buckets when the size cap is reached", () => {
    const { consumeLoginToken } = createLoginRateLimiter();
    expect(consumeLoginToken("bounded:sentinel", 1)).toBe(true);
    expect(consumeLoginToken("bounded:sentinel", 1)).toBe(false);

    for (let index = 0; index < 1_024; index++) {
      expect(consumeLoginToken(`bounded:${index}`, 1)).toBe(true);
    }

    // The sentinel was the oldest entry, so a capped map admits it afresh.
    expect(consumeLoginToken("bounded:sentinel", 1)).toBe(true);
  });
});

describe("isWsAuthorized", () => {
  test("none mode always authorizes", async () => {
    const ctx = { req: { header: () => undefined } };
    const principal = await isWsAuthorized(ctx as never, "none", auth(), DB);
    expect(principal?.kind).toBe("ambient");
    expect(principal?.label).toBe("No authentication");
  });

  test("password mode rejects without a cookie", async () => {
    const ctx = { req: { header: () => undefined } };
    expect(
      await isWsAuthorized(ctx as never, "password", auth({ COOKIE_SECRET: SECRET }), DB),
    ).toBeNull();
  });

  test("proxy mode authorizes when the trusted header is present", async () => {
    const ctx = {
      req: { header: (n: string) => (n === "x-forwarded-user" ? "odysseus" : undefined) },
    };
    expect(
      await isWsAuthorized(
        ctx as never,
        "proxy",
        auth({ PROXY_AUTH_HEADER: "x-forwarded-user", TRUST_PROXY: "1" }),
        DB,
      ),
    ).toMatchObject({ kind: "ambient", label: "odysseus" });
  });

  test("proxy mode denies the header when TRUST_PROXY is not set", async () => {
    const ctx = {
      req: { header: (n: string) => (n === "x-forwarded-user" ? "odysseus" : undefined) },
    };
    expect(
      await isWsAuthorized(
        ctx as never,
        "proxy",
        auth({ PROXY_AUTH_HEADER: "x-forwarded-user" }),
        DB,
      ),
    ).toBeNull();
  });
});

describe("ambient principals", () => {
  test("each ambient mode keeps its identity and reuses one row", async () => {
    const cases: Array<{
      mode: AuthMode;
      runtime: AuthRuntime;
      headers?: Record<string, string>;
      label: string;
    }> = [
      {
        mode: "none",
        runtime: auth({ HOST: "127.0.0.1", AUTH_MODE: "none" }),
        label: "No authentication",
      },
      {
        mode: "tailscale",
        runtime: auth({ TRUST_PROXY: "1" }),
        headers: { "x-forwarded-for": "100.64.0.42" },
        label: "100.64.0.42",
      },
      {
        mode: "proxy",
        runtime: auth({ TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" }),
        headers: { "x-forwarded-user": "Odysseus" },
        label: "Odysseus",
      },
    ];

    for (const { mode, runtime, headers, label } of cases) {
      const app = new Hono<AppEnv>();
      app.use("/api/*", authGuard(mode, runtime, DB));
      app.get("/api/principal", (c) => c.json(c.get("principal")));

      const first = await app.request("/api/principal", { headers });
      const second = await app.request("/api/principal", { headers });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstPrincipal = await first.json();
      const secondPrincipal = await second.json();
      expect(firstPrincipal).toMatchObject({ kind: "ambient", label });
      expect(secondPrincipal.id).toBe(firstPrincipal.id);
    }

    const rows = DB.prepare(
      "SELECT id, kind, label FROM principals ORDER BY label",
    ).all() as Array<{ id: string; kind: string; label: string }>;
    expect(rows).toHaveLength(cases.length);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(cases.length);
    expect(rows.every(({ kind }) => kind === "ambient")).toBe(true);
  });

  test("proxy identities with the same bounded label remain distinct", async () => {
    const runtime = auth({
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-forwarded-user",
    });
    const app = new Hono<AppEnv>();
    app.use("/api/*", authGuard("proxy", runtime, DB));
    app.get("/api/principal", (c) => c.json(c.get("principal")));
    const prefix = "x".repeat(64);

    const first = await app.request("/api/principal", {
      headers: { "x-forwarded-user": `${prefix}A` },
    });
    const second = await app.request("/api/principal", {
      headers: { "x-forwarded-user": `${prefix}B` },
    });
    const firstPrincipal = await first.json();
    const secondPrincipal = await second.json();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(firstPrincipal.label).toBe(prefix);
    expect(secondPrincipal.label).toBe(prefix);
    expect(secondPrincipal.id).not.toBe(firstPrincipal.id);
    expect(DB.prepare("SELECT COUNT(*) AS count FROM principals").get()).toEqual({ count: 2 });
  });

  test("a changed derived ambient label is adopted without rejecting the request", async () => {
    const runtime = auth({
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-forwarded-user",
    });
    const app = new Hono<AppEnv>();
    app.use("/api/*", authGuard("proxy", runtime, DB));
    app.get("/api/principal", (c) => c.json(c.get("principal")));

    const first = await app.request("/api/principal", {
      headers: { "x-forwarded-user": "Odysseus" },
    });
    const principal = await first.json();
    DB.prepare("UPDATE principals SET label = ? WHERE id = ?").run(
      "Label from an older sanitizer",
      principal.id,
    );

    const response = await app.request("/api/principal", {
      headers: { "x-forwarded-user": "Odysseus" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: principal.id,
      kind: "ambient",
      label: "Odysseus",
    });
    expect(resolvePrincipal(DB, principal.id)?.label).toBe("Odysseus");
  });

  test("proxy admission does not depend on the sanitized label being non-empty", async () => {
    const runtime = auth({
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-forwarded-user",
    });
    const app = new Hono<AppEnv>();
    app.use("/api/*", authGuard("proxy", runtime, DB));
    app.get("/api/principal", (c) => c.json(c.get("principal")));

    const response = await app.request("/api/principal", {
      headers: { "x-forwarded-user": "\u0001" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kind: "ambient", label: "" });
  });

  test("the auth boundary prunes ambient identities after the runtime interval", async () => {
    const now = 2_000_000_000_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const runtime = auth({
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-forwarded-user",
    });
    const app = new Hono<AppEnv>();
    app.use("/api/*", authGuard("proxy", runtime, DB));
    app.get("/api/principal", (c) => c.json(c.get("principal")));

    try {
      const first = await app.request("/api/principal", {
        headers: { "x-forwarded-user": "Inactive proxy user" },
      });
      const inactive = await first.json();
      DB.prepare("UPDATE principals SET last_seen_at = ? WHERE id = ?").run(
        now - 30 * 24 * 60 * 60 * 1_000 - 1,
        inactive.id,
      );

      clock.mockReturnValue(now + 60 * 60 * 1_000 + 1);
      const nextAuthentication = await app.request("/api/principal", {
        headers: { "x-forwarded-user": "Active proxy user" },
      });

      expect(nextAuthentication.status).toBe(200);
      expect(resolvePrincipal(DB, inactive.id)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test("tailscale keeps raw admitted identities for ids but sanitizes HTTP and WS labels", async () => {
    const runtime = auth({ TRUST_PROXY: "1" });
    const app = new Hono<AppEnv>();
    app.use("/api/*", authGuard("tailscale", runtime, DB));
    app.get("/api/principal", (c) => c.json(c.get("principal")));
    const cases = [
      {
        identity: `100.64.${"x".repeat(300)}`,
        label: `100.64.${"x".repeat(57)}`,
      },
      {
        identity: "100.64.0.42\u0001",
        label: "100.64.0.42",
      },
    ];

    for (const { identity, label } of cases) {
      const http = await app.request("/api/principal", {
        headers: { "x-forwarded-for": identity },
      });
      expect(http.status).toBe(200);
      const httpPrincipal = await http.json();
      expect(httpPrincipal).toMatchObject({ kind: "ambient", label });
      expect(httpPrincipal.label.length).toBeLessThanOrEqual(64);
      expect(httpPrincipal.label).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);

      const ctx = {
        req: {
          header: (name: string) => (name === "x-forwarded-for" ? identity : undefined),
        },
      };
      const wsPrincipal = await isWsAuthorized(ctx as never, "tailscale", runtime, DB);
      expect(wsPrincipal).toMatchObject({
        id: httpPrincipal.id,
        kind: "ambient",
        label,
      });
    }

    const clean = await app.request("/api/principal", {
      headers: { "x-forwarded-for": "100.64.0.42" },
    });
    const cleanPrincipal = await clean.json();
    const controlled = DB.prepare(
      "SELECT id FROM principals WHERE label = ? ORDER BY created_at, id",
    ).all("100.64.0.42") as Array<{ id: string }>;
    expect(controlled).toHaveLength(2);
    expect(new Set(controlled.map(({ id }) => id)).size).toBe(2);
    expect(controlled.some(({ id }) => id === cleanPrincipal.id)).toBe(true);
  });
});

/**
 * The login route observed the way createApp wires it: the auth logger plus
 * the shared auth.failures counter, read back through the recording consumer.
 */
function observedPasswordApp(runtime: AuthRuntime = passwordAuth()): {
  app: Hono;
  observability: RecordingObservability;
} {
  const observability = createRecordingObservability();
  const app = new Hono();
  app.route(
    "/api",
    authRoutes("password", runtime, {
      db: DB,
      revoker: { revokePrincipals() {} },
      log: observability.logger("auth"),
      failures: observability.meter("auth").createCounter("auth.failures"),
    }),
  );
  return { app, observability };
}

const login = (app: Hono, password: string, ip: string) =>
  app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ password }),
  });

describe("login outcomes are observable", () => {
  // Clear only the process-wide CPU reservations; failure windows belong to each app.
  beforeEach(() => resetVerificationReservations());

  test("a wrong password is a WARN and an auth.failures count — without the password", async () => {
    const { app, observability } = observedPasswordApp();

    const res = await login(app, "swordfish-wrong", "10.1.0.1");
    expect(res.status).toBe(401);

    expect(
      observability.metrics.value("auth.failures", {
        reason: "invalid_password",
        method: "password",
      }),
    ).toBe(1);
    const [record] = observability.logs.find({ scope: "auth", severity: "WARN" });
    expect(record.body).toBe("login failed");
    expect(record.attributes.ip).toBe("10.1.0.1");
    expect(JSON.stringify(observability.logs.records())).not.toContain("swordfish");
  });

  test("hitting the rate limit is its own reason", async () => {
    const { app, observability } = observedPasswordApp();

    let last = 0;
    for (let i = 0; i < 7; i++) last = (await login(app, "wrong", "10.1.0.2")).status;
    expect(last).toBe(429);

    expect(
      observability.metrics.value("auth.failures", {
        reason: "rate_limited",
        method: "password",
      }),
    ).toBeGreaterThan(0);
    expect(observability.logs.count({ body: "login rate limited" })).toBeGreaterThan(0);
  });

  test("a successful login is an INFO record and no failure count", async () => {
    const { app, observability } = observedPasswordApp();

    const res = await login(app, PASSWORD, "10.1.0.3");
    expect(res.status).toBe(200);

    expect(observability.metrics.total("auth.failures")).toBe(0);
    const [record] = observability.logs.find({ body: "login succeeded" });
    expect(record.severity).toBe("INFO");
    expect(record.attributes.ip).toBe("10.1.0.3");
  });

  test("a hash Bun cannot parse is an ERROR, not another wrong password", async () => {
    // The regression: `.catch(() => false)` made a corrupt
    // BRAIN_UI_PASSWORD_HASH indistinguishable from a typo — the owner is
    // locked out and the log blames them for it.
    const runtime = {
      ...passwordAuth(),
      passwordHash: "$corrupt$not-a-real-argon2-hash",
    };
    const { app, observability } = observedPasswordApp(runtime);

    const res = await login(app, PASSWORD, "10.1.0.4");
    expect(res.status).toBe(401);

    expect(
      observability.metrics.value("auth.failures", {
        reason: "verify_error",
        method: "password",
      }),
    ).toBe(1);
    const [record] = observability.logs.find({ scope: "auth", severity: "ERROR" });
    expect(record.body).toContain("BRAIN_UI_PASSWORD_HASH");
    expect(observability.logs.count({ body: "login failed" })).toBe(0);
  });

  test("warns once when X-Forwarded-For is ignored in password mode", async () => {
    const runtime = auth({
      BRAIN_UI_PASSWORD_HASH: HASH,
      COOKIE_SECRET: SECRET,
    });
    const { app, observability } = observedPasswordApp(runtime);

    await login(app, "wrong", "10.1.0.5");
    await login(app, "wrong", "10.1.0.6");

    expect(observability.logs.count({ body: "X-Forwarded-For ignored in password mode" })).toBe(1);
  });
});

describe("password login over a real socket", () => {
  // Loopback binding is a hosted-proof prerequisite: its absence fails loudly instead of skipping.
  beforeEach(() => {
    if (!CAN_BIND_LOOPBACK) throw new Error("Prerequisite missing: binding a loopback socket");
    resetVerificationReservations();
  });

  test("a chunked over-cap body gets 413 without losing the socket IP", async () => {
    const runtime = auth({
      BRAIN_UI_PASSWORD_HASH: HASH,
      COOKIE_SECRET: SECRET,
    });
    const app = new Hono();
    let observedIp = "not-observed";
    app.use("/api/auth/login", async (c, next) => {
      await next();
      observedIp = clientIp(c, false);
    });
    app.route(
      "/api",
      authRoutes("password", runtime, {
        db: DB,
        revoker: { revokePrincipals() {} },
        verifyPassword: async () => false,
      }),
    );
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: app.fetch,
    });

    const attempt = () => {
      const bytes = new TextEncoder().encode(JSON.stringify({ password: "x".repeat(257 * 1024) }));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
            controller.enqueue(bytes.slice(offset, offset + 64 * 1024));
          }
          controller.close();
        },
      });
      return fetch(`http://127.0.0.1:${server.port}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        // @ts-expect-error -- streamed request bodies require duplex at runtime
        duplex: "half",
      });
    };

    try {
      expect((await attempt()).status).toBe(413);
      expect(observedIp).toBe("127.0.0.1");
    } finally {
      server.stop(true);
    }
  });
});

describe("password login admission", () => {
  beforeEach(() => resetVerificationReservations());

  test("a blocked client gets 429 without waiting for its body to finish", async () => {
    const runtime = auth({
      BRAIN_UI_PASSWORD_HASH: HASH,
      COOKIE_SECRET: SECRET,
      TRUST_PROXY: "1",
    });
    const app = new Hono();
    app.route(
      "/api",
      authRoutes("password", runtime, {
        db: DB,
        revoker: { revokePrincipals() {} },
        verifyPassword: async () => false,
      }),
    );
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(new TextEncoder().encode('{"password":"'));
      },
    });

    try {
      for (let index = 0; index < 5; index++) {
        const response = await app.request("/api/auth/login", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "192.0.2.10, 192.0.2.20",
          },
          body: JSON.stringify({ password: "wrong" }),
        });
        expect(response.status).toBe(401);
      }

      const responsePromise = Promise.resolve(
        app.request(
          new Request("http://localhost/api/auth/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": "192.0.2.10, 192.0.2.20",
            },
            body,
            // @ts-expect-error -- streamed request bodies require duplex at runtime
            duplex: "half",
          }),
        ),
      );
      const status = await Promise.race([
        responsePromise.then((response) => response.status),
        Bun.sleep(500).then(() => "timed-out" as const),
      ]);
      expect(status).toBe(429);

      bodyController?.close();
      bodyController = undefined;
      await responsePromise;
    } finally {
      bodyController?.close();
    }
  });
});
