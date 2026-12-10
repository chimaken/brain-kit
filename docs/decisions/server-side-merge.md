# Server-side merge workflow and shared CI steps

> **2026-12-07:** real merges now use `queue: max` FIFO queueing with server-side
> clean-merge branch refresh for stale queued PRs, and dry runs use a per-run
> concurrency group: [merge-queue.md](merge-queue.md).
>
> **2026-12-04:** the merge app's token also carries Actions write, for the
> expedited fix path now in `merge.yml`:
> [merge-workflow-expedited-fixes.md](merge-workflow-expedited-fixes.md).

**2026-12-03, maintainer Re-ruling 10 ([epic #5253](https://github.com/schlessera/brain-kit/issues/5253), [#5259](https://github.com/schlessera/brain-kit/issues/5259)),
with the [2026-12-04 decisions on #5259](https://github.com/schlessera/brain-kit/issues/5259#issuecomment-7405233097).**
It supersedes, in part, the client-side serialization of
[ci-utility.md, "Exact-candidate integration reservation"](ci-utility.md#exact-candidate-integration-reservation).
It does not change what counts as proof, and it does not change any gate.

## Decision

- **The repository stays under `schlessera`.** It is not transferred to an
  organization, so GitHub's native merge queue stays unavailable.
- **`ci.yml` and `heavy-feedback.yml` share their steps through local
  composite actions.** These cover Bun setup, the planner rerun, the shared
  build download and the diagnostics upload (`.github/actions/`). Job names
  and job selection do not change. The heavy-feedback generator is retired. A
  lint parity check replaces it: draft heavy feedback holds ci.yml's own
  category jobs and differs only in checkout ref and planner inputs
  (`feedbackJob`, `scripts/checks/check-ci-workflows.ts`).
  `.github/actions/**` joins the proof-system path set
  ([ruling](https://github.com/schlessera/brain-kit/issues/5259#issuecomment-7406731979)).
- **Merges are serialized on GitHub's runners.** `.github/workflows/merge.yml`
  is a manual dispatch with the PR, its exact head and its issues. Every run
  shares one concurrency group, `merge-main`, which never cancels, so merges
  queue one at a time. The workflow runs the dispatch ref's own code, and a
  real merge runs only from main. It never runs code from the PR head.
- **It evaluates the gates `integrate.ts` evaluates, from the same code.**
  `scripts/merge/land.ts` reads `scripts/merge/merge-gates.ts`, the module `integrate.ts`
  reads, for these gates:
  - exact-main candidate and exact head;
  - red-main refusal;
  - release milestones of the PR and every closing issue;
  - the `check:pr` receipt and its hosted coverage;
  - the recorded independent review for core-package PRs;
  - the proof-system lane and off-main qualification.

  Off the core packages it takes the fast lane: the newest exact-head CI run
  has no failed or cancelled job except `proof`, and the newest contract run
  passed. A core-package PR needs exact-head ready confirmation
  (`verifyIntegrationProof`, `scripts/merge/integration-proof.ts`). With
  `confirm`, the workflow requests that confirmation and waits for it inside
  the merge group. It then squash-merges with `--match-head-commit` and
  verifies the squash's parent, tree, ancestry and milestones.
- **It merges with a GitHub App installation token.** It never merges with
  `GITHUB_TOKEN`. GitHub starts no new workflow runs for events made with
  `GITHUB_TOKEN`, except `workflow_dispatch` and `repository_dispatch`. A
  squash pushed with that token would therefore get no main-push `ci.yml`
  run, and red-main, `main-status` and the proof-system lane all read that run.
  - The app is installed on this repository only, with contents, pull requests
    and workflows write. Workflows write is needed because a squash that
    changes `.github/workflows/` needs it.
  - Each run mints its token from two repository secrets, the app's client ID
    and private key (`MERGE_TOKEN_STEP`, `scripts/checks/check-ci-workflows.ts`).
  - Every read uses the read-only workflow token.
- **A dry run is the default.** It evaluates every gate, prints what it would
  merge and writes nothing. It needs no secret, so it can run from a branch.
- **The two paths coexist until the lease retires.** Until #5257 has closed and
  the workflow has merged a real PR, the workflow refuses while a client-side
  lease is live, so the two paths never race. After that,
  `scripts/integration-reservation.ts` and `refs/heads/brain-integration-reservation`
  retire, and the process docs name the workflow only.

## Why

- **Client-side leases cost more than they protect.** The five-minute lease
  needs a renewal every minute from the holding process, and that process
  must not die. Under parallel agent work this produced lease contention,
  starvation behind long confirmations, and renewals lost to the shared API
  rate limit (#5259). A concurrency group gives the same one-at-a-time
  guarantee with nothing to renew. GitHub holds the queue, and a dead client
  no longer holds the lane.
- **One definition of each gate.** Moving the gates into a shared module,
  rather than copying them into the workflow, means the two paths cannot drift
  while they coexist. Each refusal stays the same text.
- **Reusable workflows were rejected for the category jobs.** A called
  workflow's jobs report as `<caller> / <job>`, and an aggregate sees only the
  caller's result in `needs`. The red-main coordinator (`jobCategory`,
  `scripts/red-main/red-main-coordinator.ts`), the merge proof, `pr-status`, the timing
  archive and the `proof` aggregate all read today's job names and
  per-category results.
- **The fast lane needs no confirmation run.** It is the existing
  [fast-lane ruling](ci-utility.md#fast-lane-outside-the-core-packages),
  enforced in code instead of by procedure.

## Consequences

- A merge request is `gh workflow run merge.yml -f pr=<n> -f head_sha=<sha> -f issues=owner/repo#N,... -f dry_run=false`.
  A refusal fails the run and names the gate. A changed head or base means
  dispatching again after a refresh.
- The maintainer creates the app and its two secrets. Until they exist, only
  dry runs can pass. The steps are on #5259.
- `integrate.ts` keeps working unchanged until the lease retires.
