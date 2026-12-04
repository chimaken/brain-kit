---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-common": patch
"@schlessera/brain": patch
---

Bind hosted Gmail label caches and search cursors to the token's stored account identity and a shared connection generation published by connect. Refuse earlier cursors with `unavailable` / `connection_changed`; reload labels and disable continuation while the generation is unknown.
