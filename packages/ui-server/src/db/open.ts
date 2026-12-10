/**
 * Opens a SQLite file whose only rules are its caller's: an operational
 * backup, the native lease state, an inbox lifetime guard, a brain index the
 * caller checks itself (#5262). ui-server constructs `bun:sqlite` connections
 * only under src/db/ (`scripts/checks/check-sqlite-open.ts`), so each one is opened
 * where the rules for the UI database (`createUiDb`) and the brain index
 * (`openBrainDb`) live, and a file or an image with none still comes through
 * here.
 */
import { Database } from "bun:sqlite";

export function openSqlite(
  path: string,
  options?: ConstructorParameters<typeof Database>[1],
): Database {
  return new Database(path, options);
}

/** An in-memory connection holding a serialized database image, such as an operational backup's. */
export function deserializeSqlite(image: Parameters<typeof Database.deserialize>[0]): Database {
  return Database.deserialize(image);
}
