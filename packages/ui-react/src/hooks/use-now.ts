import { useEffect, useState } from "react";

/** Every subscribed setter, with the cadence it asked for and when it last ticked. */
const listeners = new Map<(now: number) => void, { intervalMs: number; last: number }>();
let ticker: ReturnType<typeof setInterval> | null = null;
let tickMs = 0;

/** The shared interval runs at the finest cadence any subscriber asked for (#5264). */
function retune() {
  const finest = Math.min(...[...listeners.values()].map((l) => l.intervalMs));
  if (ticker && tickMs === finest) return;
  if (ticker) clearInterval(ticker);
  ticker = null;
  if (!Number.isFinite(finest)) return;
  tickMs = finest;
  ticker = setInterval(() => {
    const t = Date.now();
    for (const [listener, cadence] of listeners) {
      // A coarser subscriber ticks once its own interval has passed, on the
      // shared beat; half a beat of slack absorbs the timer's jitter.
      if (t - cadence.last < cadence.intervalMs - tickMs / 2) continue;
      cadence.last = t;
      listener(t);
    }
  }, finest);
}

/**
 * A ticking `Date.now()` for live elapsed labels. Every consumer shares a
 * single setInterval, running at the finest cadence any mounted consumer
 * asked for and torn down with the last, so a screen full of running rows
 * costs one timer and all their labels tick in the same frame. A consumer
 * that asked for a coarser cadence still ticks at its own.
 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    listeners.set(setNow, { intervalMs, last: Date.now() });
    retune();
    return () => {
      listeners.delete(setNow);
      retune();
    };
  }, [intervalMs]);
  return now;
}
