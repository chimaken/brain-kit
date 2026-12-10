/**
 * Undo of a reversible Gmail write from the turn journal (#4217, plan §7).
 *
 * The owner asks, on screen, to run one recorded inverse. Undo is an owner
 * action, not a model's: nothing it reads or writes returns to a model, so it
 * raises no approval card and passes no training gate. The owner's Undo click
 * is the consent for exactly that undo: when Google asks to confirm the
 * undo's own write (the same tool and arguments the undo sends), Allow once
 * answers it, once (`googleUndoConfirmations`); when Google asks to approve a
 * precondition read of the undo's own targets, Allow once answers it, once
 * each (`answerUndoRead`). Anything else Google asks during the undo is
 * declined. It passes, in order:
 *
 * 1. Owner authority: the same owner check as every Google owner route.
 * 2. The inverse: in this chat and brain, `confirmed`, unexpired and unused.
 *    An `unknown` one, expired or not, refuses and lists what may have
 *    changed; a used, running or expired one refuses; a draft create's
 *    refuses because Google's Gmail MCP server cannot delete a draft.
 *    One call then claims it (`claimInverseUndo`): of two concurrent
 *    requests exactly one runs.
 * 3. Google admitted through the credential and transport the model's writes
 *    use: the host's `resolveAccount` (which refuses a connection without the
 *    Gmail write scope, #5518) and its MCP client (`transportFor`,
 *    `./host.ts`), under the write engine's account lock.
 * 4. The account still the inverse's account.
 * 5. The current policy's write scope for the inverse's operation: the undo
 *    is decided as the write it is (a modify of exactly those messages, or a
 *    draft update sending the snapshot back), before its reads and again
 *    with what they found (hidden labels included). An `ask` mode, or a class
 *    a card would show, is met by the owner's own request; a `deny` refuses.
 *
 * Then it reads the precondition through the same transport
 * (`prepareGmailUndo`), refusing and saying what changed when it fails, marks
 * itself as dispatching, durably, and runs the inverse once. Each request it
 * sends, every read's and every answer to Google included, passes the live
 * checks synchronously at its final admission (`admitUndoRead` for reads, the
 * write hooks' `admit` and `answer` for writes): once they fail, nothing
 * further leaves, and a read they stopped ends the undo as a revoked one
 * before its write does. It settles
 * the inverse as used: `undone`, or `unknown` when a request that may have run
 * lost its answer (never done, #5577 discipline). One that sent nothing that
 * can have run gives the inverse back as it was.
 *
 * The used row is kept, without its snapshot, until it expires, so the
 * journal can say the change was undone rather than show nothing: the record
 * holds ids only. The host records every request as a `google_call` audit
 * line (`tool` `gmail_undo`, `actor` `user`).
 */
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  GMAIL_UNDO_CONFIRMATION_DECLINED,
  gmailHiddenLabels,
  gmailUndoCall,
  prepareGmailUndo,
  type GmailPreparedUndo,
  type GmailUndoTarget,
  type GoogleMcpClient,
  type McpApproval,
  type McpInput,
  type McpReadOperation,
  type McpWriteConfirmation,
  type McpWriteHooks,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  decideGoogleCall,
  decideGoogleCallBeforePreReads,
  GooglePreparationError,
  type GoogleDecisionFacts,
  type GoogleError,
  type GooglePolicy,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleCallAudit } from "./host.js";
import type { GoogleReadApprovalAudit } from "./read-approvals.js";
import type { createGoogleStateWrites, GoogleUndoSettlement } from "./state-writes.js";

/** Why an inverse offers no Undo now. */
const GOOGLE_UNDO_REASONS = [
  "undo_running",
  "undone",
  "undone_partly",
  "outcome_unknown",
  "undo_outcome_unknown",
  "expired",
  "write_in_progress",
  "draft_cannot_be_deleted",
  "undo_would_clear",
  "snapshot_not_restorable",
  "nothing_to_undo",
  "record_unreadable",
] as const;
type GoogleUndoReason = (typeof GOOGLE_UNDO_REASONS)[number];

/** One recorded inverse of this chat, for the owner's journal. */
interface GoogleUndoEntry {
  inverseId: string;
  /** The write it reverses: the journal row's `callId`. */
  callId: string;
  turnId: string;
  operation: string;
  createdAt: number;
  expiresAt: number;
  /** Whether Undo runs now, and why not when it does not. */
  undo: { available: boolean; reason: GoogleUndoReason | null };
}

/** A write, or an undo, whose outcome is unknown: what may have changed. */
interface GoogleUnknownChange {
  inverseId: string;
  callId: string;
  turnId: string;
  operation: string;
  /** `write`: the change's own outcome is unknown; `undo`: an undo of it may have run. */
  cause: "write" | "undo";
  /** Past its seven days: kept as the record, never executable (#5577). */
  expired: boolean;
  messageIds: string[];
  draftIds: string[];
  /** A draft create Google may have run without its id coming back: a draft may exist that cannot be named. */
  unnamedDraft: boolean;
  /** Messages and drafts, the unnamed one included. */
  count: number;
}

