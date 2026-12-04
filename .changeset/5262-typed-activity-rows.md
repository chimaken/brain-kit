---
"@schlessera/brain-ui-server": patch
---

Internal hardening, no behaviour change (#5262): the Activity store, routes, digest, stats, notifier and push sender read SQLite rows through typed row mappers instead of untyped casts; every `bun:sqlite` connection outside `src/db/` now opens through one helper there; and the native lease state file records its schema in `PRAGMA user_version` instead of reading table SQL to decide what to migrate. An existing lease file migrates once on its next open and keeps every row.
