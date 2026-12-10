/**
 * Live provider tests — real API calls, real money.
 *
 * These are OFF by default and must stay off in CI. Run them deliberately when
 * a provider may have changed under us, from a directory outside the
 * repository: the repository's test preload refuses real network access, and
 * Bun reads `bunfig.toml` from the working directory.
 *
 *     repo="$PWD"; cd "$(mktemp -d)" && BRAIN_IMAGES_LIVE=1 \
 *       bun test --timeout 30000 "$repo/packages/module-images/tests/live.test.ts"
 *
 * A full run costs a few dollars at most and takes a few minutes. The GPT
 * Image 2.5 and 2.6 models are billed per token and OpenAI publishes no per-image
 * figure for them, so there is no exact number to quote.
 * Every image model is exercised individually, because they do not share a
 * schema: this suite is what caught that the Nano Banana 2 and Pro models reject
 * `image/png` and serve JPEG only, and that the bytes arrive inside
 * `steps[].content[]` rather than the `output_image` field the API reference
 * documents.
 *
 * Requires OPENAI_API_KEY and GEMINI_API_KEY.
 */

import { describe, expect, test } from "bun:test";
import { deflateSync, inflateSync } from "zlib";

import { geminiProvider } from "../src/providers/gemini";
import { openaiProvider } from "../src/providers/openai";
import type { ImageInput } from "../src/types";

const LIVE = process.env.BRAIN_IMAGES_LIVE === "1";
const OPENAI_KEY = process.env.OPENAI_API_KEY ?? "";
const GEMINI_KEY = process.env.GEMINI_API_KEY ?? "";

/** bun:test has no runtime `skipIf` on `describe`, so gate at the test level. */
const live = LIVE ? test : test.skip;

const PROMPT = "a single ripe banana on a plain white background, studio photo";
const TIMEOUT = 240_000;

/** Width/height straight out of the file, so the assertion is about the bytes. */
function pngSize(b: Uint8Array): { w: number; h: number } {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { w: view.getUint32(16), h: view.getUint32(20) };
}
function jpegSize(b: Uint8Array): { w: number; h: number } {
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    // SOF0..SOF15, excluding the non-frame markers in that range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    i += 2 + len;
  }
  throw new Error("no JPEG frame header found");
}
const ratio = ({ w, h }: { w: number; h: number }) => w / h;

function isJpeg(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
/**
 * Whether a PNG can actually carry transparency: colour type 6 (RGBA) or 4
 * (grey+alpha), or a palette with a tRNS chunk. Asserting "it is a PNG" would
 * pass just as happily on an opaque RGB image.
 */
function pngHasAlpha(b: Uint8Array): boolean {
  const colourType = b[25];
  if (colourType === 6 || colourType === 4) return true;
  const ascii = Buffer.from(b.subarray(0, Math.min(b.length, 4096))).toString("latin1");
  return ascii.includes("tRNS");
}

/**
 * Alpha statistics decoded from the pixels, not from a header flag: how many
 * pixels are fully transparent and how many carry any visible alpha. A real
 * transparent render has both. Requiring fully opaque (255) pixels as well is
 * NOT a transparency test — the 2026-09-29 samples of both 2.5 models had
 * none, with antialiased edges throughout (#586).
 *
 * Handles 8-bit, non-interlaced RGBA and grey+alpha, which is what the API
 * returns; anything else fails loudly rather than being guessed at.
 */
function pngAlphaCounts(b: Uint8Array): { transparent: number; visible: number } {
  const buf = Buffer.from(b);
  let pos = 8;
  let width = 0,
    height = 0,
    depth = 0,
    colourType = 0,
    interlace = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = colourType === 6 ? 4 : colourType === 4 ? 2 : 0;
  if (depth !== 8 || channels === 0 || interlace !== 0) {
    throw new Error(
      `unsupported PNG layout: depth ${depth}, colour type ${colourType}, interlace ${interlace}`,
    );
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  let prev = Buffer.alloc(stride);
  let transparent = 0,
    visible = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - up), Math.abs(p - c)];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      line[x] = (line[x] + add) & 0xff;
    }
    for (let x = channels - 1; x < stride; x += channels) {
      if (line[x] === 0) transparent++;
      else visible++;
    }
    prev = line;
  }
  return { transparent, visible };
}

