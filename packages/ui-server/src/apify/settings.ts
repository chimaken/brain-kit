/**
 * The owner's Apify settings (#3163): what Settings › Accounts › Apify reads,
 * and how its controls change the policy.
 *
 * Reading combines the provider state (#3159), the effective `apify` policy
 * block and this brain's ledger totals (#3161). Nothing here contacts Apify
 * unless the owner asks for a refresh, and no field carries a token.
 *
 * Editing adds no policy writer. A control names one change; this module
 * turns it into the complete proposed `governance.md` and hands it to the
 * existing policy proposals (`createPolicyProposals`), the only privileged
 * policy writer. The owner then approves or declines that exact review, and
 * only an approval writes it, inside a `user` journal window like any other
 * user-history operation. The control itself never writes. Only the owner who
 * proposed a change can decide it; agents never reach these routes.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  checkGovernancePolicy,
  GOVERNANCE_POLICY_PATH,
} from "@schlessera/brain-common/internal/governance-policy";
import {
  liability,
  type ApifyLedger,
  type ApifyRuns,
  type ApifyStatus,
  type ApifyCoverageScope,
} from "@schlessera/brain-apify/internal";
import type {
  ApifyGrantRead,
  ApifyPolicyChange,
  ApifyPolicyMode,
  ApifyPolicyProposalRead,
  ApifyPolicyRead,
  ApifySettingsRead,
  ApifySpendRead,
  ApifySpendScopeRead,
  ApifyUnresolvedRunRead,
} from "@schlessera/brain-ui-sdk/protocol";
import type { PolicyProposals } from "../brain/policy-proposal.js";
import { editPolicyBlock, PolicyBlockError, type PolicyPlain } from "../brain/policy-block.js";
import {
  createOwnerPolicyReviews,
  type OwnerPolicyJournal,
} from "../brain/owner-policy-reviews.js";

/** A refusal with an HTTP status and a fixed message; it never carries policy text or a secret. */
export class ApifySettingsError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApifySettingsError";
  }
}

const MODES = new Set<ApifyPolicyMode>(["deny", "ask", "allow"]);
const ID = /^[A-Za-z0-9]{1,64}$/u;
const BUILD = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$/u;
const PROFILE = /^[a-z0-9][a-z0-9._@-]{0,127}$/u;

/** One control's change, or null when the body is not exactly one known change. */
export function parseApifyPolicyChange(raw: unknown): ApifyPolicyChange | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length !== 1) return null;
  const [key, value] = entries[0]!;
  if (key === "enabled") return typeof value === "boolean" ? { enabled: value } : null;
  if (key === "discovery" || key === "actors")
    return typeof value === "string" && MODES.has(value as ApifyPolicyMode)
      ? ({ [key]: value as ApifyPolicyMode } as ApifyPolicyChange)
      : null;
  if (key !== "remove_grant" || !value || typeof value !== "object" || Array.isArray(value))
    return null;
  const grant = value as Record<string, unknown>;
  if (
    Object.keys(grant).sort().join(",") !== "account_id,actor_id,build_number,expires_at,profile_id"
  )
    return null;
  if (
    typeof grant.account_id !== "string" ||
    !ID.test(grant.account_id) ||
    typeof grant.actor_id !== "string" ||
    !ID.test(grant.actor_id) ||
    typeof grant.build_number !== "string" ||
    !BUILD.test(grant.build_number) ||
    typeof grant.profile_id !== "string" ||
    !PROFILE.test(grant.profile_id) ||
    typeof grant.expires_at !== "string" ||
    !Number.isFinite(Date.parse(grant.expires_at))
  )
    return null;
  return {
    remove_grant: {
      account_id: grant.account_id,
      actor_id: grant.actor_id,
      build_number: grant.build_number,
      profile_id: grant.profile_id,
      expires_at: new Date(Date.parse(grant.expires_at)).toISOString(),
    },
  };
}

