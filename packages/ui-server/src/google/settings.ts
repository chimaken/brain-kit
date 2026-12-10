/**
 * Settings › Google (#4218; plan §9 "Settings"): what the section reads, the
 * endpoint check, and how its controls change the policy.
 *
 * - **The read** combines the host's credential check (`status()`, which
 *   reaches no network), the policy in force, the last endpoint check and the
 *   policy file the controls edit. Nothing here contacts Google for it, and
 *   no field carries a token, a secret or mail.
 * - **The endpoint check** lists each turned-on endpoint's tool catalog once
 *   (`tools/list` through a fresh `createGoogleMcpClient`, whose memory-only
 *   catalog is then dropped), never a mail read and never a tool call. An
 *   endpoint the policy names twice is checked once. One check runs at a
 *   time per host: a check asked for while one runs joins it and gets its
 *   answer. It runs only while the host's credential is available, so a
 *   restricted or disconnected account sends nothing, and only as one of the
 *   tools host's flights (`GoogleToolsHost.admit`, #4218 review F2): the
 *   disconnect fence refuses it before it asks for a token and aborts it in
 *   flight, as it does a call, and host shutdown aborts it too. A check sends
 *   a request only while some caller it answers is still the Google owner
 *   (review F3). A check the fence, shutdown or lost authority stopped
 *   records nothing.
 * - **Editing** adds no policy writer, as Settings › Apify does not
 *   (`createApifyPolicyEdits`, `../apify/settings.ts`): a control names the
 *   complete new value of one key (`GOOGLE_POLICY_EDIT_SCHEMA`), this module
 *   turns it into the complete proposed `governance.md` and hands it to the
 *   existing policy proposals, and only the owner's approval of that exact
 *   review writes it, inside a `user` journal window.
 */
import {
  checkGovernancePolicy,
  GOVERNANCE_POLICY_PATH,
} from "@schlessera/brain-common/internal/governance-policy";
import {
  GOOGLE_OPERATION_SPECS,
  GOOGLE_OPERATIONS,
  parseGoogleMailbox,
  type GoogleError,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import {
  createGoogleMcpClient,
  GOOGLE_MCP_ENDPOINTS,
  type McpFetch,
  type McpServer,
} from "@schlessera/brain-common/internal/google-mcp";
import { GOOGLE_GMAIL_WRITE_SCOPE } from "@schlessera/brain-common/internal/google-token";
import type {
  GoogleEndpointRead,
  GoogleEndpointState,
  GoogleScopeRead,
  GoogleSettingsAccountRead,
  GoogleSettingsPolicyRead,
  GoogleSettingsRead,
  GooglePolicyProposalRead,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_TRAINING_VOICE_PROVIDERS,
  type GooglePolicyEdit,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { editPolicyBlock, PolicyBlockError, type PolicyPlain } from "../brain/policy-block.js";
import type { PolicyProposals } from "../brain/policy-proposal.js";
import {
  createOwnerPolicyReviews,
  type OwnerPolicyJournal,
} from "../brain/owner-policy-reviews.js";
import { governancePolicyReaderFor } from "../brain/governance-policy.js";
import type { GoogleAvailabilityStatus, GoogleCredential } from "./credential.js";
import type { GoogleToolsHost } from "./host.js";

/** A refusal with an HTTP status and a fixed message; it never carries policy text, a secret or Google's words. */
export class GoogleSettingsError extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GoogleSettingsError";
  }
}

/* ── Policy ─────────────────────────────────────────────────────────────── */

/** The policy file as Settings shows and edits it: the effective `google` block, its hash and whether it is valid. */
function readGoogleSettingsPolicy(brainPath: string): GoogleSettingsPolicyRead {
  const checked = checkGovernancePolicy(brainPath);
  const google = checked.effective.google;
  return {
    path: GOVERNANCE_POLICY_PATH,
    hash: checked.content_hash,
    valid: checked.ok,
    enabled: checked.ok && google.enabled,
    account: google.account,
    services: [...google.services],
    modes: { ...google.modes },
    operations: GOOGLE_OPERATIONS.map((id) => ({
      id,
      base: GOOGLE_OPERATION_SPECS[id].base,
      override: google.operations[id] ?? null,
    })),
    sendTo: [...google.gmail.send_to],
    hiddenLabels: [...google.gmail.hidden_labels],
  };
}

/** The policy's account as the training gate and the voice check normalize it, or null. */
function googlePolicyAccount(policy: Pick<GooglePolicy, "account">): string | null {
  if (!policy.account) return null;
  const mailbox = parseGoogleMailbox(policy.account);
  return mailbox.ok ? mailbox.mailbox.address : null;
}

