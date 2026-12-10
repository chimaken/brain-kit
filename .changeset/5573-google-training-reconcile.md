---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

A Google training confirmation whose write or read-back failed is reconciled by its id like one written while the turn's model recipient changed (#5573): that attempt's row is removed, so a refusal says nothing was recorded only once the row is known to be gone, and one that cannot be removed is named in the refusal as possibly recorded for the recipient the warning named. Each `google_call` audit line carries the call's own opaque `callId`, and a returned result withheld after its line was written records that line's correction, the same `callId` with the new outcome `withheld`, instead of a second `refused` line that read like another call. A Claude or pi relay whose credential has no billing class, such as a login and a key together, no longer refuses the turn: it reports the class as `null` (`StartTurnRequest.inferenceRelayOrigin`), the turn runs, and its Google calls refuse `training_recipient_unknown` with a message naming that credential as the cause.
