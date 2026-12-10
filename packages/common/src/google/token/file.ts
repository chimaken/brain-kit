/**
 * The Google token file on disk (#4206): `<home>/token.enc`, the sealed
 * envelope (`./envelope.ts`), mode 0600, written atomically. Connect (#4208)
 * writes it, on the host from the host's shell or in the standalone CLI's
 * own home; the host's credential only reads it from `BRAIN_UI_GOOGLE_HOME`.
 * Google returns no new refresh token on a refresh (#5122 SQ9), so nothing
 * needs writing back, and a host that wrote the file would race every
 * reconnect and disconnect.
 *
 * A write seals first, then writes a 0600 temporary file in the same
 * directory, syncs it, closes it, renames it over the token file and syncs
 * the directory: a reader sees the old file or the new one, never part of
 * either, and nothing unencrypted ever reaches the disk, not even briefly.
 *
 * A read follows no link and blocks on nothing: a link, a FIFO or anything
 * that is not a regular file of at most 64 KiB is `token_malformed`. Reading
 * never throws. Decryption is awaited, so the file is looked at again after
 * it: an answer is returned or cached only when the file kept its identity
 * (device, inode, size, modification and change time) across it. A file
 * that changed is read again, at most three times in all before the answer
 * is `token_unreadable`; a file that vanished is `token_missing`. A read
 * whose reader was forgotten while it decrypted is `token_changed`: it keeps
 * nothing and looks at the file no more (#5594).
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  GOOGLE_TOKEN_FILE,
  openGoogleToken,
  sealGoogleToken,
  type GoogleTokenOpenFailure,
  type GoogleTokenRecord,
} from "./envelope.js";

/** The largest token file read. A sealed record is well under 4 KiB. */
export const GOOGLE_TOKEN_FILE_MAX_BYTES = 64 * 1024;

/** Linux's close-on-exec flag: `node:fs` does not export it, and Bun's `openSync` does not add it. Elsewhere none. */
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;

/** `token_changed`: the reader was forgotten while it read (#5594). */
export type GoogleTokenReadFailure =
  | GoogleTokenOpenFailure
  | "token_missing"
  | "token_unreadable"
  | "token_changed";
/** Reads of a file that keeps changing while it is decrypted, before the read gives up. */
export const GOOGLE_TOKEN_READ_ATTEMPTS = 3;
export type GoogleTokenRead =
  | { ok: true; record: GoogleTokenRecord }
  | { ok: false; reason: GoogleTokenReadFailure };

export interface GoogleTokenReader {
  /**
   * The record in `<home>/token.enc`, opened with `key`. The file is opened
   * on every read; it is decrypted again only when it changed (device,
   * inode, size, modification and change time) or the key did.
   */
  read(home: string, key: string): Promise<GoogleTokenRead>;
  /** Drops the last file's answer, decrypted record included (disconnect, #5124): the next read opens and decrypts again. */
  forget(): void;
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

type Identity = string;
const identityOf = (stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): Identity => [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");

/**
 * One synchronous look at the file: an answer (a failure, or the cached
 * answer for the same file and key), or its bytes and the identity they came from.
 */
function take(
  path: string,
  key: string,
  last: { identity: Identity; key: string; answer: GoogleTokenRead } | undefined,
): { answer: GoogleTokenRead } | { identity: Identity; text: string } {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC,
    );
  } catch (error) {
    const code = errorCode(error);
    return {
      answer: {
        ok: false,
        reason:
          code === "ENOENT"
            ? "token_missing"
            : code === "ELOOP"
              ? "token_malformed"
              : "token_unreadable",
      },
    };
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || stats.size > BigInt(GOOGLE_TOKEN_FILE_MAX_BYTES))
      return { answer: { ok: false, reason: "token_malformed" } };
    const identity = identityOf(stats);
    if (last && last.identity === identity && last.key === key) return { answer: last.answer };
    const buffer = Buffer.alloc(GOOGLE_TOKEN_FILE_MAX_BYTES + 1);
    let size = 0;
    try {
      for (;;) {
        const read = readSync(fd, buffer, size, buffer.length - size, null);
        if (read === 0) break;
        size += read;
        if (size > GOOGLE_TOKEN_FILE_MAX_BYTES)
          return { answer: { ok: false, reason: "token_malformed" } };
      }
      try {
        return {
          identity,
          text: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)),
        };
      } catch {
        return { answer: { ok: false, reason: "token_malformed" } };
      }
    } finally {
      buffer.fill(0);
    }
  } catch {
    return { answer: { ok: false, reason: "token_unreadable" } };
  } finally {
    closeSync(fd);
  }
}