export interface GoogleUndoListing {
  inverses: GoogleUndoEntry[];
  /** The newest 1,000 are listed; more remain. */
  truncated: boolean;
  /** Every unknown change of the chat, expired ones included, until its chat is deleted or disconnect purges it. */
  unknown: { count: number; changes: GoogleUnknownChange[] };
}

export type GoogleUndoResult =
  | { ok: true; inverseId: string; operation: string; restored: string[] }
  | {
      ok: false;
      inverseId: string;
      error: GoogleError;
      /** Reached Google, then stopped: what it restored and what it left. The inverse is used. */
      partial?: { restored: string[]; unchanged: string[] };
      /** The outcome is unknown, the change's or this undo's: what may have changed. */
      mayHaveChanged?: GoogleUnknownChange;
    };

interface InverseRow {
  inverse_id: string;
  call_id: string;
  turn_id: string;
  account_identity: string;
  operation: string;
  state: string;
  inverse_json: string;
  snapshot: Uint8Array | null;
  created_at: number;
  expires_at: number;
}

const COLUMNS =
  "inverse_id,call_id,turn_id,account_identity,operation,state,inverse_json,snapshot,created_at,expires_at";

/** Reads this chat's inverses; never a write. */
export function createGoogleInverseReader(db: Database) {
  return {
    row: (sessionId: string, brainId: string, inverseId: string) =>
      db
        .query(
          `SELECT ${COLUMNS} FROM google_inverses WHERE session_id=? AND brain_id=? AND inverse_id=?`,
        )
        .get(sessionId, brainId, inverseId) as InverseRow | null,
    /** The newest `limit` + 1, and every unknown one. */
    rows: (sessionId: string, brainId: string, limit: number) => ({
      recent: db
        .query(
          `SELECT ${COLUMNS} FROM google_inverses WHERE session_id=? AND brain_id=? ORDER BY decision_event_id DESC LIMIT ?`,
        )
        .all(sessionId, brainId, limit + 1) as InverseRow[],
      unknown: db
        .query(
          `SELECT ${COLUMNS} FROM google_inverses WHERE session_id=? AND brain_id=? AND state='unknown' ORDER BY decision_event_id`,
        )
        .all(sessionId, brainId) as InverseRow[],
    }),
  };
}
export type GoogleInverseReader = ReturnType<typeof createGoogleInverseReader>;

const ids = z.array(z.string().min(1).max(2048)).max(25);
const modifyInverse = z.looseObject({
  kind: z.literal("gmail.modify"),
  changes: z
    .array(
      z.looseObject({
        message_id: z.string().min(1).max(2048),
        add_label_ids: ids,
        remove_label_ids: ids,
      }),
    )
    .max(25),
  unknown_message_ids: ids.optional(),
});
const draftInverse = z.looseObject({
  kind: z.enum(["gmail.draft.delete", "gmail.draft.restore"]),
  draft_id: z.string().max(2048).optional(),
  created_by_brain_kit: z.boolean().optional(),
  undo_unavailable: z
    .looseObject({ reason: z.enum(["undo_would_clear", "snapshot_not_restorable"]) })
    .optional(),
  result: z
    .looseObject({ id: z.string().max(2048).optional(), fingerprint: z.string().optional() })
    .optional(),
});
const snapshotSchema = z.strictObject({
  to: z.array(z.string()).max(50),
  cc: z.array(z.string()).max(50),
  bcc: z.array(z.string()).max(50),
  subject: z.string(),
  body: z.string(),
});
const undoRecord = z.looseObject({
  outcome: z.enum(["done", "unknown"]).optional(),
  partial: z.boolean().optional(),
});

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

/** What a confirmed inverse would run, or why it cannot. */
function targetOf(row: InverseRow): { target: GmailUndoTarget } | { reason: GoogleUndoReason } {
  const inverse = parse(row.inverse_json);
  if (row.operation === "gmail.modify") {
    const parsed = modifyInverse.safeParse(inverse);
    if (!parsed.success) return { reason: "record_unreadable" };
    if (parsed.data.changes.length === 0) return { reason: "nothing_to_undo" };
    return {
      target: {
        kind: "gmail.modify",
        changes: parsed.data.changes.map((change) => ({
          message_id: change.message_id,
          add_label_ids: [...change.add_label_ids],
          remove_label_ids: [...change.remove_label_ids],
        })),
      },
    };
  }
  if (row.operation === "gmail.draft.save") {
    const parsed = draftInverse.safeParse(inverse);
    if (!parsed.success) return { reason: "record_unreadable" };
    if (parsed.data.kind === "gmail.draft.delete") return { reason: "draft_cannot_be_deleted" };
    if (parsed.data.undo_unavailable) return { reason: parsed.data.undo_unavailable.reason };
    if (row.snapshot === null) return { reason: "snapshot_not_restorable" };
    const snapshot = snapshotSchema.safeParse(parse(new TextDecoder().decode(row.snapshot)));
    const { draft_id: draftId, result } = parsed.data;
    if (
      !snapshot.success ||
      !draftId ||
      result?.id !== draftId ||
      typeof result.fingerprint !== "string"
    )
      return { reason: "record_unreadable" };
    return {
      target: {
        kind: "gmail.draft.restore",
        draft_id: draftId,
        created_by_brain_kit: parsed.data.created_by_brain_kit === true,
        fingerprint: result.fingerprint,
        snapshot: snapshot.data,
      },
    };
  }
  return { reason: "record_unreadable" };
}

