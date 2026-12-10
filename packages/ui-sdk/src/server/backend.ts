/**
 * AgentBackend — the seam between the brain-ui server and whatever agent
 * runtime drives a conversation. Two first-party implementations exist:
 * @schlessera/brain-backend-pi (upstream pi SDK, OSS default) and
 * @schlessera/brain-backend-claude (Claude Agent SDK, flat-rate-subscription
 * path). One backend is active per deployment (v1).
 *
 * ## startTurn contract (rev 2 — parallel sessions)
 *
 * - Resolves when the turn has fully ended: after the backend emitted its
 *   terminal frame (`result`, or a pre-identity `error`).
 * - Ordinary turns MUST emit `session_info` before content once identity is known.
 *   Explicit autonomous mode reports `autonomous_identity` through activity.
 * - Multi-session servers require every session-scoped frame to carry
 *   `sessionId` (backends emit it whenever the session identity is known).
 * - Abort: the host owns the AbortController (user cancel + timeout). Work stops
 *   and resolves after a cancelled result, or a pre-identity error terminal.
 * - Runtime failures (agent crashed, provider unreachable) are emitted as an
 *   `error` frame and the promise RESOLVES — the wire consumer needs the
 *   frame either way. The promise REJECTS only for caller errors: a turn on a
 *   session that is already running (BackendBusyError), an unknown profileId,
 *   or unsupported resume/autonomous mode (BackendRequestError).
 * - Concurrency: busy-ness is PER SESSION. When `capabilities.concurrentSessions`
 *   is true, turns on different sessions run in parallel (the host enforces
 *   its own deployment-time cap); when false, the backend is a single-turn
 *   instance and the host serializes.
 * - Follow-up: when `capabilities.followUp` is true the backend implements
 *   `followUp()` — the host delivers mid-turn user messages into the RUNNING
 *   turn (frames keep flowing through the original turn's bridge). When
 *   false the host queues the message and starts it as the session's next
 *   turn after the current one resolves (`status: queued` on the wire).
 * - Shared-repo safety: backends serialize MUTATING tool executions across
 *   all their sessions through a WriteLock (see write-lock.ts) — two agents
 *   editing one working tree must never interleave writes/git operations.
 */

import type {
  ActivityTurnLifecycle,
  AskUserAnnotation,
  AskUserListSpec,
  AskUserRankSpec,
  AskUserFormSpec,
  AskUserFormLimits,
  AskUserFormAnswers,
  AskUserQuestion,
  BillingMode,
  ChatImageAttachment,
  ChatSession,
  ClientEnvironment,
  GeoCoords,
  GeoRequestOptions,
  ProfileUnavailableReason,
  ProviderInfo,
  ServerMessage,
  SessionHistoryMessage,
  ThinkingLevel,
} from "../protocol.js";

/**
 * A profile the backend is configured with but cannot run now, and why
 * (additive, #1044). `reason` is the closed `ProfileUnavailableReason` enum;
 * the host drops an entry with any other value and copies only these three
 * fields, so no backend-authored detail reaches a client.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export interface UnavailableProfile {
  id: string;
  label: string;
  reason: ProfileUnavailableReason;
}

/** @experimental Part of the `AgentBackend` seam. */
export interface BackendCapabilities {
  /** Explicit nonpersistent turns; does not claim containment or enable dispatch. */
  autonomous?: boolean;
  /**
   * Runs `autonomous.containment: "restricted"` turns inside the restricted
   * envelope (#676): a private network namespace, an explicit read envelope,
   * no ambient project configuration, and inference only through a
   * server-owned relay that holds the credential. Hosts dispatch untrusted
   * autonomous work only to a backend that advertises it.
   */
  restrictedAutonomous?: boolean;
  /** Can continue an existing session (startTurn with sessionId). */
  resume: boolean;
  /** Emits tool_approval_request round-trips via bridge.requestPermission. */
  permissions: boolean;
  /** Emits thinking_delta frames. */
  thinking: boolean;
  /** Accepts image attachments on startTurn. */
  attachments: boolean;
  /** Routes clarifying questions via bridge.askUser. */
  askUser: boolean;
  /** Reports known result.costUsd; unknown is null or absent, never a guessed zero. */
  costReporting: boolean;
  /** Turns on different sessions may run in parallel (busy-ness is per session). */
  concurrentSessions: boolean;
  /**
   * Mid-turn user messages are injected into the running turn via followUp().
   * false → the host queues them as the session's next turn (status: queued).
   */
  followUp: boolean;
  /**
   * Implements `removeSessionHistory` for an explicitly retired chat (#3229).
   * Absent or false: removal is unsupported, and a host refuses the deletion
   * before it retires anything.
   */
  historyRemoval?: boolean;
  /**
   * Serves `outputSpeed: "fast"` (#4310). Absent or false: the host refuses a
   * fast session for this backend before it starts, with
   * `fast_output_unavailable`, instead of running it at standard speed.
   */
  fastOutput?: boolean;
}

export type PermissionDecision =
  | {
      behavior: "allow";
      updatedInput?: Record<string, unknown>;
      always?: boolean;
      forSession?: boolean;
      networkScope?: import("../protocol.js").NetworkApprovalScope;
      grantedByGrant?: boolean;
    }
  | { behavior: "deny"; message: string; userDenied?: boolean };

/** @internal Host-only live update / expiry / grant-commit controller for Network taint cards (#4966, #3595). */
export interface NetworkCardController {
  /** Aborts when the waiting connection closes, expiring the card with `operation_cancelled`. */
  readonly signal?: AbortSignal;
  /** Re-evaluates what a safety or trust change means for this pending Network taint card. */
  evaluateChange():
    | "noop"
    | {
        action: "update";
        revision: string;
        description: string;
        network?: import("../protocol.js").NetworkApprovalOffer;
      }
    | { action: "withdraw"; reason: string }
    | { action: "settle_allowed"; reason: string };
  /** Final synchronous revalidation before settling a reply. */
  revalidate(expectedRevision?: string): string | null;
  /** Host-side grant persistence and sibling settlement for a chosen network scope (#3595). */
  commitScope?(
    scope: import("../protocol.js").NetworkApprovalScope | undefined,
    principalId: string,
    stillClaimed?: () => boolean,
  ): Promise<
    | {
        ok: true;
        scope?: import("../protocol.js").NetworkApprovalScope;
        grantedByGrant?: boolean;
        onSettled?: () => void;
        onAborted?: () => Promise<void> | void;
      }
    | {
        ok: false;
        reason: string;
        cause: "grant_storage_failed" | "safety_changed" | "operation_cancelled";
      }
  >;
  /** Called synchronously when this card is settled by a sibling or standing grant. */
  onGrantedByGrant?(
    scope: import("../protocol.js").NetworkApprovalScope | undefined,
    grantedClasses?: readonly string[],
  ): void;
}

