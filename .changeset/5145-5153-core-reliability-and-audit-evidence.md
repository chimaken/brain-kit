---
"@schlessera/brain": minor
---

Harden core subprocess exit handling, write guards, vector migration atomicity, and structured audit evidence:

- `sync/git.ts`, `sync/pull.ts`, `sync/run.ts`: treat signal-killed or unstarted git subprocesses (`exitCode === null`) as non-zero failures, check `.code` on sync plumbing calls (`restore`, `rm --cached`, `update-index`, `add`, `rev-parse`), always pass `GIT_TERMINAL_PROMPT=0`, and enforce a 120 s watchdog timeout on remote `fetch`/`push` (#5145, #5147).
- `cli/commands/doctor.ts`, `cli/hooks-util.ts`: verify subprocess exit/signal status before recording `"deps"`, `"mcp"`, or `{ installed: true }` for git hooks, distinguish `claude mcp list` probe failures from unregistered servers, and bound `gh repo view` with a 15 s watchdog timeout (#5146).
- `cli/main.ts`: classify `hygiene keep-copy`, `hygiene unkeep`, `hygiene media` (without `--dry-run`), and `doctor --fix` as mutating for pre-dispatch uninitialized-directory and read-only-mount guards (#5152).
- `lib/db.ts`, `lib/indexer/vectors.ts`: re-check vector schema metadata and apply drop/rebuild atomically inside a `BEGIN IMMEDIATE` transaction in `migrateVecSchema()` (#5153).
- `lib/types.ts`, `lib/auditor.ts`, `lib/hygiene.ts`: add optional structured `AuditIssue.evidence` across regex-parsed core categories (preserving byte-identical hygiene IDs) and stabilize `duplicate-title` evidence to the trimmed duplicate title (#5150, #5151).
