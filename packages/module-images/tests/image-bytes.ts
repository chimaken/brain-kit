// Header-only image bytes for the markup checks (#3785). Each carries just
// enough of its format for a header reader: the pixels are never decoded.
// `pixelPng` and `rgbaMask` are the exception: real pixels, for the hard-mask
// conversion (#5786).

import { deflateSync } from "node:zlib";

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const chunk = (type: string, data: number[]) => [
  ...be32(data.length),
  ...Buffer.from(type),
  ...data,
  0,
  0,
  0,
  0,
];

/** A PNG with an IHDR of this size. Colour type 6 is RGBA; 2 is RGB. */
export function png(
  width: number,
  height: number,
  opts: { colorType?: number; trns?: boolean } = {},
): Uint8Array {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...be32(width), ...be32(height), 8, opts.colorType ?? 6, 0, 0, 0]),
    ...(opts.trns ? chunk("tRNS", [0, 0, 0, 0, 0, 0]) : []),
    ...chunk("IDAT", [0]),
    ...chunk("IEND", []),
  ]);
}

/** A baseline JPEG whose SOF0 stores this size, with an optional EXIF orientation. */
export function jpeg(width: number, height: number, orientation?: number): Uint8Array {
  const app1 =
    orientation === undefined
      ? []
      : (() => {
          // "Exif\0\0", big-endian TIFF header, IFD0 with one Orientation entry.
          const body = [
            ...Buffer.from("Exif"),
            0,
            0,
            0x4d,
            0x4d,
            0,
            42,
            0,
            0,
            0,
            8,
            0,
            1,
            0x01,
            0x12,
            0,
            3,
            0,
            0,
            0,
            1,
            0,
            orientation,
            0,
            0,
            0,
            0,
            0,
            0,
          ];
          return [0xff, 0xe1, ((body.length + 2) >> 8) & 255, (body.length + 2) & 255, ...body];
        })();
  const sof = [
    0xff,
    0xc0,
    0,
    11,
    8,
    (height >> 8) & 255,
    height & 255,
    (width >> 8) & 255,
    width & 255,
    1,
    1,
    0x11,
    0,
  ];
  return new Uint8Array([0xff, 0xd8, ...app1, ...sof, 0xff, 0xd9]);
}

/** An extended-format (VP8X) WebP whose canvas is this size. */
export function webp(width: number, height: number): Uint8Array {
  const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  return new Uint8Array([
    ...Buffer.from("RIFF"),
    22,
    0,
    0,
    0,
    ...Buffer.from("WEBP"),
    ...Buffer.from("VP8X"),
    10,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...le24(width - 1),
    ...le24(height - 1),
  ]);
}

/**
 * A PNG with real pixels (#5786): `rows` are the unfiltered scanline bytes,
 * each row filtered with `filters[y % filters.length]` (0 None, 1 Sub, 2 Up,
 * 3 Average, 4 Paeth), so a reader is exercised on every filter type.
 */
export function pixelPng(opts: {
  width: number;
  height: number;
  colorType: number;
  depth?: number;
  rows: Uint8Array[];
  bpp: number;
  filters?: number[];
  plte?: number[];
  trns?: number[];
  interlace?: boolean;
}): Uint8Array {
  const filters = opts.filters ?? [0];
  const out: number[] = [];
  opts.rows.forEach((row, y) => {
    const prev = y > 0 ? opts.rows[y - 1] : new Uint8Array(row.length);
    const filter = filters[y % filters.length];
    out.push(filter);
    for (let x = 0; x < row.length; x++) {
      const a = x >= opts.bpp ? row[x - opts.bpp] : 0;
      const b = prev[x];
      const c = x >= opts.bpp ? prev[x - opts.bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a),
        pb = Math.abs(p - b),
        pc = Math.abs(p - c);
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][
        filter
      ];
      out.push((row[x] - predictor) & 255);
    }
  });
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [
      ...be32(opts.width),
      ...be32(opts.height),
      opts.depth ?? 8,
      opts.colorType,
      0,
      0,
      opts.interlace ? 1 : 0,
    ]),
    ...(opts.plte ? chunk("PLTE", opts.plte) : []),
    ...(opts.trns ? chunk("tRNS", opts.trns) : []),
    ...chunk("IDAT", [...deflateSync(new Uint8Array(out))]),
    ...chunk("IEND", []),
  ]);
}

/** An RGBA mask: alpha 0 where `clear(x, y)`, opaque black elsewhere. */
export function rgbaMask(
  width: number,
  height: number,
  clear: (x: number, y: number) => boolean,
): Uint8Array {
  const rows = Array.from({ length: height }, (_, y) => {
    const row = new Uint8Array(width * 4);
    for (let x = 0; x < width; x++) row[x * 4 + 3] = clear(x, y) ? 0 : 255;
    return row;
  });
  return pixelPng({ width, height, colorType: 6, rows, bpp: 4, filters: [0, 1, 2, 3, 4] });
}
