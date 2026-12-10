/**
 * The owner's disconnect, kept in the Google home (#5571, after #5124; plan
 * §10, "Disconnect, revocation and where Google data lives").
 *
 * Disconnect writes this record before it revokes anything, so the decision
 * outlives the process that took it: while the record is in the home, the
 * host's credential and `brain google` refuse every Google call
 * (`unavailable` / `disconnected`) and send Google nothing, after a restart
 * too, even when the token file could not be removed. It is not one of the
 * purge's names (`GOOGLE_HOME_FILES`): only a completed connect removes it
 * (`connectGoogleOAuth`, core), last, once the new token and connection
 * marker are in place, so a connect that fails part-way leaves it in force.
 *
 * - **Unknown is not clean.** A record that is present but cannot be read or
 *   does not parse restricts as a readable one does.
 * - **Content-free.** The connection marker it closed (the random value
 *   connect wrote, `connection-generation`) when one was readable, the phase,
 *   the cause of a step that did not finish and the time. Never a token, an
 *   account or anything Google returned.
 * - **Written atomically,** mode 0600, through a temporary file renamed over
 *   it; read without following a link or blocking, as the revocation record
 *   is (`./revocation.ts`).
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const GOOGLE_DISCONNECT_FILE = "disconnect.json";
const MAX_BYTES = 4096;
const KIND = "google-disconnect-v1";
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;
const PHASES = ["started", "ended"] as const;
const CAUSES = ["revocation_failed", "token_not_removed"] as const;

/**
 * What a kept disconnect says. `started`: written before the revocation, and
 * left so by a disconnect that did not reach its end. `ended`: the home step
 * finished; `cause` names what did not, or is null.
 */
export interface GoogleDisconnectIntent {
  /** The connection marker the disconnect closed, or null when it could not be read. */
  connection: string | null;
  phase: (typeof PHASES)[number];
  cause: (typeof CAUSES)[number] | null;
  at: string;
}
export type GoogleDisconnectIntentRead =
  | { state: "none" }
  | { state: "kept"; intent: GoogleDisconnectIntent }
  /** Present, but unreadable or malformed: restricts, as nothing proves the owner did not disconnect. */
  | { state: "unknown" };

/** The disconnect kept in `home`. Never throws. */
export function readGoogleDisconnectIntent(home: string): GoogleDisconnectIntentRead {
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(
      join(home, GOOGLE_DISCONNECT_FILE),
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
    Object.keys(shape).length !== 5 ||
    !(
      shape.connection === null ||
      (typeof shape.connection === "string" && /^[a-f0-9]{32}$/.test(shape.connection))
    ) ||
    !(PHASES as readonly unknown[]).includes(shape.phase) ||
    !(shape.cause === null || (CAUSES as readonly unknown[]).includes(shape.cause)) ||
    typeof shape.at !== "string" ||
    Number.isNaN(Date.parse(shape.at))
  )
    return { state: "unknown" };
  return {
    state: "kept",
    intent: {
      connection: shape.connection as string | null,
      phase: shape.phase as GoogleDisconnectIntent["phase"],
      cause: shape.cause as GoogleDisconnectIntent["cause"],
      at: shape.at,
    },
  };
}

/** Keeps the owner's disconnect in `home`, at `at`. Atomic, mode 0600. Throws when it cannot. */
export function writeGoogleDisconnectIntent(
  home: string,
  intent: Omit<GoogleDisconnectIntent, "at">,
  at: Date,
): void {
  if (!(intent.connection === null || /^[a-f0-9]{32}$/.test(intent.connection)))
    throw new Error("The connection marker is not one connect writes.");
  const bytes = Buffer.from(
    `${JSON.stringify({ kind: KIND, connection: intent.connection, phase: intent.phase, cause: intent.cause, at: at.toISOString() })}\n`,
    "utf8",
  );
  const temporary = join(home, `.disconnect-${randomBytes(12).toString("hex")}.tmp`);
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
    renameSync(temporary, join(home, GOOGLE_DISCONNECT_FILE));
    placed = true;
  } finally {
    if (!placed)
      try {
        unlinkSync(temporary);
      } catch {
        /* never created or already gone */
      }
  }
  // The record is in place: make the rename durable where the directory allows it.
  try {
    const directory = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    /* best effort: the record is already in place */
  }
}

/** Removes the kept disconnect; nothing there is fine. Connect's alone to call. Throws when it cannot. */
export function removeGoogleDisconnectIntent(home: string): void {
  try {
    unlinkSync(join(home, GOOGLE_DISCONNECT_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
