---
"@schlessera/brain": patch
---

`brain stats` no longer hides a damaged index or an unreadable file behind smaller numbers. A table count that fails with corruption, a busy database or an I/O error now fails the command instead of leaving that table out; only a table or virtual-table module the connection lacks is still left out. A corpus file that cannot be stat'd (`EACCES`, `EIO`) makes `size.corpus` null, as an unreadable directory already did, and a write-ahead log that cannot be stat'd makes `size.db.bytes` null; a file that vanished between listing and stat is still skipped.
