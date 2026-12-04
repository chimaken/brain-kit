---
name: work-issue
description: Work one unassigned, highest-priority agent-ready brain-kit issue through readiness review, implementation, PR fixes and merge, or a documented blocked handoff. Use when asked to pick up and complete an issue; not for listing, triage alone or creating this skill.
---

# Work one brain-kit issue

One invocation handles **one claimed issue** in `schlessera/brain-kit`. Finish
when its PR is merged and reconciled, or its blocker is documented and its
claim released. Do not take the next issue after that handoff.

Requires this checkout, authenticated `gh` with issue/PR write access, git
and Bun. GitHub Actions is the CI provider. GitHub Project access
is optional.

An end-to-end request authorizes assignment, tracker updates, scoped
implementation, commits, push, PR and merge. Honor narrower session
instructions. Discussing/loading this skill does not authorize starting it.
No package publishing, deployment, paid experiments or unrelated external
messages are implied.

Read [the GitHub skill](../github/SKILL.md), `AGENTS.md`, `ROADMAP.md`'s
binding decisions and `docs/process/github.md`. Use the GitHub skill for
public text screening, label taxonomy, design prompts, dependencies,
follow-ups and human handoffs. Read [the release skill](../release/SKILL.md)
when changing what packages ship, dependencies, versions or publishing.

## The run at a glance

