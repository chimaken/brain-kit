/**
 * The politeness layer is the part of this package with an outside party, so
 * it is the part that has to be provably right. Nothing here touches the
 * network: the rate limiter takes an injected clock, and the robots cache
 * takes an injected fetcher.
 */
import { describe, expect, test } from "bun:test";

import { RateLimiter, hostOf, type RateLimiterClock } from "../src/politeness/rate-limit.js";
import { RobotsCache, RobotsDisallowedError } from "../src/politeness/robots.js";

/** A clock that never really sleeps, and records what it was asked to wait. */
function fakeClock(): RateLimiterClock & { waits: number[]; time: number } {
  const clock = {
    time: 1_000_000,
    waits: [] as number[],
    now() {
      return clock.time;
    },
    async sleep(ms: number) {
      clock.waits.push(ms);
      clock.time += ms;
    },
  };
  return clock;
}

describe("RateLimiter", () => {
  test("cancelling a sleeping acquisition releases its successor without recording a request", async () => {
    const controller = new AbortController();
    const clock = fakeClock();
    let waiting!: () => void;
    const asleep = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    clock.sleep = async () => {
      waiting();
      await new Promise(() => {});
    };
    const limiter = new RateLimiter({ clock });
    await limiter.acquire("a.example", 1000);
    const cancelled = limiter.acquire("a.example", 1000, controller.signal);
    await asleep;
    controller.abort(new Error("fixture cancellation"));
    await expect(cancelled).rejects.toThrow("fixture cancellation");
    clock.time += 1000;
    await limiter.acquire("a.example", 1000);
    expect(clock.waits).toEqual([]);
  });

  test("cancelling a queued acquisition never lets its successor overtake the preceding request", async () => {
    let now = 0;
    const pending: Array<() => void> = [];
    const limiter = new RateLimiter({
      clock: { now: () => now, sleep: () => new Promise<void>((resolve) => pending.push(resolve)) },
    });
    await limiter.acquire("a.example", 1000);
    const grants: string[] = [];
    const before = limiter.acquire("a.example", 1000).then(() => grants.push("before"));
    const controller = new AbortController();
    const cancelled = limiter.acquire("a.example", 1000, controller.signal);
    const after = limiter.acquire("a.example", 1000).then(() => grants.push("after"));
    controller.abort(new Error("fixture cancellation"));
    await expect(cancelled).rejects.toThrow("fixture cancellation");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending).toHaveLength(1);
    expect(grants).toEqual([]);
    now = 1000;
    pending.shift()!();
    await before;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending).toHaveLength(1);
    expect(grants).toEqual(["before"]);
    now = 2000;
    pending.shift()!();
    await after;
    expect(grants).toEqual(["before", "after"]);
  });

  test("spaces requests to one host and leaves other hosts alone", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    expect(clock.waits).toEqual([]); // first request never waits

    await limiter.acquire("b.example");
    expect(clock.waits).toEqual([]); // a different host is unaffected

    await limiter.acquire("a.example");
    expect(clock.waits).toEqual([1000]);
  });

  test("waits only the remaining time, not the full delay", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    clock.time += 600; // 600ms of real work happened in between
    await limiter.acquire("a.example");

    expect(clock.waits).toEqual([400]);
  });

  test("a per-call delay raises the floor but never lowers it", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    await limiter.acquire("a.example", 5000); // crawl-delay style override
    expect(clock.waits).toEqual([5000]);

    clock.waits.length = 0;
    await limiter.acquire("a.example", 10); // below the default
    expect(clock.waits).toEqual([1000]); // the default still applies
  });

  /**
   * Run concurrent acquisitions against a clock that only moves when the test
   * moves it, and report the instant each one was granted, in grant order.
   * `first` is acquired (and awaited) at t=0 before the concurrent callers
   * start, so they all arrive while its slot is the most recent one.
   */
  async function grantTimes(
    limiter: (clock: RateLimiterClock) => RateLimiter,
    first: number | undefined,
    concurrent: Array<number | undefined>,
  ): Promise<number[]> {
    let now = 0;
    const pending: Array<{ at: number; wake: () => void }> = [];
    const clock: RateLimiterClock = {
      now: () => now,
      sleep: (ms) => new Promise<void>((resolve) => pending.push({ at: now + ms, wake: resolve })),
    };
    const subject = limiter(clock);
    const acquiredAt: number[] = [];

    await subject.acquire("a.example", first);
    acquiredAt.push(now);

    const callers = concurrent.map((delayMs) =>
      subject.acquire("a.example", delayMs).then(() => acquiredAt.push(now)),
    );

    // Let every caller that can be granted without a wait go, then run the
    // fake clock forward to each scheduled wake-up in turn. `setImmediate`
    // runs after the whole microtask queue, so no promise hop is left pending.
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    await settle();
    for (let step = 0; step < 20 && pending.length > 0; step++) {
      pending.sort((a, b) => a.at - b.at);
      const next = pending.shift()!;
      now = Math.max(now, next.at);
      next.wake();
      await settle();
    }
    await Promise.all(callers);
    return acquiredAt;
  }

  test("CONCURRENT callers to one host are spaced, not woken together", async () => {
    // brain-kit#33 measured the burst this pins against: `acquire` used to read
    // `lastStart`, await, and only then claim the slot, so two callers that
    // arrived before either had claimed it computed the same wait and fired
    // together. Every other test in this describe acquires SEQUENTIALLY, which
    // is the one case that bug cannot show up in.
    const acquiredAt = await grantTimes((clock) => new RateLimiter({ clock }), 1000, [1000, 1000]);
    expect(acquiredAt).toEqual([0, 1000, 2000]);
  });

  test("three concurrent callers are each spaced by the default delay", async () => {
    const acquiredAt = await grantTimes(
      (clock) => new RateLimiter({ defaultDelayMs: 1000, clock }),
      undefined,
      [undefined, undefined, undefined],
    );
    expect(acquiredAt).toEqual([0, 1000, 2000, 3000]);
  });

  test("a Crawl-delay override on one concurrent call pushes the caller after it back", async () => {
    // The override spaces its own call by the larger value (3000, not the
    // default 1000), and the caller queued behind it is spaced from that later
    // slot rather than from the one before it.
    const acquiredAt = await grantTimes(
      (clock) => new RateLimiter({ defaultDelayMs: 1000, clock }),
      undefined,
      [undefined, 3000, undefined],
    );
    expect(acquiredAt).toEqual([0, 1000, 4000, 5000]);
  });

  test("a zero-delay call goes straight through without breaking the queue", async () => {
    // With no default, a call without a Crawl-delay is granted at once, but the
    // delayed callers either side of it are still spaced from each other.
    const acquiredAt = await grantTimes(
      (clock) => new RateLimiter({ clock }),
      undefined,
      [1000, 0, 1000],
    );
    expect(acquiredAt).toEqual([0, 0, 1000, 2000]);
  });

  test("after an idle gap the next slot is claimed at now, not in the past", async () => {
    // The host was last hit long ago, so the first caller goes straight
    // through — but its slot must be recorded as NOW, or the caller behind it
    // would be spaced from a stale instant and fire at once.
    const clock = fakeClock();
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    clock.time += 5000;
    await limiter.acquire("a.example");
    await limiter.acquire("a.example");

    expect(clock.waits).toEqual([1000]);
  });

  test("a timer that fires late does not let the next caller in early", async () => {
    // The spacing is measured from when the previous request was actually
    // granted. A limiter that recorded the SCHEDULED wake-up instead would see
    // the overshoot as time already served and let the third call straight
    // through.
    const clock = fakeClock();
    clock.sleep = async (ms: number) => {
      clock.waits.push(ms);
      clock.time += ms + 1500; // the event loop was busy
    };
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    await limiter.acquire("a.example");
    await limiter.acquire("a.example");

    expect(clock.waits).toEqual([1000, 1000]);
  });

  test("a request made while a caller sleeps restarts that caller's wait", async () => {
    // A zero-delay call hits the host at t=500 while a caller with a 1000 ms
    // delay is asleep until t=1000. That caller's delay is measured from the
    // most recent request, so it goes back to sleep until t=1500.
    let now = 0;
    const pending: Array<{ at: number; wake: () => void }> = [];
    const clock: RateLimiterClock = {
      now: () => now,
      sleep: (ms) => new Promise<void>((resolve) => pending.push({ at: now + ms, wake: resolve })),
    };
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    const limiter = new RateLimiter({ clock });

    await limiter.acquire("a.example", 1000);
    let grantedAt: number | undefined;
    const delayed = limiter.acquire("a.example", 1000).then(() => (grantedAt = now));
    await settle();

    now = 500;
    await limiter.acquire("a.example");

    const first = pending.shift()!;
    expect(first.at).toBe(1000);
    now = first.at;
    first.wake();
    await settle();
    expect(grantedAt).toBeUndefined();

    const second = pending.shift()!;
    expect(second.at).toBe(1500);
    now = second.at;
    second.wake();
    await delayed;
    expect(grantedAt).toBe(1500);
  });

  test("a delay that is not a finite number is ignored, and does not wedge the host's queue", async () => {
    // `NaN` never compares >= anything, so a limiter that took it at face
    // value would sleep forever and hold every later caller for the host
    // behind it. A non-finite delay carries no spacing to honour; the default
    // still applies.
    let sleeps = 0;
    const clock = fakeClock();
    const realSleep = clock.sleep;
    clock.sleep = async (ms: number) => {
      if (++sleeps > 50) throw new Error(`still sleeping after ${sleeps} sleeps (last: ${ms} ms)`);
      await realSleep(ms);
    };
    const limiter = new RateLimiter({ defaultDelayMs: 1000, clock });

    await limiter.acquire("a.example");
    await limiter.acquire("a.example", Number.NaN);
    await limiter.acquire("a.example", Number.POSITIVE_INFINITY);
    await limiter.acquire("a.example", 2000);

    expect(clock.waits).toEqual([1000, 1000, 2000]);

    // A non-finite DEFAULT is no default: the limiter still grants, and a
    // later per-call delay is honoured.
    for (const defaultDelayMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const broken = new RateLimiter({ defaultDelayMs, clock });
      clock.waits.length = 0;
      await broken.acquire("c.example");
      await broken.acquire("c.example");
      await broken.acquire("c.example", 500);
      expect(`${defaultDelayMs}: ${clock.waits.join(",")}`).toBe(`${defaultDelayMs}: 500`);
    }

    // A finite delay longer than a timer can wait is waited out as far as a
    // timer can, once, not re-slept on every 1 ms overflow.
    const long = new RateLimiter({ clock });
    clock.waits.length = 0;
    await long.acquire("d.example");
    await long.acquire("d.example", 1e308);
    expect(clock.waits).toEqual([2_147_483_647]);

    // And with no default to fall back on, a non-finite delay is no delay.
    const bare = new RateLimiter({ clock });
    clock.waits.length = 0;
    await bare.acquire("b.example");
    await bare.acquire("b.example", Number.NaN);
    await bare.acquire("b.example", Number.POSITIVE_INFINITY);
    expect(clock.waits).toEqual([]);
  });

  test("two limiters do not throttle each other", async () => {
    // The regression this class exists for: the version it replaces kept its
    // clock in a module-level Map shared by every caller in the process.
    const clock = fakeClock();
    const one = new RateLimiter({ defaultDelayMs: 1000, clock });
    const two = new RateLimiter({ defaultDelayMs: 1000, clock });

    await one.acquire("a.example");
    await two.acquire("a.example");

    expect(clock.waits).toEqual([]);
  });

  test("hostOf extracts a hostname and tolerates junk", () => {
    expect(hostOf("https://example.com/a/b?c=d")).toBe("example.com");
    expect(hostOf("not a url")).toBe("not a url");
  });
});

