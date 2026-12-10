/**
 * Hard-mask edits on Nano Banana 3 (#5786).
 *
 * `--mask` means one thing on every model: a PNG the size of the first
 * `--ref` whose fully transparent pixels mark what may change, the OpenAI
 * convention. Nano Banana 3 wants the opposite encoding instead: a binary
 * PNG, white (> 127) where the image may change and black where it must not,
 * sent as an image tagged `reference_type: "mask"` beside the base image
 * tagged `base_image`. So the module converts it: alpha 0 becomes white,
 * anything else black.
 *
 * Google's image-generation guide (read 2026-12-10) also requires the mask to
 * be a PNG of the base image's size after EXIF orientation, at least one
 * white pixel, and a base image between 512x512 and the 2K patch budget, at
 * most 8:1. The 2K bucket's square is 2048x2048, so that is the ceiling here.
 */

import { imageHeader, isPng } from "@schlessera/brain-common/internal/image-header";

import { decodePngAlpha, encodeGrayPng, PngError } from "./png.js";
import type { ImageInput } from "./types.js";

const BASE_LIMITS = { minPixels: 512 * 512, maxPixels: 2048 * 2048, maxRatio: 8 } as const;

/** The mask's alpha, or why it cannot be read as one. */
function maskAlpha(
  mask: ImageInput,
): { width: number; height: number; alpha: Uint8Array } | string {
  const name = mask.label ?? "the mask";
  if (!isPng(mask.data)) {
    return `${name} is not a PNG; a mask is a PNG whose transparent pixels mark what may change.`;
  }
  try {
    return decodePngAlpha(mask.data);
  } catch (error) {
    if (error instanceof PngError) return `${name} cannot be read as a mask: ${error.message}.`;
    throw error;
  }
}

/**
 * Why Nano Banana 3 cannot take this mask on this first reference, or null
 * when it can. Routing calls it to keep such a request off Nano Banana 3, and
 * the provider calls it again for a direct caller; neither pays for a request
 * the API would refuse.
 */
export function hardMaskProblem(mask: ImageInput, base: ImageInput | undefined): string | null {
  if (!base) return "--mask applies to the first --ref image; add one with --ref.";
  const baseName = base.label ?? "the first --ref image";
  const header = imageHeader(base.data);
  if (!header) return `Cannot read the width and height of ${baseName}.`;
  const pixels = header.width * header.height;
  const ratio = Math.max(header.width, header.height) / Math.min(header.width, header.height);
  if (
    pixels < BASE_LIMITS.minPixels ||
    pixels > BASE_LIMITS.maxPixels ||
    ratio > BASE_LIMITS.maxRatio
  ) {
    return (
      `${baseName} is ${header.width}x${header.height}; Nano Banana 3 edits under a mask only ` +
      `between 512x512 and 2048x2048 pixels, at most 8:1.`
    );
  }
  const read = maskAlpha(mask);
  if (typeof read === "string") return read;
  const name = mask.label ?? "the mask";
  if (read.width !== header.width || read.height !== header.height) {
    return `${name} is ${read.width}x${read.height} but ${baseName} is ${header.width}x${header.height}; the mask must match the first --ref exactly.`;
  }
  if (!read.alpha.includes(0)) {
    return `${name} has no fully transparent pixel, so nothing may change; make the area to edit transparent.`;
  }
  return null;
}

/** The mask as Nano Banana 3 reads it: white where alpha is 0, black elsewhere. */
export function hardMask(mask: ImageInput): Uint8Array {
  const read = maskAlpha(mask);
  if (typeof read === "string") throw new PngError(read);
  const binary = read.alpha.map((a) => (a === 0 ? 255 : 0));
  return encodeGrayPng(read.width, read.height, binary);
}
