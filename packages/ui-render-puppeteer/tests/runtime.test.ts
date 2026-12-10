/**
 * Runtime policy test — launches REAL Chrome. Unit-testing the
 * shouldAllowRequest predicate is not enough: the WebSocket bypass (rendered
 * HTML reaching ws:// endpoints because request interception cannot see the
 * handshake) was invisible to a predicate test and only showed up here.
 *
 * Whether this file runs is a DECISION, not a side effect of what the machine
 * happens to have installed. `BRAIN_REQUIRE_CHROME=1` — which CI sets — turns
 * a missing Chrome into a failed test file. Without it a missing Chrome skips
 * the file and says so on stderr, because a green run that silently exercised
 * none of this is the failure mode `describe.skipIf` was always going to
 * produce (#66).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";
import { launchTestPuppeteer } from "../../../tests/helpers/browser-launch";

import { createRenderer } from "../src/renderer";

const CHROME_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.BRAIN_UI_CHROME_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const chromePath = CHROME_CANDIDATES.find((p) => p && existsSync(p));
const hasChrome = Boolean(chromePath);

if (!hasChrome && process.env.BRAIN_REQUIRE_CHROME === "1") {
  // Thrown at module scope so bun reports the FILE as failing: an image that
  // stops shipping Chrome must break the build, not quietly narrow it.
  throw new Error(
    "BRAIN_REQUIRE_CHROME=1, but no Chrome/Chromium executable was found. " +
      `Looked at: ${CHROME_CANDIDATES.filter(Boolean).join(", ")}. ` +
      "Install google-chrome-stable or point PUPPETEER_EXECUTABLE_PATH at a binary.",
  );
}
if (!hasChrome) {
  console.warn(
    "\n*** SKIPPING the puppeteer runtime tests — no Chrome/Chromium found. ***\n" +
      "*** The renderer's isolation posture is NOT covered by this run.     ***\n",
  );
}

/**
 * Wide enough that a slow cold launch is reported as a number rather than
 * converted into a timeout. Nothing asserts against it; see the warm-up.
 */
const WARMUP_BUDGET_MS = 120_000;

const renderers: Array<{ shutdown(): Promise<void> }> = [];
afterAll(async () => {
  for (const r of renderers) await r.shutdown().catch(() => {});
});

function renderer(opts: Parameters<typeof createRenderer>[0] = {}) {
  // 20s is ~10x the warm cost of the slowest render below. It is a bound on a
  // RENDER, which is why the process's first Chrome launch is paid in the
  // warm-up instead of here.
  const r = createRenderer({ renderTimeoutMs: 20_000, ...opts });
  renderers.push(r);
  return r;
}

/**
 * The first Chrome launch on a machine is not a render, and charging it to a
 * render budget is what made this file fail intermittently at exactly
 * `renderTimeoutMs` (#66). Measured on ubuntu-latest across six CI runs, the
 * first test took 1.3s, 1.4s, 1.4s, 6.8s, 10.7s and then >20s — while every
 * launch after it, in the same job and each in its own browser, stayed
 * between 0.4s and 2.3s.
 *
 * Those seven later launches carry identical flags, which is what rules the
 * alternatives out: the DNS blackhole, the sandbox and /dev/shm are all
 * per-launch, so any of them would have cost all eight. What is left is the
 * cost a machine pays once and then shares — page cache for the binary and
 * its libraries, fontconfig's cache — and it lands on whichever render asks
 * for a browser first.
 *
 * So pay it once, here, outside every assertion, and print what it cost so a
 * CI log records the launch time on that runner rather than leaving it to be
 * inferred from a failure.
 */
