---
"@schlessera/brain-ui-server": patch
---

The tool-result collector now reopens a result's obligation after any terminal write that is not validly acknowledged, including a write that commits and then rejects before replying, so the result still gaps its chat (#5077). A reopen that cannot be stored, for example at the obligation limit, is no longer silent: the refusal names it and the chat's durable failure records it as its cause, while other chats keep recording. The hosted writer's `firstTaint()` judges a reply under the gap of the turn it was submitted for, even when the caller reuses its input object.
