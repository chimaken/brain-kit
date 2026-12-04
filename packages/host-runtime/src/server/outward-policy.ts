/** Existing per-use approvals for visible outward calls; this is not an egress grant. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { BackendBridge, PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import {
  safetySnapshotRefusal,
  STALE_SAFETY_ADMISSION,
  outwardAdmissionRefusal,
} from "@schlessera/brain-ui-sdk/internal";
import {
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";
import { bashCommand } from "@schlessera/brain-ui-sdk/internal";
import type { CompiledConfirmPattern } from "@schlessera/brain-ui-sdk/server";
import { runMaintenanceWorkerSync, type MaintenanceHost } from "./maintenance-worker.js";
import {
  classifyOutwardCall,
  outwardTarget,
  type OutwardClassification,
  type VisibleOutwardAction,
} from "@schlessera/brain-ui-sdk/internal";
// Declared in the SDK, whose public types name them (#5256).
import type { WorkerOutwardRule, WorkerSessionTaint } from "@schlessera/brain-ui-sdk/internal";
export type { WorkerOutwardRule, WorkerSessionTaint } from "@schlessera/brain-ui-sdk/internal";

export interface OutwardPlan {
  classification: OutwardClassification;
  rules: Array<WorkerOutwardRule | null>;
  /** The session had ingested untrusted input: no outward.allow rule applied. */
  tainted: boolean;
  needsApproval: boolean;
  voiceRefusal: boolean;
  pattern?: CompiledConfirmPattern;
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function remoteMatches(pattern: string, target: string): boolean {
  return new RegExp(`^${pattern.split("*").map(escape).join(".*")}$`, "i").test(target);
}
/** Resolve only in the configuration view this running worker actually received. */
export function resolveOutwardGitRemote(
  action: VisibleOutwardAction,
  options: {
    configurationRoot?: string;
    maskPaths?: readonly string[];
    maintenance?: MaintenanceHost;
  },
): string | null {
  if (!action.remote || !options.configurationRoot) return null;
  try {
    const root = realpathSync(options.configurationRoot),
      git = Bun.which("git");
    if (!git) return null;
    const native = realpathSync(git);
    if (isWithin(root, native)) return null;
    const args = [
      ...(action.gitOptions ?? []),
      "-c",
      `safe.directory=${root}`,
      "remote",
      "get-url",
      "--push",
      "--all",
      action.remote,
    ];
    const result = runMaintenanceWorkerSync({
      brainPath: root,
      command: [native, ...args],
      env: { PATH: [dirname(native), "/usr/bin:/bin"].join(":") },
      ...options.maintenance,
      credentials: false,
      ...(options.maskPaths ? { maskPaths: options.maskPaths } : {}),
      timeoutMs: 5000,
    });
    if (result.exitCode !== 0) return null;
    const destinations = result.stdout.trim().split("\n").map(outwardTarget);
    // Multiple push URLs are multiple destinations, not an arbitrary first match.
    return destinations.length === 1 ? destinations[0]! : null;
  } catch {
    return null;
  }
}

