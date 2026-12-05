---
"@schlessera/brain-ui-server": patch
---

The hosted server's own SQLite connection writes nothing once its write worker opens (#5262): `createApp` makes it read-only right then, not only once it serves, so it never writes the same WAL file as the worker. The boot writes that ran after the worker opened moved: principal pruning, the scheduled-jobs principal and the recorded backend failures run before it opens; the schedule root's first insert, the invalid subscription mint date and reference-source recovery's catalog changes commit on the worker; and a governed turn abandoned between the two boot reconciliations is closed on the earlier connection. The native lease store's own connection is read-only once its writer opens too. With that, `takeTurns` (the lock the app connection and the worker took turns on, which patched `bun:sqlite`) and the app-write observer are removed. No behaviour a consumer sees changes.
