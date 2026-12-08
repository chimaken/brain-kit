---
"@schlessera/brain-ui-server": patch
---

Capture the root host safety snapshot after pending recording settles in `createPermissions` so `safety_admission_expired` receipts always record the root revision at card creation rather than a pre-settlement snapshot, and fail closed instead of substituting the causal view's local revision if the root snapshot is unavailable (#4612).
