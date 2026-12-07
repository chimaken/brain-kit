/** Google's read dialog is UI data only. It never becomes a model tool request. */
import { createHash, randomUUID } from "node:crypto";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import { googleAccountsMatch, type GooglePrincipalKind } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_READ_APPROVAL_LIMITS as LIMITS, GOOGLE_READ_APPROVAL_SCHEMA, GOOGLE_READ_ANSWER_SCHEMA, GOOGLE_READ_ANSWERED_SCHEMA,
  type GoogleReadApproval, type GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleCredential } from "./credential.js";
import type { GoogleToolsTurn } from "./host.js";
import type { GoogleReadGrantContext, GoogleReadGrants } from "./read-grants.js";
import { errorClass, type GoogleItemGaps } from "./read-items.js";

/**
 * What an approval needs of the read Google asks about: a turn's call, or the owner's message-body display route
 * (#5278), which has no turn, offers no card and so answers only with the chat's session grant.
 */
export type GoogleReadApprovalTurn = Pick<GoogleToolsTurn, "turnId" | "sourceToolUseId" | "signal" | "principalId" | "sessionId" | "posture"
  | "policy" | "policyHash" | "requestPermission" | "isCurrent" | "toolName">;

export interface GoogleReadApprovalAudit {
  tool: string; answeredBy: "card" | "grant" | "search" | "none"; choice: string | null; reason: string | null;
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
  if (request.choices.length === 0 || request.choices.length > LIMITS.choices
    || request.choices.some(choice => choice.length === 0 || choice.length > LIMITS.choiceChars)) return null;
  const args: GoogleReadApproval["arguments"] = {};
  let argumentsTruncated = false;
  for (const key of ["query", "threadId", "messageId", "draftId", "messageFormat"] as const) {
    const value = request.arguments[key];
    if (typeof value !== "string") continue;
    const shown = cut(value, key === "query" ? LIMITS.queryChars : key === "messageFormat" ? LIMITS.formatChars : LIMITS.idChars);
    args[key] = shown; argumentsTruncated ||= shown.length < value.length;
  }
  if (typeof request.arguments.pageSize === "number") args.pageSize = request.arguments.pageSize;
  const message = request.message === undefined ? undefined : cut(request.message, LIMITS.messageChars);
  const question = request.question === undefined ? undefined : cut(request.question, LIMITS.questionChars);
  const labels = request.labels?.map(value => cut(value, LIMITS.labelChars));
  const parsed = GOOGLE_READ_APPROVAL_SCHEMA.safeParse({ request: "read", operation: request.operation, tool: request.tool,
    arguments: args, ...(argumentsTruncated ? { argumentsTruncated: true } : {}), choices: [...request.choices],
    ...(message === undefined ? {} : { message, ...(message !== request.message ? { messageTruncated: true } : {}) }),
    ...(question === undefined ? {} : { question, ...(question !== request.question ? { questionTruncated: true } : {}) }),
    ...(labels === undefined ? {} : { labels, ...(labels.some((label, i) => label !== request.labels![i])
      ? { labelsTruncated: labels.map((label, i) => label !== request.labels![i]) } : {}) }), sessionGrant });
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
  const report = (message: string) => { try { options.report?.(message); } catch { /* Dropped. */ } };
  const current = (turn: GoogleReadApprovalTurn, signal?: AbortSignal): boolean => {
    try { return !signal?.aborted && !turn.signal?.aborted && turn.isCurrent?.() === true && options.principal(turn.principalId) === "owner"; }
    catch { return false; }
  };

