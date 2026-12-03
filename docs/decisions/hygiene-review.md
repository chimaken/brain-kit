# Decision — deterministic hygiene review and durable dispositions

The maintainer settled three policies on #597 on **2026-10-01**:
[ordering A](https://github.com/schlessera/brain-kit/issues/597#issuecomment-5936196109),
[canonical identity A](https://github.com/schlessera/brain-kit/issues/597#issuecomment-5936732700)
and [evidence invalidation A](https://github.com/schlessera/brain-kit/issues/597#issuecomment-5937198015).
They bind selection, reconciliation and dismissal/snooze in human-triggered
asynchronous hygiene review. This record explains the approved policy. The
identity, fingerprint and disposition definitions that implement it are in
[What the implementation defines](#what-the-implementation-defines) (#1024);
selection is defined in [the selection contract](../integration-contract/package-api.md#hygiene-selection-additive-1026) (#1026). The review interface remains separate work.

> **2026-10-10 — Implementation context (the review interface above).** The
> human-started review interface is now implemented in Actions. Its start,
> pause, resume, refresh and read operations, confirmed dispositions and
> check-only interrupted-write recovery are specified in
> [the review contract](../integration-contract/package-api.md#human-started-hygiene-review-additive-1027).
> The deterministic policy in this record still binds.

The [shared Queue/Actions decision](async-collaboration.md) continues to govern
durable Action identity, validated effects, authorization, idempotency and
recovery. Hygiene review consumes that lifecycle without replacing #51's complete
autonomous scope or its enablement gates. These rules select hygiene findings
within a review; they do not redefine general autonomous Queue scheduling.

## Why a review needs these rules

> **2026-10-18 — Managed reference worktrees (#2390).** The
> [reference-worktree decision](reference-worktrees.md#explicit-activity-safe-cleanup-and-hygiene)
> applies this record's stable identities, fingerprints, dispositions and
> revalidation to stale worktrees, retained unfinished work and cleanup
> failures. Dismissal/snooze is not deletion approval. Cleanup rechecks exact
> identity, live ownership and current work/preservation state; uncertainty
> retains work and its capacity charge. Findings remain scoped to authorized
> readers. This amendment records the policy without claiming detection or
> cleanup qualification.

Validation and audit can describe the same defect through different sources.
Showing both as separate review items makes the owner answer twice. A queue
ordered primarily by category can offer an informational marker before a more
severe eligible problem. A dismissal that reconciliation immediately reopens,
or a snooze reset by an unrelated edit, makes the owner's decision temporary.

Reuse the existing markdown log and deterministic CLI operations. A candidate
already carries category, path and stable evidence (`HygieneCandidate`,
`packages/core/src/lib/hygiene.ts:69-85`), and its ID derives from those fields
(`hygieneId`, `packages/core/src/lib/hygiene.ts:182-185`). Those primitives do not
by themselves supply validation-to-hygiene equivalence, priority selection or
review dispositions. The CLI exposes reconciliation, listing and deterministic selection
(`hygieneCommand`, `packages/core/src/cli/commands/hygiene.ts:354-356`).

## Selection: severity and known urgency, then age and identity

Among eligible findings, source severity and explicitly known urgency determine
priority before age. Within equal priority, choose the oldest finding; stable
finding identity breaks the remaining tie. The review must explain the selection.

[The audit-marker decision](audit-markers.md) keeps errors and warnings in
must-fix totals, and infos in informational totals. TODO/VERIFY markers remain
informational; review ordering must not silently promote them into defects.
More severe eligible findings can keep lower-severity work waiting. Category
precedence is not the primary ordering rule.

An implementation must publish deterministic mappings for each source's severity,
known urgency and missing inputs. An absent urgency value remains unknown; no
model guesses it, and no undocumented default turns it into a known measurement.
This ruling does not choose numeric weights, category rankings or the exact
missing-input mapping. Tests must exercise those mappings and the equal-priority,
equal-age and missing-urgency cases.

Eligibility excludes genuinely resolved findings, unchanged dismissed findings
and snoozes whose due time has not arrived, subject to the invalidation policy
below. For unchanged semantic evidence, source-order changes, reconciliation and
restart must preserve the same finding identity.

## Identity: one problem, contributing sources, one disposition

Equivalent validation and hygiene reports become one canonical finding identified
by **category, path and stable evidence**. Keep each contributing source's
provenance, show the problem once and attach one durable disposition to it.

Equivalence requires explicit deterministic mappings between source findings.
Matching a path, similar prose or a model's impression is insufficient. A broken
link and a missing required field in the same document remain separate problems.
Two different broken targets also remain separate unless a documented equivalence
rule establishes that they report the same underlying defect.

Canonicalization must be independent of source enumeration order. Reconciliation
and restart must preserve the finding and its disposition, rather than minting
duplicate findings or Actions. Implementation evidence must include both equivalent
reports with nonempty provenance and distinct problems on the same path.

## Dismissal and snooze: preserve the decision until relevant change

Dismissal means the owner declines review of the current finding/evidence. It
survives reconciliation of the unchanged problem. Snooze records a visible due
time: an unchanged finding becomes eligible when that time arrives.

Either disposition becomes invalid when deterministic evidence shows a change
in the finding's relevant evidence, source severity or explicitly known urgency.
Such a change can make a finding eligible before its old snooze due time.
Unrelated document edits, presentation changes and the passage of time used only
to calculate age preserve the disposition. Reaching the recorded snooze due time
is eligibility returning on schedule, not evidence invalidation.

Define a category-specific **evidence fingerprint** separately from canonical
stable identity. Identity answers which problem the record names; the fingerprint
answers whether the premise for its disposition still holds. Source adapters
must specify what evidence enters each fingerprint and what is excluded. A
whole-document hash is not a substitute for that definition. A relevant change
may also change the stable evidence that names a finding; the implementation must
handle that relationship explicitly, without requiring every content revision
to become a new identity or carry forward an obsolete disposition.

For example, Odysseus has a broken wiki-link in `journeys/return-to-ithaca.md`.
The examples below bind the required behavior, not a chosen storage schema,
serialized fingerprint format or complete equivalence map:

| Observation | Review consequence |
| --- | --- |
| Validation and hygiene both report that same unresolved target | One canonical finding with both sources retained and one disposition. |
| Odysseus dismisses it; an unrelated heading elsewhere in the document changes | Preserve the dismissal; unchanged relevant evidence does not re-enter review. |
| The broken-link target changes to another unresolved target | The prior disposition no longer suppresses the changed problem. |
| Its source severity or explicitly known urgency changes | Invalidate the disposition deterministically, even if its path is unchanged. |
| Odysseus snoozes it; only its age increases before the due time | Preserve the snooze until due. |
| Its relevant evidence stays unchanged and the snooze becomes due | Make the finding eligible again on schedule. |
| Its target changes before the snooze is due | Permit review of the changed problem before that previous due time. |
| The document also has a missing required field | Keep that distinct finding and its disposition separate. |

## What the implementation defines

#1024 fills in what the policy above leaves to the implementation: the
equivalence map, the fingerprints and the storage. The `brain hygiene` JSON
shapes are in [the integration contract](../integration-contract/package-api.md#hygiene-review-data-additive-1024).

**Equivalence map.** Each `brain validate` rule becomes a candidate with a
category and ID evidence (`VALIDATION_JOIN`,
`packages/core/src/lib/hygiene.ts:200-213`). Validation gives the join a
structured detail, so the message is never read (`export interface ValidationDetail`,
`packages/core/src/lib/validate.ts:40-48`). Candidates are one finding exactly
when category, path and evidence agree, and the join does not depend on their
order (`canonicalFindings`, `packages/core/src/lib/hygiene.ts:284-334`).

| Validation rule | Category | ID evidence | Joins |
| --- | --- | --- | --- |
| `link-unresolved` | `broken-link` | the target as written | audit's `broken-link`, the one cross-source equivalence |
| `required-missing` (`title`, `type`, `created`, `updated`, `tags`), `type-invalid` | `required-field` | the field name | nothing else |
| `field-invalid` (`status`, `relevance`, `generated_from`, `verification`, `supersedes`) | `invalid-field` | the field name | nothing else |
| `tag-format`, `tag-alias`, `tag-vocabulary` | `tag` | the tag | each other, on one tag |
| `frontmatter-missing`, `frontmatter-invalid` | `frontmatter` | none | each other |
| `archived-primary` | `field-conflict` | `status/relevance` | nothing else |
| `supersedes-unresolved` | `broken-supersedes` | the target | nothing else |
| `supersedes-cycle` | `supersedes-cycle` | the cycle's members | nothing else |

Every audit, module and `--extra` category keeps its existing evidence rule.
Each finding records its contributing sources, never an empty list:
`validation` with the rule name, `audit` with the category, `module` with the
module name, `hygiene` for silent edits and index table lag, and `skill` for
`--extra`. Its severity is the most severe source's. Urgency is known only when
a source states it; otherwise it stays unknown.

**Evidence fingerprints.** A fingerprint is 12 hex digits of SHA-1 over the
category and a hash of each field below (`FINGERPRINT_FIELDS`,
`packages/core/src/lib/hygiene.ts:247-260`). Line numbers, messages, other
document content and age are never in it.

| Category | Fingerprint fields |
| --- | --- |
| `broken-link` | target as written; every link token naming that target, as written (`[[target\|label]]`); severity; urgency |
| `required-field` | field; its raw value (`absent` when missing); the rule it breaks; severity; urgency |
| `managed-worktree` | the kind of problem (retained, unknown, cleanup-failed); the worktree's native identity and owning principal; its source domain, repository, revision and starting commit; its holder and liveness; its work; any removal failure; its state and last explicit activity; severity; urgency. Host-only: see [managed worktrees](managed-worktrees.md#hygiene-and-cleanup) |
| `media` | the file's SHA-256 and bytes; its MEDIA/LARGE classes; the matching `media.track`/`media.ignore` entries; the reference-inventory digest (`none`, a digest, or `too-large`/`unscannable` when the bounded scan was refused; #2781); for a scratch file, the sorted session keys whose pins list that exact path; severity; urgency. See [media awaiting review](#media-awaiting-review-2780) |
| any other | ID evidence; the validation rules reporting it (empty otherwise); severity; urgency |

Severity is `unknown` when no source gives one, and urgency is `unknown` when
none states one. The log records each field's hash beside the fingerprint, so
an invalidation can name the fields that changed.

**Storage and invalidation.** Dispositions live in markdown only: dismissed
entries in `context/hygiene/dismissed.md`, snoozed ones in `snoozed.md`. Each
records its time and the fingerprint it applied to. `until:` takes an ISO
date-time or a date; a date is due at the start of that UTC day, as before
(`function dueAt`, `packages/core/src/lib/hygiene.ts:899-909`). A recorded
fingerprint that no longer matches reopens the finding at once, with an
`invalidated:` receipt naming the changed fields and the disposition's date.
A snooze that comes due reopens it with no receipt.

When the change also changes the ID (a broken link's target is part of its
identity), the new finding carries the receipt only when the pairing is
unambiguous. In one run, exactly one disposition in force with that category
and path stops being detected, and exactly one new finding with them appears
(`if (prior.length === 1 && siblings.length === 1)`,
`packages/core/src/lib/hygiene.ts:1574`). Otherwise the new finding opens
without one. Either way the old disposition does not suppress it. Entries
moved by hand carry no fingerprint, so they keep their earlier behaviour.

<a id="media-awaiting-review-2780"></a>

**Media awaiting review (#2780, epic #1777).** Each file awaiting a media
decision is one finding of category `media`, identified by its exact raw
repo-relative path. MEDIA is informational and LARGE a warning (ruling B); a
file with both is one finding with both sources. Media findings are always
presented, informational or not, in the ordering above. A file reached only
through a conversation pin under `.brain/scratch/` is a review-only finding:
it never changes the routine count (the 2026-10-24 A/A/A/A ruling on #2780).

A fifth state, `kept`, records a media original whose permanent copy was
made (K1 A). It lives in `context/hygiene/kept.md`, which is never created
empty. It holds only while the original's fingerprint is unchanged and its
copy is a contained regular file outside `.brain/` and `workspaces/` that
`media.track` keeps. Otherwise the original reopens with an `invalidated:`
receipt (`keptInvalidity`, `packages/core/src/lib/hygiene.ts:1034-1044`).

Sync's count and review use one read-only function that applies these
predicates to the log as it stands rather than trusting the file an entry sits
in (K2 B; `mediaReviewCounts`, `packages/core/src/lib/hygiene.ts:1814-1829`).
Leave pending is a per-pass deferral in review state, never a log state: it
skips the finding while its fingerprint holds, and the finding still counts.

**Declared references (#2781, rev 4 §3, rulings B and Q1 A).** One bounded
scan of the brain's notes finds which notes point at each media file, in the
declared forms only: Markdown inline links and images, `<…>` destinations,
reference definitions and wiki links and embeds (rewritable), and frontmatter
values and HTML `src`/`href`/`poster` (detected, never rewritten). Code is
never a reference, and hidden directories and the hygiene log are not read.
Each Q1 limit is checked before the work it bounds; past one, or on a note
that is not UTF-8, the whole scan is refused and the `refs` field records
`too-large` or `unscannable`, never a digest. The digest leaves line numbers
out, so an unrelated edit does not reopen a decision
(`referenceDigest`, `packages/core/src/lib/media-references.ts:441-447`).
The contract is in
[media awaiting review](../integration-contract/package-api.md#media-awaiting-review-additive-2780).

**Media effects (#2781, rev 4 §5-§7, Rollback A).** Delete, Move, Persist here
and Keep a permanent copy are planned by the CLI against the current files,
with every file's expected bytes before and after in one premise, and applied
only while that premise still holds. Capture comes first: the server retains
every pre-image in the bounded change journal before the CLI writes, and
refuses when the journal cannot hold it. Compensation, Undo and restart
recovery share one per-file rule: a file is put back only while it still holds
what the effect wrote, so a later edit is never overwritten and the outcome is
`partial` instead (`restore`, `packages/ui-server/src/inbox/media-effects.ts:190-230`).
No all-file atomicity is claimed. The contract is in
[media review effects](../integration-contract/package-api.md#media-review-effects-additive-2781).

**Undo from review (#2781, maintainer ruling 2026-11-03).** A confirmed media
effect resolves its card, and a resolved card takes no option. So review
reaches Undo through a review command, `{ operation: "undo-media", journalId }`,
instead of keeping the card open ("applied · Undo available") until the next
selection. That keeps the resolved lifecycle, and the Undo stays bound to the
receipt's journal. It runs the CLI Undo's preflights. The card keeps its
resolved status and gets the Undo's receipt, and the restored finding returns
on a new card, never the old one. Undoing Keep a permanent copy also removes
its `kept` entry after the copy and config are restored (rev 5 §5.7,
`brain hygiene unkeep`), so the original is pending again rather than
reopened as `copy-missing`.

**Broader config changes (#2781, rev 3 §5.2-§5.4, rev 4 §7).** Persist here
tracks one exact path by default. A broader `media.track` rule, or removing
the one broader `media.ignore` entry that would still win (M1 A), changes how
sync treats other files too, now and later. So its preview lists the files
sync sees now that it matches, and the approval binds the config's bytes, the
exact diff and a digest of those matches. A config edited, or a file that
starts or stops matching, before apply makes the approval `stale-approval`.
The host binds the principal: only the person who previewed a broader change
can confirm it. Several conflicting ignore entries are never adjusted; they
are named, for the owner to edit. `brain config media` is the same edit
outside review, previewed and applied against the config's SHA-256.

## A disposition is not a repair or an authority grant

Dismiss and Snooze do not change the document, acknowledge a successful repair
or hide unresolved validation errors. Normal validation output and exit status
continue to report them. A failed or unavailable check cannot establish that a
problem was repaired. Resolve requires the approved bounded effect, current
permission, premise revalidation and a real post-apply check before success.

Do not implement dismissal by marking a still-detected finding resolved: existing
reconciliation reopens such an entry (`const prev = field(entry, "resolved-by")`,
`packages/core/src/lib/hygiene.ts:1548-1551`). Keep review disposition distinct from
actual check success and from notification acknowledgement.

Markdown remains authoritative for findings, dispositions and confirmed content
changes. The UI server's shared operational store owns review/Action execution
state; disposable `brain.db` is a projection, never their authoritative store.
Deterministic selection and writes belong in CLI operations with `--json`, not
SKILL.md, a second server queue or a React state machine.

Waiting for a decision retains no live agent turn or approval promise. Repeated
start/resume returns the pending item; pause preserves it without a disposition.
REST may display a pending finding before its Action reaches the inbox stream.
Decision controls and desktop detail entry wait for the same replicated Action;
stream delivery never replays a disabled response. A subsequent explicit
confirmation is still required.

Leaving, disconnecting or an arbitrary timeout cannot apply a repair. Shared
principal authorization, path containment, locks, idempotency and recovery still
bind concurrent devices, stale evidence and interrupted effects.

## Actions-cap retirement and explicit re-entry

The maintainer [ruled on #1490 on 2026-10-10](https://github.com/schlessera/brain-kit/issues/1490#issuecomment-6097281945)
that shared Actions-cap retirement pauses review, clears the pending pointer and
retains a reference to the shared retirement receipt. Retirement is an
operational event, never a fixed/dismissed/snoozed hygiene disposition. Preserve
the dropped Action, its suppression and the authoritative Markdown unchanged.

Only explicit human start/resume may re-admit the same unchanged canonical
finding with a fresh operational Action identity. Admission still uses the
normal hard cap and current previews, and concurrent requests must not create
duplicate pending cards. If the fresh card itself loses, pause with the new
receipt; the server never retries or re-admits automatically. Reload and backup
must retain that honest state. The additive reason and response semantics are
specified in [the review contract](../integration-contract/package-api.md#human-started-hygiene-review-additive-1027).

Keeping a terminal card advertised as pending makes review and backup disagree
with the shared lifecycle. Automatically re-admitting it would turn hard-cap
retirement into repeated eviction. Neither is an acceptable substitute for the
human's explicit re-entry.

## Alternatives rejected

- **Category-first ordering.** It can place a less severe eligible category ahead
  of a more severe problem. The chosen order uses source severity and known
  urgency before age, with stable identity providing deterministic ties.
- **One finding and disposition per source.** Equivalent audit and validation
  reports would ask twice and could disagree about dismissal or snooze. Explicit
  canonical equivalence retains provenance without duplicating the decision.
- **Fuzzy equivalence or invented urgency.** Similar text is not proof of one
  defect, and missing urgency is not permission for a model to manufacture it.
  Deterministic mappings keep distinct problems and unknown inputs visible.
- **Invalidate on any document change.** Unrelated heading/prose edits would
  repeat dismissed prompts and interrupt snoozes. Category-relevant evidence
  preserves the decision while allowing genuinely changed problems to return.
- **Treat dismissal as repair, or put the authoritative record in `brain.db`.**
  The first conceals still-failing checks; the second loses decisions on reindex.
  Separate review dispositions from detection and operational Action execution.

## Evidence required of an implementation

Use deterministic, keyless fixtures from the [Odysseus world](example-corpus.md).
Exercise the real selection, reconciliation, markdown writes and restart paths
with nonempty equivalent and distinct findings. Prove source-order independence,
retained provenance, tie-breaks and missing inputs, every invalidating and
non-invalidating example above, and unchanged snoozes returning when due.
Meaningful guard mutations must fail the intended identity, selection or
invalidation assertion, rather than an earlier parse/load error.

Interaction design must make evidence, priority reasons, effects, due times and
stale/failure states understandable under D36–D38 in [the design-kit record](design-kit.md).
The approved initial repair-handler set is recorded below; this record chooses no card layout. New CLI/HTTP
schemas and frontmatter/disposition semantics require their own assessment under
[the integration contract](../integration-contract.md), with contract updates
and package changesets when implemented. These policies authorize no unspecified
breaking change and do not establish completion of either tracking epic.


## Bounded repairs and confirmed Undo (R1–R3)

The maintainer [approved the interaction design on 2026-10-05](https://github.com/schlessera/brain-kit/issues/597#issuecomment-5998725797).
R1 selects broken wiki-links (choices) and required frontmatter fields (typed
inputs) as the first handlers. TODO/VERIFY, index-table lag, silent edits, module
checks and every other category remain manual: open the file, then check again.
A still-detected or unavailable check establishes no repair and writes no log.
A configuration blocker recheck reloads `brain.config` without writing; review
may start only when it loads.

R2 permits a suggested note only when exactly one existing document matches
by slug, alias or exact title. Zero or multiple matches omit the suggestion.
The other choices select an existing contained document or preserve display
text while removing the link. No fuzzy inference chooses a target. All of the
broken target's body tokens are shown in the preview; code and frontmatter stay.
A required-field effect uses the minimal editor for just that key and refuses
when it cannot retain the other bytes. The table uses the required-field
categories actually detected by #1024; optional invalid fields remain manual.

Each apply supplies both the category fingerprint and the preview's replacement
premise token. That second token also binds repeated occurrences, which the
category's deduplicated token fingerprint does not count. Edits elsewhere in
the file remain eligible and are preserved. Contained compare-then-rename
publication precedes actual file validation and fresh detection. Only successful
checks resolve that finding with the handler named in `resolved-by`.

R3 makes Undo a new explicitly confirmed inverse effect after a failed
post-check. The failed effect remains written and its finding remains open;
no automatic rollback occurs. A Markdown receipt holds the exact before/after
bytes. Undo has an inverse preview and requires the whole file to still match
the written effect. Any subsequent edit makes it stale. The operations and
receipt semantics are defined in [the integration contract](../integration-contract/package-api.md#bounded-hygiene-repair-operations-additive-1025).
Server Action identity, principal authorization, write serialization and
interrupted-effect recovery remain C4 responsibilities; a CLI preview grants
no additional authority.


## Explicit refresh supersedes the premise

The [maintainer ruling on #1493](https://github.com/schlessera/brain-kit/issues/1493)
on **2026-10-10** makes Refresh a server-owned replacement of the pending card,
not a rebinding of its immutable identity or resolution effect. When the same
canonical finding has a new fingerprint, the old card retains a `superseded`
receipt naming one new card. Supersession uses the shared terminal `dropped`
status; it is distinct from Actions-limit retirement and records no suppression.
It replaces one pending decision with one, without advancing review position,
counting a disposition, writing Markdown or retiring unrelated capped cards.

An unchanged fingerprint returns the same card. Missing findings, unavailable
checks and changes during preparation leave the old card pending with an honest
stale/refused result. Current CLI evidence and all handler previews precede
atomic replacement; obsolete device responses cannot apply to the retired card.
Each replacement has a new identity even if its fingerprint was seen earlier.
Pause/reload/restart preserve the chosen state. Actions-limit retirement (#1490)
requires Resume to admit a card; Refresh cannot resume that path.

The supported operation and read-only targeted CLI projection are defined in
[the human-review contract](../integration-contract/package-api.md#human-started-hygiene-review-additive-1027).
React consumes those operations and never selects or counts the replacement.


## Browser, server and CLI proof

The [native Odysseus loop](../../packages/ui-react/tests/browser/hygiene-loop.layout.tsx)
uses the shipped Actions controls, real server routes and stream, durable
SQLite state and actual CLI subprocesses at 320px and 1280px. Its fixture pins
the corpus clock and filesystem times while leaving detection, selection,
repair and validation real. It verifies exact field/choice/Undo bytes, joined
provenance, deterministic ordering, stale and failed checks, pause/reload/
reconnect, two-device serialization and a server kill after publication before
the outcome transaction. Recovery checks the interrupted effect without a
second resolve. Completion receives keyboard focus and retains the disposition
counters. A subsequent evidence edit and server restart return the dismissed
finding with its token-change receipt, while an unrelated heading edit preserves
a different dismissal. Dismissed validation errors still fail the actual CLI.

Completion visibility precedes its scheduled keyboard-focus handoff. The native
loop holds the mounted completion's animation frames, observes confirmed server
completion and the visible heading, then releases the frame before asserting
focus. A second device enters an editable target between mounting and frame
execution; completion must preserve that focus. No fixed delay or retry substitutes
for either observation.

This human-started loop establishes no autonomous production enablement. The
shared Queue/Actions decision and its complete-system gate remain separate.
