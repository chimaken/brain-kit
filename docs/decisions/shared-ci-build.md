# One workspace build per CI run

**2026-12-04, rollout of maintainer Re-ruling 4 ([epic #5253](https://github.com/schlessera/brain-kit/issues/5253), [#5257](https://github.com/schlessera/brain-kit/issues/5257)).**
It implements item 5 of "Go, with these adjustments for the rollout" in
[tsc-build-references.md](tsc-build-references.md) and supersedes one sentence
of [ci-utility.md](ci-utility.md): after cheap gates, packaging, browser
shards, layout shards and the endurance job no longer start independently of
each other; they wait for one shared build.

## Decision

- **One `build` job compiles every package once.** It needs only the metadata
  job, runs whenever `pack`, `browser`, `layout`, `endurance` or
  `browser_determinism` is selected, runs `bun run build --jobs=2`, and packs
  each package's `dist/` with its `tsconfig.build.tsbuildinfo` into
  `tmp/workspace-build.tar` (`pack`, `scripts/workspace-build-artifact.ts`).
- **The archive is an unzipped tar.** `actions/upload-artifact@v7` with
  `archive: false` and `actions/download-artifact@v8` move the file as is, so
  the executable bins keep their modes and the build info travels with
  `dist/` (rollout item 3).
- **The five categories unpack it instead of building.** Each needs
  `[changeset, build]` and runs only when the build passed. `pack` unpacks it
  in its own step; the others pass it to `scripts/ci-proof.ts` through
  `BRAIN_WORKSPACE_BUILD`, which replaces the "workspace build for real
  browser checks" command with "shared workspace build for real browser
  checks". `check-dist-types.ts --root` still runs in `pack`.
- **Unpacking fails closed.** `unpack` refuses an archive built from another
  commit or tree, a package set that differs from the checkout's manifests, a
  checkout that already has build output, and a package whose `dist/`, build
  info or bins are missing afterwards. Nothing falls back to an unchecked tree.
- **A failed build is a failed category.** The consumers are skipped, so the
  proof aggregate refuses every selected one, and the red-main coordinator
  records a failed `build` job as a `pack` failure, which blocks merges as the
  pack job's own build did before (`jobCategory`,
  `scripts/red-main/red-main-coordinator.ts`).
- **The workflow guard owns the shape.** `scripts/checks/check-ci-workflows.ts`
  refuses a consumer that builds again, skips the download or the unpack, or
  ignores the build's result, and a build job that misses a consumer or zips
  the archive. Draft heavy feedback generates the same `build` job.

## Why

Before, every job that ran built packages compiled all 22 of them itself:
`pack` and seven browser, layout and endurance shards, each with
`bun run build --jobs=2`. Measured on GitHub's `ubuntu-24.04` runners, on main
run [47270912610](https://github.com/schlessera/brain-kit/actions/runs/47270912610)
(`d313f763`, every package already a `tsc -b` project) against the branch
dispatch [47282645204](https://github.com/schlessera/brain-kit/actions/runs/47282645204)
(the same browser, layout and endurance selection):

| Job | Build before | Before: job | Shared build after | After: job |
| --- | --- | --- | --- | --- |
| `build` (new) | — | — | 97.9 s compile, peak RSS 1,024 MB, 46 MB archive | 116 s |
| `pack` | 57 s | 131 s | 6.3 s download, 0.1 s unpack | 85 s |
| `browser` 1–3 | 68.0, 70.8, 99.4 s | 528, 456, 519 s | 3.6 s download, 0.09–0.10 s unpack | 457, 388, 323 s |
| `layout` 1–3 | 73.3, 71.2, 57.3 s | 773, 654, 681 s | 0.20–0.25 s unpack | 707, 654, 793 s |
| `endurance` | 70.6 s | 735 s | 0.19 s unpack | 678 s |

- **Runner time falls.** Eight compiles of 57–99 s become one of 98 s and
  eight downloads of a few seconds: about seven runner-minutes less per run.
- **Wall time of these jobs does not fall.** They now start after the build
  job, about two minutes later, and their own time drops by about the build
  it no longer runs, so the last of them finished 15:12 after the build
  started against 12:53 after they started before (one layout shard ran
  slower). A full run's wall time is set by the unit shards, which this does
  not touch.
- **Peak memory is far from the runner's limit** (rollout item 6): the whole
  `bun run build --jobs=2` peaked at 1,024 MB on a 16 GB runner.
- **Unpacking cannot hide a stale or partial build.** The archive names the
  commit and tree it was built from, and every consumer checks it against its
  own checkout before any proof runs.

## Not done here

- **`bun run build` still compiles each package in its own `tsc -b`.** A cold
  `tsc -b tsconfig.build.json` over the root solution takes about half as long
  on the developer host, but the build receipt that runtime test runs verify
  attests one compiler child per package (`completedBuild`,
  `scripts/test-invocation.ts`), and whether `bun run build` should become
  incremental awaits the ruling requested on #5257.
- **Unit shards keep their prepared overlay builds**
  ([#5178](https://github.com/schlessera/brain-kit/issues/5178)); they build
  a different tree per worker and are outside #5257.
