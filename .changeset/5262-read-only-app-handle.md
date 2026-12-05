---
"@schlessera/brain-ui-server": minor
---

**Breaking (#5262):** `BrainUiApp.db` is read-only once `createApp` resolves. The app commits every write on its write worker's own connection, and the handle now has `PRAGMA query_only = ON`, so a write through it fails at SQLite with `SQLITE_READONLY` instead of committing on the event loop. Reads are unchanged. A handle for an in-memory database (`DB_PATH=":memory:"`) has no worker and stays writable.

Migration: a host that wrote through `app.db` opens its own connection to the database file and writes there. Writing the app's own tables was never part of the contract.
