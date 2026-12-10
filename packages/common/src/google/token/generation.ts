/** The connection marker connect publishes beside the sealed token. The host only reads it; disconnect (#5124) removes it. */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const GOOGLE_GENERATION_FILE = "connection-generation";

/**
 * What connect writes into the marker before it replaces the token, and
 * keeps there until it publishes the new connection (#5594).
 */
export const GOOGLE_CONNECTING_MARKER = "connecting";

/** A generation: 32 hexadecimal digits and a newline. Nothing longer is read. */
const MARKER_MAX_BYTES = 33;

/**
 * The marker's text, from one bounded, nonblocking read that follows no
 * link: `absent` when there is none, `unknown` when it cannot be read or is
 * not a small regular file.
 */
function markerText(
  home: string,
): { kind: "absent" } | { kind: "unknown" } | { kind: "text"; text: string } {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(home, GOOGLE_GENERATION_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MARKER_MAX_BYTES) return { kind: "unknown" };
    const bytes = Buffer.alloc(MARKER_MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    return { kind: "text", text: bytes.subarray(0, size).toString("utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unknown" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A missing marker means the stable "legacy" generation for homes connected
 * before markers existed. Unreadable and malformed mean unknown (null);
 * callers must never reuse cached state for an unknown read. Connect writes
 * an invalid marker before replacing a token, so an interrupted publication
 * cannot look like a legacy home.
 */
export function readGoogleGeneration(home: string): string | null {
  const marker = markerText(home);
  if (marker.kind === "absent") return "legacy";
  return marker.kind === "text" && /^[a-f0-9]{32}\n$/.test(marker.text)
    ? marker.text.slice(0, -1)
    : null;
}

/**
 * Whether a connect started replacing the token and has not published its
 * connection (#5594): the marker is exactly the `connecting` one. Google
 * stays closed while it is, whichever grant the token file holds, until a
 * connect completes. Only that marker: a missing one is legacy, and an
 * unreadable or otherwise malformed one is unknown, which only disables
 * cached state (`readGoogleGeneration`).
 */
export function googleConnectIncomplete(home: string): boolean {
  const marker = markerText(home);
  return marker.kind === "text" && marker.text === `${GOOGLE_CONNECTING_MARKER}\n`;
}
