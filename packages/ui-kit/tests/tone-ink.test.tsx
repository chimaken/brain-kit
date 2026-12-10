import { describe, expect, test } from "bun:test";
import { valueInk } from "../src/internal/tone-ink.js";
import { accent, color } from "../src/tokens.js";

describe("valueInk (#4728)", () => {
  const accents = ["amber", "gold", "teal", "purple", "blue", "red", "neutral"] as const;
  for (const tone of accents)
    test(`${tone} is the accent's ink`, () => {
      expect(valueInk(tone, "dim")).toBe(accent[tone].ink);
    });
  test("ink and dim are the two plain inks", () => {
    expect(valueInk("ink", "dim")).toBe(color.ink);
    expect(valueInk("dim", "ink")).toBe(color.inkDim);
  });
});
