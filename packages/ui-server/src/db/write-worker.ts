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
export type WriteProcedures = Record<string, (...args: never[]) => unknown> & { close?: () => void };

/**
 * A procedure module: `url` is its own `import.meta.url`, which the worker
 * imports; `setup` runs once per channel on the write connection.
 */
export interface WriteModule<O> {
  url: string;
  setup(db: Database, options: O): WriteProcedures;
}

/** An error crossing the thread boundary: its class name and own fields. */
export interface WireError { name: string; message: string; fields: Record<string, unknown> }

export interface WriteChannel {
  /** Settles once the module's setup has run on the write connection. */
  readonly ready: Promise<void>;
  call<T>(name: string, ...args: unknown[]): Promise<T>;
  close(): Promise<void>;
}

export interface SqliteWriter {
  /** True when commits run in the worker thread, false for an inline in-memory writer. */
  readonly offloop: boolean;
  channel<O>(module: WriteModule<O>, options: O, revive?: (error: WireError) => Error | undefined): WriteChannel;
  /** Settles once every call submitted before it has settled. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** Calls one module's procedures by name; each call settles once its write has committed. */
export type ProcedureCall = <T = unknown>(name: string, ...args: unknown[]) => Promise<T>;

/**
 * A module's procedures on `writer` (#2850). Without one (a process that
 * commits its own writes, or a test), the same procedures run on `db` at
 * once, behind the same promises.
 */
export function procedureCaller<O>(db: Database, module: WriteModule<O>, options: O, writer?: SqliteWriter,
  revive?: (error: WireError) => Error | undefined): ProcedureCall {
  if (writer) {
    const channel = writer.channel(module, options, revive);
    return (name, ...args) => channel.call(name, ...args);
  }
  const procedures = module.setup(db, options);
  return <T>(name: string, ...args: unknown[]) => {
    try { return Promise.resolve(Reflect.apply(procedures[name]!, procedures, args) as T); } catch (error) { return Promise.reject(error); }
  };
}

/** Settles once `tail()` stops changing: every write it named, and any that replaced it while waiting, has settled. */
export async function untilStable(tail: () => Promise<unknown>): Promise<void> {
  let waiting: Promise<unknown>;
  do { waiting = tail(); await waiting; } while (waiting !== tail());
}

/** One caller's writes and their settlement (#4724). */
export interface TrackedCaller {
  /** Forwards; a synchronous throw becomes a rejected call. */
  call: ProcedureCall;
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
export function trackedCaller(forward: ProcedureCall): TrackedCaller {
  const pending = new Set<Promise<void>>();
  let current: Promise<void> | undefined;
  const record = (done: Promise<unknown>) => {
    const settled: Promise<void> = done.then(() => { pending.delete(settled); }, () => { pending.delete(settled); });
    pending.add(settled);
    current = undefined;
  };
  const tail = () => current ??= Promise.allSettled([...pending]).then(() => {});
  return {
    call<T>(name: string, ...args: unknown[]): Promise<T> {
      let done: Promise<T>;
      try { done = forward<T>(name, ...args); } catch (error) { done = Promise.reject(error); }
      record(done);
      return done;
    },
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
export function trackPendingEffect<E, T>(effects: Map<string, E[]>, sessionId: string, effect: E, done: Promise<T>): Promise<T> {
  const list = effects.get(sessionId) ?? [];
  list.push(effect);
  effects.set(sessionId, list);
  void done.then(() => {}, () => {}).then(() => {
    list.splice(list.indexOf(effect), 1);
    if (list.length === 0 && effects.get(sessionId) === list) effects.delete(sessionId);
  });
  return done;
}

export class SqliteWriterClosed extends Error {
  constructor(message = "The SQLite write worker is closed.") { super(message); }
}

export function encodeError(error: unknown): WireError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error), fields: {} };
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) if (["string", "number", "boolean"].includes(typeof value) || value === null) fields[key] = value;
  return { name: error.constructor?.name || error.name, message: error.message, fields };
}