/** Whether the inverse's undo runs now, and why not. */
function availability(
  row: InverseRow,
  now: number,
): { target: GmailUndoTarget } | { reason: GoogleUndoReason } {
  const undo = undoRecord.safeParse((parse(row.inverse_json) as { undo?: unknown } | null)?.undo);
  switch (row.state) {
    case "unknown":
      return {
        reason:
          undo.success && undo.data.outcome === "unknown"
            ? "undo_outcome_unknown"
            : "outcome_unknown",
      };
    case "undoing":
      return { reason: "undo_running" };
    case "undone":
      return { reason: undo.success && undo.data.partial ? "undone_partly" : "undone" };
    case "prepared":
      return { reason: "write_in_progress" };
    case "confirmed": {
      const target = targetOf(row);
      // A permanent reason says more than expiry does.
      if ("reason" in target) return target;
      return row.expires_at <= now ? { reason: "expired" } : target;
    }
    default:
      return { reason: "record_unreadable" };
  }
}

/** What an unknown change may have touched: every message its record names, and its draft. */
function unknownChange(row: InverseRow, now: number): GoogleUnknownChange {
  const inverse = parse(row.inverse_json) as { undo?: unknown } | null;
  const undo = undoRecord.safeParse(inverse?.undo);
  let messageIds: string[] = [],
    draftIds: string[] = [],
    unnamedDraft = false;
  if (row.operation === "gmail.modify") {
    const parsed = modifyInverse.safeParse(inverse);
    if (parsed.success)
      messageIds = sorted([
        ...parsed.data.changes.map((change) => change.message_id),
        ...(parsed.data.unknown_message_ids ?? []),
      ]);
  } else if (row.operation === "gmail.draft.save") {
    const parsed = draftInverse.safeParse(inverse);
    if (parsed.success) {
      draftIds = sorted(
        [parsed.data.draft_id, parsed.data.result?.id].filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        ),
      );
      unnamedDraft = parsed.data.kind === "gmail.draft.delete" && draftIds.length === 0;
    }
  }
  return {
    inverseId: row.inverse_id,
    callId: row.call_id,
    turnId: row.turn_id,
    operation: row.operation,
    cause: undo.success && undo.data.outcome === "unknown" ? "undo" : "write",
    expired: row.expires_at <= now,
    messageIds,
    draftIds,
    unnamedDraft,
    count: messageIds.length + draftIds.length + (unnamedDraft ? 1 : 0),
  };
}

const refusal = (
  reason: string,
  message: string,
  code: GoogleError["code"] = "policy_denied",
): GoogleError => ({ code, reason, message });
/** What a refusal of an undo that has none says. */
const REASON_ERRORS: Record<GoogleUndoReason, GoogleError> = {
  undo_running: refusal(
    "undo_running",
    "An undo of this change is already running. Nothing else was changed.",
  ),
  undone: refusal("undone", "This change was already undone. Nothing was changed."),
  undone_partly: refusal(
    "undone_partly",
    "This change was already undone as far as Gmail allowed, and an undo runs only once. Nothing was changed.",
  ),
  outcome_unknown: refusal(
    "outcome_unknown",
    "Whether this change happened is unknown, so it has no undo. Check the messages and drafts it names in Gmail. Nothing was changed.",
  ),
  undo_outcome_unknown: refusal(
    "undo_outcome_unknown",
    "An earlier undo of this change may have run, and an undo runs only once. Check the messages and drafts it names in Gmail. Nothing was changed.",
  ),
  expired: refusal(
    "expired",
    "This change's undo expired: an undo lasts seven days. Nothing was changed.",
  ),
  write_in_progress: refusal(
    "write_in_progress",
    "This change has not settled yet; its undo is available once it has. Nothing was changed.",
  ),
  draft_cannot_be_deleted: refusal(
    "draft_cannot_be_deleted",
    "A new draft cannot be undone: Gmail gives Brain no way to delete a draft. Delete it in Gmail if you do not want it. Nothing was changed.",
  ),
  undo_would_clear: refusal(
    "undo_would_clear",
    "This update filled a draft field that was empty, and Gmail cannot empty it again, so it cannot be undone. Nothing was changed.",
  ),
  snapshot_not_restorable: refusal(
    "snapshot_not_restorable",
    "Gmail would not take this draft's earlier text back, so this update cannot be undone. Nothing was changed.",
  ),
  nothing_to_undo: refusal(
    "nothing_to_undo",
    "This change changed nothing in Gmail, so there is nothing to undo. Nothing was changed.",
  ),
  record_unreadable: refusal(
    "record_unreadable",
    "This change's undo record cannot be read, so it cannot run. Nothing was changed.",
    "unavailable",
  ),
};
const NOT_OWNER = refusal("not_owner", "Undo is the brain's owner's only. Nothing was changed.");
const NO_SUCH_UNDO = refusal(
  "no_such_undo",
  "This chat has no such undo. Nothing was changed.",
  "not_found",
);
const STATE_UNAVAILABLE = refusal(
  "state_unavailable",
  "Google write state is unavailable, so the undo did not run. Nothing was changed.",
  "unavailable",
);
const ACCOUNT_CHANGED = refusal(
  "account_changed",
  "The connected Google account is not the one this change was made in, so its undo cannot run. Nothing was changed.",
  "unavailable",
);
const ACCOUNT_BUSY = refusal(
  "account_busy",
  "Another Gmail change on this account is still running. Try the undo again in a moment. Nothing was changed.",
  "unavailable",
);
const POLICY_CHANGED = refusal(
  "policy_changed",
  "The Google policy changed while the undo was being checked. Nothing was changed; try again.",
);
const ADMISSION_CLOSED = refusal(
  "admission_closed",
  "This undo's admission closed when it ended. Nothing was changed.",
);
const ALREADY_DISPATCHED = refusal("already_dispatched", "This undo already used its admission.");
const UNDO_UNKNOWN: GoogleError = {
  code: "outcome_unknown",
  reason: "undo_outcome_unknown",
  message:
    "The undo may or may not have run in Gmail. Check the messages and drafts it names before doing anything else; it will not run again.",
};
/** The host's disconnect stopped the undo before its write could leave (#5756). */
const UNDO_DISCONNECTED = refusal(
  "disconnected",
  "Google was disconnected on this host, so the undo did not run. Nothing was changed.",
  "unavailable",
);
const UNDO_UNRECORDED: GoogleError = {
  code: "recording_unavailable",
  reason: "recording_unavailable",
  message: "Gmail made this undo, but its record could not be kept. It will not run again.",
};

