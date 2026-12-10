/**
 * The host's Google credential (#4206; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §8 and §10, "Hosted: an enforced boundary"): the bearer token the MCP
 * transport (#4205, `McpConnection`) asks for before each request, from the
 * encrypted token file in a home that passed its checks (`./home.ts`), and
 * the availability probe later surfaces read (the host tools, #4207;
 * status, #4209).
 *
 * The home and the token file are checked at first use and again on every
 * later use, a cached token's included, never at boot. A home that fails a
 * check, a missing or short key, or a token file that is gone or does not
 * open makes Google reads answer `unavailable` with the reason, and nothing else
 * on the host changes: the server boots and serves chats as before. Each
 * call looks at the home and the file as they are now, so a repair, a
 * reconnect or a disconnect is seen on the next call.
 *
 * The key (`BRAIN_UI_GOOGLE_TOKEN_KEY`) is read once at boot and stays in
 * closures. The host never writes the token file; connect (#4208) writes
 * it, and only the owner's disconnect (#5124, `disconnect`) removes it.
 * Google returns no new refresh token on a refresh (#5122 SQ9), and a
 * host that wrote the file back would race every reconnect and disconnect,
 * so a new refresh token Google might still return is held in memory only
 * and logged once. The access token lives in memory only, refreshed before
 * it expires, one refresh at a time, and used only while the token file
 * holds the grant it was refreshed for (`createGoogleTokenSession`). A refresh
 * Google refuses as revoked restricts that grant: it is recorded in memory and
 * kept beside the token file (`writeGoogleRevocation`, #5124), the one file
 * the host writes in the home, so the restriction outlives a restart and
 * `brain google status` reports it too. Every later call with that grant
 * fails without contacting Google, and the probe reports the cause, until
 * the file holds another grant (a reconnect) or the owner disconnects. A
 * kept record that cannot be read restricts too, but proves nothing about
 * the grant at Google: it is never counted as Google's refusal (#5571). A
 * 401 alone never restricts the account.
 *
 * The owner's disconnect is kept in the home before anything is revoked
 * (`writeGoogleDisconnectIntent`, #5571): while that record is there, readable
 * or not, every call answers `unavailable` / `disconnected` and the token file
 * is not used, after a restart too, until a completed connect removes it.
 * A connect that started replacing the token and has not published its
 * connection marker (`googleConnectIncomplete`, #5594) closes Google the same
 * way, `unavailable` / `connect_incomplete`, whichever grant the file holds
 * and whatever records the home keeps, until a connect completes.
 *
 * The mask is fixed at boot: the configured home with its symbolic links
 * resolved, laid over every worker view as an exact mask (like the native
 * manager's private paths), but only where a mask is safe for every launcher
 * to lay (`googleWorkerMasks`): an existing directory neither inside nor
 * holding the brain, holding no other area, inside no worker mount but the
 * server's HOME, and below no worker-private root. A home strictly inside
 * the server's HOME, the database directory or another temp area is still
 * masked while its check refuses it. With a separate worker identity, a home
 * behind a directory that identity cannot search gets no mask: no worker can
 * reach it. Boot holds the home open, so a home that later resolves
 * somewhere else is `home_moved`, and one created or replaced after boot
 * `home_created_after_boot`, until the server restarts, because no worker
 * view covers it. A home that overlaps an area is refused for that overlap
 * whether or not boot masked it.
 *
 * Nothing here reports or logs the refresh token, the access token, the
 * client secret or the key. `status()` never rejects: an exception anywhere
 * in the probe answers `probe_failed`.
 */
import { googleAccountsMatch } from "@schlessera/brain-common/internal/google-operations";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  googleConnectIncomplete,
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_TOKEN_FILE,
  googleHomePurgeNames,
  googleTokenKeyProblem,
  purgeGoogleHome,
  readGoogleDisconnectIntent,
  readGoogleGeneration,
  readGoogleRevocation,
  readGoogleTokenFile,
  revokeGoogleGrant,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
  type GoogleTokenEvent,
  type GoogleTokenFetch,
  type GoogleTokenReader,
  type GoogleTokenReadFailure,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import type { GoogleHostEnv } from "../config/env.js";
