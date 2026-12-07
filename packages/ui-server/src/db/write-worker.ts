/**
 * SQLite commits off the event loop (#2814).
 *
 * A writer owns one dedicated write connection to a database file, opened in
 * a worker thread at `synchronous=FULL`. Each writing component registers a
 * procedure module there and calls its procedures by name. The worker runs
 * every call to completion, commit included, strictly in submission order, so
 * the event loop awaits a commit's outcome instead of blocking in its fsync.
 * Reads stay on the caller's own connection; WAL lets them proceed while the
 * worker commits.
 *
 * An in-memory database has no file a second connection could open, so its
 * writer runs the same procedures inline on the caller's connection, in the
 * same order, behind the same asynchronous calls.
 */
import type { Database } from "bun:sqlite";
import { STORAGE_SETTLEMENT_MS, StorageSettlementIndeterminate } from "./settlement.js";

/** Every procedure is synchronous: it runs and commits before the next call starts. */
export type WriteProcedure = (...args: never[]) => unknown;
export type WriteProcedures = { [name: string]: WriteProcedure | undefined; close?: () => void };

/** Callable procedure names of a write module (excluding optional `close`). */
export type ProcedureName<P extends WriteProcedures> = {
  [K in keyof P & string]: K extends "close"
    ? never
    : NonNullable<P[K]> extends WriteProcedure
      ? K
      : never;
}[keyof P & string];

/** Parameter tuple of procedure `K` on `P`. */
export type ProcedureArgs<P extends WriteProcedures, K extends ProcedureName<P>> =
  NonNullable<P[K]> extends (...args: infer A) => unknown ? A : never;

/** Return type of procedure `K` on `P` across the async worker boundary. */
export type ProcedureResult<P extends WriteProcedures, K extends ProcedureName<P>> =
  NonNullable<P[K]> extends (...args: never[]) => infer R ? Awaited<R> : never;

/**
 * A procedure module: `url` is its own `import.meta.url`, which the worker
 * imports; `setup` runs once per channel on the write connection.
 */
export interface WriteModule<O, P extends WriteProcedures = WriteProcedures> {
  url: string;
  setup(db: Database, options: O): P;
}

/** An error crossing the thread boundary: its class name and own fields. */
export interface WireError {
  name: string;
  message: string;
  fields: Record<string, unknown>;
}
export type WireErrorReviver = (error: WireError) => Error | undefined;

export interface WriteChannel<P extends WriteProcedures = WriteProcedures> {
  /** Settles once the module's setup has run on the write connection. */
  readonly ready: Promise<void>;
  call: ProcedureCall<P>;
  close(): Promise<void>;
}

export interface SqliteWriter {
  /** True when commits run in the worker thread, false for an inline in-memory writer. */
  readonly offloop: boolean;
  channel<O, P extends WriteProcedures = WriteProcedures>(
    module: WriteModule<O, P>,
    options: O,
    revive?: WireErrorReviver,
  ): WriteChannel<P>;
  /** Settles once every call submitted before it has settled. */
  idle(): Promise<void>;
  /**
   * Settles once no connection of this writer holds the database file
   * (#4369): a worker-backed writer waits for its thread to exit, which
   * releases a connection that outlived its close, so another connection can
   * take the write lock at once. Every call waits for the same close. An
   * inline writer owns no connection; it settles once its last call has.
   */
  close(): Promise<void>;
}

/** Calls one module's procedures by name; each call settles once its write has committed. */
export type ProcedureCall<P extends WriteProcedures = WriteProcedures> = <
  K extends ProcedureName<P>,
>(
  name: K,
  ...args: string extends keyof P ? unknown[] : ProcedureArgs<P, K>
) => Promise<string extends keyof P ? unknown : ProcedureResult<P, K>>;

/**
 * A module's procedures on `writer` (#2850, #5133). Without one (a process that
 * commits its own writes, or a test), the same procedures run on `db` at
 * once, behind the same promises.
 */
