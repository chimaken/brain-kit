/**
 * The PNG reader and writer behind Nano Banana 3 hard masks, and the mask
 * checks and conversion themselves (#5786).
 */
import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";

import { hardMask, hardMaskProblem } from "../src/hard-mask";
import { decodePngAlpha, encodeGrayPng, PngError } from "../src/png";
import type { ImageInput } from "../src/types";
import { jpeg, png, pixelPng, rgbaMask } from "./image-bytes";

const asInput = (data: Uint8Array, label: string): ImageInput => ({
  data,
  mime: "image/png",
  label,
});

/** The grayscale bytes of an 8-bit gray PNG, row by row, filter bytes dropped. */
function grayPixels(file: Uint8Array): { width: number; height: number; pixels: number[] } {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  expect([file[24], file[25]], "8-bit grayscale").toEqual([8, 0]);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  let at = 8;
  const idat: Uint8Array[] = [];
  while (at < file.length) {
    const length = view.getUint32(at);
    if (String.fromCharCode(...file.subarray(at + 4, at + 8)) === "IDAT") {
      idat.push(file.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const pixels: number[] = [];
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width + 1)], "unfiltered rows").toBe(0);
    pixels.push(...raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)));
  }
  return { width, height, pixels };
}

describe("decodePngAlpha reads every colour type and filter (#5786)", () => {
  test("RGBA at 8 bits, rows filtered None, Sub, Up, Average and Paeth", () => {
    const alphas = [
      [0, 255, 7, 0],
      [255, 0, 0, 128],
      [1, 2, 3, 4],
      [0, 0, 0, 0],
      [200, 0, 255, 9],
    ];
    const rows = alphas.map((line, y) => {
      const row = new Uint8Array(16);
      line.forEach((a, x) => row.set([x * 40, y * 30, 90, a], x * 4));
      return row;
    });
    const decoded = decodePngAlpha(
      pixelPng({ width: 4, height: 5, colorType: 6, rows, bpp: 4, filters: [0, 1, 2, 3, 4] }),
    );
    expect(decoded.width).toBe(4);
    expect([...decoded.alpha], "PNG_ALPHA_RGBA_FILTERS").toEqual(alphas.flat());
  });

  test("gray+alpha at 16 bits keeps the high byte", () => {
    const row = new Uint8Array([0, 0, 0x00, 0x10, 0xff, 0xff, 0xab, 0xcd]);
    const decoded = decodePngAlpha(
      pixelPng({ width: 2, height: 1, colorType: 4, depth: 16, rows: [row], bpp: 4 }),
    );
    expect([...decoded.alpha], "PNG_ALPHA_GRAY16").toEqual([0x00, 0xab]);
  });

  test("a 2-bit palette takes its alpha from tRNS, and indices past it are opaque", () => {
    // Indices 0, 1, 2, 3 packed into one byte: 00 01 10 11.
    const decoded = decodePngAlpha(
      pixelPng({
        width: 4,
        height: 1,
        colorType: 3,
        depth: 2,
        rows: [new Uint8Array([0b00011011])],
        bpp: 1,
        plte: [0, 0, 0, 255, 255, 255, 9, 9, 9, 1, 1, 1],
        trns: [0, 77],
      }),
    );
    expect([...decoded.alpha], "PNG_ALPHA_PALETTE").toEqual([0, 77, 255, 255]);
  });

  test("RGB with a tRNS key colour is transparent exactly there", () => {
    const row = new Uint8Array([1, 2, 3, 9, 9, 9, 1, 2, 3]);
    const decoded = decodePngAlpha(
      pixelPng({
        width: 3,
        height: 1,
        colorType: 2,
        rows: [row],
        bpp: 3,
        trns: [0, 1, 0, 2, 0, 3],
      }),
    );
    expect([...decoded.alpha], "PNG_ALPHA_RGB_KEY").toEqual([0, 255, 0]);
  });

  test("1-bit gray with no tRNS is opaque everywhere", () => {
    const decoded = decodePngAlpha(
      pixelPng({
        width: 9,
        height: 1,
        colorType: 0,
        depth: 1,
        rows: [new Uint8Array([0xaa, 0x80])],
        bpp: 1,
      }),
    );
    expect([...decoded.alpha]).toEqual(Array(9).fill(255));
  });

  test("an interlaced file, a non-PNG and a truncated file are refused, not misread", () => {
    const rows = [new Uint8Array(4)];
    expect(() =>
      decodePngAlpha(
        pixelPng({ width: 1, height: 1, colorType: 6, rows, bpp: 4, interlace: true }),
      ),
    ).toThrow(/interlaced/);
    expect(() => decodePngAlpha(jpeg(4, 4))).toThrow(PngError);
    const whole = rgbaMask(4, 4, () => true);
    expect(() => decodePngAlpha(whole.subarray(0, whole.length - 30))).toThrow(PngError);
  });

  test("encodeGrayPng writes 8-bit grayscale rows as given", () => {
    const pixels = new Uint8Array([0, 255, 255, 0, 7, 8]);
    expect(grayPixels(encodeGrayPng(3, 2, pixels))).toEqual({
      width: 3,
      height: 2,
      pixels: [...pixels],
    });
  });
});

