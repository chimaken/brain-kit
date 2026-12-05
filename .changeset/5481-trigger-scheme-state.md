---
"@schlessera/brain-ui-kit": patch
---

`StatusIndicator` and `TranscriptQualifiers` take their trigger's colour scheme as the trigger attaches and keep it in state, instead of reading it off the trigger's ref during render (#5481). Open status details whose trigger is hidden and shown again, inside a `[data-theme]` scope that differs from the page's, now keep the trigger's scheme instead of falling back to the page's. A trigger in the page's own scheme still mounts in one render, and its tooltip and details still inherit the page's scheme.
