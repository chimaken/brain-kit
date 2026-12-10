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
 * closures. The host only ever reads the token file; connect (#4208) writes
 * it. Google returns no new refresh token on a refresh (#5122 SQ9), and a
 * host that wrote the file back would race every reconnect and disconnect,
 * so a new refresh token Google might still return is held in memory only
 * and logged once. The access token lives in memory only, refreshed before
 * it expires, one refresh at a time, and used only while the token file
 * holds the grant it was refreshed for (`createGoogleTokenSession`). A refresh
 * Google refuses as revoked is recorded in memory against that grant (#5124
 * persists it): every later call with it fails without contacting Google,
 * and the probe reports it, until the file holds another grant (a
 * reconnect). A 401 alone never restricts the account.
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
  GOOGLE_GMAIL_WRITE_SCOPE,
  googleTokenKeyProblem,
  type GoogleTokenEvent,
  type GoogleTokenFetch,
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
    "Google refused to refresh the connected account's access: it was revoked, or the grant ended. No Google call runs with this grant; connect the account again from the host's shell, and calls resume with the new one.",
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
  const reader = createGoogleTokenReader();
  let reported: string | undefined;
  let refreshNoted: string | undefined;

  function tell(message: string, report: GoogleCredentialReport) {
    try {
      options.report?.(message, report);
    } catch {
      /* A failing log never changes the answer. */
    }
  }

  /** Configuration, home and key, as they are now: synchronous, and on every use. */
  function gate(): Gate {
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
    const problem = googleTokenKeyProblem(key);
    if (problem) return { ok: false, reason: problem, detail: DETAILS[problem], check: "ok" };
    return { ok: true, home: home.path, key: key! };
  }

  /**
   * The probe, and the record whenever the token file opened, revoked or not:
   * the session decides what a revoked grant answers. Current when it
   * completes: nothing is awaited between its last check and its answer.
   */
  async function inspect(
    expectedAccount?: string,
  ): Promise<{ status: GoogleAvailabilityStatus; record?: GoogleTokenRecord }> {
    // Built where it is used, so nothing in it predates the awaited read below.
    const blank = () => ({
      home: { path: env.home ?? null, check: null },
      token: null,
      account: null,
      scopes: null,
      writeScope: null,
      connectedAt: null,
      revoked: session.revoked(),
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
    const known = {
      ...blank(),
      home,
      token: { present: true, opens: true },
      account: { email: record.account.email, subject: record.account.subject ?? null },
      scopes: [...record.scopes],
      writeScope: record.scopes.includes(GOOGLE_GMAIL_WRITE_SCOPE),
      connectedAt: record.connectedAt,
      revoked: session.revoked(record),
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
      };
    return { status: { ...known, state: "available", reason: null, detail: null }, record };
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
        ? { ok: true, record: found.record }
        : { ok: false, reason: found.status.reason ?? "probe_failed" };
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
        };
      }
      note(status);
      return status;
    },
  };
}