/**
 * Whether a WebP declares an alpha channel: an extended (VP8X) file with the
 * alpha flag and an ALPH chunk, or a lossless (VP8L) bitstream with its
 * alpha-is-used bit. This suite has no WebP pixel decoder, so it checks the
 * container, and says so; the decoded pixel counts for both models are
 * recorded on #586.
 */
function webpDeclaresAlpha(b: Uint8Array): boolean {
  const buf = Buffer.from(b);
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP")
    return false;
  const first = buf.toString("latin1", 12, 16);
  if (first === "VP8X") {
    const alphaFlag = (buf[20] & 0x10) !== 0;
    return alphaFlag && buf.includes(Buffer.from("ALPH", "latin1"));
  }
  if (first === "VP8L") return (buf[20 + 4] & 0x10) !== 0;
  return false;
}

function isPng(bytes: Uint8Array): boolean {
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  const crcInput = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return new Uint8Array(out);
}

/**
 * A square RGBA PNG that is opaque except for a transparent hole in the middle.
 * OpenAI reads alpha = 0 as "this is the part you may change", so this is the
 * minimum viable mask — built here rather than committed as a fixture so it
 * always matches the dimensions of whatever image the test generates.
 */
function maskPng(side: number): Uint8Array {
  const raw = Buffer.alloc(side * (side * 4 + 1));
  let p = 0;
  for (let y = 0; y < side; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < side; x++) {
      const hole = x > side * 0.3 && x < side * 0.7 && y > side * 0.3 && y < side * 0.7;
      raw[p++] = 255;
      raw[p++] = 255;
      raw[p++] = 255;
      raw[p++] = hole ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", new Uint8Array(ihdr)),
      chunk("IDAT", new Uint8Array(deflateSync(raw))),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}

describe("live: gemini image models", () => {
  for (const model of [
    "gemini-3.1-flash-lite-image",
    "gemini-3.1-flash-image",
    "gemini-3-pro-image",
  ]) {
    live(
      `${model} generates a JPEG`,
      async () => {
        const result = await geminiProvider.generate(
          model,
          { prompt: PROMPT, resolution: "1K" },
          GEMINI_KEY,
        );
        expect(result.images).toHaveLength(1);
        // Every Gemini image model serves JPEG regardless of what is asked for.
        expect(result.images[0].mime).toBe("image/jpeg");
        expect(isJpeg(result.images[0].data)).toBe(true);
        expect(result.images[0].data.byteLength).toBeGreaterThan(10_000);
      },
      TIMEOUT,
    );

    live(
      `${model} rejects image/png rather than silently converting`,
      async () => {
        // Free: the API refuses before generating anything.
        await expect(
          geminiProvider.generate(model, { prompt: "x", format: "png" }, GEMINI_KEY),
        ).rejects.toThrow(/not supported.*mime_type|image\/png/i);
      },
      TIMEOUT,
    );
  }

  live(
    "an aspect ratio reaches the pixels",
    async () => {
      const result = await geminiProvider.generate(
        "gemini-3.1-flash-lite-image",
        { prompt: PROMPT, aspect: "16:9", resolution: "1K" },
        GEMINI_KEY,
      );
      expect(isJpeg(result.images[0].data)).toBe(true);
      expect(ratio(jpegSize(result.images[0].data))).toBeCloseTo(16 / 9, 0);
    },
    TIMEOUT,
  );

  live(
    "2K is honoured, and is bigger than 1K",
    async () => {
      const twoK = await geminiProvider.generate(
        "gemini-3.1-flash-image",
        { prompt: PROMPT, aspect: "1:1", resolution: "2K" },
        GEMINI_KEY,
      );
      const size = jpegSize(twoK.images[0].data);
      expect(Math.max(size.w, size.h)).toBeGreaterThan(1500);
      expect(ratio(size)).toBeCloseTo(1, 1);
    },
    TIMEOUT,
  );

  live(
    "accepts a reference image for a prompt-described edit",
    async () => {
      const base = await geminiProvider.generate(
        "gemini-3.1-flash-lite-image",
        { prompt: PROMPT, resolution: "1K" },
        GEMINI_KEY,
      );
      const ref: ImageInput = { data: base.images[0].data, mime: "image/jpeg", label: "base.jpg" };
      const edited = await geminiProvider.generate(
        "gemini-3.1-flash-lite-image",
        { prompt: "make the background deep blue", references: [ref], resolution: "1K" },
        GEMINI_KEY,
      );
      expect(isJpeg(edited.images[0].data)).toBe(true);
      expect(Buffer.from(edited.images[0].data).equals(Buffer.from(base.images[0].data))).toBe(
        false,
      );
    },
    TIMEOUT * 2,
  );
});

describe("live: gemini-nano-banana-3 (#5779, #5780)", () => {
  const NB3 = "gemini-nano-banana-3";

  live(
    "gemini-nano-banana-3 generates a PNG by default",
    async () => {
      const started = performance.now();
      const result = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, resolution: "1K" },
        GEMINI_KEY,
      );
      console.log(`${NB3} 1K PNG in ${Math.round(performance.now() - started)} ms`);
      expect(result.images[0].mime).toBe("image/png");
      expect(isPng(result.images[0].data)).toBe(true);
      expect(result.images[0].data.byteLength).toBeGreaterThan(10_000);
    },
    TIMEOUT,
  );

  live(
    "gemini-nano-banana-3 serves JPEG when asked",
    async () => {
      const result = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, resolution: "1K", format: "jpeg" },
        GEMINI_KEY,
      );
      expect(isJpeg(result.images[0].data)).toBe(true);
    },
    TIMEOUT,
  );

  live(
    "gemini-nano-banana-3 returns real alpha on a transparent request",
    async () => {
      const result = await geminiProvider.generate(
        NB3,
        { prompt: "a single ripe banana, isolated", resolution: "1K", transparent: true },
        GEMINI_KEY,
      );
      const bytes = result.images[0].data;
      expect(isPng(bytes)).toBe(true);
      expect(pngHasAlpha(bytes)).toBe(true);
      const { transparent, visible } = pngAlphaCounts(bytes);
      expect(transparent).toBeGreaterThan(0);
      expect(visible).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});

