/** Standalone glue over the same token session, MCP reads and writes, decisions and projections as the host. */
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
} from "@schlessera/brain-common/internal/google-ledger";
import { acquireLock } from "../compute/lock.js";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_TOKEN_FILE,
  googleTokenKeyProblem,
  type GoogleTokenFetch,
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
import { googleApproval, googleTerminal, type GoogleTerminal } from "./approval.js";

export type GoogleReadCommand =
  | "gmail.search"
  | "gmail.thread.get"
  | "gmail.message.get"
  | "gmail.draft.get"
  | "gmail.labels.list";
export type GoogleWriteCommand =
  | "gmail.modify"
  | "gmail.draft.save"
  | "gmail.draft.send"
  | "gmail.trash";
export type GoogleCliOperation =
  | "status"
  | "connect"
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

export interface GoogleStatus {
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
  policy: {
    status: GovernancePolicyCheck["status"];
    enabled: boolean;
    account: string | null;
    services: string[];
    read: GooglePolicy["modes"]["read"];
    standalone_reversible: GooglePolicy["standalone"]["reversible"];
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
  stderr?: (line: string) => void;
}
export interface GoogleConnectInput {
  address?: string;
  write: boolean;
  remote: boolean;
  authUrl?: string;
  credentials?: string;
}
export interface StandaloneGoogle {
  write(operation: GoogleWriteCommand, input: unknown): Promise<GoogleEnvelope>;
  status(): Promise<GoogleEnvelope>;
  connect(input: GoogleConnectInput): Promise<GoogleEnvelope>;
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
    reader = createGoogleTokenReader();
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
              : (problem ??
                (loaded && !loaded.ok ? loaded.reason : null) ??
                (record && !googleAccountsMatch(policy.account, record.account.email)
                  ? "account_mismatch"
                  : null) ??
                (missing.length ? "scopes_missing" : null));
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
     * or request (#4214).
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
      if (!env.googleLedger)
        return refusal(
          operation,
          "ledger_unset",
          "Set BRAIN_GOOGLE_LEDGER outside the brain to record the inverse before a write.",
        );
      const { data } = await inspect();
      if (data.state !== "available" || !data.account)
        return refusal(
          operation,
          data.reason ?? "token_missing",
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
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
        ledger = openGoogleLedger(path);
        // Under the lock no other standalone write runs, and this one has no row yet: every prepared row died before it settled (#5520, #5577).
        const interrupted = ledger.settleInterruptedStandalone();
        if (interrupted > 0) {
          try {
            stderr(
              `Google writes: settled ${interrupted} interrupted Gmail ${interrupted === 1 ? "write" : "writes"} as unknown.`,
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
          // confirmed, and the answer keeps the draft's id (#5577).
          const draftId = result.inverseResult?.id;
          try {
            ledger.settleStandalone(
              id,
              "unknown",
              draftId ? { id: draftId, verified: false } : undefined,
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
