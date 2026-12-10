/**
 * Standalone glue over the same token session, MCP reads and writes,
 * decisions and projections as the host. A disconnect kept in the home
 * (#5571), the host's or this command's own, closes Google for every later
 * command until a connect completes: status reports it, and no read or write
 * reaches Google. So does a connect that started replacing the token and has
 * not published its connection (`connect_incomplete`, #5594), whichever grant
 * the file holds.
 */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  decideGoogleCall,
  googleAccountsMatch,
  googleOperationOf,
  isGoogleAccountAddress,
  parseGoogleToolCall,
  GMAIL_TOOL_NAMES,
  GooglePreparationError,
  type GoogleError,
  type GooglePolicy,
  type GoogleDecisionFacts,
} from "@schlessera/brain-common/internal/google-operations";
import {
  createGmailReads,
  createGoogleMcpClient,
  gmailHiddenLabels,
  GMAIL_CONFIRMATION_NOT_SHOWN,
  prepareGmailDraft,
  prepareGmailModify,
  type GmailModifyPartial,
  type McpFetch,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  googleBrainId,
  googleLedgerPath,
  openGoogleLedger,
  unknownGmailModifyInverse,
} from "@schlessera/brain-common/internal/google-ledger";
import { acquireLock } from "../compute/lock.js";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  googleConnectIncomplete,
  GOOGLE_GMAIL_WRITE_SCOPE,
  googleGrantDigest,
  googleHomePurgeNames,
  GOOGLE_MANUAL_REVOKE_URL,
  GOOGLE_TOKEN_FILE,
  googleTokenKeyProblem,
  purgeGoogleHome,
  readGoogleDisconnectIntent,
  readGoogleGeneration,
  readGoogleRevocation,
  readGoogleTokenFile,
  revokeGoogleGrant,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
  type GoogleTokenFetch,
  type GoogleTokenReader,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import { resolveEnv } from "../../config/env.js";
import { checkGovernancePolicy, type GovernancePolicyCheck } from "../governance-policy.js";
import { checkGoogleHome, selectGoogleHome, type GoogleHomeSelection } from "./home.js";
import {
  connectGoogleOAuth,
  GoogleConnectError,
  googleConnectScopes,
  googleReadScopes,
  googleScopeDifference,
  type GoogleOAuthDeps,
} from "./oauth.js";
import {
  googleApproval,
  googleDisconnectConfirm,
  googleTerminal,
  type GoogleDisconnectConfirm,
  type GoogleDisconnectPlan,
  type GoogleTerminal,
} from "./approval.js";

export type GoogleReadCommand =
  | "gmail.search"
  | "gmail.thread.get"
  | "gmail.message.get"
  | "gmail.draft.get"
  | "gmail.labels.list";
type GoogleWriteCommand = "gmail.modify" | "gmail.draft.save" | "gmail.draft.send" | "gmail.trash";
type GoogleCliOperation =
  | "status"
  | "connect"
  | "disconnect"
  | "approvals"
  | "revoke"
  | GoogleReadCommand
  | GoogleWriteCommand;
export type GoogleEnvelope =
  | { ok: true; operation: GoogleCliOperation; data: unknown }
  | {
      ok: false;
      operation: GoogleCliOperation;
      error: GoogleError;
      partial?: GmailModifyPartial;
      /**
       * A draft write whose outcome is unknown after Google answered with this draft id, never verified (#4213),
       * or one Google confirmed whose undo record could not be kept (#5577).
       */
      draft_id?: string;
    };

