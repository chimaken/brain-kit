# Mechanical code formatting (`oxfmt`)

Recorded from the 2026-12-02 maintainer ruling on [#5137](https://github.com/schlessera/brain-kit/issues/5137).

## Context

The repository enforces correctness with `oxlint` (`.oxlintrc.json`) and bespoke
AST lint gates (`scripts/lint.ts`), but had no mechanical source-code formatter.
Several security-critical and high-churn files accumulated dense 200–700
character single-line multi-statement expressions without operator spacing (for
example `packages/ui-server/src/governance/safety-store.ts`,
`packages/ui-server/src/brain/turn-journal.ts`, and
`packages/ui-sdk/src/server/egress-proxy.ts`), making audits and reviews harder
to read accurately.

A mechanical reformat carries three concrete repository costs:

1. **Documentation citations.** Reformatting shifts line numbers in cited files,
   which `bun scripts/check-citations.ts` and `experiments/decision-citations.test.ts`
   verify at release.
2. **Merge conflict churn.** Reformatting the entire repository in one PR
   conflicts with open PRs and stacked branches across unrelated packages.
3. **`git blame` noise.** Bulk formatting hides the substantive commit behind
   security-sensitive lines unless `.git-blame-ignore-revs` is maintained.

## Decision

Adopt **`oxfmt`** via a **staged directory rollout (Option B)** enforced by
`scripts/check-oxfmt.ts` (`OXFMT_SCOPE`, `scripts/check-oxfmt.ts:22`), wired
into `bun run lint` (`LINTS`, `scripts/lint.ts:14-33`):

- **Configuration (`.oxfmtrc.json`).** Explicit `oxfmt` defaults (`printWidth:
  100`, `tabWidth: 2`, `useTabs: false`, `semi: true`, `singleQuote: false`,
  `trailingComma: "all"`, `arrowParens: "always"`, `bracketSpacing: true`,
  `endOfLine: "lf"`, `insertFinalNewline: true`), with `sortPackageJson: false`
  so manifest key ordering stays intentional and `ignorePatterns` matching
  `.oxlintrc.json` (`**/dist/**`, `**/node_modules/**`, `**/fixtures/**`).
- **Rollout boundary.** Stage 1 started with the three highest-risk security/runtime
  directories: `packages/ui-server/src/governance/`,
  `packages/ui-server/src/brain/`, and `packages/ui-sdk/src/server/`. The
  first Stage 2 batch extends the gate to every workspace's `src/` directory.
  Size subsequent batches to fit the repeated-run proof limits.
- **Tree-derived gate.** Like `scripts/check-oxlint.ts`, the gate reads its
  candidate files from `listTree` (`oxfmtFiles`, `scripts/check-oxfmt.ts:48-61`)
  rather than the formatter's own directory walk, invokes the pinned workspace
  binary via `bun x oxfmt --config <root>/.oxfmtrc.json --disable-nested-config`
  in bounded argument batches. An explicit empty ignore path keeps local
  formatter ignore files from overriding the tree selection. The gate names
  the config's three exemptions for generated output, dependencies, and
  fixtures. An empty scope fails the check (`runOxfmt`, `scripts/check-oxfmt.ts:79-123`).
- **Two-pass write convergence.** On `oxfmt@0.81.0`, four densely packed Stage 1
  files (`packages/ui-sdk/src/server/backend.ts`,
  `packages/ui-server/src/brain/compute-host.ts`,
  `packages/ui-server/src/brain/turn-journal.ts`, and
  `packages/ui-server/src/brain/writer-gate.ts`) required two `--write` passes
  to stabilize. `bun run format` (`runOxfmt(..., "write")`) verifies with a
  silent `--check` after pass 1 and runs one stabilizing pass if needed so a
  single invocation always leaves `bun run format:check` green.
- **Citation synchronization.** Every bulk-formatting stage updates all
  shifted `docs/` citations (and source-comment citations) targeting its
  formatted directories in the same PR, preserving anchors and never
  re-pointing pre-existing missing symbols to unrelated code.
- **`.git-blame-ignore-revs` maintenance.** Because pull requests squash-merge
  onto `main`, a bulk-format PR's final 40-character squash SHA does not exist
  until after merge. Each stage records the previous stage's squash commit SHA
  (or appends its own in an immediate follow-up) in `.git-blame-ignore-revs`,
  which GitHub reads automatically and contributors opt into locally with
  `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## Alternatives rejected

- **Option A (New or touched files only):** Avoids upfront citation churn, but
  leaves the densest security-critical files unformatted indefinitely until
  touched by a feature or bugfix PR — mixing noisy formatting diffs into
  substantive security changes where clean blame and minimal diffs matter most.
- **Option C (No mechanical formatter):** Relies on review norms alone, which
  already permitted 500–700 character single-line multi-statement functions to
  accumulate in `governance/` and `brain/`.
- **Adding style rules to `.oxlintrc.json`:** `.oxlintrc.json` is intentionally
  curated to correctness rules only; formatting belongs in a dedicated
  mechanical formatter rather than lint rules.
