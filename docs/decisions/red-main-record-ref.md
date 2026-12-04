# The red-main record moves to its own ref

**2026-12-04, maintainer ruling on [#5259](https://github.com/schlessera/brain-kit/issues/5259#issuecomment-7409497612).**
It amends [ci-utility.md, answer 10](ci-utility.md#proof-system-lane): the
repository-level red-main record stays in shared Git state, but no longer on the
reservation ref.

## Decision

- **The record lives on `refs/heads/brain-red-main`.** A record write is a
  compare-and-swap commit of `red-main.json` alone, parented by the inspected
  commit ([`publishRedMain`](https://github.com/schlessera/brain-kit/blob/946190f50910da3b2c4340e12a0666f148f67b0b/scripts/integration-reservation.ts)). Every reader
  and writer goes through the shared store or `redMainSnapshot` in
  `scripts/ci-plan.ts`: the coordinator, the red-main gate, ci-plan, candidate
  admission, the incident commands, `integrate.ts` and the merge workflow.
- **The current record carries over.** Until the record's first write on its
  own ref, readers take it from the reservation ref. That first write starts
  from it, so no red state is lost at the switch.
- **A write from an older checkout is not lost.** Such a checkout still writes
  the record into a reservation-ref commit. Readers take whichever of the two
  records is newer by its `updated` time (`newestRedMain`). The ci-plan snapshot
  names the commit that holds it, and either ref's commit reads back by that oid
  (`redMainAt`).
- **A reservation write copies the record its own commit held, unchanged.** The
  current record is never written into the lease's ref again.
- **History reads both refs.** `collectRedMainHistory` (`scripts/ci-red-main.ts`)
  walks the record's commits on both refs, newest first, and counts a state
  found on both once. An archive names the new ref as its source; archives
  naming the old ref stay valid.
- **The old ref goes with the lease.** `refs/heads/brain-integration-reservation`
  is deleted after the lease-retirement PR merges, once nothing reads or writes
  it.

## Why

The reservation ref retires with the client-side lease, but the red-main record
does not: the coordinator, the red-main gate, ci-plan's main selection and both
merge paths read it. Deleting the ref with the record on it would erase red
state.
