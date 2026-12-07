/**
 * `brain google disconnect` and the standalone definite revocation (#5124;
 * plan docs/plans/google-workspace.md §10, "Disconnect, revocation and where
 * Google data lives"): the confirmation, the revocation at Google through the
 * OAuth seam, a home emptied even when Google cannot be reached, the host
 * home refused, the `--json` envelope and exit code, and a refused refresh
 * restricting the account across commands until connect. Offline: a fake
 * OAuth endpoint and the loopback MCP fake; Odysseus fixtures only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GOOGLE_GENERATION_FILE, GOOGLE_PENDING_FILE, GOOGLE_REVOCATION_FILE, GOOGLE_REVOKE_ENDPOINT, GOOGLE_TOKEN_ENDPOINT, GOOGLE_TOKEN_FILE, writeGoogleRevocation,
  type GoogleTokenFetch,
} from "@schlessera/brain-common/internal/google-token";
import { googleCommandDeps } from "../src/cli/commands/google.ts";
import type { GoogleDisconnectPlan } from "../src/lib/google/approval.ts";
import { createStandaloneGoogle, type GoogleDisconnectData, type StandaloneGoogleOptions } from "../src/lib/google/standalone.ts";
import { fakeMcp } from "../../common/tests/support/google-mcp.ts";
import { runCliInProcess } from "./cli-in-process-runner.ts";
import { googleFixture, GOOGLE_TEST_KEY, GOOGLE_TEST_RECORD } from "./support/google.ts";

const dispose: (() => unknown)[] = [];
afterEach(() => { for (const close of dispose.splice(0).reverse()) close(); });

/** Google's OAuth endpoints: revocations answer the scripted responses (default 200); refreshes are granted unless scripted. */
function oauth(revoke: (() => Response)[] = [], refresh: (() => Response)[] = []) {
  const calls: { url: string; form: URLSearchParams }[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push({ url, form: new URLSearchParams(String(init.body)) });
    if (url === GOOGLE_REVOKE_ENDPOINT) return (revoke.shift() ?? (() => new Response(null, { status: 200 })))();
    if (url === GOOGLE_TOKEN_ENDPOINT) return (refresh.shift() ?? (() => Response.json({ access_token: "loom-access-token", expires_in: 3600, token_type: "Bearer" })))();
    throw new Error(`unexpected endpoint ${url}`);
  };
  return { fetch, calls };
}

/** A standalone home with a connected account, a generation and a pending remote attempt. */
async function connected(deps: Partial<StandaloneGoogleOptions> = {}) {
  const f = googleFixture(); dispose.push(f.dispose);
  await f.token();
  writeFileSync(join(f.home, GOOGLE_GENERATION_FILE), "22222222222222222222222222222222\n", { mode: 0o600 });
  writeFileSync(join(f.home, GOOGLE_PENDING_FILE), "sealed attempt", { mode: 0o600 });
  const google = oauth();
  const asked: GoogleDisconnectPlan[] = [];
  const service = (over: Partial<StandaloneGoogleOptions> = {}) => f.service({ oauth: { fetch: google.fetch }, tokenFetch: google.fetch,
    confirm: async plan => { asked.push(plan); return true; }, ...deps, ...over });
  return { ...f, google, asked, service };
}
const revocations = (google: ReturnType<typeof oauth>) => google.calls.filter(call => call.url === GOOGLE_REVOKE_ENDPOINT);

