import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { tempDirs } from "../../../tests/helpers/temp";
import { Hono } from "hono";
import { serializeSigned } from "hono/utils/cookie";
import { join } from "path";
import type { Database } from "bun:sqlite";
import {
  authRoutes,
  authGuard,
  createLoginRateLimiter,
  resetVerificationReservations,
} from "../src/middleware/auth";
import {
  createPasskeyChallenges,
  passkeyPublicRoutes,
  passkeyManagementRoutes,
  passwordLoginDisabled,
  type PasskeyContext,
  type PasskeyDeps,
} from "../src/middleware/passkeys";
import { createUiDb } from "../src/db/client";
import { resolveServerConfig } from "../src/config/env";
import {
  createRecordingObservability,
  type RecordingObservability,
} from "../src/observability/index";
import { ClientSet } from "../src/ws/clients";
import { createPrincipal } from "../src/db/principals";

const PASSWORD = "correct horse battery staple";
let HASH = "";
const SECRET = "test-cookie-secret-0123456789abcdef";
const TEST_DB = join(tempDirs({ scope: "file" })("passkeys-test-"), "ui.db");

let db: Database;
let clients: ClientSet;

function revokerFor(clientSet: ClientSet) {
  return {
    revokePrincipals(ids: readonly string[], code: number, reason: string) {
      for (const id of ids) clientSet.closeFor(id, code, reason);
    },
  };
}

beforeAll(async () => {
  HASH = await Bun.password.hash(PASSWORD);
  db = createUiDb(TEST_DB);
});

afterAll(() => {
  db.close();
});

beforeEach(() => {
  resetVerificationReservations();
  clients = new ClientSet();
  getDb().exec("DELETE FROM passkey_credentials");
  getDb().exec("DELETE FROM settings");
  getDb().exec("DELETE FROM principals");
});

const getDb = () => db;

// Mirrors the app.ts mount order: public routes before the guard, management
// routes after it. Configuration is injected per app instance — tests vary it
// by passing env overrides through the real resolver, never by mutation.
function fullApp(
  deps: PasskeyDeps = {},
  env: Record<string, string | undefined> = {},
  observability?: RecordingObservability,
) {
  const config = resolveServerConfig({
    BRAIN_UI_PASSWORD_HASH: HASH,
    COOKIE_SECRET: SECRET,
    TRUST_PROXY: "1",
    ...env,
  });
  const auth = { ...config.auth, host: config.host };
  const ctx: PasskeyContext = {
    rateLimiter: createLoginRateLimiter(),
    challenges: createPasskeyChallenges(),
    db,
    revoker: revokerFor(clients),
    webauthn: config.webauthn,
    auth,
    allowedOrigins: config.allowedOrigins,
    log: observability?.logger("auth"),
    failures: observability?.meter("auth").createCounter("auth.failures"),
  };
  const app = new Hono();
  app.route(
    "/api",
    authRoutes("password", auth, {
      db,
      revoker: revokerFor(clients),
      rateLimiter: ctx.rateLimiter,
      passwordDisabled: (c) => passwordLoginDisabled(c, ctx),
    }),
  );
  app.route("/api", passkeyPublicRoutes("password", ctx, deps));
  app.use("/api/*", authGuard("password", auth, db));
  app.route("/api", passkeyManagementRoutes("password", ctx, deps));
  app.get("/api/secret", (c) => c.json({ ok: true }));
  return app;
}

const ORIGIN = "https://example.test";
const HOST = "example.test";
const RP_ID = "example.test";

function headers(extra: Record<string, string> = {}, ip = "10.0.0.1") {
  return {
    "content-type": "application/json",
    origin: ORIGIN,
    host: HOST,
    "x-forwarded-for": ip,
    ...extra,
  };
}

const passwordLogin = (app: Hono, password: string, ip: string) =>
  app.request("/api/auth/login", {
    method: "POST",
    headers: headers({}, ip),
    body: JSON.stringify({ password }),
  });

