---
"@schlessera/brain-ui-server": patch
---

The `ui.db` write worker no longer remembers every session whose retained retry it ever cleared (#5449). It forgets a session's retry invalidation once the clear's DELETE has committed, since its procedures run in submission order and no older request can be stored behind it. A clear whose DELETE fails stays invalidated, so a later reservation is still refused and never dispatches the obsolete request.