describe("live: gemini-nano-banana-3 shape (#5781)", () => {
  const NB3 = "gemini-nano-banana-3";

  live(
    "gemini-nano-banana-3 honours an extreme 1:8 ratio",
    async () => {
      const result = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, aspect: "1:8", resolution: "1K" },
        GEMINI_KEY,
      );
      expect(ratio(pngSize(result.images[0].data))).toBeCloseTo(1 / 8, 1);
    },
    TIMEOUT,
  );

  live(
    "gemini-nano-banana-3 generates 8K directly",
    async () => {
      const result = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, aspect: "1:1", resolution: "8K" },
        GEMINI_KEY,
      );
      const size = pngSize(result.images[0].data);
      console.log(`${NB3} 8K: ${size.w}x${size.h}`);
      expect(Math.max(size.w, size.h)).toBeGreaterThan(7000);
    },
    TIMEOUT * 2,
  );
});

describe("live: gemini-nano-banana-3 answers (#5782, #5783)", () => {
  const NB3 = "gemini-nano-banana-3";

  live(
    "gemini-nano-banana-3 takes each thinking level and reports the tokens that price it",
    async () => {
      for (const thinking of ["minimal", "high"] as const) {
        const started = performance.now();
        const result = await geminiProvider.generate(
          NB3,
          { prompt: PROMPT, resolution: "1K", thinking },
          GEMINI_KEY,
        );
        console.log(
          `${NB3} 1K at --thinking ${thinking} in ${Math.round(performance.now() - started)} ms, ` +
            `~$${result.costUsd?.toFixed(4)}`,
        );
        expect(isPng(result.images[0].data)).toBe(true);
        // Priced from the reported tokens: above the bare per-image price,
        // because the thinking is billed too.
        expect(result.costUsd).toBeGreaterThan(0.0336);
      }
    },
    TIMEOUT * 2,
  );

  live(
    "gemini-nano-banana-3 returns every image of a several-image answer",
    async () => {
      const result = await geminiProvider.generate(
        NB3,
        {
          prompt:
            "Make two separate images, one after the other: first a ripe banana on white, " +
            "then a green apple on white. Output each as its own image.",
          resolution: "1K",
        },
        GEMINI_KEY,
      );
      expect(result.images.length).toBeGreaterThanOrEqual(2);
      for (const image of result.images) expect(isPng(image.data)).toBe(true);
      expect(result.costUsd).toBeGreaterThan(0.0336 * 2);
    },
    TIMEOUT,
  );
});

