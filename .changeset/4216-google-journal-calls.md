---
"@schlessera/brain-ui-kit": minor
---

Add `GoogleJournalCalls`, a presentational list of reversible Google call decisions, with operation words, admission-specific decision words, distinct targets, review prompts for tainted admitted calls, and a truncation note. Empty input renders nothing and the heading level is configurable. Export `googleOperationWords` for the journal's outward receipts as well. These records describe decisions, not external completion; the journal offers Undo only where the host passes `onUndo` (#4217).
