/**
 * Browser lifecycle for the scraper: crash recovery, and the guard that keeps
 * a dead handle out of the cache.
 *
 * This session was modelled on `@schlessera/brain-render-puppeteer`'s
 * lifecycle but shipped WITHOUT its recovery: a crashed Chrome left the dead
 * handle cached, and every later `load()` failed against it until the process
 * restarted. Copying the shape without the five lines that matter is exactly
 * the kind of thing an untestable seam hides, so the seam came with it.
 */
import { describe, expect, test } from "bun:test";

import { Semaphore } from "../src/browser/semaphore.js";
import { createBrowserSession } from "../src/browser/session.js";

class FakeBrowser {
  private readonly handlers = new Map<string, Array<() => void>>();
  pagesOpened = 0;
  closed = false;
  live = true;

  once(event: string, fn: () => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
  }

  /** What Chrome dying looks like from puppeteer's side. */
  disconnectedHandlers() {
    return [...(this.handlers.get("disconnected") ?? [])];
  }

  crash() {
    this.live = false;
    for (const fn of this.handlers.get("disconnected") ?? []) fn();
    this.handlers.delete("disconnected");
  }

  async newPage() {
    if (!this.live) throw new Error("Session closed. Most likely the page has been closed.");
    this.pagesOpened++;
    return {
      setUserAgent: async () => {},
      setBypassServiceWorker: async () => {},
      setRequestInterception: async () => {},
      on: () => {},
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
      goto: async () => {},
      waitForSelector: async () => {},
      evaluate: async (fn: () => unknown) => fn(),
      close: async () => {},
    };
  }

  async close() {
    this.closed = true;
  }
}

function launcher() {
  const browsers: FakeBrowser[] = [];
  let failNext: Error | null = null;
  return {
    browsers,
    failOnce(err: Error) {
      failNext = err;
    },
    get count() {
      return browsers.length;
    },
    launch: async () => {
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      const b = new FakeBrowser();
      browsers.push(b);
      return b;
    },
  };
}

const request = { url: "https://example.com/list", extract: () => ["item"] };

describe("crash recovery", () => {
  test("a crashed browser is replaced on the next load", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });

    expect(await session.load(request)).toEqual(["item"]);
    expect(l.count).toBe(1);

    l.browsers[0].crash();

    // Before the fix this threw against the dead handle, forever.
    expect(await session.load(request)).toEqual(["item"]);
    expect(l.count).toBe(2);

    await session.close();
  });

  test("a late crash handler does not discard the browser that replaced it", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });

    await session.load(request);
    const first = l.browsers[0];
    const lateHandlers = first.disconnectedHandlers();
    expect(lateHandlers).toHaveLength(1);
    first.crash();
    await session.load(request);
    expect(l.count).toBe(2);

    // `once` consumes the event. Replay its captured callback explicitly so
    // the late-handler identity guard really runs against the replacement.
    for (const handler of lateHandlers) handler();
    await session.load(request);
    expect(l.count).toBe(2);

    await session.close();
  });
});

describe("a failed launch", () => {
  test("is not cached, so a transient failure does not disable scraping", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });

    l.failOnce(new Error("no chrome"));
    await expect(session.load(request)).rejects.toThrow("no chrome");

    expect(await session.load(request)).toEqual(["item"]);
    expect(l.count).toBe(1);

    await session.close();
  });
});

describe("ordinary lifecycle", () => {
  test("a browser acquired after a timed-out load and close is cleaned up", async () => {
    let finish!: (browser: FakeBrowser) => void;
    const pending = new Promise<FakeBrowser>((resolve) => { finish = resolve; });
    const browser = new FakeBrowser();
    const session = createBrowserSession({ launch: () => pending, pageBudgetMs: 10 });
    await expect(session.load(request)).rejects.toThrow("budget");
    await session.close();
    finish(browser);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(browser.closed).toBe(true);
    expect(browser.pagesOpened).toBe(0);
  });

  test("a page acquired after a timed-out load is closed before it can navigate", async () => {
    let finish!: (page: { close(): Promise<void> }) => void;
    const pending = new Promise<{ close(): Promise<void> }>((resolve) => { finish = resolve; });
    let closes = 0;
    const session = createBrowserSession({ launch: async () => ({ newPage: () => pending, close: async () => {} }), pageBudgetMs: 10 });
    await expect(session.load(request)).rejects.toThrow("budget");
    finish({ close: async () => { closes++; } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closes).toBe(1);
    await session.close();
  });

  test("one browser serves many loads", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });

    for (let i = 0; i < 3; i++) await session.load(request);

    expect(l.count).toBe(1);
    expect(l.browsers[0].pagesOpened).toBe(3);
    await session.close();
  });

  test("close shuts down a browser this session launched", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });
    await session.load(request);
    await session.close();
    expect(l.browsers[0].closed).toBe(true);
  });
});

