/**
 * Revoking a grant at Google (#5124; plan §10, "Disconnect, revocation and
 * where Google data lives"): one form POST of the stored refresh token to
 * Google's OAuth revocation endpoint. Revoking the refresh token ends the
 * whole grant, and every access token issued under it.
 *
 * - **200** is a revoked grant.
 * - **400 naming `invalid_token`** is a token Google no longer accepts: it
 *   was revoked already or the grant ended. Nothing is left to revoke, so it
 *   is reported as such, never as a failure.
 * - **Anything else fails:** a network failure, a timeout, a 429 or a 5xx
 *   is `revoke_unavailable`; any other answer is `revoke_refused`. Only the
 *   status and, for a 400, the RFC 6749 §5.2 error code are read, never a
 *   description. A failure leaves the grant as it was at Google, and the
 *   caller tells the owner how to remove it by hand.
 *
 * Never throws, and no answer carries a secret.
 */
import type { GoogleTokenRecord } from "./envelope.js";
import type { GoogleTokenFetch } from "./refresh.js";

export const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
/** The bound on one revocation, including reading its answer. */
export const GOOGLE_REVOKE_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024;

/** Where the owner removes the access by hand when the revocation failed. */
export const GOOGLE_MANUAL_REVOKE_URL = "https://myaccount.google.com/connections";

export type GoogleRevokeFailure = "revoke_unavailable" | "revoke_refused";
export type GoogleRevoked =
  | { ok: true; state: "revoked" | "already_invalid" }
  | { ok: false; reason: GoogleRevokeFailure };

export interface GoogleRevokeOptions {
  /** The endpoint's transport. Default the global fetch; a test injects a fake. */
  fetch?: GoogleTokenFetch;
  timeoutMs?: number;
}

/** The `error` field of a bounded JSON body, or undefined. */
async function errorCode(response: Response, signal: AbortSignal): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) return undefined;
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) return undefined;
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const body = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    ) as unknown;
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).error
      : undefined;
  } catch {
    return undefined;
  }
}

/** Revokes the record's grant once. The record is only read. */
export async function revokeGoogleGrant(
  record: Pick<GoogleTokenRecord, "refreshToken">,
  options: GoogleRevokeOptions = {},
): Promise<GoogleRevoked> {
  const timeout = options.timeoutMs ?? GOOGLE_REVOKE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647)
    return { ok: false, reason: "revoke_unavailable" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response: Response | undefined;
  try {
    response = await (options.fetch ?? globalThis.fetch)(GOOGLE_REVOKE_ENDPOINT, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ token: record.refreshToken }).toString(),
    });
    const { status } = response;
    if (status === 429 || status >= 500) return { ok: false, reason: "revoke_unavailable" };
    if (status >= 200 && status < 300) return { ok: true, state: "revoked" };
    if (status === 400) {
      const error = await errorCode(response, controller.signal);
      if (controller.signal.aborted) return { ok: false, reason: "revoke_unavailable" };
      if (error === "invalid_token") return { ok: true, state: "already_invalid" };
    }
    return { ok: false, reason: "revoke_refused" };
  } catch {
    return { ok: false, reason: "revoke_unavailable" };
  } finally {
    clearTimeout(timer);
    controller.abort();
    void response?.body?.cancel().catch(() => {});
  }
}
