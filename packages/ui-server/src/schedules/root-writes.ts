/**
 * The schedule root identity's first insert on the shared FULL write
 * connection (#5262): a service with a writer records its root here, at boot
 * or, when boot could not (the brain root was missing), at its first
 * operation. The app connection writes nothing once the write worker opens.
 */
import type { Database } from "bun:sqlite";

export const url = import.meta.url;
export function setup(db: Database) {
  return {
    /** Records the root unless one is recorded already; first insert wins. */
    create(identity: string, path: string, secret: string, at: number): void {
      db.query(
        "INSERT OR IGNORE INTO schedule_root (id, root_identity, root_path, cursor_secret, created_at) VALUES (1, ?, ?, ?, ?)",
      ).run(identity, path, secret, at);
    },
  };
}
