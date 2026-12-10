/** Desktop OAuth PKCE. Endpoint overrides exist only in the injected test dependencies. */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import {
  googleAccountsMatch,
  isGoogleAccountAddress,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_CONNECTING_MARKER,
  GOOGLE_GENERATION_FILE,
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_PENDING_FILE,
  GOOGLE_TOKEN_ENDPOINT,
  openGoogleEnvelope,
  removeGoogleDisconnectIntent,
  removeGoogleRevocation,
  sealGoogleEnvelope,
  writeGoogleTokenFile,
  type GoogleTokenFetch,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import type { GoogleConnectInput } from "./standalone.js";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export { GOOGLE_PENDING_FILE };
const ATTEMPT_MS = 10 * 60_000;
const clientSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1).optional(),
});
const pendingSchema = z.strictObject({
  kind: z.literal("google-oauth-pending-v1"),
  verifier: z.string().min(43),
  state: z.string().min(32),
  redirect: z.string().url(),
  client: clientSchema,
  scopes: z.array(z.string()),
  address: z.string(),
  expires: z.number(),
});
type Pending = z.infer<typeof pendingSchema>;

export class GoogleConnectError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (reason: string, message: string): never => {
  throw new GoogleConnectError(reason, message);
};

export interface GoogleOAuthDeps {
  /** The OAuth endpoints' transport: the code exchange and, on disconnect, the revocation (#5124). */
  fetch?: GoogleTokenFetch;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  now?: () => number;
  /** Watchdog for the browser redirect; production allows ten minutes. */
  timeoutMs?: number;
  stderr?: (line: string) => void;
}

/** Calendar is reserved by the plan; its policy service is enabled by the Calendar increment. */
export function googleReadScopes(services: readonly string[]): string[] {
  return [
    "https://www.googleapis.com/auth/gmail.readonly",
    ...(services.includes("calendar")
      ? [
          "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
          "https://www.googleapis.com/auth/calendar.events.freebusy",
          "https://www.googleapis.com/auth/calendar.events.readonly",
        ]
      : []),
    "openid",
    "email",
  ];
}
/** What connect asks for: the read and identity scopes, and with `--write` Gmail's write scope (#5518). */
export function googleConnectScopes(services: readonly string[], write: boolean): string[] {
  return [...googleReadScopes(services), ...(write ? [GOOGLE_GMAIL_WRITE_SCOPE] : [])];
}
const scopeName = (scope: string) =>
  scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope;
export function googleScopeDifference(granted: readonly string[], requested: readonly string[]) {
  const got = new Set(granted.map(scopeName)),
    need = new Set(requested.map(scopeName));
  return {
    missing: [...need].filter((scope) => !got.has(scope)),
    broader: [...got].filter((scope) => !need.has(scope)),
  };
}

function clientFile(path: string): Pending["client"] {
  try {
    const json = JSON.parse(readFileSync(path, "utf8"));
    const parsed = clientSchema.safeParse(json?.installed);
    if (parsed.success && !json.web) return parsed.data;
  } catch {
    /* Never disclose file text or exception material. */
  }
  return refuse(
    "credentials_invalid",
    "--credentials must name a Desktop OAuth client JSON file with an installed client_id and optional client_secret.",
  );
}

async function savePending(home: string, pending: Pending, key: string): Promise<void> {
  const sealed = await sealGoogleEnvelope(pending, key);
  const temporary = join(home, `.connect-${randomBytes(12).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, sealed, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, join(home, GOOGLE_PENDING_FILE));
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Renamed or never created. */
    }
  }
}

/**
 * Replace the marker atomically. `connecting` withdraws cache authority before token publication, and keeps
 * Google closed for the host and `brain google` until a connect publishes its connection (#5594).
 */
function publishGeneration(home: string, value: string): void {
  const temporary = join(home, `.generation-${randomBytes(12).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, `${value}\n`, { flag: "wx", mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, join(home, GOOGLE_GENERATION_FILE));
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Renamed or never created. */
    }
  }
}

