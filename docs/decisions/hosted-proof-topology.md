# Hosted proof topology: eight unit partitions on main, four layout shards, one job per native proof

**2026-12-10, maintainer decisions D1, D2 and D4 on [#5808](https://github.com/schlessera/brain-kit/issues/5808).**
D4 amends the 2026-12-01 ruling on
[#5177](https://github.com/schlessera/brain-kit/issues/5177), which raised
layout from two shards to three. This record supersedes three sentences of
[ci-utility.md](ci-utility.md), a frozen record that stays as written:

- "**Main pushes and exhaustive runs** keep four, so a main run needs no more
  runners than before."
  ([Eight unit partitions for ready confirmation](ci-utility.md#eight-unit-partitions-for-ready-confirmation).)
  They now use eight.
- "There are four measured-cost unit partitions […], three browser and three
  layout partitions". Main and exhaustive runs now use eight unit partitions
  and every run four layout shards; browser keeps three.
- "Runtime proof uses two independently selected jobs." `runtime` is still one
  job; `runtime_host` is now one job per native proof.

## Decision

- **D1: eight unit partitions at every cadence.** The base of
  `UNIT_PARTITIONS` (`scripts/proof-shards.ts`) rises from four to eight, so
  main pushes (`integrated`) and exhaustive runs plan up to eight partitions,
  as ready confirmation and draft heavy feedback already did. The table stays
  the one owner: the planner publishes `unit_shards`, the matrix and its
  divisor follow it, the aggregate refuses a published set that differs from
  the plan (`validateSelections`, `scripts/merge/candidate-proof.ts`), and the
  weight refresh requires eight jobs from a main run (`refreshUnitCosts`,
  `scripts/refresh-unit-costs.ts`).
- **D2: one job per native proof.** `runtime_host` is a three-job matrix. Job
  N runs entry N of `RUNTIME_HOST_PROOFS` (`scripts/proof-shards.ts`): native
  managed hosted admission, native separate-UID worker identity and native
  reference pool allocation. It names its entry with `--shard=N/3`; a missing,
  malformed or mismatched part fails the job before it reads a plan, so no job
  runs nothing or all three (`runtimeHostProof`, `scripts/ci-proof.ts`). Each
  job keeps its own checkout, install, plan, native runtime setup, kernel
  traces, outcome summary and diagnostics upload (`runtime-host-proof-N`), and
  the 12-minute setup, 45-minute proof and 60-minute job limits. The aggregate
  reads `needs.runtime_host.result`, which is `success` only when every job of
  the matrix passed. The merge path requires all three jobs by name when the
  category is selected (`verifyIntegrationProof`,
  `scripts/merge/integration-proof.ts`).
- **D4: four layout shards.** `PROOF_SHARDS.layout` rises from three to four,
  and the `layout` matrix is `[1, 2, 3, 4]` with divisor `/4`. The committed
  weights (`scripts/browser-shard-costs.json`) split the 120 discovered layout
  specs into four shards of 30 specs and 455 weighted seconds each, every spec
  exactly once (`balanceBrowserSpecs`, `scripts/browser-shards.mjs`).
- **The workflow guard owns the shapes.** `bun run lint` refuses a layout
  matrix or divisor other than `PROOF_SHARDS`, and a `runtime_host` job whose
  strategy is not exactly the inventory's part numbers with
  `fail-fast: false`, whose proof step is not `--shard=${{ matrix.shard }}/3`,
  or whose parts share one artifact name (`workflowProblems`,
  `scripts/checks/check-ci-workflows.ts`). Draft heavy feedback runs ci.yml's
  own jobs, so `.github/workflows/heavy-feedback.yml` changes with it.

## Why

Measured on GitHub's `ubuntu-24.04` runners (4 vCPU, 16 GB) on 2026-12-10:
main run [48556454996](https://github.com/schlessera/brain-kit/actions/runs/48556454996)
(the push of `3a60e66e`) and the same change's ready-confirmation run
[48553714261](https://github.com/schlessera/brain-kit/actions/runs/48553714261).
Proof seconds, CPU share and sampled peak memory come from each job's
resource receipt (`tmp/proof-resources.json`).

| Job | Proof | CPU | Peak memory |
| --- | --- | --- | --- |
| main `unit` 1–4 | 730.3, 905.2, 725.6 and 680.5 s | 60–64% | 3.0–4.0 GiB |
| confirmation `unit` 1–8 | 394.5–593.5 s | 58–71% | 3.0–4.3 GiB |
| main `runtime_host` | 790.1 s, serial: 456.6 + 247.1 + 86.4 s | 23% | 1.9 GiB |
| main `layout` 1–3 | 752.4, 606.5 and 654.8 s | 28–37% | 4.0–6.5 GiB |

- **The unit tier was main's critical path.** `unit (2)` ran 997 s as a job
  and finished 1,062 s into the run, whose aggregate finished at 1,121 s. The
  ten main runs of 2026-12-10 before 14:00 UTC took 17.8 to 26.5 minutes from
  creation to completion. The same change's eight confirmation partitions
  finished their proof within 593.5 s.
- **`runtime_host` and layout came next.** The `runtime_host` job took 888 s
  and the slowest layout shard 819 s. Neither is bound by CPU: the three
  native proofs ran one after another at 23% of four CPUs, and layout runs
  its specs one file at a time per project at about 30%. Splitting them
  shortens the longest job without changing what any proof runs. The slowest
  native proof alone takes 456.6 s.
- **Nothing is weakened.** Every test, proof command, deadline, selection rule
  and gate is unchanged. Unit partitions keep two test processes each; D3 of
  #5808 measures a third first and changes nothing without a further ruling.

## Known costs

- A fully selected main push or exhaustive run uses seven more runners: four
  unit, two `runtime_host` and one layout. Each new job pays its own checkout,
  install and setup. A unit shard spends about 170 s before its first test, 87
  s of it building its prepared tree, and each `runtime_host` job builds the
  native image. Summed runner time rises while the slowest job shortens.
- The merge path's job bound (`MAX_RUN_JOBS`,
  `scripts/merge/integration-proof.ts`) rises from 48 to 51, inside the 100
  jobs one inventory page returns.
- The figures above are the old topology's. The off-main qualification
  dispatch on the implementing pull request is the first measurement of the
  new one.
