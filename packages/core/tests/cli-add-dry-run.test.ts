/**
 * `brain add` has no dry run (#5249). The global flag vocabulary accepts
 * `--dry-run` on every command, so `brain add "x" --dry-run` used to write a
 * document while the caller believed it previewed one. It is now a usage
 * error that leaves the brain untouched.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) cleanup(temps.pop()!);
});

/** Every file and directory under `root` (the harness's node_modules link excluded), with a content hash per file. */
function tree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const rel = path.slice(root.length + 1);
    if (rel === "node_modules") continue;
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      out[`${rel}/`] = "dir";
      tree(root, path, out);
    } else {
      out[rel] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return out;
}

test("brain add --dry-run is refused as unsupported and writes nothing", async () => {
  const root = makeTempBrain();
  temps.push(root);
  const before = tree(root);

  const result = await runCli(root, [
    "add",
    "Odysseus ties himself to the mast",
    "--dry-run",
    "--json",
  ]);

  expect(tree(root), "ADD_DRY_RUN_WROTE").toEqual(before);
  expect(result.code, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("brain add has no --dry-run");
});
