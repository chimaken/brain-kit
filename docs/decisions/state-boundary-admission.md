# Decision — filesystem-boundary operational-state admission

Before every governed turn, the host proves that none of its private
operational state (the UI database, the turn journal database, the journal
object store, quarantine and private host directories) is aliased into the
agent-writable brain (#1649). Walking the state directories on every admission
(`operationalStateRefusal`, `packages/ui-server/src/brain/operational-state.ts`)
costs O(objects): hundreds of milliseconds warm and seconds cold once the
journal object store holds tens of thousands of objects (#4301).

The maintainer ruled on 2026-11-20 (amended 2026-11-27 and 2026-11-28 on
[#4301](https://github.com/schlessera/brain-kit/issues/4301)) that walking
every file before each turn is rejected as the proof mechanism where the host
provides a real filesystem or subvolume boundary. This record captures that
ruling, the refuted shortcuts, and its non-coverage.

## The rule

- **Prove by boundary where there is one; walk only where there is not.**
  `evaluateStateBoundary` (`packages/ui-server/src/brain/operational-state.ts`)
  checks lexical and symlink containment for every declared state path first,
  then verifies that the host is Linux, the brain carries a verified native
  subvolume boundary (`hasNativeBrainBoundary`,
  `packages/host-runtime/src/server/worker-startup-view.ts`), every root and
  descendant mount uses a supported local filesystem
  (`SUPPORTED_BOUNDARY_FSTYPES`,
  `packages/ui-server/src/brain/operational-state.ts`), every state root and
  parent resolves to a device distinct from the brain's (with same-superblock
  separation permitted only across Btrfs subvolumes), and no live descendant
  mount under the brain or a state root aliases the other side.
- **One qualifying walk, then fingerprint-guarded reuse.**
  `createHostBoundary` (`packages/ui-server/src/brain/host-boundary.ts`) runs
  the full walk once when entering `"boundary"` mode and again whenever the
  fingerprint of the brain root, declared state paths, pinned canonical paths
  or relevant descendant mounts changes, re-verifying the fingerprint after the
  walk before recording it. While the fingerprint matches, warm admissions
  verify containment and the boundary fingerprint without scanning state
  directories (`aliasScan: { scans: 0, entries: 0 }`).
- **Symlink retargeting keeps prior targets covered.**
  `recordPinnedStatePaths` (`packages/ui-server/src/brain/operational-state.ts`)
  retains previously observed canonical state paths (and SQLite `-wal`, `-shm`
  and `-journal` sidecars) monotonically across the boundary's lifetime so
  retargeting a symlink cannot hide an already-open database from later checks.
- **Fail closed to `"walk"` on any missing guarantee or failed read.** Any
  failed identity read (`observePathIdentity`,
  `packages/ui-server/src/brain/operational-state.ts`), unsupported platform or
  filesystem, shared device, mount alias or missing native brain boundary falls
  back to `"walk"`, naming the reason in `stateBoundary.reason` on `/api/status`
  (`docs/integration-contract/http.md`). It never passes without walking.
- **Asynchronous launches stay qualified; synchronous maintenance walks.**
  Per the 2026-11-28 ruling on #4301, asynchronous worker launches remain held
  at their start gate and qualified against their own mount table
  (`evaluateWithRoutes`, `packages/host-runtime/src/server/worker-private-state.ts`).
  When turn admission runs in `"boundary"` mode without walking, `prepare`
  mints no admission walk receipt (`walkForAdmission`,
  `packages/host-runtime/src/server/worker-private-state.ts`), so every
  synchronous maintenance launch (`runMaintenanceWorkerSync`,
  `packages/host-runtime/src/server/maintenance-worker.ts`) runs the full walk
  before spawning.

## Refuted shortcuts (do not reintroduce)

- **Caching a passed walk on a shared filesystem** by elapsed time or by a
  Btrfs subvolume generation. Measured on #4301: Btrfs subvolume generation
  missed 16 of 16 writes without a sync, and after a sync advanced on 16 of 16
  plain reads.
- **Banning link creation inside the worker.** Blocking new links does not
  detect or repair a hard link that already existed on the host before the turn.

## Non-coverage

- **Synchronous maintenance launches (`runMaintenanceWorkerSync`)** are not
  mount-table qualified in this release; they run the alias walk before
  spawning and are counted in `runtime.unqualifiedLaunches`. A host mount that
  exposes private state outside the brain is not detected for these launches
  (#5026).
- **Host mounts added after a launch's start gate opens** can reach an already
  running worker; the next launch's qualification refuses it.
- **Hosting image volume layout** (creating sibling subvolumes or separate
  mounts for operational state) belongs to `brain-hosting-template`, not this
  package.

## Proportionate-containment checklist

- **Narrowest restriction:** An unverified or shared-volume layout falls back
  to the walk for that boundary only; a confirmed alias or exposure refuses
  only the affected turn or launch, never booting into an unusable host.
- **Restricted before refusing:** When boundary proof cannot be established
  (missing native boundary, shared volume, unsupported filesystem, failed
  identity read), admission degrades to the slower `"walk"` proof rather than
  refusing turns.
- **Automatic recovery:** Removing a mount alias, restoring a failed identity
  read or moving state onto a separate subvolume/filesystem takes effect on the
  next admission without a restart or manual script.
- **Historical records:** In-memory fingerprint state starts empty at boot and
  is never persisted; no historical record can wedge startup.
- **Durable owner-visible cause:** `/api/status` exposes `stateBoundary.mode`,
  `stateBoundary.reason`, `stateBoundary.checkedAt`, `stateBoundary.lastRefusal`,
  `runtime.privateStateLastExposure`, `runtime.operationalStateLastFailure` and
  `runtime.unqualifiedLaunches`.
