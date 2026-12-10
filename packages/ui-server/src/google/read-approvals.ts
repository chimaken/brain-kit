/** Google's read dialog is UI data only. It never becomes a model tool request. */
import { createHash, randomUUID } from "node:crypto";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import {
  googleAccountsMatch,
  type GoogleError,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_READ_APPROVAL_LIMITS as LIMITS,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_READ_ANSWER_SCHEMA,
  GOOGLE_READ_ANSWERED_SCHEMA,
  type GoogleReadApproval,
  type GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleAvailabilityStatus, GoogleCredential } from "./credential.js";
import type { GoogleToolsTurn } from "./host.js";
import type { GoogleReadGrantContext, GoogleReadGrants } from "./read-grants.js";
import { errorClass, type GoogleItemGaps } from "./read-items.js";

/**
 * What an approval needs of the read Google asks about: a turn's call, or the owner's message-body display route
 * (#5278), which has no turn, offers no card and so answers only with the chat's session grant.
 */
export type GoogleReadApprovalTurn = Pick<
  GoogleToolsTurn,
  | "turnId"
  | "sourceToolUseId"
  | "signal"
  | "principalId"
  | "sessionId"
  | "posture"
  | "policy"
  | "policyHash"
  | "requestPermission"
  | "isCurrent"
  | "toolName"
>;

/** `undo`: the owner's Undo click approved a precondition read of that undo's own target (#4217, `answerUndoRead` in `./undo.ts`). */
export interface GoogleReadApprovalAudit {
  tool: string;
  answeredBy: "card" | "grant" | "search" | "write" | "undo" | "none";
  choice: string | null;
  reason: string | null;
  /**
   * The answer `answeredBy` chose never left (#5576): its request was refused at its last check, or failed
   * before it. `choice` is then null, as nothing was sent, and `reason` says why.
   */
  withheld?: true;
}

/**
 * One read's requests as the host's client sends them (#5576). An allowing
 * answer the host chose for the read waits here for the request that carries
 * it: the answer went once that request passed its last check, and was
 * withheld if that check refused it or the read ended before the request
 * reached it (the call was cancelled, or its token failed). A read sends its
 * requests one at a time, so the first request to reach its check after an
 * answer is the one that carries it.
 */
export interface GoogleReadContinuation {
  /** An allowing answer was chosen for the read: `withhold` records it if its request does not leave. */
  served(withhold: (cause: GoogleError) => void): void;
  /** A request of the read reached its last check: null, it leaves; an error, it was refused there. */
  request(refusal: GoogleError | null): void;
  /** The read ended with `cause`: an answer still waiting never left, and one chosen after this never will. */
  ended(cause: GoogleError): void;
}
export function googleReadContinuation(): GoogleReadContinuation {
  let waiting: ((cause: GoogleError) => void) | null = null;
  let over: GoogleError | null = null;
  const settle = (cause: GoogleError | null) => {
    const withhold = waiting;
    waiting = null;
    if (withhold && cause) withhold(cause);
  };
  return {
    served(withhold) {
      if (over) withhold(over);
      else waiting = withhold;
    },
    request: settle,
    ended(cause) {
      over ??= cause;
      settle(cause);
    },
  };
}

/** A cause as the record and the audit carry it: the host's reason token, or its code when the reason is not one. */
const withheldReason = (cause: GoogleError) =>
  cause.reason !== null && /^[a-z0-9_]{1,64}$/.test(cause.reason) ? cause.reason : cause.code;

