---
"@schlessera/brain-ui-kit": patch
---

`StatusIndicator` and `TranscriptQualifiers` take their trigger's colour scheme as the trigger attaches, and again as a tooltip or details are asked for, and keep it in state instead of reading it off the trigger's ref during render (#5481). Open status details whose trigger is hidden and shown again, inside a `[data-theme]` scope that differs from the page's, now keep the trigger's scheme instead of falling back to the page's. A trigger in the page's own scheme still mounts in one render, and its tooltip and details still inherit the page's scheme. A theme changed after the trigger mounted, on the trigger's own scope or on the page around a scope that pins one, is honoured by the next tooltip or details.
