/**
 * Disconnect and definite revocation in common (#5124; plan
 * docs/plans/google-workspace.md §10, "Disconnect, revocation and where
 * Google data lives"): revoking a grant at Google's revocation endpoint, the
 * revocation kept beside the token file, emptying a Google home, and the
 * token session's durable restriction. Offline: the endpoints are fake
 * `fetch` functions; Odysseus fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGoogleTokenReader, createGoogleTokenSession, GOOGLE_GENERATION_FILE, GOOGLE_HOME_FILES, GOOGLE_PENDING_FILE, GOOGLE_REVOCATION_FILE, GOOGLE_REVOKE_ENDPOINT, GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_TOKEN_FILE, googleGrantDigest, googleHomePurgeNames, GoogleTokenError, purgeGoogleHome, readGoogleRevocation, removeGoogleRevocation, revokeGoogleGrant,
  writeGoogleRevocation, writeGoogleTokenFile, type GoogleTokenEvent, type GoogleTokenFetch, type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";

const REFRESH = "1//odysseus-refresh-marker-ithaca-loom-0412";
const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1, clientId: "ithaca-client.apps.example.com", clientSecret: "GOCSPX-telemachus-client-secret",
  refreshToken: REFRESH, account: { email: "odysseus@example.com", subject: "110248495921238986420" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"], connectedAt: "2026-07-12T09:00:00.000Z", ...overrides,
});
const AT = new Date("2026-07-12T09:30:00.000Z");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { try { chmodSync(root, 0o700); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); } });
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "odysseus-google-disconnect-"));
  roots.push(root);
  chmodSync(root, 0o700);
  return root;
}

/** A fake OAuth endpoint: records each call, answers the next scripted response. */
function endpoint(...answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; form: URLSearchParams; init: RequestInit }[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push({ url, form: new URLSearchParams(String(init.body)), init });
    const answer = answers.shift();
    if (!answer) throw new Error("no scripted answer");
    return answer();
  };
  return { fetch, calls };
}

describe("revoking a grant at Google", () => {
  test("google revoke: a 200 revokes; the refresh token alone is posted to the revocation endpoint, never a client secret", async () => {
    const google = endpoint(() => new Response(null, { status: 200 }));
    expect(await revokeGoogleGrant(record(), { fetch: google.fetch }), "GOOGLE_REVOKED").toEqual({ ok: true, state: "revoked" });
    expect(google.calls.map(call => call.url), "GOOGLE_REVOKE_ENDPOINT_ONLY").toEqual([GOOGLE_REVOKE_ENDPOINT]);
    expect(Object.fromEntries(google.calls[0]!.form), "GOOGLE_REVOKE_SENDS_THE_REFRESH_TOKEN_ONLY").toEqual({ token: REFRESH });
    expect(google.calls[0]!.init, "GOOGLE_REVOKE_IS_A_FORM_POST_THAT_FOLLOWS_NO_REDIRECT").toMatchObject({ method: "POST", redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" } });
  });

  test("google revoke: a 400 naming invalid_token is nothing left to revoke; any other answer, a 5xx, a 429 or a network failure fails", async () => {
    const answer = async (response: () => Response | Promise<Response>) => revokeGoogleGrant(record(), { fetch: endpoint(response).fetch });
    expect(await answer(() => Response.json({ error: "invalid_token", error_description: "Calypso kept it" }, { status: 400 })), "GOOGLE_ALREADY_INVALID")
      .toEqual({ ok: true, state: "already_invalid" });
    expect(await answer(() => Response.json({ error: "invalid_request" }, { status: 400 })), "GOOGLE_OTHER_400_REFUSED").toEqual({ ok: false, reason: "revoke_refused" });
    expect(await answer(() => new Response("not json", { status: 400 })), "GOOGLE_UNREADABLE_400_REFUSED").toEqual({ ok: false, reason: "revoke_refused" });
    expect(await answer(() => Response.json({ error: "invalid_token" }, { status: 401 })), "GOOGLE_401_REFUSED").toEqual({ ok: false, reason: "revoke_refused" });
    expect(await answer(() => new Response(null, { status: 503 })), "GOOGLE_5XX_UNAVAILABLE").toEqual({ ok: false, reason: "revoke_unavailable" });
    expect(await answer(() => new Response(null, { status: 429 })), "GOOGLE_429_UNAVAILABLE").toEqual({ ok: false, reason: "revoke_unavailable" });
    expect(await answer(() => { throw new Error("the wine-dark sea"); }), "GOOGLE_NETWORK_UNAVAILABLE").toEqual({ ok: false, reason: "revoke_unavailable" });
    const slow = await revokeGoogleGrant(record(), { timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))) });
    expect(slow, "GOOGLE_TIMEOUT_UNAVAILABLE").toEqual({ ok: false, reason: "revoke_unavailable" });
  });
});

