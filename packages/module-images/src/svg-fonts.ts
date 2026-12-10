/**
 * Web fonts in a Nano Banana 3 layered SVG, embedded (#5784).
 *
 * The SVG that `svg_layering` returns styles its editable text with a Google
 * Fonts stylesheet: `@import url('https://fonts.googleapis.com/css2?…')`. An
 * SVG in the brain must not fetch anything when it is opened, so the static
 * check (`staticSvgProblem`) refuses every `@import`. The maintainer ruled
 * (2026-12-10, #5784) that the module fetches such a font once, when the image
 * is made, and writes it into the SVG as an `@font-face` with a `data:` source.
 *
 * Only a stylesheet on `fonts.googleapis.com` is fetched, and only font files
 * on `fonts.gstatic.com`. An `@import` from anywhere else is left in place, so
 * the static check still refuses it. A Google font that cannot be fetched is
 * not a reason to discard a paid answer: its `@import` is removed, the text
 * falls back to the next family in its `font-family` list, and the caller is
 * told which stylesheet was dropped.
 */

import { fetchBounded } from "@schlessera/brain-common/internal/bounded-http";

/** The bounds on every font request: well above one subset font. */
export const FONT_FETCH_LIMITS = { timeoutMs: 30_000, maxBytes: 2 * 1024 * 1024 };

/**
 * Asked as a modern browser, the stylesheet serves WOFF2; asked as nothing
 * in particular, it serves TrueType at several times the size.
 */
const BROWSER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** An `@import` of a Google Fonts stylesheet, in either quoting. */
const GOOGLE_IMPORT =
  /@import\s+url\(\s*(['"]?)(https:\/\/fonts\.googleapis\.com\/css2?\?[^'")\s<>]+)\1\s*\)\s*;?/gi;

const FONT_MIME: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  truetype: "font/ttf",
  opentype: "font/otf",
};

export interface EmbeddedFonts {
  svg: string;
  /** Stylesheets inlined, as the URLs the SVG named. */
  embedded: string[];
  /** Stylesheets removed because they could not be fetched, with why. */
  dropped: string[];
}

/**
 * The glyphs a subset must cover: printable ASCII and Latin-1, so the text
 * can be edited in most Latin languages, plus every other character the SVG
 * itself uses outside its markup.
 */
function subsetText(svg: string): string {
  const chars = new Set<string>();
  for (let code = 0x20; code <= 0x7e; code++) chars.add(String.fromCharCode(code));
  for (let code = 0xa0; code <= 0xff; code++) chars.add(String.fromCharCode(code));
  const text = svg.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]*>/g, "");
  for (const char of text) if (char.trim()) chars.add(char);
  return [...chars].join("");
}

async function get(url: string, fetchImpl: typeof fetch | undefined): Promise<Uint8Array> {
  const response = await fetchBounded(
    url,
    { headers: { "User-Agent": BROWSER_AGENT }, redirect: "error" },
    { ...FONT_FETCH_LIMITS, fetch: fetchImpl, what: "font" },
  );
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
  return response.body;
}

/** The stylesheet with each font file inlined, or why it cannot be. */
async function inline(css: string, fetchImpl: typeof fetch | undefined): Promise<string> {
  const blocks = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/@font-face\s*\{[^{}]*\}/g) ?? [];
  if (
    blocks.length === 0 ||
    css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/@font-face\s*\{[^{}]*\}/g, "")
      .trim()
  ) {
    throw new Error("the stylesheet is not @font-face rules alone");
  }
  const out: string[] = [];
  for (const block of blocks) {
    const sources = [
      ...block.matchAll(
        /url\(\s*(['"]?)([^'")\s]+)\1\s*\)\s*format\(\s*['"]?([a-z0-9]+)['"]?\s*\)/gi,
      ),
    ];
    if (sources.length !== (block.match(/url\(/gi) ?? []).length || sources.length === 0) {
      throw new Error("a font source has no format");
    }
    let embedded = block;
    for (const [whole, , url, format] of sources) {
      const mime = FONT_MIME[format.toLowerCase()];
      if (!mime) throw new Error(`unsupported font format ${format}`);
      if (!url.startsWith("https://fonts.gstatic.com/"))
        throw new Error(`a font outside fonts.gstatic.com`);
      const data = Buffer.from(await get(url, fetchImpl)).toString("base64");
      embedded = embedded.replace(whole, `url(data:${mime};base64,${data}) format('${format}')`);
    }
    // The rule lands inside an SVG <style>, which is XML text.
    if (/[<&]/.test(embedded)) throw new Error("the stylesheet holds characters XML would misread");
    out.push(embedded);
  }
  return out.join("\n");
}

/**
 * `svg` with every Google Fonts `@import` replaced by its fonts, inlined as
 * `data:` sources. Never throws: a stylesheet that cannot be inlined is
 * removed and listed in `dropped`.
 */
export async function embedGoogleFonts(
  svg: string,
  fetchImpl?: typeof fetch,
): Promise<EmbeddedFonts> {
  const imports = [...svg.matchAll(GOOGLE_IMPORT)];
  if (imports.length === 0) return { svg, embedded: [], dropped: [] };
  const glyphs = subsetText(svg);
  const embedded: string[] = [];
  const dropped: string[] = [];
  let result = svg;
  for (const [whole, , named] of imports) {
    // XML text: `&amp;` in the document is `&` in the URL.
    const url = new URL(named.replace(/&amp;/g, "&"));
    if (!url.searchParams.has("text")) url.searchParams.set("text", glyphs);
    let replacement = "";
    try {
      const css = new TextDecoder("utf-8", { fatal: true }).decode(await get(url.href, fetchImpl));
      replacement = await inline(css, fetchImpl);
      embedded.push(named);
    } catch (error) {
      dropped.push(`${named} (${(error as Error).message})`);
    }
    result = result.replace(whole, replacement);
  }
  return { svg: result, embedded, dropped };
}