import {
  checkGoogleHome,
  googleHomeAreas,
  GOOGLE_HOME_REASONS,
  type GoogleHomeLayout,
  type GoogleHomeReason,
  type GoogleWorkerMasks,
} from "./home.js";

/** Why Google is unavailable on this host. */
export const GOOGLE_UNAVAILABLE_REASONS = [
  ...GOOGLE_HOME_REASONS,
  "token_key_unset",
  "token_key_short",
  "token_missing",
  "token_unreadable",
  "token_malformed",
  "token_unsupported",
  "token_key_mismatch",
  "token_changed",
  "account_mismatch",
  "revoked",
  "disconnected",
  "connect_incomplete",
  "probe_failed",
] as const;
export type GoogleUnavailableReason = (typeof GOOGLE_UNAVAILABLE_REASONS)[number];

/**
 * What later surfaces read: the home and its check, whether the token file
 * is there and opens, the connected account's identity and granted scopes
 * as the file records them, and whether a refresh was refused as revoked.
 * A part the probe did not reach is null.
 */
export interface GoogleAvailabilityStatus {
  state: "available" | "unavailable";
  /** Why it is unavailable; null when available. */
  reason: GoogleUnavailableReason | null;
  /** What to do about it, naming the setting, never a secret. Null when available. */
  detail: string | null;
  /** The configured home, and its check: "ok", the reason it was refused, or null when nothing is configured. */
  home: { path: string | null; check: "ok" | GoogleHomeReason | null };
  /** Whether the token file is there and opens with the key; null when the home or the key stopped the probe first. */
  token: { present: boolean; opens: boolean } | null;
  account: { email: string; subject: string | null } | null;
  scopes: readonly string[] | null;
  /**
   * Whether those scopes hold Gmail's write scope (`brain google connect
   * --write`, #5518): a write on a connection without it refuses
   * `write_scope_missing` (`resolveAccount`). Null when `scopes` is.
   */
  writeScope: boolean | null;
  /** When the account was connected, as the token file records it. */
  connectedAt: string | null;
  /**
   * A refresh Google refused as revoked access, for the grant the token file
   * holds; when the probe did not reach the file, for the grant last loaded.
   */
  revoked: boolean;
  /**
   * Why the account is restricted after a definite revocation (#5124), or
   * null: `refresh_refused` when Google refused the grant's refresh,
   * `record_unreadable` when a kept record is there but cannot be read.
   * `at` is when the refusal was kept; `kept` whether it outlives a restart.
   * Always present in what `createGoogleCredential` answers; optional for
   * the test doubles that predate it, where absent reads as null.
   */
  revocation?: GoogleRevocationStatus | null;
  /**
   * The owner's disconnect kept in the home (#5571), or null. While it is
   * there the state is `unavailable` and the reason `disconnected`, whatever
   * the token file holds. `phase` is `started` (it did not reach its end) or
   * `ended`, and `cause` the step that did not finish (`revocation_failed`,
   * `token_not_removed`), or `record_unreadable` when the record is there but
   * cannot be read (then `phase` and `at` are null). Only a completed connect
   * clears it. Always present in what `createGoogleCredential` answers;
   * optional for the test doubles that predate it.
   */
  disconnect?: {
    phase: "started" | "ended" | null;
    cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
    at: string | null;
  } | null;
}

/** The restriction a definite revocation left on the grant the token file holds. */
export interface GoogleRevocationStatus {
  cause: "refresh_refused" | "record_unreadable";
  at: string | null;
  kept: boolean;
}

