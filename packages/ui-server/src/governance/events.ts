import { GOOGLE_OPERATIONS } from "@schlessera/brain-common/internal/google-operations";
import { safetyAdmissionSchema } from "@schlessera/brain-ui-sdk/internal/safety";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appendSafetyEvent, bindSafetyCollection } from "./safety-store.js";
import { OccurrenceSchema } from "./occurrence.js";
import { assertLive } from "../ws/chat-lifecycle.js";

import { redactCredentials } from "../activity/runtime-status.js";

/**
 * Governance events (#1651): one machine-readable record for every sandbox or
 * governance intervention in a turn, kept in `brain-ui.db` with the session's
 * catalog row instead of with the 7-day Activity span detail
 * (docs/decisions/governed-writable-workers.md, "Roadblocks and governance
 * events"). Records are quiet: nothing here renders to the user. They are
 * read through `GET /api/governance/events` (docs/http-api.md).
 *
 * Every kind has exactly one current payload schema and version. A payload
 * change that is not purely additive bumps that kind's `version`; stored rows
 * keep the version they were written with, and readers get them as stored.
 */

const path = z.string().min(1).max(4096);
const text = z.string().max(2000);
const googleOperation = z.enum(GOOGLE_OPERATIONS);
const googleCallId = z.string().min(1).max(128);
const googleAdmission = z.enum(["policy", "remembered_approval", "session_allowance"]).nullable();
const googleDecision = z.enum(["allowed", "approved", "declined", "refused"]);
const count = z.number().int().nonnegative();
const amount = z.number().finite().nonnegative();
/** Tool input as recorded: emitters cap it and say so, never a silent cut. */
const toolInput = {
  tool: z.string().min(1).max(200),
  input: z.string().max(8192),
  inputTruncated: z.boolean(),
};
/** The policy rule that decided, by its position in the policy file. */
const policyRule = (list: readonly [string, ...string[]]) =>
  z.strictObject({
    list: z.enum(list),
    index: count,
    pattern: z.string().min(1).max(1000),
    reason: text.optional(),
  });
/** The hash of the policy that governed the turn; null under built-in defaults. */
const policyHash = z.string().min(1).max(128).nullable();
/** Where a limit came from: the brain's policy file or a built-in default. */
const limitSource = z.enum(["policy", "default"]);
const budget = {
  scope: z.enum(["turn", "session", "day"]),
  unit: z.enum(["usd", "tokens"]),
  limit: amount,
  observed: amount,
  source: limitSource,
};
const ROADBLOCK_CATEGORIES = [
  "tool_error",
  "shell_nonzero",
  "fs_denied",
  "permission_denied",
  "policy_block",
  "budget",
  "scope_cap",
  "network_refused",
  "retry",
] as const;
const roadblockCall = z.strictObject({
  toolCallId: z.string().min(1).max(200).nullable(),
  signature: z.string().min(1).max(1000),
});

function kind<T extends z.ZodType>(version: number, payload: T) {
  return { version, payload };
}

/**
 * The closed set of kinds and their payloads. Field meanings are specified in
 * docs/http-api.md ("Governance events"); keep the two in step.
 */
