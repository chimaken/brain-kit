/**
 * The host Gmail tools (#4207, epic #4201; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §6, §9). A hosted turn reaches Gmail only through these: the host holds the
 * credential (`./credential.ts`), binds the turn, decides every call with
 * the pure decision function in common under the turn's frozen policy, runs
 * the read through the Workspace MCP transport, enforces `hidden_labels` on
 * what came back, projects it into one of the two views, and records the
 * session's taint before any content view returns. It mirrors the host
 * GitHub tools (`../github/host.ts`).
 *
 * Per call, in this order (plan §6 steps 1 to 5, 10 and 13):
 *
 * 1. Write availability: a host built without write state refuses the four
 *    write tools `transport_incompatible/writes_unavailable` before input,
 *    audit or I/O.
 * 2. Input: the strict schema (`parseGoogleToolCall`) identifies the operation.
 *    A modify, a draft save, a send or a trash enters the write engine (`./write-engine.ts`),
 *    whose factories (`./gmail-writes.ts`) pre-read and write through this
 *    host's MCP client: each pre-read, and each approval answer that
 *    completes one, first passes the engine's fact-free check
 *    (`admitGoogleWriteRead`, #5519), and again at the request itself, after
 *    the transport's waits (`admitGoogleWriteRequest`, #5563); a pre-read
 *    Google asks approval for is answered as any read is, its repeat in the
 *    re-preparation after the card and the read-back of a draft the call
 *    wrote, under the credential whose token its write request carried, are
 *    answered for the write (`GoogleWriteReads`, #5517), and
 *    Google's confirmation of a write is answered only from the call's own
 *    approved card (#4211 scope 6).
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
 * 7. Names (#5268): a successful search or read records, with the chat's
 *    state, the subject, sender display name and date of each thread and
 *    message it returned, from what Google answered whatever the view
 *    (`./read-items.ts`), so a later read's card can name its mail. Display
 *    data: it never enters the result, and a failure to record it changes no
 *    answer.
 *
 * Search cursors are host-minted (`gc_` and 18 random bytes) and kept here,
 * in memory, bound to the conversation and the query that produced them:
 * Google's page token never reaches the model, and a cursor from another
 * conversation or for another query is refused (`invalid_input`, `cursor`).
 * The table is bounded and its entries expire; a restart forgets them, and
 * the model searches again.
 */
