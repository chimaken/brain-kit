---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

A Gmail modify or trash that stops after some of its messages already changed now says no further changes were made, instead of saying nothing was changed (#5563). The partial result still lists the messages that changed. This holds whatever stopped it: a policy, safety, authority or routing change, or a confirmation the host declined. A refusal before the first change still says nothing was changed.

An access token now belongs to the connection it was issued under, including when the account was connected, not only to its client and refresh token. When the account is connected again with the same refresh token, a cached token is refreshed again, and a token whose refresh was pending is not handed out (`token_changed`). So a draft is bound to the connection its write request actually used.

`brain google`'s write refusals that follow its pre-reads (`policy_changed`, `recording_unavailable`) now say nothing was changed, instead of saying nothing was sent. `write_scope_missing` is unchanged, because it refuses before any request.

A read that a write's preparation started but had not yet sent is refused at its request once that preparation has ended (`policy_denied/admission_closed`), so a factory that does not await its reads cannot send one after the write moved on.

The contract docs now say `digest_failure_recording_failed` means the draft was not sent. They also say each request is checked again, and a draft is bound to the credential its write request used.
