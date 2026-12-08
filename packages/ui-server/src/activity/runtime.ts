/**
 * The activity runtime: everything the activity record needs to live inside
 * one app instance — store, live stream, notifier, push sender, the boot
 * orphan sweep, and the always-on lifecycle tick (stale sweep, notification
 * detection, push delivery, hourly prune). `createApp` constructs one and
 * wires its pieces into the host, routes, and bridge; `close()` releases the
 * interval and subscriptions, and joins admitted push outcome writes.
 *
 * Nothing here may block boot or fail the observed work: the sweep and every
 * tick pass log and continue on failure.
 */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import type { ActivityQuery, ActivityQueryResult } from "@schlessera/brain-ui-sdk/server";

import {
  ACTIVITY_DETAIL_RETENTION_DAYS,
  createActivityStore,
  type AwaitableActivityStore,
  type RollupPricing,
} from "./store.js";
import {
  afterWrite,
  createOffloopActivityStore,
  observeWrite,
  type ActivityPricingConfig,
} from "./store-writes.js";
import type { SqliteWriter } from "../db/write-worker.js";
import { createActivityStream, type ActivityStream } from "./stream.js";
import { createOffloopNotifier } from "./notify-writes.js";
import { createActivityNotifier, type ActivityNotifier } from "./notify.js";
import { createPushSender, type AwaitablePushSender } from "./push-sender.js";
import { createActionNotifier } from "../inbox/notify.js";
import {
  createOffloopActionNotifier,
  type AwaitableActionNotifier,
} from "../inbox/notify-writes.js";
import { digestRetentionFloor } from "./digest.js";
import { runActivityQuery } from "./query.js";
import { createSettingsWrites, type SettingsWrites } from "../db/settings-writes.js";
import {
  createRuntimeStatus,
  type PrivateStateExposure,
  type RuntimeStatus,
  type RuntimeStatusSnapshot,
} from "./runtime-status.js";
import type { GovernanceEventInput } from "../governance/events.js";
import { createGovernanceWrites, type GovernanceWrites } from "../governance/event-writes.js";
import { getSetting } from "../db/settings.js";

// Activity lifecycle cadence. The stale threshold must comfortably exceed
// the cron wrapper's heartbeat interval (~30s) so a live writer is never
// swept; the tick doubles as the always-on low-frequency sweep the
// notification layer extends.
const ACTIVITY_TICK_MS = 20_000;
const ACTIVITY_STALE_AFTER_MS = 2 * 60 * 1000;
const ACTIVITY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const ACTIVITY_HARD_CEILING_MS = 90 * 24 * 60 * 60 * 1000;
/** Acknowledged notification intents are kept this long, then deleted. */
const INTENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface ActivityRuntime {
  store: AwaitableActivityStore;
  stream: ActivityStream;
  notifier: ActivityNotifier;
  pushSender: AwaitablePushSender;
  /** Durable Action notices: windows, per-destination attempts, digest coverage. */
  actionNotices: AwaitableActionNotifier;
  /** What the server knows about the agent runtime (boot probe, last turn, last auth failure). */
  runtime: RuntimeStatus & {
    /** Retain the last launch refused for private state (#4301); the durable write is off the launch path. */
    recordPrivateStateExposure(exposure: PrivateStateExposure): void;
  };
  /** The agent-facing read seam (bridge.queryActivity). */
  query(query: ActivityQuery): ActivityQueryResult;
  /**
   * The governance-event writer (#1651), for the turn recorders. Throws on an
   * invalid event. With a write worker the row commits there (#2850); the
   * promise settles once it has, and never rejects: a failed commit is logged.
   */
  governance(input: GovernanceEventInput): Promise<void>;
  /** Every governance write, committed on the write worker when there is one (#2850). */
  governanceWrites: GovernanceWrites;
  close(): Promise<void>;
}

