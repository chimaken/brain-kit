import type {
  SessionRecovery,
  SessionRecoveryLatest,
  SessionRecoveryPending,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { Principal } from "../db/principals.js";
import type { WsHost } from "./host.js";
import type { AcceptedWork } from "./session-work.js";

/**
 * Session recovery (#964, D52 §6): the host's own account of a session's
 * latest accepted request and of the interactions waiting in it.
 *
 * Every fact here comes from a host record. Acceptance order is the
 * persisted revision; queued and running come from the coordinator, which
 * is process-local and so never survives a restart; a terminal outcome comes
 * only from the Activity rollup of the request's turn. Where none of those
 * proves the state, the answer is `unknown`. A read never selects a session,
 * starts work, replies to anything or grants anything.
 */

/** Whether this host can answer recovery reads: it records acceptance and reads it back. */
export function supportsSessionRecovery(host: Pick<WsHost, "catalog">): boolean {
  return (
    typeof host.catalog.acceptWork === "function" && typeof host.catalog.latestWork === "function"
  );
}

/** Each coordinator's newest acceptance per session: only its outcome orders the session. */
const latestAcceptance = new WeakMap<object, Map<string, number>>();

/**
 * Record that the host accepted a request for a known session, and return
 * its revision. A failed write leaves the session unordered: its recovery
 * reads `unknown` until a later acceptance is recorded, because the
 * persisted latest request is now older than the work actually accepted.
 * The write commits off the event loop (#2850); acceptances settle in the
 * order they were made, so the last one to settle decides.
 */
export function acceptRequest(
  host: Pick<WsHost, "catalog" | "coordinator">,
  sessionId: string,
  requestId: string | undefined,
  backendId: string | null,
): number | undefined {
  if (!host.catalog.acceptWork) return undefined;
  const latest = latestAcceptance.get(host.coordinator) ?? new Map<string, number>();
  latestAcceptance.set(host.coordinator, latest);
  const mine = (latest.get(sessionId) ?? 0) + 1;
  latest.set(sessionId, mine);
  const revision = host.catalog.acceptWork(sessionId, requestId ?? null, backendId, (stored) => {
    if (latest.get(sessionId) !== mine) return;
    latest.delete(sessionId);
    host.coordinator.setSessionOrdered(sessionId, stored);
  });
  if (revision === null) {
    host.coordinator.setSessionOrdered(sessionId, false);
    return undefined;
  }
  return revision;
}

/** The outcome of one recovery read, before it becomes an HTTP response. */
type RecoveryRead =
  | { kind: "ok"; recovery: SessionRecovery }
  | { kind: "unauthorized" }
  | { kind: "not_found" };

/** A request the coordinator holds for the session right now. */
interface LiveRequest {
  revision: number | undefined;
  state: "queued" | "running";
  turnId?: string;
  startedAt?: number;
}

function liveRequests(host: WsHost, sessionId: string): LiveRequest[] {
  const live: LiveRequest[] = [];
  const starting = host.coordinator.startingBySession.get(sessionId);
  if (starting && !starting.cancelled) {
    live.push({ revision: starting.revision, state: "queued" });
    for (const entry of starting.queue) live.push({ revision: entry.revision, state: "queued" });
  }
  const turn = host.coordinator.bySession.get(sessionId);
  if (turn) {
    // A slot between turns holds no request; one that has taken a request
    // but not yet handed it to the backend holds a queued one.
    if (turn.revision !== undefined || turn.startedAt !== undefined) {
      live.push(
        turn.startedAt !== undefined
          ? {
              revision: turn.revision,
              state: "running",
              turnId: turn.turnId,
              startedAt: turn.startedAt,
            }
          : { revision: turn.revision, state: "queued" },
      );
    }
    for (const entry of turn.queue) live.push({ revision: entry.revision, state: "queued" });
  }
  return live;
}

const UNKNOWN: SessionRecoveryLatest = {
  requestId: null,
  turnId: null,
  state: "unknown",
  outcome: null,
  startedAt: null,
  endedAt: null,
};

function latestOf(
  host: WsHost,
  sessionId: string,
  row: AcceptedWork | null,
  live: LiveRequest[],
): SessionRecoveryLatest {
  // Ordering evidence is missing: the newest acceptance was not recorded, or
  // the newest live request carries no revision. Nothing older may stand in
  // for it. (Live requests are listed oldest first, in the order the slot
  // runs them, so an older one without a revision is older than the latest.)
  if (
    host.coordinator.unorderedSessions.has(sessionId) ||
    (live.length > 0 && live.at(-1)!.revision === undefined)
  ) {
    return UNKNOWN;
  }
  if (row === null) return UNKNOWN;
  // A live request newer than the persisted latest contradicts it.
  if (live.some((request) => request.revision! > row.revision)) return UNKNOWN;
  const match = live.find((request) => request.revision === row.revision);
  if (match) {
    if (match.state === "queued") {
      // Not dispatched yet, so it cannot have a turn on record.
      if (row.turnId !== null) return UNKNOWN;
      return { ...UNKNOWN, requestId: row.requestId, state: "queued" };
    }
    if (row.turnId !== null && row.turnId !== match.turnId) return UNKNOWN;
    return {
      ...UNKNOWN,
      requestId: row.requestId,
      turnId: match.turnId!,
      state: "running",
      startedAt: match.startedAt!,
    };
  }
  // Not held by this process. Without a dispatched turn there is nothing to
  // prove: a queue lost to a restart, or a request dropped before it ran.
  if (row.turnId === null) return { ...UNKNOWN, requestId: row.requestId };
  const known = {
    ...UNKNOWN,
    requestId: row.requestId,
    turnId: row.turnId,
    startedAt: row.startedAt,
  };
  const rollup = host.activity?.store.runRollup?.(row.turnId) ?? null;
  // The Activity run of this turn must have ended, and must not belong to
  // another session.
  if (!rollup || rollup.outcome === null || rollup.endedAt === null) return known;
  if (rollup.sessionId !== null && rollup.sessionId !== sessionId) return UNKNOWN;
  return {
    requestId: row.requestId,
    turnId: row.turnId,
    state: "terminal",
    outcome: rollup.outcome,
    startedAt: rollup.startedAt,
    endedAt: rollup.endedAt,
  };
}

function pendingOf(host: WsHost, sessionId: string): SessionRecoveryPending[] {
  const { coordinator } = host;
  const pending: SessionRecoveryPending[] = [];
  for (const [toolUseId, p] of coordinator.pendingApprovals) {
    if (p.turn.sessionId === sessionId)
      pending.push({ kind: "approval", requestId: toolUseId, turnId: p.turnId });
  }
  for (const kind of ["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"] as const) {
    for (const p of coordinator.pendingAsks(kind).values()) {
      if (p.turn.sessionId === sessionId)
        pending.push({ kind, requestId: p.requestId, turnId: p.turnId });
    }
  }
  return pending;
}

/** A backend probe that answered with no history: not a failure. */
const NO_HISTORY = Symbol("no history");

/** How long one backend may take to say whether it holds a session, as `/api/sessions` allows. */
const RECOVERY_PROBE_MS = 3_000;

/**
 * Unfinished existence probes, per host, by backend and session. A backend
 * read has no cancellation, so a timed-out probe keeps running; a retry
 * reuses it instead of starting another, as `/api/sessions` does.
 */
const probes = new WeakMap<WsHost, Map<string, Promise<SessionHistoryMessage[]>>>();

function probe(
  host: WsHost,
  backend: AgentBackend,
  sessionId: string,
): Promise<SessionHistoryMessage[]> {
  let inFlight = probes.get(host);
  if (!inFlight) probes.set(host, (inFlight = new Map()));
  const key = `${backend.id}\u0000${sessionId}`;
  let read = inFlight.get(key);
  if (!read) {
    read = Promise.resolve().then(() => backend.getHistory(sessionId));
    inFlight.set(key, read);
    const clear = () => {
      if (inFlight!.get(key) === read) inFlight!.delete(key);
    };
    void read.then(clear, clear);
  }
  return read;
}

function boundedHistory<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Session lookup timed out")), RECOVERY_PROBE_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read one session's recovery envelope for `principal`. A storage failure
 * throws, so the route answers 5xx rather than a successful `unknown`.
 */
export async function readSessionRecovery(
  host: WsHost,
  sessionId: string,
  principal: Principal,
): Promise<RecoveryRead> {
  if (!host.isPrincipalValid(principal)) return { kind: "unauthorized" };
  const { catalog, coordinator } = host;
  // A retired chat has no recovery state to report (#3230).
  if (catalog.chatRetired?.({ sessionId })) return { kind: "not_found" };
  const known = () =>
    coordinator.bySession.has(sessionId) ||
    coordinator.startingBySession.has(sessionId) ||
    catalog.latestWork!(sessionId) !== null ||
    catalog.hasSession?.(sessionId) === true;
  if (!known()) {
    // A session the catalog never saw may still be one its backend holds
    // (imported history). It exists if the backend replays anything for it.
    const backends = await host.registry.getBackends();
    // The first backend that replays anything settles it; each probe is
    // bounded, so one stalled backend cannot hold the read open.
    let found = false;
    let failure: unknown;
    try {
      await Promise.any(
        backends.map((backend) =>
          boundedHistory(probe(host, backend, sessionId)).then((history) => {
            if (history.length === 0) throw NO_HISTORY;
          }),
        ),
      );
      found = true;
    } catch (err) {
      const errors = err instanceof AggregateError ? err.errors : [err];
      failure = errors.find((e) => e !== NO_HISTORY);
    }
    // Authorization is re-read after every asynchronous step.
    if (!host.isPrincipalValid(principal)) return { kind: "unauthorized" };
    if (catalog.chatRetired?.({ sessionId })) return { kind: "not_found" };
    if (!found && !known()) {
      // A backend that failed or timed out might hold it: that is a failed
      // read, not an absent session.
      if (failure !== undefined) throw failure;
      return { kind: "not_found" };
    }
  }
  // One synchronous snapshot: nothing below awaits, so the persisted latest,
  // the coordinator's live requests and its pending interactions describe
  // the same instant.
  const row = catalog.latestWork!(sessionId);
  const live = liveRequests(host, sessionId);
  const running = coordinator.bySession.get(sessionId);
  return {
    kind: "ok",
    recovery: {
      sessionId,
      backendId:
        row?.backendId ?? catalog.getStoredBackendId(sessionId) ?? running?.backend.id ?? null,
      revision: row?.revision ?? 0,
      latest: latestOf(host, sessionId, row, live),
      pending: pendingOf(host, sessionId),
    },
  };
}
