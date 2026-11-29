---
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

A worker's own proxied connection now waits for its turn's announced session binding before its first admission snapshot, as host relays already do. A new chat's binding that committed while a connection was being admitted no longer refuses that clean request as `safety_changed`.