interface GoogleStatus {
  state: "available" | "unavailable";
  reason: string | null;
  boundary: "standalone" | "host";
  statement: string | null;
  home: {
    path: string;
    source: GoogleHomeSelection["source"];
    exists: boolean;
    ok: boolean;
    reason: string | null;
    hostCheck: "not_checked" | null;
  };
  token: { path: string; present: boolean; opens: boolean; reason: string | null };
  account: { email: string; subject?: string } | null;
  /**
   * `missing` is against the reads' `required` set; `broader` against what
   * either connect asks for. `write`: whether the grant holds Gmail's write
   * scope (`connect --write`, #5518); null when the record did not open.
   */
  scopes: {
    granted: string[] | null;
    required: string[];
    missing: string[];
    broader: string[];
    write: boolean | null;
    warning: string | null;
  };
  connectedAt: string | null;
  /**
   * Why the account is restricted after Google refused its refresh as revoked
   * (#5124), or null. `record_unreadable`: a kept record is there but cannot
   * be read, which restricts too. Connect clears it.
   */
  revocation: {
    cause: "refresh_refused" | "record_unreadable";
    at: string | null;
    kept: boolean;
  } | null;
  /**
   * The owner's disconnect kept in the home (#5571), or null. While it is
   * there, readable or not, the reason is `disconnected` and no command
   * reaches Google; connect clears it. `cause` names a step the disconnect
   * did not finish, or `record_unreadable`.
   */
  disconnect: {
    phase: "started" | "ended" | null;
    cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
    at: string | null;
  } | null;
  policy: {
    status: GovernancePolicyCheck["status"];
    enabled: boolean;
    account: string | null;
    services: string[];
    read: GooglePolicy["modes"]["read"];
    standalone_reversible: GooglePolicy["standalone"]["reversible"];
  };
}
const GOOGLE_STANDALONE_STATEMENT =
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
  address?: string;
  write: boolean;
  remote: boolean;
  authUrl?: string;
  credentials?: string;
}
/** What `brain google disconnect` cannot reach. */
const GOOGLE_STANDALONE_UNREACHABLE = [
  "provider_copies",
  "backups",
  "exports",
  "note_history",
  "command_output",
] as const;
/** `brain google disconnect`'s data (#5124). */
export interface GoogleDisconnectData {
  /**
   * `complete`, `revocation_failed` (the home is empty, but the grant may stand at Google), or `partial` (a file stayed, or the
   * disconnect could not be kept in the home: `intent: "failed"`, #5571).
   */
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  home: string;
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
    manualStep: string | null;
  };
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
  /**
   * The ledger stores it empties for the account (#5128): `google_standalone_inverses`, the inverses this
   * command's writes keep in `BRAIN_GOOGLE_LEDGER`, an `unknown` one included; none without that ledger.
   * `failed` makes the disconnect `partial`.
   */
  stores: { store: "google_standalone_inverses"; outcome: "purged" | "failed" }[];
  unreachable: string[];
}
export interface StandaloneGoogle {
  write(operation: GoogleWriteCommand, input: unknown): Promise<GoogleEnvelope>;
  status(): Promise<GoogleEnvelope>;
  connect(input: GoogleConnectInput): Promise<GoogleEnvelope>;
  /** Revokes the grant, then empties the standalone home, after the owner confirms or with `yes`. Refuses a host home. */
  disconnect(input: { yes: boolean }): Promise<GoogleEnvelope>;
  read(operation: GoogleReadCommand, input: unknown): Promise<GoogleEnvelope>;
}
/** The tool each standalone write command validates its input with. */
const WRITE_TOOLS = {
  "gmail.modify": GMAIL_TOOL_NAMES.modify,
  "gmail.draft.save": GMAIL_TOOL_NAMES.draft,
  "gmail.draft.send": GMAIL_TOOL_NAMES.send,
  "gmail.trash": GMAIL_TOOL_NAMES.trash,
} as const satisfies Record<GoogleWriteCommand, string>;
const FACTS: GoogleDecisionFacts = {
  principal: "owner",
  posture: "standalone",
  tainted: false,
  routing: "allowed",
  card_available: false,
  turn_reversible_items: 0,
};
const refusal = (
  operation: GoogleCliOperation,
  reason: string,
  message: string,
): GoogleEnvelope => ({ ok: false, operation, error: { code: "unavailable", reason, message } });
const refused = (operation: GoogleCliOperation, error: GoogleError): GoogleEnvelope => ({
  ok: false,
  operation,
  error,
});
const failure = (code: GoogleError["code"], reason: string, message: string): GoogleError => ({
  code,
  reason,
  message,
});
/** How long a standalone inverse is kept: seven days (plan §7). */
const INVERSE_LIFETIME_MS = 604_800_000;
/** A dispatched write the ledger could not settle: Google made the change, and its undo record is missing. */
const UNRECORDED_CHANGE =
  "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.";
const UNRECORDED_PART =
  "Gmail made part of this change, but its undo record could not be kept in the ledger. The partial result lists what changed.";
/** A write the ledger could not settle that confirmed no change (#5577): only the missing record is stated. */
const UNRECORDED_STOP = "Its record could not be kept in the ledger, so it has no undo.";
const UNRECORDED_NOOP =
  "No message needed this change, so nothing was sent, but its record could not be kept in the ledger.";

/**
 * A stopped write whose settlement failed (#5577). A confirmed change whose
 * next call then failed definitely is answered as the change whose undo
 * record is missing. Otherwise the write keeps its own answer, its
 * uncertainty included, and adds that the record is missing; a change is
 * claimed only where one was confirmed.
 */
function unsettled(error: GoogleError, changed: number): GoogleError {
  if (changed > 0 && error.code !== "outcome_unknown")
    return failure("unavailable", "recording_unavailable", UNRECORDED_PART);
  return {
    ...error,
    message: `${error.message} ${changed > 0 ? UNRECORDED_PART : UNRECORDED_STOP}`,
  };
}

/**
 * A connection's identity, as the token session keys it (`connectionOf`,
 * `packages/common/src/google/token/session.ts`): its grant's digest, its account and when it was connected. A
 * reconnect is another connection, even of the same account.
 */
const connectionOf = (record: GoogleTokenRecord) =>
  JSON.stringify([
    googleGrantDigest(record),
    record.account.email,
    record.account.subject ?? null,
    record.connectedAt,
  ]);

/**
 * Disconnect's purge of the account's standalone inverses (#5128), every one when the account is unknown, under
 * the write mutex, so a write that holds it finishes before its row goes. The mutex comes first: the ledger's first
 * write may hold it before it has created the ledger, so only one still missing under the mutex holds none. A
 * write that takes the mutex after the disconnect was kept refuses before it opens the ledger. `failed` when the
 * ledger or its mutex is refused or busy, or a row it selects remains.
 */
