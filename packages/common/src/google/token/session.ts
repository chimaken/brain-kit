/**
 * The access token, held in memory only (#4206; plan §8 and §10): what the
 * MCP transport (#4205, `McpConnection`) asks for before each request, and
 * the answer it gets when Google rejects a token.
 *
 * - **Tied to its grant.** A grant is the OAuth client and refresh token the
 *   token file holds. Every call reads the file first (`load`; the host's
 *   reader keeps that to an open and an fstat unless the file changed), and
 *   a cached token or a recorded revocation applies only while the file
 *   holds the grant it came from. A reconnect to another account takes
 *   effect on the next call, and a deleted file fails it.
 * - **Refreshed before it expires.** A token with less than five minutes
 *   left is refreshed; a token a refresh has just returned is used whatever
 *   its lifetime.
 * - **One refresh at a time** per grant. Concurrent callers share the
 *   refresh in flight. A caller's abort ends its own wait, never the shared
 *   refresh.
 * - **The stored refresh token is kept.** A refresh never changes the record.
 *   If Google ever returns a new refresh token, it is written back (`save`)
 *   only while the file still holds the grant that refresh used: the file is
 *   read again just before the write, so a reconnect or a disconnect that
 *   happened while the refresh was pending is never overwritten or undone.
 *   A write that succeeds makes the token belong to the new grant. A write
 *   that fails keeps the new refresh token in memory against the grant it
 *   replaced: while the file still holds that grant, every refresh sends the
 *   new token and first tries the write again; a file holding any other grant
 *   drops it. Residual window: another process (the standalone CLI, a hand
 *   edit) can still replace the file between that read and the rename; the
 *   check narrows the window to that, within this process it closes it.
 * - **Revocation.** A refresh refused with `invalid_grant` records the grant
 *   it used as refused, in memory (#5124 persists it); a refused refresh
 *   token stays refused, and a late refusal of an obsolete grant never
 *   replaces another's. Every call while the file holds a refused grant
 *   fails without contacting Google; a file holding another grant (a
 *   reconnect) is not affected. Any other failure records nothing, and the
 *   next call tries again.
 * - **A rejected token** (HTTP 401, `invalid_token`) is not revocation on
 *   its own (RFC 6750 §3.1): `onInvalidToken` discards the token and
 *   refreshes. It answers true only when that refresh is refused as
 *   revoked, false with a fresh token, and fails otherwise, so the
 *   transport fails the call and retries nothing.
 */
import type { GoogleTokenRecord } from "./envelope.js";
import { refreshGoogleAccessToken, type GoogleRefreshFailure, type GoogleTokenFetch } from "./refresh.js";

/** Refresh when less than this is left. */
export const GOOGLE_REFRESH_MARGIN_MS = 300_000;

/** Why the session has no token to give. Its message never carries the reason's material, only the reason. */
export class GoogleTokenError extends Error {
  constructor(readonly reason: string) {
    super(`The Google credential is unavailable (${reason}).`);
    this.name = "GoogleTokenError";
  }
}

export type GoogleTokenEvent =
  | { kind: "refreshed" }
  | { kind: "refresh_failed"; reason: Exclude<GoogleRefreshFailure, "revoked"> }
  /** Google refused the refresh of the grant the file holds. A refusal of an obsolete grant is recorded, not announced. */
  | { kind: "revoked" }
  /** The token file moved from a refused grant to one that is not: the revocation no longer applies. */
  | { kind: "revocation_cleared" }
  /** Google returned a new refresh token: written to the file, kept in memory because the write failed, or neither because the file holds another grant. */
  | { kind: "refresh_token_replaced"; saved: boolean };

export interface GoogleTokenSessionOptions {
  /** The record as it is now: the token file, opened. Read on every call, and again just before a write-back. */
  load(): Promise<{ ok: true; record: GoogleTokenRecord } | { ok: false; reason: string }>;
  /** Writes a record whose refresh token Google replaced. */
  save(record: GoogleTokenRecord): Promise<void>;
  /** The token endpoint's transport. Default the global fetch. */
  fetch?: GoogleTokenFetch;
  now?: () => number;
  timeoutMs?: number;
  /** Told about each refresh's outcome. Never told a token. */
  report?: (event: GoogleTokenEvent) => void;
}

export interface GoogleTokenSession {
  /** A bearer token for the next request. Throws {@link GoogleTokenError} when there is none. */
  accessToken(signal?: AbortSignal): Promise<string>;
  /** Google rejected a token: true when the refresh this forces is refused as revoked, false with a fresh token. Throws otherwise. */
  onInvalidToken(signal?: AbortSignal): Promise<boolean>;
  /**
   * Whether a refresh was refused as revoked: for `record`'s grant when one
   * is given, otherwise for the grant the session last loaded. In memory only.
   */
  revoked(record?: GoogleTokenRecord): boolean;
}

type Outcome = { ok: true; token: string } | { ok: false; reason: string };
/**
 * A refresh in flight: the grant the file held when it started (its token
 * belongs to it until a write-back moves the file to the new grant), the
 * record it sends, and its outcome.
 */
type Flight = { grant: string; record: GoogleTokenRecord; promise: Promise<Outcome> };

/** A grant's identity: the client and the refresh token, which only connect changes. Never logged. */
const grantOf = (record: GoogleTokenRecord) => JSON.stringify([record.clientId, record.refreshToken]);