export interface PermissionRequest {
  /** @internal Host snapshot for withdrawing stale cards; never client authority. */
  admissionSnapshot?: import("./admission-safety.js").AdmissionSafetySnapshot;
  /** @internal Host-only live controller for Network taint cards (#4966, #3595). */
  networkCard?: NetworkCardController;
  /**
   * @internal Host-only: withdraws a host-raised card whose question stopped
   * holding while it waited (#5550). Aborting `signal` expires the card
   * (`operation_cancelled`, with the abort reason as its text when that is a
   * string), and a card whose `deliverable()` is false when it would first be
   * delivered expires at once instead of waiting for a reconnect. A card
   * already delivered stays pending across a disconnect and is redelivered
   * on reconnect, as every approval is (#5573). Never sent to a client.
   */
  withdrawal?: { readonly signal: AbortSignal; deliverable?(): boolean };
  toolUseId: string;
  /** Causing tool call for a host-raised card; display correlation only. */
  sourceToolUseId?: string;
  toolName: string;
  input: Record<string, unknown>;
  description?: string;
  /**
   * What is being approved. "tool" (default) — a tool outside the
   * auto-allow list; the host may auto-answer from its remembered-tools
   * set and may offer "always allow". "command" — a destructive-pattern
   * confirmation for an otherwise auto-allowed tool; never remembered.
   */
  kind?: "tool" | "command" | "policy" | "actor" | "google";
  /**
   * This turn declared `enforceAllowedTools` and the tool is NOT on its
   * allowlist. The host must decide the request on its own merits: it may
   * neither answer it from its remembered "always allow" set nor add to that
   * set from the answer. A grant belongs to the posture it was given under,
   * and a narrower turn is a different posture in both directions.
   *
   * Absent (the default) the host behaves exactly as it always has.
   *
   * @experimental
   */
  outsideEnforcedAllowlist?: boolean;
  /**
   * Host-verified facts the card shows, display only (#4154). Sent with the
   * approval frame; never part of `input`, never compared with the answer,
   * never authority.
   */
  display?: import("../protocol.js").ApprovalDisplay;
  /** Card revision hash for in-place Network card updates (#4966). */
  revision?: string;
  /** Canonical origin grouping key (`[managed:]scheme://host:port`, #4966). */
  origin?: string;
  /** Host-advertised scopes and destination tuple for a tainted Network card (#3595). */
  network?: import("../protocol.js").NetworkApprovalOffer;
}

export interface AskUserResult {
  answers: Record<string, string>;
  annotations?: Record<string, AskUserAnnotation>;
}

/** The user's answers to an `ask_user_list`, keyed by item id. */
export interface AskUserListResult {
  answers: Record<string, string>;
  notes?: Record<string, string>;
}

export interface AskUserFormResult {
  answers: AskUserFormAnswers;
}

export interface AskUserRankResult {
  order: string[];
  unchanged: boolean;
}

export interface LocationFix {
  coords: GeoCoords;
  /** Epoch millis when the fix was taken. */
  timestamp: number;
}

/** Synchronous final host check, run before an allowance becomes usable. */
export type InputSafetyAdmissionCheck = () => string | null;
/** Host-only single-use dispatch handoff; never serialized to workers. */
export interface InputSafetyDispatchTicket {
  commit(validate?: InputSafetyAdmissionCheck): void;
  cancel(): Promise<void>;
}

/** @experimental Backend toolkit; may change before 1.0. Inputs of {@link admitToolDispatch}. */
export interface ToolDispatchAdmission {
  /** The bridge's `inputSafety`; absent on a host without one. */
  inputSafety: BackendBridge["inputSafety"] | undefined;
  toolUseId: string;
  /** The call site's synchronous check: a refusal reason, or `null`. It may throw. */
  validate: InputSafetyAdmissionCheck;
  /** The safety recordings still pending for this call, read afresh at each wait. */
  pending: () => Iterable<Promise<unknown>>;
  /** False where the call does not dispatch yet and a later admission step
   * takes its ticket (a Pi `bash` permission): no ticket, no `allowed`. */
  dispatchesNow: boolean;
  /** The call site's exposure step (publishing a grant), run synchronously
   * right after `commit`, with no await in between. It cannot be async: the
   * type admits no promise. A throw propagates and the committed ticket is
   * not cancelled. */
  expose?: () => undefined;
}

/**
 * @experimental Backend toolkit; may change before 1.0.
 *
 * The host's final admission of one tool call, the last step before the
 * backend lets it run: wait for pending safety recordings, validate, take a
 * dispatch ticket (on a host without tickets, `allowed` with the validator),
 * wait again, validate again, `commit(validate)`, then `expose`. When any step
 * before the exposure throws, the ticket is cancelled and the error rethrown;
 * how the refusal is recorded (`refused`, a deny answer) stays with the call
 * site. A refusal reason is thrown as an `Error` carrying it.
 */
export async function admitToolDispatch(admission: ToolDispatchAdmission): Promise<void> {
  const { inputSafety, toolUseId, validate, pending, dispatchesNow } = admission;
  const check = () => {
    const refusal = validate();
    if (refusal) throw new Error(refusal);
  };
  let ticket: InputSafetyDispatchTicket | undefined;
  try {
    for (const recording of pending()) await recording;
    check();
    if (dispatchesNow) {
      ticket = inputSafety?.prepareDispatch
        ? await inputSafety.prepareDispatch(toolUseId)
        : undefined;
      if (!ticket) await inputSafety?.allowed?.(toolUseId, validate);
    }
    for (const recording of pending()) await recording;
    check();
    ticket?.commit(validate);
  } catch (error) {
    try {
      await ticket?.cancel();
    } catch {
      /* The call site's refusal still denies dispatch. */
    }
    throw error;
  }
  admission.expose?.();
}

/** Host-owned causal view factory for an exact logical tool call. Never a grant. */
export type InputSafetyAdmissionView = (
  toolUseId: string,
  toolName: string,
  safety: import("./admission-safety.js").AdmissionSafety,
) => import("./admission-safety.js").AdmissionSafety;

/** Host-only collection status. This is evidence, never dispatch authority. */
export interface InputSafetyOutputStatus {
  readonly complete: boolean;
  readonly exitCode?: number;
  readonly stderr?: boolean;
  readonly truncated?: boolean;
}

