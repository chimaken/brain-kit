# The client-side integration lease retires

> **2026-12-07:** draft heavy feedback now ignores read-only dry-run `merge.yml`
> runs and yields only to real or unrecognized unfinished merge runs:
> [merge-queue.md](merge-queue.md).

**2026-12-04, maintainer Re-ruling 10 ([#5259](https://github.com/schlessera/brain-kit/issues/5259)) and the
[2026-12-04 rulings on #5259](https://github.com/schlessera/brain-kit/issues/5259#issuecomment-7409497612).**
It supersedes [ci-utility.md, "Exact-candidate integration reservation"](ci-utility.md#exact-candidate-integration-reservation)
and completes [server-side-merge.md](server-side-merge.md).

## Decision

- **Merges serialize in the merge workflow only.** `integrate.ts` keeps
  `lane`, `main-status` and `declare-fix`. Its `acquire`, `confirm`, `merge`,
  `renew`, `release`, `revoke` and `inspect` commands are refused by name, and
  `scripts/integration-reservation.ts`, its lease and its renew loop are
  removed. The red-main record's store is `RedMainStore`
  (`scripts/red-main/red-main-store.ts`) on its own ref
  ([red-main-record-ref.md](red-main-record-ref.md)), and nothing reads the
  reservation ref any more.
- **The merge workflow refuses no lease.** With none left, its live-lease gate
  went with it.
- **Draft heavy feedback yields to the merge queue.** Admission waits while a
  `merge.yml` run is queued or in progress, as it waited for a live lease, read
  with one list call per check (`yieldReason`, `scripts/merge/heavy-feedback.ts`).
- **The merge-path report reads who merged.** A PR observation records whether
  a GitHub App merged it, never who (`mergedByApp`, `scripts/ci-throughput.ts`).
  - `recorded`: an app merge, or an archived lease for the merged head.
  - `expedited`: the red-main record's history names the PR as an expedited
    fix (`expeditedPRs`, `scripts/ci-red-main.ts`).
  - Hourly collection no longer reads reservation history. `--reservations` is
    refused, and archived histories stay readable.
- **A merge commit is allowed for one landing.** `merge_method=merge` lands a
  merge commit whose parents are the exact base, then the exact head, with the
  proved tree. It exists for the test-health-push epic landing, which keeps each
  batch one revertable commit. Squash stays the rule and the default.
- **The reservation ref is deleted** after this change merges.

## Why

- The lease's renewals, contention and starvation were the cost Re-ruling 10
  named. The workflow's `merge-main` group gives the same one-at-a-time
  guarantee, held by GitHub instead of a process that must not die.
- The workflow merged real PRs with the app token, and each squash got its
  main-push run (#5344, #5346, #5357). #5257, the build work that #5259 waited
  for, has closed.
