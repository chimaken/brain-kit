---
"@schlessera/brain-ui-server": patch
---

The hosted server's journal scrub resolves the principal its runs are attributed to without writing its read-only app connection (#5507). When the scheduled-jobs principal is missing or relabelled, the scrub now creates or relabels it on the write worker, where a write would otherwise fail with `SQLITE_READONLY` and leave the scrub silently stopped. A principal it cannot resolve (one that was revoked) is logged as a failed scrub with its cause. The cron runner and module discovery keep resolving it on their own connection.
