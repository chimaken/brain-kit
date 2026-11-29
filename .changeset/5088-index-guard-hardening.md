---
"@schlessera/brain-ui-server": patch
---

Index update receipts and logs no longer carry CLI output. A failed or unreadable index run records only the failed check, the exit code, output byte lengths and at most one error code from a fixed allowlist; any other code reads `unknown`. Capacity is recognised only from a structured code. A published `brain.db` must now open read-only and answer a `documents` query, so a truncated file no longer passes, on both the refresh and the application-batch path. The success envelope must carry every documented `brain index --json` counter. The owner's own index request still returns a failed run's stderr.
