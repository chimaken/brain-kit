/**
 * Markdown is the source of truth, so a first-party module must never leave a
 * user document half-written (#5251). A plain `writeFileSync` truncates the
 * file before it writes; a full disk or a file-size limit then leaves it
 * empty or cut short. Module writes go through `writeFileSafely` from
 * `@schlessera/brain/module`, which writes a temporary sibling and renames it
 * into place. core's own sources have the same guard
 * (`packages/core/tests/document-writes.test.ts`).
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
const PACKAGES = join(ROOT, "packages");

/** Every Node, Bun or stream call that writes a file in place. */
const PLAIN_WRITE =
  /\b(writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream)\s*\(|\bBun\.write\s*\(/;

/**
 * Module sources that may still write in place, and why none of their writes
 * replaces a user document. Paths are relative to `packages/`.
 */
const PLAIN_WRITERS: Record<string, string> = {
  "module-travel/src/photo.ts":
    "writes an exclusive (`wx`) temporary file by descriptor, then links it into place; never a document in place",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

test("no first-party module source outside the allowlist writes a file in place", () => {
  const modules = readdirSync(PACKAGES).filter((name) => name.startsWith("module-"));
  const files = modules.flatMap((name) => sources(join(PACKAGES, name, "src")));
  expect(modules.length).toBeGreaterThan(0);
  expect(files.length).toBeGreaterThan(modules.length);
  const writers = files
    .filter((file) => PLAIN_WRITE.test(readFileSync(file, "utf8")))
    .map((file) => relative(PACKAGES, file).split("\\").join("/"));
  expect(writers.filter((rel) => !(rel in PLAIN_WRITERS))).toEqual([]);
  // An entry whose file no longer writes in place is stale; drop it.
  expect(Object.keys(PLAIN_WRITERS).filter((rel) => !writers.includes(rel))).toEqual([]);
});
