# Geo admission: an OS-reclaimed SQLite lock

**2026-12-03, maintainer Re-ruling 8 ([epic #5245](https://github.com/schlessera/brain-kit/issues/5245), [#5252](https://github.com/schlessera/brain-kit/issues/5252)).**
Supersedes the lock paragraph of
[geo-operations.md, "Service cache and admission"](geo-operations.md#service-cache-and-admission--2026-10-01).
Everything else in that section stands: one shared response cache, persisted
start and cooldown state, public floors anchored after dispatch, and admission
grouped by operator.

## What was wrong

Geo admission was an exclusive `.lock` file created with `wx` and removed by its
owner ([`exchange`, `packages/geo/src/server/io.ts` at 96f52cc](https://github.com/schlessera/brain-kit/blob/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/packages/geo/src/server/io.ts#L119-L131)).
An owner killed by SIGKILL or the OOM killer never removed it, and every later
geo call on the host failed with `admission_timeout` until someone deleted the
file by hand. A failed cleanup or a failed state write kept the file on purpose,
with the same result. One crashed process made a whole capability unusable
until a manual step, which [proportionate containment](proportionate-containment.md)
rules out.

The 2026-10-01 record rejected automatic recovery because stale-file removal or
a lease could admit a second request while the first owner was still alive. It
also kept `bun:sqlite` out of the server export, which must load under Node.

## The ruling

The lock is an empty SQLite database beside the state file
(`<group>.lock.db`), held with `BEGIN IMMEDIATE` and `busy_timeout = 0`, as
core's compute lock is (`tryLock`, `packages/core/src/lib/compute/lock.ts`).
The kernel's advisory record lock under it is released when the owning process
dies, however it dies. A dead owner never needs reclaiming, and a live owner can
never be mistaken for a dead one: there is no PID record, lease timer or
stale-file removal to get wrong. The file holds no data and is never unlinked,
so every waiter addresses the same inode.

The driver is chosen at runtime (`tryAdmissionLock`,
`packages/geo/src/server/admission-lock.ts`): `bun:sqlite` under Bun,
`node:sqlite` under Node, both loaded by dynamic import, so the server export
still loads under Node. Both drive SQLite's own file locking, so a Bun and a
Node process exclude each other.

A pacing or cooldown time that could not be persisted no longer latches
admission shut. The process that hit the failure keeps the lock until that time
passes (`releaseAfter`, `packages/geo/src/server/io.ts`), so no request starts
earlier than it would have, and then releases it. The hold never keeps a
process alive: one that exits first releases the lock, and the persisted state
governs, exactly as after a crash.

## Checklist

- **Trigger and what it does not cover.** A live owner holds admission for one
  operator group; a waiter gives up after `admissionWaitMs` with
  `admission_timeout` and sends nothing. It does not cover a remote network
  operation still running after its process died: the kernel ended the
  connection with the process.
- **Restriction.** One operator group's admission, the narrowest shared state.
  Other groups and cached answers stay available.
- **Restricted mode.** A failed state write restricts by holding admission only
  until the unpersisted floor or cooldown passes, rather than refusing until an
  operator acts.
- **Clearing.** Automatic: process exit releases the lock, and a held floor or
  cooldown releases itself. No owner action exists or is needed.
- **Where the cause shows.** The request's own result: `admission_timeout`,
  or `cache_unavailable` / `admission_denied` naming the failed write.
- **Scope proof.** `packages/geo/tests/io.test.ts` kills a Bun and a Node owner
  with SIGKILL and admits the next request; a live owner and an unpersisted
  floor hold admission and then release it. The packed `geo-admission` probe
  (`scripts/ci-pack-probe.mjs`) repeats the SIGKILL proof against the packed
  package under Bun and Node.

## Alternatives rejected

- **Stale-file removal by PID or age.** PID reuse and PID namespaces make a
  live owner look dead; this is the reason the 2026-10-01 record gave.
- **`flock(2)` on the `.lock` file.** Neither runtime exposes it without a
  native addon.
- **Static `bun:sqlite` import.** It breaks the packed Node import of
  `@schlessera/brain-geo/server`.

The earlier protocol's `.lock` files are ignored and may be deleted.
