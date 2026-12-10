# The experiment tier does not gate releases

**2026-12-03, maintainer Re-ruling 9 ([epic #5245](https://github.com/schlessera/brain-kit/issues/5245), [#5247](https://github.com/schlessera/brain-kit/issues/5247)).**
Supersedes the release-gate part of [experiment-tier.md](experiment-tier.md)
(its "Decision" bullet on running the tier before publication, and "The release
gate"). Its boundary, discovery and inventory still stand.

## Decision

- **Releases stay ad hoc and lockstep.** No scheduled cadence; all published
  packages keep moving together through the Changesets `fixed` group.
- **`experiments/` no longer blocks `bun run release`.** `scripts/publish.ts`
  reads no experiment receipt. `bun run test:experiments` stays, unchanged,
  as an on-demand run: after changing a harness, or as extra evidence on a
  release candidate. It still records `tmp/experiment-tier-receipt.json` only
  after a complete clean run, naming the tree, lock, inventory and Bun version
  it covered. Nothing requires that receipt.
- **The tag step's tooling is checked before the first publish.** The
  publisher runs `changeset` through the root script with the Bun executing
  it (`changesetArgv`, `scripts/publish.ts`) and refuses before publishing
  anything when `changeset --version` fails there (`assertReleaseTooling`,
  `scripts/publish.ts`).

## Why

- **The tier proves harnesses, not what ships.** Its own record classifies
  every test that protects shipped behaviour, a contract or release tooling as
  product proof. Blocking publication on spend ledgers, scorers and launcher
  arithmetic held a release of product changes hostage to code no user runs.
- **The gate was expensive to satisfy.** About ten minutes on a host with
  `bwrap`, `unshare --net` and permitted user namespaces, rerun after every
  lock refresh, and a copy install when Bun's cache was hard-linked. A
  release-only failure arrived when the fix was least convenient.
- **The `bunx` lookup ran too late.** The publisher looked for a standalone
  `bunx` only after every package was live
  ([before](https://github.com/schlessera/brain-kit/blob/96f52cc68f3af993b33878ee2ffcf62d1f8f083d/scripts/publish.ts)).
  A host without that symlink published the whole set and then stopped,
  leaving the release untagged. Other scripts had already moved to `bun x`
  and `bun run`.

## Consequences

- `tests/release-manifest.test.ts` asserts that nothing `scripts/publish.ts`
  loads reads the experiment tier or its receipt, that the release skill keeps
  the tier out of the release sequence, and that the tooling pre-flight runs
  before the registry probe and the first publish. It runs the pre-flight and
  the tag invocation in a child with no `bunx` on `PATH`.
- `tests/experiment-tier.test.ts` keeps proving the command and its receipt:
  a failing, skipped or partial run records nothing, and a later change to
  the source, lock or inventory makes a receipt stale.
- The release-time citation check in `experiments/decision-citations.test.ts`
  is covered by the release skill's instruction to run
  `bun scripts/checks/check-citations.ts` before versioning, until the symbol-only
  citation check moves into `bun run lint`
  ([#5246](https://github.com/schlessera/brain-kit/issues/5246)).
- A harness regression can now ship in a release. That is the accepted
  trade: it reaches no user, and the next on-demand run finds it.
