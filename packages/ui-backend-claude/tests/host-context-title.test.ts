import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionPromptContext } from "@schlessera/brain-ui-sdk/server";
import { stripHostContextFromTitle } from "../src/host-context-title.js";

// Moved with stripHostContextFromTitle from the SDK (#5256): the wire comes
// from the SDK's real prompt-context store, so the backend's markers cannot
// drift from the ones the store writes.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "session-context-"));
  roots.push(root);
  const brain = join(root, "ithaca");
  mkdirSync(brain);
  const store = () => sessionPromptContext(join(root, "host"), brain, "odysseus-session");
  return { root, brain, store };
}

test("title cleanup removes only a complete trailing block and preserves original bytes", () => {
  const { store } = fixture();
  const original = "Continue  ";
  const wire = store().prepare(original, { sandbox: "Use the voyage scratch area." }).text;
  expect(stripHostContextFromTitle(wire)).toBe(original);
  expect(stripHostContextFromTitle(wire + "\nUser text")).toBe(wire + "\nUser text");
  expect(stripHostContextFromTitle(wire.slice(0, wire.lastIndexOf("\n")))).toBe(
    wire.slice(0, wire.lastIndexOf("\n")),
  );
  expect(stripHostContextFromTitle(original)).toBe(original);
  const nested = store().prepare(wire, { device: "phone" }).text;
  expect(stripHostContextFromTitle(nested)).toBe(wire);
});