export function procedureCaller<O, P extends WriteProcedures>(
  db: Database,
  module: WriteModule<O, P>,
  options: O,
  writer?: SqliteWriter,
  revive?: WireErrorReviver,
): ProcedureCall<P> {
  if (writer) {
    const channel = writer.channel(module, options, revive);
    return channel.call;
  }
  const procedures = module.setup(db, options);
  return ((name: string, ...args: unknown[]) => {
    try {
      const procedure = procedures[name];
      if (typeof procedure !== "function" || name === "close")
        throw new Error(`Unknown write procedure ${name}.`);
      return Promise.resolve(Reflect.apply(procedure, procedures, args));
    } catch (error) {
      return Promise.reject(error);
    }
  }) as ProcedureCall<P>;
}

/** Settles once `tail()` stops changing: every write it named, and any that replaced it while waiting, has settled. */
export async function untilStable(tail: () => Promise<unknown>): Promise<void> {
  let waiting: Promise<unknown>;
  do {
    waiting = tail();
    await waiting;
  } while (waiting !== tail());
}

/** One caller's writes and their settlement (#4724). */
export interface TrackedCaller<F extends (...args: never[]) => Promise<unknown> = ProcedureCall> {
  /** Forwards; a synchronous throw becomes a rejected call. */
  call: F;
  /** Settles once every write submitted before it, and any submitted while it waits, has settled. */
  settled(): Promise<void>;
  /**
   * Settles once every write recorded before this call has settled (committed,
   * failed or not recorded), in whatever order they settle; it never rejects
   * and never follows a write recorded after it (#5115). The same promise is
   * returned until the next write is recorded.
   */
  tail(): Promise<void>;
  /** Adds `done`, a write submitted another way (another channel or writer), to the writes `tail()` waits for. */
  record(done: Promise<unknown>): void;
  /** How many recorded writes have not yet settled. */
  outstanding(): number;
}

/**
 * Tracks the writes `forward` submits as a set of those still pending: each
 * joins it when recorded and leaves it when it settles, rejected or not, so
 * memory is bounded by the writes outstanding, not by the writes ever made.
 * `tail()` is built from a snapshot of the set when first asked for after a
 * write is recorded, so a write that stalls holds one reaction per tail, not
 * one per later write (#5115).
 */
export function trackedCaller<F extends (...args: never[]) => Promise<unknown> = ProcedureCall>(
  forward: F,
): TrackedCaller<F> {
  const pending = new Set<Promise<void>>();
  let current: Promise<void> | undefined;
  const record = (done: Promise<unknown>) => {
    const settled: Promise<void> = done.then(
      () => {
        pending.delete(settled);
      },
      () => {
        pending.delete(settled);
      },
    );
    pending.add(settled);
    current = undefined;
  };
  const tail = () => (current ??= Promise.allSettled([...pending]).then(() => {}));
  const rawForward = forward as unknown as (...args: unknown[]) => Promise<unknown>;
  const call = ((...args: unknown[]) => {
    let done: Promise<unknown>;
    try {
      done = rawForward(...args);
    } catch (error) {
      done = Promise.reject(error);
    }
    record(done);
    return done;
  }) as unknown as F;
  return {
    call,
    settled: () => untilStable(tail),
    tail,
    record,
    outstanding: () => pending.size,
  };
}

/**
 * Keeps `effect` among `sessionId`'s pending effects until `done` settles, so
 * a read can apply a submitted write before it commits; the list goes once
 * empty. Returns `done`.
 */
export function trackPendingEffect<E, T>(
  effects: Map<string, E[]>,
  sessionId: string,
  effect: E,
  done: Promise<T>,
): Promise<T> {
  const list = effects.get(sessionId) ?? [];
  list.push(effect);
  effects.set(sessionId, list);
  void done
    .then(
      () => {},
      () => {},
    )
    .then(() => {
      list.splice(list.indexOf(effect), 1);
      if (list.length === 0 && effects.get(sessionId) === list) effects.delete(sessionId);
    });
  return done;
}

