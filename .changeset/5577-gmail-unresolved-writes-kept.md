---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

No Gmail write is stored as resolved while its outcome is not, so none expires away (#5577). A modify that stopped at a call that may have run keeps its inverse `unknown` instead of confirmed, with the changed messages' undo and that message in `unknown_message_ids`, on the host and in `brain google`. Host start and the next `brain google` write now settle every write a stopped process left, a draft save included, as `unknown`, keeping what it recorded and never inventing a draft id; their log line counts interrupted Gmail writes. A write Google confirmed whose inverse the host could not confirm now answers `unavailable/recording_unavailable` instead of `outcome_unknown`, keeps a draft's `draft_id` in the answer and records the change `unknown`, as `brain google` now also does where its ledger row remains; `brain google`'s human output no longer calls that draft unverified.