/** Sorted-key JSON: an equal policy compares equal whatever its key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

/** One confirmation Google asked for an undo's write, as the audit keeps it. */
type ConfirmationAudit = NonNullable<GoogleCallAudit["confirmations"]>[number];
/** One write request of an undo, as it sends it. */
type UndoRequest = GmailPreparedUndo["requests"][number];
/** At most this many confirmations are kept with one undo's audit: one per call of a modify's 25, and one asked again. */
const CONFIRMATIONS_AUDITED = 26;
const NO_PENDING_CONFIRMATION = refusal(
  "missing_confirmation",
  "No allowed confirmation is waiting for its answer. Nothing was changed.",
);

/**
 * Google's confirmation of an undo's writes (#4217): the owner's Undo click is
 * the consent for exactly the undo's own requests. Allow once goes only for
 * the request in flight, when Google names the same tool and the same
 * arguments the undo sent for it, at most once for that request, and only
 * while the live checks pass, again immediately before the answer leaves.
 * Anything else is declined, and the write does not run. Every request is
 * kept with the audit as metadata: `answeredBy: "undo"` once Allow once was
 * sent, otherwise `none` with why.
 */
export function googleUndoConfirmations(options: {
  /** The undo's own request in flight, by its dispatch, or null when none is. */
  current(): { index: number; request: UndoRequest } | null;
  /** The live checks; null lets the answer go. */
  live(): GoogleError | null;
  /** Where each confirmation is kept, at most 26. */
  audit: ConfirmationAudit[];
}): Pick<McpWriteHooks, "confirm" | "answer" | "unanswered" | "unsent"> {
  let pending: ConfirmationAudit | null = null;
  /** The dispatches an Allow once was decided for: each request is confirmed at most once. */
  const allowed = new Set<number>();
  const entry = (request: Pick<McpWriteConfirmation, "tool" | "choices">): ConfirmationAudit => {
    const item: ConfirmationAudit = {
      tool: request.tool,
      choices: request.choices.slice(0, 16).map((choice) => choice.slice(0, 128)),
      answeredBy: "none",
      choice: null,
      reason: null,
    };
    if (options.audit.length < CONFIRMATIONS_AUDITED) options.audit.push(item);
    return item;
  };
  const live = (): GoogleError | null => {
    try {
      return options.live();
    } catch {
      return STATE_UNAVAILABLE;
    }
  };
  return {
    confirm: (request) => {
      pending = null;
      const item = entry(request);
      const own = options.current();
      if (
        !own ||
        allowed.has(own.index) ||
        request.tool !== own.request.tool ||
        canonical(request.arguments) !== canonical(own.request.arguments)
      ) {
        item.reason = "not_undo_request";
        return GMAIL_UNDO_CONFIRMATION_DECLINED;
      }
      if (!request.choices.includes("ALLOW_ONCE")) {
        item.reason = "allow_once_not_offered";
        return GMAIL_UNDO_CONFIRMATION_DECLINED;
      }
      const failure = live();
      if (failure) {
        item.reason = failure.reason ?? failure.code;
        return failure;
      }
      // Decided, not yet sent: recorded as answered only once its last check passes.
      allowed.add(own.index);
      pending = item;
      return null;
    },
    answer: () => {
      const item = pending;
      pending = null;
      if (!item) return NO_PENDING_CONFIRMATION;
      const failure = live();
      if (failure) {
        item.reason = failure.reason ?? failure.code;
        return failure;
      }
      item.answeredBy = "undo";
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

/**
 * One undo's own reads (#4217): while it reads its precondition, the owner's
 * Undo click approves the precondition read of each of the undo's own targets
 * (the messages or the draft its inverse names, and a target's own thread,
 * which the precondition reads while the policy hides labels), once each.
 * Before and after, and for anything else, Google's approval is declined.
 * Nothing read this way reaches a model. Every request of every read the
 * undo sends, an approval's answer included, passes the undo's live checks
 * immediately before it leaves (`admitUndoRead`).
 */
export interface GoogleUndoReads {
  /** Open while the precondition is read: each read still approvable by its key, with how many times. */
  open: { remaining: Map<string, number> } | null;
  /** The undo's live checks, once it has them; until then no read of it leaves. */
  live: (() => GoogleError | null) | null;
  /** What stopped one of its reads at its final admission, the first time one did: the undo ends with it. */
  stopped: GoogleError | null;
}
export const googleUndoReads = (): GoogleUndoReads => ({ open: null, live: null, stopped: null });

/**
 * One read of an undo, as the host sends it: the approval answer decided for
 * it and not yet sent. The answer is recorded only once it leaves.
 */
export interface GoogleUndoRead {
  pending: GoogleReadApprovalAudit | null;
}
export const googleUndoRead = (): GoogleUndoRead => ({ pending: null });

const undoLive = (reads: GoogleUndoReads): GoogleError | null => {
  try {
    return reads.live ? reads.live() : STATE_UNAVAILABLE;
  } catch {
    return STATE_UNAVAILABLE;
  }
};

/** A read's identity as Google's approval names it: its operation, tool and every argument, key order aside. */
const readKey = (operation: string, tool: string, args: Readonly<Record<string, unknown>>) =>
  canonical([operation, tool, args]);
const count = (remaining: Map<string, number>, key: string) => {
  remaining.set(key, (remaining.get(key) ?? 0) + 1);
};

/**
 * Google's approval of one of an undo's reads (#4217): Allow once for a
 * precondition read of the undo's own target that is still approvable, while
 * the live checks pass; null declines. Each request is kept in the undo's
 * audit line; an Allow once decided for `read` is recorded as answered
 * (`answeredBy: "undo"`, the owner by the Undo click) only once it is sent
 * (`admitUndoRead`). Without the read it belongs to, nothing can send it, so
 * it is declined.
 */
export function answerUndoRead(
  reads: GoogleUndoReads,
  request: McpApproval,
  audit: GoogleReadApprovalAudit[],
  read: GoogleUndoRead | undefined,
): string | null {
  const entry: GoogleReadApprovalAudit = {
    tool: request.tool,
    answeredBy: "none",
    choice: null,
    reason: null,
  };
  audit.push(entry);
  const decline = (reason: string) => {
    entry.reason = reason;
    return null;
  };
  const open = reads.open;
  if (!open || !read) return decline("undo_reads_closed");
  const key = readKey(request.operation, request.tool, request.arguments);
  const left = open.remaining.get(key) ?? 0;
  if (left < 1) return decline("not_undo_target");
  if (!request.choices.includes("ALLOW_ONCE")) return decline("allow_once_not_offered");
  const failure = undoLive(reads);
  if (failure) return decline(failure.reason ?? failure.code);
  if (left === 1) open.remaining.delete(key);
  else open.remaining.set(key, left - 1);
  // Decided, not yet sent: its request still waits for its token.
  read.pending = entry;
  return "ALLOW_ONCE";
}

/**
 * The final admission of each request of an undo's read (#4217): called
 * synchronously immediately before the request leaves, after every wait, the
 * token included, for the read, its retry and its approval answer alike. It
 * passes the undo's live checks; one that fails stops the read, nothing is
 * sent, and the undo ends with it. An approval answer decided for the read is
 * recorded as answered here, as it leaves, or keeps what withheld it.
 */
export function admitUndoRead(reads: GoogleUndoReads, read: GoogleUndoRead): GoogleError | null {
  const answer = read.pending;
  read.pending = null;
  const failure = undoLive(reads);
  if (failure) {
    reads.stopped ??= failure;
    if (answer) answer.reason = failure.reason ?? failure.code;
    return failure;
  }
  if (answer) {
    answer.answeredBy = "undo";
    answer.choice = "ALLOW_ONCE";
  }
  return null;
}

/** A read that failed with an approval answer decided and never sent (its token failed, or it was cancelled): the answer keeps why. */
export function unsentUndoRead(read: GoogleUndoRead, failure: GoogleError): void {
  const answer = read.pending;
  read.pending = null;
  if (answer) answer.reason = failure.reason ?? failure.code;
}

/**
 * Opens an undo's reads for its precondition: the reads it makes of its own
 * targets, as `prepareGmailUndo` sends them, each approvable once: each
 * changed message (`MINIMAL`), or the updated draft (`FULL_CONTENT`). A
 * target's thread becomes approvable only once that target's own read names
 * it (`namingTargetThreads`).
 */
export function openUndoReads(reads: GoogleUndoReads, target: GmailUndoTarget): void {
  const remaining = new Map<string, number>();
  if (target.kind === "gmail.modify") {
    for (const change of target.changes)
      count(
        remaining,
        readKey("gmail.message.get", "get_message", {
          messageId: change.message_id,
          messageFormat: "MINIMAL",
        }),
      );
  } else
    count(
      remaining,
      readKey("gmail.draft.get", "get_draft", {
        draftId: target.draft_id,
        messageFormat: "FULL_CONTENT",
      }),
    );
  reads.open = { remaining };
}

/**
 * The undo's client: while labels are hidden, a target's own read names the
 * thread the precondition reads next, which becomes approvable once for that
 * read. Everything else passes through unchanged.
 */
function namingTargetThreads(
  client: GoogleMcpClient,
  reads: GoogleUndoReads,
  target: GmailUndoTarget,
  hidden: boolean,
): GoogleMcpClient {
  const isTarget = (operation: McpReadOperation, input: unknown): boolean => {
    const args = input as Record<string, unknown>;
    return target.kind === "gmail.modify"
      ? operation === "gmail.message.get" &&
          target.changes.some((change) => change.message_id === args.messageId)
      : operation === "gmail.draft.get" && args.draftId === target.draft_id;
  };
  return {
    start: (signal) => client.start(signal),
    write: (tool, input, signal, hooks) => client.write(tool, input, signal, hooks),
    async execute<O extends McpReadOperation>(
      operation: O,
      input: McpInput<O>,
      signal?: AbortSignal,
      hiddenLabels?: readonly string[],
      hooks?: Parameters<GoogleMcpClient["execute"]>[4],
    ) {
      const answer = await client.execute(operation, input, signal, hiddenLabels, hooks);
      const threadId = answer.ok ? (answer.value as { threadId?: unknown }).threadId : undefined;
      if (hidden && reads.open && typeof threadId === "string" && isTarget(operation, input))
        count(
          reads.open.remaining,
          readKey("gmail.thread.get", "get_thread", { threadId, messageFormat: "MINIMAL" }),
        );
      return answer;
    },
  };
}

interface GoogleUndoOptions {
  brainId: string;
  inverses: GoogleInverseReader;
  state: ReturnType<typeof createGoogleStateWrites>;
  /** Whether host start made Google writes ready. */
  ready(): boolean;
  /** The identity Gmail writes run as (`GoogleCredential.resolveAccount`): it refuses a connection without the write scope. */
  resolveAccount(
    alias: string,
  ): Promise<{ ok: true; value: string } | { ok: false; error: GoogleError }>;
  /** The host's current `google` policy block. */
  currentPolicy(): GooglePolicy | null | undefined;
  principal(principalId: string): GooglePrincipalKind;
  /** The account's MCP client, as the host's writes open it (`transportFor`, `./host.ts`). */
  transport(
    alias: string,
  ): Promise<{ ok: true; client: GoogleMcpClient } | { ok: false; error: GoogleError }>;
  /** The write engine's account lock. */
  accountLock(
    account: string,
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<() => void>;
  report(message: string): void;
  now(): number;
  /** How long an undo waits for the account's lock. Default 30 s. */
  lockTimeoutMs?: number;
}

export function createGoogleUndo(options: GoogleUndoOptions) {
  const { state, now } = options;
  const controllers = new Set<AbortController>();
  const retries = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;
  const report = (message: string) => {
    try {
      options.report(message);
    } catch {
      /* A failing log changes nothing. */
    }
  };
  /** Idempotent state cleanup only, never a Google request: retried with capped backoff until it lands or the host closes. */
  const cleanup = async (
    label: string,
    work: () => Promise<unknown>,
    delay = 1_000,
  ): Promise<void> => {
    try {
      await work();
    } catch (cause) {
      report(`${label} failed: ${String(cause)}`);
      if (closed) return;
      const timer = setTimeout(() => {
        retries.delete(timer);
        void cleanup(label, work, Math.min(30_000, delay * 2));
      }, delay);
      timer.unref?.();
      retries.add(timer);
    }
  };

  function list(sessionId: string): GoogleUndoListing {
    const at = now();
    const { recent, unknown } = options.inverses.rows(sessionId, options.brainId, 1000);
    const inverses = recent
      .slice(0, 1000)
      .reverse()
      .map((row): GoogleUndoEntry => {
        const verdict = availability(row, at);
        return {
          inverseId: row.inverse_id,
          callId: row.call_id,
          turnId: row.turn_id,
          operation: row.operation,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          undo:
            "reason" in verdict
              ? { available: false, reason: verdict.reason }
              : { available: true, reason: null },
        };
      });
    const changes = unknown.map((row) => unknownChange(row, at));
    return {
      inverses,
      truncated: recent.length > 1000,
      unknown: { count: changes.reduce((sum, change) => sum + change.count, 0), changes },
    };
  }

  /**
   * Runs one inverse for its owner. `audit` collects the audit line's
   * fields; the host records it whatever the answer. `reads` is this undo's
   * own (`googleUndoReads`): the host answers Google's read approvals within
   * the undo with it (`answerUndoRead`), and admits each request of each of
   * its reads with it (`admitUndoRead`); the undo opens it for approvals only
   * while it reads its precondition. `signal`: the host's disconnect fence
   * (#5756), which ends every read, write and wait of the undo; one it stops
   * before its write can have left refuses `disconnected`.
   */
  async function undo(
    principalId: string,
    sessionId: string,
    inverseId: string,
    audit: Partial<GoogleCallAudit>,
    reads: GoogleUndoReads = googleUndoReads(),
    signal?: AbortSignal,
  ): Promise<GoogleUndoResult> {
    const callId = randomUUID();
    Object.assign(audit, { callId, effect: "reversible", target: null });
    let dispatching = false;
    // Each refusal is its own copy: the shared constants above never reach a caller that could change them.
    const refuse = (
      error: GoogleError,
      extra: Pick<Extract<GoogleUndoResult, { ok: false }>, "partial" | "mayHaveChanged"> = {},
    ): GoogleUndoResult => ({
      ok: false,
      inverseId,
      error: { ...(signal?.aborted && !dispatching ? UNDO_DISCONNECTED : error) },
      ...extra,
    });
    let principal: GooglePrincipalKind = "none";
    try {
      principal = options.principal(principalId);
    } catch {
      /* Unknown is nobody. */
    }
    // 1. Owner authority, before anything is read.
    if (principal !== "owner") return refuse(NOT_OWNER);
    if (!options.ready()) return refuse(STATE_UNAVAILABLE);
    let row: InverseRow | null;
    try {
      row = options.inverses.row(sessionId, options.brainId, inverseId);
    } catch {
      return refuse(STATE_UNAVAILABLE);
    }
    if (!row) return refuse(NO_SUCH_UNDO);
    Object.assign(audit, { operation: row.operation, target: row.call_id });
    // 2. Only a confirmed, live, unused inverse runs.
    const verdict = availability(row, now());
    if ("reason" in verdict)
      return refuse(
        REASON_ERRORS[verdict.reason],
        row.state === "unknown" ? { mayHaveChanged: unknownChange(row, now()) } : {},
      );
    const target = verdict.target,
      expiresAt = row.expires_at,
      inverseAccount = row.account_identity;
    let claimed: boolean;
    try {
      claimed = await state.claimInverseUndo(sessionId, inverseId, callId);
    } catch (cause) {
      report(`Google undo claim failed: ${String(cause)}`);
      return refuse(STATE_UNAVAILABLE);
    }
    if (!claimed) {
      // Another undo claimed it, or it changed since it was read: say what it is now.
      let current: InverseRow | null = null;
      try {
        current = options.inverses.row(sessionId, options.brainId, inverseId);
      } catch {
        /* Unreadable: running is the safe answer. */
      }
      const again = current ? availability(current, now()) : null;
      return refuse(
        again && "reason" in again ? REASON_ERRORS[again.reason] : REASON_ERRORS.undo_running,
      );
    }
    const controller = new AbortController();
    controllers.add(controller);
    // The host's fence ends the undo's own signal, and with it every read, write and wait (#5756).
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) controller.abort();
    let release: (() => void) | undefined,
      settled = false;
    const free = () =>
      cleanup("Google undo release", () => state.releaseInverseUndo(sessionId, inverseId, callId));
    const settle = (outcome: GoogleUndoSettlement) =>
      state.settleInverseUndo(sessionId, inverseId, callId, outcome);
    const unknownAfter = (restored: string[], unchanged: string[], unknown: string[]) =>
      cleanup("Google undo unknown marking", () =>
        settle({ outcome: "unknown", restored, unchanged, unknown, partial: false }),
      );
    /** What an unknown undo may have changed, read back once it is recorded. */
    const mayHaveChanged = (): GoogleUnknownChange | undefined => {
      try {
        const stored = options.inverses.row(sessionId, options.brainId, inverseId);
        return stored ? unknownChange(stored, now()) : undefined;
      } catch {
        return undefined;
      }
    };
    try {
      const policy = options.currentPolicy();
      const alias = policy?.account ?? "";
      const facts: GoogleDecisionFacts = {
        principal,
        posture: "interactive",
        tainted: false,
        card_available: true,
        routing: "allowed",
        turn_reversible_items: 0,
        remembered_approvals: [],
        session_allowances: [],
      };
      const call = gmailUndoCall(target);
      // A policy that names no account, or no Google at all, cannot name the credential either: its own refusal says why.
      const unnamed = !alias ? decideGoogleCallBeforePreReads(policy, call, facts) : null;
      if (unnamed) {
        await free();
        return refuse(unnamed.error);
      }
      // 3. Google admitted through the credential the writes use, with its write scope.
      const identity = await options.resolveAccount(alias);
      if (!identity.ok) {
        await free();
        return refuse(identity.error);
      }
      // 4. The account the inverse was recorded in.
      if (identity.value !== inverseAccount) {
        await free();
        return refuse(ACCOUNT_CHANGED);
      }
      // 5. The policy's write scope, with every fact but what the reads give.
      const early = decideGoogleCallBeforePreReads(policy, call, facts);
      if (early) {
        await free();
        return refuse(early.error);
      }
      const policyHash = hash(policy);
      /** The live checks every request passes, synchronously, immediately before it leaves. */
      const live = (): GoogleError | null => {
        if (controller.signal.aborted) return STATE_UNAVAILABLE;
        try {
          if (options.principal(principalId) !== "owner") return NOT_OWNER;
        } catch {
          return NOT_OWNER;
        }
        if (!options.ready()) return STATE_UNAVAILABLE;
        if (now() >= expiresAt) return REASON_ERRORS.expired;
        try {
          if (hash(options.currentPolicy()) !== policyHash) return POLICY_CHANGED;
        } catch {
          return POLICY_CHANGED;
        }
        return null;
      };
      // Every read of this undo, and every answer to Google's approval of one, passes them as it leaves (`admitUndoRead`).
      reads.live = live;
      try {
        release = await options.accountLock(identity.value, {
          signal: controller.signal,
          timeoutMs: options.lockTimeoutMs ?? 30_000,
        });
      } catch {
        await free();
        return refuse(ACCOUNT_BUSY);
      }
      let failure = live();
      if (failure) {
        await free();
        return refuse(failure);
      }
      const opened = await options.transport(alias);
      if (!opened.ok) {
        await free();
        return refuse(opened.error);
      }
      const hiddenLabels = gmailHiddenLabels(policy!);
      let prepared: GmailPreparedUndo;
      // The owner's Undo click approves its own targets' precondition reads, once each, only while they are read.
      openUndoReads(reads, target);
      try {
        prepared = await prepareGmailUndo(
          {
            client: namingTargetThreads(opened.client, reads, target, hiddenLabels.length > 0),
            account: identity.value,
            hiddenLabels,
            signal: controller.signal,
          },
          target,
        );
      } catch (cause) {
        if (!(cause instanceof GooglePreparationError)) throw cause;
        await free();
        // A read its live checks stopped ends the undo as they would have before its write, whatever the reader made of the stop.
        return refuse(reads.stopped ?? cause.error);
      } finally {
        reads.open = null;
      }
      // The final decision, with the labels the reads found.
      const decision = decideGoogleCall(
        policy,
        { operation: call.operation, input: call.input, facts: prepared.classificationFacts },
        {
          ...facts,
          items: prepared.facts.items,
          target_label_ids: prepared.facts.target_label_ids,
        },
      );
      if (decision.outcome === "refused") {
        await free();
        return refuse(decision.error);
      }
      failure = live();
      if (failure) {
        await free();
        return refuse(failure);
      }
      // Durable before the first request: from here a process that stops leaves this undo unknown, never done.
      try {
        await state.markUndoDispatching(sessionId, inverseId, callId);
      } catch (cause) {
        report(`Google undo dispatch marking failed: ${String(cause)}`);
        await free();
        return refuse(STATE_UNAVAILABLE);
      }
      dispatching = true;
      let dispatches = 0;
      const confirmations: ConfirmationAudit[] = [];
      const hooks: McpWriteHooks = {
        admit: () => {
          if (settled) return ADMISSION_CLOSED;
          if (dispatches >= prepared.dispatches) return ALREADY_DISPATCHED;
          const refused = live();
          if (refused) return refused;
          dispatches++;
          return null;
        },
        // The owner's Undo click confirms exactly the request in flight, once: the one this dispatch sent.
        ...googleUndoConfirmations({
          live,
          audit: confirmations,
          current: () => {
            const request =
              settled || dispatches < 1 ? undefined : prepared.requests[dispatches - 1];
            return request ? { index: dispatches - 1, request } : null;
          },
        }),
      };
      let outcome: Awaited<ReturnType<GmailPreparedUndo["execute"]>>;
      try {
        outcome = await prepared.execute(hooks);
      } finally {
        settled = true;
        if (confirmations.length) audit.confirmations = confirmations;
      }
      if (!outcome.ok && outcome.state === "unchanged") {
        // Nothing that can have run: the inverse is offered again exactly as it was.
        dispatching = false;
        await free();
        return refuse(outcome.error);
      }
      if (!outcome.ok && outcome.state === "unknown") {
        await unknownAfter(outcome.restored, outcome.unchanged, outcome.unknown);
        return refuse(UNDO_UNKNOWN, { mayHaveChanged: mayHaveChanged() });
      }
      const partial = !outcome.ok;
      try {
        await settle({
          outcome: "done",
          restored: outcome.restored,
          unchanged: outcome.ok ? [] : outcome.unchanged,
          unknown: [],
          partial,
        });
      } catch (cause) {
        // Gmail confirmed it; only its record failed. It is kept unknown, never executable, never done.
        report(`Google undo not recorded: ${String(cause)}`);
        await unknownAfter(outcome.restored, outcome.ok ? [] : outcome.unchanged, []);
        return refuse(UNDO_UNRECORDED);
      }
      if (!outcome.ok)
        return refuse(outcome.error, {
          partial: { restored: outcome.restored, unchanged: outcome.unchanged },
        });
      return { ok: true, inverseId, operation: row.operation, restored: outcome.restored };
    } catch (cause) {
      report(`Google undo failed: ${String(cause)}`);
      if (dispatching) {
        await unknownAfter([], [], []);
        return refuse(UNDO_UNKNOWN, { mayHaveChanged: mayHaveChanged() });
      }
      await free();
      return refuse(STATE_UNAVAILABLE);
    } finally {
      settled = true;
      release?.();
      signal?.removeEventListener("abort", stop);
      controllers.delete(controller);
    }
  }

  return {
    list,
    undo,
    close: () => {
      closed = true;
      for (const controller of controllers) controller.abort();
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
    },
  };
}
