---
"@schlessera/brain-ui-server": patch
---

`upsertSession` in `session-catalog-writes` now acquires an immediate SQLite write transaction (`BEGIN IMMEDIATE`) before checking whether the session row exists and inserting `chat_session_owners` (#5562). Under a deferred transaction, any concurrent writer committing between the `SELECT` and `INSERT` raised `SQLITE_BUSY` (`SQLITE_BUSY_SNAPSHOT`) immediately without waiting for `busy_timeout`, silently dropping the new session and owner binding when called via `persistSessionStub`.
