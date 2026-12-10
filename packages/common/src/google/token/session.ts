/**
 * The access token, held in memory only (#4206; plan §8 and §10): what the
 * MCP transport (#4205, `McpConnection`) asks for before each request, and
 * the answer it gets when Google rejects a token.
 *
 * - **Tied to its grant.** A grant is the OAuth client and refresh token the
 *   token file holds. Every call reads the file first (`load`; the host's
 *   reader keeps that to an open and an fstat unless the file changed), and
 *   a cached token, a held rotation or a recorded revocation applies only
 *   while the file holds the grant it came from. A reconnect to another
 *   account takes effect on the next call, and a deleted file fails it.
 * - **Refreshed before it expires.** A token with less than five minutes
 *   left is refreshed; a token a refresh has just returned is used whatever
 *   its lifetime.
 * - **One refresh at a time** per grant. Concurrent callers share the
 *   refresh in flight. A caller's abort ends its own wait, never the shared
 *   refresh.
 * - **The session never writes the token file.** Only connect (#4208)
 *   writes it. Google returns no new refresh token on a refresh (#5122 SQ9),
 *   and a writer here would race every reconnect and disconnect. If Google
 *   ever does return one, it is held in memory only, against the file grant
 *   the refresh started from, sent by that grant's later refreshes, and
 *   reported once per grant: after a restart the stored token is sent again,
 *   and if Google invalidated it, the account must be connected again.
 * - **Revocation.** A refresh refused with `invalid_grant` records the file
 *   grant it started from as refused, in memory (#5124 persists it); a
 *   refused grant stays refused. Every call while the file holds a refused
 *   grant fails without contacting Google; a file holding another grant (a
 *   reconnect) is not affected. Any other failure records nothing, and the
 *   next call tries again.
 * - **A rejected token** (HTTP 401, `invalid_token`) is not revocation on
 *   its own (RFC 6750 §3.1): `onInvalidToken` discards the token and
 *   refreshes. It answers true only when that refresh is refused as
 *   revoked, false with a fresh token, and fails otherwise, so the
 *   transport fails the call and retries nothing.
 * - **A token belongs to its connection** (#5563): its grant, its account
 *   and when it was connected. A reconnect that keeps the client and the
 *   refresh token is still another connection: a token cached before it is
 *   refreshed again, and one whose refresh was pending is not handed out
 *   (`token_changed`). So `issued` names the connection the token was
 *   issued under, which is the one the file holds as it goes out.
 *
 * Every identity a refresh acts on (the grant its token is cached under,
 * the grant a refusal or a rotation is recorded against, the refresh token
 * it sends) is fixed when it starts, before its first await: a reconnect
 * while it is pending can never move its outcome onto another grant.
 */
import type { GoogleTokenRecord } from "./envelope.js";
import {
  refreshGoogleAccessToken,
  type GoogleRefreshFailure,
  type GoogleTokenFetch,
} from "./refresh.js";
import { GoogleTokenError } from "../credential-error.js";
export { GoogleTokenError } from "../credential-error.js";

/** Refresh when less than this is left. */
export const GOOGLE_REFRESH_MARGIN_MS = 300_000;

export type GoogleTokenEvent =
  | { kind: "refreshed" }
  | { kind: "refresh_failed"; reason: Exclude<GoogleRefreshFailure, "revoked"> }
  /** Google refused the refresh of the grant the file holds. A refusal of an obsolete grant is recorded, not announced. */
  | { kind: "revoked" }
  /** The token file moved from a refused grant to one that is not: the revocation no longer applies. */
  | { kind: "revocation_cleared" }
  /** Google returned a new refresh token for a grant, held in memory only. Once per grant; never carries the token. */
  | { kind: "refresh_token_rotated" };