describe("the revocation kept beside the token file", () => {
  test("google revocation record: written 0600 for the grant, read back for it, other grants are not restricted, and removal leaves none", () => {
    const dir = home();
    expect(readGoogleRevocation(dir, record()), "GOOGLE_NO_RECORD").toEqual({ state: "none" });
    writeGoogleRevocation(dir, record(), AT);
    expect(statSync(join(dir, GOOGLE_REVOCATION_FILE)).mode & 0o777, "GOOGLE_RECORD_0600").toBe(0o600);
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_READ_BACK").toEqual({ state: "revoked", revocation: { at: AT.toISOString(), cause: "refresh_refused" } });
    // A reconnect replaced the grant: another refresh token, or another client.
    expect(readGoogleRevocation(dir, record({ refreshToken: "1//telemachus-new-grant" })), "GOOGLE_RECORD_OTHER_GRANT").toEqual({ state: "other_grant" });
    expect(readGoogleRevocation(dir, record({ clientId: "pylos-client" })), "GOOGLE_RECORD_OTHER_CLIENT").toEqual({ state: "other_grant" });
    const text = readFileSync(join(dir, GOOGLE_REVOCATION_FILE), "utf8");
    expect(text.includes(REFRESH), "GOOGLE_RECORD_HOLDS_NO_TOKEN").toBe(false);
    expect(JSON.parse(text).grant, "GOOGLE_RECORD_NAMES_THE_GRANT_BY_DIGEST").toBe(googleGrantDigest(record()));
    expect(readdirSync(dir), "GOOGLE_RECORD_LEAVES_NO_TEMPORARY").toEqual([GOOGLE_REVOCATION_FILE]);
    removeGoogleRevocation(dir);
    removeGoogleRevocation(dir);
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_REMOVED").toEqual({ state: "none" });
  });

  test("google revocation record: one that cannot be read, is malformed, is a link or a directory is unknown, which is never clean", () => {
    const dir = home(), path = join(dir, GOOGLE_REVOCATION_FILE);
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    const valid = { kind: "google-revocation-v1", grant: googleGrantDigest(record()), at: AT.toISOString(), cause: "refresh_refused" };
    const rows: [string, () => void][] = [
      ["not json", () => writeFileSync(path, "Odysseus was here")],
      ["another shape", () => writeFileSync(path, JSON.stringify({ ...valid, extra: 1 }))],
      ["another cause", () => writeFileSync(path, JSON.stringify({ ...valid, cause: "clock" }))],
      ["oversized", () => writeFileSync(path, "x".repeat(8192))],
      ["a link", () => { writeGoogleRevocation(join(dir, "elsewhere"), record(), AT); symlinkSync(join(dir, "elsewhere", GOOGLE_REVOCATION_FILE), path); }],
      ["a directory", () => mkdirSync(path)],
    ];
    for (const [name, prepare] of rows) {
      rmSync(path, { recursive: true, force: true });
      prepare();
      expect(readGoogleRevocation(dir, record()), `GOOGLE_RECORD_UNKNOWN: ${name}`).toEqual({ state: "unknown" });
    }
    // The control: the same file, well formed, reads as revoked.
    rmSync(path, { recursive: true, force: true });
    writeFileSync(path, JSON.stringify(valid));
    expect(readGoogleRevocation(dir, record()), "GOOGLE_RECORD_UNKNOWN_CONTROL").toMatchObject({ state: "revoked" });
  });
});

