---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

Speed up fresh UI SQLite database initialization and write-worker channel startup by caching migration reads per directory signature, batching contiguous same-schema fresh-database migrations in filename order, prefetching queued write-worker channel modules in arrival order, and narrowing internal barrel imports on the write-worker path.
