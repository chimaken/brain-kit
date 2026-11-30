---
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": minor
---

A worker's own proxied connection now waits for its turn's announced session binding before its first admission snapshot, as host relays already do. A new chat's binding that committed while a connection was being admitted no longer refuses that clean request as `safety_changed`. The wait joins only that turn's own binding writes, so another turn's slow catalog write can no longer delay or refuse it.