/** What the owner's disconnect did to the Google home and the grant at Google (#5124). */
export interface GoogleHomeDisconnect {
  /**
   * The grant at Google: `revoked` now, `already_invalid` (Google no longer
   * accepted the token), `already_revoked` (Google refused this grant's
   * refresh, as a readable record or this process saw it, so nothing was
   * sent), `no_token` (no token file), or `failed`, with the reason; the
   * owner then removes the access by hand. A kept record that cannot be read
   * proves nothing about the grant, so it is revoked as any other is.
   */
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
  };
  /** The token file: `removed`, `absent` already, or `failed`. */
  token: "removed" | "absent" | "failed";
  /** The names removed from the home, and those that could not be, with an error code only. */
  removed: string[];
  failed: { name: string; code: string }[];
  /** The account the removed token file named, when it opened. */
  account: string | null;
  /**
   * Whether the disconnect is kept in the home (#5571): `kept`, so Google
   * stays closed after a restart until a connect completes; `failed` when it
   * could not be written, and then only this process's fence and the token
   * file's removal keep Google closed.
   */
  intent: "kept" | "failed";
}

/** One line for the server log, and what it is about. */
export interface GoogleCredentialReport {
  severity: "INFO" | "WARN";
  state: GoogleAvailabilityStatus["state"];
  reason: string | null;
}

export interface GoogleCredentialOptions {
  env: GoogleHostEnv;
  layout: GoogleHomeLayout;
  /**
   * The masks boot laid in every worker view, the home held open
   * (`googleWorkerMasks(home, layout, { hold: true })`). The caller closes
   * them when it is done with the credential.
   */
  masks: GoogleWorkerMasks;
  /** The OAuth token endpoint's transport: a test's fake. Never configuration: production always calls Google's endpoint. */
  fetch?: GoogleTokenFetch;
  hostUid?: number;
  now?: () => number;
  /** The bound on one refresh. Default 15 s. */
  refreshTimeoutMs?: number;
  /** @internal Test-only: the token file reader, so a test can see disconnect drop its decrypted record. Production creates its own. */
  tokenReader?: GoogleTokenReader;
  /** Told once each time the availability or a refresh outcome changes. Never told a secret. */
  report?: (message: string, report: GoogleCredentialReport) => void;
}

export interface GoogleCredential {
  /** The exact worker masks boot laid: the home as resolved at boot and the standalone default home under the server's HOME, each where safe. */
  readonly maskPaths: readonly string[];
  /**
   * `McpConnection.accessToken`: a bearer token for the next request, after
   * the home is checked and the token file read again, so it belongs to the
   * grant the file holds now. Throws (`GoogleTokenError`, with its reason)
   * when Google is unavailable; the transport then sends nothing. The host
   * supplies its policy account, checked against this load's exact record.
   * `issued` is told the identity of the connection the token belongs to, as
   * `status()` reports it, synchronously immediately before it is returned
   * (#5563).
   */
  accessToken(
    signal: AbortSignal,
    expectedAccount?: string,
    issued?: (
      identity: Pick<GoogleAvailabilityStatus, "connectedAt"> & {
        account: NonNullable<GoogleAvailabilityStatus["account"]>;
      },
    ) => void,
  ): Promise<string>;
  /**
   * `McpConnection.onInvalidToken`: Google rejected a token. Forces a
   * refresh of the grant the file holds now, and answers true only when
   * Google refuses it as revoked, false
   * with a fresh token. Throws otherwise, so the call fails and nothing is
   * retried. A false answer hands out no token: the transport's retry asks
   * `accessToken` again, which reads the token file before it returns one.
   */
  onInvalidToken(signal: AbortSignal, expectedAccount?: string): Promise<boolean>;
  /** The probe: configuration, home, token file and revocation. Reaches no network. Never rejects. */
  status(expectedAccount?: string): Promise<GoogleAvailabilityStatus>;
  /**
   * The identity a Gmail write runs as: fresh from the token file, never an
   * alias and never a network request. A connection without the Gmail write
   * scope refuses `unavailable/write_scope_missing` (#5518), so the write
   * engine stops before any pre-read, card or Google request.
   */
  resolveAccount(expectedAccount: string): Promise<
    | { ok: true; value: string }
    | {
        ok: false;
        error: import("@schlessera/brain-common/internal/google-operations").GoogleError;
      }
  >;
  /**
   * The owner's disconnect (#5124): revokes the grant the token file holds at
   * Google, unless Google already refused it, then removes the token file and
   * everything else connect left in the home whenever the home passes its
   * placement check, even when the revocation failed or the key is missing.
   * Forgets every access token, refresh token and decrypted record it holds.
   * Keeps the disconnect in the home first (#5571), and says how it ended
   * there last. Never rejects.
   */
  disconnect(): Promise<GoogleHomeDisconnect>;
  /**
   * Keeps the owner's disconnect in the home now (#5571), before anything is
   * revoked: from here on every call refuses `disconnected`, after a restart
   * too, until a connect completes. Synchronous; `failed` when the home fails
   * its placement check or the record cannot be written. Never throws.
   */
  keepDisconnect(): "kept" | "failed";
}

