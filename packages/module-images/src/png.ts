/**
 * Just enough PNG to turn an alpha mask into Nano Banana 3's binary mask
 * (#5786), on `node:zlib` with no dependency: read each pixel's alpha, and
 * write an 8-bit grayscale image.
 *
 * The reader takes every colour type (gray, RGB, palette, gray+alpha, RGBA)
 * at every bit depth the PNG specification allows, with `tRNS`
 * transparency. It refuses an interlaced (Adam7) file rather than reading it
 * wrongly. A pixel with no alpha information is opaque.
 */

import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
/** Channels per pixel, by colour type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** A mask is read in full; this bounds the inflated pixel data. */
const MAX_PIXELS = 67_108_864;

export class PngError extends Error {}

interface Chunk {
  type: string;
  data: Uint8Array;
}

function chunks(png: Uint8Array): Chunk[] {
  if (png.length < 8 || SIGNATURE.some((byte, i) => png[i] !== byte)) {
    throw new PngError("not a PNG");
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Chunk[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = view.getUint32(at);
    if (at + 12 + length > png.length) throw new PngError("a truncated chunk");
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    out.push({ type, data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
    if (type === "IEND") break;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undo the per-row filters in place; `bpp` is whole bytes per pixel, at least 1. */
function unfilter(raw: Uint8Array, rowBytes: number, height: number, bpp: number): Uint8Array {
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const line = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    const row = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[row - rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? out[row - rowBytes + x - bpp] : 0;
      const value =
        filter === 0
          ? line[x]
          : filter === 1
            ? line[x] + a
            : filter === 2
              ? line[x] + b
              : filter === 3
                ? line[x] + ((a + b) >> 1)
                : filter === 4
                  ? line[x] + paeth(a, b, c)
                  : -1;
      if (value < 0) throw new PngError(`an unknown row filter ${filter}`);
      out[row + x] = value & 0xff;
    }
  }
  return out;
}

/** Each pixel's alpha, 0-255, row by row. */
export function decodePngAlpha(png: Uint8Array): {
  width: number;
  height: number;
  alpha: Uint8Array;
} {
  const all = chunks(png);
  const header = all.find((c) => c.type === "IHDR");
  if (!header || header.data.length < 13) throw new PngError("no IHDR chunk");
  const ihdr = new DataView(header.data.buffer, header.data.byteOffset, 13);
  const width = ihdr.getUint32(0);
  const height = ihdr.getUint32(4);
  const depth = header.data[8];
  const colorType = header.data[9];
  const channels = CHANNELS[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) {
    throw new PngError(`an unsupported colour type ${colorType} at ${depth} bits`);
  }
  if (header.data[12] !== 0)
    throw new PngError("an interlaced PNG; save the mask without interlacing");
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) {
    throw new PngError(`an image of ${width}x${height}`);
  }
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const compressed = Buffer.concat(all.filter((c) => c.type === "IDAT").map((c) => c.data));
  let raw: Uint8Array;
  try {
    raw = inflateSync(compressed, { maxOutputLength: (rowBytes + 1) * height });
  } catch {
    throw new PngError("pixel data that does not inflate");
  }
  if (raw.length !== (rowBytes + 1) * height) throw new PngError("pixel data of the wrong length");
  const pixels = unfilter(raw, rowBytes, height, Math.max(1, (channels * depth) >> 3));

  const sample = (row: number, index: number): number => {
    // The `index`-th sample of the row, scaled to 0-255 for 1-8 bit depths
    // and kept raw (0-65535) for 16.
    if (depth === 16) return (pixels[row + index * 2] << 8) | pixels[row + index * 2 + 1];
    if (depth === 8) return pixels[row + index];
    const perByte = 8 / depth;
    const byte = pixels[row + Math.floor(index / perByte)];
    const shift = 8 - depth * ((index % perByte) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const trns = all.find((c) => c.type === "tRNS")?.data;
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const first = x * channels;
      let a = 255;
      if (colorType === 6 || colorType === 4) {
        const value = sample(row, first + channels - 1);
        a = depth === 16 ? value >> 8 : value;
      } else if (colorType === 3) {
        const index = sample(row, first);
        a = trns && index < trns.length ? trns[index] : 255;
      } else if (trns) {
        // Gray or RGB: one transparent colour, each sample a 2-byte field.
        const key = new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
        let match = trns.length >= channels * 2;
        for (let c = 0; match && c < channels; c++) {
          match = sample(row, first + c) === key.getUint16(c * 2);
        }
        if (match) a = 0;
      }
      alpha[y * width + x] = a;
    }
  }
  return { width, height, alpha };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(Buffer.from(type, "latin1"), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An 8-bit grayscale PNG of `pixels`, one byte per pixel, row by row. */
export function encodeGrayPng(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 0, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(SIGNATURE),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}
