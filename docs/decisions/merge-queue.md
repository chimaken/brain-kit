# FIFO merge queue, isolated dry runs and server-side clean refresh

**2026-12-07, maintainer ruling on [#5620](https://github.com/schlessera/brain-kit/issues/5620#issuecomment-7478548191).**
Amends [server-side-merge.md](server-side-merge.md) and
[lease-retirement.md](lease-retirement.md). No merge gate is weakened or
reordered.

## Decision

- **Real merges queue FIFO with `queue: max`.** `.github/workflows/merge.yml`
  uses `queue: max` and `cancel-in-progress: false` on `merge-main`, retaining
  up to 100 pending real merge runs in dispatch order instead of GitHub
  Actions' default one-pending-run slot.
- **Dry runs leave `merge-main`.** Read-only dry runs (`inputs.dry_run == true`)
  use a per-run concurrency group (`merge-dry-<run_id>`) so they execute
  immediately in parallel without waiting behind or displacing real merges
  (`MERGE_CONCURRENCY_GROUP`, `scripts/checks/check-ci-workflows.ts`). Draft heavy
  feedback ignores unfinished dry runs by matching the workflow's `run-name`
  and fails closed on any real or unrecognized unfinished run
  (`MERGE_RUN_NAME`, `scripts/checks/check-ci-workflows.ts`; `isMergeDryRun` and
  `yieldReason`, `scripts/merge/heavy-feedback.ts`).
- **Queued stale-base PRs refresh cleanly on the runner.** Because an earlier
  merge in the FIFO queue advances `main`, a waiting PR whose recorded base
  lags `main`'s live tip (`ordinaryMainCandidate`, `scripts/merge/merge-gates.ts`)
  would otherwise fail immediately on start. Before writing anything,
  `scripts/merge/land.ts` evaluates every non-base gate (red main, milestones,
  `check:pr` receipt, independent review, proof-system lane) and checks
  `git merge-tree --write-tree` against `main`'s tip. If the merge is clean,
  `refreshStaleBase` (`scripts/merge/land.ts`) calls
  `PUT /repos/{owner}/{repo}/pulls/{pr}/update-branch` pinned to
  `expected_head_sha` with the merge app token (`BRAIN_MERGE_TOKEN`), verifies
  that the resulting commit has exact parents `[previousHead, mainTip]` and the
  exact locally computed tree, re-verifies review and proof-system gates, waits
  for fresh `contract.yml` and `ci.yml` (`waitForContract` and
  `waitForFastLaneCI`, `scripts/merge/land.ts`; or automatically runs
  `requestConfirmation`, `scripts/merge/land.ts` for core-package PRs), and lands the
  verified refreshed head.
- **Conflicts, moved heads and gate failures still refuse before writing.**
  A merge conflict, an unapproved push, a tampered refresh commit or any
  failed gate fails the run without merging and lets the next queued run start.

## Why

- **Default `concurrency` silently cancels queued merges.** Without
  `queue: max`, GitHub Actions keeps only one pending run per group; a third
  dispatch cancels the waiting run before it creates a job, even with
  `cancel-in-progress: false`. On 2026-12-07 parallel dispatches repeatedly
  displaced each other's dry runs and real merges (#5620).
- **A deeper static queue without refresh queues guaranteed failures.**
  Every queued PR behind a successful merge has an older `base.sha` and fails
  on arrival unless the runner refreshes it onto the new `main`. Clean two-parent
  merges of `main` already preserve recorded independent reviews
  (`alteredMerges`, `scripts/merge/review-receipt.ts`), `check:pr` receipts and
  ancestor proof-system qualification, and `BRAIN_MERGE_TOKEN` already holds
  the permissions required to trigger `synchronize` checks.
- **Local host locks deadlock and miss external dispatchers.** A host-local
  filesystem lock fails to cover other machines or human dispatches, stalls
  when a holder exits unexpectedly, and reintroduces the client-side liveness
  failures Re-ruling 10 retired.
- **Native `queue: max` avoids custom queue state.** A separate compare-and-swap
  queue ref and drainer workflow would add a second workflow, crash-recovery
  state and self-dispatch bookkeeping for a FIFO queue GitHub Actions now holds
  natively (already in use on `.github/workflows/project-sync.yml`).

## Consequences

- The dispatch command is unchanged:
  `gh workflow run merge.yml -f pr=<n> -f head_sha=<sha> -f issues=owner/repo#N,... [-f confirm=true | -f fixes_main_run=<run>] -f dry_run=false`.
- `mergeWorkflowProblems` (`scripts/checks/check-ci-workflows.ts`) requires
  `MERGE_CONCURRENCY_GROUP`, `queue: max`, `cancel-in-progress: false` and
  `MERGE_RUN_NAME`.
- The merge job timeout rises from 90 to 105 minutes so a queued full-lane PR
  keeps its full 75-minute confirmation window after branch refresh and
  contract checks.