const DETAILS: Readonly<
  Record<Exclude<GoogleUnavailableReason, GoogleHomeReason | "probe_failed">, string>
> = {
  token_key_unset:
    "BRAIN_UI_GOOGLE_TOKEN_KEY is not set. Generate one with `openssl rand -base64 32`, set it, restart the server, and connect the account.",
  token_key_short:
    "BRAIN_UI_GOOGLE_TOKEN_KEY is shorter than 32 characters. Generate one with `openssl rand -base64 32`, set it, restart the server, and connect the account again.",
  token_missing:
    "BRAIN_UI_GOOGLE_HOME holds no token file. Connect an account into it from the host's shell.",
  token_unreadable:
    "The token file in BRAIN_UI_GOOGLE_HOME cannot be read by the user the server runs as.",
  token_malformed:
    "The token file in BRAIN_UI_GOOGLE_HOME is not a sealed token record. Connect the account again.",
  token_unsupported:
    "The token file in BRAIN_UI_GOOGLE_HOME was written in a format this host does not read. Connect the account again with this release.",
  token_key_mismatch:
    "The token file in BRAIN_UI_GOOGLE_HOME does not open with BRAIN_UI_GOOGLE_TOKEN_KEY: the key differs from the one it was written with, or the file was changed. " +
    "Restore the key, or connect the account again.",
  account_mismatch:
    "The connected Google account differs from the policy account. Connect the policy account again.",
  token_changed:
    "The token file changed while a token was being fetched; the next call uses the account it holds now.",
  revoked:
    "Google refused to refresh the connected account's access: it was revoked, or the grant ended. No Google call runs with this grant, and its data stays until the owner disconnects. " +
    "Disconnect to purge it, or connect the account again from the host's shell, and calls resume with the new grant.",
  disconnected:
    "The owner disconnected Google on this host. No Google call runs, whatever the home still holds, until the account is connected again from the host's shell.",
  connect_incomplete:
    "A connect into BRAIN_UI_GOOGLE_HOME started replacing the token and has not completed. No Google call runs until a connect completes: " +
    "connect the account again from the host's shell.",
};
const PROBE_FAILED =
  "The Google availability check failed unexpectedly; the next call checks again.";
const WRITE_SCOPE_MISSING =
  "This Google account was connected without Gmail write access; nothing was changed. " +
  "Run brain google connect --write from the host's shell to grant it.";

type Gate =
  | { ok: true; home: string; key: string }
  | {
      ok: false;
      reason: GoogleUnavailableReason;
      detail: string;
      check: "ok" | GoogleHomeReason | null;
    };

