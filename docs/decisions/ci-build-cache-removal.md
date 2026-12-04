# Removal of the dormant isolated CI build cache

> **2026-12-04 — "What stays" partly superseded by
> [incremental-build.md](incremental-build.md) (maintainer ruling on #5257).**
> `bun run build` now reuses a package whose recorded build fingerprint still
> matches; the freshness proof stays and gains an unchanged-repeat case. The
> deletion of the isolated CI build operation stands.

**2026-12-03, maintainer Re-ruling 5 ([epic #5245](https://github.com/schlessera/brain-kit/issues/5245), [#5248](https://github.com/schlessera/brain-kit/issues/5248)).**
Supersedes [isolated-ci-build.md](isolated-ci-build.md), which stays as the
historical record of what was built and why it was never activated.

## Decision

Delete the dormant isolated CI build operation now: the `scripts/ci-build-*`
modules, their qualification policy `scripts/ci-build-qualification.json`, the
eight `tests/ci-build-*.test.ts` files, and the `BRAIN_CI_BUILD_OPERATION`
branch in `scripts/build.ts`. Every `bun run build` compiles every selected
package, as it already did in every context. Faster CI builds come from
incremental `tsc -b` project references and shared CI build artifacts, tracked
in a separate epic, not from containerized output reuse.

## Why

- **It never ran.** The policy shipped as `"activation": "unqualified"` on
  2026-10-20 and stayed there. No workflow set `BRAIN_CI_BUILD_OPERATION`, so
  every build took the ordinary path, and the operation's only effect was
  cost: about 1,450 lines of scripts and 410 lines of tests that every
  build-script change had to keep green.
- **Its activation criteria could not close.** The
  [deferral ruling](https://github.com/schlessera/brain-kit/issues/2319#issuecomment-6284109466)
  left the ambient-input, native-provenance and comparable hosted-cost criteria
  open, and the finite local controls recorded in the old record showed
  concrete limits (vDSO clock reads, kernel and hardware inputs, binary
  provenance) that more samples could not remove.
- **A cheaper mechanism covers the same need.** Incremental project references
  let the compiler decide what is stale from its own inputs, and a build
  artifact shared between jobs of one CI run avoids repeat compilation without
  a persistent cache whose authority has to be qualified.

## What stays

- `scripts/build.ts`, `scripts/build-execution.ts`, `scripts/build-receipt.ts`
  and `scripts/workspace-lease.mjs` behave as before. `--force` stays accepted.
- `tests/build-freshness.test.ts` keeps its proof that changed configuration,
  compilers, sources and damaged output always rebuild. Its tests that drove
  the dormant intent and a malformed qualification policy went with the code
  they exercised.
- `tests/script-closure.test.ts` asserts that no `scripts/ci-build-` file is
  reachable from `scripts/build.ts`.

## The removed code

The last tree that carried it is
[`96f52cc68f3af993b33878ee2ffcf62d1f8f083d`](https://github.com/schlessera/brain-kit/tree/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/scripts):
the operation entry
[`scripts/ci-build-operation.ts`](https://github.com/schlessera/brain-kit/blob/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/scripts/ci-build-operation.ts),
its policy
[`scripts/ci-build-qualification.json`](https://github.com/schlessera/brain-kit/blob/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/scripts/ci-build-qualification.json)
and the hook in
[`scripts/build.ts`](https://github.com/schlessera/brain-kit/blob/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/scripts/build.ts).
Restoring it means reopening #2319's criteria and a new maintainer ruling, not
reverting this change.
