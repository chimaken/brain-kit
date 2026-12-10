# The app connection is read-only once its write worker opens

**2026-12-05, maintainer Re-ruling 6 ([epic #5260](https://github.com/schlessera/brain-kit/issues/5260), rulings on [#5262](https://github.com/schlessera/brain-kit/issues/5262)).**
Supersedes two parts of [sqlite-write-worker.md](sqlite-write-worker.md): "App
transactions and worker procedures take turns" (with the `takeTurns` half of
"Pure-read snapshots use `readSnapshot`") and "The inventory and its guard
(#3004)". Its write worker, FULL durability, submission order and
`journal.db` ownership still stand.

## Decision

- **No app-connection write after the write worker opens.** Once `createApp`
  opens its write worker for a file-backed database, it makes its own
  connection read-only at SQLite (`PRAGMA query_only = ON`, `markAppPhase`,
  `packages/ui-server/src/db/write-worker.ts`). Every write from then on
  commits on the worker; SQLite refuses any other with `SQLITE_READONLY`. The
  native lease store does the same on its own database
  (`packages/ui-server/src/brain/native-brain-leases.ts`).
- **Boot writes come first or go to the worker.** Pruning principals, the
  scheduled-jobs principal and the recorded backend failures run before the
  worker opens. The schedule root's first insert (`ensureRoot`,
  `packages/ui-server/src/schedules/service.ts`), the invalid subscription mint
  date and reference-source recovery's catalog changes
  (`sourceRecoverySettle`, `packages/ui-server/src/brain/reference-source-writes.ts`)
  commit on the worker. A governed turn abandoned between the two boot
  reconciliations is closed on the earlier connection that
  `reconcileExisting` opened (`createHostExecution`,
  `packages/ui-server/src/brain/host-execution.ts`).
- **The handle the app returns is read-only.** `BrainUiApp.db` is the same
  connection, so a write through it fails once `createApp` resolves. That is a
  breaking change, approved on #5262 and recorded in the
  [package API](../integration-contract/package-api.md#read-only-serving-app-handle-breaking-0460-5262).
- **An inline writer keeps a writable connection.** An in-memory database, and
  the repository-only inbox dispatch fixture, commit on the app connection
  itself through an inline writer (`openSqliteWriter(db, { inline: true })`).
  There is no second connection to race.
- **`takeTurns` is gone**, with its `bun:sqlite` patching, the worker's turn,
  `observeAppWrites`, the hosted-test guard and the two write-audit scripts.
  A component built outside `createApp` that needs to write gets a writer or a
  connection of its own.

## Why

- **Two writers on one WAL file are the hazard, not the event loop.** The
  turn existed because the app connection and the worker both wrote
  `ui.db`. A deferred transaction that reads, then writes, while the worker
  commits in between fails at once with `SQLITE_BUSY_SNAPSHOT` (errno 517),
  which no busy timeout retries; an app `BEGIN IMMEDIATE` behind a worker
  committing back to back blocked the event loop for up to 3.1 s in a
  prototype that only deleted the turn. With the app connection read-only,
  only the worker writes, so neither can happen and nothing needs to wait.
- **SQLite enforces it.** An inventory of app-connection writes was a snapshot
  of the paths a suite reached; a read-only connection refuses every write
  wherever it comes from, including one that changes no row, which the audit
  could not see.
- **The serving loop had already stopped waiting.** The probe below found no
  turn taken on main. Retiring `takeTurns` removes a mechanism that could only
  block the event loop, plus a monkey-patch of `bun:sqlite` on every app
  statement.

## Measurements

`scripts/measure/measure-serving-lag.ts` (#5261) in the offline test container
(`--network=none`, Bun 1.4.4, Linux x64, 16 CPUs, NVMe):
`--seconds 30 --clients 3 --writers 3 --fsync-mib 8 --commit-stall-ms 250`.
"Turns taken" are `takeTurns` acquisitions on the serving loop, "waits" its
`Atomics.wait` calls; drift is a 10 ms timer's lateness.

Before is main at `6fe6947dfc173c11b1ec82c4cac287f438bca587`, after is the
change that retired `takeTurns` on top of it, both run back to back on
2026-12-05:

| tree | phase | turns taken | waits | timer drift ms p50/p95/max | stalls > 20 ms | `/api/health` ms p50/p95/max | draft saves, p50 ms |
|---|---|---|---|---|---|---|---|
| before | idle | 0 | 0 | 0.26 / 0.37 / 10.98 | 0 | – | – |
| before | load | 0 | 0 | 0.91 / 18.07 / 59.08 | 66 (1,784 ms) | 2.91 / 23.3 / 37.96 | 870, 12.11 |
| before | load+fsync | 0 | 0 | 0.15 / 0.37 / 156.11 | 8 (650 ms) | 0.66 / 2.8 / 149.62 | 39, 1,701 |
| after | idle | 0 | 0 | 0.23 / 0.36 / 9.79 | 0 | – | – |
| after | load | 0 | 0 | 0.64 / 15.6 / 48.69 | 51 (1,325 ms) | 1.58 / 18.49 / 36.46 | 892, 12.51 |
| after | load+fsync | 0 | 0 | 0.14 / 0.36 / 145.37 | 5 (281 ms) | 0.61 / 2.15 / 120.41 | 39, 1,664 |

No turn and no wait on the serving loop, before or after: `readSnapshot`
(#5130) had already taken every serving read the workload reaches off the
turn. Retiring it removes the mechanism, not a measured wait. Under the
simulated 250 ms commit stall, writes are bound by the worker's commits on both
trees (39 draft saves in 30 s, conversation turns of about 40 s); the
remaining event-loop stalls come from synchronous reads, as #5261 found.

Before #5130 (`b65bcd11bc80a2b0042033e85aaf5b544580ed4f`), the same probe
measured 891 turns and 666 waits under load, and under fsync contention 149
waits totalling 6,621 ms, blocked acquisitions of 254 / 507 / 804 ms
(p50/p95/max) and `/api/health` up to 795 ms. The full before table is on
[#5261](https://github.com/schlessera/brain-kit/issues/5261).

## Rejected

- **Make every remaining app write `immediate` and keep a second writer.** It
  avoids `SQLITE_BUSY_SNAPSHOT` but keeps the busy-handler wait at boot and
  needs an inventory of deferred read-then-write transactions that no tool
  produces.
- **Keep `takeTurns` and make the connection read-only only while serving.**
  The patching and the cross-thread lock would then exist only for boot
  writes, and every one of those can run before the worker opens or on it.
- **Move the inbox dispatcher's writes onto the worker now.** Its transactions
  call back into main-thread closures; production builds no dispatcher
  (#689), so its fixture uses an inline writer until dispatch is enabled.