describe("hard masks for Nano Banana 3 (#5786)", () => {
  const base = asInput(png(512, 512), "photos/ithaca.png");
  const box = (x: number, y: number) => x >= 100 && x < 200 && y >= 50 && y < 60;
  const mask = asInput(rgbaMask(512, 512, box), "photos/ithaca-mask.png");

  test("alpha 0 becomes white and everything else black", () => {
    const converted = grayPixels(hardMask(mask));
    expect(converted.width).toBe(512);
    const expected = Array.from({ length: 512 * 512 }, (_, i) =>
      box(i % 512, Math.floor(i / 512)) ? 255 : 0,
    );
    expect(converted.pixels, "HARD_MASK_CONVERTED").toEqual(expected);
    // A partly transparent pixel is kept, not edited.
    const half = pixelPng({
      width: 2,
      height: 1,
      colorType: 6,
      rows: [new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1])],
      bpp: 4,
    });
    expect(grayPixels(hardMask(asInput(half, "m"))).pixels).toEqual([255, 0]);
  });

  test("a mask that fits a base Nano Banana 3 can edit has no problem", () => {
    expect(hardMaskProblem(mask, base), "HARD_MASK_OK").toBeNull();
  });

  test("an EXIF-rotated JPEG base is matched by its displayed size", () => {
    const rotated: ImageInput = { data: jpeg(1024, 512, 6), mime: "image/jpeg", label: "r.jpg" };
    expect(
      hardMaskProblem(
        asInput(
          rgbaMask(512, 1024, () => true),
          "m",
        ),
        rotated,
      ),
    ).toBeNull();
  });

  const problems: [string, ImageInput, ImageInput | undefined, RegExp][] = [
    ["no --ref", mask, undefined, /add one with --ref/],
    [
      "a JPEG mask",
      { data: jpeg(512, 512), mime: "image/jpeg", label: "m.jpg" },
      base,
      /m\.jpg is not a PNG/,
    ],
    [
      "a mask of another size",
      asInput(
        rgbaMask(512, 256, () => true),
        "m.png",
      ),
      base,
      /m\.png is 512x256 but photos\/ithaca\.png is 512x512/,
    ],
    [
      "a mask with nothing to edit",
      asInput(
        rgbaMask(512, 512, () => false),
        "m.png",
      ),
      base,
      /no fully transparent pixel/,
    ],
    [
      "a base below 512x512",
      asInput(
        rgbaMask(500, 500, () => true),
        "m.png",
      ),
      asInput(png(500, 500), "small.png"),
      /small\.png is 500x500; Nano Banana 3 edits under a mask only between 512x512 and 2048x2048/,
    ],
    ["a base above 2048x2048", mask, asInput(png(2049, 2048), "big.png"), /big\.png is 2049x2048/],
    ["a base wider than 8:1", mask, asInput(png(4608, 512), "wide.png"), /wide\.png is 4608x512/],
    ["an unreadable mask", asInput(png(512, 512), "hdr.png"), base, /cannot be read as a mask/],
  ];
  for (const [label, m, b, why] of problems) {
    test(`${label} is refused`, () => {
      expect(hardMaskProblem(m, b), `HARD_MASK_REFUSED_${label}`).toMatch(why);
    });
  }
});