/**
 * Host plumbing handed to the backend for one turn. `emit` delivers protocol
 * frames to the client; the request/response methods resolve when the user
 * answers and REJECT on cancel/disconnect — backends must translate a
 * rejection into the agent-appropriate tool error, never crash the turn.
 *
 * Optional members signal host capability: a backend only registers its
 * ask-user / location tooling when the corresponding method is present.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export interface BackendBridge {
  /** @internal Worker-to-host final admission after local rewrite/lock waits. Never an approval surface. */
  commitToolAdmission?(
    toolUseId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<void>;
  /** @internal Live host state, never sent to a worker or model provider. */
  admissionSafety?: import("./admission-safety.js").AdmissionSafety;
  /** @internal Host-owned versioned input collection. Await before executing a
   * tool and before returning its result to the provider. Never a grant. */
  inputSafety?: {
    /** Host-only causal view for this exact logical call. Cache it per id/tool.
     * Exclude only its own recorded input, never decisions, results, other
     * calls, pending/lost evidence or trust/authority changes. Never a grant. */
    forAdmission?: InputSafetyAdmissionView;
    ready(backendId: string, detectorVersion: number): Promise<void>;
    /** @internal Persist collector loss before refusing unqualified input. */
    unavailable?(): Promise<void>;
    begin(
      toolUseId: string,
      toolName: string,
      input: Readonly<Record<string, unknown>>,
      context?: { readonly cwd?: string },
    ): Promise<void>;
    /** `outputStatus.complete:false` retains an unknown search remainder even when
     * known rows were delivered. Omission grants no success exemption;
     * process-qualified search without status remains unknown, and
     * it is independent of the result's finalized exposure lifecycle. */
    result(
      toolUseId: string,
      toolName: string,
      output: string,
      finalized: boolean,
      segments?: readonly string[],
      outputStatus?: InputSafetyOutputStatus,
      context?: { readonly cwd?: string },
    ): Promise<void>;
    /** @internal A tool ran, but its result report was refused before `result`
     * could record it: the turn's chat keeps a permanent gap. Resolves once
     * that gap is durable. */
    lost?(toolUseId: string, toolName: string, cause: unknown): Promise<void>;
    /** @internal Tracks an in-flight admission hook (`PreToolUse`, `canUseTool`,
     * Pi `tool_call` or `permission` RPC) until it returns, so turn teardown
     * explicitly synchronizes with hook completion before deciding partial-write
     * non-delivery (#4514, #4940). Returns a synchronous release callback
     * invoked in the hook's `finally`. */
    trackHook?(toolUseId: string): () => void;
    /** @internal The runtime asks the backend to admit one call under this
     * id, for this tool. Call it once per admission, before the backend
     * decides anything about it, however many gates (hooks, callbacks) that
     * one admission passes through. An id admitted more than once, or under
     * more than one tool name, is never discharged by a refusal. A backend
     * that calls `refused` must call this too. */
    admitting?(toolUseId: string, toolName?: string): void;
    /** @internal The backend refused a call with this id. Every call `begin`
     * admits owes its `result` from then on; still owed when the turn ends,
     * it leaves the turn's chat a permanent gap. A refusal discharges it only
     * when it proves the call never ran: `denied` (the backend itself
     * answered the admission with a deny before the call could run), for an
     * id admitted exactly once and never `allowed`. Any other refusal (a
     * rejected request, a second admission of the id, a refusal after an
     * allow) leaves it to the recorded `result`. Every refusal refuses later
     * `begin` and `allowed` calls for the id. Call it for every refusal the
     * backend returns, before returning it. Never rejects. */
    refused?(toolUseId: string, denied?: boolean): Promise<void>;
    /** @internal The backend's last check before it lets this call run; from
     * then on no refusal under the id discharges its call. Call it before
     * returning every allow, and hand out nothing the call could use (a
     * grant, a capability) until it resolves; a backend that calls `refused`
     * must call this too. Rejects when the call's id was refused or its
     * latest `begin` did not complete; the backend then refuses the call
     * instead. `validate` runs synchronously inside the serialized step,
     * before the allowance is marked; a refusal never marks the call allowed. */
    allowed?(toolUseId: string, validate?: InputSafetyAdmissionCheck): Promise<void>;
    /** Prepare without recording dispatch. After every final wait/check, commit
     * synchronously immediately before exposing allowance. Cancel an unused
     * ticket on refusal; old hosts lacking this method retain conservative gaps. */
    prepareDispatch?(toolUseId: string): Promise<InputSafetyDispatchTicket>;
  };
  /** Validated, exact-base policy proposal; the server owns its explicit approval and write. */
  proposePolicyChange?(
    requestId: string,
    input: import("../tool-contracts/policy.js").PolicyChangeInput,
  ): Promise<import("../tool-contracts/policy.js").PolicyChangeReview>;
  /** Host-owned, turn-bound application. Absent means no authoritative route. */
  readBrainBase?(path: string): Promise<{ content: string; expectedBaseHash: string }>;
  applyBrain?(
    input: import("./brain-application.js").BrainApplicationInput,
    /**
     * The runtime-issued id of the tool call this application carries out,
     * where the backend has one: a card the host raises for it names that
     * call (#5126). Display correlation only, never authority.
     */
    sourceToolUseId?: string,
  ): Promise<import("./brain-application.js").BrainApplicationResult>;
  /**
   * Await before admitting any tool, by its name as the runtime calls it.
   * Resolves once the host's queued index updates cover every application
   * committed before this call, at once for a tool that does not read the
   * index. Rejects when that update failed: the backend refuses the tool with
   * the rejection's message, and the read never runs against a stale index.
   * `input` is the tool's input where the backend has it: the host may also
   * refuse a read it cannot serve current, such as a file this turn applied
   * read where the worker still sees the turn's startup bytes (#2848).
   */
  awaitIndex?(toolName: string, input?: Readonly<Record<string, unknown>>): Promise<void>;
  /** Narrow, turn-bound PNG mask application; never a general binary writer. */
  applyImageMask?(
    input: import("./brain-mask.js").BrainMaskInput,
  ): Promise<import("./brain-application.js").BrainApplicationResult>;
  emit(msg: ServerMessage): void;
  /** Synchronous server checkpoint before a no-grant denial; never an approval promise. */
  checkpointPermission?(req: PermissionRequest): void;
  requestPermission(req: PermissionRequest): Promise<PermissionDecision>;
  askUser?(requestId: string, questions: AskUserQuestion[]): Promise<AskUserResult>;
  /**
   * Ask the user to place every item of a list on one scale, in one card.
   * Resolves with the answers by item id; rejects on dismiss or cancel.
   */
  askUserList?(requestId: string, request: AskUserListSpec): Promise<AskUserListResult>;
  /** Complete id order; rejects on dismiss or cancel. */
  askUserRank?(requestId: string, request: AskUserRankSpec): Promise<AskUserRankResult>;
  /** Conditional form, with host-owned configurable bounds. */
  askUserForm?(requestId: string, request: AskUserFormSpec): Promise<AskUserFormResult>;
  askUserFormLimits?: AskUserFormLimits;
  getLocation?(options?: GeoRequestOptions): Promise<LocationFix>;
  /**
   * Ask the user to paint a mask over an image. Resolves with a PNG whose
   * fully transparent pixels mark the editable region; rejects if the user
   * cancels or no client is connected.
   */
  requestMask?(imagePath: string, instruction?: string): Promise<Uint8Array>;
  /**
   * Ask the user to mark up an image (#3975). Host-owned end to end: the host
   * opens the editor, receives the layer over its bounded upload route,
   * rechecks the source, authority and destination, writes the layer under
   * `.brain/scratch/markup/` and resolves with the receipt. Rejects when the
   * user closes the editor, the turn is cancelled or any recheck refuses.
   * Absent means the host cannot apply markup, and the tool refuses.
   */
  requestImageMarkup?(
    input: import("../tool-contracts/bridge.js").RequestImageMarkupInput,
  ): Promise<import("../tool-contracts/bridge.js").ImageMarkupPayload>;
  /**
   * Prune scratch after a tool writes. `produced` names canonical, slash-separated
   * brain-relative files that the host MUST retain for this pass, alongside its
   * retained-conversation pins. Never rejects; absent when there is no scratch pass.
   */
  pruneScratch?(produced?: readonly string[]): Promise<void>;
  /**
   * Side channel for activity enrichment the wire protocol deliberately does
   * not carry to chat clients (subagent lifecycle/usage, transcript
   * excerpts). Present only when the host records activity; backends treat
   * it as fire-and-forget and MUST NOT let a throwing reporter fail a turn.
   */
  activity?(event: BackendActivityEvent): void;
  /**
   * Read the host's activity record — the same data the UI reads — so the
   * agent can answer "what ran / what is running?" from the record instead
   * of log forensics. Present only when the host records activity; backends
   * expose it as a read-only tool.
   */
  queryActivity?(query: ActivityQuery): Promise<ActivityQueryResult>;
  /** Host-selected scope and provenance; every call rechecks current authority. */
  inboxList?(input: import("../tool-contracts/inbox.js").InboxListInput): Promise<{
    items: import("../protocol.js").InboxItem[];
    threads: import("../protocol.js").InboxThread[];
  }>;
  inboxGet?(input: import("../tool-contracts/inbox.js").InboxGetInput): Promise<{
    item: import("../protocol.js").InboxItem;
    thread: import("../protocol.js").InboxThread;
  }>;
  inboxAdd?(
    input: import("../tool-contracts/inbox.js").InboxAddInput,
  ): Promise<{ created: boolean; threadId: string; itemId: string }>;
  resolveAction?(
    input: import("../tool-contracts/inbox.js").ResolveActionInput,
  ): Promise<{ replay: boolean; followUpId?: string }>;
  completeShare?(
    input: import("../tool-contracts/inbox.js").CompleteShareInput,
  ): Promise<import("../tool-contracts/inbox.js").CompleteShareResult>;
  /**
   * Shared reference source and managed worktrees (#2432). The host binds the
   * principal, turn and worker generation; the call carries only the tool and
   * its parsed input. Immutable reads additionally carry the runtime's actual
   * toolCallId separately from model-authored input. Refusals resolve as `{ ok: false }`.
   */
  referenceAccess?(
    call: import("../tool-contracts/reference.js").ReferenceToolCall,
  ): Promise<import("../tool-contracts/reference.js").ReferenceToolResult>;
  /**
   * External compute (#3108). The host binds the caller (principal, session
   * and turn), the turn's frozen policy, posture, approval surface and
   * credentials; the call carries only the tool, its parsed input and the
   * model's call id. Refusals resolve as `{ ok: false, error }`.
   */
  compute?(
    call: import("../tool-contracts/compute.js").ComputeToolCall,
  ): Promise<import("../tool-contracts/compute.js").ComputeToolResult>;
  /**
   * One Apify operation (#3162). The host binds principal, session, turn,
   * posture and approvals from the authenticated turn and holds the
   * credential; the call carries the operation's parsed input only.
   */
  apify?(
    call: import("../tool-contracts/apify.js").ApifyToolCall,
  ): Promise<import("../tool-contracts/apify.js").ApifyToolResult>;
  /**
   * One host GitHub tool (#3797). The host binds principal, session and turn
   * and holds the dedicated credential; the call carries the tool's parsed
   * input only. Every refusal resolves as `{ ok: false, tool, error }`.
   */
  github?(
    call: import("../tool-contracts/github.js").GithubToolCall,
  ): Promise<import("../tool-contracts/github.js").GithubToolResult>;
  /**
   * One host Gmail tool (#4207). The host binds principal, session, turn,
   * posture and the turn's frozen policy, holds the Google credential and
   * records the session's taint before a content result returns; the call
   * carries the tool's parsed input only. Every refusal resolves as
   * `{ ok: false, tool, error }`.
   */
  google?(
    call: import("../tool-contracts/google.js").GoogleToolCall,
    /** Runtime-issued causing call id; display correlation only, never authority. */
    sourceToolUseId?: string,
  ): Promise<import("../tool-contracts/google.js").GoogleToolResult>;
  /**
   * The Google note rule (#5126), asked before a write the backend runs
   * itself would put text into the brain: a native file write or edit, a
   * shell command, or a brain write tool. The host checks the text against
   * the chat's Google content results and may first ask the owner on a card.
   * Resolves null when the write may go on exactly as given, or the refusal
   * the model is told; it never throws for a refusal. Absent where no Google
   * host runs, and then every write goes on as before. The call carries the
   * tool's name and its input only; the host binds the chat.
   */
  googleNoteRule?(write: {
    toolUseId: string;
    toolName: string;
    input: unknown;
  }): Promise<string | null>;
  /**
   * Read one composer original the calling session was sent (#3154). The
   * host binds session, principal and turn, re-checks the reference and the
   * digest, and enforces every bound; the call carries the parsed input only.
   * Every refusal resolves as a result with its outcome.
   */
  readAttachment?(
    input: import("../tool-contracts/attachment.js").ReadAttachmentInput,
  ): Promise<import("../tool-contracts/attachment.js").AttachmentReadResult>;
  /**
   * One host-owned web tool call (#3685): `web_search`, `fetch_content`,
   * `get_search_content` or `source_check`. The host binds principal, session,
   * turn, profile, policy revision and cancellation from the authenticated
   * turn, runs the call in its own executor and maps result handles to the
   * calling session; the call carries the parsed input and the model's call id
   * only. Every refusal resolves as `{ ok: false, error }`.
   */
  webAccess?(
    call: import("../tool-contracts/web.js").WebToolCall,
  ): Promise<import("../tool-contracts/web.js").WebToolEnvelope>;
}

