import type { Every } from "../cron/scratch-prune.js";
import type { createGoogleStateWrites } from "./state-writes.js";

/** How often a running host prunes expired inverses (plan §7, "pruned hourly"; #5128). */
const GOOGLE_INVERSE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** The host log's line for an interrupted write whose record was unreadable (#5592). */
const unreadableSettlement = (id: string) =>
  `Google writes: interrupted Gmail write ${id} has an unreadable record; it was settled unknown with its record kept as stored.`;

/** Failed startup cleanup restricts only Google writes. Mechanical recovery is
 * retried with capped backoff; the owner's host log retains each cause. It
 * clears send locks, settles every write a stopped process left (#5520, #5577), then
 * prunes expired inverses, all before writes are ready: no write of this
 * process can have a row the settlement touches, and an expired one is
 * settled before the prune, which keeps it (#5577). The host log gets one line
 * with the count settled, when there is one, and one line with the id of each
 * write whose record was unreadable, settled as stored (#5592).
 *
 * A running host prunes again every hour (#5128), so an expired inverse and
 * its snapshot are gone within an hour of their expiry however long the host
 * runs; an `unknown` one stays until disconnect (#5577), and the row of a
 * write or an undo still in flight (`prepared`, `undoing`) until it settles,
 * each with its snapshot (`pruneExpiredInverses`). No hourly pass runs
 * before start-up has settled what a stopped process left, so the prune never
 * reaches a row before its settlement keeps it. A failed pass restricts
 * nothing: an expired inverse never executes. It is logged, and the next pass
 * tries again. `every` and `now` are the scheduler and clock, a test's own. */
export async function initializeGoogleWrites(
  state: ReturnType<typeof createGoogleStateWrites>,
  report: (message: string) => void,
  clearOldAllowances: () => Promise<void> = async () => {},
  options: { every?: Every; now?: () => number } = {},
) {
  const now = options.now ?? Date.now;
  let ready = false,
    closed = false,
    delay = 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void> | undefined;
  const initialize = async () => {
    try {
      await clearOldAllowances();
      await state.clearSendLocksAtHostStart();
      const { settled, unreadable } = await state.settleInterruptedInversesAtHostStart();
      if (settled > 0) {
        try {
          report(
            `Google writes: host start settled ${settled} interrupted Gmail ${settled === 1 ? "write" : "writes"} as unknown.`,
          );
        } catch {
          /* Logging cannot stop boot/recovery. */
        }
      }
      for (const id of unreadable) {
        try {
          report(unreadableSettlement(id));
        } catch {
          /* Logging cannot stop boot/recovery. */
        }
      }
      await state.pruneExpiredInverses(now());
      ready = !closed;
    } catch (cause) {
      try {
        report(`Google writes unavailable (state_unavailable): ${String(cause)}`);
      } catch {
        /* Logging cannot stop boot/recovery. */
      }
      if (!closed) {
        timer = setTimeout(() => {
          void initialize();
        }, delay);
        timer.unref?.();
        delay = Math.min(30_000, delay * 2);
      }
    }
  };
  await initialize();
  /** One hourly pass; one still running when the next is due is left to finish. Never rejects. */
  const prune = (): Promise<void> => {
    if (closed || !ready) return Promise.resolve();
    pass ??= Promise.resolve()
      .then(() => state.pruneExpiredInverses(now()))
      .then(
        () => undefined,
        (cause: unknown) => {
          try {
            report(
              `Google writes: the hourly prune of expired undo records failed (${String(cause)}); the next pass is in an hour.`,
            );
          } catch {
            /* Logging cannot stop the next pass. */
          }
        },
      )
      .finally(() => {
        pass = undefined;
      });
    return pass;
  };
  const every: Every =
    options.every ??
    ((check, ms) => {
      const interval = setInterval(check, ms);
      // A closed test app must not be kept alive by it.
      interval.unref?.();
      return () => clearInterval(interval);
    });
  // The check answers with its pass, so a caller can wait for it.
  const cancel = every(() => prune(), GOOGLE_INVERSE_PRUNE_INTERVAL_MS);
  return {
    ready: () => ready,
    close: () => {
      closed = true;
      ready = false;
      clearTimeout(timer);
      cancel();
    },
  };
}
