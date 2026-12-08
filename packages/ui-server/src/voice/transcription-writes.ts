/** Claims and their account authorization run on the write connection. */
import type { Database } from "bun:sqlite";
import { procedureCaller, registerWireError, type SqliteWriter } from "../db/write-worker.js";
import { createAccountPartitionKeys } from "../middleware/account-partition.js";
import type { AuthMode } from "../middleware/auth.js";
import {
  createTranscriptionStore,
  transcriptionOperations,
  TranscriptionError,
  type TranscriptionStore,
} from "./transcription-store.js";

export const url = import.meta.url;
type Options = { brainPath: string; authMode: AuthMode };
export function setup(db: Database, options: Options) {
  // Do not replay the boot sweep when registering the worker's procedures.
  return transcriptionOperations(
    db,
    createAccountPartitionKeys(db, options.brainPath, options.authMode),
  );
}
registerWireError(
  "TranscriptionError",
  (error) =>
    new TranscriptionError(
      error.fields.status as TranscriptionError["status"],
      JSON.parse(error.fields.bodyJson as string),
    ),
);
export type AwaitableTranscriptionStore = {
  [K in keyof TranscriptionStore]: (
    ...args: Parameters<TranscriptionStore[K]>
  ) => ReturnType<TranscriptionStore[K]> | Promise<ReturnType<TranscriptionStore[K]>>;
};
export function createTranscriptionWrites(
  db: Database,
  options: Options,
  writer?: SqliteWriter,
): AwaitableTranscriptionStore {
  // Recovery of an interrupted provider dispatch remains a boot-only write.
  const inline = createTranscriptionStore(
    db,
    createAccountPartitionKeys(db, options.brainPath, options.authMode),
  );
  if (!writer) return inline;
  const call = procedureCaller(db, { url, setup }, options, writer);
  return {
    authorize: (...args) => call("authorize", ...args),
    // Authorization can lazily create the account seed, even for a GET.
    get: (...args) => call("get", ...args),
    claim: (...args) => call("claim", ...args),
    complete: (...args) => call("complete", ...args),
    remove: (...args) => call("remove", ...args),
  };
}