/** A read over the activity record, shaped for model consumption. */
export interface ActivityQuery {
  /** Roadblocks only; default actionable excludes abandoned before aggregation. */
  remedy?: "actionable" | "all" | "guidance" | "capability" | "abandoned";
  scope: "running" | "recent" | "run" | "rollups" | "inbox" | "roadblocks";
  /** Required for scope "run". */
  runId?: string;
  /** Window for "recent"/"rollups"/"roadblocks", in hours back from now (default 24). */
  hoursBack?: number;
  limit?: number;
}

/** JSON-serializable result; the exact shape is the host's and may grow. */
export type ActivityQueryResult = Record<string, unknown>;

/**
 * Backend-reported activity enrichment. The host derives baseline spans from
 * the frames it already relays; these events add what only the backend sees.
 */
interface PolicyCommandRecord<L extends "commands.deny" | "commands.confirm"> {
  tool: string;
  input: string;
  inputTruncated: boolean;
  rule: { list: L; index: number; pattern: string; reason?: string };
  policyHash: string | null;
}

export type BackendActivityEvent =
  | {
      /** Host cleanup facts may arrive after the turn ended; no provider-facing content. */
      kind: "worker_cleanup";
      state: "retrying" | "resolved";
      bytes: number;
      turnTempBytes: number;
      errorClass?: string;
      message?: string;
    }
  | {
      kind: "prompt_prefix";
      prefix: import("../protocol.js").PromptPrefixFingerprint;
      resumed: boolean;
    }
  | { kind: "first_request_cache"; usage: import("../protocol.js").FirstRequestCacheUsage }
  | {
      /** Executing main model, never inferred from helper usage. Scoped to this startTurn bridge. */
      kind: "main_model";
      model: string;
      sessionId: string;
    }
  | {
      /** Supported per-request title provenance, separate from root/child receipts.
       * Reported after worker/exporter shutdown, before the terminal result. */
      kind: "claude_title_usage";
      coverage: "observed" | "partial" | "unknown";
      receipts: Array<{
        receiptId: string;
        source: "generate_session_title";
        usage: import("../protocol.js").TurnUsage;
        costUsd?: number;
      }>;
    }
  | {
      /** Claude session-cumulative evidence, never a turn receipt or helper classifier. */
      kind: "claude_session_usage";
      completed?: import("../protocol.js").TurnUsage;
      cumulative?: import("../protocol.js").TurnUsage;
      reportedCostUsd?: number;
    }
  | { kind: "budget_backstop" }
  | {
      /** Cumulative completed-response inference usage for interactive and voice turns. */
      kind: "usage";
      usage: import("../protocol.js").TurnUsage;
      atToolBoundary: boolean;
    }
  | {
      /** Cumulative completed responses only; never an invoice for the whole turn. */
      kind: "autonomous_usage";
      usage: import("../protocol.js").TurnUsage;
      /** The sequential runtime is executing tools from a fully received response. */
      atToolBoundary: boolean;
    }
  | {
      /** Runtime identity without advertising a resumable interactive session. */
      kind: "autonomous_identity";
      runtimeSessionId: string;
      backendId: string;
      profileId?: string;
    }
  | {
      kind: "subagent_started";
      /** The Agent tool call that spawned this subagent. */
      toolUseId: string;
      taskId?: string;
      subagentType?: string;
      description?: string;
      /** 1 for a top-level subagent, N+1 nested. */
      depth?: number;
    }
  | {
      kind: "subagent_status";
      toolUseId: string;
      status: "running" | "completed" | "failed" | "killed" | "paused";
      usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
      summary?: string;
    }
  | {
      kind: "subagent_transcript";
      toolUseId: string;
      role: "assistant" | "user";
      text: string;
    }
  | {
      /**
       * The backend refused a permission request instead of putting it to the
       * bridge (`noGrantSurface`). The host records a user's denial as the
       * card is answered, inside `requestPermission`; this one never gets
       * there, so it is reported here rather than left to close as the
       * backend's own error tool result.
       */
      kind: "permission_denied";
      /** The tool call the refusal belongs to. */
      toolUseId: string;
      /** The request that would have been raised, had anyone been able to answer it. */
      requestKind: "tool" | "command" | "policy" | "actor" | "google";
      /** Why, in the words the model was given. */
      reason: string;
    }
  | {
      kind: "outward_classification";
      toolUseId: string;
      /** Observation only; an egress guard must validate live authority itself. */
      classification: import("./outward-actions.js").OutwardClassification;
      /** Decision for this exact input; observational, not an egress grant. */
      decision: "allow" | "deny" | "refused";
    }
  | {
      kind: "outward_action";
      toolUseId: string;
      payload: {
        tool: string;
        input: string;
        inputTruncated: boolean;
        action: "git_push" | "gh_write" | "mcp_tool" | "http_write";
        target: string | null;
        historyRewrite: boolean;
        tainted: boolean;
        decision: "policy_allowed" | "approved" | "declined" | "refused";
        rule: { list: "outward.allow"; index: number; pattern: string } | null;
      };
    }
  | {
      /** A captured command rule refused this exact input before execution. */
      kind: "policy_block";
      toolUseId: string;
      payload: PolicyCommandRecord<"commands.deny">;
    }
  | {
      /** The existing per-use card's answer for a captured policy command rule. */
      kind: "policy_confirm";
      toolUseId: string;
      payload: PolicyCommandRecord<"commands.confirm"> & {
        /** `host_stopped`: the host itself stopped the turn while it waited (#4565). */
        decision: "approved" | "declined" | "timed_out" | "cancelled" | "host_stopped";
      };
    }
  | {
      /**
       * What the backend's runtime said about itself as the turn started: the
       * versions that actually ran, the credential it selected, and the billing
       * mode that credential implies. Observed, not classified — the host
       * records it next to the profile's classification, and a profile whose
       * policy the observation contradicts is flagged.
       */
      kind: "runtime_observed";
      runtime?: { name: string; version: string };
      sdk?: { name: string; version: string };
      /** The credential fields the runtime reported, in its own terms. */
      credential?: Record<string, string>;
      /** Derived from `credential`; "unknown" when it cannot be told. */
      billing: BillingMode | "unknown";
      /** What the turn's profile requires. */
      policy?: BillingMode;
      /** Set when `billing` contradicts `policy`: why, in one sentence. */
      policyViolation?: string;
      /** Whether this is the runtime the backend's behaviour was measured against. */
      measured?: boolean;
    }
  | {
      /**
       * The turn failed because the runtime could not authenticate — a
       * rejected or expired credential, an account on hold, a subscription
       * check that refused the turn. Recorded as its own failure class, apart
       * from other errors, so an operator is told to log in again.
       */
      kind: "auth_failure";
      /** The runtime's own class for it, e.g. `authentication_failed`. */
      errorClass: string;
      message?: string;
    }
  | {
      /**
       * The turn's worker hit a host resource limit (#1660): reported once per
       * new hit, next to the step that caused it, and once more if the limit
       * ended the worker (`fatal`). Each hit names the limit, where it is
       * enforced, its configured value and how many times the kernel counted it.
       */
      kind: "resource_limit";
      limits: Array<{
        limit: "processes" | "data" | "file_size" | "memory" | "pids" | "cpu";
        source: "rlimit" | "cgroup";
        value: number;
        events: number | null;
      }>;
      fatal: boolean;
    }
  | {
      /**
       * A file the answer linked in turn temp (#1655), copied into persistent
       * scratch after the worker exited; the stored answer now links the copy.
       * Quiet: the host keeps it as a governance event and shows nothing.
       */
      kind: "promotion";
      /** The linked path as the worker saw it. */
      source: string;
      /** Brain-relative, below `.brain/scratch/turns/<turnId>/`. */
      destination: string;
      bytes: number;
      /** The link destination as the answer wrote it. */
      originalLink: string;
      /** The link destination the stored answer has now. */
      rewrittenLink: string;
      /**
       * Other destinations the answer wrote for the same file (another
       * spelling, a fragment), each with what the stored answer has now.
       * Absent when there were none (#1698).
       */
      aliases?: Array<{ originalLink: string; rewrittenLink: string }>;
    }
  | {
      /** A linked turn-temp file that was not copied; the answer keeps the link as written (#1655). */
      kind: "promotion_refused";
      source: string;
      originalLink: string;
      reason: TurnTempPromotionRefusal;
      /** The size seen, or copied before a bound stopped the copy; null when unknown. */
      bytes: number | null;
      /** The bound that refused it; null when no byte bound applies. */
      limitBytes: number | null;
    }
  | {
      /**
       * The agent purged turn temp with the `turn_temp` tool (#1703). Quiet:
       * the host keeps it as a governance event and shows nothing.
       */
      kind: "turn_temp_purge";
      /** The bounded walk stopped before every requested entry could be visited. */
      truncated: boolean;
      /** Everything in turn temp, rather than named paths. */
      all: boolean;
      /** Named files the answer links were removed too. */
      force: boolean;
      /** The paths as the agent named them (the first 50); empty with `all`. */
      paths: string[];
      /** Files and directories removed. */
      removedEntries: number;
      /** How much the turn-temp tmpfs shrank. */
      freedBytes: number;
      /** Files kept because the answer links them (the first 50). */
      skippedLinked: string[];
      /** Paths not removed for another reason: outside turn temp, missing, unreadable. */
      skippedOther: number;
      /** Turn temp's use and allowance after the purge. */
      usedBytes: number;
      limitBytes: number;
    };