/** Rename claims an attempt atomically across processes. Consume it before any validation or exchange. */
async function takePending(home: string, key: string): Promise<Pending> {
  const claimed = join(home, `.connect-${randomBytes(12).toString("hex")}.used`);
  try {
    renameSync(join(home, GOOGLE_PENDING_FILE), claimed);
  } catch {
    return refuse(
      "pending_missing",
      "No pending Google connect attempt. Start connect --remote again.",
    );
  }
  let text: string;
  try {
    const fd = openSync(claimed, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (
        !st.isFile() ||
        st.size > 64 * 1024 ||
        (st.mode & 0o077) !== 0 ||
        (process.getuid && st.uid !== process.getuid())
      ) {
        return refuse(
          "pending_invalid",
          "The pending Google connect attempt cannot be used. Start again.",
        );
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return refuse(
      "pending_invalid",
      "The pending Google connect attempt cannot be read. Start again.",
    );
  } finally {
    unlinkSync(claimed);
  }
  const opened = await openGoogleEnvelope(text, key);
  const parsed = pendingSchema.safeParse(opened.ok ? opened.value : null);
  if (!parsed.success)
    return refuse(
      "pending_invalid",
      "The pending Google connect attempt does not open with this key. Start again.",
    );
  return parsed.data;
}

const EXCHANGE_ERRORS = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
];

/** The token endpoint's JSON body, read up to 64 KiB. */
async function tokenBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return refuse("exchange_invalid", "Google returned no token response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 64 * 1024)
        return refuse("exchange_invalid", "Google returned an oversized token response.");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function loopback(timeoutMs: number) {
  const result = Promise.withResolvers<string>();
  // The rejection is consumed by connect after it has printed the URL.
  void result.promise.catch(() => {});
  let received = false;
  const server = createServer((request, response) => {
    if (received) {
      response.writeHead(409).end("This attempt has ended.");
      return;
    }
    // An unparsable target is a probe too: never let it throw out of the handler.
    const target = request.url ?? "/";
    const probe = URL.canParse(target, "http://127.0.0.1")
      ? new URL(target, "http://127.0.0.1")
      : null;
    if (
      !probe ||
      probe.pathname !== "/" ||
      !["state", "code", "error"].some((name) => probe.searchParams.has(name))
    ) {
      response.writeHead(404).end("Not found.");
      return;
    }
    received = true;
    response.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end("Google authorization returned. Continue in your terminal.", () =>
      result.resolve(request.url ?? "/"),
    );
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  const timer = setTimeout(
    () =>
      result.reject(
        new GoogleConnectError("oauth_timeout", "Google connect timed out. Start again."),
      ),
    timeoutMs,
  );
  return {
    redirect: `http://127.0.0.1:${port}`,
    result: result.promise,
    close() {
      clearTimeout(timer);
      server.closeAllConnections();
      server.close();
    },
  };
}

function returnedCode(raw: string, pending: Pending): string {
  let url: URL;
  // A shell's paste helpers (zsh's url-quote-magic) put a backslash before `?`,
  // `=` and `&`; URL parsing reads the one after `/` as a path separator and
  // keeps the others in parameter names. A real redirect holds no backslash, so
  // removing them all leaves every check below binding.
  try {
    url = new URL(raw.replaceAll("\\", ""), pending.redirect);
  } catch {
    return refuse("redirect_invalid", "The redirected URL is invalid.");
  }
  if (
    url.origin !== pending.redirect ||
    url.pathname !== "/" ||
    url.hash ||
    url.username ||
    url.password
  )
    return refuse(
      "redirect_invalid",
      "The redirected URL does not belong to this connect attempt.",
    );
  if (
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state
  )
    return refuse(
      "state_mismatch",
      "The Google redirect state does not match this connect attempt.",
    );
  if (url.searchParams.has("error"))
    return refuse(
      "oauth_denied",
      "Google authorization was refused. Start again to grant the requested scopes.",
    );
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.getAll("code").length !== 1)
    return refuse("code_missing", "The Google redirect supplied no single authorization code.");
  return code;
}

function identity(
  idToken: unknown,
  clientId: string,
  address: string,
  now: number,
): GoogleTokenRecord["account"] {
  let claims: Record<string, unknown>;
  try {
    if (typeof idToken !== "string") throw new Error();
    const parts = idToken.split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) throw new Error();
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error();
  } catch {
    return refuse("identity_invalid", "Google supplied no usable ID token.");
  }
  // OpenID Connect Core 1.0 §3.1.3.7 step 6 permits TLS server validation instead
  // of signature validation for an ID token received directly from the token endpoint.
  // Production uses Google's fixed HTTPS endpoint; redirects are refused.
  if (
    typeof claims.iss !== "string" ||
    !["https://accounts.google.com", "accounts.google.com"].includes(claims.iss)
  )
    return refuse("identity_issuer", "The ID token has an unexpected issuer.");
  const audience = claims.aud;
  if (!(
    audience === clientId ||
    (Array.isArray(audience) &&
      audience.length > 0 &&
      audience.every((value) => value === clientId))
  ))
    return refuse("identity_audience", "The ID token does not name this OAuth client alone.");
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now)
    return refuse("identity_expired", "The ID token has expired or has no expiry.");
  if (claims.email_verified !== true || !isGoogleAccountAddress(claims.email))
    return refuse("identity_unverified", "Google supplied no verified account address.");
  if (!googleAccountsMatch(address, claims.email))
    return refuse(
      "account_mismatch",
      `Google returned ${claims.email}; expected ${address}. Update the policy account or connect the expected account. Nothing was stored.`,
    );
  return {
    email: claims.email,
    ...(typeof claims.sub === "string" && claims.sub.length > 0 ? { subject: claims.sub } : {}),
  };
}

export async function connectGoogleOAuth(
  input: GoogleConnectInput,
  context: {
    home: string;
    key: string;
    address: string;
    scopes: string[];
    existing?: GoogleTokenRecord;
    deps?: GoogleOAuthDeps;
    /** Recheck placement after awaited work and before writing a credential. */
    checkHome(): void;
  },
): Promise<unknown> {
  const { home, key, address, scopes, existing } = context;
  const deps = context.deps ?? {},
    now = deps.now ?? Date.now,
    stderr = deps.stderr ?? console.error;
  let pending: Pending;
  let listener: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    if (input.remote && input.authUrl !== undefined) {
      pending = await takePending(home, key);
      if (pending.expires <= now())
        return refuse(
          "pending_expired",
          "The pending Google connect attempt expired. Start again.",
        );
      if (
        !googleAccountsMatch(address, pending.address) ||
        googleScopeDifference(pending.scopes, scopes).missing.length ||
        googleScopeDifference(pending.scopes, scopes).broader.length
      ) {
        return refuse(
          "pending_changed",
          "The account or requested scopes changed since connect started. Start again.",
        );
      }
    } else {
      const client = input.credentials
        ? clientFile(input.credentials)
        : existing
          ? {
              client_id: existing.clientId,
              ...(existing.clientSecret ? { client_secret: existing.clientSecret } : {}),
            }
          : refuse(
              "credentials_required",
              "Supply --credentials FILE with a Desktop OAuth client; no existing token record opens to reuse its client.",
            );
      listener = await loopback(deps.timeoutMs ?? ATTEMPT_MS);
      pending = {
        kind: "google-oauth-pending-v1",
        client,
        address,
        scopes,
        redirect: listener.redirect,
        state: randomBytes(32).toString("base64url"),
        verifier: randomBytes(32).toString("base64url"),
        expires: now() + ATTEMPT_MS,
      };
      const url = new URL(deps.authorizationEndpoint ?? AUTHORIZE);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: pending.redirect,
        scope: scopes.join(" "),
        state: pending.state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"),
        access_type: "offline",
        prompt: "consent",
        login_hint: address,
      }).toString();
      if (input.remote) {
        context.checkHome();
        await savePending(home, pending, key);
        stderr(url.href);
        return {
          state: "pending",
          account: address,
          home,
          expiresAt: new Date(pending.expires).toISOString(),
        };
      }
      stderr(url.href);
    }
    const code = returnedCode(input.authUrl ?? (await listener!.result), pending);
    listener?.close();
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: pending.verifier,
      client_id: pending.client.client_id,
      redirect_uri: pending.redirect,
    });
    if (pending.client.client_secret) form.set("client_secret", pending.client.client_secret);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let body: Record<string, unknown>;
    try {
      const response = await (deps.fetch ?? globalThis.fetch)(
        deps.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT,
        {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: form.toString(),
        },
      );
      if (!response.ok) {
        // A refused exchange stays exchange_failed whatever its body holds. Only an
        // RFC 6749 §5.2 code is named: never a description or another response field.
        let error: unknown;
        try {
          error = ((await tokenBody(response)) as { error?: unknown } | null)?.error;
        } catch {
          /* An absent, oversized or unparsable error body names no code. */
        }
        const code =
          typeof error === "string" && EXCHANGE_ERRORS.includes(error) ? ` (${error})` : "";
        return refuse(
          "exchange_failed",
          `Google refused the authorization-code exchange${code}. Start again.`,
        );
      }
      body = (await tokenBody(response)) as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body))
        return refuse("exchange_invalid", "Google returned an invalid token response.");
    } catch (error) {
      if (error instanceof GoogleConnectError) throw error;
      return refuse("exchange_failed", "The Google token exchange failed. Start again.");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    if (typeof body.refresh_token !== "string" || !body.refresh_token)
      return refuse(
        "refresh_token_missing",
        "Google supplied no refresh token. Reconnect with consent.",
      );
    const granted = typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [];
    const diff = googleScopeDifference(granted, pending.scopes);
    // The missing names are the requested set's own; a granted name Google chose is never echoed.
    if (diff.missing.length)
      return refuse(
        "scopes_missing",
        `Google did not grant every requested scope (missing: ${diff.missing.join(", ")}). Nothing was stored.`,
      );
    if (diff.broader.length)
      return refuse(
        "scopes_broader",
        "Google granted scopes beyond the requested scopes. Nothing was stored.",
      );
    const account = identity(body.id_token, pending.client.client_id, address, now());
    const connectedAt = new Date(now()).toISOString();
    context.checkHome();
    // Unknown during publication: even a failed token/marker write must never
    // leave the previous generation authorizing cached labels or cursors. Closed too
    // (#5594): whichever grant the token file holds, the host and brain google use
    // none until the new connection is published, kept records or not.
    publishGeneration(home, GOOGLE_CONNECTING_MARKER);
    // The kept revocation and the owner's kept disconnect (#5124, #5571) stay in force until the new
    // connection is fully published: the token stored, the home's placement rechecked, the new marker
    // written. A failure or a crash at any of those steps leaves the home refusing, and the next connect
    // completes it. Only then are they removed, the disconnect last.
    await writeGoogleTokenFile(
      home,
      {
        version: 1,
        clientId: pending.client.client_id,
        ...(pending.client.client_secret ? { clientSecret: pending.client.client_secret } : {}),
        refreshToken: body.refresh_token,
        account,
        scopes: granted,
        connectedAt,
      },
      key,
    );
    // The token is stored: a home that fails its check now says so, as the records' refusals below do.
    try {
      context.checkHome();
    } catch (error) {
      if (!(error instanceof GoogleConnectError)) throw error;
      return refuse(
        error.reason,
        `The new token was stored, but the Google home failed its check before the connection was published, so Google stays closed. ${error.message} Then connect again.`,
      );
    }
    publishGeneration(home, randomBytes(16).toString("hex"));
    // A new grant is never restricted by the old one's revocation (#5124); one that cannot be read
    // restricts whatever grant the file holds, so a record that stays keeps Google closed.
    try {
      removeGoogleRevocation(home);
    } catch {
      return refuse(
        "revocation_record",
        "The new token was stored, but the recorded revocation in the Google home cannot be removed, and while it is there Google can stay closed. Remove revocation.json from the home and connect again.",
      );
    }
    // The owner's kept disconnect ends only here, with a completed connect.
    try {
      removeGoogleDisconnectIntent(home);
    } catch {
      return refuse(
        "disconnect_record",
        "The new token was stored, but the recorded disconnect in the Google home cannot be removed, so Google stays closed. Remove disconnect.json from the home and connect again.",
      );
    }
    return { account: account.email, scopes: granted, home, connectedAt };
  } finally {
    listener?.close();
  }
}