function until<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new GoogleTokenError("cancelled"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createGoogleTokenSession(options: GoogleTokenSessionOptions): GoogleTokenSession {
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number; grant: string } | null = null;
  let inflight: Flight | null = null;
  /** Every grant Google refused. A refused refresh token stays refused. */
  const refused = new Set<string>();
  /** The grant the file held at the last load. */
  let loadedGrant: string | null = null;
  /** A rotated record whose write-back failed, and the grant it replaced. */
  let unwritten: { from: string; record: GoogleTokenRecord } | null = null;
  const tell = (event: GoogleTokenEvent) => { try { options.report?.(event); } catch { /* A failing report never changes the answer. */ } };

  /** The file as it is now, its grant, the record a refresh sends for it, and what that grant leaves of the cache and of the rest. */
  async function current(signal: AbortSignal | undefined): Promise<{ record: GoogleTokenRecord; grant: string }> {
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const loaded = await options.load();
    if (!loaded.ok) throw new GoogleTokenError(loaded.reason);
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const grant = grantOf(loaded.record);
    const previous = loadedGrant;
    loadedGrant = grant;
    if (previous !== null && previous !== grant && refused.has(previous) && !refused.has(grant)) tell({ kind: "revocation_cleared" });
    if (cached && cached.grant !== grant) cached = null;
    if (unwritten && unwritten.from !== grant) unwritten = null;
    return { record: unwritten ? unwritten.record : loaded.record, grant };
  }

  /**
   * Writes `record` only while the file still holds `grant`. "skipped" when
   * the file holds another grant or none: a reconnect or a disconnect stands.
   */
  async function writeIfStill(grant: string, record: GoogleTokenRecord): Promise<"written" | "skipped" | "failed"> {
    let latest: Awaited<ReturnType<GoogleTokenSessionOptions["load"]>>;
    try { latest = await options.load(); } catch { return "failed"; }
    if (!latest.ok) return latest.reason === "token_missing" ? "skipped" : "failed";
    if (grantOf(latest.record) !== grant) return "skipped";
    try { await options.save(record); return "written"; } catch { return "failed"; }
  }

  async function run(flight: Flight): Promise<Outcome> {
    // A rotated token the file does not hold yet: try the write again first.
    if (unwritten && unwritten.from === flight.grant && grantOf(unwritten.record) === grantOf(flight.record)) {
      const written = await writeIfStill(flight.grant, unwritten.record);
      if (written === "written") flight.grant = grantOf(unwritten.record);
      if (written !== "failed") unwritten = null;
    }
    const sent = flight.record;
    const refreshed = await refreshGoogleAccessToken(sent, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    if (!refreshed.ok) {
      if (refreshed.reason === "revoked") {
        refused.add(flight.grant);
        refused.add(grantOf(sent));
        if (cached?.grant === flight.grant) cached = null;
        if (flight.grant === loadedGrant) tell({ kind: "revoked" });
      } else {
        tell({ kind: "refresh_failed", reason: refreshed.reason });
      }
      return { ok: false, reason: refreshed.reason };
    }
    if (refreshed.refreshToken !== null && refreshed.refreshToken !== sent.refreshToken) {
      const from = flight.grant, next = { ...sent, refreshToken: refreshed.refreshToken };
      const written = await writeIfStill(from, next);
      // Written back: the file now holds the new grant, and this token is its.
      if (written === "written") { flight.grant = grantOf(next); if (unwritten?.from === from) unwritten = null; }
      // Not written: kept against the grant it replaced, and written by a later refresh.
      if (written === "failed") unwritten = { from, record: next };
      tell({ kind: "refresh_token_replaced", saved: written === "written" });
    }
    cached = { token: refreshed.accessToken, expiresAt: now() + refreshed.expiresInMs, grant: flight.grant };
    tell({ kind: "refreshed" });
    return { ok: true, token: refreshed.accessToken };
  }

  /** The refresh in flight for this grant, or a new one. */
  function refresh(record: GoogleTokenRecord, grant: string): Promise<Outcome> {
    if (inflight?.grant === grant) return inflight.promise;
    const flight: Flight = { grant, record, promise: Promise.resolve({ ok: false, reason: "refresh_unavailable" }) };
    flight.promise = run(flight)
      .catch((): Outcome => ({ ok: false, reason: "refresh_unavailable" }))
      .finally(() => { if (inflight === flight) inflight = null; });
    inflight = flight;
    return flight.promise;
  }

  const isRefused = (grant: string, record: GoogleTokenRecord) => refused.has(grant) || refused.has(grantOf(record));

  return {
    async accessToken(signal) {
      const { record, grant } = await current(signal);
      if (isRefused(grant, record)) throw new GoogleTokenError("revoked");
      if (cached && cached.expiresAt - now() > GOOGLE_REFRESH_MARGIN_MS) return cached.token;
      const outcome = await until(refresh(record, grant), signal);
      if (!outcome.ok) throw new GoogleTokenError(outcome.reason);
      return outcome.token;
    },
    async onInvalidToken(signal) {
      const { record, grant } = await current(signal);
      if (isRefused(grant, record)) return true;
      cached = null;
      const outcome = await until(refresh(record, grant), signal);
      if (outcome.ok) return false;
      if (outcome.reason === "revoked") return true;
      throw new GoogleTokenError(outcome.reason);
    },
    revoked: record => record ? refused.has(grantOf(record)) : loadedGrant !== null && refused.has(loadedGrant),
  };
}