  /** Reconcile even calls the policy will refuse: lost authority must not resurrect later. */
  async function context(turn: Pick<GoogleToolsTurn, "sessionId" | "principalId" | "policy" | "policyHash">): Promise<GoogleReadGrantContext | null> {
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
      report(`Google read grants voided: ${status.state !== "available" ? `the credential is unavailable (${status.reason})` : "the credential belongs to another account"}.`);
      return null;
    }
    const sessionId = turn.sessionId();
    if (!sessionId) return null;
    // Reconnection to the same email is a different credential grant. No resurrection.
    const accountIdentity = createHash("sha256").update(JSON.stringify([status.account!.subject, status.account!.email.toLowerCase(), status.connectedAt])).digest("hex");
    const c: GoogleReadGrantContext = { sessionId, principalId: turn.principalId, brainId: storage.brainId,
      accountIdentity, hostEpoch: storage.hostEpoch, policyHash: hash, now: options.now(), authorized: options.principal(turn.principalId) === "owner" };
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
    const kind = request.operation === "gmail.thread.get" ? "thread" : request.operation === "gmail.message.get" ? "message" : null;
    const id = kind && request.arguments[kind === "thread" ? "threadId" : "messageId"];
    if (!storage || !kind || typeof id !== "string") return undefined;
    let sessionId: string | null = null;
    try { sessionId = turn.sessionId(); } catch { /* Unbound. */ }
    if (!sessionId) return undefined;
    const held = options.itemGaps?.held(sessionId) === true;
    if (held) void options.itemGaps!.retry(sessionId);
    try {
      const item = storage.store.item(sessionId, kind, id);
      return !item.known && held ? { known: false, reason: "unavailable" } : item;
    } catch (error) {
      report(`Google read card in chat ${sessionId} cannot name its mail: the chat's record of its results could not be read (${errorClass(error)}).`);
      return { known: false, reason: "unavailable" };
    }
  }

  async function approve(request: McpApproval, turn: GoogleReadApprovalTurn | undefined, audit: GoogleReadApprovalAudit[], signal: AbortSignal): Promise<string | null> {
    const entry: GoogleReadApprovalAudit = { tool: request.tool, answeredBy: "none", choice: null, reason: null };
    audit.push(entry);
    const decline = (reason: string) => { entry.reason = reason; return null; };
    if (!turn || !current(turn, signal)) return decline("no_card");
    const approval = payload(request, false);
    if (!approval) return decline("invalid_payload");
    try {
      const before = await options.credential.status(turn.policy()?.account ?? undefined);
      if (before.state !== "available" || !googleAccountsMatch(turn.policy()?.account, before.account?.email)) return decline("credential_unavailable");
      // Only a grant and an answered record need this context; without it the owner's card
      // is still raised, without the session choice.
      let c: GoogleReadGrantContext | null = null;
      let grantsUnknown = false;
      try { c = await context(turn); }
      catch { grantsUnknown = true; report("Google read grant storage failed; this read offers no session grant."); }
      if (!current(turn, signal)) return decline("stale_authority");
      // The host's current policy is compared even without a grant context: a card raised
      // for a turn whose policy was already edited still refuses a further edit while it waits.
      const hostHash = () => storage?.policyHash() ?? null;
      const baseline = { policyHash: turn.policyHash?.() ?? null, hostHash: hostHash(), sessionId: turn.sessionId() };
      let grantExpiresAt: number | undefined;
      // Re-checked after every wait: the turn's authority, policy and chat, and a grant's own policy and lifetime.
      const stable = () => (grantExpiresAt === undefined || options.now() < grantExpiresAt) && current(turn, signal)
        && (turn.policyHash?.() ?? null) === baseline.policyHash && hostHash() === baseline.hostHash && turn.sessionId() === baseline.sessionId
        && (!c || (!!storage && storage.policyHash() === c.policyHash && turn.policyHash?.() === c.policyHash && turn.sessionId() === c.sessionId));
      const credentialsCurrent = async () => {
        const after = await options.credential.status(turn.policy()?.account ?? undefined);
        if (after.state === "available" && googleAccountsMatch(turn.policy()?.account, after.account?.email)
          && JSON.stringify([after.account, after.connectedAt]) === JSON.stringify([before.account, before.connectedAt])) return stable();
        if (storage) await storage.store.invalidate(storage.brainId);
        return false;
      };
      let answeredBy: GoogleReadAnswered["answeredBy"] | undefined;
      if (approval.choices.includes("ALLOW_ONCE")) {
        if (request.operation === "gmail.search" && request.tool === "get_thread") answeredBy = { kind: "search" };
        else if (storage && c) {
          // The store skips a grant this host withdrew.
          const grant = await storage.store.reserve(c, request.operation);
          if (grant) { answeredBy = { kind: "grant", id: grant.id }; grantExpiresAt = grant.expires_at; }
        }
      }
      if (answeredBy) {
        if (!stable()) return decline("stale_authority");
        // Without session storage there can be no honest answered chat item.
        if (!storage || !c) return decline("answer_recording_unavailable");
        // The causing call's id (#5343) lets a client draw one call's answers as one line; never authority. One
        // the record cannot carry is left out, so the live record is the one stored.
        const source = GOOGLE_READ_ANSWERED_SCHEMA.shape.sourceToolUseId.parse(turn.sourceToolUseId);
        const answer: GoogleReadAnswered = { id: randomUUID(), sessionId: c.sessionId, turnId: turn.turnId, at: options.now(),
          operation: request.operation, tool: request.tool, choice: "ALLOW_ONCE", answeredBy, approval, ...(source ? { sourceToolUseId: source } : {}) };
        // Recorded pending, and selected only once the credential's check passes (#5388): a failure before the
        // select leaves a row the owner is never shown, even when its delete fails too.
        try {
          await storage.store.recordAnswer(answer);
          if (!await credentialsCurrent()) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
          // The store withholds a selected answer until it is served below. If this read is declined and the
          // delete fails, it stays withheld until the host restarts.
          await storage.store.selectAnswer(answer.sessionId, answer.id);
          // The credential may have been lost or replaced while the select waited; this check ends with `stable()`.
          if (!await credentialsCurrent()) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
        } catch {
          await storage.store.discardAnswer(answer.sessionId, answer.id);
          return decline("approval_storage_unavailable");
        }
        storage.store.serveAnswer(answer.id);
        // The committed item is the answer selected for dispatch, not a Google receipt.
        // A disconnected client replays it from storage; delivery failure cannot change the choice.
        try { storage.answered(answer); } catch { /* Replay uses the committed record. */ }
        entry.answeredBy = answeredBy.kind; entry.choice = "ALLOW_ONCE";
        return "ALLOW_ONCE";
      }
      if (!stable()) return decline("no_card");
      // With the grants unreadable a card-less read cannot tell "no grant" from "a grant it could not check" (#5542).
      if (turn.posture !== "interactive" || !turn.requestPermission) return decline(grantsUnknown ? "grant_storage_failed" : "no_card");
      approval.sessionGrant = !!c && !!storage && approval.choices.includes("ALLOW_ONCE");
      const item = itemFor(request, turn);
      if (item) approval.item = item;
      const decision = await turn.requestPermission({ kind: "google", toolUseId: `google-read-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: turn.toolName?.(request.operation === "gmail.search" ? "brain_google_gmail_search" : "brain_google_gmail_read")
          ?? (request.operation === "gmail.search" ? "brain_google_gmail_search" : "brain_google_gmail_read"),
        input: approval, description: "Allow Google to complete this mail read?" });
      if (!stable()) return decline("stale_authority");
      if (!await credentialsCurrent()) return decline("credential_changed");
      let choice: string;
      if (decision.behavior === "deny") {
        if (!decision.userDenied || !approval.choices.includes("DENY_ONCE")) return decline("unanswered");
        choice = "DENY_ONCE";
      } else {
        const answer = GOOGLE_READ_ANSWER_SCHEMA.safeParse(decision.updatedInput);
        if (!answer.success || !approval.choices.includes(answer.data.choice)
          || (decision.forSession && (answer.data.choice !== "ALLOW_ONCE" || !approval.sessionGrant))) return decline("invalid_answer");
        choice = answer.data.choice;
        if (decision.forSession) {
          const grantId = randomUUID();
          // A grant this read cannot stand behind is withdrawn in the store before its end, so no reader of the
          // store lists or uses it when the end fails too (#5433). After a restart its old epoch keeps it out.
          try { await storage!.store.grant({ ...c!, now: options.now() }, request.operation, grantId); }
          catch {
            storage!.store.withdraw(grantId);
            try { await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId); } catch { /* Withdrawn until the host restarts. */ }
            return decline("grant_storage_failed");
          }
          // A check that throws (a credential that cannot be read, or grants that cannot be voided) withdraws it too.
          let kept = false;
          try { kept = await credentialsCurrent(); } finally { if (!kept) storage!.store.withdraw(grantId); }
          if (!kept) {
            await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId);
            return decline("stale_authority");
          }
        }
      }
      entry.answeredBy = "card"; entry.choice = choice;
      return choice;
    } catch { return decline("approval_storage_unavailable"); }
  }
  return { context, approve };
}