export function createGoogleCredential(options: GoogleCredentialOptions): GoogleCredential {
  const { env, layout, masks } = options;
  const key = env.tokenKey();
  const reader = options.tokenReader ?? createGoogleTokenReader();
  const now = options.now ?? Date.now;
  let reported: string | undefined;
  let refreshNoted: string | undefined;

  function tell(message: string, report: GoogleCredentialReport) {
    try {
      options.report?.(message, report);
    } catch {
      /* A failing log never changes the answer. */
    }
  }

  /** Configuration and the home's placement, as they are now: synchronous, and on every use. Needs no key. */
  function place(): { ok: true; home: string } | Extract<Gate, { ok: false }> {
    if (!env.home)
      return {
        ok: false,
        reason: "home_unset",
        detail: "BRAIN_UI_GOOGLE_HOME is not set.",
        check: null,
      };
    let areas;
    try {
      areas = googleHomeAreas(layout);
    } catch {
      return {
        ok: false,
        reason: "home_unresolvable",
        detail: "A directory BRAIN_UI_GOOGLE_HOME is checked against cannot be resolved.",
        check: "home_unresolvable",
      };
    }
    const home = checkGoogleHome(env.home, areas, {
      ...(options.hostUid !== undefined ? { hostUid: options.hostUid } : {}),
      mask: masks.home,
    });
    if (!home.ok)
      return { ok: false, reason: home.reason, detail: home.detail, check: home.reason };
    return { ok: true, home: home.path };
  }

  /** Configuration, home and key, as they are now: synchronous, and on every use. */
  function gate(): Gate {
    const home = place();
    if (!home.ok) return home;
    const problem = googleTokenKeyProblem(key);
    if (problem) return { ok: false, reason: problem, detail: DETAILS[problem], check: "ok" };
    return { ok: true, home: home.home, key: key! };
  }

  /**
   * The probe, and the record whenever the token file opened, revoked or not:
   * the session decides what a revoked grant answers. Current when it
   * completes: nothing is awaited between its last check and its answer.
   */
  async function inspect(expectedAccount?: string): Promise<{
    status: GoogleAvailabilityStatus;
    record?: GoogleTokenRecord;
    revocation?: "revoked" | "unknown";
  }> {
    const found = await probe(expectedAccount);
    // The owner's disconnect, read last, with nothing awaited after it: while it is kept, no record goes out (#5571).
    const placed = place();
    if (!placed.ok) return found;
    const intent = readGoogleDisconnectIntent(placed.home);
    if (intent.state === "none") {
      // A connect that has not published its connection (#5594), read last too: the token it would hand out is not used yet.
      if (found.status.state === "available" && googleConnectIncomplete(placed.home)) {
        return {
          status: {
            ...found.status,
            state: "unavailable",
            reason: "connect_incomplete",
            detail: DETAILS.connect_incomplete,
          },
        };
      }
      return found;
    }
    const disconnect: NonNullable<GoogleAvailabilityStatus["disconnect"]> =
      intent.state === "kept"
        ? { phase: intent.intent.phase, cause: intent.intent.cause, at: intent.intent.at }
        : { phase: null, cause: "record_unreadable", at: null };
    return {
      status: {
        ...found.status,
        state: "unavailable",
        reason: "disconnected",
        detail: DETAILS.disconnected,
        disconnect,
      },
    };
  }

  /** `inspect` before the kept disconnect is read. */
  async function probe(expectedAccount?: string): Promise<{
    status: GoogleAvailabilityStatus;
    record?: GoogleTokenRecord;
    revocation?: "revoked" | "unknown";
  }> {
    // Built where it is used, so nothing in it predates the awaited read below.
    const blank = () => ({
      home: { path: env.home ?? null, check: null },
      token: null,
      account: null,
      scopes: null,
      writeScope: null,
      connectedAt: null,
      revoked: session.revoked(),
      revocation: null,
      disconnect: null,
    });
    const opened = gate();
    if (!opened.ok)
      return {
        status: {
          ...blank(),
          state: "unavailable",
          reason: opened.reason,
          detail: opened.detail,
          home: { path: env.home ?? null, check: opened.check },
        },
      };
    const read = await reader.read(opened.home, opened.key);
    // The read awaited a decryption: the home is checked again, and a home
    // that failed meanwhile answers its failure and hands out no record.
    const still = gate();
    if (!still.ok)
      return {
        status: {
          ...blank(),
          state: "unavailable",
          reason: still.reason,
          detail: still.detail,
          home: { path: env.home ?? null, check: still.check },
        },
      };
    const home = { path: env.home ?? null, check: "ok" as const };
    if (!read.ok) {
      const reason: GoogleTokenReadFailure = read.reason;
      return {
        status: {
          ...blank(),
          home,
          state: "unavailable",
          reason,
          detail: DETAILS[reason],
          token: { present: reason !== "token_missing", opens: false },
        },
      };
    }
    const { record } = read;
    // A refusal kept beside the token file outlives the process that saw it; one that cannot be read restricts too.
    const kept = readGoogleRevocation(opened.home, record);
    // Google's refusal, kept, or evidence of one that cannot be read: both restrict, only the first is a refusal (#5571).
    const durable =
      kept.state === "revoked"
        ? ("revoked" as const)
        : kept.state === "unknown"
          ? ("unknown" as const)
          : undefined;
    const revoked = durable !== undefined || session.revoked(record);
    const revocation: GoogleRevocationStatus | null =
      kept.state === "revoked"
        ? { cause: "refresh_refused", at: kept.revocation.at, kept: true }
        : kept.state === "unknown"
          ? { cause: "record_unreadable", at: null, kept: true }
          : revoked
            ? { cause: "refresh_refused", at: null, kept: false }
            : null;
    const known = {
      ...blank(),
      home,
      token: { present: true, opens: true },
      account: { email: record.account.email, subject: record.account.subject ?? null },
      scopes: [...record.scopes],
      writeScope: record.scopes.includes(GOOGLE_GMAIL_WRITE_SCOPE),
      connectedAt: record.connectedAt,
      revoked,
      revocation,
    };
    if (
      expectedAccount !== undefined &&
      !googleAccountsMatch(expectedAccount, record.account.email)
    ) {
      return {
        status: {
          ...known,
          state: "unavailable",
          reason: "account_mismatch",
          detail: DETAILS.account_mismatch,
        },
      };
    }
    if (known.revoked)
      return {
        status: { ...known, state: "unavailable", reason: "revoked", detail: DETAILS.revoked },
        record,
        ...(durable ? { revocation: durable } : {}),
      };
    return {
      status: { ...known, state: "available", reason: null, detail: null },
      record,
      ...(durable ? { revocation: durable } : {}),
    };
  }

  /**
   * `keepDisconnect`, logging a failure: the record, `started`, names the
   * connection marker the home holds now when a completed connect wrote it.
   */
  function keepStarted(): { intent: "kept" | "failed"; connection: string | null } {
    let code = "unknown",
      connection: string | null = null;
    try {
      const placed = place();
      if (placed.ok) {
        const generation = readGoogleGeneration(placed.home);
        connection = generation !== null && /^[a-f0-9]{32}$/.test(generation) ? generation : null;
        writeGoogleDisconnectIntent(
          placed.home,
          { connection, phase: "started", cause: null },
          new Date(now()),
        );
        return { intent: "kept", connection };
      }
      code = placed.reason;
    } catch (error) {
      code = String((error as NodeJS.ErrnoException).code ?? "unknown");
    }
    tell(
      `Google disconnect could not be kept in the home (${code}): Google stays closed on this host only until it restarts, unless the token file is gone.`,
      { severity: "WARN", state: "unavailable", reason: "disconnect_unsaved" },
    );
    return { intent: "failed", connection };
  }

  /**
   * Publishes an inspection's result, logged once per change, in the order
   * inspections complete: the last one to complete is the latest truth.
   * Every inspection is current when it completes (the reader rechecks the
   * file after decrypting it, and `inspect` checks the home again after the
   * read, with nothing awaited between those checks and its answer), so no
   * result ever stands in for another's.
   */
  function note(status: GoogleAvailabilityStatus): void {
    const key = status.state === "available" ? "available" : status.reason!;
    if (reported !== key) {
      reported = key;
      tell(
        status.state === "available"
          ? "Google is available on this host."
          : `Google is unavailable on this host (${status.reason}): ${status.detail}`,
        {
          severity: status.state === "available" ? "INFO" : "WARN",
          state: status.state,
          reason: status.reason,
        },
      );
    }
  }

  function event(happened: GoogleTokenEvent) {
    if (happened.kind === "refreshed") {
      refreshNoted = undefined;
      return;
    }
    if (happened.kind === "revocation_cleared") {
      tell("The token file holds a new grant; the earlier revocation no longer applies.", {
        severity: "INFO",
        state: "available",
        reason: "revocation_cleared",
      });
      return;
    }
    if (happened.kind === "revoked") {
      tell(`Google is unavailable on this host (revoked): ${DETAILS.revoked}`, {
        severity: "WARN",
        state: "unavailable",
        reason: "revoked",
      });
      reported = "revoked";
      return;
    }
    if (happened.kind === "revocation_unsaved") {
      tell(
        "Google's refusal of the connected account could not be kept beside the token file; the account stays restricted until the server restarts, " +
          "and each later call tries to keep it again.",
        { severity: "WARN", state: "unavailable", reason: "revocation_unsaved" },
      );
      return;
    }
    if (happened.kind === "refresh_token_rotated") {
      tell(
        "Google issued a new refresh token. It is held in memory only: after a restart the stored one is used, " +
          "so if Google invalidated the stored one, connect the account again from the host's shell.",
        { severity: "WARN", state: "available", reason: "refresh_token_rotated" },
      );
      return;
    }
    if (refreshNoted === happened.reason) return;
    refreshNoted = happened.reason;
    tell(`A Google token refresh failed (${happened.reason}); the next call tries again.`, {
      severity: "WARN",
      state: "unavailable",
      reason: happened.reason,
    });
  }

  const session = createGoogleTokenSession({
    // The access path reports what it finds as `status()` does, through the same once-per-change line.
    // The session gets exactly this inspection's answer, which is current when it completes.
    load: async (expectedAccount) => {
      const found = await inspect(expectedAccount);
      note(found.status);
      return found.record
        ? {
            ok: true,
            record: found.record,
            revoked: found.revocation === "revoked",
            restricted: found.revocation === "unknown",
          }
        : { ok: false, reason: found.status.reason ?? "probe_failed" };
    },
    // Kept in the home the gate passes now; a home that fails its check keeps nothing, and the next load tries again.
    persistRevocation: (record) => {
      const opened = gate();
      if (!opened.ok) throw new Error(opened.reason);
      writeGoogleRevocation(opened.home, record, new Date(now()));
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.refreshTimeoutMs !== undefined ? { timeoutMs: options.refreshTimeoutMs } : {}),
    report: event,
  });

  return {
    maskPaths: masks.paths,
    async resolveAccount(expectedAccount) {
      const status = await this.status(expectedAccount);
      if (status.state !== "available" || !status.account)
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: status.reason,
            message: status.detail ?? PROBE_FAILED,
          },
        };
      if (status.writeScope !== true)
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: "write_scope_missing",
            message: WRITE_SCOPE_MISSING,
          },
        };
      return { ok: true, value: status.account.email.toLowerCase() };
    },
    // The session loads first on every call: the home, the key and the token file, as `inspect` reads them.
    accessToken: (signal, expectedAccount, issued) =>
      session.accessToken(
        signal,
        expectedAccount,
        issued &&
          ((record) =>
            issued({
              account: { email: record.account.email, subject: record.account.subject ?? null },
              connectedAt: record.connectedAt,
            })),
      ),
    onInvalidToken: (signal, expectedAccount) => session.onInvalidToken(signal, expectedAccount),
    async status(expectedAccount) {
      let status: GoogleAvailabilityStatus;
      try {
        status = (await inspect(expectedAccount)).status;
      } catch {
        status = {
          state: "unavailable",
          reason: "probe_failed",
          detail: PROBE_FAILED,
          home: { path: env.home ?? null, check: null },
          token: null,
          account: null,
          scopes: null,
          writeScope: null,
          connectedAt: null,
          revoked: session.revoked(),
          revocation: null,
          disconnect: null,
        };
      }
      note(status);
      return status;
    },
    async disconnect() {
      let intent: GoogleHomeDisconnect["intent"] = "failed";
      const failedHome = (reason: string): GoogleHomeDisconnect => ({
        revocation: { state: "failed", reason },
        token: "failed",
        removed: [],
        failed: [{ name: ".", code: reason }],
        account: null,
        intent,
      });
      let result: GoogleHomeDisconnect;
      try {
        // Removing the home's files needs only a home that passes its placement check; the key only opens the token to revoke it.
        const placed = place();
        if (!placed.ok) return failedHome(placed.reason);
        // Kept before anything is revoked or removed (#5571): from here on, a restart keeps Google closed too, until a connect completes.
        const started = keepStarted();
        intent = started.intent;
        const problem = googleTokenKeyProblem(key);
        const read = problem ? null : await readGoogleTokenFile(placed.home, key!);
        let revocation: GoogleHomeDisconnect["revocation"];
        let account: string | null = null;
        // Without a key the token cannot be opened to revoke it: a stored one is a failed revocation, named by the key's problem.
        if (!read)
          revocation = googleHomePurgeNames(placed.home).includes(GOOGLE_TOKEN_FILE)
            ? { state: "failed", reason: problem }
            : { state: "no_token", reason: null };
        else if (!read.ok)
          revocation =
            read.reason === "token_missing"
              ? { state: "no_token", reason: null }
              : { state: "failed", reason: read.reason };
        else {
          account = read.record.account.email;
          const kept = readGoogleRevocation(placed.home, read.record);
          // Google already refused this grant: nothing more is sent. A record that cannot be read proves nothing, so the grant is revoked.
          if (kept.state === "revoked" || session.revoked(read.record))
            revocation = { state: "already_revoked", reason: null };
          else {
            const revoked = await revokeGoogleGrant(
              read.record,
              options.fetch ? { fetch: options.fetch } : {},
            );
            revocation = revoked.ok
              ? { state: revoked.state, reason: null }
              : { state: "failed", reason: revoked.reason };
          }
        }
        // Awaited work happened: the home is checked again before anything in it is removed.
        const still = place();
        if (!still.ok) return { ...failedHome(still.reason), revocation, account };
        const purged = purgeGoogleHome(still.home);
        // The kept disconnect says how its home step ended; a failure to say so leaves `started`, which restricts all the same.
        if (intent === "kept") {
          const cause =
            purged.token === "failed"
              ? ("token_not_removed" as const)
              : revocation.state === "failed"
                ? ("revocation_failed" as const)
                : null;
          try {
            writeGoogleDisconnectIntent(
              still.home,
              { connection: started.connection, phase: "ended", cause },
              new Date(now()),
            );
          } catch {
            /* `started` stays, and restricts. */
          }
        }
        result = {
          revocation,
          token: purged.token,
          removed: purged.removed,
          failed: purged.failed,
          account,
          intent,
        };
      } catch {
        result = failedHome("probe_failed");
      } finally {
        // Nothing the account gave stays in memory: access and rotated refresh tokens, and the reader's decrypted record.
        session.forget();
        reader.forget();
        reported = undefined;
      }
      tell(
        `Google was disconnected on this host: the grant at Google is ${result.revocation.state}${result.revocation.reason ? ` (${result.revocation.reason})` : ""}, ` +
          `and the token file is ${result.token}.`,
        {
          severity:
            result.revocation.state === "failed" || result.token === "failed" ? "WARN" : "INFO",
          state: "unavailable",
          reason: "disconnected",
        },
      );
      return result;
    },
    keepDisconnect: () => keepStarted().intent,
  };
}