import {
  createGoogleWriteEngine,
  type GoogleWriteTurn,
  type GoogleWriteOptions,
} from "./write-engine.js";
import {
  admitUndoRead,
  answerUndoRead,
  createGoogleUndo,
  googleUndoRead,
  googleUndoReads,
  unsentUndoRead,
  type GoogleInverseReader,
  type GoogleUndoListing,
  type GoogleUndoRead,
  type GoogleUndoReads,
  type GoogleUndoResult,
} from "./undo.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import {
  admitGoogleWriteRead,
  admitGoogleWriteRequest,
  createGoogleReadApprovals,
  googleCredentialKey,
  googleWriteReads,
  type GoogleReadApprovalAudit,
  type GoogleReadApprovalStorage,
  type GoogleWriteReads,
} from "./read-approvals.js";
import { createItemGaps, itemsOf, mailSeen, seeMail, type GoogleMailSeen } from "./read-items.js";
import { randomBytes } from "node:crypto";
import { readGoogleGeneration } from "@schlessera/brain-common/internal/google-token";
import {
  createGoogleMcpClient,
  createGmailReads,
  gmailFetchFailure,
  gmailHiddenLabels,
  gmailMismatch,
  type GoogleMcpClient,
  type McpFetch,
  type McpInput,
  type McpMessage,
  type McpReadOperation,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  decideGoogleCall,
  googleAccountsMatch,
  parseGoogleToolCall,
  GOOGLE_HOST_CURSOR_PREFIX,
  GOOGLE_NOT_FOUND_MESSAGE,
  type GmailReadInput,
  type GmailSearchInput,
  type GoogleDecisionFacts,
  type GoogleError,
  type GoogleOperation,
  type GooglePolicy,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GMAIL_DETAIL_LIMITS,
  GMAIL_TOOL_NAMES,
  isGmailReadToolName,
  type GmailMessageBody,
  type GmailReadPayload,
  type GmailReadToolName,
  type GmailSearchPayload,
  type GmailToolName,
  type GoogleToolCall,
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
export function googlePrincipalKind(
  principal: Principal | null | undefined,
  authMode: AuthMode,
  at: number,
): GooglePrincipalKind {
  if (!principal || !isUsablePrincipal(principal, at)) return "none";
  return accountScope(principal, authMode) === "owner" ? "owner" : "not_owner";
}

/** Google's name as a provider-policy recipient (G2), as the Gemini provider's is. */
const GOOGLE_RECIPIENT = "google";

/** The turn a call belongs to, bound by the host, never by the call. */
export interface GoogleToolsTurn {
  readonly write?: GoogleWriteTurn;
  readonly turnId: string;
  /** Runtime-issued causing call id for card placement, never approval authority. */
  readonly sourceToolUseId?: string;
  readonly signal?: AbortSignal;
  readonly principalId: string;
  readonly sessionId: () => string | null;
  /** Voice cannot raise a card, but can use a read grant given on screen. */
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
  readonly policyHash?: () => string | null;
  readonly requestPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  readonly isCurrent?: () => boolean;
  readonly toolName?: (name: string) => string;
}

interface GoogleToolsHostOptions {
  /** Concrete host-owned state and live policy. */
  writes?: GoogleWriteOptions;
  /** This host's recorded inverses (`createGoogleInverseReader`): with `writes`, the owner's undo (#4217) runs through this host. */
  inverses?: GoogleInverseReader;
  readApprovals?: GoogleReadApprovalStorage;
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
  untrusted: (
    turn: GoogleToolsTurn,
    event: { tool: GmailReadToolName; detail: string },
  ) => Promise<void>;
  /**
   * Records one audit line per Google call except write availability refusals
   * (plan §6 step 13): the governance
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

type GoogleMessageBodyResult =
  | { ok: true; body: GmailMessageBody }
  | { ok: false; error: GoogleError };

/**
 * One confirmation Google asked for a write, and the host's answer: `card` for
 * Allow once on the call's own card, `undo` for Allow once on the owner's Undo
 * of exactly that request (#4217), `none` with why it declined.
 */
interface GoogleWriteConfirmationAudit {
  tool: string;
  choices: string[];
  answeredBy: "card" | "undo" | "none";
  choice: string | null;
  reason: string | null;
}

/** Who an audit line is attributed to: a turn's call, or the owner's display route. */
interface GoogleAuditScope {
  turnId: string | null;
  sessionId: string | null;
  actor: "interactive" | "voice" | "user";
}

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
  callId?: string;
  effect?: "read" | "reversible" | "irreversible";
  target?: string | null;
  decision?: "allowed" | "approved" | "declined" | "refused";
  admission?: "policy" | "remembered_approval" | "session_allowance" | null;
  decisionEventId?: number | null;
  /** Fixed diagnostics for authenticated audit readers; host-only detail stays in logs. */
  standingFailures?: Array<{
    store: "remembered_approvals" | "session_allowances";
    site: "read" | "reconcile" | "grant" | "reserve";
    errorClass: string;
    message: string;
  }>;
  approvals?: GoogleReadApprovalAudit[];
  /**
   * Google's confirmations of this call's writes (#4211 scope 6), metadata
   * only: the tool, the choices offered, and the host's answer, `card` only
   * once Allow once was sent. A request the transport declined itself
   * (`confirmation_unreadable`, `confirmation_repeated`) is kept too. Google's
   * text is never kept. At most 26: one per call of a modify's 25, and one
   * asked again.
   */
  confirmations?: GoogleWriteConfirmationAudit[];
  /** Owner-only causes for unreadable search hits; at most 25, with no ids or mail text. */
  omitted?: { count: number; causes: Pick<GoogleError, "code" | "reason">[] };
}

export interface GoogleToolsHost {
  /** Stop host-owned lock cleanup retries. */
  close?(): void;
  call(turn: GoogleToolsTurn, call: GoogleToolCall): Promise<GoogleToolResult>;
  /**
   * One message's full text body for the owner's display (the internal
   * detail route): decided as a read of it, with its thread's labels against
   * `hidden_labels`, and never provider context, so it is neither routed nor
   * recorded as taint. The route scopes the id to this session's results.
   */
  messageBody(
    principalId: string,
    policy: GooglePolicy | null | undefined,
    messageId: string,
    sessionId?: string | null,
  ): Promise<GoogleMessageBodyResult>;
  /**
   * The owner's undo of a recorded inverse (#4217, `./undo.ts`): its listing
   * for the journal, and one undo, through this host's credential, transport
   * and the write engine's account lock, recorded as a `google_call` audit
   * line (`tool` `gmail_undo`, `actor` `user`). Absent on a host without write
   * state.
   */
  undo?: {
    list(sessionId: string): GoogleUndoListing;
    run(principalId: string, sessionId: string, inverseId: string): Promise<GoogleUndoResult>;
  };
}

/** A search cursor stands this long. */
const GOOGLE_CURSOR_TTL_MS = 30 * 60_000;
/** At most this many cursors are kept; the oldest goes first. */
const GOOGLE_CURSOR_LIMIT = 512;
/** The account's label list is reused this long for label names. */
const GOOGLE_LABEL_TTL_MS = 5 * 60_000;

const WRITES_UNAVAILABLE: GoogleError = {
  code: "transport_incompatible",
  reason: "writes_unavailable",
  message:
    "Gmail changes are not available on this host: it keeps no Google write state. Nothing was changed.",
};
const SHAPE: GoogleError = {
  code: "transport_incompatible",
  reason: "unexpected_shape",
  message: "The Google transport answered in a shape brain-kit does not read.",
};
const CURSOR: GoogleError = {
  code: "invalid_input",
  reason: "cursor",
  message:
    "That cursor is not one this conversation's search for this query returned, or it expired. Search again without it.",
};
const CONNECTION_CHANGED: GoogleError = {
  code: "unavailable",
  reason: "connection_changed",
  message:
    "The Google connection changed or its generation could not be read. Search again without the cursor.",
};
const NOT_RECORDED: GoogleError = {
  code: "recording_unavailable",
  reason: "recording_unavailable",
  message: "The read could not be recorded as untrusted input, so its content was withheld.",
};
const NOT_FOUND: GoogleError = {
  code: "not_found",
  reason: null,
  message: GOOGLE_NOT_FOUND_MESSAGE,
};

/** A refusal in the result envelope, bounded. A real miss reads exactly as a hidden target does. */
function refusal(tool: GmailToolName, error: GoogleError): GoogleToolResult {
  if (error.code === "not_found") return { ok: false, tool, error: { ...NOT_FOUND } };
  return {
    ok: false,
    tool,
    error: {
      code: error.code,
      reason: error.reason === null ? null : error.reason.slice(0, 64),
      message: error.message.slice(0, 500),
    },
  };
}

/** The decision's facts that only the turn knows. A host step that throws counts against the call. */
async function turnFacts(
  options: GoogleToolsHostOptions,
  turn: GoogleToolsTurn,
): Promise<GoogleDecisionFacts> {
  let principal: GooglePrincipalKind = "none";
  try {
    principal = options.principal(turn.principalId);
  } catch {
    /* Unknown is nobody. */
  }
  let routed: RecipientRoutingRefusal | null = "recipient_unproven";
  try {
    routed = await turn.routing(GOOGLE_RECIPIENT);
  } catch {
    /* Unknown exposure is unproven. */
  }
  let tainted = true;
  try {
    tainted = turn.tainted();
  } catch {
    /* Unknown taint is tainted. */
  }
  return {
    principal,
    posture: turn.posture,
    tainted,
    routing: routed ?? "allowed",
    // This is the policy card, not Google's independent read approval.
    card_available: false,
    turn_reversible_items: 0,
  };
}

/**
 * The policy the gate decides with: the turn's own, with the hidden-label
 * step deferred to the final decision, because only the read can give the
 * labels of what it targets. Every other step decides exactly as the final
 * decision will.
 */
function deferringHiddenLabels(
  policy: GooglePolicy | null | undefined,
): GooglePolicy | null | undefined {
  if (!policy || typeof policy !== "object" || !policy.gmail || typeof policy.gmail !== "object")
    return policy;
  return { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } };
}