export class SqliteWriterClosed extends Error {
  constructor(message = "The SQLite write worker is closed.") {
    super(message);
  }
}

export function encodeError(error: unknown): WireError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error), fields: {} };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error))
    if (["string", "number", "boolean"].includes(typeof value) || value === null)
      fields[key] = value;
  return { name: error.constructor?.name || error.name, message: error.message, fields };
}

const wireErrorCodecs = new Map<string, WireErrorReviver>([
  ["TypeError", (wire) => new TypeError(wire.message)],
  ["RangeError", (wire) => new RangeError(wire.message)],
]);

/** Registers a cross-thread error revival codec by error class name (#5133). */
export function registerWireError(name: string, revive: WireErrorReviver): void {
  wireErrorCodecs.set(name, revive);
}

/** Registers several cross-thread error revival codecs at once (#5133). */
export function registerWireErrors(codecs: Record<string, WireErrorReviver>): void {
  for (const [name, revive] of Object.entries(codecs)) wireErrorCodecs.set(name, revive);
}

function attachWireFields(error: Error, wire: WireError): Error {
  if (error.message !== wire.message) error.message = wire.message;
  for (const [key, value] of Object.entries(wire.fields)) {
    if (!(key in error))
      Object.defineProperty(error, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
  return error;
}

/** Reconstructs a registered wire error by name, preserving its message and own fields (#5133). */
export function reviveWireError(wire: WireError): Error | undefined {
  const error = wireErrorCodecs.get(wire.name)?.(wire);
  return error ? attachWireFields(error, wire) : undefined;
}

function decodeError(wire: WireError, revive?: WireErrorReviver): Error {
  const error =
    revive?.(wire) ??
    wireErrorCodecs.get(wire.name)?.(wire) ??
    Object.assign(new Error(wire.message), { name: wire.name });
  return attachWireFields(error, wire);
}

const THREAD = new URL(
  `./write-worker-thread${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`,
  import.meta.url,
).href;

/** A further database file the write connection owns, attached under `schema` (#2789's `journal.db`). */
export interface AttachedDatabase {
  schema: string;
  path: string;
}

/**
 * Opens the writer for `db`'s file, or an inline writer when `db` is in
 * memory or `inline` asks for one. The worker connection attaches each
 * `attach` file and commits it at FULL as well; an inline writer uses `db`'s
 * own attachments and commits on `db` itself, so `db` stays its only writer.
 */
export function openSqliteWriter(
  db: Database,
  options: { attach?: readonly AttachedDatabase[]; inline?: boolean } = {},
): SqliteWriter {
  const path = db.filename;
  if (!path || path === ":memory:" || options.inline) return inlineWriter(db);
  return workerWriter(path, options.attach ?? []);
}

const readSnapshotDepth = new WeakMap<Database, number>();

/**
 * Runs a consistent read-only SQLite snapshot and refuses any write attempt
 * (#5130). It never takes the write lock, so a worker commit never blocks it.
 *
 * When already inside a transaction (`db.inTransaction`), joins that
 * transaction under `PRAGMA query_only = ON` without starting a nested one.
 */
export function readSnapshot<T>(db: Database, fn: () => T): T {
  const query = db.query.bind(db),
    exec = db.exec.bind(db),
    transaction = db.transaction.bind(db);
  const depth = readSnapshotDepth.get(db) ?? 0;
  const run = (): T => {
    const toggle =
      depth === 0 &&
      (query("PRAGMA query_only").get() as { query_only?: number } | null)?.query_only !== 1;
    const before = (query("SELECT total_changes() AS n").get() as { n: number }).n;
    if (toggle) exec("PRAGMA query_only = ON");
    readSnapshotDepth.set(db, depth + 1);
    try {
      const value = fn();
      const after = (query("SELECT total_changes() AS n").get() as { n: number }).n;
      if (after !== before) {
        throw new Error("readSnapshot refused a callback that mutated the database.");
      }
      return value;
    } finally {
      if (depth === 0) readSnapshotDepth.delete(db);
      else readSnapshotDepth.set(db, depth);
      if (toggle) exec("PRAGMA query_only = OFF");
    }
  };
  if (db.inTransaction) return run();
  return transaction(run).deferred() as T;
}

function inlineWriter(db: Database): SqliteWriter {
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  return {
    offloop: false,
    channel<O, P extends WriteProcedures = WriteProcedures>(
      module: WriteModule<O, P>,
      options: O,
    ): WriteChannel<P> {
      let procedures: P | undefined, failure: unknown;
      try {
        procedures = module.setup(db, options);
      } catch (error) {
        failure = error;
      }
      const ready = failure === undefined ? Promise.resolve() : Promise.reject(failure);
      ready.catch(() => {});
      const call = ((name: string, ...args: unknown[]) => {
        // Run at submission, exactly as a synchronous write did; errors keep
        // their class because nothing crosses a thread.
        let result: Promise<unknown>;
        try {
          if (closed) throw new SqliteWriterClosed();
          if (!procedures) throw failure;
          const procedure = procedures[name];
          if (typeof procedure !== "function" || name === "close")
            throw new Error(`Unknown write procedure ${name}.`);
          result = Promise.resolve(Reflect.apply(procedure, procedures, args));
        } catch (error) {
          result = Promise.reject(error);
        }
        tail = result.catch(() => {});
        return result;
      }) as ProcedureCall<P>;
      return {
        ready,
        call,
        async close() {
          procedures?.close?.();
          procedures = undefined;
          failure ??= new SqliteWriterClosed();
        },
      };
    },
    async idle() {
      await tail;
    },
    async close() {
      closed = true;
      await tail;
    },
  };
}

// Registration observes the existing native pending map; it is not write state.
type SettlementObserver = (id: number, pending: boolean) => void;
const observeSettlement = new WeakMap<SqliteWriter, (observer: SettlementObserver) => () => void>();

/** Bound only real native storage waits during cleanup, never CLI or transport work. */
export function guardSqliteCleanup(
  writers: readonly SqliteWriter[],
  cleanup: Promise<void>,
): Promise<void> {
  const observers = [...new Set(writers)].flatMap((writer) => observeSettlement.get(writer) ?? []);
  // In-memory procedures execute synchronously and have no native worker queue.
  if (!observers.length) return cleanup;
  return new Promise<void>((resolve, reject) => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const stops: (() => void)[] = [];
    let expired = false;
    const release = () => {
      for (const stop of stops) stop();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
    for (const observe of observers) {
      // Request identities are local to each concrete writer.
      const requests = new Map<number, ReturnType<typeof setTimeout>>();
      stops.push(
        observe((id, pending) => {
          if (!pending) {
            const timer = requests.get(id);
            if (timer !== undefined) {
              clearTimeout(timer);
              timers.delete(timer);
              requests.delete(id);
            }
            return;
          }
          const timer = setTimeout(() => {
            if (expired) return;
            expired = true;
            release();
            reject(new StorageSettlementIndeterminate("Application shutdown", cleanup));
          }, STORAGE_SETTLEMENT_MS);
          requests.set(id, timer);
          timers.add(timer);
        }),
      );
    }
    void cleanup.then(
      () => {
        release();
        resolve();
      },
      (error) => {
        release();
        reject(error);
      },
    );
  });
}

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  revive?: (error: WireError) => Error | undefined;
};

function workerWriter(path: string, attach: readonly AttachedDatabase[]): SqliteWriter {
  const worker = new Worker(THREAD) as Worker & { ref(): void; unref(): void };
  const pending = new Map<number, Pending>();
  const observers = new Set<SettlementObserver>();
  const observed = (id: number, waiting: boolean) => {
    for (const observer of observers) observer(id, waiting);
  };
  let next = 0,
    channels = 0,
    closing: Promise<void> | undefined,
    exiting: number | undefined,
    stopped: Error | undefined;
  // An idle writer never keeps the process alive; a pending commit does.
  const reference = () => {
    if (pending.size) worker.ref();
    else worker.unref();
  };
  const stop = (error: Error) => {
    stopped ??= error;
    for (const [id, waiter] of pending) {
      pending.delete(id);
      observed(id, false);
      waiter.reject(stopped);
    }
    reference();
  };
  worker.onmessage = (
    event: MessageEvent<{ id: number; ok: boolean; value?: unknown; error?: WireError }>,
  ) => {
    const waiter = pending.get(event.data.id);
    if (!waiter) return;
    pending.delete(event.data.id);
    observed(event.data.id, false);
    if (event.data.ok) waiter.resolve(event.data.value);
    else waiter.reject(decodeError(event.data.error!, waiter.revive));
    reference();
  };
  worker.onerror = (event) => {
    event.preventDefault?.();
    stop(new SqliteWriterClosed(`The SQLite write worker failed: ${event.message}`));
  };
  // Settles once the thread has exited, even before close() asks.
  const exited = new Promise<void>((resolve) =>
    worker.addEventListener("close", () => {
      stop(new SqliteWriterClosed());
      resolve();
    }),
  );
  function send<T>(message: Record<string, unknown>, revive?: Pending["revive"]): Promise<T> {
    if (stopped) return Promise.reject(stopped);
    const id = ++next;
    const result = new Promise<T>((resolve, reject) =>
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, revive }),
    );
    observed(id, true);
    worker.postMessage({ ...message, id });
    reference();
    return result;
  }
  const opened = send<void>({ kind: "open", path, attach: [...attach] });
  opened.catch(() => {});
  const writer: SqliteWriter = {
    offloop: true,
    channel<O, P extends WriteProcedures = WriteProcedures>(
      module: WriteModule<O, P>,
      options: O,
      revive?: WireErrorReviver,
    ): WriteChannel<P> {
      const channel = ++channels;
      let open = true;
      const ready = send<void>({ kind: "register", channel, module: module.url, options }, revive);
      ready.catch(() => {});
      const call = ((name: string, ...args: unknown[]) => {
        if (!open) return Promise.reject(new SqliteWriterClosed());
        return send({ kind: "call", channel, name, args }, revive);
      }) as ProcedureCall<P>;
      return {
        ready,
        call,
        async close() {
          if (!open) return;
          open = false;
          await send({ kind: "release", channel }).catch(() => {});
        },
      };
    },
    async idle() {
      await send({ kind: "idle" }).catch(() => {});
    },
    close() {
      return (closing ??= (async () => {
        await send({ kind: "close" }).catch(() => {});
        stop(new SqliteWriterClosed());
        // A statement the thread never finalized keeps its connection, and any
        // lock it holds, alive past the reply until the thread exits. Cleanup
        // guards bound that wait like a pending request.
        const exit = (exiting = ++next);
        observed(exit, true);
        worker.terminate();
        await exited;
        exiting = undefined;
        observed(exit, false);
      })());
    },
  };
  observeSettlement.set(writer, (observer) => {
    observers.add(observer);
    for (const id of pending.keys()) observer(id, true);
    if (exiting !== undefined) observer(exiting, true);
    return () => {
      observers.delete(observer);
    };
  });
  return writer;
}

const appPhases = new WeakMap<Database, "boot" | "serving">();
/**
 * `createApp` marks its database while it boots, then once it serves. With
 * `queryOnly`, the connection is made read-only at SQLite itself (#5262):
 * once the app's writes commit on the write worker, any write on it fails
 * with SQLITE_READONLY instead of racing the worker for the same WAL file.
 */
export function markAppPhase(
  db: Database,
  phase: "boot" | "serving",
  options: { queryOnly?: boolean } = {},
): void {
  appPhases.set(db, phase);
  if (options.queryOnly) db.exec("PRAGMA query_only = ON");
}
/** Current lifecycle phase recorded for `db` (`"boot"`, `"serving"`, or `"standalone"`). */
export function appWritePhase(db: Database): "boot" | "serving" | "standalone" {
  return appPhases.get(db) ?? "standalone";
}
