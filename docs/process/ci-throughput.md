# Reliable parallel integration throughput

The objective is more first-pass green integrations per day while preserving
proof obligations and monitoring recovery and reported incidents. This is a
pipeline proxy for reliable delivery, not a guarantee of defect-free behavior.
PR counts can reward smaller slices; compare size, workload, runner and policy
cohorts before attributing an improvement to parallelism.

The [integration evidence inventory](ci-evidence.md) maps each metric to its
producer, normalized schema, cadence, retention and collection gaps.

## Collect the operational evidence

The [timing collector](ci-timings.md) joins job/step durations to PR lifecycle,
readiness events, change size and immutable squash objects. Enrich an existing
archive without rediscovering every workflow run:

```sh
bun scripts/ci-timings.ts enrich --resources \
  --since 2026-07-05T00:00:00Z --until 2026-07-12T00:00:00Z \
  --out tmp/ci-timings
bun scripts/ci-timings.ts report --out tmp/ci-timings [--history origin/main]
```

`--resources` also reads the latest green final-head aggregate's candidate
receipt. Live collection reads planner cadence context; old archives cannot
always distinguish feedback from confirmation. Missing context/receipts remain
unknown. Reservation history came from the client-side lease's public Git
ref; that lease retired with #5259, so `--reservations` is refused and only
archived reservation histories remain. In them actor IDs and revocation prose
are omitted, and protocol expiry establishes authorized lease time, not actual
worker activity or caller waiting.

