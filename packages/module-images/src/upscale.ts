/**
 * `brain image upscale` (#5785): Nano Banana 3's direct upsampling,
 * `generation_config.image_config.task: "upscale"`.
 *
 * Google's image-generation guide ("Direct upsampling", read 2026-12-10):
 * 1-14 images and no text in `input`, no `aspect_ratio`, `image_size` 2K (the
 * default), 4K or 8K, one output per input in input order. Each input is 16 to
 * 16,384 px a side, at most 8192x8192 in all, between 1:8 and 8:1. 8K needs a
 * 2K-tier input: more than 2,048 patches of 32x32 px, or a long side of 4,096
 * px; a smaller one answers 400 (seen live). Billing is 1,120 input tokens an
 * image at $1.50/M and the output tier's image tokens at $30/M.
 */

import { imageHeader } from "@schlessera/brain-common/internal/image-header";

import type { ImageInput } from "./types.js";

/** The one model that upscales. */
export const UPSCALE_MODEL = "gemini-nano-banana-3";

export const UPSCALE_RESOLUTIONS = ["2K", "4K", "8K"] as const;
export type UpscaleResolution = (typeof UPSCALE_RESOLUTIONS)[number];

/** At most this many inputs in one call. */
export const MAX_UPSCALE_INPUTS = 14;

const LIMITS = { minSide: 16, maxSide: 16_384, maxPixels: 8192 * 8192, maxRatio: 8 } as const;
/** An input at least this large is in the 2K tier, the least 8K accepts. */
const TWO_K_TIER = { pixels: 2048 * 32 * 32, longSide: 4096 } as const;
/** Image output tokens per upscaled image at each tier, from the guide. */
const OUTPUT_TOKENS: Record<UpscaleResolution, number> = { "2K": 1680, "4K": 3780, "8K": 11_340 };
const INPUT_TOKENS = 1120;
const RATE = { input: 1.5, imageOut: 30 } as const;

/** Why this input cannot be upscaled to `resolution`, or null when it can. */
export function upscaleProblem(input: ImageInput, resolution: UpscaleResolution): string | null {
  const name = input.label ?? "the image";
  const header = imageHeader(input.data);
  if (!header)
    return `Cannot read the width and height of ${name}; upscale takes PNG, JPEG or WebP.`;
  const { width, height } = header;
  const size = `${name} is ${width}x${height}`;
  if (Math.min(width, height) < LIMITS.minSide || Math.max(width, height) > LIMITS.maxSide) {
    return `${size}; upscale takes 16 to 16,384 px a side.`;
  }
  if (width * height > LIMITS.maxPixels) return `${size}; upscale takes at most 8192x8192 in all.`;
  if (Math.max(width, height) / Math.min(width, height) > LIMITS.maxRatio) {
    return `${size}; upscale takes ratios between 1:8 and 8:1.`;
  }
  if (
    resolution === "8K" &&
    width * height <= TWO_K_TIER.pixels &&
    Math.max(width, height) < TWO_K_TIER.longSide
  ) {
    return `${size}, below the 2K tier that 8K needs; upscale it to 2K first, then that to 8K.`;
  }
  return null;
}

/**
 * The most `count` upscales to `resolution` cost: the guide bills the tier an
 * output actually reaches, capped at the one asked for, so a small input
 * costs less than this.
 */
export function estimateUpscaleCost(count: number, resolution: UpscaleResolution): number {
  return (
    (count * (INPUT_TOKENS * RATE.input + OUTPUT_TOKENS[resolution] * RATE.imageOut)) / 1_000_000
  );
}

/** Where an upscale of `rel` goes by default: beside it, named for the tier. */
export function upscaleOutputName(rel: string, resolution: UpscaleResolution): string {
  return `${rel.replace(/\.[^./\\]+$/, "")}-${resolution.toLowerCase()}.png`;
}
