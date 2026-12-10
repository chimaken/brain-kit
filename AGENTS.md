# AGENTS.md — Working in this repo

brain-kit: a file-first personal knowledge base that a coding agent operates.

## Read first

1. [README.md](README.md) — what this is and how the packages fit together.
2. [ROADMAP.md](ROADMAP.md) — current state and the decisions that bind new
   work. Read "What binds future work" before proposing anything structural.
3. [docs/process/github.md](docs/process/github.md) — where work lives, what
   labels and milestones mean, and what to do before coding against an issue.
4. [CONTRIBUTING.md](CONTRIBUTING.md) — how to run things and what gets merged.
5. The doc for whatever you touch under [docs/](docs/README.md), and the
   decision record for it under [docs/decisions/](docs/decisions/README.md).

## The five repositories

**The open-source project** — three public repositories, meant for strangers:

| Repo | What it is |
| --- | --- |
| `schlessera/brain-kit` | This repo. The engine: the `@schlessera/brain-*` packages that everything else runs on. |
| `schlessera/brain-template` | The starting point for your own second-brain repo. |
| `schlessera/brain-hosting-template` | The starting point for your own hosted PWA that manages your second-brain repo remotely, powered by brain-kit. |

**One person's instance** — two private repositories, never part of the
open-source project:

| Repo | What it is |
| --- | --- |
| `schlessera/brain` | The maintainer's own second brain. All of their personal data. Strictly private. |
| `schlessera/brain-ui` | The maintainer's own hosted PWA, built from brain-kit. |

`brain` is one instance of `brain-template`, and `brain-ui` is one instance
of `brain-hosting-template`. Dependencies run one way only: the private
instances consume the public project, and the public project never depends
on, links to or describes them.

- The public project board and every planning tool cover the three public
  repositories and nothing else. The private instance has its own private
  board. A private issue may name a public blocker (`Blocked by
  schlessera/brain-kit#42`); a public issue never names a private one.
- Nothing from `brain` or `brain-ui` may appear in a public repository. That
  covers content, deployment details, hostnames, and issue or PR references.
- An issue about the instance (its host, its data, an incident on it) is
  filed in `brain-ui` or `brain`. It never goes on the public board.

## Hard rules

- **No personal data anywhere in the tree.** No real names, client names, or
  personal infrastructure (IPs, domains, tailnets, deploy identifiers).
  Two scoped exceptions: a file named `LICENSE` may carry the copyright
  lines its licence requires, including a third party's notice reproduced
  verbatim, and a link to a public open-source project may contain its
  owner's handle ([ruling 8](docs/decisions/module-renderers.md#8-upstream-attribution-lives-in-the-modules-licence)).
  Odysseus is the sole fictional example world for fixtures, CLI/MCP
  demonstrations, renderer examples, docs, skills, onboarding, UI stories,
  screenshots and website assets: ancient problems with modern organisational
  tools, the established cast and the pinned `2026-07-12` date. Core and UI fixtures may differ technically
  but share the world and canonical facts
  ([the corpus decision](docs/decisions/example-corpus.md), superseding D18/D19).
  CI's leakage gate covers the whole tree, with no exempt directories.
- **Contract stability.** The CLI `--json` shapes, MCP tool names and schemas,
  `schema_version`, and frontmatter semantics are the compatibility contract
  (`docs/integration-contract.md`). Changing one means updating that index or its
  relevant component in the same commit and prefixing the commit `CONTRACT:`. An additive change ships in
  a minor; a breaking one also needs a maintainer ruling on its issue first —
  the doc's header says exactly which is which.
- **No new seams.** Extension interfaces exist only where a second
  implementation is plausible within a year. The not-pluggable list in
  `docs/extending/README.md` is final.
- **Markdown is the source of truth; `brain.db` is disposable.** `brain index
  --force` regenerates everything. Never design anything that writes `brain.db`
  as authoritative state.
- **Provider history is append-only.** Within a session, the tools, the system
  prompt and every earlier message sent to a model provider stay byte-identical
  from turn to turn; brain-kit only adds new content at the end. Budgets,
  journals, receipts, labels and display data stay in internal storage and
  never enter the provider-facing conversation. Adding to the history costs
  input tokens on every later turn; changing it disables the provider's cache
  and multiplies the cost. Anything on a turn's path runs the keyless guard
  ([the rule and the guard](docs/decisions/provider-history.md)).