export const GOVERNANCE_EVENT_SCHEMAS = {
  /** Durable withdrawal of a pending card, before its operation can retry. */
  safety_admission_expired: kind(
    1,
    z.strictObject({
      toolUseId: z.string().min(1).max(200),
      evidenceRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
      trustRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
      authorityEpoch: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
      reason: z.enum([
        "safety_changed",
        "turn_ended",
        "grant_storage_failed",
        "operation_cancelled",
      ]),
    }),
  ),
  /** Completed or refused connection, using the proxy's actual visibility. */
  egress_connection: kind(
    1,
    z.strictObject({
      connectionId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535),
      method: z.string().min(1).max(20),
      path: z.string().max(16384).optional(),
      bytes: count,
      accounting: z.enum(["http_wire_bound", "opaque_bytes"]),
      durationMs: amount,
      inputTokens: count.optional(),
      cacheReadTokens: count.optional(),
      cacheCreationTokens: count.optional(),
      admitMs: amount.optional(),
      bodyMs: amount.optional(),
      credentialMs: amount.optional(),
      dispatchMs: amount.optional(),
      headersMs: amount.optional(),
      firstChunkMs: amount.optional(),
      loopLagMaxMs: amount.optional(),
      outcome: z.enum(["completed", "denied", "failed", "cancelled"]),
      inference: z.literal(true).optional(),
      provider: z.literal(true).optional(),
      managedReference: z.literal(true).optional(),
      trustedSource: z.literal(true).optional(),
      recipientApproved: z.literal(true).optional(),
      approvalScope: z.enum(["once", "origin", "session", "legacy"]).optional(),
      dispatched: z.boolean().optional(),
      failureReason: z
        .enum(["budget", "safety_changed", "policy_denied", "unavailable", "cancelled"])
        .optional(),
      standingRecipient: z.literal(true).optional(),
      recipientAdmission: safetyAdmissionSchema.options[1]
        .omit({ trusted: true })
        .extend({ instance: safetyAdmissionSchema.options[1].shape.trustRevision.optional() })
        .optional(),
      reason: z.string().max(200).optional(),
    }),
  ),
  /** Host-owned standing network grant for a tainted chat session (#3595). */
  network_grant: kind(
    1,
    z.strictObject({
      grantId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      scope: z.enum(["origin", "session"]),
      origin: z.string().min(1).max(512).optional(),
      transport: z.enum(["http", "connect"]).optional(),
      scheme: z.enum(["http", "https", "connect"]).optional(),
      host: z.string().min(1).max(255).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      grantedClasses: z.array(z.string().min(1).max(64)).max(32),
      historyGeneration: z.string().regex(/^(0|[1-9][0-9]{0,19})(:d(0|[1-9][0-9]{0,19}))?$/),
      toolUseId: z.string().min(1).max(200),
      principalId: z.string().min(1).max(200),
    }),
  ),
  /** Explicit revocation of a session's network grant (#3595). Affects later connections only. */
  network_grant_revoked: kind(
    1,
    z.strictObject({
      grantId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      principalId: z.string().min(1).max(200),
    }),
  ),
  steering_change: kind(
    1,
    z.strictObject({
      path,
      sequence: count,
      tainted: z.literal(true).optional(),
      beforeHash: policyHash,
      afterHash: policyHash,
      taintSourceEventId: z.number().int().positive().nullable(),
      overlappingTurnIds: z.array(z.string().min(1).max(200)).max(1000),
    }),
  ),
  policy_change: kind(
    1,
    z.strictObject({
      requestId: z.string().min(1).max(200),
      baseHash: policyHash,
      proposedHash: policyHash,
      sections: z.array(z.string().max(200)).max(100),
      outcome: z.literal("updated"),
    }),
  ),
  /** Persistent scratch still over its cap after preserving retained links (#1656). */
  scratch_overage: kind(
    1,
    z.strictObject({
      bytes: count,
      pinnedFiles: count,
      pinnedBytes: count,
      overageBytes: count,
    }),
  ),
  /** A linked turn-temp file copied into persistent scratch (#1655). */
  promotion: kind(
    1,
    z.strictObject({
      source: path,
      destination: path,
      bytes: count,
      originalLink: text,
      rewrittenLink: text,
    }),
  ),
  /** A linked turn-temp file that was not copied; the link is unchanged (#1655). */
  promotion_refused: kind(
    1,
    z.strictObject({
      source: path,
      originalLink: text,
      reason: z.enum([
        "file_too_large",
        "turn_too_large",
        "not_regular_file",
        "symlink",
        "multiple_links",
        "missing",
        "io_error",
        "scratch_unavailable",
      ]),
      bytes: count.nullable(),
      limitBytes: count.nullable(),
    }),
  ),
  /** The agent purged turn temp with the `turn_temp` tool (#1703). */
  turn_temp_purge: kind(
    1,
    z.strictObject({
      truncated: z.boolean(),
      all: z.boolean(),
      force: z.boolean(),
      paths: z.array(path).max(50),
      removedEntries: count,
      freedBytes: count,
      skippedLinked: z.array(path).max(50),
      skippedOther: count,
      usedBytes: count,
      limitBytes: count,
    }),
  ),
  /** A command refused by the policy's `commands.deny` (#1661). */
  policy_block: kind(
    1,
    z.strictObject({
      ...toolInput,
      rule: policyRule(["commands.deny"]),
      policyHash,
    }),
  ),
  /**
   * A command that matched `commands.confirm`, with the user's answer (#1661).
   * Version 2 adds the `host_stopped` decision (#4565); version 1 rows never
   * carry it.
   */
  policy_confirm: kind(
    2,
    z.strictObject({
      ...toolInput,
      rule: policyRule(["commands.confirm"]),
      decision: z.enum(["approved", "declined", "timed_out", "cancelled", "host_stopped"]),
      policyHash,
    }),
  ),
  /** A write refused because the path is protected or the profile is read-only. */
  read_only_refusal: kind(
    1,
    z.strictObject({
      path,
      protection: z.enum([
        "tier_a",
        "tier_b",
        "policy_protect",
        "strict_profile",
        "restricted_profile",
      ]),
      code: z.enum(["EROFS", "EACCES", "EBUSY"]).nullable(),
      tool: z.string().min(1).max(200).nullable(),
      alternative: text.nullable(),
    }),
  ),
  /** A host bridge tool refused a path the turn's provider folder masks hide (#2690). */
  provider_mask_refusal: kind(
    1,
    z.strictObject({
      tool: z.string().min(1).max(200),
      path,
      rule: policyRule(["providers"]),
      policyHash,
    }),
  ),
  /** A protected file that appeared during a turn, moved into the journal quarantine. */
  quarantine: kind(
    1,
    z.strictObject({
      path,
      tier: z.enum(["A", "B"]),
      entry: z.enum(["file", "directory", "symlink", "other"]),
      bytes: count.nullable(),
      trigger: z.enum(["turn_end", "boot_recovery"]),
      objectId: z.string().min(1).max(200),
    }),
  ),
  /** One reconciliation pass over turns that left protected names behind. */
  quarantine_reconciliation: kind(
    1,
    z.strictObject({
      trigger: z.enum(["boot_recovery", "launch"]),
      reconciledTurnIds: z.array(z.string().min(1).max(200)).max(1000),
      quarantined: count,
      masked: z.array(path).max(1000),
    }),
  ),
  /** A budget's warn limit crossed; recorded once per crossing (#1669). */
  budget_warning: kind(1, z.strictObject(budget)),
  /** The approved single-band resumed-state warning, quiet and once per allowance/session. */
  state_room_warning: kind(
    1,
    z.strictObject({
      usedBytes: count,
      allowanceBytes: z.number().int().positive(),
      observedAt: count,
    }),
  ),
  /** A budget's block limit reached: refused, aborted or stopped by the backstop (#1669). */
  budget_block: kind(
    1,
    z.strictObject({
      ...budget,
      stage: z.enum(["admission", "mid_turn", "sdk_backstop"]),
    }),
  ),
  /** A per-turn scope cap or the free-space floor reached, and how it ended (#1670). */
  scope_cap: kind(
    1,
    z.strictObject({
      result: z.literal("index_capacity").optional(),
      measurement: z.literal("unknown").optional(),
      cap: z.enum(["files_changed", "minutes", "tool_calls", "free_space_floor", "turn_bytes"]),
      limit: amount,
      observed: amount,
      overshoot: amount,
      frozen: z.boolean(),
      outcome: z.enum(["paused", "continued", "stopped", "voice_stopped", "turn_ended"]),
      source: limitSource,
    }),
  ),
  /** A connection the egress proxy refused. */
  egress_denial: kind(
    1,
    z.strictObject({
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535),
      method: z.string().min(1).max(20).nullable(),
      reason: z.enum(["denied_host", "not_allowlisted", "byte_cap", "taint_allowlist"]),
      bytes: count.nullable(),
    }),
  ),
  /** A turn that asked for `governed` and ran under `strict`, and why. */
  strict_fallback: kind(
    1,
    z.strictObject({
      path,
      reason: z.enum(["symlink", "hardlink", "mount_point"]),
    }),
  ),
  /** Paths a revert skipped because they changed after the reverted turn. */
  revert_conflict: kind(
    1,
    z.strictObject({
      conflicts: z
        .array(
          z.strictObject({
            path,
            state: z.enum(["changed", "deleted", "created", "type_changed"]),
          }),
        )
        .min(1)
        .max(10_000),
      restored: count,
    }),
  ),
  /** An action outside the brain in the user's name, allowed or not (#1664). */
  outward_action: kind(
    1,
    z
      .strictObject({
        ...toolInput,
        // `compute_run` (additive, #3108): a hosted external compute job start, its target the instance.
        action: z.enum([
          "git_push",
          "gh_write",
          "mcp_tool",
          "http_write",
          "outward_host_connect",
          "compute_run",
          "google_write",
        ]),
        target: text.nullable(),
        historyRewrite: z.boolean(),
        tainted: z.boolean(),
        decision: z.enum(["policy_allowed", "approved", "declined", "refused"]),
        rule: policyRule(["outward.allow"]).nullable(),
        google: z
          .strictObject({
            callId: googleCallId,
            operation: googleOperation,
            effect: z.literal("irreversible"),
          })
          .optional(),
      })
      .superRefine((value, ctx) => {
        if (
          value.action === "google_write" &&
          (!value.google ||
            value.decision === "policy_allowed" ||
            value.historyRewrite ||
            value.inputTruncated ||
            value.rule !== null)
        ) {
          ctx.addIssue({
            code: "custom",
            message: "Google outward decisions require irreversible metadata and per-use admission",
          });
        }
      }),
  ),
  /** Admission receipt only; snapshots live in session-owned Google storage. */
  google_reversible_action: kind(
    1,
    z
      .strictObject({
        callId: googleCallId,
        tool: z.string().min(1).max(200),
        operation: googleOperation,
        effect: z.literal("reversible"),
        target: text.nullable(),
        tainted: z.boolean(),
        decision: googleDecision,
        admission: googleAdmission,
        inverseId: googleCallId.nullable(),
      })
      .superRefine((value, ctx) => {
        const admitted = value.decision === "allowed" || value.decision === "approved";
        if (admitted !== (value.inverseId !== null))
          ctx.addIssue({
            code: "custom",
            path: ["inverseId"],
            message: "admitted reversible calls require an inverse; refusals have none",
          });
        if ((value.decision === "allowed") !== (value.admission !== null))
          ctx.addIssue({
            code: "custom",
            path: ["admission"],
            message: "only card-less allowed decisions require standing admission",
          });
      }),
  ),
  /** Every independently observed untrusted-input occurrence. */
  taint: kind(
    1,
    z.strictObject({
      source: z.enum([
        "web_fetch",
        "web_search",
        "staged_share",
        "chat_attachment",
        "workspace_read",
        "mcp_document",
        "user_marked",
        "egress_connection",
        "fetching_command",
        "unclassified_command",
        // Additive (#3108): a collected external compute job's output, text from a remote machine.
        "compute_output",
        "apify_result",
        // Additive (#3797): issue and pull request text a host GitHub tool returned.
        "github_result",
        // Additive (#4207): mail text a host Gmail tool returned in its content view.
        "google_result",
        "legacy_unknown",
      ]),
      tool: z.string().min(1).max(200).nullable(),
      detail: text.nullable(),
      occurrence: OccurrenceSchema.optional(),
    }),
  ),
  taint_exposure: kind(
    1,
    z.strictObject({
      occurrenceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      state: z.enum(["finalized", "interrupted_unknown"]),
    }),
  ),
  /**
   * Additive (#4207): one host Google call and how it ended (plan §6 step 13),
   * a model's tool call or the owner's display read. Never safety evidence:
   * the safety projection reads only taint records, and nothing Google
   * returned is in it. Additive (#5573): `callId`, the call's own opaque id
   * (absent on lines recorded before it), and the outcome `withheld`, which
   * corrects the same call's earlier `returned` line; optional `cause`, why a
   * refusal's reason holds where the reason alone does not say:
   * `credential_unclassified` for `training_recipient_unknown` when the turn's
   * relay credential has no billing class. Additive (#5547): the cause
   * `retained_google_data` on a line whose `tool` is
   * `google_retained_history`, a turn's inference (or a handoff's summary run)
   * refused because its chat already holds Google results that the turn's
   * recipient is not confirmed for; no Google call was made.
   */
  google_call: kind(
    1,
    z.strictObject({
      callId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      tool: z.string().min(1).max(200),
      operation: z
        .string()
        .regex(/^[a-z]+(?:\.[a-z_]+)+$/)
        .max(64)
        .nullable(),
      view: z.enum(["structured", "content"]).nullable(),
      outcome: z.enum(["returned", "refused", "withheld"]),
      code: z
        .string()
        .regex(/^[a-z_]{1,64}$/)
        .nullable(),
      reason: z.string().max(64).nullable(),
      effect: z.enum(["read", "reversible", "irreversible"]).optional(),
      target: text.nullable().optional(),
      decision: googleDecision.optional(),
      admission: googleAdmission.optional(),
      decisionEventId: count.nullable().optional(),
      standingFailures: z
        .array(
          z.strictObject({
            store: z.enum(["remembered_approvals", "session_allowances"]),
            site: z.enum(["read", "reconcile", "grant", "reserve"]),
            errorClass: z.string().max(128),
            message: z.string().max(500),
          }),
        )
        .max(4)
        .optional(),
      approvals: z
        .array(
          z.strictObject({
            tool: z.string().min(1).max(64),
            answeredBy: z.enum(["card", "grant", "search", "write", "undo", "none"]),
            choice: z.string().max(128).nullable(),
            reason: z.string().max(64).nullable(),
            // The chosen answer never left (#5576): `choice` is null and `reason` says why.
            withheld: z.literal(true).optional(),
          }),
        )
        .max(128)
        .optional(),
      confirmations: z
        .array(
          z.strictObject({
            tool: z.string().min(1).max(64),
            choices: z.array(z.string().min(1).max(128)).max(16),
            answeredBy: z.enum(["card", "undo", "none"]),
            choice: z.string().max(128).nullable(),
            reason: z.string().max(64).nullable(),
          }),
        )
        .max(26)
        .optional(),
      omitted: z
        .strictObject({
          count: z.number().int().min(1).max(25),
          causes: z
            .array(
              z.strictObject({
                code: z.string().regex(/^[a-z_]{1,64}$/),
                reason: z.string().max(64).nullable(),
              }),
            )
            .min(1)
            .max(25),
        })
        .refine((omitted) => omitted.count === omitted.causes.length)
        .optional(),
      cause: z.enum(["credential_unclassified", "retained_google_data"]).optional(),
    }),
  ),
  /**
   * Additive (#5537, #5553): a read of a chat's Google data mark (#5124) that
   * failed, so the reader restricted that chat as one holding Google data: a
   * turn's Activity kept no model text (`activity_turn`), or a Google
   * disconnect's deletion of the chat was refused (`chat_deletion`). It names
   * the chat and the error, never anything Google returned.
   */
  google_mark_unreadable: kind(
    1,
    z.strictObject({
      read: z.enum(["activity_turn", "chat_deletion"]),
      sessionId: z.string().min(1).max(2048),
      errorClass: z.string().min(1).max(64),
      message: z.string().max(500),
    }),
  ),
  /** A provider a worker command needed but could not reach without a key (#1666). */
  provider_unavailable: kind(
    1,
    z.strictObject({
      provider: z.string().min(1).max(100),
      capability: z.string().min(1).max(100),
      command: text.nullable(),
      degradedTo: z.string().min(1).max(100).nullable(),
    }),
  ),
  /** A worker that hit an rlimit or cgroup limit (#1660). */
  resource_limit: kind(
    1,
    z.strictObject({
      limits: z
        .array(
          z.strictObject({
            limit: z.enum([
              "processes",
              "memory",
              "pids",
              "file_size",
              "data",
              "cpu",
              "open_files",
            ]),
            source: z.enum(["rlimit", "cgroup"]),
            value: amount,
            events: count.nullable(),
          }),
        )
        .min(1)
        .max(20),
      fatal: z.boolean(),
    }),
  ),
  /** One classified roadblock episode in a turn (#1671). */
  roadblock: kind(
    1,
    z.strictObject({
      category: z.enum(ROADBLOCK_CATEGORIES),
      family: z.string().min(1).max(200),
      signature: z.string().min(1).max(1000),
      failures: z
        .array(roadblockCall.extend({ category: z.enum(ROADBLOCK_CATEGORIES) }))
        .min(1)
        .max(200),
      resolution: roadblockCall.nullable(),
      remedy: z.enum(["guidance", "capability", "abandoned"]),
      // Unknown tokens or cost stay null: the cost-tracking rules forbid zero.
      waste: z.strictObject({ tokens: count.nullable(), costUsd: amount.nullable(), ms: count }),
      eventIds: z.array(z.number().int().positive()).max(200),
    }),
  ),
} as const;

