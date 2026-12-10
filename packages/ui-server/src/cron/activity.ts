import type { Database } from "bun:sqlite";

import type { AwaitableActivityStore } from "../activity/store.js";
import { observeWrite } from "../activity/store-writes.js";
import { resolveSystemPrincipal, type Principal } from "../db/principals.js";
import { principalWrites } from "../db/principal-writes.js";

/** A cron run's root span in the activity store. */
interface CronSpan {
  runId: string;
  rootSpanId: string;
}

const SCHEDULED_JOBS = { identity: "scheduled-jobs", label: "Scheduled jobs" } as const;

/**
 * The principal every scheduled run is attributed to, created on first use on
 * `db` itself: the cron runner's and module discovery's own connection, and
 * the server while it boots, before its write worker opens (#5262).
 */
export function scheduledJobsPrincipal(db: Database) {
  return resolveSystemPrincipal(db, SCHEDULED_JOBS);
}

/**
 * The same principal for the server once its app connection is read-only
 * (#5507): read at once when it is current, created or relabelled through
 * the principal writes the app registered on its write worker.
 */
export async function scheduledJobsPrincipalThroughWrites(db: Database): Promise<Principal> {
  return principalWrites(db).system(SCHEDULED_JOBS.identity, SCHEDULED_JOBS.label);
}

/**
 * Open the root span of one run of `name`, attributed to the scheduled-jobs
 * principal. The one shape every scheduled run writes, so a status read finds
 * each the same way: in the container cron process, a job the crontab wrapper
 * (`run-job.ts`) runs and module discovery; in the server process, the turn
 * journal's idle `journal-scrub` (`turn-journal.ts`).
 */
export function startCronSpan(
  db: Database,
  store: AwaitableActivityStore,
  name: string,
  failed: (error: unknown) => void = () => {},
  principal: Principal = scheduledJobsPrincipal(db),
): CronSpan {
  const runId = `cron-${name}-${Date.now()}`;
  const rootSpanId = `${runId}:root`;
  // A store that commits off the event loop reports a failed write to `failed`.
  observeWrite(
    store.startSpan({
      spanId: rootSpanId,
      runId,
      name: `cron ${name}`,
      kind: "cron",
      origin: "cron",
      jobName: name,
      principalId: principal.id,
    }),
    failed,
  );
  return { runId, rootSpanId };
}