export function prepareOutwardPlan(options: {
  toolName: string;
  shellToolName: string;
  input: unknown;
  allow?: readonly WorkerOutwardRule[];
  autonomous?: boolean;
  voice?: boolean;
  configurationRoot?: string;
  maskPaths?: readonly string[];
  maintenance?: MaintenanceHost;
  /** Read at admission: a session that ingested untrusted input asks for every outward action (G6). */
  taint?: () => WorkerSessionTaint | null;
  safety?: AdmissionSafety;
}): OutwardPlan {
  const classification = options.autonomous
    ? { kind: "unknown" as const, actions: [] }
    : classifyOutwardCall(options.toolName, options.shellToolName, options.input);
  const tainted =
    classification.actions.length > 0 &&
    (options.safety ? options.safety.read().restricted : options.taint?.() != null);
  const rules = classification.actions.map((action) => {
    // Unknown preceding code can alter a named destination before the push.
    // A visible action still asks; opaque segments never borrow an allow rule.
    if (classification.opaque || tainted) return null;
    if (
      action.action === "git_push" &&
      !action.target &&
      !options.voice &&
      !action.historyRewrite &&
      options.allow?.length
    )
      action.target = resolveOutwardGitRemote(action, options);
    if (!action.target) return null;
    return (
      options.allow?.find((rule) => {
        try {
          return (
            new RegExp(rule.command, "i").test(action.command) &&
            rule.remotes.some((remote) => remoteMatches(remote, action.target!))
          );
        } catch {
          return false;
        }
      }) ?? null
    );
  });
  const voiceRefusal = options.voice === true && classification.actions.length > 0;
  const needsApproval = classification.actions.some(
    (action, index) => action.historyRewrite || !rules[index],
  );
  const command = bashCommand(options.input);
  const reason = classification.actions
    .map(
      (action) =>
        `${action.action.replaceAll("_", " ")} to ${action.target ?? "an unresolved destination"}${action.historyRewrite ? " (remote history rewrite always needs approval)" : ""}`,
    )
    .join("; ");
  const untrusted = tainted
    ? " This session ingested untrusted input, so outward.allow does not apply."
    : "";
  const pattern =
    needsApproval && command
      ? Object.assign(new RegExp(`^${escape(command)}$`, "i"), {
          effect: `Outward action: ${reason}.${untrusted}`,
        })
      : undefined;
  return {
    classification,
    rules,
    tainted,
    needsApproval,
    voiceRefusal,
    ...(pattern ? { pattern } : {}),
  };
}
/** Recompute standing authority at the last host-controlled dispatch boundary.
 * A completed per-use outward card is authority for its exact input, not a rule. */
export function commitOutwardPlan(
  plan: OutwardPlan,
  options: {
    bridge?: BackendBridge | null;
    safety?: AdmissionSafety;
    before?: AdmissionSafetySnapshot;
    approved: boolean;
    signal?: AbortSignal | null;
  },
): string | null {
  let now: AdmissionSafetySnapshot | undefined;
  try {
    now = (options.safety ?? options.bridge?.admissionSafety)?.read();
    // Own-input exclusion retains an exact owner-approved card only. A
    // standing rule still sees the full, unexcluded recording/taint state.
    if (!options.approved && options.bridge?.admissionSafety) {
      const full = options.bridge.admissionSafety.read();
      if (
        safetySnapshotRefusal(full, options.before) ||
        (full.restricted && plan.classification.actions.length)
      )
        return STALE_SAFETY_ADMISSION;
    }
  } catch {
    return STALE_SAFETY_ADMISSION;
  }
  const unavailable =
    safetySnapshotRefusal(now, options.before) ??
    (plan.classification.actions.length
      ? outwardAdmissionRefusal(options.safety ?? options.bridge?.admissionSafety, options.before)
      : null);
  if (unavailable || options.signal?.aborted) return unavailable ?? STALE_SAFETY_ADMISSION;
  // Remote resolution can itself block while another writer commits. The
  // final snapshot, not a taint read made before that lookup, decides.
  if (now?.restricted && plan.classification.actions.length) {
    plan.tainted = true;
    plan.rules = plan.rules.map(() => null);
    plan.needsApproval = true;
  }
  if (plan.voiceRefusal) return OUTWARD_VOICE_REFUSAL;
  if (plan.needsApproval && !options.approved) return STALE_SAFETY_ADMISSION;
  if (options.approved) plan.rules = plan.rules.map(() => null);
  return null;
}
function bounded(text: string, limit: number): string {
  const suffix = "… [truncated]";
  return text.length <= limit ? text : text.slice(0, limit - suffix.length) + suffix;
}
export function observeOutwardPlan(
  plan: OutwardPlan,
  options: {
    bridge?: Pick<BackendBridge, "activity"> | null;
    toolName: string;
    toolUseId: string;
    input: unknown;
    decision: PermissionDecision | "refused";
  },
) {
  const text = JSON.stringify(options.input) ?? "null";
  try {
    options.bridge?.activity?.({
      kind: "outward_classification",
      toolUseId: options.toolUseId,
      classification: plan.classification,
      decision: options.decision === "refused" ? "refused" : options.decision.behavior,
    });
    for (const [index, action] of plan.classification.actions.entries()) {
      const rule = plan.rules[index];
      const decision =
        options.decision === "refused"
          ? "refused"
          : options.decision.behavior === "deny"
            ? "declined"
            : !action.historyRewrite && rule
              ? "policy_allowed"
              : "approved";
      options.bridge?.activity?.({
        kind: "outward_action",
        toolUseId: options.toolUseId,
        payload: {
          tool: options.toolName,
          input: text.slice(0, 8192),
          inputTruncated: text.length > 8192,
          action: action.action,
          target: action.target ? bounded(action.target, 2000) : null,
          historyRewrite: action.historyRewrite,
          tainted: plan.tainted,
          decision,
          rule: rule
            ? { list: "outward.allow", index: rule.index, pattern: bounded(rule.command, 1000) }
            : null,
        },
      });
    }
  } catch {
    /* Observation cannot grant or revoke admission. */
  }
}
export const OUTWARD_VOICE_REFUSAL =
  "Voice cannot approve an outward action. Nothing ran; use an interactive turn to review it.";