/** A safe slice: never a lone surrogate at the cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

interface GoogleConnection {
  identity: string;
  generation: string | symbol;
}
const sameConnection = (a: GoogleConnection | null, b: GoogleConnection): boolean =>
  a?.identity === b.identity && a.generation === b.generation;
type GoogleCallContext = {
  turn?: GoogleToolsTurn;
  audit: GoogleReadApprovalAudit[];
  omitted?: GoogleCallAudit["omitted"];
  seen?: GoogleMailSeen;
  /** A write call's own reads (#5517). */
  write?: GoogleWriteReads;
  /** The owner's undo's own reads (#4217): its precondition reads of its own targets are approved by the Undo click. */
  undo?: GoogleUndoReads;
  /** The undo's read in flight (#4217): the approval answer decided for it, recorded once it is sent. */
  undoRead?: GoogleUndoRead;
};

export function createGoogleToolsHost(options: GoogleToolsHostOptions): GoogleToolsHost {
  const now = options.now ?? Date.now;
  // One call's context: its turn, its approval audit, its omitted search hits (#4553) and, for a turn's call, the mail it received (#5268).
  const approvalScope = new AsyncLocalStorage<GoogleCallContext>();
  /** A failing log never changes an answer: the message is built inside the guard, so an error that cannot be shown is dropped too. */
  const report = (message: () => string) => {
    try {
      options.report?.(message());
    } catch {
      /* Dropped. */
    }
  };
  // Chats whose record of their results has a gap (#5268 review F1): their cards never say "not from this chat".
  const itemGaps = options.readApprovals
    ? createItemGaps(options.readApprovals.store, (message) => report(() => message), now)
    : undefined;
  const approvals = createGoogleReadApprovals({
    credential: options.credential,
    principal: options.principal,
    storage: options.readApprovals,
    now,
    report: (message) => report(() => message),
    itemGaps,
  });
  const shown = (error: unknown) => (error instanceof Error ? error.message : String(error));
  // Write factories reach Google through this host's client, so their pre-reads share its read approvals.
  const write = options.writes
    ? createGoogleWriteEngine(
        {
          ...options.writes,
          transport: async (account) => {
            const opened = await transportFor(account);
            return opened.ok ? { ok: true, client: opened.transport } : opened;
          },
        },
        options.principal,
        (message) => report(() => message),
        now,
      )
    : undefined;
  // The owner's undo (#4217) opens the account's client exactly as the writes do, and holds their account lock.
  const undo =
    options.writes && options.inverses && write
      ? createGoogleUndo({
          brainId: options.writes.brainId,
          inverses: options.inverses,
          state: options.writes.state,
          ready: () => options.writes!.ready(),
          resolveAccount: (alias) => options.writes!.resolveAccount(alias),
          currentPolicy: () => options.writes!.currentPolicy(),
          principal: options.principal,
          now,
          report: (message) => report(() => message),
          accountLock: (account, opts) => write.accountLock(account, opts),
          transport: async (alias) => {
            const opened = await transportFor(alias);
            return opened.ok ? { ok: true, client: opened.transport } : opened;
          },
        })
      : undefined;
  const cursorTtl = options.cursorTtlMs ?? GOOGLE_CURSOR_TTL_MS;
  const labelTtl = options.labelTtlMs ?? GOOGLE_LABEL_TTL_MS;
  const cursors = new Map<string, { token: string; connection: GoogleConnection }>();
  // Token-free bindings preserve a useful connection_changed refusal after a
  // purge. Both maps share the original 512-entry and 30-minute bounds.
  const cursorBindings = new Map<string, { scope: string; query: string; expires: number }>();
  let currentConnection: GoogleConnection | null = null;
  let reportedGeneration: string | undefined;
  // The shared labelCache is keyed by transport (createGmailReads in common's
  // google/mcp/reads.ts). Replace that transport when either file-backed key
  // changes, so an older in-flight read cannot populate the new cache.
  // Replacing a token file by hand outside brain google connect is unsupported:
  // restart the server or wait for both the label and cursor lifetimes to pass.
  const clients = new Map<
    string,
    { generation: GoogleConnection["generation"]; transport: GoogleMcpClient }
  >();
  const { read, labelsOf, targetLabels, finalDecision, searchResult } = createGmailReads(
    now,
    labelTtl,
  );

  function observeConnection(connection: GoogleConnection | null): void {
    currentConnection = connection;
    for (const [cursor, entry] of cursors) {
      if (!connection || !sameConnection(entry.connection, connection)) cursors.delete(cursor);
    }
  }

  function mintCursor(
    scope: string,
    query: string,
    token: string,
    connection: GoogleConnection,
  ): string | null {
    // Keep the call's starting keys. A later call may already have observed a
    // reconnect and purged them while this request was in flight.
    if (typeof connection.generation === "symbol" || !sameConnection(currentConnection, connection))
      return null;
    const at = now();
    for (const [key, entry] of cursorBindings)
      if (entry.expires <= at) {
        cursors.delete(key);
        cursorBindings.delete(key);
      }
    while (cursorBindings.size >= GOOGLE_CURSOR_LIMIT) {
      const key = cursorBindings.keys().next().value!;
      cursors.delete(key);
      cursorBindings.delete(key);
    }
    const cursor = `${GOOGLE_HOST_CURSOR_PREFIX}${randomBytes(18).toString("base64url")}`;
    cursorBindings.set(cursor, { scope, query, expires: at + cursorTtl });
    cursors.set(cursor, { token, connection });
    return cursor;
  }

  /**
   * The account's client, handing every successful answer's mail to the call
   * it belongs to (#5268). Observing sends nothing, and there is one wrapper
   * per client, so the label cache that is keyed by it still holds. It is
   * also the one place a write call's pre-reads leave this host: each passes
   * the call's fact-free check first (#5519), whichever factory sends it, and
   * its synchronous half again immediately before each of its requests leaves
   * (#5563). An owner's undo's reads leave here too, each request passing the
   * undo's live checks as it leaves (#4217).
   */
  function observed(client: GoogleMcpClient): GoogleMcpClient {
    return {
      start: (signal) => client.start(signal),
      async execute<O extends McpReadOperation>(
        operation: O,
        input: McpInput<O>,
        signal?: AbortSignal,
        hiddenLabels?: readonly string[],
      ) {
        const scope = approvalScope.getStore();
        // A write call's preparation reads only while nothing its pre-reads cannot change refuses it.
        const reads = scope?.write;
        // The phase the read begins in, taken before any wait: its requests go only while that preparation is open (#5563).
        const started = reads?.phase;
        const stop = await admitGoogleWriteRead(reads);
        if (stop) return { ok: false, error: stop };
        // The owner's undo's read (#4217): each of its requests, an approval's answer included, passes the undo's live checks
        // as it leaves, and the answer is recorded only then. The read's own scope names it to the approval it may raise.
        const undoReads = scope?.undo,
          undoRead = undoReads ? googleUndoRead() : undefined;
        const hooks = reads
          ? { admit: () => admitGoogleWriteRequest(reads, started) }
          : undoReads && undoRead
            ? { admit: () => admitUndoRead(undoReads, undoRead) }
            : undefined;
        // Pass the search's hidden labels through, so per-hit omissions (#4553) still apply. A write call's read is
        // checked again at each of its requests, after discovery, the account's semaphore and the token (#5563).
        const send = () => client.execute(operation, input, signal, hiddenLabels, hooks);
        const answer = undoRead
          ? await approvalScope.run({ ...scope!, undoRead }, send)
          : await send();
        if (undoRead && !answer.ok) unsentUndoRead(undoRead, answer.error);
        const seen = approvalScope.getStore()?.seen;
        if (answer.ok && seen) {
          try {
            seeMail(seen, operation, answer.value);
          } catch {
            /* Names are display data; they never change an answer. */
          }
        }
        return answer;
      },
      async write(tool, input, signal, hooks) {
        const reads = approvalScope.getStore()?.write;
        const draft = !!reads && (tool === "create_draft" || tool === "update_draft");
        // The credential the draft is written under: the one whose token the write request carried, as its final
        // admission passed (#5563). A token that named none binds nothing, so the owner answers the read-back.
        const used: { writer: string | null } = { writer: null };
        const admitted: typeof hooks = draft
          ? {
              admit: (credential) => {
                const refusal = hooks.admit(credential);
                if (!refusal) used.writer = credential;
                return refusal;
              },
              confirm: (request) => hooks.confirm(request),
              answer: () => hooks.answer(),
              unanswered: (request) => hooks.unanswered(request),
              unsent: (failure) => hooks.unsent(failure),
            }
          : hooks;
        const answer = await client.write(tool, input, signal, admitted);
        // The draft a write call's own request created or updated: its read-back is that call's to answer (#5517).
        if (draft && used.writer && answer.ok) {
          const id = (answer.value as { id?: unknown }).id;
          if (typeof id === "string") reads!.written.set(id, used.writer);
        }
        return answer;
      },
    };
  }

  /** Records what a successful result named, with the chat's state. Never part of the answer. */
  async function remember(
    turn: GoogleToolsTurn,
    result: GmailSearchPayload | GmailReadPayload,
  ): Promise<void> {
    const store = options.readApprovals?.store,
      seen = approvalScope.getStore()?.seen;
    if (!store || !seen || !itemGaps) return;
    let sessionId: string | null = null;
    try {
      sessionId = turn.sessionId();
    } catch {
      /* Unbound: no chat to keep names for. */
    }
    if (!sessionId) return;
    // A gap still held in memory is saved first: the chat's next call is the reconciler.
    await itemGaps.retry(sessionId);
    try {
      const { records, cut } = itemsOf(result, seen);
      if (records.length > 0) await store.recordItems(sessionId, records, now(), cut);
    } catch (error) {
      // The read still answers; the chat's record is marked incomplete, durably where it can be (review F1).
      await itemGaps.mark(sessionId, "record_failed", error);
    }
  }

  /** Probe before using cached labels, and build the client with the policy's account. */
  async function transportFor(
    account: string,
  ): Promise<
    | { ok: true; transport: GoogleMcpClient; connection: GoogleConnection }
    | { ok: false; error: GoogleError }
  > {
    try {
      const status = await options.credential.status(account);
      if (status.state !== "available") {
        clients.clear();
        observeConnection(null);
        reportedGeneration = undefined;
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: status.reason,
            message: `Google is unavailable on this host: ${status.detail}`,
          },
        };
      }
      if (!googleAccountsMatch(account, status.account?.email)) {
        clients.clear();
        observeConnection(null);
        reportedGeneration = undefined;
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: "account_mismatch",
            message:
              "The connected Google account differs from the policy account. Connect the policy account again.",
          },
        };
      }
      // status reads the current token's stored identity, never the access token.
      const identity = JSON.stringify([
        status.home.path,
        status.account!.email,
        status.account!.subject,
      ]);
      const readGeneration = status.home.path ? readGoogleGeneration(status.home.path) : null;
      const generationState = JSON.stringify([identity, readGeneration]);
      if (generationState !== reportedGeneration) {
        reportedGeneration = generationState;
        if (readGeneration === null)
          report(
            () =>
              "Google connection generation is unreadable or invalid. Gmail cache reuse and pagination are disabled. Run brain google connect to repair it.",
          );
      }
      const generation = readGeneration ?? Symbol("unknown generation");
      const connection = { identity, generation };
      observeConnection(connection);
      let cached = clients.get(identity);
      if (!cached || cached.generation !== generation) {
        // One observing wrapper per client (#5268), so the label cache keyed by it still holds.
        const transport = observed(
          createGoogleMcpClient({
            account,
            server: "gmail",
            fetch: options.fetch,
            // Each token names the connection it was issued under, so a write binds its draft to the credential it used (#5563).
            accessToken: async (signal) => {
              let credential: string | null = null;
              const token = await options.credential.accessToken(signal, account, (issued) => {
                credential = googleCredentialKey({ state: "available", ...issued });
              });
              return { token, credential };
            },
            onInvalidToken: (signal) => options.credential.onInvalidToken(signal, account),
            // Google's read approval (#4207): the owner's card, a session grant, or the search the read belongs to.
            approve: (request, signal) => {
              const scope = approvalScope.getStore();
              if (scope?.undo)
                return answerUndoRead(scope.undo, request, scope.audit, scope.undoRead);
              return approvals.approve(
                request,
                scope?.turn,
                scope?.audit ?? [],
                signal,
                scope?.write,
              );
            },
          }),
        );
        cached = { generation, transport };
        clients.clear();
        clients.set(identity, cached);
      }
      return { ok: true, transport: cached.transport, connection };
    } catch {
      clients.clear();
      observeConnection(null);
      reportedGeneration = undefined;
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason: "probe_failed",
          message: "The Google availability check failed unexpectedly; the next call checks again.",
        },
      };
    }
  }

  async function search(
    turn: GoogleToolsTurn,
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailSearchInput,
    names: boolean,
    connection: GoogleConnection,
  ): Promise<GmailSearchPayload | GoogleError> {
    const scope = turn.sessionId() ?? `turn:${turn.turnId}`;
    let token: string | undefined;
    if (input.cursor !== undefined) {
      const binding = cursorBindings.get(input.cursor);
      if (
        !binding ||
        binding.expires <= now() ||
        binding.scope !== scope ||
        binding.query !== input.query
      )
        return CURSOR;
      const found = cursors.get(input.cursor);
      if (!found || !sameConnection(found.connection, connection)) return CONNECTION_CHANGED;
      token = found.token;
    }
    const [page, labels] = await Promise.all([
      transport.execute(
        "gmail.search",
        {
          query: input.query,
          ...(input.limit !== undefined ? { pageSize: input.limit } : {}),
          ...(token !== undefined ? { pageToken: token } : {}),
        },
        turn.signal,
        gmailHiddenLabels(policy),
      ),
      labelsOf(transport, names, turn.signal),
    ]);
    if (!page.ok) return page.error;
    const audit = approvalScope.getStore();
    if (audit && page.omitted?.length)
      audit.omitted = { count: page.omitted.length, causes: page.omitted };
    const cursor = page.value.nextPageToken
      ? mintCursor(scope, input.query, page.value.nextPageToken, connection)
      : null;
    return searchResult(policy, input, page.value, labels, cursor);
  }

  /** One call, decided and run; the caller records its audit line. */
  async function run(
    turn: GoogleToolsTurn,
    name: string,
    parsed: ReturnType<typeof parseGoogleToolCall>,
    audit: Partial<GoogleCallAudit>,
  ): Promise<GoogleToolResult> {
    if (!parsed.ok)
      return refusal(isGmailToolName(name) ? name : GMAIL_TOOL_NAMES.search, parsed.error);
    const tool = parsed.call.tool;
    if (!isGmailReadToolName(tool)) {
      if (!write) return refusal(tool, WRITES_UNAVAILABLE);
      // The call's own reads, kept with its approval scope: the engine moves them through its phases (#5517).
      const reads = googleWriteReads();
      const scope = approvalScope.getStore();
      if (scope) scope.write = reads;
      return write(
        turn,
        { tool, input: parsed.call.input } as Parameters<typeof write>[1],
        parsed.call.operation as Parameters<typeof write>[2],
        audit,
        reads,
      );
    }
    const { operation, input } = parsed.call;
    try {
      // Clear invalid grants even when this call is refused before transport.
      try {
        await approvals.context(turn);
      } catch {
        /* The callback refuses unproven grant storage. */
      }
      const facts = await turnFacts(options, turn);
      let policy: GooglePolicy | null | undefined;
      // A policy the turn cannot give is one the decision cannot read.
      try {
        policy = turn.policy();
      } catch {
        policy = {} as GooglePolicy;
      }
      // The gate: every step but the targets' labels, before anything is sent.
      const gate = decideGoogleCall(deferringHiddenLabels(policy), { operation, input }, facts);
      if (gate.outcome === "refused") return refusal(tool, gate.error);
      if (gate.outcome !== "admitted")
        return refusal(tool, {
          code: "policy_denied",
          reason: "needs_card",
          message: "This read needs an approval the host cannot ask for.",
        });
      const admitted = policy!;
      const opened = await transportFor(admitted.account!);
      if (!opened.ok) return refusal(tool, opened.error);
      // Label names come from reading the label list, so only where the policy admits that read itself.
      const names =
        decideGoogleCall(
          admitted,
          { operation: "gmail.labels.list", input: { target: "labels" } },
          facts,
        ).outcome === "admitted";
      const result =
        tool === GMAIL_TOOL_NAMES.search
          ? await search(
              turn,
              opened.transport,
              admitted,
              input as GmailSearchInput,
              names,
              opened.connection,
            )
          : await read(
              opened.transport,
              admitted,
              input as GmailReadInput,
              facts,
              operation,
              names,
              turn.signal,
            );
      if (!("kind" in result)) return refusal(tool, result);
      // Provenance before return: a content view taints first, and an unrecorded taint withholds it.
      if (result.view === "content") {
        const target = tool === GMAIL_TOOL_NAMES.read ? ` ${(input as GmailReadInput).target}` : "";
        try {
          await options.untrusted(turn, { tool, detail: `${operation}${target}` });
        } catch (error) {
          report(() => `Gmail ${operation} taint not recorded, content withheld: ${shown(error)}`);
          return refusal(tool, NOT_RECORDED);
        }
      }
      // Only now is it this session's successful result: what it named is kept for a later read's card.
      await remember(turn, result);
      return tool === GMAIL_TOOL_NAMES.search
        ? { ok: true, tool, result: result as GmailSearchPayload }
        : { ok: true, tool, result: result as GmailReadPayload };
    } catch (error) {
      report(() => `Gmail tool ${tool} failed: ${shown(error)}`);
      return refusal(tool, {
        code: "upstream_error",
        reason: null,
        message: "The Gmail read failed.",
      });
    }
  }

  /** Records an audit line; never changes the answer. */
  async function audited(
    scope: () => GoogleAuditScope,
    event: () => GoogleCallAudit,
  ): Promise<void> {
    // Everything, the line's own fields included, is read inside the guard.
    try {
      if (options.audit) await options.audit(scope(), event());
    } catch (error) {
      report(() => `Gmail call audit not recorded: ${shown(error)}`);
    }
  }

  return {
    close: () => {
      write?.close();
      undo?.close();
    },
    async call(turn, call) {
      // Availability is first: a host without write state has no write path.
      // Reads stay usable, and nothing records a write attempt.
      if (
        !write &&
        [
          GMAIL_TOOL_NAMES.modify,
          GMAIL_TOOL_NAMES.trash,
          GMAIL_TOOL_NAMES.draft,
          GMAIL_TOOL_NAMES.send,
        ].some((tool) => tool === call.tool)
      )
        return refusal(call.tool, WRITES_UNAVAILABLE);
      const approvalAudit: GoogleReadApprovalAudit[] = [];
      const callScope: GoogleCallContext = { turn, audit: approvalAudit, seen: mailSeen() };
      let tool: string = GMAIL_TOOL_NAMES.search;
      let parsed: ReturnType<typeof parseGoogleToolCall> | null = null;
      let result: GoogleToolResult;
      const writeAudit: Partial<GoogleCallAudit> = {};
      // Always an answer: nothing a call brings, or any step throws, escapes as a rejection.
      try {
        tool = call.tool;
        parsed = parseGoogleToolCall(tool, call.input);
        result = await approvalScope.run(callScope, () => run(turn, tool, parsed!, writeAudit));
      } catch (error) {
        report(() => `Gmail tool ${String(tool)} failed: ${shown(error)}`);
        result = refusal(isGmailToolName(tool) ? tool : GMAIL_TOOL_NAMES.search, {
          code: "upstream_error",
          reason: null,
          message: "The Gmail read failed.",
        });
      }
      const answer = result;
      if (
        !answer.ok &&
        answer.error.code === "transport_incompatible" &&
        answer.error.reason === "writes_unavailable"
      )
        return answer;
      await audited(
        () => {
          let sessionId: string | null = null;
          try {
            sessionId = turn.sessionId();
          } catch {
            /* Unbound. */
          }
          return { turnId: turn.turnId, sessionId, actor: turn.posture };
        },
        () => ({
          tool,
          operation: parsed?.ok ? parsed.call.operation : null,
          view: answer.ok && "view" in answer.result ? answer.result.view : null,
          outcome: answer.ok ? "returned" : "refused",
          code: answer.ok ? null : answer.error.code,
          reason: answer.ok ? null : answer.error.reason,
          ...writeAudit,
          ...(approvalAudit.length ? { approvals: approvalAudit } : {}),
          ...(callScope.omitted ? { omitted: callScope.omitted } : {}),
        }),
      );
      return answer;
    },

    async messageBody(principalId, policy, messageId, sessionId = null) {
      const approvalAudit: GoogleReadApprovalAudit[] = [];
      const result = await approvalScope.run({ audit: approvalAudit }, () =>
        body(principalId, policy, messageId),
      );
      await audited(
        () => ({ turnId: null, sessionId, actor: "user" }),
        () => ({
          tool: GOOGLE_MESSAGE_BODY_ROUTE,
          operation: "gmail.message.get",
          view: result.ok ? "content" : null,
          outcome: result.ok ? "returned" : "refused",
          code: result.ok ? null : result.error.code,
          reason: result.ok ? null : result.error.reason,
          ...(approvalAudit.length ? { approvals: approvalAudit } : {}),
        }),
      );
      return result;
    },

    ...(undo
      ? {
          undo: {
            list: (sessionId: string) => undo.list(sessionId),
            async run(
              principalId: string,
              sessionId: string,
              inverseId: string,
            ): Promise<GoogleUndoResult> {
              // No turn and no card: the owner's Undo click approves only the undo's own precondition reads, once each; any other read is declined.
              const approvalAudit: GoogleReadApprovalAudit[] = [],
                audit: Partial<GoogleCallAudit> = {},
                reads = googleUndoReads();
              let result: GoogleUndoResult;
              try {
                result = await approvalScope.run({ audit: approvalAudit, undo: reads }, () =>
                  undo.undo(principalId, sessionId, inverseId, audit, reads),
                );
              } catch (error) {
                report(() => `Gmail undo failed: ${shown(error)}`);
                result = {
                  ok: false,
                  inverseId,
                  error: {
                    code: "unavailable",
                    reason: "state_unavailable",
                    message: "The undo could not be checked, so it did not run.",
                  },
                };
              }
              const answer = result;
              await audited(
                () => ({ turnId: null, sessionId, actor: "user" }),
                () => ({
                  tool: GOOGLE_UNDO_ROUTE,
                  operation: audit.operation ?? null,
                  view: null,
                  outcome: answer.ok ? "returned" : "refused",
                  code: answer.ok ? null : answer.error.code,
                  reason: answer.ok ? null : answer.error.reason,
                  ...(audit.callId ? { callId: audit.callId } : {}),
                  effect: "reversible",
                  target: audit.target ?? null,
                  ...(audit.confirmations ? { confirmations: audit.confirmations } : {}),
                  ...(approvalAudit.length ? { approvals: approvalAudit } : {}),
                }),
              );
              return answer;
            },
          },
        }
      : {}),
  };

  async function body(
    principalId: string,
    policy: GooglePolicy | null | undefined,
    messageId: string,
  ): Promise<GoogleMessageBodyResult> {
    try {
      let principal: GooglePrincipalKind = "none";
      try {
        principal = options.principal(principalId);
      } catch {
        /* Unknown is nobody. */
      }
      const input = { target: "message", id: messageId, view: "content" };
      // Display only, for the owner: no model text goes to Google and nothing returns to a turn.
      const facts: GoogleDecisionFacts = {
        principal,
        posture: "interactive",
        tainted: false,
        routing: "allowed",
        card_available: false,
        turn_reversible_items: 0,
      };
      const gate = decideGoogleCall(
        deferringHiddenLabels(policy),
        { operation: "gmail.message.get", input },
        facts,
      );
      if (gate.outcome !== "admitted")
        return {
          ok: false,
          error:
            gate.outcome === "refused"
              ? gate.error.code === "not_found"
                ? NOT_FOUND
                : gate.error
              : {
                  code: "policy_denied",
                  reason: "needs_card",
                  message: "This read needs an approval the host cannot ask for.",
                },
        };
      const opened = await transportFor(policy!.account!);
      if (!opened.ok) return { ok: false, error: opened.error };
      const message = await opened.transport.execute("gmail.message.get", {
        messageId,
        messageFormat: "FULL_CONTENT",
      });
      if (!message.ok) return { ok: false, error: gmailFetchFailure(policy!, message.error) };
      if (message.value.id !== messageId) return { ok: false, error: gmailMismatch(policy!) };
      const targets = await targetLabels(
        opened.transport,
        policy!,
        message.value.labelIds ?? [],
        message.value.threadId ?? null,
      );
      if (!Array.isArray(targets)) return { ok: false, error: targets };
      const decision = finalDecision(policy!, "gmail.message.get", input, facts, targets);
      if (decision.outcome !== "admitted")
        return {
          ok: false,
          error: {
            ...(decision.outcome === "refused"
              ? decision.error.code === "not_found"
                ? NOT_FOUND
                : decision.error
              : SHAPE),
          },
        };
      return { ok: true, body: messageBodyOf(message.value) };
    } catch (error) {
      report(() => `Gmail message body failed: ${shown(error)}`);
      return {
        ok: false,
        error: { code: "upstream_error", reason: null, message: "The Gmail read failed." },
      };
    }
  }
}

/** The audit line's `tool` for the owner's display route, which is no model tool. */
const GOOGLE_MESSAGE_BODY_ROUTE = "gmail_message_body";
/** The audit line's `tool` for the owner's undo (#4217), which is no model tool either. */
const GOOGLE_UNDO_ROUTE = "gmail_undo";

const isGmailToolName = (name: string): name is GmailToolName =>
  (Object.values(GMAIL_TOOL_NAMES) as string[]).includes(name);

/** The full text body, bounded for display. */
function messageBodyOf(record: McpMessage): GmailMessageBody {
  const body = typeof record.plaintextBody === "string" ? record.plaintextBody : null;
  const shown = body === null ? null : cut(body, GMAIL_DETAIL_LIMITS.bodyChars);
  return {
    message_id: record.id,
    body_text: shown,
    body_length: body === null ? null : body.length,
    body_truncated: body !== null && shown!.length < body.length,
  };
}
