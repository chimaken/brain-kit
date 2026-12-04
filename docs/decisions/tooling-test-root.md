# Tooling tests leave product proof, and pruning a redundant test is cheap

**2026-12-03, maintainer Re-ruling 3 ([epic #5253](https://github.com/schlessera/brain-kit/issues/5253), [#5258](https://github.com/schlessera/brain-kit/issues/5258)).**
Supersedes the removal rule of [test-health.md](test-health.md) ("What the
gate refuses": a declared removal "still needs its obligation map and a killed
mutation on the test that keeps the assertion") for every removal except the
two kinds named below. The rest of that record still stands.

## Decision

- **Tests of the tooling have their own root, `scripts/tests/`.** A test moves
  there when its subject is a script under `scripts/` or a workflow under
  `.github/`, exercised on fixtures or on inputs the tooling owns (scripts,
  workflows, cost tables, root configuration). A test stays in root `tests/`
  when it runs product package code, or asserts a repository-wide invariant
  that a package or documentation change can break: leakage, the contract and
  API surface, the seam list, the release manifest, labels, citations,
  environment parity, dependency edges, documentation paths, bin modes, the
  lockfile and typecheck coverage. The shared helpers in `tests/helpers/` and
  their own tests stay with them. When the subject is unclear, the test stays.
- **The tooling root runs when the tooling changes.** A global plan, which any
  change under `scripts/`, `tests/` or `.github/workflows/`, a root manifest,
  lockfile or configuration file, or an unknown root selects, runs it in full,
  and so does a bare `bun run test`. A plan for package changes leaves it out:
  neither the package floor, the reverse reference closure over `tests/` nor
  the import graph looks there. The fast tooling tests a plan names on its own
  (for a change under `docs/decisions/`, `api-report/` or `template/`) still
  run. A changed tooling test qualifies for the leaf shortcut and repeats
  under load like any other changed test. The root carries the repository's
  test preload in its own `bunfig.toml`, as every package does.
  `TOOLING_ROOT` (`scripts/test-shards.ts`) names it once.
- **The skill tooling tier is unchanged.** `scripts/skill-tests/` still runs
  only through `bun run test:skills` and gates nothing.
- **Pruning or consolidating a redundant test needs a coverage
  justification.** A `remove`, `merge` or `move-tier` finding names the
  retained tests that cover what goes, in a sentence or two
  (`evidence.coverage`). The per-assertion obligation map and the killed
  mutation are no longer required for it. The accounting that pairs every
  disappeared test with one declared removal stays: it is cheap and it is what
  catches an accidental loss.
- **Strict proof stays where a gap is dangerous.** The finding says what the
  removed test guards (`evidence.guards`): `none`, `security` or
  `containment`. A security guard or a containment boundary keeps the old
  requirement, an obligation map and a killed mutation on the retained owner.
  A new or strengthened invariant keeps its mutation receipt, as before.
- **No line-count ceiling.** Test size is not capped by a ratio to source.

## Why

- **Most of root `tests/` tested the tooling.** At
  [`e9c58ffa`](https://github.com/schlessera/brain-kit/tree/e9c58ffa5cd4c62ff12cf5cdf63d21affa5046af)
  123 of the 231 test files in root `tests/`, 22,613 of 37,657 lines, had a
  script or a workflow as their subject. Root `tests/` accompanies every
  package change's unit proof, through the reverse reference closure and the
  default inventory, so a broken planner test could block a fix to a module,
  and every package PR paid for tests that its change could not affect.
  [test-health.md](test-health.md) had already ruled that the tooling's tests
  must not gate product work; only the skill scripts had followed it.
- **Removal cost more than addition.** Removing a test needed a claim map and
  a mutation run per removed case, while adding one needed neither. The issue
counted, in the
  968 commits before it, 346 `test:` commits against 136 `feat:`
  and 180 `fix:`. Duplicated and implementation-coupled tests accumulated
  because consolidating them was the most expensive change in the audit.
- **The expensive proof protects little for an ordinary duplicate.** When a
  retained test already makes the claim, the mutation run proves what the
  justification states. Where a missed claim is a security or containment
  hole, the run is worth its cost, so it stays there.

## Alternatives rejected

- **`tests/tooling/` inside the product root.** Every walker of `tests/` (Bun's
  directory roots, the consumer closure, the default inventory, the cost
  table) would have needed an exclusion, and a missed one would have put the
  tooling back into product proof silently.
- **Folding the tooling tests into `scripts/skill-tests/`.** That tier gates
  nothing. A change to the CI planner or a workflow must still be proved
  before it merges.
- **A numeric ratio of test lines to source lines.** Rejected by the
  maintainer: it would punish thorough tests of small, dangerous code.
- **Mutation proof for every removal.** It is the ratchet this ruling removes.

## Things to know before changing it

- A product change that breaks a tooling test is found by the next global
  run, not by the product PR. That is the price of the boundary; a test that a
  product change can break belongs in `tests/` instead.
- The rule is enforced by `validateWorksheet` (`scripts/test-health/worksheet.ts`)
  through `requiredEvidence` (`scripts/test-health/catalog.ts`); the skill's
  references describe the same evidence.
