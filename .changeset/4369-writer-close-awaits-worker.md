---
"@schlessera/brain-ui-server": patch
---

`SqliteWriter.close()` on a worker-backed writer now settles only once the write worker's thread has exited (#4369). A statement the thread never finalized could keep its connection open, and still holding a lock or checkpointing, after `close()` had resolved, so a connection opened right after it (a migration on reopen, for example) failed at once with `database is locked`. Every caller of `close()` now waits for that same exit, a writer whose thread already stopped still closes at once, and `guardSqliteCleanup` bounds the wait for the thread like any other pending storage request.
