---
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": minor
---

A worker's own proxied connection now waits for its turn's announced session binding before its first admission snapshot, as host relays already do. A new chat's binding that committed while a connection was being admitted no longer refuses that clean request as `safety_changed`. The wait covers that turn's binding writes and every catalog write submitted before them, governance events included. A catalog write submitted after the announcement no longer extends it. An earlier write that stalls on the shared writer still delays it, up to the admission bound, and a catalog without `submitted()` still waits for every write.
