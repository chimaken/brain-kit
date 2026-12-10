import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  renameSync,
  symlinkSync,
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Server } from "node:http";
import { connect as rawConnect, type AddressInfo } from "node:net";
import {
  GOOGLE_DISCONNECT_FILE,
  GOOGLE_GENERATION_FILE,
  GOOGLE_REVOCATION_FILE,
  openGoogleEnvelope,
  readGoogleGeneration,
  readGoogleTokenFile,
  sealGoogleEnvelope,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
} from "@schlessera/brain-common/internal/google-token";
import {
  GOOGLE_PENDING_FILE,
  googleConnectScopes,
  googleReadScopes,
} from "../src/lib/google/oauth.ts";
import { createStandaloneGoogle } from "../src/lib/google/standalone.ts";
import {
  googleFixture,
  GOOGLE_TEST_KEY,
  GOOGLE_TEST_NOW,
  GOOGLE_TEST_RECORD,
  GOOGLE_TEST_SCOPES,
  GOOGLE_TEST_WRITE_SCOPES,
} from "./support/google.ts";

const dispose: (() => unknown)[] = [];
afterEach(() => {
  for (const close of dispose.splice(0).reverse()) close();
});
const jwt = (claims: Record<string, unknown> = {}) =>
  `e30.${Buffer.from(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: "ithaca-desktop",
      exp: GOOGLE_TEST_NOW / 1000 + 3600,
      email_verified: true,
      email: "odysseus@example.com",
      sub: "ithaca-owner",
      ...claims,
    }),
  ).toString("base64url")}.loom-signature`;