describe("live: gemini-nano-banana-3 layered SVG (#5784)", () => {
  live(
    "gemini-nano-banana-3 makes a layered SVG with its web fonts embedded, beside a PNG preview",
    async () => {
      const started = performance.now();
      const result = await geminiProvider.generate(
        "gemini-nano-banana-3",
        {
          prompt:
            "A flat vector badge for the harbour of Ithaca: a small boat, waves, and the title 'ITHACA HARBOUR'.",
          format: "svg",
          aspect: "1:1",
          resolution: "1K",
        },
        GEMINI_KEY,
      );
      const svgPart = result.images.find((i) => i.mime === "image/svg+xml");
      const preview = result.images.find((i) => i.mime === "image/png");
      expect(svgPart).toBeDefined();
      expect(preview && isPng(preview.data)).toBe(true);
      const svg = Buffer.from(svgPart!.data).toString();
      console.log(
        `layered SVG in ${Math.round(performance.now() - started)} ms: ${svg.length} chars, ` +
          `${(svg.match(/<text\b/g) ?? []).length} <text>, ${(svg.match(/<g\b/g) ?? []).length} <g>, ` +
          `${(svg.match(/data:font\//g) ?? []).length} embedded font(s); note: ${result.note ?? "none"}`,
      );
      expect(svg).not.toContain("@import");
      expect(svg).toMatch(/<text\b/);
    },
    TIMEOUT * 2,
  );
});

describe("live: gemini-nano-banana-3 from a video clip (#5790)", () => {
  // No clip ships with the repository: set BRAIN_IMAGES_LIVE_VIDEO to a short
  // one (a few seconds, .mp4, .mov or .webm) to run this case.
  const clipPath = process.env.BRAIN_IMAGES_LIVE_VIDEO ?? "";
  const withClip = LIVE && clipPath ? test : test.skip;
  withClip(
    "a clip goes inline, and through the Files API, and both answer with an image",
    async () => {
      const { uploadVideo } = await import("../src/video");
      const data = new Uint8Array(await Bun.file(clipPath).arrayBuffer());
      const mime = clipPath.endsWith(".mp4")
        ? "video/mp4"
        : clipPath.endsWith(".mov")
          ? "video/quicktime"
          : "video/webm";
      const inline = await geminiProvider.generate(
        "gemini-nano-banana-3",
        { prompt: "A poster of this clip.", references: [{ data, mime }], resolution: "1K" },
        GEMINI_KEY,
      );
      expect(isPng(inline.images[0].data)).toBe(true);
      const uploaded = await uploadVideo(
        { data, mime, label: "live-clip" },
        "https://generativelanguage.googleapis.com/v1beta",
        GEMINI_KEY,
        fetch,
      );
      try {
        expect(uploaded.uri).toStartWith("https://generativelanguage.googleapis.com/");
      } finally {
        await uploaded.remove();
      }
    },
    TIMEOUT * 2,
  );
});

