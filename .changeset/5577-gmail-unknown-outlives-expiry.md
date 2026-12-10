---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

A Gmail write whose outcome is unknown keeps its record past the undo's seven days (#5577). Host start's prune and the expiry `brain google` runs before each write now keep every `unknown` inverse, so a modify interrupted before an expiry stays `unknown`, with the messages it recorded as changed and the ones in `unknown_message_ids`, until its chat is deleted or the account's Google data is purged; past its expiry no inverse executes. Host start logs, and a `brain google` write prints to stderr, one line with the number of interrupted modifies it settled. A `brain google` write whose ledger record fails after it stopped keeps its own answer: `outcome_unknown` and its reason where the call may have run, its `partial`, and the unverified `draft_id` of a draft create whose read-back failed. Its message says the record could not be kept, and says Gmail made part of the change only when `changed_message_ids` is not empty; a modify that needed no request no longer says Gmail made a change.