async function loginCookie(app: Hono, ip = "10.0.0.99"): Promise<string> {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: headers({}, ip),
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function ownerAndAgentCookies(): Promise<{
  ownerCookie: string;
  agentCookie: string;
}> {
  const owner = createPrincipal(getDb(), {
    authMethod: "password",
    label: "Owner browser",
    ttlSeconds: 3_600,
  });
  const agent = createPrincipal(getDb(), {
    authMethod: "delegated",
    label: "Build agent",
    createdBy: owner.id,
    ttlSeconds: 3_600,
  });
  return {
    ownerCookie: await serializeSigned("brain_ui_session", owner.id, SECRET),
    agentCookie: await serializeSigned("brain_ui_session", agent.id, SECRET),
  };
}

function seedCredential(overrides: Partial<Record<string, unknown>> = {}) {
  const row = {
    id: "cred-1",
    public_key: new Uint8Array([1, 2, 3]),
    counter: 0,
    transports: JSON.stringify(["internal"]),
    rp_id: RP_ID,
    aaguid: "aaguid-1",
    device_type: "multiDevice",
    backed_up: 1,
    label: "Test key",
    created_at: 1000,
    last_used_at: null,
    ...overrides,
  };
  getDb()
    .prepare(
      `INSERT INTO passkey_credentials
         (id, public_key, counter, transports, rp_id, aaguid, device_type,
          backed_up, label, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id as string,
      row.public_key as Uint8Array,
      row.counter as number,
      row.transports as string,
      row.rp_id as string,
      row.aaguid as string,
      row.device_type as string,
      row.backed_up as number,
      row.label as string,
      row.created_at as number,
      row.last_used_at as number | null,
    );
  return row;
}

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function assertionResponse(challenge: string, id = "cred-1") {
  return {
    id,
    rawId: id,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(JSON.stringify({ type: "webauthn.get", challenge })),
      authenticatorData: "",
      signature: "",
    },
  };
}

function registrationResponse(challenge: string, id = "cred-new") {
  return {
    id,
    rawId: id,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(JSON.stringify({ type: "webauthn.create", challenge })),
      attestationObject: "",
    },
  };
}

async function freshLoginChallenge(app: Hono, ip = "10.1.0.1"): Promise<string> {
  const res = await app.request("/api/auth/passkey/login-options", {
    method: "POST",
    headers: headers({}, ip),
    body: "{}",
  });
  expect(res.status).toBe(200);
  return (await res.json()).challenge as string;
}

const verifiedAuth = (newCounter = 7) =>
  (async () => ({
    verified: true,
    authenticationInfo: { newCounter },
  })) as unknown as NonNullable<PasskeyDeps["verifyAuthenticationResponse"]>;

const verifiedRegistration = (id = "cred-new") =>
  (async () => ({
    verified: true,
    registrationInfo: {
      aaguid: "aaguid-new",
      credential: {
        id,
        publicKey: new Uint8Array([9, 9, 9]),
        counter: 0,
        transports: ["hybrid"],
      },
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  })) as unknown as NonNullable<PasskeyDeps["verifyRegistrationResponse"]>;

describe("mode gating", () => {
  test("non-password mode rejects every passkey route", async () => {
    const config = resolveServerConfig({});
    const ctx: PasskeyContext = {
      rateLimiter: createLoginRateLimiter(),
      challenges: createPasskeyChallenges(),
      db,
      revoker: revokerFor(clients),
      webauthn: config.webauthn,
      auth: { ...config.auth, host: config.host },
      allowedOrigins: config.allowedOrigins,
    };
    const app = new Hono();
    app.route("/api", passkeyPublicRoutes("tailscale", ctx));
    app.route("/api", passkeyManagementRoutes("tailscale", ctx));

    const methods = await app.request("/api/auth/methods", { headers: headers() });
    expect(await methods.json()).toEqual({ password: false, passkey: false });

    for (const [path, method] of [
      ["/api/auth/passkey/login-options", "POST"],
      ["/api/auth/passkey/login-verify", "POST"],
      ["/api/auth/passkey/register-options", "POST"],
      ["/api/auth/passkey/register-verify", "POST"],
      ["/api/auth/passkey/list", "GET"],
      ["/api/auth/passkey/some-id", "DELETE"],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: headers(),
        body: method === "POST" ? "{}" : undefined,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("/auth/methods", () => {
  test("reports passkey availability per RP", async () => {
    const app = fullApp();
    let res = await app.request("/api/auth/methods", { headers: headers() });
    expect(await res.json()).toEqual({ password: true, passkey: false });

    // A registered passkey also turns password login off (auto-disable).
    seedCredential();
    res = await app.request("/api/auth/methods", { headers: headers() });
    expect(await res.json()).toEqual({ password: false, passkey: true });
  });

  test("a foreign-RP credential does not enable passkeys", async () => {
    seedCredential({ rp_id: "other.test" });
    const res = await fullApp().request("/api/auth/methods", { headers: headers() });
    expect(await res.json()).toEqual({ password: true, passkey: false });
  });

  test("falls back to Host when Origin is absent (same-origin GET)", async () => {
    seedCredential();
    const res = await fullApp().request("/api/auth/methods", {
      headers: { host: `${HOST}:3000` },
    });
    expect(await res.json()).toEqual({ password: false, passkey: true });
  });
});

describe("origin / RP resolution", () => {
  test("same-origin request is allowed", async () => {
    const res = await fullApp().request("/api/auth/passkey/login-options", {
      method: "POST",
      headers: headers({}, "10.2.0.1"),
      body: "{}",
    });
    expect(res.status).toBe(200);
    const options = await res.json();
    expect(options.rpId).toBe(RP_ID);
    expect(options.allowCredentials).toEqual([]);
    expect(options.userVerification).toBe("required");
    expect(typeof options.challenge).toBe("string");
  });

  test("cross-origin is rejected unless allowlisted", async () => {
    const cross = headers({ origin: "https://evil.test" }, "10.2.0.2");
    let res = await fullApp().request("/api/auth/passkey/login-options", {
      method: "POST",
      headers: cross,
      body: "{}",
    });
    expect(res.status).toBe(400);

    res = await fullApp({}, { ALLOWED_ORIGINS: "https://evil.test" }).request(
      "/api/auth/passkey/login-options",
      {
        method: "POST",
        headers: headers({ origin: "https://evil.test" }, "10.2.0.3"),
        body: "{}",
      },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).rpId).toBe("evil.test");
  });

  test("WEBAUTHN_ORIGINS + WEBAUTHN_RP_ID overrides apply", async () => {
    const res = await fullApp(
      {},
      { WEBAUTHN_ORIGINS: "https://alias.test", WEBAUTHN_RP_ID: "canonical.test" },
    ).request("/api/auth/passkey/login-options", {
      method: "POST",
      headers: headers({ origin: "https://alias.test" }, "10.2.0.4"),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect((await res.json()).rpId).toBe("canonical.test");
  });

  test("localhost escape hatch requires the explicit opt-in flag", async () => {
    // Vite-proxy shape: Origin localhost:5173, Host localhost:3000.
    const devHeaders = (ip: string) =>
      headers({ origin: "http://localhost:5173", host: "localhost:3000" }, ip);

    // Without the flag the mismatched loopback origin is refused — NODE_ENV
    // must play no role in RP resolution.
    let res = await fullApp().request("/api/auth/passkey/login-options", {
      method: "POST",
      headers: devHeaders("10.2.0.5"),
      body: "{}",
    });
    expect(res.status).toBe(400);

    res = await fullApp({}, { BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1" }).request(
      "/api/auth/passkey/login-options",
      {
        method: "POST",
        headers: devHeaders("10.2.0.6"),
        body: "{}",
      },
    );
    expect(res.status).toBe(200);
  });
});

describe("login-verify", () => {
  test("20 junk POSTs lock neither password nor passkey login", async () => {
    const app = fullApp(
      { verifyAuthenticationResponse: verifiedAuth() },
      { BRAIN_UI_ALLOW_PASSWORD: "1" },
    );

    for (let index = 0; index < 20; index++) {
      const junkPassword = await app.request("/api/auth/login", {
        method: "POST",
        headers: headers({}, "10.3.0.10"),
        body: "not-json",
      });
      expect(junkPassword.status).toBe(400);
    }
    expect(
      (
        await app.request("/api/auth/login", {
          method: "POST",
          headers: headers({}, "10.3.0.10"),
          body: JSON.stringify({ password: PASSWORD }),
        })
      ).status,
    ).toBe(200);

    seedCredential();
    for (let index = 0; index < 20; index++) {
      const junkPasskey = await app.request("/api/auth/passkey/login-verify", {
        method: "POST",
        headers: headers({}, "10.3.0.11"),
        body: JSON.stringify(assertionResponse(`unknown-${index}`)),
      });
      expect(junkPasskey.status).toBe(401);
    }
    const challenge = await freshLoginChallenge(app, "10.3.0.12");
    expect(
      (
        await app.request("/api/auth/passkey/login-verify", {
          method: "POST",
          headers: headers({}, "10.3.0.11"),
          body: JSON.stringify(assertionResponse(challenge)),
        })
      ).status,
    ).toBe(200);
  });

  test("valid assertion sets the session cookie and updates the credential", async () => {
    const app = fullApp({ verifyAuthenticationResponse: verifiedAuth(7), now: () => 5000 });
    seedCredential();
    const challenge = await freshLoginChallenge(app, "10.3.0.1");

    const res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({ "user-agent": "Passkey Browser/1.0" }, "10.3.0.2"),
      body: JSON.stringify(assertionResponse(challenge)),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain("brain_ui_session=");
    expect(setCookie.toLowerCase()).toContain("httponly");
    expect(setCookie.toLowerCase()).toContain("secure");
    expect(setCookie.toLowerCase()).toContain("samesite=strict");

    const cookie = setCookie.split(";")[0];
    const guarded = await app.request("/api/secret", { headers: { cookie } });
    expect(guarded.status).toBe(200);

    const row = getDb()
      .query("SELECT counter, last_used_at FROM passkey_credentials WHERE id = 'cred-1'")
      .get() as { counter: number; last_used_at: number };
    expect(row.counter).toBe(7);
    expect(row.last_used_at).toBe(5000);
    expect(
      getDb()
        .query(
          `SELECT kind, auth_method, credential_id, label
           FROM principals`,
        )
        .all(),
    ).toEqual([
      {
        kind: "owner",
        auth_method: "passkey",
        credential_id: "cred-1",
        label: "Passkey Browser/1.0",
      },
    ]);
  });

  test("a credential deleted after the verification re-check cannot mint a session", async () => {
    const app = fullApp({ verifyAuthenticationResponse: verifiedAuth(7) });
    seedCredential();
    const challenge = await freshLoginChallenge(app, "10.3.0.20");
    // The route re-checks the credential before updating its counter. This
    // trigger deletes it as that update completes, in the remaining window
    // before createPrincipal starts its IMMEDIATE transaction.
    getDb().exec(
      `CREATE TEMP TRIGGER delete_verified_credential
       AFTER UPDATE ON passkey_credentials
       WHEN NEW.id = 'cred-1'
       BEGIN
         DELETE FROM passkey_credentials WHERE id = NEW.id;
       END`,
    );

    try {
      const response = await app.request("/api/auth/passkey/login-verify", {
        method: "POST",
        headers: headers({}, "10.3.0.21"),
        body: JSON.stringify(assertionResponse(challenge)),
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(getDb().query("SELECT COUNT(*) AS count FROM principals").get()).toEqual({ count: 0 });
    } finally {
      getDb().exec("DROP TRIGGER delete_verified_credential");
    }
  });

  test("the live-principal cap returns 503 after valid passkey verification", async () => {
    const app = fullApp({ verifyAuthenticationResponse: verifiedAuth() });
    seedCredential();
    for (let index = 0; index < 100; index++) {
      createPrincipal(getDb(), {
        authMethod: "password",
        label: `Existing device ${index}`,
        ttlSeconds: 3_600,
      });
    }
    const challenge = await freshLoginChallenge(app, "10.3.0.30");

    const response = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.0.31"),
      body: JSON.stringify(assertionResponse(challenge)),
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(getDb().query("SELECT COUNT(*) AS count FROM principals").get()).toEqual({
      count: 100,
    });
  });

  test("unknown credential and foreign-RP credential are rejected", async () => {
    const app = fullApp({ verifyAuthenticationResponse: verifiedAuth() });
    const challenge = await freshLoginChallenge(app, "10.3.1.1");
    let res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.1.2"),
      body: JSON.stringify(assertionResponse(challenge, "nope")),
    });
    expect(res.status).toBe(401);

    seedCredential({ rp_id: "other.test" });
    const challenge2 = await freshLoginChallenge(app, "10.3.1.3");
    res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.1.4"),
      body: JSON.stringify(assertionResponse(challenge2)),
    });
    expect(res.status).toBe(401);
  });

  test("challenges are single-use, typed, and expire", async () => {
    const app = fullApp({ verifyAuthenticationResponse: verifiedAuth() });
    seedCredential();

    // Replay: first use succeeds, second is rejected.
    const challenge = await freshLoginChallenge(app, "10.3.2.1");
    const attempt = (ip: string) =>
      app.request("/api/auth/passkey/login-verify", {
        method: "POST",
        headers: headers({}, ip),
        body: JSON.stringify(assertionResponse(challenge)),
      });
    expect((await attempt("10.3.2.2")).status).toBe(200);
    expect((await attempt("10.3.2.3")).status).toBe(401);

    // Unknown challenge.
    const unknown = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.2.4"),
      body: JSON.stringify(assertionResponse(b64url("made-up"))),
    });
    expect(unknown.status).toBe(401);
  });

  test("an expired challenge is rejected", async () => {
    let clock = 0;
    const app = fullApp({
      verifyAuthenticationResponse: verifiedAuth(),
      now: () => clock,
    });
    seedCredential();
    const challenge = await freshLoginChallenge(app, "10.3.3.1");
    clock = 120_001; // past CHALLENGE_TTL_MS
    const res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.3.2"),
      body: JSON.stringify(assertionResponse(challenge)),
    });
    expect(res.status).toBe(401);
  });

  test("a registration challenge cannot be replayed into login", async () => {
    const app = fullApp({
      verifyAuthenticationResponse: verifiedAuth(),
      verifyRegistrationResponse: verifiedRegistration(),
    });
    // Cookie before seeding: once a credential exists, password login is off.
    const cookie = await loginCookie(app, "10.3.4.1");
    seedCredential();
    const optRes = await app.request("/api/auth/passkey/register-options", {
      method: "POST",
      headers: headers({ cookie }, "10.3.4.2"),
      body: "{}",
    });
    const regChallenge = (await optRes.json()).challenge as string;

    const res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.4.3"),
      body: JSON.stringify(assertionResponse(regChallenge)),
    });
    expect(res.status).toBe(401);
  });

  test("failed or throwing verification yields 401 without a cookie", async () => {
    const notVerified = (async () => ({
      verified: false,
    })) as unknown as NonNullable<PasskeyDeps["verifyAuthenticationResponse"]>;
    let app = fullApp({ verifyAuthenticationResponse: notVerified });
    seedCredential();
    let challenge = await freshLoginChallenge(app, "10.3.5.1");
    let res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.5.2"),
      body: JSON.stringify(assertionResponse(challenge)),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();

    const throwing = (async () => {
      throw new Error("Response counter value 1 was lower than expected 5");
    }) as unknown as NonNullable<PasskeyDeps["verifyAuthenticationResponse"]>;
    app = fullApp({ verifyAuthenticationResponse: throwing });
    challenge = await freshLoginChallenge(app, "10.3.5.3");
    res = await app.request("/api/auth/passkey/login-verify", {
      method: "POST",
      headers: headers({}, "10.3.5.4"),
      body: JSON.stringify(assertionResponse(challenge)),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("bounds concurrent passkey verification per client IP", async () => {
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
    const delayedFailure = (async () => {
      entered++;
      active++;
      maxActive = Math.max(maxActive, active);
      if (entered === 2) twoEntered();
      await gate;
      active--;
      return { verified: false };
    }) as unknown as NonNullable<PasskeyDeps["verifyAuthenticationResponse"]>;
    const observability = createRecordingObservability();
    const app = fullApp({ verifyAuthenticationResponse: delayedFailure }, {}, observability);
    seedCredential();
    const challenges = await Promise.all(
      Array.from({ length: 6 }, (_, index) => freshLoginChallenge(app, `10.3.5.${index + 10}`)),
    );

    const requests = challenges.map((challenge) =>
      app.request("/api/auth/passkey/login-verify", {
        method: "POST",
        headers: headers({}, "10.3.5.20"),
        body: JSON.stringify(assertionResponse(challenge)),
      }),
    );
    try {
      await Promise.race([
        enteredTwo,
        Bun.sleep(250).then(() => {
          throw new Error("two requests did not enter the injected verifier");
        }),
      ]);
      // Give every concurrently-started route a chance to pass the admission
      // check. Without a reservation all six enter before any failure records.
      await Bun.sleep(10);
      expect(entered).toBe(2);
      expect(maxActive).toBe(2);
    } finally {
      release();
    }

    const statuses = await Promise.all(requests.map(async (request) => (await request).status));
    expect(statuses.filter((status) => status === 401)).toHaveLength(2);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
    expect(
      observability.metrics.value("auth.failures", {
        reason: "in_flight_limited",
        ceremony: "authentication",
      }),
    ).toBe(4);
    expect(observability.logs.count({ body: "passkey verification capacity reached" })).toBe(4);
  });

  test("passkey and password failure budgets are independent", async () => {
    let app = fullApp(
      { verifyAuthenticationResponse: verifiedAuth() },
      { BRAIN_UI_ALLOW_PASSWORD: "1" },
    );
    seedCredential();
    for (let index = 0; index < 5; index++) {
      expect((await passwordLogin(app, "wrong", "10.3.6.1")).status).toBe(401);
    }
    const challenge = await freshLoginChallenge(app, "10.3.6.2");
    expect(
      (
        await app.request("/api/auth/passkey/login-verify", {
          method: "POST",
          headers: headers({}, "10.3.6.1"),
          body: JSON.stringify(assertionResponse(challenge)),
        })
      ).status,
    ).toBe(200);

    resetVerificationReservations();
    getDb().exec("DELETE FROM passkey_credentials");
    const notVerified = (async () => ({
      verified: false,
    })) as unknown as NonNullable<PasskeyDeps["verifyAuthenticationResponse"]>;
    app = fullApp({ verifyAuthenticationResponse: notVerified }, { BRAIN_UI_ALLOW_PASSWORD: "1" });
    seedCredential();
    for (let index = 0; index < 5; index++) {
      const failedChallenge = await freshLoginChallenge(app, `10.3.6.${index + 10}`);
      expect(
        (
          await app.request("/api/auth/passkey/login-verify", {
            method: "POST",
            headers: headers({}, "10.3.6.3"),
            body: JSON.stringify(assertionResponse(failedChallenge)),
          })
        ).status,
      ).toBe(401);
    }
    const blockedChallenge = await freshLoginChallenge(app, "10.3.6.20");
    expect(
      (
        await app.request("/api/auth/passkey/login-verify", {
          method: "POST",
          headers: headers({}, "10.3.6.3"),
          body: JSON.stringify(assertionResponse(blockedChallenge)),
        })
      ).status,
    ).toBe(429);
    expect((await passwordLogin(app, PASSWORD, "10.3.6.3")).status).toBe(200);
  });
});

describe("password auto-disable", () => {
  const passwordLogin = (ip: string) =>
    fullApp().request("/api/auth/login", {
      method: "POST",
      headers: headers({}, ip),
      body: JSON.stringify({ password: PASSWORD }),
    });

  test("password login is refused once a passkey exists for the RP", async () => {
    seedCredential();
    const res = await passwordLogin("10.5.0.1");
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();

    const methods = await fullApp().request("/api/auth/methods", {
      headers: headers(),
    });
    expect(await methods.json()).toEqual({ password: false, passkey: true });
  });

  test("a foreign-RP credential does not disable password login", async () => {
    seedCredential({ rp_id: "other.test" });
    const res = await passwordLogin("10.5.1.1");
    expect(res.status).toBe(200);
  });

  test("BRAIN_UI_ALLOW_PASSWORD=1 re-enables password login", async () => {
    seedCredential();
    const allowPassword = { BRAIN_UI_ALLOW_PASSWORD: "1" };
    const res = await fullApp({}, allowPassword).request("/api/auth/login", {
      method: "POST",
      headers: headers({}, "10.5.2.1"),
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    const methods = await fullApp({}, allowPassword).request("/api/auth/methods", {
      headers: headers(),
    });
    expect(await methods.json()).toEqual({ password: true, passkey: true });
  });

  test("deleting the last passkey re-enables password login", async () => {
    const app = fullApp();
    const cookie = await loginCookie(app, "10.5.3.1");
    seedCredential();
    expect((await passwordLogin("10.5.3.2")).status).toBe(403);

    const del = await app.request("/api/auth/passkey/cred-1", {
      method: "DELETE",
      headers: headers({ cookie }, "10.5.3.3"),
    });
    expect(del.status).toBe(200);
    expect((await passwordLogin("10.5.3.4")).status).toBe(200);
  });
});

describe("registration + management", () => {
  test("management routes are session-gated by mount position", async () => {
    const app = fullApp();
    for (const [path, method] of [
      ["/api/auth/passkey/register-options", "POST"],
      ["/api/auth/passkey/list", "GET"],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: headers({}, "10.4.0.1"),
        body: method === "POST" ? "{}" : undefined,
      });
      expect(res.status).toBe(401);
    }
  });

  test("an agent cannot reach register-options", async () => {
    const app = fullApp();
    const { agentCookie } = await ownerAndAgentCookies();

    const response = await app.request("/api/auth/passkey/register-options", {
      method: "POST",
      headers: headers({ cookie: agentCookie }, "10.4.0.2"),
      body: "{}",
    });

    expect(response.status).toBe(403);
  });

  test("an agent cannot list passkeys", async () => {
    const app = fullApp();
    const { agentCookie } = await ownerAndAgentCookies();
    seedCredential();

    const response = await app.request("/api/auth/passkey/list", {
      headers: headers({ cookie: agentCookie }, "10.4.0.7"),
    });

    expect(response.status).toBe(403);
  });

  test("an agent cannot reach register-verify or mint an owner login path", async () => {
    const app = fullApp({
      verifyRegistrationResponse: verifiedRegistration("agent-credential"),
    });
    const { ownerCookie, agentCookie } = await ownerAndAgentCookies();
    const options = await app.request("/api/auth/passkey/register-options", {
      method: "POST",
      headers: headers({ cookie: ownerCookie }, "10.4.0.3"),
      body: "{}",
    });
    expect(options.status).toBe(200);
    const challenge = (await options.json()).challenge as string;

    const response = await app.request("/api/auth/passkey/register-verify", {
      method: "POST",
      headers: headers({ cookie: agentCookie }, "10.4.0.4"),
      body: JSON.stringify({
        response: registrationResponse(challenge, "agent-credential"),
        label: "Agent-owned passkey",
      }),
    });

    expect(response.status).toBe(403);
    expect(getDb().query("SELECT COUNT(*) AS count FROM passkey_credentials").get()).toEqual({
      count: 0,
    });
    expect(
      getDb()
        .query("SELECT kind, COUNT(*) AS count FROM principals GROUP BY kind ORDER BY kind")
        .all(),
    ).toEqual([
      { kind: "agent", count: 1 },
      { kind: "owner", count: 1 },
    ]);
  });

  test("an agent cannot rename a passkey", async () => {
    const app = fullApp();
    const { agentCookie } = await ownerAndAgentCookies();
    seedCredential();

    const response = await app.request("/api/auth/passkey/cred-1", {
      method: "PUT",
      headers: headers({ cookie: agentCookie }, "10.4.0.5"),
      body: JSON.stringify({ label: "Taken over" }),
    });

    expect(response.status).toBe(403);
    expect(
      getDb().query("SELECT label FROM passkey_credentials WHERE id = 'cred-1'").get(),
    ).toEqual({ label: "Test key" });
  });

  test("an agent cannot delete a passkey", async () => {
    const app = fullApp();
    const { agentCookie } = await ownerAndAgentCookies();
    seedCredential();

    const response = await app.request("/api/auth/passkey/cred-1", {
      method: "DELETE",
      headers: headers({ cookie: agentCookie }, "10.4.0.6"),
    });

    expect(response.status).toBe(403);
    expect(getDb().query("SELECT COUNT(*) AS count FROM passkey_credentials").get()).toEqual({
      count: 1,
    });
  });

  test("register-options excludes existing credentials for this RP only", async () => {
    const app = fullApp();
    const cookie = await loginCookie(app, "10.4.1.1");
    seedCredential();
    seedCredential({ id: "cred-other", rp_id: "other.test" });
    const res = await app.request("/api/auth/passkey/register-options", {
      method: "POST",
      headers: headers({ cookie }, "10.4.1.2"),
      body: "{}",
    });
    expect(res.status).toBe(200);
    const options = await res.json();
    expect(options.rp.id).toBe(RP_ID);
    expect(options.user.id).toBe(b64url("brain-ui-owner"));
    expect(options.authenticatorSelection.residentKey).toBe("required");
    expect(options.authenticatorSelection.userVerification).toBe("required");
    expect(options.excludeCredentials.map((c: { id: string }) => c.id)).toEqual(["cred-1"]);
    expect(options.attestation).toBe("none");
  });

  test("register-verify stores the credential", async () => {
    const app = fullApp({ verifyRegistrationResponse: verifiedRegistration("cred-new") });
    const cookie = await loginCookie(app, "10.4.2.1");
    const optRes = await app.request("/api/auth/passkey/register-options", {
      method: "POST",
      headers: headers({ cookie }, "10.4.2.2"),
      body: "{}",
    });
    const challenge = (await optRes.json()).challenge as string;

    const res = await app.request("/api/auth/passkey/register-verify", {
      method: "POST",
      headers: headers({ cookie }, "10.4.2.3"),
      body: JSON.stringify({
        response: registrationResponse(challenge, "cred-new"),
        label: "  My phone  ",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.credential.id).toBe("cred-new");
    expect(body.credential.label).toBe("My phone");
    expect(body.credential.rpId).toBe(RP_ID);
    expect(body.credential.backedUp).toBe(true);
  });

  test("list, rename, delete round-trip", async () => {
    const app = fullApp();
    const cookie = await loginCookie(app, "10.4.3.1");
    seedCredential();
    seedCredential({ id: "cred-2", rp_id: "other.test", label: "Old laptop" });

    // List shows ALL RPs (so stale dev credentials are visible in prod).
    const list = await app.request("/api/auth/passkey/list", {
      headers: headers({ cookie }, "10.4.3.2"),
    });
    const credentials = (await list.json()).credentials as { id: string }[];
    expect(credentials.map((c) => c.id).sort()).toEqual(["cred-1", "cred-2"]);

    const rename = await app.request("/api/auth/passkey/cred-1", {
      method: "PUT",
      headers: headers({ cookie }, "10.4.3.3"),
      body: JSON.stringify({ label: "Renamed" }),
    });
    expect(rename.status).toBe(200);
    const row = getDb()
      .query("SELECT label FROM passkey_credentials WHERE id = 'cred-1'")
      .get() as { label: string };
    expect(row.label).toBe("Renamed");

    const del = await app.request("/api/auth/passkey/cred-2", {
      method: "DELETE",
      headers: headers({ cookie }, "10.4.3.4"),
    });
    expect(del.status).toBe(200);
    // Revocation globally invalidates the cookie that authorized it. The last
    // remaining credential is still for this RP, so explicitly permit the
    // recovery password to mint a fresh session for the 404 assertion.
    const freshCookie = await loginCookie(
      fullApp({}, { BRAIN_UI_ALLOW_PASSWORD: "1" }),
      "10.4.3.5",
    );
    const missing = await app.request("/api/auth/passkey/cred-2", {
      method: "DELETE",
      headers: headers({ cookie: freshCookie }, "10.4.3.6"),
    });
    expect(missing.status).toBe(404);
  });
});

describe("per-app challenge isolation (#1364)", () => {
  test("another app cannot consume a pending challenge", async () => {
    seedCredential();
    const appA = fullApp({ verifyAuthenticationResponse: verifiedAuth() });
    const appB = fullApp({ verifyAuthenticationResponse: verifiedAuth() });
    const challenge = await freshLoginChallenge(appA, "10.136.4.1");
    const verify = (app: Hono) =>
      app.request("/api/auth/passkey/login-verify", {
        method: "POST",
        headers: headers({}, "10.136.4.1"),
        body: JSON.stringify(assertionResponse(challenge)),
      });
    expect((await verify(appB)).status).toBe(401);
    expect((await verify(appA)).status).toBe(200);
    expect((await verify(appA)).status).toBe(401);
  });
});
