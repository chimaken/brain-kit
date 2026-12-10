# Contributing

brain-kit is maintained by one person. Contributions are welcome; expectations
are calibrated accordingly — reviews may take days, and scope is guarded
deliberately.

**Start at the [issues](https://github.com/schlessera/brain-kit/issues).**
Everything planned is there, at the size it gets worked;
[`docs/process/github.md`](docs/process/github.md) explains what the labels and
milestones mean and what the lifecycle is. `good first issue` and `help wanted`
mean what they say.

Before proposing something structural, read "What binds future work" in
[ROADMAP.md](ROADMAP.md) and the relevant record in
[`docs/decisions/`](docs/decisions/README.md) — several things that look like
obvious improvements were considered and rejected for reasons written down
there. Open a
[discussion](https://github.com/schlessera/brain-kit/discussions) rather than an
issue when you are not sure.

## Prerequisites

- [Bun](https://bun.sh) ≥ 1.3.5 for consumers (`brain doctor` warns below 1.3.5,
  citing CVE-2026-24910); **Bun ≥ 1.4.0** to run this repository's test suite
  (CI pins `1.4.2`; see [#1043](https://github.com/schlessera/brain-kit/issues/1043)).
- Optional local tooling for heavy proof categories (ordinary PRs do not need
  these locally — hosted CI runs them):
  - **Chrome / Chromium** for `packages/ui-render-puppeteer/tests/runtime.test.ts`
    (without it, local runs print a skip banner; CI sets `BRAIN_REQUIRE_CHROME=1`).
  - **Docker** for pinned offline Playwright browser, layout and endurance proof.
  - **Linux with `flock`, `bubblewrap`, `unshare`, `ip` and user/network
    namespaces** for coordinated builds and full runtime/sandbox proofs.
  - **Node ≥ 24** for packed-consumer checks.

## Running the code

```sh
bun install
bun run test                      # all packages — NOT bare `bun test`
bun run test packages/scrape      # narrow to specific paths; flags pass through
bun run typecheck                 # partitioned strict tsc -b (under node_modules/.cache)
bun run lint                      # oxlint, oxfmt, leakage, citations and repo AST gates
bun run build                     # incremental package build (needed for node_modules/.bin/brain)
bun run check:pr --base origin/main  # local preflight + affected fast tests
```

Use `bun run test`, not bare `bun test`: the wrapper supplies `--timeout 30000`
(the CLI tests spawn real `brain` processes and exceed Bun's 5s default) and
loads the offline network guard (`bunfig.toml`). Tests and typecheck run from
live TypeScript source; run `bun run build` before invoking
`node_modules/.bin/brain` directly (or run `bun packages/core/src/cli/brain.ts`).

Tests must stay keyless and deterministic: integration tests run against
`packages/core/fixtures/corpus/` with FTS-only search. Never add a test that
needs an API key or external network access.

Other suites:

- `bun run test:browser`, `bun run test:layout`, `bun run test:endurance` —
  Playwright visual, layout, offline-fault and endurance suites in the pinned
  offline container.
- `bun run test:experiments` — on-demand measurement/eval harness tests under
  `experiments/` (excluded from default CI and releases).

For workspace build locks, incremental build fingerprints, diagnostic installs,
`--import-graph` feedback, hosted CI cadence, sharding, browser pools and
merging via `.github/workflows/merge.yml`, see
[CI, workspace leases and local proof mechanics](docs/process/ci-and-local-proof.md).

## The rules that will get a PR merged

1. **Contract changes** (CLI `--json` shapes, MCP tool names/schemas, db
   `schema_version`, frontmatter semantics): update the index or relevant
   component under `docs/integration-contract/` in the same commit and prefix
   the PR title/commit with `CONTRACT:`. Additive changes ship in a minor; a
   breaking change needs a maintainer ruling on its issue first. See
   [Contract checks](#contract-checks).
2. **No new seams.** Extension interfaces exist only where a second
   implementation is plausible within a year. The explicitly-not-pluggable list
   in [README.md](README.md) and
   [`docs/extending/README.md`](docs/extending/README.md) is final.
3. **Contributing a provider** (the intended extension path, ≤3 steps):
   implement the typed interface (`defineConfig` accepts your value directly),
   test it keylessly against the seam's contract suite (`runBackendContract`
   from `@schlessera/brain-ui-sdk/testing`, or the four core contract suites in
   `@schlessera/brain/testing`), and optionally publish as
   `brain-<kind>-<vendor>` under your own npm scope. Promotion to a built-in
   follows
   [`docs/extending/README.md`](docs/extending/README.md#promoting-a-community-provider-to-a-built-in).
4. **Modules** own content domains (types, skills, one CLI namespace) — see
   `docs/extending/`. Run `brain module lint` before submitting.
5. **No personal data** anywhere in the tree — the CI leakage gate covers every
   file; use the Odysseus world in
   [the corpus decision](docs/decisions/example-corpus.md).
6. **No raw control or invisible characters** — spell them as escape sequences
   (`bun run lint` enforces this).
7. **Frontmatter, env and export boundaries** — parse frontmatter only through
   `parseFrontmatter` from `@schlessera/brain-common/internal/frontmatter`
   ([why](docs/decisions/frontmatter-parsing.md)), read `process.env` through
   each package's env chokepoint, and drop unused or test-only `export`s
   flagged by `scripts/checks/check-unused-exports.ts` (all enforced by `bun run lint`).
8. **Lockstep changesets and release milestones** — all 22 `@schlessera/brain-*`
   packages version in lockstep as one Changesets `fixed` group. Add a short
   changeset (`bun run changeset`) for any user-visible change, and make sure
   the PR and each issue it completes or advances carry a release milestone
   ([Milestones](docs/process/github.md#milestones)).

## Contract checks

Two automated checks catch machine-surface changes before they ship:

- **The contract gate** (`.github/workflows/contract.yml`,
  `scripts/checks/check-contract-pr.ts`): a PR touching `docs/integration-contract.md`
  or `docs/integration-contract/` must be titled `CONTRACT: <type>(<scope>): …`
  and carry the `contract` label (and vice versa).
- **The API report** (`api-report/*.txt`, generated by `scripts/api-report.ts`
  and asserted by `tests/api-surface.test.ts`): records every exported name per
  subpath and full public signatures for public entry points
  ([public export boundary](docs/decisions/public-export-boundary.md)). Run
  `bun run api-report` and review the diff under `api-report/` whenever you
  intentionally change a public export.

Full details live in
[CI, workspace leases and local proof mechanics](docs/process/ci-and-local-proof.md#contract-checks-and-api-report-details).

## Releasing

`bun run version` (Changesets + lockfile refresh), then the post-version build,
typecheck and tests, then `bun run release`. The full checklist lives in
`.agents/skills/release/SKILL.md`.

Key release invariants (enforced by `tests/release-manifest.test.ts` and
`scripts/publish.ts`):

- **Experiment tier decoupled:** `experiments/` tests prove harnesses, not
  shipped code, so they do not gate `bun run release`
  ([Re-ruling 9](docs/decisions/experiment-release-decoupling.md)). Run
  `bun run test:experiments` on demand.
- **Lockfile refresh is mandatory:** `bun run version` chains
  `rm -f bun.lock && bun install` after `changeset version` so `workspace:*`
  pins refresh; `scripts/publish.ts` refuses to publish if pins are stale.
- **Peer-dependent major guards:** `.changeset/config.json` keeps
  `onlyUpdatePeerDependentsWhenOutOfRange: true`, and
  `@schlessera/brain-ui-server`'s optional peer dependency on
  `@schlessera/brain-backend-pi` uses `*` (not `workspace:*`) so lockstep
  releases stay minor/patch rather than triggering an accidental `1.0.0` major.

## What not to send

Framework rewrites, storage backends, editor plugins, "AI-generated
improvement" sweeps without a driving use case, or features that require a
daemon. Open a discussion first when unsure.