describe("live: gemini-nano-banana-3 grounded in Google Search (#5789)", () => {
  live(
    "a grounded generation reports its searches, their count and Google's suggestions",
    async () => {
      const result = await geminiProvider.generate(
        "gemini-nano-banana-3",
        {
          prompt: "Today's weather in Athens, Greece, as a flat poster with the temperature.",
          resolution: "1K",
          search: true,
        },
        GEMINI_KEY,
      );
      console.log(
        `grounded: ${result.grounding?.searches} searches, ${result.grounding?.suggestions.length} suggestions`,
      );
      expect(isPng(result.images[0].data)).toBe(true);
      expect(result.grounding?.queries.length).toBeGreaterThan(0);
      expect(result.grounding?.searches).toBeGreaterThan(0);
      expect(result.grounding?.suggestions.length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});

describe("live: gemini-nano-banana-3 kept and continued (#5788)", () => {
  live(
    "a kept answer reports an interaction ID that a second, unstored turn continues",
    async () => {
      const NB3 = "gemini-nano-banana-3";
      const first = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, resolution: "1K", keep: true },
        GEMINI_KEY,
      );
      expect(first.interactionId).toBeString();
      const second = await geminiProvider.generate(
        NB3,
        { prompt: "The same banana, now peeled halfway.", continueFrom: first.interactionId },
        GEMINI_KEY,
      );
      console.log(
        `continued ${first.interactionId?.slice(0, 12)}…: ${
          (second.usage as { total_input_tokens?: number })?.total_input_tokens
        } input tokens, not stored`,
      );
      expect(isPng(second.images[0].data)).toBe(true);
      expect(second.interactionId).toBeUndefined();
    },
    TIMEOUT * 2,
  );
});

describe("live: gemini-nano-banana-3 upscale (#5785)", () => {
  live(
    "gemini-nano-banana-3 upscales a 1K image to 2K, keeping its ratio",
    async () => {
      const NB3 = "gemini-nano-banana-3";
      const source = await geminiProvider.generate(
        NB3,
        { prompt: PROMPT, aspect: "1:1", resolution: "1K" },
        GEMINI_KEY,
      );
      const started = performance.now();
      const result = await geminiProvider.generate(
        NB3,
        {
          prompt: "",
          references: [{ data: source.images[0].data, mime: source.images[0].mime }],
          upscale: true,
          resolution: "2K",
        },
        GEMINI_KEY,
      );
      const before = pngSize(source.images[0].data);
      const after = pngSize(result.images[0].data);
      console.log(
        `upscale ${before.w}x${before.h} → ${after.w}x${after.h} in ` +
          `${Math.round(performance.now() - started)} ms, ~$${result.costUsd?.toFixed(4)}`,
      );
      expect(result.images).toHaveLength(1);
      expect(after.w).toBeGreaterThan(before.w);
      expect(ratio(after)).toBeCloseTo(ratio(before), 2);
    },
    TIMEOUT * 2,
  );
});

describe("live: openai image models", () => {
  for (const model of [
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
  ]) {
    live(
      `${model} generates a PNG at the requested size`,
      async () => {
        const result = await openaiProvider.generate(
          model,
          { prompt: PROMPT, quality: "low", size: "1024x1024", format: "png" },
          OPENAI_KEY,
        );
        expect(isPng(result.images[0].data)).toBe(true);
        expect(pngSize(result.images[0].data)).toEqual({ w: 1024, h: 1024 });
      },
      TIMEOUT,
    );

    live(
      `${model} turns an aspect ratio into pixels of that shape`,
      async () => {
        // OpenAI has no aspect parameter; the module computes a legal size.
        const result = await openaiProvider.generate(
          model,
          { prompt: PROMPT, aspect: "16:9", quality: "low", format: "png" },
          OPENAI_KEY,
        );
        const size = pngSize(result.images[0].data);
        expect(ratio(size)).toBeCloseTo(16 / 9, 0);
        expect(size.w % 16).toBe(0);
        expect(size.h % 16).toBe(0);
      },
      TIMEOUT,
    );
  }

  for (const model of [
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
  ]) {
    live(
      `${model} returns a PNG with real alpha for a transparent background`,
      async () => {
        const result = await openaiProvider.generate(
          model,
          {
            prompt:
              "a single red circle with transparent margins, no shadow, no text, no checkerboard",
            transparent: true,
            quality: "low",
            size: "1024x1024",
            format: "png",
          },
          OPENAI_KEY,
        );
        expect(result.model).toBe(model);
        const bytes = result.images[0].data;
        expect(isPng(bytes)).toBe(true);
        expect(pngHasAlpha(bytes)).toBe(true);
        // Both kinds of pixel, decoded: a painted checkerboard or an ignored
        // parameter has no alpha-zero pixels at all.
        const { transparent, visible } = pngAlphaCounts(bytes);
        expect(transparent).toBeGreaterThan(0);
        expect(visible).toBeGreaterThan(0);
      },
      TIMEOUT,
    );

    live(
      `${model} returns a WebP that declares alpha for a transparent background`,
      async () => {
        const result = await openaiProvider.generate(
          model,
          {
            prompt:
              "a single red circle with transparent margins, no shadow, no text, no checkerboard",
            transparent: true,
            quality: "low",
            size: "1024x1024",
            format: "webp",
          },
          OPENAI_KEY,
        );
        expect(webpDeclaresAlpha(result.images[0].data)).toBe(true);
      },
      TIMEOUT,
    );
  }

  live(
    "edits with a reference image over multipart",
    async () => {
      const base = await openaiProvider.generate(
        "gpt-image-2.6-sunburst",
        { prompt: PROMPT, quality: "low", size: "1024x1024", format: "png" },
        OPENAI_KEY,
      );
      const edited = await openaiProvider.generate(
        "gpt-image-2.6-flare",
        {
          prompt: "put the banana on a deep blue background",
          quality: "low",
          size: "1024x1024",
          references: [{ data: base.images[0].data, mime: "image/png", label: "base.png" }],
        },
        OPENAI_KEY,
      );
      expect(isPng(edited.images[0].data)).toBe(true);
      expect(Buffer.from(edited.images[0].data).equals(Buffer.from(base.images[0].data))).toBe(
        false,
      );
    },
    TIMEOUT * 2,
  );

  live(
    "returns a changed PNG from a masked edit request",
    async () => {
      const base = await openaiProvider.generate(
        "gpt-image-2.6-sunburst",
        { prompt: PROMPT, quality: "low", size: "1024x1024", format: "png" },
        OPENAI_KEY,
      );
      const edited = await openaiProvider.generate(
        "gpt-image-2.6-flare",
        {
          prompt: "put a bright red apple here",
          quality: "low",
          size: "1024x1024",
          references: [{ data: base.images[0].data, mime: "image/png", label: "base.png" }],
          mask: { data: maskPng(1024), mime: "image/png", label: "mask.png" },
        },
        OPENAI_KEY,
      );
      expect(isPng(edited.images[0].data)).toBe(true);
      expect(Buffer.from(edited.images[0].data).equals(Buffer.from(base.images[0].data))).toBe(
        false,
      );
    },
    TIMEOUT * 2,
  );
});

/**
 * One base image, reused by every reference test below. Created lazily so the
 * suite spends nothing when it is skipped — a `beforeAll` would bill on every
 * ordinary CI run.
 */
let sharedBase: { data: Uint8Array; mime: string } | null = null;
async function baseImage() {
  if (!sharedBase) {
    const r = await geminiProvider.generate(
      "gemini-3.1-flash-lite-image",
      { prompt: PROMPT, resolution: "1K" },
      GEMINI_KEY,
    );
    sharedBase = r.images[0];
  }
  return sharedBase;
}

describe("live: reference images on every model", () => {
  // Each model is exercised separately because they do not share a schema —
  // this suite has already caught a PNG rejection, a response shape that does
  // not match the docs, and a size rejection on one model but not its sibling.
  const cases: { model: string; provider: "openai" | "gemini" }[] = [
    { model: "gpt-image-2.6-sunburst", provider: "openai" },
    { model: "gpt-image-2.6-flare", provider: "openai" },
    { model: "gpt-image-2.5-sunburst", provider: "openai" },
    { model: "gpt-image-2.5-flare", provider: "openai" },
    { model: "gemini-3-pro-image", provider: "gemini" },
    { model: "gemini-3.1-flash-image", provider: "gemini" },
    { model: "gemini-3.1-flash-lite-image", provider: "gemini" },
  ];

  for (const { model, provider } of cases) {
    live(
      `${model} accepts a reference image and changes it`,
      async () => {
        const base = await baseImage();
        const ref: ImageInput = { data: base.data, mime: base.mime, label: "base.jpg" };
        const req = { prompt: "put it on a deep blue background", references: [ref] };

        const edited =
          provider === "openai"
            ? await openaiProvider.generate(
                model,
                { ...req, quality: "low" as const, size: "1024x1024", format: "png" as const },
                OPENAI_KEY,
              )
            : await geminiProvider.generate(
                model,
                { ...req, resolution: "1K" as const },
                GEMINI_KEY,
              );

        expect(edited.images).toHaveLength(1);
        const bytes = edited.images[0].data;
        expect(bytes.byteLength).toBeGreaterThan(10_000);
        expect(provider === "openai" ? isPng(bytes) : isJpeg(bytes)).toBe(true);
        // An edit that returns its input unchanged is a silent failure.
        expect(Buffer.from(bytes).equals(Buffer.from(base.data))).toBe(false);
      },
      TIMEOUT * 2,
    );
  }
});

describe("live suite wiring", () => {
  test("the hand-rolled mask is a valid PNG", () => {
    const png = maskPng(64);
    expect(isPng(png)).toBe(true);
    expect(png.byteLength).toBeGreaterThan(100);
  });

  test("the alpha counter reads the mask's hole as transparent and the rest as visible", () => {
    // The live transparency assertions are only as good as this decoder, so
    // it is checked keylessly against a PNG whose alpha is known.
    const side = 64;
    let hole = 0;
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++)
        if (x > side * 0.3 && x < side * 0.7 && y > side * 0.3 && y < side * 0.7) hole++;
    expect(pngAlphaCounts(maskPng(side))).toEqual({
      transparent: hole,
      visible: side * side - hole,
    });
  });
});
