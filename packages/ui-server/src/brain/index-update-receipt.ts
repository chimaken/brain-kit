/** Generated index history is one host receipt per update, never file versions. */
export interface IndexUpdateReceipt {
  generation: string; durationMs: number; outcome: "complete" | "failed" | "index_capacity" | "cancelled";
  cause?: string;
}
export async function recordIndexUpdate<T>(work: () => Promise<T>, record: (receipt: IndexUpdateReceipt) => unknown, cancellation: readonly AbortSignal[] = []): Promise<T> {
  const generation = crypto.randomUUID(), started = performance.now();
  let receipt: IndexUpdateReceipt;
  try {
    const result = await work();
    receipt = { generation, durationMs: performance.now() - started, outcome: "complete" };
    return result;
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    // A structured outcome (#5086) is taken as given, never read from the message.
    const structured = (error as { receiptOutcome?: unknown } | null)?.receiptOutcome;
    receipt = { generation, durationMs: performance.now() - started,
      outcome: structured === "failed" || structured === "index_capacity" ? structured : cancellation.some(signal => signal.aborted && signal.reason === error) || error instanceof Error && error.name === "AbortError" ? "cancelled" : /SQLITE_FULL|database or disk is full|ENOSPC|EDQUOT|No space left on device|Disk quota exceeded|staging capacity|temporary storage is busy/i.test(cause) ? "index_capacity" : "failed", cause: cause.slice(0, 2000) };
    throw error;
  } finally {
    try { await record(receipt!); } catch { /* Receipt diagnostics cannot replace the index result. */ }
  }
}
