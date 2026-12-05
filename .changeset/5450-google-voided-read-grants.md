---
"@schlessera/brain-ui-server": patch
---

Google read grants the host voided because the credential read as unavailable or as another account are no longer listed to the owner or used by a later read when the delete of those grants fails, even once the credential reads as the same grant again (#5450). The next grant check sends the delete again, grants written after the void stay usable, and after a restart the old epoch keeps the voided grants unlisted. A failed delete is reported to the host's log with its error class, and once more if the first retry fails too.
