/**
 * Loaded with `node --import` into the installed Vitest's file listing by
 * `startBrowserSpecListing` (scripts/browser-input-closure.ts, #5808). It
 * writes the listing's exit code to the path in `BRAIN_LISTING_STATUS`, renamed
 * into place so it is never read half written, because the planner waits for
 * the listing on a thread that runs no event loop. Only this process records:
 * the variable is removed before Vitest starts, so no child process or worker
 * thread it starts can write the code, and a worker thread never registers.
 */
import { renameSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

const status = process.env.BRAIN_LISTING_STATUS;
delete process.env.BRAIN_LISTING_STATUS;
if (status && isMainThread)
  process.on("exit", (code) => {
    writeFileSync(`${status}.tmp`, String(code));
    renameSync(`${status}.tmp`, status);
  });