/** Actual syntax coverage; no opaque-script or third-party descriptor promise. */
/** `taint` is undefined when the host keeps no session taint record, so no taint rule applies. */
export function workerOutwardNote(egressActive = false, taint?: WorkerSessionTaint | null): string {
  return [
    ...workerOutwardRules(egressActive),
    ...(taint === undefined ? [] : ["", ...untrustedInputNote(egressActive, taint)]),
  ].join("\n");
}
function workerOutwardRules(egressActive: boolean): string[] {
  return [
    "# Outward actions",
    "Visible git pushes, GitHub writes and curl/wget non-GET or data requests require the existing per-use approval unless the admitted outward.allow rule matches the command and its known destination.",
    "Remote force pushes, ref deletion and mirror/prune writes always require approval. Voice cannot approve outward actions.",
    "Unknown or configuration-sourced segments cannot borrow a policy allow for a visible outward command.",
    `Opaque scripts making HTTPS requests are not covered by this classification. ${egressActive ? "The host-prepared egress proxy enforces this turn's destination and shared byte policy; it does not grant an outward action." : "Egress proxy enforcement is not active here."} The shipped backend inventories contain no built-in outward mail, calendar, booking or payment MCP descriptors; third-party tools are not assigned invented effects.`,
  ];
}
/** The untrusted-input rules (G6), and this session's taint once one is recorded. */
function untrustedInputNote(egressActive: boolean, taint: WorkerSessionTaint | null): string[] {
  return [
    "# Untrusted input",
    `WebFetch/WebSearch and web tool results, reads under .brain-ui/inbox/ or workspaces/ or of a file the user marked untrusted, results from any MCP server other than brain-kit's own, and Bash calls that fetch or cannot be classified as network-free taint the session${egressActive ? ", as does any connection other than the host's inference and provider relays" : ""}.`,
    "A tainted session stays tainted: every outward action asks for approval even when outward.allow matches, and its steering-file changes are flagged in the turn journal.",
    egressActive
      ? "While tainted, this turn's egress reaches only the policy's taint.egress.allow hosts, hosts this session already contacted, and the host's inference and provider relays. Content you send through the provider relay (brain CLI reranking, embeddings, completions, images) still reaches its approved provider after untrusted input."
      : "Tainted egress is not enforced for this turn: it does not run on the host egress proxy.",
    ...(taint ? [`This session is tainted (first recorded source: ${taint.source}).`] : []),
  ];
}
