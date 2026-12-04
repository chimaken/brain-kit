# Short immutable decision records and living specs

**2026-12-03, maintainer Re-ruling 2 ([epic #5245](https://github.com/schlessera/brain-kit/issues/5245), [#5246](https://github.com/schlessera/brain-kit/issues/5246)).**
Supersedes the append-only umbrella rule in
[README.md, "Writing one"](README.md#writing-one): one file per body of work,
superseded entries kept in place and new rulings appended as sections.

## Decision

- **One ruling, one short file.** A new decision record covers one ruling,
  aims for about 200 lines, and is not edited after it merges, apart from typo
  and link fixes.
- **Superseding is a new file.** It names what it supersedes; the old record
  gets a dated pointer at its top and stays as written.
- **Umbrella records are frozen.** `governed-writable-workers.md`,
  `ci-utility.md` and the other records that grew a section per change take no
  new sections. They are the historical archive, and they are not split or
  rewritten in bulk.
- **Current behaviour lives in living specs.** The guides under `docs/` and the
  [integration contract](../integration-contract.md) and its components are
  edited in place to say what is true now. A contract change updates the
  affected component and names itself in its changeset; it does not append a
  dated per-PR section to the contract. What an umbrella record describes as
  current moves into a living spec incrementally, when that area is next
  touched.

## Why

- **Append-only umbrellas grew without bound.** On 2026-12-03
  `governed-writable-workers.md` was 5,514 lines after 106 edits in 1,000
  commits, and `docs/integration-contract/package-api.md` 6,830 lines after
  108. A reader looking for the current rule had to read the history to find
  it, and every edit to a shared file was a merge conflict for parallel work.
- **A record that changes is not evidence.** The value of a decision record is
  what was known and measured when the ruling was made. Editing it later, or
  appending corrections far from the passage they correct, blurs that.
- **The current state needs one place.** Splitting "why" (immutable, short) from
  "what is true now" (living, edited in place) gives each question one answer.

## Consequences

- `docs/decisions/README.md` states the rule; its "Marking historical context"
  guidance still applies to the frozen records.
- [ci-build-cache-removal.md](ci-build-cache-removal.md),
  [experiment-release-decoupling.md](experiment-release-decoupling.md) and
  [symbol-citations.md](symbol-citations.md) are records in this form.
- Nothing in an existing record is moved by this ruling itself.
