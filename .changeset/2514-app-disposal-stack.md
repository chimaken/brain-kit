---
"@schlessera/brain-ui-server": patch
---

A failed start and `close()` now unwind the same ordered disposer stack (#2514). Normal shutdown declines pending Apify and sync policy reviews, waits for a running index update, and closes the host web tools; an ephemeral journal's web executor state is removed on both paths. A failed start flushes storage history before closing it, removes the ephemeral storage cache with the journal, and closes the native leases before host execution and the database. A failing cleanup step is reported and later steps still run.