describe("emptying a Google home", () => {
  test("google home purge: the token file first, then every file connect and the session leave, and nothing else", () => {
    const dir = home();
    for (const name of [...GOOGLE_HOME_FILES, ".token.enc.0123456789abcdef.tmp", ".connect-0123456789abcdef01234567.used", ".generation-0123456789abcdef01234567.tmp",
      ".revocation-0123456789abcdef01234567.tmp", "ithaca-notes.txt", ".hidden-by-penelope"]) writeFileSync(join(dir, name), "sealed");
    mkdirSync(join(dir, "loom"));
    const planned = googleHomePurgeNames(dir);
    const purged = purgeGoogleHome(dir);
    expect(purged.token, "GOOGLE_PURGE_TOKEN_REMOVED").toBe("removed");
    expect(purged.removed[0], "GOOGLE_PURGE_TOKEN_FIRST").toBe(GOOGLE_TOKEN_FILE);
    expect(purged.removed, "GOOGLE_PURGE_REMOVES_WHAT_IT_PLANNED").toEqual(planned);
    expect(purged.removed.slice(0, 4), "GOOGLE_PURGE_KNOWN_FILES").toEqual([GOOGLE_TOKEN_FILE, GOOGLE_PENDING_FILE, GOOGLE_GENERATION_FILE, GOOGLE_REVOCATION_FILE]);
    expect(purged.removed, "GOOGLE_PURGE_LEFTOVERS").toHaveLength(8);
    expect(readdirSync(dir).sort(), "GOOGLE_PURGE_LEAVES_OTHER_ENTRIES").toEqual([".hidden-by-penelope", "ithaca-notes.txt", "loom"]);
    expect(purged.failed, "GOOGLE_PURGE_NOTHING_FAILED").toEqual([]);
    expect(purgeGoogleHome(dir), "GOOGLE_PURGE_AGAIN_FINDS_NOTHING").toEqual({ token: "absent", removed: [], failed: [] });
    expect(purgeGoogleHome(join(dir, "never-made")), "GOOGLE_PURGE_MISSING_HOME").toEqual({ token: "absent", removed: [], failed: [] });
  });

  test("google home purge: a file it cannot remove is reported with its code, and the rest is still removed", () => {
    const dir = home();
    for (const name of GOOGLE_HOME_FILES) writeFileSync(join(dir, name), "sealed");
    // A directory where the generation file belongs: unlink refuses it.
    rmSync(join(dir, GOOGLE_GENERATION_FILE));
    mkdirSync(join(dir, GOOGLE_GENERATION_FILE));
    const purged = purgeGoogleHome(dir);
    expect(purged.token, "GOOGLE_PURGE_TOKEN_STILL_REMOVED").toBe("removed");
    expect(purged.failed.map(entry => entry.name), "GOOGLE_PURGE_FAILURE_REPORTED").toEqual([GOOGLE_GENERATION_FILE]);
    expect(purged.failed[0]!.code, "GOOGLE_PURGE_FAILURE_HAS_A_CODE").toMatch(/^E[A-Z]+$/);
    expect(existsSync(join(dir, GOOGLE_REVOCATION_FILE)), "GOOGLE_PURGE_CONTINUES_PAST_A_FAILURE").toBe(false);
  });
});

