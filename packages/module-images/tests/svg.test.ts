/**
 * The static-SVG check's one admission (an embedded font) and the web-font
 * embedding a Nano Banana 3 layered SVG needs to pass it (#5784).
 */
import { describe, expect, test } from "bun:test";

import { staticSvgProblem } from "../src/svg";
import { embedGoogleFonts, FONT_FETCH_LIMITS } from "../src/svg-fonts";

const FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
const FONT_B64 = Buffer.from(FONT_BYTES).toString("base64");
const IMPORT = "https://fonts.googleapis.com/css2?family=Montserrat:wght@800";
const FONT_URL = "https://fonts.gstatic.com/l/font?kit=abc&skey=def&v=v31";

const svg = (style: string, body = '<text class="t">ITHACA HARBOUR — ΙΘΑΚΗ</text>') =>
  `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` +
  `<defs><style>${style}.t { font-family: 'Montserrat', sans-serif; }</style></defs>${body}</svg>`;

const fontFace = (source: string) =>
  `@font-face { font-family: 'Montserrat'; font-weight: 800; src: ${source}; }`;

describe("staticSvgProblem admits an embedded font and nothing else new (#5784)", () => {
  test("an @font-face whose source is a data: font passes", () => {
    expect(
      staticSvgProblem(svg(fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2')`))),
      "SVG_DATA_FONT_ADMITTED",
    ).toBeUndefined();
  });

  const refused: [string, string, RegExp][] = [
    ["a remote font", fontFace(`url(${FONT_URL}) format('woff2')`), /url\(\) reference/],
    [
      "a data: raster inside @font-face",
      fontFace(`url(data:image/png;base64,${FONT_B64}) format('woff2')`),
      /url\(\) reference/,
    ],
    [
      "a data: font beside a remote one",
      fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2'), url(${FONT_URL})`),
      /url\(\) reference/,
    ],
    [
      "a data: font outside @font-face",
      `.t { background: url(data:font/woff2;base64,${FONT_B64}); }`,
      /url\(\) reference/,
    ],
    ["a Google Fonts @import", `@import url('${IMPORT}');`, /url\(\) reference|@import/],
  ];
  for (const [label, style, why] of refused) {
    test(`${label} is still refused`, () => {
      expect(staticSvgProblem(svg(style)), `SVG_FONT_REFUSED_${label}`).toMatch(why);
    });
  }

  test("a script after an embedded font is still found", () => {
    const style = fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2')`);
    expect(staticSvgProblem(svg(style, "<script>alert(1)</script>"))).toMatch(/script/);
  });
});

describe("staticSvgProblem admits a raster layer in an <image> and nowhere else (#5784)", () => {
  const RASTER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
  const doc = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${body}</svg>`;

  for (const [label, body] of [
    [
      "a JPEG href",
      `<g id="layer-background"><image href="data:image/jpeg;base64,${RASTER}" width="10" height="10"/></g>`,
    ],
    ["a PNG xlink:href", `<image x="0" xlink:href='data:image/png;base64,${RASTER}'/>`],
    [
      "a WebP href across lines",
      `<image\n  href="data:image/webp;base64,${RASTER.slice(0, 4)}\n${RASTER.slice(4)}"/>`,
    ],
  ] as const) {
    test(`${label} on an <image> passes`, () => {
      expect(staticSvgProblem(doc(body)), `SVG_RASTER_ADMITTED_${label}`).toBeUndefined();
    });
  }

  for (const [label, body, why] of [
    ["an embedded SVG", `<image href="data:image/svg+xml;base64,${RASTER}"/>`, /reference outside/],
    ["a raster on a <use>", `<use href="data:image/png;base64,${RASTER}"/>`, /reference outside/],
    [
      "a raster on a link",
      `<a href="data:image/png;base64,${RASTER}"><rect/></a>`,
      /reference outside/,
    ],
    ["a remote image", `<image href="https://example.org/a.png"/>`, /reference outside/],
    [
      "a handler beside a raster",
      `<image href="data:image/png;base64,${RASTER}" onload="x()"/>`,
      /event-handler/,
    ],
    [
      "a raster in CSS",
      `<rect style="fill: url(data:image/png;base64,${RASTER})"/>`,
      /url\(\) reference/,
    ],
  ] as const) {
    test(`${label} is still refused`, () => {
      expect(staticSvgProblem(doc(body)), `SVG_RASTER_REFUSED_${label}`).toMatch(why);
    });
  }
});

describe("embedGoogleFonts (#5784)", () => {
  /** A transport that serves the stylesheet and the font, and records requests. */
  function transport(
    css = fontFace(`url(${FONT_URL}) format('woff2')`),
    font: Response = new Response(FONT_BYTES, { headers: { "Content-Type": "font/woff2" } }),
  ) {
    const calls: string[] = [];
    const send = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      expect(new Headers(init?.headers).get("User-Agent")).toMatch(/Chrome/);
      if (url.startsWith("https://fonts.googleapis.com/")) {
        return new Response(`/* latin */\n${css}\n`, { headers: { "Content-Type": "text/css" } });
      }
      // Any other host would serve the font too: only the embedder's own
      // host rule keeps it out.
      if (url === FONT_URL || url.startsWith("https://fonts.example.org/")) return font;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { calls, send };
  }

  test("a Google Fonts @import becomes an inline @font-face that passes the static check", async () => {
    const { calls, send } = transport();
    const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
    expect(result.embedded).toEqual([IMPORT]);
    expect(result.dropped).toEqual([]);
    expect(result.svg).not.toContain("@import");
    expect(result.svg, "SVG_FONT_EMBEDDED").toContain(
      `url(data:font/woff2;base64,${FONT_B64}) format('woff2')`,
    );
    expect(staticSvgProblem(result.svg)).toBeUndefined();
    // The stylesheet is asked for a subset covering the SVG's own text.
    const asked = new URL(calls[0]);
    expect(asked.origin + asked.pathname).toBe("https://fonts.googleapis.com/css2");
    expect(asked.searchParams.get("family")).toBe("Montserrat:wght@800");
    // Printable ASCII and Latin-1 for editing, plus the SVG's own Greek.
    const glyphs = asked.searchParams.get("text") ?? "";
    for (const char of "AZaz09 ?éÿΙΘΑΚΗ") expect(glyphs, `SVG_FONT_SUBSET_${char}`).toContain(char);
    expect(calls[1]).toBe(FONT_URL);
  });

  test("an &amp; in the XML is an & in the stylesheet URL", async () => {
    const { calls, send } = transport();
    await embedGoogleFonts(svg(`@import url("${IMPORT}&amp;family=Lora&amp;display=swap");`), send);
    expect(new URL(calls[0]).searchParams.getAll("family")).toEqual([
      "Montserrat:wght@800",
      "Lora",
    ]);
  });

  test("an @import from any other host is left for the static check to refuse", async () => {
    const { calls, send } = transport();
    const other = svg(`@import url('https://fonts.example.org/css2?family=X');`);
    const result = await embedGoogleFonts(other, send);
    expect(calls).toHaveLength(0);
    expect(result.svg).toBe(other);
    expect(staticSvgProblem(result.svg), "SVG_OTHER_IMPORT_REFUSED").toMatch(/url\(\)|@import/);
  });

  const failures: [string, ReturnType<typeof transport>][] = [
    ["the font cannot be fetched", transport(undefined, new Response("gone", { status: 410 }))],
    [
      "the stylesheet points outside fonts.gstatic.com",
      transport(fontFace(`url(https://fonts.example.org/x.woff2) format('woff2')`)),
    ],
    ["the stylesheet holds more than @font-face", transport(`body { color: red; }`)],
  ];
  for (const [label, { calls, send }] of failures) {
    test(`when ${label}, the import is dropped and named, and nothing remote remains`, async () => {
      const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
      expect(calls.filter((url) => url.startsWith("https://fonts.example.org/"))).toEqual([]);
      expect(result.embedded).toEqual([]);
      expect(result.dropped, `SVG_FONT_DROPPED_${label}`).toHaveLength(1);
      expect(result.dropped[0]).toStartWith(IMPORT);
      expect(result.svg).not.toContain("@import");
      expect(result.svg).not.toContain("https://");
      expect(staticSvgProblem(result.svg)).toBeUndefined();
    });
  }

  test("an oversized font is dropped rather than written", async () => {
    const big = new Uint8Array(FONT_FETCH_LIMITS.maxBytes + 1);
    const { send } = transport(undefined, new Response(big));
    const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
    expect(result.dropped).toHaveLength(1);
    expect(result.svg).not.toContain("base64");
  });

  test("an SVG with no import is returned untouched, with no request", async () => {
    const { calls, send } = transport();
    const plain = svg("");
    expect(await embedGoogleFonts(plain, send)).toEqual({ svg: plain, embedded: [], dropped: [] });
    expect(calls).toHaveLength(0);
  });
});
