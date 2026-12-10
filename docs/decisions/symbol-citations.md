# Symbol-only code citations, checked on every PR

**2026-12-03, maintainer Re-ruling 1 ([epic #5245](https://github.com/schlessera/brain-kit/issues/5245), [#5246](https://github.com/schlessera/brain-kit/issues/5246)).**
Supersedes the line-range convention and its release-only check in
[README.md, "Citing code"](README.md#citing-code) (2026-11-03 ruling) and
replaces [#4263](https://github.com/schlessera/brain-kit/issues/4263)'s repair
of drifted ranges.

## Decision

- **Live code is cited by symbol and path, never by line:**
  (`enforcementHook`, `packages/ui-backend-claude/src/permission-hooks.ts`).
  The anchor is the code span before the path, joined by a comma.
- **`bun run lint` checks every citation under `docs/` on every PR**
  (`scripts/checks/check-citations.ts`). A citation passes while its file exists and
  contains its anchor. A new `path:line` into a live tree file fails, and so
  does a line fragment in any link that is not a pinned permalink.
- **Historical evidence is a GitHub permalink pinned to a full 40-character
  commit SHA.** It cannot drift, so it passes without a `CITATION_EXCEPTIONS`
  entry. The 76 entries that existed only to excuse such links are gone.
- **A citation into a private repository fails unconditionally**, in any
  spelling, pinned permalinks included.
- The release-only line-drift gate (`experiments/decision-citations.test.ts`)
  is removed.

## Why

- **Line ranges drifted faster than anyone repaired them.** On 2026-12-03, 628
  of 1,673 citations under `docs/` (37.5%) were broken: 621 drifted, 5 without
  an anchor, 2 unreadable. Any PR that inserted lines above cited code drifted
  someone else's record, which is why the 2026-11-03 ruling had moved the
  check out of merges and into the experiment tier.
- **A release-only check made drift a release blocker.** Hundreds of commits
  waited on a repair pass whose size grew with every merge, and each formatting
  rollout stage (#5233) would have drifted most of the remaining ranges again.
- **A symbol survives the edits that broke ranges.** Code moving within a file
  keeps the citation valid. What still fails is what a reader would be misled
  by: the symbol renamed or deleted, or the file moved. That is cheap enough to
  check on every PR, so drift is found by the PR that causes it.
- **The range bought little.** A reader searches the file for the anchor
  anyway, and the end of a range was never checked.

## How the tree moved

`bun scripts/checks/check-citations.ts --write` now converts every line citation
whose file still contains its anchor, keeping the path as the record wrote it.
It converted 1,519 citations mechanically. By hand:

- the 5 citations without an anchor gained one;
- the 17 whose anchor had left the file were re-pointed where the same code
  had moved, or pinned to the commit where the record found it when the code
  is gone;
- the generic anchors that matched many lines (`send`, `audit`, `status`) were
  strengthened to their declarations;
- the two unreadable spans were log text (`CONNECT to api.github.com:443`); the
  parser no longer reads `host.tld:port` as a file and line.

The parser also no longer takes a path or glob for an anchor, so a list of
files (`.git/config`, `bunfig.toml`) is not read as a citation.

## What it does not do

- It does not check that a record's claim about the code still holds.
- Source comments and repository-root documentation follow the convention
  without a gate.
- `CITATION_EXCEPTIONS` remains for what a pinned link cannot express: a
  dependency's installed source, and the line citations that describe code as
  it was before the change a record decided. New historical evidence uses a
  pinned permalink instead of a new exception.
