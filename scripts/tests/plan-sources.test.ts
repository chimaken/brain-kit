import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveRuntime, resolveTypeOnly } from "../lib/plan-sources";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-plan-sources-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

test("a plan's resolutions are its own: one view keeps them, a new view or none reads the tree again (#5808)", () => {
  const root = fixture({
    "ship/mast.ts": 'import "./sail";',
    "ship/deck.ts": 'import "./sail";',
    "ship/sail.ts": "export {};",
  });
  const mast = join(root, "ship/mast.ts"),
    deck = join(root, "ship/deck.ts"),
    sail = join(root, "ship/sail.ts");
  const plan = {};
  expect(resolveRuntime(plan, "./sail", mast)?.resolvedFileName).toBe(sail);
  expect(resolveTypeOnly(plan, "./sail", deck)?.resolvedFileName).toBe(sail);
  rmSync(sail);
  // One plan reads one tree: what it resolved stays resolved for the rest of that plan.
  expect(resolveRuntime(plan, "./sail", mast)?.resolvedFileName, "PLAN_KEEPS_ITS_RESOLUTION").toBe(
    sail,
  );
  // A later plan, and a walker given no view, see the sail gone.
  expect(resolveRuntime({}, "./sail", mast), "NEW_PLAN_RESOLVES_AGAIN").toBeUndefined();
  expect(resolveTypeOnly({}, "./sail", deck), "NEW_PLAN_RESOLVES_AGAIN").toBeUndefined();
  expect(resolveRuntime(undefined, "./sail", mast), "NO_VIEW_KEEPS_NOTHING").toBeUndefined();
});
