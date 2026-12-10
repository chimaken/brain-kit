---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-common": patch
"@schlessera/brain": patch
"@schlessera/brain-ui-sdk": patch
---

Bind hosted Gmail label caches and search cursors to the token's stored account identity and a shared connection generation published by connect. Discard earlier page tokens and refuse their cursors with `unavailable` / `connection_changed`. Preserve legacy homes without a marker; offer no cursor and report a repair warning when the marker is unreadable or invalid.
