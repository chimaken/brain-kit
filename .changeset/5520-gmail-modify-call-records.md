---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

A Gmail modify that dies between its calls keeps the undo of the messages it changed (#5520). Each message whose `update_message_labels` call Google confirms is recorded in the prepared inverse before the next call goes, on the host and in `brain google`'s ledger. At the next host start, or at the next `brain google` write that takes the ledger's lock, a modify left with recorded calls becomes `unknown`: its inverse keeps only the messages recorded as changed, the other messages it was to change are listed in `unknown_message_ids`, and nothing runs again. A modify whose outcome turns unknown in the running process keeps only its recorded calls the same way. If a record fails, the modify stops before its next call with `unavailable/state_unavailable` and its `partial`. A write that never dispatched still leaves no row. The docs now say that a draft create's and a reply's recorded inverse, deleting that draft, cannot run until Google's server has a draft-delete tool, and why both stay reversible (#5525).
