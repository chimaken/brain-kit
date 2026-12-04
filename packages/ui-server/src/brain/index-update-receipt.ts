import { indexFailure } from "./index-failure.js";
/** Generated index history is one host receipt per update, never file versions. */
export interface IndexUpdateReceipt {
  generation: string;
  durationMs: number;
  outcome: "complete" | "failed" | "index_capacity" | "cancelled";
  cause?: string;
}
export async function recordIndexUpdate<T>(
  work: () => Promise<T>,
  record: (receipt: IndexUpdateReceipt) => unknown,
  cancellation: readonly AbortSignal[] = [],
): Promise<T> {
  const generation = crypto.randomUUID(),
    started = performance.now();
  let receipt: IndexUpdateReceipt;
  try {
    const result = await work();
    receipt = { generation, durationMs: performance.now() - started, outcome: "complete" };
    return result;
  } catch (error) {
    // The one sanitizer between a failure and its receipt (#5088): outcome and
    // cause come from structured facts, never from the error's text.
    const failure = indexFailure(error, cancellation);
    receipt = {
      generation,
      durationMs: performance.now() - started,
      outcome: failure.outcome,
      cause: failure.cause.slice(0, 2000),
    };
    throw error;
  } finally {
    try {
      await record(receipt!);
    } catch {
      /* Receipt diagnostics cannot replace the index result. */
    }
  }
}
