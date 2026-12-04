---
"@schlessera/brain-ui-server": patch
---

The hosted server's own SQLite connection is read-only once it serves (#5262): `createApp` sets `PRAGMA query_only = ON` on it when its writes commit on the write worker, so a write that still reached it fails at SQLite (SQLITE_READONLY) instead of committing on the event loop. The last serving writes moved first: the compute host's job records (`compute_hosted_jobs`) commit on the write worker, the scheduled-jobs principal the journal's idle scrub uses is created while the app boots, and a shared Storage scan reads its ownership from a snapshot instead of taking the write lock. An in-memory database, whose writer runs on the same connection, is not made read-only.
