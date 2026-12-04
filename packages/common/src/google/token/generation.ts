/** The connection marker connect publishes beside the sealed token. The host only reads it. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const GOOGLE_GENERATION_FILE = "connection-generation";

/**
 * One bounded, nonblocking read, following no link. Missing (including a home
 * that never had a marker), unreadable and malformed all mean unknown. Callers
 * must give each unknown read a fresh identity, never reuse cached state for it.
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
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
