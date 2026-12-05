---
"@schlessera/brain-ui-react": patch
---

A malformed row in a chat's Google read grant list no longer takes down the chat page (#5394). Before, a row with a missing or unreadable time replaced the chat with "Chat stopped working"; a row whose operation Brain does not know was shown live with no title; and a `null` row left the previous list marked as current. Now the chat checks every row of every list answer it receives, whether from its own client or from an api passed to the root (`BrainUiRootOptions.api`): a string id, an operation Brain knows, times a date can hold, whole non-negative counts. An answer with any row that fails, or one that throws as it is read, counts as a failed read: the grants last listed stay on screen as unconfirmed, with no End, until a read succeeds again.
