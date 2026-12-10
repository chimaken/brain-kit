/**
 * A definite revocation, kept beside the token file (#5124; plan §10,
 * "Disconnect, revocation and where Google data lives"; ruling 7, Nov 30 Q8).
 *
 * When Google refuses a refresh as revoked (`invalid_grant`, including the
 * refresh a call's HTTP 401 with `invalid_token` sets off), the account is
 * restricted: no Google call runs with that grant, and its local state is
 * kept until the owner confirms the purge. The session records the refusal in
 * memory; this file makes it outlive a restart, and lets `brain google
 * status` report it from the same home the host reads.
 *
 * - **Bound to its grant.** The record names the grant it was refused for by
 *   a digest of the OAuth client and refresh token, never the token itself.
 *   A file holding another grant (a reconnect) is not restricted by it, and
 *   connect removes the file.
 * - **Unknown is not clean.** A record that is present but cannot be read or
 *   does not parse restricts the account, until a reconnect replaces the
 *   grant or the owner removes the file.
 * - **Written atomically,** mode 0600, through a temporary file renamed over
 *   it; read without following a link or blocking.
 *
 * Holds no account data, mail or Google Technical Information.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  fchmodSync,
  fsyncSync,
} from "node:fs";
import { join } from "node:path";
import type { GoogleTokenRecord } from "./envelope.js";

export const GOOGLE_REVOCATION_FILE = "revocation.json";
const MAX_BYTES = 4096;
const KIND = "google-revocation-v1";
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;

/** What a recorded revocation says. `cause` is always Google's refused refresh. */
export interface GoogleRevocation {
  at: string;
  cause: "refresh_refused";
}
export type GoogleRevocationRead =
  | { state: "none" }
  | { state: "revoked"; revocation: GoogleRevocation }
  /** Present, but for another grant: a reconnect replaced the one it names. */
  | { state: "other_grant" }
  /** Present, but unreadable or malformed: restricts, as nothing proves it does not apply. */
  | { state: "unknown" };

/** A grant's digest: the client and refresh token, which only connect changes. Never the token. */
export function googleGrantDigest(
  record: Pick<GoogleTokenRecord, "clientId" | "refreshToken">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([KIND, record.clientId, record.refreshToken]))
    .digest("hex");
}

/** The revocation recorded in `home`, judged against `record`'s grant. Never throws. */
export function readGoogleRevocation(
  home: string,
  record: Pick<GoogleTokenRecord, "clientId" | "refreshToken">,
): GoogleRevocationRead {
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(
      join(home, GOOGLE_REVOCATION_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC,
    );
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_BYTES) return { state: "unknown" };
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_BYTES) return { state: "unknown" };
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unknown" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "unknown" };
  }
  const shape =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (
    !shape ||
    shape.kind !== KIND ||
    typeof shape.grant !== "string" ||
    !/^[a-f0-9]{64}$/.test(shape.grant) ||
    typeof shape.at !== "string" ||
    Number.isNaN(Date.parse(shape.at)) ||
    shape.cause !== "refresh_refused" ||
    Object.keys(shape).length !== 4
  )
    return { state: "unknown" };
  if (shape.grant !== googleGrantDigest(record)) return { state: "other_grant" };
  return { state: "revoked", revocation: { at: shape.at, cause: "refresh_refused" } };
}

/** Records that Google refused `record`'s grant, at `at`. Atomic, mode 0600. Throws when it cannot. */
export function writeGoogleRevocation(
  home: string,
  record: Pick<GoogleTokenRecord, "clientId" | "refreshToken">,
  at: Date,
): void {
  const bytes = Buffer.from(
    `${JSON.stringify({ kind: KIND, grant: googleGrantDigest(record), at: at.toISOString(), cause: "refresh_refused" })}\n`,
    "utf8",
  );
  const temporary = join(home, `.revocation-${randomBytes(12).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC,
    0o600,
  );
  let placed = false;
  try {
    try {
      fchmodSync(fd, 0o600);
      for (let written = 0; written < bytes.length;)
        written += writeSync(fd, bytes, written, bytes.length - written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(home, GOOGLE_REVOCATION_FILE));
    placed = true;
  } finally {
    if (!placed)
      try {
        unlinkSync(temporary);
      } catch {
        /* never created or already gone */
      }
  }
}

/** Removes the recorded revocation; nothing there is fine. Throws when it cannot. */
export function removeGoogleRevocation(home: string): void {
  try {
    unlinkSync(join(home, GOOGLE_REVOCATION_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