export interface GoogleTokenSessionOptions {
  /** The token file, opened on every call. Refuse when it does not name expectedAccount, if supplied. */
  load(
    expectedAccount?: string,
  ): Promise<{ ok: true; record: GoogleTokenRecord } | { ok: false; reason: string }>;
  /** The token endpoint's transport. Default the global fetch. */
  fetch?: GoogleTokenFetch;
  now?: () => number;
  timeoutMs?: number;
  /** Told about each refresh's outcome. Never told a token. */
  report?: (event: GoogleTokenEvent) => void;
}

export interface GoogleTokenSession {
  /**
   * A bearer token for the next request, bound to expectedAccount when
   * supplied. Throws {@link GoogleTokenError} when there is none. `issued` is
   * told, synchronously immediately before the token is returned, the record
   * whose grant it belongs to (#5563).
   */
  accessToken(
    signal?: AbortSignal,
    expectedAccount?: string,
    issued?: (record: GoogleTokenRecord) => void,
  ): Promise<string>;
  /**
   * Google rejected a token: true when the refresh this forces is refused as
   * revoked, false with a fresh token. Throws otherwise. A false answer hands
   * out no token: the transport's retry asks `accessToken` again, which reads
   * the file before it returns one.
   */
  onInvalidToken(signal?: AbortSignal, expectedAccount?: string): Promise<boolean>;
  /**
   * Whether a refresh was refused as revoked: for `record`'s grant when one
   * is given, otherwise for the grant the session last loaded. In memory only.
   */
  revoked(record?: GoogleTokenRecord): boolean;
}

type Outcome = { ok: true; token: string } | { ok: false; reason: string };
/** A refresh in flight: the file grant and connection it started from and the refresh token it sends, all fixed at its start. */
type Flight = {
  readonly grant: string;
  readonly connection: string;
  readonly refreshToken: string;
  promise: Promise<Outcome>;
};

/** A grant's identity: the client and the refresh token, which only connect changes. Never logged. */
const grantOf = (record: GoogleTokenRecord) =>
  JSON.stringify([record.clientId, record.refreshToken]);
