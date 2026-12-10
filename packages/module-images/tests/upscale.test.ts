/**
 * The checks and prices behind `brain image upscale` (#5785).
 */
import { describe, expect, test } from "bun:test";

import { estimateUpscaleCost, upscaleOutputName, upscaleProblem } from "../src/upscale";
import { jpeg, png } from "./image-bytes";

const input = (data: Uint8Array, label = "photos/ithaca.png") => ({
  data,
  mime: "image/png",
  label,
});

describe("upscaleProblem reads the guide's rules from the header (#5785)", () => {
  test("a 1K image goes to 2K or 4K, and a 2K-tier image to 8K", () => {
    for (const tier of ["2K", "4K"] as const) {
      expect(upscaleProblem(input(png(1024, 1024)), tier), `UPSCALE_OK_${tier}`).toBeNull();
    }
    expect(upscaleProblem(input(png(2048, 2048)), "8K"), "UPSCALE_OK_8K").toBeNull();
    // A long side of 4,096 is 2K-tier however few pixels it has.
    expect(upscaleProblem(input(png(4096, 600)), "8K")).toBeNull();
    // A tiny input is fine below 8K.
    expect(upscaleProblem(input(png(16, 16)), "4K")).toBeNull();
  });

  const refused: [string, Uint8Array, "2K" | "4K" | "8K", RegExp][] = [
    [
      "a 1K input to 8K",
      png(1024, 1024),
      "8K",
      /below the 2K tier that 8K needs; upscale it to 2K first/,
    ],
    ["just under the 2K tier to 8K", png(1448, 1448), "8K", /below the 2K tier/],
    ["a 1:9 input", png(900, 100), "2K", /between 1:8 and 8:1/],
    ["a side under 16 px", png(15, 64), "2K", /16 to 16,384 px a side/],
    ["a side over 16,384 px", png(16_385, 2048), "2K", /16 to 16,384 px a side/],
    ["more than 8192x8192 in all", png(10_000, 8000), "2K", /at most 8192x8192/],
    ["an unreadable file", new Uint8Array([1, 2, 3]), "2K", /Cannot read the width and height/],
  ];
  for (const [label, data, tier, why] of refused) {
    test(`${label} is refused`, () => {
      expect(upscaleProblem(input(data), tier), `UPSCALE_REFUSED_${label}`).toMatch(why);
    });
  }

  test("a rotated JPEG is measured as displayed", () => {
    expect(upscaleProblem(input(jpeg(600, 4096, 6), "r.jpg"), "8K")).toBeNull();
  });
});

describe("upscale pricing and names (#5785)", () => {
  test("the dry-run price is the token table at the tier asked for", () => {
    // 1,120 input tokens at $1.50/M plus the tier's image tokens at $30/M.
    expect(estimateUpscaleCost(1, "2K"), "UPSCALE_PRICE").toBeCloseTo(
      (1120 * 1.5 + 1680 * 30) / 1e6,
      10,
    );
    expect(estimateUpscaleCost(1, "4K")).toBeCloseTo((1120 * 1.5 + 3780 * 30) / 1e6, 10);
    expect(estimateUpscaleCost(3, "8K")).toBeCloseTo((3 * (1120 * 1.5 + 11_340 * 30)) / 1e6, 10);
  });

  test("an upscale is named after its image and tier, as a PNG", () => {
    expect(upscaleOutputName("photos/ithaca.jpg", "4K")).toBe("photos/ithaca-4k.png");
    expect(upscaleOutputName("assets/images/loom.v2.png", "8K")).toBe(
      "assets/images/loom.v2-8k.png",
    );
  });
});