beforeAll(async () => {
  if (!hasChrome) return;
  const warm = createRenderer({ renderTimeoutMs: WARMUP_BUDGET_MS });
  const startedAt = Date.now();
  try {
    await warm.renderPng({ html: "<html><body>warm-up</body></html>" });
    console.log(
      `[renderer] cold Chrome launch + first render: ${Date.now() - startedAt}ms ` +
        `(${chromePath})`,
    );
  } catch (error) {
    // A failing hook is reported by bun as "(fail) (unnamed)" and the tests it
    // guards vanish from the count rather than failing — which is the silent
    // hole again, one step further in: the binary exists, so nothing skipped,
    // but it could not be launched. Carry the meaning in the message, since
    // the label cannot.
    throw new Error(
      `The renderer warm-up could not launch Chrome at ${chromePath}, so NONE of ` +
        `the runtime policy tests below ran and the renderer's isolation posture ` +
        `is unproven by this run. Cause: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    await warm.shutdown();
  }
}, WARMUP_BUDGET_MS + 30_000);

describe.skipIf(!hasChrome)("renderer runtime policy", () => {
  test("renders a PNG (real Buffer) and a PDF", async () => {
    const r = renderer();
    const png = await r.renderPng({ html: "<html><body><h1>hi</h1></body></html>" });
    expect(Buffer.isBuffer(png)).toBe(true);
    expect(png.subarray(1, 4).toString()).toBe("PNG");

    const pdf = await r.renderPdf({ html: "<html><body><h1>hi</h1></body></html>" });
    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
  }, 60_000);

  test("the document's @page rule decides the PDF page size; without one it is A4", async () => {
    const r = renderer();
    // Points, to within one: A5 is 419.5 x 595.3, A4 595.3 x 841.9, and Skia rounds.
    const mediaBox = (pdf: Buffer) =>
      /\/MediaBox \[0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\]/
        .exec(pdf.toString("latin1"))!
        .slice(1)
        .map(Number);
    const [w5, h5] = mediaBox(
      await r.renderPdf({
        html: "<html><head><style>@page { size: A5; }</style></head><body>x</body></html>",
      }),
    );
    expect(Math.abs(w5 - 419.5)).toBeLessThan(1);
    expect(Math.abs(h5 - 595.3)).toBeLessThan(1);
    const [w4, h4] = mediaBox(await r.renderPdf({ html: "<html><body>x</body></html>" }));
    expect(Math.abs(w4 - 595.3)).toBeLessThan(1);
    expect(Math.abs(h4 - 841.9)).toBeLessThan(1);
  }, 60_000);

  test("scripts do not execute by default, so no channel (incl. WebSocket) can open", async () => {
    // A live local listener the page would reach if scripts ran. Any request
    // — HTTP or WS upgrade — flips `touched`.
    let touched = false;
    const server = Bun.serve({
      port: 0,
      fetch(_req, srv) {
        touched = true;
        if (srv.upgrade(_req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open() {
          touched = true;
        },
        message() {},
      },
    });
    const url = `http://127.0.0.1:${server.port}/probe`;
    const wsUrl = `ws://127.0.0.1:${server.port}/ws`;

    try {
      const titles: string[] = [];
      const r = renderer({
        launch: async (args) => {
          const browser = await launchTestPuppeteer(puppeteer, args);
          const newPage = browser.newPage.bind(browser);
          browser.newPage = async () => {
            const page = await newPage();
            const setContent = page.setContent.bind(page);
            page.setContent = async (...args) => {
              await setContent(...args);
              titles.push(await page.title());
            };
            return page;
          };
          return browser;
        },
      });
      const html = `<html><head><title>Default isolated document</title></head><body><h1>x</h1>
        <img src="${url}.png">
        <script>
          fetch(${JSON.stringify(url)});
          new WebSocket(${JSON.stringify(wsUrl)});
          document.title = "scripts-ran";
        </script>
      </body></html>`;
      const png = await r.renderPng({ html });
      expect(Buffer.isBuffer(png)).toBe(true);
      // Observe execution independently of the lower network guards.
      expect(titles).toEqual(["Default isolated document"]);
      // Give any in-flight connection a beat to land before asserting.
      await new Promise((res) => setTimeout(res, 500));
      expect(touched).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a wedged page hits the budget and frees its slot for the next render", async () => {
    // Scripts must be ON to wedge the page; this is the opt-in path.
    const r = renderer({ renderTimeoutMs: 2_000, allowScripts: true });
    await expect(
      r.renderPng({ html: "<html><body><script>while(true){}</script></body></html>" }),
    ).rejects.toThrow(/budget/);

    const png = await r.renderPng({ html: "<html><body>ok</body></html>" });
    expect(Buffer.isBuffer(png)).toBe(true);
  }, 60_000);

  test("an over-wide viewport is clamped instead of allocating unbounded", async () => {
    const r = renderer();
    const png = await r.renderPng({
      html: "<html><body><div style='width:200px'>x</div></body></html>",
      width: 10_000_000,
    });
    expect(Buffer.isBuffer(png)).toBe(true);
    expect(png.readUInt32BE(16)).toBe(4096);
  }, 60_000);
});

describe.skipIf(!hasChrome)("renderer hardening regressions", () => {
  test("an allowHosts entry does NOT open the non-interceptable channels", async () => {
    let touched = false;
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        touched = true;
        if (srv.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open() {
          touched = true;
        },
        message() {},
      },
    });
    try {
      // An allowlist for some OTHER host must not blackhole-exempt this one.
      const r = renderer({ allowHosts: ["example.com"], allowScripts: true });
      const html = `<html><head>
          <link rel="prerender" href="http://127.0.0.1:${server.port}/pre">
          <link rel="preconnect" href="http://127.0.0.1:${server.port}">
        </head><body><h1>x</h1>
        <iframe src="http://127.0.0.1:${server.port}/frame"></iframe>
        <script>
          new WebSocket("ws://127.0.0.1:${server.port}/ws");
          window.open("http://127.0.0.1:${server.port}/popup");
          fetch("http://127.0.0.1:${server.port}/f");
        </script>
      </body></html>`;
      await r.renderPng({ html });
      await new Promise((res) => setTimeout(res, 500));
      expect(touched).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("an enormous body is clamped, not allocated in full", async () => {
    const r = renderer();
    const png = await r.renderPng({
      html: "<html><body><div style='width:50000px;height:50000px'>x</div></body></html>",
    });
    expect(Buffer.isBuffer(png)).toBe(true);
    expect(png.readUInt32BE(16)).toBeLessThanOrEqual(4096);
    expect(png.readUInt32BE(20)).toBe(16_384);
    expect(png.byteLength).toBeLessThan(40_000_000);
  }, 60_000);

  test("shutdown is terminal — a later render is refused, not silently relaunched", async () => {
    const r = createRenderer({ renderTimeoutMs: 20_000 });
    await r.renderPng({ html: "<html><body>ok</body></html>" });
    await r.shutdown();
    await expect(r.renderPng({ html: "<html><body>again</body></html>" })).rejects.toThrow(
      /shut down/,
    );
  }, 60_000);

  // Injectable browser lifecycle and stale callbacks are exercised in
  // crash-recovery.test.ts, and degenerate body geometry (zero, null and
  // fractional boxes) with exact PNG dimensions in png-bounds.runtime.test.ts;
  // real isolation remains owned by this file.
});
