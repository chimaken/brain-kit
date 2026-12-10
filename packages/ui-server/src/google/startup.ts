import type { createGoogleStateWrites } from "./state-writes.js";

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
 * write whose record was unreadable, settled as stored (#5592). */
export async function initializeGoogleWrites(
  state: ReturnType<typeof createGoogleStateWrites>,
  report: (message: string) => void,
  clearOldAllowances: () => Promise<void> = async () => {},
) {
  let ready = false,
    closed = false,
    delay = 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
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
      await state.pruneExpiredInverses(Date.now());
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
  return {
    ready: () => ready,
    close: () => {
      closed = true;
      ready = false;
      clearTimeout(timer);
    },
  };
}
