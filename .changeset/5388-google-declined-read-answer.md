---
"@schlessera/brain-ui-server": patch
---

A Google read the host declined no longer shows the owner an "allowed once" line on resume or in the chat's history when the host also fails to delete the read's recorded answer, including after a restart (#5388). The answer is now recorded as pending and shown only once the host's last check passes; if a read is declined after that point and the delete fails too, the host hides the answer until it restarts.
