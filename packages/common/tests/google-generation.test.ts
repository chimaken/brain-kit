import { expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  GOOGLE_GENERATION_FILE,
  readGoogleGeneration,
} from "@schlessera/brain-common/internal/google-token";
import { tempDirs } from "../../../tests/helpers/temp";

const temp = tempDirs();
const FIRST = "11111111111111111111111111111111";
const SECOND = "22222222222222222222222222222222";

test("the generation reader observes atomic replacement and never writes", () => {
  const home = temp("ithaca-generation-");
  const path = join(home, GOOGLE_GENERATION_FILE);
  writeFileSync(path, `${FIRST}\n`);
  expect(readGoogleGeneration(home)).toBe(FIRST);
  writeFileSync(join(home, "next"), `${SECOND}\n`);
  renameSync(join(home, "next"), path);
  expect(readGoogleGeneration(home)).toBe(SECOND);
  expect(readGoogleGeneration(home)).toBe(SECOND);
  expect(readFileSync(path, "utf8")).toBe(`${SECOND}\n`);
  expect(readdirSync(home)).toEqual([GOOGLE_GENERATION_FILE]);
});

test("a missing generation is legacy, but an unreadable marker is unknown", () => {
  const home = temp("ithaca-generation-");
  expect(readGoogleGeneration(home)).toBe("legacy");
  expect(readGoogleGeneration(home)).toBe("legacy");
  expect(readdirSync(home)).toEqual([]);
  mkdirSync(join(home, GOOGLE_GENERATION_FILE));
  expect(readGoogleGeneration(home)).toBeNull();
});

test("the generation reader does not follow a link", () => {
  const home = temp("ithaca-generation-");
  const target = join(home, "loom");
  writeFileSync(target, `${FIRST}\n`);
  symlinkSync(target, join(home, GOOGLE_GENERATION_FILE));
  expect(readGoogleGeneration(home)).toBeNull();
});

test.each([
  ["empty", ""],
  ["unterminated", FIRST],
  ["non-hex", `${"z".repeat(32)}\n`],
  ["extra bytes", `${FIRST}\n${SECOND}\n`],
  ["oversized", "a".repeat(65_536)],
])("a %s generation is unknown", (_name, text) => {
  const home = temp("ithaca-generation-");
  writeFileSync(join(home, GOOGLE_GENERATION_FILE), text);
  expect(readGoogleGeneration(home)).toBeNull();
});
