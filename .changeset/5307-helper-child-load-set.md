---
"@schlessera/brain-host-runtime": patch
---

The helper process that checks `workspaces/` for a backend's historical workspace note (#5307) now loads only the workspace check and its link walk: 4 modules instead of about 488, where it had reached the SDK's whole `/internal` and `/server` barrels since the runtime moved to this package. Its result, arguments, working directory and empty environment are unchanged.
