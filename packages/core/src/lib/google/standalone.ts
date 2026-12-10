/**
 * Standalone glue over the same token session, MCP reads, decisions and
 * projections as the host. A disconnect kept in the home (#5571), the host's
 * or this command's own, closes Google for every later command until a
 * connect completes: status reports it and no read reaches Google. So does a
 * connect that started replacing the token and has not published its
 * connection (`connect_incomplete`, #5594), whichever grant the file holds.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  decideGoogleCall, googleAccountsMatch, googleOperationOf, isGoogleAccountAddress, parseGoogleToolCall,
  type GoogleError, type GooglePolicy, type GoogleDecisionFacts,
} from "@schlessera/brain-common/internal/google-operations";
import { createGmailReads, createGoogleMcpClient, gmailHiddenLabels, type McpFetch } from "@schlessera/brain-common/internal/google-mcp";
import {
  createGoogleTokenReader, createGoogleTokenSession, googleConnectIncomplete, googleHomePurgeNames, GOOGLE_MANUAL_REVOKE_URL, GOOGLE_TOKEN_FILE, googleTokenKeyProblem, purgeGoogleHome,
  readGoogleDisconnectIntent, readGoogleGeneration, readGoogleRevocation, readGoogleTokenFile, revokeGoogleGrant, writeGoogleDisconnectIntent, writeGoogleRevocation,
  type GoogleTokenFetch, type GoogleTokenReader,
} from "@schlessera/brain-common/internal/google-token";
import { resolveEnv } from "../../config/env.js";
import { checkGovernancePolicy, type GovernancePolicyCheck } from "../governance-policy.js";
import { checkGoogleHome, selectGoogleHome, type GoogleHomeSelection } from "./home.js";
import { connectGoogleOAuth, GoogleConnectError, googleReadScopes, googleScopeDifference, type GoogleOAuthDeps } from "./oauth.js";
import { googleApproval, googleDisconnectConfirm, googleTerminal, type GoogleDisconnectConfirm, type GoogleDisconnectPlan, type GoogleTerminal } from "./approval.js";

export type GoogleReadCommand = "gmail.search" | "gmail.thread.get" | "gmail.message.get" | "gmail.draft.get" | "gmail.labels.list";
export type GoogleCliOperation = "status" | "connect" | "disconnect" | GoogleReadCommand;
export type GoogleEnvelope =
  | { ok: true; operation: GoogleCliOperation; data: unknown }
  | { ok: false; operation: GoogleCliOperation; error: GoogleError };

export interface GoogleStatus {
  state: "available" | "unavailable";
  reason: string | null;
  boundary: "standalone" | "host";
  statement: string | null;
  home: { path: string; source: GoogleHomeSelection["source"]; exists: boolean; ok: boolean; reason: string | null; hostCheck: "not_checked" | null };
  token: { path: string; present: boolean; opens: boolean; reason: string | null };
  account: { email: string; subject?: string } | null;
  scopes: { granted: string[] | null; required: string[]; missing: string[]; broader: string[]; warning: string | null };
  connectedAt: string | null;
  /**
   * Why the account is restricted after Google refused its refresh as revoked
   * (#5124), or null. `record_unreadable`: a kept record is there but cannot
   * be read, which restricts too. Connect clears it.
   */
  revocation: { cause: "refresh_refused" | "record_unreadable"; at: string | null; kept: boolean } | null;
  /**
   * The owner's disconnect kept in the home (#5571), or null. While it is
   * there, readable or not, the reason is `disconnected` and no command
   * reaches Google; connect clears it. `cause` names a step the disconnect
   * did not finish, or `record_unreadable`.
   */
  disconnect: { phase: "started" | "ended" | null; cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null; at: string | null } | null;
  policy: {
    status: GovernancePolicyCheck["status"]; enabled: boolean; account: string | null; services: string[];
    read: GooglePolicy["modes"]["read"]; standalone_reversible: GooglePolicy["standalone"]["reversible"];
  };
}
export const GOOGLE_STANDALONE_STATEMENT =
  "A local agent with shell access runs as you and is inside this boundary: it can read your token store. " +
  "brain google enforces policy only for calls made through brain google.";