1. `bun scripts/issue-queue.ts candidates`; take the first that passes the
   checks in [Select and claim](#select-and-claim).
2. `bun scripts/issue-queue.ts claim <n> --branch <type>/<n>-<slug>`.
3. Read the issue and decide readiness ([Establish readiness](#establish-readiness)).
   Not ready: label, comment, then step 9.
4. Create the issue checkout ([Prepare the issue checkout](#prepare-the-issue-checkout)).
5. Implement, with failing-first and mutation receipts
   ([Implement the scoped issue](#implement-the-scoped-issue)).
6. `bun run check:pr`, open the pull request, read its state with
   `bun scripts/pr-status.ts <pr>` ([PR, CI and merge](#pr-ci-and-merge)).
7. If the PR touches a core package, get an independent review and record it
   ([Independent review](#independent-review)).
8. Merge through the server-side merge workflow, `.github/workflows/merge.yml`
   ([reference](references/ci-and-merge.md#server-side-merge-workflow)).
   `bun scripts/integrate.ts` is the fallback until the client-side lease
   retires.
9. Report the outcome on the issue and `bun scripts/issue-queue.ts release <n>`
   ([Finish or hand off](#finish-or-hand-off)).

### Spending few tokens

- `bun scripts/issue-queue.ts` and `bun scripts/pr-status.ts` print one line of
  JSON each and replace the `gh ... | jq` pipelines an agent would otherwise
  write and read. `pr-status <pr> --failures --logs <dir>` saves a failed job's
  log and prints only its failing lines.
- Read an issue once: `bun scripts/issue-queue.ts show <n> --thread <file>`,
  then read the file.
- Send long output to a file and read its end:
  `bun run check:pr --base origin/main > <file> 2>&1; echo "exit $?"; tail -n 30 <file>`.
- Write `gh` and `git` commands plainly. Where `rtk` is installed, its hook
  compresses their output without being asked; never prefix a command with
  `rtk proxy` or `rtk bypass`, which switch that off.

## Select and claim

Check authentication and the repository remote; fetch `origin/main`.
Record the starting checkout, branch and status; inspect `git worktree list
--porcelain` and the environment's workspace ownership. Preserve existing
user work. A clean status does not establish exclusive use. If the checkout
is dirty, shared with another task/session, or exclusive use is uncertain,
implementation **must use a dedicated git worktree**. A separate branch in
the same checkout does not isolate its files or index. Prepare the checkout
after claiming and establishing readiness, as described below.

Read **all pages** of open `agent-ready` issues, rather than trusting a stale
board view. Exclude assignments, PR objects, epics and all `needs:` labels.
Ordinary candidates exclude `blocked`. Keep blocked candidates only for the
explicit [stack selection review](#stack-selection-exception) below; that
review must succeed before they enter the eligible ordering or get claimed.
Order a single valid priority `p0`, `p1`, `p2`, `p3`, then oldest
creation time, then lowest issue number. Missing/multiple/unknown priorities
are unsorted: report them without inventing a priority. If no eligible
candidate remains, stop without tracker mutations.

The read-only selection, with those rules applied in code:

```sh
bun scripts/issue-queue.ts candidates
```

It prints one line: `candidates` in pick-up order, each with
`requiresStackReview` (it carries `blocked`) and `activeWork` (open pull
requests on a branch carrying its number, or naming it), and `unsorted` with
the reason each could not be ranked.

The query returns ordinary candidates and **unqualified stack-review leads**.
In priority order, validate each `requires_stack_review` lead under the rules
below; reject it conservatively when evidence is unavailable. A query result
is not authorization to claim a blocked issue. Reconcile an all-closed blocker
list through ordinary satisfied-dependency handling instead.

Before claiming the first eligible candidate, check open PRs/recent comments for
active work, including `Refs` links and issue-number branches: a candidate's
`activeWork` lists the open pull requests found that way, and recent comments
are yours to read. An unassigned issue with a live implementation PR is not
free work. Skip it before
claiming; do not duplicate/resume another worker's PR without authorization.
Run `bun scripts/collisions.ts --json --paths <cited files...>` for the
candidate's cited files. Among candidates of the same priority, prefer one with no
`path`/`closure`/`unknown` report. A report is detection, not a lock or a
reason to skip priority order; name any collision in the claim comment.

Choose the branch name, then claim:

```sh
bun scripts/issue-queue.ts claim <number> --branch <type>/<number>-<slug> [--note "<collisions, or none>"] [--stack-reviewed]
```

The command re-reads the issue and claims only while it still qualifies. It
assigns this account, reads the assignment back, and posts the claim comment
with a unique token and the branch; the note is screened by the leakage gate
before anything is posted. `--stack-reviewed` is for a blocked issue whose
[stack selection review](#stack-selection-exception) you completed, and for
nothing else.

`claimed: false` means stop before coding: the issue no longer qualified, or
another owner appeared while claiming, in which case their assignment is left
alone. Record the token and whether this invocation owns the claim, without
local or private paths in any tracker text. Assignments are not an atomic
lock: serialize workers sharing one GitHub login. A competing claim requires
ownership reconciliation, not erasing someone else's assignment. Once
claimed, a readiness rejection ends this invocation rather than starting
another issue.

## Stack selection exception

A fully scoped upper layer may be selected with `blocked` still present only
when **every remaining open blocker** qualifies as a lower layer in the stack
declared by its epic. This is option A from #2137, not a new dependency relation.
Before claiming, record and verify:

1. The canonical `Blocked by` declarations, each blocker's live issue state,
   and the epic's declared stack, ordered layers and immediate parent. Closed
   dependencies use ordinary reconciliation; a closed unmerged PR is not a
   delivered blocker. A non-stack dependency rejects the exception.
2. An open, non-draft PR for every remaining open blocker, with unambiguous
   membership in that declared stack. Verify its actual head/base and the
   immediate parent branch/head, using `gh-stack` for a native stack. A branch
   name, stale issue prose or an unrelated PR mentioning the issue is not proof.
3. Complete passing selected proof for each current lower-layer candidate,
   with actual parent/head/checkout identities. Missing, failed, cancelled,
   approval-held or unexpectedly skipped selected proof rejects selection.
   Re-read identities before checkout creation; reject a changed candidate
   until its affected proof is qualified again.
4. All ordinary eligibility, ownership and readiness conditions, including no
   assignment or genuine `needs:` label. Preserve canonical dependency lines
   and `blocked` for still-open lower layers. The board may remain Backlog;
   `project-sync`, dependency parsing and Status derivation do not change.

| Candidate evidence | Selection |
| --- | --- |
| Declared immediate parent and every open lower-layer blocker have current passing selected proof | Eligible for the exception; retain `blocked` and start at the verified parent head |
| Parent is draft, missing, ambiguous or outside the declared stack | Reject |
| Selected proof is absent, failed, cancelled, unexpectedly skipped or belongs to an older head/base | Reject |
| Any remaining blocker is not an open lower-layer issue in that stack | Reject |
| Any genuine `needs:` label or another owner's assignment is present | Reject |
| All declared blockers are delivered/closed | Reconcile normally; use `main` if the parent already merged |

Proof coordination or a #2111 reservation does not waive these checks. One
reservation covers its exact candidate, not every layer in a stack. Do not
claim a reservation exists or its unresolved lifecycle is implemented. Honor
explicit session instructions while recording exactly which evidence they
permit retaining; never relabel an older tested tree as the current candidate.

## Establish readiness

Read the full issue/comments, parent epic, linked decisions/designs and
dependencies. Verify code citations against fetched source. Check acceptance
criteria, scope exclusions, chosen approach, contract/breaking rulings,
reproducible bug evidence and required access/verification. A shipped fix
with only verification remaining needs verification, not another implementation.
A spike that produces a design/decision is ready when that deliverable is
scoped; do not demand its own result in advance.

Repair routine drift or omissions settled by source/existing rulings. Fold
corrections into the body with a dated explanatory comment. Do not invent a
design, policy, permission or new scope ruling to keep the task moving.

For real gaps, add all relevant labels and comments naming **what is missing,
evidence, the exact next action and completion evidence needed to resume**:

| Missing prerequisite | Label and required detail |
| --- | --- |
| Interaction/visual design | `needs: design`; post the GitHub skill's self-contained design prompt with settled constraints and source pointers. |
| Scope, policy, architecture or breaking-contract ruling | `needs: decision`; state the unresolved question/options and consequences, separating recommendation from approval. |
| Evidence of the reported failure | `needs: repro`; record attempts, conditions and the evidence still needed. |
| Access, credential/login, authorized paid scope or reserved human verification | `needs: human`; finish independent work first, then put the exact human action and sanitized completion evidence in the body. |
| Driving workflow/use case | `needs: use-case`; name the scenario that must be demonstrated. |
| A published release or artifact | `needs: release`; name the required version and the publication evidence. |
| Another issue/approved upstream task | `blocked`; add a canonical `Blocked by #N` line, with public cross-repo references where appropriate. |

Remove `agent-ready` when readiness is false. A fully scoped task blocked
solely on a declared dependency may retain it; `blocked` excludes it from
selection except after a successful stack-selection review above. Human handoff
removes `agent-ready` under the GitHub skill's rule.
Preserve type, area, priority and genuine release commitments. Labels describe
gaps; workflow status lives on the board. Then **Finish or hand off** and stop.

## Prepare the issue checkout

For a slice in an existing stack, load `gh-stack`, identify the owning layer,
and use its clean dedicated checkout. A new upper layer starts from its
immediate parent under the [stack rules](../../../docs/process/github.md#stacked-pull-requests),
instead of starting again from `origin/main`. Recheck the declared immediate
parent and its actual qualified head before creating the checkout, and record
that starting identity. If the parent has merged, reconcile its dependency and
start from fetched `origin/main`. Keep the isolation and ownership
requirements below when locating or creating that checkout.

Reuse an environment-provided worktree only when it is dedicated to this
invocation and its branch/base are appropriate for the issue. Otherwise,
when isolation is required, create a worktree from fetched `origin/main`
with branch `<type>/<issue-number>-<slug>`. Choose an unused absolute path
outside the starting checkout and a unique branch; append the claim token
to the slug/path if needed. Check existing worktrees and branches before
creation; a collision does not authorize taking over another worker's tree.
With `source_checkout`, `issue_branch` and `issue_worktree` set accordingly:

```sh
git -C "$source_checkout" worktree add \
  -b "$issue_branch" "$issue_worktree" origin/main
```

Do not switch, stash, reset or clean the starting checkout to make room.
Do not use `-B` or force worktree creation to override existing ownership.
If required isolation cannot be established, document the blocker and run
**Finish or hand off**; do not fall back to editing a shared checkout.
A clean checkout whose exclusive use is established may instead create
the issue branch in place from `origin/main`.

Record the actual branch in the claim comment. Keep absolute paths and
whether this invocation created the worktree in local session state only.
Run all issue edits, installs, tests, builds, commits, rebases and pushes
from the issue checkout. Set each tool's working directory explicitly or
use `git -C`; a `cd` in one tool call may not persist into the next. Verify
the checkout root and branch before mutations. Install dependencies there
when needed; do not share mutable `node_modules` or build output with the
starting checkout. Worktrees isolate files and indexes, but share Git refs:
do not move/delete another worker's branch or switch/update the starting
checkout during merge reconciliation.

## Implement the scoped issue

Use the prepared issue checkout throughout implementation and PR fixes.
Implement acceptance criteria in logical, reviewable groups and commit those
groups with conventional titles. Stage only your work.

Follow repository failing-first/runtime/mutation expectations for fixes and
guards. Record the actual failing assertion and restore mutations. Run
appropriate `bun run test`, typecheck/lint/build/browser/packaging checks
required by the change; do not add tests that mirror a low-impact edit.
Keep documentation, moved citations, contract updates and consumer-visible
changesets with the behavior they describe. Audit other instances of a bug
shape before calling it fixed.

Document blockers/omissions in the issue body and a comment while evidence is
fresh. Resolve routine implementation choices within approved scope. A new
product/design/contract ruling uses the readiness labels above; finish
independent work, preserve partial commits and hand off when dependent work
cannot continue. Do not discard progress or expand scope to make a PR green.

File out-of-scope findings/necessary follow-ups via the GitHub skill: check
duplicates, choose the owning repo, give checkable criteria, link the source
issue and attach genuine epic children. A required criterion cannot be
silently moved to a follow-up and declared complete. Public tracker text
never identifies a private-instance follow-up; sanitize the public handoff.

## Parent review changes

When an ancestor or parent changes, communicate the old/new identities to
all affected layer owners. Invalidate affected candidate proof/readiness;
`agent-ready` may remain when scope is still complete, but is not a claim of
current merge qualification. Each owner refreshes **their own layer**, in
dependency order: fetch and verify its current immediate parent and passing
qualification, rebase onto it, inspect the resulting diff/conflicts, run
`bun run check:pr --base <parent-ref>` and required hosted candidate proof.
Retain earlier receipts with their actual identities. If an owner is absent,
document the dependency and request an explicit ownership handoff; do not
rewrite or push another worker's branch silently.

## PR, CI and merge

Before creating a PR or marking a draft ready, run `bun run check:pr --base
origin/main` in the issue checkout (the verified immediate parent ref for an
upper stack layer). Default preflight runs lint/leakage, environment
documentation, changeset checks and affected fast invariants. Import-graph
feedback is opt-in with `--import-graph`; `--plan` is inspection only, listing
selected commands and the feedback skip/enabling flag. Record behavioral failing-first/restored mutation
receipts and visual review where relevant. Complete repeatable proof runs in
hosted CI on ready PRs under #1326: types, packaging, full affected discovery,
pinned browser/layout/offline/endurance/editorial and native runtime categories.
`check:pr --full` and `--all` retain opt-in full local/release execution.

Missing tools, skipped runtimes, failures/cancellations and unexpected job skips
leave selected hosted proof incomplete. Never delete tests, weaken offline
harnesses or rerun a real failure to obtain green. Keep drafts cheap and batch
pushes. For heavy iteration on a draft (native, runtime, browser, layout,
endurance or complete unit categories), request hosted feedback with
`bun scripts/request-heavy-feedback.ts <pr>` instead of running long suites
locally. It needs no reservation, a newer push or request cancels it, and its
`draft heavy feedback` result is never `proof`. A ready PR synchronize event runs fast feedback with a deliberately
nonpassing final gate. Before `confirm`, run `bun scripts/collisions.ts --json --pr <pr>`
and record its collisions (or none) with the PR head in the PR. For ordinary candidates, acquire the exact-candidate integration reservation
with `bun scripts/integrate.ts confirm <pr> --issues owner/repo#N,...` before
requesting expensive confirmation; it handles the draft-to-ready transition,
minute renewal and shared proof-checked merge. The PR body must carry the
`check:pr` receipt; skipped or timed-out local checks need exact-head hosted
coverage. A PR that touches a core package also needs its
[independent review](#independent-review) recorded first. A declared red-main fix may use `--fixes-main-run <run-id>`. Hold competing confirmation and
main merges while another lease is live. See the CI reference for explicit
acquire/renew/release/revoke, expiry, hard cap and unsupported native candidates.
After the last push, convert to draft and mark ready under that reservation to
request candidate confirmation of the fast categories; opening/reopening ready also requests it. Heavy
runtime/browser/layout/capture/endurance proof runs on your squash's main run, and a red result there is
yours to fix through the incident workflow ([hybrid ruling](../../../docs/decisions/ci-utility.md#hybrid-post-merge-heavy-proof)). After cheap gates independent categories run concurrently; per-PR
cancellation cannot cancel another PR. Measure queue/elapsed time and wasted
cancellations before adding shards. Follow docs/decisions/ci-utility.md.

Assess missing main commits before refreshing. Revalidate affected proof after
code, dependency, harness or relevant base changes. Base advancement requires a new candidate-confirmation request, but not inherently a rebase; retain actual tested head/base
and the relevance assessment, satisfying existing branch rules. Never relabel
older green evidence as a new combined-tree receipt.

Before every push, confirm the branch's PR is not already merged/closed.
Open one PR against `main`, or one PR per dependent slice targeting its parent
under [the stack rules](../../../docs/process/github.md#stacked-pull-requests).
Load `gh-stack` before working in a stack. Use the repository template and appropriate
type/area/`contract` labels; do not copy readiness labels onto the PR.

- `Closes #N` means merging meets all acceptance criteria and required
  verification. Otherwise use `Refs #N`, name remaining work and keep the
  issue open. An independently useful completed slice can merge with that
  honest scope; an incomplete/blocked implementation stays draft.
- Include behavior, rationale, validation/mutation receipts, changesets or
  justified absence, and material gaps.
- Follow [CI and merge](references/ci-and-merge.md). Read
  `bun scripts/pr-status.ts <pr>` for the **current head SHA**: its checks,
  the `proof` result, the receipt and whether the merge commit is current;
  `--failures --logs <dir>` names what failed. Inspect the provider's results
  and logs behind it, fix relevant
  failures, commit/push logical corrections and repeat. Review new issue/PR comments and reviews
  and resolve actionable findings without inventing a required approval.
- A confirmed external/access/design/decision blocker ends the loop with a
  handoff. Diagnose repeated failures; do not rerun indefinitely, weaken a
  gate, dismiss a review or bypass protection to obtain green.
- Once current-head checks pass and actual merge requirements are met,
  assign and read back the PR and completed/advanced issues' release milestones
  under the GitHub skill. This applies to every merge, including docs/test/CI
  work and `Refs` slices; choose the confirmed upcoming release for unreleased
  work and preserve the initial release of unchanged shipped behavior. Then
  dispatch `.github/workflows/merge.yml` with `dry_run=false`
  ([reference](references/ci-and-merge.md#server-side-merge-workflow)). The
  fallback, until the client-side lease retires, is
  `bun scripts/integrate.ts merge <pr> --lease <id> --token <token> --issues owner/repo#N,...`
  for the shared reservation-checked ordinary squash. Or follow the stack
  merge/evidence procedure for native stacked PRs. Respect a merge queue and
  monitor actual completion. Do not ask again for permission included in
  the end-to-end request.

## Independent review

A PR whose diff touches `packages/ui-react/`, `packages/ui-kit/`,
`packages/ui-server/` or `packages/core/` needs a recorded independent review
before `integrate.ts confirm` takes the reservation
([ruling](../../../docs/decisions/ci-utility.md#recorded-independent-review-of-core-package-prs)).
`bun scripts/review-receipt.ts check <pr>` prints whether this PR needs one
(`required`) and, if so, why the merge path would refuse its current head
(`refusal`, or null). A PR outside those packages needs none: skip this
section. An expedited red-main fix (`--fixes-main-run`) is exempt.

**When to request it.** After the implementation is complete, `check:pr`
passes and the branch is pushed, and before `confirm`. Requesting it earlier
wastes it, because every later commit needs another review. Draft CI and
hosted heavy feedback can run meanwhile.

**How to start the reviewer.** The reviewer is a fresh agent context or a
human. It did not write the change, and it does not inherit the conversation
of the context that did. Give it only:

- the PR number, so that it reads the diff, the description and the comments
  itself;
- the issue the PR closes or advances;
- the head SHA to review, and a checkout it can read that head in;
- the task below.

Never give it your summary of the change, your reasoning, a list of what to
look at or your view of the risk. If you cannot start a context that is free
of your own, ask a human to review instead. The task, with only the
placeholders filled in:

> Review pull request #PR of schlessera/brain-kit at head SHA against issue
> #N. Read the issue's acceptance criteria and exclusions, then the whole diff
> against the base and the code around it. Report defects only: behaviour that
> misses a criterion, a missing or broken guard, a regression in a caller the
> diff did not touch, a test that cannot fail, a contract change without its
> record, a breach of the hard rules in AGENTS.md. Do not report style. Do not
> edit, push, comment or merge. Return the head SHA you read and a JSON array
> with one `{ "summary": "..." }` per finding: one line of at most 500
> characters that names the file and line. Return an empty array if you found
> nothing.

**Record the review as it was returned**, before answering it and without
dropping or rewording a finding you disagree with. Save the array to a file and
post it at the head the reviewer read (`--reviewer human` for a human):

```sh
bun scripts/review-receipt.ts post <pr> --reviewer agent --head <reviewed-sha> --findings <file>
bun scripts/review-receipt.ts post <pr> --reviewer agent --head <reviewed-sha> --no-findings
```

The command validates the record, runs it through the leakage gate and posts
it as one PR comment. It names the reviewer as `agent` or `human` and nothing
else; do not add a name, a model or a session.

**Answer every finding.** Add exactly one disposition to each entry of the
findings file, then post the record again with the same `--head`. The newest
record is the one the merge path reads.

- `"disposition": "fixed", "commit": "<full-sha>"`: the commit on this branch
  that fixes it. A finding is one instance of a bug class, so grep the diff and
  its file for the others before calling it fixed.
- `"disposition": "filed", "issue": "owner/repo#N"`: a real defect outside this
  issue's scope. File it through the GitHub skill first.
- `"disposition": "rejected", "reason": "<one line>"`: not a defect, with
  evidence a reader can check.

**When a new review is needed.** A record covers the head the reviewer read,
plus any later merges of the base.

- A new commit of your own, a rebase or an amend needs a review of the new
  head. That includes a commit that fixes a finding. Batch your fixes into one
  push, then start another fresh reviewer the same way and post its record.
  The earlier record stays on the PR, so the new reviewer can see what was
  found and how it was answered.
- Merging `origin/main` into the branch needs no new review, as long as the
  merge is clean. While you wait for the lease, refresh by merge and push,
  never by rebase.
- A merge that conflicts needs a review of the resolved head: the resolution
  is code nobody read. So does any edit added to a merge commit. Commit a
  follow-up change on its own, never inside the merge.
- Findings that are only filed or rejected add no commit, so they need no new
  review.

Run `bun scripts/review-receipt.ts check <pr>` again before `confirm`. Never
write or edit the block by hand, and never record a review that did not happen.

## Main is red

When any command prints `main red at <sha>` (the hosted gate, a cancelled
proof run or an `integrate.ts` refusal), or `bun scripts/integrate.ts
main-status --json` reports `"red": true`, follow
[the red-main incident steps](references/red-main.md). A record whose
failures are all post-merge categories blocks nothing: the gate admits proof
and merges, and you only work the incident if you own it. Otherwise, in short: stop
requesting proof for non-fix PRs; find the one incident issue named in the
record and link duplicates there; try `bun scripts/red-main-incident.ts claim`
— exactly one orchestrator wins it; the claimant assesses the cause, records
its choice of a fix PR or a targeted revert PR (or explicit uncertainty) with
the rationale, declares the PR and merges it through the normal route;
everyone else posts evidence with `bun scripts/red-main-incident.ts evidence`.
Keep coding and running fast checks meanwhile, and resume proof when
`main-status` reports green. Never open a second incident. This does not end
or replace work on your own claimed issue.

## Finish or hand off

For a stack, the actor merging it owns closure reconciliation for **every
actually included layer**. Read actual membership and delivered commits/tree,
issue acceptance and required verification, and each PR/advanced issue's
release milestone before and after merge. GitHub closing keywords on an upper
PR may not fire while it targets a parent branch. Verify closure individually;
if needed, close manually only after all criteria and required verification
are satisfied, recording delivery evidence. Keep partial deliveries and
remaining human/verification work open with exact remaining actions. Inspect
automatic main proof and never equate a queued stack with delivery.

Reconcile fresh GitHub state. After merge, fetch main and prove the reported
merge commit is an ancestor of `origin/main`. Check actual issue closure and
verify the PR and delivered issues retain the intended release milestones;
never push another fix to a merged branch. Post-merge fixes need a new branch
and issue where appropriate.

Post a concise issue outcome: merged PR/SHA and evidence, or partial
branch/PR, blocker, remaining work and how to resume. Change readiness labels
only when supported; preserve unrelated labels. Required human verification
keeps the issue open under `Refs` and `needs: human` until evidence exists.
Reconcile affected epics/dependants via the GitHub skill/project-sync convention.
Preserve personal board statuses; if this invocation set `In progress`, move
a blocked open item to `Backlog` when project access is available.

**Cleanup runs on every exit after claiming**, including readiness rejection,
implementation/CI/merge blockers and an explicit stop. Re-read the issue; if
it is still open and this invocation still owns the claim, remove only its
own assignment with `bun scripts/issue-queue.ts release <number>`, which
verifies it is gone and leaves a closed issue's assignment as history. Do not
remove another worker's assignment or release a contested shared-account
claim. Keep resumable code/PRs and links. If an API failure prevents comments,
labels or unassignment, report the exact unfinished tracker action; do not
claim a clean handoff. Closed issues may retain assignment as history.

For a worktree created by this invocation, remove it only when no worker or
process still uses it, its status has no uncommitted/untracked work, and
any commits needed to resume are preserved on a branch/PR. Run
`git -C "$source_checkout" worktree remove "$issue_worktree"` from outside
that worktree, without force. Keep blocked/partial worktrees for resumption;
report their local path and branch to the user, never in public tracker text.
Leave reused/environment-managed worktrees and the starting checkout intact.
Do not delete branches or prune other worktrees as part of this cleanup.

Report the selected issue, outcome, PR/merge or blocker links, checks and any
unfinished action. Do not claim/work another issue automatically.
