import { useEffect, useState } from "react";

/** Every subscribed setter, with the cadence it asked for and when it ticks next. */
const listeners = new Map<(now: number) => void, { intervalMs: number; next: number }>();
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * One shared timer, set for the earliest consumer due (#5264). Each consumer
 * keeps its own schedule: one that joins or leaves never restarts another's,
 * and a beat that fires late is followed by the next on schedule. Beats fall
 * on whole multiples of a consumer's cadence, so consumers of one cadence
 * tick together in one wake-up, whenever each mounted. After the wall clock
 * steps back, each consumer ticks on the next wake-up and rejoins its grid.
 */
const nextBeat = (intervalMs: number, after: number) => (Math.floor(after / intervalMs) + 1) * intervalMs;
function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (listeners.size === 0) return;
  const due = Math.min(...[...listeners.values()].map((l) => l.next));
  timer = setTimeout(tick, Math.max(0, due - Date.now()));
}

function tick() {
  timer = null;
  const t = Date.now();
  for (const [listener, cadence] of listeners) {
    // A beat a whole cadence or more ahead means the wall clock stepped back
    // (#5475): the consumer is due now, or it would wait out the whole step.
    if (cadence.next > t && cadence.next - t < cadence.intervalMs) continue;
    // The next beat stays on the cadence's grid; one missed whole is not owed.
    cadence.next = nextBeat(cadence.intervalMs, t);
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
    listeners.set(setNow, { intervalMs, next: nextBeat(intervalMs, Date.now()) });
    schedule();
    return () => {
      listeners.delete(setNow);
      schedule();
    };
  }, [intervalMs]);
  return now;
}
