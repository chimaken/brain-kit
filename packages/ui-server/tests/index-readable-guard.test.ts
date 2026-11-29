/**
 * #5086: an index run that exits 0 but leaves no readable index is that
 * update's failure, never a success. It is retried once, then its receipt
 * fails with the cause named; the next refresh starts afresh.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrainClient } from "../src/brain/client.js";
import { brainCommandClass, type BrainExecution, type HostBoundary } from "../src/brain/host-boundary.js";
import { recordIndexUpdate, type IndexUpdateReceipt } from "../src/brain/index-update-receipt.js";

let root: string, brain: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-index-guard-")));
  brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes/crossing.md"), "---\ntype: note\ntitle: Crossing\n---\nOdysseus charts the crossing.\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ENVELOPE = (total: number) => JSON.stringify({ total, added: total, updated: 0, deleted: 0, unchanged: 0, chunks: total, embeddings: 0, assets: 0, graphMs: 0, graphNodes: 0 });
const writeIndex = () => { mkdirSync(join(brain, ".brain-index"), { recursive: true }); writeFileSync(join(brain, ".brain-index/brain.db"), ""); };

/** A boundary whose index runs exit 0; `effects[n]` is what run n leaves behind. */
function boundary(runs: string[][], effects: Array<() => string>): HostBoundary {
  return {
    isolated: () => true,
    async run(execution: BrainExecution) {
      runs.push(execution.argv.slice(-2));
      return { stdout: (effects[runs.length - 1] ?? (() => ENVELOPE(1)))(), stderr: "", exitCode: 0 };
    },
  } as unknown as HostBoundary;
}

async function refresh(effects: Array<() => string>) {
  const runs: string[][] = [], logs: { body?: unknown }[] = [];
  const client = createBrainClient({ brainPath: brain, exec: {}, boundary: boundary(runs, effects),
    log: { emit(record: { body?: unknown }) { logs.push(record); }, enabled: () => true } as never });
  let receipt: IndexUpdateReceipt | undefined;
  const outcome = await recordIndexUpdate(() => client.index(), recorded => { receipt = recorded; }).then(() => "resolved", (error: Error) => error.message);
  return { runs, logs, receipt: receipt!, outcome };
}

test("an exit 0 that publishes no index is retried once, then its receipt fails naming the missing file", async () => {
  const { runs, logs, receipt, outcome } = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain(".brain-index/brain.db is missing after publication");
  expect(receipt.cause).toContain('(exit 0; stdout "{\\"total\\":1');
  expect(runs).toEqual([["index", "--json"], ["index", "--json"]]);
  expect(logs.map(log => log.body)).toEqual(["brain index left no readable index; retrying once"]);
  expect(outcome).toContain("after one retry");
});

test("a retry that publishes the index completes", async () => {
  const { runs, receipt } = await refresh([() => ENVELOPE(1), () => { writeIndex(); return ENVELOPE(1); }]);
  expect(runs).toHaveLength(2);
  expect(receipt.outcome).toBe("complete");
});

test("an index that counts no markdown in a brain that has some fails the same way", async () => {
  writeIndex();
  const { runs, receipt } = await refresh([() => ENVELOPE(0), () => ENVELOPE(0)]);
  expect(runs).toHaveLength(2);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain("counted no markdown documents while the brain has notes/crossing.md");
});

test("a published index is complete on the first run, and markdown only in unindexed places is not markdown", async () => {
  writeIndex();
  expect((await refresh([() => ENVELOPE(1)])).runs).toHaveLength(1);
  rmSync(join(brain, "notes"), { recursive: true });
  mkdirSync(join(brain, ".claude/skills"), { recursive: true }); writeFileSync(join(brain, ".claude/skills/SKILL.md"), "# Voyage\n");
  writeFileSync(join(brain, "README.md"), "# Ithaca\n");
  const empty = await refresh([() => ENVELOPE(0)]);
  expect(empty.runs).toHaveLength(1);
  expect(empty.receipt.outcome).toBe("complete");
});

test("--json keeps the automatic index keyword-only and shared", () => {
  expect(brainCommandClass(["index", "--json"])).toEqual({ credentials: false, gate: "shared" });
  expect(brainCommandClass(["index", "--json", "--force"])).toEqual({ credentials: true, gate: "exclusive" });
});
