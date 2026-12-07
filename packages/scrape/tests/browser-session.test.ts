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

import { runAdapters } from "../src/adapter/runner.js";
import { ok } from "../src/adapter/types.js";
import { Semaphore } from "../src/browser/semaphore.js";
import { createBrowserSession } from "../src/browser/session.js";
import { ScrapeClient } from "../src/fetch/http.js";
import { NonPublicAddressError, type AddressLookup } from "../src/politeness/address.js";
import { RateLimiter } from "../src/politeness/rate-limit.js";
import { RobotsCache } from "../src/politeness/robots.js";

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
    const pending = new Promise<FakeBrowser>((resolve) => {
      finish = resolve;
    });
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
    const pending = new Promise<{ close(): Promise<void> }>((resolve) => {
      finish = resolve;
    });
    let closes = 0;
    const session = createBrowserSession({
      launch: async () => ({ newPage: () => pending, close: async () => {} }),
      pageBudgetMs: 10,
    });
    await expect(session.load(request)).rejects.toThrow("budget");
    finish({
      close: async () => {
        closes++;
      },
    });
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
    expect(() => createBrowserSession({ concurrency: 0 })).toThrow(
      /concurrency must be a positive integer/,
    );
    expect(() => createBrowserSession({ concurrency: 1.5 })).toThrow(
      /concurrency must be a positive integer/,
    );
    expect(() => createBrowserSession({ maxQueue: -1 })).toThrow(
      /maxQueue must be a non-negative integer/,
    );
    expect(() => createBrowserSession({ maxQueue: 1.5 })).toThrow(
      /maxQueue must be a non-negative integer/,
    );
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
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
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
          goto: async () => {
            if (pageCalls === 1) await gate;
          },
          waitForSelector: async () => {},
          evaluate: async (fn: () => unknown) => fn(),
          close: async () => {},
        };
      },
      close: async () => {},
    };
    const session = createBrowserSession({
      launch: async () => browser,
      concurrency: 1,
      idleCloseMs: 60_000,
    });
    const first = session.load(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const queued = session.load(request);
    // close() refuses the queued load at once and drains the running one (#5252).
    const closing = session.close();
    await expect(queued).rejects.toThrow(/closed/i);
    releaseFirst();
    await first.catch(() => {});
    await closing;

    const sem = new Semaphore(1);
    const release = await sem.acquire();
    try {
      await expect(
        (sem as { acquire(timeoutMs?: number): Promise<() => void> }).acquire(20),
      ).rejects.toThrow(/budget|timeout/i);
    } finally {
      release();
    }
  });
});

describe("close() drains running loads (#5252)", () => {
  test("a running load finishes before the browser it launched is closed", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let reachedExtract!: () => void;
    const extracting = new Promise<void>((resolve) => {
      reachedExtract = resolve;
    });
    const browser = new FakeBrowser();
    const newPage = browser.newPage.bind(browser);
    browser.newPage = async () => ({
      ...(await newPage()),
      evaluate: async (fn: () => unknown) => {
        reachedExtract();
        await gate;
        return fn();
      },
    });
    const session = createBrowserSession({ launch: async () => browser, idleCloseMs: 60_000 });
    const load = session.load(request);
    await extracting;
    let closeSettled = false;
    const closing = session.close().then(() => {
      closeSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      { browserClosed: browser.closed, closeSettled },
      "BROWSER_KEPT_WHILE_A_LOAD_RUNS",
    ).toEqual({ browserClosed: false, closeSettled: false });
    await expect(session.load(request), "NEW_LOAD_REFUSED_WHILE_DRAINING").rejects.toThrow(
      /closed/i,
    );
    finish();
    expect(await load, "RUNNING_LOAD_COMPLETES").toEqual(["item"]);
    await closing;
    expect(browser.closed, "BROWSER_CLOSED_AFTER_DRAIN").toBe(true);
    let again = false;
    await session.close().then(() => {
      again = true;
    });
    expect(again, "CLOSE_IS_IDEMPOTENT").toBe(true);
  });
});

