/**
 * The static-SVG check for GPT Image 2.6 `output_format: "svg"` (#3784) and
 * Nano Banana 3 `svg_layering` (#5784).
 *
 * OpenAI's image-generation guide says authored SVG is static: no scripts,
 * no external resources, no embedded raster images. That is a vendor claim
 * about model output, not a guarantee, and an SVG opened from the brain runs
 * whatever it carries. So the text is checked before anything is written,
 * and anything that could run code or fetch from elsewhere is refused.
 *
 * The check is deliberately textual and conservative: it scans the whole
 * document, CDATA, comments and text included. A false positive refuses one
 * picture with a reason; a false negative would write active content into
 * the brain. `lintDocument` in render-template covers scripts and fetching
 * elements for local markdown SVGs, but not event handlers, `foreignObject`
 * or links, and this module does not depend on it.
 *
 * Two things are admitted that the first version refused, both for Nano
 * Banana 3 layered SVGs (#5784), both rulings of 2026-12-10:
 * - an `@font-face` rule whose every source is a `data:` font, which is how
 *   such an SVG carries its web font once the module has embedded it;
 * - a PNG, JPEG or WebP `data:` raster as the `href` of an `<image>`, which
 *   is how such an SVG carries a painted layer (seen live).
 * Each is checked whole and then left out of the scan. A remote font, an
 * embedded SVG, a raster anywhere else and every other `url()` are still
 * refused.
 */

/** What makes an SVG not static, each with the reason shown to the user. */
const ACTIVE: [RegExp, string][] = [
  [/<!DOCTYPE|<!ENTITY/i, "a DOCTYPE or entity declaration"],
  [/<\s*(?:[a-z][\w.-]*:)?script\b/i, "a <script> element"],
  [/<\s*(?:[a-z][\w.-]*:)?foreignObject\b/i, "a <foreignObject> element"],
  [
    /<\s*(?:[a-z][\w.-]*:)?(?:iframe|object|embed|audio|video|handler|listener)\b/i,
    "an embedding or handler element",
  ],
  // An attribute named on*: whitespace, then the name, then `=`.
  [/[\s"'/]on[a-z][\w.-]*\s*=/i, "an event-handler attribute"],
  // Any link that is not a same-document fragment: external, data: (an
  // embedded raster) and javascript: alike.
  [
    /(?:^|[\s"'])(?:[a-z][\w.-]*:)?(?:href|src)\s*=\s*(?!["']\s*#)/i,
    "a reference outside the document",
  ],
  [/url\(\s*(?!["']?\s*#)/i, "a url() reference outside the document"],
  [/@import\b/i, "a stylesheet @import"],
];

/** An inline font source: a `data:` URL of a font type, base64, nothing else. */
const DATA_FONT_SOURCE =
  /url\(\s*(['"]?)data:font\/(?:woff2|woff|ttf|otf);base64,[A-Za-z0-9+/]+={0,2}\1\s*\)/gi;

/**
 * `text` without its `@font-face` rules whose every source is an inline font.
 * A rule with any other `url()`, or with none, stays in to be scanned.
 */
function withoutEmbeddedFonts(text: string): string {
  return text.replace(/@font-face\s*\{[^{}<>]*\}/gi, (rule) => {
    const sources = rule.match(DATA_FONT_SOURCE)?.length ?? 0;
    const urls = rule.match(/url\(/gi)?.length ?? 0;
    return sources > 0 && sources === urls ? "" : rule;
  });
}

/** A raster layer: an `<image>` href that is a PNG, JPEG or WebP `data:` URL. */
const DATA_RASTER_HREF =
  /(\s(?:xlink:)?href\s*=\s*)(["'])data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+\2/gi;

/** `text` with each `<image>` raster layer's `data:` href read as a fragment. */
function withoutRasterLayers(text: string): string {
  return text.replace(/<\s*image\b[^<>]*>/gi, (tag) =>
    tag.replace(
      DATA_RASTER_HREF,
      (_match, name: string, quote: string) => `${name}${quote}#${quote}`,
    ),
  );
}

/** Why `text` is not a static SVG, or `undefined` when it is one. */
export function staticSvgProblem(text: string): string | undefined {
  const start = text
    .replace(/^\uFEFF/, "")
    .trimStart()
    .replace(/^<\?xml[^>]*\?>\s*/i, "");
  if (!/^<\s*svg[\s>]/i.test(start)) return "it is not an SVG document";
  const scanned = withoutRasterLayers(withoutEmbeddedFonts(text));
  for (const [pattern, what] of ACTIVE) {
    if (pattern.test(scanned)) return `it contains ${what}`;
  }
  return undefined;
}