export interface StandaloneGoogleOptions {
  root: string;
  env?: Readonly<Record<string, string | undefined>>;
  oauth?: GoogleOAuthDeps;
  fetch?: McpFetch;
  tokenFetch?: GoogleTokenFetch;
  terminal?: GoogleTerminal | null;
  /** Disconnect's confirmation; null answers that nobody can be asked. Default the controlling terminal. */
  confirm?: GoogleDisconnectConfirm | null;
  stderr?: (line: string) => void;
  /** @internal Test-only: the token file reader, so a test can see disconnect drop its decrypted record (#5571). Production creates its own. */
  tokenReader?: GoogleTokenReader;
}
export interface GoogleConnectInput {
  address?: string; write: boolean; remote: boolean; authUrl?: string; credentials?: string;
}
/** What `brain google disconnect` cannot reach. */
export const GOOGLE_STANDALONE_UNREACHABLE = ["provider_copies", "backups", "exports", "note_history", "command_output"] as const;
/** `brain google disconnect`'s data (#5124). */
export interface GoogleDisconnectData {
  /**
   * `complete`, `revocation_failed` (the home is empty, but the grant may stand at Google), or `partial` (a file stayed, or the
   * disconnect could not be kept in the home: `intent: "failed"`, #5571).
   */
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  home: string;
  revocation: { state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed"; reason: string | null; manualStep: string | null };
  token: "removed" | "absent" | "failed";
  /**
   * Whether the disconnect is kept in the home (#5571), so every later
   * command refuses until a connect completes: `kept`, `failed` when it could
   * not be written (the disconnect is then `partial`), or null when there is
   * no home to keep it in.
   */
  intent: "kept" | "failed" | null;
  removed: string[];
  failed: { name: string; code: string }[];
  unreachable: string[];
}
export interface StandaloneGoogle {
  status(): Promise<GoogleEnvelope>;
  connect(input: GoogleConnectInput): Promise<GoogleEnvelope>;
  /** Revokes the grant, then empties the standalone home, after the owner confirms or with `yes`. Refuses a host home. */
  disconnect(input: { yes: boolean }): Promise<GoogleEnvelope>;
  read(operation: GoogleReadCommand, input: unknown): Promise<GoogleEnvelope>;
}
const FACTS: GoogleDecisionFacts = { principal: "owner", posture: "standalone", tainted: false, routing: "allowed", card_available: false, turn_reversible_items: 0 };
const refusal = (operation: GoogleCliOperation, reason: string, message: string): GoogleEnvelope => ({ ok: false, operation, error: { code: "unavailable", reason, message } });

export function createStandaloneGoogle(options: StandaloneGoogleOptions): StandaloneGoogle {
  const env = options.env ? resolveEnv(options.env as NodeJS.ProcessEnv) : resolveEnv();
  const selection = selectGoogleHome(env.google), reader = options.tokenReader ?? createGoogleTokenReader();
  const key = selection.kind === "host" ? env.google.hostTokenKey : env.google.tokenKey;
  const keyName = selection.kind === "host" ? "BRAIN_UI_GOOGLE_TOKEN_KEY" : "BRAIN_GOOGLE_TOKEN_KEY";
  const stderr = options.stderr ?? console.error;
  const homeCheck = () => checkGoogleHome(selection.path, options.root, { rootUid: env.google.rootUid });
  function usableHome() {
    const check = homeCheck();
    if (!check.ok) throw new GoogleConnectError(check.reason, check.detail);
    if (selection.kind === "host" && !check.exists) throw new GoogleConnectError("home_missing", "BRAIN_UI_GOOGLE_HOME must exist before the server boots. Create it with the server's required placement and permissions before starting the server.");
    const problem = googleTokenKeyProblem(key);
    if (problem) throw new GoogleConnectError(problem, `${keyName} is ${problem === "token_key_unset" ? "not set" : "shorter than 32 characters"}. ${selection.kind === "host" ? "Run connect with the same BRAIN_UI_GOOGLE_TOKEN_KEY the server runs with. A different key makes the server report token_key_mismatch." : "Generate one with `openssl rand -base64 32`, set it, and connect the account."}`);
    return check;
  }
  async function inspect() {
    const check = checkGovernancePolicy(options.root), policy = check.effective.google;
    const home = homeCheck(), problem = googleTokenKeyProblem(key);
    const loaded = home.ok && !problem ? await reader.read(home.path, key!) : null;
    const record = loaded?.ok ? loaded.record : null;
    // A refusal kept beside the token restricts after a restart too; one that cannot be read restricts as well (#5124).
    const kept = record && home.ok ? readGoogleRevocation(home.path, record) : null;
    const revocation: GoogleStatus["revocation"] = kept?.state === "revoked" ? { cause: "refresh_refused", at: kept.revocation.at, kept: true }
      : kept?.state === "unknown" ? { cause: "record_unreadable", at: null, kept: true }
        : record && session.revoked(record) ? { cause: "refresh_refused", at: null, kept: false } : null;
    // The owner's disconnect, kept in the home: it closes Google whatever the token file holds (#5571).
    const intent = home.ok ? readGoogleDisconnectIntent(home.path) : null;
    const disconnect: GoogleStatus["disconnect"] = intent?.state === "kept" ? { phase: intent.intent.phase, cause: intent.intent.cause, at: intent.intent.at }
      : intent?.state === "unknown" ? { phase: null, cause: "record_unreadable", at: null } : null;
    // A connect that has not published its connection (#5594): its token, or the one before it, is not used yet.
    const connecting = home.ok && googleConnectIncomplete(home.path);
    const required = googleReadScopes(policy.services), diff = googleScopeDifference(record?.scopes ?? [], required);
    const reason = !check.ok ? "policy_invalid" : !policy.enabled ? "not_enabled" : policy.account === null ? "no_account"
      : !policy.services.includes("gmail") ? "service_not_enabled" : !home.ok ? home.reason : disconnect ? "disconnected" : problem
        ?? (loaded && !loaded.ok ? loaded.reason : null)
        ?? (record && !googleAccountsMatch(policy.account, record.account.email) ? "account_mismatch" : null)
        ?? (revocation ? "revoked" : null)
        ?? (diff.missing.length ? "scopes_missing" : null)
        ?? (connecting ? "connect_incomplete" : null);
    const data: GoogleStatus = {
      state: reason ? "unavailable" : "available", reason, boundary: selection.kind,
      statement: selection.kind === "standalone" ? GOOGLE_STANDALONE_STATEMENT : "This CLI checks home placement and permissions only. It does not check the host's worker masks, mounts or boot-time home identity: the server fixes those at boot and checks the home's placement on every use.",
      home: { path: selection.path, source: selection.source, exists: existsSync(selection.path), ok: home.ok, reason: home.ok ? null : home.reason, hostCheck: selection.kind === "host" ? "not_checked" : null },
      token: { path: join(selection.path, GOOGLE_TOKEN_FILE), present: home.ok && existsSync(join(selection.path, GOOGLE_TOKEN_FILE)), opens: record !== null,
        reason: !home.ok ? home.reason : problem ?? (loaded && !loaded.ok ? loaded.reason : null) },
      account: record?.account ?? null, scopes: { granted: record?.scopes ?? null, required, ...diff,
        warning: diff.broader.length ? "The token grants scopes beyond the policy's read-only needs. Reconnect with the read-only scopes." : null },
      connectedAt: record?.connectedAt ?? null,
      revocation,
      disconnect,
      policy: { status: check.status, enabled: policy.enabled, account: policy.account, services: [...policy.services], read: policy.modes.read, standalone_reversible: policy.standalone.reversible },
    };
    return { data, record };
  }
  const session = createGoogleTokenSession({
    load: async () => {
      const { data, record } = await inspect();
      return data.state === "available" && record ? { ok: true, record } : { ok: false, reason: data.reason ?? "token_missing" };
    }, ...(options.tokenFetch ? { fetch: options.tokenFetch } : {}),
    // Google refused the grant: kept beside the token, so the next command makes no Google call either.
    persistRevocation: record => {
      const check = homeCheck();
      if (!check.ok) throw new Error(check.reason);
      writeGoogleRevocation(check.path, record, new Date());
    },
    report: event => {
      if (event.kind === "revoked") try { stderr("Google refused to refresh the connected account's access: it was revoked. Run brain google disconnect, or connect again."); } catch { /* Diagnostic only. */ }
    },
  });
  return {
    async status() { return { ok: true, operation: "status", data: (await inspect()).data }; },
    async connect(input) {
      if (input.write) return refusal("connect", "write_scopes_undecided", "Write scopes are not decided yet (#4213, #4214). Connect read-only without --write.");
      try {
        const check = checkGovernancePolicy(options.root), policy = check.effective.google;
        if (!check.ok) return refusal("connect", "policy_invalid", "The governance policy could not be read.");
        const address = input.address ?? policy.account;
        if (!address) return refusal("connect", "no_account", "Give an address or set google.account in the governance policy.");
        if (!isGoogleAccountAddress(address)) return { ok: false, operation: "connect", error: { code: "invalid_input", reason: "account_invalid", message: "The Google account must be one plain address." } };
        const home = usableHome();
        if (!home.exists) { mkdirSync(home.path, { recursive: true, mode: 0o700 }); chmodSync(home.path, 0o700); }
        usableHome();
        const existing = await reader.read(home.path, key!);
        const data = await connectGoogleOAuth(input, { home: home.path, key: key!, address, scopes: googleReadScopes(policy.services),
          ...(existing.ok ? { existing: existing.record } : {}), deps: { ...options.oauth, stderr }, checkHome: () => { usableHome(); } });
        return { ok: true, operation: "connect", data };
      } catch (error) {
        return error instanceof GoogleConnectError ? refusal("connect", error.reason, error.message)
          : refusal("connect", "connect_failed", "Google connect could not finish. Check the home and client file, then start again.");
      }
    },
    async disconnect({ yes }) {
      if (selection.kind === "host") return refusal("disconnect", "host_home", "BRAIN_UI_GOOGLE_HOME is the server's home: its chats and stores are out of this command's reach. "
        + "Disconnect through the server's disconnect action (POST /api/google/disconnect), which revokes the grant, removes the token and purges the server's Google data.");
      const check = homeCheck();
      if (!check.ok) return refusal("disconnect", check.reason, `${check.detail} Fix the home's placement or permissions, then disconnect again.`);
      const problem = googleTokenKeyProblem(key);
      // No token file means nothing to revoke, whatever the key: only a file that does not open is a failure.
      const stored = check.exists && existsSync(join(check.path, GOOGLE_TOKEN_FILE));
      const read = stored && !problem ? await readGoogleTokenFile(check.path, key!) : null;
      const record = read?.ok ? read.record : null;
      // Only a definite revocation of this grant sends nothing. A record that cannot be read still restricts reads, but it proves
      // nothing about the grant at Google, so the grant is revoked as any other is.
      const kept = record ? readGoogleRevocation(check.path, record) : null;
      const already = !!record && (kept?.state === "revoked" || session.revoked(record));
      const files = check.exists ? googleHomePurgeNames(check.path) : [];
      const revoke: GoogleDisconnectPlan["revoke"] = record && !already ? { will: true }
        : { will: false, why: already ? "Google already refused this grant" : !stored || read?.ok === false && read.reason === "token_missing" ? "no token is stored"
          : `the token cannot be opened: ${problem ?? (read && !read.ok ? read.reason : "unknown")}` };
      const plan: GoogleDisconnectPlan = { account: record?.account.email ?? null, home: check.path, files, revoke, unreachable: [...GOOGLE_STANDALONE_UNREACHABLE] };
      if (!yes) {
        const confirm = options.confirm === undefined ? googleDisconnectConfirm : options.confirm;
        let answer: boolean | null = null;
        try { answer = confirm ? await confirm(plan) : null; } catch { answer = null; }
        if (answer === null) return { ok: false, operation: "disconnect", error: { code: "invalid_input", reason: "confirmation_required",
          message: "Disconnect deletes the stored token and revokes its access. Confirm it on a terminal, or pass --yes. Nothing was changed." } };
        if (!answer) return { ok: false, operation: "disconnect", error: { code: "approval_declined", reason: "declined", message: "Disconnect was not confirmed. Nothing was changed." } };
      }
      // Kept before anything is revoked or removed (#5571): every later command refuses until a connect completes.
      const generation = check.exists ? readGoogleGeneration(check.path) : null;
      const connection = generation !== null && /^[a-f0-9]{32}$/.test(generation) ? generation : null;
      let intent: GoogleDisconnectData["intent"] = null;
      if (check.exists) {
        try { writeGoogleDisconnectIntent(check.path, { connection, phase: "started", cause: null }, new Date()); intent = "kept"; }
        catch { intent = "failed"; }
      }
      let revocation: GoogleDisconnectData["revocation"];
      if (already) revocation = { state: "already_revoked", reason: null, manualStep: null };
      else if (!record) {
        const missing = !stored || read?.ok === false && read.reason === "token_missing";
        revocation = missing ? { state: "no_token", reason: null, manualStep: null }
          : { state: "failed", reason: problem ?? (read && !read.ok ? read.reason : "token_unreadable"), manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.` };
      } else {
        const revoked = await revokeGoogleGrant(record, options.oauth?.fetch ? { fetch: options.oauth.fetch } : {});
        revocation = revoked.ok ? { state: revoked.state, reason: null, manualStep: null }
          : { state: "failed", reason: revoked.reason, manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.` };
      }
      // Awaited work happened: the home is checked again before anything in it is removed.
      const still = homeCheck();
      const purged = still.ok ? (still.exists ? purgeGoogleHome(still.path) : { token: "absent" as const, removed: [], failed: [] })
        : { token: "failed" as const, removed: [], failed: [{ name: ".", code: still.reason }] };
      // The kept disconnect says how its home step ended; a failure to say so leaves `started`, which restricts all the same.
      if (intent === "kept" && still.ok) {
        const cause = purged.token === "failed" ? "token_not_removed" as const : revocation.state === "failed" ? "revocation_failed" as const : null;
        try { writeGoogleDisconnectIntent(still.path, { connection, phase: "ended", cause }, new Date()); } catch { /* `started` stays, and restricts. */ }
      }
      // Nothing the account gave stays in this process: the session's tokens and the reader's decrypted record.
      session.forget();
      reader.forget();
      // A disconnect that could not be kept in the home is not done: a later command would not know of it.
      const local = purged.token !== "failed" && purged.failed.length === 0 && intent !== "failed";
      const data: GoogleDisconnectData = { status: !local ? "partial" : revocation.state === "failed" ? "revocation_failed" : "complete",
        account: record?.account.email ?? null, home: check.path, revocation, token: purged.token, intent, removed: purged.removed, failed: purged.failed,
        unreachable: [...GOOGLE_STANDALONE_UNREACHABLE] };
      return { ok: true, operation: "disconnect", data };
    },
    async read(operation, input) {
      const check = checkGovernancePolicy(options.root), policy = check.effective.google;
      if (!check.ok) return refusal(operation, "policy_invalid", "The governance policy could not be read.");
      const tool = operation === "gmail.search" ? "brain_google_gmail_search" : "brain_google_gmail_read";
      const parsed = parseGoogleToolCall(tool, input);
      if (!parsed.ok) return { ok: false, operation, error: parsed.error };
      const derived = googleOperationOf(parsed.call.tool, parsed.call.input);
      if (derived !== operation) return { ok: false, operation, error: { code: "invalid_input", reason: "operation_mismatch", message: "The input names a different operation than the call." } };
      const gate = decideGoogleCall({ ...policy, gmail: { ...policy.gmail, hidden_labels: [] } }, { operation: derived, input: parsed.call.input }, FACTS);
      if (gate.outcome !== "admitted") return { ok: false, operation, error: gate.outcome === "refused" ? gate.error : { code: "policy_denied", reason: "needs_card", message: "This call needs an approval surface." } };
      const { data } = await inspect();
      if (data.state !== "available") return refusal(operation, data.reason!, "The Google credential is unavailable. Run brain google status for the reason.");
      const transport = createGoogleMcpClient({ account: policy.account!, server: "gmail", fetch: options.fetch,
        accessToken: signal => session.accessToken(signal), onInvalidToken: signal => session.onInvalidToken(signal),
        approve: googleApproval(options.terminal === undefined ? googleTerminal : options.terminal) });
      const reads = createGmailReads();
      const names = decideGoogleCall(policy, { operation: "gmail.labels.list", input: { target: "labels" } }, FACTS).outcome === "admitted";
      if (parsed.call.tool === "brain_google_gmail_search") {
        const search = parsed.call.input;
        if (search.cursor !== undefined) return { ok: false, operation, error: { code: "invalid_input", reason: "cursor", message: "Standalone searches have no persistent cursor. Search again without --cursor." } };
        const [page, labels] = await Promise.all([
          transport.execute("gmail.search", { query: search.query, ...(search.limit !== undefined ? { pageSize: search.limit } : {}) }, undefined, gmailHiddenLabels(policy)), reads.labelsOf(transport, names),
        ]);
        if (!page.ok) return { ok: false, operation, error: page.error };
        if (page.omitted?.length) {
          const causes = page.omitted.map(({ code, reason }) => reason ? `${code}/${reason}` : code).join(", ");
          try { stderr(`Gmail search omitted ${page.omitted.length} unreadable hit${page.omitted.length === 1 ? "" : "s"}: ${causes}.`); }
          catch { /* An owner diagnostic cannot change the search answer. */ }
        }
        return { ok: true, operation, data: reads.searchResult(policy, search, page.value, labels, null) };
      }
      if (parsed.call.tool !== "brain_google_gmail_read") return refusal(operation, "unlisted_operation", "This is not a Gmail read.");
      const result = await reads.read(transport, policy, parsed.call.input, FACTS, derived, names);
      return "kind" in result ? { ok: true, operation, data: result } : { ok: false, operation, error: result };
    },
  };
}
