/** The connection marker connect publishes beside the sealed token. The host only reads it; disconnect (#5124) removes it. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const GOOGLE_GENERATION_FILE = "connection-generation";

/**
 * One bounded, nonblocking read, following no link. A missing marker means the
 * stable "legacy" generation for homes connected before markers existed.
 * Unreadable and malformed mean unknown (null); callers must never reuse cached
 * state for an unknown read. Connect writes an invalid marker before replacing
 * a token, so an interrupted publication cannot look like a legacy home.
 */
export function readGoogleGeneration(home: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(join(home, GOOGLE_GENERATION_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size !== 33) return null;
    const bytes = Buffer.alloc(34);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    const value = bytes.subarray(0, size).toString("utf8");
    return /^[a-f0-9]{32}\n$/.test(value) ? value.slice(0, -1) : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "legacy" : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
