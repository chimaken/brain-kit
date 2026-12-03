/**
 * The host Gmail tools (#4207, epic #4201; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §6, §9). A hosted turn reads Gmail only through these: the host holds the
 * credential (`./credential.ts`), binds the turn, decides every call with
 * the pure decision function in common under the turn's frozen policy, runs
 * the read through the Workspace MCP transport, enforces `hidden_labels` on
 * what came back, projects it into one of the two views, and records the
 * session's taint before any content view returns. It mirrors the host
 * GitHub tools (`../github/host.ts`).
 *
 * Per call, in this order (plan §6 steps 1 to 5, 10 and 13):
 *
 * 1. Input: the tool's strict schema (`parseGoogleToolCall`); the call names
 *    its operation.
 * 2. Writes: the four write tools answer `unavailable` (`writes_unavailable`)
 *    until the write engine lands (#4211). Nothing is decided or sent.
 * 3. The gate: the decision function with every host fact except the
 *    targets' labels, which only the read itself can give: availability
 *    (owner only, an enabled block naming an account, Gmail listed), input,
 *    mode, card need and posture, and routing as the provider-policy
 *    recipient `google`. A refusal sends Google nothing.
 * 4. The read, through the account's transport. A thread read, a message
 *    read and a draft read under a non-empty `hidden_labels` also read the
 *    target's thread, so the decision sees the labels of every message in it.
 * 5. The final decision, with those labels: a target in a thread any of
 *    whose messages carries a hidden label answers exactly as a missing one
 *    does (`not_found`, no reason). While any label is hidden, so does a
 *    target whose labels could not be established: a fetch that failed in a
 *    way that may be the target's own, an answer for another id, a draft
 *    with no message, or a thread that could not be read. A search drops
 *    every hit whose thread carries one, and the label list drops the
 *    hidden labels themselves. Label names come from the label list, so a
 *    result carries them only where the policy admits `gmail.labels.list`.
 * 6. Provenance: a `content` result records `google_result` through the
 *    `untrusted` callback before it returns, and a failure to record it
 *    withholds the result. A `structured` result records nothing: the
 *    call's collector obligation is discharged by its result with nothing to
 *    record, as for any result without an input or output signal. The label
 *    list is always structured.
 *
 * Search cursors are host-minted (`gc_` and 18 random bytes) and kept here,
 * in memory, bound to the conversation and the query that produced them:
 * Google's page token never reaches the model, and a cursor from another
 * conversation or for another query is refused (`invalid_input`, `cursor`).
 * The table is bounded and its entries expire; a restart forgets them, and
 * the model searches again.
 */