/** Why a linked turn-temp file was not promoted (#1655). */
export type TurnTempPromotionRefusal =
  | "file_too_large"
  | "turn_too_large"
  | "not_regular_file"
  | "symlink"
  | "multiple_links"
  | "missing"
  | "io_error"
  | "scratch_unavailable";

// The subscription auth actions are part of the wire (`TurnFailure.authAction`,
// #575), so they live beside it; the server entry keeps exporting them, from
// the protocol module directly, so this module loads no protocol value.
export type { SubscriptionAuthAction } from "../protocol.js";
// The failure-class leaf has no value imports of its own (#4310 uses one class).
import { FIRST_PARTY_FAILURE_CLASSES } from "../failure-classes.js";

/** @experimental Part of the `AgentBackend` seam. */
export interface StartTurnRequest {
  /** @internal Host-only startup observations; never serialized or sent to the provider. */
  startupTiming?: {
    start(name: string): () => void;
    /** Duration from the worker's own clock, timestamped at host receipt. */
    worker(name: string, durationMs: number): void;
    /** A positive omitted count reports observations not retained by the SDK sampler. */
    missing(name: string, omitted?: number): void;
    mcpInit?(servers: NonNullable<ActivityTurnLifecycle["backendMcpInit"]>): void;
    /** First authorized inference route received, before admission and upstream dispatch. */
    received(): void;
  };
  /** @internal Static configured limits, snapshotted once into the session append. */
  sessionBudgetLimits?: string;
  /** @internal Actionable threshold notices, delivered only as owned new tail context. */
  budgetContext?: string;
  /** @internal Host-prepared native immutable input owner; non-governed workers retain one reference per child. */
  workerStartupView?: import("./host-types.js").WorkerStartupView;
  /** @internal Parent-owned lifecycle control; never serialized into a worker. */
  workerStarted?: (worker: import("./host-types.js").WorkerLifecycleControl) => void;
  /**
   * @internal Server-only evidence of where one call actually ran, reported
   * before its `tool_result` and never serialized into a worker (#2834).
   * `host_bridge`: its body ran in the host's handler for its tool;
   * `worker_read` / `worker_write`: a first-party file tool read or wrote in a
   * worker that loaded no extension code. A call without evidence is unproven.
   */
  toolExecution?: (toolUseId: string, path: "host_bridge" | "worker_read" | "worker_write") => void;
  /**
   * @internal What the turn's host inference relay actually sends to,
   * reported once the relay has started and before any model request,
   * whatever the provider folders (#5550): the exact origin
   * (`scheme://host[:port]`) it forwards to, and the billing class of what
   * it sends there (`subscription` for a login, `api` for a key): the
   * credential its requests carry after configured header precedence,
   * classified from the credential resolution itself (#5573), never from a
   * profile the turn does not run. A credential with no class, such as one
   * that would send a login and a key together, is reported as `null`: the
   * turn runs, and the host names no training recipient for it, so its
   * Google calls are refused, naming that credential as the cause. The relay
   * forwards to no other origin and refuses a request whose credential would
   * send another class. The host names the turn's
   * Google training recipient from this report alone: a turn that never
   * reports, including every turn not on the relay, sends no Google result
   * to its model, and a second report that differs leaves it with none.
   * Never serialized into a worker.
   */
  inferenceRelayOrigin?: (
    origin: string,
    billing: import("../protocol.js").BillingMode | null,
  ) => void;
  /**
   * @internal Host-only observation of validated native memory copy-out, never a worker/client destination.
   * The host may record the note asynchronously; a backend awaits the result before the next note or exit.
   */
  persistClaudeMemory?: (
    change: {
      directory: string;
      note: string;
      before: Uint8Array | null;
      beforeMode: number;
      after: Uint8Array;
    } | null,
    save: () => void,
  ) => void | Promise<void>;
  /** @internal Host-resolved filesystem view, never a client or model grant. */
  workerSandbox?: import("./host-types.js").WorkerSandbox;
  /**
   * @internal Host-admitted provider folder masks for the restricted
   * autonomous envelope, which prepares its own sandbox (#2691).
   */
  workerProviderMasks?: import("./host-types.js").WorkerProviderMasks;
  /** @internal The restricted envelope's turn data tree (#2848), as `workerProviderMasks`. */
  workerDataTree?: import("./host-types.js").WorkerDataTree;
  /** @internal The host's shared contention locks, including server applications. */
  workerLock?: import("./keyed-lock.js").KeyedLock;
  /** Server-only explicit mode. Absent preserves the ordinary session contract. */
  autonomous?: AutonomousTurnOptions;
  prompt: string;
  attachments?: ChatImageAttachment[];
  /** Resume this session (requires capabilities.resume). Absent = new session. */
  sessionId?: string;
  /**
   * Opaque profile id from listProfiles(). Travels the wire as `providerId`
   * (historical name). Only honored on new sessions — resumed sessions stay
   * pinned to their original profile.
   */
  profileId?: string;
  /**
   * The session's fixed output speed (#4310). The host chooses it when a
   * session starts, stores it with the session and passes that same value on
   * every turn, resumes included; absent is a session that predates the
   * choice and keeps the runtime's own default. A backend that cannot serve
   * `fast` refuses the turn with `fast_output_unavailable` and never runs it
   * at another speed.
   */
  outputSpeed?: import("../protocol.js").OutputSpeed;
  /** One-turn effort override. Resumes re-read defaults; this does not pin effort to a session. */
  thinkingLevel?: ThinkingLevel;
  /** Host-owned cancellation (user cancel + host timeout). */
  signal: AbortSignal;
  /**
   * The host's per-turn timeout for THIS turn, in ms — the budget after which
   * `signal` fires. Advisory: backends that build a per-turn system prompt
   * should surface it (`buildSystemPromptAppend({ turnBudgetMs })`) so the
   * model can size its work to the cap instead of discovering it mid-flight.
   */
  turnBudgetMs?: number;
  /** Host remaining turn list-price budget; Claude uses its SDK backstop. */
  maxBudgetUsd?: number;
  bridge: BackendBridge;
  /**
   * Trusted deployment fact, stable across a hosted session even when a turn
   * temporarily lacks applyBrain. Never supplied by a client/model, and never
   * a grant. Omitted direct consumers retain their project MCP writer roster.
   */
  applicationAuthority?: "server";
  /**
   * What the reader is on, as the browser measured it at send time. Absent
   * when the client is older or headless. Backends with a session-stable system
   * append should keep its bytes stable and deliver changed device facts in
   * new tail context. It is advisory and never required.
   */
  client?: ClientEnvironment;
  /**
   * Treat this turn's tool allowlist as a BOUNDARY rather than merely an
   * auto-allow list. Every conforming backend must not admit a tool absent
   * from the allowlist through any shortcut that skips the permission
   * decision — input-rewrite hooks that grant so their rewrite applies, a
   * host's remembered "always allow" set, or anything else it adds later.
   * The tool is not forbidden; the decision is simply never skipped, and the
   * request carries `outsideEnforcedAllowlist` so the host cannot skip it
   * either.
   *
   * Absent or false (the default) every existing deployment behaves exactly
   * as it always has. A conforming backend must enforce this posture or reject
   * it with BackendRequestError before runtime execution. Silent ignoring is
   * forbidden; the field remains an optional per-turn input.
   *
   * @experimental
   */
  enforceAllowedTools?: boolean;
  /**
   * This turn has NO surface that could grant a permission request: nobody is
   * looking at an approval card and nothing else can answer one. A conforming
   * backend resolves such a request `{ behavior: "deny", message }`
   * itself, naming the tool, instead of putting it to the bridge — a card
   * raised here is a card nobody can answer, and it parks until the turn
   * budget expires. A capability that needs a human surface is withheld from
   * the turn for the same reason, rather than offered and then blocked on.
   *
   * Distinct from `enforceAllowedTools`, and only valid WITH it: a turn may
   * enforce its allowlist and still have a human able to answer a card, but
   * it is enforcement that makes the decision happen here at all rather than
   * be skipped by one of the runtime's own shortcuts. Declared without it,
   * the shipped backends reject the turn with `BackendRequestError`
   * (`assertTurnPosture`).
   *
   * Absent or false (the default) every existing deployment behaves exactly as
   * it always has. A conforming backend must enforce this posture or reject it
   * with BackendRequestError before runtime execution. Silent ignoring is
   * forbidden; the field remains an optional per-turn input.
   *
   * @experimental
   */
  noGrantSurface?: boolean;
  /**
   * Run this turn under the backend's declared VOICE tool posture
   * (docs/decisions/voice-permission.md "The voice posture"): the backend
   * selects its named voice allowlist in place of its ordinary one. Only valid
   * with `enforceAllowedTools` and `noGrantSurface` (`assertTurnPosture`). A
   * backend that declares no voice posture must reject the turn with
   * `BackendRequestError` rather than run it on its ordinary allowlist.
   *
   * Absent (the default) every existing deployment behaves exactly as it
   * always has. Live-conversation host work uses ordinary policy (#3070);
   * this field remains available for explicit legacy restricted requests.
   *
   * @experimental
   */
  posture?: "voice";
  /**
   * The host's identity for this turn. Backends name per-turn artifacts with
   * it, such as the directory files linked in turn temp are promoted into
   * (`.brain/scratch/turns/<turnId>/`, #1655), so they match the host's
   * records. Absent: the backend mints its own.
   */
  turnId?: string;
}

