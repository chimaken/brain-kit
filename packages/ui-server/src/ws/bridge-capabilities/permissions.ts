import {
  PROPOSE_POLICY_CHANGE_TOOL_NAME,
  type PolicyChangeInput,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ApprovalChannel } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge, PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import {
  sameAuthority,
  sameSafetyAdmission,
  STALE_SAFETY_ADMISSION,
} from "@schlessera/brain-ui-sdk/internal";
import {
  toolAdmissionSafety,
  safetyAdmissionRefusal,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";

import { approvalRequestFrame, withTurnScope } from "../frames.js";
import type { BridgeContext, BridgeSlice } from "./context.js";
import { waitWhile } from "../../brain/authority-hold.js";
import { STORAGE_SETTLEMENT_MS } from "../../db/settlement.js";
import { stopTurnForHost } from "../host-stop.js";
import { expirySpanOutcome, type ApprovalExpiryCause } from "../turns.js";

/** Why a host-raised card was withdrawn when its controller gave no reason (#5550). */
const WITHDRAWN = "The request this card asked about stopped waiting.";
/** Why a host-raised card nobody connected could answer was withdrawn at delivery (#5550). */
const UNDELIVERABLE =
  "Nobody who can answer this card is connected, so it was withdrawn instead of waiting for a reconnect.";

/**
 * Permission requests: a remembered grant, a policy proposal's checkpoint, or
 * an approval card parked until the user answers. `self` is the composed
 * bridge, read at call time: a proposal checkpoint goes to the bridge's
 * current `proposePolicyChange`.
 */
export function createPermissions(
  ctx: BridgeContext,
  self: () => BackendBridge,
): BridgeSlice<"requestPermission"> {
  const { host, turn, turnId, recorder } = ctx;
  const { coordinator } = host;
  // This bridge's turn: a late storage failure never stops the successor (#4565).
  const controller = turn.abortController;
  const requestPermission: BackendBridge["requestPermission"] = async (req) => {
    // Retain the coordinator's original terminal reason for a late request;
    // cancellation must not replace it with a new safety diagnosis.
    const drained = coordinator.drainedReason(turn, turnId);
    if (drained !== undefined) {
      coordinator.recordApprovalOutcome(req.toolUseId, {
        outcome: "expired",
        turnId,
        sessionId: turn.sessionId,
        expiryCause: "turn_ended",
        reason: drained,
      });
      recorder?.onApprovalDecision(
        req.toolUseId,
        "expire",
        req.kind ?? "tool",
        undefined,
        undefined,
        {
          outcome: expirySpanOutcome(turn, turnId, "turn_ended", drained),
          cause: "turn_ended",
          reason: drained,
        },
      );
      return Promise.resolve({ behavior: "deny", message: drained });
    }
    // This is the common boundary for SDK tools AND host-internal callers
    // (applications, policy publication, compute and actors). Caller metadata
    // cannot opt a card out of withdrawal or supply its authority.
    const bridge = self();
    const networkCard = req.toolName === "Network" ? req.networkCard : undefined;
    let safety: ReturnType<typeof toolAdmissionSafety>,
      snapshot: AdmissionSafetySnapshot | undefined,
      hostSnapshot: AdmissionSafetySnapshot | undefined;
    try {
      const rootSafety = bridge.admissionSafety;
      // Policy and actor cards represent host operations, not backend input.
      safety =
        req.kind === "policy" || req.kind === "actor" || req.kind === "google" || networkCard
          ? rootSafety
          : toolAdmissionSafety(bridge, req.toolUseId, req.toolName);
      snapshot = safety?.read();
      const before = snapshot;
      if (!networkCard) {
        let waited = false;
        for (const pending of safety?.pendingRecording?.(before, ctx.signal) ?? []) {
          waited = true;
          await pending;
        }
        snapshot = waited || before?.recordingAvailable === false ? safety?.read() : before;
        if (snapshot && !sameAuthority(snapshot, before))
          return { behavior: "deny", message: STALE_SAFETY_ADMISSION };
        // Capture the root host receipt after any pending recording settles so
        // withdrawal events name the root snapshot at card creation, never a
        // pre-settlement state or the causal view's local revision (#4612).
        hostSnapshot = safety === rootSafety ? snapshot : rootSafety?.read();
        // A current root receipt from a compatible caller may be normalized,
        // but stale caller metadata cannot replace host-owned authority.
        if (
          snapshot &&
          req.admissionSnapshot &&
          !sameSafetyAdmission(req.admissionSnapshot, snapshot)
        ) {
          if (!hostSnapshot || !sameSafetyAdmission(req.admissionSnapshot, hostSnapshot))
            return Promise.resolve({ behavior: "deny", message: STALE_SAFETY_ADMISSION });
        }
      } else {
        if (
          snapshot &&
          (!sameAuthority(snapshot, before) ||
            (!snapshot.recordingAvailable && !snapshot.recordingPending) ||
            snapshot.operationRecordingAvailable === false)
        ) {
          return { behavior: "deny", message: STALE_SAFETY_ADMISSION };
        }
        hostSnapshot = snapshot;
      }
      if (
        snapshot &&
        (!hostSnapshot ||
          !sameAuthority(hostSnapshot, snapshot) ||
          hostSnapshot.trustRevision !== snapshot.trustRevision)
      )
        return Promise.resolve({ behavior: "deny", message: STALE_SAFETY_ADMISSION });
    } catch {
      return Promise.resolve({ behavior: "deny", message: STALE_SAFETY_ADMISSION });
    }
    const revalidate = (): string | null => {
      if (
        ctx.signal.aborted ||
        ((safety || ctx.backendId === "claude" || ctx.backendId === "pi") && !ctx.current())
      )
        return STALE_SAFETY_ADMISSION;
      if (networkCard) {
        try {
          return networkCard.revalidate();
        } catch {
          return STALE_SAFETY_ADMISSION;
        }
      }
      try {
        if (
          safetyAdmissionRefusal(safety, snapshot) ||
          (safety && snapshot && !sameSafetyAdmission(snapshot, safety.read()))
        )
          return STALE_SAFETY_ADMISSION;
      } catch {
        return STALE_SAFETY_ADMISSION;
      }
      return null;
    };
    if (revalidate()) return Promise.resolve({ behavior: "deny", message: STALE_SAFETY_ADMISSION });
    if (snapshot) req = { ...req, admissionSnapshot: snapshot };
    // A native permission checkpoint delegates this particular operation to
    // the host validator. Invalid input never raises a generic approval card.
    // Its handler later reads the SAME request receipt, without another write.
    if (
      req.kind !== "policy" &&
      [
        PROPOSE_POLICY_CHANGE_TOOL_NAME,
        `mcp__brain-ui__${PROPOSE_POLICY_CHANGE_TOOL_NAME}`,
      ].includes(req.toolName)
    ) {
      const bridge = self();
      if (!bridge.proposePolicyChange)
        return Promise.resolve({
          behavior: "deny",
          message: "Policy proposals are unavailable in this turn.",
        });
      return bridge.proposePolicyChange(req.toolUseId, req.input as PolicyChangeInput).then(
        (review) =>
          review.state === "updated" && !revalidate()
            ? { behavior: "allow" as const }
            : { behavior: "deny" as const, message: revalidate() ?? review.message },
        (error) => ({
          behavior: "deny" as const,
          message: error instanceof Error ? error.message : "Invalid policy proposal.",
        }),
      );
    }
    // A remembered "always allow" answers grantable tool requests without
    // a card. NEVER for kind "command" — those are destructive-pattern
    // confirmations for tools that are already auto-allowed, and
    // remembering them would silently disable the seatbelt. NEVER either
    // when the backend says the turn's enforced allowlist left this tool
    // out: the grant was given under a wider posture and answering with it
    // would make the narrower one decoration.
    //
    // The store is still READ for such a request, and only read: a grant
    // that exists and is deliberately not applied is the thing worth a
    // record, and there is nothing to record without looking. What the
    // enforced posture forbids is answering from the store (here) and
    // adding to it (dispatch.ts) — not knowing what is in it.
    const remembered =
      req.kind !== "google" &&
      req.kind !== "actor" &&
      req.kind !== "command" &&
      req.kind !== "policy" &&
      host.toolPermissions?.isAutoAllowed(req.toolName) === true;
    if (remembered && req.outsideEnforcedAllowlist) {
      // Body stays constant and the reason rides as an attribute, matching
      // the refusal dispatch.ts records on the write side. A reason spliced
      // into the body reads better in a terminal and aggregates worse: two
      // halves of one policy would not group, and neither would two reasons
      // for the same half.
      host.log.emit({
        severityText: "INFO",
        body: "remembered tool grant not applied",
        attributes: {
          "tool.name": req.toolName,
          "toolUse.id": req.toolUseId,
          reason: "outside this turn's enforced allowlist",
        },
      });
    }
    if (remembered && !req.outsideEnforcedAllowlist) {
      return Promise.resolve().then(() => {
        const refusal = revalidate();
        return refusal ? { behavior: "deny", message: refusal } : { behavior: "allow" };
      });
    }
    return new Promise<PermissionDecision>((resolve) => {
      let unsubscribe: (() => void) | undefined;
      let detachOrphan: (() => void) | undefined;
      let detachWithdrawal: (() => void) | undefined;
      const cleanupWatchers = () => {
        unsubscribe?.();
        unsubscribe = undefined;
        detachOrphan?.();
        detachOrphan = undefined;
        detachWithdrawal?.();
        detachWithdrawal = undefined;
      };
      // The decision stamps the wait/execution boundary on the tool span
      // (grant) or lands the denied outcome (deny) before the backend's
      // own error tool_result can mislabel it — write-once protects it.
      let spanRecorded = false;
      const recorded = (
        decision: PermissionDecision,
        response?: { principalId: string; always?: boolean; channel?: ApprovalChannel },
        expired?: { cause: ApprovalExpiryCause; reason: string; outcome: "timeout" | "cancelled" },
      ) => {
        cleanupWatchers();
        if (!spanRecorded) {
          spanRecorded = true;
          if (expired) {
            recorder?.onApprovalDecision(
              req.toolUseId,
              "expire",
              req.kind ?? "tool",
              undefined,
              undefined,
              expired,
            );
          } else {
            recorder?.onApprovalDecision(
              req.toolUseId,
              decision.behavior === "deny" ? "deny" : response?.always ? "always_allow" : "allow",
              req.kind ?? "tool",
              response?.principalId,
              response?.channel,
            );
          }
        }
        resolve(decision);
      };
      // A request raised after the turn's drain is expired the way the
      // drain expires one, or it would never settle (#3553).
      const drained = coordinator.drainedReason(turn, turnId);
      if (drained !== undefined) {
        coordinator.recordApprovalOutcome(req.toolUseId, {
          outcome: "expired",
          turnId,
          sessionId: turn.sessionId,
          expiryCause: "turn_ended",
          reason: drained,
        });
        recorded({ behavior: "deny", message: drained }, undefined, {
          outcome: expirySpanOutcome(turn, turnId, "turn_ended", drained),
          cause: "turn_ended",
          reason: drained,
        });
        return;
      }
      const expire = (reason: string, cause: ApprovalExpiryCause) => {
        cleanupWatchers();
        // Record the write-once approval expiry on the Activity span immediately
        // so a fast tool_result or turn finish cascadeClose("cancelled") after
        // synchronous abort cannot claim the span before the durable write settles (#1763).
        if (!spanRecorded) {
          spanRecorded = true;
          recorder?.onApprovalDecision(
            req.toolUseId,
            "expire",
            req.kind ?? "tool",
            undefined,
            undefined,
            {
              outcome: expirySpanOutcome(turn, turnId, cause, reason),
              cause,
              reason,
            },
          );
        }
        const writes = host.activity?.governanceWrites;
        const sessionId = turn.sessionId;
        // Coordinator ownership has already been removed from both waiting
        // and in-flight answers. Retain exactly one terminal fact before
        // publishing the outcome or settling the backend wait.
        const committed =
          writes && snapshot && hostSnapshot
            ? Promise.resolve().then(() =>
                writes.record({
                  kind: "safety_admission_expired",
                  turnId,
                  sessionId: sessionId ?? null,
                  actor: "server",
                  model: null,
                  profile: null,
                  payload: {
                    toolUseId: req.toolUseId,
                    evidenceRevision: hostSnapshot.evidenceRevision,
                    trustRevision: hostSnapshot.trustRevision,
                    authorityEpoch: hostSnapshot.authorityEpoch,
                    reason: cause,
                  },
                }),
              )
            : snapshot
              ? Promise.reject(new Error("Safety withdrawal storage is unavailable"))
              : Promise.resolve();
        void committed.then(
          () => {
            coordinator.recordApprovalOutcome(req.toolUseId, {
              outcome: "expired",
              turnId,
              sessionId,
              expiryCause: cause,
              reason,
            });
            recorded({ behavior: "deny", message: reason }, undefined, {
              outcome: expirySpanOutcome(turn, turnId, cause, reason),
              cause,
              reason,
            });
          },
          (error) => {
            // No successful durable-withdrawal claim on storage failure, but
            // cleanup and the backend still receive one explicit terminal.
            const failed = "Safety withdrawal could not be retained; the turn was stopped.";
            coordinator.recordApprovalOutcome(req.toolUseId, {
              outcome: "expired",
              turnId,
              sessionId,
              expiryCause: "grant_storage_failed",
              reason: failed,
            });
            recorded({ behavior: "deny", message: failed }, undefined, {
              outcome: "cancelled",
              cause: "grant_storage_failed",
              reason: failed,
            });
            stopTurnForHost(host, turn, turnId, controller, "approval_record", error);
          },
        );
      };
      if (
        !coordinator.openApproval(req.toolUseId, {
          turn,
          turnId,
          request: req,
          resolve: recorded,
          revalidate,
          ...(snapshot ? { expire } : {}),
        })
      ) {
        resolve({ behavior: "deny", message: "Duplicate tool-approval id" });
        return;
      }
      let delivered = false;
      const invalidate = () => {
        if (networkCard) {
          // A claimed card awaiting grant commit must never absorb a new taint class (#4966).
          if (!coordinator.pendingApprovals.has(req.toolUseId)) {
            const refusal = revalidate();
            if (refusal) {
              coordinator.expireApproval(
                req.toolUseId,
                refusal,
                "safety_changed",
                (p) => p.turn === turn && p.request.toolUseId === req.toolUseId,
              );
            }
            return;
          }
          let action: ReturnType<typeof networkCard.evaluateChange>;
          try {
            action = networkCard.evaluateChange();
          } catch {
            action = { action: "withdraw", reason: STALE_SAFETY_ADMISSION };
          }
          if (action === "noop") return;
          if (action.action === "update") {
            const updated = coordinator.updateApproval(req.toolUseId, {
              revision: action.revision,
              description: action.description,
              ...(action.network ? { network: action.network } : {}),
            });
            if (updated && delivered) {
              host.sendToClients(
                withTurnScope(
                  approvalRequestFrame(updated.request, host.toolPermissions !== null),
                  turn,
                  turnId,
                ),
              );
            }
            return;
          }
          if (action.action === "settle_allowed") {
            coordinator.settleApprovalByGrant(req.toolUseId, undefined, action.reason);
            return;
          }
          coordinator.expireApproval(
            req.toolUseId,
            action.reason,
            "safety_changed",
            (p) => p.turn === turn && p.request.toolUseId === req.toolUseId,
          );
          return;
        }
        if (!revalidate()) return;
        coordinator.expireApproval(
          req.toolUseId,
          STALE_SAFETY_ADMISSION,
          "safety_changed",
          (p) => p.turn === turn && p.request === req,
        );
      };
      if (networkCard?.signal) {
        const orphanSignal = networkCard.signal;
        const onOrphanAbort = () => {
          coordinator.expireApproval(
            req.toolUseId,
            "The network request stopped waiting.",
            "operation_cancelled",
            (p) => p.turn === turn && p.request.toolUseId === req.toolUseId,
          );
        };
        if (orphanSignal.aborted) {
          onOrphanAbort();
          return;
        }
        orphanSignal.addEventListener("abort", onOrphanAbort, { once: true });
        detachOrphan = () => orphanSignal.removeEventListener("abort", onOrphanAbort);
      }
      // A host-raised card whose question stopped holding is withdrawn, never left to wait (#5550).
      const withdrawal = req.withdrawal;
      if (withdrawal) {
        const withdraw = () => {
          const reason = withdrawal.signal.reason;
          coordinator.expireApproval(
            req.toolUseId,
            typeof reason === "string" && reason ? reason.slice(0, 500) : WITHDRAWN,
            "operation_cancelled",
            (p) => p.turn === turn && p.request.toolUseId === req.toolUseId,
          );
        };
        if (withdrawal.signal.aborted) {
          withdraw();
          return;
        }
        withdrawal.signal.addEventListener("abort", withdraw, { once: true });
        detachWithdrawal = () => withdrawal.signal.removeEventListener("abort", withdraw);
      }
      if (safety && snapshot) {
        unsubscribe = safety.subscribe(invalidate);
        invalidate();
        if (!coordinator.pendingApprovals.has(req.toolUseId)) {
          cleanupWatchers();
          return;
        }
      }
      // Checked where the card is delivered, not only where it was asked for: one nobody connected could
      // answer is withdrawn now instead of being parked for a reconnect (#5550).
      if (withdrawal?.deliverable) {
        let deliverable = false;
        try {
          deliverable = withdrawal.deliverable() === true;
        } catch {
          deliverable = false;
        }
        if (!deliverable) {
          coordinator.expireApproval(
            req.toolUseId,
            UNDELIVERABLE,
            "operation_cancelled",
            (p) => p.turn === turn && p.request.toolUseId === req.toolUseId,
          );
          return;
        }
      }
      if (!host.clients.hasClients()) {
        // Not a failure — the card is parked and re-delivered on reconnect
        // (see resendPendingInteractive) — but the wait was invisible before
        // this line existed, and it is bounded only by the turn timeout.
        host.log.emit({
          severityText: "WARN",
          body: "approval requested with no client connected; holding for reconnect",
          attributes: { "tool.name": req.toolName, "toolUse.id": req.toolUseId },
        });
      }
      const liveRequest = coordinator.pendingApprovals.get(req.toolUseId)?.request ?? req;
      delivered = true;
      host.sendToClients(
        withTurnScope(
          approvalRequestFrame(liveRequest, host.toolPermissions !== null),
          turn,
          turnId,
        ),
      );
      host.sendToClients(
        withTurnScope(
          {
            type: "status",
            status: "tool_executing",
            detail: `Waiting for approval: ${req.toolName}`,
          },
          turn,
          turnId,
        ),
      );
      if (turn.sessionId) {
        host.conversations?.approvalRaised({
          sessionId: turn.sessionId,
          turnId,
          toolUseId: req.toolUseId,
          toolName: req.toolName,
        });
      }
    });
  };
  return {
    requestPermission: (req) => {
      if (coordinator.drainedReason(turn, turnId) !== undefined) return requestPermission(req);
      if (ctx.sessionBinding.failed)
        return Promise.resolve({ behavior: "deny", message: STALE_SAFETY_ADMISSION });
      if (!ctx.sessionBinding.pending) return requestPermission(req);
      // One bounded identity wait, before capturing any approval snapshot.
      // Actual permission/health/authority checks remain in the continuation.
      return waitWhile(
        () => !!ctx.sessionBinding.pending && ctx.current(),
        () => ctx.sessionBinding.pending!,
        ctx.signal,
        Date.now() + STORAGE_SETTLEMENT_MS,
      ).then((settled) => {
        if (!settled || ctx.sessionBinding.failed || (ctx.sessionBinding.pending && ctx.current()))
          return { behavior: "deny" as const, message: STALE_SAFETY_ADMISSION };
        return requestPermission(req);
      });
    },
  };
}
