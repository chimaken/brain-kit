---
"@schlessera/brain-ui-kit": minor
---

`GoogleJournalCalls` takes `onUndo` (#4217): a reversible call whose `undo` is live offers Undo, one at a time, held until the host's promise settles and reading Undoing… meanwhile, and a call without a live undo says why in the host's terms (undone, expired, unknown, a draft Gmail cannot delete). A refusal the host passes back is drawn under its row. `GoogleUnknownChanges` lists the Gmail changes that may have happened, with the messages and drafts each may have touched and their count. Without `onUndo` the journal draws exactly what it did.