/** @experimental Nonpersistence and permission posture, not a containment profile. */
export interface AutonomousTurnOptions {
  origin: "autonomous";
  persistence: "none";
  /** Exact runtime names selected by the server; never inherited from a client or model. */
  allowedTools: readonly string[];
  /** Server-selected prompt configuration; cache/static-prefix work is separate. */
  systemPromptAppend: string;
  /** Server-only, synchronous checkpoint before cooperative abort. The backend
   * notifies once per turn when an interactive waiter reaches the threshold. */
  onYield?: (key: string) => void;
  yieldAfterMs?: number;
  /** Server-retained execution receipts, never capability grants. A fresh
   * attempt refuses automatic replay of these exact completed calls. */
  completedToolCalls?: readonly CompletedAutonomousToolCall[];
  /**
   * Server-selected: run this turn inside the restricted envelope for
   * untrusted execution (#676). A backend without
   * `capabilities.restrictedAutonomous` rejects it with `BackendRequestError`
   * (`assertTurnPosture`) rather than run it uncontained. Absent, the turn is
   * nonpersistent and toolless-by-policy only, as a handoff summary is.
   */
  containment?: "restricted";
}

export interface CompletedAutonomousToolCall {
  toolName: string;
  input: Record<string, unknown>;
}

/** Order-insensitive JSON input comparison; receipts only restrict authority. */
export function isCompletedAutonomousToolCall(
  mode: AutonomousTurnOptions | undefined,
  toolName: string,
  input: unknown,
): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, canonical(entry)]),
      );
    return value;
  };
  const key = JSON.stringify(canonical(input));
  return (
    mode?.completedToolCalls?.some(
      (call) => call.toolName === toolName && JSON.stringify(canonical(call.input)) === key,
    ) ?? false
  );
}

