---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

A submitted Settings › Google disconnect can't be edited: while it runs, Back and Cancel hold with Disconnect, and the confirmation keeps showing the preview and the choice that were sent, even when a new preview arrives. Each Settings › Google component announces its running words (Proposing…, Withdrawing…, Confirming…, Disconnecting…) once, through one status region outside its busy controls, and Disconnect keeps its name while it reads Disconnecting…. The remembered approvals list revokes one approval at a time: `onRevoke` returns a promise, a click followed by Enter revokes once, and every row holds until that promise settles or while the host's `busy` is set; Settings › Security passes the revoke's own promise. A disconnect answer whose token couldn't be removed draws the token once, not again as a failed file.