/**
 * One Gmail write call's own reads (#5517): the host keeps it with the call,
 * and the write engine moves it through the call's phases. Google may ask
 * approval for each read a write makes. The first preparation's reads are
 * answered as any read is, on the owner's card or under a session grant. The
 * host then answers Allow once for the write, without a card:
 *
 * - in the re-preparation after the card, a read that repeats one the first
 *   preparation had answered Allow once: the same operation, tool and
 *   arguments, under the same credential;
 * - after dispatch, the read-back of a draft this call's own write created or
 *   updated under the same credential, whose content the call's card or
 *   admission covered.
 *
 * Nothing else: a read of anything the first preparation did not read, a read
 * from another call, a read under another credential, and a read once the
 * call settled go to the owner.
 *
 * Every read the call's preparations send, and every approval answer that
 * completes one, first passes the engine's fact-free check (`beforeRead`,
 * #5519): {@link admitGoogleWriteRead}; and again at the request boundary,
 * after every transport wait (`atRequest`, #5563): {@link admitGoogleWriteRequest}.
 */
export interface GoogleWriteReads {
  phase: "prepare" | "reprepare" | "execute" | "settled";
  /** The credential the call's first read approval was asked under. */
  credential: string | null;
  /** The reads the first preparation had answered Allow once ({@link writeReadKey}). */
  readonly answered: Set<string>;
  /** The drafts this call's own write created or updated, by id, each with the credential ({@link googleCredentialKey}) that wrote it. */
  readonly written: Map<string, string>;
  /**
   * The write engine's check before each read its preparations send: live
   * authority, then what refuses the call whatever its pre-reads find, on the
   * turn's policy, posture and routing as they read now. Null lets the read go.
   */
  beforeRead?: () => Promise<GoogleError | null>;
  /**
   * The same check at the request boundary (#5563), synchronously: every part
   * of `beforeRead` the engine can read without waiting, as it reads now, and
   * routing as `beforeRead` last admitted it unless the turn's synchronous
   * reading of it has moved since. Null lets the request go.
   */
  atRequest?: () => GoogleError | null;
  /** The check's first refusal: every later read of the call's preparations refuses with it. */
  stopped: GoogleError | null;
}
export const googleWriteReads = (): GoogleWriteReads => ({
  phase: "prepare",
  credential: null,
  answered: new Set(),
  written: new Map(),
  stopped: null,
});

/** A read the write engine could not check: refused, never sent. */
const READ_UNCHECKED: GoogleError = {
  code: "unavailable",
  reason: "state_unavailable",
  message:
    "The host could not check this change before its next request to Google, so it stopped there.",
};
/** A read whose preparation ended before its request: refused, never sent. */
const PREPARATION_CLOSED: GoogleError = {
  code: "policy_denied",
  reason: "admission_closed",
  message: "This read's preparation ended before its request to Google, so it was not sent.",
};

/** Whether a phase is one of a write call's preparations. */
const preparing = (phase: GoogleWriteReads["phase"] | undefined) =>
  phase === "prepare" || phase === "reprepare";

/**
 * Whether a write call's preparation may send its next read, or answer
 * Google's approval of one (#5519): null lets it go. Outside a preparation
 * (no write call, or its execution and after) nothing is checked here: the
 * engine's final admission gates a dispatch. A preparation whose engine set
 * no check refuses, as does one whose check failed; the first refusal stops
 * every later read of the call.
 */
export async function admitGoogleWriteRead(
  write: GoogleWriteReads | undefined,
): Promise<GoogleError | null> {
  if (!write || !preparing(write.phase)) return null;
  if (!write.stopped) {
    const started = write.phase;
    let refusal: GoogleError | null;
    try {
      refusal = write.beforeRead ? await write.beforeRead() : READ_UNCHECKED;
    } catch {
      refusal = READ_UNCHECKED;
    }
    // A check that answers after its preparation ended belongs to a read no one awaited:
    // that read is refused alone, and its answer never stops the call (#5563).
    if (write.phase !== started) return PREPARATION_CLOSED;
    if (refusal) write.stopped ??= refusal;
  }
  return write.stopped;
}

/**
 * The same check, synchronously, at the request boundary (#5563): the host's
 * client asks it immediately before a preparation's read request leaves (and
 * an approval answer other than a denial), after catalog discovery, the
 * account's semaphore and the token, so a change during those waits stops
 * that request. Null lets it go. Scoped and failing closed as
 * {@link admitGoogleWriteRead}, whose first refusal it shares.
 *
 * `started`: the phase the read began in. A read a preparation began goes
 * only while that preparation is still open, so one its factory did not
 * await is refused at its request once the call has moved on. That refusal
 * is the stray read's own: it does not stop the call's later reads.
 */
