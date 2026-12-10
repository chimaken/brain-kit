# Expedited red-main fixes through the merge workflow

**2026-12-04, maintainer rulings on [#5259](https://github.com/schlessera/brain-kit/issues/5259#issuecomment-7409497612).**
It amends [server-side-merge.md](server-side-merge.md) in two respects: the
merge app's token also carries Actions write and Issues write. The fix-precedence semantics of
[ci-utility.md, answers 6 and 7](ci-utility.md#proof-system-lane) and the
[expedited fix proof](ci-utility.md#expedited-red-main-fixes) are unchanged.

## Decision

- **The expedited fix path moves into `merge.yml`.** `fixes_main_run` names the
  open red-main record's main CI run. `scripts/merge/land.ts` runs the same steps
  `integrate.ts confirm --fixes-main-run` runs, from the same code
  (`expeditedEvidence` and `updateRedMain`, `scripts/merge/merge-gates.ts`):
  1. It refuses a run that is not the open record's, and category-level
     failures (`expeditedTests`, `scripts/red-main/red-main-expedite.ts`).
  2. It declares the PR a fix on the record, dispatches fix probes at the exact
     base and the exact head, and requests the head's affected fast invariants
     with a ready transition.
  3. It waits for that evidence inside the `merge-main` queue, for at most 75
     minutes, and refuses anything other than red on the base and green on the
     head.
  4. It squashes the exact head and records the expedited squash on the
     red-main record, with the dispatcher's numeric GitHub ID as its actor.

  Like the client path, it skips the receipt, review and proof-system lane
  gates. The next main run, which includes the red set, stays the complete
  backstop.
- **The app token carries Actions write.** Dispatching `red-main-probe.yml`
  needs it. The maintainer added "Actions: Read and write" to the merge app on
  2026-12-04, and the installation accepted it. The token step requests it
  (`MERGE_TOKEN_STEP`, `scripts/checks/check-ci-workflows.ts`). `merge.yml`'s own
  workflow token stays read-only. Only a real expedited run dispatches probes,
  never a dry run.
- **The app token carries Issues write, and a merge checks its closing issues.**
  #5346 merged through the workflow with `Closes #5342`, and #5342 stayed
  open. GitHub skips a merged PR's closing keywords without an error when the
  merging app lacks Issues write. The maintainer added "Issues: Read and write"
  to the app on 2026-12-04, and the token step requests it. After the squash,
  `land.ts` reads the PR's closing issues and gives GitHub's asynchronous close
  a bounded wait of six tries ten seconds apart. It reports any issue still
  open in the run output and claims no delivery for it
  (`closingIssueStates`, `scripts/merge/land.ts`).
- **Red-main record writes push with the app token.** The checkout keeps no
  credentials, so only the declare and record writes push to the coordination
  ref, with the app's contents write.
- **A dry run evaluates the red gate as a declared fix would pass it.** It
  evaluates every gate, prints the failing test files it would probe, and
  writes nothing.

## Why

- **One merge path.** The lease can retire only when no merge needs it. The
  expedited path was the last one that did.
- **Same code, same evidence.** Moving the evidence and record helpers into the
  shared gates means the client and workflow paths cannot disagree while both
  exist.
- **A silent skip must not read as delivery.** A merge that leaves its issue
  open would otherwise look complete.
- **App permission over a wider workflow token.** Granting `actions: write` to
  `GITHUB_TOKEN` would give every run that right, branch dry runs included.
  The app grants it only to a minted token in a real run.

## Consequences

- An expedited fix is
  `gh workflow run merge.yml -f pr=<n> -f head_sha=<sha> -f issues=owner/repo#N,... -f fixes_main_run=<run> -f dry_run=false`.
- `integrate.ts confirm --fixes-main-run` remains the fallback until the lease
  retires.
- A real expedited run needs an actually red main. Until one occurs, the path is
  proved by unit tests and by hosted dry runs against a replayed record.