describe("addressPolicy (#5252)", () => {
  const PUBLIC = "93.184.215.14";
  const lookup: AddressLookup = async (host) => {
    if (host === "public.example") return [{ address: PUBLIC, family: 4 }];
    if (host === "internal.example") return [{ address: "10.0.0.5", family: 4 }];
    throw new Error(`unexpected lookup ${host}`);
  };
  const permissiveRobots = (addressPolicy: "any" | "public-only") =>
    new RobotsCache({ addressPolicy, lookup, fetcher: async () => ({ status: 404, body: "" }) });

  /** A browser whose page dispatches `requests` through the session's interception on goto. */
  function scripted(requests: Array<{ url: string; navigation?: boolean }>) {
    const outcomes: Record<string, string> = {};
    const mainFrame = {};
    const browser = {
      once: () => {},
      close: async () => {},
      newPage: async () => {
        let listener: ((request: unknown) => Promise<void>) | undefined;
        return {
          setUserAgent: async () => {},
          setBypassServiceWorker: async () => {},
          setRequestInterception: async () => {},
          on: (_event: string, fn: (request: unknown) => Promise<void>) => {
            listener = fn;
          },
          mainFrame: () => mainFrame,
          setDefaultTimeout: () => {},
          setDefaultNavigationTimeout: () => {},
          goto: async () => {
            for (const { url, navigation = false } of requests) {
              let handled = false;
              await listener!({
                url: () => url,
                isNavigationRequest: () => navigation,
                frame: () => (navigation ? mainFrame : {}),
                isInterceptResolutionHandled: () => handled,
                continue: async () => {
                  handled = true;
                  outcomes[url] = "continued";
                },
                abort: async () => {
                  handled = true;
                  outcomes[url] = "blocked";
                },
              });
            }
          },
          waitForSelector: async () => {},
          evaluate: async (fn: () => unknown) => fn(),
          close: async () => {},
        };
      },
    };
    return { outcomes, launch: async () => browser };
  }
  const subresources = [
    { url: "https://internal.example/api" },
    { url: "http://127.0.0.1:9222/json" },
    { url: "http://169.254.169.254/latest/meta-data/" },
    { url: "data:image/png;base64,AAAA" },
    { url: "file:///etc/passwd" },
  ];

  test("public-only blocks every request to a non-public address and lets the page carry on", async () => {
    const page = scripted([
      { url: "https://public.example/list", navigation: true },
      ...subresources,
    ]);
    const session = createBrowserSession({
      launch: page.launch,
      addressPolicy: "public-only",
      lookup,
      robots: permissiveRobots("public-only"),
      rateLimiter: new RateLimiter({ defaultDelayMs: 0 }),
    });
    try {
      const loaded = await session
        .load({ url: "https://public.example/list", extract: () => ["item"] })
        .catch((error: Error) => `rejected: ${error.message}`);
      expect(loaded, "PUBLIC_PAGE_LOADS").toEqual(["item"]);
      expect(page.outcomes, "NON_PUBLIC_REQUESTS_BLOCKED").toEqual({
        "https://public.example/list": "continued",
        "https://internal.example/api": "blocked",
        "http://127.0.0.1:9222/json": "blocked",
        "http://169.254.169.254/latest/meta-data/": "blocked",
        "data:image/png;base64,AAAA": "continued",
        "file:///etc/passwd": "blocked",
      });
    } finally {
      await session.close();
    }
  });

  test("public-only fails a load whose main-frame navigation reaches a non-public address", async () => {
    const page = scripted([{ url: "https://internal.example/", navigation: true }]);
    const session = createBrowserSession({
      launch: page.launch,
      addressPolicy: "public-only",
      lookup,
      robots: permissiveRobots("public-only"),
      rateLimiter: new RateLimiter({ defaultDelayMs: 0 }),
    });
    try {
      const error = await session
        .load({ url: "https://internal.example/", extract: () => ["item"] })
        .catch((e: unknown) => e);
      expect(error, "NON_PUBLIC_NAVIGATION_FAILS_THE_LOAD").toBeInstanceOf(NonPublicAddressError);
      expect(page.outcomes, "NON_PUBLIC_NAVIGATION_BLOCKED").toEqual({
        "https://internal.example/": "blocked",
      });
    } finally {
      await session.close();
    }
  });

  test("the default policy leaves every address reachable, as before", async () => {
    const page = scripted([
      { url: "https://public.example/list", navigation: true },
      ...subresources,
    ]);
    const session = createBrowserSession({
      launch: page.launch,
      lookup,
      robots: permissiveRobots("any"),
      rateLimiter: new RateLimiter({ defaultDelayMs: 0 }),
    });
    try {
      await session.load({ url: "https://public.example/list", extract: () => ["item"] });
      expect(
        Object.values(page.outcomes).every((outcome) => outcome === "continued"),
        "ANY_POLICY_UNCHANGED",
      ).toBe(true);
    } finally {
      await session.close();
    }
  });

  test("public-only refuses a robots cache built for any address", () => {
    expect(
      () => createBrowserSession({ addressPolicy: "public-only", robots: permissiveRobots("any") }),
      "MISMATCHED_ROBOTS_REFUSED",
    ).toThrow(TypeError);
  });

  test("runAdapters gives the browser it builds its client's address policy", async () => {
    const page = scripted([{ url: "http://10.0.0.5/", navigation: true }]);
    const client = new ScrapeClient({
      addressPolicy: "public-only",
      lookup,
      rateLimiter: new RateLimiter({ defaultDelayMs: 0 }),
    });
    const outcomes = await runAdapters({
      client,
      browser: { launch: page.launch },
      adapters: [
        {
          id: "internal",
          name: "internal",
          needsBrowser: true,
          needsProxy: false,
          async scrape(ctx) {
            return ok(
              await ctx.browser!.load({ url: "http://10.0.0.5/", extract: () => ["item"] }),
            );
          },
        },
      ],
    });
    expect(outcomes[0]!.errors.join(" "), "RUNNER_BROWSER_INHERITS_POLICY").toMatch(/10\.0\.0\.5/);
    expect(page.outcomes, "RUNNER_BROWSER_BLOCKS_NON_PUBLIC").toEqual({
      "http://10.0.0.5/": "blocked",
    });
  });
});