describe("brain google disconnect", () => {
  test("google disconnect: the owner confirms a plan that lists what goes, then the grant is revoked at Google and the home emptied", async () => {
    const f = await connected();
    const result = await f.service().disconnect({ yes: false });
    expect(f.asked, "GOOGLE_PLAN_SHOWN").toEqual([{ account: "odysseus@example.com", home: f.home, files: [GOOGLE_TOKEN_FILE, GOOGLE_PENDING_FILE, GOOGLE_GENERATION_FILE],
      revoke: { will: true }, unreachable: ["provider_copies", "backups", "exports", "note_history", "command_output"] }]);
    expect(result, "GOOGLE_DISCONNECTED").toEqual({ ok: true, operation: "disconnect", data: {
      status: "complete", account: "odysseus@example.com", home: f.home, revocation: { state: "revoked", reason: null, manualStep: null }, token: "removed",
      removed: [GOOGLE_TOKEN_FILE, GOOGLE_PENDING_FILE, GOOGLE_GENERATION_FILE], failed: [], unreachable: ["provider_copies", "backups", "exports", "note_history", "command_output"],
    } satisfies GoogleDisconnectData });
    expect(revocations(f.google).map(call => Object.fromEntries(call.form)), "GOOGLE_REFRESH_TOKEN_REVOKED").toEqual([{ token: GOOGLE_TEST_RECORD.refreshToken }]);
    expect(readdirSync(f.home), "GOOGLE_HOME_EMPTY").toEqual([]);
    expect(await f.service().status(), "GOOGLE_STATUS_AFTER").toMatchObject({ ok: true, data: { state: "unavailable", reason: "token_missing", account: null } });
  });

  test("google disconnect: without a terminal and without --yes it refuses, a declined prompt changes nothing, and --yes asks nobody", async () => {
    const f = await connected();
    expect(await f.service({ confirm: null }).disconnect({ yes: false }), "GOOGLE_CONFIRMATION_REQUIRED").toEqual({ ok: false, operation: "disconnect",
      error: { code: "invalid_input", reason: "confirmation_required", message: expect.stringContaining("--yes") } });
    expect(await f.service({ confirm: async () => false }).disconnect({ yes: false }), "GOOGLE_DECLINED").toEqual({ ok: false, operation: "disconnect",
      error: { code: "approval_declined", reason: "declined", message: expect.stringContaining("Nothing was changed") } });
    expect(await f.service({ confirm: async () => { throw new Error("the terminal closed"); } }).disconnect({ yes: false }), "GOOGLE_PROMPT_FAILURE_REFUSES")
      .toMatchObject({ ok: false, error: { reason: "confirmation_required" } });
    expect([existsSync(join(f.home, GOOGLE_TOKEN_FILE)), revocations(f.google).length], "GOOGLE_NOTHING_CHANGED").toEqual([true, 0]);
    let asked = false;
    expect(await f.service({ confirm: async () => { asked = true; return false; } }).disconnect({ yes: true }), "GOOGLE_YES").toMatchObject({ ok: true, data: { status: "complete" } });
    expect(asked, "GOOGLE_YES_ASKS_NOBODY").toBe(false);
  });

  test("google disconnect: a revocation Google cannot take still empties the home, and says what to do by hand", async () => {
    for (const [name, answer, reason] of [
      ["unavailable", () => new Response(null, { status: 502 }), "revoke_unavailable"],
      ["refused", () => Response.json({ error: "invalid_client" }, { status: 400 }), "revoke_refused"],
    ] as const) {
      const f = await connected();
      const google = oauth([answer]);
      const result = await f.service({ oauth: { fetch: google.fetch } }).disconnect({ yes: true });
      expect(result, `GOOGLE_REVOCATION_FAILED: ${name}`).toMatchObject({ ok: true, data: { status: "revocation_failed", token: "removed",
        revocation: { state: "failed", reason, manualStep: expect.stringContaining("https://myaccount.google.com/connections") } } });
      expect(readdirSync(f.home), `GOOGLE_HOME_STILL_EMPTIED: ${name}`).toEqual([]);
    }
    // A token the key cannot open cannot be revoked here: the home is still emptied, and the owner told.
    const f = await connected();
    const result = await f.service({ env: { ...f.env, BRAIN_GOOGLE_TOKEN_KEY: "another-key-with-thirty-two-characters" } }).disconnect({ yes: true });
    expect(result, "GOOGLE_UNOPENED_TOKEN").toMatchObject({ ok: true, data: { status: "revocation_failed", account: null,
      revocation: { state: "failed", reason: "token_key_mismatch", manualStep: expect.any(String) }, token: "removed" } });
    expect(revocations(f.google), "GOOGLE_NOTHING_SENT_FOR_AN_UNOPENED_TOKEN").toEqual([]);
  });

  test("google disconnect: a host home is refused, untouched, and the refusal names the server's action", async () => {
    const f = await connected();
    const host = f.service({ env: { ...f.env, BRAIN_UI_GOOGLE_HOME: f.home, BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY } });
    expect(await host.disconnect({ yes: true }), "GOOGLE_HOST_HOME_REFUSED").toEqual({ ok: false, operation: "disconnect",
      error: { code: "unavailable", reason: "host_home", message: expect.stringContaining("POST /api/google/disconnect") } });
    expect([readdirSync(f.home).sort(), revocations(f.google).length, f.asked.length], "GOOGLE_HOST_HOME_UNTOUCHED")
      .toEqual([[GOOGLE_PENDING_FILE, GOOGLE_GENERATION_FILE, GOOGLE_TOKEN_FILE].sort(), 0, 0]);
  });

  test("google disconnect: an empty or missing home has nothing to revoke and completes", async () => {
    const f = googleFixture(); dispose.push(f.dispose);
    const google = oauth();
    expect(await f.service({ oauth: { fetch: google.fetch }, confirm: null }).disconnect({ yes: true }), "GOOGLE_NOTHING_TO_DISCONNECT").toMatchObject({ ok: true, data: {
      status: "complete", revocation: { state: "no_token" }, token: "absent", removed: [] } });
    expect(google.calls, "GOOGLE_NOTHING_SENT").toEqual([]);
    // No key either: still nothing to revoke, not a failure.
    expect(await f.service({ env: { ...f.env, BRAIN_GOOGLE_TOKEN_KEY: "" }, oauth: { fetch: google.fetch }, confirm: null }).disconnect({ yes: true }), "GOOGLE_NO_TOKEN_WITHOUT_A_KEY")
      .toMatchObject({ ok: true, data: { status: "complete", revocation: { state: "no_token" } } });
  });

  test("google disconnect: the --json envelope through the CLI, exit 0 when complete and 1 when a step is left to the owner", async () => {
    const f = await connected();
    const saved = googleCommandDeps.create;
    dispose.push(() => { googleCommandDeps.create = saved; });
    let revoke: (() => Response)[] = [];
    googleCommandDeps.create = root => createStandaloneGoogle({ root, env: f.env, terminal: null, confirm: null, oauth: { fetch: oauth(revoke).fetch } });
    const refused = await runCliInProcess(f.root, ["google", "disconnect", "--json"]);
    expect([refused.code, JSON.parse(refused.stdout)], "GOOGLE_CLI_REFUSES_WITHOUT_YES").toEqual([1, { ok: false, operation: "disconnect",
      error: { code: "invalid_input", reason: "confirmation_required", message: expect.any(String) } }]);
    const done = await runCliInProcess(f.root, ["google", "disconnect", "--yes", "--json"]);
    expect(done.code, "GOOGLE_CLI_EXIT_0").toBe(0);
    expect(Object.keys(JSON.parse(done.stdout)).sort(), "GOOGLE_CLI_ENVELOPE_KEYS").toEqual(["data", "ok", "operation"]);
    expect(JSON.parse(done.stdout), "GOOGLE_CLI_ENVELOPE").toMatchObject({ ok: true, operation: "disconnect", data: { status: "complete", token: "removed" } });
    await f.token();
    revoke = [() => new Response(null, { status: 503 })];
    const failed = await runCliInProcess(f.root, ["google", "disconnect", "--yes", "--json"]);
    expect([failed.code, JSON.parse(failed.stdout).data.status], "GOOGLE_CLI_EXIT_1_WHEN_REVOCATION_FAILED").toEqual([1, "revocation_failed"]);
    const extra = await runCliInProcess(f.root, ["google", "disconnect", "now", "--json"]);
    expect(extra.code, "GOOGLE_CLI_NO_ARGUMENTS").not.toBe(0);
  });
});

