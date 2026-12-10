/**
 * What the server knows about the agent runtime it drives (#211,
 * docs/decisions/claude-code-runtime.md, "The server knows the version").
 *
 * The worker host entry (#1632) is a fourth: whether the latest real probe
 * could establish the agent worker boundary.
 *
 * Three sources, kept apart because they answer different questions: what the
 * boot probe found (the binary a turn WOULD spawn), what the last turn
 * reported (the binary that DID run, the credential it selected, the billing
 * mode that implies), and the last authentication failure, so an operator is
 * told to log in again before the next turn fails the same way. Served behind
 * the auth guard on `/api/status`; the per-run half is also on each run's
 * root span.
 */
import type {
  BackendActivityEvent,
  BackendRuntimeReport,
  BillingMode,
  SubscriptionAuthAction,
} from "@schlessera/brain-ui-sdk/server";
import type { WorkerHostProbe } from "@schlessera/brain-host-runtime/internal";
import {
  SUBSCRIPTION_AUTH_INSTRUCTIONS,
  subscriptionAuthAction,
  type GovernedStatus,
  type WorkerHostCheck,
  type WorkerHostStatus,
  type WorkerLimitsStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import type { Logger } from "@opentelemetry/api-logs";

import type { SyncRuntimeStatus } from "./sync-runtime.js";

type RuntimeObserved = Extract<BackendActivityEvent, { kind: "runtime_observed" }>;
type AuthFailure = Extract<BackendActivityEvent, { kind: "auth_failure" }>;

/** An auth failure as the status reports it: the runtime's text, with any credential redacted. */
type RecordedAuthFailure = Omit<AuthFailure, "kind"> & {
  runId: string;
  at: string;
  /**
   * What the operator does about it (#254). Only a turn that ran on the
   * subscription has one: a profile with its own credential is not fixed by
   * a new subscription token.
   */
  action?: SubscriptionAuthAction;
  /** Set when the turn's profile declares its own API credential. */
  policy?: BillingMode;
};

/**
 * Which envelope a worker host probe established (#1632): the ordinary one
 * every chat, voice and handoff turn needs, or the restricted one an
 * autonomous turn needs.
 */
export type WorkerHostMode = "ordinary" | "restricted";

/** One launch refused for host private state (#4301): the setting, the live name and the mount row. */
export interface PrivateStateExposure {
  at: number;
  reason: "private_state_exposed";
  setting: string;
  path: string;
  row: string;
  scope: "launch";
}

export interface RuntimeStatusSnapshot {
  /** One entry per backend whose runtime was probed at boot. */
  boot: Array<{ backendId: string } & BackendRuntimeReport>;
  /**
   * Whether this host can run the agent worker boundary (#1632): probed at
   * boot, then re-recorded by every turn's own probe and every explicit
   * check, so it is always the latest real probe. Absent until one has run.
   */
  workerHost?: WorkerHostStatus;
  /** Last incomplete private-state alias check, retained across recovery and restart. */
  operationalStateLastFailure?: {
    at: number;
    errorClass: "OperationalStateAliasVerificationUnavailable";
    callSite: "operationalStateRefusal";
    scope: "governed";
    detail: string;
  };
  /**
   * The last launch refused because host private state was reachable in its
   * namespace (#4301), retained across restart like its neighbour. A
   * diagnostic, never a verdict any admission or launch reads.
   */
  privateStateLastExposure?: PrivateStateExposure;
  /**
   * Masked launches that skipped launch qualification because no private-state
   * layout is registered for their brain in this process (#4301): how many,
   * and the last one's launch site and brain. Absent while there are none.
   */
  unqualifiedLaunches?: {
    count: number;
    last?: {
      at: number;
      site: "agent" | "maintenance" | "transport" | "synchronous-maintenance";
      brain: string;
    };
  };
  /** The last turn's own report. */
  lastObserved?: Omit<RuntimeObserved, "kind"> & { runId: string; at: string };
  /** The last turn that failed to authenticate. */
  lastAuthFailure?: RecordedAuthFailure;
  /**
   * What scheduled `brain sync` runs recorded (#290), read from the activity
   * store because the container cron wrapper is another process. Set by the
   * status route, not by this module.
   */
  sync?: SyncRuntimeStatus;
}

export interface RuntimeStatus {
  setBoot(probes: Array<{ backendId: string; report: BackendRuntimeReport }>): void;
  observe(event: RuntimeObserved, runId: string): void;
  /** `policy` is what the run's profile requires, when the runtime reported it. */
  authFailure(event: AuthFailure, runId: string, policy?: BillingMode): void;
  /** The last auth failure of a turn that ran on the subscription. */
  subscriptionAuthFailure(): (RecordedAuthFailure & { action: SubscriptionAuthAction }) | undefined;
  /** A turn that ran on the subscription succeeded, and ended at `at`. */
  subscriptionProven(at: number): void | Promise<void>;
  /**
   * Records a real worker host probe's outcome (#1632). Logs the first
   * outcome per mode and each change after it, never a repeat.
   */
  recordWorkerHost(
    mode: WorkerHostMode,
    probe: WorkerHostProbe,
    trigger: WorkerHostCheck["trigger"],
  ): void;
  /**
   * The server runs as uid 0 (#1638): logs `warning` once and keeps it on
   * the worker host status for as long as the process lives.
   */
  recordRootServer(warning: string): void;
  /**
   * The resource limits workers run under (#1660), re-read with every probe.
   * Logs the first answer and each change: what is enforced, and a warning
   * for each limit this host cannot enforce.
   */
  recordWorkerLimits(limits: WorkerLimitsStatus): void;
  /**
   * Whether `governed` can run and where the brain's code is evaluated
   * (#1648). Logs the first answer and each change; an unavailable one is a
   * warning.
   */
  recordGoverned(status: GovernedStatus): void;
  snapshot(): RuntimeStatusSnapshot;
}

// Tokens and keys look like this — any `sk-` key (Anthropic, OpenRouter,
// OpenAI), a bearer or key header, or any long opaque run of token
// characters; a runtime message that quotes one must not carry it onto
// /api/status or into the log. Over-redacting a request id costs nothing.
const CREDENTIAL = /\bsk-[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|\bx-api-key:\s*\S+|[A-Za-z0-9_-]{32,}/gi;

/** `text` with anything shaped like a credential replaced. */
export function redactCredentials(text: string): string {
  return text.replace(CREDENTIAL, "[redacted]");
}

/**
 * `log`, when given, receives one WARN per auth failure carrying the
 * instruction for it, so the log says what `/api/status` says. `keepProof`,
 * when given, keeps a successful subscription turn's end the moment it is
 * committed, before detail retention can prune the span it came from.
 */
export function createRuntimeStatus(
  now: () => Date = () => new Date(),
  log?: Logger,
  keepProof?: (at: number) => void | Promise<void>,
): RuntimeStatus {
  let boot: RuntimeStatusSnapshot["boot"] = [];
  let lastObserved: RuntimeStatusSnapshot["lastObserved"];
  let lastAuthFailure: RecordedAuthFailure | undefined;
  let lastSubscriptionFailure:
    | (RecordedAuthFailure & { action: SubscriptionAuthAction })
    | undefined;
  const workerHost: WorkerHostStatus = {};
  return {
    setBoot(probes) {
      boot = probes.map(({ backendId, report }) => ({ backendId, ...report }));
    },
    observe({ kind: _kind, ...event }, runId) {
      lastObserved = { ...event, runId, at: now().toISOString() };
    },
    authFailure({ kind: _kind, message, ...event }, runId, policy) {
      const recorded: RecordedAuthFailure = {
        ...event,
        ...(message ? { message: redactCredentials(message) } : {}),
        runId,
        at: now().toISOString(),
      };
      // A profile that declares its own API credential: its own key or token
      // failed, and nothing about the subscription follows from that.
      if (policy === "api") {
        lastAuthFailure = { ...recorded, policy };
        log?.emit({
          severityText: "WARN",
          body:
            `a turn on a profile with its own credential failed to authenticate (${event.errorClass}). ` +
            "Check that profile's credential; the subscription token is not involved.",
          attributes: {
            "run.id": runId,
            "failure.class": event.errorClass,
            "billing.policy": policy,
          },
        });
        return;
      }
      const action = subscriptionAuthAction(event.errorClass);
      lastSubscriptionFailure = { ...recorded, action };
      lastAuthFailure = lastSubscriptionFailure;
      log?.emit({
        severityText: "WARN",
        body: `a turn failed to authenticate (${event.errorClass}). ${SUBSCRIPTION_AUTH_INSTRUCTIONS[action]}`,
        attributes: { "run.id": runId, "failure.class": event.errorClass, "auth.action": action },
      });
    },
    subscriptionAuthFailure: () => lastSubscriptionFailure,
    subscriptionProven(at) {
      return keepProof?.(at);
    },
    recordWorkerHost(mode, probe, trigger) {
      const previous = workerHost[mode];
      const checkedAt = now().toISOString();
      const check: WorkerHostCheck = probe.ok
        ? {
            available: true,
            checkedAt,
            trigger,
            ...(probe.identity ? { identity: probe.identity, workerUid: probe.workerUid } : {}),
          }
        : { available: false, requirement: probe.requirement, checkedAt, trigger };
      workerHost[mode] = check;
      // Every turn re-probes; only a first answer or a changed one is news.
      const repeat =
        previous !== undefined &&
        (previous.available
          ? check.available &&
            previous.identity === check.identity &&
            previous.workerUid === check.workerUid
          : !check.available && previous.requirement === check.requirement);
      if (repeat) return;
      const attributes = { "worker_host.mode": mode, "worker_host.trigger": trigger };
      log?.emit(
        check.available
          ? {
              severityText: "INFO",
              body: `the ${mode} agent worker boundary is available on this host`,
              attributes,
            }
          : {
              severityText: "WARN",
              body:
                `agent turns that need the ${mode} worker boundary cannot run on this host: ${check.requirement}. ` +
                "The server keeps running and every turn checks again (docs/hosting/agent-workers.md).",
              attributes: { ...attributes, "worker_host.requirement": check.requirement },
            },
      );
    },
    recordWorkerLimits(limits) {
      const previous = workerHost.limits;
      workerHost.limits = limits;
      if (previous && JSON.stringify(previous) === JSON.stringify(limits)) return;
      log?.emit({
        severityText: "INFO",
        body: `agent workers run under resource limits: ${limits.enforced.map((e) => `${e.limit}=${e.value} (${e.source})`).join(", ") || "none"}`,
        attributes: {
          "worker_host.limits.enforced": limits.enforced.map((e) => e.limit).join(","),
        },
      });
      for (const { limit, reason } of limits.absent) {
        if (reason.startsWith("turned off")) continue;
        log?.emit({
          severityText: "WARN",
          body: `agent worker ${limit} limit is not enforced on this host: ${reason} (docs/hosting/agent-workers.md#resource-limits)`,
          attributes: { "worker_host.limit": limit, "worker_host.limit_reason": reason },
        });
      }
    },
    recordRootServer(warning) {
      if (workerHost.rootServer) return;
      workerHost.rootServer = { warning };
      log?.emit({
        severityText: "WARN",
        body: warning,
        attributes: { "worker_host.root_server": true },
      });
    },
    recordGoverned(status) {
      const previous = workerHost.governed;
      workerHost.governed = status;
      if (previous && JSON.stringify(previous) === JSON.stringify(status)) return;
      const attributes = {
        "governed.available": status.available,
        "governed.host_execution": status.hostExecution,
        ...(status.available ? {} : { "governed.reason": status.reason }),
      };
      log?.emit(
        status.available
          ? {
              severityText: "INFO",
              body: "the governed profile is available; the brain's own code runs only in maintenance workers",
              attributes,
            }
          : // A worker host failure is already a warning of its own; say it once.
            {
              severityText: status.reason === "worker_host_unavailable" ? "INFO" : "WARN",
              body: `the governed profile is unavailable (${status.reason}): ${status.detail}. ${status.reason === "private_state_unverified" ? "Governed and strict turns are refused until private-state verification succeeds." : status.reason === "private_state_exposed" ? "Governed and strict turns are refused until the exposed private state is masked or removed; the next admission checks again." : status.reason === "worker_host_unavailable" ? "Agent turns cannot start until worker host qualification succeeds." : "Interactive and voice turns run under strict."}`,
              attributes,
            },
      );
    },
    snapshot() {
      return {
        boot,
        ...(workerHost.ordinary ||
        workerHost.restricted ||
        workerHost.rootServer ||
        workerHost.limits ||
        workerHost.governed
          ? { workerHost: { ...workerHost } }
          : {}),
        ...(lastObserved ? { lastObserved } : {}),
        ...(lastAuthFailure ? { lastAuthFailure } : {}),
      };
    },
  };
}