export function admitGoogleWriteRequest(
  write: GoogleWriteReads | undefined,
  started?: GoogleWriteReads["phase"],
): GoogleError | null {
  if (!write) return null;
  if (preparing(started) && started !== write.phase) return PREPARATION_CLOSED;
  if (!preparing(write.phase)) return null;
  if (!write.stopped) {
    let refusal: GoogleError | null;
    try {
      refusal = write.atRequest ? write.atRequest() : READ_UNCHECKED;
    } catch {
      refusal = READ_UNCHECKED;
    }
    if (refusal) write.stopped ??= refusal;
  }
  return write.stopped;
}

/** A credential grant's identity: a reconnection, even to the same email, is another one. Null when none is available. */
export function googleCredentialKey(
  status: Pick<GoogleAvailabilityStatus, "state" | "account" | "connectedAt">,
): string | null {
  if (status.state !== "available" || !status.account) return null;
  return JSON.stringify([
    status.account.subject,
    status.account.email.toLowerCase(),
    status.connectedAt,
  ]);
}

/** A read's identity for repeating it: its operation, tool and every argument, key order aside. */
function writeReadKey(request: McpApproval): string {
  const args = Object.fromEntries(
    Object.entries(request.arguments).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return JSON.stringify([request.operation, request.tool, args]);
}

/**
 * Whether this call's own write answers the read (#5517), under the credential
 * the read is asked under: a repeat under the credential the call's first
 * approval was asked under, a draft's read-back under the one that wrote it.
 */
function answeredByWrite(
  write: GoogleWriteReads | undefined,
  request: McpApproval,
  credential: string,
): boolean {
  if (!write) return false;
  if (write.phase === "reprepare")
    return write.credential === credential && write.answered.has(writeReadKey(request));
  if (write.phase !== "execute") return false;
  const draftId = request.arguments.draftId;
  return (
    request.operation === "gmail.draft.get" &&
    request.tool === "get_draft" &&
    typeof draftId === "string" &&
    write.written.get(draftId) === credential
  );
}
export interface GoogleReadApprovalStorage {
  store: GoogleReadGrants;
  brainId: string;
  hostEpoch: string;
  policyHash(): string;
  /** Called after the session-only record commits. Never send this through a model bridge. */
  answered(answer: GoogleReadAnswered): void;
}

function cut(value: string, limit: number): string {
  let end = Math.min(value.length, limit);
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end--;
  return value.slice(0, end);
}

/** No page token, endpoint or arbitrary Google-provided field crosses this projection. */
function payload(request: McpApproval, sessionGrant: boolean): GoogleReadApproval | null {
  if (
    request.choices.length === 0 ||
    request.choices.length > LIMITS.choices ||
    request.choices.some((choice) => choice.length === 0 || choice.length > LIMITS.choiceChars)
  )
    return null;
  const args: GoogleReadApproval["arguments"] = {};
  let argumentsTruncated = false;
  for (const key of ["query", "threadId", "messageId", "draftId", "messageFormat"] as const) {
    const value = request.arguments[key];
    if (typeof value !== "string") continue;
    const shown = cut(
      value,
      key === "query"
        ? LIMITS.queryChars
        : key === "messageFormat"
          ? LIMITS.formatChars
          : LIMITS.idChars,
    );
    args[key] = shown;
    argumentsTruncated ||= shown.length < value.length;
  }
  if (typeof request.arguments.pageSize === "number") args.pageSize = request.arguments.pageSize;
  const message =
    request.message === undefined ? undefined : cut(request.message, LIMITS.messageChars);
  const question =
    request.question === undefined ? undefined : cut(request.question, LIMITS.questionChars);
  const labels = request.labels?.map((value) => cut(value, LIMITS.labelChars));
  const parsed = GOOGLE_READ_APPROVAL_SCHEMA.safeParse({
    request: "read",
    operation: request.operation,
    tool: request.tool,
    arguments: args,
    ...(argumentsTruncated ? { argumentsTruncated: true } : {}),
    choices: [...request.choices],
    ...(message === undefined
      ? {}
      : { message, ...(message !== request.message ? { messageTruncated: true } : {}) }),
    ...(question === undefined
      ? {}
      : { question, ...(question !== request.question ? { questionTruncated: true } : {}) }),
    ...(labels === undefined
      ? {}
      : {
          labels,
          ...(labels.some((label, i) => label !== request.labels![i])
            ? { labelsTruncated: labels.map((label, i) => label !== request.labels![i]) }
            : {}),
        }),
    sessionGrant,
  });
  return parsed.success ? parsed.data : null;
}

export function createGoogleReadApprovals(options: {
  credential: Pick<GoogleCredential, "status">;
  principal(id: string): GooglePrincipalKind;
  storage?: GoogleReadApprovalStorage;
  now(): number;
  /** Where a voided grant's cause is recorded. A failing report changes nothing. */
  report?: (message: string) => void;
  /** Chats whose record of their results has a gap still held in memory (#5268 review F1). */
  itemGaps?: Pick<GoogleItemGaps, "held" | "retry">;
}) {
  const storage = options.storage;
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  const current = (turn: GoogleReadApprovalTurn, signal?: AbortSignal): boolean => {
    try {
      return (
        !signal?.aborted &&
        !turn.signal?.aborted &&
        turn.isCurrent?.() === true &&
        options.principal(turn.principalId) === "owner"
      );
    } catch {
      return false;
    }
  };

  /** Reconcile even calls the policy will refuse: lost authority must not resurrect later. */
  async function context(
    turn: Pick<GoogleToolsTurn, "sessionId" | "principalId" | "policy" | "policyHash">,
  ): Promise<GoogleReadGrantContext | null> {
    if (!storage) return null;
    const account = turn.policy()?.account;
    const hash = storage.policyHash();
    // A turn whose policy names no account says nothing about the credential, so it voids no grant.
    if (!account || !hash) return null;
    const status = await options.credential.status(account);
    // Disconnect, revocation or another account: every read grant of this brain is void. The store hides them
    // before the delete, so they stay void when it fails, and its next reconcile tries the delete again (#5450).
    if (status.state !== "available" || !googleAccountsMatch(account, status.account?.email)) {
      await storage.store.invalidate(storage.brainId);
      report(
        `Google read grants voided: ${status.state !== "available" ? `the credential is unavailable (${status.reason})` : "the credential belongs to another account"}.`,
      );
      return null;
    }
    const sessionId = turn.sessionId();
    if (!sessionId) return null;
    // Reconnection to the same email is a different credential grant. No resurrection.
    const accountIdentity = createHash("sha256")
      .update(
        JSON.stringify([
          status.account!.subject,
          status.account!.email.toLowerCase(),
          status.connectedAt,
        ]),
      )
      .digest("hex");
    const c: GoogleReadGrantContext = {
      sessionId,
      principalId: turn.principalId,
      brainId: storage.brainId,
      accountIdentity,
      hostEpoch: storage.hostEpoch,
      policyHash: hash,
      now: options.now(),
      authorized: options.principal(turn.principalId) === "owner",
    };
    await storage.store.reconcile(c);
    return c.authorized && turn.policyHash?.() === hash ? c : null;
  }

  /**
   * The mail a thread or message read is for (#5268): the names this chat's
   * own successful results gave the id the read names. `not_returned`: the
   * chat's saved record has no entry for the id, and the chat has no gap,
   * saved or held in memory. `unavailable`: there is such a gap, or the record
   * cannot be read (review F1). Undefined when the host keeps no record or
   * the turn has no chat. Nothing is fetched to name it, and nothing is
   * awaited before the card.
   *
   * Residual (round 4): when the host can save neither a result's names nor
   * its gap marker, it holds the gap in memory and retries on the chat's next
   * call or card. A restart before that retry loses the gap, and a later card
   * may say `not_returned` for mail that result returned. The card then names
   * nothing and says so; it never names the wrong mail.
   */
  function itemFor(request: McpApproval, turn: GoogleReadApprovalTurn): GoogleReadApproval["item"] {
    const kind =
      request.operation === "gmail.thread.get"
        ? "thread"
        : request.operation === "gmail.message.get"
          ? "message"
          : null;
    const id = kind && request.arguments[kind === "thread" ? "threadId" : "messageId"];
    if (!storage || !kind || typeof id !== "string") return undefined;
    let sessionId: string | null = null;
    try {
      sessionId = turn.sessionId();
    } catch {
      /* Unbound. */
    }
    if (!sessionId) return undefined;
    const held = options.itemGaps?.held(sessionId) === true;
    if (held) void options.itemGaps!.retry(sessionId);
    try {
      const item = storage.store.item(sessionId, kind, id);
      return !item.known && held ? { known: false, reason: "unavailable" } : item;
    } catch (error) {
      report(
        `Google read card in chat ${sessionId} cannot name its mail: the chat's record of its results could not be read (${errorClass(error)}).`,
      );
      return { known: false, reason: "unavailable" };
    }
  }

  /**
   * `write`: the call's own reads when the call is a write (#5517). `continuation`: the read's requests (#5576), told of
   * each allowing answer, so one whose request never leaves is recorded withheld.
   */
  async function approve(
    request: McpApproval,
    turn: GoogleReadApprovalTurn | undefined,
    audit: GoogleReadApprovalAudit[],
    signal: AbortSignal,
    write?: GoogleWriteReads,
    continuation?: GoogleReadContinuation,
  ): Promise<string | null> {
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
    /** The chosen answer never left (#5576): the audit says nothing was sent, and why. */
    const unsent = (cause: GoogleError) => {
      const reason = withheldReason(cause);
      entry.choice = null;
      entry.reason = reason;
      entry.withheld = true;
      return reason;
    };
    if (!turn || !current(turn, signal)) return decline("no_card");
    const approval = payload(request, false);
    if (!approval) return decline("invalid_payload");
    try {
      const before = await options.credential.status(turn.policy()?.account ?? undefined);
      if (
        before.state !== "available" ||
        !googleAccountsMatch(turn.policy()?.account, before.account?.email)
      )
        return decline("credential_unavailable");
      // A reconnection, even to the same email, is another credential.
      const credential = googleCredentialKey(before)!;
      if (write) write.credential ??= credential;
      // Only a grant and an answered record need this context; without it the owner's card
      // is still raised, without the session choice.
      let c: GoogleReadGrantContext | null = null;
      let grantsUnknown = false;
      try {
        c = await context(turn);
      } catch {
        grantsUnknown = true;
        report("Google read grant storage failed; this read offers no session grant.");
      }
      if (!current(turn, signal)) return decline("stale_authority");
      // The host's current policy is compared even without a grant context: a card raised
      // for a turn whose policy was already edited still refuses a further edit while it waits.
      const hostHash = () => storage?.policyHash() ?? null;
      const baseline = {
        policyHash: turn.policyHash?.() ?? null,
        hostHash: hostHash(),
        sessionId: turn.sessionId(),
      };
      let grantExpiresAt: number | undefined,
        byWrite = false;
      // Re-checked after every wait: the turn's authority, policy and chat, a grant's own policy and lifetime, and a write's phase.
      const stable = () =>
        (grantExpiresAt === undefined || options.now() < grantExpiresAt) &&
        (!byWrite || answeredByWrite(write, request, credential)) &&
        current(turn, signal) &&
        (turn.policyHash?.() ?? null) === baseline.policyHash &&
        hostHash() === baseline.hostHash &&
        turn.sessionId() === baseline.sessionId &&
        (!c ||
          (!!storage &&
            storage.policyHash() === c.policyHash &&
            turn.policyHash?.() === c.policyHash &&
            turn.sessionId() === c.sessionId));
      const credentialsCurrent = async () => {
        const after = await options.credential.status(turn.policy()?.account ?? undefined);
        if (
          after.state === "available" &&
          googleAccountsMatch(turn.policy()?.account, after.account?.email) &&
          JSON.stringify([after.account, after.connectedAt]) ===
            JSON.stringify([before.account, before.connectedAt])
        )
          return stable();
        if (storage) await storage.store.invalidate(storage.brainId);
        return false;
      };
      let answeredBy: GoogleReadAnswered["answeredBy"] | undefined;
      if (approval.choices.includes("ALLOW_ONCE")) {
        if (request.operation === "gmail.search" && request.tool === "get_thread")
          answeredBy = { kind: "search" };
        // Only where the answer can be recorded: otherwise the read goes to the owner's card, as before #5517.
        else if (storage && c && answeredByWrite(write, request, credential)) {
          answeredBy = { kind: "write" };
          byWrite = true;
        } else if (storage && c) {
          // The store skips a grant this host withdrew.
          const grant = await storage.store.reserve(c, request.operation);
          if (grant) {
            answeredBy = { kind: "grant", id: grant.id };
            grantExpiresAt = grant.expires_at;
          }
        }
      }
      // A write's preparation read is completed by its answer: the engine's fact-free check passes first (#5519), its
      // synchronous half immediately after, so nothing awaited inside the check escapes it (#5563).
      const writeStopped = async () => {
        const stop = (await admitGoogleWriteRead(write)) ?? admitGoogleWriteRequest(write);
        return stop && (stop.reason ?? stop.code);
      };
      if (answeredBy) {
        if (!stable()) return decline("stale_authority");
        const stop = await writeStopped();
        if (stop) return decline(stop);
        // Without session storage there can be no honest answered chat item.
        if (!storage || !c) return decline("answer_recording_unavailable");
        // The causing call's id (#5343) lets a client draw one call's answers as one line; never authority. One
        // the record cannot carry is left out, so the live record is the one stored.
        const source = GOOGLE_READ_ANSWERED_SCHEMA.shape.sourceToolUseId.parse(
          turn.sourceToolUseId,
        );
        const answer: GoogleReadAnswered = {
          id: randomUUID(),
          sessionId: c.sessionId,
          turnId: turn.turnId,
          at: options.now(),
          operation: request.operation,
          tool: request.tool,
          choice: "ALLOW_ONCE",
          answeredBy,
          approval,
          ...(source ? { sourceToolUseId: source } : {}),
        };
        // Recorded pending, and selected only once the credential's check passes (#5388): a failure before the
        // select leaves a row the owner is never shown, even when its delete fails too.
        try {
          await storage.store.recordAnswer(answer);
          if (!(await credentialsCurrent())) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
          // The store withholds a selected answer until it is served below. If this read is declined and the
          // delete fails, it stays withheld until the host restarts.
          await storage.store.selectAnswer(answer.sessionId, answer.id);
          // The credential may have been lost or replaced while the select waited; this check ends with `stable()`.
          if (!(await credentialsCurrent())) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
          // A write's check again after the storage waits, immediately before the answer is served and sent (#5563).
          const late = await writeStopped();
          if (late) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline(late);
          }
        } catch {
          await storage.store.discardAnswer(answer.sessionId, answer.id);
          return decline("approval_storage_unavailable");
        }
        storage.store.serveAnswer(answer.id);
        // The committed item is the answer selected for dispatch, not a Google receipt.
        // A disconnected client replays it from storage; delivery failure cannot change the choice.
        try {
          storage.answered(answer);
        } catch {
          /* Replay uses the committed record. */
        }
        entry.answeredBy = answeredBy.kind;
        entry.choice = "ALLOW_ONCE";
        if (write?.phase === "prepare") write.answered.add(writeReadKey(request));
        // Shown as answered, then its request never left (#5576): the item is marked withheld, with its cause, in
        // memory at once and then on its row, and sent again under its id, so no record of it still reads as answered.
        const store = storage.store,
          served = answer;
        continuation?.served((cause) => {
          const withheld = { reason: unsent(cause) };
          store.withholdAnswer(served.sessionId, served.id, withheld).catch(() => {
            /* Reported by the store; marked in memory. */
          });
          try {
            storage.answered({ ...served, withheld });
          } catch {
            /* Replay carries the mark. */
          }
        });
        return "ALLOW_ONCE";
      }
      if (!stable()) return decline("no_card");
      // With the grants unreadable a card-less read cannot tell "no grant" from "a grant it could not check" (#5542).
      if (turn.posture !== "interactive" || !turn.requestPermission)
        return decline(grantsUnknown ? "grant_storage_failed" : "no_card");
      approval.sessionGrant = !!c && !!storage && approval.choices.includes("ALLOW_ONCE");
      const item = itemFor(request, turn);
      if (item) approval.item = item;
      const decision = await turn.requestPermission({
        kind: "google",
        toolUseId: `google-read-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName:
          turn.toolName?.(
            request.operation === "gmail.search"
              ? "brain_google_gmail_search"
              : "brain_google_gmail_read",
          ) ??
          (request.operation === "gmail.search"
            ? "brain_google_gmail_search"
            : "brain_google_gmail_read"),
        input: approval,
        description: "Allow Google to complete this mail read?",
      });
      if (!stable()) return decline("stale_authority");
      if (!(await credentialsCurrent())) return decline("credential_changed");
      if (decision.behavior !== "deny") {
        const stop = await writeStopped();
        if (stop) return decline(stop);
      }
      let choice: string;
      if (decision.behavior === "deny") {
        if (!decision.userDenied || !approval.choices.includes("DENY_ONCE"))
          return decline("unanswered");
        choice = "DENY_ONCE";
      } else {
        const answer = GOOGLE_READ_ANSWER_SCHEMA.safeParse(decision.updatedInput);
        if (
          !answer.success ||
          !approval.choices.includes(answer.data.choice) ||
          (decision.forSession && (answer.data.choice !== "ALLOW_ONCE" || !approval.sessionGrant))
        )
          return decline("invalid_answer");
        choice = answer.data.choice;
        if (decision.forSession) {
          const grantId = randomUUID();
          // A grant this read cannot stand behind is withdrawn in the store before its end, so no reader of the
          // store lists or uses it when the end fails too (#5433). After a restart its old epoch keeps it out.
          try {
            await storage!.store.grant({ ...c!, now: options.now() }, request.operation, grantId);
          } catch {
            storage!.store.withdraw(grantId);
            try {
              await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId);
            } catch {
              /* Withdrawn until the host restarts. */
            }
            return decline("grant_storage_failed");
          }
          // A check that throws (a credential that cannot be read, or grants that cannot be voided) withdraws it too.
          let kept = false;
          try {
            kept = await credentialsCurrent();
          } finally {
            if (!kept) storage!.store.withdraw(grantId);
          }
          if (!kept) {
            await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId);
            return decline("stale_authority");
          }
          // A write's check again after the grant's storage waits, immediately before the answer is sent (#5563). The
          // owner's session choice stands; only this read's answer is withheld.
          const late = await writeStopped();
          if (late) return decline(late);
        }
      }
      entry.answeredBy = "card";
      entry.choice = choice;
      if (choice === "ALLOW_ONCE" && write?.phase === "prepare")
        write.answered.add(writeReadKey(request));
      // An allowing card answer whose request never leaves is not recorded as sent (#5576). A denial is sent unchecked,
      // so nothing marks its request: the audit keeps the denial chosen.
      if (choice !== "DENY_ONCE")
        continuation?.served((cause) => {
          unsent(cause);
        });
      return choice;
    } catch {
      return decline("approval_storage_unavailable");
    }
  }
  return { context, approve };
}
