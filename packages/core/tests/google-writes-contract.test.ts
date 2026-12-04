/** Standalone command envelopes remain available while the MCP write port is pending. */
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeTempBrain, cleanup, runCli } from "./cli-harness.js";

const brains: string[] = [];
afterEach(() => { for (const brain of brains.splice(0)) cleanup(brain); });
for (const [args, operation] of [
  [["modify", "19a0c3d2e4f50601", "--remove", "INBOX"], "gmail.modify"],
  [["draft", "create", "--to", "penelope@example.com", "--subject", "Ithaca", "--body", "The ship is ready."], "gmail.draft.save"],
  [["send", "r123"], "gmail.draft.send"],
  [["draft", "delete", "r123"], "gmail.draft.delete"],
  [["trash", "19a0c3d2e4f50601"], "gmail.trash"],
] as const) test(`google standalone MCP write availability refuses ${operation} before storage`, async () => {
  const brain = makeTempBrain(); brains.push(brain);
  const ledger = join(brain, "unopened-ledger.sqlite");
  const result = await runCli(brain, ["google", "gmail", ...args, "--json"], { BRAIN_GOOGLE_LEDGER: ledger });
  expect(result.code, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout), "CLI_MCP_WRITE_UNAVAILABLE").toMatchObject({ ok: false, operation,
    error: { code: "transport_incompatible", reason: "writes_unavailable" } });
  expect(existsSync(ledger), "CLI_MCP_WRITE_NO_STORAGE").toBe(false);
});
