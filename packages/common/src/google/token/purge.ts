/**
 * Emptying a Google home on disconnect (#5124; plan §10, "Disconnect,
 * revocation and where Google data lives"): the token file first, so nothing
 * can use the grant once this starts, then everything else connect and the
 * session leave in it: the connection generation, a pending remote connect
 * attempt, a recorded revocation, and any temporary file an interrupted write
 * left behind. Only those names are touched; the directory itself and any
 * other entry stay. Nothing here follows a link: a link in the home is
 * removed as itself.
 *
 * The kept disconnect (`disconnect.json`, `./disconnect-intent.ts`, #5571) is
 * never one of them: it keeps Google closed after the purge and after a
 * restart, until a completed connect removes it.
 */
import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_TOKEN_FILE } from "./envelope.js";
import { GOOGLE_GENERATION_FILE } from "./generation.js";
import { GOOGLE_REVOCATION_FILE } from "./revocation.js";

/** A pending `connect --remote` attempt, sealed with the home's key (written by core's connect). */
export const GOOGLE_PENDING_FILE = "connect.enc";
/** What disconnect removes, in this order: the credential first. */
export const GOOGLE_HOME_FILES = Object.freeze([
  GOOGLE_TOKEN_FILE,
  GOOGLE_PENDING_FILE,
  GOOGLE_GENERATION_FILE,
  GOOGLE_REVOCATION_FILE,
] as const);
/** Temporary files the token, generation, revocation, disconnect and connect writes use, and a claimed connect attempt. */
const LEFTOVER =
  /^\.(?:token\.enc\.[a-f0-9]{16}\.tmp|connect-[a-f0-9]{24}\.(?:tmp|used)|generation-[a-f0-9]{24}\.tmp|revocation-[a-f0-9]{24}\.tmp|disconnect-[a-f0-9]{24}\.tmp)$/;

export interface GoogleHomePurge {
  /** Whether the token file is gone: removed now, or absent already. */
  token: "removed" | "absent" | "failed";
  /** Every name removed, in order. */
  removed: string[];
  /** Every name that could not be removed, with its error code only. */
  failed: { name: string; code: string }[];
}

/** The names `purgeGoogleHome` would remove from `home` now, in its order. Never throws: an unreadable home lists none. */
export function googleHomePurgeNames(home: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(home);
  } catch {
    return [];
  }
  return [
    ...GOOGLE_HOME_FILES.filter((name) => entries.includes(name)),
    ...entries.filter((name) => LEFTOVER.test(name)).sort(),
  ];
}

/** Removes the home's Google files. Never throws: what failed is listed. */
export function purgeGoogleHome(home: string): GoogleHomePurge {
  const removed: string[] = [],
    failed: { name: string; code: string }[] = [];
  let token: GoogleHomePurge["token"] = "absent";
  const remove = (name: string) => {
    try {
      unlinkSync(join(home, name));
      removed.push(name);
      return "removed" as const;
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException).code ?? "unknown");
      if (code === "ENOENT") return "absent" as const;
      failed.push({ name, code });
      return "failed" as const;
    }
  };
  for (const name of GOOGLE_HOME_FILES) {
    const outcome = remove(name);
    if (name === GOOGLE_TOKEN_FILE) token = outcome;
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(home);
  } catch (error) {
    const code = String((error as NodeJS.ErrnoException).code ?? "unknown");
    if (code !== "ENOENT") failed.push({ name: ".", code });
  }
  for (const name of entries.sort()) if (LEFTOVER.test(name)) remove(name);
  return { token, removed, failed };
}
