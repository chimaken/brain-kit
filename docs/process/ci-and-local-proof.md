# CI, workspace leases and local proof mechanics

This reference holds the repository's build coordination, local preflight,
sharding, browser-runner and hosted-CI internals. For getting started as a
contributor, start at [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Workspace coordination and incremental builds

`bun run build`, `bun run clean`, `bun run test`, Linux `bun test` through the
repository preload, and the repository browser wrapper wait automatically for
other commands using the same checkout's build output. Runtime tests hold
exclusive access because their fixtures rebuild the packages. Coordinated
runtime invocations freshly build their selected package closure once before
tests; hooks verify that same live invocation, checkout, exclusive lease and
successful build before omitting duplicate compilation. Direct or unattested
hooks rebuild. Source edits made during a run take effect on the next
invocation.

An explicit build reuses a package only while the fingerprint recorded beside
its build info still matches the contents of its sources, configs, referenced
declarations, lockfile, builder scripts, compiler and outputs, and nothing it
references was rebuilt; anything missing or unreadable rebuilds
([incremental-build.md](../decisions/incremental-build.md)).
`bun scripts/build.ts --force` rebuilds every selected package from clean.
Watch/hot runs remain unattested. Old files under
`node_modules/.cache/brain-build/` are inert and are not read. Browser
ownership is acquired inside the pinned container against the same bind-mounted
lock file. Nested builds reuse an inherited descriptor, or verify its live
owning ancestor on Linux when Bun's internal shell closes it; replaced child
environments and existing extra stdio channels keep that ownership. Independent
fast CI batches hold shared read-only access and still overlap; attempting a
rebuild from one fails before removing output. Strict typechecking and commands
in different worktrees remain independent.

The lock file is `tmp/workspace-operation/output.lock`. Ownership lasts as long
as the operating system holds its descriptor; a leftover file is not a stale
lock and must not be removed to bypass an active command. Failure/cancellation
stops the command's process group. Signal forwarding is installed before each
child is created, including lock waiters. An outer wrapper's death closes a
lifetime pipe which stops its owner before admitting a waiting command. The
lifetime watcher also removes a cancelled waiter before the active owner
finishes. This is command coordination, not protection against arbitrary
filesystem edits.

Direct Vitest diagnostics do not acquire whole-command ownership. Editorial
captures retain their existing separate capture guard. Use the coordinated
entry points or separate worktrees when overlapping those runs. Before
instrumenting installed dependencies, follow
[dependency diagnostic preparation](diagnostic-installs.md): worktrees alone do
not isolate Bun cache hardlinks.

No test pins the hash of a source file or of the installation
([#4105](https://github.com/schlessera/brain-kit/issues/4105),
[#4107](https://github.com/schlessera/brain-kit/issues/4107)): editing product
source, or adding, removing or upgrading a dependency, needs no re-audit or
requalification. Browser proof runs fresh whenever it is selected, and the
native diagram producer runs in its Docker boundary. A frozen lockfile still
does not repair a modified shared package cache, and copying that cache copies
the modifications ([#1980](https://github.com/schlessera/brain-kit/issues/1980)).
When a check fails on installed bytes, recover only the owned checkout through
a fresh private cache and independent file copies, under umask `022`; the
preparation script sets its own umask so yours is unchanged:

```sh
# Preserve evidence and move aside this owned checkout's node_modules first.
sh scripts/prepare-diagnostic-install.sh
```

Verify any suspected package edits against the lockfile's archive integrity;
never normalize unknown bytes or modes to force a pass. Leave shared caches and
other checkouts alone.

## Test harness isolation and experiment tier

Tests that exercise only a measurement or eval harness live under
`experiments/`, not `tests/`. Default discovery, `check:pr` and hosted CI never
select them; `bun run test:experiments` runs all of them on demand, and
`bun run test experiments/<file>` runs one through the same offline guard while
you work on it. A test belongs there only when everything it asserts is about
the harness. A test that protects shipped behaviour, security, a contract, the
native runtime, an offline boundary or release/CI tooling stays in `tests/` or
its package, whatever measurement it grew out of; split a mixed file rather
than moving it whole. See [the experiment tier](testing.md#the-experiment-tier).

The test preload rejects accidental real external `fetch` calls and real curl
execution, even when the code under test catches the error. Real HTTP(S)
fixture servers on `localhost`, `127.0.0.1` and `[::1]` remain available;
redirects are checked before following them. Install fetch/spawn mocks after
preload and restore saved originals or spies in teardown. Bun child processes
started through the guarded spawn functions receive the runtime guard too;
assert their exit codes. Direct `bun test` commands from the repository or a
package root load that directory's `bunfig.toml`; Bun does not inherit a parent
config. See [the offline test harness](testing.md#the-offline-test-harness).

The core CLI test harness passes the parent runtime's resolved timezone to its
children explicitly, including when `TZ` is absent. Fixed-instant sync tests
cover UTC and calendars on either side of it; production sync still uses the
user's local calendar. That harness also supplies a throwaway `HOME`,
Claude/pi/XDG configuration directories and a `PATH` containing only Bun, git
and the sync fixture's `touch` utility. Doctor tests cannot discover host
Claude commands or account configuration; tests that need external discovery
provide their own shim and prepend it to `keylessEnv(root).PATH`, with explicit
overrides pointing only at test fixtures. Do not append the host `PATH` to a
doctor fixture.

For parameterized tests with unsafe strings, put a readable label in the test
name and pass the raw value separately. Bun's JUnit reporter can emit both a
raw NUL and `&#0;` when the name contains NUL; standard XML parsers reject that
report even when every test passes (#639). Keep the unsafe value and its
refusal assertion intact. To verify a report, run
`bun run test --reporter=junit --reporter-outfile=/tmp/brain-tests.xml`, then
parse the file with a standard XML parser and inspect its testcase names and
counts.

## Local preflight, import-graph feedback and hosted CI

For stacked PRs, use the immediate parent branch as `--base` on upper layers;
the bottom layer uses `origin/main`. Each layer must meet the same proof and
metadata requirements. See [Stacked pull requests](github.md#stacked-pull-requests)
and [Integration branches](github.md#integration-branches).

```sh
bun run check:pr --base origin/main --plan  # inspect selection only
bun run check:pr --base origin/main         # local preflight and affected fast tests
bun run check:pr --base origin/main --import-graph  # also run import-graph feedback
bun run check:pr --base origin/main --import-graph --import-graph-workers=8
bun run check:pr --base origin/main --full  # optional complete affected local fallback
bun run check:pr --all                      # complete local release/diagnostic inventory
```

Preflight includes committed, staged, unstaged and untracked changes. It runs
lint/leakage, environment documentation, changeset checks and affected fast
invariants. Import-graph feedback is skipped by default; add `--import-graph`
to run isolated local workers through the offline test wrapper. Each worker
uses Bun's own `--changed=<merge-base-sha> --shard=i/N` and seeded timing
costs; their JUnit/timing file union must reconcile exactly. This opt-in queue
needs Linux user/mount namespaces, unprivileged overlayfs with `userxattr`,
Python 3 and real Chrome. The queue builds one fresh tree and gives workers
private overlay views. `--import-graph-workers=N` overrides its
CPU/memory-derived sizing (eight on the measured 32-CPU, 47-GiB host); the
queue CLI accepts `--private-tree` for the ordinary private-build comparison.
Its private report destination is printed, and reports and diagnostics survive
worker removal. See the
[measurement and qualification decision](../decisions/ci-utility.md#isolated-local-import-graph-feedback).
The queue's reviewed weights come from complete attributed hosted observations;
use the [explicit refresh command](ci-timings.md#refresh-reviewed-unit-weights)
to update them.

Ready PR CI supplies authoritative strict types, complete tests for affected
packages and reverse dependencies plus root tests, conditional complete packed
consumer probes, and selected pinned visual/accessibility/pointer,
layout/offline/endurance, editorial and native runtime categories. Global or
unknown tooling/dependency changes expand to complete discovery. Relevant
Claude probes use loopback-only fixtures; real Chrome and required namespaces
may not silently skip. The final `proof` check requires every selected category
to pass. Scheduled/manual exhaustive runs supplement affected PR proof; they do
not replace it.

Drafts stay on cheap gates, plus one job: a PR that adds or modifies a Bun test
file has those files repeated under CPU load
([why](testing.md#changed-tests-repeat-under-load)). Opening/reopening a ready
PR or marking it ready requests affected candidate confirmation of the fast
categories (types, packaging, unit/integration); heavy runtime, browser,
layout, capture and endurance proof runs on the squash's own main run
([hybrid ruling](../decisions/ci-utility.md#hybrid-post-merge-heavy-proof)).
Subsequent pushes run fast feedback only and leave `proof` nonpassing. Convert
to draft and mark ready after the final push to request confirmation again.
Main remains full affected; scheduled/manual proof remains exhaustive.

Record actual head/base, job/attempt IDs, checkout logs and focused local
receipts in the PR. Missing tools, failed/cancelled jobs and unexpected skips
leave proof incomplete. The candidate gate requires the live head/base to match
the tested merge checkout; a base advance requires a new confirmation request,
without inherently requiring a rebase.

`bun scripts/github/collisions.ts --pr <pr>` reports open PRs that collide with yours
(`textual`, `closure`, or `unknown`); `--paths <glob...>` asks the same before
a branch exists.

Merge through the server-side merge workflow, `.github/workflows/merge.yml`
([how](github.md#merging-to-main)). Runs queue one at a time, run main's own
gate code and squash the exact head with an app token. Dispatch a dry run
first; direct `gh pr merge` bypasses the queue and its gates. A green merge run
is not main proof: reconcile the squash's own main jobs separately.

## Sharding, browser pools and offline fault harness

Independent fast test batches and typechecking share a queue with at most two
active processes on one runner. When tuning execution, record file durations
during a required local run:
`bun run test --timings=tmp/bun-test-timings.json --update-timings`. Compare
serial, bounded ordinary-process batches and Bun's native file workers on the
same runtime/resources, with the test preload intact. See
[the CI decision](../decisions/ci-utility.md).

For optional local distribution, `bun run test --balanced-shard=1/3` (then
`2/3` and `3/3`) retains complete discovered-test coverage.
`scripts/test-shards.ts` uses measured file weights, not an allowlist; newly
added tests remain included.

Browser shards use a committed per-project/file timing table, not live CI
artifacts or a fixed allowlist. Unknown specs get a positive one-second weight;
invalid tables fail visibly. Refresh explicitly from one successful CI run
attempt in which every shard of the domain, as configured in `PROOF_SHARDS`
(`scripts/proof-shards.ts`), ran fresh and succeeded:
`bun scripts/refresh-browser-costs.ts <run-id> <attempt> [browser|layout]`.

`bun run test:browser` runs every configured browser project in the pinned
Playwright image. The shared `scripts/visual.mjs` runner defaults to
`--browser.fileParallelism=false`, including the `--inside` path: one file per
project runs at a time, while separate projects still run concurrently
([combined-run investigation #853](https://github.com/schlessera/brain-kit/issues/853)).
To compare CPU-based browser pool defaults during diagnosis, pass
`--browser.fileParallelism=true` at most once.

`bun run test:endurance` runs the separately discovered `.endurance.tsx`
scenarios in the pinned offline browser. `bun run test:inventory` reports
ownership and source assertion locations; see [proof domains](proof-domains.md).

`bun run test:layout` runs the real `ui-react` chat overlay measurements after
`bun run build` in the pinned Playwright image with Docker networking disabled.
Browser layout files use `.layout.tsx`, and the same project runs offline fault
tests named `.offline.tsx`. Their harness lives in
`packages/ui-react/tests/browser/offline/`:

- `audio-fixtures.ts` generates seeded WAVs: 10 s, 95 s and 10 min 5 s.
- `fake-microphone.ts` injects the 10-second WAV and can interrupt the
  microphone or hide the page.
- `fault-network.ts` provides transport drops, auth expiry (`401` and `1008`
  close) and a request/frame spy.
- `indexeddb-faults.ts` simulates a full quota.
- `scene.ts` reloads or terminates a whole page.

`offline-faults.offline.tsx` checks each primitive against today's app; feature
tests should reuse these helpers instead of building their own. The complete
dictation browser fixture has its own `dictation` project (`node
scripts/visual.mjs --project=dictation`).

## Contract checks and API report details

CI runs on GitHub Actions from `.github/workflows/ci.yml`, including the
separate contract gate. Fork pull requests use the same read-only CI and
contract workflows without exposing secrets or persisted credentials; GitHub
may hold a first-time contributor's run until a maintainer approves it. See
[CI and merge](../../.agents/skills/work-issue/references/ci-and-merge.md).

- **Contract gate** (`.github/workflows/contract.yml`, rule in
  `scripts/checks/check-contract-pr.ts`): runs on every PR and on title/label edits.
  A PR touching `docs/integration-contract.md` or any file in
  `docs/integration-contract/` must be titled `CONTRACT: <type>(<scope>): …`
  and carry the `contract` label, and vice versa. Upper stack layers are diffed
  against their declared parent base, never `main`.
- **API report** (`api-report/*.txt`, generated by `scripts/api-report.ts`,
  checked by `tests/api-surface.test.ts`): records every exported name per
  export subpath (`/internal` included) and full public signatures for ordinary
  entry points ([public export boundary](../decisions/public-export-boundary.md)).
  Reachable inferred public/protected properties, unannotated parameters
  (including defaults and constructor parameter properties), and whole-module
  `typeof` references fail the check until annotated explicitly. Run
  `bun run api-report` and inspect the `api-report/` diff before committing
  intentional surface changes.
