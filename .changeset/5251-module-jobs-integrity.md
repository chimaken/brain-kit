---
"@schlessera/brain-module-jobs": patch
---

**#5251:** `brain jobs` keeps scraped text out of frontmatter and reads without writing.

- `brain jobs scaffold` writes the opportunity's `title` and `summary` as escaped YAML strings, so a scraped company or title holding a backslash, a quote, a line break or a control character can no longer end the frontmatter or add a key. `status.md` is written through `writeFileSafely` and never replaces an existing file.
- `brain jobs review`, `search`, `show`, `stats`, `open` and the MCP tool `jobs_review` open an existing database read-only: no journal-mode pragma and no schema migration, so they work on a read-only file or mount including on a database whose schema migration is still pending. A WAL database in a directory where SQLite cannot create its `-shm` index is read as immutable when no `-wal` holds content the main file lacks; otherwise the read is refused rather than returning older rows. An absent database is still created, as before.
- Schema creation and migration run in one immediate transaction; an up-to-date database is still opened without a write.
- Every subcommand closes its database when a statement fails part-way, and a malformed stored score breakdown is skipped explicitly instead of by a catch-all.
