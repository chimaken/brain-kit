import { redactCredentials } from "../activity/runtime-status.js";
/** Google write sequencing: the MCP write factories (`./gmail-writes.ts`) and
 * offline test factories run through it. */
import { createHash, randomUUID } from "node:crypto";
import {
  createKeyedLock,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { sameSafetyAdmission } from "@schlessera/brain-ui-sdk/internal";
import {
  safetyAdmissionRefusal,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";
import {
  decideGoogleCall,
  decideGoogleCallBeforePreReads,
  type GoogleCallFacts,
  type GoogleDecision,
  type GoogleDecisionFacts,
  type GoogleError,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";

import {
  GOOGLE_APPROVAL_CARD_BYTES,
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  GOOGLE_WRITE_SUCCESS_SCHEMA,
  type GoogleMailApproval,
  type GoogleToolCall,
  type GoogleToolResult,
  type GoogleWriteSuccess,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import {
  GMAIL_CONFIRMATION_NOT_SHOWN,
  gmailWriteConfirmation,
  type GmailModifyPartial,
  type GmailWriteConfirmationState,
  type GoogleMcpClient,
  type McpUnansweredConfirmation,
  type McpWriteConfirmation,
} from "@schlessera/brain-common/internal/google-mcp";
import { GooglePreparationError } from "@schlessera/brain-common/internal/google-operations";
import type {
  createGoogleAllowances,
  GoogleAllowanceContext,
  GoogleAllowanceRow,
} from "./allowances.js";
import type { GoogleToolsTurn, GoogleCallAudit } from "./host.js";
import type { GoogleWriteReads } from "./read-approvals.js";
import type {
  createGoogleStateWrites,
  GoogleDecisionEvent,
  GoogleInversePrepared,
  GoogleInverseResult,
} from "./state-writes.js";

/** A send that may have reached Google: its digest stays pending, so the same input is never sent again. */
export const SEND_MAY_HAVE_GONE =
  "This send may have gone out. Check Gmail's Sent folder, or edit the draft to send new input. This input will not be sent again.";

/**
 * The turn's own write surface behind one call's view of it (#5756): the host
 * hands the engine each call's fenced view (`fenced`, `./host.ts`), and the
 * turn's card-less item count is kept on the surface every view shares.
 */
export const GOOGLE_WRITE_SURFACE: unique symbol = Symbol("google write surface");

/**
 * What the host gives one write call beyond its turn (#5756). `training`: the
 * training gate (#5127) for the policy's account, asked once, before the
 * first Google request, the pre-reads included, and only once nothing they
 * cannot change refuses the call; null admits. `dispatched`: told each time
 * whether a request of the call may have reached Google: true once a dispatch
 * passed its final admission, false again when the factory proves none left.
 */
interface GoogleWriteCallHooks {
  training?(account: string): Promise<GoogleError | null>;
  dispatched?(sent: boolean): void;
}

/**
 * The answer of a write one of whose requests may have reached Google and
 * whose outcome is unknown (#4657, #5577): it may have happened, and a send's
 * digest stays pending, so its input is never sent again.
 */
export function googleWriteOutcomeUnknown(operation: string, reason: string): GoogleError {
  return operation === "gmail.draft.send"
    ? { code: "outcome_unknown", reason, message: SEND_MAY_HAVE_GONE }
    : writeError("outcome_unknown", reason);
}

type State = ReturnType<typeof createGoogleStateWrites>;
type Operation = GoogleMailApproval["operation"];
type WriteCall = Extract<GoogleToolCall, { tool: GoogleWriteSuccess["tool"] }>;
export interface GoogleWriteTurn {
  /** Set on one call's fenced view of the turn's surface: that surface (#5756). */
  readonly [GOOGLE_WRITE_SURFACE]?: GoogleWriteTurn;
  signal: AbortSignal;
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  toolName(name: string): string;
  isCurrent(): boolean;
  safety(): AdmissionSafetySnapshot;
  /** Synchronous exposure read at the final dispatch boundary. */
  routingNow(): GoogleDecisionFacts["routing"];
  /** Commit-confirmed transaction only: never the optional catalog recorder. */
  record: State["commitGoogleDecision"];
}
/** Internal prepared operation. Pre-reads happen
 * under the host account lock. Re-preparing must expose changes in payload or
 * preconditions, so an approval cannot silently change targets.
 * execute MUST call finalAdmission synchronously immediately before each
 * dispatch, after all transport waits, and MUST NOT dispatch on an error.
 * It may dispatch at most `dispatches` times (default once), each dispatch
 * acting on one item, which a card-less admission charges to the turn: a
 * modify makes one call per message it changes. A write that needs no call
 * (`dispatches: 0`) passes `hooks.check` once instead, and charges nothing.
 * A transport invokes this callback immediately before its request.
 * Google may ask to confirm a dispatched write: the transport asks `confirm`,
 * which allows it once only for this call's own approved, unedited card, and
 * `answer` immediately before that answer goes (#4211 scope 6).
 * A send makes exactly one call and nothing after it: the draft stays where
 * it is (#4214), and its recorded digest refuses to send it again. */
export interface PreparedGoogleWrite {
  operation: Operation;
  input: WriteCall["input"];
  facts: Pick<GoogleDecisionFacts, "items" | "recipients" | "self_addresses" | "target_label_ids">;
  classificationFacts: GoogleCallFacts;
  card: GoogleMailApproval;
  inverse?: Omit<
    GoogleInversePrepared,
    | "sessionId"
    | "turnId"
    | "principalId"
    | "brainId"
    | "callId"
    | "inverseId"
    | "operation"
    | "accountIdentity"
  >;
  sendLock?: string;
  dispatches?: number;
  execute(
    finalAdmission: () => GoogleError | null,
    hooks?: GoogleWriteHooks,
  ): Promise<
    | { ok: true; result: GoogleWriteSuccess["result"]; inverseResult?: GoogleInverseResult }
    | {
        ok: false;
        error: GoogleError;
        notDispatched?: true;
        /** A modify or trash that stopped at a failed call: what changed, and a modify's inverse of exactly that. */
        partial?: { result: GmailModifyPartial; inverse?: Record<string, unknown> };
        /** A draft Google answered with that could not be verified: kept as a known target, never executable. */
        unverified?: { id: string };
      }
  >;
}
/** The engine's other hooks for one call: the live checks of a write that needs no request, and Google's confirmation of a dispatched write. */
interface GoogleWriteHooks {
  /** The final admission's live checks with nothing dispatched or charged; only a write prepared with no dispatch may pass it, once. */
  check(): GoogleError | null;
  /** A modify's message whose call Google confirmed: recorded in its prepared inverse before the next call (#5520). */
  changed(messageId: string): Promise<void>;
  /** Google asked to confirm a dispatched write: null allows it once. */
  confirm(request: McpWriteConfirmation): GoogleError | null;
  /** The last check before an allowed answer goes. */
  answer(): GoogleError | null;
  /** A confirmation the transport declined itself; metadata only. */
  unanswered(request: McpUnansweredConfirmation): void;
  /** An allowed answer that never left, so the write did not run; metadata only. */
  unsent(failure: GoogleError): void;
}
/** What a factory reaches Google through: the account's MCP client, opened by the host. */
interface GoogleWriteIo {
  transport(
    account: string,
  ): Promise<{ ok: true; client: GoogleMcpClient } | { ok: false; error: GoogleError }>;
}
export type GoogleWriteFactories = Partial<
  Record<
    Operation,
    (
      turn: GoogleToolsTurn,
      call: WriteCall,
      accountIdentity: string,
      io: GoogleWriteIo,
    ) => Promise<PreparedGoogleWrite>
  >
>;
export interface GoogleWriteOptions {
  brainId: string;
  hostEpoch: string;
  ledger(): GoogleLedger;
  allowances: ReturnType<typeof createGoogleAllowances>;
  /**
   * The identity a write runs as, read before any pre-read or card, again
   * before the re-preparation after a card, and again before dispatch. The
   * host's (`GoogleCredential.resolveAccount`) refuses a connection without
   * the Gmail write scope (#5518).
   */
  resolveAccount(
    alias: string,
  ): Promise<{ ok: true; value: string } | { ok: false; error: GoogleError }>;
  /** Full governance hash, not merely the Google block. */
  currentPolicyHash(): string;
  state: State;
  ready(): boolean;
  currentPolicy(): GooglePolicy | null | undefined;
  isDraftLocked(account: string, draft: string, epoch: string, now: number): boolean;
  /** Concrete operation factories; overridable by offline tests, never configuration. */
  preparedWrites?: GoogleWriteFactories;
  /** The host's MCP client for an account (`./host.ts`); without it, a factory's transport is unavailable. */
  transport?: GoogleWriteIo["transport"];
}

/** Sorted JSON, identical echoes compare equal regardless of key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const hash = (value: unknown) =>
  createHash("sha256")
    .update(canonical(value ?? null))
    .digest("hex");
const error = (
  reason: string,
  message: string,
  code: GoogleError["code"] = "policy_denied",
): GoogleError => ({ code, reason, message });
// A write may already have read its target from Google, so a refusal says only what holds either way: nothing was changed (#5563).
const recordingUnavailable = error(
  "recording_unavailable",
  "The decision could not be recorded, so nothing was changed.",
  "unavailable",
);
/** A change Google confirmed whose inverse could not be confirmed here (#5577): made, with no undo. */
const unrecordedChange = error(
  "recording_unavailable",
  "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
  "unavailable",
);
const stateUnavailable = error(
  "state_unavailable",
  "Google write state is unavailable; the host will retry initialization.",
  "unavailable",
);
const writeError = (code: "draft_locked" | "outcome_unknown", reason: string): GoogleError => ({
  code,
  reason,
  message:
    code === "draft_locked"
      ? "This draft is waiting on an open send card."
      : "The write may or may not have happened at Google; check before trying again.",
});
const cancelled = error(
  "cancelled",
  "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
);
/** The same, once an earlier call of the same write changed a message (#5563). */
const cancelledAfterChanges = error(
  "cancelled",
  "The turn ended before dispatch; no further changes were made. Call again in a current turn.",
);
/**
 * The transport's own cancellation (`cancelled`, `packages/common/src/google/mcp/request.ts`) of a request
 * that never left: the turn ended before dispatch, not Google's failure, so it answers as the engine's (#5521).
 * One that may have left is the transport's `outcome_unknown/cancelled` instead, and keeps it.
 */
const unsentCancellation = (failure: GoogleError) =>
  failure.code === "upstream_error" && failure.reason === "cancelled";
const changed = error(
  "policy_changed",
  "The Google policy changed during this turn. Nothing was changed; the current policy applies from the next message.",
);
const stale = error(
  "safety_changed",
  "Safety changed before dispatch. Nothing was changed; call again for a fresh decision.",
);
const writesUnavailable = error(
  "writes_unavailable",
  "This Gmail change is not available on this host. Nothing was changed.",
  "transport_incompatible",
);
const noTransport = error(
  "transport_unavailable",
  "The host has no Google transport for writes; nothing was sent.",
  "unavailable",
);
/** A modify reports its earned changes with the failure. */
type Refusal =
  | GoogleToolResult
  | { ok: false; tool: WriteCall["tool"]; error: GoogleError; partial: GmailModifyPartial };

/** At most this many Google confirmations are kept with one call's audit: one per call of a modify's 25, and one asked again. */
const GOOGLE_CONFIRMATIONS_AUDITED = 26;
type ConfirmationAudit = NonNullable<GoogleCallAudit["confirmations"]>[number];

/**
 * Google's confirmation of one call's dispatched writes (#4211 scope 6). Allow
 * once goes only for this call's own approved, unedited card, and only when
 * the live re-check passes again immediately before the answer is sent. Every
 * request is kept with the call's audit as metadata (never Google's text),
 * and its answer is recorded where it is decided to go: `answeredBy: "card"`
 * only once `answer` passed; otherwise `none`, with why it was declined,
 * withheld, or never sent (the call's own failure before the answer left).
 */
export function googleWriteConfirmations(options: {
  /** How the call was admitted and the owner's answer on its own card. */
  state(): GmailWriteConfirmationState;
  /** The live re-check of a dispatched call, or why it has no admission. */
  current(): GoogleError | null;
  audit: Partial<GoogleCallAudit>;
}): Pick<GoogleWriteHooks, "confirm" | "answer" | "unanswered" | "unsent"> {
  let pending: ConfirmationAudit | null = null;
  const entry = (request: Pick<McpWriteConfirmation, "tool" | "choices">): ConfirmationAudit => {
    const item: ConfirmationAudit = {
      tool: request.tool,
      choices: request.choices.slice(0, 16).map((choice) => choice.slice(0, 128)),
      answeredBy: "none",
      choice: null,
      reason: null,
    };
    const kept = (options.audit.confirmations ??= []);
    if (kept.length < GOOGLE_CONFIRMATIONS_AUDITED) kept.push(item);
    return item;
  };
  return {
    confirm: (request) => {
      pending = null;
      const item = entry(request);
      const verdict = gmailWriteConfirmation(options.state());
      if (!verdict.allow) {
        item.reason = verdict.reason;
        return GMAIL_CONFIRMATION_NOT_SHOWN;
      }
      if (!request.choices.includes("ALLOW_ONCE")) {
        item.reason = "allow_once_not_offered";
        return GMAIL_CONFIRMATION_NOT_SHOWN;
      }
      const failure = options.current();
      if (failure) {
        item.reason = failure.reason;
        return failure;
      }
      // Decided, not yet sent: the answer is recorded only once its last check passes.
      pending = item;
      return null;
    },
    answer: () => {
      const item = pending;
      pending = null;
      if (!item)
        return error(
          "missing_confirmation",
          "No allowed confirmation is waiting for its answer; nothing was changed.",
        );
      const failure = options.current();
      if (failure) {
        item.reason = failure.reason;
        return failure;
      }
      item.answeredBy = "card";
      item.choice = "ALLOW_ONCE";
      return null;
    },
    unanswered: (request) => {
      entry(request).reason = request.reason;
    },
    // An allowed answer that failed before it left keeps the failure's reason; nothing was sent.
    unsent: (failure) => {
      const item = pending;
      pending = null;
      if (item) item.reason = failure.reason ?? failure.code;
    },
  };
}

/** One host epoch and one concrete account lock; never the transport semaphore. */
export function createGoogleWriteEngine(
  options: GoogleWriteOptions,
  principal: (id: string) => GoogleDecisionFacts["principal"],
  report: (message: string) => void,
  now: () => number,
) {
  const hostEpoch = options.hostEpoch,
    lock = createKeyedLock(),
    aliasLock = createKeyedLock();
  const counts = new WeakMap<GoogleWriteTurn, number>();
  let closed = false;
  const retries = new Set<ReturnType<typeof setTimeout>>();
  /** Idempotent host-state cleanup only (never a Google call): retried with capped backoff until it lands or the host closes. */
  const retryCleanup = (label: string, work: () => unknown, delay = 1_000) => {
    if (closed) return;
    const timer = setTimeout(async () => {
      retries.delete(timer);
      try {
        await work();
      } catch (cause) {
        report(`${label} retry failed: ${String(cause)}`);
        retryCleanup(label, work, Math.min(30_000, delay * 2));
      }
    }, delay);
    timer.unref?.();
    retries.add(timer);
  };
  const cleanup = async (label: string, work: () => unknown) => {
    try {
      await work();
    } catch (cause) {
      report(`${label} failed: ${String(cause)}`);
      retryCleanup(label, work);
    }
  };
  /**
   * `reads`: the call's own reads (#5517), which the host's read approvals
   * answer for the write in its re-preparation and its draft's read-back. The
   * engine moves it through the call's phases and sets its `beforeRead`, the
   * fact-free check the host's client runs before each read a preparation
   * sends (#5519); without it, every read Google asks approval for is the
   * owner's, and only the checks at the preparations' entries run.
   * `callHooks`: the call's training gate and dispatch report (#5756).
   */
  const write = async (
    turn: GoogleToolsTurn,
    call: WriteCall,
    operation: Operation,
    audit: Partial<GoogleCallAudit>,
    reads?: GoogleWriteReads,
    callHooks?: GoogleWriteCallHooks,
  ): Promise<GoogleToolResult> => {
    const refuse = (failure: GoogleError): GoogleToolResult => ({
      ok: false,
      tool: call.tool,
      error: failure,
    });
    const phase = (next: GoogleWriteReads["phase"]) => {
      if (reads) reads.phase = next;
    };
    // Availability first: an operation without a port refuses before any state, card or Google request.
    const factory = options.preparedWrites?.[operation];
    if (!factory) return refuse(writesUnavailable);
    if (!options.ready()) return refuse(stateUnavailable);
    const io: GoogleWriteIo = {
      transport: (account) =>
        options.transport
          ? options.transport(account)
          : Promise.resolve({ ok: false, error: noTransport }),
    };
    const ctx = turn.write;
    if (!ctx) return refuse(error("no_write_surface", "This turn cannot authorize Google writes."));
    // The turn's card-less items are counted on its own surface, whichever call's view of it this is (#5756).
    const surface = ctx[GOOGLE_WRITE_SURFACE] ?? ctx;
    const policy = turn.policy(),
      policyHash = hash(policy),
      callId = randomUUID(),
      cardId = `google-${randomUUID()}`;
    const sessionId = turn.sessionId();
    if (!sessionId) return refuse(recordingUnavailable);
    let prepared: PreparedGoogleWrite | undefined, decision: GoogleDecision | undefined;
    let card: GoogleMailApproval | undefined,
      admission: GoogleWriteSuccess["admission"] = "card";
    let before: AdmissionSafetySnapshot, pinned: AdmissionSafetySnapshot | undefined;
    try {
      before = ctx.safety();
    } catch {
      return refuse(stale);
    }
    let held: (() => void) | undefined,
      sendLocked = false,
      dispatched = false,
      dispatches = 0;
    /** The card-less items this call has already charged to the turn: never counted against itself. */
    let charged = 0;
    // The owner's answer on this call's own card, for Google's confirmation of the write.
    let shownCard: GmailWriteConfirmationState["card"] = null;
    let inverseId: string | null = null,
      committedInverse: string | null = null;
    const alias = policy?.account ?? "";
    let account = "",
      resolved = false,
      releaseAlias: (() => void) | undefined;
    let grant: "always" | "session" | undefined;
    let standingChoiceNotKept = false;
    let reserved: GoogleAllowanceRow[] | undefined;
    const fullPolicyHash = before.policyHash ?? "missing";
    const allowanceContext = (): GoogleAllowanceContext => ({
      sessionId,
      principalId: turn.principalId,
      brainId: options.brainId,
      accountIdentity: account || "unresolved",
      hostEpoch,
      policyHash: options.currentPolicyHash(),
      now: now(),
      tainted: turn.tainted() || ctx.safety().restricted,
      authorized: principal(turn.principalId) === "owner",
    });
    const approvalScope = () => ({
      principal_id: turn.principalId,
      brain_id: options.brainId,
      account_identity: account,
    });
    const storageFailure = (
      store: "remembered_approvals" | "session_allowances",
      site: "read" | "reconcile" | "grant" | "reserve",
      cause: unknown,
    ) => {
      const diagnostic = {
        store,
        site,
        errorClass:
          cause instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(cause.name)
            ? cause.name
            : "Error",
        message:
          site === "grant"
            ? "The standing choice was not kept; this call uses its exact approval."
            : "Google standing approval storage is unavailable.",
      };
      const failures = (audit.standingFailures ??= []);
      if (
        failures.length < 4 &&
        !failures.some((item) => item.store === store && item.site === site)
      )
        failures.push(diagnostic);
      report(
        `Google standing storage unavailable: ${JSON.stringify(diagnostic)}; ${redactCredentials(cause instanceof Error ? cause.message : String(cause))}`,
      );
    };
    const grants = (tainted: boolean) => {
      if (!resolved) return { remembered_approvals: [], session_allowances: [] };
      try {
        if (tainted) {
          const rows = options.allowances.read(allowanceContext());
          // The reservation already charged this call; only the identical live grant can redeem it.
          const allowances = reserved
            ? rows
                .filter((row) =>
                  reserved!.some(
                    (r) =>
                      r.operation === row.operation &&
                      r.entity === row.entity &&
                      r.granted_card_id === row.granted_card_id,
                  ),
                )
                .map((row) => ({ ...row, remaining_items: 100 }))
            : rows;
          return { remembered_approvals: [], session_allowances: allowances };
        }
        return {
          remembered_approvals: options.ledger().approvals(approvalScope()),
          session_allowances: [],
        };
      } catch (cause) {
        // One store failing removes only its standing admission. An exact card can still run.
        storageFailure(tainted ? "session_allowances" : "remembered_approvals", "read", cause);
        return { remembered_approvals: [], session_allowances: [] };
      }
    };
    const live = (): GoogleError | null => {
      try {
        if (ctx.signal.aborted || !ctx.isCurrent()) return cancelled;
        if (principal(turn.principalId) !== "owner")
          return error("not_owner", "The Google tools serve the brain's owner only.");
        if (
          hash(options.currentPolicy()) !== policyHash ||
          options.currentPolicyHash() !== fullPolicyHash
        )
          return changed;
        if (safetyAdmissionRefusal({ read: ctx.safety, subscribe: () => () => {} }, before))
          return stale;
        // An exact card is approved against the safety it was decided and shown under; any later change needs a fresh card.
        if (
          pinned &&
          (!sameSafetyAdmission(pinned, ctx.safety()) ||
            (turn.tainted() || ctx.safety().restricted) !== card?.tainted)
        )
          return stale;
        if (!options.ready()) return stateUnavailable;
        return null;
      } catch {
        return stale;
      }
    };
    const facts = (routing: GoogleDecisionFacts["routing"]): GoogleDecisionFacts => ({
      ...prepared?.facts,
      principal: principal(turn.principalId),
      posture: turn.posture,
      tainted: turn.tainted() || ctx.safety().restricted,
      card_available: turn.posture === "interactive" && !!ctx.requestPermission,
      routing,
      ...grants(turn.tainted() || ctx.safety().restricted),
      turn_reversible_items: (counts.get(surface) ?? 0) - charged,
    });
    const decide = (routing: GoogleDecisionFacts["routing"]) =>
      decideGoogleCall(
        policy,
        { operation, input: prepared?.input ?? call.input, facts: prepared?.classificationFacts },
        facts(routing),
      );
    const record = async (
      verdict: "allowed" | "approved" | "declined" | "refused",
    ): Promise<boolean> => {
      const effect = decision?.effect === "reversible" ? "reversible" : "irreversible";
      const accepted = verdict === "allowed" || verdict === "approved";
      const target =
        prepared?.card.payload && "draft_id" in prepared.card.payload
          ? prepared.card.payload.draft_id
          : operation;
      inverseId =
        accepted &&
        (effect === "reversible" || (operation === "gmail.draft.save" && prepared?.inverse))
          ? randomUUID()
          : null;
      Object.assign(audit, {
        callId,
        effect,
        target,
        decisionEventId: null,
        decision: verdict,
        admission: verdict === "allowed" ? admission : null,
      });
      const base = {
        sessionId,
        turnId: turn.turnId,
        actor: turn.posture,
        model: null,
        profile: null,
      };
      // Explicit metadata projection: no subjects, recipients, body or raw bytes.
      const payload = prepared?.card.payload;
      const metadata = {
        operation,
        ...(payload && "message_ids" in payload
          ? { message_ids: payload.message_ids, items: payload.message_ids.length }
          : {}),
        ...(payload && "draft_id" in payload ? { draft_id: payload.draft_id } : {}),
        ...(payload && "message" in payload
          ? { digest: payload.message.digest, bytes: payload.message.bytes }
          : {}),
        ...(payload && "digest" in payload ? { digest: payload.digest } : {}),
      };
      const event: GoogleDecisionEvent =
        effect === "reversible"
          ? {
              ...base,
              kind: "google_reversible_action",
              payload: {
                callId,
                tool: ctx.toolName(call.tool),
                operation,
                effect,
                target,
                tainted: decision?.tainted ?? true,
                decision: verdict,
                admission: verdict === "allowed" && admission !== "card" ? admission : null,
                inverseId,
              },
            }
          : {
              ...base,
              kind: "outward_action",
              payload: {
                tool: ctx.toolName(call.tool),
                action: "google_write",
                input: canonical(metadata),
                inputTruncated: false,
                target,
                historyRewrite: false,
                tainted: decision?.tainted ?? true,
                decision: verdict === "allowed" ? "refused" : verdict,
                rule: null,
                google: { callId, operation, effect },
              },
            };
      try {
        if (inverseId && !prepared?.inverse)
          throw new Error("A reversible Google write requires its inverse");
        const inverse =
          inverseId && prepared?.inverse
            ? {
                ...prepared.inverse,
                inverseId,
                callId,
                sessionId,
                turnId: turn.turnId,
                principalId: turn.principalId,
                brainId: options.brainId,
                accountIdentity: account,
                operation,
              }
            : null;
        const receipt = await ctx.record(event, inverse);
        if (!receipt || !Number.isSafeInteger(receipt.eventId) || receipt.inverseId !== inverseId)
          throw new Error("Google decision did not commit");
        audit.decisionEventId = receipt.eventId;
        return true;
      } catch (cause) {
        report(`Google decision recording failed: ${String(cause)}`);
        return false;
      }
    };
    const refused = async (failure: GoogleError, verdict: "declined" | "refused" = "refused") =>
      refuse((await record(verdict)) ? failure : recordingUnavailable);
    /** After the admission committed but before any dispatch: record the refusal and drop the inverse nothing can need. */
    const withdraw = async (failure: GoogleError) => {
      if (committedInverse) {
        const id = committedInverse;
        committedInverse = null;
        await cleanup("Google undispatched inverse withdrawal", () =>
          options.state.withdrawInverse(sessionId, id),
        );
      }
      return refused(failure);
    };
    const preparedKey = (p: PreparedGoogleWrite) =>
      canonical({
        operation: p.operation,
        input: p.input,
        payload: p.card.payload,
        facts: p.facts,
        classificationFacts: p.classificationFacts,
        precondition: p.inverse?.precondition,
        sendLock: p.sendLock,
      });
    const prepare = async () => {
      let p: PreparedGoogleWrite;
      // A read the fact-free check stopped refuses the call with that check's answer, whatever the factory made of the failed read.
      try {
        p = await factory(turn, call, account, io);
      } catch (cause) {
        throw reads?.stopped ? new GooglePreparationError(reads.stopped) : cause;
      }
      if (reads?.stopped) throw new GooglePreparationError(reads.stopped);
      if (
        p.operation !== operation ||
        canonical(p.input) !== canonical(call.input) ||
        p.card.operation !== operation
      )
        throw new Error("Google prepared operation mismatch");
      return p;
    };
    /** What refuses this call whatever its pre-reads find (plan §6 step 3, #5519), on routing as it reads now. */
    const beforePreReads = (routing: GoogleDecisionFacts["routing"]) =>
      decideGoogleCallBeforePreReads(policy, { operation, input: call.input }, facts(routing));
    if (reads) {
      /** Routing as the turn reads it synchronously, the dispatch boundary's reading; unreadable is unproven. */
      const routingNow = (): GoogleDecisionFacts["routing"] => {
        try {
          return ctx.routingNow();
        } catch {
          return "recipient_unproven";
        }
      };
      /** The routing the last admitting check decided on, and the synchronous reading taken before it (#5563). */
      let admitted: {
        routing: GoogleDecisionFacts["routing"];
        witness: GoogleDecisionFacts["routing"];
      } | null = null;
      // Before each read a preparation sends, whichever factory sends it: live authority and policy, then posture
      // and routing as they read now (#5519). The first preparation records its refusal as the entry check does.
      reads.beforeRead = async () => {
        // Taken before the routing read is awaited: a change during that wait reads differently at the request.
        const witness = routingNow();
        let routing: GoogleDecisionFacts["routing"];
        try {
          routing = (await turn.routing("google")) ?? "allowed";
        } catch {
          routing = "recipient_unproven";
        }
        const failure = live();
        if (failure) return failure;
        const unread = beforePreReads(routing);
        if (unread && reads.phase === "prepare") decision = unread;
        if (!unread) admitted = { routing, witness };
        return unread?.error ?? null;
      };
      // The same check at the request, synchronously, after discovery, the account's semaphore and the token (#5563):
      // live authority, policy, safety and posture as they are now, and routing as the check above decided it unless
      // the synchronous reading moved since, which then decides. Only an exposure not yet committed escapes both.
      reads.atRequest = () => {
        const failure = live();
        if (failure) return failure;
        const now = routingNow();
        const unread = beforePreReads(
          admitted && now === admitted.witness ? admitted.routing : now,
        );
        if (unread && reads.phase === "prepare") decision = unread;
        return unread?.error ?? null;
      };
    }
    try {
      // Invalidation runs even on a refused call; a later restoration never revives a grant.
      try {
        await options.allowances.reconcile(allowanceContext());
      } catch (cause) {
        storageFailure("session_allowances", "reconcile", cause);
      }
      // Ownership and policy availability precede the account and every pre-read.
      decision = decide("recipient_unproven");
      if (decision.outcome === "refused" && decision.step <= 2)
        return await refused(decision.error);
      let failure = live();
      if (failure) return await refused(failure);
      releaseAlias = await aliasLock.acquire(alias, { signal: ctx.signal });
      const identity = await options.resolveAccount(alias);
      if (!identity.ok) return await refused(identity.error);
      account = identity.value;
      resolved = true;
      held = await lock.acquire(account, { signal: ctx.signal });
      releaseAlias();
      releaseAlias = undefined;
      try {
        await options.allowances.reconcile(allowanceContext());
      } catch (cause) {
        storageFailure("session_allowances", "reconcile", cause);
      }
      failure = live();
      if (failure) return await refused(failure);
      const draft = "draft_id" in call.input ? call.input.draft_id : undefined;
      if (draft && options.isDraftLocked(account, draft, hostEpoch, now()))
        return await refused(writeError("draft_locked", "draft_locked"));
      // Policy denials, posture and routing the pre-reads cannot change refuse before the first Google request.
      const early = await turn.routing("google");
      failure = live();
      if (failure) return await refused(failure);
      const unread = beforePreReads(early ?? "allowed");
      if (unread) {
        decision = unread;
        return await refused(unread.error);
      }
      // The training gate (#5127, #5756): what the call reads and returns reaches the turn's model provider, so it is
      // asked before the first Google request, pre-reads included, and, as a read's, once nothing they cannot change
      // refuses the call. Its warning never waits under the account lock: the lock is taken again after it.
      if (callHooks?.training) {
        held();
        held = undefined;
        const untrained = await callHooks.training(alias);
        if (untrained) return await refused(untrained);
        held = await lock.acquire(account, { signal: ctx.signal });
        failure = live();
        if (failure) return await refused(failure);
        if (draft && options.isDraftLocked(account, draft, hostEpoch, now()))
          return await refused(writeError("draft_locked", "draft_locked"));
      }
      prepared = await prepare();
      const routed = await turn.routing("google");
      failure = live();
      if (failure) return await refused(failure);
      const decidedSafety = ctx.safety();
      decision = decide(routed ?? "allowed");
      if (decision.outcome === "refused") return await refused(decision.error);
      // A card's re-preparation reads from Google again: routing that refuses those reads refuses before the card.
      const rereads =
        decision.outcome === "needs_card" ? beforePreReads(routed ?? "allowed") : null;
      if (rereads) return await refused(rereads.error);
      card = GOOGLE_MAIL_APPROVAL_SCHEMA.parse({
        ...prepared.card,
        operation,
        effect: decision.effect,
        tainted: decision.tainted,
        entities: decision.entities,
        offers:
          decision.outcome === "needs_card"
            ? decision.offers
            : { allow_always: false, allow_for_session: false },
      });
      if (decision.outcome === "needs_card") {
        pinned = decidedSafety;
        // The approval frame must reach the owner byte for byte; replication shrinks oversized frames.
        if (new TextEncoder().encode(JSON.stringify(card)).length > GOOGLE_APPROVAL_CARD_BYTES) {
          return await refused(
            error(
              "card_too_large",
              "This change is too large to show exactly on one approval card. Nothing was changed.",
              "draft_not_displayable",
            ),
          );
        }
        if (prepared.sendLock) {
          const at = now();
          let acquired: "acquired" | "draft_locked";
          try {
            acquired = await options.state.acquireSendLock({
              sessionId,
              turnId: turn.turnId,
              principalId: turn.principalId,
              brainId: options.brainId,
              account,
              cardId,
              draftId: prepared.sendLock,
              hostEpoch,
              createdAt: at,
              expiresAt: at + 24 * 60 * 60_000,
            });
          } catch (cause) {
            // The lock may have committed with its reply lost: release this card's own row so the draft is not wedged.
            await cleanup("Google card lock release", () =>
              options.state.releaseSendLock(sessionId, cardId),
            );
            throw cause;
          }
          if (acquired !== "acquired")
            return await refused(writeError("draft_locked", "draft_locked"));
          sendLocked = true;
        }
        held();
        held = undefined;
        let answer: PermissionDecision,
          releaseFailure: GoogleError | null = null;
        try {
          answer = await ctx.requestPermission({
            kind: "google",
            toolUseId: cardId,
            toolName: ctx.toolName(call.tool),
            input: structuredClone(card),
            description: `Approve this ${decision.effect} Google change exactly as shown, once.`,
          });
        } finally {
          try {
            // Keep the draft locked until this account is serialized again.
            // Never hold the account lock while waiting for the card answer.
            held = await lock.acquire(account, { signal: ctx.signal });
          } finally {
            if (sendLocked) {
              try {
                await options.state.releaseSendLock(sessionId, cardId, true);
              } catch (cause) {
                report(`Google card lock release failed: ${String(cause)}`);
                releaseFailure =
                  cause instanceof Error && cause.message === "Google send card lost its live lock"
                    ? error(
                        "card_lock_expired",
                        "This approval card expired or lost its lock. Make a new request; nothing was changed.",
                        "unavailable",
                      )
                    : stateUnavailable;
                retryCleanup("Google card lock release", () =>
                  options.state.releaseSendLock(sessionId, cardId),
                );
              }
              sendLocked = false;
            }
          }
        }
        if (releaseFailure) return await refused(releaseFailure);
        const edited =
          answer.behavior === "allow" &&
          answer.updatedInput !== undefined &&
          canonical(answer.updatedInput) !== canonical(card);
        shownCard = { answer: answer.behavior === "allow" ? "allow" : "deny", edited };
        if (answer.behavior !== "allow" || edited)
          return await refused(
            error(
              edited ? "edited" : "declined",
              "This Google change was declined; nothing was changed.",
              "approval_declined",
            ),
            "declined",
          );
        if (
          (answer.always && !card.offers.allow_always) ||
          (answer.forSession && !card.offers.allow_for_session) ||
          (answer.always && answer.forSession)
        )
          return await refused(
            error(
              "standing_choice_unavailable",
              "This standing choice is not offered by this card; nothing was changed.",
              "approval_declined",
            ),
            "declined",
          );
        grant = answer.always ? "always" : answer.forSession ? "session" : undefined;
        failure = live();
        if (failure) return await refused(failure);
        // This card's own send lock was released under the account lock.
        // An older save/delete card must still respect another send's lock.
        if (draft && options.isDraftLocked(account, draft, hostEpoch, now()))
          return await refused(writeError("draft_locked", "draft_locked"));
        // The connection may have lost the write scope, or changed, while the card was open: read it again before any further read.
        const rescoped = await options.resolveAccount(alias);
        if (!rescoped.ok) return await refused(rescoped.error);
        if (rescoped.value !== account)
          return await refused(
            error(
              "account_changed",
              "The Google account changed; call again for a fresh decision.",
              "unavailable",
            ),
          );
        // The re-preparation's reads are Google requests too, on routing as it reads now.
        const again = await turn.routing("google");
        failure = live();
        if (failure) return await refused(failure);
        const reread = beforePreReads(again ?? "allowed");
        if (reread) return await refused(reread.error);
        phase("reprepare");
        const refreshed = await prepare();
        if (preparedKey(refreshed) !== preparedKey(prepared))
          return await refused(
            error(
              "prepared_changed",
              "The prepared change no longer matches the approved card; call again.",
            ),
          );
        prepared = refreshed;
      } else admission = decision.admission;
      // Fresh routing and safety under the account lock, immediately before recording.
      const safetyBeforeRouting = ctx.safety();
      const freshRouting = await turn.routing("google");
      failure = live();
      if (failure) return await refused(failure);
      if (!sameSafetyAdmission(safetyBeforeRouting, ctx.safety())) return await refused(stale);
      if (admission !== "card") {
        decision = decide(freshRouting ?? "allowed");
        if (decision.outcome !== "admitted")
          return await refused(decision.outcome === "refused" ? decision.error : stale);
        admission = decision.admission;
      }
      // The decision function never admits an irreversible write without its card; never record or send one that way.
      if (decision.effect !== "reversible" && admission !== "card")
        return await refused(
          error(
            "card_required",
            "An irreversible Google change needs its exact card; nothing was changed.",
          ),
        );
      const dispatchSafety = ctx.safety();
      if (!(await record(admission === "card" ? "approved" : "allowed"))) {
        // The commit may have landed with its reply lost; nothing will dispatch, so nothing can need its inverse.
        if (inverseId) {
          const id = inverseId;
          await cleanup("Google undispatched inverse withdrawal", () =>
            options.state.withdrawInverse(sessionId, id),
          );
        }
        // Best effort: if the admission did land, the refusal that follows it lands too. Nothing dispatches either way.
        await record("refused");
        return refuse(recordingUnavailable);
      }
      committedInverse = inverseId;
      // Persist only a checked, unedited screen answer, after the decision committed.
      failure = live();
      if (failure) return await withdraw(failure);
      if (admission === "session_allowance") {
        try {
          reserved = await options.allowances.reserve(
            allowanceContext(),
            operation,
            decision.entities,
            decision.items!,
          );
        } catch (cause) {
          storageFailure("session_allowances", "reserve", cause);
          throw cause;
        }
      }
      // Re-read under the account lock before keeping any standing choice.
      const latestIdentity = await options.resolveAccount(alias);
      if (!latestIdentity.ok) return await withdraw(latestIdentity.error);
      if (latestIdentity.value !== account)
        return await withdraw(
          error(
            "account_changed",
            "The Google account changed; call again for a fresh decision.",
            "unavailable",
          ),
        );
      failure = live();
      if (failure) return await withdraw(failure);
      try {
        if (grant === "always")
          options.ledger().remember(approvalScope(), operation, decision.entities, now());
        if (grant === "session")
          await options.allowances.grant(allowanceContext(), operation, decision.entities, cardId);
      } catch (cause) {
        storageFailure(
          grant === "always" ? "remembered_approvals" : "session_allowances",
          "grant",
          cause,
        );
        if (grant === "session") {
          const finishWithdrawal = options.allowances.withdraw(cardId);
          await cleanup("Google unkept session grant withdrawal", async () => {
            await options.allowances.revoke(sessionId, turn.principalId, options.brainId, cardId);
            finishWithdrawal();
          });
        }
        standingChoiceNotKept = true; // The exact card still authorizes this one call.
      }
      // Session grants await the writer; close that wait with another identity read.
      if (grant === "session") {
        const confirmed = await options.resolveAccount(alias);
        if (!confirmed.ok || confirmed.value !== account) {
          const finishWithdrawal = options.allowances.withdraw(cardId);
          await cleanup("Google changed-account session grant withdrawal", async () => {
            await options.allowances.revoke(sessionId, turn.principalId, options.brainId, cardId);
            finishWithdrawal();
          });
          return await withdraw(
            confirmed.ok
              ? error(
                  "account_changed",
                  "The Google account changed; call again for a fresh decision.",
                  "unavailable",
                )
              : confirmed.error,
          );
        }
      }
      let finalError: GoogleError | null = null,
        settled = false,
        checked = false;
      const allowed = prepared.dispatches === undefined ? 1 : prepared.dispatches;
      // Each dispatch acts on one item: a write can never dispatch more calls than the items it was decided for.
      if (
        !Number.isSafeInteger(allowed) ||
        allowed < 0 ||
        allowed > Math.max(1, decision.items ?? 0)
      )
        return await withdraw(
          error(
            "state_unavailable",
            "Google write preparation or state failed; nothing was changed.",
            "unavailable",
          ),
        );
      /** The live re-check every dispatch and every confirmation answer passes. */
      const current = (): GoogleError | null => {
        // A transport that kept the callback past its own answer can never dispatch late.
        if (settled)
          return error(
            "admission_closed",
            "This Google change's admission closed when its call ended; nothing was changed.",
          );
        let failure = live();
        if (!failure && !sameSafetyAdmission(dispatchSafety, ctx.safety())) failure = stale;
        if (!failure && admission !== "card") {
          const now = decide(ctx.routingNow());
          if (now.outcome !== "admitted") failure = now.outcome === "refused" ? now.error : stale;
          else if (now.admission !== admission) failure = stale;
        }
        return failure;
      };
      const finalAdmission = (): GoogleError | null => {
        if (dispatches >= allowed)
          return error("already_dispatched", "This Google change already used its admission.");
        finalError = current();
        if (finalError) return finalError;
        // Each card-less dispatch charges its one item to the turn, and this call's later checks discount it.
        if (admission !== "card") {
          counts.set(surface, (counts.get(surface) ?? 0) + 1);
          charged++;
        }
        dispatches++;
        dispatched = true;
        callHooks?.dispatched?.(true);
        return null;
      };
      const hooks: GoogleWriteHooks = {
        // A write that needs no request still passes the live checks once, and charges nothing.
        check: () => {
          if (allowed !== 0 || checked || settled)
            return error(
              "check_not_admitted",
              "This Google change has no admission without a dispatch; nothing was changed.",
            );
          finalError = current();
          if (finalError) return finalError;
          checked = true;
          return null;
        },
        // Only this call's own prepared modify inverse records a change, and only while the call runs.
        changed: async (messageId) => {
          if (settled || !dispatched || operation !== "gmail.modify" || !inverseId)
            throw new Error("No prepared modify inverse records this change");
          await options.state.recordInverseChange(sessionId, inverseId, messageId);
        },
        ...googleWriteConfirmations({
          state: () => ({ admission, card: shownCard }),
          audit,
          current: () =>
            dispatched
              ? current()
              : error("missing_admission", "The prepared write did not reach final admission."),
        }),
      };
      // No retries. The concrete operation owns the last synchronous check before each request.
      let outcome: Awaited<ReturnType<PreparedGoogleWrite["execute"]>>;
      phase("execute");
      try {
        outcome = await prepared.execute(finalAdmission, hooks);
      } finally {
        settled = true;
        phase("settled");
      }
      if (finalError && dispatches === 0) return await withdraw(finalError);
      if (!outcome.ok && outcome.notDispatched) {
        dispatched = false;
        callHooks?.dispatched?.(false);
        // Nothing left: a transport cancellation is the turn's end before dispatch, never Google's failure (#5521).
        return await withdraw(unsentCancellation(outcome.error) ? cancelled : outcome.error);
      }
      if (!dispatched && !(checked && outcome.ok))
        return await withdraw(
          error("missing_admission", "The prepared write did not reach final admission."),
        );
      if (!outcome.ok && outcome.partial) {
        // A modify that stopped at a failed call keeps the inverses it earned and only those.
        const partial = outcome.partial;
        if (inverseId && partial.inverse) {
          const id = inverseId;
          try {
            await options.state.narrowInverse(sessionId, id, partial.inverse);
          } catch (cause) {
            report(`Google partial inverse not kept: ${String(cause)}`);
            await cleanup("Google inverse unknown marking", () =>
              options.state.markInverseUnknown(sessionId, id),
            );
          }
        }
        // Unknown only when the failed call may have run; one that never ran leaves its message unchanged.
        const ambiguous =
          partial.result.unknown_message_ids.length > 0 &&
          (outcome.error.code === "outcome_unknown" || outcome.error.code === "upstream_error");
        // A call the turn's end stopped before it left answers the engine's cancellation, after what changed (#5521).
        const failure = ambiguous
          ? writeError("outcome_unknown", outcome.error.reason ?? "dispatch_failed")
          : unsentCancellation(outcome.error)
            ? partial.result.changed_message_ids.length > 0
              ? cancelledAfterChanges
              : cancelled
            : outcome.error;
        return {
          ok: false,
          tool: call.tool,
          error: failure,
          partial: partial.result,
        } as Refusal as GoogleToolResult;
      }
      if (!outcome.ok) {
        // A draft Google answered with but could not be verified stays a known target, never executable.
        const known = operation === "gmail.draft.save" ? outcome.unverified : undefined;
        if (inverseId) {
          const id = inverseId;
          await cleanup("Google inverse unknown marking", () =>
            known
              ? options.state.markInverseUnverified(sessionId, id, known.id)
              : options.state.markInverseUnknown(sessionId, id),
          );
        }
        // A send factory owns every answer after dispatch: a failure proven
        // pre-request keeps its own, even if the turn was cancelled meanwhile,
        // and anything else already says the bytes stay pending.
        if (operation === "gmail.draft.send") return refuse(outcome.error);
        const ambiguous =
          outcome.error.code === "outcome_unknown" ||
          outcome.error.code === "upstream_error" ||
          ctx.signal.aborted;
        const failure = ambiguous
          ? writeError("outcome_unknown", outcome.error.reason ?? "dispatch_failed")
          : outcome.error;
        return known
          ? {
              ok: false,
              tool: call.tool as "brain_google_gmail_draft",
              error: failure,
              draft_id: known.id,
            }
          : refuse(failure);
      }
      const result = GOOGLE_WRITE_SUCCESS_SCHEMA.parse({
        ok: true,
        tool: call.tool,
        operation,
        effect: decision.effect,
        admission,
        result: outcome.result,
        ...(standingChoiceNotKept ? { standingChoice: "not_kept" } : {}),
      });
      if (inverseId) {
        const id = inverseId;
        try {
          await options.state.confirmInverse(sessionId, id, outcome.inverseResult);
        } catch (cause) {
          // A confirmation can commit before its reply is lost: a row read back confirmed is the success it is,
          // a draft's with its fingerprint. Any other state, or a failed read, takes the fallback below (#5592).
          if (
            await Promise.resolve()
              .then(() => options.state.inverseState(sessionId, id))
              .then(
                (state) => state === "confirmed",
                () => false,
              )
          )
            return result;
          // A write that sent nothing (a modify whose messages already held the change) withdraws as before.
          if (!dispatched) throw cause;
          // Google confirmed the change; only its undo record failed, which is no ambiguity about the write (#5577).
          // The record stays, never executable, with what Google confirmed: every changed message, the last one's
          // record included if that failed too (#5592), or the draft's id.
          report(`Google inverse not confirmed: ${String(cause)}`);
          const draftId =
            result.operation === "gmail.draft.save" ? result.result.draft_id : undefined;
          const changed = result.operation === "gmail.modify" ? result.result.message_ids : [];
          await cleanup("Google inverse unknown marking", () =>
            draftId
              ? options.state.markInverseUnverified(sessionId, id, draftId)
              : options.state.markInverseUnknown(sessionId, id, changed),
          );
          return draftId
            ? {
                ok: false,
                tool: call.tool as "brain_google_gmail_draft",
                error: unrecordedChange,
                draft_id: draftId,
              }
            : refuse(unrecordedChange);
        }
      }
      return result;
    } catch (cause) {
      report(`Google write failed: ${String(cause)}`);
      if (dispatched) {
        if (inverseId) {
          const id = inverseId;
          await cleanup("Google inverse unknown marking", () =>
            options.state.markInverseUnknown(sessionId, id),
          );
        }
        // A send's bytes stay pending: never suggest trying them again.
        return refuse(googleWriteOutcomeUnknown(operation, "dispatch_failed"));
      }
      return await withdraw(
        ctx.signal.aborted
          ? cancelled
          : cause instanceof GooglePreparationError
            ? cause.error
            : error(
                "state_unavailable",
                "Google write preparation or state failed; nothing was changed.",
                "unavailable",
              ),
      );
    } finally {
      phase("settled");
      releaseAlias?.();
      held?.();
    }
  };
  return Object.assign(write, {
    close: () => {
      closed = true;
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
    },
    /** The account lock every write holds while it pre-reads, records and dispatches: an undo (#4217) holds it too. */
    accountLock: (account: string, opts: { signal?: AbortSignal; timeoutMs?: number }) =>
      lock.acquire(account, opts),
  });
}
