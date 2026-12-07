import { expect, test } from "bun:test";
import {
  DESKTOP,
  PALETTE_ROWS,
  TARGET_NAMES,
  allowed,
  startsAt,
} from "./browser/navigation-reach-matrix.js";

test("the matrix: every target has a count for every start at every width (#5186)", () => {
  for (const width of DESKTOP) {
    for (const start of startsAt(width)) {
      for (const name of TARGET_NAMES) {
        expect(
          Number.isInteger(allowed(name, start, width)),
          `${name} from ${start} at ${width}`,
        ).toBe(true);
      }
    }
  }
  expect(new Set(PALETTE_ROWS).size, "one target per palette row").toBe(PALETTE_ROWS.length);
  expect(() => allowed("Unknown target", "empty", 900)).toThrow("no count for Unknown target");
});
