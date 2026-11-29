---
"@schlessera/brain-ui-server": patch
---

A hosted index refresh that exits 0 but leaves no readable index is no longer reported as complete. The host now runs `brain index --json` and checks that `.brain-index/brain.db` was published and that the run counted the brain's markdown. If either check fails, it retries once, then records the update as `failed` with a cause that names what was missing and includes the command's output. Only that refresh fails; the next one tries again.