/** Whether a policy lets Brain change mail at all: some write operation's mode at its own class is not `deny`. */
function googlePolicyWrites(
  policy: Pick<GooglePolicy, "enabled" | "services" | "modes" | "operations">,
): boolean {
  if (!policy.enabled || !policy.services.includes("gmail")) return false;
  return GOOGLE_OPERATIONS.some((operation) => {
    const base = GOOGLE_OPERATION_SPECS[operation].base;
    return base !== "read" && (policy.operations[operation] ?? policy.modes[base]) !== "deny";
  });
}

const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/** Google answers the `email` scope by its long name; both name one scope. */
const scopeName = (scope: string) =>
  scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope;

/**
 * Every scope the grant holds or the policy needs: the needed ones first, in
 * the order connect asks for them, then any other the grant holds. Gmail needs
 * the read and identity scopes, and a policy that lets Brain change mail
 * Gmail's write scope; a policy that turns Gmail off needs none.
 */
function googleScopeReads(
  granted: readonly string[],
  policy: Pick<GooglePolicy, "enabled" | "services" | "modes" | "operations">,
): GoogleScopeRead[] {
  const gmail = policy.enabled && policy.services.includes("gmail");
  const needed = gmail
    ? [
        READ_SCOPE,
        "openid",
        "email",
        ...(googlePolicyWrites(policy) ? [GOOGLE_GMAIL_WRITE_SCOPE] : []),
      ]
    : [];
  const held = new Map(granted.map((scope) => [scopeName(scope), scope]));
  const reads: GoogleScopeRead[] = needed.map((scope) => ({
    scope: held.get(scope) ?? scope,
    granted: held.has(scope),
    needed: true,
  }));
  for (const [name, scope] of held)
    if (!needed.includes(name)) reads.push({ scope, granted: true, needed: false });
  return reads;
}

/** The account as the section draws it, from the host's credential check and the policy in force. */
function googleSettingsAccount(
  status: GoogleAvailabilityStatus,
  policy: Pick<GooglePolicy, "enabled" | "services" | "modes" | "operations">,
): GoogleSettingsAccountRead {
  return {
    state: status.state,
    reason: status.reason,
    detail: status.detail,
    email: status.account?.email ?? null,
    connectedAt: status.connectedAt,
    scopes: status.scopes ? googleScopeReads(status.scopes, policy) : null,
    write: status.writeScope,
    policyWrites: googlePolicyWrites(policy),
    revocation: status.revocation ? { ...status.revocation } : null,
    disconnect: status.disconnect ? { ...status.disconnect } : null,
  };
}

/* ── Endpoint check ─────────────────────────────────────────────────────── */

/** The services the policy in force turns on, as MCP servers, each once however often the policy names it (review F4). */
const servicesOf = (policy: Pick<GooglePolicy, "enabled" | "services">): McpServer[] =>
  policy.enabled
    ? [...new Set<string>(policy.services)].flatMap((service) =>
        Object.hasOwn(GOOGLE_MCP_ENDPOINTS, service) ? [service as McpServer] : [],
      )
    : [];

/** Refusals the endpoint or the credential gave; anything else means the endpoint gave no usable answer. */
const REFUSED = new Set([
  "unavailable",
  "forbidden",
  "rate_limited",
  "approval_denied",
  "policy_denied",
]);
const REASON = /^[a-z0-9_]{1,64}$/u;

/** One failed catalog read as a state and the host's own reason code, never Google's words. */
function endpointFailure(error: GoogleError): { state: GoogleEndpointState; reason: string } {
  const reason = error.reason && REASON.test(error.reason) ? error.reason : error.code;
  return { state: REFUSED.has(error.code) ? "refused" : "not_answered", reason };
}

/**
 * Why a check sent nothing or kept nothing: the credential is not available
 * (its reason), the policy names no account (`account_missing`), the
 * disconnect fence refused or took it (`disconnected`), the host is shutting
 * down (`shutting_down`), or no caller is the Google owner any more
 * (`not_authorized`; each route then refuses its own caller).
 */
interface GoogleEndpointCheckRefusal {
  refused: string;
}

interface GoogleEndpointCheckOptions {
  credential: Pick<GoogleCredential, "status" | "accessToken" | "onInvalidToken">;
  /** The tools host's admission: a check runs as one of its flights, under its disconnect fence (review F2). */
  admission: Pick<GoogleToolsHost, "admit">;
  /** Aborted once the host begins to shut down: a running check stops, and a later one refuses. */
  shutdown?: AbortSignal;
  /** A test's loopback MCP server; production calls Google's fixed endpoint. */
  fetch?: McpFetch;
  now?: () => number;
  /** Deadline per catalog request. Defaults to the transport's read deadline. */
  timeoutMs?: number;
}

