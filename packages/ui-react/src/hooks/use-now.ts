import { useEffect, useState } from "react";

/** Every subscribed setter, with the cadence it asked for, when it ticks next and the reading it shows. */
interface Cadence {
  intervalMs: number;
  next: number;
  shown: number;
}
const listeners = new Map<(now: number) => void, Cadence>();
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * One shared timer, set for the earliest consumer due (#5264). Each consumer
 * keeps its own schedule: one that joins or leaves never restarts another's,
 * and a beat that fires late is followed by the next on schedule. Beats fall
 * on whole multiples of a consumer's cadence, so consumers of one cadence
 * tick together in one wake-up, whenever each mounted.
 */
const nextBeat = (intervalMs: number, after: number) =>
  (Math.floor(after / intervalMs) + 1) * intervalMs;
/**
 * When a consumer is due: at its next beat, or at once when the clock reads
 * earlier than the time it shows. The wall clock stepped back (#5475), and
 * its beats, taken before the step, would wait the whole step out.
 */
const due = (cadence: Cadence, t: number) => (t < cadence.shown ? t : cadence.next);
function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (listeners.size === 0) return;
  const t = Date.now();
  const at = Math.min(...[...listeners.values()].map((l) => due(l, t)));
  timer = setTimeout(tick, Math.max(0, at - t));
}

function tick() {
  timer = null;
  const t = Date.now();
  for (const [listener, cadence] of listeners) {
    if (due(cadence, t) > t) continue;
    // The next beat stays on the cadence's grid; one missed whole is not owed.
    cadence.next = nextBeat(cadence.intervalMs, t);
    cadence.shown = t;
    listener(t);
  }
  schedule();
}

/**
 * A ticking `Date.now()` for live elapsed labels. Every consumer shares a
 * single timer, set for whichever consumer is due first and gone with the
 * last, so a screen full of running rows costs one timer and labels due
 * together tick in the same frame. Each consumer ticks at the cadence it
 * asked for, whatever the others asked for.
 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = Date.now();
    listeners.set(setNow, { intervalMs, next: nextBeat(intervalMs, t), shown: t });
    schedule();
    return () => {
      listeners.delete(setNow);
      schedule();
    };
  }, [intervalMs]);
  return now;
}
