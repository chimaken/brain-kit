---
"@schlessera/brain-ui-server": patch
---

The hosted server's last writes on its own SQLite connection while serving moved off it (#5262): the compute host's job records (`compute_hosted_jobs`) commit on the write worker, the scheduled-jobs principal the journal's idle scrub uses is created while the app boots, a shared Storage scan reads its ownership from a snapshot instead of taking the write lock, and the schedule service reads its recorded root from a snapshot and creates a missing one on the write worker. No behaviour a consumer sees changes.