Hourly incremental collection includes PR lifecycle and
[red-main](#red-main-incidents-flakes-and-proof-stopped-while-red) history,
within the [shared API budget](ci-timings.md#api-cost-and-expected-coverage-gaps). Explicit
`--since`/`--until` choose the half-open throughput analysis interval. Without
them, collection manifests supply a bounding interval whose gaps need review.
An interval is not a claim of complete acquisition. `enrichment.json` records
requested PR IDs and errors; missing lifecycle records can undercount deliveries.
New invocations preserve manifests under `collections/<id>/`, so later single-run
acquisition cannot erase earlier windows. Report recursively merges archived
PR/event files, preferring newer PR observations and refusing conflicting event
IDs. Downloaded acquisition manifests and reservation histories are read
recursively too. `lifecycleAcquisition` retains the original scopes and lists
unresolved errors and missing requested PRs. Failed PR discovery remains visible:
a later archive's window cannot establish the original missing cohort.
`reservationAcquisition` retains
source ref/head identities and each deduplicated lease's source commits.
Conflicting immutable lease identities or endings are refused. Raw GitHub
titles, authors, comments and runner host names are not retained.

## What the report measures

The delivery cohort is enriched PRs merged into main within the analysis
interval. CI cost includes available attempts for those PRs, including earlier
execution. It is not complete lifetime cost without complete lifetime coverage.

| Measure | Definition and boundary |
| --- | --- |
| First-pass green integrations/day | PRs whose first observed automatic main-push attempt succeeded with its integrated aggregate / interval days. |
| First-pass green percentage | First-main green PRs / PRs with a known first-main outcome. Unknown outcomes are separate; numerator and denominator accompany every percentage. |
| Runner-minutes/observed-green integration | All observed cohort pre/post CI job time, including failed deliveries / cohort PRs with observed same-commit green main proof. Not billed minutes or complete agent cost. |
| Create → merge | PR lifecycle latency, combining work, waiting and rework. |
| Create → same-commit green main | End-to-end pipeline delivery latency for the cohort with observed green proof, including any same-source recovery. This is not complete incident follow-up or a defect-free guarantee. |
| Recorded ready → merge | Last ready transition → merge if no subsequent draft transition intervened. Incomplete timelines remain unknown. |
| Final-head green aggregate → merge | Last observed green aggregate at the merged PR head → merge. This does not independently validate checkout or live base. |
| Merge → same-commit green | Time to observed green main proof on that exact squash. Recovery via a later repair commit needs an explicit related record. |
| Pre-green/main-nongreen | A green aggregate at the final head followed by non-green first main proof. Discordance, not a diagnosed escaped defect. |
| Same-source recovery | Failed/cancelled first main attempt followed by green at the same SHA. Not, by itself, a diagnosed flaky test. |
| Runner-slot wait | Job creation → observed execution start, in seconds. Overall and workflow/category/event cohorts report known sample count, median, nearest-rank p90, max, unknown count and jobs waiting strictly over 300 seconds / known jobs (with percentage). |
| Dependency → job start | Metadata completion → selected job start, including dispatch/queue delay. Does not isolate capacity pressure. |
| CI concurrency | Time-weighted executed-job overlap, peak and means while active/across the interval. Adjacent end-exclusive intervals do not invent overlap. |
| PR verification concurrency | Distinct PRs with verification intervals, merging overlapping attempts of one PR. Includes queueing; not active agent count. |
| Reservation occupancy | Authorized lease intervals, including inferred expiry, from archived reservation history (the lease retired with #5259). Time without observed candidate jobs includes queue/admission/verification and missing observations; not proven waste. |
| Merge path | Per merged PR: `expedited` when an `expedited-fix` event or the red-main record's history names the PR; `recorded` when a GitHub App merged it (the merge workflow; the PR observation's `mergedByApp`, no author) or archived reservation history holds an `integrate.ts` lease for the merged head; `unrecorded` when neither (a merge that bypassed both); `unknown` when neither the merging app nor reservation history was observed. |

Means, medians, p90 and sample counts accompany durations. First-main failing
job categories and supplied failure classifications help distinguish pipeline
failures. Workflow failures include intentional feedback refusals and stale
candidates as well as actual defects. Mixed policy epochs, sizes, dependency
graphs and runners confound comparisons; the report includes changed-line
cohorts and proof-policy epochs but does not establish causality.

A ready confirmation runs its unit tier in up to eight partitions
([ruling](../decisions/ci-utility.md#eight-unit-partitions-for-ready-confirmation)).
A main push ran it in up to four until #5808 and in up to eight since
([ruling](../decisions/hosted-proof-topology.md)), which also split
`runtime_host` into one job per native proof and `layout` into four shards.
Per-job durations, job counts and runner-minutes of those jobs therefore
differ between the `pull_request_ready` and `push_main` cohorts before that
change, and between epochs on either side of each change. Compare the slowest
`unit` job of a run, or the reservation hold, not the per-job median.

## Proof-policy epochs

Each merged proof-system change opens a new proof-policy epoch
([ruling, answer 4](../decisions/ci-utility.md#proof-system-lane)). The report
reads the first-parent history of `--history <ref>` (default `origin/main`)
from the local checkout and classifies each squash against its first parent
with `scripts/proof-system.ts`, using the path set recorded at that parent.
History from before `scripts/proof-system-paths.json` existed uses the current
file. Every squash classified as a proof-system change starts an epoch,
identified by its SHA and commit time; the squash belongs to the epoch it
opens. A squash whose classification cannot be computed (a missing parent in a
shallow clone, a root commit, an unreadable diff) starts an epoch with an
`unknown` boundary, so a comparison never silently spans a policy change. The
hourly collector checks out full history for this reason.

| Field | Definition and boundary |
| --- | --- |
| `prs[].epoch` | The SHA of the nearest boundary at or before the delivery's squash in first-parent order. `unbounded` when no boundary lies within the lookback (2000 commits beyond the window's oldest commit); `null` when the squash is not in the history read, or no history was available. |
| `epochs.status` | `derived`, or `unavailable` with `error` when the ref cannot be read. Then every epoch is unknown and every delivery is listed in `unassigned`. `epochs` is `null` when no history source was supplied. |
| `epochs.boundaries[]` | `sha`, commit time `at`, and `kind`: `proof-system`, or `unknown` with the classification `error`. |
| `epochs.epochs[]` | Per epoch: its start boundary (`null` for `unbounded`), `end` (the next boundary's time, or the window end), `durationSeconds`, `merges` and `deliveries` in the cohort, and `firstMainGreen` among known first-main outcomes. |
| `epochs.current` | The epoch holding the newest squash before the window end: `days` since its boundary and `firstMainGreen`, the two numeric inputs of the #2934 Phase B gate, plus `incidentAttribution`. |
| `epochs.current.incidentAttribution` | Failed first-main attempts in the epoch and how many carry a `failure-classified` record. `unknown` when none do, `partial` when some do, `recorded` when all do. No record is unknown, not unattributed; incidents outside first-main runs are not observed. |

This report states these inputs; it does not decide whether the gate is met.
The [scheduled evidence reports](ci-timings.md#scheduled-evidence-reports)
evaluate the gate from them every day. An `unknown` boundary on the current epoch means its days are counted from a
squash that may not have changed policy, so they are not evidence of a stable
epoch.

## Record coordination and incidents

GitHub cannot establish active agent count, task work, reservation caller wait,
conflict effort or product incidents. Orchestrators/operators can record their
actual boundaries with opaque worker/task IDs:

```json
{"kind":"work-started","worker":"worker-1","task":"ithaca-42","pr":42}
```

```sh
bun scripts/ci-timings.ts record --event tmp/work-event.json --out tmp/ci-timings
```

The command supplies version, UUID, current timestamp and repository. Explicit
ID/time permit attributed historical observations. Optional `orchestrator` IDs
use the same opaque syntax as worker/task IDs. `preempted` records a preemption
without claiming a pass or failure; it requires worker/task IDs. Explicit
[publication](ci-timings.md#publish-local-coordination-events) appends these
local events to the durable measurement ref. IDs cannot be overwritten
with different content. Pairs are `work-started`/`work-finished` and
`wait-started`/`wait-finished`; waits require `reason` set to `reservation`,
`ci`, `review`, `conflict` or `other`. Each pair shares worker/task/reason.
Host admission records each wait for a heavy local slot as a pair with reason
`other` and task `admission-<slot>` ([host admission](testing.md#host-admission-for-heavy-local-commands)).
Unmatched records remain unknown; overlapping tasks on one worker do not create
two workers. Complete task intervals measure task lifetime, not CPU busy time
or token cost. No records means unknown worker concurrency. This endpoint does
not automatically instrument local agents: orchestrators must call it and
preserve every worker's archive, including unsuccessful/unmerged work.

`failure-classified` requires run, attempt, classification (`product`, `test`,
`infrastructure`, `stale-candidate`, `intentional-feedback`) and public repository
evidence. `incident`/`revert` require affected `pr` and evidence; `relatedPR` can
name a repair/revert. `expedited-fix` requires the fix `pr`, the failing main
`run` and evidence (the head fix probe run); `integrate.ts --fixes-main-run`
records it after an expedited squash
([#2940](../decisions/ci-utility.md#expedited-red-main-fixes)). These are supplied annotations, not independently verified
diagnoses. No incident surveillance means unknown overall incident rate.
Arbitrary fields such as prompts, names, hosts and prose are refused. Keep event
files with normalized snapshots under ignored `tmp/`, not in the public tree.

## Red-main incidents, flakes and proof stopped while red

`--red-main --since ...` reads the [red-main record](../decisions/ci-utility.md#red-main-record-and-coordinator)
from its public ref, `refs/heads/brain-red-main`, walking only the commits that
changed `red-main.json`, back to the last green state before the window. Before
2026-12-04 the record lived on `refs/heads/brain-integration-reservation`, so
the walk reads that ref's record history too, newest record first, and counts a
state found on both refs once (`collectRedMainHistory`, `scripts/ci-red-main.ts`). It writes
`red-main.json` with one observation per record, keyed by its opening run, and
one per suspected flake. During `collect`, it also reads the coordinator's
`BRAIN_RED_MAIN` lines from the `red-main` workflow runs created while main was
red, as `coordinator-<run>-attempt-<n>.json`. A window in which main stayed green
costs no API request. Each archived attempt is seeded forward and never fetched
twice.

`summary.json` carries a `redMain` section; `summary.md` renders it.

| Field | Definition and boundary |
| --- | --- |
| `incidents` | Each record's opening run, first bad SHA and its bisect refinements, failing tests and categories with their estimator reasons, incident issue, declared and expedited fixes, and when it was cleared. |
| `timeToGreenSeconds` | Record opened to record cleared, on GitHub server time. An open record has none; `openIncidents` counts them. |
| `flakes` | Per test: suspicions, triage probe outcomes, flake issues, and `escalations` where a second suspicion within the window, or a reproducing probe, made it real. |
| `cancellations` | PR runs the coordinator cancelled, with observed runner seconds consumed and an estimated saving. |
| `refusals` | PR attempts the hosted gate refused (the failed gate step in `changeset`), with the same accounting. |
| `savingReference` | The median observed runner time of successful PR CI attempts in the archive. Saving is that reference minus the time consumed. It is an estimate, not a measured counterfactual. |
| `mergesDuringRed` | Non-fix squashes the coordinator reported landing while red, with their PR from the exact squash identity. |
| `acquisition` | History scopes and their errors, scopes whose red hours lack coordinator logs, and coordinator attempts whose cancellations are unknown. |

Unknowns never read as zero. A cancelled or refused run without a complete
timing snapshot has unknown consumption and saving. With no reference attempt,
saving is unknown. Each is counted separately (`unknownConsumed`,
`unknownSaved`). A run that finished before its cancellation took effect saved
nothing. A coordinator attempt that failed before printing its line has
unknown cancellations. Probe-triggered cancellations print the same line from
the change that added this collector. Earlier probe attempts that succeeded
without it read as none. A squash without an exact PR identity is counted in
`unknownPR`. No `red-main.json` makes the whole section `null`: unknown, not a
quiet main. Overlapping archives join per record; contradicting opening times,
clearings or incident numbers are refused.

## Scenario estimates and formal proof

Use `report --scenario <JSON-file>`. The default assumptions are:

```json
{"failedPRFraction":0.3,"additionalPushes":2,"failedRunCostFraction":1}
```

Expected full-run equivalents are `2 + fraction × additionalPushes × cost`.
Two successful runs cover final-candidate and main proof; failures add assumed
failed attempts. A fraction below one models early termination.
`failedRunElapsedFraction` independently scales elapsed cost, defaulting to the
compute fraction. Serial test-time estimates do not predict alternate queues or
agent delivery latency. Outputs preserve assumptions, paired cohort and full-run
sample count; one reference cannot establish wall-time or reliability savings.

Formal guarantees stay separate from empirical green rates. Receipt presence,
head/base/parent consistency and actual squash parent/tree comparisons are
reported observations. Unknown is not equivalent. Differences need contextual
review, including stack/queue strategy and historical policy. The collector does
not independently audit every selected checkout, retained input, required review
or branch rule. Existing proof gates remain authoritative; statistics authorize
neither deleting a test nor weakening a gate.

To evaluate an optimization, retain matched source/runtime/runner inputs, actual
agent-concurrency settings, work/queue/lease events, complete proof, main results
and follow-up incident records. Compare green deliveries/day, tail latency,
runner cost and recovery work together. A faster merge with unfinished main
verification does not meet this objective.

## Runner-slot wait

New `run` snapshots use schema v2 and retain each job's API `created_at` as
`jobs[].createdAt`. Readers accept v1 and v2 and refuse unknown versions;
legacy v1 archives are preserved without inventing creation timestamps.
`summary.json` is v2 and exposes `runnerSlotWait.overall`, `byWorkflow`
(workflow path), `byCategory` and `byEvent`. `summary.md` renders those cohorts.
Each cohort carries `n`, `mean`, `median`, `p90`, `max`, `unknown` and
`overFiveMinutes: { numerator, denominator, percent }`. Durations are seconds;
Markdown displays minutes. The percentage denominator is known intervals only,
and an empty denominator has an unknown percentage.

PR event cohorts are `pull_request_draft` and `pull_request_ready` when retained
planner context establishes draft or feedback/confirmation cadence. Without
that evidence they are `pull_request_unknown`; current PR draft state is never
projected onto a historical run. Optional `--resources` enrichment reads this
context; the hourly collector does not fetch logs just to classify PRs.
Main pushes use `push_main` when the retained branch is `main`; dispatch uses
`workflow_dispatch`, and other events retain their API event name.

Missing, invalid or reversed timestamps and jobs without observed executed
steps count as unknown and stay outside percentiles and the five-minute share.
A real zero remains a known sample. For example, creation at 10:00:00 and start
at 10:03:30 yields 210 seconds. Queue cancellations with synthetic-looking
start timestamps cannot establish a start. This is creation-to-start latency,
including dependency/dispatch delay; it does not isolate runner capacity,
reservation admission or draft-feedback starvation. It remains separate from
the first-attempt run-level initial queue estimate and metadata-to-job delay.