/** The status line the loopback answers for a raw request target no fetch client would send. */
const rawStatus = (url: URL, target: string) =>
  new Promise<string>((resolve, reject) => {
    let text = "";
    const socket = rawConnect(Number(url.port), "127.0.0.1", () =>
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`),
    );
    socket
      .on("data", (chunk) => {
        text += chunk;
      })
      .on("end", () => resolve(text.split("\r\n")[0]!))
      .on("error", reject);
  });
function harness(
  options: {
    claims?: Record<string, unknown>;
    body?: Record<string, unknown>;
    redirect?: (url: URL) => void;
    remote?: boolean;
    status?: number;
    probes?: boolean;
    exchange?: () => Response;
    write?: boolean;
  } = {},
) {
  const f = googleFixture();
  dispose.push(f.dispose);
  const urls: URL[] = [],
    output: string[] = [],
    forms: URLSearchParams[] = [];
  const callbacks: Promise<unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/authorize") {
        const authorize = new URL(request.url),
          url = new URL(authorize.searchParams.get("redirect_uri")!);
        url.search = new URLSearchParams({
          state: authorize.searchParams.get("state")!,
          code: "loom-auth-code",
        }).toString();
        options.redirect?.(url);
        if (options.probes) {
          expect((await fetch(new URL("/favicon.ico", url))).status).toBe(404);
          expect((await fetch(new URL("/", url))).status).toBe(404);
          for (const target of ["//", "//["])
            expect(await rawStatus(url, target)).toBe("HTTP/1.1 404 Not Found");
        }
        return Response.redirect(url.href, 302);
      }
      forms.push(new URLSearchParams(await request.text()));
      return Response.json(
        {
          refresh_token: "loom-refresh-token",
          access_token: "loom-access-token",
          id_token: jwt(options.claims),
          scope: GOOGLE_TEST_SCOPES.join(" "),
          ...options.body,
        },
        { status: options.status ?? 200 },
      );
    },
  });
  dispose.push(() => server.stop(true));
  const exchange = options.exchange;
  const newService = () =>
    f.service({
      oauth: {
        now: () => GOOGLE_TEST_NOW,
        authorizationEndpoint: new URL("/authorize", server.url).href,
        tokenEndpoint: new URL("/token", server.url).href,
        ...(exchange ? { fetch: async () => exchange() } : {}),
      },
      stderr: (line) => {
        output.push(line);
        const url = new URL(line);
        urls.push(url);
        if (!options.remote) callbacks.push(fetch(url).then((response) => response.text()));
      },
    });
  const service = newService();
  const run = async () => {
    const result = await service.connect({
      write: !!options.write,
      remote: !!options.remote,
      credentials: f.credentials,
    });
    await Promise.all(callbacks);
    output.push(JSON.stringify(result));
    return result;
  };
  return { ...f, service, newService, run, urls, output, forms };
}

test("connect loopback: PKCE, state, offline consent, one redirect, sealed token and no secret output", async () => {
  const bound: string[] = [];
  const listen = Server.prototype.listen;
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    this.once("listening", () => bound.push((this.address() as AddressInfo).address));
    return Reflect.apply(listen, this, args);
  });
  dispose.push(() => spy.mockRestore());
  const h = harness();
  const result = await h.run();
  expect(bound).toEqual(["127.0.0.1"]);
  expect(result).toMatchObject({
    ok: true,
    operation: "connect",
    data: {
      account: "odysseus@example.com",
      scopes: GOOGLE_TEST_SCOPES,
      home: h.home,
      connectedAt: "2026-07-12T09:00:00.000Z",
    },
  });
  const auth = h.urls[0]!,
    form = h.forms[0]!;
  expect(Object.fromEntries(auth.searchParams)).toMatchObject({
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    code_challenge_method: "S256",
    login_hint: "odysseus@example.com",
    scope: GOOGLE_TEST_SCOPES.join(" "),
  });
  expect(auth.searchParams.get("state")!.length).toBeGreaterThanOrEqual(32);
  expect(form.get("code_verifier")!.length).toBeGreaterThanOrEqual(43);
  expect(auth.searchParams.get("code_challenge")).toBe(
    createHash("sha256").update(form.get("code_verifier")!).digest("base64url"),
  );
  expect(Object.fromEntries(form)).toMatchObject({
    grant_type: "authorization_code",
    code: "loom-auth-code",
    client_id: "ithaca-desktop",
    client_secret: "loom-client-secret",
    redirect_uri: auth.searchParams.get("redirect_uri"),
  });
  expect(auth.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  await expect(fetch(auth.searchParams.get("redirect_uri")!)).rejects.toThrow();
  const stored = await readGoogleTokenFile(h.home, GOOGLE_TEST_KEY);
  expect(stored).toMatchObject({
    ok: true,
    record: {
      refreshToken: "loom-refresh-token",
      account: { email: "odysseus@example.com", subject: "ithaca-owner" },
    },
  });
  expect(statSync(join(h.home, "token.enc")).mode & 0o777).toBe(0o600);
  for (const secret of [
    "loom-refresh-token",
    "loom-access-token",
    "loom-client-secret",
    "loom-auth-code",
    form.get("code_verifier")!,
    jwt(),
  ])
    expect(h.output.join("\n")).not.toContain(secret);
});

test("connect advances the shared generation even for the same identity and connection time", async () => {
  const h = harness();
  expect(readGoogleGeneration(h.home)).toBe("legacy");
  expect(await h.run()).toMatchObject({ ok: true });
  const first = readGoogleGeneration(h.home);
  expect(first, "GOOGLE_CONNECT_PUBLISHES_GENERATION").toMatch(/^[a-f0-9]{32}$/);
  expect(statSync(join(h.home, GOOGLE_GENERATION_FILE)).mode & 0o777).toBe(0o600);
  expect(await h.run()).toMatchObject({ ok: true });
  const second = readGoogleGeneration(h.home);
  expect(second).toMatch(/^[a-f0-9]{32}$/);
  expect(second, "GOOGLE_RECONNECT_ADVANCES_GENERATION").not.toBe(first);
});

test("a failed generation publication leaves unknown state instead of the old cache authority", async () => {
  const h = harness();
  expect(await h.run()).toMatchObject({ ok: true });
  expect(readGoogleGeneration(h.home)).toMatch(/^[a-f0-9]{32}$/);
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (
      to === join(h.home, GOOGLE_GENERATION_FILE) &&
      readFileSync(from, "utf8") !== "connecting\n"
    )
      throw new Error("the loom is unavailable");
    return rename(from, to);
  });
  dispose.push(() => spy.mockRestore());
  expect(await h.run()).toMatchObject({ ok: false, error: { reason: "connect_failed" } });
  expect(readGoogleGeneration(h.home), "GOOGLE_FAILED_CONNECT_NO_STALE_GENERATION").toBeNull();
  spy.mockRestore();
  expect(await h.run()).toMatchObject({ ok: true });
  expect(readGoogleGeneration(h.home), "GOOGLE_CONNECT_REPAIR_PUBLISHES_GENERATION").toMatch(
    /^[a-f0-9]{32}$/,
  );
});

test("a failed token publication withdraws the old generation and leaves unknown state", async () => {
  const h = harness();
  expect(await h.run()).toMatchObject({ ok: true });
  const path = join(h.home, "token.enc"),
    original = readFileSync(path, "utf8");
  expect(readGoogleGeneration(h.home)).toMatch(/^[a-f0-9]{32}$/);
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === path) throw new Error("the loom cannot store the token");
    return rename(from, to);
  });
  dispose.push(() => spy.mockRestore());
  expect(await h.run()).toMatchObject({ ok: false, error: { reason: "connect_failed" } });
  expect(readFileSync(path, "utf8"), "GOOGLE_FAILED_TOKEN_WRITE_KEEPS_OLD_TOKEN").toBe(original);
  expect(readGoogleGeneration(h.home), "GOOGLE_FAILED_TOKEN_WRITE_NO_STALE_GENERATION").toBeNull();
  expect(
    readFileSync(join(h.home, GOOGLE_GENERATION_FILE), "utf8"),
    "GOOGLE_FAILED_TOKEN_WRITE_NOT_LEGACY",
  ).toBe("connecting\n");
  spy.mockRestore();
  expect(await h.run()).toMatchObject({ ok: true });
  expect(readGoogleGeneration(h.home), "GOOGLE_TOKEN_WRITE_REPAIR_RECOVERS").toMatch(
    /^[a-f0-9]{32}$/,
  );
});

for (const [label, change, reason] of [
  ["wrong state", (url: URL) => url.searchParams.set("state", "not-the-state"), "state_mismatch"],
  ["denied", (url: URL) => url.searchParams.set("error", "loom-secret-error"), "oauth_denied"],
  ["no code", (url: URL) => url.searchParams.delete("code"), "code_missing"],
] as const)
  test(`connect refuses ${label} and closes loopback without exchange`, async () => {
    const h = harness({ redirect: change });
    expect(await h.run()).toMatchObject({ ok: false, error: { reason } });
    expect(h.forms).toEqual([]);
    expect(existsSync(join(h.home, "token.enc"))).toBe(false);
    await expect(fetch(h.urls[0]!.searchParams.get("redirect_uri")!)).rejects.toThrow();
    expect(h.output.join("\n")).not.toContain("loom-secret-error");
  });

for (const [label, body, claims, reason] of [
  ["missing scope", { scope: "openid email" }, {}, "scopes_missing"],
  [
    "broader scope",
    { scope: [...GOOGLE_TEST_SCOPES, "https://www.googleapis.com/auth/gmail.modify"].join(" ") },
    {},
    "scopes_broader",
  ],
  ["no refresh token", { refresh_token: null }, {}, "refresh_token_missing"],
  ["no ID token", { id_token: null }, {}, "identity_invalid"],
  ["issuer", {}, { iss: "https://ithaca.example.com" }, "identity_issuer"],
  ["array issuer", {}, { iss: ["https://accounts.google.com"] }, "identity_issuer"],
  ["audience", {}, { aud: "another-client" }, "identity_audience"],
  ["empty audience", {}, { aud: [] }, "identity_audience"],
  ["extra audience", {}, { aud: ["ithaca-desktop", "another-client"] }, "identity_audience"],
  ["expiry", {}, { exp: GOOGLE_TEST_NOW / 1000 }, "identity_expired"],
  ["unverified email", {}, { email_verified: false }, "identity_unverified"],
  ["missing email", {}, { email: null }, "identity_unverified"],
  ["another account", {}, { email: "penelope@example.com" }, "account_mismatch"],
] as const)
  test(`connect refuses ${label} and stores nothing`, async () => {
    const h = harness({ body, claims });
    const result = await h.run();
    expect(result).toMatchObject({ ok: false, error: { reason } });
    expect(existsSync(join(h.home, "token.enc"))).toBe(false);
    if (reason === "account_mismatch") {
      expect(structuredClone(result)).toMatchObject({
        error: { message: expect.stringContaining("penelope@example.com") },
      });
      expect(structuredClone(result)).toMatchObject({
        error: { message: expect.stringContaining("odysseus@example.com") },
      });
    }
    for (const secret of [
      "loom-refresh-token",
      "loom-access-token",
      "loom-client-secret",
      "loom-auth-code",
      jwt(claims),
    ])
      expect(h.output.join("\n")).not.toContain(secret);
  });

test("connect accepts URL-form email scope and normalized domain identity", async () => {
  const h = harness({
    body: {
      scope:
        "https://www.googleapis.com/auth/gmail.readonly openid https://www.googleapis.com/auth/userinfo.email",
    },
    claims: { email: "odysseus@EXAMPLE.COM", aud: ["ithaca-desktop"], iss: "accounts.google.com" },
  });
  expect(await h.run()).toMatchObject({ ok: true });
});

test("client and key guards never contact endpoints", async () => {
  const h = harness({ remote: true });
  expect(await h.service.connect({ write: true, remote: true })).toMatchObject({
    ok: false,
    error: { reason: "credentials_required" },
  });
  expect(await h.service.connect({ write: false, remote: true })).toMatchObject({
    ok: false,
    error: { reason: "credentials_required" },
  });
  writeFileSync(
    h.credentials,
    JSON.stringify({ web: { client_id: "ithaca-desktop", client_secret: "loom-client-secret" } }),
  );
  expect(await h.run()).toMatchObject({ ok: false, error: { reason: "credentials_invalid" } });
  for (const key of ["", "short"])
    expect(
      await createStandaloneGoogle({
        terminal: null,
        root: h.root,
        env: { ...h.env, BRAIN_GOOGLE_TOKEN_KEY: key },
      }).connect({ write: false, remote: true, credentials: h.credentials }),
    ).toMatchObject({
      ok: false,
      error: {
        reason: key ? "token_key_short" : "token_key_unset",
        message: expect.stringContaining("openssl rand -base64 32"),
      },
    });
  expect(h.forms).toEqual([]);
  expect(h.urls).toEqual([]);
});

test("remote connect seals a single-use attempt, completes in a fresh service and reuses the saved client", async () => {
  const h = harness({ remote: true });
  expect(await h.run()).toMatchObject({ ok: true, data: { state: "pending" } });
  expect(readGoogleGeneration(h.home), "GOOGLE_PENDING_CONNECT_KEEPS_LEGACY_GENERATION").toBe(
    "legacy",
  );
  const pendingFile = join(h.home, GOOGLE_PENDING_FILE),
    sealed = readFileSync(pendingFile, "utf8");
  expect(statSync(pendingFile).mode & 0o777).toBe(0o600);
  const opened = await openGoogleEnvelope(sealed, GOOGLE_TEST_KEY);
  expect(opened.ok).toBe(true);
  expect(sealed).not.toContain("loom-client-secret");
  const auth = h.urls[0]!,
    redirected = new URL(auth.searchParams.get("redirect_uri")!);
  await expect(fetch(redirected)).rejects.toThrow();
  redirected.search = new URLSearchParams({
    state: auth.searchParams.get("state")!,
    code: "loom-auth-code",
  }).toString();
  const service = h.newService();
  expect(
    await service.connect({ write: false, remote: true, authUrl: redirected.href }),
  ).toMatchObject({ ok: true, data: { account: "odysseus@example.com" } });
  expect(readGoogleGeneration(h.home), "GOOGLE_REMOTE_CONNECT_PUBLISHES_GENERATION").toMatch(
    /^[a-f0-9]{32}$/,
  );
  expect(existsSync(pendingFile)).toBe(false);
  expect(
    await service.connect({ write: false, remote: true, authUrl: redirected.href }),
  ).toMatchObject({ ok: false, error: { reason: "pending_missing" } });
  expect(h.forms).toHaveLength(1);
  expect(await service.connect({ write: false, remote: true })).toMatchObject({
    ok: true,
    data: { state: "pending" },
  });
  expect(h.urls[1]!.searchParams.get("state")).not.toBe(auth.searchParams.get("state"));
  expect(h.urls[1]!.searchParams.get("code_challenge")).not.toBe(
    auth.searchParams.get("code_challenge"),
  );
});

for (const expired of [true, false])
  test(`remote connect consumes ${expired ? "expired" : "wrong-state"} attempts`, async () => {
    const h = harness({ remote: true });
    await h.run();
    if (expired) {
      const path = join(h.home, GOOGLE_PENDING_FILE),
        opened = await openGoogleEnvelope(readFileSync(path, "utf8"), GOOGLE_TEST_KEY);
      if (!opened.ok) throw Error("fixture failed to open");
      writeFileSync(
        path,
        await sealGoogleEnvelope(
          { ...(opened.value as object), expires: GOOGLE_TEST_NOW },
          GOOGLE_TEST_KEY,
        ),
        { mode: 0o600 },
      );
    }
    const auth = h.urls[0]!,
      url = new URL(auth.searchParams.get("redirect_uri")!);
    url.search = "state=wrong&code=loom-auth-code";
    expect(
      await h.service.connect({ write: false, remote: true, authUrl: url.href }),
    ).toMatchObject({
      ok: false,
      error: { reason: expired ? "pending_expired" : "state_mismatch" },
    });
    expect(existsSync(join(h.home, GOOGLE_PENDING_FILE))).toBe(false);
    expect(h.forms).toEqual([]);
  });

const WRITE_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
/** The scope parameter an authorization URL asked for, as a sorted set. */
const asked = (url: URL) => url.searchParams.get("scope")!.split(" ").sort();

test("connect --write requests exactly the read and identity scopes plus gmail.modify and stores the grant (#5518)", async () => {
  const h = harness({ write: true, body: { scope: GOOGLE_TEST_WRITE_SCOPES.join(" ") } });
  expect(await h.run(), "CONNECT_WRITE_SUCCEEDS").toMatchObject({
    ok: true,
    operation: "connect",
    data: { account: "odysseus@example.com", scopes: GOOGLE_TEST_WRITE_SCOPES },
  });
  expect(asked(h.urls[0]!), "CONNECT_WRITE_REQUESTED_SET").toEqual(
    [...GOOGLE_TEST_SCOPES, WRITE_SCOPE].sort(),
  );
  expect(
    await readGoogleTokenFile(h.home, GOOGLE_TEST_KEY),
    "CONNECT_WRITE_STORES_GRANT",
  ).toMatchObject({ ok: true, record: { scopes: GOOGLE_TEST_WRITE_SCOPES } });
  expect(await h.service.status(), "CONNECT_WRITE_STATUS").toMatchObject({
    ok: true,
    data: { state: "available", scopes: { write: true, broader: [] } },
  });
  // Without --write, connect still asks for the read and identity scopes alone.
  const read = harness();
  expect(await read.run()).toMatchObject({ ok: true });
  expect(asked(read.urls[0]!), "CONNECT_READ_REQUESTED_SET").toEqual(
    [...GOOGLE_TEST_SCOPES].sort(),
  );
});

for (const [label, scope, reason] of [
  ["missing gmail.modify", GOOGLE_TEST_SCOPES.join(" "), "scopes_missing"],
  ["missing gmail.readonly", ["openid", "email", WRITE_SCOPE].join(" "), "scopes_missing"],
  [
    "broader than the write set",
    [...GOOGLE_TEST_WRITE_SCOPES, "https://www.googleapis.com/auth/gmail.compose"].join(" "),
    "scopes_broader",
  ],
] as const)
  test(`connect --write refuses a grant ${label} and stores nothing (#5518)`, async () => {
    const h = harness({ write: true, body: { scope } });
    const result = await h.run();
    expect(result, `CONNECT_WRITE_REFUSES ${label}`).toMatchObject({
      ok: false,
      operation: "connect",
      error: { code: "unavailable", reason },
    });
    if (label === "missing gmail.modify")
      expect(structuredClone(result), "CONNECT_WRITE_NAMES_MISSING_SCOPE").toMatchObject({
        error: { message: expect.stringContaining(WRITE_SCOPE) },
      });
    expect(existsSync(join(h.home, "token.enc")), `CONNECT_WRITE_STORES_NOTHING ${label}`).toBe(
      false,
    );
    expect(readGoogleGeneration(h.home), `CONNECT_WRITE_KEEPS_GENERATION ${label}`).toBe("legacy");
  });

test("remote connect --write keeps its requested set: finishing without --write refuses pending_changed, with it stores the grant (#5518)", async () => {
  const h = harness({
    remote: true,
    write: true,
    body: { scope: GOOGLE_TEST_WRITE_SCOPES.join(" ") },
  });
  expect(await h.run()).toMatchObject({ ok: true, data: { state: "pending" } });
  expect(asked(h.urls[0]!), "REMOTE_WRITE_REQUESTED_SET").toEqual(
    [...GOOGLE_TEST_SCOPES, WRITE_SCOPE].sort(),
  );
  expect(
    await h.service.connect({ write: false, remote: true, authUrl: redirected(h).href }),
    "REMOTE_WRITE_FINISHED_READ_ONLY",
  ).toMatchObject({ ok: false, error: { reason: "pending_changed" } });
  expect(h.forms).toEqual([]);
  expect(
    await h.service.connect({ write: true, remote: true, credentials: h.credentials }),
  ).toMatchObject({ ok: true, data: { state: "pending" } });
  expect(
    await h.service.connect({ write: true, remote: true, authUrl: redirected(h).href }),
    "REMOTE_WRITE_FINISHED",
  ).toMatchObject({ ok: true, data: { scopes: GOOGLE_TEST_WRITE_SCOPES } });
  expect(h.forms).toHaveLength(1);
});

test("Calendar scope calculation includes only the three planned read scopes", () => {
  expect(googleReadScopes(["gmail", "calendar"])).toEqual([
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events.freebusy",
    "https://www.googleapis.com/auth/calendar.events.readonly",
    "openid",
    "email",
  ]);
  expect(googleConnectScopes(["gmail", "calendar"], false), "CONNECT_SCOPES_READ").toEqual(
    googleReadScopes(["gmail", "calendar"]),
  );
  expect(googleConnectScopes(["gmail", "calendar"], true), "CONNECT_SCOPES_WRITE").toEqual([
    ...googleReadScopes(["gmail", "calendar"]),
    WRITE_SCOPE,
  ]);
});

test("connect creates a private missing home and refuses a home inside the brain before OAuth", async () => {
  const f = googleFixture();
  dispose.push(f.dispose);
  const missing = join(f.base, "new-home"),
    output: string[] = [];
  const service = createStandaloneGoogle({
    terminal: null,
    root: f.root,
    env: { ...f.env, BRAIN_GOOGLE_HOME: missing },
    stderr: (line) => output.push(line),
  });
  expect(
    await service.connect({ write: false, remote: true, credentials: f.credentials }),
  ).toMatchObject({ ok: true, data: { state: "pending", home: missing } });
  expect(statSync(missing).mode & 0o777).toBe(0o700);
  expect(output).toHaveLength(1);
  const unsafe = createStandaloneGoogle({
    terminal: null,
    root: f.root,
    env: { ...f.env, BRAIN_GOOGLE_HOME: join(f.root, "google") },
    stderr: (line) => output.push(line),
  });
  expect(
    await unsafe.connect({ write: false, remote: true, credentials: f.credentials }),
  ).toMatchObject({ ok: false, error: { reason: "home_inside_brain" } });
  expect(output).toHaveLength(1);
  expect(existsSync(join(f.root, "google"))).toBe(false);
});

test("remote completion refuses another redirect origin and consumes the attempt", async () => {
  const h = harness({ remote: true });
  await h.run();
  const url = new URL("http://127.0.0.1:1/");
  url.search = new URLSearchParams({
    state: h.urls[0]!.searchParams.get("state")!,
    code: "loom-auth-code",
  }).toString();
  expect(await h.service.connect({ write: false, remote: true, authUrl: url.href })).toMatchObject({
    ok: false,
    error: { reason: "redirect_invalid" },
  });
  expect(h.forms).toEqual([]);
  expect(existsSync(join(h.home, GOOGLE_PENDING_FILE))).toBe(false);
});

test("remote completion refuses a changed account and a pending record from the token domain", async () => {
  const h = harness({ remote: true });
  await h.run();
  const auth = h.urls[0]!,
    url = new URL(auth.searchParams.get("redirect_uri")!);
  url.search = new URLSearchParams({
    state: auth.searchParams.get("state")!,
    code: "loom-auth-code",
  }).toString();
  expect(
    await h.service.connect({
      write: false,
      remote: true,
      address: "penelope@example.com",
      authUrl: url.href,
    }),
  ).toMatchObject({ ok: false, error: { reason: "pending_changed" } });
  await h.token();
  writeFileSync(join(h.home, GOOGLE_PENDING_FILE), readFileSync(join(h.home, "token.enc")), {
    mode: 0o600,
  });
  expect(await h.service.connect({ write: false, remote: true, authUrl: url.href })).toMatchObject({
    ok: false,
    error: { reason: "pending_invalid" },
  });
  expect(h.forms).toEqual([]);
});

test("remote completion refuses a non-private pending file and consumes it", async () => {
  const h = harness({ remote: true });
  await h.run();
  const auth = h.urls[0]!,
    url = new URL(auth.searchParams.get("redirect_uri")!);
  url.search = new URLSearchParams({
    state: auth.searchParams.get("state")!,
    code: "loom-auth-code",
  }).toString();
  const pending = join(h.home, GOOGLE_PENDING_FILE);
  chmodSync(pending, 0o640);
  expect(await h.service.connect({ write: false, remote: true, authUrl: url.href })).toMatchObject({
    ok: false,
    error: { reason: "pending_invalid" },
  });
  expect(h.forms).toEqual([]);
  expect(existsSync(pending)).toBe(false);
});

function redirected(h: ReturnType<typeof harness>) {
  const auth = h.urls.at(-1)!,
    url = new URL(auth.searchParams.get("redirect_uri")!);
  url.search = new URLSearchParams({
    state: auth.searchParams.get("state")!,
    code: "loom-auth-code",
  }).toString();
  return url;
}
/** The redirected URL as zsh's url-quote-magic pastes it: a backslash before each `?`, `=` and `&`. */
const shellEscaped = (url: URL) => url.href.replace(/[?=&]/g, "\\$&");

test("remote completion finishes from a redirect pasted with a shell escape before each ?, = and &", async () => {
  const h = harness({ remote: true });
  await h.run();
  const escaped = shellEscaped(redirected(h));
  expect(escaped, "GOOGLE_ESCAPED_PASTE_FIXTURE").toMatch(
    /^http:\/\/127\.0\.0\.1:\d+\/\\\?state\\=[\w-]+\\&code\\=loom-auth-code$/,
  );
  expect(
    await h.service.connect({ write: false, remote: true, authUrl: escaped }),
    "GOOGLE_ESCAPED_AUTH_URL_CONNECTS",
  ).toMatchObject({ ok: true, data: { account: "odysseus@example.com" } });
  expect(
    h.forms.map((form) => form.get("code")),
    "GOOGLE_ESCAPED_AUTH_URL_EXCHANGES_CODE",
  ).toEqual(["loom-auth-code"]);
  expect(existsSync(join(h.home, GOOGLE_PENDING_FILE))).toBe(false);
});
for (const [label, change, reason] of [
  [
    "duplicate state",
    (url: URL) => url.searchParams.append("state", url.searchParams.get("state")!),
    "state_mismatch",
  ],
  [
    "duplicate code",
    (url: URL) => url.searchParams.append("code", "loom-second-code"),
    "code_missing",
  ],
  [
    "wrong path",
    (url: URL) => {
      url.pathname = "/loom";
    },
    "redirect_invalid",
  ],
  [
    "hash",
    (url: URL) => {
      url.hash = "loom";
    },
    "redirect_invalid",
  ],
  [
    "userinfo",
    (url: URL) => {
      url.username = "odysseus";
    },
    "redirect_invalid",
  ],
  [
    "password",
    (url: URL) => {
      url.password = "loom";
    },
    "redirect_invalid",
  ],
] as const)
  for (const escaped of [false, true])
    test(`remote completion refuses ${label}${escaped ? " pasted with shell escapes" : ""} before exchange`, async () => {
      const h = harness({ remote: true });
      await h.run();
      const url = redirected(h);
      change(url);
      const authUrl = escaped ? shellEscaped(url) : url.href;
      if (escaped) expect(authUrl, "GOOGLE_ESCAPED_REFUSAL_FIXTURE").toContain("\\?");
      expect(
        await h.service.connect({ write: false, remote: true, authUrl }),
        escaped ? "GOOGLE_ESCAPED_PASTE_STILL_REFUSES" : "GOOGLE_REMOTE_REDIRECT_REFUSES",
      ).toMatchObject({ ok: false, error: { reason } });
      expect(h.forms).toEqual([]);
      expect(existsSync(join(h.home, GOOGLE_PENDING_FILE))).toBe(false);
    });

for (const kind of ["symlink", "oversized", "owner"] as const)
  test(`remote completion refuses a ${kind} pending file`, async () => {
    const h = harness({ remote: true });
    await h.run();
    const path = join(h.home, GOOGLE_PENDING_FILE),
      original = readFileSync(path, "utf8");
    if (kind === "symlink") {
      renameSync(path, `${path}.saved`);
      symlinkSync(`${path}.saved`, path);
    }
    if (kind === "oversized") writeFileSync(path, original + " ".repeat(64 * 1024));
    // Exercise the real read against a foreign-owner stat without requiring chown/root.
    const fstat = fs.fstatSync;
    const foreignStat = ((...args: Parameters<typeof fstat>) => {
      const st = fstat(...args);
      st.uid = typeof st.uid === "bigint" ? st.uid + 1n : st.uid + 1;
      return st;
    }) as typeof fstat;
    const spy =
      kind === "owner" ? spyOn(fs, "fstatSync").mockImplementation(foreignStat) : undefined;
    try {
      expect(
        await h.service.connect({ write: false, remote: true, authUrl: redirected(h).href }),
      ).toMatchObject({ ok: false, error: { reason: "pending_invalid" } });
      if (spy) expect(spy).toHaveBeenCalled();
    } finally {
      spy?.mockRestore();
    }
    expect(h.forms).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

for (const change of ["missing", "extra"] as const)
  test(`remote completion refuses ${change} pending scopes`, async () => {
    const h = harness({ remote: true });
    await h.run();
    const path = join(h.home, GOOGLE_PENDING_FILE),
      opened = await openGoogleEnvelope(readFileSync(path, "utf8"), GOOGLE_TEST_KEY);
    if (!opened.ok) throw Error("fixture failed to open");
    const scopes =
      change === "missing"
        ? GOOGLE_TEST_SCOPES.slice(1)
        : [...GOOGLE_TEST_SCOPES, "https://www.googleapis.com/auth/calendar.events.readonly"];
    writeFileSync(
      path,
      await sealGoogleEnvelope({ ...(opened.value as object), scopes }, GOOGLE_TEST_KEY),
    );
    expect(
      await h.service.connect({ write: false, remote: true, authUrl: redirected(h).href }),
    ).toMatchObject({ ok: false, error: { reason: "pending_changed" } });
    expect(h.forms).toEqual([]);
  });

test("connect loopback ignores favicon, bare-root and unparsable probes before the redirect", async () => {
  const h = harness({ probes: true });
  expect(await h.run()).toMatchObject({ ok: true });
  expect(h.forms).toHaveLength(1);
});

test("connect loopback watchdog reports oauth_timeout and closes the listener", async () => {
  const f = googleFixture();
  dispose.push(f.dispose);
  let url: URL | undefined,
    exchanges = 0;
  // Capture the real listener for teardown even if the close guard is mutated.
  const listen = Server.prototype.listen,
    servers: Server[] = [];
  const spy = spyOn(Server.prototype, "listen").mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    servers.push(this);
    return Reflect.apply(listen, this, args);
  });
  const service = f.service({
    oauth: {
      timeoutMs: 10,
      fetch: async () => {
        exchanges++;
        throw Error("unexpected exchange");
      },
    },
    stderr: (line) => {
      url = new URL(line);
    },
  });
  try {
    expect(
      await service.connect({ write: false, remote: false, credentials: f.credentials }),
    ).toMatchObject({ ok: false, error: { reason: "oauth_timeout" } });
    expect(exchanges).toBe(0);
    await expect(fetch(url!.searchParams.get("redirect_uri")!)).rejects.toThrow();
  } finally {
    spy.mockRestore();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("host connect uses the server key guidance and never creates a missing host home", async () => {
  const f = googleFixture();
  dispose.push(f.dispose);
  for (const key of ["", "short"]) {
    const service = f.service({
      env: { ...f.env, BRAIN_UI_GOOGLE_HOME: f.home, BRAIN_UI_GOOGLE_TOKEN_KEY: key },
    });
    const result = await service.connect({
      write: false,
      remote: true,
      credentials: f.credentials,
    });
    expect(structuredClone(result)).toMatchObject({
      ok: false,
      error: {
        reason: key ? "token_key_short" : "token_key_unset",
        message: expect.stringContaining("same BRAIN_UI_GOOGLE_TOKEN_KEY"),
      },
    });
    expect(JSON.stringify(result)).toContain("token_key_mismatch");
    expect(JSON.stringify(result)).not.toContain("openssl");
  }
  const missing = join(f.base, "missing-host");
  const result = await f
    .service({
      env: { ...f.env, BRAIN_UI_GOOGLE_HOME: missing, BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY },
    })
    .connect({ write: false, remote: true, credentials: f.credentials });
  expect(result).toMatchObject({
    ok: false,
    error: { reason: "home_missing", message: expect.stringContaining("before the server boots") },
  });
  expect(existsSync(missing)).toBe(false);
});

for (const code of [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "loom-secret-error",
])
  test(`connect exchange reports only allowed error code ${code}`, async () => {
    const h = harness({
      status: 400,
      body: {
        error: code,
        error_description: "loom-secret-description",
        other: "loom-other-secret",
      },
    });
    const result = await h.run();
    expect(result).toMatchObject({ ok: false, error: { reason: "exchange_failed" } });
    if (code === "loom-secret-error") expect(JSON.stringify(result)).not.toContain(code);
    else
      expect(structuredClone(result)).toMatchObject({
        error: { message: expect.stringContaining(`(${code})`) },
      });
    for (const secret of [
      "loom-secret-description",
      "loom-other-secret",
      "loom-refresh-token",
      "loom-access-token",
    ])
      expect(h.output.join("\n")).not.toContain(secret);
  });

for (const [shape, response] of [
  ["no body", () => new Response(null, { status: 400 })],
  [
    "an oversized body",
    () =>
      new Response(JSON.stringify({ error: "invalid_grant", padding: "loom".repeat(20 * 1024) }), {
        status: 400,
      }),
  ],
] as const)
  test(`connect exchange refused with ${shape} stays exchange_failed and names no code`, async () => {
    const h = harness({ exchange: response });
    const result = await h.run();
    expect(result).toMatchObject({ ok: false, error: { reason: "exchange_failed" } });
    expect(JSON.stringify(result)).not.toContain("invalid_grant");
  });

test("connect invalid address is invalid_input before OAuth", async () => {
  const h = harness({ remote: true });
  expect(
    await h.service.connect({
      write: false,
      remote: true,
      address: "Odysseus <odysseus@example.com>",
      credentials: h.credentials,
    }),
  ).toMatchObject({ ok: false, error: { code: "invalid_input", reason: "account_invalid" } });
  expect(h.forms).toEqual([]);
  expect(h.urls).toEqual([]);
});

test("connect clears a kept revocation, so the new grant is not restricted, and refuses before storing when it cannot (#5124)", async () => {
  const h = harness();
  expect(await h.run()).toMatchObject({ ok: true });
  // Google refused the old grant, and a record that cannot be read restricts whatever grant the file holds.
  writeFileSync(join(h.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
  expect(await h.service.status(), "GOOGLE_RECORD_RESTRICTS_BEFORE").toMatchObject({
    ok: true,
    data: { reason: "revoked", revocation: { cause: "record_unreadable" } },
  });
  expect(await h.run(), "GOOGLE_RECONNECTED").toMatchObject({ ok: true });
  expect(
    existsSync(join(h.home, GOOGLE_REVOCATION_FILE)),
    "GOOGLE_CONNECT_CLEARS_THE_REVOCATION",
  ).toBe(false);
  expect(await h.service.status(), "GOOGLE_NEW_GRANT_UNRESTRICTED").toMatchObject({
    ok: true,
    data: { state: "available", revocation: null },
  });
  // A record connect cannot remove: removed only once the new token is stored, it stays and restricts, and the owner is told how to repair it.
  fs.mkdirSync(join(h.home, GOOGLE_REVOCATION_FILE));
  const stuck = await h.run();
  expect(stuck, "GOOGLE_CONNECT_REFUSES_A_STUCK_RECORD").toMatchObject({
    ok: false,
    error: { reason: "revocation_record" },
  });
  const told = stuck.ok ? "" : stuck.error.message;
  expect(told, "GOOGLE_STUCK_RECORD_NAMES_THE_FILE").toContain("revocation.json");
  expect(told, "GOOGLE_STUCK_RECORD_SAYS_THE_TOKEN_WAS_STORED").toContain(
    "The new token was stored",
  );
  expect(await h.newService().status(), "GOOGLE_STUCK_RECORD_STILL_RESTRICTS").toMatchObject({
    ok: true,
    data: { reason: "revoked", revocation: { cause: "record_unreadable" } },
  });
});

test("connect ends a kept disconnect, so Google opens again, and Google stays closed when it cannot remove the record (#5571)", async () => {
  const h = harness();
  expect(await h.run()).toMatchObject({ ok: true });
  writeGoogleDisconnectIntent(
    h.home,
    { connection: null, phase: "ended", cause: null },
    new Date("2026-07-12T09:30:00Z"),
  );
  expect(await h.service.status(), "GOOGLE_DISCONNECT_RESTRICTS_BEFORE").toMatchObject({
    ok: true,
    data: { reason: "disconnected", disconnect: { phase: "ended" } },
  });
  expect(await h.run(), "GOOGLE_RECONNECTED_AFTER_DISCONNECT").toMatchObject({ ok: true });
  expect(
    existsSync(join(h.home, GOOGLE_DISCONNECT_FILE)),
    "GOOGLE_CONNECT_CLEARS_THE_DISCONNECT",
  ).toBe(false);
  expect(await h.service.status(), "GOOGLE_CONNECT_OPENS_GOOGLE_AGAIN").toMatchObject({
    ok: true,
    data: { state: "available", disconnect: null },
  });
  // A record connect cannot remove: removed only once the new connection is published, it stays and keeps Google closed, and the
  // owner is told what was stored and how to repair it.
  fs.mkdirSync(join(h.home, GOOGLE_DISCONNECT_FILE));
  expect(structuredClone(await h.run()), "GOOGLE_CONNECT_REFUSES_A_STUCK_DISCONNECT").toMatchObject(
    {
      ok: false,
      error: {
        reason: "disconnect_record",
        message: expect.stringContaining("The new token was stored"),
      },
    },
  );
  expect(await h.newService().status(), "GOOGLE_STUCK_DISCONNECT_STAYS_CLOSED").toMatchObject({
    ok: true,
    data: { reason: "disconnected" },
  });
});

/**
 * The step of connect a test makes fail: storing the token, publishing the new connection marker, or removing the kept
 * disconnect, the last step. Restored by the caller.
 */
function failAt(home: string, step: "token" | "marker" | "removal") {
  const rename = fs.renameSync,
    unlink = fs.unlinkSync;
  if (step === "removal")
    return spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (path === join(home, GOOGLE_DISCONNECT_FILE))
        throw Object.assign(new Error("the loom holds it"), { code: "EACCES" });
      return unlink(path);
    });
  return spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (step === "token" && to === join(home, "token.enc"))
      throw new Error("the loom cannot store the token");
    if (
      step === "marker" &&
      to === join(home, GOOGLE_GENERATION_FILE) &&
      readFileSync(from, "utf8") !== "connecting\n"
    )
      throw new Error("the loom cannot mark it");
    return rename(from, to);
  });
}
/** What a later `brain google status` says, in the standalone home and as the host's home. */
async function reasons(h: ReturnType<typeof harness>) {
  const standalone = createStandaloneGoogle({ root: h.root, env: h.env, terminal: null });
  const host = createStandaloneGoogle({
    root: h.root,
    env: { ...h.env, BRAIN_UI_GOOGLE_HOME: h.home, BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY },
    terminal: null,
  });
  return Promise.all(
    [standalone.status(), host.status()].map(async (pending) => {
      const envelope = await pending;
      return envelope.ok
        ? (envelope.data as { reason: string | null }).reason
        : envelope.error.reason;
    }),
  );
}
const OLD_GRANT = "1//the-suitors-kept-this-grant";

for (const step of ["token", "marker", "removal"] as const)
  test(`connect over a kept disconnect that fails at the ${step} leaves every later command refusing, and the next connect opens Google (#5571)`, async () => {
    const h = harness();
    // A disconnect whose token file could not be removed: the old grant is still in the home, closed by the kept records alone.
    await h.token({ refreshToken: OLD_GRANT });
    writeFileSync(join(h.home, GOOGLE_GENERATION_FILE), "22222222222222222222222222222222\n", {
      mode: 0o600,
    });
    writeGoogleRevocation(
      h.home,
      { ...GOOGLE_TEST_RECORD, refreshToken: OLD_GRANT },
      new Date("2026-07-12T09:20:00Z"),
    );
    writeGoogleDisconnectIntent(
      h.home,
      {
        connection: "22222222222222222222222222222222",
        phase: "ended",
        cause: "token_not_removed",
      },
      new Date("2026-07-12T09:30:00Z"),
    );
    expect(await reasons(h), "GOOGLE_KEPT_DISCONNECT_CONTROL").toEqual([
      "disconnected",
      "disconnected",
    ]);
    const spy = failAt(h.home, step);
    dispose.push(() => spy.mockRestore());
    const failed = structuredClone(await h.run());
    spy.mockRestore();
    expect(failed, `GOOGLE_${step.toUpperCase()}_FAILURE_REFUSED`).toMatchObject({
      ok: false,
      error: { reason: step === "removal" ? "disconnect_record" : "connect_failed" },
    });
    expect(await reasons(h), `GOOGLE_${step.toUpperCase()}_FAILURE_STAYS_CLOSED`).toEqual([
      "disconnected",
      "disconnected",
    ]);
    const stored = await readGoogleTokenFile(h.home, GOOGLE_TEST_KEY);
    expect(
      stored.ok && stored.record.refreshToken,
      `GOOGLE_${step.toUpperCase()}_FAILURE_TOKEN`,
    ).toBe(step === "token" ? OLD_GRANT : "loom-refresh-token");
    // The revocation goes only once the new connection is published; the disconnect, last of all.
    expect(
      [
        existsSync(join(h.home, GOOGLE_REVOCATION_FILE)),
        existsSync(join(h.home, GOOGLE_DISCONNECT_FILE)),
      ],
      `GOOGLE_${step.toUpperCase()}_FAILURE_KEEPS_THE_RECORDS`,
    ).toEqual([step !== "removal", true]);
    // Another connect completes it.
    expect(await h.run(), `GOOGLE_${step.toUpperCase()}_FAILURE_NEXT_CONNECT`).toMatchObject({
      ok: true,
    });
    expect(
      [
        existsSync(join(h.home, GOOGLE_REVOCATION_FILE)),
        existsSync(join(h.home, GOOGLE_DISCONNECT_FILE)),
      ],
      `GOOGLE_${step.toUpperCase()}_FAILURE_NEXT_CONNECT_CLEARS`,
    ).toEqual([false, false]);
    expect(await reasons(h), `GOOGLE_${step.toUpperCase()}_FAILURE_NEXT_CONNECT_OPENS`).toEqual([
      null,
      null,
    ]);
  });

test("connect whose token cannot be stored keeps the old grant's revocation, so Google's refusal of it stays in force (#5571)", async () => {
  const h = harness();
  await h.token({ refreshToken: OLD_GRANT });
  writeGoogleRevocation(
    h.home,
    { ...GOOGLE_TEST_RECORD, refreshToken: OLD_GRANT },
    new Date("2026-07-12T09:20:00Z"),
  );
  expect(await reasons(h), "GOOGLE_REVOKED_GRANT_CONTROL").toEqual(["revoked", "revoked"]);
  const spy = failAt(h.home, "token");
  dispose.push(() => spy.mockRestore());
  expect(await h.run(), "GOOGLE_TOKEN_FAILURE_OVER_A_REVOCATION").toMatchObject({
    ok: false,
    error: { reason: "connect_failed" },
  });
  spy.mockRestore();
  expect(await reasons(h), "GOOGLE_TOKEN_FAILURE_OLD_GRANT_STAYS_REVOKED").toEqual([
    "revoked",
    "revoked",
  ]);
});

/** A `brain google` read in the home, against transports that count what they are sent and answer nothing. */
async function refusedRead(h: ReturnType<typeof harness>) {
  const sent: string[] = [];
  const service = createStandaloneGoogle({
    root: h.root,
    env: h.env,
    terminal: null,
    fetch: async (url) => {
      sent.push(String(url));
      throw new Error("the loom sends nothing");
    },
    tokenFetch: async (url) => {
      sent.push(url);
      throw new Error("the loom refreshes nothing");
    },
  });
  const read = await service.read("gmail.labels.list", { target: "labels" });
  return { reason: read.ok ? null : read.error.reason, sent };
}

for (const kept of ["revocation", "nothing"] as const)
  test(`connect whose marker cannot be published with ${kept === "revocation" ? "only the old grant's revocation" : "nothing"} kept leaves every later command refusing, and the next connect opens Google (#5594)`, async () => {
    const label = kept === "revocation" ? "GOOGLE_REVOCATION_ONLY" : "GOOGLE_NOTHING_KEPT";
    const h = harness();
    await h.token({ refreshToken: OLD_GRANT });
    writeFileSync(join(h.home, GOOGLE_GENERATION_FILE), "22222222222222222222222222222222\n", {
      mode: 0o600,
    });
    // A revocation that failed earlier: Google refused the old grant, and no disconnect is kept.
    if (kept === "revocation")
      writeGoogleRevocation(
        h.home,
        { ...GOOGLE_TEST_RECORD, refreshToken: OLD_GRANT },
        new Date("2026-07-12T09:20:00Z"),
      );
    expect(await reasons(h), `${label}_CONTROL`).toEqual(
      kept === "revocation" ? ["revoked", "revoked"] : [null, null],
    );
    const spy = failAt(h.home, "marker");
    dispose.push(() => spy.mockRestore());
    expect(structuredClone(await h.run()), `${label}_MARKER_FAILURE_REFUSED`).toMatchObject({
      ok: false,
      error: { reason: "connect_failed" },
    });
    spy.mockRestore();
    // The new grant is stored and the old one's revocation no longer applies to it: the unpublished connection alone keeps Google closed.
    const stored = await readGoogleTokenFile(h.home, GOOGLE_TEST_KEY);
    expect(
      stored.ok && stored.record.refreshToken,
      `${label}_MARKER_FAILURE_NEW_TOKEN_STORED`,
    ).toBe("loom-refresh-token");
    expect(await reasons(h), `${label}_MARKER_FAILURE_STAYS_CLOSED`).toEqual([
      "connect_incomplete",
      "connect_incomplete",
    ]);
    expect(await refusedRead(h), `${label}_MARKER_FAILURE_READ_SENDS_NOTHING`).toEqual({
      reason: "connect_incomplete",
      sent: [],
    });
    // Another connect completes it.
    expect(await h.run(), `${label}_NEXT_CONNECT`).toMatchObject({ ok: true });
    expect(await reasons(h), `${label}_NEXT_CONNECT_OPENS`).toEqual([null, null]);
  });

test("connect whose home fails its check once the token is stored says the new token was stored, and Google stays closed until a connect completes (#5594)", async () => {
  const h = harness();
  await h.token({ refreshToken: OLD_GRANT });
  writeFileSync(join(h.home, GOOGLE_GENERATION_FILE), "22222222222222222222222222222222\n", {
    mode: 0o600,
  });
  // The home becomes searchable by other users right after the new token lands in it.
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === join(h.home, "token.enc")) chmodSync(h.home, 0o750);
  });
  dispose.push(() => spy.mockRestore());
  dispose.push(() => chmodSync(h.home, 0o700));
  const refused = structuredClone(await h.run());
  spy.mockRestore();
  expect(refused, "GOOGLE_PLACEMENT_AFTER_WRITE_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "home_permissions" },
  });
  const told = refused.ok ? "" : refused.error.message;
  expect(told, "GOOGLE_PLACEMENT_AFTER_WRITE_SAYS_THE_TOKEN_WAS_STORED").toContain(
    "The new token was stored",
  );
  expect(told, "GOOGLE_PLACEMENT_AFTER_WRITE_NAMES_THE_CHECK").toContain("make it mode 0700");
  const stored = await readGoogleTokenFile(h.home, GOOGLE_TEST_KEY);
  expect(stored.ok && stored.record.refreshToken, "GOOGLE_PLACEMENT_AFTER_WRITE_TOKEN").toBe(
    "loom-refresh-token",
  );
  // Repaired, the home still holds an unpublished connection: closed until a connect completes it.
  chmodSync(h.home, 0o700);
  expect(await reasons(h), "GOOGLE_PLACEMENT_AFTER_WRITE_STAYS_CLOSED").toEqual([
    "connect_incomplete",
    "connect_incomplete",
  ]);
  expect(await h.run(), "GOOGLE_PLACEMENT_AFTER_WRITE_NEXT_CONNECT").toMatchObject({ ok: true });
  expect(await reasons(h), "GOOGLE_PLACEMENT_AFTER_WRITE_NEXT_CONNECT_OPENS").toEqual([null, null]);
});
