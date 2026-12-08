---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

Settle partial-write web fetch refusals (where the occurrence commits and the obligation insert fails) atomically when the safety collection ends, guarded by a synchronous per-ID event latch and explicit admission-hook completion synchronization (#4514, #4940). Contradictory results, losses reported while `begin()` is queued, lost reference reads awaiting observation commit, reused IDs, and unsettled hooks retain restriction and unresolved counts.