/**
 * Remove one retired chat's locally owned native history (#3229). The host
 * calls it only after its own retirement committed, under that retirement's
 * operation identity; it is never a client path or a storage-root operation.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export interface SessionHistoryRemovalRequest {
  /** The host retirement's operation identity. A repeat joins or re-runs the same removal; another identity for the same session is refused. */
  operationId: string;
  /** The backend's own session identity, as `listSessions` reports it. */
  sessionId: string;
  /**
   * Bounds the caller's wait only. When it aborts first the result is
   * `partial`: the removal keeps its ownership, finishes after the session's
   * holders genuinely drain, and admits no replacement writer meanwhile.
   */
  signal?: AbortSignal;
}

/**
 * Content-free, matching the host lifecycle ledger's per-store outcomes:
 * `removed` only when every owned artifact is confirmed absent and the
 * installed runtime no longer lists the session; `partial` while owned
 * content may remain (a holder still draining, or a link, alias, replaced or
 * unattributable artifact left untouched); `unknown` when an unexpected
 * failure left the store's state unconfirmed. Every outcome but `removed` is
 * retryable under the same operation.
 *
 * @experimental Part of the `AgentBackend` seam.
 */
export type SessionHistoryRemovalOutcome = "removed" | "partial" | "unknown";

/** @experimental Part of the `AgentBackend` seam. */
export interface SessionHistoryRemovalResult {
  outcome: SessionHistoryRemovalOutcome;
}

/** Mid-turn user message for a RUNNING session (capabilities.followUp). */
export interface FollowUpRequest {
  sessionId: string;
  prompt: string;
  attachments?: ChatImageAttachment[];
}

/**
 * The runtime that drives a chat session. A `BackendModule` constructs one.
 *
 * @experimental Extension seam; may change before 1.0.
 */
