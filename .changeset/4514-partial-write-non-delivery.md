---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

Additive contract: add optional `@internal` `BackendBridge.inputSafety.trackHook(toolUseId)` for explicit admission-hook synchronization at turn teardown, and record end-of-collection partial-write `not_delivered` settlement semantics (#4514, #4940). Settle partial-write web fetch refusals (where the occurrence commits and the obligation insert fails) atomically inside `endSafetyCollection` with `ended = 1`, guarded by a synchronous per-ID event latch and savepoint capacity isolation. Contradictory results, losses reported while `begin()` is queued, lost reference reads awaiting observation commit, reused IDs, and unsettled hooks retain restriction and unresolved counts.
