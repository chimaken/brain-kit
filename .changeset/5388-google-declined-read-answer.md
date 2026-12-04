---
"@schlessera/brain-ui-server": patch
---

A Google read the host declined before its answer was selected no longer shows the owner an "allowed once" line on resume or in the chat's history, even when the host also fails to delete the read's recorded answer and then restarts (#5388). A read declined after its answer was selected is hidden by the running host; if its delete also failed, a restart can show it as answered.