function decodeError(wire: WireError, revive?: (error: WireError) => Error | undefined): Error {
  const error = revive?.(wire) ?? Object.assign(new Error(wire.message), { name: wire.name });
  for (const [key, value] of Object.entries(wire.fields)) {
    if (!(key in error)) Object.defineProperty(error, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return error;
}

const THREAD = new URL(`./write-worker-thread${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url).href;

/** A further database file the write connection owns, attached under `schema` (#2789's `journal.db`). */
export interface AttachedDatabase { schema: string; path: string }

/**
 * Opens the writer for `db`'s file, or an inline writer when `db` is in
 * memory. The worker connection attaches each `attach` file and commits it at
 * FULL as well; an inline writer uses `db`'s own attachments.
 */
export function openSqliteWriter(db: Database, options: { attach?: readonly AttachedDatabase[] } = {}): SqliteWriter {
  const path = db.filename;
  if (!path || path === ":memory:") return inlineWriter(db);
  const turn = new Int32Array(new SharedArrayBuffer(8));
  takeTurns(db, turn);
  return workerWriter(path, options.attach ?? [], turn);
}

/** `turn[0]`: who is writing now. `turn[1]`: app writes waiting for their turn. */
const FREE = 0, APP = 1;
export const WORKER_TURN = 2;

interface RawSqlite {
  transaction: Database["transaction"];
  exec: Database["exec"];
  query: Database["query"];
}
const rawSqlite = new WeakMap<Database, RawSqlite>();
const readSnapshotDepth = new WeakMap<Database, number>();

/**
 * Runs a consistent read-only SQLite snapshot without taking `takeTurns`'s
 * write-worker turn (`Atomics.wait`), and refuses any write attempt (#5130).
 *
 * When already inside a transaction (`db.inTransaction`), joins that
 * transaction under `PRAGMA query_only = ON` without starting a nested one.
 */
export function readSnapshot<T>(db: Database, fn: () => T): T {
  const raw = rawSqlite.get(db);
  const query = raw ? raw.query : db.query.bind(db);
  const exec = raw ? raw.exec : db.exec.bind(db);
  const transaction = raw ? raw.transaction : db.transaction.bind(db);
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

/**
 * The app connection and the worker never write at the same time (#2814).
 * Two connections in one process, both writing one WAL file, were measured failing an app `BEGIN IMMEDIATE` with SQLITE_BUSY after about
 * 37 ms despite a 5 s busy timeout, and a deferred transaction that reads and
 * then writes can lose its snapshot upgrade to a worker commit. So each
 * outermost transaction on `db` waits until the worker is between procedures,
 * then holds the turn until it ends, and so does every autocommit write; the
 * worker waits for its turn the same way, and lets a waiting app write go
 * first. A transaction keeps its own mode: a read-only deferred snapshot never
 * takes the write lock; pure-read callers use `readSnapshot(db, fn)` (#5130)
 * so they never wait on the write turn.
 */
function takeTurns(db: Database, turn: Int32Array) {
  const rawTransaction = db.transaction.bind(db);
  const rawExec = db.exec.bind(db);
  const rawQuery = db.query.bind(db);
  rawSqlite.set(db, { transaction: rawTransaction, exec: rawExec, query: rawQuery });
  // The app thread holds its turn once, however deeply its SQLite calls nest.
  let depth = 0;
  const audit = appWriteAudit(db);
  const taking = <A extends unknown[], R>(work: (...args: A) => R) => (...args: A): R => {
    if (depth > 0 || db.inTransaction) return work(...args);
    Atomics.add(turn, 1, 1);
    try { while (Atomics.compareExchange(turn, 0, FREE, APP) !== FREE) Atomics.wait(turn, 0, WORKER_TURN, 50); }
    finally { Atomics.sub(turn, 1, 1); }
    depth++;
    const observed = audit.observed(), before = observed ? audit.changes() : 0;
    try { return work(...args); }
    finally {
      depth--; Atomics.store(turn, 0, FREE); Atomics.notify(turn, 0);
      if (observed) { const rows = audit.changes() - before; if (rows > 0) audit.report(rows); }
    }
  };
  db.transaction = ((run: (...args: never[]) => unknown) => {
    const modes = rawTransaction(run);
    const mode = (call: (...args: never[]) => unknown) => taking((...args: unknown[]) => Reflect.apply(call, modes, args));
    return Object.assign(mode(modes), { deferred: mode(modes.deferred), immediate: mode(modes.immediate), exclusive: mode(modes.exclusive) });
  }) as Database["transaction"];
  // An autocommit write is a transaction of its own: it takes its turn too.
  for (const name of ["run", "exec"] as const) {
    const direct = name === "exec" ? rawExec : (db[name] as (...args: unknown[]) => unknown).bind(db);
    Object.defineProperty(db, name, { configurable: true, writable: true, value: taking(direct) });
  }
  const statements = new WeakSet<object>();
  for (const name of ["query", "prepare"] as const) {
    const make = (name === "query" ? rawQuery : db[name].bind(db)) as unknown as (sql: string, ...rest: unknown[]) => Record<string, unknown>;
    Object.defineProperty(db, name, { configurable: true, writable: true, value: (sql: string, ...rest: unknown[]) => {
      const statement = make(sql, ...rest);
      if (statements.has(statement)) return statement;
      statements.add(statement);
      // Reads need no turn; a RETURNING write runs through the readers too.
      for (const step of /\bRETURNING\b/i.test(sql) ? ["run", "get", "all", "values"] : ["run"]) {
        const call = (statement[step] as (...args: unknown[]) => unknown).bind(statement);
        Object.defineProperty(statement, step, { configurable: true, writable: true, value: taking(call) });
      }
      return statement;
    } });
  }
}

function inlineWriter(db: Database): SqliteWriter {
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  return {
    offloop: false,
    channel(module, options) {
      let procedures: WriteProcedures | undefined, failure: unknown;
      try { procedures = module.setup(db, options); } catch (error) { failure = error; }
      const ready = failure === undefined ? Promise.resolve() : Promise.reject(failure);
      ready.catch(() => {});
      return {
        ready,
        call<T>(name: string, ...args: unknown[]): Promise<T> {
          // Run at submission, exactly as a synchronous write did; errors keep
          // their class because nothing crosses a thread.
          let result: Promise<T>;
          try {
            if (closed) throw new SqliteWriterClosed();
            if (!procedures) throw failure;
            const procedure = procedures[name];
            if (typeof procedure !== "function" || name === "close") throw new Error(`Unknown write procedure ${name}.`);
            result = Promise.resolve((procedure as (...values: unknown[]) => T)(...args));
          } catch (error) { result = Promise.reject(error); }
          tail = result.catch(() => {});
          return result;
        },
        async close() { procedures?.close?.(); procedures = undefined; failure ??= new SqliteWriterClosed(); },
      };
    },
    async idle() { await tail; },
    async close() { closed = true; await tail; },
  };
}

// Registration observes the existing native pending map; it is not write state.
type SettlementObserver = (id: number, pending: boolean) => void;
const observeSettlement = new WeakMap<SqliteWriter, (observer: SettlementObserver) => () => void>();

/** Bound only real native storage waits during cleanup, never CLI or transport work. */
export function guardSqliteCleanup(writers: readonly SqliteWriter[], cleanup: Promise<void>): Promise<void> {
  const observers = [...new Set(writers)].flatMap(writer => observeSettlement.get(writer) ?? []);
  // In-memory procedures execute synchronously and have no native worker queue.
  if (!observers.length) return cleanup;
  return new Promise<void>((resolve, reject) => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const stops: (() => void)[] = [];
    let expired = false;
    const release = () => { for (const stop of stops) stop(); for (const timer of timers) clearTimeout(timer); timers.clear(); };
    for (const observe of observers) {
      // Request identities are local to each concrete writer.
      const requests = new Map<number, ReturnType<typeof setTimeout>>();
      stops.push(observe((id, pending) => {
        if (!pending) {
          const timer = requests.get(id);
          if (timer !== undefined) { clearTimeout(timer); timers.delete(timer); requests.delete(id); }
          return;
        }
        const timer = setTimeout(() => {
          if (expired) return;
          expired = true; release();
          reject(new StorageSettlementIndeterminate("Application shutdown", cleanup));
        }, STORAGE_SETTLEMENT_MS);
        requests.set(id, timer); timers.add(timer);
      }));
    }
    void cleanup.then(() => { release(); resolve(); }, error => { release(); reject(error); });
  });
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void; revive?: (error: WireError) => Error | undefined };

function workerWriter(path: string, attach: readonly AttachedDatabase[], turn: Int32Array): SqliteWriter {
  const worker = new Worker(THREAD) as Worker & { ref(): void; unref(): void };
  const pending = new Map<number, Pending>();
  const observers = new Set<SettlementObserver>();
  const observed = (id: number, waiting: boolean) => { for (const observer of observers) observer(id, waiting); };
  let next = 0, channels = 0, closed = false, stopped: Error | undefined;
  // An idle writer never keeps the process alive; a pending commit does.
  const reference = () => { if (pending.size) worker.ref(); else worker.unref(); };
  const stop = (error: Error) => {
    stopped ??= error;
    for (const [id, waiter] of pending) { pending.delete(id); observed(id,false); waiter.reject(stopped); }
    reference();
  };
  worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; value?: unknown; error?: WireError }>) => {
    const waiter = pending.get(event.data.id);
    if (!waiter) return;
    pending.delete(event.data.id);
    observed(event.data.id,false);
    if (event.data.ok) waiter.resolve(event.data.value);
    else waiter.reject(decodeError(event.data.error!, waiter.revive));
    reference();
  };
  worker.onerror = event => { event.preventDefault?.(); stop(new SqliteWriterClosed(`The SQLite write worker failed: ${event.message}`)); };
  worker.addEventListener("close", () => stop(new SqliteWriterClosed()));
  function send<T>(message: Record<string, unknown>, revive?: Pending["revive"]): Promise<T> {
    if (stopped) return Promise.reject(stopped);
    const id = ++next;
    const result = new Promise<T>((resolve, reject) => pending.set(id, { resolve: resolve as (value: unknown) => void, reject, revive }));
    observed(id,true);
    worker.postMessage({ ...message, id });
    reference();
    return result;
  }
  const opened = send<void>({ kind: "open", path, attach: [...attach], turn });
  opened.catch(() => {});
  const writer: SqliteWriter = {
    offloop: true,
    channel(module, options, revive) {
      const channel = ++channels;
      let open = true;
      const ready = send<void>({ kind: "register", channel, module: module.url, options }, revive);
      ready.catch(() => {});
      return {
        ready,
        call<T>(name: string, ...args: unknown[]) {
          if (!open) return Promise.reject(new SqliteWriterClosed());
          return send<T>({ kind: "call", channel, name, args }, revive);
        },
        async close() {
          if (!open) return;
          open = false;
          await send({ kind: "release", channel }).catch(() => {});
        },
      };
    },
    async idle() { await send({ kind: "idle" }).catch(() => {}); },
    async close() {
      if (closed) return;
      closed = true;
      await send({ kind: "close" }).catch(() => {});
      stop(new SqliteWriterClosed());
      worker.terminate();
    },
  };
  observeSettlement.set(writer, observer => {
    observers.add(observer);
    for (const id of pending.keys()) observer(id,true);
    return () => { observers.delete(observer); };
  });
  return writer;
}

/**
 * App-connection write observation (#3004). Every hosted-path `ui.db` write
 * commits on the write worker; an outermost app-connection turn that still
 * changes rows is reported, with its calling stack and the app's phase, to the
 * observer registered for its database (or for every database). The guard in
 * the hosted test helpers refuses a serving-phase write; the inventory script
 * records them all. Nothing is observed unless an observer is registered.
 */
export interface AppWrite { phase: "boot" | "serving" | "standalone"; rows: number; stack: string }
export type AppWriteObserver = (write: AppWrite) => void;
const appPhases = new WeakMap<Database, "boot" | "serving">();
const appObservers = new WeakMap<Database, AppWriteObserver>();
let everyAppObserver: AppWriteObserver | undefined;
/** `createApp` marks its database while it boots, then once it serves. */
export function markAppPhase(db: Database, phase: "boot" | "serving"): void { appPhases.set(db, phase); }
/** Observes `db`'s app-connection writes, or every database's with `"every"`; `undefined` stops. */
export function observeAppWrites(target: Database | "every", observer: AppWriteObserver | undefined): void {
  if (target === "every") everyAppObserver = observer;
  else if (observer) appObservers.set(target, observer);
  else appObservers.delete(target);
}
function appWriteAudit(db: Database): { observed(): boolean; changes(): number; report(rows: number): void } {
  const total = db.query("SELECT total_changes() AS n");
  return {
    observed: () => appObservers.has(db) || everyAppObserver !== undefined,
    changes: () => (total.get() as { n: number }).n,
    report(rows) {
      // Deep enough to reach a test's own frame below a product call (#3004).
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 64;
      const stack = new Error().stack ?? "";
      Error.stackTraceLimit = limit;
      const write = { phase: appPhases.get(db) ?? "standalone", rows, stack } as const;
      everyAppObserver?.(write);
      appObservers.get(db)?.(write);
    },
  };
}