describe("standalone definite revocation", () => {
  test("google standalone revocation: a record that cannot be read restricts reads but proves nothing, so disconnect revokes the grant, and a failed revocation says what to do by hand", async () => {
    const f = await connected();
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    expect(await f.service().status(), "GOOGLE_UNREADABLE_RECORD_RESTRICTS").toMatchObject({ ok: true, data: { reason: "revoked", revocation: { cause: "record_unreadable" } } });
    const result = await f.service().disconnect({ yes: false });
    expect(f.asked.map(plan => plan.revoke), "GOOGLE_UNREADABLE_RECORD_PLAN_REVOKES").toEqual([{ will: true }]);
    expect(result, "GOOGLE_UNREADABLE_RECORD_STILL_REVOKES").toMatchObject({ ok: true, data: { status: "complete", revocation: { state: "revoked", reason: null, manualStep: null } } });
    expect(revocations(f.google), "GOOGLE_UNREADABLE_RECORD_REVOKE_SENT").toHaveLength(1);
    expect(readdirSync(f.home), "GOOGLE_UNREADABLE_RECORD_PURGED").toEqual([]);
    // Google cannot take it: the owner is told to remove the access by hand, never that it was already revoked.
    const g = await connected();
    writeFileSync(join(g.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    const failing = oauth([() => new Response(null, { status: 503 })]);
    expect(await g.service({ oauth: { fetch: failing.fetch } }).disconnect({ yes: true }), "GOOGLE_UNREADABLE_RECORD_NEVER_ALREADY_REVOKED").toMatchObject({ ok: true, data: {
      status: "revocation_failed", revocation: { state: "failed", reason: "revoke_unavailable", manualStep: expect.stringContaining("https://myaccount.google.com/connections") } } });
  });

  test("google standalone revocation: a refused refresh restricts the account for every later command, status shows the cause, and disconnect sends Google nothing", async () => {
    const f = await connected();
    const fake = fakeMcp({ steps: { list_labels: [{ status: 401 }] } });
    dispose.push(() => fake.stop());
    const google = oauth([], [() => Response.json({ access_token: "loom-access-token", expires_in: 3600, token_type: "Bearer" }), () => Response.json({ error: "invalid_grant" }, { status: 400 })]);
    const stderr: string[] = [];
    const first = f.service({ fetch: fake.fetch, tokenFetch: google.fetch, oauth: { fetch: google.fetch }, stderr: line => { stderr.push(line); } });
    expect(await first.read("gmail.labels.list", { target: "labels" }), "GOOGLE_READ_REVOKED").toMatchObject({ ok: false, error: { code: "unavailable", reason: "revoked" } });
    expect(existsSync(join(f.home, GOOGLE_REVOCATION_FILE)), "GOOGLE_REVOCATION_KEPT").toBe(true);
    expect(stderr.some(line => line.includes("brain google disconnect")), "GOOGLE_REVOCATION_SAYS_WHAT_TO_DO").toBe(true);
    // The next command: a new process, the same home.
    const requests = fake.requests.length, refreshes = google.calls.length;
    const next = f.service({ fetch: fake.fetch, tokenFetch: google.fetch, oauth: { fetch: google.fetch } });
    expect(await next.status(), "GOOGLE_STATUS_SHOWS_THE_CAUSE").toMatchObject({ ok: true, data: { state: "unavailable", reason: "revoked",
      revocation: { cause: "refresh_refused", at: expect.any(String), kept: true }, account: { email: "odysseus@example.com" } } });
    expect(await next.read("gmail.labels.list", { target: "labels" }), "GOOGLE_NEXT_READ_REFUSED").toMatchObject({ ok: false, error: { code: "unavailable", reason: "revoked" } });
    expect([fake.requests.length, google.calls.length], "GOOGLE_NO_CALL_WHILE_RESTRICTED").toEqual([requests, refreshes]);
    expect(await next.disconnect({ yes: true }), "GOOGLE_DISCONNECT_AFTER_REVOCATION").toMatchObject({ ok: true, data: { status: "complete",
      revocation: { state: "already_revoked", reason: null, manualStep: null } } });
    expect(google.calls.length, "GOOGLE_DISCONNECT_SENT_NOTHING").toBe(refreshes);
    expect(readdirSync(f.home), "GOOGLE_REVOCATION_PURGED").toEqual([]);
  });

  test("google standalone revocation: a record for another grant does not restrict, and one that cannot be read does", async () => {
    const f = await connected();
    writeGoogleRevocation(f.home, { ...GOOGLE_TEST_RECORD, refreshToken: "loom-old-grant" }, new Date("2026-07-12T08:00:00Z"));
    expect(await f.service().status(), "GOOGLE_OTHER_GRANT_UNRESTRICTED").toMatchObject({ ok: true, data: { state: "available", revocation: null } });
    writeFileSync(join(f.home, GOOGLE_REVOCATION_FILE), "unravelled by night");
    expect(await f.service().status(), "GOOGLE_UNREADABLE_RECORD_RESTRICTS").toMatchObject({ ok: true, data: { state: "unavailable", reason: "revoked",
      revocation: { cause: "record_unreadable", at: null, kept: true } } });
  });
});
