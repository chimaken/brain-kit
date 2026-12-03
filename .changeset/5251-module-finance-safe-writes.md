---
"@schlessera/brain-module-finance": patch
---

**#5251:** `brain finance sync` and `brain finance new` write ledgers and the clients `_index.md` through `writeFileSafely`: a failed write (full disk, file-size limit) leaves the document as it was instead of truncated, and `finance new` never replaces an existing ledger.
