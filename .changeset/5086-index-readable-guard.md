---
"@schlessera/brain-ui-server": patch
---

A hosted index refresh that exits 0 but leaves no readable index no longer reports complete. The host runs `brain index --json` and requires a well-formed success envelope plus a published `.brain-index/brain.db` that is a regular, non-empty file. If either is missing, it retries once, then records the update as `failed`. The cause names the failed check, the exit code and the output byte lengths, never the output itself. An application batch that publishes no index file fails the same way, without the retry. Only that update fails; the next one tries again.
