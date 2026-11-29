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
import { Database } from "bun:sqlite";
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
/** A published index: a real SQLite file with a `documents` table, or the raw bytes given. */
const writeIndex = (bytes?: string) => {
  mkdirSync(join(brain, ".brain-index"), { recursive: true });
  if (bytes !== undefined) return writeFileSync(INDEX(), bytes);
  const db = new Database(INDEX(), { create: true }); db.run("CREATE TABLE documents (path TEXT)"); db.close();
};
type Run = string | { stdout: string; stderr: string; exitCode: number };

/** A boundary whose index runs exit 0; `effects[n]` is what run n prints and leaves behind. */
function boundary(runs: string[][], effects: Array<() => Run>): HostBoundary {
  return {
    isolated: () => true,
    async run(execution: BrainExecution) {
      runs.push(execution.argv.slice(-2));
      const effect = (effects[runs.length - 1] ?? (() => ENVELOPE(1)))();
      return typeof effect === "string" ? { stdout: effect, stderr: `${SECRET} on stderr`, exitCode: 0 } : effect;
    },
  } as unknown as HostBoundary;
}

async function refresh(effects: Array<() => Run>) {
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

// #5088: the guard proves a readable database, checks the whole envelope, and
// no path copies CLI output into a receipt or a log.
test("a truncated database is no index, on the refresh and the batch path", async () => {
  writeIndex("SQLite format 3\u0000");
  const { receipt } = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain("index_unreadable");
  const planner = boundaryPlanner({ isolated: () => true, async run() { return { stdout: JSON.stringify({ ok: true }), stderr: "", exitCode: 0 }; } } as unknown as HostBoundary);
  const missed = await planner.index(brain, undefined, ["notes/crossing.md"]).then(() => null, (error: unknown) => error);
  expect((missed as IndexUnreadableError).check).toBe("index_unreadable");
});

test("a database without a documents table is no index", async () => {
  mkdirSync(join(brain, ".brain-index"), { recursive: true });
  const db = new Database(INDEX(), { create: true }); db.run("CREATE TABLE other (x)"); db.close();
  const { receipt } = await refresh([() => ENVELOPE(1), () => ENVELOPE(1)]);
  expect(receipt.cause).toContain("index_unreadable");
});

test.each(["embeddings", "assets", "graphMs", "graphNodes"])("an envelope without %s is no success envelope", async (field) => {
  writeIndex();
  const partial = () => { const envelope = JSON.parse(ENVELOPE(1)) as Record<string, unknown>; delete envelope[field]; return JSON.stringify(envelope); };
  const { receipt } = await refresh([partial, partial]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain("envelope_unreadable");
});

test("a credential-shaped code is reported as unknown, never copied", async () => {
  const { logs, receipt } = await refresh([() => JSON.stringify({ code: SECRET }), () => JSON.stringify({ code: SECRET })]);
  expect(receipt.cause).toContain("code unknown");
  expect(JSON.stringify({ logs, receipt })).not.toContain(SECRET);
});

test("a nonzero exit records facts, never stderr; capacity comes only from a structured code", async () => {
  const failing = (stderr: string, stdout = "") => () => ({ stdout, stderr, exitCode: 2 });
  const secret = await refresh([failing(`${SECRET}: database or disk is full (ENOSPC)`)]);
  expect(secret.receipt.outcome).toBe("failed");
  expect(secret.receipt.cause).toMatch(/exit_nonzero \(exit 2; stdout 0 bytes; stderr \d+ bytes\)/);
  expect(JSON.stringify({ logs: secret.logs, receipt: secret.receipt })).not.toContain(SECRET);
  const full = await refresh([failing("", JSON.stringify({ error: { code: "SQLITE_FULL" } }))]);
  expect(full.receipt.outcome).toBe("index_capacity");
});

test("a retry that exits nonzero after a malformed envelope copies neither run's output", async () => {
  const { logs, receipt } = await refresh([() => `{"note":"${SECRET}"`, () => ({ stdout: SECRET, stderr: `${SECRET} on stderr`, exitCode: 1 })]);
  expect(receipt.outcome).toBe("failed");
  expect(receipt.cause).toContain("exit_nonzero");
  expect(JSON.stringify({ logs, receipt })).not.toContain(SECRET);
});

test("an application index worker that fails names facts, never its output", async () => {
  for (const result of [{ stdout: "", stderr: `${SECRET} on stderr`, exitCode: 3 }, { stdout: JSON.stringify({ ok: false, error: SECRET }), stderr: "", exitCode: 0 }]) {
    const planner = boundaryPlanner({ isolated: () => true, async run() { return result; } } as unknown as HostBoundary);
    let receipt: IndexUpdateReceipt | undefined;
    await recordIndexUpdate(() => planner.index(brain, undefined, ["notes/crossing.md"]), recorded => { receipt = recorded; }).catch(() => {});
    expect(receipt!.outcome).toBe("failed");
    expect(receipt!.cause).toContain("worker_failed");
    expect(receipt!.cause).not.toContain(SECRET);
  }
});
