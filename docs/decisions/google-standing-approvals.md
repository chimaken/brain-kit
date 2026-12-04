# Google standing approval storage and continuity

**2026-11-26, G2 implementation record from [#4632](https://github.com/schlessera/brain-kit/pull/4632) for [#4212](https://github.com/schlessera/brain-kit/issues/4212).**
The `json_valid` continuity rule comes from
[#4642](https://github.com/schlessera/brain-kit/pull/4642) for
[#4631](https://github.com/schlessera/brain-kit/issues/4631), also dated 2026-11-26.
This carries the
[storage and continuity record](https://github.com/schlessera/brain-kit/blob/874eab413c3ce6c684b0ec737a7ff014d589e5e1/docs/decisions/google-workspace.md#standing-approval-storage-and-continuity-4212)
under [Re-ruling 2](short-immutable-records.md).
The [historical dispatch-window ruling](https://github.com/schlessera/brain-kit/blob/874eab413c3ce6c684b0ec737a7ff014d589e5e1/docs/decisions/google-workspace.md#account-resolution-dispatch-window-4212)
concerned the retired gog alias transport.
Current storage details belong in the
[standing admission contract](../integration-contract/wire.md#google-standing-admission-additive-4212).

## Ruling and rationale

Remembered approvals use the host-only `BRAIN_GOOGLE_LEDGER`. Standalone
management requires that same path explicitly, as Apify does. The ledger lives
outside every brain and is masked from workers, including its WAL/SHM files. It does not live in the
Google credential home. Server and CLI use one shared hash of the canonical
brain root. Reopening on each operation prevents stale authority after deletion
or replacement; missing-file reads are empty and only a grant creates a file.

A standing grant is written only after the post-card account read agrees.
Session grants await a transaction and then recheck identity again; mismatch
withdraws that new grant. Failure to store the standing part preserves the
owner's exact once-only approval.
Reservation failure still refuses because the finite budget could not be charged.

Normal-state invalidation is enforced on the safety projection's underlying
tables, not only on selected event producers. Recorder recovery, pending-write
release, review, coverage repair and canonical-history changes all clear grants
when they produce normal durable state. In-process-only restriction cannot
establish a durable allowance episode and therefore retains once-only approval.
The database check is conservative about an intermediate normal state within a
transaction. No grant can revive after a recorded normal interval.

A null policy hash is uncertainty about its own chat and invalidates only that
chat's allowance. A non-null changed full hash still voids allowances brain-wide.
An unobserved A→B→A file edit, with no intervening turn or Google operation, is
not detectable from the stored policy hashes.

Governance events can be read by authenticated non-owners. Standing-store
diagnostics therefore contain only a fixed message and error class; detailed
credential-redacted causes stay in host logs.

Continuity checks run only on changes that can restore normal state, scoped
to the changed collection's session and canonical owner/generation group.

Continuity and the safety projection share one rule for a record payload or a
detector acknowledgement: a value that SQLite's single-argument `json_valid`
rejects is unreadable. That covers malformed text, and also JSON5, JSONB and
nesting past SQLite's depth limit, which SQLite's extractors or `JSON.parse`
could still read (#4631). The check never throws on such a value: it runs
inside the write it observes, so a throw would refuse that write, brain-wide
recorder recovery at boot or by the owner included. Its safety scope, every
chat that shares that canonical history, is never normal to the check, reviewed
or not, and keeps its allowances. The projection throws for that scope instead
of reading trust from the value. While the value remains, the scope never reads
as normal, so no normal interval can pass unseen, and an allowance kept there
cannot admit a call. Valid JSON that is not an array acknowledges no detector
in either reader.

A session restricted only by a pending reservation loses its allowance when
that reservation commits: the safety commit (`safetyCommit`,
`packages/ui-server/src/governance/event-writes.ts`) releases the reservation
before inserting the occurrence, so the database briefly becomes normal inside the
transaction. This fail-closed case deliberately preserves safety-store ordering.

A lost session-grant reply or failed account-change withdrawal schedules
idempotent cleanup by card ID. Pending-withdrawal cards are immediately excluded
from admission until cleanup succeeds; they cannot authorize voice calls while
the writer recovers.