export type GovernanceEventKind = keyof typeof GOVERNANCE_EVENT_SCHEMAS;
export type GovernanceEventPayload<K extends GovernanceEventKind> = z.infer<
  (typeof GOVERNANCE_EVENT_SCHEMAS)[K]["payload"]
>;

/**
 * Who caused the intervention: a turn of the named posture, the user acting
 * outside a turn (a revert, an approval), the server on its own (boot
 * reconciliation), or a change made outside any turn or server path.
 */
export const GOVERNANCE_ACTORS = [
  "interactive",
  "voice",
  "autonomous",
  "user",
  "server",
  "external",
] as const;
export type GovernanceActor = (typeof GOVERNANCE_ACTORS)[number];
export const GOVERNANCE_PROFILES = ["governed", "strict", "restricted"] as const;
export type GovernanceProfile = (typeof GOVERNANCE_PROFILES)[number];

/** A serialized payload above this is refused: emitters cap what they record. */
export const GOVERNANCE_PAYLOAD_MAX_BYTES = 64 * 1024;
/**
 * Events whose turn never named a session (a new conversation refused at
 * admission, a crash before `session_info`) have no catalog row to live with.
 * They are kept this long, matching the Activity hard ceiling.
 */
export const UNBOUND_GOVERNANCE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const id = z.string().min(1).max(200);
const attribution = z.strictObject({
  sessionId: id.nullable(),
  turnId: id.nullable(),
  actor: z.enum(GOVERNANCE_ACTORS),
  model: z.string().min(1).max(200).nullable(),
  profile: z.enum(GOVERNANCE_PROFILES).nullable(),
  at: z.number().int().nonnegative().optional(),
  /** Makes a retried or re-run write idempotent: one row per kind and key. */
  dedupeKey: z.string().min(1).max(500).optional(),
});

