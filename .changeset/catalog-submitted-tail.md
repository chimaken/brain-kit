---
"@schlessera/brain-ui-server": patch
---

`SessionCatalog.submitted()` now also waits for governance events the catalog records, and for any earlier write whatever order the writes settle in, so a reader that awaits it sees them committed.
