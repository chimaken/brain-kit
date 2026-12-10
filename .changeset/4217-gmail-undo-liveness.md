---
"@schlessera/brain-ui-server": patch
---

An owner's Gmail undo stops sending as soon as its authority ends (#4217). Every request the undo sends, each precondition read, each answer to Google's approval of one and the draft's read-back included, passes the undo's live checks (the owner, write readiness, the inverse's expiry, the policy) immediately before it leaves, after the wait for its token: once they fail, nothing further is sent, and an undo stopped before its write refuses with that check's reason and leaves the inverse offered as it was. The undo's `google_call` audit event records an approval answer as given (`answeredBy` `undo`, `choice` `ALLOW_ONCE`) only once it was sent; one decided and never sent, because its token failed or the undo stopped, records `none`, a null `choice` and why.
