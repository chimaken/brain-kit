/**
 * The pi backend's permission gate: one `tool_call` handler, registered as an
 * inline extension on each session's resource loader, that fires before EVERY
 * tool execution — curated tools and extension-registered tools alike.
 *
 * It implements the same approval posture as the Claude backend:
 *
 * - Tools on the allowlist run with no round-trip (DEFAULT_PI_ALLOWED_TOOLS
 *   mirrors Claude's DEFAULT_ALLOWED_TOOLS: all curated tools except
 *   `brain_archive`, plus the recommended web extension's tools).
 * - A `bash` command matching a confirm pattern raises an approval card even
 *   though bash itself is allowlisted (destructive shapes: recursive delete,
 *   history rewrites, `brain archive`).
 * - A `brain_update` that sets `status: "archived"` raises one too, for the
 *   same reason `brain_archive` is off the allowlist: it is the same
 *   visibility change, through a tool that is on it.
 * - Any tool NOT on the allowlist raises an approval card — the safe
 *   direction for third-party extension/MCP tools, and exactly how a
 *   non-allowlisted MCP tool behaves on the Claude backend.
 * - When the turn declared `enforceAllowedTools`, that card is marked
 *   `outsideEnforcedAllowlist` so the host decides it on its own merits
 *   instead of answering from a grant remembered under a wider posture.
 * - When the turn declared `noGrantSurface`, no card is raised at all: there
 *   is nothing that could answer one, so the shared gate refuses the request
 *   and the model is told why.
 *
 * A denial returns `{ block: true, reason }`, which pi feeds back to the
 * model as an error tool result — the turn survives. An approval with
 * `updatedInput` is re-checked against the shared policy first
 * (`checkEditedApproval`) and refused if it needs a confirmation the card did
 * not show; otherwise it mutates `event.input` in place (pi's documented
 * mechanism for patching tool arguments), so the edited input is what
 * executes.
 */

import type {
  InlineExtension,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  APIFY_TOOL_NAMES,
  GITHUB_TOOL_NAMES,
  GITHUB_TOOL_NAME_LIST,
  GOOGLE_TOOL_NAMES,
  WEB_TOOL_NAME_LIST,
  admitToolDispatch,
  checkEditedApproval,
  createToolPermissionRequest,
  decideToolPermission,
  isCompletedAutonomousToolCall,
} from "@schlessera/brain-ui-sdk/server";

import {
  compileWorkerCommandPolicy,
  denyWorkerCommand,
  requestPolicyPermission,
} from "@schlessera/brain-host-runtime";
import { safetyAdmissionRefusal, toolAdmissionSafety } from "@schlessera/brain-ui-sdk/server";
import {
  prepareOutwardPlan,
  commitOutwardPlan,
  observeOutwardPlan,
  OUTWARD_VOICE_REFUSAL,
} from "@schlessera/brain-host-runtime/internal";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import type { TurnContext } from "./turn-context.js";
import { PI_BRAIN_UPDATE_TOOL_NAME } from "./tools.js";
import {
  pendingPiAdmission,
  rememberPiAdmission,
  revalidatePiAdmission,
} from "./tool-admission.js";

interface PermissionGateOptions {
  /** The session's turn holder — the gate reads the CURRENT turn's bridge. */
  turn: TurnContext;
  /** Tool names that run without an approval card. */
  allowedTools: ReadonlySet<string>;
  /** Compiled confirm patterns for bash commands (may be empty). */
  confirmPatterns: readonly RegExp[];
}

