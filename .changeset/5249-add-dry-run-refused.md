---
"@schlessera/brain": patch
---

`brain add --dry-run` is now a usage error (exit 1) that writes nothing. `add` has no preview, but the flag was accepted and ignored, so the command wrote the document while the caller believed it was a dry run.