const ROBOTS = `
User-agent: *
Disallow: /private
Allow: /private/public-bit
Crawl-delay: 3

User-agent: brain-scrape
Disallow: /just-for-us
`;

function cache(
  responses: Record<string, { status: number; body: string }>,
  counter?: { calls: string[] },
) {
  return new RobotsCache({
    async fetcher(url) {
      counter?.calls.push(url);
      return responses[url] ?? { status: 404, body: "" };
    },
  });
}

describe("RobotsCache", () => {
  test("honours Disallow, the Allow override, and per-agent groups", async () => {
    const robots = cache({
      "https://example.com/robots.txt": { status: 200, body: ROBOTS },
    });
    const rules = await robots.forUrl("https://example.com/anything");

    expect(rules.loaded).toBe(true);
    expect(rules.isAllowed("https://example.com/private/x", "some-bot")).toBe(false);
    expect(rules.isAllowed("https://example.com/private/public-bit", "some-bot")).toBe(true);
    // Our own group replaces the wildcard group rather than adding to it.
    expect(rules.isAllowed("https://example.com/private/x", "brain-scrape")).toBe(true);
    expect(rules.isAllowed("https://example.com/just-for-us", "brain-scrape")).toBe(false);
  });

  test("reads Crawl-delay in milliseconds", async () => {
    const robots = cache({
      "https://example.com/robots.txt": { status: 200, body: ROBOTS },
    });
    const rules = await robots.forUrl("https://example.com/");
    expect(rules.crawlDelayMs("some-bot")).toBe(3000);
    expect(rules.crawlDelayMs("brain-scrape")).toBeUndefined();
  });

  test("reports a Crawl-delay no crawler could follow as it is, not as absent", async () => {
    // Dropping it would read as "no spacing asked for"; it is the opposite.
    for (const value of ["Infinity", "1e306"]) {
      const robots = cache({
        "https://example.com/robots.txt": {
          status: 200,
          body: `User-agent: *\nCrawl-delay: ${value}\n`,
        },
      });
      const rules = await robots.forUrl("https://example.com/");
      expect(`${value}: ${rules.crawlDelayMs("some-bot")}`).toBe(`${value}: Infinity`);
    }
  });

  test("fetches robots.txt once per origin, even under concurrency", async () => {
    const counter = { calls: [] as string[] };
    const robots = cache(
      { "https://example.com/robots.txt": { status: 200, body: ROBOTS } },
      counter,
    );

    await Promise.all([
      robots.forUrl("https://example.com/a"),
      robots.forUrl("https://example.com/b"),
      robots.forUrl("https://example.com/c"),
    ]);
    await robots.forUrl("https://example.com/d");

    expect(counter.calls).toEqual(["https://example.com/robots.txt"]);
  });

  test("a 404, a 5xx and a thrown fetch all mean no rules, not no access", async () => {
    // Treating an outage as a blanket Disallow would make an unrelated
    // failure look like a policy decision.
    const missing = await cache({}).forUrl("https://example.com/x");
    expect(missing.loaded).toBe(false);
    expect(missing.isAllowed("https://example.com/x", "brain-scrape")).toBe(true);

    const broken = await cache({
      "https://example.com/robots.txt": { status: 503, body: "" },
    }).forUrl("https://example.com/x");
    expect(broken.isAllowed("https://example.com/x", "brain-scrape")).toBe(true);

    const throwing = new RobotsCache({
      async fetcher() {
        throw new Error("network down");
      },
    });
    const rules = await throwing.forUrl("https://example.com/x");
    expect(rules.isAllowed("https://example.com/x", "brain-scrape")).toBe(true);
  });

  test("an unparseable URL is allowed rather than crashing the run", async () => {
    const rules = await cache({}).forUrl("not a url");
    expect(rules.isAllowed("not a url", "brain-scrape")).toBe(true);
  });
});