/** Registered bridge tools refuse before remembered grants or permission cards. */
export function piToolAvailabilityRefusal(turn: TurnContext, name: string): string | undefined {
  if (turn.autonomous) return undefined;
  const visual = [
    "ask_user_list",
    "ask_user_rank",
    "ask_user_form",
    "request_image_mask",
    "request_image_markup",
  ];
  // Apify (#3162) and GitHub writes (#3798) stay inside interactive typed turns: voice and no-grant turns keep their memberships.
  const interactive = [
    "propose_policy_change",
    "inbox_add",
    "resolve_action",
    "complete_share",
    ...Object.values(APIFY_TOOL_NAMES),
    GITHUB_TOOL_NAMES.create,
    GITHUB_TOOL_NAMES.comment,
  ];
  if (
    [...visual, ...interactive].includes(name) &&
    (turn.noGrantSurface || turn.posture === "voice")
  )
    return `Tool "${name}" requires an interactive typed grant surface.`;
  const handlers: Record<string, string> = {
    ask_user: "askUser",
    ask_user_list: "askUserList",
    ask_user_rank: "askUserRank",
    ask_user_form: "askUserForm",
    request_image_mask: "requestMask",
    request_image_markup: "requestImageMarkup",
    get_current_location: "getLocation",
    query_activity: "queryActivity",
    propose_policy_change: "proposePolicyChange",
    inbox_list: "inboxList",
    inbox_get: "inboxGet",
    inbox_add: "inboxAdd",
    resolve_action: "resolveAction",
    complete_share: "completeShare",
    brain_read_base: "readBrainBase",
    reference_source: "referenceAccess",
    reference_worktree: "referenceAccess",
    reference_read: "referenceAccess",
    brain_compute_health: "compute",
    brain_compute_plan: "compute",
    brain_compute_run: "compute",
    brain_compute_status: "compute",
    brain_compute_cancel: "compute",
    brain_compute_collect: "compute",
    ...Object.fromEntries(Object.values(APIFY_TOOL_NAMES).map((name) => [name, "apify"])),
    read_attachment: "readAttachment",
    ...Object.fromEntries(WEB_TOOL_NAME_LIST.map((name) => [name, "webAccess"])),
    ...Object.fromEntries(GITHUB_TOOL_NAME_LIST.map((name) => [name, "github"])),
    // Gmail (#4207): the host decides posture per call (ruling 6), so no membership here beyond its handler.
    ...Object.fromEntries(GOOGLE_TOOL_NAMES.map((name) => [name, "google"])),
  };
  const handler = handlers[name];
  if (
    handler &&
    typeof (turn.bridge as unknown as Record<string, unknown> | null)?.[handler] !== "function"
  )
    return `Tool "${name}" has no available host handler in this turn.`;
}

/** Why a tool call needs approval, or null when it can run immediately. */
export function approvalReason(
  toolName: string,
  input: unknown,
  allowedTools: ReadonlySet<string>,
  confirmPatterns: readonly RegExp[],
): string | null {
  return (
    decideToolPermission({
      toolName,
      shellToolName: "bash",
      updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
      input,
      allowedTools,
      confirmPatterns,
    })?.reason ?? null
  );
}

export function createPermissionGate(options: PermissionGateOptions): InlineExtension {
  const { turn } = options;
  return {
    name: "brain-permission-gate",
    factory: (pi) => {
      pi.on("tool_call", async (event) => {
        // Each tool_call event is one admission of its id, counted before
        // anything is decided (#3812).
        const safety = turn.bridge?.inputSafety;
        const done = safety?.trackHook?.(event.toolCallId);
        try {
          safety?.admitting?.(event.toolCallId, event.toolName);
          let answer: ToolCallEventResult | undefined;
          try {
            answer = await admit(event);
          } catch (error) {
            await safety?.refused?.(event.toolCallId, true);
            return {
              block: true,
              reason:
                error instanceof Error ? error.message : "Host tool admission is unavailable.",
            };
          }
          // A block is this host's denial before the call runs. It refuses the
          // id at the collector, so nothing later under it is admitted or let
          // through, and for the id's only admission, never let through, it
          // discharges the call's result obligation.
          if (answer?.block) {
            await safety?.refused?.(event.toolCallId, true);
            return answer;
          }
          const validate = () => {
            turn.signal?.throwIfAborted();
            const visible =
              prepareOutwardPlan({
                toolName: event.toolName,
                shellToolName: "bash",
                input: event.input,
                autonomous: !!turn.autonomous,
              }).classification.actions.length > 0;
            return (
              safetyAdmissionRefusal(turn.bridge?.admissionSafety) ??
              (visible
                ? revalidatePiAdmission(turn, event.toolName, event.toolCallId, event.input ?? {})
                : null)
            );
          };
          try {
            // Bash does not dispatch here: its tool takes the ticket after its rewrite and lock waits.
            await admitToolDispatch({
              inputSafety: safety,
              toolUseId: event.toolCallId,
              validate,
              pending: () => pendingPiAdmission(turn, event.toolName, event.toolCallId),
              dispatchesNow: event.toolName !== "bash",
            });
          } catch (error) {
            await safety?.refused?.(event.toolCallId, true);
            return {
              block: true,
              reason:
                error instanceof Error ? error.message : "Safety recording refused this call.",
            };
          }
          return answer;
        } finally {
          done?.();
        }
      });
      async function admit(event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
        if (turn.signal?.aborted)
          return { block: true, reason: "Turn cancelled before tool admission." };
        if (isCompletedAutonomousToolCall(turn.autonomous, event.toolName, event.input))
          return {
            block: true,
            reason:
              "This call already completed before yielding; inspect its retained result instead of replaying it.",
          };
        const unavailable = piToolAvailabilityRefusal(turn, event.toolName);
        if (unavailable) return { block: true, reason: unavailable };
        // The server route rechecks the exact operation, live principal,
        // membership and approval. Avoid a second runtime approval card.
        if (
          turn.bridge?.applyBrain &&
          [
            "brain_add",
            "brain_update",
            "brain_archive",
            "write_file",
            "edit_file",
            "apply_staged_changes",
          ].includes(event.toolName)
        ) {
          const safety = turn.bridge.admissionSafety,
            before = safety?.read();
          await turn.bridge.inputSafety?.begin(event.toolCallId, event.toolName, event.input ?? {});
          for (const pending of safety?.pendingRecording?.(before, turn.signal ?? undefined) ?? [])
            await pending;
          const unavailable = safetyAdmissionRefusal(safety, before);
          return unavailable ? { block: true, reason: unavailable } : undefined;
        }
        const decision = await decidePiToolPermission(
          options,
          event.toolName,
          (event.input ?? {}) as Record<string, unknown>,
          event.toolCallId,
        );
        if (decision.behavior === "deny")
          return {
            block: true,
            reason: decision.message || `Permission denied for ${event.toolName}.`,
          };
        if (decision.updatedInput && event.input && typeof event.input === "object") {
          // In-place mutation is pi's runtime contract for patching tool
          // arguments. Claude must instead return a structural updatedInput;
          // this runtime-specific difference deliberately stays in the binding.
          // The tool then executes with the patched arguments, so its lock key
          // is taken from the edited input.
          const target = event.input as Record<string, unknown>;
          for (const key of Object.keys(target)) {
            if (!(key in decision.updatedInput)) delete target[key];
          }
          Object.assign(target, decision.updatedInput);
        }
        return undefined;
      }
    },
  };
}

