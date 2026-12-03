/**
 * The Chromium arguments every browser project launches with, ahead of its
 * own (#5291). Chromium otherwise chooses LCD subpixel or grayscale text per
 * composited layer, so the same glyphs could be drawn in either mode from one
 * pass to the next. With LCD text off there is one mode whatever the layer
 * tree does. Why: docs/decisions/deterministic-baseline-raster.md.
 */
export const chromiumTextArgs: readonly string[] = ["--disable-lcd-text"];
