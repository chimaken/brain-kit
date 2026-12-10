/**
 * Settings › Google (#4218): what the owner-only internal routes answer.
 * Live Google owners only; agents never receive any of it and none of it
 * enters a model's conversation. No field carries a token, a secret or mail.
 *
 * - `GET /api/google/status` reads the section: the connected account as the
 *   host's credential check reports it (never a request to Google), the
 *   scopes its grant holds against what the policy needs, the Workspace MCP
 *   endpoints the policy turns on with each one's last check, the policy
 *   block the controls edit, and the voice providers this host offers.
 * - `POST /api/google/endpoints/check` lists each endpoint's tool catalog
 *   once (`tools/list`), never a mail read and never a tool call.
 * - `POST /api/google/policy` proposes one control's change as a complete
 *   `governance.md` for the existing policy-change review.
 * - The disconnect (#5124) and the training confirmations (#5127) keep their
 *   own routes; their answers are typed here for the client.
 *
 * Times are ISO 8601 strings, except a training confirmation's
 * `confirmedAt`, which is epoch milliseconds as #5127 answers it.
 */
import type { PolicyChangeReview } from "./tool-contracts/policy.js";

/** A definite revocation's restriction (#5124): its cause, when it was kept, and whether it outlives a restart. */
export interface GoogleRevocationRead {
  cause: "refresh_refused" | "record_unreadable";
  at: string | null;
  kept: boolean;
}

/** One OAuth scope the grant holds or the policy needs. */
export interface GoogleScopeRead {
  scope: string;
  granted: boolean;
  /** The policy needs it: reading needs the read and identity scopes, a policy that lets Brain change mail the write scope. */
  needed: boolean;
}

/** The connected account, as the host's credential check reports it. */
export interface GoogleSettingsAccountRead {
  state: "available" | "unavailable";
  /** Why it is unavailable, as the host's reason code; null when available. */
  reason: string | null;
  /** What to do about it, naming the setting, never a secret; null when available. */
  detail: string | null;
  /** The connected address, or null when no token names one. */
  email: string | null;
  connectedAt: string | null;
  /** Every scope granted or needed; null when the token could not be opened. */
  scopes: GoogleScopeRead[] | null;
  /** Whether the grant holds Gmail's write scope (#5518); null when unknown. */
  write: boolean | null;
  /** Whether the policy lets Brain change mail at all. */
  policyWrites: boolean;
  revocation: GoogleRevocationRead | null;
  /** The owner's disconnect kept in the Google home (#5571), or null. */
  disconnect: {
    phase: "started" | "ended" | null;
    cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
    at: string | null;
  } | null;
}

/**
 * An endpoint's last check: `answered` (its catalog was listed),
 * `not_answered` (no usable answer: a connection failure, a timeout, a server
 * error or an answer that is not a catalog), `refused` (the endpoint or the
 * credential refused the request), or `unchecked` since the host started.
 */
export type GoogleEndpointState = "unchecked" | "answered" | "not_answered" | "refused";

/** One Workspace MCP endpoint the policy turns on. */
export interface GoogleEndpointRead {
  service: "gmail" | "calendar";
  url: string;
  state: GoogleEndpointState;
  /** The host's reason code for `not_answered` or `refused`, never Google's text; null otherwise. */
  reason: string | null;
  checkedAt: string | null;
}

/** `POST /api/google/endpoints/check`: every endpoint the policy turns on, as this check found it. */
export interface GoogleEndpointCheckRead {
  endpoints: GoogleEndpointRead[];
}

export type GooglePolicyModeRead = "deny" | "ask" | "allow";

/** The `google` policy block as Settings shows and edits it, with defaults filled in. */
export interface GoogleSettingsPolicyRead {
  path: "context/policies/governance.md";
  /** SHA-256 of the policy bytes read, or null when no file exists. A proposal names it as its base. */
  hash: string | null;
  valid: boolean;
  enabled: boolean;
  /** The policy's connected account, or null when it names none. */
  account: string | null;
  services: string[];
  modes: {
    read: "deny" | "allow";
    reversible: "deny" | "ask" | "allow";
    irreversible: "deny" | "ask";
  };
  /** Every catalog operation, in catalog order, with its base class and its override. */
  operations: Array<{
    id: string;
    base: "read" | "reversible" | "irreversible";
    override: GooglePolicyModeRead | null;
  }>;
  sendTo: string[];
  hiddenLabels: string[];
}

/** `GET /api/google/status`. */
export interface GoogleSettingsRead {
  account: GoogleSettingsAccountRead;
  endpoints: GoogleEndpointRead[];
  /** An endpoint check is running; a check asked for now joins it. */
  checking: boolean;
  policy: GoogleSettingsPolicyRead;
  /**
   * The voice confirmation's binding (#5127): the account of the policy in
   * force, as the voice check reads it (null when it names none), and the
   * voice providers this host offers that a confirmation can name.
   */
  voice: { account: string | null; providers: string[] };
}

/** One Settings policy proposal, opened for the owner's review. */
export interface GooglePolicyProposalRead {
  turn_id: string;
  request_id: string;
  review: PolicyChangeReview;
}

/** `GET /api/google/disconnect` (#5124). */
export interface GoogleDisconnectPreviewRead {
  credential: {
    state: "available" | "unavailable";
    reason: string | null;
    account: string | null;
    revocation: GoogleRevocationRead | null;
  };
  chats: Array<{ sessionId: string; title: string | null; markedAt: string }>;
  unfinished: Array<{ sessionId: string; operationId: string; cleanup: string }>;
  purges: string[];
  unreachable: string[];
}

/** `POST /api/google/disconnect` (#5124). */
export interface GoogleDisconnectResultRead {
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
    manualStep: string | null;
  };
  token: "removed" | "absent" | "failed";
  intent: "kept" | "failed";
  home: { removed: string[]; failed: Array<{ name: string; code: string }> };
  stores: Array<{ store: string; outcome: "purged" | "failed" }>;
  chats: {
    deleted: string[];
    kept: Array<{ sessionId: string; holdsGoogleData: true }>;
    failed: Array<{ sessionId: string; reason: string }>;
  };
  unreachable: string[];
}
