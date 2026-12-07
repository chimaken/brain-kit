---
"@schlessera/brain-ui-server": patch
---

The Gmail message-body route no longer answers `approval_denied` with reason `no_session_grant` when the chat's read grants cannot be read (#5542). It cannot tell whether a grant would answer, so it refuses with reason `approval` (or `not_found` while any label is hidden, as before), and the chat's card shows a failure instead of telling the owner to give a grant that may already exist. A turn's read that can raise no card is audited `grant_storage_failed` in that case, not `no_card`.