const MODE_LABEL: Record<ApifyPolicyMode, string> = { deny: "Deny", ask: "Ask", allow: "Allow" };
/** The one-line rationale the review shows. Fixed words plus validated identifiers only. */
function apifyChangeRationale(change: ApifyPolicyChange): string {
  if ("enabled" in change)
    return change.enabled
      ? "Settings: turn Apify on. This approves no search and no run."
      : "Settings: turn Apify off.";
  if ("discovery" in change)
    return `Settings: set Apify catalog search to ${MODE_LABEL[change.discovery]}.`;
  if ("actors" in change)
    return `Settings: set running Apify Actors to ${MODE_LABEL[change.actors]}.`;
  const grant = change.remove_grant;
  return `Settings: revoke the Apify grant for Actor ${grant.actor_id} build ${grant.build_number}. Future runs ask again.`;
}

/**
 * The complete proposed policy with one change to its `apify` block. Every
 * other byte stays as it was: only the top-level `apify:` lines are replaced
 * (or added before the closing delimiter). The result is parsed back and must
 * equal the current data with exactly this change, or nothing is proposed
 * (`editPolicyBlock`).
 */
export function editApifyPolicy(current: string | null, change: ApifyPolicyChange): string {
  try {
    return editPolicyBlock(current, "apify", (after) => {
      if ("enabled" in change) after.enabled = change.enabled;
      else if ("discovery" in change) after.discovery = change.discovery;
      else if ("actors" in change) after.actors = change.actors;
      else {
        const grants = Array.isArray(after.actor_grants)
          ? (after.actor_grants as Array<Record<string, PolicyPlain>>)
          : [];
        const target = change.remove_grant;
        const keep = grants.filter(
          (grant) =>
            !(
              grant.account_id === target.account_id &&
              grant.actor_id === target.actor_id &&
              grant.build_number === target.build_number &&
              grant.profile_id === target.profile_id &&
              typeof grant.expires_at === "string" &&
              Date.parse(grant.expires_at) === Date.parse(target.expires_at)
            ),
        );
        if (keep.length === grants.length)
          throw new ApifySettingsError(
            409,
            "stale",
            "That grant is no longer in the policy. Reload Settings; nothing was proposed.",
          );
        after.actor_grants = keep;
      }
      return after;
    });
  } catch (error) {
    if (error instanceof PolicyBlockError)
      throw new ApifySettingsError(error.status, error.code, error.message);
    throw error;
  }
}

/** The effective policy facts Settings shows, with each grant's current applicability. */
export function readApifyPolicy(
  brainPath: string,
  status: Pick<ApifyStatus, "account" | "pending_account">,
  now = Date.now(),
): ApifyPolicyRead {
  const checked = checkGovernancePolicy(brainPath);
  const apify = checked.effective.apify,
    budgets = checked.effective.budgets;
  // The token's account: a changed account is the one the token belongs to now.
  const current = status.pending_account?.id ?? status.account?.id ?? null;
  const grants: ApifyGrantRead[] = apify.actor_grants.map((grant) => ({
    account_id: grant.account_id,
    actor_id: grant.actor_id,
    build_number: grant.build_number,
    profile_id: grant.profile_id,
    origins: [...grant.origins],
    expires_at: grant.expires_at,
    max_run_usd: grant.max_run_usd,
    status:
      Date.parse(grant.expires_at) <= now
        ? "expired"
        : current !== null && grant.account_id !== current
          ? "other_account"
          : "active",
  }));
  return {
    path: GOVERNANCE_POLICY_PATH,
    hash: checked.content_hash,
    valid: checked.ok,
    enabled: checked.ok && apify.enabled === true,
    discovery: apify.discovery,
    actors: apify.actors,
    grants,
    limits: apify.limits ? { ...apify.limits } : null,
    budgets: {
      turn_usd: budgets.turn.block_usd,
      session_usd: budgets.session.block_usd,
      day_usd: budgets.day.block_usd,
    },
  };
}

const usd = (micro: number) => micro / 1_000_000;
const scopeRead = (scope: ApifyCoverageScope): ApifySpendScopeRead => ({ ...scope });

export interface ApifySpendSource {
  ledgerPath: string;
  ledger: () => ApifyLedger;
  runs: Pick<ApifyRuns, "coverage">;
  brain_id: string;
  now?: () => number;
}