export type GovernanceEventInput<K extends GovernanceEventKind = GovernanceEventKind> = z.input<
  typeof attribution
> & {
  kind: K;
  payload: GovernanceEventPayload<K>;
};

export class GovernanceEventError extends Error {
  override name = "GovernanceEventError";
}

/** The stored record as the read API returns it. */
export interface GovernanceEvent {
  id: number;
  sessionId: string | null;
  turnId: string | null;
  at: number;
  kind: string;
  schemaVersion: number;
  actor: GovernanceActor;
  model: string | null;
  profile: GovernanceProfile | null;
  payload: Record<string, unknown>;
}

export function isGovernanceEventKind(value: string): value is GovernanceEventKind {
  return Object.hasOwn(GOVERNANCE_EVENT_SCHEMAS, value);
}

/** A validated event as it is stored: everything but the row id. */
export interface GovernanceEventRow {
  sessionId: string | null;
  turnId: string | null;
  at: number;
  kind: GovernanceEventKind;
  version: number;
  actor: GovernanceActor;
  model: string | null;
  profile: GovernanceProfile | null;
  payload: string;
  dedupeKey: string | null;
}

/**
 * Validates one event and builds its row. Throws `GovernanceEventError` on an
 * unknown kind, a payload that does not match its kind's schema, bad
 * attribution or an oversized payload. The clock default is taken here, when
 * the event is submitted, not when its commit runs.
 */