async function purgeStandaloneInverses(
  name: string,
  root: string,
  account: string | null,
): Promise<"purged" | "failed"> {
  try {
    const path = googleLedgerPath(name, root);
    const lock = await writeLock(`${path}.write-lock.sqlite`);
    if (!lock) return "failed";
    try {
      if (!existsSync(path)) return "purged";
      const ledger = openGoogleLedger(path);
      try {
        return ledger.purge("standalone_inverses", account) === 0 ? "purged" : "failed";
      } finally {
        ledger.close();
      }
    } finally {
      lock.release();
    }
  } catch {
    return "failed";
  }
}

/**
 * The standalone write mutex beside the ledger. Its inode must not be
 * replaceable by another local user, and a corrupt one is never unlinked:
 * another process may hold it, and replacing it would make two writers.
 */
async function writeLock(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const uid = process.getuid?.() ?? 0,
    directory = lstatSync(dirname(path));
  const unsafe = () =>
    new GooglePreparationError(
      failure(
        "unavailable",
        "write_lock_unsafe",
        "The Google ledger lock requires a host-owned directory not writable by others and a private, singly linked regular file.",
      ),
    );
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0)
    throw unsafe();
  try {
    closeSync(
      openSync(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      ),
    );
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077) !== 0)
    throw unsafe();
  try {
    return await acquireLock(path, 30_000);
  } catch (cause) {
    if (["SQLITE_NOTADB", "SQLITE_CORRUPT"].includes((cause as { code?: string }).code ?? ""))
      throw new GooglePreparationError(
        failure(
          "unavailable",
          "write_lock_corrupt",
          "The Google write mutex is corrupt. Stop all writers using this ledger, then remove only its .write-lock.sqlite file and retry. Replacing a possibly held lock automatically would allow concurrent writes.",
        ),
      );
    throw cause;
  }
}

