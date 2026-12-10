import packageInfo from "@schlessera/brain-ui-server/package.json" with { type: "json" };
import { Hono } from "hono";
import type { Database } from "bun:sqlite";

import type { ContentRendererDeclaration } from "@schlessera/brain-ui-sdk";
import type { SystemStatus, WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";

import type { AppEnv } from "../app-env.js";
import { boundedCauseText, failureText } from "../governance/safety-store.js";
import type { RuntimeStatusSnapshot } from "../activity/runtime-status.js";
import type { BackendBootFailure } from "../agent/backend.js";
import type { SafetyRecordingStatus, SafetyRecovery } from "../governance/safety-store.js";
import { requireJson } from "../middleware/origin.js";
import { requireOwner } from "../middleware/require-owner.js";
import type { SubscriptionStatus } from "../agent/subscription.js";
import type { MetricSnapshot } from "../observability/index.js";

const startTime = Date.now();

// Public liveness probe. Deliberately minimal: no version/commit, no cron
// detail, no session oracle — this route sits in front of the auth guard and
// is reachable by anyone on the origin.
//
// "Healthy" means the app's own SQLite handle answers a real read, not merely
// that the process accepts connections: the Docker healthcheck gates on this
// route, and a wedged database previously kept reporting healthy while every
// stateful route failed. The probe reads sqlite_master rather than a bare
// SELECT 1 — a constant expression touches no page of the database file, so it
// cannot notice a locked or corrupted one. The unhealthy body carries no
// detail — the route is public.
export function createHealthRoutes(deps: { db: Database; degradedReasons?(): string[] }): Hono {
  return new Hono().get("/health", (c) => {
    try {
      deps.db.query("SELECT name FROM sqlite_master LIMIT 1").get();
    } catch {
      return c.json({ status: "unhealthy" }, 503);
    }
    const reasons = deps.degradedReasons?.() ?? [];
    return c.json({
      status: reasons.length ? "degraded" : "healthy",
      ...(reasons.length ? { reasons } : {}),
      uptime: Date.now() - startTime,
      timestamp: new Date().toISOString(),
    });
  });
}

interface StatusDeps {
  /** Retained checkpoint cleanup and its durable historical cause. */
  getJournalCleanup?(): unknown;
  getBackendAvailability?(): {
    unavailable: BackendBootFailure[];
    lastFailures: BackendBootFailure[];
  };
  getJournalRecovery?(): SystemStatus["journalRecovery"];
  getNativeRecovery?(): SystemStatus["nativeRecovery"];
  /** Trusted metadata from configured modules; absent with an older CLI. */
  getContentRenderers?(signal?: AbortSignal): Promise<ContentRendererDeclaration[] | undefined>;
  /** Git SHA baked at build time (SOURCE_COMMIT), "dev" when unset. */
  sourceCommit: string;
  getCronStatus(): unknown;
  isTurnActive(): boolean;
  /** Recorded counters; undefined when the consumer cannot be read back. */
  getMetrics?(): MetricSnapshot | undefined;
  /** What the server knows about the agent runtime (#211). */
  getRuntime?(): RuntimeStatusSnapshot;
  /** The Claude subscription token: expiry, last proof, last failure (#254). */
  getSubscription?(): Promise<SubscriptionStatus>;
  /** Re-runs the boot's worker host probes and returns what they recorded (#1632). */
  checkWorkerHost?(): WorkerHostStatus | Promise<WorkerHostStatus>;
  /** The brain-wide safety recorder: latched, since, reason, first cause (#3810). Owner only. */
  getSafetyRecording?(): SafetyRecordingStatus;
  /** Owner fallback for automatic safety-recording recovery (#3810). */
  recoverSafetyRecording?(actor: string): SafetyRecovery | Promise<SafetyRecovery>;
  /**
   * The host's Google availability for the Google owner (#5124): its state, why
   * it is unavailable, and a definite revocation's cause. Undefined for anyone
   * else, or when it cannot be read.
   */
  getGoogle?(principalId: string): Promise<GoogleHostStatus | undefined>;
}

/** The `google` field of `/api/status`: never a token, a secret or mail. */
export interface GoogleHostStatus {
  state: "available" | "unavailable";
  reason: string | null;
  revocation: {
    cause: "refresh_refused" | "record_unreadable";
    at: string | null;
    kept: boolean;
  } | null;
  /** The owner's disconnect kept in the Google home (#5571), or null; while it is there, `reason` is `disconnected`. */
  disconnect: {
    phase: "started" | "ended" | null;
    cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
    at: string | null;
  } | null;
}

// Operational status. Registered BEHIND the auth guard: it exposes the git SHA,
// cron job errors (raw stderr with filesystem paths), and whether a turn is
// active — none of which should be readable unauthenticated.
export function createStatusRoutes(deps: StatusDeps): Hono<AppEnv> {
  return new Hono<AppEnv>()
    .get("/status", async (c) => {
      const backendAvailability = deps.getBackendAvailability?.();
      const journalRecovery = deps.getJournalRecovery?.();
      const nativeRecovery = deps.getNativeRecovery?.();
      const subscription = deps.getSubscription ? await deps.getSubscription() : undefined;
      // The cause names a turn and an error's text: the owner's, not every principal's.
      let safetyRecording: SafetyRecordingStatus | undefined;
      if (deps.getSafetyRecording && c.get("principal")?.kind === "owner") {
        try {
          safetyRecording = deps.getSafetyRecording();
        } catch {
          safetyRecording = undefined;
        }
      }
      const contentRenderers = await deps
        .getContentRenderers?.(c.req.raw.signal)
        .catch(() => undefined);
      const principalId = c.get("principal")?.id;
      const google =
        deps.getGoogle && principalId
          ? await deps.getGoogle(principalId).catch(() => undefined)
          : undefined;
      return c.json({
        ...(journalRecovery ? { journalRecovery } : {}),
        ...(nativeRecovery ? { nativeRecovery } : {}),
        ...(contentRenderers !== undefined ? { contentRenderers } : {}),
        healthy:
          !backendAvailability?.unavailable.length &&
          nativeRecovery?.stagingChargedBytes !== null &&
          !nativeRecovery?.stagingRefusal &&
          !journalRecovery?.unresolvedRecords,
        ...(backendAvailability ? { backendAvailability } : {}),
        ...(deps.getJournalCleanup ? { journalCleanup: deps.getJournalCleanup() } : {}),
        uptime: Date.now() - startTime,
        version: deps.sourceCommit,
        software: { release: packageInfo.version, sourceCommit: deps.sourceCommit },
        cronJobs: deps.getCronStatus(),
        activeSession: deps.isTurnActive(),
        // Counters the server recorded this process lifetime — dropped frames,
        // handler failures. Behind the auth guard with everything else here.
        metrics: deps.getMetrics?.() ?? [],
        // The runtime version, whether it is the measured one, the billing mode
        // the last turn actually ran on, and the last auth failure. Here and not
        // on /health: the version is operational detail, and /health is public.
        ...(deps.getRuntime ? { runtime: deps.getRuntime() } : {}),
        // Whether the subscription token is set, when it expires, when it last
        // worked, and what to do about the last auth failure. Never the token.
        ...(subscription ? { subscription } : {}),
        ...(safetyRecording ? { safetyRecording } : {}),
        // Whether Google is available here, and a definite revocation's cause (#5124). The Google owner's only.
        ...(google ? { google } : {}),
      });
    })
    .post("/status/worker-host", async (c) => {
      // "Check again" (#1632): re-runs the real probes the boot ran and answers
      // with what they recorded, the same object /status carries as
      // `runtime.workerHost`. Behind the guard like /status. It admits nothing:
      // every turn still runs its own probe.
      if (!deps.checkWorkerHost) return c.json({ error: "Not found" }, 404);
      return c.json(await deps.checkWorkerHost());
    })
    .post("/status/safety-recording/recover", requireOwner(), requireJson(), async (c) => {
      // Runs the same recovery the host runs by itself, with its preconditions:
      // it refuses, changing nothing, while any safety producer is open.
      if (!deps.recoverSafetyRecording) return c.json({ error: "Not found" }, 404);
      c.header("Cache-Control", "no-store");
      try {
        const recovery = await deps.recoverSafetyRecording(c.get("principal")!.id);
        return c.json({ recovery, safetyRecording: deps.getSafetyRecording?.() });
      } catch (error) {
        // The refusal passes the same sink as every stored cause (#5103).
        const raw = failureText(error);
        return c.json(
          {
            code: /producers/.test(raw) ? "producers_open" : "unavailable",
            message: boundedCauseText(raw),
            retryable: true,
          },
          409,
        );
      }
    });
}