describe("the token session's durable restriction", () => {
  const granted = () => Response.json({ access_token: "ya29.odysseus", expires_in: 3599, token_type: "Bearer" });
  const refusedGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const signal = () => new AbortController().signal;
  const failure = (pending: Promise<unknown>) => pending.then(() => "resolved", (error: unknown) => error instanceof GoogleTokenError ? error.reason : String(error));

  test("google session: a refused refresh of the file's grant is handed to persistRevocation once; a later session that loads it as revoked never asks Google", async () => {
    const kept: GoogleTokenRecord[] = [];
    const google = endpoint(refusedGrant);
    const first = createGoogleTokenSession({ load: async () => ({ ok: true, record: record() }), fetch: google.fetch, persistRevocation: value => { kept.push(value); } });
    expect(await failure(first.accessToken(signal())), "GOOGLE_REFUSED").toBe("revoked");
    expect(kept.map(value => value.refreshToken), "GOOGLE_REFUSAL_KEPT_FOR_THE_FILE_GRANT").toEqual([REFRESH]);
    expect(await failure(first.accessToken(signal())), "GOOGLE_STAYS_REFUSED").toBe("revoked");
    expect(kept, "GOOGLE_KEPT_ONCE").toHaveLength(1);
    // After a restart: the load reports the kept refusal.
    const none = endpoint();
    const second = createGoogleTokenSession({ load: async () => ({ ok: true, record: record(), revoked: true }), fetch: none.fetch });
    expect(await failure(second.accessToken(signal())), "GOOGLE_RESTART_RESTRICTED").toBe("revoked");
    expect(await second.onInvalidToken(signal()), "GOOGLE_RESTART_INVALID_TOKEN_IS_REVOKED").toBe(true);
    expect(second.revoked(record()), "GOOGLE_RESTART_REPORTS_REVOKED").toBe(true);
    expect(none.calls, "GOOGLE_RESTART_NO_GOOGLE_CALL").toEqual([]);
    // Another grant in the file (a reconnect) is not restricted by it.
    const third = createGoogleTokenSession({ load: async () => ({ ok: true, record: record({ refreshToken: "1//telemachus-new-grant" }) }), fetch: endpoint(granted).fetch });
    expect(await third.accessToken(signal()), "GOOGLE_RECONNECT_UNRESTRICTED").toBe("ya29.odysseus");
  });

  test("google session: a refusal that could not be kept is reported once and kept on the grant's next load", async () => {
    const events: GoogleTokenEvent["kind"][] = [];
    let fail = true;
    const kept: string[] = [];
    const session = createGoogleTokenSession({ load: async () => ({ ok: true, record: record() }), fetch: endpoint(refusedGrant).fetch,
      persistRevocation: value => { if (fail) throw new Error("the home is read-only"); kept.push(value.refreshToken); }, report: event => events.push(event.kind) });
    expect(await failure(session.accessToken(signal())), "GOOGLE_REFUSED").toBe("revoked");
    expect(await failure(session.accessToken(signal())), "GOOGLE_STILL_REFUSED_IN_MEMORY").toBe("revoked");
    expect(events.filter(kind => kind === "revocation_unsaved"), "GOOGLE_UNSAVED_REPORTED_ONCE").toHaveLength(1);
    expect(kept, "GOOGLE_NOTHING_KEPT_WHILE_FAILING").toEqual([]);
    fail = false;
    expect(await failure(session.accessToken(signal())), "GOOGLE_REFUSED_AGAIN").toBe("revoked");
    expect(kept, "GOOGLE_KEPT_ON_A_LATER_LOAD").toEqual([REFRESH]);
  });

  test("google session: a refusal of a grant the file no longer holds is never kept", async () => {
    let current = record();
    const kept: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const google: GoogleTokenFetch = async url => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      await held;
      return refusedGrant();
    };
    const session = createGoogleTokenSession({ load: async () => ({ ok: true, record: current }), fetch: google, persistRevocation: value => { kept.push(value.refreshToken); } });
    const pending = failure(session.accessToken(signal()));
    await Bun.sleep(5);
    // Reconnected while the old grant's refresh was in flight: the next load sees the new grant.
    current = record({ refreshToken: "1//telemachus-new-grant" });
    const after = failure(session.onInvalidToken(signal()));
    await Bun.sleep(5);
    release();
    await Promise.all([pending, after]);
    expect(kept.includes(REFRESH), "GOOGLE_OBSOLETE_GRANT_NOT_KEPT").toBe(false);
    expect(kept, "GOOGLE_CURRENT_GRANT_KEPT_CONTROL").toEqual(["1//telemachus-new-grant"]);
  });

  test("google session: a refresh still in flight when forget runs stores nothing and hands out no token", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const forms: URLSearchParams[] = [];
    const google: GoogleTokenFetch = async (url, init) => {
      if (url !== GOOGLE_TOKEN_ENDPOINT) throw new Error("unexpected endpoint");
      forms.push(new URLSearchParams(String(init.body)));
      if (forms.length > 1) return granted();
      await held;
      // Google answers after the disconnect, with a new refresh token too.
      return Response.json({ access_token: "ya29.after-forget", expires_in: 3599, token_type: "Bearer", refresh_token: "1//odysseus-rotated-after-forget" });
    };
    const session = createGoogleTokenSession({ load: async () => ({ ok: true, record: record() }), fetch: google });
    const settle = (pending: Promise<string>) => pending.then(token => token, (error: unknown) => error instanceof GoogleTokenError ? error.reason : String(error));
    const pending = settle(session.accessToken(signal()));
    await until(() => forms.length === 1, "the held refresh");
    session.forget();
    // A call after forget starts its own refresh: it never joins the one forget left behind.
    const next = settle(session.accessToken(signal()));
    release();
    expect(await pending, "GOOGLE_FORGOTTEN_REFRESH_HANDS_OUT_NOTHING").toBe("token_changed");
    expect(await next, "GOOGLE_FORGOTTEN_REFRESH_NOT_JOINED").toBe("ya29.odysseus");
    expect(await session.accessToken(signal()), "GOOGLE_FORGOTTEN_REFRESH_NOT_CACHED").toBe("ya29.odysseus");
    // Google rejects the token: the forced refresh sends the stored refresh token, never the one Google returned after forget.
    expect(await session.onInvalidToken(signal()), "GOOGLE_REFRESHED_ON_REJECTION").toBe(false);
    expect(forms.map(form => form.get("refresh_token")), "GOOGLE_FORGOTTEN_ROTATION_NOT_KEPT").toEqual([REFRESH, REFRESH, REFRESH]);
  });

  test("google session: forget drops the cached access token", async () => {
    const google = endpoint(granted, granted);
    const session = createGoogleTokenSession({ load: async () => ({ ok: true, record: record() }), fetch: google.fetch });
    expect(await session.accessToken(signal()), "GOOGLE_FIRST_TOKEN").toBe("ya29.odysseus");
    expect(await session.accessToken(signal()), "GOOGLE_CACHED_TOKEN").toBe("ya29.odysseus");
    expect(google.calls, "GOOGLE_CACHE_CONTROL").toHaveLength(1);
    session.forget();
    expect(await session.accessToken(signal()), "GOOGLE_AFTER_FORGET").toBe("ya29.odysseus");
    expect(google.calls, "GOOGLE_FORGET_DROPS_THE_ACCESS_TOKEN").toHaveLength(2);
  });
});

describe("the token file reader's memory", () => {
  test("google token reader: forget drops the last decrypted record, and a read in flight when it runs keeps none", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const reader = createGoogleTokenReader();
    const first = await reader.read(dir, KEY);
    expect(first, "GOOGLE_READER_OPENS").toMatchObject({ ok: true, record: { refreshToken: REFRESH } });
    expect(await reader.read(dir, KEY), "GOOGLE_READER_CACHE_CONTROL").toBe(first);
    reader.forget();
    const second = await reader.read(dir, KEY);
    expect(second, "GOOGLE_READER_FORGETS_THE_RECORD").not.toBe(first);
    expect(second, "GOOGLE_READER_SAME_FILE_AFTER_FORGET").toEqual(first);
    // Forgotten while a read decrypts: that read answers, but keeps nothing for the next.
    reader.forget();
    const inflight = reader.read(dir, KEY);
    reader.forget();
    const third = await inflight;
    expect(await reader.read(dir, KEY), "GOOGLE_READER_INFLIGHT_KEEPS_NOTHING").not.toBe(third);
  });
});