export function createActivityRuntime(
  db: Database,
  deps: {
    log: Logger;
    /**
     * The app's shared model-pricing instance, for rollup-time effective
     * cost. Optional so embedders without one fall back to the store's own
     * env-derived default (the same instance shape, just not shared).
     */
    pricing?: RollupPricing;
    /**
     * The app's write worker. Present, every standalone Activity write
     * commits there, off the event loop (#2814), pricing its rollups from
     * `pricingConfig`'s table.
     */
    writer?: SqliteWriter;
    settingsWrites?: SettingsWrites;
    pricingConfig?: ActivityPricingConfig;
  },
): ActivityRuntime {
  const { log } = deps;
  const settingsWrites = deps.settingsWrites ?? createSettingsWrites(db, deps.writer);
  const store: AwaitableActivityStore = deps.writer
    ? createOffloopActivityStore(db, deps.writer, {
        ...(deps.pricing ? { pricing: deps.pricing } : {}),
        ...(deps.pricingConfig ? { pricingConfig: deps.pricingConfig } : {}),
        log,
      })
    : createActivityStore(db, { ...(deps.pricing ? { pricing: deps.pricing } : {}), log });
  const stream = createActivityStream(store, log);
  const governanceWrites = createGovernanceWrites(db, deps.writer);
  const runtime = createRuntimeStatus(undefined, log, (at) =>
    settingsWrites.keepSubscriptionProof(at),
  );
  type AliasFailure = NonNullable<RuntimeStatusSnapshot["operationalStateLastFailure"]>;
  const stored = getSetting<Partial<AliasFailure> | null>(db, "operationalState.lastFailure", null);
  let aliasFailure: AliasFailure | undefined =
    stored &&
    Number.isFinite(stored.at) &&
    typeof stored.detail === "string" &&
    stored.errorClass === "OperationalStateAliasVerificationUnavailable" &&
    stored.callSite === "operationalStateRefusal" &&
    stored.scope === "governed"
      ? (stored as AliasFailure)
      : undefined;
  const aliasWrites = new Set<Promise<void>>();
  const storedExposure = getSetting<Partial<PrivateStateExposure> | null>(
    db,
    "privateState.lastExposure",
    null,
  );
  let lastExposure: PrivateStateExposure | undefined =
    storedExposure &&
    Number.isFinite(storedExposure.at) &&
    storedExposure.reason === "private_state_exposed" &&
    storedExposure.scope === "launch" &&
    [storedExposure.setting, storedExposure.path, storedExposure.row].every(
      (value) => typeof value === "string",
    )
      ? (storedExposure as PrivateStateExposure)
      : undefined;

  // The notifier resumes its persisted cursor, including terminal changes
  // committed while this server was down and interruptions from the boot sweep.
  // With a write worker, every notifier and push bookkeeping write commits
  // there (#2850); who is watching is taken where each tick is submitted.
  const offloop = deps.writer
    ? createOffloopNotifier(db, deps.writer, { watched: () => stream.watched(), log })
    : undefined;
  const notifier =
    offloop?.notifier ??
    createActivityNotifier({
      db,
      store,
      isWatched: (scope) => stream.isWatched(scope),
      log,
    });
  const pushSender = createPushSender(db, {
    log,
    writer: deps.writer,
    ...(offloop ? { writes: offloop.push } : {}),
  });
  const offloopActions = deps.writer ? createOffloopActionNotifier(db, deps.writer) : undefined;
  const actionNotices = offloopActions?.notices ?? createActionNotifier(db);

  // Boot sweep: close this server's orphans from a previous life (interrupted).
  const sweepFailed = (err: unknown) => {
    log.emit({
      severityText: "WARN",
      body: "boot activity sweep failed",
      attributes: { error: err instanceof Error ? err.message : String(err) },
    });
  };
  try {
    afterWrite(
      store.sweepOwnOrphans(),
      (orphans) => {
        if (orphans > 0) {
          log.emit({
            severityText: "WARN",
            body: "closed orphaned activity spans from a previous process",
            attributes: { count: orphans },
          });
        }
      },
      sweepFailed,
    );
  } catch (err) {
    sweepFailed(err);
  }

  let delivering = false;
  let closed: Promise<void> | undefined;
  let lastPrune = 0;
  const tickFailed = (err: unknown) => {
    log.emit({
      severityText: "WARN",
      body: "activity tick failed",
      attributes: { error: err instanceof Error ? err.message : String(err) },
    });
  };
  const tick = setInterval(() => {
    if (closed) return;
    try {
      afterWrite(
        store.sweepStale(ACTIVITY_STALE_AFTER_MS),
        (stale) => {
          if (stale > 0) {
            log.emit({
              severityText: "WARN",
              body: "closed stale activity spans (writer went silent)",
              attributes: { count: stale },
            });
            stream.pump();
          }
        },
        tickFailed,
      );
      observeWrite(notifier.tick(), tickFailed);
      // Action notices: join newly eligible decisions to their fixed window
      // and store any due client-local digest. Isolated so a failure here
      // never stalls activity delivery.
      const actionTickFailed = (err: unknown) => {
        log.emit({
          severityText: "WARN",
          body: "action notice tick failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        });
      };
      try {
        if (offloopActions) observeWrite(offloopActions.tick(), actionTickFailed);
        else {
          actionNotices.enroll();
          actionNotices.generateDue();
        }
      } catch (err) {
        actionTickFailed(err);
      }
      // Async delivery, reentrancy-guarded: a slow push service must not
      // stack passes; the next tick simply retries what stayed pending.
      if (!delivering) {
        delivering = true;
        void pushSender
          .deliverPending(notifier)
          .then(() => pushSender.deliverActions(actionNotices))
          .catch((err) =>
            log.emit({
              severityText: "WARN",
              body: "push delivery pass failed",
              attributes: { error: err instanceof Error ? err.message : String(err) },
            }),
          )
          .finally(() => {
            delivering = false;
          });
      }
      if (Date.now() - lastPrune > ACTIVITY_PRUNE_INTERVAL_MS) {
        lastPrune = Date.now();
        // Self-heal the pricing table on server traffic: without this, a
        // long-lived server rolls up from whatever the boot-time refresh
        // fetched. Single-flight + TTL inside ensureFresh make the hourly
        // call free when fresh. The rollup path itself stays synchronous —
        // never refresh from inside the store.
        const pricing = deps.pricing as { ensureFresh?: () => Promise<void> } | undefined;
        if (typeof pricing?.ensureFresh === "function") {
          void pricing.ensureFresh().catch(() => {});
        }
        observeWrite(
          store.prune({
            // Full detail survives until the digest has covered it AND the
            // retention window has passed; the hard ceiling bounds growth even
            // if the digest job silently dies.
            digestFloorAt: digestRetentionFloor(db),
            detailRetentionMs: ACTIVITY_DETAIL_RETENTION_DAYS * 24 * 60 * 60 * 1000,
            hardCeilingMs: ACTIVITY_HARD_CEILING_MS,
          }),
          tickFailed,
        );
        observeWrite(notifier.pruneAcknowledged(INTENT_RETENTION_MS), tickFailed);
      }
    } catch (err) {
      tickFailed(err);
    }
  }, ACTIVITY_TICK_MS);
  // A Bun interval would otherwise keep a closed test app's process alive.
  if (typeof tick === "object" && "unref" in tick) tick.unref();

  return {
    store,
    stream,
    notifier,
    pushSender,
    actionNotices,
    runtime: {
      ...runtime,
      recordGoverned(status) {
        runtime.recordGoverned(status);
        if (
          status.available ||
          status.reason !== "private_state_unverified" ||
          aliasFailure?.detail === status.detail
        )
          return;
        const notice: AliasFailure = {
          at: Date.now(),
          errorClass: "OperationalStateAliasVerificationUnavailable",
          callSite: "operationalStateRefusal",
          scope: "governed",
          detail: status.detail,
        };
        aliasFailure = notice;
        const pending = Promise.resolve()
          .then(() => settingsWrites.setSetting("operationalState.lastFailure", notice))
          .catch((error) => {
            // A failed diagnostic write never hides the turn admission refusal.
            // Permit the next status check to retry the durable write.
            if (aliasFailure === notice) aliasFailure = undefined;
            try {
              log.emit({
                severityText: "WARN",
                body: `private-state alias failure could not be retained: ${String(error)}`,
              });
            } catch {
              /* diagnostic only */
            }
          });
        aliasWrites.add(pending);
        void pending.finally(() => aliasWrites.delete(pending));
      },
      recordPrivateStateExposure(exposure) {
        lastExposure = exposure;
        // Off the launch path: a failed write never changes the launch's result (#4301).
        const pending = Promise.resolve()
          .then(() => settingsWrites.setSetting("privateState.lastExposure", exposure))
          .catch((error) => {
            try {
              log.emit({
                severityText: "WARN",
                body: `private-state exposure could not be retained: ${String(error)}`,
              });
            } catch {
              /* diagnostic only */
            }
          });
        aliasWrites.add(pending);
        void pending.finally(() => aliasWrites.delete(pending));
      },
      snapshot() {
        return {
          ...runtime.snapshot(),
          ...(aliasFailure ? { operationalStateLastFailure: aliasFailure } : {}),
          ...(lastExposure ? { privateStateLastExposure: lastExposure } : {}),
        };
      },
    },
    query: (query) => runActivityQuery(db, store, query, notifier),
    governance: (input) =>
      governanceWrites.record(input).then(
        () => {},
        (err: unknown) => {
          log.emit({
            severityText: "WARN",
            body: `governance event not recorded: ${err instanceof Error ? err.message : String(err)}`,
          });
        },
      ),
    governanceWrites,
    close() {
      if (closed) return closed;
      clearInterval(tick);
      const failures: unknown[] = [];
      try {
        stream.close();
      } catch (error) {
        failures.push(error);
      }
      return (closed = Promise.all([...aliasWrites])
        .then(() => pushSender.close())
        .catch((error) => {
          failures.push(error);
        })
        .then(() => {
          if (failures.length === 1) throw failures[0];
          if (failures.length)
            throw new AggregateError(
              failures,
              "Activity shutdown retained failed cleanup outcomes.",
            );
        }));
    },
  };
}