/** The identity at `path` now, not following a link; null when nothing is there; "unknown" when it cannot be looked at. */
function identityAt(path: string): Identity | null | "unknown" {
  try {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stats ? identityOf(stats) : null;
  } catch {
    return "unknown";
  }
}

/** A reader that keeps the last file it opened, and its answer, in memory. */
export function createGoogleTokenReader(): GoogleTokenReader {
  let last: { identity: Identity; key: string; answer: GoogleTokenRead } | undefined;
  /** Advanced by `forget`: a read that started before it keeps nothing and answers nothing. */
  let generation = 0;
  return {
    async read(home, key) {
      const path = join(home, GOOGLE_TOKEN_FILE);
      const started = generation;
      for (let attempt = 0; attempt < GOOGLE_TOKEN_READ_ATTEMPTS; attempt++) {
        const taken = take(path, key, last);
        if ("answer" in taken) return taken.answer;
        const answer = await openGoogleToken(taken.text, key);
        // Forgotten while it decrypted (disconnect, #5594): the read answers nothing, and the file is
        // neither looked at again nor opened and decrypted once more.
        if (generation !== started) return { ok: false, reason: "token_changed" };
        // Decryption was awaited: only an answer for the file that is still there is kept.
        const after = identityAt(path);
        if (after === null) return { ok: false, reason: "token_missing" };
        if (after === taken.identity) {
          last = { identity: taken.identity, key, answer };
          return answer;
        }
      }
      return { ok: false, reason: "token_unreadable" };
    },
    forget() {
      last = undefined;
      generation++;
    },
  };
}

/** Reads and opens `<home>/token.enc` once, with no cache. */
export function readGoogleTokenFile(home: string, key: string): Promise<GoogleTokenRead> {
  return createGoogleTokenReader().read(home, key);
}

/**
 * The file operations a write uses. @internal Test-only: a test injects
 * them to observe the order of the steps or to fail one; production always
 * uses `node:fs`.
 */
export interface GoogleTokenFileOperations {
  openSync(path: string, flags: number, mode?: number): number;
  fchmodSync(fd: number, mode: number): void;
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
  unlinkSync(path: string): void;
}
const NODE_FS: GoogleTokenFileOperations = {
  openSync: (path, flags, mode) => openSync(path, flags, mode),
  fchmodSync: (fd, mode) => fchmodSync(fd, mode),
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsyncSync: (fd) => fsyncSync(fd),
  closeSync: (fd) => closeSync(fd),
  renameSync: (from, to) => renameSync(from, to),
  unlinkSync: (path) => unlinkSync(path),
};

/**
 * Seals `record` with `key` and writes it to `<home>/token.enc` atomically,
 * mode 0600. Throws when the record or key is refused or a step up to and
 * including the rename fails; such a failure leaves the previous file in
 * place and removes its own temporary file. Once the rename has happened the
 * new file is in place, and the directory sync after it is best effort: its
 * failure does not throw.
 */
export async function writeGoogleTokenFile(
  home: string,
  record: GoogleTokenRecord,
  key: string,
  fs: GoogleTokenFileOperations = NODE_FS,
): Promise<void> {
  const bytes = Buffer.from(await sealGoogleToken(record, key), "utf8");
  const temporary = join(home, `.${GOOGLE_TOKEN_FILE}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC,
    0o600,
  );
  let placed = false;
  try {
    try {
      // The umask can only take bits away; make it exactly 0600 whatever it is.
      fs.fchmodSync(fd, 0o600);
      for (let written = 0; written < bytes.length;)
        written += fs.writeSync(fd, bytes, written, bytes.length - written);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, join(home, GOOGLE_TOKEN_FILE));
    placed = true;
  } finally {
    if (!placed)
      try {
        fs.unlinkSync(temporary);
      } catch {
        /* never created or already gone */
      }
  }
  // The new file is in place: make the rename durable where the directory allows it.
  try {
    const directory = fs.openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } catch {
    /* best effort: the file is already replaced */
  }
}
