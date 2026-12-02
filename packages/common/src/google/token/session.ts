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
 *   If Google ever returns a new refresh token, it is written back (`save`),
 *   atomically, and the token it came with belongs to the new grant.
 * - **Revocation.** A refresh refused with `invalid_grant` records that grant
 *   as revoked, in memory (#5124 persists it): every later call with that
 *   grant fails without contacting Google. A file holding another grant (a
 *   reconnect) clears it. Any other failure records nothing, and the next
 *   call tries again.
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
  | { kind: "revoked" }
  /** The token file holds another grant than the one Google refused: the revocation no longer applies. */
  | { kind: "revocation_cleared" }
  | { kind: "refresh_token_replaced"; saved: boolean };

export interface GoogleTokenSessionOptions {
  /** The record as it is now: the token file, opened. Read on every call. */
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
   * is given, otherwise for any grant. In memory only.
   */
  revoked(record?: GoogleTokenRecord): boolean;
}

type Outcome = { ok: true; token: string } | { ok: false; reason: string };
/** A refresh in flight, and the grant its token will belong to. */
type Flight = { grant: string; promise: Promise<Outcome> };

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
  let revokedGrant: string | null = null;
  const tell = (event: GoogleTokenEvent) => { try { options.report?.(event); } catch { /* A failing report never changes the answer. */ } };

  /** The file as it is now, its grant, and what that grant leaves of the cache and of a recorded revocation. */
  async function current(signal: AbortSignal | undefined): Promise<{ record: GoogleTokenRecord; grant: string }> {
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const loaded = await options.load();
    if (!loaded.ok) throw new GoogleTokenError(loaded.reason);
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const grant = grantOf(loaded.record);
    if (revokedGrant !== null && revokedGrant !== grant) {
      revokedGrant = null;
      tell({ kind: "revocation_cleared" });
    }
    if (cached && cached.grant !== grant) cached = null;
    return { record: loaded.record, grant };
  }

  async function run(record: GoogleTokenRecord, flight: Flight): Promise<Outcome> {
    const refreshed = await refreshGoogleAccessToken(record, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    if (!refreshed.ok) {
      if (refreshed.reason === "revoked") {
        revokedGrant = flight.grant;
        if (cached?.grant === flight.grant) cached = null;
        tell({ kind: "revoked" });
      } else {
        tell({ kind: "refresh_failed", reason: refreshed.reason });
      }
      return { ok: false, reason: refreshed.reason };
    }
    if (refreshed.refreshToken !== null && refreshed.refreshToken !== record.refreshToken) {
      const next = { ...record, refreshToken: refreshed.refreshToken };
      let saved = true;
      try { await options.save(next); } catch { saved = false; }
      // Written back: the file now holds the new grant, and this token is its.
      if (saved) flight.grant = grantOf(next);
      tell({ kind: "refresh_token_replaced", saved });
    }
    cached = { token: refreshed.accessToken, expiresAt: now() + refreshed.expiresInMs, grant: flight.grant };
    tell({ kind: "refreshed" });
    return { ok: true, token: refreshed.accessToken };
  }

  /** The refresh in flight for this grant, or a new one. */
  function refresh(record: GoogleTokenRecord, grant: string): Promise<Outcome> {
    if (inflight?.grant === grant) return inflight.promise;
    const flight: Flight = { grant, promise: Promise.resolve({ ok: false, reason: "refresh_unavailable" }) };
    flight.promise = run(record, flight)
      .catch((): Outcome => ({ ok: false, reason: "refresh_unavailable" }))
      .finally(() => { if (inflight === flight) inflight = null; });
    inflight = flight;
    return flight.promise;
  }

  return {
    async accessToken(signal) {
      const { record, grant } = await current(signal);
      if (revokedGrant === grant) throw new GoogleTokenError("revoked");
      if (cached && cached.expiresAt - now() > GOOGLE_REFRESH_MARGIN_MS) return cached.token;
      const outcome = await until(refresh(record, grant), signal);
      if (!outcome.ok) throw new GoogleTokenError(outcome.reason);
      return outcome.token;
    },
    async onInvalidToken(signal) {
      const { record, grant } = await current(signal);
      if (revokedGrant === grant) return true;
      cached = null;
      const outcome = await until(refresh(record, grant), signal);
      if (outcome.ok) return false;
      if (outcome.reason === "revoked") return true;
      throw new GoogleTokenError(outcome.reason);
    },
    revoked: record => record ? revokedGrant !== null && revokedGrant === grantOf(record) : revokedGrant !== null,
  };
}
