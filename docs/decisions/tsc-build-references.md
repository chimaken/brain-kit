# Build-time `"bun"` condition and incremental `tsc -b`

**2026-12-03, maintainer Re-ruling 4 ([epic #5253](https://github.com/schlessera/brain-kit/issues/5253), [#5255](https://github.com/schlessera/brain-kit/issues/5255)).**
It supersedes no record. Before this ruling, the only statement of how
`bun run build` resolves sibling packages was the header comment of
`scripts/build.ts`.

## Decision

- **Keep the dual exports.** Every package keeps its `"bun"` export condition
  pointing at `src/` next to `types`/`default` pointing at `dist/`. Bun runtime,
  tests and development keep reading source, with no build step first.
- **Drop `"bun"` from build configs.** A package's `tsconfig.build.json` sets
  `"customConditions": []`. It reads its siblings through their emitted
  `dist/*.d.ts`, the same surface a consumer sees, instead of compiling their
  `src/` again.
- **Build incrementally with project references.** Build configs are
  `composite` and `incremental` and list their workspace dependencies as
  `references`, so `tsc -b` builds the graph once, in dependency order, and
  skips any project that is up to date.
- **Order.** First break the `ui-sdk` ↔ `ui-kit` cycle, because references
  must form a DAG ([#5254](https://github.com/schlessera/brain-kit/issues/5254),
  landed). Then pilot on `common`, `core` and `ui-sdk` on TypeScript 6.0.3 (this
  record). Then roll out repo-wide and share one CI build artifact across shards
  ([#5257](https://github.com/schlessera/brain-kit/issues/5257)).

## The pilot

The pilot covers eight packages: `common`, `core`, `ui-sdk`, and every
workspace package they reach, which closes the subgraph. Those are `apify`
(joined when [#5294](https://github.com/schlessera/brain-kit/pull/5294) moved
the Apify control plane out of `common`), `geo`, `render-template` and
`scrape`, plus `ui-render-puppeteer`. `core` lists
`ui-render-puppeteer` only as an optional peer, but it imports the package by
literal specifier
(`resolveDocumentRenderer`, `packages/core/src/providers/renderers/puppeteer.ts`),
so its types are part of core's program. `compute-boat` stays out: core reaches it through a
non-literal specifier (`COMPUTE_PACKAGES`, `packages/core/src/lib/registry.ts`),
so no reference is needed.

Each pilot `tsconfig.build.json` adds `composite`, `incremental`,
`"tsBuildInfoFile": "tsconfig.build.tsbuildinfo"`, `"customConditions": []`
and its `references`. Its `include`, `outDir`, `rootDir` and emit options are
unchanged. The 13 other packages keep their configs and still build with
`tsc -p`.

`bun run build` (`executeBuild`, `scripts/build-execution.ts`) changed in three
ways:

1. It builds a composite config with `tsc -b`, so a referenced project builds
   first even when publish order puts it later. Publish order counts only hard
   edges, and it puts `core` before `ui-render-puppeteer`. Under `tsc -p`, core
   would fail because that package's `dist/` does not exist yet.
2. The `--jobs=2` scheduler counts a referenced project as a dependency, so two
   concurrent compilers never emit the same project.
3. It deletes the build info together with `dist/`, and so does `bun run
   clean`. Before the first compile it also deletes the build info of every
   selected package and of every project they reference. Otherwise core's
   `tsc -b` would trust `ui-render-puppeteer`'s previous run before the
   builder reaches that package. The build info sits beside the config,
   outside the published `dist/`, and `.gitignore` covers it.

## Measurements

Host: 16 cores, 30 GB, TypeScript 6.0.3, Bun 1.4.4, one run at a time behind a
shared lock. Wall time and peak RSS are those of the compiler process. Every
`tsc -b` row builds `packages/core/tsconfig.build.json
packages/ui-sdk/tsconfig.build.json`. The ranges cover two runs in each of
three sessions. The first two predate `@schlessera/brain-apify` and cover seven
packages; the third covers all eight.

| Scenario | Wall | Peak RSS |
| --- | --- | --- |
| Today: `tsc -p` per package, the configs at [`9d08dc182`](https://github.com/schlessera/brain-kit/tree/9d08dc182458bd2042d827e301a5c542277f72e7) (7) and [`ad5634394`](https://github.com/schlessera/brain-kit/tree/ad5634394df34524e15ff7a549b4e661b89aedec) (8), the pilot packages in build order, cold | 14.1–14.5 s for 7, 15.0 s for 8 (sum; core 4.3–4.5 s, ui-sdk 5.2–5.3 s) | 1,070–1,079 MiB (ui-sdk) |
| Pilot `tsc -b`, cold (no `dist/`, no build info) | 10.2–11.5 s | 1,195–1,470 MiB |
| Pilot `tsc -b`, nothing changed | 0.08 s | 85–87 MiB |
| Body-only edit in `common` (its `.d.ts` unchanged) | 0.6–0.7 s | 281–303 MiB |
| API edit in `common` (its `.d.ts` changes) | 5.1–5.3 s | 845–854 MiB |
| Body-only edit in `ui-sdk` | 1.2 s | 415–427 MiB |
| `bun run build`, all 20 packages before `apify`, the configs at [`9d08dc182`](https://github.com/schlessera/brain-kit/tree/9d08dc182458bd2042d827e301a5c542277f72e7) | 78.1 s | 1,666 MiB |
| `bun run build`, all 20 packages before `apify`, pilot configs | 78.1 s | 1,653 MiB |
| `bun run build`, all 21 packages, pilot configs with `apify` | 79.5 s | 1,659 MiB |

Today, core's `tsc -p` compiles 78 source files of other packages, and
ui-sdk's compiles 31. Under the pilot both compile none and read 66 and 27
sibling `.d.ts` files instead. A cold `tsc -b --extendedDiagnostics` over the
subgraph reports 3,646 files (3,300 before `apify`), 6.8 s of checking and
1.0 GB of `Memory used` in one process. That is the extra peak RSS: one `tsc -b` holds the programs that
separate processes held one at a time.

To rerun, from the repository root after `bun install`, with GNU `time` or
any tool that reports peak RSS:

```sh
P="common apify geo render-template scrape ui-render-puppeteer core ui-sdk"
B="packages/core/tsconfig.build.json packages/ui-sdk/tsconfig.build.json"
for p in $P; do rm -rf packages/$p/dist packages/$p/tsconfig.build.tsbuildinfo; done
/usr/bin/time -v node_modules/.bin/tsc -b $B                         # cold
/usr/bin/time -v node_modules/.bin/tsc -b $B                         # no-op
C=packages/common/src/safe-path.ts
U=packages/ui-sdk/src/server/bridge-tools/show-block.ts
printf '\n// probe\n' >> $C
/usr/bin/time -v node_modules/.bin/tsc -b --verbose $B               # body edit, common
git checkout -- $C && node_modules/.bin/tsc -b $B
printf '\nexport const pilotProbe = 1;\n' >> $C
/usr/bin/time -v node_modules/.bin/tsc -b --verbose $B               # API edit, common
git checkout -- $C && node_modules/.bin/tsc -b $B
printf '\n// probe\n' >> $U
/usr/bin/time -v node_modules/.bin/tsc -b --verbose $B               # body edit, ui-sdk
git checkout -- $U && node_modules/.bin/tsc -b $B
node_modules/.bin/tsc -b --extendedDiagnostics $B                    # per-project detail
# Today's baseline: check out the packages' tsconfig.build.json at
# ad5634394df34524e15ff7a549b4e661b89aedec for the eight packages, or at
# 9d08dc182458bd2042d827e301a5c542277f72e7 for the seven (drop apify from P),
# e.g. git show <sha>:packages/$p/tsconfig.build.json > packages/$p/tsconfig.build.json,
# delete their dist/, then run `tsc -p` on each in the order above.
```

## Findings

- **Clean on TypeScript 6.0.3.** The closed subgraph builds against emitted
  `.d.ts` with no diagnostics: no TS2883, no TS4023.
- **The emitted JavaScript is byte-identical** to today's build. Eight `.d.ts`
  files in core and ui-sdk differ, and only in the member order inside zod enum
  object types, for example `{ warn: "warn"; off: "off" }`. The types are
  equivalent. Two pilot builds emit identical `dist/`, and `bun run
  check-dist-types` stays clean.
- **Stale build info silently emits nothing.** With `dist/` deleted and the
  build info left behind, both `tsc -p` and `tsc -b` exit 0 without writing a
  file, because the build info still marks the outputs as current. Anything
  that deletes `dist/` has to delete the build info too.
- **`tsc -b` exits 1 on type errors, where `tsc -p` exits 2.** The existing
  builder tests in `tests/build-concurrency.test.ts` pin exit 2, so the builder
  keeps `tsc -p` for non-composite configs.
- **`bun run build` is no faster yet.** The builder still deletes and rebuilds
  every selected package, which is the right default
  ([ci-build-cache-removal.md](ci-build-cache-removal.md)). The incremental
  gain comes from running `tsc -b` over outputs that are kept: a developer
  loop, or a CI artifact built once and shared.
- **Bun is unaffected.** With every pilot package's `dist/` deleted, the scrape
  suite and tests from common, core and ui-sdk run green against `src/`
  through the `"bun"` condition (243 pass).

## Go, with these adjustments for the rollout

Go for the repo-wide rollout. #5257 has to cover the following.

1. **Every package becomes composite with references.** That includes
   `ui-kit`, `ui-react`, `ui-server`, the backends and the modules, so the
   builder can drop `tsc -p` entirely. At that point, update the pinned exit
   code in `tests/build-concurrency.test.ts` from 2 to `tsc -b`'s 1, or keep it
   by design.
2. **References must stay a DAG.** `core` and `compute-boat` still form a
   manifest cycle (optional peers both ways, plus a dev dependency). Keep core's
   import of compute-boat non-literal and unreferenced, or break the cycle
   first. A new literal import of an optional peer needs a reference, as
   `ui-render-puppeteer` did here.
3. **Build info goes wherever `dist/` goes.** Every path that deletes,
   restores or uploads `dist/` (`scripts/clean.ts`, the builder, the CI
   artifact) handles the build info with it. Otherwise `tsc -b` trusts stale
   state.
4. **The checking projects come next.** Tests, stories, `scripts/` and the root
   typecheck need their own configs that reference the package projects. That
   splits the monolithic `bun run typecheck` and its 6 GiB heap into
   per-project programs that run under `tsc -b`.
5. **Share one artifact.** CI builds once with `tsc -b`, uploads `dist/` with
   the build info, and every shard downloads it instead of rebuilding.
   Tarball-consumer probing (`scripts/checks/check-dist-types.ts --root`) stays in
   `pack`.
6. **Watch peak memory.** A single `tsc -b` over all 21 packages holds every
   program it builds. Measure it on the CI runner before you replace
   per-package invocations. If it nears the runner's limit, build in a few
   `tsc -b` invocations along the graph.
