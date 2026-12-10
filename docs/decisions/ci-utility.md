# Hosted proof without a merge bottleneck

The maintainer selected this policy on 2026-10-09 under
[#1326](https://github.com/schlessera/brain-kit/issues/1326), after the public
repository moved to GitHub Actions. Standard hosted runner minutes are free;
queue delay, ready-to-merge elapsed time and cancellation/repeated work now
matter more than summed paid consumption. This supersedes #1305's requirement
for complete mandatory local proof and packaging-before-verification scheduling.
Every test, offline boundary, image/runtime pin and behavioral assertion remains.
The earlier #1321 exception was one PR's ruling; this is the general policy.

## Browser proof input ownership

The maintainer selected D/A/A under [#2125](https://github.com/schlessera/brain-kit/issues/2125)
on 2026-10-16: discover repository static imports and validate explicit declarations
for spawned processes, generated entrypoints, file reads, assets and CSS/build inputs.
Browser, layout, endurance and captures each use their applicable combined closure.
Captures use their own entrypoints and declarations. A selected category runs in full;
this changes category selection, never its internal case inventory or shard coverage.

Declarations live alongside the harness in `packages/ui-kit/tests/proof-inputs.json`
and `scripts/captures/proof-inputs.json`. Each binds an exact owner call expression
to nonempty repository targets. Targets must exist and participate transitively;
directories also own newly added descendants. Missing, duplicate, stale, unused,
escaping or unsupported inputs retain the previous broad selection. Exact source
matching detects a changed call site; it does not prove an arbitrary runtime target
is bounded. Do not declare an owner as its own target to conceal unknown inputs.

Identical indirect expressions can name exact lexical function scopes; stale,
ambiguous or shadowed bindings remain unresolved. A declaration can instead
name the one runner observation class, which admits only literal Linux boot
identity, self status and self PID-namespace queries through unshadowed
imported filesystem readers. Those values are runner observations, never Git
blobs or repository payloads.

No script resolves an edge by pinning source bytes. The audited bindings that
did were [retired with proof retention](#retaining-complete-browser-domains)
(#4107): an edge the walk cannot follow leaves the category unresolved, and it
keeps the broad rule.

Runtime-selected configuration/modules and backend imports can prevent a closed
category. That is a conservative result, not permission to discard an edge. The
shared Vitest config imports the dispatch command; its real application fixture
reaches every current server route. A synthetic unrelated-route negative therefore
does not demonstrate savings for any existing route. Fixed spawned fixture and
corpus paths are declared independently of these runtime-variable edges.

Global dependency/tooling changes retain complete selection. Main pushes retain
complete affected proof. Scheduled and manual runs remain exhaustive as an
independent detector of omitted inputs; they do not replace exact candidate proof.
The same immutable 100-PR replay must identify every newly omitted browser category
and its closure evidence. Zero reductions is a valid observed result, without a
speedup claim or an inferred narrower harness.

## Local feedback and authoritative proof

`bun run check:pr --base origin/main` runs local lint/leakage, metadata,
contribution changeset and affected fast invariants, including uncommitted work.
Import-graph feedback is opt-in with `--import-graph` under the maintainer's
2026-10-23 ruling in [#2707](https://github.com/schlessera/brain-kit/issues/2707).
On a #1665 layer, the serial feedback command ran 308 of 1170 files in 2873 s,
versus 84 s for affected fast invariants, accounting for approximately 95% of
local preflight time. Default preflight skips that command; `--plan` reports
the skip and enabling flag and lists the selected commands and arguments,
including contribution changeset validation. Opt-in feedback retains the exact
merge-base SHA, offline wrapper and `--pass-with-no-tests`; its import graph
misses spawned and file-read/string-named inputs. Restoring default execution
requires the separately qualified follow-up through `scripts/unit-workers.ts`.
Full/all modes and required hosted proof retain their existing suites.
It does not require Docker or Chrome and does not duplicate complete packaging,
strict types or full browser/runtime proof. Under the revised #2370 scope, Linux
preflight requires permitted user/network namespaces and times three real
sandbox setups before checks run; the fastest must take less than 1000 ms
(raised from 250 ms by maintainer ruling on 2026-10-21, so local preflight
runs on hosts with a moderate bind-mount backlog; slower setup still refuses).
A probe timeout retains its 5 s budget and refuses with an elapsed lower bound
and actionable host diagnostics, separately from an ordinary failed setup.
The timing probe belongs to the local CLI entry point. Hosted categories use
their own runtime prerequisites: container-backed browser/editorial proof does
not require bubblewrap on the host, while native proof retains its namespace
prerequisite. This leaves product and test deadlines unchanged. Agents still supply
focused failing-first and restored mutation receipts, debug failures and review
visual results. Under the 2026-10-25 #2939 ruling, local long suites are for
debugging a specific failure only
([hosted heavy feedback](#hosted-heavy-feedback-on-draft-heads)). A test failure is not excused by moving its execution.

Under the [2026-10-22 Option A ruling for #2401](https://github.com/schlessera/brain-kit/issues/2401#issuecomment-6329614279),
deliberate manual offline commands use `scripts/test-offline.sh`: verified fresh
user/network namespaces, loopback plus a route-free dummy, empty IPv4/IPv6 main
tables and verified zero capabilities before the command. This preserves the
real browser online signal and upload policy while denying external networking.
Optional mount isolation composes with caller-provisioned fixture storage;
the [testing guidance](../process/testing.md#deliberate-offline-commands-on-linux)
documents prerequisites and the `--keep-caps`/bubblewrap trap. Generic test,
hosted-worker and existing preflight-probe launch paths are unchanged.

CI supplies authoritative complete repeatable proof: fast categories on explicit ready-candidate requests, and heavy categories on the squash's own main run under the [hybrid ruling](#hybrid-post-merge-heavy-proof). Complete
unit/integration discovery normally includes affected workspaces and every reverse
manifest dependant, plus root tooling tests. Under the maintainer's
[2026-10-20 option B ruling](https://github.com/schlessera/brain-kit/issues/2404#issuecomment-6286701867),
package changes additionally select runnable unit consumers of the actual changed
import targets. Package exports use the Bun source condition; relative imports,
re-exports, shared helpers, cycles and statically named spawned fixtures contribute
transitively. A direct import of `src/types.ts` does not imply an import of an
unrelated `src/index.ts`. Manifest dependencies are the coverage floor, not an
exhaustive inventory of test inputs.
Importer and target package scopes are resolution inputs too: changing an export,
entrypoint or package import map can select a consumer without changing either
source file. The graph retains those manifest paths, including absent nested
scopes whose addition or deletion can change resolution.

Computed, unresolved, unreadable and unsupported import edges conservatively add
their reachable runnable unit owners even when those owners are outside that
floor. Failure to construct a trustworthy graph expands to complete unit discovery.
An explicit unit inventory contains the entire previous manifest floor,
these additional consumers, referencing root tests and selected fast tests exactly
once; it never replaces the affected-package floor with only import matches.
Static resolution does not execute source, configuration or arbitrary loader
expressions. Under the maintainer's 2026-12-01 ruling on
[#5179](https://github.com/schlessera/brain-kit/issues/5179) (Option 1A),
genuinely bounded dynamic unit loaders may use the same fail-closed declaration
model as browser inputs (`scripts/unit-proof-inputs.json`): exact owner call-site
matching with optional lexical scope, nonempty verified repository targets (with
directories owning newly added descendants), refusing missing, duplicate, stale,
unused, escaping, symbolic or self-targeted entries, never pinning source bytes,
and falling back to unresolved owner retention (or full-suite fallback for
manifest-level errors) on any mismatch. Same-directory `Bun.resolveSync` calls
against literal repository paths, static `node:module` `builtinModules` imports,
and direct `createRequire(import.meta.url)` calls with string-literal specifiers
resolve statically; arbitrary or aliased runtime loaders still retain their
runnable owners. The implementation keeps discovery, reverse ownership,
root-test reference closure and floor-preserving composition separate
(`discoverUnitImports`, `scripts/unit-test-consumers.ts`;
`unitImportOwners`, `scripts/unit-test-consumers.ts`;
`rootPackageTestConsumers`, `scripts/unit-test-consumers.ts`;
`addUnitImportConsumers`, `scripts/unit-test-consumers.ts`).

The whole-class audit independently resolves current cross-workspace test sources,
then traces their runnable owners, including extension-appending launch helpers
and file references. An undiscovered helper is not automatically native-only.
Browser/layout/native entrypoints retain their existing runners and selectors;
they never become Bun unit files or count as passing unit coverage. Unresolved
ownership fails the audit, and independent category gaps must be reported.
The independent test-only exception below, existing category selection,
discovery refusals and complete shard-union validation remain unchanged.

Global/unknown inputs expand to complete
default discovery. Newly added files are discovered, not admitted through a
fixed allowlist. Shipped changes retain all packed-consumer probes; selected
strict types remain complete. UI inputs retain every pinned visual/accessibility/
pointer project, layout/offline/endurance file and editorial verification.
Relevant runtime work retains real Chrome, Claude permission/enforcement,
native delegation/capability/Haiku probes, measurement isolation and shared
process cleanup. Native probes run against loopback fixtures without live keys.
The Linux runner setup retains the existing ephemeral namespace prerequisite;
the test/preload and offline namespace guards remain enabled.


Under the maintainer's 2026-11-30 ruling on
[#4670](https://github.com/schlessera/brain-kit/issues/4670) (Option B), root
changes under `scripts/**`, `tests/**`, `experiments/**` and `website/**` plan
`global: true` with reason `"root change"` on pull requests as they already do
on `main`; the former token-based reverse reference closure and category table
in `scripts/ci-plan.ts` are deleted. The independent test-only exception
(`independentTests`, `scripts/ci-plan.ts`) stays unchanged, so an
unreferenced, non-exporting root test leaf still selects only itself alongside
tooling and file-input invariants. In `#4670`'s audit at `87b96b10c`, the
deleted closure already planned global for 651 of 959 tracked root files (and
66 of 72 historical root-only pull requests) because bare basename matching
reached generic hubs and aborted on unrelated filenames; re-measured at
`9c0ece48f2` before removal, 738 of 996 tracked root files were already global,
20 remained narrow via `independentTests`, and 238 (`33` under `scripts/`,
`205` under `tests/`) widened to global. Under the ruling's reading of
[#2513](https://github.com/schlessera/brain-kit/issues/2513) decision 3
(2026-10-22), this keeps the coverage that ruling retained while dropping a
mechanism that did not deliver narrow selection; root-only pull requests keep
their existing fast-lane eligibility
([Fast lane outside the core packages](#fast-lane-outside-the-core-packages)).
Narrow unit inventories include the tooling fast invariants exactly once: when
complete unit proof is selected, verify does not repeat the fast subset. Under
the maintainer's 2026-12-01 ruling on
[#5179](https://github.com/schlessera/brain-kit/issues/5179) (Option 2A), package
changes scope root `tests/` through static imports, conservative reverse reference
closure over `tests/` (`rootPackageTestConsumers`,
`scripts/unit-test-consumers.ts`) and always-on fast/file-input invariants,
falling back to all root tests on non-git fixtures, deleted/missing changed paths,
escaping symlinks, unreadable listed files or global/unresolved changes.
Lockfiles, root manifests, changeset configuration, workflows and unknown roots
remain global. Exhaustive and event/candidate/aggregate requirements are unchanged.

Complete local commands remain available: `check:pr --full` runs the affected
full inventory and `check:pr --all` runs every category for releases or diagnosis.
Neither is mandatory for an ordinary contribution with complete passing hosted
proof. They are not substitutes for automatic event/checkout evidence.

Both run their complete unit tier through the existing unit workers
([#3238](https://github.com/schlessera/brain-kit/issues/3238)): the same files
a serial `bun run test` would receive (the selected consumers, otherwise its
default discovery), partitioned by `balanceTests` across
`localUnitWorkerCount` private-build workers, with every worker report and the
merged report validated by `validateUnitReports`. A failed worker, or one that
exits zero without its report, fails the stage. Strict types run beside that
tier; the workspace build, browser, capture and native stages stay serialized
because they write the type check's resolved outputs or share Docker, Chrome
or the native loop and storage fixtures.

> **2026-10-10 — Implementation context (complete default discovery above).**
> Under the maintainer's 2026-10-09 ruling on
> [#1386](https://github.com/schlessera/brain-kit/issues/1386), tests that
> exercise only measurement and eval harnesses moved to `experiments/`, which
> default discovery, `check:pr` (including `--full` and `--all`) and hosted unit
> proof do not select. Release preparation runs that whole tier with
> `bun run test:experiments` after `bun run version`, and `bun run release`
> refuses a candidate without its matching receipt
> ([experiment-tier.md](experiment-tier.md)). This narrows only where
> experiment-only tests run. Every product, security, contract, runtime,
> offline-boundary and release-tooling test, including measurement isolation,
> stays in the default discovery and the guarantees this record describes.

### Isolated local import-graph feedback

Local import-graph feedback uses eight workers on the measured 32-CPU,
47-GiB host. The default is
`max(1, min(floor(cores / 4), floor(RAM * 0.7 / 2 GiB)))`, with
`--import-graph-workers=N` as the override (`localUnitWorkerCount`,
`scripts/unit-workers.ts`). Changed-mode workers use one fresh prepared
build and private overlay views; `unit-workers --private-tree` retains the
ordinary private-build comparison. Under the maintainer's 2026-12-01 ruling on
[#5178](https://github.com/schlessera/brain-kit/issues/5178) (Q1, Q2, and Q3
tracked in [#5182](https://github.com/schlessera/brain-kit/issues/5182)), hosted
explicit-file partitions retain N=2 with a dynamic in-runner work queue ordered
heaviest-first (`buildWorkQueue`, `scripts/unit-queue-worker.ts`;
`startWorkQueueServer`, `scripts/unit-queue-worker.ts`) and adopt one
shared prepared overlayfs tree (`--prepared-tree`,
`categoryCommands`, `scripts/ci-proof.ts`) built once per runner with
`--jobs=2` (`prepareInvocation`, `scripts/unit-prepared-tree.ts`). Each worker view adopts that
shared build once in its split-batch or queue-worker parent and serves single-use
tickets with live generation and source verification (`prepareCopiedSplitBatchHost`,
`scripts/test-invocation.ts`; `prepareSplitBatchBuild`,
`scripts/test-invocation.ts`). Private two-workspace comparisons
(`--private-tree` and local `--full`/`--all`) remain serial (`jobs === 1`).
Outer shard partitioning across runners retains `balanceTests`.

Feedback remains **opt-in** with `--import-graph`: the prepared N=8 result was
25m 38s, above the 900-second gate for restoring default feedback. N=8 passed
both queued observations, one with private builds and one with a prepared tree.
These are different preparation modes, not two identical prepared replays.
The maintainer requested trends and general figures and stopped full repeats
for a one-file selection change; no additional full replay is claimed.

The sweep ran on Bun 1.4.2 after merging #2728's main repair
`9f930f6e335dca6f3be49ce35e378d11d7734c37`. The serial/private source was
`1610c84de5f1804c2c6411bb030e2ce2f8b4e2d6`, compared with merge-base
`f321d986cc6dcf522885a5e7cf3d4c8f0cf3f162`. Serial, N=4 and N=8 passed
exactly 464 files / 5,915 cases / four skips. The prepared source was
`a529ebd288c1b806f347fb4e51638385327fd6a6`; its package tree, lockfile,
manifest and dependencies were unchanged. Its changed invocation harness
selects one additional existing file, `haiku-model-runtime.test.ts`, and adds
one tooling case: prepared N=8 passed 465 files / 5,917 cases / four skips.
Its inventory contains every earlier serial file plus that one addition.

| Preparation | Workers | Wall until exit | Minimum available RAM | Host CPU | Start load (1/5/15m) | Other check:pr range | Result |
| --- | ---: | ---: | ---: | ---: | --- | ---: | --- |
| Serial | 1 | 58m 30s | 31.1 GiB | 9.8% | 4.61/3.88/3.93 | 0 at start | Pass |
| Private | 4 | 34m 29s | 32.6 GiB | 12.6% | 4.96/5.29/5.85 | 0–1 | Pass |
| Private | 8 | 26m 29s | 29.6 GiB | 21.5% | 4.87/5.12/5.94 | 0–3 | Pass |
| Private | 16 | 21m 51s | 21.4 GiB | 30.7% | 8.29/8.22/9.15 | 0–2 | Known #2701 failure; incomplete |
| Prepared | 8 | 25m 38s | 32.5 GiB | 13.7% | 4.01/5.45/6.84 | 0–2 | Pass |
| Prepared | 16 | 9m 01s | 34.3 GiB | 25.1% | 3.90/5.15/5.95 | 0–2 | #2737 plus exempt #2701; siblings cancelled |

The N=16 failed durations are time until failure and cleanup, not successful
completion times. No timeouts were observed. Private N=16 failed
`host-fallback-folder-policy.test.ts`, “launch (descendant yes, replaces
group/private, owner crash): a folder policy refuses the old host before a
governed worker pins the folder”, with `invalid worker mount record`.
Prepared N=16 hit that same exempt [#2701 class](https://github.com/schlessera/brain-kit/issues/2701#issuecomment-6373158682)
in `governed-worker.test.ts`, “the live launch qualifies mounted folders before
preserving their ordinary writes”. Its non-exempt failure was
`egress-proxy.test.ts`, “CONNECT opaque bytes require outward approval and retain
bidirectional accounting”: the completion record was absent after a fixed 1ms
wait ([#2737](https://github.com/schlessera/brain-kit/issues/2737)). That prevents
choosing N=16 from this sweep. No guard, assertion or deadline was weakened.

| Preparation / N | Common checkout / copy / build | Worker checkout / copy / maximum build or adoption | Longest test shard |
| --- | ---: | ---: | ---: |
| Serial | — | 0 / 0 / 50.3 s | 3459.4 s |
| Private / 4 | — | 2.7 / 12.2 / 86.0 s | 1962.0 s |
| Private / 8 | — | 5.0 / 25.9 / 126.0 s | 1423.1 s |
| Private / 16 | — | 12.1 / 36.2 / 217.8 s | 1022.0 s until cancellation |
| Prepared / 8 | 0.8 / 6.9 / 75.9 s | 9.4 / 0 / 0.1 s | 1439.7 s |
| Prepared / 16 | 0.8 / 9.0 / 63.2 s | 18.2 / 0 / 0.2 s | 439.3 s until cancellation |

Checkout and dependency-copy columns are queue phase durations; build/adoption
is the maximum per worker. The linked evidence records each worker separately.
Private N=16 setup accounted for 266s, 20% of its attempted wall time, triggering
the prepared-tree variant. Prepared setup was about 93s at N=8 and 91s at N=16.
At N=8 the observed wall gain was only 51s: test imbalance remains the long tail.
The same 16 Chrome runtime files took 1362 / 1503 / 1735 / 2007 seconds in summed
file time for serial / private N=4 / N=8 / N=16. Parallel sessions rose from
425s serially to 455 / 535 / 596s. Higher concurrency does slow individual suites.

The timing seed was unchanged. N=4 assigned 150 / 6 / 6 / 302 files; known seed
costs summed to 892 / 866 / 850 / 748s, while completed file times were
679 / 550 / 584 / 1963s. The final shard held 75 unweighted files. A separate
[qualified timing refresh](https://github.com/schlessera/brain-kit/issues/2736)
tracks the stale costs; local observations were not pasted into the reviewed
hosted table.

Memory is whole-host minimum `MemAvailable`; CPU is whole-host busy time,
including concurrent work. One-second independent process sampling excludes
benchmark descendants, including tooling fixtures. Serial independent sampling
covers its last 643 seconds, all with zero other check:pr processes. N=8 private
execution overlapped other check:pr processes for 398 samples. Brief prototype
checks also ran during private N=4/N=8. Runs were sequential and shared the host;
these are trends, not a randomized speedup estimate. Full uptime, per-worker
phases, inventories, hashes and historical receipts live in
[the sanitized evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/local-import-graph-2708.json).
The earlier 439-file comparison stopped on the separately repaired #2721;
it remains historical evidence, not a new queue flake.

The [option-2 ruling](https://github.com/schlessera/brain-kit/issues/2708#issuecomment-6366282293)
keeps Bun authoritative. A real twelve-file fixture proves `--changed` selects
five files before weighted `--shard` assigns 1 / 1 / 3 of them. Every worker
runs `bun run test --changed=<merge-base> --shard=i/N` with the committed seconds
converted to Bun timing milliseconds. Workers observe Bun's selected/assigned
counts and reconcile JUnit with completed timing paths. Missing or duplicate
files or shards fail (`changedSelection`, `scripts/changed-unit-worker.ts`;
`validateChangedUnitReports`, `scripts/unit-proof-report.ts`). Empty shards
need successful zero-file receipts. Committed history, staged/unstaged binary
patches and untracked inputs retain Bun's working-tree semantics; verified
cleanup reverses only captured inputs (`captureUnitInputs`,
`scripts/unit-worker-inputs.ts`).

The prepared owner holds one fresh build descriptor and lease until its private
overlay views finish. Each view has its own Git index, upper/work directories,
write lease, nonce and output generation. The lower tree is read-only and uses
`userxattr`, allowing nested builds to remove/recreate lower directories in the
private upper layer. The reference filesystem refused reflinks; overlayfs works
in unprivileged user/mount namespaces. Ordinary private copies retain
`cp --reflink=auto` fallback.

Workers drop capabilities. An offline Unix-socket client verifies the live
owner's peer PID, receipt digest and registered destination across namespaces;
each view publishes its own `workspace-build-copy` authority (or, for split
ordinary/browser-runtime batches and dynamic queue workers, adopts the prepared
source once in the worker parent and issues single-use tickets per batch/chunk
per [#4587](https://github.com/schlessera/brain-kit/issues/4587)). Ordinary nested
wrappers still build afresh, and later writers revoke copied authority
(`preparedSourceBuild`, `scripts/test-invocation.ts`;
`prepareCopiedInvocation`, `scripts/test-invocation.ts`;
`prepareCopiedSplitBatchHost`, `scripts/test-invocation.ts`). There is no
cross-run build reuse. Offline preload, per-test deadlines, maintenance ledger
and diagnostics collection remain intact. Diagnostics are copied while views
are mounted; failed cleanup retains dirty upper layers and the prepared source.
Private reports stay outside the public tree. Invocation identifiers prevent a
reused report destination from supplying stale cleanup receipts.

#### Reviewed timing refresh

The #2736 refresh uses
[exhaustive hosted run 39998539459, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/39998539459/attempts/1),
source `48364d94f8014357ab72ffa28ce0f7e7c6a78baf`, tree
`5009f1252d894615a094b8ad0bcd6eacf05235f9`. The existing explicit command
verified all four successful unit jobs, their completed-file/JUnit inventories,
checkout logs, immutable source discovery and downloaded archive digests.
`scripts/unit-shard-measurement.json` records each job and artifact identity.
The table grows from 955 to 1,180 positive weights, adding 225 files without
removing any earlier path. The four hosted partition estimates on that source
are 1088.413 / 1088.512 / 1088.512 / 1088.413 seconds; these are estimates for
new assignments, not remeasured job durations.

New observations above 30 seconds include `worker-var-sockets` (90.999s),
`egress-first-party-paths` (122.874s), `test-invocation` (50.967s) and
`unit-test-consumers` (44.858s). The reviewed weights for
`http-supported-mounts` and `governance-policy` rise from 25.142 / 2.889 seconds
to 36.549 / 4.753 seconds. Large runtime reductions also belong to their
completed-file observations; the refreshed hosted source already uses one
build per invocation. Local wall times describe different hardware, source and
load, and never replace those hosted values.

Of the original 82 unweighted wide-selection files, 81 now have hosted weights.
`tests/changed-unit-workers.test.ts` was added after the qualified hosted source
and retains Bun's ordinary unseeded behavior; the earlier serial observation
was 9.242 seconds. Complete coverage means the qualified source's entire
1,180-file discovery, rather than a promise to seed later additions.

The [refresh procedure](../process/ci-timings.md#refresh-reviewed-unit-weights)
retains all attribution controls. For example, the newer successful main run
40026244740 attempt 2 was refused because repeated unit uploads left duplicate
artifact names; run 40024930605 was refused as nonexhaustive. Neither supplies a
weight in this table.

The single refreshed N=8 prepared-tree replay used source
`a529ebd288c1b806f347fb4e51638385327fd6a6` and base
`f321d986cc6dcf522885a5e7cf3d4c8f0cf3f162`, changing only the table and its
receipt. Bun selected 469 files: all 464 original serial files, the previously
recorded extra `haiku-model-runtime` file, and four tooling files affected by
the seed-table edit. An independent name-filtered serial collection confirmed
that exact 469-file selection; all 6,017 cases were filtered, so it is an
inventory inspection with exit 1, not passing behavioral proof.

| Worker | Before files | Before known seed / completed seconds | After assigned files | After known seed / reported seconds | After outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 | 146 | 457.258 / 504.853 | 97 | 342.236 / 372.476 | Pass, four existing skips |
| 2 | 4 | 434.991 / 257.137 | 53 | 392.595 / 436.656 | Pass |
| 3 | 3 | 616.299 / 526.599 | 3 | 420.396 / 500.974 | Cancelled; browser-close errors |
| 4 | 5 | 415.309 / 90.955 | 7 | Unavailable | Cancelled; no JUnit |
| 5 | 2 | 497.009 / 587.738 | 65 | 281.932 / 499.886 | Failed rollback-writer readiness |
| 6 | 4 | 344.048 / 181.539 | 51 | Unavailable | Cancelled; no JUnit |
| 7 | 112 | 372.275 / 1272.314 | 83 | Unavailable | Cancelled; no JUnit |
| 8 | 189 | 283.692 / 1440.440 | 110 | Unavailable | Cancelled; no JUnit |

The earlier 25m 38s observation passed. The refreshed arm stopped after
**599.166 seconds (9m 59s)** at failure and cleanup; it has no successful
completion duration. Common checkout/copy/build took 1.384 / 2.734 / 78.307
seconds, worker checkout 9.768 seconds and maximum build adoption 0.105 seconds.
Only 218 unique files have JUnit-backed reports, including 150 in successful
workers, so the final report union does **not** equal the 469-file serial
selection. Cancelled workers' 1,180-entry seed files are not completed timing
observations and are excluded from the table above.

The rollback writer missed its 5-second readiness signal; a focused unchanged
invocation reproduced the same failure. It is tracked as
[#2747](https://github.com/schlessera/brain-kit/issues/2747), outside this
weight refresh. Worker 5's exit cancelled five siblings, including the browser
errors. No guard or deadline was changed and no additional wide replay ran.
An initial private-build setup was explicitly cancelled before cases ran,
after detecting that the frozen source requires `--prepared-tree`; it supplies
no performance result.

The host began at load 31.01 / 26.83 / 14.96 and ended at
13.18 / 17.27 / 15.50. Whole-host minimum available RAM was 30.341 GiB,
CPU busy time 23.800% (7.616 average busy cores), and child CPU 1281.445 seconds.
One-second samples observed 0–1 other check:pr processes, 8–20 test wrappers,
0–2 builds and 0–3 native hosted proofs; nested wrappers and this task's separate
inventory build are included, so these are process counts, not independent run
counts. Source-bound per-worker observations, inventories, load and limitations
are in [the sanitized refresh evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/unit-weight-refresh-2736.json).

**Default feedback stays opt-in.** The failed 599-second duration cannot qualify
a setting at or below 900 seconds. The incomplete after-balance, different
load and four added tooling selections support no successful speedup claim.

#### Rollback-writer readiness and the subsequent wide recheck

The #2747 fixture diagnosis reproduced the original five-second readiness
failure under CPU pressure. A traced child spent 5.775 seconds in its
uncommitted 300-row update, including 299 `fsync` calls taking 5.544 seconds.
SQLite's [cache-spill sequence](https://www.sqlite.org/atomiccommit.html)
flushes the journal before spilling dirty pages. Bun startup was a smaller
part of the separately measured child phases.

The fixture now commits its 300 padded seed rows before the bounded readiness
window, then updates sixteen rows in the child with the existing five-page
cache. Readiness still follows the update. The test asserts SIGKILL, a hot
journal header and changed database bytes before its original copy, committed
row recovery, integrity and writeability checks. The five-second readiness
limit, per-test deadline, product preparer, isolation and offline guards are
unchanged (`killRollbackWriter`,
`packages/host-runtime/tests/maintenance-index-input.test.ts`). Removing the
journal before recovery fails the original row-sum assertion, and thirty
sequential repetitions pass under both twenty and forty busy loops on four
CPUs.

The one subsequent eight-worker `check:pr --import-graph` ran at fixture commit
`ada2e1767626ef6f4e8fa7ef50784998988eaa5c` against reference base
`f321d986cc6dcf522885a5e7cf3d4c8f0cf3f162`. Current source selects 626 files,
containing all 464 historical reference files plus 162 additions. All eight
JUnit/timing inventories reconcile exactly once, with 7,970 passing cases,
four skips and two failures. The rollback-journal case passes in 517.28 ms.
Both failures are exact-note assertions in `worker-sandbox-note.test.ts`:
ambient provider-variable names appear in pi's note while the fixture expects
an empty provider list. An empty-environment control passes all three focused
cases; fictional provider values reproduce both failures. The independent
fixture repair is [#2769](https://github.com/schlessera/brain-kit/issues/2769).

Complete preflight wall time is 1289.718 seconds (21m 29.7s); queue wall time
is 1203.034 seconds. This is a failed attempt, not a successful qualification.
**Feedback remains opt-in.** Minimum available RAM is 30.437 GiB and whole-host
CPU is 18.535%; concurrent proof and focused pressure diagnostics overlap the
run, so these are shared-host observations rather than a controlled speedup.
The [source-bound receipt](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/rollback-writer-readiness-2747.json)
records phase timings, per-worker reports, reference coverage, load and limits.
The earlier failed #2736 receipt remains unchanged; local observations never
replace the reviewed hosted timing weights.

#### Runtime test costs and the incomplete eight-worker replay

The [#2793 profile](https://github.com/schlessera/brain-kit/issues/2793)
examines fifteen files, including the ten largest completed-file costs in the
preceding wide run. Real scenario bodies dominate the browser files; their
browser, bundle and initial host setup was already shared. A native trace of
ten continuity drops attributes 70.382 seconds to offline-status waits that
cross the client's 1000/2000/4000 ms reconnect backoffs.

The continuity fixture now advances only those registered callbacks, checking
the original delays before and at each boundary and awaiting each actual
failed Chrome handshake. It retains all scenarios, original assertions, the
shared 20-second drop cap and all 45.5 seconds of requested native observation
horizons. Independent readback checks complete timer/socket descriptor
restoration. A synchronous cap-fixture transaction retains every real
admission/retirement and reduces a sixty-action seed phase from 1130.355 ms
to 40.293 ms. Differing-load whole-file hygiene timings do not establish a
causal speedup. The continuity file takes 338.539 seconds in the initial
serial profile and 160.372 seconds in the restored focused run; in the wide
attempt it completes all fifteen cases in 229.935 seconds.

The single eight-worker queue attempt at implementation commit
`9a827915f35c1a74a18bebc34d4e0a885b785ece`, against historical base
`f321d986cc6dcf522885a5e7cf3d4c8f0cf3f162`, exits after **857.654 seconds**.
This is time to failure and cancellation, not a completed wide runtime or a
successful sub-900-second qualification. Bun selects 626 files. Five workers
produce reconciled JUnit/timing reports for 324 files; 302 selected files have
no completed report. Of the 464 historical reference files, 216 appear in
completed reports and 248 remain unreported. The runner cancels workers six,
seven and eight after worker four exits nonzero. Cleanup passes and source
inputs remain unchanged.

Worker four's unchanged parallel-session file fails its original assertion:
one of six settled views is `cant_check` after reconnect
([#2806](https://github.com/schlessera/brain-kit/issues/2806)). Before
cancellation, output also records the unchanged storage-history allocation
case exceeding its 30-second deadline
([#2805](https://github.com/schlessera/brain-kit/issues/2805)) and four
internal-poke socket-guard timeouts already tracked in
[#2803](https://github.com/schlessera/brain-kit/issues/2803). Those five
failures have no flushed JUnit; they are recorded separately from the one
reported failure. No unrelated assertion or deadline is changed to complete
this run.

The preceding changed-package suites pass 6,193 cases across 472 files.
Their source epoch predates the final clock-cap/readback/cleanup refinements;
restored focused/control runs and the completed continuity wide report cover
those refinements. Mutations fail every sped-up scenario on its business
assertions, plus independent backoff-boundary, restoration and cleanup
controls. Minimum available RAM is 23.319 GiB and whole-host CPU is 26.971%.
Provider credential variable names are omitted only from the replay command's
environment to isolate the separate #2769 assumption; offline guards remain
unchanged. The [source-bound evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/runtime-test-costs-2793.json)
records source epochs, per-file measurements, mutations, partial coverage,
phase timings and shared-host limits. **Feedback remains opt-in.** Local
measurements do not update hosted weights.

## Scheduling and selection

Under the maintainer's 2026-10-14 ruling in #1849/#1854, drafts run cheap
rejection/metadata gates only. The 2026-10-25 #2939 ruling amends this: a draft may
request [hosted heavy feedback](#hosted-heavy-feedback-on-draft-heads) that
never counts as `proof`. Opening or reopening a ready PR, or marking a
PR ready (`ready_for_review`), explicitly requests complete affected candidate
confirmation. A ready PR's `synchronize` event runs affected strict types and
curated fast invariants; packaging, complete unit/native/browser/layout/capture
proof and endurance wait for confirmation. Its `proof` check deliberately fails
with the action needed: convert to draft, finish pushes, then mark ready again.
Fast feedback being green is useful, but never sufficient merge evidence.
The request belongs to one event, not a label that can approve later commits.
A draft run's aggregate is named `draft gates`, never `proof`, so its cheap
success cannot stand as a ready PR's proof. GitHub can queue a draft push's run
after the `ready_for_review` run and cancel it, leaving no `proof` at all. The
draft aggregate also reads the live PR and fails when that read finds it ready,
closed or at another head, which turns the cancelled request into a visible
failure; a transition after the read is still covered by the distinct name
([#2363](https://github.com/schlessera/brain-kit/issues/2363)).
Main pushes still execute complete affected proof. Scheduled and manual runs
execute exhaustive discovery with a distinct aggregate check name, so they
cannot impersonate a PR's candidate confirmation. Title/label edits run the separate contract gate, not long
proof. Main commits keep independent SHA concurrency groups; obsolete heads of
one PR share a cancellable group. Different PRs never cancel one another.

After cheap gates, packaging, strict verification, unit shards, runtime probes,
browser shards, layout shards, a separate endurance job and captures start independently.
There are four measured-cost unit partitions
([eight on ready confirmation and draft heavy feedback](#eight-unit-partitions-for-ready-confirmation)),
three browser and three layout partitions (raised from two layout partitions by the 2026-12-01 ruling on [#5177](https://github.com/schlessera/brain-kit/issues/5177))
(`PROOF_SHARDS`, `scripts/proof-shards.ts`, which the workflow guard matches against the matrices),
with full coverage assertions and original per-browser file concurrency bounds.
The first two-unit-partition hosted run reached its 20-minute budgets while
still making progress. Completed-file observations in
[`scripts/unit-shard-observation.json`](https://github.com/schlessera/brain-kit/blob/d96d8541a49360425070ee316f5fdf00c4d21102/scripts/unit-shard-observation.json) (archived at `d96d8541a493`) update underestimated weights; unfinished
files are not passing proof. Four partitions retain the deadlines and reduce
that measured critical path. After #1298 added the pinned native evaluation
controls, run38045497058/attempt1 again exhausted the outer20-minute cap in
three progressing unit partitions; the fourth finished in908.46seconds.
Completed-file observations refresh the same cost table, while unfinished
SDK groups retain explicit lower bounds without being passing proof. #1485
raises only the bounded outer unit-job capacity to30minutes, preserving
four partitions, every discovered test, all per-test/native deadlines and
browser/product budgets. Queue, cancellation and elapsed evidence remain in
the observation record.

> **2026-10-22 — Budget separation.** The 30-minute unit allowance is now an
> explicit proof-step limit. [Separate setup capacity](#separate-environment-setup-and-proof-budgets)
> raises the combined job cap to 45 minutes without changing proof deadlines.

Browser sharding uses the committed per-project/
file table under #1082, rather than grouping every pointer variant of a costly
file in one hash/count bucket. Unknown specs retain positive defaults, every
spec is assigned once, and unsharded discovery is unchanged. Refresh explicitly
with `bun scripts/refresh-browser-costs.ts <run-id> <attempt> [browser|layout]`
(the default remains browser). Each domain retains its own run/attempt/job,
checkout/tree/parent and pinned-image provenance. Refresh requires fresh
successful jobs from every shard of a successful CI run, matching actual checkouts, complete
reported project/file coverage and source/image attribution; cancelled or
partial proof supplies no measurements. Refreshing one domain
preserves the other's costs and provenance. Reviewed CI reports are measurement
inputs, never runtime dependencies. Layout refresh admits ordinary
`ui-react-layout` measurements; `ui-react-endurance` remains a separate mandatory
fresh job and never becomes an ordinary browser/layout weight. Requalify timing
inputs after scenario ownership changes: the former combined recording-file
measurement includes endurance and is not its current ordinary-layout cost.
Layout keeps two shards; per-project serial execution and all test deadlines remain unchanged.
Browser proof runs in three shards and its jobs have a 20-minute bound. It was raised from 15 minutes after browser
(2) reached 887 s on main and 917 s on a ready PR ([#2414](https://github.com/schlessera/brain-kit/issues/2414)). A weight refresh still
qualifies by measured whole-job elapsed time, not by the bound.

### Separate environment setup and proof budgets

The maintainer's [#2658 ruling](https://github.com/schlessera/brain-kit/issues/2658#issuecomment-6342812579)
separates network prerequisites from proof capacity. In successful main run
[39784542134](https://github.com/schlessera/brain-kit/actions/runs/39784542134),
`runtime_host` setup took 68 seconds and proof took 676 seconds (11 min 16 s).
Run [39785773042](https://github.com/schlessera/brain-kit/actions/runs/39785773042)
reported setup durations of 8 min 52 s and 6 min 32 s; the latter included
6 min 3 s fetching 33.6 MB from the Ubuntu mirror during the native image
build. Both attempts exhausted the shared 15-minute job cap while proof was
still progressing. The supplied raw and step-labelled slow-log exports both
describe the 6 min 32 s attempt; they are not independent measurements.

Every workflow call to `ci-runtime-setup.sh` now has a 12-minute step limit.
This leaves 3 min 8 s above the longest reported setup, bounding mirror stalls
without spending the proof allowance. The proof steps retained the
former job ceilings: 15 minutes for `runtime` and `runtime_host`, and 30 minutes
for each `unit` partition under #1485. `runtime_host` proof now has 45 minutes
([a step limit is a watchdog](#a-job-step-limit-is-a-watchdog-too), #4242).
Job limits are the sum of setup and
proof plus three minutes for checkout, dependency install, planning, tracing,
summaries and artifact upload: 30 minutes for `runtime`, 60 minutes for
`runtime_host` and 45 minutes for unit. In the supplied successful and slow logs, checkout/install/planning
plus trace startup took less than 30 seconds, so this reserve has margin;
it is finite, not a guarantee against arbitrarily stalled unrelated steps.

The shared-script audit includes unit's network package installation. Browser,
layout, captures and endurance do not call this setup script; their pinned
container setup remains inside their existing proof jobs and keeps its bounds.
The [step timeout](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepstimeout-minutes)
terminates setup independently; default failure handling skips proof when a
prerequisite fails. An `always()` summary prints separate setup and proof
outcomes and limits, identifying setup as an infrastructure prerequisite. Setup
timeout/failure with skipped proof therefore differs from successful setup
followed by proof failure/cancellation. Workflow lint guards the setup limit,
unchanged proof limits and combined job capacity. All native assertions,
per-command deadlines, selection gates, runtime/action pins, offline images
and diagnostic uploads retain their existing behavior.

#### Verify partitions and command completion

The [#3197 maintainer ruling](https://github.com/schlessera/brain-kit/issues/3197#issuecomment-6558352070)
sets frozen installation to one minute and affected planning to a separate one
minute. These are partitioned setup limits: neither borrows unused time from
the other. Strict types and any selected fast tests retain their existing
selection and run in the existing coordinator with a four-minute step limit.
The outer verify cap is **exactly seven minutes = 1 + 1 + 4 + 1**. The last
minute allows checkout, Bun setup, summaries and cleanup within that cap;
it is not another shared deadline or a per-action watchdog. Existing pinned
checkout/setup-bun actions remain separate. There are no automatic retries.

In [cancelled verify job 124168678451](https://github.com/schlessera/brain-kit/actions/runs/41086253829/job/124168678451),
installation took 13 seconds and planning four seconds. Their approved limits
leave 47 and 56 seconds respectively above those observations. The unfinished
compiler interval was at least 131 seconds, so four minutes exceeds the
observed lower bound by 109 seconds; this does **not** establish that it would
have completed within that limit. The separately successful same-checkout
[recovery job 124180446438](https://github.com/schlessera/brain-kit/actions/runs/41089670550/job/124180446438)
took 61 seconds for verification and 81 seconds overall, leaving 179 seconds
of proof margin against that control. The later bounded ten-success sample
in #3197 had verification maxima of 84 seconds and whole-job maxima of 119
seconds (156 and 301 seconds below the new respective limits). Whole-job
less verification ranged from 14 to 39 seconds in that sample; it includes
installation/planning and is not a measurement of overhead alone. One minute
of overhead is a finite allowance, not guaranteed cleanup capacity.

The retained 162-second installation in #3098 exceeds verify's approved
one-minute installation partition and may fail visibly as setup. That pack
observation neither changes this ruling nor diagnoses its underlying delay.
The original verify cancellation remains nonpassing; the recovery checked out
synthetic merge `2771c2f5119e5b8aaf3234ae24452f6dfde86e70`, the same source
as the cancelled job. Neither recovery nor these limits explains the original
slowdown, whose cause the maintainer accepted as unknown for this repair.

> **2026-11-03 — heap budget raised to 6144 MiB (maintainer ruling, #3103).**
> The full-tree compiler outgrew 4096 MiB: main's verify typechecks reported
> about 4.21 GB of compiler memory under that cap
> (CI runs 41686585255, 41673315689, 41671155878), and the external compute
> epic's exact-main candidate aborted on heap exhaustion with no diagnostic
> (CI run 41690873045). Locally, `tsc --noEmit --extendedDiagnostics` reported
> 4,890,699 KiB on main `971155274` and 4,926,845 KiB with the epic merged.
> The runner reported about 14.8 GB available, so 6144 MiB restores headroom
> without approaching capacity. Only the number changes; the command, the
> diagnostics and the receipts below are unchanged.

The compiler retains `tsc --noEmit` and the 6144 MiB `NODE_OPTIONS` setting;
only verify appends `--extendedDiagnostics`, forwarded through Bun's existing
package script. Compiler totals and memory describe that invocation, not
process RSS or runner capacity. Bun's advertised Node compatibility version
is not the compiler's Node runtime. Runtime identity, when measured, must use
the compiler's actual PATH/environment and executable, not that compatibility
value or the action's embedded Node.

Verify's typecheck-only runtime observation launches actual Node through the
same Bun-run executable lookup and environment as the compiler's Node
shebang. It records the safe executable basename, runtime and installed
TypeScript versions, effective V8 heap limit and OS-visible total/free memory.
The capacity scope explicitly warns that a cgroup limit may be lower; these
values are not compiler RSS or a hosted capacity guarantee. No raw environment
or executable path is printed. This observation has a five-second bound inside
the proof allowance. Unavailable/failed observations print an unavailable
receipt and still run the unchanged compiler command with its original
`NODE_OPTIONS`, exit and signal handling. Other shared-coordinator consumers
and selected checks do not acquire another verification command.

The shared coordinator emits timestamped command start and settled-child
receipts with elapsed milliseconds, exit code and signal, without environment
contents. Interrupted commands receive an interrupted event; a hard-killed
coordinator can leave only a start. Only a successful entire verification
writes its final completion marker. Original command failure messages and
owned process-group cleanup remain unchanged for every coordinator consumer.
The always summary keeps raw installation, planning and proof outcomes
separate and explicitly names missing/unreadable completion evidence. Recorded
interruption, nonzero exit and signal termination receive their own labels;
a start-only receipt leaves completion unknown. A generic GitHub failure
outcome never establishes a definite timeout cause. A
successful proof step without affirmative completion evidence fails summary
validation. A forced whole-job cancellation can prevent the summary itself;
absence is unknown/nonpassing, never a promise of completion. These controls
preserve aggregate refusal and all offline rules.

Hosted unit partitions use a queue capped at two serial Bun test processes
(`scripts/unit-workers.ts`), or one when only one file is selected. Native
Bun `--parallel=2` failed all four hosted partitions in
[run 38905715338](https://github.com/schlessera/brain-kit/actions/runs/38905715338):
DOM cleanup, an import initialization cycle and shared build output require
separate ownership. The queue gives each process a detached source checkout,
private frozen dependency copies, a private build and its existing workspace
lease. Its mode-0700 container sits beside the original checkout, outside
host `/tmp` so native workers can still load their runtime. A private mount
binds only that process's maintenance ledger; children still share its original
limits. Setup capabilities are dropped and the caller's umask is restored.
Discovery, per-test deadlines, offline preload, browser concurrency and the
outer job budget remain unchanged. Combined JUnit and timings must cover the
selected files exactly; worker artifacts retain partial failure diagnostics.

[Run 38913463131](https://github.com/schlessera/brain-kit/actions/runs/38913463131)
at actual source `b8a75225` supplies the serial baseline: 961 files, 13,512 cases,
28 skips and no TODOs; the longest proof took 1,402.32 seconds, used 2,227.51
VM CPU seconds and peaked at 5.48 GB on a 16.77 GB runner (11.29 GB headroom).
All four queued arms failed because their checkout location hid native source
under `/tmp` and their setup umask changed test file modes. Those timings do
not establish a speedup. Restoring caller permissions and native source
visibility has real failing/restored runtime controls.

The corrected N=2 queue completed all four arms of
[run 38917533458, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/38917533458)
at actual source `9e7a178f28025648109c6e2fb23d2bf325f813ed`, tree
`a3db5f93d51b4159bfa7e5bf4046ab3872b85331`. Their reconciled JUnit/timing
inventories contain exactly 961 distinct files and 13,512 cases: 13,484 pass,
28 skip, zero TODO and zero failures, matching the earlier serial totals.
The four complete measured proof steps took 852 / 962 / 989 / 987 seconds;
VM resource receipts record 2.31 / 2.87 / 2.43 / 2.75 average busy cores and
5.17 / 3.57 / 6.04 / 4.22 GB sampled peaks. The highest peak leaves 10.73 GB
of the 16.77 GB runner available. A test-only external-fetch mutation failed
inside queue worker 2 with the offline guard assertion; the guard job restored
the production source. The experiment run as a whole failed its separate
workflow-policy lint because its measurement-only workflow pins another
checkout; that is not a passing production CI run.

The observed longest step is 989 seconds versus the earlier 1,402 seconds,
about 29% shorter. The sources differ only in the owned worker harness and
fixture corrections, and runner variation is uncontrolled: this is a measured
comparison, not literal same-SHA count proof or a qualified throughput claim.
N=2 remains the bounded candidate. That earlier comparison retains its original
source limitation.

The four serial arms in
[run 38933790923, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/38933790923)
now supply the literal same-source comparison at `9e7a178f` and the same tree.
All four actual checkout logs agree with their checkout/resource artifacts.
Independent reconciliation of both arms' selected files, top-level JUnit
file suites, individual cases, report summaries and timings proves identical
961-file inventories and counts: 13,512 cases, 13,484 pass, 28 skip, zero
TODO/failures. Each partition retains 231 / 242 / 243 / 245 files. The four
serial complete measured steps took 1,014 / 1,169 / 1,177 / 1,200 seconds,
versus 852 / 962 / 989 / 987 seconds for N=2: the longest selected step is
about 18% shorter at this source. VM-receipt elapsed time is separately
1,007.80 / 1,161.67 / 1,175.03 / 1,193.28 seconds for serial and
845.24 / 955.70 / 980.70 / 984.59 for N=2; step time also includes cold
Chrome/startup around those measured phases.

Serial receipts record 1.18 / 1.61 / 1.49 / 1.58 average busy cores and
4.83 / 3.31 / 6.23 / 3.30 GB sampled VM peaks; the tightest headroom is
10.53 GB. The same-source N=2 peaks and cores above remain within the
same 4-vCPU, 16.77-GB envelope. These are sequential experiments on separate
runner instances, with uncontrolled queue/cold-start/host variation, not a
randomized estimate or production-main qualification. Serial jobs waited
2,950–3,005 seconds from dispatch to start; their 4,209-second event-to-final
completion includes those queues, while simultaneous queues are not added
as elapsed critical path. No arm was cancelled or retried for this comparison.

Both measurement workflows are evidence vehicles, not production confirmation;
the N=2 experiment's independent lint failure is unchanged. Two consecutive
qualifying exhaustive/main passes remain obligations in
[#2121](https://github.com/schlessera/brain-kit/issues/2121), independently of
this now-completed same-source count comparison. Dependency copies and private
builds count in proof time and sampled VM resources; setup/install and queues
remain separate step measurements. No deadline, shard count or N changed here.

### One fresh build per test invocation

The [2026-10-20 option-B ruling for #2279](https://github.com/schlessera/brain-kit/issues/2279#issuecomment-6293488248)
permits one fresh package build under the invocation's continuously held write
lease. `scripts/test.ts` prepares the selected runtime consumers' forward
package closure before starting Bun tests. Each private unit worker requests a
full build inside that same build/test lifetime, after namespace entry. There
are still at most two workers, with serial compilers inside each. A worker can
now start tests while its sibling is still preparing; account for this scheduling
placement separately from duplicate compilation avoided.

The seventeen runtime hooks use a checked helper. Admission requires the live
ancestor coordinator's PID/start identity, invocation nonce, canonical checkout
and root inode, active exclusive lease owner/descriptor/inode, and the actual
builder's completed successful package/child receipt for the required closure.
The coordinator waits for exit and both output EOFs before publishing a bounded
record through its held descriptor. Closing the descriptor or losing the owner
revokes it; leftover files and the builder's best-effort observation fingerprints
have no authority. Failed or signaled preparation stops the invocation before
tests; missing diagnostics after successful preparation leave hooks rebuilding.

Build and test commands each run beneath a private process-group anchor that
stays alive until command exit and both output EOFs have been joined. Cancellation
signals only that anchored group, with one-second forced cleanup for survivors
and children forked during signal handling. Losing the wrapper's IPC lifetime
channel also stops the group. A command leader exiting first cannot orphan its
inherited-output holders, and a nested wrapper does not signal the outer lease
or unrelated siblings. The anchor closes its own output descriptors after launch
so it cannot manufacture EOF or hold output open itself. Cancellation after a
successful builder exit still prevents attestation. This is cooperating
process-group ownership, not containment of processes deliberately escaping
their process group; it adds no product extension interface.

Every ordinary nested wrapper creates a fresh invocation. Only the explicitly
checked isolated external-speech child borrows its live parent's build, outside
both its setup and outer-test deadlines. Direct/unattested hooks rebuild;
standalone coordinated runtime invocations freshly prepare. Shared read batches,
unsupported alternate working directories and watch/hot runs remain unattested.
Ordinary explicit `scripts/build.ts` calls still compile every selected package,
including freshness/configuration/compiler/output-damage fixture controls.

A receipt describes its own build, not whatever `dist` holds later. Every
writer of the shared package output (`scripts/build.ts`, including nested
wrappers, hook fallbacks and the CI build operation, and `scripts/clean.ts`)
first replaces the workspace's random output generation token, before any
mutation. The receipt records its build's token, and admission requires it to
be current. A later successful, failed or cancelled writer beneath the same
lease therefore revokes the outer invocation's authority, and its remaining
hooks rebuild. The token only revokes; matching it never makes output fresh.
`--help` and `-h` reach Bun without preparation.
Client/browser bundling stays fresh and consumers keep their default exports.

Source edits during a run take effect at the next invocation, as explicitly
accepted by the ruling. The lease coordinates cooperating first-party writers;
it does not make source immutable or protect against hostile same-UID processes.
No persistent stamp, boolean skip, generic producer interface, assertion or
deadline change follows. This is distinct from deferred #2319 activation below.
Measure complete preparation, hook admission, test execution and cleanup costs;
small hook durations alone are not a whole-invocation speedup.

### Opt-in compilation within one hosted workspace

The [same-source compilation comparison](https://github.com/schlessera/brain-kit/issues/2321#issuecomment-6233589351)
uses [run 39029776835](https://github.com/schlessera/brain-kit/actions/runs/39029776835),
measurement SHA `742c0c951823233b91116e1836b0a0a1d7354328` descended from
`f33358e6589f72e18099ff2954ebb9ef92cd6ae5`. It compares the original serial
build before the subset implementation and the separately pending stamp work,
with identical compiler/install identities, nineteen-package path/mode/byte
inventories and an offline namespace on each four-vCPU Ubuntu runner.

| Compilation arm | One private workspace (seconds) | Two private workspaces together (seconds) |
| --- | ---: | ---: |
| Serial before / after | 114.005 / 111.228 | 112.898 / 115.539 |
| Two compilers per workspace | 81.078 | 111.200 |
| Four compilers per workspace | 78.132 | Not run |
| Incremental cold / unchanged warm | 113.714 / 36.213 | 115.668 / 39.017 |

Two compilers reduce the one-workspace build by about 28%; four provide only
about three seconds more. The two-workspace gain falls within serial bracket
drift while increasing total user CPU from 338.49 to 404.47 seconds. Therefore
only the hosted pack build, hosted browser/layout/endurance workspace-build
commands, and single-workspace prepared unit builds
([#5178](https://github.com/schlessera/brain-kit/issues/5178) Q2,
`completedBuild`, `scripts/test-invocation.ts`;
`prepareInvocation`, `scripts/unit-prepared-tree.ts`) select `--jobs=2`. Default, local, release,
capture, native, subset, and private two-workspace unit builds remain serial
(`jobs === 1`). Hard and optional internal dependency
levels constrain the selected package set; peer/dev closure selection does not
introduce a scheduling cycle. Started peers finish before a named package
failure returns its original compiler exit code. CSS, copies and executable bins
remain part of each package's successful build.

Incremental output is declined: after deleting `common/dist/env-core.js`, all
three actual private workers return zero without restoring that required file.
The unchanged warm gain cannot satisfy the existing output contract. This is
one repetition per arm with serial bracketing, not a whole-CI speedup estimate
or a claim about the newer subset/stamp implementation. Cold means empty output
and incremental state, not cold OS caches. Aggregate memory measurements were
unavailable; process maximum RSS does not establish aggregate headroom. The
measurement workflow remains an evidence vehicle and is not merged.

Unit weights have the same explicit reviewed path:
`bun scripts/refresh-unit-costs.ts <run-id> <attempt>`. It requires every planned
partition of an exhaustive run as a successful unit job (four, or eight on a
ready confirmation) and binds actual checkout logs, immutable
source discovery, complete JUnit/timing partitions and downloaded archive
digests. `scripts/unit-shard-measurement.json` records that provenance; the
refresh names any observed unweighted file exceeding 30 seconds. Timings
are reviewed inputs, never fetched during contribution CI.

Runtime proof uses two independently selected jobs. `runtime` retains the three
loopback-only Claude probes and the shared-process Chrome/child-cleanup command;
`runtime_host` retains native managed hosted admission, including its four healthy
backend/UID cells, index-release negative control, owned loop cleanup, unchanged
runner quota and failure diagnostics. Both selections derive from the same runtime
requirement and both must pass the aggregate. Local `check:pr --full` and `--all`
retain the complete five-command inventory.

A single checkout cannot safely overlap those two long phases: both test wrappers
acquire its exclusive workspace-output lease, including the lease bind-mounted
into the native container. The Chrome fixtures rebuild output while retaining
that lease. The existing real-host/container lock controls prove contention;
read-only access rejects a nested build. Separate jobs preserve those ownership
rules without private-copy setup or an override. The exact two Chrome test files
still execute in one process with `--shard=1/1`. Native cell order, deadlines,
capabilities, offline namespaces and the pinned runtime remain unchanged.

The successful historical main run 38903809808 at
`626a03af4a9db064751230a84732755b8afa961e` records 702.725 seconds for the
serial runtime category: 13.522/9.719/4.571 seconds for the probes, 424.345 seconds
for hosted admission and 250.566 seconds for shared-process cleanup. Its four-CPU
VM sampled 2.540 GB used of 16.766 GB and 884.56 active CPU-seconds. These are
attributed historical observations, not a controlled current-source speedup.
The split's [runtime-only experiment 38920698136, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/38920698136)
ran source `e7fea8b1ecb4a9f89f8651eca37e0bca797c20ad`, tree
`4c3f9f786a6838b02f43ae8753253c927956b2f8`. Actual checkout logs and
immutable checkout/resource artifacts agree. All five phases succeeded:
15.75 / 12.01 / 5.38 seconds for the probes, 265.72 seconds for shared-process
Chrome/cleanup and 427.17 seconds for separate hosted admission. Ordinary
runtime totaled 298.86 seconds (299-second proof step, 352-second whole job);
hosted admission took a 427-second step and 480-second whole job. The longest
whole job, including setup, satisfies the longest phase plus 90-second ceiling
(480 <= 517.17 seconds). This measurement workflow is an experiment, not a
production confirmation event.

[Automatic main run 38920963140, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/38920963140)
independently executed merged source `80e028d84b7686d6cf864d8166029b1142de8756`,
tree `5f75530d5f191f6615f78736a7c67577b0cdbf84`, in both successful runtime
jobs. Its five phases succeeded in 11.90 / 8.85 / 3.93 / 194.25 / 424.80 seconds.
Ordinary runtime totaled 218.93 seconds; hosted admission's 425-second proof
step and 478-second whole job satisfy the same ceiling (478 <= 514.80 seconds).
The ordinary/hosted VM receipts record sampled peaks of 2.53 / 1.93 GB and
445.21 / 328.54 active CPU-seconds on separate 4-vCPU, 16.77-GB runners.
These source-bound main jobs establish phase coverage and the wall-time bound;
they do not establish a whole-workflow pass or a controlled speedup. The
experiment retains its own source and event identity. The separate
confirmation-event requirement remains tracked in
[#2128](https://github.com/schlessera/brain-kit/issues/2128).

A complete unit selection already includes cheap invariants, so CI does not run
that subset twice. No independent test/type job waits for packaging. The final
`proof` gate recomputes selection from the actual event and inputs, then examines every selected job: success is required; missing output,
failure, cancellation and unexpected skips cannot pass. Only explicit planner
exclusions permit skips. Exhaustive scheduled/manual runs detect selection drift
and remain supplementary to affected pre-merge proof.

Retain actual tested head/base/checkout identities, commands, attempts and
artifacts. Inspect new main commits before refreshing. Confirmation metadata
first applies the existing candidate identity guard after planning and before
product discovery or dispatch (#2118). An already incompatible requested
head/base, checkout or live identity stops the metadata job and prevents its
dependent proof jobs from starting. Draft and synchronize feedback do not run
this admission check. The final candidate gate repeats validation because
heads, readiness and the live base can change after admission; an early pass
does not reserve the base or authorize a merge. Both checks compare the actual merge checkout and immutable GitHub
commit/tree/parents to the requested head/base and live PR readiness/head plus
an independently queried base ref. A changed base requires a new confirmation
request, even when a reviewer considers that base change unrelated. This is a
conservative identity rule: no rebase is required solely to request a new
combined checkout. It supersedes the earlier permission to merge after only a manual
unrelated-base assessment. Every selected category runs fresh on the new
combined checkout: there is no passing-result cache, and
[browser proof retention is retired](#retaining-complete-browser-domains).
An earlier run still names its own tree, not a later combined checkout. Required branch rules
and actual merge-result parent/tree validation remain binding.

### Retaining complete browser domains

**Retired (maintainer, 2026-11-16,
[#4107](https://github.com/schlessera/brain-kit/issues/4107)).** Every selected
`browser` and `layout` job runs fresh. This supersedes #1333 (retention), #2126
(its hosted demonstration) and the #2408 re-audit rulings of 2026-10-18 and
2026-11-04, and follows #4105, which retired the native diagram pin for the
same reason. The last re-audit under that procedure was
[#4057](https://github.com/schlessera/brain-kit/pull/4057), for
[#3233](https://github.com/schlessera/brain-kit/issues/3233); its record left
this document with the procedure and remains on that pull request.

**What it was.** Under #1333, a ready PR could skip every shard of a complete
browser or layout domain when an earlier successful run of the same
contribution had run it on equivalent inputs. Equivalence was a fingerprint
over the domain's complete input closure. To call a closure complete, each
runtime edge the static walk could not follow was resolved by an *audited
binding*: a script that named the exact call site and pinned the SHA-256 of
every source file involved. The aggregate revalidated a ledger of retained
categories before accepting their skip.

**Why it is retired.**

- **No event reaches it.** Retention applied only to a ready PR that selected
  `browser` or `layout`. Under the [hybrid ruling](#hybrid-post-merge-heavy-proof),
  ready confirmation no longer selects either, and ready feedback never did.
  Main and exhaustive runs were always fresh.
- **It rarely worked before that.** #2126 recorded no retained category in 57
  PR runs. Its one controlled hit saved runner seconds and was slower end to
  end (1,253 s against 1,220 s).
- **Its pins failed product PRs.** A pin is a hash of first-party source, and
  its self-test read the live file. A product change to a pinned file, such as
  `packages/ui-react/src/ws-client/inbound.ts`, turned `unit` red until the
  changing PR recomputed the hash. Twenty PRs edited that one file.

**What was removed.**

- The retained-proof lookup, its ledger, the aggregate's revalidation and the
  fresh-execution receipt each shard printed for it. The metadata job has no
  retention step and sets no `run_browser`, `run_layout` or `reuse` output.
  `checks: read`, which only that lookup used, is gone from the token.
- The inclusion fingerprint and its immutable-tree snapshot.
- Every audited binding, with its frozen positive fixtures and self-tests:
  command activation, document and replay producers, runtime readers, dispatch
  registries, literal payloads, locked installed assets, generated CSS and the
  dictation theme, screenshot baselines, and the Worker capability audit
  manifest.

**What stays.**

- **Selection** ([browser proof input ownership](#browser-proof-input-ownership)).
  The static walk and the declared inputs still build each category's closure.
  An edge a binding used to resolve is now unresolved, so the category keeps
  the planner's broad rule for it. Removing a binding can only widen
  selection. The qualification replay found no narrowing: over the archived
  100-PR set (#1741–#2071) and over the 100 most recent merges at the time
  (#3837–#4101), the rule after the removal selected every category the rule
  before it selected, in all four browser categories. The ten build and CI
  scripts that left the closures each make a plan global on their own, which
  selects everything.
- **The aggregate.** A selected job that is missing, skipped, cancelled or
  failed cannot pass, and nothing excuses a skip. `integrate.ts merge` refuses
  a selected-proof receipt that names a retained category. The receipt keeps an
  always-empty `retained` list so that a checkout predating the retirement and
  the timing collector still parse it.
- **The zero-Worker boundary.** The selected browser projects install it before
  product imports (`installWorkerBoundary`, `scripts/browser-worker-boundary.ts`).
  It records and refuses every Worker construction, checks after test hooks and
  again in the outer `aroundAll` after returned and file-fixture cleanup, then
  restores the original descriptor. Catching the construction error in the
  product cannot make the proof pass. Layout, endurance and the real PDF-worker
  runtime categories run unrestricted.
- **Every runtime assertion in the browser suites**, including the
  zero-request replay guards and the native producer's checks below.

**The guard against a return.** `tests/first-party-source-pins.test.ts` refuses
a script or test that holds the SHA-256 of a first-party source file. It also
changes the bytes of two formerly pinned product files in a copy of the tree,
and requires planning and the root tests the planner selects for them to pass.
If retention is wanted again, its qualification is designed afresh, without
source pins that a product change can break.

The native diagram SVG/PNG/PDF fixture runs behind a container boundary.
When a run's selected shard, filter, or repeat plan includes
`packages/ui-react/tests/browser/diagrams-export.layout.tsx` (failing closed to
every requested `diagrams-*` project when spec selection cannot be proved,
#5181), the host launches one shared Chromium native producer per session in a
network-disabled, read-only-root Docker container, using the existing pinned
Playwright image's actual immutable manifest reference, and writes a version 2
shared-producer `producer.json` receipt under `<session>/shared/` attesting the
Chromium producer and the exact covered `engines` (`chromium`, `webkit`, or
both). Shards proven to own zero `diagrams-export.layout.tsx` specs skip
producer preparation, while `diagramArtifact` fails closed if the session env
var, shared receipt, engine attestation, or artifact hashes are absent. The
only host mounts are the private six-workspace source view (read-only), a
private external-package installation (read-only), the captured installed Bun
bytes (read-only), and an initially empty owned output directory. Its
HOME/temp and shared-memory filesystems are fresh container state; neither the
original checkout nor host temporary directories or browser font cache are
mounted.
Execution bootstrap provisions the exact manifest digest and verifies its
RepoDigest before either producer or browser consumption. Acquisition stays
outside the offline producer; execution requires that exact manifest reference with no pull.
The kernel mount boundary applies to imported initialization and shared library
helpers as well as the fixed entry; their inactivity is not assumed.

The fixture retains the three fixed CLI vectors, literal diagrams-only config,
fresh canonical brain/config roots, exact workspace resolution and immutable
core-command refusal. The source view owns every tracked path, mode and byte in
six workspace families plus exact preparation/entry files. External packages are
copied without hidden package-manager state or unrelated workspace aliases. Their
complete directory membership, package/manifest identities, modes, file bytes and
internal file-link targets are reverified after copying; escaping aliases and
mixed installation origins refuse. Code identity alone does not establish this
closed read boundary: actual absent-host-data assertions and counterfactual host
mounts qualify the mount restriction.

Only a successful, drained native process publishes its artifact identities into
a fresh per-launch handoff directory. The browser validates the preparation
session, checkout and all three artifact hashes. It writes those exact
validated bytes into its private consumer view, then
retains the original SVG/reference zero-request replay and
raster/font/PDF assertions. Different launches never share a prepared output root.
The browser-side pinned font cache remains a separately owned browser input.

**The frozen qualification is retired (maintainer, 2026-11-16,
[#4105](https://github.com/schlessera/brain-kit/issues/4105)).** #2293 pinned the
producer's source (`e8502b6f…`, the frozen #2293 snapshot), its installation
(a hash over every package, file, byte and mode in `node_modules`) and three
source files. That let a ready PR retain browser proof from an earlier green
run. The pin no longer protected anything live:

- Under the [hybrid ruling](#hybrid-post-merge-heavy-proof), ready confirmation
  no longer runs browser proof, and the squash's main run is always fresh.
- All three pinned source files had drifted, so the binding could not qualify
  on the current tree in any case.
- Any dependency change moved the installation hash and turned `unit` red. That
  needed a manual requalification run on a Docker host and a second merge
  cycle. Two requalifications ran (#3320, #3968), and the frozen producer's
  SVG and PNG came out byte-identical both times; #4102 was the third
  dependency change, blocked until this retirement.

The binding (`scripts/native-diagram-inputs.ts`) and its self-test are
removed, and the browser input closure no longer binds the producer's reads.
The browser domain therefore always runs fresh. This supersedes the
requalification rulings of 2026-11-02 (#2509/#3320) and 2026-11-11 (#3968).
The container boundary above, the producer's own run-time checks and the
browser's validation of the handoff session, checkout and artifact hashes are
unchanged. The comparisons against an expected source, installation or
runtime identity took that identity from the retired binding, so no caller
could supply one. They are removed, together with the environment variable
that carried the identity to the browser runner
([#4119](https://github.com/schlessera/brain-kit/issues/4119)).
Local proof is not a hosted baseline or permission to use a failed
workflow.


Discovery has a fixed 30-second wall-clock maximum for the native child to exit
and both output pipes to drain (`browserInventory`, `scripts/proof-inputs.ts`),
in local preflight and hosted metadata. The maintainer selected
option A under [#2380](https://github.com/schlessera/brain-kit/issues/2380) on
2026-10-22: #2326's cold discovery sample took 14,811 ms in the pinned offline
image with two CPUs, so 30 seconds allows approximately twice that observed
duration. Hosted metadata steps had completed in 6–11 seconds. This bounded
margin does not guarantee completion under arbitrary CPU starvation; a stuck
child can take up to 15 seconds longer to fail than under the previous maximum.
A failure receipt records the discovery child's CPU time and involuntary
context switches beside its wall time, with the runner's parallelism and load
average, so a timeout names its phase: CPU near the deadline is slow discovery,
CPU far below it is a runner that withheld CPU or I/O
([#4149](https://github.com/schlessera/brain-kit/issues/4149)). The #4149
timeout came before these fields and was a starved runner: its checkout and
install also ran about five times slower than usual, and the same candidate
tree discovered in about 5 seconds in the pinned image with two CPUs.
Process controls inject a short deadline and assert the default separately;
the integration test allows additional time for ownership scanning and cleanup.
Discovery failure still rejects unsuccessful inventories: selection then keeps
the broad rule for every browser category, and the scenario inventory fails closed.
Runner image context comes from the image's
[recorded environment](https://github.com/actions/runner-images/blob/main/images/ubuntu/scripts/build/configure-environment.sh).

### Execution domains and assertion ownership

The [proof-domain inventory](../process/proof-domains.md) describes default
ownership and the recording split. `bun run test:inventory` uses actual Vitest
file discovery and Bun default discovery, emits declaration/assertion source
locations, refuses missing/duplicate browser ownership and misplaced endurance
files, and reports unmeasured browser weights. Source locations are navigation,
not an expansion of dynamic cases or a substitute for executing assertions.
New ordinary tests conservatively join complete final discovery. There is no
duration threshold that silently removes expensive cases. Keep paid opt-in
provider tests and experiment-only discovery distinct.

`bun run test:endurance` selects `ui-react-endurance` and every `.endurance.tsx`
file, with the same pinned image, offline Docker network, real media APIs,
deadlines and cleanup. Mixed files retain their short functional/security cases
in ordinary proof. The separate job has one project and the original sequential
file bound; it runs on its own VM alongside ordinary proof, never adds browser
contention within a layout shard, and contributes no ordinary shard weights.
Full local preflight remains sequential for safe resource ownership; standalone
endurance can run concurrently in a separate checkout. Hosted confirmation,
main affected proof and exhaustive scheduled/manual runs require endurance
whenever UI/global inputs select it. Missing/cancelled/skipped selected endurance
is a failed gate, not deferred optional coverage.

## Measuring the critical path

Record queue wait, setup/install/build and suite times, job elapsed times, ready-to-merge duration, cancelled attempt
time and repeated work after base advancement. Historical Depot samples (198
terminal workflows, 43% cancellation consumption, median successful 21-minute
elapsed/93-minute summed time) explain the former policy; they are not hosted
GitHub benchmarks. Measure the new pinned runner before changing shard counts,
browser file concurrency or test deadlines. Free runner minutes do not remove
account concurrency limits. Preserve diagnostic reports and failure images,
with bounded artifact retention. Each proof job emits per-command elapsed times
and VM-wide active CPU seconds and sampled used memory (including container
work) to `proof-resources.json`. These one-second samples are not an exact
process peak; job-step timestamps supply setup and queue costs. Keep source,
runner identity and resource scope beside comparisons, and never infer causal
speedups from unrelated historical SHAs. Fix flaky behavior; never rerun a real failure
or shorten its assertion merely to obtain green.

The repository is user-owned, so native GitHub merge queues are unavailable.
Do not invent a queue or require ownership migration as part of this change.
Matching-head merges still require a live base/head read immediately before
merge and actual squash parent/tree verification afterward. A passing check
cannot lock the base against another merge. If it changed since confirmation,
request confirmation again; if it races the merge, do not attribute old proof
to the new tree. The workflow is a fail-closed evidence gate, not a repository
permission: without branch protection a writer can technically bypass it.
Agents must not do so, and this policy does not change protection settings.
The read-only [Get a pull request API](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request)
accepts the existing `contents: read` permission; no privileged token/event is added.

## Exact-candidate integration reservation

The maintainer rulings on #2111 select cooperative coordination for expensive
confirmation and main merges. One reservation covers exactly one repository,
PR, head SHA and base SHA, with an authenticated numeric GitHub actor ID. It
lasts five minutes, renews every minute and expires absolutely sixty minutes
after acquisition, including runner queue, proof and merge time. Renewal never
resets that cap. A changed head/base, terminal failure/cancellation, abandonment
or delivery releases ownership; a stopped process loses it after its last
five-minute term. A transient renewal failure does not
([#3302](https://github.com/schlessera/brain-kit/issues/3302)). Transient means a push or ls-remote
transport error, an HTTP 5xx, or an unavailable clock or candidate read. Each
failed attempt is logged and retried on the next minute's tick. `confirm` gives
up only when the candidate changed, when the reservation no longer holds its
lease, or when no renewal has succeeded for four minutes, one renewal interval
before the lease could expire. The deadline is measured locally from before the
last successful renewal's clock read, so it never outlasts the lease. A failed
read while polling for candidate proof is retried the same way, for at most
four minutes. A failed standalone `renew <id>` exits nonzero and leaves the
lease in place for the next renewal or for expiry. Only an explicit `release`,
or `confirm`/`merge` finishing or cleaning up, releases a lease. An expired or superseded identity cannot renew itself or
release a successor.

Only the holding process can renew, release or merge under a live lease
([#3303](https://github.com/schlessera/brain-kit/issues/3303)). The lease id is
public in the ref and every agent may share one GitHub actor, so neither
identifies the holder. Acquisition generates a random holder token and
publishes only its SHA-256 digest as the lease's `holder`; `renew`, `release`
and `merge --lease` must present the token. Without it, another process waits
for expiry or a maintainer uses `revoke`. A lease without `holder` was
acquired by code from before the token, which ignores the field and carries
it forward on renewal; it keeps the id-and-actor rule for its remaining term,
at most the sixty-minute cap. Old code can still renew or release any lease
by id and actor, so the protection is complete once every caller's checkout
includes it.

The shared command is `bun scripts/merge/integrate.ts`. Its authoritative state is
`reservation.json` in `refs/heads/brain-integration-reservation` on origin.
Each update is a commit parented by the inspected remote state and pushed with
an exact `--force-with-lease` comparison, including absent-ref acquisition.
Competing snapshots cannot both acquire. Git history retains acquisition,
renewal, release and explicit revocation records. Expiry uses a fresh GitHub
HTTP Date response, requested without caches, with no local-clock fallback.
Malformed state, unavailable time or transport errors fail closed. Public state
is leakage-screened before publication. The active record shows owner,
candidate, expiry and absolute cap; busy callers get that record and at most
three attempts with bounded backoff. There is no persistent or FIFO queue.

Use `confirm <pr> --issues owner/repo#N,...` before requesting costly ordinary
candidate proof. The command acquires, requests draft-to-ready confirmation,
renews while waiting, and calls its shared merge path after success. Before
it acquires, it reads the newest contract run for the exact head
([#3573](https://github.com/schlessera/brain-kit/issues/3573)). The merge path
accepts contract proof only from that run, and the ready transition does not
start one. So a missing, cancelled or failed newest run refuses confirmation
before any candidate CI is requested, naming the remedy: a fresh contract run,
started by a body edit or a label change. An older passing run never stands in
for a newer one, because the gate reads the current title and labels. A
pending run is waited for, without a reservation, for at most ten minutes. Nonowners
may code and run fast feedback but must hold competing confirmation and merges.
`confirm` keeps the holder token in memory only. For a separately managed
proof window, `acquire <pr>` prints the explicit lease ID and, once, its holder
token; its owner must run `renew <id> --token <token>` every minute and later
`merge <pr> --lease <id> --token <token> --issues owner/repo#N,...`.
`release <id> --token <token>` abandons it. `inspect` is read-only. A maintainer may `revoke '<reason>'`, recording
actor, server time, reason and former candidate; a replacement needs its own
reservation and passing confirmation. Revocation is never a proof waiver.

The merge path independently reads canonical head-specific CI and contract
runs, complete attempt/job inventories, structured validated selections,
intentional skips, matrix partitions and actual checkout logs. Missing or
failed selected jobs, mismatched receipts/checkouts, stale live identities,
missing issue milestones or wrong lease ownership reject before merging.
Immediately before the matching-head squash it rechecks the live exact
candidate and reservation. It then verifies the actual squash parent/tree,
main ancestry and PR/issue milestones and releases ownership. Exit 2 after a
successful squash explicitly leaves automatic main proof to the existing
actual-job/checkout reconciliation procedure; even a green run summary is not
claimed as completion. Failures exit 1, with best-effort owned cleanup.

This is mandatory cooperative procedure, not an atomic GitHub branch lock.
Direct API/UI merges under existing permissions can bypass it or race the
final read; actual squash checks still own reconciliation. The
[#2940 investigation](https://github.com/schlessera/brain-kit/issues/2940#issuecomment-6574325914)
found 157 merges from 2026-10-22 to 2026-10-26 that bypassed it, and every
merge since 2026-10-26T23:44Z under an exact-head lease. So that a bypass is
visible rather than inferred, `scripts/ci-timings.ts` reports each merged PR's
merge path (`recorded`, `expedited`, `unrecorded` or `unknown`) from the
reservation history and the expedited-fix events. No protection,
permission, provider or native merge-queue change is introduced. Native stack
candidates remain unsupported by this command pending separately qualified
prefix integration; do not flatten them into an ordinary receipt or bypass
reservation policy. A reservation never qualifies several layers at once.

Offline controls use real concurrent remote Git pushes, actual executable
merge sentinels, and isolated authoritative-clock fixtures for expiry,
automatic renewal, cancellation, revocation and the hard cap. They establish
local behavior only. Hosted integration qualification and measured savings
remain outstanding on #2111: historical invalidations and cancellation costs
are preserved there, not relabeled as a controlled speedup. A runner queue
longer than the hard cap cannot be solved by renewal or an implicit extension.

## Integration lanes, red-main fixes and hosted draft feedback

The maintainer ruled on these on 2026-10-25, prompted by the
[#2934 measurements](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6401108585).
About a quarter of main squashes since 2026-10-14 changed the proof system.
Observed reservation occupancy for ordinary candidates was 4–6%. Agents running
long suites concurrently on one host hit timeouts and skipped checks. The
exact-base confirmation rule and the single exact-candidate reservation above
remain binding. Nothing here changes what counts as `proof`.

### Proof-system lane

The [#2938 ruling](https://github.com/schlessera/brain-kit/issues/2938#issuecomment-6403426650),
as [amended for the Phase B gate](https://github.com/schlessera/brain-kit/issues/2938#issuecomment-6403467288)
and [for the window and bundling](https://github.com/schlessera/brain-kit/issues/2938#issuecomment-6580707195):

1. **Serialized lane.** Proof-system and global-tooling changes land one at a
   time, under the existing reservation. Product changes do not wait on them.
   Related proof-system changes may land together as one squash, which counts
   as one change for the lane, the window and the epoch. Each issue it delivers
   still carries its own failing-first and mutation receipts.
2. **Stability window.** After a proof-system change merges, the next one may
   merge once that change's own main run is green. If a main run fails, the
   lane reopens at the next green main run.
3. **Off-main qualification is required.** A test optimization (shard layout,
   timeout budgets, selection rules, worker counts) is qualified by replay or
   dispatch runs before merging, with the evidence on the PR. Red-main fixes
   are exempt and use the expedited path below.
4. **Automatic proof-policy epochs.** Each merged proof-system change opens a
   new epoch, derived from the path set at merge, and `scripts/ci-timings.ts`
   reports it.
5. **Path set.** `.github/workflows/**`, `scripts/test.ts`, `scripts/unit-*`,
   `scripts/ci-*`, `scripts/check-pr.ts`, every `bunfig.toml`,
   `**/proof-inputs.json`, and any diff that changes a test timeout or deadline
   constant, flagged by a deterministic check. The list lives in one file that
   the lane, the epochs and the qualification check all read.
6. **Red-main fix lane.** A PR declared as the fix for a failing main run takes
   precedence over ordinary candidates. Several declared fixes may exist for one
   incident; the first whose fix is confirmed wins.
7. **Expedited fix proof.** The failing tests are shown red on the bad base and
   green on the fix head, plus affected fast invariants. The next main run,
   which includes the red set, is the complete backstop. A new failure there
   opens a new incident.
8. **What a red main pauses.** Hosted proof whose merge ref contains the bad
   commit is refused or cancelled, except declared fixes.
9. **Orchestrator preemption.** Only within the orchestrator's own subtree, and
   only to admit a red-main fix. It may cancel its own workers' local heavy runs
   and draft hosted runs and release their leases. Across subtrees, contention
   is settled only by ledger priority and the maintainer's existing `revoke`.
10. **Repository-level red-main record.** The red-main state lives in the
    shared reservation state, not in one orchestrator's memory.
11. **Phase B gate of #2934.** Seven consecutive days within one proof-policy
    epoch, first-main green at or above 80%, and every red incident attributed.

Answers 3 and 5 are amended by
[the 2026-11-17 watchdog ruling](#test-watchdogs-are-a-worst-case-catch-all):
raising a test timeout or deadline is neither a proof-system change nor a
test optimization that needs off-main qualification. Lowering, removing or
adding one still is.

Answers 6, 8 and 10 restate the
[2026-10-25 red-main and coordination decisions](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6402400614).
That decision also covers strict flake handling, cooperative merge blocking with
detection, coordinator cancellation permission and incidents worked as issues.
Its full record, including the coordinator's permissions, belongs to the
red-main controller ([#2942](https://github.com/schlessera/brain-kit/issues/2942)).
The incident workflow is [#2944](https://github.com/schlessera/brain-kit/issues/2944).
The expedited merge mode is [#2940](https://github.com/schlessera/brain-kit/issues/2940),
and preemption is [#2943](https://github.com/schlessera/brain-kit/issues/2943).
Each implementation task is tracked separately:

- path set and timeout-change check: [#3268](https://github.com/schlessera/brain-kit/issues/3268).
  The globs live only in `scripts/proof-system-paths.json`;
  `bun scripts/proof-system.ts classify --base <sha> --head <sha> [--json]`
  and its exported `classify` report the decision with its reasons. The
  timeout check flags a lowered, added or removed timeout or deadline value
  where a hunk rewrites existing test lines, and a `setDefaultTimeout` added to
  or removed from an existing test file. A value raised in place is not
  flagged ([#4191](#the-proof-system-check-follows-the-direction)). A new test
  or test file that sets its own timeout changes no existing budget and is not
  flagged;
- lane and stability window: [#3269](https://github.com/schlessera/brain-kit/issues/3269);
- automatic epochs: [#3270](https://github.com/schlessera/brain-kit/issues/3270).
  `scripts/ci-epochs.ts` classifies each first-parent squash of main against
  its parent with the path set recorded there, and `scripts/ci-timings.ts`
  reports every delivery's epoch, per-epoch first-main green and the current
  epoch's days and green rate. A squash that cannot be classified opens an
  epoch with an `unknown` boundary
  ([fields](../process/ci-throughput.md#proof-policy-epochs));
- off-main qualification evidence: [#3271](https://github.com/schlessera/brain-kit/issues/3271).

#### Lane and qualification gates

`bun scripts/merge/integrate.ts acquire`, `confirm` and `merge` classify the
candidate from its merge base with the exact base to its exact head, using `classify` from
`scripts/proof-system.ts`, and hold only a proof-system candidate. Both gates
and `lane --json` live in `scripts/proof-system-lane.ts`; neither lists a
glob.

- **Stability window** ([#3269](https://github.com/schlessera/brain-kit/issues/3269),
  answers 1 and 2, as
  [amended to a single run](https://github.com/schlessera/brain-kit/issues/2938#issuecomment-6580707195)).
  The last proof-system squash is the newest first-parent main commit, within
  200, whose diff to its parent classifies as one. Each squash's run is the
  newest main-push `ci.yml` run at that SHA. A run has settled once it has
  completed, and a squash with no run has settled once a later squash exists,
  because it never gets one; a queued or in-progress run, or no run yet at the
  newest squash, has not. The squash's own run must settle first. The lane is
  then open when the newest settled run from that squash on is green, and
  closed when it failed, was cancelled or timed out, or never existed. So the
  own green run opens the lane without waiting for later runs, and after any
  failure the next green main run reopens it. That includes a failed own run:
  a rerun at a squash that broke main would stay red, and the decision is
  "if a main run fails, the lane reopens at the next green main run". No
  rerun or revoke is needed. The check reads the own run, then later squashes
  newest first, and stops at the first settled one: at most ten main runs. If
  all nine later runs it reads are unsettled and older squashes were not read,
  the lane is `unknown` and refused. The refusal names the blocking squash and
  the run found at each squash it read, and says `1 more green main run
  required`. `bun scripts/merge/integrate.ts lane --json` prints the same decision
  (`state`, `ownGreen`, `required`, `window`, `decisive`) with that refusal,
  or `null` when the lane is open. `acquire` and `confirm` check before taking the
  reservation or requesting candidate CI, and the merge checks again, because a
  main run may fail while the candidate is proved.
- **Off-main qualification** ([#3271](https://github.com/schlessera/brain-kit/issues/3271),
  answer 3). The PR body needs an `Off-main qualification` heading whose
  section, outside HTML comments, links a GitHub Actions run of this
  repository that completed with conclusion `success` and whose head SHA is
  the candidate head, or an ancestor of it whose
  diff to the head is not a proof-system change. At most five linked runs are
  read. Whether the evidence is sufficient stays a review question.
- **Exemption.** A declared red-main fix skips both gates: one merged with
  `--fixes-main-run`, and one declared on the open record and confirmed
  ordinarily because its failures are category-level. A fix that had to
  wait for the window it repairs could never land.

### Red-main record and coordinator

The [2026-10-25 red-main and coordination decisions](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6402400614)
are implemented by [#2942](https://github.com/schlessera/brain-kit/issues/2942):

- **Strict flake handling.** A rerun is only a triage probe that decides whether
  main is declared red. It never turns proof green or makes anything mergeable.
  It always files or updates an issue on the test, and a second suspected flake
  on one test within seven days is treated as real. "Never rerun a real failure"
  stays.
- **A red main stops doomed work.** Hosted proof whose merge ref contains the
  bad commit is refused or cancelled, except declared fixes. Draft heavy
  feedback runs the same gate on its requested head. Each machine keeps its own
  resources for a fix it is building.
- **Coordination runs on GitHub.** A coordinator workflow on main CI completion
  and the shared reservation ref hold the repository-level record. Orchestrators
  read and enforce it and never message each other.
- **Merge blocking while red is cooperative, plus detection.** `integrate.ts`
  refuses non-fix confirmation and merges. Any squash that lands anyway is
  reported on its PR and on the incident. There is no repository ruleset.
- **Several declared fixes** may exist for one incident; the first whose fix is
  confirmed wins.
- **One incident issue per record**, created once by the coordinator.

The record is `red-main.json`, stored beside `reservation.json` in the same
coordination ref and updated with the same exact `--force-with-lease`
compare-and-swap. A write to either file preserves the other. It holds the
first bad SHA, the failing tests and categories with the estimator's reasons,
the opening run, the incident issue, the declared fix PRs, the squashes already
reported, and a bounded ledger of suspected flakes.
`bun scripts/merge/integrate.ts main-status --json` reads it, and
`declare-fix <pr>` adds a fix. It is leakage-screened like the reservation.

The estimator is deterministic. It decides from the failing test's membership
in the squash's own affected closure (an unknown closure counts as inside),
the error signature from JUnit (timeout or assertion), environment-setup step
failure, and earlier suspicions within the window. A suspected flake reruns
only its failing test files at that SHA through `red-main-probe.yml`. A real
failure opens the record. The first bad SHA is the first commit after the last
main run where the failing category actually ran green. When that range has
2–10 commits, probes rerun only the failing test files at each candidate and
narrow it; a wider range keeps the conservative first candidate.

Main runs run their selected proof even when the metadata job fails. Each main
run selects its own affected set plus every test and category in the open
record. All of its jobs read one pinned coordination snapshot, and the
metadata job prints the included set. The record is cleared only by a green
main run that printed the same open record as included. The first step of a
non-draft PR run refuses with `main red at <sha>, incident #<n>` when its merge
ref contains the bad commit and the PR is not a declared fix. Draft runs keep
their cheap gates. One ancestry rule decides every refusal and cancellation
(`gateDecision`, `scripts/red-main/red-main.ts`): proof is doomed only when the
tree it tests contains the bad commit and its PR is not a declared fix
([#3321](https://github.com/schlessera/brain-kit/issues/3321)). The coordinator
cancels a queued or running PR proof run only when its PR's base or head, as
recorded when the run was created, descends from the bad commit
(`cancelDoomed`, `scripts/red-main/red-main-coordinator.ts`). A run whose base
GitHub did not record, or whose ancestry cannot be determined, is left alone.
So proof for a PR against an integration or release branch forked before the
bad commit keeps running. `integrate.ts` applies the same rule to the
candidate's base and head before confirming or merging, and refuses when
ancestry is unknown ([`refuseWhileRed`](https://github.com/schlessera/brain-kit/blob/28005c2a81da3c582f3f364bc57d414d9c154c25/scripts/integrate.ts)). A non-fix squash
that lands while red is reported once on its PR and on the incident, and
recorded as an `incident` event through `scripts/ci-timings.ts record` in the
coordinator's `red-main-events` artifact.

`red-main.yml` declares no workflow-level permissions. Its one job has
`contents: write` (the coordination ref), `actions: write` (cancel doomed PR
runs, dispatch probes, read logs and artifacts), `issues: write` (incident and
flake issues) and `pull-requests: write` (landed-while-red reports). It runs
trusted default-branch tooling and parses candidate logs and artifacts as data.
`red-main-probe.yml` has `contents: read` only. The incident workflow in the
skills is #2944, and the expedited fix merge is #2940
([below](#expedited-red-main-fixes)). The probe's `fix` purpose serves only
that merge; the coordinator ignores fix probes.

### Expedited red-main fixes

[#2940](https://github.com/schlessera/brain-kit/issues/2940) implements answer 7
of the proof-system lane ruling. `bun scripts/merge/integrate.ts confirm <pr>
--fixes-main-run <run-id> --issues owner/repo#N,...` requires an open red-main
record whose opening run is `<run-id>`, declares the PR a fix and acquires the
ordinary exact-candidate reservation. It then dispatches `red-main-probe.yml`
with purpose `fix` and the record's failing test files twice: at the exact
base, where they must fail, and at the exact head, where they must pass. Each
probe prints one `BRAIN_RED_MAIN_PROBE` line with its SHA, the files it ran and
its exit code; the merge reads that line, not only the run conclusion, so a
probe that failed during setup is not red evidence. The command also requests a
fresh ready run of `ci.yml` at the exact head and waits only for its metadata
gate and `verify` job: the affected fast invariants. It does not wait for the
rest of that run. When all three are in, it squashes under the reservation with
the same live-candidate, lease, milestone, parent and ancestry checks as an
ordinary merge; the expected tree is the exact base merged with the exact head.
`merge <pr> --lease <id> --fixes-main-run <run-id>` does the same with evidence
that already exists.

It refuses a run that is not the open record's, any category-level failure
(no test file to show red and green: use ordinary confirmation as a declared
fix), evidence for other SHAs or other files, a base that did not fail, a head
that did not pass, a draft-cadence run and failed fast invariants. A failing
test file may be absent at the head only when the fix deletes it relative to
the base, which is how a targeted revert removes the failing test its reverted
commit added; a revert is otherwise held to the same evidence as a forward fix.
The local check receipt is not required in this mode: the ruling defines the
expedited proof, and the next main run is the backstop.

After the squash it appends an `expedited` entry to the open record (fix PR,
head, base, squash, both probe runs, the fast-invariant run, the numeric actor
ID and server time) and records an `expedited-fix` event through
`scripts/ci-timings.ts record` under `tmp/ci-timings`. The record stays open:
the next main run includes the red set, and only its green result clears the
record. A new failure there opens a new incident. No controller merges a fix
by itself.

### Local check receipts

`check:pr` writes `tmp/check-pr-receipt.json` (`--receipt <path>` overrides
it) and prints it at the end as a block for the PR body; the PR template holds
its markers. The receipt names the head, the base ref and mode, and every
selected check with the hosted categories that prove it and one outcome:
`passed`, `failed`, `skipped`, `timed-out` or `preempted`. It is rewritten
after every change, and a started check reads `timed-out` until it settles, so
a run killed from outside still leaves an honest receipt.

- `--check-timeout=<seconds>` gives each check a budget. A check that exceeds
  it is killed with its process group and recorded `timed-out`; the run goes
  on. A signal to `check:pr` records the running check `timed-out` and the
  rest `skipped`.
- `--skip <check name>` records a deliberate skip instead of an unrecorded one.
- `preempted` is a check that exited with status 75, host admission's
  cancellation ([#2943](https://github.com/schlessera/brain-kit/issues/2943)).
  It is neither checked nor failed: `check:pr` exits 75 so it is rerun.
- A failure still stops the run and exits 1; later checks read `skipped`.
  Timed-out and skipped checks alone exit 0 with a warning, because the merge
  path enforces them.

`integrate.ts merge` maps each skipped, timed-out or preempted check to its
hosted categories and refuses the candidate when none of them ran successfully
in the exact-head selected proof, naming every such check and the categories it
needs. Only a category that ran counts: nothing is retained from an earlier
run. The metadata
gate always runs, so lint, leakage and changeset checks are always covered; an
unknown check maps to no category and can never be covered.

A PR body with no receipt, or only the template's empty markers, is refused.
`confirm` checks this before it acquires the reservation or requests proof, so
an in-flight PR learns it at once, with the command that fixes it, and never
after a full hosted run. Running `check:pr` and pasting its block is the whole
remedy. The receipt's head is recorded but need not equal the candidate's:
skips are a property of the local run, and coverage is judged against the
exact-head proof.

#### Incident workflow and recovery

[#2944](https://github.com/schlessera/brain-kit/issues/2944) is how
orchestrators work the incident, following the 2026-10-25 direction that they
work it like any other issue. All coordination goes through the record and
the incident issue; agents never message each other.

- **One fix claim, written atomically.** `bun scripts/red-main/red-main-incident.ts
  claim` writes `open.claim` into `red-main.json` through the same
  compare-and-swap: the claimant's worker and orchestrator IDs (opaque
  tokens), when it claimed and last renewed, and an expiry one hour after the
  last renewal. Exactly one concurrent claimant wins. The claim is then
  mirrored to the issue's assignment and a claim comment; a rerun mirrors it
  once. `renew` extends the term and `release` drops it. An expired claim may
  be taken over: the new claim keeps the expired claimant in `takeover`, and a
  takeover comment names it on the issue. Clearing the record removes the
  claim. Records written before claims existed have no `claim` field and stay
  valid; a present claim is validated strictly.
- **Evidence in one fixed format.** `evidence` appends one comment to the
  incident named in the record: a marker, the kind, the incident, who posted
  it and whether they hold the claim, an optional SHA or issue, a one-line
  summary and fenced details. The kinds are reproduction, bisect, log,
  ruled-out, related, duplicate, fix-attempt and decision. A duplicate issue is
  linked on the incident and pointed back to it. The command never files an
  issue and never writes the record, and every comment passes the leakage
  gate.
- **Waiting.** Workers whose proof was refused or cancelled keep coding, run
  fast checks or add evidence, and resume proof when `main-status` reports
  green.

The [2026-11-02 recovery ruling](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6574880345)
settles what the claimant does:

1. **Fix or targeted revert, from evidence.** After a quick assessment the
   incident owner chooses a fix PR or a targeted revert PR. The choice rests on
   causal and current-tree evidence; a red check or the latest squash alone is
   not proof of cause.
2. **The rationale is on the incident.** The owner records the choice and why
   as `decision` evidence (`--choice fix|revert|uncertain`, with details),
   including the dependency and conflict assessment. A revert preserves
   unrelated and later good work. When neither change is supportable, the
   decision says so explicitly instead of guessing.
3. **The normal route, no shortcut.** Either PR is a declared fix and follows
   normal required review, proof and recorded merge handling, including the
   declared-red-main-fix route where it applies, with exact proof of the
   resulting main: the green main run that includes the failing set. The
   controller never merges anything itself, and there is no unbounded
   recovery loop; a failed attempt gets a new assessment and decision.

### Hosted heavy feedback on draft heads

The [#2939 ruling](https://github.com/schlessera/brain-kit/issues/2939#issuecomment-6403978097)
amends the 2026-10-14 #1849/#1854 rule under "Scheduling and selection" that
drafts run cheap rejection/metadata gates only:

1. **Feedback only.** An agent may request its PR's affected heavy categories
   on a draft head without holding the reservation. The result never counts as
   `proof`. Exact-head ready confirmation remains the only merge evidence.
2. **Exact-head request.** A repository script sends a `workflow_dispatch` with
   the PR number and head SHA. The workflow refuses when the live PR head
   differs from the requested SHA.
3. **Local long suites are for debugging only.** Local preflight is `check:pr`
   plus focused failing-first and mutation receipts. Long suites run locally only
   to debug a specific failure, through host admission
   ([#2943](https://github.com/schlessera/brain-kit/issues/2943)).
4. **Runner-concurrency protection.** At most one draft heavy run is in flight
   per PR. A new push or request cancels that PR's earlier run. A request is
   refused while main is red, unless the PR is a declared fix. Ready
   confirmations take priority.
5. **Measured.** Runner-slot wait, from job creation to job start, becomes a
   first-class metric per workflow and category in `scripts/ci-timings.ts` and
   the #2948 reports. This is how the protection in 4 is judged.

The dispatch workflow and request script are
[#3272](https://github.com/schlessera/brain-kit/issues/3272). The `check:pr` and
guidance changes are [#3273](https://github.com/schlessera/brain-kit/issues/3273).
Runner-slot wait is [#2952](https://github.com/schlessera/brain-kit/issues/2952).

#### How the request runs

`bun scripts/merge/request-heavy-feedback.ts <pr>` reads the live head and
dispatches `.github/workflows/heavy-feedback.yml` from the default branch with
the PR number and that SHA. It prints the run URL, or the run identity with
`--json`. A dispatch can only start a workflow file that exists on the default
branch, so the request always runs main's admission code.

- **Same jobs and pins.** [`scripts/heavy-feedback-workflow.ts`](https://github.com/schlessera/brain-kit/blob/082648066ae5844f1a15330d750f17b024e60f16/scripts/heavy-feedback-workflow.ts) generates the
  workflow from `ci.yml`. It copies the category jobs and replaces only their
  checkout ref, which becomes the requested head, and their planner
  environment. `bun run lint` refuses a stale copy, so a change to a
  category job in `ci.yml` regenerates this file in the same PR.
- **Exact head.** The admission job refuses unless the live PR is open, a
  draft, from this repository and at exactly the requested SHA. It checks this
  again on every wait poll. It then plans the PR's affected selection against
  the live PR base with the `feedback-heavy` cadence, which selects what
  confirmation would.
- **Never proof.** The aggregate is named `draft heavy feedback` and prints no
  candidate receipt. The candidate gate refuses the `feedback-heavy` cadence.
  The merge gate reads only `ci.yml`'s `pull_request` runs and their `proof`
  job, so a feedback run cannot satisfy it.
- **One run per PR.** The concurrency group is
  `heavy-feedback-<pr>` with `cancel-in-progress`. The same workflow also runs
  a one-step job on the PR's `synchronize`, `ready_for_review` and `closed`
  events. That job joins the group and so cancels the in-flight feedback run.
- **Ready confirmations first.** GitHub Actions has no job priority. The
  chosen approximation is admission-time yielding. The admission job waits
  while the exact-candidate integration reservation holds a live lease,
  because every ordinary confirmation runs under one. It also waits while
  another feedback run is queued or in progress, which caps feedback at two
  runs repository-wide. Waiting polls every 30 seconds and refuses after 30
  minutes. A confirmation requested after a feedback run was admitted still
  competes with that run for runners. A ready transition cancels the PR's own
  feedback run. The [#2952](https://github.com/schlessera/brain-kit/issues/2952)
  runner-slot wait measures whether this is enough.
- **Red main.** The refusal while main is red is the red-main gate from
  [#2942](https://github.com/schlessera/brain-kit/issues/2942). The admission
  job runs it on the requested head after admission
  ([`redMain.name`](https://github.com/schlessera/brain-kit/blob/082648066ae5844f1a15330d750f17b024e60f16/scripts/heavy-feedback-workflow.ts)), so feedback is
  refused only when that head contains the bad commit and the PR is not a
  declared fix ([#3321](https://github.com/schlessera/brain-kit/issues/3321)).

### Conditional concurrency direction

The [2026-11-02 maintainer decision on #2934](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6574700840)
replaces the October deferral with a conditional direction. Concurrent integration
is permitted: base-tolerant confirmation for candidates whose affected closures are
disjoint, with reservations keyed by closure. That permission only takes effect
once all three of these hold:

1. **Stability gate.** Seven consecutive days within one proof-policy epoch,
   first-main green at or above 80%, and every red incident attributed.
2. **Measured benefit.** A complete measured baseline shows a material benefit
   from reducing lease waits and reconfirmation.
3. **Qualification.**
   - Complete affected closures and global inputs are qualified.
   - Unknown or changed graphs, and conflicts, are serialized conservatively.
   - Coordination is deterministic.
   - Each merge has an exact head/base/squash audit.
   - Main runs full combined-tree proof, and each incident has an owner.

Selected proof, the red-main controls and the current permissions are preserved.
This is a policy direction, not a finding that any gate is met. Until a
qualified rollout, the exact-base confirmation and the single exact-candidate
reservation above still apply. Before any implementation, this record and the
concrete child task briefs on #2934 are updated.

## Hybrid post-merge heavy proof

The [2026-11-10 maintainer ruling on #2934](https://github.com/schlessera/brain-kit/issues/2934#issuecomment-6763098096)
splits proof by cost and determinism
([#3831](https://github.com/schlessera/brain-kit/issues/3831)). Fast categories
stay pre-merge; heavy categories move to the squash's own main run.

- **Ready confirmation** runs the `changeset` gates, `verify`, `pack` and
  `unit` (complete affected unit/integration discovery, unchanged). It no
  longer runs `runtime`, `runtime_host`, `browser`, `layout`, `captures` or
  `endurance`. The exclusion lives in one place
  (`proofSelections`, `scripts/ci-plan.ts`), which applies
  the post-merge categories (`POST_MERGE_CATEGORIES`, `scripts/red-main/red-main.ts`). Candidate admission,
  the aggregate and the merge path validate that same selection, so none of
  them can require a post-merge category.
- **Main squashes** keep complete affected proof in every category, never
  cancel each other and include the open red set. Scheduled and manual runs
  stay exhaustive. A draft may still request the post-merge categories as
  [hosted heavy feedback](#hosted-heavy-feedback-on-draft-heads); it remains
  feedback, never proof.
- **Red main is held per family.** A record whose failures all sit in
  post-merge categories dooms no pre-merge proof. The hosted gate, doomed-run
  cancellation and `integrate.ts` admit candidates
  (`gateDecision`, `scripts/red-main/red-main.ts`), and the coordinator does not
  report such a landing as a bypass (`detectLanded`,
  `scripts/red-main/red-main-coordinator.ts`). A failure in any fast category
  keeps the global refusal described under
  [red-main record](#red-main-record-and-coordinator), and so does an empty
  set. Recovery is unchanged: one incident, an assessed fix or revert PR
  through normal proof, and a record cleared only by a green main run that
  included the set.
- **Local receipts.** A skipped, timed-out or preempted local check mapped only
  to post-merge categories is not a merge refusal, because the squash's main
  run proves it (`uncoveredChecks`, `scripts/checks/check-receipt.ts`).
  Fast-category and unmapped checks still refuse.

**Why.** The #2937 escape audit found no selection misses: the selected fast
proof covered every real regression in the October cohort. The red main that
remains is mostly latent timing, browser and runtime failures, which pre-merge
proof rarely prevents and which made heavy confirmation the slowest step.

**Amended 2026-11-17: one pre-merge browser job.** The maintainer ruled on
[#4163](https://github.com/schlessera/brain-kit/issues/4163) that the browser,
layout and story specs a pull request adds or modifies repeat under CPU load
in the pinned container before it merges
([the gate](#changed-browser-specs-repeat-under-load-before-merge)). The new
`browser_determinism` job is a fast category: ready confirmation, draft and
ready feedback run it when the plan selects it. It runs only the changed
specs. The complete `browser`, `layout`, `captures` and `endurance` suites
stay post-merge, so the reason for the split is unchanged: a suite's latent
timing failure is still found by main, and a changed spec's own race is now
looked for before it gets there.

**What does not change.** No test, assertion, offline boundary, pinned image or
category is removed. Main proves every selected category on the combined tree,
and a faster merge with unfinished main proof is still not a successful
delivery. The exact-candidate reservation, exact-head fast confirmation, the
red-main controller, the incident workflow and releases from a green main are
unchanged. The [conditional concurrency direction](#conditional-concurrency-direction)
and its gates are unaffected.

**Known costs.** A family that is already red cannot show a second break in
itself until it is green again. Category-level heavy failures cannot use the
[expedited path](#expedited-red-main-fixes): a declared fix merges by ordinary
confirmation and is proved by its own main run.

**Trial and stop criteria.** The model runs as a seven-day observation from
the first main squash that contains it. The maintainer reverts to full
pre-merge confirmation if any of these holds:

- median time to recover a red family exceeds 2 hours;
- first-pass green deliveries fall below 14.0 per day (the October 30 to
  November 6 frozen week);
- unresolved first-main failures grow by more than ten in the week;
- red main blocks a release for more than 24 hours.

## Eight unit partitions for ready confirmation

Maintainer decision, 2026-11-16
([#4108](https://github.com/schlessera/brain-kit/issues/4108)): shorten the
merge lease hold by running ready confirmation's unit tier in more partitions.
Proof content does not change.

- **Ready confirmation and draft heavy feedback** run the unit tier in up to
  eight partitions. **Main pushes and exhaustive runs** keep four, so a main
  run needs no more runners than before.
- **One owner.** One table holds both caps (`UNIT_PARTITIONS`,
  `scripts/proof-shards.ts`). The planner reads it by cadence (`unitShards`,
  `scripts/ci-plan.ts`) and publishes the partition numbers as
  `unit_shards`. The `unit` matrix is that output, and each partition's divisor
  is the matrix size. The hosted aggregate plans again and refuses a published
  set that differs from the plan (`selections.unit`,
  `scripts/merge/candidate-proof.ts`). The merge path accepts only a job inventory
  that matches the confirmed set, bounded by the confirmation cap
  (`unitPartitionLimit("confirmation")`, `scripts/merge/integration-proof.ts`).
  `bun run lint` refuses a literal matrix, a second matrix dimension or a
  literal divisor (`The unit partition count has one owner`,
  `scripts/checks/check-ci-workflows.ts`). The weight refresh takes its job
  count from the same table.
- **Fewer files than partitions.** A selected inventory smaller than the cap
  gets one partition per file. No partition is empty and no file runs twice
  (`unitPartitions`, `scripts/proof-shards.ts`).

**Why.** One repository-wide lease serializes ready confirmation and merge.
#4108 records that on 2026-11-16 the lease was acquired 53 times and held for
75% of the day, with a median hold of 26 minutes. That hold is the `unit` job:
over the 100 most recent successful PR runs it took a median 19.1 minutes (p90
23.8), against 2.6 for `pack` and 1.9 for `verify`. The
[hybrid ruling](#hybrid-post-merge-heavy-proof) moved the browser categories
after merge and did not shorten the hold.

**Four-partition baseline.** In run 43974750583 the four `Complete unit proof`
steps took 857, 862, 1,027 and 1,334 seconds, after 43 to 160 seconds of
runtime setup. The slowest `unit` job took 1,433 seconds. The reviewed weights
in `scripts/test-shard-costs.json` balance to an estimated 1,098 seconds per
partition at four and 549 at eight, and the largest single file is 350
seconds. The estimate uses weights measured under four partitions. It is not
a measurement of eight.

**What does not change.** Every selected file still runs exactly once. The
two-process queue inside a partition, the 12-minute setup, 30-minute proof and
45-minute job limits, every per-test deadline, the browser shard count
and the weight table are unchanged (the layout shard count later rose from two to three under the 2026-12-01 ruling on [#5177](https://github.com/schlessera/brain-kit/issues/5177)). No test leaves the pre-merge unit
tier.

**Known costs.** A confirmation uses eight unit runners instead of four, and
each pays its own checkout, install and runtime setup. Summed runner time per
confirmation rises while the slowest job shortens. A confirmation lists up to
18 jobs, under the merge path's 30-job inventory bound. The weights were
measured at four partitions, so the balance at eight may be uneven; a weight
refresh is separate work.

## Fast lane outside the core packages

The maintainer ruled on 2026-11-16 that the fast lane allowed on 2026-11-03
still applies, and that it is recorded here. The 2026-11-03 ruling reduced
proof to clear the main queue faster. The same day, after five main
regressions and red main #3511 on the reduced path, it was narrowed to the
PRs below.

- **Who qualifies.** A PR whose diff against its base touches nothing under
  `packages/ui-react/`, `packages/ui-kit/`, `packages/ui-server/` or
  `packages/core/`. Every other PR, and every epic landing, keeps
  [ready confirmation](#hybrid-post-merge-heavy-proof) through
  `integrate.ts confirm`. The path rule has one owner in code
  (`touchesCorePackages`, `scripts/merge/fast-lane.ts`), which the
  [review requirement](#recorded-independent-review-of-core-package-prs) also
  reads.
- **What it skips.** The explicit ready-candidate run (`verify`, `pack`,
  `unit`). A qualifying PR merges on its exact head once these hold:
  - its newest CI run on that head has no failed or cancelled job, apart from
    the feedback `proof` job;
  - its PR body carries a passing `check:pr` receipt (local lint, leakage,
    changesets and affected fast invariants);
  - main is not red;
  - it holds the merge lease, so that it does not race a confirmation.
    `integrate.ts acquire` enforces the proof-system stability window and
    off-main qualification before taking that lease, with the same declared
    red-main fix exemption as `confirm`. The fast lane skips neither gate.
- **What it relies on.** Draft CI runs only the metadata gates, so a
  fast-lane PR reaches main with no hosted unit run before the merge. Its
  local receipt and the squash's own main run, which proves every affected
  category, are the proof. The squash's main run must be watched until it is
  green. A red result opens the ordinary
  [red-main incident](#red-main-record-and-coordinator), and its fix or revert
  goes through normal proof.

**Why.** Most queued 0.45.0 PRs change only CI scripts, tests, experiments or
docs, and confirmation serializes them at about 30–40 minutes each. The
regressions that led to the 2026-11-03 narrowing came from the four product
packages, which keep full pre-merge proof.

**What does not change.** Milestones, the check receipt, the single merge
lease, red-main refusal, main's complete affected proof and releases from a
green main all still apply. A fast-lane merge is not a successful delivery
until its main run is green.

## Recorded independent review of core-package PRs

The maintainer decided on 2026-11-16 that a PR which touches the core packages
needs a recorded independent review before it is confirmed
([#4110](https://github.com/schlessera/brain-kit/issues/4110)). None of the
382 PRs merged to `main` between 2026-10-26 and 2026-11-16 carried a review.
The median PR changed 271 lines and merged 2.2 hours after it opened, and 37%
of the merged PRs were fixes. The author's own agent was the only reader of
most changes before they landed.

- **Who.** The complement of the
  [fast lane](#fast-lane-outside-the-core-packages): a PR whose diff against
  its base touches `packages/ui-react/`, `packages/ui-kit/`,
  `packages/ui-server/` or `packages/core/`. The same predicate decides both
  (`touchesCorePackages`, `scripts/merge/fast-lane.ts`). A fast-lane PR is
  never asked, and its comments are not read
  (`reviewGate`, `scripts/merge/review-receipt.ts`).
- **What counts as independent.** A reviewer that did not write the change and
  is given only the PR and its issue, never the author's summary or reasoning.
  In practice that is a fresh agent context or a human.
- **The record.** One PR comment carrying a fixed block, written and posted by
  `bun scripts/merge/review-receipt.ts post`. It names the reviewed head, the base,
  and the reviewer as `agent` or `human` and nothing more: an unknown field
  refuses. Each finding has exactly one disposition: `fixed` naming the commit,
  `filed` naming the issue or `rejected` with the reason. A review with no
  findings says so explicitly. The comment passes the leakage gate before it is
  posted. Only the newest record counts, and an unreadable newest record
  refuses (`newestReview`, `scripts/merge/review-receipt.ts`).
- **The gate.** `integrate.ts confirm` and `merge` refuse a core-package
  candidate (`reviewRefusal`, `scripts/merge/review-receipt.ts`) when:
  - no record exists;
  - the newest record has a finding without a disposition, or answers one as
    `fixed` in a commit the candidate head does not contain;
  - the candidate head contains a non-merge commit, not reachable from the
    base, that the reviewed head does not contain
    (`unreviewedCommits`, `scripts/merge/review-receipt.ts`);
  - the candidate head contains a merge commit, in neither the base nor the
    reviewed head, that is not a clean merge
    (`alteredMerges`, `scripts/merge/review-receipt.ts`).

  `confirm` checks before it takes the reservation or requests candidate CI,
  like the check receipt, and the merge reads the record again.
- **What keeps a record valid.** Merging the base into the branch adds only a
  merge commit and commits the base already has, so a branch refreshed that
  way, however often, keeps its record. A new commit, a rebase or an amend
  needs a new review of the new head. That includes a commit that fixes a
  finding.
- **What a merge commit may carry.** Nothing of its own
  ([#4121](https://github.com/schlessera/brain-kit/issues/4121), maintainer
  decision 2026-11-17). A merge keeps the record only when it has exactly two
  parents and its tree is the one Git's automatic merge of those parents
  writes (`git merge-tree --write-tree`). A conflict resolved by hand, an edit
  added while merging and a merge of more than two parents are content no
  reviewer read, so each needs a new review of the current head. A merge that
  cannot be recomputed is refused as well: unknown is not clean.
- **Exempt.** An [expedited red-main fix](#expedited-red-main-fixes)
  (`--fixes-main-run`), as it is from the check receipt. The next main run is
  the backstop.

**What it is not.** This is cooperative procedure, like the lease. It adds no
repository ruleset or branch protection, it does not review fast-lane PRs, and
it does not automate the reviewer.

**Known cost.** The clean-merge check recomputes each merge with the local
Git and its configuration. A merge that another Git or another rename setting
would have written differently reads as altered and costs one more review; it
never passes unread.

## Changed tests repeat under load before merge

The maintainer ruled on 2026-11-16
([#4109](https://github.com/schlessera/brain-kit/issues/4109)) that a Bun test
file a pull request adds or modifies must pass repeated runs under CPU load
before it merges.

**Why.** Main went red 25 times between 2026-11-02 and 2026-11-16. About 18 of
those incidents were cleared by changing only a test: a wait, a pinned clock,
a readiness signal, a deadline a loaded shard could meet. About six were
product defects. The first-main failure rate was about the same for PRs under
100 lines (19%) as for PRs over 2,000 lines (22%). These are tests that pass
once and fail later on someone else's merge, and nothing ran a new or changed
test more than once before it merged.

- **What runs.** `bun scripts/test-determinism.ts --base <ref>` selects the
  Bun test files under `packages/` and `tests/` that the change adds or
  modifies against its merge base (`determinismTests`,
  `scripts/ci-plan.ts`). It runs them in one invocation of the offline
  wrapper with Bun's `--rerun-each=<n> --bail=1` (`repetitionArgv`,
  `scripts/test-determinism.ts`), so the offline preload applies and
  preparation builds once. One busy loop per CPU runs for the duration. Each
  is killed by PID on every exit path, and exits by itself if its parent dies
  (`startBurners`, `scripts/test-determinism.ts`). The first failing
  repetition fails the command, which names the file, the repetition and the
  case. A passing run must also show every repetition in Bun's test report.
- **Bounded.** Five repetitions by default, within a budget of 300 seconds of
  the reviewed weights in `scripts/test-shard-costs.json`. When five do not
  fit, every file gets the same reduced count, down to a floor of two
  (`planRepetitions`, `scripts/determinism-plan.ts`). No selected file
  is skipped; the report lists each one with the repetitions it got. The
  budget is one job's capacity, so a selection too heavy for the floor is
  [split across partitions](#an-oversized-selection-is-split-by-reviewed-weight).
- **Two repetitions at ready confirmation.** The maintainer ruled on
  2026-11-17 ([#4137](https://github.com/schlessera/brain-kit/issues/4137))
  that ready confirmation runs the floor of two, and every other cadence keeps
  five (`repetitionsFor`, `scripts/determinism-plan.ts`). The merge lease
  is held while confirmation runs. In run 44017250694 the job took 1,236
  seconds at five repetitions, against 979 for the slowest of eight `unit`
  partitions, and the lease was held about 25 minutes. The draft head has
  normally run the same files five times already, so confirmation re-checks the
  tree that merges at lower cost. The accepted cost is a weaker check on the
  exact head that merges. Splitting the selection across runners and reusing
  the draft result were considered and declined: the first costs runners and
  code, the second brings back an input-reuse rule of the kind #4107 retired.
- **Where it is required.** The hosted `determinism` job is selected whenever
  the plan lists such a file, at every pull-request cadence: draft, ready
  `synchronize` feedback and ready confirmation. Draft heavy feedback runs it
  too (`proofSelections`, `scripts/ci-plan.ts`). This amends "drafts
  run cheap gates only" for this one job, so the
  [fast lane](#fast-lane-outside-the-core-packages)'s newest run includes it.
  `draft gates`, `proof` and the merge path require it when selected and
  require its intentional skip otherwise. It is a fast category under the
  [hybrid split](#hybrid-post-merge-heavy-proof): it is not in
  `POST_MERGE_CATEGORIES`. The job has the `unit` job's runtime prerequisites,
  because a changed file may drive real Chrome.
- **Not on main.** A main push never selects it. The squash's files were
  repeated before they merged, and the main run already runs each of them once
  in `unit`.
- **Not local.** `check:pr` never runs it, because it occupies every CPU of a
  shared host. `check:pr --plan` names the command when the change selects it.
  A deliberate local run takes a
  [host admission](../process/testing.md#host-admission-for-heavy-local-commands) slot.

**What does not change.** No failure is retried into a pass: a failing
repetition is a failed job, and the remedy is fixing the test or what it
exposes. Unchanged tests are not repeated. As ruled, no test deadline changed
either; since [#4191](#test-watchdogs-are-a-worst-case-catch-all) the job
multiplies watchdogs by a fixed factor, and a watchdog that trips on a slow
run is raised rather than treated as a failed proof.

**First hosted run.** The job's first run, on the PR that added it, repeated
seven changed files five times and then failed in the gate's own test: under
GitHub Actions Bun prints each run's header as a `::group::` annotation, which
the failure parser did not read, so the failure was reported without its file
and repetition. The parser reads both forms now. That run took 552 seconds
for about 174 weighted seconds, a ratio of about 3.2 under four burners on
four CPUs. One run was not a calibration:
[the later runs](#an-oversized-selection-is-split-by-reviewed-weight) measured
up to 6.84, and the budget was lowered from 600 to 300 seconds.

### An oversized selection is split by reviewed weight

The maintainer ruled on 2026-11-17
([#4117](https://github.com/schlessera/brain-kit/issues/4117)) that a
selection too heavy for one job is sharded by reviewed weight, as `unit` is.
Running workers inside one job and an exception path for large migrations
were declined: the first shares the job's CPUs with the burners, the second
weakens a gate that is otherwise the same for every pull request.

**Why.** The job ran the whole selection in one invocation under a 40-minute
step limit. Over the 150 merges before the gate, four selections weighed more
than 600 seconds per pass. The largest was a 388-file fixture migration of
about 1,327 seconds per pass, 2,654 at the floor of two. Such a selection
could only fail by timeout, and the pull request had no way through the gate
except splitting the change.

- **One owner.** The table (`DETERMINISM_PARTITIONS`, `scripts/proof-shards.ts`) holds
  one job's capacity (300 weighted seconds at the selection's repetition
  count), the maximum of ten partitions, the 40-minute step limit and the
  measured load ratio. The repetition budget is that capacity
  (`BUDGET_SECONDS`, `scripts/determinism-plan.ts`).
- **Count first, then partitions.** The count is decided over the whole
  selection, as before. A selection that fits one job at that count stays one
  job, and its command and report are unchanged. Otherwise the planner takes
  the fewest partitions, balanced longest file first, in which every partition
  fits the capacity (`planPartitions`, `scripts/determinism-plan.ts`).
  Because the budget is the capacity, a selection is only ever split at the
  floor of two, and each partition is told that count. Every file is in
  exactly one partition.
- **A file cannot be split.** A file whose two repetitions alone exceed the
  capacity runs in a partition by itself.
- **Beyond the maximum.** A selection that needs more than ten partitions is
  refused by the planner, in the metadata job, before any partition starts.
  The message names the selection's weight and the limit. Nothing is skipped
  and the count is never reduced below the floor: the change has to be split.
- **Wiring.** The planner publishes the partition numbers as
  `determinism_shards` (`determinismShards`, `scripts/ci-plan.ts`).
  The `determinism` matrix is that output, and each partition's divisor is the
  matrix's own job total, so neither is written in the workflow. Each
  partition's command reads its files from the same plan and refuses a divisor
  that is not the planned count (`determinismPartition`,
  `scripts/ci-proof.ts`). The hosted aggregate refuses a published set
  that differs from the planned one (`validateSelections`,
  `scripts/merge/candidate-proof.ts`). The merge path requires one successful
  `determinism (n)` job for every published number and no other
  (`name in PLANNED_MATRICES`, `scripts/merge/integration-proof.ts`). `bun run lint` refuses a literal
  matrix, a literal divisor, a shared artifact name or a step limit other
  than the owner's.

**Calibration.** The job's own reports give elapsed seconds under load against
estimated weighted seconds. Between its first run and this ruling, 35 hosted
jobs produced a report, all on 2026-11-17, all with four burners on four
CPUs: 32 passed and 3 failed. Five passing jobs repeated at least 90 weighted
seconds, enough for the weights to dominate the result:

| Run | Pull request | Cadence | Files | Count | Estimated (s) | Elapsed (s) | Ratio |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 43989701310 | #4134 | draft | 8 | 5 | 174.2 | 624.8 | 3.59 |
| 43991629934 | #4134 | draft | 16 | 5 | 194.0 | 1,048.2 | 5.40 |
| 44017250694 | #4134 | confirmation | 14 | 5 | 193.0 | 1,142.1 | 5.92 |
| 44020374567 | #4132 | confirmation | 7 | 5 | 221.3 | 888.7 | 4.02 |
| 44039499653 | #4145 | draft | 2 | 5 | 94.4 | 645.9 | 6.84 |

The first run, 43986946575, failed in its last file after 552 seconds for the
same 174.2 estimated seconds (3.17). The first confirmation at two
repetitions, run 44036241499 on #4143, took 20.8 seconds for 11.4 estimated
(1.82). The other 26 passing jobs estimated 7.1 seconds or less; there a new
file without a reviewed weight decides the time. Seven runs of #4002
estimated 2.0 to 3.1 seconds and took 226 to 400, because each new file cost
22 to 34 seconds per pass and weighs the 0.1-second default.

Per file the ratio is not constant. Across these reports a file with a
reviewed weight of at least one second ran between 1.1 times its weight (a
test that mostly waits) and 6.9 times (`tests/integration-command.test.ts`,
18.8 weighted seconds, 129 seconds per pass under load).

**The numbers.** The largest whole-job ratio, 6.84, sets the capacity: 300
weighted seconds take 2,052 seconds at that ratio, 34 of the 40 minutes, and
27 minutes at the median of 5.40. The earlier 600-second budget needed 68
minutes at 6.84 and 54 at the median, so it never fitted its own step limit;
the step limit stays at 40 minutes and the budget drops to the capacity. A
test asserts that capacity times the recorded ratio fits the step limit. Ten
partitions hold 3,000 weighted seconds at the floor. The largest observed
selection plans nine. The merge path bounds a run's job inventory by every
proof job at its widest matrix (`MAX_RUN_JOBS`, `scripts/merge/integration-proof.ts`),
so the maximum here and that bound cannot drift apart.

**Accepted cost.** Five repetitions now fit only while one pass weighs at most
60 seconds, down from 120. Replaying the same 150 merges with today's weights,
111 select a file: 100 run five repetitions, 3 run three or four, and 8 run
two. Of those eight, six are split (five into two or three partitions, the
migration into nine) and two are a single file. An oversized selection costs
up to ten runners for its two repetitions.

**Single-file capacity.** In that historical replay, all eight contain a
real-browser runtime test whose two repetitions alone exceed the capacity;
the heaviest then weighed 349.7 seconds per pass. Sharding cannot help a
single file: it runs alone, at the floor. The later
[single-file measurements](#single-files-above-capacity-are-measured-under-load)
cover the four files identified by #4156, using refreshed weights and the
scaled watchdogs. A refreshed weight table or a different mix of tests changes
the ratio, and the capacity is to be recalibrated from the reports then.

**Known limits.** Repetitions of one file share a process. Bun 1.4.2 evaluates
the module again for each run, but `globalThis` and process state persist, so a
file that leaks state into its next run fails too. Vitest browser, layout and
story specs run in the pinned container and have
[their own gate](#changed-browser-specs-repeat-under-load-before-merge); the
one endurance spec is not repeated.

### Single files above capacity are measured under load

Measured on 2026-11-17 for [#4156](https://github.com/schlessera/brain-kit/issues/4156),
in [run 44161515414, attempt 1](https://github.com/schlessera/brain-kit/actions/runs/44161515414)
on the throwaway draft [#4232](https://github.com/schlessera/brain-kit/pull/4232).
Comment-only edits selected all four originally identified files. The planner
split them into four jobs, one file per job, each repeated **twice** under
four CPU burners on four CPUs. The existing [#4191 watchdog policy](#test-watchdogs-are-a-worst-case-catch-all)
was active: factor **8**, with a 240-second default per-test cap. No test,
deadline or repetition count was changed for the measurement, and no job was
retried.

The #4155 weight refresh had already changed the two-pass estimates: only
parallel-sessions and association-signout still exceeded the 300-second
capacity. Connection-continuity and hygiene-review were measured as well,
as required by the original issue. Each `determinism-proof-<n>` artifact
contains `determinism-report.json` and `determinism-junit.xml`; both show
exactly two repetitions and no failures or skips. Report elapsed time includes
the offline wrapper and the setup/builds inside repetition; the full proof
step also includes the job command's preparation.

| File | Two-pass estimate (s) | Report elapsed (s) | Proof step (s) | Hosted job |
| --- | --- | --- | --- | --- |
| `packages/ui-react/tests/parallel-sessions-runtime.test.ts` | 874.690 | 1429.3 | 1433 | [job 134317060865](https://github.com/schlessera/brain-kit/actions/runs/44161515414/job/134317060865) |
| `packages/ui-react/tests/association-signout-runtime.test.ts` | 388.612 | 722.4 | 729 | [job 134317060918](https://github.com/schlessera/brain-kit/actions/runs/44161515414/job/134317060918) |
| `packages/ui-react/tests/connection-continuity-runtime.test.ts` | 290.866 | 511.7 | 525 | [job 134317060892](https://github.com/schlessera/brain-kit/actions/runs/44161515414/job/134317060892) |
| `packages/ui-server/tests/hygiene-review.test.ts` | 276.280 | 473.0 | 482 | [job 134317060923](https://github.com/schlessera/brain-kit/actions/runs/44161515414/job/134317060923) |

Every job's checkout log and `proof-checkout.json` names synthetic merge
`7e4008a99199f708b0f71ae01f4d19b615248312`, tree
`6eafef9615efcf86ef47ff7172d9105b0057cd58`, with parents main
`0aeb62a7acaef51deabe6a6bc84d3b7b1b72e286` and measurement head
`33485434a248168db55d423199f3ff06cbe9fe89`. The immutable commit API and local
Git object agree. These are sizing observations of that tree, not proof for a
later candidate. The draft was closed without merging and its branch deleted
after collecting the artifacts.

**Decision: retain the 40-minute step.** The heaviest single file completed
in 1,429.3 seconds; its full step took 1,433 seconds, leaving 967 seconds of
headroom. A larger step or a file split is unnecessary on this evidence.
The capacity, partition maximum, floor of two and factor of eight stay as
ruled. One hosted observation per file does not guarantee every future run
fits, and the tooling/backend calibration ratio is not a per-file bound.

The checked-in measurement inventory in
[`tests/fixtures/determinism-single-file-runs.json`](../../tests/fixtures/determinism-single-file-runs.json)
is checked against the reviewed weights: a newly oversized file needs hosted
evidence or an explicit recorded remedy before its coverage test can pass.
The job writes its oversized-file warning **before** starting the wrapper
(`const oversized`, `scripts/test-determinism.ts`), naming the file,
repetition estimate, capacity and step limit. A step timeout therefore leaves
the known unsplittable case in the summary even when no completion report can
be written.

## Changed browser specs repeat under load before merge

The maintainer ruled on 2026-11-17
([#4163](https://github.com/schlessera/brain-kit/issues/4163)) that a Vitest
browser, layout or story spec a pull request adds or modifies must pass
repeated passes under CPU load, in the pinned container, before it merges. The
ruling follows the
[#4116 measurement spike](https://github.com/schlessera/brain-kit/issues/4116#issuecomment-6943920511)
with one change: a selection too heavy for one job is split across runners by
reviewed weight, as the Bun gate's is. It is not skipped.

**Why.** Seven of the 14 red-main incidents opened between 2026-11-09 and
2026-11-17 were in `browser` or `layout`, and six of those were cleared by
changing only a test. Under the [hybrid split](#hybrid-post-merge-heavy-proof)
such a spec first ran on a runner after it merged. The spike repeated a spec
with a known race (#3953, its fix reverted in a copy) on a hosted runner: 0 of
8 passes failed without load, 2 of 8 with CPU burners outside the container
and 9 of 16 with burners inside it. A further pass cost the spec's own time,
1.6 to 10.8 seconds, after about 2 minutes 15 seconds of job start-up.

- **What is selected.** Spec files the change adds or modifies against its
  merge base: `*.visual.tsx` under `packages/ui-kit/tests/visual/`,
  `*.stories.tsx` under `packages/ui-kit/stories/`, and `*.pointer.tsx`,
  `*.layout.tsx` and `*.offline.tsx` under `packages/ui-react/tests/browser/`
  (`SPEC_PATTERNS`, `scripts/browser-determinism-plan.ts`). The one
  `*.endurance.tsx` spec stays out: it is real-time media proof with its own
  job. A changed helper selects nothing. In the spike's window 21 merges
  changed a helper under the spec directories; selecting specs through their
  imports would have added none in 15 of them and at most five in the rest,
  while one change to the most imported helper would select 27 specs.
- **Pairs, not files.** Vitest runs a file once in every project that includes
  it, so each selected file expands to the project/file pairs Vitest's own
  file listing reports: three `rail-*` projects for a pointer spec, both
  themes for a story, Chromium and WebKit for a diagram spec (`expandSpecs`,
  `scripts/browser-determinism-plan.ts`). The planner reads that listing once
  per plan and shares it with category selection (`listBrowserSpecs`,
  `scripts/browser-input-closure.ts`). A changed spec that no project lists,
  or a listing that cannot be read, fails the plan: it never becomes an empty
  selection.
- **Mechanism: further passes in one Vitest process.**
  `bun scripts/browser-determinism.ts` enters the container through
  `scripts/visual.mjs`, so the image, mounts and network are the browser
  suite's. Inside, `scripts/browser-determinism-inside.mjs` starts Vitest once
  through `vitest/node` and calls `runTestSpecifications` with exactly the
  selected pairs for every pass (`runPasses`,
  `scripts/browser-determinism-inside.mjs`). Vitest 4.1.11 then opens a new
  tester iframe for each file: a new document, the module evaluated again,
  `beforeAll` rerun. What carries over between passes is the browser process,
  its context and orchestrator page, cookies, `localStorage`, `sessionStorage`
  and IndexedDB, the Node-side state of browser commands and the Vite server.
  That is what two consecutive files of an ordinary run already share. A spec
  that leaves state in storage therefore meets it on its next pass, as a Bun
  test meets its own `globalThis`.
  - **Not `repeats`.** Vitest's `repeats` option reruns a single test inside
    one page with every piece of state kept, and the file never reruns as a
    unit. A spec that is not idempotent in its own document would fail for a
    reason that is not a race.
  - **Not a loop of `vitest run`.** Separate invocations give a new browser
    each time, at 5 to 6.5 seconds more per repetition by the spike's
    derivation, which was never timed. The catch rate and the false-failure
    sample were both measured with in-process passes, and only in-process
    passes can run exactly the selected pairs: a command line names projects
    and files and runs their cross product.
- **One project at a time.** Within a pass the selected projects run one after
  another. The spike measured one project per invocation. This gate's first
  run of a mixed selection started six projects at once beside four burners,
  and a green visual spec failed its first pass with "Could not capture a
  stable screenshot within 5000ms". The same selection, one project at a time,
  passed five of five passes. One browser beside the burners is the measured
  load; every project at once is a heavier one that nothing has measured.
- **Load.** One busy loop per CPU, started inside the container before Vitest
  and stopped by PID on every exit path; each exits by itself if its parent
  dies (`startBurners`, `scripts/browser-determinism-inside.mjs`). Inside, not
  beside: on a hosted runner the job's processes and the container are two
  sibling cgroups of equal weight, so the kernel leaves the container half the
  CPUs however many burners run outside it. Burners outside slowed the spike's
  four specs 1.25 to 1.37 times and reproduced the #3953 race in 2 of 8
  passes; burners inside slowed them 1.27 to 1.79 times and reproduced it in 9
  of 16.
- **Bounded.** Five repetitions, and two at ready confirmation while the merge
  lease is held: the Bun gate's counts. The count is reduced uniformly to no
  fewer than two inside a budget of 300 seconds of the reviewed weights in
  `scripts/browser-shard-costs.json`. A pair without a weight costs 10 seconds
  and the report says so; it is never free. Ten is above three quarters of the
  refreshed table (7.9 seconds) and below its mean (12.1). Every spec a change
  adds is unweighted until the next refresh.
- **Partitions.** One owner (`BROWSER_DETERMINISM_PARTITIONS`,
  `scripts/proof-shards.ts`) holds one job's capacity of 300 weighted seconds,
  the maximum of 15 partitions, the 20-minute step limit, the load ratio and
  the unweighted default. Counting and partitioning are the Bun gate's
  functions applied to pairs
  ([the pattern](#an-oversized-selection-is-split-by-reviewed-weight)): the
  count is decided over the whole selection, a selection over capacity at two
  repetitions takes the fewest partitions in which every partition fits, each
  pair is in exactly one partition, and a pair that cannot fit runs alone. A
  selection that needs more than 15 is refused by the planner in the metadata
  job, naming its weight and the limit. Fifteen holds 2,250 weighted seconds
  per pass. Of the 38 spec-changing merges in the spike's window, five were
  over one job's capacity at two repetitions by the spike's estimate: 178,
  390, 444 and 450 weighted seconds per pass plan two or three partitions, and
  the largest, an 89-file change estimated at 1,993, plans 14.
- **Wiring.** The planner publishes `browser_determinism` and
  `browser_determinism_shards`. The job's matrix is that output and each
  partition's divisor is the matrix's own job total. Each partition's command
  reads its pairs from the same plan (`browserDeterminismPartition`,
  `scripts/ci-proof.ts`), the hosted aggregate refuses a published set that
  differs from the planned one (`validateSelections`,
  `scripts/merge/candidate-proof.ts`), and the merge path requires one successful
  `browser_determinism (n)` job for every published number and no other.
  `bun run lint` refuses a literal matrix, a literal divisor, a shared
  artifact name or a step limit other than the owner's.
- **Where it is required.** At every pull-request cadence that selects it
  (draft, ready `synchronize` feedback and ready confirmation) and in draft
  heavy feedback. `draft gates`, `proof` and the merge path require it when
  selected and require its intentional skip otherwise. It is a fast category:
  it is not in `POST_MERGE_CATEGORIES`.
- **Not on main.** A main push never selects it. The squash's specs were
  repeated before they merged, and the main run runs each of them once in
  `browser` or `layout`.
- **Not local.** `check:pr` never runs it; `check:pr --plan` names the command
  when the change selects it. A deliberate local run takes a host admission
  slot through the launcher, and `--cpu-list` confines the container's work
  and its burners to a few CPUs of a shared host.

**What does not change.** No spec or baseline changes. Default watchdogs scale under deliberate load
([the watchdog ruling](#test-watchdogs-are-a-worst-case-catch-all)). No failure is
retried into a pass: the first failing repetition fails the job, which names
the spec, the project, the repetition and the case. Unchanged specs are not
repeated.

**Expected cost.** At the spike's load ratio of 1.8, 300 weighted seconds are
about 9 minutes of passes and about 12 minutes for the job, with its measured
start-up: install 16 seconds, workspace build 94, image pull 17. The median
selection weighed 13 seconds per pass. In three ready confirmations the
slowest job was a `unit` partition at 879 to 981 seconds, so a job capped near
12 minutes should not set the merge lease. The 20-minute step limit leaves
room for a pass that runs slower than its weight.

**False failures: what was measured.** A gate that fails green specs is worse
than none, so this is the number that matters most and the one known least.

- The spike repeated 31 project/file pairs from the fourteen most recent
  spec-changing merges, two passes each and four more once, under four burners
  inside the container: 66 passes on one shared development host, none failed.
- This gate's own local runs, on the same kind of host with the container
  pinned to four CPUs, repeated seven pairs (a visual spec, a pointer spec in
  three projects, a layout spec and a story in two themes) five times: 35
  passes, none failed. Further passes took 66 to 69 seconds for 52.9 weighted
  seconds, a ratio of about 1.3; the first took 103 seconds.
- The one false failure seen is the concurrent-projects run described above,
  and it changed the design.

**Unknown.**

- The false-failure rate across all specs and on a hosted runner. The two
  samples above are about a tenth of the specs, on one kind of host.
- Whether repetition would have caught the other five incidents in the
  spike's window. Only #3953 was tried.
- The load ratio on a hosted runner with the refreshed weights. The 1.8 is
  the spike's largest ratio for a further pass of one spec; a first pass
  carries Vite's cold transforms and ran at 1.9 locally.
- WebKit and the `diagrams-*` projects: no diagram spec was repeated, and
  their native artifact preparation adds start-up that was not timed.
- Peak memory, run-to-run variance and whether the runner's cgroup layout is
  stable: each was read once or not at all.

## Test watchdogs are a worst-case catch-all

The maintainer ruled on 2026-11-17
([#4191](https://github.com/schlessera/brain-kit/issues/4191)) that a watchdog
is a catch-all for the worst case, and not friction or flakiness in the
average case. Two things follow. The `determinism` job, which applies CPU load
on purpose, multiplies test deadlines by a fixed factor. And a deadline that
only detects a hang may be raised freely: only a deadline that asserts a
product timing counts as proof.

**What this supersedes.** The practice of treating every test deadline as
proof that must not move. Three statements carried it and are amended here:
"No test deadline changes" in
[the repeated-run ruling](#changed-tests-repeat-under-load-before-merge),
answers 3 and 5 of the [proof-system lane](#proof-system-lane) where they
count any changed timeout as a proof-system change, and rule C4 of
[the authoring guide](../process/test-authoring.md#cost), "never raise a time
budget to make a test pass". What those protected is kept by the second kind
of number below.

**Why.** `tests/integration-command.test.ts` stops its child processes 27
seconds into each test: Bun's 30-second per-test cap minus three seconds for
the join. It exists to catch a hung child. In run 44104941268 one of its
tests took 26.9 seconds in one repetition and 27.2 in the next under the
gate's load, and failed. The same test takes 8.3 seconds in the `unit` job.
Nothing was wrong except that the watchdog sat a few seconds above the work.
Such numbers stayed tight for three reasons. One 30-second cap covered every
Bun test, from a one-millisecond unit test to one that starts twelve
processes. The gate slows a test several times over, so a test that normally
used more than about a fifth of its deadline could not pass it. And moving
the number was a proof-system change with its own lane and off-main
qualification, so squeezing the work under it was cheaper than moving it.

### Two kinds of number

| | A watchdog | A product timing |
| --- | --- | --- |
| What it is | A timeout that exists to stop a hang and clean up | A time the product promises |
| Examples | Bun's per-test cap, a test's own timeout argument, a timer that stops a test's child processes, the upper bound of a polling loop | The composer microphone's 0.6-second hold, a one-second guard, a five-second readiness limit |
| What a pass says about it | Nothing: a passing test never reached it | That the product kept the promise |
| How it is asserted | It is not asserted. It ends the test when something hangs | On measured or controlled time: a clock the test advances, or a measured duration compared with the promised one |
| When it trips on a slow run | It was too tight. Raise it, or let the loaded run scale it | The product was too slow. That is a finding |
| Changing it | Raise it freely. No lane, no off-main qualification | A change to what the product promises, reviewed as one |

To tell which kind a number is, ask what a user would notice if it doubled.
Nothing, for a watchdog: the test only takes longer to give up on a hang. A
different product, for a product timing. A test timeout is never the right
place for a product timing, because a slow host fails it and a fast host
proves nothing beyond "under the cap". A number that serves as both is split:
the promise is asserted on measured or controlled time, and the watchdog
above it is sized for the worst case.

**Sizing a watchdog.** Well above the test's normal duration, so that only a
real hang trips it: about ten times is a reasonable start, and the per-test
cap is enough for almost every test. A tripped watchdog on a slow run is
raised or scaled. It is not a failed proof, and the work is not squeezed to
fit under it.

### A job step limit is a watchdog too

A workflow step's `timeout-minutes` is the same kind of number: it stops a
hung job, and a pass says nothing about it. It is sized the same way.

`runtime_host` proof had 15 minutes. Over the 37 green main runs before
2026-11-17 22:52 UTC its proof step took 596 to 810 seconds, median 617: the
slowest used 90% of the limit. Main run
[44184262171](https://github.com/schlessera/brain-kit/actions/runs/44184262171)
hit it at the third of its three commands
([#4242](https://github.com/schlessera/brain-kit/issues/4242)). The run was
slow throughout, not stuck. Its first two commands took 549 and 290 seconds,
against 360 to 444 and 199 to 244 in green runs, and the third was still
printing progress when the limit stopped it. The step now has 45 minutes,
about 3.3 times the slowest green run, and the job 60. `runtime` proof, at
117 to 208 seconds over 38 runs, keeps its 15.

### The gate scales deadlines by a fixed factor

Under the `determinism` job every test deadline the job can reach is
multiplied by one factor, **8**, owned beside the job's other numbers
(`DETERMINISM_PARTITIONS`, `scripts/proof-shards.ts`). The browser repetition job applies its own factor, described below. Other
jobs retain their written durations.

- **Bun's per-test cap.** The command reads the cap from the root `test`
  script, which owns it (`testCapMs`, `scripts/test-determinism.ts`),
  and passes the scaled value as a later `--timeout`
  (`repetitionArgv`, `scripts/test-determinism.ts`): 240 seconds for
  the script's 30. Hooks follow the same cap.
- **Explicit test and hook timeouts.** A second preload, loaded only by this
  command, replaces `bun:test` for the invocation with a copy whose `test`,
  `it`, hooks and `setDefaultTimeout` multiply the timeout they are given
  (`scaledTestModule`, `scripts/test-deadlines.ts`;
  `scripts/test-deadline-preload.ts`). No test is edited.
- **In-test watchdogs.** A test's own timer reads the helper
  (`watchdogMs`, `scripts/test-deadlines.ts`), which multiplies by the
  factor the command sets in `BRAIN_TEST_DEADLINE_FACTOR` and by one
  everywhere else. The 27-second watchdog is the first to read it
  ([`watchdogMs(27_000)`](https://github.com/schlessera/brain-kit/blob/28005c2a81da3c582f3f364bc57d414d9c154c25/scripts/tests/integration-command.test.ts)).

Verified against Bun 1.4.2, the version CI pins. The last `--timeout` on the
command line wins, so the scaled cap follows the script's own. Neither
`--timeout` nor `setDefaultTimeout` changes a timeout a test names itself,
and Bun has no flag that does, so scaling those needs the replacement. Bun's
own `mock.module` makes it: the copy reaches every later import and the
runner's globals, in every file and every repetition, although the offline
preload has already imported `bun:test`, and a test's `mock.restore()` does
not undo it. Assigning to the object `require("bun:test")` returns does not
work once anything has imported the module. The preload checks that the
replacement took and stops the run if it did not, so a later Bun cannot leave
the timeouts silently unscaled.

**The factor and the runs behind it.** The largest slowdown measured under
the job's own load is 6.84 elapsed seconds per weighted second, in run
44039499653, the highest of the five calibration runs in
[the partition ruling](#an-oversized-selection-is-split-by-reviewed-weight)
(43989701310, 43991629934, 44017250694, 44020374567 and 44039499653, between
3.59 and 6.84). The factor is the smallest whole number at least 15% above
it. Per test the slowdown is smaller. The `determinism` jobs of 33 hosted
runs on 2026-11-17 ran 140 test cases that take at least one second in the
`unit` job of main run 44107659969, 1,137 times in all: the median case took
1.94 times its `unit` duration, the 99th percentile 3.40 times and the
slowest 3.83 times. The whole-job ratio is higher because it also carries stale
weights and per-file start-up, so the factor leaves about twice the largest
per-test slowdown. The test that prompted the ruling ran 3.3 times slower in
the failing run, and 2.3 to 2.8 times slower in runs 44064090479 and
44104948265, where it passed at 19.3 to 23.4 seconds.

**The step limit still bounds the job.** Scaling changes how long a hang
takes to be reported, not how long a passing test runs. `--bail=1` ends the
run at the first failure, so at most one test waits out its cap. A full
capacity at the measured ratio takes 2,052 seconds, one hung test under the
scaled cap adds 240, and 2,292 fits the 40-minute step. A test asserts that
sum against the owner's numbers, and that the factor covers the measured
ratio with its margin.

**What stays unscaled.**

- A wait a test bounds any other way: a polling loop's `Date.now() + n`, a
  helper's own `timeout` option, an `AbortSignal.timeout`. It scales once it
  reads `watchdogMs`. The test files that carry an explicit timeout or
  deadline, 372 when this was ruled, change that way: when one trips, or when
  its file is next edited. Nothing is raised in bulk.
- Timeouts inside the product, and inside a child process a test starts. A
  child `bun test` that a test runs does not load the scaling preload; it
  inherits the environment, so `watchdogMs` scales there too.
- Product timings, by the rule above.
- A test whose explicit timeout is already minutes long. Multiplied by eight
  it can exceed what is left of the step, and then the step limit, not Bun,
  ends a hang in it.
- The job's 12-minute setup limit and 40-minute step limit.
- Other ordinary jobs: `unit`, runtime and ordinary browser domains and local runs
  keep the written durations. `bun scripts/test-determinism.ts` scales
  wherever it runs, and `--deadline-factor 1` turns the scaling off for a
  comparison.
- Explicit Vitest test/suite timeout options and hook timeout arguments. In
  Vitest 4.1.11 these take precedence over `testTimeout`/`hookTimeout`; raising
  the project defaults does not multiply them. `expect.poll` defaults to its
  own 1,000 ms or `expect.poll.timeout` configuration, and `vi.waitFor` to its
  own 1,000 ms. Their explicit timeout options are also independent. A watchdog
  in any of these can opt in with `watchdogMs(n)`. Poll intervals stay unchanged.
- Ordinary Vitest runs: only the browser repetition command scales defaults,
  wherever it runs. `--deadline-factor 1` disables scaling for diagnosis.

### The browser repetition job scales its own defaults

The same 2026-11-17 ruling covers `browser_determinism`
([#4192](https://github.com/schlessera/brain-kit/issues/4192)). Its factor is
**3**, owned by `BROWSER_DETERMINISM_PARTITIONS.deadlineFactor` in
`scripts/proof-shards.ts`: the smallest integer at least 15% above its own
measured load ratio, 1.8. It does not inherit the Bun job's factor of 8.
The basis is the [#4116 hosted measurement](https://github.com/schlessera/brain-kit/issues/4116#issuecomment-6943920511),
runs [44049769708](https://github.com/schlessera/brain-kit/actions/runs/44049769708)
and [44051630821](https://github.com/schlessera/brain-kit/actions/runs/44051630821).
Inside-container burners slowed the four measured specs 1.27 to 1.79 times,
rounded up to 1.8 by the partition owner. The later local mixed selection
measured about 1.3, as recorded above; it is not substituted for hosted evidence.

After `createVitest` resolves projects and before `standalone` opens browser
servers, the repetition runner multiplies each project's resolved
`testTimeout` and `hookTimeout`. Vitest 4.1.11 browser defaults are 15,000 ms
and 30,000 ms, so the loaded defaults are 45,000 ms and 90,000 ms. A project's
custom values scale from those values; a disabled timeout (zero) stays disabled.
No other Vitest configuration is changed. Each project receives
`BRAIN_TEST_DEADLINE_FACTOR` through `test.env`; Vitest exposes it as
`import.meta.env` in browser specs. `watchdogMs` reads it without requiring
Node globals, so the helper has the same contract in Bun and a real browser.
The runner logs each project's factor and resulting caps, and the host report
and job summary also name the factor.

Verified against the installed, lockfile-pinned Vitest **4.1.11**: the runner's
collection chooses an explicit timeout before the configured default, and its
hook registration, `expect.poll` and `vi.waitFor` likewise keep their own
explicit limits. The browser fixture exercises the injected factor, both
scaled defaults, explicit test options and product timing on a controlled
clock. Separate fixture projects exercise fixed CPU work and a truly unresolved
promise through the actual repetition command in the pinned container.

The unchanged 20-minute step still bounds the job. Full capacity at the
measured ratio is 300 × 1.8 = 540 seconds; one hang at the larger default
(a hook) adds 90 and the measured setup/start-up adds 135, for 765 seconds
inside 1,200. A test
asserts this bound and the factor's margin from the owner's numbers. The first
failing pass ends the command. Several hangs in the same file or a very large
explicit timeout can instead reach the outer step limit, which remains the
worst-case catch-all. Product timings and all the independent waits listed
above remain unscaled.

### The proof-system check follows the direction

The timeout check reads which way a value moved
(`raisedOrEqual`, `scripts/proof-system.ts`). A timeout or deadline
rewritten in place to the same or a larger number, or to the same expression
with no number made smaller, is a raised watchdog and is not a proof-system
change. A duration inside `watchdogMs(...)` is read as that duration, so
adopting the helper is not a change either.

Still a proof-system change:

- a lowered timeout or deadline, and one that stops reading `watchdogMs`;
- a removed one;
- an added one on an existing test, and a `setDefaultTimeout` added to an
  existing file: the check does not know which default applied before, so it
  cannot tell a raise from a lowering;
- a change whose direction it cannot read, such as a conditional or a call
  with arguments;
- a value that leaves one hunk while a larger one appears in another. Only a
  rewrite in place is read as a raise
  (`timeoutChanges`, `scripts/proof-system.ts`).

The check is syntactic and reads names, not intent: it cannot tell a watchdog
from a product timing kept in a constant called `...Deadline`. Loosening a
product timing was never something it could see when the number sat in an
assertion, and it stays a review question either way.

## Historical measurement and upstream guidance

The following guidance records the paid-provider investigation which motivated
#1305. Its recommendations to keep idle/browser work local and serialize shorter
jobs are superseded above; its measurements and isolation cautions retain their
historical context.


Depot [bills by the second, weighted by sandbox size](https://depot.dev/docs/ci/overview).
Compare the sum of `elapsed seconds × plan-minutes multiplier` across every
attempt, including retries and cancellations. A four-CPU sandbox consumes twice
the plan minutes of a two-CPU sandbox; it must finish in less than half the time
to reduce consumption. Use [job CPU/memory and step timings](https://depot.dev/docs/ci/observability/depot-ci-metrics)
to distinguish spare CPU from memory pressure or real-time waiting. An idle
ten-minute deadline should remain a local check, not gain more workers or CPUs.

[Bun's parallel runner](https://bun.com/docs/test/parallel) offers file workers
with `--parallel=2`; `--no-isolate` retains each worker's module registry and
preload rather than reevaluating them for every file. Benchmark that against
ordinary processes with the offline guard intact. `test.concurrent` overlaps
async tests within one file but shares globals and hooks; it does not add CPU
workers and is unsuitable as a blanket setting for mutable mocks or fixtures.
Record per-file durations during a required local run with
`bun run test --timings=tmp/bun-test-timings.json --update-timings`. That run still
discovers the complete suite. Duration data should guide balancing rather than
file counts; measurements must come from comparable runtime/resources.

[Depot supports parallel steps](https://depot.dev/docs/ci/how-to-guides/parallel-steps)
with cancellation on failure. Our bounded process queue also works on fork
GitHub Actions and locally, shares setup, and terminates child process groups
when interrupted. Independent commands must not write the same outputs.

[Depot's sharding guide](https://depot.dev/blog/accelerating-test-suites) recommends
increasing concurrency on one machine first and keeping setup a small fraction
of each shard. For unchanged test work `W`, setup `S` and `k` equally sized
runners, ideal summed time is `W + kS`, compared with `W + S` on one runner.
Use shards only when measured gains justify that overhead. Earlier completion
can avoid some cancellations, so cancellation waste depends on push timing;
compare consumed attempt time rather than assuming every shard makes it worse.

[Custom images](https://depot.dev/docs/ci/how-to-guides/custom-images) can remove
expensive browser/OS/toolchain setup. [Durable cache disks](https://depot.dev/docs/ci/how-to-guides/cache-disks)
can reuse caches without archive transfers, but concurrent writers need separate
paths or immutable entries. Neither is the first cost lever here: inspected
dependency installs were short, and expensive automatic browser jobs have moved
to required local checks. Do not cache a passing test result as a substitute
for proving the changed checkout.

### Independent Bun test-only changes

A PR changing only unreferenced Bun test files and prose selects those
files plus their owning fast invariant groups. Other tracked files must not
name a test basename, the files must export nothing, and expanded package build
inventories must not consume them. Source and shared helper inputs are unchanged,
so executing the changed leaves covers their changed results without repeating
reverse dependants or unrelated browser, layout, endurance and capture domains.
A named runtime command retains ordinary runtime selection through the reference
fallback. Fixtures (including Markdown), helpers, snapshots, exported/referenced
or deleted tests, unknown inputs and unavailable scans retain ordinary selection.
Main pushes and exhaustive runs retain complete affected/default discovery.

The exact unit inventory is validated against default Bun discovery. It includes
owning fast tests once, and uses at most its cadence's partition cap (four, or
eight on ready confirmation and draft heavy feedback), reduced
only when fewer files exist; no empty partition or duplicate execution substitutes
for coverage. Selected categories remain required by the unchanged aggregate.


## Fixed CI build output reuse

The [isolated build decision](isolated-ci-build.md) records the maintainer's
#2319 rulings: retain the dormant fixed first-party operation and defer activation,
preserving ordinary rebuilding for local and unsupported contexts. CI intent stays
off, production remains unqualified, and the original optimization criteria stay
open after the independently reviewable dormant delivery. CI intent does not
authorize reuse. Complete effective inputs, drained output ownership, actual
consumer compatibility and comparable hosted cost must be qualified before
activation. This does not cache selected test results or relax their proof.

## Read-only timing archives

The user-requested cross-PR collection in
[issue #2476](https://github.com/schlessera/brain-kit/issues/2476) adds one scheduled/manual
measurement workflow, separate from authoritative contribution CI. It runs
trusted default-branch tooling with read-only Actions, contents and PR access,
parses candidate logs only as data, and archives normalized observations for
90 days. Hourly two-day windows seed normalized snapshots from the preceding
default-branch artifact and collect only new/incomplete attempts. Scheduled
resource-log downloads are omitted. One serialized API client enforces a
200-request invocation ceiling, reads remaining quota and leaves a 500-request
reserve for authoritative CI. Expected budget stops archive an explicit partial
coverage gap and exit successfully. Discovery ends 15 minutes in the past;
discovery and reservation-history failures remain visible without discarding
other timing observations. Explicit backfill is needed after longer outages
or reruns of older runs. Workflow lint admits
this narrowly scoped collector while retaining the existing CI/provider gates.

The [collection guide](../process/ci-timings.md) defines interval/attempt
accounting, missing evidence, cancellation costs, PR attribution and the
historical exhaustive-run proxy. Estimates remain distinct from same-source
paired measurements. Timing metadata never authorizes a skipped category or a merge.

The expanded [issue #2476](https://github.com/schlessera/brain-kit/issues/2476)
objective is reliable parallel agent throughput. Collection
joins lifecycle, first-main outcomes, recovery observations, queue/concurrency,
reservation history and explicitly supplied work/incident records. The primary
descriptive proxy is first-pass green integrations/day, accompanied by cost and
latency per delivered cohort. Empirical green rates do not establish formal
guarantees; proof evidence coverage, unknowns and scenario assumptions remain
separate. Actual agent activity and diagnosed regressions require explicit
records. Optimization still preserves existing assertions, guards and matching
candidate proof, with causal claims requiring comparable measured inputs.
