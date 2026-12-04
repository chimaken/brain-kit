/**
 * The one boundary between an index failure and what an index receipt or a
 * host log may say about it (#5088). Every receipt `cause` and every index
 * warning is composed here from structured facts: the guard's check, an exit
 * code, output byte lengths, an allowlisted error code and a first-party
 * failure class. No exception message passes through: a repository CLI, its
 * wrapper, a version probe or Git preparation can embed anything they print
 * in one, so none is trusted, wherever it was thrown.
 */

/** Which readable-index check an index run failed (#5086, #5088). */
export type IndexReadCheck =
  | "exit_nonzero"
  | "worker_failed"
  | "envelope_unreadable"
  | "index_missing"
  | "index_not_regular_file"
  | "index_empty"
  | "index_unreadable"
  | "index_busy";

/** The error codes a receipt or log may name; any other code reads `unknown`. */
const ALLOWED_CODES = new Set([
  "SQLITE_FULL",
  "SQLITE_BUSY",
  "SQLITE_BUSY_RECOVERY",
  "SQLITE_LOCKED",
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
  "SQLITE_CANTOPEN",
  "SQLITE_READONLY",
  "SQLITE_IOERR",
  "ENOSPC",
  "EDQUOT",
  "EROFS",
  "EACCES",
  "EPERM",
  "ENOENT",
  "EIO",
]);
/** Codes that name exhausted storage: the receipt outcome `index_capacity`. */
const CAPACITY_CODES = new Set(["SQLITE_FULL", "ENOSPC", "EDQUOT"]);
/** First-party failure classes that name an unavailable allowance (integration-contract/http.md). */
const CAPACITY_CLASSES = new Set(["worker_state_busy", "worker_state_exceeded"]);

export function allowedCode(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === "string" && ALLOWED_CODES.has(raw) ? raw : "unknown";
}

/**
 * An index run that failed or left no readable index. Its message is built
 * only from the failed check and facts the caller measured; `ownerDetail` is
 * the run's stderr for the owner's own index request (`POST /brain/index`),
 * which reports CLI failures as they are. Nothing else reads it.
 */
export class IndexUnreadableError extends Error {
  readonly facts: string;
  constructor(
    readonly check: IndexReadCheck,
    facts: string,
    readonly code?: string,
    readonly ownerDetail?: string,
  ) {
    super(`brain index left no readable index: ${check} (${facts})`);
    this.name = "IndexUnreadableError";
    this.facts = facts;
  }
}

interface IndexFailure {
  outcome: "failed" | "index_capacity" | "cancelled";
  cause: string;
}

/** What an index receipt or log says about `error`, and the receipt outcome it gives. */
export function indexFailure(
  error: unknown,
  cancellation: readonly AbortSignal[] = [],
): IndexFailure {
  if (
    cancellation.some((signal) => signal.aborted && signal.reason === error) ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return { outcome: "cancelled", cause: "index update cancelled" };
  }
  const fields = (error ?? {}) as { code?: unknown; errorClass?: unknown };
  const code = error instanceof IndexUnreadableError ? error.code : allowedCode(fields.code);
  const errorClass =
    typeof fields.errorClass === "string" && /^[a-z_]{1,40}$/.test(fields.errorClass)
      ? fields.errorClass
      : undefined;
  const outcome =
    (code !== undefined && CAPACITY_CODES.has(code)) ||
    (errorClass !== undefined && CAPACITY_CLASSES.has(errorClass))
      ? "index_capacity"
      : "failed";
  if (error instanceof IndexUnreadableError)
    return {
      outcome,
      cause: `brain index left no readable index: ${error.check} (${error.facts}${code && !error.facts.includes(`code ${code}`) ? `; code ${code}` : ""})`,
    };
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name) ? error.name : "Error";
  return {
    outcome,
    cause: `index update failed: ${name}${errorClass ? `; class ${errorClass}` : ""}${code ? `; code ${code}` : ""}`,
  };
}

/** An index warning for a host log: its context and the sanitized cause, never the error's text. */
export function indexFailureLog(context: string, error: unknown): string {
  return `${context}: ${indexFailure(error).cause}`;
}

/** What a receipt or log may say about a run's output: exit code, raw byte lengths, an allowlisted code. */
export function runFacts(
  result: {
    exitCode: number;
    timedOut?: boolean;
    stdout: string;
    stderr: string;
    stdoutBytes?: number;
    stderrBytes?: number;
  },
  code?: string,
): string {
  const bytes = (text: string, raw?: number) => raw ?? Buffer.byteLength(text);
  return `${result.timedOut ? "timed out" : `exit ${result.exitCode}`}; stdout ${bytes(result.stdout, result.stdoutBytes)} bytes; stderr ${bytes(result.stderr, result.stderrBytes)} bytes${code ? `; code ${code}` : ""}`;
}