describe("hardening (#5148, #2498)", () => {
  test("invalid concurrency or maxQueue throws synchronously at construction (#2498)", () => {
    expect(() => createBrowserSession({ concurrency: 0 })).toThrow(/concurrency must be a positive integer/);
    expect(() => createBrowserSession({ concurrency: 1.5 })).toThrow(/concurrency must be a positive integer/);
    expect(() => createBrowserSession({ maxQueue: -1 })).toThrow(/maxQueue must be a non-negative integer/);
    expect(() => createBrowserSession({ maxQueue: 1.5 })).toThrow(/maxQueue must be a non-negative integer/);
  });

  test("a wedged page.close() does not hold semaphore capacity or block the next load", async () => {
    let closeCalls = 0;
    const browser = {
      once: () => {},
      newPage: async () => ({
        setUserAgent: async () => {},
        setBypassServiceWorker: async () => {},
        setRequestInterception: async () => {},
        on: () => {},
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        goto: async () => {},
        waitForSelector: async () => {},
        evaluate: async (fn: () => unknown) => fn(),
        close: () => {
          closeCalls++;
          return new Promise<void>(() => {});
        },
      }),
      close: async () => {},
    };
    const session = createBrowserSession({
      launch: async () => browser,
      concurrency: 1,
      idleCloseMs: 60_000,
    });
    try {
      const first = await Promise.race([
        session.load(request),
        Bun.sleep(300).then(() => "WEDGED_ON_FIRST_LOAD"),
      ]);
      expect(first, "FIRST_LOAD_DOES_NOT_WAIT_FOR_WEDGED_PAGE_CLOSE").toEqual(["item"]);
      const second = await Promise.race([
        session.load(request),
        Bun.sleep(300).then(() => "WEDGED_ON_SECOND_LOAD"),
      ]);
      expect(second, "SECOND_LOAD_PROCEEDS_WITH_RELEASED_SLOT").toEqual(["item"]);
      expect(closeCalls).toBe(2);
    } finally {
      await session.close();
    }
  });

  test("idleTimer calls unref() so an idle session does not hold the event loop open", async () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
    const realSetTimeout = globalThis.setTimeout;
    let unrefCalledForIdle = false;
    Object.defineProperty(globalThis, "setTimeout", {
      configurable: true,
      writable: true,
      value: ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
        const handle = realSetTimeout(fn, ms, ...rest);
        if (ms === 43_210) {
          const origUnref = (handle as { unref?: () => unknown }).unref;
          (handle as { unref?: () => unknown }).unref = () => {
            unrefCalledForIdle = true;
            return origUnref?.call(handle);
          };
        }
        return handle;
      }) as typeof setTimeout,
    });
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 43_210 });
    try {
      await session.load(request);
      expect(unrefCalledForIdle, "IDLE_TIMER_UNREFFED").toBe(true);
    } finally {
      await session.close();
      Object.defineProperty(globalThis, "setTimeout", desc);
    }
  });

  test("load() after close() rejects cleanly without launching a browser", async () => {
    const l = launcher();
    const session = createBrowserSession({ launch: l.launch, idleCloseMs: 60_000 });
    await session.load(request);
    expect(l.count).toBe(1);
    await session.close();
    await expect(session.load(request)).rejects.toThrow(/closed/i);
    expect(l.count, "NO_POST_CLOSE_RELAUNCH").toBe(1);
  });

  test("queued loads reject promptly when close() is called and Semaphore honors wait timeout", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let pageCalls = 0;
    const browser = {
      once: () => {},
      newPage: async () => {
        pageCalls++;
        return {
          setUserAgent: async () => {},
          setBypassServiceWorker: async () => {},
          setRequestInterception: async () => {},
          on: () => {},
          setDefaultTimeout: () => {},
          setDefaultNavigationTimeout: () => {},
          goto: async () => { if (pageCalls === 1) await gate; },
          waitForSelector: async () => {},
          evaluate: async (fn: () => unknown) => fn(),
          close: async () => {},
        };
      },
      close: async () => {},
    };
    const session = createBrowserSession({ launch: async () => browser, concurrency: 1, idleCloseMs: 60_000 });
    const first = session.load(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const queued = session.load(request);
    await session.close();
    await expect(queued).rejects.toThrow(/closed/i);
    releaseFirst();
    await first.catch(() => {});

    const sem = new Semaphore(1);
    const release = await sem.acquire();
    try {
      await expect((sem as { acquire(timeoutMs?: number): Promise<() => void> }).acquire(20)).rejects.toThrow(/budget|timeout/i);
    } finally {
      release();
    }
  });
});
