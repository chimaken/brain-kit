---
"@schlessera/brain-ui-server": minor
---

A Gmail call or message-body read that Google disconnect fences while its `google_call` audit line is being written now answers `unavailable` / `disconnected`, never Google's answer nor a training refusal, and writes no further audit line, so nothing lands behind the disconnect's purge (#5573). A training confirmation recorded cleanly while the turn ended or lost the owner's authority stays recorded, and the call's refusal says so and that the next call uses it. A stale confirmation whose removal fails is read back: the refusal says it stays recorded only when the row is still there, nothing was recorded when it is gone, and that it may remain otherwise. A `google_call` line refused because the turn's relay credential has no billing class carries the new optional `cause: "credential_unclassified"`; the model-facing reason stays `training_recipient_unknown`.