/** A connection's identity: its grant, its account and when it was connected; a reconnect is another even with the same grant. Never logged. */
const connectionOf = (record: GoogleTokenRecord) =>
  JSON.stringify([
    record.clientId,
    record.refreshToken,
    record.account.email,
    record.account.subject ?? null,
    record.connectedAt,
  ]);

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
  /** Access tokens, each under the file grant its refresh started from, with the connection it was issued under. */
  const cache = new Map<string, { token: string; expiresAt: number; connection: string }>();
  /** Refresh tokens Google issued in place of a file grant's, held in memory only. */
  const rotated = new Map<string, string>();
  /** File grants whose rotation was reported. */
  const reportedRotations = new Set<string>();
  /** Every file grant Google refused. A refused grant stays refused. */
  const refused = new Set<string>();
  /** The grant the file held at the last load. */
  let loadedGrant: string | null = null;
  let inflight: Flight | null = null;
  const tell = (event: GoogleTokenEvent) => {
    try {
      options.report?.(event);
    } catch {
      /* A failing report never changes the answer. */
    }
  };

  /** The file as it is now and its grant; what belongs to other grants is dropped. */
  async function current(
    signal: AbortSignal | undefined,
    expectedAccount?: string,
  ): Promise<{ record: GoogleTokenRecord; grant: string }> {
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const loaded = await options.load(expectedAccount);
    if (!loaded.ok) throw new GoogleTokenError(loaded.reason);
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    // Everything below derives from what was just loaded, with no further await.
    const grant = grantOf(loaded.record);
    const previous = loadedGrant;
    loadedGrant = grant;
    if (previous !== null && previous !== grant && refused.has(previous) && !refused.has(grant))
      tell({ kind: "revocation_cleared" });
    for (const key of [...cache.keys()]) if (key !== grant) cache.delete(key);
    for (const key of [...rotated.keys()]) if (key !== grant) rotated.delete(key);
    return { record: loaded.record, grant };
  }

  /** One refresh. `grant`, `connection`, `record` and the refresh token it sends are fixed here, before the first await. */
  async function run(
    grant: string,
    connection: string,
    record: GoogleTokenRecord,
    refreshToken: string,
  ): Promise<Outcome> {
    const refreshed = await refreshGoogleAccessToken(
      { ...record, refreshToken },
      {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    if (!refreshed.ok) {
      if (refreshed.reason === "revoked") {
        refused.add(grant);
        cache.delete(grant);
        if (grant === loadedGrant) tell({ kind: "revoked" });
      } else {
        tell({ kind: "refresh_failed", reason: refreshed.reason });
      }
      return { ok: false, reason: refreshed.reason };
    }
    if (refreshed.refreshToken !== null && refreshed.refreshToken !== refreshToken) {
      rotated.set(grant, refreshed.refreshToken);
      if (!reportedRotations.has(grant)) {
        reportedRotations.add(grant);
        tell({ kind: "refresh_token_rotated" });
      }
    }
    cache.set(grant, {
      token: refreshed.accessToken,
      expiresAt: now() + refreshed.expiresInMs,
      connection,
    });
    tell({ kind: "refreshed" });
    return { ok: true, token: refreshed.accessToken };
  }

  /** The refresh in flight for this connection, or a new one. */
  function refresh(record: GoogleTokenRecord, grant: string, connection: string): Promise<Outcome> {
    if (inflight?.grant === grant && inflight.connection === connection) return inflight.promise;
    const refreshToken = rotated.get(grant) ?? record.refreshToken;
    const promise = run(grant, connection, record, refreshToken)
      .catch((): Outcome => ({ ok: false, reason: "refresh_unavailable" }))
      .finally(() => {
        if (inflight === flight) inflight = null;
      });
    const flight: Flight = { grant, connection, refreshToken, promise };
    inflight = flight;
    return promise;
  }

  return {
    async accessToken(signal, expectedAccount, issued) {
      const { record, grant } = await current(signal, expectedAccount);
      if (refused.has(grant)) throw new GoogleTokenError("revoked");
      const connection = connectionOf(record);
      const hit = cache.get(grant);
      // Nothing is awaited between the load above and this return: a cached
      // token goes out only while the file holds the connection it was issued under.
      if (
        hit &&
        hit.connection === connection &&
        hit.expiresAt - now() > GOOGLE_REFRESH_MARGIN_MS
      ) {
        issued?.(record);
        return hit.token;
      }
      const outcome = await until(refresh(record, grant, connection), signal);
      if (!outcome.ok) throw new GoogleTokenError(outcome.reason);
      // The refresh was awaited, so the file may have changed meanwhile: a
      // disconnect, an unsafe home, a reconnect (to the same grant too) or a
      // refusal decided after this call loaded overrides the token it is about to hand out.
      const latest = await current(signal, expectedAccount);
      if (latest.grant !== grant || connectionOf(latest.record) !== connection)
        throw new GoogleTokenError("token_changed");
      if (refused.has(grant)) throw new GoogleTokenError("revoked");
      issued?.(latest.record);
      return outcome.token;
    },
    async onInvalidToken(signal, expectedAccount) {
      const { record, grant } = await current(signal, expectedAccount);
      if (refused.has(grant)) return true;
      cache.delete(grant);
      const outcome = await until(refresh(record, grant, connectionOf(record)), signal);
      // No token leaves here, so nothing needs the file again: false sends the
      // transport back to `accessToken`, which reads it before returning one,
      // and true or a throw only fails this call.
      if (outcome.ok) return false;
      if (outcome.reason === "revoked") return true;
      throw new GoogleTokenError(outcome.reason);
    },
    revoked: (record) =>
      record ? refused.has(grantOf(record)) : loadedGrant !== null && refused.has(loadedGrant),
  };
}
