---
"@schlessera/brain": patch
---

A corrupt, busy or unreadable index no longer passes for a missing one. Reading the schema version or an index metadata value falls back to its default only when the `index_metadata` table does not exist. Any other failure propagates instead of replaying every migration or dropping `vec_chunks` (and with it every stored vector). The v2 vector-schema copy likewise treats only a missing old table as nothing to copy.
