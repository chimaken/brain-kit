---
"@schlessera/brain-ui-server": patch
---

Safety failure causes now pass one redaction and byte boundary before they are stored or logged (#5085). A credential-shaped value is redacted, every chat failure cause, brain latch, recovery record and recording-log attribute is bounded to its limit in bytes rather than UTF-16 code units, and a stored cause of any earlier JSON shape is bounded when the next failure lands. A backend result report that is refused is recorded by its field names only, never their values. A lost-obligation refusal is pinned on its chat in its own `pinned` field, so later failures never evict it.
