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
 * never throws.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_TOKEN_FILE, openGoogleToken, sealGoogleToken, type GoogleTokenOpenFailure, type GoogleTokenRecord } from "./envelope.js";

/** The largest token file read. A sealed record is well under 4 KiB. */
export const GOOGLE_TOKEN_FILE_MAX_BYTES = 64 * 1024;

/** Linux's close-on-exec flag: `node:fs` does not export it, and Bun's `openSync` does not add it. Elsewhere none. */
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;

export type GoogleTokenReadFailure = GoogleTokenOpenFailure | "token_missing" | "token_unreadable";
export type GoogleTokenRead = { ok: true; record: GoogleTokenRecord } | { ok: false; reason: GoogleTokenReadFailure };

export interface GoogleTokenReader {
  /**
   * The record in `<home>/token.enc`, opened with `key`. The file is opened
   * on every read; it is decrypted again only when it changed (device,
   * inode, size, modification and change time) or the key did.
   */
  read(home: string, key: string): Promise<GoogleTokenRead>;
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** A reader that keeps the last file it opened, and its answer, in memory. */
export function createGoogleTokenReader(): GoogleTokenReader {
  let last: { identity: string; key: string; answer: GoogleTokenRead } | undefined;
  return {
    async read(home, key) {
      let fd: number;
      try { fd = openSync(join(home, GOOGLE_TOKEN_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC); }
      catch (error) {
        const code = errorCode(error);
        return { ok: false, reason: code === "ENOENT" ? "token_missing" : code === "ELOOP" ? "token_malformed" : "token_unreadable" };
      }
      let text: string;
      let identity: string;
      try {
        const stats = fstatSync(fd, { bigint: true });
        if (!stats.isFile() || stats.size > BigInt(GOOGLE_TOKEN_FILE_MAX_BYTES)) return { ok: false, reason: "token_malformed" };
        identity = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
        if (last && last.identity === identity && last.key === key) return last.answer;
        const buffer = Buffer.alloc(GOOGLE_TOKEN_FILE_MAX_BYTES + 1);
        let size = 0;
        for (;;) {
          const read = readSync(fd, buffer, size, buffer.length - size, null);
          if (read === 0) break;
          size += read;
          if (size > GOOGLE_TOKEN_FILE_MAX_BYTES) return { ok: false, reason: "token_malformed" };
        }
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)); }
        catch { return { ok: false, reason: "token_malformed" }; }
        finally { buffer.fill(0); }
      } catch {
        return { ok: false, reason: "token_unreadable" };
      } finally {
        closeSync(fd);
      }
      const answer = await openGoogleToken(text, key);
      last = { identity, key, answer };
      return answer;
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
  openSync: (path, flags, mode) => openSync(path, flags, mode), fchmodSync: (fd, mode) => fchmodSync(fd, mode),
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length), fsyncSync: fd => fsyncSync(fd), closeSync: fd => closeSync(fd),
  renameSync: (from, to) => renameSync(from, to), unlinkSync: path => unlinkSync(path),
};

/**
 * Seals `record` with `key` and writes it to `<home>/token.enc` atomically,
 * mode 0600. Throws when the record or key is refused or a step up to and
 * including the rename fails; such a failure leaves the previous file in
 * place and removes its own temporary file. Once the rename has happened the
 * new file is in place, and the directory sync after it is best effort: its
 * failure does not throw.
 */
export async function writeGoogleTokenFile(home: string, record: GoogleTokenRecord, key: string, fs: GoogleTokenFileOperations = NODE_FS): Promise<void> {
  const bytes = Buffer.from(await sealGoogleToken(record, key), "utf8");
  const temporary = join(home, `.${GOOGLE_TOKEN_FILE}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC, 0o600);
  let placed = false;
  try {
    try {
      // The umask can only take bits away; make it exactly 0600 whatever it is.
      fs.fchmodSync(fd, 0o600);
      for (let written = 0; written < bytes.length;) written += fs.writeSync(fd, bytes, written, bytes.length - written);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, join(home, GOOGLE_TOKEN_FILE));
    placed = true;
  } finally {
    if (!placed) try { fs.unlinkSync(temporary); } catch { /* never created or already gone */ }
  }
  // The new file is in place: make the rename durable where the directory allows it.
  try {
    const directory = fs.openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } catch { /* best effort: the file is already replaced */ }
}