describe("RobotsDisallowedError", () => {
  test("names the URL, the agent, and the way out", () => {
    const err = new RobotsDisallowedError("https://example.com/private", "brain-scrape");
    expect(err.message).toContain("https://example.com/private");
    expect(err.message).toContain("brain-scrape");
    expect(err.message).toContain("allowDisallowed");
  });
});

describe("RobotsCache lifetime", () => {
  const HOUR = 60 * 60 * 1000;
  const DISALLOW_ALL = "User-agent: *\nDisallow: /\n";
  function timed(
    answers: Array<{ status: number; body: string } | Error>,
    options: Record<string, number> = {},
  ) {
    const clock = { now: 0 };
    const calls: string[] = [];
    const robots = new RobotsCache({
      ...options,
      now: () => clock.now,
      async fetcher(url) {
        calls.push(url);
        const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    return { robots, clock, calls };
  }

  test("a successful load is served for 24 hours and fetched again after", async () => {
    const { robots, clock, calls } = timed([
      { status: 200, body: ROBOTS },
      { status: 200, body: DISALLOW_ALL },
    ]);
    expect(
      (await robots.forUrl("https://example.com/a")).isAllowed(
        "https://example.com/a",
        "brain-scrape",
      ),
    ).toBe(true);
    clock.now = 24 * HOUR - 1;
    await robots.forUrl("https://example.com/b");
    expect(calls).toHaveLength(1);
    clock.now = 24 * HOUR;
    const reloaded = await robots.forUrl("https://example.com/c");
    expect(calls).toHaveLength(2);
    expect(reloaded.isAllowed("https://example.com/c", "brain-scrape")).toBe(false);
  });

  for (const [name, failure] of [
    ["a thrown fetch", new Error("network down")],
    ["a 503", { status: 503, body: "" }],
  ] as const) {
    test(`${name} is fetched again after five minutes, and a Disallow it then serves is enforced`, async () => {
      const { robots, clock, calls } = timed([failure, { status: 200, body: DISALLOW_ALL }]);
      const first = await robots.forUrl("https://example.com/x");
      expect(first).toMatchObject({ loaded: false });
      clock.now = 5 * 60 * 1000 - 1;
      await robots.forUrl("https://example.com/x");
      expect(calls).toHaveLength(1);
      clock.now = 5 * 60 * 1000;
      const second = await robots.forUrl("https://example.com/x");
      expect(calls).toHaveLength(2);
      expect(second.isAllowed("https://example.com/x", "brain-scrape")).toBe(false);
    });
  }

  test("a 404 is a definite answer and is not fetched again before 24 hours", async () => {
    const { robots, clock, calls } = timed([
      { status: 404, body: "" },
      { status: 200, body: DISALLOW_ALL },
    ]);
    await robots.forUrl("https://example.com/x");
    clock.now = 24 * HOUR - 1;
    expect(
      (await robots.forUrl("https://example.com/x")).isAllowed(
        "https://example.com/x",
        "brain-scrape",
      ),
    ).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("concurrent callers share one fetch, for a new origin and for a reload after expiry", async () => {
    const { robots, clock, calls } = timed([{ status: 200, body: ROBOTS }]);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => robots.forUrl(`https://example.com/${i}`)),
    );
    expect(calls).toHaveLength(1);
    clock.now = 24 * HOUR;
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => robots.forUrl(`https://example.com/${i}`)),
    );
    expect(calls).toHaveLength(2);
  });

  test("past maxEntries the least recently used origin is dropped", async () => {
    const { robots, calls } = timed([{ status: 200, body: ROBOTS }], { maxEntries: 2 });
    const held = () => (robots as unknown as { rules: Map<string, unknown> }).rules.size;
    for (const origin of ["https://a.example", "https://b.example", "https://c.example"]) {
      await robots.forUrl(`${origin}/x`);
      expect(held()).toBeLessThanOrEqual(2);
    }
    await robots.forUrl("https://a.example/x");
    expect(held()).toBeLessThanOrEqual(2);
    expect(calls).toEqual([
      "https://a.example/robots.txt",
      "https://b.example/robots.txt",
      "https://c.example/robots.txt",
      "https://a.example/robots.txt",
    ]);
  });

  test("a hit keeps its origin from being the least recently used", async () => {
    const { robots, calls } = timed([{ status: 200, body: ROBOTS }], { maxEntries: 2 });
    await robots.forUrl("https://a.example/x");
    await robots.forUrl("https://b.example/x");
    await robots.forUrl("https://a.example/y");
    await robots.forUrl("https://c.example/x");
    await robots.forUrl("https://a.example/z");
    expect(calls).toEqual([
      "https://a.example/robots.txt",
      "https://b.example/robots.txt",
      "https://c.example/robots.txt",
    ]);
  });
});