import { randomBytes } from "node:crypto";
import { createGoogleMcpClient, type GoogleMcpClient, type McpFetch, type McpLabel, type McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import {
  contentGmailDraft, contentGmailMessageResult, contentGmailSearch, contentGmailThread, decideGoogleCall, gmailLabelDirectory, gmailThreadLabelIds, isGmailThreadId,
  parseGoogleToolCall, structuredGmailDraft, structuredGmailLabels, structuredGmailMessageResult, structuredGmailSearch, structuredGmailThread,
  GOOGLE_HOST_CURSOR_PREFIX, GOOGLE_NOT_FOUND_MESSAGE,
  type GmailLabelDirectory, type GmailReadInput, type GmailSearchInput, type GoogleDecision,
  type GoogleDecisionFacts, type GoogleError, type GoogleOperation, type GooglePolicy, type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GMAIL_DETAIL_LIMITS, GMAIL_TOOL_NAMES, isGmailReadToolName,
  type GmailMessageBody, type GmailReadPayload, type GmailReadToolName, type GmailSearchPayload, type GmailToolName, type GoogleToolCall,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { RecipientRoutingRefusal } from "../web-tools/routing.js";
import type { AuthMode } from "../middleware/auth.js";
import { isUsablePrincipal, type Principal } from "../db/principals.js";
import { accountScope } from "../middleware/account-partition.js";
import type { GoogleCredential } from "./credential.js";

/**
 * Who a principal is to the Google tools (Q9: the owner only): the owner
 * account as the account partition knows it, an owner login or the ambient
 * principal where the auth mode makes it the owner (no auth, Tailscale). A
 * proxy's upstream users are each their own account, and a delegated agent
 * or a system principal is no owner. A missing, revoked or expired principal
 * is nobody.
 */
export function googlePrincipalKind(principal: Principal | null | undefined, authMode: AuthMode, at: number): GooglePrincipalKind {
  if (!principal || !isUsablePrincipal(principal, at)) return "none";
  return accountScope(principal, authMode) === "owner" ? "owner" : "not_owner";
}

/** Google's name as a provider-policy recipient (G2), as the Gemini provider's is. */
const GOOGLE_RECIPIENT = "google";

/** The turn a call belongs to, bound by the host, never by the call. */
export interface GoogleToolsTurn {
  readonly turnId: string;
  readonly signal?: AbortSignal;
  readonly principalId: string;
  readonly sessionId: () => string | null;
  /** How the turn runs. Voice never grants, and reads need no grant (ruling 6). */
  readonly posture: "interactive" | "voice";
  /** The turn's frozen admitted policy's `google` block; null when the turn runs under no governance policy. */
  readonly policy: () => GooglePolicy | null | undefined;
  /**
   * Data routing (G2) under the turn's frozen policy and the conversation's
   * recorded exposures, asked before any read. A throw counts as unproven.
   */
  readonly routing: (recipient: typeof GOOGLE_RECIPIENT) => Promise<RecipientRoutingRefusal | null>;
  /** Whether the session has ingested untrusted input; a failing read counts as tainted. */
  readonly tainted: () => boolean;
}

interface GoogleToolsHostOptions {
  /** The host's credential: the account's transport, or why Google is unavailable. */
  credential: Pick<GoogleCredential, "accessToken" | "onInvalidToken" | "status">;
  /** Test transport; production uses Google’s fixed MCP endpoint. */
  fetch?: McpFetch;
  /** Who a principal is to Google: the brain's owner, another principal, or nobody the host could establish. */
  principal: (principalId: string) => GooglePrincipalKind;
  /**
   * Records the session's untrusted-input taint (`google_result`). Awaited
   * before a content result is returned; when it throws, the result is
   * withheld.
   */
  untrusted: (turn: GoogleToolsTurn, event: { tool: GmailReadToolName; detail: string }) => Promise<void>;
  /**
   * Records one audit line per Google call (plan §6 step 13): the governance
   * event `google_call`, which the safety projection never reads. Awaited, but
   * never load-bearing: a failure to record it is reported and changes no
   * answer.
   */
  audit?: (scope: GoogleAuditScope, event: GoogleCallAudit) => Promise<void> | void;
  report?: (message: string) => void;
  now?: () => number;
  /** How long a search cursor stands. Default {@link GOOGLE_CURSOR_TTL_MS}. */
  cursorTtlMs?: number;
  /** How long the account's label list is reused for label names. Default {@link GOOGLE_LABEL_TTL_MS}. */
  labelTtlMs?: number;
}

type GoogleMessageBodyResult = { ok: true; body: GmailMessageBody } | { ok: false; error: GoogleError };

/** Who an audit line is attributed to: a turn's call, or the owner's display route. */
interface GoogleAuditScope { turnId: string | null; sessionId: string | null; actor: "interactive" | "voice" | "user" }

/** One Google call's audit line: what was asked and how it ended, never what Google returned. */
export interface GoogleCallAudit {
  tool: string;
  /** The catalog operation, or null when the input named none. */
  operation: GoogleOperation | null;
  /** The view a returned result carries; null for a refusal. */
  view: "structured" | "content" | null;
  outcome: "returned" | "refused";
  code: GoogleError["code"] | null;
  reason: string | null;
}

export interface GoogleToolsHost {
  call(turn: GoogleToolsTurn, call: GoogleToolCall): Promise<GoogleToolResult>;
  /**
   * One message's full text body for the owner's display (the internal
   * detail route): decided as a read of it, with its thread's labels against
   * `hidden_labels`, and never provider context, so it is neither routed nor
   * recorded as taint. The route scopes the id to this session's results.
   */
  messageBody(principalId: string, policy: GooglePolicy | null | undefined, messageId: string, sessionId?: string | null): Promise<GoogleMessageBodyResult>;
}

/** A search cursor stands this long. */
const GOOGLE_CURSOR_TTL_MS = 30 * 60_000;
/** At most this many cursors are kept; the oldest goes first. */
const GOOGLE_CURSOR_LIMIT = 512;
/** The account's label list is reused this long for label names. */
const GOOGLE_LABEL_TTL_MS = 5 * 60_000;

const WRITES_UNAVAILABLE: GoogleError = { code: "unavailable", reason: "writes_unavailable",
  message: "Gmail changes are not available on this host yet: only search and read are. Nothing was changed." };
const SHAPE: GoogleError = { code: "transport_incompatible", reason: "unexpected_shape",
  message: "The Google transport answered in a shape brain-kit does not read." };
const CURSOR: GoogleError = { code: "invalid_input", reason: "cursor",
  message: "That cursor is not one this conversation's search for this query returned, or it expired. Search again without it." };
const NOT_RECORDED: GoogleError = { code: "recording_unavailable", reason: "recording_unavailable",
  message: "The read could not be recorded as untrusted input, so its content was withheld." };
const NOT_FOUND: GoogleError = { code: "not_found", reason: null, message: GOOGLE_NOT_FOUND_MESSAGE };

/** A refusal in the result envelope, bounded. A real miss reads exactly as a hidden target does. */
function refusal(tool: GmailToolName, error: GoogleError): GoogleToolResult {
  if (error.code === "not_found") return { ok: false, tool, error: NOT_FOUND };
  return { ok: false, tool, error: { code: error.code, reason: error.reason === null ? null : error.reason.slice(0, 64), message: error.message.slice(0, 500) } };
}

/** The decision's facts that only the turn knows. A host step that throws counts against the call. */
async function turnFacts(options: GoogleToolsHostOptions, turn: GoogleToolsTurn): Promise<GoogleDecisionFacts> {
  let principal: GooglePrincipalKind = "none";
  try { principal = options.principal(turn.principalId); } catch { /* Unknown is nobody. */ }
  let routed: RecipientRoutingRefusal | null = "recipient_unproven";
  try { routed = await turn.routing(GOOGLE_RECIPIENT); } catch { /* Unknown exposure is unproven. */ }
  let tainted = true;
  try { tainted = turn.tainted(); } catch { /* Unknown taint is tainted. */ }
  return { principal, posture: turn.posture, tainted, routing: routed ?? "allowed",
    // No host card yet; Google read approvals end locally in the MCP callback.
    card_available: false, turn_reversible_items: 0 };
}

/**
 * The policy the gate decides with: the turn's own, with the hidden-label
 * step deferred to the final decision, because only the read can give the
 * labels of what it targets. Every other step decides exactly as the final
 * decision will.
 */
function deferringHiddenLabels(policy: GooglePolicy | null | undefined): GooglePolicy | null | undefined {
  if (!policy || typeof policy !== "object" || !policy.gmail || typeof policy.gmail !== "object") return policy;
  return { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } };
}

const hiddenOf = (policy: GooglePolicy): readonly string[] => Array.isArray(policy.gmail?.hidden_labels) ? policy.gmail.hidden_labels : [];

/**
 * A target's fetch that failed before its labels were seen. While anything is
 * hidden it reads as a miss unless the failure says nothing about the target,
 * so no answer tells a hidden target from a missing one.
 */
function fetchFailure(policy: GooglePolicy, failure: GoogleError): GoogleError {
  return failure.code === "not_found" || (hiddenOf(policy).length > 0 && !isTargetIndependentFailure(failure)) ? NOT_FOUND : failure;
}

/**
 * These failures describe the credential, endpoint or call, never the target.
 * A denied approval is not one of them: Google may ask only about a target
 * that exists (plan §5).
 */
function isTargetIndependentFailure(failure: GoogleError): boolean {
  return failure.code === "unavailable" || failure.code === "rate_limited" || failure.code === "invalid_input"
    || (failure.code === "transport_incompatible" && ["catalog_shape", "catalog_pagination", "catalog_mismatch", "http_404"].includes(failure.reason ?? ""));
}

/** An answer for another id: a miss while anything is hidden, else a shape the host does not read. */
const mismatch = (policy: GooglePolicy): GoogleError => hiddenOf(policy).length > 0 ? NOT_FOUND : SHAPE;

/** A safe slice: never a lone surrogate at the cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function createGoogleToolsHost(options: GoogleToolsHostOptions): GoogleToolsHost {
  const now = options.now ?? Date.now;
  /** A failing log never changes an answer: the message is built inside the guard, so an error that cannot be shown is dropped too. */
  const report = (message: () => string) => { try { options.report?.(message()); } catch { /* Dropped. */ } };
  const shown = (error: unknown) => error instanceof Error ? error.message : String(error);
  const cursorTtl = options.cursorTtlMs ?? GOOGLE_CURSOR_TTL_MS;
  const labelTtl = options.labelTtlMs ?? GOOGLE_LABEL_TTL_MS;
  const cursors = new Map<string, { scope: string; query: string; token: string; expires: number }>();
  // One client per policy account; each request rechecks the credential.
  const clients = new Map<string, GoogleMcpClient>();
  const labelCache = new WeakMap<GoogleMcpClient, { at: number; labels: McpLabel[] }>();

  function mintCursor(scope: string, query: string, token: string): string {
    const at = now();
    for (const [key, entry] of cursors) if (entry.expires <= at) cursors.delete(key);
    while (cursors.size >= GOOGLE_CURSOR_LIMIT) cursors.delete(cursors.keys().next().value!);
    const cursor = `${GOOGLE_HOST_CURSOR_PREFIX}${randomBytes(18).toString("base64url")}`;
    cursors.set(cursor, { scope, query, token, expires: at + cursorTtl });
    return cursor;
  }

  /**
   * The account's label list, reused for a while; null when the policy does
   * not admit reading it (`names`) or it cannot be read, and then every name
   * is null.
   */
  async function labelsOf(transport: GoogleMcpClient, names: boolean, signal?: AbortSignal): Promise<McpLabel[] | null> {
    if (!names) return null;
    const cached = labelCache.get(transport);
    if (cached && now() - cached.at < labelTtl) return cached.labels;
    const read = await transport.execute("gmail.labels.list", {}, signal);
    if (!read.ok) return null;
    labelCache.set(transport, { at: now(), labels: read.value.labels });
    return read.value.labels;
  }

  /** Names for label ids from the account's list, without the hidden labels; none when the list could not be read. */
  const named = (labels: readonly McpLabel[] | null, hidden: readonly string[]): { labels?: GmailLabelDirectory } =>
    labels ? { labels: gmailLabelDirectory(labels.filter(label => !hidden.includes(label.labelId))) } : {};

  /** Probe before using cached labels, and build the client with the policy's account. */
  async function transportFor(account: string): Promise<{ ok: true; transport: GoogleMcpClient } | { ok: false; error: GoogleError }> {
    try {
      const status = await options.credential.status();
      if (status.state !== "available") {
        clients.clear();
        return { ok: false, error: { code: "unavailable", reason: status.reason, message: `Google is unavailable on this host: ${status.detail}` } };
      }
      let transport = clients.get(account);
      if (!transport) {
        transport = createGoogleMcpClient({ account, server: "gmail", fetch: options.fetch,
          accessToken: signal => options.credential.accessToken(signal),
          onInvalidToken: signal => options.credential.onInvalidToken(signal),
          // No read card yet (#4207/#5208): end locally, without sending an answer.
          approve: () => null });
        clients.clear();
        clients.set(account, transport);
      }
      return { ok: true, transport };
    } catch {
      return { ok: false, error: { code: "unavailable", reason: "probe_failed", message: "The Google availability check failed unexpectedly; the next call checks again." } };
    }
  }

  /**
   * Every label id in the thread of a read target: its own labels and, when
   * `hidden_labels` is not empty, those of every message of its thread. A
   * thread whose labels cannot be established is never clean: it reads as a
   * miss, as a hidden one does.
   */
  async function targetLabels(transport: GoogleMcpClient, policy: GooglePolicy, own: readonly string[], threadId: string | null, signal?: AbortSignal): Promise<string[] | GoogleError> {
    if (hiddenOf(policy).length === 0) return [...own];
    if (!isGmailThreadId(threadId)) return NOT_FOUND;
    const thread = await transport.execute("gmail.thread.get", { threadId, messageFormat: "MINIMAL" }, signal);
    if (!thread.ok) return fetchFailure(policy, thread.error);
    // An incomplete thread, or a message without label ids, leaves the labels unknown: a miss.
    const labels = thread.value.id === threadId && thread.value.messages.length > 0 ? gmailThreadLabelIds(thread.value) : null;
    return labels === null ? NOT_FOUND : [...new Set([...own, ...labels])];
  }

  /** The final decision, once the read gave the targets' labels: anything but admitted refuses. */
  function finalDecision(policy: GooglePolicy, operation: GoogleOperation, input: unknown, facts: GoogleDecisionFacts, labels: string[]): GoogleDecision {
    return decideGoogleCall(policy, { operation, input }, { ...facts, target_label_ids: labels });
  }

  async function search(turn: GoogleToolsTurn, transport: GoogleMcpClient, policy: GooglePolicy, input: GmailSearchInput, names: boolean): Promise<GmailSearchPayload | GoogleError> {
    const scope = turn.sessionId() ?? `turn:${turn.turnId}`;
    let token: string | undefined;
    if (input.cursor !== undefined) {
      const found = cursors.get(input.cursor);
      if (!found || found.expires <= now() || found.scope !== scope || found.query !== input.query) return CURSOR;
      token = found.token;
    }
    const [page, labels] = await Promise.all([
      transport.execute("gmail.search", { query: input.query, ...(input.limit !== undefined ? { pageSize: input.limit } : {}), ...(token !== undefined ? { pageToken: token } : {}) }, turn.signal),
      labelsOf(transport, names, turn.signal),
    ]);
    if (!page.ok) return page.error;
    const hidden = hiddenOf(policy);
    // Enforced on results, never on the query (plan §5): a hit whose thread carries a hidden label is absent.
    // A hit whose thread is incomplete or carries a message without label ids has unknown labels: absent too.
    const threads = hidden.length === 0 ? page.value.threads : page.value.threads.filter(hit => {
      const ids = hit.messages?.length ? gmailThreadLabelIds(hit) : null;
      return ids !== null && !ids.some(label => hidden.includes(label));
    });
    const cursor = page.value.nextPageToken ? mintCursor(scope, input.query, page.value.nextPageToken) : null;
    const context = { ...named(labels, hidden), cursor };
    // Google's counts include hidden threads, on this page or another, so no page carries one while anything is hidden.
    const filtered = hidden.length === 0 ? page.value : { threads };
    return input.view === "structured" ? { kind: "search", ...structuredGmailSearch(filtered, context) } : { kind: "search", ...contentGmailSearch(filtered, context) };
  }

  async function read(transport: GoogleMcpClient, policy: GooglePolicy, input: GmailReadInput, facts: GoogleDecisionFacts, operation: GoogleOperation, names: boolean, signal?: AbortSignal): Promise<GmailReadPayload | GoogleError> {
    const hidden = hiddenOf(policy);
    if (input.target === "labels") {
      const list = await transport.execute("gmail.labels.list", {}, signal);
      if (!list.ok) return list.error;
      labelCache.set(transport, { at: now(), labels: list.value.labels });
      // The label list is the owner's configuration (ruling 5): structured, whatever the view; hidden labels are not in it.
      return { kind: "labels", ...structuredGmailLabels(list.value.labels.filter(label => !hidden.includes(label.labelId))) };
    }
    const decide = (labels: string[]) => {
      const decision = finalDecision(policy, operation, input, facts, labels);
      return decision.outcome === "admitted" ? null : decision.outcome === "refused" ? decision.error : { code: "policy_denied" as const, reason: "needs_card", message: "This read needs an approval the host cannot ask for." };
    };
    const id = input.id!;
    const structured = input.view === "structured";
    if (input.target === "thread") {
      const [thread, labels] = await Promise.all([transport.execute("gmail.thread.get", { threadId: id, messageFormat: "FULL_CONTENT" }, signal), labelsOf(transport, names, signal)]);
      if (!thread.ok) return fetchFailure(policy, thread.error);
      if (thread.value.id !== id) return mismatch(policy);
      const established = thread.value.messages.length > 0 ? gmailThreadLabelIds(thread.value) : null;
      if (hidden.length > 0 && established === null) return NOT_FOUND;
      const refused = decide(established ?? [...new Set(thread.value.messages.flatMap(message => message.labelIds ?? []))]);
      if (refused) return refused;
      const context = named(labels, hidden);
      const projected = structured ? structuredGmailThread(thread.value, context) : contentGmailThread(thread.value, context);
      return projected ? { kind: "thread", ...projected } as GmailReadPayload : SHAPE;
    }
    if (input.target === "message") {
      const [message, labels] = await Promise.all([transport.execute("gmail.message.get", { messageId: id, messageFormat: "FULL_CONTENT" }, signal), labelsOf(transport, names, signal)]);
      if (!message.ok) return fetchFailure(policy, message.error);
      if (message.value.id !== id) return mismatch(policy);
      const targets = await targetLabels(transport, policy, message.value.labelIds ?? [], message.value.threadId ?? null, signal);
      if (!Array.isArray(targets)) return targets;
      const refused = decide(targets);
      if (refused) return refused;
      const context = named(labels, hidden);
      const projected = structured ? structuredGmailMessageResult(message.value, context) : contentGmailMessageResult(message.value, context);
      return projected ? { kind: "message", ...projected } as GmailReadPayload : SHAPE;
    }
    const [draft, labels] = await Promise.all([transport.execute("gmail.draft.get", { draftId: id, messageFormat: "FULL_CONTENT" }, signal), labelsOf(transport, names, signal)]);
    if (!draft.ok) return fetchFailure(policy, draft.error);
    const record = draft.value;
    if (record.id !== id) return mismatch(policy);
    // A draft with no message has no labels to establish: with anything hidden, it is not shown.
    if (!record.messageId && hidden.length > 0) return NOT_FOUND;
    const targets = record.messageId ? await targetLabels(transport, policy, record.labelIds ?? [], record.threadId ?? null, signal) : [];
    if (!Array.isArray(targets)) return targets;
    const refused = decide(targets);
    if (refused) return refused;
    const context = named(labels, hidden);
    const projected = structured ? structuredGmailDraft(record, context) : contentGmailDraft(record, context);
    return projected ? { kind: "draft", ...projected } as GmailReadPayload : SHAPE;
  }

  /** One call, decided and run; the caller records its audit line. */
  async function run(turn: GoogleToolsTurn, name: string, parsed: ReturnType<typeof parseGoogleToolCall>): Promise<GoogleToolResult> {
      if (!parsed.ok) return refusal(isGmailToolName(name) ? name : GMAIL_TOOL_NAMES.search, parsed.error);
      const tool = parsed.call.tool;
      if (!isGmailReadToolName(tool)) return refusal(tool, WRITES_UNAVAILABLE);
      const { operation, input } = parsed.call;
      try {
        const facts = await turnFacts(options, turn);
        let policy: GooglePolicy | null | undefined;
        // A policy the turn cannot give is one the decision cannot read.
        try { policy = turn.policy(); } catch { policy = {} as GooglePolicy; }
        // The gate: every step but the targets' labels, before anything is sent.
        const gate = decideGoogleCall(deferringHiddenLabels(policy), { operation, input }, facts);
        if (gate.outcome === "refused") return refusal(tool, gate.error);
        if (gate.outcome !== "admitted") return refusal(tool, { code: "policy_denied", reason: "needs_card", message: "This read needs an approval the host cannot ask for." });
        const admitted = policy!;
        const opened = await transportFor(admitted.account!);
        if (!opened.ok) return refusal(tool, opened.error);
        // Label names come from reading the label list, so only where the policy admits that read itself.
        const names = decideGoogleCall(admitted, { operation: "gmail.labels.list", input: { target: "labels" } }, facts).outcome === "admitted";
        const result = tool === GMAIL_TOOL_NAMES.search
          ? await search(turn, opened.transport, admitted, input as GmailSearchInput, names)
          : await read(opened.transport, admitted, input as GmailReadInput, facts, operation, names, turn.signal);
        if (!("kind" in result)) return refusal(tool, result);
        // Provenance before return: a content view taints first, and an unrecorded taint withholds it.
        if (result.view === "content") {
          const target = tool === GMAIL_TOOL_NAMES.read ? ` ${(input as GmailReadInput).target}` : "";
          try { await options.untrusted(turn, { tool, detail: `${operation}${target}` }); }
          catch (error) {
            report(() => `Gmail ${operation} taint not recorded, content withheld: ${shown(error)}`);
            return refusal(tool, NOT_RECORDED);
          }
        }
        return tool === GMAIL_TOOL_NAMES.search
          ? { ok: true, tool, result: result as GmailSearchPayload }
          : { ok: true, tool, result: result as GmailReadPayload };
      } catch (error) {
        report(() => `Gmail tool ${tool} failed: ${shown(error)}`);
        return refusal(tool, { code: "upstream_error", reason: null, message: "The Gmail read failed." });
      }
    }

  /** Records an audit line; never changes the answer. */
  async function audited(scope: () => GoogleAuditScope, event: () => GoogleCallAudit): Promise<void> {
    // Everything, the line's own fields included, is read inside the guard.
    try { if (options.audit) await options.audit(scope(), event()); }
    catch (error) { report(() => `Gmail call audit not recorded: ${shown(error)}`); }
  }

  return {
    async call(turn, call) {
      let tool: string = GMAIL_TOOL_NAMES.search;
      let parsed: ReturnType<typeof parseGoogleToolCall> | null = null;
      let result: GoogleToolResult;
      // Always an answer: nothing a call brings, or any step throws, escapes as a rejection.
      try {
        tool = call.tool;
        parsed = parseGoogleToolCall(tool, call.input);
        result = await run(turn, tool, parsed);
      } catch (error) {
        report(() => `Gmail tool ${String(tool)} failed: ${shown(error)}`);
        result = refusal(isGmailToolName(tool) ? tool : GMAIL_TOOL_NAMES.search, { code: "upstream_error", reason: null, message: "The Gmail read failed." });
      }
      const answer = result;
      await audited(() => {
        let sessionId: string | null = null;
        try { sessionId = turn.sessionId(); } catch { /* Unbound. */ }
        return { turnId: turn.turnId, sessionId, actor: turn.posture };
      }, () => ({ tool, operation: parsed?.ok ? parsed.call.operation : null, view: answer.ok ? answer.result.view : null,
        outcome: answer.ok ? "returned" : "refused", code: answer.ok ? null : answer.error.code, reason: answer.ok ? null : answer.error.reason }));
      return answer;
    },

    async messageBody(principalId, policy, messageId, sessionId = null) {
      const result = await body(principalId, policy, messageId);
      await audited(() => ({ turnId: null, sessionId, actor: "user" }), () => ({ tool: GOOGLE_MESSAGE_BODY_ROUTE, operation: "gmail.message.get",
        view: result.ok ? "content" : null, outcome: result.ok ? "returned" : "refused", code: result.ok ? null : result.error.code,
        reason: result.ok ? null : result.error.reason }));
      return result;
    },
  };

  async function body(principalId: string, policy: GooglePolicy | null | undefined, messageId: string): Promise<GoogleMessageBodyResult> {
      try {
        let principal: GooglePrincipalKind = "none";
        try { principal = options.principal(principalId); } catch { /* Unknown is nobody. */ }
        const input = { target: "message", id: messageId, view: "content" };
        // Display only, for the owner: no model text goes to Google and nothing returns to a turn.
        const facts: GoogleDecisionFacts = { principal, posture: "interactive", tainted: false, routing: "allowed", card_available: false, turn_reversible_items: 0 };
        const gate = decideGoogleCall(deferringHiddenLabels(policy), { operation: "gmail.message.get", input }, facts);
        if (gate.outcome !== "admitted") return { ok: false, error: gate.outcome === "refused" ? (gate.error.code === "not_found" ? NOT_FOUND : gate.error)
          : { code: "policy_denied", reason: "needs_card", message: "This read needs an approval the host cannot ask for." } };
        const opened = await transportFor(policy!.account!);
        if (!opened.ok) return { ok: false, error: opened.error };
        const message = await opened.transport.execute("gmail.message.get", { messageId, messageFormat: "FULL_CONTENT" });
        if (!message.ok) return { ok: false, error: fetchFailure(policy!, message.error) };
        if (message.value.id !== messageId) return { ok: false, error: mismatch(policy!) };
        const targets = await targetLabels(opened.transport, policy!, message.value.labelIds ?? [], message.value.threadId ?? null);
        if (!Array.isArray(targets)) return { ok: false, error: targets };
        const decision = finalDecision(policy!, "gmail.message.get", input, facts, targets);
        if (decision.outcome !== "admitted") return { ok: false, error: decision.outcome === "refused" ? (decision.error.code === "not_found" ? NOT_FOUND : decision.error) : SHAPE };
        return { ok: true, body: messageBodyOf(message.value) };
      } catch (error) {
        report(() => `Gmail message body failed: ${shown(error)}`);
        return { ok: false, error: { code: "upstream_error", reason: null, message: "The Gmail read failed." } };
      }
  }
}

/** The audit line's `tool` for the owner's display route, which is no model tool. */
const GOOGLE_MESSAGE_BODY_ROUTE = "gmail_message_body";

const isGmailToolName = (name: string): name is GmailToolName => (Object.values(GMAIL_TOOL_NAMES) as string[]).includes(name);

/** The full text body, bounded for display. */
function messageBodyOf(record: McpMessage): GmailMessageBody {
  const body = typeof record.plaintextBody === "string" ? record.plaintextBody : null;
  const shown = body === null ? null : cut(body, GMAIL_DETAIL_LIMITS.bodyChars);
  return { message_id: record.id, body_text: shown, body_length: body === null ? null : body.length, body_truncated: body !== null && shown!.length < body.length };
}
