---
"@schlessera/brain-ui-server": patch
---

A Google read grant the host withdrew, after its write or the check that follows it failed, is no longer listed to the owner as live when the host also fails to end it, and the grant store no longer hands it to any caller (#5433). After a restart, the grant's old epoch keeps it unlisted, and host start, or the first reconcile after a failed host start, deletes it.