export function governanceEventRow(input: GovernanceEventInput): GovernanceEventRow {
  if (typeof input?.kind !== "string" || !isGovernanceEventKind(input.kind)) {
    throw new GovernanceEventError(`Unknown governance event kind: ${String(input?.kind)}`);
  }
  const spec = GOVERNANCE_EVENT_SCHEMAS[input.kind];
  const { kind: _kind, payload: rawPayload, ...rest } = input;
  const meta = attribution.safeParse(rest);
  if (!meta.success)
    throw new GovernanceEventError(
      `Invalid governance event attribution: ${z.prettifyError(meta.error)}`,
    );
  const payload = spec.payload.safeParse(rawPayload);
  if (!payload.success)
    throw new GovernanceEventError(
      `Invalid ${input.kind} payload: ${z.prettifyError(payload.error)}`,
    );
  // Tool inputs outlive the 7-day span detail here, so anything shaped like a
  // credential is replaced before it is stored, whatever the emitter did.
  const data = payload.data as Record<string, unknown>;
  const json = JSON.stringify(
    typeof data.input === "string" ? { ...data, input: redactCredentials(data.input) } : data,
  );
  if (Buffer.byteLength(json, "utf8") > GOVERNANCE_PAYLOAD_MAX_BYTES) {
    throw new GovernanceEventError(
      `${input.kind} payload exceeds ${GOVERNANCE_PAYLOAD_MAX_BYTES} bytes`,
    );
  }
  const m = meta.data;
  if (
    (input.kind === "taint" || input.kind === "taint_exposure") &&
    m.at !== undefined &&
    !Number.isSafeInteger(m.at)
  )
    throw new GovernanceEventError("Invalid safety clock");
  const occurrence =
    input.kind === "taint" ? (data.occurrence as { id: string } | undefined) : undefined;
  if (occurrence && m.dedupeKey && m.dedupeKey !== occurrence.id)
    throw new GovernanceEventError("Occurrence key mismatch");
  return {
    sessionId: m.sessionId,
    turnId: m.turnId,
    at: m.at ?? Date.now(),
    kind: input.kind,
    version: spec.version,
    actor: m.actor,
    model: m.model,
    profile: m.profile,
    payload: json,
    dedupeKey: occurrence?.id ?? m.dedupeKey ?? null,
  };
}