- **Planned work lives in the issue tracker, not in a markdown file.** Do not
  add a status field, a unit checklist or a progress log to a document in this
  repo ([why](docs/plans/README.md#what-does-not-live-here)).
  `docs/decisions/` records why; `docs/plans/` holds design for work that is
  not built; GitHub holds everything that is open.
- **Fail closed, proportionately.** A security or integrity guard restricts the
  narrowest thing whose state is uncertain (a turn, a chat, a record, one
  backend), runs restricted before it refuses, recovers by itself whenever
  recovery needs no judgment, boots past a recoverable historical record, and
  records its cause durably where the owner can see it. An unknown never
  becomes clean; one local failure never makes the whole host unusable until a
  restart or a hand-run script. A PR that adds or changes a guard answers the
  checklist in [the rule](docs/decisions/proportionate-containment.md#checklist-for-a-new-or-changed-guard).
- **Nothing that describes a real deployment goes in this repo.** Image layout,
  hosts, proxies, operator runbooks and production incidents belong in the
  private `brain-ui` repo, which is one person's running installation rather
  than a product. This one is public. What a *self-hoster* would need belongs
  in `brain-hosting-template`, written for a stranger.
- **Skills orchestrate, the CLI executes.** Deterministic logic belongs in a
  `brain` subcommand with `--json` output; SKILL.md files hold interview logic
  and judgment only.
- **Verify technical claims against the source** — the npm registry, upstream
  docs, the installed package — before building on them. Do not carry a version
  number or an API shape from memory.

## Conventions

- Runtime: Bun (`bun:sqlite`, `Bun.spawn`, `Bun.Glob`). TypeScript throughout.
  Tests: `bun run test` (the script supplies `--timeout 30000`; bare `bun test`
  fakes timeout failures). Typecheck: `tsc --noEmit`.
- Monorepo: Bun workspaces under `packages/`; all `@schlessera/brain-*`
  packages version in lockstep.
- Packages ship both `src/` and a built `dist/` behind conditional exports —
  `bun` resolves source, `types`/`default` resolve the build. Never force a
  condition in a consumer; all three outputs come from the same source.
- No raw control or invisible characters in source — spell them as escape
  sequences. Raw NULs hide files from search; trimming corrupts zero-width
  delimiters. `bun run lint` enforces this locally and in CI.
- Parse frontmatter with `parseFrontmatter` from
  `@schlessera/brain-common/internal/frontmatter`, never with gray-matter
  directly, which shares one cached object between byte-identical documents.
  `bun run lint` refuses a direct import
  ([docs/decisions/frontmatter-parsing.md](docs/decisions/frontmatter-parsing.md)).
- Config-driven taxonomy: document types are runtime-validated strings (zod),
  not compile-time unions.
- Modules own content domains (types, skills, one CLI namespace) and are
  declared with `defineModule({ name, configSchema, setup })`. Run
  `brain module lint` before submitting one.
- Cite code from docs and source comments by symbol and path, never by line:
  (`enforcementHook`, `packages/ui-backend-claude/src/permission-hooks.ts`).
  `bun run lint` checks every citation under `docs/` on every PR: the file must
  exist and contain the anchor, and a `path:line` into a live file fails
  (`bun scripts/checks/check-citations.ts --write` converts one whose anchor is still
  there). Historical evidence is a GitHub permalink pinned to a full
  40-character commit SHA. The rules are in
  [docs/decisions/README.md](docs/decisions/README.md#citing-code)
  ([Re-ruling 1](docs/decisions/symbol-citations.md)).
- A decision record is one ruling in one short file (about 200 lines), never
  edited after it merges; supersede it with a new file. Umbrella records such
  as `docs/decisions/governed-writable-workers.md` are frozen archives that take
  no new sections, and current behaviour belongs in living specs and the
  current-state integration contract
  ([Re-ruling 2](docs/decisions/short-immutable-records.md)).

## Testing expectations

[Full testing rules and incident context](docs/process/testing.md). How to
write one, and which kind of test proves which claim:
[docs/process/test-authoring.md](docs/process/test-authoring.md).

- Every library keeps or gains unit tests; contract tests assert the `--json`
  envelopes. Integration tests run against `packages/core/fixtures/corpus/` —
  keyless, deterministic; its retrieval goldens make any ranking change a
  reviewed diff. Never add a test that needs an API key or the network.
- The test preload (root/package `bunfig.toml`, `scripts/test.ts`) refuses
  non-loopback network and real curl, recording every attempt. Install mocks
  after it and restore them in teardown; new workspaces carry the same test
  config; callers assert child exit codes. What it does not instrument needs
  an explicitly offline harness, not a claim of sandboxing.
- Predicate-only unit tests are not proof for anything with a runtime. Run
  real browser tests with command-scoped sandbox escalation when the sandbox
  blocks them — never skip them or disable the guards. Tests replacing
  browser globals restore complete property descriptors. Test doubles replace
  the lowest shared request method.
- A green test is evidence only if it could have been red. Prove it with a
  mutation: break the guard, watch the named test fail on the expected
  assertion, restore, and record both in the PR. A failing-first receipt must
  fail for the reason claimed — a module-load error is not one.
- A test watchdog (a timeout that stops a hang and cleans up) is a catch-all
  for the worst case: size it well above normal duration, write an in-test one
  as `watchdogMs(n)`, and raise it when it trips on a slow run. A product
  timing (a time the product promises) is proof: assert it on measured or
  controlled time and never loosen it to get green
  ([how to tell them apart](docs/process/testing.md#watchdogs-and-product-timings)).
- A review finding is one instance of a bug class: grep the diff and its file
  for every other instance before calling it closed.
- Before opening or marking a PR ready, run `bun run check:pr --base
  origin/main` (use the immediate parent ref for an upper stack layer;
  [stack rules](docs/process/github.md#stacked-pull-requests)) and keep focused
  failing-first/mutation receipts. Default preflight runs lint/leakage, environment
  documentation, changeset checks and affected fast invariants; import-graph
  feedback is opt-in with `--import-graph`. Explicit ready-candidate CI supplies complete
  affected fast proof (types, packaging, unit/integration); heavy runtime, browser, layout,
  capture and endurance proof runs on the squash's own main run
  ([hybrid ruling](docs/decisions/ci-utility.md#hybrid-post-merge-heavy-proof)).
  A PR touching none of `ui-react`, `ui-kit`, `ui-server` or `core` under `packages/` may take
  the [fast lane](docs/decisions/ci-utility.md#fast-lane-outside-the-core-packages)
  instead of ready confirmation. A PR touching any of them needs a
  [recorded independent review](docs/decisions/ci-utility.md#recorded-independent-review-of-core-package-prs)
  before the merge workflow (`.github/workflows/merge.yml`) will merge it.
  Subsequent pushes need a new confirmation request; every selected job must pass, and
  missing, cancelled or unexpectedly skipped jobs are not green. Policy:
  [the CI decision](docs/decisions/ci-utility.md) and
  [the PR proof rules](docs/process/testing.md#required-proof-for-a-pr).

## CI

GitHub Actions is the only CI provider, forks included; do not restore Depot
or fallback copies. Preserve workflow gates, versions, the pinned offline browser
image and artifacts ([policy](docs/process/testing.md#github-actions-ci)).
Green is a claim about the current SHA; absent or approval-held checks are not green.
Verify the squash on main and never push to a merged branch; follow
[CI and merge](.agents/skills/work-issue/references/ci-and-merge.md).

## Releasing

**Load the [`release` skill](.agents/skills/release/SKILL.md) before versioning,
publishing or changing what a release ships.** Its checklist covers lockfile
refresh, version changeset review and manifest-derived package inventories,
enforced by `tests/release-manifest.test.ts`. Releases stay ad hoc and
lockstep; the `experiments/` tier runs on demand and does not gate
`bun run release` ([Re-ruling 9](docs/decisions/experiment-release-decoupling.md)).
The final `bun run release` needs interactive auth and runs from a human's
terminal.

## Working through GitHub

**Load the [`github` skill](.agents/skills/github/SKILL.md) before tracker work.**
It implements [docs/process/github.md](docs/process/github.md): labels, milestones,
the board, lifecycle and issue routing.

- Before writing code against an issue, read it and its epic, check it
  against "What binds future work" in [ROADMAP.md](ROADMAP.md) and the
  relevant [decision record](docs/decisions/README.md), and **verify that its
  `file:line` citations still point at what it claims**.
- **Every merge needs a release milestone** on the PR and each issue it
  completes or advances, read back before merge and after closure
  ([the milestone agreement](docs/process/github.md#milestones)).
- **A blocker must have at least the priority of every issue it blocks.**
  Raise a lower-priority or unsorted blocker to the highest priority among
  those issues; never lower the blocked issue to make them match. For example,
  a `priority: p3` issue blocking a `priority: p1` issue becomes `priority: p1`.
  Apply this through the full dependency chain whenever dependencies or
  priorities change.
- brain-kit owns behaviour; the templates own what a user generates;
  anything describing a real deployment goes to `brain-ui`. Run an issue body
  through the same gate as the tree before filing it.
- **Work found mid-session gets filed, not fixed and not forgotten** — and an
  issue with no acceptance criteria is a note, so do not label it
  `agent-ready`.

## Repo-local skills

In `.agents/skills/`, symlinked into `.claude/skills/`.

| Skill | Load it before |
| --- | --- |
| `release` | Versioning, publishing, or changing what a release ships. |
| `github` | Filing, triaging, picking up or closing work in either tracker. |
| `gh-stack` | Creating or working in stacked branches/PRs, including rebasing, submitting and merging a stack. Apply the [project stack rules](docs/process/github.md#stacked-pull-requests) alongside it. |
| `work-issue` | Taking one unassigned, highest-priority ready brain-kit issue through implementation and merge, or a blocked handoff. |
| `triage-issues` | Preparing open brain-kit issues without `agent-ready`: resolve factual gaps, maintain prompts, and reconcile labels and epic membership. |
| `test-health` | A recurring run that audits one batch of existing tests in depth, proves and lands the fixes, and records the metrics. |
| `test-health-push` | One dedicated full pass of the suite: the `test-health` audit fanned out against an integration branch and landed as one pull request. |

A skill records what works. Fix any incorrect command, limit or API shape
in the same PR that found it.
