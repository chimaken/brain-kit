import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceInputDigests } from "../website/scripts/publication-source";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The product build writes tsc -b build info beside a composite package's
// build config (#5255). It is build output, so publication must not read it
// as a changed source input.
test("a package's tsc -b build info is not a publication source input", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-publication-source-"));
  roots.push(root);
  mkdirSync(join(root, "packages/ithaca/src"), { recursive: true });
  writeFileSync(join(root, "packages/ithaca/src/index.ts"), 'export const island = "Ithaca";\n');
  writeFileSync(join(root, "packages/ithaca/tsconfig.build.json"), "{}\n");
  const before = await sourceInputDigests(root);
  writeFileSync(join(root, "packages/ithaca/tsconfig.build.tsbuildinfo"), "{}\n");
  expect(await sourceInputDigests(root), "BUILD_INFO_IS_NOT_SOURCE").toEqual(before);
  expect(Object.keys(before)).toEqual([
    "packages/ithaca/src/index.ts",
    "packages/ithaca/tsconfig.build.json",
  ]);
});