export function createStandaloneGoogle(options: StandaloneGoogleOptions): StandaloneGoogle {
  const env = options.env ? resolveEnv(options.env as NodeJS.ProcessEnv) : resolveEnv();
  const selection = selectGoogleHome(env.google),
    reader = options.tokenReader ?? createGoogleTokenReader();
  const key = selection.kind === "host" ? env.google.hostTokenKey : env.google.tokenKey;
  const keyName =
    selection.kind === "host" ? "BRAIN_UI_GOOGLE_TOKEN_KEY" : "BRAIN_GOOGLE_TOKEN_KEY";
  const stderr = options.stderr ?? console.error;
  const homeCheck = () =>
    checkGoogleHome(selection.path, options.root, { rootUid: env.google.rootUid });
  function usableHome() {
    const check = homeCheck();
    if (!check.ok) throw new GoogleConnectError(check.reason, check.detail);
    if (selection.kind === "host" && !check.exists)
      throw new GoogleConnectError(
        "home_missing",
        "BRAIN_UI_GOOGLE_HOME must exist before the server boots. Create it with the server's required placement and permissions before starting the server.",
      );
    const problem = googleTokenKeyProblem(key);
    if (problem)
      throw new GoogleConnectError(
        problem,
        `${keyName} is ${problem === "token_key_unset" ? "not set" : "shorter than 32 characters"}. ${selection.kind === "host" ? "Run connect with the same BRAIN_UI_GOOGLE_TOKEN_KEY the server runs with. A different key makes the server report token_key_mismatch." : "Generate one with `openssl rand -base64 32`, set it, and connect the account."}`,
      );
    return check;
  }
  async function inspect() {
    const check = checkGovernancePolicy(options.root),
      policy = check.effective.google;
    const home = homeCheck(),
      problem = googleTokenKeyProblem(key);
    const loaded = home.ok && !problem ? await reader.read(home.path, key!) : null;
    const record = loaded?.ok ? loaded.record : null;
    // A refusal kept beside the token restricts after a restart too; one that cannot be read restricts as well (#5124).
    const kept = record && home.ok ? readGoogleRevocation(home.path, record) : null;
    const revocation: GoogleStatus["revocation"] =
      kept?.state === "revoked"
        ? { cause: "refresh_refused", at: kept.revocation.at, kept: true }
        : kept?.state === "unknown"
          ? { cause: "record_unreadable", at: null, kept: true }
          : record && session.revoked(record)
            ? { cause: "refresh_refused", at: null, kept: false }
            : null;
    // The owner's disconnect, kept in the home: it closes Google whatever the token file holds (#5571).
    const intent = home.ok ? readGoogleDisconnectIntent(home.path) : null;
    const disconnect: GoogleStatus["disconnect"] =
      intent?.state === "kept"
        ? { phase: intent.intent.phase, cause: intent.intent.cause, at: intent.intent.at }
        : intent?.state === "unknown"
          ? { phase: null, cause: "record_unreadable", at: null }
          : null;
    // A connect that has not published its connection (#5594): its token, or the one before it, is not used yet.
    const connecting = home.ok && googleConnectIncomplete(home.path);
    const required = googleReadScopes(policy.services),
      granted = record?.scopes ?? [];
    const { missing } = googleScopeDifference(granted, required),
      { broader } = googleScopeDifference(granted, googleConnectScopes(policy.services, true));
    const reason = !check.ok
      ? "policy_invalid"
      : !policy.enabled
        ? "not_enabled"
        : policy.account === null
          ? "no_account"
          : !policy.services.includes("gmail")
            ? "service_not_enabled"
            : !home.ok
              ? home.reason
              : disconnect
                ? "disconnected"
                : (problem ??
                  (loaded && !loaded.ok ? loaded.reason : null) ??
                  (record && !googleAccountsMatch(policy.account, record.account.email)
                    ? "account_mismatch"
                    : null) ??
                  (revocation ? "revoked" : null) ??
                  (missing.length ? "scopes_missing" : null) ??
                  (connecting ? "connect_incomplete" : null));
    const data: GoogleStatus = {
      state: reason ? "unavailable" : "available",
      reason,
      boundary: selection.kind,
      statement:
        selection.kind === "standalone"
          ? GOOGLE_STANDALONE_STATEMENT
          : "This CLI checks home placement and permissions only. It does not check the host's worker masks, mounts or boot-time home identity: the server fixes those at boot and checks the home's placement on every use.",
      home: {
        path: selection.path,
        source: selection.source,
        exists: existsSync(selection.path),
        ok: home.ok,
        reason: home.ok ? null : home.reason,
        hostCheck: selection.kind === "host" ? "not_checked" : null,
      },
      token: {
        path: join(selection.path, GOOGLE_TOKEN_FILE),
        present: home.ok && existsSync(join(selection.path, GOOGLE_TOKEN_FILE)),
        opens: record !== null,
        reason: !home.ok ? home.reason : (problem ?? (loaded && !loaded.ok ? loaded.reason : null)),
      },
      account: record?.account ?? null,
      scopes: {
        granted: record?.scopes ?? null,
        required,
        missing,
        broader,
        write: record ? granted.includes(GOOGLE_GMAIL_WRITE_SCOPE) : null,
        warning: broader.length
          ? "The token grants scopes beyond the ones brain google connect asks for. Connect the account again."
          : null,
      },
      connectedAt: record?.connectedAt ?? null,
      revocation,
      disconnect,
      policy: {
        status: check.status,
        enabled: policy.enabled,
        account: policy.account,
        services: [...policy.services],
        read: policy.modes.read,
        standalone_reversible: policy.standalone.reversible,
      },
    };
    return { data, record };
  }
  const session = createGoogleTokenSession({
    load: async () => {
      const { data, record } = await inspect();
      return data.state === "available" && record
        ? { ok: true, record }
        : { ok: false, reason: data.reason ?? "token_missing" };
    },
    ...(options.tokenFetch ? { fetch: options.tokenFetch } : {}),
    // Google refused the grant: kept beside the token, so the next command makes no Google call either.
    persistRevocation: (record) => {
      const check = homeCheck();
      if (!check.ok) throw new Error(check.reason);
      writeGoogleRevocation(check.path, record, new Date());
    },
    report: (event) => {
      if (event.kind === "revoked")
        try {
          stderr(
            "Google refused to refresh the connected account's access: it was revoked. Run brain google disconnect, or connect again.",
          );
        } catch {
          /* Diagnostic only. */
        }
    },
  });
  return {
    /**
     * The reversible writes (#4213): `gmail.modify` and a draft create, card-less
     * under `google.standalone.reversible: allow`, with the inverse committed in
     * the private ledger before Google is called, and each message a modify
     * changed recorded before its next call (#5520). A terminal shows no card, so a
     * draft update, which escalates without the host's snapshot store, refuses
     * (plan §10), and Google's confirmation of a write is always declined. A
     * send and a trash are irreversible, so the decision refuses them
     * (`policy_denied/standalone_irreversible`) before any credential, ledger
     * or request (#4214). The server's home refuses `host_home`, as
     * disconnect does, before the credential, the ledger or any request: an
     * undo record kept through it would be out of both disconnects' reach
     * (#5128). Under the write lock the connection is read again before
     * anything is sent or the ledger opened: a disconnect kept since refuses
     * `disconnected`, another connection `connection_changed` (#5128).
     */
    async write(operation, input) {
      const call = parseGoogleToolCall(WRITE_TOOLS[operation], input);
      if (!call.ok) return refused(operation, call.error);
      if (call.call.operation !== operation)
        return refused(
          operation,
          failure(
            "invalid_input",
            "operation_mismatch",
            "The input names a different operation than the call.",
          ),
        );
      if (call.call.tool === GMAIL_TOOL_NAMES.draft && call.call.input.action === "reply")
        return refused(
          operation,
          failure(
            "policy_denied",
            "standalone_reply_unsupported",
            "brain google does not compose replies; reply from a hosted conversation.",
          ),
        );
      const load = () => {
        const check = checkGovernancePolicy(options.root);
        return { check, policy: check.effective.google };
      };
      const { check, policy } = load();
      if (!check.ok)
        return refusal(operation, "policy_invalid", "The governance policy could not be read.");
      // Every step but the targets' labels, before any credential, ledger or request.
      const gate = decideGoogleCall(
        { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } },
        { operation, input: call.call.input },
        FACTS,
      );
      if (gate.outcome !== "admitted")
        return refused(
          operation,
          gate.outcome === "refused"
            ? gate.error
            : failure("policy_denied", "needs_card", "brain google cannot ask for approval."),
        );
      // The decision never admits an irreversible call here; nothing but a modify or a draft save runs past it.
      if (call.call.tool !== GMAIL_TOOL_NAMES.modify && call.call.tool !== GMAIL_TOOL_NAMES.draft)
        throw new Error("brain google admitted an irreversible write");
      // The server's disconnect never purges this command's undo records, and brain google disconnect refuses the server's home (#5128).
      if (selection.kind === "host")
        return refusal(
          operation,
          "host_home",
          "BRAIN_UI_GOOGLE_HOME is the server's home: an undo record this command keeps for a write through it would be out of reach of both the server's disconnect and brain google disconnect. " +
            "Make the change in a hosted conversation, or write through a standalone home connected with brain google connect --write. Nothing was sent.",
        );
      if (!env.googleLedger)
        return refusal(
          operation,
          "ledger_unset",
          "Set BRAIN_GOOGLE_LEDGER outside the brain to record the inverse before a write.",
        );
      const inspected = await inspect(),
        { data } = inspected;
      if (data.state !== "available" || !data.account || !inspected.record)
        return refusal(
          operation,
          data.reason ?? "token_missing",
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
      const connection = connectionOf(inspected.record);
      // A read-only connection: refused before the ledger, its lock or any request (#5518).
      if (data.scopes.write !== true)
        return refusal(
          operation,
          "write_scope_missing",
          "This Google account was connected without Gmail write access; nothing was sent. Run brain google connect --write to grant it.",
        );
      const account = data.account.email.toLowerCase();
      const client = createGoogleMcpClient({
        account: policy.account!,
        server: "gmail",
        fetch: options.fetch,
        accessToken: (signal) => session.accessToken(signal),
        onInvalidToken: (signal) => session.onInvalidToken(signal),
        approve: googleApproval(options.terminal === undefined ? googleTerminal : options.terminal),
      });
      let release: (() => void) | undefined,
        ledger: ReturnType<typeof openGoogleLedger> | undefined;
      let id: string | undefined,
        dispatched = false,
        settled = false;
      try {
        const path = googleLedgerPath(env.googleLedger, options.root);
        const lock = await writeLock(`${path}.write-lock.sqlite`);
        if (!lock)
          return refusal(
            operation,
            "write_busy",
            "Another standalone Google write is running; try again when it finishes.",
          );
        release = () => lock.release();
        // Disconnect purges under this lock (#5128): the connection is read again before any request, settlement or
        // record, so a write that waited for the lock never acts after a disconnect kept since, or on another connection.
        const locked = await inspect();
        if (locked.data.state !== "available" || !locked.record)
          return refusal(
            operation,
            locked.data.reason ?? "token_missing",
            "The Google credential is unavailable. Run brain google status for the reason.",
          );
        if (connectionOf(locked.record) !== connection)
          return refusal(
            operation,
            "connection_changed",
            "The Google connection changed while this write waited for the write lock. Nothing was sent; run it again.",
          );
        ledger = openGoogleLedger(path);
        // Under the lock no other standalone write runs, and this one has no row yet: every prepared row died before it settled (#5520, #5577).
        const interrupted = ledger.settleInterruptedStandalone();
        if (interrupted.settled > 0) {
          try {
            stderr(
              `Google writes: settled ${interrupted.settled} interrupted Gmail ${interrupted.settled === 1 ? "write" : "writes"} as unknown.`,
            );
          } catch {
            /* An owner diagnostic cannot change the write. */
          }
        }
        // One unreadable record stops nothing: it is kept as stored and named once (#5592).
        for (const unreadable of interrupted.unreadable) {
          try {
            stderr(
              `Google writes: interrupted Gmail write ${unreadable} has an unreadable record; it was settled unknown with its record kept as stored.`,
            );
          } catch {
            /* An owner diagnostic cannot change the write. */
          }
        }
        const ctx = {
          client,
          account,
          hiddenLabels: gmailHiddenLabels(policy),
          signal: new AbortController().signal,
        };
        const prepared =
          call.call.tool === GMAIL_TOOL_NAMES.modify
            ? await prepareGmailModify(ctx, call.call.input)
            : await prepareGmailDraft(
                ctx,
                call.call.input as Parameters<typeof prepareGmailDraft>[1],
                { createdByBrainKit: false, fingerprint: null },
              );
        /** The full decision with the pre-read facts, under the policy as it reads now. */
        const decide = (): GoogleError | null => {
          const current = load();
          // The pre-reads went to Google, so this says only what holds either way (#5563).
          if (!current.check.ok || JSON.stringify(current.policy) !== JSON.stringify(policy))
            return failure(
              "policy_denied",
              "policy_changed",
              "The policy changed before dispatch; nothing was changed.",
            );
          const decision = decideGoogleCall(
            current.policy,
            { operation, input: call.call.input, facts: prepared.classificationFacts },
            { ...FACTS, ...prepared.facts },
          );
          return decision.outcome === "admitted"
            ? null
            : decision.outcome === "refused"
              ? decision.error
              : failure("policy_denied", "needs_card", "brain google cannot ask for approval.");
        };
        const refusal_ = decide();
        if (refusal_) return refused(operation, refusal_);
        id = randomUUID();
        const at = Date.now();
        ledger.prepareStandalone({
          id,
          brain_id: googleBrainId(options.root),
          account_identity: account,
          operation: operation as "gmail.modify" | "gmail.draft.save",
          inverse: prepared.inverse.inverse,
          precondition: prepared.inverse.precondition,
          created_at: at,
          expires_at: at + INVERSE_LIFETIME_MS,
        });
        let dispatches = 0,
          checked = false;
        const result = await prepared.execute({
          admit: () => {
            if (settled || dispatches >= prepared.dispatches)
              return failure(
                "policy_denied",
                "admission_closed",
                "This write's admission is closed.",
              );
            const failed = decide();
            if (failed) return failed;
            dispatches++;
            dispatched = true;
            return null;
          },
          // A write that needs no request still passes the same decision once.
          check: () => {
            if (settled || checked || prepared.dispatches !== 0)
              return failure(
                "policy_denied",
                "admission_closed",
                "This write's admission is closed.",
              );
            const failed = decide();
            if (failed) return failed;
            checked = true;
            return null;
          },
          // Each changed message is recorded before the next call (#5520).
          changed: async (messageId) => {
            if (settled || !dispatched || !id)
              throw new Error("No prepared modify inverse records this change");
            ledger!.recordStandaloneChange(id, messageId);
          },
          // A terminal shows no card, so Google's confirmation is declined (#4211 scope 6).
          confirm: () => GMAIL_CONFIRMATION_NOT_SHOWN,
          answer: () => GMAIL_CONFIRMATION_NOT_SHOWN,
          unanswered: () => {},
          unsent: () => {},
        });
        settled = true;
        if (!result.ok && result.notDispatched) dispatched = false;
        /** A dispatched call's ambiguous failure may have changed Gmail: unknown, as the host answers it. */
        const outcome = (error: GoogleError) =>
          dispatched && (error.code === "upstream_error" || error.code === "outcome_unknown")
            ? failure(
                "outcome_unknown",
                error.reason ?? "write_unconfirmed",
                "The write may have happened; check before trying again.",
              )
            : error;
        // A settle that fails after Google made a change never answers as if its undo were recorded;
        // one after a stopped write keeps the write's own answer, its partial and its draft id (#5577).
        if (!result.ok && result.partial) {
          const error = outcome(result.error),
            partial = result.partial.result;
          // A failed call that may have run leaves its message unknown: the inverse is not resolved, so it is kept unknown (#5577).
          try {
            ledger.settleStandalone(
              id,
              partial.unknown_message_ids.length > 0 ? "unknown" : "confirmed",
              undefined,
              result.partial.inverse,
            );
          } catch {
            return {
              ...refused(operation, unsettled(error, partial.changed_message_ids.length)),
              partial,
            } as GoogleEnvelope;
          }
          return { ...refused(operation, error), partial } as GoogleEnvelope;
        }
        if (!result.ok) {
          // A draft Google answered with but could not be verified stays a known target, never executable.
          const known = dispatched ? result.unverified : undefined,
            error = outcome(result.error);
          const answer = (failed: GoogleError): GoogleEnvelope =>
            known
              ? { ok: false, operation, error: failed, draft_id: known.id }
              : refused(operation, failed);
          try {
            ledger.settleStandalone(
              id,
              dispatched ? "unknown" : "withdrawn",
              known ? { id: known.id, verified: false } : undefined,
            );
          } catch (cause) {
            if (!dispatched) throw cause;
            return answer(unsettled(error, 0));
          }
          return answer(error);
        }
        try {
          ledger.settleStandalone(id, "confirmed", result.inverseResult);
        } catch {
          // A modify whose messages already held the change sent nothing: there is no change to claim.
          if (!dispatched) return refusal(operation, "recording_unavailable", UNRECORDED_NOOP);
          // Google confirmed the change: its record stays unknown where it still can, never executable, with what Google
          // confirmed, and the answer keeps the draft's id (#5577). A modify keeps every message Google confirmed changed,
          // the last one's included when its own record failed too (#5592).
          const draftId = result.inverseResult?.id;
          const earned =
            "message_ids" in result.result
              ? (unknownGmailModifyInverse(prepared.inverse.inverse, result.result.message_ids) ??
                undefined)
              : undefined;
          try {
            ledger.settleStandalone(
              id,
              "unknown",
              draftId ? { id: draftId, verified: false } : undefined,
              earned,
            );
          } catch {
            /* No row is left to keep it: the answer still says the undo record is missing. */
          }
          const unrecorded = failure("unavailable", "recording_unavailable", UNRECORDED_CHANGE);
          return draftId
            ? { ok: false, operation, error: unrecorded, draft_id: draftId }
            : refused(operation, unrecorded);
        }
        return { ok: true, operation, data: result.result };
      } catch (cause) {
        if (id && ledger) {
          try {
            ledger.settleStandalone(id, dispatched ? "unknown" : "withdrawn");
          } catch {
            /* A retained prepared inverse is never executable. */
          }
        }
        return refused(
          operation,
          dispatched
            ? failure(
                "outcome_unknown",
                "write_unconfirmed",
                "The write may have happened; check before trying again.",
              )
            : cause instanceof GooglePreparationError
              ? cause.error
              : failure(
                  "unavailable",
                  "recording_unavailable",
                  "The write could not be prepared or recorded; nothing was changed.",
                ),
        );
      } finally {
        settled = true;
        ledger?.close();
        release?.();
      }
    },
    async status() {
      return { ok: true, operation: "status", data: (await inspect()).data };
    },
    async connect(input) {
      try {
        const check = checkGovernancePolicy(options.root),
          policy = check.effective.google;
        if (!check.ok)
          return refusal("connect", "policy_invalid", "The governance policy could not be read.");
        const address = input.address ?? policy.account;
        if (!address)
          return refusal(
            "connect",
            "no_account",
            "Give an address or set google.account in the governance policy.",
          );
        if (!isGoogleAccountAddress(address))
          return {
            ok: false,
            operation: "connect",
            error: {
              code: "invalid_input",
              reason: "account_invalid",
              message: "The Google account must be one plain address.",
            },
          };
        const home = usableHome();
        if (!home.exists) {
          mkdirSync(home.path, { recursive: true, mode: 0o700 });
          chmodSync(home.path, 0o700);
        }
        usableHome();
        const existing = await reader.read(home.path, key!);
        const data = await connectGoogleOAuth(input, {
          home: home.path,
          key: key!,
          address,
          scopes: googleConnectScopes(policy.services, input.write),
          ...(existing.ok ? { existing: existing.record } : {}),
          deps: { ...options.oauth, stderr },
          checkHome: () => {
            usableHome();
          },
        });
        return { ok: true, operation: "connect", data };
      } catch (error) {
        return error instanceof GoogleConnectError
          ? refusal("connect", error.reason, error.message)
          : refusal(
              "connect",
              "connect_failed",
              "Google connect could not finish. Check the home and client file, then start again.",
            );
      }
    },
    async disconnect({ yes }) {
      if (selection.kind === "host")
        return refusal(
          "disconnect",
          "host_home",
          "BRAIN_UI_GOOGLE_HOME is the server's home: its chats and stores are out of this command's reach. " +
            "Disconnect through the server's disconnect action (POST /api/google/disconnect), which revokes the grant, removes the token and purges the server's Google data.",
        );
      const check = homeCheck();
      if (!check.ok)
        return refusal(
          "disconnect",
          check.reason,
          `${check.detail} Fix the home's placement or permissions, then disconnect again.`,
        );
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
      const revoke: GoogleDisconnectPlan["revoke"] =
        record && !already
          ? { will: true }
          : {
              will: false,
              why: already
                ? "Google already refused this grant"
                : !stored || (read?.ok === false && read.reason === "token_missing")
                  ? "no token is stored"
                  : `the token cannot be opened: ${problem ?? (read && !read.ok ? read.reason : "unknown")}`,
            };
      // The ledger this command's writes keep their inverses in: its store for the account goes too (#5128).
      const ledgerName = env.googleLedger;
      const plan: GoogleDisconnectPlan = {
        account: record?.account.email ?? null,
        home: check.path,
        files,
        revoke,
        stores: ledgerName ? ["google_standalone_inverses"] : [],
        unreachable: [...GOOGLE_STANDALONE_UNREACHABLE],
      };
      if (!yes) {
        const confirm = options.confirm === undefined ? googleDisconnectConfirm : options.confirm;
        let answer: boolean | null = null;
        try {
          answer = confirm ? await confirm(plan) : null;
        } catch {
          answer = null;
        }
        if (answer === null)
          return {
            ok: false,
            operation: "disconnect",
            error: {
              code: "invalid_input",
              reason: "confirmation_required",
              message:
                "Disconnect deletes the stored token and revokes its access. Confirm it on a terminal, or pass --yes. Nothing was changed.",
            },
          };
        if (!answer)
          return {
            ok: false,
            operation: "disconnect",
            error: {
              code: "approval_declined",
              reason: "declined",
              message: "Disconnect was not confirmed. Nothing was changed.",
            },
          };
      }
      // Kept before anything is revoked or removed (#5571): every later command refuses until a connect completes.
      const generation = check.exists ? readGoogleGeneration(check.path) : null;
      const connection =
        generation !== null && /^[a-f0-9]{32}$/.test(generation) ? generation : null;
      let intent: GoogleDisconnectData["intent"] = null;
      if (check.exists) {
        try {
          writeGoogleDisconnectIntent(
            check.path,
            { connection, phase: "started", cause: null },
            new Date(),
          );
          intent = "kept";
        } catch {
          intent = "failed";
        }
      }
      let revocation: GoogleDisconnectData["revocation"];
      if (already) revocation = { state: "already_revoked", reason: null, manualStep: null };
      else if (!record) {
        const missing = !stored || (read?.ok === false && read.reason === "token_missing");
        revocation = missing
          ? { state: "no_token", reason: null, manualStep: null }
          : {
              state: "failed",
              reason: problem ?? (read && !read.ok ? read.reason : "token_unreadable"),
              manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`,
            };
      } else {
        const revoked = await revokeGoogleGrant(
          record,
          options.oauth?.fetch ? { fetch: options.oauth.fetch } : {},
        );
        revocation = revoked.ok
          ? { state: revoked.state, reason: null, manualStep: null }
          : {
              state: "failed",
              reason: revoked.reason,
              manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`,
            };
      }
      // Awaited work happened: the home is checked again before anything in it is removed.
      const still = homeCheck();
      const purged = still.ok
        ? still.exists
          ? purgeGoogleHome(still.path)
          : { token: "absent" as const, removed: [], failed: [] }
        : { token: "failed" as const, removed: [], failed: [{ name: ".", code: still.reason }] };
      // The kept disconnect says how its home step ended; a failure to say so leaves `started`, which restricts all the same.
      if (intent === "kept" && still.ok) {
        const cause =
          purged.token === "failed"
            ? ("token_not_removed" as const)
            : revocation.state === "failed"
              ? ("revocation_failed" as const)
              : null;
        try {
          writeGoogleDisconnectIntent(
            still.path,
            { connection, phase: "ended", cause },
            new Date(),
          );
        } catch {
          /* `started` stays, and restricts. */
        }
      }
      // The account's standalone inverses, as its writes keyed them; every one when the token did not open (#5128).
      const stores: GoogleDisconnectData["stores"] = ledgerName
        ? [
            {
              store: "google_standalone_inverses",
              outcome: await purgeStandaloneInverses(
                ledgerName,
                options.root,
                record ? record.account.email.toLowerCase() : null,
              ),
            },
          ]
        : [];
      // Nothing the account gave stays in this process: the session's tokens and the reader's decrypted record.
      session.forget();
      reader.forget();
      // A disconnect that could not be kept in the home is not done: a later command would not know of it.
      const local =
        purged.token !== "failed" &&
        purged.failed.length === 0 &&
        intent !== "failed" &&
        stores.every((store) => store.outcome === "purged");
      const data: GoogleDisconnectData = {
        status: !local
          ? "partial"
          : revocation.state === "failed"
            ? "revocation_failed"
            : "complete",
        account: record?.account.email ?? null,
        home: check.path,
        revocation,
        token: purged.token,
        intent,
        removed: purged.removed,
        failed: purged.failed,
        stores,
        unreachable: [...GOOGLE_STANDALONE_UNREACHABLE],
      };
      return { ok: true, operation: "disconnect", data };
    },
    async read(operation, input) {
      const check = checkGovernancePolicy(options.root),
        policy = check.effective.google;
      if (!check.ok)
        return refusal(operation, "policy_invalid", "The governance policy could not be read.");
      const tool =
        operation === "gmail.search" ? "brain_google_gmail_search" : "brain_google_gmail_read";
      const parsed = parseGoogleToolCall(tool, input);
      if (!parsed.ok) return { ok: false, operation, error: parsed.error };
      const derived = googleOperationOf(parsed.call.tool, parsed.call.input);
      if (derived !== operation)
        return {
          ok: false,
          operation,
          error: {
            code: "invalid_input",
            reason: "operation_mismatch",
            message: "The input names a different operation than the call.",
          },
        };
      const gate = decideGoogleCall(
        { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } },
        { operation: derived, input: parsed.call.input },
        FACTS,
      );
      if (gate.outcome !== "admitted")
        return {
          ok: false,
          operation,
          error:
            gate.outcome === "refused"
              ? gate.error
              : {
                  code: "policy_denied",
                  reason: "needs_card",
                  message: "This call needs an approval surface.",
                },
        };
      const { data } = await inspect();
      if (data.state !== "available")
        return refusal(
          operation,
          data.reason!,
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
      const transport = createGoogleMcpClient({
        account: policy.account!,
        server: "gmail",
        fetch: options.fetch,
        accessToken: (signal) => session.accessToken(signal),
        onInvalidToken: (signal) => session.onInvalidToken(signal),
        approve: googleApproval(options.terminal === undefined ? googleTerminal : options.terminal),
      });
      const reads = createGmailReads();
      const names =
        decideGoogleCall(
          policy,
          { operation: "gmail.labels.list", input: { target: "labels" } },
          FACTS,
        ).outcome === "admitted";
      if (parsed.call.tool === "brain_google_gmail_search") {
        const search = parsed.call.input;
        if (search.cursor !== undefined)
          return {
            ok: false,
            operation,
            error: {
              code: "invalid_input",
              reason: "cursor",
              message:
                "Standalone searches have no persistent cursor. Search again without --cursor.",
            },
          };
        const [page, labels] = await Promise.all([
          transport.execute(
            "gmail.search",
            {
              query: search.query,
              ...(search.limit !== undefined ? { pageSize: search.limit } : {}),
            },
            undefined,
            gmailHiddenLabels(policy),
          ),
          reads.labelsOf(transport, names),
        ]);
        if (!page.ok) return { ok: false, operation, error: page.error };
        if (page.omitted?.length) {
          const causes = page.omitted
            .map(({ code, reason }) => (reason ? `${code}/${reason}` : code))
            .join(", ");
          try {
            stderr(
              `Gmail search omitted ${page.omitted.length} unreadable hit${page.omitted.length === 1 ? "" : "s"}: ${causes}.`,
            );
          } catch {
            /* An owner diagnostic cannot change the search answer. */
          }
        }
        return {
          ok: true,
          operation,
          data: reads.searchResult(policy, search, page.value, labels, null),
        };
      }
      if (parsed.call.tool !== "brain_google_gmail_read")
        return refusal(operation, "unlisted_operation", "This is not a Gmail read.");
      const result = await reads.read(transport, policy, parsed.call.input, FACTS, derived, names);
      return "kind" in result
        ? { ok: true, operation, data: result }
        : { ok: false, operation, error: result };
    },
  };
}