/** Host admission shared by the native worker RPC and the in-process binding. */
export async function decidePiToolPermission(
  options: PermissionGateOptions,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string,
): Promise<PermissionDecision> {
  try {
    return await decidePiToolPermissionUnchecked(options, toolName, input, toolUseId);
  } catch (error) {
    return {
      behavior: "deny",
      message: error instanceof Error ? error.message : "Host tool admission is unavailable.",
    };
  }
}

async function decidePiToolPermissionUnchecked(
  options: PermissionGateOptions,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string,
): Promise<PermissionDecision> {
  const { turn, allowedTools } = options;
  const unavailable = piToolAvailabilityRefusal(turn, toolName);
  if (unavailable) return { behavior: "deny", message: unavailable };
  const policy = compileWorkerCommandPolicy(turn.autonomous ? undefined : turn.commandPolicy);
  const safety = toolAdmissionSafety(turn.bridge, toolUseId, toolName);
  const outward = (value: unknown) =>
    prepareOutwardPlan({
      toolName,
      shellToolName: "bash",
      input: value,
      allow: turn.commandPolicy?.outwardAllow,
      taint: turn.commandPolicy?.taint,
      safety,
      autonomous: Boolean(turn.autonomous),
      voice: turn.posture === "voice",
      configurationRoot: turn.configurationRoot,
      maintenance: turn.maintenance,
    });
  const observe = (
    value: unknown,
    decision: Parameters<typeof observeOutwardPlan>[1]["decision"],
  ) =>
    observeOutwardPlan(outward(value), {
      bridge: turn.bridge,
      toolName,
      input: value,
      toolUseId,
      decision,
    });
  const denied = denyWorkerCommand(policy, {
    bridge: turn.bridge,
    toolName,
    shellToolName: "bash",
    input,
    toolUseId,
  });
  if (denied) {
    observeOutwardPlan(
      prepareOutwardPlan({
        toolName,
        shellToolName: "bash",
        input,
        taint: turn.commandPolicy?.taint,
        autonomous: Boolean(turn.autonomous),
      }),
      { bridge: turn.bridge, toolName, input, toolUseId, decision: "refused" },
    );
    return { behavior: "deny", message: denied };
  }
  if (turn.signal?.aborted)
    return { behavior: "deny", message: "Turn cancelled before tool admission." };
  let snapshot = safety?.read();
  let waited = false;
  for (const pending of safety?.pendingRecording?.(snapshot, turn.signal ?? undefined) ?? []) {
    waited = true;
    await pending;
  }
  if (turn.signal?.aborted)
    return { behavior: "deny", message: "Turn cancelled before tool admission." };
  if (waited || (snapshot && !snapshot.recordingAvailable)) {
    const refusal = safetyAdmissionRefusal(safety, snapshot);
    if (refusal) return { behavior: "deny", message: refusal };
    snapshot = safety?.read();
  }
  const outwardPlan = outward(input);

  let outwardApproved = false;
  const confirmPatterns = [
    ...options.confirmPatterns,
    ...policy.confirm,
    ...(outwardPlan.pattern ? [outwardPlan.pattern] : []),
  ];
  if (outwardPlan.voiceRefusal) {
    observe(input, "refused");
    return { behavior: "deny", message: OUTWARD_VOICE_REFUSAL };
  }
  let effective = input;
  // Per-use confirmation precedes any rememberable tool grant, including bash
  // omitted from an operator's allowlist. Neither card can answer the other.
  const commandAllowed = new Set(allowedTools);
  commandAllowed.add("bash");
  const perUse = decideToolPermission({
    toolName,
    shellToolName: "bash",
    updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
    input,
    allowedTools: commandAllowed,
    confirmPatterns,
  });
  const approvals = [
    perUse?.kind === "command" ? perUse : null,
    !allowedTools.has(toolName)
      ? decideToolPermission({
          toolName,
          shellToolName: "bash",
          updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
          input,
          allowedTools,
          confirmPatterns,
        })
      : null,
  ];
  for (const approval of approvals) {
    if (!approval) continue;
    const original = effective;
    const request = createToolPermissionRequest({
      toolUseId,
      toolName,
      input: original,
      description: approval.reason,
      approval,
      outsideEnforcedAllowlist: turn.enforceAllowedTools && approval.kind === "tool",
    });
    const decision = await requestPolicyPermission(policy, {
      bridge: turn.bridge ? { ...turn.bridge, admissionSafety: safety } : turn.bridge,
      request,
      shellToolName: "bash",
      permission: { noGrantSurface: turn.noGrantSurface },
      signal: turn.signal,
    });
    if (decision.behavior === "deny") {
      observe(original, decision);
      return decision;
    }
    if (approval.kind === "command" && outwardPlan.needsApproval) outwardApproved = true;
    if (decision.updatedInput !== undefined) {
      const refusal =
        denyWorkerCommand(policy, {
          bridge: turn.bridge,
          toolName,
          shellToolName: "bash",
          input: decision.updatedInput,
          toolUseId,
        }) ||
        checkEditedApproval({
          toolName,
          shellToolName: "bash",
          updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
          confirmPatterns: [
            ...confirmPatterns,
            ...(outward(decision.updatedInput).pattern
              ? [outward(decision.updatedInput).pattern!]
              : []),
          ],
          originalInput: original,
          editedInput: decision.updatedInput,
        });
      if (refusal) {
        observe(decision.updatedInput, "refused");
        return { behavior: "deny", message: refusal };
      }
      effective = decision.updatedInput;
    }
  }
  // The Google note rule (#5126), on the input that will run: a write that
  // would put a copied mail into the brain waits for the owner's card, and
  // what never enters a note is refused. Routed brain writes meet it on the
  // server's application route instead.
  const note = await turn.bridge?.googleNoteRule?.({ toolUseId, toolName, input: effective });
  if (note) {
    observe(effective, "refused");
    return { behavior: "deny", message: note };
  }
  // pi's readers query the index directly, in the worker or in process: an
  // admitted one runs only once the host indexed every application committed
  // before it. A failed update refuses it rather than serve stale results.
  if (turn.bridge?.awaitIndex) {
    try {
      await turn.bridge.awaitIndex(toolName);
    } catch (error) {
      const refused = {
        behavior: "deny" as const,
        message:
          error instanceof Error
            ? error.message
            : "The search index could not be brought up to date.",
      };
      observe(effective, refused);
      return refused;
    }
  }
  try {
    await turn.bridge?.inputSafety?.begin(toolUseId, toolName, effective);
  } catch (error) {
    return {
      behavior: "deny",
      message: error instanceof Error ? error.message : "Safety collection unavailable",
    };
  }
  for (const pending of safety?.pendingRecording?.(snapshot, turn.signal ?? undefined) ?? [])
    await pending;
  const finalPlan = outward(effective);
  const stale = commitOutwardPlan(finalPlan, {
    bridge: turn.bridge,
    safety,
    before: snapshot,
    approved: outwardApproved,
    signal: turn.signal,
  });
  observeOutwardPlan(finalPlan, {
    bridge: turn.bridge,
    toolName,
    input: effective,
    toolUseId,
    decision: stale ? "refused" : { behavior: "allow" },
  });
  if (stale) return { behavior: "deny", message: stale };
  rememberPiAdmission(turn, toolName, toolUseId, effective, snapshot, outwardApproved, safety);
  return effective === input
    ? { behavior: "allow" }
    : { behavior: "allow", updatedInput: effective };
}
