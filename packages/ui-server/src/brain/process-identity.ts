/**
 * Process identity and liveness checks via `/proc/<pid>/stat`, kept in a
 * zero-dependency leaf so SQLite write workers do not pull in governance or
 * schema modules just to read `SELF` or check `processAlive`.
 */
import { readFileSync } from "node:fs";

/** The `starttime` field of `/proc/<pid>/stat`, which tells a reused pid apart from the one that wrote a row. */
export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is parenthesised and may hold spaces; fields follow the last ")".
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** Whether the process that wrote a row is still the one running under its pid. */
export function processAlive(pid: number, start: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const now = processStart(pid);
  // Without procfs a live pid is the best evidence there is.
  return now === null || now === start;
}

export const SELF = { pid: process.pid, start: processStart(process.pid) ?? "" };