export interface AgentBackend {
  /** Stable identity, e.g. "pi" | "claude". Persisted per session (backend_id). */
  id: string;
  /** Selected configured interaction/capture guidance for live startup; no execution or surface prompt. */
  conversationGuidance?: readonly import("./conversation.js").ConversationGuidance[];
  capabilities: BackendCapabilities;
  /** Current intrinsic resumed-state allowance, for invalidating older observations. Not aggregate free capacity. */
  stateRoomAllowanceBytes?: number;
  /** Model/endpoint profiles this backend can run. Never exposes keys. */
  listProfiles(): ProviderInfo[] | Promise<ProviderInfo[]>;
  /**
   * Profiles this backend is configured with but cannot run now (additive,
   * #1044). Optional and absent by default: a backend that omits it reports
   * none. Never part of `listProfiles()`, so routing and the runnable roster
   * are unaffected; the host lists them apart, for presentation only.
   */
  listUnavailableProfiles?(): UnavailableProfile[] | Promise<UnavailableProfile[]>;
  /** Resolve configured authority in the trusted host, before any worker initializes. */
  brainApplicationPolicy?(
    req: Pick<
      StartTurnRequest,
      "profileId" | "posture" | "autonomous" | "noGrantSurface" | "enforceAllowedTools"
    >,
  ): import("./brain-application.js").BrainApplicationPolicy;
  /**
   * The exact origin (`scheme://host[:port]`) an ordinary turn on this
   * profile, or resuming this session, sends inference to through the host
   * inference relay, resolved in the trusted host before the turn starts.
   * Undefined when the backend cannot say. Turn admission names the
   * recipient from it and judges provider folders against that name (#2695);
   * the turn then refuses a relay to any other origin
   * (`WorkerSandbox.inferenceRecipient`). Optional; a backend without it has
   * no proven recipient, so provider folders stay masked.
   */
  inferenceOrigin?(req: { profileId?: string; sessionId?: string }): Promise<string | undefined>;
  startTurn(req: StartTurnRequest): Promise<void>;
  /**
   * Inject a user message into a session's RUNNING turn (only when
   * capabilities.followUp). Frames keep flowing through that turn's bridge;
   * rejects with BackendRequestError when the session has no running turn.
   * The host calls it only once it has handed the turn to startTurn, and
   * queues a message refused that way as the session's next turn.
   */
  followUp?(req: FollowUpRequest): Promise<void>;
  /** Host-only read-only roots already owned by this backend. Never passed to a worker bridge. */
  storageRoots?(): readonly { kind: "transcripts" | "archive"; path: string }[];
  /** Sessions this backend owns (its own transcript store). */
  listSessions(): Promise<ChatSession[]>;
  /** Normalized-at-read history; backends own raw transcripts. */
  getHistory(sessionId: string): Promise<SessionHistoryMessage[]>;
  /**
   * Only with `capabilities.historyRemoval` (#3229). Before its first await
   * the session is fenced, durably and permanently: `listSessions` omits it,
   * `getHistory` returns `[]`, and resume, follow-up, archive and restore
   * refuse it. Its running turns and readers then drain, and every owned
   * native artifact (live, archived, staged and conflict copies, subordinate
   * files, display and prompt metadata, file observations) is removed after
   * identity checks. Rejects with `BackendRequestError` for an invalid
   * request or another operation's session; never deletes outside its own roots.
   */
  removeSessionHistory?(req: SessionHistoryRemovalRequest): Promise<SessionHistoryRemovalResult>;
}

/**
 * A startTurn for a session that already has a running turn (or, for
 * single-turn backends, any concurrent turn). The host queues instead.
 */
export class BackendBusyError extends Error {
  constructor(backendId: string, sessionId?: string) {
    super(
      sessionId
        ? `Backend "${backendId}" already has an active turn for session ${sessionId}`
        : `Backend "${backendId}" already has an active turn`,
    );
    this.name = "BackendBusyError";
  }
}

/** Invalid startTurn request (unknown profile, unsupported resume, …). */
export class BackendRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendRequestError";
  }
}

/**
 * A fast session that cannot be served at fast speed (#4310): an unsupported
 * backend, profile, model or upstream. Thrown before any provider request;
 * the turn is refused rather than run at standard speed.
 */
export class FastOutputUnavailableError extends BackendRequestError {
  readonly errorClass: typeof FIRST_PARTY_FAILURE_CLASSES.fast_output_unavailable =
    FIRST_PARTY_FAILURE_CLASSES.fast_output_unavailable;
  constructor(readonly reason: string) {
    super(
      `fast_output_unavailable: ${reason}. This conversation was started with fast output; start a new standard-speed conversation, or use a profile and upstream that serve fast output.`,
    );
    this.name = "FastOutputUnavailableError";
  }
}

/**
 * Refuse a turn whose permission posture cannot mean what it says: one that
 * declares `noGrantSurface` without `enforceAllowedTools`. Without enforcement
 * a runtime's own shortcuts can admit a tool before any permission request is
 * raised, so the refusal `noGrantSurface` promises is never reached for it.
 * Every shipped backend calls this first in `startTurn`, including one whose
 * runtime has no such shortcuts, so one rule describes the declaration
 * wherever a posture runs.
 *
 * @experimental
 */
export function assertTurnPosture(
  req: Pick<
    StartTurnRequest,
    "enforceAllowedTools" | "noGrantSurface" | "autonomous" | "sessionId"
  > &
    Partial<Pick<StartTurnRequest, "bridge" | "posture">>,
  supportsAutonomous: boolean = false,
  supportsRestricted: boolean = false,
): void {
  if (req.autonomous !== undefined) {
    if (!supportsAutonomous)
      throw new BackendRequestError("This backend does not support autonomous turns.");
    if (
      req.autonomous.containment !== undefined &&
      (req.autonomous.containment !== "restricted" || !supportsRestricted)
    ) {
      throw new BackendRequestError("This backend cannot run the restricted autonomous envelope.");
    }
    if (
      req.sessionId !== undefined ||
      req.autonomous.origin !== "autonomous" ||
      req.autonomous.persistence !== "none" ||
      !Array.isArray(req.autonomous.allowedTools) ||
      !req.autonomous.allowedTools.every((name) => typeof name === "string" && name.length > 0) ||
      typeof req.autonomous.systemPromptAppend !== "string" ||
      (req.autonomous.onYield !== undefined && typeof req.autonomous.onYield !== "function") ||
      (req.autonomous.yieldAfterMs !== undefined &&
        (!Number.isFinite(req.autonomous.yieldAfterMs) || req.autonomous.yieldAfterMs <= 0)) ||
      (req.autonomous.completedToolCalls !== undefined &&
        (!Array.isArray(req.autonomous.completedToolCalls) ||
          !req.autonomous.completedToolCalls.every(
            (call) =>
              call &&
              typeof call.toolName === "string" &&
              call.input &&
              typeof call.input === "object" &&
              !Array.isArray(call.input),
          ))) ||
      req.enforceAllowedTools !== true ||
      req.noGrantSurface !== true ||
      typeof req.bridge?.checkpointPermission !== "function"
    ) {
      throw new BackendRequestError(
        "Autonomous turns require nonpersistence, an explicit tool policy, enforced no-grant posture and a checkpoint bridge; resume is forbidden.",
      );
    }
  }
  if (
    req.posture !== undefined &&
    (req.posture !== "voice" ||
      req.autonomous !== undefined ||
      req.enforceAllowedTools !== true ||
      req.noGrantSurface !== true)
  ) {
    throw new BackendRequestError(
      "A voice-posture turn must declare enforceAllowedTools and noGrantSurface, and cannot be autonomous.",
    );
  }
  if (req.noGrantSurface === true && req.enforceAllowedTools !== true) {
    throw new BackendRequestError(
      "A turn that declares noGrantSurface must also declare enforceAllowedTools. " +
        "Without enforcement a tool can be admitted before any permission request " +
        "is raised, so there would be nothing to refuse.",
    );
  }
}

/**
 * Host construction type for the disjoint Google cards: Google's read
 * approval or the owner's training warning (#5127), and the mail-write card.
 */
export type GooglePermissionRequest = Omit<PermissionRequest, "kind" | "input"> & {
  kind: "google";
  input:
    | import("../tool-contracts/google.js").GooglePermissionInput
    | import("../tool-contracts/google.js").GoogleMailApproval;
};
