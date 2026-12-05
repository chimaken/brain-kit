/**
 * The compute host's `compute_hosted_jobs` writes, on the shared FULL write
 * connection (#5262): the record of a job core admitted, the last state a
 * visit observed, and the one settlement. Each is the statement that ran on
 * the app connection before; without a writer they run inline, in the same
 * order.
 */
import type { Database } from "bun:sqlite";

/** One `compute_hosted_jobs` row as the host records it. */
export interface ComputeJobRecord {
  job_id: string;
  principal_id: string;
  session_id: string;
  turn_id: string;
  tool_use_id: string | null;
  instance: string;
  instance_config: string;
  run_id: string;
  created_at: number;
}

export const url = import.meta.url;
export function setup(db: Database) {
  return {
    created(row: ComputeJobRecord): void {
      db.query(`INSERT INTO compute_hosted_jobs (job_id, principal_id, session_id, turn_id, tool_use_id, instance, instance_config, run_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(
        row.job_id,
        row.principal_id,
        row.session_id,
        row.turn_id,
        row.tool_use_id,
        row.instance,
        row.instance_config,
        row.run_id,
        row.created_at,
      );
    },
    observed(jobId: string, key: string): void {
      db.query("UPDATE compute_hosted_jobs SET observed = ? WHERE job_id = ?").run(key, jobId);
    },
    /** Marks the job settled once; false when another path already did. */
    settled(jobId: string, at: number): boolean {
      return (
        db
          .query(
            "UPDATE compute_hosted_jobs SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL",
          )
          .run(at, jobId).changes > 0
      );
    },
  };
}
