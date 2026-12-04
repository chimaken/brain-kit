---
"@schlessera/brain-ui-server": patch
---

`SessionCatalog.submitted()` now also waits for the governance events the catalog records, a chat retirement from the moment it is requested, and the failure write a refused governance event starts, in whatever order the writes settle. It waits for each to settle (committed, failed or not recorded), not for a row to exist. The catalog's pending-write tracking now holds only the writes still outstanding.