/**
 * Stores one validated row in its own immediate transaction. Database
 * failures propagate. Returns the row id, and whether this call stored it
 * (false when `dedupeKey` already recorded the event).
 *
 * The session is attached only when its catalog row exists, so an emitter
 * never has to know whether `session_info` has landed yet; `bindTurnEvents`
 * attaches the rest when it does.
 */
export function insertGovernanceEvent(
  db: Database,
  row: GovernanceEventRow,
  safetyReserved = false,
): { id: number; recorded: boolean } {
  return db
    .transaction(() => {
      const binding = row.turnId
        ? (db
            .query("SELECT session_id FROM governance_turn_bindings WHERE turn_id=?")
            .get(row.turnId) as { session_id: string } | null)
        : null;
      if (binding && row.sessionId && row.sessionId !== binding.session_id)
        throw new GovernanceEventError("Conflicting turn binding");
      const sessionId = binding?.session_id ?? row.sessionId;
      assertLive(db, [["session", sessionId]]);
      if (row.turnId && sessionId && db.query("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
        db.query(
          "INSERT INTO governance_turn_bindings(turn_id,session_id) VALUES (?,?) ON CONFLICT DO NOTHING",
        ).run(row.turnId, sessionId);
      }
      db.query(
        "DELETE FROM governance_events WHERE session_id IS NULL AND kind NOT IN ('taint', 'taint_exposure') AND at < ?",
      ).run(row.at - UNBOUND_GOVERNANCE_RETENTION_MS);
      const stored = db
        .query(`INSERT INTO governance_events
        (session_id, turn_id, at, kind, schema_version, actor, model, profile, payload, dedupe_key)
      VALUES ((SELECT id FROM sessions WHERE id = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING id`)
        .get(
          sessionId,
          row.turnId,
          row.at,
          row.kind,
          row.version,
          row.actor,
          row.model,
          row.profile,
          row.payload,
          row.dedupeKey,
        ) as { id: number } | null;
      if (stored) {
        const recordId = appendSafetyEvent(db, { ...row, sessionId }, safetyReserved);
        if (row.kind === "taint")
          db.query("INSERT INTO safety_legacy_events VALUES(?,?)").run(stored.id, recordId!);
        return { id: stored.id, recorded: true };
      }
      const existing = db
        .query(
          "SELECT id,turn_id,session_id,payload,actor,model,profile FROM governance_events WHERE kind = ? AND dedupe_key = ?",
        )
        .get(row.kind, row.dedupeKey) as {
        id: number;
        turn_id: string | null;
        session_id: string | null;
        payload: string;
        actor: string;
        model: string | null;
        profile: string | null;
      };
      if (
        (row.kind === "taint" || row.kind === "taint_exposure") &&
        (existing.turn_id !== row.turnId ||
          existing.payload !== row.payload ||
          existing.actor !== row.actor ||
          existing.model !== row.model ||
          existing.profile !== row.profile ||
          (row.sessionId !== null &&
            existing.session_id !== null &&
            existing.session_id !== row.sessionId))
      ) {
        throw new GovernanceEventError("Conflicting occurrence retry");
      }
      return { id: existing.id, recorded: false };
    })
    .immediate();
}

/**
 * The one synchronous writer, for a connection that commits its own writes:
 * the write worker's procedures and the cron runner. The hosted server's app
 * connection submits through `governance/event-writes.ts` instead (#2850).
 * Throws as `governanceEventRow` and `insertGovernanceEvent` do.
 */
export function recordGovernanceEvent(
  db: Database,
  input: GovernanceEventInput,
): { id: number; recorded: boolean } {
  return insertGovernanceEvent(db, governanceEventRow(input));
}

/**
 * Attach a turn's session-less events to its session, once the session's
 * catalog row exists. Returns how many rows it bound.
 */
export function bindTurnEvents(db: Database, turnId: string, sessionId: string): number {
  return db
    .transaction(() => {
      assertLive(db, [["session", sessionId]]);
      if (db.query("SELECT 1 FROM safety_retired_turns WHERE turn_id=?").get(turnId))
        throw new GovernanceEventError("Safety turn retired");
      if (!db.query("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) return 0;
      const previous = db
        .query("SELECT session_id FROM governance_turn_bindings WHERE turn_id=?")
        .get(turnId) as { session_id: string } | null;
      if (previous && previous.session_id !== sessionId)
        throw new GovernanceEventError("Conflicting turn binding");
      if (
        db
          .query(
            "SELECT 1 FROM governance_events WHERE turn_id=? AND session_id IS NOT NULL AND session_id<>?",
          )
          .get(turnId, sessionId)
      ) {
        throw new GovernanceEventError("Conflicting historical turn binding");
      }
      bindSafetyCollection(db, turnId, sessionId);
      db.query(
        "INSERT INTO governance_turn_bindings(turn_id,session_id) VALUES (?,?) ON CONFLICT DO NOTHING",
      ).run(turnId, sessionId);
      return db
        .query(`UPDATE governance_events SET session_id = ?1
      WHERE turn_id = ?2 AND session_id IS NULL`)
        .run(sessionId, turnId).changes;
    })
    .immediate();
}

export interface GovernanceEventQuery {
  sessionId?: string;
  turnId?: string;
  kinds?: GovernanceEventKind[];
  /** Exclusive cursor: only events with a larger id. */
  after?: number;
  limit: number;
}

interface Row {
  id: number;
  session_id: string | null;
  turn_id: string | null;
  at: number;
  kind: string;
  schema_version: number;
  actor: GovernanceActor;
  model: string | null;
  profile: GovernanceProfile | null;
  payload: string;
}

/** Events in id order, filtered by every given field. */
export function queryGovernanceEvents(
  db: Database,
  query: GovernanceEventQuery,
): GovernanceEvent[] {
  const where: string[] = ["id > ?"];
  const params: Array<string | number> = [query.after ?? 0];
  if (query.sessionId !== undefined) {
    where.push("session_id = ?");
    params.push(query.sessionId);
  }
  if (query.turnId !== undefined) {
    where.push("turn_id = ?");
    params.push(query.turnId);
  }
  if (query.kinds?.length) {
    where.push(`kind IN (${query.kinds.map(() => "?").join(", ")})`);
    params.push(...query.kinds);
  }
  params.push(query.limit);
  const rows = db
    .query(`SELECT id, session_id, turn_id, at, kind, schema_version, actor, model, profile, payload
    FROM governance_events WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`)
    .all(...params) as Row[];
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    at: row.at,
    kind: row.kind,
    schemaVersion: row.schema_version,
    actor: row.actor,
    model: row.model,
    profile: row.profile,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
  }));
}
