import { trackDisplayFixture } from "../packages/ui-react/tests/track-fixtures.js";
/** Actual Chrome PDF annotations, rather than predicates about input HTML (#558). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { BLOCKS } from "../packages/ui-react/tests/block-fixtures.ts";
import {
  renderBlockHtml,
  shareStyle,
} from "../packages/ui-react/src/components/chat/share-document.tsx";
import { buildHtmlDocument } from "../packages/render-template/src/template.ts";
import puppeteer, { type Page, type ScreenshotOptions } from "puppeteer-core";
import { launchTestPuppeteer } from "./helpers/browser-launch";
import { createRenderer, type Renderer } from "../packages/ui-render-puppeteer/src/renderer.ts";
import { expectAsyncRejection } from "./fixtures/async-rejection.ts";

const chromePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.BRAIN_UI_CHROME_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && existsSync(p));
if (!chromePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Chrome required for export link policy proof");
let renderer: Renderer;
const observations: {
  labels: string[];
  dnsLabels: { text: string; height: number; lineHeight: number }[];
  hidden: number;
  clipped: number;
  blocks: { kind: string | undefined; height: number }[];
  controls: string[];
}[] = [];
const requested: string[] = [];
const overlayPaint: boolean[] = [];
const sourceRepairPaint: boolean[] = [];
const sourceRepairControlPaint: boolean[] = [];
// Fixture-only evidence: no extra browser commands or delivery waits.
let launchSequence = 0;
let lifecycleFailure: unknown;
const lifecycle: Array<{ at: number; event: string; detail: unknown }> = [];
const launches: Array<{
  id: number;
  pid?: number;
  exitCode: number | null;
  signal: string | null;
  stderr: string;
}> = [];
function record(event: string, detail: unknown) {
  lifecycle.push({ at: Date.now(), event, detail });
  if (lifecycle.length > 256) lifecycle.shift();
}
function caller() {
  return new Error().stack
    ?.split("\n")
    .slice(2, 9)
    .join("\n")
    .replaceAll(resolve(import.meta.dir, ".."), "<repo>");
}
// Failure-only writes must finish even from a late native exit callback.
function preserveLifecycle(error: unknown, stage = "failure") {
  const evidence = {
    capturedAt: Date.now(),
    bun: Bun.version,
    chromePath,
    launches,
    lifecycle,
    error: String(error),
  };
  try {
    const path = resolve(import.meta.dir, `../tmp/export-links-browser-${stage}-probe.json`);
    mkdirSync(resolve(import.meta.dir, "../tmp"), { recursive: true });
    writeFileSync(path, JSON.stringify(evidence, null, 2));
    console.error(
      "EXPORT_BROWSER_LIFECYCLE",
      `tmp/export-links-browser-${stage}-probe.json`,
      String(error),
    );
  } catch (failure) {
    console.error("EXPORT_BROWSER_LIFECYCLE capture failed", String(failure));
  }
}

beforeAll(() => {
  if (chromePath)
    renderer = createRenderer({
      executablePath: chromePath,
      noSandbox: true,
      launch: async (args) => {
        const id = ++launchSequence;
        record("launch-request", { id });
        const browser = await launchTestPuppeteer(puppeteer, args);
        const child = browser.process();
        const state = {
          id,
          pid: child?.pid,
          exitCode: child?.exitCode ?? null,
          signal: null as string | null,
          stderr: "",
        };
        launches.push(state);
        if (launches.length > 8) launches.shift();
        record("launch-ready", { id, pid: state.pid, connected: browser.connected });
        child?.stderr?.on("data", (chunk) => {
          state.stderr = (state.stderr + String(chunk)).slice(-4000);
        });
        child?.once("exit", (code, signal) => {
          state.exitCode = code;
          state.signal = signal;
          record("process-exit", { id, code, signal });
          if (lifecycleFailure) preserveLifecycle(lifecycleFailure, "exit");
        });
        browser.on("disconnected", () =>
          record("disconnected", {
            id,
            connected: browser.connected,
            exitCode: child?.exitCode,
            signal: child?.signalCode,
          }),
        );
        const close = browser.close.bind(browser);
        browser.close = async () => {
          record("browser-close-request", { id, caller: caller() });
          try {
            await close();
          } finally {
            record("browser-close-settled", { id });
          }
        };
        const disconnect = browser.disconnect.bind(browser);
        browser.disconnect = async () => {
          record("browser-disconnect-request", { id, caller: caller() });
          await disconnect();
        };
        const newPage = browser.newPage.bind(browser);
        browser.newPage = async () => {
          record("page-request", {
            id,
            connected: browser.connected,
            exitCode: child?.exitCode,
            signal: child?.signalCode,
          });
          let page: Page;
          try {
            page = await newPage();
          } catch (error) {
            lifecycleFailure = error;
            record("page-failed", {
              id,
              connected: browser.connected,
              error: String(error),
              exitCode: child?.exitCode,
              signal: child?.signalCode,
            });
            preserveLifecycle(error);
            throw error;
          }
          record("page-ready", { id });
          page.on("close", () => record("page-closed", { id }));
          page.on("error", (error) => record("page-error", { id, error: String(error) }));
          page.on("request", (r) => requested.push(r.url()));
          const screenshot = page.screenshot.bind(page);
          const setContent = page.setContent.bind(page);
          page.setContent = async (html, options) => {
            await setContent(html, options);
            const clip = await page.evaluate(() => {
              if (!document.querySelector(".cover")) return null;
              const label = document.querySelector<HTMLElement>("[data-brain-link-destination]");
              if (!label?.textContent?.trim())
                throw new Error("Overlay fixture has no destination to cover");
              const r = label.getBoundingClientRect();
              if (r.width < 1 || r.height < 1)
                throw new Error("Overlay fixture has no drawn destination bounds");
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            });
            if (!clip) return;
            const covered = await screenshot({ clip });
            const original = await page.evaluate(() => {
              const cover = document.querySelector<HTMLElement>(".cover")!;
              const original = cover.getAttribute("style");
              cover.style.cssText += ";display:none!important";
              return original;
            });
            try {
              const uncovered = await screenshot({ clip });
              overlayPaint.push(!Buffer.from(covered).equals(Buffer.from(uncovered)));
            } finally {
              await page.evaluate((original) => {
                const cover = document.querySelector(".cover")!;
                if (original === null) cover.removeAttribute("style");
                else cover.setAttribute("style", original);
              }, original);
            }
          };
          page.screenshot = (async (options: ScreenshotOptions = {}) => {
            observations.push(
              await page.evaluate(() => {
                const labels = [
                  ...document.querySelectorAll<HTMLElement>("[data-brain-link-destination]"),
                ];
                return {
                  labels: labels.map((el) => el.innerText),
                  dnsLabels: labels.flatMap((el) =>
                    [...el.querySelectorAll<HTMLElement>(":scope > span")].map((label) => ({
                      text: label.innerText,
                      height: label.getBoundingClientRect().height,
                      lineHeight: parseFloat(getComputedStyle(label).lineHeight),
                    })),
                  ),
                  blocks: [...document.querySelectorAll<HTMLElement>("[data-block]")].map((el) => ({
                    kind: el.dataset.block,
                    height: el.getBoundingClientRect().height,
                  })),
                  controls: [...document.querySelectorAll<HTMLAnchorElement>("a.bk-control")].map(
                    (a) => getComputedStyle(a).display,
                  ),
                  hidden: labels.filter(
                    (el) =>
                      getComputedStyle(el).display === "none" ||
                      getComputedStyle(el).visibility !== "visible" ||
                      parseFloat(getComputedStyle(el).opacity) < 1 ||
                      parseFloat(getComputedStyle(el).fontSize) < 12,
                  ).length,
                  clipped: labels.filter((el) => {
                    const r = el.getBoundingClientRect();
                    const b = document.body.getBoundingClientRect();
                    return r.left < b.left || r.right > b.right + 1 || r.bottom > b.bottom + 1;
                  }).length,
                };
              }),
            );
            if (
              options.encoding !== "base64" &&
              (await page.evaluate(() => !!document.querySelector(".source-reset")))
            ) {
              const actual = await screenshot({ ...options, encoding: "binary" });
              const original = await page.evaluate(() => {
                const parent = document.querySelector<HTMLElement>(".source-reset")!;
                const original = parent.getAttribute("style");
                parent.style.cssText += ";opacity:1!important";
                return original;
              });
              try {
                const visibleControl = await screenshot({ ...options, encoding: "binary" });
                sourceRepairPaint.push(Buffer.from(actual).equals(Buffer.from(visibleControl)));
                await page.evaluate(() => {
                  document.querySelector<HTMLElement>(".source-reset")!.style.cssText +=
                    ";opacity:0!important";
                });
                const blankControl = await screenshot({ ...options, encoding: "binary" });
                sourceRepairControlPaint.push(
                  !Buffer.from(visibleControl).equals(Buffer.from(blankControl)),
                );
              } finally {
                await page.evaluate((original) => {
                  const parent = document.querySelector(".source-reset")!;
                  if (original === null) parent.removeAttribute("style");
                  else parent.setAttribute("style", original);
                }, original);
              }
              return actual;
            }
            return options.encoding === "base64"
              ? screenshot({ ...options, encoding: "base64" })
              : screenshot(options);
          }) as typeof page.screenshot;
          return page;
        };
        return browser;
      },
    });
});
afterAll(async () => {
  record("fixture-shutdown-start", {});
  try {
    await renderer?.shutdown();
  } finally {
    record("fixture-shutdown-finished", {});
    if (lifecycleFailure) preserveLifecycle(lifecycleFailure, "teardown");
  }
});

async function readPdf(bytes: Buffer) {
  const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  const doc = await loading.promise;
  try {
    const annotations = [];
    const text = [];
    const heights: number[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      annotations.push(...(await page.getAnnotations()));
      const items = (await page.getTextContent()).items;
      text.push(...items.map((item) => ("str" in item ? item.str : "")));
      heights.push(
        ...items.flatMap((item) => ("str" in item && item.str.trim() ? [item.height] : [])),
      );
    }
    return { annotations, text: text.join(""), heights };
  } finally {
    await loading.destroy();
  }
}

const unsafe = '<a href="https://odysseus:secret@unsafe.example/">Safe-looking label</a>';
const documents = [
  ["fragment", unsafe],
  [
    "complete",
    `<!doctype html><html><head><title>Links</title></head><body>${unsafe}</body></html>`,
  ],
  [
    "bare",
    `<!doctype html><html><head><meta name="brain-render" content="bare"></head><body>${unsafe}</body></html>`,
  ],
] as const;

describe.skipIf(!chromePath)("shared exports disclose destinations", () => {
  test.each(documents)(
    "%s has no refused PDF annotation and keeps an accepted useful link",
    async (_label, content) => {
      const options = {
        content,
        contentType: "html" as const,
        linkPolicy: "visible-destinations" as const,
      };
      const html = buildHtmlDocument(options);
      const renderOptions = {
        html: html.replace(
          "</body>",
          '<p><a href="https://ithaca-harbour.example/tides">Tides</a></p></body>',
        ),
        linkPolicy: "visible-destinations" as const,
      };
      const pdf = await readPdf(await renderer.renderPdf(renderOptions));
      const links = pdf.annotations.filter((a) => a.subtype === "Link");
      expect(links.length).toBeGreaterThan(0);
      expect(links.map((a) => a.unsafeUrl)).not.toContain(
        "https://odysseus:secret@unsafe.example/",
      );
      expect(links.map((a) => a.url)).toContain("https://ithaca-harbour.example/tides");
      expect(pdf.text).toContain("ithaca-harbour.example");
    },
  );
});

const alternateMarkup = `
<base href="https://base.example/">
<h2 id="chapter">Chapter</h2><a href="#chapter">Jump</a>
<a href="notes/log.md">Log</a><a href="file:///notes/log.md">File</a>
<a href="javascript:alert(1)">Script</a><a href="data:text/html,x">Data</a>
<a href="https://ithaca.example/ti&#x202E;des">Hidden</a>
<a href="https://ithaca.example/nu\u0000l">Raw null</a><a href="https://ithaca.example/nu&#0;l">Encoded null</a>
<a href="https://аpple.example/">Mixed script</a>
<a href="mailto:ody%E2%80%AE@ithaca.example">Hidden mail</a>
<svg xmlns:xlink="http://www.w3.org/1999/xlink" width="600" height="90">
 <a xlink:href="https://odysseus:secret@svg-unsafe.example/"><text x="10" y="25">Refused SVG</text></a>
 <a href="https://svg.example/tides" xlink:href="https://odysseus:secret@ignored.example/">
  <set attributeName="href" to="https://odysseus:secret@animated.example/"/>
  <text x="10" y="55">Accepted SVG</text>
 </a>
</svg>
<div><template shadowrootmode="closed"><a href="https://odysseus:secret@shadow.example/">Refused shadow</a><a href="https://shadow-safe.example/">Accepted shadow</a></template></div>
<iframe srcdoc="&lt;a href=&quot;https://odysseus:secret@frame.example/&quot;&gt;Frame&lt;/a&gt;"></iframe>
<object data="data:text/html,%3Ca%20href%3D%22https%3A%2F%2Fobject.example%2F%22%3EObject%3C%2Fa%3E"></object>
<a href="mailto:odysseus@ithaca.example?bcc=other@example.test&amp;body=private">Write</a>
<a href="https://bücher.example:8443/reading">Library</a>
<img width="1" height="1" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+afoYAAAAASUVORK5CYII=">
`;

describe.skipIf(!chromePath)("alternate markup and final styled output", () => {
  test("a DNS label that fits a line moves intact instead of splitting beside the words", async () => {
    const html = buildHtmlDocument({
      content: '<p><a href="https://ithaca-harbour.example/">Safe-looking words</a> continues.</p>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    observations.length = 0;
    await renderer.renderPng({ html, width: 320, linkPolicy: "visible-destinations" });
    expect(observations).toHaveLength(1);
    const label = observations[0].dnsLabels.find((label) => label.text === "(ithaca-harbour.");
    expect(label).toBeDefined();
    expect(label!.height).toBeLessThanOrEqual(label!.lineHeight + 1);
  });
  test("SVG, shadow content, frames, hidden strings and relative bases leave only accepted actual PDF targets", async () => {
    requested.length = 0;
    const html = buildHtmlDocument({
      content: alternateMarkup,
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    const options = { html, linkPolicy: "visible-destinations" as const };
    expect((await renderer.renderPng(options)).subarray(1, 4).toString()).toBe("PNG");
    const pdf = await readPdf(await renderer.renderPdf(options));
    const links = pdf.annotations.filter((a) => a.subtype === "Link");
    expect(links.length).toBeGreaterThan(0);
    const external = [...new Set(links.map((a) => a.unsafeUrl).filter(Boolean))].sort();
    expect(external).toEqual(
      [
        "https://shadow-safe.example/",
        "https://svg.example/tides",
        "https://xn--bcher-kva.example:8443/reading",
        "mailto:odysseus@ithaca.example",
      ].sort(),
    );
    expect(links.some((a) => a.dest !== undefined)).toBe(true);
    for (const text of [
      "svg.example",
      "shadow-safe.example",
      "odysseus@ithaca.example",
      "xn--bcher-kva.example:8443",
      "notes/log.md",
    ])
      expect(pdf.text).toContain(text);
    expect(requested).toEqual(expect.arrayContaining([expect.stringMatching(/^data:image\/png/)]));
    expect(requested.filter((url) => !url.startsWith("data:") && url !== "about:blank")).toEqual(
      [],
    );
  });
  test.each([320, 768])(
    "at %d px, supplied CSS cannot hide or clip long destination text in PNG/PDF",
    async (width) => {
      const host = `${"long-label-".repeat(5)}end.${"another-label-".repeat(4)}end.ithaca.example:8443`;
      const content = `<!doctype html><html><head><meta name="brain-render" content="bare"><style>
      body{font:16px system-ui;margin:16px;max-width:720px}
      .card{width:220px;height:20px;overflow:hidden;clip-path:inset(0 80% 0 0);opacity:.2;-webkit-text-fill-color:transparent;letter-spacing:80px}
      #words{white-space:nowrap;text-overflow:ellipsis;overflow:hidden;width:100px}
      [data-brain-link-destination]{display:none!important;color:transparent!important;font-size:0!important}
      [data-brain-link-destination] span{max-width:1px!important;opacity:0!important}
      #words::after{content:" (false.example)"!important}
      @media print{[data-brain-link-destination]{visibility:hidden!important}}
    </style></head><body><h1>Odysseus — harbour sources</h1><div class="card"><a id="words" href="https://${host}/tides">Harbour source</a></div><p>End.</p></body></html>`;
      const html = buildHtmlDocument({
        content,
        contentType: "html",
        linkPolicy: "visible-destinations",
      });
      const options = { html, width, linkPolicy: "visible-destinations" as const };
      observations.length = 0;
      const png = await renderer.renderPng(options);
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect(observations).toHaveLength(1);
      expect(observations[0].labels.join("").replace(/\s/g, "")).toContain(host);
      expect(observations[0].hidden).toBe(0);
      expect(observations[0].clipped).toBe(0);
      const pdfBytes = await renderer.renderPdf(options);
      const pdf = await readPdf(pdfBytes);
      expect(pdf.annotations.map((a) => a.url)).toContain(`https://${host}/tides`);
      expect(pdf.text.replace(/\s/g, "")).toContain(host);
      expect(pdf.text).not.toContain("false.example");
      const dir = process.env.BRAIN_LINK_POLICY_ARTIFACTS;
      if (dir) {
        await Bun.write(`${dir}/links-${width}.png`, png);
        await Bun.write(`${dir}/links-${width}.pdf`, pdfBytes);
      }
    },
  );
});

describe.skipIf(!chromePath)("export visibility fails closed", () => {
  test("a painted pointer-events:none overlay cannot conceal a live destination", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"></head><body><a href="https://ithaca.example/">Tides</a><div style="position:fixed;inset:0;background:white;z-index:2147483647;pointer-events:none"></div></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    await expectAsyncRejection(
      renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
      "destination is obscured",
    );
  });
  test.each([
    [
      "source shorthand",
      "<style>@layer supplied{.cover{position:fixed;inset:0;background:white;z-index:2147483647;pointer-events:none}}</style>",
      '<div class="cover" style="pointer-events:none;all:revert-layer!important"></div>',
    ],
    [
      "generated content",
      '<style>.cover::after{content:"";position:fixed;inset:0;background:white;z-index:2147483647;pointer-events:none!important}</style>',
      '<div class="cover"></div>',
    ],
    [
      "source layer collision",
      '<style>@layer brain-export-protection{.cover::after{content:"";position:fixed;inset:0;background:white;z-index:2147483647;pointer-events:none!important}}</style>',
      '<div class="cover"></div>',
    ],
  ])("%s cannot conceal the host while evading hit testing", async (_name, styles, cover) => {
    const html = buildHtmlDocument({
      content: `<!doctype html><html><head><meta name="brain-render" content="bare">${styles}</head><body><a href="https://ithaca.example/">Tides</a>${cover}</body></html>`,
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    overlayPaint.length = 0;
    let result: unknown;
    try {
      result = await renderer.renderPdf({ html, linkPolicy: "visible-destinations" });
    } catch (error) {
      result = error;
    }
    expect(overlayPaint).toEqual([true]);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain("destination is obscured");
  });
  test("an ancestor shorthand cannot undo the opacity repair in the actual PNG", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><style>@layer supplied{.source-reset{opacity:0}}</style></head><body><div class="source-reset" style="opacity:0;all:revert-layer!important"><a href="https://ithaca.example/">Tides</a></div></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    observations.length = 0;
    sourceRepairPaint.length = 0;
    sourceRepairControlPaint.length = 0;
    const png = await renderer.renderPng({ html, linkPolicy: "visible-destinations" });
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(observations).toHaveLength(1);
    expect(observations[0].labels.join("")).toContain("ithaca.example");
    expect(sourceRepairControlPaint).toEqual([true]);
    expect(sourceRepairPaint).toHaveLength(1);
    expect(sourceRepairPaint[0]).toBe(true);
  });
  test("a content security policy that blocks the protective stylesheet refuses export", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><meta http-equiv="Content-Security-Policy" content="style-src \'none\'"></head><body><a href="https://ithaca.example/">Tides</a></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    await expectAsyncRejection(
      renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
      "protection stylesheet is blocked",
    );
  });
  test("a document with no accepted links does not need the protective stylesheet", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><meta http-equiv="Content-Security-Policy" content="style-src \'none\'"></head><body><a href="javascript:alert(1)">Inert words</a></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    const pdf = await readPdf(
      await renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
    );
    expect(pdf.text).toContain("Inert words");
    expect(pdf.annotations.filter((a) => a.subtype === "Link")).toHaveLength(0);
  });
});

describe.skipIf(!chromePath)("bounded PNG disclosure", () => {
  test("a destination below the existing bitmap cap refuses PNG rather than silently cropping it", async () => {
    const html = buildHtmlDocument({
      content: '<div style="height:9000px"></div><a href="https://ithaca.example/">Tides</a>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    await expectAsyncRejection(
      renderer.renderPng({ html, linkPolicy: "visible-destinations" }),
      "exceeds PNG capture bounds",
    );
  });
});

describe.skipIf(!chromePath)("approved print blocks with export protection", () => {
  test.each([320, 768])(
    "all block kinds keep their layout and link controls at %d px",
    async (width) => {
      const content =
        shareStyle() +
        (
          await Promise.all(
            Object.values(BLOCKS).map((block) =>
              renderBlockHtml(block, block.kind === "track" ? trackDisplayFixture() : undefined),
            ),
          )
        ).join("\n");
      const html = buildHtmlDocument({
        content,
        contentType: "html",
        linkPolicy: "visible-destinations",
      });
      observations.length = 0;
      const png = await renderer.renderPng({ html, width, linkPolicy: "visible-destinations" });
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect(observations).toHaveLength(1);
      const drawn = observations[0];
      expect(drawn.blocks.length).toBeGreaterThan(0);
      expect(drawn.blocks.map((b) => b.kind)).toEqual(Object.keys(BLOCKS));
      for (const block of drawn.blocks) expect(block.height).toBeGreaterThan(20);
      expect(drawn.controls.length).toBeGreaterThan(0);
      expect(
        drawn.controls.every((display) => display === "flex" || display === "inline-flex"),
      ).toBe(true);
      expect(drawn.hidden).toBe(0);
      expect(drawn.clipped).toBe(0);
      const pdf = await readPdf(
        await renderer.renderPdf({ html, width, linkPolicy: "visible-destinations" }),
      );
      const link = BLOCKS.link;
      if (link.kind !== "link") throw new Error("Expected the populated link fixture");
      expect(link.url.length).toBeGreaterThan(0);
      expect(pdf.annotations.map((a) => a.url)).toContain(link.url);
      expect(pdf.text).toContain("ithaca-harbour.example");
    },
  );
});

describe.skipIf(!chromePath)("finished PDF disclosure", () => {
  test("custom small pages cannot keep a live annotation after cropping its host", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><style>@page{size:80px 80px;margin:0}body{width:600px;font:16px system-ui;margin:8px}</style></head><body><a href="https://ithaca-harbour.example/tides">Safe label</a></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    await expectAsyncRejection(
      renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
      "PDF link destination",
    );
  });
  test("print scaling cannot shrink a live destination below the legibility floor", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><style>@page{size:A4;margin:0 200px}body{width:720px;font:16px system-ui;margin:8px}</style></head><body><a href="https://ithaca-harbour.example/tides">Safe label</a></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    await expectAsyncRejection(
      renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
      "PDF link destination",
    );
  });
  test("host words in author-supplied code cannot stand in for the cropped disclosure", async () => {
    const html = buildHtmlDocument({
      content:
        '<!doctype html><html><head><meta name="brain-render" content="bare"><style>@page{size:320px 300px;margin:0}body{width:2000px;font:32px system-ui;margin:8px}a{display:flex;width:2000px;justify-content:space-between}</style></head><body><a href="https://ithaca-harbour.example/tides"><code>ithaca-harbour.example</code></a></body></html>',
      contentType: "html",
      linkPolicy: "visible-destinations",
    });
    const unchecked = await readPdf(await renderer.renderPdf({ html, width: 4096 }));
    expect(unchecked.text).toContain("ithaca-harbour.example");
    expect(unchecked.annotations.map((a) => a.url)).toContain(
      "https://ithaca-harbour.example/tides",
    );
    expect(unchecked.heights.length).toBeGreaterThan(0);
    expect(Math.min(...unchecked.heights)).toBeGreaterThanOrEqual(8.99);
    await expectAsyncRejection(
      renderer.renderPdf({ html, width: 4096, linkPolicy: "visible-destinations" }),
      "PDF link destination is incomplete",
    );
  });
  test("exact URL words and multiple mail recipients retain useful finished PDF links", async () => {
    record("final-case-start", {});
    try {
      const html = buildHtmlDocument({
        content:
          '<p><a href="https://ithaca.example/">https://ithaca.example/</a></p><p><a href="mailto:odysseus@ithaca.example,crew@ithaca.example?subject=Private">Write</a></p>',
        contentType: "html",
        linkPolicy: "visible-destinations",
      });
      const pdf = await readPdf(
        await renderer.renderPdf({ html, linkPolicy: "visible-destinations" }),
      );
      expect(pdf.annotations.map((a) => a.url)).toContain("https://ithaca.example/");
      expect(pdf.annotations.map((a) => a.unsafeUrl)).toContain(
        "mailto:odysseus@ithaca.example,crew@ithaca.example",
      );
      expect(pdf.text).toContain("odysseus@ithaca.example,crew@ithaca.example");
      expect(pdf.text).not.toContain("Private");
      record("final-case-pass", {});
    } catch (error) {
      lifecycleFailure = error;
      record("final-case-failed", { error: String(error) });
      preserveLifecycle(error);
      throw error;
    }
  });
});
