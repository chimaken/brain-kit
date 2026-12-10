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
 *   grant it started from as refused, in memory; a refused grant stays
 *   refused. When that grant is the one the file holds, the refusal is also
 *   handed to `persistRevocation` (#5124), which keeps it beside the token
 *   file so it outlives a restart; a load that reports a kept refusal
 *   (`revoked`) restricts the grant again without asking Google. A refusal
 *   that could not be kept is reported once and handed over again on each
 *   later load of that grant. Every call while the file holds a refused
 *   grant fails without contacting Google; a file holding another grant (a
 *   reconnect) is not affected. Any other failure records nothing, and the
 *   next call tries again.
 * - **Unknown is not revoked** (#5571). A load may report the grant
 *   `restricted`: the evidence of a refusal is there but cannot be read. That
 *   call fails as revoked without contacting Google, and nothing is recorded:
 *   only Google's own refusal, or a readable kept one, makes the grant
 *   refused (`revoked()`), which disconnect reads as already revoked.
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
 *
 * A grant is held as its digest (`googleGrantDigest`), never as the refresh
 * token: the cache, the refusals and the rotation reports are keyed by it.
 * `forget` (disconnect, #5124) drops everything that can hold a token. Every
 * access operation is bound to the forget epoch it started in, its first
 * load included (#5571): one that a forget overtakes, at any await, hands out
 * no token and starts no refresh. A refresh still in flight is aborted, and
 * stores nothing when it resolves.
 */
import type { GoogleTokenRecord } from "./envelope.js";
import {
  refreshGoogleAccessToken,
  type GoogleRefreshFailure,
  type GoogleTokenFetch,
} from "./refresh.js";
import { googleGrantDigest } from "./revocation.js";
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
  | { kind: "refresh_token_rotated" }
  /** A refusal of the file's grant could not be kept beside the token file. Once per grant; the next load tries again. */
  | { kind: "revocation_unsaved" };

export interface GoogleTokenSessionOptions {
  /**
   * The token file, opened on every call. Refuse when it does not name
   * expectedAccount, if supplied. `revoked`: a refusal of this record's grant
   * was kept beside the file (#5124), so the grant is refused without asking
   * Google. `restricted`: a kept refusal is there but cannot be read (#5571),
   * so this call is refused without asking Google, and nothing is recorded
   * against the grant.
   */
  load(
    expectedAccount?: string,
  ): Promise<
    | { ok: true; record: GoogleTokenRecord; revoked?: boolean; restricted?: boolean }
    | { ok: false; reason: string }
  >;
  /**
   * Keeps Google's refusal of the file's grant beside the token file, so it
   * outlives a restart (#5124). Synchronous; throws when it cannot.
   */
  persistRevocation?(record: GoogleTokenRecord): void;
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
   * Whether Google refused the grant, as a refresh this session saw or a
   * readable kept record says: for `record`'s grant when one is given,
   * otherwise for the grant the session last loaded. In memory only. A
   * record that cannot be read never makes it true.
   */
  revoked(record?: GoogleTokenRecord): boolean;
  /**
   * Drops every access token and every refresh token Google issued in place
   * of a stored one (disconnect, #5124). A refresh in flight is aborted and
   * stores nothing when it resolves, and an access operation that started
   * before this, its first load included, hands out no token. Refusals, and
   * refusals still to be kept beside the file, stay recorded as grant
   * digests, so a restricted grant stays restricted.
   */
  forget(): void;
}

type Outcome = { ok: true; token: string } | { ok: false; reason: string };
/** A refresh in flight: the file grant and connection it started from and the refresh token it sends, all fixed at its start, and its abort. */
type Flight = {
  readonly grant: string;
  readonly connection: string;
  readonly refreshToken: string;
  readonly controller: AbortController;
  promise: Promise<Outcome>;
};

/** A grant's identity: a digest of the client and the refresh token, which only connect changes. Never the token. */
const grantOf = (record: GoogleTokenRecord) => googleGrantDigest(record);
/**
 * A connection's identity: its grant (as its digest), its account and when it was connected; a reconnect is another even
 * with the same grant. Never the token, never logged.
 */
const connectionOf = (record: GoogleTokenRecord) =>
  JSON.stringify([
    grantOf(record),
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
  /** Refused file grants whose refusal could not be kept yet; the grant's next load keeps it. */
  const unsaved = new Set<string>();
  /** The grant the file held at the last load. */
  let loadedGrant: string | null = null;
  let inflight: Flight | null = null;
  /** Advanced by `forget`: a refresh that started before it stores nothing. */
  let epoch = 0;
  const tell = (event: GoogleTokenEvent) => {
    try {
      options.report?.(event);
    } catch {
      /* A failing report never changes the answer. */
    }
  };

  /** Keeps a refusal of the file's grant; a failure is reported once and retried on the grant's next load. */
  function keep(grant: string, record: GoogleTokenRecord): void {
    if (!options.persistRevocation) return;
    try {
      options.persistRevocation(record);
      unsaved.delete(grant);
    } catch {
      if (!unsaved.has(grant)) tell({ kind: "revocation_unsaved" });
      unsaved.add(grant);
    }
  }

  /**
   * The file as it is now and its grant; what belongs to other grants is
   * dropped. `started` is the forget epoch the access operation began in: a
   * load a forget overtook answers nothing.
   */
  async function current(
    signal: AbortSignal | undefined,
    started: number,
    expectedAccount?: string,
  ): Promise<{ record: GoogleTokenRecord; grant: string; restricted: boolean }> {
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    const loaded = await options.load(expectedAccount);
    if (!loaded.ok) throw new GoogleTokenError(loaded.reason);
    if (signal?.aborted) throw new GoogleTokenError("cancelled");
    // Forgotten while the file was read (disconnect): nothing from this load is kept or used.
    if (epoch !== started) throw new GoogleTokenError("token_changed");
    // Everything below derives from what was just loaded, with no further await.
    const grant = grantOf(loaded.record);
    const previous = loadedGrant;
    loadedGrant = grant;
    // A refusal kept beside the file outlives the process that saw it.
    if (loaded.revoked === true) refused.add(grant);
    if (unsaved.has(grant)) keep(grant, loaded.record);
    if (previous !== null && previous !== grant && refused.has(previous) && !refused.has(grant))
      tell({ kind: "revocation_cleared" });
    for (const key of [...cache.keys()]) if (key !== grant) cache.delete(key);
    for (const key of [...rotated.keys()]) if (key !== grant) rotated.delete(key);
    return { record: loaded.record, grant, restricted: loaded.restricted === true };
  }

  /** One refresh. `grant`, `connection`, `record` and the refresh token it sends are fixed here, before the first await; `signal` is its abort. */
  async function run(
    grant: string,
    connection: string,
    record: GoogleTokenRecord,
    refreshToken: string,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const started = epoch;
    const refreshed = await refreshGoogleAccessToken(
      { ...record, refreshToken },
      {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        signal,
      },
    );
    // Forgotten while it ran (disconnect): what it brought back is never kept, and no caller gets a token from it.
    if (epoch !== started) return { ok: false, reason: "token_changed" };
    if (!refreshed.ok) {
      if (refreshed.reason === "revoked") {
        refused.add(grant);
        cache.delete(grant);
        // Only the grant the file holds is kept: an obsolete grant's refusal must not replace the current record.
        if (grant === loadedGrant) {
          tell({ kind: "revoked" });
          keep(grant, record);
        }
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
    const controller = new AbortController();
    const promise = run(grant, connection, record, refreshToken, controller.signal)
      .catch((): Outcome => ({ ok: false, reason: "refresh_unavailable" }))
      .finally(() => {
        if (inflight === flight) inflight = null;
      });
    const flight: Flight = { grant, connection, refreshToken, controller, promise };
    inflight = flight;
    return promise;
  }

  /**
   * Refuses an access operation a forget overtook. Every caller-side await
   * resumes in a later microtask than the one that settled it, so a check
   * inside `current` or `run` does not cover what the caller does next: each
   * continuation checks again before it starts a refresh, reads the file or
   * answers (#5571).
   */
  function still(started: number): void {
    if (epoch !== started) throw new GoogleTokenError("token_changed");
  }

  return {
    async accessToken(signal, expectedAccount, issued) {
      // The forget epoch this operation runs in, fixed before its first await.
      const started = epoch;
      const { record, grant, restricted } = await current(signal, started, expectedAccount);
      still(started);
      if (refused.has(grant) || restricted) throw new GoogleTokenError("revoked");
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
      still(started);
      if (!outcome.ok) throw new GoogleTokenError(outcome.reason);
      // The refresh was awaited, so the file may have changed meanwhile: a
      // disconnect, an unsafe home, a reconnect (to the same grant too) or a
      // refusal decided after this call loaded overrides the token it is about to hand out.
      const latest = await current(signal, started, expectedAccount);
      still(started);
      if (latest.grant !== grant || connectionOf(latest.record) !== connection)
        throw new GoogleTokenError("token_changed");
      if (refused.has(grant) || latest.restricted) throw new GoogleTokenError("revoked");
      issued?.(latest.record);
      return outcome.token;
    },
    async onInvalidToken(signal, expectedAccount) {
      const started = epoch;
      const { record, grant, restricted } = await current(signal, started, expectedAccount);
      still(started);
      if (refused.has(grant) || restricted) return true;
      cache.delete(grant);
      const outcome = await until(refresh(record, grant, connectionOf(record)), signal);
      still(started);
      // No token leaves here, so nothing needs the file again: false sends the
      // transport back to `accessToken`, which reads it before returning one,
      // and true or a throw only fails this call.
      if (outcome.ok) return false;
      if (outcome.reason === "revoked") return true;
      throw new GoogleTokenError(outcome.reason);
    },
    revoked: (record) =>
      record ? refused.has(grantOf(record)) : loadedGrant !== null && refused.has(loadedGrant),
    forget() {
      epoch++;
      cache.clear();
      rotated.clear();
      reportedRotations.clear();
      // The refresh in flight ends now: its request is aborted, and what it resolves with is never kept.
      inflight?.controller.abort();
      inflight = null;
    },
  };
}