type EndpointSeen = { state: GoogleEndpointState; reason: string | null; at: string };

/**
 * The host's endpoint check, and what its last run found for each endpoint.
 * One run at a time: `check` while a run is in flight returns that run.
 */
export function createGoogleEndpointCheck(options: GoogleEndpointCheckOptions) {
  const now = options.now ?? Date.now;
  const last = new Map<McpServer, EndpointSeen>();
  let running: {
    answer: Promise<GoogleEndpointRead[] | GoogleEndpointCheckRefusal>;
    callers: Array<() => boolean>;
  } | null = null;

  /** Each endpoint the policy turns on, as its last check found it. */
  function views(policy: Pick<GooglePolicy, "enabled" | "services">): GoogleEndpointRead[] {
    return servicesOf(policy).map((service) => {
      const seen = last.get(service);
      return {
        service,
        url: GOOGLE_MCP_ENDPOINTS[service],
        state: seen?.state ?? "unchecked",
        reason: seen?.reason ?? null,
        checkedAt: seen?.at ?? null,
      };
    });
  }

  async function run(
    policy: Pick<GooglePolicy, "enabled" | "services" | "account">,
    authorized: () => boolean,
  ): Promise<GoogleEndpointRead[] | GoogleEndpointCheckRefusal> {
    const services = servicesOf(policy);
    if (services.length === 0) return [];
    const account = googlePolicyAccount(policy);
    if (!account) return { refused: "account_missing" };
    // The credential's own check reaches no network: an unavailable account sends Google nothing.
    const status = await options.credential.status(account);
    if (status.state !== "available") return { refused: status.reason ?? "probe_failed" };
    const found = await options.admission.admit(async (signal) => {
      // The fence's signal, ended by shutdown too: an aborted request is never retried, and the next one never starts.
      const stop = options.shutdown ? AbortSignal.any([signal, options.shutdown]) : signal;
      const seen = new Map<McpServer, EndpointSeen>();
      for (const service of services) {
        // The caller's authority is current when a request starts and again when it leaves (review F3).
        if (!authorized()) return { refused: "not_authorized" };
        // A fresh client per check, so its catalog is listed now; it is dropped with the client.
        const client = createGoogleMcpClient({
          account,
          server: service,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          accessToken: (tokenSignal) => options.credential.accessToken(tokenSignal, account),
          onInvalidToken: (tokenSignal) => options.credential.onInvalidToken(tokenSignal, account),
          admitRequest: () => (authorized() ? null : "not_authorized"),
        });
        let outcome: { state: GoogleEndpointState; reason: string | null };
        try {
          const listed = await client.start(stop);
          outcome = listed.ok ? { state: "answered", reason: null } : endpointFailure(listed.error);
        } catch {
          outcome = { state: "not_answered", reason: "unexpected" };
        }
        seen.set(service, { ...outcome, at: new Date(now()).toISOString() });
      }
      return { seen };
    });
    // Stopped by the fence, by shutdown or by lost authority: nothing it found is kept.
    if (found === null) return { refused: "disconnected" };
    if (options.shutdown?.aborted) return { refused: "shutting_down" };
    if ("refused" in found || !authorized()) return { refused: "not_authorized" };
    for (const [service, seen] of found.seen) last.set(service, seen);
    return views(policy);
  }

  return {
    views,
    /** Whether a check is in flight. */
    checking: () => running !== null,
    /**
     * Runs a check, or joins the one in flight; its answer either way.
     * `authorized` is the caller's live owner check: the check sends a
     * request only while some caller it answers passes its own.
     */
    check(
      policy: Pick<GooglePolicy, "enabled" | "services" | "account">,
      authorized: () => boolean,
    ): Promise<GoogleEndpointRead[] | GoogleEndpointCheckRefusal> {
      if (running) {
        running.callers.push(authorized);
        return running.answer;
      }
      const callers = [authorized];
      const answer = run(policy, () => callers.some((caller) => caller())).finally(() => {
        running = null;
      });
      running = { answer, callers };
      return answer;
    },
  };
}
export type GoogleEndpointCheck = ReturnType<typeof createGoogleEndpointCheck>;

/* ── The read ───────────────────────────────────────────────────────────── */

interface GoogleSettingsReadOptions {
  brainPath: string;
  credential: Pick<GoogleCredential, "status">;
  endpoints: Pick<GoogleEndpointCheck, "views" | "checking">;
  /** The live voice providers this host offers. */
  voiceProviders: () => readonly string[];
}

/** The policy in force, as the host's tools and the voice check read it. */
export const googlePolicyInForce = (brainPath: string): GooglePolicy =>
  governancePolicyReaderFor(brainPath).load().policy.google;

