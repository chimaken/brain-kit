# CLAUDE.md

The rules for working in this repo are agent-agnostic and live in one place, so
this file only points at them.

@AGENTS.md

Repo-local skills live in `.agents/skills/` and are symlinked into
`.claude/skills/`:

- **`release`** — load it before versioning, publishing, or changing what a
  release ships.
- **`github`** — load it before filing, triaging, picking up or closing work in
  either issue tracker.
- **`gh-stack`** — load it before creating or working in stacked branches or
  pull requests. Follow the [project stack rules](docs/process/github.md#stacked-pull-requests)
  alongside the skill.
- **`work-issue`** — load it when taking one unassigned, highest-priority ready
  brain-kit issue through implementation and merge, or a blocked handoff.
- **`triage-issues`** — load it when preparing open brain-kit issues without
  `agent-ready` (resolving factual gaps, prompts, labels and epic membership).
- **`test-health`** — load it for a recurring run auditing one batch of
  existing tests in depth.
- **`test-health-push`** — load it for a dedicated full-suite `test-health`
  audit pass landed via an integration branch.
