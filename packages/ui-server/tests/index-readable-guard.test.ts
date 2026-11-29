/**
 * #5086: an index run that exits 0 but leaves no readable index is that
 * update's failure, never a success. It is retried once, then its receipt
 * fails with the failed check named; the next refresh starts afresh. The
 * receipt and log carry facts about the run, never its output.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundaryPlanner } from "../src/brain/application.js";
import { createBrainClient, IndexUnreadableError } from "../src/brain/client.js";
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

const SECRET = "penelope-loom-secret";
const ENVELOPE = (total: number) => JSON.stringify({ total, added: total, updated: 0, deleted: 0, unchanged: 0, chunks: total, embeddings: 0, assets: 0, graphMs: 0, graphNodes: 0, note: SECRET });
const INDEX = () => join(brain, ".brain-index/brain.db");
const writeIndex = (bytes = "SQLite format 3\u0000") => { mkdirSync(join(brain, ".brain-index"), { recursive: true }); writeFileSync(INDEX(), bytes); };

/** A boundary whose index runs exit 0; `effects[n]` is what run n prints and leaves behind. */
function boundary(runs: string[][], effects: Array<() => string>): HostBoundary {
  return {
    isolated: () => true,
    async run(execution: BrainExecution) {
      runs.push(execution.argv.slice(-2));
      return { stdout: (effects[runs.length - 1] ?? (() => ENVELOPE(1)))(), stderr: `${SECRET} on stderr`, exitCode: 0 };
    },
  } as unknown as HostBoundary;
}

async function refresh(effects: Array<() => string>) {
  const runs: string[][] = [], logs: { body?: unknown; attributes?: unknown }[] = [];
  const client = createBrainClient({ brainPath: brain, exec: {}, boundary: boundary(runs, effects),
    log: { emit(record: { body?: unknown; attributes?: unknown }) { logs.push(record); }, enabled: () => true } as never });
  let receipt: IndexUpdateReceipt | undefined;
  const outcome = await recordIndexUpdate(() => client.index(), recorded => { receipt = recorded; }).then(() => "resolved", (error: Error) => error.message);
  return { runs, logs, receipt: receipt!, outcome };
}

test("an exit 0 that publishes no index is retried once, then its receipt fails naming the check, never the output", async () => {
  const { runs, logs, receipt } = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toMatch(/^brain index left no readable index: index_missing \(after one retry; exit 0; stdout \d+ bytes; stderr \d+ bytes\)$/);
  expect(runs).toEqual([["index", "--json"], ["index", "--json"]]);
  expect(logs.map(log => log.body)).toEqual(["brain index left no readable index; retrying once"]);
  expect(JSON.stringify({ logs, receipt })).not.toContain(SECRET);
});

test("a retry that publishes the index completes", async () => {
  const { runs, receipt } = await refresh([() => ENVELOPE(1), () => { writeIndex(); return ENVELOPE(1); }]);
  expect(runs).toHaveLength(2);
  expect(receipt.outcome).toBe("complete");
});

test.each([["empty stdout", ""], ["malformed JSON", "indexed"], ["an empty object", "{}"], ["a counter that is not a number", JSON.stringify({ total: "1", added: 0, updated: 0, deleted: 0, unchanged: 0, chunks: 0 })]])(
  "with an index on disk, %s is no success envelope", async (_, stdout) => {
    writeIndex();
    const { runs, receipt } = await refresh([() => stdout, () => stdout]);
    expect(runs).toHaveLength(2);
    expect(receipt.outcome).toBe("failed");
    expect(receipt.cause).toContain("envelope_unreadable");
  });

test.each([
  ["a directory", "index_not_regular_file", () => mkdirSync(INDEX(), { recursive: true })],
  ["a symlink", "index_not_regular_file", () => { writeFileSync(join(root, "elsewhere.db"), "SQLite format 3"); mkdirSync(join(brain, ".brain-index"), { recursive: true }); symlinkSync(join(root, "elsewhere.db"), INDEX()); }],
  ["an empty file", "index_empty", () => writeIndex("")],
])("a published brain.db that is %s is no index", async (_, check, make) => {
  make();
  const { receipt } = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain(check);
});

test("a zero total is a legitimate result: only core knows what its scan excludes", async () => {
  writeIndex();
  const { runs, receipt } = await refresh([() => ENVELOPE(0)]);
  expect(runs).toHaveLength(1);
  expect(receipt.outcome).toBe("complete");
});

test("the receipt outcome comes from the structured cause, not from names in the message", async () => {
  writeFileSync(join(brain, "notes/ENOSPC.md"), "---\ntype: note\ntitle: ENOSPC\n---\nA note named for the full disk.\n");
  const missed = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(missed.receipt.outcome).toBe("failed");
  // A full disk the envelope itself reports is capacity.
  const full = await refresh([() => JSON.stringify({ code: "ENOSPC" }), () => JSON.stringify({ code: "ENOSPC" })]);
  expect(full.receipt.outcome).toBe("index_capacity");
  expect(full.receipt.cause).toContain("code ENOSPC");
  const error = new IndexUnreadableError("index_missing", "application index");
  error.message += " ENOSPC";
  let receipt: IndexUpdateReceipt | undefined;
  await recordIndexUpdate(async () => { throw error; }, recorded => { receipt = recorded; }).catch(() => {});
  expect(receipt!.outcome).toBe("failed");
});

test("an application index batch that publishes no index fails, and completes once it does", async () => {
  const planner = boundaryPlanner({ isolated: () => true, async run() { return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 }; } } as unknown as HostBoundary);
  const missed = await planner.index(brain, undefined, ["notes/crossing.md"]).then(() => null, (error: unknown) => error);
  expect(missed).toBeInstanceOf(IndexUnreadableError);
  expect((missed as IndexUnreadableError).check).toBe("index_missing");
  writeIndex();
  await planner.index(brain, undefined, ["notes/crossing.md"]);
});

test("--json keeps the automatic index keyword-only and shared", () => {
  expect(brainCommandClass(["index", "--json"])).toEqual({ credentials: false, gate: "shared" });
  expect(brainCommandClass(["index", "--json", "--force"])).toEqual({ credentials: true, gate: "exclusive" });
});