/** What the section draws. Never a request to Google. */
export async function readGoogleSettings(
  options: GoogleSettingsReadOptions,
): Promise<GoogleSettingsRead> {
  const policy = googlePolicyInForce(options.brainPath);
  const status = await options.credential.status(googlePolicyAccount(policy) ?? undefined);
  return {
    account: googleSettingsAccount(status, policy),
    endpoints: options.endpoints.views(policy),
    checking: options.endpoints.checking(),
    policy: readGoogleSettingsPolicy(options.brainPath),
    voice: {
      account: googlePolicyAccount(policy),
      providers: options
        .voiceProviders()
        .filter((id) => (GOOGLE_TRAINING_VOICE_PROVIDERS as readonly string[]).includes(id)),
    },
  };
}

/* ── Policy edits ───────────────────────────────────────────────────────── */

/**
 * The complete proposed policy with one Settings edit to its `google` block
 * (`editPolicyBlock`): the edit's key takes its complete new value, and every
 * other key and byte stays. An empty `operations` map removes the key.
 */
export function editGooglePolicy(current: string | null, edit: GooglePolicyEdit): string {
  try {
    return editPolicyBlock(current, "google", (after) => {
      if ("modes" in edit) after.modes = { ...edit.modes };
      else if ("operations" in edit) {
        const overrides = Object.fromEntries(
          GOOGLE_OPERATIONS.flatMap((id) => {
            const mode = edit.operations[id];
            return mode ? [[id, mode]] : [];
          }),
        );
        if (Object.keys(overrides).length) after.operations = overrides;
        else delete after.operations;
      } else {
        const gmail = (
          after.gmail && typeof after.gmail === "object" && !Array.isArray(after.gmail)
            ? after.gmail
            : {}
        ) as Record<string, PolicyPlain>;
        if ("send_to" in edit) gmail.send_to = [...edit.send_to];
        else gmail.hidden_labels = [...edit.hidden_labels];
        after.gmail = gmail;
      }
      return after;
    });
  } catch (error) {
    if (error instanceof PolicyBlockError)
      throw new GoogleSettingsError(error.status, error.code, error.message);
    throw error;
  }
}

const MODE_WORDS = { deny: "Deny", ask: "Ask", allow: "Allow" } as const;
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The one-line rationale the review shows: fixed words, modes and counts only, never an address or a label. */
function googleEditRationale(edit: GooglePolicyEdit): string {
  if ("modes" in edit)
    return `Settings: set Google reads to ${MODE_WORDS[edit.modes.read]}, reversible changes to ${MODE_WORDS[edit.modes.reversible]} and irreversible changes to ${MODE_WORDS[edit.modes.irreversible]}.`;
  if ("operations" in edit)
    return `Settings: set Google's per-operation modes (${count(Object.keys(edit.operations).length, "override", "overrides")}).`;
  if ("send_to" in edit)
    return `Settings: set who Gmail may send to (${count(edit.send_to.length, "entry", "entries")}).`;
  return `Settings: set the Gmail labels no tool may see (${count(edit.hidden_labels.length, "label", "labels")}).`;
}

interface GooglePolicyEditsOptions {
  root: string;
  proposals: PolicyProposals;
  journal: OwnerPolicyJournal;
  /** The live Google-owner check; an edit loses its approval the moment it fails. */
  authorized(principalId: string): boolean;
  /** How long an unanswered review stays open before it is declined. */
  timeoutMs?: number;
}

export function createGooglePolicyEdits(options: GooglePolicyEditsOptions) {
  const reviews = createOwnerPolicyReviews({
    ...options,
    turnPrefix: "settings-google",
    requestPrefix: "google",
    fail: (status, code, message) =>
      new GoogleSettingsError(
        status,
        code,
        code === "stale"
          ? "The policy changed since Settings read it. Reload Settings; nothing was proposed."
          : message,
      ),
  });
  return {
    /** Propose one edit against the policy version the owner saw; resolves once its review is pending. */
    async propose(
      principalId: string,
      edit: GooglePolicyEdit,
      baseHash: string | null,
    ): Promise<GooglePolicyProposalRead> {
      return reviews.propose(
        principalId,
        (current) => editGooglePolicy(current, edit),
        baseHash,
        googleEditRationale(edit),
        "The proposed policy did not validate, so nothing was proposed",
      );
    },
    /** The owner's one answer to a review they proposed; a repeated or late answer reads the recorded outcome. */
    decide: reviews.decide,
    /** Decline every open review: shutdown or test teardown. */
    close: reviews.close,
  };
}
export type GooglePolicyEdits = ReturnType<typeof createGooglePolicyEdits>;
