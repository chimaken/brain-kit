---
"@schlessera/brain-ui-server": patch
---

Align causal admission's unresolved-occurrence check with the ordinary safety projection (`hasUnresolvedSafetyOccurrence` in `safety-store.ts`) so proven `not_delivered` fetch denials and trusted admission occurrences no longer keep causal admission restricted or trigger extra `outward.allow` approval cards, while preserving own-input exclusion, independent revision checks, contradictory-exposure restriction restoration, failed-collection restrictions, and recording-gap restrictions (#4610).
