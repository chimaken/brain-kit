import { cancelled } from "./request.js";

export class Limit {
  private active = 0;
  private waiting = new Set<() => void>();
  constructor(private readonly capacity: number) {}

  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw cancelled();
    if (this.active < this.capacity) this.active++;
    else
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          this.waiting.delete(admit);
          reject(cancelled());
        };
        const admit = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
        this.waiting.add(admit);
        signal.addEventListener("abort", abort, { once: true });
      });
    try {
      if (signal.aborted) throw cancelled();
      return await work();
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.active--;
    }
  }
  get idle() {
    return this.active === 0;
  }
}
const accounts = new Map<string, { read: Limit; write: Limit }>();
export async function accountCall<T>(
  account: string,
  effect: "read" | "write",
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const limits = accounts.get(account) ?? { read: new Limit(4), write: new Limit(1) };
  accounts.set(account, limits);
  try {
    return await limits[effect].run(signal, work);
  } finally {
    if (accounts.get(account) === limits && limits.read.idle && limits.write.idle)
      accounts.delete(account);
  }
}