/** This brain's Apify spend from its ledger. A missing ledger is `absent`; a failed read is `unavailable`, never zero. */
export function readApifySpend(
  source: ApifySpendSource,
  account_id: string | null,
  scope?: { session_id: string; turn_id: string },
): ApifySpendRead {
  const observed_at = new Date((source.now ?? Date.now)()).toISOString();
  if (!existsSync(source.ledgerPath))
    return {
      ledger: "absent",
      observed_at,
      coverage: null,
      day: null,
      brain_day: null,
      ...(scope ? { turn: null } : {}),
      unresolved: [],
    };
  try {
    const coverage = source.runs.coverage({
      account_id: account_id ?? "",
      session_id: scope?.session_id ?? "",
      turn_id: scope?.turn_id ?? "",
    });
    const by = (name: ApifyCoverageScope["scope"]) =>
      coverage.scopes.find((entry) => entry.scope === name) ?? null;
    const rows = source
      .ledger()
      .unsettled(source.brain_id)
      .filter(
        (row) => !scope || (row.turn_id === scope.turn_id && row.session_id === scope.session_id),
      );
    const unresolved: ApifyUnresolvedRunRead[] = rows.slice(0, 50).map((row) => ({
      key: createHash("sha256").update(row.handle).digest("hex").slice(0, 16),
      actor_id: row.actor_id,
      build_number: row.build_number,
      state: row.state,
      abort: row.abort_state,
      cost_basis: row.cost_basis,
      reserved_usd: usd(row.reserved_micro),
      charged_usd: row.charged_micro === null ? null : usd(row.charged_micro),
      liability_usd: usd(liability(row)),
      remote_outcome_unknown: row.state === "unknown",
      session_id: row.session_id,
      turn_id: row.turn_id,
      started_at: new Date(row.dispatched_at ?? row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    }));
    const day = account_id ? by("day") : null,
      brainDay = by("brain_day");
    return {
      ledger: "read",
      observed_at,
      coverage: coverage.coverage,
      day: day && scopeRead(day),
      brain_day: brainDay && scopeRead(brainDay),
      ...(scope ? { turn: by("turn") && scopeRead(by("turn")!) } : {}),
      unresolved,
    };
  } catch {
    return {
      ledger: "unavailable",
      observed_at,
      coverage: null,
      day: null,
      brain_day: null,
      ...(scope ? { turn: null } : {}),
      unresolved: [],
    };
  }
}

export function apifySettingsRead(
  status: ApifyStatus,
  policy: ApifyPolicyRead,
  spend: ApifySpendRead,
): ApifySettingsRead {
  return {
    state: status.state,
    reason: status.reason,
    account: status.account,
    pending_account: status.pending_account,
    checked_at: status.checked_at,
    policy,
    spend,
  };
}

/** The `user` journal window a settings edit is written in, as for any user-history operation. */
export type ApifySettingsJournal = OwnerPolicyJournal;

interface ApifyPolicyEditsOptions {
  root: string;
  proposals: PolicyProposals;
  journal: ApifySettingsJournal;
  /** The live human-owner check; an edit loses its approval the moment it fails. */
  authorized(principalId: string): boolean;
  /** How long an unanswered review stays open before it is declined. */
  timeoutMs?: number;
}

export function createApifyPolicyEdits(options: ApifyPolicyEditsOptions) {
  const reviews = createOwnerPolicyReviews({
    ...options,
    turnPrefix: "settings-apify",
    requestPrefix: "apify",
    fail: (status, code, message) =>
      new ApifySettingsError(
        status,
        code,
        code === "stale"
          ? "The policy changed since Settings read it. Reload Settings; nothing was proposed."
          : message,
      ),
  });
  return {
    /** Propose one change against the policy version the owner saw; resolves once its review is pending. */
    async propose(
      principalId: string,
      change: ApifyPolicyChange,
      baseHash: string | null,
    ): Promise<ApifyPolicyProposalRead> {
      return reviews.propose(
        principalId,
        (current) => editApifyPolicy(current, change),
        baseHash,
        apifyChangeRationale(change),
        "The proposed policy did not validate, so nothing was proposed",
      );
    },
    /**
     * The owner's one answer to a review they proposed. A repeated or late
     * answer reads the recorded outcome; it never writes again.
     */
    decide: reviews.decide,
    /** Decline every open review: shutdown or test teardown. */
    close: reviews.close,
  };
}
export type ApifyPolicyEdits = ReturnType<typeof createApifyPolicyEdits>;
